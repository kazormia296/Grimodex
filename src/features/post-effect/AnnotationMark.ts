import { Mark, mergeAttributes } from "@tiptap/core";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";
import { markedInlineNodes, removeAnnotationMarks } from "./annotationSpans";

/**
 * 一度付けた注釈 id の集合。位置は持たない（位置は文書の印が持つ）。
 * 語を消した注釈を別の場所へ移さないために使う。文書を丸ごと入れ替えると空になる。
 */
export const peAnnotationIdsKey = new PluginKey<ReadonlySet<string>>(
  "peAnnotationIds",
);

/** 文書の全部を置き換える変更か（setContent、相手の画面からの更新）。 */
function replacesWholeDoc(tr: Transaction, oldSize: number): boolean {
  return tr.steps.some(
    (step) =>
      step instanceof ReplaceStep && step.from === 0 && step.to === oldSize,
  );
}

/** 変換後の文書で、挿入された範囲（変換の後の位置）。 */
function insertedRangesOf(
  tr: Transaction,
): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = [];
  tr.mapping.maps.forEach((map, i) => {
    map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      if (newEnd <= newStart) return;
      const rest = tr.mapping.slice(i + 1);
      out.push({ from: rest.map(newStart, 1), to: rest.map(newEnd, -1) });
    });
  });
  return out;
}

export const AnnotationMark = Mark.create({
  name: "peAnnotation",
  inclusive: false,
  // 同じ文字に、別の注釈の印を重ねられる（入れ子）。既定は同じ型の印を排他にして、
  // 内側の注釈が外側の印を割ってしまうため、排他をなくす。
  excludes: "",

  addAttributes() {
    return {
      annotationId: {
        default: null,
        parseHTML: (el) => el.getAttribute("data-pe-ann-id") ?? null,
        renderHTML: (attrs) =>
          attrs.annotationId ? { "data-pe-ann-id": attrs.annotationId } : {},
      },
      category: {
        default: "consistency_anchor",
        parseHTML: (el) =>
          el.getAttribute("data-pe-category") ?? "consistency_anchor",
        renderHTML: (attrs) =>
          attrs.category ? { "data-pe-category": attrs.category } : {},
      },
      severity: {
        default: "warning",
        parseHTML: (el) => el.getAttribute("data-pe-severity") ?? "warning",
        renderHTML: (attrs) =>
          attrs.severity ? { "data-pe-severity": attrs.severity } : {},
      },
      status: {
        default: "open",
        parseHTML: (el) => el.getAttribute("data-pe-status") ?? "open",
        renderHTML: (attrs) =>
          attrs.status ? { "data-pe-status": attrs.status } : {},
      },
      live: {
        default: false,
        parseHTML: (el) => el.getAttribute("data-pe-live") === "true",
        renderHTML: (attrs) =>
          attrs.live === true ? { "data-pe-live": "true" } : {},
      },
    };
  },

  addProseMirrorPlugins() {
    return [
      new Plugin<ReadonlySet<string>>({
        key: peAnnotationIdsKey,
        state: {
          init: () => new Set<string>(),
          apply(tr, value, oldState) {
            let next = value;
            if (
              tr.docChanged &&
              replacesWholeDoc(tr, oldState.doc.content.size)
            ) {
              next = new Set<string>();
            }
            const meta = tr.getMeta(peAnnotationIdsKey) as
              | { add?: string[] }
              | undefined;
            if (meta?.add && meta.add.length > 0) {
              next = new Set([...next, ...meta.add]);
            }
            return next;
          },
        },
      }),
      // 貼り付け・ドロップで挿入された印のうち、同じ id の印が挿入の外（元の文）に既にあるものを落とす。
      // 移動（ドラッグで動かす）は、元の文を同じ変更で消すので、元が無く、印ごと移る。
      // 移動かコピーかは ProseMirror がドロップの時に決めるので、ここでは結果だけを見る。
      new Plugin({
        key: new PluginKey("peAnnotationPasteDedupe"),
        appendTransaction(transactions, _oldState, newState) {
          if (transactions.length !== 1) return null;
          const tr = transactions[0]!;
          const ui = tr.getMeta("uiEvent");
          if (!tr.docChanged || (ui !== "drop" && ui !== "paste")) return null;
          const inserted = insertedRangesOf(tr);
          if (inserted.length === 0) return null;
          const overlaps = (hit: { from: number; to: number }) =>
            inserted.some((r) => hit.from < r.to && r.from < hit.to);
          const insertedIds = new Set<string>();
          for (const hit of markedInlineNodes(newState.doc)) {
            if (!overlaps(hit)) continue;
            const id = hit.mark.attrs.annotationId as string | null;
            if (id) insertedIds.add(id);
          }
          const next = newState.tr;
          let changed = false;
          for (const id of insertedIds) {
            const outside = markedInlineNodes(newState.doc, id).some(
              (hit) => !overlaps(hit),
            );
            if (!outside) continue;
            for (const r of inserted) removeAnnotationMarks(next, id, r);
            changed = true;
          }
          return changed ? next : null;
        },
      }),
    ];
  },

  parseHTML() {
    return [{ tag: "span[data-pe-annotation]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "span",
      mergeAttributes({ "data-pe-annotation": "" }, HTMLAttributes),
      0,
    ];
  },
});
