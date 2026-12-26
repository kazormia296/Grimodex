import { describe, expect, it, vi, beforeEach } from "vitest";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";

const h = vi.hoisted(() => ({
  blockIfPolicyOff: vi.fn(() => false),
  invoke: vi.fn(),
  load: vi.fn().mockResolvedValue(undefined),
  items: [] as Array<Record<string, unknown>>,
  getForeshadow: vi.fn(),
  push: vi.fn(),
  discard: vi.fn(),
  isReplaying: false,
  applyUndoJournal: vi.fn().mockResolvedValue(undefined),
  reloadAfterCommit: vi.fn().mockResolvedValue(undefined),
  projectId: "p1",
}));

vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: h.blockIfPolicyOff,
}));
vi.mock("@/lib/tauri", () => ({
  invoke: h.invoke,
}));
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: () => "sess-1",
}));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => h.projectId,
}));
vi.mock("@/features/foreshadow/api", () => ({
  getForeshadow: h.getForeshadow,
}));
vi.mock("@/features/foreshadow/foreshadowStore", () => ({
  reloadForeshadowsAfterCommit: h.reloadAfterCommit,
  foreshadowReplayVersions: () => undefined,
  useForeshadowStore: {
    getState: () => ({ load: h.load, items: h.items }),
  },
}));
vi.mock("@/store/globalHistoryStore", () => ({
  useGlobalHistoryStore: {
    getState: () => ({
      isReplaying: h.isReplaying,
      push: h.push,
      discard: h.discard,
    }),
  },
}));
vi.mock("./undoJournal", () => ({
  applyUndoJournal: h.applyUndoJournal,
}));

import {
  agentCreateForeshadow,
  agentUpdateForeshadow,
  projectMastraForeshadowWrite,
} from "./foreshadow";

const writeResult = {
  entityId: "f1",
  version: 1,
  changeEventUid: "uid-1",
  undoJournalId: "j1",
};

const storedItem = {
  id: "f1",
  projectId: "p1",
  title: "刻印の謎",
  intent: null,
  notes: null,
  payoffConfirmed: false,
  abandoned: false,
  secret: false,
  loadBearing: null,
  version: 1,
};

beforeEach(() => {
  // 実の段は積めた時に true を返し、その段を外せる。試験をまたいで呼び出しを持ち越さない。
  h.push.mockReset().mockReturnValue(true);
  h.discard.mockReset();
  h.getForeshadow
    .mockReset()
    .mockImplementation(
      async (id: string) => h.items.find((item) => item.id === id) ?? null,
    );
});

describe("projectMastraForeshadowWrite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.projectId = "p1";
    h.items = [{ ...storedItem }];
    h.isReplaying = false;
  });

  it.each(["create_foreshadow", "update_foreshadow"] as const)(
    "projects %s with its committed journal and never repeats the write",
    async (tool) => {
      let turnCurrent = true;
      await projectMastraForeshadowWrite(
        tool,
        "p1",
        "f1",
        "j1",
        () => turnCurrent,
      );
      expect(h.reloadAfterCommit).toHaveBeenCalledTimes(1);
      expect(h.push).toHaveBeenCalledTimes(1);
      const history = h.push.mock.calls[0][0];
      expect(history).toMatchObject({
        kind: "foreshadow",
        entityId: "f1",
        operationId: "j1",
      });
      turnCurrent = false;
      await history.undo();
      await history.redo();
      expect(h.applyUndoJournal.mock.calls).toEqual([
        ["j1", "undo"],
        ["j1", "redo"],
      ]);
      expect(h.invoke).not.toHaveBeenCalled();
    },
  );

  it("drops stale receipts and does not register history when the scope changes during reload", async () => {
    let current = false;
    const project = () =>
      projectMastraForeshadowWrite(
        "update_foreshadow",
        "p1",
        "f1",
        "j1",
        () => current,
      );
    await project();
    expect(h.reloadAfterCommit).not.toHaveBeenCalled();
    current = true;
    h.reloadAfterCommit.mockImplementationOnce(async () => {
      current = false;
    });
    await project();
    expect(h.reloadAfterCommit).toHaveBeenCalledTimes(1);
    // 応答の直後に積んだ段は、権限が失われたので、積んだ段だけを外す。
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.discard).toHaveBeenCalledExactlyOnceWith(h.push.mock.calls[0][0]);
  });

  it.each([
    { reason: "deleted", rows: [] },
    {
      reason: "in a different project",
      rows: [{ ...storedItem, projectId: "other" }],
    },
  ])(
    "skips journal registration for a target that is $reason",
    async ({ rows }) => {
      h.items = rows;
      await expect(
        projectMastraForeshadowWrite(
          "create_foreshadow",
          "p1",
          "f1",
          "j1",
          () => true,
        ),
      ).rejects.toThrow("not found after reload");
      // 応答の直後に積んだ段は、行が無いと分かったので外す。
      expect(h.push).toHaveBeenCalledTimes(1);
      expect(h.discard).toHaveBeenCalledExactlyOnceWith(
        h.push.mock.calls[0][0],
      );
      expect(h.invoke).not.toHaveBeenCalled();
    },
  );

  it("registers the committed operation before the reload, keeps it when the reload fails, and does not record a retry twice", async () => {
    h.reloadAfterCommit.mockRejectedValueOnce(new Error("read failed"));
    const receive = () =>
      projectMastraForeshadowWrite(
        "update_foreshadow",
        "p1",
        "f1",
        "j1",
        () => true,
      );
    await expect(receive()).rejects.toThrow("read failed");
    // 読みが失敗しても、応答の直後に積んだ確定した記録は残す。
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.discard).not.toHaveBeenCalled();
    // 同じ操作の再試行は、積んだ段があるので二度積まない。
    h.push.mockReturnValueOnce(false);
    await receive();
    expect(h.push).toHaveBeenCalledTimes(2);
    expect(h.discard).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalled();
  });
});

