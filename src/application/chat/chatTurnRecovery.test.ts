import { describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@/features/chat/chatTypes";
import type { ChatTurnRuntime } from "./chatTurnRuntime";
import type { ChatState } from "./chatStoreTypes";
import {
  createAuthorStopToolRecords,
  createTurnRecovery,
} from "./chatTurnRecovery";
import { createChatTurnRuntime } from "./chatTurnRuntime";
import {
  createTurnControl,
  createTurnRequest,
} from "@/features/chat/turn/turnCoordinator";
import type { ChatStopCause } from "@/lib/activeTurnStopRegistry";
import { cliFailureCases } from "@/features/chat/cliFailure.testSupport";
import { CodexContextReadError } from "@/features/chat/context/codexContextReadError";
import i18next, { changeUiLanguage } from "@/lib/i18n";
import { chatFailure } from "./chatStoreSupport";
import "@/features/chat/cliFailureTranslations";

describe("createTurnRecovery", () => {
  it("persists the captured completed turn and retains its retry callback", async () => {
    const userMessage = {
      id: "user-1",
      sessionId: "session-1",
      role: "user",
      content: "hello",
      createdAt: "1",
    } as ChatMessage;
    const assistantMessage = {
      id: "assistant-1",
      sessionId: "session-1",
      role: "assistant",
      content: "answer",
      createdAt: "2",
    } as ChatMessage;
    let persistenceInput:
      | Parameters<ChatTurnRuntime["persistCompletedTurn"]>[0]
      | undefined;
    const persistCompletedTurn = vi.fn(async (input) => {
      persistenceInput = input;
    });
    const recovery = createTurnRecovery({
      runtime: {
        persistCompletedTurn,
      } as unknown as ChatTurnRuntime,
      turnId: "turn-1",
      workspaceIdentity: null,
      projectId: "project-1",
      userMessage,
      content: "hello",
      chatApi: {
        getSessionForProject: vi.fn(),
        addMessage: vi.fn(),
        generateSessionTitle: vi.fn(),
        saveMessagePrompt: vi.fn(),
        updateSessionTitleIfAutomatic: vi.fn(),
      },
      get: () => ({ sessions: [] }) as unknown as ChatState,
      set: vi.fn(),
      getSessionId: () => "session-1",
      isCapturedWorkspaceCurrent: () => true,
      isCapturedProjectCurrent: () => true,
      isCurrentTurn: () => true,
      isAborted: () => false,
      transportStarted: () => false,
      isAgentPath: false,
      transport: "http",
      chatScope: "project",
      scopeAnchorId: null,
      assistantMessage,
      getObservedResponseText: () => "",
      model: "model-1",
      routeModel: undefined,
      isAiFeatureBlockedByPolicy: () => false,
      isWriteRestrictedByLicense: () => false,
      chatFailure,
      aiFailureToastText: () => "failed",
      toast: { error: vi.fn(), warning: vi.fn() },
      i18next: { t: (key) => key },
      debugLog: { error: vi.fn(), warn: vi.fn() },
      errorDetail: String,
    });
    const retry = vi.fn(async () => {});

    await recovery.persistCompletedTurn({
      retry,
      sessionId: "session-1",
      userMetadata: "mentioned",
      assistantMessage,
    });
    await persistenceInput?.retry();

    expect(persistCompletedTurn).toHaveBeenCalledOnce();
    expect(persistenceInput).toMatchObject({
      turnId: "turn-1",
      projectId: "project-1",
      sessionId: "session-1",
      userMessage: {
        id: "user-1",
        content: "hello",
        metadata: "mentioned",
      },
      assistantMessage: {
        id: "assistant-1",
        content: "answer",
        sessionId: "session-1",
      },
    });
    expect(retry).toHaveBeenCalledOnce();
  });
});

function setupAgentRunRecovery(
  recorded = true,
  authorStop?: ReturnType<typeof createAuthorStopToolRecords>,
) {
  const runtime = createChatTurnRuntime();
  const sessionId = "session-1";
  const userMessage = {
    id: "user-1",
    sessionId,
    role: "user",
    content: "hello",
    createdAt: "1",
  } as ChatMessage;
  const assistantMessage = {
    id: "assistant-1",
    sessionId,
    role: "assistant",
    content: "answer",
    createdAt: "2",
  } as ChatMessage;
  const events: string[] = [];
  const agentRun = {
    start: vi.fn(async () => {}),
    recorded: vi.fn(() => recorded),
    finalizing: vi.fn(async (word: string) => {
      await Promise.resolve();
      events.push(`finalizing:${word}`);
    }),
    finalized: vi.fn(async () => {
      events.push("finalized");
    }),
    closed: vi.fn(async (word: string) => {
      events.push(`closed:${word}`);
    }),
  };
  const chatApi = {
    addMessage: vi.fn(async () => {
      events.push("save user");
      return userMessage;
    }),
    getSessionForProject: vi.fn(),
    generateSessionTitle: vi.fn(),
    saveMessagePrompt: vi.fn(),
    updateSessionTitleIfAutomatic: vi.fn(),
  };
  const get = vi.fn(
    () =>
      ({
        sessions: [],
        messages: [userMessage, assistantMessage],
      }) as unknown as ChatState,
  );
  const set = vi.fn();
  const getSessionId = () => sessionId;
  const debugLog = { error: vi.fn(), warn: vi.fn() };
  const assistantRow = {
    reserved: true,
    keptCreatedAt: vi.fn(() => "2026-12-31T00:00:00.000Z"),
    before: vi.fn(),
    observeText: vi.fn(),
    persist: vi.fn(async () => {
      events.push("save assistant");
      return assistantMessage;
    }),
    finalizeAfterFailure: vi.fn(),
    settleAbandoned: vi.fn(),
  };
  const recovery = createTurnRecovery({
    runtime,
    authorStop,
    turnId: "turn-1",
    workspaceIdentity: null,
    projectId: "project-1",
    userMessage,
    content: userMessage.content,
    chatApi,
    get,
    set,
    getSessionId,
    isCapturedWorkspaceCurrent: () => true,
    isCapturedProjectCurrent: () => true,
    isCurrentTurn: () => true,
    isAborted: () => false,
    transportStarted: () => true,
    isAgentPath: true,
    transport: "http",
    chatScope: "project",
    scopeAnchorId: null,
    assistantMessage,
    getObservedResponseText: () => assistantMessage.content,
    model: "model-1",
    routeModel: undefined,
    isAiFeatureBlockedByPolicy: () => false,
    isWriteRestrictedByLicense: () => false,
    chatFailure,
    aiFailureToastText: String,
    toast: { error: vi.fn(), warning: vi.fn() },
    i18next: { t: (key) => key },
    debugLog,
    errorDetail: String,
    agentRun,
  });
  const persistCompletedTurn = vi.fn(recovery.persistCompletedTurn);
  const sendControl = createTurnControl({
    request: createTurnRequest({
      requestId: "turn-1",
      workspace: null,
      projectId: "project-1",
      sceneId: null,
      sessionId,
      scope: "project",
      scopeAnchorId: null,
      routeAuthorityKey: null,
    }),
    surface: "chat",
    userMessageId: userMessage.id,
    assistantMessageId: assistantMessage.id,
    transport: "http",
  });
  const stoppedArgs = (stopCause: ChatStopCause | undefined) => ({
    canFinalize: () => true,
    get,
    set,
    assistantMessageId: assistantMessage.id,
    getSessionId,
    userMessage,
    content: userMessage.content,
    getPromptSnapshot: () => "",
    getSystemPrompt: () => "",
    getLayers: () => [],
    getTokenCount: () => null,
    getModel: () => "model-1",
    route: null,
    chatApi,
    assistantRow,
    persistCompletedTurn,
    commitAssistantReplacement: vi.fn(async () => {}),
    turnCoordinator: { transition: vi.fn(() => true) },
    sendControl,
    debugLog,
    errorDetail: String,
    agentRun,
    getStopCause: () => stopCause,
  });
  return {
    recovery,
    runtime,
    sessionId,
    assistantMessage,
    events,
    agentRun,
    assistantRow,
    chatApi,
    stoppedArgs,
  };
}

describe("CLI の識別子で失敗した保存済みの回", () => {
  async function checkRecovery(error: Error, expected: string) {
    const userMessage = {
      id: "user-1",
      sessionId: "session-1",
      role: "user",
      content: "hello",
      createdAt: "1",
    } as ChatMessage;
    const assistantMessage = {
      id: "assistant-1",
      sessionId: "session-1",
      role: "assistant",
      content: "",
      createdAt: "2",
    } as ChatMessage;
    const persistCompletedTurn = vi.fn(async () => {});
    const toast = { error: vi.fn(), warning: vi.fn() };
    const recovery = createTurnRecovery({
      runtime: {
        persistCompletedTurn,
      } as unknown as ChatTurnRuntime,
      turnId: "turn-1",
      workspaceIdentity: null,
      projectId: "project-1",
      userMessage,
      content: "hello",
      chatApi: {
        getSessionForProject: vi.fn(),
        addMessage: vi.fn(),
        generateSessionTitle: vi.fn(),
        saveMessagePrompt: vi.fn(),
        updateSessionTitleIfAutomatic: vi.fn(),
      },
      get: () =>
        ({
          chatScope: "folder",
          scopeAnchorId: "anchor-2",
          activeProjectId: "project-1",
          sessions: [],
        }) as unknown as ChatState,
      set: vi.fn(),
      getSessionId: () => "session-1",
      isCapturedWorkspaceCurrent: () => true,
      isCapturedProjectCurrent: () => true,
      isCurrentTurn: () => true,
      isAborted: () => false,
      transportStarted: () => true,
      isAgentPath: false,
      transport: "http",
      chatScope: "folder",
      scopeAnchorId: "anchor-1",
      assistantMessage,
      getObservedResponseText: () => "partial",
      model: "model-1",
      routeModel: undefined,
      isAiFeatureBlockedByPolicy: () => false,
      isWriteRestrictedByLicense: () => false,
      chatFailure,
      aiFailureToastText: () => "failed",
      toast,
      i18next: { t: (key) => key },
      debugLog: { error: vi.fn(), warn: vi.fn() },
      errorDetail: String,
    });

    await expect(recovery.preserveFailedAnchoredTurn(error)).resolves.toBe(
      true,
    );
    expect(persistCompletedTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        assistantMessage: expect.objectContaining({
          metadata: JSON.stringify({ runtime_error: expected }),
        }),
      }),
    );
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(expected);
    expect(toast.warning).not.toHaveBeenCalled();
  }

  it.each(cliFailureCases)(
    "文を toast と保存する行の runtime_error に入れる: %s %s",
    async (locale, code, expected) => {
      await changeUiLanguage(locale);
      try {
        await checkRecovery(new Error(code), expected);
      } finally {
        await changeUiLanguage("ja");
      }
    },
  );

  it("文脈の読取失敗の診断を通知にも保存行にも残さない", async () => {
    await checkRecovery(
      new CodexContextReadError("CLI_OPENCODE_UNSUPPORTED"),
      i18next.t("common.error"),
    );
  });
});

