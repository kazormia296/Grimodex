import { isBoundedId } from "../shared/agentRunLifecycleWire.js";
import {
  AGENT_RUN_RESUME_COMMANDS,
  INTERRUPTED_PENDING_KINDS,
  isAgentRunReadRecord as isRecord,
  isAgentRunReadVersion as isVersion,
  isAgentRunReadWord as isWord,
  projectInterruptedMessageRef,
  projectInterruptedUserMessage,
  type AgentRunInterruptedStatus,
  type AgentRunResumeRequests,
  type AgentRunResumeResponses,
  type InterruptedMessageRef,
  type InterruptedReason,
  type InterruptedUserMessage,
} from "../shared/agentRunResumeWire.js";
import {
  AGENT_RUN_INTERRUPT_REASONS,
  AGENT_RUN_NOT_RESUMABLE_REASONS,
  AGENT_RUN_RESUME_BLOCK_REASONS,
  AGENT_RUN_STATUSES,
  parseAgentRunErrorCode,
} from "../shared/agentRunTypes.js";
import { hasAgentRunCheckpointV1State } from "./agentRunCheckpoint.js";
import { AGENT_RUN_TAKEOVER_STALE_SECS } from "./agentRunHeartbeat.js";
import {
  admitsCaller,
  type AgentRunLifecycle,
  type CallerGate,
} from "./agentRunLifecycleRoute.js";
import type { MastraAgentTurnInvokeContext } from "./mastraAgentTurnGate.js";
import { getWindow } from "./windows.js";
import { raceDeadline, TIMED_OUT } from "./workspaceSwitchOutcome.js";

const { interruptedStatus, interruptedContent } = AGENT_RUN_RESUME_COMMANDS;
type Scope = AgentRunResumeRequests[typeof interruptedStatus];
type Target = AgentRunResumeRequests[typeof interruptedContent];
type Status = AgentRunResumeResponses[typeof interruptedStatus];
type Content = AgentRunResumeResponses[typeof interruptedContent];
type Context = () => MastraAgentTurnInvokeContext;
type ReadScope = ReturnType<
  NonNullable<AgentRunLifecycle["recorder"]["openInterruptedRead"]>
>;
const READ_DEADLINE_MS = 5_000;

const TERMINAL_REASONS = {
  completed: [
    "completed",
    "limit_tokens",
    "output_truncated",
    "context_window_exceeded",
  ],
  failed: ["provider_error", "record_failed", "timeout"],
  cancelled: [
    "user_stop",
    "policy_revoked",
    "license_restricted",
    "permission_denied",
    "authority_lost",
    "resume_unsupported",
  ],
  discarded: ["discarded_by_author", "superseded_by_new_turn"],
} as const;

class ReadFailure extends Error {
  constructor(readonly status: "refused" | "conflict" | "unavailable") {
    super(status);
  }
}

function unavailable(): never {
  throw new ReadFailure("unavailable");
}

function failureValue(error: unknown, content: boolean) {
  if (error instanceof ReadFailure) return { status: error.status };
  if (
    content &&
    isWord(
      [
        "AGENT_RUN_NOT_FOUND",
        "AGENT_RUN_TERMINAL",
        "AGENT_RUN_VERSION_OR_STATUS_MISMATCH",
        "AGENT_RUN_OWNER_MISMATCH",
      ],
      nativeErrorCode(error),
    )
  )
    return { status: "conflict" } as const;
  return { status: "unavailable" } as const;
}

function nativeErrorCode(error: unknown) {
  // 自由文に紛れた語を Native の判定に使わない。
  try {
    const code =
      error instanceof Error &&
      /^AGENT_RUN_[A-Z0-9_]+\b/u.exec(error.message)?.[0];
    return parseAgentRunErrorCode(code);
  } catch {
    return null;
  }
}

function terminal(status: string): status is keyof typeof TERMINAL_REASONS {
  return Object.hasOwn(TERMINAL_REASONS, status);
}

function requireReference(row: unknown, request: Scope) {
  if (
    !isRecord(row) ||
    !isBoundedId(row.runId) ||
    !isVersion(row.version) ||
    !isBoundedId(row.projectId) ||
    !isBoundedId(row.chatSessionId) ||
    !isWord(AGENT_RUN_STATUSES, row.status)
  )
    return unavailable();
  // Native は Run の作成時に会話がプロジェクトに属することを検査する。
  if (
    row.projectId !== request.projectId ||
    row.chatSessionId !== request.chatSessionId
  )
    throw new ReadFailure("refused");
  return { runId: row.runId, version: row.version, status: row.status };
}

