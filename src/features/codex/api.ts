import type {
  CodexDeleteResult,
  DeletedCodexPhase,
  CodexRestoreResult,
  LinkSnapshot,
} from "@/../electron/shared/ipcContract";
import {
  summaryDisplay,
  summaryLF,
} from "@/../electron/shared/summaryDocument";
import { db } from "@/db/client";
import {
  codexEntries,
  codexEntryPhases,
  type CodexEntryPhase,
} from "@/db/schema";
import { eq, and, inArray, sql } from "drizzle-orm";
import { invoke, IpcInvokeError } from "@/lib/tauri";
import { enqueueRescan } from "./mentionRescanQueue";
import { scheduleMentionBackfill } from "./mentionBackfill";
import { scheduleCodexIndex } from "@/features/semantic-search/scheduler";
import { CodexVersionConflictError } from "./occ";
import { CodexEntryWriteUnverifiedError } from "./entryExclusion";
import { debugLog } from "@/lib/debugLog";
import { attachWrittenVersion } from "./writtenVersion";
import { scheduleImeExportRefresh } from "@/features/ime/scheduler";
import { markImpactBaselinePhasesRestricted } from "./impactBaselineVisibility";
import type { CodexEntryType } from "./codexMatchTargets";
import { chatPersistenceDeletionGuard } from "@/lib/chatPersistenceDeletionGuard";
import {
  ChatAnchorDeletionBlockedError,
  tryAcquireChatAnchorDeletionLease,
} from "@/lib/chatNavigationGuard";
import { notifyCodexAnchorDeletedIfRegistered } from "@/application/codex/codexAnchorLifecycle";
import { normalizeForeshadowRow } from "@/features/foreshadow/normalizeForeshadowRow";
import { publishAuthoritativeForeshadowRows } from "@/features/foreshadow/authoritativeRows";
import {
  computeBodyDiff,
  computeDocDiff,
  type BodyDiff,
} from "@/features/timelapse/bodyDiff";
import {
  createCanonicalWriteContext,
  type CanonicalWriteContext,
  type CanonicalWriteReceipt,
} from "@/features/native-writes/writeContext";
import {
  runOrdinaryTimelapseBodyReplacement,
  runTimelapseBodyWrite,
  runTimelapseEditorBodyWrite,
  runOrdinaryTimelapseMutation,
} from "@/features/timelapse/bodyWriteMode";
import { runScanStagingMutation } from "@/features/concurrency/mutationAuthority";
import type {
  TimelapseCoverageProof,
  TimelapseDocumentRef,
  TimelapseOwnSaveCapture,
} from "@/features/timelapse/documentCoverage";

export {
  listCodexMatchTargets,
  type CodexEntryType,
  type CodexMatchRow,
} from "./codexMatchTargets";

const IME_EXPORT_FIELDS = new Set([
  "type",
  "name",
  "aliases",
  "excludedAliases",
  "readings",
  "contextMode",
]);

function affectsImeExport(data: Record<string, unknown>): boolean {
  return Object.keys(data).some((key) => IME_EXPORT_FIELDS.has(key));
}

function nativeNullable(value: string | null | undefined): string | undefined {
  return value === null ? "" : value;
}

export type CodexEntry = typeof codexEntries.$inferSelect;
export type NewCodexEntry = typeof codexEntries.$inferInsert;
export type CodexEntryWriteResult = CodexEntry & {
  __writeReceipt: CanonicalWriteReceipt & CodexRestoreResult;
};

function attachWriteReceipt(
  entry: CodexEntry,
  receipt: CanonicalWriteReceipt & CodexRestoreResult,
): CodexEntryWriteResult {
  // The receipt is control-plane metadata, not a persisted Codex field. Keep
  // it directly accessible to history wiring without allowing object spreads,
  // Drizzle updates, or JSON snapshots to leak it back into domain state.
  Object.defineProperty(entry, "__writeReceipt", {
    value: receipt,
    configurable: false,
    enumerable: false,
    writable: false,
  });
  return entry as CodexEntryWriteResult;
}

interface NativeCodexWriteResult
  extends CanonicalWriteReceipt, CodexRestoreResult {
  entityId: string;
  version: number;
  undoJournalId: string;
  relatedForeshadows?: unknown[];
}
export const BUILTIN_CODEX_TYPES = [
  "character",
  "location",
  "item",
  "lore",
] as const;
export type BuiltinCodexEntryType = (typeof BUILTIN_CODEX_TYPES)[number];

