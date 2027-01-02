// @vitest-environment happy-dom
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";
import {
  summaryDocFromPlain,
  summaryPlain,
} from "../shared/summaryDocument.js";
import { openSqliteInChildProcess } from "./sqliteChildProcess.testSupport.js";

type Handler = (
  event: unknown,
  command: string,
  args: unknown,
) => Promise<Envelope>;
type Route = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<Envelope>;

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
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
  getRecorderSessionId: () => "codex-history-feed-test",
  recordChangeEvent: vi.fn(),
  acquireTimelapseReplacementFence: () => ({
    commit: vi.fn(),
    release: vi.fn(),
  }),
  isTimelapseReplacementFenceActiveForDocument: () => false,
  subscribeTimelapseReplacementFence: () => () => {},
  flushStrict: vi.fn(async () => {}),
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

// Keep renderer imports out of the Electron tsc project, as in the related pipeline specs.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderer(specifier: string): Promise<Record<string, any>> {
  return import(/* @vite-ignore */ specifier);
}

// 削除の確認ゲートを、許可の代役で登録する（この試験は削除の後の挙動を見る。確認の判断は別の試験で扱う）。
beforeAll(async () => {
  const gate = await renderer("@/features/tree/deleteConfirmGate");
  gate.registerDeleteConfirmGate(async () => true);
});

const ADDON = path.join(
  path.resolve(__dirname, "..", ".."),
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const projectId = "default-project";

let root: string | undefined;
let backend: NapiBackendLike | undefined;
let route: Route;
let bridge: { invoke: Route; listen: () => () => void };
let history: () => {
  past: unknown[];
  future: unknown[];
  clear: () => void;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  push: (action: {
    kind: "codex";
    label: string;
    undo: () => Promise<void>;
    redo: () => Promise<void>;
  }) => void;
};
type Seen = { version: number; type: string; summary: string | null };
let codex: () => {
  entries: ({ id: string } & Seen)[];
  create: (
    data: { type: string; name: string; summary?: string },
    options?: { summaryForm?: "stored" },
  ) => Promise<{ id: string }>;
  updateText: (
    id: string,
    patch: { summary: string },
    options?: { summaryForm: "stored" },
  ) => Promise<{ persisted: boolean }>;
  update: (
    id: string,
    patch: { name: string } | { summary: string },
    options: { baseVersion: number },
  ) => Promise<{ persisted: boolean }>;
  remove: (id: string) => Promise<boolean>;
  loadEntries: () => Promise<void>;
  saveTypeAndSummary: (
    id: string,
    patch: { type: string; summary?: string },
    seen: Seen,
  ) => Promise<
    | { status: "saved"; seen: Seen }
    | { status: "conflict" }
    | { status: "failed" }
  >;
  registerRubyReading: (
    id: string,
    name: string,
    reading: string,
  ) => Promise<boolean>;
};

function ok<T>(result: Envelope): T {
  if (!result.ok) throw new Error(result.error);
  return result.value as T;
}

beforeAll(async () => {
  root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "grimodex-codex-history-")),
  );
  const appData = path.join(root, "app-data");
  mkdirSync(appData);
  const { Backend } = createRequire(import.meta.url)(ADDON) as {
    Backend: new (appData: string) => NapiBackendLike;
  };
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
  if (!handler) throw new Error("Main did not register the invoke handler");
  const event = {
    sender: { id: 7, isDestroyed: () => false, once: () => undefined },
  };
  route = (command, args = {}) => handler(event, command, args);

  const workspacePath = path.join(root, "workspace");
  ok(await route("open_workspace", { path: workspacePath }));
  // この試験は窓の間の通知を受けない。購読は解除の関数だけを返す。
  bridge = { invoke: route, listen: () => () => {} };
  vi.stubGlobal("grimodex", bridge);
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

  const { useGlobalHistoryStore } = await renderer(
    "@/store/globalHistoryStore",
  );
  const { useCodexStore } = await renderer("@/features/codex/codexStore");
  history = useGlobalHistoryStore.getState;
  codex = useCodexStore.getState;
});

afterAll(async () => {
  vi.unstubAllGlobals();
  if (backend) {
    const wire = await backend.shutdownWorkspaceLifecycle!();
    expect(JSON.parse(wire).status).toBe("closed");
  }
  if (root) rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  history().clear();
  mocks.toastError.mockClear();
  mocks.toastWarning.mockClear();
});

