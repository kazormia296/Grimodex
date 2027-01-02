import type { ChatMessage } from "../chatTypes";
import type { ChatStopCause } from "@/lib/activeTurnStopRegistry";

export type TurnSurface = "chat" | "agent";

export type TurnTransport = "http" | "cli-exec" | "codex-app-server";

export type TurnPhase =
  | "preparing"
  | "streaming"
  | "agent-running"
  | "persisting"
  | "completed"
  | "aborted"
  | "failed";

export interface TurnWorkspaceAuthority {
  path: string;
  openRevision: number;
}

/**
 * Immutable identity captured before the first turn-owned await.
 *
 * A request is deliberately transport-agnostic: the route key identifies the
 * destination and budget chosen by the caller, while the coordinator owns
 * only lifecycle and stale-turn exclusion.
 */
export interface TurnRequest {
  readonly requestId: string;
  readonly workspace: TurnWorkspaceAuthority | null;
  readonly projectId: string;
  readonly sceneId: string | null;
  readonly sessionId: string | null;
  readonly scope: string;
  readonly scopeAnchorId: string | null;
  readonly routeAuthorityKey: string | null;
}

export interface TurnControl {
  readonly id: string;
  readonly request: TurnRequest;
  readonly abortController: AbortController;
  readonly surface: TurnSurface;
  readonly userMessageId: string;
  readonly assistantMessageId: string;
  /** 表示を切り替えても、枠を解放するまでこの回が保持する。 */
  rows?: { user: ChatMessage; assistant: ChatMessage };
  sessionId: string | null;
  transport: TurnTransport;
  transportStarted: boolean;
  aborted: boolean;
  stopCause?: ChatStopCause;
  authorStopRequested?: boolean;
  stoppedBySceneReset?: boolean;
  stopReason?: "approval_timeout";
  /** Hold admission until captured authority is kept/cancelled or prior authority retired. */
  preTransportAdmissionPending: boolean;
  phase: TurnPhase;
}

export interface CreateTurnRequestInput extends Omit<TurnRequest, "workspace"> {
  workspace: TurnWorkspaceAuthority | null | undefined;
}

export interface CreateTurnControlInput extends Pick<
  TurnControl,
  "surface" | "userMessageId" | "assistantMessageId" | "transport"
> {
  request: TurnRequest;
}

export function createTurnRequest(input: CreateTurnRequestInput): TurnRequest {
  const workspace = input.workspace
    ? Object.freeze({ ...input.workspace })
    : null;
  return Object.freeze({
    requestId: input.requestId,
    workspace,
    projectId: input.projectId,
    sceneId: input.sceneId,
    sessionId: input.sessionId,
    scope: input.scope,
    scopeAnchorId: input.scopeAnchorId,
    routeAuthorityKey: input.routeAuthorityKey,
  });
}

export function createTurnControl(input: CreateTurnControlInput): TurnControl {
  return {
    id: input.request.requestId,
    request: input.request,
    abortController: new AbortController(),
    surface: input.surface,
    userMessageId: input.userMessageId,
    assistantMessageId: input.assistantMessageId,
    sessionId: input.request.sessionId,
    transport: input.transport,
    transportStarted: false,
    aborted: false,
    preTransportAdmissionPending: false,
    phase: "preparing",
  };
}

const allowedTransitions: Record<TurnPhase, readonly TurnPhase[]> = {
  preparing: ["streaming", "agent-running", "aborted", "failed"],
  streaming: ["persisting", "completed", "aborted", "failed"],
  "agent-running": ["persisting", "completed", "aborted", "failed"],
  persisting: ["completed", "aborted", "failed"],
  completed: [],
  aborted: [],
  failed: [],
};

function isTerminal(phase: TurnPhase): boolean {
  return phase === "completed" || phase === "aborted" || phase === "failed";
}

export interface TurnCoordinator {
  claim(control: TurnControl): boolean;
  claimExclusive(control: TurnControl): boolean;
  current(sessionId: string | null): TurnControl | null;
  any(): TurnControl | null;
  adopt(control: TurnControl, sessionId: string): boolean;
  replace(previous: TurnControl, next: TurnControl): boolean;
  isCurrent(control: TurnControl): boolean;
  transition(control: TurnControl, phase: TurnPhase): boolean;
  abort(control: TurnControl, reason?: TurnControl["stopReason"]): boolean;
  release(
    control: TurnControl,
    finalPhase?: Extract<TurnPhase, "completed" | "failed">,
  ): boolean;
}

