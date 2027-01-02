// @vitest-environment happy-dom
/**
 * 同じ作品の伏線の印が理由で、本文の保存を拒まない。
 * 画面の保存（saveEditorDocument）→ preload → main の検査 → native の往復。
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Editor, getSchema } from "@tiptap/core";
import type { Node as ProseMirrorNode, Schema } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import type { publishCurrentProjectId } from "../../src/application/project/currentProjectAuthority.js";
import type { ForeshadowPayoffMark } from "../../src/features/foreshadow/marks/ForeshadowPayoffMark.js";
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

type TreeTarget = {
  kind: "tree";
  id: string;
  nodeType: "scene" | "note";
  storage: "database";
};
type TreeBinding = TreeTarget & { loadedVersion: number };
type Row = { id: string; version: number };
type Backend = NapiBackendLike & {
  shutdownWorkspaceLifecycle(): Promise<string>;
};

type RenameParams = {
  projectId: string;
  entryId: string;
  oldName: string;
  newName: string;
};

interface RendererModules {
  "@/application/project/currentProjectAuthority": {
    publishCurrentProjectId: typeof publishCurrentProjectId;
  };
  "@/runtime/workspaceIdentity": {
    setCurrentWorkspaceIdentity: typeof setCurrentWorkspaceIdentity;
  };
  "@/features/foreshadow/marks/ForeshadowSetupMark": {
    ForeshadowSetupMark: typeof ForeshadowSetupMark;
  };
  "@/features/foreshadow/marks/ForeshadowPayoffMark": {
    ForeshadowPayoffMark: typeof ForeshadowPayoffMark;
  };
  "@/features/foreshadow/api": {
    createForeshadow(data: {
      id: string;
      projectId: string;
      title: string;
    }): Promise<Row>;
    updateForeshadow(
      id: string,
      patch: { title: string },
      baseVersion: number,
      projectId: string,
    ): Promise<Row>;
    deleteForeshadow(
      id: string,
      baseVersion: number,
      projectId: string,
    ): Promise<unknown>;
    createForeshadowSetup(
      data: {
        id: string;
        foreshadowId: string;
        sceneId: string;
        fromPos: number;
        toPos: number;
      },
      baseVersion: number,
    ): Promise<unknown>;
    setSetupStrength(
      setupId: string,
      strength: "strong",
      baseVersion: number,
    ): Promise<Row>;
  };
  "@/features/foreshadow/foreshadowSceneBody": {
    prepareForeshadowBody(...args: unknown[]): Promise<unknown>;
  };
  "@/features/attribution/AuthorshipMark": {
    AuthorshipMark: NonNullable<typeof extensions>[number];
  };
  "@/features/editor/editorStore": {
    useEditorStore: { getState(): { setEditor(editor: Editor | null): void } };
  };
  "@/features/editor/sceneVersionHandoff": {
    onSceneVersionHandoff(
      id: string,
      receive: () => void,
      read: () => { editor: Editor; version: number; dirty: boolean },
    ): () => void;
  };
  "@/features/foreshadow/foreshadowStore": {
    useForeshadowStore: {
      setState(state: { proposeResults: Record<string, object[]> }): void;
      getState(): {
        adoptInsertedNewSetup(id: string, index: number): Promise<void>;
        load(projectId: string): Promise<void>;
        loadSetups(foreshadowId: string): Promise<void>;
        removeSetup(setupId: string, foreshadowId: string): Promise<void>;
        setupsByForeshadowId: Record<
          string,
          { id: string; isOrphan: boolean }[]
        >;
      };
    };
  };
  "@/features/tree/api": {
    createNode(data: {
      id: string;
      projectId: string;
      nodeType: "scene" | "note";
      title: string;
      sortOrder: string;
    }): Promise<{ version: number }>;
  };
  "@/features/tree/treeStore": {
    useTreeStore: {
      getState(): {
        activeSceneId: string | null;
        setActiveScene(id: string | null): void;
      };
      setState(state: {
        projectId?: string;
        nodes?: { id: string; nodeType: "scene" | "note" }[];
      }): void;
    };
  };
  "@/features/editor/document/saveEditorDocument": {
    saveEditorDocument(
      binding: TreeBinding,
      doc: ProseMirrorNode,
      services?: undefined,
      options?: { removedForeshadowMarks?: unknown },
    ): Promise<{ binding: TreeBinding }>;
  };
  "@/features/editor/document/shownForeshadowMarks": {
    recordShownForeshadowMarks(editor: Editor): void;
    removedForeshadowMarks(editor: Editor, doc: ProseMirrorNode): unknown;
  };
  "@/features/editor/document/sceneSidecars": {
    loadSceneSidecars(sceneId: string, projectId: string): Promise<unknown>;
    applySceneSidecars(
      editor: Editor,
      sceneId: string,
      sidecars: unknown,
      isCancelled: () => boolean,
    ): string;
  };
  "@/features/codex/api": {
    createCodexEntry(data: {
      id: string;
      projectId: string;
      type: string;
      name: string;
    }): Promise<unknown>;
  };
  "@/features/codex/rename/renameEngine": {
    prepareRenamePropagation(params: RenameParams): Promise<{
      occurrences: unknown[];
    }>;
    applyRenamePropagation(
      params: RenameParams & { selected: unknown[] },
    ): Promise<{ applied: number }>;
  };
  "@/store/globalHistoryStore": {
    useGlobalHistoryStore: {
      getState(): { undo(): Promise<void>; redo(): Promise<void> };
    };
  };
  "@/lib/quiescenceProviders": {
    flushQuiescenceProviderStage(stage: "scoped-mutations"): Promise<void>;
  };
}

// Vite resolves the aliases while Electron's Node-only tsc skips DOM sources.
function renderer<K extends keyof RendererModules>(
  specifier: K,
): Promise<RendererModules[K]> {
  return import(/* @vite-ignore */ specifier) as Promise<RendererModules[K]>;
}

