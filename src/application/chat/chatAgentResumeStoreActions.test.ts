// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  AgentRunInterruptedStatus,
  AgentRunResumeResponses,
} from "@/../electron/shared/agentRunResumeWire";
import type { ChatMessage } from "@/features/chat/chatTypes";
import type { AgentRunNotifyRequest } from "@/../electron/shared/agentRunLifecycleWire";

const mocks = vi.hoisted(() => ({
  enabled: true,
  restricted: false,
  load: vi.fn(),
  invoke: vi.fn(),
  send: vi.fn(),
  list: vi.fn(),
  add: vi.fn(),
  prepare: vi.fn(),
  tool: vi.fn(),
  summaries: vi.fn(),
  recall: vi.fn(),
  beforeLoad: vi.fn(),
  reserveTimelapse: vi.fn(() => ({ commit: vi.fn(), discard: vi.fn() })),
}));
vi.mock("@/features/timelapse/captureChat", async (original) => ({
  ...(await original<typeof import("@/features/timelapse/captureChat")>()),
  reserveChatMessageAdds: mocks.reserveTimelapse,
}));
vi.mock("./agentRunNotifyAvailability", () => ({
  get AGENT_RUN_NOTIFY_ENABLED() {
    return mocks.enabled;
  },
}));
vi.mock("@/features/chat/chatRecall", async (original) => ({
  ...(await original<typeof import("@/features/chat/chatRecall")>()),
  fetchChatRecall: mocks.recall,
}));
vi.mock("@/features/license/gate", async (original) => ({
  ...(await original<typeof import("@/features/license/gate")>()),
  isWriteRestrictedByLicense: () => mocks.restricted,
}));
vi.mock("@/features/chat/chatApi", async (original) => ({
  ...(await original<typeof import("@/features/chat/chatApi")>()),
  listMessages: mocks.list,
  addMessage: mocks.add,
  sendAgentMessage: mocks.send,
  saveMessagePrompt: async () => {},
  getSessionForProject: async () => ({ id: "session", projectId: "project" }),
  listSummaries: mocks.summaries,
}));
vi.mock("@/features/tree/api", async (original) => ({
  ...(await original<typeof import("@/features/tree/api")>()),
  getNode: async () => ({
    id: "origin",
    projectId: "project",
    title: "起点の場面",
  }),
  loadSceneContent: async () => "",
}));
vi.mock("@/features/project/api", async (original) => ({
  ...(await original<typeof import("@/features/project/api")>()),
  getProject: async () => ({ id: "project", title: "作品", language: "ja" }),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: async () => {},
}));
vi.mock("@/features/chat/agent/toolExecutors", async (original) => ({
  ...(await original<typeof import("@/features/chat/agent/toolExecutors")>()),
  executeTool: mocks.tool,
}));
vi.mock("@/features/chat/agent/agentLoop", { spy: true });

