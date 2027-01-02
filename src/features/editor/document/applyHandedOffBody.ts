/**
 * 画面の外で保存した場面の本文（AI の自動の書き足し、伏線の採用など）を、開いている画面に
 * 当てる。受け手の undo の記録は残す。
 *
 * 本文を丸ごと差し替えて記録に積むと、後の undo が古い本文を丸ごと戻し、その後に届いた印まで
 * 消す。消えた印は作者が消した物と見分けられず、次の保存で伏線の行が孤立になる。そこで、行や
 * 記帳から付く印の違いは記録に積まずに当て、文の違いは変わった範囲だけを差し替える。
 *
 * 前提：届く本文の変更は 1 回に 1 か所。
 */
import type { Editor } from "@tiptap/core";
import { Fragment, type Mark, type Node } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";
import { BEAT_STREAM_META } from "@/features/editor/GeneratedProseBlockNode";
import { peAnnotationIdsKey } from "@/features/post-effect/AnnotationMark";
import { resetHistory } from "./historyReset";
import {
  carryRemovedForeshadowMarks,
  recordShownForeshadowMarks,
  removedForeshadowMarks,
} from "./shownForeshadowMarks";

/** 作者の書式ではない印。本文の外の行や記帳から付く。 */
const ROW_MARKS = [
  "foreshadowSetup",
  "foreshadowPayoff",
  "peAnnotation",
  "authorship",
];

const textOf = (doc: Node, from: number, to: number) =>
  doc.textBetween(from, to, "", ({ attrs }) => JSON.stringify(attrs));

const rowMarksOf = (node: Node) =>
  node.marks.filter(({ type }) => ROW_MARKS.includes(type.name));

const foreshadowKey = ({ type, attrs }: Mark) =>
  type.name === "foreshadowSetup"
    ? `setup:${attrs.setupId}`
    : type.name === "foreshadowPayoff"
      ? `payoff:${attrs.foreshadowId}`
      : null;

function foreshadowKeysIn(doc: Node) {
  const keys = new Set<string | null>();
  doc.descendants((node) => {
    for (const mark of node.marks) keys.add(foreshadowKey(mark));
  });
  return keys;
}

/**
 * 2 つの本文の、違う範囲。前と後ろの一致が重なる時は、前を優先する。その時は、範囲を
 * overlap まで前へずらしても同じ本文になる（「同」の隣に「同」を足すと、どちらが足された
 * 物かは決まらない）。
 */
function changedRange(before: Fragment, after: Fragment) {
  const start = before.findDiffStart(after);
  const end = before.findDiffEnd(after);
  if (start === null || !end) return null;
  const overlap = Math.max(0, start - Math.min(end.a, end.b));
  return {
    start,
    before: end.a + overlap,
    after: end.b + overlap,
    overlap,
  };
}

/**
 * 変わっていない文の、行や記帳から付く印を、届いた本文の印に合わせる。届いた伏線の印が
 * 変わった範囲にあり、元からある文の印かもしれない時は false を返す。
 */
function matchRowMarks(tr: Transaction, next: Node): boolean {
  const { doc } = tr;
  const inNext = foreshadowKeysIn(next);
  const shared = new Set(
    [...foreshadowKeysIn(doc)].filter((k) => inNext.has(k)),
  );
  // 同じ行が並ぶと、どの行が足されたかを文だけでは決められない。両方にある伏線の印を手がかりに
  // 残す。版だけの違いは違いに数えない。
  const comparable = (node: Node): Node => {
    const marks = node.marks.flatMap((mark) => {
      if (!ROW_MARKS.includes(mark.type.name)) return [mark];
      const key = foreshadowKey(mark);
      if (!key || !shared.has(key)) return [];
      return [mark.type.create({ ...mark.attrs, baseVersion: null })];
    });
    return node.isText
      ? node.mark(marks)
      : node
          .copy(Fragment.fromArray(node.content.content.map(comparable)))
          .mark(marks);
  };
  const changed = changedRange(
    comparable(doc).content,
    comparable(next).content,
  ) ?? { start: Infinity, before: 0, after: 0, overlap: 0 };

  /** 元からある文かもしれないか。元の本文に同じ文があるか、変わった範囲に収まらない時。 */
  const mayBeOld = (pos: number, end: number) => {
    const { start, after, overlap } = changed;
    return (
      textOf(doc, 0, doc.content.size).includes(textOf(next, pos, end)) ||
      Math.max(0, start - pos) > Math.min(overlap, after - end)
    );
  };

  let certain = true;
  const { marks: types } = doc.type.schema;
  next.descendants((node, pos) => {
    if (!node.isInline) return true;
    const end = pos + node.nodeSize;
    if (end > changed.start && pos < changed.after) {
      const keys = node.marks.map(foreshadowKey);
      if (keys.some((key) => key && !shared.has(key)))
        certain &&= !mayBeOld(pos, end);
      return false;
    }
    const shift = end <= changed.start ? 0 : changed.before - changed.after;
    const [from, to] = [pos + shift, end + shift];
    const marks = rowMarksOf(node);
    let same = true;
    doc.nodesBetween(from, to, (shown) => {
      if (shown.isInline) same &&= sameMarks(rowMarksOf(shown), marks);
    });
    if (same) return false;
    for (const name of ROW_MARKS)
      if (types[name]) tr.removeMark(from, to, types[name]);
    for (const mark of marks) tr.addMark(from, to, mark);
    return false;
  });
  return certain;
}

const sameMarks = (a: readonly Mark[], b: readonly Mark[]) =>
  a.length === b.length && a.every((mark, i) => mark.eq(b[i]!));

export function applyHandedOffBody(editor: Editor, content: object): void {
  const next = editor.schema.nodeFromJSON(content);
  next.check();
  const dispatch = (tr: Transaction) => {
    if (!tr.docChanged) return;
    // 保存済みの本文を映すだけなので、作者の編集に数えない。画面だけにあった注釈の印は
    // ここで外れるので、付けた記録も空にする。
    const placed = peAnnotationIdsKey.getState(editor.state);
    tr.setMeta("preventUpdate", true)
      .setMeta("programmaticInsert", true)
      .setMeta(BEAT_STREAM_META, true)
      .setMeta(peAnnotationIdsKey, { remove: [...(placed?.keys() ?? [])] });
    editor.view.dispatch(tr);
  };

  const removed = removedForeshadowMarks(editor, editor.state.doc);
  const marks = editor.state.tr.setMeta("addToHistory", false);
  const certain = matchRowMarks(marks, next);
  dispatch(marks);

  const { tr, doc } = editor.state;
  const changed = changedRange(doc.content, next.content);
  if (changed) {
    const { start, before, after } = changed;
    tr.step(new ReplaceStep(start, before, next.slice(start, after)));
    // 決められない時は、取り消しで印だけが消えないように、取り消せる記録を空にする。
    if (!certain) resetHistory(tr);
  }
  dispatch(tr);
  recordShownForeshadowMarks(editor);
  carryRemovedForeshadowMarks(editor, removed);
}
