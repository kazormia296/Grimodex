// @vitest-environment happy-dom
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import {
  IPC,
  MASTRA_AGENT_TURN_QUESTION_EVENT,
  type NapiBackendLike,
} from "../shared/ipcContract.js";
import { openSqliteInChildProcess } from "./sqliteChildProcess.testSupport.js";

const mocks = vi.hoisted(() => {
  const target = (id: number) => ({
    id,
    isDestroyed: () => false,
    on: () => undefined,
    once: () => undefined,
    off: () => undefined,
    removeListener: () => undefined,
  });
  const sender = target(7);
  return {
    handlers: new Map<string, (...args: unknown[]) => unknown>(),
    sender,
    win: { ...target(70), webContents: sender },
    rendererEvents: new Map<string, (...args: unknown[]) => void>(),
    userData: "",
  };
});

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => mocks.userData,
    getGPUFeatureStatus: () => ({}),
    isPackaged: false,
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: {
    fromWebContents: () => mocks.win,
    getAllWindows: () => [],
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    },
    on: vi.fn(),
  },
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]) =>
      dispatchToMain(channel, ...args),
    on: (channel: string, handler: (...args: unknown[]) => void) => {
      mocks.rendererEvents.set(channel, handler);
    },
    send: vi.fn(),
  },
  contextBridge: {
    exposeInMainWorld: (name: string, value: unknown) =>
      vi.stubGlobal(name, value),
  },
}));

vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: () => undefined,
}));

type Backend = NapiBackendLike & {
  shutdownWorkspaceLifecycle(): Promise<string>;
};

interface RendererModules {
  "@/features/workspace/store": {
    useWorkspaceStore: {
      getState(): { openWorkspace(path: string): Promise<string> };
    };
  };
  "@/features/project/api": {
    updateProject(id: string, data: { aiPolicy: string }): Promise<unknown>;
  };
  "@/lib/mastraAgentTurn": {
    startMastraAgentTurn(
      request: Record<string, unknown>,
    ): Promise<Record<string, unknown>>;
  };
  "@/application/chat/mastraAgentTurnResponder": {
    registerMastraAgentTurnResponder(
      turnId: string,
      assertAuthority: () => void,
      askUser: Record<string, unknown>,
      scope: undefined,
      isSessionVisible: undefined,
      reserveReplyRow: (
        tool: string,
        toolCallId: string,
      ) => Promise<{ error?: string } | null>,
    ): Promise<() => void>;
  };
  "@/features/chat/chatApi": {
    createSession(projectId: string, title: string): Promise<{ id: string }>;
    addMessage(...args: unknown[]): Promise<unknown>;
    listMessages(sessionId: string): Promise<{ id: string }[]>;
  };
  "@/application/chat/chatAssistantRowReservation": {
    createAssistantRowReservation(deps: Record<string, unknown>): {
      readonly reserved: boolean;
      before(
        tool: string,
        toolCallId: string,
        authorized: boolean,
      ): Promise<{ error?: string } | null>;
      persist(
        sessionId: string,
        content: string,
        extra: Record<string, unknown>,
      ): Promise<unknown>;
    };
  };
}

// Electron の型検査には DOM 用のソースを取り込まず、実行時に読み込む。
function renderer<K extends keyof RendererModules>(
  specifier: K,
): Promise<RendererModules[K]> {
  return import(/* @vite-ignore */ specifier) as Promise<RendererModules[K]>;
}

const PROJECT = "default-project";
let root = "";
let source = "";
let restoreNetwork = () => {};
let backend: Backend | undefined;

function dispatchToMain(channel: string, ...args: unknown[]) {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error(`IPC ハンドラーがありません: ${channel}`);
  return handler({ sender: mocks.sender }, ...args);
}

async function open(workspace: string): Promise<void> {
  const { useWorkspaceStore } = await renderer("@/features/workspace/store");
  expect(await useWorkspaceStore.getState().openWorkspace(workspace)).toBe(
    "opened",
  );
}

// Native が開いている file を同じプロセスで開閉しないよう、別のプロセスで読む。
async function rows(sql: string): Promise<unknown[]> {
  const db = await openSqliteInChildProcess(path.join(source, "grimodex.db"));
  try {
    return (await db.prepare(sql).all(PROJECT)) as unknown[];
  } finally {
    await db.close();
  }
}
type Call = { id: string; name: string; input: Record<string, unknown> };
const script: { call?: Call } = {};