export async function listCodexEntries(
  projectId: string,
  type?: CodexEntryType,
): Promise<CodexEntry[]> {
  const scope = eq(codexEntries.projectId, projectId);
  return db
    .select()
    .from(codexEntries)
    .where(type ? and(scope, eq(codexEntries.type, type)) : scope);
}

// ---------------------------------------------------------------------------
// M10: 用途別 projection (Phase 1)
// listCodexEntries は全列 SELECT で、重い列 (content=PM JSON 本文 /
// icon=base64 WebP / notes=プライベート PM JSON) を毎回転送していた。
// mention 検出だけの経路・AI 文脈構築の経路・timelapse ベースラインの経路は
// 必要列が固定なので、列を絞った専用 API に分ける。
// codexStore（一覧/編集面/undo が全列に依存）は従来通り listCodexEntries を使う。
// ---------------------------------------------------------------------------

/**
 * AI 文脈構築用: icon / notes / readings の 3 列を除いた行。content は L4 注入・
 * children budget・reverse mention 走査が全件横断で読むため残す。
 * notes は「AI 文脈には注入しない」列 (schema comment 参照)。readings は IME 辞書・
 * ルビ・ソート用のメタデータで物語本文ではないため AI 文脈には注入しない。
 */
export type CodexContextEntry = Omit<CodexEntry, "icon" | "notes" | "readings">;
export type CodexContextMetadataEntry = Omit<CodexContextEntry, "content">;

function codexContextMetadataSelection() {
  return {
    id: codexEntries.id,
    projectId: codexEntries.projectId,
    parentId: codexEntries.parentId,
    type: codexEntries.type,
    name: codexEntries.name,
    aliases: codexEntries.aliases,
    excludedAliases: codexEntries.excludedAliases,
    summary: codexEntries.summary,
    tagsCache: codexEntries.tagsCache,
    contextMode: codexEntries.contextMode,
    childrenBudget: codexEntries.childrenBudget,
    sourceChatMessageId: codexEntries.sourceChatMessageId,
    createdAt: codexEntries.createdAt,
    updatedAt: codexEntries.updatedAt,
    version: codexEntries.version,
  };
}

function codexContextEntrySelection() {
  return {
    ...codexContextMetadataSelection(),
    content: codexEntries.content,
  };
}

/**
 * AI 文脈構築 (chat L4 / エクスポートのキャラクターブック) 用 projection。
 * icon (base64 画像) と notes (注入禁止のプライベートメモ) だけを落とす。
 */
export async function listCodexEntriesForContext(
  projectId: string,
  type?: CodexEntryType,
): Promise<CodexContextEntry[]> {
  const scope = eq(codexEntries.projectId, projectId);
  return db
    .select(codexContextEntrySelection())
    .from(codexEntries)
    .where(type ? and(scope, eq(codexEntries.type, type)) : scope);
}

/**
 * AI 文脈候補選抜用 projection。全件横断で必要な名前・階層・visibility・
 * summary だけを返し、PM JSON 本文(content)を転送しない。
 */
export async function listCodexContextMetadata(
  projectId: string,
  type?: CodexEntryType,
): Promise<CodexContextMetadataEntry[]> {
  const scope = eq(codexEntries.projectId, projectId);
  return db
    .select(codexContextMetadataSelection())
    .from(codexEntries)
    .where(type ? and(scope, eq(codexEntries.type, type)) : scope);
}

export async function listCodexContextSnapshot(projectId: string): Promise<{
  entries: CodexContextMetadataEntry[];
  phases: CodexEntryPhase[];
}> {
  const p = codexEntryPhases;
  const rows = await db
    .select({
      entry: codexContextMetadataSelection(),
      phase: {
        entryId: p.entryId,
        id: sql<string>`${p.id}`.as("phase_id"),
        anchorNodeId: p.anchorNodeId,
        label: p.label,
        summaryOverride: p.summaryOverride,
        contextModeOverride: p.contextModeOverride,
        createdAt: sql<string>`${p.createdAt}`.as("phase_created_at"),
        updatedAt: sql<string>`${p.updatedAt}`.as("phase_updated_at"),
        version: sql<number>`${p.version}`.as("phase_version"),
      },
    })
    .from(codexEntries)
    .leftJoin(p, eq(p.entryId, codexEntries.id))
    .where(eq(codexEntries.projectId, projectId))
    .orderBy(p.createdAt);
  const entries = new Map<string, CodexContextMetadataEntry>();
  const phases: CodexEntryPhase[] = [];
  for (const { entry, phase } of rows) {
    entries.set(entry.id, entry);
    if (phase) phases.push({ ...phase, contentOverride: null });
  }
  return { entries: [...entries.values()], phases };
}