afterEach(() => {
  expect(mocks.toastError).not.toHaveBeenCalled();
  expect(mocks.toastWarning).not.toHaveBeenCalled();
});

async function query<T>(sql: string, params: unknown[]) {
  return ok<{ rows: T[] }>(
    await route("db_execute", { sql, params, method: "all" }),
  ).rows;
}

const labels = {
  codex_entries: "name",
  snippets: "title",
  tree_nodes: "title",
  events: "title",
  codex_entry_phases: "label",
} as const;

type Table = keyof typeof labels;

async function expectLabel(table: Table, id: string, label: string | null) {
  expect(
    await query(`SELECT ${labels[table]} AS label FROM ${table} WHERE id = ?`, [
      id,
    ]),
  ).toEqual(label === null ? [] : [{ label }]);
}

async function createCodex(name: string, summary?: string): Promise<string> {
  const { id } = await codex().create({ type: "character", name, summary });
  await expectLabel("codex_entries", id, name);
  return id;
}

async function saveCodex(id: string, name: string) {
  const store = codex();
  const entry = store.entries.find((candidate) => candidate.id === id);
  if (!entry) throw new Error(`Codex entry ${id} is missing from the store`);
  expect(
    await store.update(id, { name }, { baseVersion: entry.version }),
  ).toMatchObject({
    persisted: true,
  });
  await expectLabel("codex_entries", id, name);
}

it.each([0, 3])(
  "saves and deletes a Codex entry with %i Undo/Redo cycles",
  async (cycles) => {
    const id = await createCodex("Original");
    await saveCodex(id, "Edited");
    if (cycles === 0) {
      await history().undo();
      await expectLabel("codex_entries", id, "Original");
    }
    for (let cycle = 0; cycle < cycles; cycle += 1) {
      await history().undo();
      await expectLabel("codex_entries", id, "Original");
      await history().redo();
      await expectLabel("codex_entries", id, "Edited");
    }
    await saveCodex(id, "Saved");
    await codex().remove(id);
    await expectLabel("codex_entries", id, null);
    if (cycles === 3) {
      await history().undo();
      await expectLabel("codex_entries", id, "Saved");
      await saveCodex(id, "Saved after restore");
    }
  },
);

it("undoes and redoes two Codex edits in a row, then still saves", async () => {
  const id = await createCodex("Original");
  await saveCodex(id, "First");
  await saveCodex(id, "Second");
  for (let cycle = 0; cycle < 2; cycle += 1) {
    await history().undo();
    await expectLabel("codex_entries", id, "First");
    await history().undo();
    await expectLabel("codex_entries", id, "Original");
    await history().redo();
    await expectLabel("codex_entries", id, "First");
    await history().redo();
    await expectLabel("codex_entries", id, "Second");
  }
  await saveCodex(id, "Saved");
  await codex().remove(id);
  await expectLabel("codex_entries", id, null);
});

it("undoes a Codex creation after redoing it", async () => {
  const id = await createCodex("Created again");
  await history().undo();
  await expectLabel("codex_entries", id, null);
  await history().redo();
  await expectLabel("codex_entries", id, "Created again");
  await history().undo();
  await expectLabel("codex_entries", id, null);
});

async function createStoredSummary(
  summary: string,
  origin: "human" | "import",
) {
  const { createCanonicalWriteContext } = await renderer(
    "@/features/native-writes/writeContext",
  );
  const entryId = crypto.randomUUID();
  const payload = {
    ...createCanonicalWriteContext(origin),
    entryId,
    projectId,
    surface: "manual",
    typeSlug: "character",
    name: `Summary ${entryId}`,
    authorshipSpans: [],
    summary,
    summaryForm: "stored",
  };
  ok(await route("codex_create", { payload }));
  return readSummary(entryId);
}

it("保存値を指定して作成した項目の概要を同じ形で読み戻せる", async () => {
  const document = summaryDocFromPlain("文D");
  expect(await createStoredSummary(document, "human")).toBe(document);
});

it("復元で非正規の概要文書を渡しても、master と同じく作成が通り正規化して保存する", async () => {
  const { restoreCodexEntry } = await renderer(
    "@/features/trash-bin/restorers/codex",
  );
  const name = `復元 ${crypto.randomUUID()}`;
  const result = await restoreCodexEntry(
    {
      subKind: "codex-entry",
      payload: {
        category: "character",
        name,
        body: "{}",
        summary: '{"type": "doc"}',
        contextMode: "mentioned",
        childrenBudget: "compact",
      },
    },
    { projectId },
  );
  expect(result).toMatchObject({ ok: true });
  expect(
    await query("SELECT summary FROM codex_entries WHERE name = ?", [name]),
  ).toEqual([{ summary: "" }]);
});