beforeAll(async () => {
  const addon = path.resolve(
    __dirname,
    "..",
    "native",
    "grimodex-node",
    "grimodex-node.node",
  );
  const { Backend: NativeBackend } = createRequire(import.meta.url)(addon) as {
    Backend: new (appData: string) => Backend;
  };
  root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "grimodex-reply-row-")),
  );
  source = path.join(root, "source");
  mocks.userData = path.join(root, "app-data");
  mkdirSync(mocks.userData);
  const native = new NativeBackend(mocks.userData);
  // AI の設定と応答だけを差し替える。
  const replies: Record<string, unknown> = {
    getAiSettings: async () => '{"provider":"anthropic"}',
    sendAgentMessage: async () => {
      const call = script.call;
      script.call = undefined;
      return JSON.stringify(
        call
          ? { blocks: [{ type: "tool_use", ...call }], stopReason: "tool_use" }
          : {
              blocks: [{ type: "text", content: "done" }],
              stopReason: "end_turn",
            },
      );
    },
  };
  backend = new Proxy(native, {
    get(target, key) {
      if (typeof key === "string" && key in replies) return replies[key];
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const { loadMastraForTest } =
    await import("./mastra/agentModel.testSupport.js");
  const { guard } = await loadMastraForTest();
  restoreNetwork = () => guard.restore();
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus } = await import("./events.js");
  const ipc = await import("./ipc.js");
  const { createMastraTurnOwner } = await import("./mastraTurnOwner.js");
  const { approvalFixture } = await import("./mastraApproval.testSupport.js");
  const { createPerCodePointTokenizer } =
    await import("../shared/mastraRead/tokenizer.testSupport.js");
  const gate = await createProfileEgressGate(backend);
  registerEventBus(backend, undefined, gate);
  const owner = createMastraTurnOwner({
    approval: approvalFixture().approval,
    open: true,
    backend,
    appVersion: "0.0.0-test",
    tokenizer: createPerCodePointTokenizer(),
    secrets: { resolveApiKeyForRequest: () => "dummy" } as never,
    profile: gate,
    loadRuntime: () => import("./mastra/agentRuntime.js"),
    issueWriteCapabilities: (sender, args, reply, writer, identity, defer) =>
      ipc.issueAgentAuthorityCapabilitiesForSender(
        sender,
        { ...args } as never,
        reply,
        writer,
        identity as never,
        defer,
        { issuer: "mastra" },
      ),
    agentAuthorityRequestId: ipc.agentAuthorityRequestId,
    bindWriteCapability: ipc.consumeAndBindAgentAuthorityCapability,
    sendWriteCompleted: () => true,
    sendQuestion: (_, question) => {
      mocks.rendererEvents.get(IPC.event)!(
        {},
        MASTRA_AGENT_TURN_QUESTION_EVENT,
        question,
      );
      return true;
    },
  });
  ipc.registerIpcRouter(
    backend,
    {} as never,
    undefined,
    undefined,
    { active: false } as never,
    gate,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    owner,
  );
  await import("../preload/index.js");

  await open(source);
  const { updateProject } = await renderer("@/features/project/api");
  await updateProject(PROJECT, {
    aiPolicy: JSON.stringify({
      preset: "full",
      toggles: {
        chat: true,
        bodyWrite: true,
        analysis: true,
        structureWrite: true,
        knowledgeWrite: true,
      },
    }),
  });
}, 60_000);

