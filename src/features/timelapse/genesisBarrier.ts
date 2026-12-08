import {
  getCurrentProjectId,
  getLoadedProjectId,
} from "@/application/project/currentProjectAuthority";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
  runAuthoritativeMutation,
  type MutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import {
  isAuthorityBlockingLifecycleIdle,
  waitForAuthorityBlockingLifecycleIdle,
  waitForQuiescenceMutationAdmission,
} from "@/application/lifecycle/quiescenceLease";
import { hasIpcErrorCode, isUnknownIpcOutcomeError } from "@/lib/ipcOutcome";
import type { WorkspaceIdentity } from "@/runtime/workspaceIdentity";

/**
 * Project-scoped activation barrier for the default-ON timelapse genesis pass.
 *
 * The UI may become interactive while genesis work continues in the background,
 * so body steps are still captured immediately. Their durable append and every
 * canonical body mutation wait here until Native has committed the matching
 * anchor=0 baselines. Only a repeated initialization failure for the current
 * authority can release the explicitly permitted operations without recording.
 */

export class TimelapseGenesisBarrierError extends Error {
  genesisGeneration?: number;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TimelapseGenesisBarrierError";
  }
}

type BarrierStatus = "pending" | "failed";

interface BarrierState {
  projectId: string;
  token: symbol;
  status: BarrierStatus;
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: TimelapseGenesisBarrierError) => void;
  error: TimelapseGenesisBarrierError | null;
  initializationFailure: boolean;
  authority: MutationAuthority;
}

export interface TimelapseGenesisBarrierLease {
  readonly projectId: string;
  readonly token: symbol;
  /** A failed activation is retried without flushing its captured step queue. */
  readonly preservesCapturedEvents: boolean;
  complete(): void;
  fail(error: unknown, generation?: number): void;
  abort(reason: string): void;
}

const barriers = new Map<string, BarrierState>();
let captureTargetProjectId: string | null = null;
type RetryGenesis = (
  projectId: string,
  expectedWorkspacePath?: string,
) => Promise<void>;
type LoadRecorder = () => Promise<{
  setRecorderEnabled: (enabled: boolean) => void;
}>;
let genesisRetry: { retry: RetryGenesis; loadRecorder: LoadRecorder } | null =
  null;
let activeRetry: { authority: MutationAuthority; task: Promise<void> } | null =
  null;
let degradation: {
  authority: MutationAuthority;
  error: TimelapseGenesisBarrierError;
  pendingWorkspace: WorkspaceIdentity | null;
  writeNotified: boolean;
} | null = null;
let onDegradedWrite: (() => void) | null = null;

export function getTimelapseGenesisDegradation(
  projectId = getCurrentProjectId(),
): TimelapseGenesisBarrierError | null {
  return degradation?.authority.projectId === projectId &&
    getLoadedProjectId() === projectId &&
    isCurrentMutationAuthority(degradation.authority)
    ? degradation.error
    : null;
}

export function publishTimelapseGenesisWorkspace(
  identity: WorkspaceIdentity,
): void {
  const pending = degradation?.pendingWorkspace;
  if (!degradation || !pending) return;
  if (
    pending.path !== identity.path ||
    pending.openRevision !== identity.openRevision ||
    degradation.authority.projectId !== getLoadedProjectId()
  ) {
    degradation = null;
    return;
  }
  degradation.authority = captureMutationAuthority(
    getCurrentProjectId(),
    getCurrentProjectId,
  );
  degradation.pendingWorkspace = null;
}

export function registerTimelapseDegradedWriteNotice(notify: () => void): void {
  onDegradedWrite = notify;
}

export function captureTimelapseDegradedWrite(
  projectId: string,
): (() => void) | undefined {
  const current = degradation;
  if (!current || !getTimelapseGenesisDegradation(projectId)) return;
  return () => {
    if (
      current !== degradation ||
      current.writeNotified ||
      !getTimelapseGenesisDegradation(projectId) ||
      !onDegradedWrite
    )
      return;
    current.writeNotified = true;
    onDegradedWrite();
  };
}

