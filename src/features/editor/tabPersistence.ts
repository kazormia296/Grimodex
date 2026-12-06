import type { GroupIndex, TabEntry } from "./tabStore";
import { normalizeTabGroups } from "./tabGroupInvariant";

export const TAB_STATE_KEY = "editor.tabState";

export interface TabPersistenceSnapshot {
  tabs: TabEntry[];
  activeTabId: string | null;
  secondaryTabs: TabEntry[];
  secondaryActiveTabId: string | null;
  activeGroupIndex: GroupIndex;
  secondaryGroupOpen: boolean;
  splitDirection: "right" | "below";
  isLinearMode: boolean;
}

/**
 * Resolve the scene that owns the persisted active editor projection.
 *
 * Non-scene tabs intentionally return null: codex/snippet/event editors keep
 * the surrounding scene context, which is not encoded in the tab snapshot.
 */
export function getPersistedActiveSceneId(
  snapshot: TabPersistenceSnapshot,
): string | null {
  const useSecondary =
    snapshot.secondaryGroupOpen && snapshot.activeGroupIndex === 1;
  const tabs = useSecondary ? snapshot.secondaryTabs : snapshot.tabs;
  const activeTabId = useSecondary
    ? snapshot.secondaryActiveTabId
    : snapshot.activeTabId;
  if (!activeTabId) return null;
  const activeTab = tabs.find((tab) => tab.nodeId === activeTabId);
  return activeTab?.contentType === "scene" ? activeTab.nodeId : null;
}

function normalizeTabs(
  tabs: TabEntry[] | undefined,
  validNodeIds?: Set<string>,
): TabEntry[] {
  const normalized = (tabs ?? []).map((tab) => ({
    ...tab,
    contentType: tab.contentType ?? "scene",
  }));
  if (!validNodeIds) return normalized;
  return normalized.filter((tab) =>
    tab.contentType !== "scene" &&
    tab.contentType !== "codex" &&
    tab.contentType !== "snippet" &&
    tab.contentType !== "chronicle_event"
      ? false
      : tab.contentType !== "scene" || validNodeIds.has(tab.nodeId),
  );
}

export function parseTabPersistence(
  json: string,
  validNodeIds?: Set<string>,
): TabPersistenceSnapshot {
  const parsed = JSON.parse(json) as Partial<TabPersistenceSnapshot>;
  const tabs = normalizeTabs(parsed.tabs, validNodeIds);
  const secondaryTabs = normalizeTabs(parsed.secondaryTabs, validNodeIds);
  const activeTabId = tabs.some((tab) => tab.nodeId === parsed.activeTabId)
    ? (parsed.activeTabId ?? null)
    : (tabs[0]?.nodeId ?? null);
  const secondaryActiveTabId = secondaryTabs.some(
    (tab) => tab.nodeId === parsed.secondaryActiveTabId,
  )
    ? (parsed.secondaryActiveTabId ?? null)
    : (secondaryTabs[0]?.nodeId ?? null);
  const activeGroupIndex = parsed.activeGroupIndex === 1 ? 1 : 0;
  const groups = normalizeTabGroups(
    { tabs, activeTabId, secondaryTabs, secondaryActiveTabId },
    () => activeGroupIndex,
  );
  const secondaryGroupOpen =
    (parsed.secondaryGroupOpen ?? secondaryTabs.length > 0) &&
    (secondaryTabs.length === 0 || groups.secondaryTabs.length > 0);
  return {
    ...groups,
    secondaryGroupOpen,
    activeGroupIndex: secondaryGroupOpen ? activeGroupIndex : 0,
    splitDirection: parsed.splitDirection ?? "right",
    isLinearMode: parsed.isLinearMode ?? false,
  };
}

export function serializeTabPersistence(
  snapshot: TabPersistenceSnapshot,
): string {
  return JSON.stringify(snapshot);
}
