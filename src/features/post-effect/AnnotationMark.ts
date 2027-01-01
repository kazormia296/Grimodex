import { Mark, mergeAttributes } from "@tiptap/core";
import {
  Fragment,
  Slice,
  type Node as ProseMirrorNode,
} from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";

/**
 * 一度付けた注釈 id の集合。位置は持たない（位置は文書の印が持つ）。
 * 語を消した注釈を別の場所へ移さないために使う。文書を丸ごと入れ替えると空になる。
 */
export const peAnnotationIdsKey = new PluginKey<ReadonlySet<string>>(
  "peAnnotationIds",
);

/** 指定した id の印を node から外す（テキストの印だけを見る）。 */
function dropAnnotationMarks(
  node: ProseMirrorNode,
  ids: ReadonlySet<string>,
): ProseMirrorNode {
  if (node.isText) {
    const marks = node.marks.filter(
      (m) => !(m.type.name === "peAnnotation" && ids.has(m.attrs.annotationId)),
    );
    return marks.length === node.marks.length ? node : node.mark(marks);
  }
  if (node.isLeaf) return node;
  const children: ProseMirrorNode[] = [];
  node.forEach((child) => children.push(dropAnnotationMarks(child, ids)));
  return node.copy(Fragment.fromArray(children));
}

/** 文書の全部を置き換える変更か（setContent、相手の画面からの更新）。 */
function replacesWholeDoc(tr: Transaction, oldSize: number): boolean {
  return tr.steps.some(
    (step) =>
      step instanceof ReplaceStep && step.from === 0 && step.to === oldSize,
  );
}

export const AnnotationMark = Mark.create({
  name: "peAnnotation",
  inclusive: false,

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
      new Plugin({
        key: new PluginKey("peAnnotationPasteDedupe"),
        props: {
          // 貼る側の印のうち、同じ id の印が文書に既にあるものを落とす。
          // 切り取り→貼り付けは元が無いので、印ごと移る。
          // ドラッグで動かす（move）は、元の文を同じ操作で消すので、印ごと移る。
          transformPasted(slice, view) {
            if (view.dragging?.move) return slice;
            const present = new Set<string>();
            view.state.doc.descendants((node) => {
              for (const m of node.marks) {
                if (m.type.name === "peAnnotation" && m.attrs.annotationId) {
                  present.add(m.attrs.annotationId);
                }
              }
            });
            if (present.size === 0) return slice;
            const nodes: ProseMirrorNode[] = [];
            slice.content.forEach((node) =>
              nodes.push(dropAnnotationMarks(node, present)),
            );
            return new Slice(
              Fragment.fromArray(nodes),
              slice.openStart,
              slice.openEnd,
            );
          },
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
