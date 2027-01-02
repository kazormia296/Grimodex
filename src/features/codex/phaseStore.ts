import { create } from "zustand";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { debugLog, errorDetail } from "@/lib/debugLog";
import type { TreeNodeData } from "@/features/tree/types";
import type { CodexEntry } from "./api";
import * as phaseApi from "./phaseApi";
import {
  isSummaryUnconfirmed,
  markSummaryUnconfirmed,
} from "./summaryConfirmation";
import {
  attachWrittenVersion,
  returnedWrittenVersionOf,
  writtenVersionOf,
} from "./writtenVersion";
import {
  attachNativeMutationMetadata,
  getNativeMutationMetadata,
} from "@/lib/nativeMutationMetadata";
import { isCodexContextModeHiddenFromAi } from "./context/codexVisibilityPolicy";
import {
  beginPhaseCreationExclusion,
  beginPhaseExclusion,
  clearPhaseUnverified,
  markPhaseUnverified,
  PhaseEntryWriteUnverifiedError,
  readEntryBaseContextMode,
} from "./phaseExclusion";
import { isEntryExclusionPending, isEntryUnverified } from "./entryExclusion";
import { createOwnerStickyMemory } from "@/features/editor/stickies/ownerStickyMemory";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import type { CodexEntryPhase, CodexPhaseDetailOverride } from "./phaseApi";
import { PhaseVersionConflictError } from "./phaseOcc";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import {
  resolveCodexState,
  type PhaseResolutionMode,
  type ResolvedCodexState,
} from "./phaseResolver";
import {
  buildSceneTimeIndex,
  linearizeSceneTimeIndex,
  type SceneTimeIndex,
} from "./context/sceneTimeIndex";
import { notifyIfWorkspaceQuarantined } from "@/features/concurrency/notifyWorkspaceQuarantined";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { announcePersistedBinding } from "@/features/editor/editorSaveRegistry";
import {
  createEditorInstanceId,
  type DocumentKey,
} from "@/features/editor/document/documentKey";

export interface PhaseState {
  /** Project-bound async work is allowed to publish only within this epoch. */
  projectEpoch: number;
  phasesByEntry: Record<string, CodexEntryPhase[]>;
  detailOverrides: Record<string, CodexPhaseDetailOverride[]>; // phaseId → overrides
  globalSceneOrder: Map<string, number>;
  /** Mode-independent temporal index used by semantic Phase resolution. */
  sceneTimeIndex: SceneTimeIndex;
  resolvedStates: Record<string, ResolvedCodexState>; // entryId → resolved (キャッシュ)
  resolutionMode: PhaseResolutionMode;
  projectResolutionModeMissing?: boolean;
  cachedNodes: TreeNodeData[];

  resetForProject(): void;
  loadPhasesForEntry(entryId: string): Promise<void>;
  createPhase(data: {
    entryId: string;
    label: string;
    anchorNodeId?: string | null;
    summaryOverride?: string | null;
    contentOverride?: string | null;
    contextModeOverride?: string | null;
  }): Promise<CodexEntryPhase>;
  updatePhase(
    id: string,
    data: Partial<
      Pick<
        CodexEntryPhase,
        | "label"
        | "anchorNodeId"
        | "summaryOverride"
        | "contentOverride"
        | "contextModeOverride"
      >
    >,
    opts?: {
      /** 編集窓が下書きと照合した行。中央の editor の baseVersion とは別。 */
      comparedRow?: CodexEntryPhase;
      baseVersion?: number;
      preexistingDraft?: boolean;
      /**
       * 保存の拒否（衝突以外）を握りつぶして null を返すとき、元の error を
       * 呼び出し側へ渡す。AutoSave が quarantine の印を見分けるのに使う。
       */
      onFailure?: (cause: unknown) => void;
      /** 版の競合で拒まれた時。下書きを持つ欄が帯を出すのに使う。 */
      onConflict?: (cause: PhaseVersionConflictError) => void;
      /** 再照合する呼び手が最終的な版の競合だけを通知する。 */
      callerNotifiesConflict?: boolean;
    },
  ): Promise<CodexEntryPhase | null>;
  deletePhase(id: string): Promise<void>;
  upsertDetailOverride(
    phaseId: string,
    definitionId: string,
    value: string | null,
    /** 下書きを持つ欄へ競合や保存失敗を返し、通知を任せる。 */
    opts?: {
      baseVersion?: number;
      throwOnConflict?: boolean;
      expectedValue?: string | null;
      preexistingDraft?: boolean;
    },
  ): Promise<void>;
  deleteDetailOverride(
    phaseId: string,
    definitionId: string,
    opts?: { baseVersion?: number },
  ): Promise<void>;
  patchPhaseAggregate(
    input: phaseApi.PatchPhaseAggregateInput,
  ): Promise<phaseApi.PatchPhaseAggregateResult | null>;
  recomputeSceneOrder(nodes: TreeNodeData[]): void;
  setResolutionMode(mode: PhaseResolutionMode): void;
  resolveForScene(
    entries: CodexEntry[],
    baseDetails: Map<string, Map<string, string | null>>,
    currentSceneId: string | null,
  ): void;
  getResolvedState(entryId: string): ResolvedCodexState | null;
}

const phaseEntryGenerations = new Map<string, number>();
// 作成した行が手元に無い時は、時期一覧の読み直しか項目の削除確定を待つ。
const unverifiedPhaseLists = new Set<string>();

export function hasUnverifiedPhaseList(ids?: readonly string[]): boolean {
  return ids
    ? ids.some((id) => unverifiedPhaseLists.has(id))
    : unverifiedPhaseLists.size > 0;
}

export function clearUnverifiedPhaseList(entryId: string): void {
  unverifiedPhaseLists.delete(entryId);
}

// 読み込みを出した順の番号と、項目ごとに store へ入った番号。
let phaseLoadSequence = 0;
const appliedPhaseLoads = new Map<string, number>();
const phaseHistoryVersionAliases = new Map<string, Map<number, number>>();

function phaseEntryGeneration(entryId: string): number {
  return phaseEntryGenerations.get(entryId) ?? 0;
}

function invalidatePhaseEntryLoads(entryId: string | undefined): void {
  if (!entryId) return;
  phaseEntryGenerations.set(entryId, phaseEntryGeneration(entryId) + 1);
}

function markPhaseListUnverified(entryId: string): void {
  invalidatePhaseEntryLoads(entryId);
  unverifiedPhaseLists.add(entryId);
}

/** null は確認済みの継承、undefined は書いた版の概要を確認できなかった時。 */
function storedSummaryOf(phase: CodexEntryPhase): string | null | undefined {
  const version = returnedWrittenVersionOf(phase);
  return version !== undefined && phase.version === version
    ? phase.summaryOverride
    : undefined;
}

