import { create } from "zustand";
import { toast } from "sonner";
import i18next from "i18next";
import { summaryDisplay } from "@/../electron/shared/summaryDocument";
import { announce } from "@/lib/a11y/announcer";
import { debugLog, errorDetail } from "@/lib/debugLog";
import {
  listCodexEntries,
  listCodexMatchTargets,
  getCodexEntry,
  createCodexEntry,
  updateCodexEntry,
  deleteCodexEntry,
} from "./api";
import type {
  CodexEntry,
  CodexEntryWriteResult,
  CodexEntryType,
  CodexMatchRow,
  NewCodexEntry,
} from "./api";
import { CodexVersionConflictError } from "./occ";
import { isCodexContextModeHiddenFromAi } from "./context/codexVisibilityPolicy";
import { registerEntryBaseContextMode } from "./phaseExclusion";
import {
  beginEntryExclusion,
  clearEntryUnverified,
  CodexEntryWriteUnverifiedError,
  isEntryUnverified,
  markEntryUnverified,
} from "./entryExclusion";
import { historyStepVersions, stopHistoryLinking } from "./historyVersionLink";
import { returnedWrittenVersionOf, writtenVersionOf } from "./writtenVersion";
import { announceOwnWrite } from "./announceOwnWrite";
import { listCodexTypes, type CodexType } from "./typeApi";
import { searchCodexEntries } from "./search";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import {
  cancelPendingTrash,
  captureCodexDeletion,
} from "@/features/trash-bin/captureHooks";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { createInFlightTracker } from "@/lib/inFlightTracker";
import { trackPendingEditorWrite } from "@/lib/editorQuiescence";
import { _clearCodexCrossMentionCaches } from "./codexCrossMentions";
import {
  blockIfUnlicensed,
  LICENSE_WRITE_RESTRICTED_ERROR,
} from "@/features/license/gate";
import type {
  TimelapseDocumentRef,
  TimelapseOwnSaveCapture,
} from "@/features/timelapse/documentCoverage";
import {
  parseReadings,
  resolveUnsetReadingTargetForSurface,
  serializeReadings,
} from "./reading";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
  runAuthoritativeMutation,
} from "@/features/concurrency/mutationAuthority";
import {
  SAVE_NOT_PERSISTED,
  notPersistedBecause,
  persistedVersion,
  type VersionedSaveOutcome,
} from "@/lib/saveOutcome";
import { notifyIfWorkspaceQuarantined } from "@/features/concurrency/notifyWorkspaceQuarantined";
import { hasExternalEditConflictForId } from "@/lib/externalEditConflictRegistry";
import { isIpcLifecycleCancellation } from "@/lib/tauri";
import {
  createCanonicalHistoryWriteLease,
  type CanonicalHistoryWriteLease,
  type CanonicalWriteReceipt,
} from "@/features/native-writes/writeContext";
import { createOwnerStickyMemory } from "@/features/editor/stickies/ownerStickyMemory";
import { codexStickyKeys } from "./codexStickyKeys";

export type CodexSortOrder =
  | "category"
  | "name-asc"
  | "name-desc"
  | "updated"
  | "created"
  | "most-referenced";

/**
 * 別窓 / 別プロセスが同じ entry を先に更新していて OCC 衝突した時のハンドラ。
 * 既定はトースト通知のみ。マルチウインドウ層 (Codex 編集面) が
 * setCodexEditConflictHandler で「最新を読み込む」導線に差し替える。
 * 本文を黙って上書きしないための非破壊フックなので、ここでは store も
 * timelapse も触らない。
 */
let codexEditConflictHandler: (entryId: string) => void = () => {
  toast.error(i18next.t("codex.store.editConflict"));
};

export function setCodexEditConflictHandler(
  handler: (entryId: string) => void,
): void {
  codexEditConflictHandler = handler;
}

class CodexCreateAuthorityChangedError extends Error {
  constructor() {
    super("codex create authority changed");
    this.name = "CodexCreateAuthorityChangedError";
  }
}

type StructuralPatch = Partial<
  Pick<
    NewCodexEntry,
    | "type"
    | "name"
    | "summary"
    | "content"
    | "tagsCache"
    | "aliases"
    | "excludedAliases"
    | "readings"
    | "parentId"
    | "contextMode"
    | "icon"
    | "childrenBudget"
    | "notes"
  >
>;

type TextPatch = Partial<Pick<NewCodexEntry, "summary" | "content" | "notes">>;
const historyTextFields = ["summary", "content", "notes"];

function announceStructuralWrite(row: CodexEntry, patch: TextPatch = {}) {
  if (
    !historyTextFields.some((field) => field in patch) &&
    row.projectId === getCurrentProjectId() &&
    returnedWrittenVersionOf(row) !== undefined
  ) {
    announceOwnWrite("codex", row.id, writtenVersionOf(row));
  }
}

const FIELD_LABEL_KEYS: Record<string, string> = {
  type: "codex.history.typeChanged",
  name: "codex.history.nameChanged",
  summary: "codex.history.summaryChanged",
  content: "codex.history.contentChanged",
  notes: "codex.history.notesChanged",
  tagsCache: "codex.history.tagsChanged",
  aliases: "codex.history.aliasesChanged",
  excludedAliases: "codex.history.excludedAliasesChanged",
  readings: "codex.history.readingsChanged",
  parentId: "codex.history.parentChanged",
  contextMode: "codex.history.contextModeChanged",
  icon: "codex.history.iconChanged",
  childrenBudget: "codex.history.childrenBudgetChanged",
};

