// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IpcInvokeError } from "@/lib/tauri";
import * as projects from "@/application/project/currentProjectAuthority";
import * as projectCommands from "@/application/project/workspaceProjectCommands";
import * as hydration from "@/application/workspace/workspaceHydration";
import { cancelWorkspaceScopedSchedules } from "@/application/workspace/workspaceScheduleQuiescence";
import * as openTrace from "@/features/workspace/workspaceOpenTraceIntegration";
import { useTabStore } from "@/features/editor/tabStore";
import { getCurrentImeWorkspaceIdentity } from "@/features/ime/workspaceScope";
import { useProjectStore } from "@/features/project/projectStore";
import {
  _resetQuiescenceLeasesForTests,
  acquireQuiescenceLease,
  isQuiescenceLeaseActive,
  isRendererTeardownStarted,
} from "@/application/lifecycle/quiescenceLease";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  _resetMutationAuthorityForTests,
  captureMutationAuthority,
  captureWorkspaceWriteScope,
  runAuthoritativeMutation,
} from "@/features/concurrency/mutationAuthority";
import {
  getCurrentWorkspaceIdentity,
  setCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { useWorkspaceStore } from "@/features/workspace/store";
import type { WorkspaceRestoreOutcome } from "@/../electron/shared/workspaceRestoreOutcome";
import {
  applyWorkspaceLifecycleProjectionForTest,
  noteExplicitWorkspaceHydration,
  resetWorkspaceLifecycleProjectionForTest,
} from "@/features/workspace/workspaceLifecycleProjection";
import * as settings from "./api";

const restoreMock = vi.hoisted(() =>
  vi.fn<() => Promise<WorkspaceRestoreOutcome>>(),
);
const recorderMock = vi.hoisted(() => ({
  beginWorkspaceSwitch: vi.fn(),
  endWorkspaceSwitch: vi.fn(),
  invalidateWorkspaceBindingForLifecycle: vi.fn(),
  pauseWorkspaceBindingForLifecycle: vi.fn(),
  resumeWorkspaceBindingAfterExplicitOpen: vi.fn(() => true),
  resumeWorkspaceBindingAfterLifecycleUnchanged: vi.fn(() => true),
}));

vi.mock("./backupApi", () => ({
  restoreBackup: restoreMock,
}));
vi.mock("@/application/workspace/workspaceScheduleQuiescence", () => ({
  cancelWorkspaceScopedSchedules: vi.fn(),
}));
vi.mock("@/features/editor/editorSaveRegistry", () => ({
  clearRetainedEditorRecoveryDraftsForScopeChange: vi.fn(),
}));
vi.mock("@/features/timelapse/recorder", () => recorderMock);

import {
  isRestoreRefusedInUse,
  isTerminalRestoreError,
  restoreBackupWithWorkspaceAuthority,
} from "./backupRestoreAuthority";

function restoredOutcome(): WorkspaceRestoreOutcome {
  return {
    status: "restored",
    operationOutcome: "succeeded",
    contentEffect: "replaced",
    lifecycle: {
      schemaVersion: 1,
      revision: 4,
      status: "ready",
      bindingToken: "restore-token",
      activation: "ready",
    },
    activation: "ready",
  };
}

function unchangedOutcome(
  bindingToken = "ready-token",
): WorkspaceRestoreOutcome {
  return {
    status: "unchanged",
    operationOutcome: "failed",
    contentEffect: "none",
    lifecycle: {
      schemaVersion: 1,
      revision: 4,
      status: "ready",
      bindingToken,
      activation: "ready",
    },
  };
}

function notAdmittedOutcome(
  lifecycle: WorkspaceRestoreOutcome["lifecycle"] = {
    ...ready,
    revision: 3,
    status: "transition",
    activation: "none",
  },
): WorkspaceRestoreOutcome {
  return {
    status: "not-admitted",
    operationOutcome: "unknown",
    contentEffect: "none",
    lifecycle,
    reasonCode: "lifecycle-not-admitted",
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function nextRestoreQuiescence() {
  const entered = deferred<void>();
  vi.mocked(cancelWorkspaceScopedSchedules).mockImplementationOnce(() =>
    entered.resolve(),
  );
  return entered.promise;
}

const { getState: get, setState: set } = useWorkspaceStore;
const code = "WORKSPACE_SAVE_UNSETTLED_PRE_NATIVE";
const identity = { path: "/workspace/a", openRevision: 3 };
const ready = {
  schemaVersion: 1,
  revision: 4,
  status: "ready",
  bindingToken: "ready-token",
  activation: "ready",
} as const;
const readyB = { ...ready, revision: 6, bindingToken: "new-token" };
const binding = {
  authorityId: "workspace-a",
  generation: 8,
  authorityInstanceId: "12",
};

function refusal(bindingToken: string | null = ready.bindingToken) {
  return new IpcInvokeError("restore_backup", {
    code,
    message: code,
    retryable: false,
    outcome: "failed",
    details: bindingToken ? { bindingToken } : undefined,
  });
}

describe("restoreBackupWithWorkspaceAuthority", () => {
  let mainBinding: typeof binding | null;
  let mainProject: string | null;
  const captureBinding = vi.fn(async () => mainBinding);

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mainBinding = binding;
    captureBinding.mockReset();
    mainProject = null;
    // 読取りを実際の IPC キューに通し、静止中の読取りが遮断されたままだと検出する。
    vi.stubGlobal("grimodex", {
      listen: () => () => {},
      async invoke(cmd: string, args: Record<string, unknown> = {}) {
        if (cmd === "narrative_extraction_capture_workspace_binding") {
          const value = await captureBinding();
          if (!value || args.expectedWorkspacePath !== identity.path)
            throw new Error("workspace unavailable");
          return { ok: true, value };
        }
        if (cmd === "db_execute") {
          if (String(args.sql).includes('from "projects"')) {
            return { ok: true, value: { rows: [{ id: mainProject }] } };
          }
          const key = "workspace.lastActiveProjectId";
          if (Array.isArray(args.params) && args.params[0] === key) {
            const rows = mainProject ? [{ key, value: mainProject }] : [];
            return { ok: true, value: { rows } };
          }
        }
        if (cmd === "open_workspace") {
          return {
            ok: true,
            value: {
              status: "ready",
              workspace: { name: "B", isExisting: true, workspaceId: "b" },
              lifecycle: readyB,
            },
          };
        }
        if (cmd === "get_global_settings") return { ok: true, value: {} };
        throw new Error(`unexpected IPC: ${cmd}`);
      },
    });
    _resetMutationAuthorityForTests();
    _resetQuiescenceLeasesForTests();
    publishCurrentProjectId("project-a");
    setCurrentWorkspaceIdentity({ path: "/workspace/a", openRevision: 3 });
    useWorkspaceStore.setState({
      view: "editor",
      activeWorkspacePath: "/workspace/a",
      activeWorkspaceId: "workspace-a",
      activeWorkspaceName: "Workspace A",
      workspaceOpenRevision: 3,
      workspaceHydrated: true,
      workspaceSwitchInProgress: false,
      recoveryShell: null,
      error: null,
      workspaceLifecycleRevision: 3,
      workspaceLifecycleStatus: "ready",
      workspaceLifecycleActivation: "ready",
      workspaceLifecycleBindingToken: "ready-token",
    });
    resetWorkspaceLifecycleProjectionForTest();
    applyWorkspaceLifecycleProjectionForTest(
      useWorkspaceStore.getState,
      useWorkspaceStore.setState,
      {
        schemaVersion: 1,
        revision: 3,
        status: "ready",
        bindingToken: "ready-token",
        activation: "ready",
      },
    );
    restoreMock.mockReset().mockResolvedValue(restoredOutcome());
  });

  describe("復元前後のタブ配置の自動保存", () => {
    const tabs = useTabStore.getState();

    async function loadTabs(projectId: string) {
      expect(await tabs.loadTabState(projectId)).toBe(true);
      tabs.initAutoSave(projectId);
    }

    beforeEach(async () => {
      // 前の Open と同じ作品を開いても、ストアから作品の交替が通知されるようにする。
      useProjectStore.setState({ currentProjectId: "project-a" });
      mainProject = "project-a";
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.spyOn(settings, "getProjectSetting").mockResolvedValue("{}");
      vi.spyOn(settings, "setProjectSetting").mockResolvedValue();
      await loadTabs("project-a");
    });

    afterEach(() => {
      tabs.resetForProject();
      vi.useRealTimers();
    });

    it.each([
      ["別窓による中止", "PANEL_WINDOWS_STILL_OPEN"],
      ["変更なしの失敗", "NEX_WORKSPACE_RESTORE_UNCHANGED"],
    ])("%sの後、同じ作品の配置を再び保存する", async (_, reason) => {
      restoreMock.mockImplementationOnce(async () => {
        expect(getCurrentWorkspaceIdentity()).toBeNull();
        tabs.openPinned("during");
        await vi.advanceTimersByTimeAsync(501);
        if (reason === "PANEL_WINDOWS_STILL_OPEN") throw new Error(reason);
        return unchangedOutcome();
      });
      await expect(
        restoreBackupWithWorkspaceAuthority("backup.db"),
      ).rejects.toThrow(reason);
      expect(settings.setProjectSetting).not.toHaveBeenCalled();

      tabs.openPinned("after");
      await vi.advanceTimersByTimeAsync(501);
      expect(settings.setProjectSetting).toHaveBeenCalledExactlyOnceWith(
        "project-a",
        "editor.tabState",
        expect.stringContaining('"activeTabId":"after"'),
      );
    });

    it("予約を復元前に保存し、保存未決で拒否されても次の変更を保存する", async () => {
      tabs.openPinned("before");
      restoreMock.mockImplementationOnce(async () => {
        await vi.advanceTimersByTimeAsync(501);
        throw refusal();
      });
      await expect(
        restoreBackupWithWorkspaceAuthority("backup.db"),
      ).rejects.toThrow(code);
      expect(settings.setProjectSetting).toHaveBeenCalledBefore(restoreMock);
      expect(settings.setProjectSetting).toHaveBeenCalledExactlyOnceWith(
        "project-a",
        "editor.tabState",
        expect.stringContaining('"activeTabId":"before"'),
      );
      tabs.openPinned("after");
      await vi.advanceTimersByTimeAsync(501);
      expect(settings.setProjectSetting).toHaveBeenCalledTimes(2);
      expect(settings.setProjectSetting).toHaveBeenLastCalledWith(
        "project-a",
        "editor.tabState",
        expect.stringContaining('"activeTabId":"after"'),
      );
    });

    it("配置を保存できなくても復元を止めず、失敗した配置を再送しない", async () => {
      vi.mocked(settings.setProjectSetting).mockRejectedValueOnce(
        new Error("DB error"),
      );
      tabs.openPinned("before");
      restoreMock.mockResolvedValueOnce(notAdmittedOutcome(ready));
      await expect(
        restoreBackupWithWorkspaceAuthority("backup.db"),
      ).rejects.toThrow("NEX_WORKSPACE_RESTORE_NOT_ADMITTED");
      expect(settings.setProjectSetting).toHaveBeenCalledBefore(restoreMock);
      await vi.advanceTimersByTimeAsync(501);
      expect(settings.setProjectSetting).toHaveBeenCalledTimes(1);
    });

    async function expectSingleTabSave(nodeId: string, project = "project-a") {
      const save = vi.mocked(settings.setProjectSetting);
      await vi.advanceTimersByTimeAsync(499);
      expect(save).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(save).toHaveBeenCalledExactlyOnceWith(
        project,
        "editor.tabState",
        expect.any(String),
      );
      expect(JSON.parse(save.mock.calls[0][2])).toMatchObject({
        activeTabId: nodeId,
        tabs: [{ nodeId }],
      });
    }

    describe.each([
      ["復元の不受理", "NEX_WORKSPACE_RESTORE_NOT_ADMITTED"],
      ["分類できないエラー", "restore handoff is uncertain"],
      ["別窓による中止", "PANEL_WINDOWS_STILL_OPEN"],
    ])("%sの後", (_, reason) => {
      async function interrupt(during?: () => void) {
        restoreMock.mockImplementationOnce(async () => {
          expect(getCurrentWorkspaceIdentity()).toBeNull();
          during?.();
          await vi.advanceTimersByTimeAsync(501);
          expect(settings.setProjectSetting).not.toHaveBeenCalled();
          if (reason === "NEX_WORKSPACE_RESTORE_NOT_ADMITTED")
            return notAdmittedOutcome(ready);
          throw new Error(reason);
        });
        await expect(
          restoreBackupWithWorkspaceAuthority("backup.db"),
        ).rejects.toThrow(reason);
      }

      it("同じ作業場の再公開だけでは書かず、次の変更から500ms後に今の配置を保存する", async () => {
        await interrupt();
        await vi.advanceTimersByTimeAsync(501);
        expect(settings.setProjectSetting).not.toHaveBeenCalled();

        tabs.openPinned("after");
        await expectSingleTabSave("after");
      });

      it("停止中に変えた配置は同じ束縛で再開してから最後の状態だけを保存する", async () => {
        await interrupt(() => {
          tabs.openPreview("first");
          tabs.openPreview("last");
        });
        await expectSingleTabSave("last");
      });

      it.each([
        ["別の作品", () => publishCurrentProjectId("project-b")],
        ["作品の再読込", projects.advanceProjectLoadGeneration],
        ["別の作業場", () => set({ activeWorkspacePath: "/workspace/b" })],
        ["作業場の開き直し", () => set({ workspaceOpenRevision: 4 })],
        [
          "別の束縛",
          () => set({ workspaceLifecycleBindingToken: "new-token" }),
        ],
      ] as const)("%sには旧画面の配置を書かない", async (_, change) => {
        await interrupt(() => {
          tabs.openPinned("during");
          change();
        });
        tabs.openPinned("stale");
        await vi.advanceTimersByTimeAsync(501);
        expect(settings.setProjectSetting).not.toHaveBeenCalled();
        expect(getCurrentWorkspaceIdentity()).toBeNull();
      });
    });

    it.each([
      "作品相違",
      "作品不明",
      "世代交替",
      "同じ世代の別DB",
      "復元前の読取失敗",
      "復元後の読取失敗",
    ])(
      "分類できないエラー：main の%sなら旧予約も後着 Ready 後の変更も書かない",
      async (scenario) => {
        if (scenario === "復元前の読取失敗") mainBinding = null;
        const error = new Error("restore handoff is uncertain");
        restoreMock.mockImplementationOnce(async () => {
          tabs.openPinned("during");
          if (scenario === "作品相違") mainProject = "project-b";
          if (scenario === "作品不明") mainProject = null;
          if (scenario === "世代交替")
            mainBinding = { ...binding, generation: 9 };
          if (scenario === "同じ世代の別DB")
            mainBinding = { ...binding, authorityInstanceId: "13" };
          if (scenario === "復元前の読取失敗") mainBinding = binding;
          if (scenario === "復元後の読取失敗") mainBinding = null;
          throw error;
        });
        await expect(
          restoreBackupWithWorkspaceAuthority("backup.db"),
        ).rejects.toBe(error);
        expect(getCurrentWorkspaceIdentity()).toBeNull();
        await vi.advanceTimersByTimeAsync(501);
        applyWorkspaceLifecycleProjectionForTest(get, set, {
          ...ready,
          status: "transition",
          activation: "none",
        });
        applyWorkspaceLifecycleProjectionForTest(get, set, {
          ...ready,
          revision: 5,
        });
        tabs.openPinned("stale");
        await vi.advanceTimersByTimeAsync(501);
        expect(settings.setProjectSetting).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["切替中の不受理", "NEX_WORKSPACE_RESTORE_NOT_ADMITTED"],
      ["Ready での不受理", "NEX_WORKSPACE_RESTORE_NOT_ADMITTED"],
      ["分類できないエラー", "restore handoff is uncertain"],
      ["別窓による中止", "PANEL_WINDOWS_STILL_OPEN"],
    ])(
      "%s：同じ束縛の Ready が届いてから停止中の変更を保存する",
      async (scenario, reason) => {
        const transition = {
          ...ready,
          status: "transition",
          activation: "none",
        } as const;
        const resumed = { ...ready, revision: 5 };
        restoreMock.mockImplementationOnce(async () => {
          tabs.openPinned("during");
          applyWorkspaceLifecycleProjectionForTest(get, set, transition);
          if (scenario === "切替中の不受理")
            return notAdmittedOutcome(transition);
          if (scenario === "Ready での不受理")
            return notAdmittedOutcome(resumed);
          throw new Error(reason);
        });
        await expect(
          restoreBackupWithWorkspaceAuthority("backup.db"),
        ).rejects.toThrow(reason);
        expect(getCurrentWorkspaceIdentity()).toBeNull();
        await vi.advanceTimersByTimeAsync(501);
        expect(settings.setProjectSetting).not.toHaveBeenCalled();
        applyWorkspaceLifecycleProjectionForTest(get, set, resumed);
        await expectSingleTabSave("during");
      },
    );

    async function refuseAfterNewerReady(
      snapshot: WorkspaceRestoreOutcome["lifecycle"] = ready,
      during?: () => void,
    ) {
      restoreMock.mockImplementationOnce(async () => {
        during?.();
        applyWorkspaceLifecycleProjectionForTest(get, set, {
          ...snapshot,
          revision: snapshot.revision + 1,
        });
        await vi.advanceTimersByTimeAsync(501);
        expect(settings.setProjectSetting).not.toHaveBeenCalled();
        return notAdmittedOutcome(snapshot);
      });
      await expect(
        restoreBackupWithWorkspaceAuthority("backup.db"),
      ).rejects.toThrow("NEX_WORKSPACE_RESTORE_NOT_ADMITTED");
    }

    it("同じ束縛の新しい Ready が不受理に先着しても停止中の配置を保存する", async () => {
      await refuseAfterNewerReady(ready, () => tabs.openPinned("during"));
      await expectSingleTabSave("during");
    });

    it("照合の読取中に作品が替わったら旧配置を書かず、再度の不受理後も新しい作品だけに保存する", async () => {
      const reading = deferred<void>();
      const response = deferred<typeof binding>();
      const error = new Error("restore handoff is uncertain");
      restoreMock.mockImplementationOnce(async () => {
        tabs.openPinned("during");
        captureBinding.mockImplementationOnce(() => {
          reading.resolve();
          return response.promise;
        });
        throw error;
      });
      const restoring = restoreBackupWithWorkspaceAuthority("backup.db");
      await reading.promise;
      expect(captureBinding).toHaveBeenCalledTimes(2);
      publishCurrentProjectId("project-b");
      response.resolve(binding);
      await expect(restoring).rejects.toBe(error);
      expect(getCurrentWorkspaceIdentity()).toBeNull();
      tabs.openPinned("stale");
      await vi.advanceTimersByTimeAsync(501);
      expect(settings.setProjectSetting).not.toHaveBeenCalled();

      await openWorkspaceB("project-b");
      applyWorkspaceLifecycleProjectionForTest(get, set, readyB);
      await refuseAfterNewerReady(readyB, () => tabs.openPinned("new"));
      await expectSingleTabSave("new", "project-b");
    });

    it("新しい Ready が先着した不受理では identity を再公開しても記録は再開しない", async () => {
      await refuseAfterNewerReady();
      expect(recorderMock.endWorkspaceSwitch).toHaveBeenCalledExactlyOnceWith({
        restoreBinding: false,
      });
      expect(getCurrentWorkspaceIdentity()).toEqual(identity);
      await vi.advanceTimersByTimeAsync(501);
      expect(settings.setProjectSetting).not.toHaveBeenCalled();
    });

    it("不受理の結果が別の束縛なら画面がまだ旧 Ready でも書かない", async () => {
      restoreMock.mockImplementationOnce(async () => {
        tabs.openPinned("during");
        return notAdmittedOutcome({ ...ready, bindingToken: "new-token" });
      });
      await expect(
        restoreBackupWithWorkspaceAuthority("backup.db"),
      ).rejects.toThrow("NEX_WORKSPACE_RESTORE_NOT_ADMITTED");
      tabs.openPinned("stale");
      await vi.advanceTimersByTimeAsync(501);
      expect(settings.setProjectSetting).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      "不受理後の Ready 待ち中の変更は同じ読込世代なら保存する（再読込=%s）",
      async (reloaded) => {
        restoreMock.mockImplementationOnce(async () => {
          applyWorkspaceLifecycleProjectionForTest(get, set, {
            ...ready,
            status: "transition",
            activation: "none",
          });
          return notAdmittedOutcome();
        });
        await expect(
          restoreBackupWithWorkspaceAuthority("backup.db"),
        ).rejects.toThrow("NEX_WORKSPACE_RESTORE_NOT_ADMITTED");
        tabs.openPreview("unpublished");
        if (reloaded) projects.advanceProjectLoadGeneration();
        await vi.advanceTimersByTimeAsync(501);
        expect(settings.setProjectSetting).not.toHaveBeenCalled();
        applyWorkspaceLifecycleProjectionForTest(get, set, {
          ...ready,
          revision: 5,
        });
        if (reloaded) {
          await vi.advanceTimersByTimeAsync(501);
          expect(settings.setProjectSetting).not.toHaveBeenCalled();
          return;
        }
        await expectSingleTabSave("unpublished");

        vi.mocked(settings.setProjectSetting).mockClear();
        tabs.openPreview("after");
        await expectSingleTabSave("after");
      },
    );

    async function openWorkspaceB(project: string) {
      mainProject = project;
      vi.spyOn(openTrace, "startRuntimeCompositionTrace").mockResolvedValue();
      vi.spyOn(hydration, "hydrateWorkspaceStores").mockResolvedValue();
      vi.spyOn(projectCommands, "hydrateWorkspaceProject").mockImplementation(
        async (projectId) => {
          tabs.resetForProject();
          await tabs.loadTabState(projectId);
        },
      );
      const opened = await get().openWorkspace("/workspace/b");
      expect(opened, get().error ?? project).toBe("opened");
      await vi.advanceTimersByTimeAsync(501);
      expect(settings.setProjectSetting).not.toHaveBeenCalled();
    }

    it.each(["束縛交替後の別窓による中止", "復元成功"])(
      "%s：旧予約を書かず、通常の Open で開いた新しい作品の配置だけを保存する",
      async (scenario) => {
        restoreMock.mockImplementationOnce(async () => {
          tabs.openPinned("during");
          if (scenario === "復元成功") return restoredOutcome();
          applyWorkspaceLifecycleProjectionForTest(get, set, {
            ...ready,
            bindingToken: "new-token",
          });
          throw new Error("PANEL_WINDOWS_STILL_OPEN");
        });
        const restoring = restoreBackupWithWorkspaceAuthority("backup.db");
        if (scenario === "復元成功") {
          await restoring;
          expect(isRendererTeardownStarted()).toBe(true);
          _resetQuiescenceLeasesForTests();
        } else {
          await expect(restoring).rejects.toThrow("PANEL_WINDOWS_STILL_OPEN");
        }
        tabs.openPinned("stale");
        await vi.advanceTimersByTimeAsync(501);
        expect(settings.setProjectSetting).not.toHaveBeenCalled();

        const project = scenario === "復元成功" ? "project-a" : "project-b";
        await openWorkspaceB(project);
        tabs.openPinned("new");
        await expectSingleTabSave("new", project);
      },
    );
  });

  it("drains an in-flight binding capture before replacing the Workspace and rejects captures during restore", async () => {
    const captureGate = deferred<string>();
    const authority = captureMutationAuthority("project-a", () => "project-a");
    const inFlightCapture = runAuthoritativeMutation(
      authority,
      () => captureGate.promise,
    );

    const restoreGate = deferred<WorkspaceRestoreOutcome>();
    restoreMock.mockImplementation(() => restoreGate.promise);
    const restoring = restoreBackupWithWorkspaceAuthority("backup.db");

    await Promise.resolve();
    expect(restoreMock).not.toHaveBeenCalled();

    captureGate.resolve("binding-a");
    await expect(inFlightCapture).resolves.toEqual({
      status: "current",
      value: "binding-a",
    });
    await vi.waitFor(() =>
      expect(restoreMock).toHaveBeenCalledWith("backup.db"),
    );
    expect(getCurrentWorkspaceIdentity()).toBeNull();

    const captureDuringRestore = vi.fn(async () => "binding-b");
    await expect(
      runAuthoritativeMutation(authority, captureDuringRestore),
    ).resolves.toEqual({ status: "stale" });
    expect(captureDuringRestore).not.toHaveBeenCalled();

    restoreGate.resolve(restoredOutcome());
    await restoring;
    expect(isRendererTeardownStarted()).toBe(true);
    expect(recorderMock.endWorkspaceSwitch).toHaveBeenCalledWith({
      restoreBinding: false,
    });
  });

  it("成功する差し替えの途中に、別の identity を保持しない", async () => {
    restoreMock.mockImplementationOnce(async () => {
      expect(getCurrentWorkspaceIdentity()).toBeNull();
      return restoredOutcome();
    });

    const quiescing = nextRestoreQuiescence();
    const restoring = restoreBackupWithWorkspaceAuthority("backup.db");
    await quiescing;
    setCurrentWorkspaceIdentity({ ...identity, openRevision: 4 });
    await restoring;
    expect(restoreMock).toHaveBeenCalledTimes(1);
  });

  it("restores the renderer identity only for an exact unchanged proof", async () => {
    restoreMock.mockResolvedValue(unchangedOutcome());

    await expect(
      restoreBackupWithWorkspaceAuthority("backup.db"),
    ).rejects.toThrow("NEX_WORKSPACE_RESTORE_UNCHANGED");

    expect(getCurrentWorkspaceIdentity()).toEqual({
      path: "/workspace/a",
      openRevision: 3,
    });
    expect(isRendererTeardownStarted()).toBe(false);
    expect(recorderMock.endWorkspaceSwitch).toHaveBeenCalledWith({
      restoreBinding: true,
    });
  });

  it("does not resume the old binding when Native rejects Restore before admission", async () => {
    restoreMock.mockResolvedValue(notAdmittedOutcome());

    await expect(
      restoreBackupWithWorkspaceAuthority("backup.db"),
    ).rejects.toThrow("NEX_WORKSPACE_RESTORE_NOT_ADMITTED");

    expect(getCurrentWorkspaceIdentity()).toBeNull();
    expect(isRendererTeardownStarted()).toBe(false);
    expect(recorderMock.endWorkspaceSwitch).toHaveBeenCalledWith({
      restoreBinding: false,
    });
  });

  it.each([
    "unchanged",
    "revision changed",
    "token changed",
    "changed before invoke",
    "status changed",
  ])("handles a panel-blocked Restore with lifecycle %s", async (lifecycle) => {
    const unchanged = ["unchanged", "revision changed"].includes(lifecycle);
    const error = new Error("PANEL_WINDOWS_STILL_OPEN: panel close blocked");
    restoreMock.mockImplementationOnce(async () => {
      if (lifecycle === "revision changed") {
        useWorkspaceStore.setState({ workspaceLifecycleRevision: 4 });
      } else if (lifecycle === "token changed") {
        useWorkspaceStore.setState({
          workspaceLifecycleBindingToken: "new-token",
        });
      } else if (lifecycle === "status changed") {
        useWorkspaceStore.setState({
          workspaceLifecycleStatus: "recovery-required",
        });
      }
      throw error;
    });

    const restoring = restoreBackupWithWorkspaceAuthority("backup.db");
    if (lifecycle === "changed before invoke") {
      expect(restoreMock).not.toHaveBeenCalled();
      useWorkspaceStore.setState({
        workspaceLifecycleBindingToken: "new-token",
      });
    }
    await expect(restoring).rejects.toBe(error);
    expect(getCurrentWorkspaceIdentity()).toEqual(
      unchanged ? { path: "/workspace/a", openRevision: 3 } : null,
    );
    expect(recorderMock.endWorkspaceSwitch).toHaveBeenCalledExactlyOnceWith({
      restoreBinding: unchanged,
    });
    expect(isQuiescenceLeaseActive()).toBe(false);
    expect(isRendererTeardownStarted()).toBe(false);
  });

  it("別窓による中止を待つ間の同じ束縛の Ready は従来の編集画面を保つ", async () => {
    const error = new Error("PANEL_WINDOWS_STILL_OPEN: panel close blocked");
    restoreMock.mockImplementationOnce(async () => {
      applyWorkspaceLifecycleProjectionForTest(get, set, ready);
      throw error;
    });
    await expect(restoreBackupWithWorkspaceAuthority("backup.db")).rejects.toBe(
      error,
    );
    expect(get()).toMatchObject({ view: "editor", workspaceHydrated: true });
    expect(getCurrentWorkspaceIdentity()).toEqual(identity);
    expect(recorderMock.endWorkspaceSwitch).toHaveBeenCalledExactlyOnceWith({
      restoreBinding: true,
    });
  });

  describe.each(["拒否前", "拒否後"])("Ready が%s", (order) => {
    it.each([
      "一致",
      "読込未完了",
      "照合値なし",
      "照合値相違",
      "読込世代交替",
      "作品交替",
      "静止中に作品が往復",
      "通知で旧 identity が再公開",
    ])("保存未決：%s", async (scenario) => {
      const valid = scenario === "一致";
      const write = captureWorkspaceWriteScope("project-a");
      if (scenario === "読込未完了") set({ workspaceHydrated: false });
      const error =
        scenario === "照合値なし"
          ? refusal(null)
          : scenario === "照合値相違"
            ? refusal("private-proof")
            : refusal();
      const transition = scenario === "通知で旧 identity が再公開";
      const deliver = () =>
        applyWorkspaceLifecycleProjectionForTest(get, set, {
          ...ready,
          revision: 5,
        });
      restoreMock.mockImplementationOnce(async () => {
        expect(isQuiescenceLeaseActive("workspace-restore")).toBe(true);
        expect(getCurrentImeWorkspaceIdentity()).toBeNull();
        if (scenario === "読込世代交替")
          projects.advanceProjectLoadGeneration();
        if (scenario === "作品交替") publishCurrentProjectId("project-b");
        if (transition) {
          applyWorkspaceLifecycleProjectionForTest(get, set, {
            ...ready,
            status: "transition",
            activation: "none",
          });
        }
        if (order === "拒否前") deliver();
        throw error;
      });
      const result = restoreBackupWithWorkspaceAuthority("backup.db");
      if (scenario === "静止中に作品が往復") {
        publishCurrentProjectId("project-b");
        publishCurrentProjectId("project-a");
      }
      await expect(result).rejects.toBe(error);
      expect(get().view).toBe(valid ? "editor" : "launcher");
      expect(write.isCurrent()).toBe(valid);
      if (order === "拒否後") deliver();
      expect(restoreMock).toHaveBeenCalledTimes(1);
      expect(recorderMock.endWorkspaceSwitch).toHaveBeenCalledExactlyOnceWith({
        restoreBinding: valid,
      });
      expect(getCurrentWorkspaceIdentity()).toEqual(valid ? identity : null);
      expect(getCurrentImeWorkspaceIdentity()).toEqual(valid ? identity : null);
      expect(write.isCurrent()).toBe(valid);
      expect(get()).toMatchObject({
        view: valid ? "editor" : "launcher",
        activeWorkspacePath: valid ? identity.path : null,
        activeWorkspaceId: valid ? "workspace-a" : null,
        activeWorkspaceName: valid ? "Workspace A" : null,
        workspaceHydrated: valid,
        workspaceSwitchInProgress: false,
        error: null,
      });
      expect(isQuiescenceLeaseActive()).toBe(false);
      expect(isRendererTeardownStarted()).toBe(false);
    });
  });

  it("照合できないときは前回の Open の後着 Ready でも再開しない", async () => {
    noteExplicitWorkspaceHydration({
      workspacePath: identity.path,
      workspaceId: "workspace-a",
      workspaceName: "Workspace A",
      openRevision: identity.openRevision,
      lifecycleRevision: 4,
      lifecycleBindingToken: ready.bindingToken,
    });
    restoreMock.mockRejectedValueOnce(refusal(null));
    await expect(
      restoreBackupWithWorkspaceAuthority("backup.db"),
    ).rejects.toThrow(code);
    applyWorkspaceLifecycleProjectionForTest(get, set, ready);
    expect(get()).toMatchObject({ view: "launcher", workspaceHydrated: false });
    expect(getCurrentImeWorkspaceIdentity()).toBeNull();
    expect(
      recorderMock.resumeWorkspaceBindingAfterExplicitOpen,
    ).not.toHaveBeenCalled();
  });

  it.each([
    "回復画面",
    "新しい identity",
    "静止中の identity 交替",
    "受信後の交替",
  ])("照合不成立：%s で旧 identity を反映しない", async (scenario) => {
    const newer = { ...identity, openRevision: 4 };
    const error = refusal();
    const entered = deferred<void>();
    restoreMock.mockImplementationOnce(async () => {
      entered.resolve();
      if (scenario === "回復画面") {
        applyWorkspaceLifecycleProjectionForTest(get, set, {
          ...ready,
          status: "recovery-required",
          activation: "requires-open",
        });
      } else if (scenario === "受信後の交替") {
        queueMicrotask(() =>
          queueMicrotask(() => set({ workspaceOpenRevision: 4 })),
        );
      }
      throw error;
    });
    const quiescing = nextRestoreQuiescence();
    const restoring = restoreBackupWithWorkspaceAuthority("backup.db");
    if (scenario === "静止中の identity 交替") {
      await quiescing;
      setCurrentWorkspaceIdentity(newer);
    }
    if (scenario === "新しい identity") {
      await entered.promise;
      setCurrentWorkspaceIdentity(newer);
    }
    await expect(restoring).rejects.toBe(error);
    expect(getCurrentImeWorkspaceIdentity()).toEqual(
      scenario === "新しい identity" ? newer : null,
    );
    expect(get()).toMatchObject({
      view: scenario === "回復画面" ? "recovery" : "launcher",
      recoveryShell:
        scenario === "回復画面" ? { workspacePath: identity.path } : null,
      workspaceHydrated: false,
      workspaceSwitchInProgress: false,
    });
    expect(recorderMock.endWorkspaceSwitch).toHaveBeenCalledExactlyOnceWith({
      restoreBinding: false,
    });
  });

  it.each(["成功", "保存未決", "例外", "lease 競合"])(
    "%sでも当回の購読と lease だけを解く",
    async (scenario) => {
      const subscribe = projects.subscribeCurrentProjectChange;
      const stopped = vi.fn();
      vi.spyOn(projects, "subscribeCurrentProjectChange").mockImplementation(
        (listener) => {
          const stop = subscribe(listener);
          return () => {
            stopped();
            return stop();
          };
        },
      );
      const other =
        scenario === "lease 競合"
          ? acquireQuiescenceLease("project-load")
          : null;
      if (scenario === "保存未決") restoreMock.mockRejectedValueOnce(refusal());
      if (scenario === "例外")
        restoreMock.mockRejectedValueOnce(new Error(code));
      try {
        const result = restoreBackupWithWorkspaceAuthority("backup.db");
        if (scenario === "成功") await result;
        else await expect(result).rejects.toThrow();
        expect(stopped).toHaveBeenCalledTimes(1);
        expect(isQuiescenceLeaseActive()).toBe(!!other);
        expect(get().workspaceSwitchInProgress).toBe(false);
        expect(isRendererTeardownStarted()).toBe(scenario === "成功");
        if (other) expect(restoreMock).not.toHaveBeenCalled();
        if (scenario === "例外") {
          expect(getCurrentWorkspaceIdentity()).toBeNull();
          expect(recorderMock.endWorkspaceSwitch).toHaveBeenCalledWith({
            restoreBinding: false,
          });
        }
      } finally {
        other?.release();
      }
    },
  );

  it("fails closed when unchanged proof has a stale binding token", async () => {
    restoreMock.mockResolvedValue(unchangedOutcome("stale-token"));

    await expect(
      restoreBackupWithWorkspaceAuthority("backup.db"),
    ).rejects.toThrow("RESTORE_FORENSIC_RECOVERY_REQUIRED");

    expect(getCurrentWorkspaceIdentity()).toBeNull();
    expect(recorderMock.endWorkspaceSwitch).toHaveBeenCalledWith({
      restoreBinding: false,
    });
  });

  it("fails closed for an unclassified Native restore error", async () => {
    restoreMock.mockRejectedValue(new Error("restore handoff is uncertain"));

    await expect(
      restoreBackupWithWorkspaceAuthority("backup.db"),
    ).rejects.toThrow("restore handoff is uncertain");

    expect(getCurrentWorkspaceIdentity()).toBeNull();
    expect(recorderMock.endWorkspaceSwitch).toHaveBeenCalledWith({
      restoreBinding: false,
    });
  });

  it("keeps renderer teardown sealed when marker finalization fails after Native publication", async () => {
    restoreMock.mockRejectedValue(
      new Error("RESTORE_SESSION_MARKER_FINALIZE_FAILED: marker rename failed"),
    );

    await expect(
      restoreBackupWithWorkspaceAuthority("backup.db"),
    ).rejects.toThrow("RESTORE_SESSION_MARKER_FINALIZE_FAILED");

    expect(getCurrentWorkspaceIdentity()).toBeNull();
    expect(isRendererTeardownStarted()).toBe(true);
    expect(recorderMock.endWorkspaceSwitch).toHaveBeenCalledWith({
      restoreBinding: false,
    });
  });

  it("keeps renderer teardown sealed when Native requires forensic recovery", async () => {
    restoreMock.mockRejectedValue(
      new Error(
        "RESTORE_FORENSIC_RECOVERY_REQUIRED: live authority is unpublished",
      ),
    );

    await expect(
      restoreBackupWithWorkspaceAuthority("backup.db"),
    ).rejects.toThrow("RESTORE_FORENSIC_RECOVERY_REQUIRED");

    expect(getCurrentWorkspaceIdentity()).toBeNull();
    expect(isRendererTeardownStarted()).toBe(true);
    expect(recorderMock.endWorkspaceSwitch).toHaveBeenCalledWith({
      restoreBinding: false,
    });
  });

  it("fails closed before lease acquisition when renderer Workspace identity is unpublished", async () => {
    setCurrentWorkspaceIdentity(null);

    await expect(
      restoreBackupWithWorkspaceAuthority("backup.db"),
    ).rejects.toThrow("NEX_WORKSPACE_RESTORE_AUTHORITY_UNAVAILABLE");
    expect(restoreMock).not.toHaveBeenCalled();
    expect(isRendererTeardownStarted()).toBe(false);
  });

  it("keeps Native's in-use reason on the error of a refused Restore", async () => {
    restoreMock.mockResolvedValue({
      status: "activated",
      operationOutcome: "failed",
      contentEffect: "retained",
      lifecycle: {
        schemaVersion: 1,
        revision: 4,
        status: "ready",
        bindingToken: "reopened-token",
        activation: "ready",
      },
      activation: "ready",
      reasonCode: "restore-database-in-use",
    });

    const error = await restoreBackupWithWorkspaceAuthority(
      "grimodex-A.db",
    ).catch((reason: unknown) => reason);

    expect(isRestoreRefusedInUse(error)).toBe(true);
    expect(isTerminalRestoreError(error)).toBe(true);
  });
});
