import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { afterAll, expect, it, vi } from "vitest";

import type { publishCurrentProjectId } from "../../src/application/project/currentProjectAuthority.js";
import type { setCurrentWorkspaceIdentity } from "../../src/runtime/workspaceIdentity.js";
import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";

interface RootNode {
  id: string;
  projectId: string;
  parentId: null;
  nodeType: string;
  sortOrder: string;
}

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  workspace: { path: "", projectId: "" },
  nodes: [] as RootNode[],
  aiPolicy:
    '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
}));

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => os.tmpdir(),
    getGPUFeatureStatus: () => ({}),
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: {
    fromWebContents: vi.fn(() => null),
    getAllWindows: () => [],
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    },
    on: vi.fn(),
  },
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: () => undefined,
}));
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: vi.fn(() => "t-session"),
  recordChangeEvent: vi.fn(),
}));

// Supply the open dialog's state and a generated plan, not its IPC payload.
vi.mock("@/features/workspace/store", () => ({
  useWorkspaceStore: {
    getState: () => ({
      activeWorkspacePath: mocks.workspace.path,
      workspaceSwitchInProgress: false,
    }),
  },
}));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => mocks.workspace.projectId,
  useProjectStore: {
    getState: () => ({
      projects: [{ id: mocks.workspace.projectId, aiPolicy: mocks.aiPolicy }],
    }),
  },
}));
vi.mock("@/features/project/contextAtoms", () => ({
  fetchProjectContext: async () => null,
}));
vi.mock("@/features/chat/store", () => ({
  useAiSettingsStore: {
    getState: () => ({ settings: { model: "test-model" } }),
  },
}));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: {
    getState: () => ({ nodes: mocks.nodes, reloadTreeOrThrow: vi.fn() }),
  },
}));
vi.mock("@/features/tree/aiScaffold/generate", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  generateAiTreePlan: async () => ({
    kind: "scaffold",
    ops: [
      {
        op: "create",
        tempId: "tmp:scene",
        parentRef: null,
        nodeType: "scene",
        title: "Opening",
      },
    ],
  }),
}));

