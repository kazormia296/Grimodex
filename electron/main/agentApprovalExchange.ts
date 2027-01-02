import type { AgentEventUpdateApproval } from "../shared/humanApprovalGuard.js";
import {
  agentApprovalCardFieldNames,
  checkAgentEventUpdateApproval,
} from "./agentApprovalEventUpdateCheck.js";
import { checkAgentApprovalResume } from "./agentApprovalResumeCheck.js";
import type {
  AgentApprovalCardFacts,
  AgentApprovalCardResult,
} from "./agentApprovalCard.js";
import type {
  AgentRunApprovalPort,
  AgentRunResolution,
  AgentRunState,
  AgentRunLedgerEntry,
  PendingApproval,
} from "./agentRunRecorderPort.js";
import type {
  AgentApprovalCard,
  AgentApprovalGetRequest,
  AgentApprovalGetResult,
  AgentApprovalRefusalReason,
} from "../shared/agentApprovalWire.js";
import type {
  AgentRunExecutionState,
  AnalysisReadBasisEntryV1,
  ApprovalResolution,
} from "../shared/agentRunTypes.js";
import {
  AGENT_APPROVAL_PROTECTED_TOOLS,
  AGENT_APPROVAL_VERSIONED_TOOLS,
  type AgentApprovalExpected,
  type AgentApprovalObservation,
  agentApprovalExpectedKind,
  agentApprovalRequiresBodyWrite,
  agentTreePlanRequiresVersion,
  normalizeAgentEventDeleteExpected,
} from "./agentApprovalProtectedTools.js";

export const AGENT_APPROVAL_WAIT_TIMEOUT_MS = 30 * 60 * 1000;
export const AGENT_APPROVAL_CAPABILITY_TTL_MS = 60 * 1000;

export type AgentApprovalRunHandle = Pick<
  Extract<AgentRunResolution, { readonly kind: "recorded" }>,
  "runId" | "chatSessionId" | "transact" | "recordDetachedApprovalFailure"
> & {
  /** 応答の観測後、Mastra が開始時に切り出す呼び出しだけに付ける。 */
  readonly detached?: true;
  readonly beforeApproval?: (expiresAtMs: number) => Promise<void>;
};

export interface AgentApprovalRequest {
  readonly senderId: number;
  readonly projectId: string;
  readonly executionId: string;
  readonly chatMessageId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly model: string | null;
  readonly modelInput: Record<string, unknown>;
  readonly observed: AgentApprovalTarget | null;
  readonly detached?: true;
  readonly onTreeCommitted?: (updates: unknown, versions: unknown) => void;
  readonly run: AgentApprovalRunHandle;
  readonly signal: AbortSignal;
}

export type AgentApprovalReopenRequest = Pick<
  AgentApprovalRequest,
  "senderId" | "projectId" | "run" | "signal"
> & {
  readonly interaction: PendingApproval;
  readonly ledgerEntry: AgentRunLedgerEntry;
};

export interface AgentApprovalTarget extends AgentApprovalObservation {
  readonly summary: string;
  readonly expected: AgentApprovalExpected | null;
  readonly cardFacts?: AgentApprovalCardFacts;
}

export interface AgentApprovalPendingInfo {
  readonly interactionId: string;
  readonly senderId: number;
  readonly projectId: string;
  readonly executionId: string;
  readonly chatMessageId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly summary: string;
}

export interface PreparedAgentApprovalCapability<TGrant> {
  readonly grant: TGrant;
  activate(ttlMs: number): void;
  revoke(): void;
}

export interface AgentApprovalGrantLike {
  readonly mainOwnedProvenanceId: string;
}

export interface AgentApprovalExchangeDependencies<TGrant> {
  readonly port: AgentRunApprovalPort;
  acquireWait(
    request: AgentApprovalRequest,
  ): ((counted: boolean) => void) | null;
  isOwnerLive?(): boolean;
  isPolicyAllowed(
    request: AgentApprovalRequest,
    requireBodyWrite: boolean,
  ): boolean | Promise<boolean>;
  inputDigest(
    toolName: string,
    modelInput: Record<string, unknown>,
  ): string | null;
  readTarget(
    request: AgentApprovalRequest,
  ): AgentApprovalTarget | null | Promise<AgentApprovalTarget | null>;
  buildCard?(
    toolName: string,
    modelInput: Record<string, unknown>,
    facts: AgentApprovalCardFacts,
  ): AgentApprovalCardResult;
  now?(): number;
  prepareCapability(
    request: AgentApprovalRequest,
    target: AgentApprovalTarget,
    humanApproval: AgentEventUpdateApproval | null,
  ): PreparedAgentApprovalCapability<TGrant> | null;
  onPending(info: AgentApprovalPendingInfo): void;
  setTimer(ms: number, fn: () => void): () => void;
  newId(): string;
}

