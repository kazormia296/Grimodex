// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi, beforeAll } from "vitest";
import type {
  AgentRunInterruptedStatus,
  AgentRunResumeBatch,
  AgentRunResumeResponses,
} from "@/../electron/shared/agentRunResumeWire";
import type { ChatMessage } from "@/features/chat/chatTypes";
import type { AgentRunCheckpointRequest } from "@/../electron/shared/agentRunCheckpointWire";
import type { AgentRunNotifyRequest } from "@/../electron/shared/agentRunLifecycleWire";
import { AGENT_APPROVAL_BEGIN_COMMAND } from "@/../electron/shared/agentApprovalChannel";
import { MAX_UI_OPERATIONS_PER_TURN } from "@/features/chat/agent/uiOperationTools";
import { visibleChatRows } from "@/features/chat/chatMessageRows";
import {
  agentResumeBatch,
  savedResumeToolCalls,
  seedResumeToolCalls,
} from "./__fixtures__/agentResumeBatch";

const mocks = vi.hoisted(() => ({
  enabled: true,
  mastraOpen: false,
  figures: false,
  pages: false,
  restricted: false,
  englishUnloaded: false,
  approvalEnabled: false,
  irEnabled: false,
  load: vi.fn(),
  invoke: vi.fn(),
  send: vi.fn(),
  visible: vi.fn(),
  session: vi.fn(),
  latest: vi.fn(),
  readIds: vi.fn(),
  toast: vi.fn(),
  cut: vi.fn(),
  list: vi.fn(),
  add: vi.fn(),
  mark: vi.fn(),
  usage: vi.fn(),
  prepare: vi.fn(),
  tool: vi.fn(),
  summaries: vi.fn(),
  recall: vi.fn(),
  beforeLoad: vi.fn(),
  reserveTimelapse: vi.fn(() => ({ commit: vi.fn(), discard: vi.fn() })),
}));
vi.mock("@/../electron/shared/chatPageAvailability", () => ({
  get CHAT_PAGES_OPEN() {
    return mocks.pages;
  },
}));
vi.mock("@/../electron/shared/chatFigureAvailability", () => ({
  get CHAT_FIGURES_OPEN() {
    return mocks.figures;
  },
}));
vi.mock("sonner", () => ({ toast: { error: mocks.toast } }));
vi.mock("@/features/codex/context/codexHiddenFromAi", async (original) => ({
  ...(await original<
    typeof import("@/features/codex/context/codexHiddenFromAi")
  >()),
  visibleCodexForAi: mocks.visible,
  listResumeLatestHiddenIds: mocks.latest,
}));
vi.mock("@/features/timelapse/captureChat", async (original) => ({
  ...(await original<typeof import("@/features/timelapse/captureChat")>()),
  reserveChatMessageAdds: mocks.reserveTimelapse,
}));
vi.mock("./mastraAgentTurnProductGate", () => ({
  get MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN() {
    return mocks.mastraOpen;
  },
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
// 英語の指示文の読込は、試験の準備で済んでいる。未読込の状態だけを、この試験の中で作る。
vi.mock("@/prompts/index", async (original) => {
  const actual = await original<typeof import("@/prompts/index")>();
  return {
    ...actual,
    englishPromptsPending: (lang: string) =>
      mocks.englishUnloaded
        ? lang === "en"
        : actual.englishPromptsPending(lang),
  };
});
vi.mock("@/features/chat/chatApi", async (original) => ({
  ...(await original<typeof import("@/features/chat/chatApi")>()),
  listMessages: mocks.list,
  addMessage: mocks.add,
  sendAgentMessage: mocks.send,
  saveMessagePrompt: async () => {},
  getSessionForProject: mocks.session,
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
  recordAiUsage: mocks.usage,
}));
vi.mock("@/features/chat/agent/chatAgentIrAvailability", () => ({
  get CHAT_AGENT_IR_ENABLED() {
    return mocks.irEnabled;
  },
}));
vi.mock("@/features/chat/agent/toolExecutors", async (original) => ({
  ...(await original<typeof import("@/features/chat/agent/toolExecutors")>()),
  executeTool: mocks.tool,
}));
vi.mock("@/features/chat/agent/agentLoop", { spy: true });
vi.mock("./agentRunTurnWiring", { spy: true });
vi.mock("./agentApprovalAvailability", () => ({
  get AGENT_APPROVAL_ENABLED() {
    return mocks.approvalEnabled;
  },
}));

// 試験ごとに module を読み直すので、混んだ機械では状態が出るまで数秒かかる。
// setup と回答待ちの vi.waitFor と、それを含む試験の上限を延ばす。
const STATE_WAIT = { timeout: 10_000 };
vi.setConfig({ testTimeout: 60_000 });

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
const preparedContext = {
  injectionExposure: { items: [], unrecorded: false },
  prompt: "文脈",
  contextPlan: { digest: "digest" },
  totalTokens: 20,
  layers: [],
  fullyInjectedIds: [],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

let db: ChatMessage[];
let claim: () => unknown;
let notify: (request: AgentRunNotifyRequest) => unknown;
let interrupted: boolean;
let checkpoint: typeof claimed.bundle | undefined;
let interruptedStatus: AgentRunInterruptedStatus;

const notificationRequests = () =>
  mocks.invoke.mock.calls
    .filter(([command]) => command === "agent_run_notify")
    .map(([, request]) => request as AgentRunNotifyRequest);
const events = () => notificationRequests().map(({ event }) => event);
const checkpointRequests = () =>
  mocks.invoke.mock.calls
    .filter(([command]) => command === "agent_run_checkpoint")
    .map(([, request]) => request as AgentRunCheckpointRequest);

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.enabled = true;
  mocks.mastraOpen = false;
  mocks.restricted = false;
  mocks.approvalEnabled = false;
  mocks.irEnabled = false;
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
  interruptedStatus = status;
  checkpoint = claimed.bundle;
  notify = (request) => {
    if (request.event === "closed") interrupted = true;
    if (request.event === "finalized") checkpoint = undefined;
    return { status: "recorded" };
  };
  mocks.cut.mockReset().mockResolvedValue({ status: "recorded" });
  mocks.visible.mockReset().mockImplementation(async (ids) => visible(ids));
  mocks.session
    .mockReset()
    .mockResolvedValue({ id: "session", projectId: "project" });
  mocks.latest.mockReset().mockResolvedValue(new Set());
  mocks.readIds.mockReset().mockImplementation(() => []);
  mocks.invoke.mockImplementation(async (command, request) => {
    if (command === "db_execute")
      return { rows: mocks.readIds(request.sql).map((id: string) => ({ id })) };
    if (command === "agent_run_interrupted_status")
      return interrupted ? interruptedStatus : { status: "none" };
    if (command === "agent_run_resume") return claim();
    if (command === AGENT_APPROVAL_BEGIN_COMMAND) return { kind: "rejected" };
    if (command === "agent_run_notify") return notify(request);
    if (command === "agent_run_checkpoint") return mocks.cut(request.cut);
    if (command === "chat_message_metadata_record")
      return mocks.mark(request.payload);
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
        (!options.replaceReservedAssistant ||
          ((existing.content || existing.metadata) &&
            !options.replacePartialAssistant))
      )
        throw new Error("確定済みの競合");
      Object.assign(existing, saved);
    } else {
      db.push(saved);
    }
    return saved;
  });
  mocks.mark.mockReset().mockImplementation(async ({ messageId, kind }) => {
    const existing = db.find((message) => message.id === messageId);
    const metadata = JSON.parse(existing?.metadata ?? "{}");
    if (!existing) throw new Error("missing assistant row");
    if (kind === "beginResume" && metadata.stop_reason === "approval_timeout") {
      delete metadata.stop_reason;
      metadata.resuming = true;
    } else if (kind === "clearResuming" && metadata.resuming) {
      delete metadata.resuming;
    } else {
      throw new Error("resume marker no longer applies");
    }
    existing.metadata = JSON.stringify(metadata);
    return { updated: 1 };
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
  mocks.prepare.mockResolvedValue(preparedContext);
  vi.stubGlobal("grimodex", {
    shell: "electron",
    listen: () => () => undefined,
    invoke: async (command: string, args: unknown) => ({
      ok: true,
      value: await mocks.invoke(command, args),
    }),
  });
});

afterEach(() => {
  mocks.figures = false;
  mocks.pages = false;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function setup() {
  const { createStore } = await import("zustand/vanilla");
  const { createConfiguredChatTurnStoreActions } =
    await import("./chatTurnStoreComposition");
  const { createChatTurnRuntime } = await import("./chatTurnRuntime");
  const { createChatUserQuestionRuntime, createChatUserQuestionStoreActions } =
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
  const question = createChatUserQuestionRuntime();
  const chat = createStore<import("./chatStoreTypes").ChatState>(
    () =>
      ({
        activeSessionId: "session",
        pendingUserQuestionBySession: new Map(),
        activeProjectId: "project",
        activeSceneId: "scene",
        chatScope: "scene",
        messages: originalRows(),
        sessions: [],
        inputPinnedEntryIds: [],
        excludedAutoEntryIds: [],
        includeBodies: false,
        sessionStableCodexIds: [],
        sessionStableContextInitialized: false,
        includeMapBoard: false,
        mapBoardId: null,
      }) as unknown as import("./chatStoreTypes").ChatState,
  );
  chat.setState(
    createChatUserQuestionStoreActions({
      get: chat.getState,
      runtime: question,
      abortTurn: (sessionId) => {
        const turn = runtime.coordinator.current(sessionId);
        if (turn) runtime.coordinator.abort(turn);
      },
    }),
  );
  const prepareChatTurn = vi.fn(() => null);
  const actions = createConfiguredChatTurnStoreActions({
    get: chat.getState,
    set: chat.setState,
    subscribe: chat.subscribe,
    turnRuntime: runtime,
    userQuestionRuntime: question,
    prepareChatTurn,
  });
  if (!mocks.enabled)
    return { actions, chat, runtime, prepareChatTurn, question };
  const { useCodexStore } = await import("@/features/codex/codexStore");
  useCodexStore.setState({
    completionTargets: [target, { ...target, id: "other" }],
  });
  const { useAgentRunInterruptionStore } =
    await import("./agentRunInterruptionStore");
  await vi.waitFor(() => {
    const store = useAgentRunInterruptionStore.getState();
    expect(
      store.selection && store.byConversation.get(store.selection.key),
    ).toEqual(interruptedStatus);
  }, STATE_WAIT);
  const store = useAgentRunInterruptionStore.getState();
  const selection = store.selection!;
  return {
    actions,
    chat,
    runtime,
    prepareChatTurn,
    question,
    resume: () =>
      useAgentRunInterruptionStore
        .getState()
        .resume(selection, interruptedStatus),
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

async function setupMastra(open = true, names = ["get_scene", "run_research"]) {
  mocks.mastraOpen = open;
  const store = await setup();
  store.chat.setState({
    sessionAgentToolsSnapshot: names.map((name) => ({
      name,
      description: name,
      inputSchema: { type: "object", properties: {}, required: [] },
    })),
  });
  const admission = vi.spyOn(store.runtime, "tryMastraTurn");
  const api = await import("@/lib/mastraAgentTurn");
  const start = vi
    .spyOn(api, "startMastraAgentTurn")
    .mockImplementation(async ({ turnId }, allow) => {
      if (!allow?.()) return { kind: "cancelled-before-dispatch" };
      return {
        kind: "completed",
        turnId,
        executionId: "execution",
        response: reply,
        loopResult: null,
      };
    });
  return { ...store, admission, start };
}

it.each([true, false])(
  "Mastra の門が開いている時だけ応答前の回を渡す（開: %s）",
  async (open) => {
    const { resume, runtime, start, admission } = await setupMastra(open);
    const { runAgentLoop } = await import("@/features/chat/agent/agentLoop");
    await resume!();
    const messages = [
      { role: "system", content: "文脈" },
      { role: "user", content: "前の発言" },
      { role: "user", content: user.content },
    ];
    const { operationId } = notificationRequests()[0]!;
    if (open) {
      expect(admission).toHaveBeenCalledOnce();
      expect(start).toHaveBeenCalledOnce();
      expect(runAgentLoop).not.toHaveBeenCalled();
      expect(mocks.send).not.toHaveBeenCalled();
      const { getAgentControlPrompts } = await import("@/prompts");
      const control = getAgentControlPrompts("ja");
      const { getToolTokenBudgetForContext, getAgentToolCallBudgetForContext } =
        await import("@/features/chat/agent/modelLimits");
      const route = admission.mock.calls[0]![0].route!;
      expect(start.mock.calls[0]![0]).toMatchObject({
        turnId: operationId,
        chatSessionId: "session",
        projectId: "project",
        currentSceneId: "origin",
        userMessageId: user.id,
        chatMessageId: assistant.id,
        messages,
        tools: ["get_scene", "run_research"],
        route: { provider: "anthropic", model: "claude-test", webSearch: null },
        loop: {
          tokenBudget: getToolTokenBudgetForContext(
            route.contextWindow,
            route.outputBudget.responseReservationTokens,
          ),
          maxToolCalls: getAgentToolCallBudgetForContext(route.contextWindow),
          fallbackSystem: "文脈",
          controlMessages: {
            callLimitMessage: control.callLimitMessage,
            tokenBudgetMessage: control.tokenBudgetMessage,
            userQuestionLimitMessage: control.userQuestionLimitMessage,
          },
          research: {
            instructions: control.researchSubagentSystem,
            limitMessage: control.researchLimitMessage,
          },
        },
      });
    } else {
      expect(start).not.toHaveBeenCalled();
      expect(runAgentLoop).toHaveBeenCalledOnce();
      expect(mocks.send.mock.calls[0]?.[0]).toEqual(messages);
      expect(mocks.send.mock.calls[0]?.[2]).toMatchObject({
        operationId,
        chatMessageId: assistant.id,
      });
    }
    expect(runtime.hasActiveMastraTurn("session")).toBe(false);
    expect(storedReply().content).toBe("続き");
    expect(events()).toEqual(["resume_ack", "finalizing", "finalized"]);
  },
);

it("Mastra の対象外の道具は削らず、旧 loop に渡す", async () => {
  const { resume, start, admission } = await setupMastra(true, [
    "get_scene",
    "unsupported",
  ]);
  await resume!();
  expect(admission).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
  expect(mocks.send).toHaveBeenCalledOnce();
  expect(mocks.send.mock.calls[0]?.[1]).toMatchObject([
    { name: "get_scene" },
    { name: "unsupported" },
  ]);
});

it.each(["batch", "awaiting_response"] as const)(
  "Mastra の門が開いていても道具の続きは旧 loop で再開する（%s）",
  async (phase) => {
    if (phase === "batch")
      pending({ id: "read", name: "get_scene", input: { id: "origin" } });
    else claimBatch(agentResumeBatch({ phase }));
    const { resume, start, admission } = await setupMastra();
    await resume!();
    expect(admission).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.prepare).toHaveBeenCalledTimes(phase === "batch" ? 2 : 1);
  },
);

it.each(["停止", "会話切替", "公開設定の変更"])(
  "Mastra の再開準備中の%sではどちらにも送らず解放する",
  async (event) => {
    const { resume, chat, actions, start, runtime } = await setupMastra();
    const writes = await import("@/features/tree/pendingSceneWrites");
    const flush = vi
      .spyOn(writes, "awaitPendingSceneContentWrite")
      .mockImplementationOnce(async () => {
        if (event === "停止") actions.stopGeneration();
        else if (event === "会話切替")
          chat.setState({ activeSessionId: "other", messages: [] });
        else await changeMode();
      });
    await resume!();
    expect(flush).toHaveBeenCalledWith("origin");
    expect(start).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(runtime.hasActiveMastraTurn("session")).toBe(false);
    if (event === "公開設定の変更") await expectStopped();
  },
);

it.each(["未受理", "送信失敗", "会話切替", "回の解放", "公開設定の変更"])(
  "Mastra の再開から旧 loop へ切り替えるのは未受理の時だけ（%s）",
  async (event) => {
    const { resume, start, runtime, chat } = await setupMastra();
    let allowed: boolean | undefined;
    start.mockImplementationOnce(async (_, allow) => {
      if (event === "会話切替")
        chat.setState({ activeSessionId: "other", messages: [] });
      if (event === "回の解放")
        runtime.coordinator.release(runtime.coordinator.current("session")!);
      if (event === "公開設定の変更") await changeMode();
      allowed = allow?.();
      if (!allowed) return { kind: "cancelled-before-dispatch" };
      if (event === "送信失敗") throw new Error("failed");
      return { kind: "refused", reason: "unsupported" };
    });
    await resume!();
    expect(allowed).toBe(event === "未受理" || event === "送信失敗");
    expect(mocks.send).toHaveBeenCalledTimes(event === "未受理" ? 1 : 0);
    expect(runtime.hasActiveMastraTurn("session")).toBe(false);
  },
);

it.each(["例外", "遅れて完了"])(
  "Mastra の再開が受理された時点で移動を許し、作者停止までに表示した本文を保存する（%s）",
  async (outcome) => {
    const { resume, start, actions } = await setupMastra();
    const api = await import("@/lib/mastraAgentTurn");
    const { isChatSceneTransitionBlocked } =
      await import("@/lib/chatNavigationGuard");
    const progress = vi.spyOn(api, "listenMastraAgentTurnProgress");
    const cancel = vi
      .spyOn(api, "cancelMastraAgentTurn")
      .mockResolvedValue({ kind: "ok", found: true });
    const blocked: boolean[] = [];
    start.mockImplementationOnce(async ({ turnId }, allow) => {
      if (!allow?.()) return { kind: "cancelled-before-dispatch" };
      const publish = progress.mock.calls[0]![1];
      blocked.push(isChatSceneTransitionBlocked());
      publish({
        turnId,
        sequence: 1,
        event: {
          kind: "send-accepted",
          sendIndex: 1,
          cacheDowngradeReason: null,
          usage: {
            contextTokens: 20,
            toolTokens: 0,
            envelopeTokens: 0,
            safetyMarginTokens: 0,
            inputTokens: 20,
            outputReservedTokens: 10,
            reservedTotalTokens: 30,
            contextWindow: 100,
            remainingTokens: 70,
            overflowTokens: 0,
          },
        },
      });
      blocked.push(isChatSceneTransitionBlocked());
      publish({
        turnId,
        sequence: 2,
        event: { kind: "response-text", text: "途中" },
      });
      actions.stopGeneration("author_stop", "author_button");
      if (outcome === "例外") throw new Error("stopped");
      return {
        kind: "completed",
        turnId,
        executionId: "execution",
        response: reply,
        loopResult: null,
      };
    });
    await resume!();
    expect(blocked).toEqual([true, false]);
    expect(cancel).toHaveBeenCalledOnce();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(storedReply().content).toBe("途中");
    expect(JSON.parse(storedReply().metadata!)).toMatchObject({
      stopped: true,
    });
  },
);

it("Ollama で再開するときは送信より前のループに図を渡さない", async () => {
  const { resume, chat } = await setup();
  const { DEFAULT_AI_SETTINGS, useAiSettingsStore } =
    await import("@/features/chat/store");
  const { runAgentLoop } = await import("@/features/chat/agent/agentLoop");
  useAiSettingsStore.setState({
    settings: { ...DEFAULT_AI_SETTINGS, provider: "ollama", model: "llama3.1" },
  });
  const snapshot = ["get_scene", "show_figure"].map((name) => ({
    name,
    description: name,
    inputSchema: { type: "object" as const, properties: {}, required: [] },
  }));
  chat.setState({ sessionAgentToolsSnapshot: snapshot });
  await resume!();
  expect(vi.mocked(runAgentLoop).mock.calls[0]?.[0].tools).toEqual([
    snapshot[0],
  ]);
  expect(snapshot).toHaveLength(2);
});

it("ライセンス制限中は IPC を一度も呼ばない", async () => {
  const { resume } = await setup();
  mocks.invoke.mockClear();
  mocks.restricted = true;
  await resume!();
  expect(mocks.invoke).not.toHaveBeenCalled();
  expect(mocks.load).not.toHaveBeenCalled();
});

it("英語の指示文が未読込なら、claim の前に止め、書込みの IPC も読込も起こさない", async () => {
  const { resume } = await setup();
  // setup の後に取る（beforeEach の resetModules の後の実体を、再開の処理と共有する）。
  const { useSettingsStore } =
    await import("@/features/settings/settingsStore");
  mocks.invoke.mockClear();
  mocks.englishUnloaded = true;
  useSettingsStore.setState({ projectLanguage: "en" });
  try {
    await resume!();
  } finally {
    mocks.englishUnloaded = false;
    useSettingsStore.setState({ projectLanguage: "ja" });
  }
  // 呼び出し側の状態確認（読み取り）と、再開の処理の遅延読込は守りより前にある。
  // それ以外の IPC（通知・checkpoint など、run を取った後の書込み）は一つも出ない。
  expect(
    mocks.invoke.mock.calls.filter(
      ([command]) => command !== "agent_run_interrupted_status",
    ),
  ).toEqual([]);
});

it("ACK の成功まで文脈も送信も待ち、選択中の関係の道を添えず、起点と経路を固定して保存する", async () => {
  const { resume, chat } = await setup();
  const treeIds = ["mention", "note"];
  claim = () => ({
    ...claimed,
    bundle: {
      ...claimed.bundle,
      userMessage: { ...user, mentionedSceneIds: treeIds },
      turn: { ...claimed.bundle.turn, mentionedSceneIds: treeIds },
    },
  });
  const { chatContextPreparationComposition } =
    await import("@/application/composition/chatContextPreparationComposition");
  const planner = await import("@/features/chat/context/prepareTurn");
  const plan = vi.spyOn(planner, "prepareTurn").mockResolvedValueOnce({
    ...preparedContext,
    detectedEntries: [],
    alwaysEntries: [],
    stableCodexIds: [],
    recalledMessages: [],
    chapterOutlines: [],
  } as never);
  mocks.prepare.mockImplementationOnce(
    chatContextPreparationComposition.prepare,
  );
  const { useRelationPathAttachmentStore } =
    await import("@/features/chat/relationPath/relationPathAttachmentStore");
  useRelationPathAttachmentStore.getState().offer({
    id: "chosen",
    entryIds: ["entry-a", "entry-b"],
    shownText: "甲と乙は友人。",
    shownDecisions: [],
    target: {
      workspacePath: "/workspace",
      workspaceOpenRevision: 1,
      projectId: "project",
      chatScope: "scene",
      activeSceneId: "scene",
      scopeAnchorId: null,
      sessionId: "session",
    },
  });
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
  expect(plan).toHaveBeenCalledOnce();
  plan.mockRestore();
  const input = mocks.prepare.mock.calls[0]?.[0];
  expect(input).not.toHaveProperty("relationPath");
  expect(JSON.stringify(input)).not.toMatch(/甲と乙|entry-a|entry-b/);
  expect(input).toMatchObject({
    activeSceneId: "origin",
    effectiveSceneId: "origin",
    omitUnboundedConversationContext: true,
    commandInstruction: "元の指示",
    mentionedSceneIds: treeIds,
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
  expect(ipc).not.toHaveProperty("fixedTexts");
  expect(mocks.send).toHaveBeenCalledOnce();
  expect(useRelationPathAttachmentStore.getState().attachment?.id).toBe(
    "chosen",
  );
  expect(JSON.stringify(mocks.send.mock.calls[0])).not.toMatch(
    /甲と乙|entry-[ab]|relationPath/,
  );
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
      expect.objectContaining({
        id: user.id,
        createdAt: user.createdAt,
        metadata: JSON.stringify({ mentioned_scene_ids: treeIds }),
      }),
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

it("再開の受領時は枠を解放せず、別会話の送信も終端まで受け付けない", async () => {
  const { resume, runtime, chat, actions, prepareChatTurn } = await setup();
  const ack = deferred<{ status: string }>();
  const base = notify;
  notify = (request) =>
    request.event === "resume_ack" ? ack.promise : base(request);
  const release = vi.spyOn(runtime.coordinator, "release");
  const send = deferred<typeof reply>();
  mocks.send.mockReturnValueOnce(send.promise);
  const task = resume!();
  await vi.waitFor(() => expect(events()).toEqual(["resume_ack"]));
  chat.setState({ activeSessionId: "other", isStreaming: false, messages: [] });
  ack.resolve({ status: "recorded" });
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
  try {
    expect(release).not.toHaveBeenCalled();
    expect(runtime.coordinator.current("session")?.assistantMessageId).toBe(
      assistant.id,
    );
    interrupted = false;
    await actions.sendMessage("別の会話の依頼");
    expect(prepareChatTurn).not.toHaveBeenCalled();
  } finally {
    send.resolve(reply);
    await task;
  }
  expect(release).toHaveBeenCalledOnce();
  expect(events()).toEqual(["resume_ack", "finalizing", "finalized"]);
  expect(chat.getState().messages).toEqual([]);
  expect(storedReply()).toMatchObject({
    sessionId: "session",
    content: "続き",
  });
});

it("受領後に再開の枠を差し替えられなければ送信せず一度だけ閉じる", async () => {
  const { resume, runtime, chat } = await setup();
  vi.spyOn(runtime.coordinator, "replace").mockReturnValueOnce(false);
  await resume!();
  expect(mocks.send).not.toHaveBeenCalled();
  expect(events()).toEqual(["resume_ack", "closed"]);
  expect(runtime.coordinator.current("session")).toBeNull();
  expect(chat.getState().isStreaming).toBe(false);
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

it.each([
  {
    label: "項目あり",
    exposure: {
      items: [
        {
          entryId: "codex",
          entryVersion: 1,
          appliedPhases: [],
          released: true,
        },
      ],
      unrecorded: true,
    },
  },
  { label: "項目なし", exposure: { items: [], unrecorded: false } },
  { label: "露出なし", exposure: undefined },
])("ACK 後、ループの前に注入を積む（$label）", async ({ exposure }) => {
  const { resume } = await setup();
  const { runAgentLoop } = await import("@/features/chat/agent/agentLoop");
  const { adoptTurnAgentRun } = await import("./agentRunTurnWiring");
  const adopted = vi.mocked(adoptTurnAgentRun);
  mocks.prepare.mockImplementationOnce(async () => {
    vi.spyOn(adopted.mock.results[0]!.value, "checkpoint");
    return { ...preparedContext, injectionExposure: exposure };
  });
  const ack = deferred<{ status: "recorded" }>();
  const base = notify;
  notify = (request) =>
    request.event === "resume_ack" ? ack.promise : base(request);
  const task = resume!();
  await vi.waitFor(() => expect(events()).toEqual(["resume_ack"]));
  expect(adopted).not.toHaveBeenCalled();
  expect(runAgentLoop).not.toHaveBeenCalled();
  expect(checkpointRequests()).toEqual([]);
  ack.resolve({ status: "recorded" });
  await task;

  expect(runAgentLoop).toHaveBeenCalledOnce();
  const { checkpoint } = adopted.mock.results[0]!.value;
  if (exposure) {
    const cut = { kind: "injection", ...exposure, generation: claimed.version };
    expect(checkpoint).toHaveBeenCalledExactlyOnceWith(cut);
    expect(checkpoint).toHaveBeenCalledBefore(runAgentLoop);
    expect(checkpointRequests()).toEqual([
      {
        operationId: notificationRequests()[0]!.operationId,
        expectedWorkspacePath: "/workspace",
        projectId: "project",
        cut,
      },
    ]);
  } else {
    expect(checkpoint).not.toHaveBeenCalled();
    expect(checkpointRequests()).toEqual([]);
  }
});

it.each(["失敗応答", "拒否", "応答喪失"])(
  "ACK の%sでは同じ operation を中断する",
  async (result) => {
    const { resume } = await setup();
    const base = notify;
    notify = (request) =>
      request.event !== "resume_ack"
        ? base(request)
        : result === "応答喪失"
          ? Promise.reject(new Error("応答喪失"))
          : { status: result === "拒否" ? "refused" : "unrecorded" };
    await resume!();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(checkpointRequests()).toEqual([]);
    expect(events()).toEqual(["resume_ack", "closed"]);
    expect(notificationRequests()[1]).toMatchObject({
      operationId: notificationRequests()[0]?.operationId,
      word: "abandoned",
    });
  },
);

it.each(["取り消し", "会話の切り替え"])(
  "claim 待ちに%sをした後は not_resumable が届いても通知しない",
  async (change) => {
    const { resume, actions, chat } = await setup();
    const pending = deferred<unknown>();
    claim = () => pending.promise;
    const task = resume!();
    await vi.waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith(
        "agent_run_resume",
        expect.anything(),
      ),
    );
    if (change === "取り消し") actions.stopGeneration();
    else chat.setState({ activeSessionId: "other-session" });
    pending.resolve({ status: "not_resumable" });
    await task;
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(events()).toEqual([]);
    expect(mocks.send).not.toHaveBeenCalled();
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

it("再開後の送信が失敗したら checkpoint と会話に元の依頼文を残す", async () => {
  db = db.filter(({ id }) => id !== assistant.id);
  const { resume, interruptedStatus, chat } = await setup();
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
  expect(mocks.add.mock.calls.map(([, role]) => role)).toEqual(["user"]);
  const saved = db.find(({ id }) => id === user.id);
  expect(saved).toMatchObject({
    id: user.id,
    createdAt: user.createdAt,
    content: user.content,
  });
  expect(chat.getState().messages).toContainEqual(saved);
});

it.each([true, false])(
  "予約のない再開の失敗は作者の行と途中の返答を一件ずつ残す（保存済み %s）",
  async (stored) => {
    db = db.filter(({ id }) => id !== assistant.id);
    if (stored) db.push(row(user.id, "user", user.createdAt, user.content));
    const { chat, resume } = await setup();
    resumeTools(["list_chapters"], "途中");
    mocks.send.mockRejectedValueOnce(new Error("切断"));
    await resume!();
    expect(db.filter(({ id }) => id === user.id)).toHaveLength(1);
    expect(storedReply()).toMatchObject({ ...assistant, content: "途中" });
    expect(JSON.parse(storedReply().metadata!)).toMatchObject({
      runtime_error: "切断",
    });
    expect(chat.getState().messages).toContainEqual(storedReply());
    expect(events()).toEqual(["resume_ack", "closed"]);
  },
);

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
    ["user", user.content],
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

function resumeTools(
  names: string[],
  text = "",
  inputs: Record<string, Record<string, unknown>> = {},
) {
  const ids = names.map((_, i) => `call-${i}`);
  mocks.send.mockResolvedValueOnce({
    blocks: [
      ...(text ? [{ type: "text", content: text }] : []),
      ...names.map((name, i) => ({
        type: "tool_use",
        id: ids[i],
        name,
        input: inputs[name] ?? {},
      })),
    ],
    stopReason: "tool_use",
    agentAuthorityCapabilities: Object.fromEntries(
      ids.map((id) => [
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
}

it.each(["create_snippet", "update_event"])(
  "一括でない再開の本文なし作者停止は停止前の道具と停止後の %s の成功を残す",
  async (last) => {
    const { resume, actions } = await setup();
    db = db.filter(({ id }) => id !== assistant.id);
    const names = ["list_events", "create_codex_entry", last];
    resumeTools(names);
    mocks.tool.mockImplementation(async (name, toolCallId) => {
      if (name === last) actions.stopGeneration();
      const error = name === "create_codex_entry" ? "失敗" : undefined;
      return {
        name,
        toolCallId,
        content: null,
        summary: error ?? "成功",
        tokensUsed: 0,
        error,
      };
    });
    await resume!();
    expect(mocks.tool.mock.calls.map(([name]) => name)).toEqual(names);
    expect(storedReply().content).toBe("");
    expect(
      JSON.parse(storedReply().metadata!).tool_calls.map(
        (record: { name: string; resultSummary: string }) => [
          record.name,
          record.resultSummary,
        ],
      ),
    ).toEqual([
      ["list_events", "成功"],
      ["create_codex_entry", "失敗"],
      [last, "成功"],
    ]);
  },
);

// 提案（stage）と画面の操作（ui）の成功は、本文も予約も無い新しい行には入れない。
const RESUME_PROPOSAL_MARK = "提案の本文の目印";
const savedToolResults = (metadata: string | null | undefined) =>
  JSON.parse(metadata!).tool_calls.map(
    (record: { name: string; resultSummary: string }) => [
      record.name,
      record.resultSummary,
    ],
  );

it.each(["propose_scene_body", "run_app_command"])(
  "予約なしの再開は停止前の提案・画面の操作の成功だけでは行を作らない（%s）",
  async (name) => {
    db = db.filter(({ id }) => id !== assistant.id);
    const { resume, actions, chat } = await setup();
    chat.setState({ messages: db });
    resumeTools([name]);
    mocks.send.mockImplementationOnce(async () => {
      actions.stopGeneration();
      throw new Error("送信を中断");
    });
    await resume!();
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(mocks.add.mock.calls.map(([, role]) => role)).toEqual(["user"]);
    expect(storedReply()).toBeUndefined();
    expect(chat.getState().messages.some(({ id }) => id === assistant.id)).toBe(
      false,
    );
  },
);

it("一括でない再開の本文なし作者停止で、提案と書込みが同じ回にあれば、保存と画面は書込みの分だけ", async () => {
  db = db.filter(({ id }) => id !== assistant.id);
  const { resume, actions, chat } = await setup();
  chat.setState({ messages: db });
  const names = [
    "list_events",
    "update_event",
    "propose_scene_body",
    "run_app_command",
    "update_event",
  ];
  resumeTools(names, "", {
    propose_scene_body: { text: RESUME_PROPOSAL_MARK },
  });
  mocks.tool.mockImplementation(async (name, toolCallId) => {
    if (toolCallId === "call-4") actions.stopGeneration();
    const error = toolCallId === "call-1" ? "失敗" : undefined;
    return {
      name,
      toolCallId,
      content: null,
      summary: error ?? "成功",
      tokensUsed: 0,
      error,
    };
  });
  await resume!();
  expect(mocks.tool.mock.calls.map(([name]) => name)).toEqual(names);
  expect(storedReply().content).toBe("");
  const saved = storedReply().metadata;
  expect(saved).not.toContain(RESUME_PROPOSAL_MARK);
  expect(savedToolResults(saved)).toEqual([
    ["list_events", "成功"],
    ["update_event", "失敗"],
    ["update_event", "成功"],
  ]);
  const visible = chat
    .getState()
    .messages.find(({ id }) => id === assistant.id);
  expect(JSON.parse(visible!.metadata!)).toEqual(JSON.parse(saved!));
});

it("一括でない再開で本文がある作者停止では、提案の成功も今のとおり残す", async () => {
  db = db.filter(({ id }) => id !== assistant.id);
  const { resume, actions } = await setup();
  resumeTools(["propose_scene_body", "update_event"], "応答", {
    propose_scene_body: { text: RESUME_PROPOSAL_MARK },
  });
  mocks.tool.mockImplementation(async (name, toolCallId) => {
    if (name === "update_event") actions.stopGeneration();
    return {
      name,
      toolCallId,
      content: null,
      summary: "成功",
      tokensUsed: 0,
    };
  });
  await resume!();
  expect(storedReply().content).toBe("応答");
  expect(savedToolResults(storedReply().metadata)).toEqual([
    ["propose_scene_body", "成功"],
    ["update_event", "成功"],
  ]);
});

it("一括でない再開の出典の予約がある回は、書込みがあっても提案の成功を今のとおり残す", async () => {
  db = db.filter(({ id }) => id !== assistant.id);
  const { resume, actions, chat } = await setup();
  chat.setState({ messages: db });
  resumeTools(["propose_scene_body", "create_snippet", "update_event"]);
  mocks.tool.mockImplementation(async (name, toolCallId) => {
    if (name === "update_event") actions.stopGeneration();
    return {
      name,
      toolCallId,
      content: null,
      summary: "成功",
      tokensUsed: 0,
    };
  });
  await resume!();
  const saved = storedReply().metadata;
  expect(savedToolResults(saved)).toEqual([
    ["propose_scene_body", "成功"],
    ["create_snippet", "成功"],
    ["update_event", "成功"],
  ]);
  const visible = chat
    .getState()
    .messages.find(({ id }) => id === assistant.id);
  expect(JSON.parse(visible!.metadata!)).toEqual(JSON.parse(saved!));
});

it("一括でない再開の本文なし作者停止で、提案だけの回は行を作らず画面の道具の記録も出さない", async () => {
  db = db.filter(({ id }) => id !== assistant.id);
  const { resume, actions, chat } = await setup();
  chat.setState({ messages: db });
  resumeTools(["propose_scene_body", "run_app_command"]);
  mocks.tool.mockImplementation(async (name, toolCallId) => {
    if (name === "run_app_command") actions.stopGeneration();
    return {
      name,
      toolCallId,
      content: null,
      summary: "成功",
      tokensUsed: 0,
    };
  });
  await resume!();
  expect(mocks.add.mock.calls.map(([, role]) => role)).toEqual(["user"]);
  // 保存しない回は、画面にも応答の行を一覧に出さない。
  expect(
    visibleChatRows(chat.getState().messages, false).filter(
      ({ role }) => role === "assistant",
    ),
  ).toEqual([]);
  const shown = chat
    .getState()
    .messages.flatMap(({ metadata }) =>
      metadata ? (JSON.parse(metadata).tool_calls ?? []) : [],
    ) as Array<{ name: string }>;
  expect(shown.map(({ name }) => name)).not.toContain("propose_scene_body");
});

it.each([false, true])(
  "予約なしの再開は書込みの成功と全件の記録を一行に残す（次の送信で中断=%s）",
  async (reject) => {
    db = db.filter(({ id }) => id !== assistant.id);
    const { resume, actions, chat } = await setup();
    chat.setState({ messages: db });
    const names = ["list_events", "update_event", "apply_ai_tree_plan"];
    resumeTools(names);
    mocks.tool.mockImplementation(async (name, toolCallId) => {
      if (!reject && name === names.at(-1)) actions.stopGeneration();
      const error = name === "update_event" ? "失敗" : undefined;
      return {
        name,
        toolCallId,
        content: null,
        summary: error ?? "成功",
        tokensUsed: 7,
        error,
      };
    });
    if (reject)
      mocks.send.mockImplementationOnce(async () => {
        actions.stopGeneration();
        throw new Error("送信を中断");
      });
    await resume!();
    expect(mocks.add.mock.calls.map(([, role]) => role)).toEqual([
      "user",
      "assistant",
    ]);
    expect(storedReply()).toMatchObject({ ...assistant, content: "" });
    const expected = {
      stopped: true,
      tool_calls: names.map((name, i) => ({
        name,
        params: {},
        resultSummary: i === 1 ? "失敗" : "成功",
        tokensUsed: 7,
      })),
    };
    expect(JSON.parse(storedReply().metadata!)).toEqual(expected);
    const visible = chat
      .getState()
      .messages.find(({ id }) => id === assistant.id);
    expect(JSON.parse(visible!.metadata!)).toEqual(expected);
    expect(mocks.reserveTimelapse).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ messageId: user.id }),
    ]);
    expect(mocks.usage).not.toHaveBeenCalled();
  },
);

it.each(["update_event", "list_events", "undeclared"])(
  "予約なしの再開は停止前の失敗・読み取り・拒否だけでは行を作らない（%s）",
  async (name) => {
    db = db.filter(({ id }) => id !== assistant.id);
    const { resume, actions, chat } = await setup();
    chat.setState({ messages: db });
    resumeTools([name]);
    if (name === "update_event")
      mocks.tool.mockResolvedValueOnce({
        name,
        toolCallId: "call-0",
        error: "",
        summary: "失敗",
        content: null,
        tokensUsed: 0,
      });
    mocks.send.mockImplementationOnce(async () => {
      actions.stopGeneration();
      throw new Error("送信を中断");
    });
    await resume!();
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(mocks.add.mock.calls.map(([, role]) => role)).toEqual(["user"]);
    expect(storedReply()).toBeUndefined();
    expect(chat.getState().messages.some(({ id }) => id === assistant.id)).toBe(
      false,
    );
  },
);

it.each([
  "描画前",
  "描画後",
  "窓の終了",
  "失敗",
  "作者停止後に切替",
  "別会話で停止",
])("再開の途中の本文を停止時の画面と保存で確かめる（%s）", async (when) => {
  db = db.filter(({ id }) => id !== assistant.id);
  const { resume, actions, chat, runtime } = await setup();
  chat.setState({ messages: db });
  let frame: (() => void) | undefined;
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    frame = callback;
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const screen = () =>
    chat.getState().messages.find(({ id }) => id === assistant.id)?.content;
  resumeTools(["update_event"], "途中");
  const tool = mocks.tool.getMockImplementation()!;
  let atStop: string | undefined;
  mocks.tool.mockImplementationOnce(async (...args) => {
    expect(chat.getState().isStreaming).toBe(true);
    if (when === "別会話で停止")
      chat.setState({ activeSessionId: "other", messages: [] });
    if (when === "描画後") frame!();
    if (when === "窓の終了") actions.stopGeneration("window_close");
    else if (when === "失敗")
      runtime.coordinator.abort(runtime.coordinator.current("session")!);
    else actions.stopGeneration("author_stop", "author_button");
    atStop = screen();
    if (when === "作者停止後に切替")
      chat.setState({ activeSceneId: "next", messages: [] });
    return tool(...args);
  });
  await resume!();
  frame?.();
  const byAuthor = when === "描画前" || when === "描画後";
  expect(atStop).toBe(
    when === "別会話で停止"
      ? undefined
      : byAuthor || when === "作者停止後に切替"
        ? "途中"
        : "",
  );
  if (when === "別会話で停止") {
    expect(screen()).toBeUndefined();
    expect(storedReply()).toMatchObject({
      sessionId: "session",
      content: "途中\n\n続き",
    });
    expect(events()).toEqual(["resume_ack", "finalizing", "finalized"]);
    expect(notificationRequests()[1]).not.toMatchObject({
      word: "author_stop",
    });
  } else if (byAuthor || when === "作者停止後に切替") {
    expect(screen()).toBe(byAuthor ? "途中" : undefined);
    expect(storedReply()).toMatchObject({
      sessionId: "session",
      content: "途中",
    });
    expect(notificationRequests()[1]).toMatchObject({ word: "author_stop" });
  } else {
    expect(screen()).toBeUndefined();
    expect(mocks.add).not.toHaveBeenCalled();
    expect(events()).toEqual(["resume_ack", "closed"]);
  }
});

it("再開の起点より古い本文なしの書込み行は文脈と送信を変えない", async () => {
  const history = originalRows();
  const requests = [];
  for (const include of [false, true]) {
    db = history.map((message) => ({ ...message }));
    if (include)
      db.splice(1, 0, {
        ...row("write", "assistant", time("01")),
        metadata: JSON.stringify({
          stopped: true,
          tool_calls: [{ name: "update_event" }],
        }),
      });
    vi.resetModules();
    interrupted = true;
    const { resume } = await setup();
    await resume!();
    requests.push([
      mocks.prepare.mock.calls.at(-1)![0].messages,
      mocks.send.mock.calls.at(-1)![0],
    ]);
  }
  expect(mocks.send).toHaveBeenCalledTimes(2);
  expect(requests[1]).toEqual(requests[0]);
});

it("一括でない再開で二回目の送信が作者 Stop で reject しても、停止前の道具は足さず tool_calls は []", async () => {
  const { resume, actions } = await setup();
  db = db.filter(({ id }) => id !== assistant.id);
  mocks.send
    .mockResolvedValueOnce({
      blocks: [
        { type: "tool_use", id: "source", name: "create_snippet", input: {} },
      ],
      stopReason: "tool_use",
      agentAuthorityCapabilities: {
        source: {
          capability: "token",
          executionId: "execution",
          chatMessageId: assistant.id,
          mainOwnedProvenanceId: "audit",
          toolCallId: "source",
        },
      },
    })
    .mockImplementationOnce(async () => {
      // 出典付きの道具は停止の前に完了し、返答の行を予約する。二回目の送信は停止で失敗する。
      actions.stopGeneration();
      throw new Error("停止で送信が失敗");
    });
  await resume!();
  expect(mocks.tool.mock.calls.map(([name]) => name)).toEqual([
    "create_snippet",
  ]);
  expect(storedReply().content).toBe("");
  expect(JSON.parse(storedReply().metadata!)).toEqual({
    tool_calls: [],
    stopped: true,
  });
  expect(notificationRequests().at(-2)).toMatchObject({
    event: "finalizing",
    word: "author_stop",
  });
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
  // 窓 200,000 から、出力の 4,096 を引いた分の 30%。
  expect(loop.tokenBudget).toBe(58_771);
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

it.each([true, false])(
  "再開を選んだ作業場と一致する時だけ場面を想起する（一致: %s）",
  async (same) => {
    const { resume, setCurrentWorkspaceIdentity } = await setup();
    const { verifiedRecall } = await import("@/features/chat/verifiedRecall");
    const search = await import("@/features/semantic-search/api");
    const verify = vi.spyOn(search, "verifySemanticRecall").mockResolvedValue({
      sceneIds: ["past"],
      messageIds: [],
      repairSceneIds: [],
    });
    const observed = vi.fn();
    mocks.prepare.mockImplementationOnce(async (input) => {
      if (!same)
        setCurrentWorkspaceIdentity!({ path: "/next", openRevision: 1 });
      const recall = await verifiedRecall(
        input.projectId,
        input.workspaceIdentity,
        [
          {
            sceneId: "past",
            sceneTitle: "場面",
            chunkText: "抜粋",
            score: 1,
            indexKey: {
              sceneId: "past",
              modelId: "model",
              embeddingDim: 2,
              chunkerVersion: "v1",
              contentHash: "a".repeat(64),
            },
          },
        ],
        [],
      );
      observed(recall.semanticRecall);
      return {
        ...preparedContext,
        prompt: recall.semanticRecall?.[0]?.chunkText ?? "想起なし",
      };
    });
    try {
      await resume!();
      expect(observed).toHaveBeenCalledExactlyOnceWith(
        same ? [{ sceneTitle: "場面", chunkText: "抜粋" }] : undefined,
      );
      expect(mocks.prepare.mock.calls[0][0].workspaceIdentity).toEqual({
        workspaceKey: "/workspace",
        workspaceOpenRevision: 1,
      });
      expect(verify).toHaveBeenCalledTimes(same ? 1 : 0);
      if (same)
        expect(mocks.send.mock.calls[0][0][0]).toEqual({
          role: "system",
          content: "抜粋",
        });
      else expect(mocks.send).not.toHaveBeenCalled();
    } finally {
      verify.mockRestore();
    }
  },
);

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

const approvalTimeoutMark = '{"stopped":true,"stop_reason":"approval_timeout"}';
const resumingMark = '{"stopped":true,"resuming":true}';
const storedReply = () => db.find(({ id }) => id === assistant.id)!;
const approvalTimeoutWithTools = JSON.stringify({
  ...JSON.parse(approvalTimeoutMark),
  tool_calls: savedResumeToolCalls,
});
const carriedToolCalls = savedResumeToolCalls.map((record, index) => ({
  ...record,
  resultSummary: `固定結果 ${index}`,
}));

function claimBatch(
  batch: AgentRunResumeBatch = agentResumeBatch(),
  metadata = approvalTimeoutMark,
  content = "保存済みの本文",
) {
  interruptedStatus = { ...status, resumeKind: "batch_resume" };
  claim = () => ({ ...claimed, bundle: { ...claimed.bundle, batch } });
  Object.assign(storedReply(), { content, metadata });
}

it.each([
  [true, "応答", "update_event", true],
  [true, "", "update_event", true],
  [false, "応答", "update_event", true],
  [false, "", "update_event", true],
  [false, "", "create_codex_entry", true],
  [false, "", "search_codex", false],
  [false, "", "run_app_command", false],
  [false, "応答", "run_app_command", true],
] as const)(
  "再開後の新しい応答で作者停止（batch=%s、本文=%s、%s）",
  async (batchResume, text, name, save) => {
    if (batchResume) {
      const batch = agentResumeBatch({ phase: "awaiting_response" });
      batch.turns[0]!.text = "";
      claimBatch(batch);
    }
    db = db.filter(({ id }) => id !== assistant.id);
    const { actions, chat, resume } = await setup();
    chat.setState({ messages: [] });
    mocks.send
      .mockReset()
      .mockResolvedValue(reply)
      .mockImplementationOnce(
        async (_messages, _tools, { chatMessageId, executionId }) => ({
          blocks: [
            ...(text ? [{ type: "text", content: text }] : []),
            { type: "tool_use", id: "write", name, input: {} },
          ],
          stopReason: "tool_use",
          agentAuthorityCapabilities: {
            write: {
              capability: "cap",
              executionId,
              chatMessageId,
              mainOwnedProvenanceId: "source",
            },
          },
        }),
      );
    mocks.tool.mockReset().mockImplementation(async (name, toolCallId) => {
      actions.stopGeneration();
      return {
        name,
        toolCallId,
        content: null,
        summary: "成功",
        tokensUsed: 5,
      };
    });
    await resume!();
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.tool).toHaveBeenCalledOnce();
    expect(mocks.tool.mock.calls[0]![0]).toBe(name);
    const { runAgentLoop } = await import("@/features/chat/agent/agentLoop");
    const loop = await vi.mocked(runAgentLoop).mock.results.at(-1)!.value;
    expect(loop.stoppedReason).toBe("aborted");
    const expected =
      name === "update_event" || name === "create_codex_entry"
        ? [{ name, resultSummary: "成功" }]
        : [];
    expect(loop.toolCallRecords).toMatchObject(expected);
    if (save) {
      expect(storedReply().content).toBe(text);
      expect(JSON.parse(storedReply().metadata!)).toMatchObject({
        stopped: true,
        tool_calls: expected,
      });
    } else {
      expect(storedReply()).toBeUndefined();
      expect(mocks.add.mock.calls.map(([, role]) => role)).toEqual(["user"]);
    }
  },
);

it("batch の再開は、固定の結果の文 5 つを claim に載せる", async () => {
  claimBatch();
  const { resume } = await setup();
  await resume!();

  const ipc = mocks.invoke.mock.calls.find(
    ([cmd]) => cmd === "agent_run_resume",
  )?.[1] as { fixedTexts?: Record<string, string> } | undefined;
  expect(Object.keys(ipc?.fixedTexts ?? {})).toEqual([
    "alreadyExecuted",
    "executionFailed",
    "rejected",
    "notExecuted",
    "staleResult",
  ]);
  for (const text of Object.values(ipc?.fixedTexts ?? {}))
    expect(text).not.toMatch(/^$|^chat\./);
});

it("batch の claim が not_resumable なら ACK せず、モデルにも送信しない", async () => {
  claimBatch();
  claim = () => ({ status: "not_resumable" });
  const { resume } = await setup();
  await resume!();
  expect(
    mocks.invoke.mock.calls.some(([cmd]) => cmd === "agent_run_resume"),
  ).toBe(true);
  expect(events()).toEqual([]);
  expect(mocks.send).not.toHaveBeenCalled();
});

it.each([true, false])(
  "Codex 更新の再提示は既存 assistant 行の ID と時刻を照合する（一致: %s）",
  async (matches) => {
    mocks.approvalEnabled = true;
    const batch = agentResumeBatch();
    const executionId = "update-exec";
    batch.turns = [
      {
        executionId,
        text: "",
        thinkingBlocks: [],
        toolUses: [
          {
            id: "update",
            name: "update_codex_entry",
            input: { id: "e", name: "N" },
          },
        ],
        results: [],
      },
    ];
    claimBatch(batch);
    Object.assign(storedReply(), {
      content: "",
      metadata: null,
      createdAt: matches ? assistant.createdAt : time("05"),
    });
    const invoke = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command, request) =>
      command === AGENT_APPROVAL_BEGIN_COMMAND
        ? {
            kind: "approved",
            interactionId: "approval",
            grant: {
              executionId,
              chatMessageId: assistant.id,
              capability: "cap",
              mainOwnedProvenanceId: "origin",
            },
          }
        : invoke(command, request),
    );
    const { resume } = await setup();
    const original = structuredClone(db);
    await resume!();
    if (!matches) {
      expect(events()).toEqual(["resume_ack", "closed"]);
      expect(
        mocks.invoke.mock.calls.some(
          ([cmd]) => cmd === AGENT_APPROVAL_BEGIN_COMMAND,
        ),
      ).toBe(false);
      expect(mocks.tool).not.toHaveBeenCalled();
      expect(mocks.add).not.toHaveBeenCalled();
      expect(mocks.send).not.toHaveBeenCalled();
      expect(db).toEqual(original);
      return;
    }
    expect(mocks.tool).toHaveBeenCalledOnce();
    expect(mocks.tool.mock.calls[0].slice(0, 2)).toEqual([
      "update_codex_entry",
      "update",
    ]);
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(db.filter(({ role }) => role === "assistant")).toEqual([
      expect.objectContaining(assistant),
    ]);
    expect(
      mocks.add.mock.calls.filter(([, role]) => role === "assistant"),
    ).toEqual([
      [
        "session",
        "assistant",
        "続き",
        expect.objectContaining({
          ...assistant,
          replaceReservedAssistant: true,
          requireReservedAssistantCreatedAt: true,
        }),
      ],
    ]);
  },
);

it("再開した承認のカードは batch の最後の応答の executionId で開く", async () => {
  mocks.approvalEnabled = true;
  const batch = agentResumeBatch();
  batch.turns.push({
    executionId: "last-batch-execution",
    text: "承認待ちの応答",
    thinkingBlocks: [],
    toolUses: [{ id: "pending-write", name: "update_foreshadow", input: {} }],
    results: [],
  });
  claimBatch(batch);
  const { resume } = await setup();
  await resume!();

  expect(
    mocks.invoke.mock.calls.filter(
      ([command]) => command === AGENT_APPROVAL_BEGIN_COMMAND,
    ),
  ).toEqual([
    [
      AGENT_APPROVAL_BEGIN_COMMAND,
      { executionId: "last-batch-execution", toolCallId: "pending-write" },
    ],
  ]);
  expect(mocks.tool).not.toHaveBeenCalled();
});

it.each(["before_response", "batch_resume"] as const)(
  "%s と batch の有無が食い違うと中断する",
  async (resumeKind) => {
    if (resumeKind === "before_response") {
      claim = () => ({
        ...claimed,
        bundle: { ...claimed.bundle, batch: agentResumeBatch() },
      });
    } else {
      interruptedStatus = { ...status, resumeKind };
    }
    const { resume } = await setup();
    await resume!();
    expect(notificationRequests().at(-1)).toMatchObject({
      event: "closed",
      word: "abandoned",
    });
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.mark).not.toHaveBeenCalled();
    expect(mocks.add).not.toHaveBeenCalled();
  },
);

it.each(["stored", "displayed"])(
  "batch 再開でも完全保存済みの %s 行があれば中断する",
  async (where) => {
    claimBatch();
    const complete = { ...storedReply(), metadata: '{"tool_calls":[]}' };
    if (where === "stored") Object.assign(storedReply(), complete);
    const { chat, resume } = await setup();
    if (where === "displayed") chat.setState({ messages: [complete] });
    await resume!();
    expect(notificationRequests().at(-1)).toMatchObject({
      event: "closed",
      word: "abandoned",
    });
    expect(mocks.mark).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.add).not.toHaveBeenCalled();
  },
);

it.each(["拒否", "更新なし"])(
  "beginResume が %s なら準備・実行・保存をせず中断する",
  async (failure) => {
    claimBatch();
    if (failure === "拒否")
      mocks.mark.mockRejectedValueOnce(new Error(failure));
    else mocks.mark.mockResolvedValueOnce({ updated: 0 });
    const { resume } = await setup();
    await resume!();
    expect(mocks.mark).toHaveBeenCalledExactlyOnceWith({
      expectedWorkspacePath: "/workspace",
      projectId: "project",
      sessionId: "session",
      messageId: assistant.id,
      kind: "beginResume",
    });
    expect(notificationRequests().at(-1)).toMatchObject({
      event: "closed",
      word: "abandoned",
    });
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.tool).not.toHaveBeenCalled();
    expect(mocks.add).not.toHaveBeenCalled();
    expect(storedReply().metadata).toBe(approvalTimeoutMark);
  },
);

it("未完了バッチのまとめ調べは完了済みの計数 3 から再送信し、完了時に 4 を記録する", async () => {
  const batch = agentResumeBatch();
  batch.counters.totalCalls = 3;
  batch.counters.research.callCount = 3;
  // main は版の根拠のない読みを未完了バッチの results から外す。
  batch.turns[0]!.toolUses.push({
    name: "run_research",
    id: "research",
    input: { task: "調査" },
  });
  claimBatch(batch);
  const { resume } = await setup();
  await resume!();

  expect(mocks.send).toHaveBeenCalledTimes(2);
  expect(mocks.send.mock.calls[0]![2].pathId).toBe("agent_research_subagent");
  expect(mocks.send.mock.calls[1]![0]).toContainEqual(
    expect.objectContaining({ toolUseId: "research", isError: false }),
  );
  expect(checkpointRequests().map(({ cut }) => cut)).toContainEqual(
    expect.objectContaining({
      kind: "counters",
      counters: expect.objectContaining({ research: { callCount: 4 } }),
    }),
  );
});

it("保存済みの結果を再実行せず、本文・tool summary・使用量を一度だけ確定する", async () => {
  const batch = seedResumeToolCalls(agentResumeBatch());
  batch.counters.research.callCount = 4;
  batch.counters.uiOperations.attempts = MAX_UI_OPERATIONS_PER_TURN;
  batch.counters.ir = { calls: 3, chars: 40 };
  const turn = batch.turns[0]!;
  turn.toolUses.push(
    { name: "search_codex", id: "fixed", input: {} },
    { name: "list_chapters", id: "pending", input: {} },
    { name: "run_research", id: "research", input: { task: "調査" } },
    { name: "run_app_command", id: "ui", input: {} },
  );
  turn.results.push({
    toolUseId: "fixed",
    content: "固定結果",
    summary: "固定結果の要約",
    isError: true,
    tokensUsed: 2,
  });
  claimBatch(batch, approvalTimeoutWithTools);
  mocks.irEnabled = true;
  const { chat, resume } = await setup();
  mocks.prepare.mockResolvedValueOnce({
    ...preparedContext,
    injectionExposure: { items: [], unrecorded: false },
  });
  chat.setState({ messages: [{ ...storedReply() }] });
  mocks.send.mockImplementationOnce(async () => {
    expect(chat.getState().messages).toContainEqual(
      expect.objectContaining({ id: assistant.id, content: "保存済みの本文" }),
    );
    expect(JSON.parse(storedReply().metadata!)).toEqual({
      stopped: true,
      resuming: true,
      tool_calls: savedResumeToolCalls,
    });
    return { ...reply, inputTokens: 5, outputTokens: 3, cost: 0.125 };
  });
  await resume!();
  expect(mocks.mark).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ kind: "beginResume" }),
  );
  expect(mocks.mark).toHaveBeenCalledBefore(mocks.prepare);
  expect(checkpointRequests().map(({ cut }) => cut)).toEqual([
    {
      kind: "injection",
      items: [],
      unrecorded: false,
      generation: claimed.version,
    },
    expect.objectContaining({ kind: "tool_result", toolUseId: "pending" }),
    expect.objectContaining({ kind: "tool_result", toolUseId: "research" }),
    expect.objectContaining({ kind: "tool_result", toolUseId: "ui" }),
    expect.objectContaining({
      kind: "counters",
      counters: expect.objectContaining({
        research: { callCount: 4 },
        uiOperations: { attempts: MAX_UI_OPERATIONS_PER_TURN + 1 },
        ir: { calls: 3, chars: 40 },
      }),
    }),
    emptyCut,
  ]);
  expect(mocks.tool).toHaveBeenCalledExactlyOnceWith(
    "list_chapters",
    "pending",
    {},
    undefined,
    expect.objectContaining({
      ir: expect.objectContaining({
        counter: { calls: 3, chars: 40 },
        tokenCap: 250,
      }),
    }),
  );
  expect(mocks.send).toHaveBeenCalledOnce();
  const [messages] = mocks.send.mock.calls[0]!;
  expect(messages).toContainEqual(
    expect.objectContaining({ role: "assistant", content: turn.text }),
  );
  expect(messages).not.toContainEqual(
    expect.objectContaining({ content: "保存済みの本文" }),
  );
  expect(messages).toContainEqual({
    role: "tool_result",
    toolUseId: "fixed",
    content: "固定結果",
    isError: true,
  });
  expect(messages).toContainEqual(
    expect.objectContaining({
      toolUseId: "research",
      content: expect.stringContaining("Research sub-agent limit reached"),
    }),
  );
  expect(messages).toContainEqual(
    expect.objectContaining({
      toolUseId: "ui",
      content: expect.stringContaining("UI operation limit reached"),
    }),
  );
  const content = "保存済みの本文\n\n続き";
  expect(storedReply().content).toBe(content);
  expect(chat.getState().messages).toContainEqual(
    expect.objectContaining({ id: assistant.id, content }),
  );
  expect(JSON.parse(storedReply().metadata!)).toMatchObject({
    tool_calls: [
      ...carriedToolCalls,
      expect.objectContaining({
        name: "search_codex",
        resultSummary: "固定結果の要約",
      }),
      expect.objectContaining({
        name: "list_chapters",
        resultSummary: "作成済み",
      }),
      expect.objectContaining({ name: "run_research" }),
      expect.objectContaining({ name: "run_app_command" }),
    ],
  });
  expect(JSON.parse(storedReply().metadata!)).not.toHaveProperty("resuming");
  expect(
    mocks.add.mock.calls.filter(([, role]) => role === "assistant"),
  ).toEqual([
    [
      "session",
      "assistant",
      content,
      expect.objectContaining({
        replaceReservedAssistant: true,
        replacePartialAssistant: true,
      }),
    ],
  ]);
  expect(mocks.usage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      surface: "agent",
      tokensIn: 25,
      tokensOut: 13,
      costUsd: 0.375,
    }),
  );
  expect(events()).toEqual(["resume_ack", "finalizing", "finalized"]);
});

it.each(["author_stop", "provider_error"])(
  "%s の確定に引き継いだ道具と今回の道具を一度ずつ残す",
  async (word) => {
    const batch = seedResumeToolCalls(agentResumeBatch());
    batch.turns.push({
      executionId: "pending-execution",
      text: "",
      thinkingBlocks: [],
      results: [],
      toolUses: [{ id: "new", name: "list_chapters", input: {} }],
    });
    claimBatch(batch, approvalTimeoutWithTools, "");
    batch.turns[0]!.text = "";
    const { chat, actions, resume } = await setup();
    const visibleMetadata = () =>
      JSON.parse(
        chat.getState().messages.find(({ id }) => id === assistant.id)!
          .metadata!,
      );
    mocks.tool.mockImplementationOnce(async (name, toolCallId) => {
      expect(visibleMetadata()).toEqual({ tool_calls: carriedToolCalls });
      return {
        name,
        toolCallId,
        content: null,
        summary: "今回の結果",
        tokensUsed: 1,
      };
    });
    const tool_calls = [
      ...carriedToolCalls,
      {
        name: "list_chapters",
        params: {},
        resultSummary: "今回の結果",
        tokensUsed: 1,
      },
    ];
    mocks.send.mockImplementationOnce(async () => {
      expect(visibleMetadata()).toEqual({ tool_calls });
      if (word === "author_stop") actions.stopGeneration();
      throw new Error("provider down");
    });
    await resume!();
    expect(mocks.tool).toHaveBeenCalledOnce();
    const metadata = JSON.parse(storedReply().metadata!);
    expect(metadata).toEqual(
      word === "author_stop"
        ? { tool_calls, stopped: true }
        : { tool_calls, runtime_error: "provider down" },
    );
    expect(
      notificationRequests().find(
        (request) => "word" in request && request.word === word,
      ),
    ).toBeDefined();
  },
);

it.each(["provider_error"])(
  "%s の上限超過は、保存の文を上限超過の文にする",
  async (word) => {
    const batch = seedResumeToolCalls(agentResumeBatch());
    batch.turns.push({
      executionId: "pending-execution",
      text: "",
      thinkingBlocks: [],
      results: [],
      toolUses: [{ id: "new", name: "list_chapters", input: {} }],
    });
    claimBatch(batch, approvalTimeoutWithTools, "");
    batch.turns[0]!.text = "";
    const { chat, actions, resume } = await setup();
    const visibleMetadata = () =>
      JSON.parse(
        chat.getState().messages.find(({ id }) => id === assistant.id)!
          .metadata!,
      );
    mocks.tool.mockImplementationOnce(async (name, toolCallId) => {
      expect(visibleMetadata()).toEqual({ tool_calls: carriedToolCalls });
      return {
        name,
        toolCallId,
        content: null,
        summary: "今回の結果",
        tokensUsed: 1,
      };
    });
    const tool_calls = [
      ...carriedToolCalls,
      {
        name: "list_chapters",
        params: {},
        resultSummary: "今回の結果",
        tokensUsed: 1,
      },
    ];
    mocks.send.mockImplementationOnce(async () => {
      expect(visibleMetadata()).toEqual({ tool_calls });
      if (word === "author_stop") actions.stopGeneration();
      throw new Error("AI_CONTEXT_WINDOW_EXCEEDED");
    });
    await resume!();
    expect(mocks.tool).toHaveBeenCalledOnce();
    const metadata = JSON.parse(storedReply().metadata!);
    const { default: i18next } = await import("@/lib/i18n");
    expect(metadata).toEqual(
      word === "author_stop"
        ? { tool_calls, stopped: true }
        : { tool_calls, runtime_error: i18next.t("chat.contextLimitExceeded") },
    );
  },
);

it("本文も道具の記録もない満了行は、作者 Stop の確定で印が残らない", async () => {
  const batch = agentResumeBatch();
  Object.assign(batch.turns[0]!, {
    text: "",
    toolUses: [{ id: "pending", name: "list_chapters", input: {} }],
  });
  claimBatch(batch, approvalTimeoutMark, "");
  const { actions, resume } = await setup();
  mocks.tool.mockImplementationOnce(async (name, toolCallId) => {
    actions.stopGeneration();
    return { name, toolCallId, content: null, summary: "結果", tokensUsed: 0 };
  });
  await resume!();
  expect(events()).toEqual(["resume_ack", "finalizing", "finalized"]);
  expect(storedReply().content).toBe("");
  expect(JSON.parse(storedReply().metadata!)).toEqual({
    tool_calls: [],
    stopped: true,
    cost: 0.25,
  });
});

it.each(["completed", "provider_error"])(
  "元の行も本文もない %s の保存に batch の記録が入る",
  async (word) => {
    const batch = seedResumeToolCalls(
      agentResumeBatch({ phase: "awaiting_response" }),
    );
    batch.turns[0]!.text = "";
    claimBatch(batch);
    db = db.filter(({ id }) => id !== assistant.id);
    const { chat, resume } = await setup();
    chat.setState({ messages: [] });
    if (word === "provider_error")
      mocks.send.mockRejectedValueOnce(new Error("provider down"));
    else
      mocks.send.mockResolvedValueOnce({ blocks: [], stopReason: "end_turn" });
    await resume!();
    expect(mocks.mark).not.toHaveBeenCalled();
    expect(storedReply().content).toBe("");
    expect(JSON.parse(storedReply().metadata!).tool_calls).toEqual([
      {
        name: "run_app_command",
        params: savedResumeToolCalls[0]!.params,
        resultSummary: "固定結果 0",
        tokensUsed: 2,
      },
      {
        name: "propose_setting_change",
        params: savedResumeToolCalls[1]!.params,
        resultSummary: "固定結果 1",
        tokensUsed: 3,
      },
    ]);
    expect(
      notificationRequests().find(
        (request) => "word" in request && request.word === word,
      ),
    ).toBeDefined();
  },
);

it("再開時の文脈の照合結果を返答行と記録で確認する", async () => {
  claimBatch(
    agentResumeBatch({ phase: "awaiting_response", turns: [] }),
    resumingMark,
  );
  const { chat, resume } = await setup();
  const { ContextPlanningError } =
    await import("@/features/chat/context/chatContextPlanner");
  const { assertCodexContextModes, toCodexContextIndexEntry } =
    await import("@/features/chat/context/sources/codexContextIndex");
  const { default: i18next } = await import("@/lib/i18n");
  const entry = toCodexContextIndexEntry({
    id: "a",
    contextMode: "always",
  } as never);
  mocks.prepare.mockImplementationOnce(async () => {
    try {
      assertCodexContextModes(new Map([[entry.id, entry]]), [
        { ...entry, contextMode: "hidden" },
      ]);
    } catch (cause) {
      throw new ContextPlanningError([
        { severity: "fatal", source: "scene", message: "fetch timeout", cause },
      ]);
    }
  });
  await resume!();
  expect(mocks.send).not.toHaveBeenCalled();
  expect(JSON.parse(storedReply().metadata!)).toMatchObject({
    runtime_error: i18next.t("common.error"),
  });
  expect(chat.getState().messages).toContainEqual(storedReply());
  expect(notificationRequests().at(-1)).toMatchObject({
    event: "closed",
    word: "provider_error",
  });
});

it.each(["", "保存済みの本文"])(
  "provider_error で本文 %j を保持し再開印を残さない",
  async (content) => {
    claimBatch(
      agentResumeBatch({ phase: "awaiting_response", turns: [] }),
      resumingMark,
      content,
    );
    const { chat, resume } = await setup();
    mocks.send.mockRejectedValueOnce(new Error("provider down"));
    await resume!();
    expect(notificationRequests().at(-1)).toMatchObject({
      event: "closed",
      word: "provider_error",
    });
    expect(mocks.mark).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: "clearResuming" }),
    );
    const closedAt = mocks.invoke.mock.calls.findIndex(
      ([, request]) => request.event === "closed",
    );
    expect(mocks.invoke.mock.invocationCallOrder[closedAt]).toBeLessThan(
      mocks.mark.mock.invocationCallOrder[0]!,
    );
    const stored = storedReply();
    expect(stored.content).toBe(content);
    expect(JSON.parse(stored.metadata!)).not.toHaveProperty("resuming");
    if (content)
      expect(JSON.parse(stored.metadata!)).toMatchObject({
        runtime_error: "provider down",
      });
    expect(chat.getState().messages).toContainEqual(stored);
  },
);

it("再開した返答を再試行で確定してから回を閉じる", async () => {
  claimBatch(
    agentResumeBatch({ phase: "awaiting_response", turns: [] }),
    resumingMark,
  );
  const { resume, runtime } = await setup();
  mocks.send.mockRejectedValueOnce(new Error("切断"));
  mocks.add
    .mockImplementationOnce(mocks.add.getMockImplementation()!)
    .mockRejectedValueOnce(new Error("書込み失敗"));
  await resume!();
  expect(runtime.hasPendingCompletedTurnPersistence()).toBe(true);
  expect(events()).toEqual(["resume_ack"]);
  expect(JSON.parse(storedReply().metadata!).resuming).toBe(true);
  await runtime.retryPendingCompletedTurns();
  expect(mocks.add.mock.calls.map(([, role]) => role)).toEqual([
    "user",
    "assistant",
    "assistant",
  ]);
  expect(mocks.add.mock.calls[1]).toEqual(mocks.add.mock.calls[2]);
  expect(JSON.parse(storedReply().metadata!)).toMatchObject({
    runtime_error: "切断",
  });
  expect(events()).toEqual(["resume_ack", "closed"]);
});

it("abandoned では失敗として確定せず再開印を両方の行に残す", async () => {
  claimBatch(agentResumeBatch({ phase: "awaiting_response" }));
  const { chat, resume } = await setup();
  const { AgentRunCancelledBeforeTransport } =
    await import("./agentRunTerminalWord");
  mocks.send.mockRejectedValueOnce(new AgentRunCancelledBeforeTransport());
  await resume!();
  expect(notificationRequests().at(-1)).toMatchObject({
    event: "closed",
    word: "abandoned",
  });
  expect(mocks.mark).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ kind: "beginResume" }),
  );
  expect(mocks.add).not.toHaveBeenCalled();
  expect(storedReply().metadata).toBe(resumingMark);
  expect(chat.getState().messages).toContainEqual(storedReply());
});