function markedSummary() {
  const attrs = {
    source: "ai",
    timestamp: "10:00",
    model: "123",
    chatMessageId: "message",
    traceId: "trace",
    toolName: "tool",
    toolVersion: "1.0",
    manualOverride: true,
    originalLength: 2,
  };
  return JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text: "概要",
            marks: [{ type: "authorship", attrs }],
          },
        ],
      },
    ],
  });
}

it("項目の複製と別の作品からの複写で概要の出典が残る", async () => {
  const source = await createStoredSummary(markedSummary(), "human");
  expect(source).toBe(markedSummary());
  for (const origin of ["human", "import"] as const) {
    expect(await createStoredSummary(source, origin)).toBe(source);
  }
});

it("非正規の概要を複製すると写しだけが正規形になり AI の印を保つ", async () => {
  const { buildDuplicateCodexEntry } = await renderer(
    "@/features/codex/buildDuplicateCodexEntry",
  );
  const id = await createCodex("複製元");
  const raw = JSON.stringify(JSON.parse(markedSummary()), null, 2);
  const fixture = await openSqliteInChildProcess(
    path.join(root!, "workspace", "grimodex.db"),
  );
  try {
    await fixture
      .prepare("UPDATE codex_entries SET summary = ? WHERE id = ?")
      .run(raw, id);
  } finally {
    await fixture.close();
  }
  const read = (entryId: string) =>
    query("SELECT * FROM codex_entries WHERE id = ?", [entryId]);
  const source = await read(id);
  expect(source).toMatchObject([{ summary: raw }]);
  const data = await buildDuplicateCodexEntry(projectId, id);
  expect(data).toMatchObject({ summary: markedSummary() });
  const copy = await codex().create(data, { summaryForm: "stored" });
  expect(copy.id).not.toBe(id);
  expect(await read(copy.id)).toMatchObject([{ summary: markedSummary() }]);
  expect(await read(id)).toEqual(source);
});

async function expectMarkedSummaryAfterCRLF(
  entry: { id: string; version: number },
  save: (value: string, stored: boolean) => Promise<void>,
) {
  const { id } = entry;
  const marked = JSON.parse(markedSummary());
  marked.content = ["甲", "乙"].map((text) => ({
    type: "paragraph",
    content: [{ ...marked.content[0].content[0], text }],
  }));
  const summary = JSON.stringify(marked);
  const invoke = vi.spyOn(bridge, "invoke");
  try {
    for (const [i, value] of [summary, "甲\r\n乙"].entries()) {
      invoke.mockClear();
      await save(value, i === 0);
      const updates = invoke.mock.calls.filter(
        ([cmd]) => cmd === "codex_update",
      );
      expect(updates).toHaveLength(1);
      const payload = updates[0][1]?.payload;
      expect(payload).toMatchObject({
        entryId: id,
        baseVersion: entry.version + i,
        summary: value,
      });
      if (i === 0) expect(payload).toHaveProperty("summaryForm", "stored");
      else expect(payload).not.toHaveProperty("summaryForm");
      expect(
        await query("SELECT summary, version FROM codex_entries WHERE id = ?", [
          id,
        ]),
      ).toEqual([{ summary, version: entry.version + i + 1 }]);
    }
  } finally {
    invoke.mockRestore();
  }
}

it("store の updateText に CRLF の平文を渡しても LF の概要の AI の印を保つ", async () => {
  const id = await createCodex("改行と出典");
  const entry = codex().entries.find((row) => row.id === id)!;
  await expectMarkedSummaryAfterCRLF(entry, async (value, stored) => {
    expect(
      await codex().updateText(
        id,
        { summary: value },
        stored ? { summaryForm: "stored" } : undefined,
      ),
    ).toMatchObject({ persisted: true });
  });
});

