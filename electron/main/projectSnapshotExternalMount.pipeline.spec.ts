// @vitest-environment happy-dom
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";

/**
 * プロジェクトスナップショットの復元を、renderer の処理から IPC、Main、Native まで
 * 通す。外部フォルダは実 file を使う。
 */
const projectId = "default-project";
const sessionId = "snapshot-external-mount";

type Handler = (
  event: unknown,
  command: string,
  args: unknown,
) => Promise<Envelope>;
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  toastError: vi.fn(),
  userData: "",
}));

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => mocks.userData,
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
let folder: string;
let workspacePath: string;
let backend: NapiBackendLike | undefined;
let disposeMount: (() => void) | undefined;

function ok<T>(result: Envelope): T {
  if (!result.ok) throw new Error(result.error);
  return result.value as T;
}

/** 作業場と作品を開いた状態の renderer。 */
async function loadRenderer() {
  const openRevision = 1;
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
  setCurrentWorkspaceIdentity({ path: workspacePath, openRevision });
  publishCurrentProjectId(projectId);
  setCurrentRuntimeProjectId(projectId);
  useProjectStore.setState({ currentProjectId: projectId });
  return {
    mount: await renderer("@/features/external-mount/mountManager"),
    snapshots: await renderer("@/features/revision/projectSnapshotApi"),
    tree: await renderer("@/features/tree/api"),
    scope: { projectId, workspaceOpenRevision: openRevision },
  };
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "grimodex-snapfs-")));
  mocks.userData = path.join(root, "app-data");
  folder = path.join(root, "novel");
  workspacePath = path.join(root, "workspace");
  mkdirSync(mocks.userData);
  mkdirSync(folder);
  const { Backend } = createRequire(import.meta.url)(
    "../native/grimodex-node/grimodex-node.node",
  ) as { Backend: new (appData: string) => NapiBackendLike };
  backend = new Backend(mocks.userData);
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const { createExternalMountManager } = await import("./externalMount.js");
  const { getDefaultProfileDataGuard } =
    await import("./profileDataGuardDefault.js");
  const { IPC } = await import("../shared/ipcContract.js");
  const gate = await createProfileEgressGate(backend);
  registerEventBus(backend, undefined, gate);
  const mount = createExternalMountManager(() => undefined, {
    profileDataGuard: getDefaultProfileDataGuard(),
    isProfileRestricted: () => gate.restricted || gate.unavailable,
  });
  disposeMount = () => mount.disposeAll();
  registerIpcRouter(
    backend,
    mount.handlers as never,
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
  const route = (command: string, args: Record<string, unknown> = {}) =>
    handler(event, command, args);
  ok(await route("open_workspace", { path: workspacePath }));
  // happy-dom の window は globalThis なので、DOM を残したまま IPC だけを差し込む。
  vi.stubGlobal("grimodex", { invoke: route });
  const { default: i18next } = await import("i18next");
  await i18next.init({ lng: "ja", fallbackLng: false, resources: {} });
});

afterAll(async () => {
  disposeMount?.();
  vi.unstubAllGlobals();
  if (backend) {
    const wire = await backend.shutdownWorkspaceLifecycle!();
    expect(JSON.parse(wire).status).toBe("closed");
  }
  if (root) rmSync(root, { recursive: true, force: true });
});

interface Scene {
  id: string;
  nodeType: string;
  sourceUri: string | null;
  archivedAt: string | null;
}

it("復元した後、本文が変わる場面と file が無い場面は、結び付きを持たずに復元した本文を持つ", async () => {
  const file = (name: string) => path.join(folder, name);
  writeFileSync(file("a.md"), "alpha one\n");
  writeFileSync(file("b.md"), "beta\n");
  writeFileSync(file("c.md"), "gamma\n");

  const app = await loadRenderer();
  await app.mount.addExternalMount(folder, "novel");
  const allNodes = async () =>
    (await app.tree.listAllNodes(projectId)) as Scene[];
  const body = async (id: string) =>
    (await app.tree.loadSceneContent(id)) as string;
  const before = (await allNodes()).filter(
    (node) => node.nodeType === "scene" && node.sourceUri,
  );
  const idOf = (name: string) => {
    const scene = before.find((node) => node.sourceUri!.endsWith(`/${name}`));
    expect(scene, name).toBeDefined();
    return scene!.id;
  };
  const [a, b, c] = ["a.md", "b.md", "c.md"].map(idOf);
  const { id: snapshotId } = await app.snapshots.createProjectSnapshot({
    name: "external",
  });

  // 外で a.md を書き換え、c.md を削除して、外部フォルダの内容を取り込む。
  writeFileSync(file("a.md"), "alpha two\n");
  rmSync(file("c.md"));
  await app.mount.initializeExternalMounts(app.scope);
  expect(await body(a)).toContain("alpha two");
  expect((await allNodes()).find((node) => node.id === c)?.archivedAt).toEqual(
    expect.any(String),
  );

  // 本文が変わる a.md と、一覧に出てくる c.md の 2 件が、確認と結果の件数になる。
  const { fullRestoreScopeSet } = await renderer(
    "@/features/revision/projectSnapshotScopes",
  );
  const detached = { kind: "external_scene_detached", count: 2 };
  const preview = await app.snapshots.previewProjectSnapshotRestoreLoss(
    snapshotId,
    fullRestoreScopeSet(),
  );
  expect(preview.lossNotices).toContainEqual(detached);
  const result = await app.snapshots.restoreProjectSnapshot(
    snapshotId,
    "external",
  );
  expect(result.dropped).toContainEqual(detached);

  const nodes = await allNodes();
  const node = (id: string) => nodes.find((entry) => entry.id === id)!;
  const linked = (name: string) =>
    nodes.filter((entry) => entry.sourceUri?.endsWith(`/${name}`));

  expect(node(a)).toMatchObject({ sourceUri: null, archivedAt: null });
  expect(await body(a)).toContain("alpha one");

  expect(linked("b.md").map((entry) => entry.id)).toEqual([b]);

  expect(node(c)).toMatchObject({ sourceUri: null, archivedAt: null });
  expect(await body(c)).toContain("gamma");

  expect(linked(".mount")).toHaveLength(1);
  expect(readFileSync(file("a.md"), "utf8")).toBe("alpha two\n");
  expect(readFileSync(file("b.md"), "utf8")).toBe("beta\n");
  expect(mocks.toastError).not.toHaveBeenCalled();
});
