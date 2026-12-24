import { useEffect } from "react";
import { useEditorSessionStore } from "./editorSessionStore";
import type { GroupIndex } from "./tabStore";

interface RequestedEditorFocusOptions {
  groupIndex: GroupIndex;
  ready: boolean;
  focus: () => void;
}

function hasFocusedOtherInput(): boolean {
  const active = document.activeElement;
  // 分割を開くと左の本文に先に焦点が入る。チャットも TipTap なので本文だけを除く。
  return (
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement ||
    (active instanceof HTMLElement &&
      active.isContentEditable &&
      !active.matches(
        '[data-editor-input-authority="workspace"] [data-editor-pane-body]',
      ))
  );
}

/**
 * Consume an explicit focus handoff both for a document that is still loading
 * and for an already-loaded pane that was merely revealed on phone.
 */
export function useRequestedEditorFocus({
  groupIndex,
  ready,
  focus,
}: RequestedEditorFocusOptions): void {
  useEffect(() => {
    if (!ready) return;
    let disposed = false;
    let focusFrame: number | null = null;

    const fulfill = (): void => {
      if (
        disposed ||
        !useEditorSessionStore.getState().consumeEditorFocusRequest(groupIndex)
      ) {
        return;
      }
      if (focusFrame !== null) cancelAnimationFrame(focusFrame);
      // 別の欄での入力を優先し、要求は残さない。描画までの移動も確認する。
      if (hasFocusedOtherInput()) return;
      focusFrame = requestAnimationFrame(() => {
        focusFrame = null;
        if (!disposed && !hasFocusedOtherInput()) focus();
      });
    };

    fulfill();
    const unsubscribe = useEditorSessionStore.subscribe((state, previous) => {
      if (
        state.focusRequests[groupIndex] &&
        !previous.focusRequests[groupIndex]
      ) {
        fulfill();
      }
    });
    return () => {
      disposed = true;
      unsubscribe();
      if (focusFrame !== null) cancelAnimationFrame(focusFrame);
    };
  }, [focus, groupIndex, ready]);
}