function parseRunView(row: unknown, request: Scope) {
  const ref = requireReference(row, request);
  if (!isRecord(row)) return unavailable();
  const {
    route,
    mastraMemoryTurn,
    turnId,
    ownedByCaller,
    originUserMessageId,
    originAssistantMessageId,
    resumable,
    terminalReason,
    notResumableReason,
    interruptReason,
    resumeBlockDetail,
    finalizingTargetStatus,
    finalizingTargetReason,
    checkpointBytes,
    checkpointStep,
    ledgerEntryCount,
    pending,
  } = row;
  if (
    !isWord(["legacy", "mastra"], route) ||
    typeof mastraMemoryTurn !== "boolean" ||
    (mastraMemoryTurn && route !== "mastra") ||
    !isBoundedId(turnId) ||
    typeof ownedByCaller !== "boolean" ||
    !isBoundedId(originUserMessageId) ||
    // W0 で作る Run は必ず assistant の元 ID を持つ。
    !isBoundedId(originAssistantMessageId) ||
    typeof resumable !== "boolean" ||
    (notResumableReason !== null &&
      !isWord(AGENT_RUN_NOT_RESUMABLE_REASONS, notResumableReason)) ||
    resumable !== (notResumableReason === null) ||
    (interruptReason !== null &&
      !isWord(AGENT_RUN_INTERRUPT_REASONS, interruptReason)) ||
    (resumeBlockDetail !== null &&
      !isWord(AGENT_RUN_RESUME_BLOCK_REASONS, resumeBlockDetail)) ||
    !isVersion(checkpointBytes) ||
    !isVersion(checkpointStep) ||
    !isVersion(ledgerEntryCount)
  )
    return unavailable();

  if (
    terminal(ref.status)
      ? !isWord(TERMINAL_REASONS[ref.status], terminalReason)
      : terminalReason !== null
  )
    return unavailable();
  if (
    finalizingTargetStatus === null
      ? finalizingTargetReason !== null || ref.status === "finalizing"
      : typeof finalizingTargetStatus !== "string" ||
        !terminal(finalizingTargetStatus) ||
        finalizingTargetStatus === "discarded" ||
        !isWord(
          TERMINAL_REASONS[finalizingTargetStatus],
          finalizingTargetReason,
        )
  )
    return unavailable();

  const waitingFor =
    pending === null
      ? null
      : isRecord(pending) &&
          isBoundedId(pending.interactionId) &&
          isVersion(pending.version) &&
          isWord(INTERRUPTED_PENDING_KINDS, pending.kind)
        ? pending.kind
        : unavailable();

  if (
    !terminal(ref.status) &&
    (checkpointStep === 0) !== (checkpointBytes === 0)
  )
    return unavailable();
  if (
    (ref.status === "waiting_user" && waitingFor !== "user_question") ||
    (ref.status === "waiting_approval" && waitingFor !== "approval") ||
    (ref.status === "running" && waitingFor !== null)
  )
    return unavailable();

  return {
    ...ref,
    route,
    turnId,
    ownedByCaller,
    originUserMessageId,
    originAssistantMessageId,
    resumable,
    notResumableReason,
    interruptReason,
    resumeBlockDetail,
    finalizingTargetStatus,
    finalizingTargetReason,
    checkpointBytes,
    checkpointStep,
    ledgerEntryCount,
    waitingFor,
    pendingId: isRecord(pending) ? pending.interactionId : null,
    pendingVersion: isRecord(pending) ? pending.version : null,
  };
}

type RunView = ReturnType<typeof parseRunView>;

function projectOrigin(value: unknown, row: RunView) {
  if (!isRecord(value)) return;
  const user = projectInterruptedUserMessage(value.user);
  const assistant = projectInterruptedMessageRef(value.assistant);
  if (
    user?.id !== row.originUserMessageId ||
    assistant?.id !== row.originAssistantMessageId
  )
    return;
  return { user, assistant };
}

