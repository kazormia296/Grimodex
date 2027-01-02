import { registerPersistedBindingHandler } from "@/features/editor/editorSaveRegistry";
import { createEditorInstanceId } from "@/features/editor/document/documentKey";
import {
  cancelPendingTrash,
  captureCodexDeletion,
} from "@/features/trash-bin/captureHooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCodexEditConflictHandler, useCodexStore } from "./codexStore";
import {
  CodexEntryWriteUnverifiedError,
  isEntryUnverified,
} from "./entryExclusion";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { CodexVersionConflictError } from "./occ";
import { attachWrittenVersion } from "./writtenVersion";
import type { CodexEntry, CodexEntryWriteResult, CodexMatchRow } from "./api";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useProjectStore } from "@/features/project/projectStore";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";

const TEST_WRITE_RECEIPT = {
  changeEventUid: "change-event-test",
  maintenanceTransactionId: "maintenance-transaction-test",
  undoJournalId: "undo-journal-test",
} as const;

const mockEntry: CodexEntryWriteResult = {
  id: "codex-1",
  projectId: "proj-1",
  parentId: null,
  type: "character",
  name: "アリス",
  summary: "主人公",
  content: "{}",
  icon: null,
  aliases: "[]",
  excludedAliases: "[]",
  readings: null,
  tagsCache: "主人公,ファンタジー",
  contextMode: "mentioned",
  childrenBudget: "compact",
  sourceChatMessageId: "msg-1",
  notes: null,
  version: 0,
  createdAt: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-01T00:00:00Z",
  __writeReceipt: TEST_WRITE_RECEIPT,
};

const mockEntry2: CodexEntryWriteResult = {
  id: "codex-2",
  projectId: "proj-1",
  parentId: null,
  type: "location",
  name: "不思議の国",
  summary: "舞台",
  content: "{}",
  icon: null,
  aliases: "[]",
  excludedAliases: "[]",
  readings: null,
  tagsCache: "場所",
  contextMode: "mentioned",
  childrenBudget: "compact",
  sourceChatMessageId: null,
  notes: null,
  version: 0,
  createdAt: "2024-01-02T00:00:00Z",
  updatedAt: "2024-01-02T00:00:00Z",
  __writeReceipt: TEST_WRITE_RECEIPT,
};

const { mockBlockIfUnlicensed } = vi.hoisted(() => ({
  mockBlockIfUnlicensed: vi.fn(() => false),
}));

vi.mock("@/features/license/gate", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/license/gate")>();
  return { ...actual, blockIfUnlicensed: mockBlockIfUnlicensed };
});

vi.mock("./api", () => ({
  listCodexEntries: vi.fn(),
  listCodexMatchTargets: vi.fn(),
  getCodexEntry: vi.fn(),
  createCodexEntry: vi.fn(),
  updateCodexEntry: vi.fn(),
  deleteCodexEntry: vi.fn(),
  listCodexEntriesByMessageId: vi.fn(),
}));