const ROOT = path.resolve(__dirname, "..", "..");
const ADDON = path.join(
  ROOT,
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const require = createRequire(import.meta.url);
const { Backend: NativeBackend } = require(ADDON) as {
  Backend: new (appData: string) => NapiBackendLike;
};
const backends: NapiBackendLike[] = [];
const roots: string[] = [];

afterAll(async () => {
  delete (globalThis as Record<string, unknown>).window;
  for (const backend of backends) {
    const wire = await backend.shutdownWorkspaceLifecycle!();
    expect(JSON.parse(wire).status).toBe("closed");
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface Rig {
  route: (cmd: string, args?: Record<string, unknown>) => Promise<Envelope>;
}

async function startMain(appData: string): Promise<Rig> {
  mocks.handlers.clear();
  const backend = new NativeBackend(appData);
  backends.push(backend);
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const { IPC } = await import("../shared/ipcContract.js");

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
  const handler = mocks.handlers.get(IPC.invoke) as (
    event: unknown,
    cmd: unknown,
    args: unknown,
  ) => Promise<Envelope>;
  const event = {
    sender: { id: 7, isDestroyed: () => false, once: () => undefined },
  };
  return { route: (cmd, args) => handler(event, cmd, args ?? {}) };
}

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(`expected ok, got: ${envelope.error}`);
  return envelope.value as T;
}

// Only the native Vitest config resolves the renderer's @ alias.
interface RendererModules {
  "@/runtime/workspaceIdentity": {
    setCurrentWorkspaceIdentity: typeof setCurrentWorkspaceIdentity;
  };
  "@/application/project/currentProjectAuthority": {
    publishCurrentProjectId: typeof publishCurrentProjectId;
  };
  "@/features/tree/aiScaffold/runAiTreeGeneration": {
    runAiTreeGeneration(input: {
      mode: "scaffold";
      rootRef: null;
      instruction: string;
      withSynopsis: boolean;
    }): Promise<{ createdIds: string[] }>;
  };
}

function renderer<K extends keyof RendererModules>(
  specifier: K,
): Promise<RendererModules[K]> {
  return import(/* @vite-ignore */ specifier) as Promise<RendererModules[K]>;
}

function installRendererBridge(rig: Rig) {
  const applies: Envelope[] = [];
  let request: Record<string, unknown> | undefined;
  const invoke: Rig["route"] = async (cmd, args) => {
    const envelope = await rig.route(cmd, args);
    if (cmd === "ai_tree_dialog_apply") {
      request = args;
      applies.push(envelope);
    }
    return envelope;
  };
  (globalThis as Record<string, unknown>).window = {
    grimodex: { invoke },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  };
  return { applies, retry: () => rig.route("ai_tree_dialog_apply", request) };
}

it("applies the first AI tree dialog plan through Main and Native without an agent capability", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "grimodex-ai-tree-dialog-"));
  roots.push(root);
  const appData = path.join(realpathSync(root), "app-data");
  mkdirSync(appData, { recursive: true });
  const rig = await startMain(appData);
  const seeded = ok<{ path: string; projectId: string }>(
    await rig.route("seed_sample_workspace", {
      language: "ja",
      aiPolicy: mocks.aiPolicy,
    }),
  );
  ok(await rig.route("open_workspace", { path: seeded.path }));
  mocks.workspace = seeded;
  // Let applyPlan compute the append key against the same siblings as Native.
  mocks.nodes = ok<{ rows: RootNode[] }>(
    await rig.route("db_execute", {
      sql: `SELECT id, project_id AS projectId, parent_id AS parentId,
                   node_type AS nodeType, sort_order AS sortOrder
              FROM tree_nodes WHERE project_id = ? AND parent_id IS NULL`,
      params: [seeded.projectId],
      method: "all",
    }),
  ).rows;
  const { applies, retry } = installRendererBridge(rig);
  const { setCurrentWorkspaceIdentity } = await renderer(
    "@/runtime/workspaceIdentity",
  );
  setCurrentWorkspaceIdentity({ path: seeded.path, openRevision: 1 });

  const { publishCurrentProjectId } = await renderer(
    "@/application/project/currentProjectAuthority",
  );
  publishCurrentProjectId(seeded.projectId);

  // This loads the real applyPlan and createCanonicalWriteContext transitively.
  const { runAiTreeGeneration } = await renderer(
    "@/features/tree/aiScaffold/runAiTreeGeneration",
  );
  const { createdIds } = await runAiTreeGeneration({
    mode: "scaffold",
    rootRef: null,
    instruction: "Opening",
    withSynopsis: false,
  }).finally(() => {
    // The renderer throws on refusal; retain the original Main envelope.
    for (const envelope of applies) {
      expect(envelope.ok, JSON.stringify(envelope)).toBe(true);
    }
  });
  expect(applies).toHaveLength(1);
  expect(createdIds).toHaveLength(1);
  const [sceneId] = createdIds;
  expect(ok(applies[0])).toMatchObject({
    versions: [{ id: sceneId, version: expect.any(Number) }],
    changeEventUid: expect.stringMatching(/.+/),
    maintenanceTransactionId: expect.stringMatching(/.+/),
    undoJournalId: expect.stringMatching(/.+/),
  });
  // 同一の要求は同じ受領を返し、行を増やさない。
  expect(ok(await retry())).toEqual(ok(applies[0]));
  const result = ok<{ rows: { id: string }[] }>(
    await rig.route("db_execute", {
      sql: "SELECT id FROM tree_nodes WHERE project_id = ? AND id = ? AND node_type = 'scene'",
      params: [seeded.projectId, sceneId],
      method: "all",
    }),
  );
  expect(result.rows).toEqual([{ id: sceneId }]);
});
