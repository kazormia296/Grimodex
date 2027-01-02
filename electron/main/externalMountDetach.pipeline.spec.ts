// @vitest-environment happy-dom
// 外部フォルダの解除を、実の main（router・gate・ExternalMountManager）と実の
// N-API で往復させる。画面の側は `window.grimodex.invoke` を Main の
// `grim:invoke` につなぎ、`addExternalMount`・`persistSceneBody`・
// `removeExternalMount` をそのまま呼ぶ。ファイルは一時フォルダの実物を読み書きする。
//
// 実の addon が要るので `vitest.electron-native.config.ts` だけが流す。
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { Schema } from "@tiptap/pm/model";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  userData: "",
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: (name: string) =>
      name === "userData" ? mocks.userData : os.tmpdir(),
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
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/features/timelapse/recorder", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getRecorderSessionId: vi.fn(() => "t-session"),
  isRecorderEnabled: vi.fn(() => false),
  recordChangeEvent: vi.fn(),
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleChatIndex: vi.fn(),
  scheduleSceneIndex: vi.fn(),
  cancelSceneIndex: vi.fn(),
  scheduleCodexIndex: vi.fn(),
  cancelCodexIndex: vi.fn(),
}));

// 画面側の module は `@` の別名で読む。型は読み込んだ側で使う分だけを書く。
const load = <T>(specifier: string) =>
  import(/* @vite-ignore */ specifier) as Promise<T>;

const ADDON = path.join(
  path.resolve(__dirname, "..", ".."),
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const require = createRequire(import.meta.url);
const { Backend: NativeBackend } = require(ADDON) as {
  Backend: new (appData: string) => NapiBackendLike;
};

interface Renderer {
  mount: {
    addExternalMount: (path: string, label?: string) => Promise<void>;
    removeExternalMount: (rootId: string) => Promise<void>;
    initializeExternalMounts: () => Promise<void>;
  };
  writeBack: {
    flushWriteBacksForScenes: (sceneIds: readonly string[]) => Promise<void>;
    hasPendingWriteBack: (sceneId: string) => boolean;
    _resetWriteBackTimers: () => void;
  };
  store: {
    useExternalRootStore: {
      getState: () => {
        roots: Array<{ id: string; label: string }>;
        missingRoots: Array<{ id: string }>;
      };
    };
  };
  tree: {
    loadSceneFull: (
      id: string,
    ) => Promise<{ unplacedBeatsDoc: string; version: number }>;
    createNode: (data: Record<string, unknown>) => Promise<unknown>;
    updateNode: (id: string, data: Record<string, unknown>) => Promise<unknown>;
    deleteNode: (id: string, projectId: string) => Promise<unknown>;
  };
  body: {
    persistSceneBody: (
      id: string,
      doc: unknown,
      options: Record<string, unknown>,
    ) => Promise<{ contentJson: string }>;
  };
  settings: {
    getProjectSetting: (
      projectId: string,
      key: string,
    ) => Promise<string | null>;
  };
  i18n: { default: { t: (key: string) => string } };
  quiescence: {
    flushQuiescenceProviderStage: (stage: string) => Promise<void>;
  };
}

interface NodeRow {
  id: string;
  node_type: string;
  parent_id: string | null;
  source_uri: string | null;
  source_mtime: string | null;
  archived_at: string | null;
  content: string;
}

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(`expected ok, got: ${envelope.error}`);
  return envelope.value as T;
}

const roots: string[] = [];
const disposers: Array<() => Promise<void>> = [];
let renderer: Renderer;
let route: (cmd: string, args?: Record<string, unknown>) => Promise<Envelope>;
let projectId: string;
let tmp: string;

