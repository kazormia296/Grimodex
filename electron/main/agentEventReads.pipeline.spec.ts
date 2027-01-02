// @vitest-environment happy-dom
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type Envelope,
  IPC,
  MASTRA_AGENT_TURN_QUESTION_EVENT,
  MASTRA_AGENT_WRITE_COMPLETED_EVENT,
  type NapiBackendLike,
} from "../shared/ipcContract.js";
import { fieldAuthorityRefusalText } from "../shared/agentFieldAuthorityRefusalText.js";
import { HOLD_EVENT_STICKIES } from "../shared/mastraAgentTurnWire.js";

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

// 配布物の bundle の代わりに、同じ実装を直に読む。
vi.mock("./mastraAgentLoader.js", async (original) => ({
  ...(await original<typeof import("./mastraAgentLoader.js")>()),
  loadMastraRoundTrip: () => async (input: never) =>
    (await import("./mastra/agentRuntime.js")).runRoundTrip(input),
}));

vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: () => undefined,
}));

type Backend = NapiBackendLike & {
  shutdownWorkspaceLifecycle(): Promise<string>;
};

// Electron の型検査には DOM 用のソースを取り込まず、実行時に読み込む。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const renderer = (specifier: string): Promise<Record<string, any>> =>
  import(/* @vite-ignore */ specifier);

const PROJECT = "default-project";
let root = "";
let source = "";
/** 付箋の保存を、これが終わるまで Main に届けない。 */
let stickySave: Promise<void> | undefined;
let restoreNetwork = () => {};
let backend: Backend | undefined;

function dispatchToMain(channel: string, ...args: unknown[]) {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error(`IPC ハンドラーがありません: ${channel}`);
  const send = () => handler({ sender: mocks.sender }, ...args);
  return args[0] === "editor_sticky_update" && stickySave
    ? stickySave.then(send)
    : send();
}

/** Main から画面への通知を、preload の受け口に届ける。 */
function sendToScreen(channel: string, payload: unknown): boolean {
  mocks.rendererEvents.get(IPC.event)!({}, channel, payload);
  return true;
}

async function open(workspace: string): Promise<void> {
  const { useWorkspaceStore } = await renderer("@/features/workspace/store");
  expect(await useWorkspaceStore.getState().openWorkspace(workspace)).toBe(
    "opened",
  );
}

async function command<T>(name: string, args: Record<string, unknown>) {
  const reply = (await dispatchToMain(IPC.invoke, name, args)) as Envelope;
  if (!reply.ok) throw new Error(reply.error);
  return reply.value as T;
}

