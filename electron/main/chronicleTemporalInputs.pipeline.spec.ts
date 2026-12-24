// 作者の画面からの読みを実際の Main と Native に通す。窓と preload だけを代える。
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";

const handlers = vi.hoisted(
  () => new Map<string, (...args: unknown[]) => Promise<Envelope>>(),
);
vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => os.tmpdir(),
    getGPUFeatureStatus: () => ({}),
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  ipcMain: { handle: handlers.set.bind(handlers), on: vi.fn() },
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: vi.fn(),
}));

it("制限中の作者の画面から年表の入力を読み、登録の解除後は拒む", async () => {
  const { Backend } = createRequire(import.meta.url)(
    "../native/grimodex-node/grimodex-node.node",
  ) as {
    Backend: new (appData: string) => NapiBackendLike;
  };
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { activateThroughMain } =
    await import("./profileActivation.test.support.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const { IPC } = await import("../shared/ipcContract.js");
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "grimodex-chronicle-")),
  );
  const appData = path.join(root, "app-data");
  mkdirSync(appData);
  const workspace = path.join(root, "workspace");
  const backend = new Backend(appData);
  try {
    const gate = await createProfileEgressGate(backend);
    registerEventBus(backend, undefined, gate);
    registerIpcRouter(
      backend,
      {} as never,
      undefined,
      undefined,
      { active: false } as never,
      gate,
    );
    const event = {
      sender: { id: 7, isDestroyed: () => false, once: vi.fn() },
    };
    const invoke = (command: string, args: Record<string, unknown>) =>
      handlers.get(IPC.invoke)!(event, command, args);
    expect(await invoke("open_workspace", { path: workspace })).toMatchObject({
      ok: true,
    });
    const projectId = "default-project";
    const sceneId = "scene";
    const created = JSON.parse(
      await backend.treeNodeCreate({
        requestId: "create",
        sessionId: "session",
        eventUid: "event",
        origin: "human",
        authorityRoute: "human-direct",
        caller: "manual-wrapper",
        controls: [
          "runtime-policy",
          "actor-context",
          "typed-writer",
          "occ",
          "change-event",
          "change-feed",
        ],
        provenance: null,
        writesAuthorityProtectedField: false,
        originalTransactionId: null,
        undoJournalId: null,
        id: sceneId,
        projectId,
        parentId: null,
        nodeType: "scene",
        title: "Scene",
        sortOrder: "a0",
      }),
    );
    const request = { projectId, expectedWorkspacePath: workspace };
    const scope = JSON.parse(
      await backend.narrativeSceneScopeRead!({ ...request, sceneId }),
    );
    expect(await activateThroughMain(backend, gate)).toEqual({
      status: "activated",
    });
    vi.stubGlobal("window", {
      grimodex: { invoke },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: () => true,
    });
    const modulePath = "@/lib/chronicleTemporalInputs";
    const { readChronicleTemporalInputs } = await import(
      /* @vite-ignore */ modulePath
    );
    const expected = {
      projectId,
      calendar: null,
      events: [],
      scenes: [
        {
          sceneId,
          storyTimeOrder: null,
          queryIdentity: scope.binding.queryIdentity,
          chronicleStartTime: null,
          chronicleStartMinute: null,
          chronicleStartGranularity: "none",
          chronicleEndTime: null,
          chronicleEndMinute: null,
          chronicleEndGranularity: "none",
          chroniclePrecision: "exact",
          version: created.version,
          updatedAt: created.updatedAt,
        },
      ],
    };
    await expect(
      readChronicleTemporalInputs(workspace, projectId),
    ).resolves.toEqual(expected);
    expect(
      await invoke("chronicle_temporal_inputs_read", {
        ...request,
        callerIdentity: "renderer",
      }),
    ).toEqual({ ok: true, value: expected });
    backend.invalidateProfileEgressCallers!();
    await expect(
      readChronicleTemporalInputs(workspace, projectId),
    ).rejects.toThrow(/D2A_EGRESS_DENIED/);
  } finally {
    vi.unstubAllGlobals();
    expect(JSON.parse(await backend.shutdownWorkspaceLifecycle!()).status).toBe(
      "closed",
    );
    rmSync(root, { recursive: true, force: true });
  }
});