beforeAll(async () => {
  tmp = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "grimodex-mount-detach-")),
  );
  roots.push(tmp);
  const appData = path.join(tmp, "app-data");
  mkdirSync(appData);
  mocks.userData = appData;

  const backend = new NativeBackend(appData);
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const { createExternalMountManager } = await import("./externalMount.js");
  const { getDefaultProfileDataGuard } =
    await import("./profileDataGuardDefault.js");
  const { IPC } = await import("../shared/ipcContract.js");
  const gate = await createProfileEgressGate(backend);
  registerEventBus(backend, undefined, gate);
  // 監視の通知は画面へ配らない（この試験は画面の操作だけを流す）。
  const external = createExternalMountManager(() => undefined, {
    profileDataGuard: getDefaultProfileDataGuard(),
    isProfileRestricted: () => gate.restricted || gate.unavailable,
  });
  disposers.push(async () => {
    await external.disposeAll();
    const wire = await backend.shutdownWorkspaceLifecycle!();
    expect(JSON.parse(wire).status).toBe("closed");
  });
  registerIpcRouter(
    backend,
    external.handlers as never,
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
  route = (cmd, args = {}) => handler(event, cmd, args);

  const seeded = ok<{ path: string; projectId: string }>(
    await route("seed_sample_workspace", {
      language: "ja",
      aiPolicy:
        '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
    }),
  );
  ok(await route("open_workspace", { path: seeded.path }));
  projectId = seeded.projectId;
  vi.stubGlobal("grimodex", { invoke: route });
  const { setCurrentWorkspaceIdentity } = await load<{
    setCurrentWorkspaceIdentity: (identity: unknown) => void;
  }>("@/runtime/workspaceIdentity");
  setCurrentWorkspaceIdentity({ path: seeded.path, openRevision: 1 });
  const { publishCurrentProjectId } = await load<{
    publishCurrentProjectId: (id: string) => void;
  }>("@/application/project/currentProjectAuthority");
  publishCurrentProjectId(projectId);

  renderer = {
    mount: await load("@/features/external-mount/mountManager"),
    writeBack: await load("@/features/external-mount/writeBack"),
    store: await load("@/features/external-mount/externalRootStore"),
    tree: await load("@/features/tree/api"),
    body: await load("@/features/editor/persistSceneBody"),
    settings: await load("@/features/settings/api"),
    i18n: await load("@/lib/i18n"),
    quiescence: await load("@/lib/quiescenceProviders"),
  };
});

beforeEach(() => {
  vi.clearAllMocks();
});