const PROJECT = "default-project";
let root: string | undefined;
let backend: Backend | undefined;
let schema: Schema;
let extensions: NonNullable<
  ConstructorParameters<typeof Editor>[0]
>["extensions"];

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
  root = mkdtempSync(path.join(os.tmpdir(), "grimodex-fs-mark-"));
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

  const { ForeshadowSetupMark } = await renderer(
    "@/features/foreshadow/marks/ForeshadowSetupMark",
  );
  const { ForeshadowPayoffMark } = await renderer(
    "@/features/foreshadow/marks/ForeshadowPayoffMark",
  );
  extensions = [StarterKit, ForeshadowSetupMark, ForeshadowPayoffMark];
  schema = getSchema(extensions);
});

afterAll(async () => {
  try {
    if (schema) {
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

async function scene(
  id: string,
  nodeType: "scene" | "note" = "scene",
): Promise<TreeBinding> {
  const tree = await renderer("@/features/tree/api");
  const created = await tree.createNode({
    id,
    projectId: PROJECT,
    nodeType,
    title: id,
    sortOrder: id,
  });
  const { useTreeStore } = await renderer("@/features/tree/treeStore");
  useTreeStore.setState({ nodes: [{ id, nodeType }] });
  return {
    kind: "tree",
    id,
    nodeType,
    storage: "database",
    loadedVersion: created.version,
  };
}

async function foreshadow(id: string) {
  const api = await renderer("@/features/foreshadow/api");
  return api.createForeshadow({ id, projectId: PROJECT, title: id });
}

type Run = { text: string; marks?: [string, Record<string, unknown>][] };

function doc(...runs: Run[]) {
  return schema.node("doc", null, [
    schema.node(
      "paragraph",
      null,
      runs.map(({ text, marks = [] }) =>
        schema.text(
          text,
          marks.map(([name, attrs]) => schema.mark(name, attrs)),
        ),
      ),
    ),
  ]);
}

const setup = (id: string, version?: number): Run["marks"] => [
  [
    "foreshadowSetup",
    {
      setupId: `setup-${id}`,
      foreshadowId: id,
      ...(version !== undefined && { baseVersion: version }),
    },
  ],
];

async function save(
  binding: TreeBinding,
  next: ProseMirrorNode,
  removedForeshadowMarks?: unknown,
) {
  const { saveEditorDocument } = await renderer(
    "@/features/editor/document/saveEditorDocument",
  );
  const result = await saveEditorDocument(
    binding,
    next,
    undefined,
    removedForeshadowMarks ? { removedForeshadowMarks } : {},
  );
  const [stored] = await rows<{ content: string }>(
    "SELECT content FROM tree_nodes WHERE id = ?",
    [binding.id],
  );
  expect(stored?.content).toBe(JSON.stringify(next.toJSON()));
  return result.binding;
}

const setupRows = (id: string) =>
  rows<{ from_pos: number; is_orphan: number }>(
    "SELECT from_pos, is_orphan FROM foreshadow_setups WHERE foreshadow_id = ?",
    [id],
  );

it.each([
  "成功",
  "準備直後に場面を更新",
  "作成後に場面を更新",
  "本文を拒否",
  "作成後に伏線を更新して本文を拒否",
])("本文に挿入して採用：%s", async (mode) => {
  const id = `adopt-${mode}`;
  const other = `${id}-other`;
  const hidden = `${id}-hidden`;
  const target = `${id}-target`;
  const api = await renderer("@/features/foreshadow/api");
  await foreshadow(target);
  await foreshadow(other);
  const before = doc(
    { text: "前" },
    { text: "設置", marks: setup(other, 0) },
    {
      text: "回収",
      marks: [["foreshadowPayoff", { foreshadowId: other, baseVersion: 0 }]],
    },
  );
  const binding = await save(await scene(id), before);
  await api.createForeshadowSetup(
    {
      id: `setup-${hidden}`,
      foreshadowId: hidden,
      sceneId: id,
      fromPos: 1,
      toPos: 2,
    },
    (await foreshadow(hidden)).version,
  );
  const { useForeshadowStore: store } = await renderer(
    "@/features/foreshadow/foreshadowStore",
  );
  await store.getState().load(PROJECT);
  store.setState({
    proposeResults: {
      [target]: [
        {
          sceneId: id,
          kind: "inserted_new",
          suggestedText: "追加",
          predictedStrength: "subtle",
          rationale: "予兆",
        },
      ],
    },
  });
  const { AuthorshipMark } = await renderer(
    "@/features/attribution/AuthorshipMark",
  );
  const editor = new Editor({
    extensions: [...extensions!, AuthorshipMark],
    content: before.toJSON(),
  });
  const bodySchema = editor.schema;
  editor.commands.setTextSelection(1);
  const { useEditorStore } = await renderer("@/features/editor/editorStore");
  const { useTreeStore } = await renderer("@/features/tree/treeStore");
  const { onSceneVersionHandoff } = await renderer(
    "@/features/editor/sceneVersionHandoff",
  );
  const previous = useTreeStore.getState().activeSceneId;
  useTreeStore.getState().setActiveScene(id);
  useEditorStore.getState().setEditor(editor);
  const stop = onSceneVersionHandoff(id, vi.fn(), () => ({
    editor,
    version: binding.loadedVersion,
    dirty: false,
  }));
  const body = await renderer("@/features/foreshadow/foreshadowSceneBody");
  const prepare = body.prepareForeshadowBody;
  const create = api.createForeshadowSetup;
  const advance = () =>
    save(binding, before, { setupIds: [], foreshadowIds: [] });
  const handler = mocks.handlers.get(IPC.invoke)!;
  let created = false;
  let refused = false;
  const preparation = vi
    .spyOn(body, "prepareForeshadowBody")
    .mockImplementationOnce(async (...args) => {
      const ready = await prepare(...args);
      if (mode === "準備直後に場面を更新") await advance();
      return ready;
    });
  const creation = vi
    .spyOn(api, "createForeshadowSetup")
    .mockImplementationOnce(async (...args) => {
      const result = await create(...args);
      created = true;
      if (mode === "作成後に場面を更新") await advance();
      if (mode === "作成後に伏線を更新して本文を拒否") {
        const [{ version }] = await rows<Row>(
          "SELECT version FROM foreshadows WHERE id = ?",
          [target],
        );
        await api.updateForeshadow(target, { title: "改題" }, version, PROJECT);
      }
      return result;
    });
  if (mode.endsWith("本文を拒否")) {
    // DB の版は動かさず、古い版を送って実際の保存を断らせる。
    mocks.handlers.set(IPC.invoke, async (event, cmd, args, ...rest) => {
      if (cmd === "save_scene_body_bundle") {
        const { payload } = args as { payload: object };
        const reply = (await handler(
          event,
          cmd,
          { payload: { ...payload, baseVersion: binding.loadedVersion - 1 } },
          ...rest,
        )) as Envelope;
        refused = !reply.ok;
        return reply;
      }
      return handler(event, cmd, args, ...rest);
    });
  }
  try {
    await store.getState().adoptInsertedNewSetup(target, 0);
    expect(preparation).toHaveBeenCalledOnce();
    expect(created).toBe(mode !== "準備直後に場面を更新");
    expect(refused).toBe(mode.endsWith("本文を拒否"));
  } finally {
    mocks.handlers.set(IPC.invoke, handler);
    preparation.mockRestore();
    creation.mockRestore();
    stop();
    useEditorStore.getState().setEditor(null);
    useTreeStore.getState().setActiveScene(previous);
    editor.destroy();
  }
  async function check(inserted: boolean) {
    const [{ content }] = await rows<{ content: string }>(
      "SELECT content FROM tree_nodes WHERE id = ?",
      [id],
    );
    const stored = bodySchema.nodeFromJSON(JSON.parse(content));
    expect(stored.textContent).toBe(
      (inserted ? "追加" : "") + before.textContent,
    );
    const positions: number[] = [];
    stored.descendants((node, pos) => {
      if (node.marks.some((mark) => mark.attrs.foreshadowId === other))
        positions.push(pos, pos + node.nodeSize);
    });
    const start = inserted ? 4 : 2;
    expect(positions).toEqual([start, start + 2, start + 2, start + 4]);
    expect(
      await rows(
        `SELECT s.from_pos, s.to_pos, f.payoff_from_pos, f.payoff_to_pos, s.is_orphan
        FROM foreshadow_setups s JOIN foreshadows f ON s.foreshadow_id = f.id WHERE f.id = ?`,
        [other],
      ),
    ).toEqual([
      {
        from_pos: start,
        to_pos: start + 2,
        payoff_from_pos: start + 2,
        payoff_to_pos: start + 4,
        is_orphan: 0,
      },
    ]);
    expect(await setupRows(hidden)).toEqual([{ from_pos: 1, is_orphan: 0 }]);
    expect(await setupRows(target)).toHaveLength(
      inserted || mode.startsWith("作成後") ? 1 : 0,
    );
  }
  await check(mode === "成功");
  if (mode === "成功") {
    const { useGlobalHistoryStore } = await renderer(
      "@/store/globalHistoryStore",
    );
    await useGlobalHistoryStore.getState().undo();
    await check(false);
    await useGlobalHistoryStore.getState().redo();
    await check(true);
  }
});

it.each([
  { move: "採用の前に別の場面へ移した", id: "moved-before" },
  { move: "採用の後に別の場面へ移した", id: "moved-after" },
  { move: "移していない", id: "not-moved" },
])(
  "$move回収は、挿入して採用・取り消し・やり直し・次の保存の後も同じ場面にある",
  async ({ id }) => {
    const elsewhere = `${id}-elsewhere`;
    await foreshadow(id);
    const payoff = async () => {
      const [row] = await rows<{
        payoff_scene_id: string;
        payoff_from_pos: number;
        payoff_to_pos: number;
        version: number;
      }>(
        `SELECT payoff_scene_id, payoff_from_pos, payoff_to_pos, version
          FROM foreshadows WHERE id = ?`,
        [id],
      );
      return row!;
    };
    const marked = async (text: string) =>
      doc(
        { text: "前" },
        {
          text,
          marks: [
            [
              "foreshadowPayoff",
              { foreshadowId: id, baseVersion: (await payoff()).version },
            ],
          ],
        },
      );
    const binding = await save(await scene(id), await marked("回収"));
    const destination = await scene(elsewhere);
    const move = async () =>
      save(destination, await marked("移した回収"), {
        setupIds: [],
        foreshadowIds: [],
      });
    if (id === "moved-before") await move();

    const { useForeshadowStore: store } = await renderer(
      "@/features/foreshadow/foreshadowStore",
    );
    await store.getState().load(PROJECT);
    store.setState({
      proposeResults: {
        [id]: [
          {
            sceneId: id,
            kind: "inserted_new",
            suggestedText: "追加",
            predictedStrength: "subtle",
            rationale: "予兆",
          },
        ],
      },
    });
    const { AuthorshipMark } = await renderer(
      "@/features/attribution/AuthorshipMark",
    );
    const stored = async () => {
      const [row] = await rows<{ content: string; version: number }>(
        "SELECT content, version FROM tree_nodes WHERE id = ?",
        [id],
      );
      return row!;
    };
    const editor = new Editor({
      extensions: [...extensions!, AuthorshipMark],
      content: JSON.parse((await stored()).content),
    });
    const bodySchema = editor.schema;
    editor.commands.setTextSelection(1);
    const { useEditorStore } = await renderer("@/features/editor/editorStore");
    const { useTreeStore } = await renderer("@/features/tree/treeStore");
    const { onSceneVersionHandoff } = await renderer(
      "@/features/editor/sceneVersionHandoff",
    );
    const previous = useTreeStore.getState().activeSceneId;
    useTreeStore.getState().setActiveScene(id);
    useEditorStore.getState().setEditor(editor);
    const stop = onSceneVersionHandoff(id, vi.fn(), () => ({
      editor,
      version: binding.loadedVersion,
      dirty: false,
    }));
    try {
      await store.getState().adoptInsertedNewSetup(id, 0);
    } finally {
      stop();
      useEditorStore.getState().setEditor(null);
      useTreeStore.getState().setActiveScene(previous);
      editor.destroy();
    }
    expect(await setupRows(id)).toHaveLength(1);
    const expectPayoff = async (sceneId: string, from: number, to: number) =>
      expect(await payoff()).toMatchObject({
        payoff_scene_id: sceneId,
        payoff_from_pos: from,
        payoff_to_pos: to,
      });
    if (id !== "moved-before") await expectPayoff(id, 4, 6);
    if (id === "moved-after") {
      await move();
      await store.getState().load(PROJECT);
    }

    const check = async (inserted: boolean) => {
      if (id !== "not-moved") await expectPayoff(elsewhere, 2, 7);
      else if (inserted) await expectPayoff(id, 4, 6);
      else await expectPayoff(id, 2, 4);
      expect(await setupRows(id)).toHaveLength(inserted ? 1 : 0);
    };
    await check(true);
    const { useGlobalHistoryStore } = await renderer(
      "@/store/globalHistoryStore",
    );
    await useGlobalHistoryStore.getState().undo();
    await check(false);
    await useGlobalHistoryStore.getState().redo();
    await check(true);

    const { content, version } = await stored();
    await save(
      { ...binding, loadedVersion: version },
      bodySchema.nodeFromJSON(JSON.parse(content)),
      { setupIds: [], foreshadowIds: [] },
    );
    await check(true);
  },
);

it("版の属性が無い印（公開版で保存した形）のまま保存できる", async () => {
  await foreshadow("legacy-setup");
  await foreshadow("legacy-payoff");
  const binding = await scene("scene-legacy");

  await save(
    binding,
    doc(
      { text: "設置", marks: setup("legacy-setup") },
      {
        text: "回収",
        marks: [["foreshadowPayoff", { foreshadowId: "legacy-payoff" }]],
      },
    ),
  );

  expect(await setupRows("legacy-setup")).toEqual([
    { from_pos: 1, is_orphan: 0 },
  ]);
  expect(
    await rows(
      "SELECT payoff_scene_id FROM foreshadows WHERE id = 'legacy-payoff'",
    ),
  ).toEqual([{ payoff_scene_id: "scene-legacy" }]);
});

it("伏線を削除した後も、印の残る本文を保存できる", async () => {
  await foreshadow("deleted");
  let binding = await scene("scene-deleted");
  binding = await save(
    binding,
    doc({ text: "本文", marks: setup("deleted", 0) }),
  );
  const [{ version }] = await rows<{ version: number }>(
    "SELECT version FROM foreshadows WHERE id = 'deleted'",
  );
  const api = await renderer("@/features/foreshadow/api");
  await api.deleteForeshadow("deleted", version, PROJECT);

  await save(
    binding,
    doc({ text: "本文", marks: setup("deleted", version) }, { text: "追" }),
  );

  expect(await setupRows("deleted")).toEqual([]);
});

it("開いた後に題が変わっても、印より前に打って保存できる", async () => {
  await foreshadow("renamed");
  let binding = await scene("scene-renamed");
  binding = await save(
    binding,
    doc({ text: "本文", marks: setup("renamed", 0) }),
  );
  const [{ version }] = await rows<{ version: number }>(
    "SELECT version FROM foreshadows WHERE id = 'renamed'",
  );
  const api = await renderer("@/features/foreshadow/api");
  await api.updateForeshadow(
    "renamed",
    { title: "新しい題" },
    version,
    PROJECT,
  );

  await save(
    binding,
    doc({ text: "前" }, { text: "本文", marks: setup("renamed", version) }),
  );

  expect(await setupRows("renamed")).toEqual([{ from_pos: 2, is_orphan: 0 }]);
  expect(
    await rows("SELECT title FROM foreshadows WHERE id = 'renamed'"),
  ).toEqual([{ title: "新しい題" }]);
});

it("印の付いた文を消して保存できる（版の控えが無い形）", async () => {
  await foreshadow("kept");
  await foreshadow("removed");
  let binding = await scene("scene-removed");
  binding = await save(
    binding,
    doc(
      { text: "残る", marks: setup("kept", 0) },
      { text: "消す", marks: setup("removed", 0) },
    ),
  );

  await save(binding, doc({ text: "残る", marks: setup("kept", 0) }));

  expect(await setupRows("removed")).toEqual([{ from_pos: 3, is_orphan: 1 }]);
});

it("最後の設置を消した後に取り消すと、古い一覧の「破棄」は行を消さない", async () => {
  await foreshadow("stale-list");
  const marked = () =>
    doc({ text: "設置", marks: setup("stale-list") }, { text: "の文" });
  const unmarked = () => doc({ text: "の文" });
  const stored = () =>
    rows(
      "SELECT strength, is_orphan FROM foreshadow_setups WHERE id = 'setup-stale-list'",
    );
  const { useForeshadowStore } = await renderer(
    "@/features/foreshadow/foreshadowStore",
  );
  const list = async () => {
    await useForeshadowStore.getState().load(PROJECT);
    await useForeshadowStore.getState().loadSetups("stale-list");
  };
  const shown = () =>
    useForeshadowStore
      .getState()
      .setupsByForeshadowId["stale-list"]!.map((row) => row.isOrphan);
  const discard = () =>
    useForeshadowStore.getState().removeSetup("setup-stale-list", "stale-list");

  let binding = await save(await scene("scene-stale-list"), marked());
  const [{ version }] = await rows<{ version: number }>(
    "SELECT version FROM foreshadows WHERE id = 'stale-list'",
  );
  const api = await renderer("@/features/foreshadow/api");
  await api.setSetupStrength("setup-stale-list", "strong", version);

  binding = await save(binding, unmarked());
  expect(await stored()).toEqual([{ strength: "strong", is_orphan: 1 }]);
  await list();
  expect(shown()).toEqual([true]);

  // 取り消して保存しても、開いている一覧は「孤立」のまま。
  binding = await save(binding, marked());
  await discard();
  expect(await stored()).toEqual([{ strength: "strong", is_orphan: 0 }]);
  expect(shown()).toEqual([false]);

  // 本当に孤立した設置は破棄できる。
  await save(binding, unmarked());
  await list();
  await discard();
  expect(await stored()).toEqual([]);
  expect(shown()).toEqual([]);
});

it("一括変更で名前の長さが変わっても、印は同じ文字に付いたまま開いて保存できる", async () => {
  await foreshadow("bulk-renamed");
  await save(
    await scene("scene-bulk-renamed"),
    doc(
      { text: "太郎は銀の" },
      { text: "鍵", marks: setup("bulk-renamed") },
      { text: "を拾う" },
    ),
  );
  const names = {
    projectId: PROJECT,
    entryId: "hero",
    oldName: "太郎",
    newName: "次郎丸",
  };
  const codex = await renderer("@/features/codex/api");
  await codex.createCodexEntry({
    id: names.entryId,
    projectId: PROJECT,
    type: "character",
    name: names.newName,
  });
  const rename = await renderer("@/features/codex/rename/renameEngine");
  const { occurrences } = await rename.prepareRenamePropagation(names);
  expect(
    await rename.applyRenamePropagation({ ...names, selected: occurrences }),
  ).toEqual({ applied: 1 });
  const position = async () => (await setupRows("bulk-renamed"))[0];
  expect(await position()).toEqual({ from_pos: 7, is_orphan: 0 });
  const { useGlobalHistoryStore } = await renderer(
    "@/store/globalHistoryStore",
  );
  await useGlobalHistoryStore.getState().undo();
  expect(await position()).toEqual({ from_pos: 6, is_orphan: 0 });
  await useGlobalHistoryStore.getState().redo();
  expect(await position()).toEqual({ from_pos: 7, is_orphan: 0 });

  // 開いて、印より前に打って保存する。
  const sidecars = await renderer("@/features/editor/document/sceneSidecars");
  const [stored] = await rows<{ content: string; version: number }>(
    "SELECT content, version FROM tree_nodes WHERE id = 'scene-bulk-renamed'",
  );
  const editor = new Editor({
    extensions,
    content: JSON.parse(stored!.content),
  });
  sidecars.applySceneSidecars(
    editor,
    "scene-bulk-renamed",
    await sidecars.loadSceneSidecars("scene-bulk-renamed", PROJECT),
    () => false,
  );
  const marked: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.marks.length > 0) marked.push(node.text ?? "");
  });
  expect(marked).toEqual(["鍵"]);
  editor.commands.insertContentAt(1, "夜、");
  await save(
    {
      kind: "tree",
      id: "scene-bulk-renamed",
      nodeType: "scene",
      storage: "database",
      loadedVersion: stored!.version,
    },
    editor.state.doc,
  );
  editor.destroy();
  expect(await position()).toEqual({ from_pos: 9, is_orphan: 0 });
});

it("行から付けた印は、作者が消して保存した時だけ孤立し、取り消すと戻る", async () => {
  const id = "scene-row-marks";
  const text = "銀の鍵を拾い、赤い糸を結ぶ。";
  let binding = await save(await scene(id), doc({ text }));
  const api = await renderer("@/features/foreshadow/api");
  const place = async (name: string, fromPos: number) => {
    const { version } = (await foreshadow(name)) as { version: number };
    await api.createForeshadowSetup(
      {
        id: `setup-${name}`,
        foreshadowId: name,
        sceneId: id,
        fromPos,
        toPos: fromPos + 1,
      },
      version,
    );
  };
  await place("row-key", 3);
  await place("row-thread", 10);

  const sidecars = await renderer("@/features/editor/document/sceneSidecars");
  const shown = await renderer(
    "@/features/editor/document/shownForeshadowMarks",
  );
  const editor = new Editor({ extensions, content: doc({ text }).toJSON() });
  sidecars.applySceneSidecars(
    editor,
    id,
    await sidecars.loadSceneSidecars(id, PROJECT),
    () => false,
  );
  shown.recordShownForeshadowMarks(editor);
  // 開いた後に、印の無い行ができた。
  await place("row-later", 1);

  const saveShown = async () => {
    const { doc: next } = editor.state;
    binding = await save(
      binding,
      next,
      shown.removedForeshadowMarks(editor, next),
    );
    shown.recordShownForeshadowMarks(editor);
  };
  const orphans = async () =>
    Object.fromEntries(
      (
        await rows<{ foreshadow_id: string; is_orphan: number }>(
          "SELECT foreshadow_id, is_orphan FROM foreshadow_setups WHERE scene_id = ?",
          [id],
        )
      ).map((row) => [row.foreshadow_id, row.is_orphan]),
    );

  editor.commands.deleteRange({ from: 3, to: 4 });
  await saveShown();
  expect(await orphans()).toEqual({
    "row-key": 1,
    "row-thread": 0,
    "row-later": 0,
  });

  editor.commands.undo();
  await saveShown();
  expect(await orphans()).toEqual({
    "row-key": 0,
    "row-thread": 0,
    "row-later": 0,
  });
  expect(await setupRows("row-key")).toEqual([{ from_pos: 3, is_orphan: 0 }]);
  editor.destroy();
});

it("移した回収は、移す前の場面の残りの印では戻らない", async () => {
  await foreshadow("moved");
  const payoffScene = async () =>
    (
      await rows<{ payoff_scene_id: string | null }>(
        "SELECT payoff_scene_id FROM foreshadows WHERE id = 'moved'",
      )
    )[0]!.payoff_scene_id;
  const old: [string, Record<string, unknown>][] = [
    ["foreshadowPayoff", { foreshadowId: "moved", baseVersion: 0 }],
  ];
  const from = await save(
    await scene("moved-from"),
    doc({ text: "回収", marks: old }),
  );
  expect(await payoffScene()).toBe("moved-from");

  // 新しく置いた印は、版が古くても付く。
  await save(await scene("moved-to"), doc({ text: "回収", marks: old }));
  expect(await payoffScene()).toBe("moved-to");

  // 移す前の場面に残った印は、行を戻さない。
  await save(from, doc({ text: "前" }, { text: "回収", marks: old }));
  expect(await payoffScene()).toBe("moved-to");
});

it("ノートの伏線は、版の無い印で行を持ち、打って保存し、題を変えた後も保存できる", async () => {
  await foreshadow("in-note");
  const anchors = () =>
    rows(
      `SELECT f.title, f.payoff_scene_id, f.payoff_from_pos, s.scene_id, s.from_pos, s.is_orphan
         FROM foreshadows f JOIN foreshadow_setups s ON s.foreshadow_id = f.id
        WHERE f.id = 'in-note'`,
    );
  const marked = (prefix: string) =>
    doc(
      ...(prefix ? [{ text: prefix }] : []),
      {
        text: "設置",
        marks: [
          [
            "foreshadowSetup",
            { setupId: "note-setup", foreshadowId: "in-note" },
          ],
        ],
      },
      {
        text: "回収",
        marks: [["foreshadowPayoff", { foreshadowId: "in-note" }]],
      },
    );

  let binding = await save(await scene("the-note", "note"), marked(""));
  binding = await save(binding, marked("前"));
  expect(await anchors()).toEqual([
    {
      title: "in-note",
      payoff_scene_id: "the-note",
      payoff_from_pos: 4,
      scene_id: "the-note",
      from_pos: 2,
      is_orphan: 0,
    },
  ]);

  const api = await renderer("@/features/foreshadow/api");
  const [row] = await rows<{ version: number }>(
    "SELECT version FROM foreshadows WHERE id = 'in-note'",
  );
  await api.updateForeshadow(
    "in-note",
    { title: "改題" },
    row!.version,
    PROJECT,
  );
  await save(binding, marked("前々"));
  expect(await anchors()).toEqual([
    expect.objectContaining({ title: "改題", payoff_from_pos: 5, from_pos: 3 }),
  ]);
});
