import { extractJsonObject } from "@/prompts/shared/jsonContract";
import { GENERIC_IMPORT_RESPONSE_VERSION } from "@/prompts/shared/importMaterial";
import { PLOT_PHASE_TYPES, type PlotPhaseType } from "@/db/schema";
import {
  AI_IMPORT_CODEX_TYPES,
  AI_IMPORT_ROLES,
  type AiImportCodexType,
  type AiImportRole,
} from "./aiImportTypes";

/** The reply is unusable as a whole, so its piece fails and can be retried. */
export class AiImportReplyError extends Error {
  override readonly name = "AiImportReplyError";
}

const MAX_TITLE_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 1_000;
const MAX_ALIASES = 20;
/** A shorter quote could match a place the author did not mean. */
const MIN_QUOTE_LENGTH = 4;

type Row = Record<string, unknown>;

function isRow(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRoot(reply: string): Row {
  const json = extractJsonObject(reply);
  let value: unknown;
  try {
    value = json === null ? null : JSON.parse(json);
  } catch {
    value = null;
  }
  if (!isRow(value)) throw new AiImportReplyError("reply is not a JSON object");
  if (value.version !== GENERIC_IMPORT_RESPONSE_VERSION) {
    throw new AiImportReplyError("reply has another version");
  }
  return value;
}

function rows(root: Row, key: string): Row[] {
  const value = root[key];
  if (!Array.isArray(value)) {
    throw new AiImportReplyError(`reply has no ${key} list`);
  }
  return value.filter(isRow);
}

function singleLine(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\s\u0000-\u001f\u007f]+/gu, " ").trim();
  return [...text].slice(0, max).join("");
}

export function parseRoleReply(
  reply: string,
  keys: readonly string[],
): Map<string, AiImportRole> {
  const known = new Set(keys);
  const roles = new Map<string, AiImportRole>();
  for (const { key, role } of rows(parseRoot(reply), "files")) {
    if (typeof key !== "string" || !known.has(key) || roles.has(key)) continue;
    if (AI_IMPORT_ROLES.includes(role as AiImportRole)) {
      roles.set(key, role as AiImportRole);
    }
  }
  return roles;
}

export interface AiImportSection {
  readonly line: number;
  readonly level: "chapter" | "scene";
  readonly title: string;
}

/** Sections at lines that were never offered are dropped. */
export function parsePartitionReply(
  reply: string,
  offeredLines: readonly number[],
): AiImportSection[] {
  const offered = new Set(offeredLines);
  const byLine = new Map<number, AiImportSection>();
  for (const row of rows(parseRoot(reply), "sections")) {
    const { line, level } = row;
    if (typeof line !== "number" || !offered.has(line) || byLine.has(line)) {
      continue;
    }
    if (level !== "chapter" && level !== "scene") continue;
    byLine.set(line, {
      line,
      level,
      title: singleLine(row.title, MAX_TITLE_LENGTH),
    });
  }
  return [...byLine.values()].sort((left, right) => left.line - right.line);
}

export interface AiImportReplyRange {
  readonly startLine: number;
  readonly endLine: number;
}

export interface AiImportReplyCodex {
  readonly type: AiImportCodexType;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly description: string;
  readonly evidence: readonly number[];
  readonly sources: readonly AiImportReplyRange[];
}

export type AiImportReplyText = AiImportReplyRange & { readonly title: string };

export interface AiImportReplyThread extends AiImportReplyRange {
  readonly name: string;
  readonly steps: readonly (AiImportReplyRange & {
    readonly phase: PlotPhaseType;
    readonly place: string;
  })[];
}

export interface AiImportReplyForeshadow extends AiImportReplyRange {
  readonly title: string;
  readonly setupQuote: string;
  readonly payoffQuote: string;
}

export interface AiImportExtraction {
  readonly threads: readonly AiImportReplyThread[];
  readonly foreshadows: readonly AiImportReplyForeshadow[];
  readonly codex: readonly AiImportReplyCodex[];
  readonly notes: readonly AiImportReplyText[];
  readonly snippets: readonly AiImportReplyText[];
  readonly scenes: readonly AiImportReplyText[];
}

/** Compare names without the spacing and width differences models introduce. */
export function normalizeName(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/\s+/gu, "")
    .toLocaleLowerCase("en-US");
}

/**
 * Keep only what the supplied chunk supports: line numbers inside it, and names
 * and aliases that occur in its text.
 */
