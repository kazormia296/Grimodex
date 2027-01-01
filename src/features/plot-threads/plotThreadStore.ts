import { create } from "zustand";
import i18next from "i18next";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { generateKeyBetween, cmpKeys } from "@/features/tree/fractionalIndex";
import {
  useGlobalHistoryStore,
  type HistoryCollector,
} from "@/store/globalHistoryStore";
import {
  PLOT_PHASE_TYPES,
  type PlotPhaseType,
  type PlotThreadPlan,
  type PlotBranchKind,
} from "@/db/schema";
import {
  listPlotThreads,
  listPlotThreadPlans,
  createPlotThreadPlan,
  updatePlotThreadPlan,
  deletePlotThreadPlan,
  type PlotPlanInput,
  listPlotThreadLinks,
  listPlotThreadBranches,
  createPlotThread,
  updatePlotThread,
  createPlotThreadLink,
  updatePlotThreadLink,
  deletePlotThreadLink,
  createPlotThreadBranch,
  updatePlotThreadBranch,
  deletePlotThreadBranch,
  restorePlotThreadSnapshot,
  deletePlotThreadSnapshot,
  movePlotMarkerBundle,
  type PlotThreadRow,
  type PlotThreadLinkRow,
  type PlotThreadBranchRow,
  type PlotThreadRestoreSnapshotResult,
  type PlotThreadDeleteSnapshotResult,
  type PlotThreadMoveMarkerBundle,
  type PlotThreadMoveMarkerBundleResult,
} from "./api";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
  runAuthoritativeMutation,
  type MutationAuthority,
  type MutationOutcome,
} from "@/features/concurrency/mutationAuthority";
import {
  getCreateResultMetadata,
  isCreateResultEntityPresent,
} from "@/lib/createResultMetadata";
import {
  createPendingCreateRequestRegistry,
  type PendingCreateRequest,
  type PendingCreateRequestRegistry,
} from "@/lib/pendingCreateRequestRegistry";
import { isUnknownIpcOutcomeError } from "@/lib/ipcOutcome";
import { debugLog } from "@/lib/debugLog";
import { getNativeMutationMetadata } from "@/lib/nativeMutationMetadata";

/**
 * Undo/Redo: プロットスレッド操作を globalHistoryStore に1エントリ積む。
 * replay 中は no-op（push 自体も safety net で弾くが、ここで早期 return して
 * クロージャ生成も省く）。closures は逆操作 API + set を直接叩き、ストアの公開
 * mutation を呼ばない（再 push の再帰を避ける。codexStore と同方針）。
 * マーカー＋分岐は moveMarkerBundle がDB原子性と単一history entryを所有し、
 * 一括importのような独立mutation群だけを明示collectorへ束ねる。
 */
function recordPlotHistory(
  cmd: {
    label: string;
    entityId?: string;
    undo: () => Promise<void>;
    redo: () => Promise<void>;
  },
  collector?: HistoryCollector,
  authority: MutationAuthority = captureMutationAuthority(
    getCurrentProjectId(),
    getCurrentProjectId,
  ),
): void {
  const history = useGlobalHistoryStore.getState();
  if (history.isReplaying || !isCurrentMutationAuthority(authority)) return;
  (collector ?? history).push({
    kind: "plot",
    ...cmd,
    undo: async () => {
      if (!isCurrentMutationAuthority(authority)) return;
      await cmd.undo();
    },
    redo: async () => {
      if (!isCurrentMutationAuthority(authority)) return;
      await cmd.redo();
    },
  });
}

async function replayPlotMutation<T>(
  authority: MutationAuthority,
  mutation: () => Promise<T>,
  publish: (value: T) => void,
): Promise<void> {
  const outcome = await runAuthoritativeMutation(authority, mutation);
  if (outcome.status === "current") publish(outcome.value);
}

export type PlotThreadImportIssueCode =
  | "INVALID_PROPOSAL"
  | "INVALID_PHASE"
  | "MISSING_NODE"
  | "DUPLICATE"
  | "CREATE_FAILED";

export interface PlotThreadImportIssue {
  kind: "thread" | "marker";
  proposalIndex: number;
  markerIndex?: number;
  label: string;
  code: PlotThreadImportIssueCode;
}

export interface PlotThreadImportResult {
  createdThreads: PlotThreadRow[];
  createdMarkers: PlotThreadLinkRow[];
  skipped: PlotThreadImportIssue[];
  failed: PlotThreadImportIssue[];
  aborted: boolean;
}

export interface PlotThreadImportProposal {
  /** Stable identity for retries of one extracted candidate. */
  retryKey?: string;
  name: string;
  description?: string | null;
  color?: string | null;
  markers: Array<{
    nodeId: string;
    phaseType: PlotPhaseType;
    note?: string | null;
  }>;
}

export interface PlotMarkerMovePlan {
  markerId: string;
  markerPatch: Partial<Pick<PlotThreadLinkRow, "threadId" | "nodeId">>;
  branchCreates?: Array<
    Pick<
      PlotThreadBranchRow,
      "fromThreadId" | "toThreadId" | "atNodeId" | "kind"
    >
  >;
  branchUpdates?: Array<{
    id: string;
    patch: Partial<
      Pick<PlotThreadBranchRow, "fromThreadId" | "toThreadId" | "atNodeId">
    >;
  }>;
  branchDeletes?: string[];
}

type PlanFields = Pick<PlotPlanInput, "note" | "phaseType" | "sortOrder">;

interface PlotThreadState {
  /** Project whose rows are currently allowed to be displayed or mutated. */
  activeProjectId: string | null;
  threads: PlotThreadRow[];
  plans: PlotThreadPlan[];
  /**
   * false while the plan list could not be read. The plans are then unknown, not
   * empty, so plan writes stay off until a reload reads them.
   */
  plansReadable: boolean;
  addPlan: (threadId: string, fields: PlanFields) => Promise<void>;
  updatePlan: (
    id: string,
    patch: Partial<PlanFields>,
    options?: { preexistingDraft?: boolean },
  ) => Promise<void>;
  deletePlan: (id: string) => Promise<void>;
  links: PlotThreadLinkRow[];
  branches: PlotThreadBranchRow[];
  loading: boolean;
  /**
   * Synchronous Project-commit boundary. Old rows must disappear before the
   * best-effort optional hydrate starts, otherwise stale UI callbacks can call
   * the id-only mutation APIs against the previous Project.
   */
  resetForProject: (projectId: string) => void;
  load: (projectId: string) => Promise<void>;
  addThread: (
    projectId: string,
    name: string,
    color?: string | null,
  ) => Promise<void>;
  renameThread: (
    id: string,
    name: string,
    options?: { preexistingDraft?: boolean },
  ) => Promise<void>;
  setThreadColor: (id: string, color: string | null) => Promise<void>;
  /** ヘッダーのドラッグ並べ替え用。sortOrder を更新して行順を変える。 */
  reorderThread: (id: string, sortOrder: string) => Promise<void>;
  deleteThread: (id: string) => Promise<void>;
  addMarker: (
    threadId: string,
    nodeId: string,
    phaseType: PlotPhaseType,
  ) => Promise<void>;
  /**
   * Phase 4a: 抽出ウィザードの提案を一括取り込み（**1 undo**）。各提案 = 新規
   * スレッド + マーカー群。全体を runAsTransaction で 1 history エントリにまとめる。
   * 不正 phase / 重複 (threadId,nodeId,phaseType) はスキップ。プロジェクト切替で中断。
   */
  importPlotThreads: (
    projectId: string,
    proposals: PlotThreadImportProposal[],
  ) => Promise<PlotThreadImportResult>;
  updateMarker: (
    id: string,
    patch: Partial<
      Pick<PlotThreadLinkRow, "threadId" | "nodeId" | "phaseType" | "note">
    >,
    history?: HistoryCollector,
    options?: { preexistingDraft?: boolean },
  ) => Promise<void>;
  /** Marker + dependent branch transitions commit and replay as one DB unit. */
  moveMarkerBundle: (plan: PlotMarkerMovePlan) => Promise<void>;
  deleteMarker: (id: string) => Promise<void>;
  addBranch: (
    data: {
      projectId: string;
      fromThreadId: string;
      toThreadId: string;
      atNodeId: string;
      kind: PlotBranchKind;
    },
    history?: HistoryCollector,
  ) => Promise<void>;
  updateBranch: (
    id: string,
    patch: Partial<
      Pick<PlotThreadBranchRow, "fromThreadId" | "toThreadId" | "atNodeId">
    >,
    history?: HistoryCollector,
  ) => Promise<void>;
  deleteBranch: (id: string, history?: HistoryCollector) => Promise<void>;
}

let plotLoadGeneration = 0;
const pendingPlanCreates = createPendingCreateRequestRegistry<PlotPlanInput>();
const pendingThreadCreates =
  createPendingCreateRequestRegistry<Parameters<typeof createPlotThread>[0]>();
const pendingLinkCreates =
  createPendingCreateRequestRegistry<
    Parameters<typeof createPlotThreadLink>[0]
  >();
const pendingBranchCreates =
  createPendingCreateRequestRegistry<
    Parameters<typeof createPlotThreadBranch>[0]
  >();
const pendingPlotDeleteSnapshots =
  createPendingCreateRequestRegistry<
    Parameters<typeof deletePlotThreadSnapshot>[0]
  >();
const pendingPlotMarkerMoves =
  createPendingCreateRequestRegistry<PlotThreadMoveMarkerBundle>();
const pendingPlotImportThreads = new Map<string, string>();
/** 削除の途中のスレッド id。同じ id の二度目の削除を防ぐ。 */
const pendingThreadDeletes = new Set<string>();