afterAll(async () => {
  try {
    if (backend) {
      const closed = JSON.parse(await backend.shutdownWorkspaceLifecycle());
      expect(closed.status).toBe("closed");
    }
  } finally {
    restoreNetwork();
    vi.unstubAllGlobals();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

const replies = () =>
  rows(
    "SELECT m.id, m.role, m.content FROM chat_messages m JOIN chat_sessions s ON s.id = m.session_id WHERE s.project_id = ? ORDER BY m.id",
  );

/** 道具を 1 つ呼ぶ回。画面が置いた返答の行を、回の後に本文で更新する。 */
async function runTurn(n: number, call: Call, sessionId?: string) {
  const turnId = `00000000-0000-4000-8000-00000000000${n}`;
  const replyId = `reply-${n}`;
  const chatApi = await renderer("@/features/chat/chatApi");
  const { createAssistantRowReservation } = await renderer(
    "@/application/chat/chatAssistantRowReservation",
  );
  const turn = await renderer("@/lib/mastraAgentTurn");
  const { registerMastraAgentTurnResponder } = await renderer(
    "@/application/chat/mastraAgentTurnResponder",
  );
  const session =
    sessionId ?? (await chatApi.createSession(PROJECT, "会話")).id;
  const row = createAssistantRowReservation({
    chatApi,
    getSessionId: () => session,
    message: { id: replyId, createdAt: new Date().toISOString() },
    getMessages: () => [],
    assertCurrent: () => {},
    writeGuards: [],
    debugLog: { warn: () => {} },
    errorDetail: String,
  });
  onTestFinished(
    await registerMastraAgentTurnResponder(
      turnId,
      () => {},
      { getSessionId: () => session },
      undefined,
      undefined,
      (tool, toolCallId) => row.before(tool, toolCallId, true),
    ),
  );
  script.call = call;
  const outcome = await turn.startMastraAgentTurn({
    turnId,
    projectId: PROJECT,
    projectLoaded: true,
    sessionVisible: true,
    chatSessionId: session,
    currentSceneId: null,
    chatMessageId: replyId,
    userMessageId: `user-${n}`,
    messages: [
      { role: "system", content: "system" },
      { role: "user", content: "start" },
    ],
    route: {
      provider: "anthropic",
      model: "fixture",
      endpointId: null,
      apiVariant: null,
      expectedOllamaEndpoint: null,
      thinking: null,
      effort: null,
      reasoningEnabled: null,
      reasoningEffort: null,
      webSearch: null,
    },
    systemCacheSegments: null,
    systemVolatileTail: null,
    fullyInjectedIds: [],
    tools: [call.name],
    loop: {
      tokenBudget: 10000,
      maxToolCalls: 10,
      maxUserQuestions: 8,
      contextWindow: 32000,
      requestMaxOutputTokens: 4096,
      language: "ja",
      fallbackSystem: "system",
      controlMessages: {
        callLimitMessage: "calls",
        tokenBudgetMessage: "tokens",
        userQuestionLimitMessage: "questions",
      },
    },
  });
  const saved = await replies();
  return { outcome, replyId, row, session, saved };
}

const CALLS = {
  create_snippet: {
    table: "snippets",
    input: { title: "断片", content: "内容" },
  },
  create_codex_entry: {
    table: "codex_entries",
    input: { name: "項目", type: "character" },
  },
} as const;
const made = (table: string) =>
  rows(
    `SELECT source_chat_message_id AS source FROM ${table} WHERE project_id = ? AND source_chat_message_id IS NOT NULL`,
  );

it.each([
  ["create_snippet", 1],
  ["create_codex_entry", 2],
] as const)(
  "%s は、画面が先に置いた返答の行を出典にして作る",
  async (name, n) => {
    const { table, input } = CALLS[name];
    const { outcome, replyId, row, session, saved } = await runTurn(n, {
      id: "make",
      name,
      input,
    });
    expect(outcome).toMatchObject({
      kind: "completed",
      loopResult: {
        stoppedReason: "completed",
        toolCallRecords: [{ resultSummary: `${name} completed` }],
      },
    });
    const reply = { id: replyId, role: "assistant" };
    expect(row.reserved).toBe(true);
    expect(saved).toContainEqual({ ...reply, content: "" });
    expect(await made(table)).toEqual([{ source: replyId }]);

    await row.persist(session, "done", {});
    const after = await replies();
    expect(after).toHaveLength(saved.length);
    expect(after).toContainEqual({ ...reply, content: "done" });
    expect(await made(table)).toEqual([{ source: replyId }]);
  },
  60_000,
);

it("返答の行を置けない時は、断片も項目も作らない", async () => {
  const before = [await made("snippets"), await made("codex_entries")];
  for (const [n, name] of [
    [3, "create_snippet"],
    [4, "create_codex_entry"],
  ] as const) {
    const { outcome, row } = await runTurn(
      n,
      { id: "make", name, input: CALLS[name].input },
      "no-such-session",
    );
    expect(outcome).toMatchObject({
      loopResult: {
        toolCallRecords: [
          {
            resultSummary: expect.stringContaining(
              "assistant message row could not be reserved",
            ),
          },
        ],
      },
    });
    expect(row.reserved).toBe(false);
  }
  expect([await made("snippets"), await made("codex_entries")]).toEqual(before);
}, 60_000);
