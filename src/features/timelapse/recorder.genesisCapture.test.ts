// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock, dbSelectMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  dbSelectMock: vi.fn(),
}));
vi.mock("./appendAuthority", () => ({
  captureAppendAuthority: vi.fn(async () => "1"),
}));

vi.mock("@/lib/tauri", () => ({ invoke: invokeMock }));
vi.mock("@/db/client", () => ({
  db: {
    select: dbSelectMock,
  },
}));

import {
  _resetRecorderForTests,
  _inspectOwnSaveCapturesForTests,
  flushNow,
  flushStrict,
  initRecorderForProject as initRecorderForProjectImpl,
  recordChangeEvent,
  setRecorderEnabled,
  isRecorderEnabled,
} from "./recorder";
import {
  createLoadedTimelapseDescriptor,
  handleSceneEditorTransaction,
  type SceneEditorTransactionPorts,
} from "@/features/editor/sceneEditorTransactionPipeline";
import {
  _resetTimelapseGenesisBarriersForTests,
  beginTimelapseGenesisBarrier,
  getTimelapseGenesisDegradation,
  registerTimelapseGenesisRetry,
} from "./genesisBarrier";
import { acquireQuiescenceLeaseAfterTimelapseGenesis } from "./genesisQuiescence";
import { openOwnSaveCapture } from "./documentCoverage";
import {
  runTimelapseBodyReplacement,
  runTimelapseEditorBodyWrite,
} from "./bodyWriteMode";
import { acquireQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  getCurrentWorkspaceIdentity,
  setCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";

const editors: Editor[] = [];

function captureEditorStep(projectId: string, sceneId: string): void {
  const editor = new Editor({
    extensions: [StarterKit],
    content: "<p>body</p>",
  });
  editors.push(editor);
  const ports: SceneEditorTransactionPorts = {
    recordChangeEvent,
    reportTimelapseFailure: vi.fn(),
    getUnplacedBeatStore: () => ({
      getBeats: () => [],
      addBeat: vi.fn(),
      removeBeat: vi.fn(),
    }),
    setNodePreview: vi.fn(),
    markStart: vi.fn(),
    markEnd: vi.fn(),
  };

  handleSceneEditorTransaction(
    {
      transaction: editor.state.tr.insertText("!", 1),
      timelapseDescriptor: createLoadedTimelapseDescriptor(projectId, {
        kind: "tree",
        id: sceneId,
        nodeType: "scene",
        storage: "database",
        loadedVersion: 1,
      }),
      beatSceneId: sceneId,
      isApplyingExternalUpdate: false,
      beatIndexRef: { current: null },
    },
    ports,
  );
}

function setupEmptyTail(): void {
  dbSelectMock.mockImplementation(() => ({
    from: () => ({
      where: () => ({
        orderBy: () => ({
          limit: () => Promise.resolve([]),
        }),
      }),
    }),
  }));
}

async function initRecorderForProject(projectId: string): Promise<boolean> {
  publishCurrentProjectId(projectId);
  if (getCurrentWorkspaceIdentity() === null) {
    setCurrentWorkspaceIdentity({
      path: "/workspace/recorder-genesis-test.gdx",
      openRevision: 1,
    });
  }
  return initRecorderForProjectImpl(
    projectId,
    "/workspace/recorder-genesis-test.gdx",
  );
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  _resetRecorderForTests();
  _resetTimelapseGenesisBarriersForTests();
  setupEmptyTail();
  invokeMock.mockResolvedValue({ tailSequence: 1 });
  setRecorderEnabled(true);
  await initRecorderForProject("project-old");
});

afterEach(() => {
  _resetRecorderForTests();
  _resetTimelapseGenesisBarriersForTests();
  for (const editor of editors.splice(0)) editor.destroy();
  vi.useRealTimers();
});

