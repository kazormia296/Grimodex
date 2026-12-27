// 場面を削除して取り消した後や、作品を控えから戻した後も、場面の範囲を保存し直せることを、
// renderer の削除・取り消し・復元の口、実 router・実 gate・実 Native で確かめる。
//
// 実 addon が要るので `vitest.electron-native.config.ts` だけが走らせる。
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";

const projectId = "default-project";
const sessionId = "scene-scope-continuity";

type Handler = (
  event: unknown,
  command: string,
  args: unknown,
) => Promise<Envelope>;
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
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
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: Handler) =>
      mocks.handlers.set(channel, handler),
    on: vi.fn(),
  },
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: () => undefined,
}));
vi.mock("@/features/layout/multiwindow/panelWindow", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  isPanelWindow: () => false,
  getPanelWindowHandle: async () => null,
}));
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: () => sessionId,
  isRecorderEnabled: () => false,
  recordChangeEvent: vi.fn(),
  acquireTimelapseReplacementFence: () => ({
    commit: vi.fn(),
    release: vi.fn(),
  }),
  flushStrict: vi.fn(async () => {}),
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleChatIndex: vi.fn(),
  scheduleCodexIndex: vi.fn(),
  scheduleSceneIndex: vi.fn(),
}));
vi.mock("@/features/ime/scheduler", () => ({
  scheduleImeExportRefresh: vi.fn(),
}));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    error: mocks.toastError,
    warning: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
  }),
}));

// Electron の型検査には DOM と renderer の別名解決がない。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderer(specifier: string): Promise<Record<string, any>> {
  return import(/* @vite-ignore */ specifier);
}

let root: string;
let workspacePath: string;
let backend: NapiBackendLike | undefined;
let route: (
  command: string,
  args: Record<string, unknown>,
) => Promise<Envelope>;
let history: () => { clear(): void; undo(): Promise<void> };
let tree: () => {
  loadTree(projectId: string, openRevision: number): Promise<void>;
  deleteNode(id: string): Promise<boolean>;
};

function ok<T>(result: Envelope): T {
  if (!result.ok) throw new Error(result.error);
  return result.value as T;
}

beforeAll(async () => {
  root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "grimodex-scope-continuity-")),
  );
  const appData = path.join(root, "app-data");
  mkdirSync(appData);
  const { Backend } = createRequire(import.meta.url)(
    "../native/grimodex-node/grimodex-node.node",
  ) as { Backend: new (appData: string) => NapiBackendLike };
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
  const handler = mocks.handlers.get(IPC.invoke);
  if (!handler) throw new Error("invoke が未登録です");
  const event = {
    sender: { id: 7, isDestroyed: () => false, once: () => undefined },
  };
  route = (command, args = {}) => handler(event, command, args);
  workspacePath = path.join(root, "workspace");
  ok(await route("open_workspace", { path: workspacePath }));
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { grimodex: { invoke: route } }),
  );
  const { default: i18next } = await import("i18next");
  await i18next.init({ lng: "ja", fallbackLng: false, resources: {} });

  const { setCurrentWorkspaceIdentity } = await renderer(
    "@/runtime/workspaceIdentity",
  );
  const { setCurrentRuntimeProjectId } = await renderer(
    "@/runtime/projectIdentity",
  );
  const { publishCurrentProjectId } = await renderer(
    "@/application/project/currentProjectAuthority",
  );
  const { useProjectStore } = await renderer("@/features/project/projectStore");
  setCurrentWorkspaceIdentity({ path: workspacePath, openRevision: 1 });
  publishCurrentProjectId(projectId);
  setCurrentRuntimeProjectId(projectId);
  useProjectStore.setState({ currentProjectId: projectId });

  const { registerDeleteConfirmGate } = await renderer(
    "@/features/tree/deleteConfirmGate",
  );
  registerDeleteConfirmGate(async () => true);
  const { useGlobalHistoryStore } = await renderer(
    "@/store/globalHistoryStore",
  );
  const { useTreeStore } = await renderer("@/features/tree/treeStore");
  history = useGlobalHistoryStore.getState;
  tree = useTreeStore.getState;
});

