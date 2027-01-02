import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("@/lib/tauri", () => ({
  invoke: vi.fn(),
}));

vi.mock("@/features/ai-audit/api", () => ({
  beginAiAuditExecution: vi.fn(async (input: Record<string, unknown>) => ({
    ...input,
    expectedWorkspacePath: "/workspaces/novel",
    operationId: input.operationId ?? "operation-test",
    executionId: input.executionId ?? "execution-test",
    parentExecutionId: input.parentExecutionId ?? null,
    startedAt: 1,
  })),
  markAiAuditDispatched: vi.fn(async () => undefined),
  completeAiAuditExecution: vi.fn(async () => undefined),
  failAiAuditExecution: vi.fn(async () => undefined),
  cancelAiAuditExecution: vi.fn(async () => undefined),
  recordAiAuditPartial: vi.fn(async () => undefined),
  skipAiAuditExecution: vi.fn(async () => undefined),
}));

vi.mock("@/db/client", () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock("@/db/schema", () => ({
  chatSessions: {
    id: "id",
    nodeId: "nodeId",
    codexAnchorId: "codexAnchorId",
    snippetAnchorId: "snippetAnchorId",
    updatedAt: "updatedAt",
    titleManual: "titleManual",
    projectId: "projectId",
  },
  chatMessages: { id: "id", sessionId: "sessionId", createdAt: "createdAt" },
  chatMessagePrompts: { messageId: "messageId" },
  codexEntries: { id: "id" },
  chatSessionPinnedCodex: {
    sessionId: "sessionId",
    codexEntryId: "codexEntryId",
    snippetId: "snippetId",
    stickyId: "stickyId",
    pinSource: "pinSource",
  },
}));

vi.mock("drizzle-orm", () => ({
  eq: vi.fn((...args: unknown[]) => ({ eq: args })),
  desc: vi.fn((col: unknown) => ({ desc: col })),
  inArray: vi.fn((...args: unknown[]) => ({ inArray: args })),
  isNull: vi.fn((col: unknown) => ({ isNull: col })),
  and: vi.fn((...args: unknown[]) => ({ and: args })),
  or: vi.fn((...args: unknown[]) => ({ or: args })),
  isNotNull: vi.fn((col: unknown) => ({ isNotNull: col })),
  asc: vi.fn((col: unknown) => ({ asc: col })),
}));

vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleChatIndex: vi.fn(),
}));

vi.mock("@/features/ime/workspaceScope", () => ({
  getCurrentImeWorkspaceIdentity: () => ({
    path: "/workspaces/novel",
    openRevision: 3,
  }),
}));

vi.mock("@/features/timelapse/captureChat", () => ({
  recordChatMessageAdd: vi.fn(),
  recordChatMessageDelete: vi.fn(),
  recordChatMessagesDeleteFrom: vi.fn(),
}));

vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(() => Promise.resolve()),
}));

import { db } from "@/db/client";
import { invoke } from "@/lib/tauri";
const mockDb = vi.mocked(db);
import { scheduleChatIndex } from "@/features/semantic-search/scheduler";
const mockScheduleChatIndex = vi.mocked(scheduleChatIndex);
import { recordChatMessageAdd } from "@/features/timelapse/captureChat";
const mockRecordChatMessageAdd = vi.mocked(recordChatMessageAdd);
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
const mockRecordAiUsage = vi.mocked(recordAiUsage);

import {
  listSessions,
  getSessionForProject,
  createSession,
  deleteSession,
  deleteMessage,
  deleteMessagesFrom,
  clearProjectChatHistory,
  getSessionTitleForMessage,
  listMessages,
  addMessage,
  updateMessageMetadata,
  updateSessionTitleIfAutomatic,
  unpinStickyEntry,
  saveMessagePrompt,
  getMessagePrompt,
  pinCodexEntry,
  generateSessionTitle,
  sendAgentMessage,
  sendChatMessageWithThinking,
} from "./chatApi";
import type { ChatSession } from "./chatTypes";
import { useAiSettingsStore } from "./store";
import { DEFAULT_AI_SETTINGS } from "./types";
import { resolveChatTurnRoute } from "./turn/resolveTurnRoute";
import { pendingCompletedTurnPersistence } from "@/application/chat/pendingCompletedTurnPersistence";

// Helper to set up chained drizzle query mock
function mockSelectChain(rows: Record<string, unknown>[]) {
  const chain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockResolvedValue(rows),
  };
  mockDb.select.mockReturnValue(chain as never);
  return chain;
}

function mockInsertChain(rows: Record<string, unknown>[]) {
  const chain = {
    values: vi.fn().mockReturnThis(),
    returning: vi.fn().mockResolvedValue(rows),
    onConflictDoNothing: vi.fn().mockReturnThis(),
    onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
  };
  mockDb.insert.mockReturnValue(chain as never);
  return chain;
}

function mockSelectLimitChain(rows: Record<string, unknown>[]) {
  const chain = {
    from: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue(rows),
  };
  mockDb.select.mockReturnValue(chain as never);
  return chain;
}

