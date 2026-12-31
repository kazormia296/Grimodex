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
/**
 * 旧データの行を、変更の記録のない新しい id で作業場の DB の file へ入れる。
 * 雛形は作成の経路で作り、その行を新しい id へ複製して aliases・readings だけを旧データの値に置く。
 * native の接続と競合しないよう子プロセスで開き、書いたらすぐ閉じる。
 */
async function createLegacyEntry(
  name: string,
  raw: string,
  readingsRaw: string | null = null,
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
        "UPDATE codex_entries SET aliases = ?, readings = ? WHERE id = ?",
      )
      .run(raw, readingsRaw, id);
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

async function copyOf(name: string) {
  const { listCodexEntries } = await renderer("@/features/codex/api");
  const copies = (await listCodexEntries(projectId)).filter(
    (entry: { name: string }) => entry.name === `${name} (copy)`,
  );
  expect(copies).toHaveLength(1);
  return copies[0] as { readings: string | null; aliases: string | null };
}

async function duplicateOf(id: string) {
  const { useCodexStore } = await renderer("@/features/codex/codexStore");
  await useCodexStore.getState().loadEntries({ propagateError: true });
  const { buildDuplicateCodexEntry } = await renderer(
    "@/features/codex/buildDuplicateCodexEntry",
  );
  return buildDuplicateCodexEntry(projectId, id);
}

it("写しに実際にある別名の読みだけを写し、元の名前の読みは写さず、元の行は変わらない", async () => {
  const readings =
    '{"複製読元":["ふくせいよみもと"],"別名":["べつめい"],"守り":["まもり"],"消えた":["きえた"]}';
  const id = await createLegacyEntry("複製読元", '["別名","守り"]', readings);
  const payload = await duplicateOf(id);
  expect(payload.readings).toBe('{"別名":["べつめい"],"守り":["まもり"]}');
  const { createCodexEntry } = await renderer("@/features/codex/api");
  await createCodexEntry({
    id: crypto.randomUUID(),
    projectId,
    contextMode: "mentioned",
    childrenBudget: "compact",
    ...payload,
  });
  expect((await copyOf("複製読元")).readings).toBe(
    '{"別名":["べつめい"],"守り":["まもり"]}',
  );
  expect((await storedAliases(id)).aliases).toBe('["別名","守り"]');
  const { getCodexEntry } = await renderer("@/features/codex/api");
  expect((await getCodexEntry(projectId, id)).readings).toBe(readings);
});

it("写しに別名の読みが無ければ、読みの列を渡さない", async () => {
  const id = await createLegacyEntry(
    "名前だけの読み",
    '["別名"]',
    '{"名前だけの読み":["なまえだけ"]}',
  );
  const payload = await duplicateOf(id);
  expect(payload.readings).toBeUndefined();
});

it("読めない読みの列は、そのまま渡す（native は形を確かめず保存する）", async () => {
  const id = await createLegacyEntry("読みの列が壊れた元", '["別名"]', "{");
  const payload = await duplicateOf(id);
  expect(payload.readings).toBe("{");
  const { createCodexEntry } = await renderer("@/features/codex/api");
  await createCodexEntry({
    id: crypto.randomUUID(),
    projectId,
    contextMode: "mentioned",
    childrenBudget: "compact",
    ...payload,
  });
  expect((await copyOf("読みの列が壊れた元")).readings).toBe("{");
});