/**
 * AI 文脈の本文 materialize 用 projection。候補選抜後の ID だけを読み込む。
 * 戻り順は呼び出し元の ids 順に揃える。
 */
export async function listCodexEntriesForContextByIds(
  projectId: string,
  ids: readonly string[],
): Promise<CodexContextEntry[]> {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return [];
  const rows = await db
    .select(codexContextEntrySelection())
    .from(codexEntries)
    .where(
      and(
        eq(codexEntries.projectId, projectId),
        inArray(codexEntries.id, uniqueIds),
      ),
    );
  const byId = new Map(rows.map((row) => [row.id, row] as const));
  return uniqueIds.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
}

/** timelapse ベースライン記録用: id + content (PM JSON) のみ。 */
export async function listCodexContentsForBaseline(
  projectId: string,
): Promise<Array<{ id: string; content: string }>> {
  return db
    .select({ id: codexEntries.id, content: codexEntries.content })
    .from(codexEntries)
    .where(eq(codexEntries.projectId, projectId));
}

export async function listCodexEntriesForReadings(projectId: string) {
  return db
    .select({
      id: codexEntries.id,
      type: codexEntries.type,
      name: codexEntries.name,
      aliases: codexEntries.aliases,
      readings: codexEntries.readings,
      contextMode: codexEntries.contextMode,
    })
    .from(codexEntries)
    .where(eq(codexEntries.projectId, projectId));
}

export async function listCodexEntriesForRename(projectId: string) {
  return db
    .select({
      id: codexEntries.id,
      name: codexEntries.name,
      version: codexEntries.version,
      summary: codexEntries.summary,
      content: codexEntries.content,
      notes: codexEntries.notes,
    })
    .from(codexEntries)
    .where(eq(codexEntries.projectId, projectId));
}

export async function getCodexEntry(
  projectId: string,
  id: string,
): Promise<CodexEntry | undefined> {
  const rows = await db
    .select()
    .from(codexEntries)
    .where(and(eq(codexEntries.id, id), eq(codexEntries.projectId, projectId)));
  return rows[0];
}

export async function createCodexEntry(
  data: Pick<NewCodexEntry, "id" | "projectId" | "type" | "name"> &
    Partial<
      Pick<
        NewCodexEntry,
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
        | "sourceChatMessageId"
      >
    >,
  opts?: {
    summaryForm?: "stored";
    suppressImeExport?: boolean;
    writeContext?: CanonicalWriteContext;
    linkReceiptId?: string;
    /** Only the scan import passes this (see `runScanStagingMutation`). */
    scanStagingImport?: boolean;
  },
): Promise<CodexEntryWriteResult> {
  const writeContext = opts?.writeContext ?? createCanonicalWriteContext();
  const write = async (): Promise<CodexEntryWriteResult> => {
    const result = await invoke<NativeCodexWriteResult>("codex_create", {
      payload: {
        ...writeContext,
        ...(opts?.linkReceiptId ? { linkReceiptId: opts.linkReceiptId } : {}),
        canonicalPayload: {
          type: data.type,
          name: data.name,
          parentId: data.parentId ?? null,
        },
        entryId: data.id,
        projectId: data.projectId,
        surface: "manual",
        typeSlug: data.type,
        name: data.name,
        summary: data.summary ?? null,
        ...(opts && Object.hasOwn(opts, "summaryForm")
          ? { summaryForm: opts.summaryForm }
          : {}),
        content: data.content ?? null,
        aliases: data.aliases ?? null,
        excludedAliases: data.excludedAliases ?? null,
        readings: data.readings ?? null,
        tagsCache: data.tagsCache ?? null,
        parentId: data.parentId ?? null,
        contextMode: data.contextMode ?? null,
        icon: data.icon ?? null,
        childrenBudget: data.childrenBudget ?? null,
        notes: data.notes ?? null,
        sourceChatMessageId: data.sourceChatMessageId ?? null,
        model: null,
        chatMessageId: null,
        traceId: null,
        authorshipSpans: [],
        ...(opts?.scanStagingImport ? { requireScanStaging: true } : {}),
      },
    });
    scheduleMentionBackfill(data.projectId);
    const created = await getCodexEntry(data.projectId, result.entityId);
    if (!created)
      throw new Error(`Codex entry ${result.entityId} was not created`);
    scheduleCodexIndex(created.id);
    if (!opts?.suppressImeExport) scheduleImeExportRefresh(data.projectId);
    return attachWriteReceipt(created, {
      ...(result.brokenLinks ? { brokenLinks: result.brokenLinks } : {}),
      ...(result.skippedLinks ? { skippedLinks: result.skippedLinks } : {}),
      ...(result.linksExpired ? { linksExpired: true } : {}),
      changeEventUid: result.changeEventUid,
      maintenanceTransactionId: result.maintenanceTransactionId,
      undoJournalId: result.undoJournalId,
    });
  };
  if (opts?.scanStagingImport) {
    return runScanStagingMutation(data.projectId, write);
  }
  if (data.content === undefined) {
    return runOrdinaryTimelapseMutation(data.projectId, write);
  }
  return runOrdinaryTimelapseBodyReplacement(
    {
      projectId: data.projectId,
      documentIdentity: {
        projectId: data.projectId,
        domain: "codex",
        entityType: "codex_entry",
        entityId: data.id,
      },
    },
    { commit: write, project: async (created) => created },
  );
}