function mockUpdateChain() {
  const chain = {
    set: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    returning: vi.fn().mockResolvedValue([]),
  };
  mockDb.update.mockReturnValue(chain as never);
  return chain;
}

function mockDeleteChain() {
  const chain = {
    where: vi.fn().mockResolvedValue(undefined),
  };
  mockDb.delete.mockReturnValue(chain as never);
  return chain;
}

async function registerPendingCompletedTurn(): Promise<void> {
  await expect(
    pendingCompletedTurnPersistence.persist({
      turnId: "turn-pending",
      workspaceIdentity: {
        path: "/workspaces/novel",
        openRevision: 3,
      },
      projectId: "project-1",
      sessionId: "session-1",
      userMessage: {
        id: "user-pending",
        sessionId: "session-1",
        role: "user",
        content: "unsaved question",
        createdAt: "2026-07-30T00:00:00.000Z",
      },
      assistantMessage: {
        id: "assistant-pending",
        sessionId: "session-1",
        role: "assistant",
        content: "unsaved answer",
        createdAt: "2026-07-30T00:00:00.001Z",
      },
      retry: vi.fn().mockRejectedValue(new Error("database unavailable")),
    }),
  ).rejects.toThrow("database unavailable");
}

describe("chatApi - session/message persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pendingCompletedTurnPersistence.discard();
  });
  afterEach(() => {
    pendingCompletedTurnPersistence.discard();
  });

  describe("pinCodexEntry", () => {
    it("promotes a legacy chat mention row when Spotlight is selected", async () => {
      const chain = mockInsertChain([]);

      await pinCodexEntry("session-1", "entry-1", false, "manual", "codex");

      expect(chain.onConflictDoUpdate).toHaveBeenCalledWith({
        target: ["sessionId", "codexEntryId"],
        targetWhere: { isNotNull: "codexEntryId" },
        set: { pinSource: "manual", withChildren: 0 },
        setWhere: { eq: ["pinSource", "chat_mention"] },
      });
      expect(chain.onConflictDoNothing).not.toHaveBeenCalled();
    });

    it("matches the partial snippet pin index when promoting Spotlight", async () => {
      const chain = mockInsertChain([]);

      await pinCodexEntry("session-1", "snippet-1", true, "manual", "snippet");

      expect(chain.onConflictDoUpdate).toHaveBeenCalledWith({
        target: ["sessionId", "snippetId"],
        targetWhere: { isNotNull: "snippetId" },
        set: { pinSource: "manual", withChildren: 1 },
        setWhere: { eq: ["pinSource", "chat_mention"] },
      });
    });
  });

  describe("listSessions", () => {
    it("returns sessions for a given nodeId", async () => {
      const session: ChatSession = {
        id: "session-1",
        projectId: "proj-1",
        nodeId: "node-abc",
        codexAnchorId: null,
        snippetAnchorId: null,
        title: "会話1",
        titleManual: 0,
        model: "openrouter/anthropic/claude-sonnet-4.6",
        createdAt: "2025-01-01T00:00:00Z",
        updatedAt: "2025-01-01T00:00:00Z",
      };
      mockSelectChain([session as unknown as Record<string, unknown>]);

      const result = await listSessions("proj-1", "node-abc");

      expect(mockDb.select).toHaveBeenCalled();
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("session-1");
      expect(result[0].nodeId).toBe("node-abc");
    });

    it("returns all sessions when no nodeId given", async () => {
      mockSelectChain([]);
      const result = await listSessions("proj-1");
      expect(result).toHaveLength(0);
    });

    it("returns project-scope sessions when nodeId is null", async () => {
      const session: ChatSession = {
        id: "session-proj",
        projectId: "proj-1",
        nodeId: null,
        codexAnchorId: null,
        snippetAnchorId: null,
        title: "プロジェクト会話",
        titleManual: 0,
        model: "openrouter/anthropic/claude-sonnet-4.6",
        createdAt: "2025-01-01T00:00:00Z",
        updatedAt: "2025-01-01T00:00:00Z",
      };
      mockSelectChain([session as unknown as Record<string, unknown>]);

      const result = await listSessions("proj-1", null);

      expect(mockDb.select).toHaveBeenCalled();
      expect(result).toHaveLength(1);
      expect(result[0].nodeId).toBeNull();
    });

    it("project scope (nodeId=null) excludes codex- and snippet-anchored sessions", async () => {
      const { isNull } = await import("drizzle-orm");
      mockSelectChain([]);

      await listSessions("proj-1", null);

      const isNullCols = vi.mocked(isNull).mock.calls.map((c) => c[0]);
      expect(isNullCols).toContain("codexAnchorId");
      expect(isNullCols).toContain("snippetAnchorId");
    });

    it("returns snippet-anchored sessions when snippetAnchorId given", async () => {
      const session: ChatSession = {
        id: "session-snip",
        projectId: "proj-1",
        nodeId: null,
        codexAnchorId: null,
        snippetAnchorId: "snip-1",
        title: "Snippet 会話",
        titleManual: 0,
        model: "openrouter/anthropic/claude-sonnet-4.6",
        createdAt: "2025-01-01T00:00:00Z",
        updatedAt: "2025-01-01T00:00:00Z",
      };
      mockSelectChain([session as unknown as Record<string, unknown>]);

      const result = await listSessions(
        "proj-1",
        undefined,
        undefined,
        "snip-1",
      );

      expect(mockDb.select).toHaveBeenCalled();
      expect(result).toHaveLength(1);
      expect(result[0].snippetAnchorId).toBe("snip-1");
    });
  });

  describe("getSessionForProject", () => {
    const session: ChatSession = {
      id: "session-1",
      projectId: "proj-1",
      nodeId: "node-1",
      codexAnchorId: null,
      snippetAnchorId: null,
      title: "会話1",
      titleManual: 0,
      model: "openrouter/anthropic/claude-sonnet-4.6",
      createdAt: "2025-01-01T00:00:00Z",
      updatedAt: "2025-01-01T00:00:00Z",
    };

    it("constrains the lookup by both session and project authority", async () => {
      const { eq, and } = await import("drizzle-orm");
      const chain = mockSelectLimitChain([
        session as unknown as Record<string, unknown>,
      ]);

      const result = await getSessionForProject("session-1", "proj-1");

      expect(vi.mocked(eq)).toHaveBeenNthCalledWith(1, "id", "session-1");
      expect(vi.mocked(eq)).toHaveBeenNthCalledWith(2, "projectId", "proj-1");
      expect(vi.mocked(and)).toHaveBeenCalledWith(
        { eq: ["id", "session-1"] },
        { eq: ["projectId", "proj-1"] },
      );
      expect(chain.limit).toHaveBeenCalledWith(1);
      expect(result).toEqual(session);
    });

    it("returns null when no session belongs to the project", async () => {
      mockSelectLimitChain([]);

      await expect(
        getSessionForProject("missing-session", "proj-1"),
      ).resolves.toBeNull();
    });

    it("rejects a mismatched row defensively", async () => {
      mockSelectLimitChain([
        { ...session, projectId: "proj-2" } as unknown as Record<
          string,
          unknown
        >,
      ]);

      await expect(
        getSessionForProject("session-1", "proj-1"),
      ).resolves.toBeNull();
    });
  });

  describe("createSession", () => {
    it("creates a session and returns it", async () => {
      const row = {
        id: "new-session-id",
        projectId: "proj-1",
        nodeId: "node-1",
        codexAnchorId: null,
        snippetAnchorId: null,
        title: "新しい会話",
        titleManual: 0,
        model: "openrouter/anthropic/claude-sonnet-4.6",
        createdAt: "2025-01-01T00:00:00Z",
        updatedAt: "2025-01-01T00:00:00Z",
      };
      const chain = mockInsertChain([row]);

      const result = await createSession("proj-1", "新しい会話", "node-1");

      expect(mockDb.insert).toHaveBeenCalled();
      const values = vi.mocked(chain.values).mock.calls[0][0] as Record<
        string,
        unknown
      >;
      expect(values).not.toHaveProperty("model");
      expect(result.title).toBe("新しい会話");
      expect(result.nodeId).toBe("node-1");
      expect(result.projectId).toBe("proj-1");
    });

    it("creates a session without nodeId", async () => {
      const row = {
        id: "session-no-node",
        projectId: "proj-1",
        nodeId: null,
        codexAnchorId: null,
        snippetAnchorId: null,
        title: "フリー会話",
        titleManual: 0,
        model: "openrouter/anthropic/claude-sonnet-4.6",
        createdAt: "2025-01-01T00:00:00Z",
        updatedAt: "2025-01-01T00:00:00Z",
      };
      mockInsertChain([row]);

      const result = await createSession("proj-1", "フリー会話");
      expect(result.nodeId).toBeNull();
    });

    it("persists an explicit empty model instead of using the database default", async () => {
      const row = {
        id: "web-session",
        projectId: "proj-1",
        nodeId: null,
        codexAnchorId: null,
        snippetAnchorId: null,
        title: "Web session",
        titleManual: 0,
        model: "",
        createdAt: "2025-01-01T00:00:00Z",
        updatedAt: "2025-01-01T00:00:00Z",
      };
      const chain = mockInsertChain([row]);

      await createSession(
        "proj-1",
        "Web session",
        undefined,
        undefined,
        undefined,
        "",
      );

      const values = vi.mocked(chain.values).mock.calls[0][0] as Record<
        string,
        unknown
      >;
      expect(values).toHaveProperty("model", "");
    });

    it("creates a snippet-anchored session", async () => {
      const row = {
        id: "session-snip",
        projectId: "proj-1",
        nodeId: null,
        codexAnchorId: null,
        snippetAnchorId: "snip-1",
        title: "Snippet 会話",
        titleManual: 0,
        model: "openrouter/anthropic/claude-sonnet-4.6",
        createdAt: "2025-01-01T00:00:00Z",
        updatedAt: "2025-01-01T00:00:00Z",
      };
      const chain = mockInsertChain([row]);

      const result = await createSession(
        "proj-1",
        "Snippet 会話",
        undefined,
        undefined,
        "snip-1",
      );

      expect(result.snippetAnchorId).toBe("snip-1");
      const values = vi.mocked(chain.values).mock.calls[0][0] as Record<
        string,
        unknown
      >;
      expect(values.snippetAnchorId).toBe("snip-1");
      expect(values.codexAnchorId).toBeNull();
    });
  });

  // The typed CW writers (delete, clear, rename, record) are fixed against a
  // real SQLite in `chatApi.cw.test.ts` (DR-DA2B-R2).
  describe("deleteSession", () => {
    it("refuses to delete a Session owned by an unresolved turn", async () => {
      await registerPendingCompletedTurn();

      await expect(deleteSession("session-1")).rejects.toThrow(
        "still waiting to be saved",
      );
      expect(mockDb.delete).not.toHaveBeenCalled();
    });
  });

  describe("destructive message operations", () => {
    it.each([
      ["the pending message", () => deleteMessage("assistant-pending")],
      [
        "the pending Session suffix",
        () => deleteMessagesFrom("session-1", "2026-07-30T00:00:00.000Z"),
      ],
    ])("refuses to delete %s", async (_label, operation) => {
      await registerPendingCompletedTurn();

      await expect(operation()).rejects.toThrow("still waiting to be saved");
      expect(mockDb.delete).not.toHaveBeenCalled();
    });

    it("refuses metadata mutation before the pending row is durable", async () => {
      await registerPendingCompletedTurn();

      await expect(
        updateMessageMetadata("assistant-pending", {
          insertedToEditor: true,
        }),
      ).rejects.toThrow("still waiting to be saved");
      expect(mockDb.select).not.toHaveBeenCalled();
      expect(mockDb.update).not.toHaveBeenCalled();
    });
  });

  describe("getSessionTitleForMessage", () => {
    it("returns the owning session title through the typed query", async () => {
      mockSelectLimitChain([{ title: "Source session" }]);

      await expect(getSessionTitleForMessage("message-1")).resolves.toBe(
        "Source session",
      );
    });
  });

  describe("listMessages", () => {
    it("returns messages for a session ordered by createdAt", async () => {
      mockSelectChain([
        {
          id: "msg-1",
          sessionId: "session-1",
          role: "user",
          content: "こんにちは",
          model: null,
          tokensIn: null,
          tokensOut: null,
          durationMs: null,
          metadata: null,
          createdAt: "2025-01-01T00:00:00Z",
        },
        {
          id: "msg-2",
          sessionId: "session-1",
          role: "assistant",
          content: "こんにちは！",
          model: null,
          tokensIn: null,
          tokensOut: null,
          durationMs: null,
          metadata: null,
          createdAt: "2025-01-01T00:00:01Z",
        },
      ]);

      const result = await listMessages("session-1");

      expect(result).toHaveLength(2);
      expect(result[0].role).toBe("user");
      expect(result[1].role).toBe("assistant");
    });

    it("returns empty array for session with no messages", async () => {
      mockSelectChain([]);
      const result = await listMessages("empty-session");
      expect(result).toEqual([]);
    });
  });

  describe("addMessage", () => {
    it("retains the preflight createdAt in the row and timelapse event", async () => {
      const createdAt = "2026-07-30T00:00:00.123Z";
      const insert = mockInsertChain([
        {
          id: "msg-original-time",
          sessionId: "session-1",
          role: "assistant",
          content: "retry-safe answer",
          model: null,
          tokensIn: null,
          tokensOut: null,
          durationMs: null,
          metadata: null,
          createdAt,
        },
      ]);
      mockUpdateChain();

      await addMessage("session-1", "assistant", "retry-safe answer", {
        id: "msg-original-time",
        createdAt,
      });

      expect(insert.values).toHaveBeenCalledWith(
        expect.objectContaining({ id: "msg-original-time", createdAt }),
      );
      expect(mockRecordChatMessageAdd).toHaveBeenCalledWith(
        expect.objectContaining({
          messageId: "msg-original-time",
          createdAt,
        }),
      );
    });

    it("does not duplicate a completed turn event reserved before DB retry", async () => {
      mockInsertChain([
        {
          id: "msg-reserved-event",
          sessionId: "session-1",
          role: "assistant",
          content: "already captured",
          model: null,
          tokensIn: null,
          tokensOut: null,
          durationMs: null,
          metadata: null,
          createdAt: "2026-07-30T00:00:00.123Z",
        },
      ]);
      mockUpdateChain();

      await addMessage("session-1", "assistant", "already captured", {
        id: "msg-reserved-event",
        createdAt: "2026-07-30T00:00:00.123Z",
        recordTimelapse: false,
      });

      expect(mockRecordChatMessageAdd).not.toHaveBeenCalled();
      expect(mockScheduleChatIndex).toHaveBeenCalledWith("msg-reserved-event");
    });

    it("inserts a message and returns it", async () => {
      // Mock insert for message
      mockInsertChain([
        {
          id: "msg-new",
          sessionId: "session-1",
          role: "user",
          content: "テストメッセージ",
          model: null,
          tokensIn: null,
          tokensOut: null,
          durationMs: null,
          metadata: null,
          createdAt: "2025-01-01T00:00:00Z",
        },
      ]);
      // Mock update for session updatedAt
      mockUpdateChain();

      const result = await addMessage("session-1", "user", "テストメッセージ");

      expect(result.sessionId).toBe("session-1");
      expect(result.role).toBe("user");
      expect(result.content).toBe("テストメッセージ");
    });

    it("treats an exact existing explicit message id as an idempotent retry", async () => {
      const existing = {
        id: "msg-retry",
        sessionId: "session-1",
        role: "assistant",
        content: "復旧後も同じ回答",
        model: "model-1",
        tokensIn: 12,
        tokensOut: 8,
        durationMs: 100,
        metadata: '{"retry":true}',
        createdAt: "2025-01-01T00:00:00Z",
      };
      const insert = mockInsertChain([]);
      mockSelectLimitChain([existing]);
      mockUpdateChain();

      const result = await addMessage(
        "session-1",
        "assistant",
        "復旧後も同じ回答",
        {
          id: "msg-retry",
          model: "model-1",
          tokensIn: 12,
          tokensOut: 8,
          durationMs: 100,
          metadata: '{"retry":true}',
        },
      );

      expect(insert.onConflictDoNothing).toHaveBeenCalledWith({
        target: "id",
      });
      expect(result).toMatchObject(existing);
      expect(mockRecordChatMessageAdd).not.toHaveBeenCalled();
      expect(mockScheduleChatIndex).not.toHaveBeenCalled();
    });

    it("accepts additive metadata after a committed insert and retries only the failed session update", async () => {
      const initial = {
        id: "msg-retry-metadata",
        sessionId: "session-1",
        role: "assistant",
        content: "挿入後も失わない回答",
        model: "model-1",
        tokensIn: 12,
        tokensOut: 8,
        durationMs: 100,
        metadata: '{"retry":true}',
        createdAt: "2025-01-01T00:00:00Z",
      };
      mockInsertChain([initial]);
      const update = {
        set: vi.fn().mockReturnThis(),
        where: vi
          .fn()
          .mockRejectedValueOnce(new Error("session updatedAt failed"))
          .mockResolvedValue(undefined),
      };
      mockDb.update.mockReturnValue(update as never);

      await expect(
        addMessage("session-1", "assistant", "挿入後も失わない回答", {
          id: "msg-retry-metadata",
          model: "model-1",
          tokensIn: 12,
          tokensOut: 8,
          durationMs: 100,
          metadata: '{"retry":true}',
        }),
      ).rejects.toThrow("session updatedAt failed");

      mockInsertChain([]);
      mockSelectLimitChain([
        {
          ...initial,
          metadata: '{"retry":true,"insertedToEditor":true}',
        },
      ]);

      await expect(
        addMessage("session-1", "assistant", "挿入後も失わない回答", {
          id: "msg-retry-metadata",
          model: "model-1",
          tokensIn: 12,
          tokensOut: 8,
          durationMs: 100,
          metadata: '{"retry":true}',
        }),
      ).resolves.toMatchObject({
        id: "msg-retry-metadata",
        metadata: '{"retry":true,"insertedToEditor":true}',
      });

      expect(mockRecordChatMessageAdd).toHaveBeenCalledTimes(1);
      expect(mockScheduleChatIndex).toHaveBeenCalledTimes(1);
    });

    it("rejects an explicit message id collision with different content", async () => {
      mockInsertChain([]);
      mockSelectLimitChain([
        {
          id: "msg-collision",
          sessionId: "session-1",
          role: "assistant",
          content: "別の回答",
          model: null,
          tokensIn: null,
          tokensOut: null,
          durationMs: null,
          metadata: null,
          createdAt: "2025-01-01T00:00:00Z",
        },
      ]);

      await expect(
        addMessage("session-1", "assistant", "期待した回答", {
          id: "msg-collision",
        }),
      ).rejects.toThrow("chat message id collision");
    });

    it("rejects an explicit message id retry with a different createdAt", async () => {
      mockInsertChain([]);
      mockSelectLimitChain([
        {
          id: "msg-time-collision",
          sessionId: "session-1",
          role: "assistant",
          content: "same answer",
          model: null,
          tokensIn: null,
          tokensOut: null,
          durationMs: null,
          metadata: null,
          createdAt: "2026-07-30T00:00:00.000Z",
        },
      ]);

      await expect(
        addMessage("session-1", "assistant", "same answer", {
          id: "msg-time-collision",
          createdAt: "2026-07-30T00:00:01.000Z",
        }),
      ).rejects.toThrow("chat message id collision");
    });

    it("schedules episodic index for a non-empty user/assistant message", async () => {
      mockScheduleChatIndex.mockClear();
      mockInsertChain([{ id: "msg-x", sessionId: "s1", role: "assistant" }]);
      mockUpdateChain();
      await addMessage("s1", "assistant", "覚えておくべき発言", {
        id: "msg-x",
      });
      expect(mockScheduleChatIndex).toHaveBeenCalledWith("msg-x");
    });

    it("本文なしの書込み行は索引とタイムラプスに加えない", async () => {
      mockScheduleChatIndex.mockClear();
      vi.mocked(recordChatMessageAdd).mockClear();
      mockInsertChain([{ id: "write", sessionId: "s1", role: "assistant" }]);
      mockUpdateChain();
      await addMessage("s1", "assistant", "", {
        id: "write",
        metadata: JSON.stringify({
          stopped: true,
          tool_calls: [{ name: "update_event" }],
        }),
        recordTimelapse: false,
      });
      expect(mockScheduleChatIndex).not.toHaveBeenCalled();
      expect(recordChatMessageAdd).not.toHaveBeenCalled();
    });

    it("does NOT schedule episodic index for system or empty messages", async () => {
      mockScheduleChatIndex.mockClear();
      mockInsertChain([{ id: "sys", sessionId: "s1", role: "system" }]);
      mockUpdateChain();
      await addMessage("s1", "system", "internal", { id: "sys" });
      expect(mockScheduleChatIndex).not.toHaveBeenCalled();

      mockInsertChain([{ id: "blank", sessionId: "s1", role: "user" }]);
      mockUpdateChain();
      await addMessage("s1", "user", "   ", { id: "blank" });
      expect(mockScheduleChatIndex).not.toHaveBeenCalled();
    });
  });

  describe("clearProjectChatHistory", () => {
    it("refuses to delete the retry target of an unresolved completed turn", async () => {
      await registerPendingCompletedTurn();

      await expect(clearProjectChatHistory("project-1")).rejects.toThrow(
        "still waiting to be saved",
      );
      expect(mockDb.delete).not.toHaveBeenCalled();
    });
  });

  describe("updateSessionTitle", () => {
    it("reports whether the conditional generated-title update matched", async () => {
      const chain = mockUpdateChain();

      await expect(
        updateSessionTitleIfAutomatic("session-1", "自動タイトル"),
      ).resolves.toBe(false);

      expect(chain.set).toHaveBeenCalledWith(
        expect.objectContaining({ title: "自動タイトル" }),
      );
      expect(chain.set.mock.calls[0][0]).not.toHaveProperty("titleManual");
      expect(chain.where).toHaveBeenCalledWith({
        and: [{ eq: ["id", "session-1"] }, { eq: ["titleManual", 0] }],
      });
      expect(chain.returning).toHaveBeenCalledWith({ id: "id" });
    });

    it("returns true when an automatic title row was updated", async () => {
      const chain = mockUpdateChain();
      chain.returning.mockResolvedValueOnce([{ id: "session-1" }]);

      await expect(
        updateSessionTitleIfAutomatic("session-1", "自動タイトル"),
      ).resolves.toBe(true);
    });
  });

  describe("unpinStickyEntry", () => {
    it("deletes sticky pin row for the session", async () => {
      mockDeleteChain();

      await unpinStickyEntry("session-1", "sticky-abc");

      expect(mockDb.delete).toHaveBeenCalled();
    });
  });
});