export type AgentApprovalExchangeOutcome<TGrant> =
  | {
      readonly kind: "approved";
      readonly grant: TGrant;
      readonly interactionId: string;
    }
  | { readonly kind: "rejected" }
  | { readonly kind: "superseded" }
  | { readonly kind: "timeout"; readonly expired?: true }
  | { readonly kind: "aborted" }
  | {
      readonly kind: "refused";
      readonly reason: AgentApprovalRefusalReason;
    };

type AgentApprovalReopenResult<TGrant> =
  | {
      readonly kind: "opened";
      readonly expiresAt: string;
      readonly completion: Promise<AgentApprovalExchangeOutcome<TGrant>>;
    }
  | { readonly kind: "superseded" }
  | { readonly kind: "refused"; readonly reason: "too_many_approvals" }
  | { readonly kind: "unavailable" };

type Settlement =
  | {
      readonly kind: "answer";
      readonly decision: ApprovalResolution;
      readonly acceptedAtMs: number;
    }
  | { readonly kind: "timeout" }
  | { readonly kind: "aborted" }
  | { readonly kind: "notification_failed" };

interface LiveWait {
  readonly info: AgentApprovalPendingInfo;
  readonly interactionVersion: number;
  readonly run: AgentApprovalRunHandle;
  readonly signal: AbortSignal;
  readonly promise: Promise<Settlement>;
  card: AgentApprovalCard | undefined;
  expiresAtMs: number | undefined;
  isPending(): boolean;
  settle(value: Settlement): boolean;
  start(): void;
}

const ABORTED = Symbol("agent-approval-aborted");

function cloneFrozenJson<T>(value: T): T {
  const cloned = JSON.parse(JSON.stringify(value)) as T;
  const freeze = (item: unknown): void => {
    if (item === null || typeof item !== "object" || Object.isFrozen(item))
      return;
    for (const child of Object.values(item)) freeze(child);
    Object.freeze(item);
  };
  freeze(cloned);
  return cloned;
}

function snapshotObservation<T extends AgentApprovalObservation>(
  observation: T,
): T {
  if (observation.expected?.kind !== "delete_event")
    return cloneFrozenJson(observation);
  const expected = normalizeAgentEventDeleteExpected(observation.expected);
  if (!expected) throw new Error("invalid event delete observation");
  return cloneFrozenJson({ ...observation, expected });
}

function canonicalBasis(
  basis: readonly AnalysisReadBasisEntryV1[] | null,
): string | null {
  if (basis === null) return null;
  return JSON.stringify(
    basis
      .map((entry) => [
        entry.sourceKind,
        entry.sourceId,
        "version" in entry
          ? ["version", entry.version]
          : ["contentHash", entry.contentHash],
      ])
      .sort((left, right) => {
        const leftKey = JSON.stringify(left);
        const rightKey = JSON.stringify(right);
        return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
      }),
  );
}

function sameBasis(
  left: readonly AnalysisReadBasisEntryV1[] | null,
  right: readonly AnalysisReadBasisEntryV1[] | null,
): boolean {
  return canonicalBasis(left) === canonicalBasis(right);
}

function canonicalVersions(
  versions: AgentApprovalObservation["baseVersions"],
): string | null {
  if (versions === null) return null;
  return JSON.stringify(
    [...versions]
      .map(({ id, version }) => [id, version])
      .sort((left, right) => {
        const leftKey = JSON.stringify(left);
        const rightKey = JSON.stringify(right);
        return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
      }),
  );
}

function sameObservation(
  toolName: string,
  observed: AgentApprovalObservation | null,
  target: AgentApprovalTarget,
): boolean {
  if (toolName === "apply_ai_tree_plan" && !target.treeStateHash) return false;
  if (observed?.treeStateHash !== target.treeStateHash) return false;
  if (observed === null)
    return (
      target.basis === null &&
      target.baseVersions === null &&
      target.expected === null
    );
  return (
    sameBasis(observed.basis, target.basis) &&
    canonicalVersions(observed.baseVersions) ===
      canonicalVersions(target.baseVersions) &&
    sameExpected(observed.expected, target.expected)
  );
}

function sameExpected(
  left: AgentApprovalExpected | null,
  right: AgentApprovalExpected | null,
): boolean {
  const key = (expected: AgentApprovalExpected | null) => {
    if (expected === null) return null;
    switch (expected.kind) {
      case "delete_event":
        // Both snapshots have the canonical child sets and field order.
        return expected;
      case "scene_event_link":
        return [expected.kind, expected.linkIncarnation, expected.eventVersion];
      case "event_relation":
        return [
          expected.kind,
          expected.related,
          expected.causeVersion,
          expected.effectVersion,
        ];
    }
  };
  return JSON.stringify(key(left)) === JSON.stringify(key(right));
}

function targetVersion(
  versions: AgentApprovalTarget["baseVersions"],
  id: unknown,
): number | null {
  if (versions === null || typeof id !== "string" || id.length === 0)
    return null;
  const matches = versions.filter((entry) => entry.id === id);
  const version = matches[0]?.version;
  return matches.length === 1 && Number.isSafeInteger(version) && version >= 0
    ? version
    : null;
}

