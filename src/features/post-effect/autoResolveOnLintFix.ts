import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { useAnnotationStore } from "./annotationStore";
import { updateAnnotationStatus } from "./api";
import { applyAnnotationsToEditor } from "./applyAnnotationsToEditor";
import { parseAnnotationMeta } from "./annotationMeta";
import {
  allAnnotationOccurrences,
  beatOverlap,
  resolveAnnotationRange,
  type ResolvedRange,
} from "./resolveAnnotationRange";
import {
  appliedSpanFor,
  markSpansOf,
  matchingSavedSpan,
  skipsSceneBeats,
} from "./annotationSpans";
import type { PostEffectAnnotation } from "./types";
import { useTreeStore } from "@/features/tree/treeStore";

/**
 * Lint Fix が結果として AI typo annotation の suggestion と完全一致するとき、
 * かつ Fix の置換範囲が annotation の現在位置と重なるとき、その annotation を
 * resolved に自動クローズする。
 *
 * 2 つの条件を AND で要求するのは、別ルール (e.g. halfwidth-fullwidth-mix) が
 * AI typo annotation の範囲内で偶然 Fix を出した場合に、別指摘 (e.g. 助詞欠落)
 * を巻き込んで誤クローズするのを防ぐため。
 *
 * 位置の正本は本文の注釈の印 (peAnnotation)。印が一つならその区間を、適用と同じ規則
 * （appliedSpanFor）で決めて重なるかを見る。印が無い・二つの注釈は、同じ引用が本文に
 * 一か所だけのときに限り、保存位置と探索で見る。二か所以上のときは、どれを直したかを
 * 取り違えるので自動では閉じない（作者が閉じる）。
 *
 * 「Fix 前の doc 位置」を使う必要があるため、必ず `editor.chain().run()` の
 * **前** に候補 ID を集めること (Fix 適用後は textSnapshot がドキュメントから
 * 消えるので resolveAnnotationRange が orphan になる)。
 */
export function collectTypoAnnotationsResolvedByFix(
  sceneId: string,
  preDoc: ProseMirrorNode,
  fixFrom: number,
  fixTo: number,
  replacement: string,
): string[] {
  const annotations =
    useAnnotationStore.getState().annotationsByScene.get(sceneId) ?? [];
  const candidates = annotations.filter(
    (a) => a.status === "open" && a.category === "typo_anchor",
  );
  if (candidates.length === 0) return [];

  const replaceN = strongNormalize(replacement);
  if (!replaceN) return [];

  const matches: string[] = [];
  for (const ann of candidates) {
    const parsed = parseAnnotationMeta(ann);
    if (parsed.kind !== "typo" || !parsed.typo) continue;
    if (strongNormalize(parsed.typo.suggestion) !== replaceN) continue;

    const span = closureSpanOf(preDoc, ann);
    // overlap: [span.from, span.to) ∩ [fixFrom, fixTo)
    if (!span || span.to <= fixFrom || span.from >= fixTo) continue;
    matches.push(ann.id);
  }
  return matches;
}

/**
 * 注釈が直した範囲に当たるかを見る区間。null なら、自動では閉じない。
 * 印が一つなら、適用と同じ規則（appliedSpanFor）で区間を決める（打ち直しで一字短い印も、
 * 引用の一致に戻す）。印が無い・二つのときは、同じ引用が本文に一か所だけの時に限り、
 * 保存位置と探索で見る。二か所以上は取り違えるので、閉じない。
 */
function closureSpanOf(
  preDoc: ProseMirrorNode,
  ann: PostEffectAnnotation,
): ResolvedRange | null {
  const skipBeats = skipsSceneBeats(ann.category);
  const spans = markSpansOf(preDoc, ann.id);
  if (spans.length === 1) {
    return appliedSpanFor(preDoc, ann.id, ann.textSnapshot, skipBeats);
  }
  const saved = spans.length === 0 && matchingSavedSpan(preDoc, ann);
  const legacy =
    saved && beatOverlap(preDoc, saved.from, saved.to) === "inside";
  const quote = ann.textSnapshot ?? "";
  if (
    allAnnotationOccurrences(preDoc, quote, skipBeats && !legacy).length !== 1
  )
    return null;
  return resolveAnnotationRange(preDoc, ann, skipBeats && !legacy);
}

/**
 * `collectTypoAnnotationsResolvedByFix` の結果を DB / store に反映する。
 * fire-and-forget で呼べる (個別失敗はログに出さず黙って次へ)。
 */
export async function applyAutoResolvedTypos(
  ids: string[],
  editor: Editor | null = null,
  sceneId: string | null = null,
): Promise<void> {
  if (ids.length === 0) return;
  const store = useAnnotationStore.getState();
  const projectId = useTreeStore.getState().projectId ?? "";
  for (const id of ids) {
    try {
      await updateAnnotationStatus(id, "resolved", projectId);
    } catch {
      /* ignore individual failure; orphan-state will surface in panel */
    }
    store.updateAnnotationStatus(id, "resolved");
  }
  if (editor && sceneId) {
    const next =
      useAnnotationStore.getState().annotationsByScene.get(sceneId) ?? [];
    applyAnnotationsToEditor(editor, next);
  }
}

/**
 * Mirrors Rust `strong_normalize`: 空白・句読点・記号・括弧類を除去し小文字化。
 * 表現揺れ (末尾の句点・大小文字・空白差) を吸収して suggestion と replacement を
 * 同一視するためのキー正規化。
 */
function strongNormalize(s: string): string {
  let out = "";
  for (const ch of s) {
    if (STRIPPABLE.has(ch) || /\s/u.test(ch)) continue;
    out += ch.toLowerCase();
  }
  return out;
}

const STRIPPABLE = new Set<string>([
  // 日本語句読点
  "。",
  "、",
  "．",
  "，",
  "・",
  "：",
  "；",
  "！",
  "？",
  "〜",
  "～",
  "…",
  "‥",
  // 日本語括弧
  "「",
  "」",
  "『",
  "』",
  "（",
  "）",
  "【",
  "】",
  "［",
  "］",
  "〈",
  "〉",
  "《",
  "》",
  "〔",
  "〕",
  "｛",
  "｝",
  "“", // “
  "”", // ”
  "‘", // ‘
  "’", // ’
  // 英語句読点・記号
  ".",
  ",",
  ":",
  ";",
  "!",
  "?",
  "/",
  "\\",
  "|",
  "(",
  ")",
  "[",
  "]",
  "{",
  "}",
  '"',
  "'",
  "`",
  "-",
  "_",
]);