it("batch 再開の中断時は画面にだけ残っていた行を DB に合わせる", async () => {
  claimBatch(agentResumeBatch({ phase: "awaiting_response" }));
  const liveReply = storedReply();
  db = db.filter(({ id }) => id !== assistant.id);
  const { chat, resume } = await setup();
  chat.setState({
    messages: [row(user.id, "user", user.createdAt, user.content), liveReply],
  });
  const { AgentRunCancelledBeforeTransport } =
    await import("./agentRunTerminalWord");
  mocks.send.mockRejectedValueOnce(new AgentRunCancelledBeforeTransport());
  await resume!();
  expect(notificationRequests().at(-1)).toMatchObject({
    event: "closed",
    word: "abandoned",
  });
  expect(mocks.mark).not.toHaveBeenCalled();
  expect(chat.getState().messages).toEqual([]);
});

it("空の部分保存行を再開して作者が Stop すると、batch の本文を残す", async () => {
  const batch = agentResumeBatch({ phase: "awaiting_response" });
  claimBatch(batch, resumingMark, "");
  const { actions, chat, resume } = await setup();
  const provider = deferred<typeof reply>();
  mocks.send.mockReturnValueOnce(provider.promise);
  const task = resume!();
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
  expect(
    chat.getState().messages.find(({ id }) => id === assistant.id)?.content,
  ).toBe(batch.turns[0]!.text);
  actions.stopGeneration();
  provider.resolve(reply);
  await task;
  expect(notificationRequests().at(-2)).toMatchObject({
    event: "finalizing",
    word: "author_stop",
  });
  expect(storedReply().content).toBe(batch.turns[0]!.text);
  expect(JSON.parse(storedReply().metadata!)).toEqual({
    tool_calls: [],
    stopped: true,
    cost: batch.counters.cost,
  });
  expect(mocks.mark).not.toHaveBeenCalled();
});

