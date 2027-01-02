import { db } from "@/db/client";
import {
  codexEntries,
  codexEntryPhases,
  codexPhaseDetailOverrides,
  codexDetailDefinitions,
  type CodexEntryPhase,
  type CodexPhaseDetailOverride,
} from "@/db/schema";
import { eq, inArray } from "drizzle-orm";
import { invoke } from "@/lib/tauri";
import { isVersionConflictError } from "@/lib/versionConflict";
import { attachWrittenVersion } from "./writtenVersion";
import { attachNativeMutationMetadata } from "@/lib/nativeMutationMetadata";
import { getRecorderSessionId } from "@/features/timelapse/recorder";
import {
  clearImpactBaselinePhaseDeletion,
  markImpactBaselinePhasesRestricted,
  markImpactBaselinePhaseVisible,
  markImpactBaselinePhaseVisibleDeleted,
} from "./impactBaselineVisibility";
import { PhaseVersionConflictError } from "./phaseOcc";
import { PhaseEntryWriteUnverifiedError } from "./phaseExclusion";
import {
  createCanonicalWriteContext,
  type CanonicalWriteContext,
} from "@/features/native-writes/writeContext";
import { runOrdinaryTimelapseMutation } from "@/features/timelapse/bodyWriteMode";
import { runScanStagingMutation } from "@/features/concurrency/mutationAuthority";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";

export type { CodexEntryPhase, CodexPhaseDetailOverride };

function isAiVisibleMode(mode: unknown): boolean {
  return mode === "always" || mode === "mentioned";
}

async function resolveEntryProjectId(
  entryId: string,
): Promise<string | undefined> {
  return (
    await db
      .select({ projectId: codexEntries.projectId })
      .from(codexEntries)
      .where(eq(codexEntries.id, entryId))
      .limit(1)
  )[0]?.projectId;
}

async function entryPhaseSetIsProvablyVisible(
  entryId: string,
): Promise<boolean> {
  const [entryRows, phases] = await Promise.all([
    db
      .select({ contextMode: codexEntries.contextMode })
      .from(codexEntries)
      .where(eq(codexEntries.id, entryId)),
    listPhasesByEntry(entryId),
  ]);
  return (
    isAiVisibleMode(entryRows[0]?.contextMode) &&
    phases.every(
      (phase) =>
        phase.contextModeOverride === null ||
        isAiVisibleMode(phase.contextModeOverride),
    )
  );
}

export async function listPhasesByEntry(
  entryId: string,
): Promise<CodexEntryPhase[]> {
  return db
    .select()
    .from(codexEntryPhases)
    .where(eq(codexEntryPhases.entryId, entryId))
    .orderBy(codexEntryPhases.createdAt);
}

export async function listPhasesByEntryIds(
  entryIds: string[],
): Promise<CodexEntryPhase[]> {
  if (entryIds.length === 0) return [];
  return db
    .select()
    .from(codexEntryPhases)
    .where(inArray(codexEntryPhases.entryId, entryIds))
    .orderBy(codexEntryPhases.createdAt);
}

export async function getPhase(
  id: string,
): Promise<CodexEntryPhase | undefined> {
  const rows = await db
    .select()
    .from(codexEntryPhases)
    .where(eq(codexEntryPhases.id, id));
  return rows[0];
}

type CreatePhaseData = {
  id: string;
  entryId: string;
  anchorNodeId?: string | null;
  label: string;
  summaryOverride?: string | null;
  contentOverride?: string | null;
  contextModeOverride?: string | null;
  version?: number;
  createdAt?: string;
  updatedAt?: string;
};

/** 欄の定義が今もある独自項目だけを返す（段階の削除の取り消しで使う）。 */
export async function filterOverridesWithDefinition<
  T extends { definitionId: string },
>(overrides: T[]): Promise<T[]> {
  const rows = await db
    .select({ id: codexDetailDefinitions.id })
    .from(codexDetailDefinitions)
    .where(
      inArray(
        codexDetailDefinitions.id,
        overrides.map((override) => override.definitionId),
      ),
    );
  const existing = new Set(rows.map((row) => row.id));
  return overrides.filter((override) => existing.has(override.definitionId));
}

