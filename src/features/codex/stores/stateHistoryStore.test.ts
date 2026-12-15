import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@/lib/tauri";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useCodexStateHistoryStore } from "./stateHistoryStore";

// 作品は試験の中で切り替える。切替は購読の通知を伴う（本物の publishCurrentProjectId と同じ）。
const project = vi.hoisted(() => ({
  id: "project-1",
  listeners: new Set<() => void>(),
}));

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: vi.fn(),
}));
vi.mock("@/application/project/currentProjectAuthority", () => ({
  getCurrentProjectId: () => project.id,
  subscribeCurrentProjectChange: (listener: () => void) => {
    project.listeners.add(listener);
    return () => project.listeners.delete(listener);
  },
}));

const WORKSPACE_A = { path: "/works/a", openRevision: 1 };

const invokeMock = vi.mocked(invoke);

const change = (changeId: string, deleted = false) => ({
  kind: "change",
  changeId,
  version: 1,
  deleted,
  facetKey: "role.current",
  sceneId: "scene-1",
  startUtf16: 0,
  placement: { kind: "outsideReadingOrder" },
  before: { kind: "unknown" },
  after: { kind: "text", text: "値" },
});

const page = (items: unknown[], nextCursor: string | null = null) => ({
  items,
  nextCursor,
});

const fail = (reason: string) => Promise.reject(new Error(reason));

/** 静止で取り消された読み（IPC_READ_CANCELLED の綴りを持つ）。 */
const cancelledRead = () =>
  Promise.reject(
    Object.assign(new Error("IPC_READ_CANCELLED: teardown"), {
      code: "IPC_READ_CANCELLED",
    }),
  );

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const state = () => useCodexStateHistoryStore.getState();

function itemIds(): string[] {
  return state().items.map((item) => item.changeId);
}

/** 作品を切り替える。購読の通知は、作品が変わった時だけ届く（本物と同じ）。 */
function switchProject(id: string): void {
  if (project.id === id) return;
  project.id = id;
  for (const listener of [...project.listeners]) listener();
}

beforeEach(() => {
  project.id = "project-1";
  invokeMock.mockReset();
  state().discard();
  setCurrentWorkspaceIdentity(WORKSPACE_A);
});

afterEach(() => {
  state().discard();
});

describe("open（先頭の頁）", () => {
  it("reads the first page with deleted changes hidden and the page size 50", async () => {
    invokeMock.mockResolvedValueOnce(page([change("c1")], "next-1"));

    await state().open("entry-1");

    expect(invokeMock).toHaveBeenCalledWith("codex_state_history_list", {
      projectId: "project-1",
      entryId: "entry-1",
      includeDeleted: false,
      limit: 50,
      cursor: null,
    });
    expect(state()).toMatchObject({
      entryId: "entry-1",
      includeDeleted: false,
      status: "ready",
      nextCursor: "next-1",
      failure: null,
    });
    expect(itemIds()).toEqual(["c1"]);
  });

  it("treats an empty page as a success, not as EntryNotFound", async () => {
    invokeMock.mockResolvedValueOnce(page([]));

    await state().open("entry-1");

    expect(state()).toMatchObject({ status: "ready", failure: null });
    expect(state().items).toEqual([]);
  });

  it("shows EntryNotFound as a failure with no items", async () => {
    invokeMock.mockImplementationOnce(() => fail("EntryNotFound"));

    await state().open("missing");

    expect(state()).toMatchObject({
      status: "failed",
      failure: "EntryNotFound",
      items: [],
      nextCursor: null,
    });
  });

  it("shows Unavailable for a failed first page", async () => {
    invokeMock.mockImplementationOnce(() => fail("Unavailable"));

    await state().open("entry-1");

    expect(state()).toMatchObject({ status: "failed", failure: "Unavailable" });
  });

  it("turns a first page with a wrong shape into Unavailable", async () => {
    invokeMock.mockResolvedValueOnce({ items: "bad", nextCursor: null });

    await state().open("entry-1");

    expect(state()).toMatchObject({ status: "failed", failure: "Unavailable" });
  });

  it("resets the deletion setting to hidden when another entry is opened", async () => {
    invokeMock.mockResolvedValue(page([]));
    await state().open("entry-1");
    await state().setIncludeDeleted(true);

    await state().open("entry-2");

    expect(invokeMock).toHaveBeenLastCalledWith(
      "codex_state_history_list",
      expect.objectContaining({ entryId: "entry-2", includeDeleted: false }),
    );
  });
});

