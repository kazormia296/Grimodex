import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentApprovalBeginResult } from "@/../electron/shared/agentApprovalWire";
import { getPendingAgentApproval } from "@/application/chat/agentApprovalRegistry";
import { useSettingsStore } from "@/features/settings/settingsStore";

const { notify, checkpoint, executeTool, loadToolExecutors } = vi.hoisted(
  () => ({
    notify: vi.fn<typeof import("@/lib/agentRunNotifyApi").notifyAgentRun>(),
    checkpoint: vi.fn<(request: unknown) => Promise<unknown>>(),
    executeTool:
      vi.fn<typeof import("@/features/chat/agent/toolExecutors").executeTool>(),
    loadToolExecutors: vi.fn<() => Promise<unknown>>(),
  }),
);
vi.mock("./agentRunNotifyAvailability", () => ({
  AGENT_RUN_NOTIFY_ENABLED: true,
}));
vi.mock("@/lib/agentRunNotifyApi", async (original) => ({
  ...(await original<typeof import("@/lib/agentRunNotifyApi")>()),
  notifyAgentRun: notify,
}));
vi.mock("@/lib/tauri", async (original) => {
  const actual = await original<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    invoke: (...args: Parameters<typeof actual.invoke>) => {
      if (args[0] === "agent_run_checkpoint") return checkpoint(args[1]);
      if (args[0] === "agent_run_interrupted_status")
        return Promise.resolve({ status: "none" });
      return actual.invoke(...args);
    },
  };
});
vi.mock("@/features/chat/agent/toolExecutors", async (original) => ({
  ...(await original<typeof import("@/features/chat/agent/toolExecutors")>()),
  executeTool,
}));
vi.mock("@/features/chat/agent/toolExecutorsLazy", async (original) => ({
  ...(await original<
    typeof import("@/features/chat/agent/toolExecutorsLazy")
  >()),
  loadToolExecutors,
}));
vi.mock("@/features/project/api", async (original) => ({
  ...(await original<typeof import("@/features/project/api")>()),
  getProject: async () => ({ id: "project", title: "作品", language: "ja" }),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: async () => {},
}));
// 英語の指示文の未読込だけを、この試験の中で作る（読込は試験の準備で済んでいる）。
const englishPrompts = vi.hoisted(() => ({ unloaded: false }));
vi.mock("@/prompts/index", async (original) => {
  const actual = await original<typeof import("@/prompts/index")>();
  return {
    ...actual,
    englishPromptsPending: (lang: string) =>
      englishPrompts.unloaded
        ? lang === "en"
        : actual.englishPromptsPending(lang),
  };
});

const begin =
  vi.fn<typeof import("@/lib/agentApprovalApi").beginAgentApproval>();
const getAgentApproval =
  vi.fn<typeof import("@/lib/agentApprovalApi").getAgentApproval>();
const onChanged =
  vi.fn<typeof import("@/lib/agentApprovalApi").onAgentApprovalChanged>();
vi.doMock("@/application/chat/agentApprovalAvailability", () => ({
  AGENT_APPROVAL_ENABLED: true,
}));
vi.doMock("@/lib/agentApprovalApi", () => ({
  beginAgentApproval: begin,
  getAgentApproval,
  onAgentApprovalChanged: onChanged,
}));

const runtimeModule = await import("./chatTurnRuntime");
const createRuntime = vi.spyOn(runtimeModule, "createChatTurnRuntime");
const { useChatStore } = await import("@/features/chat/chatStore");
const runtime = createRuntime.mock.results[0]!.value;
createRuntime.mockRestore();
const { chatContextPreparationComposition } =
  await import("@/application/composition/chatContextPreparationComposition");
const agentLoop = await import("@/features/chat/agent/runAgentLoopLazy");
const chatApi = await import("@/features/chat/chatApi");
const { sendableHistory } = await import("./chatAssistantRowReservation");
const { DEFAULT_AI_SETTINGS, useAiSettingsStore } =
  await import("@/features/chat/store");
const { useTreeStore } = await import("@/features/tree/treeStore");
const { setCurrentWorkspaceIdentity } =
  await import("@/runtime/workspaceIdentity");
const runWiring = await import("./agentRunTurnWiring");
const { registerChatContextPreparation } =
  await import("./chatContextPreparation");
const { pendingCompletedTurnPersistence } =
  await import("./pendingCompletedTurnPersistence");
