import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentRunCheckpointCut } from "../shared/agentRunCheckpointWire.js";
import type { AgentRunStartW0 } from "../shared/agentRunLifecycleWire.js";
import { AGENT_RUN_RESUME_ACK_DEADLINE_MS } from "../shared/agentRunLimits.js";
import {
  isAgentRunReadRecord,
  isAgentRunReadVersion,
} from "../shared/agentRunResumeWire.js";
import {
  parseAgentRunErrorCode,
  type AgentRunErrorCode,
  type AgentRunInterruptReason,
  type AgentRunStatus,
  type AgentRunResumeBlockReason,
  type AgentRunTerminalReason,
} from "../shared/agentRunTypes.js";
import type {
  CommandArgs,
  DispatchDeps,
  NapiBackendLike,
} from "../shared/ipcContract.js";
import {
  buildAgentRunAdoptBatch,
  type AgentRunAdoptLedger,
} from "./agentRunAdoptBatch.js";
import {
  MASTRA_APPROVAL_TOOLS,
  mastraApprovalArgsTooLarge,
} from "./agentApprovalProtectedTools.js";
import { bindAdoptedCreateDigest } from "./agentRunAdoptedCreateDigest.js";
import {
  releaseApprovalWaits,
  type AgentRunApprovalWaits,
} from "./agentRunApprovalWaits.js";
import {
  buildAgentRunCutCheckpoint,
  buildAgentRunResponseCheckpoint,
  buildInitialAgentRunCheckpoint,
  prepareAgentRunCheckpoint,
  type AgentRunCheckpointBatch,
  type AgentRunCheckpointV1,
} from "./agentRunCheckpoint.js";
import {
  AGENT_RUN_HEARTBEAT_INTERVAL_MS,
  createAgentRunHeartbeat,
} from "./agentRunHeartbeat.js";
import type {
  AgentRunApprovalPort,
  AgentRunLedgerEntry,
  AgentRunResolution,
  AgentRunResolver,
  AgentRunState,
  OpenResumeApproval,
  PendingApproval,
  ResumeApproval,
} from "./agentRunRecorderPort.js";
import {
  isResumeAckStatus,
  recordResumeAck,
  type ResumeAck,
} from "./agentRunResumeAck.js";
import type { ResumeSendTargets } from "./agentRunResumeAssemble.js";
import { canonicalJson, sha256Hex } from "./mainGrant.js";
import { resolveAgentRunBinding } from "./agentRunStartBinding.js";
import { forgetReturnedMastraRun } from "./mastraRunRegistry.js";

type RunBackend = Required<
  Pick<
    NapiBackendLike,
    | "agentRunStart"
    | "agentRunStartSuperseding"
    | "agentRunGetStatus"
    | "agentRunAppendToolCalls"
    | "agentRunAddAuditExecutionId"
    | "agentRunMarkNotResumable"
    | "agentRunBeginFinalizing"
    | "agentRunFinishFinalizing"
    | "agentRunFinishWithoutMessages"
    | "agentRunInterrupt"
    | "agentRunRecoverFinalizing"
    | "agentRunOpenApproval"
    | "agentRunDecideApproval"
    | "agentRunInvalidateApproval"
    | "agentRunGetPendingApproval"
    | "agentRunUpdateToolCall"
  >
>;
type DetachedWrite = () => Promise<string> | undefined;
type DetachedBackend = Pick<
  NapiBackendLike,
  | "agentRunOpenDetachedApproval"
  | "agentRunDecideDetachedApproval"
  | "agentRunInvalidateDetachedApproval"
  | "agentRunExpireDetachedApproval"
>;
type InterruptedReadBackend = Pick<
  NapiBackendLike,
  | "agentRunGetRunView"
  | "agentRunGetPendingApproval"
  | "agentRunReadResumeState"
  | "agentRunReadTurnPersistence"
  | "agentRunReadFinalizingOrigin"
  | "agentRunGetUnfinishedForSession"
>;

type ResumeClaim = {
  runId: string;
  expectedVersion: number;
  requestId: string;
};
type ResumeAdoption = RunBinding &
  ResumeClaim & {
    status?: "running" | "waiting_approval";
    approval?: ResumeApproval;
  };
type ResumeEndpoint = Pick<StartInput, "providerId" | "endpointHash">;
type ResumeGate =
  | { kind: "allowed" }
  | { kind: "blocked"; detail: AgentRunResumeBlockReason };

interface InterruptedRunScope {
  isCurrent(): boolean;
  isDriving(
    runId: string,
    chatSessionId: string,
    turnId?: string,
    interruptedVersion?: number,
  ): boolean;
  needsStopReplay(runId: string, version: number): boolean;
  read(method: keyof InterruptedReadBackend, payload: unknown): Promise<string>;
  assertCloseAdmission(): void;
  enqueueClose<T>(runId: string, work: () => Promise<T>): Promise<T>;
  enqueueResume<T>(runId: string, work: () => Promise<T>): Promise<T>;
  claim(input: ResumeClaim, gate: ResumeGate): Promise<unknown>;
  markHidden(
    runId: string,
    status: "interrupted" | "running" | "waiting_approval",
  ): Promise<void>;
  interruptClaim(
    input: ResumeAdoption,
    sameWorkspace: () => boolean,
  ): Promise<void>;
  resumeOperation(
    input: ResumeAdoption,
    fingerprint: string,
  ): "replay" | "conflict" | "new";
  adoptResume(
    input: ResumeAdoption,
    fingerprint: string,
    checkpoint: NonNullable<TrackedRun["checkpoint"]>,
    claimAt: number,
    endpoint: ResumeEndpoint,
    ledger?: AgentRunAdoptLedger,
    executionId?: string,
  ): void;
  setResumeSendTargets(
    runId: string,
    targets: ResumeSendTargets,
    binding: string,
  ): void;
  close(
    input: { runId: string; version: number } & (
      | { status: "discarded"; discardMode?: "replyOnly" | "unfinished" }
      | { status: "cancelled"; minActivityAgeSecs?: number }
    ),
  ): Promise<"discarded" | "finished">;
}

type Backend = RunBackend &
  DetachedBackend &
  InterruptedReadBackend &
  Pick<
    NapiBackendLike,
    | "agentRunTouchActivity"
    | "agentRunDiscard"
    | "agentRunDiscardUnfinished"
    | "agentRunWriteCheckpoint"
    | "agentRunClaim"
  > &
  Pick<
    NapiBackendLike,
    "agentRunListFinalizing" | "agentRunRecover" | "agentRunListOwned"
  >;

interface RunKey {
  senderId: number;
  operationId: string;
}

type LifecycleKey = RunKey & { projectId?: string };

interface RunBinding extends RunKey {
  projectId: string;
  chatSessionId: string;
}

export interface MastraRunOrigin {
  request: string;
  activeSceneId: string | null;
  effectiveSceneId: string | null;
  language: "ja" | "en";
  limits: AgentRunStartW0["limits"];
}

type InitialCheckpoint =
  | ReturnType<typeof buildInitialAgentRunCheckpoint>
  | {
      checkpoint: { format: "mastra-resume-1"; origin: MastraRunOrigin };
      digest: string;
    };

interface StartInput extends RunBinding {
  route: "legacy" | "mastra";
  /** Main marks only turns admitted to the Mastra memory route. */
  mastraMemoryTurn?: boolean;
  mastraOrigin?: MastraRunOrigin;
  /** 回の開始時の記憶設定。Native の経路識別とは別に Main 内だけで使う。 */
  mastraMemoryEnabled?: boolean;
  userMessageId: string;
  userMessage?: string;
  w0?: AgentRunStartW0;
  assistantMessageId: string;
  providerId: string;
  modelId: string;
  endpointHash: string;
  supersede?: string;
}

interface ExecutionInput extends RunKey {
  projectId: string;
  executionId: string;
}

interface ResponseInput extends ExecutionInput {
  chatMessageId: string;
  model: string;
  toolUses: readonly {
    id: string;
    name: string;
    input: unknown;
    /** 引数を読めなかった呼び出し。台帳に載せず、回を再開できない扱いにする。 */
    inputUnreadable?: boolean;
  }[];
  responseBlocks?: readonly Readonly<Record<string, unknown>>[];
}

type StartFailure = "write_failed" | "conversation_busy" | "other";
type StartResult =
  | { kind: "recorded"; runId: string }
  | { kind: "not_recording" }
  | { kind: "unrecorded"; cause: StartFailure };

class NativeStartError extends Error {
  constructor(
    code: string,
    readonly startFailure: StartFailure,
  ) {
    super(code);
  }
}

// 競合の相手は開始エラーから推測せず、送信側で未終了の行を照合する。
function startFailure(message: unknown): StartFailure {
  if (typeof message !== "string") return "other";
  if (/^AGENT_RUN_UNFINISHED_SESSION_EXISTS(?:\s|$)/u.test(message))
    return "conversation_busy";
  if (
    message === "database or disk is full" ||
    message === "attempt to write a readonly database" ||
    message === "AGENT_RUN_WRITE_FAILED"
  )
    return "write_failed";
  return "other";
}
type ResponseResult =
  | "recorded"
  | "marked_not_resumable"
  | "failed"
  | "not_recording";
type InterruptReason = Exclude<AgentRunInterruptReason, "copied_snapshot">;
type TurnPersistenceKey = Pick<
  StartInput,
  "projectId" | "chatSessionId" | "userMessageId" | "assistantMessageId"
>;
interface TurnPersistence {
  userMessageComplete: boolean;
  assistantMessageComplete: boolean;
}
type StatusRead = AgentRunState & {
  projectId: string;
  chatSessionId: string;
  ownedByCaller: boolean;
};
type Recovery = Pick<AgentRunState, "runId" | "version"> &
  (
    | { outcome: "interrupted" | "needs_stop_message_replay" }
    | { outcome: "finalized"; status: AgentRunStatus }
    | { outcome: "skipped"; reason: string }
  );
type OwnerRecovery =
  | { outcome: "recovered"; results: Recovery[] }
  | { outcome: "failed"; reason: string };