it.each(["参照なし", "解除成功", "解除失敗", "書き込み不可"])(
  "破棄時の再開印の後始末: %s",
  async (mode) => {
    const { preserveInterruptedRun } = await import("./agentRunPreservation");
    const request = {
      expectedWorkspacePath: "/workspace",
      projectId: "project",
      chatSessionId: "session",
    };
    const run = {
      ...status,
      phase: "not_resumable",
      resumable: false,
      resumeKind: null,
      contentAvailable: false,
    } as const;
    const refresh = vi.fn(async () => "none" as const);
    let closed = false;
    Object.assign(storedReply(), { content: "本文", metadata: resumingMark });
    if (mode === "解除失敗")
      mocks.mark.mockRejectedValueOnce(new Error("not applicable"));
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "agent_run_interrupted_status") return run;
      if (command === "agent_run_interrupted_content")
        return {
          status: "found",
          scope: "none",
          next: "discard",
          userMessage: null,
          assistantMessage: mode === "参照なし" ? null : assistant,
        };
      if (command === "agent_run_close_after_preserve") {
        expect(mocks.list).not.toHaveBeenCalled();
        closed = true;
        return { status: "discarded" };
      }
      if (command === "chat_message_metadata_record") {
        expect(closed).toBe(true);
        expect(mocks.list).not.toHaveBeenCalled();
        expect(refresh).not.toHaveBeenCalled();
        return mocks.mark(args.payload);
      }
      throw new Error(command);
    });
    await expect(
      preserveInterruptedRun({
        request,
        run,
        confirmed: false,
        canWrite: () => !closed || mode !== "書き込み不可",
        canConfirmSavedUser: () => true,
        refresh,
        showMessages: vi.fn(),
      }),
    ).resolves.toBe(true);
    if (mode === "参照なし" || mode === "書き込み不可")
      expect(mocks.mark).not.toHaveBeenCalled();
    else
      expect(mocks.mark).toHaveBeenCalledExactlyOnceWith({
        expectedWorkspacePath: "/workspace",
        projectId: "project",
        sessionId: "session",
        messageId: assistant.id,
        kind: "clearResuming",
      });
    expect(JSON.parse(storedReply().metadata!).resuming).toBe(
      mode === "解除成功" ? undefined : true,
    );
  },
);