async function createStoredPhase(
  epoch: number,
  data: Parameters<typeof phaseApi.createPhase>[0],
  options?: Parameters<typeof phaseApi.createPhase>[1],
): Promise<CodexEntryPhase> {
  const { entryId } = data;
  invalidatePhaseEntryLoads(entryId);
  let phase: CodexEntryPhase;
  try {
    phase = await phaseApi.createPhase(data, options);
  } catch (error) {
    if (usePhaseStore.getState().projectEpoch === epoch) {
      if (error instanceof PhaseEntryWriteUnverifiedError) {
        markPhaseListUnverified(entryId);
        if (!options?.replay) {
          toast.error(i18next.t("phase.updateFailed"), {
            id: `phase-create-readback:${epoch}:${entryId}`,
          });
        }
      } else if (!options?.replay && !notifyIfWorkspaceQuarantined(error)) {
        toast.error(i18next.t("phase.updateFailed"));
      }
    }
    throw error;
  }
  if (usePhaseStore.getState().projectEpoch !== epoch) return phase;
  // 独自項目の復元が失敗しても、作成済みの時期は照合に含める。
  invalidatePhaseEntryLoads(entryId);
  usePhaseStore.setState((state) => ({
    phasesByEntry: {
      ...state.phasesByEntry,
      [entryId]: [
        ...(state.phasesByEntry[entryId] ?? []).filter(
          (p) => p.id !== phase.id,
        ),
        phase,
      ],
    },
  }));
  return phase;
}

function findEntryIdForPhase(
  state: PhaseState,
  phaseId: string,
): string | undefined {
  for (const [entryId, phases] of Object.entries(state.phasesByEntry)) {
    if (phases.some((phase) => phase.id === phaseId)) return entryId;
  }
  return undefined;
}

function resolvePhaseHistoryVersion(
  phaseId: string,
  originalVersion: number,
): number {
  const aliases = phaseHistoryVersionAliases.get(phaseId);
  if (!aliases) return originalVersion;
  let version = originalVersion;
  const visited = new Set<number>();
  while (!visited.has(version)) {
    visited.add(version);
    const next = aliases.get(version);
    if (next === undefined || next === version) break;
    version = next;
  }
  return version;
}

function advancePhaseHistoryVersion(
  phaseId: string,
  logicalVersion: number,
  persistedVersion: number,
): void {
  const aliases = phaseHistoryVersionAliases.get(phaseId) ?? new Map();
  aliases.set(logicalVersion, persistedVersion);
  phaseHistoryVersionAliases.set(phaseId, aliases);
}

/**
 * 履歴の段になる独自項目の書込みは、古い段の版もたどれるようにする（間の外の書込みは
 * つながらない）。段にならない書込みで呼ぶと、古い段がその値ごと戻してしまう。
 */
function trackRecordedFieldWrite(phaseId: string, baseVersion: number): void {
  advancePhaseHistoryVersion(phaseId, baseVersion, baseVersion + 1);
}

const phaseFieldsWriterId = createEditorInstanceId("phase-fields");

/**
 * 独自項目だけの書込み。段階の版は進むが要約と本文は変わらないので、開いている欄と
 * 中央に版の進みを知らせる。受け手は、持つ版がこの書込みの照合した版の時だけ進む。
 */
async function patchPhaseFields(input: {
  phaseId: string;
  baseVersion: number;
  detailOverrides: phaseApi.PatchPhaseAggregateInput["detailOverrides"];
  preexistingDraft?: boolean;
  replay?: phaseApi.PatchPhaseAggregateInput["replay"];
}): Promise<phaseApi.PatchPhaseAggregateResult> {
  const result = await phaseApi.patchPhaseAggregate(input);
  const documentKey = {
    kind: "codex",
    id: result.phase.entryId,
    phaseId: input.phaseId,
  } satisfies DocumentKey;
  announcePersistedBinding(
    documentKey,
    phaseFieldsWriterId,
    { ...documentKey, loadedVersion: result.phase.version },
    undefined,
    undefined,
    input.baseVersion,
    input.baseVersion,
  );
  return result;
}

function notifyPhaseDocumentWrite(
  phase: Pick<CodexEntryPhase, "id" | "entryId">,
  opType: string,
): void {
  notifySameRendererDocumentWrite(
    { kind: "codex", id: phase.entryId, phaseId: phase.id },
    { domain: "codex", opType, entityId: phase.id },
  );
}

/**
 * 段階の削除で連鎖して消える付箋の控え（画面のメモリだけ）。`capture` は段階を消す操作の
 * 直前だけで呼び、`restore` は段階を作り直した後に呼ぶ。どちらも throw しない。
 */
/**
 * 独自項目の取り消しとやり直し。今の値が段の前提 `expected` の時だけ `target` にする。
 * undefined は上書きなし（継承）で、null や空文字の行とは別。前提が違うか、書く前に版が
 * 進んでいれば衝突を投げ、段は履歴から外れる。他の失敗は今までどおり段を進める。
 */
function recordDetailOverrideHistory(input: {
  phaseId: string;
  definitionId: string;
  beforeValue: string | null | undefined;
  afterValue: string | null | undefined;
  entryId: string | undefined;
  projectEpoch: number;
  baseVersion: number;
  result: phaseApi.PatchPhaseAggregateResult;
  label: string;
  operation: string;
}): void {
  if (useGlobalHistoryStore.getState().isReplaying) return;
  const originalTransactionId = getNativeMutationMetadata(
    input.result,
  )?.maintenanceTransactionId;
  if (!originalTransactionId) {
    debugLog.error(
      "PhaseStore",
      input.operation,
      "Missing native mutation receipt",
    );
    return;
  }
  trackRecordedFieldWrite(input.phaseId, input.baseVersion);
  const step = {
    phaseId: input.phaseId,
    definitionId: input.definitionId,
    entryId: input.entryId,
    projectEpoch: input.projectEpoch,
    logicalBaseVersion: input.baseVersion,
    originalTransactionId,
  };
  useGlobalHistoryStore.getState().push({
    kind: "phase",
    label: input.label,
    undo: () =>
      replayDetailOverride(
        { ...step, origin: "undo" },
        input.afterValue,
        input.beforeValue,
      ),
    redo: () =>
      replayDetailOverride(
        { ...step, origin: "redo" },
        input.beforeValue,
        input.afterValue,
      ),
  });
}

