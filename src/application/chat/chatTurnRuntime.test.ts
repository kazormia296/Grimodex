import { setImmediate as nextEventLoopTurn } from "node:timers/promises";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { flushStrictQuiescence } from "@/application/lifecycle/quiescenceCoordinator";
import { acquireQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import * as aiAudit from "@/features/ai-audit/api";
import { _pendingAiAuditExecutionCountForTests } from "@/features/ai-audit/executionRegistry";
import {
  addMessage,
  generateSessionTitle,
  getSessionForProject,
  listMessages,
  updateSessionTitleIfAutomatic,
} from "@/features/chat/chatApi";
import { DEFAULT_AI_SETTINGS, useAiSettingsStore } from "@/features/chat/store";
import { resolveChatTurnRoute } from "@/features/chat/turn/resolveTurnRoute";
import { useWorkspaceStore } from "@/features/workspace/store";
import { createBrowserMock } from "@/lib/browser-mock";
import { invoke } from "@/lib/tauri";
import {
  createChatTurnRuntime,
  shouldAbortMastraTurn,
} from "./chatTurnRuntime";
import {
  collectQuiescenceProviderRecovery,
  discardQuiescenceProviders,
} from "@/lib/quiescenceProviders";
import { createRetryableCompletedTurnPersistence } from "./chatTurnPersistence";
import { createPendingCompletedTurnPersistenceRegistry } from "./pendingCompletedTurnPersistence";

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: vi.fn(),
}));

const registeredRuntime = createChatTurnRuntime({
  registerQuiescence: true,
  pendingCompletedTurnPersistence:
    createPendingCompletedTurnPersistenceRegistry(),
});

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function completedTurnInput(turnId: string, retry: () => Promise<void>) {
  return {
    turnId,
    workspaceIdentity: {
      path: "/workspaces/novel",
      openRevision: 1,
    },
    projectId: "project-1",
    sessionId: "session-1",
    userMessage: {
      id: `${turnId}-user`,
      sessionId: "session-1",
      role: "user" as const,
      content: "question",
      createdAt: "2026-07-30T00:00:00.000Z",
    },
    assistantMessage: {
      id: `${turnId}-assistant`,
      sessionId: "session-1",
      role: "assistant" as const,
      content: "answer",
      createdAt: "2026-07-30T00:00:00.001Z",
    },
    retry,
  };
}

