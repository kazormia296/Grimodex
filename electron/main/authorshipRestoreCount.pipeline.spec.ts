import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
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
import {
  authorshipTotal,
  countJsonOrPlain,
} from "../shared/authorshipCount.js";
import { countJsonHtmlOrPlain } from "../shared/authorshipCountHtml.js";
import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";

const OPEN_WORKSPACE = "open_workspace";
const DB_EXECUTE = "db_execute";
const projectId = "default-project";
const sessionId = "authorship-restore";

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
let backend: NapiBackendLike | undefined;
let route: (
  command: string,
  args: Record<string, unknown>,
) => Promise<Envelope>;
let history: () => { clear(): void; undo(): Promise<void> };
let trash: () => { resetForProject(id: string): void };

function ok<T>(result: Envelope): T {
  if (!result.ok) throw new Error(result.error);
  return result.value as T;
}

beforeAll(async () => {
  root = realpathSync(
    mkdtempSync(path.join(process.cwd(), ".authorship-restore-")),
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
  ok(await route(OPEN_WORKSPACE, { path: workspacePath }));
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
  const { useTrashBinStore } = await renderer(
    "@/features/trash-bin/trashBinStore",
  );
  history = useGlobalHistoryStore.getState;
  trash = useTrashBinStore.getState;
});

beforeEach(() => {
  history().clear();
  trash().resetForProject(projectId);
  mocks.toastError.mockClear();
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

const timestamp = "2026-01-01T00:00:00Z";
function marked(
  text: string,
  source: "human" | "ai" | "unknown",
  model?: string,
) {
  return {
    type: "text",
    text,
    marks: [{ type: "authorship", attrs: { source, timestamp, model } }],
  };
}

function doc(
  human: string,
  first: string,
  second: string,
  unknown: string,
  plain: string,
) {
  return JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          marked(human, "human"),
          marked(first, "ai", "a"),
          marked(second, "ai", "b"),
        ],
      },
      {
        type: "paragraph",
        content: [marked(unknown, "unknown"), { type: "text", text: plain }],
      },
    ],
  });
}

const body = doc("月🌙", "が", "出た。", "夜", "だ。");
const summary = doc("小さな星🌟", "が光", "った。", "遠くで", "鳥の声。");
const html =
  `<p><span data-authorship="human" timestamp="${timestamp}">朝日🌅</span>` +
  `<span data-authorship="ai" model="a" timestamp="${timestamp}">が</span>` +
  `<span data-authorship="ai" model="b" timestamp="${timestamp}">昇った。</span></p>` +
  `<p><span data-authorship="unknown" timestamp="${timestamp}">東</span>の空。</p>`;
const unmarked = JSON.stringify({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text: "曇り。" }] }],
});

type Table = "codex_entries" | "tree_nodes" | "snippets";
type Row = { content: string; version: number; summary?: string };

async function rows(table: Table, id: string) {
  const fields =
    table === "codex_entries"
      ? "content, version, summary"
      : "content, version";
  return ok<{ rows: Row[] }>(
    await route(DB_EXECUTE, {
      sql: `SELECT ${fields} FROM ${table} WHERE id = ?`,
      params: [id],
      method: "all",
    }),
  ).rows;
}

async function readSaved(table: Table, id: string) {
  const [row] = await rows(table, id);
  expect(row, `${table}: 保存行`).toBeDefined();
  const count = table === "snippets" ? countJsonHtmlOrPlain : countJsonOrPlain;
  return {
    row,
    body: count(row.content),
    summary:
      table === "codex_entries"
        ? countJsonOrPlain(row.summary ?? "")
        : undefined,
  };
}

async function seed(table: Table, content = body) {
  const id = crypto.randomUUID();
  let remove: () => Promise<void>;
  if (table === "codex_entries") {
    const { createCodexEntry } = await renderer("@/features/codex/api");
    const { useCodexStore } = await renderer("@/features/codex/codexStore");
    const { summaryDraftFromStored } = await renderer(
      "@/features/codex/components/summaryDraft",
    );
    await createCodexEntry(
      {
        id,
        projectId,
        type: "character",
        name: id,
        content,
        summary: summaryDraftFromStored(summary),
      },
      { summaryForm: "stored" },
    );
    await useCodexStore.getState().loadEntries();
    remove = () => useCodexStore.getState().remove(id);
  } else if (table === "tree_nodes") {
    const { createNode } = await renderer("@/features/tree/api");
    const { useTreeStore } = await renderer("@/features/tree/treeStore");
    await createNode({
      id,
      projectId,
      nodeType: "scene",
      title: id,
      sortOrder: `n${id}`,
      content,
    });
    await useTreeStore.getState().loadTree(projectId, 1);
    remove = async () => {
      expect(await useTreeStore.getState().deleteNode(id)).toBe(true);
    };
  } else {
    const { createSnippet } = await renderer("@/features/snippets/api");
    const { useSnippetStore } = await renderer(
      "@/features/snippets/snippetStore",
    );
    await createSnippet({ id, projectId, title: id, content });
    await useSnippetStore.getState().loadEntries();
    remove = () => useSnippetStore.getState().remove(id);
  }
  // 概要は保存時に正規化されるので、入力ではなく DB の保存値を基準にする。
  const saved = await readSaved(table, id);
  for (const field of ["body", "summary"] as const) {
    const counts = saved[field];
    if (!counts) continue;
    for (const source of ["human", "ai", "unknown", "unmarked"] as const) {
      expect(
        counts[source],
        `種が使えない: ${table}.${field} の ${source}`,
      ).toBeGreaterThan(0);
    }
  }
  return { id, table, remove, ...saved };
}