const status: AgentRunInterruptedStatus = {
  status: "found",
  runId: "run",
  version: 3,
  runStatus: "interrupted",
  phase: "resumable",
  waitingFor: null,
  resumable: true,
  resumeKind: "before_response",
  contentAvailable: true,
  savedPendingDiscard: false,
  userMessageComplete: false,
  reason: null,
};
const time = (seconds: string) => `2026-12-04T00:00:${seconds}.000Z`;
const user = {
  id: "user",
  createdAt: time("02"),
  content: "元の依頼文",
  mentionedSceneIds: ["mention"],
};
const assistant = { id: "assistant", createdAt: time("03") };
const claimed = {
  status: "claimed",
  runId: status.runId,
  version: status.version + 1,
  bundle: {
    userMessage: user,
    assistantMessage: assistant,
    turn: {
      activeSceneId: "origin",
      effectiveSceneId: "origin",
      mentionedSceneIds: ["mention"],
      mentionedCodexIds: ["codex"],
      commandInstruction: "元の指示",
    },
  },
} satisfies AgentRunResumeResponses["agent_run_resume"];
const row = (
  id: string,
  role: ChatMessage["role"],
  createdAt: string,
  content = "",
): ChatMessage => ({
  id,
  sessionId: "session",
  role,
  createdAt,
  content,
  metadata: null,
});
const originalRows = () => [
  row("earlier", "user", time("00"), "前の発言"),
  {
    ...row("summary", "system", time("01"), "後の発言を含む要約"),
    metadata: '{"summary_id":"s"}',
  },
  row(assistant.id, "assistant", assistant.createdAt),
  row("later", "user", time("04"), "後の発言"),
];
const reply = {
  blocks: [{ type: "text", content: "続き" }],
  stopReason: "end_turn",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let db: ChatMessage[];
let claim: () => unknown;
let notify: (request: AgentRunNotifyRequest) => unknown;
let interrupted: boolean;
let checkpoint: typeof claimed.bundle | undefined;

const notificationRequests = () =>
  mocks.invoke.mock.calls
    .filter(([command]) => command === "agent_run_notify")
    .map(([, request]) => request as AgentRunNotifyRequest);
const events = () => notificationRequests().map(({ event }) => event);

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.enabled = true;
  mocks.restricted = false;
  vi.doMock("./chatAgentResumeStoreActions", async (original) => {
    mocks.load();
    await mocks.beforeLoad();
    return original();
  });
  db = originalRows();
  claim = () => {
    interrupted = false;
    return claimed;
  };
  interrupted = true;
  checkpoint = claimed.bundle;
  notify = (request) => {
    if (request.event === "closed") interrupted = true;
    if (request.event === "finalized") checkpoint = undefined;
    return { status: "recorded" };
  };
  mocks.invoke.mockImplementation(async (command, request) => {
    if (command === "agent_run_interrupted_status")
      return interrupted ? status : { status: "none" };
    if (command === "agent_run_resume") return claim();
    if (command === "agent_run_notify") return notify(request);
    if (
      command === "agent_run_interrupted_content" &&
      interrupted &&
      checkpoint
    ) {
      return {
        status: "found",
        scope: "user_only",
        next: "discard",
        userMessage: checkpoint.userMessage,
        assistantMessage: null,
      };
    }
    throw new Error(command);
  });
  mocks.list.mockImplementation(async () =>
    db.map((message) => ({ ...message })),
  );
  mocks.add.mockImplementation(async (sessionId, role, content, options) => {
    const existing = db.find((message) => message.id === options.id);
    const saved = {
      ...row(options.id, role, options.createdAt, content),
      sessionId,
      metadata: options.metadata ?? null,
    };
    if (existing) {
      if (existing.createdAt !== options.createdAt)
        throw new Error("時刻の競合");
      if (
        role === "assistant" &&
        (!options.replaceReservedAssistant || existing.content)
      )
        throw new Error("確定済みの競合");
      Object.assign(existing, saved);
    } else {
      db.push(saved);
    }
    return saved;
  });
  mocks.send.mockResolvedValue(reply);
  mocks.summaries.mockResolvedValue([{ summary: "後の発言を含む要約" }]);
  mocks.recall.mockResolvedValue([{ text: "起点より後の会話検索結果" }]);
  mocks.beforeLoad.mockReset().mockResolvedValue(undefined);
  mocks.tool.mockImplementation(async (name, toolCallId) => ({
    name,
    toolCallId,
    content: null,
    summary: "作成済み",
    tokensUsed: 0,
  }));
  mocks.prepare.mockResolvedValue({
    prompt: "文脈",
    contextPlan: { digest: "digest" },
    totalTokens: 20,
    layers: [],
    fullyInjectedIds: [],
  });
  vi.stubGlobal("grimodex", {
    shell: "electron",
    invoke: async (command: string, args: unknown) => ({
      ok: true,
      value: await mocks.invoke(command, args),
    }),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.doUnmock("./chatAgentResumeStoreActions");
  vi.unstubAllGlobals();
});

async function setup() {
  const { createStore } = await import("zustand/vanilla");
  const { createConfiguredChatTurnStoreActions } =
    await import("./chatTurnStoreComposition");
  const { createChatTurnRuntime } = await import("./chatTurnRuntime");
  const { createChatUserQuestionRuntime } =
    await import("./chatUserQuestionRuntime");
  const { registerChatContextPreparation } =
    await import("./chatContextPreparation");
  const { setCurrentWorkspaceIdentity } =
    await import("@/runtime/workspaceIdentity");
  const { useWorkspaceStore } = await import("@/features/workspace/store");
  const { useTreeStore } = await import("@/features/tree/treeStore");
  const { DEFAULT_AI_SETTINGS, useAiSettingsStore } =
    await import("@/features/chat/store");
  const { publishCurrentProjectId } =
    await import("@/application/project/currentProjectAuthority");
  setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
  useWorkspaceStore.setState({
    activeWorkspacePath: "/workspace",
    workspaceOpenRevision: 1,
    workspaceHydrated: true,
  });
  publishCurrentProjectId("project");
  useTreeStore.setState({ projectId: "project" });
  useAiSettingsStore.setState({
    chatModelOverride: null,
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider: "anthropic",
      model: "claude-test",
    },
  });
  registerChatContextPreparation({
    prepare: mocks.prepare,
    isAuthorityCurrent: () => true,
  });
  const runtime = createChatTurnRuntime();
  const chat = createStore<import("./chatStoreTypes").ChatState>(
    () =>
      ({
        activeSessionId: "session",
        activeProjectId: "project",
        activeSceneId: "scene",
        chatScope: "scene",
        messages: originalRows(),
        sessions: [],
        inputPinnedEntryIds: [],
        excludedAutoEntryIds: [],
        sessionStableCodexIds: [],
        _cancelPendingUserQuestion: () => {},
      }) as unknown as import("./chatStoreTypes").ChatState,
  );
  const prepareChatTurn = vi.fn(() => null);
  const actions = createConfiguredChatTurnStoreActions({
    get: chat.getState,
    set: chat.setState,
    subscribe: chat.subscribe,
    turnRuntime: runtime,
    userQuestionRuntime: createChatUserQuestionRuntime(),
    prepareChatTurn,
  });
  if (!mocks.enabled) return { actions, chat, runtime, prepareChatTurn };
  const { useAgentRunInterruptionStore } =
    await import("./agentRunInterruptionStore");
  await vi.waitFor(() => {
    const store = useAgentRunInterruptionStore.getState();
    expect(
      store.selection && store.byConversation.get(store.selection.key),
    ).toEqual(status);
  });
  const store = useAgentRunInterruptionStore.getState();
  const selection = store.selection!;
  return {
    actions,
    chat,
    runtime,
    prepareChatTurn,
    resume: () =>
      useAgentRunInterruptionStore.getState().resume(selection, status),
    discard: () =>
      useAgentRunInterruptionStore.getState().retrySave(selection, status),
    interruptedStatus: () =>
      useAgentRunInterruptionStore.getState().byConversation.get(selection.key),
    setCurrentWorkspaceIdentity,
  };
}

