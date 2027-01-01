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
  CodexSaveBase,
  NewCodexEntry,
} from "./api";
import { CodexVersionConflictError } from "./occ";
import { isCodexContextModeHiddenFromAi } from "./context/codexVisibilityPolicy";
import { registerEntryBaseContextMode } from "./phaseExclusion";
import { clearUnverifiedPhaseList } from "./phaseStore";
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
import { createEditorInstanceId } from "@/features/editor/document/documentKey";
import {
  registerPersistedBindingHandler,
  unregisterPersistedBindingHandler,
} from "@/features/editor/editorSaveRegistry";
import { listCodexTypes, type CodexType } from "./typeApi";
import { searchCodexEntries } from "./search";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import {
  cancelPendingTrash,
  captureCodexDeletion,
} from "@/features/trash-bin/captureHooks";
import { afterLinkRestore } from "@/features/trash-bin/restoreLinks";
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
  type MutationAuthority,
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
import { isVersionConflictError } from "@/lib/versionConflict";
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
  /** 全件取得が確定した作品。未取得・読込中・失敗時は null。 */
  completionTargetsProjectId: string | null;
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
  /** 選択時の行を起点に、照合できた書込みの通知で進める。 */
  selectedActionBase: CodexEntry | null;
  setSelectedEntry: (entry: CodexEntry | null) => void;
  /** 選択中の表示の行だけを差し替える。操作の起点は自分の保存通知で進む。 */
  updateShownSelectedEntry: (entry: CodexEntry) => void;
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
    /** 通知の読込みでは一覧の反映を必須とし、失敗の知らせをまとめる。 */
    forFeed?: boolean;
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
          | "contextMode"
          | "childrenBudget"
          | "sourceChatMessageId"
        >
      >,
    options?: { summaryForm?: "stored" },
  ) => Promise<CodexEntry>;
  /**
   * Structural / deliberate user edits. Pushes a history entry.
   */
  update: (
    id: string,
    data: StructuralPatch,
    options?: CodexSaveBase & {
      /** 一覧が更新されても、操作の起点の行で照合し履歴を作る。 */
      seen?: CodexEntry;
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
    options?: CodexSaveBase & {
      summaryForm?: "stored";
      timelapseDocument?: TimelapseDocumentRef;
      preexistingDraft?: boolean;
      /** editor の autosave が開いた capture hold。api が引き取る（EAR-12）。 */
      ownSaveCapture?: TimelapseOwnSaveCapture;
    },
  ) => Promise<VersionedSaveOutcome>;
  /** 削除済みを含め、対象の選択とタブを閉じてよい時に true を返す。 */
  remove: (id: string, seen?: CodexEntry) => Promise<boolean>;
  setFilterType: (type: CodexEntryType | null) => Promise<void>;
  requestSelectEntry: (id: string) => void;
  clearPendingEntry: () => void;
  /** Drop project-owned entries, filters, selections, and derived caches. */
  resetForProject: () => void;
}

// mount eager load の in-flight dedup (詳細は ensureEntriesLoaded の docs)
const entriesLoadTracker = createInFlightTracker();
let entriesLoadGeneration = 0;
let lastResetGeneration = 0;
const MAX_READ_ATTEMPTS = 3;
// The search field retains its text when the author switches back to a type-filtered list.
let entriesUseSearch = false;

let writeCount = 0;
const entryCounts = new Map<string, number>();
const pendingSelectedRefreshes = new Map<string, "waiting" | "unavailable">();
let refreshFailureNotified = false;

export function watchEntryActionBase(
  opened: CodexEntry,
  advance: (seen: CodexEntry, written: CodexEntry) => void,
) {
  const key = { kind: "codex", id: opened.id, phaseId: null } as const;
  const instance = createEditorInstanceId("codex-action");
  const authority = captureMutationAuthority(
    opened.projectId,
    getCurrentProjectId,
  );
  let seen = opened;
  registerPersistedBindingHandler(
    key,
    instance,
    (binding, _content, _context, _from, compared) => {
      if (
        binding.kind !== "codex" ||
        binding.id !== seen.id ||
        binding.phaseId !== null ||
        compared !== seen.version ||
        binding.loadedVersion !== compared + 1 ||
        !isCurrentMutationAuthority(authority)
      )
        return;
      const { entries, selectedEntry } = useCodexStore.getState();
      const row =
        selectedEntry?.id === seen.id
          ? selectedEntry
          : entries.find((entry) => entry.id === seen.id);
      const written =
        row?.projectId === seen.projectId &&
        row.version === binding.loadedVersion
          ? row
          : { ...seen, version: binding.loadedVersion };
      advance(seen, written);
      seen = written;
    },
  );
  return () => unregisterPersistedBindingHandler(key, instance);
}