function fixed(
  code: Extract<InterruptedReason, { kind: "fixed" }>["code"],
): InterruptedReason {
  return { kind: "fixed", code };
}

type Plan =
  | { next: "discard"; user: InterruptedUserMessage | null }
  | {
      next: "finish_replay";
      user: InterruptedUserMessage | null;
      stoppedAssistant: InterruptedMessageRef;
    };
type Classification = {
  phase: AgentRunInterruptedStatus["phase"];
  reason: InterruptedReason | null;
  userMessageComplete: boolean | null;
  plan: Plan | null;
};

function readyRead(
  command: typeof interruptedStatus | typeof interruptedContent,
  request: Scope,
  lifecycle: AgentRunLifecycle,
  getContext: Context,
  gate: CallerGate | undefined,
) {
  let context: MastraAgentTurnInvokeContext;
  try {
    context = getContext();
  } catch {
    throw new ReadFailure("refused");
  }
  const checkCaller = () => {
    if (
      getWindow("main") !== context.win ||
      !admitsCaller(command, context, gate) ||
      !lifecycle.workspaceMatches(request.expectedWorkspacePath)
    )
      throw new ReadFailure("refused");
  };
  checkCaller();
  const binding = lifecycle.switching?.currentBindingToken();
  const port = lifecycle.recorder.openInterruptedRead?.();
  if (typeof binding !== "string" || binding.trim() === "" || !port)
    return unavailable();
  const deadlineAt =
    performance.now() + (lifecycle.deadlineMs ?? READ_DEADLINE_MS);

  const check = () => {
    checkCaller();
    if (
      !port.isCurrent() ||
      binding !== lifecycle.switching?.currentBindingToken()
    )
      throw new ReadFailure("refused");
    if (performance.now() >= deadlineAt) return unavailable();
  };
  const read = async (start: () => Promise<string>): Promise<unknown> => {
    check();
    try {
      const raw = await raceDeadline(start(), deadlineAt - performance.now());
      check();
      if (raw === TIMED_OUT || typeof raw !== "string") return unavailable();
      return JSON.parse(raw) as unknown;
    } catch (error) {
      check();
      throw error;
    }
  };
  const native = (method: Parameters<ReadScope["read"]>[0], payload: unknown) =>
    read(() => port.read(method, payload));
  const readView = async (runId: string) => {
    const row = await native("agentRunGetRunView", { runId });
    if (row === null) throw new ReadFailure("conflict");
    const view = parseRunView(row, request);
    if (view.runId !== runId) return unavailable();
    return view;
  };
  return { port, check, native, readView };
}

type Reader = ReturnType<typeof readyRead>;

async function readPersistence(reader: Reader, request: Scope, row: RunView) {
  const {
    originUserMessageId: userMessageId,
    originAssistantMessageId: assistantMessageId,
  } = row;
  const { projectId, chatSessionId } = request;

  const result = await reader.native("agentRunReadTurnPersistence", {
    projectId,
    chatSessionId,
    userMessageId,
    assistantMessageId,
  });
  if (
    !isRecord(result) ||
    typeof result.userMessageComplete !== "boolean" ||
    typeof result.assistantMessageComplete !== "boolean" ||
    typeof result.assistantContentPresent !== "boolean" ||
    (result.assistantContentPresent && !result.assistantMessageComplete)
  )
    return unavailable();
  return {
    userMessageComplete: result.userMessageComplete,
    assistantMessageComplete: result.assistantMessageComplete,
    assistantContentPresent: result.assistantContentPresent,
  };
}