it(
  "旗を閉じると通常送信から再開の読込も IPC も起きない",
  { timeout: 20_000 },
  async () => {
    mocks.enabled = false;
    const { actions, prepareChatTurn } = await setup();
    await actions.sendMessage("通常の依頼");
    await vi.dynamicImportSettled();
    expect(prepareChatTurn).toHaveBeenCalledOnce();
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalled();
  },
);

it("ライセンス制限中は IPC を一度も呼ばない", async () => {
  const { resume } = await setup();
  mocks.invoke.mockClear();
  mocks.restricted = true;
  await resume!();
  expect(mocks.invoke).not.toHaveBeenCalled();
  expect(mocks.load).not.toHaveBeenCalled();
});

it("ACK の成功まで文脈も送信も待ち、起点と経路を固定して保存する", async () => {
  const { resume, chat } = await setup();
  const ack = deferred<{ status: string }>();
  const base = notify;
  notify = (request) =>
    request.event === "resume_ack" ? ack.promise : base(request);
  const task = resume!();
  await vi.waitFor(() => expect(events()).toEqual(["resume_ack"]));
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
  ack.resolve({ status: "recorded" });
  await task;
  const input = mocks.prepare.mock.calls[0]?.[0];
  expect(input).toMatchObject({
    activeSceneId: "origin",
    effectiveSceneId: "origin",
    omitUnboundedConversationContext: true,
    commandInstruction: "元の指示",
    mentionedSceneIds: ["mention"],
    mentionedCodexIds: ["codex"],
  });
  expect(input.messages.map(({ id }: ChatMessage) => id)).toEqual([
    "earlier",
    user.id,
  ]);
  const [request] = notificationRequests();
  const ipc = mocks.invoke.mock.calls.find(
    ([cmd]) => cmd === "agent_run_resume",
  )?.[1];
  expect(ipc).toMatchObject({
    provider: "anthropic",
    model: "claude-test",
    operationId: request.operationId,
  });
  expect(mocks.send).toHaveBeenCalledOnce();
  expect(mocks.send.mock.calls[0]?.[0]).toEqual([
    { role: "system", content: "文脈" },
    { role: "user", content: "前の発言" },
    { role: "user", content: user.content },
  ]);
  expect(mocks.send.mock.calls[0]?.[2]).toMatchObject({
    operationId: request.operationId,
    chatMessageId: assistant.id,
  });
  expect(mocks.add.mock.calls).toEqual([
    [
      "session",
      "user",
      user.content,
      expect.objectContaining({ id: user.id, createdAt: user.createdAt }),
    ],
    [
      "session",
      "assistant",
      "続き",
      expect.objectContaining({ ...assistant, replaceReservedAssistant: true }),
    ],
  ]);
  expect(chat.getState().messages.map(({ id }) => id)).toEqual([
    "earlier",
    "summary",
    user.id,
    assistant.id,
    "later",
  ]);
  expect(events()).toEqual(["resume_ack", "finalizing", "finalized"]);
  const callOrder = mocks.invoke.mock.invocationCallOrder;
  const notificationOrder = (event: string) =>
    callOrder[
      mocks.invoke.mock.calls.findIndex(
        ([cmd, args]) => cmd === "agent_run_notify" && args.event === event,
      )
    ];
  expect(notificationOrder("finalizing")).toBeLessThan(
    mocks.add.mock.invocationCallOrder[0],
  );
  expect(notificationOrder("finalized")).toBeGreaterThan(
    mocks.add.mock.invocationCallOrder[1],
  );
});

