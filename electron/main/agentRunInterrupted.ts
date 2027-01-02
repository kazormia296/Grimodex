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
import type { NapiBackendLike } from "../shared/ipcContract.js";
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

const { interruptedStatus, interruptedContent, closeAfterPreserve, resume } =
  AGENT_RUN_RESUME_COMMANDS;
type Scope = AgentRunResumeRequests[typeof interruptedStatus];
type Target = AgentRunResumeRequests[typeof interruptedContent];
type Status = AgentRunResumeResponses[typeof interruptedStatus];
type Content = AgentRunResumeResponses[typeof interruptedContent];
type Close = AgentRunResumeResponses[typeof closeAfterPreserve];
type Context = () => MastraAgentTurnInvokeContext;
type RunScope = ReturnType<
  NonNullable<AgentRunLifecycle["recorder"]["openInterruptedRun"]>
>;
const READ_DEADLINE_MS = 5_000;
// 暫定・旗の前に確定。
const RECOVERY_RETRY_INTERVAL_MS = 5 * 60_000;

type Recovery = ReturnType<AgentRunLifecycle["recorder"]["recoverWorkspace"]>;
const recoveryRetries = new WeakMap<
  AgentRunLifecycle,
  {
    binding: string;
    startedAt: number;
    startedWall: number;
    pending?: Recovery;
  }
>();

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

export class ReadFailure extends Error {
  constructor(readonly status: "refused" | "conflict" | "unavailable") {
    super(status);
  }
}

export function unavailable(): never {
  throw new ReadFailure("unavailable");
}

