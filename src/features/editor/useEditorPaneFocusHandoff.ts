import { useCallback, useEffect, type RefObject } from "react";
import type { Editor } from "@tiptap/react";

import { isEditorViewReady } from "@/features/editor/isEditorViewReady";
import { useTabStore, type GroupIndex } from "./tabStore";

/**
 * 分割表示の本文の焦点の受け渡し。`workspaceEditor` で打ち始めたら他のグループの
 * 保留中の要求を捨て、戻り値は読み込んだ本文へ焦点を移す。
 */
export function useEditorPaneFocusHandoff(
  editorRef: RefObject<Editor | null>,
  workspaceEditor: Editor | null,
  groupIndex: GroupIndex,
) {
  useEffect(() => {
    if (!workspaceEditor) return;
    const body = workspaceEditor.view.dom;
    const cancelOtherFocus = () => {
      useTabStore
        .getState()
        .consumeEditorFocusRequest(groupIndex === 0 ? 1 : 0);
    };
    // ProseMirror が改行・元に戻す・貼り付けを処理すると beforeinput が来ない。
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Enter" ||
        ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z")
      )
        cancelOtherFocus();
    };
    body.addEventListener("keydown", onKeyDown);
    body.addEventListener("paste", cancelOtherFocus);
    body.addEventListener("beforeinput", cancelOtherFocus);
    body.addEventListener("compositionstart", cancelOtherFocus);
    return () => {
      body.removeEventListener("keydown", onKeyDown);
      body.removeEventListener("paste", cancelOtherFocus);
      body.removeEventListener("beforeinput", cancelOtherFocus);
      body.removeEventListener("compositionstart", cancelOtherFocus);
    };
  }, [groupIndex, workspaceEditor]);

  return useCallback(() => {
    const ed = editorRef.current;
    if (!isEditorViewReady(ed)) return;
    // TipTap の focus コマンドはさらに 1 フレーム待つので、判定した時点で移す。
    ed.view.focus();
    ed.commands.scrollIntoView();
  }, [editorRef]);
}
