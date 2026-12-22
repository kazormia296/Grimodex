import { version as packageVersion } from "../../../package.json";
import {
  canScheduleQuiescenceMutation,
  isQuiescenceLeaseActive,
} from "@/application/lifecycle/quiescenceLease";
import { useWorkspaceStore } from "@/features/workspace/store";
import { invoke } from "@/lib/tauri";
import {
  abandonPendingAiAuditExecution,
  completePendingAiAuditExecution,
  failPendingAiAuditPersistence,
  isPendingAiAuditExecution,
  markAiAuditTerminalAppendStarted,
  reservePendingAiAuditExecution,
} from "./executionRegistry";
import {
  buildAiAuditBeginEvents,
  buildAiAuditCancelledEvents,
  buildAiAuditCompletedEvents,
  buildAiAuditDispatchedEvent,
  buildAiAuditFailedEvents,
  createAiAuditEvent,
  sanitizeAiAuditDiagnostic,
  sanitizedErrorSnapshot,
  TERMINAL_AI_AUDIT_EVENT_TYPES,
  withOptionalMetadata,
} from "@/../electron/shared/aiAuditEvents";
import type {
  AiAuditAppendResult,
  AiAuditCaptureState,
  AiAuditEventInput,
  AiAuditExecutionHandle,
  AiAuditJsonObject,
  AiAuditJsonValue,
  AiAuditRequestSnapshot,
  AiAuditRedactionRecord,
  AiAuditSnapshot,
  AiAuditVerifyResult,
  BeginAiAuditExecutionInput,
} from "./types";

export function snapshotAiAuditWorkspacePath(): string {
  const state = useWorkspaceStore.getState();
  if (!state.activeWorkspacePath || state.workspaceSwitchInProgress) {
    throw new Error(
      "AI audit requires a stable active workspace before AI dispatch",
    );
  }
  return state.activeWorkspacePath;
}

export function assertAiAuditWorkspacePath(
  expectedWorkspacePath: string,
): void {
  const activeWorkspacePath = snapshotAiAuditWorkspacePath();
  if (activeWorkspacePath !== expectedWorkspacePath) {
    throw new Error(
      `AI_AUDIT_WORKSPACE_CHANGED: expected ${expectedWorkspacePath}, active ${activeWorkspacePath}`,
    );
  }
}

function eventContext(handle: AiAuditExecutionHandle) {
  return {
    executionId: handle.executionId,
    operationId: handle.operationId,
    parentExecutionId: handle.parentExecutionId,
    pathId: handle.pathId,
    appVersion: packageVersion,
  };
}

function event(
  handle: AiAuditExecutionHandle,
  eventType: AiAuditEventInput["eventType"],
  payload: AiAuditEventInput["payload"],
  timestamp = Date.now(),
): AiAuditEventInput {
  return createAiAuditEvent(
    eventContext(handle),
    eventType,
    payload,
    timestamp,
  );
}

// Re-exported for the callers of the renderer's audit API; the implementation
// is shared with Electron main's agent audit sink.
export { sanitizeAiAuditDiagnostic };

async function append(
  handle: AiAuditExecutionHandle,
  events: readonly AiAuditEventInput[],
  options: {
    readonly failureDisposition?: "signal" | "caller-will-abandon";
  } = {},
): Promise<AiAuditAppendResult> {
  const includesTerminal = events.some((item) =>
    TERMINAL_AI_AUDIT_EVENT_TYPES.has(item.eventType),
  );
  if (includesTerminal) {
    markAiAuditTerminalAppendStarted(handle.executionId);
  }
  const args = {
    projectId: handle.projectId,
    expectedWorkspacePath: handle.expectedWorkspacePath,
    events,
  };
  try {
    let result: AiAuditAppendResult;
    try {
      result = await invoke<AiAuditAppendResult>("ai_audit_append_batch", args);
    } catch {
      // The first call may have committed durably and only lost its reply.
      // Reuse the exact eventIds so the native idempotency key makes this
      // retry safe.
      result = await invoke<AiAuditAppendResult>("ai_audit_append_batch", args);
    }
    if (includesTerminal) {
      completePendingAiAuditExecution(handle.executionId);
    }
    return result;
  } catch (error) {
    if (options.failureDisposition !== "caller-will-abandon") {
      failPendingAiAuditPersistence(handle.executionId, error);
    }
    throw error;
  }
}

