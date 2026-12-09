// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  initializeTimelapse: vi.fn(),
  startExternalWriteFeed: vi.fn(
    async (_activation: { projectId: string }) => {},
  ),
  isTimelapseEnabled: vi.fn(async (_projectId: string) => true),
  invoke: vi.fn(),
  afterProjectCommit: vi.fn(),
  toastWarning: vi.fn(),
}));

vi.mock("@/lib/tauri", () => ({ invoke: mocks.invoke }));
vi.mock("@/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({ limit: async () => [] }),
        }),
      }),
    }),
  },
}));
vi.mock("@/features/timelapse/appendAuthority", () => ({
  captureAppendAuthority: async () => "1",
}));
vi.mock("@/features/timelapse/timelapseAdmin", () => ({
  isTimelapseEnabled: mocks.isTimelapseEnabled,
  ensureGenesisBaselines: vi.fn(),
}));
vi.mock("@/features/timelapse/seedSession", () => ({
  seedWorkspaceSnapshot: vi.fn(),
}));
vi.mock("@/features/editor/document/treeDocumentStorage", () => ({
  treeStorageOf: () => "database",
}));
vi.mock("./api", () => ({
  listProjects: vi.fn(async () => []),
  getProject: vi.fn(async (id: string) => ({ id, title: id })),
  createProject: vi.fn(),
  deleteProject: vi.fn(),
}));
vi.mock("@/features/codex/typeApi", () => ({
  ensureBuiltinTypes: vi.fn(),
}));
vi.mock("@/features/editor/inlineAi/pendingGuard", () => ({
  guardInlineAiBeforeLeave: vi.fn(),
  isInlineAiBlockingLeave: () => false,
}));
vi.mock("@/features/license/gate", () => ({
  blockIfUnlicensed: () => false,
  LICENSE_WRITE_RESTRICTED_ERROR: "write restricted",
}));
vi.mock("@/store/globalHistoryStore", () => ({
  useGlobalHistoryStore: {
    getState: () => ({ clear: vi.fn() }),
  },
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), warning: mocks.toastWarning },
}));
vi.mock("@/lib/i18n", () => ({
  default: { t: (key: string) => key, changeLanguage: vi.fn() },
}));
vi.mock("./projectTimelapseLifecycle", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./projectTimelapseLifecycle")>()),
  isProjectTimelapseBrowserRuntime: () => true,
}));
vi.mock("./reloadProjectData", () => ({
  reloadProjectData: async (
    _projectId: string,
    commit: () => boolean,
    _afterRevision: number,
    afterCommit: () => void,
  ) => {
    if (!commit()) return { cancelled: true, degraded: [] };
    mocks.afterProjectCommit(_projectId);
    afterCommit();
    return { cancelled: false, degraded: [] };
  },
}));
vi.mock("@/features/settings/api", () => ({
  setSetting: vi.fn(async () => {}),
  setProjectSetting: vi.fn(async () => {}),
}));
vi.mock("@/features/settings/migration", () => ({
  seedProjectSettingsFromDefaults: vi.fn(async () => {}),
}));
vi.mock("@/features/editor/editorSaveRegistry", () => ({
  clearRetainedEditorRecoveryDraftsForScopeChange: vi.fn(),
}));
vi.mock("./projectLoadFailure", () => ({
  runProjectLoadWithFailureToast: (run: () => unknown) => run(),
}));