afterAll(async () => {
  renderer?.writeBack._resetWriteBackTimers();
  // 保存の後の言及の走査を待ってから閉じる。
  await renderer?.quiescence.flushQuiescenceProviderStage("scoped-mutations");
  vi.unstubAllGlobals();
  for (const dispose of disposers) await dispose();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const schema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: { content: "text*", toDOM: () => ["p", 0] },
    text: {},
  },
});
const body = (text: string) =>
  schema.nodeFromJSON({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

async function node(id: string): Promise<NodeRow> {
  const { rows } = ok<{ rows: NodeRow[] }>(
    await route("db_execute", {
      sql: `SELECT id, node_type, parent_id, source_uri, source_mtime,
                   archived_at, content
              FROM tree_nodes WHERE id = ?`,
      params: [id],
      method: "all",
    }),
  );
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

/** `note.md` を 1 つ持つフォルダを作ってつなぐ。 */
async function mountFolder(name: string) {
  const folder = path.join(tmp, name);
  mkdirSync(folder);
  const file = path.join(folder, "note.md");
  writeFileSync(file, "はじめの本文\n");
  await renderer.mount.addExternalMount(folder, name);
  const root = renderer.store.useExternalRootStore
    .getState()
    .roots.find((r) => r.label === name);
  expect(root).toBeDefined();
  const rootId = root!.id;
  const sceneUri = `external-root://${rootId}/note.md`;
  const { rows } = ok<{ rows: Array<{ id: string }> }>(
    await route("db_execute", {
      sql: "SELECT id FROM tree_nodes WHERE source_uri = ?",
      params: [sceneUri],
      method: "all",
    }),
  );
  expect(rows).toHaveLength(1);
  const sceneId = rows[0]!.id;
  const folderId = (await node(sceneId)).parent_id!;
  const folderUri = `external-root://${rootId}/.mount`;
  expect((await node(folderId)).source_uri).toBe(folderUri);
  // つないだ時の通知は、解除の確認に数えない。
  mocks.toast.success.mockClear();
  return { folder, file, rootId, sceneId, sceneUri, folderId, folderUri };
}

/** editor の自動保存と同じ形で本文を保存する。 */
async function editScene(sceneId: string, text: string): Promise<string> {
  const row = await renderer.tree.loadSceneFull(sceneId);
  const saved = await renderer.body.persistSceneBody(sceneId, body(text), {
    baseVersion: row.version,
    unplacedBeatsDoc: row.unplacedBeatsDoc,
    writer: "editor-autosave",
  });
  return saved.contentJson;
}

/** 設定・画面の store・main の登録の 3 か所を読む。 */
async function registration(rootId: string) {
  const raw = await renderer.settings.getProjectSetting(
    projectId,
    "external.roots",
  );
  const saved = JSON.parse(raw ?? "[]") as Array<{ id: string }>;
  return {
    setting: saved.some((r) => r.id === rootId),
    store: renderer.store.useExternalRootStore
      .getState()
      .roots.some((r) => r.id === rootId),
    main: (await route("external_mount_scan", { rootId })).ok,
  };
}
const REGISTERED = { setting: true, store: true, main: true };
const UNREGISTERED = { setting: false, store: false, main: false };

it("解除した後の場面は本文を保った普通の場面になり、ファイルは書き出した内容のまま残る", async () => {
  const m = await mountFolder("detach-after-write");
  expect(await registration(m.rootId)).toEqual(REGISTERED);

  const content = await editScene(m.sceneId, "書き直した本文");
  await renderer.writeBack.flushWriteBacksForScenes([m.sceneId]);
  const written = readFileSync(m.file, "utf8");
  expect(written).toContain("書き直した本文");

  await renderer.mount.removeExternalMount(m.rootId);

  expect(mocks.toast.error).not.toHaveBeenCalled();
  expect(mocks.toast.success).toHaveBeenCalledWith(
    renderer.i18n.default.t("externalMount.toast.removed"),
  );
  expect(await node(m.sceneId)).toMatchObject({
    node_type: "scene",
    parent_id: m.folderId,
    source_uri: null,
    source_mtime: null,
    archived_at: null,
    content,
  });
  expect((await node(m.folderId)).source_uri).toBeNull();
  expect(await registration(m.rootId)).toEqual(UNREGISTERED);
  expect(readFileSync(m.file, "utf8")).toBe(written);

  // 解除の後の保存は DB だけに入る。
  const later = await editScene(m.sceneId, "解除の後の本文");
  expect(renderer.writeBack.hasPendingWriteBack(m.sceneId)).toBe(false);
  expect((await node(m.sceneId)).content).toBe(later);
  expect(readFileSync(m.file, "utf8")).toBe(written);
});

it("ファイルへ書き出せない間は解除せず、登録・場面・本文が残る", async () => {
  const m = await mountFolder("detach-read-only");

  // 書き出しは同じフォルダの一時ファイルを経るので、フォルダを読み取り専用にする。
  let content: string;
  chmodSync(m.folder, 0o555);
  try {
    content = await editScene(m.sceneId, "書き出し前の本文");
    await renderer.mount.removeExternalMount(m.rootId);

    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(mocks.toast.error).toHaveBeenCalledWith(
      renderer.i18n.default.t("externalMount.toast.unsavedScenes"),
    );
    expect(renderer.writeBack.hasPendingWriteBack(m.sceneId)).toBe(true);
    expect(await registration(m.rootId)).toEqual(REGISTERED);
    expect(await node(m.sceneId)).toMatchObject({
      node_type: "scene",
      parent_id: m.folderId,
      source_uri: m.sceneUri,
      archived_at: null,
      content,
    });
    expect((await node(m.folderId)).source_uri).toBe(m.folderUri);
    expect(readFileSync(m.file, "utf8")).toBe("はじめの本文\n");
  } finally {
    chmodSync(m.folder, 0o755);
  }

  // 書けるようになると、残した下書きを書き出してから解除する。
  await renderer.mount.removeExternalMount(m.rootId);
  expect(mocks.toast.success).toHaveBeenCalledWith(
    renderer.i18n.default.t("externalMount.toast.removed"),
  );
  expect(readFileSync(m.file, "utf8")).toContain("書き出し前の本文");
  expect(await node(m.sceneId)).toMatchObject({ source_uri: null, content });
  expect(await registration(m.rootId)).toEqual(UNREGISTERED);
});

it("監視中に場面を別の章へ移して印の章を削除した後も解除でき、移した先の順を保つ", async () => {
  const m = await mountFolder("detach-moved-scene");
  const content = await editScene(m.sceneId, "移す前の本文");
  await renderer.writeBack.flushWriteBacksForScenes([m.sceneId]);
  const written = readFileSync(m.file, "utf8");

  const [dest, before, after] = Array.from({ length: 3 }, () =>
    crypto.randomUUID(),
  );
  await renderer.tree.createNode({
    id: dest,
    projectId,
    nodeType: "folder",
    title: "移した先",
    sortOrder: "a5",
  });
  for (const [id, sortOrder] of [
    [before, "a1"],
    [after, "a3"],
  ]) {
    await renderer.tree.createNode({
      id,
      projectId,
      nodeType: "scene",
      parentId: dest,
      title: sortOrder,
      sortOrder,
    });
  }
  await renderer.tree.updateNode(m.sceneId, {
    parentId: dest,
    sortOrder: "a2",
  });
  await renderer.tree.deleteNode(m.folderId, projectId);
  const ids = async () =>
    ok<{ rows: Array<{ id: string }> }>(
      await route("db_execute", {
        sql: "SELECT id FROM tree_nodes WHERE project_id = ? ORDER BY id",
        params: [projectId],
        method: "all",
      }),
    ).rows.map((row) => row.id);
  const idsBefore = await ids();
  expect(idsBefore).not.toContain(m.folderId);

  await renderer.mount.removeExternalMount(m.rootId);

  expect(mocks.toast.error).not.toHaveBeenCalled();
  expect(mocks.toast.success).toHaveBeenCalledWith(
    renderer.i18n.default.t("externalMount.toast.removed"),
  );
  // 解除の間だけ使った章は残らない。
  expect(await ids()).toEqual(idsBefore);
  const { rows } = ok<{ rows: Array<{ id: string }> }>(
    await route("db_execute", {
      sql: "SELECT id FROM tree_nodes WHERE parent_id = ? ORDER BY sort_order",
      params: [dest],
      method: "all",
    }),
  );
  expect(rows.map((row) => row.id)).toEqual([before, m.sceneId, after]);
  expect(await node(m.sceneId)).toMatchObject({
    node_type: "scene",
    parent_id: dest,
    source_uri: null,
    source_mtime: null,
    archived_at: null,
    content,
  });
  expect(await registration(m.rootId)).toEqual(UNREGISTERED);
  expect(readFileSync(m.file, "utf8")).toBe(written);
});

it("起動時に登録できないフォルダは、本文を DB に残して解除し、ファイルに触れない", async () => {
  const m = await mountFolder("detach-missing-at-start");
  const original = readFileSync(m.file, "utf8");
  ok(await route("external_mount_unregister", { rootId: m.rootId }));
  const elsewhere = `${m.folder}-elsewhere`;
  renameSync(m.folder, elsewhere);
  // わざと起こす登録の不成立の log は、この呼出しの間だけ受けて中身を確かめる。
  const consoleError = vi
    .spyOn(console, "error")
    .mockImplementation(() => undefined);
  const consoleWarn = vi
    .spyOn(console, "warn")
    .mockImplementation(() => undefined);
  try {
    await renderer.mount.initializeExternalMounts();
    expect(consoleError.mock.calls).toEqual([
      [
        `[ExternalMount] register failed: ${m.folder}`,
        expect.stringContaining(`mount path is not a directory: ${m.folder}`),
      ],
    ]);
    expect(consoleWarn).not.toHaveBeenCalled();
  } finally {
    consoleError.mockRestore();
    consoleWarn.mockRestore();
  }
  expect(
    renderer.store.useExternalRootStore
      .getState()
      .missingRoots.map((r) => r.id),
  ).toContain(m.rootId);

  const content = await editScene(m.sceneId, "フォルダがない間の本文");
  expect(renderer.writeBack.hasPendingWriteBack(m.sceneId)).toBe(true);
  vi.clearAllMocks();

  await renderer.mount.removeExternalMount(m.rootId);

  expect(mocks.toast.error).not.toHaveBeenCalled();
  expect(renderer.writeBack.hasPendingWriteBack(m.sceneId)).toBe(false);
  expect(await node(m.sceneId)).toMatchObject({
    parent_id: m.folderId,
    source_uri: null,
    content,
  });
  expect(await registration(m.rootId)).toEqual(UNREGISTERED);
  expect(readFileSync(path.join(elsewhere, "note.md"), "utf8")).toBe(original);
  expect(existsSync(m.folder)).toBe(false);
});

it("監視中のフォルダの保管したシーンは、配置も書く patch で普通のシーンとして残せる", async () => {
  const m = await mountFolder("keep-archived-scene");
  const content = await editScene(m.sceneId, "残すシーンの本文");
  await renderer.writeBack.flushWriteBacksForScenes([m.sceneId]);
  const written = readFileSync(m.file, "utf8");
  await renderer.tree.updateNode(m.sceneId, {
    archivedAt: new Date().toISOString(),
  });
  const encoded = encodeURIComponent(m.sceneId);
  const sticky = ok<{ id: string }>(
    await route("editor_sticky_create", {
      payload: {
        projectId,
        documentKey: `tree:file:${encoded}`,
        body: "付箋の本文",
        paletteId: "default",
        colorSlot: 0,
        inlineOffset: 0,
        blockOffset: 0,
        zIndex: 0,
      },
    }),
  );
  const stickies = async (storage: "file" | "database") =>
    ok<Array<{ id: string; body: string }>>(
      await route("editor_sticky_list", {
        projectId,
        documentKey: `tree:${storage}:${encoded}`,
      }),
    );
  expect(await stickies("database")).toEqual([]);

  await renderer.tree.updateNode(m.sceneId, {
    parentId: null,
    sortOrder: "a7",
    archivedAt: null,
    sourceUri: null,
    sourceMtime: null,
  });

  expect(await node(m.sceneId)).toMatchObject({
    parent_id: null,
    source_uri: null,
    source_mtime: null,
    archived_at: null,
    content,
  });
  // 付箋は DB の本文の鍵で読める。
  expect(await stickies("database")).toMatchObject([
    { id: sticky.id, body: "付箋の本文" },
  ]);
  expect(await stickies("file")).toEqual([]);
  // フォルダの解除ではないので、印の章と登録は残る。
  expect((await node(m.folderId)).source_uri).toBe(m.folderUri);
  expect(await registration(m.rootId)).toEqual(REGISTERED);
  expect(readFileSync(m.file, "utf8")).toBe(written);
});

it("印の章でない行に sourceUri の null だけを送ると断り、行を保つ", async () => {
  const m = await mountFolder("bare-null-on-scene");
  const before = await node(m.sceneId);

  await expect(
    renderer.tree.updateNode(m.sceneId, { sourceUri: null }),
  ).rejects.toThrow("Invalid mount detach patch");

  expect(await node(m.sceneId)).toEqual(before);
  expect(await registration(m.rootId)).toEqual(REGISTERED);
});

it("印の章でない行では、配置の 5 欄のほかの形を断り、行と登録を保つ", async () => {
  const m = await mountFolder("refused-shapes");
  const before = await node(m.sceneId);
  const five = {
    parentId: null,
    sortOrder: "a7",
    archivedAt: null,
    sourceUri: null,
    sourceMtime: null,
  };
  const without = (key: keyof typeof five) =>
    Object.fromEntries(Object.entries(five).filter(([field]) => field !== key));

  for (const patch of [
    { ...five, title: "題" },
    without("parentId"),
    without("sortOrder"),
    without("archivedAt"),
    without("sourceMtime"),
  ]) {
    await expect(
      renderer.tree.updateNode(m.sceneId, patch),
      Object.keys(patch).join(),
    ).rejects.toThrow("Invalid mount detach patch");
  }
  await expect(
    renderer.tree.updateNode(m.sceneId, {
      archivedAt: null,
      sourceUri: null,
      sourceMtime: null,
    }),
  ).rejects.toThrow("Mount folder not found");

  // 版の指定は画面の updateNode では送れないので、IPC に直に送る。
  const { createCanonicalWriteContext } = await load<{
    createCanonicalWriteContext: () => Record<string, unknown>;
  }>("@/features/native-writes/writeContext");
  const { version } = await renderer.tree.loadSceneFull(m.sceneId);
  for (const versioned of [
    { bumpVersion: true },
    { bumpVersion: false, baseVersion: version },
    { bumpVersion: true, baseVersion: version },
  ]) {
    const envelope = await route("tree_node_patch", {
      payload: {
        ...createCanonicalWriteContext(),
        projectId,
        nodeId: m.sceneId,
        patch: five,
        updatedAt: new Date().toISOString(),
        ...versioned,
      },
    });
    expect(envelope).toMatchObject({
      ok: false,
      error: expect.stringContaining("Invalid mount detach patch"),
    });
  }

  expect(await node(m.sceneId)).toEqual(before);
  expect(await registration(m.rootId)).toEqual(REGISTERED);
});

it.each([
  ["archivedAt", "2026-12-24T01:00:00.000Z"],
  ["sourceMtime", "2026-12-24T01:00:00.000Z"],
  ["sourceUri", ""],
])(
  "配置の 5 欄で %s に値を入れた形を断り、行と登録を保つ",
  async (field, value) => {
    const m = await mountFolder(`refused-value-${field}`);
    const before = await node(m.sceneId);

    await expect(
      renderer.tree.updateNode(m.sceneId, {
        parentId: null,
        sortOrder: "a7",
        archivedAt: null,
        sourceUri: null,
        sourceMtime: null,
        [field]: value,
      }),
    ).rejects.toThrow("Invalid mount detach patch");

    expect(await node(m.sceneId)).toEqual(before);
    expect(await registration(m.rootId)).toEqual(REGISTERED);
  },
);
