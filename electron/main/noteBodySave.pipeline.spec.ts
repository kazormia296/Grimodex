// @vitest-environment happy-dom
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { getSchema } from "@tiptap/core";
import type { Node as ProseMirrorNode, Schema } from "@tiptap/pm/model";
import { Transform } from "@tiptap/pm/transform";
import StarterKit from "@tiptap/starter-kit";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import type { publishCurrentProjectId } from "../../src/application/project/currentProjectAuthority.js";
import type { AuthorshipMark } from "../../src/features/attribution/AuthorshipMark.js";
import type { ForeshadowSetupMark } from "../../src/features/foreshadow/marks/ForeshadowSetupMark.js";
import type { setCurrentWorkspaceIdentity } from "../../src/runtime/workspaceIdentity.js";
import {
  IPC,
  type Envelope,
  type NapiBackendLike,
} from "../shared/ipcContract.js";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  sender: { id: 7, isDestroyed: () => false, once: () => undefined },
}));

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => os.tmpdir(),
    getGPUFeatureStatus: () => ({}),
    isPackaged: false,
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
  ipcRenderer: {
    invoke: async (channel: string, ...args: unknown[]) =>
      dispatchToMain(channel, ...args),
    on: vi.fn(),
    send: vi.fn(),
  },
  contextBridge: {
    exposeInMainWorld: (name: string, value: unknown) => {
      vi.stubGlobal(name, value);
    },
  },
}));

vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: () => undefined,
}));
vi.mock("@/features/semantic-search/scheduler", async (original) => ({
  ...(await original<object>()),
  scheduleSceneIndex: vi.fn(),
}));
vi.mock("@/lib/editorAnalysisScheduler", async (original) => ({
  ...(await original<object>()),
  scheduleEditorAnalysisTask: vi.fn(),
}));

type NodeType = "folder" | "note" | "scene";
type TreeTarget = {
  kind: "tree";
  id: string;
  nodeType: Exclude<NodeType, "folder">;
  storage: "database";
};
type TreeBinding = TreeTarget & { loadedVersion: number };
type TimelapseDocument = {
  projectId: string;
  domain: "editor";
  entityType: "scene";
  entityId: string;
  storage: "database";
};
type Backend = NapiBackendLike & {
  shutdownWorkspaceLifecycle(): Promise<string>;
};

/** 画面が開いた時か最後に保存した時の本文。版だけが進んだ時の保存し直しに使う。 */
interface SceneBodyBaseline {
  version: number;
  contentJson: string;
  unplacedBeatsDoc: string;
}

