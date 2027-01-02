import { afterAll, afterEach, expect, it, vi, beforeAll } from "vitest";
import type { AgentRunCheckpointRequest } from "@/../electron/shared/agentRunCheckpointWire";
import type { AgentRunNotifyRequest } from "@/../electron/shared/agentRunLifecycleWire";
import type {
  AgentRunInterruptedStatus,
  AgentRunResumeBatch,
  AgentRunResumeResponses,
} from "@/../electron/shared/agentRunResumeWire";
import type { ChatMessage } from "@/features/chat/chatTypes";
import { isBlankAssistantRow } from "@/features/chat/chatMessageRows";
import {
  agentResumeBatch,
  savedResumeToolCalls,
  seedResumeToolCalls,
} from "./__fixtures__/agentResumeBatch";

const { executeTool, adoptRun, reserveMessages } = vi.hoisted(() => ({
  executeTool:
    vi.fn<typeof import("@/features/chat/agent/toolExecutors").executeTool>(),
  adoptRun: vi.fn<typeof import("./agentRunTurnWiring").adoptTurnAgentRun>(),
  reserveMessages:
    vi.fn<
      typeof import("@/features/timelapse/captureChat").reserveChatMessageAdds
    >(),
}));
vi.mock("./agentRunTurnWiring", async (original) => {
  const wiring = await original<typeof import("./agentRunTurnWiring")>();
  return {
    ...wiring,
    adoptTurnAgentRun: adoptRun.mockImplementation(wiring.adoptTurnAgentRun),
  };
});
vi.mock("@/features/timelapse/captureChat", async (original) => {
  const timelapse =
    await original<typeof import("@/features/timelapse/captureChat")>();
  return {
    ...timelapse,
    reserveChatMessageAdds: reserveMessages.mockImplementation(
      timelapse.reserveChatMessageAdds,
    ),
  };
});
vi.mock("./agentRunNotifyAvailability", () => ({
  AGENT_RUN_NOTIFY_ENABLED: true,
}));
vi.mock("@/features/chat/agent/toolExecutors", async (original) => ({
  ...(await original<typeof import("@/features/chat/agent/toolExecutors")>()),
  executeTool,
}));
vi.mock("@/features/project/api", async (original) => ({
  ...(await original<typeof import("@/features/project/api")>()),
  getProject: async () => ({ id: "project", title: "作品", language: "ja" }),
}));
vi.mock("@/features/tree/api", async (original) => ({
  ...(await original<typeof import("@/features/tree/api")>()),
  getNode: async () => ({ id: "scene", projectId: "project", title: "場面" }),
  loadSceneContent: async () => "",
}));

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
const user = {
  id: "user",
  createdAt: "2026-12-04T00:00:02.000Z",
  content: "人物の設定を更新して",
  mentionedSceneIds: [],
};
const assistant = { id: "assistant", createdAt: "2026-12-04T00:00:03.000Z" };
const claimed = {
  status: "claimed",
  runId: status.runId,
  version: status.version + 1,
  bundle: {
    userMessage: user,
    assistantMessage: assistant,
    turn: {
      activeSceneId: "scene",
      effectiveSceneId: "scene",
      mentionedSceneIds: [],
      mentionedCodexIds: [],
      commandInstruction: null,
    },
  },
} satisfies AgentRunResumeResponses["agent_run_resume"];
const reservedRow: ChatMessage = {
  ...assistant,
  sessionId: "session",
  role: "assistant",
  content: "",
  metadata: null,
};

const begin =
  vi.fn<typeof import("@/lib/agentApprovalApi").beginAgentApproval>();
vi.doMock("@/application/chat/agentApprovalAvailability", () => ({
  AGENT_APPROVAL_ENABLED: true,
}));
vi.doMock("@/lib/agentApprovalApi", () => ({
  beginAgentApproval: begin,
  getAgentApproval: async () => ({ kind: "unavailable" }),
  onAgentApprovalChanged: () => () => {},
}));
const notify = vi.fn<
  (request: AgentRunNotifyRequest) => { status: "recorded" }
>(() => ({ status: "recorded" }));
const checkpoint = vi.fn((_request: AgentRunCheckpointRequest) => ({
  status: "recorded",
}));
let offeredStatus = status;
let offeredClaim: Extract<
  AgentRunResumeResponses["agent_run_resume"],
  { status: "claimed" }