describe("chatApi - Ollama endpoint snapshots", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invoke).mockResolvedValue({
      blocks: [],
      stopReason: "end_turn",
    });
  });

  it("passes the finalized endpoint on a plain request", async () => {
    await sendChatMessageWithThinking(
      [{ role: "user", content: "hello" }],
      { projectId: "project-1", pathId: "summarization" },
      undefined,
      undefined,
      null,
      undefined,
      "gemma4:latest",
      null,
      null,
      4_096,
      "ollama",
      null,
      "http://127.0.0.1:11434",
    );

    expect(vi.mocked(invoke)).toHaveBeenCalledWith(
      "send_chat_message",
      expect.objectContaining({
        provider: "ollama",
        model: "gemma4:latest",
        expectedOllamaEndpoint: "http://127.0.0.1:11434",
      }),
    );
  });

  it("passes the finalized endpoint on an Agent request", async () => {
    await sendAgentMessage(
      [{ role: "user", content: "hello" }],
      [],
      { projectId: "project-1", pathId: "chat_agent_main" },
      undefined,
      undefined,
      null,
      null,
      undefined,
      "gemma4:latest",
      null,
      null,
      4_096,
      "ollama",
      null,
      "native",
      "http://127.0.0.1:11434",
    );

    expect(vi.mocked(invoke)).toHaveBeenCalledWith(
      "send_agent_message",
      expect.objectContaining({
        provider: "ollama",
        model: "gemma4:latest",
        resolvedToolProtocol: "native",
        expectedOllamaEndpoint: "http://127.0.0.1:11434",
      }),
      expect.anything(),
    );
  });
});