async function readInterruptedOrigin(reader: Reader, row: RunView) {
  if (row.checkpointStep === 0)
    return { missing: "checkpoint_missing" } as const;

  let result: unknown;
  try {
    result = await reader.native("agentRunReadResumeState", {
      runId: row.runId,
    });
  } catch (error) {
    // Native が破損を返すと、台帳だけの破損でも依頼文を保存せずに破棄できる。
    if (nativeErrorCode(error) === "AGENT_RUN_CHECKPOINT_INVALID")
      return { missing: "checkpoint_invalid" } as const;
    throw error;
  }
  if (
    !isRecord(result) ||
    result.runId !== row.runId ||
    !isVersion(result.version) ||
    !isWord(AGENT_RUN_STATUSES, result.status) ||
    typeof result.ownedByCaller !== "boolean"
  )
    return unavailable();
  if (result.version !== row.version || result.status !== row.status)
    throw new ReadFailure("conflict");
  if (
    result.ownedByCaller !== row.ownedByCaller ||
    result.checkpointStep !== row.checkpointStep ||
    typeof result.checkpointDigest !== "string" ||
    !result.checkpointDigest ||
    !Array.isArray(result.ledger) ||
    result.ledger.length !== row.ledgerEntryCount ||
    !isRecord(result.checkpoint)
  )
    return unavailable();
  const { checkpoint } = result;
  if (checkpoint.v !== 1) {
    if (isVersion(checkpoint.v)) return unavailable();
    return { missing: "checkpoint_invalid" } as const;
  }
  if (checkpoint.route !== "legacy") {
    if (typeof checkpoint.route === "string" && checkpoint.route !== "mastra")
      return unavailable();
    return { missing: "checkpoint_invalid" } as const;
  }
  const origin = projectOrigin(checkpoint.origin, row);
  if (!origin) return { missing: "checkpoint_invalid" } as const;
  if (
    (checkpoint.phase === "question" && row.waitingFor === "approval") ||
    (checkpoint.phase === "approval" && row.waitingFor === "user_question")
  )
    return unavailable();
  if (!hasAgentRunCheckpointV1State(checkpoint, origin))
    return { origin, missing: "checkpoint_invalid" } as const;
  return {
    origin,
    beforeResponse:
      checkpoint.phase === "awaiting_response" &&
      checkpoint.conversation.length === 0 &&
      checkpoint.question === null &&
      result.ledger.length === 0 &&
      row.waitingFor === null,
  } as const;
}

const waitingForRecovery: Classification = {
  phase: "waiting_for_recovery",
  reason: fixed("waiting_for_recovery"),
  userMessageComplete: null,
  plan: null,
};

async function classify(
  reader: Reader,
  request: Scope,
  row: RunView,
): Promise<Classification | undefined> {
  if (terminal(row.status) || row.route !== "legacy") return;
  if (row.status !== "interrupted") {
    const needsStopReplay = reader.port.needsStopReplay(row.runId, row.version);
    if (
      row.ownedByCaller &&
      !needsStopReplay &&
      reader.port.isDriving(row.runId, request.chatSessionId, row.turnId)
    )
      return;
    if (
      row.status !== "finalizing" ||
      row.finalizingTargetStatus !== "cancelled" ||
      row.finalizingTargetReason !== "user_stop" ||
      !needsStopReplay
    )
      return waitingForRecovery;

    const evidence = await readPersistence(reader, request, row);
    let result: unknown;
    try {
      result = await reader.native("agentRunReadFinalizingOrigin", {
        runId: row.runId,
        minActivityAgeSecs: AGENT_RUN_TAKEOVER_STALE_SECS,
      });
    } catch (error) {
      if (
        isWord(
          ["AGENT_RUN_OWNER_LOCK_BUSY", "AGENT_RUN_ACTIVITY_TOO_RECENT"],
          nativeErrorCode(error),
        )
      )
        return {
          ...waitingForRecovery,
          userMessageComplete: evidence.userMessageComplete,
        };
      throw error;
    }
    if (
      !isRecord(result) ||
      result.runId !== row.runId ||
      !isVersion(result.version)
    )
      return unavailable();
    if (result.version !== row.version) throw new ReadFailure("conflict");
    const origin = projectOrigin(result.origin, row);
    if (!origin || row.checkpointStep === 0) return unavailable();

    return {
      phase: "waiting_for_save_replay",
      reason: null,
      userMessageComplete: evidence.userMessageComplete,
      plan: {
        next: "finish_replay",
        user: evidence.userMessageComplete ? null : origin.user,
        // 停止行の元 ID と時刻を指定する。再保存の要否は保存側が照合する。
        stoppedAssistant: origin.assistant,
      },
    };
  }

  const evidence = await readPersistence(reader, request, row);
  const { userMessageComplete, assistantContentPresent } = evidence;
  const discard = (
    phase: Classification["phase"],
    reason: InterruptedReason | null,
    user: InterruptedUserMessage | null,
  ): Classification => ({
    phase,
    reason,
    userMessageComplete,
    plan: { next: "discard", user },
  });

  if (row.notResumableReason === "restored_from_copy")
    return discard(
      "not_resumable",
      { kind: "not_resumable", code: row.notResumableReason },
      null,
    );

  const checkpoint = await readInterruptedOrigin(reader, row);
  const user = checkpoint.origin?.user ?? null;
  const interrupted = row.interruptReason
    ? ({ kind: "interrupt", code: row.interruptReason } as const)
    : null;

  if (assistantContentPresent)
    return discard("saved_pending_discard", interrupted, user);
  if (row.finalizingTargetStatus !== null)
    return discard("interrupted_during_save", interrupted, user);
  if (row.notResumableReason)
    return discard(
      "not_resumable",
      { kind: "not_resumable", code: row.notResumableReason },
      user,
    );
  if (checkpoint.missing)
    return discard("not_resumable", fixed(checkpoint.missing), user);
  if (row.resumeBlockDetail)
    return discard(
      "blocked",
      { kind: "blocked", code: row.resumeBlockDetail },
      user,
    );
  return discard(
    checkpoint.beforeResponse ? "resumable" : "not_resumable",
    interrupted,
    user,
  );
}