// 最初の送信で初めて読むものを先に読んでおく。読まずに始めると、承認待ちを
// 待つ時間（既定 1 秒）に読み込みが入り、遅い runner で超える。
const { ensureTokenizer } = await import("@/features/chat/contextBuilder");
await Promise.all([
  ensureTokenizer(),
  import("./chatTurnMastraEngine"),
  import("@/lib/mastraAgentTurn"),
  import("./mastraAgentTurnResponder"),
  import("@/features/ai-audit/executionRegistry"),
  import("./mastraTurnAuthorityWatcher"),
  import("@/features/chat/agent/agentLoop"),
  import("./agentApprovalGate"),
]);
const session = {
  id: "session",
  projectId: "project",
  nodeId: "scene",
  codexAnchorId: null,
  snippetAnchorId: null,
  title: "会話",
  titleManual: 1,
  model: "local-test-model",
  createdAt: "2026-12-03T00:00:00.000Z",
  updatedAt: "2026-12-03T00:00:00.000Z",
};
const textBeforeApproval = "人物の設定を確認しました。";
const toolCall = {
  type: "tool_use",
  id: "tool",
  name: "update_codex_entry",
  input: { id: "entry", summary: "新しい人物設定" },
} as const;

beforeEach(() => {
  vi.clearAllMocks();
  begin.mockReset();
  getAgentApproval.mockReset().mockResolvedValue({ kind: "unavailable" });
  onChanged.mockReset().mockReturnValue(() => {});
  notify.mockResolvedValue("recorded");
  checkpoint.mockResolvedValue({ status: "recorded" });
  loadToolExecutors.mockResolvedValue({
    executeTool,
    executeReadOnlyTool: vi.fn(),
  });
  setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
  useTreeStore.setState({ projectId: session.projectId });
  useAiSettingsStore.setState({
    chatModelOverride: null,
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider: "openai-compatible",
      model: session.model,
      toolProtocolMode: "native",
      openaiCompatibleEndpoints: [
        {
          id: "endpoint",
          label: "接続先",
          baseUrl: "http://127.0.0.1:12345/v1",
          customMaxContext: 16_384,
          customMaxOutput: 1_024,
        },
      ],
      activeOpenaiCompatibleEndpointId: "endpoint",
    },
  });
  useChatStore.setState({
    activeSceneId: session.nodeId,
    activeProjectId: session.projectId,
    activeSessionId: session.id,
    sessions: [session],
    messages: [],
    chatScope: "scene",
    agentMode: true,
    ragEnabled: false,
    refreshContextLayers: async () => null,
  });
  registerChatContextPreparation(chatContextPreparationComposition);
  vi.spyOn(chatApi, "getSessionForProject").mockResolvedValue(session);
  vi.spyOn(chatApi, "listSummaries").mockResolvedValue([]);
  vi.spyOn(chatApi, "saveMessagePrompt").mockResolvedValue(undefined);
  vi.spyOn(chatApi, "abortChatStream").mockResolvedValue({
    abortCommandAcknowledged: true,
    transportTerminationObserved: true,
  });
  vi.spyOn(chatApi, "addMessage").mockImplementation(
    async (sessionId, role, content, options) => ({
      sessionId,
      role,
      content,
      id: options?.id ?? "",
      createdAt: options?.createdAt ?? "",
      metadata: options?.metadata,
    }),
  );
  vi.spyOn(chatApi, "sendAgentMessage")
    .mockResolvedValueOnce({
      blocks: [{ type: "text", content: textBeforeApproval }, toolCall],
      stopReason: "tool_use",
    })
    .mockResolvedValue({ blocks: [], stopReason: "end_turn" });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  pendingCompletedTurnPersistence.discard({ kind: "all" });
});

it("英語の指示文が未読込なら、予約も通知もせず、送信を止める", async () => {
  englishPrompts.unloaded = true;
  useSettingsStore.setState({ projectLanguage: "en" });
  const before = useChatStore.getState().messages;
  try {
    await useChatStore.getState().sendMessage("作成");
  } finally {
    englishPrompts.unloaded = false;
    useSettingsStore.setState({ projectLanguage: "ja" });
  }
  expect(notify).not.toHaveBeenCalled();
  expect(checkpoint).not.toHaveBeenCalled();
  expect(useChatStore.getState().messages).toBe(before);
  expect(useChatStore.getState().isStreaming).toBe(false);
});