function shouldRetainPendingCreate(error: unknown): boolean {
  return isUnknownIpcOutcomeError(error);
}

function releasePlotCreateRequests(): void {
  pendingPlanCreates.clear();
  pendingThreadCreates.clear();
  pendingLinkCreates.clear();
  pendingBranchCreates.clear();
  pendingPlotDeleteSnapshots.clear();
  pendingPlotMarkerMoves.clear();
  pendingPlotImportThreads.clear();
}

async function runRetainedPlotCreate<TPayload, TResult>(
  authority: MutationAuthority,
  requests: PendingCreateRequestRegistry<TPayload>,
  pending: PendingCreateRequest<TPayload>,
  createEntity: (payload: TPayload) => Promise<TResult>,
): Promise<MutationOutcome<TResult>> {
  try {
    const outcome = await runAuthoritativeMutation(authority, () =>
      createEntity(pending.payload),
    );
    requests.release(pending);
    return outcome;
  } catch (error) {
    if (!shouldRetainPendingCreate(error)) {
      requests.release(pending);
    }
    throw error;
  }
}

type PlotRestoreSnapshotPayload = Parameters<
  typeof restorePlotThreadSnapshot
>[0];
type PlotDeleteSnapshotPayload = Parameters<typeof deletePlotThreadSnapshot>[0];
type WithoutRequestId<T> = T extends unknown ? Omit<T, "requestId"> : never;
type PlotDeleteSnapshotBody = WithoutRequestId<PlotDeleteSnapshotPayload>;

async function runRetainedPlotRestore(
  requests: PendingCreateRequestRegistry<PlotRestoreSnapshotPayload>,
  snapshot: Omit<PlotRestoreSnapshotPayload, "requestId">,
): Promise<PlotThreadRestoreSnapshotResult> {
  const signature = JSON.stringify(snapshot);
  const pending = requests.acquire("restore", signature, (requestId) => ({
    ...snapshot,
    requestId,
  }));
  try {
    const result = await restorePlotThreadSnapshot(pending.payload);
    requests.release(pending);
    if (!isCreateResultEntityPresent(result)) {
      throw new Error(
        "plot restore replay refers to rows that are no longer present",
      );
    }
    return result;
  } catch (error) {
    if (!shouldRetainPendingCreate(error)) {
      requests.release(pending);
    }
    throw error;
  }
}

async function runRetainedPlotDelete(
  requests: PendingCreateRequestRegistry<PlotDeleteSnapshotPayload>,
  key: string,
  snapshot: PlotDeleteSnapshotBody,
): Promise<PlotThreadDeleteSnapshotResult> {
  const signature = JSON.stringify(snapshot);
  const pending = requests.acquire(key, signature, (requestId) =>
    "thread" in snapshot
      ? { ...snapshot, requestId }
      : { ...snapshot, requestId },
  );
  try {
    const result = await deletePlotThreadSnapshot(pending.payload);
    requests.release(pending);
    if (!isCreateResultEntityPresent(result)) {
      throw new Error(
        "plot delete replay no longer matches the current marker rows",
      );
    }
    return result;
  } catch (error) {
    if (!shouldRetainPendingCreate(error)) {
      requests.release(pending);
    }
    throw error;
  }
}

function requirePlotMaintenanceTransaction(
  value: object,
  operation: string,
): string {
  const id = getNativeMutationMetadata(value)?.maintenanceTransactionId;
  if (!id) {
    throw new Error(
      `${operation} did not return maintenance transaction lineage`,
    );
  }
  return id;
}

async function runRetainedPlotMarkerMove(
  requests: PendingCreateRequestRegistry<PlotThreadMoveMarkerBundle>,
  key: string,
  bundle: Omit<PlotThreadMoveMarkerBundle, "requestId">,
): Promise<PlotThreadMoveMarkerBundleResult> {
  const signature = JSON.stringify(bundle);
  const pending = requests.acquire(key, signature, (requestId) => ({
    ...bundle,
    requestId,
  }));
  try {
    const result = await movePlotMarkerBundle(pending.payload);
    requests.release(pending);
    if (!isCreateResultEntityPresent(result)) {
      throw new Error(
        "plot marker move replay no longer matches the current marker rows",
      );
    }
    return result;
  } catch (error) {
    if (!shouldRetainPendingCreate(error)) {
      requests.release(pending);
    }
    throw error;
  }
}

function plotLinkNaturalKey(link: PlotThreadLinkRow): string {
  return `${link.threadId}|${link.nodeId}|${link.phaseType}`;
}

function plotBranchNaturalKey(branch: PlotThreadBranchRow): string {
  return `${branch.fromThreadId}|${branch.toThreadId}|${branch.atNodeId}|${branch.kind}`;
}

function nextPlotVersion(version: number | undefined): number {
  return Number(version ?? 0) + 1;
}

function requiredPlotVersion(
  row: { id: string; version?: number },
  entity: string,
): number {
  if (
    typeof row.version !== "number" ||
    !Number.isSafeInteger(row.version) ||
    row.version < 0
  ) {
    throw new Error(`${entity} '${row.id}' is missing a valid OCC version`);
  }
  return row.version;
}

function requiredCurrentPlotVersion(
  rows: readonly { id: string; version?: number }[],
  id: string,
  entity: string,
): number {
  return requiredPlotVersion(requiredCurrentPlotRow(rows, id, entity), entity);
}

function requiredCurrentPlotRow<T extends { id: string }>(
  rows: readonly T[],
  id: string,
  entity: string,
): T {
  const row = rows.find((candidate) => candidate.id === id);
  if (!row) {
    throw new Error(`${entity} '${id}' is unavailable for history replay`);
  }
  return row;
}

function nextPlotSemanticKey(
  previousKey: string | undefined,
  previousNatural: string,
  nextNatural: string,
): string {
  return previousNatural === nextNatural
    ? (previousKey ?? previousNatural)
    : nextNatural;
}

function reverseAppliedPlotMarkerMove(
  bundle: Omit<PlotThreadMoveMarkerBundle, "requestId">,
  result: PlotThreadMoveMarkerBundleResult,
): Omit<PlotThreadMoveMarkerBundle, "requestId"> {
  const currentBranches = new Map(
    result.branches.map((branch) => [branch.id, branch] as const),
  );
  return {
    projectId: bundle.projectId,
    markerBefore: result.marker,
    markerAfter: {
      ...bundle.markerBefore,
      version: nextPlotVersion(result.marker.version),
    },
    branchTransitions: bundle.branchTransitions.map((transition) => ({
      before: transition.after
        ? (currentBranches.get(transition.after.id) ?? transition.after)
        : null,
      after: transition.before
        ? {
            ...transition.before,
            version: nextPlotVersion(
              transition.after
                ? currentBranches.get(transition.after.id)?.version
                : transition.before.version,
            ),
          }
        : null,
    })),
  };
}

function refreshPlotMarkerMoveBundle(
  bundle: Omit<PlotThreadMoveMarkerBundle, "requestId">,
  links: readonly PlotThreadLinkRow[],
  branches: readonly PlotThreadBranchRow[],
): Omit<PlotThreadMoveMarkerBundle, "requestId"> {
  const markerBefore = requiredCurrentPlotRow(
    links,
    bundle.markerBefore.id,
    "plot marker",
  );
  return {
    projectId: bundle.projectId,
    markerBefore,
    markerAfter: {
      ...bundle.markerAfter,
      version: nextPlotVersion(markerBefore.version),
    },
    branchTransitions: bundle.branchTransitions.map((transition) => {
      if (!transition.before) return transition;
      const before = requiredCurrentPlotRow(
        branches,
        transition.before.id,
        "plot branch",
      );
      return {
        before,
        after: transition.after
          ? {
              ...transition.after,
              version: nextPlotVersion(before.version),
            }
          : null,
      };
    }),
  };
}

function captureBoundPlotAuthority(
  state: PlotThreadState,
  projectId = getCurrentProjectId(),
): MutationAuthority | null {
  if (
    state.activeProjectId !== projectId ||
    getCurrentProjectId() !== projectId
  ) {
    return null;
  }
  return captureMutationAuthority(projectId, getCurrentProjectId);
}

/** 読めなかった予定を書き換えようとした時の失敗。履歴の段を進めず残すために code を持つ。 */
function plansUnreadableError(): Error {
  return Object.assign(
    new Error("plot plans are unreadable; reload before changing them"),
    { code: "PLOT_PLANS_UNREADABLE" },
  );
}

async function changePlan(
  get: () => PlotThreadState,
  set: (state: Pick<PlotThreadState, "plans">) => void,
  id: string,
  before: PlotThreadPlan | undefined,
  after: PlotPlanInput | undefined,
  options?: { preexistingDraft?: boolean },
) {
  // 読めなかった予定は、読めている予定の代わりに書き換えない。
  if (!get().plansReadable) {
    if (options) throw plansUnreadableError();
    return;
  }
  const authority = captureBoundPlotAuthority(get());
  if (!authority || (!before && !after)) {
    if (options) throw new Error("Plot plan draft target is unavailable");
    return;
  }
  const { projectId } = authority;
  // 履歴で同じ行を作り直すたびに、元の追加とは別の要求にする。
  let createRequestId = before ? undefined : id;
  const apply = async (
    from?: PlotPlanInput,
    to?: PlotPlanInput,
    draft?: typeof options,
  ) => {
    if (!get().plansReadable) throw plansUnreadableError();
    const outcome = await runAuthoritativeMutation(
      authority,
      async () => {
        if (!from && to) {
          createRequestId ??= crypto.randomUUID();
          return createPlotThreadPlan(projectId, to, createRequestId);
        }
        const live = requiredCurrentPlotRow(get().plans, id, "plot plan");
        if (to) return updatePlotThreadPlan(projectId, to, live.version);
        await deletePlotThreadPlan(projectId, id, live.version);
        return null;
      },
      draft,
    );
    if (outcome.status !== "current") {
      if (draft) throw new Error("Plot plan draft authority changed");
      return false;
    }
    createRequestId = undefined;
    if (!from && get().plans.some((p) => p.id === id)) return false;
    const plans = get().plans.filter((p) => p.id !== id);
    if (outcome.value) plans.push(outcome.value);
    plans.sort(
      (a, b) =>
        cmpKeys(a.threadId, b.threadId) ||
        cmpKeys(a.sortOrder, b.sortOrder) ||
        cmpKeys(a.id, b.id),
    );
    set({ plans });
    return true;
  };
  if (!(await apply(before, after, options))) return;
  recordPlotHistory(
    {
      label: i18next.t(
        !before ? "common.add" : after ? "common.edit" : "common.delete",
      ),
      entityId: id,
      undo: async () => {
        await apply(after, before);
      },
      redo: async () => {
        await apply(before, after);
      },
    },
    undefined,
    authority,
  );
}

