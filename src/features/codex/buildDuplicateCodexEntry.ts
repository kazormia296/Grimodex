import type { JSONContent } from "@tiptap/core";
import { awaitPendingEditorWrites } from "@/lib/editorQuiescence";
import { getCodexEntry } from "./api";
import { copiedContextSettings } from "./copiedContextSettings";
import { detailAliases } from "./components/detailAliases";
import {
  parseReadingColumn,
  serializeReadings,
  surfacesForEntry,
} from "./reading";
import { captureEntryCopy } from "./entryCopySources";
import { isEntryContextModeUnsaved } from "./entryExclusion";
import {
  hasEntryStageWrites,
  listPhasesByEntry,
  waitEntryStageWrites,
} from "./phaseApi";

/** 読む前の保存待ちの上限。 */
export const DUPLICATE_SOURCE_WAIT_MS = 30_000;

/**
 * 写しの元の項目で、保存が確定していない編集がある時に投げる。項目は作らない。
 * `reason` は、知らせに添える既存の文の区分。
 */
export class DuplicateSourceUnsettledError extends Error {
  constructor(
    readonly entryId: string,
    readonly reason?: "editConflict" | "updateFailed",
  ) {
    super(`Codex entry '${entryId}' has a save that is not confirmed`);
  }
}

// serde_json が整数として読む originalLength だけを、丸めずに残す。
function parseOriginalLength(
  key: string,
  value: unknown,
  context?: { source?: string },
) {
  if (key !== "originalLength") return value;
  const raw = context?.source;
  if (typeof value !== "number") return null;
  if (!raw) throw new Error("Missing JSON number source");
  if (!/^-?\d+$/.test(raw) || raw === "-0") return null;
  if (Number.isSafeInteger(value)) return value;
  if (raw.length > 20 || BigInt(raw) < -(2n ** 63n) || BigInt(raw) >= 2n ** 64n)
    return null;
  const { rawJSON } = JSON as typeof JSON & { rawJSON: (s: string) => unknown };
  return rawJSON(raw);
}

function copyMark(attrs: Record<string, unknown>) {
  const text = (key: string) =>
    typeof attrs[key] === "string" ? attrs[key] : null;
  return {
    type: "authorship",
    attrs: {
      source:
        attrs.source === "ai" || attrs.source === "human"
          ? attrs.source
          : "unknown",
      timestamp: text("timestamp"),
      model: text("model"),
      chatMessageId: text("chatMessageId"),
      traceId: text("traceId"),
      toolName: text("toolName"),
      toolVersion: text("toolVersion"),
      manualOverride: attrs.manualOverride === true,
      originalLength: attrs.originalLength ?? null,
    },
  };
}

// 通常作成と同じ human 経路に渡す前に、写しだけを summary_document::document_storage
// に揃える。編集用の下書きと違い、改行や隣接する文字の印の境界は変えない。
function duplicateSummary(value: string | null) {
  if (!value) return value ?? undefined;
  let doc: JSONContent;
  try {
    doc = JSON.parse(value, parseOriginalLength);
  } catch {
    return value;
  }
  if (doc?.type !== "doc") return value;

  const children = (node: JSONContent) =>
    Array.isArray(node?.content) ? node.content : [];
  const content: JSONContent[] = [];
  for (const block of children(doc)) {
    const line: JSONContent[] = [];
    const collect = (node: JSONContent, breaks: boolean) => {
      if (node?.type === "hardBreak") {
        if (breaks) line.push({ type: "hardBreak" });
      } else if (node?.type === "text") {
        if (typeof node.text !== "string" || !node.text) return;
        const marks = [];
        for (const mark of Array.isArray(node.marks) ? node.marks : []) {
          if (mark?.type !== "authorship") continue;
          marks.push(copyMark(mark.attrs ?? {}));
        }
        line.push({
          type: "text",
          text: node.text,
          ...(marks.length && { marks }),
        });
      } else {
        const keep =
          breaks && (node?.type === "paragraph" || node?.type === "doc");
        for (const child of children(node)) collect(child, keep);
      }
    };
    collect(block, true);
    if (line.length) content.push({ type: "paragraph", content: line });
    else if (block?.type === "paragraph") content.push({ type: "paragraph" });
  }
  return content.length <= 1 && !content[0]?.content
    ? ""
    : JSON.stringify({ type: "doc", content });
}

