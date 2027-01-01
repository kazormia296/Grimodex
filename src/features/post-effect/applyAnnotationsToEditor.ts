import type { Editor } from "@tiptap/core";
import type { Mark, MarkType } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import type { PostEffectAnnotation } from "./types";
import { ANNOTATION_REBUILD_META } from "./AnnotationPlugin";
import { isLiveReaderAnnotation } from "./liveReaderAnnotation";
import { peAnnotationIdsKey } from "./AnnotationMark";
import {
  ANNOTATION_MARK,
  appliedSpanFor,
  markIdsIn,
  markSpansOf,
  placementSpanFor,
} from "./annotationSpans";
import type { ResolvedRange } from "./resolveAnnotationRange";

export interface ApplyAnnotationsOptions {
  /**
   * 一覧がその場面の注釈の全部である時だけ true にする（場面の読み込み）。
   * true の時は、一覧に無い id の印も外す（別の場面から切り取って貼った印）。
   * 既定の false では、一覧に無い id の印は外さない（一覧をまだ読み込んでいない間）。
   */
  listComplete?: boolean;
}

const EMPTY_IDS: ReadonlySet<string> = new Set<string>();

function removeMarksOf(tr: Transaction, id: string): void {
  const hits: Array<{ from: number; to: number; mark: Mark }> = [];
  tr.doc.descendants((node, pos) => {
    if (!node.isText) return true;
    const mark = node.marks.find(
      (m) => m.type.name === ANNOTATION_MARK && m.attrs.annotationId === id,
    );
    if (mark) hits.push({ from: pos, to: pos + node.nodeSize, mark });
    return false;
  });
  for (const hit of hits) tr.removeMark(hit.from, hit.to, hit.mark);
}

function addAnnotationMark(
  tr: Transaction,
  markType: MarkType,
  span: ResolvedRange,
  ann: PostEffectAnnotation,
): void {
  tr.addMark(
    span.from,
    span.to,
    markType.create({
      annotationId: ann.id,
      category: ann.category,
      severity: ann.severity ?? "warning",
      status: ann.status,
      live: isLiveReaderAnnotation(ann),
    }),
  );
}

/**
 * 注釈の印を本文に付け直す。文書の印が正本で、既にある印は動かさない。
 *
 * 1. 閉じた注釈（resolved・dismissed）の印を外す。一覧が完全な時は、一覧に無い id の印も外す。
 * 2. 同じ id の印が離れて二か所にあるなら、印で決めず、下線を出さない（印を外す）。
 * 3. 印が一つあるなら動かさない。打ち直しで引用より短くなった時だけ、重なる一致へ広げる。
 * 4. 印が無い開いた注釈は、保存位置が引用と一致すればそこに付ける。一度付けた id は、
 *    場所を探さない（語を消した後に別の語へ移らない）。初めての id は、引用の一致が一つの時に付ける。
 *
 * 印の付け直し・外しは文書の編集ではないので、undo の 1 手に数えない（addToHistory:false）。
 */
export function applyAnnotationsToEditor(
  editor: Editor | null,
  annotations: PostEffectAnnotation[],
  options: ApplyAnnotationsOptions = {},
): void {
  if (!editor) return;
  editor
    .chain()
    .command(({ tr, state }) => {
      tr.setMeta("programmaticInsert", true);
      tr.setMeta("addToHistory", false);
      tr.setMeta(ANNOTATION_REBUILD_META, true);
      const markType = tr.doc.type.schema.marks["peAnnotation"];
      if (!markType) return true;
      const placed = peAnnotationIdsKey.getState(state) ?? EMPTY_IDS;
      const listed = new Map(annotations.map((a) => [a.id, a] as const));

      // 1) 閉じた注釈、一覧に無い id（一覧が完全な時だけ）の印を外す。
      for (const id of markIdsIn(tr.doc)) {
        const ann = listed.get(id);
        const keep = ann ? ann.status === "open" : !options.listComplete;
        if (keep) continue;
        removeMarksOf(tr, id);
      }

      // 2)〜4) 開いた注釈。
      const seen: string[] = [];
      for (const ann of annotations) {
        if (ann.status !== "open") continue;
        const spans = markSpansOf(tr.doc, ann.id);
        if (spans.length > 1) {
          removeMarksOf(tr, ann.id);
          continue;
        }
        if (spans.length === 1) {
          const span = spans[0]!;
          const target = appliedSpanFor(tr.doc, ann.id, ann.textSnapshot);
          if (target && (target.from !== span.from || target.to !== span.to)) {
            removeMarksOf(tr, ann.id);
            addAnnotationMark(tr, markType, target, ann);
          }
          seen.push(ann.id);
          continue;
        }
        const target = placementSpanFor(tr.doc, ann, !placed.has(ann.id));
        if (target) {
          addAnnotationMark(tr, markType, target, ann);
          seen.push(ann.id);
        }
      }
      if (seen.length > 0) tr.setMeta(peAnnotationIdsKey, { add: seen });
      return true;
    })
    .run();
}