describe("createChatTurnRuntime", () => {
  it("送信準備と Mastra の受付を会話ごとに保持し、別の回の解放を無視する", () => {
    const runtime = createChatTurnRuntime();
    const first = runtime.claimSendPreflight("scope", "a")!;
    const second = runtime.claimSendPreflight("scope", "b")!;
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(runtime.claimSendPreflight("scope", "a")).toBeNull();
    runtime.clearSendPreflight("a");
    expect(runtime.isSendPreflightCurrent(first)).toBe(false);
    expect(runtime.isSendPreflightCurrent(second)).toBe(true);
    expect(runtime.claimMastraTurn("a1", "a")).toBe(true);
    expect(runtime.claimMastraTurn("a2", "a")).toBe(false);
    expect(runtime.claimMastraTurn("a1", "b")).toBe(false);
    expect(runtime.claimMastraTurn("b1", "b")).toBe(true);
    runtime.releaseMastraTurn("a1");
    expect(runtime.claimMastraTurn("a2", "a")).toBe(true);
    runtime.releaseMastraTurn("a1");
    expect(runtime.hasActiveMastraTurn("a")).toBe(true);
    expect(runtime.hasActiveMastraTurn("b")).toBe(true);
  });

  it("uses the production Mastra abort decision", () => {
    const input = {
      explicitlyAborted: false,
      isCurrentTurn: false,
      workspaceIsCurrent: true,
      projectIsCurrent: true,
      chatPolicyAllows: true,
      licenseAllows: true,
      quiescenceAllowsMutation: true,
    };
    expect(shouldAbortMastraTurn(input)).toBe(true);
    expect(createChatTurnRuntime().shouldAbortMastraTurn(input)).toBe(
      shouldAbortMastraTurn(input),
    );
  });

  it("keeps quiescence pending until the tracked turn resolves", async () => {
    const runtime = createChatTurnRuntime();
    const turn = deferred<void>();
    const tracked = runtime.trackTurn(turn.promise);
    const settled = vi.fn();
    const flushing = runtime.awaitPendingTurns().then(settled);

    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();

    turn.resolve();
    await tracked;
    await flushing;

    expect(settled).toHaveBeenCalledOnce();
    await expect(runtime.awaitPendingTurns()).resolves.toBeUndefined();
  });

  it("waits for turns added while an earlier tracked turn is settling", async () => {
    const runtime = createChatTurnRuntime();
    const first = deferred<void>();
    const second = deferred<void>();
    const firstTracked = runtime.trackTurn(first.promise);
    const settled = vi.fn();
    const flushing = runtime.awaitPendingTurns().then(settled);

    runtime.trackTurn(second.promise);
    first.resolve();
    await firstTracked;
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();

    second.resolve();
    await flushing;
    expect(settled).toHaveBeenCalledOnce();
  });

  it("removes a rejected turn after reporting its quiescence failure", async () => {
    const runtime = createChatTurnRuntime();
    const turn = deferred<void>();
    const tracked = runtime.trackTurn(turn.promise);
    const flushing = runtime.awaitPendingTurns();
    const failure = new Error("persistence failed");

    turn.reject(failure);

    await expect(tracked).rejects.toBe(failure);
    await expect(flushing).rejects.toThrow("persistence failed");
    expect(runtime.hasPendingTurns()).toBe(false);
    await expect(runtime.awaitPendingTurns()).resolves.toBeUndefined();
  });

  it("latches a turn failure that settles before the provider starts", async () => {
    const runtime = createChatTurnRuntime();
    const failure = new Error("old-scope persistence failed");
    const tracked = runtime.trackTurn(Promise.reject(failure));

    await expect(tracked).rejects.toBe(failure);
    await Promise.resolve();

    expect(runtime.hasPendingTurns()).toBe(true);
    await expect(runtime.awaitPendingTurns()).rejects.toThrow(
      "old-scope persistence failed",
    );
    expect(runtime.hasPendingTurns()).toBe(false);
  });

  it("keeps failed completed-turn persistence sticky until a retry succeeds", async () => {
    const runtime = createChatTurnRuntime();
    let databaseAvailable = false;
    const retry = vi.fn(async () => {
      if (!databaseAvailable) {
        throw new Error("chat database unavailable");
      }
    });

    await expect(
      runtime.persistCompletedTurn(completedTurnInput("turn-1", retry)),
    ).rejects.toThrow("chat database unavailable");
    expect(runtime.hasPendingTurns()).toBe(true);

    await expect(runtime.awaitPendingTurns()).rejects.toThrow(
      "chat database unavailable",
    );
    expect(runtime.hasPendingTurns()).toBe(true);

    await expect(runtime.awaitPendingTurns()).rejects.toThrow(
      "chat database unavailable",
    );
    expect(runtime.hasPendingTurns()).toBe(true);

    databaseAvailable = true;
    await expect(runtime.awaitPendingTurns()).resolves.toBeUndefined();
    expect(runtime.hasPendingTurns()).toBe(false);
    expect(retry).toHaveBeenCalledTimes(4);
  });

  it("keeps a completed-turn persistence retry single-flight", async () => {
    const runtime = createChatTurnRuntime();
    const persistence = deferred<void>();
    const retry = vi.fn(() => persistence.promise);
    const replacement = vi.fn(async () => {});

    const first = runtime.persistCompletedTurn(
      completedTurnInput("turn-1", retry),
    );
    const second = runtime.persistCompletedTurn(
      completedTurnInput("turn-1", replacement),
    );

    expect(second).toBe(first);
    await Promise.resolve();
    expect(retry).toHaveBeenCalledOnce();
    expect(replacement).not.toHaveBeenCalled();

    persistence.resolve();
    await Promise.all([first, second]);
    expect(runtime.hasPendingTurns()).toBe(false);
  });

  it("exports and explicitly discards unresolved completed Chat turns", async () => {
    const runtime = registeredRuntime;
    await expect(
      runtime.persistCompletedTurn(
        completedTurnInput(
          "turn-recovery",
          vi.fn().mockRejectedValue(new Error("secret backend value")),
        ),
      ),
    ).rejects.toThrow();

    expect(collectQuiescenceProviderRecovery()).toContainEqual(
      expect.objectContaining({
        kind: "chat-completed-turn",
        turnId: "turn-recovery",
        userMessage: expect.objectContaining({ content: "question" }),
        assistantMessage: expect.objectContaining({ content: "answer" }),
      }),
    );

    discardQuiescenceProviders();

    expect(runtime.hasPendingTurns()).toBe(false);
    await expect(runtime.awaitPendingTurns()).resolves.toBeUndefined();
  });
});

