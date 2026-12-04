/**
 * 中央を開く前の詳細欄の本文の保存に失敗した時の扱い：中央はその項目を開かず、
 * 通知して、前のタブがあれば戻り、今回開いたタブは閉じる。詳細欄が出たままなら打った文は
 * そこに残る（欄が先に外れた順では残らないので、通知文は残るとは言わない）。
 *
 * 起動時の束に入れない。pane は失敗した時にだけ import し、詳細欄は保存口の登録の
 * 時に watchOpenedTabs を呼ぶ（失敗は詳細欄の保存口がある時にしか起きない）。
 *
 * タブは guard の付いた操作を通さずに書き換える。pane 自身の flush の失敗の戻しと
 * 同じ理由で、失敗した項目の衝突の帯があると closeTab は拒む。この pane は失敗した
 * 項目を読んでいないので、閉じても失う下書きは無い。
 */
import i18next from "i18next";
import { toast } from "sonner";
import { useTreeStore } from "@/features/tree/treeStore";
import { useTabStore, type GroupIndex, type TabEntry } from "./tabStore";

/** 今回の操作で開き、前面のままのタブ。 */
export interface OpenedTab {
  nodeId: string;
  /** その操作が捨てたプレビューのタブと、元の位置。 */
  replaced: { tab: TabEntry; index: number } | null;
}

type TabsState = ReturnType<typeof useTabStore.getState>;

const groupOf = (state: TabsState, group: GroupIndex) =>
  group === 0
    ? { tabs: state.tabs, activeId: state.activeTabId }
    : { tabs: state.secondaryTabs, activeId: state.secondaryActiveTabId };

const has = (tabs: TabEntry[], nodeId: string) =>
  tabs.some((tab) => tab.nodeId === nodeId);

const opened: Record<GroupIndex, OpenedTab | null> = { 0: null, 1: null };
let watching = false;

function nextOpened(
  state: TabsState,
  prev: TabsState,
  group: GroupIndex,
): OpenedTab | null {
  // タブの復元と project の切替えは、開く操作ではない。
  if (
    !prev.tabStateHydrated ||
    state.tabStateProjectId !== prev.tabStateProjectId
  ) {
    return null;
  }
  const now = groupOf(state, group);
  const before = groupOf(prev, group);
  const other = group === 0 ? 1 : 0;
  const nodeId = now.activeId;
  if (nodeId === null) return null;
  if (!has(now.tabs, nodeId) || has(before.tabs, nodeId)) {
    return opened[group]?.nodeId === nodeId ? opened[group] : null;
  }
  // もう片方の面から移してきたタブは、開いたのではない。
  if (
    has(groupOf(prev, other).tabs, nodeId) &&
    !has(groupOf(state, other).tabs, nodeId)
  ) {
    return null;
  }
  const index = before.tabs.findIndex(
    (tab) => tab.isPreview && !has(now.tabs, tab.nodeId),
  );
  return {
    nodeId,
    replaced: index === -1 ? null : { tab: before.tabs[index]!, index },
  };
}

/** タブを開く操作の記録を始める（2 回目以降は何もしない）。 */
export function watchOpenedTabs(): void {
  if (watching) return;
  watching = true;
  useTabStore.subscribe((state, prev) => {
    opened[0] = nextOpened(state, prev, 0);
    opened[1] = nextOpened(state, prev, 1);
  });
}

export interface UnsavedDetailExit {
  tabs: TabEntry[];
  activeId: string | null;
  /** pane が持ったままの文書に戻る時の id（読み直さない）。 */
  keep: string | null;
}

/**
 * 失敗した項目が面の前面にある時の、次のタブの並び。
 *
 * - pane が持つ前の文書のタブがあれば、そこへ戻る。今回開いたタブは閉じる。
 * - 戻り先が無ければ、今回開いたタブと、面の唯一のタブは閉じる（閉じた後の前面は
 *   closeTab と同じ選び方）。
 * - 戻り先が無く、前からあるタブで、ほかにもタブがあれば、残して隣を前面にする。
 *   この pane が読めずに離れた項目（tried）しか無ければ閉じる。
 */
