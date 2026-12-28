import { beforeEach, describe, expect, it, vi } from "vitest";

import type { HistoryCommand } from "@/store/globalHistoryStore";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { scheduleMentionBackfillAfterCreate } from "@/features/codex/mentionBackfill";
import { _resetTimelapseGenesisBarriersForTests } from "@/features/timelapse/genesisBarrier";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";

const {
  mockInvoke,
  mockLoadEntries,
  mockGetCodexEntryVersion,
  readEntry,
  mockNotifySameRendererDocumentWrite,
  mockScheduleCodexIndex,
  mockScheduleImeExportRefresh,
  mockEntries,
  history,
  mockApplyUndoJournal,
  mockCanResolve,
} = vi.hoisted(() => {
  // 履歴の store の代わり。実物と同じく、再生中は積まず、同じ操作は二度積まず、
  // 指定の段は参照で外す。残った段を records で見る。
  const records: HistoryCommand[] = [];
  const history = {
    isReplaying: true,
    records,
    push: vi.fn((command: HistoryCommand): boolean => {
      if (history.isReplaying) return false;
      if (records.some((r) => r.operationId === command.operationId))
        return false;
      records.push(command);
      return true;
    }),
    discard: vi.fn((command: HistoryCommand): void => {
      const index = records.lastIndexOf(command);
      if (index >= 0) records.splice(index, 1);
    }),
  };
  return {
    history,
    mockApplyUndoJournal: vi.fn(),
    mockCanResolve: vi.fn(async () => true),
    mockInvoke: vi.fn(),
    mockLoadEntries: vi.fn(),
    mockGetCodexEntryVersion: vi.fn(),
    readEntry: vi.fn(),
    mockNotifySameRendererDocumentWrite: vi.fn(),
    mockScheduleCodexIndex: vi.fn(),
    mockScheduleImeExportRefresh: vi.fn(),
    mockEntries: [
      {
        id: "entry-1",
        name: "Before",
        type: "character",
        version: 4,
      },
    ],
  };
});

vi.mock("i18next", () => ({ default: { t: (key: string) => key } }));
vi.mock("@/lib/tauri", () => ({ invoke: mockInvoke }));
vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: () => false,
}));
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: () => "session-1",
}));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "project-1",
}));
vi.mock("@/features/codex/codexStore", () => ({
  useCodexStore: {
    getState: () => ({
      entries: mockEntries,
      loadEntries: mockLoadEntries,
    }),
  },
}));
vi.mock("@/store/globalHistoryStore", () => ({
  useGlobalHistoryStore: {
    getState: () => history,
    // 版の覚えは履歴が空になった時の掃除を購読する（この試験では発火させない）。
    subscribe: () => () => undefined,
  },
}));
vi.mock("@/features/attribution/aiAuthorship", () => ({
  aiAuthorshipAttrs: (opts: {
    model?: string | null;
    chatMessageId?: string | null;
    traceId?: string | null;
  }) => ({
    source: "ai",
    timestamp: "2026-07-27T00:00:00.000Z",
    model: opts.model ?? null,
    chatMessageId: opts.chatMessageId ?? null,
    traceId: opts.traceId ?? null,
  }),
}));
vi.mock("./authorshipSpans", () => ({
  extractAiSpansFromPmJson: () => [],
  syntheticAiSpans: () => [],
}));
vi.mock("./undoJournal", () => ({ applyUndoJournal: mockApplyUndoJournal }));
vi.mock("@/features/codex/api", () => ({ getCodexEntry: readEntry }));
vi.mock("@/features/codex/mentionBackfill", () => ({
  scheduleMentionBackfillAfterCreate: vi.fn(),
}));
vi.mock("@/features/chat/agent/codexEntryReadContext", () => ({
  canResolveCodexEntry: mockCanResolve,
}));
vi.mock("@/features/codex/version", () => ({
  getCodexEntryVersion: mockGetCodexEntryVersion,
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleCodexIndex: mockScheduleCodexIndex,
}));
vi.mock("@/features/ime/scheduler", () => ({
  scheduleImeExportRefresh: mockScheduleImeExportRefresh,
}));
vi.mock("@/features/concurrency/documentWriteNotification", () => ({
  notifySameRendererDocumentWrite: mockNotifySameRendererDocumentWrite,
}));

