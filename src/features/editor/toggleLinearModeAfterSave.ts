/**
 * linear 表示の切替え。分割から linear へ入ると両方の pane が外れるので、先に左右の
 * 本文を保存し、保存できなければ分割のままにする。
 */
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { hasDirtyRegisteredEditor, saveScene } from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import {
  guardInlineAiPending,
  isInlineAiPending,
} from "./inlineAi/pendingGuard";
import { activeDocumentHasExternalConflict, useTabStore } from "./tabStore";

const MAX_SAVE_ROUNDS = 3;

let saving = false;

type TabSnapshot = ReturnType<typeof useTabStore.getState>;

const hasSplitConflict = (state: TabSnapshot) =>
  activeDocumentHasExternalConflict(state, 0) ||
  activeDocumentHasExternalConflict(state, 1);

const splitDocumentIds = (state: TabSnapshot) =>
  [...new Set([state.activeTabId, state.secondaryActiveTabId])].filter(
    (id) => id !== null,
  );

export async function toggleLinearModeAfterSave(): Promise<void> {
  if (saving) return;
  const state = useTabStore.getState();
  // AI の差分が pending の間と外部競合の間は保存せず、toggleLinearMode の
  // 守りに任せる（pending なら切り替えずに知らせる）。
  if (
    state.isLinearMode ||
    !state.secondaryGroupOpen ||
    isInlineAiPending() ||
    hasSplitConflict(state)
  ) {
    state.toggleLinearMode();
    return;
  }
  saving = true;
  try {
    for (let round = 0; round < MAX_SAVE_ROUNDS; round++) {
      await Promise.all(
        splitDocumentIds(useTabStore.getState()).map(saveScene),
      );
      // ここから toggleLinearMode() まで await を挟まない（待つ間にも打てる）。
      if (guardInlineAiPending()) return;
      const latest = useTabStore.getState();
      if (latest.isLinearMode) return;
      // 保存の登録を持たない詳細欄の未保存は、保存し直しても消えないので数えない。
      const { dirtyEditorInstances } = useEditorSessionStore.getState();
      if (
        hasSplitConflict(latest) ||
        !splitDocumentIds(latest).some((id) =>
          hasDirtyRegisteredEditor(id, dirtyEditorInstances),
        )
      ) {
        latest.toggleLinearMode();
        return;
      }
    }
  } catch {
    // 下の通知へ。
  } finally {
    saving = false;
  }
  toast.error(i18next.t("editor.linearBlockedUnsaved"));
}