describe("completed-turn retries during quiescence", () => {
  it.each(["resolved", "rejected"])(
    "waits for a %s title registered by retry finalization",
    async (outcome) => {
      const runtime = createChatTurnRuntime();
      const title = deferred<void>();
      const titleError = new Error("title persistence failed");
      const saveUser = vi.fn(async () => {});
      saveUser.mockRejectedValueOnce(new Error("temporary storage failure"));
      const retry = createRetryableCompletedTurnPersistence({
        persistUser: saveUser,
        finalize: async () => {
          runtime.trackTurn(title.promise);
        },
      });
      await expect(
        runtime.persistCompletedTurn(completedTurnInput("turn", retry)),
      ).rejects.toThrow("temporary storage failure");

      const settled = vi.fn();
      const flushing = runtime.awaitPendingTurns().then(
        () => settled(undefined),
        (error: unknown) => settled(error),
      );
      try {
        await nextEventLoopTurn();
        expect(runtime.hasPendingCompletedTurnPersistence()).toBe(false);
        expect(settled).not.toHaveBeenCalled();
      } finally {
        if (outcome === "rejected") title.reject(titleError);
        else title.resolve();
        await flushing;
      }

      if (outcome === "rejected") {
        expect(settled).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ errors: [titleError] }),
        );
      } else {
        expect(settled).toHaveBeenCalledExactlyOnceWith(undefined);
      }
      expect(runtime.hasPendingTurns()).toBe(false);
    },
  );

  it("drains the first retry's title and reports the second retry's failure after one pass", async () => {
    const persistence = createPendingCompletedTurnPersistenceRegistry();
    const retryPass = vi.spyOn(persistence, "retry");
    const runtime = createChatTurnRuntime({
      pendingCompletedTurnPersistence: persistence,
    });
    const title = deferred<void>();
    const failure = new Error("storage unavailable");
    const first = vi
      .fn()
      .mockRejectedValueOnce(failure)
      .mockImplementation(async () => {
        runtime.trackTurn(title.promise);
      });
    const second = vi
      .fn()
      .mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(undefined);

    await expect(
      runtime.trackTurn(
        runtime.persistCompletedTurn(completedTurnInput("first", first)),
      ),
    ).rejects.toBe(failure);
    await expect(
      runtime.persistCompletedTurn(completedTurnInput("second", second)),
    ).rejects.toBe(failure);
    await expect(runtime.awaitPendingTurns()).rejects.toMatchObject({
      errors: [failure],
    });
    expect(retryPass).not.toHaveBeenCalled();

    const settled = vi.fn();
    const flushing = runtime.awaitPendingTurns().then(
      () => settled(undefined),
      (error: unknown) => settled(error),
    );
    try {
      await nextEventLoopTurn();
      expect(retryPass).toHaveBeenCalledOnce();
      expect(first).toHaveBeenCalledTimes(2);
      expect(second).toHaveBeenCalledTimes(2);
      expect(settled).not.toHaveBeenCalled();
    } finally {
      title.resolve();
      await flushing;
    }
    expect(settled).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ errors: [failure] }),
    );
    expect(retryPass).toHaveBeenCalledOnce();
    expect(persistence.recovery().map(({ turnId }) => turnId)).toEqual([
      "second",
    ]);

    await expect(runtime.awaitPendingTurns()).resolves.toBeUndefined();
    expect(retryPass).toHaveBeenCalledTimes(2);
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(3);
    expect(runtime.hasPendingTurns()).toBe(false);
  });

  it.each([
    { titleKind: "automatic", titleManual: 0, expectedTitle: "question" },
    { titleKind: "manual", titleManual: 1, expectedTitle: "Chosen title" },
  ])(
    "finishes the guarded $titleKind title update before quit and reads the conversation after reopening",
    async ({ titleManual, expectedTitle }) => {
      const runtime = registeredRuntime;
      const database = await createBrowserMock();
      const beginAudit = vi.spyOn(aiAudit, "beginAiAuditExecution");
      const invokeMock = vi.mocked(invoke);
      const { activeWorkspacePath, workspaceSwitchInProgress } =
        useWorkspaceStore.getState();
      const { settings } = useAiSettingsStore.getState();
      const titleRoute = resolveChatTurnRoute({
        surface: "chat",
        activeSettings: { ...DEFAULT_AI_SETTINGS, model: "model" },
        taskEffort: "low",
      });
      useAiSettingsStore.setState({ settings: titleRoute.effectiveSettings });
      const titleWriteStarted = deferred<void>();
      const releaseTitleWrite = deferred<void>();
      const insertAttempts: string[] = [];
      const initialFailure = new Error("assistant insert unavailable");
      let titleTask: Promise<void> | undefined;
      let titleUpdated: boolean | undefined;
      onTestFinished(() => {
        runtime.discardPendingCompletedTurns();
        database.close();
        invokeMock.mockReset();
        beginAudit.mockRestore();
        useAiSettingsStore.setState({ settings });
        useWorkspaceStore.setState({
          activeWorkspacePath,
          workspaceSwitchInProgress,
        });
      });
      useWorkspaceStore.setState({
        activeWorkspacePath: "/workspaces/novel",
        workspaceSwitchInProgress: false,
      });
      const projectId = "default-project";
      const sessionId = "session-1";
      const initialTitle = titleManual ? "Chosen title" : "New session";
      await database.invoke("db_execute", {
        sql: "INSERT INTO chat_sessions (id, project_id, title, title_manual) VALUES (?, ?, ?, ?)",
        params: [sessionId, projectId, initialTitle, titleManual],
        method: "run",
      });
      invokeMock.mockImplementation(async (command, args) => {
        if (command !== "db_execute")
          throw new Error(`Unexpected IPC: ${command}`);
        const sql = String(args?.sql);
        if (sql.startsWith('insert into "chat_messages"')) {
          const [messageId] = args?.params as string[];
          insertAttempts.push(messageId);
          if (insertAttempts.length === 2) throw initialFailure;
        }
        if (sql.startsWith('update "chat_sessions" set "title"')) {
          titleWriteStarted.resolve();
          await releaseTitleWrite.promise;
        }
        return database.invoke(command, args);
      });
      const turn = completedTurnInput(
        "turn",
        createRetryableCompletedTurnPersistence({
          persistUser: async () => {
            await addMessage(sessionId, "user", "question", {
              id: "turn-user",
              createdAt: "2026-07-30T00:00:00.000Z",
              recordTimelapse: false,
            });
          },
          persistAssistant: async () => {
            await addMessage(sessionId, "assistant", "answer", {
              id: "turn-assistant",
              createdAt: "2026-07-30T00:00:00.001Z",
              recordTimelapse: false,
            });
          },
          finalize: async () => {
            titleTask = runtime.trackTurn(
              generateSessionTitle(
                "question",
                "answer",
                titleRoute,
                "ja",
                projectId,
              ).then(async (title) => {
                titleUpdated = await updateSessionTitleIfAutomatic(
                  sessionId,
                  title ?? "question",
                );
              }),
            );
          },
        }),
      );
      await expect(
        runtime.persistCompletedTurn({ ...turn, projectId }),
      ).rejects.toMatchObject({ cause: initialFailure });

      const lease = acquireQuiescenceLease("window-close");
      const flushing = flushStrictQuiescence().then(() => ({
        databaseBytes: database.exportDatabase(),
        titleUpdated,
      }));
      void flushing.catch(() => {});
      try {
        await Promise.race([
          titleWriteStarted.promise,
          flushing.then(() => titleTask),
        ]);
        expect(beginAudit).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ pathId: "session_title", projectId }),
        );
        await expect(beginAudit.mock.results[0].value).rejects.toThrow(
          "AI_AUDIT_ADMISSION_BLOCKED",
        );
        expect(_pendingAiAuditExecutionCountForTests()).toBe(0);
        await nextEventLoopTurn();
        releaseTitleWrite.resolve();
        const stateAtFlush = await flushing;
        await titleTask;
        expect(invokeMock.mock.calls.map(([command]) => command)).not.toContain(
          "send_chat_message",
        );
        expect(runtime.hasPendingTurns()).toBe(false);
        expect(insertAttempts).toEqual([
          "turn-user",
          "turn-assistant",
          "turn-assistant",
        ]);

        database.close();
        const reopened = await createBrowserMock({
          databaseBytes: stateAtFlush.databaseBytes,
        });
        onTestFinished(() => reopened.close());
        invokeMock.mockImplementation(reopened.invoke);
        await expect(listMessages(sessionId)).resolves.toMatchObject([
          turn.userMessage,
          turn.assistantMessage,
        ]);
        await expect(
          getSessionForProject(sessionId, projectId),
        ).resolves.toMatchObject({
          title: expectedTitle,
          titleManual,
        });
        expect(stateAtFlush.titleUpdated).toBe(titleManual === 0);
      } finally {
        releaseTitleWrite.resolve();
        await Promise.allSettled([flushing, titleTask]);
        lease.release();
      }
    },
  );
});