// 選択を保持する間はパネルを閉じても保存通知を受け取る。
let stopWatchingSelection: (() => void) | undefined;
function trackSelection(entry: CodexEntry | null) {
  stopWatchingSelection?.();
  stopWatchingSelection = entry
    ? watchEntryActionBase(entry, (seen, written) => {
        if (
          useCodexStore.getState().selectedActionBase !== seen ||
          isEntryUnverified(seen.id) ||
          hasExternalEditConflictForId(seen.id)
        )
          return;
        useCodexStore.setState({ selectedActionBase: written });
      })
    : undefined;
  return { selectedEntry: entry, selectedActionBase: entry };
}

function pendingSelectionId() {
  const id = useCodexStore.getState().selectedEntry?.id;
  return id && pendingSelectedRefreshes.has(id) ? id : undefined;
}

function isSelectionUnavailable(id: string) {
  return pendingSelectedRefreshes.get(id) === "unavailable";
}

function markSelectionUnavailable(id: string) {
  pendingSelectedRefreshes.set(id, "unavailable");
  // 未選択の間に照合行だけが確認済みになっている場合もある。
  if (!isEntryUnverified(id)) {
    recordWrite(id);
    markEntryUnverified(id);
  }
}

function notifyRefreshFailure() {
  if (refreshFailureNotified) return;
  refreshFailureNotified = true;
  toast.error(i18next.t("codex.store.loadFailed"));
}

function entryCount(id: string): number {
  return entryCounts.get(id) ?? 0;
}

function recordWrite(id: string) {
  writeCount++;
  entryCounts.set(id, entryCount(id) + 1);
}

function notifyMissingDeleteSnapshot(error: unknown): boolean {
  if (!String(error).includes("CODEX_DELETE_SNAPSHOT_UNAVAILABLE:"))
    return false;
  toast.error(i18next.t("codex.store.deleteSnapshotUnavailable"));
  return true;
}

function rethrowDeleteError(error: unknown): never {
  notifyMissingDeleteSnapshot(error);
  throw error;
}

function recordDeletion(
  id: string,
  authority: MutationAuthority,
  receipt: CanonicalWriteReceipt | undefined,
) {
  recordWrite(id);
  if (receipt && isCurrentMutationAuthority(authority)) {
    clearUnverifiedPhaseList(id);
  }
}

function recordRows(entries: CodexEntry[], targets: CodexMatchRow[] = []) {
  const ids = new Set(entries.map(({ id }) => id));
  for (const { id } of targets) ids.add(id);
  for (const id of ids) entryCounts.set(id, entryCount(id) + 1);
}

async function applyEntries(
  projectId: string,
  generation: number,
  entries: CodexEntry[],
  full?: { types: CodexType[]; completionTargets: CodexMatchRow[] },
  afterWrite?: () => boolean,
) {
  recordRows(entries, full?.completionTargets);
  const id = pendingSelectionId();
  const selected = id && entries.find((row) => row.id === id);
  if (id) {
    const target = full?.completionTargets.find((row) => row.id === id);
    if (!selected || (full && selected.contextMode !== target?.contextMode))
      markSelectionUnavailable(id);
    else pendingSelectedRefreshes.delete(id);
  }

  for (const target of full?.completionTargets ?? []) {
    if (isSelectionUnavailable(target.id)) {
      // 選択が移った後も、一覧と照合行の両方で確認できた項目だけ再開する。
      if (target.id === id) continue;
      const row = entries.find((entry) => entry.id === target.id);
      if (!row || row.contextMode !== target.contextMode) continue;
      pendingSelectedRefreshes.delete(target.id);
    }
    clearEntryUnverified(target.id);
  }
  useCodexStore.setState({
    entries,
    ...full,
    ...(full ? { completionTargetsProjectId: projectId } : {}),
    isLoading: false,
    ...(selected ? { selectedEntry: selected } : {}),
  });
  if (id && isSelectionUnavailable(id)) {
    await refreshPendingSelectedRow(
      projectId,
      generation,
      full ? "full" : "filtered",
      afterWrite,
    );
  } else if (full || selected) {
    refreshFailureNotified = false;
  }
}

