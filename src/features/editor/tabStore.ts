import { create, type StateCreator } from "zustand";
import {
  getProjectSetting,
  getSetting,
  setProjectSetting,
} from "@/features/settings/api";
import {
  getLoadedProjectId,
  getProjectRevision,
} from "@/application/project/currentProjectAuthority";
import {
  getCurrentWorkspaceIdentity,
  isSameWorkspaceIdentity,
  subscribeCurrentWorkspaceIdentity,
  type WorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { markStart, markEnd } from "@/lib/perfLog";
import { debugLog } from "@/lib/debugLog";
import { guardInlineAiPending } from "./inlineAi/pendingGuard";
import { reduceTabState, type TabReducerState } from "./tabReducer";
import { activeTabAfterRemoval, repairTabGroups } from "./tabGroupInvariant";
import {
  parseTabPersistence,
  serializeTabPersistence,
  TAB_STATE_KEY,
  type TabPersistenceSnapshot,
} from "./tabPersistence";
import { useEditorSessionStore } from "./editorSessionStore";
import {
  hasExternalEditConflictForCenterTab,
  hasExternalEditConflictForKind,
} from "@/lib/externalEditConflictRegistry";

const SAVE_DEBOUNCE_MS = 500;

export type TabContentType = "scene" | "codex" | "snippet" | "chronicle_event";

export interface TabEntry {
  nodeId: string;
  isPreview: boolean;
  contentType: TabContentType;
  /** Chronicle event tabs only: display label resolved at open time.
   *  Events are not held in a global store (loaded into ChroniclePanel local
   *  state), so the tab caches the title here for TabBar to render. */
  label?: string;
  /** Codex tabs only: which phase's content to show/edit.
   *  - undefined/null → auto-resolve from active scene
   *  - "__base__"     → show base entry content (ignore active phase)
   *  - "<phase-id>"  → show/edit that phase's contentOverride
   */
  overridePhaseId?: string | null;
  /** Preview tabs only: true when the tab is genuinely new (no prior preview existed).
   *  false when replacing an existing preview tab → suppresses entrance animation. */
  animateIn?: boolean;
}

export type GroupIndex = 0 | 1;

interface TabState {
  // ---- Primary group ----
  tabs: TabEntry[];
  activeTabId: string | null;

  // ---- Secondary group (split view) ----
  secondaryTabs: TabEntry[];
  secondaryActiveTabId: string | null;
  /** Whether the secondary editor group panel is visible (may be empty). */
  secondaryGroupOpen: boolean;

  /** Which group currently has keyboard focus (0 = primary, 1 = secondary) */
  activeGroupIndex: GroupIndex;

  // ---- Primary group operations ----

  /**
   * Single-click behavior: open as preview tab.
   * - If already pinned: just activate
   * - If already a preview for the same node: just activate
   * - If a different preview exists: replace it
   * - Otherwise: add new preview tab
   */
  openPreview: (nodeId: string) => void;

  /**
   * Double-click / Enter behavior: open as pinned tab.
   * - If already open as preview: promote to pinned
   * - If already pinned: just activate
   * - Otherwise: add new pinned tab
   */
  openPinned: (nodeId: string) => void;

  /** Promote a preview tab to pinned (called when user starts editing). */
  pinTab: (nodeId: string) => void;

  /** Close a tab. Activates adjacent tab if the closed one was active. */
  closeTab: (nodeId: string) => void;

  /** Activate a tab. No-op if nodeId is not in tabs. */
  setActiveTab: (nodeId: string) => void;

  /**
   * Ensure a node has a pinned tab (used for external activeSceneId changes).
   * If already open, just activate.
   */
  ensureTab: (nodeId: string) => void;

  /**
   * Open a codex entry as a pinned tab in the primary group.
   * If already open, update overridePhaseId and activate.
   * @param phaseId undefined = auto-resolve, "__base__" = base content, phase-id = that phase
   */
  openCodexTab: (entryId: string, phaseId?: string | null) => void;

  /**
   * Open a snippet as a pinned tab in the primary group.
   * If already open, just activate.
   */
  openSnippetTab: (snippetId: string) => void;

  /**
   * Open a chronicle event's detail (rich text) as a pinned tab in the primary
   * group. If already open, refresh its label and activate.
   * @param label display title resolved at open time (events have no global store)
   */
  openChronicleEventTab: (eventId: string, label?: string) => void;

  // ---- Secondary group operations ----

  /**
   * Open a pinned tab in the secondary group, moving it from the primary group
   * if needed.
   */
  openInSecondaryGroup: (nodeId: string) => void;

  /** Create an empty secondary group with the given split direction. */
  createEmptySecondaryGroup: (direction: "right" | "below") => void;

  /** Close a tab in the secondary group. Group stays visible even when empty. */
  closeSecondaryTab: (nodeId: string) => void;

  /** Close the secondary group panel and return its tabs to the primary group. */
  closeSecondaryGroup: () => void;

  /** Activate a tab in the secondary group. No-op if not found. */
  setSecondaryActiveTab: (nodeId: string) => void;

  /** Promote a preview tab in the secondary group to pinned. */
  pinSecondaryTab: (nodeId: string) => void;

  // ---- Group-level operations ----

  /** Set which group has keyboard focus. */
  setActiveGroup: (index: GroupIndex) => void;

  /** Reorder a tab within its group. fromIndex and toIndex are positions in the original array. */
  reorderTab: (
    fromIndex: number,
    toIndex: number,
    groupIndex: GroupIndex,
  ) => void;

  /**
   * Move a tab from one group to another.
   * The source group remains visible if it becomes empty.
   * insertIndex is the position in the destination array (before removal) to insert at.
   */
  moveTabBetweenGroups: (
    nodeId: string,
    fromGroup: GroupIndex,
    toGroup: GroupIndex,
    insertIndex?: number,
    /** Split direction to use when moving to the secondary group. */
    createDirection?: "right" | "below",
  ) => void;

  // ---- Context-menu bulk-close operations ----

  /** Close all tabs in the group except the given one. */
  closeOtherTabsInGroup: (nodeId: string, groupIndex: GroupIndex) => void;
  /** Close all tabs to the right of the given one. */
  closeRightTabsInGroup: (nodeId: string, groupIndex: GroupIndex) => void;
  /** Close all tabs to the left of the given one. */
  closeLeftTabsInGroup: (nodeId: string, groupIndex: GroupIndex) => void;
  /** Close all tabs in the group. Secondary group is auto-closed when empty. */
  closeAllTabsInGroup: (groupIndex: GroupIndex) => void;

  // ---- Drag-and-drop state ----

  /**
   * True while a tab drag is in progress. Set by TabBar/SceneEditor via
   * document dragstart/dragend listeners. Also reset inside moveTabBetweenGroups
   * because dragend does not bubble to document when the source element is
   * removed from the DOM during the drop handler.
   */
  isDraggingTab: boolean;
  setIsDraggingTab: (v: boolean) => void;

  // ---- Split direction ----

  /** Direction of the secondary editor group split. */
  splitDirection: "right" | "below";
  setSplitDirection: (direction: "right" | "below") => void;
  /** Open a scene in the secondary group with a given direction. */
  openInSecondaryGroupDirectional: (
    nodeId: string,
    direction: "right" | "below",
  ) => void;

  // ---- Editor focus intent ----

  /**
   * Set by TabBar when the user explicitly clicks a tab in a specific group.
   * EditorPane consumes this once via consumeEditorFocusRequest(group) to decide
   * whether to focus the editor immediately on scene switch.
   * Scenes-panel navigation does NOT set this flag, so the editor does not
   * steal focus from keyboard navigation.
   * Scoped per group to avoid races in split-view mode.
   */
  requestEditorFocus: (group: GroupIndex) => void;
  /** Read and clear the flag for the given group. Returns true if focus was requested. */
  consumeEditorFocusRequest: (group: GroupIndex) => boolean;

  // ---- Linear mode ----

  /** Whether the editor is in linear (multi-scene scroll) mode. */
  isLinearMode: boolean;
  /** Toggle linear mode on/off. Closes secondary group when entering. */
  toggleLinearMode: () => void;

  // ---- Unsaved-changes tracking ----

  /** IDs of tabs that have unsaved content. Updated by EditorPane. */
  dirtyTabIds: Set<string>;
  /** Called by EditorPane to register/unregister a tab as dirty. */
  setTabDirty: (nodeId: string, dirty: boolean) => void;

  // ---- Persistence ----

  /**
   * True after the current project's persisted tab state has either been
   * applied or found unreadable/missing. Starts true for isolated consumers;
   * resetForProject establishes the real project-boundary loading state.
   */
  tabStateHydrated: boolean;
  /** Project that owns the currently hydrated tab snapshot. */
  tabStateProjectId: string | null;

  /** Load tab state from workspace settings. If validNodeIds is provided,
   *  tabs referencing unknown IDs are filtered out. beforeApply runs
   *  synchronously after parsing and authority validation, but before Zustand
   *  publishes the restored snapshot. Returns false when superseded. */
  loadTabState: (
    projectId: string,
    validNodeIds?: Set<string>,
    beforeApply?: (snapshot: TabPersistenceSnapshot) => boolean | void,
  ) => Promise<boolean>;

  /** Save current tab state to workspace settings. */
  saveTabState: (projectId: string) => Promise<void>;

  /** Wait for issued writes and persist only a changed layout before reset. */
  flushPendingTabState: () => Promise<void>;
  /** Release the pause after a swap; reuse the old subscription only if its binding survived. */
  suspendTabAutoSave: () => Promise<(resume?: boolean) => void>;

  /** Start auto-saving tab state on changes (debounced). */
  initAutoSave: (
    projectId: string,
    beforePause?: TabPersistenceSnapshot,
  ) => void;

  /** Stop auto-saving (cleanup subscription). */
  disposeAutoSave?: () => void;

  /** Clear all editor session state when switching projects. */
  resetForProject: () => void;
}

export function activeDocumentHasExternalConflict(
  state: TabState,
  group: GroupIndex,
): boolean {
  const activeId = group === 0 ? state.activeTabId : state.secondaryActiveTabId;
  return activeId !== null && hasExternalEditConflictForCenterTab(activeId);
}

function hasAnyTreeExternalConflict(): boolean {
  return hasExternalEditConflictForKind("tree", { includeLegacy: true });
}

function withTabGroupInvariant(
  createState: StateCreator<TabState>,
): StateCreator<TabState> {
  return (set, get, api) => {
    const setWithRepair: typeof set = (update, replace?: boolean) => {
      set((prev) => {
        const updated = typeof update === "function" ? update(prev) : update;
        if (Object.is(updated, prev)) return prev;
        const next = replace ? (updated as TabState) : { ...prev, ...updated };
        const repaired = repairTabGroups(prev, next);
        if (repaired !== next)
          debugLog.warn("TabGroups", "Repaired tab group membership");
        return repaired;
      }, true);
    };
    api.setState = setWithRepair;
    return createState(setWithRepair, get, api);
  };
}

function activeTabChanged(
  current: TabReducerState,
  next: TabReducerState,
  group: GroupIndex,
) {
  const activeId =
    group === 0 ? current.activeTabId : current.secondaryActiveTabId;
  const nextId = group === 0 ? next.activeTabId : next.secondaryActiveTabId;
  if (activeId !== nextId) return true;
  const tabs = group === 0 ? current.tabs : current.secondaryTabs;
  const nextTabs = group === 0 ? next.tabs : next.secondaryTabs;
  if (activeId === null || tabs === nextTabs) return false;
  const activeTab = tabs.find((tab) => tab.nodeId === activeId);
  return (
    activeTab?.contentType === "codex" &&
    (activeTab.overridePhaseId ?? null) !==
      (nextTabs.find((tab) => tab.nodeId === activeId)?.overridePhaseId ?? null)
  );
}

const createTabStore: StateCreator<TabState> = (set, get) => {
  let tabStateAuthorityEpoch = 0;
  let tabWorkspace: WorkspaceIdentity | null = null;
  let suspended = false;
  let flushAutoSave: (() => Promise<void>) | undefined;
  let writeTail = Promise.resolve();

  // 配置だけを直列に保存する。失敗した変更は持ち越さず、本文の保存と違って切替を止めない。
  function queueWrite(write: () => Promise<void>) {
    writeTail = writeTail.then(write).catch(() => {});
    return writeTail;
  }

  function isCurrentTabProject(projectId: string, epoch: number) {
    return (
      !suspended &&
      epoch === tabStateAuthorityEpoch &&
      get().tabStateHydrated &&
      get().tabStateProjectId === projectId &&
      getLoadedProjectId() === projectId
    );
  }

  function isCurrentOwner(projectId: string, epoch: number) {
    return (
      isCurrentTabProject(projectId, epoch) &&
      isSameWorkspaceIdentity(tabWorkspace)
    );
  }

  async function saveTabStateForAuthority(
    projectId: string,
    epoch: number,
    snapshot?: TabPersistenceSnapshot,
  ) {
    // 作業場の公開前に書けるのは、その読込中の旧設定の移行だけ。
    if ((!tabWorkspace && !snapshot) || !isCurrentOwner(projectId, epoch))
      return;
    const state = get();
    const serialized = serializeTabPersistence(
      snapshot ?? {
        tabs: state.tabs,
        activeTabId: state.activeTabId,
        secondaryTabs: state.secondaryTabs,
        secondaryActiveTabId: state.secondaryActiveTabId,
        secondaryGroupOpen: state.secondaryGroupOpen,
        activeGroupIndex: state.activeGroupIndex,
        splitDirection: state.splitDirection,
        isLinearMode: state.isLinearMode,
      },
    );
    if (isCurrentOwner(projectId, epoch)) {
      await setProjectSetting(projectId, TAB_STATE_KEY, serialized);
    }
  }

  function applyOpen(next: Partial<TabReducerState>) {
    const current = get();
    const result = { ...current, ...next };
    const leftChanged = activeTabChanged(current, result, 0);
    const rightChanged = activeTabChanged(current, result, 1);
    if (
      ((leftChanged || rightChanged) && guardInlineAiPending()) ||
      (leftChanged && activeDocumentHasExternalConflict(current, 0)) ||
      (rightChanged && activeDocumentHasExternalConflict(current, 1))
    )
      return;
    set(next);
  }

  return {
    tabs: [],
    activeTabId: null,
    secondaryTabs: [],
    secondaryActiveTabId: null,
    secondaryGroupOpen: false,
    activeGroupIndex: 0,
    splitDirection: "right",
    isLinearMode: false,
    isDraggingTab: false,
    tabStateHydrated: true,
    tabStateProjectId: null,
    resetForProject() {
      // Stop the old Project subscriber/timer before publishing the empty
      // reset snapshot. Otherwise that reset is observed as a tab change and
      // can be debounced into the newly bound Workspace DB.
      get().disposeAutoSave?.();
      tabStateAuthorityEpoch += 1;
      tabWorkspace = getCurrentWorkspaceIdentity();
      suspended = false;
      useEditorSessionStore.getState().resetForProject();
      set({
        tabs: [],
        activeTabId: null,
        secondaryTabs: [],
        secondaryActiveTabId: null,
        secondaryGroupOpen: false,
        activeGroupIndex: 0,
        isDraggingTab: false,
        dirtyTabIds: new Set<string>(),
        tabStateHydrated: false,
        tabStateProjectId: null,
      });
    },
    setIsDraggingTab(v) {
      set({ isDraggingTab: v });
    },
    toggleLinearMode() {
      // 入る時も戻る時も、差分の持ち主の画面が外れる。AI の差分が保留の間は保存が
      // 止まっているので、外すと差分の前の未保存の本文も失われる。他の離脱と同じく止める。
      if (guardInlineAiPending()) return;
      const { isLinearMode, secondaryGroupOpen } = get();
      // Entering replaces the active EditorPane; leaving destroys every
      // mounted LinearSceneBlock. Keep the surface that owns a conflicted
      // local draft alive until the banner resolves it.
      if (
        (isLinearMode && hasAnyTreeExternalConflict()) ||
        (!isLinearMode &&
          (activeDocumentHasExternalConflict(get(), 0) ||
            activeDocumentHasExternalConflict(get(), 1)))
      ) {
        return;
      }
      if (!isLinearMode && secondaryGroupOpen) {
        get().closeSecondaryGroup();
        if (get().secondaryGroupOpen) return;
      }
      set({ isLinearMode: !isLinearMode });
    },
    dirtyTabIds: new Set<string>(),
    requestEditorFocus(group: GroupIndex) {
      useEditorSessionStore.getState().requestEditorFocus(group);
    },
    consumeEditorFocusRequest(group: GroupIndex) {
      return useEditorSessionStore.getState().consumeEditorFocusRequest(group);
    },

    // ---- Primary group ----

    openPreview(nodeId) {
      markStart("tabStore.openPreview");
      try {
        applyOpen(reduceTabState(get(), { type: "preview/open", nodeId }));
      } finally {
        markEnd("tabStore.openPreview");
      }
    },

    openPinned(nodeId) {
      applyOpen(reduceTabState(get(), { type: "pinned/open", nodeId }));
    },

    pinTab(nodeId) {
      const { tabs } = get();
      const existing = tabs.find((t) => t.nodeId === nodeId);
      if (!existing || !existing.isPreview) return;

      set({
        tabs: tabs.map((t) =>
          t.nodeId === nodeId ? { ...t, isPreview: false } : t,
        ),
      });
    },

    closeTab(nodeId) {
      const { tabs, activeTabId } = get();
      // 表示中 (= owner エディタ) のタブを閉じると本文が切り替わり pending 喪失。
      if (nodeId === activeTabId && guardInlineAiPending()) return;
      if (nodeId === activeTabId && activeDocumentHasExternalConflict(get(), 0))
        return;
      const idx = tabs.findIndex((t) => t.nodeId === nodeId);
      if (idx === -1) return;

      const remaining = tabs.filter((t) => t.nodeId !== nodeId);

      set({
        tabs: remaining,
        activeTabId: activeTabAfterRemoval(tabs, remaining, activeTabId),
      });
    },

    setActiveTab(nodeId) {
      const { tabs } = get();
      if (!tabs.find((t) => t.nodeId === nodeId)) return;
      if (nodeId !== get().activeTabId && guardInlineAiPending()) return;
      if (
        nodeId !== get().activeTabId &&
        activeDocumentHasExternalConflict(get(), 0)
      )
        return;
      set({ activeTabId: nodeId, activeGroupIndex: 0 });
    },

    ensureTab(nodeId) {
      const { tabs, secondaryTabs } = get();
      if (secondaryTabs.some((tab) => tab.nodeId === nodeId)) {
        applyOpen({
          secondaryActiveTabId: nodeId,
          activeGroupIndex: 1,
          secondaryGroupOpen: true,
        });
        return;
      }
      applyOpen({
        tabs: tabs.some((tab) => tab.nodeId === nodeId)
          ? tabs
          : [...tabs, { nodeId, isPreview: false, contentType: "scene" }],
        activeTabId: nodeId,
      });
    },

    openCodexTab(entryId, phaseId) {
      applyOpen(
        reduceTabState(get(), { type: "codex/open", entryId, phaseId }),
      );
    },

    openSnippetTab(snippetId) {
      applyOpen(reduceTabState(get(), { type: "snippet/open", snippetId }));
    },

    openChronicleEventTab(eventId, label) {
      applyOpen(
        reduceTabState(get(), { type: "chronicle-event/open", eventId, label }),
      );
    },

    // ---- Secondary group ----

    openInSecondaryGroup(nodeId) {
      if (get().isLinearMode) return;
      applyOpen(reduceTabState(get(), { type: "secondary/open", nodeId }));
    },

    createEmptySecondaryGroup(direction) {
      if (get().isLinearMode) return;
      set({
        secondaryGroupOpen: true,
        splitDirection: direction,
        activeGroupIndex: 1,
      });
    },

    closeSecondaryTab(nodeId) {
      const { secondaryTabs, secondaryActiveTabId } = get();
      if (nodeId === secondaryActiveTabId && guardInlineAiPending()) return;
      if (
        nodeId === secondaryActiveTabId &&
        activeDocumentHasExternalConflict(get(), 1)
      )
        return;
      const idx = secondaryTabs.findIndex((t) => t.nodeId === nodeId);
      if (idx === -1) return;

      const remaining = secondaryTabs.filter((t) => t.nodeId !== nodeId);

      set({
        secondaryTabs: remaining,
        secondaryActiveTabId: activeTabAfterRemoval(
          secondaryTabs,
          remaining,
          secondaryActiveTabId,
        ),
        // Keep activeGroupIndex on secondary even when empty — group stays visible
      });
    },

    closeSecondaryGroup() {
      if (guardInlineAiPending()) return;
      const state = get();
      const {
        tabs,
        activeTabId,
        secondaryTabs,
        secondaryActiveTabId,
        activeGroupIndex,
      } = state;
      const active =
        activeGroupIndex === 1 || tabs.length === 0
          ? (secondaryActiveTabId ?? activeTabId)
          : activeTabId;
      if (
        activeDocumentHasExternalConflict(state, 1) ||
        (active !== activeTabId && activeDocumentHasExternalConflict(state, 0))
      )
        return;
      const leftIds = new Set(tabs.map((tab) => tab.nodeId));
      set({
        tabs: [
          ...tabs,
          ...secondaryTabs.filter((tab) => !leftIds.has(tab.nodeId)),
        ],
        activeTabId: active,
        secondaryTabs: [],
        secondaryActiveTabId: null,
        secondaryGroupOpen: false,
        activeGroupIndex: 0,
      });
    },

    setSecondaryActiveTab(nodeId) {
      const { secondaryTabs } = get();
      if (!secondaryTabs.find((t) => t.nodeId === nodeId)) return;
      if (nodeId !== get().secondaryActiveTabId && guardInlineAiPending())
        return;
      if (
        nodeId !== get().secondaryActiveTabId &&
        activeDocumentHasExternalConflict(get(), 1)
      )
        return;
      set({ secondaryActiveTabId: nodeId });
    },

    pinSecondaryTab(nodeId) {
      const { secondaryTabs } = get();
      const existing = secondaryTabs.find((t) => t.nodeId === nodeId);
      if (!existing || !existing.isPreview) return;

      set({
        secondaryTabs: secondaryTabs.map((t) =>
          t.nodeId === nodeId ? { ...t, isPreview: false } : t,
        ),
      });
    },

    setActiveGroup(index) {
      set({ activeGroupIndex: index });
    },

    reorderTab(fromIndex, toIndex, groupIndex) {
      const arr = [...(groupIndex === 0 ? get().tabs : get().secondaryTabs)];
      if (fromIndex === toIndex || fromIndex < 0 || fromIndex >= arr.length)
        return;
      const [moved] = arr.splice(fromIndex, 1);
      // toIndex was computed before removal; adjust if it came after fromIndex
      const adjusted = toIndex > fromIndex ? toIndex - 1 : toIndex;
      arr.splice(Math.min(adjusted, arr.length), 0, moved);
      if (groupIndex === 0) set({ tabs: arr });
      else set({ secondaryTabs: arr });
    },

    moveTabBetweenGroups(
      nodeId,
      fromGroup,
      toGroup,
      insertIndex,
      createDirection,
    ) {
      if (fromGroup === toGroup || (toGroup === 1 && get().isLinearMode))
        return;
      if (guardInlineAiPending()) return;
      if (
        activeDocumentHasExternalConflict(get(), fromGroup) ||
        activeDocumentHasExternalConflict(get(), toGroup)
      )
        return;
      const { tabs, secondaryTabs, activeTabId, secondaryActiveTabId } = get();
      const srcArr = fromGroup === 0 ? tabs : secondaryTabs;
      const dstArr = toGroup === 0 ? tabs : secondaryTabs;

      const movingTab = srcArr.find((t) => t.nodeId === nodeId);
      if (!movingTab) return;

      const newSrc = srcArr.filter((t) => t.nodeId !== nodeId);
      const newDst = [...dstArr];
      const at =
        insertIndex !== undefined
          ? Math.min(insertIndex, newDst.length)
          : newDst.length;
      newDst.splice(at, 0, { ...movingTab, isPreview: false });

      // Pick new active for source group if we moved away the active tab
      const srcActiveId = fromGroup === 0 ? activeTabId : secondaryActiveTabId;
      const newSrcActiveId = activeTabAfterRemoval(srcArr, newSrc, srcActiveId);

      const updates: Partial<
        Pick<
          TabState,
          | "tabs"
          | "secondaryTabs"
          | "activeTabId"
          | "secondaryActiveTabId"
          | "activeGroupIndex"
          | "secondaryGroupOpen"
          | "splitDirection"
          | "isDraggingTab"
        >
      > = {
        // When a cross-group move completes, the source tab element is removed
        // from the DOM. In that case `dragend` fires on the detached element and
        // never bubbles to `document`, so the usual document-level dragend listener
        // cannot reset the flag. Resetting here (inside the same Zustand set call
        // as the tab move) keeps the FullAreaDropZone from staying visible.
        isDraggingTab: false,
      };

      if (fromGroup === 0) {
        updates.tabs = newSrc;
        updates.activeTabId = newSrcActiveId;
      } else {
        updates.secondaryTabs = newSrc;
        updates.secondaryActiveTabId = newSrcActiveId;
      }

      if (toGroup === 0) {
        updates.tabs = newDst;
        updates.activeTabId = nodeId;
        updates.activeGroupIndex = 0;
      } else {
        updates.secondaryTabs = newDst;
        updates.secondaryActiveTabId = nodeId;
        updates.activeGroupIndex = 1;
        updates.secondaryGroupOpen = true;
        if (createDirection) {
          updates.splitDirection = createDirection;
        }
      }

      set(updates);
    },

    // ---- Context-menu bulk-close operations ----

    closeOtherTabsInGroup(nodeId, groupIndex) {
      const arr = groupIndex === 0 ? get().tabs : get().secondaryTabs;
      const remaining = arr.filter((t) => t.nodeId === nodeId);
      if (groupIndex === 0) {
        set({ tabs: remaining, activeTabId: remaining[0]?.nodeId ?? null });
      } else {
        set({
          secondaryTabs: remaining,
          secondaryActiveTabId: remaining[0]?.nodeId ?? null,
        });
      }
    },

    closeRightTabsInGroup(nodeId, groupIndex) {
      const arr = groupIndex === 0 ? get().tabs : get().secondaryTabs;
      const idx = arr.findIndex((t) => t.nodeId === nodeId);
      if (idx === -1) return;
      const remaining = arr.slice(0, idx + 1);
      const curActive =
        groupIndex === 0 ? get().activeTabId : get().secondaryActiveTabId;
      const newActive = remaining.some((t) => t.nodeId === curActive)
        ? curActive
        : nodeId;
      if (groupIndex === 0) {
        set({ tabs: remaining, activeTabId: newActive });
      } else {
        set({ secondaryTabs: remaining, secondaryActiveTabId: newActive });
      }
    },

    closeLeftTabsInGroup(nodeId, groupIndex) {
      const arr = groupIndex === 0 ? get().tabs : get().secondaryTabs;
      const idx = arr.findIndex((t) => t.nodeId === nodeId);
      if (idx === -1) return;
      const remaining = arr.slice(idx);
      const curActive =
        groupIndex === 0 ? get().activeTabId : get().secondaryActiveTabId;
      const newActive = remaining.some((t) => t.nodeId === curActive)
        ? curActive
        : nodeId;
      if (groupIndex === 0) {
        set({ tabs: remaining, activeTabId: newActive });
      } else {
        set({ secondaryTabs: remaining, secondaryActiveTabId: newActive });
      }
    },

    closeAllTabsInGroup(groupIndex) {
      if (groupIndex === 0) {
        set({ tabs: [], activeTabId: null });
      } else {
        // Keep the group panel visible (empty state); user must click X to close it
        set({ secondaryTabs: [], secondaryActiveTabId: null });
      }
    },

    // ---- Directional split ----

    setSplitDirection(direction) {
      set({ splitDirection: direction });
    },

    openInSecondaryGroupDirectional(nodeId, direction) {
      if (get().isLinearMode) return;
      applyOpen(
        reduceTabState(get(), {
          type: "secondary/open",
          nodeId,
          direction,
        }),
      );
    },

    // ---- Dirty-tab tracking ----

    setTabDirty(nodeId, dirty) {
      useEditorSessionStore.getState().setDocumentDirty(nodeId, dirty);
      const cur = get().dirtyTabIds;
      // Idempotent: skip the store update (and subscriber notify) when the
      // dirty state is unchanged. Without this guard every redundant call —
      // e.g. an EditorPane mount syncing isDirty=false on an already-clean
      // tab — allocates a new Set and re-renders all dirtyTabIds subscribers.
      if (dirty === cur.has(nodeId)) return;
      const next = new Set(cur);
      if (dirty) next.add(nodeId);
      else next.delete(nodeId);
      set({ dirtyTabIds: next });
    },

    // ---- Persistence ----

    async loadTabState(projectId, validNodeIds, beforeApply) {
      if (suspended) return false;
      const authorityEpoch = ++tabStateAuthorityEpoch;
      tabWorkspace = getCurrentWorkspaceIdentity();
      try {
        const projectJson = await getProjectSetting(projectId, TAB_STATE_KEY);
        const legacyJson =
          projectJson === null ? await getSetting(TAB_STATE_KEY) : null;
        const json = projectJson ?? legacyJson;
        const snapshot: TabPersistenceSnapshot = json
          ? parseTabPersistence(json, validNodeIds)
          : {
              tabs: [],
              activeTabId: null,
              secondaryTabs: [],
              secondaryActiveTabId: null,
              secondaryGroupOpen: false,
              activeGroupIndex: 0,
              splitDirection: "right",
              isLinearMode: false,
            };

        if (authorityEpoch !== tabStateAuthorityEpoch) return false;
        if (beforeApply?.(snapshot) === false) return false;
        // The callback may synchronously reset the project or begin a newer
        // load. Revalidate before publishing in that case as well.
        if (authorityEpoch !== tabStateAuthorityEpoch) return false;
        set({
          ...snapshot,
          tabStateHydrated: true,
          tabStateProjectId: projectId,
        });
        if (projectJson === null && legacyJson !== null) {
          // Keep the global value for downgrade/other-workspace compatibility,
          // but make the filtered project snapshot canonical from now on.
          await queueWrite(() =>
            saveTabStateForAuthority(projectId, authorityEpoch, snapshot),
          );
        }
        return (
          authorityEpoch === tabStateAuthorityEpoch &&
          get().tabStateProjectId === projectId
        );
      } catch {
        // Corrupted or missing — keep current state, but do not leave the
        // current project permanently blocked behind the hydration gate.
        if (authorityEpoch !== tabStateAuthorityEpoch) return false;
        set({ tabStateHydrated: true, tabStateProjectId: projectId });
        return true;
      }
    },

    saveTabState(projectId) {
      const epoch = tabStateAuthorityEpoch;
      return queueWrite(() => saveTabStateForAuthority(projectId, epoch));
    },

    flushPendingTabState() {
      return flushAutoSave?.() ?? writeTail;
    },

    async suspendTabAutoSave() {
      await get().flushPendingTabState();
      const beforePause = get();
      const { disposeAutoSave, tabStateProjectId } = beforePause;
      const epoch = ++tabStateAuthorityEpoch;
      suspended = true;
      disposeAutoSave?.();
      return (resume = true) => {
        if (epoch !== tabStateAuthorityEpoch || !suspended) return;
        suspended = false;
        if (resume && disposeAutoSave && tabStateProjectId) {
          get().initAutoSave(tabStateProjectId, beforePause);
        }
      };
    },

    initAutoSave(projectId, beforePause) {
      // StrictMode, Project activation, and a queued replacement init may all
      // converge here. Exactly one subscriber owns persistence at a time.
      get().disposeAutoSave?.();
      const authorityEpoch = tabStateAuthorityEpoch;
      tabWorkspace ??= getCurrentWorkspaceIdentity();
      // Ready が後着する場合は購読だけを戻し、再公開まで予約も書込みもしない。
      const waitingForReady =
        beforePause && getCurrentWorkspaceIdentity() === null;
      if (
        !tabWorkspace ||
        !isCurrentTabProject(projectId, authorityEpoch) ||
        (!waitingForReady && !isSameWorkspaceIdentity(tabWorkspace))
      )
        return;
      const current = () => isCurrentOwner(projectId, authorityEpoch);
      let timer: ReturnType<typeof setTimeout> | null = null;
      let pending = false;
      const cancelTimer = () => {
        if (timer !== null) clearTimeout(timer);
        timer = null;
      };
      const cancelPending = () => {
        cancelTimer();
        pending = false;
      };
      const discardStaleChange = () => {
        // 作業場の一時的な未公開中は予約だけを捨て、次の変更で再照合する。
        if (getCurrentWorkspaceIdentity() === null) return cancelPending();
        disposeAutoSave();
      };
      const savePending = async () => {
        if (!pending) return;
        if (!current()) return discardStaleChange();
        cancelPending();
        await saveTabStateForAuthority(projectId, authorityEpoch);
      };
      flushAutoSave = () => {
        if (!current()) {
          disposeAutoSave();
          return writeTail;
        }
        cancelTimer();
        return queueWrite(async () => {
          await savePending();
          // 保存中の変更はもう一度だけ拾う。
          if (pending) await savePending();
        });
      };

      const scheduleIfChanged = (
        state: TabPersistenceSnapshot,
        prev: TabPersistenceSnapshot,
      ) => {
        if (!current()) return discardStaleChange();
        // Only save when tab-related state changes
        if (
          state.tabs === prev.tabs &&
          state.activeTabId === prev.activeTabId &&
          state.secondaryTabs === prev.secondaryTabs &&
          state.secondaryActiveTabId === prev.secondaryActiveTabId &&
          state.secondaryGroupOpen === prev.secondaryGroupOpen &&
          state.splitDirection === prev.splitDirection &&
          state.activeGroupIndex === prev.activeGroupIndex &&
          state.isLinearMode === prev.isLinearMode
        ) {
          return;
        }

        pending = true;
        cancelTimer();
        timer = setTimeout(() => {
          void queueWrite(savePending);
        }, SAVE_DEBOUNCE_MS);
      };
      const unsubscribe = useTabStore.subscribe(scheduleIfChanged);
      let stopWaiting: (() => void) | undefined;
      const disposeAutoSave = () => {
        cancelPending();
        stopWaiting?.();
        unsubscribe();
        if (get().disposeAutoSave === disposeAutoSave) {
          flushAutoSave = undefined;
          set({ disposeAutoSave: undefined });
        }
      };
      set({ disposeAutoSave });
      if (!beforePause) return;
      if (!waitingForReady) return scheduleIfChanged(get(), beforePause);

      // 最初の再公開で、Ready を待つ間の変更も含めて停止前と比べる。
      const revision = getProjectRevision();
      stopWaiting = subscribeCurrentWorkspaceIdentity((identity) => {
        if (!identity) return;
        stopWaiting?.();
        stopWaiting = undefined;
        if (revision !== getProjectRevision() || !current())
          return disposeAutoSave();
        scheduleIfChanged(get(), beforePause);
      });
    },
  };
};

export const useTabStore = create<TabState>()(
  withTabGroupInvariant(createTabStore),
);
