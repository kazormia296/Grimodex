import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_RUN_CHECKPOINT_COMMAND,
  parseAgentRunCheckpointRequest,
} from "@/../electron/shared/agentRunCheckpointWire";
import {
  parseAgentRunNotifyRequest,
  type AgentRunNotifyRequest,
} from "@/../electron/shared/agentRunLifecycleWire";
import { AGENT_RUN_START_COMMAND_MAX_BYTES } from "@/../electron/shared/agentRunLimits";
import * as chatApi from "@/features/chat/chatApi";
import { DEFAULT_AI_SETTINGS, useAiSettingsStore } from "@/features/chat/store";
import { runAgentLoop } from "@/features/chat/agent/agentLoop";
import { DEFAULT_MAX_USER_QUESTIONS } from "@/features/chat/agent/agentLoopDefaults";
import { executeTool } from "@/features/chat/agent/toolExecutors";
import { useChatStore } from "@/features/chat/chatStore";
import * as routes from "@/features/chat/turn/resolveTurnRoute";
import { setCurrentImeWorkspaceIdentity } from "@/features/ime/workspaceScope";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { notifyAgentRun } from "@/lib/agentRunNotifyApi";
import { chatContextPreparationComposition } from "@/application/composition/chatContextPreparationComposition";
import { acquireQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import { registerChatContextPreparation } from "./chatContextPreparation";
import { pendingCompletedTurnPersistence } from "./pendingCompletedTurnPersistence";

const gate = vi.hoisted(() => ({
  enabled: true,
  runAgentLoop: vi.fn(),
  usage: vi.fn(),
}));
const invokeAgent = vi.hoisted(() => vi.fn());
const invokeCheckpoint = vi.hoisted(() =>
  vi.fn<(request: unknown) => Promise<unknown>>(),
);
vi.mock("./agentRunNotifyAvailability", () => ({
  get AGENT_RUN_NOTIFY_ENABLED() {
    return gate.enabled;
  },
}));
vi.mock("@/lib/agentRunNotifyApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agentRunNotifyApi")>()),
  notifyAgentRun: vi.fn(),
}));
vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    invoke: (...args: Parameters<typeof actual.invoke>) => {
      if (args[0] === "send_agent_message") return invokeAgent(args[1]);
      if (args[0] === "ai_audit_append_batch") return Promise.resolve();
      return args[0] === AGENT_RUN_CHECKPOINT_COMMAND
        ? invokeCheckpoint(args[1])
        : actual.invoke(...args);
    },
  };
});
vi.mock("@/features/chat/agent/agentLoop", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/chat/agent/agentLoop")>();
  return { ...actual, runAgentLoop: vi.fn(actual.runAgentLoop) };
});
vi.mock("@/features/chat/agent/toolExecutors", { spy: true });
vi.mock("@/features/chat/agent/runAgentLoopLazy", () => ({
  runAgentLoop: gate.runAgentLoop,
}));
vi.mock("@/features/chat/contextBuilder", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/chat/contextBuilder")>()),
  ensureTokenizer: async () => {},
}));
vi.mock("@/features/project/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/project/api")>()),
  getProject: async () => ({ id: "project", title: "作品", language: "ja" }),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: gate.usage,
}));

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
const reply = {
  blocks: [{ type: "text" as const, content: "応答" }],
  stopReason: "end_turn" as const,
};
const toolReply = {
  blocks: [
    ...reply.blocks,
    {
      type: "tool_use" as const,
      id: "tool",
      name: "undeclared_tool",
      input: {},
    },
  ],
  stopReason: "tool_use" as const,
};
const notify = vi.mocked(notifyAgentRun);
const refreshContextLayers = vi.fn<
  ReturnType<typeof useChatStore.getState>["refreshContextLayers"]
>(async () => null);
registerChatContextPreparation(chatContextPreparationComposition);

beforeEach(() => {
  vi.clearAllMocks();
  gate.runAgentLoop.mockImplementation((options) => runAgentLoop(options));
  gate.enabled = true;
  notify.mockReset().mockResolvedValue("recorded");
  invokeCheckpoint.mockReset().mockResolvedValue({ status: "recorded" });
  setCurrentImeWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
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
    activeSceneId: "scene",
    threadFocusOverride: null,
    activeProjectId: session.projectId,
    activeSessionId: session.id,
    sessions: [session],
    messages: [],
    chatScope: "scene",
    scopeAnchorId: null,
    agentMode: true,
    ragEnabled: false,
    refreshContextLayers,
  });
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
    }),
  );
  vi.spyOn(chatApi, "sendAgentMessage").mockResolvedValue(reply);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  pendingCompletedTurnPersistence.discard({ kind: "all" });
});

