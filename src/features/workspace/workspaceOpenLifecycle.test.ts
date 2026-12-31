// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import "@/application/composition/runtimeStoreComposition";
import * as lifecycleTrace from "@/application/lifecycle/lifecycleTrace";
import { isQuiescenceLeaseActive } from "@/application/lifecycle/quiescenceLease";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { invalidateWorkspaceProjectLoads } from "@/application/project/workspaceProjectCommands";
import { createEditorInstanceId } from "@/features/editor/document/documentKey";
import { useTabStore } from "@/features/editor/tabStore";
import * as settings from "@/features/settings/api";
import { captureWorkspaceWriteScope } from "@/features/concurrency/mutationAuthority";
import {
  clearRetainedEditorRecoveryDraft,
  collectEditorRecoveryDrafts,
  retainEditorRecoveryDraft,
} from "@/features/editor/editorSaveRegistry";
import {
  getCurrentImeWorkspaceIdentity,
  setCurrentImeWorkspaceIdentity,
} from "@/features/ime/workspaceScope";
import * as recorder from "@/features/timelapse/recorder";
import * as scheduler from "@/features/ime/scheduler";
import { IpcInvokeError, invoke } from "@/lib/tauri";
import { changeUiLanguage } from "@/lib/i18n";
import { useWorkspaceStore } from "./store";
import * as traceIntegration from "./workspaceOpenTraceIntegration";
import {
  applyWorkspaceLifecycleProjectionForTest,
  noteExplicitWorkspaceHydration,
  resetWorkspaceLifecycleProjectionForTest,
} from "./workspaceLifecycleProjection";
import ja from "@/locales/ja.json";
import en from "@/locales/en.json";

vi.mock(import("@/lib/tauri"), async (original) => ({
  ...(await original()),
  invoke: vi.fn(),
}));

const code = "WORKSPACE_SAVE_UNSETTLED_PRE_NATIVE";
const identity = { path: "/old", openRevision: 2 };
const { getState: get, setState: set } = useWorkspaceStore;
const message =
  "前の保存の完了を確認できなかったため、切り替えませんでした。少し待ってから、もう一度お試しください。";

it("保存未決の案内は日英で同じキーを使う", () => {
  expect(ja.workspace.switchBlockedBySave).toBe(message);
  expect(en.workspace.switchBlockedBySave).toBe(
    "The workspace wasn't switched because we couldn't confirm that the previous save had finished. Wait a moment, then try again.",
  );
});

function refusal(bindingToken = "old") {
  return new IpcInvokeError("open_workspace", {
    code,
    message: code,
    outcome: "failed",
    retryable: false,
    details: bindingToken ? { bindingToken } : undefined,
  });
}

async function open(resume = false, outcome = "failed") {
  await expect(get().openWorkspace("/next")).resolves.toBe(outcome);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("open_workspace", {
    path: "/next",
  });
  expect(recorder.endWorkspaceSwitch).toHaveBeenCalledExactlyOnceWith({
    restoreBinding: resume,
  });
  expect(isQuiescenceLeaseActive()).toBe(false);
  expect(get().workspaceSwitchInProgress).toBe(false);
  expect(scheduler.setImeExportRefreshPaused).toHaveBeenLastCalledWith(false);
}