describe("chatApi - session title usage scope", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "openrouter",
        model: "openrouter/anthropic/claude-sonnet-4.6",
      },
    });
  });

  afterEach(() => {
    useAiSettingsStore.setState({ settings: { ...DEFAULT_AI_SETTINGS } });
  });

  it.each([false, true])(
    "題名は Ollama の元の接続先だけを使う（URL 変更: %s）",
    async (changed) => {
      const route = resolveChatTurnRoute({
        surface: "chat",
        activeSettings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "ollama",
          model: "local:latest",
        },
        taskEffort: "low",
      });
      if (changed) {
        useAiSettingsStore.setState(({ settings }) => ({
          settings: { ...settings!, ollamaEndpoint: "http://localhost:23456" },
        }));
      } else {
        vi.mocked(invoke).mockResolvedValueOnce({
          blocks: [{ type: "text", content: "題" }],
          stopReason: "end_turn",
        });
      }
      const title = await generateSessionTitle(
        "質問",
        "返事",
        route,
        "ja",
        "A",
      );
      if (changed) {
        expect(title).toBeNull();
        expect(invoke).not.toHaveBeenCalled();
        return;
      }
      expect(title).toBe("題");
      expect(invoke).toHaveBeenCalledExactlyOnceWith(
        "send_chat_message",
        expect.objectContaining({
          provider: "ollama",
          model: route.model,
          expectedOllamaEndpoint: route.resolvedOllamaEndpoint,
        }),
        expect.anything(),
      );
      expect(mockRecordAiUsage).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "ollama", model: route.model }),
      );
    },
  );

  it.each([false, true])(
    "題名は OpenRouter の元の上流の固定だけを使う（固定の変更: %s）",
    async (changed) => {
      const route = resolveChatTurnRoute({
        surface: "chat",
        activeSettings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openrouter",
          model: "anthropic/claude-sonnet-4",
          openrouterProviderPin: "anthropic",
        },
        taskEffort: "low",
      });
      useAiSettingsStore.setState({
        settings: {
          ...route.effectiveSettings,
          openrouterProviderPin: changed ? "amazon-bedrock" : "anthropic",
        },
      });
      if (!changed) {
        vi.mocked(invoke).mockResolvedValueOnce({
          blocks: [{ type: "text", content: "題" }],
          stopReason: "end_turn",
        });
      }
      await expect(
        generateSessionTitle("質問", "返事", route, "ja", "A"),
      ).resolves.toBe(changed ? null : "題");
      expect(invoke).toHaveBeenCalledTimes(changed ? 0 : 1);
    },
  );

  it("OpenAI 互換では同名の推論モデルの引数を題名に付けない", async () => {
    const route = resolveChatTurnRoute({
      surface: "chat",
      activeSettings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "openai-compatible",
        model: "gpt-5",
        openaiCompatible: { baseUrl: "https://example.org/v1" },
      },
      taskEffort: "low",
    });
    useAiSettingsStore.setState({ settings: route.effectiveSettings });
    vi.mocked(invoke).mockResolvedValueOnce({
      blocks: [{ type: "text", content: "題" }],
      stopReason: "end_turn",
    });
    await expect(
      generateSessionTitle("質問", "返事", route, "ja", "A"),
    ).resolves.toBe("題");
    expect(invoke).toHaveBeenCalledExactlyOnceWith(
      "send_chat_message",
      expect.objectContaining({
        reasoningEnabled: null,
        reasoningEffort: null,
      }),
      expect.anything(),
    );
  });

  it("records usage against the project captured by the chat turn", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      blocks: [{ type: "text", content: "Captured title" }],
      stopReason: "end_turn",
      inputTokens: 3,
      outputTokens: 4,
    });

    await expect(
      generateSessionTitle(
        "Question",
        "Answer",
        resolveChatTurnRoute({
          surface: "chat",
          activeSettings: useAiSettingsStore.getState().settings!,
          taskEffort: "low",
        }),
        "ja",
        "captured-project",
      ),
    ).resolves.toBe("Captured title");

    expect(mockRecordAiUsage).toHaveBeenCalledWith({
      surface: "session_title",
      provider: "openrouter",
      model: "openrouter/anthropic/claude-sonnet-4.6",
      projectId: "captured-project",
      tokensIn: 3,
      tokensOut: 4,
    });
  });
});