function reserveAiAuditHandle(
  input: BeginAiAuditExecutionInput,
  expectedWorkspacePath: string,
  preexistingParentExecutionId?: string,
): AiAuditExecutionHandle {
  const continuesPreexistingAttempt =
    preexistingParentExecutionId !== undefined &&
    input.parentExecutionId === preexistingParentExecutionId &&
    isQuiescenceLeaseActive("audit-export") &&
    isPendingAiAuditExecution(preexistingParentExecutionId);
  if (!canScheduleQuiescenceMutation() && !continuesPreexistingAttempt) {
    throw new Error(
      "AI_AUDIT_ADMISSION_BLOCKED: document lifecycle is quiescing",
    );
  }
  const startedAt = input.timestamp ?? Date.now();
  const handle: AiAuditExecutionHandle = {
    projectId: input.projectId,
    expectedWorkspacePath,
    operationId: input.operationId ?? crypto.randomUUID(),
    executionId: input.executionId ?? crypto.randomUUID(),
    parentExecutionId: input.parentExecutionId ?? null,
    pathId: input.pathId,
    startedAt,
  };
  reservePendingAiAuditExecution(handle.executionId);
  return handle;
}

async function appendAiAuditBegin(
  handle: AiAuditExecutionHandle,
  input: BeginAiAuditExecutionInput,
): Promise<void> {
  await append(
    handle,
    buildAiAuditBeginEvents(
      eventContext(handle),
      {
        captureState: input.captureState,
        limitations: input.limitations,
        metadata: input.metadata,
        request: input.request as unknown as AiAuditJsonObject,
      },
      handle.startedAt,
    ),
    { failureDisposition: "caller-will-abandon" },
  );
}

async function prepareAiAuditTerminal<T>(
  handle: AiAuditExecutionHandle,
  prepare: () => Promise<T>,
): Promise<T> {
  try {
    return await prepare();
  } catch (error) {
    failPendingAiAuditPersistence(handle.executionId, error);
    throw error;
  }
}

async function beginInWorkspace(
  input: BeginAiAuditExecutionInput,
  expectedWorkspacePath: string,
): Promise<AiAuditExecutionHandle> {
  const handle = reserveAiAuditHandle(input, expectedWorkspacePath);
  try {
    await appendAiAuditBegin(handle, input);
    return handle;
  } catch (error) {
    abandonPendingAiAuditExecution(handle.executionId);
    throw error;
  }
}

/** Resolve after durable commit; native audit omits OpenAI reasoning ciphertext. */
export async function beginAiAuditExecution(
  input: BeginAiAuditExecutionInput,
): Promise<AiAuditExecutionHandle> {
  if (input.expectedWorkspacePath !== undefined) {
    return beginAiAuditExecutionInWorkspace(input, input.expectedWorkspacePath);
  }
  return beginInWorkspace(input, snapshotAiAuditWorkspacePath());
}

/**
 * Begin under a caller-owned immutable workspace authority. Both this
 * renderer check and the native append compare the same path, so an in-flight
 * workspace switch cannot redirect the audit record to the newly active DB.
 */
export async function beginAiAuditExecutionInWorkspace(
  input: BeginAiAuditExecutionInput,
  expectedWorkspacePath: string,
): Promise<AiAuditExecutionHandle> {
  if (!expectedWorkspacePath.trim()) {
    throw new Error("AI audit requires a non-empty expected workspace path");
  }
  assertAiAuditWorkspacePath(expectedWorkspacePath);
  return beginInWorkspace(input, expectedWorkspacePath);
}

export async function markAiAuditDispatched(
  handle: AiAuditExecutionHandle,
  details: AiAuditJsonObject = {},
): Promise<void> {
  await append(handle, [
    buildAiAuditDispatchedEvent(eventContext(handle), details, Date.now()),
  ]);
}

