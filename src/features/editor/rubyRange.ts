import { closeHistory } from "@tiptap/pm/history";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import {
  createCodexMatcher,
  type CodexMatchTarget,
} from "@/features/codex/codexMatcher";
import { flattenDocForCodex } from "./codexDocFlatten";
import { rubyNodeForRange, unsetRubyInRange } from "./RubyNode";

/** ポインタの下にある、ルビか Codex の項目名（name / 別名の表記）。 */
export interface RubyTarget {
  kind: "ruby" | "name";
  from: number;
  to: number;
  /** ルビの親文字、または本文にある表記のまま。 */
  surface: string;
}

/**
 * 前後の入力と混ざらない、1 回の取り消しで戻る編集として dispatch する。
 * 後ろの空の transaction は、続けて打った文字が同じ取り消しにまとまるのを防ぐ。
 */
function dispatchAsOwnUndoStep(
  view: EditorView,
  tr: EditorView["state"]["tr"],
): boolean {
  // 継いだ作者の印を、AiEditedPlugin が「人の編集」として外さないようにする。
  tr.setMeta("programmaticInsert", true);
  view.dispatch(closeHistory(tr));
  if (view.isDestroyed || view.state.doc.eq(tr.before)) return false;
  view.dispatch(closeHistory(view.state.tr));
  return true;
}

/** 範囲の字を、文字ごとの作者の印を保ったままルビにする。範囲の字が base と違えば何もしない。 */
export function applyRubyToRange(
  view: EditorView,
  { from, to, surface }: Pick<RubyTarget, "from" | "to" | "surface">,
  annotation: string,
  prepare?: (tr: EditorView["state"]["tr"]) => void,
): boolean {
  const reading = annotation.trim();
  const { doc, tr } = view.state;
  if (!view.editable || !reading || to > doc.content.size) return false;
  const $from = doc.resolve(from);
  if (!$from.sameParent(doc.resolve(to))) return false;
  const node = rubyNodeForRange(doc, from, to, surface, reading);
  if (
    !node ||
    !$from.parent.canReplaceWith(
      $from.index(),
      doc.resolve(to).indexAfter(),
      node.type,
    )
  ) {
    return false;
  }
  tr.replaceWith(from, to, node);
  prepare?.(tr);
  return dispatchAsOwnUndoStep(view, tr);
}

/** そのルビだけを外し、親文字を文字ごとの作者の印ごと戻す。 */
export function removeRubyAt(view: EditorView, target: RubyTarget): boolean {
  if (!view.editable) return false;
  const node = view.state.doc.nodeAt(target.from);
  if (node?.type.name !== "ruby" || node.attrs.base !== target.surface) {
    return false;
  }
  const { tr } = view.state;
  unsetRubyInRange(tr, target.from, target.from + node.nodeSize);
  return dispatchAsOwnUndoStep(view, tr);
}

/**
 * ルビを置ける textblock（ルビを持てない所とコードは除く）の中の、pos の字を含む
 * ルビか Codex の項目名を返す。名前の照合は本文のハイライトと同じ規則。
 */
export function rubyTargetAt(
  doc: ProseMirrorNode,
  pos: number,
  entries: CodexMatchTarget[],
): RubyTarget | null {
  const ruby = doc.type.schema.nodes.ruby;
  if (!ruby || pos < 0 || pos >= doc.content.size) return null;
  const node = doc.nodeAt(pos);
  if (!node?.isInline) return null;
  if (node.type === ruby) {
    return {
      kind: "ruby",
      from: pos,
      to: pos + node.nodeSize,
      surface: String(node.attrs.base ?? ""),
    };
  }
  const $pos = doc.resolve(pos);
  if (!node.isText || !$pos.parent.isTextblock || $pos.parent.type.spec.code) {
    return null;
  }

  // 照合は段落ごとに閉じる（境界の改行は名前に含まれない）。
  const { text, flatPmPos } = flattenDocForCodex($pos.parent);
  const start = $pos.start();
  for (const match of createCodexMatcher(entries)(text)) {
    const from = start + flatPmPos[match.from]!;
    const to = start + flatPmPos[match.to - 1]! + 1;
    if (pos < from || pos >= to) continue;
    let plain = true;
    doc.nodesBetween(from, to, (child) => {
      // 言及や改行を挟む一致は、ルビにするとその中身が消えるので対象にしない。
      if (child.isInline && !child.isText && child.type !== ruby) plain = false;
    });
    return plain
      ? { kind: "name", from, to, surface: text.slice(match.from, match.to) }
      : null;
  }
  return null;
}

/** 右クリックした座標の下の、ルビか Codex の項目名。 */
export function rubyTargetAtCoords(
  view: EditorView,
  event: Pick<MouseEvent, "clientX" | "clientY" | "target">,
  entries: CodexMatchTarget[],
): RubyTarget | null {
  const { target } = event;
  if (!view.editable || !(target instanceof Element)) return null;
  if (!view.dom.contains(target)) return null;
  const atom = target.closest(".ruby-atom");
  if (atom)
    return rubyTargetAt(view.state.doc, view.posAtDOM(atom, 0), entries);

  const hit = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (!hit) return null;
  // posAtCoords は近い方の境目を返すので、前後どちらの字の上かを字の矩形で決める。
  // 行末の余白など、どの字の上でもない所では何も返さない。
  for (const pos of [hit.pos, hit.pos - 1]) {
    if (isOverChar(view, pos, event)) {
      return rubyTargetAt(view.state.doc, pos, entries);
    }
  }
  return null;
}

function isOverChar(
  view: EditorView,
  pos: number,
  { clientX, clientY }: Pick<MouseEvent, "clientX" | "clientY">,
): boolean {
  if (pos < 0 || !view.state.doc.nodeAt(pos)?.isText) return false;
  const start = view.domAtPos(pos, 1);
  const end = view.domAtPos(pos + 1, -1);
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return [...range.getClientRects()].some(
    (rect) =>
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom,
  );
}
