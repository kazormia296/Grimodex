import { beforeEach, describe, expect, it, vi } from "vitest";

const { identityMock, toggleMock, recorderMock, seedMock, reloadProjectsMock } =
  vi.hoisted(() => ({
    reloadProjectsMock: vi.fn(async () => undefined),
    identityMock: vi.fn<() => { path: string; openRevision: number } | null>(
      () => ({
        path: "/workspace/captured.gdx",
        openRevision: 7,
      }),
    ),
    toggleMock: {
      isTimelapseEnabled: vi.fn(async () => true),
      ensureGenesisBaselines: vi.fn(async () => undefined),
    },
    recorderMock: {
      flushNow: vi.fn(async () => undefined),
      setRecorderEnabled: vi.fn(),
      initRecorderForProject: vi.fn(async () => true),
    },
    seedMock: vi.fn(async () => undefined),
  }));

const feed = vi.hoisted(() => ({
  startExternalWriteFeed: vi.fn(async (_projectId: string) => {}),
  stopExternalWriteFeed: vi.fn(),
}));
const prose = vi.hoisted(() => ({
  setupAutoAcceptProseConsumer: vi.fn(),
  drainProposedProse: vi.fn(async () => {}),
}));

vi.mock("@/runtime/workspaceIdentity", () => ({
  getCurrentWorkspaceIdentity: identityMock,
}));
vi.mock("@/features/codex/phaseStore", () => ({
  clearUnverifiedPhaseList: () => undefined,
  hasUnverifiedPhaseList: () => false,
  usePhaseStore: { getState: () => ({ setResolutionMode: vi.fn() }) },
}));
vi.mock("@/features/settings/settingsStore", () => ({
  useSettingsStore: {
    getState: () => ({
      projectLanguage: "ja",
      applyProjectLanguage: vi.fn(),
    }),
  },
}));
vi.mock("@/features/timelapse/timelapseAdmin", () => toggleMock);
vi.mock("@/features/timelapse/recorder", () => recorderMock);
vi.mock("@/features/timelapse/seedSession", () => ({
  seedWorkspaceSnapshot: seedMock,
}));
vi.mock("@/features/concurrency/externalWriteFeed", () => feed);
vi.mock("@/features/agent-writes/autoAcceptFeed", () => prose);

vi.mock("@/features/project/reloadProjectList", () => ({
  reloadProjectListEventually: reloadProjectsMock,
}));

import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { registerProjectRuntime } from "@/application/project/projectRuntime";
import { createProjectTimelapseLifecycle } from "@/features/project/projectTimelapseLifecycle";
import {
  getTimelapseGenesisDegradation,
  settleCurrentTimelapseGenesisBeforeQuiescence,
} from "@/features/timelapse/genesisBarrier";
import { debugLog } from "@/lib/debugLog";
import { projectRuntimeComposition } from "./projectRuntimeComposition";

describe("projectRuntimeComposition.startExternalWriteFeed", () => {
  it("受け口を開いた後で、作品の一覧を読み直す", async () => {
    await projectRuntimeComposition.startExternalWriteFeed({
      projectId: "p1",
      canStart: () => true,
      isMutationCurrent: () => true,
    });

    expect(reloadProjectsMock).toHaveBeenCalledOnce();
    expect(
      feed.startExternalWriteFeed.mock.invocationCallOrder[0],
    ).toBeLessThan(reloadProjectsMock.mock.invocationCallOrder[0]);
  });

  it("受け口の開始に失敗しても、作品の一覧は読み直す", async () => {
    reloadProjectsMock.mockClear();
    feed.startExternalWriteFeed.mockRejectedValueOnce(
      new Error("cursor read failed"),
    );

    await expect(
      projectRuntimeComposition.startExternalWriteFeed({
        projectId: "p1",
        canStart: () => true,
        isMutationCurrent: () => true,
      }),
    ).rejects.toThrow("cursor read failed");

    expect(reloadProjectsMock).toHaveBeenCalledOnce();
  });
});

