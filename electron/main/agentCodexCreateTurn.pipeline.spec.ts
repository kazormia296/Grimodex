import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";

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

interface CodexStoreState {
  setFilterType: (type: string | null) => Promise<void>;
}
interface HistoryStoreState {
  past: { entityId?: unknown }[];
  clear: () => void;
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
  getRecorderSessionId: () => "agent-codex-create-turn-test",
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
let projectId = "";
// 作成の出所（source_chat_message_id）は chat_messages を参照するので、会話と応答の行を先に作る。
const CHAT_SESSION_ID = "session-codex-create-turn";
const CREATE_CODEX_TOOL = {
  name: "create_codex_entry",
  description: "Create a codex entry.",
  inputSchema: { type: "object", properties: {}, required: [] },
};

let root: string | undefined;
let backend: NapiBackendLike | undefined;
let route: Route;
let workspacePath = "";
let codexStore: { getState: () => CodexStoreState };
let historyStore: { getState: () => HistoryStoreState };
let codexApi: Record<string, unknown> & {
  listCodexEntries: (...args: never[]) => unknown;
};

// 偽のモデルの台本と、その応答。Main の sendAgentMessage 境界で返す。
let modelTurn: ModelTurn = { blocks: [], stopReason: "end_turn" };
let script: Script = () => ({ blocks: [], stopReason: "end_turn" });
let modelCalls = 0;
let sequence = 0;
let firstCallId = "";
let seenResults = new Map<
  string,
  { toolUseId: string; isError: boolean; content: unknown }
>();

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(`expected ok, got: ${envelope.error}`);
  return envelope.value as T;
}

beforeAll(async () => {
  root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "grimodex-agent-codex-turn-")),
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
      params: [CHAT_SESSION_ID, projectId, "作成の試験"],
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
  historyStore = (await renderer("@/store/globalHistoryStore"))
    .useGlobalHistoryStore;
  codexApi = (await renderer("@/features/codex/api")) as typeof codexApi;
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

function nextId(label: string): string {
  sequence += 1;
  return `${label}-${sequence}`;
}

function toolTurn(input: Record<string, unknown>, id: string): ModelTurn {
  return {
    blocks: [{ type: "tool_use", id, name: "create_codex_entry", input }],
    stopReason: "tool_use",
  };
}

function endTurn(text: string): ModelTurn {
  return { blocks: [{ type: "text", content: text }], stopReason: "end_turn" };
}

/** 1 回だけ作成し、その結果を受けたら終える。 */
function createOnce(input: Record<string, unknown>): Script {
  return (_messages, call) => {
    if (call !== 1) return endTurn("done");
    firstCallId = nextId("codex-create");
    return toolTurn(input, firstCallId);
  };
}

/** 作成の結果がエラーだったときは、同じ内容で 1 回だけ再度呼び出し、その後は終える。 */
function createWithRetryAfterError(input: Record<string, unknown>): Script {
  return (messages, call) => {
    if (call === 1) {
      firstCallId = nextId("codex-create");
      return toolTurn(input, firstCallId);
    }
    const first = messages.find(
      (message) =>
        message.role === "tool_result" && message.toolUseId === firstCallId,
    );
    if (call === 2 && first?.isError === true) {
      return toolTurn(input, nextId("codex-create"));
    }
    return endTurn("done");
  };
}