/** 書込みの相手の項目。項目が分かるまでは entryId が無く、どの項目の待ちでも待つ。 */
type StageWriteToken = { entryId?: string };

// 進行中の段階の書込み。値は、その書込みが確定した後に済む Promise。
const stageWritesInFlight = new Map<StageWriteToken, Promise<void>>();
// 最後に確定した段階の保存が失敗した項目。同じ項目の保存が後で成功すると外れる。
const entriesWithFailedStageWrite = new Set<string>();

/**
 * 段階の書込みを項目ごとの帳簿に載せる。切替・終了が待つ編集中の書込みの列には入れず、
 * 項目の複製と取り込みだけが waitEntryStageWrites で待つ。呼び手へは元の Promise を返す。
 */
function trackStageWrite<T>(
  token: StageWriteToken,
  write: Promise<T>,
): Promise<T> {
  const done = write.then(
    (value) =>
      settleStageWrite(
        token,
        value === undefined ||
          value === false ||
          (typeof value === "object" &&
            value !== null &&
            "deleted" in value &&
            value.deleted === false)
          ? "none"
          : "saved",
      ),
    (error: unknown) =>
      settleStageWrite(
        token,
        // 書込みは確定している（読み直しだけが失敗した）ので、失敗には数えない。
        error instanceof PhaseEntryWriteUnverifiedError ? "saved" : "failed",
      ),
  );
  stageWritesInFlight.set(token, done);
  return write;
}

function settleStageWrite(
  token: StageWriteToken,
  result: "saved" | "failed" | "none",
): void {
  stageWritesInFlight.delete(token);
  const { entryId } = token;
  // 何も書かなかった結果（対象の段階が無い、削除の対象が無い）は、どちらにも数えない。
  if (entryId === undefined || result === "none") return;
  if (result === "saved") entriesWithFailedStageWrite.delete(entryId);
  else entriesWithFailedStageWrite.add(entryId);
}

function stageWritesOf(entryId: string): Promise<void>[] {
  return [...stageWritesInFlight]
    .filter(
      ([token]) => token.entryId === undefined || token.entryId === entryId,
    )
    .map(([, done]) => done);
}

/** この項目（と相手の項目が分からないもの）の段階の書込みが進行中か。 */
export function hasEntryStageWrites(entryId: string): boolean {
  return stageWritesOf(entryId).length > 0;
}

/**
 * 項目の段階の書込みが終わるまで待つ（待つ間に始まった書込みも含む）。
 * 相手の項目が分からない書込みは、どの項目の待ちでも待つ。
 * 最後に確定した段階の保存が失敗していれば false を返す。
 */
export async function waitEntryStageWrites(entryId: string): Promise<boolean> {
  let waiting = stageWritesOf(entryId);
  while (waiting.length > 0) {
    await Promise.all(waiting);
    waiting = stageWritesOf(entryId);
  }
  return !entriesWithFailedStageWrite.has(entryId);
}

type PhaseReplay = { origin: "undo" | "redo"; originalTransactionId: string };

function createPhaseReplayContext(replay: PhaseReplay) {
  const requestId = crypto.randomUUID();
  return {
    requestId,
    sessionId: getRecorderSessionId(),
    eventUid: requestId,
    origin: replay.origin,
    originalTransactionId: replay.originalTransactionId,
  };
}

export function createPhase(
  data: CreatePhaseData,
  options?: Parameters<typeof createPhaseWrite>[1],
): Promise<CodexEntryPhase> {
  return trackStageWrite(
    { entryId: data.entryId },
    createPhaseWrite(data, options),
  );
}