async function refreshPendingSelectedRow(
  projectId: string,
  generation: number,
  source: "full" | "filtered" | "exhausted",
  afterWrite?: () => boolean,
): Promise<void> {
  const selectedId = pendingSelectionId();
  if (!selectedId) return;
  // 三回尽きた時は、詳細を読み始めた後の世代交代だけを検出する。
  const detailGeneration =
    source === "exhausted" ? entriesLoadGeneration : generation;
  const stillPending = () =>
    generation >= lastResetGeneration &&
    afterWrite?.() !== false &&
    detailGeneration === entriesLoadGeneration &&
    pendingSelectionId() === selectedId;
  if (!stillPending()) return;
  const clearSelection = () => {
    if (source === "exhausted" && !hasExternalEditConflictForId(selectedId)) {
      useCodexStore.setState(trackSelection(null));
    }
  };
  const start = entryCount(selectedId);
  const targetMode = useCodexStore
    .getState()
    .completionTargets.find(({ id }) => id === selectedId)?.contextMode;
  const hiddenTarget = excludesEntry(targetMode);
  let row: CodexEntry | undefined;
  try {
    row = await getCodexEntry(projectId, selectedId);
    if (
      source === "full" &&
      row &&
      hiddenTarget &&
      targetMode !== row.contextMode &&
      stillPending() &&
      entryCount(selectedId) === start
    ) {
      row = await getCodexEntry(projectId, selectedId);
    }
  } catch (error) {
    if (!stillPending()) return;
    clearSelection();
    notifyRefreshFailure();
    debugLog.error(
      "CodexStore",
      "selected row refresh failed",
      errorDetail(error),
    );
    return;
  }
  if (!stillPending()) return;
  if (!row || entryCount(selectedId) !== start) {
    clearSelection();
    return;
  }
  // 照合より後に読んだ詳細で更新するが、非表示の照合行を公開にはしない。
  let { completionTargets } = useCodexStore.getState();
  if (source !== "full") {
    pendingSelectedRefreshes.delete(selectedId);
  } else if (
    targetMode != null &&
    (!hiddenTarget || targetMode === row.contextMode)
  ) {
    if (targetMode !== row.contextMode)
      completionTargets = upsertCompletionTarget(completionTargets, row);
    pendingSelectedRefreshes.delete(selectedId);
    clearEntryUnverified(selectedId);
  }
  refreshFailureNotified = false;
  recordRows([row]);
  useCodexStore.setState({ selectedEntry: row, completionTargets });
}

async function readCurrentEntries(
  projectId: string,
  generation: number,
  read: () => Promise<CodexEntry[]>,
) {
  for (let attempt = 0; attempt < MAX_READ_ATTEMPTS; attempt++) {
    const start = writeCount;
    const result = await read();
    if (generation !== entriesLoadGeneration) return;
    if (start !== writeCount) continue;
    await applyEntries(projectId, generation, result);
    return result;
  }
  useCodexStore.setState({ isLoading: false });
  await refreshPendingSelectedRow(projectId, generation, "exhausted");
}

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

function reflectEntryUpdate(
  id: string,
  start: number,
  entry: CodexEntry,
  scope: "update" | "metadata" | "text",
  owner: MutationAuthority,
) {
  // 書き始めた時の作品が今開いている作品でなければ、一覧・選択・件数の確かめに触れない。
  if (!isCurrentMutationAuthority(owner)) return;
  const changed = start !== entryCount(id);
  recordWrite(id);
  if (changed) {
    markEntryUnverified(id);
    if (!pendingSelectedRefreshes.has(id))
      pendingSelectedRefreshes.set(id, "waiting");
    void useCodexStore.getState().loadEntries({ afterWrite: () => true });
    return;
  }
  useCodexStore.setState((state) => ({
    entries: state.entries.map((row) => (row.id === id ? entry : row)),
    completionTargets:
      scope === "text"
        ? state.completionTargets
        : upsertCompletionTarget(state.completionTargets, entry),
    selectedEntry: state.selectedEntry?.id === id ? entry : state.selectedEntry,
  }));
  if (scope === "update" && !isSelectionUnavailable(id))
    clearEntryUnverified(id);
}

/** 一覧の再保存はしない。画面の知らない途中の版を飛び越えない。 */
export function reflectCodexTagWrite(
  id: string,
  version: number,
  tags: readonly { name: string; color: string | null }[] | null,
) {
  recordWrite(id);
  const cache =
    tags && JSON.stringify(tags.map(({ name, color }) => ({ name, color })));
  const apply = (row: CodexEntry) =>
    row.id === id && row.version + 1 === version
      ? { ...row, version, tagsCache: cache ?? row.tagsCache }
      : row;
  useCodexStore.setState((state) => ({
    entries: state.entries.map(apply),
    selectedEntry: state.selectedEntry && apply(state.selectedEntry),
  }));
  announceOwnWrite("codex", id, version);
}