it.each(["claim", "ACK"])(
  "%s 待ちの二重再開・破棄・通常送信を排他し、Stop で中断する",
  async (point) => {
    const { resume, discard, actions, prepareChatTurn } = await setup();
    const waiting = deferred<unknown>();
    if (point === "claim") claim = () => waiting.promise;
    else {
      const base = notify;
      notify = (request) =>
        request.event === "resume_ack" ? waiting.promise : base(request);
    }
    const task = resume!();
    const command = point === "claim" ? "agent_run_resume" : "agent_run_notify";
    await vi.waitFor(() =>
      expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === command)).toBe(
        true,
      ),
    );
    await Promise.all([resume!(), discard!(), actions.sendMessage("別の依頼")]);
    actions.stopGeneration();
    if (point === "claim") waiting.resolve(claimed);
    await task;
    if (point === "ACK") waiting.resolve({ status: "recorded" });
    expect(
      mocks.invoke.mock.calls.filter(([cmd]) => cmd === "agent_run_resume"),
    ).toHaveLength(1);
    expect(
      mocks.invoke.mock.calls.some(
        ([cmd]) => cmd === "agent_run_close_after_preserve",
      ),
    ).toBe(false);
    expect(prepareChatTurn).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(events()).toEqual(
      point === "claim" ? ["closed"] : ["resume_ack", "closed"],
    );
    expect(notificationRequests().at(-1)).toMatchObject({ word: "abandoned" });
  },
);

it.each(["失敗応答", "応答喪失"])(
  "ACK の%sでは同じ operation を中断する",
  async (result) => {
    const { resume } = await setup();
    const base = notify;
    notify = (request) =>
      request.event !== "resume_ack"
        ? base(request)
        : result === "失敗応答"
          ? { status: "unrecorded" }
          : Promise.reject(new Error("応答喪失"));
    await resume!();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(events()).toEqual(["resume_ack", "closed"]);
    expect(notificationRequests()[1]).toMatchObject({
      operationId: notificationRequests()[0]?.operationId,
      word: "abandoned",
    });
  },
);

it.each(["応答喪失", "期限切れ"])(
  "claim が%sなら送信せず、main の期限後に状態を読み直す",
  async (outcome) => {
    const { resume, interruptedStatus } = await setup();
    mocks.invoke.mockClear();
    vi.useFakeTimers();
    claim = () => {
      interrupted = false;
      setTimeout(() => {
        interrupted = true;
      }, 15_000);
      if (outcome === "期限切れ") return { status: "unavailable" };
      throw new Error("応答喪失");
    };
    notify = () => ({ status: "unrecorded" });
    const task = resume!();
    await vi.waitFor(() =>
      expect(
        mocks.invoke.mock.calls.some(
          ([cmd]) => cmd === "agent_run_interrupted_status",
        ),
      ).toBe(true),
    );
    await vi.advanceTimersByTimeAsync(16_000);
    await task;
    expect(mocks.send).not.toHaveBeenCalled();
    expect(events()).toEqual(
      outcome === "応答喪失" ? ["closed", "closed"] : [],
    );
    expect(interruptedStatus!()).toEqual(status);
  },
);

