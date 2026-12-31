// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IpcInvokeError } from "@/lib/tauri";
import * as projects from "@/application/project/currentProjectAuthority";
import { useTabStore } from "@/features/editor/tabStore";
import { getCurrentImeWorkspaceIdentity } from "@/features/ime/workspaceScope";
import { cancelWorkspaceScopedSchedules } from "@/application/workspace/workspaceScheduleQuiescence";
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

function notAdmittedOutcome(): WorkspaceRestoreOutcome {
  return {
    status: "not-admitted",
    operationOutcome: "unknown",
    contentEffect: "none",
    lifecycle: {
      schemaVersion: 1,
      revision: 3,
      status: "transition",
      bindingToken: "ready-token",
      activation: "none",
    },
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

const { getState: get, setState: set } = useWorkspaceStore;
const code = "WORKSPACE_SAVE_UNSETTLED_PRE_NATIVE";
const identity = { path: "/workspace/a", openRevision: 3 };
const ready = {
  schemaVersion: 1,
  revision: 4,
  status: "ready",
  bindingToken: "ready-token",
  activation: "ready",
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
  afterEach(() => vi.restoreAllMocks());

  beforeEach(() => {
    vi.clearAllMocks();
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

    async function expectSingleTabSave(nodeId: string) {
      const save = vi.mocked(settings.setProjectSetting);
      await vi.advanceTimersByTimeAsync(499);
      expect(save).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(save).toHaveBeenCalledExactlyOnceWith(
        "project-a",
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
      ["束縛交替後の別窓による中止", "PANEL_WINDOWS_STILL_OPEN"],
    ])("%sの後", (_, reason) => {
      async function interrupt(during: () => void) {
        restoreMock.mockImplementationOnce(async () => {
          if (reason === "PANEL_WINDOWS_STILL_OPEN") {
            set({ workspaceLifecycleBindingToken: "new-token" });
          }
          during();
          if (reason === "NEX_WORKSPACE_RESTORE_NOT_ADMITTED")
            return notAdmittedOutcome();
          throw new Error(reason);
        });
        await expect(
          restoreBackupWithWorkspaceAuthority("backup.db"),
        ).rejects.toThrow(reason);
      }

      it("同じ作業場の再公開だけでは書かず、次の変更から500ms後に今の配置を保存する", async () => {
        await interrupt(() => setCurrentWorkspaceIdentity(identity));
        await vi.advanceTimersByTimeAsync(501);
        expect(settings.setProjectSetting).not.toHaveBeenCalled();

        tabs.openPinned("after");
        await expectSingleTabSave("after");
      });

      it("停止中に変えた配置は同じ束縛で再開してから最後の状態だけを保存する", async () => {
        await interrupt(() => {
          tabs.openPreview("first");
          tabs.openPreview("last");
          setCurrentWorkspaceIdentity(identity);
        });
        await expectSingleTabSave("last");
      });

      it.each([
        ["別の作品", "project-b", identity],
        ["別の作業場", "project-a", { ...identity, path: "/workspace/b" }],
        ["作業場の開き直し", "project-a", { ...identity, openRevision: 4 }],
      ] as const)(
        "%sには旧画面の配置を書かない",
        async (_, project, workspace) => {
          await interrupt(() => {
            tabs.openPinned("during");
            publishCurrentProjectId(project);
            setCurrentWorkspaceIdentity(workspace);
          });
          tabs.openPinned("stale");
          await vi.advanceTimersByTimeAsync(501);
          expect(settings.setProjectSetting).not.toHaveBeenCalled();
        },
      );
    });

    it("不受理の後に同じ作業場の Ready が届いた場合も、次の変更から保存する", async () => {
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
      await vi.advanceTimersByTimeAsync(501);
      applyWorkspaceLifecycleProjectionForTest(get, set, {
        ...ready,
        revision: 5,
      });
      await vi.advanceTimersByTimeAsync(501);
      expect(settings.setProjectSetting).not.toHaveBeenCalled();

      tabs.openPreview("after");
      await expectSingleTabSave("after");
    });

    it("復元成功後は旧画面から書かず、再読込みした作品の配置だけを保存する", async () => {
      await restoreBackupWithWorkspaceAuthority("backup.db");
      expect(isRendererTeardownStarted()).toBe(true);
      setCurrentWorkspaceIdentity(identity);
      tabs.openPinned("stale");
      await vi.advanceTimersByTimeAsync(501);
      expect(settings.setProjectSetting).not.toHaveBeenCalled();

      _resetQuiescenceLeasesForTests();
      setCurrentWorkspaceIdentity({ ...identity, openRevision: 4 });
      publishCurrentProjectId("project-b");
      await loadTabs("project-b");
      tabs.openPinned("restored");
      await vi.advanceTimersByTimeAsync(501);
      expect(settings.setProjectSetting).toHaveBeenCalledExactlyOnceWith(
        "project-b",
        "editor.tabState",
        expect.stringContaining('"activeTabId":"restored"'),
      );
    });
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
    vi.mocked(cancelWorkspaceScopedSchedules).mockImplementationOnce(() =>
      setCurrentWorkspaceIdentity({ ...identity, openRevision: 4 }),
    );
    restoreMock.mockImplementationOnce(async () => {
      expect(getCurrentWorkspaceIdentity()).toBeNull();
      return restoredOutcome();
    });

    await restoreBackupWithWorkspaceAuthority("backup.db");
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
    restoreMock.mockImplementationOnce(async () => {
      if (scenario === "回復画面") {
        applyWorkspaceLifecycleProjectionForTest(get, set, {
          ...ready,
          status: "recovery-required",
          activation: "requires-open",
        });
      } else if (scenario === "新しい identity") {
        setCurrentWorkspaceIdentity(newer);
      } else if (scenario === "受信後の交替") {
        queueMicrotask(() =>
          queueMicrotask(() => set({ workspaceOpenRevision: 4 })),
        );
      }
      throw error;
    });
    if (scenario === "静止中の identity 交替") {
      vi.mocked(cancelWorkspaceScopedSchedules).mockImplementationOnce(() =>
        setCurrentWorkspaceIdentity(newer),
      );
    }
    await expect(restoreBackupWithWorkspaceAuthority("backup.db")).rejects.toBe(
      error,
    );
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