describe("projectRuntimeComposition.initializeTimelapse", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    identityMock.mockReturnValue({
      path: "/workspace/captured.gdx",
      openRevision: 7,
    });
    toggleMock.isTimelapseEnabled.mockResolvedValue(true);
    recorderMock.initRecorderForProject.mockResolvedValue(true);
  });

  it("captures the published Workspace identity once for the genesis activation", async () => {
    await projectRuntimeComposition.initializeTimelapse({
      projectId: "p1",
      canStart: () => true,
      isMutationCurrent: () => true,
    });

    expect(identityMock).toHaveBeenCalledTimes(1);
    expect(toggleMock.ensureGenesisBaselines).toHaveBeenCalledWith(
      "p1",
      "/workspace/captured.gdx",
      expect.any(Function),
    );
  });

  it("does not start when no published Workspace identity exists", async () => {
    identityMock.mockReturnValue(null);

    await projectRuntimeComposition.initializeTimelapse({
      projectId: "p1",
      canStart: () => true,
      isMutationCurrent: () => true,
    });

    expect(recorderMock.flushNow).not.toHaveBeenCalled();
    expect(toggleMock.ensureGenesisBaselines).not.toHaveBeenCalled();
  });
});

describe("projectRuntimeComposition.startExternalWriteFeed", () => {
  const projectId = "p1";
  const generation = 1;
  const lifecycle = createProjectTimelapseLifecycle({
    getCurrentProjectId: () => projectId,
    getLoadGeneration: () => generation,
    isCurrentProjectLoad: (candidate) => candidate === generation,
    retryProjectLoad: () => {},
    setProjectPresentation: () => {},
  });
  const failure = new Error("cursor or prose persistence failed");

  async function degradeTimelapse() {
    const genesisFailure = new Error("genesis failed");
    toggleMock.ensureGenesisBaselines
      .mockRejectedValueOnce(genesisFailure)
      .mockRejectedValueOnce(genesisFailure);
    await expect(
      lifecycle.scheduleTimelapseInitialization(
        projectId,
        generation,
        lifecycle.beginGenesisBarrier(projectId),
      ),
    ).rejects.toBe(genesisFailure);
    await settleCurrentTimelapseGenesisBeforeQuiescence({
      allowDegraded: true,
    });
    expect(getTimelapseGenesisDegradation(projectId)).toBeTruthy();
  }

  beforeEach(() => {
    lifecycle.resetForTests();
    publishCurrentProjectId(projectId);
    registerProjectRuntime(projectRuntimeComposition);
    identityMock.mockReturnValue({
      path: "/workspace/captured.gdx",
      openRevision: 7,
    });
    feed.startExternalWriteFeed.mockReset();
    prose.drainProposedProse.mockReset();
  });

  it.each(["before", "before only", "during"])(
    "lets the background drain succeed when the cursor read fails and genesis degrades %s the read",
    async (degraded) => {
      const warn = vi.spyOn(debugLog, "warn");
      try {
        if (degraded !== "during") await degradeTimelapse();
        feed.startExternalWriteFeed.mockImplementationOnce(async () => {
          if (degraded === "during") await degradeTimelapse();
          if (degraded === "before only") identityMock.mockReturnValue(null);
          throw failure;
        });

        lifecycle.scheduleExternalWriteFeedStart(projectId, generation);
        await expect(
          lifecycle.awaitPendingProjectBackgroundMutations(),
        ).resolves.toBeUndefined();
        expect(feed.startExternalWriteFeed).toHaveBeenCalledExactlyOnceWith(
          projectId,
        );
        expect(prose.drainProposedProse).not.toHaveBeenCalled();
        expect(
          warn.mock.calls.filter(([tag]) => tag === "externalWriteFeed"),
        ).toEqual([
          ["externalWriteFeed", "cursor read failed during degraded timelapse"],
        ]);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it.each(["healthy cursor read", "degraded prose drain"])(
    "reports a failure from the %s once",
    async (stage) => {
      if (stage === "healthy cursor read") {
        feed.startExternalWriteFeed.mockRejectedValueOnce(failure);
      } else {
        await degradeTimelapse();
        prose.drainProposedProse.mockRejectedValueOnce(failure);
      }

      lifecycle.scheduleExternalWriteFeedStart(projectId, generation);
      await expect(
        lifecycle.awaitPendingProjectBackgroundMutations(),
      ).rejects.toMatchObject({ errors: [failure] });
      await expect(
        lifecycle.awaitPendingProjectBackgroundMutations(),
      ).resolves.toBeUndefined();
    },
  );
});