function reflectUnverifiedWrite(
  { id, version }: CodexEntryWriteUnverifiedError,
  patch: StructuralPatch,
  owner: MutationAuthority,
  // update の経路は、設定を運ばない更新でも従来どおり印で送信を止める（契約）。
  markAlways = false,
) {
  if (!isCurrentMutationAuthority(owner)) return;
  const state = useCodexStore.getState();
  const heldRows = [
    state.entries.find((row) => row.id === id),
    state.selectedEntry?.id === id ? state.selectedEntry : undefined,
  ].filter((row): row is CodexEntry => row !== undefined);
  // 手元の行が無い、または手元の行（一覧・選択）のどちらかの版が一つ手前と違う時は、
  // 公開範囲が最新か確かめられないので、印で送信を止める。
  const staleHeld =
    heldRows.length === 0 ||
    heldRows.some((row) => row.version + 1 !== version);
  // 公開の範囲（contextMode）を含む保存、update、手元の行が古い時だけ印を付ける。
  const touchesContext =
    markAlways ||
    staleHeld ||
    (patch as { contextMode?: unknown }).contextMode !== undefined;
  recordWrite(id);
  if (touchesContext) markEntryUnverified(id);
  const fields = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  );
  const apply = (row: CodexEntry) =>
    row.id === id && row.version + 1 === version
      ? { ...row, ...fields, version }
      : row;
  // 補完・読みの一覧にも、書いた列を反映する。手元の行の版が合う時だけ（entries と同じ条件）。
  const advanced = !staleHeld;
  const targetFields = advanced
    ? Object.fromEntries(
        Object.entries(fields).filter(([key]) =>
          ["name", "aliases", "excludedAliases", "readings"].includes(key),
        ),
      )
    : {};
  useCodexStore.setState((state) => ({
    entries: state.entries.map(apply),
    selectedEntry: state.selectedEntry && apply(state.selectedEntry),
    // DB の列は非 null。画面の照合用の行だけ null を未確認として扱う。
    completionTargets: state.completionTargets.map((row) => {
      if (row.id !== id) return row;
      const next = touchesContext
        ? ({
            ...row,
            ...targetFields,
            contextMode: null,
          } as unknown as CodexMatchRow)
        : ({ ...row, ...targetFields } as unknown as CodexMatchRow);
      return next;
    }),
  }));
  debugLog.warn("CodexStore", "書込みの後の読み直しを確かめられなかった");
}

function withoutEntry<T extends { id: string }>(
  targets: T[],
  entryId: string,
): T[] {
  const next = targets.filter((target) => target.id !== entryId);
  return next.length === targets.length ? targets : next;
}