describe("agentCreateForeshadow", () => {
  beforeEach(() => {
    h.blockIfPolicyOff.mockClear();
    h.blockIfPolicyOff.mockReturnValue(false);
    h.invoke.mockClear();
    h.invoke.mockResolvedValue(writeResult);
    h.load.mockClear();
    h.push.mockClear();
    h.items = [{ ...storedItem }];
    h.isReplaying = false;
  });

  it("is gated by knowledgeWrite and never invokes when off", async () => {
    h.blockIfPolicyOff.mockReturnValue(true);
    await expect(
      agentCreateForeshadow({
        requestId: "agent-tool:create-gated",
        title: "x",
      }),
    ).rejects.toThrow();
    expect(h.blockIfPolicyOff).toHaveBeenCalledWith("knowledgeWrite");
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("invokes the tracked command, reloads the store, and pushes undo history", async () => {
    const result = await agentCreateForeshadow({
      requestId: "agent-tool:foreshadow-request",
      foreshadowId: "f1",
      title: "刻印の謎",
    });

    expect(h.invoke).toHaveBeenCalledWith("agent_foreshadow_create", {
      payload: {
        requestId: "agent-tool:foreshadow-request",
        eventUid: "agent-tool:foreshadow-request",
        origin: "ai-apply",
        authorityRoute: "interactive-agent-command",
        caller: "chat-tool-executor",
        controls: [
          "knowledge-write-policy",
          "stable-request-id",
          "agent-provenance",
          "field-authority",
          "typed-writer",
          "occ",
          "undo-journal",
          "change-event",
          "change-feed",
        ],
        provenance: {
          requestId: "agent-tool:foreshadow-request",
          traceId: "agent-tool:foreshadow-request",
        },
        writesAuthorityProtectedField: false,
        originalTransactionId: null,
        undoJournalId: null,
        foreshadowId: "f1",
        projectId: "p1",
        sessionId: "sess-1",
        writerSessionId: "sess-1",
        title: "刻印の謎",
        intent: null,
        notes: null,
        loadBearing: null,
        secret: false,
      },
    });
    expect(h.load).toHaveBeenCalledWith("p1");
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.push.mock.calls[0][0]).toMatchObject({
      kind: "foreshadow",
      operationId: "j1",
      entityId: "f1",
    });
    expect(result.id).toBe("f1");
  });

  it("defaults secret to false and passes an explicit false through", async () => {
    await agentCreateForeshadow({
      requestId: "agent-tool:create-open",
      title: "open plant",
      secret: false,
    });
    expect(h.invoke.mock.calls[0][1].payload.secret).toBe(false);
  });

  it("rejects an unknown loadBearing before invoking", async () => {
    await expect(
      agentCreateForeshadow({
        requestId: "agent-tool:create-invalid",
        title: "x",
        loadBearing: "urgent" as never,
      }),
    ).rejects.toThrow();
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("rejects an empty request identity before invoking", async () => {
    await expect(
      agentCreateForeshadow({ requestId: " ", title: "x" }),
    ).rejects.toThrow("requestId");
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("undo/redo closures apply the journal and reload the store", async () => {
    await agentCreateForeshadow({
      requestId: "agent-tool:create-history",
      title: "刻印の謎",
    });
    const cmd = h.push.mock.calls[0][0];
    await cmd.undo();
    expect(h.applyUndoJournal).toHaveBeenCalledWith("j1", "undo");
    await cmd.redo();
    expect(h.applyUndoJournal).toHaveBeenCalledWith("j1", "redo");
  });

  it("keeps the AI step before a manual step recorded while the store reloads", async () => {
    h.load.mockImplementationOnce(async () => {
      h.push({
        kind: "codex",
        label: "手の変更",
        operationId: "manual-during-read",
        undo: async () => {},
        redo: async () => {},
      });
    });
    await agentCreateForeshadow({
      requestId: "agent-tool:order-read",
      foreshadowId: "f1",
      title: "刻印の謎",
    });
    expect(h.push.mock.calls.map(([command]) => command.operationId)).toEqual([
      "j1",
      "manual-during-read",
    ]);
  });

  it("does not push history while replaying", async () => {
    h.isReplaying = true;
    await agentCreateForeshadow({
      requestId: "agent-tool:create-replay",
      title: "刻印の謎",
    });
    expect(h.push).not.toHaveBeenCalled();
  });

  it("読みが失敗しても作成した ID と入力を返す", async () => {
    h.getForeshadow.mockRejectedValueOnce(new Error("read"));
    await expect(
      agentCreateForeshadow({ requestId: "create", title: "New" }),
    ).resolves.toStrictEqual({
      id: "f1",
      title: "New",
      version: 1,
      changeEventUid: "uid-1",
    });
    expect(h.getForeshadow).toHaveBeenCalledExactlyOnceWith("f1");
    expect(h.push).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ entityId: "f1", operationId: "j1" }),
    );
  });

  it("作成中の開き直しでは個別の読みと記録を省く", async () => {
    setCurrentWorkspaceIdentity({ path: "/work", openRevision: 1 });
    h.invoke.mockImplementationOnce(async () => {
      setCurrentWorkspaceIdentity({ path: "/work", openRevision: 2 });
      return writeResult;
    });
    await expect(
      agentCreateForeshadow({ requestId: "create", title: "New" }),
    ).resolves.toMatchObject({ id: "f1", title: "New" });
    expect(h.load).toHaveBeenCalledExactlyOnceWith("p1");
    expect(h.getForeshadow).not.toHaveBeenCalled();
    expect(h.push).not.toHaveBeenCalled();
  });

  it("別作品の行は結果や記録に使わない", async () => {
    h.getForeshadow.mockResolvedValueOnce({
      ...storedItem,
      projectId: "other",
    });
    await expect(
      agentCreateForeshadow({ requestId: "create", title: "New" }),
    ).resolves.toMatchObject({ id: "f1", title: "New" });
    // 応答の直後に積んだ段は、読みで別作品と分かったので外す。
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.discard).toHaveBeenCalledExactlyOnceWith(h.push.mock.calls[0][0]);
  });

  it("行がなければ作成した ID を返し、記録しない", async () => {
    h.items = [];
    await expect(
      agentCreateForeshadow({
        requestId: "agent-tool:create-ghost",
        title: "ghost",
      }),
    ).resolves.toMatchObject({ id: "f1", title: "ghost" });
    // 応答の直後に積んだ段は、行が無いと分かったので外す。
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.discard).toHaveBeenCalledExactlyOnceWith(h.push.mock.calls[0][0]);
  });
});

