import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";

// 画面の取り消し・やり直しが、直前の AI の変更を実 Native で取り消せることを確かめる。
// 項目と伏線について、AI → 手 → 手の取り消し → AI の取り消し の系列を流す。
// 偽のモデルは送信の境界だけ。Main・Native・renderer の履歴と店は本物を使う。

type Handler = (
  event: unknown,
  command: string,
  args: unknown,
) => Promise<Envelope>;
type Route = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<Envelope>;

/** 偽のモデルの 1 回分の応答。Main の sendAgentMessage が返すものと同じ形。 */
type ModelTurn =
  | {
      blocks: {
        type: "tool_use";
        id: string;
        name: string;
        input: Record<string, unknown>;
      }[];
      stopReason: "tool_use";
    }
  | { blocks: { type: "text"; content: string }[]; stopReason: "end_turn" };

interface Msg {
  role: string;
  content?: unknown;
  toolUseId?: string;
  isError?: boolean;
}
type Script = (messages: Msg[], call: number) => ModelTurn;

interface HistoryStoreState {
  past: unknown[];
  future: unknown[];
  clear: () => void;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
}
interface CodexStoreState {
  entries: { id: string; version: number }[];
  setFilterType: (type: string | null) => Promise<void>;
  update: (
    id: string,
    data: Record<string, unknown>,
    options?: { baseVersion?: number },
  ) => Promise<unknown>;
}
interface ForeshadowStoreState {
  load: (projectId: string) => Promise<void>;
  update: (
    id: string,
    patch: Record<string, unknown>,
    projectId: string,
  ) => Promise<void>;
}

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
  getRecorderSessionId: () => "undo-adjacent-order-test",
  recordChangeEvent: vi.fn(),
  acquireTimelapseReplacementFence: () => ({
    commit: vi.fn(),
    release: vi.fn(),
  }),
  flushStrict: vi.fn(async () => {}),
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleEventIndex: vi.fn(),
  scheduleCodexIndex: vi.fn(),
  scheduleSceneIndex: vi.fn(),
}));
vi.mock("@/features/ime/scheduler", () => ({
  scheduleImeExportRefresh: vi.fn(),
}));
// トークナイザの読込は、この試験の対象ではないので省く（数え方は本物のまま）。
vi.mock("@/features/chat/contextBuilder", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  ensureTokenizer: async () => {},
}));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    error: mocks.toastError,
    warning: mocks.toastWarning,
    success: vi.fn(),
    info: vi.fn(),
  }),
}));

// Renderer modules are loaded by specifier so that their types stay out of the
// Electron compile.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderer(specifier: string): Promise<Record<string, any>> {
  return import(/* @vite-ignore */ specifier);
}

const ADDON = path.join(
  path.resolve(__dirname, "..", ".."),
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const AI_POLICY_FULL =
  '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}';
const CHAT_SESSION_ID = "session-undo-adjacent-order";
const CREATE_CODEX_TOOL = {
  name: "create_codex_entry",
  description: "Create a codex entry.",
  inputSchema: { type: "object", properties: {}, required: [] },
};
const UPDATE_CODEX_TOOL = {
  name: "update_codex_entry",
  description: "Update a codex entry.",
  inputSchema: { type: "object", properties: {}, required: [] },
};
const CREATE_FORESHADOW_TOOL = {
  name: "create_foreshadow",
  description: "Create a foreshadow.",
  inputSchema: { type: "object", properties: {}, required: [] },
};
const UPDATE_FORESHADOW_TOOL = {
  name: "update_foreshadow",
  description: "Update a foreshadow.",
  inputSchema: { type: "object", properties: {}, required: [] },
};

let projectId = "";
let root: string | undefined;
let backend: NapiBackendLike | undefined;
let route: Route;
let workspacePath = "";
let codexStore: { getState: () => CodexStoreState };
let foreshadowStore: { getState: () => ForeshadowStoreState };
let historyStore: { getState: () => HistoryStoreState };

// 偽のモデルの台本と、その応答。Main の sendAgentMessage 境界で返す。
let modelTurn: ModelTurn = { blocks: [], stopReason: "end_turn" };
let script: Script = () => ({ blocks: [], stopReason: "end_turn" });
let modelCalls = 0;
let sequence = 0;

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(`expected ok, got: ${envelope.error}`);
  return envelope.value as T;
}