const target = {
  id: "codex",
  name: "人物",
  type: "character",
  aliases: "[]",
  excludedAliases: null,
  contextMode: "mentioned",
};
const item = {
  entryId: target.id,
  entryVersion: 1,
  appliedPhases: [],
  released: false,
};
const emptyCut = {
  kind: "injection",
  ...preparedContext.injectionExposure,
  generation: claimed.version,
};
const injections = () =>
  checkpointRequests()
    .map(({ cut }) => cut)
    .filter((cut) => cut.kind === "injection");
const visible = (ids: string[], summary?: string) => ({
  ids,
  summaries: new Map(summary === undefined ? [] : [[target.id, summary]]),
  suppressed: new Set(),
});
function context(text: string, injected = true) {
  return {
    ...preparedContext,
    prompt: text,
    cacheSegments: text ? [`固定:${text}`] : undefined,
    volatileTail: text ? `末尾:${text}` : undefined,
    fullyInjectedIds: injected ? [target.id] : [],
    injectionExposure: { items: injected ? [item] : [], unrecorded: false },
    contextPlan: { digest: `digest:${text}` },
  };
}
async function changeMode(id = target.id) {
  const { useCodexStore } = await import("@/features/codex/codexStore");
  useCodexStore.setState((state) => ({
    completionTargets: state.completionTargets.map((row) =>
      row.id === id ? { ...row, contextMode: "hidden" } : row,
    ),
  }));
}
async function expectStopped(sent = 0) {
  const { default: i18next } = await import("@/lib/i18n");
  expect(mocks.send).toHaveBeenCalledTimes(sent);
  expect(events()).toEqual(["resume_ack", "closed"]);
  expect(notificationRequests().at(-1)).toMatchObject({ word: "abandoned" });
  expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(
    i18next.t("aiVisibility.unconfirmed"),
  );
  expect(
    mocks.add.mock.calls.filter(
      ([, role, content, options]) =>
        role === "assistant" && (content || options.metadata),
    ),
  ).toEqual([]);
}
const toolReply = (name = "list_chapters", input = {}) => ({
  blocks: [
    { type: "text", content: "途中" },
    { type: "tool_use", id: "read", name, input },
  ],
  stopReason: "tool_use",
});
function duringTool(change: () => void | Promise<void>) {
  mocks.send.mockResolvedValueOnce(toolReply());
  const tool = mocks.tool.getMockImplementation()!;
  mocks.tool.mockImplementationOnce(async (...args) => {
    await change();
    return tool(...args);
  });
}