interface RendererModules {
  "@/application/project/currentProjectAuthority": {
    publishCurrentProjectId: typeof publishCurrentProjectId;
  };
  "@/runtime/workspaceIdentity": {
    setCurrentWorkspaceIdentity: typeof setCurrentWorkspaceIdentity;
  };
  "@/features/attribution/AuthorshipMark": {
    AuthorshipMark: typeof AuthorshipMark;
  };
  "@/features/foreshadow/marks/ForeshadowSetupMark": {
    ForeshadowSetupMark: typeof ForeshadowSetupMark;
  };
  "@/features/project/api": {
    createProject(data: { id: string; title: string }): Promise<unknown>;
  };
  "@/features/tree/api": {
    createNode(data: {
      id: string;
      projectId: string;
      nodeType: NodeType;
      title: string;
      sortOrder: string;
    }): Promise<{ version: number }>;
    updateNode(id: string, data: { title: string }): Promise<unknown>;
  };
  "@/features/tree/treeStore": {
    useTreeStore: {
      setState(state: { projectId?: string; nodes?: StoreNode[] }): void;
      getState(): {
        nodes: StoreNode[];
        reloadTreeOrThrow(projectId: string): Promise<unknown>;
        deleteNode(id: string): Promise<boolean>;
        deleteNodes(ids: string[]): Promise<boolean>;
      };
    };
  };
  "@/features/foreshadow/api": {
    createForeshadow(data: {
      id: string;
      projectId: string;
      title: string;
    }): Promise<unknown>;
  };
  "@/features/revision/api": {
    createRevision(params: {
      scope: { projectId: string; isCurrent(): boolean };
      entityType: "scene";
      entityId: string;
      content: string;
      snapshotType: "manual";
    }): Promise<{ id: string } | null>;
  };
  "@/features/revision/revisionRestoreNative": {
    restoreSceneRevisionNative(payload: {
      requestId: string;
      sessionId: string;
      projectId: string;
      entityType: "scene";
      entityId: string;
      revisionId: string;
      content: string;
      currentContent: string;
      expectedVersion: number;
      charCount: number;
      placedBeatPreview: string | null;
    }): Promise<{ version: number }>;
  };
  "@/features/timelapse/recorder": {
    getRecorderSessionId(): string;
    setRecorderEnabled(enabled: boolean): void;
    initRecorderForProject(
      projectId: string,
      workspacePath: string,
    ): Promise<boolean>;
  };
  "@/features/editor/document/loaders/loadTreeDocument": {
    loadTreeDocument(target: TreeTarget): Promise<{
      binding: TreeBinding;
      content: unknown;
      projectId: string;
    }>;
  };
  "@/features/editor/document/saveEditorDocument": {
    saveEditorDocument(
      binding: TreeBinding,
      doc: ProseMirrorNode,
      services: undefined,
      options: {
        timelapseDocumentIdentity: TimelapseDocument;
        sceneBodyBaseline?: SceneBodyBaseline;
      },
    ): Promise<{ binding: TreeBinding }>;
  };
  "@/features/editor/persistSceneBody": {
    persistSceneBody(
      id: string,
      doc: ProseMirrorNode,
      options: {
        baseVersion: number;
        unplacedBeatsDoc: string;
        timelapseSteps?: readonly unknown[];
      },
    ): Promise<{ contentVersion: number }>;
  };
  // 型の読込みで DOM の型が混ざらないよう、ここで形だけを書く。
  "@testing-library/react": {
    renderHook<T>(hook: () => T): { result: { current: T }; unmount(): void };
  };
  "@/hooks/useAutoSave": {
    useAutoSave(
      save: () => Promise<void>,
      delayMs: number,
      lifecycle: {
        documentKey(): { kind: "tree"; id: string; storage: "database" };
      },
    ): { schedule(): boolean; cancel(): void; status(): string };
    flushAutoSavesForEntity(kind: "tree", id: string): Promise<void>;
    hasPendingOrFailedAutoSaveForEntity(kind: "tree", id: string): boolean;
    discardAllAutoSaves(): void;
  };
  "@/features/tree/deleteConfirmGate": {
    registerDeleteConfirmGate(gate: () => Promise<boolean>): void;
  };
  "@/store/globalHistoryStore": {
    useGlobalHistoryStore: {
      getState(): {
        undo(): Promise<void>;
        redo(): Promise<void>;
        clear(): void;
      };
    };
  };
  "@/lib/quiescenceProviders": {
    flushQuiescenceProviderStage(stage: "scoped-mutations"): Promise<void>;
  };
}

type StoreNode = { id: string; nodeType: NodeType };

// Vite resolves the aliases while Electron's Node-only tsc skips DOM sources.
function renderer<K extends keyof RendererModules>(
  specifier: K,
): Promise<RendererModules[K]> {
  return import(/* @vite-ignore */ specifier) as Promise<RendererModules[K]>;
}

const PROJECT = "default-project";
const OTHER_PROJECT = "other-project";
const AUTHORED_AT = "2026-01-01T00:00:00.000Z";
let root: string | undefined;
let backend: Backend | undefined;
let schema: Schema;

function dispatchToMain(channel: string, ...args: unknown[]) {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error(`No IPC handler for ${channel}`);
  return handler({ sender: mocks.sender }, ...args);
}

async function invoke<T>(
  cmd: string,
  args: Record<string, unknown>,
): Promise<T> {
  const reply = (await dispatchToMain(IPC.invoke, cmd, args)) as Envelope<T>;
  if (!reply.ok) throw new Error(reply.error);
  return reply.value;
}

async function rows<T = Record<string, unknown>>(
  sql: string,
  params: string[] = [],
) {
  const result = await invoke<{ rows: T[] }>("db_execute", {
    sql,
    params,
    method: "all",
  });
  return result.rows;
}

