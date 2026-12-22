/**
 * タブを面の間で移す画面の操作の口。
 *
 * 保存が失敗している間に移すと、移した先は保存先の古い文を読み、そこで打つと
 * 元の面で打った文が保存できなくなる。未保存のタブは移す前に保存を終わらせ、
 * 保存できなければ移さずに通知する（打った文は元の面に残る）。未保存でなければ
 * await を挟まずにそのまま移す。
 */
import i18next from "i18next";
import { toast } from "sonner";
import {
  flushAutoSavesForEntity,
  hasPendingOrFailedAutoSaveForEntity,
} from "@/hooks/useAutoSave";
import { debugLog, errorDetail } from "@/lib/debugLog";
import type { DocumentKey } from "./document/documentKey";
import { registeredEditorInstances, saveScene } from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import { isInlineAiPending } from "./inlineAi/pendingGuard";
import {
  activeDocumentHasExternalConflict,
  useTabStore,
  type GroupIndex,
  type TabContentType,
  type TabEntry,
} from "./tabStore";

const DOCUMENT_KIND: Record<TabContentType, DocumentKey["kind"]> = {
  scene: "tree",
  codex: "codex",
  snippet: "snippet",
  chronicle_event: "chronicle-event",
};

/**
 * 移す前に保存を待つ必要があるか。未保存の印に加えて、張られた保存の残りも
 * 見る。別のタブへ切り替えている途中の面は、印を下ろした後も保存が残る。
 */
const needsSave = (nodeId: string, contentType: TabContentType) =>
  useEditorSessionStore.getState().dirtyDocumentIds.has(nodeId) ||
  hasPendingOrFailedAutoSaveForEntity(DOCUMENT_KIND[contentType], nodeId);

/**
 * 保存の口を持つ editor（中央の面）に未保存が残るか。保存の後の判定に使う。
 * 詳細欄は同じ id に印を付けるが、ここから保存できず、移動で外れることもない。
 */
function hasUnsavedPane(nodeId: string): boolean {
  const editors = registeredEditorInstances(nodeId);
  const { dirtyEditorInstances, documentIdsByKey } =
    useEditorSessionStore.getState();
  return Object.entries(dirtyEditorInstances).some(
    ([key, instances]) =>
      documentIdsByKey[key] === nodeId &&
      [...instances].some((instance) => editors.has(instance)),
  );
}

/** 戻った時に、中央の面の未保存が残っていないことまで確かめる。 */
async function saveBeforeMove(nodeId: string, contentType: TabContentType) {
  // 張られた保存（失敗した試行と、切り替え途中の面の分を含む）を先に流し切り、
  // 移した後に書かせない。保存できなければここで reject する。
  await flushAutoSavesForEntity(DOCUMENT_KIND[contentType], nodeId);
  // 保存を待つ間に打たれた分。
  if (hasUnsavedPane(nodeId)) await saveScene(nodeId);
  if (hasUnsavedPane(nodeId)) throw new Error("the document is still unsaved");
}

export interface TabMove {
  nodeId: string;
  fromGroup: GroupIndex;
  toGroup: GroupIndex;
  insertIndex?: number;
  /** 右へ移す時の分割の向き。 */
  createDirection?: "right" | "below";
}

/** `onMoved` は移した後に呼ぶ（保存できずに移さない時は呼ばない）。 */
export function moveTabAfterSave(move: TabMove, onMoved: () => void): void {
  const { nodeId, fromGroup, toGroup } = move;
  const isBlockedByLinearMode = () =>
    toGroup === 1 && useTabStore.getState().isLinearMode;
  if (isBlockedByLinearMode()) return;
  const apply = () => {
    if (isBlockedByLinearMode()) return;
    useTabStore
      .getState()
      .moveTabBetweenGroups(
        nodeId,
        fromGroup,
        toGroup,
        move.insertIndex,
        move.createDirection,
      );
    onMoved();
  };
  const sourceTab = () => {
    const state = useTabStore.getState();
    const tabs = fromGroup === 0 ? state.tabs : state.secondaryTabs;
    return tabs.find((tab) => tab.nodeId === nodeId);
  };
  const tab = sourceTab();
  // store が移動を拒む間は保存を始めず、拒否と案内は store に任せる。
  const refused =
    isInlineAiPending() ||
    activeDocumentHasExternalConflict(useTabStore.getState(), fromGroup) ||
    activeDocumentHasExternalConflict(useTabStore.getState(), toGroup);
  if (!tab || refused || !needsSave(nodeId, tab.contentType)) {
    apply();
    return;
  }
  void saveBeforeMove(nodeId, tab.contentType).then(() => {
    // 保存を待つ間に閉じた・移したタブは動かさない。
    if (sourceTab()) apply();
  }, notifyMoveSaveFailed);
}

function notifyMoveSaveFailed(error: unknown) {
  debugLog.warn("TabMove", "save before move failed", errorDetail(error));
  toast.error(i18next.t("editor.tab.moveSaveFailed"), {
    id: "tab-move-save-failed",
  });
}

export function openInSecondaryAfterSave(
  nodeId: string,
  direction?: "right" | "below",
  onOpened?: () => void,
): void {
  const state = useTabStore.getState();
  if (state.isLinearMode) return;
  const finish = () => {
    const current = useTabStore.getState();
    if (
      current.secondaryGroupOpen &&
      current.secondaryActiveTabId === nodeId &&
      current.activeGroupIndex === 1
    )
      onOpened?.();
  };
  if (state.tabs.some((tab) => tab.nodeId === nodeId)) {
    moveTabAfterSave(
      { nodeId, fromGroup: 0, toGroup: 1, createDirection: direction },
      finish,
    );
    return;
  }
  if (direction) state.openInSecondaryGroupDirectional(nodeId, direction);
  else state.openInSecondaryGroup(nodeId);
  finish();
}

let pendingMerge: TabEntry[] | undefined;

export function mergeSecondaryAfterSave(onMerged: () => void): void {
  const { secondaryTabs, secondaryGroupOpen } = useTabStore.getState();
  if (!secondaryGroupOpen || pendingMerge === secondaryTabs) return;
  const isCurrentGroup = () => {
    const state = useTabStore.getState();
    return state.secondaryGroupOpen && state.secondaryTabs === secondaryTabs;
  };
  const merge = () => {
    useTabStore.getState().closeSecondaryGroup();
    if (!useTabStore.getState().secondaryGroupOpen) onMerged();
  };
  const unsaved = secondaryTabs.filter(({ nodeId, contentType }) =>
    needsSave(nodeId, contentType),
  );
  if (unsaved.length === 0) {
    merge();
    return;
  }
  pendingMerge = secondaryTabs;
  void Promise.allSettled(
    unsaved.map(({ nodeId, contentType }) =>
      saveBeforeMove(nodeId, contentType),
    ),
  )
    .then((results) => {
      if (!isCurrentGroup()) return;
      const failed = results.find((result) => result.status === "rejected");
      if (failed) {
        notifyMoveSaveFailed(failed.reason);
        return;
      }
      if (
        secondaryTabs.some(
          ({ nodeId, contentType }) =>
            hasUnsavedPane(nodeId) ||
            hasPendingOrFailedAutoSaveForEntity(
              DOCUMENT_KIND[contentType],
              nodeId,
            ),
        )
      ) {
        notifyMoveSaveFailed(new Error("a tab changed while saving the group"));
        return;
      }
      merge();
    })
    .finally(() => {
      if (pendingMerge === secondaryTabs) pendingMerge = undefined;
    });
}
