import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";
import { openSqliteInChildProcess } from "./sqliteChildProcess.testSupport.js";

type Handler = (
  event: unknown,
  command: string,
  args: unknown,
) => Promise<Envelope>;
const handlers = vi.hoisted(() => new Map<string, Handler>());
vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: tmpdir,
    getGPUFeatureStatus: () => ({}),
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: Handler) =>
      handlers.set(channel, handler),
    on: vi.fn(),
  },
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: vi.fn(),
}));
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: () => "codex-alias-test",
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

// Electron の型検査には renderer のプロジェクトを含めない。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderer(specifier: string): Promise<Record<string, any>> {
  return import(/* @vite-ignore */ specifier);
}

const projectId = "default-project";
let root: string;
let workspacePath: string;
let backend: NapiBackendLike;
let invokeRoute: (
  command: string,
  args?: Record<string, unknown>,
) => Promise<Envelope>;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "grimodex-codex-alias-"));
  const { Backend } = createRequire(import.meta.url)(
    "../native/grimodex-node/grimodex-node.node",
  ) as {
    Backend: new (appData: string) => NapiBackendLike;
  };
  backend = new Backend(join(root, "app-data"));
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
  const handler = handlers.get(IPC.invoke)!;
  const event = { sender: { id: 9, isDestroyed: () => false, once: vi.fn() } };
  invokeRoute = (command, args = {}) => handler(event, command, args);
  const path = join(root, "workspace");
  workspacePath = path;
  const opened = await invokeRoute("open_workspace", { path });
  if (!opened.ok) throw new Error(opened.error);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { grimodex: { invoke: invokeRoute } }),
  );
  const { default: i18next } = await import("i18next");
  await i18next.init({ lng: "ja", fallbackLng: false, resources: {} });
  const { setCurrentWorkspaceIdentity } = await renderer(
    "@/runtime/workspaceIdentity",
  );
  setCurrentWorkspaceIdentity({ path, openRevision: 1 });
  const { publishCurrentProjectId } = await renderer(
    "@/application/project/currentProjectAuthority",
  );
  const { setCurrentRuntimeProjectId } = await renderer(
    "@/runtime/projectIdentity",
  );
  const { useProjectStore } = await renderer("@/features/project/projectStore");
  publishCurrentProjectId(projectId);
  setCurrentRuntimeProjectId(projectId);
  useProjectStore.setState({ currentProjectId: projectId });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  if (backend)
    expect(JSON.parse(await backend.shutdownWorkspaceLifecycle!()).status).toBe(
      "closed",
    );
  if (root) rmSync(root, { recursive: true, force: true });
});

/** 実際の native の列を、DB 経由の読み出しで見る。 */
async function storedAliases(id: string): Promise<{
  aliases: string | null;
  excludedAliases: string | null;
  name: string;
}> {
  const { getCodexEntry } = await renderer("@/features/codex/api");
  const row = await getCodexEntry(projectId, id);
  return {
    aliases: row.aliases,
    excludedAliases: row.excludedAliases,
    name: row.name,
  };
}

/**
 * 旧データの行を、変更の記録のない新しい id で作業場の DB の file へ入れる。
 * 雛形は作成の経路で作り（列の既定値を揃えるため）、その行を新しい id へ複製して
 * aliases だけを旧データの値に置く。native の接続と競合しないよう子プロセスで開き、
 * 書いたらすぐ閉じる。作成の経路で作った行の指紋とは食い違わせない。
 */
async function createLegacyEntry(
  name: string,
  raw: string,
  excludedRaw = "[]",
): Promise<string> {
  const template = await createEntry(name);
  const id = crypto.randomUUID();
  const db = await openSqliteInChildProcess(join(workspacePath, "grimodex.db"));
  try {
    const columns = (
      await db.prepare("PRAGMA table_info(codex_entries)").all()
    ).map((column) => String(column.name));
    const copied = columns.filter((column) => column !== "id");
    const list = copied.join(", ");
    await db
      .prepare(
        `INSERT INTO codex_entries (id, ${list}) SELECT ?, ${list} FROM codex_entries WHERE id = ?`,
      )
      .run(id, template);
    await db
      .prepare(
        "UPDATE codex_entries SET aliases = ?, excluded_aliases = ? WHERE id = ?",
      )
      .run(raw, excludedRaw, id);
  } finally {
    await db.close();
  }
  return id;
}