it("詳細欄で概要の LF を CRLF に変えて保存しても DB の AI の印を保つ", async () => {
  const { createElement } = await renderer("react");
  const { act, render } = await renderer("@testing-library/react/pure");
  const { flushAllAutoSaves } = await renderer("@/hooks/useAutoSave");
  const { CodexDetailContent } = await renderer(
    "@/features/codex/components/CodexDetailContent",
  );
  const tabs = await renderer("@/features/codex/components/DetailsTab");
  const id = await createCodex("詳細欄の改行と出典");
  const entry = codex().entries.find((row) => row.id === id)!;
  // 入力だけを差し替え、保存形式と版の選択は詳細欄に任せる。
  let change: (value: string) => void;
  const tab = vi.spyOn(tabs, "DetailsTab").mockImplementation((props) => {
    change = (props as { onSummaryChange: typeof change }).onSummaryChange;
    return null;
  });
  const view = render(
    createElement(CodexDetailContent, { entry, onDelete: vi.fn() }),
  );
  try {
    await expectMarkedSummaryAfterCRLF(entry, async (value) => {
      act(() => change(value));
      await act(async () => flushAllAutoSaves());
    });
  } finally {
    view.unmount();
    tab.mockRestore();
  }
});

it("詳細の文字欄を編集して保存し、開き直しても書式と AI の印が同じで、書き直さない", async () => {
  const { createElement } = await renderer("react");
  const { act, render } = await renderer("@testing-library/react/pure");
  const { flushAllAutoSaves } = await renderer("@/hooks/useAutoSave");
  const { DetailsSection } = await renderer(
    "@/features/codex/components/DetailsSection",
  );
  const { createDefinition } = await renderer("@/features/codex/detailApi");
  const id = await createCodex("詳細の書式");
  const entry = codex().entries.find((row) => row.id === id)!;
  const definitionId = "def-format";
  await createDefinition({
    id: definitionId,
    projectId,
    typeSlug: "character",
    name: "口調",
  });
  const saved = () =>
    query<{ value: string; version: number }>(
      "SELECT value, version FROM codex_detail_values WHERE entry_id = ? AND definition_id = ?",
      [id, definitionId],
    );
  const save = () => act(async () => flushAllAutoSaves());
  const open = async () => {
    const view = render(createElement(DetailsSection, { entry }));
    const field = await view.findByTestId(`detail-field-${definitionId}`);
    return { view, editor: field.querySelector(".ProseMirror").editor };
  };

  const ai = {
    type: "authorship",
    attrs: { source: "ai", timestamp: "2026-01-01T00:00:00.000Z" },
  };
  const first = await open();
  try {
    act(() =>
      first.editor.commands.setContent({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "太字", marks: [{ type: "bold" }] },
              { type: "text", text: "生成した文", marks: [ai] },
            ],
          },
          {
            type: "paragraph",
            content: [
              { type: "text", text: "次の段落" },
              { type: "hardBreak" },
              { type: "text", text: "改行の後" },
            ],
          },
        ],
      }),
    );
    await save();
    const created = first.editor.getJSON();
    expect(created.content).toHaveLength(2);
    expect(created.content[0].content).toMatchObject([
      { text: "太字", marks: [{ type: "bold" }] },
      { text: "生成した文", marks: [ai] },
    ]);
    expect(await saved()).toEqual([
      { value: JSON.stringify(created), version: 1 },
    ]);

    act(() =>
      first.editor.commands.insertContentAt(
        first.editor.state.doc.content.size - 1,
        "、追記",
      ),
    );
    await save();
  } finally {
    first.view.unmount();
  }
  const edited = await saved();
  expect(edited).toEqual([
    { value: JSON.stringify(first.editor.getJSON()), version: 2 },
  ]);
  expect(edited[0].value).toContain("改行の後");
  expect(edited[0].value).toContain("、追記");

  const second = await open();
  try {
    expect(JSON.stringify(second.editor.getJSON())).toBe(edited[0].value);
    await save();
    expect(await saved()).toEqual(edited);
  } finally {
    second.view.unmount();
  }
});