export function parseExtractReply(
  reply: string,
  chunk: { readonly startLine: number; readonly lines: readonly string[] },
): AiImportExtraction {
  const root = parseRoot(reply);
  const last = chunk.startLine + chunk.lines.length - 1;
  const haystack = normalizeName(chunk.lines.join(""));
  const isLine = (value: unknown): value is number =>
    Number.isInteger(value) &&
    (value as number) >= chunk.startLine &&
    (value as number) <= last;
  const hasText = ({ startLine, endLine }: AiImportReplyRange): boolean =>
    chunk.lines
      .slice(startLine - chunk.startLine, endLine - chunk.startLine + 1)
      .some((line) => line.trim() !== "");

  function range(row: Row): AiImportReplyRange | null {
    const { startLine, endLine } = row;
    if (!isLine(startLine) || !isLine(endLine) || startLine > endLine) {
      return null;
    }
    return hasText({ startLine, endLine }) ? { startLine, endLine } : null;
  }

  function texts(key: string): AiImportReplyText[] {
    const found: AiImportReplyText[] = [];
    for (const row of rows(root, key)) {
      const at = range(row);
      if (at)
        found.push({ ...at, title: singleLine(row.title, MAX_TITLE_LENGTH) });
    }
    return withoutOverlap(found);
  }

  const codex: AiImportReplyCodex[] = [];
  for (const row of rows(root, "codex")) {
    const name = singleLine(row.name, MAX_TITLE_LENGTH);
    const normalized = normalizeName(name);
    if (!normalized || !haystack.includes(normalized)) continue;
    if (!AI_IMPORT_CODEX_TYPES.includes(row.type as AiImportCodexType))
      continue;
    const evidence = Array.isArray(row.evidence)
      ? [...new Set(row.evidence.filter(isLine))]
      : [];
    if (evidence.length === 0) continue;
    const aliases = new Map<string, string>();
    for (const value of Array.isArray(row.aliases) ? row.aliases : []) {
      const alias = singleLine(value, MAX_TITLE_LENGTH);
      const key = normalizeName(alias);
      if (key && key !== normalized && haystack.includes(key)) {
        aliases.set(key, aliases.get(key) ?? alias);
      }
    }
    codex.push({
      type: row.type as AiImportCodexType,
      name,
      aliases: [...aliases.values()].slice(0, MAX_ALIASES),
      description: singleLine(row.description, MAX_DESCRIPTION_LENGTH),
      evidence,
      sources: withoutOverlap(
        (Array.isArray(row.sources) ? row.sources : [])
          .filter(isRow)
          .map(range)
          .filter((at) => at !== null),
      ),
    });
  }
  const threads: AiImportReplyThread[] = [];
  for (const row of rows(root, "threads")) {
    const at = range(row);
    const name = singleLine(row.name, MAX_TITLE_LENGTH);
    if (!at || !normalizeName(name)) continue;
    const steps = (Array.isArray(row.steps) ? row.steps : [])
      .filter(isRow)
      .flatMap((step) => {
        const stepAt = range(step);
        const phase = PLOT_PHASE_TYPES.find((known) => known === step.phase);
        if (!stepAt || !phase) return [];
        const place = singleLine(step.place, MAX_TITLE_LENGTH);
        const isNamed = haystack.includes(normalizeName(place));
        return [{ ...stepAt, phase, place: isNamed ? place : "" }];
      });
    threads.push({ ...at, name, steps });
  }

  // A quote is compared with the prose as it is, so it must be verbatim here.
  const quote = (value: unknown): string => {
    const text = typeof value === "string" ? value.trim() : "";
    return text.length >= MIN_QUOTE_LENGTH &&
      chunk.lines.some((line) => line.includes(text))
      ? text
      : "";
  };
  const foreshadows: AiImportReplyForeshadow[] = [];
  for (const row of rows(root, "foreshadows")) {
    const at = range(row);
    const title = singleLine(row.title, MAX_TITLE_LENGTH);
    if (!at || !normalizeName(title)) continue;
    foreshadows.push({
      ...at,
      title,
      setupQuote: quote(row.setupQuote),
      payoffQuote: quote(row.payoffQuote),
    });
  }
  return {
    codex,
    threads,
    foreshadows,
    notes: texts("notes"),
    snippets: texts("snippets"),
    scenes: texts("scenes"),
  };
}

/** The first range wins, so no line is copied twice into the same kind. */
function withoutOverlap<T extends AiImportReplyRange>(
  ranges: readonly T[],
): T[] {
  const kept: T[] = [];
  for (const range of [...ranges].sort((a, b) => a.startLine - b.startLine)) {
    if (range.startLine > (kept.at(-1)?.endLine ?? 0)) kept.push(range);
  }
  return kept;
}