async function createEntry(name: string): Promise<string> {
  const { createCodexEntry } = await renderer("@/features/codex/api");
  const entry = await createCodexEntry({
    id: crypto.randomUUID(),
    projectId,
    type: "character",
    name,
    contextMode: "mentioned",
    childrenBudget: "compact",
    aliases: '["別名"]',
  });
  return entry.id;
}

it("混在の列の項目は、複製すると画面の文字で写り、元の行は変わらない", async () => {
  const legacy = '["別名",1,true]';
  const excludedLegacy = '["除外",2,false]';
  const id = await createLegacyEntry("複製元", legacy, excludedLegacy);
  const { useCodexStore } = await renderer("@/features/codex/codexStore");
  await useCodexStore.getState().loadEntries({ propagateError: true });
  const { buildDuplicateCodexEntry } = await renderer(
    "@/features/codex/buildDuplicateCodexEntry",
  );
  const payload = await buildDuplicateCodexEntry(projectId, id);
  expect(payload.aliases).toBe('["別名","1","true"]');
  expect(payload.excludedAliases).toBe('["除外","2","false"]');
  const { createCodexEntry, listCodexEntries } = await renderer(
    "@/features/codex/api",
  );
  await createCodexEntry({
    id: crypto.randomUUID(),
    projectId,
    contextMode: "mentioned",
    childrenBudget: "compact",
    ...payload,
  });
  expect(await storedAliases(id)).toMatchObject({
    aliases: legacy,
    excludedAliases: excludedLegacy,
  });
  const copies = (await listCodexEntries(projectId)).filter(
    (entry: { name: string }) => entry.name === "複製元 (copy)",
  );
  expect(copies).toHaveLength(1);
  expect(copies[0].aliases).toBe('["別名","1","true"]');
});

it("読めない列の項目は、複製が native に断られ、項目は増えない", async () => {
  const id = await createLegacyEntry("読めない元", "[");
  const { useCodexStore } = await renderer("@/features/codex/codexStore");
  await useCodexStore.getState().loadEntries({ propagateError: true });
  const { buildDuplicateCodexEntry } = await renderer(
    "@/features/codex/buildDuplicateCodexEntry",
  );
  const payload = await buildDuplicateCodexEntry(projectId, id);
  expect(payload.aliases).toBe("[");
  const { createCodexEntry, listCodexEntries } = await renderer(
    "@/features/codex/api",
  );
  await expect(
    createCodexEntry({
      id: crypto.randomUUID(),
      projectId,
      contextMode: "mentioned",
      childrenBudget: "compact",
      ...payload,
    }),
  ).rejects.toThrow("aliases must be a JSON array of strings");
  const copies = (await listCodexEntries(projectId)).filter(
    (entry: { name: string }) => entry.name === "読めない元 (copy)",
  );
  expect(copies).toHaveLength(0);
});

it.each([
  { label: "null が混じる", raw: '["別名",null]' },
  { label: "オブジェクトが混じる", raw: '["別名",{"a":1}]' },
  { label: "配列でない", raw: '{"x":true}' },
])(
  "$label 列の項目は、複製が native に断られ、項目は増えない",
  async ({ raw }) => {
    const name = `断る元 ${raw}`;
    const id = await createLegacyEntry(name, raw);
    const { useCodexStore } = await renderer("@/features/codex/codexStore");
    await useCodexStore.getState().loadEntries({ propagateError: true });
    const { buildDuplicateCodexEntry } = await renderer(
      "@/features/codex/buildDuplicateCodexEntry",
    );
    const payload = await buildDuplicateCodexEntry(projectId, id);
    expect(payload.aliases).toBe(raw);
    const { createCodexEntry, listCodexEntries } = await renderer(
      "@/features/codex/api",
    );
    await expect(
      createCodexEntry({
        id: crypto.randomUUID(),
        projectId,
        contextMode: "mentioned",
        childrenBudget: "compact",
        ...payload,
      }),
    ).rejects.toThrow("aliases must be a JSON array of strings");
    const copies = (await listCodexEntries(projectId)).filter(
      (entry: { name: string }) => entry.name === `${name} (copy)`,
    );
    expect(copies).toHaveLength(0);
  },
);
