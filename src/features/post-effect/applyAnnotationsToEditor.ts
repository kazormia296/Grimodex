import type { Editor } from "@tiptap/core";
import type { PostEffectAnnotation } from "./types";
import { locateAnnotation } from "./resolveAnnotationRange";
import {
  ANNOTATION_TRACK_META,
  annotationTrackingKey,
  ensureAnnotationTracking,
  type TrackedMap,
} from "./annotationTracking";
import { ANNOTATION_REBUILD_META } from "./AnnotationPlugin";
import { isLiveReaderAnnotation } from "./liveReaderAnnotation";

/**
 * Applies annotation marks to the TipTap editor as peAnnotation marks.
 * Clears all existing peAnnotation marks first, then re-applies open ones.
 * Call this after scene load, after a post-effect run completes, and whenever
 * a user closes an annotation (resolved / dismissed) so the editor underline
 * disappears in sync with the panel.
 *
 * The DB `range_start`/`range_end` stored from a fresh consistency run are byte
 * offsets into the whitespace-normalized plain text (see Rust `find_text_position`),
 * which do NOT line up with ProseMirror positions (especially for Japanese, where
 * 1 char = 3 bytes and paragraph boundaries add PM positions). So we resolve each
 * annotation's true PM range from `textSnapshot` via `locateAnnotation`,
 * using the stored range only to pick the exact match when there are several.
 * While the editor is open, the position each annotation was last seen at is
 * followed through the transaction mapping (annotationTracking.ts), and that
 * position is used instead of the stored one when its text still matches.
 * A place that is found gets the underline even when it crosses a paragraph
 * break, ruby or a mention; applying a fix there is refused by
 * `resolveAnnotationRange` (the `replaceable` judgement). Without a found place
 * the annotation gets no underline.
 */
export function applyAnnotationsToEditor(
  editor: Editor | null,
  annotations: PostEffectAnnotation[],
): void {
  if (!editor) return;
  ensureAnnotationTracking(editor);
  // 編集で追っている位置（開いている間に写されたもの）。無い注釈は保存された位置で決める。
  const tracked: TrackedMap =
    annotationTrackingKey.getState(editor.state) ?? new Map();
  const next: TrackedMap = new Map();
  editor
    .chain()
    .command(({ tr }) => {
      tr.setMeta("programmaticInsert", true);
      tr.setMeta(ANNOTATION_REBUILD_META, true);
      const schema = tr.doc.type.schema;
      const markType = schema.marks["peAnnotation"];
      if (!markType) return true;
      const docSize = tr.doc.content.size;
      if (docSize > 2) tr.removeMark(1, docSize - 1, markType);
      for (const ann of annotations) {
        // dismissed / resolved (= closed) はオーバーレイから外す。
        // 旧仕様は dismissed のみ除外で resolved が underline され続けていた。
        if (ann.status !== "open") continue;
        const located = locateAnnotation(
          tr.doc,
          {
            rangeStart: ann.rangeStart,
            rangeEnd: ann.rangeEnd,
            textSnapshot: ann.textSnapshot,
          },
          tracked.get(ann.id),
        );
        if (!located) {
          // 場所が決まらなければ、追っている範囲は持ったまま（適用しない）。
          // 打ち消しの復元で引用が戻れば、同じ場所に付き直す。別の場所へは移さない。
          const prior = tracked.get(ann.id);
          if (prior !== undefined) next.set(ann.id, prior);
          continue;
        }
        // 下線は場所が決まれば出す。置き換えてよいかは適用の側で決める。
        next.set(ann.id, { from: located.from, to: located.to });
        tr.addMark(
          located.from,
          located.to,
          markType.create({
            annotationId: ann.id,
            category: ann.category,
            severity: ann.severity ?? "warning",
            status: ann.status,
            live: isLiveReaderAnnotation(ann),
          }),
        );
      }
      tr.setMeta(ANNOTATION_TRACK_META, next);
      return true;
    })
    .run();
}