const unrecordedContext = {
  ...preparedContext,
  injectionExposure: { items: [], unrecorded: true },
};
function mockProjectEntryIds(read: () => string[]) {
  mocks.readIds.mockImplementation((sql: string) =>
    sql.includes("codex_entries") &&
    sql.includes("project_id") &&
    !/\bin\s*\(/i.test(sql)
      ? read()
      : [],
  );
}

it.each(["空", "一部"])(
  "記録外の文：一覧が%sなら中断し、揃ってから再開できる",
  async (loaded) => {
    const { resume, interruptedStatus } = await setup();
    const { useCodexStore } = await import("@/features/codex/codexStore");
    const all = useCodexStore.getState().completionTargets;
    useCodexStore.setState({
      completionTargets: loaded === "空" ? [] : [target],
    });
    let ids = [target.id];
    mockProjectEntryIds(() => ids);
    mocks.prepare.mockImplementation(async () => {
      ids = [target.id, "other"];
      return unrecordedContext;
    });
    await resume!();
    await expectStopped();
    expect(injections()).toEqual([emptyCut]);
    expect(interruptedStatus!()).toEqual(status);

    useCodexStore.setState({ completionTargets: all });
    const { useAgentRunInterruptionStore } =
      await import("./agentRunInterruptionStore");
    const current = useAgentRunInterruptionStore.getState();
    await current.resume(current.selection!, status);
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.toast).toHaveBeenCalledOnce();
  },
);