async function replayDetailOverride(
  step: {
    phaseId: string;
    definitionId: string;
    entryId: string | undefined;
    projectEpoch: number;
    logicalBaseVersion: number;
    originalTransactionId: string;
    origin: "undo" | "redo";
  },
  expected: string | null | undefined,
  target: string | null | undefined,
): Promise<void> {
  const { phaseId, definitionId, entryId, projectEpoch } = step;
  const stale = () => usePhaseStore.getState().projectEpoch !== projectEpoch;
  if (stale()) return;
  try {
    // 読み直す版は値の確認用。書込みには段の版と自分の再生による進みだけを使う。
    const undo = step.origin === "undo";
    const recordedVersion = resolvePhaseHistoryVersion(
      phaseId,
      step.logicalBaseVersion + (undo ? 1 : 0),
    );
    const phase = await phaseApi.getPhase(phaseId);
    const rows = await phaseApi.listDetailOverridesByPhaseIds([phaseId]);
    const row = rows.find((r) => r.definitionId === definitionId);
    const baseVersion =
      phase && (row ? (row.value ?? null) : undefined) === expected
        ? phase.version
        : -1;
    const next = rows
      .filter((r) => r.definitionId !== definitionId)
      .map((r) => ({ definitionId: r.definitionId, value: r.value ?? null }));
    if (target !== undefined) next.push({ definitionId, value: target });
    if (stale()) return;
    invalidatePhaseEntryLoads(entryId);
    const patched = await patchPhaseFields({
      phaseId,
      baseVersion,
      detailOverrides: next,
      replay: {
        origin: step.origin,
        originalTransactionId: step.originalTransactionId,
        recordedVersion,
      },
    });
    if (stale()) return;
    // Undo 後に積み直した段は、元の論理版ではなく再生が作った版を参照する。
    trackRecordedFieldWrite(phaseId, recordedVersion);
    advancePhaseHistoryVersion(
      phaseId,
      step.logicalBaseVersion + (undo ? 0 : 1),
      recordedVersion + 1,
    );
    invalidatePhaseEntryLoads(entryId);
    usePhaseStore.setState((state) => ({
      phasesByEntry: entryId
        ? {
            ...state.phasesByEntry,
            [entryId]: (state.phasesByEntry[entryId] ?? []).map((p) =>
              p.id === phaseId ? patched.phase : p,
            ),
          }
        : state.phasesByEntry,
      detailOverrides: {
        ...state.detailOverrides,
        [phaseId]: patched.overrides,
      },
    }));
  } catch (error) {
    if (
      error instanceof PhaseVersionConflictError ||
      /REPLAY_SUPERSEDED_BY_RESTORE|Change Feed lineage/.test(String(error))
    )
      throw error;
    debugLog.error("PhaseStore", "replayDetailOverride", errorDetail(error));
  }
}

function createPhaseStickyMemory(phase: { id: string; entryId: string }) {
  const memory = createOwnerStickyMemory(getCurrentProjectId());
  return {
    capture: () =>
      memory.capture(phase.id, [
        { kind: "codex", id: phase.entryId, phaseId: phase.id },
      ]),
    restore: () => memory.restore(phase.id),
  };
}

function excludesPhase(mode: string | null | undefined): boolean {
  return mode != null && isCodexContextModeHiddenFromAi(mode);
}

function findStoredPhase(
  phasesByEntry: Record<string, CodexEntryPhase[]>,
  id: string,
): CodexEntryPhase | undefined {
  for (const phases of Object.values(phasesByEntry)) {
    const found = phases.find((p) => p.id === id);
    if (found) return found;
  }
  return undefined;
}

/**
 * 保存で、場面での項目の公開が除外へ変わり得るか。次のいずれかに当たる時に真とする：
 * 変更前の行が分からない、変更後の公開の指定が除外、変更前が公開の明示指定で基本設定が
 * 非公開（または不明。基本設定の保存が進行中・未確認の時も不明とする）の時
 * （継承へ戻す・起点の変更で、基本設定の非公開へ戻り得る）。
 * 公開が広がるだけの保存と、基本設定が公開の項目の保存は対象外。
 */
function mayHideEntryInScene(
  before: CodexEntryPhase | undefined,
  patch: { contextModeOverride?: string | null; anchorNodeId?: string | null },
): boolean {
  const modeChanged =
    patch.contextModeOverride !== undefined &&
    (before === undefined ||
      patch.contextModeOverride !== before.contextModeOverride);
  const anchorChanged =
    patch.anchorNodeId !== undefined &&
    (before === undefined || patch.anchorNodeId !== before.anchorNodeId);
  if (!modeChanged && !anchorChanged) return false;
  if (before === undefined) return true;
  const after =
    patch.contextModeOverride !== undefined
      ? patch.contextModeOverride
      : before.contextModeOverride;
  if (excludesPhase(after)) return true;
  const explicitlyPublic =
    before.contextModeOverride != null &&
    !isCodexContextModeHiddenFromAi(before.contextModeOverride);
  if (!explicitlyPublic) return false;
  // 基本設定の保存が進行中・未確認の間は、読む値を確かめられないので不明として扱う。
  const base =
    isEntryExclusionPending(before.entryId) || isEntryUnverified(before.entryId)
      ? undefined
      : readEntryBaseContextMode(before.entryId);
  return typeof base !== "string" || isCodexContextModeHiddenFromAi(base);
}

function unverifiedRow(
  before: CodexEntryPhase,
  patch: Parameters<typeof phaseApi.updatePhase>[1],
  baseVersion: number,
  error: PhaseEntryWriteUnverifiedError,
  sentStoredSummary = false,
): CodexEntryPhase {
  const row = { ...before };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) Object.assign(row, { [key]: value });
  }
  if (baseVersion === before.version && typeof error.version === "number") {
    row.version = error.version;
  }
  // 保存時に形が変わるのは人の入力の文字列だけ。null と空文字、取り消し・やり直しで送った
  // 値はそのまま保存されるので、読み直せなくても分かっている。
  const summaryUnconfirmed =
    patch.summaryOverride === undefined
      ? isSummaryUnconfirmed(before)
      : Boolean(patch.summaryOverride) && !sentStoredSummary;
  if (summaryUnconfirmed) markSummaryUnconfirmed(row);
  const withVersion = attachWrittenVersion(row, error.version);
  return attachNativeMutationMetadata(
    withVersion,
    getNativeMutationMetadata(error),
  );
}

