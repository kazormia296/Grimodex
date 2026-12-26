import type { RawEvidenceReference } from "@/features/narrative-extraction/evidence/types";
import type { ThreadAdvancement } from "@/features/narrative-extraction/ir/inferences/threadDevelopment";
import { extractJsonObject } from "@/prompts/shared/jsonContract";

export interface PlotReviewDevelopment {
  readonly sceneId: string;
  readonly advancement: ThreadAdvancement;
  readonly materiality: "major" | "moderate" | "minor";
  readonly centrality: "primary" | "secondary";
  readonly explanation: string;
  readonly citations: readonly RawEvidenceReference[];
}
export interface PlotReviewCandidate {
  readonly name: string;
  readonly description: string;
  readonly centralConcern: string;
  readonly existingThreadName?: string;
  readonly reviewNote?: string;
  readonly relatedEntryIds: readonly string[];
  readonly developments: readonly PlotReviewDevelopment[];
}
export type PlotReviewDropReason =
  | "invalid-candidate"
  | "unknown-source"
  | "mixed-scene"
  | "unknown-entry"
  | "no-evidence"
  | "invalid-quote"
  | "invalid-kind";
export type PlotReviewParseResult =
  | {
      ok: true;
      outcome: "no-candidates" | "all-dropped" | "accepted";
      candidates: readonly PlotReviewCandidate[];
      dropped: readonly { index: number; reason: PlotReviewDropReason }[];
    }
  | { ok: false; reason: "invalid-json" | "invalid-shape" };

interface Known {
  readonly sources: ReadonlyMap<string, string>;
  readonly entryIds: ReadonlySet<string>;
}

const ADVANCEMENTS = [
  "establishes",
  "progresses",
  "complicates",
  "escalates",
  "redirects",
  "reveals",
  "reverses",
  "confronts",
  "resolves",
  "reopens",
] satisfies readonly ThreadAdvancement[];
const MATERIALITIES = ["major", "moderate", "minor"] as const;
const CENTRALITIES = ["primary", "secondary"] as const;

function isRow(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
const isString = (value: unknown) => typeof value === "string";

function parseDevelopment(row: unknown, { sources }: Known) {
  if (!isRow(row)) return "invalid-candidate";
  const { explanation } = row;
  if (![row.advancement, row.materiality, row.centrality].every(isString))
    return "invalid-candidate";
  if (!isString(explanation) || !Array.isArray(row.citations))
    return "invalid-candidate";
  const advancement = ADVANCEMENTS.find((kind) => kind === row.advancement);
  const materiality = MATERIALITIES.find((kind) => kind === row.materiality);
  const centrality = CENTRALITIES.find((kind) => kind === row.centrality);
  if (!advancement || !materiality || !centrality) return "invalid-kind";
  const kinds = { advancement, materiality, centrality };
  const citations: RawEvidenceReference[] = [];
  let sceneId: string | undefined;
  for (const ref of row.citations) {
    if (!isRow(ref)) return "invalid-candidate";
    const { sourceRef, quote, prefix, suffix } = ref;
    if (!isString(sourceRef)) return "invalid-candidate";
    const id = sources.get(sourceRef);
    if (id === undefined) return "unknown-source";
    if (sceneId !== undefined && sceneId !== id) return "mixed-scene";
    sceneId = id;
    if (!isString(quote) || !quote.trim()) return "invalid-quote";
    if (prefix !== undefined && !isString(prefix)) return "invalid-candidate";
    if (suffix !== undefined && !isString(suffix)) return "invalid-candidate";
    citations.push({
      sourceRef,
      quote,
      ...(prefix !== undefined && { prefix }),
      ...(suffix !== undefined && { suffix }),
    });
  }
  if (sceneId === undefined) return "no-evidence";
  return { sceneId, ...kinds, explanation, citations };
}

function parseCandidate(
  row: unknown,
  known: Known,
  existingThreadNames: readonly string[],
) {
  if (!isRow(row)) return "invalid-candidate";
  const { name, description, centralConcern, relatedEntryIds = [] } = row;
  if (!isString(name) || !isString(description) || !isString(centralConcern))
    return "invalid-candidate";
  if (!Array.isArray(relatedEntryIds) || !relatedEntryIds.every(isString))
    return "invalid-candidate";
  if (relatedEntryIds.some((id) => !known.entryIds.has(id)))
    return "unknown-entry";
  if (!Array.isArray(row.developments) || !row.developments.length)
    return "invalid-candidate";
  const developments: PlotReviewDevelopment[] = [];
  for (const raw of row.developments) {
    const development = parseDevelopment(raw, known);
    if (typeof development === "string") return development;
    developments.push(development);
  }
  const existingThreadNo = row.existingThreadNo;
  const existingThreadName =
    Number.isInteger(existingThreadNo) &&
    (existingThreadNo as number) >= 1 &&
    (existingThreadNo as number) <= existingThreadNames.length
      ? existingThreadNames[(existingThreadNo as number) - 1]
      : undefined;
  const reviewNote = isString(row.reviewNote)
    ? Array.from(row.reviewNote).slice(0, 300).join("")
    : "";
  return {
    name,
    description,
    centralConcern,
    ...(existingThreadName !== undefined && { existingThreadName }),
    reviewNote,
    relatedEntryIds,
    developments,
  };
}

function parseJson(text: string | null): unknown {
  try {
    return text && JSON.parse(text);
  } catch {
    return null;
  }
}

// 先頭の JSON の後ろに波括弧が続くなら、返事の中で本回答を一つに決められない。
function hasBraceAfter(text: string, json: string) {
  return text.slice(text.indexOf(json) + json.length).includes("{");
}

export function parsePlotReviewResponse(
  responseText: string,
  known: Known & { readonly existingThreadNames?: readonly string[] },
): PlotReviewParseResult {
  const text = responseText.trim();
  const json = extractJsonObject(text);
  const row = parseJson(responseText) ?? parseJson(json);
  if (!isRow(row)) return { ok: false, reason: "invalid-json" };
  if (
    !["plot-review-response@1", "plot-review-response@2"].includes(
      row.version as string,
    ) ||
    !Array.isArray(row.candidates)
  )
    return { ok: false, reason: "invalid-shape" };
  // 見本の空の JSON が先にあっても、後ろに別の JSON があれば候補なしとはしない。
  if (!row.candidates.length && json && hasBraceAfter(text, json))
    return { ok: false, reason: "invalid-json" };
  const candidates: PlotReviewCandidate[] = [];
  const dropped: { index: number; reason: PlotReviewDropReason }[] = [];
  for (const [index, raw] of row.candidates.entries()) {
    const result = parseCandidate(raw, known, known.existingThreadNames ?? []);
    if (typeof result === "string") dropped.push({ index, reason: result });
    else candidates.push(result);
  }
  const empty = dropped.length ? "all-dropped" : "no-candidates";
  const outcome = candidates.length ? "accepted" : empty;
  return { ok: true, outcome, candidates, dropped };
}
