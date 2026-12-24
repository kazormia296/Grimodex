import { beforeEach, describe, expect, it, vi } from "vitest";

import type { HistoryCommand } from "@/store/globalHistoryStore";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { _resetTimelapseGenesisBarriersForTests } from "@/features/timelapse/genesisBarrier";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";

const h = vi.hoisted(() => {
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
    invoke: vi.fn(),
    history,
    applyUndoJournal: vi.fn(),
    loadEntries: vi.fn(),
    getSnippet: vi.fn(),
    entries: [{ id: "snippet-request-1", title: "Excerpt" }],
  };
});

vi.mock("i18next", () => ({ default: { t: (key: string) => key } }));
vi.mock("@/lib/tauri", () => ({ invoke: h.invoke }));
vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: () => false,
}));
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: () => "session-1",
}));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "project-1",
}));
vi.mock("@/features/snippets/api", () => ({ getSnippet: h.getSnippet }));
vi.mock("@/features/snippets/snippetStore", () => ({
  useSnippetStore: {
    getState: () => ({
      entries: h.entries,
      loadEntries: h.loadEntries,
    }),
  },
}));
vi.mock("@/store/globalHistoryStore", () => ({
  useGlobalHistoryStore: {
    getState: () => h.history,
  },
}));
vi.mock("./authorshipSpans", () => ({
  extractAiSpansFromPmJson: () => [],
}));
vi.mock("./codex", () => ({
  markCodexContentAsAi: (content: string) => content,
}));
vi.mock("./undoJournal", () => ({ applyUndoJournal: h.applyUndoJournal }));

import { agentCreateSnippet, projectSnippetWrite } from "./snippet";

describe("agentCreateSnippet idempotency contract", () => {
  beforeEach(() => {
    _resetTimelapseGenesisBarriersForTests();
    publishCurrentProjectId("project-1");
    setCurrentWorkspaceIdentity({
      path: "/workspace/snippet.test.gdx",
      openRevision: 1,
    });

    h.invoke.mockReset();
    h.loadEntries.mockReset();
    h.getSnippet.mockReset();
    h.history.push.mockClear();
    h.history.discard.mockClear();
    h.history.records.splice(0);
    h.invoke.mockResolvedValue({
      entityId: "snippet-request-1",
      version: 1,
      changeEventUid: "change-1",
      undoJournalId: "undo-1",
    });
    h.loadEntries.mockResolvedValue(undefined);
  });

  it("読みが失敗しても作成した ID を返し、取り消しの記録を積む", async () => {
    h.history.isReplaying = false;
    h.getSnippet.mockRejectedValueOnce(new Error("read"));
    await expect(
      agentCreateSnippet({ requestId: "request", title: "Title" }),
    ).resolves.toStrictEqual({
      id: "snippet-request-1",
      title: "Title",
      version: 1,
      changeEventUid: "change-1",
    });
    expect(h.getSnippet).toHaveBeenCalledWith("project-1", "snippet-request-1");
    expect(h.history.push).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        entityId: "snippet-request-1",
        operationId: "undo-1",
      }),
    );
  });

  it("行あり：読めた行の題を返し、取り消しの記録を 1 件積む", async () => {
    h.history.isReplaying = false;
    h.getSnippet.mockResolvedValueOnce({
      id: "snippet-request-1",
      projectId: "project-1",
      title: "Read title",
    });
    await expect(
      agentCreateSnippet({ requestId: "request", title: "Title" }),
    ).resolves.toMatchObject({
      id: "snippet-request-1",
      title: "Read title",
    });
    expect(h.history.push).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        entityId: "snippet-request-1",
        operationId: "undo-1",
      }),
    );
  });

  it("行なし：不在を確かめたら、取り消しの記録は残さず、入力の題と ID で成功の形を返す", async () => {
    h.history.isReplaying = false;
    h.getSnippet.mockResolvedValueOnce(undefined);
    await expect(
      agentCreateSnippet({ requestId: "request", title: "Title" }),
    ).resolves.toStrictEqual({
      id: "snippet-request-1",
      title: "Title",
      version: 1,
      changeEventUid: "change-1",
    });
    // 書込みの応答の直後に積み、行が無いと分かったら、その段だけを外す。
    expect(h.history.push).toHaveBeenCalledTimes(1);
    expect(h.history.discard).toHaveBeenCalledTimes(1);
    expect(h.history.records).toEqual([]);
  });

  it("一覧の読みの間にも、書込みの記録は段として見えている", async () => {
    h.history.isReplaying = false;
    let seenDuringListReload: number | undefined;
    h.loadEntries.mockImplementationOnce(async () => {
      seenDuringListReload = h.history.records.length;
    });
    h.getSnippet.mockResolvedValueOnce({
      id: "snippet-request-1",
      projectId: "project-1",
      title: "Read title",
    });
    await agentCreateSnippet({ requestId: "request", title: "Title" });
    expect(seenDuringListReload).toBe(1);
    expect(h.history.records).toHaveLength(1);
  });

  it("作品の切り替え：書込みの途中で作品が変われば、読まず、取り消しの記録も積まない", async () => {
    h.history.isReplaying = false;
    h.invoke.mockImplementationOnce(async () => {
      setCurrentWorkspaceIdentity({
        path: "/workspace/snippet.other.gdx",
        openRevision: 2,
      });
      return {
        entityId: "snippet-request-1",
        version: 1,
        changeEventUid: "change-1",
        undoJournalId: "undo-1",
      };
    });
    // 境界の出口で作品の切替を検出し、例外で返す。読みも記録もしない。
    await expect(
      agentCreateSnippet({ requestId: "request", title: "Title" }),
    ).rejects.toThrow("mutation authority is not current");
    expect(h.invoke).toHaveBeenCalledWith(
      "agent_snippet_create",
      expect.anything(),
    );
    expect(h.getSnippet).not.toHaveBeenCalled();
    expect(h.history.push).not.toHaveBeenCalled();
  });

  it("passes a caller-reusable snippetId through the create payload", async () => {
    await agentCreateSnippet({
      requestId: "agent-tool:snippet-request",
      snippetId: "snippet-request-1",
      title: "Excerpt",
    });

    expect(h.invoke).toHaveBeenCalledWith("agent_snippet_create", {
      payload: expect.objectContaining({
        requestId: "agent-tool:snippet-request",
        snippetId: "snippet-request-1",
        projectId: "project-1",
        sessionId: "session-1",
        title: "Excerpt",
      }),
    });
  });
});

describe("Native snippet write projection", () => {
  it("keeps the receipt undoable when the current list hides the snippet", async () => {
    vi.clearAllMocks();
    h.history.isReplaying = false;
    setCurrentWorkspaceIdentity({ path: "/fixture", openRevision: 2 });
    await projectSnippetWrite(
      "project-1",
      "filtered",
      "snippet-journal",
      () => true,
    );
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.history.push).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "snippets",
        entityId: "filtered",
        operationId: "snippet-journal",
      }),
    );
    const [command] = h.history.push.mock.calls[0]!;
    await command.undo();
    await command.redo();
    expect(h.applyUndoJournal.mock.calls).toEqual([
      ["snippet-journal", "undo"],
      ["snippet-journal", "redo"],
    ]);
  });
});