function savedRoles() {
  return vi.mocked(chatApi.addMessage).mock.calls.map(([, role]) => role);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("AgentRun の開始から保存まで", () => {
  it("OpenAI の gpt-5.4 で思考がオンの回は道具と Responses 指定を送る", async () => {
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "openai",
        model: "gpt-5.4",
        thinkingEnabled: true,
        modelApiVariant: null,
      },
    });
    vi.mocked(chatApi.sendAgentMessage).mockRestore();
    invokeAgent.mockResolvedValueOnce(reply);
    const workspace = useWorkspaceStore.getState().activeWorkspacePath;
    useWorkspaceStore.setState({ activeWorkspacePath: "/workspace" });
    try {
      await useChatStore.getState().sendMessage("年表を読んで");
      expect(invokeAgent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          tools: expect.arrayContaining([
            expect.objectContaining({ name: expect.any(String) }),
          ]),
          provider: "openai",
          model: "gpt-5.4",
          reasoningEnabled: true,
          apiVariant: "responses",
          requestMaxOutputTokens: 32_000,
        }),
      );
      // 窓 1,050,000 から、出力の 32,000 を引いた分の 30%。
      expect(vi.mocked(runAgentLoop).mock.calls[0]![0].tokenBudget).toBe(
        305_400,
      );
    } finally {
      useWorkspaceStore.setState({ activeWorkspacePath: workspace });
    }
  });

  it("passes the parent loop's result cap to the chronicle tool", async () => {
    vi.mocked(chatApi.sendAgentMessage).mockResolvedValueOnce({
      blocks: [
        { type: "tool_use", name: "list_events", id: "events", input: {} },
      ],
      stopReason: "tool_use",
    });
    vi.mocked(executeTool).mockResolvedValueOnce({
      name: "list_events",
      toolCallId: "events",
      content: { events: [] },
      summary: "0 events",
      tokensUsed: 5,
    });
    await useChatStore.getState().sendMessage("年表を読んで");
    const [loop] = vi.mocked(runAgentLoop).mock.calls[0]!;
    expect(executeTool).toHaveBeenCalledExactlyOnceWith(
      "list_events",
      "events",
      {},
      undefined,
      expect.objectContaining({
        resultTokenCap: Math.max(1, Math.floor(loop.tokenBudget * 0.25)),
      }),
    );
  });

  async function expectSaved(text: string) {
    const rows = await Promise.all(
      vi.mocked(chatApi.addMessage).mock.results.map(({ value }) => value),
    );
    expect(rows).toMatchObject([
      { sessionId: session.id, role: "user", content: "作者の発言" },
      { sessionId: session.id, role: "assistant", content: text },
    ]);
    return rows;
  }

  function startQuestion() {
    const create = vi.spyOn(routes, "createTurnControl");
    vi.mocked(chatApi.sendAgentMessage).mockResolvedValueOnce({
      stopReason: "tool_use",
      blocks: [
        { type: "text", content: "途中" },
        {
          type: "tool_use",
          name: "ask_user",
          id: "ask",
          input: { questions: [{ question: "質問" }] },
        },
      ],
    });
    const sending = useChatStore.getState().sendMessage("作者の発言");
    const waiting = () =>
      useChatStore.getState().pendingUserQuestionBySession.has(session.id);
    const ready = async () => {
      await vi.waitFor(() => expect(waiting()).toBe(true));
      expect(useChatStore.getState().isStreaming).toBe(true);
      return create.mock.results[0]!.value as ReturnType<
        typeof routes.createTurnControl
      >;
    };
    return { sending, waiting, ready };
  }

  it.each([
    "会話",
    "場面",
    "スコープ",
    "focus",
    "プロジェクト",
    "別会話で停止",
    "再読込",
  ])("送信中の質問を残して切り替え、元の会話で続ける（%s）", async (change) => {
    const other = { ...session, id: "other" };
    vi.spyOn(chatApi, "listMessages").mockResolvedValue([]);
    vi.mocked(chatApi.getSessionForProject).mockImplementation(async (id) =>
      id === session.id ? session : other,
    );
    if (change === "focus")
      useChatStore.setState({
        threadFocusOverride: { threadId: "t", title: "注視" },
      });
    const { ready, sending, waiting } = startQuestion();
    try {
      const turn = await ready();
      await vi.waitFor(() =>
        expect(useChatStore.getState().messages.at(-1)?.content).toBe("途中"),
      );
      const chat = useChatStore.getState();
      if (change === "場面") chat.setActiveSceneId("scene-2");
      else if (change === "スコープ") chat.setChatScope("project");
      else if (change === "プロジェクト") chat.setActiveProjectId("project-2");
      else await chat.selectSession(other.id);
      if (change === "プロジェクト") {
        expect(useChatStore.getState().activeProjectId).toBe(session.projectId);
        expect(useChatStore.getState().activeSessionId).toBe(session.id);
      } else {
        expect(useChatStore.getState().activeSessionId).not.toBe(session.id);
        expect(useChatStore.getState().messages).toEqual([]);
      }
      if (change === "別会話で停止") chat.stopGeneration();
      expect(waiting()).toBe(true);
      expect(turn.aborted).toBe(false);
      if (change === "場面") chat.setActiveSceneId("scene");
      if (change === "スコープ") chat.setChatScope("scene");
      if (change === "プロジェクト") chat.setActiveProjectId(session.projectId);
      await chat.selectSession(session.id);
      expect(useChatStore.getState().activeSessionId).toBe(session.id);
      expect(useChatStore.getState().messages).toMatchObject([
        { role: "user", content: "作者の発言" },
        { role: "assistant", content: "途中" },
      ]);
      chat.resolveUserQuestion({
        answers: [{ questionIndex: 0, question: "質問", text: "回答" }],
      });
      expect(waiting()).toBe(false);
      if (change === "再読込") useChatStore.setState({ messages: [] });
      await sending;
      expect(turn.aborted).toBe(false);
      expect(chatApi.sendAgentMessage).toHaveBeenCalledTimes(2);
      const saved = await expectSaved("途中\n\n応答");
      if (change !== "再読込")
        expect(useChatStore.getState().messages).toMatchObject(saved);
    } finally {
      if (waiting()) useChatStore.getState().stopGeneration();
      await sending;
    }
  });

  it.each(["project", "folder"] as const)(
    "%s の質問待ちで場面を替えたまま答えても、発言・回答・返答を保存して表示する",
    async (chatScope) => {
      const nodeId = chatScope === "folder" ? "folder" : null;
      const owner = { ...session, nodeId };
      vi.spyOn(chatApi, "listMessages").mockResolvedValue([]);
      vi.mocked(chatApi.getSessionForProject).mockResolvedValue(owner);
      useChatStore.setState({
        chatScope,
        scopeAnchorId: nodeId,
        sessions: [owner],
      });
      const { ready, sending, waiting } = startQuestion();
      try {
        await ready();
        useChatStore.getState().setActiveSceneId("scene-2");
        expect(useChatStore.getState()).toMatchObject({
          activeSceneId: "scene-2",
          activeSessionId: session.id,
        });
        expect(waiting()).toBe(true);
        const answer = {
          answers: [{ questionIndex: 0, question: "質問", text: "回答" }],
        };
        useChatStore.getState().resolveUserQuestion(answer);
        await sending;
        const saved = await expectSaved("途中\n\n応答");
        const { metadata } = vi.mocked(chatApi.addMessage).mock.calls[1][3]!;
        expect(JSON.parse(metadata!)).toMatchObject({
          tool_calls: [
            { name: "ask_user", resultSummary: JSON.stringify(answer) },
          ],
        });
        expect(useChatStore.getState().messages).toMatchObject([
          saved[0],
          { ...saved[1], metadata },
        ]);
        expect(waiting()).toBe(false);
      } finally {
        if (waiting()) useChatStore.getState().stopGeneration();
        await sending;
      }
    },
  );

  it("保存中に別会話へ移っても元の返答の使用量を記録し、一覧の元の会話だけに題名を付ける", async () => {
    const origin = { ...session, titleManual: 0 };
    const other = { ...session, id: "other" };
    useChatStore.setState({ sessions: [origin] });
    vi.mocked(chatApi.getSessionForProject).mockResolvedValue(origin);
    const update = vi
      .spyOn(chatApi, "updateSessionTitleIfAutomatic")
      .mockResolvedValue(true);
    const title = vi
      .spyOn(chatApi, "generateSessionTitle")
      .mockResolvedValue("題");
    const add = vi.mocked(chatApi.addMessage);
    const save = add.getMockImplementation()!;
    add.mockImplementationOnce(async (...args) => {
      useChatStore.setState({
        activeSessionId: other.id,
        sessions: [other, origin],
        messages: [],
      });
      return save(...args);
    });
    await useChatStore.getState().sendMessage("作者の発言");
    const [, assistant] = await expectSaved("応答");
    expect(gate.usage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        surface: "agent",
        projectId: session.projectId,
        refId: assistant.id,
        traceId: assistant.id,
      }),
    );
    expect(title).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(useChatStore.getState().sessions).toEqual([
        other,
        { ...origin, title: "題" },
      ]),
    );
    expect(update).toHaveBeenCalledExactlyOnceWith(session.id, "題");
    expect(useChatStore.getState().messages).toEqual([]);
  });

  it.each([session.id, "other"])(
    "回答待ちに表示中の会話（%s）の行は編集できず、回答後に元の回を保存する",
    async (sessionId) => {
      gate.enabled = false;
      const remove = vi
        .spyOn(chatApi, "deleteMessages")
        .mockResolvedValue(undefined);
      const { ready, sending, waiting } = startQuestion();
      try {
        const turn = await ready();
        if (sessionId !== session.id) {
          vi.mocked(chatApi.getSessionForProject).mockResolvedValueOnce({
            ...session,
            id: sessionId,
          });
          vi.spyOn(chatApi, "listMessages")
            .mockResolvedValue([])
            .mockResolvedValueOnce([
              {
                sessionId,
                id: "u",
                role: "user",
                content: "発言",
                createdAt: "1",
              },
              {
                sessionId,
                id: "a",
                role: "assistant",
                content: "返答",
                createdAt: "2",
              },
            ]);
          await useChatStore.getState().selectSession(sessionId);
        }
        const chat = useChatStore.getState();
        expect(chat.messages).toMatchObject([
          { sessionId, role: "user" },
          { sessionId, role: "assistant" },
        ]);
        for (const row of chat.messages)
          expect(chat.editUserMessage(row.id)).toEqual({ content: "" });
        expect(remove).not.toHaveBeenCalled();
        expect(useChatStore.getState().messages).toBe(chat.messages);
        expect(waiting()).toBe(true);
        expect(turn.aborted).toBe(false);
        if (sessionId !== session.id) await chat.selectSession(session.id);
        chat.resolveUserQuestion({
          answers: [{ questionIndex: 0, question: "質問", text: "回答" }],
        });
        await sending;
        const saved = await expectSaved("途中\n\n応答");
        expect(useChatStore.getState().messages).toMatchObject(saved);
      } finally {
        if (waiting()) useChatStore.getState().stopGeneration();
        await sending;
      }
    },
  );

  it.each(["author_stop", "project_switch"] as const)(
    "元の会話の読込み中に停止した回は保存した行だけを重ねる（%s）",
    async (cause) => {
      const loading = deferred();
      const other = { ...session, id: "other" };
      vi.mocked(chatApi.getSessionForProject).mockImplementation(async (id) =>
        id === session.id ? session : other,
      );
      const list = vi.spyOn(chatApi, "listMessages").mockResolvedValue([]);
      const { ready, sending, waiting } = startQuestion();
      try {
        const turn = await ready();
        const chat = useChatStore.getState();
        await chat.selectSession(other.id);
        list.mockImplementationOnce(async () => {
          await loading.promise;
          return [];
        });
        const returning = chat.selectSession(session.id);
        await vi.waitFor(() => expect(list).toHaveBeenCalledWith(session.id));
        expect(turn.rows).toBeDefined();
        chat.stopGeneration(cause);
        await sending;
        expect(turn.aborted).toBe(true);
        const saved = cause === "author_stop" ? await expectSaved("途中") : [];
        if (cause === "project_switch")
          expect(chatApi.addMessage).not.toHaveBeenCalled();
        loading.resolve();
        await returning;
        expect(useChatStore.getState()).toMatchObject({
          activeSessionId: session.id,
          messages: saved,
          isLoadingMessages: false,
        });
      } finally {
        loading.resolve();
        if (waiting()) useChatStore.getState().stopGeneration();
        await sending;
      }
    },
  );

  it("回答待ちの回の行を直接削除できない", async () => {
    gate.enabled = false;
    const remove = vi
      .spyOn(chatApi, "deleteMessages")
      .mockResolvedValue(undefined);
    const { ready, sending } = startQuestion();
    try {
      await ready();
      const chat = useChatStore.getState();
      for (const row of chat.messages) await chat.deleteMessage(row.id);
      expect(remove).not.toHaveBeenCalled();
      expect(useChatStore.getState().messages).toHaveLength(2);
    } finally {
      useChatStore.getState().stopGeneration();
      await sending;
    }
  });

  it.each([
    ["codex", "codex", "entry.delete"],
    ["snippet", "snippet", "snippet.delete"],
    ["folder", "tree", "tree.node.delete"],
  ] as const)(
    "%s の質問は別会話を表示中も起点の外部削除で止まる",
    async (chatScope, domain, opType) => {
      const { reloadExternalLists } =
        await import("@/features/concurrency/externalWriteListReloads");
      const { registerExternalWriteProjectors } =
        await import("@/application/externalWrites/externalWriteProjectors");
      registerExternalWriteProjectors({
        reloadForeshadows: vi.fn(),
        bumpChronicleRevision: vi.fn(),
        reloadPlotThreads: vi.fn(),
        reloadLabels: vi.fn(),
        reloadProjects: vi.fn(),
      });
      const owner = {
        ...session,
        nodeId: chatScope === "folder" ? "anchor" : null,
        codexAnchorId: chatScope === "codex" ? "anchor" : null,
        snippetAnchorId: chatScope === "snippet" ? "anchor" : null,
      };
      vi.mocked(chatApi.getSessionForProject).mockResolvedValue(owner);
      useChatStore.setState({
        chatScope,
        scopeAnchorId: "anchor",
        sessions: [owner],
      });
      const remove = (entityId: string) =>
        reloadExternalLists(new Set([domain]), session.projectId, () => true, [
          {
            id: 1,
            eventUid: "event",
            projectId: session.projectId,
            sessionId: "external",
            sequence: 1,
            domain,
            opType,
            entityType: chatScope,
            entityId,
            sceneId: null,
            payload: JSON.stringify({ deletedIds: [entityId] }),
            timestamp: 1,
            prevHash: "0",
            hash: "1",
          },
        ]);
      const { ready, sending, waiting } = startQuestion();
      try {
        const turn = await ready();
        expect(
          useChatStore.getState().pendingUserQuestionBySession.get(session.id)
            ?.sceneId,
        ).toBeNull();
        useChatStore.getState().setChatScope("project");
        await remove("other");
        expect(waiting()).toBe(true);
        expect(turn.aborted).toBe(false);
        await remove("anchor");
        expect(waiting()).toBe(false);
        expect(turn.aborted).toBe(true);
      } finally {
        if (waiting()) useChatStore.getState().stopGeneration();
        await sending;
      }
    },
  );

  it.each(["tree.node.delete", "tree.aiPlanUndo", "grid"])(
    "外部削除で focus 中の起点が消えた時だけ質問と回を閉じる（%s）",
    async (opType) => {
      const { processExternalEventsForTest } =
        await import("@/features/concurrency/externalWriteFeed");
      const { registerExternalWriteProjectors } =
        await import("@/application/externalWrites/externalWriteProjectors");
      registerExternalWriteProjectors({
        reloadForeshadows: vi.fn(),
        bumpChronicleRevision: vi.fn(),
        reloadPlotThreads: vi.fn(),
        reloadLabels: vi.fn(),
        reloadProjects: vi.fn(),
      });
      const reload = (id: string) =>
        processExternalEventsForTest(
          [
            {
              id: 1,
              eventUid: "event",
              projectId: session.projectId,
              sessionId: "external",
              sequence: 1,
              domain: opType === "grid" ? "grid" : "tree",
              opType,
              entityType:
                opType === "tree.aiPlanUndo" ? "tree_plan" : "tree_node",
              entityId: "parent",
              sceneId: null,
              payload: JSON.stringify(
                opType === "tree.aiPlanUndo"
                  ? { affectedIds: [id] }
                  : { deletedIds: ["parent", id] },
              ),
              timestamp: 1,
              prevHash: "0",
              hash: "1",
            },
          ],
          session.projectId,
        );
      const tree = useTreeStore.getState();
      useTreeStore.setState({
        activeSceneId: "scene",
        nodes: [
          { id: "scene", nodeType: "scene" } as (typeof tree.nodes)[number],
        ],
        reloadTreeOrThrow: vi.fn().mockResolvedValue(undefined),
      });
      useChatStore.setState({
        threadFocusOverride: { threadId: "t", title: "注視" },
      });
      // 描画フレームが来る前に削除が通知されても、受け取った本文は回に残る。
      vi.stubGlobal("requestAnimationFrame", () => 1);
      const { ready, sending, waiting } = startQuestion();
      try {
        const turn = await ready();
        useChatStore.getState().setActiveSceneId("other");
        await reload("other");
        expect(waiting()).toBe(true);
        expect(turn.aborted).toBe(false);
        if (opType !== "tree.node.delete")
          useTreeStore.setState({
            reloadTreeOrThrow: async () =>
              useTreeStore.setState({ activeSceneId: "fallback", nodes: [] }),
          });
        await reload("scene");
        expect(waiting()).toBe(false);
        expect(turn.aborted).toBe(true);
      } finally {
        if (useChatStore.getState().pendingUserQuestionBySession?.size)
          useChatStore.getState().stopGeneration();
        await sending;
        vi.unstubAllGlobals();
        useTreeStore.setState(tree);
      }
      expect(chatApi.sendAgentMessage).toHaveBeenCalledOnce();
      await expectSaved("途中");
    },
  );

  it("結果、質問、回答、計数を順に送り、遅い通知も次の送信より先に通す", async () => {
    const firstCut = deferred();
    invokeCheckpoint.mockImplementationOnce(() => firstCut.promise);
    const transport = vi.mocked(chatApi.sendAgentMessage);
    transport.mockResolvedValueOnce({
      ...toolReply,
      blocks: [
        ...toolReply.blocks,
        {
          type: "tool_use",
          id: "ask",
          name: "ask_user",
          input: { questions: [{ question: "  次は？  " }] },
        },
      ],
    });
    const sending = useChatStore.getState().sendMessage("作者の発言");
    try {
      await vi.waitFor(() =>
        expect(
          useChatStore.getState().pendingUserQuestionBySession.get(session.id)
            ?.toolCallId,
        ).toBe("ask"),
      );
      useChatStore.getState().dismissUserQuestion();
      await vi.waitFor(() => expect(invokeCheckpoint).toHaveBeenCalledOnce());
      expect(transport).toHaveBeenCalledOnce();
    } finally {
      firstCut.resolve();
      useChatStore.getState().dismissUserQuestion();
      await sending;
    }
    const requests = invokeCheckpoint.mock.calls.flat();
    const parsed = requests.map(parseAgentRunCheckpointRequest);
    expect(parsed).toEqual(requests);
    expect(parsed).toMatchObject([
      {
        expectedWorkspacePath: "/workspace",
        cut: { kind: "tool_result", toolUseId: "tool" },
      },
      {
        cut: {
          kind: "question",
          toolUseId: "ask",
          spec: {
            questions: [
              {
                question: "次は？",
                kind: "text",
                options: [],
                allowFreeText: false,
              },
            ],
          },
        },
      },
      { cut: { kind: "tool_result", toolUseId: "ask" } },
      {
        cut: {
          kind: "counters",
          counters: {
            totalCalls: 1,
            userQuestionCalls: 1,
            research: { callCount: 0 },
            uiOperations: { attempts: 0 },
            ir: { calls: 0, chars: 0 },
          },
        },
      },
    ]);
    expect(invokeCheckpoint.mock.invocationCallOrder.at(-1)).toBeLessThan(
      transport.mock.invocationCallOrder[1],
    );
    const late = parsed[0]?.cut;
    if (late?.kind !== "tool_result") throw new Error("結果の cut がない");
    vi.mocked(runAgentLoop).mock.lastCall?.[0].onCheckpoint?.(late);
    await vi.dynamicImportSettled();
    expect(invokeCheckpoint).toHaveBeenCalledTimes(4);
  });

  it("通知が返らなくても３秒で次の送信に進み、各通知の上限の後に closed を送る", async () => {
    const transport = vi.mocked(chatApi.sendAgentMessage);
    transport
      .mockResolvedValueOnce(toolReply)
      .mockRejectedValueOnce(new Error("通信失敗"));
    const firstInvoke = deferred();
    invokeCheckpoint.mockImplementation(() => {
      firstInvoke.resolve();
      return new Promise(() => {});
    });
    const originalLoop = vi.mocked(runAgentLoop).getMockImplementation()!;
    vi.mocked(runAgentLoop).mockImplementationOnce((options) => {
      vi.useFakeTimers();
      return originalLoop(options);
    });
    const sending = useChatStore.getState().sendMessage("作者の発言");
    try {
      await firstInvoke.promise;
      expect(invokeCheckpoint).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(2_999);
      expect(transport).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(transport).toHaveBeenCalledTimes(2);
      expect(invokeCheckpoint).toHaveBeenCalledTimes(2);
      expect(notify.mock.calls.map(([request]) => request.event)).toEqual([
        "start",
      ]);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(notify.mock.calls.map(([request]) => request.event)).toEqual([
        "start",
        "closed",
      ]);
    } finally {
      if (vi.isFakeTimers()) await vi.runAllTimersAsync();
      await sending;
    }
  });

  it.each(["invalid", "refused", "通信失敗"] as const)(
    "途中経過の %s で再送せず、生成と保存を続ける",
    async (failure) => {
      invokeCheckpoint.mockImplementationOnce(() =>
        failure === "通信失敗"
          ? Promise.reject(new Error(failure))
          : Promise.resolve({ status: failure }),
      );
      vi.mocked(chatApi.sendAgentMessage).mockResolvedValueOnce(toolReply);
      await useChatStore.getState().sendMessage("作者の発言");
      expect(
        invokeCheckpoint.mock.calls.map(
          ([request]) => parseAgentRunCheckpointRequest(request)?.cut.kind,
        ),
      ).toEqual(["tool_result", "counters"]);
      expect(chatApi.sendAgentMessage).toHaveBeenCalledTimes(2);
      expect(savedRoles()).toEqual(["user", "assistant"]);
    },
  );

  it("wire の検証を通らない途中経過を送らず、後続の計数は送る", async () => {
    vi.mocked(chatApi.sendAgentMessage).mockResolvedValueOnce({
      ...toolReply,
      blocks: toolReply.blocks.map((block) =>
        block.type === "tool_use" ? { ...block, id: "" } : block,
      ),
    });
    await useChatStore.getState().sendMessage("作者の発言");
    expect(invokeCheckpoint).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        cut: expect.objectContaining({ kind: "counters" }),
      }),
    );
    expect(chatApi.sendAgentMessage).toHaveBeenCalledTimes(2);
  });

  it("preflight と文脈準備と実際のループの値を最初の送信の前に一度だけ通知する", async () => {
    const mentions = {
      mentionedSceneIds: ["scene-2"],
      mentionedCodexIds: ["codex"],
    };
    vi.mocked(chatApi.sendAgentMessage).mockResolvedValueOnce(toolReply);
    await useChatStore
      .getState()
      .sendMessage(" 作者の発言\n続き ", " 命令\n", mentions);
    expect(useChatStore.getState().error).toBeNull();

    const [request] = notify.mock.calls[0]!;
    const [context] = refreshContextLayers.mock.calls[0]!;
    const [loop] = vi.mocked(runAgentLoop).mock.calls[0]!;
    const [user, assistant] = useChatStore.getState().messages;
    expect(context?.mentionedSceneIds).not.toBe(mentions.mentionedSceneIds);
    expect(context?.mentionedCodexIds).not.toBe(mentions.mentionedCodexIds);
    expect(parseAgentRunNotifyRequest(request).ok).toBe(true);
    expect(request).toMatchObject({
      event: "start",
      userMessage: user.content,
      w0: {
        userCreatedAt: user.createdAt,
        assistantCreatedAt: assistant.createdAt,
        turn: {
          activeSceneId: context?.preparationSeed?.activeSceneId,
          effectiveSceneId: context?.preparationSeed?.effectiveSceneId,
          mentionedSceneIds: context?.mentionedSceneIds,
          mentionedCodexIds: context?.mentionedCodexIds,
          commandInstruction: context?.commandInstruction,
        },
        limits: {
          tokenBudget: loop.tokenBudget,
          maxToolCalls: loop.maxToolCalls,
          maxUserQuestions: loop.maxUserQuestions ?? DEFAULT_MAX_USER_QUESTIONS,
        },
      },
    });
    expect(vi.mocked(chatApi.sendAgentMessage)).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls.map(([request]) => request.event)).toEqual([
      "start",
      "finalizing",
      "finalized",
    ]);
    expect(notify.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(chatApi.sendAgentMessage).mock.invocationCallOrder[0],
    );
    expect(savedRoles()).toEqual(["user", "assistant"]);
  });

  it.each(["旗閉鎖", "命令の上限超過", "invalid", "unrecorded"] as const)(
    "%s でも生成し、作者の発言・応答の順に保存する",
    async (condition) => {
      gate.enabled = condition !== "旗閉鎖";
      if (condition === "invalid" || condition === "unrecorded") {
        notify.mockResolvedValueOnce(condition);
      }
      const commandInstruction =
        condition === "命令の上限超過"
          ? "猫".repeat(Math.floor(AGENT_RUN_START_COMMAND_MAX_BYTES / 3) + 1)
          : undefined;
      const mentionedSceneIds = ["scene-2"];
      vi.mocked(chatApi.sendAgentMessage).mockResolvedValueOnce(toolReply);

      await useChatStore
        .getState()
        .sendMessage("作者の発言", commandInstruction, { mentionedSceneIds });

      expect(chatApi.sendAgentMessage).toHaveBeenCalledTimes(2);
      if (!gate.enabled) {
        expect(
          vi.mocked(runAgentLoop).mock.lastCall?.[0].onCheckpoint,
        ).toBeUndefined();
        expect(refreshContextLayers.mock.lastCall?.[0]?.mentionedSceneIds).toBe(
          mentionedSceneIds,
        );
      }
      expect(invokeCheckpoint).not.toHaveBeenCalled();
      expect(savedRoles()).toEqual(["user", "assistant"]);
      expect(vi.mocked(chatApi.addMessage).mock.calls[0]?.[2]).toBe(
        "作者の発言",
      );
      expect(notify.mock.calls.map(([request]) => request.event)).toEqual(
        condition === "invalid" || condition === "unrecorded" ? ["start"] : [],
      );
    },
  );

  it.each([
    ["完了", ["finalizing", "finalized"], ["user", "assistant"]],
    ["例外", ["closed"], ["user"]],
    ["手動停止の保存成功", ["finalizing", "finalized"], ["user"]],
    ["手動停止の保存失敗", ["finalizing"], ["user", "user"]],
    ["プロジェクト切替", ["closed"], ["user"]],
    ["権限喪失による放棄", ["closed"], []],
  ] as const)(
    "開始応答が２秒を過ぎた回の %s で、保存と通知を所定の順序で行う",
    async (ending, events, roles) => {
      vi.useFakeTimers();
      const dispatched = deferred();
      const committed = deferred();
      let activeOperation: string | undefined;
      const addMessage = vi.mocked(chatApi.addMessage);
      const saveMessage = addMessage.getMockImplementation()!;
      if (ending === "手動停止の保存失敗") {
        addMessage.mockRejectedValue(new Error("作者の発言の保存に失敗"));
      }
      notify.mockImplementation(async (request: AgentRunNotifyRequest) => {
        if (request.event === "start") {
          dispatched.resolve();
          await committed.promise;
          activeOperation = request.operationId;
        } else {
          await committed.promise;
          if (request.operationId !== activeOperation) return "unrecorded";
          if (request.event !== "finalizing") activeOperation = undefined;
        }
        return "recorded";
      });
      if (ending === "例外") {
        vi.mocked(chatApi.sendAgentMessage).mockRejectedValueOnce(
          new Error("送信エラー"),
        );
      } else if (ending !== "完了") {
        vi.mocked(chatApi.sendAgentMessage)
          .mockResolvedValueOnce(toolReply)
          .mockImplementationOnce(async () => {
            if (ending === "権限喪失による放棄") {
              useChatStore.setState({ activeProjectId: "別のプロジェクト" });
            } else {
              useChatStore
                .getState()
                .stopGeneration(
                  ending === "プロジェクト切替"
                    ? "project_switch"
                    : "author_stop",
                );
            }
            return toolReply;
          });
      }
      const pending = useChatStore.getState().sendMessage("作者の発言");
      await Promise.race([dispatched.promise, pending]);
      expect(notify).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(chatApi.sendAgentMessage).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(chatApi.sendAgentMessage).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      committed.resolve();
      await pending;

      expect(savedRoles()).toEqual(roles);
      expect(notify.mock.calls.map(([request]) => request.event)).toEqual([
        "start",
        ...events,
      ]);
      if (ending !== "完了" && ending !== "例外") {
        await expect(
          vi.mocked(runAgentLoop).mock.results[0]?.value,
        ).resolves.toMatchObject({ stoppedReason: "aborted" });
      }
      const operationId = notify.mock.calls[0]![0].operationId;
      if (ending === "プロジェクト切替") {
        expect(notify).toHaveBeenLastCalledWith(
          expect.objectContaining({
            event: "closed",
            word: "project_switch",
          }),
        );
      }
      if (ending === "権限喪失による放棄") {
        expect(notify).toHaveBeenLastCalledWith(
          expect.objectContaining({
            event: "closed",
            word: "abandoned",
            operationId,
          }),
        );
      }
      if (ending === "手動停止の保存成功" || ending === "手動停止の保存失敗") {
        expect(notify).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            event: "finalizing",
            operationId,
            word: "author_stop",
          }),
        );
        expect(notify.mock.invocationCallOrder[1]).toBeLessThan(
          addMessage.mock.invocationCallOrder[0],
        );
        if (ending === "手動停止の保存失敗") {
          expect(activeOperation).toBe(operationId);
          expect(pendingCompletedTurnPersistence.has()).toBe(true);
          addMessage.mockImplementation(saveMessage);
          await pendingCompletedTurnPersistence.retry();
          expect(pendingCompletedTurnPersistence.has()).toBe(false);
          expect(addMessage.mock.lastCall).toEqual(addMessage.mock.calls[0]);
          expect(notify.mock.calls.map(([request]) => request.event)).toEqual([
            "start",
            "finalizing",
            "finalized",
          ]);
        }
        expect(notify.mock.invocationCallOrder[2]).toBeGreaterThan(
          addMessage.mock.invocationCallOrder.at(-1)!,
        );
      }
      expect(activeOperation).toBeUndefined();
    },
  );

  it("文脈の準備が返した露出の記録を、最初の途中経過として一度だけ送る", async () => {
    const injectionExposure = {
      items: [
        {
          entryId: "codex",
          entryVersion: 1,
          appliedPhases: [],
          released: false,
        },
      ],
      unrecorded: false,
    };
    refreshContextLayers.mockResolvedValue({
      prompt: "system",
      totalTokens: 1,
      layers: [],
      contextPlan: undefined as never,
      fullyInjectedIds: [],
      contextWindowUsage: null,
      injectionExposure,
    });
    vi.mocked(chatApi.sendAgentMessage).mockResolvedValueOnce(toolReply);
    await useChatStore.getState().sendMessage("作者の発言");
    expect(useChatStore.getState().error).toBeNull();
    await vi.dynamicImportSettled();

    const requests = invokeCheckpoint.mock.calls.flat();
    const cuts = requests.map(
      (request) => parseAgentRunCheckpointRequest(request)?.cut,
    );
    expect(cuts[0]).toEqual({ kind: "injection", ...injectionExposure });
    expect(cuts.filter((cut) => cut?.kind === "injection")).toHaveLength(1);
    expect(chatApi.sendAgentMessage).toHaveBeenCalledTimes(2);
  });
});

