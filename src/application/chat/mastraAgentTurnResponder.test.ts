import { beforeEach, describe, expect, it, vi } from "vitest";

const response = vi.hoisted(() => ({
  holdStickies: vi.fn(async () => {}),
  listen: vi.fn(),
  answer: vi.fn(),
  help: {
    getUiStateTool: vi.fn(),
    getAppHelpIndexTool: vi.fn(),
    getAppHelpTool: vi.fn(),
  },
  chatAgent: {
    createAskUserToolHandler: vi.fn(),
    createUiOperationLimitHandler: vi.fn(),
  },
  toolExecutors: { executeTool: vi.fn() },
  showFigureTool: vi.fn(),
  showPageTool: vi.fn(),
}));

vi.mock("@/lib/mastraAgentTurn", () => ({
  listenMastraAgentTurnQuestion: response.listen,
  answerMastraAgentTurnQuestion: response.answer,
}));
vi.mock("@/features/chat/agent/appHelpTools", () => response.help);
vi.mock("@/features/chat/agent/chatFigureTools", () => ({
  showFigureTool: response.showFigureTool,
  showPageTool: response.showPageTool,
}));
vi.mock("./chatAgentToolHandlers", () => response.chatAgent);
vi.mock("./mastraWriteCompletion", () => ({
  holdEventStickies: response.holdStickies,
}));
vi.mock("@/features/chat/agent/toolExecutors", () => response.toolExecutors);
vi.mock("@/features/commands/commandContext", () => ({
  getRegisteredCommandContext: () => ({ phoneWorkspace: false }),
}));
vi.mock("@/features/chat/agent/askUser", () => ({
  dismissedAskUserResult: (toolCallId: string, dismissNote: string) => ({
    toolCallId,
    name: "ask_user",
    content: { answers: [], dismissed: true },
    summary: dismissNote,
    tokensUsed: 0,
  }),
}));

import {
  HOLD_EVENT_STICKIES,
  RESERVE_REPLY_ROW,
  type MastraAgentTurnQuestionPayload,
} from "@/../electron/shared/mastraAgentTurnWire";
import { useLayoutStore } from "@/features/layout/layoutStore";
import {
  createTurnControl,
  createTurnCoordinator,
  createTurnRequest,
} from "@/features/chat/turn/turnCoordinator";
import {
  registerMastraAgentTurnResponder,
  type ReserveReplyRow,
} from "./mastraAgentTurnResponder";
import { createChatUserQuestionRuntime } from "./chatUserQuestionRuntime";