async function createPhaseWrite(
  data: CreatePhaseData,
  options: {
    writeContext?: CanonicalWriteContext;
    /** Only the scan import passes this (see `runScanStagingMutation`). */
    scanStagingImport?: boolean;
    replay?: PhaseReplay;
    storedSummaryForm?: boolean;
  } = {},
): Promise<CodexEntryPhase> {
  let projectId = await resolveEntryProjectId(data.entryId);
  if (!projectId) {
    throw new Error(`Codex entry '${data.entryId}' not found`);
  }
  const run = options.scanStagingImport
    ? runScanStagingMutation
    : runOrdinaryTimelapseMutation;
  const outcome = await run(projectId, async () => {
    if (Object.prototype.hasOwnProperty.call(data, "contentOverride")) {
      const recheckedProjectId = await resolveEntryProjectId(data.entryId);
      if (!recheckedProjectId || recheckedProjectId !== projectId) {
        throw new Error(
          `Codex entry '${data.entryId}' changed Project while Phase creation waited`,
        );
      }
      projectId = recheckedProjectId;
    }
    const contextMode = data.contextModeOverride ?? null;
    if (contextMode !== null && !isAiVisibleMode(contextMode)) {
      // Restriction inheritance can affect every later baseline phase. Persist
      // the fail-closed marker before the row becomes active.
      await markImpactBaselinePhasesRestricted(data.entryId);
    }
    const createdAt = data.createdAt ?? new Date().toISOString();
    let written:
      | { version?: number; maintenanceTransactionId?: string }
      | null
      | undefined;
    try {
      written = await invoke<{
        version?: number;
        maintenanceTransactionId?: string;
      } | null>("codex_mutate", {
        payload: {
          operation: "phase.create",
          projectId,
          ...(options.replay
            ? createPhaseReplayContext(options.replay)
            : (options.writeContext ?? createCanonicalWriteContext())),
          surface: "manual",
          phaseId: data.id,
          entryId: data.entryId,
          anchorNodeId: data.anchorNodeId ?? null,
          label: data.label,
          summaryOverride: data.summaryOverride ?? null,
          ...(options.storedSummaryForm &&
          typeof data.summaryOverride === "string"
            ? { summaryForm: "stored" }
            : {}),
          contentOverride: data.contentOverride ?? null,
          contextModeOverride: data.contextModeOverride ?? null,
          version: data.version ?? 0,
          createdAt,
          detailOverrides: [],
          ...(options.scanStagingImport ? { requireScanStaging: true } : {}),
        },
      });
    } catch (error) {
      const existing = await getPhase(data.id).catch(() => undefined);
      if (
        options.replay
          ? String(error).toLowerCase().includes("version conflict")
          : Boolean(existing)
      ) {
        throw new PhaseVersionConflictError(
          data.id,
          options.replay ? error : undefined,
        );
      }
      throw error;
    }
    let created: CodexEntryPhase | undefined;
    try {
      created = await getPhase(data.id);
      if (!created) throw new Error(`Failed to create Phase '${data.id}'`);
    } catch (cause) {
      return new PhaseEntryUnverifiedMarker(
        new PhaseEntryWriteUnverifiedError(data.id, written?.version, cause),
      );
    }
    if (isAiVisibleMode(contextMode)) {
      // Failure only leaves a conservative stale restriction marker.
      await markImpactBaselinePhaseVisible(data.entryId, data.id).catch(
        () => {},
      );
    } else {
      await clearImpactBaselinePhaseDeletion(data.entryId, data.id).catch(
        () => {},
      );
    }
    return attachNativeMutationMetadata(
      attachWrittenVersion(created, written?.version),
      written,
    );
  });
  if (outcome instanceof PhaseEntryUnverifiedMarker) throw outcome.error;
  return outcome;
}

// 確定した書込みの通知を済ませてから、読み直しの結果を呼び手に伝える。
class PhaseEntryUnverifiedMarker {
  constructor(readonly error: PhaseEntryWriteUnverifiedError) {}
}

export function updatePhase(
  id: string,
  data: UpdatePhaseData,
  opts: Parameters<typeof updatePhaseWrite>[3],
): Promise<CodexEntryPhase | undefined> {
  const token: StageWriteToken = {};
  return trackStageWrite(token, updatePhaseWrite(token, id, data, opts));
}