describe("画面が回を手放すときの通知", () => {
  it.each([
    ["完了側・書込み不可", true, false, ["start", "closed"]],
    ["例外側・書込み不可", true, true, ["start", "closed"]],
    ["完了側・旗閉鎖", false, false, []],
    ["例外側・旗閉鎖", false, true, []],
  ] as const)(
    "%s で放棄し、既存の書込み条件を保つ",
    async (_label, enabled, rejects, events) => {
      gate.enabled = enabled;
      vi.mocked(chatApi.sendAgentMessage).mockImplementationOnce(async () => {
        useChatStore.setState({ activeProjectId: "別のプロジェクト" });
        if (rejects) throw new Error("接続が失われた");
        return reply;
      });

      await useChatStore.getState().sendMessage("作者の発言");

      expect(chatApi.sendAgentMessage).toHaveBeenCalledOnce();
      expect(savedRoles()).toEqual([]);
      expect(notify.mock.calls.map(([request]) => request.event)).toEqual(
        events,
      );
      if (enabled) {
        expect(notify).toHaveBeenLastCalledWith(
          expect.objectContaining({ event: "closed", word: "abandoned" }),
        );
      }
    },
  );

  it.each([
    ["ループが中断", false],
    ["送信が例外", true],
  ] as const)(
    "%s した回は受領分を保存してから放棄を一度通知する",
    async (_label, rejects) => {
      vi.mocked(chatApi.sendAgentMessage)
        .mockResolvedValueOnce(toolReply)
        .mockImplementationOnce(async () => {
          useAiSettingsStore.setState({ chatModelOverride: "別のモデル" });
          if (rejects) throw new Error("応答を失った");
          return toolReply;
        });

      await useChatStore.getState().sendMessage("作者の発言");

      expect(savedRoles()).toEqual(["user", "assistant"]);
      expect(notify.mock.calls.map(([request]) => request.event)).toEqual([
        "start",
        "closed",
      ]);
      expect(notify).toHaveBeenLastCalledWith(
        expect.objectContaining({ event: "closed", word: "abandoned" }),
      );
      expect(notify.mock.invocationCallOrder[1]).toBeGreaterThan(
        vi.mocked(chatApi.addMessage).mock.invocationCallOrder.at(-1)!,
      );
    },
  );

  it.each(["project_switch", "workspace_switch", "window_close"] as const)(
    "記録済みの %s は固有の語で一度だけ通知する",
    async (cause) => {
      vi.mocked(chatApi.sendAgentMessage).mockImplementationOnce(async () => {
        useChatStore.getState().stopGeneration(cause);
        return toolReply;
      });

      await useChatStore.getState().sendMessage("作者の発言");

      expect(savedRoles()).toEqual([]);
      expect(notify.mock.calls.map(([request]) => request.event)).toEqual([
        "start",
        "closed",
      ]);
      expect(notify).toHaveBeenLastCalledWith(
        expect.objectContaining({ event: "closed", word: cause }),
      );
    },
  );

  it("応答行がない正常完了では作者の行を保存して完了を一度通知する", async () => {
    vi.mocked(chatApi.sendAgentMessage).mockResolvedValueOnce({
      ...reply,
      blocks: [],
    });

    await useChatStore.getState().sendMessage("作者の発言");

    expect(savedRoles()).toEqual(["user"]);
    expect(notify.mock.calls.map(([request]) => request.event)).toEqual([
      "start",
      "closed",
    ]);
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ event: "closed", word: "completed" }),
    );
    expect(notify.mock.invocationCallOrder[1]).toBeGreaterThan(
      vi.mocked(chatApi.addMessage).mock.invocationCallOrder[0],
    );
  });

  it("開始応答を待つ間に静止に入った回を送信せずに中断する", async () => {
    const started = deferred();
    const acknowledge = deferred();
    notify.mockImplementationOnce(async () => {
      started.resolve();
      await acknowledge.promise;
      return "recorded";
    });
    const pending = useChatStore.getState().sendMessage("作者の発言");
    await Promise.race([started.promise, pending]);
    expect(notify).toHaveBeenCalledOnce();
    const lease = acquireQuiescenceLease("workspace-open");
    try {
      acknowledge.resolve();
      await pending;
      expect(chatApi.sendAgentMessage).not.toHaveBeenCalled();
      expect(savedRoles()).toEqual([]);
      expect(notify.mock.calls.map(([request]) => request.event)).toEqual([
        "start",
        "closed",
      ]);
      expect(notify).toHaveBeenLastCalledWith(
        expect.objectContaining({ event: "closed", word: "abandoned" }),
      );
    } finally {
      lease.release();
    }
  });
});
