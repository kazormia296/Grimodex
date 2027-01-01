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
    queued: [] as string[],
    received: [] as string[],
    replies: new Map<string, unknown>(),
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

// 列は本物を使い、入った命令の名前だけを控える。
vi.mock("@/lib/ipcQueue", async (importOriginal) => {
  const actual = await importOriginal<RendererModules["@/lib/ipcQueue"]>();
  return {
    ...actual,
    enqueueIpc: (...args: Parameters<typeof actual.enqueueIpc>) => {
      mocks.queued.push(args[0]);
      return actual.enqueueIpc(...args);
    },
  };
});

type Backend = NapiBackendLike & {
  shutdownWorkspaceLifecycle(): Promise<string>;
};

interface RendererModules {
  "@/lib/ipcQueue": {
    enqueueIpc(
      cmd: string,
      run: () => Promise<unknown>,
      timeoutMs: number | null,
      ...rest: unknown[]
    ): Promise<unknown>;
  };
  "@/features/workspace/store": {
    useWorkspaceStore: {
      getState(): { openWorkspace(path: string): Promise<string> };
    };
  };
  "@/features/project/api": {
    updateProject(id: string, data: { aiPolicy: string }): Promise<unknown>;
  };
  "@/features/tree/api": {
    createNode(data: {
      id: string;
      projectId: string;
      nodeType: "scene";
      title: string;
      sortOrder: string;
    }): Promise<unknown>;
  };
  "@/features/tree/treeStore": {
    useTreeStore: {
      getState(): { reloadTreeOrThrow(projectId: string): Promise<void> };
    };
  };
  "@/lib/mastraAgentTurn": {
    startMastraAgentTurn(
      request: Record<string, unknown>,
    ): Promise<Record<string, unknown>>;
    cancelMastraAgentTurn(request: { turnId: string }): Promise<unknown>;
  };
  "@/application/chat/mastraAgentTurnResponder": {
    registerMastraAgentTurnResponder(
      turnId: string,
      assertAuthority: () => void,
      askUser: Record<string, unknown>,
    ): Promise<() => void>;
  };
}

// Electron の型検査には DOM 用のソースを取り込まず、実行時に読み込む。
function renderer<K extends keyof RendererModules>(
  specifier: K,
): Promise<RendererModules[K]> {
  return import(/* @vite-ignore */ specifier) as Promise<RendererModules[K]>;
}

const PROJECT = "default-project";
// ipcQueue.ts の MAX_CONCURRENT。
const SLOTS = 4;
let root = "";
let source = "";
let restoreNetwork = () => {};
let backend: Backend | undefined;

