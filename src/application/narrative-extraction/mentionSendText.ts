import { readMentionNames } from "./mentionNames";
import { visibleMentionNames } from "@/features/codex/context/codexMentionAi";
import {
  codexMentionText,
  isCodexMentionAttrs,
} from "@/features/codex/context/codexMentionText";
import { readProseMirrorMentions } from "@/features/narrative-extraction/source/proseMirrorSerializer";
import type {
  NarrativeCorpusSnapshot,
  NarrativeSourceView,
} from "@/features/narrative-extraction/source/types";
import { loadProjectNarrativeSourceRows } from "@/features/tree/api";

interface Part {
  readonly sourceRef: string;
  readonly text: string;
  /** Source View 内の UTF-16 位置。旧方式の引用だけは文字から求める。 */
  readonly offset?: number;
}

export type MentionSendText = (
  parts: readonly Part[],
  stageExecutionId?: string,
) => Promise<readonly string[]>;

export interface SentMention {
  stageExecutionId: string;
  documentRef: string;
  start: number;
  end: number;
  text: string;
}

interface Mention {
  documentRef: string;
  start: number;
  end: number;
  original: string;
  id?: string;
  scene: boolean;
}

async function namesFor(
  projectId: string,
  ids: Set<string>,
  scenes: Set<string>,
) {
  if (!ids.size) return new Map<string, string>();
  try {
    const entries = await readMentionNames(projectId, [...ids]);
    return await visibleMentionNames([...ids], entries, projectId, [...scenes]);
  } catch {
    return new Map<string, string>();
  }
}

function render(
  text: string,
  start: number,
  mentions: Mention[],
  sentText: (mention: Mention) => string,
) {
  let cursor = 0;
  let result = "";
  for (const m of mentions) {
    if (m.start >= start) {
      result += text.slice(cursor, m.start - start);
      result += sentText(m);
    }
    cursor = m.end - start;
  }
  return result + text.slice(cursor);
}

/** 段ごとに作る対応表。返した関数は送信ごとに、対象の場面と項目を再判定する。 */
export async function createMentionSendText(
  projectId: string,
  snapshot: NarrativeCorpusSnapshot,
  views: readonly NarrativeSourceView[],
  record?: (executionId: string, changes: SentMention[]) => void,
): Promise<MentionSendText | undefined> {
  const scenes = new Set(snapshot.documents.map((d) => d.origin.nodeId));
  const documents = snapshot.documents.filter((d) =>
    d.canonical.projection.segments.some(
      (s) => "nodeType" in s && s.nodeType === "mention",
    ),
  );
  if (!documents.length) return undefined;
  const rows = await loadProjectNarrativeSourceRows(
    projectId,
    documents.map((d) => d.origin.nodeId),
  ).catch(() => []);
  const byNode = new Map(rows.map((row) => [row.nodeId, row]));
  const byDocument = new Map<string, Mention[]>();
  const ids = new Set<string>();
  for (const { ref, origin, canonical } of documents) {
    const row = byNode.get(origin.nodeId);
    let attrsByPos;
    if (
      row?.content &&
      row.version === origin.sourceVersion &&
      origin.projectId === projectId
    ) {
      try {
        attrsByPos = readProseMirrorMentions(row.content, canonical.text);
      } catch {
        // この場面の言及は位置だけを使う。
      }
    }
    const mentions: Mention[] = [];
    for (const s of canonical.projection.segments) {
      if (s.kind === "synthetic-boundary" || s.nodeType !== "mention") continue;
      const attrs = attrsByPos?.get(s.source.fromPos);
      const m: Mention = {
        documentRef: ref,
        start: s.canonicalStart,
        end: s.canonicalEnd,
        original: canonical.text.slice(s.canonicalStart, s.canonicalEnd),
        scene: attrs?.kind === "scene",
      };
      if (attrs?.id != null && isCodexMentionAttrs(attrs)) {
        m.id = String(attrs.id);
        ids.add(m.id);
      }
      mentions.push(m);
    }
    byDocument.set(ref, mentions);
  }
  const stageNames = await namesFor(projectId, ids, scenes);
  const sceneByRef = new Map(
    snapshot.documents.map((d) => [d.ref, d.origin.nodeId]),
  );
  const bySource = new Map(views.map((v) => [v.ref, v]));
  return async (parts, stageExecutionId) => {
    const requestIds = new Set<string>();
    const requestScenes = new Set<string>();
    const ranges = parts.map(({ sourceRef, text, offset }) => {
      const view = bySource.get(sourceRef);
      const scene = view && sceneByRef.get(view.documentRef);
      if (!view || !scene) return "";
      requestScenes.add(scene);
      const all = byDocument.get(view.documentRef);
      if (!all?.length || !text) return text;
      const matches = [];
      let from = offset ?? view.text.indexOf(text);
      while (from >= 0) {
        const start = view.documentRange.start + from;
        const mentions = all.filter(
          (m) => m.end > start && m.start < start + text.length,
        );
        for (const m of mentions)
          if (m.id && m.start >= start) requestIds.add(m.id);
        matches.push({ start, mentions });
        if (offset !== undefined) break;
        from = view.text.indexOf(text, from + 1);
      }
      return { text, matches };
    });
    const names = await namesFor(projectId, requestIds, requestScenes);
    for (const id of names.keys()) if (!stageNames.has(id)) names.delete(id);
    const changes = new Map<Mention, string>();
    const values = ranges.map((range) => {
      if (typeof range === "string") return range;
      const candidates = new Map<Mention, string>();
      let result: string | undefined;
      for (const { start, mentions } of range.matches) {
        const value = render(range.text, start, mentions, (m) => {
          const label = m.scene
            ? m.original
            : codexMentionText(m.id ?? "", names);
          const text =
            /[\p{Cc}\p{Cs}]/u.test(label) || [...label.slice(1)].length > 256
              ? ""
              : label;
          if (m.original !== text) candidates.set(m, text);
          return text;
        });
        if (result !== undefined && result !== value) return "";
        result = value;
      }
      // 曖昧な引用で使わなかった候補は記録に入れない。
      for (const [mention, text] of candidates) changes.set(mention, text);
      return result ?? "";
    });
    if (stageExecutionId && values.some((v, i) => v !== parts[i]!.text)) {
      record?.(
        stageExecutionId,
        Array.from(changes, ([{ documentRef, start, end }, text]) => ({
          stageExecutionId,
          documentRef,
          start,
          end,
          text,
        })),
      );
    }
    return values;
  };
}