async function checkUnchanged(reader: Reader, row: RunView) {
  const current = await reader.readView(row.runId);
  if (current.version !== row.version || current.status !== row.status)
    throw new ReadFailure("conflict");
  // checkpoint・門・台帳の更新は Run の版を進めない場合がある。
  if (JSON.stringify(current) !== JSON.stringify(row)) return unavailable();
  reader.check();
}

export async function readInterruptedStatus(
  request: Scope,
  lifecycle: AgentRunLifecycle,
  getContext: Context,
  gate: CallerGate | undefined,
): Promise<Status> {
  try {
    const reader = readyRead(
      interruptedStatus,
      request,
      lifecycle,
      getContext,
      gate,
    );
    const discovered = await reader.native("agentRunGetUnfinishedForSession", {
      chatSessionId: request.chatSessionId,
    });
    reader.check();
    if (discovered === null) return { status: "none" };
    const ref = requireReference(discovered, request);
    if (terminal(ref.status)) return { status: "none" };
    const row = await reader.readView(ref.runId);
    if (row.version !== ref.version || row.status !== ref.status)
      return unavailable();
    const state = await classify(reader, request, row);
    if (!state) {
      reader.check();
      return { status: "none" };
    }
    const userMessageComplete =
      state.userMessageComplete ??
      (await readPersistence(reader, request, row)).userMessageComplete;
    await checkUnchanged(reader, row);
    reader.check();
    if (terminal(row.status)) return unavailable();
    return {
      status: "found",
      runId: row.runId,
      version: row.version,
      runStatus: row.status,
      phase: state.phase,
      waitingFor: row.waitingFor,
      resumable: state.phase === "resumable",
      contentAvailable: state.plan?.user != null,
      savedPendingDiscard: state.phase === "saved_pending_discard",
      userMessageComplete,
      reason: state.reason,
    };
  } catch (error) {
    const failure = failureValue(error, false);
    return failure.status === "conflict" ? { status: "unavailable" } : failure;
  }
}

export async function readInterruptedContent(
  request: Target,
  lifecycle: AgentRunLifecycle,
  getContext: Context,
  gate: CallerGate | undefined,
): Promise<Content> {
  try {
    const reader = readyRead(
      interruptedContent,
      request,
      lifecycle,
      getContext,
      gate,
    );
    const row = await reader.readView(request.runId);
    if (row.version !== request.expectedVersion) return { status: "conflict" };
    const state = await classify(reader, request, row);
    await checkUnchanged(reader, row);
    reader.check();
    if (!state) return { status: "conflict" };
    if (!state.plan)
      return {
        status: "conflict",
        reason: { kind: "fixed", code: "waiting_for_recovery" },
      };
    const { plan } = state;
    const message =
      plan.user === null
        ? ({ scope: "none", userMessage: null } as const)
        : ({ scope: "user_only", userMessage: plan.user } as const);
    return plan.next === "discard"
      ? { status: "found", next: "discard", assistantMessage: null, ...message }
      : {
          status: "found",
          next: "finish_replay",
          assistantMessage: null,
          stoppedAssistant: plan.stoppedAssistant,
          ...message,
        };
  } catch (error) {
    return failureValue(error, true);
  }
}