it("記録外の文：保留後の組み直しでも一覧が足りなければ中断する", async () => {
  const { answer } = await waitForAnswer();
  mockProjectEntryIds(() => [target.id, "未読込"]);
  mocks.prepare.mockResolvedValue(unrecordedContext);
  await answer();
  expect(mocks.prepare).toHaveBeenCalledTimes(2);
  await expectStopped();
  expect(injections()).toEqual([emptyCut]);
});

it("記録外の文：作品の項目 ID を読めなければ中断する", async () => {
  const { resume } = await setup();
  mockProjectEntryIds(() => {
    throw new Error("項目未確認");
  });
  mocks.prepare.mockResolvedValue(unrecordedContext);
  await resume!();
  await expectStopped();
  expect(injections()).toEqual([emptyCut]);
});

it.each([
  ["記録外なしで一覧が一部", false, [target.id, "未読込"]],
  ["一覧が全部", true, [target.id, "other"]],
  ["DB が空", true, []],
] as const)("記録外の文：%sなら送る", async (_, unrecorded, ids) => {
  const { resume } = await setup();
  const read = vi.fn(() => [...ids]);
  mockProjectEntryIds(read);
  mocks.prepare.mockResolvedValue(
    unrecorded ? unrecordedContext : preparedContext,
  );
  await resume!();
  expect(mocks.send).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledTimes(unrecorded ? 1 : 0);
});

it("記録外の文：組み立て後に項目が増えても次の送信を続ける", async () => {
  const { resume } = await setup();
  const ids = [target.id];
  mockProjectEntryIds(() => ids);
  mocks.prepare.mockResolvedValue(unrecordedContext);
  duringTool(() => {
    ids.push("追加");
  });
  await resume!();
  expect(mocks.prepare).toHaveBeenCalledOnce();
  expect(mocks.send).toHaveBeenCalledTimes(2);
  expect(mocks.toast).not.toHaveBeenCalled();
});

it.each([
  "画面",
  "DB",
  "段階",
  "記録外",
  "保存中",
  "定義除外",
  "定義読込失敗",
  "行読込失敗",
])("初回の注入前に停止：%s", async (reason) => {
  const { resume } = await setup();
  let definitions = ["field"];
  mocks.readIds.mockImplementation((sql: string) => {
    if (sql.includes("codex_entries")) {
      if (reason === "行読込失敗") throw new Error("行未確認");
      return [target.id];
    }
    if (reason === "定義読込失敗") throw new Error("定義未確認");
    return definitions;
  });
  const { beginEntryExclusion } =
    await import("@/features/codex/entryExclusion");
  const end = reason === "保存中" ? beginEntryExclusion("other") : undefined;
  if (reason === "DB" || reason === "行読込失敗")
    mocks.visible.mockResolvedValue(visible([]));
  mocks.prepare.mockImplementation(async () => {
    if (reason === "画面" || reason === "記録外") await changeMode();
    if (reason === "段階") {
      const { usePhaseStore } = await import("@/features/codex/phaseStore");
      usePhaseStore.setState({ resolutionMode: "story" });
    }
    if (reason === "定義除外") definitions = [];
    if (reason === "記録外" || reason === "保存中")
      return {
        ...preparedContext,
        injectionExposure: { items: [], unrecorded: true },
      };
    return context("人物");
  });
  try {
    await resume!();
  } finally {
    end?.();
  }
  await expectStopped();
  expect(injections()).toEqual([emptyCut]);
  if (reason === "DB" || reason === "行読込失敗")
    expect(mocks.prepare).toHaveBeenCalledOnce();
});

it.each([
  "before_response",
  "batch_resume",
  "解除の要約",
  "定義削除",
  "組み立て中に追加",
  "claim 時からある定義",
])("次の親送信を止める：%s", async (reason) => {
  if (reason === "batch_resume" || reason === "claim 時からある定義")
    claimBatch(agentResumeBatch({ phase: "awaiting_response" }));
  const { resume } = await setup();
  let definitions = reason === "組み立て中に追加" ? [] : ["field"];
  mocks.readIds.mockImplementation(() => definitions);
  let summary = "解除文";
  mocks.visible.mockImplementation(async (ids) => visible(ids, summary));
  mocks.prepare.mockImplementation(async () => {
    definitions = ["field"];
    return context("人物");
  });
  duringTool(async () => {
    if (reason === "解除の要約") summary = "変更";
    else if (reason.endsWith("response") || reason === "batch_resume")
      await changeMode();
    else definitions = [];
  });
  await resume!();
  expect(mocks.tool).toHaveBeenCalledOnce();
  await expectStopped(1);
  expect(injections()).toEqual([{ ...emptyCut, items: [item] }]);
});

it.each([false, true])(
  "削除済みは一度だけ組み直す：古い画面 %s",
  async (stale) => {
    const { resume } = await setup();
    let attempts = 0;
    mocks.visible.mockResolvedValue(visible([]));
    mocks.prepare.mockImplementation(async () =>
      ++attempts <= (stale ? 2 : 1)
        ? context("削除済み")
        : context("新しい文", false),
    );
    await resume!();
    expect(mocks.prepare).toHaveBeenCalledTimes(2);
    expect(injections()).toEqual([emptyCut]);
    if (stale) await expectStopped();
    else {
      expect(mocks.send).toHaveBeenCalledOnce();
      expect(mocks.send.mock.calls[0]![0][0]).toEqual({
        role: "system",
        content: "新しい文",
      });
    }
  },
);

it.each([true, false])(
  "組み立て中に公開状態が変われば一度だけ取り直す：直前の公開 %s",
  async (before) => {
    const { resume } = await setup();
    let shown = before;
    mocks.visible.mockImplementation(async (ids) => visible(shown ? ids : []));
    mocks.readIds.mockImplementation((sql: string) =>
      sql.includes("codex_entries") ? [target.id] : [],
    );
    mocks.prepare.mockImplementation(async () => {
      const first = mocks.prepare.mock.calls.length === 1;
      shown = !before;
      return context(first ? "途中" : "確定", first || shown);
    });
    await resume!();
    expect(mocks.prepare).toHaveBeenCalledTimes(2);
    expect(injections()).toEqual([{ ...emptyCut, items: shown ? [item] : [] }]);
    expectDelivery(0, "確定");
  },
);

it.each([false, true])(
  "組み立て前後の要約が違えば一度だけ組み直す：再変化 %s",
  async (unstable) => {
    const { resume } = await setup();
    let summary = "最初";
    mocks.visible.mockImplementation(async (ids) =>
      visible(ids, ` ${summary} `),
    );
    mocks.prepare.mockImplementation(async () => {
      const value = context(summary);
      if (summary === "最初" || unstable) summary += "変更";
      return value;
    });
    await resume!();
    expect(mocks.prepare).toHaveBeenCalledTimes(2);
    expect(mocks.visible.mock.calls[0]).toEqual([
      [target.id, "other"],
      { projectId: "project", sceneId: "origin" },
    ]);
    if (unstable) {
      await expectStopped();
      expect(injections()).toEqual([emptyCut]);
      mocks.prepare.mockResolvedValue(context(summary));
      const { useAgentRunInterruptionStore } =
        await import("./agentRunInterruptionStore");
      const current = useAgentRunInterruptionStore.getState();
      expect(current.byConversation.get(current.selection!.key)).toEqual(
        status,
      );
      await current.resume(current.selection!, status);
    }
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.send.mock.calls[0]![0][0].content).toBe(summary);
  },
);

it("要約差による再試行の準備に失敗したら空の cut で中断する", async () => {
  claimBatch(agentResumeBatch({ phase: "awaiting_response" }));
  const { resume } = await setup();
  mocks.visible.mockResolvedValueOnce(visible([target.id], "変更前"));
  mocks.prepare
    .mockResolvedValueOnce(context("人物"))
    .mockRejectedValueOnce(new Error("再試行の読取り失敗"));
  await resume!();
  expect(mocks.prepare).toHaveBeenCalledTimes(2);
  await expectStopped();
  expect(injections()).toEqual([emptyCut]);
});

function nonSceneClaim(activeSceneId: string | null = "origin", batch = false) {
  if (batch) claimBatch(agentResumeBatch({ phase: "awaiting_response" }));
  const previous = claim;
  claim = () => {
    const result = previous() as typeof claimed;
    return {
      ...result,
      bundle: {
        ...result.bundle,
        turn: { ...result.bundle.turn, activeSceneId, effectiveSceneId: null },
      },
    };
  };
  mocks.prepare.mockResolvedValue(context("人物"));
  mocks.readIds.mockImplementation((sql: string) =>
    sql.includes("codex_entries") ? [target.id] : [],
  );
}

it.each([true, false])(
  "再開用の道具に合わせて図の指示を選ぶ（定義あり: %s）",
  async (available) => {
    mocks.figures = true;
    mocks.pages = true;
    const { resume, chat } = await setup();
    chat.setState({
      sessionAgentToolsSnapshot: [
        {
          name: available ? "show_figure" : "show_page",
          description: "道具",
          inputSchema: { type: "object", properties: {}, required: [] },
        },
      ],
    });
    await resume!();
    expect(mocks.prepare.mock.calls[0][0].showFigureAvailable).toBe(available);
    expect(mocks.prepare.mock.calls[0][0].showPageAvailable).toBe(!available);
  },
);

it("対象なしの再開では図にも控えの場面と最後の状態の判定を渡す", async () => {
  mocks.figures = true;
  nonSceneClaim();
  const { resume, chat } = await setup();
  chat.setState({ activeSceneId: "different", chatScope: "project" });
  await resume!();
  expect(mocks.prepare.mock.calls[0]?.[0].figureResumeAnchor).toEqual({
    anchorSceneId: "origin",
    checkLatest: true,
  });
  expect(mocks.send).toHaveBeenCalledOnce();
});

it.each([false, true])(
  "作品全体の照合は今の場面でなく控えの場面で送る（batch: %s）",
  async (batch) => {
    nonSceneClaim("origin", batch);
    const { resume, chat } = await setup();
    chat.setState({ activeSceneId: "different", chatScope: "project" });
    mocks.visible.mockImplementation(async (ids, scope) =>
      visible(scope.sceneId === "origin" ? ids : [], "人物"),
    );
    await resume!();
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.session).toHaveBeenCalledWith("session", "project");
    expect(mocks.visible.mock.calls.length).toBeGreaterThanOrEqual(4);
    for (const [, scope] of mocks.visible.mock.calls)
      expect(scope).toEqual({ projectId: "project", sceneId: "origin" });
  },
);

