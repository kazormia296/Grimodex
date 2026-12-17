import type { IpcInvokeErrorCode } from "@/lib/tauri";

export const LIFECYCLE_TRACE_OPT_IN_KEY =
  "__GRIMODEX_PRODUCT_JOURNEY_LIFECYCLE_TRACE__" as const;

export const LIFECYCLE_TRACE_EVENT_NAME = "grimodex:lifecycle-trace" as const;

export const LIFECYCLE_TRANSITION_PHASES = [
  "switch-requested",
  "quiescence-started",
  "old-stream-completed",
  "old-scope-persisted",
  "authority-commit",
  "new-scope-hydrated",
  "switch-failed",
] as const;

export type LifecycleTransitionPhase =
  (typeof LIFECYCLE_TRANSITION_PHASES)[number];

export type LifecycleTransitionKind = "project" | "workspace";

export interface LifecycleScopeIdentity {
  readonly workspacePath: string | null;
  readonly workspaceOpenRevision: number | null;
  readonly projectId: string | null;
}

export interface LifecycleTransitionInput {
  readonly kind: LifecycleTransitionKind;
  readonly from: LifecycleScopeIdentity;
  readonly to: LifecycleScopeIdentity;
}

/**
 * What a workspace open that ended without hydrating reports. Every field is fixed: a
 * name and a code in a strict character class, a kind word from a fixed list, booleans,
 * and the store's view word. The error message, paths and the store's error text never
 * leave the open.
 */
export interface LifecycleSwitchFailure {
  readonly outcome: "threw" | "returned";
  readonly errorName: string | null;
  readonly errorCode: string | null;
  readonly errorKind: LifecycleSwitchErrorKind | null;
  readonly view: string | null;
  readonly switchInProgress: boolean;
  readonly leaseAcquired: boolean;
  readonly projectLoadGateAcquired: boolean;
  readonly nativeOpenRequested: boolean;
  readonly swapDone: boolean;
  readonly saveRefused: boolean;
  readonly panelCloseBlocked: boolean;
}

export interface LifecycleTraceEvent {
  readonly schemaVersion: 1;
  readonly transitionId: string;
  readonly sequence: number;
  readonly timestampMs: number;
  readonly kind: LifecycleTransitionKind;
  readonly phase: LifecycleTransitionPhase;
  readonly from: LifecycleScopeIdentity;
  readonly to: LifecycleScopeIdentity;
  /** Present only on a `switch-failed` event. */
  readonly failure?: LifecycleSwitchFailure;
}

export interface LifecycleTransitionTrace {
  readonly transitionId: string;
  /**
   * Records the actual milestone order. Missing or out-of-order phases remain
   * visible to the journey assertion; only duplicate phase emissions are
   * suppressed.
   */
  advance: (
    phase: Exclude<
      LifecycleTransitionPhase,
      "switch-requested" | "switch-failed"
    >,
  ) => boolean;
  /** Fill target identity fields that are only known after native open/read. */
  updateTarget: (target: Partial<LifecycleScopeIdentity>) => void;
}

type LifecycleTraceListener = (event: LifecycleTraceEvent) => void;

const listeners = new Set<LifecycleTraceListener>();
const activeTransitions: LifecycleTransitionTrace[] = [];
let fallbackTransitionSequence = 0;

export function isLifecycleTraceEnabled(): boolean {
  return (
    (globalThis as typeof globalThis & Record<string, unknown>)[
      LIFECYCLE_TRACE_OPT_IN_KEY
    ] === true
  );
}

function nextTransitionId(kind: LifecycleTransitionKind): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return `${kind}:${uuid}`;
  fallbackTransitionSequence += 1;
  return `${kind}:${Date.now().toString(36)}:${fallbackTransitionSequence}`;
}

function immutableScope(scope: LifecycleScopeIdentity): LifecycleScopeIdentity {
  return Object.freeze({ ...scope });
}

function publish(event: LifecycleTraceEvent): void {
  if (!isLifecycleTraceEnabled()) return;
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch {
      // Observability must never change lifecycle behavior.
    }
  }
  if (typeof window === "undefined" || typeof CustomEvent === "undefined") {
    return;
  }
  try {
    window.dispatchEvent(
      new CustomEvent<LifecycleTraceEvent>(LIFECYCLE_TRACE_EVENT_NAME, {
        detail: event,
      }),
    );
  } catch {
    // Product-journey instrumentation is best-effort for the application.
  }
}

export function beginLifecycleTransition(
  input: LifecycleTransitionInput,
): LifecycleTransitionTrace {
  const transitionId = nextTransitionId(input.kind);
  const from = immutableScope(input.from);
  let to = immutableScope(input.to);
  let sequence = 0;
  const emitted = new Set<LifecycleTransitionPhase>();

  const emit = (phase: LifecycleTransitionPhase): boolean => {
    if (emitted.has(phase)) return false;
    emitted.add(phase);
    const event = Object.freeze({
      schemaVersion: 1 as const,
      transitionId,
      sequence,
      timestampMs: Date.now(),
      kind: input.kind,
      phase,
      from,
      to: immutableScope(to),
    });
    sequence += 1;
    publish(event);
    return true;
  };

  const transition: LifecycleTransitionTrace = {
    transitionId,
    advance(phase) {
      return emit(phase);
    },
    updateTarget(target) {
      to = immutableScope({ ...to, ...target });
    },
  };
  emit("switch-requested");
  return transition;
}

