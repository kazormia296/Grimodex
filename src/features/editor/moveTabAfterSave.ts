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
  /** 移す先の面がまだ無い時に作る向き。 */
  createDirection?: "right" | "below";
}

/** `onMoved` は移した後に呼ぶ（保存できずに移さない時は呼ばない）。 */
export function moveTabAfterSave(move: TabMove, onMoved: () => void): void {
  const { nodeId, fromGroup, toGroup } = move;
  const apply = () => {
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
  void saveBeforeMove(nodeId, tab.contentType).then(
    () => {
      // 保存を待つ間に閉じた・移したタブは動かさない。
      if (sourceTab()) apply();
    },
    (error: unknown) => {
      debugLog.warn("TabMove", "save before move failed", errorDetail(error));
      toast.error(i18next.t("editor.tab.moveSaveFailed"), {
        id: "tab-move-save-failed",
      });
    },
  );
}