type CodexEntryUpdateData = Partial<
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

function codexUpdateCanonicalPayload(
  current: CodexEntry,
  data: CodexEntryUpdateData,
  hasSummaryForm: boolean,
): { fields: string[]; diffs?: Record<string, BodyDiff> } {
  const fields = Object.keys(data).sort();
  const diffs: Record<string, BodyDiff> = {};
  if (data.content !== undefined) {
    const diff = computeDocDiff(current.content ?? "", data.content ?? "");
    if (diff) diffs.content = diff;
  }
  if (data.summary !== undefined) {
    const diff = computeBodyDiff(
      summaryDisplay(current.summary),
      hasSummaryForm
        ? summaryDisplay(data.summary)
        : summaryLF(data.summary ?? ""),
    );
    if (diff) diffs.summary = diff;
  }
  return Object.keys(diffs).length > 0 ? { fields, diffs } : { fields };
}

export interface CodexSaveBase {
  baseVersion?: number;
  retryAfterTagChange?: () => Promise<number | undefined>;
}

interface CodexEntryUpdateOptions extends CodexSaveBase {
  summaryForm?: "stored";
  suppressImeExport?: boolean;
  writeContext?: CanonicalWriteContext;
  /** Only the scan import passes this (see `runScanStagingMutation`). */
  scanStagingImport?: boolean;
  /** Opaque proof source issued by the loaded TipTap document. */
  timelapseDocument?: TimelapseDocumentRef;
  /** Draft was admitted before a lifecycle lease began draining autosaves. */
  preexistingDraft?: boolean;
  /**
   * 作者自身の editor の autosave が content の捕捉と同じ同期区間で開いた hold
   * （EAR-12）。付けると replacement fence を取らず editor を read-only にしない。
   * 付けない呼び手（undo／import／agent／mount など外部の書き換え）は従来の fence。
   * 引き取った後の release はこの api が行い、届かなかった経路は呼び手が行う。
   */
  ownSaveCapture?: TimelapseOwnSaveCapture;
  /**
   * 読み登録の read-modify-write で照合した取得時表記。指定された場合、version
   * を増やさない legacy writer による改名・alias・除外・読み変更も比較検出する。
   */
  baseSurface?: Pick<
    CodexEntry,
    "name" | "aliases" | "excludedAliases" | "readings"
  >;
}

interface CodexUpdateCommit {
  result: NativeCodexWriteResult;
}