describe("repeated genesis failure", () => {
  it.each([
    ["initialization", new Error("init failed"), true],
    ["workspace transition", { code: "WORKSPACE_SWITCHING" }, false],
    [
      "legacy Native authority rejection",
      Object.assign(
        new Error("NEX_CHRONICLE_WORKSPACE_AUTHORITY_CHANGED: private path"),
        { code: "UNKNOWN" },
      ),
      false,
    ],
    ["abort", new DOMException("cancelled", "AbortError"), false],
    ["same-path replacement", new Error("init failed"), false],
  ] as const)(
    "classifies the retry outcome for %s",
    async (scenario, error, shouldDegrade) => {
      const projectId = "project-old";
      const barrier = beginTimelapseGenesisBarrier(projectId);
      barrier.fail(new Error("first failure"));
      const retry = vi.fn(async () => {
        const next = beginTimelapseGenesisBarrier(projectId);
        if (scenario === "same-path replacement") {
          const workspace = getCurrentWorkspaceIdentity()!;
          setCurrentWorkspaceIdentity({
            ...workspace,
            openRevision: workspace.openRevision + 1,
          });
        }
        next.fail(error, 42);
        throw error;
      });
      const unregister = registerTimelapseGenesisRetry(
        retry,
        () => import("@/features/timelapse/recorder"),
      );
      const existingLifecycle = acquireQuiescenceLease("project-load");
      const pending = acquireQuiescenceLeaseAfterTimelapseGenesis(
        "window-close",
        {
          allowDegraded: true,
        },
      );
      const outcome = pending.then(
        (lease) => {
          lease.release();
          return "admitted";
        },
        () => "rejected",
      );
      try {
        await Promise.resolve();
        expect(retry).not.toHaveBeenCalled();
        existingLifecycle.release();
        expect(await outcome).toBe(shouldDegrade ? "admitted" : "rejected");
        expect(retry).toHaveBeenCalledOnce();
        expect(Boolean(getTimelapseGenesisDegradation())).toBe(shouldDegrade);
        expect(isRecorderEnabled()).toBe(!shouldDegrade);
      } finally {
        existingLifecycle.release();
        unregister();
      }
    },
  );

  it("clears queued and held steps, saves the body and admits both switches", async () => {
    const projectId = "project-old";
    const genesis = beginTimelapseGenesisBarrier(projectId);
    const documentIdentity = {
      projectId,
      domain: "editor",
      entityType: "scene",
      entityId: "held",
      storage: "database",
    } as const;
    const capture = openOwnSaveCapture({
      projectId,
      document: documentIdentity,
    });
    captureEditorStep(projectId, "queued");
    captureEditorStep(projectId, "held");
    expect(_inspectOwnSaveCapturesForTests()).toMatchObject({
      heldCount: 1,
      queueLength: 1,
    });
    genesis.fail(new Error("first failure"));
    const unregister = registerTimelapseGenesisRetry(
      async () => {
        const error = new Error("second failure");
        beginTimelapseGenesisBarrier(projectId).fail(error);
        throw error;
      },
      () => import("@/features/timelapse/recorder"),
    );
    try {
      const lease = await acquireQuiescenceLeaseAfterTimelapseGenesis(
        "project-load",
        {
          allowDegraded: true,
        },
      );
      await flushStrict();
      const commit = vi.fn(async () => "saved");
      const callbacks = { commit, project: async (body: string) => body };
      await expect(
        runTimelapseEditorBodyWrite(
          {
            projectId,
            documentIdentity,
            preexistingDraft: true,
            allowDegraded: true,
          },
          callbacks,
        ),
      ).resolves.toBe("saved");
      expect(_inspectOwnSaveCapturesForTests()).toMatchObject({
        heldCount: 0,
        queueLength: 0,
      });
      expect(commit).toHaveBeenCalledOnce();
      expect(invokeMock).not.toHaveBeenCalled();
      lease.release();

      const workspace = await acquireQuiescenceLeaseAfterTimelapseGenesis(
        "workspace-open",
        {
          allowDegraded: true,
        },
      );
      await flushStrict();
      workspace.release();

      for (const reason of [
        "workspace-restore",
        "data-delete",
        "narrative-snapshot",
        "audit-export",
        "project-load",
      ] as const) {
        await expect(
          acquireQuiescenceLeaseAfterTimelapseGenesis(reason),
        ).rejects.toBe(getTimelapseGenesisDegradation());
      }
      await expect(
        runTimelapseBodyReplacement({ projectId }, callbacks),
      ).rejects.toBe(getTimelapseGenesisDegradation());
      await expect(
        runTimelapseEditorBodyWrite({ projectId, documentIdentity }, callbacks),
      ).rejects.toBe(getTimelapseGenesisDegradation());
      expect(commit).toHaveBeenCalledOnce();
      const { setTimelapseEnabled, purgeTimelapseHistory } =
        await import("./timelapseAdmin");
      await expect(setTimelapseEnabled(projectId, true)).rejects.toBe(
        getTimelapseGenesisDegradation(),
      );
      await expect(purgeTimelapseHistory(projectId)).rejects.toBe(
        getTimelapseGenesisDegradation(),
      );
      expect(invokeMock).not.toHaveBeenCalled();
      await expect(
        runTimelapseEditorBodyWrite(
          {
            projectId: "wrong-project",
            allowDegraded: true,
            documentIdentity: {
              ...documentIdentity,
              projectId: "wrong-project",
            },
          },
          callbacks,
        ),
      ).rejects.toThrow("mutation authority is not current");
      setRecorderEnabled(true);
      expect(isRecorderEnabled()).toBe(false);
      await expect(
        setTimelapseEnabled(projectId, false),
      ).resolves.toBeUndefined();
      expect(invokeMock).toHaveBeenCalledExactlyOnceWith(
        "timelapse_enabled_set",
        {
          projectId,
          expectedWorkspacePath: "/workspace/recorder-genesis-test.gdx",
          enabled: false,
        },
      );
    } finally {
      capture.release();
      unregister();
    }
  });

  it("keeps captured steps after a transient failure", async () => {
    const projectId = "project-old";
    const genesis = beginTimelapseGenesisBarrier(projectId);
    captureEditorStep(projectId, "scene-1");
    genesis.fail(new Error("transient failure"));
    const retry = vi.fn(async () =>
      beginTimelapseGenesisBarrier(projectId).complete(),
    );
    const unregister = registerTimelapseGenesisRetry(
      retry,
      () => import("@/features/timelapse/recorder"),
    );
    try {
      const lease =
        await acquireQuiescenceLeaseAfterTimelapseGenesis("project-load");
      await flushStrict();
      lease.release();
      expect(retry).toHaveBeenCalledOnce();
      expect(isRecorderEnabled()).toBe(true);
      expect(invokeMock).toHaveBeenCalledExactlyOnceWith(
        "timelapse_append_batch",
        expect.objectContaining({
          projectId,
          events: [expect.objectContaining({ entityId: "scene-1" })],
        }),
      );
    } finally {
      unregister();
    }
  });
});