describe("loadMore（続き）", () => {
  it("appends the next page, using the cursor it was given", async () => {
    invokeMock
      .mockResolvedValueOnce(page([change("c1")], "n1"))
      .mockResolvedValueOnce(page([change("c2")], null));
    await state().open("entry-1");

    await state().loadMore();

    expect(invokeMock).toHaveBeenLastCalledWith(
      "codex_state_history_list",
      expect.objectContaining({ cursor: "n1" }),
    );
    expect(itemIds()).toEqual(["c1", "c2"]);
    expect(state().nextCursor).toBeNull();
  });

  it("does nothing when there is no continuation", async () => {
    invokeMock.mockResolvedValueOnce(page([change("c1")], null));
    await state().open("entry-1");

    await state().loadMore();

    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it("re-reads the first page once when the cursor is stale, and replaces the list", async () => {
    invokeMock
      .mockResolvedValueOnce(page([change("c1")], "n1"))
      .mockImplementationOnce(() => fail("StaleCursor"))
      .mockResolvedValueOnce(page([change("c9")], "n9"));
    await state().open("entry-1");

    await state().loadMore();

    expect(invokeMock).toHaveBeenCalledTimes(3);
    expect(invokeMock).toHaveBeenLastCalledWith(
      "codex_state_history_list",
      expect.objectContaining({ cursor: null }),
    );
    expect(state()).toMatchObject({
      status: "ready",
      failure: null,
      nextCursor: "n9",
    });
    expect(itemIds()).toEqual(["c9"]);
  });

  it("stops after one re-read when the re-read is stale too (no loop)", async () => {
    invokeMock
      .mockResolvedValueOnce(page([change("c1")], "n1"))
      .mockImplementationOnce(() => fail("StaleCursor"))
      .mockImplementationOnce(() => fail("StaleCursor"));
    await state().open("entry-1");

    await state().loadMore();

    expect(invokeMock).toHaveBeenCalledTimes(3);
    expect(state()).toMatchObject({ status: "failed", failure: "Unavailable" });
    expect(state().items).toEqual([]);
  });

  it("keeps the pages it has read when the cursor is invalid, and stops paging", async () => {
    invokeMock
      .mockResolvedValueOnce(page([change("c1")], "n1"))
      .mockImplementationOnce(() => fail("InvalidCursor"));
    await state().open("entry-1");

    await state().loadMore();

    expect(state()).toMatchObject({
      status: "ready",
      failure: "InvalidCursor",
      nextCursor: null,
    });
    expect(itemIds()).toEqual(["c1"]);
  });

  it("keeps the pages and the cursor when a continuation is unavailable, so it can retry", async () => {
    invokeMock
      .mockResolvedValueOnce(page([change("c1")], "n1"))
      .mockImplementationOnce(() => fail("Unavailable"))
      .mockResolvedValueOnce(page([change("c2")], null));
    await state().open("entry-1");

    await state().loadMore();
    expect(state()).toMatchObject({ failure: "Unavailable", nextCursor: "n1" });
    expect(itemIds()).toEqual(["c1"]);

    await state().loadMore();
    expect(itemIds()).toEqual(["c1", "c2"]);
    expect(state().failure).toBeNull();
  });

  it("clears the list when the entry is gone during a continuation", async () => {
    invokeMock
      .mockResolvedValueOnce(page([change("c1")], "n1"))
      .mockImplementationOnce(() => fail("EntryNotFound"));
    await state().open("entry-1");

    await state().loadMore();

    expect(state()).toMatchObject({
      status: "failed",
      failure: "EntryNotFound",
      items: [],
      nextCursor: null,
    });
  });
});

describe("削除の印の切替", () => {
  it("reloads the first page with the new setting, and does nothing when unchanged", async () => {
    invokeMock
      .mockResolvedValueOnce(page([change("c1")]))
      .mockResolvedValueOnce(page([change("c1"), change("d1", true)]));
    await state().open("entry-1");

    await state().setIncludeDeleted(true);
    expect(invokeMock).toHaveBeenLastCalledWith(
      "codex_state_history_list",
      expect.objectContaining({ includeDeleted: true, cursor: null }),
    );
    expect(state().includeDeleted).toBe(true);

    await state().setIncludeDeleted(true);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });
});

describe("reload（再読込み）", () => {
  it("reads the first page again with the same deletion setting", async () => {
    invokeMock
      .mockResolvedValueOnce(page([change("c1")]))
      .mockResolvedValueOnce(page([change("c1"), change("d1", true)]))
      .mockResolvedValueOnce(
        page([change("c1"), change("d1", true), change("c2")]),
      );
    await state().open("entry-1");
    await state().setIncludeDeleted(true);

    await state().reload();

    expect(invokeMock).toHaveBeenLastCalledWith("codex_state_history_list", {
      projectId: "project-1",
      entryId: "entry-1",
      includeDeleted: true,
      limit: 50,
      cursor: null,
    });
    expect(state()).toMatchObject({
      entryId: "entry-1",
      includeDeleted: true,
      status: "ready",
    });
    expect(itemIds()).toEqual(["c1", "d1", "c2"]);
  });

  it("recovers from a failed first page by reading it again", async () => {
    invokeMock
      .mockImplementationOnce(() => fail("Unavailable"))
      .mockResolvedValueOnce(page([change("c1")]));
    await state().open("entry-1");
    expect(state().failure).toBe("Unavailable");

    await state().reload();

    expect(state()).toMatchObject({ status: "ready", failure: null });
    expect(itemIds()).toEqual(["c1"]);
  });

  it("does nothing when no entry is open", async () => {
    await state().reload();

    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe("静止による取り消し", () => {
  it("returns a cancelled first page to idle, keeping the entry, and not to failed", async () => {
    invokeMock.mockImplementationOnce(() => cancelledRead());

    await state().open("entry-1");

    expect(state()).toMatchObject({
      entryId: "entry-1",
      status: "idle",
      items: [],
      failure: null,
    });
  });

  it("keeps the pages read so far when a continuation is cancelled, and stops loading", async () => {
    invokeMock
      .mockResolvedValueOnce(page([change("c1")], "n1"))
      .mockImplementationOnce(() => cancelledRead());
    await state().open("entry-1");

    await state().loadMore();

    expect(itemIds()).toEqual(["c1"]);
    expect(state()).toMatchObject({
      status: "ready",
      nextCursor: "n1",
      loadingMore: false,
      failure: null,
    });
  });

  it("returns a cancelled re-read to idle, not to failed", async () => {
    invokeMock
      .mockResolvedValueOnce(page([change("c1")], "n1"))
      .mockImplementationOnce(() => fail("StaleCursor"))
      .mockImplementationOnce(() => cancelledRead());
    await state().open("entry-1");

    await state().loadMore();

    expect(state()).toMatchObject({
      entryId: "entry-1",
      status: "idle",
      items: [],
      failure: null,
    });
  });

  it("leaves no old failure behind when the read was cancelled before the project switch", async () => {
    invokeMock.mockImplementationOnce(() => cancelledRead());
    await state().open("entry-1");
    expect(state()).toMatchObject({ status: "idle", failure: null });

    switchProject("project-2");

    expect(state()).toMatchObject({
      entryId: null,
      status: "idle",
      items: [],
      failure: null,
    });
  });
});

describe("作品の切替", () => {
  it("drops the list, the cursor and the entry when the project changes", async () => {
    invokeMock.mockResolvedValueOnce(page([change("c1")], "n1"));
    await state().open("entry-1");

    switchProject("project-2");

    expect(state()).toMatchObject({
      entryId: null,
      status: "idle",
      items: [],
      nextCursor: null,
      failure: null,
    });
  });

  it("ignores a first page that arrives after the project changed", async () => {
    const pending = deferred<unknown>();
    invokeMock.mockReturnValueOnce(pending.promise);
    const opening = state().open("entry-1");

    switchProject("project-2");
    pending.resolve(page([change("old-project")]));
    await opening;

    expect(state()).toMatchObject({ entryId: null, status: "idle", items: [] });
  });

  it("ignores a continuation that arrives after the project changed", async () => {
    const more = deferred<unknown>();
    invokeMock
      .mockResolvedValueOnce(page([change("c1")], "n1"))
      .mockReturnValueOnce(more.promise);
    await state().open("entry-1");
    const continuing = state().loadMore();

    switchProject("project-2");
    more.resolve(page([change("c2")], null));
    await continuing;

    expect(state()).toMatchObject({
      entryId: null,
      status: "idle",
      items: [],
      nextCursor: null,
      loadingMore: false,
    });
  });

  it("ignores a re-read that arrives after the project changed", async () => {
    const reread = deferred<unknown>();
    invokeMock
      .mockResolvedValueOnce(page([change("c1")], "n1"))
      .mockImplementationOnce(() => fail("StaleCursor"))
      .mockReturnValueOnce(reread.promise);
    await state().open("entry-1");
    const continuing = state().loadMore();
    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledTimes(3);
    });

    switchProject("project-2");
    reread.resolve(page([change("c9")], "n9"));
    await continuing;

    expect(state()).toMatchObject({
      entryId: null,
      status: "idle",
      items: [],
      nextCursor: null,
    });
  });

  it("does not apply a response when the project id differs, even without a notice", async () => {
    const pending = deferred<unknown>();
    invokeMock.mockReturnValueOnce(pending.promise);
    const opening = state().open("entry-1");

    // 通知は届いていない。projectId の比較だけが古い応答を止める。
    project.id = "project-2";
    pending.resolve(page([change("c1")]));
    await opening;

    expect(itemIds()).toEqual([]);
    expect(state().status).not.toBe("ready");
  });
});

describe("遅れた応答（順序の入れ替え）", () => {
  it("a late continuation does not change the list after the deletion setting changed", async () => {
    const more = deferred<unknown>();
    invokeMock
      .mockResolvedValueOnce(page([change("c1")], "n1"))
      .mockReturnValueOnce(more.promise)
      .mockResolvedValueOnce(page([change("c1"), change("d1", true)], null));
    await state().open("entry-1");
    const continuing = state().loadMore();

    await state().setIncludeDeleted(true);
    more.resolve(page([change("c2")], "n2"));
    await continuing;

    expect(itemIds()).toEqual(["c1", "d1"]);
    expect(state()).toMatchObject({
      includeDeleted: true,
      status: "ready",
      nextCursor: null,
      loadingMore: false,
    });
  });

  it("a late continuation does not change the list after another entry was opened", async () => {
    const more = deferred<unknown>();
    invokeMock
      .mockResolvedValueOnce(page([change("c1")], "n1"))
      .mockReturnValueOnce(more.promise)
      .mockResolvedValueOnce(page([change("other")]));
    await state().open("entry-1");
    const continuing = state().loadMore();

    await state().open("entry-2");
    more.resolve(page([change("c2")], null));
    await continuing;

    expect(state()).toMatchObject({
      entryId: "entry-2",
      status: "ready",
      loadingMore: false,
    });
    expect(itemIds()).toEqual(["other"]);
  });

  it("a late continuation does not change the list after the workspace changed", async () => {
    const more = deferred<unknown>();
    invokeMock
      .mockResolvedValueOnce(page([change("c1")], "n1"))
      .mockReturnValueOnce(more.promise);
    await state().open("entry-1");
    const continuing = state().loadMore();

    setCurrentWorkspaceIdentity({ path: "/works/a", openRevision: 2 });
    more.resolve(page([change("c2")], null));
    await continuing;

    expect(state()).toMatchObject({
      entryId: null,
      status: "idle",
      items: [],
      loadingMore: false,
    });
  });

  it("a late re-read does not change the list after another entry was opened", async () => {
    const reread = deferred<unknown>();
    invokeMock
      .mockResolvedValueOnce(page([change("c1")], "n1"))
      .mockImplementationOnce(() => fail("StaleCursor"))
      .mockReturnValueOnce(reread.promise)
      .mockResolvedValueOnce(page([change("c9")], null));
    await state().open("entry-1");
    const continuing = state().loadMore();
    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledTimes(3);
    });

    await state().open("entry-2");
    reread.resolve(page([change("late")], "late-next"));
    await continuing;

    expect(state()).toMatchObject({
      entryId: "entry-2",
      status: "ready",
      nextCursor: null,
    });
    expect(itemIds()).toEqual(["c9"]);
  });

  it("a late re-read does not change the list after the deletion setting changed", async () => {
    const reread = deferred<unknown>();
    invokeMock
      .mockResolvedValueOnce(page([change("c1")], "n1"))
      .mockImplementationOnce(() => fail("StaleCursor"))
      .mockReturnValueOnce(reread.promise)
      .mockResolvedValueOnce(page([change("d1", true)], null));
    await state().open("entry-1");
    const continuing = state().loadMore();
    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledTimes(3);
    });

    await state().setIncludeDeleted(true);
    reread.resolve(page([change("late")], null));
    await continuing;

    expect(state()).toMatchObject({ includeDeleted: true, status: "ready" });
    expect(itemIds()).toEqual(["d1"]);
  });

  it("a late re-read does not change the list after the workspace changed", async () => {
    const reread = deferred<unknown>();
    invokeMock
      .mockResolvedValueOnce(page([change("c1")], "n1"))
      .mockImplementationOnce(() => fail("StaleCursor"))
      .mockReturnValueOnce(reread.promise);
    await state().open("entry-1");
    const continuing = state().loadMore();
    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledTimes(3);
    });

    setCurrentWorkspaceIdentity({ path: "/works/a", openRevision: 2 });
    reread.resolve(page([change("late")], null));
    await continuing;

    expect(state()).toMatchObject({
      entryId: null,
      status: "idle",
      items: [],
      loadingMore: false,
    });
  });

  it("does not start a second continuation while one is in flight", async () => {
    const more = deferred<unknown>();
    invokeMock
      .mockResolvedValueOnce(page([change("c1")], "n1"))
      .mockReturnValueOnce(more.promise);
    await state().open("entry-1");

    const first = state().loadMore();
    await state().loadMore();
    more.resolve(page([change("c2")], null));
    await first;

    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(itemIds()).toEqual(["c1", "c2"]);
  });
});

