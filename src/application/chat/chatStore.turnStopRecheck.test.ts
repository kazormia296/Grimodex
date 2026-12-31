// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChatStore } from "@/features/chat/chatStore";
import { visibleChatRows } from "@/features/chat/chatMessageRows";
import type { ChatStopCause } from "@/lib/activeTurnStopRegistry";
import { DEFAULT_AI_SETTINGS, useAiSettingsStore } from "@/features/chat/store";
import { useWorkspaceStore } from "@/features/workspace/store";
import { useTreeStore } from "@/features/tree/treeStore";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { registerChatContextPreparation } from "./chatContextPreparation";
import { pendingCompletedTurnPersistence } from "./pendingCompletedTurnPersistence";
import { useAgentRunInterruptionStore } from "./agentRunInterruptionStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useLicenseStore } from "@/features/license/store";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { toast } from "sonner";

const m = vi.hoisted(() => ({
  tool: vi.fn(),
  send: vi.fn(),
  save: vi.fn(),
  remove: vi.fn(),
  title: vi.fn(),
  timelapse: vi.fn(() => ({ commit: vi.fn(), discard: vi.fn() })),
  ir: false,
  write: vi.fn(),
  realPolicy: false,
  notify: true,
}));
vi.mock("@/features/chat/agent/agentLoop", { spy: true });
vi.mock("@/features/timelapse/captureChat", async (original) => ({
  ...(await original<typeof import("@/features/timelapse/captureChat")>()),
  reserveChatMessageAdds: m.timelapse,
}));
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
  generateSessionTitle: m.title,
  deleteMessage: m.remove,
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
      // 本文が描画フレームで反映されてから停止する。
      await vi.waitFor(
        () => {
          expect(useChatStore.getState().messages.at(-1)?.content).toBe("応答");
        },
        { timeout: 5000 },
      );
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
    m.remove.mockClear();
    m.timelapse.mockClear();
    m.title.mockClear();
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

  describe("実行中に停止してから結果が返る回", { timeout: 30000 }, () => {
    async function stopDuringTool(
      names: string[],
      text: string,
      cause: ChatStopCause = "author_stop",
      change?: () => void,
      errors: Partial<Record<number, string>> = {},
      options: {
        // 停止ボタンからの停止（作者の停止の印を立てる）。
        origin?: "author_button";
        // 停止の前に行う処理（描画フレームを進めるなど）。
        beforeStop?: () => void;
        // 本文が画面に出るのを待つか（既定は待つ）。
        waitForRender?: boolean;
        // 停止の処理を差し替える（切替の action で止める）。
        stop?: () => void;
        regenerate?: string;
        stopOnNextSend?: boolean;
        // 道具ごとの入力（提案の本文が記録に入らないことを見るため）。
        inputs?: Record<string, Record<string, unknown>>;
      } = {},
    ) {
      const tools = names.map((name, i) => ({
        type: "tool_use",
        name,
        id: `call-${i}`,
        input: options.inputs?.[name] ?? {},
      }));
      m.send
        .mockReset()
        .mockResolvedValue({ blocks: [], stopReason: "end_turn" })
        .mockImplementationOnce(
          async (_messages, _tools, { chatMessageId, executionId }) => ({
            blocks: [
              ...(text ? [{ type: "text", content: text }] : []),
              ...tools,
            ],
            stopReason: "tool_use",
            agentAuthorityCapabilities: Object.fromEntries(
              tools.map(({ id }) => [
                id,
                {
                  capability: "cap",
                  executionId,
                  chatMessageId,
                  mainOwnedProvenanceId: "source",
                },
              ]),
            ),
          }),
        );
      if (options.stopOnNextSend) {
        m.send.mockImplementationOnce(async () => {
          useChatStore.getState().stopGeneration(cause, options.origin);
          throw new Error("送信を中断");
        });
      }
      m.tool.mockReset().mockImplementation(async (name, toolCallId) => {
        if (!options.stopOnNextSend && toolCallId === tools.at(-1)!.id) {
          options.beforeStop?.();
          // 本文ありの回は描画フレームで本文が反映されてから停止する。
          if (text && options.waitForRender !== false) {
            await vi.waitFor(
              () => {
                expect(useChatStore.getState().messages.at(-1)?.content).toBe(
                  text,
                );
              },
              { timeout: process.env.CI ? 5000 : 1000 },
            );
          }
          if (options.stop) options.stop();
          else useChatStore.getState().stopGeneration(cause, options.origin);
          change?.();
        }
        const error = errors[Number(toolCallId.slice("call-".length))];
        return {
          name,
          toolCallId,
          content: null,
          summary: error ?? "成功",
          tokensUsed: 5,
          error,
        };
      });
      if (options.regenerate)
        await useChatStore.getState().regenerate(options.regenerate);
      else await useChatStore.getState().sendMessage("依頼");
      expect(m.tool.mock.calls.map(([name]) => name)).toEqual(
        names.filter((name) => name !== "undeclared"),
      );
      expect(m.send).toHaveBeenCalledTimes(options.stopOnNextSend ? 2 : 1);
      const { runAgentLoop } = await import("@/features/chat/agent/agentLoop");
      const result = vi.mocked(runAgentLoop).mock.results.at(-1)!.value;
      const loop = options.stopOnNextSend ? undefined : await result;
      if (!options.stopOnNextSend) expect(loop.stoppedReason).toBe("aborted");
      const saved = await Promise.all(
        m.save.mock.results.map(({ value }) => value),
      );
      const user = saved.find((message) => message.role === "user");
      const assistants = saved.filter(
        (message) => message.role === "assistant",
      );
      const assistant = assistants.at(-1);
      return {
        loop,
        user,
        assistants,
        assistant,
        metadata: JSON.parse(assistant?.metadata ?? "{}"),
      };
    }

    it.each([false, true])(
      "本文ありの作者停止で成功を保存する（通知=%s）",
      async (notify) => {
        m.notify = notify;
        const { assistant, metadata, loop } = await stopDuringTool(
          ["update_event"],
          "応答",
        );
        expect(assistant.content).toBe("応答");
        expect(metadata).toMatchObject({
          stopped: true,
          tool_calls: [{ name: "update_event", resultSummary: "成功" }],
        });
        expect(metadata.tool_calls).toEqual(loop.toolCallRecords);
      },
    );

    it.each([
      [false, "create_codex_entry"],
      [true, "create_codex_entry"],
      [false, "create_snippet"],
      [true, "create_snippet"],
    ] as const)(
      "本文なしの予約行を開き直せる（通知=%s、%s）",
      async (notify, name) => {
        m.notify = notify;
        const { user, assistant, metadata } = await stopDuringTool([name], "");
        expect(user.content).toBe("依頼");
        expect(assistant.content).toBe("");
        expect(metadata).toMatchObject({
          stopped: true,
          tool_calls: [{ name, resultSummary: "成功" }],
        });
        expect(visibleChatRows([user, assistant], false)).toEqual([
          user,
          assistant,
        ]);
      },
    );

    it.each(["apply_ai_tree_plan", "update_event", "update_codex_entry"])(
      "本文も予約もない作者停止で %s の成功を画面と会話に残す",
      async (name) => {
        const { user, assistants, assistant, loop, metadata } =
          await stopDuringTool([name], "");
        expect(user.content).toBe("依頼");
        expect(assistants).toHaveLength(1);
        expect(assistant).toMatchObject({
          content: "",
          recordTimelapse: false,
        });
        expect(loop.toolCallRecords).toMatchObject([{ name }]);
        expect(metadata).toEqual({
          stopped: true,
          tool_calls: loop.toolCallRecords,
        });
        expect(useChatStore.getState().messages.at(-1)?.metadata).toBe(
          assistant.metadata,
        );
        expect(visibleChatRows([user, assistant], false)).toEqual([
          user,
          assistant,
        ]);
        expect(m.timelapse).toHaveBeenCalledExactlyOnceWith([
          expect.objectContaining({ role: "user" }),
        ]);
        expect(m.title).not.toHaveBeenCalled();
        expect(recordAiUsage).not.toHaveBeenCalled();
      },
    );

    it.each([
      { notify: false, stopOnNextSend: false },
      { notify: true, stopOnNextSend: false },
      { notify: false, stopOnNextSend: true },
    ])(
      "本文なしの成功と読み取り・失敗を一行に残す（通知=$notify、次の送信で中断=$stopOnNextSend）",
      async ({ notify, stopOnNextSend }) => {
        m.notify = notify;
        const names = ["list_events", "update_event", "update_codex_entry"];
        const { assistants, metadata, assistant } = await stopDuringTool(
          names,
          "",
          "author_stop",
          undefined,
          { 1: "失敗" },
          { stopOnNextSend },
        );
        expect(assistants).toHaveLength(1);
        expect(assistant.content).toBe("");
        expect(metadata).toEqual({
          stopped: true,
          tool_calls: names.map((name, index) => ({
            name,
            params: {},
            resultSummary: index === 1 ? "失敗" : "成功",
            tokensUsed: 5,
          })),
        });
        expect(
          JSON.parse(useChatStore.getState().messages.at(-1)!.metadata!),
        ).toEqual(metadata);
        expect(m.timelapse).toHaveBeenCalledExactlyOnceWith([
          expect.objectContaining({ role: "user" }),
        ]);
        expect(m.title).not.toHaveBeenCalled();
        expect(recordAiUsage).not.toHaveBeenCalled();
      },
    );

    it.each(["list_events", "undeclared", "update_event"])(
      "停止前の読み取り・拒否・失敗だけでは行を作らない（%s）",
      async (name) => {
        const { assistants } = await stopDuringTool(
          [name],
          "",
          "author_stop",
          undefined,
          name === "update_event" ? { 0: "" } : {},
          { stopOnNextSend: true },
        );
        expect(assistants).toEqual([]);
      },
    );

    // 提案（stage）と画面の操作（ui）の成功は、本文も予約も無い新しい行には入れない。
    // 書込みの成功と読み取り・失敗は、今のとおり残す。
    const PROPOSAL_MARK = "提案の本文の目印";
    const proposalInputs = { propose_scene_body: { text: PROPOSAL_MARK } };
    const namesWithResults = (
      calls: ReadonlyArray<{ name: string; resultSummary: string }>,
    ) => calls.map(({ name, resultSummary }) => [name, resultSummary]);
    const uiToolCalls = () =>
      JSON.parse(useChatStore.getState().messages.at(-1)!.metadata!).tool_calls;

    it.each([
      "propose_scene_body",
      "run_app_command",
      "apply_layout_preset",
      "propose_setting_change",
    ])(
      "停止前の提案・画面の操作の成功だけでは行を作らない（%s）",
      async (name) => {
        const { assistants } = await stopDuringTool(
          [name],
          "",
          "author_stop",
          undefined,
          {},
          { stopOnNextSend: true },
        );
        expect(assistants).toEqual([]);
        // 画面の行も保存と同じ列にして、提案や画面の操作の記録を出さない。
        expect(uiToolCalls()).toEqual([]);
      },
    );

    it("停止が提案・画面の操作の実行中でも、行を作らず画面の道具の記録も出さない", async () => {
      const { assistants } = await stopDuringTool(
        ["propose_scene_body", "run_app_command"],
        "",
        "author_stop",
        undefined,
        {},
        { inputs: proposalInputs },
      );
      expect(assistants).toEqual([]);
      expect(uiToolCalls()).toEqual([]);
    });

    it("作品切替で明示停止した提案だけの回は、空の行を保存しない", async () => {
      const renderFrames = stubFrames();
      const { assistants } = await stopDuringTool(
        ["propose_scene_body"],
        "",
        "author_stop",
        undefined,
        {},
        {
          inputs: proposalInputs,
          waitForRender: false,
          stop: () => {
            useChatStore.getState().stopGeneration("project_switch");
            useChatStore.getState().setActiveSceneId("other-scene");
            renderFrames();
          },
        },
      );
      expect(assistants).toEqual([]);
    });

    it("本文なしの作者停止で、提案と書込みが同じ回にあれば、停止が書込みの実行中でも書込みの分だけ残す", async () => {
      const { assistant, metadata } = await stopDuringTool(
        [
          "list_events",
          "update_event",
          "propose_scene_body",
          "run_app_command",
          "update_event",
        ],
        "",
        "author_stop",
        undefined,
        { 1: "失敗" },
        { inputs: proposalInputs },
      );
      expect(assistant?.content).toBe("");
      expect(namesWithResults(metadata.tool_calls)).toEqual([
        ["list_events", "成功"],
        ["update_event", "失敗"],
        ["update_event", "成功"],
      ]);
      expect(assistant?.metadata).not.toContain(PROPOSAL_MARK);
      expect(uiToolCalls()).toEqual(metadata.tool_calls);
    });

    it("本文なしの作者停止で、提案と書込みが同じ回にあれば、次の送信で止めても書込みの分だけ残す", async () => {
      const { assistant, metadata } = await stopDuringTool(
        ["list_events", "propose_scene_body", "update_event"],
        "",
        "author_stop",
        undefined,
        {},
        { stopOnNextSend: true, inputs: proposalInputs },
      );
      expect(assistant?.content).toBe("");
      expect(namesWithResults(metadata.tool_calls)).toEqual([
        ["list_events", "成功"],
        ["update_event", "成功"],
      ]);
      expect(assistant?.metadata).not.toContain(PROPOSAL_MARK);
      expect(uiToolCalls()).toEqual(metadata.tool_calls);
    });

    it("出典の予約がある回は、書込みがあっても提案の成功を今のとおり残す", async () => {
      const { assistant, metadata } = await stopDuringTool(
        ["propose_scene_body", "create_snippet", "update_event"],
        "",
        "author_stop",
        undefined,
        {},
        { inputs: proposalInputs },
      );
      expect(assistant?.content).toBe("");
      expect(namesWithResults(metadata.tool_calls)).toEqual([
        ["propose_scene_body", "成功"],
        ["create_snippet", "成功"],
        ["update_event", "成功"],
      ]);
      expect(uiToolCalls()).toEqual(metadata.tool_calls);
    });

    it("停止後の失敗は画面にも保存にも加えない", async () => {
      const { loop, metadata } = await stopDuringTool(
        ["update_event", "update_codex_entry"],
        "",
        "author_stop",
        undefined,
        { 1: "失敗" },
      );
      expect(loop.toolCallRecords).toMatchObject([{ name: "update_event" }]);
      expect(metadata.tool_calls).toEqual(loop.toolCallRecords);
      expect(
        JSON.parse(useChatStore.getState().messages.at(-1)!.metadata!)
          .tool_calls,
      ).toEqual(loop.toolCallRecords);
    });

    it.each(["update_event", "create_snippet"])(
      "本文のない再生成の置換は予約の有無で決まる（%s）",
      async (name) => {
        const user = {
          id: "prior-user",
          role: "user",
          content: "依頼",
          sessionId: session.id,
          createdAt: session.createdAt,
        } as const;
        const previous = {
          ...user,
          id: "prior-answer",
          role: "assistant",
          content: "前の返事",
        } as const;
        const rows = new Map<string, string>([[previous.id, previous.content]]);
        useChatStore.setState({ messages: [user, previous] });
        const add = m.save.getMockImplementation()!;
        m.save.mockImplementation(async (...args) => {
          const row = await add(...args);
          if (row.role === "assistant") rows.set(row.id, row.content);
          return row;
        });
        m.remove.mockImplementation(async (id) => rows.delete(id));
        const { assistant } = await stopDuringTool(
          [name],
          "",
          "author_stop",
          undefined,
          {},
          { regenerate: previous.id },
        );
        const expected =
          name === "create_snippet"
            ? [assistant.id]
            : [previous.id, assistant.id];
        expect([...rows.keys()]).toEqual(expected);
        expect(
          useChatStore
            .getState()
            .messages.filter((m) => m.role === "assistant")
            .map((m) => m.id),
        ).toEqual(expected);
      },
    );

    it.each([false, true])(
      "本文なしの行の保存を再試行しても同じ行を一度だけ確定する（次の送信で中断=%s）",
      async (stopOnNextSend) => {
        const add = m.save.getMockImplementation()!;
        const rows: string[] = [];
        let failed = false;
        m.save.mockImplementation(async (...args) => {
          if (args[1] === "assistant" && !failed) {
            failed = true;
            throw new Error("保存失敗");
          }
          const saved = await add(...args);
          rows.push(saved.id);
          return saved;
        });
        try {
          // stopDuringTool は最初に失敗した保存の結果も読む。
          await expect(
            stopDuringTool(
              ["update_event"],
              "",
              "author_stop",
              undefined,
              {},
              {
                stopOnNextSend,
              },
            ),
          ).rejects.toThrow("保存失敗");
          if (stopOnNextSend) {
            expect(pendingCompletedTurnPersistence.has()).toBe(true);
            await pendingCompletedTurnPersistence.retry();
          }
          expect(m.save.mock.calls.map(([, role]) => role)).toEqual([
            "user",
            "assistant",
            "assistant",
          ]);
          expect(m.save.mock.calls[1]).toEqual(m.save.mock.calls[2]);
          expect(rows).toEqual(
            useChatStore.getState().messages.map(({ id }) => id),
          );
          expect(pendingCompletedTurnPersistence.has()).toBe(false);
        } finally {
          pendingCompletedTurnPersistence.discard();
        }
      },
    );

    it.each([
      ["run_app_command", "author_stop"],
      ["update_event", "project_switch"],
      ["update_event", "workspace_switch"],
      ["update_event", "window_close"],
    ] as const)("対象外の停止後は記録しない（%s、%s）", async (name, cause) => {
      const { loop, metadata } = await stopDuringTool([name], "応答", cause);
      expect(loop.toolCallRecords).toEqual([]);
      expect(metadata.tool_calls).toEqual([]);
    });

    for (const [name, text] of [
      ["update_event", "応答"],
      ["create_codex_entry", ""],
    ] as const) {
      it.each(changes)(
        `作者停止の後に%s: ${name} を記録しない`,
        async (_label, change) => {
          const { loop, assistants, metadata } = await stopDuringTool(
            [name],
            text,
            "author_stop",
            change,
          );
          expect(loop.toolCallRecords).toEqual([]);
          if (assistants.length) expect(metadata.tool_calls ?? []).toEqual([]);
        },
      );
    }

    it.each([
      [false, ""],
      [true, ""],
      [false, "応答"],
      [true, "応答"],
    ] as const)(
      "混在する成功を予約行に保存する（通知=%s、本文=%s）",
      async (notify, text) => {
        m.notify = notify;
        const names = ["create_codex_entry", "update_event"];
        const { loop, metadata } = await stopDuringTool(names, text);
        expect(loop.toolCallRecords).toMatchObject(
          names.map((name) => ({ name })),
        );
        expect(
          JSON.parse(useChatStore.getState().messages.at(-1)!.metadata!)
            .tool_calls,
        ).toEqual(loop.toolCallRecords);
        expect(metadata.tool_calls).toEqual(loop.toolCallRecords);
      },
    );

    it.each([false, true])(
      "本文なしの予約行は停止前の作成失敗を残し、停止後の出典の成功を足す（通知=%s）",
      async (notify) => {
        m.notify = notify;
        const { metadata } = await stopDuringTool(
          ["create_codex_entry", "create_snippet"],
          "",
          "author_stop",
          undefined,
          { 0: "失敗" },
        );
        expect(metadata.tool_calls).toMatchObject([
          { name: "create_codex_entry", resultSummary: "失敗" },
          { name: "create_snippet", resultSummary: "成功" },
        ]);
      },
    );

    // 停止の前に終わった道具（読み取り・失敗・成功）は、基点と同じく本文なしの予約行に残る。
    // 停止の後は承認対象の成功だけを足す。
    it.each([
      ["create_snippet", false, [["create_snippet", "成功"]]],
      ["create_snippet", true, []],
      ["update_event", false, [["update_event", "成功"]]],
      ["list_events", false, []],
    ] as const)(
      "本文なしの作者停止は停止前の道具を残し、停止後は承認対象の成功だけを足す（最後=%s、失敗=%s）",
      async (last, failing, added) => {
        const { assistant, metadata, loop } = await stopDuringTool(
          ["list_events", "create_codex_entry", "update_event", last],
          "",
          "author_stop",
          undefined,
          { 1: "失敗", ...(failing ? { 3: "失敗" } : {}) },
        );
        expect(assistant?.content).toBe("");
        expect(metadata.tool_calls.slice(0, 3)).toEqual(
          loop.toolCallRecords.slice(0, 3),
        );
        expect(
          metadata.tool_calls.map(
            (record: { name: string; resultSummary: string }) => [
              record.name,
              record.resultSummary,
            ],
          ),
        ).toEqual([
          ["list_events", "成功"],
          ["create_codex_entry", "失敗"],
          ["update_event", "成功"],
          ...added,
        ]);
      },
    );

    it("本文ありの作者停止では、提案の成功も今のとおり残す", async () => {
      const renderFrames = stubFrames();
      const { assistant, metadata } = await stopDuringTool(
        ["propose_scene_body", "update_event"],
        "応答",
        "author_stop",
        undefined,
        {},
        {
          origin: "author_button",
          beforeStop: renderFrames,
          inputs: proposalInputs,
        },
      );
      expect(assistant?.content).toBe("応答");
      expect(namesWithResults(metadata.tool_calls)).toEqual([
        ["propose_scene_body", "成功"],
        ["update_event", "成功"],
      ]);
    });

    // 描画フレームを手で進める。進めるまで、届いた本文は画面に出ない。
    function stubFrames() {
      const pending: Array<() => void> = [];
      vi.stubGlobal("requestAnimationFrame", (callback: () => void) =>
        pending.push(callback),
      );
      vi.stubGlobal("cancelAnimationFrame", () => undefined);
      return () => pending.splice(0).forEach((callback) => callback());
    }

    it("描画の前に作者が止めた本文も、描画の後に止めた回と同じ本文と道具の記録で保存する", async () => {
      const renderFrames = stubFrames();
      const rendered = await stopDuringTool(
        ["update_event"],
        "応答",
        "author_stop",
        undefined,
        {},
        { origin: "author_button", beforeStop: renderFrames },
      );
      expect(useChatStore.getState().messages.at(-1)?.content).toBe("応答");
      setup(false);
      stubFrames();
      const pending = await stopDuringTool(
        ["update_event"],
        "応答",
        "author_stop",
        undefined,
        {},
        { origin: "author_button", waitForRender: false },
      );
      expect(rendered.metadata.tool_calls).toMatchObject([
        { name: "update_event", resultSummary: "成功" },
      ]);
      expect(useChatStore.getState().messages.at(-1)?.content).toBe("応答");
      expect(rendered.assistant?.content).toBe("応答");
      expect(pending.assistant?.content).toBe(rendered.assistant?.content);
      expect(pending.metadata.tool_calls).toEqual(rendered.metadata.tool_calls);
      expect(pending.metadata.tool_calls).toEqual(pending.loop.toolCallRecords);
    });

    // 作者が止めた後に場面を切り替え、切り替えの直後に描画フレームを進める。
    // 本文の反映が走っても、新しい画面へ入らないことを見る。道具は書込みと読み取りの二通り。
    it.each(["update_event", "list_events"] as const)(
      "作者が止めた後に場面を切り替えても、描画の前の本文を新しい画面へ入れない（道具=%s）",
      async (name) => {
        const renderFrames = stubFrames();
        let assistantId: string | undefined;
        await stopDuringTool(
          [name],
          "応答",
          "author_stop",
          () => {
            assistantId = useChatStore
              .getState()
              .messages.find((message) => message.role === "assistant")?.id;
            useChatStore.getState().setActiveSceneId("other-scene");
            renderFrames();
          },
          {},
          { origin: "author_button", waitForRender: false },
        );
        expect(useChatStore.getState().activeSceneId).toBe("other-scene");
        expect(assistantId).toBeDefined();
        const { messages } = useChatStore.getState();
        expect(messages.some((message) => message.id === assistantId)).toBe(
          false,
        );
        expect(
          messages.some((message) => message.content.includes("応答")),
        ).toBe(false);
      },
    );

    it("作品切替で明示停止した回は、描画の前の本文を画面に入れない", async () => {
      const renderFrames = stubFrames();
      await stopDuringTool(
        ["update_event"],
        "応答",
        "author_stop",
        undefined,
        {},
        {
          waitForRender: false,
          stop: () => {
            useChatStore.getState().stopGeneration("project_switch");
            useChatStore.getState().setActiveSceneId("other-scene");
            renderFrames();
          },
        },
      );
      expect(useChatStore.getState().activeSceneId).toBe("other-scene");
      expect(
        useChatStore
          .getState()
          .messages.some((message) => message.content.includes("応答")),
      ).toBe(false);
    });

    it("権限確認の失敗で中断すると描画待ちの本文と道具を画面にも保存にも加えない", async () => {
      stubFrames();
      const coordinator = await import("@/features/chat/turn/turnCoordinator");
      const { stopTurnForAuthorityChange } =
        await import("./chatSessionAuthority");
      const create = vi.spyOn(coordinator, "createTurnControl");
      const { assistants, loop } = await stopDuringTool(
        ["update_event"],
        "応答",
        "author_stop",
        undefined,
        {},
        {
          waitForRender: false,
          stop: () => {
            stopTurnForAuthorityChange(create.mock.results.at(-1)!.value);
          },
        },
      );
      expect(loop.toolCallRecords).toEqual([]);
      expect(assistants).toEqual([]);
      const message = useChatStore.getState().messages.at(-1)!;
      expect(message.content).toBe("");
      expect(JSON.parse(message.metadata!).tool_calls).toEqual([]);
    });

    it.each(["window_close", "project_switch", "workspace_switch"] as const)(
      "%s の停止時に描画待ちの本文と道具を画面にも保存にも加えない",
      async (cause) => {
        stubFrames();
        const { assistants, loop } = await stopDuringTool(
          ["update_event"],
          "応答",
          cause,
          undefined,
          {},
          { waitForRender: false },
        );
        expect(loop.toolCallRecords).toEqual([]);
        expect(assistants).toEqual([]);
        expect(useChatStore.getState().messages.at(-1)?.content).toBe("");
        expect(
          JSON.parse(useChatStore.getState().messages.at(-1)!.metadata!)
            .tool_calls,
        ).toEqual([]);
      },
    );

    // 作者のボタン以外の停止（origin なし）は、描画の前の本文を画面にも保存にも入れない。
    it("作者のボタン以外の停止では、描画の前の本文を画面にも保存にも入れない", async () => {
      stubFrames();
      const { assistant } = await stopDuringTool(
        ["update_event"],
        "応答",
        "author_stop",
        undefined,
        {},
        {
          waitForRender: false,
          stop: () => useChatStore.getState().stopGeneration(),
        },
      );
      expect(
        useChatStore
          .getState()
          .messages.some((message) => message.content.includes("応答")),
      ).toBe(false);
      expect(assistant?.content ?? "").not.toContain("応答");
    });
  });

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