function retryAutosavesAfterDegradation(
  projectId: string,
  error: TimelapseGenesisBarrierError,
): void {
  // Let rejected saves unwind. A lifecycle can strict-flush its drafts before
  // reopening admission, so the shared genesis task must never await this.
  setTimeout(() => {
    void import("@/hooks/useAutoSave")
      .then(async ({ flushAllAutoSaves }) => {
        if (
          (await waitForQuiescenceMutationAdmission()) &&
          getTimelapseGenesisDegradation(projectId) === error
        ) {
          await flushAllAutoSaves();
        }
      })
      .catch(() => {});
  }, 0);
}

function barrierError(
  projectId: string,
  message: string,
  cause?: unknown,
): TimelapseGenesisBarrierError {
  return new TimelapseGenesisBarrierError(
    `Timelapse genesis barrier for Project ${projectId}: ${message}`,
    cause === undefined ? undefined : { cause },
  );
}

function failState(
  state: BarrierState,
  message: string,
  cause?: unknown,
): TimelapseGenesisBarrierError | undefined {
  if (state.status !== "pending") return;
  const error = barrierError(state.projectId, message, cause);
  state.status = "failed";
  state.error = error;
  state.reject(error);
  return error;
}

function isInitializationFailure(error: unknown): boolean {
  try {
    for (const code of [
      "WORKSPACE_SWITCHING",
      "WORKSPACE_QUARANTINED",
      "NO_WORKSPACE_OPEN",
      "IPC_READ_CANCELLED",
      "IPC_MUTATION_CANCELLED",
      "IPC_DERIVED_CANCELLED",
      "ABORT_ERR",
      "TIMELAPSE_APPEND_AUTHORITY_CHANGED",
    ]) {
      if (hasIpcErrorCode(error, code)) return false;
    }
    const seen = new Set<object>();
    while (error && typeof error === "object" && !seen.has(error)) {
      if (isUnknownIpcOutcomeError(error)) return false;
      if ("name" in error && error.name === "AbortError") return false;
      // These two Native authority checks still use the legacy IPC wire.
      const message = "message" in error ? error.message : undefined;
      if (
        typeof message === "string" &&
        /^(TIMELAPSE_GENESIS_(BASELINE_)?WORKSPACE_CHANGED|NEX_CHRONICLE_WORKSPACE_AUTHORITY_CHANGED):/.test(
          message,
        )
      ) {
        return false;
      }
      seen.add(error);
      error = "cause" in error ? error.cause : undefined;
    }
    return true;
  } catch {
    return false;
  }
}

export function beginTimelapseGenesisBarrier(
  projectId: string,
): TimelapseGenesisBarrierLease {
  degradation = null;
  for (const [otherProjectId, state] of barriers) {
    if (otherProjectId !== projectId && state.status === "pending") {
      failState(state, "superseded by another Project activation");
    }
  }
  const previous = barriers.get(projectId);
  const preservesCapturedEvents =
    captureTargetProjectId === projectId && previous?.status === "failed";
  if (previous?.status === "pending") {
    failState(previous, "superseded by a newer activation");
  }

  let resolve!: () => void;
  let reject!: (error: TimelapseGenesisBarrierError) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  // The barrier is commonly observed only by future writers. Terminate the
  // rejection here as well so an activation failure without a waiter cannot
  // become a global unhandled rejection.
  void promise.catch(() => {});

  const state: BarrierState = {
    projectId,
    token: Symbol(`timelapse-genesis:${projectId}`),
    status: "pending",
    promise,
    resolve,
    reject,
    error: null,
    initializationFailure: false,
    authority: captureMutationAuthority(projectId, getCurrentProjectId),
  };
  barriers.set(projectId, state);
  captureTargetProjectId = projectId;

  const isOwner = (): boolean => barriers.get(projectId)?.token === state.token;
  return {
    projectId,
    token: state.token,
    preservesCapturedEvents,
    complete() {
      if (!isOwner() || state.status !== "pending") return;
      barriers.delete(projectId);
      if (captureTargetProjectId === projectId) {
        captureTargetProjectId = null;
      }
      state.resolve();
    },
    fail(error, generation) {
      if (!isOwner()) return;
      const failure = failState(state, "initialization failed", error);
      if (!failure) return;
      failure.genesisGeneration = generation;
      state.initializationFailure = isInitializationFailure(error);
    },
    abort(reason) {
      if (!isOwner()) return;
      failState(state, reason);
      state.initializationFailure = false;
      if (captureTargetProjectId === projectId) {
        captureTargetProjectId = null;
      }
    },
  };
}