type UpdatePhaseData = Partial<
  Pick<
    CodexEntryPhase,
    | "label"
    | "anchorNodeId"
    | "summaryOverride"
    | "contentOverride"
    | "contextModeOverride"
  >
>;

async function updatePhaseWrite(
  token: StageWriteToken,
  id: string,
  data: UpdatePhaseData,
  opts: {
    baseVersion: number;
    preexistingDraft?: boolean;
    replay?: PhaseReplay;
    storedSummaryForm?: boolean;
  },
): Promise<CodexEntryPhase | undefined> {
  const changesContextMode = Object.prototype.hasOwnProperty.call(
    data,
    "contextModeOverride",
  );
  let current = await getPhase(id);
  const projectId =
    (current && (await resolveEntryProjectId(current.entryId))) ??
    (opts.replay ? getCurrentProjectId() : undefined);
  if (!projectId || (!current && !opts.replay)) return undefined;
  if (current) token.entryId = current.entryId;
  const outcome = await runOrdinaryTimelapseMutation(
    projectId,
    async () => {
      if (data.contentOverride !== undefined) {
        current = await getPhase(id);
        if (!current && !opts.replay) return undefined;
        if (current) token.entryId = current.entryId;
      }
      const nextContextMode = data.contextModeOverride;
      if (current && changesContextMode && !isAiVisibleMode(nextContextMode)) {
        // null is inherited and therefore not proof of visibility.
        await markImpactBaselinePhasesRestricted(current.entryId);
      }
      let written:
        | { version?: number; maintenanceTransactionId?: string }
        | null
        | undefined;
      try {
        written = await invoke<{
          version?: number;
          maintenanceTransactionId?: string;
        } | null>("codex_mutate", {
          payload: {
            operation: "phase.update",
            projectId,
            ...(opts.replay
              ? createPhaseReplayContext(opts.replay)
              : createCanonicalWriteContext()),
            surface: "manual",
            phaseId: id,
            baseVersion: current ? opts.baseVersion : -1,
            ...(data.label !== undefined ? { label: data.label } : {}),
            ...(data.anchorNodeId !== undefined
              ? { anchorNodeId: data.anchorNodeId }
              : {}),
            ...(data.summaryOverride !== undefined
              ? { summaryOverride: data.summaryOverride }
              : {}),
            ...(opts.storedSummaryForm &&
            typeof data.summaryOverride === "string"
              ? { summaryForm: "stored" }
              : {}),
            ...(data.contentOverride !== undefined
              ? { contentOverride: data.contentOverride }
              : {}),
            ...(data.contextModeOverride !== undefined
              ? { contextModeOverride: data.contextModeOverride }
              : {}),
          },
        });
      } catch (error) {
        if (String(error).toLowerCase().includes("version conflict")) {
          throw new PhaseVersionConflictError(id, error);
        }
        throw error;
      }
      let updated: CodexEntryPhase | undefined;
      try {
        updated = await getPhase(id);
      } catch (cause) {
        try {
          updated = await getPhase(id);
        } catch {
          return new PhaseEntryUnverifiedMarker(
            attachNativeMutationMetadata(
              new PhaseEntryWriteUnverifiedError(id, written?.version, cause),
              written,
            ),
          );
        }
      }
      if (!updated) {
        if (opts.replay) throw new PhaseVersionConflictError(id);
        return undefined;
      }
      if (changesContextMode && isAiVisibleMode(nextContextMode)) {
        // Post-write failure remains fail-closed: Impact will keep redacting.
        await markImpactBaselinePhaseVisible(updated.entryId, id).catch(
          () => {},
        );
      }
      return attachNativeMutationMetadata(
        attachWrittenVersion(updated, written?.version),
        written,
      );
    },
    {
      ...(opts.preexistingDraft ? { preexistingDraft: true } : {}),
      didCommit: (updated) => updated !== undefined,
    },
  );
  if (outcome instanceof PhaseEntryUnverifiedMarker) throw outcome.error;
  return outcome;
}

export function deletePhase(
  id: string,
  opts?: { expectedVersion?: number; replay?: PhaseReplay },
): Promise<boolean> {
  return deletePhaseWithReceipt(id, opts).then((result) => result.deleted);
}