// 付箋の読み戻し自体は ownerStickyMemory.test.ts。ここでは呼ぶ順序だけを見る。
const stickyMemory = vi.hoisted(() => ({
  capture: vi.fn(async (_id: string, keys: unknown) => {
    await keys;
  }),
  rememberDeleted: vi.fn(),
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
const stickyKeys = vi.hoisted(() =>
  vi.fn(
    async (id: string): Promise<unknown> => [
      { kind: "codex", id, phaseId: null },
    ],
  ),
);
vi.mock("./codexStickyKeys", () => ({ codexStickyKeys: stickyKeys }));
const readCodexPhasesForTrash = vi.hoisted(() => vi.fn());
vi.mock("@/features/trash-bin/codexPhaseSnapshot", () => ({
  readCodexPhasesForTrash,
}));
vi.mock("@/features/trash-bin/restoreLinks", () => ({
  afterLinkRestore: vi.fn(),
}));

vi.mock("@/features/trash-bin/captureHooks", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/trash-bin/captureHooks")>();
  return {
    ...actual,
    captureCodexDeletion: vi.fn(actual.captureCodexDeletion),
    cancelPendingTrash: vi.fn(actual.cancelPendingTrash),
  };
});

const order = (mock: { mock: { invocationCallOrder: number[] } }) =>
  mock.mock.invocationCallOrder.at(-1)!;

vi.mock("./search", () => ({
  searchCodexEntries: vi.fn(),
}));
vi.mock("./typeApi", () => ({
  listCodexTypes: vi.fn(async () => []),
}));

vi.mock("@/features/timelapse/recorder", () => ({
  recordChangeEvent: vi.fn(),
  getRecorderSessionId: () => "codex-test-session",
}));

vi.mock("@/lib/a11y/announcer", () => ({
  announce: vi.fn(),
}));

import {
  listCodexEntries,
  listCodexMatchTargets,
  getCodexEntry,
  createCodexEntry,
  updateCodexEntry,
  deleteCodexEntry,
} from "./api";
import { searchCodexEntries } from "./search";
import { recordChangeEvent } from "@/features/timelapse/recorder";
import { announce } from "@/lib/a11y/announcer";

const mockListCodexEntries = vi.mocked(listCodexEntries);
const mockListCodexMatchTargets = vi.mocked(listCodexMatchTargets);
const mockGetCodexEntry = vi.mocked(getCodexEntry);
const mockCreateCodexEntry = vi.mocked(createCodexEntry);
const mockUpdateCodexEntry = vi.mocked(updateCodexEntry);
const mockDeleteCodexEntry = vi.mocked(deleteCodexEntry);
const mockCancelPendingTrash = vi.mocked(cancelPendingTrash);
const mockSearchCodexEntries = vi.mocked(searchCodexEntries);
const mockRecord = vi.mocked(recordChangeEvent);
const mockAnnounce = vi.mocked(announce);

function pmDoc(text: string): string {
  return JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
}

function completionTarget(entry: CodexEntry): CodexMatchRow {
  return {
    id: entry.id,
    name: entry.name,
    type: entry.type,
    aliases: entry.aliases,
    excludedAliases: entry.excludedAliases,
    readings: entry.readings,
    contextMode: entry.contextMode,
  };
}

const allCompletionTargets = [
  completionTarget(mockEntry),
  completionTarget(mockEntry2),
];

function findCodexUpdateEvent() {
  return mockRecord.mock.calls.find(([arg]) => arg.opType === "entry.update");
}

describe("codexStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBlockIfUnlicensed.mockReturnValue(false);
    setCodexEditConflictHandler(() => {});
    useProjectStore.setState({ currentProjectId: null });
    setCurrentWorkspaceIdentity(null);
    useGlobalHistoryStore.getState().clear();
    useExternalWriteStore.getState().clear();
    useCodexStore.setState({
      entries: [],
      completionTargets: [],
      selectedEntry: null,
      searchQuery: "",
      filterType: null,
      isLoading: false,
      sortOrder: "name-asc",
    });
    mockListCodexMatchTargets.mockResolvedValue(allCompletionTargets);
  });

  afterEach(() => {
    useExternalWriteStore.getState().clear();
    useProjectStore.setState({ currentProjectId: null });
    setCurrentWorkspaceIdentity(null);
  });

  describe("conflict owner lifecycle", () => {
    it("Phase conflict 中は entry/preview 切替で paused draft owner を外さない", () => {
      useCodexStore.setState({
        selectedEntry: mockEntry,
        previewPhaseByEntry: {},
      });
      useExternalWriteStore.getState().pushConflict({
        documentKey: {
          kind: "codex",
          id: mockEntry.id,
          phaseId: "phase-1",
        },
        sceneId: mockEntry.id,
        domain: "codex",
        opType: "phase.update",
        entityId: "phase-1",
      });

      useCodexStore.getState().setSelectedEntry(mockEntry2);
      useCodexStore.getState().setPreviewPhase(mockEntry.id, "__base__");

      expect(useCodexStore.getState().selectedEntry).toEqual(mockEntry);
      expect(
        useCodexStore.getState().previewPhaseByEntry[mockEntry.id],
      ).toBeUndefined();
    });
  });

  describe("loadEntries", () => {
    it("loads all entries when no filter is set", async () => {
      mockListCodexEntries.mockResolvedValue([mockEntry, mockEntry2]);

      await useCodexStore.getState().loadEntries();

      expect(mockListCodexEntries).toHaveBeenCalledWith(
        "default-project",
        undefined,
      );
      expect(useCodexStore.getState().entries).toEqual([mockEntry, mockEntry2]);
      expect(useCodexStore.getState().completionTargets).toEqual(
        allCompletionTargets,
      );
      expect(useCodexStore.getState().isLoading).toBe(false);
    });

    it("loads entries filtered by type", async () => {
      useCodexStore.setState({ filterType: "character" });
      mockListCodexEntries.mockResolvedValue([mockEntry]);

      await useCodexStore.getState().loadEntries();

      expect(mockListCodexEntries).toHaveBeenCalledWith(
        "default-project",
        "character",
      );
      expect(useCodexStore.getState().entries).toEqual([mockEntry]);
      expect(useCodexStore.getState().completionTargets).toEqual(
        allCompletionTargets,
      );
    });

    it("refreshes the last search or type filter after a committed write and keeps selection", async () => {
      useCodexStore.setState({ selectedEntry: mockEntry2 });
      mockSearchCodexEntries.mockResolvedValue([mockEntry]);
      await useCodexStore.getState().search("アリス");
      await useCodexStore.getState().loadEntries({ afterWrite: () => true });
      expect(mockSearchCodexEntries).toHaveBeenCalledTimes(2);
      expect(useCodexStore.getState().entries).toEqual([mockEntry]);
      mockListCodexEntries.mockResolvedValue([mockEntry2]);
      await useCodexStore.getState().setFilterType("location");
      await useCodexStore.getState().loadEntries({ afterWrite: () => true });
      expect(mockListCodexEntries).toHaveBeenLastCalledWith(
        "default-project",
        "location",
      );
      expect(useCodexStore.getState()).toMatchObject({
        entries: [mockEntry2],
        searchQuery: "アリス",
        selectedEntry: mockEntry2,
      });
    });

    it("sets isLoading during load", async () => {
      let resolvePromise: (value: CodexEntry[]) => void;
      mockListCodexEntries.mockReturnValue(
        new Promise((resolve) => {
          resolvePromise = resolve;
        }),
      );

      const loadPromise = useCodexStore.getState().loadEntries();
      expect(useCodexStore.getState().isLoading).toBe(true);

      resolvePromise!([]);
      await loadPromise;
      expect(useCodexStore.getState().isLoading).toBe(false);
    });

    it("lets lifecycle strict callers observe a shared load failure", async () => {
      const failure = new Error("codex optional hydrate failed");
      mockListCodexEntries.mockRejectedValueOnce(failure);

      const compatibleUiLoad = useCodexStore.getState().loadEntries();
      const strictLifecycleLoad = useCodexStore
        .getState()
        .loadEntries({ propagateError: true });
      const compatibleExpectation =
        expect(compatibleUiLoad).resolves.toBe(undefined);
      const strictExpectation =
        expect(strictLifecycleLoad).rejects.toBe(failure);

      await Promise.all([compatibleExpectation, strictExpectation]);
      expect(mockListCodexEntries).toHaveBeenCalledTimes(1);
      expect(useCodexStore.getState().isLoading).toBe(false);
    });

    it("keeps a strict-first load authoritative when an ordinary caller joins", async () => {
      const failure = new Error("codex strict-first hydrate failed");
      mockListCodexEntries.mockRejectedValueOnce(failure);

      const strictLifecycleLoad = useCodexStore
        .getState()
        .loadEntries({ propagateError: true });
      const compatibleUiLoad = useCodexStore.getState().loadEntries();
      const strictExpectation =
        expect(strictLifecycleLoad).rejects.toBe(failure);
      const compatibleExpectation =
        expect(compatibleUiLoad).resolves.toBe(undefined);

      await Promise.all([strictExpectation, compatibleExpectation]);
      expect(mockListCodexEntries).toHaveBeenCalledTimes(1);
      expect(useCodexStore.getState().isLoading).toBe(false);
    });

    it("does not publish a load invalidated by a Project reset", async () => {
      let resolveOldLoad!: (value: CodexEntry[]) => void;
      mockListCodexEntries
        .mockReturnValueOnce(
          new Promise((resolve) => {
            resolveOldLoad = resolve;
          }),
        )
        .mockResolvedValueOnce([mockEntry2]);

      const oldLoad = useCodexStore.getState().loadEntries();
      useCodexStore.getState().resetForProject();
      await useCodexStore.getState().loadEntries();
      resolveOldLoad([mockEntry]);
      await oldLoad;

      expect(useCodexStore.getState().entries).toEqual([mockEntry2]);
      expect(useCodexStore.getState().isLoading).toBe(false);
    });
  });

  describe("search", () => {
    it("searches entries and updates results", async () => {
      useCodexStore.setState({ completionTargets: allCompletionTargets });
      mockSearchCodexEntries.mockResolvedValue([mockEntry]);

      await useCodexStore.getState().search("アリス");

      // 検索は現在プロジェクトにスコープされる（cross-project 行が store に入らない）
      expect(mockSearchCodexEntries).toHaveBeenCalledWith(
        "アリス",
        expect.any(String),
      );
      expect(useCodexStore.getState().entries).toEqual([mockEntry]);
      expect(useCodexStore.getState().searchQuery).toBe("アリス");
      expect(useCodexStore.getState().completionTargets).toEqual(
        allCompletionTargets,
      );
    });

    it("loads all entries when query is empty", async () => {
      mockListCodexEntries.mockResolvedValue([mockEntry, mockEntry2]);

      await useCodexStore.getState().search("");

      expect(mockListCodexEntries).toHaveBeenCalled();
      expect(useCodexStore.getState().searchQuery).toBe("");
    });

    it("announces the result count once after a successful search", async () => {
      mockSearchCodexEntries.mockResolvedValue([mockEntry]);

      await useCodexStore.getState().search("アリス");

      expect(mockAnnounce).toHaveBeenCalledTimes(1);
    });

    it("does not announce when the query is empty", async () => {
      mockListCodexEntries.mockResolvedValue([mockEntry, mockEntry2]);

      await useCodexStore.getState().search("");

      expect(mockAnnounce).not.toHaveBeenCalled();
    });

    it("does not announce when the search fails", async () => {
      mockSearchCodexEntries.mockRejectedValue(new Error("boom"));

      await useCodexStore.getState().search("アリス");

      expect(mockAnnounce).not.toHaveBeenCalled();
    });

    it("does not announce a stale result after a newer search starts", async () => {
      let resolveFirst!: (value: CodexEntry[]) => void;
      mockSearchCodexEntries
        .mockImplementationOnce(
          () =>
            new Promise<CodexEntry[]>((resolve) => {
              resolveFirst = resolve;
            }),
        )
        .mockResolvedValueOnce([mockEntry]);

      const first = useCodexStore.getState().search("ア");
      const second = useCodexStore.getState().search("アリス");
      await second;
      resolveFirst([mockEntry, mockEntry2]);
      await first;

      // 後発の「アリス」の分だけ読み上げ、先発の stale な件数は読まない
      expect(mockAnnounce).toHaveBeenCalledTimes(1);
    });
  });

  describe("create", () => {
    it("creates an entry and reloads", async () => {
      mockCreateCodexEntry.mockResolvedValue(mockEntry);
      mockListCodexEntries.mockResolvedValue([mockEntry]);

      const result = await useCodexStore.getState().create({
        type: "character",
        name: "アリス",
        summary: "主人公",
        tagsCache: "主人公,ファンタジー",
        sourceChatMessageId: "msg-1",
      });

      expect(mockCreateCodexEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "character",
          name: "アリス",
          summary: "主人公",
          tagsCache: "主人公,ファンタジー",
          sourceChatMessageId: "msg-1",
          projectId: "default-project",
        }),
      );
      expect(result).toEqual(mockEntry);
    });

    it("保存値からの作成をやり直すときは概要の指定を渡さない", async () => {
      const summary = pmDoc("文D");
      mockCreateCodexEntry.mockResolvedValue({ ...mockEntry, summary });
      mockDeleteCodexEntry.mockResolvedValue(TEST_WRITE_RECEIPT);
      await useCodexStore
        .getState()
        .create(
          { type: "character", name: mockEntry.name, summary },
          { summaryForm: "stored" },
        );
      await useGlobalHistoryStore.getState().undo();
      await useGlobalHistoryStore.getState().redo();
      expect(mockCreateCodexEntry).toHaveBeenCalledTimes(2);
      const [initial, [data, opts]] = mockCreateCodexEntry.mock.calls;
      expect(initial[0]).not.toHaveProperty("summaryForm");
      expect(initial[1]).toEqual({ summaryForm: "stored" });
      expect(data.summary).toBe(summary);
      expect(data).not.toHaveProperty("summaryForm");
      expect(opts).not.toHaveProperty("summaryForm");
    });

    it("adds entry immediately to store without triggering isLoading cycle", async () => {
      mockCreateCodexEntry.mockResolvedValue(mockEntry);

      await useCodexStore.getState().create({
        type: "character",
        name: "アリス",
      });

      // Entry must be in store immediately after create() resolves
      expect(useCodexStore.getState().entries).toContainEqual(mockEntry);
      expect(useCodexStore.getState().completionTargets).toContainEqual(
        completionTarget(mockEntry),
      );
      // loadEntries must NOT have been called (no isLoading cycle)
      expect(mockListCodexEntries).not.toHaveBeenCalled();
      // isLoading must remain false
      expect(useCodexStore.getState().isLoading).toBe(false);
    });

    it("prepends new entry to existing entries", async () => {
      useCodexStore.setState({ entries: [mockEntry2] });
      mockCreateCodexEntry.mockResolvedValue(mockEntry);

      await useCodexStore
        .getState()
        .create({ type: "character", name: "アリス" });

      const entries = useCodexStore.getState().entries;
      expect(entries[0]).toEqual(mockEntry);
      expect(entries[1]).toEqual(mockEntry2);
    });

    it("does not add entry to store when filterType excludes its type", async () => {
      useCodexStore.setState({ filterType: "location" });
      mockCreateCodexEntry.mockResolvedValue(mockEntry); // type: "character"

      await useCodexStore
        .getState()
        .create({ type: "character", name: "アリス" });

      // "character" entry must NOT appear when filter is "location"
      expect(useCodexStore.getState().entries).not.toContainEqual(mockEntry);
    });

    it("adds entry to store when filterType matches its type", async () => {
      useCodexStore.setState({ filterType: "character" });
      mockCreateCodexEntry.mockResolvedValue(mockEntry); // type: "character"

      await useCodexStore
        .getState()
        .create({ type: "character", name: "アリス" });

      expect(useCodexStore.getState().entries).toContainEqual(mockEntry);
    });

    it("adds entry to store when filterType is null (no filter)", async () => {
      useCodexStore.setState({ filterType: null });
      mockCreateCodexEntry.mockResolvedValue(mockEntry2); // type: "location"

      await useCodexStore
        .getState()
        .create({ type: "location", name: "不思議の国" });

      expect(useCodexStore.getState().entries).toContainEqual(mockEntry2);
    });

    it("遅延作成中にproject/workspace authorityが変われば新scopeを汚染せずstaleを通知する", async () => {
      const currentScopeEntry = {
        ...mockEntry2,
        projectId: "project-b",
        summary: "新 scope の entry",
      };
      let resolveCreate: ((entry: CodexEntryWriteResult) => void) | undefined;
      setCurrentWorkspaceIdentity({
        path: "/workspace/a.sqlite",
        openRevision: 1,
      });
      mockCreateCodexEntry.mockImplementationOnce(
        () =>
          new Promise<CodexEntryWriteResult>((resolve) => {
            resolveCreate = resolve;
          }),
      );

      const creation = useCodexStore.getState().create({
        type: "character",
        name: "旧 scope の entry",
      });
      await vi.waitFor(() =>
        expect(mockCreateCodexEntry).toHaveBeenCalledOnce(),
      );

      useProjectStore.setState({ currentProjectId: "project-b" });
      setCurrentWorkspaceIdentity({
        path: "/workspace/b.sqlite",
        openRevision: 2,
      });
      useCodexStore.setState({
        entries: [currentScopeEntry],
        selectedEntry: currentScopeEntry,
        completionTargets: [completionTarget(currentScopeEntry)],
      });
      resolveCreate?.({
        ...mockEntry,
        projectId: "default-project",
        name: "旧 scope の entry",
      });

      await expect(creation).rejects.toThrow("codex create authority changed");
      expect(useCodexStore.getState().entries).toEqual([currentScopeEntry]);
      expect(useCodexStore.getState().selectedEntry).toEqual(currentScopeEntry);
      expect(useCodexStore.getState().completionTargets).toEqual([
        completionTarget(currentScopeEntry),
      ]);
      expect(useGlobalHistoryStore.getState().past).toEqual([]);
      expect(
        mockRecord.mock.calls.some(
          ([event]) => event.opType === "entry.create",
        ),
      ).toBe(false);
    });
  });

  describe("update", () => {
    it("一覧の行から続けて変更すると保存した版で次の変更を送る", async () => {
      const first = { ...mockEntry, version: 4 };
      useCodexStore.setState({ entries: [first] });
      mockUpdateCodexEntry
        .mockResolvedValueOnce({ ...first, name: "改名", version: 5 })
        .mockResolvedValueOnce({ ...first, name: "再改名", version: 6 });
      const { update } = useCodexStore.getState();
      expect(await update(first.id, { name: "改名" })).toEqual({
        persisted: true,
        version: 5,
      });
      expect(await update(first.id, { name: "再改名" })).toEqual({
        persisted: true,
        version: 6,
      });
      expect(
        mockUpdateCodexEntry.mock.calls.map((call) => call[3]?.baseVersion),
      ).toEqual([4, 5]);
    });

    it("行と指定版がなければ更新しない", async () => {
      expect(
        await useCodexStore.getState().update(mockEntry.id, { name: "改名" }),
      ).toEqual({ persisted: false });
      expect(mockUpdateCodexEntry).not.toHaveBeenCalled();
    });

    it("作品を切り替えた後に届いた保存の応答を、今の作品の一覧・選択に入れない", async () => {
      const before = { ...mockEntry, projectId: "project-a", version: 3 };
      const otherProjectEntry = {
        ...mockEntry2,
        projectId: "project-b",
        summary: "切替え先の項目",
      };
      let resolveWrite:
        | ((entry: CodexEntryWriteResult | undefined) => void)
        | undefined;
      mockUpdateCodexEntry.mockImplementationOnce(
        () =>
          new Promise<CodexEntryWriteResult | undefined>((resolve) => {
            resolveWrite = resolve;
          }),
      );
      useProjectStore.setState({ currentProjectId: "project-a" });
      useCodexStore.setState({
        entries: [before],
        selectedEntry: before,
        completionTargets: [completionTarget(before)],
      });

      const save = useCodexStore
        .getState()
        .update(before.id, { summary: "保存する要約" });
      await vi.waitFor(() =>
        expect(mockUpdateCodexEntry).toHaveBeenCalledOnce(),
      );

      useProjectStore.setState({ currentProjectId: "project-b" });
      useCodexStore.setState({
        entries: [otherProjectEntry],
        selectedEntry: null,
        completionTargets: [completionTarget(otherProjectEntry)],
      });
      resolveWrite?.({ ...before, summary: "保存する要約", version: 4 });

      await expect(save).resolves.toEqual({ persisted: true, version: 4 });
      expect(useCodexStore.getState().entries).toEqual([otherProjectEntry]);
      expect(useCodexStore.getState().selectedEntry).toBeNull();
      expect(useCodexStore.getState().completionTargets).toEqual([
        completionTarget(otherProjectEntry),
      ]);
    });

    it("作品を切り替えた後に届いた本文の保存の応答を、今の作品の一覧・選択に入れない（守り：本文の反映は一覧に足さない経路）", async () => {
      const before = { ...mockEntry, projectId: "project-a", version: 3 };
      const otherProjectEntry = {
        ...mockEntry2,
        projectId: "project-b",
        summary: "切替え先の項目",
      };
      let resolveWrite:
        | ((entry: CodexEntryWriteResult | undefined) => void)
        | undefined;
      mockUpdateCodexEntry.mockImplementationOnce(
        () =>
          new Promise<CodexEntryWriteResult | undefined>((resolve) => {
            resolveWrite = resolve;
          }),
      );
      useProjectStore.setState({ currentProjectId: "project-a" });
      useCodexStore.setState({
        entries: [before],
        selectedEntry: before,
        completionTargets: [completionTarget(before)],
      });

      const save = useCodexStore
        .getState()
        .updateText("codex-1", { notes: "保存する注記" }, { baseVersion: 3 });
      await vi.waitFor(() =>
        expect(mockUpdateCodexEntry).toHaveBeenCalledOnce(),
      );

      useProjectStore.setState({ currentProjectId: "project-b" });
      useCodexStore.setState({
        entries: [otherProjectEntry],
        selectedEntry: null,
        completionTargets: [completionTarget(otherProjectEntry)],
      });
      resolveWrite?.({ ...before, notes: "保存する注記", version: 4 });

      await save;
      expect(useCodexStore.getState().entries).toEqual([otherProjectEntry]);
      expect(useCodexStore.getState().selectedEntry).toBeNull();
      expect(useCodexStore.getState().completionTargets).toEqual([
        completionTarget(otherProjectEntry),
      ]);
    });

    it("作品を切り替えた後に届いた取り消しの応答を、今の作品の一覧・選択に入れない", async () => {
      const before = { ...mockEntry, projectId: "project-a", version: 3 };
      const saved = { ...before, summary: "保存した要約", version: 4 };
      const otherProjectEntry = {
        ...mockEntry2,
        projectId: "project-b",
        summary: "切替え先の項目",
      };
      useProjectStore.setState({ currentProjectId: "project-a" });
      mockUpdateCodexEntry.mockResolvedValueOnce(saved);
      useCodexStore.setState({
        entries: [before],
        selectedEntry: before,
        completionTargets: [completionTarget(before)],
      });
      await useCodexStore
        .getState()
        .update("codex-1", { summary: "保存した要約" }, { baseVersion: 3 });

      let resolveUndo:
        | ((entry: CodexEntryWriteResult | undefined) => void)
        | undefined;
      mockUpdateCodexEntry.mockImplementationOnce(
        () =>
          new Promise<CodexEntryWriteResult | undefined>((resolve) => {
            resolveUndo = resolve;
          }),
      );
      const undo = useGlobalHistoryStore.getState().undo();
      await vi.waitFor(() =>
        expect(mockUpdateCodexEntry).toHaveBeenCalledTimes(2),
      );

      useProjectStore.setState({ currentProjectId: "project-b" });
      useCodexStore.setState({
        entries: [otherProjectEntry],
        selectedEntry: null,
        completionTargets: [completionTarget(otherProjectEntry)],
      });
      resolveUndo?.({ ...before, version: 5 });

      await undo;
      expect(useCodexStore.getState().entries).toEqual([otherProjectEntry]);
      expect(useCodexStore.getState().selectedEntry).toBeNull();
      expect(useCodexStore.getState().completionTargets).toEqual([
        completionTarget(otherProjectEntry),
      ]);
    });

    it("作品を A→B→A と戻った後に届いた保存の応答は、A の今の一覧・選択に入る", async () => {
      const before = { ...mockEntry, projectId: "project-a", version: 3 };
      const saved = { ...before, summary: "保存後の要約", version: 4 };
      const otherProjectEntry = {
        ...mockEntry2,
        projectId: "project-b",
        summary: "切替え先の項目",
      };
      let resolveWrite:
        | ((entry: CodexEntryWriteResult | undefined) => void)
        | undefined;
      mockUpdateCodexEntry.mockImplementationOnce(
        () =>
          new Promise<CodexEntryWriteResult | undefined>((resolve) => {
            resolveWrite = resolve;
          }),
      );
      useProjectStore.setState({ currentProjectId: "project-a" });
      useCodexStore.setState({
        entries: [before],
        selectedEntry: before,
        completionTargets: [completionTarget(before)],
      });
      const save = useCodexStore
        .getState()
        .update("codex-1", { summary: "保存後の要約" }, { baseVersion: 3 });
      await vi.waitFor(() =>
        expect(mockUpdateCodexEntry).toHaveBeenCalledOnce(),
      );

      useProjectStore.setState({ currentProjectId: "project-b" });
      useCodexStore.setState({
        entries: [otherProjectEntry],
        selectedEntry: null,
        completionTargets: [completionTarget(otherProjectEntry)],
      });
      // A へ戻った後の画面は、保存前の行のまま。応答が届けば、その値が入る。
      useProjectStore.setState({ currentProjectId: "project-a" });
      useCodexStore.setState({
        entries: [before],
        selectedEntry: before,
        completionTargets: [completionTarget(before)],
      });
      resolveWrite?.(saved);
      await save;

      expect(useCodexStore.getState().entries).toEqual([saved]);
      expect(useCodexStore.getState().selectedEntry).toEqual(saved);
      expect(useCodexStore.getState().completionTargets).toEqual([
        completionTarget(saved),
      ]);
    });

    it("calls updateCodexEntry with the given data", async () => {
      useCodexStore.setState({ entries: [mockEntry] });
      const updated = { ...mockEntry, name: "アリス改" };
      mockUpdateCodexEntry.mockResolvedValue(updated);

      await useCodexStore.getState().update("codex-1", { name: "アリス改" });

      expect(mockUpdateCodexEntry).toHaveBeenCalledWith(
        "default-project",
        "codex-1",
        {
          name: "アリス改",
        },
        { baseVersion: mockEntry.version },
      );
    });

    it("optimistically updates entries in store without reloading", async () => {
      useCodexStore.setState({
        entries: [mockEntry],
        completionTargets: [completionTarget(mockEntry)],
      });
      const updated = { ...mockEntry, name: "アリス改" };
      mockUpdateCodexEntry.mockResolvedValue(updated);

      await useCodexStore.getState().update("codex-1", { name: "アリス改" });

      expect(useCodexStore.getState().entries[0].name).toBe("アリス改");
      expect(useCodexStore.getState().completionTargets[0].name).toBe(
        "アリス改",
      );
      expect(mockListCodexEntries).not.toHaveBeenCalled();
    });

    it("uses an editor session baseVersion and returns the persisted version", async () => {
      const before = { ...mockEntry, version: 4 };
      const updated = { ...before, name: "アリス改", version: 5 };
      useCodexStore.setState({ entries: [before] });
      mockUpdateCodexEntry.mockResolvedValue(updated);

      await expect(
        useCodexStore
          .getState()
          .update("codex-1", { name: "アリス改" }, { baseVersion: 4 }),
      ).resolves.toEqual({ persisted: true, version: 5 });

      expect(mockUpdateCodexEntry).toHaveBeenCalledWith(
        "default-project",
        "codex-1",
        { name: "アリス改" },
        { baseVersion: 4 },
      );
    });

    it("returns non-persisted for an editor session OCC conflict", async () => {
      const before = { ...mockEntry, version: 4 };
      useCodexStore.setState({ entries: [before] });
      const conflictHandler = vi.fn();
      setCodexEditConflictHandler(conflictHandler);
      const { CodexVersionConflictError } = await import("./occ");
      mockUpdateCodexEntry.mockRejectedValue(
        new CodexVersionConflictError("codex-1"),
      );

      await expect(
        useCodexStore
          .getState()
          .update("codex-1", { name: "競合" }, { baseVersion: 4 }),
      ).resolves.toEqual({ persisted: false });
      expect(conflictHandler).toHaveBeenCalledWith("codex-1");
    });

    it("returns the original error as cause and shows one sticky quarantine toast", async () => {
      const { toast } = await import("sonner");
      const toastSpy = vi.spyOn(toast, "error").mockImplementation(() => 0);
      try {
        useCodexStore.setState({ entries: [{ ...mockEntry, version: 4 }] });
        const quarantined = Object.assign(
          new Error("WORKSPACE_QUARANTINED: fenced"),
          { code: "WORKSPACE_QUARANTINED" },
        );
        mockUpdateCodexEntry.mockRejectedValueOnce(quarantined);

        const outcome = await useCodexStore
          .getState()
          .update("codex-1", { name: "x" }, { baseVersion: 4 });
        expect(outcome).toEqual({ persisted: false, cause: quarantined });
        expect(toastSpy).toHaveBeenCalledTimes(1);
        expect(toastSpy).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ id: "autosave-workspace-quarantined" }),
        );

        // A non-quarantine failure keeps the generic toast and carries its cause.
        toastSpy.mockClear();
        const boom = new Error("boom");
        mockUpdateCodexEntry.mockRejectedValueOnce(boom);
        await expect(
          useCodexStore
            .getState()
            .update("codex-1", { name: "y" }, { baseVersion: 4 }),
        ).resolves.toEqual({ persisted: false, cause: boom });
        expect(toastSpy).toHaveBeenCalledTimes(1);
        expect(toastSpy).toHaveBeenCalledWith(expect.any(String));
      } finally {
        toastSpy.mockRestore();
      }
    });

    it("updateText also returns the original error as cause (quarantine and others)", async () => {
      const { toast } = await import("sonner");
      const toastSpy = vi.spyOn(toast, "error").mockImplementation(() => 0);
      try {
        useCodexStore.setState({ entries: [{ ...mockEntry, version: 4 }] });
        const quarantined = Object.assign(
          new Error("WORKSPACE_QUARANTINED: fenced"),
          { code: "WORKSPACE_QUARANTINED" },
        );
        mockUpdateCodexEntry.mockRejectedValueOnce(quarantined);
        await expect(
          useCodexStore
            .getState()
            .updateText("codex-1", { notes: "n" }, { baseVersion: 4 }),
        ).resolves.toEqual({ persisted: false, cause: quarantined });
        expect(toastSpy).toHaveBeenCalledTimes(1);
        expect(toastSpy).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ id: "autosave-workspace-quarantined" }),
        );

        toastSpy.mockClear();
        const boom = new Error("boom");
        mockUpdateCodexEntry.mockRejectedValueOnce(boom);
        await expect(
          useCodexStore
            .getState()
            .updateText("codex-1", { notes: "m" }, { baseVersion: 4 }),
        ).resolves.toEqual({ persisted: false, cause: boom });
        expect(toastSpy).toHaveBeenCalledWith(expect.any(String));
      } finally {
        toastSpy.mockRestore();
      }
    });

    it("keeps a filtered-out selected entry current after a structural edit", async () => {
      useCodexStore.setState({
        entries: [],
        selectedEntry: { ...mockEntry, version: 8 },
      });
      const updated = { ...mockEntry, type: "location", version: 9 };
      mockUpdateCodexEntry.mockResolvedValue(updated);

      await useCodexStore.getState().update("codex-1", { type: "location" });

      expect(mockUpdateCodexEntry.mock.lastCall?.[3]).toEqual({
        baseVersion: 8,
      });
      expect(useCodexStore.getState().entries).toEqual([]);
      expect(useCodexStore.getState().selectedEntry).toEqual(updated);
    });

    it("読みの更新を全プロジェクト用の照合 target に反映する", async () => {
      useCodexStore.setState({
        entries: [mockEntry],
        completionTargets: [completionTarget(mockEntry)],
      });
      const readings = '{"アリス":["ありす"]}';
      mockUpdateCodexEntry.mockResolvedValue({ ...mockEntry, readings });

      await useCodexStore.getState().update("codex-1", { readings });

      expect(useCodexStore.getState().completionTargets[0].readings).toBe(
        readings,
      );
    });

    it("基本設定の露出モードだけを変更しても作品全体の補完候補に反映する", async () => {
      useCodexStore.setState({
        completionTargets: [completionTarget(mockEntry)],
        selectedEntry: mockEntry,
      });
      const updated = { ...mockEntry, contextMode: "hidden" };
      mockUpdateCodexEntry.mockResolvedValue(updated);

      await useCodexStore
        .getState()
        .update("codex-1", { contextMode: "hidden" });

      expect(mockUpdateCodexEntry).toHaveBeenCalledWith(
        "default-project",
        "codex-1",
        {
          contextMode: "hidden",
        },
        { baseVersion: mockEntry.version },
      );
      expect(useCodexStore.getState().completionTargets[0]).toHaveProperty(
        "contextMode",
        "hidden",
      );
    });

    it("supports updating content field", async () => {
      useCodexStore.setState({ entries: [mockEntry] });
      const updated = { ...mockEntry, content: '{"type":"doc","content":[]}' };
      mockUpdateCodexEntry.mockResolvedValue(updated);

      await useCodexStore.getState().update("codex-1", {
        content: '{"type":"doc","content":[]}',
      });

      expect(mockUpdateCodexEntry).toHaveBeenCalledWith(
        "default-project",
        "codex-1",
        {
          content: '{"type":"doc","content":[]}',
        },
        { baseVersion: mockEntry.version },
      );
    });

    it("supports updating aliases field", async () => {
      useCodexStore.setState({ entries: [mockEntry] });
      const updated = { ...mockEntry, aliases: '["エララ","the apprentice"]' };
      mockUpdateCodexEntry.mockResolvedValue(updated);

      await useCodexStore
        .getState()
        .update("codex-1", { aliases: '["エララ","the apprentice"]' });

      expect(mockUpdateCodexEntry).toHaveBeenCalledWith(
        "default-project",
        "codex-1",
        {
          aliases: '["エララ","the apprentice"]',
        },
        { baseVersion: mockEntry.version },
      );
    });
  });

  const saveEntry = useCodexStore.getState().saveTypeAndSummary;
  const locationEdit = { type: "location", summary: "新しい要約" };

  describe("saveTypeAndSummary", () => {
    afterEach(() => mockUpdateCodexEntry.mockReset());

    it("一覧でなく seen との差分をその版で書き、Undo で seen の値に戻す", async () => {
      const seen = { version: 3, type: "location", summary: null };
      const edits = { type: mockEntry.type, summary: "主人公" };
      useCodexStore.setState({ entries: [mockEntry] });
      mockUpdateCodexEntry
        .mockResolvedValueOnce({ ...mockEntry, version: 4 })
        .mockResolvedValueOnce({ ...mockEntry, ...seen, version: 5 });

      await saveEntry(mockEntry.id, edits, seen);
      expect(mockUpdateCodexEntry).toHaveBeenCalledWith(
        "default-project",
        mockEntry.id,
        edits,
        { baseVersion: 3, preexistingDraft: true },
      );
      await useGlobalHistoryStore.getState().undo();
      expect(mockUpdateCodexEntry).toHaveBeenLastCalledWith(
        "default-project",
        mockEntry.id,
        { type: "location", summary: null },
        expect.objectContaining({ baseVersion: 4 }),
      );
    });

    it.each([
      { type: "location", summary: "新要約" },
      { type: "location" },
      { summary: "新要約" },
    ])(
      "読み直した行が先の版なら書いた版と送った値を返す: %o",
      async (edits) => {
        const seen = { version: 3, type: "character", summary: "旧要約" };
        mockUpdateCodexEntry.mockResolvedValueOnce(
          attachWrittenVersion({ ...mockEntry, version: 5 }, 4),
        );
        await expect(saveEntry(mockEntry.id, edits, seen)).resolves.toEqual({
          status: "saved",
          seen: { ...seen, ...edits, version: 4 },
        });
        expect(mockUpdateCodexEntry.mock.calls[0][2]).toStrictEqual(edits);
      },
    );

    it("変更なしなら書かず、未ライセンスなら failed を返す", async () => {
      const seen = { version: 3, type: "character", summary: null };
      await expect(
        saveEntry(mockEntry.id, { type: seen.type, summary: "" }, seen),
      ).resolves.toEqual({ status: "saved", seen });
      mockBlockIfUnlicensed.mockReturnValueOnce(true);
      await expect(
        saveEntry(mockEntry.id, { type: "location" }, seen),
      ).resolves.toEqual({ status: "failed" });
      expect(mockGetCodexEntry).not.toHaveBeenCalled();
      expect(mockUpdateCodexEntry).not.toHaveBeenCalled();
    });

    const markedSummary = (source: string) =>
      JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "甲乙",
                marks: [{ type: "authorship", attrs: { source } }],
              },
            ],
          },
        ],
      });
    const latestRow = {
      ...mockEntry,
      version: 5,
      summary: markedSummary("ai"),
    };

    it.each([
      [pmDoc("文D"), pmDoc("文D"), true],
      [markedSummary("ai"), pmDoc("文D"), true],
      [
        markedSummary("ai").replace("甲乙", "文D"),
        summaryDocFromPlain("文D"),
        true,
      ],
      [pmDoc("文D"), "文D", false],
    ] as const)(
      "平文の入力は概要の表示と比べる（%#）",
      async (stored, summary, changed) => {
        const seen = { ...mockEntry, summary: stored };
        mockUpdateCodexEntry.mockResolvedValueOnce({
          ...seen,
          summary,
          version: 2,
        });
        await saveEntry(mockEntry.id, { summary }, seen);
        expect(mockUpdateCodexEntry).toHaveBeenCalledTimes(changed ? 1 : 0);
        if (changed) {
          const [, , data, options] = mockUpdateCodexEntry.mock.calls[0];
          expect(data).toEqual({ summary });
          expect(options).not.toHaveProperty("summaryForm");
        }
      },
    );

    it("保持では、本文が同じで出典の印だけが違う文書の概要も書く", async () => {
      const summary = markedSummary("human");
      mockGetCodexEntry.mockResolvedValueOnce(latestRow);
      mockUpdateCodexEntry.mockResolvedValueOnce({
        ...latestRow,
        summary,
        version: 6,
      });
      await saveEntry(mockEntry.id, { summary }, latestRow, true);
      expect(mockUpdateCodexEntry).toHaveBeenCalledWith(
        "default-project",
        mockEntry.id,
        { summary },
        { baseVersion: 5, preexistingDraft: true },
      );
    });

    it("保持では、平文だけの下書きが保存先と同じ本文なら、印の違いと見ずに書かない", async () => {
      mockGetCodexEntry.mockResolvedValueOnce(latestRow);
      const { version, type, summary } = latestRow;
      await expect(
        saveEntry(mockEntry.id, { summary: "甲乙" }, latestRow, true),
      ).resolves.toEqual({
        status: "saved",
        seen: { version, type, summary },
      });
      expect(mockUpdateCodexEntry).not.toHaveBeenCalled();
    });

    it("type と summary を単一 OCC 更新し、全キャッシュ・履歴・summary diff を同期する", async () => {
      const before = { ...mockEntry, version: 7, summary: "古い要約" };
      const updated = {
        ...before,
        type: "location" as const,
        summary: "新しい要約",
        version: 8,
      };
      useCodexStore.setState({
        entries: [before],
        selectedEntry: before,
        completionTargets: [completionTarget(before)],
      });
      mockUpdateCodexEntry.mockResolvedValueOnce(updated);

      const save = saveEntry("codex-1", locationEdit, before);
      await expect(save).resolves.toEqual({
        status: "saved",
        seen: { version: 8, type: "location", summary: "新しい要約" },
      });

      expect(mockUpdateCodexEntry).toHaveBeenCalledTimes(1);
      expect(mockUpdateCodexEntry).toHaveBeenCalledWith(
        "default-project",
        "codex-1",
        { type: "location", summary: "新しい要約" },
        { baseVersion: 7, preexistingDraft: true },
      );
      expect(useCodexStore.getState().entries[0]).toEqual(updated);
      expect(useCodexStore.getState().selectedEntry).toEqual(updated);
      expect(useCodexStore.getState().completionTargets[0].type).toBe(
        "location",
      );
      expect(useGlobalHistoryStore.getState().past).toHaveLength(1);

      expect(findCodexUpdateEvent()).toBeFalsy();
    });

    it("undo と redo でも entries・selectedEntry・completionTargets を同期する", async () => {
      const before = { ...mockEntry, version: 3, summary: "古い要約" };
      const updated = {
        ...before,
        type: "location" as const,
        summary: "新しい要約",
        version: 4,
      };
      const restored = { ...before, version: 5 };
      const reapplied = { ...updated, version: 6 };
      useCodexStore.setState({
        entries: [before],
        selectedEntry: before,
        completionTargets: [completionTarget(before)],
      });
      mockUpdateCodexEntry
        .mockResolvedValueOnce(updated)
        .mockResolvedValueOnce(restored)
        .mockResolvedValueOnce(reapplied);

      await saveEntry("codex-1", locationEdit, before);
      await useGlobalHistoryStore.getState().undo();

      expect(useCodexStore.getState().entries[0]).toEqual(restored);
      expect(useCodexStore.getState().selectedEntry).toEqual(restored);
      expect(useCodexStore.getState().completionTargets[0].type).toBe(
        "character",
      );

      await useGlobalHistoryStore.getState().redo();

      expect(useCodexStore.getState().entries[0]).toEqual(reapplied);
      expect(useCodexStore.getState().selectedEntry).toEqual(reapplied);
      expect(useCodexStore.getState().completionTargets[0].type).toBe(
        "location",
      );
    });

    it("遅延保存中に project が切り替わっても新 project の store・履歴・timelapse を汚染しない", async () => {
      const before = {
        ...mockEntry,
        projectId: "default-project",
        version: 7,
        summary: "旧 project の要約",
      };
      const updated = {
        ...before,
        type: "location" as const,
        summary: "保存済みの要約",
        version: 8,
      };
      const currentProjectEntry = {
        ...mockEntry,
        projectId: "project-b",
        summary: "新 project の要約",
      };
      let resolveWrite:
        | ((entry: CodexEntryWriteResult | undefined) => void)
        | undefined;
      mockUpdateCodexEntry.mockImplementationOnce(
        () =>
          new Promise<CodexEntryWriteResult | undefined>((resolve) => {
            resolveWrite = resolve;
          }),
      );
      useCodexStore.setState({
        entries: [before],
        selectedEntry: before,
        completionTargets: [completionTarget(before)],
      });

      const edits = { type: "location", summary: "保存済みの要約" };
      const save = saveEntry("codex-1", edits, before);
      await vi.waitFor(() =>
        expect(mockUpdateCodexEntry).toHaveBeenCalledOnce(),
      );

      useProjectStore.setState({ currentProjectId: "project-b" });
      useCodexStore.setState({
        entries: [currentProjectEntry],
        selectedEntry: currentProjectEntry,
        completionTargets: [completionTarget(currentProjectEntry)],
      });
      resolveWrite?.(updated);

      await expect(save).resolves.toEqual({
        status: "saved",
        seen: { version: 8, type: "location", summary: "保存済みの要約" },
      });
      expect(useCodexStore.getState().entries).toEqual([currentProjectEntry]);
      expect(useCodexStore.getState().selectedEntry).toEqual(
        currentProjectEntry,
      );
      expect(useCodexStore.getState().completionTargets).toEqual([
        completionTarget(currentProjectEntry),
      ]);
      expect(useGlobalHistoryStore.getState().past).toEqual([]);
      expect(findCodexUpdateEvent()).toBeFalsy();
    });

    it("captured project の undo・redo は永続化しても別 project の renderer を同期しない", async () => {
      const before = {
        ...mockEntry,
        projectId: "project-a",
        version: 3,
        summary: "旧要約",
      };
      const updated = {
        ...before,
        type: "location" as const,
        summary: "新要約",
        version: 4,
      };
      const restored = { ...before, version: 5 };
      const reapplied = { ...updated, version: 6 };
      const currentProjectEntry = {
        ...mockEntry,
        projectId: "project-b",
        summary: "project-b の要約",
      };
      useProjectStore.setState({ currentProjectId: "project-a" });
      useCodexStore.setState({
        entries: [before],
        selectedEntry: before,
        completionTargets: [completionTarget(before)],
      });
      mockUpdateCodexEntry
        .mockResolvedValueOnce(updated)
        .mockResolvedValueOnce(restored)
        .mockResolvedValueOnce(reapplied);

      const edits = { type: "location", summary: "新要約" };
      await saveEntry("codex-1", edits, before);
      const command = useGlobalHistoryStore.getState().past.at(-1);
      expect(command).toBeDefined();

      useProjectStore.setState({ currentProjectId: "project-b" });
      useCodexStore.setState({
        entries: [currentProjectEntry],
        selectedEntry: currentProjectEntry,
        completionTargets: [completionTarget(currentProjectEntry)],
      });

      await command!.undo();
      await command!.redo();

      expect(mockUpdateCodexEntry).toHaveBeenNthCalledWith(
        2,
        "project-a",
        "codex-1",
        { type: "character", summary: "旧要約" },
        {
          baseVersion: 4,
          writeContext: expect.objectContaining({
            origin: "undo",
            originalTransactionId: "maintenance-transaction-test",
            undoJournalId: "undo-journal-test",
          }),
        },
      );
      expect(mockUpdateCodexEntry).toHaveBeenNthCalledWith(
        3,
        "project-a",
        "codex-1",
        { type: "location", summary: "新要約" },
        {
          baseVersion: 5,
          writeContext: expect.objectContaining({
            origin: "redo",
            originalTransactionId: "maintenance-transaction-test",
            undoJournalId: "undo-journal-test",
          }),
        },
      );
      expect(useCodexStore.getState().entries).toEqual([currentProjectEntry]);
      expect(useCodexStore.getState().selectedEntry).toEqual(
        currentProjectEntry,
      );
      expect(useCodexStore.getState().completionTargets).toEqual([
        completionTarget(currentProjectEntry),
      ]);
    });

    it("同一 project id でも遅延保存中に workspace が切り替われば新 workspace を汚染しない", async () => {
      const before = {
        ...mockEntry,
        projectId: "default-project",
        version: 7,
        summary: "旧 workspace の要約",
      };
      const updated = {
        ...before,
        summary: "旧 workspace へ保存済み",
        version: 8,
      };
      const currentWorkspaceEntry = {
        ...mockEntry,
        projectId: "default-project",
        summary: "新 workspace の要約",
      };
      let resolveWrite:
        | ((entry: CodexEntryWriteResult | undefined) => void)
        | undefined;
      setCurrentWorkspaceIdentity({
        path: "/workspace/a.sqlite",
        openRevision: 1,
      });
      mockUpdateCodexEntry.mockImplementationOnce(
        () =>
          new Promise<CodexEntryWriteResult | undefined>((resolve) => {
            resolveWrite = resolve;
          }),
      );
      useCodexStore.setState({
        entries: [before],
        selectedEntry: before,
        completionTargets: [completionTarget(before)],
      });

      const edits = { type: "character", summary: "旧 workspace へ保存済み" };
      const save = saveEntry("codex-1", edits, before);
      await vi.waitFor(() =>
        expect(mockUpdateCodexEntry).toHaveBeenCalledOnce(),
      );

      setCurrentWorkspaceIdentity({
        path: "/workspace/b.sqlite",
        openRevision: 2,
      });
      useCodexStore.setState({
        entries: [currentWorkspaceEntry],
        selectedEntry: currentWorkspaceEntry,
        completionTargets: [completionTarget(currentWorkspaceEntry)],
      });
      resolveWrite?.(updated);

      await expect(save).resolves.toEqual({
        status: "saved",
        seen: { version: 8, ...edits },
      });
      expect(useCodexStore.getState().entries).toEqual([currentWorkspaceEntry]);
      expect(useCodexStore.getState().selectedEntry).toEqual(
        currentWorkspaceEntry,
      );
      expect(useCodexStore.getState().completionTargets).toEqual([
        completionTarget(currentWorkspaceEntry),
      ]);
      expect(useGlobalHistoryStore.getState().past).toEqual([]);
      expect(findCodexUpdateEvent()).toBeFalsy();
    });

    it("OCC 競合時は conflict を返し、store・履歴・timelapse を変更しない", async () => {
      const before = { ...mockEntry, version: 5 };
      const conflictHandler = vi.fn();
      setCodexEditConflictHandler(conflictHandler);
      useCodexStore.setState({
        entries: [before],
        selectedEntry: before,
        completionTargets: [completionTarget(before)],
      });
      const { CodexVersionConflictError } = await import("./occ");
      mockUpdateCodexEntry.mockRejectedValueOnce(
        new CodexVersionConflictError("codex-1"),
      );

      const edits = { type: "location", summary: "競合する要約" };
      await expect(saveEntry("codex-1", edits, before)).resolves.toEqual({
        status: "conflict",
      });

      expect(conflictHandler).not.toHaveBeenCalled();
      expect(useCodexStore.getState().entries).toEqual([before]);
      expect(useCodexStore.getState().selectedEntry).toEqual(before);
      expect(useCodexStore.getState().completionTargets).toEqual([
        completionTarget(before),
      ]);
      expect(useGlobalHistoryStore.getState().past).toEqual([]);
      expect(findCodexUpdateEvent()).toBeFalsy();
    });

    it("通常エラーと行不在は failed を返し、副作用を記録しない", async () => {
      useCodexStore.setState({
        entries: [mockEntry],
        selectedEntry: mockEntry,
      });
      mockUpdateCodexEntry.mockRejectedValueOnce(new Error("write failed"));
      const edits = { type: "location", summary: "保存されない要約" };
      await expect(saveEntry("codex-1", edits, mockEntry)).resolves.toEqual({
        status: "failed",
      });
      expect(useGlobalHistoryStore.getState().past).toEqual([]);
      expect(findCodexUpdateEvent()).toBeFalsy();

      vi.clearAllMocks();
      mockUpdateCodexEntry.mockResolvedValueOnce(undefined);
      await expect(saveEntry("codex-1", edits, mockEntry)).resolves.toEqual({
        status: "failed",
      });
      expect(useGlobalHistoryStore.getState().past).toEqual([]);
      expect(findCodexUpdateEvent()).toBeFalsy();
    });
  });

  describe("Undo と Redo は、書込みの直後に入った外の変更を戻さない", () => {
    // 実物の API は書いた後に行を読み直すので、返る行は外の変更を含みうる。
    // 書込みが作った版は、別に添えて返す。
    let row: CodexEntryWriteResult;
    let afterWrite: (() => void) | null = null;

    const hideOutside = () => {
      row = { ...row, contextMode: "hidden", version: row.version + 1 };
    };
    const editOutside = () => {
      row = { ...row, summary: "外の要約", version: row.version + 1 };
    };
    const replay = (direction: "undo" | "redo") =>
      useGlobalHistoryStore.getState()[direction]();

    beforeEach(() => {
      row = { ...mockEntry, version: 3, summary: "古い要約" };
      afterWrite = null;
      useCodexStore.setState({
        entries: [row],
        selectedEntry: row,
        completionTargets: [completionTarget(row)],
      });
      mockUpdateCodexEntry.mockImplementation(
        async (_projectId, _id, data, opts) => {
          if (
            opts?.baseVersion !== undefined &&
            opts.baseVersion !== row.version
          ) {
            throw new CodexVersionConflictError("codex-1");
          }
          row = { ...row, ...data, version: row.version + 1 } as typeof row;
          const written = row.version;
          afterWrite?.();
          afterWrite = null;
          return attachWrittenVersion({ ...row }, written);
        },
      );
    });

    afterEach(() => mockUpdateCodexEntry.mockReset());

    it("AI への出し方：直後に hidden になった項目を、Undo が戻さない", async () => {
      afterWrite = hideOutside;
      await useCodexStore
        .getState()
        .update("codex-1", { contextMode: "always" });
      await replay("undo");
      expect(row.contextMode).toBe("hidden");
    });

    it("AI への出し方：Undo の直後に hidden になった項目を、Redo が戻さない", async () => {
      await useCodexStore
        .getState()
        .update("codex-1", { contextMode: "always" });
      afterWrite = hideOutside;
      await replay("undo");
      await replay("redo");
      expect(row.contextMode).toBe("hidden");
    });

    it("種類と要約：直後の外の要約を、Undo が戻さない", async () => {
      afterWrite = editOutside;
      await saveEntry("codex-1", locationEdit, row);
      await replay("undo");
      expect(row.summary).toBe("外の要約");
    });

    it("種類と要約：Undo の直後の外の要約を、Redo が戻さない", async () => {
      await saveEntry("codex-1", locationEdit, row);
      afterWrite = editOutside;
      await replay("undo");
      await replay("redo");
      expect(row.summary).toBe("外の要約");
    });

    it("間に何も無ければ Undo と Redo は通る", async () => {
      await useCodexStore
        .getState()
        .update("codex-1", { contextMode: "always" });
      await replay("undo");
      expect(row.contextMode).toBe("mentioned");
      await replay("redo");
      expect(row.contextMode).toBe("always");
    });
  });

  describe("項目の削除の取消し", () => {
    // 削除を通った項目 ID は、この起動中ずっと版の対応を使わない（historyVersionLink）。
    // 後の節と ID を分けて、他の試験の版の照合を汚さない。
    const orderEntry = { ...mockEntry, id: "codex-order-1" };

    beforeEach(() => {
      useCodexStore.setState({
        entries: [orderEntry],
        selectedEntry: orderEntry,
        completionTargets: [completionTarget(orderEntry)],
      });
      mockDeleteCodexEntry.mockResolvedValue(TEST_WRITE_RECEIPT);
      mockListCodexEntries.mockResolvedValue([]);
    });

    afterEach(() => {
      mockCreateCodexEntry.mockReset();
      mockDeleteCodexEntry.mockReset();
      mockListCodexEntries.mockReset();
    });

    it("creates the entry before releasing the pending trash record", async () => {
      await useCodexStore.getState().remove("codex-order-1");

      let finishCreate!: (result: CodexEntryWriteResult) => void;
      mockCreateCodexEntry.mockImplementationOnce(
        () =>
          new Promise<CodexEntryWriteResult>((resolve) => {
            finishCreate = resolve;
          }),
      );
      const undo = useGlobalHistoryStore.getState().undo();
      await vi.waitFor(() => expect(mockCreateCodexEntry).toHaveBeenCalled());
      expect(mockCancelPendingTrash).not.toHaveBeenCalled();

      finishCreate(attachWrittenVersion({ ...orderEntry, version: 1 }, 1));
      await undo;
      expect(mockCancelPendingTrash).toHaveBeenCalledTimes(1);
      expect(order(mockCancelPendingTrash)).toBeGreaterThan(
        order(mockCreateCodexEntry),
      );
    });
  });

  describe("項目の更新履歴の版照合", () => {
    let row: CodexEntryWriteResult | undefined;
    let afterWrite: (() => void) | null;
    let omitWrittenVersion: boolean;
    let incarnation: number;

    const replay = (direction: "undo" | "redo") =>
      useGlobalHistoryStore.getState()[direction]();

    beforeEach(() => {
      row = { ...mockEntry, version: 3, summary: "古い要約" };
      afterWrite = null;
      omitWrittenVersion = false;
      incarnation = 0;
      useCodexStore.setState({
        entries: [row],
        selectedEntry: row,
        completionTargets: [completionTarget(row)],
      });
      mockCreateCodexEntry.mockImplementation(async (data) => {
        if (row) throw new Error("entry already exists");
        row = {
          ...mockEntry,
          ...data,
          id: "codex-1",
          createdAt: `incarnation-${++incarnation}`,
          version: 1,
        };
        return attachWrittenVersion({ ...row }, row.version);
      });
      mockDeleteCodexEntry.mockImplementation(async (_projectId, id, opts) => {
        if (!row || opts?.baseVersion !== row.version) {
          throw new CodexVersionConflictError(id);
        }
        row = undefined;
        return TEST_WRITE_RECEIPT;
      });
      mockUpdateCodexEntry.mockImplementation(
        async (_projectId, id, data, opts) => {
          if (
            !row ||
            (opts?.baseVersion !== undefined &&
              opts.baseVersion !== row.version)
          ) {
            throw new CodexVersionConflictError(id);
          }
          row = { ...row, ...data, version: row.version + 1 } as typeof row;
          const written = row.version;
          afterWrite?.();
          afterWrite = null;
          return omitWrittenVersion
            ? { ...row }
            : attachWrittenVersion({ ...row }, written);
        },
      );
    });

    afterEach(() => {
      mockCreateCodexEntry.mockReset();
      mockUpdateCodexEntry.mockReset();
      mockDeleteCodexEntry.mockReset();
    });

    it("概要の null と空文字を更新履歴で区別する", async () => {
      row = { ...row!, summary: null };
      useCodexStore.setState({ entries: [row], selectedEntry: row });
      await useCodexStore.getState().update("codex-1", { summary: "" });
      await replay("undo");
      expect(row?.summary).toBeNull();
      await replay("redo");
      expect(row?.summary).toBe("");
    });

    it("A・B の取り消しとやり直しを続け、往復できる", async () => {
      await useCodexStore.getState().update("codex-1", { name: "A" });
      await useCodexStore.getState().update("codex-1", { name: "B" });
      await replay("undo");
      expect(row?.name).toBe("A");
      await replay("undo");
      expect(row?.name).toBe(mockEntry.name);
      await replay("redo");
      expect(row?.name).toBe("A");
      await replay("redo");
      expect(row?.name).toBe("B");
      await replay("undo");
      await replay("redo");
      expect(row?.name).toBe("B");
    });

    it("update と saveTypeAndSummary の連続を取り消し・やり直しできる", async () => {
      await useCodexStore.getState().update("codex-1", { name: "A" });
      await saveEntry("codex-1", { type: "location", summary: "B" }, row!);
      await replay("undo");
      expect(row).toMatchObject({
        name: "A",
        type: "character",
        summary: "古い要約",
      });
      await replay("undo");
      expect(row?.name).toBe(mockEntry.name);
      await replay("redo");
      await replay("redo");
      expect(row).toMatchObject({ name: "A", type: "location", summary: "B" });
    });

    it("取り消し後の新しい C を戻してから A も取り消せる", async () => {
      await useCodexStore.getState().update("codex-1", { name: "A" });
      await useCodexStore.getState().update("codex-1", { name: "B" });
      await replay("undo");
      await useCodexStore.getState().update("codex-1", { name: "C" });
      await replay("undo");
      expect(row?.name).toBe("A");
      await replay("undo");
      expect(row?.name).toBe(mockEntry.name);
    });

    it("A と B の間の外部更新は B の Undo 後に A の Undo を止める", async () => {
      await useCodexStore.getState().update("codex-1", { name: "A" });
      row = { ...row!, summary: "外の要約", version: row!.version + 1 };
      useCodexStore.setState({ entries: [row] });
      await useCodexStore.getState().update("codex-1", { name: "B" });
      await replay("undo");
      await replay("undo");
      expect(row).toMatchObject({ name: "A", summary: "外の要約" });
    });

    it.each(["二つ目の取り消しの前", "取り消しとやり直しの間"])(
      "外で hidden にした値を %s の競合後も残す",
      async (timing) => {
        await useCodexStore
          .getState()
          .update("codex-1", { contextMode: "always" });
        await useCodexStore.getState().update("codex-1", { name: "B" });
        if (timing === "取り消しとやり直しの間")
          afterWrite = () => {
            row = { ...row!, contextMode: "hidden", version: row!.version + 1 };
          };
        await replay("undo");
        if (timing === "二つ目の取り消しの前") {
          row = { ...row!, contextMode: "hidden", version: row!.version + 1 };
          await replay("undo");
        } else {
          await replay("redo");
        }
        expect(row?.contextMode).toBe("hidden");
      },
    );

    it("hidden を外す A は、B の Undo が版を進めた後に競合する", async () => {
      await useCodexStore
        .getState()
        .update("codex-1", { contextMode: "hidden" });
      const a = useGlobalHistoryStore.getState().past.at(-1)!;
      await useCodexStore.getState().update("codex-1", { name: "B" });

      await replay("undo");
      await expect(a.undo()).rejects.toBeInstanceOf(CodexVersionConflictError);

      expect(row).toMatchObject({ contextMode: "hidden", name: "アリス" });
    });

    it("hidden を戻した A の Redo は、別段の再生後に競合する", async () => {
      row = { ...row!, contextMode: "hidden" };
      useCodexStore.setState({ entries: [row], selectedEntry: row });
      await useCodexStore.getState().update("codex-1", { summary: "C" });
      await useCodexStore
        .getState()
        .update("codex-1", { contextMode: "mentioned" });
      const a = useGlobalHistoryStore.getState().past.at(-1)!;
      await useCodexStore.getState().update("codex-1", { name: "B" });

      await replay("undo");
      await replay("undo");
      await replay("undo");
      await replay("redo");
      await expect(a.redo()).rejects.toBeInstanceOf(CodexVersionConflictError);

      expect(row).toMatchObject({ contextMode: "hidden", name: "アリス" });
    });

    it("hidden へ戻す Undo は、名前更新の Undo 後も通る", async () => {
      row = { ...row!, contextMode: "hidden" };
      useCodexStore.setState({ entries: [row], selectedEntry: row });
      await useCodexStore
        .getState()
        .update("codex-1", { contextMode: "mentioned" });
      await useCodexStore.getState().update("codex-1", { name: "B" });

      await replay("undo");
      await replay("undo");

      expect(row).toMatchObject({ contextMode: "hidden", name: "アリス" });
    });

    it("削除中に終わった B の Undo は、同 ID の再作成へ版対応を残さない", async () => {
      await useCodexStore.getState().update("codex-1", { summary: "A" });
      const a = useGlobalHistoryStore.getState().past.at(-1)!;
      await useCodexStore.getState().update("codex-1", { name: "B" });

      let releasePhases!: (phases: unknown) => void;
      stickyKeys.mockImplementationOnce(
        () => new Promise((resolve) => (releasePhases = resolve)),
      );
      mockDeleteCodexEntry.mockImplementationOnce(async () => {
        row = undefined;
        return TEST_WRITE_RECEIPT;
      });
      mockListCodexEntries.mockResolvedValueOnce([]);
      const removing = useCodexStore.getState().remove("codex-1");
      await vi.waitFor(() =>
        expect(stickyKeys).toHaveBeenCalledWith("codex-1"),
      );

      await replay("undo");
      releasePhases([]);
      await removing;

      await useCodexStore
        .getState()
        .create({ type: "character", name: "再作成" });
      for (let version = 1; version < 6; version++) {
        row = { ...row!, version: row!.version + 1 };
      }

      await expect(a.undo()).rejects.toBeInstanceOf(CodexVersionConflictError);
      expect(row).toMatchObject({
        name: "再作成",
        summary: "主人公",
        version: 6,
      });
    });

    it("書込み版が返らない Undo の後は、次の Undo が競合する", async () => {
      await useCodexStore.getState().update("codex-1", { name: "A" });
      await useCodexStore.getState().update("codex-1", { name: "B" });
      omitWrittenVersion = true;
      await replay("undo");
      expect(row?.name).toBe("A");
      await replay("undo");
      expect(row?.name).toBe("A");
    });

    it("tagsCache を更新した段は後続の Undo と版をつながない", async () => {
      await useCodexStore
        .getState()
        .update("codex-1", { tagsCache: "A のタグ" });
      await useCodexStore.getState().update("codex-1", { name: "B" });

      await replay("undo");
      expect(row?.name).toBe("アリス");
      await replay("undo");

      expect(row?.tagsCache).toBe("A のタグ");
      expect(mockUpdateCodexEntry).toHaveBeenLastCalledWith(
        "default-project",
        "codex-1",
        { tagsCache: mockEntry.tagsCache },
        expect.objectContaining({ baseVersion: 4 }),
      );
    });

    it("Undo 応答に書込み版がない時は外の版を使って再接続しない", async () => {
      await useCodexStore
        .getState()
        .update("codex-1", { contextMode: "hidden" });
      await useCodexStore.getState().update("codex-1", { name: "B" });
      omitWrittenVersion = true;
      afterWrite = () => {
        row = { ...row!, summary: "外の保存", version: row!.version + 1 };
      };

      await replay("undo");
      await replay("redo");
      await replay("undo");
      await replay("undo");

      expect(row).toMatchObject({ contextMode: "hidden", summary: "外の保存" });
    });

    it("削除後の同 ID の作り直しには以前の版対応を使わない", async () => {
      await useCodexStore.getState().update("codex-1", { name: "A" });
      const a = useGlobalHistoryStore.getState().past.at(-1)!;
      await useCodexStore.getState().update("codex-1", { name: "B" });
      await replay("undo");

      mockDeleteCodexEntry.mockImplementationOnce(async () => {
        row = undefined;
        return TEST_WRITE_RECEIPT;
      });
      mockListCodexEntries.mockResolvedValueOnce([]);
      await useCodexStore.getState().remove("codex-1");
      expect(useGlobalHistoryStore.getState().past).toContain(a);

      await useCodexStore
        .getState()
        .create({ type: "character", name: "再作成" });
      row = { ...row!, version: row!.version + 1 };
      await expect(a.undo()).rejects.toBeInstanceOf(CodexVersionConflictError);
      expect(row).toMatchObject({ name: "再作成", version: 2 });
      expect(mockUpdateCodexEntry).toHaveBeenLastCalledWith(
        "default-project",
        "codex-1",
        { name: mockEntry.name },
        expect.objectContaining({ baseVersion: 4 }),
      );
    });

    it("履歴の消去の後に別の段が先に積まれても、前の版の対応を使わない", async () => {
      await useCodexStore.getState().update("codex-1", { name: "A" });
      await useCodexStore.getState().update("codex-1", { name: "B" });
      await replay("undo");
      useGlobalHistoryStore.getState().clear();
      useGlobalHistoryStore.getState().push({
        kind: "scenes",
        label: "別の段",
        undo: async () => {},
        redo: async () => {},
      });
      // 保存先を切り替えた先の、同じ ID の行。
      row = { ...mockEntry, version: 3, summary: "古い要約" };
      useCodexStore.setState({ entries: [row], selectedEntry: row });

      await useCodexStore.getState().update("codex-1", { name: "C" });
      await replay("undo");

      expect(mockUpdateCodexEntry).toHaveBeenLastCalledWith(
        "default-project",
        "codex-1",
        { name: mockEntry.name },
        expect.objectContaining({ baseVersion: 4 }),
      );
      expect(row).toMatchObject({ name: mockEntry.name });
    });

    it("作成後の更新を戻しても、作成の Undo は競合して項目を残す", async () => {
      row = undefined;
      useCodexStore.setState({ entries: [], selectedEntry: null });
      await useCodexStore
        .getState()
        .create({ type: "character", name: "アリス" });
      await useCodexStore.getState().update("codex-1", { name: "A" });
      await replay("undo");
      await replay("undo");
      expect(row).toMatchObject({ name: "アリス" });
    });

    it("履歴を空にした後の更新は、新しい版から取り消せる", async () => {
      await useCodexStore.getState().update("codex-1", { name: "A" });
      await replay("undo");
      useGlobalHistoryStore.getState().clear();
      await useCodexStore.getState().update("codex-1", { name: "新しい段" });
      await replay("undo");
      expect(row?.name).toBe(mockEntry.name);
      expect(mockUpdateCodexEntry).toHaveBeenLastCalledWith(
        "default-project",
        "codex-1",
        { name: mockEntry.name },
        expect.objectContaining({ baseVersion: row!.version - 1 }),
      );
    });
  });

  describe("registerRubyReading", () => {
    it("ライセンス書き込み制限中は DB を読み書きしない", async () => {
      mockBlockIfUnlicensed.mockReturnValue(true);
      mockListCodexMatchTargets.mockResolvedValue([
        completionTarget(mockEntry),
      ]);
      mockGetCodexEntry.mockResolvedValue(mockEntry);
      mockUpdateCodexEntry.mockResolvedValue({
        ...mockEntry,
        readings: '{"アリス":["ありす"]}',
      });

      await expect(
        useCodexStore
          .getState()
          .registerRubyReading("codex-1", "アリス", "ありす"),
      ).resolves.toBe(false);

      expect(mockBlockIfUnlicensed).toHaveBeenCalledTimes(1);
      expect(mockListCodexMatchTargets).not.toHaveBeenCalled();
      expect(mockGetCodexEntry).not.toHaveBeenCalled();
      expect(mockUpdateCodexEntry).not.toHaveBeenCalled();
    });

    it("DB の最新 readings にマージし、最新 version で OCC 更新する", async () => {
      const latest = {
        ...mockEntry,
        aliases: '["白兎"]',
        readings: '{"アリス":["ありす"]}',
        version: 7,
      };
      const savedReadings = '{"アリス":["ありす"],"白兎":["しろうさぎ"]}';
      mockListCodexMatchTargets.mockResolvedValue([completionTarget(latest)]);
      mockGetCodexEntry.mockResolvedValue(latest);
      mockUpdateCodexEntry.mockResolvedValue({
        ...latest,
        readings: savedReadings,
        version: 8,
      });
      useCodexStore.setState({
        entries: [mockEntry],
        completionTargets: [completionTarget(mockEntry)],
      });

      await expect(
        useCodexStore
          .getState()
          .registerRubyReading("codex-1", "白兎", "しろうさぎ"),
      ).resolves.toBe(true);

      expect(mockUpdateCodexEntry).toHaveBeenCalledWith(
        "default-project",
        "codex-1",
        { readings: savedReadings },
        {
          baseVersion: 7,
          baseSurface: {
            name: "アリス",
            aliases: '["白兎"]',
            excludedAliases: "[]",
            readings: '{"アリス":["ありす"]}',
          },
        },
      );
      expect(useCodexStore.getState().completionTargets[0].readings).toBe(
        savedReadings,
      );
    });

    it("読みの保存の応答が、切り替え後の作品の一覧・選択に入らない", async () => {
      const before = { ...mockEntry, projectId: "project-a", version: 7 };
      const otherProjectEntry = {
        ...mockEntry2,
        projectId: "project-b",
        summary: "切替え先の項目",
      };
      const saved = {
        ...before,
        readings: '{"アリス":["ありす"]}',
        version: 8,
      };
      useProjectStore.setState({ currentProjectId: "project-a" });
      mockListCodexMatchTargets.mockResolvedValue([completionTarget(before)]);
      mockGetCodexEntry.mockResolvedValue(before);
      let resolveWrite:
        | ((entry: CodexEntryWriteResult | undefined) => void)
        | undefined;
      mockUpdateCodexEntry.mockImplementationOnce(
        () =>
          new Promise<CodexEntryWriteResult | undefined>((resolve) => {
            resolveWrite = resolve;
          }),
      );
      useCodexStore.setState({
        entries: [before],
        selectedEntry: before,
        completionTargets: [completionTarget(before)],
      });

      const save = useCodexStore
        .getState()
        .registerRubyReading("codex-1", "アリス", "ありす");
      await vi.waitFor(() =>
        expect(mockUpdateCodexEntry).toHaveBeenCalledOnce(),
      );

      useProjectStore.setState({ currentProjectId: "project-b" });
      useCodexStore.setState({
        entries: [otherProjectEntry],
        selectedEntry: null,
        completionTargets: [completionTarget(otherProjectEntry)],
      });
      resolveWrite?.(saved);

      await expect(save).resolves.toBe(true);
      expect(useCodexStore.getState().entries).toEqual([otherProjectEntry]);
      expect(useCodexStore.getState().selectedEntry).toBeNull();
      expect(useCodexStore.getState().completionTargets).toEqual([
        completionTarget(otherProjectEntry),
      ]);
      expect(useGlobalHistoryStore.getState().past).toEqual([]);
    });

    it("外部更新で同じ表記に読みが保存済みなら上書きしない", async () => {
      const latest = {
        ...mockEntry,
        readings: '{"アリス":["えーあいす"]}',
        version: 4,
      };
      mockListCodexMatchTargets.mockResolvedValue([completionTarget(latest)]);
      mockGetCodexEntry.mockResolvedValue(latest);

      await expect(
        useCodexStore
          .getState()
          .registerRubyReading("codex-1", "アリス", "ありす"),
      ).resolves.toBe(false);

      expect(mockUpdateCodexEntry).not.toHaveBeenCalled();
    });

    it("OCC 競合時は外部変更を壊さず conflict handler を呼ぶ", async () => {
      const latest = { ...mockEntry, version: 5 };
      mockListCodexMatchTargets.mockResolvedValue([completionTarget(latest)]);
      mockGetCodexEntry.mockResolvedValue(latest);
      const { CodexVersionConflictError } = await import("./occ");
      mockUpdateCodexEntry.mockRejectedValue(
        new CodexVersionConflictError("codex-1"),
      );
      const conflictHandler = vi.fn();
      const { setCodexEditConflictHandler } = await import("./codexStore");
      setCodexEditConflictHandler(conflictHandler);

      await expect(
        useCodexStore
          .getState()
          .registerRubyReading("codex-1", "アリス", "ありす"),
      ).resolves.toBe(false);

      expect(conflictHandler).toHaveBeenCalledWith("codex-1");
      expect(useCodexStore.getState().completionTargets).toEqual([]);
    });
  });

  describe("remove", () => {
    it("deletes an entry and reloads", async () => {
      useCodexStore.setState({ entries: [mockEntry, mockEntry2] });
      mockDeleteCodexEntry.mockResolvedValue(undefined);
      mockListCodexEntries.mockResolvedValue([mockEntry2]);

      await useCodexStore.getState().remove("codex-1");

      expect(mockDeleteCodexEntry).toHaveBeenCalledWith(
        "default-project",
        "codex-1",
        { baseVersion: mockEntry.version, collectLinks: true },
      );
    });
  });

  describe("書込み後の読み直しを確かめられなかった時", () => {
    it("本文の保存は保存済みとして版を返し、失敗のトーストを出さない", async () => {
      const { toast } = await import("sonner");
      const toastSpy = vi.spyOn(toast, "error").mockImplementation(() => 0);
      try {
        useProjectStore.setState({ currentProjectId: "project-a" });
        useCodexStore.setState({
          entries: [mockEntry],
          selectedEntry: mockEntry,
          completionTargets: [completionTarget(mockEntry)],
        });
        mockUpdateCodexEntry.mockRejectedValueOnce(
          new CodexEntryWriteUnverifiedError("codex-1", 1, new Error("read")),
        );

        await expect(
          useCodexStore
            .getState()
            .updateText("codex-1", { notes: "注記" }, { baseVersion: 0 }),
        ).resolves.toEqual({ persisted: true, version: 1 });
        expect(toastSpy).not.toHaveBeenCalled();
        // 公開の範囲を含まない本文の保存は、AI 送信を止める印を付けない。
        expect(isEntryUnverified("codex-1")).toBe(false);
        expect(useCodexStore.getState().completionTargets[0]?.contextMode).toBe(
          mockEntry.contextMode,
        );
        expect(useCodexStore.getState().entries[0]?.version).toBe(1);
      } finally {
        toastSpy.mockRestore();
      }
    });

    it("一覧に行が無く補完の一覧だけにある時、本文の確かめの失敗で印を付ける", async () => {
      const { toast } = await import("sonner");
      const toastSpy = vi.spyOn(toast, "error").mockImplementation(() => 0);
      try {
        useProjectStore.setState({ currentProjectId: "project-a" });
        useCodexStore.setState({
          entries: [],
          selectedEntry: null,
          completionTargets: [completionTarget(mockEntry)],
        });
        mockUpdateCodexEntry.mockRejectedValueOnce(
          new CodexEntryWriteUnverifiedError("codex-1", 1, new Error("read")),
        );

        await useCodexStore
          .getState()
          .updateText("codex-1", { notes: "注記" }, { baseVersion: 0 });

        expect(isEntryUnverified("codex-1")).toBe(true);
        expect(useCodexStore.getState().completionTargets[0]?.contextMode).toBe(
          null,
        );
        expect(toastSpy).not.toHaveBeenCalled();
      } finally {
        toastSpy.mockRestore();
      }
    });

    it("一覧と選択の行のどちらかの版が合わない時、本文の確かめの失敗で印を付ける", async () => {
      const { toast } = await import("sonner");
      const toastSpy = vi.spyOn(toast, "error").mockImplementation(() => 0);
      try {
        useProjectStore.setState({ currentProjectId: "project-a" });
        useCodexStore.setState({
          entries: [mockEntry],
          selectedEntry: { ...mockEntry, version: 5 },
          completionTargets: [completionTarget(mockEntry)],
        });
        mockUpdateCodexEntry.mockRejectedValueOnce(
          new CodexEntryWriteUnverifiedError("codex-1", 1, new Error("read")),
        );

        await useCodexStore
          .getState()
          .updateText("codex-1", { notes: "注記" }, { baseVersion: 0 });

        expect(isEntryUnverified("codex-1")).toBe(true);
        expect(toastSpy).not.toHaveBeenCalled();
      } finally {
        toastSpy.mockRestore();
      }
    });

    it("種別と要約の保存は保存済みとして新しい版を返し、取り消しの履歴は登録しない", async () => {
      const { toast } = await import("sonner");
      const toastSpy = vi.spyOn(toast, "error").mockImplementation(() => 0);
      try {
        useProjectStore.setState({ currentProjectId: "project-a" });
        useCodexStore.setState({
          entries: [mockEntry],
          selectedEntry: mockEntry,
          completionTargets: [completionTarget(mockEntry)],
        });
        mockUpdateCodexEntry.mockRejectedValueOnce(
          new CodexEntryWriteUnverifiedError("codex-1", 4, new Error("read")),
        );

        const result = await useCodexStore
          .getState()
          .saveTypeAndSummary(
            "codex-1",
            { summary: "新しい要約" },
            { version: 0, type: mockEntry.type, summary: mockEntry.summary },
            false,
          );

        expect(result).toEqual({
          status: "saved",
          seen: {
            version: 4,
            type: mockEntry.type,
            summary: "新しい要約",
          },
        });
        expect(toastSpy).not.toHaveBeenCalled();
        expect(useGlobalHistoryStore.getState().past).toEqual([]);
      } finally {
        toastSpy.mockRestore();
      }
    });

    it("読みの登録は成功として返し、失敗のトーストを出さない", async () => {
      const { toast } = await import("sonner");
      const toastSpy = vi.spyOn(toast, "error").mockImplementation(() => 0);
      const announced = vi.fn();
      registerPersistedBindingHandler(
        { kind: "codex", id: "codex-1", phaseId: null },
        createEditorInstanceId("ruby-test"),
        announced,
      );
      try {
        useProjectStore.setState({ currentProjectId: "project-a" });
        mockListCodexMatchTargets.mockResolvedValue([
          completionTarget(mockEntry),
        ]);
        mockGetCodexEntry.mockResolvedValue(mockEntry);
        mockUpdateCodexEntry.mockRejectedValueOnce(
          new CodexEntryWriteUnverifiedError("codex-1", 1, new Error("read")),
        );
        useCodexStore.setState({
          entries: [mockEntry],
          completionTargets: [completionTarget(mockEntry)],
        });

        await expect(
          useCodexStore
            .getState()
            .registerRubyReading("codex-1", "アリス", "ありす"),
        ).resolves.toBe(true);
        const shown = useCodexStore.getState().entries[0];
        expect(shown.version).toBe(1);
        expect(shown.readings).not.toBe(mockEntry.readings);
        expect(toastSpy).not.toHaveBeenCalled();
        expect(useGlobalHistoryStore.getState().past).toEqual([]);
        expect(announced).toHaveBeenCalledWith(
          expect.objectContaining({ loadedVersion: 1 }),
          undefined,
          undefined,
          0,
          0,
        );
      } finally {
        toastSpy.mockRestore();
      }
    });
  });

  it.each([
    { brokenLinks: ["entryHidden"], count: 1 },
    { brokenLinks: ["phaseHidden"], count: 1 },
    { brokenLinks: ["entryHidden", "phaseHidden"], count: 1 },
    { brokenLinks: [], count: 0 },
  ] as const)(
    "取り消し時に公開範囲の補正をまとめて知らせる ($brokenLinks)",
    async ({ brokenLinks, count }) => {
      const { toast } = await import("sonner");
      const { default: i18next } = await import("@/lib/i18n");
      const warning = vi.spyOn(toast, "warning").mockImplementation(() => 0);
      try {
        useCodexStore.setState({ entries: [mockEntry] });
        mockDeleteCodexEntry.mockResolvedValueOnce(TEST_WRITE_RECEIPT);
        mockListCodexEntries.mockResolvedValue([]);
        mockCreateCodexEntry.mockResolvedValueOnce({
          ...mockEntry,
          __writeReceipt: {
            ...TEST_WRITE_RECEIPT,
            brokenLinks: [...brokenLinks],
          },
        });
        await useCodexStore.getState().remove("codex-1");
        await useGlobalHistoryStore.getState().past.at(-1)!.undo();
        expect(warning).toHaveBeenCalledTimes(count);
        if (count)
          expect(warning).toHaveBeenCalledWith(
            i18next.t("trashBin.restoredHiddenWarning"),
          );
      } finally {
        warning.mockRestore();
      }
    },
  );

  it("削除の再送で控えが読めなければ知らせて取り消しを登録しない", async () => {
    const { toast } = await import("sonner");
    const { default: i18next } = await import("@/lib/i18n");
    const error = vi.spyOn(toast, "error").mockImplementation(() => 0);
    try {
      useCodexStore.setState({ entries: [mockEntry] });
      mockDeleteCodexEntry.mockRejectedValueOnce(
        new Error("CODEX_DELETE_SNAPSHOT_UNAVAILABLE: cannot undo deletion"),
      );
      const before = useGlobalHistoryStore.getState().past.length;
      expect(await useCodexStore.getState().remove("codex-1")).toBe(false);
      expect(useGlobalHistoryStore.getState().past).toHaveLength(before);
      expect(error).toHaveBeenCalledExactlyOnceWith(
        i18next.t("codex.store.deleteSnapshotUnavailable"),
      );
    } finally {
      error.mockRestore();
    }
  });

  it("削除をやり直した時は今回の控えを取り消しに使う", async () => {
    useCodexStore.setState({ entries: [mockEntry] });
    mockCreateCodexEntry.mockResolvedValue(mockEntry);
    mockListCodexEntries.mockResolvedValue([]);
    for (const receiptId of ["first", "next"]) {
      mockDeleteCodexEntry.mockResolvedValueOnce({
        ...TEST_WRITE_RECEIPT,
        linkSnapshot: { receiptId, count: 1, unreadable: 0 },
      });
    }
    await useCodexStore.getState().remove("codex-1");
    const command = useGlobalHistoryStore.getState().past.at(-1)!;
    await command.undo();
    expect(mockCreateCodexEntry.mock.calls.at(-1)?.[1]).toMatchObject({
      linkReceiptId: "first",
    });
    await command.redo();
    expect(mockDeleteCodexEntry.mock.calls.at(-1)?.[2]).toMatchObject({
      collectLinks: true,
    });
    await command.undo();
    expect(mockCreateCodexEntry.mock.calls.at(-1)?.[1]).toMatchObject({
      linkReceiptId: "next",
    });
  });

  describe("editor stickies across history", () => {
    it("reads before a delete, restores after its undo, and re-reads before the redo", async () => {
      useCodexStore.setState({ entries: [mockEntry] });
      mockDeleteCodexEntry.mockResolvedValue(TEST_WRITE_RECEIPT);
      mockCreateCodexEntry.mockResolvedValue(mockEntry);
      mockListCodexEntries.mockResolvedValue([]);

      await useCodexStore.getState().remove("codex-1");
      expect(stickyMemory.capture).toHaveBeenCalledTimes(1);
      expect(order(stickyMemory.capture)).toBeLessThan(
        order(mockDeleteCodexEntry),
      );

      const command = useGlobalHistoryStore.getState().past.at(-1)!;
      await command.undo();
      expect(stickyMemory.restore).toHaveBeenCalledWith("codex-1");
      expect(order(stickyMemory.restore)).toBeGreaterThan(
        order(mockCreateCodexEntry),
      );

      stickyMemory.capture.mockClear();
      await command.redo();
      expect(order(stickyMemory.capture)).toBeLessThan(
        order(mockDeleteCodexEntry),
      );

      stickyMemory.restore.mockClear();
      await command.undo();
      expect(stickyMemory.restore).toHaveBeenCalledExactlyOnceWith("codex-1");
      expect(order(stickyMemory.restore)).toBeGreaterThan(
        order(mockCreateCodexEntry),
      );
    });

    it("passes the stickies read before the delete to the Trash record", async () => {
      const remembered = [
        {
          id: "sticky-1",
          documentKey: { kind: "codex", id: "codex-1", phaseId: null },
        },
      ];
      stickyMemory.captured.mockReturnValueOnce(remembered);
      useCodexStore.setState({ entries: [mockEntry] });
      mockDeleteCodexEntry.mockResolvedValue(TEST_WRITE_RECEIPT);
      mockListCodexEntries.mockResolvedValue([]);

      await useCodexStore.getState().remove("codex-1");

      expect(stickyMemory.captured).toHaveBeenLastCalledWith("codex-1");
      // 読み終える前に取り出すと、付箋が空になる。
      expect(order(stickyMemory.capture)).toBeLessThan(
        order(stickyMemory.captured),
      );
      expect(captureCodexDeletion).toHaveBeenLastCalledWith(
        expect.objectContaining({ stickies: remembered }),
      );
    });

    it("reads before a create is undone and restores after the redo", async () => {
      mockCreateCodexEntry.mockResolvedValue(mockEntry);
      mockDeleteCodexEntry.mockResolvedValue(TEST_WRITE_RECEIPT);
      await useCodexStore
        .getState()
        .create({ type: "character", name: "アリス" });
      const command = useGlobalHistoryStore.getState().past.at(-1)!;
      expect(stickyMemory.capture).not.toHaveBeenCalled();

      await command.undo();
      expect(order(stickyMemory.capture)).toBeLessThan(
        order(mockDeleteCodexEntry),
      );

      await command.redo();
      expect(stickyMemory.restore).toHaveBeenCalledWith(mockEntry.id);
      expect(order(stickyMemory.restore)).toBeGreaterThan(
        order(mockCreateCodexEntry),
      );
    });
  });

  describe("phases kept for the Trash record", () => {
    it("付箋の対象を先に調べ、削除時の段階をゴミ箱に渡す", async () => {
      const phases = [
        {
          id: "phase-1",
          entryId: mockEntry.id,
          anchorNodeId: null,
          label: "後半",
          summaryOverride: null,
          contentOverride: null,
          contextModeOverride: "hidden",
          createdAt: mockEntry.createdAt,
          updatedAt: mockEntry.updatedAt,
          version: 2,
          detailOverrides: [],
        },
      ];
      useCodexStore.setState({ entries: [mockEntry] });
      mockDeleteCodexEntry.mockResolvedValue({
        ...TEST_WRITE_RECEIPT,
        deletedPhases: phases,
      });
      mockListCodexEntries.mockResolvedValue([]);

      await useCodexStore.getState().remove("codex-1");

      expect(stickyKeys).toHaveBeenCalledWith("codex-1");
      expect(order(stickyKeys)).toBeLessThan(order(mockDeleteCodexEntry));
      expect(readCodexPhasesForTrash).not.toHaveBeenCalled();
      expect(captureCodexDeletion).toHaveBeenLastCalledWith(
        expect.objectContaining({ phases }),
      );
    });

    it("passes 'unreadable' through, so the record can restore the entry as hidden", async () => {
      useCodexStore.setState({ entries: [mockEntry] });
      mockDeleteCodexEntry.mockResolvedValue({
        ...TEST_WRITE_RECEIPT,
        deletedPhases: "unreadable",
      });
      mockListCodexEntries.mockResolvedValue([]);

      await useCodexStore.getState().remove("codex-1");

      expect(captureCodexDeletion).toHaveBeenLastCalledWith(
        expect.objectContaining({ phases: "unreadable" }),
      );
    });

    it("does not read the phases while a history replay is running", async () => {
      useGlobalHistoryStore.setState({ isReplaying: true });
      try {
        useCodexStore.setState({ entries: [mockEntry] });
        mockDeleteCodexEntry.mockResolvedValue(TEST_WRITE_RECEIPT);
        mockListCodexEntries.mockResolvedValue([]);

        await useCodexStore.getState().remove("codex-1");

        expect(stickyKeys).not.toHaveBeenCalled();
        expect(readCodexPhasesForTrash).not.toHaveBeenCalled();
        expect(captureCodexDeletion).not.toHaveBeenCalled();
      } finally {
        useGlobalHistoryStore.setState({ isReplaying: false });
      }
    });
  });

  describe("setFilterType", () => {
    it("sets filter type and reloads", async () => {
      useCodexStore.setState({ completionTargets: allCompletionTargets });
      mockListCodexEntries.mockResolvedValue([mockEntry]);

      await useCodexStore.getState().setFilterType("character");

      expect(useCodexStore.getState().filterType).toBe("character");
      expect(mockListCodexEntries).toHaveBeenCalledWith(
        "default-project",
        "character",
      );
      expect(useCodexStore.getState().completionTargets).toEqual(
        allCompletionTargets,
      );
    });

    it("clears filter when set to null", async () => {
      mockListCodexEntries.mockResolvedValue([mockEntry, mockEntry2]);

      await useCodexStore.getState().setFilterType(null);

      expect(useCodexStore.getState().filterType).toBe(null);
      expect(mockListCodexEntries).toHaveBeenCalledWith(
        "default-project",
        undefined,
      );
    });
  });

  describe("setSort", () => {
    it("sets sort order", () => {
      useCodexStore.getState().setSort("name-desc");
      expect(useCodexStore.getState().sortOrder).toBe("name-desc");
    });

    it("defaults to name-asc", () => {
      expect(useCodexStore.getState().sortOrder).toBe("name-asc");
    });

    it("supports all sort options", () => {
      for (const order of [
        "name-asc",
        "name-desc",
        "updated",
        "created",
      ] as const) {
        useCodexStore.getState().setSort(order);
        expect(useCodexStore.getState().sortOrder).toBe(order);
      }
    });
  });

  describe("updateText timelapse capture", () => {
    const baseEntry: CodexEntryWriteResult = {
      ...mockEntry,
      content: pmDoc("old body"),
      summary: "old sum",
      notes: "old notes",
    };

    it("does not duplicate the Native entry.update event in the renderer", async () => {
      useCodexStore.setState({ entries: [baseEntry] });
      mockUpdateCodexEntry.mockResolvedValue({
        ...baseEntry,
        content: pmDoc("new body"),
        summary: "new sum",
        notes: "new notes",
      });

      await useCodexStore.getState().updateText("codex-1", {
        content: pmDoc("new body"),
        summary: "new sum",
        notes: "new notes",
      });

      expect(findCodexUpdateEvent()).toBeFalsy();
    });

    it("records nothing when only notes change", async () => {
      useCodexStore.setState({ entries: [baseEntry] });
      mockUpdateCodexEntry.mockResolvedValue({
        ...baseEntry,
        notes: "new notes",
      });

      await useCodexStore
        .getState()
        .updateText("codex-1", { notes: "new notes" });

      expect(findCodexUpdateEvent()).toBeFalsy();
    });

    it("forwards a preexisting-draft permit to the Codex API", async () => {
      useCodexStore.setState({ entries: [{ ...baseEntry, version: 7 }] });
      mockUpdateCodexEntry.mockResolvedValue({
        ...baseEntry,
        content: pmDoc("new body"),
        version: 8,
      });

      const options = { baseVersion: 7, preexistingDraft: true };
      await useCodexStore
        .getState()
        .updateText("codex-1", { content: pmDoc("new body") }, options);

      expect(mockUpdateCodexEntry).toHaveBeenCalledWith(
        "default-project",
        "codex-1",
        { content: pmDoc("new body") },
        { baseVersion: 7, preexistingDraft: true },
      );
    });

    it("does not add a preexisting-draft permit to ordinary text saves", async () => {
      useCodexStore.setState({ entries: [{ ...baseEntry, version: 7 }] });
      mockUpdateCodexEntry.mockResolvedValue({
        ...baseEntry,
        notes: "new notes",
        version: 8,
      });

      await useCodexStore
        .getState()
        .updateText("codex-1", { notes: "new notes" }, { baseVersion: 7 });

      expect(mockUpdateCodexEntry).toHaveBeenCalledWith(
        "default-project",
        "codex-1",
        { notes: "new notes" },
        { baseVersion: 7 },
      );
    });

    it("records nothing when a body field is set but unchanged", async () => {
      useCodexStore.setState({ entries: [baseEntry] });
      mockUpdateCodexEntry.mockResolvedValue(baseEntry);

      await useCodexStore
        .getState()
        .updateText("codex-1", { content: pmDoc("old body") });

      expect(findCodexUpdateEvent()).toBeFalsy();
    });
  });

  describe("履歴の取消し・やり直しで書込みの応答が失われた時", () => {
    it("作成の取消しで削除が済んでいたら、画面から項目を外す", async () => {
      mockCreateCodexEntry.mockResolvedValue(mockEntry);
      mockListCodexEntries.mockResolvedValue([mockEntry]);
      await useCodexStore.getState().create({
        type: "character",
        name: mockEntry.name,
      });
      expect(useCodexStore.getState().entries.map((e) => e.id)).toContain(
        mockEntry.id,
      );

      // DB では削除済みだが、応答は失われた。読み直しは空を返す。
      mockDeleteCodexEntry.mockRejectedValueOnce(new Error("lost response"));
      mockListCodexEntries.mockResolvedValue([]);
      await useGlobalHistoryStore
        .getState()
        .undo()
        .catch(() => undefined);

      expect(useCodexStore.getState().entries.map((e) => e.id)).not.toContain(
        mockEntry.id,
      );
    });

    it("項目の削除の取消しで作成が済んでいたら、画面に項目を出す", async () => {
      useCodexStore.setState({
        entries: [mockEntry],
        selectedEntry: mockEntry,
        completionTargets: [],
      });
      mockDeleteCodexEntry.mockResolvedValue(TEST_WRITE_RECEIPT);
      mockListCodexEntries.mockResolvedValue([]);
      await useCodexStore.getState().remove(mockEntry.id);
      expect(useCodexStore.getState().entries.map((e) => e.id)).not.toContain(
        mockEntry.id,
      );

      // DB では復元済みだが、応答は失われた。読み直しは項目を返す。
      mockCreateCodexEntry.mockRejectedValueOnce(new Error("lost response"));
      mockListCodexEntries.mockResolvedValue([mockEntry]);
      await useGlobalHistoryStore
        .getState()
        .undo()
        .catch(() => undefined);

      expect(useCodexStore.getState().entries.map((e) => e.id)).toContain(
        mockEntry.id,
      );
    });

    it("作成のやり直しが一度失敗して読み直しで入った後、もう一度やり直しても項目は一つ", async () => {
      mockCreateCodexEntry.mockResolvedValue(mockEntry);
      mockListCodexEntries.mockResolvedValue([mockEntry]);
      await useCodexStore.getState().create({
        type: "character",
        name: mockEntry.name,
      });
      const command = useGlobalHistoryStore.getState().past.at(-1)!;

      mockDeleteCodexEntry.mockResolvedValueOnce(TEST_WRITE_RECEIPT);
      mockListCodexEntries.mockResolvedValue([]);
      await command.undo();

      // 1 回目のやり直し：作成は DB に入ったが応答が失われ、読み直しで項目が入る。
      mockCreateCodexEntry.mockRejectedValueOnce(new Error("lost response"));
      mockListCodexEntries.mockResolvedValue([mockEntry]);
      await command.redo().catch(() => undefined);
      expect(useCodexStore.getState().entries.map((e) => e.id)).toEqual([
        mockEntry.id,
      ]);

      // 2 回目のやり直しは成功する。同じ項目が二つにならない。
      mockCreateCodexEntry.mockResolvedValueOnce(mockEntry);
      await command.redo();
      expect(useCodexStore.getState().entries.map((e) => e.id)).toEqual([
        mockEntry.id,
      ]);
    });
  });
});