export const usePhaseStore = create<PhaseState>()((set, get) => ({
  projectEpoch: 0,
  phasesByEntry: {},
  detailOverrides: {},
  globalSceneOrder: new Map(),
  sceneTimeIndex: buildSceneTimeIndex([]),
  resolvedStates: {},
  resolutionMode: "reading",
  cachedNodes: [],

  resetForProject() {
    phaseEntryGenerations.clear();
    unverifiedPhaseLists.clear();
    phaseHistoryVersionAliases.clear();
    set((state) => ({
      projectEpoch: state.projectEpoch + 1,
      phasesByEntry: {},
      detailOverrides: {},
      globalSceneOrder: new Map(),
      sceneTimeIndex: buildSceneTimeIndex(
        [],
        state.sceneTimeIndex.revision + 1,
      ),
      resolvedStates: {},
      resolutionMode: state.resolutionMode,
      cachedNodes: [],
    }));
  },

  async loadPhasesForEntry(entryId) {
    const epoch = get().projectEpoch;
    const entryGeneration = phaseEntryGeneration(entryId);
    const sequence = ++phaseLoadSequence;
    const restartIfSuperseded = (): boolean => {
      const state = get();
      if (state.projectEpoch !== epoch) return true;
      if (phaseEntryGeneration(entryId) === entryGeneration) return false;
      void state.loadPhasesForEntry(entryId);
      return true;
    };
    let phases: CodexEntryPhase[];
    let allOverrides: CodexPhaseDetailOverride[];
    try {
      phases = await phaseApi.listPhasesByEntry(entryId);
      if (restartIfSuperseded()) return;
      const phaseIds = phases.map((p) => p.id);
      allOverrides = await phaseApi.listDetailOverridesByPhaseIds(phaseIds);
      if (restartIfSuperseded()) return;
    } catch {
      return; // DB未接続時などは無視
    }

    const overridesByPhase: Record<string, CodexPhaseDetailOverride[]> = {};
    for (const ov of allOverrides) {
      if (!overridesByPhase[ov.phaseId]) overridesByPhase[ov.phaseId] = [];
      overridesByPhase[ov.phaseId].push(ov);
    }

    if (restartIfSuperseded()) return;
    // 後に出した読み込みがもう入っていれば、この応答は古い。
    if ((appliedPhaseLoads.get(entryId) ?? 0) > sequence) return;
    appliedPhaseLoads.set(entryId, sequence);
    set((state) => {
      if (state.projectEpoch !== epoch) return state;

      // The DB response is authoritative for this entry. Remove every cached
      // override belonging to the prior/current phase set before publishing it,
      // including the empty-result case.
      const nextOverrides = { ...state.detailOverrides };
      for (const phase of state.phasesByEntry[entryId] ?? []) {
        delete nextOverrides[phase.id];
      }
      for (const phase of phases) delete nextOverrides[phase.id];
      Object.assign(nextOverrides, overridesByPhase);
      for (const phase of phases) clearPhaseUnverified(phase.id);
      clearUnverifiedPhaseList(entryId);

      return {
        phasesByEntry: { ...state.phasesByEntry, [entryId]: phases },
        detailOverrides: nextOverrides,
      };
    });
  },

  async createPhase(data) {
    const epoch = get().projectEpoch;
    const id = crypto.randomUUID();
    const finish = beginPhaseCreationExclusion(data.entryId);
    let phase: CodexEntryPhase;
    try {
      phase = await createStoredPhase(epoch, { id, ...data });
      if (get().projectEpoch !== epoch) return phase;
      notifyPhaseDocumentWrite(phase, "phase.create");
    } finally {
      finish();
    }

    if (!useGlobalHistoryStore.getState().isReplaying) {
      const originalTransactionId =
        getNativeMutationMetadata(phase)?.maintenanceTransactionId;
      if (!originalTransactionId) {
        debugLog.error(
          "PhaseStore",
          "createPhase",
          "missing maintenance transaction id",
        );
        return phase;
      }
      const hasSummary = "summaryOverride" in data;
      const summaryOverride = hasSummary ? storedSummaryOf(phase) : null;
      const cap = {
        originalTransactionId,
        phase: { ...phase },
        projectEpoch: epoch,
        // 読み直した行でなく、作成が書いた版。直後の外の変更を取り消しで消さない。
        deleteVersion: writtenVersionOf(phase),
        logicalVersion: writtenVersionOf(phase),
        stickies: createPhaseStickyMemory(phase),
      };
      useGlobalHistoryStore.getState().push({
        kind: "phase",
        label: i18next.t("phase.history.created"),
        entityId: cap.phase.id,
        documentKey: {
          kind: "codex",
          id: cap.phase.entryId,
          phaseId: cap.phase.id,
        },
        async undo() {
          if (get().projectEpoch !== cap.projectEpoch) return;
          const finish = beginPhaseExclusion(cap.phase.id);
          try {
            await cap.stickies.capture();
            if (get().projectEpoch !== cap.projectEpoch) return;
            invalidatePhaseEntryLoads(cap.phase.entryId);
            cap.deleteVersion = resolvePhaseHistoryVersion(
              cap.phase.id,
              cap.logicalVersion,
            );
            await phaseApi.deletePhase(cap.phase.id, {
              expectedVersion: cap.deleteVersion,
              replay: {
                origin: "undo",
                originalTransactionId: cap.originalTransactionId,
              },
            });
            if (get().projectEpoch !== cap.projectEpoch) return;
            invalidatePhaseEntryLoads(cap.phase.entryId);
            set((state) => {
              if (state.projectEpoch !== cap.projectEpoch) return state;
              return {
                phasesByEntry: {
                  ...state.phasesByEntry,
                  [cap.phase.entryId]: (
                    state.phasesByEntry[cap.phase.entryId] ?? []
                  ).filter((p) => p.id !== cap.phase.id),
                },
              };
            });
            notifyPhaseDocumentWrite(cap.phase, "phase.create.undo");
          } finally {
            finish();
          }
        },
        async redo() {
          if (get().projectEpoch !== cap.projectEpoch) return;
          if (summaryOverride === undefined) {
            throw new PhaseVersionConflictError(cap.phase.id);
          }
          const finish = beginPhaseCreationExclusion(cap.phase.entryId);
          try {
            const restored = await createStoredPhase(
              cap.projectEpoch,
              {
                id: cap.phase.id,
                entryId: cap.phase.entryId,
                anchorNodeId: cap.phase.anchorNodeId ?? null,
                label: cap.phase.label,
                summaryOverride,
                contentOverride: cap.phase.contentOverride ?? null,
                contextModeOverride: cap.phase.contextModeOverride ?? null,
                // Re-creation must never reuse the pre-delete OCC token. A stale
                // editor that loaded the Phase before undo would otherwise pass
                // CAS after redo (ABA).
                version: cap.deleteVersion + 1,
                createdAt: cap.phase.createdAt,
                updatedAt: cap.phase.updatedAt,
              },
              {
                ...(hasSummary ? { storedSummaryForm: true } : {}),
                replay: {
                  origin: "redo",
                  originalTransactionId: cap.originalTransactionId,
                },
              },
            );
            if (get().projectEpoch !== cap.projectEpoch) return;
            const createdVersion = writtenVersionOf(restored);
            advancePhaseHistoryVersion(
              cap.phase.id,
              cap.deleteVersion,
              createdVersion,
            );
            cap.deleteVersion = createdVersion;
            advancePhaseHistoryVersion(
              cap.phase.id,
              cap.logicalVersion,
              createdVersion,
            );
            notifyPhaseDocumentWrite(restored, "phase.create.redo");
          } finally {
            finish();
          }
          // 付箋は通知の後に戻す。この後は段階の一覧を書かない。
          await cap.stickies.restore();
        },
      });
    }

    return phase;
  },

  async updatePhase(id, data, opts) {
    const finish = mayHideEntryInScene(
      opts?.comparedRow ?? findStoredPhase(get().phasesByEntry, id),
      data,
    )
      ? beginPhaseExclusion(id)
      : undefined;
    try {
      const epoch = get().projectEpoch;
      // 照合した行があれば、保存の版と Undo の元の値を両方そこから取る。
      let before = opts?.comparedRow;
      if (before && (before.id !== id || opts?.baseVersion !== undefined)) {
        toast.error(i18next.t("phase.editConflict"));
        return null;
      }
      if (!before) {
        for (const phases of Object.values(get().phasesByEntry)) {
          before = phases.find((p) => p.id === id);
          if (before) break;
        }
      }
      if (!before && opts?.baseVersion === undefined) {
        try {
          before = await phaseApi.getPhase(id);
        } catch (error) {
          toast.error(i18next.t("phase.updateFailed"));
          debugLog.error("PhaseStore", "getPhaseForUpdate", errorDetail(error));
          return null;
        }
      }
      if (!before && opts?.baseVersion === undefined) {
        toast.error(i18next.t("phase.updateMissing"));
        return null;
      }
      invalidatePhaseEntryLoads(before?.entryId);

      let updated: CodexEntryPhase | undefined;
      let verified = true;
      try {
        updated = await phaseApi.updatePhase(id, data, {
          baseVersion: opts?.baseVersion ?? before?.version ?? 0,
          ...(opts?.preexistingDraft ? { preexistingDraft: true } : {}),
        });
      } catch (error) {
        if (error instanceof PhaseVersionConflictError) {
          if (!opts?.callerNotifiesConflict) {
            toast.error(i18next.t("phase.editConflict"));
          }
          opts?.onConflict?.(error);
          return null;
        } else if (error instanceof PhaseEntryWriteUnverifiedError) {
          markPhaseUnverified(id);
          debugLog.warn(
            "PhaseStore",
            "Phase の書込み後の読み直しを確認できません",
          );
          if (!before) return null;
          verified = false;
          updated = unverifiedRow(
            before,
            data,
            opts?.baseVersion ?? before.version,
            error,
          );
        } else {
          if (!notifyIfWorkspaceQuarantined(error)) {
            toast.error(i18next.t("phase.updateFailed"));
          }
          debugLog.error("PhaseStore", "updatePhase", errorDetail(error));
          opts?.onFailure?.(error);
          return null;
        }
      }
      if (get().projectEpoch !== epoch) return null;
      if (!updated) {
        toast.error(i18next.t("phase.updateMissing"));
        return null;
      }
      invalidatePhaseEntryLoads(updated.entryId);
      if (verified) clearPhaseUnverified(id);
      set((state) => {
        if (state.projectEpoch !== epoch) return state;
        const entryId = updated.entryId;
        const phases = (state.phasesByEntry[entryId] ?? []).map((p) =>
          p.id === id ? updated : p,
        );
        return {
          phasesByEntry: { ...state.phasesByEntry, [entryId]: phases },
        };
      });
      // Calls that supply an explicit baseVersion originate from a mounted
      // editor and announce their returned binding themselves. Dialog/metadata
      // updates have no editor origin, so feed them back through the same
      // clean-reload / dirty-conflict coordinator.
      if (opts?.baseVersion === undefined) {
        notifyPhaseDocumentWrite(updated, "phase.update");
      }

      if (!before) return updated;
      if (useGlobalHistoryStore.getState().isReplaying) return updated;
      const originalTransactionId =
        getNativeMutationMetadata(updated)?.maintenanceTransactionId;
      if (!originalTransactionId) {
        debugLog.error(
          "PhaseStore",
          "updatePhase",
          "missing maintenance transaction id",
        );
        return updated;
      }

      const undoPatch: Parameters<typeof phaseApi.updatePhase>[1] = {};
      const restoreField = <K extends keyof typeof undoPatch>(key: K) => {
        const previous: (typeof undoPatch)[K] = before[key];
        // 履歴では、保存前の行で欠けていた値も null として復元する。
        undoPatch[key] = previous ?? (null as (typeof undoPatch)[K]);
      };
      (Object.keys(data) as (keyof typeof data)[]).forEach(restoreField);
      const redoPatch = { ...data };
      const hasSummary = "summaryOverride" in redoPatch;
      if (hasSummary) {
        redoPatch.summaryOverride = verified
          ? storedSummaryOf(updated)
          : undefined;
      }
      const cap = {
        originalTransactionId,
        id,
        before: { ...before },
        beforeSummaryUnconfirmed: isSummaryUnconfirmed(before),
        undoPatch,
        redoPatch,
        projectEpoch: epoch,
        logicalBaseVersion: before.version,
        // 読み直した行でなく、この書込みが作った版。間の外の変更を戻さない。
        logicalResultVersion: writtenVersionOf(updated),
      };
      function reflectUnverifiedReplay(
        error: unknown,
        patch: typeof data,
        baseVersion: number,
      ) {
        if (!(error instanceof PhaseEntryWriteUnverifiedError)) throw error;
        markPhaseUnverified(id);
        if (get().projectEpoch !== cap.projectEpoch) return;
        const entryId = cap.before.entryId;
        invalidatePhaseEntryLoads(entryId);
        const { phasesByEntry } = get();
        const phases = phasesByEntry[entryId];
        const current = phases?.find((p) => p.id === id);
        if (!current) return;
        const row = unverifiedRow(current, patch, baseVersion, error, true);
        set({
          phasesByEntry: {
            ...phasesByEntry,
            [entryId]: phases.map((p) => (p.id === id ? row : p)),
          },
        });
      }
      useGlobalHistoryStore.getState().push({
        kind: "phase",
        label: i18next.t("phase.history.updated"),
        entityId: cap.id,
        documentKey: {
          kind: "codex",
          id: cap.before.entryId,
          phaseId: cap.id,
        },
        async undo() {
          if (get().projectEpoch !== cap.projectEpoch) return;
          if (
            cap.beforeSummaryUnconfirmed &&
            "summaryOverride" in cap.undoPatch
          ) {
            throw new PhaseVersionConflictError(cap.id);
          }
          const finish = mayHideEntryInScene(
            findStoredPhase(get().phasesByEntry, cap.id),
            cap.undoPatch,
          )
            ? beginPhaseExclusion(cap.id)
            : undefined;
          try {
            invalidatePhaseEntryLoads(cap.before.entryId);
            const baseVersion = resolvePhaseHistoryVersion(
              cap.id,
              cap.logicalResultVersion,
            );
            let restored;
            try {
              restored = await phaseApi.updatePhase(cap.id, cap.undoPatch, {
                baseVersion,
                replay: {
                  origin: "undo",
                  originalTransactionId: cap.originalTransactionId,
                },
              });
            } catch (error) {
              return reflectUnverifiedReplay(error, cap.undoPatch, baseVersion);
            }
            if (get().projectEpoch !== cap.projectEpoch) return;
            invalidatePhaseEntryLoads(cap.before.entryId);
            if (restored) {
              clearPhaseUnverified(cap.id);
              const writtenVersion = writtenVersionOf(restored);
              // Undo 後に積み直した段からも、この再生をたどれるようにする。
              advancePhaseHistoryVersion(cap.id, baseVersion, writtenVersion);
              advancePhaseHistoryVersion(
                cap.id,
                cap.logicalBaseVersion,
                writtenVersion,
              );
              set((state) => {
                if (state.projectEpoch !== cap.projectEpoch) return state;
                const entryId = restored.entryId;
                const phases = (state.phasesByEntry[entryId] ?? []).map((p) =>
                  p.id === cap.id ? restored : p,
                );
                return {
                  phasesByEntry: { ...state.phasesByEntry, [entryId]: phases },
                };
              });
              notifyPhaseDocumentWrite(restored, "phase.undo");
            }
          } finally {
            finish?.();
          }
        },
        async redo() {
          if (get().projectEpoch !== cap.projectEpoch) return;
          const baseVersion = resolvePhaseHistoryVersion(
            cap.id,
            cap.logicalBaseVersion,
          );
          const current = get().phasesByEntry[cap.before.entryId]?.find(
            (phase) => phase.id === cap.id,
          );
          if (
            (hasSummary && cap.redoPatch.summaryOverride === undefined) ||
            (current && current.version !== baseVersion)
          ) {
            throw new PhaseVersionConflictError(cap.id);
          }
          const finish = mayHideEntryInScene(current, cap.redoPatch)
            ? beginPhaseExclusion(cap.id)
            : undefined;
          try {
            invalidatePhaseEntryLoads(cap.before.entryId);
            let reapplied;
            try {
              reapplied = await phaseApi.updatePhase(cap.id, cap.redoPatch, {
                baseVersion,
                ...(hasSummary ? { storedSummaryForm: true } : {}),
                replay: {
                  origin: "redo",
                  originalTransactionId: cap.originalTransactionId,
                },
              });
            } catch (error) {
              return reflectUnverifiedReplay(error, cap.redoPatch, baseVersion);
            }
            if (get().projectEpoch !== cap.projectEpoch) return;
            invalidatePhaseEntryLoads(cap.before.entryId);
            if (reapplied) {
              clearPhaseUnverified(cap.id);
              const writtenVersion = writtenVersionOf(reapplied);
              advancePhaseHistoryVersion(cap.id, baseVersion, writtenVersion);
              advancePhaseHistoryVersion(
                cap.id,
                cap.logicalResultVersion,
                writtenVersion,
              );
              set((state) => {
                if (state.projectEpoch !== cap.projectEpoch) return state;
                const entryId = reapplied.entryId;
                const phases = (state.phasesByEntry[entryId] ?? []).map((p) =>
                  p.id === cap.id ? reapplied : p,
                );
                return {
                  phasesByEntry: { ...state.phasesByEntry, [entryId]: phases },
                };
              });
              notifyPhaseDocumentWrite(reapplied, "phase.redo");
            }
          } finally {
            finish?.();
          }
        },
      });
      return updated;
    } finally {
      finish?.();
    }
  },

  async deletePhase(id) {
    const finish = beginPhaseExclusion(id);
    try {
      const epoch = get().projectEpoch;
      // Find entryId and full phase data before deleting
      let entryId: string | undefined;
      let beforePhase: CodexEntryPhase | undefined;
      for (const [eid, phases] of Object.entries(get().phasesByEntry)) {
        const found = phases.find((p) => p.id === id);
        if (found) {
          entryId = eid;
          beforePhase = found;
          break;
        }
      }
      const beforeOverrides = [...(get().detailOverrides[id] ?? [])];
      // 付箋は段階の削除で連鎖して消えるので、消す前に控える。
      const stickies = beforePhase
        ? createPhaseStickyMemory(beforePhase)
        : null;
      if (stickies) {
        await stickies.capture();
        if (get().projectEpoch !== epoch) return;
      }
      invalidatePhaseEntryLoads(entryId);

      let deleted: boolean;
      let maintenanceTransactionId: string | undefined;
      try {
        const result = await phaseApi.deletePhaseWithReceipt(
          id,
          beforePhase ? { expectedVersion: beforePhase.version } : undefined,
        );
        deleted = result.deleted;
        maintenanceTransactionId = result.maintenanceTransactionId;
      } catch (error) {
        if (error instanceof PhaseVersionConflictError) {
          toast.error(i18next.t("phase.editConflict"));
        } else {
          toast.error(i18next.t("phase.deleteFailed"));
          debugLog.error("PhaseStore", "deletePhase", errorDetail(error));
        }
        return;
      }
      if (!deleted) return;
      if (get().projectEpoch !== epoch) return;
      invalidatePhaseEntryLoads(entryId);

      set((state) => {
        if (state.projectEpoch !== epoch) return state;
        const next: Record<string, CodexEntryPhase[]> = {
          ...state.phasesByEntry,
        };
        if (entryId) {
          next[entryId] = (state.phasesByEntry[entryId] ?? []).filter(
            (p) => p.id !== id,
          );
        }
        // Remove associated overrides
        const nextOverrides = { ...state.detailOverrides };
        delete nextOverrides[id];
        return { phasesByEntry: next, detailOverrides: nextOverrides };
      });
      if (beforePhase) {
        notifyPhaseDocumentWrite(beforePhase, "phase.delete");
      }

      if (!beforePhase || !stickies) return;
      if (useGlobalHistoryStore.getState().isReplaying) return;
      if (!maintenanceTransactionId) {
        debugLog.error(
          "PhaseStore",
          "deletePhase",
          "missing maintenance transaction id",
        );
        return;
      }

      const cap = {
        originalTransactionId: maintenanceTransactionId,
        stickies,
        phase: { ...beforePhase },
        beforeSummaryUnconfirmed: isSummaryUnconfirmed(beforePhase),
        overrides: beforeOverrides.map((ov) => ({ ...ov })),
        projectEpoch: epoch,
        redoDeleteVersion: null as number | null,
        logicalVersion: beforePhase.version,
      };
      useGlobalHistoryStore.getState().push({
        kind: "phase",
        label: i18next.t("phase.history.deleted"),
        entityId: cap.phase.id,
        documentKey: {
          kind: "codex",
          id: cap.phase.entryId,
          phaseId: cap.phase.id,
        },
        async undo() {
          if (get().projectEpoch !== cap.projectEpoch) return;
          if (cap.beforeSummaryUnconfirmed) {
            throw new PhaseVersionConflictError(cap.phase.id);
          }
          const finish = beginPhaseCreationExclusion(cap.phase.entryId);
          try {
            const deletedVersion =
              cap.redoDeleteVersion ??
              resolvePhaseHistoryVersion(cap.phase.id, cap.logicalVersion);
            let restored = await createStoredPhase(
              cap.projectEpoch,
              {
                id: cap.phase.id,
                entryId: cap.phase.entryId,
                anchorNodeId: cap.phase.anchorNodeId ?? null,
                label: cap.phase.label,
                summaryOverride: cap.phase.summaryOverride ?? null,
                contentOverride: cap.phase.contentOverride ?? null,
                contextModeOverride: cap.phase.contextModeOverride ?? null,
                // Use the most recently deleted token, not the original snapshot.
                // Every delete→restore cycle advances monotonically and rejects
                // editors whose session predates the deletion.
                version: deletedVersion + 1,
                createdAt: cap.phase.createdAt,
                updatedAt: cap.phase.updatedAt,
              },
              {
                replay: {
                  origin: "undo",
                  originalTransactionId: cap.originalTransactionId,
                },
              },
            );
            if (get().projectEpoch !== cap.projectEpoch) return;
            const createdVersion = writtenVersionOf(restored);
            // 作り直した直後に外が書いていたら、履歴の版をそれ以上進めず、後の Redo を拒ませる。
            const intervened = restored.version !== createdVersion;
            advancePhaseHistoryVersion(
              cap.phase.id,
              deletedVersion,
              createdVersion,
            );
            cap.redoDeleteVersion = createdVersion;
            advancePhaseHistoryVersion(
              cap.phase.id,
              cap.logicalVersion,
              createdVersion,
            );
            // Restore detail overrides in one aggregate write (single version bump).
            if (cap.overrides.length > 0) {
              // 消えた欄の分は除く（1 つでもあると全体が拒まれ、付箋も戻らない）。読めなければ
              // 除かない。空になっても書き、版の照合を残す。
              const writable = await phaseApi
                .filterOverridesWithDefinition(cap.overrides)
                .catch(() => cap.overrides);
              if (get().projectEpoch !== cap.projectEpoch) return;
              let patched: phaseApi.PatchPhaseAggregateResult;
              try {
                patched = await phaseApi.patchPhaseAggregate({
                  phaseId: cap.phase.id,
                  // 読み戻した版でなく、作成が書いた版。直後の外の保存を上書きしない。
                  baseVersion: createdVersion,
                  detailOverrides: writable.map((ov) => ({
                    definitionId: ov.definitionId,
                    value: ov.value ?? null,
                  })),
                });
              } catch (error) {
                if (
                  error instanceof PhaseVersionConflictError &&
                  get().projectEpoch === cap.projectEpoch
                ) {
                  // 外の変更と競合したら、仮に載せた行だけを取り下げ、再読込まで止める。
                  const { entryId } = restored;
                  markPhaseListUnverified(entryId);
                  set((state) => ({
                    phasesByEntry: {
                      ...state.phasesByEntry,
                      [entryId]: (state.phasesByEntry[entryId] ?? []).filter(
                        (p) => p !== restored,
                      ),
                    },
                  }));
                }
                throw error;
              }
              if (get().projectEpoch !== cap.projectEpoch) return;
              restored = patched.phase;
              if (!intervened) {
                advancePhaseHistoryVersion(
                  cap.phase.id,
                  createdVersion,
                  restored.version,
                );
              }
              invalidatePhaseEntryLoads(cap.phase.entryId);
              set((state) => ({
                phasesByEntry: {
                  ...state.phasesByEntry,
                  [cap.phase.entryId]: (
                    state.phasesByEntry[cap.phase.entryId] ?? []
                  ).map((p) => (p.id === cap.phase.id ? restored : p)),
                },
                detailOverrides: {
                  ...state.detailOverrides,
                  [cap.phase.id]: patched.overrides,
                },
              }));
            }
            notifyPhaseDocumentWrite(restored, "phase.delete.undo");
          } finally {
            finish();
          }
          // 付箋は通知の後に戻す。この後は段階の一覧を書かない。
          await cap.stickies.restore();
        },
        async redo() {
          if (get().projectEpoch !== cap.projectEpoch) return;
          const finish = beginPhaseExclusion(cap.phase.id);
          try {
            // 戻した後に足した付箋も次の取り消しで戻せるように、控え直す。
            await cap.stickies.capture();
            if (get().projectEpoch !== cap.projectEpoch) return;
            invalidatePhaseEntryLoads(cap.phase.entryId);
            cap.redoDeleteVersion = resolvePhaseHistoryVersion(
              cap.phase.id,
              cap.logicalVersion,
            );
            await phaseApi.deletePhase(cap.phase.id, {
              expectedVersion: cap.redoDeleteVersion,
              replay: {
                origin: "redo",
                originalTransactionId: cap.originalTransactionId,
              },
            });
            if (get().projectEpoch !== cap.projectEpoch) return;
            invalidatePhaseEntryLoads(cap.phase.entryId);
            set((state) => {
              if (state.projectEpoch !== cap.projectEpoch) return state;
              const next = {
                ...state.phasesByEntry,
                [cap.phase.entryId]: (
                  state.phasesByEntry[cap.phase.entryId] ?? []
                ).filter((p) => p.id !== cap.phase.id),
              };
              const nextOverrides = { ...state.detailOverrides };
              delete nextOverrides[cap.phase.id];
              return { phasesByEntry: next, detailOverrides: nextOverrides };
            });
            notifyPhaseDocumentWrite(cap.phase, "phase.delete.redo");
          } finally {
            finish();
          }
        },
      });
    } finally {
      finish();
    }
  },

  async patchPhaseAggregate(input) {
    const finish = mayHideEntryInScene(
      findStoredPhase(get().phasesByEntry, input.phaseId),
      {
        contextModeOverride: input.contextMode,
        anchorNodeId: input.anchorNodeId,
      },
    )
      ? beginPhaseExclusion(input.phaseId)
      : undefined;
    try {
      const epoch = get().projectEpoch;
      const entryId = findEntryIdForPhase(get(), input.phaseId);
      invalidatePhaseEntryLoads(entryId);
      try {
        const result = await phaseApi.patchPhaseAggregate(input);
        if (get().projectEpoch !== epoch) return null;
        invalidatePhaseEntryLoads(entryId);
        set((state) => {
          if (state.projectEpoch !== epoch) return state;
          const phases = (state.phasesByEntry[entryId ?? ""] ?? []).map((p) =>
            p.id === result.phase.id ? result.phase : p,
          );
          return {
            phasesByEntry: entryId
              ? { ...state.phasesByEntry, [entryId]: phases }
              : state.phasesByEntry,
            detailOverrides: {
              ...state.detailOverrides,
              [result.phase.id]: result.overrides,
            },
          };
        });
        return result;
      } catch (error) {
        if (error instanceof PhaseVersionConflictError) {
          toast.error(i18next.t("phase.editConflict"));
        } else {
          toast.error(i18next.t("phase.updateFailed"));
          debugLog.error(
            "PhaseStore",
            "patchPhaseAggregate",
            errorDetail(error),
          );
        }
        return null;
      }
    } finally {
      finish?.();
    }
  },

  async upsertDetailOverride(phaseId, definitionId, value, opts) {
    const epoch = get().projectEpoch;
    const entryId = findEntryIdForPhase(get(), phaseId);
    const phase =
      (entryId
        ? (get().phasesByEntry[entryId] ?? []).find((p) => p.id === phaseId)
        : undefined) ?? (await phaseApi.getPhase(phaseId));
    if (!phase) {
      if (opts?.throwOnConflict) throw new PhaseVersionConflictError(phaseId);
      toast.error(i18next.t("phase.updateMissing"));
      return;
    }
    const loadedVersion = opts?.baseVersion ?? phase.version;
    // store の版と集合は別々に更新され得る。版つきの下書き保存では、
    // 照合版を進めずに DB の集合から exact-after を作る。
    const existing = opts?.throwOnConflict
      ? await phaseApi.listDetailOverridesByPhase(phaseId)
      : (get().detailOverrides[phaseId] ?? []);
    if (opts?.throwOnConflict && get().projectEpoch !== epoch)
      throw new Error("Phase project changed before saving the override");
    const beforeValue = existing.find(
      (ov) => ov.definitionId === definitionId,
    )?.value;
    if (
      opts?.throwOnConflict &&
      opts.expectedValue !== undefined &&
      (beforeValue ?? null) !== opts.expectedValue
    )
      throw new PhaseVersionConflictError(phaseId);
    invalidatePhaseEntryLoads(entryId);
    const detailOverrides = [
      ...existing
        .filter((ov) => ov.definitionId !== definitionId)
        .map((ov) => ({
          definitionId: ov.definitionId,
          value: ov.value ?? null,
        })),
      { definitionId, value },
    ];

    let result: phaseApi.PatchPhaseAggregateResult;
    try {
      result = await patchPhaseFields({
        phaseId,
        baseVersion: loadedVersion,
        detailOverrides,
        ...(opts?.preexistingDraft ? { preexistingDraft: true } : {}),
      });
    } catch (error) {
      if (opts?.throwOnConflict) throw error;
      if (error instanceof PhaseVersionConflictError) {
        toast.error(i18next.t("phase.editConflict"));
      } else {
        toast.error(i18next.t("phase.updateFailed"));
        debugLog.error(
          "PhaseStore",
          "upsertDetailOverride",
          errorDetail(error),
        );
      }
      return;
    }
    if (get().projectEpoch !== epoch) return;
    invalidatePhaseEntryLoads(entryId);
    set((state) => {
      if (state.projectEpoch !== epoch) return state;
      const phases = entryId
        ? (state.phasesByEntry[entryId] ?? []).map((p) =>
            p.id === phaseId ? result.phase : p,
          )
        : undefined;
      return {
        ...(entryId && phases
          ? { phasesByEntry: { ...state.phasesByEntry, [entryId]: phases } }
          : {}),
        detailOverrides: {
          ...state.detailOverrides,
          [phaseId]: result.overrides,
        },
      };
    });

    recordDetailOverrideHistory({
      phaseId,
      definitionId,
      beforeValue,
      afterValue: value,
      entryId,
      projectEpoch: epoch,
      baseVersion: loadedVersion,
      result,
      label: i18next.t("phase.history.detailOverrideUpdated"),
      operation: "upsertDetailOverride",
    });
  },

  async deleteDetailOverride(phaseId, definitionId, opts) {
    const epoch = get().projectEpoch;
    const entryId = findEntryIdForPhase(get(), phaseId);
    const phase =
      (entryId
        ? (get().phasesByEntry[entryId] ?? []).find((p) => p.id === phaseId)
        : undefined) ?? (await phaseApi.getPhase(phaseId));
    if (!phase) {
      toast.error(i18next.t("phase.updateMissing"));
      return;
    }
    const loadedVersion = opts?.baseVersion ?? phase.version;
    invalidatePhaseEntryLoads(entryId);
    const beforeOverride = (get().detailOverrides[phaseId] ?? []).find(
      (ov) => ov.definitionId === definitionId,
    );
    const detailOverrides = (get().detailOverrides[phaseId] ?? [])
      .filter((ov) => ov.definitionId !== definitionId)
      .map((ov) => ({
        definitionId: ov.definitionId,
        value: ov.value ?? null,
      }));

    let result: phaseApi.PatchPhaseAggregateResult;
    try {
      result = await patchPhaseFields({
        phaseId,
        baseVersion: loadedVersion,
        detailOverrides,
      });
    } catch (error) {
      if (error instanceof PhaseVersionConflictError) {
        toast.error(i18next.t("phase.editConflict"));
      } else {
        toast.error(i18next.t("phase.updateFailed"));
        debugLog.error(
          "PhaseStore",
          "deleteDetailOverride",
          errorDetail(error),
        );
      }
      return;
    }
    if (get().projectEpoch !== epoch) return;
    invalidatePhaseEntryLoads(entryId);
    set((state) => {
      if (state.projectEpoch !== epoch) return state;
      const phases = entryId
        ? (state.phasesByEntry[entryId] ?? []).map((p) =>
            p.id === phaseId ? result.phase : p,
          )
        : undefined;
      return {
        ...(entryId && phases
          ? { phasesByEntry: { ...state.phasesByEntry, [entryId]: phases } }
          : {}),
        detailOverrides: {
          ...state.detailOverrides,
          [phaseId]: result.overrides,
        },
      };
    });

    if (!beforeOverride) return;
    recordDetailOverrideHistory({
      phaseId,
      definitionId,
      beforeValue: beforeOverride.value ?? null,
      afterValue: undefined,
      entryId,
      projectEpoch: epoch,
      baseVersion: loadedVersion,
      result,
      label: i18next.t("phase.history.detailOverrideDeleted"),
      operation: "deleteDetailOverride",
    });
  },

  recomputeSceneOrder(nodes) {
    const sceneTimeIndex = buildSceneTimeIndex(
      nodes,
      get().sceneTimeIndex.revision + 1,
    );
    const order = linearizeSceneTimeIndex(sceneTimeIndex, get().resolutionMode);
    set({ globalSceneOrder: order, sceneTimeIndex, cachedNodes: nodes });
  },

  setResolutionMode(mode) {
    set({ resolutionMode: mode, projectResolutionModeMissing: false });
    const order = linearizeSceneTimeIndex(get().sceneTimeIndex, mode);
    set({ globalSceneOrder: order });
  },

  resolveForScene(entries, baseDetails, currentSceneId) {
    const { phasesByEntry, detailOverrides, sceneTimeIndex, resolutionMode } =
      get();
    const resolved: Record<string, ResolvedCodexState> = {};

    for (const entry of entries) {
      const phases = phasesByEntry[entry.id] ?? [];
      const phaseDetailsMap = new Map<string, CodexPhaseDetailOverride[]>();
      for (const phase of phases) {
        phaseDetailsMap.set(phase.id, detailOverrides[phase.id] ?? []);
      }
      const entryBaseDetails: Map<string, string | null> =
        baseDetails.get(entry.id) ?? new Map();

      resolved[entry.id] = resolveCodexState(
        {
          summary: entry.summary ?? null,
          content: entry.content,
          contextMode: entry.contextMode,
        },
        phases,
        phaseDetailsMap,
        entryBaseDetails,
        currentSceneId
          ? { kind: "scene", sceneId: currentSceneId }
          : { kind: "base" },
        sceneTimeIndex,
        resolutionMode,
      );
    }

    set({ resolvedStates: resolved });
  },

  getResolvedState(entryId) {
    return get().resolvedStates[entryId] ?? null;
  },
}));