type FinalizingRun = Pick<Recovery, "runId" | "version"> & {
  originUserMessageId: string;
  originAssistantMessageId: string;
  ownedByCaller: boolean;
};
type OwnedRun = Pick<
  StatusRead,
  "runId" | "version" | "projectId" | "chatSessionId"
> & {
  turnId: string;
  status:
    | "running"
    | "waiting_user"
    | "waiting_approval"
    | "finalizing"
    | "interrupted";
  originUserMessageId: string;
  originAssistantMessageId?: string | null;
};
type WorkspaceRecovery =
  | {
      kind: "done";
      results: Pick<Recovery, "runId" | "outcome">[];
      // The switch coordinator also accepts recorder implementations without this field.
      ownLeftovers?: Pick<Recovery, "runId" | "outcome">[];
      ownerFailures: number;
    }
  | {
      kind: "skipped";
      reason: "not_recording" | "workspace_changed" | "quiescing";
    }
  | {
      kind: "skipped";
      reason: "native_error";
      code: AgentRunErrorCode | "AGENT_RUN_RECOVERY_FAILED";
    };

function ledgerArgs(run: TrackedRun, name: string, input: unknown) {
  if (run.route === "legacy") return input;
  return run.mastraMemoryEnabled &&
    MASTRA_APPROVAL_TOOLS.has(name) &&
    !mastraApprovalArgsTooLarge(name, input)
    ? input
    : null;
}

interface TrackedRun {
  binding: RunBinding;
  route: StartInput["route"];
  mastraMemoryTurn: boolean;
  mastraMemoryEnabled: boolean;
  persistenceKey: TurnPersistenceKey;
  state: AgentRunState;
  checkpoint?: {
    value: AgentRunCheckpointV1;
    step: number;
    batch?: AgentRunCheckpointBatch;
    adoptedCreateIds?: readonly string[];
  };
  issuedProvenance: Map<string, string>;
  dirty: boolean;
  /** run の状態の再読は、承認の書込みの成否の根拠にならない。 */
  detachedApprovalFailed?: true;
  detachedApprovalPending?: boolean;
  pendingTransitions: number;
  interruptRequested?: boolean;
  resumeAck?: ResumeAck;
  resumeSend?: { targets: ResumeSendTargets; binding: string };
}

interface Operation {
  binding: RunBinding;
  startFingerprint: string;
  assistantMessageId: string;
  ready: Promise<TrackedRun | undefined>;
  startFailure?: StartFailure;
  run?: TrackedRun;
  resumeEndpoint?: ResumeEndpoint;
}

interface ExecutionBinding {
  run: TrackedRun;
  recorded: boolean;
}

interface Transaction {
  run: TrackedRun;
  scope: Workspace;
  active: boolean;
  portCall?: Promise<unknown>;
}

class ExecutionCollisionError extends Error {
  constructor(readonly beforeAppend: boolean) {
    super("AGENT_RUN_TOOL_CALL_EXECUTION_MISMATCH");
  }
}

class RunNotLiveError extends Error {}

function createWorkspace() {
  return {
    operations: new Map<string, Operation>(),
    runs: new Map<string, TrackedRun>(),
    executions: new Map<string, ExecutionBinding | null>(),
    tails: new Map<string, Promise<void>>(),
    pending: new Set<Promise<unknown>>(),
    pendingResumes: 0,
    resumingRuns: new Set<string>(),
    resumeCleanup: new Map<
      string,
      { senderId: number; retry(): Promise<void> }
    >(),
    stopReplays: new Map<string, number>(),
    quiescing: false,
    switching: undefined as Promise<string[]> | undefined,
    switchLeases: 0,
    refused: new Set<TrackedRun | Operation>(),
  };
}

type Workspace = ReturnType<typeof createWorkspace>;
type RunOperation = "checked" | "unchecked" | "transition";

export interface MastraMemoryRunLookup {
  resolveMastraMemoryRun(
    key: RunBinding & { assistantMessageId: string },
    waiting?: "waiting_user" | "waiting_approval",
  ): string | undefined;
}

interface AgentRunSwitchLease {
  readonly unsettled: readonly string[];
  /** Consumed once. Pass true only after confirming Native accepted the new workspace. */
  resume(success: boolean): Promise<void>;
}

interface AgentRunRecorder
  extends AgentRunApprovalPort, AgentRunResolver, MastraMemoryRunLookup {
  start(input: StartInput): Promise<StartResult>;
  openInterruptedRun(): InterruptedRunScope;
  acknowledgeResume(
    key: RunKey & { projectId: string; routeDeadlineAt?: number },
    providerAllowed: boolean,
    openApproval?: OpenResumeApproval,
  ): Promise<boolean>;
  hasPendingResume(): boolean;
  prepareResumeSend(
    key: RunKey & { projectId: unknown },
    context: {
      backend: Pick<NapiBackendLike, "dbExecute"> | null;
      callerIdentity: unknown;
      isCurrent(binding: string): boolean;
    },
  ): ReturnType<NonNullable<DispatchDeps["prepareLegacyAgentSend"]>>;
  recoverWorkspace(input: {
    minActivityAgeSecs: number;
  }): Promise<WorkspaceRecovery>;
  recordResponse(input: ResponseInput): Promise<ResponseResult>;
  recordCheckpointCut(
    key: RunKey & { projectId: string },
    cut: AgentRunCheckpointCut,
  ): Promise<"recorded" | "unrecorded" | "not_recording">;
  recordSubagentExecution(input: ExecutionInput): Promise<void>;
  beginFinalizing(
    key: LifecycleKey,
    target: AgentRunTerminalReason,
    assistantMessageId: string,
  ): Promise<AgentRunState | undefined>;
  finishFinalizing(key: LifecycleKey): Promise<AgentRunState | undefined>;
  finishWithoutMessages(
    key: LifecycleKey,
    target: AgentRunTerminalReason,
  ): Promise<AgentRunState | undefined>;
  interrupt(
    key: LifecycleKey,
    reason: InterruptReason,
  ): Promise<AgentRunState | undefined>;
  interruptAll(reason: InterruptReason): Promise<string[]>;
  interruptSender(senderId: number, reason: InterruptReason): Promise<string[]>;
  beginSwitch(reason: InterruptReason): Promise<AgentRunSwitchLease>;
  interruptForSwitch(reason: InterruptReason): Promise<string[]>;
  /** Drains admitted calls. Use interruptForSwitch before switching workspaces. */
  quiesce(): Promise<void>;
  forgetAll(): void;
}

interface RecorderDeps {
  backend: Backend;
  isEnabled(): boolean;
  toolInputDigest(toolName: string, input: unknown): string | null;
  newRunId(): string;
  readTurnPersistence?(key: TurnPersistenceKey): Promise<TurnPersistence>;
  logger?: { warn(message: string): void };
  heartbeatIntervalMs?: number;
  /** 承認の待ちを持つ側。main 起点の中断で、状態を変える前に解く。 */
  approvalRuns?: AgentRunApprovalWaits;
}

const terminalStatuses = new Set<AgentRunStatus>([
  "completed",
  "failed",
  "cancelled",
  "discarded",
]);

const activeStatuses = new Set<AgentRunStatus>([
  "running",
  "waiting_user",
  "waiting_approval",
]);

function operationKey({ senderId, operationId }: RunKey): string {
  return JSON.stringify([senderId, operationId]);
}

