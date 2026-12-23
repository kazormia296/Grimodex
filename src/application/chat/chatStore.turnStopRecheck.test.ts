// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChatStore } from "@/features/chat/chatStore";
import { DEFAULT_AI_SETTINGS, useAiSettingsStore } from "@/features/chat/store";
import { useWorkspaceStore } from "@/features/workspace/store";
import { useTreeStore } from "@/features/tree/treeStore";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { registerChatContextPreparation } from "./chatContextPreparation";
import { useAgentRunInterruptionStore } from "./agentRunInterruptionStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useLicenseStore } from "@/features/license/store";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { toast } from "sonner";

const m = vi.hoisted(() => ({
  tool: vi.fn(),
  send: vi.fn(),
  save: vi.fn(),
  ir: false,
  write: vi.fn(),
  realPolicy: false,
  notify: true,
}));
vi.mock("@/features/chat/agent/agentLoop", { spy: true });
vi.mock("@/features/ai-policy/policyGuard", async (original) => {
  const actual =
    await original<typeof import("@/features/ai-policy/policyGuard")>();
  return {
    ...actual,
    // 既存の試験は方針の判定を切ったままにする。新しい試験だけ実物の判定を使う。
    blockIfPolicyOff: (...args: Parameters<typeof actual.blockIfPolicyOff>) =>
      m.realPolicy ? actual.blockIfPolicyOff(...args) : false,
  };
});
vi.mock("@/lib/tauri", async (original) => {
  const actual = await original<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    invoke: (
      cmd: string,
      args: Record<string, unknown>,
      guard?: { allow(): boolean; cancelledValue: unknown },
    ) => {
      if (cmd === "db_execute") return Promise.resolve({ rows: [] });
      if (
        cmd === "agent_event_update" ||
        cmd === "agent_foreshadow_create" ||
        cmd === "agent_codex_create"
      )
        return m.write(cmd, guard);
      return actual.invoke(cmd, args);
    },
  };
});
vi.mock("@/features/chat/agent/chronicleToolCache", () => ({
  getSharedEvents: async () => [{ id: "e", version: 2 }],
  invalidateChronicleToolCache: vi.fn(),
}));
vi.mock("@/features/chat/contextBuilder", async (original) => ({
  ...(await original<typeof import("@/features/chat/contextBuilder")>()),
  ensureTokenizer: async () => {},
}));
vi.mock("@/lib/agentRunNotifyApi", async (original) => ({
  ...(await original<typeof import("@/lib/agentRunNotifyApi")>()),
  notifyAgentRun: async () => "recorded",
}));
// この試験ファイルの既定は true。権限の試験だけ製品の値（false）にする。
vi.mock("./agentRunNotifyAvailability", () => ({
  get AGENT_RUN_NOTIFY_ENABLED() {
    return m.notify;
  },
}));
vi.mock("@/features/chat/agent/chatAgentIrAvailability", () => ({
  get CHAT_AGENT_IR_ENABLED() {
    return m.ir;
  },
}));
vi.mock("@/features/chat/agent/toolExecutors", async (original) => ({
  ...(await original<typeof import("@/features/chat/agent/toolExecutors")>()),
  executeTool: m.tool,
}));
vi.mock("@/features/chat/chatApi", async (original) => ({
  ...(await original<typeof import("@/features/chat/chatApi")>()),
  sendAgentMessage: m.send,
  listMessages: async () => [],
  listSummaries: async () => [],
  saveMessagePrompt: async () => {},
  getSessionForProject: async () => session,
  addMessage: m.save,
  abortChatStream: async () => ({
    abortCommandAcknowledged: true,
    transportTerminationObserved: true,
  }),
}));
vi.mock("@/features/tree/api", async (original) => ({
  ...(await original<typeof import("@/features/tree/api")>()),
  getNode: async () => ({ id: "scene", projectId: "project", title: "場面" }),
  loadSceneContent: async () => "",
}));
vi.mock("@/features/project/api", async (original) => ({
  ...(await original<typeof import("@/features/project/api")>()),
  getProject: async () => ({ id: "project", title: "作品", language: "ja" }),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
const session = {
  id: "session",
  projectId: "project",
  nodeId: "scene",
  codexAnchorId: null,
  snippetAnchorId: null,
  title: "会話",
  titleManual: 1,
  model: "claude-test",
  createdAt: "2026-12-04T00:00:00.000Z",
  updatedAt: "2026-12-04T00:00:00.000Z",
};
const status = {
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
} as const;
const claim = {
  status: "claimed",
  runId: "run",
  version: 4,
  bundle: {
    userMessage: {
      id: "user",
      createdAt: "2026-12-04T00:00:02.000Z",
      content: "依頼",
      mentionedSceneIds: [],
    },
    assistantMessage: {
      id: "assistant",
      createdAt: "2026-12-04T00:00:03.000Z",
    },
    turn: {
      activeSceneId: "scene",
      effectiveSceneId: "scene",
      mentionedSceneIds: [],
      mentionedCodexIds: [],
      commandInstruction: "",
    },
  },
};
function setup(resuming: boolean) {
  const openRevision = resuming ? 2 : 1;
  m.save
    .mockReset()
    .mockImplementation(async (sessionId, role, content, options) => ({
      sessionId,
      role,
      content,
      ...options,
    }));
  m.tool.mockReset().mockResolvedValue({
    name: "list_events",
    toolCallId: "call",
    summary: "0 events",
    content: { events: [] },
    tokensUsed: 5,
  });
  m.send
    .mockReset()
    .mockResolvedValueOnce({
      blocks: [
        { type: "tool_use", name: "list_events", id: "call", input: {} },
      ],
      stopReason: "tool_use",
    })
    .mockResolvedValue({
      blocks: [{ type: "text", content: "応答" }],
      stopReason: "end_turn",
    });
  vi.stubGlobal("grimodex", {
    shell: "electron",
    listen: () => () => {},
    invoke: async (cmd: string) => ({
      ok: true,
      value:
        cmd === "retire_current_chat_input"
          ? { status: "legacy-only" }
          : cmd === "agent_run_interrupted_status"
            ? resuming
              ? status
              : { status: "none" }
            : cmd === "agent_run_resume"
              ? claim
              : { status: "recorded" },
    }),
  });
  setCurrentWorkspaceIdentity({ path: "/workspace", openRevision });
  useWorkspaceStore.setState({
    activeWorkspacePath: "/workspace",
    workspaceOpenRevision: openRevision,
    workspaceHydrated: true,
  });
  publishCurrentProjectId("project");
  useTreeStore.setState({ projectId: "project" });
  useAiSettingsStore.setState({
    chatModelOverride: null,
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider: resuming ? "anthropic" : "openai-compatible",
      model: session.model,
      toolProtocolMode: "native",
      openaiCompatibleEndpoints: [
        {
          id: "endpoint",
          label: "接続先",
          baseUrl: "http://127.0.0.1:12345/v1",
          customMaxContext: 16384,
          customMaxOutput: 1024,
        },
      ],
      activeOpenaiCompatibleEndpointId: "endpoint",
    },
  });
  registerChatContextPreparation({
    prepare: vi.fn().mockResolvedValue({
      prompt: "文脈",
      contextPlan: { digest: "digest" },
      totalTokens: 20,
      layers: [],
      fullyInjectedIds: [],
    }),
    isAuthorityCurrent: () => true,
  });
  useChatStore.setState({
    activeSceneId: "scene",
    activeProjectId: "project",
    activeSessionId: "session",
    sessions: [session],
    messages: [],
    chatScope: "scene",
    agentMode: true,
    ragEnabled: false,
    refreshContextLayers: async () => null,
  });
}
afterEach(() => {
  vi.unstubAllGlobals();
});
it.each([false, true])(
  "store の回から道具へ停止判定と例外を渡す（再開=%s）",
  { timeout: 30000 },
  async (resume) => {
    m.ir = resume;
    setup(resume);
    if (resume) {
      await vi.waitFor(() => {
        const state = useAgentRunInterruptionStore.getState();
        expect(
          state.selection && state.byConversation.get(state.selection.key),
        ).toEqual(status);
      });
      const store = useAgentRunInterruptionStore.getState();
      await store.resume(store.selection!, status);
    } else {
      await useChatStore.getState().sendMessage("年表を読んで");
    }
    expect(useChatStore.getState().error).toBeFalsy();
    expect(m.send).toHaveBeenCalled();
    expect(m.tool).toHaveBeenCalledOnce();
    const context = m.tool.mock.calls[0][4];
    expect(context.shouldAbort()).toBe(true);
    expect(context.assertCurrent).toThrow(
      resume ? "再開した回の権限が変わりました" : "chat turn authority changed",
    );
  },
);

it.each([
  ["update_event", { eventId: "e", title: "A" }],
  ["create_foreshadow", { title: "A" }],
  ["create_codex_entry", { type: "character", name: "A" }],
] as const)(
  "%s: 停止した応答の tool_calls には完了した道具だけが残る",
  { timeout: 30000 },
  async (name, input) => {
    m.ir = false;
    setup(false);
    const { executeTool } = await vi.importActual<
      typeof import("@/features/chat/agent/toolExecutors")
    >("@/features/chat/agent/toolExecutors");
    m.tool
      .mockImplementationOnce(m.tool.getMockImplementation()!)
      .mockImplementationOnce(executeTool);
    m.send
      .mockReset()
      .mockResolvedValue({ blocks: [], stopReason: "end_turn" })
      .mockImplementationOnce(
        async (_messages, _tools, { chatMessageId, executionId }) => ({
          blocks: [
            { type: "text", content: "応答" },
            { type: "tool_use", name: "list_events", id: "call", input: {} },
            { type: "tool_use", name, id: "write", input },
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
    const sent = vi.fn();
    m.write.mockReset().mockImplementation(async (cmd, guard) => {
      useChatStore.getState().stopGeneration();
      if (guard && !guard.allow()) return guard.cancelledValue;
      sent(cmd);
    });
    await useChatStore.getState().sendMessage("年表を読んで");
    expect(m.send).toHaveBeenCalledOnce();
    expect(m.tool).toHaveBeenCalledTimes(2);
    expect(sent).not.toHaveBeenCalled();
    const result = await m.tool.mock.results[1].value;
    expect(result.error).toBe(
      name === "create_codex_entry"
        ? (await import("i18next")).default.t("common.error")
        : "chat turn authority changed",
    );
    expect(result.summary).toBe(result.error);
    expect(m.write).toHaveBeenCalledOnce();
    const assistant = m.save.mock.calls
      .filter(([, role]) => role === "assistant")
      .at(-1)!;
    const { runAgentLoop } = await import("@/features/chat/agent/agentLoop");
    const loop = await vi.mocked(runAgentLoop).mock.results.at(-1)!.value;
    expect(loop.stoppedReason).toBe("aborted");
    expect(loop.toolCallRecords).toEqual([
      {
        name: "list_events",
        params: {},
        resultSummary: "0 events",
        tokensUsed: 5,
      },
    ]);
    expect(JSON.parse(assistant[3].metadata).tool_calls).toEqual(
      loop.toolCallRecords,
    );
  },
);

describe("道具の書込みの待ち中に権限が変わったとき", () => {
  let licenseBefore: ReturnType<typeof useLicenseStore.getState>;
  beforeEach(() => {
    licenseBefore = useLicenseStore.getState();
    m.realPolicy = true;
    m.ir = false;
    // 通知の旗は製品の値（false）で試す。
    m.notify = false;
    setup(false);
    // 作品の状態は試験ごとにここで設定する。後始末で戻すと、次の送信が進まなくなる。
    useProjectStore.setState({
      currentProjectId: "project",
      projects: [
        {
          id: "project",
          aiPolicy: JSON.stringify({
            preset: "custom",
            toggles: {
              chat: true,
              bodyWrite: true,
              knowledgeWrite: true,
              analysis: true,
            },
          }),
        },
      ] as never,
    });
    vi.mocked(recordAiUsage).mockClear();
  });
  afterEach(() => {
    m.realPolicy = false;
    m.notify = true;
    vi.restoreAllMocks();
    useLicenseStore.setState(licenseBefore);
  });

  const changes: Array<[string, () => void]> = [
    [
      "chat の AI 方針を切る",
      () =>
        useProjectStore.setState({
          projects: [
            {
              id: "project",
              aiPolicy: JSON.stringify({
                preset: "review-only",
                toggles: {
                  chat: false,
                  bodyWrite: true,
                  knowledgeWrite: true,
                  analysis: true,
                },
              }),
            },
          ] as never,
        }),
    ],
    [
      "license を制限にする",
      () =>
        useLicenseStore.setState({
          licensingEnabled: true,
          status: "revoked",
        } as never),
    ],
  ];

  // 道具の書込みが送られる直前で権限を変え、送信されたかと通知の数を返す。
  async function sendWhileWriteWaits(change: () => void) {
    const { executeTool } = await vi.importActual<
      typeof import("@/features/chat/agent/toolExecutors")
    >("@/features/chat/agent/toolExecutors");
    m.tool.mockReset().mockImplementation(executeTool);
    m.send
      .mockReset()
      .mockResolvedValue({
        blocks: [{ type: "text", content: "続き" }],
        stopReason: "end_turn",
      })
      .mockImplementationOnce(
        async (_messages, _tools, { chatMessageId, executionId }) => ({
          blocks: [
            // 本文が無い応答は、使用量の記録の前に返るため、本文を持たせる。
            { type: "text", content: "書き込みます。" },
            {
              type: "tool_use",
              name: "update_event",
              id: "write",
              input: { eventId: "e", title: "A" },
            },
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
    const sent = vi.fn();
    m.write.mockReset().mockImplementation(async (cmd, guard) => {
      change();
      if (guard && !guard.allow()) return guard.cancelledValue;
      sent(cmd);
      return {
        entityId: "e",
        version: 3,
        versions: [],
        changeEventUid: "c",
        undoJournalId: "u",
      };
    });
    const notified = vi.spyOn(toast, "error");
    await useChatStore.getState().sendMessage("依頼");
    // 保存の呼出しは非同期なので、20ms 置いてから件数を調べる。
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(m.write).toHaveBeenCalledOnce();
    return { sent, notified };
  }

  // 検査ごとに試験を分ける。一つにまとめると、先の検査が赤になった時点で後の検査は動かない。
  it.each(changes)(
    "%s: 会話を保存しない",
    { timeout: 30000 },
    async (_label, change) => {
      await sendWhileWriteWaits(change);
      expect(m.save).not.toHaveBeenCalled();
    },
  );

  it.each(changes)(
    "%s: 使用量を記録しない",
    { timeout: 30000 },
    async (_label, change) => {
      await sendWhileWriteWaits(change);
      expect(recordAiUsage).not.toHaveBeenCalled();
    },
  );

  it.each(changes)(
    "%s: 通知しない",
    { timeout: 30000 },
    async (_label, change) => {
      const { notified } = await sendWhileWriteWaits(change);
      expect(notified).not.toHaveBeenCalled();
    },
  );

  it.each(changes)(
    "%s: 書込みを送らない",
    { timeout: 30000 },
    async (_label, change) => {
      const { sent } = await sendWhileWriteWaits(change);
      expect(sent).not.toHaveBeenCalled();
    },
  );
});