beforeAll(async () => {
  const addon = path.join(
    path.resolve(__dirname, "..", ".."),
    "electron",
    "native",
    "grimodex-node",
    "grimodex-node.node",
  );
  const { Backend: NativeBackend } = createRequire(import.meta.url)(addon) as {
    Backend: new (appData: string) => Backend;
  };
  root = mkdtempSync(path.join(os.tmpdir(), "grimodex-note-body-"));
  const fixtureRoot = realpathSync(root);
  const appData = path.join(fixtureRoot, "app-data");
  const workspacePath = path.join(fixtureRoot, "workspace");
  mkdirSync(appData);
  backend = new NativeBackend(appData);
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const gate = await createProfileEgressGate(backend);
  registerEventBus(backend, undefined, gate);
  registerIpcRouter(backend, {}, undefined, undefined, { active: false }, gate);
  await import("../preload/index.js");

  await invoke("open_workspace", { path: workspacePath });
  const { setCurrentWorkspaceIdentity } = await renderer(
    "@/runtime/workspaceIdentity",
  );
  setCurrentWorkspaceIdentity({ path: workspacePath, openRevision: 1 });
  const { publishCurrentProjectId } = await renderer(
    "@/application/project/currentProjectAuthority",
  );
  publishCurrentProjectId(PROJECT);
  const { useTreeStore } = await renderer("@/features/tree/treeStore");
  useTreeStore.setState({ projectId: PROJECT });

  const { AuthorshipMark } = await renderer(
    "@/features/attribution/AuthorshipMark",
  );
  const { ForeshadowSetupMark } = await renderer(
    "@/features/foreshadow/marks/ForeshadowSetupMark",
  );
  schema = getSchema([StarterKit, AuthorshipMark, ForeshadowSetupMark]);
  expect(
    await invoke("timelapse_enabled_set", {
      expectedWorkspacePath: workspacePath,
      projectId: PROJECT,
      enabled: true,
    }),
  ).toEqual({ enabled: true });
  const recorder = await renderer("@/features/timelapse/recorder");
  recorder.setRecorderEnabled(true);
  expect(await recorder.initRecorderForProject(PROJECT, workspacePath)).toBe(
    true,
  );
});