describe("registerMastraAgentTurnResponder", () => {
  let receive!: (payload: MastraAgentTurnQuestionPayload) => void;

  beforeEach(() => {
    vi.clearAllMocks();
    response.listen.mockImplementation(async (callback) => {
      receive = callback;
      return vi.fn();
    });
    response.answer.mockResolvedValue({ kind: "accepted", requestId: "req-1" });
    response.help.getUiStateTool.mockResolvedValue({
      name: "get_ui_state",
      content: { settingsOpen: false },
      summary: "Current UI state",
      tokensUsed: 3,
    });
    response.chatAgent.createUiOperationLimitHandler.mockReturnValue(
      () => null,
    );
  });

  it("図を回の作品・場面で解決し、書込みに渡さず結果と別の欄に返す", async () => {
    const scope = { projectId: "work", currentSceneId: "scene" };
    const args = { title: "図", nodes: [], edges: [] };
    const figure = { ...args, version: 1, kind: "relation", note: null };
    const content = { shown: true, fixes: [] };
    response.showFigureTool.mockResolvedValue({
      content,
      figure,
      summary: "shown",
      tokensUsed: 1,
    });
    const unregister = await registerMastraAgentTurnResponder(
      "turn-1",
      vi.fn(),
      {} as never,
      scope,
    );
    receive({
      turnId: "turn-1",
      requestId: "req-1",
      toolCallId: "f",
      toolName: "show_figure",
      args,
      deadlineAt: Date.now() + 10000,
    });
    await vi.waitFor(() =>
      expect(response.answer).toHaveBeenCalledWith({
        requestId: "req-1",
        result: expect.objectContaining({
          content,
          figure,
          toolCallId: "f",
          name: "show_figure",
        }),
      }),
    );
    expect(response.showFigureTool).toHaveBeenCalledWith(args, scope);
    expect(response.toolExecutors.executeTool).not.toHaveBeenCalled();
    unregister();
  });

  it("ページの参照は回の作品と場面で解決する", async () => {
    const scope = { projectId: "work", currentSceneId: "scene" };
    const args = { title: "題", summary: "概要", html: "文", refs: [] };
    const page = { ...args, version: 1, kind: "html" };
    const content = { shown: true, fixes: [] };
    response.showPageTool.mockResolvedValue({
      content,
      page,
      summary: "Page shown.",
      tokensUsed: 1,
    });
    const unregister = await registerMastraAgentTurnResponder(
      "turn-1",
      vi.fn(),
      {} as never,
      scope,
    );
    receive({
      turnId: "turn-1",
      requestId: "req-1",
      toolCallId: "p",
      toolName: "show_page",
      args,
      deadlineAt: Date.now() + 10000,
    });
    await vi.waitFor(() =>
      expect(response.answer).toHaveBeenCalledWith({
        requestId: "req-1",
        result: expect.objectContaining({ name: "show_page", page, content }),
      }),
    );
    expect(response.showPageTool).toHaveBeenCalledWith(args, scope);
    unregister();
  });

  it("does not start an expired tool handler", async () => {
    const unregister = await registerMastraAgentTurnResponder(
      "turn-1",
      () => {},
      {} as never,
    );

    receive({
      turnId: "turn-1",
      requestId: "req-1",
      toolCallId: "tool-1",
      toolName: "get_ui_state",
      args: {},
      deadlineAt: Date.now() - 1,
    });

    await vi.waitFor(() => expect(response.answer).toHaveBeenCalledOnce(), {
      timeout: 10_000,
    });
    expect(response.help.getUiStateTool).not.toHaveBeenCalled();
    expect(response.answer).toHaveBeenCalledWith({
      requestId: "req-1",
      result: expect.objectContaining({ error: expect.any(String) }),
    });
    unregister();
  });

  it.each([
    ["run_app_command", "runAppCommandTool", { command: "focusScenes" }],
    [
      "apply_layout_preset",
      "applyLayoutPresetTool",
      { preset: "builtin:plan" },
    ],
  ] as const)(
    "準備中に別会話に移ったら %s を実行せず道具のエラーを返す",
    async (toolName, handler, args) => {
      const tools = await import("@/features/chat/agent/appUiTools");
      const execute = vi.spyOn(tools, handler).mockImplementation(() => {
        throw new Error("unexpected execution");
      });
      let visible = true;
      const unregister = await registerMastraAgentTurnResponder(
        "turn-1",
        vi.fn(),
        {} as never,
        undefined,
        () => visible,
      );
      try {
        const question = {
          turnId: "turn-1",
          requestId: "req-1",
          toolCallId: "tool-1",
          toolName,
          args,
          deadlineAt: Date.now() + 10000,
        };
        receive(question);
        visible = false;
        await vi.waitFor(() => expect(response.answer).toHaveBeenCalledOnce());
        expect(execute).not.toHaveBeenCalled();
        expect(response.answer).toHaveBeenCalledWith({
          requestId: "req-1",
          result: expect.objectContaining({
            name: toolName,
            error: `Tool not available this turn: ${toolName}`,
          }),
        });
        // 非表示で届いた要求は、直後に元の会話を開いても実行しない。
        receive({ ...question, requestId: "req-2", toolCallId: "tool-2" });
        visible = true;
        await vi.waitFor(() =>
          expect(response.answer).toHaveBeenCalledTimes(2),
        );
        expect(execute).not.toHaveBeenCalled();
      } finally {
        unregister();
        execute.mockRestore();
      }
    },
  );

  it("refuses a revoked turn before the layout handler can reserve a save", async () => {
    const applyPreset = vi
      .spyOn(useLayoutStore.getState(), "applyPreset")
      .mockImplementation(() => {});
    const assertTurnAuthority = vi.fn(() => {
      if (assertTurnAuthority.mock.calls.length === 3) {
        throw new Error("turn authority changed before handler");
      }
    });
    const unregister = await registerMastraAgentTurnResponder(
      "turn-1",
      assertTurnAuthority,
      {} as never,
    );

    receive({
      turnId: "turn-1",
      requestId: "req-1",
      toolCallId: "tool-1",
      toolName: "apply_layout_preset",
      args: { preset: "builtin:plan" },
      deadlineAt: Date.now() + 10_000,
    });

    await vi.waitFor(() => expect(response.answer).toHaveBeenCalledOnce(), {
      timeout: 10_000,
    });
    expect(applyPreset).not.toHaveBeenCalled();
    expect(response.answer).toHaveBeenCalledWith({
      requestId: "req-1",
      refusal: "authority-revoked",
    });
    expect(assertTurnAuthority).toHaveBeenCalledTimes(3);
    unregister();
    applyPreset.mockRestore();
  });

  it("does not start a handler when unregistered during UI operation setup", async () => {
    const applyPreset = vi
      .spyOn(useLayoutStore.getState(), "applyPreset")
      .mockImplementation(() => {});
    let authorityChecks = 0;
    const assertTurnAuthority = () => {
      authorityChecks++;
      if (authorityChecks === 2) queueMicrotask(() => unregister());
    };
    const unregister = await registerMastraAgentTurnResponder(
      "turn-1",
      assertTurnAuthority,
      {} as never,
    );

    receive({
      turnId: "turn-1",
      requestId: "req-1",
      toolCallId: "tool-1",
      toolName: "apply_layout_preset",
      args: { preset: "builtin:plan" },
      deadlineAt: Date.now() + 10_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      response.chatAgent.createUiOperationLimitHandler,
    ).not.toHaveBeenCalled();
    expect(applyPreset).not.toHaveBeenCalled();
    expect(response.answer).not.toHaveBeenCalled();
    applyPreset.mockRestore();
  });

  it("ignores a question belonging to another turn", async () => {
    const unregister = await registerMastraAgentTurnResponder(
      "turn-1",
      () => {},
      {} as never,
    );

    receive({
      turnId: "turn-2",
      requestId: "req-2",
      toolCallId: "tool-2",
      toolName: "get_ui_state",
      args: {},
      deadlineAt: Date.now() + 10_000,
    });

    expect(response.answer).not.toHaveBeenCalled();
    expect(response.help.getUiStateTool).not.toHaveBeenCalled();
    unregister();
  });

  const delegatedQuestion = {
    turnId: "turn-1",
    requestId: "req-1",
    toolCallId: "call",
    toolName: "propose_scene_body",
    args: {},
    authorization: {
      capability: "cap",
      executionId: "execution",
      chatMessageId: "message",
      mainOwnedProvenanceId: "provenance",
    },
  } as const;

  it.each(["期限切れ", "権限失効"])(
    "委譲の%sは通信失敗後も未実行の通知だけを再送し、no-pending で終える",
    async (reason) => {
      const unregister = await registerMastraAgentTurnResponder(
        "turn-1",
        () => {
          throw new Error("revoked");
        },
        {} as never,
      );
      vi.useFakeTimers();
      try {
        response.answer
          .mockRejectedValueOnce(new Error("offline"))
          .mockResolvedValueOnce({ kind: "invalid-response" })
          .mockResolvedValueOnce({ kind: "refused", reason: "no-pending" });
        receive({
          ...delegatedQuestion,
          deadlineAt: Date.now() + (reason === "期限切れ" ? -1 : 10_000),
        });
        unregister();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(response.answer).toHaveBeenCalledTimes(3);
        expect(response.answer.mock.calls[1]).toEqual(
          response.answer.mock.calls[0],
        );
        expect(response.answer.mock.calls[2]).toEqual(
          response.answer.mock.calls[0],
        );
        expect(response.toolExecutors.executeTool).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("結果を複製できなくても、期限後は送れる終了通知に切り替える", async () => {
    const unregister = await registerMastraAgentTurnResponder(
      "turn-1",
      () => {},
      {} as never,
    );
    const summary = "x".repeat(3998) + "🌲x";
    response.toolExecutors.executeTool.mockResolvedValue({
      content: { invalid: () => {} },
      summary,
      tokensUsed: 1,
    });
    const received = vi.fn();
    response.answer.mockImplementation(async (request) => {
      received(structuredClone(request));
      return { kind: "refused", reason: "no-pending" };
    });
    vi.useFakeTimers();
    try {
      receive({ ...delegatedQuestion, deadlineAt: Date.now() + 10_000 });
      await vi.waitFor(() => expect(response.answer).toHaveBeenCalledOnce());
      expect(response.answer.mock.calls[0]![0].result.summary).toBe(
        "x".repeat(3998) + "…",
      );
      unregister();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(received).toHaveBeenCalledExactlyOnceWith({
        requestId: "req-1",
        result: expect.objectContaining({
          toolCallId: "call",
          error: expect.any(String),
        }),
      });
      expect(response.toolExecutors.executeTool).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["読込中", "実行中"])(
    "委譲の%sに解除しても未実行か完了を返し、実行中だけ従来経路を止める",
    async (phase) => {
      const coordinator = createTurnCoordinator();
      const control = createTurnControl({
        request: createTurnRequest({
          requestId: "next",
          workspace: null,
          projectId: "p",
          sceneId: null,
          sessionId: "other",
          scope: "project",
          scopeAnchorId: null,
          routeAuthorityKey: null,
        }),
        userMessageId: "user",
        assistantMessageId: "assistant",
        surface: "agent",
        transport: "http",
      });
      let finish!: () => void;
      const writing = new Promise<void>((resolve) => {
        finish = resolve;
      });
      response.toolExecutors.executeTool.mockImplementation(async () => {
        await writing;
        return { content: null, summary: "done", tokensUsed: 1 };
      });
      const unregister = await registerMastraAgentTurnResponder(
        "turn-1",
        () => {},
        {} as never,
      );
      receive({
        turnId: "turn-1",
        requestId: "req-1",
        toolCallId: "call",
        toolName: "propose_scene_body",
        args: {},
        authorization: {
          capability: "cap",
          executionId: "execution",
          chatMessageId: "message",
          mainOwnedProvenanceId: "provenance",
        },
        deadlineAt: Date.now() + 10_000,
      });
      if (phase === "実行中")
        await vi.waitFor(() =>
          expect(response.toolExecutors.executeTool).toHaveBeenCalledOnce(),
        );
      unregister();
      try {
        if (phase === "実行中")
          expect(coordinator.claimExclusive(control)).toBe(false);
      } finally {
        finish();
      }
      await vi.waitFor(() => expect(response.answer).toHaveBeenCalledOnce());
      expect(response.answer).toHaveBeenCalledWith({
        requestId: "req-1",
        ...(phase === "読込中"
          ? { refusal: "authority-revoked" }
          : { result: expect.objectContaining({ toolCallId: "call" }) }),
      });
      expect(response.toolExecutors.executeTool).toHaveBeenCalledTimes(
        phase === "実行中" ? 1 : 0,
      );
      expect(coordinator.claimExclusive(control)).toBe(true);
    },
  );

  it("runs a Main-authorized tree tool through the existing renderer writer and returns its undo id", async () => {
    const authorization = {
      capability: "cap-1",
      executionId: "execution-1",
      chatMessageId: "message-1",
      mainOwnedProvenanceId: "provenance-1",
    };
    response.toolExecutors.executeTool.mockResolvedValue({
      content: {
        createdIds: ["scene-1"],
        movedIds: [],
        renamedIds: [],
        undoId: "undo-1",
      },
      summary: "Applied tree plan",
      tokensUsed: 5,
    });
    const unregister = await registerMastraAgentTurnResponder(
      "turn-1",
      () => {},
      {} as never,
    );

    receive({
      turnId: "turn-1",
      requestId: "req-1",
      toolCallId: "call-tree",
      toolName: "apply_ai_tree_plan",
      args: { kind: "scaffold", ops: [{ op: "create" }] },
      authorization,
      deadlineAt: Date.now() + 10_000,
    });

    await vi.waitFor(() => expect(response.answer).toHaveBeenCalledOnce());
    expect(response.toolExecutors.executeTool).toHaveBeenCalledWith(
      "apply_ai_tree_plan",
      "call-tree",
      { kind: "scaffold", ops: [{ op: "create" }] },
      authorization,
    );
    expect(response.answer).toHaveBeenCalledWith({
      requestId: "req-1",
      result: {
        toolCallId: "call-tree",
        name: "apply_ai_tree_plan",
        content: {
          createdIds: ["scene-1"],
          movedIds: [],
          renamedIds: [],
          undoId: "undo-1",
        },
        summary: "Applied tree plan",
        tokensUsed: 5,
        undoId: "undo-1",
      },
    });
    unregister();
  });

  it("executes a live question and forwards the legacy result with its tool id", async () => {
    const assertTurnAuthority = vi.fn();
    const unregister = await registerMastraAgentTurnResponder(
      "turn-1",
      assertTurnAuthority,
      {} as never,
    );

    receive({
      turnId: "turn-1",
      requestId: "req-1",
      toolCallId: "tool-1",
      toolName: "get_ui_state",
      args: {},
      deadlineAt: Date.now() + 10_000,
    });

    await vi.waitFor(() => expect(response.answer).toHaveBeenCalledOnce(), {
      timeout: 10_000,
    });
    expect(assertTurnAuthority).toHaveBeenCalledTimes(2);
    expect(response.answer).toHaveBeenCalledWith({
      requestId: "req-1",
      result: {
        toolCallId: "tool-1",
        name: "get_ui_state",
        content: { settingsOpen: false },
        summary: "Current UI state",
        tokensUsed: 3,
      },
    });
    unregister();
  });

  describe("削除する出来事の付箋の依頼", () => {
    const ask = () =>
      receive({
        turnId: "turn-1",
        requestId: "req-1",
        toolCallId: "tool-1",
        toolName: HOLD_EVENT_STICKIES,
        args: { eventId: "event-1" },
        deadlineAt: Date.now() + 10_000,
      });
    const register = (assertAuthority: () => void = () => {}) =>
      registerMastraAgentTurnResponder(
        "turn-1",
        assertAuthority,
        {} as never,
        { projectId: "project-1", currentSceneId: null },
        // 別の会話を表示していても控える。
        () => false,
      );
    const result = {
      toolCallId: "tool-1",
      name: HOLD_EVENT_STICKIES,
      content: null,
      summary: "",
      tokensUsed: 0,
    };

    it("控えてから成功を返す", async () => {
      let finish!: () => void;
      response.holdStickies.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      );
      const unregister = await register();
      ask();
      await vi.waitFor(() =>
        expect(response.holdStickies).toHaveBeenCalledExactlyOnceWith(
          "turn-1",
          "project-1",
          "event-1",
        ),
      );
      expect(response.answer).not.toHaveBeenCalled();
      finish();
      await vi.waitFor(() =>
        expect(response.answer).toHaveBeenCalledExactlyOnceWith({
          requestId: "req-1",
          result,
        }),
      );
      unregister();
    });

    it("控えられなければ失敗を返す", async () => {
      response.holdStickies.mockRejectedValueOnce(new Error("no receiver"));
      const unregister = await register();
      ask();
      await vi.waitFor(() =>
        expect(response.answer).toHaveBeenCalledExactlyOnceWith({
          requestId: "req-1",
          result: {
            ...result,
            error: "the sticky notes of the event could not be kept for undo",
          },
        }),
      );
      unregister();
    });

    it("作品や作業場が替わった後は控えない", async () => {
      const unregister = await register(() => {
        throw new Error("changed");
      });
      ask();
      await vi.waitFor(() =>
        expect(response.answer).toHaveBeenCalledExactlyOnceWith({
          requestId: "req-1",
          refusal: "authority-revoked",
        }),
      );
      expect(response.holdStickies).not.toHaveBeenCalled();
      unregister();
    });
  });

  describe("出典に使う返答の行の依頼", () => {
    const ask = () =>
      receive({
        turnId: "turn-1",
        requestId: "req-1",
        toolCallId: "tool-1",
        toolName: RESERVE_REPLY_ROW,
        args: { tool: "create_snippet" },
        deadlineAt: Date.now() + 10_000,
      });
    const register = (
      reserve: ReserveReplyRow | undefined,
      assertAuthority: () => void = () => {},
    ) =>
      registerMastraAgentTurnResponder(
        "turn-1",
        assertAuthority,
        {} as never,
        undefined,
        // 別の会話を表示していても用意する。
        () => false,
        reserve,
      );
    const result = {
      toolCallId: "tool-1",
      name: RESERVE_REPLY_ROW,
      content: null,
      summary: "",
      tokensUsed: 0,
    };

    it.each([
      ["成功", null, {}],
      ["失敗", { error: "row failed" }, { error: "row failed" }],
    ] as const)("結果を返す（%s）", async (_, reserved, fields) => {
      const reserve = vi.fn<ReserveReplyRow>(async () => reserved);
      const unregister = await register(reserve);
      ask();
      // 依頼を受けた同じ処理の中で始める（回の終わりと入れ替わらない）。
      expect(reserve).toHaveBeenCalledExactlyOnceWith(
        "create_snippet",
        "tool-1",
      );
      await vi.waitFor(() =>
        expect(response.answer).toHaveBeenCalledExactlyOnceWith({
          requestId: "req-1",
          result: { ...result, ...fields },
        }),
      );
      expect(response.toolExecutors.executeTool).not.toHaveBeenCalled();
      unregister();
    });

    it("用意する物が無い送信では、失敗を返す", async () => {
      const unregister = await register(undefined);
      ask();
      await vi.waitFor(() =>
        expect(response.answer).toHaveBeenCalledExactlyOnceWith({
          requestId: "req-1",
          result: { ...result, error: "unavailable" },
        }),
      );
      unregister();
    });

    it.each(["依頼の時", "用意した後"])(
      "%sに回が無効なら、無効を返す",
      async (when) => {
        const invalid = () => {
          throw new Error("authority changed");
        };
        const reserve = vi.fn<ReserveReplyRow>(async () => invalid());
        const unregister = await register(
          reserve,
          when === "依頼の時" ? invalid : undefined,
        );
        ask();
        await vi.waitFor(() =>
          expect(response.answer).toHaveBeenCalledExactlyOnceWith({
            requestId: "req-1",
            refusal: "authority-revoked",
          }),
        );
        expect(reserve).toHaveBeenCalledTimes(when === "依頼の時" ? 0 : 1);
        unregister();
      },
    );
  });

  it("解除時は応答していない質問だけを破棄し、ほかの待ちを残す", async () => {
    const runtime = createChatUserQuestionRuntime();
    const set = vi.fn();
    const question = {
      projectId: "project",
      sceneId: "scene",
      sessionId: "session-1",
      toolCallId: "tool-1",
      dismissNote: "Skipped",
      spec: { questions: [] },
    };
    response.chatAgent.createAskUserToolHandler.mockReturnValue(
      () => new Promise((resolve) => runtime.register(question, resolve, set)),
    );
    const unregister = await registerMastraAgentTurnResponder(
      "turn-1",
      () => {},
      {
        runtime,
        set,
        getSessionId: () => "session-1",
        dismissNote: "Skipped",
      } as never,
    );

    receive({
      turnId: "turn-1",
      requestId: "req-1",
      toolCallId: "tool-1",
      toolName: "ask_user",
      args: { questions: [{ question: "Continue?", kind: "text" }] },
      deadlineAt: Date.now() + 30 * 60_000,
    });
    await vi.waitFor(() => expect(set).toHaveBeenCalledOnce());
    const other = vi.fn();
    runtime.register({ ...question, toolCallId: "tool-2" }, other, set);
    runtime.register({ ...question, sessionId: "session-2" }, other, set);
    unregister();
    const pending = set.mock.calls.at(-1)![0].pendingUserQuestionBySession;
    expect(pending.get("session-1").toolCallId).toBe("tool-2");
    expect(pending.get("session-2").toolCallId).toBe("tool-1");
    expect(other).not.toHaveBeenCalled();
    expect(response.answer).not.toHaveBeenCalled();
  });
});