export const usePlotThreadStore = create<PlotThreadState>((set, get) => ({
  activeProjectId: null,
  threads: [],
  plans: [],
  plansReadable: true,
  links: [],
  branches: [],
  loading: false,

  resetForProject: (projectId) => {
    plotLoadGeneration++;
    releasePlotCreateRequests();
    set({
      activeProjectId: projectId,
      threads: [],
      plans: [],
      plansReadable: true,
      links: [],
      branches: [],
      loading: false,
    });
  },

  load: async (projectId) => {
    const authority = captureBoundPlotAuthority(get(), projectId);
    if (!authority) return;
    const generation = ++plotLoadGeneration;
    set({ loading: true });
    try {
      const [threads, planRead, links, branches] = await Promise.all([
        listPlotThreads(projectId),
        // 予定だけの読込みの失敗は、筋・つながり・分岐の読込みを巻き込まない。
        // 予定は「読めなかった」として持ち、予定の書込みを止める。失敗は
        // 状態を置いた後に投げ直し、一部の読込み失敗としての扱いを残す。
        listPlotThreadPlans(projectId).then(
          (plans) => ({ plans, readable: true, error: undefined }),
          (error: unknown) => {
            debugLog.warn("plot-threads", "plot plans read failed", {
              sensitivity: "safe",
              fields: { operation: "load", outcome: "failed" },
            });
            return {
              plans: [] as PlotThreadPlan[],
              readable: false,
              error: error ?? new Error("plot plans read failed"),
            };
          },
        ),
        listPlotThreadLinks(projectId),
        listPlotThreadBranches(projectId),
      ]);
      // Project IDだけでなく、同一pathを開き直したworkspace revisionも照合する。
      if (
        generation !== plotLoadGeneration ||
        get().activeProjectId !== projectId ||
        !isCurrentMutationAuthority(authority)
      ) {
        if (planRead.error !== undefined) throw planRead.error;
        return;
      }
      set({
        threads,
        plans: planRead.readable ? planRead.plans : get().plans,
        plansReadable: planRead.readable,
        links,
        branches,
        loading: false,
      });
      if (planRead.error !== undefined) throw planRead.error;
    } catch (error) {
      if (
        generation === plotLoadGeneration &&
        get().activeProjectId === projectId &&
        isCurrentMutationAuthority(authority)
      ) {
        set({ loading: false });
      }
      throw error;
    }
  },

  addPlan: async (threadId, fields) => {
    if (!get().plansReadable) return;
    const authority = captureBoundPlotAuthority(get());
    if (!authority || !get().threads.some((t) => t.id === threadId)) return;
    const signature = JSON.stringify([
      authority.projectId,
      threadId,
      fields.note,
      fields.phaseType,
      fields.sortOrder,
    ]);
    const pending = pendingPlanCreates.acquire(signature, signature, (id) => ({
      ...fields,
      id,
      threadId,
    }));
    try {
      await changePlan(get, set, pending.requestId, undefined, pending.payload);
      pendingPlanCreates.release(pending);
    } catch (error) {
      if (!shouldRetainPendingCreate(error)) {
        pendingPlanCreates.release(pending);
      }
      throw error;
    }
  },
  updatePlan: async (id, patch, options) => {
    const before = get().plans.find((p) => p.id === id);
    await changePlan(
      get,
      set,
      id,
      before,
      before && { ...before, ...patch },
      options,
    );
  },
  deletePlan: (id) =>
    changePlan(
      get,
      set,
      id,
      get().plans.find((p) => p.id === id),
      undefined,
    ),

  addThread: async (projectId, name, color = null) => {
    const authority = captureBoundPlotAuthority(get(), projectId);
    if (!authority) return;
    // sortOrder は「末尾」ではなく実際の最大キーの後に置く
    // （listPlotThreads の返却順に依存しないため）。
    const maxKey = get().threads.reduce<string | null>(
      (m, t) => (m === null || cmpKeys(t.sortOrder, m) > 0 ? t.sortOrder : m),
      null,
    );
    const sortOrder = generateKeyBetween(maxKey, null);
    const signature = JSON.stringify({ projectId, name, color });
    const pending = pendingThreadCreates.acquire(
      `thread:${signature}`,
      signature,
      (id) => ({ id, projectId, name, color, sortOrder }),
    );
    const outcome = await runRetainedPlotCreate(
      authority,
      pendingThreadCreates,
      pending,
      createPlotThread,
    );
    if (outcome.status !== "current") return;
    const created = outcome.value;
    if (!isCreateResultEntityPresent(created)) return;
    const originalTransactionId =
      getNativeMutationMetadata(created)?.maintenanceTransactionId;
    if (!originalTransactionId) {
      debugLog.error("PlotThreadStore", "addThread lineage missing");
    }
    if (getCreateResultMetadata(created)?.replayed) {
      if (get().threads.some((thread) => thread.id === created.id)) return;
      set({ threads: [...get().threads, created] });
    } else {
      set({ threads: [...get().threads, created] });
    }
    let currentThread = { ...created };
    const redoRestoreRequests =
      createPendingCreateRequestRegistry<PlotRestoreSnapshotPayload>();
    const undoDeleteRequests =
      createPendingCreateRequestRegistry<PlotDeleteSnapshotPayload>();
    if (!originalTransactionId) return;
    recordPlotHistory(
      {
        label: i18next.t("plotThread.history.addThread", "スレッド追加"),
        entityId: currentThread.id,
        undo: async () => {
          const liveThread = get().threads.find(
            (thread) => thread.id === currentThread.id,
          );
          if (!liveThread) {
            throw new Error(
              `plot thread '${currentThread.id}' is unavailable for history replay`,
            );
          }
          currentThread = liveThread;
          await replayPlotMutation(
            authority,
            () =>
              runRetainedPlotDelete(undoDeleteRequests, "delete", {
                projectId: currentThread.projectId,
                origin: "undo",
                originalTransactionId,
                thread: currentThread,
                links: [],
                branches: [],
              }),
            () =>
              set({
                threads: get().threads.filter(
                  (thread) => thread.id !== currentThread.id,
                ),
              }),
          );
        },
        redo: async () => {
          await replayPlotMutation(
            authority,
            () =>
              runRetainedPlotRestore(redoRestoreRequests, {
                projectId: currentThread.projectId,
                origin: "redo",
                originalTransactionId,
                thread: currentThread,
                links: [],
                branches: [],
              }),
            (restored) => {
              if (!restored.thread || restored.thread.id !== currentThread.id) {
                throw new Error(
                  `plot restore did not return thread '${currentThread.id}'`,
                );
              }
              currentThread = restored.thread;
              set({ threads: [...get().threads, currentThread] });
            },
          );
        },
      },
      undefined,
      authority,
    );
  },

  renameThread: async (id, name, options) => {
    const beforeThread = get().threads.find((t) => t.id === id);
    if (!beforeThread) {
      if (options?.preexistingDraft) {
        throw new Error(`Plot thread draft target is unavailable: ${id}`);
      }
      return;
    }
    const before = beforeThread.name;
    const authority = captureBoundPlotAuthority(get());
    if (!authority) {
      if (options?.preexistingDraft) {
        throw new Error(`Plot thread draft authority is stale: ${id}`);
      }
      return;
    }
    const outcome = await runAuthoritativeMutation(
      authority,
      () =>
        updatePlotThread(id, {
          projectId: authority.projectId,
          name,
          baseVersion: requiredPlotVersion(beforeThread, "plot thread"),
        }),
      options,
    );
    if (outcome.status !== "current") {
      if (options?.preexistingDraft) {
        throw new Error(`Plot thread draft authority changed: ${id}`);
      }
      return;
    }
    set({
      threads: get().threads.map((thread) =>
        thread.id === id ? outcome.value : thread,
      ),
    });
    const originalTransactionId = requirePlotMaintenanceTransaction(
      outcome.value,
      "plot thread update",
    );
    recordPlotHistory(
      {
        label: i18next.t("plotThread.history.renameThread", "スレッド名変更"),
        entityId: id,
        undo: async () => {
          await replayPlotMutation(
            authority,
            () =>
              updatePlotThread(
                id,
                {
                  projectId: authority.projectId,
                  name: before,
                  baseVersion: requiredCurrentPlotVersion(
                    get().threads,
                    id,
                    "plot thread",
                  ),
                },
                {
                  origin: "undo",
                  originalTransactionId,
                },
              ),
            (updated) => {
              set({
                threads: get().threads.map((t) => (t.id === id ? updated : t)),
              });
            },
          );
        },
        redo: async () => {
          await replayPlotMutation(
            authority,
            () =>
              updatePlotThread(
                id,
                {
                  projectId: authority.projectId,
                  name,
                  baseVersion: requiredCurrentPlotVersion(
                    get().threads,
                    id,
                    "plot thread",
                  ),
                },
                {
                  origin: "redo",
                  originalTransactionId,
                },
              ),
            (updated) => {
              set({
                threads: get().threads.map((t) => (t.id === id ? updated : t)),
              });
            },
          );
        },
      },
      undefined,
      authority,
    );
  },

  setThreadColor: async (id, color) => {
    const before = get().threads.find((t) => t.id === id);
    if (!before) return;
    const authority = captureBoundPlotAuthority(get());
    if (!authority) return;
    const outcome = await runAuthoritativeMutation(authority, () =>
      updatePlotThread(id, {
        projectId: authority.projectId,
        color,
        baseVersion: requiredPlotVersion(before, "plot thread"),
      }),
    );
    if (outcome.status !== "current") return;
    set({
      threads: get().threads.map((thread) =>
        thread.id === id ? outcome.value : thread,
      ),
    });
    const originalTransactionId = requirePlotMaintenanceTransaction(
      outcome.value,
      "plot thread color update",
    );
    const prevColor = before.color;
    recordPlotHistory(
      {
        label: i18next.t("plotThread.history.colorThread", "スレッド色変更"),
        entityId: id,
        undo: async () => {
          await replayPlotMutation(
            authority,
            () =>
              updatePlotThread(
                id,
                {
                  projectId: authority.projectId,
                  color: prevColor,
                  baseVersion: requiredCurrentPlotVersion(
                    get().threads,
                    id,
                    "plot thread",
                  ),
                },
                { origin: "undo", originalTransactionId },
              ),
            (updated) => {
              set({
                threads: get().threads.map((t) => (t.id === id ? updated : t)),
              });
            },
          );
        },
        redo: async () => {
          await replayPlotMutation(
            authority,
            () =>
              updatePlotThread(
                id,
                {
                  projectId: authority.projectId,
                  color,
                  baseVersion: requiredCurrentPlotVersion(
                    get().threads,
                    id,
                    "plot thread",
                  ),
                },
                { origin: "redo", originalTransactionId },
              ),
            (updated) => {
              set({
                threads: get().threads.map((t) => (t.id === id ? updated : t)),
              });
            },
          );
        },
      },
      undefined,
      authority,
    );
  },

  reorderThread: async (id, sortOrder) => {
    const beforeThread = get().threads.find((t) => t.id === id);
    if (!beforeThread) return;
    const before = beforeThread.sortOrder;
    const authority = captureBoundPlotAuthority(get());
    if (!authority) return;
    // 楽観更新: ドロップ直後にアニメの目標が新ホーム順になるよう、IPC await の前に
    // store の順序を先に反映する（失敗時のみ元へ戻す）。これをしないと await の間
    // homeLaneModel が旧順序のままで、掴んでいたスレッドが旧位置へ逆向きにイージング
    // してから新位置へ飛ぶチラつきが出る。
    set({
      threads: get().threads.map((t) =>
        t.id === id ? { ...t, sortOrder } : t,
      ),
    });
    try {
      const outcome = await runAuthoritativeMutation(authority, () =>
        updatePlotThread(id, {
          projectId: authority.projectId,
          sortOrder,
          baseVersion: requiredPlotVersion(beforeThread, "plot thread"),
        }),
      );
      if (outcome.status !== "current") {
        if (isCurrentMutationAuthority(authority)) {
          set({
            threads: get().threads.map((thread) =>
              thread.id === id ? { ...thread, sortOrder: before } : thread,
            ),
          });
        }
        return;
      }
      set({
        threads: get().threads.map((thread) =>
          thread.id === id ? outcome.value : thread,
        ),
      });
      const originalTransactionId = requirePlotMaintenanceTransaction(
        outcome.value,
        "plot thread reorder",
      );
      recordPlotHistory(
        {
          label: i18next.t(
            "plotThread.history.reorderThread",
            "スレッド並べ替え",
          ),
          entityId: id,
          undo: async () => {
            await replayPlotMutation(
              authority,
              () =>
                updatePlotThread(
                  id,
                  {
                    projectId: authority.projectId,
                    sortOrder: before,
                    baseVersion: requiredCurrentPlotVersion(
                      get().threads,
                      id,
                      "plot thread",
                    ),
                  },
                  {
                    origin: "undo",
                    originalTransactionId,
                  },
                ),
              (updated) => {
                set({
                  threads: get().threads.map((t) =>
                    t.id === id ? updated : t,
                  ),
                });
              },
            );
          },
          redo: async () => {
            await replayPlotMutation(
              authority,
              () =>
                updatePlotThread(
                  id,
                  {
                    projectId: authority.projectId,
                    sortOrder,
                    baseVersion: requiredCurrentPlotVersion(
                      get().threads,
                      id,
                      "plot thread",
                    ),
                  },
                  {
                    origin: "redo",
                    originalTransactionId,
                  },
                ),
              (updated) => {
                set({
                  threads: get().threads.map((t) =>
                    t.id === id ? updated : t,
                  ),
                });
              },
            );
          },
        },
        undefined,
        authority,
      );
      return;
    } catch (e) {
      if (before !== undefined && isCurrentMutationAuthority(authority))
        set({
          threads: get().threads.map((t) =>
            t.id === id ? { ...t, sortOrder: before } : t,
          ),
        });
      throw e;
    }
  },

  deleteThread: async (id) => {
    // 削除を待つ間の二度目の呼出しは、何もしない（同じ行を二度消さない）。
    if (pendingThreadDeletes.has(id)) return;
    pendingThreadDeletes.add(id);
    try {
      const thread = get().threads.find((t) => t.id === id);
      if (!thread) return;
      const authority = captureBoundPlotAuthority(get());
      if (!authority) return;
      const removedLinks = get().links.filter((l) => l.threadId === id);
      // from/to どちらかが消えた分岐エッジも CASCADE で消える。
      const removedBranches = get().branches.filter(
        (b) => b.fromThreadId === id || b.toThreadId === id,
      );
      const threadPlans = () => get().plans.filter((p) => p.threadId === id);
      let replaySnapshot = {
        projectId: authority.projectId,
        thread,
        links: removedLinks,
        branches: removedBranches,
      };
      let planDeletion: PlotThreadDeleteSnapshotResult["planDeletion"];
      const applyDelete = (result: PlotThreadDeleteSnapshotResult) => {
        planDeletion = result.planDeletion;
        set({
          threads: get().threads.filter((t) => t.id !== id),
          plans: get().plans.filter((p) => p.threadId !== id),
          links: get().links.filter((l) => l.threadId !== id), // CASCADE をローカルにも反映
          branches: get().branches.filter(
            (b) => b.fromThreadId !== id && b.toThreadId !== id,
          ),
        });
      };
      const outcome = await runAuthoritativeMutation(authority, () =>
        runRetainedPlotDelete(
          pendingPlotDeleteSnapshots,
          `thread:${authority.projectId}:${id}`,
          { ...replaySnapshot, plans: threadPlans() },
        ),
      );
      if (outcome.status !== "current") return;
      const originalTransactionId = requirePlotMaintenanceTransaction(
        outcome.value,
        "plot thread delete",
      );
      applyDelete(outcome.value);
      const undoRestoreRequests =
        createPendingCreateRequestRegistry<PlotRestoreSnapshotPayload>();
      const redoDeleteRequests =
        createPendingCreateRequestRegistry<PlotDeleteSnapshotPayload>();
      recordPlotHistory(
        {
          label: i18next.t("plotThread.history.deleteThread", "スレッド削除"),
          entityId: id,
          undo: async () => {
            const snapshot = replaySnapshot;
            await replayPlotMutation(
              authority,
              () =>
                runRetainedPlotRestore(undoRestoreRequests, {
                  projectId: snapshot.projectId,
                  origin: "undo",
                  originalTransactionId,
                  thread: snapshot.thread,
                  planDeletion,
                  links: snapshot.links,
                  branches: snapshot.branches,
                }),
              (restored) => {
                const restoredThread = restored.thread;
                const restoredLinks = snapshot.links.map((link) =>
                  restored.links.find((candidate) => candidate.id === link.id),
                );
                const restoredBranches = snapshot.branches.map((branch) =>
                  restored.branches.find(
                    (candidate) => candidate.id === branch.id,
                  ),
                );
                if (
                  !restoredThread ||
                  restoredThread.id !== snapshot.thread.id ||
                  restoredLinks.some((link) => !link) ||
                  restoredBranches.some((branch) => !branch)
                ) {
                  throw new Error(
                    `plot restore did not return the complete thread snapshot '${id}'`,
                  );
                }
                const links = restoredLinks as PlotThreadLinkRow[];
                const branches = restoredBranches as PlotThreadBranchRow[];
                replaySnapshot = {
                  projectId: snapshot.projectId,
                  thread: restoredThread,
                  links,
                  branches,
                };
                set({
                  threads: [...get().threads, restoredThread],
                  plans: [...get().plans, ...(restored.plans ?? [])],
                  links: [...get().links, ...links],
                  branches: [...get().branches, ...branches],
                });
              },
            );
          },
          redo: async () => {
            const previous = replaySnapshot;
            const snapshot = {
              projectId: previous.projectId,
              thread: requiredCurrentPlotRow(
                get().threads,
                previous.thread.id,
                "plot thread",
              ),
              links: previous.links.map((link) =>
                requiredCurrentPlotRow(get().links, link.id, "plot marker"),
              ),
              branches: previous.branches.map((branch) =>
                requiredCurrentPlotRow(
                  get().branches,
                  branch.id,
                  "plot branch",
                ),
              ),
            };
            replaySnapshot = snapshot;
            await replayPlotMutation(
              authority,
              () =>
                runRetainedPlotDelete(redoDeleteRequests, "delete", {
                  ...snapshot,
                  plans: threadPlans(),
                  origin: "redo",
                  originalTransactionId,
                }),
              applyDelete,
            );
          },
        },
        undefined,
        authority,
      );
    } finally {
      pendingThreadDeletes.delete(id);
    }
  },

  addMarker: async (threadId, nodeId, phaseType) => {
    if (!get().threads.some((thread) => thread.id === threadId)) return;
    const authority = captureBoundPlotAuthority(get());
    if (!authority) return;
    const signature = JSON.stringify({
      projectId: authority.projectId,
      threadId,
      nodeId,
      phaseType,
    });
    const pending = pendingLinkCreates.acquire(
      `link:${signature}`,
      signature,
      (id) => ({
        id,
        projectId: authority.projectId,
        threadId,
        nodeId,
        phaseType,
      }),
    );
    const outcome = await runRetainedPlotCreate(
      authority,
      pendingLinkCreates,
      pending,
      createPlotThreadLink,
    );
    if (outcome.status !== "current") return;
    const created = outcome.value;
    if (!isCreateResultEntityPresent(created)) return;
    const originalTransactionId = requirePlotMaintenanceTransaction(
      created,
      "plot marker create",
    );
    if (getCreateResultMetadata(created)?.replayed) {
      if (get().links.some((link) => link.id === created.id)) return;
      set({ links: [...get().links, created] });
    } else {
      set({ links: [...get().links, created] });
    }
    let currentLink = { ...created };
    const redoRestoreRequests =
      createPendingCreateRequestRegistry<PlotRestoreSnapshotPayload>();
    recordPlotHistory(
      {
        label: i18next.t("plotThread.history.addMarker", "マーカー追加"),
        entityId: currentLink.id,
        undo: async () => {
          currentLink = requiredCurrentPlotRow(
            get().links,
            currentLink.id,
            "plot marker",
          );
          await replayPlotMutation(
            authority,
            () =>
              deletePlotThreadLink(currentLink.id, {
                projectId: authority.projectId,
                origin: "undo",
                originalTransactionId,
                baseVersion: requiredCurrentPlotVersion(
                  get().links,
                  currentLink.id,
                  "plot marker",
                ),
              }),
            () =>
              set({
                links: get().links.filter((link) => link.id !== currentLink.id),
              }),
          );
        },
        redo: async () => {
          await replayPlotMutation(
            authority,
            () =>
              runRetainedPlotRestore(redoRestoreRequests, {
                projectId: authority.projectId,
                origin: "redo",
                originalTransactionId,
                thread: null,
                links: [currentLink],
                branches: [],
              }),
            (restored) => {
              const link = restored.links.find(
                (candidate) => candidate.id === currentLink.id,
              );
              if (!link) {
                throw new Error(
                  `plot restore did not return marker '${currentLink.id}'`,
                );
              }
              currentLink = link;
              set({ links: [...get().links, link] });
            },
          );
        },
      },
      undefined,
      authority,
    );
  },

  importPlotThreads: async (projectId, proposals) => {
    const result: PlotThreadImportResult = {
      createdThreads: [],
      createdMarkers: [],
      skipped: [],
      failed: [],
      aborted: false,
    };
    const authority = captureBoundPlotAuthority(get(), projectId);
    if (!authority) {
      result.aborted = true;
      return result;
    }
    const importProgressKeys = new Set<string>();

    // 成功した mutation だけを明示 collector へ入れ、部分失敗時にも正確な
    // composite Undo と項目別結果を返す。ambient な async batch は使わない。
    await useGlobalHistoryStore.getState().runAsTransaction(
      {
        kind: "plot",
        label: i18next.t("plotThread.history.importThreads", "スレッド取込"),
        shouldCommit: () =>
          !result.aborted && isCurrentMutationAuthority(authority),
      },
      async (collector) => {
        for (const [proposalIndex, proposal] of proposals.entries()) {
          const name = proposal.name.trim();
          if (name.length === 0 || proposal.markers.length === 0) {
            result.skipped.push({
              kind: "thread",
              proposalIndex,
              label: name || proposal.name,
              code: "INVALID_PROPOSAL",
            });
            continue;
          }
          if (!isCurrentMutationAuthority(authority)) {
            result.aborted = true;
            return;
          }

          // --- thread ---
          const color = proposal.color ?? null;
          const description = proposal.description?.trim() || null;
          const threadPayloadSignature = JSON.stringify({
            projectId,
            name,
            color,
            description,
          });
          const proposalRetryKey =
            proposal.retryKey ??
            JSON.stringify({
              proposalIndex,
              projectId,
              name,
              color,
              description,
            });
          const importProgressKey = `${projectId}:${proposalRetryKey}`;
          importProgressKeys.add(importProgressKey);
          const resumedThreadId =
            pendingPlotImportThreads.get(importProgressKey);
          let thread = resumedThreadId
            ? get().threads.find(
                (candidate) => candidate.id === resumedThreadId,
              )
            : undefined;
          const resumedImportThread = thread !== undefined;
          if (resumedThreadId && !thread) {
            pendingPlotImportThreads.delete(importProgressKey);
          }

          if (!thread) {
            const maxKey = get().threads.reduce<string | null>(
              (max, candidate) =>
                max === null || cmpKeys(candidate.sortOrder, max) > 0
                  ? candidate.sortOrder
                  : max,
              null,
            );
            const sortOrder = generateKeyBetween(maxKey, null);
            const pendingThread = pendingThreadCreates.acquire(
              `import-thread:${proposalRetryKey}:${threadPayloadSignature}`,
              threadPayloadSignature,
              (id) => ({
                id,
                projectId,
                name,
                color,
                description,
                sortOrder,
              }),
            );
            let threadOutcome;
            try {
              threadOutcome = await runRetainedPlotCreate(
                authority,
                pendingThreadCreates,
                pendingThread,
                (payload) => createPlotThread(payload, { origin: "import" }),
              );
            } catch {
              result.failed.push({
                kind: "thread",
                proposalIndex,
                label: name,
                code: "CREATE_FAILED",
              });
              continue;
            }
            if (threadOutcome.status !== "current") {
              result.aborted = true;
              return;
            }
            thread = threadOutcome.value;
            if (!isCreateResultEntityPresent(thread)) {
              result.failed.push({
                kind: "thread",
                proposalIndex,
                label: name,
                code: "CREATE_FAILED",
              });
              continue;
            }
            const threadAlreadyPresent = get().threads.some(
              (candidate) => candidate.id === thread?.id,
            );
            if (!threadAlreadyPresent) {
              set({ threads: [...get().threads, thread] });
            }
            result.createdThreads.push(thread);
            pendingPlotImportThreads.set(importProgressKey, thread.id);

            if (
              !getCreateResultMetadata(thread)?.replayed ||
              !threadAlreadyPresent
            ) {
              const originalTransactionId = requirePlotMaintenanceTransaction(
                thread,
                "imported plot thread create",
              );
              let currentThread = { ...thread };
              const redoRestoreRequests =
                createPendingCreateRequestRegistry<PlotRestoreSnapshotPayload>();
              const undoDeleteRequests =
                createPendingCreateRequestRegistry<PlotDeleteSnapshotPayload>();
              recordPlotHistory(
                {
                  label: i18next.t(
                    "plotThread.history.addThread",
                    "スレッド追加",
                  ),
                  entityId: currentThread.id,
                  undo: async () => {
                    const liveThread = get().threads.find(
                      (candidate) => candidate.id === currentThread.id,
                    );
                    if (!liveThread) {
                      throw new Error(
                        `plot thread '${currentThread.id}' is unavailable for history replay`,
                      );
                    }
                    currentThread = liveThread;
                    await replayPlotMutation(
                      authority,
                      () =>
                        runRetainedPlotDelete(undoDeleteRequests, "delete", {
                          projectId: currentThread.projectId,
                          origin: "undo",
                          originalTransactionId,
                          thread: currentThread,
                          links: [],
                          branches: [],
                        }),
                      () =>
                        set({
                          threads: get().threads.filter(
                            (candidate) => candidate.id !== currentThread.id,
                          ),
                        }),
                    );
                  },
                  redo: async () => {
                    await replayPlotMutation(
                      authority,
                      () =>
                        runRetainedPlotRestore(redoRestoreRequests, {
                          projectId: currentThread.projectId,
                          origin: "redo",
                          originalTransactionId,
                          thread: currentThread,
                          links: [],
                          branches: [],
                        }),
                      (restored) => {
                        if (
                          !restored.thread ||
                          restored.thread.id !== currentThread.id
                        ) {
                          throw new Error(
                            `plot restore did not return thread '${currentThread.id}'`,
                          );
                        }
                        currentThread = restored.thread;
                        set({
                          threads: [...get().threads, currentThread],
                        });
                      },
                    );
                  },
                },
                collector,
                authority,
              );
            }
          }

          if (!thread) {
            result.failed.push({
              kind: "thread",
              proposalIndex,
              label: name,
              code: "CREATE_FAILED",
            });
            continue;
          }

          // --- markers（phase 検証 + dedup）---
          const seen = new Set<string>();
          for (const [markerIndex, marker] of proposal.markers.entries()) {
            const markerLabel = marker.nodeId || name;
            if (
              !(PLOT_PHASE_TYPES as readonly string[]).includes(
                marker.phaseType,
              )
            ) {
              result.skipped.push({
                kind: "marker",
                proposalIndex,
                markerIndex,
                label: markerLabel,
                code: "INVALID_PHASE",
              });
              continue;
            }
            if (!marker.nodeId) {
              result.skipped.push({
                kind: "marker",
                proposalIndex,
                markerIndex,
                label: name,
                code: "MISSING_NODE",
              });
              continue;
            }
            const key = `${marker.nodeId}::${marker.phaseType}`;
            if (seen.has(key)) {
              result.skipped.push({
                kind: "marker",
                proposalIndex,
                markerIndex,
                label: markerLabel,
                code: "DUPLICATE",
              });
              continue;
            }
            seen.add(key);
            if (
              get().links.some(
                (link) =>
                  link.threadId === thread.id &&
                  link.nodeId === marker.nodeId &&
                  link.phaseType === marker.phaseType,
              )
            ) {
              if (resumedImportThread) {
                continue;
              }
              result.skipped.push({
                kind: "marker",
                proposalIndex,
                markerIndex,
                label: markerLabel,
                code: "DUPLICATE",
              });
              continue;
            }
            if (!isCurrentMutationAuthority(authority)) {
              result.aborted = true;
              return;
            }

            const note = marker.note?.trim() || null;
            const linkSignature = JSON.stringify({
              projectId,
              threadId: thread.id,
              nodeId: marker.nodeId,
              phaseType: marker.phaseType,
              note,
            });
            const pendingLink = pendingLinkCreates.acquire(
              `import-link:${proposalRetryKey}:${markerIndex}:${linkSignature}`,
              linkSignature,
              (id) => ({
                id,
                projectId,
                threadId: thread.id,
                nodeId: marker.nodeId,
                phaseType: marker.phaseType,
                note,
              }),
            );
            let linkOutcome;
            try {
              linkOutcome = await runRetainedPlotCreate(
                authority,
                pendingLinkCreates,
                pendingLink,
                (payload) =>
                  createPlotThreadLink(payload, { origin: "import" }),
              );
            } catch {
              result.failed.push({
                kind: "marker",
                proposalIndex,
                markerIndex,
                label: markerLabel,
                code: "CREATE_FAILED",
              });
              continue;
            }
            if (linkOutcome.status !== "current") {
              result.aborted = true;
              return;
            }
            const link = linkOutcome.value;
            if (!isCreateResultEntityPresent(link)) {
              result.failed.push({
                kind: "marker",
                proposalIndex,
                markerIndex,
                label: markerLabel,
                code: "CREATE_FAILED",
              });
              continue;
            }
            const linkAlreadyPresent = get().links.some(
              (candidate) => candidate.id === link.id,
            );
            if (!linkAlreadyPresent) {
              set({ links: [...get().links, link] });
            }
            result.createdMarkers.push(link);
            if (getCreateResultMetadata(link)?.replayed && linkAlreadyPresent) {
              continue;
            }
            const originalTransactionId = requirePlotMaintenanceTransaction(
              link,
              "imported plot marker create",
            );
            let currentLink = { ...link };
            const redoRestoreRequests =
              createPendingCreateRequestRegistry<PlotRestoreSnapshotPayload>();
            recordPlotHistory(
              {
                label: i18next.t(
                  "plotThread.history.addMarker",
                  "マーカー追加",
                ),
                entityId: currentLink.id,
                undo: async () => {
                  currentLink = requiredCurrentPlotRow(
                    get().links,
                    currentLink.id,
                    "plot marker",
                  );
                  await replayPlotMutation(
                    authority,
                    () =>
                      deletePlotThreadLink(currentLink.id, {
                        projectId: authority.projectId,
                        origin: "undo",
                        originalTransactionId,
                        baseVersion: requiredCurrentPlotVersion(
                          get().links,
                          currentLink.id,
                          "plot marker",
                        ),
                      }),
                    () =>
                      set({
                        links: get().links.filter(
                          (candidate) => candidate.id !== currentLink.id,
                        ),
                      }),
                  );
                },
                redo: async () => {
                  await replayPlotMutation(
                    authority,
                    () =>
                      runRetainedPlotRestore(redoRestoreRequests, {
                        projectId: authority.projectId,
                        origin: "redo",
                        originalTransactionId,
                        thread: null,
                        links: [currentLink],
                        branches: [],
                      }),
                    (restored) => {
                      const restoredLink = restored.links.find(
                        (candidate) => candidate.id === currentLink.id,
                      );
                      if (!restoredLink) {
                        throw new Error(
                          `plot restore did not return marker '${currentLink.id}'`,
                        );
                      }
                      currentLink = restoredLink;
                      set({ links: [...get().links, restoredLink] });
                    },
                  );
                },
              },
              collector,
              authority,
            );
          }
        }
      },
    );
    if (
      !result.aborted &&
      result.skipped.length === 0 &&
      result.failed.length === 0
    ) {
      for (const key of importProgressKeys) {
        pendingPlotImportThreads.delete(key);
      }
    }
    return result;
  },

  updateMarker: async (id, patch, history, options) => {
    const before = get().links.find((l) => l.id === id);
    if (!before) {
      if (options?.preexistingDraft) {
        throw new Error(`Plot marker draft target is unavailable: ${id}`);
      }
      return;
    }
    if (
      patch.threadId !== undefined &&
      !get().threads.some((thread) => thread.id === patch.threadId)
    ) {
      if (options?.preexistingDraft) {
        throw new Error(`Plot marker draft thread is unavailable: ${id}`);
      }
      return;
    }
    const authority = captureBoundPlotAuthority(get());
    if (!authority) {
      if (options?.preexistingDraft) {
        throw new Error(`Plot marker draft authority is stale: ${id}`);
      }
      return;
    }
    const outcome = await runAuthoritativeMutation(
      authority,
      () =>
        updatePlotThreadLink(id, {
          projectId: authority.projectId,
          ...patch,
          baseVersion: requiredPlotVersion(before, "plot marker"),
        }),
      options,
    );
    if (outcome.status !== "current") {
      if (options?.preexistingDraft) {
        throw new Error(`Plot marker draft authority changed: ${id}`);
      }
      return;
    }
    set({
      links: get().links.map((link) => (link.id === id ? outcome.value : link)),
    });
    const originalTransactionId = requirePlotMaintenanceTransaction(
      outcome.value,
      "plot marker update",
    );
    // patch で触れたキーだけ元値を控える before patch を作る。
    const beforePatch: typeof patch = {};
    if ("threadId" in patch) beforePatch.threadId = before.threadId;
    if ("nodeId" in patch) beforePatch.nodeId = before.nodeId;
    if ("phaseType" in patch) beforePatch.phaseType = before.phaseType;
    if ("note" in patch) beforePatch.note = before.note;
    recordPlotHistory(
      {
        label: markerPatchLabel(patch),
        entityId: id,
        undo: async () => {
          await replayPlotMutation(
            authority,
            () =>
              updatePlotThreadLink(
                id,
                {
                  projectId: authority.projectId,
                  ...beforePatch,
                  baseVersion: requiredCurrentPlotVersion(
                    get().links,
                    id,
                    "plot marker",
                  ),
                },
                { origin: "undo", originalTransactionId },
              ),
            (updated) => {
              set({
                links: get().links.map((link) =>
                  link.id === id ? updated : link,
                ),
              });
            },
          );
        },
        redo: async () => {
          await replayPlotMutation(
            authority,
            () =>
              updatePlotThreadLink(
                id,
                {
                  projectId: authority.projectId,
                  ...patch,
                  baseVersion: requiredCurrentPlotVersion(
                    get().links,
                    id,
                    "plot marker",
                  ),
                },
                { origin: "redo", originalTransactionId },
              ),
            (updated) => {
              set({
                links: get().links.map((link) =>
                  link.id === id ? updated : link,
                ),
              });
            },
          );
        },
      },
      history,
      authority,
    );
  },

  moveMarkerBundle: async (plan) => {
    const markerBefore = get().links.find((link) => link.id === plan.markerId);
    const authority = captureBoundPlotAuthority(get());
    if (!markerBefore || !authority) return;
    const markerThreadId = plan.markerPatch.threadId ?? markerBefore.threadId;
    if (!get().threads.some((thread) => thread.id === markerThreadId)) return;

    const deletes = new Set(plan.branchDeletes ?? []);
    const updateIds = new Set(
      (plan.branchUpdates ?? []).map((transition) => transition.id),
    );
    if (
      deletes.size !== (plan.branchDeletes ?? []).length ||
      updateIds.size !== (plan.branchUpdates ?? []).length ||
      [...deletes].some((id) => updateIds.has(id))
    ) {
      return;
    }

    const branchById = new Map(
      get().branches.map((branch) => [branch.id, branch] as const),
    );
    const branchUpdates = (plan.branchUpdates ?? []).map((transition) => {
      const before = branchById.get(transition.id);
      return before
        ? { before, after: { ...before, ...transition.patch } }
        : null;
    });
    if (branchUpdates.some((transition) => transition === null)) return;
    const deletedBranches = [...deletes].map((id) => branchById.get(id));
    if (deletedBranches.some((branch) => branch === undefined)) return;

    const knownThread = (id: string) =>
      get().threads.some((thread) => thread.id === id);
    const proposedBranches = [
      ...get()
        .branches.filter((branch) => !deletes.has(branch.id))
        .map(
          (branch) =>
            branchUpdates.find(
              (transition) => transition?.before.id === branch.id,
            )?.after ?? branch,
        ),
      ...(plan.branchCreates ?? []).map((branch, index) => ({
        id: `pending:${index}`,
        projectId: authority.projectId,
        ...branch,
        semanticKey: `${branch.fromThreadId}|${branch.toThreadId}|${branch.atNodeId}|${branch.kind}`,
        version: 0,
        createdAt: "",
        updatedAt: "",
      })),
    ];
    const topology = new Set<string>();
    for (const branch of proposedBranches) {
      if (
        branch.fromThreadId === branch.toThreadId ||
        !knownThread(branch.fromThreadId) ||
        !knownThread(branch.toThreadId)
      ) {
        return;
      }
      const key = JSON.stringify([
        branch.fromThreadId,
        branch.toThreadId,
        branch.atNodeId,
        branch.kind,
      ]);
      if (topology.has(key)) return;
      topology.add(key);
    }

    const markerChanged =
      markerThreadId !== markerBefore.threadId ||
      (plan.markerPatch.nodeId !== undefined &&
        plan.markerPatch.nodeId !== markerBefore.nodeId);
    if (
      !markerChanged &&
      branchUpdates.length === 0 &&
      deletes.size === 0 &&
      (plan.branchCreates ?? []).length === 0
    ) {
      return;
    }

    const semanticSignature = JSON.stringify({
      projectId: authority.projectId,
      markerBefore,
      markerPatch: plan.markerPatch,
      branchUpdates,
      deletedBranches,
      branchCreates: plan.branchCreates ?? [],
    });
    const pending = pendingPlotMarkerMoves.acquire(
      `marker-move:${authority.projectId}:${plan.markerId}`,
      semanticSignature,
      (requestId) => {
        const now = new Date().toISOString();
        const markerAfterBase = {
          ...markerBefore,
          ...plan.markerPatch,
        };
        return {
          requestId,
          projectId: authority.projectId,
          markerBefore,
          markerAfter: {
            ...markerAfterBase,
            semanticKey: nextPlotSemanticKey(
              markerBefore.semanticKey,
              plotLinkNaturalKey(markerBefore),
              plotLinkNaturalKey(markerAfterBase),
            ),
            version: nextPlotVersion(markerBefore.version),
            updatedAt: now,
          },
          branchTransitions: [
            ...branchUpdates.map((transition) => {
              const value = transition!;
              const nextNatural = plotBranchNaturalKey(value.after);
              return {
                before: value.before,
                after: {
                  ...value.after,
                  semanticKey: nextPlotSemanticKey(
                    value.before.semanticKey,
                    plotBranchNaturalKey(value.before),
                    nextNatural,
                  ),
                  version: nextPlotVersion(value.before.version),
                  updatedAt: now,
                },
              };
            }),
            ...deletedBranches.map((branch) => ({
              before: branch!,
              after: null,
            })),
            ...(plan.branchCreates ?? []).map((branch) => ({
              before: null,
              after: {
                id: crypto.randomUUID(),
                projectId: authority.projectId,
                ...branch,
                semanticKey: `${branch.fromThreadId}|${branch.toThreadId}|${branch.atNodeId}|${branch.kind}`,
                version: 0,
                createdAt: now,
                updatedAt: now,
              },
            })),
          ],
        };
      },
    );
    const outcome = await runRetainedPlotCreate(
      authority,
      pendingPlotMarkerMoves,
      pending,
      movePlotMarkerBundle,
    );
    if (
      outcome.status !== "current" ||
      !isCreateResultEntityPresent(outcome.value)
    ) {
      return;
    }

    const persistedBranches = new Map(
      outcome.value.branches.map((branch) => [branch.id, branch] as const),
    );
    const bundle: Omit<PlotThreadMoveMarkerBundle, "requestId"> = {
      projectId: pending.payload.projectId,
      markerBefore: pending.payload.markerBefore,
      markerAfter: outcome.value.marker,
      branchTransitions: pending.payload.branchTransitions.map(
        (transition) => ({
          before: transition.before,
          after: transition.after
            ? (persistedBranches.get(transition.after.id) ?? transition.after)
            : null,
        }),
      ),
    };
    const publish = (
      appliedBundle: Omit<PlotThreadMoveMarkerBundle, "requestId">,
      result: PlotThreadMoveMarkerBundleResult,
    ) => {
      const transitionedIds = new Set(
        appliedBundle.branchTransitions.flatMap((transition) => [
          ...(transition.before ? [transition.before.id] : []),
          ...(transition.after ? [transition.after.id] : []),
        ]),
      );
      set({
        links: get().links.map((link) =>
          link.id === appliedBundle.markerBefore.id ? result.marker : link,
        ),
        branches: [
          ...get().branches.filter((branch) => !transitionedIds.has(branch.id)),
          ...result.branches,
        ],
      });
    };
    publish(bundle, outcome.value);
    const originalTransactionId = requirePlotMaintenanceTransaction(
      outcome.value,
      "plot marker move",
    );

    let undoBundle = reverseAppliedPlotMarkerMove(bundle, outcome.value);
    let redoBundle = bundle;
    const undoRequests =
      createPendingCreateRequestRegistry<PlotThreadMoveMarkerBundle>();
    const redoRequests =
      createPendingCreateRequestRegistry<PlotThreadMoveMarkerBundle>();
    recordPlotHistory(
      {
        label: i18next.t("plotThread.history.moveMarker", "マーカー移動"),
        entityId: markerBefore.id,
        undo: async () => {
          const applied = refreshPlotMarkerMoveBundle(
            undoBundle,
            get().links,
            get().branches,
          );
          undoBundle = applied;
          await replayPlotMutation(
            authority,
            () =>
              runRetainedPlotMarkerMove(undoRequests, "undo-marker-move", {
                ...applied,
                origin: "undo",
                originalTransactionId,
              }),
            (result) => {
              publish(applied, result);
              redoBundle = reverseAppliedPlotMarkerMove(applied, result);
            },
          );
        },
        redo: async () => {
          const applied = refreshPlotMarkerMoveBundle(
            redoBundle,
            get().links,
            get().branches,
          );
          redoBundle = applied;
          await replayPlotMutation(
            authority,
            () =>
              runRetainedPlotMarkerMove(redoRequests, "redo-marker-move", {
                ...applied,
                origin: "redo",
                originalTransactionId,
              }),
            (result) => {
              publish(applied, result);
              undoBundle = reverseAppliedPlotMarkerMove(applied, result);
            },
          );
        },
      },
      undefined,
      authority,
    );
  },

  deleteMarker: async (id) => {
    const link = get().links.find((l) => l.id === id);
    if (!link) return;
    const authority = captureBoundPlotAuthority(get());
    if (!authority) return;
    // アンカー側のエッジをカスケード削除。統一モデル: branch も merge も
    // マーカーは移動先 = to 側に乗る（PlotBranchEditor / D&D 共通）。よってアンカー =
    // to===threadId && atNodeId===nodeId のエッジ。
    // ただし同一(thread,scene)に別 phase のマーカーが残るなら、そのエッジは
    // まだアンカーされているので消さない（複数 phase の取り残し防止）。
    const orphanIds = new Set<string>();
    const stillAnchored = get().links.some(
      (l) =>
        l.id !== id && l.threadId === link.threadId && l.nodeId === link.nodeId,
    );
    if (!stillAnchored) {
      for (const b of get().branches) {
        if (b.atNodeId === link.nodeId && b.toThreadId === link.threadId) {
          orphanIds.add(b.id);
        }
      }
    }
    // set より前（まだ存在するうち）に消えるエッジの完全な行を控える。
    const removedBranches = get().branches.filter((b) => orphanIds.has(b.id));
    const deleteSnapshot = {
      projectId: authority.projectId,
      link,
      branches: removedBranches,
    };
    const outcome = await runAuthoritativeMutation(authority, () =>
      runRetainedPlotDelete(
        pendingPlotDeleteSnapshots,
        `marker:${authority.projectId}:${id}`,
        deleteSnapshot,
      ),
    );
    if (outcome.status !== "current") return;
    const originalTransactionId = requirePlotMaintenanceTransaction(
      outcome.value,
      "plot marker delete",
    );
    set({
      links: get().links.filter((l) => l.id !== id),
      branches: get().branches.filter((b) => !orphanIds.has(b.id)),
    });
    let replaySnapshot = deleteSnapshot;
    const undoRestoreRequests =
      createPendingCreateRequestRegistry<PlotRestoreSnapshotPayload>();
    const redoDeleteRequests =
      createPendingCreateRequestRegistry<PlotDeleteSnapshotPayload>();
    recordPlotHistory(
      {
        label: i18next.t("plotThread.history.deleteMarker", "マーカー削除"),
        entityId: id,
        undo: async () => {
          const snapshot = replaySnapshot;
          await replayPlotMutation(
            authority,
            () =>
              runRetainedPlotRestore(undoRestoreRequests, {
                projectId: authority.projectId,
                origin: "undo",
                originalTransactionId,
                thread: null,
                links: [snapshot.link],
                branches: snapshot.branches,
              }),
            (restored) => {
              const restoredLink = restored.links.find(
                (candidate) => candidate.id === snapshot.link.id,
              );
              const restoredBranches = snapshot.branches.map((branch) =>
                restored.branches.find(
                  (candidate) => candidate.id === branch.id,
                ),
              );
              if (!restoredLink || restoredBranches.some((branch) => !branch)) {
                throw new Error(
                  `plot restore did not return the complete marker snapshot '${id}'`,
                );
              }
              const branches = restoredBranches as PlotThreadBranchRow[];
              replaySnapshot = {
                projectId: authority.projectId,
                link: restoredLink,
                branches,
              };
              set({
                links: [...get().links, restoredLink],
                branches: [...get().branches, ...branches],
              });
            },
          );
        },
        redo: async () => {
          const previous = replaySnapshot;
          const snapshot = {
            projectId: previous.projectId,
            link: requiredCurrentPlotRow(
              get().links,
              previous.link.id,
              "plot marker",
            ),
            branches: previous.branches.map((branch) =>
              requiredCurrentPlotRow(get().branches, branch.id, "plot branch"),
            ),
          };
          replaySnapshot = snapshot;
          await replayPlotMutation(
            authority,
            () =>
              runRetainedPlotDelete(redoDeleteRequests, "delete", {
                ...snapshot,
                origin: "redo",
                originalTransactionId,
              }),
            () =>
              set({
                links: get().links.filter((candidate) => candidate.id !== id),
                branches: get().branches.filter(
                  (candidate) =>
                    !snapshot.branches.some(
                      (removed) => removed.id === candidate.id,
                    ),
                ),
              }),
          );
        },
      },
      undefined,
      authority,
    );
  },

  addBranch: async (data, history) => {
    const authority = captureBoundPlotAuthority(get(), data.projectId);
    // 自己参照を弾く。
    if (data.fromThreadId === data.toThreadId) return;
    if (!authority || !isCurrentMutationAuthority(authority)) return;
    // UX 向け XPROJ preflight: from/to は現在ロード中（＝同一 project）の
    // スレッドのみ許可。native create transaction でも最終的に再検証する。
    const threads = get().threads;
    const known = (id: string) => threads.some((t) => t.id === id);
    if (!known(data.fromThreadId) || !known(data.toThreadId)) return;
    // 同一(from,to,atNode,kind)の重複を弾く（DnD/手動の両経路で共通）。
    const dup = get().branches.some(
      (b) =>
        b.fromThreadId === data.fromThreadId &&
        b.toThreadId === data.toThreadId &&
        b.atNodeId === data.atNodeId &&
        b.kind === data.kind,
    );
    if (dup) return;
    const signature = JSON.stringify(data);
    const pending = pendingBranchCreates.acquire(
      `branch:${signature}`,
      signature,
      (id) => ({ id, ...data }),
    );
    const outcome = await runRetainedPlotCreate(
      authority,
      pendingBranchCreates,
      pending,
      createPlotThreadBranch,
    );
    if (outcome.status !== "current") return;
    const created = outcome.value;
    if (!isCreateResultEntityPresent(created)) return;
    const originalTransactionId = requirePlotMaintenanceTransaction(
      created,
      "plot branch create",
    );
    if (getCreateResultMetadata(created)?.replayed) {
      if (get().branches.some((branch) => branch.id === created.id)) return;
      set({ branches: [...get().branches, created] });
    } else {
      set({ branches: [...get().branches, created] });
    }
    let currentBranch = { ...created };
    const redoRestoreRequests =
      createPendingCreateRequestRegistry<PlotRestoreSnapshotPayload>();
    recordPlotHistory(
      {
        label: i18next.t("plotThread.history.addBranch", "分岐 / 合流を追加"),
        entityId: currentBranch.id,
        undo: async () => {
          currentBranch = requiredCurrentPlotRow(
            get().branches,
            currentBranch.id,
            "plot branch",
          );
          await replayPlotMutation(
            authority,
            () =>
              deletePlotThreadBranch(currentBranch.id, {
                projectId: authority.projectId,
                origin: "undo",
                originalTransactionId,
                baseVersion: requiredCurrentPlotVersion(
                  get().branches,
                  currentBranch.id,
                  "plot branch",
                ),
              }),
            () =>
              set({
                branches: get().branches.filter(
                  (candidate) => candidate.id !== currentBranch.id,
                ),
              }),
          );
        },
        redo: async () => {
          await replayPlotMutation(
            authority,
            () =>
              runRetainedPlotRestore(redoRestoreRequests, {
                projectId: currentBranch.projectId,
                origin: "redo",
                originalTransactionId,
                thread: null,
                links: [],
                branches: [currentBranch],
              }),
            (restored) => {
              const branch = restored.branches.find(
                (candidate) => candidate.id === currentBranch.id,
              );
              if (!branch) {
                throw new Error(
                  `plot restore did not return branch '${currentBranch.id}'`,
                );
              }
              currentBranch = branch;
              set({ branches: [...get().branches, branch] });
            },
          );
        },
      },
      history,
      authority,
    );
  },

  updateBranch: async (id, patch, history) => {
    const before = get().branches.find((b) => b.id === id);
    if (!before) return;
    const nextFromThreadId = patch.fromThreadId ?? before.fromThreadId;
    const nextToThreadId = patch.toThreadId ?? before.toThreadId;
    if (
      !get().threads.some((thread) => thread.id === nextFromThreadId) ||
      !get().threads.some((thread) => thread.id === nextToThreadId)
    ) {
      return;
    }
    const authority = captureBoundPlotAuthority(get());
    if (!authority) return;
    const outcome = await runAuthoritativeMutation(authority, () =>
      updatePlotThreadBranch(id, {
        projectId: authority.projectId,
        ...patch,
        baseVersion: requiredPlotVersion(before, "plot branch"),
      }),
    );
    if (outcome.status !== "current") return;
    set({
      branches: get().branches.map((branch) =>
        branch.id === id ? outcome.value : branch,
      ),
    });
    const originalTransactionId = requirePlotMaintenanceTransaction(
      outcome.value,
      "plot branch update",
    );
    const beforePatch: typeof patch = {};
    if ("fromThreadId" in patch) beforePatch.fromThreadId = before.fromThreadId;
    if ("toThreadId" in patch) beforePatch.toThreadId = before.toThreadId;
    if ("atNodeId" in patch) beforePatch.atNodeId = before.atNodeId;
    recordPlotHistory(
      {
        label: i18next.t(
          "plotThread.history.updateBranch",
          "分岐 / 合流を変更",
        ),
        entityId: id,
        undo: async () => {
          await replayPlotMutation(
            authority,
            () =>
              updatePlotThreadBranch(
                id,
                {
                  projectId: authority.projectId,
                  ...beforePatch,
                  baseVersion: requiredCurrentPlotVersion(
                    get().branches,
                    id,
                    "plot branch",
                  ),
                },
                { origin: "undo", originalTransactionId },
              ),
            (updated) => {
              set({
                branches: get().branches.map((branch) =>
                  branch.id === id ? updated : branch,
                ),
              });
            },
          );
        },
        redo: async () => {
          await replayPlotMutation(
            authority,
            () =>
              updatePlotThreadBranch(
                id,
                {
                  projectId: authority.projectId,
                  ...patch,
                  baseVersion: requiredCurrentPlotVersion(
                    get().branches,
                    id,
                    "plot branch",
                  ),
                },
                { origin: "redo", originalTransactionId },
              ),
            (updated) => {
              set({
                branches: get().branches.map((branch) =>
                  branch.id === id ? updated : branch,
                ),
              });
            },
          );
        },
      },
      history,
      authority,
    );
  },

  deleteBranch: async (id, history) => {
    const removed = get().branches.find((b) => b.id === id);
    if (!removed) return;
    const authority = captureBoundPlotAuthority(get());
    if (!authority) return;
    const outcome = await runAuthoritativeMutation(authority, () =>
      deletePlotThreadBranch(id, {
        projectId: authority.projectId,
        baseVersion: requiredPlotVersion(removed, "plot branch"),
      }),
    );
    if (outcome.status !== "current") return;
    const originalTransactionId = requirePlotMaintenanceTransaction(
      outcome.value,
      "plot branch delete",
    );
    set({ branches: get().branches.filter((b) => b.id !== id) });
    let currentBranch = { ...removed };
    const undoRestoreRequests =
      createPendingCreateRequestRegistry<PlotRestoreSnapshotPayload>();
    recordPlotHistory(
      {
        label: i18next.t(
          "plotThread.history.deleteBranch",
          "分岐 / 合流を削除",
        ),
        entityId: id,
        undo: async () => {
          await replayPlotMutation(
            authority,
            () =>
              runRetainedPlotRestore(undoRestoreRequests, {
                projectId: currentBranch.projectId,
                origin: "undo",
                originalTransactionId,
                thread: null,
                links: [],
                branches: [currentBranch],
              }),
            (restored) => {
              const branch = restored.branches.find(
                (candidate) => candidate.id === currentBranch.id,
              );
              if (!branch) {
                throw new Error(
                  `plot restore did not return branch '${currentBranch.id}'`,
                );
              }
              currentBranch = branch;
              set({ branches: [...get().branches, branch] });
            },
          );
        },
        redo: async () => {
          currentBranch = requiredCurrentPlotRow(
            get().branches,
            id,
            "plot branch",
          );
          await replayPlotMutation(
            authority,
            () =>
              deletePlotThreadBranch(id, {
                projectId: authority.projectId,
                origin: "redo",
                originalTransactionId,
                baseVersion: requiredPlotVersion(currentBranch, "plot branch"),
              }),
            () =>
              set({
                branches: get().branches.filter((branch) => branch.id !== id),
              }),
          );
        },
      },
      history,
      authority,
    );
  },
}));

/** updateMarker の patch から、何を変えたか分かる履歴ラベルを選ぶ。 */
function markerPatchLabel(
  patch: Partial<
    Pick<PlotThreadLinkRow, "threadId" | "nodeId" | "phaseType" | "note">
  >,
): string {
  if ("phaseType" in patch) {
    return i18next.t("plotThread.history.phaseMarker", "段階変更");
  }
  if ("threadId" in patch || "nodeId" in patch) {
    return i18next.t("plotThread.history.moveMarker", "マーカー移動");
  }
  if ("note" in patch) {
    return i18next.t("plotThread.history.editNote", "メモ変更");
  }
  return i18next.t("plotThread.history.editMarker", "マーカー編集");
}