import {
  _resetProjectBackgroundMutationsForTests,
  _presentTimelapseGenesisFailureForTests,
  _scheduleTimelapseInitializationForTests,
  useProjectStore,
} from "./projectStore";
import { createProject, deleteProject } from "./api";
import { createCloseQuiescenceController } from "@/application/lifecycle/closeQuiescenceController";
import {
  createAutoSave,
  registerAutoSaveForQuiesce,
} from "@/hooks/useAutoSave";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { registerProjectRuntime } from "@/application/project/projectRuntime";
import { projectRuntimeComposition } from "@/application/composition/projectRuntimeComposition";
import {
  createQuiescenceProviderId,
  flushQuiescenceProviderStage,
  registerQuiescenceProvider,
} from "@/lib/quiescenceProviders";
import {
  setCurrentWorkspaceIdentity,
  type WorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { hydrateWorkspaceProject } from "@/application/project/workspaceProjectCommands";
import {
  acquireWorkspaceProjectLoadLease,
  resetProjectLoadGateForTests,
} from "./projectLoadGate";
import {
  _resetQuiescenceLeasesForTests,
  acquireQuiescenceLease,
} from "@/application/lifecycle/quiescenceLease";
import {
  _resetRecorderForTests,
  beginWorkspaceSwitch,
  endWorkspaceSwitch,
  flushStrict,
  isRecorderEnabled,
  recordChangeEvent,
  setRecorderEnabled,
} from "@/features/timelapse/recorder";
import {
  beginTimelapseGenesisBarrier,
  getTimelapseGenesisDegradation,
} from "@/features/timelapse/genesisBarrier";
import {
  runOrdinaryTimelapseBodyReplacement,
  runOrdinaryTimelapseMutation,
} from "@/features/timelapse/bodyWriteMode";
import { restoreSceneRevisionNative } from "@/features/revision/revisionRestoreNative";

const revision = {
  requestId: "request",
  sessionId: "session",
  projectId: "project-2",
  entityType: "scene",
  entityId: "scene",
  revisionId: "revision",
  content: "{}",
  currentContent: "{}",
  expectedVersion: 1,
  charCount: 0,
  placedBeatPreview: null,
} as const;

function pendingInitialization() {
  let reject!: (error: Error) => void;
  const promise = new Promise<boolean>((_resolve, fail) => {
    reject = fail;
  });
  return { promise, reject };
}

async function expectRecordingAndRestore(projectId: string): Promise<void> {
  expect(isRecorderEnabled()).toBe(true);
  recordChangeEvent({
    projectId,
    domain: "settings",
    opType: "project.set",
    entityType: "project_setting",
    entityId: "setting",
    payload: {},
  });
  await flushStrict();
  expect(mocks.invoke).toHaveBeenCalledWith(
    "timelapse_append_batch",
    expect.objectContaining({ projectId }),
  );
  await expect(
    restoreSceneRevisionNative({ ...revision, projectId }),
  ).resolves.toBeDefined();
  expect(mocks.invoke).toHaveBeenCalledWith("revision_scene_restore", {
    payload: { ...revision, projectId },
  });
}

async function openWorkspaceProject(
  identity: WorkspaceIdentity,
  beforePublish: () => void,
): Promise<void> {
  const lease = acquireQuiescenceLease("workspace-open");
  const gate = await acquireWorkspaceProjectLoadLease(() => {});
  try {
    lease.openTargetReadPhase();
    await hydrateWorkspaceProject(
      "project-1",
      gate.projectLoadContext,
      identity.path,
      identity.openRevision,
    );
    beforePublish();
    setCurrentWorkspaceIdentity(identity);
  } finally {
    gate.release();
    lease.release();
  }
  await flushQuiescenceProviderStage("scoped-mutations");
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.initializeTimelapse
    .mockReset()
    .mockImplementation(projectRuntimeComposition.initializeTimelapse);
  mocks.isTimelapseEnabled.mockReset().mockResolvedValue(true);
  mocks.invoke.mockReset().mockResolvedValue({ tailSequence: 1 });
  mocks.afterProjectCommit.mockReset();
  resetProjectLoadGateForTests();
  _resetQuiescenceLeasesForTests();
  _resetProjectBackgroundMutationsForTests();
  _resetRecorderForTests();
  setRecorderEnabled(true);
  setCurrentWorkspaceIdentity({
    path: "/workspace/genesis-retry",
    openRevision: 1,
  });
  useProjectStore.setState({
    currentProjectId: "project-1",
    projectLoadStatus: "ready",
    degradedParticipants: [],
  });
  registerProjectRuntime({
    applyMetadata: vi.fn(),
    getFallbackLanguage: () => null,
    prepareExternalWriteFeedStop: vi.fn(async () => vi.fn()),
    initializeTimelapse: mocks.initializeTimelapse,
    startExternalWriteFeed: mocks.startExternalWriteFeed,
  });
});