export function failureValue(error: unknown, content: boolean) {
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

export function nativeErrorCode(error: unknown) {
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

function isRecoveryBlocked(code: unknown) {
  return isWord(
    ["AGENT_RUN_OWNER_LOCK_BUSY", "AGENT_RUN_ACTIVITY_TOO_RECENT"],
    code,
  );
}

function terminal(status: string): status is keyof typeof TERMINAL_REASONS {
  return Object.hasOwn(TERMINAL_REASONS, status);
}

function requireReference(
  row: unknown,
  request: Scope,
  onMatchedReference?: (reference: { runId: string; version: number }) => void,
) {
  if (
    !isRecord(row) ||
    !isBoundedId(row.runId) ||
    !isVersion(row.version) ||
    !isBoundedId(row.projectId) ||
    !isBoundedId(row.chatSessionId)
  )
    return unavailable();
  // Native は Run の作成時に会話がプロジェクトに属することを検査する。
  if (
    row.projectId !== request.projectId ||
    row.chatSessionId !== request.chatSessionId
  )
    throw new ReadFailure("refused");
  onMatchedReference?.({ runId: row.runId, version: row.version });
  if (!isWord(AGENT_RUN_STATUSES, row.status)) return unavailable();
  return {
    runId: row.runId,
    projectId: row.projectId,
    chatSessionId: row.chatSessionId,
    version: row.version,
    status: row.status,
  };
}

async function currentReference(reader: Reader, request: Scope) {
  const discovered = await reader.native("agentRunGetUnfinishedForSession", {
    chatSessionId: request.chatSessionId,
  });
  if (discovered === null) return;
  return requireReference(discovered, request);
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
    !(route === "mastra" && ref.status === "interrupted") &&
    (checkpointStep === 0) !== (checkpointBytes === 0)
  )
    return unavailable();
  if (
    (ref.status === "waiting_user" && waitingFor !== "user_question") ||
    (ref.status === "waiting_approval" && waitingFor !== "approval") ||
    (ref.status === "running" &&
      waitingFor !== null &&
      waitingFor !== "approval")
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

export type RunView = ReturnType<typeof parseRunView>;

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

type PartialBackend = Pick<
  NapiBackendLike,
  "dbExecute" | "agentRunReadInteractions"
>;
type PartialCandidate = Extract<
  Awaited<ReturnType<typeof readInterruptedOrigin>>,
  { checkpoint: unknown }
>;

type Plan =
  | {
      next: "discard";
      user: InterruptedUserMessage | null;
      // 部分保存の assistant 行の参照。無ければ null（DR-A3R-12）。
      assistant: InterruptedMessageRef | null;
      candidate?: PartialCandidate;
    }
  | {
      next: "finish_replay";
      user: InterruptedUserMessage | null;
      stoppedAssistant: InterruptedMessageRef;
    };

function preservationContent({ user }: Plan) {
  return user === null
    ? ({ scope: "none", userMessage: null } as const)
    : ({ scope: "user_only", userMessage: user } as const);
}

type Classification = {
  phase: AgentRunInterruptedStatus["phase"];
  resumeKind?: NonNullable<AgentRunInterruptedStatus["resumeKind"]>;
  reason: InterruptedReason | null;
  userMessageComplete: boolean | null;
  plan: Plan | "unavailable" | null;
  recoveryBlocked?: true;
};

type ResumeChecks = {
  canResumeBatch(
    reader: Reader,
    scope: Scope,
    row: RunView,
  ): Promise<boolean | "injection_awaiting">;
  hasResponseAudit(
    reader: Reader,
    scope: Scope,
    row: RunView,
  ): Promise<boolean>;
};

export function timedRunReader(
  checkCurrent: () => void,
  deadlineAt = performance.now() + READ_DEADLINE_MS,
) {
  const check = () => {
    checkCurrent();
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
  return { check, read };
}

export function readyRead<T extends MastraAgentTurnInvokeContext>(
  command:
    | typeof interruptedStatus
    | typeof interruptedContent
    | typeof closeAfterPreserve
    | typeof resume,
  request: Scope,
  lifecycle: AgentRunLifecycle,
  getContext: () => T,
  gate: CallerGate | undefined,
) {
  let context: T;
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
  const port = lifecycle.recorder.openInterruptedRun?.();
  if (typeof binding !== "string" || binding.trim() === "" || !port)
    return unavailable();
  const deadlineAt =
    performance.now() + (lifecycle.deadlineMs ?? READ_DEADLINE_MS);

  const sameWorkspace = () =>
    lifecycle.workspaceMatches(request.expectedWorkspacePath) &&
    binding === lifecycle.switching?.currentBindingToken();
  const checkBinding = () => {
    checkCaller();
    if (binding !== lifecycle.switching?.currentBindingToken())
      throw new ReadFailure("refused");
  };
  const checkCurrent = () => {
    checkBinding();
    if (command === closeAfterPreserve || command === resume)
      port.assertCloseAdmission();
    else if (!port.isCurrent()) throw new ReadFailure("refused");
  };
  const { check, read } = timedRunReader(checkCurrent, deadlineAt);
  const native = (method: Parameters<RunScope["read"]>[0], payload: unknown) =>
    read(() => port.read(method, payload));
  const readView = async (runId: string, onReadFailure?: () => void) => {
    let row: unknown;
    try {
      row = await native("agentRunGetRunView", { runId });
    } catch (error) {
      onReadFailure?.();
      throw error;
    }
    if (row === null) throw new ReadFailure("conflict");
    const view = parseRunView(row, request);
    if (view.runId !== runId) return unavailable();
    // 状態照会を経ない再開でも、旧 owner の回答待ちを引き継がない。
    if (
      command === resume &&
      !view.ownedByCaller &&
      view.waitingFor === "approval"
    )
      return unavailable();
    return {
      view,
      raw: row,
      activityAt: isRecord(row) ? row.activityAt : undefined,
    };
  };
  const waitBeforeDeadline = async <T>(work: Promise<T>) => {
    const result = await raceDeadline(
      work,
      deadlineAt - performance.now(),
    ).finally(() => {
      if (performance.now() >= deadlineAt) unavailable();
    });
    if (result === TIMED_OUT) return unavailable();
    return result;
  };
  return {
    port,
    context,
    binding,
    check,
    checkBinding,
    sameWorkspace,
    checkCurrent,
    native,
    read,
    readView,
    waitBeforeDeadline,
  };
}

export type Reader = ReturnType<typeof readyRead>;

export async function readPersistence(
  reader: Reader,
  request: Pick<Scope, "projectId" | "chatSessionId">,
  row: RunView,
  historyCut?: { historyCutMessageId: string; originUserCreatedAt?: string },
) {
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
    ...historyCut,
  });
  if (
    !isRecord(result) ||
    typeof result.userMessageComplete !== "boolean" ||
    typeof result.assistantMessageComplete !== "boolean" ||
    typeof result.assistantContentPresent !== "boolean" ||
    (result.assistantPartial !== undefined &&
      typeof result.assistantPartial !== "boolean") ||
    (result.assistantPartial && result.assistantMessageComplete) ||
    (result.assistantContentPresent &&
      !result.assistantMessageComplete &&
      !result.assistantPartial) ||
    (historyCut && typeof result.historyCutAllowed !== "boolean")
  )
    return unavailable();
  return {
    userMessageComplete: result.userMessageComplete,
    assistantMessageComplete: result.assistantMessageComplete,
    assistantContentPresent: result.assistantContentPresent,
    assistantPartial: result.assistantPartial ?? false,
    historyCutAllowed: result.historyCutAllowed === true,
  };
}

export function hasSavedAssistantMessage(
  saved: Awaited<ReturnType<typeof readPersistence>>,
) {
  return saved.assistantMessageComplete || saved.assistantPartial;
}

// 控えの起点を使わず、回の記録と会話の行だけで破棄の可否を判定する。
// Mastra の途中の控えは復元せず、回の起点を照合して scope=none で閉じる。
const unverifiedOrigin = {
  originUnavailable: true,
  missing: "checkpoint_invalid",
} as const;

export async function readInterruptedOrigin(reader: Reader, row: RunView) {
  if (row.checkpointStep === 0 && row.checkpointBytes === 0)
    return { missing: "checkpoint_missing" } as const;

  let result: unknown;
  try {
    result = await reader.native("agentRunReadResumeState", {
      runId: row.runId,
    });
  } catch (error) {
    // legacy の台帳が壊れていても、依頼文を確認できないまま消さない。
    if (nativeErrorCode(error) === "AGENT_RUN_CHECKPOINT_INVALID")
      return { ...unverifiedOrigin };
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
    !Array.isArray(result.ledger)
  )
    return unavailable();
  if (row.route === "mastra") {
    const origin = result.originOnly;
    if (
      row.status !== "interrupted" ||
      !isRecord(origin) ||
      origin.route !== row.route ||
      origin.projectId !== row.projectId ||
      origin.chatSessionId !== row.chatSessionId ||
      origin.turnId !== row.turnId ||
      origin.originUserMessageId !== row.originUserMessageId ||
      origin.originAssistantMessageId !== row.originAssistantMessageId ||
      result.checkpoint !== null ||
      result.checkpointDigest !== null ||
      result.ledger.length !== 0
    )
      return unavailable();
    return { missing: "checkpoint_missing" } as const;
  }
  if (
    typeof result.checkpointDigest !== "string" ||
    !result.checkpointDigest ||
    result.ledger.length !== row.ledgerEntryCount ||
    !isRecord(result.checkpoint)
  )
    return unavailable();
  const { checkpoint } = result;
  const ledger: readonly unknown[] = result.ledger;
  if (checkpoint.v !== 1) {
    if (isVersion(checkpoint.v)) return unavailable();
    return { ...unverifiedOrigin };
  }
  if (checkpoint.route !== "legacy") {
    if (typeof checkpoint.route === "string" && checkpoint.route !== "mastra")
      return unavailable();
    return { ...unverifiedOrigin };
  }
  const origin = projectOrigin(checkpoint.origin, row);
  if (!origin) return { ...unverifiedOrigin };
  if (
    (checkpoint.phase === "question" && row.waitingFor === "approval") ||
    (checkpoint.phase === "approval" && row.waitingFor === "user_question")
  )
    return unavailable();
  if (!hasAgentRunCheckpointV1State(checkpoint, origin))
    return { origin, missing: "checkpoint_invalid" } as const;
  return {
    origin,
    checkpoint,
    ledger,
    digest: result.checkpointDigest,
    beforeResponse:
      checkpoint.phase === "awaiting_response" &&
      checkpoint.conversation.length === 0 &&
      checkpoint.question === null &&
      ledger.length === 0 &&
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
  checks?: ResumeChecks,
): Promise<Classification | undefined> {
  if (
    terminal(row.status) ||
    (row.route !== "legacy" && row.route !== "mastra")
  )
    return;
  if (row.route === "mastra" && row.status !== "interrupted")
    return waitingForRecovery;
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
      if (isRecoveryBlocked(nativeErrorCode(error)))
        return {
          ...waitingForRecovery,
          userMessageComplete: evidence.userMessageComplete,
          recoveryBlocked: true,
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
  const { userMessageComplete, assistantContentPresent, assistantPartial } =
    evidence;
  const checkpoint =
    row.notResumableReason === "restored_from_copy"
      ? null
      : await readInterruptedOrigin(reader, row);
  const discard = (
    phase: Classification["phase"],
    reason: InterruptedReason | null,
    user: InterruptedUserMessage | null,
  ): Classification => ({
    phase,
    reason,
    userMessageComplete,
    plan:
      checkpoint && "originUnavailable" in checkpoint
        ? "unavailable"
        : {
            next: "discard",
            user,
            candidate:
              checkpoint?.checkpoint &&
              row.resumable &&
              !evidence.assistantMessageComplete &&
              !checkpoint.beforeResponse
                ? checkpoint
                : undefined,
            assistant: assistantPartial
              ? (checkpoint?.origin?.assistant ?? null)
              : null,
          },
  });

  if (!checkpoint)
    return discard(
      "not_resumable",
      { kind: "not_resumable", code: "restored_from_copy" },
      null,
    );

  const user = checkpoint.origin?.user ?? null;
  const interrupted = row.interruptReason
    ? ({ kind: "interrupt", code: row.interruptReason } as const)
    : null;

  if (assistantContentPresent && !assistantPartial)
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
  try {
    if (
      checkpoint.beforeResponse &&
      !hasSavedAssistantMessage(evidence) &&
      (!checks || !(await checks.hasResponseAudit(reader, request, row)))
    )
      return {
        ...discard("resumable", interrupted, user),
        resumeKind: "before_response",
      };
    if (row.ledgerEntryCount > 0 && checks) {
      const candidate = await checks.canResumeBatch(reader, request, row);
      if (candidate === "injection_awaiting")
        return discard("not_resumable", fixed(candidate), user);
      if (candidate)
        return {
          ...discard("resumable", interrupted, user),
          resumeKind: "batch_resume",
        };
    }
  } catch (error) {
    const { status } = failureValue(error, true);
    if (status === "refused") throw error;
    if (status === "conflict")
      throw error instanceof ReadFailure ? error : new ReadFailure(status);
    // unavailable は読めない候補と期限切れの両方に使われる。
    reader.check();
  }
  return discard("not_resumable", interrupted, user);
}

async function checkUnchanged(reader: Reader, row: RunView) {
  const { view: current } = await reader.readView(row.runId);
  if (current.version !== row.version || current.status !== row.status)
    throw new ReadFailure("conflict");
  // checkpoint・門・台帳の更新は Run の版を進めない場合がある。
  if (JSON.stringify(current) !== JSON.stringify(row)) return unavailable();
  reader.check();
}

async function discoverRun(
  reader: Reader,
  request: Scope,
  onReadFailure?: (reference: { runId: string; version: number }) => void,
) {
  const discovered = await reader.native("agentRunGetUnfinishedForSession", {
    chatSessionId: request.chatSessionId,
  });
  if (discovered === null) return;
  const ref = requireReference(discovered, request, onReadFailure);
  if (terminal(ref.status)) return;
  const run = await reader.readView(ref.runId);
  if (run.view.version !== ref.version || run.view.status !== ref.status)
    throw new ReadFailure("conflict");
  return run;
}

function canDiscardUnreadable(
  reader: Reader,
  row: RunView,
  state: Classification,
) {
  return (
    state.plan === "unavailable" &&
    state.userMessageComplete === true &&
    row.status === "interrupted" &&
    !row.ownedByCaller &&
    !reader.port.isDriving(row.runId, row.chatSessionId, row.turnId)
  );
}

function recoveryFloorAt(activityAt: unknown) {
  // SQLite の datetime('now') は UTC。書込み時の下限は Native が再検証する。
  return typeof activityAt === "string"
    ? Date.parse(activityAt.replace(" ", "T") + "Z") +
        AGENT_RUN_TAKEOVER_STALE_SECS * 1_000
    : NaN;
}

// 持ち主が別で承認待ちの回。承認の閉鎖は活動時刻の下限に依らず、読み直しで確かめる。
// 終了中の回は承認を閉じないので、下限どおりに回収を待つ（読むたびに回収を呼ばない）。
function pendingApproval(view: RunView) {
  return (
    view.waitingFor === "approval" &&
    !view.ownedByCaller &&
    view.status !== "finalizing"
  );
}

// 承認を閉じられなかった回は、続きを出さない。作者の破棄は残す（表示は既存の文言）。
export function withheldResume(status: Status): Status {
  if (status.status !== "found" || !status.resumable) return status;
  return {
    ...status,
    phase: "not_resumable",
    resumable: false,
    resumeKind: null,
    waitingFor: null,
    reason: null,
    ...(status.originRoute ? { contentAvailable: false } : {}),
  };
}

// 作者の破棄は活動時刻を問わない。回収の下限（30 分）は回収待ちの続けるだけに使う。
function canDiscardUnfinished(reader: Reader, row: RunView) {
  return (
    isWord(["running", "waiting_user", "waiting_approval"], row.status) &&
    !row.ownedByCaller &&
    !reader.port.isDriving(row.runId, row.chatSessionId, row.turnId)
  );
}

async function projectStatus(
  reader: Reader,
  request: Scope,
  row: RunView,
  checks?: ResumeChecks,
): Promise<Status> {
  const state = await classify(reader, request, row, checks);
  if (!state) {
    reader.check();
    return { status: "none" };
  }
  const userMessageComplete =
    state.userMessageComplete ??
    (await readPersistence(reader, request, row)).userMessageComplete;
  await checkUnchanged(reader, row);
  if (terminal(row.status)) return unavailable();
  const unreadable = state.plan === "unavailable";
  if (unreadable && !canDiscardUnreadable(reader, row, state))
    return { status: "unavailable", runId: row.runId, version: row.version };
  return {
    status: "found",
    ...(unreadable ? { canDiscardUnreadable: true } : {}),
    ...(userMessageComplete && canDiscardUnfinished(reader, row)
      ? { canDiscardUnfinished: true }
      : {}),
    runId: row.runId,
    version: row.version,
    runStatus: row.status,
    ...(row.route === "mastra" ? { originRoute: row.route } : {}),
    phase: state.phase,
    waitingFor: row.waitingFor,
    resumable: state.phase === "resumable",
    resumeKind: state.resumeKind ?? null,
    contentAvailable: state.plan !== "unavailable" && state.plan?.user != null,
    savedPendingDiscard: state.phase === "saved_pending_discard",
    userMessageComplete,
    reason: state.reason,
  };
}

function retryRecovery(
  lifecycle: AgentRunLifecycle,
  reader: Reader,
  floorAt: number,
  approval: boolean,
) {
  const { binding } = reader;
  const previous = recoveryRetries.get(lifecycle);
  const now = performance.now();
  const startedWall = Date.now();
  // 承認の閉鎖は活動時刻の下限に依らない（下限は、承認のない回収だけに使う）。
  if (!approval && !(floorAt <= startedWall)) return;
  if (previous?.binding === binding) {
    if (previous.pending) return previous.pending;
    // 前回の開始後にこの回が下限を迎えた場合だけ、間隔を待たない。
    if (
      !approval &&
      previous.startedWall >= floorAt &&
      now - previous.startedAt < RECOVERY_RETRY_INTERVAL_MS
    )
      return;
  }

  const recover = async () =>
    lifecycle.recorder.recoverWorkspace({
      minActivityAgeSecs: AGENT_RUN_TAKEOVER_STALE_SECS,
    });
  reader.check();
  const attempt: NonNullable<typeof previous> = {
    binding,
    startedAt: now,
    startedWall,
  };
  recoveryRetries.set(lifecycle, attempt);
  attempt.pending = recover().finally(() => {
    attempt.pending = undefined;
  });
  return attempt.pending;
}

export async function readInterruptedStatus(
  request: Scope,
  lifecycle: AgentRunLifecycle,
  getContext: Context,
  gate: CallerGate | undefined,
  checks?: ResumeChecks,
): Promise<Status> {
  let reference: { runId: string; version: number } | undefined;
  try {
    const reader = readyRead(
      interruptedStatus,
      request,
      lifecycle,
      getContext,
      gate,
    );
    const initialRetry = recoveryRetries.get(lifecycle);
    const initialPending = initialRetry?.pending;
    let before: Status | undefined;
    try {
      const run = await discoverRun(reader, request, (value) => {
        reference = value;
      });
      reader.check();
      if (!run) return { status: "none" };
      const { view, activityAt } = run;
      if (
        view.route === "mastra" &&
        view.status !== "interrupted" &&
        reader.port.isDriving(view.runId, request.chatSessionId, view.turnId)
      ) {
        await checkUnchanged(reader, view);
        return {
          status: "mastra_active",
          runId: view.runId,
          version: view.version,
        };
      }
      const floorAt = recoveryFloorAt(activityAt);
      const approval = pendingApproval(view);
      // 承認の閉鎖が確かめられなければ、回収前の候補には戻さない。
      if (!approval) {
        before = await projectStatus(reader, request, view, checks);
        reader.check();
        if (view.ownedByCaller || view.status === "interrupted") return before;
      }

      const recovery = retryRecovery(lifecycle, reader, floorAt, approval);
      if (!recovery) return before ?? unavailable();
      const result = await reader
        .waitBeforeDeadline(recovery)
        .catch(() => undefined);
      reader.checkCurrent();
      // 承認の回は、閉じられたかを下の読み直しで確かめる。
      if (!approval) {
        if (result?.kind !== "done") return before ?? unavailable();
        if (
          result.ownerFailures > 0 &&
          !result.results.some(({ runId }) => runId === view.runId)
        )
          return before ?? unavailable();
      }
    } catch (error) {
      const retry = recoveryRetries.get(lifecycle);
      // 共有に届く前に回収が書き込むと、最初の読みで版の照合に失敗する。
      if (
        !(error instanceof ReadFailure) ||
        error.status !== "conflict" ||
        retry?.binding !== reader.binding ||
        (retry === initialRetry && !initialPending)
      )
        throw error;
      if (retry.pending)
        await reader.waitBeforeDeadline(retry.pending).catch(() => undefined);
    }

    try {
      const refreshed = await discoverRun(reader, request);
      const after = refreshed
        ? await projectStatus(reader, request, refreshed.view, checks)
        : ({ status: "none" } as const);
      reader.check();
      // 承認の閉鎖が残った回は、続きと次の承認を出さず、作者の破棄だけ残す。
      return refreshed && pendingApproval(refreshed.view)
        ? withheldResume(after)
        : after;
    } catch (error) {
      reader.checkCurrent();
      if (
        !before ||
        (error instanceof ReadFailure && error.status === "refused")
      )
        throw error;
      return before;
    }
  } catch (error) {
    const failure = failureValue(error, false);
    return failure.status === "conflict"
      ? { status: "unavailable", ...reference }
      : failure.status === "unavailable"
        ? { ...failure, ...reference }
        : failure;
  }
}

async function partialReply(
  reader: Reader,
  request: Target,
  plan: Plan,
  backend?: PartialBackend,
) {
  if (!backend || plan.next !== "discard" || !plan.candidate) return;
  const { candidate } = plan;
  // 全体の期限内に、判定できなくても依頼文の保存と終端の照合に進めるようにする。
  const timeoutMs = 2_500;
  const deadline = performance.now() + timeoutMs;
  const check = () => {
    reader.check();
    if (performance.now() >= deadline) unavailable();
  };
  try {
    const result = await raceDeadline(
      import("./agentRunPartialReply.js").then(({ readPartialReply }) =>
        readPartialReply(reader, backend, request, candidate, check),
      ),
      timeoutMs,
    );
    if (result !== TIMED_OUT) return result;
  } catch (error) {
    const { status } = failureValue(error, true);
    if (status === "refused" || status === "conflict")
      throw new ReadFailure(status);
    if (
      error instanceof Error &&
      [
        "AGENT_RUN_QUIESCING",
        "AGENT_RUN_WORKSPACE_CHANGED",
        "AGENT_RUN_NOT_RECORDING",
      ].includes(error.message)
    )
      throw error;
  }
  reader.check();
}

export async function readInterruptedContent(
  request: Target,
  lifecycle: AgentRunLifecycle,
  getContext: Context,
  gate: CallerGate | undefined,
  backend?: PartialBackend,
): Promise<Content> {
  try {
    const reader = readyRead(
      interruptedContent,
      request,
      lifecycle,
      getContext,
      gate,
    );
    const ref = await currentReference(reader, request);
    if (!ref || ref.runId !== request.runId) {
      await reader.readView(request.runId);
      return { status: "conflict" };
    }
    if (ref.version !== request.expectedVersion || terminal(ref.status))
      return { status: "conflict" };
    const { view: row } = await reader.readView(ref.runId);
    if (row.version !== ref.version) return { status: "conflict" };
    const state = await classify(reader, request, row);
    const reply =
      state?.plan && state.plan !== "unavailable"
        ? await partialReply(reader, request, state.plan, backend)
        : undefined;
    await checkUnchanged(reader, row);
    reader.check();
    if (!state) return { status: "conflict" };
    if (state.plan === "unavailable") return { status: "unavailable" };
    if (!state.plan)
      return {
        status: "conflict",
        reason: { kind: "fixed", code: "waiting_for_recovery" },
      };
    const { plan } = state;
    if (reply && plan.user)
      return {
        status: "found",
        next: "discard",
        scope: "user_and_assistant",
        userMessage: plan.user,
        assistantMessage: reply,
      };
    const message = preservationContent(plan);
    return plan.next === "discard"
      ? {
          status: "found",
          next: "discard",
          assistantMessage: plan.assistant,
          ...message,
        }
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

export async function closeInterruptedAfterPreserve(
  request: AgentRunResumeRequests[typeof closeAfterPreserve],
  lifecycle: AgentRunLifecycle,
  getContext: Context,
  gate: CallerGate | undefined,
  backend?: PartialBackend,
): Promise<Close> {
  const blocked = {
    status: "conflict",
    reason: "waiting_for_recovery",
  } as const;
  try {
    const reader = readyRead(
      closeAfterPreserve,
      request,
      lifecycle,
      getContext,
      gate,
    );
    const ref = await currentReference(reader, request);
    if (!ref || ref.runId !== request.runId) {
      await reader.readView(request.runId);
      return { status: "conflict" };
    }
    if (ref.version !== request.expectedVersion || terminal(ref.status))
      return { status: "conflict" };
    const { runId, expectedVersion, historyCutMessageId } = request;
    const result = await reader.waitBeforeDeadline(
      reader.port.enqueueClose(runId, async (): Promise<Close> => {
        const { view: row } = await reader.readView(runId);
        if (row.version !== expectedVersion || row.status !== ref.status)
          return { status: "conflict" };
        if (canDiscardUnfinished(reader, row)) {
          if (
            historyCutMessageId !== undefined ||
            !(await readPersistence(reader, request, row)).userMessageComplete
          )
            return { status: "conflict" };
          reader.check();
          const status = await reader.port.close({
            runId,
            version: row.version,
            status: "discarded",
            discardMode: "unfinished",
          });
          return { status };
        }
        const state = await classify(reader, request, row);
        if (state?.plan === "unavailable") {
          if (historyCutMessageId !== undefined || !state.userMessageComplete)
            return { status: "unavailable" };
          const raw = await reader.native("agentRunGetRunView", { runId });
          if (
            !isRecord(raw) ||
            raw.runId !== ref.runId ||
            raw.version !== ref.version ||
            raw.status !== "interrupted" ||
            typeof raw.ownedByCaller !== "boolean" ||
            !isBoundedId(raw.turnId) ||
            raw.ownedByCaller ||
            raw.turnId !== row.turnId
          )
            return { status: "conflict" };
          await checkUnchanged(reader, row);
          if (
            !(await readPersistence(reader, request, row)).userMessageComplete
          )
            return { status: "unavailable" };
          if (!canDiscardUnreadable(reader, row, state))
            return { status: "conflict" };
          reader.check();
          const status = await reader.port.close({
            runId,
            version: row.version,
            status: "discarded",
            discardMode: "replyOnly",
          });
          return status === "discarded"
            ? { status: "discarded_unreadable" }
            : { status: "conflict" };
        }
        const plan = state?.plan;
        if (!plan)
          return state?.recoveryBlocked ? blocked : { status: "conflict" };

        const replay = plan.next === "finish_replay";
        if (historyCutMessageId !== undefined && replay)
          return { status: "conflict" };
        await checkUnchanged(reader, row);
        const historyCut =
          historyCutMessageId === undefined
            ? undefined
            : {
                historyCutMessageId,
                ...(plan.user
                  ? { originUserCreatedAt: plan.user.createdAt }
                  : {}),
              };
        let saved = await readPersistence(reader, request, row, historyCut);
        const needsReplyCheck =
          !historyCut &&
          !replay &&
          backend &&
          plan.candidate &&
          saved.userMessageComplete &&
          !saved.assistantContentPresent;
        const reply = needsReplyCheck
          ? await partialReply(reader, request, plan, backend)
          : undefined;
        if (needsReplyCheck) {
          await checkUnchanged(reader, row);
          saved = await readPersistence(reader, request, row);
        }
        const preserved = replay
          ? saved.userMessageComplete && saved.assistantMessageComplete
          : !plan.user ||
            (saved.userMessageComplete &&
              (!reply || saved.assistantContentPresent));
        const mayClose = historyCut ? saved.historyCutAllowed : preserved;
        if (historyCut || !mayClose) await checkUnchanged(reader, row);
        if (!mayClose) return { status: "needs_preserve" };

        reader.check();
        // 照合と終端は別トランザクションなので、照合直後に作者が行を削除する競合は許容する。
        const status = await reader.port.close({
          runId,
          version: row.version,
          ...(replay
            ? {
                status: "cancelled",
                ...(row.ownedByCaller
                  ? {}
                  : { minActivityAgeSecs: AGENT_RUN_TAKEOVER_STALE_SECS }),
              }
            : { status: "discarded" }),
        });
        return { status };
      }),
    );
    reader.checkBinding();
    return result;
  } catch (error) {
    if (isRecoveryBlocked(nativeErrorCode(error))) return blocked;
    if (error instanceof Error) {
      if (error.message === "AGENT_RUN_QUIESCING")
        return { status: "conflict" };
      if (error.message === "AGENT_RUN_WORKSPACE_CHANGED")
        return { status: "refused" };
      if (error.message === "AGENT_RUN_NOT_RECORDING")
        return { status: "not_recording" };
    }
    return failureValue(error, true);
  }
}