describe("chatApi - unsupported CLI single-shot transport", () => {
  afterEach(() => {
    useAiSettingsStore.setState({ settings: { ...DEFAULT_AI_SETTINGS } });
  });

  it("rejects before IPC when Codex App Server is the active provider", async () => {
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "cli",
        cli: { kind: "codex", codexTransport: "app-server" },
      },
    });
    vi.mocked(invoke).mockClear();

    await expect(
      sendChatMessageWithThinking([{ role: "user", content: "hello" }], {
        projectId: "project-1",
        pathId: "summarization",
      }),
    ).rejects.toMatchObject({ code: "AI_SINGLE_SHOT_CLI_UNSUPPORTED" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("allows an HTTP role override while the active provider remains CLI", async () => {
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "cli",
        cli: { kind: "codex", codexTransport: "app-server" },
      },
    });
    vi.mocked(invoke).mockResolvedValueOnce({
      blocks: [{ type: "text", content: "ok" }],
      stopReason: "end_turn",
    });

    await expect(
      sendChatMessageWithThinking(
        [{ role: "user", content: "hello" }],
        { projectId: "project-1", pathId: "summarization" },
        undefined,
        undefined,
        null,
        undefined,
        null,
        "openrouter",
      ),
    ).resolves.toMatchObject({ text: "ok" });
    expect(invoke).toHaveBeenCalledWith(
      "send_chat_message",
      expect.objectContaining({ provider: "openrouter" }),
    );
  });
});