it("名前の一括変更は、詳細の文書の文字だけを置き換え、書式と印を保って取り消せる", async () => {
  const { createDefinition, upsertValue } = await renderer(
    "@/features/codex/detailApi",
  );
  const { prepareRenamePropagation, applyRenamePropagation } = await renderer(
    "@/features/codex/rename/renameEngine",
  );
  // 文書の JSON の key・属性の値と同じ語を名前にする。
  const oldName = "authorship";
  const newName = 'Ann "The\\Ace"';
  const entryId = await createCodex(newName);
  const ownerId = await createCodex("詳細の持ち主");
  const mark = {
    type: "authorship",
    attrs: {
      source: "ai",
      model: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      traceId: null,
      chatMessageId: null,
      toolName: null,
      toolVersion: null,
      originalLength: null,
      manualOverride: false,
    },
  };
  const text = (value: string, ...marks: object[]) => ({
    type: "text",
    text: value,
    ...(marks.length > 0 ? { marks } : {}),
  });
  const document = (first: object[], last: string) => ({
    type: "doc",
    content: [
      { type: "paragraph", content: first },
      { type: "paragraph", content: [text(last)] },
    ],
  });
  const values = {
    // 名前の途中から太字と印が始まる。
    "def-rename-doc": JSON.stringify(
      document(
        [
          text("友人は "),
          text("author"),
          text("ship", { type: "bold" }, mark),
          text(" です", mark),
        ],
        "authorship と呼ぶ",
      ),
    ),
    "def-rename-plain": "相手は authorship です",
  };
  for (const [definitionId, value] of Object.entries(values)) {
    await createDefinition({
      id: definitionId,
      projectId,
      typeSlug: "character",
      name: definitionId,
    });
    await upsertValue(ownerId, definitionId, value, { raw: true });
  }
  const saved = async (definitionId: string) =>
    (
      await query<{ value: string }>(
        "SELECT value FROM codex_detail_values WHERE entry_id = ? AND definition_id = ?",
        [ownerId, definitionId],
      )
    )[0]!.value;

  const args = { projectId, entryId, oldName, newName };
  const { occurrences } = await prepareRenamePropagation(args);
  const selected = occurrences.filter(
    (occurrence: { source: { refId: string } }) =>
      occurrence.source.refId === ownerId,
  );
  expect(
    selected.map((occurrence: Record<string, string>) => [
      occurrence.before,
      occurrence.hit,
      occurrence.after,
    ]),
  ).toEqual([
    ["友人は ", oldName, " です\nauthorship と呼ぶ"],
    ["友人は authorship です\n", oldName, " と呼ぶ"],
    ["相手は ", oldName, " です"],
  ]);
  expect((await applyRenamePropagation({ ...args, selected })).applied).toBe(3);

  expect(JSON.parse(await saved("def-rename-doc"))).toEqual(
    document(
      [text("友人は "), text(`${newName} です`, mark)],
      `${newName} と呼ぶ`,
    ),
  );
  expect(await saved("def-rename-plain")).toBe(`相手は ${newName} です`);

  await history().undo();
  for (const [definitionId, value] of Object.entries(values)) {
    expect(await saved(definitionId)).toBe(value);
  }
});

async function readSummary(id: string) {
  const [entry] = await query<{ summary: string }>(
    "SELECT summary FROM codex_entries WHERE id = ?",
    [id],
  );
  return entry.summary;
}

it("保存値を指定して作成した項目の概要をそのまま読み戻せる", async () => {
  const summary = summaryDocFromPlain("文D");
  const { id } = await codex().create(
    { type: "character", name: "Stored summary", summary },
    { summaryForm: "stored" },
  );
  expect(await readSummary(id)).toBe(summary);
});

it("項目の複製と別作品からの複写で概要の出典を保つ", async () => {
  const { createCanonicalWriteContext } = await renderer(
    "@/features/native-writes/writeContext",
  );
  const { createCodexEntry } = await renderer("@/features/codex/api");
  const marked = markedSummary();
  const source = await codex().create(
    { type: "character", name: "Source", summary: marked },
    { summaryForm: "stored" },
  );
  const summary = await readSummary(source.id);
  expect(summary).toBe(marked);
  const duplicate = await codex().create(
    { type: "character", name: "Duplicate", summary },
    { summaryForm: "stored" },
  );
  const imported = await createCodexEntry(
    {
      id: crypto.randomUUID(),
      projectId,
      type: "character",
      name: "Import",
      summary,
    },
    {
      writeContext: createCanonicalWriteContext("import"),
      summaryForm: "stored",
    },
  );
  expect(await readSummary(duplicate.id)).toBe(marked);
  expect(await readSummary(imported.id)).toBe(marked);
});

it("概要の下書きを保存し、文字と出典を同じ下書きに読み戻せる", async () => {
  const { summaryDraftFromPlain, summaryDraftFromStored } = await renderer(
    "@/features/codex/components/summaryDraft",
  );
  const { useCodexStore } = await renderer("@/features/codex/codexStore");
  const id = await createCodex("Summary", "初期値");
  const marked = markedSummary();
  for (const [draft, expected] of [
    [summaryDraftFromPlain(""), ""],
    [summaryDraftFromStored(marked), "概要"],
    [summaryDraftFromPlain('{"type":"doc"}'), '{"type":"doc"}'],
    [summaryDraftFromPlain("\ud800"), "�"],
    [summaryDraftFromPlain(marked), marked],
    [summaryDraftFromStored(marked), "概要"],
  ]) {
    expect(
      await useCodexStore
        .getState()
        .updateText(id, { summary: draft }, { summaryForm: "stored" }),
    ).toMatchObject({ persisted: true });
    const [{ summary }] = await query<{ summary: string }>(
      "SELECT summary FROM codex_entries WHERE id = ?",
      [id],
    );
    expect(summaryPlain(summary)).toBe(expected);
    expect(summaryDraftFromStored(summary)).toBe(draft);
    if (expected === "概要")
      expect(JSON.parse(summary)).toEqual(JSON.parse(marked));
    if (!expected) expect(summary).toBe("");
  }
});