export const useCodexStore = create<CodexState>()((set, get) => ({
  entries: [],
  completionTargets: [],
  completionTargetsProjectId: null,
  types: [],
  searchQuery: "",
  filterType: null,
  sortOrder: "category" as CodexSortOrder,
  isLoading: false,
  pendingEntryId: null,
  selectedEntry: null,
  selectedActionBase: null,
  updateShownSelectedEntry: (entry) => set({ selectedEntry: entry }),
  setSelectedEntry: (entry) => {
    const current = get().selectedEntry;
    if (
      current &&
      current.id !== entry?.id &&
      hasExternalEditConflictForId(current.id)
    ) {
      return;
    }
    set(trackSelection(entry));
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
    const forFeed = options?.forFeed;
    // A read already in flight can predate the committed write.
    const inFlight = !afterWrite && entriesLoadTracker.peek(key);
    if (inFlight) {
      return options?.propagateError
        ? inFlight
        : swallowEntriesLoadFailure(inFlight);
    }
    if (!afterWrite) entriesUseSearch = false;
    let generation = ++entriesLoadGeneration;
    let exhausted = false;
    const run = (async () => {
      set({ isLoading: true, completionTargetsProjectId: null });
      try {
        for (let attempt = 0; attempt < MAX_READ_ATTEMPTS; attempt++) {
          const start = writeCount;
          const query = afterWrite && entriesUseSearch ? get().searchQuery : "";
          const [entries, types, completionTargets] = await Promise.all([
            query.trim()
              ? searchCodexEntries(query, projectId)
              : listCodexEntries(projectId, get().filterType ?? undefined),
            listCodexTypes(projectId),
            listCodexMatchTargets(projectId),
          ]);
          if (generation < lastResetGeneration) return;
          if (afterWrite?.() === false) {
            if (generation === entriesLoadGeneration) set({ isLoading: false });
            return;
          }
          if (generation !== entriesLoadGeneration) {
            if (!afterWrite) return;
            if (attempt + 1 === MAX_READ_ATTEMPTS) break;
            generation = ++entriesLoadGeneration;
            set({ isLoading: true, completionTargetsProjectId: null });
            continue;
          }
          if (start !== writeCount) continue;
          await applyEntries(
            projectId,
            generation,
            entries,
            { types, completionTargets },
            afterWrite,
          );
          return;
        }
      } catch (e) {
        if (generation < lastResetGeneration && afterWrite) return;
        if (generation === entriesLoadGeneration) set({ isLoading: false });
        if (afterWrite?.() === false) return;
        if (
          generation === entriesLoadGeneration &&
          !isIpcLifecycleCancellation(e)
        ) {
          const id = pendingSelectionId();
          if (id) markSelectionUnavailable(id);
          if (forFeed || id) notifyRefreshFailure();
          else toast.error(i18next.t("codex.store.loadFailed"));
          debugLog.error("CodexStore", "loadEntries failed", errorDetail(e));
        }
        throw e;
      }
      if (generation === entriesLoadGeneration) set({ isLoading: false });
      await refreshPendingSelectedRow(
        projectId,
        generation,
        "exhausted",
        afterWrite,
      );
      exhausted = true;
    })();
    // canonical promise は rejection を保持する。lifecycle はその rejection
    // を degraded state へ伝播し、通常 UI caller は従来どおり吸収する。
    entriesLoadTracker.track(key, run);
    // 通知の位置を進める条件は、相乗りする呼び手には適用しない。
    if (forFeed) {
      return run.then(() => {
        if (exhausted) throw new Error("Codex refresh could not be applied");
      });
    }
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
      const projectId = getCurrentProjectId();
      const { filterType } = get();
      const entries = await readCurrentEntries(projectId, generation, () =>
        query.trim()
          ? searchCodexEntries(query, projectId)
          : listCodexEntries(projectId, filterType ?? undefined),
      );
      // 後発の検索が始まっていれば以前の件数は読み上げない。
      if (
        entries &&
        generation === entriesLoadGeneration &&
        query.trim() &&
        get().searchQuery === query
      ) {
        announce(
          i18next.t("codex.searchResultCount", { count: entries.length }),
        );
      }
    } catch (e) {
      if (generation !== entriesLoadGeneration) return;
      set({ isLoading: false });
      toast.error(i18next.t("codex.store.searchFailed"));
      debugLog.error("CodexStore", "search failed", errorDetail(e));
    }
  },

  create: async (data, options) => {
    if (blockIfUnlicensed()) throw new Error(LICENSE_WRITE_RESTRICTED_ERROR);
    const authority = captureMutationAuthority(
      getCurrentProjectId(),
      getCurrentProjectId,
    );
    const { projectId } = authority;
    try {
      const id = crypto.randomUUID();
      const outcome = await runAuthoritativeMutation(authority, () => {
        const input = { id, projectId, ...data };
        return options && Object.hasOwn(options, "summaryForm")
          ? createCodexEntry(input, { summaryForm: options.summaryForm })
          : createCodexEntry(input);
      });
      if (outcome.status === "stale" || !outcome.value) {
        throw new CodexCreateAuthorityChangedError();
      }
      const entry = outcome.value;
      recordWrite(entry.id);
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
              ).catch(async (error: unknown) => {
                // 応答が失われても画面を DB に合わせる。
                await get().loadEntries({ afterWrite: () => true });
                return rethrowDeleteError(error);
              });
              recordDeletion(captured.id, authority, deleted);
              if (deleted?.deletedStickies) {
                stickies.rememberDeleted(
                  captured.id,
                  deleted.deletedStickies,
                  deleted.deletedStickiesUnreadable,
                );
              }
              undoWrite.committed();
              if (!isCurrentMutationAuthority(authority)) return;
              set((state) => ({
                entries: withoutEntry(state.entries, captured.id),
                completionTargets: withoutEntry(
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
            ).catch(async (error: unknown) => {
              await get().loadEntries({
                afterWrite: () => isCurrentMutationAuthority(authority),
              });
              throw error;
            });
            recordWrite(captured.id);
            await stickies.restore(captured.id);
            redoWrite.committed();
            if (!isCurrentMutationAuthority(authority)) return;
            const { filterType } = get();
            set((state) => ({
              entries:
                !filterType || filterType === captured.type
                  ? [captured, ...withoutEntry(state.entries, captured.id)]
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
    if (isSelectionUnavailable(id)) return SAVE_NOT_PERSISTED;
    const start = entryCount(id);
    const finish = excludesEntry(data.contextMode)
      ? beginEntryExclusion(id)
      : undefined;
    try {
      const snapshot = get();
      const seen = options?.seen;
      const before =
        seen ??
        snapshot.entries.find((e) => e.id === id) ??
        (snapshot.selectedEntry?.id === id
          ? snapshot.selectedEntry
          : undefined);
      const baseVersion = options?.baseVersion ?? before?.version;
      if (
        baseVersion === undefined ||
        (seen && (seen.id !== id || seen.projectId !== getCurrentProjectId()))
      ) {
        toast.error(i18next.t("codex.store.updateFailed"));
        return SAVE_NOT_PERSISTED;
      }
      let updated: CodexEntryWriteResult | undefined;

      // 応答は、書いた時の作品にだけ反映する。切り替え後に届いた応答で、別の作品の一覧・選択・履歴を汚さない。
      const owner = captureMutationAuthority(
        getCurrentProjectId(),
        getCurrentProjectId,
      );
      try {
        updated = await updateCodexEntry(getCurrentProjectId(), id, data, {
          baseVersion,
          retryAfterTagChange: options?.retryAfterTagChange,
        });
        if (!updated) {
          toast.error(i18next.t("codex.store.updateFailed"));
          debugLog.warn("CodexStore", `update target missing: ${id}`);
          return SAVE_NOT_PERSISTED;
        }
        // DB の保存は成功のまま。画面の状態・履歴だけを、今開いている作品に限る。
        if (!isCurrentMutationAuthority(owner))
          return persistedVersion(writtenVersionOf(updated));
        reflectEntryUpdate(id, start, updated, "update", owner);
        if (options?.baseVersion === undefined)
          announceStructuralWrite(updated, data);
      } catch (e) {
        if (e instanceof CodexEntryWriteUnverifiedError) {
          reflectUnverifiedWrite(e, data, owner, true);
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
          const start = entryCount(id);
          const owner = captureMutationAuthority(
            getCurrentProjectId(),
            getCurrentProjectId,
          );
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
              reflectEntryUpdate(id, start, restored, "update", owner);
              announceStructuralWrite(restored, redoPatch);
            }
          } catch (e) {
            if (e instanceof CodexEntryWriteUnverifiedError) {
              reflectUnverifiedWrite(
                e,
                undoPatch as StructuralPatch,
                owner,
                true,
              );
            }
            throw e;
          } finally {
            finish?.();
          }
        },
        async redo() {
          const start = entryCount(id);
          const owner = captureMutationAuthority(
            getCurrentProjectId(),
            getCurrentProjectId,
          );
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
              reflectEntryUpdate(id, start, reapplied, "update", owner);
              announceStructuralWrite(reapplied, redoPatch);
            }
          } catch (e) {
            if (e instanceof CodexEntryWriteUnverifiedError) {
              reflectUnverifiedWrite(e, redoPatch, owner, true);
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
    if (blockIfUnlicensed() || isSelectionUnavailable(id))
      return { status: "failed" };

    const authority = captureMutationAuthority(
      getCurrentProjectId(),
      getCurrentProjectId,
    );
    const { projectId } = authority;
    const start = entryCount(id);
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
        // 携帯の下書きは平文なので、出典の印の違いだけでは書かない。
        const summaryChanged =
          patch.summary !== undefined &&
          patch.summary !== summaryDisplay(seen.summary);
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
          if (error instanceof CodexEntryWriteUnverifiedError) {
            return {
              status: "unverified",
              error,
              seen,
              typeChanged,
              summaryChanged,
            } as const;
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
    if (outcome.value?.status === "unverified") {
      // 書込みは確定済み。読み直しだけ確かめられなかったので、保存済みとして返す（公開の範囲を含む時、または手元の行が古い時だけ印を付ける）。
      const unverified = outcome.value;
      reflectUnverifiedWrite(unverified.error, patch, authority);
      return {
        status: "saved",
        seen: {
          version: unverified.error.version,
          type: unverified.typeChanged ? patch.type! : unverified.seen.type,
          summary: unverified.summaryChanged
            ? patch.summary!
            : unverified.seen.summary,
        },
      } as const;
    }
    if (outcome.value?.status) return outcome.value;
    if (!outcome.value?.updated) return { status: "failed" };
    const { updated, seen, typeChanged, summaryChanged } = outcome.value;
    const version = writtenVersionOf(updated);
    const { type, summary } =
      updated.version === version ? updated : { ...seen, ...patch };
    const nextSeen = { version, type, summary };
    const saved = { status: "saved", seen: nextSeen } as const;

    const syncUpdatedEntry = (
      start: number,
      entry: CodexEntry,
      replayPatch?: TextPatch,
    ) => {
      if (!isCurrentMutationAuthority(authority)) return;
      reflectEntryUpdate(id, start, entry, "metadata", authority);
      if (replayPatch) announceStructuralWrite(entry, replayPatch);
    };
    // Persistence is scoped to the project/workspace captured before the
    // await. If renderer authority changed while that write was in flight, the
    // write is still successful but none of its renderer/history/timelapse
    // side effects belong to the newly active scope.
    if (outcome.status === "stale" || !isCurrentMutationAuthority(authority)) {
      return saved;
    }
    syncUpdatedEntry(start, updated);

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
          const start = entryCount(id);
          const restored = await updateCodexEntry(projectId, id, undoPatch, {
            baseVersion: versions.undoBase(),
            writeContext: undoWrite.acquire(),
          });
          if (!restored) return;
          versions.undone(restored);
          undoWrite.committed();
          syncUpdatedEntry(start, restored, undoPatch);
        },
        async redo() {
          const start = entryCount(id);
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
          syncUpdatedEntry(start, reapplied, redoPatch);
        },
      });
    }

    return saved;
  },

  registerRubyReading: async (expectedEntryId, surface, rawReading) => {
    if (blockIfUnlicensed() || isSelectionUnavailable(expectedEntryId))
      return false;
    const reading = rawReading.trim();
    if (!expectedEntryId || !surface || !reading) return false;

    const projectId = getCurrentProjectId();
    const owner = captureMutationAuthority(projectId, getCurrentProjectId);
    const start = entryCount(expectedEntryId);
    // 読み直せなかった時に、画面の行へ書いた読みを反映するための写し（書込み前は空）。
    let readingPatch: StructuralPatch = {};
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
      readingPatch = patch;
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

      const syncReadingWrite = (start: number, entry: CodexEntry) => {
        reflectEntryUpdate(expectedEntryId, start, entry, "metadata", owner);
        announceStructuralWrite(entry);
      };
      syncReadingWrite(start, updated);

      if (
        !useGlobalHistoryStore.getState().isReplaying &&
        isCurrentMutationAuthority(owner)
      ) {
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
            const start = entryCount(expectedEntryId);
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
              syncReadingWrite(start, restored);
            }
          },
          async redo() {
            const start = entryCount(expectedEntryId);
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
              syncReadingWrite(start, reapplied);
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
      if (error instanceof CodexEntryWriteUnverifiedError) {
        // 書込みは確定済み。読み直しだけ確かめられなかったので、成功として返す（公開の範囲を含まず手元の行も古くないので印は付けず、履歴は登録しない）。
        reflectUnverifiedWrite(error, readingPatch, owner);
        if (isCurrentMutationAuthority(owner))
          announceOwnWrite("codex", expectedEntryId, error.version);
        return true;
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
    if (isSelectionUnavailable(id)) return SAVE_NOT_PERSISTED;
    const start = entryCount(id);
    const snapshot = get();
    const before =
      snapshot.entries.find((e) => e.id === id) ??
      (snapshot.selectedEntry?.id === id ? snapshot.selectedEntry : undefined);
    let updated: CodexEntry | undefined;
    const owner = captureMutationAuthority(
      getCurrentProjectId(),
      getCurrentProjectId,
    );
    try {
      // OCC: 読み込み時点の version を base_version として渡す。別窓 / 別プロセスが
      // 先に書いていれば衝突として弾かれ、本文を黙って上書きしない。
      updated = await updateCodexEntry(getCurrentProjectId(), id, data, {
        baseVersion: options?.baseVersion ?? before?.version ?? 0,
        retryAfterTagChange: options?.retryAfterTagChange,
        ...(options && Object.hasOwn(options, "summaryForm")
          ? { summaryForm: options.summaryForm }
          : {}),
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
      reflectEntryUpdate(id, start, updated, "text", owner);
    } catch (e) {
      if (e instanceof CodexEntryWriteUnverifiedError) {
        reflectUnverifiedWrite(e, data, owner);
        return persistedVersion(e.version);
      }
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

  remove: async (id, seen) => {
    const finish = beginEntryExclusion(id);
    try {
      const authority = captureMutationAuthority(
        getCurrentProjectId(),
        getCurrentProjectId,
      );
      const removeDeletedTarget = () => {
        if (!isCurrentMutationAuthority(authority)) return;
        set((state) => {
          const entries = withoutEntry(state.entries, id);
          const completionTargets = withoutEntry(state.completionTargets, id);
          return entries === state.entries &&
            completionTargets === state.completionTargets
            ? state
            : { entries, completionTargets };
        });
      };
      const { entries, selectedEntry } = get();
      const before = seen ?? entries.find((e) => e.id === id) ?? selectedEntry;
      if (
        !before ||
        before.id !== id ||
        (seen && seen.projectId !== authority.projectId)
      ) {
        toast.error(i18next.t("codex.store.deleteFailed"));
        return false;
      }
      const stickies = createOwnerStickyMemory(getCurrentProjectId());
      if (!useGlobalHistoryStore.getState().isReplaying) {
        await stickies.capture(id, codexStickyKeys(id));
      }
      if (!isCurrentMutationAuthority(authority)) {
        debugLog.warn(
          "CodexStore",
          "削除の準備中に作品または作業場所が変わった",
        );
        return false;
      }
      let deletionReceipt: Awaited<ReturnType<typeof deleteCodexEntry>>;
      try {
        deletionReceipt = await deleteCodexEntry(getCurrentProjectId(), id, {
          baseVersion: before.version,
          collectLinks:
            !!before && !useGlobalHistoryStore.getState().isReplaying,
        });
        if (deletionReceipt) stopHistoryLinking(authority.projectId, id);
        else if (isCurrentMutationAuthority(authority))
          toast.info(i18next.t("editor.semanticLink.deletedEntry"));
        recordDeletion(id, authority, deletionReceipt);
        await get().loadEntries();
        removeDeletedTarget();
      } catch (e) {
        if (isVersionConflictError(e)) {
          codexEditConflictHandler(id);
        } else {
          if (!notifyMissingDeleteSnapshot(e))
            toast.error(i18next.t("codex.store.deleteFailed"));
          debugLog.error("CodexStore", "remove failed", errorDetail(e));
        }
        return false;
      }

      if (deletionReceipt && !useGlobalHistoryStore.getState().isReplaying) {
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
          stickies.rememberDeleted(
            id,
            deletionReceipt.deletedStickies,
            deletionReceipt.deletedStickiesUnreadable,
          );
        }
        let linkReceiptId = deletionReceipt.linkSnapshot?.receiptId;
        captureCodexDeletion({
          projectId: captured.projectId,
          linkSnapshot: deletionReceipt.linkSnapshot,
          entry: captured,
          categoryLabel: matchedType?.label ?? null,
          iconName: matchedType?.icon ?? null,
          tempId: trashTempId,
          stickies: stickies.captured(id),
          stickiesUnreadable: deletionReceipt.deletedStickiesUnreadable,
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
              { writeContext: undoWrite.acquire(), linkReceiptId },
            ).catch(async (error: unknown) => {
              await get().loadEntries({ afterWrite: () => true });
              throw error;
            });
            recordWrite(captured.id);
            // 作成が済んでから、保留中のゴミ箱の記録を外す。
            cancelPendingTrash(trashTempId);
            redoBaseVersion = restored.version;
            undoWrite.committed();
            if (restored.__writeReceipt?.brokenLinks?.length) {
              toast.warning(i18next.t("trashBin.restoredHiddenWarning"));
            }
            await stickies.restore(captured.id);
            await get().loadEntries();
            await afterLinkRestore(
              captured.projectId,
              restored.__writeReceipt ?? {},
            );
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
                  collectLinks: true,
                },
              ).catch(async (error: unknown) => {
                await get().loadEntries({ afterWrite: () => true });
                return rethrowDeleteError(error);
              });
              linkReceiptId = deleted?.linkSnapshot?.receiptId;
              recordDeletion(captured.id, authority, deleted);
              if (deleted?.deletedStickies) {
                stickies.rememberDeleted(
                  captured.id,
                  deleted.deletedStickies,
                  deleted.deletedStickiesUnreadable,
                );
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
      return isCurrentMutationAuthority(authority);
    } finally {
      finish();
    }
  },

  requestSelectEntry: (id) => set({ pendingEntryId: id }),
  clearPendingEntry: () => set({ pendingEntryId: null }),
  resetForProject: () => {
    pendingSelectedRefreshes.clear();
    refreshFailureNotified = false;
    entriesUseSearch = false;
    lastResetGeneration = ++entriesLoadGeneration;
    entriesLoadTracker.clear();
    _clearCodexCrossMentionCaches();
    set({
      entries: [],
      completionTargets: [],
      completionTargetsProjectId: null,
      types: [],
      searchQuery: "",
      filterType: null,
      pendingEntryId: null,
      ...trackSelection(null),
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
      const projectId = getCurrentProjectId();
      await readCurrentEntries(projectId, generation, () =>
        listCodexEntries(projectId, type ?? undefined),
      );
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