> = claimed;
const resumeMark = vi.fn();
vi.doMock("@/lib/tauri", async (original) => ({
  ...(await original<typeof import("@/lib/tauri")>()),
  invoke: async (command: string, args: unknown) => {
    switch (command) {
      case "agent_run_interrupted_status":
        return offeredStatus;
      case "agent_run_resume":
        return offeredClaim;
      case "agent_run_notify":
        return notify(args as AgentRunNotifyRequest);
      case "agent_run_checkpoint":
        return checkpoint(args as AgentRunCheckpointRequest);
      case "chat_message_metadata_record":
        return resumeMark(args);
      case "db_execute":
        return { rows: [] };
      default:
        throw new Error(command);
    }
  },
}));

const runtimeModule = await import("./chatTurnRuntime");
const createRuntime = vi.spyOn(runtimeModule, "createChatTurnRuntime");
const { useChatStore } = await import("@/features/chat/chatStore");
const runtime = createRuntime.mock.results[0]!.value;
createRuntime.mockRestore();
const chatApi = await import("@/features/chat/chatApi");
const { DEFAULT_AI_SETTINGS, useAiSettingsStore } =
  await import("@/features/chat/store");
const { useWorkspaceStore } = await import("@/features/workspace/store");
const { useTreeStore } = await import("@/features/tree/treeStore");
const { setCurrentWorkspaceIdentity } =
  await import("@/runtime/workspaceIdentity");
const { publishCurrentProjectId } =
  await import("@/application/project/currentProjectAuthority");
const { chatContextPreparationComposition } =
  await import("@/application/composition/chatContextPreparationComposition");
const { registerChatContextPreparation } =
  await import("./chatContextPreparation");
const { useAgentRunInterruptionStore } =
  await import("./agentRunInterruptionStore");

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

afterAll(() => {
  vi.resetModules();
});

const textBeforeApproval = "再開して設定を確認しました。";
const timeoutMetadata = JSON.stringify({
  stopped: true,
  stop_reason: "approval_timeout",
});