export function deletePhaseWithReceipt(
  id: string,
  opts?: { expectedVersion?: number; replay?: PhaseReplay },
): Promise<{ deleted: boolean; maintenanceTransactionId?: string }> {
  const token: StageWriteToken = {};
  return trackStageWrite(token, deletePhaseWrite(token, id, opts));
}

async function deletePhaseWrite(
  token: StageWriteToken,
  id: string,
  opts?: { expectedVersion?: number; replay?: PhaseReplay },
): Promise<{ deleted: boolean; maintenanceTransactionId?: string }> {
  const phase = await getPhase(id);
  if (!phase) {
    if (opts?.expectedVersion !== undefined) {
      throw new PhaseVersionConflictError(id);
    }
    return { deleted: false };
  }
  token.entryId = phase.entryId;
  if (
    !opts?.replay &&
    opts?.expectedVersion !== undefined &&
    phase.version !== opts.expectedVersion
  ) {
    throw new PhaseVersionConflictError(id);
  }
  const provablyVisible =
    (phase.contextModeOverride === null ||
      isAiVisibleMode(phase.contextModeOverride)) &&
    (await entryPhaseSetIsProvablyVisible(phase.entryId));
  if (!provablyVisible) {
    // Pre-delete failure aborts the mutation. A successful marker with a
    // failed DELETE only causes an extra redaction and cannot expose content.
    await markImpactBaselinePhasesRestricted(phase.entryId);
  }
  const projectId = await resolveEntryProjectId(phase.entryId);
  if (!projectId) return { deleted: false };
  return runOrdinaryTimelapseMutation(projectId, async () => {
    let written: { maintenanceTransactionId?: string } | null | undefined;
    try {
      written = await invoke<{ maintenanceTransactionId?: string } | null>(
        "codex_mutate",
        {
          payload: {
            operation: "phase.delete",
            projectId,
            ...(opts?.replay
              ? createPhaseReplayContext(opts.replay)
              : createCanonicalWriteContext()),
            surface: "manual",
            phaseId: id,
            expectedVersion: opts?.expectedVersion ?? null,
          },
        },
      );
    } catch (error) {
      if (
        opts?.expectedVersion !== undefined &&
        (!opts.replay ||
          String(error).toLowerCase().includes("version conflict"))
      ) {
        throw new PhaseVersionConflictError(
          id,
          opts.replay ? error : undefined,
        );
      }
      throw error;
    }
    if (provablyVisible) {
      // The row is already gone. If this best-effort marker fails, missing
      // provenance makes runImpactReview redact the deletion fail-closed.
      await markImpactBaselinePhaseVisibleDeleted(
        phase.entryId,
        phase.id,
        true,
      ).catch(() => {});
    }
    return {
      deleted: true,
      ...(typeof written?.maintenanceTransactionId === "string"
        ? { maintenanceTransactionId: written.maintenanceTransactionId }
        : {}),
    };
  });
}

export async function listDetailOverridesByPhase(
  phaseId: string,
): Promise<CodexPhaseDetailOverride[]> {
  return db
    .select()
    .from(codexPhaseDetailOverrides)
    .where(eq(codexPhaseDetailOverrides.phaseId, phaseId));
}

export async function listDetailOverridesByPhaseIds(
  phaseIds: string[],
): Promise<CodexPhaseDetailOverride[]> {
  if (phaseIds.length === 0) return [];
  return db
    .select()
    .from(codexPhaseDetailOverrides)
    .where(inArray(codexPhaseDetailOverrides.phaseId, phaseIds));
}

export type PhaseDetailOverrideExactAfter = {
  definitionId: string;
  value: string | null;
};

export type PatchPhaseAggregateInput = {
  phaseId: string;
  baseVersion: number;
  preexistingDraft?: boolean;
  label?: string;
  anchorNodeId?: string | null;
  summary?: string | null;
  content?: string | null;
  contextMode?: string | null;
  /** Exact-after override collection (missing definitions are deleted). */
  detailOverrides: readonly PhaseDetailOverrideExactAfter[];
  replay?: PhaseReplay & { recordedVersion?: number };
};

