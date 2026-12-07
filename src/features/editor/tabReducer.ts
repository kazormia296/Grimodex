import type { GroupIndex, TabEntry } from "./tabStore";
import { activeTabAfterRemoval } from "./tabGroupInvariant";

export interface TabReducerState {
  tabs: TabEntry[];
  activeTabId: string | null;
  secondaryTabs: TabEntry[];
  secondaryActiveTabId: string | null;
  secondaryGroupOpen: boolean;
  activeGroupIndex: GroupIndex;
  splitDirection: "right" | "below";
}

export type TabAction =
  | { type: "preview/open"; nodeId: string }
  | { type: "pinned/open"; nodeId: string }
  | { type: "codex/open"; entryId: string; phaseId?: string | null }
  | { type: "snippet/open"; snippetId: string }
  | { type: "chronicle-event/open"; eventId: string; label?: string }
  | { type: "secondary/open"; nodeId: string; direction?: "right" | "below" };

function pin(tab: TabEntry): TabEntry {
  const { animateIn: _animateIn, ...rest } = tab;
  return { ...rest, isPreview: false };
}

/** Pure tab identity/group transition. Guards and persistence live outside. */
export function reduceTabState(
  state: TabReducerState,
  action: TabAction,
): TabReducerState {
  const nodeId =
    action.type === "codex/open"
      ? action.entryId
      : action.type === "snippet/open"
        ? action.snippetId
        : action.type === "chronicle-event/open"
          ? action.eventId
          : action.nodeId;
  const rightTab = state.secondaryTabs.find((tab) => tab.nodeId === nodeId);
  if (rightTab && action.type !== "secondary/open") {
    let updated = rightTab;
    if (action.type === "codex/open") {
      updated = { ...rightTab, overridePhaseId: action.phaseId ?? null };
    } else if (action.type === "chronicle-event/open") {
      updated = { ...rightTab, label: action.label };
    } else if (action.type === "pinned/open" && rightTab.isPreview) {
      updated = pin(rightTab);
    }
    return {
      ...state,
      secondaryTabs:
        updated === rightTab
          ? state.secondaryTabs
          : state.secondaryTabs.map((tab) =>
              tab === rightTab ? updated : tab,
            ),
      secondaryActiveTabId: nodeId,
      secondaryGroupOpen: true,
      activeGroupIndex: 1,
    };
  }

  switch (action.type) {
    case "preview/open": {
      const existing = state.tabs.find((tab) => tab.nodeId === action.nodeId);
      if (existing) {
        return {
          ...state,
          tabs: state.tabs.filter(
            (tab) => !tab.isPreview || tab.nodeId === action.nodeId,
          ),
          activeTabId: action.nodeId,
          activeGroupIndex: 0,
        };
      }
      const withoutPreview = state.tabs.filter((tab) => !tab.isPreview);
      const hadPreview = withoutPreview.length < state.tabs.length;
      return {
        ...state,
        tabs: [
          ...withoutPreview,
          {
            nodeId: action.nodeId,
            isPreview: true,
            contentType: "scene",
            animateIn: !hadPreview,
          },
        ],
        activeTabId: action.nodeId,
        activeGroupIndex: 0,
      };
    }
    case "pinned/open": {
      const existing = state.tabs.find((tab) => tab.nodeId === action.nodeId);
      if (existing) {
        return {
          ...state,
          tabs: existing.isPreview
            ? state.tabs.map((tab) =>
                tab.nodeId === action.nodeId ? pin(tab) : tab,
              )
            : state.tabs,
          activeTabId: action.nodeId,
          activeGroupIndex: 0,
        };
      }
      return {
        ...state,
        tabs: [
          ...state.tabs,
          { nodeId: action.nodeId, isPreview: false, contentType: "scene" },
        ],
        activeTabId: action.nodeId,
        activeGroupIndex: 0,
      };
    }
    case "codex/open": {
      const existing = state.tabs.some((tab) => tab.nodeId === action.entryId);
      if (existing) {
        return {
          ...state,
          tabs: state.tabs.map((tab) =>
            tab.nodeId === action.entryId
              ? { ...tab, overridePhaseId: action.phaseId ?? null }
              : tab,
          ),
          activeTabId: action.entryId,
          activeGroupIndex: 0,
        };
      }
      return {
        ...state,
        tabs: [
          ...state.tabs.filter((tab) => !tab.isPreview),
          {
            nodeId: action.entryId,
            isPreview: false,
            contentType: "codex",
            overridePhaseId: action.phaseId ?? null,
          },
        ],
        activeTabId: action.entryId,
        activeGroupIndex: 0,
      };
    }
    case "snippet/open": {
      const existing = state.tabs.some(
        (tab) => tab.nodeId === action.snippetId,
      );
      return {
        ...state,
        tabs: existing
          ? state.tabs
          : [
              ...state.tabs.filter((tab) => !tab.isPreview),
              {
                nodeId: action.snippetId,
                isPreview: false,
                contentType: "snippet",
              },
            ],
        activeTabId: action.snippetId,
        activeGroupIndex: 0,
      };
    }
    case "chronicle-event/open": {
      const existing = state.tabs.some((tab) => tab.nodeId === action.eventId);
      return {
        ...state,
        tabs: existing
          ? state.tabs.map((tab) =>
              tab.nodeId === action.eventId
                ? { ...tab, label: action.label }
                : tab,
            )
          : [
              ...state.tabs.filter((tab) => !tab.isPreview),
              {
                nodeId: action.eventId,
                isPreview: false,
                contentType: "chronicle_event",
                label: action.label,
              },
            ],
        activeTabId: action.eventId,
        activeGroupIndex: 0,
      };
    }
    case "secondary/open": {
      const leftTab = state.tabs.find((tab) => tab.nodeId === nodeId);
      const tabs = leftTab
        ? state.tabs.filter((tab) => tab !== leftTab)
        : state.tabs;
      return {
        ...state,
        tabs,
        activeTabId: activeTabAfterRemoval(state.tabs, tabs, state.activeTabId),
        secondaryTabs: rightTab
          ? state.secondaryTabs
          : [
              ...state.secondaryTabs,
              leftTab
                ? pin(leftTab)
                : { nodeId, isPreview: false, contentType: "scene" },
            ],
        secondaryActiveTabId: nodeId,
        secondaryGroupOpen: true,
        activeGroupIndex: 1,
        ...(action.direction ? { splitDirection: action.direction } : {}),
      };
    }
  }
}