it.each(["再送で確定", "再送も未確定"])(
  "ACK の応答喪失後、closed が unrecorded なら一度再送する（%s）",
  async (outcome) => {
    const { resume, interruptedStatus } = await setup();
    mocks.invoke.mockClear();
    vi.useFakeTimers();
    notify = (request) => {
      if (request.event === "resume_ack") throw new Error("ACK の応答喪失");
      if (events().filter((event) => event === "closed").length === 2) {
        if (outcome === "再送で確定") {
          interrupted = true;
          return { status: "recorded" };
        }
        setTimeout(() => {
          interrupted = true;
        }, 15_000);
      }
      return { status: "unrecorded" };
    };
    const task = resume!();
    await vi.waitFor(() =>
      expect(
        mocks.invoke.mock.calls.some(
          ([cmd]) => cmd === "agent_run_interrupted_status",
        ),
      ).toBe(true),
    );
    await vi.advanceTimersByTimeAsync(15_001);
    await task;
    expect(mocks.send).not.toHaveBeenCalled();
    expect(events()).toEqual(["resume_ack", "closed", "closed"]);
    expect(notificationRequests()[2]).toEqual(notificationRequests()[1]);
    expect(interruptedStatus!()).toEqual(status);
    expect(
      mocks.invoke.mock.calls.filter(
        ([cmd]) => cmd === "agent_run_interrupted_status",
      ),
    ).toHaveLength(outcome === "再送で確定" ? 1 : 2);
  },
);

it.each(["切替", "権限喪失", "作者 Stop"])(
  "送信中の%sは終了語と保存を分ける",
  async (event) => {
    const { actions, resume, chat, setCurrentWorkspaceIdentity } =
      await setup();
    const provider = deferred<typeof reply>();
    mocks.send.mockReturnValue(provider.promise);
    const task = resume!();
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    if (event === "切替") {
      actions.stopGeneration("workspace_switch");
      setCurrentWorkspaceIdentity!({ path: "/next", openRevision: 2 });
      chat.setState({ activeSessionId: "next", messages: [] });
    } else if (event === "権限喪失") mocks.restricted = true;
    else actions.stopGeneration();
    provider.resolve(reply);
    await task;
    if (event === "作者 Stop") {
      expect(events()).toEqual(["resume_ack", "finalizing", "finalized"]);
      expect(notificationRequests()[1]).toMatchObject({ word: "author_stop" });
      expect(mocks.add).toHaveBeenCalledWith(
        "session",
        "user",
        user.content,
        expect.objectContaining({ id: user.id }),
      );
    } else {
      expect(events()).toEqual(["resume_ack", "closed"]);
      expect(notificationRequests()[1]).toMatchObject({
        word: event === "切替" ? "workspace_switch" : "abandoned",
      });
      expect(mocks.add).not.toHaveBeenCalled();
      if (event === "切替") expect(chat.getState().messages).toEqual([]);
    }
  },
);

it.each(["確定済み", "時刻不一致"])(
  "予約行の代わりに%sの行があれば送信も上書きもしない",
  async (conflict) => {
    const { resume } = await setup();
    const reserved = db.find(({ id }) => id === assistant.id)!;
    if (conflict === "確定済み") reserved.content = "確定済み";
    else reserved.createdAt = time("05");
    await resume!();
    expect(events()).toEqual(["resume_ack", "closed"]);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.add).not.toHaveBeenCalled();
  },
);

it("一部の保存に成功した後は、同じ ID と時刻で未保存の段だけを再試行する", async () => {
  const { resume, runtime } = await setup();
  const add = mocks.add.getMockImplementation()!;
  mocks.add
    .mockImplementationOnce(add)
    .mockRejectedValueOnce(new Error("保存失敗"));
  await resume!().catch(() => {});
  expect(events()).toEqual(["resume_ack", "finalizing"]);
  expect(runtime.hasPendingCompletedTurnPersistence()).toBe(true);
  await runtime.retryPendingCompletedTurns();
  expect(mocks.add.mock.calls.map(([, role]) => role)).toEqual([
    "user",
    "assistant",
    "assistant",
  ]);
  expect(mocks.add.mock.calls[1]).toEqual(mocks.add.mock.calls[2]);
  expect(events()).toEqual(["resume_ack", "finalizing", "finalized"]);
});