export function subscribeLifecycleTrace(
  listener: LifecycleTraceListener,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Makes asynchronous stream completion callbacks part of the strict
 * quiescence transition that is currently draining them.
 */
export function activateLifecycleTransition(
  transition: LifecycleTransitionTrace,
): () => void {
  // A lease owns the transition for its full lifetime. Strict quiescence may
  // activate the same transition again while draining; do not move an older
  // transition above a newer overlapping lifecycle in the global stack.
  if (activeTransitions.includes(transition)) return () => {};
  activeTransitions.push(transition);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const index = activeTransitions.lastIndexOf(transition);
    if (index >= 0) activeTransitions.splice(index, 1);
  };
}

export function advanceActiveLifecycleTransition(
  phase: Extract<
    LifecycleTransitionPhase,
    "old-stream-completed" | "old-scope-persisted"
  >,
): boolean {
  const active = activeTransitions.at(-1);
  return active?.advance(phase) ?? false;
}

const SAFE_FAILURE_WORD = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;
const FAILURE_CODE_PREFIX = /^([A-Z][A-Z0-9_]{2,63})(?::|$)/u;

/**
 * The name and the leading code of an error, each only in its fixed shape. A message
 * that does not start with a code yields no code; the message itself is never read out.
 */
export function describeSwitchError(error: unknown): {
  readonly errorName: string | null;
  readonly errorCode: string | null;
} {
  if (!(error instanceof Error)) return { errorName: null, errorCode: null };
  return {
    errorName: SAFE_FAILURE_WORD.test(error.name) ? error.name : "unsafe",
    errorCode: FAILURE_CODE_PREFIX.exec(error.message)?.[1] ?? null,
  };
}

/** The IPC codes a failed call can carry: the fixed list of `IpcInvokeErrorCode`. */
const IPC_INVOKE_ERROR_CODES = [
  "AI_SETTINGS_CONFLICT",
  "AI_KEY_DESTINATION_CHANGED",
  "WORKSPACE_SWITCHING",
  "WORKSPACE_SAVE_UNSETTLED_PRE_NATIVE",
  "TIMELAPSE_APPEND_AUTHORITY_CHANGED",
  "WORKSPACE_QUARANTINED",
  "NO_WORKSPACE_OPEN",
  "RERANKER_BUSY",
  "IPC_UNIMPLEMENTED",
  "IPC_BACKEND_UNAVAILABLE",
  "IPC_SECRETS_UNAVAILABLE",
  "IPC_READ_CANCELLED",
  "IPC_DERIVED_CANCELLED",
  "IPC_MUTATION_CANCELLED",
  "IPC_TIMEOUT",
  "NEX_EXISTENCE_SYNC_FAILED",
  "CODEX_HISTORY_CONTENT_ADDED",
  "UNKNOWN",
] as const satisfies readonly IpcInvokeErrorCode[];

type ListedIpcInvokeErrorCode = (typeof IPC_INVOKE_ERROR_CODES)[number];

/** Why an open's hydration was cut short: superseded, or the native lifecycle changed. */
export type LifecycleInterruptionKind = "superseded" | "lifecycle_changed";

/** The kind of the error that ended an open: a listed IPC code, or one of these fixed words. */
export type LifecycleSwitchErrorKind =
  | ListedIpcInvokeErrorCode
  | "ipc_error"
  | LifecycleInterruptionKind
  | "other"
  | "unknown";

function isListedIpcInvokeErrorCode(
  value: unknown,
): value is ListedIpcInvokeErrorCode {
  return (
    typeof value === "string" &&
    (IPC_INVOKE_ERROR_CODES as readonly string[]).includes(value)
  );
}

function isIpcInvokeFailure(
  value: unknown,
): value is { readonly code?: unknown } {
  return value instanceof Error && value.name === "IpcInvokeError";
}

/**
 * The fixed kind of the error that ended an open. An interruption the open named wins.
 * An IPC failure is its code when the code is listed and `ipc_error` otherwise; a failure
 * that the database client wrapped is read through its `cause`. Any other Error is
 * `other`, and a thrown value that is not an Error is `unknown`. The message is never read.
 */
export function describeSwitchErrorKind(
  error: unknown,
  interruption: LifecycleInterruptionKind | null,
): LifecycleSwitchErrorKind {
  if (interruption !== null) return interruption;
  if (!(error instanceof Error)) return "unknown";
  const cause: unknown = error.cause;
  const failure = isIpcInvokeFailure(error)
    ? error
    : isIpcInvokeFailure(cause)
      ? cause
      : null;
  if (failure === null) return "other";
  return isListedIpcInvokeErrorCode(failure.code) ? failure.code : "ipc_error";
}

/**
 * Reports a workspace open that ended without hydrating its scope. It goes through
 * the opt-in gate: nothing is published without the key. The caller reports only
 * when the scope did not hydrate, so a successful open emits nothing here.
 */
export function reportWorkspaceSwitchFailure(
  input: LifecycleTransitionInput,
  failure: LifecycleSwitchFailure,
): void {
  if (!isLifecycleTraceEnabled()) return;
  try {
    publish(
      Object.freeze({
        schemaVersion: 1 as const,
        transitionId: nextTransitionId(input.kind),
        sequence: 0,
        timestampMs: Date.now(),
        kind: input.kind,
        phase: "switch-failed" as const,
        from: immutableScope(input.from),
        to: immutableScope(input.to),
        failure: Object.freeze({ ...failure }),
      }),
    );
  } catch {
    // Observability must never change lifecycle behavior.
  }
}