export function planUnsavedDetailExit(input: {
  tabs: TabEntry[];
  failedId: string;
  /** pane が今も持っている文書の id。 */
  heldId: string | null;
  /** 同じ項目の別の Phase を開こうとした時の、戻す指定。 */
  heldPhaseId: string | null;
  opened: OpenedTab | null;
  tried: ReadonlySet<string>;
}): UnsavedDetailExit {
  const { tabs, failedId, heldId, heldPhaseId, tried } = input;
  if (heldId === failedId) {
    const changed = tabs.some(
      (tab) =>
        tab.nodeId === failedId &&
        (tab.overridePhaseId ?? null) !== heldPhaseId,
    );
    return {
      tabs: changed
        ? tabs.map((tab) =>
            tab.nodeId === failedId
              ? { ...tab, overridePhaseId: heldPhaseId }
              : tab,
          )
        : tabs,
      activeId: failedId,
      // 指定が変わらなければ読込みは走り直さないので、読み直しの抑止も置かない。
      keep: changed ? failedId : null,
    };
  }
  const fresh = input.opened?.nodeId === failedId ? input.opened : null;
  const index = tabs.findIndex((tab) => tab.nodeId === failedId);
  const rest = tabs.filter((tab) => tab.nodeId !== failedId);
  // 今回開いたタブは閉じ、その操作が捨てたプレビューのタブは戻す。
  const replaced = fresh?.replaced;
  const undone = [...rest];
  if (replaced) undone.splice(replaced.index, 0, replaced.tab);
  if (heldId !== null) {
    const back = fresh ? undone : tabs;
    if (has(back, heldId))
      return { tabs: back, activeId: heldId, keep: heldId };
  }
  const closed = {
    tabs: undone,
    activeId:
      (rest[index] ?? rest[index - 1])?.nodeId ?? replaced?.tab.nodeId ?? null,
    keep: null,
  };
  if (fresh || rest.length === 0) return closed;
  const neighbor = [
    ...tabs.slice(index + 1),
    ...tabs.slice(0, index).reverse(),
  ].find((tab) => !tried.has(tab.nodeId));
  return neighbor ? { tabs, activeId: neighbor.nodeId, keep: null } : closed;
}

/** 戻り先が無いまま読めずに離れた項目。pane の持つ文書が変われば忘れる。 */
const triedByPane = new WeakMap<
  object,
  { heldId: string | null; ids: Set<string> }
>();

/**
 * 通知して、面のタブを戻すか閉じる。戻り値は、pane が読み直さずに保つ文書の id。
 */
export function leaveUnsavedDetail(input: {
  /** pane ごとに同じ object。 */
  pane: object;
  nodeId: string;
  groupIndex: GroupIndex;
  heldId: string | null;
  heldPhaseId: string | null;
}): string | null {
  const { pane, nodeId, groupIndex, heldId } = input;
  // 分割の 2 面が同じ項目で失敗しても、出る通知は 1 つ。
  toast.error(i18next.t("codex.detail.centerOpenSaveFailed"), {
    id: "codex-center-open-save-failed",
  });
  const { tabs, activeId } = groupOf(useTabStore.getState(), groupIndex);
  if (activeId !== nodeId) return null;
  let record = triedByPane.get(pane);
  if (!record || record.heldId !== heldId) {
    record = { heldId, ids: new Set() };
    triedByPane.set(pane, record);
  }
  record.ids.add(nodeId);
  const exit = planUnsavedDetailExit({
    tabs,
    failedId: nodeId,
    heldId,
    heldPhaseId: input.heldPhaseId,
    opened: opened[groupIndex],
    tried: record.ids,
  });
  useTabStore.setState({
    ...(groupIndex === 0
      ? { tabs: exit.tabs, activeTabId: exit.activeId }
      : { secondaryTabs: exit.tabs, secondaryActiveTabId: exit.activeId }),
    // pane 自身の flush の失敗の戻しと同じく、左の面へ戻る時はそこを操作中にする。
    ...(groupIndex === 0 && exit.keep !== null && exit.keep !== nodeId
      ? { activeGroupIndex: 0 as const }
      : {}),
  });
  // 前面が場面のタブになる時は、タブ帯で閉じた時と同じく active scene も合わせる。
  const shown = exit.tabs.find((tab) => tab.nodeId === exit.activeId);
  if (exit.keep === null && shown?.contentType === "scene") {
    useTreeStore.getState().setActiveScene(shown.nodeId);
  }
  return exit.keep;
}
