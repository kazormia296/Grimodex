import type { GroupIndex, TabEntry } from "./tabStore";

type TabGroups = {
  tabs: TabEntry[];
  activeTabId: string | null;
  secondaryTabs: TabEntry[];
  secondaryActiveTabId: string | null;
};

export function activeTabAfterRemoval(
  before: TabEntry[],
  remaining: TabEntry[],
  activeId: string | null,
): string | null {
  if (activeId === null || remaining.some((tab) => tab.nodeId === activeId)) {
    return activeId;
  }
  const index = before.findIndex((tab) => tab.nodeId === activeId);
  if (index === -1) return remaining[0]?.nodeId ?? null;
  const remainingIds = new Set(remaining.map((tab) => tab.nodeId));
  const next = before
    .slice(index + 1)
    .find((tab) => remainingIds.has(tab.nodeId));
  const previous = before
    .slice(0, index)
    .reverse()
    .find((tab) => remainingIds.has(tab.nodeId));
  return next?.nodeId ?? previous?.nodeId ?? remaining[0]?.nodeId ?? null;
}

export function normalizeTabGroups<T extends TabGroups>(
  state: T,
  owner: (nodeId: string) => GroupIndex,
): T {
  const leftIds = new Set(state.tabs.map((tab) => tab.nodeId));
  const rightIds = new Set(state.secondaryTabs.map((tab) => tab.nodeId));
  function unique(tabs: TabEntry[], otherIds: Set<string>, group: GroupIndex) {
    const seen = new Set<string>();
    const remaining = tabs.filter(({ nodeId }) => {
      if (
        seen.has(nodeId) ||
        (otherIds.has(nodeId) && owner(nodeId) !== group)
      ) {
        return false;
      }
      seen.add(nodeId);
      return true;
    });
    return remaining.length === tabs.length ? tabs : remaining;
  }

  const tabs = unique(state.tabs, rightIds, 0);
  const secondaryTabs = unique(state.secondaryTabs, leftIds, 1);
  // 前面を選び直すのは、この更新で配列から外れた tab が前面だった時だけ。配列に無い前面の
  // id は、保存に失敗した下書きを持つ画面を元の文書に残すための印（pre-switch の flush の
  // 失敗の戻し）なので、触らない。
  const activeTabId = state.tabs.some((tab) => tab.nodeId === state.activeTabId)
    ? activeTabAfterRemoval(state.tabs, tabs, state.activeTabId)
    : state.activeTabId;
  const secondaryActiveTabId = state.secondaryTabs.some(
    (tab) => tab.nodeId === state.secondaryActiveTabId,
  )
    ? activeTabAfterRemoval(
        state.secondaryTabs,
        secondaryTabs,
        state.secondaryActiveTabId,
      )
    : state.secondaryActiveTabId;
  if (
    tabs === state.tabs &&
    secondaryTabs === state.secondaryTabs &&
    activeTabId === state.activeTabId &&
    secondaryActiveTabId === state.secondaryActiveTabId
  )
    return state;
  return { ...state, tabs, activeTabId, secondaryTabs, secondaryActiveTabId };
}

export function repairTabGroups<T extends TabGroups>(
  prev: TabGroups,
  next: T,
): T {
  const leftChanged = prev.tabs !== next.tabs;
  const rightChanged = prev.secondaryTabs !== next.secondaryTabs;
  return normalizeTabGroups(next, (nodeId) => {
    if (leftChanged !== rightChanged) return leftChanged ? 0 : 1;
    return prev.secondaryTabs.some((tab) => tab.nodeId === nodeId) &&
      !prev.tabs.some((tab) => tab.nodeId === nodeId)
      ? 1
      : 0;
  });
}
