// @vitest-environment happy-dom
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Editor } from "@tiptap/core";
import { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import {
  authorshipTotal,
  countJsonOrPlain,
} from "../shared/authorshipCount.js";
import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";

const projectId = "default-project";
const sessionId = "scene-authorship";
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
    getPath: () => root,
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderer(specifier: string): Promise<Record<string, any>> {
  return import(/* @vite-ignore */ specifier);
}

let root: string;
let backend: NapiBackendLike | undefined;
let route: (
  command: string,
  args: Record<string, unknown>,
) => Promise<Envelope>;
let history: () => {
  clear(): void;
  undo(): Promise<void>;
  redo(): Promise<void>;
};
let trash: () => { resetForProject(id: string): void };
let schema: Editor["schema"];
let referenceId: string;
const editors: Editor[] = [];

function ok<T>(result: Envelope): T {
  if (!result.ok) throw new Error(result.error);
  return result.value as T;
}

beforeAll(async () => {
  root = realpathSync(
    mkdtempSync(path.join(process.cwd(), ".scene-authorship-")),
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
  const workspacePath = path.join(root, "workspace");
  ok(await route("open_workspace", { path: workspacePath }));
  vi.stubGlobal("grimodex", { invoke: route, listen: async () => () => {} });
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
  const { registerRestoredLinkListsReloader } = await renderer(
    "@/features/trash-bin/restoreLinks",
  );
  registerRestoredLinkListsReloader(async () => {});
  history = (await renderer("@/store/globalHistoryStore")).useGlobalHistoryStore
    .getState;
  trash = (await renderer("@/features/trash-bin/trashBinStore"))
    .useTrashBinStore.getState;
  referenceId = await createScene(docJson(para()));
  const probe = await editorFor(referenceId);
  schema = probe.schema;
  probe.destroy();
  editors.pop();
});

beforeEach(() => {
  mocks.toastError.mockClear();
  history().clear();
  trash().resetForProject(projectId);
});

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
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

const timestamp = "2026-01-01T00:00:00Z";
const plain = (text: string) => ({ type: "text", text });
const mk = (
  text: string,
  source: "human" | "ai" | "unknown",
  extra: Record<string, unknown> = {},
) => ({
  ...plain(text),
  marks: [{ type: "authorship", attrs: { source, timestamp, ...extra } }],
});
const para = (...content: unknown[]) => ({ type: "paragraph", content });
const docJson = (...content: unknown[]) =>
  JSON.stringify({ type: "doc", content });
const docOf = (json: string) => PMNode.fromJSON(schema, JSON.parse(json));
const manual = {
  model: "m",
  chatMessageId: "chat",
  traceId: "trace",
  manualOverride: true,
  originalLength: 3,
  toolName: "tool",
  toolVersion: "1",
};
const rich = (name: string) =>
  docJson(
    para(
      plain(name),
      mk("🙂e\u0301", "ai", manual),
      { type: "ruby", attrs: { base: "空", ruby: "そら" } },
      { type: "mention", attrs: { id: "ref", label: "名前" } },
      { type: "hardBreak" },
      mk("甲", "unknown"),
    ),
    { type: "paragraph" },
    {
      type: "bulletList",
      content: [{ type: "listItem", content: [para(mk("乙", "human"))] }],
    },
    { type: "blockquote", content: [para(mk("丙", "ai"))] },
  );

function chars(doc: PMNode) {
  const out: unknown[] = [];
  doc.descendants((node, pos) => {
    if (!node.isText) return;
    const attrs = node.marks.find((m) => m.type.name === "authorship")?.attrs;
    for (const ch of node.text ?? "") {
      out.push([pos, ch, attrs ?? null]);
      pos += ch.length;
    }
  });
  return out;
}

async function readRow(id: string) {
  type Row = { content: string; version: number };
  const { rows } = ok<{ rows: Row[] }>(
    await route("db_execute", {
      sql: "SELECT content, version FROM tree_nodes WHERE id = ?",
      params: [id],
      method: "all",
    }),
  );
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

async function spans(id: string) {
  const { loadAuthorshipSpans } = await renderer("@/features/attribution/api");
  const rows: {
    id: string;
    nodeId: string;
    fromPos: number;
    toPos: number;
    source: string;
  }[] = await loadAuthorshipSpans(id);
  return rows.sort((a, b) => a.fromPos - b.fromPos);
}

async function writeRows(id: string, doc: PMNode) {
  const { saveAuthorshipSpans } = await renderer("@/features/attribution/api");
  await saveAuthorshipSpans(id, doc);
}

async function spanValues(id: string) {
  return (await spans(id)).map(({ id: _id, nodeId: _nodeId, ...row }) => row);
}

// 別の場面に製品の extractDbSpans 経由で書き、所有者と行 ID 以外を比較する。
async function expectBodyAndRows(id: string, expected: PMNode) {
  const actual = docOf((await readRow(id)).content);
  expect(chars(actual)).toEqual(chars(expected));
  await writeRows(referenceId, expected);
  expect(await spanValues(id)).toEqual(await spanValues(referenceId));
}

async function createScene(content: string) {
  const id = crypto.randomUUID();
  const { createNode } = await renderer("@/features/tree/api");
  const { useTreeStore } = await renderer("@/features/tree/treeStore");
  await createNode({
    id,
    projectId,
    nodeType: "scene",
    title: id,
    sortOrder: "a0",
    content,
  });
  await useTreeStore.getState().loadTree(projectId, 1);
  return id;
}

async function saveDoc(id: string, doc: PMNode) {
  const { persistSceneBody } = await renderer(
    "@/features/editor/persistSceneBody",
  );
  const row = await readRow(id);
  const persisted = await persistSceneBody(id, doc, {
    baseVersion: row.version,
    unplacedBeatsDoc: "[]",
    writer: "editor-autosave",
  });
  expect(persisted.contentVersion).toBeGreaterThan(row.version);
}

async function editorFor(id: string) {
  const { getEditorExtensions } = await renderer(
    "@/features/editor/extensions",
  );
  const editor = new Editor({
    extensions: getEditorExtensions({
      getTreeNodeId: () => id,
      setMentionPopup: () => {},
    }),
  });
  editors.push(editor);
  return editor;
}

async function openScene(id: string) {
  const editor = await editorFor(id);
  editor.commands.setContent(JSON.parse((await readRow(id)).content), {
    emitUpdate: false,
    errorOnInvalidContent: true,
  });
  const { loadSceneSidecars, applySceneSidecars } = await renderer(
    "@/features/editor/document/sceneSidecars",
  );
  const sidecars = await loadSceneSidecars(id, projectId);
  expect(sidecars.errors).toEqual([]);
  expect(applySceneSidecars(editor, id, sidecars, () => false)).toBe("applied");
  return editor;
}

async function roundTrip(id: string, expected: PMNode) {
  const editor = await openScene(id);
  expect(chars(editor.state.doc)).toEqual(chars(expected));
  await saveDoc(id, editor.state.doc);
  editor.destroy();
  await expectBodyAndRows(id, expected);
  expect(chars((await openScene(id)).state.doc)).toEqual(chars(expected));
}

it.each([false, true])("版を復元して開き直す（印あり=%s）", async (marked) => {
  const { createRevision } = await renderer("@/features/revision/api");
  const { restoreSceneRevisionNative } = await renderer(
    "@/features/revision/revisionRestoreNative",
  );
  const content = marked ? rich("復元") : docJson(para(plain("甲乙丙丁")));
  const id = await createScene(content);
  const revision = await createRevision({
    scope: { projectId, isCurrent: () => true },
    entityType: "scene",
    entityId: id,
    content,
    snapshotType: "manual",
  });
  await saveDoc(
    id,
    docOf(docJson(para(mk("追記", "ai"), mk("本文", "unknown")))),
  );
  const cur = await readRow(id);
  const before = await spans(id);
  expect(before).toHaveLength(2);
  await restoreSceneRevisionNative({
    entityType: "scene",
    entityId: id,
    content,
    requestId: crypto.randomUUID(),
    sessionId,
    projectId,
    revisionId: revision.id,
    currentContent: cur.content,
    expectedVersion: cur.version,
    charCount: authorshipTotal(countJsonOrPlain(content)),
    placedBeatPreview: null,
  });
  if (marked) {
    await expectBodyAndRows(id, docOf(content));
    await roundTrip(id, docOf(content));
  } else {
    expect((await readRow(id)).content).toBe(content);
    expect(await spans(id)).toEqual(before);
    await roundTrip(
      id,
      docOf(docJson(para(mk("甲乙", "ai"), mk("丙丁", "unknown")))),
    );
  }
});

async function rename(id: string, oldName: string, newName: string) {
  const { createCodexEntry } = await renderer("@/features/codex/api");
  const { summaryDraftFromStored } = await renderer(
    "@/features/codex/components/summaryDraft",
  );
  const { prepareRenamePropagation, applyRenamePropagation } = await renderer(
    "@/features/codex/rename/renameEngine",
  );
  const entryId = crypto.randomUUID();
  await createCodexEntry(
    {
      id: entryId,
      projectId,
      type: "character",
      name: oldName,
      content: docJson(para(plain(oldName))),
      summary: summaryDraftFromStored(docJson(para(plain("概要")))),
    },
    { summaryForm: "stored" },
  );
  const args = { projectId, entryId, oldName, newName };
  const { occurrences } = await prepareRenamePropagation(args);
  const selected = occurrences.filter(
    (o: { source: { refId: string }; ruby?: boolean }) =>
      o.source.refId === id && !o.ruby,
  );
  expect(selected).toHaveLength(1);
  expect((await applyRenamePropagation({ ...args, selected })).applied).toBe(1);
}

it.each([
  ["甲野", "甲野一郎"],
  ["乙野次郎", "乙野"],
])("改名して開き直す（%s → %s）", async (from, to) => {
  const id = await createScene(docJson(para()));
  await saveDoc(id, docOf(rich(from)));
  await rename(id, from, to);
  await expectBodyAndRows(id, docOf(rich(to)));
  await roundTrip(id, docOf(rich(to)));
});

it("改名の取消しで本文と行を戻す", async () => {
  const id = await createScene(rich("丙野"));
  await rename(id, "丙野", "丙野三郎");
  await expectBodyAndRows(id, docOf(rich("丙野三郎")));
  await history().undo();
  await expectBodyAndRows(id, docOf(rich("丙野")));
  await roundTrip(id, docOf(rich("丙野")));
});

it("手で設定した印の全属性を開いて保存する", async () => {
  const id = await createScene(docJson(para()));
  const doc = docOf(rich("手動"));
  await saveDoc(id, doc);
  await roundTrip(id, doc);
});

it("印のある場面の一部を行でなく本文から読む", async () => {
  const { updateNode } = await renderer("@/features/tree/api");
  const doc = docOf(docJson(para(plain("甲"), mk("乙", "human"))));
  const id = await createScene(JSON.stringify(doc.toJSON()));
  await writeRows(id, docOf(docJson(para(mk("甲乙", "ai")))));
  const before = await spans(id);
  await updateNode(id, { title: "題" });
  expect(await spans(id)).toEqual(before);
  await roundTrip(id, doc);
});

it.each([false, true])("伏線の挿入後に開く（開いた場面=%s）", async (open) => {
  const { prepareForeshadowBody, insertForeshadowText, writeForeshadowBody } =
    await renderer("@/features/foreshadow/foreshadowSceneBody");
  const { onSceneVersionHandoff } = await renderer(
    "@/features/editor/sceneVersionHandoff",
  );
  const id = await createScene(rich("伏線"));
  const editor = open ? await openScene(id) : await editorFor(id);
  if (open) editor.commands.setTextSelection(1);
  const { version } = await readRow(id);
  const stop = open
    ? onSceneVersionHandoff(id, vi.fn(), () => ({
        editor,
        version,
        dirty: false,
      }))
    : undefined;
  try {
    const body = await prepareForeshadowBody(
      id,
      projectId,
      version,
      open ? editor : undefined,
    );
    expect(!!body.state).toBe(open);
    const state =
      body.state ?? EditorState.create({ doc: docOf(body.content) });
    const doc: PMNode = insertForeshadowText(editor, state, "追加", {
      setupId: "setup",
      foreshadowId: "fs",
      baseVersion: 0,
    });
    const insertedAt = doc
      .nodeAt(1)
      ?.marks.find((m) => m.type.name === "authorship")?.attrs.timestamp;
    expect(insertedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const expected = EditorState.create({ doc: docOf(rich("伏線")) }).tr.insert(
      1,
      schema.text("追加", [
        schema.mark("authorship", { source: "ai", timestamp: insertedAt }),
      ]),
    ).doc;
    expect(chars(doc)).toEqual(chars(expected));
    await writeForeshadowBody(body, doc, []);
    await expectBodyAndRows(id, expected);
    expect(chars((await openScene(id)).state.doc)).toEqual(chars(expected));
  } finally {
    stop?.();
  }
});

it("Markdown の取込みと同じ本文 patch で行を更新する", async () => {
  const { saveSceneContent } = await renderer("@/features/tree/api");
  const { markdownToPmJson } = await renderer(
    "@/features/external-mount/markdownBridge",
  );
  const id = await createScene(docJson(para()));
  await saveDoc(id, docOf(rich("元")));
  for (const content of [
    rich("置換した本文"),
    JSON.stringify(markdownToPmJson("取込み")),
  ]) {
    await saveSceneContent(id, {
      projectId,
      content,
      baseVersion: (await readRow(id)).version,
    });
    await expectBodyAndRows(id, docOf(content));
  }
});

async function rowsOnly() {
  const id = await createScene(docJson(para(plain("丁野甲乙"))));
  const expected = docOf(
    docJson(para(plain("丁野"), mk("甲", "ai"), mk("乙", "unknown"))),
  );
  await writeRows(id, expected);
  expect(await spans(id)).toHaveLength(2);
  return { id, expected };
}

it("行だけの場面を開いて保存し AI と不明の印を読む", async () => {
  const { id, expected } = await rowsOnly();
  await roundTrip(id, expected);
});

it("行だけの場面で伏線を挿入し、取消し・やり直しで作者の範囲を戻す", async () => {
  const { useForeshadowStore } = await renderer(
    "@/features/foreshadow/foreshadowStore",
  );
  const { useEditorStore } = await renderer("@/features/editor/editorStore");
  const { useTreeStore } = await renderer("@/features/tree/treeStore");
  const { onSceneVersionHandoff } = await renderer(
    "@/features/editor/sceneVersionHandoff",
  );
  const { id, expected } = await rowsOnly();
  const before = await spanValues(id);
  const editor = await openScene(id);
  expect(chars(editor.state.doc)).toEqual(chars(expected));
  editor.commands.setTextSelection(1);
  const { id: foreshadowId } = await useForeshadowStore.getState().create({
    projectId,
    title: "伏線",
    intent: null,
    loadBearing: null,
  });
  useForeshadowStore.setState({
    proposeResults: {
      [foreshadowId]: [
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
  const { version } = await readRow(id);
  const stop = onSceneVersionHandoff(id, vi.fn(), () => ({
    editor,
    version,
    dirty: false,
  }));
  const previousScene = useTreeStore.getState().activeSceneId;
  useTreeStore.getState().setActiveScene(id);
  useEditorStore.getState().setEditor(editor);
  try {
    await useForeshadowStore.getState().adoptInsertedNewSetup(foreshadowId, 0);
  } finally {
    stop();
    useEditorStore.getState().setEditor(null);
    useTreeStore.getState().setActiveScene(previousScene);
  }
  const inserted = docOf((await readRow(id)).content);
  expect(inserted.textContent).toBe("追加丁野甲乙");
  const after = await spanValues(id);
  expect.soft(after).toMatchObject([
    { fromPos: 1, toPos: 3, source: "ai" },
    { fromPos: 5, toPos: 6, source: "ai" },
    { fromPos: 6, toPos: 7, source: "unknown" },
  ]);
  await history().undo();
  await expectBodyAndRows(id, expected);
  expect(await spanValues(id)).toEqual(before);
  await history().redo();
  await expectBodyAndRows(id, inserted);
  expect(await spanValues(id)).toEqual(after);
});

it.each([
  [
    "末尾",
    {},
    "丁野甲乙追加",
    [
      { fromPos: 3, toPos: 4, source: "ai", timestamp },
      { fromPos: 4, toPos: 5, source: "unknown", timestamp },
      { fromPos: 7, toPos: 9, source: "ai" },
    ],
  ],
  [
    "錨の前",
    { mode: "insert", anchorText: "丁野", anchorPosition: "before" },
    "追加丁野甲乙",
    [
      { fromPos: 1, toPos: 3, source: "ai" },
      { fromPos: 7, toPos: 8, source: "ai", timestamp },
      { fromPos: 8, toPos: 9, source: "unknown", timestamp },
    ],
  ],
])(
  "行だけの場面の%sに本文提案を自動で入れ、元の行を残す",
  async (_place, anchor, text, rows) => {
    const { loadProposedProseById } = await renderer(
      "@/features/agent-writes/prose",
    );
    const { autoApplyProseProposal } = await renderer(
      "@/features/agent-writes/autoApplyProse",
    );
    const { id } = await rowsOnly();
    const { stagingId } = JSON.parse(
      await backend!.agentProposeSceneBody({
        projectId,
        sessionId,
        sceneId: id,
        proposedContent: "追加",
        mode: "append",
        sourceSurface: "in-app-agent",
      }),
    );
    const scope = { projectId, sceneId: id };
    const proposal = await loadProposedProseById(stagingId, scope);

    expect(await autoApplyProseProposal({ ...proposal, ...anchor })).toEqual({
      applied: true,
    });

    expect(await loadProposedProseById(stagingId, scope)).toBeNull();
    const saved = docOf((await readRow(id)).content);
    expect(saved.textContent).toBe(text);
    expect(await spanValues(id)).toMatchObject(rows);
    expect(chars((await openScene(id)).state.doc)).toEqual(chars(saved));
  },
);

it("行だけの場面を改名すると行を維持し、印入りの本文 patch で行を作り直す", async () => {
  const { updateNode } = await renderer("@/features/tree/api");
  const { id } = await rowsOnly();
  const before = await spans(id);
  await rename(id, "丁野", "丁野四郎");
  expect((await readRow(id)).content).toContain("丁野四郎");
  expect(await spans(id)).toEqual(before);
  const content = rich("差替え");
  await updateNode(id, { content });
  await expectBodyAndRows(id, docOf(content));
});

it("作品の取込み直後の行を本文と照合する", async () => {
  const { importTree } = await renderer("@/features/import/importApi");
  const id = crypto.randomUUID();
  const content = rich("取込み");
  const { captureImportDestination } = await renderer(
    "@/features/import/importDestination",
  );
  const result = await importTree(captureImportDestination(), [
    { kind: "scene", id, title: id, bodyProseMirror: content },
  ]);
  expect(result.errors).toEqual([]);
  expect(result.sceneIds).toEqual([id]);
  await expectBodyAndRows(id, docOf(content));
});

it.each(["ツリー削除の取消し", "ゴミ箱からの復元"])(
  "%s 直後の行を本文と照合する",
  async (action) => {
    const { useTreeStore } = await renderer("@/features/tree/treeStore");
    const content = rich("削除");
    const id = await createScene(content);
    expect(await useTreeStore.getState().deleteNode(id)).toBe(true);
    expect(await spans(id)).toEqual([]);
    if (action === "ツリー削除の取消し") {
      await history().undo();
      await expectBodyAndRows(id, docOf(content));
    } else {
      const { flushPendingTrashItemsStrict } = await renderer(
        "@/features/trash-bin/trashBinStore",
      );
      const { listTrashItems, restoreStructuralTrashItem } = await renderer(
        "@/features/trash-bin/api",
      );
      await flushPendingTrashItemsStrict();
      const items = await listTrashItems(projectId);
      const item = items.find(
        (entry: { payload: { originalId?: string } }) =>
          entry.payload.originalId === id,
      );
      const { newId } = await restoreStructuralTrashItem(item);
      expect(newId).not.toBe(id);
      await expectBodyAndRows(newId, docOf(content));
    }
  },
);

it.each(["v2", "v2_en"])(
  "%s の全行を本文と照合し、開かずに改名する",
  async (file) => {
    const seed: {
      tree_nodes: { id: string; content: string }[];
      authorship_spans: {
        node_id: string;
        from_pos: number;
        to_pos: number;
        source: string;
        model: string | null;
        timestamp: string;
      }[];
    } = JSON.parse(
      readFileSync(
        path.join(
          process.cwd(),
          `src-tauri/resources/sample_project/${file}.json`,
        ),
        "utf8",
      ),
    );
    expect(seed.authorship_spans).toHaveLength(17);
    const type = schema.marks.authorship!;
    for (const node of seed.tree_nodes) {
      const rows = seed.authorship_spans.filter((s) => s.node_id === node.id);
      if (!rows.length) continue;
      const doc = docOf(node.content);
      const tr = EditorState.create({ doc }).tr.removeMark(
        0,
        doc.content.size,
        type,
      );
      for (const row of rows) {
        tr.addMark(
          row.from_pos,
          row.to_pos,
          type.create({
            source: row.source,
            model: row.model,
            timestamp: row.timestamp,
          }),
        );
      }
      expect(doc.eq(tr.doc), node.id).toBe(true);
      if (node.id !== "sample-scene-1") continue;
      const id = await createScene(node.content);
      // 英単語の途中ではなく語の末尾までを改名対象にする。
      const oldName = doc.firstChild!.textContent.match(/^.{8}[a-zA-Z]*/u)![0];
      const newName = `改名${file}`;
      await rename(id, oldName, newName);
      tr.replaceWith(
        1,
        1 + oldName.length,
        schema.text(newName, doc.nodeAt(1)!.marks),
      );
      await expectBodyAndRows(id, tr.doc);
    }
  },
);
