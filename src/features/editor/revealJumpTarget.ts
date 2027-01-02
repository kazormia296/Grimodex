import type { Editor } from "@tiptap/react";

import { markRangeIn } from "./anchorLoads";
import { hasFocusedOtherInput } from "./useRequestedEditorFocus";

/** 保存された範囲を選んで見せる。端が字の途中なら、その字を含めて選ぶ。 */
export function selectAndReveal(
  editor: Editor,
  { fromPos, toPos }: { fromPos: number; toPos: number },
): void {
  const { doc } = editor.state;
  if (toPos <= doc.content.size) {
    editor.commands.setTextSelection(
      markRangeIn(doc, fromPos, toPos) ?? { from: fromPos, to: toPos },
    );
  }
  revealJumpTarget(editor);
}

/**
 * ジャンプ先を画面に出す。別の入力欄で打っていなければ本文へ焦点を移す。
 * ProseMirror の scrollIntoView は DOM の選択が本文の外にあると動かないので、
 * 焦点を移す時は移してから呼び、移さない時は DOM を直接スクロールする。
 */
export function revealJumpTarget(editor: Editor): void {
  if (!hasFocusedOtherInput()) {
    editor.view.focus();
    editor.commands.scrollIntoView();
    return;
  }
  const { node } = editor.view.domAtPos(editor.state.selection.from);
  const target = node instanceof Element ? node : node.parentElement;
  target?.scrollIntoView({ block: "center", inline: "nearest" });
}
