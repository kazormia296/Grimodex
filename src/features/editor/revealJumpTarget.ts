import type { Editor } from "@tiptap/react";

import { hasFocusedOtherInput } from "./useRequestedEditorFocus";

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