export type PatchPhaseAggregateResult = {
  phase: CodexEntryPhase;
  overrides: CodexPhaseDetailOverride[];
};

/**
 * Atomically update Phase root fields and replace detail overrides, bumping
 * `codex_entry_phases.version` exactly once under OCC.
 */
export function patchPhaseAggregate(
  input: PatchPhaseAggregateInput,
): Promise<PatchPhaseAggregateResult> {
  const token: StageWriteToken = {};
  return trackStageWrite(token, patchPhaseAggregateWrite(token, input));
}

async function patchPhaseAggregateWrite(
  token: StageWriteToken,
  input: PatchPhaseAggregateInput,
): Promise<PatchPhaseAggregateResult> {
  if (input.replay) {
    const replay = input.replay;
    const projectId = getCurrentProjectId();
    return runOrdinaryTimelapseMutation(
      projectId,
      async () => {
        const written = await invoke<{
          maintenanceTransactionId?: string;
        } | null>("codex_mutate", {
          payload: {
            operation: "phase.aggregate",
            projectId,
            ...createPhaseReplayContext(replay),
            surface: "manual",
            phaseId: input.phaseId,
            // 前提が崩れた段と記録版のない段は、復元の検査を経て必ず拒ませる。
            baseVersion:
              input.baseVersion < 0 ? -1 : (replay.recordedVersion ?? -1),
            ...(input.label !== undefined ? { label: input.label } : {}),
            ...(Object.prototype.hasOwnProperty.call(input, "anchorNodeId")
              ? { anchorNodeId: input.anchorNodeId }
              : {}),
            ...(Object.prototype.hasOwnProperty.call(input, "summary")
              ? { summaryOverride: input.summary ?? null }
              : {}),
            ...(Object.prototype.hasOwnProperty.call(input, "content")
              ? { contentOverride: input.content ?? null }
              : {}),
            ...(Object.prototype.hasOwnProperty.call(input, "contextMode")
              ? { contextModeOverride: input.contextMode ?? null }
              : {}),
            detailOverrides: input.detailOverrides,
          },
        }).catch((error: unknown) => {
          if (isVersionConflictError(error)) {
            throw new PhaseVersionConflictError(input.phaseId, error);
          }
          throw error;
        });
        const phase = await getPhase(input.phaseId);
        if (!phase) throw new PhaseVersionConflictError(input.phaseId);
        const overrides = await listDetailOverridesByPhase(input.phaseId);
        return attachNativeMutationMetadata({ phase, overrides }, written);
      },
      input.preexistingDraft ? { preexistingDraft: true } : undefined,
    );
  }

  let current = await getPhase(input.phaseId);
  if (!current) {
    throw new Error(`Phase '${input.phaseId}' not found`);
  }
  token.entryId = current.entryId;
  let projectId = await resolveEntryProjectId(current.entryId);
  if (!projectId) {
    throw new Error(`Codex entry '${current.entryId}' not found`);
  }
  const patch = async () => {
    if (Object.prototype.hasOwnProperty.call(input, "content")) {
      const rechecked = await getPhase(input.phaseId);
      if (!rechecked) {
        throw new Error(
          `Phase '${input.phaseId}' not found after genesis wait`,
        );
      }
      const recheckedProjectId = await resolveEntryProjectId(rechecked.entryId);
      if (!recheckedProjectId || recheckedProjectId !== projectId) {
        throw new Error(
          `Phase '${input.phaseId}' changed Project while update waited`,
        );
      }
      current = rechecked;
      projectId = recheckedProjectId;
    }

    const changesContextMode = Object.prototype.hasOwnProperty.call(
      input,
      "contextMode",
    );
    const currentPhase = current;
    if (!currentPhase) {
      throw new Error(`Phase '${input.phaseId}' not found after genesis wait`);
    }
    const nextContextMode = changesContextMode
      ? (input.contextMode ?? null)
      : currentPhase.contextModeOverride;
    if (changesContextMode && !isAiVisibleMode(nextContextMode)) {
      await markImpactBaselinePhasesRestricted(currentPhase.entryId);
    }

    let written: { maintenanceTransactionId?: string } | null | undefined;
    try {
      written = await invoke<{ maintenanceTransactionId?: string } | null>(
        "codex_mutate",
        {
          payload: {
            operation: "phase.aggregate",
            projectId,
            ...createCanonicalWriteContext(),
            surface: "manual",
            phaseId: input.phaseId,
            baseVersion: input.baseVersion,
            ...(input.label !== undefined ? { label: input.label } : {}),
            ...(Object.prototype.hasOwnProperty.call(input, "anchorNodeId")
              ? { anchorNodeId: input.anchorNodeId }
              : {}),
            ...(Object.prototype.hasOwnProperty.call(input, "summary")
              ? { summaryOverride: input.summary ?? null }
              : {}),
            ...(Object.prototype.hasOwnProperty.call(input, "content")
              ? { contentOverride: input.content ?? null }
              : {}),
            ...(Object.prototype.hasOwnProperty.call(input, "contextMode")
              ? { contextModeOverride: input.contextMode ?? null }
              : {}),
            detailOverrides: input.detailOverrides,
          },
        },
      );
    } catch (error) {
      const message = String(error);
      if (
        message.includes("Phase version conflict") ||
        message.includes("version conflict")
      ) {
        throw new PhaseVersionConflictError(input.phaseId);
      }
      throw error;
    }
    const phase = await getPhase(input.phaseId);
    if (!phase || phase.version !== input.baseVersion + 1) {
      throw new PhaseVersionConflictError(input.phaseId);
    }
    const overrides = await listDetailOverridesByPhase(input.phaseId);

    if (changesContextMode && isAiVisibleMode(nextContextMode)) {
      await markImpactBaselinePhaseVisible(phase.entryId, phase.id).catch(
        () => {},
      );
    }

    return attachNativeMutationMetadata({ phase, overrides }, written);
  };
  return runOrdinaryTimelapseMutation(
    projectId,
    patch,
    input.preexistingDraft ? { preexistingDraft: true } : undefined,
  );
}

