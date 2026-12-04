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
import { flushAutoSavesForEntity } from "@/hooks/useAutoSave";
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
 * 保存の口を持つ editor（中央の面）に未保存が残るか。詳細欄は同じ id に印を
 * 付けるが、ここから保存できず、タブの移動で面が外れることもないので数えない。
 */
function isDirty(nodeId: string): boolean {
  const editors = registeredEditorInstances(nodeId);
  const { dirtyEditorInstances, documentIdsByKey } =
    useEditorSessionStore.getState();
  return Object.entries(dirtyEditorInstances).some(
    ([key, instances]) =>
      documentIdsByKey[key] === nodeId &&
      [...instances].some((instance) => editors.has(instance)),
  );
}

/** 戻った時に未保存の印が無いことまで確かめる。 */
async function saveBeforeMove(nodeId: string, contentType: TabContentType) {
  // 張られた保存（失敗した試行を含む）を先に流し切り、移した後に書かせない。
  await flushAutoSavesForEntity(DOCUMENT_KIND[contentType], nodeId);
  // 保存を待つ間に打たれた分。
  if (isDirty(nodeId)) await saveScene(nodeId);
  if (isDirty(nodeId)) throw new Error("the document is still unsaved");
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
  if (!tab || refused || !isDirty(nodeId)) {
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