afterEach(() => {
  expect(mocks.toastError).not.toHaveBeenCalled();
});

afterAll(async () => {
  vi.unstubAllGlobals();
  if (backend) {
    const wire = await backend.shutdownWorkspaceLifecycle!();
    expect(JSON.parse(wire).status).toBe("closed");
  }
  if (root) rmSync(root, { recursive: true, force: true });
});

async function createScene(title: string): Promise<string> {
  const { createNode } = await renderer("@/features/tree/api");
  const id = crypto.randomUUID();
  await createNode({
    id,
    projectId,
    nodeType: "scene",
    title,
    sortOrder: `n${id}`,
  });
  await tree().loadTree(projectId, 1);
  return id;
}

interface SceneScope {
  binding: {
    version: number;
    schemaVersion: number;
    queryIdentity: Record<string, unknown>;
    materialConstraint: unknown;
    knowledgeHolder: unknown;
    audience: unknown;
  };
}

async function readScope(sceneId: string): Promise<SceneScope> {
  return ok<SceneScope>(
    await route("narrative_scene_scope_read", {
      expectedWorkspacePath: workspacePath,
      projectId,
      sceneId,
    }),
  );
}

/** 今の版を土台にして範囲を保存し、版が進むことを確かめる。 */
async function saveScope(sceneId: string): Promise<void> {
  const { binding } = await readScope(sceneId);
  const unresolved = { kind: "unresolved", reason: "legacy-axis-unknown" };
  ok(
    await route("narrative_scene_scope_update", {
      expectedWorkspacePath: workspacePath,
      payload: {
        projectId,
        sceneId,
        requestId: crypto.randomUUID(),
        sessionId,
        eventUid: crypto.randomUUID(),
        baseVersion: binding.version,
        updatedAt: new Date().toISOString(),
        scope: {
          schemaVersion: binding.schemaVersion,
          compatibilityMarker: "unknown",
          queryIdentity: {
            ...binding.queryIdentity,
            timeline: unresolved,
            worldline: unresolved,
            narrativeLayer: unresolved,
          },
          materialConstraint: binding.materialConstraint,
          knowledgeHolder: binding.knowledgeHolder,
          audience: binding.audience,
        },
      },
    }),
  );
  expect((await readScope(sceneId)).binding.version).toBeGreaterThan(
    binding.version,
  );
}

async function sceneIds(id: string): Promise<{ id: string }[]> {
  return ok<{ rows: { id: string }[] }>(
    await route("db_execute", {
      sql: "SELECT id FROM tree_nodes WHERE id = ?",
      params: [id],
      method: "all",
    }),
  ).rows;
}

async function deleteAndUndo(id: string): Promise<void> {
  expect(await tree().deleteNode(id)).toBe(true);
  expect(await sceneIds(id)).toEqual([]);
  await history().undo();
  expect(await sceneIds(id)).toEqual([{ id }]);
}

it("削除して取り消した場面の範囲を、続けて保存し直せる", async () => {
  const id = await createScene("削除して取り消す場面");
  await saveScope(id);
  await deleteAndUndo(id);
  await saveScope(id);
  await deleteAndUndo(id);
  await saveScope(id);
});

it("作品の控えから戻した後も、場面の範囲を保存し直せる", async () => {
  const { createProjectSnapshot, restoreProjectSnapshot } = await renderer(
    "@/features/revision/projectSnapshotApi",
  );
  const kept = await createScene("控えの後に編集する場面");
  const removed = await createScene("控えの後に削除する場面");
  await saveScope(kept);
  await saveScope(removed);
  const name = "範囲の控え";
  const snapshot = await createProjectSnapshot({ name });
  await saveScope(kept);
  expect(await tree().deleteNode(removed)).toBe(true);

  await restoreProjectSnapshot(snapshot.id, name);
  history().clear();
  await tree().loadTree(projectId, 1);
  expect(await sceneIds(removed)).toEqual([{ id: removed }]);
  await saveScope(kept);
  await saveScope(removed);
  await deleteAndUndo(removed);
  await saveScope(removed);
});
