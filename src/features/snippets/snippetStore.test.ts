import {
  cancelPendingTrash,
  captureSnippetDeletion,
} from "@/features/trash-bin/captureHooks";
import { describe, it, expect, beforeEach, vi } from "vitest";
import i18next from "i18next";
import { useSnippetStore, setSnippetEditConflictHandler } from "./snippetStore";
import { SnippetVersionConflictError } from "./occ";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";

const { toastError, toastSuccess } = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));
vi.mock("sonner", () => ({
  toast: { error: toastError, success: toastSuccess },
}));

vi.mock("./api", () => ({
  listSnippets: vi.fn(() => Promise.resolve([])),
  getSnippet: vi.fn(),
  createSnippet: vi.fn(),
  updateSnippet: vi.fn(),
  deleteSnippet: vi.fn(),
  listSnippetsByMessageId: vi.fn(() => Promise.resolve([])),
}));

vi.mock("./search", () => ({
  searchSnippets: vi.fn(() => Promise.resolve([])),
}));

const announceOwnWrite = vi.hoisted(() => vi.fn());
vi.mock("@/features/codex/announceOwnWrite", () => ({ announceOwnWrite }));

vi.mock("@/features/agent-writes/undoJournal", () => ({
  applyUndoJournal: vi.fn(() => Promise.resolve()),
}));

// 付箋の読み戻し自体は ownerStickyMemory.test.ts。ここでは呼ぶ順序だけを見る。
const stickyMemory = vi.hoisted(() => ({
  capture: vi.fn(async (_id: string, _keys: unknown) => undefined),
  restore: vi.fn(async (_id: string, _remap?: unknown) => undefined),
  captured: vi.fn((_id: string): unknown[] => []),
}));
vi.mock(
  "@/features/editor/stickies/ownerStickyMemory",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    createOwnerStickyMemory: () => stickyMemory,
  }),
);

vi.mock("@/features/trash-bin/restoreLinks", () => ({
  afterLinkRestore: vi.fn(),
}));

vi.mock("@/features/trash-bin/captureHooks", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/trash-bin/captureHooks")>();
  return {
    ...actual,
    captureSnippetDeletion: vi.fn(actual.captureSnippetDeletion),
    cancelPendingTrash: vi.fn(actual.cancelPendingTrash),
  };
});

const order = (mock: { mock: { invocationCallOrder: number[] } }) =>
  mock.mock.invocationCallOrder.at(-1)!;

// 完了を後から制御する読み。解決は何度呼んでも安全。
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const nextMacrotask = () => new Promise<void>((done) => setTimeout(done, 0));

import * as snippetApi from "./api";
import * as snippetSearch from "./search";
import { applyUndoJournal } from "@/features/agent-writes/undoJournal";

const mockListSnippets = vi.mocked(snippetApi.listSnippets);
const mockCreateSnippet = vi.mocked(snippetApi.createSnippet);
const mockUpdateSnippet = vi.mocked(snippetApi.updateSnippet);
const mockDeleteSnippet = vi.mocked(snippetApi.deleteSnippet);
const mockGetSnippet = vi.mocked(snippetApi.getSnippet);
const mockSearchSnippets = vi.mocked(snippetSearch.searchSnippets);
const mockApplyUndoJournal = vi.mocked(applyUndoJournal);

const TEST_WRITE_RECEIPT = {
  changeEventUid: "snippet-change-event-1",
  maintenanceTransactionId: "snippet-maintenance-transaction-1",
  undoJournalId: "snippet-undo-journal-1",
};

const fakeSnippet = (
  overrides: Partial<snippetApi.Snippet> = {},
): snippetApi.Snippet => ({
  id: "snippet-1",
  projectId: "default-project",
  title: "テストスニペット",
  content: "スニペット内容",
  tagsCache: null,
  contentSource: null,
  sceneId: null,
  sourceChatMessageId: null,
  usageCount: 0,
  version: 0,
  createdAt: "2025-01-01T00:00:00Z",
  updatedAt: "2025-01-01T00:00:00Z",
  ...overrides,
});

const fakeWriteSnippet = (
  overrides: Partial<snippetApi.Snippet> = {},
): snippetApi.SnippetWriteResult => {
  const snippet = fakeSnippet(overrides);
  Object.defineProperty(snippet, "__writeReceipt", {
    value: TEST_WRITE_RECEIPT,
    enumerable: false,
  });
  return snippet as snippetApi.SnippetWriteResult;
};