async function commitCodexEntryUpdate(
  projectId: string,
  id: string,
  data: CodexEntryUpdateData,
  opts: CodexEntryUpdateOptions | undefined,
  coverage: TimelapseCoverageProof | undefined,
): Promise<CodexUpdateCommit | null> {
  if (
    Object.prototype.hasOwnProperty.call(data, "contextMode") &&
    data.contextMode !== "always" &&
    data.contextMode !== "mentioned"
  ) {
    // Base visibility is inherited by phases. Record the fail-closed marker
    // before a hidden/suppressed/unknown mode can become observable.
    await markImpactBaselinePhasesRestricted(id);
  }
  const current = await getCodexEntry(projectId, id);
  if (!current) return null;
  // Native writers always use OCC. Preserve the legacy surface comparison before
  // crossing the boundary so a stale read-modify-write cannot overwrite a rename.
  const baseSurface = opts?.baseSurface;
  if (
    baseSurface &&
    (current.name !== baseSurface.name ||
      current.aliases !== baseSurface.aliases ||
      current.excludedAliases !== baseSurface.excludedAliases ||
      current.readings !== baseSurface.readings)
  ) {
    throw new CodexVersionConflictError(id);
  }
  const baseVersion = opts?.baseVersion ?? current.version;
  const writeContext = opts?.writeContext ?? createCanonicalWriteContext();
  const hasSummaryForm =
    opts !== undefined && Object.hasOwn(opts, "summaryForm");
  let result: NativeCodexWriteResult;
  try {
    result = await invoke<NativeCodexWriteResult>("codex_update", {
      payload: {
        ...writeContext,
        canonicalPayload: codexUpdateCanonicalPayload(
          current,
          data,
          hasSummaryForm,
        ),
        ...(hasSummaryForm ? { summaryForm: opts.summaryForm } : {}),
        projectId,
        surface: "manual",
        entryId: id,
        baseVersion,
        ...(opts?.scanStagingImport ? { requireScanStaging: true } : {}),
        ...(data.type !== undefined ? { typeSlug: data.type } : {}),
        ...(data.name !== undefined ? { name: nativeNullable(data.name) } : {}),
        ...(data.summary !== undefined
          ? {
              summary:
                hasSummaryForm ||
                writeContext.authorityRoute === "history-replay"
                  ? data.summary
                  : nativeNullable(data.summary),
            }
          : {}),
        ...(data.content !== undefined
          ? {
              content: nativeNullable(data.content),
              ...(coverage ? { timelapseDocStepCoverage: coverage } : {}),
            }
          : {}),
        ...(data.aliases !== undefined
          ? { aliases: nativeNullable(data.aliases) }
          : {}),
        ...(data.excludedAliases !== undefined
          ? { excludedAliases: nativeNullable(data.excludedAliases) }
          : {}),
        ...(data.readings !== undefined
          ? { readings: nativeNullable(data.readings) }
          : {}),
        ...(data.tagsCache !== undefined
          ? { tagsCache: nativeNullable(data.tagsCache) }
          : {}),
        ...(data.parentId !== undefined
          ? { parentId: nativeNullable(data.parentId) }
          : {}),
        ...(data.contextMode !== undefined
          ? { contextMode: nativeNullable(data.contextMode) }
          : {}),
        ...(data.icon !== undefined ? { icon: nativeNullable(data.icon) } : {}),
        ...(data.childrenBudget !== undefined
          ? { childrenBudget: nativeNullable(data.childrenBudget) }
          : {}),
        ...(data.notes !== undefined
          ? { notes: nativeNullable(data.notes) }
          : {}),
        model: null,
        chatMessageId: null,
        traceId: null,
        authorshipSpans: null,
        authorshipSpanLanes: null,
      },
    });
  } catch (error) {
    const message = String(error);
    if (message.toLowerCase().includes("version conflict")) {
      const prefix = `Codex entry '${id}' version conflict: expected ${baseVersion} but database has `;
      const actualVersion = message.slice(prefix.length);
      throw new CodexVersionConflictError(
        id,
        message.startsWith(prefix) &&
          /^-?\d+$/.test(actualVersion) &&
          actualVersion !== String(baseVersion) &&
          error instanceof IpcInvokeError &&
          error.code === "UNKNOWN",
      );
    }
    throw error;
  }
  return { result };
}

// 確定した書込みの通知を済ませてから、呼び手に読み直しの結果を伝える。
class CodexEntryUnverifiedMarker {
  constructor(readonly error: CodexEntryWriteUnverifiedError) {}
}