export type KeyedTurnCoordinator = Pick<
  TurnCoordinator,
  "current" | "any" | "adopt" | "replace"
> & {
  [K in
    | "claim"
    | "claimExclusive"
    | "isCurrent"
    | "transition"
    | "abort"
    | "release"]: (
    conversationId: string | null,
    ...args: Parameters<TurnCoordinator[K]>
  ) => ReturnType<TurnCoordinator[K]>;
};

// この窓の Mastra の回が先に終了しても、委譲先の書込み中は従来経路を開かない。
let delegatedWrites = 0;
export async function runDelegatedWrite<T>(
  write: () => Promise<T>,
): Promise<T> {
  delegatedWrites++;
  try {
    return await write();
  } finally {
    delegatedWrites--;
  }
}

export function createKeyedTurnCoordinator(): KeyedTurnCoordinator {
  const slots = new Map<string | null, TurnControl>();
  let exclusive: TurnControl | null = null;
  const isCurrent = (id: string | null, control: TurnControl) =>
    slots.get(id) === control;
  const claim = (id: string | null, control: TurnControl) => {
    if (slots.has(id)) return isCurrent(id, control);
    if (exclusive || control.aborted || isTerminal(control.phase)) return false;
    slots.set(id, control);
    return true;
  };

  return {
    claim,
    claimExclusive(id, control) {
      // fallback は既に取った会話枠を手放さず、ほかの回がなければ排他にする。
      if (delegatedWrites || control.aborted || isTerminal(control.phase))
        return false;
      if (slots.size && (slots.size !== 1 || !isCurrent(id, control)))
        return false;
      if (!claim(id, control)) return false;
      exclusive = control;
      return true;
    },
    current: (id) => slots.get(id) ?? null,
    any: () => slots.values().next().value ?? null,
    isCurrent,
    adopt(control, sessionId) {
      if (!isCurrent(null, control) || slots.has(sessionId) || control.aborted)
        return false;
      slots.delete(null);
      control.sessionId = sessionId;
      slots.set(sessionId, control);
      return true;
    },
    replace(previous, next) {
      const id = previous.sessionId;
      if (
        !isCurrent(id, previous) ||
        previous.aborted ||
        previous === next ||
        next.sessionId !== id ||
        next.aborted ||
        next.phase !== "preparing"
      )
        return false;
      slots.set(id, next);
      if (exclusive === previous) exclusive = next;
      if (!isTerminal(previous.phase)) previous.phase = "completed";
      return true;
    },
    transition(id, control, phase) {
      if (
        !isCurrent(id, control) ||
        control.aborted ||
        isTerminal(control.phase)
      )
        return false;
      if (!allowedTransitions[control.phase].includes(phase)) return false;
      control.phase = phase;
      return true;
    },
    abort(id, control, reason) {
      if (!isCurrent(id, control) || isTerminal(control.phase)) return false;
      if (reason) control.stopReason ??= reason;
      control.aborted = true;
      control.phase = "aborted";
      control.abortController.abort();
      return true;
    },
    release(id, control, finalPhase = "completed") {
      if (!isCurrent(id, control)) return false;
      if (!isTerminal(control.phase)) {
        control.phase = control.aborted ? "aborted" : finalPhase;
      }
      slots.delete(id);
      if (exclusive === control) exclusive = null;
      return true;
    },
  };
}

export function createTurnCoordinator(): TurnCoordinator {
  const slots = createKeyedTurnCoordinator();
  return {
    current: slots.current,
    any: slots.any,
    adopt: slots.adopt,
    replace: slots.replace,
    claim: (control) => slots.claim(control.sessionId, control),
    claimExclusive: (control) =>
      slots.claimExclusive(control.sessionId, control),
    isCurrent: (control) => slots.isCurrent(control.sessionId, control),
    transition: (control, phase) =>
      slots.transition(control.sessionId, control, phase),
    abort: (control, reason) => slots.abort(control.sessionId, control, reason),
    release: (control, phase) =>
      slots.release(control.sessionId, control, phase),
  };
}