function deferApproval() {
  let decide!: (result: AgentApprovalBeginResult) => void;
  const decision = new Promise<AgentApprovalBeginResult>((resolve) => {
    decide = resolve;
  });
  begin.mockImplementation((_, signal) => {
    const abort = () => decide({ kind: "aborted" });
    signal.addEventListener("abort", abort, { once: true });
    return decision.finally(() => signal.removeEventListener("abort", abort));
  });
  return { decide, decision };
}

async function waitForApproval() {
  await vi.waitFor(() => {
    expect(begin).toHaveBeenCalledOnce();
    expect(useChatStore.getState().messages).toContainEqual(
      expect.objectContaining({
        role: "assistant",
        content: textBeforeApproval,
      }),
    );
  });
  const [, , audit] = vi.mocked(chatApi.sendAgentMessage).mock.calls[0]!;
  const [, signal] = begin.mock.calls[0]!;
  expect(begin).toHaveBeenCalledWith(
    { executionId: audit?.executionId, toolCallId: toolCall.id },
    signal,
  );
  expect(signal.aborted).toBe(false);
  return { audit, signal };
}

it.each([
  { name: "create_codex_entry", input: { name: "N", type: "T" } },
  { name: "update_codex_entry", input: { id: "entry", summary: "S" } },
])(
  "$name の通常承認は、予約した行と記録指定を一度だけ executor に渡す",
  async ({ name, input }) => {
    vi.mocked(chatApi.sendAgentMessage)
      .mockReset()
      .mockResolvedValueOnce({
        blocks: [{ type: "tool_use", id: "tool", name, input }],
        stopReason: "tool_use",
      })
      .mockResolvedValue({ blocks: [], stopReason: "end_turn" });
    executeTool.mockResolvedValueOnce({
      name,
      toolCallId: "tool",
      content: {},
      summary: "ok",
      tokensUsed: 1,
    });
    const { decide } = deferApproval();
    const sending = useChatStore.getState().sendMessage("作成");
    try {
      await vi.waitFor(() => expect(begin).toHaveBeenCalledOnce());
      const audit = vi.mocked(chatApi.sendAgentMessage).mock.calls[0]![2]!;
      const grant = {
        executionId: audit.executionId!,
        chatMessageId: audit.chatMessageId!,
        capability: "cap",
        mainOwnedProvenanceId: "origin",
      };
      decide({ kind: "approved", interactionId: "interaction", grant });
      await sending;
      expect(executeTool).toHaveBeenCalledExactlyOnceWith(
        name,
        "tool",
        input,
        { ...grant, toolCallId: "tool" },
        expect.objectContaining({ includeSourceBasis: true }),
      );
    } finally {
      decide({ kind: "aborted" });
      await sending;
    }
  },
);

function notificationEvents() {
  return notify.mock.calls.map(([request]) =>
    "word" in request ? [request.event, request.word] : [request.event],
  );
}

it("承認が満了すると本文を停止済みで保存し、中断の通知を一度だけ送る", async () => {
  const createRun = vi.spyOn(runWiring, "createTurnAgentRun");
  const runLoop = vi.spyOn(agentLoop, "runAgentLoop");
  const abort = vi.spyOn(runtime.coordinator, "abort");
  const { decide } = deferApproval();
  const sending = useChatStore.getState().sendMessage("人物の設定を更新して");
  try {
    const { audit, signal } = await waitForApproval();
    const hooks = createRun.mock.results[0]?.value;
    if (!hooks) throw new Error("回の記録が開始されていません");
    // 通知の重複排除より前に、二つの出口が呼ばれたか確かめる。
    const closed = vi.spyOn(hooks, "closed");
    const abandoned = vi.spyOn(hooks, "abandoned");
    const finalizing = vi.spyOn(hooks, "finalizing");
    const onAbort = vi.fn();
    signal.addEventListener("abort", onAbort, { once: true });
    decide({ kind: "timeout" });
    await sending;
    await vi.dynamicImportSettled();
    expect(abort).toHaveBeenCalledOnce();
    expect(abort).toHaveBeenCalledBefore(closed);
    expect(onAbort).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledExactlyOnceWith("abandoned");
    expect(abandoned).not.toHaveBeenCalled();
    expect(finalizing).not.toHaveBeenCalled();
    expect(notificationEvents()).toEqual([["start"], ["closed", "abandoned"]]);
    expect(checkpoint).not.toHaveBeenCalled();
    await expect(runLoop.mock.results[0]?.value).resolves.toMatchObject({
      stoppedReason: "aborted",
      toolCallRecords: [],
    });
    expect(chatApi.sendAgentMessage).toHaveBeenCalledOnce();
    expect(executeTool).not.toHaveBeenCalled();

    const saved = vi
      .mocked(chatApi.addMessage)
      .mock.calls.filter(([, role]) => role === "assistant");
    expect(saved).toEqual([
      [
        session.id,
        "assistant",
        textBeforeApproval,
        expect.objectContaining({
          id: audit?.chatMessageId,
          metadata: expect.any(String),
        }),
      ],
    ]);
    expect(JSON.parse(saved[0]![3]!.metadata!)).toMatchObject({
      stopped: true,
      stop_reason: "approval_timeout",
    });
    expect(useChatStore.getState().isStreaming).toBe(false);
  } finally {
    decide({ kind: "aborted" });
    await sending;
  }
});