/**
 * @deprecated Product path should use {@link patchPhaseAggregate}. This wrapper
 * loads the current Phase version and exact-after collection then delegates.
 */
export async function upsertDetailOverride(
  phaseId: string,
  definitionId: string,
  value: string | null,
): Promise<CodexPhaseDetailOverride> {
  const phase = await getPhase(phaseId);
  if (!phase) {
    throw new Error(`Phase '${phaseId}' not found`);
  }
  const existing = await listDetailOverridesByPhase(phaseId);
  const detailOverrides = [
    ...existing
      .filter((row) => row.definitionId !== definitionId)
      .map((row) => ({
        definitionId: row.definitionId,
        value: row.value ?? null,
      })),
    { definitionId, value },
  ];
  const { overrides } = await patchPhaseAggregate({
    phaseId,
    baseVersion: phase.version,
    detailOverrides,
  });
  const updated = overrides.find((row) => row.definitionId === definitionId);
  if (!updated) {
    throw new Error(
      `Failed to upsert detail override for phase '${phaseId}' definition '${definitionId}'`,
    );
  }
  return updated;
}

/**
 * @deprecated Product path should use {@link patchPhaseAggregate}. This wrapper
 * loads the current Phase version and exact-after collection then delegates.
 */
export async function deleteDetailOverride(
  phaseId: string,
  definitionId: string,
): Promise<void> {
  const phase = await getPhase(phaseId);
  if (!phase) {
    throw new Error(`Phase '${phaseId}' not found`);
  }
  const existing = await listDetailOverridesByPhase(phaseId);
  const detailOverrides = existing
    .filter((row) => row.definitionId !== definitionId)
    .map((row) => ({
      definitionId: row.definitionId,
      value: row.value ?? null,
    }));
  await patchPhaseAggregate({
    phaseId,
    baseVersion: phase.version,
    detailOverrides,
  });
}