describe("Project timelapse genesis retry quiescence", () => {
  it("hydrates the initial workspace after two genuine failures before identity publication", async () => {
    useProjectStore.setState({ currentProjectId: null });
    setCurrentWorkspaceIdentity(null);
    mocks.isTimelapseEnabled.mockRejectedValue(
      new Error("setting read failed"),
    );
    const path = "/first-workspace";
    await openWorkspaceProject({ path, openRevision: 1 }, () => {
      expect(mocks.initializeTimelapse.mock.calls).toEqual([
        [
          expect.objectContaining({
            expectedWorkspacePath: "/first-workspace",
          }),
        ],
        [
          expect.objectContaining({
            expectedWorkspacePath: "/first-workspace",
          }),
        ],
      ]);
      expect(useProjectStore.getState()).toMatchObject({
        currentProjectId: "project-1",
        projectLoadStatus: "degraded",
        degradedParticipants: ["timelapse-genesis"],
      });
      expect(isRecorderEnabled()).toBe(false);
      expect(mocks.toastWarning).toHaveBeenCalledOnce();
      expect(mocks.startExternalWriteFeed).not.toHaveBeenCalled();
    });
    expect(mocks.startExternalWriteFeed).toHaveBeenCalledOnce();
    await expect(
      restoreSceneRevisionNative({ ...revision, projectId: "project-1" }),
    ).rejects.toBe(getTimelapseGenesisDegradation());

    beginWorkspaceSwitch();
    setCurrentWorkspaceIdentity(null);
    expect(getTimelapseGenesisDegradation()).toBeNull();
    endWorkspaceSwitch();
    mocks.isTimelapseEnabled.mockResolvedValue(true);
    await openWorkspaceProject({ path, openRevision: 2 }, () => {
      expect(mocks.startExternalWriteFeed).toHaveBeenCalledOnce();
    });
    expect(mocks.isTimelapseEnabled).toHaveBeenCalledTimes(3);
    expect(mocks.startExternalWriteFeed).toHaveBeenCalledTimes(2);
    expect(useProjectStore.getState().projectLoadStatus).toBe("ready");
    await expectRecordingAndRestore("project-1");
  });

  it("starts the feed once after a transient failure recovers", async () => {
    mocks.isTimelapseEnabled.mockRejectedValueOnce(
      new Error("setting read failed"),
    );
    await useProjectStore.getState().loadProject("project-1");
    await vi.waitFor(() =>
      expect(mocks.startExternalWriteFeed).toHaveBeenCalledOnce(),
    );
    await flushQuiescenceProviderStage("scoped-mutations");
    expect(mocks.isTimelapseEnabled).toHaveBeenCalledTimes(2);
    expect(useProjectStore.getState().projectLoadStatus).toBe("ready");
    expect(mocks.toastWarning).not.toHaveBeenCalled();
    expect(isRecorderEnabled()).toBe(true);
  });

  it("saves the draft once after two genesis failures without another edit", async () => {
    const projectId = "project-1";
    const first = pendingInitialization();
    const retry = pendingInitialization();
    mocks.isTimelapseEnabled
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(retry.promise);
    let draft = "";
    const commit = vi.fn(async (_body: string) => {});
    const save = vi.fn(async () => {
      await runOrdinaryTimelapseBodyReplacement(
        { projectId },
        { commit: () => commit(draft), project: async () => {} },
      );
    });
    const autoSave = createAutoSave(save, 0);
    const unregister = registerAutoSaveForQuiesce(autoSave);
    try {
      await useProjectStore.getState().loadProject(projectId);
      draft = "初期化中に入力した本文";
      expect(autoSave.schedule()).toBe(true);
      await vi.waitFor(() => expect(autoSave.status()).toBe("saving"));
      expect(save).toHaveBeenCalledOnce();
      expect(commit).not.toHaveBeenCalled();

      first.reject(new Error("first initialization failed"));
      await vi.waitFor(() => {
        expect(mocks.isTimelapseEnabled).toHaveBeenCalledTimes(2);
        expect(autoSave.status()).toBe("unsaved");
      });
      retry.reject(new Error("second initialization failed"));

      await vi.waitFor(() => expect(autoSave.status()).toBe("clean"));
      expect(getTimelapseGenesisDegradation(projectId)).toBeTruthy();
      expect(save).toHaveBeenCalledTimes(2);
      expect(commit).toHaveBeenCalledExactlyOnceWith(draft);
    } finally {
      autoSave.cancel();
      unregister();
    }
  });

  it("keeps the shared retry alive for a project switch after cancelling close", async () => {
    const projectId = "project-1";
    beginTimelapseGenesisBarrier(projectId).fail(new Error("first failure"));
    const retry = pendingInitialization();
    mocks.isTimelapseEnabled.mockReturnValueOnce(retry.promise);
    const close = vi.fn(async () => {});
    const flush = vi.fn(async () => {});
    const onFailure = vi.fn();
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush,
      close,
      onFailure,
    });
    controller.handleCloseRequest({ preventDefault: vi.fn() });
    try {
      await vi.waitFor(() =>
        expect(mocks.isTimelapseEnabled).toHaveBeenCalledExactlyOnceWith(
          projectId,
        ),
      );
      const switching = useProjectStore.getState().loadProject("project-2");
      const switched = expect(switching).resolves.toBeUndefined();
      await Promise.resolve();
      expect(getCurrentProjectId()).toBe(projectId);
      controller.cancel();
      retry.reject(new Error("retry failed"));

      await switched;
      await flushQuiescenceProviderStage("scoped-mutations");
      expect(getCurrentProjectId()).toBe("project-2");
      expect(mocks.isTimelapseEnabled.mock.calls).toEqual([
        [projectId],
        ["project-2"],
      ]);
      expect(flush).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
      expect(onFailure).not.toHaveBeenCalled();
    } finally {
      controller.cancel();
    }
  });

  it("allows creating and switching to a new project from a degraded project while refusing deletion", async () => {
    const projectId = "project-1";
    const error = new Error("setting read failed");
    mocks.isTimelapseEnabled
      .mockRejectedValueOnce(error)
      .mockRejectedValueOnce(error);
    await useProjectStore.getState().loadProject(projectId);
    await vi.waitFor(() =>
      expect(getTimelapseGenesisDegradation(projectId)).toBeTruthy(),
    );
    await expect(
      useProjectStore.getState().deleteProjectById(projectId),
    ).rejects.toBe(getTimelapseGenesisDegradation(projectId));
    expect(deleteProject).not.toHaveBeenCalled();
    expect(getCurrentProjectId()).toBe(projectId);

    const created = { id: "project-new", title: "New" } as Awaited<
      ReturnType<typeof createProject>
    >;
    vi.mocked(createProject).mockResolvedValueOnce(created);
    await expect(
      useProjectStore.getState().createNewProject({ title: created.title }),
    ).resolves.toBe(created);
    await flushQuiescenceProviderStage("scoped-mutations");
    expect(createProject).toHaveBeenCalledOnce();
    expect(getCurrentProjectId()).toBe(created.id);
    expect(isRecorderEnabled()).toBe(true);
  });

  it("strictly saves the degraded project before switching and records again when reopened", async () => {
    const error = new Error("setting read failed");
    mocks.isTimelapseEnabled
      .mockRejectedValueOnce(error)
      .mockRejectedValueOnce(error);
    await useProjectStore.getState().loadProject("project-1");
    await vi.waitFor(() =>
      expect(mocks.startExternalWriteFeed).toHaveBeenCalledOnce(),
    );
    expect(useProjectStore.getState().projectLoadStatus).toBe("degraded");
    expect(isRecorderEnabled()).toBe(false);

    const save = vi.fn(async () => {
      expect(getCurrentProjectId()).toBe("project-1");
      expect(getTimelapseGenesisDegradation()).toBeTruthy();
      expect(isRecorderEnabled()).toBe(false);
    });
    // 本物の書き手と同じく、残りがある時だけ書く。切替は 2 回以上呼ぶ。
    let pending = true;
    const unregister = registerQuiescenceProvider({
      id: createQuiescenceProviderId("genesis-retry-test-draft"),
      stage: "autosave",
      flush: async () => {
        if (!pending) return;
        await runOrdinaryTimelapseMutation("project-1", save, {
          preexistingDraft: true,
        });
        pending = false;
      },
    });
    try {
      await useProjectStore.getState().loadProject("project-2");
    } finally {
      unregister();
    }
    await flushQuiescenceProviderStage("scoped-mutations");
    expect(save).toHaveBeenCalledOnce();
    expect(useProjectStore.getState()).toMatchObject({
      currentProjectId: "project-2",
      projectLoadStatus: "ready",
    });
    await expectRecordingAndRestore("project-2");
    await useProjectStore.getState().loadProject("project-1");
    await flushQuiescenceProviderStage("scoped-mutations");
    expect(mocks.isTimelapseEnabled.mock.calls).toEqual([
      ["project-1"],
      ["project-1"],
      ["project-2"],
      ["project-1"],
    ]);
    expect(useProjectStore.getState().projectLoadStatus).toBe("ready");
    await expectRecordingAndRestore("project-1");
  });
  it("publishes one degraded participant and one retry action for a late ordinary failure", () => {
    useProjectStore.setState({
      currentProjectId: "project-1",
      projectLoadStatus: "ready",
      degradedParticipants: [],
    });

    _presentTimelapseGenesisFailureForTests("project-1");
    _presentTimelapseGenesisFailureForTests("project-1");

    expect(useProjectStore.getState()).toMatchObject({
      projectLoadStatus: "degraded",
      degradedParticipants: ["timelapse-genesis"],
    });
    expect(mocks.toastWarning).toHaveBeenCalledOnce();
    expect(mocks.toastWarning.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        action: expect.objectContaining({ onClick: expect.any(Function) }),
      }),
    );
  });

  it("notifies after the first committed save per degradation and retries from the warning", async () => {
    const projectId = "project-1";
    const notice = "project.timelapseRecordingPaused";
    const initError = new Error("setting read failed");
    const saveError = new Error("save failed");
    const save = (commit: () => Promise<boolean>) =>
      runOrdinaryTimelapseBodyReplacement(
        { projectId },
        {
          commit,
          didCommit: (committed) => committed,
          project: async (committed) => committed,
        },
      );
    const notices = () =>
      mocks.toastWarning.mock.calls.filter(([message]) => message === notice);

    await save(async () => true);
    expect(notices()).toHaveLength(0);
    mocks.isTimelapseEnabled
      .mockRejectedValueOnce(initError)
      .mockRejectedValueOnce(initError);
    await useProjectStore.getState().loadProject(projectId);
    await vi.waitFor(() =>
      expect(useProjectStore.getState().projectLoadStatus).toBe("degraded"),
    );
    const warning = mocks.toastWarning.mock.calls.find(
      ([message]) => message === "project.loadDegraded",
    );
    expect(notices()).toHaveLength(0);
    await expect(
      save(async () => {
        throw saveError;
      }),
    ).rejects.toBe(saveError);
    await save(async () => false);
    expect(notices()).toHaveLength(0);
    await save(async () => {
      expect(notices()).toHaveLength(0);
      return true;
    });
    await save(async () => true);
    expect(notices()).toHaveLength(1);

    mocks.isTimelapseEnabled
      .mockRejectedValueOnce(initError)
      .mockRejectedValueOnce(initError);
    warning?.[1].action.onClick();
    await vi.waitFor(() => {
      expect(
        mocks.toastWarning.mock.calls.filter(
          ([message]) => message === "project.loadDegraded",
        ),
      ).toHaveLength(2);
    });
    await save(async () => true);
    expect(notices()).toHaveLength(2);

    const retryWarning = mocks.toastWarning.mock.calls.filter(
      ([message]) => message === "project.loadDegraded",
    )[1]!;
    retryWarning[1].action.onClick();
    await vi.waitFor(() =>
      expect(useProjectStore.getState().projectLoadStatus).toBe("ready"),
    );
    await flushQuiescenceProviderStage("scoped-mutations");
    expect(mocks.isTimelapseEnabled).toHaveBeenCalledTimes(5);
    await expectRecordingAndRestore(projectId);
    await save(async () => true);
    expect(notices()).toHaveLength(2);
  });

  it("initializes the degraded project again when a committed switch rolls back", async () => {
    const error = new Error("setting read failed");
    mocks.isTimelapseEnabled
      .mockRejectedValueOnce(error)
      .mockRejectedValueOnce(error);
    await useProjectStore.getState().loadProject("project-1");
    await vi.waitFor(() =>
      expect(useProjectStore.getState().projectLoadStatus).toBe("degraded"),
    );
    const switchError = new Error("critical hydrate failed");
    mocks.afterProjectCommit.mockImplementationOnce(() => {
      throw switchError;
    });
    await expect(
      useProjectStore.getState().loadProject("project-2"),
    ).rejects.toBe(switchError);
    await flushQuiescenceProviderStage("scoped-mutations");
    expect(useProjectStore.getState()).toMatchObject({
      currentProjectId: "project-1",
      projectLoadStatus: "ready",
    });
    expect(mocks.isTimelapseEnabled).toHaveBeenCalledTimes(3);
    await expectRecordingAndRestore("project-1");
  });

  it("does not replay E1 or E2 into strict quiescence after a successful retry", async () => {
    const error1 = new Error("genesis E1");
    const error2 = new Error("genesis E2");
    mocks.initializeTimelapse
      .mockRejectedValueOnce(error1)
      .mockRejectedValueOnce(error2)
      .mockResolvedValueOnce(undefined);

    _scheduleTimelapseInitializationForTests("project-1");
    await flushQuiescenceProviderStage("scoped-mutations");
    _scheduleTimelapseInitializationForTests("project-1");
    await flushQuiescenceProviderStage("scoped-mutations");
    _scheduleTimelapseInitializationForTests("project-1");

    await expect(
      flushQuiescenceProviderStage("scoped-mutations"),
    ).resolves.toBeUndefined();
    expect(mocks.initializeTimelapse).toHaveBeenCalledTimes(3);
  });
});
