import {
  applyAiPolicyChange,
  disablingPart,
  wantedPart,
  type AiPolicyChange,
  type AiPolicySeen,
} from "@/features/ai-policy/policyChange";
import { updateProject } from "@/features/project/api";
import {
  getCurrentProjectId,
  useProjectStore,
} from "@/features/project/projectStore";
import { isReachedByOwnWrites } from "@/features/project/projectVersion";
import { reloadProjectListEventually } from "@/features/project/reloadProjectList";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
  type MutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import {
  createQuiescenceProviderId,
  registerQuiescenceProvider,
} from "@/lib/quiescenceProviders";
import { canScheduleQuiescenceMutation } from "@/application/lifecycle/quiescenceLease";
import { rootCause } from "@/lib/debugLog";

export type ProjectMetadataField =
  | "title"
  | "genre"
  | "pov"
  | "tense"
  | "language"
  | "styleGuide"
  | "aiInstructions"
  | "outline"
  | "targetReaders"
  | "phaseResolutionMode";

/** AI 使用方針は丸ごとの値では受けない（`scheduleAiPolicyChange`）。 */
type QueueField = ProjectMetadataField | "aiPolicy";

// Keep the patch shape coupled to the Native project writer's accepted
// fields. In particular, `title` is non-null at that boundary even though
// the generic settings control accepts nullable values for other fields.
type ProjectMetadataPatch = Omit<
  Parameters<typeof updateProject>[1],
  "aiPolicy"
> & { aiPolicy?: AiPolicyChange };
type PersistCallbacks = Partial<Record<QueueField, () => void>>;
type FailureCallbacks = Partial<Record<QueueField, (error: unknown) => void>>;
type GenerationByField = Partial<Record<QueueField, number>>;

const AI_POLICY_WRITE_ATTEMPTS = 3;
const AI_POLICY_OFF_RETRIES = 3;
const AI_POLICY_OFF_RETRY_MS = 1000;

interface PendingProjectMetadataWrite {
  authority: MutationAuthority;
  projectId: string;
  patch: ProjectMetadataPatch;
  policySeen?: AiPolicySeen;
  generationByField: GenerationByField;
  onPersistByField: PersistCallbacks;
  onFailureByField: FailureCallbacks;
}

interface ProjectMetadataWriteLane {
  key: string;
  projectId: string;
  pending: PendingProjectMetadataWrite | null;
  failed: PendingProjectMetadataWrite | null;
  latestGenerationByField: Map<QueueField, number>;
  failure: unknown;
  /** 残ったオフを、操作を待たずに書き直せる残りの回数。 */
  offRetriesLeft: number;
  timer: ReturnType<typeof setTimeout> | null;
  running: Promise<void> | null;
}

const lanesByKey = new Map<string, ProjectMetadataWriteLane>();
/** 再試行に残さなかった失敗。実行中の flush に 1 回だけ伝える。 */
let unretriedFailures: unknown[] = [];
let draftGeneration = 0;
function patchFields(patch: ProjectMetadataPatch): QueueField[] {
  return Object.keys(patch) as QueueField[];
}

function hasPatch(patch: ProjectMetadataPatch): boolean {
  return patchFields(patch).length > 0;
}

function getLane(key: string, projectId: string): ProjectMetadataWriteLane {
  let lane = lanesByKey.get(key);
  if (!lane) {
    lane = {
      key,
      projectId,
      pending: null,
      failed: null,
      latestGenerationByField: new Map(),
      failure: undefined,
      offRetriesLeft: AI_POLICY_OFF_RETRIES,
      timer: null,
      running: null,
    };
    lanesByKey.set(key, lane);
  }
  return lane;
}

function mergeWrites(
  base: PendingProjectMetadataWrite | null,
  overlay: PendingProjectMetadataWrite,
): PendingProjectMetadataWrite {
  return {
    authority: overlay.authority,
    projectId: overlay.projectId,
    patch: {
      ...(base?.patch ?? {}),
      ...overlay.patch,
      ...(base?.patch.aiPolicy && overlay.patch.aiPolicy
        ? {
            aiPolicy: { ...base.patch.aiPolicy, ...overlay.patch.aiPolicy },
          }
        : {}),
    },
    policySeen: { ...base?.policySeen, ...overlay.policySeen },
    generationByField: {
      ...(base?.generationByField ?? {}),
      ...overlay.generationByField,
    },
    onPersistByField: {
      ...(base?.onPersistByField ?? {}),
      ...overlay.onPersistByField,
    },
    onFailureByField: {
      ...(base?.onFailureByField ?? {}),
      ...overlay.onFailureByField,
    },
  };
}