describe("recorder genesis capture authority", () => {
  it("retains a transaction carrying the target owner and flushes it exactly once after completion and rebind", async () => {
    const genesis = beginTimelapseGenesisBarrier("project-target");

    captureEditorStep("project-target", "scene-1");
    await Promise.resolve();
    expect(invokeMock).not.toHaveBeenCalled();

    genesis.complete();
    await initRecorderForProject("project-target");
    await flushNow();
    await flushNow();

    expect(invokeMock).toHaveBeenCalledExactlyOnceWith(
      "timelapse_append_batch",
      expect.objectContaining({
        projectId: "project-target",
        events: [
          expect.objectContaining({
            entityId: "scene-1",
            opType: "doc.step",
          }),
        ],
      }),
    );
  });

  it("rejects a transaction carrying the old owner instead of contaminating the target queue", async () => {
    const genesis = beginTimelapseGenesisBarrier("project-target");

    captureEditorStep("project-old", "scene-old");

    genesis.complete();
    await initRecorderForProject("project-target");
    await flushNow();

    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("retries a rejected chain-tail bind without discarding target capture", async () => {
    const genesis = beginTimelapseGenesisBarrier("project-target");
    recordChangeEvent({
      domain: "editor",
      opType: "doc.step",
      projectId: "project-target",
      entityType: "scene",
      entityId: "scene-retry",
      payload: { steps: ["retry"] },
    });
    dbSelectMock
      .mockImplementationOnce(() => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: () => Promise.reject(new Error("tail read E1")),
            }),
          }),
        }),
      }))
      .mockImplementation(() => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({ limit: () => Promise.resolve([]) }),
          }),
        }),
      }));

    await expect(initRecorderForProject("project-target")).rejects.toThrow(
      "tail read E1",
    );
    await expect(initRecorderForProject("project-target")).resolves.toBe(true);
    genesis.complete();
    await flushNow();

    expect(invokeMock).toHaveBeenCalledExactlyOnceWith(
      "timelapse_append_batch",
      expect.objectContaining({
        projectId: "project-target",
        events: [expect.objectContaining({ entityId: "scene-retry" })],
      }),
    );
  });
});
