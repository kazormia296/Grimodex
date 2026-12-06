import { afterEach, expect, it, vi } from "vitest";
import type { AgentRunNotifyRequest } from "@/../electron/shared/agentRunLifecycleWire";
import type {
  AgentRunInterruptedStatus,
  AgentRunResumeResponses,
} from "@/../electron/shared/agentRunResumeWire";
import type { ChatMessage } from "@/features/chat/chatTypes";

const executeTool = vi.hoisted(() =>
  vi.fn<typeof import("@/features/chat/agent/toolExecutors").executeTool>(),
);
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
const checkpoint = vi.fn(() => ({ status: "recorded" }));
vi.doMock("@/lib/tauri", async (original) => ({
  ...(await original<typeof import("@/lib/tauri")>()),
  invoke: async (command: string, args: AgentRunNotifyRequest) => {
    switch (command) {
      case "agent_run_interrupted_status":
        return status;
      case "agent_run_resume":
        return claimed;
      case "agent_run_notify":
        return notify(args);
      case "agent_run_checkpoint":
        return checkpoint();
      case "db_execute":
        return { rows: [] };
      default:
        throw new Error(command);
    }
  },
}));

const runWiring = await import("./agentRunTurnWiring");
const adoptRun = vi.spyOn(runWiring, "adoptTurnAgentRun");
const { useChatStore } = await import("@/features/chat/chatStore");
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
  vi.doUnmock("@/application/chat/agentApprovalAvailability");
  vi.doUnmock("@/lib/agentApprovalApi");
  vi.restoreAllMocks();
  vi.doUnmock("@/lib/tauri");
});

it("再開した回の承認が満了すると中断を一度だけ通知して元の行に戻す", async () => {
  const observeClose = () =>
    vi.spyOn(adoptRun.mock.results[0]!.value, "closed");
  let closed: ReturnType<typeof observeClose> | undefined;
  begin.mockImplementation(async () => {
    closed = observeClose();
    return { kind: "timeout" };
  });

  const session = {
    id: reservedRow.sessionId,
    projectId: "project",
    nodeId: "scene",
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
    activeSceneId: session.nodeId,
    sessions: [session],
    messages: [{ ...reservedRow }],
  });
  vi.spyOn(chatApi, "getSessionForProject").mockResolvedValue(session);
  vi.spyOn(chatApi, "listMessages").mockResolvedValue([{ ...reservedRow }]);
  const add = vi
    .spyOn(chatApi, "addMessage")
    .mockRejectedValue(new Error("満了後に保存が呼ばれました"));
  const send = vi
    .spyOn(chatApi, "sendAgentMessage")
    .mockResolvedValueOnce({
      blocks: [
        { type: "text", content: "再開して設定を確認しました。" },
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

  const selection = await vi.waitFor(() => {
    const state = useAgentRunInterruptionStore.getState();
    const selection = state.selection;
    if (!selection) throw new Error("再開対象が選ばれていません");
    expect(state.byConversation.get(selection.key)).toEqual(status);
    return selection;
  });
  const task = useAgentRunInterruptionStore
    .getState()
    .resume(selection, status);
  await task;
  await vi.dynamicImportSettled();
  expect(adoptRun).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
  expect(begin).toHaveBeenCalledOnce();
  const [, , audit] = send.mock.calls[0]!;
  const [, signal] = begin.mock.calls[0]!;
  expect(begin).toHaveBeenCalledExactlyOnceWith(
    { executionId: audit?.executionId, toolCallId: "tool" },
    signal,
  );
  expect(signal.aborted).toBe(true);
  expect(closed).toHaveBeenCalledExactlyOnceWith("abandoned");
  expect(
    notify.mock.calls.map(([request]) =>
      "word" in request ? [request.event, request.word] : [request.event],
    ),
  ).toEqual([["resume_ack"], ["closed", "abandoned"]]);
  expect(checkpoint).not.toHaveBeenCalled();
  expect(executeTool).not.toHaveBeenCalled();
  // 再開中に受け取った本文の保存は別の仕事で変わる。
  expect(add).not.toHaveBeenCalled();
  expect(useChatStore.getState()).toMatchObject({
    messages: [reservedRow],
    isStreaming: false,
  });
});