export const AI_AUDIT_PARTIAL_BATCH_MAX_ITEMS = 64;

export interface AiAuditPartialInput {
  readonly response: AiAuditJsonValue;
  /** Timestamp captured when the application received this exact fragment. */
  readonly receivedAt: number;
  /** Completeness of this observed fragment, not of the eventual response. */
  readonly captureState?: AiAuditCaptureState;
  /** Diagnostic-only redaction evidence belongs at the event payload level. */
  readonly redactions?: readonly AiAuditRedactionRecord[];
}

export type AiAuditOrderedObservationInput =
  | ({
      readonly kind: "response.partial";
    } & AiAuditPartialInput)
  | {
      readonly kind: "request.effective";
      readonly request: AiAuditRequestSnapshot;
      readonly receivedAt: number;
      readonly captureState: AiAuditCaptureState;
      readonly limitations?: readonly string[];
      readonly metadata?: AiAuditJsonObject;
    };

/**
 * Append heterogeneous observations in one ordered native batch. This is used
 * when an external runtime confirms its effective model-visible request on
 * the same event stream as response fragments.
 */
export async function recordAiAuditOrderedObservations(
  handle: AiAuditExecutionHandle,
  observations: readonly AiAuditOrderedObservationInput[],
): Promise<void> {
  if (observations.length === 0) return;
  if (observations.length > AI_AUDIT_PARTIAL_BATCH_MAX_ITEMS) {
    throw new RangeError(
      `AI audit observation batches are limited to ${AI_AUDIT_PARTIAL_BATCH_MAX_ITEMS} events`,
    );
  }
  await append(
    handle,
    observations.map((observation) => {
      if (observation.kind === "request.effective") {
        return event(
          handle,
          "request.prepared",
          withOptionalMetadata(
            {
              captureState: observation.captureState,
              credentialsExcluded: true,
              effectiveRequestReceipt: true,
              request: observation.request as unknown as AiAuditJsonObject,
              ...(observation.limitations === undefined
                ? {}
                : { limitations: observation.limitations }),
            },
            observation.metadata,
          ) as AiAuditEventInput["payload"],
          observation.receivedAt,
        );
      }
      return event(
        handle,
        "response.partial",
        {
          captureState: observation.captureState ?? "complete",
          response: observation.response,
          ...(observation.redactions === undefined ||
          observation.redactions.length === 0
            ? {}
            : { redactions: observation.redactions }),
        },
        observation.receivedAt,
      );
    }),
  );
}

/**
 * Persist several independently timestamped partial rows with one native IPC.
 * Each input remains its own response.partial event; only the transport append
 * is batched. The cap matches the ordered stream microbatch queue.
 */
export async function recordAiAuditPartials(
  handle: AiAuditExecutionHandle,
  partials: readonly AiAuditPartialInput[],
): Promise<void> {
  await recordAiAuditOrderedObservations(
    handle,
    partials.map((partial) => ({
      kind: "response.partial" as const,
      ...partial,
    })),
  );
}

/**
 * Queue persistence can fail after execution.started/request.prepared already
 * committed. Try one direct terminal append on the same execution, bypassing
 * the failed queue. A storage outage can still make this impossible; callers
 * deliberately swallow that second failure after emitting a local diagnostic
 * so this recovery path cannot recurse forever.
 */
export async function attemptAiAuditPersistenceFailureTerminal(
  handle: AiAuditExecutionHandle,
  input: {
    readonly persistenceError: unknown;
    readonly partialResponse?: AiAuditJsonValue;
    readonly metadata?: AiAuditJsonObject;
  },
): Promise<boolean> {
  try {
    await failAiAuditExecution(handle, {
      error: input.persistenceError,
      partialResponse: input.partialResponse,
      metadata: {
        auditQueuePersistenceFailed: true,
        directTerminalRecoveryAttempted: true,
        auditStorageFailureMayPreventTerminal: true,
        ...input.metadata,
      },
    });
    return true;
  } catch (terminalError) {
    console.error(
      "AI audit direct failure terminal could not be persisted",
      terminalError,
    );
    return false;
  }
}