function dispatchToMain(channel: string, ...args: unknown[]) {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error(`IPC ハンドラーがありません: ${channel}`);
  const reply = handler({ sender: mocks.sender }, ...args);
  if (channel === IPC.invoke) {
    mocks.received.push(String(args[0]));
    mocks.replies.set(String(args[0]), reply);
  }
  return reply;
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
const scenes = () =>
  rows(
    "SELECT id, title FROM tree_nodes WHERE project_id = ? AND node_type = 'scene' ORDER BY id",
  ) as Promise<{ id: string; title: string }[]>;
const proposals = () =>
  rows("SELECT id FROM prose_staging WHERE project_id = ? ORDER BY id");

type Call = { id: string; name: string; input: Record<string, unknown> };
const script: { call?: Call; deliver?: (question: unknown) => void } = {};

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
    mkdtempSync(path.join(os.tmpdir(), "grimodex-delegated-stop-")),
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
      script.deliver?.(question);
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
  // 画面側の方針は、作品を開く時に読む。
  await open(path.join(root, "scratch"));
  await open(source);
  const { createNode } = await renderer("@/features/tree/api");
  await createNode({
    id: "target-scene",
    projectId: PROJECT,
    nodeType: "scene",
    title: "target",
    sortOrder: "a0",
  });
  const { useTreeStore } = await renderer("@/features/tree/treeStore");
  await useTreeStore.getState().reloadTreeOrThrow(PROJECT);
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

/** 道具を 1 つ呼ぶ回を始め、画面の列で書き込みを待たせてから、列を流す。 */
async function runTurn(
  turnId: string,
  call: Call,
  command: string,
  stop: boolean,
) {
  const { enqueueIpc } = await renderer("@/lib/ipcQueue");
  const turn = await renderer("@/lib/mastraAgentTurn");
  const { registerMastraAgentTurnResponder } = await renderer(
    "@/application/chat/mastraAgentTurnResponder",
  );
  const unregister = await registerMastraAgentTurnResponder(turnId, () => {}, {
    getSessionId: () => "chat",
  });
  onTestFinished(unregister);
  const question = new Promise<unknown>((resolve) => {
    script.deliver = resolve;
  });
  script.call = call;
  mocks.queued.length = 0;
  mocks.received.length = 0;
  mocks.replies.clear();
  const finished = turn.startMastraAgentTurn({
    turnId,
    projectId: PROJECT,
    projectLoaded: true,
    sessionVisible: true,
    chatSessionId: "chat",
    currentSceneId: null,
    chatMessageId: `message-${turnId}`,
    userMessageId: `user-${turnId}`,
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
  onTestFinished(async () => {
    await turn.cancelMastraAgentTurn({ turnId });
    await finished.catch(() => undefined);
  });
  const payload = await Promise.race([
    question,
    finished.then((outcome) => {
      throw new Error(`道具を呼ぶ前に回が終わった: ${JSON.stringify(outcome)}`);
    }),
  ]);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  onTestFinished(() => release());
  const holders = Array.from({ length: SLOTS }, () =>
    enqueueIpc("test_slot", () => held, null),
  );
  mocks.rendererEvents.get(IPC.event)!(
    {},
    MASTRA_AGENT_TURN_QUESTION_EVENT,
    payload,
  );
  await vi.waitFor(() => expect(mocks.queued).toContain(command), {
    timeout: 8_000,
  });
  expect(mocks.received).not.toContain(command);
  if (stop)
    expect(await turn.cancelMastraAgentTurn({ turnId })).toEqual({
      kind: "ok",
      found: true,
    });
  release();
  await Promise.all(holders);
  const outcome = await finished;
  await vi.waitFor(() => expect(mocks.received).toContain(command));
  // 書込みの有無は、Main が返事をした後に数える。
  expect(await mocks.replies.get(command)).toMatchObject({ ok: !stop });
  return outcome;
}

const plan = (title: string): Call => ({
  id: `plan-${title}`,
  name: "apply_ai_tree_plan",
  input: {
    kind: "scaffold",
    ops: [
      {
        op: "create",
        tempId: "tmp:scene",
        parentRef: null,
        nodeType: "scene",
        title,
      },
    ],
  },
});
const turnIdOf = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

it.each([false, true])(
  "画面の列で待つ構成案は、回が有効な時だけ書き込む（停止: %s）",
  async (stop) => {
    const before = await scenes();
    const outcome = await runTurn(
      turnIdOf(stop ? 1 : 2),
      plan("構成案"),
      "ai_tree_plan_apply",
      stop,
    );
    expect(outcome).toMatchObject({
      kind: "completed",
      loopResult: { stoppedReason: stop ? "aborted" : "completed" },
    });
    expect(await scenes()).toHaveLength(before.length + (stop ? 0 : 1));
  },
  60_000,
);

it.each([false, true])(
  "画面の列で待つ本文の提案は、回が有効な時だけ受け付ける（停止: %s）",
  async (stop) => {
    const before = await proposals();
    const outcome = await runTurn(
      turnIdOf(stop ? 3 : 4),
      {
        id: "body",
        name: "propose_scene_body",
        input: { sceneId: "target-scene", text: "本文の案", mode: "append" },
      },
      "agent_propose_scene_body",
      stop,
    );
    expect(outcome).toMatchObject({
      kind: "completed",
      loopResult: { stoppedReason: stop ? "aborted" : "completed" },
    });
    expect(await proposals()).toHaveLength(before.length + (stop ? 0 : 1));
  },
  60_000,
);