function labelForPatch(data: StructuralPatch): string {
  const keys = Object.keys(data);
  if (keys.length === 1) {
    const key = FIELD_LABEL_KEYS[keys[0]];
    if (key) return i18next.t(key);
  }
  return i18next.t("codex.history.updated");
}

function codexHistoryWriteLease(
  origin: "undo" | "redo",
  receipt: CanonicalWriteReceipt,
): CanonicalHistoryWriteLease {
  if (!receipt.undoJournalId) {
    throw new Error("Codex history write is missing its Undo Journal lineage");
  }
  return createCanonicalHistoryWriteLease(origin, {
    originalTransactionId: receipt.maintenanceTransactionId,
    undoJournalId: receipt.undoJournalId,
  });
}

type TypeAndSummarySeen = Pick<CodexEntry, "version" | "type" | "summary">;

interface CodexState {
  entries: CodexEntry[];
  /**
   * Search/filter independent lightweight rows used by local matching features.
   * Unlike `entries`, this collection always represents the whole project.
   */
  completionTargets: CodexMatchRow[];
  /** type slug → CodexType の lookup 用キャッシュ。loadEntries で更新。 */
  types: CodexType[];
  searchQuery: string;
  filterType: CodexEntryType | null;
  sortOrder: CodexSortOrder;
  isLoading: boolean;
  pendingEntryId: string | null;
  /**
   * 現在 Codex パネルで選択中のエントリ。レイアウトプリセット切替で配置から
   * 外れたりパネルを閉じたりするとパネル subtree は unmount され、パネル内
   * local state だと選択が失われる。選択をストアに持たせて unmount を跨いで
   * 保持する。pendingEntryId（外部からの一発選択要求）とは別物。
   */
  selectedEntry: CodexEntry | null;
  setSelectedEntry: (entry: CodexEntry | null) => void;
  /**
   * Codex panel の wide mode 用 phase preview。entry id → phase id (`__base__` or実際の phase id)。
   * null（key 不在）は「auto-resolve に従う」を意味する。DetailsTab の PhaseIndicator から書き込み、
   * 同じ entry を内部 EditorPane が読む経路を媒介する。
   */
  previewPhaseByEntry: Record<string, string | null>;
  setPreviewPhase: (entryId: string, phaseId: string | null) => void;

  loadEntries: (options?: {
    propagateError?: boolean;
    afterWrite?: () => boolean;
  }) => Promise<void>;
  /** mount 用の dedup 付きロード。同一キー (projectId|filterType) のロードが
   *  進行中ならそれに相乗りする。settle 後は毎回ロードする (remount での
   *  再フェッチ = MCP 等の外部書き込み追従は維持)。 */
  ensureEntriesLoaded: () => Promise<void>;
  search: (query: string) => Promise<void>;
  setSort: (order: CodexSortOrder) => void;
  create: (
    data: Pick<NewCodexEntry, "type" | "name"> &
      Partial<
        Pick<
          NewCodexEntry,
          | "summary"
          | "tagsCache"
          | "aliases"
          | "excludedAliases"
          | "readings"
          | "sourceChatMessageId"
        >
      >,
  ) => Promise<CodexEntry>;
  /**
   * Structural / deliberate user edits. Pushes a history entry.
   */
  update: (
    id: string,
    data: StructuralPatch,
    options?: {
      baseVersion?: number;
      /**
       * baseVersion の版の行（保存の直前に読み直した行）。取り消しの値は、一覧の行ではなく
       * この行から作る。省くと一覧の行から作る。
       */
      baseRow?: CodexEntry;
      timelapseDocument?: TimelapseDocumentRef;
    },
  ) => Promise<VersionedSaveOutcome>;
  /** 開いた行（保持時は読み直した行）を基準に、種別・概要の指定された欄だけを保存する。 */
  saveTypeAndSummary: (
    id: string,
    edits: { type?: string; summary?: string },
    seen: TypeAndSummarySeen,
    keep?: boolean,
  ) => Promise<
    | { status: "saved"; seen: TypeAndSummarySeen }
    | { status: "conflict" }
    | { status: "failed" }
  >;
  /**
   * 手動ルビを未設定の Codex 読みへ登録する。DB の最新行へ非破壊マージし、
   * version OCC で別窓/MCPとの競合を弾く。
   */
  registerRubyReading: (
    expectedEntryId: string,
    surface: string,
    reading: string,
  ) => Promise<boolean>;
  /**
   * Auto-save path for TipTap-driven text fields. Does NOT push history;
   * TipTap's built-in undo handles text-level reversal.
   */
  updateText: (
    id: string,
    data: TextPatch,
    options?: {
      baseVersion?: number;
      timelapseDocument?: TimelapseDocumentRef;
      preexistingDraft?: boolean;
      /** editor の autosave が開いた capture hold。api が引き取る（EAR-12）。 */
      ownSaveCapture?: TimelapseOwnSaveCapture;
    },
  ) => Promise<VersionedSaveOutcome>;
  remove: (id: string) => Promise<void>;
  setFilterType: (type: CodexEntryType | null) => Promise<void>;
  requestSelectEntry: (id: string) => void;
  clearPendingEntry: () => void;
  /** Drop project-owned entries, filters, selections, and derived caches. */
  resetForProject: () => void;
}

// mount eager load の in-flight dedup (詳細は ensureEntriesLoaded の docs)
const entriesLoadTracker = createInFlightTracker();
let entriesLoadGeneration = 0;
// The search field retains its text when the author switches back to a type-filtered list.
let entriesUseSearch = false;