/** loop の sendToLLM の代わり。台本の応答を Main に通し、capability を受け取る。 */
async function sendToLLM(messages: Msg[], tools: { name: string }[]) {
  modelCalls += 1;
  for (const message of messages) {
    if (message.role === "tool_result" && message.toolUseId) {
      seenResults.set(message.toolUseId, {
        toolUseId: message.toolUseId,
        isError: message.isError === true,
        content: message.content,
      });
    }
  }
  modelTurn = script(messages, modelCalls);
  const turnId = nextId("turn");
  const chatMessageId = `assistant-${turnId}`;
  // 実際の送信と同じく、応答の行を先に作る。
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
async function runTurn(nextScript: Script): Promise<void> {
  modelCalls = 0;
  seenResults = new Map();
  script = nextScript;
  const { runAgentLoop } = await renderer("@/features/chat/agent/agentLoop");
  const { executeTool } = await renderer("@/features/chat/agent/toolExecutors");
  await runAgentLoop({
    messages: [{ role: "user", content: "write" }],
    tools: [CREATE_CODEX_TOOL],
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

/** 成功の結果の content は JSON の文字列。その中の ID を読む。 */
function returnedId(content: unknown): string | null {
  if (typeof content !== "string") return null;
  try {
    const parsed = JSON.parse(content) as { id?: unknown };
    return typeof parsed.id === "string" ? parsed.id : null;
  } catch {
    return null;
  }
}

/** 作品の行と、取り消しの記録と、モデルが受けた成功の結果を集める。 */
async function observe(name: string) {
  const rows = ok<{ rows: { id: string; name: string; type: string }[] }>(
    await route("db_execute", {
      sql: "SELECT id, name, type FROM codex_entries WHERE project_id = ? AND name = ? ORDER BY id",
      params: [projectId, name],
      method: "all",
    }),
  ).rows;
  const undoable = new Set(
    historyStore.getState().past.map((entry) => entry.entityId),
  );
  const first = seenResults.get(firstCallId);
  // 結果が届かなければ returnedIds は空のままになり、照合の expect が落ちる。
  const returnedIds = [...seenResults.values()]
    .filter((result) => !result.isError)
    .map((result) => returnedId(result.content))
    .filter((id): id is string => id !== null);
  return {
    firstError: first?.isError === true ? String(first.content) : null,
    rowIds: rows.map((row) => row.id),
    returnedIds,
    rows: rows.length,
    undoable: rows.filter((row) => undoable.has(row.id)).length,
    unrecorded: rows.filter((row) => !undoable.has(row.id)).length,
    modelCalls,
    toolResults: [...seenResults.values()],
  };
}

/** 項目は 1 件だけで、モデルが受けた成功の結果の ID が、その行の ID と同じ。 */
function expectReturnedRow(seen: { rowIds: string[]; returnedIds: string[] }) {
  expect(seen.rowIds).toHaveLength(1);
  expect(seen.returnedIds).toStrictEqual(seen.rowIds);
}

it("作成の結果を ID で確かめ、成功として返り、取り消しの記録に積まれる", async () => {
  const name = "場所-別の種類";
  await codexStore.getState().setFilterType("character");
  await runTurn(createOnce({ type: "location", name }));
  const seen = await observe(name);
  expect(seen).toMatchObject({
    firstError: null,
    rows: 1,
    undoable: 1,
    unrecorded: 0,
  });
  expectReturnedRow(seen);
});

it("続く応答の後も、項目は 1 件で、取り消しの記録が 1 件", async () => {
  const name = "場所-2";
  await codexStore.getState().setFilterType("character");
  await runTurn(createWithRetryAfterError({ type: "location", name }));
  const seen = await observe(name);
  expect(seen).toMatchObject({
    firstError: null,
    rows: 1,
    undoable: 1,
    unrecorded: 0,
  });
  expect(seenResults.get(firstCallId)?.isError).toBe(false);
  expectReturnedRow(seen);
});

it("読みが失敗しても、項目は 1 件で、取り消しの記録が 1 件", async () => {
  const name = "人物-3";
  const list = vi.spyOn(codexApi, "listCodexEntries") as unknown as {
    mockRejectedValueOnce: (error: Error) => void;
    mockRestore: () => void;
  };
  list.mockRejectedValueOnce(new Error("read failure"));
  // 注入した読みの失敗の記録 1 行は、ここで受けて確かめる。ほかの行はそのまま出す。
  const originalConsoleError = console.error;
  const expectedLines: unknown[][] = [];
  const errorLog = vi.spyOn(console, "error").mockImplementation((...args) => {
    if (args.map(String).join(" ").includes("read failure")) {
      expectedLines.push(args);
      return;
    }
    originalConsoleError(...args);
  });
  try {
    await runTurn(createWithRetryAfterError({ type: "character", name }));
    expect(expectedLines).toHaveLength(1);
    expect(expectedLines[0].map(String).join(" ")).toContain("[CodexStore]");
  } finally {
    errorLog.mockRestore();
    list.mockRestore();
  }
  const seen = await observe(name);
  expect(seen).toMatchObject({
    firstError: null,
    rows: 1,
    undoable: 1,
    unrecorded: 0,
  });
  expect(seenResults.get(firstCallId)?.isError).toBe(false);
  expectReturnedRow(seen);
});

it("対照：作成は成功として返り、取り消しの記録に積まれる", async () => {
  const name = "人物-対照";
  await runTurn(createOnce({ type: "character", name }));
  const seen = await observe(name);
  expect(seen).toMatchObject({
    firstError: null,
    rows: 1,
    undoable: 1,
    unrecorded: 0,
  });
  expectReturnedRow(seen);
});
