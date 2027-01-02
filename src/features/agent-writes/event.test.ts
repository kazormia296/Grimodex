import { describe, expect, it, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  blockIfPolicyOff: vi.fn(() => false),
  invoke: vi.fn(),
  bumpRevision: vi.fn(),
  push: vi.fn(),
  isReplaying: false,
  applyUndoJournal: vi.fn().mockResolvedValue(undefined),
  scheduleEventIndex: vi.fn(),
  notifySameRendererDocumentWrite: vi.fn(),
  currentProjectId: "p1",
  captureSticky: vi.fn().mockResolvedValue(undefined),
  restoreSticky: vi.fn().mockResolvedValue(undefined),
  createOwnerStickyMemory: vi.fn(() => ({
    capture: vi.fn((...args: unknown[]) => h.captureSticky(...args)),
    restore: vi.fn((...args: unknown[]) => h.restoreSticky(...args)),
  })),
}));

vi.mock("i18next", () => ({ default: { t: (k: string) => k } }));
vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: h.blockIfPolicyOff,
}));
vi.mock("@/lib/tauri", () => ({ invoke: h.invoke }));
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: () => "sess-1",
}));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => h.currentProjectId,
}));
vi.mock("@/features/chronicle/chronicleStore", () => ({
  useChronicleStore: {
    getState: () => ({ bumpRevision: h.bumpRevision }),
  },
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleEventIndex: h.scheduleEventIndex,
}));
vi.mock("@/features/editor/stickies/ownerStickyMemory", () => ({
  createOwnerStickyMemory: h.createOwnerStickyMemory,
}));
vi.mock("@/features/concurrency/documentWriteNotification", () => ({
  notifySameRendererDocumentWrite: h.notifySameRendererDocumentWrite,
}));
vi.mock("@/store/globalHistoryStore", () => ({
  useGlobalHistoryStore: {
    getState: () => ({ isReplaying: h.isReplaying, push: h.push }),
  },
}));
vi.mock("./undoJournal", () => ({ applyUndoJournal: h.applyUndoJournal }));

import {
  uiLinkSceneEvent,
  uiSetSceneEventKind,
  uiUnlinkSceneEvent,
  agentLinkSceneEvent,
  agentLinkSceneEventsBatch,
  agentAddEventRelation,
  agentCreateEvent,
  agentUpdateEvent,
  agentDeleteEvent,
  uiCreateEvent,
  uiUpdateEvent,
  uiDeleteEvent,
  uiSetEventParticipants,
} from "./event";

const writeResult = {
  entityId: "e1",
  version: 1,
  changeEventUid: "uid-1",
  undoJournalId: "j1",
};

