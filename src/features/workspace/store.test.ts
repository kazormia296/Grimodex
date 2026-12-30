import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/application/composition/runtimeStoreComposition";
import { useWorkspaceStore } from "./store";
import { useProjectStore } from "@/features/project/projectStore";
import {
  createAutoSave,
  registerAutoSaveForQuiesce,
} from "@/hooks/useAutoSave";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { createEditorInstanceId } from "@/features/editor/document/documentKey";
import { trackPendingEditorWrite } from "@/lib/editorQuiescence";
import { captureWorkspaceWriteScope } from "@/features/concurrency/mutationAuthority";
import {
  isProjectLoading,
  resetProjectLoadGateForTests,
  withProjectLoad,
} from "@/features/project/projectLoadGate";
import {
  _resetQuiescenceLeasesForTests,
  acquireQuiescenceLease,
  isQuiescenceLeaseActive,
} from "@/application/lifecycle/quiescenceLease";
import { createCloseQuiescenceController } from "@/application/lifecycle/closeQuiescenceController";
import { switchRefusedError } from "@/application/lifecycle/quiescenceCoordinator";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import {
  getCurrentImeWorkspaceIdentity,
  setCurrentImeWorkspaceIdentity,
} from "@/features/ime/workspaceScope";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { subscribeQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import {
  createQuiescenceProviderId,
  registerQuiescenceProvider,
} from "@/lib/quiescenceProviders";
import { _resetSwitchBlockedNoticeForTests } from "@/application/lifecycle/switchBlockedNotice";
import { saveTextFile } from "@/lib/exportFile";
import i18next from "@/lib/i18n";
import { toast } from "sonner";
import { useChatStopConfirmStore } from "@/application/lifecycle/chatStopConfirm";
import { registerActiveTurnStopper } from "@/lib/activeTurnStopRegistry";
import {
  _resetTimelapseGenesisBarriersForTests,
  beginTimelapseGenesisBarrier,
  getTimelapseGenesisDegradation,
  registerTimelapseGenesisRetry,
} from "@/features/timelapse/genesisBarrier";
import { runOrdinaryTimelapseMutation } from "@/features/timelapse/bodyWriteMode";
import * as recorder from "@/features/timelapse/recorder";
import {
  LIFECYCLE_TRACE_OPT_IN_KEY,
  subscribeLifecycleTrace,
  type LifecycleTraceEvent,
} from "@/application/lifecycle/lifecycleTrace";

const cancelScheduledImeExportsMock = vi.hoisted(() => vi.fn());
const setImeExportRefreshPausedMock = vi.hoisted(() => vi.fn());
const scheduleImeExportRefreshMock = vi.hoisted(() => vi.fn());
const imeSchedulerHarness = vi.hoisted(() => ({
  paused: false,
  acceptedSchedules: 0,
}));
const cancelAllScheduledSemanticIndexesMock = vi.hoisted(() => vi.fn());
const lifecycleHarness = vi.hoisted(() => ({
  listener: null as ((payload: unknown) => void) | null,
}));

vi.mock(import("sonner"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    toast: Object.assign(vi.fn(), actual.toast, {
      dismiss: vi.fn(),
      error: vi.fn(),
    }),
  };
});
vi.mock("@/lib/exportFile", () => ({ saveTextFile: vi.fn() }));

vi.mock("@/features/ime/scheduler", () => ({
  cancelScheduledImeExports: cancelScheduledImeExportsMock,
  setImeExportRefreshPaused: (paused: boolean) => {
    imeSchedulerHarness.paused = paused;
    setImeExportRefreshPausedMock(paused);
  },
  scheduleImeExportRefresh: (...args: unknown[]) => {
    scheduleImeExportRefreshMock(...args);
    if (!imeSchedulerHarness.paused) imeSchedulerHarness.acceptedSchedules += 1;
  },
}));

vi.mock("@/features/semantic-search/scheduler", () => ({
  cancelAllScheduledSemanticIndexes: cancelAllScheduledSemanticIndexesMock,
}));

vi.mock("@/lib/tauri", async (original) => ({
  ...(await original<typeof import("@/lib/tauri")>()),
  invoke: vi.fn(),
  listen: vi.fn(
    async (_channel: string, listener: (payload: unknown) => void) => {
      lifecycleHarness.listener = listener;
      return () => {};
    },
  ),
}));

// Import the mocked modules to configure per-test
import { scheduleImeExportRefresh } from "@/features/ime/scheduler";
import { IpcInvokeError, invoke } from "@/lib/tauri";
import {
  applyWorkspaceLifecycleProjectionForTest,
  resetWorkspaceLifecycleProjectionForTest,
} from "./workspaceLifecycleProjection";
const mockInvoke = vi.mocked(invoke);
const realLoadProjectWithinLifecycle =
  useProjectStore.getState().loadProjectWithinLifecycle;

function resetStore() {
  useWorkspaceStore.setState({
    view: "loading",
    globalSettings: null,
    activeWorkspacePath: null,
    activeWorkspaceId: null,
    workspaceOpenRevision: 0,
    workspaceSwitchInProgress: false,
    workspaceOpenRequestInProgress: false,
    workspaceHydrated: false,
    workspaceLifecycleRevision: 0,
    workspaceLifecycleStatus: "closed",
    workspaceLifecycleActivation: "none",
    workspaceLifecycleBindingToken: null,
    activeWorkspaceName: null,
    error: null,
    pendingTrustPath: null,
    showSampleTour: false,
    recoveryShell: null,
  });
}