it("本文なしで承認が満了すると、理由の印だけを保存して閉じる", async () => {
  vi.mocked(chatApi.sendAgentMessage)
    .mockReset()
    .mockResolvedValueOnce({ blocks: [toolCall], stopReason: "tool_use" })
    .mockResolvedValue({ blocks: [], stopReason: "end_turn" });
  const createRun = vi.spyOn(runWiring, "createTurnAgentRun");
  const { decide } = deferApproval();
  const sending = useChatStore.getState().sendMessage("人物の設定を更新して");
  try {
    await vi.waitFor(() => expect(begin).toHaveBeenCalledOnce());
    const hooks = createRun.mock.results[0]?.value;
    if (!hooks) throw new Error("回の記録が開始されていません");
    const closed = vi.spyOn(hooks, "closed");
    const finalizing = vi.spyOn(hooks, "finalizing");
    decide({ kind: "timeout" });
    await sending;
    await vi.dynamicImportSettled();
    expect(closed).toHaveBeenCalledExactlyOnceWith("abandoned");
    expect(finalizing).not.toHaveBeenCalled();
    expect(checkpoint).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
    // 再読込でも理由を表示できるよう、空の応答を確定する。
    const saved = vi
      .mocked(chatApi.addMessage)
      .mock.calls.filter(([, role]) => role === "assistant");
    expect(saved).toEqual([
      [
        session.id,
        "assistant",
        "",
        expect.objectContaining({ metadata: expect.any(String) }),
      ],
    ]);
    expect(JSON.parse(saved[0]![3]!.metadata!)).toEqual({
      stopped: true,
      stop_reason: "approval_timeout",
    });
    const messages = useChatStore.getState().messages;
    expect(messages).toContainEqual(
      expect.objectContaining({
        id: saved[0]![3]!.id,
        content: "",
        metadata: saved[0]![3]!.metadata,
      }),
    );
    expect(sendableHistory(messages).map(({ role }) => role)).toEqual(["user"]);
  } finally {
    decide({ kind: "aborted" });
    await sending;
  }
});

it.each([
  { label: "本文なし", text: "" },
  { label: "本文あり", text: textBeforeApproval },
])(
  "$label で満了した再生成は本文があるときだけ元の返答を消す",
  async ({ text }) => {
    const user = {
      id: "original-user",
      sessionId: session.id,
      role: "user",
      content: "人物の設定を更新して",
      createdAt: session.createdAt,
    } as const;
    const original = {
      ...user,
      id: "original-assistant",
      role: "assistant",
      content: "元の返答",
    } as const;
    useChatStore.setState({ messages: [user, original] });
    const deleteMessage = vi
      .spyOn(chatApi, "deleteMessage")
      .mockResolvedValue(undefined);
    if (!text) {
      vi.mocked(chatApi.sendAgentMessage)
        .mockReset()
        .mockResolvedValueOnce({ blocks: [toolCall], stopReason: "tool_use" });
    }
    const { decide } = deferApproval();
    const regenerating = useChatStore.getState().regenerate(original.id);
    try {
      if (text) await waitForApproval();
      else await vi.waitFor(() => expect(begin).toHaveBeenCalledOnce());
      decide({ kind: "timeout" });
      await regenerating;

      const saved = vi
        .mocked(chatApi.addMessage)
        .mock.calls.filter(([, role]) => role === "assistant");
      expect(saved).toEqual([
        [
          session.id,
          "assistant",
          text,
          expect.objectContaining({
            metadata: expect.stringContaining(
              '"stop_reason":"approval_timeout"',
            ),
          }),
        ],
      ]);
      const messages = useChatStore.getState().messages;
      if (text) {
        expect(deleteMessage).toHaveBeenCalledExactlyOnceWith(original.id);
        expect(messages).not.toContainEqual(original);
      } else {
        expect(deleteMessage).not.toHaveBeenCalled();
        expect(messages).toContainEqual(original);
      }
    } finally {
      decide({ kind: "aborted" });
      await regenerating;
    }
  },
);

