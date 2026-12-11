import {
  getCurrentWorkspaceIdentity,
  isCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { writtenVersionOf } from "@/features/codex/writtenVersion";
import { announceOwnWrite } from "@/features/codex/announceOwnWrite";
import { create } from "zustand";
import { toast } from "sonner";
import i18next from "i18next";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { isIpcLifecycleCancellation } from "@/lib/tauri";
import { announce } from "@/lib/a11y/announcer";
import * as snippetApi from "./api";
import type { Snippet, NewSnippet } from "./api";
import { SnippetDispatchCancelled, SnippetVersionConflictError } from "./occ";
import { searchSnippets } from "./search";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import {
  cancelPendingTrash,
  captureSnippetDeletion,
} from "@/features/trash-bin/captureHooks";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { createInFlightTracker } from "@/lib/inFlightTracker";
import {
  SAVE_NOT_PERSISTED,
  notPersistedBecause,
  persistedVersion,
  type VersionedSaveOutcome,
} from "@/lib/saveOutcome";
import { notifyIfWorkspaceQuarantined } from "@/features/concurrency/notifyWorkspaceQuarantined";
import { applyUndoJournal } from "@/features/agent-writes/undoJournal";
import type { CanonicalWriteReceipt } from "@/features/native-writes/writeContext";
import {
  createOwnerStickyMemory,
  snippetStickyKeys,
} from "@/features/editor/stickies/ownerStickyMemory";
import type {
  TimelapseDocumentRef,
  TimelapseOwnSaveCapture,
} from "@/features/timelapse/documentCoverage";
import type { QuiescenceProviderFlushOptions } from "@/lib/quiescenceProviders";
import {
  blockIfUnlicensed,
  LICENSE_WRITE_RESTRICTED_ERROR,
} from "@/features/license/gate";

/**
 * 別窓 / 別プロセスが同じ snippet を先に更新していて OCC 衝突した時のハンドラ。
 * 既定はトースト通知のみ。編集面が setSnippetEditConflictHandler で
 * 「最新を読み込む」導線に差し替える (codexStore の同名フックと対称)。
 * 本文を黙って上書きしないための非破壊フックなので、ここでは store も
 * timelapse も触らない。
 */
let snippetEditConflictHandler: (snippetId: string) => void = () => {
  toast.error(i18next.t("snippets.store.editConflict"));
};

export function setSnippetEditConflictHandler(
  handler: (snippetId: string) => void,
): void {
  snippetEditConflictHandler = handler;
}

export type SnippetSourceFilter =
  | "all"
  | "from-chat"
  | "from-editor"
  | "manual";
export type SnippetSortOrder = "recent" | "oldest" | "title-asc" | "most-used";

interface SnippetState {
  entries: Snippet[];
  searchQuery: string;
  isLoading: boolean;
  sourceFilter: SnippetSourceFilter;
  sortOrder: SnippetSortOrder;
  pendingEntryId: string | null;
  /**
   * 現在 Snippet パネルで選択中のスニペット。レイアウトプリセット切替で配置
   * から外れたりパネルを閉じたりするとパネル subtree は unmount され、パネル
   * 内 local state だと選択が失われる。選択をストアに持たせて unmount を跨い
   * で保持する。pendingEntryId（外部からの一発選択要求）とは別物。
   * React の setState 同様、値だけでなく updater 関数も受け付ける。
   */
  selectedSnippet: Snippet | null;
  setSelectedSnippet: (
    next: Snippet | null | ((prev: Snippet | null) => Snippet | null),
  ) => void;

  loadEntries: (options?: {
    propagateError?: boolean;
    afterWrite?: () => boolean;
  }) => Promise<void>;
  /** mount 用の dedup 付きロード。同一 projectId のロードが進行中なら
   *  それに相乗りする。settle 後は毎回ロードする (remount での再フェッチ =
   *  外部書き込み追従は維持)。 */
  ensureEntriesLoaded: () => Promise<void>;
  search: (query: string) => Promise<void>;
  setSourceFilter: (filter: SnippetSourceFilter) => void;
  setSortOrder: (order: SnippetSortOrder) => void;
  requestSelectEntry: (id: string) => void;
  clearPendingEntry: () => void;
  /** Drop project-owned entries, filters, and selection before a reload. */
  resetForProject: () => void;
  create: (
    data: Pick<NewSnippet, "title" | "content"> &
      Partial<
        Pick<
          NewSnippet,
          "tagsCache" | "sceneId" | "sourceChatMessageId" | "contentSource"
        >
      >,
    options?: { silent?: boolean },
  ) => Promise<Snippet>;
  /**
   * 保存の成否を返す。false = DB に保存されていない (OCC 衝突 / 行なし /
   * 失敗)。ユーザ通知 (toast / conflict handler) はここで済ませるが、
   * 「保存済み」扱いにして良いか (EditorPane の dirty クリア等) は呼び出し側
   * が戻り値で判断する — 衝突を握り潰して正常 resolve すると、呼び出し側が
   * dirty を誤クリアして未保存の編集が失われる。
   */
  update: (
    id: string,
    data: Partial<
      Pick<NewSnippet, "title" | "content" | "tagsCache" | "sceneId">
    >,
    options?: {
      baseVersion?: number;
      allowDispatch?: () => boolean;
      matchesSnapshot?: () => boolean;
      timelapseDocument?: TimelapseDocumentRef;
      preexistingDraft?: QuiescenceProviderFlushOptions["preexistingDraft"];
      /** editor の autosave が開いた capture hold。api が引き取る（EAR-12）。 */
      ownSaveCapture?: TimelapseOwnSaveCapture;
    },
  ) => Promise<VersionedSaveOutcome>;
  remove: (id: string) => Promise<void>;
  incrementUsageCount: (id: string) => Promise<void>;
}

// mount eager load の in-flight dedup (詳細は ensureEntriesLoaded の docs)
const entriesLoadTracker = createInFlightTracker();
let entriesLoadGeneration = 0;

function entriesLoadKey(projectId: string): string {
  return projectId;
}

function swallowEntriesLoadFailure(promise: Promise<void>): Promise<void> {
  return promise.catch(() => undefined);
}

export const useSnippetStore = create<SnippetState>()((set, get) => ({
  entries: [],
  searchQuery: "",
  isLoading: false,
  sourceFilter: "all",
  sortOrder: "recent",
  pendingEntryId: null,
  selectedSnippet: null,
  setSelectedSnippet: (next) =>
    set((state) => ({
      selectedSnippet:
        typeof next === "function" ? next(state.selectedSnippet) : next,
    })),

  setSourceFilter: (filter) => set({ sourceFilter: filter }),
  setSortOrder: (order) => set({ sortOrder: order }),
  requestSelectEntry: (id) => set({ pendingEntryId: id }),
  clearPendingEntry: () => set({ pendingEntryId: null }),
  resetForProject: () => {
    entriesLoadGeneration++;
    entriesLoadTracker.clear();
    set({
      entries: [],
      searchQuery: "",
      pendingEntryId: null,
      selectedSnippet: null,
      isLoading: false,
    });
  },

  loadEntries: (options) => {
    const projectId = getCurrentProjectId();
    const key = entriesLoadKey(projectId);
    const afterWrite = options?.afterWrite;
    const query = afterWrite ? get().searchQuery : "";
    // A read already in flight can predate the committed write.
    const inFlight = !afterWrite && entriesLoadTracker.peek(key);
    if (inFlight) {
      return options?.propagateError
        ? inFlight
        : swallowEntriesLoadFailure(inFlight);
    }
    const generation = ++entriesLoadGeneration;
    const run = (async () => {
      set({ isLoading: true });
      try {
        const entries = query.trim()
          ? await searchSnippets(query)
          : await snippetApi.listSnippets(projectId);
        if (generation !== entriesLoadGeneration) return;
        if (afterWrite?.() === false) {
          set({ isLoading: false });
          return;
        }
        set({ entries, isLoading: false });
      } catch (e) {
        if (generation === entriesLoadGeneration) {
          set({ isLoading: false });
          if (afterWrite?.() === false) return;
          if (isIpcLifecycleCancellation(e)) {
            // A workspace/project transition cancelled the read; the new
            // scope reloads its entries, so this is not a user-facing failure.
            debugLog.warn("SnippetStore", "loadEntries", errorDetail(e));
          } else {
            toast.error(i18next.t("snippets.store.loadFailed"));
            debugLog.error("SnippetStore", "loadEntries", errorDetail(e));
          }
        }
        throw e;
      }
    })();
    // canonical promise は rejection を保持する。lifecycle はその rejection
    // を degraded state へ伝播し、通常 UI caller は従来どおり吸収する。
    entriesLoadTracker.track(key, run);
    return options?.propagateError ? run : swallowEntriesLoadFailure(run);
  },

  ensureEntriesLoaded: () => {
    const inFlight = entriesLoadTracker.peek(
      entriesLoadKey(getCurrentProjectId()),
    );
    if (inFlight) return swallowEntriesLoadFailure(inFlight);
    return get().loadEntries();
  },

  search: async (query: string) => {
    const generation = ++entriesLoadGeneration;
    entriesLoadTracker.clear();
    set({ searchQuery: query, isLoading: true });
    try {
      if (query.trim() === "") {
        const entries = await snippetApi.listSnippets(getCurrentProjectId());
        if (generation !== entriesLoadGeneration) return;
        set({ entries, isLoading: false });
      } else {
        const entries = await searchSnippets(query);
        if (generation !== entriesLoadGeneration) return;
        set({ entries, isLoading: false });
        // 成功パスは toast を出さないため、SR には結果件数が無音になる。
        // 呼び出し側 (パネル) が debounce 済みなので確定検索ごとに 1 回だけ、
        // かつ後発の検索が始まっていれば stale な件数は読み上げない。
        if (get().searchQuery === query) {
          announce(
            i18next.t("snippets.searchResultCount", { count: entries.length }),
          );
        }
      }
    } catch (e) {
      if (generation !== entriesLoadGeneration) return;
      set({ isLoading: false });
      toast.error(i18next.t("snippets.store.searchFailed"));
      debugLog.error("SnippetStore", "search", errorDetail(e));
    }
  },

  create: async (data, options) => {
    if (blockIfUnlicensed()) throw new Error(LICENSE_WRITE_RESTRICTED_ERROR);
    try {
      const id = crypto.randomUUID();
      const created = await snippetApi.createSnippet({
        id,
        projectId: getCurrentProjectId(),
        ...data,
      });
      set((state) => ({ entries: [...state.entries, created] }));

      if (!useGlobalHistoryStore.getState().isReplaying) {
        const captured = { ...created };
        const journalId = created.__writeReceipt.undoJournalId;
        if (journalId) {
          const stickies = createOwnerStickyMemory(captured.projectId);
          useGlobalHistoryStore.getState().push({
            kind: "snippets",
            label: i18next.t("history.snippets.created"),
            operationId: journalId,
            entityId: captured.id,
            async undo() {
              await stickies.capture(
                captured.id,
                snippetStickyKeys(captured.id),
              );
              await applyUndoJournal(journalId, "undo");
              set((state) => ({
                entries: state.entries.filter((e) => e.id !== captured.id),
                selectedSnippet:
                  state.selectedSnippet?.id === captured.id
                    ? null
                    : state.selectedSnippet,
              }));
            },
            async redo() {
              await applyUndoJournal(journalId, "redo");
              await stickies.restore(captured.id);
              const restored = await snippetApi.getSnippet(
                captured.projectId,
                captured.id,
              );
              if (!restored) {
                throw new Error(`Snippet ${captured.id} was not restored`);
              }
              set((state) => ({
                entries: [
                  ...state.entries.filter((e) => e.id !== captured.id),
                  restored,
                ],
                selectedSnippet:
                  state.selectedSnippet?.id === captured.id
                    ? restored
                    : state.selectedSnippet,
              }));
            },
          });
        }
      }
      // Background re-sync to fix race condition: if useEffect's loadEntries() was
      // in-flight (e.g., after a layout preset change or during Tauri startup),
      // it may resolve after this optimistic update and overwrite it with stale data.
      // Re-fetch after the INSERT so our SELECT is guaranteed to include the new entry.
      if (get().isLoading) {
        snippetApi
          .listSnippets(getCurrentProjectId())
          .then((entries) =>
            set((state) => (state.searchQuery ? state : { entries })),
          )
          .catch(() => {});
      }
      if (!options?.silent) {
        toast.success(i18next.t("snippets.store.saved"));
      }
      return created;
    } catch (e) {
      toast.error(i18next.t("snippets.store.createFailed"));
      debugLog.error("SnippetStore", "create", errorDetail(e));
      throw e;
    }
  },

  update: async (id, data, options) => {
    const before = get().entries.find((e) => e.id === id);
    const projectId = getCurrentProjectId();
    const workspace = getCurrentWorkspaceIdentity();
    const sameScope = () =>
      projectId === getCurrentProjectId() &&
      (workspace
        ? isCurrentWorkspaceIdentity(workspace)
        : !getCurrentWorkspaceIdentity());
    let version: number;
    let journalId: CanonicalWriteReceipt["undoJournalId"];
    let projected: Snippet | undefined;

    try {
      // OCC: 読み込み時点の version を baseVersion として渡す。別窓 / 別プロセスが
      // 先に書いていれば衝突として弾かれ、本文を黙って上書きしない。
      // 成功時は .returning() の行 (version = base + 1) で entries を置き換える
      // ので、in-memory の version が DB に追従し、連続保存でも自己衝突しない。
      const saved = await snippetApi.updateSnippet(projectId, id, data, {
        baseVersion: options?.baseVersion ?? before?.version ?? 0,
        ...(options?.allowDispatch && {
          allowDispatch: () =>
            options.allowDispatch!() && options.matchesSnapshot?.() !== false,
        }),
        ...(options?.timelapseDocument
          ? { timelapseDocument: options.timelapseDocument }
          : {}),
        ...(options?.preexistingDraft ? { preexistingDraft: true } : {}),
        ...(options?.ownSaveCapture
          ? { ownSaveCapture: options.ownSaveCapture }
          : {}),
      });
      // 行なし (スコープ miss / 削除済み) = 保存されていない。
      // false の全経路はここで必ず通知する契約 (衝突=conflict handler /
      // 失敗・行なし=toast)。EditorPane は false を「通知済み」marker
      // (AlreadyNotifiedSaveError) で throw し autoSave.failed を重ねない
      // ため、無通知の false 経路を作ると保存失敗が完全無音になる。
      if (!saved) {
        if (!sameScope() || options?.allowDispatch?.() === false)
          return SAVE_NOT_PERSISTED;
        toast.error(i18next.t("snippets.store.updateMissing"));
        debugLog.warn("SnippetStore", `update target missing: ${id}`);
        return SAVE_NOT_PERSISTED;
      }
      version = writtenVersionOf(saved);
      journalId = saved.__writeReceipt.undoJournalId;
      projected = saved;
    } catch (e) {
      if (
        options?.allowDispatch &&
        e instanceof snippetApi.SnippetProjectionFailed
      ) {
        version = e.committed.version;
        journalId = e.committed.undoJournalId;
        if (!sameScope()) return persistedVersion(version);
        // 書いた版と journal は確定済み。再試行は投影用の読取りだけ。
        try {
          projected = await snippetApi.getSnippet(projectId, id);
        } catch (readError) {
          debugLog.warn(
            "SnippetStore",
            "committed update not projected",
            errorDetail(readError),
          );
        }
      } else {
        if (
          e instanceof SnippetDispatchCancelled ||
          !sameScope() ||
          options?.allowDispatch?.() === false
        )
          return notPersistedBecause(e);
        if (e instanceof SnippetVersionConflictError)
          snippetEditConflictHandler(id);
        else if (!notifyIfWorkspaceQuarantined(e))
          toast.error(i18next.t("snippets.store.updateFailed"));
        debugLog.error("SnippetStore", "update", errorDetail(e));
        return notPersistedBecause(e);
      }
    }

    if (!sameScope()) return persistedVersion(version);
    const saved = projected;
    const projectRow = (row: Snippet) => {
      if (row.id !== id) return row;
      if (saved) return row.version > saved.version ? row : saved;
      // 再取得もできなければ古い行からの再選択・挿入を許さない。
      return row.version < version ? null : row;
    };
    set((state) => ({
      entries: state.entries.flatMap((row) => projectRow(row) ?? []),
      selectedSnippet:
        state.selectedSnippet && options?.allowDispatch?.() !== false
          ? projectRow(state.selectedSnippet)
          : state.selectedSnippet,
    }));

    // ここから先は保存成功 (undo 履歴の登録可否は成否と無関係)
    if (!before || !sameScope() || useGlobalHistoryStore.getState().isReplaying)
      return persistedVersion(version);

    if (journalId) {
      const heldVersion = () => get().entries.find((e) => e.id === id)?.version;
      const syncReplayed = async (from?: number): Promise<void> => {
        const replayed = await snippetApi.getSnippet(projectId, id);
        if (!replayed) throw new Error(`Snippet ${id} was not restored`);
        set((state) => ({
          entries: state.entries.map((e) => (e.id === id ? replayed : e)),
          selectedSnippet:
            state.selectedSnippet?.id === id ? replayed : state.selectedSnippet,
        }));
        // 再生は版を返さない。再生の前に持っていた版の次の版の時だけ、読み戻した行が
        // この再生の書込みと分かる。本文を変える再生は知らせない。
        if (!("content" in data) && replayed.version === (from ?? NaN) + 1) {
          announceOwnWrite("snippet", id, replayed.version);
        }
      };
      useGlobalHistoryStore.getState().push({
        kind: "snippets",
        label: i18next.t("history.snippets.updated"),
        operationId: journalId,
        entityId: id,
        async undo() {
          const from = heldVersion();
          await applyUndoJournal(journalId, "undo");
          await syncReplayed(from);
        },
        async redo() {
          const from = heldVersion();
          await applyUndoJournal(journalId, "redo");
          await syncReplayed(from);
        },
      });
    }
    return persistedVersion(version);
  },

  remove: async (id) => {
    const before = get().entries.find((e) => e.id === id);
    const stickies = createOwnerStickyMemory(getCurrentProjectId());
    if (before && !useGlobalHistoryStore.getState().isReplaying) {
      await stickies.capture(id, snippetStickyKeys(id));
    }
    let deletionReceipt: CanonicalWriteReceipt | undefined;
    try {
      deletionReceipt = await snippetApi.deleteSnippet(
        getCurrentProjectId(),
        id,
      );
      set((state) => ({
        entries: state.entries.filter((e) => e.id !== id),
        selectedSnippet:
          state.selectedSnippet?.id === id ? null : state.selectedSnippet,
      }));
    } catch (e) {
      toast.error(i18next.t("snippets.store.deleteFailed"));
      debugLog.error("SnippetStore", "remove", errorDetail(e));
      return;
    }

    if (!before || !deletionReceipt) return;
    if (useGlobalHistoryStore.getState().isReplaying) return;

    const captured = { ...before };
    const trashTempId = `trash-snippet-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    captureSnippetDeletion({
      projectId: captured.projectId,
      snippet: captured,
      tempId: trashTempId,
      stickies: stickies.captured(id),
    });
    const journalId = deletionReceipt.undoJournalId;
    if (!journalId) return;
    useGlobalHistoryStore.getState().push({
      kind: "snippets",
      label: i18next.t("history.snippets.deleted"),
      operationId: journalId,
      entityId: captured.id,
      async undo() {
        cancelPendingTrash(trashTempId);
        await applyUndoJournal(journalId, "undo");
        await stickies.restore(captured.id);
        const restored = await snippetApi.getSnippet(
          captured.projectId,
          captured.id,
        );
        if (!restored) {
          throw new Error(`Snippet ${captured.id} was not restored`);
        }
        set((state) => ({
          entries: [
            ...state.entries.filter((e) => e.id !== captured.id),
            restored,
          ],
        }));
      },
      async redo() {
        await stickies.capture(captured.id, snippetStickyKeys(captured.id));
        await applyUndoJournal(journalId, "redo");
        set((state) => ({
          entries: state.entries.filter((e) => e.id !== captured.id),
          selectedSnippet:
            state.selectedSnippet?.id === captured.id
              ? null
              : state.selectedSnippet,
        }));
      },
    });
  },

  incrementUsageCount: async (id: string) => {
    try {
      await snippetApi.incrementSnippetUsageCount(getCurrentProjectId(), id);
      set((state) => ({
        entries: state.entries.map((e) =>
          e.id === id ? { ...e, usageCount: (e.usageCount ?? 0) + 1 } : e,
        ),
      }));
    } catch (e) {
      debugLog.error("SnippetStore", "incrementUsageCount", errorDetail(e));
    }
  },
}));