afterAll(async () => {
  try {
    if (schema) {
      const recorder = await renderer("@/features/timelapse/recorder");
      recorder.setRecorderEnabled(false);
      // 保存の後の言及の走査を、実行中の分まで待ってから閉じる。閉じた後に走ると失敗の
      // 記録が出て、出力の語を見る外側の検査（main-pipeline-specs）が落ちる。
      const { flushQuiescenceProviderStage } = await renderer(
        "@/lib/quiescenceProviders",
      );
      await flushQuiescenceProviderStage("scoped-mutations");
    }
    if (backend) {
      const shutdown = JSON.parse(await backend.shutdownWorkspaceLifecycle());
      expect(shutdown.status).toBe("closed");
    }
  } finally {
    vi.unstubAllGlobals();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

async function create(id: string, nodeType: NodeType, projectId = PROJECT) {
  const tree = await renderer("@/features/tree/api");
  const created = await tree.createNode({
    id,
    projectId,
    nodeType,
    title: id,
    sortOrder: id,
  });
  // 画面の保存は木の store の種類でノートを分けるので、実画面と同じに載せる。
  if (projectId === PROJECT) {
    const { useTreeStore } = await renderer("@/features/tree/treeStore");
    useTreeStore.setState({
      nodes: [...useTreeStore.getState().nodes, { id, nodeType }],
    });
  }
  return created;
}

async function load(id: string, nodeType: TreeTarget["nodeType"] = "note") {
  const { loadTreeDocument } = await renderer(
    "@/features/editor/document/loaders/loadTreeDocument",
  );
  return loadTreeDocument({ kind: "tree", id, nodeType, storage: "database" });
}

function documentWithSource(
  text: string,
  source: "human" | "unknown" = "human",
) {
  const mark = schema.mark("authorship", { source, timestamp: AUTHORED_AT });
  return schema.node("doc", null, [
    schema.node("paragraph", null, schema.text(text, [mark])),
  ]);
}

async function saveEditor(
  binding: TreeBinding,
  doc: ProseMirrorNode,
  sceneBodyBaseline?: SceneBodyBaseline,
) {
  const { saveEditorDocument } = await renderer(
    "@/features/editor/document/saveEditorDocument",
  );
  const saved = await saveEditorDocument(binding, doc, undefined, {
    ...(sceneBodyBaseline && { sceneBodyBaseline }),
    timelapseDocumentIdentity: {
      projectId: PROJECT,
      domain: "editor",
      entityType: "scene",
      entityId: binding.id,
      storage: "database",
    },
  });
  return saved.binding;
}

function authorship(id: string) {
  return rows(
    `SELECT from_pos, to_pos, source, timestamp
     FROM authorship_spans WHERE node_id = ? ORDER BY from_pos`,
    [id],
  );
}

it("ノートを保存し、再保存と改題を経ても開き直した本文・版・出典が一致する", async () => {
  const id = "note-roundtrip";
  const created = await create(id, "note");
  const initial = await load(id);
  expect(initial.binding.loadedVersion).toBe(created.version);

  const first = documentWithSource("最初の本文");
  const firstBinding = await saveEditor(initial.binding, first);
  expect(firstBinding.loadedVersion).toBe(created.version + 1);
  expect(await load(id)).toMatchObject({
    binding: firstBinding,
    projectId: PROJECT,
    content: first.toJSON(),
  });
  expect(await authorship(id)).toEqual([
    { from_pos: 1, to_pos: 6, source: "human", timestamp: AUTHORED_AT },
  ]);

  const second = documentWithSource("続きの本文");
  const secondBinding = await saveEditor(firstBinding, second);
  expect(secondBinding.loadedVersion).toBe(firstBinding.loadedVersion + 1);
  expect(await load(id)).toMatchObject({
    binding: secondBinding,
    content: second.toJSON(),
  });

  const tree = await renderer("@/features/tree/api");
  const title = "改題したノート";
  expect(await tree.updateNode(id, { title })).toMatchObject({ id, title });
  const final = documentWithSource("改稿後の本文", "unknown");
  const finalBinding = await saveEditor(secondBinding, final);
  expect(finalBinding.loadedVersion).toBe(secondBinding.loadedVersion + 1);
  expect(await load(id)).toMatchObject({
    binding: finalBinding,
    projectId: PROJECT,
    content: final.toJSON(),
  });
  const titles = await rows("SELECT title FROM tree_nodes WHERE id = ?", [id]);
  expect(titles).toEqual([{ title }]);
  expect(await authorship(id)).toEqual([
    { from_pos: 1, to_pos: 7, source: "unknown", timestamp: AUTHORED_AT },
  ]);
});

it("フォルダ・別作品のノート・存在しない ID・古い版の保存を拒否して DB を変えない", async () => {
  const folder = await create("save-folder", "folder");
  const { createProject } = await renderer("@/features/project/api");
  await createProject({ id: OTHER_PROJECT, title: "別の作品" });
  const { publishCurrentProjectId } = await renderer(
    "@/application/project/currentProjectAuthority",
  );
  publishCurrentProjectId(OTHER_PROJECT);
  const foreign = await create("foreign-note", "note", OTHER_PROJECT).finally(
    () => publishCurrentProjectId(PROJECT),
  );
  const stale = await create("stale-note", "note");
  const { binding } = await load("stale-note");
  await saveEditor(binding, documentWithSource("保存済み"));

  const snapshot = () =>
    Promise.all([
      rows("SELECT * FROM tree_nodes ORDER BY id"),
      rows("SELECT * FROM authorship_spans ORDER BY id"),
      rows("SELECT * FROM change_events ORDER BY id"),
      rows("SELECT * FROM state_snapshots ORDER BY id"),
      rows("SELECT * FROM narrative_change_transactions ORDER BY id"),
      rows("SELECT * FROM narrative_change_events ORDER BY id"),
      rows("SELECT * FROM idempotency_requests ORDER BY domain, request_id"),
    ]);
  const before = await snapshot();
  const { persistSceneBody } = await renderer(
    "@/features/editor/persistSceneBody",
  );
  const rejected = documentWithSource("保存してはいけない本文", "unknown");
  const cases = [
    {
      id: "save-folder",
      baseVersion: folder.version,
      reason: /not a scene in project/,
    },
    {
      id: "foreign-note",
      baseVersion: foreign.version,
      reason: /not found in project/,
    },
    { id: "missing-note", baseVersion: 0, reason: /not found in project/ },
    {
      id: "stale-note",
      baseVersion: stale.version,
      reason: /scene content conflict/,
    },
  ];
  for (const { id, baseVersion, reason } of cases) {
    await expect(
      persistSceneBody(id, rejected, { baseVersion, unplacedBeatsDoc: "[]" }),
      id,
    ).rejects.toThrow(reason);
    expect(await snapshot(), id).toEqual(before);
  }
});

it("場面も同じ画面保存経路で本文と版を更新できる", async () => {
  const id = "scene-roundtrip";
  const created = await create(id, "scene");
  const { binding } = await load(id, "scene");
  const doc = documentWithSource("場面の本文");
  await saveEditor(binding, doc);
  expect(await load(id, "scene")).toMatchObject({
    binding: { loadedVersion: created.version + 1 },
    content: doc.toJSON(),
  });
});

it("ノートの保存に渡した ProseMirror の打鍵ステップが doc.step に残る", async () => {
  const id = "note-timelapse";
  await create(id, "note");
  const { binding } = await load(id);
  const initial = documentWithSource("本文");
  const saved = await saveEditor(binding, initial);
  const edit = new Transform(initial).insert(
    initial.content.size - 1,
    schema.text("追記", initial.firstChild?.firstChild?.marks),
  );
  const steps = edit.steps.map((step) => step.toJSON());
  expect(steps).toHaveLength(1);

  const { persistSceneBody } = await renderer(
    "@/features/editor/persistSceneBody",
  );
  const result = await persistSceneBody(id, edit.doc, {
    baseVersion: saved.loadedVersion,
    unplacedBeatsDoc: "[]",
    timelapseSteps: steps,
  });
  expect(result.contentVersion).toBe(saved.loadedVersion + 1);
  expect(await load(id)).toMatchObject({
    binding: { loadedVersion: result.contentVersion },
    content: edit.doc.toJSON(),
  });
  const events = await rows<{ scene_id: string; payload: string }>(
    `SELECT scene_id, payload FROM change_events
     WHERE project_id = ? AND entity_id = ?
       AND domain = 'editor' AND op_type = 'doc.step'`,
    [PROJECT, id],
  );
  expect(events).toEqual([{ scene_id: id, payload: expect.any(String) }]);
  expect(JSON.parse(events[0].payload)).toEqual({ steps });
});

it("存在しない伏線の版の無い印があるノートも保存でき、印は本文に残り行は作らない", async () => {
  const id = "note-foreshadow-mark";
  await create(id, "note");
  const { binding } = await load(id);
  const mark = schema.mark("foreshadowSetup", {
    setupId: "setup-in-note",
    foreshadowId: "foreshadow-in-note",
  });
  const doc = schema.node("doc", null, [
    schema.node("paragraph", null, schema.text("印のある本文", [mark])),
  ]);
  const saved = await saveEditor(binding, doc);
  expect(await load(id)).toMatchObject({
    binding: saved,
    content: doc.toJSON(),
  });
  expect(
    await rows("SELECT id FROM foreshadow_setups WHERE scene_id = ?", [id]),
  ).toEqual([]);
});

// 画面の手動保存と同じ版を作る（ノートの版も entityType は scene）。
async function keepRevision(id: string, doc: ProseMirrorNode) {
  const { createRevision } = await renderer("@/features/revision/api");
  const revision = await createRevision({
    scope: { projectId: PROJECT, isCurrent: () => true },
    entityType: "scene",
    entityId: id,
    content: JSON.stringify(doc.toJSON()),
    snapshotType: "manual",
  });
  return revision!.id;
}

async function restore(id: string, revisionId: string, doc: ProseMirrorNode) {
  const [head] = await rows<{ content: string; version: number }>(
    "SELECT content, version FROM tree_nodes WHERE id = ?",
    [id],
  );
  const { restoreSceneRevisionNative } = await renderer(
    "@/features/revision/revisionRestoreNative",
  );
  const { getRecorderSessionId } = await renderer(
    "@/features/timelapse/recorder",
  );
  await restoreSceneRevisionNative({
    requestId: `restore-${id}`,
    sessionId: getRecorderSessionId(),
    projectId: PROJECT,
    entityType: "scene",
    entityId: id,
    revisionId,
    content: JSON.stringify(doc.toJSON()),
    currentContent: head!.content,
    expectedVersion: head!.version,
    charCount: doc.textContent.length,
    placedBeatPreview: null,
  });
}

it("ノートの版を復元した後も、保存と改題が続けられる", async () => {
  const id = "note-restore";
  await create(id, "note");
  const first = documentWithSource("最初の本文");
  const binding = await saveEditor((await load(id)).binding, first);
  const revisionId = await keepRevision(id, first);
  await saveEditor(binding, documentWithSource("書き直した本文"));

  await restore(id, revisionId, first);
  const restored = await load(id);
  expect(restored.content).toEqual(first.toJSON());

  const next = await saveEditor(
    restored.binding,
    documentWithSource("復元の後の本文"),
  );
  const tree = await renderer("@/features/tree/api");
  await tree.updateNode(id, { title: "復元後の改題" });
  await saveEditor(next, documentWithSource("改題の後の本文"));
});

it("伏線の印があるノートの版を復元した後も、保存すると印の位置に行が合う", async () => {
  const id = "note-restore-foreshadow";
  await create(id, "note");
  const { createForeshadow } = await renderer("@/features/foreshadow/api");
  await createForeshadow({
    id: "restore-fs",
    projectId: PROJECT,
    title: "復元の伏線",
  });
  const marked = (prefix: string) =>
    schema.node("doc", null, [
      schema.node("paragraph", null, [
        ...(prefix ? [schema.text(prefix)] : []),
        schema.text("設置", [
          schema.mark("foreshadowSetup", {
            setupId: "restore-setup",
            foreshadowId: "restore-fs",
          }),
        ]),
      ]),
    ]);
  const setups = () =>
    rows(
      "SELECT from_pos, is_orphan FROM foreshadow_setups WHERE scene_id = ?",
      [id],
    );

  const first = marked("");
  const binding = await saveEditor((await load(id)).binding, first);
  const revisionId = await keepRevision(id, first);
  await saveEditor(binding, marked("前の文"));
  expect(await setups()).toEqual([{ from_pos: 4, is_orphan: 0 }]);

  await restore(id, revisionId, first);
  await saveEditor((await load(id)).binding, marked("後"));
  expect(await setups()).toEqual([{ from_pos: 2, is_orphan: 0 }]);
});

it.each(["場面", "メモ", "章", "まとめて"])(
  "%sを、打った直後に削除して取り消すと、最後の入力まで元のままになる",
  async (name) => {
    const tree = await renderer("@/features/tree/api");
    const { useTreeStore } = await renderer("@/features/tree/treeStore");
    const { renderHook } = await renderer("@testing-library/react");
    const { useAutoSave } = await renderer("@/hooks/useAutoSave");
    const { useGlobalHistoryStore } = await renderer(
      "@/store/globalHistoryStore",
    );
    const { registerDeleteConfirmGate } = await renderer(
      "@/features/tree/deleteConfirmGate",
    );
    registerDeleteConfirmGate(async () => true);
    const key = { 場面: "s", メモ: "n", 章: "f", まとめて: "m" }[name]!;
    const node = { projectId: PROJECT, title: name, sortOrder: "a5" };
    const folder = `typed-${key}-folder`;
    await tree.createNode({ ...node, id: folder, nodeType: "folder" });
    const bodies = (["scene", "note"] as const).map((nodeType) => ({
      id: `typed-${key}-${nodeType}`,
      nodeType,
    }));
    for (const body of bodies) {
      await tree.createNode({
        ...node,
        ...body,
        ...(name === "章" ? { parentId: folder } : {}),
      });
    }
    await useTreeStore.getState().reloadTreeOrThrow(PROJECT);
    useGlobalHistoryStore.getState().clear();

    const typed = name === "場面" ? [0] : name === "メモ" ? [1] : [0, 1];
    const editors = typed.map((index) => {
      const { id, nodeType } = bodies[index]!;
      const doc = documentWithSource(`${id} の最後の入力`);
      const save = async () => {
        await saveEditor((await load(id, nodeType)).binding, doc);
      };
      const editor = renderHook(() =>
        useAutoSave(save, 60_000, {
          documentKey: () => ({ kind: "tree", id, storage: "database" }),
        }),
      );
      return { id, editor, content: JSON.stringify(doc.toJSON()) };
    });
    const content = async () =>
      (
        await rows<{ id: string; content: string }>(
          `SELECT id, content FROM tree_nodes WHERE id IN (${editors.map(() => "?").join()}) ORDER BY id DESC`,
          editors.map(({ id }) => id),
        )
      ).map((found) => ({ id: found.id, content: found.content }));
    try {
      for (const { editor } of editors)
        expect(editor.result.current.schedule()).toBe(true);
      const store = useTreeStore.getState();
      const roots = name === "章" ? [folder] : editors.map(({ id }) => id);
      expect(
        name === "まとめて"
          ? await store.deleteNodes(roots)
          : await store.deleteNode(roots[0]!),
      ).toBe(true);
      expect(await content()).toEqual([]);
      for (let i = 0; i < roots.length; i++)
        await useGlobalHistoryStore.getState().undo();
      expect(await content()).toEqual(
        editors.map(({ id, content: text }) => ({ id, content: text })),
      );
    } finally {
      for (const { editor } of editors) {
        editor.result.current.cancel();
        editor.unmount();
      }
    }
  },
);

it.each(["版が古い", "一時の失敗", "削除の後の入力"])(
  "閉じた画面に下書きがある場面（%s）を削除して取り消し、やり直して取り消しても、下書きは本文を置き換えない",
  async (reason) => {
    const tree = await renderer("@/features/tree/api");
    const { useTreeStore } = await renderer("@/features/tree/treeStore");
    const { renderHook } = await renderer("@testing-library/react");
    const autoSave = await renderer("@/hooks/useAutoSave");
    const { useGlobalHistoryStore } = await renderer(
      "@/store/globalHistoryStore",
    );
    const { registerDeleteConfirmGate } = await renderer(
      "@/features/tree/deleteConfirmGate",
    );
    registerDeleteConfirmGate(async () => true);
    const stale = reason === "版が古い";
    const late = reason === "削除の後の入力";
    const id = `closed-draft-${stale ? "stale" : late ? "late" : "failed"}`;
    await tree.createNode({
      id,
      projectId: PROJECT,
      nodeType: "scene",
      title: id,
      sortOrder: "a6",
    });
    const loaded = (await load(id, "scene")).binding;
    const base = stale
      ? loaded
      : await saveEditor(loaded, documentWithSource("保存済み"));
    if (stale) await saveEditor(loaded, documentWithSource("保存済み"));
    // 製品の画面と同じく、開いた時か最後に保存した時の本文と版を土台に渡す。
    const [row] = await rows<{ content: string; beats: string }>(
      "SELECT content, unplaced_beats_doc AS beats FROM tree_nodes WHERE id = ?",
      [id],
    );
    const baseline = {
      version: base.loadedVersion!,
      contentJson: stale ? "" : row!.content,
      unplacedBeatsDoc: row!.beats,
    };
    await useTreeStore.getState().reloadTreeOrThrow(PROJECT);
    useGlobalHistoryStore.getState().clear();

    let offline = reason === "一時の失敗";
    const editor = renderHook(() =>
      autoSave.useAutoSave(
        async () => {
          if (offline) throw new Error("一時の失敗");
          await saveEditor(base, documentWithSource("下書き"), baseline);
        },
        60_000,
        { documentKey: () => ({ kind: "tree", id, storage: "database" }) },
      ),
    );
    const body = async () =>
      (
        await rows<{ content: string }>(
          "SELECT content FROM tree_nodes WHERE id = ?",
          [id],
        )
      ).map(({ content }) => content);
    const saved = [JSON.stringify(documentWithSource("保存済み").toJSON())];
    const hasDraft = () =>
      autoSave.hasPendingOrFailedAutoSaveForEntity("tree", id);
    const leaveDraft = async () => {
      expect(editor.result.current.schedule()).toBe(true);
      editor.unmount();
      await expect(
        autoSave.flushAutoSavesForEntity("tree", id),
      ).rejects.toThrow();
    };
    try {
      if (!late) await leaveDraft();
      expect(await body()).toEqual(saved);

      expect(await useTreeStore.getState().deleteNode(id)).toBe(true);
      expect(await body()).toEqual([]);
      if (late) await leaveDraft();
      offline = false;
      const history = useGlobalHistoryStore.getState();
      for (const redo of [false, true]) {
        if (redo) {
          await history.redo();
          expect(await body()).toEqual([]);
        }
        await history.undo();
        expect(await body()).toEqual(saved);
        // 下書きは、利用者が選ぶまで本文へ書かれずに残る。
        await expect(
          autoSave.flushAutoSavesForEntity("tree", id),
        ).rejects.toThrow("paused");
        expect(await body()).toEqual(saved);
        expect(hasDraft()).toBe(true);
      }
    } finally {
      autoSave.discardAllAutoSaves();
    }
  },
);