import {
  agentCreateCodexEntry,
  agentUpdateCodexEntry,
  markCodexContentAsAi,
  projectCodexWrite,
} from "./codex";
import { validateAgentProseMirrorJson } from "./richTextInput";

const paragraphDoc = JSON.stringify({
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [{ type: "text", text: "正文" }],
    },
  ],
});

describe("markCodexContentAsAi", () => {
  it("normalizes through the editor schema and marks text as AI-authored", () => {
    const marked = markCodexContentAsAi(paragraphDoc, {
      model: "openai/test",
      chatMessageId: "message-1",
      traceId: "trace-1",
    });

    expect(() => validateAgentProseMirrorJson(marked)).not.toThrow();
    const parsed = JSON.parse(marked) as {
      content: Array<{
        content: Array<{
          marks: Array<{ type: string; attrs: Record<string, unknown> }>;
        }>;
      }>;
    };
    expect(parsed.content[0]!.content[0]!.marks).toContainEqual({
      type: "authorship",
      attrs: expect.objectContaining({
        source: "ai",
        model: "openai/test",
        chatMessageId: "message-1",
        traceId: "trace-1",
      }),
    });
  });

  it.each([
    "not-json",
    "{}",
    JSON.stringify({
      type: "doc",
      content: [{ type: "unknown-node" }],
    }),
    JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "x",
              marks: [{ type: "unknown-mark" }],
            },
          ],
        },
      ],
    }),
  ])("rejects malformed or schema-invalid content", (input) => {
    expect(() => markCodexContentAsAi(input)).toThrow();
  });
});

