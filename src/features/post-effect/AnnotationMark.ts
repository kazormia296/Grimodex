import { Mark, mergeAttributes } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Mapping, ReplaceStep } from "@tiptap/pm/transform";
import {
  markedInlineNodes,
  plainBetween,
  removeAnnotationMarks,
} from "./annotationSpans";

/**
 * 一度付けた注釈 id の集合。位置は持たない（位置は文書の印が持つ）。
 * 語を消した注釈を別の場所へ移さないために使う。文書を丸ごと入れ替えると空になる。
 */
export const peAnnotationIdsKey = new PluginKey<ReadonlyMap<string, string>>(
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
 * 挿入の外にある同じ id の印の文字を、間に文字（挿入された文字を含む）の無いまとまりごとに文字列にする。
 * 段落の境と、ルビ（保存の引用と同じく文字に数えない）は、まとまりを切らない。
 */
function outsideRunsOf(
  doc: ProseMirrorNode,
  id: string,
  inserted: Array<{ from: number; to: number }>,
): string[] {
  const pieces: Array<{ from: number; to: number }> = [];
  for (const hit of markedInlineNodes(doc, id)) {
    const cuts = inserted
      .filter((r) => r.from < hit.to && hit.from < r.to)
      .sort((x, y) => x.from - y.from);
    let pos = hit.from;
    for (const r of cuts) {
      if (r.from > pos)
        pieces.push({ from: pos, to: Math.min(r.from, hit.to) });
      pos = Math.max(pos, r.to);
    }
    if (pos < hit.to) pieces.push({ from: pos, to: hit.to });
  }
  const runs: Array<{ from: number; to: number }> = [];
  for (const piece of pieces) {
    const last = runs[runs.length - 1];
    if (last && plainBetween(doc, last.to, piece.from) === "") {
      last.to = piece.to;
    } else {
      runs.push({ ...piece });
    }
  }
  return runs.map((run) => plainBetween(doc, run.from, run.to));
}

/** 段落の境の改行を除いて比べる（保存の引用は段落の境に改行を持つことがある）。 */
function withoutNewlines(text: string): string {
  return text.replace(/\n/g, "");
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
      new Plugin<ReadonlyMap<string, string>>({
        key: peAnnotationIdsKey,
        state: {
          init: () => new Map<string, string>(),
          apply(tr, value, oldState) {
            let next = value;
            if (
              tr.docChanged &&
              replacesWholeDoc(tr, oldState.doc.content.size) &&
              tr.getMeta("uiEvent") === undefined
            ) {
              next = new Map<string, string>();
            }
            const meta = tr.getMeta(peAnnotationIdsKey) as
              | {
                  add?: Array<{ id: string; quote: string }>;
                  remove?: string[];
                }
              | undefined;
            if (meta) {
              const copy = new Map(next);
              for (const id of meta.remove ?? []) copy.delete(id);
              for (const { id, quote } of meta.add ?? []) copy.set(id, quote);
              next = copy;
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
          // 文字の無い挿入（ルビだけ、強制改行だけ）は写しではない。切って戻した時に印を外さない。
          if (
            inserted.every(
              (r) => plainBetween(newState.doc, r.from, r.to) === "",
            )
          ) {
            return null;
          }
          const quotes = peAnnotationIdsKey.getState(newState);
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
            const quote = quotes?.get(id);
            // 挿入の外に、引用と同じ文字の並びの印が一つでもあれば、貼った側は写し（貼った文字の印を外す）。
            // 切って同じ場所に貼り直した時は、外に引用が揃わないので残す。
            const needle = quote ? withoutNewlines(quote) : "";
            if (
              !needle ||
              !outsideRunsOf(newState.doc, id, inserted).some((run) =>
                withoutNewlines(run).includes(needle),
              )
            ) {
              continue;
            }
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