async function setup(
  content = textBeforeApproval,
  batch?: AgentRunResumeBatch,
  chatScope: "scene" | "project" = "scene",
) {
  offeredStatus = batch
    ? { ...status, resumeKind: "batch_resume", waitingFor: "approval" }
    : status;
  offeredClaim = {
    ...claimed,
    bundle: {
      ...claimed.bundle,
      turn: {
        ...claimed.bundle.turn,
        effectiveSceneId: chatScope === "scene" ? "scene" : null,
      },
      ...(batch && { batch }),
    },
  };
  const row = batch
    ? {
        ...reservedRow,
        content,
        metadata: JSON.stringify({
          ...JSON.parse(timeoutMetadata),
          tool_calls: savedResumeToolCalls,
        }),
      }
    : reservedRow;
  const observeRun = () => {
    const hooks = adoptRun.mock.results[0]!.value;
    return {
      closed: vi.spyOn(hooks, "closed"),
      finalizing: vi.spyOn(hooks, "finalizing"),
    };
  };
  let hooks: ReturnType<typeof observeRun> | undefined;
  let decide!: (decision: Awaited<ReturnType<typeof begin>>) => void;
  begin.mockImplementation(() => {
    hooks = observeRun();
    return new Promise((resolve) => {
      decide = resolve;
    });
  });
  const session = {
    id: reservedRow.sessionId,
    projectId: "project",
    nodeId: chatScope === "scene" ? "scene" : null,
    codexAnchorId: null,
    snippetAnchorId: null,
    title: "会話",
    titleManual: 1,
    model: "claude-test",
    createdAt: user.createdAt,
    updatedAt: assistant.createdAt,
  };
  registerChatContextPreparation(chatContextPreparationComposition);
  setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
  useWorkspaceStore.setState({
    activeWorkspacePath: "/workspace",
    workspaceOpenRevision: 1,
    workspaceHydrated: true,
  });
  publishCurrentProjectId(session.projectId);
  useTreeStore.setState({ projectId: session.projectId });
  useAiSettingsStore.setState({
    chatModelOverride: null,
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider: "anthropic",
      model: session.model,
    },
  });
  useChatStore.setState({
    activeSessionId: session.id,
    activeProjectId: session.projectId,
    activeSceneId: "scene",
    chatScope,
    sessions: [session],
    messages: [{ ...row }],
  });
  vi.spyOn(chatApi, "getSessionForProject").mockResolvedValue(session);
  vi.spyOn(chatApi, "listSummaries").mockResolvedValue([]);
  const rows = new Map([[row.id, row]]);
  resumeMark.mockImplementation(() => {
    const metadata = JSON.parse(row.metadata ?? "{}");
    delete metadata.stop_reason;
    rows.set(row.id, {
      ...row,
      metadata: JSON.stringify({ ...metadata, resuming: true }),
    });
    return { updated: 1 };
  });
  vi.spyOn(chatApi, "listMessages").mockImplementation(async () => [
    ...rows.values(),
  ]);
  const add = vi
    .spyOn(chatApi, "addMessage")
    .mockImplementation(async (sessionId, role, content, extra) => {
      const row = {
        id: extra!.id!,
        createdAt: extra!.createdAt!,
        sessionId,
        role,
        content,
        model: extra?.model,
        metadata: extra?.metadata,
      };
      rows.set(row.id, row);
      return row;
    });
  const send = vi
    .spyOn(chatApi, "sendAgentMessage")
    .mockResolvedValueOnce({
      blocks: [
        ...(content ? [{ type: "text" as const, content }] : []),
        ...(chatScope === "project"
          ? [
              {
                type: "tool_use" as const,
                name: "list_chapters",
                id: "read",
                input: {},
              },
            ]
          : []),
        {
          type: "tool_use",
          name: "update_codex_entry",
          id: "tool",
          input: { id: "entry", summary: "新しい人物設定" },
        },
      ],
      stopReason: "tool_use",
    })
    .mockResolvedValue({ blocks: [], stopReason: "end_turn" });

  await useAgentRunInterruptionStore.getState().refresh();
  const selection = await vi.waitFor(
    () => {
      const state = useAgentRunInterruptionStore.getState();
      const selection = state.selection;
      if (!selection) throw new Error("再開対象が選ばれていません");
      expect(state.byConversation.get(selection.key)).toEqual(offeredStatus);
      return selection;
    },
    { timeout: 5000 },
  );
  const task = useAgentRunInterruptionStore
    .getState()
    .resume(selection, offeredStatus);
  await vi.waitFor(() => expect(begin).toHaveBeenCalledOnce(), {
    timeout: 5000,
  });
  expect(adoptRun).toHaveBeenCalledOnce();
  if (batch) expect(send).not.toHaveBeenCalled();
  else expect(send).toHaveBeenCalledOnce();
  const audit = send.mock.calls[0]?.[2];
  const [, signal] = begin.mock.calls[0]!;
  expect(begin).toHaveBeenCalledExactlyOnceWith(
    {
      executionId: batch?.turns.at(-1)?.executionId ?? audit?.executionId,
      toolCallId: "tool",
    },
    signal,
  );
  return {
    task,
    decide,
    add,
    signal,
    runtime,
    useChatStore,
    reserveMessages,
    rows,
    ...hooks!,
  };
}

it.each([
  { name: "create_codex_entry", input: { name: "N", type: "T" } },
  { name: "update_codex_entry", input: { id: "entry", summary: "S" } },
])(
  "$name の再提示は、新しい承認と記録指定を一度だけ executor に渡す",
  async ({ name, input }) => {
    const batch = seedResumeToolCalls(agentResumeBatch());
    const executionId = "last-exec";
    batch.turns.push({
      ...batch.turns[0]!,
      executionId,
      results: [],
      toolUses: [{ name, id: "tool", input }],
    });
    const run = await setup(textBeforeApproval, batch);
    const grant = {
      executionId,
      chatMessageId: assistant.id,
      capability: "cap",
      mainOwnedProvenanceId: "origin",
    };
    executeTool.mockResolvedValueOnce({
      name,
      toolCallId: "tool",
      content: {},
      summary: "ok",
      tokensUsed: 1,
    });
    // バッチ完了後の応答に、新たな道具を含めない。
    vi.mocked(chatApi.sendAgentMessage)
      .mockReset()
      .mockResolvedValue({ blocks: [], stopReason: "end_turn" });
    run.decide({ kind: "approved", interactionId: "interaction", grant });
    await run.task;
    expect(executeTool).toHaveBeenCalledExactlyOnceWith(
      name,
      "tool",
      input,
      { ...grant, toolCallId: "tool" },
      expect.objectContaining({ includeSourceBasis: true }),
    );
  },
);