/**
 * Synchronous capture authority published at activation start. A failed
 * initialization deliberately retains it so the same Project can retry
 * without losing edits already represented by queued steps.
 */
export function getTimelapseGenesisCaptureTargetProjectId(): string | null {
  return captureTargetProjectId;
}

export function hasFailedTimelapseGenesisBarrier(projectId: string): boolean {
  return (
    captureTargetProjectId === projectId &&
    barriers.get(projectId)?.status === "failed"
  );
}

export type TimelapseGenesisBarrierAuthority = "mutation" | "capture";

/**
 * Project activation owns the retry implementation, while lifecycle callers
 * need a dependency-light way to settle it before closing Native read
 * admission. Registering the callback here avoids making the lifecycle layer
 * import the concrete Zustand Project store.
 */
export function registerTimelapseGenesisRetry(
  retry: RetryGenesis,
  loadRecorder: LoadRecorder,
): () => void {
  const previous = genesisRetry;
  const registration = { retry, loadRecorder };
  genesisRetry = registration;
  return () => {
    if (genesisRetry === registration) genesisRetry = previous;
  };
}

/**
 * Settle the current Project's genesis read before a quiescence lease closes
 * the global read lane. Join one retry even if the first pass was still
 * running when the caller arrived. Workspace hydration already owns the
 * exclusive target-read phase and must settle before publishing identity.
 */
export async function settleCurrentTimelapseGenesisBeforeQuiescence(
  options: {
    allowDegraded?: boolean;
    signal?: AbortSignal;
    expectedWorkspacePath?: string;
    expectedWorkspaceOpenRevision?: number;
  } = {},
): Promise<void> {
  const projectId = getLoadedProjectId();
  if (!projectId) return;
  const authority = captureMutationAuthority(projectId, getCurrentProjectId);
  const state = barriers.get(projectId);
  const retryInScope = () =>
    activeRetry && isCurrentMutationAuthority(activeRetry.authority)
      ? activeRetry.task
      : null;
  const canRetry = () =>
    !options.signal?.aborted && isCurrentMutationAuthority(authority);
  const finish = async () => {
    if (!canRetry()) {
      throw barrierError(
        projectId,
        "mutation authority changed while settling",
      );
    }
    await awaitTimelapseGenesisBarrier(projectId, options);
  };

  const running = retryInScope();
  if (running) {
    await running;
    return finish();
  }

  try {
    await awaitTimelapseGenesisBarrier(projectId, options);
  } catch (error) {
    const registration = genesisRetry;
    if (
      getTimelapseGenesisDegradation(projectId) ||
      !registration ||
      !state ||
      state.error !== error ||
      captureTargetProjectId !== projectId ||
      !canRetry() ||
      !isCurrentMutationAuthority(state.authority)
    )
      throw error;

    if (!options.expectedWorkspacePath) {
      while (!isAuthorityBlockingLifecycleIdle() && !options.signal?.aborted) {
        await waitForAuthorityBlockingLifecycleIdle(options.signal);
      }
    }
    if (!canRetry()) throw error;
    const running = retryInScope();
    if (running) {
      await running;
    } else if (
      barriers.get(projectId) === state &&
      captureTargetProjectId === projectId
    ) {
      const task = Promise.resolve()
        .then(async () => {
          if (
            !isCurrentMutationAuthority(authority) ||
            barriers.get(projectId) !== state ||
            captureTargetProjectId !== projectId
          )
            throw error;
          try {
            await registration.retry(projectId, options.expectedWorkspacePath);
          } catch (retryError) {
            const failedRetry = barriers.get(projectId);
            if (
              !isCurrentMutationAuthority(authority) ||
              !state.initializationFailure ||
              !failedRetry?.initializationFailure ||
              failedRetry === state ||
              !failedRetry.error ||
              failedRetry.error.cause !== retryError ||
              !isCurrentMutationAuthority(failedRetry.authority) ||
              captureTargetProjectId !== projectId
            )
              throw retryError;

            const { setRecorderEnabled } = await registration.loadRecorder();
            if (
              !isCurrentMutationAuthority(authority) ||
              barriers.get(projectId) !== failedRetry ||
              !failedRetry.initializationFailure
            )
              throw retryError;
            // Workspace hydration owns a provisional null identity until it publishes the target.
            degradation = {
              authority: failedRetry.authority,
              error: failedRetry.error,
              pendingWorkspace:
                failedRetry.authority.workspacePath === null &&
                options.expectedWorkspacePath &&
                options.expectedWorkspaceOpenRevision !== undefined
                  ? {
                      path: options.expectedWorkspacePath,
                      openRevision: options.expectedWorkspaceOpenRevision,
                    }
                  : null,
              writeNotified: false,
            };
            barriers.delete(projectId);
            captureTargetProjectId = null;
            setRecorderEnabled(false);
            retryAutosavesAfterDegradation(projectId, failedRetry.error);
          }
        })
        .finally(() => {
          if (activeRetry?.task === task) activeRetry = null;
        });
      activeRetry = { authority, task };
      await task;
    }
    return finish();
  }
  if (!isCurrentMutationAuthority(authority)) {
    throw barrierError(projectId, "mutation authority changed while settling");
  }
}

