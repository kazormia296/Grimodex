import { Mark, mergeAttributes } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Mapping, ReplaceStep } from "@tiptap/pm/transform";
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

/** 根の変更で挿入された範囲を、その後の変更（まとめて all）で写した位置（変換の後の文書）。 */
function insertedRangesOf(
  root: Transaction,
  all: Mapping,
): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = [];
  root.mapping.maps.forEach((map, i) => {
    map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      if (newEnd <= newStart) return;
      const rest = all.slice(i + 1);
      out.push({ from: rest.map(newStart, 1), to: rest.map(newEnd, -1) });
    });
  });
  return out;
}

/**
 * 同じ id の印の文字を、挿入の範囲の中と外に分けて、文字の列にする（ルビは base の文字）。
 * 範囲をまたぐ印は、範囲ごとに切って数える。
 */
function textsOfMark(
  doc: ProseMirrorNode,
  id: string,
  inserted: Array<{ from: number; to: number }>,
): { inside: string; outside: string } {
  const text = (from: number, to: number) =>
    from < to
      ? doc.textBetween(from, to, "", (leaf: ProseMirrorNode) =>
          String(leaf.attrs.base ?? ""),
        )
      : "";
  let inside = "";
  let outside = "";
  for (const hit of markedInlineNodes(doc, id)) {
    const cuts = inserted
      .filter((r) => r.from < hit.to && hit.from < r.to)
      .sort((x, y) => x.from - y.from);
    let pos = hit.from;
    for (const r of cuts) {
      const from = Math.max(r.from, hit.from);
      const to = Math.min(r.to, hit.to);
      outside += text(pos, from);
      inside += text(from, to);
      pos = Math.max(pos, to);
    }
    outside += text(pos, hit.to);
  }
  return { inside, outside };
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
              | { add?: string[]; remove?: string[] }
              | undefined;
            if (meta?.remove && meta.remove.length > 0) {
              const gone = new Set(meta.remove);
              next = new Set([...next].filter((id) => !gone.has(id)));
            }
            if (meta?.add && meta.add.length > 0) {
              next = new Set([...next, ...meta.add]);
            }
            return next;
          },
        },
      }),
      // 貼り付け・ドロップの後、挿入された範囲の印のうち、同じ id の文字が挿入の外にも残るものを外す。
      // 根の変更が先頭にあり、自動リンクなど後から足された変更も、挿入の範囲を写すために含める。
      // 移動かコピーかは ProseMirror がドロップの時に決めるので、結果だけを見る。
      new Plugin({
        key: new PluginKey("peAnnotationPasteDedupe"),
        appendTransaction(transactions, _oldState, newState) {
          const root = transactions[0];
          if (!root?.docChanged) return null;
          const ui = root.getMeta("uiEvent");
          if (ui !== "drop" && ui !== "paste") return null;
          const all = new Mapping();
          for (const t of transactions) all.appendMapping(t.mapping);
          const inserted = insertedRangesOf(root, all);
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
            const { inside, outside } = textsOfMark(newState.doc, id, inserted);
            // 貼った文字が同じ id の残りの文字に含まれるときだけ写しとみなして外す。
            // 印の文字を切って同じ場所へ戻した時は、残りに含まれないので残す。
            if (inside === "" || !outside.includes(inside)) continue;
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