type Seed = Awaited<ReturnType<typeof seed>>;

async function expectRestored(original: Seed, id: string = original.id) {
  const restored = await readSaved(original.table, id);
  expect.soft(restored.body, `${original.table} 本文`).toEqual(original.body);
  if (original.summary) {
    expect.soft(restored.summary, "Codex 概要").toEqual(original.summary);
  }
}

for (const [label, table, content] of [
  ["Codex 本文・概要", "codex_entries", body],
  ["場面", "tree_nodes", body],
  ["断片 JSON", "snippets", body],
  ["断片 HTML", "snippets", html],
] as const) {
  async function deletedSeed() {
    const original = await seed(table, content);
    await original.remove();
    expect(await rows(table, original.id)).toEqual([]);
    return original;
  }

  it(`${label}：削除の取り消し直後も出典別の文字数が同じ`, async () => {
    const original = await deletedSeed();
    await history().undo();
    await expectRestored(original);
  });

  it(`${label}：ゴミ箱から戻した直後も出典別の文字数が同じ`, async () => {
    const { flushPendingTrashItemsStrict } = await renderer(
      "@/features/trash-bin/trashBinStore",
    );
    const { listTrashItems, restoreStructuralTrashItem } = await renderer(
      "@/features/trash-bin/api",
    );
    const original = await deletedSeed();
    await flushPendingTrashItemsStrict();
    const items: { payload: { originalId?: string } }[] =
      await listTrashItems(projectId);
    const item = items.find(
      (entry) => entry.payload.originalId === original.id,
    );
    expect(item, `${label} の控え`).toBeDefined();
    const { newId } = await restoreStructuralTrashItem(item);
    expect(newId).not.toBe(original.id);
    await expectRestored(original, newId);
  });
}

async function overwrite(original: Seed) {
  const { table, id } = original;
  if (table === "tree_nodes") {
    const { updateNode } = await renderer("@/features/tree/api");
    await updateNode(id, { content: unmarked });
  } else if (table === "codex_entries") {
    const { updateCodexEntry } = await renderer("@/features/codex/api");
    await updateCodexEntry(
      projectId,
      id,
      { content: unmarked, summary: unmarked },
      { summaryForm: "stored" },
    );
  } else {
    const { updateSnippet } = await renderer("@/features/snippets/api");
    await updateSnippet(projectId, id, { content: unmarked });
  }
  const changed = await readSaved(table, id);
  expect(changed.body, `${table} 本文の書き換え`).not.toEqual(original.body);
  if (original.summary) {
    expect(changed.summary, "Codex 概要の書き換え").not.toEqual(
      original.summary,
    );
  }
  return changed.row;
}

it("場面の版を戻した直後も出典別の文字数が同じ", async () => {
  const { createRevision } = await renderer("@/features/revision/api");
  const { restoreSceneRevisionNative } = await renderer(
    "@/features/revision/revisionRestoreNative",
  );
  const original = await seed("tree_nodes");
  const target = {
    entityType: "scene",
    entityId: original.id,
    content: original.row.content,
  };
  const revision = await createRevision({
    scope: { projectId, isCurrent: () => true },
    ...target,
    snapshotType: "manual",
  });
  expect(revision).not.toBeNull();
  const current = await overwrite(original);
  await restoreSceneRevisionNative({
    ...target,
    requestId: crypto.randomUUID(),
    sessionId,
    projectId,
    revisionId: revision.id,
    currentContent: current.content,
    expectedVersion: current.version,
    charCount: authorshipTotal(original.body),
    placedBeatPreview: null,
  });
  await expectRestored(original);
});

it("作品全体を戻した直後も Codex 本文・概要、場面、断片の出典別の文字数が同じ", async () => {
  const { createProjectSnapshot, restoreProjectSnapshot } = await renderer(
    "@/features/revision/projectSnapshotApi",
  );
  const originals = [
    await seed("codex_entries"),
    await seed("tree_nodes"),
    await seed("snippets", html),
  ];
  const name = "出典付き";
  const snapshot = await createProjectSnapshot({ name });
  for (const original of originals) await overwrite(original);
  await restoreProjectSnapshot(snapshot.id, name);
  for (const original of originals) await expectRestored(original);
});