export async function recordAiAuditPartial(
  handle: AiAuditExecutionHandle,
  response: AiAuditJsonValue,
  options: {
    /** Completeness of this observed fragment, not of the eventual response. */
    readonly captureState?: AiAuditCaptureState;
    /** Diagnostic-only redaction evidence belongs at the event payload level. */
    readonly redactions?: readonly AiAuditRedactionRecord[];
    /** Optional receive timestamp for compatibility callers that already have it. */
    readonly receivedAt?: number;
  } = {},
): Promise<void> {
  await recordAiAuditPartials(handle, [
    {
      response,
      receivedAt: options.receivedAt ?? Date.now(),
      captureState: options.captureState,
      redactions: options.redactions,
    },
  ]);
}

export async function completeAiAuditExecution(
  handle: AiAuditExecutionHandle,
  input: {
    readonly response: AiAuditJsonValue;
    readonly usage?: AiAuditJsonObject;
    readonly metadata?: AiAuditJsonObject;
  },
): Promise<void> {
  const completedAt = Date.now();
  await append(
    handle,
    buildAiAuditCompletedEvents(eventContext(handle), input, completedAt),
  );
}

export async function cacheHitAiAuditExecution(
  handle: AiAuditExecutionHandle,
  input: {
    readonly response?: AiAuditJsonValue;
    readonly metadata?: AiAuditJsonObject;
  } = {},
): Promise<void> {
  const completedAt = Date.now();
  await append(handle, [
    event(
      handle,
      "execution.cache_hit",
      withOptionalMetadata(
        {
          captureState: "complete",
          modelDispatched: false,
          ...(input.response === undefined ? {} : { response: input.response }),
        },
        input.metadata,
      ) as AiAuditEventInput["payload"],
      completedAt,
    ),
  ]);
}

export async function skipAiAuditExecution(
  handle: AiAuditExecutionHandle,
  input: {
    readonly reason: string;
    readonly metadata?: AiAuditJsonObject;
  },
): Promise<void> {
  const skippedAt = Date.now();
  const sanitizedReason = await prepareAiAuditTerminal(handle, () =>
    sanitizeAiAuditDiagnostic(input.reason, "reason"),
  );
  await append(handle, [
    event(
      handle,
      "execution.skipped",
      withOptionalMetadata(
        {
          captureState:
            sanitizedReason.redactions.length === 0 ? "complete" : "redacted",
          modelDispatched: false,
          reason: sanitizedReason.value,
          ...(sanitizedReason.redactions.length === 0
            ? {}
            : { redactions: sanitizedReason.redactions }),
        },
        input.metadata,
      ) as AiAuditEventInput["payload"],
      skippedAt,
    ),
  ]);
}

export async function failAiAuditExecution(
  handle: AiAuditExecutionHandle,
  input: {
    readonly error: unknown;
    readonly partialResponse?: AiAuditJsonValue;
    readonly metadata?: AiAuditJsonObject;
  },
): Promise<void> {
  const failedAt = Date.now();
  const sanitized = await prepareAiAuditTerminal(handle, () =>
    sanitizedErrorSnapshot(input.error),
  );
  await append(
    handle,
    buildAiAuditFailedEvents(eventContext(handle), sanitized, input, failedAt),
  );
}

export async function cancelAiAuditExecution(
  handle: AiAuditExecutionHandle,
  input: {
    readonly reason: string;
    readonly partialResponse?: AiAuditJsonValue;
    readonly metadata?: AiAuditJsonObject;
  },
): Promise<void> {
  const cancelledAt = Date.now();
  const sanitizedReason = await prepareAiAuditTerminal(handle, () =>
    sanitizeAiAuditDiagnostic(input.reason, "reason"),
  );
  await append(
    handle,
    buildAiAuditCancelledEvents(
      eventContext(handle),
      sanitizedReason,
      input,
      cancelledAt,
    ),
  );
}

