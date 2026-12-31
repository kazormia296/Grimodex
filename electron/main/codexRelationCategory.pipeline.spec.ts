// @vitest-environment happy-dom
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { afterAll, expect, it, vi } from "vitest";

import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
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
  flushStrict: vi.fn(async () => {}),
}));
vi.mock("@/features/layout/multiwindow/panelWindow", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  isPanelWindow: () => false,
  getPanelWindowHandle: async () => null,
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleEventIndex: vi.fn(),
  scheduleCodexIndex: vi.fn(),
  scheduleSceneIndex: vi.fn(),
}));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    error: mocks.toastError,
    warning: mocks.toastWarning,
    success: vi.fn(),
    info: vi.fn(),
  }),
}));

const ADDON = path.join(
  path.resolve(__dirname, "..", ".."),
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const { Backend } = createRequire(import.meta.url)(ADDON) as {
  Backend: new (appData: string) => NapiBackendLike;
};

let backend: NapiBackendLike | undefined;
let root: string | undefined;

afterAll(async () => {
  vi.unstubAllGlobals();
  if (backend) {
    const wire = await backend.shutdownWorkspaceLifecycle!();
    expect(JSON.parse(wire).status).toBe("closed");
  }
  if (root) rmSync(root, { recursive: true, force: true });
});

// `tsc -p electron/tsconfig.json` が renderer の木を型検査しないよう、指定子は
// リテラルにしない。
function renderer<T>(specifier: string): Promise<T> {
  return import(/* @vite-ignore */ specifier) as Promise<T>;
}

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(`expected ok, got: ${envelope.error}`);
  return envelope.value as T;
}

it("実際の画面用 API から関係の分類と主体を保存し、別の窓で読める", async () => {
  type Route = (
    cmd: string,
    args?: Record<string, unknown>,
  ) => Promise<Envelope>;
  root = mkdtempSync(path.join(os.tmpdir(), "grimodex-relation-category-"));
  const appData = path.join(realpathSync(root), "app-data");
  mkdirSync(appData, { recursive: true });
  backend = new Backend(appData);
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
  const fromWindow = (id: number): Route => {
    const sender = { id, isDestroyed: () => false, once: () => undefined };
    return (cmd, args = {}) => handler({ sender }, cmd, args);
  };
  const route = fromWindow(7);
  const otherWindow = fromWindow(8);
  vi.stubGlobal("grimodex", { listen: () => () => {}, invoke: route });
  const seeded = ok<{ path: string; projectId: string }>(
    await route("seed_sample_workspace", {
      language: "ja",
      aiPolicy:
        '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
    }),
  );
  const { projectId } = seeded;
  const workspacePath = seeded.path;
  ok(await route("open_workspace", { path: workspacePath }));
  const { setCurrentWorkspaceIdentity } = await renderer<{
    setCurrentWorkspaceIdentity(identity: {
      path: string;
      openRevision: number;
    }): void;
  }>("@/runtime/workspaceIdentity");
  setCurrentWorkspaceIdentity({ path: workspacePath, openRevision: 1 });
  const { publishCurrentProjectId } = await renderer<{
    publishCurrentProjectId(projectId: string | null): void;
  }>("@/application/project/currentProjectAuthority");
  publishCurrentProjectId(projectId);

  const { createCanonicalWriteContext } = await renderer<{
    createCanonicalWriteContext(): Record<string, unknown>;
  }>("@/features/native-writes/writeContext");
  const api = await renderer<{
    createCodexRelation(
      input: Record<string, string>,
    ): Promise<{ id: string; version: number }>;
    setCodexRelationCategories(
      projectId: string,
      source: "human" | "ai",
      items: { id: string; baseVersion: number; category: string | null }[],
      options?: { writeContext: Record<string, unknown> },
    ): Promise<unknown>;
  }>("@/features/codex/codexRelationApi");
  const read = async (sql: string, params: string[]) =>
    ok<{ rows: Record<string, unknown>[] }>(
      await otherWindow("db_execute", { sql, params, method: "all" }),
    ).rows;
  const entries = await read(
    "SELECT id FROM codex_entries WHERE project_id=? ORDER BY id LIMIT 2",
    [projectId],
  );
  const { id, version } = await api.createCodexRelation({
    projectId,
    fromCodexId: String(entries[0].id),
    toCodexId: String(entries[1].id),
    label: "分類用の関係",
    relationType: "custom",
  });
  const items = [{ id, baseVersion: version, category: " か\u3099くせい " }];
  const options = { writeContext: createCanonicalWriteContext() };
  const apply = () =>
    api.setCodexRelationCategories(projectId, "ai", items, options);
  const applied = { appliedIds: [id], skippedIds: [] };
  expect(await apply()).toEqual(applied);
  expect(await apply()).toEqual(applied);
  const row = () =>
    read(
      "SELECT category, category_source, version FROM codex_relations WHERE project_id=? AND id=?",
      [projectId, id],
    );
  expect(await row()).toEqual([
    { category: "がくせい", category_source: "ai", version },
  ]);
  expect(
    await api.setCodexRelationCategories(projectId, "human", items),
  ).toEqual(applied);
  expect(await api.setCodexRelationCategories(projectId, "ai", items)).toEqual({
    appliedIds: [],
    skippedIds: [id],
  });
  expect(await row()).toEqual([
    { category: "がくせい", category_source: "human", version },
  ]);
  const notifications = await read(
    "SELECT entity_id FROM change_events WHERE project_id=? AND entity_id=? AND domain='codex' AND op_type='relation.update'",
    [projectId, id],
  );
  expect(notifications).toHaveLength(2);
}, 60000);