describe("open_workspace: 実保存未決", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetWorkspaceLifecycleProjectionForTest();
    publishCurrentProjectId("project");
    setCurrentImeWorkspaceIdentity(identity);
    set({
      view: "editor",
      activeWorkspacePath: identity.path,
      activeWorkspaceId: "workspace",
      workspaceOpenRevision: identity.openRevision,
      workspaceHydrated: true,
      workspaceSwitchInProgress: false,
      workspaceLifecycleRevision: 7,
      workspaceLifecycleStatus: "ready",
      workspaceLifecycleActivation: "ready",
      workspaceLifecycleBindingToken: "old",
      error: null,
      recoveryShell: null,
    });
    vi.spyOn(toast, "error").mockReturnValue("notice");
    vi.spyOn(recorder, "endWorkspaceSwitch");
    vi.spyOn(scheduler, "setImeExportRefreshPaused");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setCurrentImeWorkspaceIdentity(null);
    publishCurrentProjectId(null);
  });

  it.each([true, false])(
    "DBを開く前に旧タブを保存し、拒否時は元の束縛が有効な場合だけ購読を戻す（有効=%s）",
    async (sameBinding) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const save = vi.spyOn(settings, "setProjectSetting").mockResolvedValue();
      useTabStore.setState({
        tabStateHydrated: true,
        tabStateProjectId: "project",
      });
      const tabs = useTabStore.getState();
      tabs.initAutoSave("project");
      try {
        tabs.openPinned("old");
        tabs.openPinned("last");
        let subscribedAtOpen = true;
        vi.mocked(invoke).mockImplementationOnce(async () => {
          subscribedAtOpen = !!useTabStore.getState().disposeAutoSave;
          throw refusal(sameBinding ? "old" : "other");
        });
        await open(sameBinding);
        expect(subscribedAtOpen).toBe(false);
        expect(save).toHaveBeenCalledBefore(vi.mocked(invoke));
        expect(save).toHaveBeenCalledExactlyOnceWith(
          "project",
          "editor.tabState",
          expect.stringContaining('"activeTabId":"last"'),
        );
        tabs.openPinned("after");
        await vi.advanceTimersByTimeAsync(501);
        expect(save).toHaveBeenCalledTimes(sameBinding ? 2 : 1);
        if (sameBinding) {
          expect(JSON.parse(save.mock.calls[1][2]).activeTabId).toBe("after");
        }
      } finally {
        tabs.resetForProject();
        vi.useRealTimers();
      }
    },
  );

  it("一致時だけ編集画面・読込・IME・記録を戻して案内する", async () => {
    vi.mocked(invoke).mockImplementationOnce(async () => {
      expect(getCurrentImeWorkspaceIdentity()).toBeNull();
      expect(isQuiescenceLeaseActive()).toBe(true);
      set({ workspaceLifecycleRevision: 8 });
      throw refusal();
    });
    await open(true);
    expect(getCurrentImeWorkspaceIdentity()).toEqual(identity);
    expect(get()).toMatchObject({
      view: "editor",
      workspaceHydrated: true,
      activeWorkspacePath: identity.path,
      activeWorkspaceId: "workspace",
      workspaceOpenRevision: 2,
      error: null,
    });
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(message);
  });

  it("gate の入口と出口は固定名の mark を、入口・出口の順に 1 回ずつ打つ（opt-in の時）", async () => {
    performance.clearMarks();
    vi.mocked(invoke).mockImplementationOnce(async () => {
      throw refusal();
    });
    Object.assign(globalThis, {
      [lifecycleTrace.LIFECYCLE_TRACE_OPT_IN_KEY]: true,
    });
    try {
      await get().openWorkspace("/next");
      expect(
        performance
          .getEntriesByType("mark")
          .map((entry) => entry.name)
          .filter((name) => name.startsWith("grimodex.workspaceOpen.gate.")),
      ).toEqual([
        "grimodex.workspaceOpen.gate.enter",
        "grimodex.workspaceOpen.gate.exit",
      ]);
    } finally {
      Reflect.deleteProperty(
        globalThis,
        lifecycleTrace.LIFECYCLE_TRACE_OPT_IN_KEY,
      );
    }
  });

  it("opt-in が無い時は、gate の mark を打たない", async () => {
    performance.clearMarks();
    vi.mocked(invoke).mockImplementationOnce(async () => {
      throw refusal();
    });
    await get().openWorkspace("/next");
    expect(
      performance
        .getEntriesByType("mark")
        .map((entry) => entry.name)
        .filter((name) => name.startsWith("grimodex.workspaceOpen.gate.")),
    ).toEqual([]);
  });

  it.each([
    ["ja", "tutorial"],
    ["en", "tutorial"],
    ["ja", "direct"],
    ["en", "direct"],
    ["ja", "startup"],
    ["en", "startup"],
  ])(
    "案内の保持（チュートリアルからの切替の拒否）",
    async (language, route) => {
      const path = "/next";
      const settings = {
        recentWorkspaces: [{ path, lastOpened: "2026-03-30T12:00:00Z" }],
        lastActiveWorkspace: path,
        theme: "system",
        uiLanguage: language,
        uiScale: 100,
        showLauncherOnStartup: false,
        trustedWorkspaces: [path],
      };
      const expected = (language === "ja" ? ja : en).workspace
        .switchBlockedBySave;
      const previous = get();
      await changeUiLanguage(language);
      try {
        if (route === "startup") {
          set(useWorkspaceStore.getInitialState());
          publishCurrentProjectId(null);
          setCurrentImeWorkspaceIdentity(null);
          vi.mocked(invoke)
            .mockResolvedValueOnce(settings)
            .mockResolvedValueOnce(true);
        } else if (route === "tutorial") {
          set({ globalSettings: settings, showSampleTour: true });
          vi.mocked(invoke).mockResolvedValueOnce({
            path,
            projectId: "sample",
          });
        }
        vi.mocked(invoke).mockRejectedValueOnce(refusal(""));
        if (route === "tutorial") await get().seedAndOpenSample(language, "{}");
        else if (route === "startup") await get().initialize();
        else await get().openWorkspace(path);
        expect(invoke).toHaveBeenCalledWith("open_workspace", { path });
        expect(get().view).toBe("launcher");
        expect(get().error).toBe(expected);
        expect(toast.error).toHaveBeenCalledExactlyOnceWith(expected);
      } finally {
        set(previous);
        await changeUiLanguage("ja");
      }
    },
  );

  it.each(["ja", "en"])(
    "案内の保持（チュートリアルからの切替の拒否）",
    async (language) => {
      const previous = get();
      await changeUiLanguage(language);
      try {
        set({ showSampleTour: true });
        vi.mocked(invoke)
          .mockResolvedValueOnce({ path: "/sample", projectId: "sample" })
          .mockRejectedValueOnce(refusal());
        await get().seedAndOpenSample(language, "{}");
        expect(get()).toMatchObject({
          view: "editor",
          showSampleTour: true,
          workspaceHydrated: true,
          error: null,
        });
        expect(toast.error).toHaveBeenCalledExactlyOnceWith(
          (language === "ja" ? ja : en).workspace.switchBlockedBySave,
        );
      } finally {
        set(previous);
        await changeUiLanguage("ja");
      }
    },
  );

  const projectChanges = [
    "受信時だけ別作品",
    "照合点の間に作品 A→B→A",
    "同じ作品の読込世代だけ交替",
  ];
  const scenarios = [
    "照合値なし",
    "不一致",
    "空の旧束縛",
    "未読込",
    "identity 相違",
    "activation 相違",
    "作品不明",
    "静止中に交替",
    ...projectChanges,
    "復帰直前に token だけ交替",
    "作業場 ID 交替",
    "path 交替",
    "openRevision 交替",
    "作品交替",
    "文書交替",
    "切替印消失",
    "静止中に identity 消失",
  ];
  it.each([
    ...scenarios.map((name) => ({ name, scenario: name, error: "new" })),
    ...projectChanges.map((scenario) => ({
      scenario,
      error: null,
      name: `${scenario}（別エラーなし）`,
    })),
  ])("$name: 元の束縛を再開しない", async ({ scenario, error }) => {
    if (scenario === "空の旧束縛") set({ workspaceLifecycleBindingToken: "" });
    if (scenario === "未読込") set({ workspaceHydrated: false });
    if (scenario === "identity 相違")
      setCurrentImeWorkspaceIdentity({ ...identity, openRevision: 1 });
    if (scenario === "activation 相違")
      set({ workspaceLifecycleActivation: "none" });
    if (scenario === "作品不明") publishCurrentProjectId(null);
    vi.mocked(invoke).mockImplementationOnce(async () => {
      if (scenario === "静止中に交替")
        set({ workspaceLifecycleBindingToken: "old" });
      if (error) set({ error });
      if (scenario === "受信時だけ別作品") {
        publishCurrentProjectId("different");
        queueMicrotask(() =>
          queueMicrotask(() => publishCurrentProjectId("project")),
        );
      }
      if (scenario === "照合点の間に作品 A→B→A") {
        publishCurrentProjectId("different");
        publishCurrentProjectId("project");
      }
      if (scenario === "同じ作品の読込世代だけ交替")
        invalidateWorkspaceProjectLoads();
      if (scenario === "復帰直前に token だけ交替") {
        queueMicrotask(() =>
          queueMicrotask(() =>
            set({ workspaceLifecycleBindingToken: "other" }),
          ),
        );
      }
      if (scenario === "作業場 ID 交替") set({ activeWorkspaceId: "another" });
      if (scenario === "path 交替") set({ activeWorkspacePath: "/another" });
      if (scenario === "openRevision 交替") set({ workspaceOpenRevision: 3 });
      if (scenario === "作品交替") publishCurrentProjectId("another");
      if (scenario === "切替印消失") set({ workspaceSwitchInProgress: false });
      if (scenario === "文書交替")
        vi.stubGlobal("document", document.implementation.createHTMLDocument());
      if (scenario === "照合値なし") throw refusal("");
      if (scenario === "不一致") throw refusal("other");
      throw refusal();
    });
    const result = open();
    if (scenario === "静止中に交替")
      set({ workspaceLifecycleBindingToken: "different" });
    if (scenario === "静止中に identity 消失")
      setCurrentImeWorkspaceIdentity(null);
    await result;
    expect(getCurrentImeWorkspaceIdentity()).toBeNull();
    expect(get().workspaceHydrated).toBe(false);
    if (scenario === "照合値なし" || scenario === "不一致") {
      // 待機中の別エラーを押し出さず、理由の文がない launcher では通知もしない。
      expect.soft(toast.error).not.toHaveBeenCalledWith(message);
      expect(get()).toMatchObject({
        view: "launcher",
        activeWorkspacePath: null,
        activeWorkspaceId: null,
        activeWorkspaceName: null,
        error: "new",
      });
    }
    if (
      scenario === "復帰直前に token だけ交替" ||
      scenario === "作品交替" ||
      projectChanges.includes(scenario)
    ) {
      expect.soft(get().view).toBe("launcher");
      expect.soft(get().error).toBe(error);
      expect(toast.error).not.toHaveBeenCalled();
    }
    if (
      scenario === "path 交替" ||
      scenario === "openRevision 交替" ||
      scenario === "作業場 ID 交替" ||
      scenario === "文書交替"
    ) {
      expect.soft(get().view).toBe("launcher");
      expect(get().error).toBe("new");
      expect(toast.error).not.toHaveBeenCalled();
    }
    if (scenario === "静止中に交替") {
      expect.soft(get().error).toBe("new");
      expect(toast.error).not.toHaveBeenCalled();
    }
  });

  it("照合できず launcher に退いても保持済みの下書きを消さない", async () => {
    const instance = createEditorInstanceId("retained");
    const draft = { plainText: "draft", prosemirror: { type: "doc" } };
    retainEditorRecoveryDraft("scene", instance, draft);
    try {
      vi.mocked(invoke).mockRejectedValueOnce(refusal(""));
      await open();
      expect(collectEditorRecoveryDrafts()).toContainEqual(
        expect.objectContaining(draft),
      );
      expect(get().view).toBe("launcher");
    } finally {
      clearRetainedEditorRecoveryDraft("scene", instance);
    }
  });

  it.each([
    ["before", "not-admitted"],
    ["after", "not-admitted"],
    ["before", "save"],
  ])(
    "遅着した Ready の扱いを照合する（照合不能の拒否）",
    async (order, route) => {
      const ready = {
        schemaVersion: 1,
        revision: 7,
        status: "ready",
        activation: "ready",
        bindingToken: "old",
      };
      applyWorkspaceLifecycleProjectionForTest(get, set, ready);
      const write = captureWorkspaceWriteScope("project");
      const deliver = () => {
        applyWorkspaceLifecycleProjectionForTest(get, set, {
          ...ready,
          revision: 8,
          status: "transition",
          activation: "none",
        });
        applyWorkspaceLifecycleProjectionForTest(get, set, {
          ...ready,
          revision: 9,
        });
      };
      vi.mocked(invoke).mockImplementationOnce(async () => {
        if (order === "before") deliver();
        if (route === "save") throw refusal();
        return {
          status: "not-admitted",
          reasonCode: "busy",
          snapshot: { state: "transition", revision: 8 },
        };
      });
      await open(false, route === "save" ? "failed" : "blocked");
      if (order === "after") deliver();
      expect.soft(getCurrentImeWorkspaceIdentity()).toBeNull();
      expect.soft(write.isCurrent()).toBe(false);
      expect(get()).toMatchObject({
        view: "launcher",
        workspaceHydrated: false,
      });
    },
  );

  it("照合不能の拒否（not-admitted）は、別の作品の identity を外さない", async () => {
    vi.mocked(invoke).mockImplementationOnce(async () => {
      // 本番の通知では作れない別作品の identity を注入してから、照合不能の拒否を返す。
      setCurrentImeWorkspaceIdentity({ ...identity, path: "/another" });
      return {
        status: "not-admitted",
        reasonCode: "busy",
        snapshot: { state: "transition", revision: 8 },
      };
    });
    await open(false, "blocked");
    expect(getCurrentImeWorkspaceIdentity()).toEqual({
      ...identity,
      path: "/another",
    });
  });

  it("launcher に退いた後は前回の Open の Ready で旧 editor を再表示しない", async () => {
    noteExplicitWorkspaceHydration({
      workspacePath: identity.path,
      workspaceId: "workspace",
      workspaceName: "Old",
      openRevision: identity.openRevision,
      lifecycleRevision: 8,
      lifecycleBindingToken: "late",
    });
    get().showLauncher();
    vi.mocked(invoke).mockRejectedValueOnce(refusal("late"));
    await open();
    applyWorkspaceLifecycleProjectionForTest(get, set, {
      schemaVersion: 1,
      revision: 8,
      status: "ready",
      activation: "ready",
      bindingToken: "late",
    });
    expect(get()).toMatchObject({
      view: "launcher",
      workspaceHydrated: false,
      activeWorkspacePath: null,
      workspaceLifecycleRevision: 8,
      error: message,
    });
    expect(getCurrentImeWorkspaceIdentity()).toBeNull();
  });

  it("報告は門が開いている時だけ組み立て、組立てが投げても open の結果は変えない", async () => {
    const transitionSpy = vi.spyOn(
      traceIntegration,
      "createWorkspaceOpenTransition",
    );
    const describeSpy = vi.spyOn(lifecycleTrace, "describeSwitchError");
    const reportSpy = vi.spyOn(lifecycleTrace, "reportWorkspaceSwitchFailure");

    // The gate is closed: the failed open builds only the lease's own transition.
    vi.mocked(invoke).mockRejectedValueOnce(new Error("WORKSPACE_TEST: boom"));
    await expect(get().openWorkspace("/next")).resolves.toBe("failed");
    expect(transitionSpy).toHaveBeenCalledTimes(1);
    expect(describeSpy).not.toHaveBeenCalled();
    expect(reportSpy).not.toHaveBeenCalled();

    // The gate is open and building the report's argument throws: the result is unchanged.
    Object.assign(globalThis, {
      [lifecycleTrace.LIFECYCLE_TRACE_OPT_IN_KEY]: true,
    });
    describeSpy.mockImplementationOnce(() => {
      throw new Error("WORKSPACE_TEST: observation");
    });
    vi.mocked(invoke).mockRejectedValueOnce(new Error("WORKSPACE_TEST: boom"));
    try {
      await expect(get().openWorkspace("/next")).resolves.toBe("failed");
      expect(describeSpy).toHaveBeenCalledTimes(1);
      expect(reportSpy).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(
        globalThis,
        lifecycleTrace.LIFECYCLE_TRACE_OPT_IN_KEY,
      );
    }
  });

  it("拒否（生成中の応答の中断を断った時）は、open が始まる前に終わり、switch-failed を報告しない", async () => {
    const chatStopConfirm =
      await import("@/application/lifecycle/chatStopConfirm");
    const reportSpy = vi.spyOn(lifecycleTrace, "reportWorkspaceSwitchFailure");
    vi.spyOn(chatStopConfirm, "confirmStopActiveTurn").mockReturnValueOnce(
      Promise.resolve(false),
    );
    Object.assign(globalThis, {
      [lifecycleTrace.LIFECYCLE_TRACE_OPT_IN_KEY]: true,
    });
    try {
      await expect(get().openWorkspace("/next")).resolves.toBe("blocked");
      // The refusal happens before anything starts: no native call, no report.
      expect(vi.mocked(invoke)).not.toHaveBeenCalled();
      expect(reportSpy).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(
        globalThis,
        lifecycleTrace.LIFECYCLE_TRACE_OPT_IN_KEY,
      );
    }
  });

  it.each(["同じ path の再 open", "別 path", "scope 消失", "回復画面へ交替"])(
    "%s: 新しい identity・案内・回復画面を上書きしない",
    async (scenario) => {
      const replacement =
        scenario === "別 path"
          ? { ...identity, path: "/another" }
          : { ...identity, openRevision: 3 };
      const replaced =
        scenario === "同じ path の再 open" || scenario === "別 path";
      vi.mocked(invoke).mockImplementationOnce(async () => {
        if (replaced) {
          // 本番の通知では作れない新 identity を注入し、解除の照合を個別に検査する。
          set({
            activeWorkspacePath: replacement.path,
            workspaceOpenRevision: replacement.openRevision,
            workspaceHydrated: true,
            error: "new",
          });
          setCurrentImeWorkspaceIdentity(replacement);
        } else {
          const ready = scenario === "scope 消失";
          applyWorkspaceLifecycleProjectionForTest(get, set, {
            schemaVersion: 1,
            revision: 8,
            status: ready ? "ready" : "recovery-required",
            activation: ready ? "ready" : "requires-open",
            bindingToken: ready ? "old" : "recovery",
          });
        }
        throw refusal();
      });
      await open();
      expect(toast.error).not.toHaveBeenCalled();
      if (replaced) {
        expect(getCurrentImeWorkspaceIdentity()).toEqual(replacement);
        expect(get()).toMatchObject({
          view: "launcher",
          workspaceHydrated: false,
          workspaceOpenRevision: replacement.openRevision,
          error: "new",
        });
      } else {
        expect(getCurrentImeWorkspaceIdentity()).toBeNull();
        expect(get()).toMatchObject({
          view: scenario === "scope 消失" ? "launcher" : "recovery",
          error: null,
          workspaceHydrated: false,
        });
      }
    },
  );

  it.each([
    "別の命令",
    "別の code",
    "同じ文",
    "例外",
    "timeout",
    "not-admitted",
    "Native 発行後の拒否",
  ])("%s: 専用の復帰も案内もしない", async (scenario) => {
    vi.mocked(invoke).mockImplementationOnce(async () => {
      if (scenario === "同じ文") throw new Error(code);
      if (scenario === "例外") throw new Error("disconnected");
      if (scenario === "Native 発行後の拒否")
        throw new Error("WORKSPACE_SWITCHING");
      if (scenario === "not-admitted")
        return {
          status: "not-admitted",
          reasonCode: "busy",
          snapshot: { revision: 8 },
        };
      throw new IpcInvokeError(
        scenario === "別の命令" ? "restore_backup" : "open_workspace",
        {
          code:
            scenario === "別の code"
              ? "UNKNOWN"
              : scenario === "timeout"
                ? "IPC_TIMEOUT"
                : code,
          message: code,
          outcome: scenario === "timeout" ? "unknown" : "failed",
          retryable: false,
          details: { bindingToken: "old" },
        },
      );
    });
    await open(false, scenario === "not-admitted" ? "blocked" : "failed");
    expect(getCurrentImeWorkspaceIdentity()).toBeNull();
    expect(get().workspaceHydrated).toBe(false);
    expect(toast.error).not.toHaveBeenCalled();
  });
});