it("provider 失敗では checkpoint の元の依頼文を破棄しない", async () => {
  const { resume, interruptedStatus } = await setup();
  mocks.send.mockRejectedValue(new Error("送信失敗"));
  await resume!();
  expect(events()).toEqual(["resume_ack", "closed"]);
  expect(notificationRequests()[1]).toMatchObject({ word: "provider_error" });
  expect(interruptedStatus!()).toEqual(status);
  const { invokeAgentRunInterruptedContent } =
    await import("@/lib/agentRunResumeApi");
  await expect(
    invokeAgentRunInterruptedContent({
      projectId: "project",
      expectedWorkspacePath: "/workspace",
      chatSessionId: "session",
      runId: status.runId,
      expectedVersion: status.version,
    }),
  ).resolves.toMatchObject({ status: "found", userMessage: user });
  expect(mocks.add).not.toHaveBeenCalled();
});

it("出典付き tool の後で送信が失敗しても、表示した途中返答を予約行に残す", async () => {
  const { resume, chat, interruptedStatus } = await setup();
  db = db.filter(({ id }) => id !== assistant.id);
  mocks.send
    .mockResolvedValueOnce({
      blocks: [
        { type: "text", content: "途中の返答" },
        { type: "tool_use", id: "tool-1", name: "create_snippet", input: {} },
      ],
      stopReason: "tool_use",
      agentAuthorityCapabilities: {
        "tool-1": {
          capability: "token",
          executionId: "execution",
          chatMessageId: assistant.id,
          mainOwnedProvenanceId: "audit",
          toolCallId: "tool-1",
        },
      },
    })
    .mockRejectedValueOnce(new Error("送信失敗"));
  await resume!();
  expect(mocks.tool).toHaveBeenCalledOnce();
  expect(mocks.add.mock.calls.map(([, role, text]) => [role, text])).toEqual([
    ["assistant", ""],
    ["assistant", "途中の返答"],
  ]);
  const saved = db.find(({ id }) => id === assistant.id);
  expect(saved).toMatchObject({ ...assistant, content: "途中の返答" });
  expect(JSON.parse(saved!.metadata!)).toMatchObject({
    runtime_error: "送信失敗",
  });
  expect(
    chat.getState().messages.find(({ id }) => id === assistant.id),
  ).toEqual(saved);
  expect(notificationRequests().at(-1)).toMatchObject({
    word: "provider_error",
  });
  expect(interruptedStatus!()).toEqual(status);
});

it.each([true, false])(
  "再開した依頼文は保存済みの場合だけタイムラプス予約を省く（保存済み: %s）",
  async (stored) => {
    const { resume } = await setup();
    if (stored) db.push(row(user.id, "user", user.createdAt, user.content));
    await resume!();
    expect(mocks.reserveTimelapse).toHaveBeenCalledExactlyOnceWith([
      ...(stored ? [] : [expect.objectContaining({ messageId: user.id })]),
      expect.objectContaining({ messageId: assistant.id }),
    ]);
  },
);

it("出典付き tool が続けて呼ばれても元の assistant の予約は一回だけ行う", async () => {
  const { resume } = await setup();
  const tools = ["tool-1", "tool-2"].map((id) => ({
    type: "tool_use",
    id,
    name: "create_snippet",
    input: {},
  }));
  mocks.send.mockResolvedValueOnce({
    blocks: [{ type: "text", content: "処理中" }, ...tools],
    stopReason: "tool_use",
    agentAuthorityCapabilities: Object.fromEntries(
      tools.map(({ id }) => [
        id,
        {
          capability: "token",
          executionId: "execution",
          chatMessageId: assistant.id,
          mainOwnedProvenanceId: "audit",
          toolCallId: id,
        },
      ]),
    ),
  });
  await resume!();
  expect(mocks.tool.mock.calls.map(([, id]) => id)).toEqual([
    "tool-1",
    "tool-2",
  ]);
  expect(mocks.add.mock.calls.map(([, role, text]) => [role, text])).toEqual([
    ["assistant", ""],
    ["user", user.content],
    ["assistant", "処理中\n\n続き"],
  ]);
  expect(mocks.add.mock.calls[0][3]).toMatchObject({
    ...assistant,
    replaceReservedAssistant: true,
    requireReservedAssistantCreatedAt: true,
  });
  expect(mocks.add.mock.invocationCallOrder[0]).toBeLessThan(
    mocks.tool.mock.invocationCallOrder[0],
  );
});