export async function awaitTimelapseGenesisBarrier(
  projectId: string,
  options: {
    /**
     * `mutation` (the default) requires the current UI workspace authority.
     * `capture` is reserved for the recorder's already-bound target queue:
     * activation can intentionally be ahead of the old UI projection.
     */
    authority?: TimelapseGenesisBarrierAuthority;
    allowDegraded?: boolean;
  } = {},
): Promise<void> {
  const authority =
    options.authority === "capture"
      ? null
      : captureMutationAuthority(projectId, getCurrentProjectId);
  if (authority && !isCurrentMutationAuthority(authority)) {
    throw barrierError(projectId, "mutation authority is not current");
  }
  if (
    options.authority === "capture" &&
    captureTargetProjectId !== null &&
    captureTargetProjectId !== projectId
  ) {
    throw barrierError(projectId, "capture authority is not current");
  }
  const state = barriers.get(projectId);
  const degraded = getTimelapseGenesisDegradation(projectId);
  if (degraded) {
    if (options.allowDegraded && authority) return;
    throw degraded;
  }
  if (!state) return;
  if (state.status === "failed") {
    throw state.error ?? barrierError(projectId, "initialization failed");
  }
  if (options.authority === "capture") {
    // The queue target is published synchronously by begin*. It is the
    // recorder's authority, not the UI's current Project/workspace snapshot.
    // Keep the target check strict so a queue for a superseded Project cannot
    // wait on an unrelated activation.
    await state.promise;
    return;
  }
  await state.promise;
  if (authority && !isCurrentMutationAuthority(authority)) {
    throw barrierError(projectId, "mutation authority changed while waiting");
  }
}

/**
 * Await activation for the recorder's target queue. This deliberately does
 * not grant mutation authority to a renderer writer; `runAfterTimelapseGenesis`
 * continues to use the strict mutation mode above.
 */
export async function awaitTimelapseGenesisCaptureBarrier(
  projectId: string,
): Promise<void> {
  await awaitTimelapseGenesisBarrier(projectId, { authority: "capture" });
}

/**
 * Own one complete writer interval from synchronous admission through genesis
 * settlement and the Native commit. This closes the resolved-Promise gap where
 * a same-id Workspace replacement could otherwise occur between `await` and
 * the caller's IPC creation.
 */
export async function runAfterTimelapseGenesis<T>(
  projectId: string,
  operation: () => Promise<T>,
  options?: { preexistingDraft?: boolean; allowDegraded?: boolean },
): Promise<T> {
  const authority = captureMutationAuthority(projectId, getCurrentProjectId);
  const outcome = await runAuthoritativeMutation(
    authority,
    async () => {
      await awaitTimelapseGenesisBarrier(projectId, options);
      if (!isCurrentMutationAuthority(authority)) {
        throw barrierError(
          projectId,
          "mutation authority changed before write",
        );
      }
      return operation();
    },
    options,
  );
  if (outcome.status === "stale") {
    throw barrierError(projectId, "mutation authority is not current");
  }
  return outcome.value;
}

export function abortTimelapseGenesisBarriers(reason: string): void {
  for (const state of barriers.values()) {
    failState(state, reason);
    state.initializationFailure = false;
  }
  captureTargetProjectId = null;
}

/** @internal */
export function _resetTimelapseGenesisBarriersForTests(): void {
  abortTimelapseGenesisBarriers("test reset");
  barriers.clear();
  activeRetry = null;
  degradation = null;
  captureTargetProjectId = null;
}