it("作品の会話で場面を替えて承認が満了しても、受信した本文と道具を保存する", async () => {
  executeTool.mockResolvedValueOnce({
    name: "list_chapters",
    toolCallId: "read",
    content: null,
    summary: "確認済み",
    tokensUsed: 1,
  });
  const run = await setup(textBeforeApproval, undefined, "project");
  expect(useChatStore.getState().isStreaming).toBe(true);
  useChatStore.getState().setActiveSceneId("next");
  run.decide({ kind: "timeout" });
  await run.task;
  expect(run.rows.get(assistant.id)?.content).toBe(textBeforeApproval);
  expect(JSON.parse(run.rows.get(assistant.id)!.metadata!)).toMatchObject({
    ...JSON.parse(timeoutMetadata),
    tool_calls: [{ name: "list_chapters", resultSummary: "確認済み" }],
  });
  expect(useChatStore.getState().messages).toContainEqual(
    expect.objectContaining(run.rows.get(assistant.id)!),
  );
});

it("最後の executionId で承認を待ち、再満了時に本文と道具の記録を残す", async () => {
  const batch = seedResumeToolCalls(agentResumeBatch());
  batch.turns.push({
    ...batch.turns[0]!,
    executionId: "last-saved-execution",
    results: [],
    toolUses: [
      { name: "list_chapters", id: "new-tool", input: {} },
      {
        name: "update_codex_entry",
        id: "tool",
        input: { id: "entry", summary: "新しい人物設定" },
      },
    ],
  });
  executeTool.mockResolvedValueOnce({
    name: "list_chapters",
    toolCallId: "new-tool",
    content: null,
    summary: "今回の結果",
    tokensUsed: 1,
  });
  const run = await setup(textBeforeApproval, batch);
  expect(run.add).not.toHaveBeenCalled();
  const tool_calls = [
    ...savedResumeToolCalls.map((record, index) => ({
      ...record,
      resultSummary: `固定結果 ${index}`,
    })),
    {
      name: "list_chapters",
      params: {},
      resultSummary: "今回の結果",
      tokensUsed: 1,
    },
  ];
  expect(
    JSON.parse(
      run.useChatStore
        .getState()
        .messages.find(({ id }) => id === assistant.id)!.metadata!,
    ),
  ).toEqual({ tool_calls });
  run.decide({ kind: "timeout" });
  await run.task;
  expectAbandoned(run, 1);
  expect(executeTool).toHaveBeenCalledWith(
    "list_chapters",
    "new-tool",
    {},
    undefined,
    expect.anything(),
  );
  expect(resumeMark).toHaveBeenCalledExactlyOnceWith({
    payload: {
      messageId: assistant.id,
      sessionId: "session",
      projectId: "project",
      expectedWorkspacePath: "/workspace",
      kind: "beginResume",
    },
  });
  expect(run.add).toHaveBeenCalledExactlyOnceWith(
    "session",
    "assistant",
    textBeforeApproval,
    expect.objectContaining({
      ...assistant,
      replaceReservedAssistant: true,
      replacePartialAssistant: true,
    }),
  );
  expect(run.rows.get(assistant.id)).toMatchObject({
    content: textBeforeApproval,
  });
  expect(JSON.parse(run.rows.get(assistant.id)!.metadata!)).toEqual({
    ...JSON.parse(timeoutMetadata),
    tool_calls,
  });
});

function expectAbandoned(
  hooks: Awaited<ReturnType<typeof setup>>,
  completedTools = 0,
) {
  expect(hooks.signal.aborted).toBe(true);
  expect(hooks.closed).toHaveBeenCalledExactlyOnceWith("abandoned");
  expect(hooks.finalizing).not.toHaveBeenCalled();
  expect(
    notify.mock.calls.map(([request]) =>
      "word" in request ? [request.event, request.word] : [request.event],
    ),
  ).toEqual([["resume_ack"], ["closed", "abandoned"]]);
  expect(checkpoint.mock.calls.map(([request]) => request.cut)).toEqual([
    expect.objectContaining({
      kind: "injection",
      generation: offeredClaim.version,
    }),
    ...(completedTools
      ? [
          {
            kind: "tool_result",
            toolUseId: "new-tool",
            content: "今回の結果",
            summary: "今回の結果",
            tokensUsed: 1,
            isError: false,
          },
        ]
      : []),
  ]);
  expect(executeTool).toHaveBeenCalledTimes(completedTools);
  expect(hooks.useChatStore.getState().isStreaming).toBe(false);
}