describe("作業場の切替と遅れた応答", () => {
  it("drops the list and the cursor when the workspace changes", async () => {
    invokeMock.mockResolvedValueOnce(page([change("c1")], "n1"));
    await state().open("entry-1");

    setCurrentWorkspaceIdentity({ path: "/works/a", openRevision: 2 });

    expect(state()).toMatchObject({
      entryId: null,
      status: "idle",
      items: [],
      nextCursor: null,
      failure: null,
    });
  });

  it("drops the list when another workspace path is opened", async () => {
    invokeMock.mockResolvedValueOnce(page([change("c1")], "n1"));
    await state().open("entry-1");

    setCurrentWorkspaceIdentity({ path: "/works/b", openRevision: 1 });

    expect(state()).toMatchObject({ entryId: null, status: "idle", items: [] });
  });

  it("drops the list when no workspace is bound (closed or switching)", async () => {
    invokeMock.mockResolvedValueOnce(page([change("c1")], "n1"));
    await state().open("entry-1");

    setCurrentWorkspaceIdentity(null);

    expect(state()).toMatchObject({ entryId: null, status: "idle", items: [] });
  });

  it("keeps the list when the same workspace identity is published again", async () => {
    invokeMock.mockResolvedValueOnce(page([change("c1")]));
    await state().open("entry-1");

    setCurrentWorkspaceIdentity({ ...WORKSPACE_A });

    expect(itemIds()).toEqual(["c1"]);
    expect(state().status).toBe("ready");
  });

  it("ignores a response that arrives after the workspace changed", async () => {
    const pending = deferred<unknown>();
    invokeMock.mockReturnValueOnce(pending.promise);
    const opening = state().open("entry-1");

    setCurrentWorkspaceIdentity({ path: "/works/a", openRevision: 2 });
    pending.resolve(page([change("old-workspace")]));
    await opening;

    expect(state().items).toEqual([]);
    expect(state().status).toBe("idle");
  });

  it("ignores a response that arrives after discard", async () => {
    const pending = deferred<unknown>();
    invokeMock.mockReturnValueOnce(pending.promise);
    const opening = state().open("entry-1");

    state().discard();
    pending.resolve(page([change("late")]));
    await opening;

    expect(state().items).toEqual([]);
    expect(state().status).toBe("idle");
  });

  it("lets a newer open win over an older one that is still in flight", async () => {
    const older = deferred<unknown>();
    invokeMock
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(page([change("newer")]));

    const first = state().open("entry-a");
    await state().open("entry-b");
    older.resolve(page([change("older")]));
    await first;

    expect(state().entryId).toBe("entry-b");
    expect(itemIds()).toEqual(["newer"]);
  });
});