describe("agentUpdateCodexEntry document notification", () => {
  beforeEach(() => {
    _resetTimelapseGenesisBarriersForTests();
    publishCurrentProjectId("project-1");
    setCurrentWorkspaceIdentity({
      path: "/workspace/codex-rich-text.test.gdx",
      openRevision: 1,
    });

    mockInvoke.mockReset();
    mockLoadEntries.mockReset();
    mockGetCodexEntryVersion.mockReset();
    mockNotifySameRendererDocumentWrite.mockReset();
    mockScheduleCodexIndex.mockReset();
    mockScheduleImeExportRefresh.mockReset();

    mockInvoke.mockResolvedValue({
      entityId: "entry-1",
      version: 5,
      changeEventUid: "change-1",
      undoJournalId: "undo-1",
    });
    mockLoadEntries.mockResolvedValue(undefined);
    mockGetCodexEntryVersion.mockResolvedValue(4);
  });

  describe("確定した項目の確認", () => {
    const create = () =>
      agentCreateCodexEntry(
        { requestId: "request", name: "N", type: "T" },
        null,
        { sceneId: "scene-1" },
      );
    const ack = {
      id: "created",
      name: "N",
      type: "T",
      version: 5,
      changeEventUid: "change-1",
    };
    const row = {
      id: "created",
      name: "DB-N",
      type: "DB-T",
      contextMode: "mentioned",
    };
    function recorded(entityId: string) {
      expect(history.push).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ entityId, operationId: "undo-1" }),
      );
    }
    beforeEach(() => {
      history.isReplaying = false;
      history.push.mockClear();
      history.discard.mockClear();
      history.records.splice(0);
      readEntry.mockReset().mockResolvedValue(row);
      mockInvoke.mockResolvedValue({
        entityId: "created",
        version: 5,
        changeEventUid: "change-1",
        undoJournalId: "undo-1",
      });
    });

    it("作成した ID の行を返し、取り消しの記録を積む", async () => {
      await expect(create()).resolves.toBe(row);
      expect(readEntry).toHaveBeenCalledExactlyOnceWith("project-1", "created");
      expect(mockCanResolve).toHaveBeenCalledWith(
        "project-1",
        "scene-1",
        "created",
      );
      recorded("created");
    });

    it("作成後の読みが失敗したら確定した ID と入力を返す", async () => {
      readEntry.mockRejectedValueOnce(new Error("read"));
      await expect(create()).resolves.toStrictEqual(ack);
      recorded("created");
    });

    it("作成後の判定が除外なら、入力だけを名前と種類に使う", async () => {
      readEntry.mockResolvedValueOnce({ ...row, contextMode: "hidden" });
      mockCanResolve.mockResolvedValueOnce(false);
      await expect(create()).resolves.toStrictEqual(ack);
      recorded("created");
    });

    it.each([null, undefined])(
      "作成後の行が %s なら記録しない",
      async (missing) => {
        readEntry.mockResolvedValueOnce(missing);
        await expect(create()).resolves.toStrictEqual(ack);
        // 書込みの応答の直後に積み、行が無いと分かったら、その段だけを外す。
        expect(history.push).toHaveBeenCalledTimes(1);
        expect(history.discard).toHaveBeenCalledTimes(1);
        expect(history.records).toEqual([]);
      },
    );

    it("更新後の読みが失敗したら、入力だけを名前と種類に使う", async () => {
      mockInvoke.mockResolvedValueOnce({
        entityId: "entry-1",
        undoJournalId: "undo-1",
        version: 5,
        changeEventUid: "change-1",
      });
      readEntry.mockRejectedValueOnce(new Error("read"));
      await expect(
        agentUpdateCodexEntry({ entryId: "entry-1", name: "After" }),
      ).resolves.toStrictEqual({
        ...ack,
        id: "entry-1",
        name: "After",
        type: "",
      });
      expect(readEntry).toHaveBeenCalledExactlyOnceWith("project-1", "entry-1");
      recorded("entry-1");
    });

    it("更新後の判定が除外なら、更新前の名前と種類を使わない", async () => {
      mockInvoke.mockResolvedValueOnce({
        entityId: "entry-1",
        undoJournalId: "undo-1",
        version: 5,
        changeEventUid: "change-1",
      });
      readEntry.mockResolvedValueOnce({
        ...row,
        id: "entry-1",
        contextMode: "hidden",
      });
      mockCanResolve.mockResolvedValueOnce(false);
      await expect(
        agentUpdateCodexEntry({ entryId: "entry-1", summary: "S" }, null, {
          writeOpts: { sceneId: "scene-1" },
        }),
      ).resolves.toStrictEqual({ ...ack, id: "entry-1", name: "", type: "" });
      expect(mockCanResolve).toHaveBeenCalledWith(
        "project-1",
        "scene-1",
        "entry-1",
      );
      recorded("entry-1");
    });

    it.each(["invoke", "read"])(
      "%s 中の開き直しでは記録しない",
      async (when) => {
        const reopen = () =>
          setCurrentWorkspaceIdentity({
            path: "/workspace/codex-rich-text.test.gdx",
            openRevision: 2,
          });
        if (when === "invoke")
          mockInvoke.mockImplementationOnce(async () => {
            reopen();
            return { entityId: "entry-1", undoJournalId: "undo-1" };
          });
        else
          readEntry.mockImplementationOnce(async () => {
            reopen();
            return row;
          });
        await expect(create()).rejects.toThrow(
          "mutation authority is not current",
        );
        expect(mockLoadEntries).toHaveBeenCalledOnce();
        expect(readEntry).toHaveBeenCalledTimes(when === "invoke" ? 0 : 1);
        // invoke の後に作品が変わった時は積まない。読みの後なら積んでから外すので、残る段は無い。
        expect(history.push).toHaveBeenCalledTimes(when === "invoke" ? 0 : 1);
        expect(history.discard).toHaveBeenCalledTimes(
          when === "invoke" ? 0 : 1,
        );
        expect(history.records).toEqual([]);
      },
    );
  });

  it("notifies the exact base-document key after a successful update", async () => {
    await agentUpdateCodexEntry({ entryId: "entry-1", name: "After" });

    expect(mockNotifySameRendererDocumentWrite).toHaveBeenCalledWith(
      { kind: "codex", id: "entry-1", phaseId: null },
      {
        domain: "codex",
        opType: "entry.update",
        entityId: "entry-1",
      },
    );
  });

  it("passes a caller-reusable entryId through the create payload", async () => {
    await agentCreateCodexEntry({
      requestId: "agent-tool:codex-request",
      entryId: "entry-1",
      type: "character",
      name: "Before",
    });

    expect(mockInvoke).toHaveBeenCalledWith("agent_codex_create", {
      payload: expect.objectContaining({
        requestId: "agent-tool:codex-request",
        entryId: "entry-1",
        projectId: "project-1",
        sessionId: "session-1",
        typeSlug: "character",
        name: "Before",
      }),
    });
  });
});