function withoutField(
  write: PendingProjectMetadataWrite,
  field: QueueField,
): PendingProjectMetadataWrite | null {
  const patch = { ...write.patch };
  delete patch[field];
  const generationByField = { ...write.generationByField };
  delete generationByField[field];
  const onPersistByField = { ...write.onPersistByField };
  delete onPersistByField[field];
  const onFailureByField = { ...write.onFailureByField };
  delete onFailureByField[field];
  if (!hasPatch(patch)) return null;
  return {
    ...write,
    patch,
    generationByField,
    onPersistByField,
    onFailureByField,
  };
}

function retainLatestGenerations(
  lane: ProjectMetadataWriteLane,
  write: PendingProjectMetadataWrite,
): PendingProjectMetadataWrite | null {
  let retained: PendingProjectMetadataWrite | null = write;
  for (const field of patchFields(write.patch)) {
    const generation = write.generationByField[field];
    if (
      generation === undefined ||
      lane.latestGenerationByField.get(field) !== generation
    ) {
      retained = retained ? withoutField(retained, field) : null;
    }
  }
  return retained;
}

function clearSuccessfulFieldsFromFailure(
  lane: ProjectMetadataWriteLane,
  write: PendingProjectMetadataWrite,
): void {
  for (const field of patchFields(write.patch)) {
    const failedGeneration = lane.failed?.generationByField[field];
    const successfulGeneration = write.generationByField[field];
    if (
      lane.failed &&
      failedGeneration !== undefined &&
      successfulGeneration !== undefined &&
      successfulGeneration >= failedGeneration
    ) {
      lane.failed = withoutField(lane.failed, field);
    }
  }
  if (!lane.failed) lane.failure = undefined;
}

function cleanupLaneIfIdle(lane: ProjectMetadataWriteLane): void {
  if (lane.pending || lane.failed || lane.timer || lane.running) return;
  if (lanesByKey.get(lane.key) === lane) lanesByKey.delete(lane.key);
}

async function executeProjectMetadataWrite(
  lane: ProjectMetadataWriteLane,
  write: PendingProjectMetadataWrite,
): Promise<void> {
  if (!isCurrentMutationAuthority(write.authority)) {
    throw new Error("Project metadata write authority changed");
  }
  const updated = await writePatch(lane, write);
  if (!updated) {
    throw new Error("Project metadata write target not found");
  }
  if (!isCurrentMutationAuthority(write.authority)) {
    throw new Error("Project metadata write authority changed");
  }
  if (write.patch.aiPolicy) {
    // AI を止める判定は一覧の控えを読むので、読めるまで続ける。
    await reloadProjectListEventually(() =>
      isCurrentMutationAuthority(write.authority),
    );
  } else {
    await useProjectStore.getState().refreshProjects();
  }
  if (!isCurrentMutationAuthority(write.authority)) {
    throw new Error("Project metadata write authority changed");
  }
  for (const callback of Object.values(write.onPersistByField)) {
    callback?.();
  }
}

async function writePatch(
  lane: ProjectMetadataWriteLane,
  write: PendingProjectMetadataWrite,
) {
  const { aiPolicy: change, ...fields } = write.patch;
  if (!change) return updateProject(write.projectId, fields);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await updateProject(write.projectId, fields, {
        rebaseAiPolicy: (stored, version) => {
          const wanted = wantedPart(change, (toggle) => {
            const seen = write.policySeen?.[toggle];
            return (
              // 同じ窓の後のオフが待つ間は、古いオンを書かない。
              lane.pending?.patch.aiPolicy?.[toggle] !== false &&
              seen !== undefined &&
              // 押した後にほかの窓が保存していたら、オンは書かない。
              isReachedByOwnWrites(write.projectId, seen, version)
            );
          });
          return stored !== null && Object.keys(wanted).length === 0
            ? stored
            : applyAiPolicyChange(stored, wanted);
        },
      });
    } catch (error) {
      // ほかの保存が先に入った時は、読み直して重ね直す。
      if (
        attempt >= AI_POLICY_WRITE_ATTEMPTS ||
        !rootCause(error).includes("PROJECT_VERSION_MISMATCH")
      ) {
        throw error;
      }
    }
  }
}

/**
 * 後で操作なしに書き直す分。AI 使用方針は、オフにする側だけを残す。
 */
function retainedForRetry(
  write: PendingProjectMetadataWrite,
): PendingProjectMetadataWrite | null {
  const change = write.patch.aiPolicy;
  if (!change) return write;
  const off = disablingPart(change);
  return off
    ? { ...write, patch: { ...write.patch, aiPolicy: off } }
    : withoutField(write, "aiPolicy");
}