it("passes the resumed loop's result cap and original scene to the chronicle tool", async () => {
  const { resume } = await setup();
  const { runAgentLoop } = await import("@/features/chat/agent/agentLoop");
  const params = { codexId: "character" };
  mocks.send.mockResolvedValueOnce({
    blocks: [
      {
        type: "tool_use",
        name: "get_character_timeline",
        id: "timeline",
        input: params,
      },
    ],
    stopReason: "tool_use",
  });
  await resume!();
  const [loop] = vi.mocked(runAgentLoop).mock.calls[0]!;
  expect(mocks.tool).toHaveBeenCalledExactlyOnceWith(
    "get_character_timeline",
    "timeline",
    params,
    undefined,
    expect.objectContaining({
      currentSceneId: claimed.bundle.turn.activeSceneId,
      resultTokenCap: Math.max(1, Math.floor(loop.tokenBudget * 0.25)),
    }),
  );
});

it("場面の文脈準備は再開時だけ要約と別会話の検索を除く", async () => {
  const { resume } = await setup();
  await resume!();
  const input = mocks.prepare.mock.calls[0][0];
  const sceneSource =
    await import("@/features/chat/context/sources/sceneContextSource");
  const { chatContextPreparationComposition } =
    await import("@/application/composition/chatContextPreparationComposition");
  const read = vi.fn();
  const collect = vi
    .spyOn(sceneSource, "collectSceneContext")
    .mockImplementation(async (request, deps) => {
      read(
        await deps.listSummaries(request.sessionId!),
        await deps.fetchChatRecall({
          projectId: request.projectId,
          query: "依頼文",
          excludeSessionIds: [request.sessionId!],
          hybrid: false,
        }),
      );
      throw new Error("読み取りを観測して終了");
    });
  try {
    await expect(
      chatContextPreparationComposition.prepare({
        ...input,
        omitUnboundedConversationContext: false,
      }),
    ).rejects.toThrow();
    await expect(
      chatContextPreparationComposition.prepare(input),
    ).rejects.toThrow();
    expect(read.mock.calls).toEqual([
      [
        [{ summary: "後の発言を含む要約" }],
        [{ text: "起点より後の会話検索結果" }],
      ],
      [[], []],
    ]);
    expect(mocks.summaries).toHaveBeenCalledExactlyOnceWith("session");
  } finally {
    collect.mockRestore();
  }
});

it("遅延読込中に二度押ししても一つだけを待ち、Stop 後は claim しない", async () => {
  const { resume, discard, actions, prepareChatTurn } = await setup();
  mocks.invoke.mockClear();
  const loading = deferred<void>();
  mocks.beforeLoad.mockReturnValue(loading.promise);
  const task = resume!();
  await vi.waitFor(() => expect(mocks.beforeLoad).toHaveBeenCalledOnce());
  await Promise.all([resume!(), discard!(), actions.sendMessage("別の依頼")]);
  expect(prepareChatTurn).not.toHaveBeenCalled();
  expect(mocks.invoke).not.toHaveBeenCalled();
  actions.stopGeneration();
  loading.resolve();
  await task;
  expect(mocks.invoke).not.toHaveBeenCalled();
});

it("作者 Stop は受け取った途中の応答を元の assistant 行に残す", async () => {
  const { resume, actions } = await setup();
  const provider = deferred<typeof reply>();
  mocks.send
    .mockResolvedValueOnce({
      blocks: [
        { type: "text", content: "途中の応答" },
        { type: "tool_use", id: "tool", name: "unknown_tool", input: {} },
      ],
      stopReason: "tool_use",
    })
    .mockReturnValueOnce(provider.promise);
  const task = resume!();
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));
  actions.stopGeneration();
  provider.resolve(reply);
  await task;
  expect(notificationRequests().at(-2)).toMatchObject({
    event: "finalizing",
    word: "author_stop",
  });
  expect(db.find(({ id }) => id === assistant.id)).toMatchObject({
    ...assistant,
    content: "途中の応答",
    metadata: expect.stringContaining('"stopped":true'),
  });
});