describe("Native Codex write projection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    history.isReplaying = false;
    history.records.splice(0);
    setCurrentWorkspaceIdentity({ path: "/fixture", openRevision: 3 });
  });

  it.each([
    ["create_codex_entry", true, "codex.store.agentHistoryCreate"],
    ["update_codex_entry", false, "codex.store.agentHistoryUpdate"],
    ["update_codex_entry", true, "codex.store.agentHistoryUpdate"],
  ] as const)(
    "reflects %s with IME refresh %s even outside the active list",
    async (tool, refreshIme, label) => {
      let currentTurn = true;
      await projectCodexWrite(
        tool,
        "project-1",
        "out-of-view",
        "journal",
        refreshIme,
        () => currentTurn,
      );
      expect(mockInvoke).not.toHaveBeenCalled();
      expect(scheduleMentionBackfillAfterCreate).toHaveBeenCalledTimes(
        tool === "create_codex_entry" ? 1 : 0,
      );
      expect(mockScheduleCodexIndex).toHaveBeenCalledWith("out-of-view");
      expect(mockScheduleImeExportRefresh).toHaveBeenCalledTimes(
        refreshIme ? 1 : 0,
      );
      expect(mockNotifySameRendererDocumentWrite).toHaveBeenCalledTimes(
        tool === "update_codex_entry" ? 1 : 0,
      );
      expect(history.push).toHaveBeenCalledWith(
        expect.objectContaining({
          entityId: "out-of-view",
          operationId: "journal",
          label,
          kind: "codex",
        }),
      );
      const [command] = history.push.mock.calls[0]!;
      currentTurn = false;
      await command.undo();
      expect(mockApplyUndoJournal).toHaveBeenCalledWith("journal", "undo");
      setCurrentWorkspaceIdentity({ path: "/fixture", openRevision: 4 });
      await command.redo();
      expect(mockApplyUndoJournal).toHaveBeenCalledTimes(1);
    },
  );

  it("does not notify or schedule in a replacement scope after reload", async () => {
    let current = true;
    mockLoadEntries.mockImplementationOnce(async () => {
      current = false;
    });
    await projectCodexWrite(
      "update_codex_entry",
      "project-1",
      "entry-1",
      "journal",
      true,
      () => current,
    );
    expect(mockNotifySameRendererDocumentWrite).not.toHaveBeenCalled();
    expect(mockScheduleImeExportRefresh).not.toHaveBeenCalled();
    expect(mockScheduleCodexIndex).not.toHaveBeenCalled();
    expect(history.push).toHaveBeenCalledTimes(1);
  });

  it("作業場が変わった後の AI 作成完了では補いを予約しない", async () => {
    await projectCodexWrite(
      "create_codex_entry",
      "project-1",
      "new",
      "journal",
      true,
      undefined,
      {
        projectId: "project-1",
        currentProjectId: () => "project-1",
        workspacePath: "/fixture",
        workspaceOpenRevision: 2,
      },
    );
    expect(scheduleMentionBackfillAfterCreate).not.toHaveBeenCalled();
  });

  it("古い turn の作成完了では補いを予約しない", async () => {
    await projectCodexWrite(
      "create_codex_entry",
      "project-1",
      "new",
      "journal",
      true,
      () => false,
    );
    expect(scheduleMentionBackfillAfterCreate).not.toHaveBeenCalled();
  });

  it("keeps the confirmed undo journal when reloading fails", async () => {
    const error = new Error("unavailable");
    mockLoadEntries.mockRejectedValueOnce(error);
    await expect(
      projectCodexWrite(
        "create_codex_entry",
        "project-1",
        "new",
        "journal",
        true,
        () => true,
      ),
    ).rejects.toBe(error);
    expect(scheduleMentionBackfillAfterCreate).toHaveBeenCalledWith(
      "project-1",
    );
    expect(history.push).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: "journal" }),
    );
    expect(mockInvoke).not.toHaveBeenCalled();
  });
});