it("生成した概要を保存し、全段落の AI の出典を同じ属性で読み戻せる", async () => {
  const { summaryDraftFromStored } = await renderer(
    "@/features/codex/components/summaryDraft",
  );
  const { useCodexStore } = await renderer("@/features/codex/codexStore");
  const id = await createCodex("Generated summary");
  const attrs = {
    source: "ai",
    timestamp: "2026-01-01T00:00:00.000Z",
    model: null,
    chatMessageId: null,
    traceId: null,
    toolName: null,
    toolVersion: null,
    manualOverride: false,
    originalLength: null,
  };
  const draft = JSON.stringify({
    type: "doc",
    content: ["甲", "乙"].map((text) => ({
      type: "paragraph",
      content: [{ type: "text", text, marks: [{ type: "authorship", attrs }] }],
    })),
  });
  expect(
    await useCodexStore
      .getState()
      .updateText(id, { summary: draft }, { summaryForm: "stored" }),
  ).toMatchObject({ persisted: true });
  const [{ summary }] = await query<{ summary: string }>(
    "SELECT summary FROM codex_entries WHERE id = ?",
    [id],
  );
  expect(summaryPlain(summary)).toBe("甲\n乙");
  expect(summaryDraftFromStored(summary)).toBe(draft);
});

it("restores the stored summary even when replay sends display text", async () => {
  const raw = `{ "type": "doc", "content": [
    {"type":"paragraph","content":[{"type":"text","text":"概要"}]}
  ] }`;
  const id = await createCodex("Summary replay", "");
  const read = () =>
    query("SELECT summary FROM codex_entries WHERE id = ?", [id]);
  expect(
    await codex().update(id, { summary: "概要" }, { baseVersion: 1 }),
  ).toMatchObject({ persisted: true });
  // 別プロセスで旧形式の生値を項目と履歴の両方に置く。
  const fixture = await openSqliteInChildProcess(
    path.join(root!, "workspace", "grimodex.db"),
  );
  try {
    await fixture.exec("BEGIN IMMEDIATE");
    const live = await fixture
      .prepare("UPDATE codex_entries SET summary = ? WHERE id = ?")
      .run(raw, id);
    const journal = await fixture
      .prepare(
        "UPDATE undo_journal SET after_json = json_set(after_json, '$.summary', ?) WHERE entity_id = ? AND op_kind = 'update'",
      )
      .run(raw, id);
    if (live.changes !== 1 || journal.changes !== 1)
      throw Error("summary fixture");
    await fixture.exec("COMMIT");
  } finally {
    await fixture.close();
  }
  await history().undo();
  expect(await read()).toEqual([{ summary: "" }]);

  const invoke = vi
    .spyOn(bridge, "invoke")
    .mockImplementation((command, args) => {
      if (command !== "codex_update") return route(command, args);
      const payload = args?.payload as Record<string, unknown>;
      return route(command, {
        ...args,
        payload: { ...payload, summary: "概要" },
      });
    });
  try {
    await history().redo();
    expect(invoke).toHaveBeenCalledWith("codex_update", expect.anything());
  } finally {
    invoke.mockRestore();
  }
  expect(await read()).toEqual([{ summary: raw }]);
  await saveCodex(id, "Saved after summary replay");
});