it("承認待ちを画面と同じ会話と作品で参照でき、満了すると消える", async () => {
  vi.useFakeTimers();
  useChatStore.setState({ activeSessionId: null, sessions: [] });
  vi.spyOn(chatApi, "createSession").mockResolvedValue(session);
  const { decide } = deferApproval();
  const sending = useChatStore.getState().sendMessage("人物の設定を更新して");
  try {
    const { audit } = await waitForApproval();
    if (!audit?.chatMessageId) throw new Error("応答の識別子がありません");
    const [{ executionId, toolCallId }] = begin.mock.calls[0]!;
    getAgentApproval.mockResolvedValue({
      kind: "awaiting",
      interactionId: "i-1",
      executionId,
      toolCallId,
      chatMessageId: audit.chatMessageId,
      expiresAt: "2026-12-06T00:30:00Z",
      card: {
        layout: "fields",
        toolName: toolCall.name,
        target: { id: toolCall.input.id, label: null },
        fields: [],
      },
    });
    await vi.advanceTimersByTimeAsync(1_000);

    const { activeSessionId, activeProjectId } = useChatStore.getState();
    expect(activeSessionId).toBe(session.id);
    expect(activeProjectId).toBe(session.projectId);
    expect(getAgentApproval).toHaveBeenCalledExactlyOnceWith({
      projectId: session.projectId,
      executionId,
      toolCallId,
    });
    expect(getPendingAgentApproval(activeSessionId!)).toMatchObject({
      interactionId: "i-1",
      projectId: activeProjectId,
    });

    decide({ kind: "timeout" });
    await sending;
    expect(getPendingAgentApproval(activeSessionId!)).toBeUndefined();
  } finally {
    decide({ kind: "aborted" });
    await sending;
  }
});

it("承認待ちに作者が止めると承認待機も中断し、作者の停止として保存を確定する", async () => {
  const { decide, decision } = deferApproval();
  const sending = useChatStore.getState().sendMessage("人物の設定を更新して");
  try {
    const { signal } = await waitForApproval();
    useChatStore.getState().stopGeneration();
    expect(signal.aborted).toBe(true);
    await expect(decision).resolves.toEqual({ kind: "aborted" });
  } finally {
    decide({ kind: "aborted" });
    await sending;
  }
  expect(notificationEvents()).toEqual([
    ["start"],
    ["finalizing", "author_stop"],
    ["finalized"],
  ]);
  expect(chatApi.sendAgentMessage).toHaveBeenCalledOnce();
  expect(executeTool).not.toHaveBeenCalled();
  const saved = vi
    .mocked(chatApi.addMessage)
    .mock.calls.find(([, role]) => role === "assistant");
  expect(JSON.parse(saved![3]!.metadata!)).toMatchObject({ stopped: true });
  expect(JSON.parse(saved![3]!.metadata!)).not.toHaveProperty("stop_reason");
});

it("承認が返った直後に作者が止めると書き換えを実行しない", async () => {
  const { decide } = deferApproval();
  // 関門が承認結果を受け取ってから実行前の再確認に進むまでに停止する。
  const stop = vi.fn(() => useChatStore.getState().stopGeneration());
  onChanged.mockReturnValue(stop);
  const sending = useChatStore.getState().sendMessage("人物の設定を更新して");
  try {
    const { audit, signal } = await waitForApproval();
    if (!audit?.executionId || !audit.chatMessageId)
      throw new Error("送信の識別子がありません");
    decide({
      kind: "approved",
      interactionId: "approval",
      grant: {
        capability: "capability",
        executionId: audit.executionId,
        chatMessageId: audit.chatMessageId,
        mainOwnedProvenanceId: "audit",
        expectedEntityId: toolCall.input.id,
      },
    });
    await sending;
    expect(stop).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(true);
    expect(notificationEvents()).toEqual([
      ["start"],
      ["finalizing", "author_stop"],
      ["finalized"],
    ]);
    expect(chatApi.sendAgentMessage).toHaveBeenCalledOnce();
    expect(executeTool).not.toHaveBeenCalled();
    expect(chatApi.addMessage).not.toHaveBeenCalledWith(
      session.id,
      "assistant",
      "",
      expect.anything(),
    );
  } finally {
    decide({ kind: "aborted" });
    await sending;
  }
});