/** 後の変更が待っている時も、失敗したオフの操作は一緒に書く。 */
function carryDisablingForward(
  lane: ProjectMetadataWriteLane,
  failed: PendingProjectMetadataWrite,
): void {
  const change = failed.patch.aiPolicy;
  const waiting = lane.pending?.patch.aiPolicy;
  if (!change || !lane.pending || !waiting) return;
  lane.pending = {
    ...lane.pending,
    patch: {
      ...lane.pending.patch,
      aiPolicy: { ...disablingPart(change), ...waiting },
    },
  };
}

/**
 * 残ったオフは、次の操作や切替を待たずに書き直す。切替や終了の前の保存は、
 * 読み取りが閉じている間は通らない。
 */
function retryDisabling(lane: ProjectMetadataWriteLane): void {
  if (lane.timer || lane.pending || !lane.failed?.patch.aiPolicy) return;
  if (lane.offRetriesLeft <= 0) return;
  lane.timer = setTimeout(() => {
    lane.timer = null;
    const failed = lane.failed;
    if (!failed?.patch.aiPolicy) return;
    if (!canScheduleQuiescenceMutation()) return retryDisabling(lane);
    lane.offRetriesLeft -= 1;
    let policyOnly: PendingProjectMetadataWrite | null = failed;
    for (const field of patchFields(failed.patch)) {
      if (field !== "aiPolicy" && policyOnly) {
        policyOnly = withoutField(policyOnly, field);
      }
    }
    lane.failed = withoutField(failed, "aiPolicy");
    if (!lane.failed) lane.failure = undefined;
    lane.pending = policyOnly;
    void startLane(lane).catch(() => {});
  }, AI_POLICY_OFF_RETRY_MS);
}

function notifyWriteFailure(
  write: PendingProjectMetadataWrite,
  error: unknown,
): void {
  for (const callback of Object.values(write.onFailureByField)) {
    try {
      callback?.(error);
    } catch {
      // A rollback observer must not hide the persistence failure or prevent
      // the lifecycle recovery provider from retaining the failed patch.
    }
  }
}

function startLane(lane: ProjectMetadataWriteLane): Promise<void> {
  if (lane.running) return lane.running;
  const write = lane.pending;
  if (!write) return Promise.resolve();

  lane.pending = null;
  if (lane.timer) {
    clearTimeout(lane.timer);
    lane.timer = null;
  }

  const execution = executeProjectMetadataWrite(lane, write);
  const tracked = execution
    .then(() => {
      // A successful newer generation makes any same-field failed generation
      // obsolete. Keep unrelated failed fields recoverable.
      clearSuccessfulFieldsFromFailure(lane, write);
    })
    .catch((error: unknown): never => {
      // An in-flight write may have become stale while Native OCC was
      // running. Only fields whose generation is still current belong in
      // lifecycle recovery; otherwise a later successful value could be
      // overwritten by this old failure on the next flush.
      const recoverable = retainLatestGenerations(lane, write);
      carryDisablingForward(lane, write);
      const retained = recoverable ? retainedForRetry(recoverable) : null;
      if (retained) {
        lane.failed = mergeWrites(lane.failed, retained);
        lane.failure = error;
      } else if (!lane.failed) {
        lane.failure = undefined;
      }
      if (recoverable) {
        if (retained !== recoverable) unretriedFailures.push(error);
        notifyWriteFailure(recoverable, error);
      }
      throw error;
    })
    .finally(() => {
      if (lane.running === tracked) lane.running = null;
      // A newer value may have reached its debounce deadline while this write
      // was running. It has already waited long enough, so drain it now.
      if (lane.pending && lane.timer === null) {
        void startLane(lane).catch(() => {});
      } else {
        // 別の項目の保存は書き直しの予定を消すので、終わるたびに立て直す。
        retryDisabling(lane);
        cleanupLaneIfIdle(lane);
      }
    });
  lane.running = tracked;
  return tracked;
}

interface ScheduleCallbacks {
  onPersist?: () => void;
  onFailure?: (error: unknown) => void;
}

export function scheduleProjectMetadataWrite(
  options: {
    projectId: string;
    field: ProjectMetadataField;
    value: string | null;
  } & ScheduleCallbacks,
): void {
  schedule(options, options.field, options.value);
}

export function scheduleAiPolicyChange(
  options: {
    projectId: string;
    change: AiPolicyChange;
    /** 押した時に画面が見ていた作品の版。 */
    seen: string;
  } & ScheduleCallbacks,
): void {
  schedule(
    options,
    "aiPolicy",
    options.change,
    Object.fromEntries(
      Object.keys(options.change).map((toggle) => [toggle, options.seen]),
    ),
  );
}