describe("agentUpdateForeshadow", () => {
  beforeEach(() => {
    h.blockIfPolicyOff.mockClear();
    h.blockIfPolicyOff.mockReturnValue(false);
    h.invoke.mockClear();
    h.invoke.mockResolvedValue(writeResult);
    h.load.mockClear();
    h.push.mockClear();
    h.items = [{ ...storedItem, payoffConfirmed: true }];
    h.isReplaying = false;
  });

  it("更新後の読みが失敗しても返り値は入力と確定した ID と版だけになる", async () => {
    h.getForeshadow.mockRejectedValueOnce(new Error("read"));
    await expect(
      agentUpdateForeshadow({
        requestId: "update",
        foreshadowId: "f1",
        baseVersion: 1,
        payoffConfirmed: false,
      }),
    ).resolves.toStrictEqual({
      id: "f1",
      payoffConfirmed: false,
      version: 1,
      changeEventUid: "uid-1",
    });
    expect(h.getForeshadow).toHaveBeenCalledExactlyOnceWith("f1");
    expect(h.push).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ entityId: "f1", operationId: "j1" }),
    );
  });

  it("更新後の行がなければ、返り値は入力と確定した ID と版だけになる", async () => {
    h.getForeshadow.mockResolvedValueOnce(null);
    await expect(
      agentUpdateForeshadow({
        requestId: "update-missing",
        foreshadowId: "f1",
        baseVersion: 1,
        title: "改題",
        abandoned: true,
      }),
    ).resolves.toStrictEqual({
      id: "f1",
      title: "改題",
      abandoned: true,
      version: 1,
      changeEventUid: "uid-1",
    });
    expect(h.getForeshadow).toHaveBeenCalledExactlyOnceWith("f1");
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.discard).toHaveBeenCalledExactlyOnceWith(h.push.mock.calls[0][0]);
  });

  it("別作品の行は返り値に使わず、入力と確定した ID と版だけを返す", async () => {
    h.getForeshadow.mockResolvedValueOnce({
      ...storedItem,
      projectId: "other",
      title: "別作品の題",
    });
    await expect(
      agentUpdateForeshadow({
        requestId: "update-other",
        foreshadowId: "f1",
        baseVersion: 1,
        abandoned: true,
      }),
    ).resolves.toStrictEqual({
      id: "f1",
      abandoned: true,
      version: 1,
      changeEventUid: "uid-1",
    });
    expect(h.getForeshadow).toHaveBeenCalledExactlyOnceWith("f1");
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.discard).toHaveBeenCalledExactlyOnceWith(h.push.mock.calls[0][0]);
  });

  it("keeps the AI step before a manual step recorded while the store reloads", async () => {
    h.load.mockImplementationOnce(async () => {
      h.push({
        kind: "codex",
        label: "手の変更",
        operationId: "manual-during-read",
        undo: async () => {},
        redo: async () => {},
      });
    });
    await agentUpdateForeshadow({
      requestId: "update-order-read",
      foreshadowId: "f1",
      baseVersion: 1,
      title: "改題",
    });
    expect(h.push.mock.calls.map(([command]) => command.operationId)).toEqual([
      "j1",
      "manual-during-read",
    ]);
  });

  it("is gated by knowledgeWrite", async () => {
    h.blockIfPolicyOff.mockReturnValue(true);
    await expect(
      agentUpdateForeshadow({
        requestId: "agent-tool:update-gated",
        foreshadowId: "f1",
        baseVersion: 1,
        title: "x",
      }),
    ).rejects.toThrow();
    expect(h.blockIfPolicyOff).toHaveBeenCalledWith("knowledgeWrite");
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("rejects an empty patch before invoking", async () => {
    await expect(
      agentUpdateForeshadow({
        requestId: "agent-tool:update-empty",
        foreshadowId: "f1",
        baseVersion: 1,
      }),
    ).rejects.toThrow();
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("rejects an empty request identity before invoking", async () => {
    await expect(
      agentUpdateForeshadow({
        requestId: " ",
        foreshadowId: "f1",
        baseVersion: 1,
        title: "x",
      }),
    ).rejects.toThrow("requestId");
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("invokes the tracked command with only the provided fields and pushes undo", async () => {
    const result = await agentUpdateForeshadow({
      requestId: "agent-tool:update-f1",
      foreshadowId: "f1",
      baseVersion: 1,
      payoffConfirmed: true,
    });

    expect(h.invoke).toHaveBeenCalledWith("agent_foreshadow_update", {
      payload: {
        requestId: "agent-tool:update-f1",
        eventUid: "agent-tool:update-f1",
        origin: "ai-apply",
        authorityRoute: "interactive-agent-command",
        caller: "chat-tool-executor",
        controls: [
          "knowledge-write-policy",
          "stable-request-id",
          "agent-provenance",
          "field-authority",
          "typed-writer",
          "occ",
          "undo-journal",
          "change-event",
          "change-feed",
        ],
        provenance: {
          requestId: "agent-tool:update-f1",
          traceId: "agent-tool:update-f1",
        },
        writesAuthorityProtectedField: false,
        originalTransactionId: null,
        undoJournalId: null,
        projectId: "p1",
        sessionId: "sess-1",
        writerSessionId: "sess-1",
        foreshadowId: "f1",
        baseVersion: 1,
        title: null,
        intent: null,
        notes: null,
        loadBearing: null,
        payoffConfirmed: true,
        abandoned: null,
        secret: null,
      },
    });
    expect(h.load).toHaveBeenCalledWith("p1");
    expect(h.push.mock.calls[0][0]).toMatchObject({
      kind: "foreshadow",
      entityId: "f1",
    });
    expect(result.payoffConfirmed).toBe(true);
  });
});