it.each([
  "latest 非公開",
  "latest 読込失敗",
  "行なし",
  "行読込失敗",
  "複数の対象",
])("作品全体の照合：%s なら空の注入で中断する", async (reason) => {
  nonSceneClaim();
  const { resume } = await setup();
  if (reason === "latest 非公開")
    mocks.latest.mockResolvedValue(new Set([target.id]));
  if (reason === "latest 読込失敗")
    mocks.latest.mockRejectedValue(new Error("読込失敗"));
  if (reason === "行なし") mocks.session.mockResolvedValue(null);
  if (reason === "行読込失敗")
    mocks.session.mockRejectedValue(new Error("読込失敗"));
  if (reason === "複数の対象")
    mocks.session.mockResolvedValue({
      nodeId: "chapter",
      codexAnchorId: target.id,
    });
  await resume!();
  await expectStopped();
  expect(injections()).toEqual([emptyCut]);
});

it.each(["章", "スニペット", "章の注視", "場面", "控えなし"])(
  "再開の照合：%s では latest を読まない",
  async (kind) => {
    if (kind === "場面") {
      claim = () => ({
        ...claimed,
        bundle: {
          ...claimed.bundle,
          turn: { ...claimed.bundle.turn, activeSceneId: "another" },
        },
      });
    } else nonSceneClaim(kind === "控えなし" ? null : "origin");
    const { resume, chat } = await setup();
    if (kind === "章の注視")
      chat.setState({
        threadFocusOverride: { threadId: "thread", title: "注視" },
      });
    mocks.prepare.mockResolvedValue(context("人物"));
    mocks.session.mockResolvedValue(
      kind === "スニペット"
        ? { snippetAnchorId: "snippet" }
        : { nodeId: "chapter" },
    );
    mocks.latest.mockResolvedValue(new Set([target.id]));
    await resume!();
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.latest).not.toHaveBeenCalled();
    if (kind === "場面" || kind === "控えなし")
      expect(mocks.session).not.toHaveBeenCalled();
    expect(mocks.visible).toHaveBeenCalledWith([target.id], {
      projectId: "project",
      sceneId: kind === "控えなし" ? null : "origin",
    });
  },
);

it.each(["控え", "latest"])(
  "作品全体の照合：組み立て後に%sで非公開なら次の送信を止める",
  async (kind) => {
    nonSceneClaim();
    const { resume } = await setup();
    duringTool(() => {
      if (kind === "控え") mocks.visible.mockResolvedValue(visible([]));
      else mocks.latest.mockResolvedValue(new Set([target.id]));
    });
    await resume!();
    await expectStopped(1);
  },
);

it("Codex scope の latest で入っても照合は場面なしなら base", async () => {
  const { resume, chat } = await setup();
  chat.setState({ chatScope: "codex", scopeAnchorId: target.id });
  nonSceneClaim();
  mocks.session.mockResolvedValue({
    id: "session",
    projectId: "project",
    codexAnchorId: target.id,
  });
  mocks.prepare.mockResolvedValue(context("latest"));
  mocks.visible.mockResolvedValue(visible([]));
  mocks.readIds.mockReturnValue([target.id]);
  await resume!();
  expect(mocks.visible).toHaveBeenCalledWith([target.id], {
    projectId: "project",
    sceneId: null,
  });
  await expectStopped();
  expect(mocks.latest).not.toHaveBeenCalled();
});

it.each(["遅延", "拒否", "例外"])(
  "空の cut の%sでも closed より先に一度だけ通知する",
  async (mode) => {
    const { resume } = await setup();
    const wait = deferred<{ status: string }>();
    mocks.prepare.mockImplementation(async () => {
      await changeMode();
      return context("人物");
    });
    mocks.cut.mockImplementationOnce(() => wait.promise);
    const task = resume!();
    await vi.waitFor(() => expect(mocks.cut).toHaveBeenCalledOnce());
    expect(events()).toEqual(["resume_ack"]);
    if (mode === "例外") wait.reject(new Error("IPC"));
    else wait.resolve({ status: mode === "拒否" ? "unrecorded" : "recorded" });
    await task;
    await expectStopped();
    expect(injections()).toEqual([emptyCut]);
  },
);

it("本 cut 後、IPC 直前の印の変更では空の cut を足さない", async () => {
  const { resume } = await setup();
  mocks.prepare.mockResolvedValue(context("人物"));
  mocks.send.mockImplementationOnce(async (...args) => {
    await changeMode();
    if (args[17]?.() === false) throw new Error("send-authority-lost");
    return reply;
  });
  await resume!();
  await expectStopped(1);
  expect(injections()).toEqual([{ ...emptyCut, items: [item] }]);
});

it.each(["injection", "tool_result", "counters", "変更なし"])(
  "保留なし：%s が未記録でも後続の cut と送信を続ける",
  async (kind) => {
    const { resume } = await setup();
    mocks.prepare.mockResolvedValue(context("人物"));
    mocks.cut.mockImplementation(async (cut) => ({
      status: cut.kind === kind ? "unrecorded" : "recorded",
    }));
    duringTool(async () => {
      const { useCodexStore } = await import("@/features/codex/codexStore");
      useCodexStore.setState({
        completionTargets: [
          target,
          { ...target, id: "other", name: "改名" },
          { ...target, id: "追加" },
        ],
      });
    });
    await resume!();
    expect(mocks.prepare).toHaveBeenCalledOnce();
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(checkpointRequests().map(({ cut }) => cut.kind)).toEqual([
      "injection",
      "tool_result",
      "counters",
    ]);
    expect(events()).toEqual(["resume_ack", "finalizing", "finalized"]);
    expect(notificationRequests()[1]).toMatchObject({ word: "completed" });
    expect(mocks.toast).not.toHaveBeenCalled();
  },
);

const ask = {
  id: "ask",
  name: "ask_user",
  input: { questions: [{ question: "質問" }] },
};
const research = {
  id: "research",
  name: "run_research",
  input: { task: "調査" },
};
const update = {
  id: "update",
  name: "update_codex_entry",
  input: { id: target.id, name: "変更後" },
};
function pending(...tools: AgentRunResumeBatch["turns"][number]["toolUses"]) {
  const batch = agentResumeBatch();
  batch.turns[0]!.toolUses.push(...tools);
  claimBatch(batch);
}
async function waitForAnswer(approval = false, child = false) {
  pending(approval ? update : ask, ...(child ? [research] : []));
  const decision = deferred<{ kind: string }>();
  mocks.approvalEnabled = approval;
  const invoke = mocks.invoke.getMockImplementation()!;
  mocks.invoke.mockImplementation(async (command, request) =>
    command === AGENT_APPROVAL_BEGIN_COMMAND
      ? decision.promise
      : invoke(command, request),
  );
  const { resume, chat, question, runtime } = await setup();
  const task = resume!();
  await vi.waitFor(() => {
    expect(
      approval
        ? mocks.invoke.mock.calls.some(
            ([cmd]) => cmd === AGENT_APPROVAL_BEGIN_COMMAND,
          )
        : chat.getState().pendingUserQuestionBySession.has("session"),
    ).toBe(true);
    expect(injections()).toHaveLength(1);
  }, STATE_WAIT);
  expect(mocks.prepare).toHaveBeenCalledOnce();
  expect(mocks.send).not.toHaveBeenCalled();
  return {
    chat,
    runtime,
    task,
    answer: () => {
      if (approval) decision.resolve({ kind: "rejected" });
      else
        question.resolve("session", {
          toolCallId: ask.id,
          name: ask.name,
          content: { answers: ["答え"] },
          summary: "回答",
          tokensUsed: 1,
        });
      return task;
    },
  };
}
function expectDelivery(index: number, value: string, cache = true) {
  const [msgs, , audit, , segments, , , tail] = mocks.send.mock.calls[index]!;
  expect(msgs.filter((m: ChatMessage) => m.role === "system")).toEqual(
    value ? [{ role: "system", content: value }] : [],
  );
  expect(segments).toEqual(cache && value ? [`固定:${value}`] : undefined);
  expect(tail).toBe(cache && value ? `末尾:${value}` : undefined);
  expect(audit.operationId).toBe(notificationRequests()[0]!.operationId);
}

const resumeContextSettings = {
  inputPinnedEntryIds: ["pin"],
  sessionStableCodexIds: ["stable"],
  sessionStableContextInitialized: true,
  includeMapBoard: false,
  mapBoardId: null,
};
const otherContextSettings = {
  inputPinnedEntryIds: [],
  sessionStableCodexIds: [],
  sessionStableContextInitialized: false,
  includeMapBoard: true,
  mapBoardId: "other-map",
};

it("再開の送信直前の確認中に会話を移ったら、画面操作の道具を提示せず実行もしない", async () => {
  const { resume, chat } = await setup();
  const context = await import("./chatAgentResumeContext");
  const prepare = context.prepareResumeContext;
  const spy = vi
    .spyOn(context, "prepareResumeContext")
    .mockImplementationOnce(async (...args) => {
      const result = await prepare(...args);
      return {
        ...result,
        confirm: async () => {
          const allow = await result.confirm();
          chat.setState({
            activeSessionId: "other",
            isStreaming: false,
            messages: [],
          });
          return allow;
        },
      };
    });
  const tools = ["get_scene", "run_app_command", "apply_layout_preset"].map(
    (name) => ({
      name,
      description: name,
      inputSchema: { type: "object" as const, properties: {}, required: [] },
    }),
  );
  chat.setState({ sessionAgentToolsSnapshot: tools });
  resumeTools(["run_app_command", "apply_layout_preset"]);
  try {
    await resume!();
  } finally {
    spy.mockRestore();
  }
  expect(mocks.send.mock.calls[0]?.[1]).toEqual([tools[0]]);
  expect(mocks.tool).not.toHaveBeenCalled();
  expect(storedReply().content).toBe("続き");
  expect(chat.getState().messages).toEqual([]);
});

it("再開後に別会話へ移っても開始時の除外と本文設定で送る", async () => {
  const { resume, chat } = await setup();
  chat.setState({
    ...resumeContextSettings,
    excludedAutoEntryIds: ["exclude"],
    includeBodies: false,
  });
  const load = deferred<void>();
  mocks.list.mockImplementationOnce(async () => {
    await load.promise;
    return db;
  });
  mocks.prepare.mockImplementationOnce(async (input) => ({
    ...preparedContext,
    prompt: `${input.excludedAutoEntryIds.join()}:${input.includeBodies}`,
  }));
  const task = resume!();
  await vi.waitFor(() => expect(mocks.list).toHaveBeenCalled());
  expect(chat.getState().isStreaming).toBe(true);
  chat.setState({
    activeSessionId: "other",
    chatScope: "project",
    messages: [],
    ...otherContextSettings,
    excludedAutoEntryIds: [],
    includeBodies: true,
  });
  load.resolve();
  await task;
  expect(mocks.prepare.mock.calls[0][0]).toMatchObject(resumeContextSettings);
  expect(mocks.send.mock.calls[0]?.[0][0]).toEqual({
    role: "system",
    content: "exclude:false",
  });
  expect(chat.getState().messages).toEqual([]);
});

it("再開の質問待ちで別会話の地図を選び固定項目が消えても、回答後は開始時の文脈で送る", async () => {
  pending(ask);
  const { resume, chat } = await setup();
  chat.setState(resumeContextSettings);
  mocks.prepare.mockImplementation(async (input) =>
    context(
      input.includeMapBoard
        ? input.mapBoardId
        : input.sessionStableCodexIds.join(),
    ),
  );
  const task = resume!();
  await vi.waitFor(() =>
    expect(chat.getState().pendingUserQuestionBySession.has("session")).toBe(
      true,
    ),
  );
  chat.setState({ activeSessionId: "other", ...otherContextSettings });
  chat.setState({ activeSessionId: "session" });
  chat.getState().resolveUserQuestion({
    answers: [{ questionIndex: 0, question: "質問", text: "答え" }],
  });
  await task;
  expect(mocks.prepare).toHaveBeenCalledTimes(2);
  expect(mocks.prepare.mock.calls[1][0]).toMatchObject(resumeContextSettings);
  expectDelivery(0, "stable");
});

it("再開の質問待ちに別会話へ移って戻る前後で外した項目をどちらも送らない", async () => {
  mocks.prepare.mockImplementation(async ({ excludedAutoEntryIds }) =>
    context(
      ["E1", "E2", "残す"]
        .filter((id) => !excludedAutoEntryIds.includes(id))
        .join("/"),
      false,
    ),
  );
  const { chat, runtime, answer } = await waitForAnswer();
  const { createChatSessionStoreActions } =
    await import("./chatSessionStoreActions");
  const { projectTurnSelection } = await import("./chatTurnView");
  const { selectSession } = createChatSessionStoreActions({
    get: chat.getState,
    set: projectTurnSelection(chat.setState, runtime.coordinator.current),
    repository: {
      ...(await import("@/features/chat/chatApi")),
      addSystemMessage: vi.fn(),
      archiveSessionThread: vi.fn(),
    },
    runtime: {
      activeTurn: runtime.coordinator.current,
      snapshotAgentTools: () => null,
      resetRecallPromote: vi.fn(),
      hasPendingCompletedTurnPersistence: () => false,
      translate: (key) => key,
      notifyError: vi.fn(),
      reportError: vi.fn(),
      reportWarning: vi.fn(),
    },
  });
  mocks.session.mockImplementation(async (id) => ({
    id,
    projectId: "project",
    nodeId: "scene",
  }));
  mocks.list.mockResolvedValueOnce([]);
  mocks.summaries.mockResolvedValue([]);
  chat.setState({ excludedAutoEntryIds: ["E1"] });
  await selectSession("other");
  expect(chat.getState().activeSessionId).toBe("other");
  await selectSession("session");
  expect(chat.getState()).toMatchObject({
    activeSessionId: "session",
    excludedAutoEntryIds: [],
  });
  chat.setState({ excludedAutoEntryIds: ["E2"] });
  await answer();
  expect(mocks.send).toHaveBeenCalledOnce();
  expectDelivery(0, "残す");
});

it.each(["session", "other"])(
  "回答後の送信は再開時と待ちの間の狭い選択だけを使う（表示: %s）",
  async (activeSessionId) => {
    pending(ask);
    const { resume, chat, question } = await setup();
    chat.setState({
      inputPinnedEntryIds: ["pin", "removed"],
      excludedAutoEntryIds: ["before", "both"],
      sessionStableCodexIds: ["stable", "removed"],
      sessionStableContextInitialized: true,
      includeBodies: true,
      includeMapBoard: true,
      mapBoardId: "map",
    });
    const task = resume!();
    await vi.waitFor(() =>
      expect(chat.getState().pendingUserQuestionBySession.has("session")).toBe(
        true,
      ),
    );
    expect(chat.getState().isStreaming).toBe(true);
    chat.setState({
      inputPinnedEntryIds: ["pin", "added"],
      excludedAutoEntryIds: ["both", "now"],
      sessionStableCodexIds: ["stable", "added"],
      includeBodies: false,
      mapBoardId: "another",
    });
    if (activeSessionId === "other")
      chat.setState({
        activeSessionId,
        ...otherContextSettings,
        excludedAutoEntryIds: ["other-exclusion"],
        includeBodies: true,
      });
    question.resolve("session", {
      toolCallId: ask.id,
      name: ask.name,
      content: { answers: ["答え"] },
      summary: "回答",
      tokensUsed: 1,
    });
    await task;
    expect(mocks.prepare.mock.calls[1]![0]).toMatchObject({
      inputPinnedEntryIds: ["pin"],
      excludedAutoEntryIds: ["before", "both", "now"],
      sessionStableCodexIds: ["stable"],
      sessionStableContextInitialized: true,
      includeBodies: false,
      includeMapBoard: false,
      mapBoardId: null,
    });
    expect(mocks.send).toHaveBeenCalledOnce();
  },
);

