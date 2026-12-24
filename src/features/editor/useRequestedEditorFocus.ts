import { useEffect } from "react";
import { useEditorSessionStore } from "./editorSessionStore";
import type { GroupIndex } from "./tabStore";

interface RequestedEditorFocusOptions {
  groupIndex: GroupIndex;
  ready: boolean;
  focus: () => void;
}

export function hasFocusedOtherInput(): boolean {
  const active = document.activeElement;
  // 中央の本文間では移動できる。チャットや広い Codex も TipTap なので区別する。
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
      const session = useEditorSessionStore.getState();
      if (disposed || !session.focusRequests[groupIndex]) return;
      if (focusFrame !== null) cancelAnimationFrame(focusFrame);
      if (hasFocusedOtherInput()) {
        session.consumeEditorFocusRequest(groupIndex);
        return;
      }
      // 他方の本文で入力が始まれば、描画直前まで要求を取り消せるようにする。
      focusFrame = requestAnimationFrame(() => {
        focusFrame = null;
        if (disposed || !session.consumeEditorFocusRequest(groupIndex)) return;
        if (!hasFocusedOtherInput()) focus();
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