export interface NextAttemptInput {
  readonly request: AiAuditRequestSnapshot;
  readonly reason: string;
  readonly executionId?: string;
  readonly pathId?: string;
  readonly metadata?: AiAuditJsonObject;
  readonly captureState?: BeginAiAuditExecutionInput["captureState"];
  readonly limitations?: BeginAiAuditExecutionInput["limitations"];
}

async function nextAttempt(
  handle: AiAuditExecutionHandle,
  input: NextAttemptInput,
  relationType: "execution.retrying" | "execution.fallback",
): Promise<AiAuditExecutionHandle> {
  const timestamp = Date.now();
  const nextInput: BeginAiAuditExecutionInput = {
    projectId: handle.projectId,
    pathId: input.pathId ?? handle.pathId,
    operationId: handle.operationId,
    executionId: input.executionId,
    parentExecutionId: handle.executionId,
    request: input.request,
    metadata: input.metadata,
    captureState: input.captureState,
    limitations: input.limitations,
    timestamp,
  };
  // Reserve the child before sanitization's first await. An audit-export click
  // that follows this synchronous admission must wait through the full retry;
  // a click that wins first rejects the new provider attempt fail-closed.
  let nextHandle: AiAuditExecutionHandle | null = null;
  try {
    nextHandle = reserveAiAuditHandle(
      nextInput,
      handle.expectedWorkspacePath,
      handle.executionId,
    );
    const sanitizedReason = await sanitizeAiAuditDiagnostic(
      input.reason,
      "reason",
    );
    const relationPayload = {
      captureState:
        sanitizedReason.redactions.length === 0 ? "complete" : "redacted",
      reason: sanitizedReason.value,
      ...(sanitizedReason.redactions.length === 0
        ? {}
        : { redactions: sanitizedReason.redactions }),
    } as AiAuditEventInput["payload"];
    await append(handle, [
      event(handle, relationType, relationPayload, timestamp),
      event(
        handle,
        "execution.failed",
        {
          ...relationPayload,
          nextAttempt: relationType,
        },
        timestamp,
      ),
    ]);
    await appendAiAuditBegin(nextHandle, nextInput);
    return nextHandle;
  } catch (error) {
    failPendingAiAuditPersistence(handle.executionId, error);
    if (nextHandle) abandonPendingAiAuditExecution(nextHandle.executionId);
    throw error;
  }
}

export async function retryAiAuditExecution(
  handle: AiAuditExecutionHandle,
  input: NextAttemptInput,
): Promise<AiAuditExecutionHandle> {
  return nextAttempt(handle, input, "execution.retrying");
}

export async function fallbackAiAuditExecution(
  handle: AiAuditExecutionHandle,
  input: NextAttemptInput & { readonly pathId: string },
): Promise<AiAuditExecutionHandle> {
  return nextAttempt(handle, input, "execution.fallback");
}

export async function readAiAuditSnapshot(
  projectId: string | null,
  options: {
    readonly afterSequence?: number;
    readonly highWaterSequence?: number;
    readonly limit?: number;
    readonly expectedWorkspacePath?: string;
  } = {},
): Promise<AiAuditSnapshot> {
  return invoke<AiAuditSnapshot>("ai_audit_read_snapshot", {
    projectId,
    expectedWorkspacePath:
      options.expectedWorkspacePath ?? snapshotAiAuditWorkspacePath(),
    afterSequence: options.afterSequence,
    highWaterSequence: options.highWaterSequence,
    limit: options.limit,
  });
}

export async function verifyAiAuditChain(
  projectId: string | null,
  options: {
    readonly highWaterSequence?: number;
    readonly expectedWorkspacePath?: string;
  } = {},
): Promise<AiAuditVerifyResult> {
  return invoke<AiAuditVerifyResult>("ai_audit_verify", {
    projectId,
    expectedWorkspacePath:
      options.expectedWorkspacePath ?? snapshotAiAuditWorkspacePath(),
    highWaterSequence: options.highWaterSequence,
  });
}