function hasVersionedTarget(
  request: AgentApprovalRequest,
  target: AgentApprovalTarget,
): boolean {
  if (!AGENT_APPROVAL_VERSIONED_TOOLS.has(request.toolName)) return true;
  const versions = target.baseVersions;
  if (request.toolName === "apply_ai_tree_plan") {
    const ops = request.modelInput.ops;
    const requiresVersion = agentTreePlanRequiresVersion(ops);
    if (requiresVersion === null) return false;
    if (!requiresVersion) return true;
    const updatedIds = (ops as Array<{ op: string; nodeId?: unknown }>).flatMap(
      (op) =>
        op !== null &&
        typeof op === "object" &&
        (op.op === "move" || op.op === "rename") &&
        typeof op.nodeId === "string"
          ? [op.nodeId]
          : [],
    );
    if (updatedIds.length === 0) return true;
    if (versions === null || versions.length === 0) return false;
    return (
      new Set(versions.map(({ id }) => id)).size === versions.length &&
      updatedIds.every((id) => targetVersion(versions, id) !== null)
    );
  }
  if (
    versions === null ||
    versions.length === 0 ||
    versions.some(
      ({ id, version }) =>
        typeof id !== "string" ||
        id.length === 0 ||
        !Number.isSafeInteger(version) ||
        version < 0,
    )
  ) {
    return false;
  }
  switch (request.toolName) {
    case "update_codex_entry":
    case "update_foreshadow":
      return targetVersion(versions, request.modelInput.id) !== null;
    case "update_event":
    case "delete_event":
    case "set_event_participants":
      return targetVersion(versions, request.modelInput.eventId) !== null;
    default:
      return false;
  }
}

function modelVersionMatches(
  request: AgentApprovalRequest,
  target: AgentApprovalTarget,
): boolean {
  if (request.toolName !== "update_foreshadow") return true;
  return (
    typeof request.modelInput.baseVersion === "number" &&
    targetVersion(target.baseVersions, request.modelInput.id) ===
      request.modelInput.baseVersion
  );
}

function hasExpectedTarget(
  request: AgentApprovalRequest,
  target: AgentApprovalTarget,
): boolean {
  const kind = agentApprovalExpectedKind(request.toolName);
  const expected = target.expected;
  if (expected === null) return kind === null;
  if (expected.kind !== kind) return false;
  if (expected.kind === "scene_event_link") {
    return (
      // '' は schema 16 より前の紐付けの行で「関係がある」。null だけが「関係が無い」。
      (expected.linkIncarnation === null ||
        typeof expected.linkIncarnation === "string") &&
      Number.isSafeInteger(expected.eventVersion) &&
      expected.eventVersion >= 0
    );
  }
  if (expected.kind === "event_relation") {
    return (
      typeof expected.related === "boolean" &&
      Number.isSafeInteger(expected.causeVersion) &&
      expected.causeVersion >= 0 &&
      Number.isSafeInteger(expected.effectVersion) &&
      expected.effectVersion >= 0
    );
  }
  // snapshotObservation already validated the complete delete_event child sets.
  return expected.kind === "delete_event";
}

function summaryBytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function detachedKey({
  detached,
  executionId,
  toolCallId,
}: AgentApprovalRequest) {
  return detached ? { detached: { executionId, toolCallId } } : {};
}

function requestKey(request: AgentApprovalRequest): string {
  return `${request.run.runId}\0${request.executionId}\0${request.toolCallId}`;
}

function createLiveWait(
  info: AgentApprovalPendingInfo,
  interactionVersion: number,
  run: AgentApprovalRunHandle,
  signal: AbortSignal,
  setTimer: (ms: number, fn: () => void) => () => void,
  remove: (settlement: Settlement) => void,
  card: AgentApprovalCard | undefined,
  now: () => number,
): LiveWait {
  let settled = false;
  let cancelTimer = () => {};
  let started = false;
  let resolvePromise!: (value: Settlement) => void;
  const promise = new Promise<Settlement>((resolve) => {
    resolvePromise = resolve;
  });
  const onAbort = () => settle({ kind: "aborted" });

  function cleanup(value: Settlement): void {
    try {
      cancelTimer();
    } catch {
      // Listener and registration cleanup must still run if a timer adapter fails.
    } finally {
      signal.removeEventListener("abort", onAbort);
      live.card = undefined;
      remove(value);
    }
  }

  function settle(value: Settlement): boolean {
    if (settled) return false;
    settled = true;
    cleanup(value);
    resolvePromise(value);
    return true;
  }

  const live: LiveWait = {
    info,
    interactionVersion,
    run,
    signal,
    promise,
    card,
    expiresAtMs: undefined,
    isPending: () => !settled,
    settle,
    start() {
      if (started) return;
      started = true;
      signal.addEventListener("abort", onAbort, { once: true });
      live.expiresAtMs = now() + AGENT_APPROVAL_WAIT_TIMEOUT_MS;
      cancelTimer = setTimer(AGENT_APPROVAL_WAIT_TIMEOUT_MS, () =>
        settle({ kind: "timeout" }),
      );
      if (settled) cancelTimer();
      if (signal.aborted) settle({ kind: "aborted" });
    },
  };
  return live;
}