function schedule(
  options: { projectId: string } & ScheduleCallbacks,
  field: QueueField,
  value: string | null | AiPolicyChange,
  policySeen?: AiPolicySeen,
): void {
  if (!canScheduleQuiescenceMutation()) return;
  const authority = captureMutationAuthority(
    options.projectId,
    getCurrentProjectId,
  );
  const key = [
    authority.workspacePath ?? "",
    authority.workspaceOpenRevision ?? "",
    options.projectId,
  ].join("\u0000");
  const lane = getLane(key, options.projectId);
  lane.offRetriesLeft = AI_POLICY_OFF_RETRIES;
  draftGeneration++;
  const generation = (lane.latestGenerationByField.get(field) ?? 0) + 1;
  lane.latestGenerationByField.set(field, generation);
  // 失敗して残っているオフの操作は、別のトグルの変更で捨てない。
  const carried =
    field === "aiPolicy" ? lane.failed?.patch.aiPolicy : undefined;

  // A newer value for the same field supersedes a failed value, but a failed
  // value for another field remains recoverable and will be retried with the
  // next Project-level patch.
  if (lane.failed) {
    lane.failed = withoutField(lane.failed, field);
    if (!lane.failed) lane.failure = undefined;
  }

  if (lane.timer) clearTimeout(lane.timer);
  const next: PendingProjectMetadataWrite = {
    authority,
    projectId: options.projectId,
    patch: {
      [field]: carried ? { ...carried, ...(value as AiPolicyChange) } : value,
    } as ProjectMetadataPatch,
    policySeen,
    generationByField: { [field]: generation },
    onPersistByField: { [field]: options.onPersist },
    onFailureByField: { [field]: options.onFailure },
  };
  lane.pending = mergeWrites(lane.pending, next);
  lane.timer = setTimeout(() => {
    lane.timer = null;
    void startLane(lane).catch(() => {});
  }, 300);
}

export async function flushProjectMetadataWrites(): Promise<void> {
  unretriedFailures = [];
  while (true) {
    const lanes = [...lanesByKey.values()];
    for (const lane of lanes) {
      const recoverable = lane.failed
        ? retainLatestGenerations(lane, lane.failed)
        : null;
      lane.failed = recoverable;
      if (recoverable) {
        // A lifecycle retry is a real persistence retry, not just a replay of
        // the previously reported error. Merge it with pending fields so one
        // Project transaction carries the newest values for every field.
        lane.pending = lane.pending
          ? mergeWrites(recoverable, lane.pending)
          : recoverable;
        lane.failed = null;
        lane.failure = undefined;
      }
      if (lane.timer) {
        clearTimeout(lane.timer);
        lane.timer = null;
      }
    }

    const running = lanes
      .map(startLane)
      .filter((run, index, all) => all.indexOf(run) === index);
    await Promise.allSettled(running);

    const currentLanes = [...lanesByKey.values()];
    if (
      currentLanes.every(
        (lane) => lane.pending === null && lane.running === null,
      )
    ) {
      const failures = [
        ...new Set([
          ...currentLanes.flatMap((lane) =>
            lane.failed && lane.failure !== undefined ? [lane.failure] : [],
          ),
          ...unretriedFailures,
        ]),
      ];
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          failures.length === 1 && failures[0] instanceof Error
            ? failures[0].message
            : "One or more Project metadata writes failed",
        );
      }
      return;
    }
  }
}

function discardProjectMetadataWrites(): void {
  if (lanesByKey.size) draftGeneration++;
  for (const lane of lanesByKey.values()) {
    if (lane.timer) clearTimeout(lane.timer);
  }
  lanesByKey.clear();
  unretriedFailures = [];
}

registerQuiescenceProvider({
  id: createQuiescenceProviderId("project-metadata-writes"),
  stage: "scoped-mutations",
  flush: flushProjectMetadataWrites,
  discard: discardProjectMetadataWrites,
  generation: () => draftGeneration,
  recovery: () =>
    [...lanesByKey.values()].flatMap((lane) => {
      const failed = lane.failed
        ? retainLatestGenerations(lane, lane.failed)
        : null;
      const write = failed
        ? lane.pending
          ? mergeWrites(failed, lane.pending)
          : failed
        : lane.pending;
      if (!write) return [];
      return patchFields(write.patch).map((field) => ({
        kind: "project-metadata",
        projectId: write.projectId,
        field,
        value: write.patch[field] ?? null,
      }));
    }),
});

export function _resetProjectMetadataWritesForTests(): void {
  discardProjectMetadataWrites();
}