function entriesLoadKey(
  projectId: string,
  filterType: CodexEntryType | null,
): string {
  return `${projectId}|${filterType ?? ""}`;
}

function swallowEntriesLoadFailure(promise: Promise<void>): Promise<void> {
  return promise.catch(() => undefined);
}

function toCompletionTarget(entry: CodexEntry): CodexMatchRow {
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

function sameCompletionTarget(a: CodexMatchRow, b: CodexMatchRow): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.type === b.type &&
    a.aliases === b.aliases &&
    a.excludedAliases === b.excludedAliases &&
    a.readings === b.readings &&
    a.contextMode === b.contextMode
  );
}

function upsertCompletionTarget(
  targets: CodexMatchRow[],
  entry: CodexEntry,
): CodexMatchRow[] {
  const target = toCompletionTarget(entry);
  const index = targets.findIndex((candidate) => candidate.id === target.id);
  if (index < 0) return [target, ...targets];
  if (sameCompletionTarget(targets[index], target)) return targets;
  const next = [...targets];
  next[index] = target;
  return next;
}

function excludesEntry(mode: string | null | undefined): boolean {
  return mode !== undefined && isCodexContextModeHiddenFromAi(mode ?? "");
}

function reflectUnverifiedWrite(
  { id, version }: CodexEntryWriteUnverifiedError,
  patch: StructuralPatch,
) {
  markEntryUnverified(id);
  const fields = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  );
  const apply = (row: CodexEntry) =>
    row.id === id && row.version + 1 === version
      ? { ...row, ...fields, version }
      : row;
  useCodexStore.setState((state) => ({
    entries: state.entries.map(apply),
    selectedEntry: state.selectedEntry && apply(state.selectedEntry),
    // DB の列は非 null。画面の照合用の行だけ null を未確認として扱う。
    completionTargets: state.completionTargets.map((row) =>
      row.id === id
        ? ({ ...row, contextMode: null } as unknown as CodexMatchRow)
        : row,
    ),
  }));
  debugLog.warn("CodexStore", "書込みの後の読み直しを確かめられなかった");
}

function removeCompletionTarget(
  targets: CodexMatchRow[],
  entryId: string,
): CodexMatchRow[] {
  const next = targets.filter((target) => target.id !== entryId);
  return next.length === targets.length ? targets : next;
}