describe("AgentRun recovery hooks", () => {
  it("brackets completed agent persistence with finalizing and finalized", async () => {
    const { recovery, sessionId, assistantMessage, assistantRow, events } =
      setupAgentRunRecovery();
    await recovery.persistAgentTurn({
      sessionId,
      assistantRow,
      lastMessage: assistantMessage,
      terminalWord: "completed",
      promptSnapshot: "",
      layers: [],
      totalTokens: null,
      model: null,
      route: null,
      agentModel: undefined,
      agentTokensIn: null,
      agentTokensOut: null,
      metadata: "{}",
      outputTruncated: false,
      completedNormally: true,
      commitAssistantReplacement: async () => {},
      finalize: async () => {},
    });

    expect(events).toEqual([
      "finalizing:completed",
      "save user",
      "save assistant",
      "finalized",
    ]);
  });

  it.each([{}, { tool_calls: [] }])(
    "本文なしの作者停止で元の記録が %j でも成功を含む列を保存する",
    async (initial) => {
      const authorStop = createAuthorStopToolRecords(
        { aborted: true, stopCause: "author_stop" },
        { savesStoppedTools: () => true, keepsAfterStopAllowed: () => true },
      );
      const call = {
        name: "update_event",
        params: { title: "変更" },
        resultSummary: "成功",
        tokensUsed: 3,
      };
      authorStop.noteCompletion(call, true);
      const { recovery, assistantRow, assistantMessage, stoppedArgs } =
        setupAgentRunRecovery(true, authorStop);
      assistantRow.reserved = false;
      assistantMessage.content = "";
      assistantMessage.metadata = JSON.stringify(initial);
      const args = stoppedArgs("author_stop");
      await recovery.finalizeStoppedAgentTurnAfterTransport(args);
      expect(assistantRow.persist).toHaveBeenCalledExactlyOnceWith(
        assistantMessage.sessionId,
        "",
        expect.objectContaining({
          metadata: expect.stringContaining(JSON.stringify([call])),
        }),
      );
      expect(args.commitAssistantReplacement).not.toHaveBeenCalled();
    },
  );

  it("finalizes only after a retained retry saves successfully", async () => {
    const { recovery, runtime, sessionId, events } = setupAgentRunRecovery();
    const retry = vi.fn(async () => {
      events.push("save");
    });
    retry.mockImplementationOnce(async () => {
      events.push("save attempt");
      throw new Error("storage unavailable");
    });
    await expect(
      recovery.persistCompletedTurn({
        retry,
        sessionId,
        terminalWord: "completed",
      }),
    ).rejects.toThrow("storage unavailable");
    expect(events).toEqual(["finalizing:completed", "save attempt"]);
    expect(runtime.hasPendingCompletedTurnPersistence()).toBe(true);

    await runtime.retryPendingCompletedTurns();
    expect(events).toEqual([
      "finalizing:completed",
      "save attempt",
      "finalizing:completed",
      "save",
      "finalized",
    ]);
    expect(runtime.hasPendingCompletedTurnPersistence()).toBe(false);
  });

  it("persists when both save notifications reject", async () => {
    const { recovery, runtime, sessionId, events, agentRun } =
      setupAgentRunRecovery();
    agentRun.finalizing.mockImplementationOnce(async (word) => {
      events.push(`finalizing:${word}`);
      throw new Error("notifier unavailable");
    });
    agentRun.finalized.mockImplementationOnce(async () => {
      events.push("finalized");
      throw new Error("notifier unavailable");
    });

    await recovery.persistCompletedTurn({
      sessionId,
      terminalWord: "completed",
      retry: async () => {
        events.push("save");
      },
    });
    expect(events).toEqual(["finalizing:completed", "save", "finalized"]);
    expect(runtime.hasPendingCompletedTurnPersistence()).toBe(false);
  });

  it("persists without a notification when the terminal word is absent", async () => {
    const { recovery, sessionId, events } = setupAgentRunRecovery();
    await recovery.persistCompletedTurn({
      sessionId,
      retry: async () => {
        events.push("save");
      },
    });
    expect(events).toEqual(["save"]);
  });

  const switching = [
    "project_switch",
    "workspace_switch",
    "window_close",
  ] as const;
  it.each(switching)(
    "closes a recorded %s without saving rows",
    async (cause) => {
      const { recovery, events, stoppedArgs } = setupAgentRunRecovery();
      const args = stoppedArgs(cause);
      expect(await recovery.finalizeStoppedAgentTurnAfterTransport(args)).toBe(
        true,
      );
      expect(events).toEqual([`closed:${cause}`]);
      expect(args.persistCompletedTurn).not.toHaveBeenCalled();
      expect(args.assistantRow.persist).not.toHaveBeenCalled();
      expect(args.commitAssistantReplacement).not.toHaveBeenCalled();
      expect(args.get).not.toHaveBeenCalled();
      expect(args.set).not.toHaveBeenCalled();
      expect(args.turnCoordinator.transition).not.toHaveBeenCalled();
    },
  );

  it("keeps a recorded switch handled when closed rejects", async () => {
    const { recovery, events, agentRun, stoppedArgs } = setupAgentRunRecovery();
    agentRun.closed.mockRejectedValueOnce(new Error("notifier unavailable"));
    const args = stoppedArgs("project_switch");
    expect(await recovery.finalizeStoppedAgentTurnAfterTransport(args)).toBe(
      true,
    );
    expect(agentRun.closed).toHaveBeenCalledWith("project_switch");
    expect(events).toEqual([]);
    expect(args.persistCompletedTurn).not.toHaveBeenCalled();
  });

  it.each([
    [
      "author_stop",
      ["finalizing:author_stop", "save user", "save assistant", "finalized"],
    ],
    [undefined, ["save user", "save assistant", "closed:abandoned"]],
  ] as const)(
    "停止理由が %s の回では既存の行を保存し、対応する通知を送る",
    async (cause, expected) => {
      const { recovery, events, stoppedArgs } = setupAgentRunRecovery();
      expect(
        await recovery.finalizeStoppedAgentTurnAfterTransport(
          stoppedArgs(cause),
        ),
      ).toBe(true);
      expect(events).toEqual(expected);
    },
  );

  it.each(switching)(
    "記録を確認できない %s の回では既存の行を保存し、切替の語で閉じる",
    async (cause) => {
      const { recovery, events, stoppedArgs } = setupAgentRunRecovery(false);
      expect(
        await recovery.finalizeStoppedAgentTurnAfterTransport(
          stoppedArgs(cause),
        ),
      ).toBe(true);
      expect(events).toEqual([
        "save user",
        "save assistant",
        `closed:${cause}`,
      ]);
    },
  );
});