describe("useWorkspaceStore", () => {
  beforeEach(() => {
    _resetSwitchBlockedNoticeForTests();
    _resetQuiescenceLeasesForTests();
    resetProjectLoadGateForTests();
    resetStore();
    publishCurrentProjectId(null);
    setCurrentImeWorkspaceIdentity(null);
    useInlineAiStore.getState().reset();
    useEditorSessionStore.getState().resetForProject();
    useProjectStore.setState({
      currentProjectId: null,
      loadProjectWithinLifecycle: vi.fn(async () => {}),
    });
    registerActiveTurnStopper({ isActive: () => false, stop: () => {} });
    vi.clearAllMocks();
    imeSchedulerHarness.paused = false;
    imeSchedulerHarness.acceptedSchedules = 0;
  });

  afterEach(() => {
    useChatStopConfirmStore.getState().request?.answer(false);
    registerActiveTurnStopper({ isActive: () => false, stop: () => {} });
    useProjectStore.setState({
      currentProjectId: null,
      loadProjectWithinLifecycle: realLoadProjectWithinLifecycle,
    });
    publishCurrentProjectId(null);
  });

  describe("initialize", () => {
    it("joins concurrent startup initialization without flashing the launcher", async () => {
      const path = "D:\\Novels\\StrictMode";
      const settings = {
        recentWorkspaces: [{ path, lastOpened: "2026-08-03T00:00:00Z" }],
        lastActiveWorkspace: path,
        theme: "system",
        showLauncherOnStartup: false,
        trustedWorkspaces: [path],
      };
      let resolveOpen!: (result: {
        name: string;
        isExisting: boolean;
        workspaceId: string;
      }) => void;
      const openGate = new Promise<{
        name: string;
        isExisting: boolean;
        workspaceId: string;
      }>((resolve) => {
        resolveOpen = resolve;
      });
      mockInvoke.mockImplementation(
        async (command: string): Promise<unknown> => {
          if (command === "get_global_settings") return settings;
          if (command === "validate_workspace_path") return true;
          if (command === "open_workspace") return openGate;
          return { rows: [] };
        },
      );
      const viewHistory = [useWorkspaceStore.getState().view];
      const unsubscribe = useWorkspaceStore.subscribe((state, previous) => {
        if (state.view !== previous.view) viewHistory.push(state.view);
      });

      try {
        const firstInitialize = useWorkspaceStore.getState().initialize();
        const secondInitialize = useWorkspaceStore.getState().initialize();

        expect(secondInitialize).toBe(firstInitialize);
        await vi.waitFor(() =>
          expect(
            mockInvoke.mock.calls.filter(
              ([command]) => command === "open_workspace",
            ),
          ).toHaveLength(1),
        );
        expect(
          mockInvoke.mock.calls.filter(
            ([command]) => command === "get_global_settings",
          ),
        ).toHaveLength(1);
        expect(
          mockInvoke.mock.calls.filter(
            ([command]) => command === "validate_workspace_path",
          ),
        ).toHaveLength(1);
        expect(useWorkspaceStore.getState().view).toBe("loading");
        expect(viewHistory).not.toContain("launcher");

        resolveOpen({
          name: "StrictMode",
          isExisting: true,
          workspaceId: "workspace-strict-mode",
        });
        await Promise.all([firstInitialize, secondInitialize]);

        expect(useWorkspaceStore.getState()).toMatchObject({
          view: "editor",
          activeWorkspacePath: path,
          activeWorkspaceId: "workspace-strict-mode",
        });
        expect(viewHistory).toEqual(["loading", "editor"]);
      } finally {
        unsubscribe();
      }
    });

    it("allows initialization to retry after the previous run settles", async () => {
      mockInvoke.mockRejectedValueOnce(new Error("settings unavailable"));

      const failedInitialize = useWorkspaceStore.getState().initialize();
      await failedInitialize;
      expect(useWorkspaceStore.getState()).toMatchObject({
        view: "welcome",
        globalSettings: null,
      });

      mockInvoke.mockResolvedValueOnce({
        recentWorkspaces: [
          {
            path: "D:\\Novels\\Retry",
            lastOpened: "2026-08-03T00:00:00Z",
          },
        ],
        lastActiveWorkspace: "D:\\Novels\\Retry",
        theme: "system",
        showLauncherOnStartup: true,
        trustedWorkspaces: ["D:\\Novels\\Retry"],
      });
      const retryInitialize = useWorkspaceStore.getState().initialize();

      expect(retryInitialize).not.toBe(failedInitialize);
      await retryInitialize;
      expect(useWorkspaceStore.getState().view).toBe("launcher");
      expect(
        mockInvoke.mock.calls.filter(
          ([command]) => command === "get_global_settings",
        ),
      ).toHaveLength(2);
    });

    it("does not replace a manual open in progress with the startup launcher fallback", async () => {
      const manualPath = "D:\\Novels\\Manual";
      const startupPath = "D:\\Novels\\Startup";
      const settings = {
        recentWorkspaces: [
          { path: startupPath, lastOpened: "2026-08-03T00:00:00Z" },
          { path: manualPath, lastOpened: "2026-08-02T00:00:00Z" },
        ],
        lastActiveWorkspace: startupPath,
        theme: "system",
        uiLanguage: "ja",
        uiScale: 100,
        showLauncherOnStartup: false,
        trustedWorkspaces: [startupPath, manualPath],
      };
      useWorkspaceStore.setState({ globalSettings: settings });
      let resolveManualValidation!: (valid: boolean) => void;
      const manualValidationGate = new Promise<boolean>((resolve) => {
        resolveManualValidation = resolve;
      });
      mockInvoke.mockImplementation(
        async (
          command: string,
          args?: Record<string, unknown>,
        ): Promise<unknown> => {
          if (command === "get_global_settings") return settings;
          if (command === "validate_workspace_path") {
            return args?.path === manualPath ? manualValidationGate : true;
          }
          if (command === "open_workspace") {
            return {
              name: "Manual",
              isExisting: true,
              workspaceId: "workspace-manual",
            };
          }
          return { rows: [] };
        },
      );
      const viewHistory = [useWorkspaceStore.getState().view];
      const unsubscribe = useWorkspaceStore.subscribe((state, previous) => {
        if (state.view !== previous.view) viewHistory.push(state.view);
      });

      try {
        const manualOpen = useWorkspaceStore
          .getState()
          .requestOpenWorkspace(manualPath);
        await vi.waitFor(() =>
          expect(mockInvoke).toHaveBeenCalledWith("validate_workspace_path", {
            path: manualPath,
          }),
        );

        await useWorkspaceStore.getState().initialize();

        expect(useWorkspaceStore.getState()).toMatchObject({
          view: "loading",
          workspaceOpenRequestInProgress: true,
        });
        expect(viewHistory).not.toContain("launcher");
        expect(mockInvoke).not.toHaveBeenCalledWith("validate_workspace_path", {
          path: startupPath,
        });

        resolveManualValidation(true);
        await manualOpen;

        expect(useWorkspaceStore.getState()).toMatchObject({
          view: "editor",
          activeWorkspacePath: manualPath,
          activeWorkspaceId: "workspace-manual",
          workspaceOpenRequestInProgress: false,
        });
        expect(viewHistory).toEqual(["loading", "editor"]);
      } finally {
        unsubscribe();
      }
    });

    it("shows welcome screen when no workspaces exist", async () => {
      mockInvoke.mockResolvedValueOnce({
        recentWorkspaces: [],
        lastActiveWorkspace: null,
        theme: "system",
        showLauncherOnStartup: false,
      });

      await useWorkspaceStore.getState().initialize();
      const state = useWorkspaceStore.getState();
      expect(state.view).toBe("welcome");
      expect(state.globalSettings).not.toBeNull();
    });

    it("opens last workspace when valid", async () => {
      const path = "D:\\Novels\\Test";
      const settings = {
        recentWorkspaces: [{ path, lastOpened: "2026-03-30T12:00:00Z" }],
        lastActiveWorkspace: path,
        theme: "system",
        showLauncherOnStartup: false,
        // Pre-trust the path so migration is skipped
        trustedWorkspaces: [path],
      };
      mockInvoke.mockImplementation(async (command: string) => {
        if (command === "get_global_settings") return settings;
        if (command === "validate_workspace_path") return true;
        if (command === "open_workspace") {
          return { name: "Test", isExisting: true };
        }
        return { rows: [] };
      });

      await useWorkspaceStore.getState().initialize();
      const state = useWorkspaceStore.getState();
      expect(state.view).toBe("editor");
      expect(state.activeWorkspacePath).toBe(path);
    });

    it("shows launcher when last workspace is invalid", async () => {
      const settings = {
        recentWorkspaces: [
          { path: "D:\\Novels\\Gone", lastOpened: "2026-03-30T12:00:00Z" },
        ],
        lastActiveWorkspace: "D:\\Novels\\Gone",
        theme: "system",
        showLauncherOnStartup: false,
      };
      mockInvoke.mockImplementation(async (command: string) => {
        if (command === "get_global_settings") return settings;
        if (command === "validate_workspace_path") return false;
        return undefined;
      });

      await useWorkspaceStore.getState().initialize();
      expect(useWorkspaceStore.getState().view).toBe("launcher");
    });

    it("falls back to launcher when openWorkspace fails during initialize", async () => {
      mockInvoke
        .mockResolvedValueOnce({
          recentWorkspaces: [
            { path: "D:\\Novels\\Test", lastOpened: "2026-03-30T12:00:00Z" },
          ],
          lastActiveWorkspace: "D:\\Novels\\Test",
          theme: "system",
          showLauncherOnStartup: false,
          // Pre-trust the path so migration is skipped
          trustedWorkspaces: ["D:\\Novels\\Test"],
        })
        // validate_workspace_path (openRecentWorkspace)
        .mockResolvedValueOnce(true)
        // open_workspace fails
        .mockRejectedValueOnce(new Error("DB open failed"));

      await useWorkspaceStore.getState().initialize();
      const state = useWorkspaceStore.getState();
      expect(state.view).toBe("launcher");
      expect(state.error).toBeTruthy();
    });

    it("shows launcher when showLauncherOnStartup is true", async () => {
      mockInvoke.mockResolvedValueOnce({
        recentWorkspaces: [
          { path: "D:\\Novels\\Test", lastOpened: "2026-03-30T12:00:00Z" },
        ],
        lastActiveWorkspace: "D:\\Novels\\Test",
        theme: "system",
        showLauncherOnStartup: true,
      });

      await useWorkspaceStore.getState().initialize();
      expect(useWorkspaceStore.getState().view).toBe("launcher");
    });
  });

  describe("openWorkspace", () => {
    it("flushes the current draft before swapping a Workspace with repeated genesis failure", async () => {
      const path = "D:\\Novels\\Replacement";
      setCurrentImeWorkspaceIdentity({
        path: "D:\\Novels\\Original",
        openRevision: 1,
      });
      useProjectStore.setState({ currentProjectId: "project-1" });
      publishCurrentProjectId("project-1");
      beginTimelapseGenesisBarrier("project-1").fail(
        new Error("first failure"),
      );
      const unregister = registerTimelapseGenesisRetry(
        async (projectId) => {
          const error = new Error("second failure");
          beginTimelapseGenesisBarrier(projectId).fail(error);
          throw error;
        },
        () => import("@/features/timelapse/recorder"),
      );
      const order: string[] = [];
      const autoSave = createAutoSave(
        () =>
          runOrdinaryTimelapseMutation(
            "project-1",
            async () => {
              expect(getTimelapseGenesisDegradation()).toBeTruthy();
              order.push("body");
            },
            { preexistingDraft: true },
          ),
        60_000,
      );
      const unregisterAutoSave = registerAutoSaveForQuiesce(autoSave);
      autoSave.schedule();
      mockInvoke.mockImplementation(async (command: string) => {
        if (command === "open_workspace") {
          order.push("swap");
          return { name: "Replacement", isExisting: true };
        }
        if (command === "get_global_settings") {
          return { recentWorkspaces: [], lastActiveWorkspace: path };
        }
        return { rows: [] };
      });
      try {
        await useWorkspaceStore.getState().openWorkspace(path);
        expect(order).toEqual(["body", "swap"]);
        expect(useWorkspaceStore.getState()).toMatchObject({
          activeWorkspacePath: path,
          workspaceHydrated: true,
        });
        expect(getTimelapseGenesisDegradation()).toBeNull();
      } finally {
        unregisterAutoSave();
        autoSave.cancel();
        unregister();
        _resetTimelapseGenesisBarriersForTests();
      }
    });
    it("does not call Native open when stopping the active turn is declined", async () => {
      let active = true;
      registerActiveTurnStopper({
        isActive: () => active,
        stop: () => {
          active = false;
        },
      });
      useWorkspaceStore.setState({
        view: "editor",
        activeWorkspacePath: "D:\\Novels\\Existing",
        workspaceHydrated: true,
      });

      const opening = useWorkspaceStore
        .getState()
        .openWorkspace("D:\\Novels\\Replacement");
      const request = useChatStopConfirmStore.getState().request;
      expect(request?.kind).toBe("switch");
      request?.answer(false);

      await expect(opening).resolves.toBe("blocked");
      expect(mockInvoke).not.toHaveBeenCalledWith(
        "open_workspace",
        expect.anything(),
      );
      expect(isQuiescenceLeaseActive()).toBe(false);
    });

    it("切替確認の直後に別の回が始まったら静止を始めない", async () => {
      let generation = 1;
      const cancelPendingRetry = vi.fn();
      registerActiveTurnStopper({
        isActive: () => true,
        scope: () => ({ sessionId: "a", generation, hasOtherTurn: false }),
        cancelPendingRetry,
        stop: vi.fn(),
      });
      const opening = useWorkspaceStore.getState().openWorkspace("replacement");
      useChatStopConfirmStore.getState().request?.answer(true);
      generation++;
      await expect(opening).resolves.toBe("blocked");
      expect(cancelPendingRetry).not.toHaveBeenCalled();
    });

    it("stops the active turn before acquiring the lease and opening the Workspace", async () => {
      const order: string[] = [];
      let active = true;
      const stop = vi.fn(() => {
        order.push("stop");
        active = false;
      });
      registerActiveTurnStopper({
        isActive: () => active,
        stop,
      });
      useWorkspaceStore.setState({
        view: "editor",
        activeWorkspacePath: "D:\\Novels\\Existing",
        workspaceHydrated: true,
      });
      mockInvoke.mockImplementation(async (command: string) => {
        if (command === "open_workspace") {
          order.push("native-open");
          return {
            name: "Replacement",
            workspaceId: "workspace-replacement",
            isExisting: true,
          };
        }
        if (command === "get_global_settings") {
          return {
            recentWorkspaces: [],
            lastActiveWorkspace: "D:\\Novels\\Replacement",
            theme: "system",
            uiLanguage: "ja",
            uiScale: 100,
            showLauncherOnStartup: false,
          };
        }
        return { rows: [] };
      });
      const unsubscribe = subscribeQuiescenceLease((change) => {
        if (change.active && change.reason === "workspace-open") {
          order.push("workspace-lease");
        }
      });

      try {
        const opening = useWorkspaceStore
          .getState()
          .openWorkspace("D:\\Novels\\Replacement");
        const request = useChatStopConfirmStore.getState().request;
        expect(request?.kind).toBe("switch");
        request?.answer(true);
        await opening;

        expect(stop).toHaveBeenCalledExactlyOnceWith("workspace_switch");
        expect(order.indexOf("stop")).toBeLessThan(
          order.indexOf("workspace-lease"),
        );
        expect(order.indexOf("workspace-lease")).toBeLessThan(
          order.indexOf("native-open"),
        );
        expect(mockInvoke).toHaveBeenCalledWith("open_workspace", {
          path: "D:\\Novels\\Replacement",
        });
      } finally {
        unsubscribe();
      }
    });

    it("does not start the native Workspace swap while data deletion is active", async () => {
      useWorkspaceStore.setState({
        view: "editor",
        activeWorkspacePath: "D:\\Novels\\Existing",
        workspaceHydrated: true,
      });
      const dataDeleteLease = acquireQuiescenceLease("data-delete");

      try {
        await useWorkspaceStore
          .getState()
          .openWorkspace("D:\\Novels\\Replacement");

        expect(mockInvoke).not.toHaveBeenCalledWith(
          "open_workspace",
          expect.anything(),
        );
        expect(cancelScheduledImeExportsMock).not.toHaveBeenCalled();
        expect(useWorkspaceStore.getState()).toMatchObject({
          view: "editor",
          activeWorkspacePath: "D:\\Novels\\Existing",
          workspaceSwitchInProgress: false,
          workspaceHydrated: true,
        });
      } finally {
        dataDeleteLease.release();
      }
    });

    it("執筆画面で未保存分を書き出して破棄し、同じパスと経路で開き直す", async () => {
      const path = "D:\\Novels\\Replacement";
      const source = "workspace-menu-recent";
      useWorkspaceStore.setState({
        view: "editor",
        activeWorkspacePath: "D:\\Novels\\Existing",
        workspaceHydrated: true,
      });
      const store = useWorkspaceStore.getState();
      const openWorkspace = store.openWorkspace;
      const open = vi.spyOn(store, "openWorkspace");
      const toastError = vi.mocked(toast.error);
      const toastDismiss = vi.mocked(toast.dismiss);
      const exportFile = vi.mocked(saveTextFile);
      let draft: { text: string } | null = { text: "未保存の返信" };
      const flush = vi.fn(async () => {
        if (draft) throw new Error("ディスク容量不足");
      });
      const discard = vi.fn(() => {
        draft = null;
      });
      const unregister = registerQuiescenceProvider({
        id: createQuiescenceProviderId("store-test-broken-writer"),
        stage: "autosave",
        flush,
        recovery: () => draft,
        discard,
      });
      exportFile.mockResolvedValueOnce("/tmp/recovery.json");
      mockInvoke.mockImplementation(async (command: string) => {
        if (command === "open_workspace") {
          return { name: "Replacement", isExisting: true };
        }
        if (command === "get_global_settings") {
          return { recentWorkspaces: [], lastActiveWorkspace: path };
        }
        return { rows: [] };
      });

      try {
        await expect(store.openWorkspace(path, source)).resolves.toBe("failed");

        expect(toastDismiss).not.toHaveBeenCalled();
        expect(toastError).toHaveBeenCalledExactlyOnceWith(
          i18next.t("autoSave.unresolvedChanges"),
          {
            id: expect.stringMatching(/^switch-blocked-by-unsaved:\d+$/),
            duration: Infinity,
            action: {
              label: i18next.t("closeSaveFailure.switchExportDiscard"),
              onClick: expect.any(Function),
            },
          },
        );
        expect(mockInvoke).not.toHaveBeenCalledWith(
          "open_workspace",
          expect.anything(),
        );
        expect(useWorkspaceStore.getState().view).toBe("editor");

        const noticeId = toastError.mock.lastCall?.[1]?.id;
        const action = toastError.mock.lastCall?.[1]?.action;
        if (
          !action ||
          typeof action !== "object" ||
          !("onClick" in action) ||
          typeof action.onClick !== "function"
        ) {
          throw new Error("切替通知に操作がありません");
        }
        Reflect.apply(action.onClick, action, []);
        await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(2));
        await expect(open.mock.results[1].value).resolves.toBe("opened");

        expect(open.mock.calls).toEqual([
          [path, source],
          [path, source],
        ]);
        expect(toastDismiss.mock.calls).toEqual([[noticeId]]);
        expect(exportFile).toHaveBeenCalledOnce();
        expect(JSON.parse(exportFile.mock.calls[0][2]).providers).toEqual([
          { text: "未保存の返信" },
        ]);
        expect(exportFile).toHaveBeenCalledBefore(discard);
        expect(discard.mock.invocationCallOrder[0]).toBeLessThan(
          open.mock.invocationCallOrder[1],
        );
        expect(
          mockInvoke.mock.calls.filter(
            ([command]) => command === "open_workspace",
          ),
        ).toEqual([["open_workspace", { path }]]);
        expect(useWorkspaceStore.getState().activeWorkspacePath).toBe(path);
        expect(toastError).toHaveBeenCalledOnce();
      } finally {
        unregister();
        open.mockRestore();
        useWorkspaceStore.setState({ openWorkspace });
      }
    });

    it("ランチャーでは未保存分で切替を拒まれてもトーストを出さない", async () => {
      useWorkspaceStore.setState({ view: "launcher" });
      const unregister = registerQuiescenceProvider({
        id: createQuiescenceProviderId("store-test-launcher-writer"),
        stage: "autosave",
        flush: async () => {
          throw new Error("ディスク容量不足");
        },
        recovery: () => ({ text: "未保存の返信" }),
      });

      try {
        await expect(
          useWorkspaceStore.getState().openWorkspace("D:\\Novels\\Replacement"),
        ).resolves.toBe("failed");
        expect(toast.error).not.toHaveBeenCalled();
        expect(mockInvoke).not.toHaveBeenCalledWith(
          "open_workspace",
          expect.anything(),
        );
        expect(useWorkspaceStore.getState().view).toBe("launcher");
      } finally {
        unregister();
      }
    });

    it("執筆画面の Native 呼び出し前の別の失敗は従来の案内を出す", async () => {
      useWorkspaceStore.setState({ view: "editor" });
      const message = "WORKSPACE_DATABASE_IN_USE: 作業場を使用中";
      registerActiveTurnStopper({
        isActive: () => {
          throw new Error(message);
        },
        stop: () => {},
      });

      await expect(
        useWorkspaceStore.getState().openWorkspace("D:\\Novels\\Replacement"),
      ).resolves.toBe("failed");

      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        message + " " + i18next.t("workspace.leaseTimeoutHint"),
      );
      expect(mockInvoke).not.toHaveBeenCalledWith(
        "open_workspace",
        expect.anything(),
      );
    });

    it("blocks Workspace replacement before state changes while inline AI is pending", async () => {
      useWorkspaceStore.setState({
        view: "editor",
        activeWorkspacePath: "D:\\Novels\\Existing",
        workspaceHydrated: true,
      });
      useInlineAiStore.setState({ status: "diffShown" });

      await useWorkspaceStore
        .getState()
        .openWorkspace("D:\\Novels\\Replacement");

      expect(cancelScheduledImeExportsMock).not.toHaveBeenCalled();
      expect(mockInvoke).not.toHaveBeenCalledWith(
        "open_workspace",
        expect.anything(),
      );
      expect(useWorkspaceStore.getState()).toMatchObject({
        view: "editor",
        activeWorkspacePath: "D:\\Novels\\Existing",
        workspaceSwitchInProgress: false,
        workspaceHydrated: true,
      });
      expect(isQuiescenceLeaseActive()).toBe(false);
    });

    it("pauses IME scheduling before switch publication and cancels before the native swap", async () => {
      const order: string[] = [];
      setImeExportRefreshPausedMock.mockImplementation((paused: boolean) => {
        order.push(paused ? "pause-ime" : "resume-ime");
      });
      cancelScheduledImeExportsMock.mockImplementation(() => {
        order.push("cancel-ime");
      });
      cancelAllScheduledSemanticIndexesMock.mockImplementation(() => {
        order.push("cancel-semantic");
      });
      mockInvoke.mockImplementation(async (command: string) => {
        if (command === "open_workspace") {
          order.push("open-workspace");
          return { name: "MyNovel", isExisting: true };
        }
        if (command === "get_global_settings") {
          return {
            recentWorkspaces: [],
            lastActiveWorkspace: "D:\\Novels\\MyNovel",
            theme: "system",
            uiLanguage: "ja",
            uiScale: 100,
            showLauncherOnStartup: false,
          };
        }
        return { rows: [] };
      });
      const unsubscribe = useWorkspaceStore.subscribe((state, previous) => {
        if (
          state.workspaceSwitchInProgress &&
          !previous.workspaceSwitchInProgress
        ) {
          // Simulate a Codex write completion before React's passive effect.
          scheduleImeExportRefresh("project-a");
        }
      });

      try {
        await useWorkspaceStore.getState().openWorkspace("D:\\Novels\\MyNovel");
      } finally {
        unsubscribe();
      }

      expect(setImeExportRefreshPausedMock).toHaveBeenCalledWith(true);
      expect(setImeExportRefreshPausedMock).toHaveBeenLastCalledWith(false);
      expect(order.indexOf("pause-ime")).toBeLessThan(
        order.indexOf("cancel-ime"),
      );
      expect(order).toEqual(
        expect.arrayContaining(["cancel-ime", "cancel-semantic"]),
      );
      expect(order.indexOf("cancel-ime")).toBeLessThan(
        order.indexOf("open-workspace"),
      );
      expect(order.indexOf("cancel-semantic")).toBeLessThan(
        order.indexOf("open-workspace"),
      );
      expect(scheduleImeExportRefreshMock).toHaveBeenCalledWith("project-a");
      expect(imeSchedulerHarness.acceptedSchedules).toBe(0);
      expect(imeSchedulerHarness.paused).toBe(false);
    });

    it("sets editor view and active workspace without automatically optimizing FTS", async () => {
      mockInvoke.mockImplementation(async (command: string) => {
        if (command === "open_workspace") {
          return {
            name: "MyNovel",
            workspaceId: "workspace-my-novel",
            isExisting: true,
          };
        }
        if (command === "get_global_settings") {
          return {
            recentWorkspaces: [],
            lastActiveWorkspace: "D:\\Novels\\MyNovel",
            theme: "system",
            uiLanguage: "ja",
            uiScale: 100,
            showLauncherOnStartup: false,
          };
        }
        return { rows: [] };
      });

      await useWorkspaceStore.getState().openWorkspace("D:\\Novels\\MyNovel");
      const state = useWorkspaceStore.getState();
      expect(state.view).toBe("editor");
      expect(state.activeWorkspacePath).toBe("D:\\Novels\\MyNovel");
      expect(state.activeWorkspaceId).toBe("workspace-my-novel");
      expect(state.activeWorkspaceName).toBe("MyNovel");
      expect(state.workspaceOpenRevision).toBe(1);
      expect(state.workspaceSwitchInProgress).toBe(false);
      expect(state.workspaceHydrated).toBe(true);
      expect(
        mockInvoke.mock.calls.some(([command]) => command === "fts_optimize"),
      ).toBe(false);
    });

    it("opens the recovery shell without hydrating when native returns Safe Mode", async () => {
      const previousLoadAll = useSettingsStore.getState().loadAll;
      const loadAll = vi.fn(async () => {});
      useSettingsStore.setState({ loadAll });
      const candidate = {
        id: "rc_auto_1",
        kind: "automatic-backup",
        createdAt: "2026-08-10T12:00:00Z",
        schemaVersion: 42,
        appVersion: "0.7.0",
        sizeBytes: 4096,
        checksumStatus: "verified",
      };
      mockInvoke.mockImplementation(async (command: string) => {
        if (command === "open_workspace") {
          return {
            status: "safe-mode",
            reason: "WORKSPACE_SAFE_MODE: live database schema is newer",
            candidates: [candidate],
          };
        }
        if (command === "get_global_settings") {
          throw new Error("settings hydration must be skipped");
        }
        if (command === "db_execute") {
          throw new Error("project hydration must be skipped");
        }
        return undefined;
      });

      try {
        const outcome = await useWorkspaceStore
          .getState()
          .openWorkspace("D:\\Novels\\SafeMode");

        expect(outcome).toBe("safe-mode");
        expect(loadAll).not.toHaveBeenCalled();
        expect(
          mockInvoke.mock.calls.some(([command]) => command === "db_execute"),
        ).toBe(false);
        expect(
          mockInvoke.mock.calls.some(
            ([command]) => command === "get_global_settings",
          ),
        ).toBe(false);
        expect(useWorkspaceStore.getState()).toMatchObject({
          view: "recovery",
          activeWorkspacePath: null,
          workspaceOpenRevision: 0,
          workspaceSwitchInProgress: false,
          workspaceHydrated: false,
          recoveryShell: {
            mode: "safe-mode",
            workspacePath: "D:\\Novels\\SafeMode",
            reason: "WORKSPACE_SAFE_MODE: live database schema is newer",
            candidates: [candidate],
          },
        });
      } finally {
        useSettingsStore.setState({ loadAll: previousLoadAll });
      }
    });

    it("keeps window-close waiting until the full Workspace lifecycle completes", async () => {
      let resolveOpen!: (result: { name: string; isExisting: boolean }) => void;
      const openGate = new Promise<{
        name: string;
        isExisting: boolean;
      }>((resolve) => {
        resolveOpen = resolve;
      });
      mockInvoke.mockImplementation(async (command: string) => {
        if (command === "open_workspace") return openGate;
        if (command === "get_global_settings") {
          return {
            recentWorkspaces: [],
            lastActiveWorkspace: "D:\\Novels\\Replacement",
            theme: "system",
            uiLanguage: "ja",
            uiScale: 100,
            showLauncherOnStartup: false,
          };
        }
        return { rows: [] };
      });

      const opening = useWorkspaceStore
        .getState()
        .openWorkspace("D:\\Novels\\Replacement");
      await vi.waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith("open_workspace", {
          path: "D:\\Novels\\Replacement",
        }),
      );

      const closeFlush = vi.fn(async () => {});
      const close = vi.fn(async () => {});
      const closeController = createCloseQuiescenceController({
        hasImmediateVeto: () => false,
        flush: closeFlush,
        close,
        onFailure: vi.fn(),
      });
      closeController.handleCloseRequest({ preventDefault: vi.fn() });
      await Promise.resolve();
      expect(closeFlush).not.toHaveBeenCalled();

      resolveOpen({ name: "Replacement", isExisting: true });
      await opening;
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect(closeFlush).toHaveBeenCalledOnce();
      expect(isQuiescenceLeaseActive()).toBe(false);
    });

    it("sets error on failure", async () => {
      mockInvoke.mockRejectedValueOnce(new Error("DB open failed"));

      await useWorkspaceStore.getState().openWorkspace("D:\\Bad\\Path");
      const state = useWorkspaceStore.getState();
      expect(state.view).not.toBe("editor");
      expect(state.error).toBeTruthy();
      expect(state.workspaceOpenRevision).toBe(0);
      expect(state.workspaceSwitchInProgress).toBe(false);
      expect(state.workspaceHydrated).toBe(false);
      expect(isQuiescenceLeaseActive()).toBe(false);
    });

    it("keeps an event-before-reject RecoveryRequired projection instead of restoring the old binding", async () => {
      if (!lifecycleHarness.listener) {
        await useWorkspaceStore.getState().initialize();
      }
      useWorkspaceStore.setState({
        view: "editor",
        activeWorkspacePath: "D:\\Novels\\Existing",
        activeWorkspaceName: "Existing",
        workspaceOpenRevision: 3,
        workspaceHydrated: true,
        workspaceLifecycleRevision: 9998,
        workspaceLifecycleStatus: "ready",
        workspaceLifecycleActivation: "ready",
        workspaceLifecycleBindingToken: "old-token",
      });
      lifecycleHarness.listener?.({
        schemaVersion: 1,
        revision: 9999,
        status: "recovery-required",
        bindingToken: "old-token",
        activation: "requires-open",
      });
      mockInvoke.mockRejectedValueOnce(new Error("open post-admission failed"));

      await useWorkspaceStore.getState().openWorkspace("D:\\Novels\\Broken");

      expect(useWorkspaceStore.getState()).toMatchObject({
        view: "recovery",
        workspaceHydrated: false,
        activeWorkspacePath: null,
        recoveryShell: expect.objectContaining({
          mode: "recovery-required",
          workspacePath: "D:\\Novels\\Existing",
        }),
        error: "open post-admission failed",
      });
    });

    it("Native に依頼した後の失敗は旧状態に戻さず、未保存分の通知も出さない", async () => {
      const path = "D:\\Novels\\Broken";
      useWorkspaceStore.setState({
        view: "editor",
        activeWorkspacePath: "D:\\Novels\\Existing",
        activeWorkspaceName: "Existing",
        workspaceOpenRevision: 3,
        workspaceHydrated: true,
      });
      const unregister = registerQuiescenceProvider({
        id: createQuiescenceProviderId("store-test-native-rejection"),
        stage: "autosave",
        flush: async () => {},
        recovery: () => ({ text: "未保存の返信" }),
      });
      mockInvoke.mockRejectedValueOnce(switchRefusedError());

      try {
        await expect(
          useWorkspaceStore.getState().openWorkspace(path),
        ).resolves.toBe("failed");

        expect(mockInvoke).toHaveBeenCalledWith("open_workspace", { path });
        expect(toast.error).not.toHaveBeenCalled();
        expect(useWorkspaceStore.getState()).toMatchObject({
          view: "launcher",
          activeWorkspacePath: path,
          workspaceOpenRevision: 3,
          workspaceHydrated: false,
          workspaceSwitchInProgress: false,
        });
        expect(getCurrentImeWorkspaceIdentity()).toBeNull();
      } finally {
        unregister();
      }
    });

    it.each([
      "unchanged",
      "revision changed",
      "token changed",
      "changed before invoke",
      "status changed",
    ])("handles a panel-blocked Open with lifecycle %s", async (lifecycle) => {
      const path = "/workspace/current";
      const identity = { path, openRevision: 3 };
      const unchanged = ["unchanged", "revision changed"].includes(lifecycle);
      useWorkspaceStore.setState({
        view: "editor",
        activeWorkspacePath: path,
        activeWorkspaceId: "current-id",
        workspaceOpenRevision: 3,
        workspaceHydrated: true,
        workspaceLifecycleRevision: 7,
        workspaceLifecycleStatus: "ready",
        workspaceLifecycleActivation: "ready",
        workspaceLifecycleBindingToken: "current-token",
      });
      setCurrentImeWorkspaceIdentity(identity);
      const endSwitch = vi.spyOn(recorder, "endWorkspaceSwitch");
      const showError = vi
        .spyOn(toast, "error")
        .mockImplementation(() => "toast");
      mockInvoke.mockImplementationOnce(async () => {
        if (lifecycle === "revision changed") {
          useWorkspaceStore.setState({ workspaceLifecycleRevision: 8 });
        } else if (lifecycle === "token changed") {
          useWorkspaceStore.setState({
            workspaceLifecycleBindingToken: "new-token",
          });
        } else if (lifecycle === "status changed") {
          useWorkspaceStore.setState({
            workspaceLifecycleStatus: "closed",
          });
        }
        throw new Error("PANEL_WINDOWS_STILL_OPEN: panel close blocked");
      });
      const save = vi.fn(async () => {
        expect(getCurrentImeWorkspaceIdentity()).toEqual(identity);
      });
      const autoSave = createAutoSave(save, 2000);
      const unregister = registerAutoSaveForQuiesce(autoSave);
      try {
        const message =
          "別の窓を閉じられなかったため、切り替えませんでした。別の窓の作業を終えて閉じてから、もう一度切り替えてください。";
        const opening = useWorkspaceStore
          .getState()
          .openWorkspace("/workspace/next");
        if (lifecycle === "changed before invoke") {
          expect(mockInvoke).not.toHaveBeenCalled();
          useWorkspaceStore.setState({
            workspaceLifecycleBindingToken: "new-token",
          });
        }
        await expect(opening).resolves.toBe("failed");
        expect(useWorkspaceStore.getState()).toMatchObject({
          view: unchanged ? "editor" : "launcher",
          activeWorkspacePath: unchanged ? path : "/workspace/next",
          activeWorkspaceId: unchanged ? "current-id" : null,
          workspaceOpenRevision: 3,
          workspaceHydrated: unchanged,
          workspaceSwitchInProgress: false,
          error: message,
        });
        expect(showError).toHaveBeenCalledExactlyOnceWith(message);
        expect(endSwitch).toHaveBeenCalledExactlyOnceWith({
          restoreBinding: unchanged,
        });
        expect(getCurrentImeWorkspaceIdentity()).toEqual(
          unchanged ? identity : null,
        );
        expect(isQuiescenceLeaseActive()).toBe(false);
        if (unchanged) {
          autoSave.schedule();
          await autoSave.flush();
          expect(save).toHaveBeenCalledOnce();
        }
      } finally {
        unregister();
        autoSave.cancel();
        endSwitch.mockRestore();
        showError.mockRestore();
      }
    });

    it("keeps the strict handling when a Ready notification during the wait drops the scope", async () => {
      resetWorkspaceLifecycleProjectionForTest();
      const path = "/workspace/current";
      useWorkspaceStore.setState({
        view: "editor",
        activeWorkspacePath: path,
        activeWorkspaceId: "current-id",
        workspaceOpenRevision: 3,
        workspaceHydrated: true,
        workspaceLifecycleRevision: 7,
        workspaceLifecycleStatus: "ready",
        workspaceLifecycleActivation: "ready",
        workspaceLifecycleBindingToken: "current-token",
      });
      setCurrentImeWorkspaceIdentity({ path, openRevision: 3 });
      const endSwitch = vi.spyOn(recorder, "endWorkspaceSwitch");
      const showError = vi
        .spyOn(toast, "error")
        .mockImplementation(() => "toast");
      mockInvoke.mockImplementationOnce(async () => {
        // 同じ token の、revision だけが進んだ通知。切替の待ちの間は画面の scope が落ちる。
        applyWorkspaceLifecycleProjectionForTest(
          useWorkspaceStore.getState,
          useWorkspaceStore.setState,
          {
            schemaVersion: 1,
            revision: 8,
            status: "ready",
            bindingToken: "current-token",
            activation: "ready",
          },
        );
        throw new Error("PANEL_WINDOWS_STILL_OPEN: panel close blocked");
      });
      try {
        await expect(
          useWorkspaceStore.getState().openWorkspace("/workspace/next"),
        ).resolves.toBe("failed");
        expect(useWorkspaceStore.getState()).toMatchObject({
          view: "launcher",
          workspaceHydrated: false,
          workspaceSwitchInProgress: false,
        });
        expect(endSwitch).toHaveBeenCalledExactlyOnceWith({
          restoreBinding: false,
        });
        expect(getCurrentImeWorkspaceIdentity()).toBeNull();
        expect(isQuiescenceLeaseActive()).toBe(false);
      } finally {
        endSwitch.mockRestore();
        showError.mockRestore();
        resetWorkspaceLifecycleProjectionForTest();
      }
    });

    it("moves a panel-blocked startup Open to the launcher", async () => {
      useWorkspaceStore.setState({ view: "loading", workspaceHydrated: false });
      const showError = vi
        .spyOn(toast, "error")
        .mockImplementation(() => "toast");
      mockInvoke.mockImplementationOnce(async () => {
        throw new Error("PANEL_WINDOWS_STILL_OPEN: panel close blocked");
      });
      try {
        await expect(
          useWorkspaceStore.getState().openWorkspace("/workspace/next"),
        ).resolves.toBe("failed");
        expect(useWorkspaceStore.getState()).toMatchObject({
          view: "launcher",
          workspaceHydrated: false,
          workspaceSwitchInProgress: false,
        });
      } finally {
        showError.mockRestore();
      }
    });

    it.each([
      ["during-hydration", "opened"],
      ["before-result", "opened"],
      ["after-completion", "opened"],
      ["transition-to-unchanged", "failed"],
      ["same-path-new-open", "failed"],
      ["close", "failed"],
      ["recovery-only", "failed"],
    ] as const)(
      "settles the original Open after %s as %s",
      async (order, outcome) => {
        resetWorkspaceLifecycleProjectionForTest();
        const replacementPath = "D:\\Novels\\Replacement";
        const projection = (
          revision: number,
          status: "ready" | "transition",
          token: string,
        ) => ({
          schemaVersion: 1,
          revision,
          status,
          activation: status === "ready" ? "ready" : "none",
          bindingToken: token,
        });
        const apply = (view: unknown) =>
          applyWorkspaceLifecycleProjectionForTest(
            () => useWorkspaceStore.getState(),
            (patch) => useWorkspaceStore.setState(patch),
            view,
          );
        useWorkspaceStore.setState({
          view: "editor",
          activeWorkspacePath: "old",
          activeWorkspaceId: "old-id",
          workspaceOpenRevision: 1,
          workspaceHydrated: true,
          workspaceLifecycleRevision: 1,
          workspaceLifecycleStatus: "ready",
          workspaceLifecycleActivation: "ready",
          workspaceLifecycleBindingToken: "old-token",
        });
        apply(projection(1, "ready", "old-token"));
        mockInvoke.mockImplementation(async (command: string) => {
          if (command === "open_workspace") {
            apply(projection(3, "transition", "transition-token"));
            if (order === "before-result")
              apply(projection(6, "ready", "new-token"));
            return {
              status: "ready",
              workspace: {
                name: "Replacement",
                workspaceId: "replacement-id",
                isExisting: true,
              },
              lifecycle: projection(4, "ready", "new-token"),
            };
          }
          if (command === "get_global_settings")
            return {
              recentWorkspaces: [],
              lastActiveWorkspace: replacementPath,
              theme: "system",
              uiLanguage: "ja",
              uiScale: 1,
              showLauncherOnStartup: false,
              trustedWorkspaces: [replacementPath],
            };
          return { rows: [] };
        });
        let releaseHydration!: () => void;
        const gate = new Promise<void>((resolve) => {
          releaseHydration = resolve;
        });
        const publications: string[] = [];
        const unsubscribe = useWorkspaceStore.subscribe((state) => {
          if (
            state.workspaceHydrated &&
            state.activeWorkspacePath === replacementPath
          )
            publications.push(state.activeWorkspacePath);
        });
        const previousLoadAll = useSettingsStore.getState().loadAll;
        const loadAll = vi.fn(() => gate);
        useSettingsStore.setState({ loadAll });
        const opening = useWorkspaceStore
          .getState()
          .openWorkspace(replacementPath);
        try {
          await vi.waitFor(() => expect(loadAll).toHaveBeenCalledOnce());
          if (order === "during-hydration") {
            apply(projection(4, "ready", "new-token"));
            apply(projection(6, "ready", "new-token"));
          }
          if (outcome === "failed") {
            apply(projection(4, "ready", "new-token"));
            if (order === "transition-to-unchanged")
              apply(projection(5, "transition", "transition-token"));
            else if (order === "same-path-new-open")
              apply(projection(5, "ready", "replacement-token"));
            else
              apply({
                schemaVersion: 1,
                revision: 5,
                status: order === "close" ? "closed" : "recovery-required",
                activation: order === "close" ? "none" : "requires-open",
                bindingToken: order === "close" ? null : "new-token",
              });
            apply(projection(6, "ready", "new-token"));
          }
          expect(useWorkspaceStore.getState().workspaceHydrated).toBe(false);
          expect(getCurrentImeWorkspaceIdentity()).toBeNull();
          releaseHydration();
          expect(await opening).toBe(outcome);
          if (order === "after-completion")
            apply(projection(6, "ready", "new-token"));
          if (outcome === "opened") {
            expect(useWorkspaceStore.getState()).toMatchObject({
              view: "editor",
              activeWorkspacePath: replacementPath,
              activeWorkspaceId: "replacement-id",
              workspaceOpenRevision: 2,
              workspaceHydrated: true,
              workspaceLifecycleRevision: 6,
              workspaceLifecycleBindingToken: "new-token",
              error: null,
            });
            expect(getCurrentImeWorkspaceIdentity()).toEqual({
              path: replacementPath,
              openRevision: 2,
            });
            expect(publications.length).toBeGreaterThan(0);
          } else {
            expect(useWorkspaceStore.getState().workspaceHydrated).toBe(false);
            expect(getCurrentImeWorkspaceIdentity()).toBeNull();
            expect(publications).toEqual([]);
          }
          expect(isQuiescenceLeaseActive()).toBe(false);
        } finally {
          releaseHydration();
          await opening;
          unsubscribe();
          useSettingsStore.setState({ loadAll: previousLoadAll });
          resetWorkspaceLifecycleProjectionForTest();
        }
      },
    );

    it.each([
      ["not-admitted", "before"],
      ["not-admitted", "after"],
      ["save", "before"],
      ["save", "after"],
    ])(
      "遅着した Ready の扱いを照合する（照合不能の拒否）",
      async (route, order) => {
        const { getState: get, setState: set } = useWorkspaceStore;
        const ready = (revision: number, bindingToken: string) => ({
          schemaVersion: 1,
          revision,
          status: "ready",
          activation: "ready",
          bindingToken,
        });
        const previous = ready(2, "previous");
        const next = ready(5, "next");
        const deliver = () => {
          applyWorkspaceLifecycleProjectionForTest(get, set, {
            ...ready(1, "opening"),
            status: "transition",
            activation: "none",
          });
          applyWorkspaceLifecycleProjectionForTest(get, set, previous);
        };
        resetWorkspaceLifecycleProjectionForTest();
        recorder._resetRecorderForTests();
        mockInvoke.mockImplementation(async (command, args) => {
          if (command === "open_workspace") {
            const lifecycle = args?.path === "/previous" ? previous : next;
            return {
              status: "ready",
              workspace: { name: lifecycle.bindingToken, isExisting: true },
              lifecycle,
            };
          }
          if (command === "get_global_settings")
            return { recentWorkspaces: [] };
          return { rows: [] };
        });
        const event = {
          domain: "editor",
          opType: "step",
          payload: {},
        } as const;
        const publications: string[] = [];
        const unsubscribe = useWorkspaceStore.subscribe((state) => {
          if (state.workspaceHydrated && state.activeWorkspacePath)
            publications.push(state.activeWorkspacePath);
        });
        try {
          await expect(get().openWorkspace("/previous")).resolves.toBe(
            "opened",
          );
          const write = captureWorkspaceWriteScope("project");
          expect(write.isCurrent()).toBe(true);
          await recorder.initRecorderForProject("project", "/previous");
          recorder.setRecorderEnabled(true);
          expect(recorder.recordChangeEvent(event)).not.toBeNull();
          recorder.resetRecorderChain();
          publications.length = 0;
          mockInvoke.mockImplementationOnce(async () => {
            if (order === "before") deliver();
            if (route === "not-admitted")
              return {
                status: "not-admitted",
                reasonCode: "busy",
                snapshot: { state: "transition", revision: 3 },
              };
            throw new IpcInvokeError("open_workspace", {
              code: "WORKSPACE_SAVE_UNSETTLED_PRE_NATIVE",
              outcome: "failed",
              retryable: false,
              message: "save",
            });
          });
          await expect(get().openWorkspace("/target")).resolves.toBe(
            route === "not-admitted" ? "blocked" : "failed",
          );
          expect(get()).toMatchObject({
            view: "launcher",
            workspaceHydrated: false,
          });
          const { error } = get();
          if (order === "after") deliver();
          expect.soft(get()).toMatchObject({
            view: "launcher",
            workspaceHydrated: false,
            workspaceSwitchInProgress: false,
            workspaceLifecycleRevision: 2,
            error,
          });
          // 先着の行は照合の確定より前の publish を含むため、後着の行だけで見る。
          if (order === "after") expect.soft(publications).toEqual([]);
          expect.soft(getCurrentImeWorkspaceIdentity()).toBeNull();
          expect.soft(write.isCurrent()).toBe(false);
          expect.soft(recorder.recordChangeEvent(event)).toBeNull();
          recorder.setRecorderEnabled(false);
          expect(isQuiescenceLeaseActive()).toBe(false);
          await expect(get().openWorkspace("/next")).resolves.toBe("opened");
          applyWorkspaceLifecycleProjectionForTest(get, set, next);
          expect(get()).toMatchObject({
            view: "editor",
            activeWorkspacePath: "/next",
            workspaceHydrated: true,
            workspaceLifecycleBindingToken: "next",
            error: null,
          });
          expect(getCurrentImeWorkspaceIdentity()).toEqual({
            path: "/next",
            openRevision: 2,
          });
          expect(write.isCurrent()).toBe(false);
        } finally {
          unsubscribe();
          recorder._resetRecorderForTests();
          resetWorkspaceLifecycleProjectionForTest();
          setCurrentImeWorkspaceIdentity(null);
        }
      },
    );

    it("publishes the replacement identity only after mandatory hydration completes", async () => {
      const previousPath = "D:\\Novels\\Existing";
      const replacementPath = "D:\\Novels\\Replacement";
      useWorkspaceStore.setState({
        view: "editor",
        activeWorkspacePath: previousPath,
        activeWorkspaceName: "Existing",
        workspaceOpenRevision: 3,
        workspaceHydrated: true,
      });
      setCurrentImeWorkspaceIdentity({
        path: previousPath,
        openRevision: 3,
      });
      mockInvoke.mockImplementation(async (command: string) => {
        if (command === "open_workspace") {
          return { name: "Replacement", isExisting: true };
        }
        if (command === "get_global_settings") {
          return {
            recentWorkspaces: [],
            lastActiveWorkspace: replacementPath,
            theme: "system",
            uiLanguage: "ja",
            uiScale: 1,
            showLauncherOnStartup: false,
            trustedWorkspaces: [replacementPath],
          };
        }
        return { rows: [] };
      });
      let releaseHydration!: () => void;
      const hydrationGate = new Promise<void>((resolve) => {
        releaseHydration = resolve;
      });
      const previousLoadAll = useSettingsStore.getState().loadAll;
      const loadAll = vi.fn(() => hydrationGate);
      useSettingsStore.setState({ loadAll });
      const opening = useWorkspaceStore
        .getState()
        .openWorkspace(replacementPath);

      try {
        await vi.waitFor(() => expect(loadAll).toHaveBeenCalledOnce());

        expect(useWorkspaceStore.getState()).toMatchObject({
          view: "editor",
          activeWorkspacePath: previousPath,
          activeWorkspaceName: "Existing",
          workspaceOpenRevision: 3,
          workspaceSwitchInProgress: true,
          workspaceHydrated: false,
        });
        expect(getCurrentImeWorkspaceIdentity()).toBeNull();
        expect(isQuiescenceLeaseActive()).toBe(true);

        releaseHydration();
        await opening;

        expect(useWorkspaceStore.getState()).toMatchObject({
          view: "editor",
          activeWorkspacePath: replacementPath,
          activeWorkspaceName: "Replacement",
          workspaceOpenRevision: 4,
          workspaceSwitchInProgress: false,
          workspaceHydrated: true,
        });
        expect(getCurrentImeWorkspaceIdentity()).toEqual({
          path: replacementPath,
          openRevision: 4,
        });
      } finally {
        releaseHydration();
        await opening;
        useSettingsStore.setState({ loadAll: previousLoadAll });
      }
    });

    it("keeps the UI unhydrated when mandatory post-swap hydration fails", async () => {
      const previousPath = "D:\\Novels\\Existing";
      const replacementPath = "D:\\Novels\\Replacement";
      useWorkspaceStore.setState({
        view: "editor",
        activeWorkspacePath: previousPath,
        activeWorkspaceName: "Existing",
        workspaceOpenRevision: 3,
        workspaceHydrated: true,
      });
      setCurrentImeWorkspaceIdentity({
        path: previousPath,
        openRevision: 3,
      });
      mockInvoke.mockImplementation(async (command: string) => {
        if (command === "open_workspace") {
          return { name: "Replacement", isExisting: true };
        }
        if (command === "get_global_settings") {
          return {
            recentWorkspaces: [],
            lastActiveWorkspace: replacementPath,
            theme: "system",
            uiLanguage: "ja",
            uiScale: 1,
            showLauncherOnStartup: false,
            trustedWorkspaces: [replacementPath],
          };
        }
        return { rows: [] };
      });
      const previousLoadAll = useSettingsStore.getState().loadAll;
      useSettingsStore.setState({
        loadAll: vi
          .fn()
          .mockRejectedValue(new Error("settings hydration failed")),
      });

      try {
        await useWorkspaceStore.getState().openWorkspace(replacementPath);

        expect(useWorkspaceStore.getState()).toMatchObject({
          view: "launcher",
          activeWorkspacePath: replacementPath,
          activeWorkspaceName: "Replacement",
          workspaceOpenRevision: 4,
          workspaceSwitchInProgress: false,
          workspaceHydrated: false,
          error: "settings hydration failed",
        });
        expect(getCurrentImeWorkspaceIdentity()).toBeNull();
        expect(isQuiescenceLeaseActive()).toBe(false);
      } finally {
        useSettingsStore.setState({ loadAll: previousLoadAll });
      }
    });

    it("releases both lifecycle leases when Project listing fails after the native swap", async () => {
      const previousPath = "D:\\Novels\\Existing";
      const replacementPath = "D:\\Novels\\Replacement";
      useWorkspaceStore.setState({
        view: "editor",
        activeWorkspacePath: previousPath,
        activeWorkspaceName: "Existing",
        workspaceOpenRevision: 3,
        workspaceHydrated: true,
      });
      setCurrentImeWorkspaceIdentity({
        path: previousPath,
        openRevision: 3,
      });
      mockInvoke.mockImplementation(async (command: string) => {
        if (command === "open_workspace") {
          return { name: "Replacement", isExisting: true };
        }
        if (command === "db_execute") {
          throw new Error("project list unavailable after swap");
        }
        return undefined;
      });

      await useWorkspaceStore.getState().openWorkspace(replacementPath);

      expect(useWorkspaceStore.getState()).toMatchObject({
        view: "launcher",
        activeWorkspacePath: replacementPath,
        activeWorkspaceName: "Replacement",
        workspaceOpenRevision: 4,
        workspaceSwitchInProgress: false,
        workspaceHydrated: false,
        error: expect.stringContaining("Failed query: select"),
      });
      expect(getCurrentImeWorkspaceIdentity()).toBeNull();
      expect(isQuiescenceLeaseActive()).toBe(false);
      expect(isProjectLoading()).toBe(false);

      const nextProjectLoad = vi.fn(async () => {});
      await withProjectLoad(nextProjectLoad);
      expect(nextProjectLoad).toHaveBeenCalledOnce();
    });

    it("keeps a same-path reopen unhydrated when the Project rebind fails", async () => {
      const samePath = "D:\\Novels\\Same";
      useWorkspaceStore.setState({
        view: "editor",
        activeWorkspacePath: samePath,
        activeWorkspaceName: "Same",
        workspaceOpenRevision: 7,
        workspaceHydrated: true,
      });
      setCurrentImeWorkspaceIdentity({
        path: samePath,
        openRevision: 7,
      });
      mockInvoke.mockImplementation(async (command: string) => {
        if (command === "open_workspace") {
          return { name: "Same", isExisting: true };
        }
        if (command === "get_global_settings") {
          return {
            recentWorkspaces: [],
            lastActiveWorkspace: samePath,
            theme: "system",
            uiLanguage: "ja",
            uiScale: 1,
            showLauncherOnStartup: false,
            trustedWorkspaces: [samePath],
          };
        }
        return { rows: [] };
      });
      const previousLoadProject =
        useProjectStore.getState().loadProjectWithinLifecycle;
      useProjectStore.setState({
        loadProjectWithinLifecycle: vi
          .fn()
          .mockRejectedValue(new Error("Project rebind failed")),
      });

      try {
        await useWorkspaceStore.getState().openWorkspace(samePath);

        expect(useWorkspaceStore.getState()).toMatchObject({
          view: "launcher",
          activeWorkspacePath: samePath,
          activeWorkspaceName: "Same",
          workspaceOpenRevision: 8,
          workspaceSwitchInProgress: false,
          workspaceHydrated: false,
          error: "Project rebind failed",
        });
        expect(getCurrentImeWorkspaceIdentity()).toBeNull();
        expect(isQuiescenceLeaseActive()).toBe(false);
      } finally {
        useProjectStore.setState({
          loadProjectWithinLifecycle: previousLoadProject,
        });
      }
    });

    it("pre-switch save が失敗したら native open を呼ばず旧 workspace を維持する", async () => {
      const previousPath = "D:\\Novels\\Existing";
      useWorkspaceStore.setState({
        view: "editor",
        activeWorkspacePath: previousPath,
        activeWorkspaceName: "Existing",
        workspaceOpenRevision: 3,
        workspaceHydrated: true,
      });
      const save = vi.fn().mockRejectedValue(new Error("disk full"));
      const autoSave = createAutoSave(save, 2000);
      const unregister = registerAutoSaveForQuiesce(autoSave);
      autoSave.schedule();

      try {
        await useWorkspaceStore
          .getState()
          .openWorkspace("D:\\Novels\\Replacement");

        const state = useWorkspaceStore.getState();
        // 枠を取る前の流しと、枠の中の確かめの 2 回。
        expect(save).toHaveBeenCalledTimes(2);
        expect(mockInvoke).not.toHaveBeenCalledWith(
          "open_workspace",
          expect.anything(),
        );
        expect(state.view).toBe("editor");
        expect(state.activeWorkspacePath).toBe(previousPath);
        expect(state.activeWorkspaceName).toBe("Existing");
        expect(state.workspaceOpenRevision).toBe(3);
        expect(state.workspaceHydrated).toBe(true);
        expect(state.workspaceSwitchInProgress).toBe(false);
        expect(state.error).toBe("disk full");
        expect(isQuiescenceLeaseActive()).toBe(false);
      } finally {
        unregister();
        autoSave.cancel();
      }
    });

    it("dirty が解消しない文書があれば native open 前に切替を中断する", async () => {
      const previousPath = "D:\\Novels\\Existing";
      useWorkspaceStore.setState({
        view: "editor",
        activeWorkspacePath: previousPath,
        activeWorkspaceName: "Existing",
        workspaceOpenRevision: 3,
        workspaceHydrated: true,
      });
      useEditorSessionStore
        .getState()
        .setDocumentDirty(
          { kind: "snippet", id: "snippet-1" },
          true,
          createEditorInstanceId("test-editor"),
        );

      await useWorkspaceStore
        .getState()
        .openWorkspace("D:\\Novels\\Replacement");

      const state = useWorkspaceStore.getState();
      expect(mockInvoke).not.toHaveBeenCalledWith(
        "open_workspace",
        expect.anything(),
      );
      expect(state.view).toBe("editor");
      expect(state.activeWorkspacePath).toBe(previousPath);
      expect(state.workspaceOpenRevision).toBe(3);
      expect(state.workspaceHydrated).toBe(true);
      expect(state.error).toBe(
        "未保存または競合中の変更があるため、ワークスペースを切り替えませんでした",
      );
    });

    it("本文外のtracked writeも完了するまでnative swapを待つ", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tracked = trackPendingEditorWrite(gate);
      mockInvoke.mockResolvedValue({ name: "Replacement" });

      const opening = useWorkspaceStore
        .getState()
        .openWorkspace("D:\\Novels\\Replacement");
      try {
        // 枠を取る前の流しが、この書込みを待つ。
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(isQuiescenceLeaseActive()).toBe(false);
        expect(mockInvoke).not.toHaveBeenCalledWith(
          "open_workspace",
          expect.anything(),
        );
      } finally {
        release();
        await tracked;
        await opening;
      }
      expect(isQuiescenceLeaseActive()).toBe(false);
      expect(mockInvoke).toHaveBeenCalledWith("open_workspace", {
        path: "D:\\Novels\\Replacement",
      });
    });

    it("進行中のProject loadを完了させ、新規loadをleaseで止めてからnative swapする", async () => {
      const order: string[] = [];
      setCurrentImeWorkspaceIdentity({
        path: "D:\\Novels\\Existing",
        openRevision: 9,
      });
      let releaseExisting!: () => void;
      const existingGate = new Promise<void>((resolve) => {
        releaseExisting = resolve;
      });
      const existingLoad = withProjectLoad(async () => {
        order.push("existing-project-start");
        await existingGate;
        order.push("existing-project-finish");
      });
      await Promise.resolve();

      mockInvoke.mockImplementation(async (command: string) => {
        if (command === "open_workspace") {
          order.push("native-workspace-swap");
          return { name: "Replacement", isExisting: true };
        }
        if (command === "get_global_settings") {
          return {
            recentWorkspaces: [],
            lastActiveWorkspace: "D:\\Novels\\Replacement",
            theme: "system",
            uiLanguage: "ja",
            uiScale: 1,
            showLauncherOnStartup: false,
            trustedWorkspaces: ["D:\\Novels\\Replacement"],
          };
        }
        return { rows: [] };
      });

      const opening = useWorkspaceStore
        .getState()
        .openWorkspace("D:\\Novels\\Replacement");
      let lateProjectStarted = false;
      let identityAtLateProjectStart:
        | ReturnType<typeof getCurrentImeWorkspaceIdentity>
        | undefined;
      let lateLoad: Promise<void> | undefined;
      try {
        await vi.waitFor(() =>
          expect(isQuiescenceLeaseActive("workspace-open")).toBe(true),
        );
        expect(order).toEqual(["existing-project-start"]);
        expect(getCurrentImeWorkspaceIdentity()).toEqual({
          path: "D:\\Novels\\Existing",
          openRevision: 9,
        });

        lateLoad = withProjectLoad(async () => {
          lateProjectStarted = true;
          identityAtLateProjectStart = getCurrentImeWorkspaceIdentity();
          order.push("late-project-start");
        });
        await Promise.resolve();
        expect(lateProjectStarted).toBe(false);

        releaseExisting();
        await existingLoad;
        await opening;
        await lateLoad;
      } finally {
        releaseExisting();
        await existingLoad;
        await opening;
        await lateLoad;
      }

      expect(order).toEqual([
        "existing-project-start",
        "existing-project-finish",
        "native-workspace-swap",
        "late-project-start",
      ]);
      expect(identityAtLateProjectStart).toEqual({
        path: "D:\\Novels\\Replacement",
        openRevision: 1,
      });
    });

    it("hydrates the Project under the Workspace lease before every ready publication", async () => {
      const samePath = "D:\\Novels\\Same";
      const loadedProjectId = "loaded-project";
      useProjectStore.setState({ currentProjectId: loadedProjectId });
      publishCurrentProjectId(loadedProjectId);
      const settingsShape = {
        recentWorkspaces: [],
        lastActiveWorkspace: samePath,
        theme: "system",
        uiLanguage: "ja",
        uiScale: 1,
        showLauncherOnStartup: false,
        trustedWorkspaces: [samePath],
      };
      mockInvoke.mockImplementation((cmd: string) => {
        switch (cmd) {
          case "open_workspace":
            return Promise.resolve({ name: "Same", isExisting: true });
          case "get_global_settings":
            return Promise.resolve(settingsShape);
          case "db_execute":
            return Promise.resolve({ rows: [] });
          default:
            return Promise.resolve(undefined);
        }
      });
      const hydrateProject = vi.fn(
        async (
          _projectId: string,
          context: { owner: string },
          options?: {
            skipStrictQuiescence?: boolean;
            workspaceOpenRevision?: number;
          },
        ) => {
          expect(context.owner).toBe("workspace");
          expect(options?.skipStrictQuiescence).toBe(true);
          expect(getCurrentImeWorkspaceIdentity()).toBeNull();
        },
      );
      const previousLoadProject =
        useProjectStore.getState().loadProjectWithinLifecycle;
      useProjectStore.setState({
        loadProjectWithinLifecycle: hydrateProject,
      });

      try {
        useWorkspaceStore.setState({
          view: "editor",
          activeWorkspacePath: samePath,
          workspaceOpenRevision: 4,
        });
        await useWorkspaceStore.getState().openWorkspace(samePath);
        expect(useWorkspaceStore.getState().error).toBeNull();
        expect(useWorkspaceStore.getState().workspaceOpenRevision).toBe(5);
        expect(hydrateProject).toHaveBeenCalledTimes(1);
        expect(hydrateProject.mock.calls[0]?.[2]).toMatchObject({
          workspaceOpenRevision: 5,
        });

        hydrateProject.mockClear();
        useWorkspaceStore.setState({
          view: "editor",
          activeWorkspacePath: "D:\\Novels\\Other",
        });
        await useWorkspaceStore.getState().openWorkspace(samePath);
        expect(useWorkspaceStore.getState().workspaceOpenRevision).toBe(6);
        expect(hydrateProject).toHaveBeenCalledTimes(1);
        expect(hydrateProject.mock.calls[0]?.[2]).toMatchObject({
          workspaceOpenRevision: 6,
        });
      } finally {
        useProjectStore.setState({
          loadProjectWithinLifecycle: previousLoadProject,
        });
      }
    });

    it("traces the successful Workspace transition through ready publication with one id", async () => {
      const oldPath = "D:\\Novels\\Existing";
      const nextPath = "D:\\Novels\\Replacement";
      const settings = {
        recentWorkspaces: [],
        lastActiveWorkspace: nextPath,
        theme: "system",
        uiLanguage: "ja",
        uiScale: 1,
        showLauncherOnStartup: false,
        trustedWorkspaces: [nextPath],
      };
      useWorkspaceStore.setState({
        view: "editor",
        activeWorkspacePath: oldPath,
        workspaceOpenRevision: 8,
        workspaceHydrated: true,
      });
      setCurrentImeWorkspaceIdentity({
        path: oldPath,
        openRevision: 8,
      });
      mockInvoke.mockImplementation((command: string) => {
        if (command === "open_workspace") {
          return Promise.resolve({
            name: "Replacement",
            isExisting: true,
            workspaceId: "workspace-b",
          });
        }
        if (command === "get_global_settings") {
          return Promise.resolve(settings);
        }
        if (command === "db_execute") {
          return Promise.resolve({ rows: [] });
        }
        return Promise.resolve(undefined);
      });
      const events: LifecycleTraceEvent[] = [];
      const publicationSnapshots: Array<{
        phase: LifecycleTraceEvent["phase"];
        activeWorkspacePath: string | null;
        workspaceHydrated: boolean;
        identity: ReturnType<typeof getCurrentImeWorkspaceIdentity>;
      }> = [];
      Object.assign(globalThis, {
        [LIFECYCLE_TRACE_OPT_IN_KEY]: true,
      });
      const unsubscribe = subscribeLifecycleTrace((event) => {
        if (event.kind !== "workspace") return;
        events.push(event);
        if (
          event.phase === "authority-commit" ||
          event.phase === "new-scope-hydrated"
        ) {
          const state = useWorkspaceStore.getState();
          publicationSnapshots.push({
            phase: event.phase,
            activeWorkspacePath: state.activeWorkspacePath,
            workspaceHydrated: state.workspaceHydrated,
            identity: getCurrentImeWorkspaceIdentity(),
          });
        }
      });

      try {
        await useWorkspaceStore.getState().openWorkspace(nextPath);

        expect(events.map((event) => event.phase)).toEqual([
          "switch-requested",
          "quiescence-started",
          "authority-commit",
          "new-scope-hydrated",
        ]);
        expect(new Set(events.map((event) => event.transitionId)).size).toBe(1);
        expect(events[0]).toMatchObject({
          from: {
            workspacePath: oldPath,
            workspaceOpenRevision: 8,
          },
          to: {
            workspacePath: nextPath,
          },
        });
        expect(events.at(-1)?.to).toMatchObject({
          workspacePath: nextPath,
          workspaceOpenRevision: 9,
        });
        expect(publicationSnapshots).toEqual([
          {
            phase: "authority-commit",
            activeWorkspacePath: nextPath,
            workspaceHydrated: false,
            identity: {
              path: nextPath,
              openRevision: 9,
            },
          },
          {
            phase: "new-scope-hydrated",
            activeWorkspacePath: nextPath,
            workspaceHydrated: true,
            identity: {
              path: nextPath,
              openRevision: 9,
            },
          },
        ]);
        expect(useWorkspaceStore.getState()).toMatchObject({
          activeWorkspacePath: nextPath,
          workspaceOpenRevision: 9,
          workspaceHydrated: true,
        });
      } finally {
        unsubscribe();
        Reflect.deleteProperty(globalThis, LIFECYCLE_TRACE_OPT_IN_KEY);
      }
    });
  });

  describe("requestOpenWorkspace", () => {
    it("serializes requests before validation so a later selection cannot overtake the first", async () => {
      const firstPath = "D:\\Novels\\First";
      const secondPath = "D:\\Novels\\Second";
      let resolveFirstValidation!: (valid: boolean) => void;
      const firstValidation = new Promise<boolean>((resolve) => {
        resolveFirstValidation = resolve;
      });
      useWorkspaceStore.setState({
        globalSettings: {
          recentWorkspaces: [
            { path: firstPath, lastOpened: "2026-08-02T00:00:00Z" },
            { path: secondPath, lastOpened: "2026-08-01T00:00:00Z" },
          ],
          lastActiveWorkspace: null,
          theme: "system",
          uiLanguage: "ja",
          uiScale: 1,
          showLauncherOnStartup: false,
          trustedWorkspaces: [firstPath, secondPath],
        },
      });
      mockInvoke.mockImplementation(
        async (command: string, args?: Record<string, unknown>) => {
          if (command === "validate_workspace_path") {
            return args?.path === firstPath ? firstValidation : true;
          }
          if (command === "open_workspace") {
            const path = String(args?.path);
            return {
              name: path === firstPath ? "First" : "Second",
              isExisting: true,
            };
          }
          if (command === "get_global_settings") {
            return useWorkspaceStore.getState().globalSettings;
          }
          if (command === "db_execute") return { rows: [] };
          return undefined;
        },
      );

      const firstRequest = useWorkspaceStore
        .getState()
        .requestOpenWorkspace(firstPath);
      await vi.waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith("validate_workspace_path", {
          path: firstPath,
        }),
      );

      await useWorkspaceStore.getState().requestOpenWorkspace(secondPath);
      resolveFirstValidation(true);
      await firstRequest;

      expect(
        mockInvoke.mock.calls
          .filter(([command]) => command === "open_workspace")
          .map(([, args]) => args?.path),
      ).toEqual([firstPath]);
      expect(useWorkspaceStore.getState().activeWorkspacePath).toBe(firstPath);
    });

    it("validates a recent workspace only once before opening it", async () => {
      const path = "D:\\Novels\\Recent";
      useWorkspaceStore.setState({
        globalSettings: {
          recentWorkspaces: [{ path, lastOpened: "2026-08-02T00:00:00Z" }],
          lastActiveWorkspace: null,
          theme: "system",
          uiLanguage: "ja",
          uiScale: 1,
          showLauncherOnStartup: false,
          trustedWorkspaces: [path],
        },
      });
      mockInvoke.mockImplementation(async (command: string) => {
        if (command === "validate_workspace_path") return true;
        if (command === "open_workspace") {
          return { name: "Recent", isExisting: true };
        }
        if (command === "get_global_settings") {
          return useWorkspaceStore.getState().globalSettings;
        }
        if (command === "db_execute") return { rows: [] };
        return undefined;
      });

      await useWorkspaceStore.getState().openRecentWorkspace(path);

      expect(
        mockInvoke.mock.calls.filter(
          ([command]) => command === "validate_workspace_path",
        ),
      ).toHaveLength(1);
      expect(useWorkspaceStore.getState().activeWorkspacePath).toBe(path);
    });

    it("does not trust a new workspace when opening is blocked", async () => {
      const path = "D:\\Novels\\Blocked";
      useWorkspaceStore.setState({
        globalSettings: {
          recentWorkspaces: [],
          lastActiveWorkspace: null,
          theme: "system",
          uiLanguage: "ja",
          uiScale: 1,
          showLauncherOnStartup: false,
          trustedWorkspaces: [],
        },
      });
      useInlineAiStore.setState({ status: "diffShown" });
      mockInvoke.mockResolvedValueOnce(false);

      await useWorkspaceStore.getState().requestOpenWorkspace(path);

      expect(mockInvoke).not.toHaveBeenCalledWith(
        "open_workspace",
        expect.anything(),
      );
      expect(
        useWorkspaceStore.getState().globalSettings?.trustedWorkspaces,
      ).not.toContain(path);
    });

    // Panel windows are reopened for a new Workspace only once Main sees this
    // save (DR-JF-14); the order is part of that contract.
    it("saves a new workspace's trust after its Native open", async () => {
      const path = "D:\\Novels\\New";
      useWorkspaceStore.setState({
        globalSettings: {
          recentWorkspaces: [],
          lastActiveWorkspace: null,
          theme: "system",
          uiLanguage: "ja",
          uiScale: 1,
          showLauncherOnStartup: false,
          trustedWorkspaces: [],
        },
      });
      mockInvoke.mockImplementation(async (command: string) => {
        if (command === "validate_workspace_path") return false;
        if (command === "open_workspace") {
          return { name: "New", isExisting: false };
        }
        if (command === "get_global_settings") {
          return useWorkspaceStore.getState().globalSettings;
        }
        if (command === "db_execute") return { rows: [] };
        return undefined;
      });

      await useWorkspaceStore.getState().requestOpenWorkspace(path);

      const calls = mockInvoke.mock.calls;
      const opened = calls.findIndex(
        ([command]) => command === "open_workspace",
      );
      const trusted = calls.findIndex(
        ([command, args]) =>
          command === "save_global_settings" &&
          (
            args as { settings: { trustedWorkspaces?: string[] } }
          ).settings.trustedWorkspaces?.includes(path) === true,
      );
      expect(opened).toBeGreaterThanOrEqual(0);
      expect(trusted).toBeGreaterThan(opened);
    });

    it("releases request admission after path validation fails", async () => {
      const failedPath = "D:\\Novels\\Unavailable";
      const nextPath = "D:\\Novels\\Available";
      useWorkspaceStore.setState({
        globalSettings: {
          recentWorkspaces: [],
          lastActiveWorkspace: null,
          theme: "system",
          uiLanguage: "ja",
          uiScale: 1,
          showLauncherOnStartup: false,
          trustedWorkspaces: [nextPath],
        },
      });
      mockInvoke.mockRejectedValueOnce(new Error("validation unavailable"));

      await useWorkspaceStore.getState().requestOpenWorkspace(failedPath);

      expect(useWorkspaceStore.getState()).toMatchObject({
        workspaceOpenRequestInProgress: false,
        error: "validation unavailable",
      });

      mockInvoke.mockImplementation(async (command: string) => {
        if (command === "validate_workspace_path") return true;
        if (command === "open_workspace") {
          return { name: "Available", isExisting: true };
        }
        if (command === "get_global_settings") {
          return useWorkspaceStore.getState().globalSettings;
        }
        if (command === "db_execute") return { rows: [] };
        return undefined;
      });

      await useWorkspaceStore.getState().requestOpenWorkspace(nextPath);

      expect(useWorkspaceStore.getState()).toMatchObject({
        activeWorkspacePath: nextPath,
        workspaceOpenRequestInProgress: false,
      });
    });

    it("auto-trusts a brand-new workspace so next launch skips the trust dialog", async () => {
      useWorkspaceStore.setState({
        globalSettings: {
          recentWorkspaces: [],
          lastActiveWorkspace: null,
          theme: "system",
          uiLanguage: "ja",
          uiScale: 1,
          showLauncherOnStartup: false,
          trustedWorkspaces: [],
        },
      });

      const newPath = "D:\\Novels\\NewProject";
      const openedSettings = {
        recentWorkspaces: [
          { path: newPath, lastOpened: "2026-04-16T00:00:00Z" },
        ],
        lastActiveWorkspace: newPath,
        theme: "system",
        uiLanguage: "ja",
        uiScale: 1,
        showLauncherOnStartup: false,
        trustedWorkspaces: [],
      };
      mockInvoke.mockImplementation(async (command: string) => {
        if (command === "validate_workspace_path") return false;
        if (command === "open_workspace") {
          return { name: "NewProject", isExisting: false };
        }
        if (command === "get_global_settings") return openedSettings;
        if (command === "db_execute") return { rows: [] };
        if (command === "save_global_settings") return undefined;
        return undefined;
      });

      await useWorkspaceStore.getState().requestOpenWorkspace(newPath);

      const state = useWorkspaceStore.getState();
      expect(state.view).toBe("editor");
      expect(state.globalSettings?.trustedWorkspaces).toContain(newPath);
    });

    it("shows trust dialog for existing untrusted workspace", async () => {
      useWorkspaceStore.setState({
        globalSettings: {
          recentWorkspaces: [],
          lastActiveWorkspace: null,
          theme: "system",
          uiLanguage: "ja",
          uiScale: 1,
          showLauncherOnStartup: false,
          trustedWorkspaces: [],
        },
      });

      const untrustedPath = "D:\\Novels\\OtherProject";
      mockInvoke
        // validate_workspace_path → true (exists but not trusted)
        .mockResolvedValueOnce(true);

      await useWorkspaceStore.getState().requestOpenWorkspace(untrustedPath);

      const state = useWorkspaceStore.getState();
      expect(state.pendingTrustPath).toBe(untrustedPath);
      expect(state.view).not.toBe("editor");
    });
  });

  describe("showLauncher", () => {
    it("switches view to launcher", () => {
      useWorkspaceStore.setState({ view: "editor" });
      useWorkspaceStore.getState().showLauncher();
      expect(useWorkspaceStore.getState().view).toBe("launcher");
    });
  });

  describe("seedAndOpenSample", () => {
    it("replaces the previous immutable sample generation in trusted workspaces", async () => {
      const oldSample =
        "/data/sample-workspace-11111111-1111-1111-1111-111111111111";
      const newSample =
        "/data/sample-workspace-22222222-2222-2222-2222-222222222222";
      const userWorkspace = "/novels/main";
      const originalOpenWorkspace = useWorkspaceStore.getState().openWorkspace;
      const originalLoadProject = useProjectStore.getState().loadProject;
      const openWorkspace = vi.fn().mockResolvedValue("opened");
      const loadProject = vi.fn(async (projectId: string) => {
        useProjectStore.setState({ currentProjectId: projectId });
      });
      useWorkspaceStore.setState({
        openWorkspace,
        globalSettings: {
          recentWorkspaces: [],
          lastActiveWorkspace: oldSample,
          theme: "system",
          uiLanguage: "ja",
          uiScale: 100,
          showLauncherOnStartup: false,
          trustedWorkspaces: [userWorkspace, oldSample],
          sampleWorkspacePath: oldSample,
        },
      });
      useProjectStore.setState({
        currentProjectId: "user-project",
        loadProject,
      });
      mockInvoke
        .mockResolvedValueOnce({
          path: newSample,
          projectId: "grimodex-tutorial-project",
        })
        .mockResolvedValueOnce({
          ...useWorkspaceStore.getState().globalSettings,
          sampleWorkspacePath: newSample,
        })
        .mockResolvedValueOnce(undefined);

      try {
        await useWorkspaceStore
          .getState()
          .seedAndOpenSample("ja", '{"preset":"full"}');

        expect(mockInvoke).toHaveBeenNthCalledWith(3, "save_global_settings", {
          settings: expect.objectContaining({
            trustedWorkspaces: [userWorkspace, newSample],
            sampleWorkspacePath: newSample,
          }),
        });
        expect(openWorkspace).toHaveBeenCalledWith(newSample);
        expect(loadProject).toHaveBeenCalledWith("grimodex-tutorial-project");
        expect(useWorkspaceStore.getState().showSampleTour).toBe(true);
      } finally {
        useWorkspaceStore.setState({ openWorkspace: originalOpenWorkspace });
        useProjectStore.setState({ loadProject: originalLoadProject });
      }
    });

    it.each(["editor", "welcome"] as const)(
      "%s から同じ言語と方針で再試行できる",
      async (view) => {
        const original = useWorkspaceStore.getState();
        const policy = '{"preset":"off"}';
        const projectId = "sample";
        useProjectStore.setState({ currentProjectId: projectId });
        useWorkspaceStore.setState({
          view,
          openWorkspace: vi.fn().mockResolvedValue("opened"),
          updateGlobalSettings: vi.fn().mockResolvedValue(true),
        });
        mockInvoke.mockRejectedValueOnce(new Error()).mockResolvedValueOnce({
          path: "/sample",
          projectId,
        });
        try {
          await original.seedAndOpenSample("ja", policy);
          expect(toast.error).toHaveBeenCalledExactlyOnceWith(
            i18next.t("common.error"),
          );
          if (view === "welcome")
            expect(useWorkspaceStore.getState().error).toBeNull();
          expect(useWorkspaceStore.getState().showSampleTour).toBe(false);
          await original.seedAndOpenSample("ja", policy);
          expect(mockInvoke).toHaveBeenNthCalledWith(
            2,
            "seed_sample_workspace",
            {
              language: "ja",
              aiPolicy: policy,
            },
          );
          expect(useWorkspaceStore.getState().showSampleTour).toBe(true);
          expect(toast.error).toHaveBeenCalledOnce();
        } finally {
          useWorkspaceStore.setState(original);
        }
      },
    );

    it("does not show the tour when sample seeding fails", async () => {
      mockInvoke.mockRejectedValueOnce(new Error("sample seed failed"));

      await useWorkspaceStore
        .getState()
        .seedAndOpenSample("ja", '{"preset":"full"}');

      expect(useWorkspaceStore.getState().showSampleTour).toBe(false);
      expect(useWorkspaceStore.getState().error).toBe("sample seed failed");
    });

    it("does not show the tour when the seeded project cannot become active", async () => {
      const samplePath = "/data/sample-workspace";
      const originalOpenWorkspace = useWorkspaceStore.getState().openWorkspace;
      const originalLoadProject = useProjectStore.getState().loadProject;
      const openWorkspace = vi.fn().mockResolvedValue("opened");
      const loadProject = vi.fn().mockResolvedValue(undefined);
      useWorkspaceStore.setState({
        openWorkspace,
        globalSettings: {
          recentWorkspaces: [],
          lastActiveWorkspace: samplePath,
          theme: "system",
          uiLanguage: "ja",
          uiScale: 100,
          showLauncherOnStartup: false,
          trustedWorkspaces: [samplePath],
          sampleWorkspacePath: samplePath,
        },
      });
      useProjectStore.setState({
        currentProjectId: "user-project",
        loadProject,
      });
      mockInvoke.mockResolvedValueOnce({
        path: samplePath,
        projectId: "grimodex-tutorial-project",
      });

      try {
        await useWorkspaceStore
          .getState()
          .seedAndOpenSample("ja", '{"preset":"full"}');

        expect(loadProject).toHaveBeenCalledWith("grimodex-tutorial-project");
        expect(useWorkspaceStore.getState().showSampleTour).toBe(false);
        expect(useWorkspaceStore.getState().error).toBe(
          "Tutorial project did not become active",
        );
      } finally {
        useWorkspaceStore.setState({ openWorkspace: originalOpenWorkspace });
        useProjectStore.setState({ loadProject: originalLoadProject });
      }
    });
  });

  // 保存成否を戻り値で返す契約（呼び出し側が失敗をユーザーへ通知できるように）。
  describe("updateGlobalSettings — 保存成否の戻り値", () => {
    beforeEach(() => {
      useWorkspaceStore.setState({
        globalSettings: {
          recentWorkspaces: [],
          lastActiveWorkspace: null,
          theme: "system",
          showLauncherOnStartup: false,
          uiLanguage: "ja",
          uiScale: 100,
        },
      });
    });

    it("成功時は true を返し設定を保持する", async () => {
      mockInvoke.mockResolvedValueOnce(undefined);
      const ok = await useWorkspaceStore
        .getState()
        .updateGlobalSettings({ theme: "dark" });
      expect(ok).toBe(true);
      expect(useWorkspaceStore.getState().globalSettings?.theme).toBe("dark");
    });

    it("失敗時は false を返し楽観的変更をリバートする", async () => {
      mockInvoke.mockRejectedValueOnce(new Error("save failed"));
      const ok = await useWorkspaceStore
        .getState()
        .updateGlobalSettings({ theme: "dark" });
      expect(ok).toBe(false);
      // リバートされ元の "system" に戻る。
      expect(useWorkspaceStore.getState().globalSettings?.theme).toBe("system");
    });
  });
});