describe("snippetStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setSnippetEditConflictHandler(() => {}); // reset to no-op between tests
    useGlobalHistoryStore.getState().clear();
    useSnippetStore.setState({
      entries: [],
      searchQuery: "",
      isLoading: false,
      selectedSnippet: null,
    });
  });

  describe("setSelectedSnippet", () => {
    it("値を直接セットできる", () => {
      const snippet = fakeSnippet({ id: "s1" });
      useSnippetStore.getState().setSelectedSnippet(snippet);
      expect(useSnippetStore.getState().selectedSnippet).toBe(snippet);
      useSnippetStore.getState().setSelectedSnippet(null);
      expect(useSnippetStore.getState().selectedSnippet).toBeNull();
    });

    it("updater 関数で前の選択を参照して更新できる", () => {
      const snippet = fakeSnippet({ id: "s1" });
      useSnippetStore.setState({ selectedSnippet: snippet });
      // 同一 id なら解除、別 id なら維持する SnippetPanel の toggle 相当
      useSnippetStore
        .getState()
        .setSelectedSnippet((prev) => (prev?.id === "s1" ? null : prev));
      expect(useSnippetStore.getState().selectedSnippet).toBeNull();
    });
  });

  describe("loadEntries", () => {
    it("loads all snippets and sets entries", async () => {
      const items = [
        fakeSnippet({ id: "snippet-1" }),
        fakeSnippet({ id: "snippet-2", title: "二つ目" }),
      ];
      mockListSnippets.mockResolvedValue(items);

      await useSnippetStore.getState().loadEntries();

      expect(mockListSnippets).toHaveBeenCalled();
      expect(useSnippetStore.getState().entries).toEqual(items);
      expect(useSnippetStore.getState().isLoading).toBe(false);
    });

    it("keeps the current search and selection when a pre-write search finishes last", async () => {
      const selected = fakeSnippet();
      useSnippetStore.setState({ selectedSnippet: selected });
      let finish!: (entries: snippetApi.Snippet[]) => void;
      mockSearchSnippets
        .mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        )
        .mockResolvedValueOnce([selected]);
      const oldSearch = useSnippetStore.getState().search("検索");
      await useSnippetStore.getState().loadEntries({ afterWrite: () => true });
      finish([]);
      await oldSearch;
      expect(useSnippetStore.getState()).toMatchObject({
        entries: [selected],
        searchQuery: "検索",
        selectedSnippet: selected,
      });
      expect(mockListSnippets).not.toHaveBeenCalled();
    });

    it("sets isLoading during fetch", async () => {
      let resolvePromise: (v: snippetApi.Snippet[]) => void;
      mockListSnippets.mockReturnValue(
        new Promise((resolve) => {
          resolvePromise = resolve;
        }),
      );

      const promise = useSnippetStore.getState().loadEntries();
      expect(useSnippetStore.getState().isLoading).toBe(true);

      resolvePromise!([]);
      await promise;
      expect(useSnippetStore.getState().isLoading).toBe(false);
    });

    it("lets lifecycle strict callers observe a shared load failure", async () => {
      const failure = new Error("snippet optional hydrate failed");
      mockListSnippets.mockRejectedValueOnce(failure);

      const compatibleUiLoad = useSnippetStore.getState().loadEntries();
      const strictLifecycleLoad = useSnippetStore
        .getState()
        .loadEntries({ propagateError: true });
      const compatibleExpectation =
        expect(compatibleUiLoad).resolves.toBe(undefined);
      const strictExpectation =
        expect(strictLifecycleLoad).rejects.toBe(failure);

      await Promise.all([compatibleExpectation, strictExpectation]);
      expect(mockListSnippets).toHaveBeenCalledTimes(1);
      expect(useSnippetStore.getState().isLoading).toBe(false);
    });

    it("keeps a strict-first load authoritative when an ordinary caller joins", async () => {
      const failure = new Error("snippet strict-first hydrate failed");
      mockListSnippets.mockRejectedValueOnce(failure);

      const strictLifecycleLoad = useSnippetStore
        .getState()
        .loadEntries({ propagateError: true });
      const compatibleUiLoad = useSnippetStore.getState().loadEntries();
      const strictExpectation =
        expect(strictLifecycleLoad).rejects.toBe(failure);
      const compatibleExpectation =
        expect(compatibleUiLoad).resolves.toBe(undefined);

      await Promise.all([strictExpectation, compatibleExpectation]);
      expect(mockListSnippets).toHaveBeenCalledTimes(1);
      expect(useSnippetStore.getState().isLoading).toBe(false);
    });

    it("does not publish a load invalidated by a Project reset", async () => {
      let resolveOldLoad!: (value: snippetApi.Snippet[]) => void;
      const newSnippet = fakeSnippet({ id: "snippet-new" });
      mockListSnippets
        .mockReturnValueOnce(
          new Promise((resolve) => {
            resolveOldLoad = resolve;
          }),
        )
        .mockResolvedValueOnce([newSnippet]);

      const oldLoad = useSnippetStore.getState().loadEntries();
      useSnippetStore.getState().resetForProject();
      await useSnippetStore.getState().loadEntries();
      resolveOldLoad([fakeSnippet({ id: "snippet-old" })]);
      await oldLoad;

      expect(useSnippetStore.getState().entries).toEqual([newSnippet]);
      expect(useSnippetStore.getState().isLoading).toBe(false);
    });
  });

  describe("search", () => {
    it("searches snippets and updates entries", async () => {
      const results = [fakeSnippet({ id: "snippet-3", title: "検索結果" })];
      mockSearchSnippets.mockResolvedValue(results);

      await useSnippetStore.getState().search("検索");

      expect(mockSearchSnippets).toHaveBeenCalledWith("検索");
      expect(useSnippetStore.getState().entries).toEqual(results);
      expect(useSnippetStore.getState().searchQuery).toBe("検索");
    });

    it("falls back to loadEntries when query is empty", async () => {
      const all = [fakeSnippet({ id: "snippet-1" })];
      mockListSnippets.mockResolvedValue(all);

      await useSnippetStore.getState().search("");

      expect(mockSearchSnippets).not.toHaveBeenCalled();
      expect(mockListSnippets).toHaveBeenCalled();
      expect(useSnippetStore.getState().searchQuery).toBe("");
    });
  });

  describe("create", () => {
    const data = { title: "新規", content: "内容" };
    const committed: snippetApi.SnippetCommitStub = {
      id: "snippet-10",
      projectId: "default-project",
      title: data.title,
      readBack: "unavailable",
      __writeReceipt: TEST_WRITE_RECEIPT,
    };

    it("確定後の読み直しが失敗しても、作成は成功として返り、取り消しの記録が積まれ、仮の行は一覧に入らない", async () => {
      mockCreateSnippet.mockResolvedValueOnce(committed);
      mockListSnippets.mockRejectedValue(new Error("load failed"));

      await expect(useSnippetStore.getState().create(data)).resolves.toBe(
        committed,
      );
      expect(useGlobalHistoryStore.getState().past).toMatchObject([
        {
          entityId: committed.id,
          operationId: TEST_WRITE_RECEIPT.undoJournalId,
        },
      ]);
      expect(useSnippetStore.getState().entries).toEqual([]);
      expect(toastError).toHaveBeenCalledExactlyOnceWith(
        i18next.t("snippets.store.loadFailed"),
      );
    });

    it("確定後の読み直しが失敗しても、作成の失敗の知らせは出ず、一覧は 1 回だけ読み直される", async () => {
      const row = fakeSnippet({ ...data, id: committed.id });
      mockCreateSnippet.mockResolvedValueOnce(committed);
      mockListSnippets.mockResolvedValue([row]);

      await useSnippetStore.getState().create(data);
      expect(mockListSnippets).toHaveBeenCalledExactlyOnceWith(
        committed.projectId,
      );
      expect(useSnippetStore.getState().entries).toEqual([row]);
      expect(toastError).not.toHaveBeenCalled();
      expect(toastSuccess).toHaveBeenCalledExactlyOnceWith(
        i18next.t("snippets.store.saved"),
      );
    });

    it("チャットからの保存（silent）も、確定後の読み直しの失敗は成功として返り、一覧は 1 回だけ読み直される", async () => {
      mockCreateSnippet.mockResolvedValueOnce(committed);
      mockListSnippets.mockResolvedValue([]);
      const created = await useSnippetStore
        .getState()
        .create({ ...data, sourceChatMessageId: "msg-1" }, { silent: true });
      expect(created.id).toBe(committed.id);
      expect(mockListSnippets).toHaveBeenCalledTimes(1);
      expect(toastSuccess).not.toHaveBeenCalled();
      expect(toastError).not.toHaveBeenCalled();
    });

    it("作成の書込みが失敗したら、作成は失敗として返り、一覧と取り消しの記録は変わらない", async () => {
      const entries = [fakeSnippet()];
      useSnippetStore.setState({ entries });
      const error = new Error("write failed");
      mockCreateSnippet.mockRejectedValueOnce(error);

      await expect(useSnippetStore.getState().create(data)).rejects.toBe(error);
      expect(useSnippetStore.getState().entries).toEqual(entries);
      expect(useGlobalHistoryStore.getState().past).toEqual([]);
      expect(toastError).toHaveBeenCalledExactlyOnceWith(
        i18next.t("snippets.store.createFailed"),
      );
    });

    it("読み直しの失敗を失敗として返す指定は、保存の呼び出しへそのまま渡る", async () => {
      mockCreateSnippet.mockResolvedValueOnce(fakeWriteSnippet(data));
      await useSnippetStore.getState().create(data, { strictReadBack: true });
      expect(mockCreateSnippet.mock.calls[0][1]).toEqual({
        strictReadBack: true,
      });
    });

    it("creates a snippet and adds it to entries", async () => {
      const created = fakeWriteSnippet({ id: "snippet-10", title: "新規" });
      mockCreateSnippet.mockResolvedValue(created);

      await useSnippetStore.getState().create({
        title: "新規",
        content: "内容",
        tagsCache: '["タグ"]',
        sourceChatMessageId: "msg-1",
      });

      expect(mockCreateSnippet).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "新規",
          content: "内容",
          tagsCache: '["タグ"]',
          sourceChatMessageId: "msg-1",
          projectId: "default-project",
        }),
      );
      expect(useSnippetStore.getState().entries).toContainEqual(created);
    });

    it("adds entry immediately without isLoading cycle when not loading", async () => {
      const created = fakeWriteSnippet({ id: "snippet-10", title: "新規" });
      mockCreateSnippet.mockResolvedValue(created);
      // isLoading starts as false (set in beforeEach)

      await useSnippetStore
        .getState()
        .create({ title: "新規", content: "内容" });

      expect(useSnippetStore.getState().entries).toContainEqual(created);
      // No background re-sync needed — listSnippets must not have been called
      expect(mockListSnippets).not.toHaveBeenCalled();
      expect(useSnippetStore.getState().isLoading).toBe(false);
    });

    it("triggers background re-sync when isLoading is true at create time", async () => {
      const created = fakeWriteSnippet({ id: "snippet-10", title: "新規" });
      const syncResult = [fakeSnippet({ id: "snippet-1" }), created];
      mockCreateSnippet.mockResolvedValue(created);
      mockListSnippets.mockResolvedValue(syncResult);
      // Simulate race: loadEntries() is in-flight when create() is called
      useSnippetStore.setState({ isLoading: true });

      await useSnippetStore
        .getState()
        .create({ title: "新規", content: "内容" });
      // Allow microtasks (the background .then()) to settle
      await Promise.resolve();

      expect(mockListSnippets).toHaveBeenCalled();
      // Store should reflect the re-synced result
      expect(useSnippetStore.getState().entries).toEqual(syncResult);
    });

    it("background re-sync does not overwrite active search results", async () => {
      const created = fakeWriteSnippet({ id: "snippet-10", title: "新規" });
      const searchResults = [
        fakeSnippet({ id: "snippet-99", title: "検索結果" }),
      ];
      mockCreateSnippet.mockResolvedValue(created);
      mockListSnippets.mockResolvedValue([created]);
      // Active search + in-flight load
      useSnippetStore.setState({
        isLoading: true,
        searchQuery: "検索",
        entries: searchResults,
      });

      await useSnippetStore
        .getState()
        .create({ title: "新規", content: "内容" });
      await Promise.resolve();

      // searchQuery is set, so re-sync must NOT overwrite entries
      expect(useSnippetStore.getState().entries).toContainEqual(
        expect.objectContaining({ id: "snippet-99" }),
      );
    });

    it("確定後の一覧の読み直しは、書込みより前に始まって未了の読みに相乗りせず、作った行を含む一覧を読む", async () => {
      const row = fakeSnippet({ ...data, id: committed.id });
      const staleRead = deferred<snippetApi.Snippet[]>();
      mockCreateSnippet.mockResolvedValueOnce(committed);
      mockListSnippets
        .mockReturnValueOnce(staleRead.promise)
        .mockResolvedValueOnce([row]);

      // 書込みより前に始まり、まだ終わっていない読み。
      const beforeWrite = useSnippetStore.getState().loadEntries();
      try {
        const created = useSnippetStore.getState().create(data);
        await nextMacrotask();
        // 作成の読み直しが始まった後に、古い読みを返す。
        staleRead.resolve([]);
        await created;
        await beforeWrite;
      } finally {
        staleRead.resolve([]);
      }

      expect(mockListSnippets).toHaveBeenCalledTimes(2);
      expect(useSnippetStore.getState().entries).toEqual([row]);
    });

    it("確定後の一覧の読み直しの途中で作品が替わったら、前の作品の行は一覧に入らない", async () => {
      const oldRow = fakeSnippet({ ...data, id: committed.id });
      const read = deferred<snippetApi.Snippet[]>();
      mockCreateSnippet.mockResolvedValueOnce(committed);
      mockListSnippets.mockReturnValueOnce(read.promise);
      publishCurrentProjectId(committed.projectId);
      try {
        const created = useSnippetStore.getState().create(data);
        await nextMacrotask();
        publishCurrentProjectId("other-project");
        read.resolve([oldRow]);
        await created;
      } finally {
        read.resolve([]);
        publishCurrentProjectId(null);
      }

      expect(mockListSnippets).toHaveBeenCalledExactlyOnceWith(
        committed.projectId,
      );
      expect(useSnippetStore.getState().entries).toEqual([]);
    });

    // 窓の中の本物の切替では Timelapse の門が断片の作成を断るため、現在の作品の
    // 差し替えで模す。
    it("保存の応答の前に作品が替わったら、一覧と全体の Undo に入らない", async () => {
      const write = deferred<snippetApi.SnippetWriteResult>();
      mockCreateSnippet.mockReturnValueOnce(write.promise);
      publishCurrentProjectId("default-project");
      try {
        const created = useSnippetStore.getState().create(data);
        publishCurrentProjectId("other-project");
        write.resolve(fakeWriteSnippet(data));
        await created;
      } finally {
        publishCurrentProjectId(null);
      }

      expect(useSnippetStore.getState().entries).toEqual([]);
      expect(useGlobalHistoryStore.getState().past).toEqual([]);
      expect(toastError).not.toHaveBeenCalled();
    });

    it("確定後の読み直しが失敗した作成も、取り消しとやり直しは確定した行の id と作品で実行される", async () => {
      const row = fakeSnippet({ ...data, id: committed.id });
      mockCreateSnippet.mockResolvedValueOnce(committed);
      mockListSnippets.mockRejectedValueOnce(new Error("load failed"));
      mockGetSnippet.mockResolvedValueOnce(row);

      await useSnippetStore.getState().create(data);
      const command = useGlobalHistoryStore.getState().past.at(-1)!;

      await command.undo();
      expect(mockApplyUndoJournal).toHaveBeenLastCalledWith(
        TEST_WRITE_RECEIPT.undoJournalId,
        "undo",
      );

      await command.redo();
      expect(mockApplyUndoJournal).toHaveBeenLastCalledWith(
        TEST_WRITE_RECEIPT.undoJournalId,
        "redo",
      );
      expect(mockGetSnippet).toHaveBeenCalledExactlyOnceWith(
        committed.projectId,
        committed.id,
      );
      expect(useSnippetStore.getState().entries).toEqual([row]);
    });
  });

  describe("update", () => {
    it("updates a snippet in entries", async () => {
      const original = fakeSnippet({ id: "snippet-1", title: "元のタイトル" });
      const updated = fakeWriteSnippet({ ...original, title: "更新後" });
      useSnippetStore.setState({ entries: [original] });
      mockUpdateSnippet.mockResolvedValue(updated);

      await useSnippetStore.getState().update("snippet-1", { title: "更新後" });

      expect(mockUpdateSnippet).toHaveBeenCalledWith(
        "default-project",
        "snippet-1",
        {
          title: "更新後",
        },
        { baseVersion: 0 },
      );
      expect(useSnippetStore.getState().entries[0].title).toBe("更新後");
    });

    it("forwards a preexisting-draft permit to the snippet API", async () => {
      const original = fakeSnippet({ id: "snippet-1", version: 4 });
      const updated = fakeWriteSnippet({
        ...original,
        title: "ライフサイクル中の更新",
        version: 5,
      });
      useSnippetStore.setState({ entries: [original] });
      mockUpdateSnippet.mockResolvedValue(updated);

      await useSnippetStore
        .getState()
        .update(
          "snippet-1",
          { title: "ライフサイクル中の更新" },
          { preexistingDraft: true },
        );

      expect(mockUpdateSnippet).toHaveBeenCalledWith(
        "default-project",
        "snippet-1",
        { title: "ライフサイクル中の更新" },
        { baseVersion: 4, preexistingDraft: true },
      );
    });

    it("読み込み時点の version を baseVersion として渡す (OCC)", async () => {
      const original = fakeSnippet({ id: "snippet-1", version: 5 });
      useSnippetStore.setState({ entries: [original] });
      mockUpdateSnippet.mockResolvedValue(
        fakeWriteSnippet({ ...original, version: 6 }),
      );

      await useSnippetStore.getState().update("snippet-1", { content: "new" });

      expect(mockUpdateSnippet).toHaveBeenCalledWith(
        "default-project",
        "snippet-1",
        { content: "new" },
        { baseVersion: 5 },
      );
      // 返り値 (version=base+1) で entries を置き換えるので、連続保存でも
      // in-memory の version が DB に追従し自己衝突しない。
      expect(useSnippetStore.getState().entries[0].version).toBe(6);
    });

    it("OCC 衝突時は store を上書きせず conflict handler を id 付きで呼ぶ", async () => {
      const original = fakeSnippet({
        id: "snippet-1",
        content: "old",
        version: 2,
      });
      useSnippetStore.setState({ entries: [original] });
      mockUpdateSnippet.mockRejectedValueOnce(
        new SnippetVersionConflictError("snippet-1"),
      );
      const handler = vi.fn();
      setSnippetEditConflictHandler(handler);

      await useSnippetStore.getState().update("snippet-1", { content: "new" });

      expect(handler).toHaveBeenCalledWith("snippet-1");
      expect(useSnippetStore.getState().entries[0].content).toBe("old"); // 非破壊
      // 保存されていないので undo 履歴にも残さない
      expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
    });

    it("undo/redo は同じ Native Undo Journal を再生してfresh versionを同期する", async () => {
      const original = fakeSnippet({ id: "snippet-1", version: 3 });
      useSnippetStore.setState({ entries: [original] });
      mockUpdateSnippet.mockResolvedValue(
        fakeWriteSnippet({
          ...original,
          title: "更新後",
          version: 4,
        }),
      );

      await useSnippetStore.getState().update("snippet-1", { title: "更新後" });

      const cmd = useGlobalHistoryStore.getState().past.at(-1);
      expect(cmd).toBeTruthy();
      expect(cmd?.operationId).toBe(TEST_WRITE_RECEIPT.undoJournalId);

      mockUpdateSnippet.mockClear();
      mockGetSnippet.mockResolvedValueOnce({ ...original, version: 5 });
      await cmd!.undo();
      expect(mockApplyUndoJournal).toHaveBeenCalledWith(
        TEST_WRITE_RECEIPT.undoJournalId,
        "undo",
      );
      expect(mockUpdateSnippet).not.toHaveBeenCalled();
      expect(useSnippetStore.getState().entries[0].version).toBe(5);

      mockApplyUndoJournal.mockClear();
      mockGetSnippet.mockResolvedValueOnce({
        ...original,
        title: "更新後",
        version: 6,
      });
      await cmd!.redo();
      expect(mockApplyUndoJournal).toHaveBeenCalledWith(
        TEST_WRITE_RECEIPT.undoJournalId,
        "redo",
      );
      expect(useSnippetStore.getState().entries[0]).toMatchObject({
        title: "更新後",
        version: 6,
      });
    });

    async function updateThenCommand(patch: {
      title?: string;
      content?: string;
    }) {
      const original = fakeSnippet({ id: "snippet-1", version: 3 });
      useSnippetStore.setState({
        entries: [original],
        selectedSnippet: original,
      });
      mockUpdateSnippet.mockResolvedValue(
        fakeWriteSnippet({ ...original, ...patch, version: 4 }),
      );
      await useSnippetStore.getState().update("snippet-1", patch);
      announceOwnWrite.mockClear();
      return { original, cmd: useGlobalHistoryStore.getState().past.at(-1)! };
    }

    it("開いている詳細欄の行も、保存した行へ差し替える", async () => {
      await updateThenCommand({ title: "更新後" });
      expect(useSnippetStore.getState().selectedSnippet).toMatchObject({
        title: "更新後",
        version: 4,
      });
    });

    it("取り消しは、持っていた版の次の版を読めた時だけ知らせる", async () => {
      const { original, cmd } = await updateThenCommand({ title: "更新後" });
      mockGetSnippet.mockResolvedValueOnce({ ...original, version: 5 });
      await cmd.undo();
      expect(announceOwnWrite).toHaveBeenCalledWith("snippet", "snippet-1", 5);

      // 読み戻しの前に外が 1 回書いた形（持っていた版から 2 つ進む）。
      announceOwnWrite.mockClear();
      mockGetSnippet.mockResolvedValueOnce({ ...original, version: 7 });
      await cmd.redo();
      expect(announceOwnWrite).not.toHaveBeenCalled();
    });

    it("本文を変えた更新の取り消しは知らせない", async () => {
      const { original, cmd } = await updateThenCommand({ content: "本文" });
      mockGetSnippet.mockResolvedValueOnce({ ...original, version: 5 });
      await cmd.undo();
      expect(announceOwnWrite).not.toHaveBeenCalled();
    });

    it("does nothing if update returns undefined", async () => {
      const original = fakeSnippet({ id: "snippet-1" });
      useSnippetStore.setState({ entries: [original] });
      mockUpdateSnippet.mockResolvedValue(undefined);

      await useSnippetStore.getState().update("snippet-1", { title: "更新後" });

      expect(useSnippetStore.getState().entries[0].title).toBe(
        "テストスニペット",
      );
    });

    // 保存結果と新 version は戻り値で返す。EditorPane の snippet 保存は
    // これを見て dirty を維持する — 衝突を toast だけで握り潰して正常 resolve
    // すると、呼び出し側が dirty を誤クリアして編集が失われうる。
    it("成功時は persisted と新 version を返す", async () => {
      const original = fakeSnippet({ id: "snippet-1" });
      useSnippetStore.setState({ entries: [original] });
      mockUpdateSnippet.mockResolvedValue(
        fakeWriteSnippet({
          ...original,
          title: "新題",
          version: 1,
        }),
      );

      await expect(
        useSnippetStore.getState().update("snippet-1", { title: "新題" }),
      ).resolves.toEqual({ persisted: true, version: 1 });
    });

    it("OCC 衝突時は非保存とその原因を返す (呼び出し側が dirty を維持できる)", async () => {
      const original = fakeSnippet({ id: "snippet-1", version: 2 });
      useSnippetStore.setState({ entries: [original] });
      const cause = new SnippetVersionConflictError("snippet-1");
      mockUpdateSnippet.mockRejectedValueOnce(cause);

      await expect(
        useSnippetStore.getState().update("snippet-1", { content: "new" }),
      ).resolves.toEqual({ persisted: false, cause });
    });

    it("その他の失敗と行なし (undefined) も非保存を返す", async () => {
      const original = fakeSnippet({ id: "snippet-1" });
      useSnippetStore.setState({ entries: [original] });

      const boom = new Error("boom");
      mockUpdateSnippet.mockRejectedValueOnce(boom);
      await expect(
        useSnippetStore.getState().update("snippet-1", { title: "x" }),
      ).resolves.toEqual({ persisted: false, cause: boom });

      mockUpdateSnippet.mockResolvedValueOnce(undefined);
      await expect(
        useSnippetStore.getState().update("snippet-1", { title: "x" }),
      ).resolves.toEqual({ persisted: false });
    });

    it("quarantine の拒否は cause で返し、汎用の失敗 toast の代わりに sticky の案内を 1 つ出す", async () => {
      const original = fakeSnippet({ id: "snippet-1" });
      useSnippetStore.setState({ entries: [original] });
      const quarantined = Object.assign(
        new Error("WORKSPACE_QUARANTINED: fenced"),
        { code: "WORKSPACE_QUARANTINED" },
      );
      mockUpdateSnippet.mockRejectedValueOnce(quarantined);

      const outcome = await useSnippetStore
        .getState()
        .update("snippet-1", { title: "x" });

      expect(outcome).toEqual({ persisted: false, cause: quarantined });
      expect(toastError).toHaveBeenCalledTimes(1);
      expect(toastError).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          id: "autosave-workspace-quarantined",
          duration: Infinity,
        }),
      );
    });

    it("行なし (削除済み/スコープmiss) の非保存は cause を持たず、トーストで通知する", async () => {
      // EditorPane は false → AlreadyNotifiedSaveError で「通知済み」を前提に
      // autoSave.failed トーストを抑止する。この経路が無音だと、削除済み
      // snippet を開いたまま編集したときの保存失敗が完全無音で継続する。
      const original = fakeSnippet({ id: "snippet-1" });
      useSnippetStore.setState({ entries: [original] });
      mockUpdateSnippet.mockResolvedValueOnce(undefined);

      const outcome = await useSnippetStore
        .getState()
        .update("snippet-1", { title: "x" });
      expect(outcome).toEqual({ persisted: false });
      expect(outcome).not.toHaveProperty("cause");
      expect(toastError).toHaveBeenCalledTimes(1);
    });

    it("editor が渡した loadedVersion を store 内の行より優先する", async () => {
      const original = fakeSnippet({ id: "snippet-1", version: 9 });
      useSnippetStore.setState({ entries: [original] });
      mockUpdateSnippet.mockResolvedValue(
        fakeWriteSnippet({ ...original, version: 6 }),
      );

      await useSnippetStore
        .getState()
        .update("snippet-1", { content: "new" }, { baseVersion: 5 });

      expect(mockUpdateSnippet).toHaveBeenCalledWith(
        "default-project",
        "snippet-1",
        { content: "new" },
        { baseVersion: 5 },
      );
    });
  });

  describe("remove", () => {
    it("deletes a snippet and removes from entries", async () => {
      const s1 = fakeSnippet({ id: "snippet-1" });
      const s2 = fakeSnippet({ id: "snippet-2", title: "二つ目" });
      useSnippetStore.setState({ entries: [s1, s2] });
      mockDeleteSnippet.mockResolvedValue(undefined);

      await useSnippetStore.getState().remove("snippet-1");

      expect(mockDeleteSnippet).toHaveBeenCalledWith(
        "default-project",
        "snippet-1",
        { collectLinks: true },
      );
      expect(useSnippetStore.getState().entries).toHaveLength(1);
      expect(useSnippetStore.getState().entries[0].id).toBe("snippet-2");
    });
  });

  describe("editor stickies across history", () => {
    it("reads before a delete, restores after its undo, and re-reads before the redo", async () => {
      useSnippetStore.setState({ entries: [fakeSnippet()] });
      mockDeleteSnippet.mockResolvedValue(TEST_WRITE_RECEIPT);
      mockGetSnippet.mockResolvedValue(fakeSnippet());

      await useSnippetStore.getState().remove("snippet-1");
      expect(stickyMemory.capture).toHaveBeenLastCalledWith("snippet-1", [
        { kind: "snippet", id: "snippet-1" },
      ]);
      expect(order(stickyMemory.capture)).toBeLessThan(
        order(mockDeleteSnippet),
      );

      const command = useGlobalHistoryStore.getState().past.at(-1)!;
      await command.undo();
      expect(order(stickyMemory.restore)).toBeGreaterThan(
        order(mockApplyUndoJournal),
      );

      stickyMemory.capture.mockClear();
      await command.redo();
      expect(stickyMemory.capture).toHaveBeenCalledTimes(1);
      expect(order(stickyMemory.capture)).toBeLessThan(
        order(mockApplyUndoJournal),
      );
    });

    it("取り消しの成功時に保留を解除し、直近の控えを参照する", async () => {
      const linkSnapshot = { receiptId: "first", count: 1, unreadable: 0 };
      useSnippetStore.setState({ entries: [fakeSnippet()] });
      mockDeleteSnippet.mockResolvedValueOnce({
        ...TEST_WRITE_RECEIPT,
        linkSnapshot,
      });
      mockGetSnippet.mockResolvedValue(fakeSnippet());
      await useSnippetStore.getState().remove("snippet-1");
      const command = useGlobalHistoryStore.getState().past.at(-1)!;
      mockApplyUndoJournal.mockRejectedValueOnce(new Error("busy"));
      await expect(command.undo()).rejects.toThrow("busy");
      expect(cancelPendingTrash).not.toHaveBeenCalled();
      await command.undo();
      expect(cancelPendingTrash).toHaveBeenCalledTimes(1);
      expect(mockApplyUndoJournal).toHaveBeenLastCalledWith(
        TEST_WRITE_RECEIPT.undoJournalId,
        "undo",
        { linkReceiptId: "first" },
      );
      mockApplyUndoJournal.mockResolvedValueOnce({
        linkSnapshot: { ...linkSnapshot, receiptId: "next" },
      });
      await command.redo();
      expect(mockApplyUndoJournal).toHaveBeenLastCalledWith(
        TEST_WRITE_RECEIPT.undoJournalId,
        "redo",
        { collectLinks: true },
      );
      await command.undo();
      expect(mockApplyUndoJournal).toHaveBeenLastCalledWith(
        TEST_WRITE_RECEIPT.undoJournalId,
        "undo",
        { linkReceiptId: "next" },
      );
    });

    it("削除の応答にある利用回数と出典をゴミ箱の控えに渡す", async () => {
      useSnippetStore.setState({
        entries: [fakeSnippet({ usageCount: 1, sourceChatMessageId: "old" })],
      });
      mockDeleteSnippet.mockResolvedValue({
        ...TEST_WRITE_RECEIPT,
        usageCount: 5,
        sourceChatMessageId: null,
      });
      await useSnippetStore.getState().remove("snippet-1");
      expect(captureSnippetDeletion).toHaveBeenLastCalledWith(
        expect.objectContaining({ usageCount: 5, sourceChatMessageId: null }),
      );
    });

    it("passes the stickies read before the delete to the Trash record", async () => {
      const remembered = [{ id: "sticky-1" }];
      stickyMemory.captured.mockReturnValueOnce(remembered);
      useSnippetStore.setState({ entries: [fakeSnippet()] });
      mockDeleteSnippet.mockResolvedValue(TEST_WRITE_RECEIPT);

      await useSnippetStore.getState().remove("snippet-1");

      expect(stickyMemory.captured).toHaveBeenLastCalledWith("snippet-1");
      // 読み終える前に取り出すと、付箋が空になる。
      expect(order(stickyMemory.capture)).toBeLessThan(
        order(stickyMemory.captured),
      );
      expect(captureSnippetDeletion).toHaveBeenLastCalledWith(
        expect.objectContaining({ stickies: remembered }),
      );
    });

    it("reads before a create is undone and restores after the redo", async () => {
      mockCreateSnippet.mockResolvedValue(
        fakeWriteSnippet({ id: "snippet-10" }),
      );
      mockGetSnippet.mockResolvedValue(fakeSnippet({ id: "snippet-10" }));
      await useSnippetStore
        .getState()
        .create({ title: "新規", content: "内容" });
      const command = useGlobalHistoryStore.getState().past.at(-1)!;
      expect(stickyMemory.capture).not.toHaveBeenCalled();

      await command.undo();
      expect(order(stickyMemory.capture)).toBeLessThan(
        order(mockApplyUndoJournal),
      );

      await command.redo();
      expect(stickyMemory.restore).toHaveBeenCalledWith("snippet-10");
      expect(order(stickyMemory.restore)).toBeGreaterThan(
        order(mockApplyUndoJournal),
      );
    });
  });
});