it("作品の会話で場面を移っても再開した質問に答えて保存・表示できる", async () => {
  pending(ask);
  nonSceneClaim();
  const { resume, chat } = await setup();
  chat.setState({ chatScope: "project" });
  const task = resume!();
  await vi.waitFor(() =>
    expect(chat.getState().pendingUserQuestionBySession.has("session")).toBe(
      true,
    ),
  );
  expect(chat.getState().isStreaming).toBe(true);
  chat.setState({ activeSceneId: "next" });
  chat.getState().resolveUserQuestion({
    answers: [{ questionIndex: 0, question: "質問", text: "答え" }],
  });
  await task;
  expect(mocks.send).toHaveBeenCalledOnce();
  expect(storedReply().content).toContain("続き");
  expect(
    chat.getState().messages.find(({ id }) => id === assistant.id)?.content,
  ).toBe(storedReply().content);
});

it("再開中は表示を切り替えても質問が残り、元の会話の回答で続く", async () => {
  const { chat, runtime, task } = await waitForAnswer();
  const turn = runtime.coordinator.current("session")!;
  expect(chat.getState().isStreaming).toBe(true);
  chat.setState({
    activeSessionId: "other",
    activeSceneId: "other-scene",
    chatScope: "project",
    messages: [],
  });
  const { useAiSettingsStore } = await import("@/features/chat/store");
  useAiSettingsStore.setState({ chatModelOverride: null });
  expect(turn.aborted).toBe(false);
  expect(chat.getState().pendingUserQuestionBySession.has("session")).toBe(
    true,
  );
  chat.setState({
    activeSessionId: "session",
    activeSceneId: "scene",
    chatScope: "scene",
    messages: originalRows(),
  });
  chat.getState().dismissUserQuestion();
  await task;
  expect(turn.aborted).toBe(false);
  expect(mocks.send).toHaveBeenCalledOnce();
  expect(chat.getState().pendingUserQuestionBySession.size).toBe(0);
  for (const messages of [chat.getState().messages, db]) {
    expect(messages.find(({ id }) => id === user.id)?.content).toBe(
      user.content,
    );
    expect(messages.find(({ id }) => id === assistant.id)?.content).toContain(
      "続き",
    );
  }
});

it.each(["session", "other"])(
  "再開中に権限を失うと回答待ちを解決して回を止める（表示: %s）",
  async (activeSessionId) => {
    const { chat, runtime, task } = await waitForAnswer();
    const turn = runtime.coordinator.current("session");
    chat.setState({ activeSessionId });
    expect(turn?.aborted).toBe(false);
    mocks.restricted = true;
    const { useAiSettingsStore } = await import("@/features/chat/store");
    useAiSettingsStore.setState({ chatModelOverride: null });

    expect(turn?.aborted).toBe(true);
    expect(chat.getState().pendingUserQuestionBySession.size).toBe(0);
    await task;
    expect(runtime.coordinator.current("session")).toBeNull();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(events()).toEqual(["resume_ack", "closed"]);
  },
);

it("再開の注入：保留中に非公開にした項目はどちらの通知にも載せない", async () => {
  mocks.prepare.mockResolvedValueOnce(context("人物"));
  const { answer } = await waitForAnswer();
  await changeMode();
  mocks.prepare.mockResolvedValueOnce(context("組み直し", false));
  await answer();
  expectDelivery(0, "組み直し");
  expect(injections()).toEqual([emptyCut, emptyCut]);
});

it("再開の注入：組み直しが失敗したら空の通知だけで送信しない", async () => {
  mocks.prepare.mockResolvedValueOnce(context("人物"));
  const { answer } = await waitForAnswer();
  mocks.prepare.mockRejectedValueOnce(new Error("準備失敗"));
  await answer();
  await expectStopped();
  expect(injections()).toEqual([emptyCut]);
});

it("再開の注入：保留前の未記録を組み直しに引き継がない", async () => {
  mocks.prepare.mockResolvedValueOnce({
    ...preparedContext,
    injectionExposure: { items: [], unrecorded: true },
  });
  const { answer } = await waitForAnswer();
  await answer();
  expect(mocks.send).toHaveBeenCalledOnce();
  expect(injections()).toEqual([emptyCut, emptyCut]);
});

it.each(["batch なし", "awaiting_response"])(
  "再開の注入：保留なしなら最初の項目を記録する（%s）",
  async (phase) => {
    if (phase === "awaiting_response") claimBatch(agentResumeBatch({ phase }));
    mocks.prepare.mockResolvedValue(context("人物"));
    const { resume } = await setup();
    await resume!();
    expectDelivery(0, "人物");
    expect(injections()).toEqual([{ ...emptyCut, items: [item] }]);
  },
);

it("再開の注入：保留前に露出がなければ組み直しだけを通知する", async () => {
  pending({ id: "read", name: "list_chapters", input: {} });
  mocks.prepare
    .mockResolvedValueOnce({ ...preparedContext, injectionExposure: undefined })
    .mockResolvedValueOnce(context("人物"));
  const { resume } = await setup();
  await resume!();
  expectDelivery(0, "人物");
  expect(injections()).toEqual([{ ...emptyCut, items: [item] }]);
});

it("再開の注入：項目が同じでも組み直しの保存を確認してから親に送る", async () => {
  mocks.prepare.mockResolvedValue(context("人物"));
  const { answer } = await waitForAnswer();
  const wait = deferred<{ status: string }>();
  mocks.cut.mockImplementation(async (cut) =>
    cut.kind === "injection" ? wait.promise : { status: "recorded" },
  );
  const task = answer();
  await vi.waitFor(() => expect(injections()).toHaveLength(2));
  expect(mocks.send).not.toHaveBeenCalled();
  wait.resolve({ status: "recorded" });
  await task;
  expect(injections()[1]).toEqual({ ...emptyCut, items: [item] });
  expectDelivery(0, "人物");
});

const changes = [
  "Codex",
  "メモ",
  "付箋変更",
  "付箋削除",
  "付箋ピン解除",
  "場面変更",
  "場面削除",
  "定義除外",
  "DBだけ非公開",
  "変更なし",
];
it.each(
  changes.flatMap((change) =>
    [false, true].map((approval) => ({ change, approval })),
  ),
)(
  "保留後の組み直し：$change（承認=$approval）",
  async ({ change, approval }) => {
    const source = {
      codex: true,
      noteMode: "always",
      sticky: "旧付箋",
      pinned: true,
      scene: "旧場面",
      include: true,
    };
    const text = () =>
      [
        source.codex && "人物",
        source.noteMode !== "hidden" && "メモ",
        source.pinned && source.sticky,
        source.scene,
        source.include && "欄",
      ]
        .filter(Boolean)
        .join("/");
    mocks.prepare.mockImplementation(async () => context(text(), source.codex));
    mocks.visible.mockImplementation(async (ids) =>
      visible(source.codex ? ids : []),
    );
    mocks.readIds.mockImplementation((sql: string) =>
      sql.includes("codex_entries")
        ? [target.id]
        : source.include
          ? ["field"]
          : [],
    );
    const { chat, answer } = await waitForAnswer(approval);
    chat.setState({
      ...resumeContextSettings,
      excludedAutoEntryIds: ["exclude"],
      includeBodies: true,
      includeMapBoard: true,
      mapBoardId: "map",
    });
    switch (change) {
      case "Codex":
        await changeMode();
        source.codex = false;
        break;
      case "DBだけ非公開":
        source.codex = false;
        break;
      case "メモ":
        source.noteMode = "hidden";
        break;
      case "付箋変更":
        source.sticky = "新付箋";
        break;
      case "付箋削除":
        source.sticky = "";
        break;
      case "付箋ピン解除":
        source.pinned = false;
        break;
      case "場面変更":
        source.scene = "新場面";
        break;
      case "場面削除":
        source.scene = "";
        break;
      case "定義除外":
        source.include = false;
        break;
    }
    await answer();
    expect(mocks.send).toHaveBeenCalledOnce();
    expectDelivery(0, text());
    expect(mocks.prepare).toHaveBeenCalledTimes(2);
    // 除外は追加し、固定項目・本文・地図は増やさない。
    expect(mocks.prepare.mock.calls[1]![0]).toMatchObject({
      inputPinnedEntryIds: [],
      excludedAutoEntryIds: ["exclude"],
      sessionStableCodexIds: [],
      sessionStableContextInitialized: true,
      includeBodies: false,
      includeMapBoard: false,
      mapBoardId: null,
    });
    expect(injections()).toEqual([
      emptyCut,
      { ...emptyCut, items: source.codex ? [item] : [] },
    ]);
    expect(mocks.usage).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          inputTokenDrift: expect.objectContaining({
            contextPlanDigest: `digest:${text()}`,
          }),
        }),
      }),
    );
  },
);

it("保留ありでも最初の注入の未記録は待ちを妨げず、組み直しの注入だけ確認する", async () => {
  mocks.cut.mockResolvedValueOnce({ status: "unrecorded" });
  const { answer } = await waitForAnswer();
  await answer();
  expect(injections()).toEqual([emptyCut, emptyCut]);
  expect(mocks.send).toHaveBeenCalledOnce();
  expect(events()).toEqual(["resume_ack", "finalizing", "finalized"]);
  expect(notificationRequests()[1]).toMatchObject({ word: "completed" });
  expect(mocks.toast).not.toHaveBeenCalled();
});

it.each(["plain", "cache", "空から追加", "空へ削除"])(
  "組み直した system を次の親送信にも使う：%s",
  async (delivery) => {
    let value = delivery === "空から追加" ? "" : "以前";
    const cache = delivery !== "plain";
    mocks.prepare.mockImplementation(async () => ({
      ...context(value, value === "以前"),
      ...(!cache && { cacheSegments: undefined, volatileTail: undefined }),
    }));
    const { answer } = await waitForAnswer();
    value = delivery === "空へ削除" ? "" : "最新";
    mocks.send.mockResolvedValueOnce(
      toolReply("get_codex_entry", { id: target.id }),
    );
    await answer();
    expect(mocks.tool).toHaveBeenCalledOnce();
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expectDelivery(0, value, cache);
    expectDelivery(1, value, cache);
    expect(mocks.prepare).toHaveBeenCalledTimes(2);
  },
);

it("組み直した後の二度目の待ちで非公開なら次の親は送らない", async () => {
  mocks.prepare.mockResolvedValue(context("人物"));
  const { answer } = await waitForAnswer();
  duringTool(changeMode);
  await answer();
  await expectStopped(1);
  expect(injections()).toHaveLength(2);
});

it("調査の照合で止まった後は同じ batch の次の道具も実行しない", async () => {
  const { resume } = await setup();
  mocks.prepare.mockResolvedValue(context("人物"));
  mocks.send.mockImplementationOnce(async () => {
    await changeMode();
    return {
      stopReason: "tool_use",
      blocks: [
        { type: "tool_use", ...research },
        { type: "tool_use", id: "next", name: "list_chapters", input: {} },
      ],
    };
  });
  await resume!();
  await expectStopped(1);
  expect(mocks.tool).not.toHaveBeenCalled();
});

it.each(["非公開", "子だけ読み失敗"])(
  "待ちの後の調査で停止を保持：%s",
  async (reason) => {
    mocks.prepare.mockResolvedValue(context("人物"));
    const { answer } = await waitForAnswer(false, true);
    if (reason === "非公開") await changeMode();
    else mocks.visible.mockResolvedValueOnce(visible([]));
    await answer();
    await expectStopped();
    expect(mocks.prepare).toHaveBeenCalledOnce();
    expect(checkpointRequests().map(({ cut }) => cut)).toContainEqual(
      expect.objectContaining({
        kind: "tool_result",
        toolUseId: research.id,
        isError: true,
      }),
    );
  },
);

it.each([
  "組み立て例外",
  "露出なし",
  "unrecorded",
  "IPC例外",
  "時間切れ",
  "照合不一致",
  "遅延",
])("組み直しの保存確認：%s", async (mode) => {
  mocks.prepare.mockResolvedValue(context("最初"));
  const { answer } = await waitForAnswer();
  mocks.prepare.mockImplementation(async () => {
    if (mode === "組み立て例外") throw new Error("準備失敗");
    if (mode === "照合不一致") await changeMode();
    if (mode === "露出なし")
      return { ...preparedContext, injectionExposure: undefined };
    return context("二つ目");
  });
  const wait = deferred<{ status: string }>();
  mocks.cut.mockImplementation(async (cut) => {
    if (cut.kind !== "injection") return { status: "recorded" };
    if (mode === "IPC例外") throw new Error("IPC");
    if (mode === "時間切れ" || mode === "遅延") return wait.promise;
    return { status: mode === "unrecorded" ? mode : "recorded" };
  });
  const task = answer();
  if (mode === "遅延") {
    await vi.waitFor(() => expect(injections()).toHaveLength(2));
    expect(mocks.send).not.toHaveBeenCalled();
    wait.resolve({ status: "recorded" });
    await task;
    expectDelivery(0, "二つ目");
    return;
  }
  await task;
  await expectStopped();
  const [first, ...rebuilt] = injections();
  expect(first).toEqual(emptyCut);
  expect(rebuilt.every((cut) => cut.items.length === 1)).toBe(true);
});

it("承認した更新と定義の改名・追加・除外済みの定義変更では送信を続ける", async () => {
  mocks.approvalEnabled = true;
  const { resume } = await setup();
  const invoke = mocks.invoke.getMockImplementation()!;
  mocks.invoke.mockImplementation(async (cmd, request) =>
    cmd === AGENT_APPROVAL_BEGIN_COMMAND
      ? {
          kind: "approved",
          interactionId: "approval",
          grant: {
            executionId: request.executionId,
            chatMessageId: assistant.id,
            capability: "cap",
            mainOwnedProvenanceId: "origin",
          },
        }
      : invoke(cmd, request),
  );
  mocks.prepare.mockResolvedValue(context("人物"));
  const definitions = [
    { id: "field", name: "欄", include: true },
    { id: "other", name: "除外", include: false },
  ];
  mocks.readIds.mockImplementation(() =>
    definitions.filter((d) => d.include).map((d) => d.id),
  );
  mocks.send.mockResolvedValueOnce(toolReply(update.name, update.input));
  const tool = mocks.tool.getMockImplementation()!;
  mocks.tool.mockImplementationOnce(async (...args) => {
    const { useCodexStore } = await import("@/features/codex/codexStore");
    useCodexStore.setState((state) => ({
      completionTargets: state.completionTargets.map((row) => ({
        ...row,
        name: "変更後",
      })),
    }));
    definitions.forEach((d) => (d.name += "変更"));
    definitions.push({ id: "added", name: "追加", include: true });
    return tool(...args);
  });
  await resume!();
  expect(mocks.tool).toHaveBeenCalledOnce();
  expect(mocks.send).toHaveBeenCalledTimes(2);
  expect(events()).toEqual(["resume_ack", "finalizing", "finalized"]);
});

// ツール実行部は起動時に読まないので、再開の module を最初に読む時間（試験の待ちの 1 秒を
// 超えうる）を、試験の前に済ませる。
beforeAll(async () => {
  await import("./chatAgentResumeStoreActions");
}, 120_000);