async function projectCodexEntryUpdate(
  projectId: string,
  id: string,
  data: CodexEntryUpdateData,
  opts: CodexEntryUpdateOptions | undefined,
  committed: CodexUpdateCommit | null,
): Promise<CodexEntryWriteResult | CodexEntryUnverifiedMarker | undefined> {
  if (!committed) return undefined;
  let updated: CodexEntry | undefined;
  let unverified: CodexEntryUnverifiedMarker | undefined;
  try {
    updated = await getCodexEntry(projectId, id);
  } catch (cause) {
    try {
      updated = await getCodexEntry(projectId, id);
    } catch {
      unverified = new CodexEntryUnverifiedMarker(
        new CodexEntryWriteUnverifiedError(id, committed.result.version, cause),
      );
    }
  }
  if (!updated && !unverified) return undefined;

  const followUp = (run: () => void) => {
    if (!unverified) return run();
    try {
      run();
    } catch {
      debugLog.warn("Codex", "書込みの後の処理を完了できなかった");
    }
  };
  const related = committed.result.relatedForeshadows;
  if (related?.length) {
    followUp(() =>
      publishAuthoritativeForeshadowRows(related.map(normalizeForeshadowRow)),
    );
  }

  // If name/aliases/excludedAliases changed, body-mention cache may be stale
  if (
    data.name !== undefined ||
    data.aliases !== undefined ||
    data.excludedAliases !== undefined
  ) {
    followUp(() => void enqueueRescan(id));
    // 上の走査は、この項目が出ている場面だけを急いで直す。新しい呼び名が
    // ほかの場面に出る分と、走査中に続いた変更の分は、予約で補う。
    followUp(() => scheduleMentionBackfill(projectId));
  }

  // 埋め込み対象 (name/aliases/summary/content) または索引に保存する種別の更新で再索引する。
  // notes/icon/contextMode 等のみの更新では発火しない。
  if (
    data.type !== undefined ||
    data.name !== undefined ||
    data.aliases !== undefined ||
    data.summary !== undefined ||
    data.content !== undefined
  ) {
    followUp(() => scheduleCodexIndex(id));
  }

  if (affectsImeExport(data) && !opts?.suppressImeExport)
    followUp(() => scheduleImeExportRefresh(projectId));

  if (!updated) return unverified;
  return attachWriteReceipt(
    attachWrittenVersion(updated, committed.result.version),
    {
      changeEventUid: committed.result.changeEventUid,
      maintenanceTransactionId: committed.result.maintenanceTransactionId,
      undoJournalId: committed.result.undoJournalId,
    },
  );
}

export async function updateCodexEntry(
  projectId: string,
  id: string,
  data: CodexEntryUpdateData,
  opts?: CodexEntryUpdateOptions,
): Promise<CodexEntryWriteResult | undefined> {
  const outcome = await runCodexEntryWrite(projectId, id, data, opts);
  if (outcome instanceof CodexEntryUnverifiedMarker) throw outcome.error;
  return outcome;
}

function runCodexEntryWrite(
  projectId: string,
  id: string,
  data: CodexEntryUpdateData,
  opts?: CodexEntryUpdateOptions,
): Promise<CodexEntryWriteResult | CodexEntryUnverifiedMarker | undefined> {
  const commit = async (coverage: TimelapseCoverageProof | undefined) => {
    try {
      return await commitCodexEntryUpdate(projectId, id, data, opts, coverage);
    } catch (error) {
      // 同じ保存の capture を閉じる前に、版の拒否だけ一度送り直す。
      if (!(error instanceof CodexVersionConflictError && error.nativeMismatch))
        throw error;
      // 再読できなければタグだけの変更とは確かめられず、元の版の拒否が残る。
      const baseVersion = await opts
        ?.retryAfterTagChange?.()
        .catch(() => undefined);
      if (baseVersion === undefined) throw error;
      return commitCodexEntryUpdate(
        projectId,
        id,
        data,
        { ...opts, baseVersion },
        coverage,
      );
    }
  };
  const project = (committed: CodexUpdateCommit | null) =>
    projectCodexEntryUpdate(projectId, id, data, opts, committed);

  if (opts?.scanStagingImport) {
    return runScanStagingMutation(projectId, async () =>
      project(await commit(undefined)),
    );
  }

  if (data.content !== undefined && opts?.ownSaveCapture) {
    return runTimelapseEditorBodyWrite(
      {
        projectId,
        allowDegraded: true,
        documentIdentity: {
          projectId,
          domain: "codex",
          entityType: "codex_entry",
          entityId: id,
        },
        capture: opts.ownSaveCapture,
        ...(opts.preexistingDraft ? { preexistingDraft: true } : {}),
      },
      {
        commit: () => commit(undefined),
        didCommit: (committed) => committed !== null,
        project,
      },
    );
  }

  if (data.content !== undefined) {
    return runTimelapseBodyWrite(
      {
        projectId,
        allowDegraded: true,
        content: data.content ?? "",
        documentIdentity: {
          projectId,
          domain: "codex",
          entityType: "codex_entry",
          entityId: id,
        },
        ...(opts?.timelapseDocument
          ? { coverageReceipt: opts.timelapseDocument }
          : {}),
        ...(opts?.preexistingDraft ? { preexistingDraft: true } : {}),
      },
      {
        commit,
        didCommit: (committed) => committed !== null,
        project,
      },
    );
  }

  return runOrdinaryTimelapseMutation(
    projectId,
    async () => project(await commit(undefined)),
    {
      ...(opts?.preexistingDraft ? { preexistingDraft: true } : {}),
      didCommit: (updated) => updated !== undefined,
    },
  );
}

