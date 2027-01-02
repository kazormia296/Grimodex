import { describe, expect, it, vi } from "vitest";
import { createChatPersistenceStoreActions } from "./chatPersistenceStoreActions";
import type { ChatState } from "./chatStoreTypes";
import type { ChatMessage, ChatSummary } from "@/features/chat/chatTypes";
import {
  getCurrentWorkspaceIdentity,
  setCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";

// CW (DR-DA2B-R2): a user row and the non-system rows after it leave in one
// typed `chat_messages_delete` call (all-or-nothing), for the delete and for
// the edit-and-resend. A failed edit deletion is not silent.

function message(id: string, role: ChatMessage["role"]): ChatMessage {
  return {
    id,
    sessionId: "s1",
    role,
    content: `body ${id}`,
    model: null,
    tokensIn: null,
    tokensOut: null,
    durationMs: null,
    metadata: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  } as ChatMessage;
}

function setup(
  deleteMessages = vi.fn(async (_ids: string[]) => {}),
  listSummaries = vi.fn(async (): Promise<ChatSummary[]> => []),
  listMessages?: () => Promise<ChatMessage[]>,
) {
  let state = {
    activeSessionId: "s1",
    pendingUserQuestionBySession: new Map(),
    messages: [
      message("u1", "user"),
      message("a1", "assistant"),
      message("u2", "user"),
      message("sys", "system"),
      message("a2", "assistant"),
    ],
  } as unknown as ChatState;
  const runtime = {
    hasPendingCompletedTurnPersistence: () => false,
    hasPendingCompletedTurnPersistenceForMessage: () => false,
    notifyPendingCompletedTurnPersistence: vi.fn(),
    notifySaveFailure: vi.fn(),
    notifyDeleteFailure: vi.fn(),
    reportError: vi.fn(),
    reportWarning: vi.fn(),
    parseMentionedSceneIds: () => undefined,
  };
  const actions = createChatPersistenceStoreActions({
    set: (partial) => {
      state = {
        ...state,
        ...(typeof partial === "function" ? partial(state) : partial),
      };
    },
    get: () => state,
    repository: {
      addMessage: vi.fn(),
      saveMessagePrompt: vi.fn(),
      deleteMessages,
      listSummaries,
      listMessages: listMessages ?? (async () => state.messages),
    },
    runtime,
  });
  return {
    actions,
    deleteMessages,
    listSummaries,
    runtime,
    state: () => state,
  };
}

describe("chat message deletion through the CW writer", () => {
  it("deletes a user row and the non-system rows after it in one call", async () => {
    const { actions, deleteMessages, state } = setup();
    await actions.deleteMessage("u2");
    expect(deleteMessages.mock.calls).toEqual([[["u2", "a2"]]]);
    expect(state().messages.map((m) => m.id)).toEqual(["u1", "a1"]);
  });

  it("deletes an assistant row alone", async () => {
    const { actions, deleteMessages, listSummaries } = setup();
    await actions.deleteMessage("a1");
    expect(deleteMessages.mock.calls).toEqual([[["a1"]]]);
    // 要約の無い会話では、要約を読まない。
    expect(listSummaries).not.toHaveBeenCalled();
  });

  const fold = (state: ChatState) => {
    state.messages = [
      { ...message("u1", "user"), isSummarized: 1 },
      { ...message("a1", "assistant"), isSummarized: 1 },
      {
        ...message("summary-g1", "assistant"),
        metadata: JSON.stringify({ summary_id: "g1" }),
      },
      message("u2", "user"),
      message("a2", "assistant"),
    ];
  };
  const shown = (state: ChatState) =>
    state.messages.map(({ id, isSummarized }) => [id, isSummarized ? 1 : 0]);

  it("削除で要約が捨てられたら、残った行を要約前に戻し、印の行を外す", async () => {
    const { actions, state } = setup();
    fold(state());
    await actions.deleteMessage("a2");
    expect(shown(state())).toEqual([
      ["u1", 0],
      ["a1", 0],
      ["u2", 0],
    ]);
    expect(state()).toMatchObject({ summaryCount: 0, maxSummaryGeneration: 0 });
  });

  it("要約に入っていない行の削除では、要約の表示を変えない", async () => {
    const { actions, state } = setup(
      undefined,
      vi.fn(async () => [
        {
          id: "g1",
          sessionId: "s1",
          summary: "要約",
          sourceMessageIds: ["u1", "a1"],
          sourceMsgCount: 2,
          generation: 1,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ]),
    );
    fold(state());
    await actions.deleteMessage("a2");
    expect(shown(state())).toEqual([
      ["u1", 1],
      ["a1", 1],
      ["summary-g1", 0],
      ["u2", 0],
    ]);
    expect(state()).toMatchObject({ summaryCount: 1, maxSummaryGeneration: 1 });
  });

  it("削除の後に要約を読めなくても、行の削除は成功として扱う", async () => {
    const { actions, runtime, state } = setup(
      undefined,
      vi.fn().mockRejectedValue(new Error("read")),
    );
    fold(state());
    await actions.deleteMessage("a2");
    expect(state().messages.map(({ id }) => id)).not.toContain("a2");
    expect(runtime.notifyDeleteFailure).not.toHaveBeenCalled();
    expect(runtime.reportWarning).toHaveBeenCalledOnce();
  });

  it("要約を読む間に会話が替わったら、替わった後の一覧に触れない", async () => {
    const current = [{ ...message("x", "user"), isSummarized: 1 }];
    const { actions, state } = setup(
      undefined,
      vi.fn(async () => {
        state().activeSessionId = "s2";
        state().messages = current;
        return [];
      }),
    );
    fold(state());
    await actions.deleteMessage("a2");
    expect(state().messages).toBe(current);
  });

  it.each(["a2", "u2"])("%s の削除中に追加・更新した行を残す", async (id) => {
    const { actions, state } = setup();
    const deletion = actions.deleteMessage(id);
    const updated = { ...state().messages[0], content: "変更後" };
    const added = message("u3", "user");
    state().messages = [updated, ...state().messages.slice(1), added];
    await deletion;
    expect(state().messages).toEqual([
      updated,
      message("a1", "assistant"),
      ...(id === "a2" ? [message("u2", "user"), message("sys", "system")] : []),
      added,
    ]);
  });

  it("依頼からの削除対象に別会話の行があれば書き込まない", async () => {
    const { actions, deleteMessages, state } = setup();
    const mixed = [
      ...state().messages,
      { ...message("other", "assistant"), sessionId: "s2" },
    ];
    state().messages = mixed;
    await actions.deleteMessage("u2");
    expect(actions.editUserMessage("u2")).toEqual({ content: "" });
    expect(deleteMessages).not.toHaveBeenCalled();
    expect(state().messages).toBe(mixed);
  });

  it.each(["作品の切替", "作業場の開き直し"])(
    "%s 後の同じ ID の行を消さない",
    async (change) => {
      const previous = getCurrentWorkspaceIdentity();
      try {
        setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
        const { actions, state } = setup();
        state().activeProjectId = "p1";
        const deletion = actions.deleteMessage("a2");
        if (change === "作品の切替") state().activeProjectId = "p2";
        else
          setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 2 });
        const current = [message("a2", "assistant")];
        state().messages = current;
        await deletion;
        expect(state().messages).toBe(current);
      } finally {
        setCurrentWorkspaceIdentity(previous);
      }
    },
  );

  it.each([true, false])(
    "編集の削除完了は切替後の行を変更しない（成功=%s）",
    async (ok) => {
      const { actions, state } = setup(
        vi.fn(async () => {
          if (!ok) throw new Error("delete failed");
        }),
      );
      state().activeProjectId = "p1";
      actions.editUserMessage("u2");
      state().activeProjectId = "p2";
      const current = [message("a2", "assistant")];
      state().messages = current;
      await Promise.resolve();
      expect(state().messages).toBe(current);
    },
  );

  it("edit-and-resend deletes the tail in one call and reports a failure", async () => {
    const failing = vi.fn(async () => {
      throw new Error("CHAT_WRITE_REFUSED:generation-pending");
    });
    const { actions, runtime, state } = setup(failing);
    expect(actions.editUserMessage("u1")).toEqual({ content: "body u1" });
    expect(failing.mock.calls).toEqual([[["u1", "a1", "u2", "a2"]]]);
    expect(state().messages).toEqual([]);
    await vi.waitFor(() =>
      expect(runtime.notifyDeleteFailure).toHaveBeenCalledTimes(1),
    );
    expect(runtime.reportError).toHaveBeenCalledWith(
      "editUserMessage",
      expect.any(Error),
    );
  });
});