/**
 * 写しの別名・除外別名の列。別名の読み方は詳細の画面と同じ detailAliases に従う。
 * 読めない列（配列でない、壊れた JSON、オブジェクト・null の混在）は、そのまま渡して
 * 作成を native に断らせる。文字だけの列は、そのまま渡す。数値・真偽値が混じる列は、
 * 画面に出ている文字として写す（元の項目は変えない）。
 */
function duplicateAliasColumn(
  raw: string | null | undefined,
): string | undefined {
  if (raw == null) return undefined;
  // 文字列でない値は、詳細の画面の読み方の対象外なので、そのまま渡す（従来どおり）。
  if (typeof raw !== "string") return raw;
  const { values, labels } = detailAliases(raw);
  if (values === null || values.every((value) => typeof value === "string")) {
    return raw;
  }
  return JSON.stringify(labels);
}

/**
 * 写しの読みの列。写しに実際にある別名の表記の読みだけを写す。名前は「… (copy)」に
 * 変わるので、元の名前の読みは写さない。別名の列が読めない時は写しが作られないので、
 * 読みの列はそのまま渡す。読みの列が読めない時も、そのまま渡す（native は読みの列の
 * 形を確かめず、保存された文字列として扱う）。
 */
function duplicateReadingsColumn(
  raw: string | null | undefined,
  aliasRaw: string | null | undefined,
): string | undefined {
  if (raw == null) return undefined;
  const column = parseReadingColumn(raw);
  const { values, labels } = detailAliases(aliasRaw);
  if (!column || values === null) return raw;
  const copied: Record<string, string[]> = Object.create(null);
  for (const surface of surfacesForEntry(null, labels)) {
    if (Object.hasOwn(column.readings, surface)) {
      copied[surface] = column.readings[surface];
    }
  }
  const serialized = serializeReadings(copied);
  return serialized === "{}" ? undefined : serialized;
}

export async function buildDuplicateCodexEntry(projectId: string, id: string) {
  const copy = captureEntryCopy(id);
  const refuse = () => new DuplicateSourceUnsettledError(id, copy.reason());
  const writes = () =>
    awaitPendingEditorWrites().catch(() => {
      throw refuse();
    });
  const waiting = (async () => {
    await writes();
    await copy.flush(() => getCodexEntry(projectId, id));
    for (;;) {
      await writes();
      if (!hasEntryStageWrites(id)) break;
      await waitEntryStageWrites(id);
    }
    return waitEntryStageWrites(id);
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  void waiting.catch(() => {});
  let stageSettled: boolean;
  try {
    stageSettled = await Promise.race([
      waiting,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(refuse()), DUPLICATE_SOURCE_WAIT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  // 最後の段階の保存が失敗した項目と、AI への指定が保存されなかった項目は、写しを作らない。
  if (!stageSettled) throw new DuplicateSourceUnsettledError(id);
  if (isEntryContextModeUnsaved(id)) {
    throw new DuplicateSourceUnsettledError(id, "updateFailed");
  }
  const entry = await getCodexEntry(projectId, id);
  if (!entry || entry.projectId !== projectId) return;
  if (copy.differs(entry)) throw refuse();
  const phases = await listPhasesByEntry(id);
  return {
    type: entry.type,
    name: `${entry.name} (copy)`,
    summary: duplicateSummary(entry.summary),
    aliases: duplicateAliasColumn(entry.aliases),
    excludedAliases: duplicateAliasColumn(entry.excludedAliases),
    readings: duplicateReadingsColumn(entry.readings, entry.aliases),
    ...copiedContextSettings(entry, phases),
  };
}
