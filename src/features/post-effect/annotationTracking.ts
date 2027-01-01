import type { Editor } from "@tiptap/core";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";
import type { TrackedRange } from "./resolveAnnotationRange";

/**
 * 開いている間、注釈の位置を編集に追従させる（保存はしない。DB の形と時機は変えない）。
 * 値: 注釈の id → 今の範囲（両端は挿入を含めて写す。空になった範囲も持つ）。null は、もう使わない注釈。
 * 無い id は、まだ追っていない注釈。
 */
export type TrackedMap = Map<string, TrackedRange>;

/** 注釈の位置を一度に差し替えるための meta。applyAnnotationsToEditor が付ける。 */
export const ANNOTATION_TRACK_META = "annotationTrackSet";

export const annotationTrackingKey = new PluginKey<TrackedMap>(
  "annotationTracking",
);

/** 文書全体を置き換えた（場面の読み込みなど）か。その時は、追っていた位置を全部捨てる。 */
function replacesWholeDoc(tr: Transaction): boolean {
  const size = tr.before.content.size;
  return tr.steps.some(
    (step) =>
      step instanceof ReplaceStep && step.from <= 1 && step.to >= size - 1,
  );
}

export const annotationTrackingPlugin = new Plugin<TrackedMap>({
  key: annotationTrackingKey,
  state: {
    init: () => new Map(),
    apply(tr, value) {
      const set = tr.getMeta(ANNOTATION_TRACK_META) as TrackedMap | undefined;
      if (set) return set;
      if (!tr.docChanged || value.size === 0) return value;
      // 文書ごと入れ替えた（場面の読み込みなど）時は、前の位置を捨てる。保存位置から探し直す。
      if (replacesWholeDoc(tr)) return new Map();
      const next: TrackedMap = new Map();
      for (const [id, range] of value) {
        if (range === null) {
          next.set(id, null);
          continue;
        }
        // 両端とも挿入を含めて写す。隣に打った字は範囲に入るが、引用と照らして縮める（locate の側）。
        // 打ち消しの復元で範囲が元へ戻るように、範囲が空になっても持つ。
        const from = tr.mapping.map(range.from, -1);
        const to = tr.mapping.map(range.to, 1);
        next.set(id, { from, to });
      }
      return next;
    },
  },
});

/** エディタに追跡のプラグインを入れる（入っていれば何もしない）。 */
export function ensureAnnotationTracking(editor: Editor): void {
  if (!editor.state.plugins.includes(annotationTrackingPlugin)) {
    editor.registerPlugin(annotationTrackingPlugin);
  }
}

/** 注釈の今の位置。undefined は、まだ追っていない注釈。 */
export function trackedRangeOf(
  editor: Editor,
  annotationId: string,
): TrackedRange | undefined {
  return annotationTrackingKey.getState(editor.state)?.get(annotationId);
}