export function createAgentRunRecorder({
  backend,
  isEnabled,
  toolInputDigest,
  newRunId,
  readTurnPersistence,
  logger,
  heartbeatIntervalMs = AGENT_RUN_HEARTBEAT_INTERVAL_MS,
  approvalRuns,
}: RecorderDeps): AgentRunRecorder {
  let workspace = createWorkspace();
  const transactions = new AsyncLocalStorage<Transaction>();
  const heartbeat =
    heartbeatIntervalMs > 0 && backend.agentRunTouchActivity
      ? createAgentRunHeartbeat({
          intervalMs: heartbeatIntervalMs,
          listLiveRunIds,
          async touch(runId) {
            const scope = workspace;
            try {
              const pending = backend.agentRunTouchActivity?.({ runId });
              if (pending) await track(scope, pending);
            } catch (error) {
              const code =
                parseAgentRunErrorCode(error) ?? "AGENT_RUN_RECORDER_FAILED";
              // eslint-disable-next-line preserve-caught-error -- Native の例外には本文が含まれうる。
              throw new Error(code);
            }
          },
          onError: (runId, error) =>
            error instanceof Error && logger?.warn(`${runId} ${error.message}`),
        })
      : undefined;

  function listLiveRunIds() {
    if (!isEnabled() || workspace.quiescing) return [];
    return [...workspace.runs.values()]
      .filter((run) => {
        if (run.pendingTransitions > 0 || run.interruptRequested) return false;
        return activeStatuses.has(run.state.status);
      })
      .map(({ state }) => state.runId);
  }

  function ensureHeartbeat(scope: Workspace) {
    if (scope === workspace && heartbeat && listLiveRunIds().length > 0) {
      heartbeat.ensureStarted();
    }
  }

  function assertAvailable(scope: Workspace) {
    if (scope !== workspace) throw new Error("AGENT_RUN_WORKSPACE_CHANGED");
    if (!isEnabled()) throw new Error("AGENT_RUN_NOT_RECORDING");
  }

  function assertAdmission(scope: Workspace, run?: TrackedRun) {
    if (scope.quiescing && scope === workspace) {
      if (run && isEnabled()) scope.refused.add(run);
      throw new Error("AGENT_RUN_QUIESCING");
    }
    assertAvailable(scope);
  }

  function assertPortAdmission(scope: Workspace, run?: TrackedRun) {
    const tx = transactions.getStore();
    if (tx && tx.scope === scope && tx.active && !tx.portCall) {
      assertAvailable(scope);
      return;
    }
    assertAdmission(scope, tx && tx.run !== run ? undefined : run);
  }

  function track<T>(scope: Workspace, promise: Promise<T>): Promise<T> {
    scope.pending.add(promise);
    const settled = () => scope.pending.delete(promise);
    void promise.then(settled, settled);
    return promise;
  }

  async function native<T>(
    scope: Workspace,
    method:
      | keyof RunBackend
      | "agentRunWriteCheckpoint"
      | "agentRunClaim"
      | DetachedWrite,
    payload: unknown,
    id: string,
  ): Promise<T> {
    assertAvailable(scope);
    let result: T;
    try {
      const pending =
        typeof method === "function" ? method() : backend[method]?.(payload);
      if (!pending) throw new Error("AGENT_RUN_RECORDER_FAILED");
      result = JSON.parse(await pending) as T;
    } catch (error) {
      const message = error instanceof Error ? error.message : error;
      if (
        method === "agentRunWriteCheckpoint" &&
        ((error instanceof Error && error.name === "AbortError") ||
          message === "AGENT_RUN_CHECKPOINT_CANCELLED" ||
          message === "No workspace is open" ||
          message === "AGENT_RUN_WORKSPACE_CHANGED" ||
          (typeof message === "string" &&
            message.startsWith("WORKSPACE_SWITCHING:")))
      ) {
        // eslint-disable-next-line preserve-caught-error -- Native のエラー本文は公開しない。
        throw new Error("AGENT_RUN_CHECKPOINT_CANCELLED");
      }
      const code = parseAgentRunErrorCode(error) ?? "AGENT_RUN_RECORDER_FAILED";
      const logId = /^[A-Za-z0-9_-]{1,64}$/u.test(id) ? id : "invalid_id";
      logger?.warn(`${logId} ${code}`);
      if (method === "agentRunStart" || method === "agentRunStartSuperseding") {
        throw new NativeStartError(code, startFailure(message));
      }
      // eslint-disable-next-line preserve-caught-error -- The Native error can contain payload data.
      throw new Error(code);
    }
    if (scope !== workspace) {
      throw new Error(
        method === "agentRunWriteCheckpoint"
          ? "AGENT_RUN_CHECKPOINT_CANCELLED"
          : "AGENT_RUN_WORKSPACE_CHANGED",
      );
    }
    return result;
  }

  function readStatus(scope: Workspace, runId: string) {
    return native<StatusRead | null>(
      scope,
      "agentRunGetStatus",
      { runId },
      runId,
    );
  }

  function save<T extends AgentRunState>(run: TrackedRun, state: T): T {
    if (state.runId !== run.state.runId) {
      throw new Error("AGENT_RUN_NOT_FOUND");
    }
    const { runId, version, status } = state;
    run.state = { runId, version, status };
    if (!isResumeAckStatus(status)) clearTimeout(run.resumeAck?.timer);
    if (!activeStatuses.has(status)) {
      run.checkpoint = undefined;
      run.resumeSend = undefined;
    }
    return state;
  }

  async function prepare(scope: Workspace, run: TrackedRun) {
    assertAvailable(scope);
    if (run.dirty) {
      const state = await readStatus(scope, run.state.runId);
      if (!state) throw new Error("AGENT_RUN_NOT_FOUND");
      if (
        !state.ownedByCaller ||
        state.projectId !== run.binding.projectId ||
        state.chatSessionId !== run.binding.chatSessionId
      ) {
        throw new Error("AGENT_RUN_OWNER_MISMATCH");
      }
      save(run, state);
      run.dirty = false;
    }
    if (terminalStatuses.has(run.state.status)) {
      throw new Error("AGENT_RUN_TERMINAL");
    }
  }

  async function mutate<T>(run: TrackedRun, op: () => Promise<T>): Promise<T> {
    const before = run.state;
    try {
      return await op();
    } catch (error) {
      run.state = before;
      run.dirty = true;
      throw error;
    }
  }

  function enqueue<T>(
    scope: Workspace,
    target: TrackedRun | string,
    op: () => Promise<T>,
  ): Promise<T> {
    const runId = typeof target === "string" ? target : target.state.runId;
    const result = (scope.tails.get(runId) ?? Promise.resolve()).then(
      async () => {
        if (typeof target !== "string") await prepare(scope, target);
        assertAvailable(scope);
        return op();
      },
    );
    const tail = track(
      scope,
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    scope.tails.set(runId, tail);
    void tail.then(() => {
      if (scope.tails.get(runId) === tail) scope.tails.delete(runId);
    });
    return result;
  }

  // A pending lifecycle/approval transition can already have committed in Native.
  // Reads and ledger appends leave the last confirmed Run status usable.
  function scheduleRun<T>(
    scope: Workspace,
    run: TrackedRun,
    operation: RunOperation,
    work: () => Promise<T>,
    schedule: typeof enqueue<T>,
  ) {
    const result = schedule(
      scope,
      operation === "unchecked" ? run.state.runId : run,
      () => {
        if (scope.runs.get(run.state.runId) !== run)
          throw new RunNotLiveError();
        return work();
      },
    );
    if (operation !== "transition") return result;
    run.pendingTransitions += 1;
    return result.finally(() => {
      run.pendingTransitions -= 1;
      ensureHeartbeat(scope);
    });
  }

  async function byOperation<T>(
    scope: Workspace,
    key: RunKey & { projectId?: string },
    op: (run: TrackedRun) => Promise<T>,
    access: RunOperation = "checked",
  ): Promise<T> {
    const operation = scope.operations.get(operationKey(key));
    if (
      !operation ||
      (key.projectId !== undefined &&
        operation.binding.projectId !== key.projectId)
    ) {
      throw new Error("AGENT_RUN_NOT_FOUND");
    }
    const schedule = (run: TrackedRun | undefined) => {
      if (!run) throw new Error("AGENT_RUN_NOT_FOUND");
      return scheduleRun(scope, run, access, () => op(run), enqueue);
    };
    return operation.run
      ? schedule(operation.run)
      : track(scope, operation.ready.then(schedule));
  }

  function writeState<T extends AgentRunState = AgentRunState>(
    scope: Workspace,
    run: TrackedRun,
    method: keyof RunBackend,
    payload: unknown,
  ): Promise<T> {
    return mutate(run, async () =>
      save(run, await native<T>(scope, method, payload, run.state.runId)),
    );
  }

  function queuePort<T>(
    scope: Workspace,
    target: TrackedRun | string,
    op: () => Promise<T>,
  ): Promise<T> {
    const transaction = transactions.getStore();
    if (!transaction) return enqueue(scope, target, op);
    const run = typeof target === "string" ? scope.runs.get(target) : target;
    if (transaction.run !== run) {
      throw new Error("AGENT_RUN_NOT_FOUND");
    }
    if (!transaction.active || transaction.portCall) {
      throw new Error("AGENT_RUN_REENTRANT_TRANSACTION");
    }
    const pending = track(
      scope,
      Promise.resolve().then(() => {
        // A reaction already attached to the op's promise can run before our await resumes.
        if (!transaction.active) {
          throw new Error("AGENT_RUN_REENTRANT_TRANSACTION");
        }
        return op();
      }),
    );
    transaction.portCall = pending;
    return pending;
  }

  async function fromPort<T>(
    runId: string,
    op: (scope: Workspace, run: TrackedRun) => Promise<T>,
    access: RunOperation = "checked",
  ): Promise<T> {
    const scope = workspace;
    const run = scope.runs.get(runId);
    assertPortAdmission(scope, run);
    if (!run) throw new Error("AGENT_RUN_NOT_FOUND");
    return scheduleRun(scope, run, access, () => op(scope, run), queuePort);
  }

  function writeDetachedApproval<T extends AgentRunState = AgentRunState>(
    runId: string,
    expectedVersion: number,
    write: DetachedWrite,
    opening = false,
  ): Promise<T> {
    return fromPort(runId, (scope, run) =>
      mutate(run, async () => {
        if (opening) run.detachedApprovalPending = true;
        const state = await native<T>(scope, write, undefined, runId);
        if (
          state.status !== "running" ||
          !isAgentRunReadVersion(state.version) ||
          state.version !== expectedVersion + 1
        )
          throw new Error("AGENT_RUN_VERSION_OR_STATUS_MISMATCH");
        run.detachedApprovalPending = opening;
        return save(run, state);
      }).catch((error: unknown) => {
        run.detachedApprovalFailed = true;
        throw error;
      }),
    );
  }

  async function startRun(
    scope: Workspace,
    input: StartInput,
    binding: RunBinding,
    initialCheckpoint: InitialCheckpoint,
  ): Promise<TrackedRun> {
    assertAvailable(scope);
    if (input.mastraMemoryTurn && input.route !== "mastra")
      throw new Error("MASTRA_MEMORY_RUN_MISMATCH");
    const runId = newRunId();
    const payload = {
      runId,
      projectId: binding.projectId,
      chatSessionId: binding.chatSessionId,
      turnId: binding.operationId,
      route: input.route,
      ...(input.mastraMemoryTurn ? { mastraMemoryTurn: true } : {}),
      originUserMessageId: input.userMessageId,
      originAssistantMessageId: input.assistantMessageId,
      modelProviderId: input.providerId,
      modelId: input.modelId,
      endpointHash: input.endpointHash,
    };
    const oldRunId = input.supersede;
    let state: AgentRunState;
    if (oldRunId === undefined) {
      state = await native<AgentRunState>(
        scope,
        "agentRunStart",
        initialCheckpoint ? { ...payload, initialCheckpoint } : payload,
        runId,
      );
    } else {
      const old = scope.runs.get(oldRunId);
      async function supersede(oldRunId: string) {
        const previous = old
          ? { ...old.binding, ...old.state }
          : await readStatus(scope, oldRunId);
        if (
          previous?.status !== "interrupted" ||
          previous.projectId !== binding.projectId ||
          previous.chatSessionId !== binding.chatSessionId
        ) {
          throw new Error("AGENT_RUN_SESSION_MISMATCH");
        }
        const { started, discarded } = await native<{
          started: AgentRunState;
          discarded: AgentRunState;
        }>(
          scope,
          "agentRunStartSuperseding",
          { oldRunId, oldVersion: previous.version, newRun: payload },
          runId,
        );
        if (old) save(old, discarded);
        return started;
      }
      state = await enqueue(scope, old ?? oldRunId, () =>
        old ? mutate(old, () => supersede(oldRunId)) : supersede(oldRunId),
      );
    }
    if (scope !== workspace) throw new Error("AGENT_RUN_WORKSPACE_CHANGED");
    const run: TrackedRun = {
      binding,
      route: input.route,
      mastraMemoryTurn: input.mastraMemoryTurn === true,
      mastraMemoryEnabled: input.mastraMemoryEnabled === true,
      persistenceKey: {
        projectId: binding.projectId,
        chatSessionId: binding.chatSessionId,
        userMessageId: payload.originUserMessageId,
        assistantMessageId: payload.originAssistantMessageId,
      },
      state,
      // Mastra の段 0 以降の更新は記憶側の取引だけが行う。
      checkpoint:
        initialCheckpoint && "v" in initialCheckpoint.checkpoint
          ? { value: initialCheckpoint.checkpoint, step: 1 }
          : undefined,
      issuedProvenance: new Map(),
      dirty: false,
      pendingTransitions: 0,
    };
    scope.runs.set(runId, run);
    if (scope === workspace && !scope.quiescing && isEnabled())
      heartbeat?.ensureStarted();
    return run;
  }

  async function append(
    scope: Workspace,
    run: TrackedRun,
    entries: readonly AgentRunLedgerEntry[],
    publish = true,
    requireLive = false,
  ) {
    const executionId = entries[0]?.executionId;
    const existing =
      executionId === undefined ? undefined : scope.executions.get(executionId);
    const binding = existing ?? { run, recorded: false };
    if (executionId !== undefined) {
      if (existing === null || binding.run !== run) {
        scope.executions.set(executionId, null);
        throw new ExecutionCollisionError(true);
      }
      // Reserve before awaiting Native so another Run cannot append the same ID.
      scope.executions.set(executionId, binding);
    }
    try {
      await prepare(scope, run);
      if (
        executionId !== undefined &&
        scope.executions.get(executionId) === null
      ) {
        throw new ExecutionCollisionError(true);
      }
      if (requireLive && !activeStatuses.has(run.state.status)) {
        throw new RunNotLiveError();
      }
      const { runId } = run.state;
      await mutate(run, async () => {
        await native(
          scope,
          "agentRunAppendToolCalls",
          { runId, entries },
          runId,
        );
      });
      if (
        executionId !== undefined &&
        scope.executions.get(executionId) === null
      ) {
        throw new ExecutionCollisionError(false);
      }
      if (publish) binding.recorded = true;
      return binding;
    } catch (error) {
      if (
        executionId !== undefined &&
        !binding.recorded &&
        scope.executions.get(executionId) === binding
      ) {
        scope.executions.delete(executionId);
      }
      throw error;
    }
  }

  function addAudit(scope: Workspace, run: TrackedRun, executionId: string) {
    const { runId } = run.state;
    return mutate(run, async () => {
      await native(
        scope,
        "agentRunAddAuditExecutionId",
        { runId, executionId },
        runId,
      );
    });
  }

  async function writeResponseCheckpoint(
    scope: Workspace,
    run: TrackedRun,
    input: ResponseInput,
  ) {
    const current = run.checkpoint;
    const { status } = run.state;
    if (!current || scope !== workspace || !activeStatuses.has(status)) return;
    const recorded = current.value.conversation.find(
      ({ executionId }) => executionId === input.executionId,
    );
    // 同じ応答の再記録は何もしない。tool が違う再送は台帳だけが増えて会話が欠けるので、
    // 書けなかった扱いにする。
    if (
      recorded &&
      recorded.toolUseIds.length === input.toolUses.length &&
      recorded.toolUseIds.every((id, index) => id === input.toolUses[index]?.id)
    ) {
      return;
    }

    const tools: AgentRunCheckpointBatch["tools"] = new Map();
    let userQuestionCalls = 0;
    for (const { id, name } of input.toolUses) {
      if (name === "ask_user") userQuestionCalls += 1;
      // 同じ ID の tool が複数あれば、結果をどの呼出しに結ぶか確定できない。
      tools.set(id, tools.has(id) || !name ? undefined : { name });
    }
    await writeCheckpoint(
      scope,
      run,
      current.step,
      () =>
        recorded
          ? undefined
          : buildAgentRunResponseCheckpoint(current.value, input),
      {
        tools,
        totalCalls:
          (current.batch?.totalCalls ?? 0) +
          input.toolUses.length -
          userQuestionCalls,
        userQuestionCalls:
          (current.batch?.userQuestionCalls ?? 0) + userQuestionCalls,
      },
    );
  }

  async function writeCheckpoint(
    scope: Workspace,
    run: TrackedRun,
    previousStep: number,
    build: () => ReturnType<typeof buildAgentRunCutCheckpoint>,
    batch: AgentRunCheckpointBatch | undefined,
  ): Promise<boolean | "unchanged" | "injection_generation_mismatch"> {
    const { runId, status } = run.state;
    let expectedStatus = status;
    const step = previousStep + 1;
    try {
      const next = build();
      if (next === "injection_generation_mismatch") return next;
      if (next === null) return "unchanged";
      // 切れ目が一つでも欠けたら、後続の切れ目で上書きしない。
      const adoptedCreateIds = run.checkpoint?.adoptedCreateIds;
      run.checkpoint = undefined;
      if (next) {
        await native(
          scope,
          "agentRunWriteCheckpoint",
          {
            runId,
            step,
            ...next,
            digest: bindAdoptedCreateDigest(
              next.digest,
              runId,
              adoptedCreateIds,
            ),
          },
          runId,
        );
        run.checkpoint = {
          value: next.checkpoint,
          step,
          batch,
          adoptedCreateIds,
        };
        return true;
      }
    } catch (error) {
      run.checkpoint = undefined;
      const code = error instanceof Error ? error.message : undefined;
      if (
        code === "AGENT_RUN_CHECKPOINT_CANCELLED" ||
        code === "AGENT_RUN_TERMINAL"
      )
        return false;
      if (
        code === "AGENT_RUN_VERSION_OR_STATUS_MISMATCH" ||
        code === "AGENT_RUN_CHECKPOINT_STEP_MISMATCH"
      ) {
        const state = await readStatus(scope, runId).catch(() => undefined);
        if (state && !activeStatuses.has(state.status)) return false;
        expectedStatus = state?.status ?? status;
      }
    }

    // 再開可否だけを変える操作なので、失敗しても台帳と capability の判定を維持する。
    await native(
      scope,
      "agentRunMarkNotResumable",
      {
        runId,
        expectedStatus,
        reason: "checkpoint_write_failed",
      },
      runId,
    ).catch(() => undefined);
    return false;
  }

  async function lifecycle(
    key: LifecycleKey,
    op: (scope: Workspace, run: TrackedRun) => Promise<AgentRunState>,
    requireHandoff = true,
  ) {
    const scope = workspace;
    if (!scope.quiescing && !isEnabled()) return;
    const operation = scope.operations.get(operationKey(key));
    if (
      operation &&
      key.projectId !== undefined &&
      operation.binding.projectId !== key.projectId
    ) {
      return;
    }
    assertAdmission(scope);
    return byOperation(
      scope,
      key,
      async (run) => {
        if (requireHandoff && run.resumeAck?.timer !== undefined) return;
        return op(scope, run);
      },
      "transition",
    );
  }

  async function interruptRun(
    scope: Workspace,
    run: TrackedRun,
    reason: InterruptReason,
  ) {
    clearTimeout(run.resumeAck?.timer);
    run.interruptRequested = true;
    const { runId, version, status } = run.state;
    if (status === "interrupted") return run.state;
    if (status !== "finalizing") {
      return writeState(scope, run, "agentRunInterrupt", {
        runId,
        version,
        expectedStatus: status,
        reason,
      });
    }
    return mutate(run, async () => {
      let evidence: TurnPersistence | undefined;
      try {
        evidence = await readTurnPersistence?.(run.persistenceKey);
      } catch {
        // A failed read provides no evidence that either message was saved.
      }
      const result = await native<Recovery>(
        scope,
        "agentRunRecoverFinalizing",
        {
          runId,
          version,
          reason,
          userMessageComplete: evidence?.userMessageComplete ?? false,
          assistantMessageComplete: evidence?.assistantMessageComplete ?? false,
        },
        runId,
      );
      switch (result.outcome) {
        case "interrupted":
          return save(run, {
            runId: result.runId,
            version: result.version,
            status: "interrupted",
          });
        case "needs_stop_message_replay":
          // 回収と同じく、追跡中でも「流し直し待ち」として読めるようにする。
          scope.stopReplays.set(run.state.runId, run.state.version);
          return run.state;
        case "finalized":
          return save(run, result);
        case "skipped":
          throw new Error("AGENT_RUN_VERSION_OR_STATUS_MISMATCH");
      }
    });
  }

  async function interruptKnown(
    scope: Workspace,
    reason: InterruptReason,
    senderId?: number,
  ) {
    const cleanups = [...scope.resumeCleanup].flatMap(([runId, cleanup]) =>
      senderId === undefined || cleanup.senderId === senderId
        ? [
            enqueue(scope, runId, cleanup.retry).then(
              () => undefined,
              () => runId,
            ),
          ]
        : [],
    );
    const results = await track(
      scope,
      Promise.all([
        ...cleanups,
        ...[...scope.operations.values()]
          .filter(
            ({ binding }) =>
              senderId === undefined || binding.senderId === senderId,
          )
          .map(async (operation) => {
            const run = operation.run ?? (await operation.ready);
            if (!run || terminalStatuses.has(run.state.status)) return;
            try {
              const state = await scheduleRun(
                scope,
                run,
                "transition",
                () => interruptRun(scope, run, reason),
                enqueue,
              );
              if (state.status === "finalizing") return state.runId;
            } catch {
              if (!terminalStatuses.has(run.state.status))
                return run.state.runId;
            }
          }),
      ]),
    );
    return results.filter((runId) => runId !== undefined);
  }

  async function interruptAdmitted(reason: InterruptReason, senderId?: number) {
    const scope = workspace;
    if (!scope.quiescing && !isEnabled()) return [];
    assertAdmission(scope);
    return interruptKnown(scope, reason, senderId);
  }

  async function quiesce(scope: Workspace, reason?: InterruptReason) {
    scope.quiescing = true;
    heartbeat?.stop();
    if (reason === "app_shutdown") {
      // 同じ回の先行書込みだけを待ち、他の回の処理で終了期限を使い切る前に閉じる。
      // 一件の失敗で他の回の終了を打ち切らず、未確定の回は interruptKnown で再照合する。
      await Promise.allSettled(
        [...scope.runs.values()]
          .filter(
            (run) =>
              run.detachedApprovalPending && run.state.status === "running",
          )
          .map((run) =>
            scheduleRun(
              scope,
              run,
              "transition",
              () => interruptRun(scope, run, reason),
              enqueue,
            ),
          ),
      );
    }
    while (scope.pending.size > 0) {
      await Promise.allSettled(scope.pending);
    }
  }

  function interruptForSwitch(scope: Workspace, reason: InterruptReason) {
    releaseApprovalWaits(() => approvalRuns?.closeAll());
    scope.switching ??= quiesce(scope, reason)
      .then(() => {
        if (scope !== workspace) throw new Error("AGENT_RUN_WORKSPACE_CHANGED");
        return isEnabled() ? interruptKnown(scope, reason) : [];
      })
      .finally(() => {
        scope.switching = undefined;
      });
    return scope.switching;
  }

  function forgetAll() {
    heartbeat?.stop();
    for (const run of workspace.runs.values()) {
      clearTimeout(run.resumeAck?.timer);
      if (run.mastraMemoryTurn) forgetReturnedMastraRun(run.binding);
    }
    workspace.operations.clear();
    workspace.runs.clear();
    workspace.executions.clear();
    workspace.refused.clear();
    workspace = createWorkspace();
  }

  async function recoverWorkspace({
    minActivityAgeSecs,
  }: {
    minActivityAgeSecs: number;
  }): Promise<WorkspaceRecovery> {
    if (!isEnabled()) return { kind: "skipped", reason: "not_recording" };
    const scope = workspace;
    if (scope.quiescing) return { kind: "skipped", reason: "quiescing" };

    return track(scope, recover(scope, minActivityAgeSecs));
  }

  async function recover(
    scope: Workspace,
    minActivityAgeSecs: number,
  ): Promise<WorkspaceRecovery> {
    function recoverySkip() {
      if (scope !== workspace)
        return { kind: "skipped", reason: "workspace_changed" } as const;
      if (scope.quiescing)
        return { kind: "skipped", reason: "quiescing" } as const;
      if (!isEnabled())
        return { kind: "skipped", reason: "not_recording" } as const;
    }

    const fallback = "AGENT_RUN_RECOVERY_FAILED";
    function recoveryErrorCode(error: unknown) {
      const message = error instanceof Error ? error.message : error;
      const leadingCode =
        typeof message === "string"
          ? /^AGENT_RUN_[A-Z0-9_]+\b/u.exec(message)?.[0]
          : undefined;
      return parseAgentRunErrorCode(leadingCode) ?? fallback;
    }

    if (!backend.agentRunListFinalizing || !backend.agentRunRecover) {
      return { kind: "skipped", reason: "native_error", code: fallback };
    }

    try {
      const listed = await backend.agentRunListFinalizing({});
      let skipped = recoverySkip();
      if (skipped) return skipped;
      const finalizing = JSON.parse(listed) as FinalizingRun[];

      const finalizingEvidence: (Pick<Recovery, "runId" | "version"> &
        TurnPersistence)[] = [];
      for (const run of finalizing) {
        if (run.ownedByCaller) continue;
        const { runId, version } = run;
        const statusJson = await backend.agentRunGetStatus({ runId });
        skipped = recoverySkip();
        if (skipped) return skipped;
        const status = JSON.parse(statusJson) as StatusRead | null;
        if (!status || !readTurnPersistence) continue;

        let persistence: TurnPersistence | undefined;
        try {
          persistence = await readTurnPersistence({
            projectId: status.projectId,
            chatSessionId: status.chatSessionId,
            userMessageId: run.originUserMessageId,
            assistantMessageId: run.originAssistantMessageId,
          });
        } catch {
          // Leave unreadable Runs eligible for recovery on the next workspace open.
        }
        skipped = recoverySkip();
        if (skipped) return skipped;
        const { userMessageComplete, assistantMessageComplete } =
          persistence ?? {};
        if (
          typeof userMessageComplete === "boolean" &&
          typeof assistantMessageComplete === "boolean"
        ) {
          finalizingEvidence.push({
            runId,
            version,
            userMessageComplete,
            assistantMessageComplete,
          });
        }
      }

      const recovered = await backend.agentRunRecover({
        minActivityAgeSecs,
        finalizingEvidence,
      });
      skipped = recoverySkip();
      if (skipped) return skipped;
      const owners = JSON.parse(recovered) as OwnerRecovery[];

      const results: Pick<Recovery, "runId" | "outcome">[] = [];
      const stopReplays = new Map<string, number>();
      let ownerFailures = 0;
      for (const owner of owners) {
        if (owner.outcome === "failed") ownerFailures++;
        else {
          for (const { runId, version, outcome } of owner.results) {
            if (outcome === "needs_stop_message_replay")
              stopReplays.set(runId, version);
            results.push({ runId, outcome });
          }
        }
      }
      const listedOwned = await backend.agentRunListOwned?.({});
      skipped = recoverySkip();
      if (skipped) return skipped;
      const ownRuns =
        listedOwned === undefined
          ? []
          : (JSON.parse(listedOwned) as OwnedRun[]);
      const ownLeftovers: Pick<Recovery, "runId" | "outcome">[] = [];
      for (const run of ownRuns) {
        const { runId, status, version } = run;
        if (status === "interrupted") continue;
        // Native can list a new Run before start registers its runId.
        if (
          scope.runs.has(runId) ||
          scope.resumingRuns.has(runId) ||
          [...scope.operations.values()].some(
            ({ binding }) =>
              binding.chatSessionId === run.chatSessionId &&
              binding.operationId === run.turnId,
          )
        )
          continue;

        const write = { runId, version, reason: "workspace_switched" };
        try {
          let reply: string;
          if (status === "finalizing") {
            const assistantMessageId = run.originAssistantMessageId;
            if (!readTurnPersistence || !assistantMessageId) continue;
            const persistence = await readTurnPersistence({
              projectId: run.projectId,
              chatSessionId: run.chatSessionId,
              userMessageId: run.originUserMessageId,
              assistantMessageId,
            });
            skipped = recoverySkip();
            if (skipped) return skipped;
            const { userMessageComplete, assistantMessageComplete } =
              persistence ?? {};
            if (
              typeof userMessageComplete !== "boolean" ||
              typeof assistantMessageComplete !== "boolean"
            )
              continue;
            reply = await backend.agentRunRecoverFinalizing({
              ...write,
              userMessageComplete,
              assistantMessageComplete,
            });
          } else {
            reply = await backend.agentRunInterrupt({
              ...write,
              expectedStatus: status,
            });
          }
          skipped = recoverySkip();
          if (skipped) return skipped;
          const result =
            status === "finalizing"
              ? (JSON.parse(reply) as Recovery)
              : undefined;
          ownLeftovers.push({
            runId,
            outcome: result?.outcome ?? "interrupted",
          });
          if (
            result?.outcome === "needs_stop_message_replay" &&
            result.runId === runId &&
            result.version === version
          )
            stopReplays.set(runId, version);
        } catch (error) {
          skipped = recoverySkip();
          if (skipped) return skipped;
          logger?.warn(recoveryErrorCode(error));
        }
      }
      for (const [runId, version] of stopReplays)
        scope.stopReplays.set(runId, version);
      return { kind: "done", results, ownLeftovers, ownerFailures };
    } catch (error) {
      const skipped = recoverySkip();
      if (skipped) return skipped;
      return {
        kind: "skipped",
        reason: "native_error",
        code: recoveryErrorCode(error),
      };
    }
  }

  return {
    openInterruptedRun() {
      const scope = workspace;
      return {
        isCurrent: () => scope === workspace && !scope.quiescing && isEnabled(),
        isDriving(runId, chatSessionId, turnId, interruptedVersion) {
          // 会話の新規送信は、元の回の再開・破棄待ちにも割り込ませない。
          if (
            turnId === undefined &&
            (scope.tails.has(runId) || scope.resumeCleanup.has(runId))
          )
            return true;
          // 中断の受領後も runs に残る。Native と同じ版だと確かめた時だけ除く。
          const run = scope.runs.get(runId);
          if (
            run &&
            (run.state.status !== "interrupted" ||
              run.state.version !== interruptedVersion ||
              run.dirty ||
              run.pendingTransitions > 0)
          )
            return true;
          return [...scope.operations.values()].some(
            ({ binding, ready }) =>
              binding.chatSessionId === chatSessionId &&
              (turnId === undefined || binding.operationId === turnId) &&
              scope.pending.has(ready),
          );
        },
        needsStopReplay: (runId, version) =>
          scope.stopReplays.get(runId) === version,
        read(method, payload) {
          assertAdmission(scope);
          const read = backend[method];
          if (!read) throw new Error("AGENT_RUN_READ_UNAVAILABLE");
          return read.call(backend, payload);
        },
        assertCloseAdmission: () => assertAdmission(scope),
        enqueueClose(runId, work) {
          assertAdmission(scope);
          return enqueue(scope, runId, work);
        },
        enqueueResume(runId, work) {
          assertAdmission(scope);
          scope.pendingResumes++;
          return enqueue(scope, runId, async () => {
            scope.resumingRuns.add(runId);
            try {
              return await work();
            } finally {
              scope.resumingRuns.delete(runId);
            }
          }).finally(() => {
            scope.pendingResumes--;
          });
        },
        claim(input, gate) {
          assertAdmission(scope);
          return native<unknown>(
            scope,
            "agentRunClaim",
            { ...input, gate },
            input.runId,
          );
        },
        async markHidden(runId, expectedStatus) {
          assertAdmission(scope);
          await native(
            scope,
            "agentRunMarkNotResumable",
            {
              runId,
              expectedStatus,
              reason: "hidden_source_read",
            },
            runId,
          );
        },
        async interruptClaim(input, sameWorkspace) {
          const interrupt = async () => {
            if (!sameWorkspace()) return;
            const { runId, projectId, chatSessionId, expectedVersion } = input;
            const state = await readStatus(scope, runId);
            if (
              !sameWorkspace() ||
              !state?.ownedByCaller ||
              state.runId !== runId ||
              state.version !== expectedVersion + 1 ||
              state.projectId !== projectId ||
              state.chatSessionId !== chatSessionId ||
              !activeStatuses.has(state.status)
            )
              return;
            const interrupted = await native<unknown>(
              scope,
              "agentRunInterrupt",
              {
                runId,
                version: state.version,
                expectedStatus: state.status,
                reason: "renderer_lost",
              },
              runId,
            );
            if (
              !isAgentRunReadRecord(interrupted) ||
              interrupted.runId !== runId ||
              interrupted.status !== "interrupted" ||
              interrupted.version !== state.version + 1
            )
              throw new Error("AGENT_RUN_RECORDER_FAILED");
          };
          try {
            await interrupt();
          } catch {
            const retry = async () => {
              await interrupt();
              scope.resumeCleanup.delete(input.runId);
            };
            scope.resumeCleanup.set(input.runId, {
              senderId: input.senderId,
              retry,
            });
            await retry();
          }
        },
        resumeOperation(input, fingerprint) {
          const op = scope.operations.get(operationKey(input));
          if (!op) return "new";
          const run = op.run;
          return run?.resumeAck &&
            !run.interruptRequested &&
            !run.dirty &&
            run.pendingTransitions === 0 &&
            isResumeAckStatus(run.state.status) &&
            run.state.runId === input.runId &&
            run.state.version === input.expectedVersion + 1 &&
            op.startFingerprint === fingerprint
            ? "replay"
            : "conflict";
        },
        adoptResume(
          input,
          fingerprint,
          checkpoint,
          claimAt,
          endpoint,
          ledger,
          executionId,
        ) {
          assertAdmission(scope);
          const {
            runId,
            expectedVersion,
            senderId,
            operationId,
            projectId,
            chatSessionId,
            status = "running",
            approval,
          } = input;
          const key = operationKey(input);
          if (scope.operations.has(key))
            throw new Error("AGENT_RUN_VERSION_OR_STATUS_MISMATCH");
          const previous = scope.runs.get(runId);
          if (previous) {
            clearTimeout(previous.resumeAck?.timer);
            const oldOperation = scope.operations.get(
              operationKey(previous.binding),
            );
            if (oldOperation) {
              oldOperation.run = undefined;
              oldOperation.ready = Promise.resolve(undefined);
            }
            for (const [id, execution] of scope.executions)
              if (execution?.run === previous) scope.executions.delete(id);
          }
          scope.stopReplays.delete(runId);
          const binding = { senderId, operationId, projectId, chatSessionId };
          const { user, assistant } = checkpoint.value.origin;
          const run: TrackedRun = {
            binding,
            route: "legacy",
            mastraMemoryTurn: false,
            mastraMemoryEnabled: false,
            state: { runId, version: expectedVersion + 1, status },
            persistenceKey: {
              projectId,
              chatSessionId,
              userMessageId: user.id,
              assistantMessageId: assistant.id,
            },
            checkpoint: ledger
              ? {
                  ...checkpoint,
                  batch: buildAgentRunAdoptBatch(checkpoint.value, ledger),
                }
              : checkpoint,
            issuedProvenance: new Map(),
            dirty: false,
            pendingTransitions: 0,
          };
          const deadlineAt = claimAt + AGENT_RUN_RESUME_ACK_DEADLINE_MS;
          const timer = setTimeout(
            () => {
              if (
                scope !== workspace ||
                scope.quiescing ||
                scope.runs.get(runId) !== run ||
                !isResumeAckStatus(run.state.status) ||
                run.interruptRequested
              )
                return;
              const interrupt = () =>
                scheduleRun(
                  scope,
                  run,
                  "transition",
                  () => interruptRun(scope, run, "renderer_lost"),
                  enqueue,
                );
              void interrupt()
                .catch(() => {
                  if (scope === workspace && !scope.quiescing)
                    return interrupt();
                })
                .catch(() => undefined);
            },
            Math.max(0, deadlineAt - performance.now()),
          );
          timer.unref();
          run.resumeAck = { deadlineAt, timer, executionId, approval };
          scope.runs.set(runId, run);
          scope.operations.set(key, {
            binding,
            startFingerprint: fingerprint,
            assistantMessageId: assistant.id,
            ready: Promise.resolve(run),
            run,
            resumeEndpoint: endpoint,
          });
          ensureHeartbeat(scope);
        },
        setResumeSendTargets(runId, targets, binding) {
          const run = scope.runs.get(runId);
          if (!run?.resumeAck) throw new RunNotLiveError();
          run.resumeSend = { targets, binding };
        },
        async close(input) {
          assertAdmission(scope);
          const { runId, version, status } = input;
          const discard = status === "discarded";
          const write = !discard
            ? backend.agentRunFinishFinalizing
            : input.discardMode === "unfinished"
              ? backend.agentRunDiscardUnfinished
              : backend.agentRunDiscard;
          if (!write) throw new Error("AGENT_RUN_CLOSE_UNAVAILABLE");
          const payload = discard
            ? {
                runId,
                version,
                ...(input.discardMode === "replyOnly"
                  ? { replyOnly: true }
                  : {}),
              }
            : input.minActivityAgeSecs === undefined
              ? { runId, version }
              : {
                  runId,
                  version,
                  minActivityAgeSecs: input.minActivityAgeSecs,
                };
          const result: unknown = JSON.parse(
            await write.call(backend, payload),
          );
          if (!isAgentRunReadRecord(result) || result.runId !== runId)
            throw new Error("AGENT_RUN_CLOSE_UNAVAILABLE");
          if (
            !discard &&
            result.outcome === "skipped" &&
            result.version === version &&
            result.reason === "AGENT_RUN_ACTIVITY_TOO_RECENT"
          )
            throw new Error(result.reason);
          if (
            "outcome" in result ||
            result.status !== status ||
            !isAgentRunReadVersion(result.version) ||
            result.version !== version + 1
          )
            throw new Error("AGENT_RUN_CLOSE_UNAVAILABLE");
          const run = scope.runs.get(runId);
          if (run) save(run, { runId, version: result.version, status });
          scope.stopReplays.delete(runId);
          return discard ? "discarded" : "finished";
        },
      };
    },

    hasPendingResume: () =>
      workspace.pendingResumes > 0 ||
      workspace.resumeCleanup.size > 0 ||
      [...workspace.runs.values()].some(
        ({ resumeAck, state: { status } }) =>
          resumeAck !== undefined &&
          status !== "interrupted" &&
          !terminalStatuses.has(status),
      ),

    prepareResumeSend(key, context) {
      const scope = workspace;
      const operation = scope.operations.get(operationKey(key));
      const endpoint = operation?.resumeEndpoint;
      if (!endpoint) return;
      const run = operation.run;
      const send = run?.resumeSend;
      const assertRunning = () => {
        if (
          scope !== workspace ||
          scope.quiescing ||
          !isEnabled() ||
          operation.run !== run ||
          run?.binding.projectId !== key.projectId ||
          run?.state.status !== "running" ||
          !run.resumeAck ||
          run.resumeAck.timer !== undefined ||
          run.interruptRequested ||
          run.pendingTransitions > 0 ||
          run.dirty
        ) {
          throw new Error("再開した回は送信できません");
        }
      };
      const checkCurrent = () => {
        assertRunning();
        if (send && !context.isCurrent(send.binding))
          throw new RunNotLiveError();
      };
      const assertCurrent = (settings: unknown, args: CommandArgs) => {
        checkCurrent();
        const binding = resolveAgentRunBinding(settings, {
          provider: args.provider,
          model: args.model === "" ? undefined : args.model,
          endpointId: args.endpointId === "" ? undefined : args.endpointId,
        });
        if (
          binding?.providerId !== endpoint.providerId ||
          binding?.endpointHash !== endpoint.endpointHash
        ) {
          throw new Error("再開した回の接続先が変わりました");
        }
      };
      if (!run || !send) return { assertCurrent };
      const port = this.openInterruptedRun();
      const reread = async () => {
        assertRunning();
        let hidden = false;
        try {
          const { recheckResumeSend } =
            await import("./agentRunResumeBatchCandidate.js");
          if (!context.backend) throw new RunNotLiveError();
          const result = await recheckResumeSend(
            context.backend,
            context.callerIdentity,
            checkCurrent,
            run.binding.projectId,
            run.state.runId,
            send.targets,
          );
          if (result === "continue") return;
          hidden = result === "blocked_hidden";
        } catch {
          // 読みの失敗は非公開の根拠にしない。
        }
        if (port.isCurrent() && operation.run === run) {
          await scheduleRun(
            scope,
            run,
            "transition",
            async () => {
              if (run.state.status !== "running") return;
              try {
                if (hidden) await port.markHidden(run.state.runId, "running");
              } finally {
                await interruptRun(scope, run, "renderer_lost");
              }
            },
            enqueue,
          );
        }
        throw new Error("再開した回は送信できません");
      };
      return { reread, assertCurrent };
    },

    async acknowledgeResume(key, providerAllowed, openApproval) {
      const scope = workspace;
      if (!isEnabled() || scope.quiescing) return false;
      const run = scope.operations.get(operationKey(key))?.run;
      const ack = run?.resumeAck;
      if (!ack || run.binding.projectId !== key.projectId) return false;
      if (providerAllowed && ack.pending) return ack.pending;
      const { runId, version } = run.state;
      const isLive = () =>
        scope === workspace &&
        isEnabled() &&
        scope.runs.get(runId) === run &&
        isResumeAckStatus(run.state.status);
      const canAcknowledge = () =>
        isLive() &&
        run.state.version === version &&
        !scope.quiescing &&
        !run.interruptRequested &&
        !run.dirty &&
        run.pendingTransitions === 0;
      if (!providerAllowed) {
        if (!canAcknowledge()) return false;
        await lifecycle(
          key,
          (scope, run) => interruptRun(scope, run, "renderer_lost"),
          false,
        );
        return false;
      }
      if (ack.result !== undefined) return ack.result && canAcknowledge();
      const { executionId } = ack;
      const { executions } = scope;
      const { senderId, operationId, projectId, routeDeadlineAt } = key;
      let registeredExecution: ExecutionBinding | undefined;
      ack.pending = recordResumeAck({
        ack,
        runId,
        routeDeadlineAt,
        openApproval,
        canAcknowledge,
        enqueue: (work) => enqueue(scope, runId, work),
        registerExecution() {
          if (executionId === undefined) return;
          const existing = executions.get(executionId);
          if (existing === undefined || existing?.run === run) {
            registeredExecution = existing ?? { run, recorded: true };
            registeredExecution.recorded = true;
            executions.set(executionId, registeredExecution);
          } else if (existing !== null) {
            executions.set(executionId, null);
          }
        },
        async persist() {
          const current = run.checkpoint;
          if (!current) return false;
          return (
            (await writeCheckpoint(
              scope,
              run,
              current.step,
              () => prepareAgentRunCheckpoint(current.value),
              current.batch,
            )) === true
          );
        },
        closeApproval: () =>
          approvalRuns?.close(
            { senderId, operationId, projectId },
            "interrupted",
          ),
        async interrupt() {
          if (
            executionId !== undefined &&
            registeredExecution &&
            executions.get(executionId) === registeredExecution
          )
            executions.delete(executionId);
          // 先に積まれた停止と切り替えには、その経路の中断理由を使わせる。
          await enqueue(scope, runId, async () => {
            if (isLive() && !scope.switching) {
              try {
                await interruptRun(scope, run, "renderer_lost");
              } catch {
                await prepare(scope, run);
                if (isLive()) await interruptRun(scope, run, "renderer_lost");
              }
            }
          });
        },
      }).then((result) => {
        ack.result = result;
        ack.pending = undefined;
        return result;
      });
      return ack.pending;
    },

    recoverWorkspace,

    resolveMastraMemoryRun(key, waiting) {
      if (!isEnabled() || workspace.quiescing) return undefined;
      const run = workspace.operations.get(operationKey(key))?.run;
      if (
        !run?.mastraMemoryTurn ||
        run.detachedApprovalFailed ||
        run.dirty ||
        run.pendingTransitions > 0 ||
        (run.state.status !== "running" && run.state.status !== waiting) ||
        run.binding.projectId !== key.projectId ||
        run.binding.chatSessionId !== key.chatSessionId ||
        run.persistenceKey.assistantMessageId !== key.assistantMessageId
      )
        return undefined;
      return run.state.runId;
    },
    async start(input) {
      const scope = workspace;
      const refused = { kind: "unrecorded", cause: "other" } as const;
      if (scope.quiescing) return refused;
      if (!isEnabled()) return { kind: "not_recording" };
      const { w0, userMessage } = input;
      let initialCheckpoint: InitialCheckpoint;
      if (input.mastraOrigin !== undefined) {
        if (
          input.route !== "mastra" ||
          !input.mastraMemoryTurn ||
          input.supersede !== undefined ||
          w0 !== undefined
        )
          return refused;
        const checkpoint = {
          format: "mastra-resume-1" as const,
          origin: structuredClone(input.mastraOrigin),
        };
        initialCheckpoint = {
          checkpoint,
          digest: sha256Hex(canonicalJson(checkpoint)),
        };
      } else if (w0 !== undefined) {
        if (
          input.route !== "legacy" ||
          input.mastraMemoryTurn ||
          input.supersede !== undefined ||
          userMessage === undefined
        ) {
          return refused;
        }
        initialCheckpoint = buildInitialAgentRunCheckpoint({
          ...input,
          w0,
          userMessage,
        });
        if (!initialCheckpoint) return refused;
      }
      const { senderId, operationId, projectId, chatSessionId } = input;
      const fields = {
        projectId,
        chatSessionId,
        route: input.route,
        mastraMemoryTurn: input.mastraMemoryTurn ?? false,
        mastraMemoryEnabled: input.mastraMemoryEnabled === true,
        userMessageId: input.userMessageId,
        assistantMessageId: input.assistantMessageId,
        providerId: input.providerId,
        modelId: input.modelId,
        endpointHash: input.endpointHash,
        supersede: input.supersede,
      };
      const startFingerprint = JSON.stringify({
        ...fields,
        // 従来の入力も JSON 化して照合し、単独のサロゲートを置換文字と区別する。
        userMessage:
          initialCheckpoint?.digest ??
          (userMessage === undefined
            ? undefined
            : sha256Hex(JSON.stringify(userMessage))),
      });
      const key = operationKey(input);
      let operation = scope.operations.get(key);
      if (!operation) {
        const binding = { senderId, operationId, projectId, chatSessionId };
        const pending: Operation = {
          binding,
          startFingerprint,
          assistantMessageId: fields.assistantMessageId,
          ready: track(
            scope,
            Promise.resolve()
              .then(async () => {
                const run = await startRun(
                  scope,
                  { senderId, operationId, ...fields },
                  binding,
                  initialCheckpoint,
                );
                pending.run = run;
                return run;
              })
              .catch((error: unknown) => {
                if (error instanceof NativeStartError)
                  pending.startFailure = error.startFailure;
                return undefined;
              }),
          ),
        };
        operation = pending;
        scope.operations.set(key, operation);
      }
      if (operation.startFingerprint !== startFingerprint) return refused;
      // 開始待ちの通知は元の結果を共有し、確定済みの checkpoint 付き開始だけ再確認する。
      const replay =
        initialCheckpoint !== undefined && !scope.pending.has(operation.ready);
      const run = await operation.ready;
      if (scope !== workspace) return refused;
      if (!run)
        return { kind: "unrecorded", cause: operation.startFailure ?? "other" };
      if (
        replay &&
        (scope.runs.get(run.state.runId) !== run ||
          run.dirty ||
          run.pendingTransitions > 0 ||
          !activeStatuses.has(run.state.status))
      )
        return refused;
      return { kind: "recorded", runId: run.state.runId };
    },

    async recordResponse(input) {
      const scope = workspace;
      if (scope.quiescing) {
        const operation = scope.operations.get(operationKey(input));
        if (
          operation &&
          operation.binding.projectId === input.projectId &&
          operation.assistantMessageId === input.chatMessageId &&
          isEnabled()
        ) {
          scope.refused.add(operation.run ?? operation);
        }
        return "failed";
      }
      if (!isEnabled()) return "not_recording";
      const { executionId, chatMessageId, model, toolUses } = input;
      try {
        return await byOperation(
          scope,
          input,
          async (run) => {
            if (
              run.resumeAck?.timer !== undefined ||
              chatMessageId !== run.persistenceKey.assistantMessageId
            )
              return "failed";
            const withValidId = toolUses.filter(
              ({ id }) =>
                typeof id === "string" && id !== "" && id === id.trim(),
            );
            const idsAreValid = withValidId.length === toolUses.length;
            const validToolUses = withValidId.filter(
              ({ inputUnreadable }) => !inputUnreadable,
            );
            const isActive = async () => {
              await prepare(scope, run);
              return (
                toolUses.length === 0 || activeStatuses.has(run.state.status)
              );
            };
            const markNotResumable = () =>
              writeState(scope, run, "agentRunMarkNotResumable", {
                runId: run.state.runId,
                expectedStatus: run.state.status,
                reason: "ledger_write_failed",
              });
            const previous = scope.executions.get(executionId);
            if (previous?.run === run && previous.recorded) {
              scope.executions.set(executionId, { run, recorded: false });
            }
            // 引数を読めない呼び出しは、道具の入口で断られて実行されない。台帳に載せない代わりに、
            // 再開できない印を先に書く（追記の直後に止まっても、その回を再開の対象にしない）。
            const markFirst =
              idsAreValid && validToolUses.length !== toolUses.length;
            if (markFirst) {
              if (!(await isActive())) return "failed";
              await markNotResumable();
            }
            let result: ResponseResult = "recorded";
            let binding: ExecutionBinding | undefined;
            try {
              if (run.route === "mastra" && !idsAreValid) {
                result = "marked_not_resumable";
              } else if (validToolUses.length === 0) {
                await prepare(scope, run);
                await addAudit(scope, run, executionId);
              } else {
                const entries = validToolUses.map(
                  ({ id, name, input }): AgentRunLedgerEntry => ({
                    toolCallId: id,
                    name,
                    canonicalArgs: ledgerArgs(run, name, input),
                    argsDigest:
                      toolInputDigest(name, input) ??
                      sha256Hex(canonicalJson(input)),
                    executionId,
                    chatMessageId,
                    mainOwnedProvenanceId: "",
                    model,
                    capabilityState: "not_issued",
                    executionState: "pending",
                  }),
                );
                binding = await append(scope, run, entries, false, true);
              }
            } catch (error) {
              if (
                error instanceof RunNotLiveError ||
                (error instanceof ExecutionCollisionError &&
                  !error.beforeAppend)
              ) {
                return "failed";
              }
              result =
                validToolUses.length === 0 && !markFirst
                  ? "failed"
                  : "marked_not_resumable";
            }
            if (
              result === "marked_not_resumable" ||
              validToolUses.length !== toolUses.length
            ) {
              if (!(await isActive())) return "failed";
              if (!markFirst) await markNotResumable();
            }
            if (
              result !== "failed" &&
              (!binding || scope.executions.get(executionId) === binding)
            ) {
              await writeResponseCheckpoint(scope, run, input);
            }
            if (binding) {
              if (scope.executions.get(executionId) !== binding)
                return "failed";
              binding.recorded = true;
            }
            return result;
          },
          "unchecked",
        );
      } catch {
        return "failed";
      }
    },

    async recordCheckpointCut(key, cut) {
      if (!isEnabled()) return "not_recording";
      const scope = workspace;
      if (scope.quiescing) return "unrecorded";
      try {
        return await byOperation(
          scope,
          key,
          async (run) => {
            if (
              scope.quiescing ||
              run.resumeAck?.timer !== undefined ||
              !run.checkpoint ||
              !activeStatuses.has(run.state.status)
            )
              return "unrecorded";
            await prepare(scope, run);
            const current = run.checkpoint;
            if (
              scope.quiescing ||
              !current ||
              !activeStatuses.has(run.state.status)
            )
              return "unrecorded";
            const result = await writeCheckpoint(
              scope,
              run,
              current.step,
              () =>
                buildAgentRunCutCheckpoint(current.value, current.batch, cut),
              current.batch,
            );
            return result === true || result === "unchanged"
              ? "recorded"
              : "unrecorded";
          },
          "unchecked",
        );
      } catch {
        return "unrecorded";
      }
    },

    async recordSubagentExecution(input) {
      const scope = workspace;
      if (!scope.quiescing && !isEnabled()) return;
      assertAdmission(scope);
      await byOperation(scope, input, (run) =>
        addAudit(scope, run, input.executionId),
      );
    },

    beginFinalizing(key, target, assistantMessageId) {
      return lifecycle(key, async (scope, run) => {
        const { runId, version, status } = run.state;
        if (status === "interrupted" || status === "finalizing") {
          throw new Error("AGENT_RUN_VERSION_OR_STATUS_MISMATCH");
        }
        return writeState(scope, run, "agentRunBeginFinalizing", {
          runId,
          version,
          expectedStatus: status,
          target,
          assistantMessageId,
        });
      });
    },

    finishFinalizing(key) {
      return lifecycle(key, (scope, run) =>
        mutate(run, async () => {
          const { runId, version } = run.state;
          const state = await native<AgentRunState | Recovery>(
            scope,
            "agentRunFinishFinalizing",
            { runId, version },
            runId,
          );
          if ("outcome" in state) {
            throw new Error("AGENT_RUN_VERSION_OR_STATUS_MISMATCH");
          }
          return save(run, state);
        }),
      );
    },

    finishWithoutMessages(key, target) {
      return lifecycle(key, (scope, run) => {
        // DR-A3-31 Q16 の失敗では、依頼文を含む checkpoint を保持する。
        if (
          run.resumeAck &&
          (target === "provider_error" ||
            target === "timeout" ||
            target === "context_window_exceeded")
        )
          return interruptRun(scope, run, "renderer_lost");
        return writeState(scope, run, "agentRunFinishWithoutMessages", {
          runId: run.state.runId,
          expectedVersion: run.state.version,
          target,
        });
      });
    },

    interrupt(key, reason) {
      return lifecycle(
        key,
        (scope, run) => interruptRun(scope, run, reason),
        false,
      );
    },

    interruptAll(reason) {
      releaseApprovalWaits(() => approvalRuns?.closeAll());
      return interruptAdmitted(reason);
    },

    interruptSender(senderId, reason) {
      releaseApprovalWaits(() => approvalRuns?.closeSender(senderId));
      return interruptAdmitted(reason, senderId);
    },

    async beginSwitch(reason) {
      const scope = workspace;
      scope.switchLeases += 1;
      let resumed = false;
      const resume: AgentRunSwitchLease["resume"] = async (success) => {
        if (resumed || scope !== workspace) return;
        resumed = true;
        scope.switchLeases -= 1;
        if (success) {
          forgetAll();
          return;
        }
        if (scope.switchLeases !== 0) return;

        const refused = new Set(
          [...scope.refused]
            .map((target) => ("ready" in target ? target.run : target))
            .filter((run) => run !== undefined),
        );
        scope.refused.clear();
        // Queue each mark before reopening so later writes on that Run wait for it.
        const marks = [...refused].map((run) =>
          enqueue(scope, run, async () => {
            const { runId, status } = run.state;
            if (!activeStatuses.has(status)) return;
            await writeState(scope, run, "agentRunMarkNotResumable", {
              runId,
              expectedStatus: status,
              reason: "ledger_write_failed",
            });
          }),
        );
        scope.quiescing = false;
        ensureHeartbeat(scope);
        // Native logs write errors, and mutate leaves the Run dirty for the next read.
        await Promise.allSettled(marks);
      };

      try {
        const unsettled = await interruptForSwitch(scope, reason);
        if (scope !== workspace) throw new Error("AGENT_RUN_WORKSPACE_CHANGED");
        return { unsettled, resume };
      } catch (error) {
        await resume(false);
        throw error;
      }
    },

    interruptForSwitch(reason) {
      return interruptForSwitch(workspace, reason);
    },

    quiesce() {
      return quiesce(workspace);
    },

    forgetAll,

    openApproval({ detached, ...input }) {
      if (detached) {
        return writeDetachedApproval<
          AgentRunState & { interactionVersion: number }
        >(
          input.runId,
          input.expectedVersion,
          () => backend.agentRunOpenDetachedApproval?.(input),
          true,
        );
      }
      return fromPort(
        input.runId,
        (scope, run) =>
          writeState<AgentRunState & { interactionVersion: number }>(
            scope,
            run,
            "agentRunOpenApproval",
            input,
          ),
        "transition",
      );
    },

    decideApproval({ expectedVersion, detached, ...input }) {
      if (detached) {
        return writeDetachedApproval(input.runId, expectedVersion, () =>
          backend.agentRunDecideDetachedApproval?.({
            ...input,
            runVersion: expectedVersion,
            executionId: detached.executionId,
            toolCallId: detached.toolCallId,
          }),
        );
      }
      return fromPort(
        input.runId,
        (scope, run) =>
          writeState(scope, run, "agentRunDecideApproval", {
            ...input,
            runVersion: expectedVersion,
          }),
        "transition",
      );
    },

    invalidateApproval({ expectedVersion, outcome, detached, ...input }) {
      if (detached) {
        const method =
          outcome === "expired"
            ? "agentRunExpireDetachedApproval"
            : "agentRunInvalidateDetachedApproval";
        return writeDetachedApproval(input.runId, expectedVersion, () =>
          backend[method]?.({
            ...input,
            runVersion: expectedVersion,
            executionId: detached.executionId,
            toolCallId: detached.toolCallId,
          }),
        );
      }
      return fromPort(
        input.runId,
        (scope, run) =>
          writeState(scope, run, "agentRunInvalidateApproval", {
            ...input,
            runVersion: expectedVersion,
            invalidation: outcome,
          }),
        "transition",
      );
    },

    interruptForApprovalTimeout({ runId, expectedVersion }) {
      return fromPort(
        runId,
        (scope, run) =>
          writeState(scope, run, "agentRunInterrupt", {
            runId,
            version: expectedVersion,
            expectedStatus: "waiting_approval",
            reason: "approval_timeout",
          }),
        "transition",
      );
    },

    async getPendingApproval(runId) {
      const scope = workspace;
      if (!scope.quiescing && !isEnabled()) return null;
      assertPortAdmission(scope, scope.runs.get(runId));
      const read = () =>
        native<
          | (Omit<PendingApproval, "version"> & { interactionVersion: number })
          | null
        >(scope, "agentRunGetPendingApproval", { runId }, runId);
      const pending = await queuePort(scope, runId, read);
      if (!pending) return null;
      const { interactionVersion, ...rest } = pending;
      return { ...rest, version: interactionVersion };
    },

    async appendToolCalls(runId, entries) {
      await fromPort(
        runId,
        (scope, run) => append(scope, run, entries),
        "unchecked",
      );
    },

    updateToolCall(
      runId,
      { executionId, toolCallId },
      {
        mainOwnedProvenanceId,
        expectedProvenanceId,
        capabilityState,
        executionState,
      },
    ) {
      return fromPort(runId, (scope, run) => {
        const key = JSON.stringify([executionId, toolCallId]);
        if (
          expectedProvenanceId !== undefined &&
          run.issuedProvenance.get(key) !== expectedProvenanceId
        ) {
          throw new Error("AGENT_LEDGER_PROVENANCE_MISMATCH");
        }
        return mutate(run, async () => {
          await native(
            scope,
            "agentRunUpdateToolCall",
            {
              runId,
              executionId,
              toolCallId,
              mainOwnedProvenanceId,
              capabilityState,
              executionState,
            },
            runId,
          );
          if (mainOwnedProvenanceId && capabilityState === "issued") {
            run.issuedProvenance.set(key, mainOwnedProvenanceId);
          }
        });
      });
    },

    resolveRun({ senderId, projectId, executionId }): AgentRunResolution {
      const scope = workspace;
      if (scope.quiescing) return { kind: "unrecorded" };
      if (!isEnabled()) return { kind: "not_recording" };
      const execution = scope.executions.get(executionId);
      const matchesExecution = (run: TrackedRun) =>
        scope.executions.get(executionId) === execution &&
        run.binding.senderId === senderId &&
        run.binding.projectId === projectId &&
        activeStatuses.has(run.state.status);
      if (!execution?.recorded || !matchesExecution(execution.run)) {
        return { kind: "unrecorded" };
      }
      const { run } = execution;
      return {
        kind: "recorded",
        runId: run.state.runId,
        chatSessionId: run.binding.chatSessionId,
        isCurrent: () =>
          scope === workspace &&
          !scope.quiescing &&
          isEnabled() &&
          scope.runs.get(run.state.runId) === run &&
          !run.interruptRequested &&
          matchesExecution(run),
        recordDetachedApprovalFailure() {
          run.detachedApprovalFailed = true;
          if (activeStatuses.has(run.state.status)) run.dirty = true;
          logger?.warn(`${run.state.runId} AGENT_RUN_RECORDER_FAILED`);
        },
        async transact(op) {
          assertAdmission(scope, run);
          if (transactions.getStore()) {
            throw new Error("AGENT_RUN_REENTRANT_TRANSACTION");
          }
          return enqueue(scope, run, () => {
            if (!matchesExecution(run)) {
              throw new Error("AGENT_RUN_NOT_FOUND");
            }
            return mutate(run, async () => {
              const transaction: Transaction = { run, scope, active: true };
              let state;
              try {
                state = await transactions.run(transaction, () =>
                  op(run.state.version),
                );
              } finally {
                transaction.active = false;
                await transaction.portCall?.catch(() => undefined);
              }
              if (scope !== workspace)
                throw new Error("AGENT_RUN_WORKSPACE_CHANGED");
              // A port call can commit after the callback has chosen its result.
              // Pass a conflict through the usual Native refresh before the next mutation.
              if (
                state.version < run.state.version ||
                (state.version === run.state.version &&
                  state.status !== run.state.status)
              ) {
                throw new Error("AGENT_RUN_VERSION_OR_STATUS_MISMATCH");
              }
              return save(run, state);
            });
          });
        },
      };
    },
  };
}