interface Call {
  name: string;
  input: Record<string, unknown>;
}
type Step = Call[] | { before: () => unknown; calls: Call[] };
interface SentMessage {
  role: string;
  toolUseId?: string;
  content?: unknown;
  isError?: boolean;
}
const script: {
  steps: Step[];
  sent: SentMessage[];
  /** 書き込みが今の版を読む直前に、1 回だけ挟む。 */
  beforeVersion?: () => Promise<unknown>;
} = { steps: [], sent: [] };
let serial = 0;
/** Main が画面に頼んだ事の名前。 */
const questions: string[] = [];
/** 承認を始めた回数を見る。 */
let begin: { mockClear(): void };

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
    mkdtempSync(path.join(os.tmpdir(), "grimodex-event-reads-")),
  );
  source = path.join(root, "source");
  mocks.userData = path.join(root, "app-data");
  mkdirSync(mocks.userData);
  const native = new NativeBackend(mocks.userData);
  // AI の設定と応答だけを差し替える。
  const replies: Record<string, unknown> = {
    getAiSettings: async () => '{"provider":"anthropic"}',
    eventGetVersion: async (projectId: string, eventId: string) => {
      const before = script.beforeVersion;
      script.beforeVersion = undefined;
      await before?.();
      return native.eventGetVersion!(projectId, eventId);
    },
    sendAgentMessage: async (args: { messages: SentMessage[] }) => {
      script.sent = args.messages;
      const step = script.steps.shift();
      if (step && "before" in step) await step.before();
      const calls = Array.isArray(step) ? step : step?.calls;
      return JSON.stringify(
        calls
          ? {
              blocks: calls.map((call) => ({
                type: "tool_use",
                id: `call-${++serial}`,
                ...call,
              })),
              stopReason: "tool_use",
            }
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
  const approvals = approvalFixture();
  begin = approvals.begin;
  const owner = createMastraTurnOwner({
    approval: approvals.approval,
    open: true,
    backend,
    appVersion: "0.0.0-test",
    tokenizer: createPerCodePointTokenizer(),
    secrets: { resolveApiKeyForRequest: () => "dummy" } as never,
    profile: gate,
    loadRuntime: () => import("./mastra/agentRuntime.js"),
    loadReadBindings: () => import("./mastraTurnReadBindings.js"),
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
    sendWriteCompleted: (_, receipt) =>
      sendToScreen(MASTRA_AGENT_WRITE_COMPLETED_EVENT, receipt),
    sendQuestion: (_, question) => {
      questions.push(question.toolName);
      return sendToScreen(MASTRA_AGENT_TURN_QUESTION_EVENT, question);
    },
  });
  ipc.registerIpcRouter(
    backend,
    {} as never,
    { resolveApiKeyForRequest: () => "dummy", getApiKeyForRequest: () => null },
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
  // 画面の道具の判定が、保存した方針を読むようにする。
  const { useProjectStore } = await renderer("@/features/project/projectStore");
  await useProjectStore.getState().refreshProjects();
});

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

const TOOLS = [
  "create_event",
  "update_event",
  "delete_event",
  "set_event_participants",
  "list_events",
  "get_event_detail",
  "search_events",
  "create_codex_entry",
];

/** 台本の 1 回を走らせ、AI に返った道具の結果を順に返す。 */
type Run = (steps: Step[], tokenBudget?: number) => Promise<string[]>;
const results = () =>
  script.sent
    .filter((message) => message.role === "tool_result")
    .map((message) => String(message.content));

/** 会話と、作った物の出典になる返答の行を置く。 */
async function newTurn() {
  const { createSession } = await renderer("@/features/chat/chatApi");
  const session = (await createSession(PROJECT, "会話")).id as string;
  const n = String(++serial).padStart(12, "0");
  const reply = `reply-${n}`;
  await command("db_execute", {
    sql: "INSERT INTO chat_messages (id, session_id, role, content) VALUES (?, ?, 'assistant', '')",
    params: [reply, session],
    method: "run",
  });
  return { turnId: `00000000-0000-4000-8000-${n}`, session, reply, n };
}

const legacy: Run = async (steps, tokenBudget = 1_000_000) => {
  const { turnId, reply } = await newTurn();
  const { runAgentLoop } = await renderer("@/features/chat/agent/agentLoop");
  const { executeTool } = await renderer("@/features/chat/agent/toolExecutors");
  const tools = TOOLS.map((name) => ({
    name,
    description: name,
    inputSchema: { type: "object", properties: {}, required: [] },
  }));
  script.steps = [...steps];
  let sends = 0;
  await runAgentLoop({
    messages: [{ role: "user", content: "start" }],
    tools,
    tokenBudget,
    sendToLLM: (messages: SentMessage[]) =>
      command("send_agent_message", {
        messages,
        tools,
        provider: "openai",
        chatMessageId: reply,
        auditContext: {
          expectedWorkspacePath: source,
          projectId: PROJECT,
          operationId: turnId,
          executionId: `${turnId}-${++sends}`,
          parentExecutionId: null,
          pathId: "chat_agent_main",
        },
      }),
    executeTool: (name: string, id: string, params: unknown, grant: unknown) =>
      executeTool(name, id, params, grant, { currentSceneId: null }),
    onProgress: () => undefined,
    onTextChunk: () => undefined,
    callLimitMessage: "calls",
    tokenBudgetMessage: "tokens",
  });
  return results();
};

const mastra: Run = async (steps, tokenBudget = 1_000_000) => {
  const { turnId, session, reply, n } = await newTurn();
  const { startMastraAgentTurn } = await renderer("@/lib/mastraAgentTurn");
  const { registerMastraAgentTurnResponder } = await renderer(
    "@/application/chat/mastraAgentTurnResponder",
  );
  const unregister = await registerMastraAgentTurnResponder(
    turnId,
    () => undefined,
    {},
    { projectId: PROJECT, currentSceneId: null },
  );
  script.steps = [...steps];
  const outcome = await startMastraAgentTurn({
    turnId,
    projectId: PROJECT,
    projectLoaded: true,
    sessionVisible: true,
    chatSessionId: session,
    currentSceneId: null,
    chatMessageId: reply,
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
    tools: [
      ...new Set([
        ...TOOLS,
        ...steps.flatMap((step) =>
          (Array.isArray(step) ? step : step.calls).map(({ name }) => name),
        ),
      ]),
    ],
    loop: {
      tokenBudget,
      maxToolCalls: 20,
      maxUserQuestions: 8,
      contextWindow: 200_000,
      requestMaxOutputTokens: 4096,
      language: "ja",
      fallbackSystem: "system",
      controlMessages: {
        callLimitMessage: "calls",
        tokenBudgetMessage: "tokens",
        userQuestionLimitMessage: "questions",
      },
    },
  }).finally(unregister);
  expect(outcome).toMatchObject({ kind: "completed" });
  return results();
};

const chronicle = () => renderer("@/features/chronicle/api");
async function event(id: string) {
  const api = await chronicle();
  const row = (await api.getEvent(PROJECT, id)) as {
    title: string;
    note: string | null;
    kind: string;
    primaryCodexId: string | null;
  } | null;
  const participants = (await api.listEventParticipants(id)) as {
    codexEntryId: string;
  }[];
  return (
    row && { ...row, participants: participants.map((p) => p.codexEntryId) }
  );
}

/** AI が別の回で作った出来事。 */
async function aiEvent(note = "AIのメモ") {
  const title = `出来事${++serial}`;
  const replies = await legacy([
    [
      {
        name: "create_event",
        input: { title, note, startTime: 3, precision: "exact" },
      },
    ],
  ]);
  return (JSON.parse(replies[0]!) as { id: string }).id;
}
async function codexEntry(contextMode?: string) {
  const replies = await legacy([
    [
      {
        name: "create_codex_entry",
        input: { type: "character", name: `人物${++serial}` },
      },
    ],
  ]);
  const { id } = JSON.parse(replies[0]!) as { id: string };
  if (contextMode) {
    const { updateCodexEntry } = await renderer("@/features/codex/api");
    await updateCodexEntry(PROJECT, id, { contextMode });
  }
  return id;
}

const list: Call = { name: "list_events", input: {} };
const detail = (eventId: string): Call => ({
  name: "get_event_detail",
  input: { eventId },
});
const update = (eventId: string, fields: object): Call => ({
  name: "update_event",
  input: { eventId, ...fields },
});
const setParticipants = (eventId: string, ids: string[] = []): Call => ({
  name: "set_event_participants",
  input: { eventId, codexEntryIds: ids },
});
const remove = (eventId: string): Call => ({
  name: "delete_event",
  input: { eventId },
});
const readFirst = (eventId: string) =>
  `Error: Read event '${eventId}' with get_event_detail before changing its note or participants, or deleting it.`;
/** 別の会話の AI が、この回の応答の前に書く。 */
const otherAi = (id: string, fields: object) => async () => {
  const steps = script.steps;
  await legacy([[detail(id)], [update(id, fields)]]);
  script.steps = steps;
};
const body = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
/** 画面の store で、出来事の付箋を置き、直し、並べる。 */
async function stickies(eventId: string) {
  const key = { kind: "chronicle-event", id: eventId };
  const { loadEditorStickies, useEditorStickyStore } = await renderer(
    "@/features/editor/stickies/editorStickyStore",
  );
  const { listEditorStickies } = await renderer(
    "@/features/editor/stickies/editorStickyApi",
  );
  await loadEditorStickies(PROJECT, key);
  const store = useEditorStickyStore.getState();
  return {
    add: async (text: string, fields: object) =>
      (await store.create(PROJECT, key, { body: body(text), ...fields }))
        .id as string,
    edit: (id: string, text: string) =>
      store.update(id, PROJECT, key, { body: body(text) }),
    /** 版と時刻は復元で変わるので除く。 */
    list: async () =>
      (
        (await listEditorStickies(PROJECT, key)) as Record<string, unknown>[]
      ).map(
        ({
          version: _version,
          createdAt: _created,
          updatedAt: _updated,
          ...note
        }) => note,
      ),
  };
}
const succeeded = (reply: string | undefined) =>
  expect(reply).not.toMatch(/^Error:/);

// 同じ台本を、従来の loop と Main の回に当てる。
describe.each([
  ["従来の loop", legacy, false],
  ["Mastra の回", mastra, true],
] as const)("%s", (_, run, asksAuthor) => {
  it("一覧だけを読んだ出来事は、題名は変えられ、メモ・参加者・削除は詳細の読みを案内する", async () => {
    const id = await aiEvent();
    begin.mockClear();
    const replies = await run([
      [list],
      [
        update(id, { title: "AI の題" }),
        update(id, { note: "AI2" }),
        setParticipants(id),
        remove(id),
      ],
    ]);
    succeeded(replies[1]);
    expect(replies.slice(2)).toEqual([
      readFirst(id),
      readFirst(id),
      readFirst(id),
    ]);
    expect(begin).not.toHaveBeenCalled();
    expect(await event(id)).toMatchObject({
      title: "AI の題",
      note: "AIのメモ",
    });
  });

  it("詳細を読んだ後の応答では、メモと参加者を続けて変えられる", async () => {
    const id = await aiEvent();
    const person = await codexEntry();
    const replies = await run([
      [detail(id), update(id, { note: "同じ応答" })],
      [update(id, { note: "AI2" }), setParticipants(id, [person])],
      [update(id, { note: "AI3" })],
    ]);
    expect(replies[1]).toBe(readFirst(id));
    for (const reply of replies.slice(2)) succeeded(reply);
    expect(await event(id)).toMatchObject({
      note: "AI3",
      participants: [person],
    });
  });

  it("書いた後の読みは、同じ応答の中でも新しい内容になり、次の変更の根拠になる", async () => {
    const id = await aiEvent();
    const replies = await run([
      [detail(id)],
      [list, update(id, { note: "AI2" }), detail(id)],
      [update(id, { note: "AI3" })],
      [list, update(id, { title: "題2" }), list],
      [update(id, { title: "題3" })],
    ]);
    for (const reply of replies) succeeded(reply);
    expect(replies[3]).toContain("AI2");
    expect(replies[7]).toContain("題2");
    expect(await event(id)).toMatchObject({ title: "題3", note: "AI3" });
  });

  it("前後に空白の付いた ID でも、読んで変えられる", async () => {
    const id = await aiEvent();
    const spaced = ` ${id} `;
    const replies = await run([
      [detail(spaced)],
      [update(spaced, { note: "AI2" }), setParticipants(spaced)],
    ]);
    for (const reply of replies) succeeded(reply);
    expect(await event(id)).toMatchObject({ note: "AI2" });
  });

  it("読んだ後に別の会話の AI が変えた出来事は、読み直すまで書かない", async () => {
    const id = await aiEvent();
    const replies = await run([
      [detail(id)],
      {
        before: otherAi(id, { note: "別の AI" }),
        calls: [
          update(id, { note: "AI2" }),
          update(id, { title: "AI の題" }),
          setParticipants(id),
        ],
      },
      [detail(id)],
      [update(id, { note: "AI3" })],
    ]);
    expect(replies.slice(1, 4)).toEqual(Array(3).fill(readFirst(id)));
    expect(replies[4]).toContain("別の AI");
    succeeded(replies[5]);
    expect(await event(id)).toMatchObject({ note: "AI3" });
  });

  it("読んだ後に作者が直したメモは、そのまま残す", async () => {
    const id = await aiEvent();
    const replies = await run([
      [detail(id)],
      {
        before: async () =>
          (await chronicle()).updateEvent(id, PROJECT, { note: "作者" }),
        calls: [update(id, { note: "AI2" })],
      },
      [detail(id)],
      [update(id, { note: "AI3" })],
    ]);
    expect(replies[1]).toBe(readFirst(id));
    expect(replies[3]).toContain("NEX_FIELD_AUTHORITY_DENIED");
    expect(await event(id)).toMatchObject({ note: "作者" });
  });

  it("前の回で読んだ詳細は、次の回の書き込みの根拠にしない", async () => {
    const id = await aiEvent();
    await run([[detail(id)]]);
    expect(await run([[update(id, { note: "AI2" })]])).toEqual([readFirst(id)]);
  });

  it("自分で作った出来事は、読まずに変えて消せる", async () => {
    const title = `出来事${++serial}`;
    const note = update("", { note: "AI2" });
    const gone = remove("");
    const replies = await run([
      [
        {
          name: "create_event",
          input: { title, startTime: 3, precision: "exact" },
        },
      ],
      {
        before: async () => {
          const rows = (await (await chronicle()).listEvents(PROJECT)) as {
            id: string;
            title: string;
          }[];
          const { id } = rows.find((row) => row.title === title)!;
          note.input.eventId = gone.input.eventId = id;
        },
        calls: [note],
      },
      [gone],
      [gone],
    ]);
    for (const reply of replies.slice(0, 3)) succeeded(reply);
    expect(replies.slice(3)).toEqual([
      asksAuthor
        ? readFirst(String(gone.input.eventId))
        : "Error: Event not found",
    ]);
    expect(await event(String(gone.input.eventId))).toBeNull();
  });

  it("読まずに頼んだ削除は、案内に従って詳細を読めば、同じ回の中で進む", async () => {
    const id = await aiEvent();
    begin.mockClear();
    const replies = await run([[remove(id)], [detail(id)], [remove(id)]]);
    expect(replies[0]).toBe(readFirst(id));
    expect(replies[1]).toContain(id);
    succeeded(replies[2]);
    expect(begin).toHaveBeenCalledTimes(asksAuthor ? 1 : 0);
    expect(await event(id)).toBeNull();
  });

  it("読んだ後に別の会話の AI が変えた出来事の削除は、作者が今の内容を見て承認した時だけ消す", async () => {
    const id = await aiEvent();
    begin.mockClear();
    const replies = await run([
      [detail(id)],
      { before: otherAi(id, { note: "別の AI" }), calls: [remove(id)] },
    ]);
    if (asksAuthor) {
      expect(begin).toHaveBeenCalledOnce();
      succeeded(replies[1]);
      expect(await event(id)).toBeNull();
    } else {
      expect(replies[1]).toBe(readFirst(id));
      expect(await event(id)).toMatchObject({ note: "別の AI" });
    }
  });

  it("削除した出来事の付箋を、作者の取り消しで復元する", async () => {
    const id = await aiEvent();
    const notes = await stickies(id);
    const first = await notes.add("付箋の本文", {
      colorSlot: 2,
      inlineOffset: 12,
      blockOffset: 34,
    });
    await notes.add("もう 1 枚", { inlineOffset: 5, blockOffset: 6 });
    const before = await notes.list();
    expect(before).toHaveLength(2);

    // 画面で保存を待っている変更も控える。削除が始まるまで、保存は届かない。
    let save!: () => void;
    stickySave = new Promise((resolve) => {
      save = resolve;
    });
    const saving = notes.edit(first, "直した本文");
    questions.length = 0;
    const replies = await run([
      [detail(id)],
      {
        before: () => {
          const release = () => setTimeout(save, 50);
          if (!asksAuthor) release();
          else
            void vi
              .waitFor(() => expect(questions).toHaveLength(1), 30_000)
              .then(release, release);
        },
        calls: [remove(id)],
      },
    ]).finally(() => {
      save();
      stickySave = undefined;
    });
    await saving;
    expect(questions).toEqual(asksAuthor ? [HOLD_EVENT_STICKIES] : []);
    succeeded(replies[1]);
    expect(await event(id)).toBeNull();
    expect(await notes.list()).toEqual([]);

    const expected = before.map((note) =>
      note.id === first ? { ...note, body: body("直した本文") } : note,
    );
    const { useGlobalHistoryStore: history } = await renderer(
      "@/store/globalHistoryStore",
    );
    await history.getState().undo();
    expect(await event(id)).not.toBeNull();
    expect(await notes.list()).toEqual(expected);

    await history.getState().redo();
    expect(await event(id)).toBeNull();
    await history.getState().undo();
    expect(await notes.list()).toEqual(expected);
  });

  it("上限で切れた詳細は、全部を読んだ事にしない", async () => {
    const id = await aiEvent("長いメモ。".repeat(1_800));
    const replies = await run(
      [
        [detail(id)],
        [update(id, { note: "AI2" }), update(id, { title: "AI の題" })],
      ],
      30_000,
    );
    expect(replies[0]).toContain("[truncated:");
    expect(replies[1]).toContain("is too long to read in full in this turn");
    succeeded(replies[2]);
    expect(await event(id)).toMatchObject({ title: "AI の題" });
  });

  it("AI に見えない項目と無い項目は、同じ文で断り、出来事に結ばない", async () => {
    const id = await aiEvent();
    const shown = await codexEntry();
    const title = `出来事${++serial}`;
    for (const target of [await codexEntry("hidden"), "missing-entry"]) {
      const replies = await run([
        [detail(id)],
        [
          setParticipants(id, [shown, target]),
          update(id, { primaryCodexId: target }),
          update(id, { locationCodexId: target }),
          ...[
            { participantCodexIds: [target] },
            { primaryCodexId: target },
            { locationCodexId: target },
          ].map((link) => ({
            name: "create_event",
            input: { title, startTime: 3, precision: "exact", ...link },
          })),
        ],
      ]);
      expect(replies.slice(1)).toEqual(Array(6).fill("Error: Entry not found"));
    }
    expect(await event(id)).toMatchObject({
      participants: [],
      primaryCodexId: null,
    });
    const rows = (await (await chronicle()).listEvents(PROJECT)) as {
      title: string;
    }[];
    expect(rows.filter((row) => row.title === title)).toEqual([]);
  });
});

it("Mastra の回：作者の変更と重なって断られた書き込みの後の読みは、作者の変更を含む", async () => {
  const id = await aiEvent();
  const replies = await mastra([
    [detail(id)],
    {
      before: () => {
        script.beforeVersion = async () =>
          (await chronicle()).updateEvent(id, PROJECT, { title: "作者の題" });
      },
      calls: [detail(id), update(id, { note: "AI2" }), detail(id)],
    },
  ]);
  expect(replies[1]).not.toContain("作者の題");
  expect(replies[2]).toMatch(/^Error:/);
  expect(replies[3]).toContain("作者の題");
  const saved = await event(id);
  expect(saved).toMatchObject({ title: "作者の題" });
  expect(saved).not.toMatchObject({ note: "AI2" });
});

describe("作者の項目への書き込みを Native が断る", () => {
  async function denied(call: Call, read: Call[] = []) {
    const replies = await mastra([...(read.length ? [read] : []), [call]]);
    const message = replies.at(-1) ?? "";
    expect
      .soft(
        fieldAuthorityRefusalText(message, "ja"),
        `${call.name}: ${message}`,
      )
      .toBe(
        "AI からは変えられない項目があるため、この書き換えは反映していません。",
      );
  }

  it("update_codex_entry", async () => {
    const id = await codexEntry();
    const api = await renderer("@/features/codex/api");
    await api.updateCodexEntry(PROJECT, id, { name: "作者の人物" });
    const before = await api.getCodexEntry(PROJECT, id);
    await denied({ name: "update_codex_entry", input: { id, name: "AI" } });
    expect(await api.getCodexEntry(PROJECT, id)).toEqual(before);
  });

  it("update_foreshadow", async () => {
    const api = await renderer("@/features/foreshadow/api");
    const { id } = await api.createForeshadow({
      projectId: PROJECT,
      title: "作者の伏線",
    });
    const before = await api.getForeshadow(id);
    await denied({
      name: "update_foreshadow",
      input: { id, baseVersion: before.version, title: "AI" },
    });
    expect(await api.getForeshadow(id)).toEqual(before);
  });

  async function scene() {
    const id = crypto.randomUUID();
    const api = await renderer("@/features/tree/api");
    await api.createNode({
      id,
      projectId: PROJECT,
      nodeType: "scene",
      title: "作者の場面",
      sortOrder: `b${++serial}`,
    });
    return id;
  }

  it("apply_ai_tree_plan", async () => {
    const nodeId = await scene();
    const { useTreeStore } = await renderer("@/features/tree/treeStore");
    await useTreeStore.getState().loadTree(PROJECT);
    const { getNode } = await renderer("@/features/tree/api");
    const before = await getNode(nodeId);
    await denied({
      name: "apply_ai_tree_plan",
      input: {
        kind: "reorganize",
        ops: [{ op: "rename", nodeId, title: "AI" }],
      },
    });
    expect(await getNode(nodeId)).toEqual(before);
  });

  it("出来事の題、参加者、場面との結び付き、因果関係を保つ", async () => {
    const api = await chronicle();
    const eventId = await aiEvent();
    const effect = await aiEvent();
    const other = await aiEvent();
    const linked = await scene();
    const unlinked = await scene();
    await api.updateEvent(eventId, PROJECT, { title: "作者の題" });
    await api.setEventParticipants(eventId, PROJECT, [await codexEntry()]);
    await api.linkSceneToEvent(PROJECT, linked, eventId);
    await api.addEventRelation(PROJECT, eventId, effect);
    const snapshot = async () => ({
      event: await event(eventId),
      links: await api.listSceneEvents([eventId]),
      relations: await api.listEventRelations(PROJECT),
    });
    const before = await snapshot();
    for (const call of [
      update(eventId, { title: "AI" }),
      setParticipants(eventId),
      { name: "stamp_scene_event", input: { eventId, sceneId: unlinked } },
      { name: "unstamp_scene_event", input: { eventId, sceneId: linked } },
      {
        name: "add_event_relation",
        input: { causeEventId: eventId, effectEventId: other },
      },
      {
        name: "remove_event_relation",
        input: { causeEventId: eventId, effectEventId: effect },
      },
    ]) {
      await denied(call, [detail(eventId)]);
      expect.soft(await snapshot(), call.name).toEqual(before);
    }
  });
});