describe("chatApi - message prompt snapshot", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("saveMessagePrompt upserts the snapshot keyed to the message id", async () => {
    const onConflictDoUpdate = vi.fn().mockResolvedValue(undefined);
    const values = vi.fn().mockReturnValue({ onConflictDoUpdate });
    mockDb.insert.mockReturnValue({ values } as never);

    await saveMessagePrompt("msg-1", {
      systemPrompt: "SYSTEM PROMPT BODY",
      layers: [{ layer: "L1", label: "Project", used: 10 } as never],
      totalTokens: 42,
      model: "openrouter/anthropic/claude-sonnet-4.6",
      provider: "openrouter",
      contextWindow: 1_000_000,
    });

    expect(mockDb.insert).toHaveBeenCalled();
    const inserted = values.mock.calls[0][0] as Record<string, unknown>;
    expect(inserted.messageId).toBe("msg-1");
    expect(inserted.systemPrompt).toBe("SYSTEM PROMPT BODY");
    expect(inserted.totalTokens).toBe(42);
    expect(JSON.parse(inserted.layers as string)).toEqual({
      layers: [{ layer: "L1", label: "Project", used: 10 }],
      provider: "openrouter",
      contextWindow: 1_000_000,
    });
    // 同一メッセージの再送で最新内容に上書きされる (upsert) こと。
    expect(onConflictDoUpdate).toHaveBeenCalled();
    const conflictArg = onConflictDoUpdate.mock.calls[0][0] as {
      set: Record<string, unknown>;
    };
    expect(conflictArg.set.systemPrompt).toBe("SYSTEM PROMPT BODY");
  });

  it("getMessagePrompt returns the parsed snapshot", async () => {
    const where = vi.fn().mockResolvedValue([
      {
        messageId: "msg-1",
        systemPrompt: "BODY",
        layers: JSON.stringify([{ layer: "L1", label: "Project", used: 5 }]),
        totalTokens: 7,
        model: "m",
      },
    ]);
    const from = vi.fn().mockReturnValue({ where });
    mockDb.select.mockReturnValue({ from } as never);

    const snap = await getMessagePrompt("msg-1");
    expect(snap).not.toBeNull();
    expect(snap?.systemPrompt).toBe("BODY");
    expect(snap?.layers).toHaveLength(1);
    expect(snap?.totalTokens).toBe(7);
    expect(snap?.model).toBe("m");
    expect(snap?.provider).toBeNull();
    expect(snap?.contextWindow).toBeNull();
  });

  it("getMessagePrompt reads provider and context window from the v2 payload", async () => {
    const where = vi.fn().mockResolvedValue([
      {
        messageId: "msg-1",
        systemPrompt: "BODY",
        layers: JSON.stringify({
          layers: [{ layer: "L1", label: "Project", used: 5 }],
          provider: "ollama",
          contextWindow: 131_072,
        }),
        totalTokens: 7,
        model: "gemma4:latest",
      },
    ]);
    const from = vi.fn().mockReturnValue({ where });
    mockDb.select.mockReturnValue({ from } as never);

    await expect(getMessagePrompt("msg-1")).resolves.toMatchObject({
      provider: "ollama",
      contextWindow: 131_072,
      model: "gemma4:latest",
      layers: [{ layer: "L1", label: "Project", used: 5 }],
    });
  });

  it("getMessagePrompt returns null for an unrecorded (pre-feature) message", async () => {
    const where = vi.fn().mockResolvedValue([]);
    const from = vi.fn().mockReturnValue({ where });
    mockDb.select.mockReturnValue({ from } as never);

    const snap = await getMessagePrompt("missing");
    expect(snap).toBeNull();
  });

  it("getMessagePrompt tolerates malformed layers JSON", async () => {
    const where = vi.fn().mockResolvedValue([
      {
        messageId: "msg-1",
        systemPrompt: "BODY",
        layers: "{not json",
        totalTokens: null,
        model: null,
      },
    ]);
    const from = vi.fn().mockReturnValue({ where });
    mockDb.select.mockReturnValue({ from } as never);

    const snap = await getMessagePrompt("msg-1");
    expect(snap?.layers).toEqual([]);
    expect(snap?.totalTokens).toBeNull();
    expect(snap?.provider).toBeNull();
    expect(snap?.contextWindow).toBeNull();
  });
});