it("saves a Codex entry after undoing its type and summary change", async () => {
  const [{ slug: type }] = await query<{ slug: string }>(
    "SELECT slug FROM codex_types WHERE project_id = ? AND slug <> 'character' ORDER BY slug LIMIT 1",
    [projectId],
  );
  const id = await createCodex("Type and summary", "Original summary");
  const read = async () => {
    const rows = await query<{ type: string; summary: string }>(
      "SELECT type, summary FROM codex_entries WHERE id = ?",
      [id],
    );
    return rows.map(({ type, summary }) => ({
      type,
      summary: summaryPlain(summary),
    }));
  };
  const seen = codex().entries.find((entry) => entry.id === id)!;
  const edits = { type, summary: "New summary" };
  const saved = await codex().saveTypeAndSummary(id, edits, seen);
  expect(saved.status).toBe("saved");
  expect(await read()).toEqual([{ type, summary: "New summary" }]);
  await history().undo();
  expect(await read()).toEqual([
    { type: "character", summary: "Original summary" },
  ]);
  await saveCodex(id, "Saved type and summary");
});

it("saves a Codex entry after undoing its ruby reading change", async () => {
  const name = "検証項目";
  const reading = "けんしょうこうもく";
  const id = await createCodex(name);
  const read = () =>
    query<{ readings: string | null }>(
      "SELECT readings FROM codex_entries WHERE id = ?",
      [id],
    );
  const before = await read();
  expect(await codex().registerRubyReading(id, name, reading)).toBe(true);
  const [{ readings }] = await read();
  expect(JSON.parse(readings ?? "{}")).toEqual({ [name]: [reading] });
  await history().undo();
  expect(await read()).toEqual(before);
  await saveCodex(id, "Saved reading");
});

type LabelActions = {
  table: Exclude<Table, "codex_entries">;
  create: () => Promise<{ id: string } | null | undefined>;
  update: (id: string, label: string) => Promise<unknown>;
  remove: (id: string) => Promise<unknown>;
};

async function undoThenSaveAndDelete({
  table,
  create,
  update,
  remove,
}: LabelActions) {
  const created = await create();
  if (!created) throw new Error(`Creation failed for ${table}`);
  const { id } = created;
  await expectLabel(table, id, "Original");
  await update(id, "Edited");
  await expectLabel(table, id, "Edited");
  await history().undo();
  await expectLabel(table, id, "Original");
  await update(id, "Saved");
  await expectLabel(table, id, "Saved");
  await remove(id);
  await expectLabel(table, id, null);
}

/** 作成を 2 回往復してから、普通の保存と削除が通ることを確かめる。 */
async function replayCreationThenSaveAndDelete({
  table,
  create,
  update,
  remove,
}: LabelActions) {
  const created = await create();
  if (!created) throw new Error(`Creation failed for ${table}`);
  const { id } = created;
  await history().undo();
  await expectLabel(table, id, null);
  await history().redo();
  await expectLabel(table, id, "Original");
  await history().undo();
  await expectLabel(table, id, null);
  await history().redo();
  await expectLabel(table, id, "Original");
  await update(id, "Saved");
  await expectLabel(table, id, "Saved");
  await remove(id);
  await expectLabel(table, id, null);
}

const scenarios = [
  ["undoing an edit", undoThenSaveAndDelete],
  ["replaying its creation", replayCreationThenSaveAndDelete],
] as const;

it.each(scenarios)("saves and deletes a snippet after %s", async (_, run) => {
  const { useSnippetStore } = await renderer(
    "@/features/snippets/snippetStore",
  );
  const snippets = useSnippetStore.getState;
  await run({
    table: "snippets",
    create: () => snippets().create({ title: "Original", content: "{}" }),
    update: (id, title) => snippets().update(id, { title }),
    remove: (id) => snippets().remove(id),
  });
});

it.each(scenarios)("saves and deletes a scene after %s", async (_, run) => {
  const { useTreeStore } = await renderer("@/features/tree/treeStore");
  const tree = useTreeStore.getState;
  await tree().loadTree(projectId, 1);
  await run({
    table: "tree_nodes",
    create: () =>
      tree().createNode({
        nodeType: "scene",
        parentId: null,
        title: "Original",
      }),
    update: (id, title) => tree().updateNodeTitle(id, title),
    remove: (id) => tree().deleteNode(id),
  });
});

it.each(scenarios)("saves and deletes an event after %s", async (_, run) => {
  const { uiCreateEvent, uiUpdateEvent, uiDeleteEvent } = await renderer(
    "@/features/agent-writes/event",
  );
  const version = async (id: string) => {
    const [row] = await query<{ version: number }>(
      "SELECT version FROM events WHERE id = ?",
      [id],
    );
    return row.version;
  };
  await run({
    table: "events",
    create: () =>
      uiCreateEvent({
        title: "Original",
        startTime: 1,
        startGranularity: "day",
      }),
    update: async (eventId, title) =>
      uiUpdateEvent(
        { eventId, title, baseVersion: await version(eventId) },
        { suppressDocumentNotification: true },
      ),
    remove: async (id) => uiDeleteEvent(id, { baseVersion: await version(id) }),
  });
});