export async function deleteCodexEntry(
  projectId: string,
  id: string,
  opts?: {
    writeContext?: CanonicalWriteContext;
    baseVersion?: number;
    collectLinks?: boolean;
  },
): Promise<
  | (CanonicalWriteReceipt & {
      linkSnapshot?: LinkSnapshot;
      deletedEntry?: CodexEntry;
      deletedPhases?: DeletedCodexPhase[] | "unreadable";
      deletedStickies?: CodexDeleteResult["deletedStickies"];
      deletedStickiesUnreadable?: boolean;
      deletedContextMode?: string;
      deletedReadings?: string | null;
    })
  | undefined
> {
  const deletionAuthority = tryAcquireChatAnchorDeletionLease();
  if (!deletionAuthority) throw new ChatAnchorDeletionBlockedError();
  try {
    const remove = async () => {
      chatPersistenceDeletionGuard.assertDeletionAllowed();
      const existing = await getCodexEntry(projectId, id);
      // 通常削除で対象が既に無ければ、書かずに一覧だけ同期する。
      if (!existing && !opts?.writeContext) return undefined;
      const baseVersion = opts?.baseVersion ?? existing?.version;
      if (baseVersion === undefined) return undefined;
      const writeContext = opts?.writeContext ?? createCanonicalWriteContext();
      const result = await invoke<CodexDeleteResult>("codex_delete", {
        payload: {
          ...writeContext,
          ...(opts?.collectLinks ? { collectLinks: true } : {}),
          canonicalPayload: {
            name: existing?.name ?? null,
            type: existing?.type ?? null,
          },
          projectId,
          surface: "manual",
          entryId: id,
          baseVersion,
        },
      });
      notifyCodexAnchorDeletedIfRegistered(id);
      // 重なっていた長い名前が無くなると、短い名前が新しく当たる場面がある。
      scheduleMentionBackfill(projectId);
      scheduleImeExportRefresh(projectId);
      const phases = result.deletedPhases;
      return {
        deletedPhases:
          Array.isArray(phases) &&
          phases.every(
            (phase) =>
              phase?.entryId === id &&
              typeof phase.id === "string" &&
              (phase.contextModeOverride === null ||
                typeof phase.contextModeOverride === "string") &&
              Array.isArray(phase.detailOverrides),
          )
            ? phases
            : ("unreadable" as const),
        linkSnapshot: result.linkSnapshot,
        deletedStickies: result.deletedStickies,
        deletedStickiesUnreadable: result.deletedStickiesUnreadable,
        ...(existing?.version === baseVersion
          ? {
              deletedEntry: existing,
              deletedContextMode: existing.contextMode,
              deletedReadings: existing.readings,
            }
          : {}),
        changeEventUid: result.changeEventUid,
        maintenanceTransactionId: result.maintenanceTransactionId,
        undoJournalId: result.undoJournalId,
      };
    };
    return await runOrdinaryTimelapseMutation(projectId, remove, {
      didCommit: (receipt) => receipt !== undefined,
    });
  } finally {
    deletionAuthority.release();
  }
}

export async function listCodexEntriesByMessageId(
  messageId: string,
): Promise<CodexEntry[]> {
  return db
    .select()
    .from(codexEntries)
    .where(eq(codexEntries.sourceChatMessageId, messageId));
}