it.each([
  { label: "本文なし", content: "" },
  { label: "本文あり", content: textBeforeApproval },
])(
  "再開した回は$labelで承認が満了しても理由を保存してから閉じる",
  async ({ content }) => {
    const run = await setup(content);
    const { useChatStore } = run;
    run.decide({ kind: "timeout" });
    await run.task;
    await vi.dynamicImportSettled();
    expectAbandoned(run);
    // 再読込でも理由を表示するため、空の予約行も確定する。
    expect(run.add).toHaveBeenCalledExactlyOnceWith(
      reservedRow.sessionId,
      "assistant",
      content,
      expect.objectContaining({
        ...assistant,
        metadata: timeoutMetadata,
        replaceReservedAssistant: true,
        requireReservedAssistantCreatedAt: true,
      }),
    );
    expect(run.add).toHaveBeenCalledBefore(run.closed);
    expect(run.reserveMessages).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ messageId: assistant.id, text: content }),
    ]);
    const saved = { ...reservedRow, content, metadata: timeoutMetadata };
    expect(useChatStore.getState().messages).toContainEqual(
      expect.objectContaining(saved),
    );
    await useChatStore.getState().selectSession(reservedRow.sessionId);
    const reloaded = useChatStore
      .getState()
      .messages.find(({ id }) => id === assistant.id);
    expect(reloaded).toMatchObject(saved);
    expect(isBlankAssistantRow(reloaded!)).toBe(false);
  },
);

it.each([false, true])(
  "再開した回の承認満了と同時に別会話へ移っても作品の権限を保つ時だけ起点へ保存する（作品切替: %s）",
  async (projectChanged) => {
    const run = await setup();
    const { useChatStore, runtime } = run;
    const { coordinator } = runtime;
    const abort = coordinator.abort.bind(coordinator);
    vi.spyOn(coordinator, "abort").mockImplementation((control, reason) => {
      const aborted = abort(control, reason);
      if (reason === "approval_timeout") {
        useChatStore.setState({
          activeSessionId: "next",
          isStreaming: false,
          messages: [],
        });
        if (projectChanged) publishCurrentProjectId("next-project");
      }
      return aborted;
    });
    run.decide({ kind: "timeout" });
    try {
      await run.task;
    } finally {
      if (projectChanged) publishCurrentProjectId("project");
    }
    expect(coordinator.abort).toHaveBeenCalledWith(
      expect.anything(),
      "approval_timeout",
    );
    expectAbandoned(run);
    if (projectChanged) expect(run.add).not.toHaveBeenCalled();
    else
      expect(run.add).toHaveBeenCalledExactlyOnceWith(
        reservedRow.sessionId,
        "assistant",
        textBeforeApproval,
        expect.objectContaining({ metadata: timeoutMetadata }),
      );
    expect(useChatStore.getState().messages).toEqual([]);
  },
);

it("再開した回を作者が止めたときは承認満了の理由を付けない", async () => {
  const run = await setup();
  run.useChatStore.getState().stopGeneration();
  run.decide({ kind: "aborted" });
  await run.task;
  expect(run.closed).not.toHaveBeenCalled();
  expect(run.finalizing).toHaveBeenCalledExactlyOnceWith("author_stop");
  const index = run.add.mock.calls.findIndex(
    ([, role]) => role === "assistant",
  );
  const metadata = JSON.parse(run.add.mock.calls[index]![3]!.metadata!);
  expect(metadata).toMatchObject({ stopped: true });
  expect(metadata).not.toHaveProperty("stop_reason");
  expect(executeTool).not.toHaveBeenCalled();
});

it("再開した回の満了を保存できなくても一度だけ閉じ、再試行で同じ行を保存する", async () => {
  const run = await setup();
  const { runtime } = run;
  run.add.mockRejectedValueOnce(new Error("保存失敗"));
  try {
    run.decide({ kind: "timeout" });
    await expect(run.task).rejects.toMatchObject({
      name: "ChatTurnPersistenceError",
      message: "保存失敗",
    });
    expectAbandoned(run);
    expect(run.add).toHaveBeenCalledBefore(run.closed);
    expect(runtime.hasPendingCompletedTurnPersistence()).toBe(true);
    await runtime.retryPendingCompletedTurns();
    expect(run.add.mock.calls).toHaveLength(2);
    expect(run.add.mock.calls[1]).toEqual(run.add.mock.calls[0]);
    expectAbandoned(run);
    expect(runtime.hasPendingCompletedTurnPersistence()).toBe(false);
  } finally {
    runtime.discardPendingCompletedTurns();
  }
});

// ツール実行部は起動時に読まないので、再開の module を最初に読む時間（試験の待ちの 1 秒を
// 超えうる）を、試験の前に済ませる。
beforeAll(async () => {
  await import("./chatAgentResumeStoreActions");
}, 120_000);