function lacksParticipantsBasis(
  toolName: string,
  target: AgentApprovalTarget,
): boolean {
  return (
    toolName === "set_event_participants" &&
    !target.basis?.some(({ sourceKind }) => sourceKind === "event_participants")
  );
}

export function createAgentApprovalExchange<
  TGrant extends AgentApprovalGrantLike,
>(dependencies: AgentApprovalExchangeDependencies<TGrant>) {
  const liveByInteraction = new Map<string, LiveWait>();
  const activeRequests = new Set<string>();
  const capabilityWatches = new Map<
    string,
    { cleanup: () => void; revoke: () => void }
  >();

  const transact = async <T extends AgentRunState>(
    run: AgentApprovalRunHandle,
    signal: AbortSignal,
    op: (version: number) => Promise<T>,
  ): Promise<T> =>
    run.transact(async (version) => {
      if (signal.aborted) throw ABORTED;
      const state = await op(version);
      if (!Number.isSafeInteger(state.version) || state.version !== version + 1)
        throw new Error("AGENT_RUN_VERSION_OR_STATUS_MISMATCH");
      return state;
    });

  const policyAllowed = async (
    request: AgentApprovalRequest,
  ): Promise<boolean> => {
    try {
      return await dependencies.isPolicyAllowed(
        request,
        agentApprovalRequiresBodyWrite(request.toolName, request.modelInput),
      );
    } catch {
      return false;
    }
  };

  const watchCapability = (
    request: AgentApprovalRequest,
    prepared: PreparedAgentApprovalCapability<TGrant>,
    ttlMs: number,
  ): boolean => {
    const key = requestKey(request);
    let active = true;
    let cancelTimer: (() => void) | undefined;
    const cleanup = () => {
      if (!active) return;
      active = false;
      request.signal.removeEventListener("abort", onAbort);
      if (capabilityWatches.get(key)?.cleanup === cleanup)
        capabilityWatches.delete(key);
      try {
        cancelTimer?.();
      } catch {
        // Timer cleanup must not retain the abort listener.
      }
    };
    const revoke = () => {
      try {
        prepared.revoke();
      } finally {
        cleanup();
      }
    };
    const onAbort = () => revoke();
    request.signal.addEventListener("abort", onAbort, { once: true });
    capabilityWatches.set(key, { cleanup, revoke });
    try {
      cancelTimer = dependencies.setTimer(ttlMs, revoke);
      if (!active) cancelTimer();
    } catch {
      revoke();
      return false;
    }
    if (request.signal.aborted) revoke();
    return active;
  };

  const markFailed = async (
    request: AgentApprovalRequest,
    interactionId: string,
    interactionVersion: number,
    outcome: "rejected" | "superseded",
  ): Promise<"accepted" | "port_failed" | "aborted"> => {
    try {
      await transact(request.run, request.signal, (expectedVersion) => {
        const input = {
          runId: request.run.runId,
          expectedVersion,
          interactionId,
          interactionVersion,
          ...detachedKey(request),
        };
        return outcome === "rejected"
          ? dependencies.port.decideApproval({ ...input, decision: outcome })
          : dependencies.port.invalidateApproval({ ...input, outcome });
      });
    } catch {
      if (request.signal.aborted) return "aborted";
      if (request.detached) request.run.recordDetachedApprovalFailure?.();
      return "port_failed";
    }
    try {
      await dependencies.port.updateToolCall(
        request.run.runId,
        { executionId: request.executionId, toolCallId: request.toolCallId },
        { executionState: "failed" },
      );
    } catch {
      return "port_failed";
    }
    return request.signal.aborted ? "aborted" : "accepted";
  };

  const supersede = async (
    request: AgentApprovalRequest,
    live: LiveWait,
  ): Promise<AgentApprovalExchangeOutcome<TGrant>> => {
    if (request.signal.aborted) return { kind: "aborted" };
    const result = await markFailed(
      request,
      live.info.interactionId,
      live.interactionVersion,
      "superseded",
    );
    if (result === "aborted") return { kind: "aborted" };
    return result === "port_failed"
      ? { kind: "refused", reason: "port_failed" }
      : { kind: "superseded" };
  };

  const finishApproval = async (
    request: AgentApprovalRequest,
    live: LiveWait,
    originalTarget: AgentApprovalTarget,
    requestDigest: string,
    shownFields: readonly string[] | null | undefined,
    acceptedAtMs: number,
  ): Promise<AgentApprovalExchangeOutcome<TGrant>> => {
    if (request.signal.aborted) return { kind: "aborted" };
    if (!(await policyAllowed(request))) return supersede(request, live);

    let digest: string | null;
    try {
      digest = dependencies.inputDigest(request.toolName, request.modelInput);
    } catch {
      digest = null;
    }
    if (digest === null) return supersede(request, live);
    let target: AgentApprovalTarget | null;
    try {
      const resolved = await dependencies.readTarget(request);
      target = resolved === null ? null : snapshotObservation(resolved);
    } catch {
      target = null;
    }
    let targetMatches = false;
    if (target !== null) {
      try {
        targetMatches = sameObservation(
          request.toolName,
          originalTarget,
          target,
        );
      } catch {
        targetMatches = false;
      }
    }
    if (
      target === null ||
      digest !== requestDigest ||
      !targetMatches ||
      !hasVersionedTarget(request, target) ||
      !modelVersionMatches(request, target) ||
      !hasExpectedTarget(request, target)
    )
      return supersede(request, live);
    if (request.signal.aborted) return { kind: "aborted" };

    let humanApproval: AgentEventUpdateApproval | null = null;
    if (request.toolName === "update_event" && shownFields !== undefined) {
      const result = checkAgentEventUpdateApproval({
        shownPreview: originalTarget.cardFacts?.eventPreview,
        currentPreview: target.cardFacts?.eventPreview,
        shownFields,
        projectId: request.projectId,
        eventId: request.modelInput.eventId,
        approvalId: live.info.interactionId,
        toolCallId: request.toolCallId,
        approvedAt: acceptedAtMs,
      });
      if (result.kind === "refused") return supersede(request, live);
      if (result.kind === "approval") humanApproval = result.approval;
    }

    try {
      await transact(live.run, request.signal, (expectedVersion) =>
        dependencies.port.decideApproval({
          runId: request.run.runId,
          expectedVersion,
          interactionId: live.info.interactionId,
          interactionVersion: live.interactionVersion,
          ...detachedKey(request),
          decision: "approved",
        }),
      );
    } catch {
      if (request.signal.aborted) return { kind: "aborted" };
      if (request.detached) request.run.recordDetachedApprovalFailure?.();
      return { kind: "refused", reason: "port_failed" };
    }

    if (request.detached && request.signal.aborted) return { kind: "aborted" };
    let prepared: PreparedAgentApprovalCapability<TGrant> | null;
    try {
      prepared = dependencies.prepareCapability(request, target, humanApproval);
    } catch {
      prepared = null;
    }
    if (!prepared) return { kind: "refused", reason: "port_failed" };
    try {
      await dependencies.port.updateToolCall(
        request.run.runId,
        { executionId: request.executionId, toolCallId: request.toolCallId },
        {
          mainOwnedProvenanceId: prepared.grant.mainOwnedProvenanceId,
          capabilityState: "issued",
        },
      );
    } catch {
      return request.signal.aborted
        ? { kind: "aborted" }
        : { kind: "refused", reason: "port_failed" };
    }
    if (request.signal.aborted) {
      prepared.revoke();
      return { kind: "aborted" };
    }
    const now = dependencies.now?.() ?? Date.now();
    const remainingMs =
      AGENT_APPROVAL_CAPABILITY_TTL_MS - Math.max(0, now - acceptedAtMs);
    if (remainingMs <= 0) {
      prepared.revoke();
    } else {
      try {
        prepared.activate(remainingMs);
      } catch {
        prepared.revoke();
        return { kind: "refused", reason: "port_failed" };
      }
      if (watchCapability(request, prepared, remainingMs)) {
        return {
          kind: "approved",
          grant: prepared.grant,
          interactionId: live.info.interactionId,
        };
      }
    }
    try {
      await dependencies.port.updateToolCall(
        request.run.runId,
        { executionId: request.executionId, toolCallId: request.toolCallId },
        { executionState: "failed" },
      );
    } catch {
      // 期限切れでもタイマーの設定失敗でも、許可はすでに取り消している。
    }
    return request.signal.aborted
      ? { kind: "aborted" }
      : { kind: "refused", reason: "port_failed" };
  };

  function startWait(
    captured: AgentApprovalRequest,
    target: AgentApprovalTarget,
    interactionId: string,
    interactionVersion: number,
    card: AgentApprovalCard | undefined,
    release: (counted: boolean) => void,
  ): { live: LiveWait; started: boolean } {
    // 台帳・通知・取得は、凍結した同じ控えから作る（呼び手が input を後から
    // 書き換えても、待ちの持ち主と識別子がずれない）。
    const info: AgentApprovalPendingInfo = Object.freeze({
      interactionId,
      senderId: captured.senderId,
      projectId: captured.projectId,
      executionId: captured.executionId,
      chatMessageId: captured.chatMessageId,
      toolCallId: captured.toolCallId,
      toolName: captured.toolName,
      summary: target.summary,
    });
    const live = createLiveWait(
      info,
      interactionVersion,
      captured.run,
      captured.signal,
      dependencies.setTimer,
      (settlement) => {
        // 時間切れは回答に数えない。
        release(settlement.kind === "answer");
        if (liveByInteraction.get(interactionId) === live)
          liveByInteraction.delete(interactionId);
      },
      card,
      () => dependencies.now?.() ?? Date.now(),
    );
    liveByInteraction.set(interactionId, live);
    try {
      live.start();
      if (captured.signal.aborted) live.settle({ kind: "aborted" });
      if (live.isPending() && !captured.signal.aborted)
        dependencies.onPending(info);
    } catch {
      live.settle({ kind: "notification_failed" });
      return { live, started: false };
    }
    return { live, started: true };
  }

  async function completeWait(
    captured: AgentApprovalRequest,
    live: LiveWait,
    target: AgentApprovalTarget,
    digest: string,
    shownFields: readonly string[] | null | undefined,
  ): Promise<AgentApprovalExchangeOutcome<TGrant>> {
    const settlement = await live.promise;
    if (settlement.kind === "timeout") {
      try {
        await live.run.transact((expectedVersion) => {
          const cas = { runId: live.run.runId, expectedVersion };
          if (!captured.detached)
            return dependencies.port.interruptForApprovalTimeout(cas);
          return dependencies.port.invalidateApproval({
            ...cas,
            interactionId: live.info.interactionId,
            interactionVersion: live.interactionVersion,
            ...detachedKey(captured),
            outcome: "expired",
          });
        });
      } catch {
        if (captured.detached) {
          live.run.recordDetachedApprovalFailure?.();
          return { kind: "refused", reason: "port_failed" };
        }
        // 通常の待ちは中断の記録に失敗しても時間切れとして返す。
      }
      return captured.detached
        ? { kind: "timeout", expired: true }
        : { kind: "timeout" };
    }
    if (settlement.kind === "aborted") return { kind: "aborted" };
    if (settlement.kind === "notification_failed") {
      const result = await markFailed(
        captured,
        live.info.interactionId,
        live.interactionVersion,
        "superseded",
      );
      if (result === "aborted") return { kind: "aborted" };
      return { kind: "refused", reason: "port_failed" };
    }
    if (settlement.decision === "rejected") {
      const result = await markFailed(
        captured,
        live.info.interactionId,
        live.interactionVersion,
        "rejected",
      );
      if (result === "aborted") return { kind: "aborted" };
      return result === "port_failed"
        ? { kind: "refused", reason: "port_failed" }
        : { kind: "rejected" };
    }
    if (captured.detached && captured.run.beforeApproval) {
      if (captured.signal.aborted) return { kind: "aborted" };
      try {
        await captured.run.beforeApproval(
          settlement.acceptedAtMs + AGENT_APPROVAL_CAPABILITY_TTL_MS,
        );
      } catch {
        return supersede(captured, live);
      }
    }
    return finishApproval(
      captured,
      live,
      target,
      digest,
      shownFields,
      settlement.acceptedAtMs,
    );
  }

  async function request(
    input: AgentApprovalRequest,
  ): Promise<AgentApprovalExchangeOutcome<TGrant>> {
    if (!AGENT_APPROVAL_PROTECTED_TOOLS.has(input.toolName))
      return { kind: "refused", reason: "not_protected" };
    if (input.signal.aborted) return { kind: "aborted" };
    const detached = input.detached ?? input.run.detached;
    if (
      detached &&
      typeof input.run.recordDetachedApprovalFailure !== "function"
    )
      return { kind: "refused", reason: "port_failed" };
    const key = requestKey(input);
    if (activeRequests.has(key))
      return { kind: "refused", reason: "duplicate" };
    activeRequests.add(key);
    let release: ((counted: boolean) => void) | null | undefined;
    try {
      let modelInput: Record<string, unknown>;
      let observed: AgentApprovalRequest["observed"];
      try {
        modelInput = cloneFrozenJson(input.modelInput);
        if (!Object.hasOwn(input, "observed"))
          throw new Error("observed missing");
        observed =
          input.observed === null ? null : snapshotObservation(input.observed);
      } catch {
        return { kind: "refused", reason: "input_unsupported" };
      }
      const captured: AgentApprovalRequest = Object.freeze({
        ...input,
        ...(detached && { detached }),
        modelInput,
        observed,
      });
      if (
        captured.toolName === "apply_ai_tree_plan" &&
        agentTreePlanRequiresVersion(captured.modelInput.ops) === null
      ) {
        return { kind: "refused", reason: "input_unsupported" };
      }
      if (input.signal.aborted) return { kind: "aborted" };
      if (!(await policyAllowed(captured)))
        return { kind: "refused", reason: "policy" };
      if (input.signal.aborted) return { kind: "aborted" };

      let digest: string | null;
      try {
        digest = dependencies.inputDigest(input.toolName, captured.modelInput);
      } catch {
        digest = null;
      }
      if (!digest) return { kind: "refused", reason: "input_unsupported" };
      let target: AgentApprovalTarget | null;
      let cardFacts: AgentApprovalCardFacts | undefined;
      try {
        const resolved = await dependencies.readTarget(captured);
        // JSON 複製では Map の中身が失われる。
        const rawFacts = resolved?.cardFacts;
        target = resolved === null ? null : snapshotObservation(resolved);
        cardFacts = rawFacts;
      } catch {
        target = null;
      }
      if (input.signal.aborted) return { kind: "aborted" };
      if (target === null || typeof target.summary !== "string")
        return { kind: "refused", reason: "target_unreadable" };
      let observationMatches = false;
      try {
        observationMatches = sameObservation(
          captured.toolName,
          observed,
          target,
        );
      } catch {
        observationMatches = false;
      }
      if (!observationMatches)
        return { kind: "refused", reason: "target_changed" };
      if (
        !hasVersionedTarget(captured, target) ||
        !hasExpectedTarget(captured, target)
      )
        return { kind: "refused", reason: "version_missing" };
      if (!modelVersionMatches(captured, target))
        return { kind: "refused", reason: "model_version_mismatch" };
      if (summaryBytes(target.summary) > 64 * 1024)
        return { kind: "refused", reason: "request_too_large" };

      release = dependencies.acquireWait(captured);
      if (release === null)
        return { kind: "refused", reason: "too_many_approvals" };
      let card: AgentApprovalCard | undefined;
      let shownFields: readonly string[] | null | undefined;
      if (dependencies.buildCard) {
        try {
          const result = dependencies.buildCard(
            captured.toolName,
            captured.modelInput,
            cardFacts ?? { refLabels: new Map() },
          );
          if (result.kind === "refused")
            return { kind: "refused", reason: result.reason };
          card = cloneFrozenJson(result.card);
          if (captured.toolName === "update_event")
            shownFields = agentApprovalCardFieldNames(card);
        } catch {
          return { kind: "refused", reason: "input_unsupported" };
        }
      }
      // 参加者の hash が無い承認は、カードを作る部品の有無に関係なく開かない。
      if (lacksParticipantsBasis(captured.toolName, target))
        return { kind: "refused", reason: "input_unsupported" };

      try {
        await dependencies.port.updateToolCall(
          input.run.runId,
          {
            executionId: captured.executionId,
            toolCallId: captured.toolCallId,
          },
          {
            capabilityState: "awaiting_approval",
          },
        );
      } catch {
        return { kind: "refused", reason: "port_failed" };
      }
      if (input.signal.aborted) return { kind: "aborted" };
      let interactionId: string;
      try {
        interactionId = dependencies.newId();
      } catch {
        return { kind: "refused", reason: "port_failed" };
      }
      if (
        typeof interactionId !== "string" ||
        interactionId.length === 0 ||
        liveByInteraction.has(interactionId)
      ) {
        return { kind: "refused", reason: "port_failed" };
      }
      let opened: AgentRunState & { readonly interactionVersion: number };
      try {
        opened = await transact(input.run, input.signal, (expectedVersion) =>
          dependencies.port.openApproval({
            runId: input.run.runId,
            expectedVersion,
            interactionId,
            executionId: captured.executionId,
            toolCallId: captured.toolCallId,
            toolName: captured.toolName,
            argsDigest: digest!,
            request: target!.summary,
            targetBasis: target!.basis,
            ...(captured.detached && { detached: captured.detached }),
          }),
        );
      } catch {
        return input.signal.aborted
          ? { kind: "aborted" }
          : { kind: "refused", reason: "port_failed" };
      }
      if (input.signal.aborted) return { kind: "aborted" };

      const { live } = startWait(
        captured,
        target,
        interactionId,
        opened.interactionVersion,
        card,
        release,
      );
      release = undefined;
      return await completeWait(captured, live, target, digest, shownFields);
    } finally {
      release?.(false);
      activeRequests.delete(key);
    }
  }

  async function reopen(
    input: AgentApprovalReopenRequest,
  ): Promise<AgentApprovalReopenResult<TGrant>> {
    const unavailable = { kind: "unavailable" } as const;
    if (
      input.signal.aborted ||
      liveByInteraction.has(input.interaction.interactionId)
    )
      return unavailable;
    const checked = checkAgentApprovalResume(
      input.interaction,
      input.ledgerEntry,
    );
    if (checked.kind === "unavailable") return checked;

    let release: ((counted: boolean) => void) | null | undefined;
    try {
      const {
        interactionId,
        interactionVersion,
        savedBasis,
        modelInput,
        executionId,
        chatMessageId,
        toolCallId,
        toolName,
      } = checked;
      const basis = cloneFrozenJson(savedBasis);
      const digest = input.interaction.argsDigest;
      const captured: AgentApprovalRequest = Object.freeze({
        senderId: input.senderId,
        projectId: input.projectId,
        executionId,
        chatMessageId,
        toolCallId,
        toolName,
        model: input.ledgerEntry.model,
        modelInput: cloneFrozenJson(modelInput),
        observed: null,
        run: input.run,
        signal: input.signal,
      });

      if (!(await policyAllowed(captured)) || captured.signal.aborted)
        return unavailable;
      const resolved = await dependencies.readTarget(captured);
      if (captured.signal.aborted || resolved === null) return unavailable;
      // JSON 複製では Map の中身が失われる。
      const cardFacts = resolved.cardFacts;
      const target = snapshotObservation(resolved);
      if (lacksParticipantsBasis(toolName, target)) return unavailable;
      release = dependencies.acquireWait(captured);
      if (release === null)
        return { kind: "refused", reason: "too_many_approvals" };
      if (!sameBasis(basis, target.basis)) {
        if (
          dependencies.isOwnerLive?.() === false ||
          liveByInteraction.has(interactionId)
        )
          return unavailable;
        const result = await markFailed(
          captured,
          interactionId,
          interactionVersion,
          "superseded",
        );
        return result === "accepted" ? { kind: "superseded" } : unavailable;
      }
      if (
        typeof target.summary !== "string" ||
        summaryBytes(target.summary) > 64 * 1024 ||
        !hasVersionedTarget(captured, target) ||
        !hasExpectedTarget(captured, target) ||
        !modelVersionMatches(captured, target)
      ) {
        return unavailable;
      }

      const result = dependencies.buildCard?.(
        toolName,
        captured.modelInput,
        cardFacts ?? { refLabels: new Map() },
      );
      if (result?.kind !== "card") return unavailable;
      const card = cloneFrozenJson(result.card);
      const shownFields =
        toolName === "update_event"
          ? agentApprovalCardFieldNames(card)
          : undefined;
      // Another reopen can register during the policy or target read.
      if (
        dependencies.isOwnerLive?.() === false ||
        captured.signal.aborted ||
        liveByInteraction.has(interactionId)
      )
        return unavailable;
      const { live, started } = startWait(
        captured,
        target,
        interactionId,
        interactionVersion,
        card,
        release,
      );
      release = undefined;
      if (!started || captured.signal.aborted) return unavailable;

      let expiresAt: string;
      try {
        expiresAt = new Date(live.expiresAtMs!).toISOString();
      } catch {
        live.settle({ kind: "notification_failed" });
        return unavailable;
      }
      return {
        kind: "opened",
        expiresAt,
        completion: completeWait(captured, live, target, digest, shownFields),
      };
    } catch {
      return unavailable;
    } finally {
      release?.(false);
    }
  }

  function getAwaiting(
    query: AgentApprovalGetRequest & { readonly senderId: number },
  ): Extract<AgentApprovalGetResult, { kind: "awaiting" }> | null {
    const waits =
      "interactionId" in query
        ? [liveByInteraction.get(query.interactionId)]
        : liveByInteraction.values();
    let match: LiveWait | undefined;
    for (const live of waits) {
      if (
        !live?.isPending() ||
        live.info.senderId !== query.senderId ||
        live.info.projectId !== query.projectId ||
        (!("interactionId" in query) &&
          (live.info.executionId !== query.executionId ||
            live.info.toolCallId !== query.toolCallId))
      ) {
        continue;
      }
      if (match) return null;
      match = live;
    }
    if (!match?.card || match.expiresAtMs === undefined) return null;
    // タイマーが遅れて未発火でも、期限後にカードは返さない。
    if ((dependencies.now?.() ?? Date.now()) >= match.expiresAtMs) return null;
    const { interactionId, executionId, chatMessageId, toolCallId } =
      match.info;
    return {
      kind: "awaiting",
      interactionId,
      executionId,
      chatMessageId,
      toolCallId,
      expiresAt: new Date(match.expiresAtMs).toISOString(),
      card: match.card,
    };
  }

  function resolve(input: {
    readonly interactionId: string;
    readonly senderId: number;
    readonly projectId: string;
    readonly decision: ApprovalResolution;
  }): "accepted" | "unknown" | "mismatch" {
    if (input.decision !== "approved" && input.decision !== "rejected")
      return "unknown";
    const live = liveByInteraction.get(input.interactionId);
    if (!live) return "unknown";
    if (
      input.senderId !== live.info.senderId ||
      input.projectId !== live.info.projectId
    ) {
      return "mismatch";
    }
    // タイマーが遅れて未発火でも、期限後の回答は受け付けず時間切れにする。
    const acceptedAtMs = dependencies.now?.() ?? Date.now();
    if (live.expiresAtMs !== undefined && acceptedAtMs >= live.expiresAtMs) {
      live.settle({ kind: "timeout" });
      return "unknown";
    }
    return live.settle({
      kind: "answer",
      decision: input.decision,
      acceptedAtMs,
    })
      ? "accepted"
      : "unknown";
  }

  async function recordExecution(
    runId: string,
    executionId: string,
    toolCallId: string,
    executionState: Extract<AgentRunExecutionState, "committed" | "failed">,
  ): Promise<void> {
    const watch = capabilityWatches.get(
      `${runId}\0${executionId}\0${toolCallId}`,
    );
    if (executionState === "failed") watch?.revoke();
    else watch?.cleanup();
    await dependencies.port.updateToolCall(
      runId,
      { executionId, toolCallId },
      {
        capabilityState: "consumed",
        executionState,
      },
    );
  }

  return { request, reopen, resolve, getAwaiting, recordExecution };
}