beforeAll(async () => {
  root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "grimodex-undo-adjacent-order-")),
  );
  const appData = path.join(root, "app-data");
  mkdirSync(appData);
  const { Backend } = createRequire(import.meta.url)(ADDON) as {
    Backend: new (appData: string) => NapiBackendLike;
  };
  backend = new Backend(appData);
  // 偽のモデルの送信口だけを差し替える。Main・Native・renderer は実物。
  const model = new Proxy(backend, {
    get(target, property) {
      if (property === "getAiSettings") {
        return async () =>
          JSON.stringify({ provider: "openai", model: "gpt-test" });
      }
      if (property === "sendAgentMessage") {
        return async () => JSON.stringify(modelTurn);
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as NapiBackendLike;
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const { IPC } = await import("../shared/ipcContract.js");
  const gate = await createProfileEgressGate(model);
  registerEventBus(model, undefined, gate);
  registerIpcRouter(
    model,
    {} as never,
    {
      resolveApiKeyForRequest: () => "test-key",
      getApiKeyForRequest: () => null,
    },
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

  // 利用方針を on にした作品を用意して開く（既存の試験と同じ seed の形）。
  const seeded = JSON.parse(
    await backend!.seedSampleWorkspace!("ja", AI_POLICY_FULL),
  ) as { path: string; projectId: string };
  workspacePath = seeded.path;
  projectId = seeded.projectId;
  ok(await route("open_workspace", { path: workspacePath }));
  ok(
    await route("db_execute", {
      sql: "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
      params: [CHAT_SESSION_ID, projectId, "取り消しの順序の試験"],
      method: "run",
    }),
  );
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
  // 作品の読込みを済ませ、保存された利用方針を判定が読むようにする。
  await useProjectStore.getState().refreshProjects();

  const typeApi = await renderer("@/features/codex/typeApi");
  await typeApi.ensureBuiltinTypes(projectId, "ja");

  codexStore = (await renderer("@/features/codex/codexStore")).useCodexStore;
  foreshadowStore = (await renderer("@/features/foreshadow/foreshadowStore"))
    .useForeshadowStore;
  historyStore = (await renderer("@/store/globalHistoryStore"))
    .useGlobalHistoryStore;
  // 作品の木を読み込み、読みの判定が同じ作品を見るようにする。
  const { useTreeStore } = await renderer("@/features/tree/treeStore");
  await useTreeStore.getState().loadTree(projectId, 1);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  if (backend) {
    const wire = await backend.shutdownWorkspaceLifecycle!();
    expect(JSON.parse(wire).status).toBe("closed");
  }
  if (root) rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  historyStore.getState().clear();
  await codexStore.getState().setFilterType(null);
});

function toolTurn(
  name: string,
  input: Record<string, unknown>,
  id: string,
): ModelTurn {
  return {
    blocks: [{ type: "tool_use", id, name, input }],
    stopReason: "tool_use",
  };
}

function endTurn(text: string): ModelTurn {
  return { blocks: [{ type: "text", content: text }], stopReason: "end_turn" };
}

/** 1 回だけ道具を呼び、その結果を受けたら終える。 */
function once(name: string, input: Record<string, unknown>): Script {
  return (_messages, call) => {
    if (call !== 1) return endTurn("done");
    sequence += 1;
    return toolTurn(name, input, `${name}-${sequence}`);
  };
}

/** loop の sendToLLM の代わり。台本の応答を Main に通し、capability を受け取る。 */
async function sendToLLM(messages: Msg[], tools: { name: string }[]) {
  modelCalls += 1;
  modelTurn = script(messages, modelCalls);
  sequence += 1;
  const turnId = `turn-${sequence}`;
  const chatMessageId = `assistant-${turnId}`;
  ok(
    await route("db_execute", {
      sql: "INSERT INTO chat_messages (id, session_id, role, content) VALUES (?, ?, 'assistant', '')",
      params: [chatMessageId, CHAT_SESSION_ID],
      method: "run",
    }),
  );
  const issued = ok<{ agentAuthorityCapabilities?: Record<string, unknown> }>(
    await route("send_agent_message", {
      messages: [{ role: "user", content: "write" }],
      tools: tools.map((tool) => ({ name: tool.name })),
      provider: "openai",
      chatMessageId,
      auditContext: {
        expectedWorkspacePath: workspacePath,
        projectId,
        operationId: `operation-${turnId}`,
        executionId: `execution-${turnId}`,
        parentExecutionId: null,
        pathId: "chat_agent_main",
      },
    }),
  );
  return {
    blocks: modelTurn.blocks,
    stopReason: modelTurn.stopReason,
    agentAuthorityCapabilities: issued.agentAuthorityCapabilities ?? {},
  };
}

/** 1 回のエージェントのターン（loop は renderer の本物を使う）。 */
async function runTurn(
  tool: { name: string; description: string; inputSchema: unknown },
  nextScript: Script,
): Promise<void> {
  modelCalls = 0;
  script = nextScript;
  const { runAgentLoop } = await renderer("@/features/chat/agent/agentLoop");
  const { executeTool } = await renderer("@/features/chat/agent/toolExecutors");
  await runAgentLoop({
    messages: [{ role: "user", content: "write" }],
    tools: [tool],
    tokenBudget: 1_000_000,
    sendToLLM,
    executeTool: (
      name: string,
      toolCallId: string,
      params: Record<string, unknown>,
      authorization?: unknown,
    ) =>
      executeTool(name, toolCallId, params, authorization, {
        currentSceneId: null,
      }),
    onProgress: () => undefined,
    onTextChunk: () => undefined,
    callLimitMessage: "call limit",
    tokenBudgetMessage: "token budget",
  });
}

async function selectRows<T>(sql: string, params: unknown[]): Promise<T[]> {
  return ok<{ rows: T[] }>(
    await route("db_execute", { sql, params, method: "all" }),
  ).rows;
}

interface EntryRow {
  version: number;
  aliases: string | null;
}
interface ForeshadowRow {
  version: number;
  intent: string | null;
}

async function entryRow(id: string): Promise<EntryRow> {
  const rows = await selectRows<EntryRow>(
    "SELECT version, aliases FROM codex_entries WHERE id = ? AND project_id = ?",
    [id, projectId],
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

async function foreshadowRow(id: string): Promise<ForeshadowRow> {
  const rows = await selectRows<ForeshadowRow>(
    "SELECT version, intent FROM foreshadows WHERE id = ? AND project_id = ?",
    [id, projectId],
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

/** 作成は AI の道具で行い、その取り消しの記録は残さない（以降の観測の対象にする）。 */
async function createEntry(name: string): Promise<string> {
  await runTurn(
    CREATE_CODEX_TOOL,
    once("create_codex_entry", { type: "location", name }),
  );
  const rows = await selectRows<{ id: string }>(
    "SELECT id FROM codex_entries WHERE project_id = ? AND name = ? ORDER BY id",
    [projectId, name],
  );
  expect(rows).toHaveLength(1);
  historyStore.getState().clear();
  await codexStore.getState().setFilterType(null);
  return rows[0].id;
}

async function createForeshadow(title: string): Promise<string> {
  await runTurn(
    CREATE_FORESHADOW_TOOL,
    once("create_foreshadow", { title, intent: "AI の元の意図" }),
  );
  const rows = await selectRows<{ id: string }>(
    "SELECT id FROM foreshadows WHERE project_id = ? AND title = ? ORDER BY id",
    [projectId, title],
  );
  expect(rows).toHaveLength(1);
  historyStore.getState().clear();
  await foreshadowStore.getState().load(projectId);
  return rows[0].id;
}

/** AI の道具で項目の別名を書く（AI の surface の書込み）。 */
async function aiAliases(id: string, aliases: string[]): Promise<void> {
  await runTurn(UPDATE_CODEX_TOOL, once("update_codex_entry", { id, aliases }));
}

/** 画面の手の更新。画面の一覧の版を基点にする（画面と同じ）。 */
async function handAliases(id: string, aliases: string[]): Promise<void> {
  await codexStore.getState().setFilterType(null);
  const baseVersion = codexStore
    .getState()
    .entries.find((entry) => entry.id === id)?.version;
  await codexStore
    .getState()
    .update(id, { aliases: JSON.stringify(aliases) }, { baseVersion });
}

async function aiIntent(id: string, intent: string): Promise<void> {
  const row = await foreshadowRow(id);
  await runTurn(
    UPDATE_FORESHADOW_TOOL,
    once("update_foreshadow", { id, baseVersion: row.version, intent }),
  );
}

async function handIntent(id: string, intent: string): Promise<void> {
  await foreshadowStore.getState().load(projectId);
  await foreshadowStore.getState().update(id, { intent }, projectId);
}

/**
 * 取り消し・やり直しを 1 段行う。表示のエラーが出ず、履歴の段が期待どおり移ることを確かめる。
 * 成功していれば段が移るので、衝突で止まった場合はここで失敗する。
 */
async function historyStep(
  direction: "undo" | "redo",
  expectedPast: number,
  expectedFuture: number,
): Promise<void> {
  const toastsBefore = mocks.toastError.mock.calls.length;
  await historyStore.getState()[direction]();
  expect(mocks.toastError.mock.calls.slice(toastsBefore)).toStrictEqual([]);
  expect(historyStore.getState().past).toHaveLength(expectedPast);
  expect(historyStore.getState().future).toHaveLength(expectedFuture);
}

it("項目: AI → 手 → 手の取り消し → AI の取り消し（AI の取り消しが成功する）", async () => {
  const id = await createEntry("場所-項目-AI後に手");
  const before = await entryRow(id);
  await aiAliases(id, ["AI別名"]);
  const afterAi = await entryRow(id);
  expect(afterAi.version).toBe(before.version + 1);
  await handAliases(id, ["手の別名"]);
  expect(historyStore.getState().past).toHaveLength(2);
  await historyStep("undo", 1, 1);
  expect((await entryRow(id)).aliases).toBe(afterAi.aliases);
  await historyStep("undo", 0, 2);
  expect((await entryRow(id)).aliases).toBe(before.aliases);
});

it("項目: AI → 手 → 手の取り消し → 手のやり直し → 手の取り消し → AI の取り消し（AI の取り消しが成功する）", async () => {
  const id = await createEntry("場所-項目-やり直し");
  const before = await entryRow(id);
  await aiAliases(id, ["AI別名"]);
  const afterAi = await entryRow(id);
  await handAliases(id, ["手の別名"]);
  const afterHand = await entryRow(id);
  await historyStep("undo", 1, 1);
  await historyStep("redo", 2, 0);
  expect((await entryRow(id)).aliases).toBe(afterHand.aliases);
  await historyStep("undo", 1, 1);
  expect((await entryRow(id)).aliases).toBe(afterAi.aliases);
  await historyStep("undo", 0, 2);
  expect((await entryRow(id)).aliases).toBe(before.aliases);
});

it("項目: AI を 2 回続けて書き、後から 2 回取り消す（どちらも成功する）", async () => {
  const id = await createEntry("場所-項目-AI二回");
  const before = await entryRow(id);
  await aiAliases(id, ["AI一"]);
  const first = await entryRow(id);
  await aiAliases(id, ["AI二"]);
  expect((await entryRow(id)).version).toBe(first.version + 1);
  await historyStep("undo", 1, 1);
  expect((await entryRow(id)).aliases).toBe(first.aliases);
  await historyStep("undo", 0, 2);
  expect((await entryRow(id)).aliases).toBe(before.aliases);
});

it("項目: AI → 手を 2 回 → 手を 2 回取り消す → AI の取り消し（AI の取り消しが成功する）", async () => {
  const id = await createEntry("場所-項目-手二回");
  const before = await entryRow(id);
  await aiAliases(id, ["AI別名"]);
  const afterAi = await entryRow(id);
  await handAliases(id, ["手一"]);
  const afterHand1 = await entryRow(id);
  await handAliases(id, ["手二"]);
  await historyStep("undo", 2, 1);
  expect((await entryRow(id)).aliases).toBe(afterHand1.aliases);
  await historyStep("undo", 1, 2);
  expect((await entryRow(id)).aliases).toBe(afterAi.aliases);
  await historyStep("undo", 0, 3);
  expect((await entryRow(id)).aliases).toBe(before.aliases);
});

it("伏線: AI → 手 → 手の取り消し → AI の取り消し（AI の取り消しが成功する）", async () => {
  const id = await createForeshadow("伏線-AI後に手");
  const before = await foreshadowRow(id);
  await aiIntent(id, "AI の更新後の意図");
  const afterAi = await foreshadowRow(id);
  expect(afterAi.version).toBe(before.version + 1);
  await handIntent(id, "手の意図");
  expect(historyStore.getState().past).toHaveLength(2);
  await historyStep("undo", 1, 1);
  expect((await foreshadowRow(id)).intent).toBe(afterAi.intent);
  await historyStep("undo", 0, 2);
  expect((await foreshadowRow(id)).intent).toBe(before.intent);
});

it("伏線: AI → 手 → 手の取り消し → 手のやり直し → 手の取り消し → AI の取り消し（AI の取り消しが成功する）", async () => {
  const id = await createForeshadow("伏線-やり直し");
  const before = await foreshadowRow(id);
  await aiIntent(id, "AI の更新後の意図");
  const afterAi = await foreshadowRow(id);
  await handIntent(id, "手の意図");
  const afterHand = await foreshadowRow(id);
  await historyStep("undo", 1, 1);
  await historyStep("redo", 2, 0);
  expect((await foreshadowRow(id)).intent).toBe(afterHand.intent);
  await historyStep("undo", 1, 1);
  expect((await foreshadowRow(id)).intent).toBe(afterAi.intent);
  await historyStep("undo", 0, 2);
  expect((await foreshadowRow(id)).intent).toBe(before.intent);
});

it("伏線: AI を 2 回続けて書き、後から 2 回取り消す（どちらも成功する）", async () => {
  const id = await createForeshadow("伏線-AI二回");
  const before = await foreshadowRow(id);
  await aiIntent(id, "AI一");
  const first = await foreshadowRow(id);
  await aiIntent(id, "AI二");
  expect((await foreshadowRow(id)).version).toBe(first.version + 1);
  await historyStep("undo", 1, 1);
  expect((await foreshadowRow(id)).intent).toBe(first.intent);
  await historyStep("undo", 0, 2);
  expect((await foreshadowRow(id)).intent).toBe(before.intent);
});

it("伏線: AI → 手を 2 回 → 手を 2 回取り消す → AI の取り消し（AI の取り消しが成功する）", async () => {
  const id = await createForeshadow("伏線-手二回");
  const before = await foreshadowRow(id);
  await aiIntent(id, "AI の更新後の意図");
  const afterAi = await foreshadowRow(id);
  await handIntent(id, "手一");
  const afterHand1 = await foreshadowRow(id);
  await handIntent(id, "手二");
  await historyStep("undo", 2, 1);
  expect((await foreshadowRow(id)).intent).toBe(afterHand1.intent);
  await historyStep("undo", 1, 2);
  expect((await foreshadowRow(id)).intent).toBe(afterAi.intent);
  await historyStep("undo", 0, 3);
  expect((await foreshadowRow(id)).intent).toBe(before.intent);
});

/** 作成の段を残したまま、AI の道具で項目を作る（作成の取り消しとやり直しも観測の対象にする）。 */
async function createEntryKeepingHistory(name: string): Promise<string> {
  await runTurn(
    CREATE_CODEX_TOOL,
    once("create_codex_entry", { type: "location", name }),
  );
  const rows = await selectRows<{ id: string }>(
    "SELECT id FROM codex_entries WHERE project_id = ? AND name = ? ORDER BY id",
    [projectId, name],
  );
  expect(rows).toHaveLength(1);
  await codexStore.getState().setFilterType(null);
  return rows[0].id;
}

/** 作成の段を残したまま、AI の道具で伏線を作る。 */
async function createForeshadowKeepingHistory(title: string): Promise<string> {
  await runTurn(
    CREATE_FORESHADOW_TOOL,
    once("create_foreshadow", { title, intent: "AI の元の意図" }),
  );
  const rows = await selectRows<{ id: string }>(
    "SELECT id FROM foreshadows WHERE project_id = ? AND title = ? ORDER BY id",
    [projectId, title],
  );
  expect(rows).toHaveLength(1);
  await foreshadowStore.getState().load(projectId);
  return rows[0].id;
}

// 作成が起点の順。作成の取り消しで行が無くなり、やり直しで入れ直した版を画面の覚えへつなぐ。
it("項目: AI の作成 → 手 → 取り消し 2 回 → やり直し 2 回（最後の手の変更が残る）", async () => {
  const id = await createEntryKeepingHistory("場所-項目-作成が起点");
  await handAliases(id, ["手の別名"]);
  const afterHand = await entryRow(id);
  await historyStep("undo", 1, 1);
  await historyStep("undo", 0, 2);
  await historyStep("redo", 1, 1);
  await historyStep("redo", 2, 0);
  expect((await entryRow(id)).aliases).toBe(afterHand.aliases);
});

it("項目: AI の作成 → AI の更新 → 手 → 取り消し 3 回 → やり直し 3 回（最後の手の変更が残る）", async () => {
  const id = await createEntryKeepingHistory("場所-項目-作成と更新が起点");
  await aiAliases(id, ["AI別名"]);
  await handSummary(id, "手の概要");
  const latest = await entryContent(id);
  await historyStep("undo", 2, 1);
  await historyStep("undo", 1, 2);
  await historyStep("undo", 0, 3);
  await historyStep("redo", 1, 2);
  await historyStep("redo", 2, 1);
  await historyStep("redo", 3, 0);
  expect(await entryContent(id)).toStrictEqual(latest);
});

it("伏線: AI の作成 → 手 → 取り消し 2 回 → やり直し 2 回（最後の手の変更が残る）", async () => {
  const id = await createForeshadowKeepingHistory("伏線-作成が起点");
  await handIntent(id, "手の意図");
  const afterHand = await foreshadowRow(id);
  await historyStep("undo", 1, 1);
  await historyStep("undo", 0, 2);
  await historyStep("redo", 1, 1);
  await historyStep("redo", 2, 0);
  expect((await foreshadowRow(id)).intent).toBe(afterHand.intent);
});

it("伏線: AI の作成 → AI の更新 → 手 → 取り消し 3 回 → やり直し 3 回（最後の手の変更が残る）", async () => {
  const id = await createForeshadowKeepingHistory("伏線-作成と更新が起点");
  await aiIntent(id, "AI の更新後の意図");
  await handIntent(id, "手の意図");
  const latest = await foreshadowRow(id);
  await historyStep("undo", 2, 1);
  await historyStep("undo", 1, 2);
  await historyStep("undo", 0, 3);
  await historyStep("redo", 1, 2);
  await historyStep("redo", 2, 1);
  await historyStep("redo", 3, 0);
  expect((await foreshadowRow(id)).intent).toBe(latest.intent);
});

// 途中で別の窓が版を進めたら、やり直しは行を変えずに衝突して止まる（作成のやり直しの後、と取り消しの後）。
it("項目: AI の作成 → 手 → 取り消し 2 回 → やり直し 1 回 → 別の窓の書込み → やり直しは衝突し、別の窓の内容が残る", async () => {
  const id = await createEntryKeepingHistory(
    "場所-項目-作成のやり直しの後に外の書込み",
  );
  await handAliases(id, ["手の別名"]);
  await historyStep("undo", 1, 1);
  await historyStep("undo", 0, 2);
  await historyStep("redo", 1, 1);
  await foreignSummary(id, "別の窓の内容");
  const before = await entryContent(id);
  await historyStore
    .getState()
    .redo()
    .catch(() => undefined);
  expect(await entryContent(id)).toStrictEqual(before);
  expect(before.summary).toContain("別の窓の内容");
});

it("項目: AI の作成 → 手 → 取り消し → 別の窓の書込み → やり直しは衝突し、別の窓の内容が残る", async () => {
  const id = await createEntryKeepingHistory(
    "場所-項目-作成の取り消しの後に外の書込み",
  );
  await handAliases(id, ["手の別名"]);
  await historyStep("undo", 1, 1);
  await foreignSummary(id, "別の窓の内容");
  const before = await entryContent(id);
  await historyStore
    .getState()
    .redo()
    .catch(() => undefined);
  expect(await entryContent(id)).toStrictEqual(before);
  expect(before.summary).toContain("別の窓の内容");
});

it("伏線: AI の作成 → 手 → 取り消し → 別の窓の書込み → やり直しは衝突し、別の窓の内容が残る", async () => {
  const id =
    await createForeshadowKeepingHistory("伏線-取り消しの後に外の書込み");
  await handIntent(id, "手の意図");
  await historyStep("undo", 1, 1);
  await foreignIntent(id, "外の意図");
  await historyStore
    .getState()
    .redo()
    .catch(() => undefined);
  expect((await foreshadowRow(id)).intent).toBe("外の意図");
});

// 同じ項目で先に取り消しとやり直しをした後も、AI の取り消しと手の取り消しが衝突せず通る。
it("項目: AI → 手 → 取り消し → やり直し → AI → 取り消し → 取り消し（どれも衝突せず通る）", async () => {
  const id = await createEntry("場所-項目-取り消しの後のAI");
  await aiAliases(id, ["AI一"]);
  const afterAi1 = await entryContent(id);
  await handSummary(id, "手一");
  await historyStep("undo", 1, 1);
  await historyStep("redo", 2, 0);
  await aiAliases(id, ["AI二"]);
  await historyStep("undo", 2, 1);
  await historyStep("undo", 1, 2);
  expect(await entryContent(id)).toStrictEqual(afterAi1);
});

it("項目: 手 → 手 → 取り消し → AI → 取り消し → 取り消し（どれも衝突せず通る）", async () => {
  const id = await createEntry("場所-項目-手の後のAI");
  const initial = await entryContent(id);
  await handSummary(id, "手一");
  await handSummary(id, "手二");
  await historyStep("undo", 1, 1);
  await aiAliases(id, ["AI別名"]);
  await historyStep("undo", 1, 1);
  await historyStep("undo", 0, 2);
  expect(await entryContent(id)).toStrictEqual(initial);
});

// 固定: AI の再生が画面の覚えた版を進めないと、AI の再生の後の手のやり直しが版の衝突になり、
// 手の段が past からも future からも外れる。取り消しを全部してから、やり直しを全部する。
it("項目: AI → 手 → 手の取り消し → AI の取り消し → AI のやり直し → 手のやり直し（版の衝突なく全部通る）", async () => {
  const id = await createEntry("場所-項目-取り消しを全部してやり直す");
  await aiAliases(id, ["AI別名"]);
  await handAliases(id, ["手の別名"]);
  const afterHand = await entryRow(id);
  await historyStep("undo", 1, 1);
  await historyStep("undo", 0, 2);
  await historyStep("redo", 1, 1);
  await historyStep("redo", 2, 0);
  expect((await entryRow(id)).aliases).toBe(afterHand.aliases);
});

// 固定: 伏線も同じ。画面の覚えた版と実の版がずれると、最後の手のやり直しが衝突する。
it("伏線: AI → 手 → 手の取り消し → AI の取り消し → AI のやり直し → 手のやり直し（版の衝突なく全部通る）", async () => {
  const id = await createForeshadow("伏線-取り消しを全部してやり直す");
  await aiIntent(id, "AI の更新後の意図");
  await handIntent(id, "手の意図");
  const afterHand = await foreshadowRow(id);
  await historyStep("undo", 1, 1);
  await historyStep("undo", 0, 2);
  await historyStep("redo", 1, 1);
  await historyStep("redo", 2, 0);
  expect((await foreshadowRow(id)).intent).toBe(afterHand.intent);
});

/** 画面の手の更新（概要）。AI が書く別名とは別の欄を使う。 */
async function handSummary(id: string, summary: string): Promise<void> {
  await codexStore.getState().setFilterType(null);
  const baseVersion = codexStore
    .getState()
    .entries.find((entry) => entry.id === id)?.version;
  await codexStore.getState().update(id, { summary }, { baseVersion });
}

async function entryContent(
  id: string,
): Promise<{ aliases: string; summary: string | null }> {
  const rows = await selectRows<{ aliases: string; summary: string | null }>(
    "SELECT aliases, summary FROM codex_entries WHERE id = ? AND project_id = ?",
    [id, projectId],
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

/** 別の窓の概要の書込み。画面のストアと履歴には触れない。 */
async function foreignSummary(id: string, summary: string): Promise<void> {
  const { updateCodexEntry } = await renderer("@/features/codex/api");
  await updateCodexEntry(projectId, id, { summary });
}

// 別の窓の書込み。画面のストアと履歴には触れず、今の行の版を基点にして書く。
async function foreignAliases(id: string, aliases: string[]): Promise<void> {
  const { updateCodexEntry } = await renderer("@/features/codex/api");
  await updateCodexEntry(projectId, id, { aliases: JSON.stringify(aliases) });
}

async function foreignIntent(id: string, intent: string): Promise<void> {
  const { updateForeshadow } = await renderer("@/features/foreshadow/api");
  const row = await foreshadowRow(id);
  await updateForeshadow(id, { intent }, row.version, projectId);
}

// 固定: 再生が版を書けず（別の窓の書込みで行の版が先に進み、再生の照合が外れる）、画面の覚えは進まない。
// 行の内容を変えないこと、古い覚えを基点にした次の更新が衝突することを、行の値で確かめる。
it("項目: AI の取り消しが書けず、別の窓の書込みで版が一つ進むと、画面の覚えは進まず行の内容は変えない", async () => {
  const id = await createEntry("場所-項目-外の書込みで版が進む");
  await aiAliases(id, ["AI別名"]);
  const afterAi = await entryRow(id);
  const foreign = JSON.stringify(["外の別名"]);
  await foreignAliases(id, ["外の別名"]);
  expect(await entryRow(id)).toStrictEqual({
    version: afterAi.version + 1,
    aliases: foreign,
  });
  await historyStore
    .getState()
    .undo()
    .catch(() => undefined);
  expect(await entryRow(id)).toStrictEqual({
    version: afterAi.version + 1,
    aliases: foreign,
  });
  await codexStore
    .getState()
    .update(
      id,
      { aliases: JSON.stringify(["画面の別名"]) },
      { baseVersion: afterAi.version },
    );
  expect(await entryRow(id)).toStrictEqual({
    version: afterAi.version + 1,
    aliases: foreign,
  });
});

it("伏線: AI の取り消しが書けず、別の窓の書込みで版が一つ進むと、行の内容は変えない", async () => {
  const id = await createForeshadow("伏線-外の書込みで版が進む");
  await aiIntent(id, "AI の更新後の意図");
  const afterAi = await foreshadowRow(id);
  const foreign = "外の意図";
  await foreignIntent(id, foreign);
  expect(await foreshadowRow(id)).toStrictEqual({
    version: afterAi.version + 1,
    intent: foreign,
  });
  await historyStore
    .getState()
    .undo()
    .catch(() => undefined);
  expect(await foreshadowRow(id)).toStrictEqual({
    version: afterAi.version + 1,
    intent: foreign,
  });
});

// 固定: 同じ依頼番号の取り消しを送り直すと、保存された応答を返し、版は一度しか進まない。
it("項目: 同じ依頼番号の取り消しを送り直すと、保存された応答を返し、版は一度しか進まない", async () => {
  const id = await createEntry("場所-項目-送り直し");
  await aiAliases(id, ["AI別名"]);
  const before = await entryRow(id);
  const journalId = (
    historyStore.getState().past.at(-1) as { operationId: string }
  ).operationId;
  const { applyUndoJournal } = await renderer(
    "@/features/agent-writes/undoJournal",
  );
  const first = await applyUndoJournal(journalId, "undo", "resend-undo-1");
  const again = await applyUndoJournal(journalId, "undo", "resend-undo-1");
  expect(first).toBe(before.version + 1);
  expect(again).toBe(first);
  expect((await entryRow(id)).version).toBe(before.version + 1);
});

// 固定: 再生で覚えが進んだ後に別の窓の書込みが版を一つ進めても、覚えは進まず、次の更新は衝突する。
it("項目: AI の取り消しの後に別の窓の書込みが版を一つ進めても、次の更新は衝突し行の内容は変えない", async () => {
  const id = await createEntry("場所-項目-取り消しの後に外の書込み");
  await aiAliases(id, ["AI別名"]);
  await historyStep("undo", 0, 1);
  const undone = await entryRow(id);
  const foreign = JSON.stringify(["外の別名"]);
  await foreignAliases(id, ["外の別名"]);
  expect(await entryRow(id)).toStrictEqual({
    version: undone.version + 1,
    aliases: foreign,
  });
  const screenVersion = codexStore
    .getState()
    .entries.find((entry) => entry.id === id)?.version;
  expect(screenVersion).toBe(undone.version);
  await codexStore
    .getState()
    .update(
      id,
      { aliases: JSON.stringify(["画面の別名"]) },
      { baseVersion: screenVersion },
    );
  expect(await entryRow(id)).toStrictEqual({
    version: undone.version + 1,
    aliases: foreign,
  });
});

it("項目: AI → 手 → AI → 手 を全部取り消してから全部やり直す（版の衝突なく全部通る）", async () => {
  const id = await createEntry("場所-項目-交互に全部やり直す");
  await aiAliases(id, ["AI一"]);
  await handSummary(id, "手一");
  await aiAliases(id, ["AI二"]);
  await handSummary(id, "手二");
  const latest = await entryContent(id);
  for (let i = 0; i < 4; i += 1) await historyStep("undo", 3 - i, i + 1);
  for (let i = 0; i < 4; i += 1) await historyStep("redo", i + 1, 3 - i);
  expect(await entryContent(id)).toStrictEqual(latest);
});

it("項目: AI → 手 → AI → 手 の後ろ二段を取り消して、二段やり直す（版の衝突なく通る）", async () => {
  const id = await createEntry("場所-項目-後ろ二段");
  await aiAliases(id, ["AI一"]);
  await handSummary(id, "手一");
  await aiAliases(id, ["AI二"]);
  await handSummary(id, "手二");
  const latest = await entryContent(id);
  await historyStep("undo", 3, 1);
  await historyStep("undo", 2, 2);
  await historyStep("redo", 3, 1);
  await historyStep("redo", 4, 0);
  expect(await entryContent(id)).toStrictEqual(latest);
});

it("項目: AI と手を三組重ね、全部取り消してから全部やり直す（隣の行が三つ以上でも通る）", async () => {
  const id = await createEntry("場所-項目-三組");
  await aiAliases(id, ["AI一"]);
  await handSummary(id, "手一");
  await aiAliases(id, ["AI二"]);
  await handSummary(id, "手二");
  await aiAliases(id, ["AI三"]);
  await handSummary(id, "手三");
  const latest = await entryContent(id);
  for (let i = 0; i < 6; i += 1) await historyStep("undo", 5 - i, i + 1);
  for (let i = 0; i < 6; i += 1) await historyStep("redo", i + 1, 5 - i);
  expect(await entryContent(id)).toStrictEqual(latest);
});

it("項目: 取り消しの途中で別の窓が直すと、やり直しは行の内容を変えず、別の窓の内容が残る", async () => {
  const id = await createEntry("場所-項目-途中で外の書込み");
  await aiAliases(id, ["AI一"]);
  await handSummary(id, "手一");
  await aiAliases(id, ["AI二"]);
  await handSummary(id, "手二");
  await historyStep("undo", 3, 1);
  await historyStep("undo", 2, 2);
  await foreignSummary(id, "別の窓の内容");
  await historyStore
    .getState()
    .redo()
    .catch(() => undefined);
  const content = await entryContent(id);
  expect(content.aliases).toBe(JSON.stringify(["AI一"]));
  expect(content.summary).toContain("別の窓の内容");
});

it("項目: AI と手の組み合わせで、取り消し → やり直し → 取り消し → やり直しを版の衝突なく通す", async () => {
  const id = await createEntry("場所-項目-取り消しとやり直しの交互");
  await aiAliases(id, ["AI一"]);
  await handSummary(id, "手一");
  await aiAliases(id, ["AI二"]);
  await handSummary(id, "手二");
  const latest = await entryContent(id);
  for (let i = 0; i < 4; i += 1) await historyStep("undo", 3 - i, i + 1);
  await historyStep("redo", 1, 3);
  await historyStep("redo", 2, 2);
  await historyStep("undo", 1, 3);
  await historyStep("redo", 2, 2);
  await historyStep("redo", 3, 1);
  await historyStep("redo", 4, 0);
  expect(await entryContent(id)).toStrictEqual(latest);
});

/**
 * 別の窓の書込みを重ねて、行の版を画面の覚えより先へ進める。
 * 画面の覚えと画面のストアには触れない。保護された表への直接の SQL は使わない。
 */
async function advanceEntryVersionByForeignWrites(
  id: string,
  times: number,
): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await foreignSummary(id, `別の窓の内容 ${i}`);
  }
}

// 版が先へ進んだ後の取り消しは、行の内容を変えず、今と同じ知らせ（再読込の合図と、段を外す警告）を出す。
it("項目: AI の更新の後に別の窓の書込みで版が先へ進むと、取り消しは行の内容を変えず衝突の知らせを出して段を外す", async () => {
  // 画面と同じく、知らせの経路（段を外す警告の登録）を読み込んでから試す。
  await renderer("@/features/concurrency/historyConflictSurface");
  const { useExternalWriteStore } = await renderer(
    "@/features/concurrency/externalWriteStore",
  );
  const reloadCount = (): number =>
    Object.values<number>(useExternalWriteStore.getState().reloadNonce).reduce(
      (sum, nonce) => sum + nonce,
      0,
    );
  const id = await createEntry("場所-項目-版が先へ進んだ後の取り消し");
  await aiAliases(id, ["AI別名"]);
  await advanceEntryVersionByForeignWrites(id, 5);
  const jumped = await entryRow(id);
  const errorsBefore = mocks.toastError.mock.calls.length;
  const warningsBefore = mocks.toastWarning.mock.calls.length;
  const reloadsBefore = reloadCount();
  await historyStore.getState().undo();
  expect(mocks.toastError.mock.calls.slice(errorsBefore)).toStrictEqual([]);
  expect(await entryRow(id)).toStrictEqual(jumped);
  expect((await entryContent(id)).aliases).toBe(JSON.stringify(["AI別名"]));
  expect(reloadCount()).toBe(reloadsBefore + 1);
  expect(mocks.toastWarning.mock.calls.slice(warningsBefore)).toStrictEqual([
    [
      expect.any(String),
      expect.objectContaining({ id: "history-dropped-by-conflict" }),
    ],
  ]);
  expect(historyStore.getState().past).toHaveLength(0);
  expect(historyStore.getState().future).toHaveLength(0);
});
