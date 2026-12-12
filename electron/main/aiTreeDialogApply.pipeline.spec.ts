import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { afterAll, expect, it, vi } from "vitest";

import type { setCurrentWorkspaceIdentity } from "../../src/runtime/workspaceIdentity.js";
import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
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
  "@/features/native-writes/writeContext": {
    createCanonicalWriteContext(
      origin: "ai-apply",
      lineage: undefined,
      requestId: string,
      options: {
        authorityRoute: "interactive-agent-command";
        provenance: { requestId: string; traceId: string };
      },
    ): {
      sessionId: string;
      eventUid: string;
      origin: string;
      authorityRoute: string;
      caller: string;
      controls: readonly string[];
      provenance: unknown;
      writesAuthorityProtectedField: boolean;
    };
  };
}

function renderer<K extends keyof RendererModules>(
  specifier: K,
): Promise<RendererModules[K]> {
  return import(/* @vite-ignore */ specifier) as Promise<RendererModules[K]>;
}

function installRendererBridge(rig: Rig): void {
  (globalThis as Record<string, unknown>).window = {
    grimodex: { invoke: rig.route },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  };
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
      aiPolicy:
        '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
    }),
  );
  ok(await rig.route("open_workspace", { path: seeded.path }));
  installRendererBridge(rig);
  const { setCurrentWorkspaceIdentity } = await renderer(
    "@/runtime/workspaceIdentity",
  );
  setCurrentWorkspaceIdentity({ path: seeded.path, openRevision: 1 });

  const { createCanonicalWriteContext } = await renderer(
    "@/features/native-writes/writeContext",
  );
  const requestId = "dialog-request";
  const traceId = "dialog-trace";
  const context = createCanonicalWriteContext(
    "ai-apply",
    undefined,
    requestId,
    {
      authorityRoute: "interactive-agent-command",
      provenance: { requestId, traceId },
    },
  );
  const sceneId = "dialog-scene";
  const scene = { tempId: "tmp:scene", nodeType: "scene", title: "Opening" };
  const payload = {
    requestId,
    projectId: seeded.projectId,
    sessionId: context.sessionId,
    surface: "in-app-agent",
    kind: "scaffold",
    updatedAt: new Date().toISOString(),
    model: "test-model",
    traceId,
    creates: [
      {
        ...scene,
        id: sceneId,
        parentId: null,
        sortOrder: "a0",
        synopsis: null,
      },
    ],
    updates: [],
    ops: [{ op: "create", ...scene, parentRef: null }],
    redo: false,
    originalTransactionId: null,
    undoJournalId: null,
    eventUid: context.eventUid,
    origin: context.origin,
    authorityRoute: context.authorityRoute,
    caller: context.caller,
    controls: context.controls,
    provenance: context.provenance,
    writesAuthorityProtectedField: context.writesAuthorityProtectedField,
  };

  const envelope = await rig.route("ai_tree_plan_apply", { payload });
  expect(envelope.ok, JSON.stringify(envelope)).toBe(true);
  expect(ok(envelope)).toMatchObject({
    versions: [{ id: sceneId, version: expect.any(Number) }],
    changeEventUid: expect.stringMatching(/.+/),
    maintenanceTransactionId: expect.stringMatching(/.+/),
    undoJournalId: expect.stringMatching(/.+/),
  });
  const result = ok<{ rows: { id: string }[] }>(
    await rig.route("db_execute", {
      sql: "SELECT id FROM tree_nodes WHERE project_id = ? AND id = ? AND node_type = 'scene'",
      params: [seeded.projectId, sceneId],
      method: "all",
    }),
  );
  expect(result.rows).toEqual([{ id: sceneId }]);
});