describe("シーンと出来事の手動リンクの tracked-write", () => {
  beforeEach(() => {
    h.blockIfPolicyOff.mockClear();
    h.blockIfPolicyOff.mockReturnValue(false);
    h.invoke.mockClear();
    h.invoke.mockImplementation(async (command: string) =>
      command === "event_get_version" ? 0 : writeResult,
    );
    h.bumpRevision.mockClear();
    h.push.mockClear();
    h.notifySameRendererDocumentWrite.mockClear();
    h.scheduleEventIndex.mockClear();
    h.isReplaying = false;
    h.currentProjectId = "p1";
  });

  it("surface='manual' で policy gate を通さず tracked link を invoke する", async () => {
    await uiLinkSceneEvent("s1", "e1");
    // skipPolicyGate:true の短絡で knowledgeWrite ゲートは参照されない。
    expect(h.blockIfPolicyOff).not.toHaveBeenCalled();
    expect(h.invoke).toHaveBeenCalledWith("scene_event_link", {
      payload: expect.objectContaining({
        requestId: expect.any(String),
        projectId: "p1",
        sessionId: "sess-1",
        surface: "manual",
        sceneId: "s1",
        eventId: "e1",
        origin: "human",
        authorityRoute: "human-direct",
        caller: "human-ui",
      }),
    });
    expect(h.bumpRevision).toHaveBeenCalled();
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.push.mock.calls[0][0]).toMatchObject({
      kind: "chronicle",
      operationId: "j1",
      entityId: "e1",
      documentKey: { kind: "chronicle-event", id: "e1" },
      retainOnVersionConflict: true,
    });
  });

  it("種類変更は人専用の manual-wrapper でシーン・出来事・種類を送る", async () => {
    await uiSetSceneEventKind("s1", "e1", "touch");
    expect(h.blockIfPolicyOff).not.toHaveBeenCalled();
    expect(h.invoke).toHaveBeenCalledWith("agent_scene_event_set_kind", {
      payload: expect.objectContaining({
        requestId: expect.any(String),
        projectId: "p1",
        sessionId: "sess-1",
        sceneId: "s1",
        eventId: "e1",
        kind: "touch",
        origin: "human",
        authorityRoute: "human-direct",
        surface: "manual",
        caller: "manual-wrapper",
      }),
    });
    expect(h.bumpRevision).toHaveBeenCalledTimes(1);
  });

  it("unlink も surface='manual' で scene_event_unlink を invoke する", async () => {
    await uiUnlinkSceneEvent("s1", "e1");
    expect(h.blockIfPolicyOff).not.toHaveBeenCalled();
    expect(h.invoke).toHaveBeenCalledWith("scene_event_unlink", {
      payload: expect.objectContaining({
        requestId: expect.any(String),
        projectId: "p1",
        sessionId: "sess-1",
        surface: "manual",
        sceneId: "s1",
        eventId: "e1",
        origin: "human",
        authorityRoute: "human-direct",
        caller: "human-ui",
      }),
    });
  });

  it("replay 中は undo history を積まない", async () => {
    h.isReplaying = true;
    await uiLinkSceneEvent("s1", "e1");
    expect(h.push).not.toHaveBeenCalled();
  });

  it("undo/redo クロージャは journal を適用し revision を bump する", async () => {
    await uiLinkSceneEvent("s1", "e1");
    const cmd = h.push.mock.calls[0][0];
    await cmd.undo();
    expect(h.applyUndoJournal).toHaveBeenCalledWith("j1", "undo");
    await cmd.redo();
    expect(h.applyUndoJournal).toHaveBeenCalledWith("j1", "redo");
  });

  it("対照: AI 経路 agentLinkSceneEvent は knowledgeWrite gate を通り、off なら invoke しない", async () => {
    h.blockIfPolicyOff.mockReturnValueOnce(true);
    await expect(agentLinkSceneEvent("s1", "e1")).rejects.toThrow();
    expect(h.blockIfPolicyOff).toHaveBeenCalledWith("knowledgeWrite");
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("association retry IDs are passed to link and relation commands", async () => {
    await agentLinkSceneEvent("s1", "e1", { requestId: "link-request-1" });
    await agentAddEventRelation("e1", "e2", {
      requestId: "relation-request-1",
    });
    expect(h.invoke).toHaveBeenNthCalledWith(1, "agent_scene_event_link", {
      payload: expect.objectContaining({ requestId: "link-request-1" }),
    });
    expect(h.invoke).toHaveBeenNthCalledWith(2, "agent_event_relation_add", {
      payload: expect.objectContaining({ requestId: "relation-request-1" }),
    });
  });

  it("scene link batchはraw payloadを1回のdomain writeに束ねる", async () => {
    await agentLinkSceneEventsBatch(["s1", "s2", "s1"], "e1", {
      requestId: "batch-request-1",
      projectId: "p1",
      surface: "manual",
      skipPolicyGate: true,
    });

    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(h.invoke).toHaveBeenCalledWith("agent_scene_event_link_batch", {
      payload: expect.objectContaining({
        requestId: "batch-request-1",
        projectId: "p1",
        sessionId: "sess-1",
        surface: "manual",
        eventId: "e1",
        sceneIds: ["s1", "s2", "s1"],
        origin: "human",
        authorityRoute: "human-direct",
        caller: "human-ui",
      }),
    });
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it("scene link batchは空集合をinvoke前に拒否する", async () => {
    await expect(agentLinkSceneEventsBatch([], "e1")).rejects.toThrow(
      "at least one scene",
    );
    expect(h.invoke).not.toHaveBeenCalled();
  });
});

// #2: 出来事 detail（リッチテキスト）の AI 帰属焼込。codex/snippet と同様、
// AI/agent 経路の detail には authorship マークを焼き込み、手動 UI 編集
// (surface="manual") の detail には足さない（既に人間帰属マークを持つため）。
describe("event detail の AI 帰属焼込 (#2)", () => {
  const DETAIL_DOC = JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text: "AI が書いた詳細" }],
      },
    ],
  });

  type PmNode = {
    type?: string;
    marks?: { type: string }[];
    content?: PmNode[];
  };

  function lastDetailDoc(): PmNode {
    const call = [...h.invoke.mock.calls]
      .reverse()
      .find(
        (c) =>
          c[0] === "event_create" ||
          c[0] === "event_update" ||
          c[0] === "agent_event_create" ||
          c[0] === "agent_event_update",
      );
    const payload = (call?.[1] as { payload: { detail: string } }).payload;
    return JSON.parse(payload.detail) as PmNode;
  }

  function hasAuthorshipMark(doc: PmNode): boolean {
    const text = doc.content?.[0]?.content?.[0];
    return (text?.marks ?? []).some((m) => m.type === "authorship");
  }

  beforeEach(() => {
    h.blockIfPolicyOff.mockClear();
    h.blockIfPolicyOff.mockReturnValue(false);
    h.invoke.mockClear();
    h.invoke.mockImplementation(async (command: string) =>
      command === "event_get_version" ? 0 : writeResult,
    );
    h.bumpRevision.mockClear();
    h.push.mockClear();
    h.notifySameRendererDocumentWrite.mockClear();
    h.scheduleEventIndex.mockClear();
    h.captureSticky.mockClear();
    h.restoreSticky.mockClear();
    h.createOwnerStickyMemory.mockClear();
    h.applyUndoJournal.mockClear();
    h.isReplaying = false;
    h.currentProjectId = "p1";
  });

  it("agentCreateEvent は作成の返事の版を onCreatedVersion に知らせる", async () => {
    h.invoke.mockResolvedValueOnce({ ...writeResult, version: 7 });
    const onCreatedVersion = vi.fn();
    const created = await agentCreateEvent(
      { requestId: "event-create-version", title: "作成" },
      undefined,
      onCreatedVersion,
    );
    expect(onCreatedVersion).toHaveBeenCalledExactlyOnceWith(7);
    expect(created).toEqual({ id: "e1", title: "作成" });
  });

  it("AI 経路 agentCreateEvent は detail に authorship マークを焼き込む", async () => {
    await agentCreateEvent({
      requestId: "event-detail-create",
      title: "t",
      detail: DETAIL_DOC,
    });
    expect(hasAuthorshipMark(lastDetailDoc())).toBe(true);
  });

  it("import 経路は取り込んだ detail を AI 帰属へ書き換えない", async () => {
    await agentCreateEvent(
      {
        requestId: "event-detail-import",
        title: "t",
        detail: DETAIL_DOC,
      },
      {
        projectId: "p1",
        surface: "import",
        skipPolicyGate: true,
      },
    );
    expect(hasAuthorshipMark(lastDetailDoc())).toBe(false);
    expect(h.invoke).toHaveBeenCalledWith("agent_event_create", {
      payload: expect.objectContaining({ surface: "import" }),
    });
  });

  it("agentCreateEvent は requestId 欠落を invoke 前に拒否する", async () => {
    await expect(
      agentCreateEvent({ title: "missing request" } as never),
    ).rejects.toThrow("requestId is required");
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("caller-reusable eventId is passed through the create payload", async () => {
    await agentCreateEvent({
      requestId: "agent-tool:event-request",
      eventId: "event-request-1",
      title: "t",
    });
    expect(h.invoke).toHaveBeenCalledWith("agent_event_create", {
      payload: expect.objectContaining({
        requestId: "agent-tool:event-request",
        eventId: "event-request-1",
        projectId: "p1",
        sessionId: "sess-1",
      }),
    });
  });

  it.each([
    [{}, "unknown"],
    [{ startTime: null, startGranularity: "none" }, "unknown"],
    [{ startTime: 0 }, "exact"],
    [{ precision: "approx" }, "approx"],
  ] as const)(
    "agentCreateEvent は日付に合わせて確度を補う: %j",
    async (fields, precision) => {
      await agentCreateEvent({
        requestId: "event-precision",
        title: "t",
        ...fields,
      });
      expect(h.invoke).toHaveBeenCalledWith("agent_event_create", {
        payload: expect.objectContaining({ precision }),
      });
    },
  );

  it("granularity 省略を native 推論へ渡し、日付を none で上書きしない", async () => {
    await agentCreateEvent({
      requestId: "event-dated-create",
      title: "dated",
      startTime: 10,
      startMinute: 720,
      endTime: 11,
      endGranularity: "day",
    });

    const createCall = h.invoke.mock.calls.find(
      ([command]) => command === "agent_event_create",
    );
    const payload = (
      createCall?.[1] as { payload: Record<string, unknown> } | undefined
    )?.payload;
    expect(payload).not.toHaveProperty("startGranularity");
    expect(payload).toMatchObject({
      startTime: 10,
      startMinute: 720,
      endTime: 11,
      endGranularity: "day",
      secret: false,
    });
  });

  it("作成後の版の読みが失敗しても応答の ID を投影する", async () => {
    h.invoke
      .mockResolvedValueOnce(writeResult)
      .mockRejectedValueOnce(new Error("read"));
    await expect(
      agentCreateEvent({ requestId: "create", title: "T" }),
    ).resolves.toStrictEqual({ id: "e1", title: "T" });
    expect(h.invoke).toHaveBeenLastCalledWith("event_get_version", {
      projectId: "p1",
      eventId: "e1",
    });
    expect(h.notifySameRendererDocumentWrite).toHaveBeenCalledOnce();
    expect(h.bumpRevision).toHaveBeenCalledOnce();
    expect(h.scheduleEventIndex).toHaveBeenCalledExactlyOnceWith("e1");
    expect(h.push).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ entityId: "e1", operationId: "j1" }),
    );
  });

  it("作成の確定後に版の読み直しが失敗しても、作成は成功として返り、取り消しの記録に積まれる", async () => {
    h.invoke
      .mockResolvedValueOnce(writeResult)
      .mockRejectedValueOnce(new Error("read"));
    await expect(uiCreateEvent({ title: "T" })).resolves.toStrictEqual({
      id: "e1",
      title: "T",
    });
    expect(h.invoke.mock.calls.map(([command]) => command)).toEqual([
      "event_create",
      "event_get_version",
    ]);
    expect(h.notifySameRendererDocumentWrite).toHaveBeenCalledOnce();
    expect(h.bumpRevision).toHaveBeenCalledOnce();
    expect(h.scheduleEventIndex).toHaveBeenCalledExactlyOnceWith("e1");
    expect(h.push).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ entityId: "e1", operationId: "j1" }),
    );
  });

  function expectNoProjection() {
    expect(h.notifySameRendererDocumentWrite).not.toHaveBeenCalled();
    expect(h.bumpRevision).not.toHaveBeenCalled();
    expect(h.scheduleEventIndex).not.toHaveBeenCalled();
    expect(h.push).not.toHaveBeenCalled();
  }

  it("作成の書込みが失敗したら、作成は失敗として返り、取り消しの記録は積まれない", async () => {
    const error = new Error("write");
    h.invoke.mockRejectedValueOnce(error);
    await expect(uiCreateEvent({ title: "T" })).rejects.toBe(error);
    expect(h.invoke).toHaveBeenCalledExactlyOnceWith(
      "event_create",
      expect.anything(),
    );
    expectNoProjection();
  });

  it("作成の確定時に作品が変わったら、投影せず失敗として返る", async () => {
    h.invoke.mockImplementationOnce(async () => {
      h.currentProjectId = "p2";
      return writeResult;
    });
    await expect(uiCreateEvent({ title: "T" })).rejects.toThrow(
      "event write authority changed",
    );
    expect(h.invoke).toHaveBeenCalledExactlyOnceWith(
      "event_create",
      expect.anything(),
    );
    expectNoProjection();
  });

  it("版の読みの最中に作品が変わったら、投影せず失敗として返る", async () => {
    h.invoke
      .mockResolvedValueOnce(writeResult)
      .mockImplementationOnce(async () => {
        h.currentProjectId = "p2";
        throw new Error("read");
      });
    await expect(uiCreateEvent({ title: "T" })).rejects.toThrow(
      "event write authority changed",
    );
    expect(h.invoke).toHaveBeenLastCalledWith("event_get_version", {
      projectId: "p1",
      eventId: "e1",
    });
    expectNoProjection();
  });

  it("作成の確定後に行が見つからなければ、失敗として返り、投影は行わない", async () => {
    h.invoke.mockResolvedValueOnce(writeResult).mockResolvedValueOnce(null);
    await expect(uiCreateEvent({ title: "T" })).rejects.toThrow(
      "Created event 'e1' not found after replay",
    );
    expectNoProjection();
  });

  it("手動更新の確定時に作品が変われば投影せずに拒む", async () => {
    h.invoke.mockImplementationOnce(async () => {
      h.currentProjectId = "p2";
      return writeResult;
    });
    await expect(
      uiUpdateEvent({ eventId: "e1", baseVersion: 1, title: "T" }),
    ).rejects.toThrow("event write authority changed");
    expect(h.invoke).toHaveBeenCalledWith("event_update", expect.anything());
    expect(h.notifySameRendererDocumentWrite).not.toHaveBeenCalled();
    expect(h.bumpRevision).not.toHaveBeenCalled();
    expect(h.scheduleEventIndex).not.toHaveBeenCalled();
    expect(h.push).not.toHaveBeenCalled();
  });

  it("AI の更新で、確定の後に作品が変われば、投影せず確定の応答を返す", async () => {
    let resolveUpdate: ((value: unknown) => void) | undefined;
    h.invoke.mockImplementation((command: string) => {
      if (command === "agent_event_update") {
        return new Promise((resolve) => {
          resolveUpdate = resolve;
        });
      }
      return Promise.resolve({ rows: [{ version: 1 }] });
    });

    const update = agentUpdateEvent({
      eventId: "e1",
      baseVersion: 7,
      title: "new",
    });
    await vi.waitFor(() =>
      expect(h.invoke).toHaveBeenCalledWith(
        "agent_event_update",
        expect.anything(),
      ),
    );
    h.currentProjectId = "p2";
    resolveUpdate?.(writeResult);

    await expect(update).resolves.toStrictEqual(writeResult);
    expect(h.notifySameRendererDocumentWrite).not.toHaveBeenCalled();
    expect(h.bumpRevision).not.toHaveBeenCalled();
    expect(h.scheduleEventIndex).not.toHaveBeenCalled();
    expect(h.push).not.toHaveBeenCalled();
  });

  it("削除済み create replay は renderer side effect を公開しない", async () => {
    h.invoke.mockImplementation(async (command: string) =>
      command === "event_get_version" ? null : writeResult,
    );

    await expect(
      agentCreateEvent({
        requestId: "agent-tool:deleted-event-request",
        title: "deleted",
      }),
    ).resolves.toStrictEqual({ id: "e1", title: "deleted" });

    expect(h.notifySameRendererDocumentWrite).not.toHaveBeenCalled();
    expect(h.bumpRevision).not.toHaveBeenCalled();
    expect(h.scheduleEventIndex).not.toHaveBeenCalled();
    expect(h.push).not.toHaveBeenCalled();
  });

  it("invoke 中に Project が変わった create completion を公開しない", async () => {
    let resolveCreate: ((value: typeof writeResult) => void) | undefined;
    h.invoke.mockImplementation((command: string) => {
      if (command === "agent_event_create") {
        return new Promise((resolve) => {
          resolveCreate = resolve;
        });
      }
      return Promise.resolve({ rows: [{ version: 1 }] });
    });

    const creation = agentCreateEvent({
      requestId: "agent-tool:stale-event-request",
      title: "old project",
    });
    await vi.waitFor(() =>
      expect(h.invoke).toHaveBeenCalledWith(
        "agent_event_create",
        expect.anything(),
      ),
    );
    h.currentProjectId = "p2";
    resolveCreate?.(writeResult);

    await expect(creation).resolves.toStrictEqual({
      id: "e1",
      title: "old project",
    });
    expect(h.notifySameRendererDocumentWrite).not.toHaveBeenCalled();
    expect(h.bumpRevision).not.toHaveBeenCalled();
    expect(h.scheduleEventIndex).not.toHaveBeenCalled();
    expect(h.push).not.toHaveBeenCalled();
  });

  it("version 読み込み中に Project が変わった update を別 Project へ送らない", async () => {
    let resolveVersion: ((value: number) => void) | undefined;
    h.invoke.mockImplementation((command: string) => {
      if (command === "event_get_version") {
        return new Promise((resolve) => {
          resolveVersion = resolve;
        });
      }
      return Promise.resolve(writeResult);
    });

    const update = agentUpdateEvent({ eventId: "shared-id", title: "old" });
    await vi.waitFor(() =>
      expect(h.invoke).toHaveBeenCalledWith("event_get_version", {
        eventId: "shared-id",
        projectId: "p1",
      }),
    );
    h.currentProjectId = "p2";
    resolveVersion?.(7);

    await expect(update).rejects.toThrow("event write authority changed");
    expect(
      h.invoke.mock.calls.some(([command]) => command === "agent_event_update"),
    ).toBe(false);
    expect(h.notifySameRendererDocumentWrite).not.toHaveBeenCalled();
    expect(h.bumpRevision).not.toHaveBeenCalled();
    expect(h.push).not.toHaveBeenCalled();
  });

  it("AI 経路 agentUpdateEvent も detail 更新に authorship マークを焼き込む", async () => {
    await agentUpdateEvent({ eventId: "e1", detail: DETAIL_DOC });
    expect(hasAuthorshipMark(lastDetailDoc())).toBe(true);
  });

  it("読み込み時点の baseVersion を update payload に通す", async () => {
    await agentUpdateEvent({
      eventId: "e1",
      baseVersion: 7,
      title: "new",
    });
    expect(h.invoke).toHaveBeenCalledWith("agent_event_update", {
      payload: expect.objectContaining({
        requestId: expect.any(String),
        eventId: "e1",
        baseVersion: 7,
        title: "new",
      }),
    });
    expect(h.notifySameRendererDocumentWrite).toHaveBeenCalledWith(
      { kind: "chronicle-event", id: "e1" },
      {
        domain: "event",
        opType: "event.update",
        entityId: "e1",
      },
    );
  });

  it("update/delete/participants は指定した論理 requestId を再送できる", async () => {
    await agentUpdateEvent(
      { eventId: "e1", baseVersion: 0, title: "retryable" },
      { requestId: "event-update-retry-1" },
    );
    await agentDeleteEvent("e1", {
      baseVersion: 1,
      requestId: "event-delete-retry-1",
    });
    await uiSetEventParticipants("e1", ["c1"], {
      baseVersion: 2,
      requestId: "event-participants-retry-1",
    });

    expect(h.invoke).toHaveBeenNthCalledWith(1, "agent_event_update", {
      payload: expect.objectContaining({ requestId: "event-update-retry-1" }),
    });
    expect(h.invoke).toHaveBeenNthCalledWith(2, "agent_event_delete", {
      payload: expect.objectContaining({ requestId: "event-delete-retry-1" }),
    });
    expect(h.invoke).toHaveBeenNthCalledWith(3, "event_participants_set", {
      payload: expect.objectContaining({
        requestId: "event-participants-retry-1",
      }),
    });
  });

  it("手動で日時を消すと event_update に null のまま渡す", async () => {
    const dates = {
      startTime: null,
      startMinute: null,
      endTime: null,
      endMinute: null,
      startGranularity: "none",
      endGranularity: "none",
    } as const;
    await uiUpdateEvent({ eventId: "e1", baseVersion: 0, ...dates });
    expect(h.invoke).toHaveBeenCalledWith("event_update", {
      payload: expect.objectContaining(dates),
    });
  });

  it("ChroniclePanel の手動 UI 更新も open Editor session へ通知する", async () => {
    await uiUpdateEvent({ eventId: "e1", baseVersion: 0, title: "manual" });
    expect(h.notifySameRendererDocumentWrite).toHaveBeenCalledTimes(1);
  });

  it("起点 Editor 自身の保存だけ document notification を抑止できる", async () => {
    await uiUpdateEvent(
      { eventId: "e1", baseVersion: 0, title: "editor" },
      { suppressDocumentNotification: true },
    );
    expect(h.notifySameRendererDocumentWrite).not.toHaveBeenCalled();
  });

  it("delete は読み込み時点の aggregate version をCAS payloadへ渡す", async () => {
    await agentDeleteEvent("e1", { baseVersion: 7 });
    expect(h.invoke).toHaveBeenCalledWith("agent_event_delete", {
      payload: expect.objectContaining({
        eventId: "e1",
        baseVersion: 7,
      }),
    });
    expect(h.notifySameRendererDocumentWrite).toHaveBeenCalledWith(
      { kind: "chronicle-event", id: "e1" },
      {
        domain: "event",
        opType: "event.delete",
        entityId: "e1",
      },
    );
  });

  it("delete の undo/redo/undo は付箋を capture・restore し、復元時だけ索引を予約する", async () => {
    await agentDeleteEvent("e1", { baseVersion: 7 });
    const command = h.push.mock.calls[0][0];
    const stickyKey = { kind: "chronicle-event", id: "e1" };

    expect(h.captureSticky).toHaveBeenCalledTimes(1);
    expect(h.captureSticky).toHaveBeenCalledWith("e1", [stickyKey]);
    expect(h.captureSticky.mock.invocationCallOrder[0]).toBeLessThan(
      h.invoke.mock.invocationCallOrder[0],
    );

    await command.undo();
    expect(h.restoreSticky).toHaveBeenCalledTimes(1);
    expect(h.restoreSticky).toHaveBeenLastCalledWith("e1");
    expect(h.restoreSticky.mock.invocationCallOrder[0]).toBeGreaterThan(
      h.applyUndoJournal.mock.invocationCallOrder[0],
    );
    expect(h.scheduleEventIndex).toHaveBeenCalledTimes(1);
    expect(h.scheduleEventIndex).toHaveBeenLastCalledWith("e1");

    await command.redo();
    expect(h.captureSticky).toHaveBeenCalledTimes(2);
    expect(h.captureSticky.mock.invocationCallOrder[1]).toBeLessThan(
      h.applyUndoJournal.mock.invocationCallOrder[1],
    );
    expect(h.restoreSticky).toHaveBeenCalledTimes(1);
    expect(h.scheduleEventIndex).toHaveBeenCalledTimes(1);

    await command.undo();
    expect(h.restoreSticky).toHaveBeenCalledTimes(2);
    expect(h.scheduleEventIndex).toHaveBeenCalledTimes(2);
  });

  it("create の undo は削除前に付箋を capture し、redo 復元後に付箋と索引を戻す", async () => {
    await agentCreateEvent({ requestId: "event-create-sticky", title: "t" });
    const command = h.push.mock.calls[0][0];
    const stickyKey = { kind: "chronicle-event", id: "e1" };

    expect(h.captureSticky).not.toHaveBeenCalled();
    expect(h.scheduleEventIndex).toHaveBeenCalledTimes(1);

    await command.undo();
    expect(h.captureSticky).toHaveBeenCalledWith("e1", [stickyKey]);
    expect(h.captureSticky.mock.invocationCallOrder[0]).toBeLessThan(
      h.applyUndoJournal.mock.invocationCallOrder[0],
    );
    expect(h.restoreSticky).not.toHaveBeenCalled();
    expect(h.scheduleEventIndex).toHaveBeenCalledTimes(1);

    await command.redo();
    expect(h.restoreSticky).toHaveBeenCalledWith("e1");
    expect(h.restoreSticky.mock.invocationCallOrder[0]).toBeGreaterThan(
      h.applyUndoJournal.mock.invocationCallOrder[1],
    );
    expect(h.scheduleEventIndex).toHaveBeenCalledTimes(2);
    expect(h.scheduleEventIndex).toHaveBeenLastCalledWith("e1");
  });

  it("手動 delete も選択行の version を伝播する", async () => {
    await uiDeleteEvent("e1", { baseVersion: 4 });
    expect(h.invoke).toHaveBeenCalledWith("event_delete", {
      payload: expect.objectContaining({
        eventId: "e1",
        baseVersion: 4,
        surface: "manual",
      }),
    });
  });

  it("起点 UI は delete と participants の document notification を抑止できる", async () => {
    await uiDeleteEvent("e1", {
      baseVersion: 4,
      suppressDocumentNotification: true,
    });
    await uiSetEventParticipants("e1", ["c1"], {
      baseVersion: 4,
      suppressDocumentNotification: true,
    });

    expect(h.notifySameRendererDocumentWrite).not.toHaveBeenCalled();
    expect(h.invoke).toHaveBeenNthCalledWith(1, "event_delete", {
      payload: expect.objectContaining({
        eventId: "e1",
        baseVersion: 4,
      }),
    });
    expect(h.invoke).toHaveBeenNthCalledWith(2, "event_participants_set", {
      payload: expect.objectContaining({
        eventId: "e1",
        codexEntryIds: ["c1"],
        baseVersion: 4,
      }),
    });
  });

  it("Event row undo/redo も同一rendererのDocument Sessionへ通知する", async () => {
    await agentUpdateEvent({ eventId: "e1", baseVersion: 0, title: "tracked" });
    const command = h.push.mock.calls[0][0];
    h.notifySameRendererDocumentWrite.mockClear();

    await command.undo();
    expect(h.notifySameRendererDocumentWrite).toHaveBeenLastCalledWith(
      { kind: "chronicle-event", id: "e1" },
      {
        domain: "event",
        opType: "event.update",
        entityId: "e1",
      },
    );

    await command.redo();
    expect(h.notifySameRendererDocumentWrite).toHaveBeenCalledTimes(2);
    expect(h.createOwnerStickyMemory).not.toHaveBeenCalled();
    expect(h.captureSticky).not.toHaveBeenCalled();
    expect(h.restoreSticky).not.toHaveBeenCalled();
  });

  it("手動 UI 経路 uiCreateEvent は detail に AI マークを足さない (surface=manual)", async () => {
    await uiCreateEvent({ title: "t", detail: DETAIL_DOC });
    expect(hasAuthorshipMark(lastDetailDoc())).toBe(false);
  });
});