it.each(scenarios)("saves and deletes a phase after %s", async (_, run) => {
  const { usePhaseStore } = await renderer("@/features/codex/phaseStore");
  const { useTreeStore } = await renderer("@/features/tree/treeStore");
  const phases = usePhaseStore.getState;
  const tree = useTreeStore.getState;
  const entryId = await createCodex("Phase owner");
  await tree().loadTree(projectId, 1);
  const anchor = await tree().createNode({
    nodeType: "scene",
    parentId: null,
    title: "Phase anchor",
  });
  if (!anchor) throw new Error("Phase anchor creation failed");
  await run({
    table: "codex_entry_phases",
    create: () =>
      phases().createPhase({
        entryId,
        label: "Original",
        anchorNodeId: anchor.id,
      }),
    update: (id, label) => phases().updatePhase(id, { label }),
    remove: (id) => phases().deletePhase(id),
  });
});

it("saves and removes a Codex parent relation after undoing its change", async () => {
  const { setParentRelation } = await renderer("@/features/codex/relationApi");
  const child = await createCodex("Child");
  const first = await createCodex("First parent");
  const second = await createCodex("Second parent");
  const read = () =>
    query("SELECT parent_id AS parentId FROM codex_entries WHERE id = ?", [
      child,
    ]);
  const assign = async (parentId: string | null) => {
    await setParentRelation(child, parentId);
    await codex().loadEntries();
  };

  await assign(first);
  expect(await read()).toEqual([{ parentId: first }]);
  await assign(second);
  expect(await read()).toEqual([{ parentId: second }]);
  // RelationSection owns the history action and replays through this renderer API.
  history().push({
    kind: "codex",
    label: "Change parent",
    undo: () => assign(first),
    redo: () => assign(second),
  });
  await history().undo();
  expect(await read()).toEqual([{ parentId: first }]);
  await assign(second);
  expect(await read()).toEqual([{ parentId: second }]);
  await assign(null);
  expect(await read()).toEqual([{ parentId: null }]);
});

it("keeps a Codex entry that gained a child when its creation is undone", async () => {
  const { setParentRelation } = await renderer("@/features/codex/relationApi");
  const child = await createCodex("Kept child");
  const parent = await createCodex("Kept parent");
  await setParentRelation(child, parent);
  await codex().loadEntries();
  const steps = history().past.length;

  // Native refuses, and the renderer drops only this step and says why once.
  await history().undo();
  await expectLabel("codex_entries", parent, "Kept parent");
  expect(history().past).toHaveLength(steps - 1);
  expect(history().future).toHaveLength(0);
  expect(mocks.toastError).toHaveBeenCalledTimes(1);
  mocks.toastError.mockClear();

  await saveCodex(child, "Kept child renamed");
  await codex().remove(child);
  await expectLabel("codex_entries", child, null);
});

it("古い一覧で改名欄を無変更で確定しても保存済みの名前と版を保つ", async () => {
  const { createElement } = await renderer("react");
  const { act, fireEvent, render, within } = await renderer(
    "@testing-library/react/pure",
  );
  const { CodexManagementPanel } = await renderer(
    "@/features/codex/CodexManagementPanel",
  );
  const { updateCodexEntry } = await renderer("@/features/codex/api");
  const id = await createCodex("一覧の名前");
  const view = render(createElement(CodexManagementPanel));
  const invoke = vi.spyOn(bridge, "invoke");
  try {
    const list = within(view.getByTestId("codex-list-panel"));
    const card = await list.findByTestId(`codex-entry-${id}`);
    const saved = await updateCodexEntry(
      projectId,
      id,
      { name: "保存済みの名前" },
      { baseVersion: 1 },
    );
    expect(saved.version).toBe(2);
    invoke.mockClear();
    fireEvent.contextMenu(card);
    fireEvent.click(view.getByTestId("entry-context-menu-rename"));
    const input = list.getByDisplayValue("一覧の名前");
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(list.queryByDisplayValue("一覧の名前")).toBeNull();
    expect(
      await query("SELECT name, version FROM codex_entries WHERE id = ?", [id]),
    ).toEqual([{ name: "保存済みの名前", version: 2 }]);
    expect(invoke).not.toHaveBeenCalledWith("codex_update", expect.anything());
  } finally {
    view.unmount();
    invoke.mockRestore();
  }
});