export const useCodexStore = create<CodexState>()((set, get) => ({
  entries: [],
  completionTargets: [],
  types: [],
  searchQuery: "",
  filterType: null,
  sortOrder: "category" as CodexSortOrder,
  isLoading: false,
  pendingEntryId: null,
  selectedEntry: null,
  setSelectedEntry: (entry) => {
    const current = get().selectedEntry;
    if (
      current &&
      current.id !== entry?.id &&
      hasExternalEditConflictForId(current.id)
    ) {
      return;
    }
    set({ selectedEntry: entry });
    if (entry && isEntryUnverified(entry.id)) {
      void get().loadEntries({ afterWrite: () => true });
    }
  },
  previewPhaseByEntry: {},

  setPreviewPhase: (entryId, phaseId) => {
    set((s) => {
      if (
        s.previewPhaseByEntry[entryId] !== phaseId &&
        hasExternalEditConflictForId(entryId)
      ) {
        return s;
      }
      if (phaseId == null) {
        if (!(entryId in s.previewPhaseByEntry)) return s;
        const next = { ...s.previewPhaseByEntry };
        delete next[entryId];
        return { previewPhaseByEntry: next };
      }
      if (s.previewPhaseByEntry[entryId] === phaseId) return s;
      return {
        previewPhaseByEntry: { ...s.previewPhaseByEntry, [entryId]: phaseId },
      };
    });
  },

  loadEntries: (options) => {
    const projectId = getCurrentProjectId();
    const filterType = get().filterType;
    const key = entriesLoadKey(projectId, filterType);
    const afterWrite = options?.afterWrite;
    const query = afterWrite && entriesUseSearch ? get().searchQuery : "";
    // A read already in flight can predate the committed write.
    const inFlight = !afterWrite && entriesLoadTracker.peek(key);
    if (inFlight) {
      return options?.propagateError
        ? inFlight
        : swallowEntriesLoadFailure(inFlight);
    }
    if (!afterWrite) entriesUseSearch = false;
    const generation = ++entriesLoadGeneration;
    const run = (async () => {
      set({ isLoading: true });
      try {
        const [entries, types, completionTargets] = await Promise.all([
          query.trim()
            ? searchCodexEntries(query, projectId)
            : listCodexEntries(projectId, filterType ?? undefined),
          listCodexTypes(projectId),
          listCodexMatchTargets(projectId),
        ]);
        if (generation !== entriesLoadGeneration) return;
        if (afterWrite?.() === false) {
          set({ isLoading: false });
          return;
        }
        set({ entries, types, completionTargets, isLoading: false });
        for (const { id } of completionTargets) clearEntryUnverified(id);
      } catch (e) {
        if (generation === entriesLoadGeneration) {
          set({ isLoading: false });
          if (afterWrite?.() === false) return;
          if (!isIpcLifecycleCancellation(e)) {
            toast.error(i18next.t("codex.store.loadFailed"));
            debugLog.error("CodexStore", "loadEntries failed", errorDetail(e));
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
      entriesLoadKey(getCurrentProjectId(), get().filterType),
    );
    if (inFlight) return swallowEntriesLoadFailure(inFlight);
    return get().loadEntries();
  },

  setSort: (order) => {
    set({ sortOrder: order });
  },

  search: async (query: string) => {
    entriesUseSearch = !!query.trim();
    const generation = ++entriesLoadGeneration;
    entriesLoadTracker.clear();
    set({ searchQuery: query, isLoading: true });
    try {
      if (query.trim() === "") {
        const { filterType } = get();
        const entries = await listCodexEntries(
          getCurrentProjectId(),
          filterType ?? undefined,
        );
        if (generation !== entriesLoadGeneration) return;
        set({ entries, isLoading: false });
      } else {
        const entries = await searchCodexEntries(query, getCurrentProjectId());
        if (generation !== entriesLoadGeneration) return;
        set({ entries, isLoading: false });
        // 成功パスは toast を出さないため、SR には結果件数が無音になる。
        // 呼び出し側 (パネル) が debounce 済みなので確定検索ごとに 1 回だけ、
        // かつ後発の検索が始まっていれば stale な件数は読み上げない。
        if (get().searchQuery === query) {
          announce(
            i18next.t("codex.searchResultCount", { count: entries.length }),
          );
        }
      }
    } catch (e) {
      if (generation !== entriesLoadGeneration) return;
      set({ isLoading: false });
      toast.error(i18next.t("codex.store.searchFailed"));
      debugLog.error("CodexStore", "search failed", errorDetail(e));
    }
  },

  create: async (data) => {
    if (blockIfUnlicensed()) throw new Error(LICENSE_WRITE_RESTRICTED_ERROR);
    const authority = captureMutationAuthority(
      getCurrentProjectId(),
      getCurrentProjectId,
    );
    const { projectId } = authority;
    try {
      const id = crypto.randomUUID();
      const outcome = await runAuthoritativeMutation(authority, () =>
        createCodexEntry({
          id,
          projectId,
          ...data,
        }),
      );
      if (outcome.status === "stale" || !outcome.value) {
        throw new CodexCreateAuthorityChangedError();
      }
      const entry = outcome.value;
      const { filterType } = get();
      set((state) => ({
        entries:
          !filterType || filterType === entry.type
            ? [entry, ...state.entries]
            : state.entries,
        completionTargets: upsertCompletionTarget(
          state.completionTargets,
          entry,
        ),
      }));

      if (!useGlobalHistoryStore.getState().isReplaying) {
        const captured = { ...entry };
        const receipt = entry.__writeReceipt;
        const undoWrite = codexHistoryWriteLease("undo", receipt);
        const redoWrite = codexHistoryWriteLease("redo", receipt);
        const stickies = createOwnerStickyMemory(projectId);
        useGlobalHistoryStore.getState().push({
          kind: "codex",
          label: i18next.t("codex.history.created"),
          entityId: captured.id,
          async undo() {
            const finish = beginEntryExclusion(captured.id);
            try {
              await stickies.capture(captured.id, codexStickyKeys(captured.id));
              const deleted = await deleteCodexEntry(
                captured.projectId,
                captured.id,
                {
                  writeContext: undoWrite.acquire(),
                  baseVersion: captured.version,
                },
              );
              if (deleted?.deletedStickies) {
                stickies.rememberDeleted(captured.id, deleted.deletedStickies);
              }
              undoWrite.committed();
              if (!isCurrentMutationAuthority(authority)) return;
              set((state) => ({
                entries: state.entries.filter((e) => e.id !== captured.id),
                completionTargets: removeCompletionTarget(
                  state.completionTargets,
                  captured.id,
                ),
              }));
            } finally {
              finish();
            }
          },
          async redo() {
            await createCodexEntry(
              {
                id: captured.id,
                projectId: captured.projectId,
                type: captured.type,
                name: captured.name,
                summary: captured.summary ?? undefined,
                content: captured.content ?? undefined,
                tagsCache: captured.tagsCache ?? undefined,
                aliases: captured.aliases ?? undefined,
                excludedAliases: captured.excludedAliases ?? undefined,
                readings: captured.readings ?? undefined,
                parentId: captured.parentId ?? undefined,
                contextMode: captured.contextMode ?? undefined,
                icon: captured.icon ?? undefined,
                childrenBudget: captured.childrenBudget ?? undefined,
                notes: captured.notes ?? undefined,
                sourceChatMessageId: captured.sourceChatMessageId ?? undefined,
              },
              {
                writeContext: redoWrite.acquire(),
              },
            );
            await stickies.restore(captured.id);
            redoWrite.committed();
            if (!isCurrentMutationAuthority(authority)) return;
            const { filterType } = get();
            set((state) => ({
              entries:
                !filterType || filterType === captured.type
                  ? [captured, ...state.entries]
                  : state.entries,
              completionTargets: upsertCompletionTarget(
                state.completionTargets,
                captured,
              ),
            }));
          },
        });
      }
      return entry;
    } catch (e) {
      if (
        e instanceof CodexCreateAuthorityChangedError ||
        !isCurrentMutationAuthority(authority)
      ) {
        throw e instanceof CodexCreateAuthorityChangedError
          ? e
          : new CodexCreateAuthorityChangedError();
      }
      toast.error(i18next.t("codex.store.createFailed"));
      debugLog.error("CodexStore", "create failed", errorDetail(e));
      throw e;
    }
  },

  update: async (id, data, options) => {
    const finish = excludesEntry(data.contextMode)
      ? beginEntryExclusion(id)
      : undefined;
    try {
      const snapshot = get();
      const before =
        snapshot.entries.find((e) => e.id === id) ??
        (snapshot.selectedEntry?.id === id
          ? snapshot.selectedEntry
          : undefined);
      let updated: CodexEntryWriteResult | undefined;

      try {
        updated =
          options?.baseVersion === undefined
            ? await updateCodexEntry(getCurrentProjectId(), id, data)
            : await updateCodexEntry(getCurrentProjectId(), id, data, {
                baseVersion: options.baseVersion,
              });
        if (!updated) {
          toast.error(i18next.t("codex.store.updateFailed"));
          debugLog.warn("CodexStore", `update target missing: ${id}`);
          return SAVE_NOT_PERSISTED;
        }
        const saved = updated;
        set((state) => ({
          entries: state.entries.map((e) => (e.id === id ? saved : e)),
          completionTargets: upsertCompletionTarget(
            state.completionTargets,
            saved,
          ),
          selectedEntry:
            state.selectedEntry?.id === id ? saved : state.selectedEntry,
        }));
        clearEntryUnverified(id);
        if (options?.baseVersion === undefined)
          announceStructuralWrite(saved, data);
      } catch (e) {
        if (e instanceof CodexEntryWriteUnverifiedError) {
          reflectUnverifiedWrite(e, data);
          return persistedVersion(e.version);
        }
        if (e instanceof CodexVersionConflictError) {
          codexEditConflictHandler(id);
          return SAVE_NOT_PERSISTED;
        }
        if (!notifyIfWorkspaceQuarantined(e)) {
          toast.error(i18next.t("codex.store.updateFailed"));
        }
        debugLog.error("CodexStore", "update failed", errorDetail(e));
        return notPersistedBecause(e);
      }

      if (!before) return persistedVersion(writtenVersionOf(updated));
      if (useGlobalHistoryStore.getState().isReplaying) {
        return persistedVersion(writtenVersionOf(updated));
      }

      // 取り消しの値は、書いた版の行（baseRow）から作る。一覧の行は外の書込みより遅れうる。
      const undoSource = (options?.baseRow ?? before) as unknown as Record<
        string,
        unknown
      >;
      const undoPatch: Record<string, unknown> = {};
      for (const key of Object.keys(data)) {
        const v = undoSource[key];
        undoPatch[key] =
          key !== "summary" && historyTextFields.includes(key)
            ? (v ?? undefined)
            : v;
      }
      // Defensive copy so later mutation of `data` by the caller cannot change
      // the redo behavior captured in this closure.
      const redoPatch = { ...data };
      const receipt = updated.__writeReceipt;
      const undoWrite = codexHistoryWriteLease("undo", receipt);
      const redoWrite = codexHistoryWriteLease("redo", receipt);
      const versions = historyStepVersions(
        getCurrentProjectId(),
        id,
        before,
        updated,
        data,
      );

      useGlobalHistoryStore.getState().push({
        kind: "codex",
        label: labelForPatch(data),
        entityId: id,
        async undo() {
          const finish = excludesEntry(
            (undoPatch as StructuralPatch).contextMode,
          )
            ? beginEntryExclusion(id)
            : undefined;
          try {
            const restored = await updateCodexEntry(
              getCurrentProjectId(),
              id,
              undoPatch as StructuralPatch,
              {
                baseVersion: versions.undoBase(),
                writeContext: undoWrite.acquire(),
              },
            );
            if (restored) {
              versions.undone(restored);
              undoWrite.committed();
              set((state) => ({
                entries: state.entries.map((e) => (e.id === id ? restored : e)),
                completionTargets: upsertCompletionTarget(
                  state.completionTargets,
                  restored,
                ),
                selectedEntry:
                  state.selectedEntry?.id === id
                    ? restored
                    : state.selectedEntry,
              }));
              clearEntryUnverified(id);
              announceStructuralWrite(restored, redoPatch);
            }
          } catch (e) {
            if (e instanceof CodexEntryWriteUnverifiedError) {
              reflectUnverifiedWrite(e, undoPatch as StructuralPatch);
            }
            throw e;
          } finally {
            finish?.();
          }
        },
        async redo() {
          const finish = excludesEntry(redoPatch.contextMode)
            ? beginEntryExclusion(id)
            : undefined;
          try {
            const reapplied = await updateCodexEntry(
              getCurrentProjectId(),
              id,
              redoPatch,
              {
                baseVersion: versions.redoBase(),
                writeContext: redoWrite.acquire(),
              },
            );
            if (reapplied) {
              versions.redone(reapplied);
              redoWrite.committed();
              set((state) => ({
                entries: state.entries.map((e) =>
                  e.id === id ? reapplied : e,
                ),
                completionTargets: upsertCompletionTarget(
                  state.completionTargets,
                  reapplied,
                ),
                selectedEntry:
                  state.selectedEntry?.id === id
                    ? reapplied
                    : state.selectedEntry,
              }));
              clearEntryUnverified(id);
              announceStructuralWrite(reapplied, redoPatch);
            }
          } catch (e) {
            if (e instanceof CodexEntryWriteUnverifiedError) {
              reflectUnverifiedWrite(e, redoPatch);
            }
            throw e;
          } finally {
            finish?.();
          }
        },
      });
      return persistedVersion(writtenVersionOf(updated));
    } finally {
      finish?.();
    }
  },

  saveTypeAndSummary: async (id, edits, opened, keep) => {
    if (blockIfUnlicensed()) return { status: "failed" };

    const authority = captureMutationAuthority(
      getCurrentProjectId(),
      getCurrentProjectId,
    );
    const { projectId } = authority;
    const patch: typeof edits = {};
    if (edits.type !== undefined) patch.type = edits.type;
    if (edits.summary !== undefined) patch.summary = edits.summary;
    let outcome;
    try {
      const save = runAuthoritativeMutation(authority, async () => {
        let seen = opened;
        // 通常保存は開いた版で書き、保持のときだけ最新の行を基準にする。
        if (keep) {
          const row = await getCodexEntry(projectId, id);
          if (!row || !isCurrentMutationAuthority(authority)) return;
          const { version, type, summary } = row;
          seen = { version, type, summary };
        }
        const typeChanged =
          patch.type !== undefined && patch.type !== seen.type;
        const summaryChanged =
          patch.summary !== undefined &&
          patch.summary !==
            (keep ? summaryDisplay(seen.summary) : (seen.summary ?? ""));
        if (keep && !summaryChanged) delete patch.summary;
        if (!typeChanged && !summaryChanged) {
          return { status: "saved", seen } as const;
        }

        try {
          const updated = await updateCodexEntry(projectId, id, patch, {
            baseVersion: seen.version,
            // 読込中に静止が始まっても、受付済みの保存を内側の判定で落とさない。
            preexistingDraft: true,
          });
          return { updated, seen, typeChanged, summaryChanged };
        } catch (error) {
          if (error instanceof CodexVersionConflictError) {
            return { status: "conflict" } as const;
          }
          throw error;
        }
      });
      // 切替が読み取りを閉じる前に、更新側の再読込まで待たせる。
      outcome = await trackPendingEditorWrite(save);
    } catch (error) {
      toast.error(i18next.t("codex.store.updateFailed"));
      debugLog.error(
        "CodexStore",
        "saveTypeAndSummary failed",
        errorDetail(error),
      );
      return { status: "failed" };
    }
    if (outcome.value?.status) return outcome.value;
    if (!outcome.value?.updated) return { status: "failed" };
    const { updated, seen, typeChanged, summaryChanged } = outcome.value;
    const version = writtenVersionOf(updated);
    const { type, summary } =
      updated.version === version ? updated : { ...seen, ...patch };
    const nextSeen = { version, type, summary };
    const saved = { status: "saved", seen: nextSeen } as const;

    const syncUpdatedEntry = (entry: CodexEntry, replayPatch?: TextPatch) => {
      if (!isCurrentMutationAuthority(authority)) return;
      set((state) => ({
        entries: state.entries.map((candidate) =>
          candidate.id === id ? entry : candidate,
        ),
        completionTargets: upsertCompletionTarget(
          state.completionTargets,
          entry,
        ),
        selectedEntry:
          state.selectedEntry?.id === id ? entry : state.selectedEntry,
      }));
      if (replayPatch) announceStructuralWrite(entry, replayPatch);
    };
    // Persistence is scoped to the project/workspace captured before the
    // await. If renderer authority changed while that write was in flight, the
    // write is still successful but none of its renderer/history/timelapse
    // side effects belong to the newly active scope.
    if (outcome.status === "stale" || !isCurrentMutationAuthority(authority)) {
      return saved;
    }
    syncUpdatedEntry(updated);

    const changedPatch: StructuralPatch = {};
    const undoPatch: StructuralPatch = {};
    if (typeChanged) {
      changedPatch.type = patch.type;
      undoPatch.type = seen.type;
    }
    if (summaryChanged) {
      changedPatch.summary = patch.summary;
      undoPatch.summary = seen.summary;
    }

    if (!useGlobalHistoryStore.getState().isReplaying) {
      const redoPatch = { ...changedPatch };
      const receipt = updated.__writeReceipt;
      const undoWrite = codexHistoryWriteLease("undo", receipt);
      const redoWrite = codexHistoryWriteLease("redo", receipt);
      const versions = historyStepVersions(
        projectId,
        id,
        seen,
        updated,
        changedPatch,
      );
      useGlobalHistoryStore.getState().push({
        kind: "codex",
        label: labelForPatch(changedPatch),
        entityId: id,
        async undo() {
          const restored = await updateCodexEntry(projectId, id, undoPatch, {
            baseVersion: versions.undoBase(),
            writeContext: undoWrite.acquire(),
          });
          if (!restored) return;
          versions.undone(restored);
          undoWrite.committed();
          syncUpdatedEntry(restored, undoPatch);
        },
        async redo() {
          const baseVersion = versions.redoBase();
          const reapplied = await updateCodexEntry(
            projectId,
            id,
            redoPatch,
            baseVersion === undefined
              ? { writeContext: redoWrite.acquire() }
              : { baseVersion, writeContext: redoWrite.acquire() },
          );
          if (!reapplied) return;
          versions.redone(reapplied);
          redoWrite.committed();
          syncUpdatedEntry(reapplied, redoPatch);
        },
      });
    }

    return saved;
  },

  registerRubyReading: async (expectedEntryId, surface, rawReading) => {
    if (blockIfUnlicensed()) return false;
    const reading = rawReading.trim();
    if (!expectedEntryId || !surface || !reading) return false;

    const projectId = getCurrentProjectId();
    try {
      // renderer cache は別窓/MCP更新を即時反映しないため、クリック時に DB を再読込する。
      const [freshTargets, before] = await Promise.all([
        listCodexMatchTargets(projectId),
        getCodexEntry(projectId, expectedEntryId),
      ]);
      if (!before) return false;

      // 2本の SELECT 間に対象行が変わっても、対象自身は version を持つ full row を正とする。
      const targets = freshTargets.map((target) =>
        target.id === before.id ? toCompletionTarget(before) : target,
      );
      const target = resolveUnsetReadingTargetForSurface(surface, targets);
      if (!target || target.id !== expectedEntryId) return false;

      const readings = serializeReadings({
        ...parseReadings(before.readings),
        [surface]: [reading],
      });
      const patch: StructuralPatch = { readings };
      const updated = await updateCodexEntry(
        projectId,
        expectedEntryId,
        patch,
        {
          baseVersion: before.version,
          baseSurface: {
            name: before.name,
            aliases: before.aliases,
            excludedAliases: before.excludedAliases,
            readings: before.readings,
          },
        },
      );
      if (!updated) return false;

      const syncReadingWrite = (entry: CodexEntry) => {
        set((state) => ({
          entries: state.entries.map((row) =>
            row.id === expectedEntryId ? entry : row,
          ),
          completionTargets: upsertCompletionTarget(
            state.completionTargets,
            entry,
          ),
          selectedEntry:
            state.selectedEntry?.id === expectedEntryId
              ? entry
              : state.selectedEntry,
        }));
        announceStructuralWrite(entry);
      };
      syncReadingWrite(updated);

      if (!useGlobalHistoryStore.getState().isReplaying) {
        const beforeReadings = before.readings;
        const receipt = updated.__writeReceipt;
        const undoWrite = codexHistoryWriteLease("undo", receipt);
        const redoWrite = codexHistoryWriteLease("redo", receipt);
        let undoBaseVersion = writtenVersionOf(updated);
        let redoBaseVersion: number | undefined;
        useGlobalHistoryStore.getState().push({
          kind: "codex",
          label: labelForPatch(patch),
          entityId: expectedEntryId,
          async undo() {
            const restored = await updateCodexEntry(
              projectId,
              expectedEntryId,
              {
                readings: beforeReadings,
              },
              {
                baseVersion: undoBaseVersion,
                writeContext: undoWrite.acquire(),
              },
            );
            if (restored) {
              redoBaseVersion = writtenVersionOf(restored);
              undoWrite.committed();
              syncReadingWrite(restored);
            }
          },
          async redo() {
            const reapplied = await updateCodexEntry(
              projectId,
              expectedEntryId,
              patch,
              {
                baseVersion: redoBaseVersion,
                writeContext: redoWrite.acquire(),
              },
            );
            if (reapplied) {
              undoBaseVersion = writtenVersionOf(reapplied);
              redoWrite.committed();
              syncReadingWrite(reapplied);
            }
          },
        });
      }

      return true;
    } catch (error) {
      if (error instanceof CodexVersionConflictError) {
        codexEditConflictHandler(expectedEntryId);
        return false;
      }
      toast.error(i18next.t("codex.store.updateFailed"));
      debugLog.error(
        "CodexStore",
        "registerRubyReading failed",
        errorDetail(error),
      );
      return false;
    }
  },

  updateText: async (id, data, options) => {
    const snapshot = get();
    const before =
      snapshot.entries.find((e) => e.id === id) ??
      (snapshot.selectedEntry?.id === id ? snapshot.selectedEntry : undefined);
    let updated: CodexEntry | undefined;
    try {
      // OCC: 読み込み時点の version を base_version として渡す。別窓 / 別プロセスが
      // 先に書いていれば衝突として弾かれ、本文を黙って上書きしない。
      updated = await updateCodexEntry(getCurrentProjectId(), id, data, {
        baseVersion: options?.baseVersion ?? before?.version ?? 0,
        ...(options?.timelapseDocument
          ? { timelapseDocument: options.timelapseDocument }
          : {}),
        ...(options?.preexistingDraft ? { preexistingDraft: true } : {}),
        ...(options?.ownSaveCapture
          ? { ownSaveCapture: options.ownSaveCapture }
          : {}),
      });
      if (!updated) {
        toast.error(i18next.t("codex.store.updateFailed"));
        debugLog.warn("CodexStore", `updateText target missing: ${id}`);
        return SAVE_NOT_PERSISTED;
      }
      set((state) => ({
        entries: state.entries.map((e) => (e.id === id ? updated! : e)),
        selectedEntry:
          state.selectedEntry?.id === id ? updated! : state.selectedEntry,
      }));
    } catch (e) {
      if (e instanceof CodexVersionConflictError) {
        // 非破壊: store も timelapse も触らず、呼び出し側に再読み込みを促す。
        codexEditConflictHandler(id);
        return notPersistedBecause(e);
      }
      if (!notifyIfWorkspaceQuarantined(e)) {
        toast.error(i18next.t("codex.store.updateFailed"));
      }
      debugLog.error("CodexStore", "updateText failed", errorDetail(e));
      return notPersistedBecause(e);
    }

    return persistedVersion(writtenVersionOf(updated));
  },

  remove: async (id) => {
    const finish = beginEntryExclusion(id);
    try {
      const authority = captureMutationAuthority(
        getCurrentProjectId(),
        getCurrentProjectId,
      );
      const removeDeletedTarget = () => {
        if (!isCurrentMutationAuthority(authority)) return;
        set((state) => {
          const completionTargets = removeCompletionTarget(
            state.completionTargets,
            id,
          );
          return completionTargets === state.completionTargets
            ? state
            : { completionTargets };
        });
      };
      const before = get().entries.find((e) => e.id === id);
      stopHistoryLinking(getCurrentProjectId(), id);
      const stickies = createOwnerStickyMemory(getCurrentProjectId());
      if (before && !useGlobalHistoryStore.getState().isReplaying) {
        await stickies.capture(id, codexStickyKeys(id));
      }
      if (!isCurrentMutationAuthority(authority)) {
        debugLog.warn(
          "CodexStore",
          "削除の準備中に作品または作業場所が変わった",
        );
        return;
      }
      let deletionReceipt: Awaited<ReturnType<typeof deleteCodexEntry>>;
      try {
        deletionReceipt = await deleteCodexEntry(getCurrentProjectId(), id);
        await get().loadEntries();
        removeDeletedTarget();
      } catch (e) {
        toast.error(i18next.t("codex.store.deleteFailed"));
        debugLog.error("CodexStore", "remove failed", errorDetail(e));
        return;
      }

      if (
        before &&
        deletionReceipt &&
        !useGlobalHistoryStore.getState().isReplaying
      ) {
        const captured = deletionReceipt.deletedEntry ?? {
          ...before,
          contextMode: deletionReceipt.deletedContextMode ?? before.contextMode,
          readings:
            deletionReceipt.deletedReadings === undefined
              ? before.readings
              : deletionReceipt.deletedReadings,
        };
        const undoWrite = codexHistoryWriteLease("undo", deletionReceipt);
        const redoWrite = codexHistoryWriteLease("redo", deletionReceipt);
        let redoBaseVersion: number | undefined;
        const trashTempId = `trash-codex-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const matchedType = get().types.find((t) => t.slug === captured.type);
        if (deletionReceipt.deletedStickies) {
          stickies.rememberDeleted(id, deletionReceipt.deletedStickies);
        }
        captureCodexDeletion({
          projectId: captured.projectId,
          entry: captured,
          categoryLabel: matchedType?.label ?? null,
          iconName: matchedType?.icon ?? null,
          tempId: trashTempId,
          stickies: stickies.captured(id),
          phases: deletionReceipt.deletedPhases ?? "unreadable",
        });
        useGlobalHistoryStore.getState().push({
          kind: "codex",
          label: i18next.t("codex.history.deleted"),
          entityId: captured.id,
          async undo() {
            const restored = await createCodexEntry(
              {
                id: captured.id,
                projectId: captured.projectId,
                type: captured.type,
                name: captured.name,
                summary: captured.summary ?? undefined,
                content: captured.content ?? undefined,
                tagsCache: captured.tagsCache ?? undefined,
                aliases: captured.aliases ?? undefined,
                excludedAliases: captured.excludedAliases ?? undefined,
                readings: captured.readings ?? undefined,
                parentId: captured.parentId ?? undefined,
                contextMode: captured.contextMode,
                icon: captured.icon ?? undefined,
                childrenBudget: captured.childrenBudget,
                notes: captured.notes ?? undefined,
                sourceChatMessageId: captured.sourceChatMessageId ?? undefined,
              },
              { writeContext: undoWrite.acquire() },
            );
            // 作成が済んでから、保留中のゴミ箱の記録を外す。
            cancelPendingTrash(trashTempId);
            redoBaseVersion = restored.version;
            undoWrite.committed();
            await stickies.restore(captured.id);
            await get().loadEntries();
          },
          async redo() {
            const finish = beginEntryExclusion(captured.id);
            try {
              await stickies.capture(captured.id, codexStickyKeys(captured.id));
              const deleted = await deleteCodexEntry(
                captured.projectId,
                captured.id,
                {
                  baseVersion: redoBaseVersion,
                  writeContext: redoWrite.acquire(),
                },
              );
              if (deleted?.deletedStickies) {
                stickies.rememberDeleted(captured.id, deleted.deletedStickies);
              }
              redoWrite.committed();
              await get().loadEntries();
              removeDeletedTarget();
            } finally {
              finish();
            }
          },
        });
      }
    } finally {
      finish();
    }
  },

  requestSelectEntry: (id) => set({ pendingEntryId: id }),
  clearPendingEntry: () => set({ pendingEntryId: null }),
  resetForProject: () => {
    entriesUseSearch = false;
    entriesLoadGeneration++;
    entriesLoadTracker.clear();
    _clearCodexCrossMentionCaches();
    set({
      entries: [],
      completionTargets: [],
      types: [],
      searchQuery: "",
      filterType: null,
      pendingEntryId: null,
      selectedEntry: null,
      previewPhaseByEntry: {},
      isLoading: false,
    });
  },

  setFilterType: async (type) => {
    entriesUseSearch = false;
    const generation = ++entriesLoadGeneration;
    entriesLoadTracker.clear();
    set({ filterType: type, isLoading: true });
    try {
      const entries = await listCodexEntries(
        getCurrentProjectId(),
        type ?? undefined,
      );
      if (generation !== entriesLoadGeneration) return;
      set({ entries, isLoading: false });
    } catch (e) {
      if (generation !== entriesLoadGeneration) return;
      set({ isLoading: false });
      toast.error(i18next.t("codex.store.filterFailed"));
      debugLog.error("CodexStore", "setFilterType failed", errorDetail(e));
    }
  },
}));

registerEntryBaseContextMode(
  (entryId) =>
    useCodexStore.getState().completionTargets.find((row) => row.id === entryId)
      ?.contextMode,
);
