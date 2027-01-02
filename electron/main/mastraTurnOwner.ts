/**
 * Main's turn owner of the Mastra agent route (MP-3c; `docs/plans/mastra-mp3-decisions.md`
 * DR-MP3-4, -5, -6, -7, -10, -11, -12, -13, -16, -17, -23).
 *
 * One turn is one `mastra_agent_turn_start`: Main checks the sender, loads the
 * runtime (lazily, only while the gate is open), builds the turn's audit sink
 * and its send, and runs one Mastra `generate` (tool 0, one step, no retry).
 * The turn is bound to the sender, its window and the caller identity Main
 * issued; the LLM request is still Rust's `send_agent_message`, called through
 * Main's own closure (`backend.sendAgentMessage`) with settings and key
 * resolved once per send by `resolveRequiredAiKeyAndSettings`.
 *
 * Aborts are of two kinds (DR-MP3-6):
 * - `user-stop` (a cancel): the turn does not begin another step, and the send
 *   in flight is cut by its execution ID (DR-MP4C2-9). A response that arrives
 *   in spite of the stop is only audited.
 * - `forced` (restricted, workspace switch, quit, sender gone): the owner closes
 *   admission, races the turn with the abort so its caller settles at once,
 *   and writes the ambiguous terminal of the execution (once; the sink holds
 *   one terminal per execution). The Native send is not stopped (no new
 *   cancel contract): a late settle of it is dropped, never returned and never
 *   a second terminal.
 *
 * The question uses MP-5's existing main-only event and answer command; it
 * opens no destination, path ID, Native entry or capability. This imports no
 * `@mastra/*`: the runtime comes from `mastraAgentLoader.ts`.
 */
import {
  resolveRequiredAiKeyAndSettings,
  MASTRA_AGENT_TURN_QUESTION_EVENT,
  type NapiBackendLike,
  type SecretsResolver,
} from "../shared/ipcContract.js";
import { AgentToolGuidanceError } from "../shared/agentToolFailure.js";
import { AI_REQUEST_STOPPED_BY_USER } from "../shared/aiRequestStop.js";
import { MAIN_READ_CALLER_TIMEOUT_MS } from "../shared/ipcCallerTimeouts.js";
import type { SingleShotRoundTrip } from "./mastraSingleShot.js";
import {
  mastraAgentTurnRefusalValue,
  MASTRA_AGENT_TURN_START_COMMAND,
  type MastraAgentTurnProgressUsage,
  type MastraAgentTurnProgressEvent,
  type MastraAgentTurnCancelRequest,
  type MastraAgentTurnCancelResult,
  type MastraAgentTurnAnswerRequest,
  type MastraAgentTurnAnswerResult,
  type MastraAgentTurnRefusalReason,
  type MastraAgentTurnQuestionPayload,
  type MastraAgentTurnQuestionToolName,
  type MastraAgentTurnScreenRequestName,
  type MastraAgentTurnUiToolResult,
  type MastraAgentTurnStartRequest,
  type MastraAgentTurnStartResult,
  MASTRA_AGENT_TURN_ASK_USER_TIMEOUT_MS,
  MASTRA_AGENT_TURN_TOTAL_TEXT_UTF16_MAX,
  MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT_MS,
  parseMastraAgentTurnLoopResult,
  parseMastraAgentTurnStartResult,
  parseMastraAgentTurnQuestionPayload,
  HOLD_EVENT_STICKIES,
  RESERVE_REPLY_ROW,
} from "../shared/mastraAgentTurnWire.js";
import {
  isSourceChatMessageTool,
  type SourceChatMessageToolName,
} from "../shared/sourceChatMessageTools.js";
import {
  createMastraWriteToolDefinitions,
  MASTRA_AGENT_WRITE_TOOL_NAMES,
  type MastraAgentWriteToolName,
} from "../shared/mastraWriteToolDefinitions.js";
import { NAPI_COMMANDS, type CommandArgs } from "../shared/ipcContract.js";
import type { AgentToolRequestIdInput } from "../shared/agentToolRequestId.js";
import {
  agentWriteInputError,
  normalizeMastraAgentWriteInput,
} from "../shared/agentWriteNormalization.js";
import type {
  MastraAgentTurnCitation,
  MastraAgentTurnLoopResult,
  MastraAgentTurnThinkingBlock,
  MastraAgentTurnToolCallRecord,
} from "../shared/mastraAgentTurnWire.js";
import {
  ContextWindowExceededError,
  finalizeTurnPayload,
  TURN_PAYLOAD_SAFETY_MARGIN_TOKENS,
} from "../shared/turnPayloadFinalizer.js";
import {
  renderAgentConversationPayloads,
  renderAgentToolPayloads,
} from "../shared/agentPayloadRenderer.js";
import {
  createM4ReadToolDefinitions,
  M4_READ_TOOL_NAMES,
  type AgentReadToolDefinition,
  type M4ReadToolName,
} from "../shared/agentReadToolDefinitions.js";
import {
  chatToolRecordParams,
  createFigureTurn,
  createPageTurn,
} from "../shared/chatDisplayTurn.js";
import { chatToolAllowed, SHOW_FIGURE } from "../shared/chatFigureTool.js";
import { SHOW_PAGE } from "../shared/chatPageTool.js";
import { PAGE_ERRORS } from "../shared/chatPage.js";
import {
  createMastraUiToolDefinitions,
  MASTRA_UI_TOOL_NAMES,
  MAX_UI_OPERATIONS_PER_TURN,
  isUiOperationTool,
  type MastraUiToolName,
} from "../shared/mastraUiToolDefinitions.js";
import type * as MastraTurnReadBindings from "./mastraTurnReadBindings.js";
import {
  RESEARCH_SUBAGENT_TOOL,
  RESEARCH_TOOL_DEFINITION,
} from "../shared/researchToolDefinitions.js";
import {
  cacheTokenCounts,
  getWindowOverflowTokens,
  shortenLargestReadResult,
} from "../shared/agentWindowOverflow.js";
import { createResearchTool } from "./mastraResearchTool.js";
import type { CoreTokenizer } from "../shared/mastraRead/tokenizer.js";
import {
  allowedAgentProviders,
  isAgentModelError,
} from "./mastra/agentModelPolicy.js";
import {
  type AgentLimitReason,
  createAgentLoopRuleState,
  getAgentLimitReason,
  insertLimitMessage,
  markAgentLoopAborted,
  recordToolResultTokens,
  recordToolUsesForResponse,
  resolveAgentStoppedReason,
  selectAgentControlMessage,
  TOOL_RESULT_TOKEN_CAP_RATIO,
} from "./mastra/agentLoopRules.js";
import {
  createMainAgentAuditSink,
  type MainAgentAmbiguousCause,
  type MainAgentAuditHandle,
  type MainAgentAuditSink,
} from "./mastra/agentAuditSink.js";
import {
  projectAiChatPolicyAllows,
  projectAiChatPolicyDamaged,
} from "./mastraChatPolicy.js";
import {
  createAgentWriteCounter,
  type AgentWriteCounter,
} from "./agentWriteTicket.js";
import { createAgentToolLoop } from "../shared/agentEventReads.js";
import {
  assertEventDetailRead,
  eventIdOf,
  eventWriteFailure,
  eventWriteVersion,
  linkedCodexIds,
  noteEventWrite,
  writesReadEvent,
} from "./mastraEventWriteReads.js";
import { fieldAuthorityRefusalText } from "../shared/agentFieldAuthorityRefusalText.js";
import { runMastraWriteForAgent } from "./mastraWriteRefusal.js";
import {
  resolveStaleApprovalLinks,
  SESSION_PLAN_LINKED_PROPOSAL_TOOL_NAME,
  type SessionPlanLinkResult,
  type SessionPlanProposalPort,
} from "./sessionWork/sessionPlanProposal.js";
import {
  createSessionPlanReadBinding,
  createSessionPlanReadDefinition,
} from "./sessionWork/sessionPlanRead.js";
import {
  createSessionPlanUpdateBinding,
  createSessionPlanUpdateDefinition,
  sameResponseDoneRefusals,
} from "./sessionWork/sessionPlanWrite.js";
import {
  SESSION_PLAN_READ_TOOL_NAME,
  SESSION_PLAN_UPDATE_TOOL_NAME,
} from "../shared/sessionPlanTools.js";
import { authorizeBackgroundMemorySend } from "./mastraBackgroundConsent.js";
import type {
  BackgroundMemoryRole,
  BackgroundMemorySelection,
} from "../shared/mastraBackgroundConsent.js";
import { getAuthorMemorySettings } from "./mastra/authorMemorySettings.js";
import { mastraToolArgsDigest } from "./agentArgsDigest.js";
import { isBoundedId } from "../shared/agentRunLifecycleWire.js";
import { AGENT_RUN_USER_MESSAGE_MAX_BYTES } from "../shared/agentRunLimits.js";
import { AGENT_RUN_STATUSES } from "../shared/agentRunTypes.js";
import {
  isAgentRunReadRecord,
  isAgentRunReadVersion,
} from "../shared/agentRunResumeWire.js";
import type {
  MastraMemoryRunLookup,
  MastraRunOrigin,
} from "./agentRunRecorder.js";
import type { ProductAgentRunRecording } from "./agentRunRecordingFactory.js";
import { resolveAgentRunBinding } from "./agentRunStartBinding.js";
import {
  MASTRA_APPROVAL_TOOLS,
  mastraApprovalArgsTooLarge,
  type MastraRefusedApprovalArgs,
} from "./agentApprovalProtectedTools.js";
import {
  createMastraApproval,
  mastraApprovalText,
  type DetachedSettlement,
  type MastraApprovalPorts,
} from "./mastraApproval.js";
import {
  approvalLink,
  detachedApprovalTask,
  detachedNativeFailure,
  type ApprovalLinkOutcome,
} from "./mastraDetachedApproval.js";
import { isAgentAuthorityGrantCurrent } from "./ipc.js";
import { raceDeadline, TIMED_OUT } from "./workspaceSwitchOutcome.js";
import {
  closeRegistered,
  forgetMastraRun,
  forgetStaleReadOnlyMastraSaves,
  interruptAfterMastraStart,
  isMastraRunRegistered,
  isMastraRunSaving,
  listenForSenderExit,
  type MastraCloseTarget,
  rememberMastraClose,
  MASTRA_REGISTERED_TURN_FAILED,
  MASTRA_WRITE_REFUSED,
  MASTRA_WRITE_REFUSED_SUMMARY,
  registerMastraRun,
  returnedMastraRuns,
  watchReturnedMastraRun,
} from "./mastraRunRegistry.js";
import type {
  AgentAuditCompletion,
  AgentAuditRequest,
  AgentRoute,
  AgentSend,
  AgentWireArgs,
  AgentWireResponse,
  AgentWireCapabilityGrant,
} from "./mastra/agentWire.js";
import type {
  MastraAgentRuntime,
  MastraAgentRuntimeModule,
  MastraAgentToolBinding,
  MastraAgentTurnInput,
  MastraSummaryRoleInput,
  MemoryRuntimeOwner,
} from "./mastra/agentRuntime.js";
import type {
  MastraAgentTurnSender,
  MastraAgentTurnWindow,
} from "./mastraAgentTurnGate.js";
import { createMastraAgentTurnProgressSender } from "./mastraAgentTurnEvents.js";
import { createRoundTripStreamTap } from "./roundTripStreamTap.js";
import {
  MASTRA_CHAT_STREAM_PREFIX,
  sendMastraChatStream,
} from "./mastraChatStream.js";
import {
  sendMainEventToWindow,
  sendMastraAgentWriteCompletedToWindow,
} from "./events.js";
import { runNativeRead, type MainReadHooks } from "./mastraRead/nativeCall.js";
import {
  D2A_EGRESS_DENIED_MARKER,
  type MainEgressParticipantContext,
  type MainIssuedCallerIdentity,
} from "./profileEgress.js";

const PROPOSE_SCENE_BODY_DESCRIPTION_SUFFIX =
  " At most 60,000 characters (UTF-16); for a longer body, propose it in several calls.";

/** `T_quit`: the quit finalizer's wait for the owner (provisional; DR-MP3-13, P11). */
export const MASTRA_TURN_QUIT_BOUND_MS = 5_000;
/** The bound of a workspace switch's wait for the turns' terminals (the participant frame, DR-MP3-12). */
export const MASTRA_TURN_FORCED_BOUND_MS = 30_000;
/** Turns one sender may hold at once (DR-MP3-4). */
export const MASTRA_TURN_PER_SENDER_MAX = 4;
/** Turns Main holds at once (DR-MP3-4). */
export const MASTRA_TURN_TOTAL_MAX = 8;

/**
 * The renderer's fallback project ID (`FALLBACK_PROJECT_ID` in
 * `src/application/project/currentProjectAuthority.ts`) is a placeholder
 * before publication and the default project's ID after publication.
 * The wire file takes no import, so the literal is here and a test holds it
 * against the renderer's (DR-MP4-1).
 */
export const MASTRA_TURN_FALLBACK_PROJECT_ID = "default-project";

const START_COMMAND = MASTRA_AGENT_TURN_START_COMMAND;
const MASTRA_WRITE_COMMANDS: Readonly<
  Record<MastraAgentWriteToolName, string>
> = {
  create_codex_entry: "agent_codex_create",
  update_codex_entry: "agent_codex_update",
  create_foreshadow: "agent_foreshadow_create",
  update_foreshadow: "agent_foreshadow_update",
  create_snippet: "agent_snippet_create",
  apply_ai_tree_plan: "ai_tree_plan_apply",
  propose_scene_body: "agent_propose_scene_body",
  create_event: "agent_event_create",
  update_event: "agent_event_update",
  delete_event: "agent_event_delete",
  stamp_scene_event: "agent_scene_event_link",
  unstamp_scene_event: "agent_scene_event_unlink",
  set_event_participants: "agent_event_set_participants",
  add_event_relation: "agent_event_relation_add",
  remove_event_relation: "agent_event_relation_remove",
};

// ---------------------------------------------------------------------------
// The causes a turn can end for, as errors the adapter hands to the sink.
// ---------------------------------------------------------------------------

/** A forced abort. The sink writes the ambiguous terminal with `cause`. */
class MastraTurnAborted extends Error {
  readonly cause2: MainAgentAmbiguousCause;
  constructor(cause: MainAgentAmbiguousCause) {
    super(`MASTRA_AGENT_TURN_ABORTED: ${cause}`);
    this.name = "MastraTurnAborted";
    this.cause2 = cause;
  }
}

/** A stop the user asked for. */
class MastraTurnCancelled extends Error {
  constructor() {
    super("MASTRA_AGENT_TURN_CANCELLED: the turn was stopped by the user");
    this.name = "MastraTurnCancelled";
  }
}

class MastraAiPolicyDamaged extends MastraTurnCancelled {
  constructor() {
    super();
    this.message =
      "MASTRA_AI_POLICY_DAMAGED: the AI usage policy is damaged; the turn was stopped before dispatch";
  }
}

/** Stop a later loop send without creating a second audit execution. */
export class MastraAgentLoopStopped extends Error {
  constructor() {
    super("MASTRA_AGENT_LOOP_STOPPED: user-stop before the next send");
    this.name = "MastraAgentLoopStopped";
  }
}

/**
 * The renderer refused a question as `authority-revoked`, so the operation did
 * not run (D51(c)). A subclass: every catch of the parent still sees this stop.
 */
export class MastraAgentUiRefused extends MastraAgentLoopStopped {}

// ---------------------------------------------------------------------------
// What the owner needs of Electron and of the profile gate.
// ---------------------------------------------------------------------------

export interface MastraTurnSender extends MastraAgentTurnSender {
  on(event: "destroyed", listener: () => void): unknown;
  on(event: "render-process-gone", listener: () => void): unknown;
  on(event: "did-navigate", listener: () => void): unknown;
  on(
    event: "did-start-navigation",
    listener: (details?: {
      isMainFrame?: boolean;
      isSameDocument?: boolean;
    }) => void,
  ): unknown;
  removeListener(
    event: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    listener: (...args: any[]) => void,
  ): unknown;
}

export interface MastraTurnWindow extends MastraAgentTurnWindow {
  on(event: "closed", listener: () => void): unknown;
  removeListener(
    event: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    listener: (...args: any[]) => void,
  ): unknown;
}

export interface MastraTurnInvokeContext {
  readonly sender: MastraTurnSender;
  readonly win: MastraTurnWindow | null;
  /** The identity the router issued for this invoke. */
  readonly callerIdentity: unknown;
}

/** The profile gate's reads the owner uses (`ProfileEgressGate` satisfies it). */
export interface MastraTurnProfile {
  isIssuedCallerIdentity(identity: unknown): boolean;
  readonly restricted: boolean;
  readonly unavailable: boolean;
  readonly activating: boolean;
}

export type MastraTurnBackend = NapiBackendLike;

export interface MastraTurnOwnerOptions {
  readonly runRecording?: ProductAgentRunRecording;
  /** この送信に含めた途中の発言だけを Main 側で特定する。 */
  readonly injectedInputIdForDispatch?: (
    turnId: string,
    executionId: string,
  ) => string | undefined;
  readonly approval?: MastraApprovalPorts;
  /** Main's optional M journey participant. The app does not supply it while M is closed. */
  readonly memoryOwner?: MemoryRuntimeOwner;
  readonly memoryRunRecorder?: MastraMemoryRunLookup;
  /** Whether the journey seam opened Main's gate. A closed owner loads nothing. */
  readonly open: boolean;
  /** 単発の送信の 1 往復の差し込み（main の生成時だけ。製品の入口は渡さない）。 */
  readonly singleShotRoundTrip?: SingleShotRoundTrip;
  readonly backend: MastraTurnBackend | null;
  readonly tokenizer?: CoreTokenizer;
  readonly secrets?: SecretsResolver;
  readonly profile: MastraTurnProfile;
  /** `loader.load` of `mastraAgentLoader.ts`; called only while the gate is open. */
  readonly loadRuntime: () => Promise<MastraAgentRuntimeModule>;
  /** Loaded only for a turn that declares read tools. */
  readonly loadReadBindings?: () => Promise<
    typeof import("./mastraTurnReadBindings.js")
  >;
  /** `app.getVersion()`. */
  readonly appVersion: string;
  /** Receives fixed texts only (never an error's own message of a request). */
  readonly log?: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
  ) => void;
  readonly quitBoundMs?: number;
  readonly forcedBoundMs?: number;
  readonly perSenderMax?: number;
  readonly totalMax?: number;
  readonly randomUUID?: () => string;
  /** The targeted MP-5 event; false means the renderer did not receive it. */
  readonly sendQuestion?: (
    webContentsId: number,
    payload: MastraAgentTurnQuestionPayload,
  ) => boolean;
  readonly issueWriteCapabilities?: (
    senderId: number,
    args: AgentWireArgs,
    response: AgentWireResponse,
    backend: MastraTurnBackend,
    callerIdentity: unknown,
    deferActivation?: (activate: () => void, toolCallId: string) => void,
  ) => Promise<unknown>;
  readonly agentAuthorityRequestId?: (input: AgentToolRequestIdInput) => string;
  readonly bindWriteCapability?: (
    command: string,
    payload: CommandArgs,
    senderId: number,
    backend: MastraTurnBackend,
    identity: MainIssuedCallerIdentity,
  ) => CommandArgs | null | Promise<CommandArgs | null>;
  /**
   * The session-plan link of a proposal (D9a, D10, D50–D53). Used only while the
   * session-plan tools are open (D66): with the flag closed, a proposal does no
   * plan read and no plan write, whether a port is injected or not.
   */
  readonly sessionPlanProposal?: SessionPlanProposalPort;
  /**
   * The session-plan tools' flag for this owner (D61). It defaults to
   * `SESSION_PLAN_TOOLS_OPEN` (false). Production passes nothing; only tests set it.
   */
  readonly sessionPlanToolsOpen?: boolean;
  readonly detachedApprovalOpen?: boolean;
  readonly sendWriteCompleted?: (
    webContentsId: number,
    payload: unknown,
  ) => boolean;
}

type SuccessfulWriteProcessor = (
  command: string,
  payload: CommandArgs,
  result: unknown,
  senderId: number,
) => void;

/** A workspace switch's lease: `resume` reopens admission. Idempotent. */
export interface MastraTurnSwitchLease {
  resume(success: boolean): Promise<void>;
}

export interface MastraTurnOwner {
  withObservationClear?(
    identity: unknown,
    projectId: string,
    threadId: string,
    clear: () => Promise<string>,
  ): Promise<string>;
  /** Whether Main's gate is open for this launch: the one reading the router uses too. */
  readonly open: boolean;
  /** 単発の送信の 1 往復（差し込み。無ければ bundle を読む）。 */
  readonly singleShotRoundTrip?: SingleShotRoundTrip;
  /** The route's `MastraAgentTurnOwnerPort` (it takes the invoke's real Electron objects). */
  start(
    context: MastraTurnInvokeContext,
    request: MastraAgentTurnStartRequest,
  ): Promise<MastraAgentTurnStartResult>;
  cancel(
    context: MastraTurnInvokeContext,
    request: MastraAgentTurnCancelRequest,
  ): MastraAgentTurnCancelResult;
  /** Main-owned bridge for the later UI-tool adapter and owner tests. */
  requestUiTool(
    turnId: string,
    toolCallId: string,
    toolName: MastraAgentTurnQuestionToolName,
    args: Readonly<Record<string, unknown>>,
  ): Promise<MastraAgentTurnUiToolResult>;
  /** Accept one parsed answer from the window that received its question. */
  answer(
    context: MastraTurnInvokeContext,
    request: MastraAgentTurnAnswerRequest,
  ): Promise<MastraAgentTurnAnswerResult>;
  /** The egress participant's quiesce: close admission, abort, wait for the terminals. */
  quiesceForProfileEgress(
    context?: MainEgressParticipantContext,
  ): Promise<void>;
  /** The egress participant's force stop (the gate's bound ran out). Not awaited by the gate. */
  forceStopForProfileEgress(): void;
  /** The workspace switch's lease (`ipc.ts`): close admission, abort, write the terminals before Native's open. */
  quiesceForWorkspaceSwitch(): Promise<MastraTurnSwitchLease>;
  /** The quit finalizer's call (dispose and complete both): bounded, idempotent, never rejects. */
  shutdown(): Promise<void>;
  /** Installed by the IPC router so main-owned writes share its success effects. */
  setSuccessfulWriteProcessor(processor: SuccessfulWriteProcessor): void;
  /** A backend event: a changed workspace binding ends the turns whose identity is no longer issued. */
  handleBackendEvent(channel: string, payload: unknown): void;
  /** How many turns are attached (running or preparing). */
  activeTurnCount(): number;
  /** Turns plus the Native sends, reads and writes a forced abort detached from. */
  slotsInUse(): number;
  /**
   * The read lifecycle of one attached turn (DR-MP4-5): the `assertLive` and
   * the in-flight count a Native read is put between. `null` when no such turn
   * is attached. Nothing in the product calls it yet (no tool is connected);
   * tests do. Take it before a forced abort: the abort takes the turn out of
   * the table, but the hooks keep working for the turn they were made for.
   */
  readHooks(turnId: string): MainReadHooks | null;
  /** Native reads, over all turns, that have not settled (a timed-out one still counts). */
  readsInFlight(): number;
}

// ---------------------------------------------------------------------------
// The turn table.
// ---------------------------------------------------------------------------

type MemoryRunWait = "waiting_user" | "waiting_approval";

type RegistryKey = Parameters<
  MastraMemoryRunLookup["resolveMastraMemoryRun"]
>[0];

interface Turn {
  readonly turnId: string;
  readonly sender: MastraTurnSender;
  readonly win: MastraTurnWindow;
  readonly senderId: number;
  readonly windowId: number;
  /**
   * The scope and recorder fields of the start request, bound once and never
   * changed in the turn (DR-MP4-1). Claims of the renderer, form-checked by the
   * wire parser only. `projectId` is the audit scope the sink appends to and
   * the send names; `chatMessageId` rides the send's arguments.
   */
  readonly projectId: string;
  readonly projectLoaded: boolean;
  readonly chatSessionId: string;
  sessionVisible: boolean;
  readonly writerSessionId: string;
  readonly currentSceneId: string | null;
  readonly chatMessageId: string;
  readonly identity: MainIssuedCallerIdentity;
  readonly assertCurrentMemoryRun?: (waiting?: MemoryRunWait) => void;
  readonly controller: AbortController;
  sink: MainAgentAuditSink;
  handle: MainAgentAuditHandle | null;
  beginPromise: Promise<unknown> | null;
  readonly backgroundExecutions: Map<
    Promise<MainAgentAuditHandle>,
    MainAgentAuditSink
  >;
  readonly writes: AgentWriteCounter;
  readonly writeWaiters: Set<() => void>;
  writeDispatched: boolean;
  recordingStarted?: { runId: string; modelId: string };
  recordingRefused: boolean;
  questionLinksEnabled?: boolean;
  missingExposure?: boolean;
  deferredWriteGrants?: Map<string, () => void>;
  approval?: ReturnType<typeof createMastraApproval>;
  detached?: Promise<void>;
  draining?: boolean;
  readOnlyContinuation?: boolean;
  memoryEnabled?: boolean;
  memorySaveFailed: boolean;
  memorySaved?: boolean;
  registryKey?: RegistryKey;
  returned: boolean;
  closeWord: "provider_error" | "context_window_exceeded";
  closeAttempts: number;
  userStop: boolean;
  /** 親の送信または実行中の調べ役を止める。終了時に外す。 */
  stopStream?: () => void;
  /** 停止の後に届いた応答の実行 ID。監査にだけ残し、回には渡さない。 */
  stoppedResponse?: string;
  /** Native へ渡した最後の送信の実行 ID。停止の監査で、送信の前と途中を分ける。 */
  sentExecutionId?: string;
  /** A guard ended the turn as cancelled (the user's stop before the dispatch). */
  cancelObserved: boolean;
  policyDamage?: MastraAiPolicyDamaged;
  forcedCause: MainAgentAmbiguousCause | null;
  forcedTerminal: Promise<void> | null;
  rejectForced: (error: Error) => void;
  /** Native sends of this turn that have not settled (a detached one still counts). */
  nativeInFlight: number;
  /**
   * Native reads of this turn that have not settled (DR-MP4-5; counted apart
   * from the sends). A read whose caller timed out still counts until Native's
   * own settle.
   */
  readInFlight: number;
  /** Resolvers waiting for `readInFlight` to reach 0. */
  readIdleWaiters: (() => void)[];
  followUpSendPending: boolean;
  /** The live handle may already belong to the next send. */
  completed: {
    executionId: string;
    response: AgentAuditCompletion["response"];
  } | null;
  /** 出典に使う返答の行の用意。回の中で共有し、失敗した時だけやり直す。 */
  replyRow?: Promise<void>;
  /** The owner's caller is done (returned or rejected). */
  finished: boolean;
  slotReleased: boolean;
  detach: () => void;
}

export type ResearchTurn = Pick<
  Turn,
  | "turnId"
  | "currentSceneId"
  | "handle"
  | "controller"
  | "stopStream"
  | "backgroundExecutions"
>;

interface PendingQuestion {
  readonly turn: Turn;
  readonly requestId: string;
  readonly toolCallId: string;
  readonly toolName: MastraAgentTurnQuestionToolName;
  readonly deadlineAt: number;
  readonly senderId: number;
  readonly windowId: number;
  readonly resolve: (result: MastraAgentTurnUiToolResult) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** 応答の並びが読める形か。違う形は adapter が断る。 */
function hasReadableBlocks(response: AgentWireResponse | null): boolean {
  const blocks: unknown = response?.blocks;
  return (
    Array.isArray(blocks) &&
    blocks.every((block) => typeof block === "object" && block !== null)
  );
}

/**
 * 解釈の前の応答の道具の呼出し。引数が object でない・読めなかった物は、adapter と同じく `{}` で記録し、実行しない。
 */
function responseToolUses(response: AgentWireResponse) {
  return response.blocks.flatMap((block) => {
    if (block.type !== "tool_use") return [];
    const input: unknown = block.input;
    const valid =
      !block.inputUnreadable &&
      typeof input === "object" &&
      input !== null &&
      !Array.isArray(input);
    return [
      {
        id: block.id,
        name: block.name,
        input: valid ? block.input : {},
        inputUnreadable: block.inputUnreadable,
        valid,
      },
    ];
  });
}

// Providers can reuse a toolCallId in the next response of the same turn.
function toolCallKey(
  executionId: string | undefined,
  toolCallId: string,
): string {
  return JSON.stringify([executionId, toolCallId]);
}

function backgroundSelection(route: AgentRoute): BackgroundMemorySelection {
  const { provider, model, endpointId, apiVariant, expectedOllamaEndpoint } =
    route;
  return { provider, model, endpointId, apiVariant, expectedOllamaEndpoint };
}

function refusal(
  reason: MastraAgentTurnRefusalReason,
): MastraAgentTurnStartResult {
  return mastraAgentTurnRefusalValue(
    START_COMMAND,
    reason,
  ) as MastraAgentTurnStartResult;
}

function progressUsage(
  usage: {
    systemTokens: number;
    conversationTokens: number;
    toolTokens: number;
    envelopeTokens: number;
    safetyMarginTokens: number;
    inputTokens: number;
    outputReservedTokens: number;
    reservedTotalTokens: number;
    remainingTokens: number;
  },
  contextWindow: number,
  overflowTokens = 0,
): MastraAgentTurnProgressUsage {
  return {
    contextTokens: usage.systemTokens + usage.conversationTokens,
    toolTokens: usage.toolTokens,
    envelopeTokens: usage.envelopeTokens,
    safetyMarginTokens: usage.safetyMarginTokens,
    inputTokens: usage.inputTokens,
    outputReservedTokens: usage.outputReservedTokens,
    reservedTotalTokens: usage.reservedTotalTokens,
    contextWindow,
    remainingTokens: usage.remainingTokens,
    overflowTokens,
  };
}

function findContextWindowExceeded(
  error: unknown,
): ContextWindowExceededError | null {
  const seen = new Set<object>();
  let current = error;
  while (
    typeof current === "object" &&
    current !== null &&
    !seen.has(current)
  ) {
    if (current instanceof ContextWindowExceededError) return current;
    seen.add(current);
    if (isAgentModelError(current)) {
      current = current.origin;
    } else {
      const wrapper = current as { cause?: unknown; origin?: unknown };
      current = wrapper.origin ?? wrapper.cause;
    }
  }
  return null;
}

/** Whether a value is one of the errors a WeakSet marks, by identity (g2). */
function isMarked(marks: WeakSet<object>, value: unknown): value is object {
  return typeof value === "object" && value !== null && marks.has(value);
}

export function findAgentLoopStopped(error: unknown): boolean {
  return hasTurnError(error, MastraAgentLoopStopped);
}

function hasTurnError(
  error: unknown,
  type: typeof MastraAgentLoopStopped | typeof MastraTurnCancelled,
): boolean {
  const seen = new Set<object>();
  let current = error;
  while (
    typeof current === "object" &&
    current !== null &&
    !seen.has(current)
  ) {
    if (current instanceof type) return true;
    seen.add(current);
    if (isAgentModelError(current)) {
      current = current.origin;
    } else {
      const wrapper = current as { cause?: unknown; origin?: unknown };
      current = wrapper.origin ?? wrapper.cause;
    }
  }
  return false;
}

/**
 * The session-plan tools' flag (D15, D61). It is main-side only and false: a turn
 * presents `get_session_plan` and `update_session_plan` only while it is true.
 * Opening it is a separate change, made after the user's confirmation (U2).
 */
export const SESSION_PLAN_TOOLS_OPEN: boolean = false;
export const DETACHED_APPROVAL_OPEN: boolean = false;

/** The two plan tools' names (D62). The renderer never sends them; main presents them. */
function isSessionPlanToolName(name: string): boolean {
  return (
    name === SESSION_PLAN_READ_TOOL_NAME ||
    name === SESSION_PLAN_UPDATE_TOOL_NAME
  );
}

/**
 * D65: a `done` in the same response as a proposal is refused before the update
 * runs (no native call, no count). The proposal of that response still runs.
 */
function refuseSameResponseDone(
  binding: MastraAgentToolBinding,
  refused: ReadonlySet<string>,
): MastraAgentToolBinding {
  return {
    ...binding,
    execute: async (args, ctx) => {
      if (refused.has(ctx.toolCallId)) throw new Error("SESSION_PLAN_REFUSED");
      return binding.execute(args, ctx);
    },
  };
}

export function createMastraTurnOwner(
  options: MastraTurnOwnerOptions,
): MastraTurnOwner {
  const log = options.log ?? (() => undefined);
  const recording =
    options.runRecording?.recordingState === "recording" &&
    options.runRecording.legacyRunRecording.enabled
      ? options.runRecording.legacyRunRecording
      : undefined;
  const lifecycle = recording?.lifecycle?.recorder;
  const quitBoundMs = options.quitBoundMs ?? MASTRA_TURN_QUIT_BOUND_MS;
  const forcedBoundMs = options.forcedBoundMs ?? MASTRA_TURN_FORCED_BOUND_MS;
  const perSenderMax = options.perSenderMax ?? MASTRA_TURN_PER_SENDER_MAX;
  const totalMax = options.totalMax ?? MASTRA_TURN_TOTAL_MAX;
  const randomUUID = options.randomUUID ?? (() => crypto.randomUUID());
  const chatStreams = createRoundTripStreamTap();
  const sendQuestion =
    options.sendQuestion ??
    ((webContentsId, payload) =>
      sendMainEventToWindow(
        webContentsId,
        MASTRA_AGENT_TURN_QUESTION_EVENT,
        payload,
      ));
  const sendWriteCompleted =
    options.sendWriteCompleted ?? sendMastraAgentWriteCompletedToWindow;
  let successfulWriteProcessor: SuccessfulWriteProcessor | undefined;
  const m4Tools = new Map(
    createM4ReadToolDefinitions().map((tool) => [tool.name, tool]),
  );

  /** Turns an owner's caller still waits on, by turn ID. */
  const attached = new Map<string, Turn>();
  const bySession = new Map<string, Turn>();
  /** Attached turns and detached turns with a Native send, read or write in flight. */
  const slots = new Set<Turn>();
  // 枠を取る前の開始も、待っている窓から停止できるようにする。
  const slotWaiters = new Map<
    string,
    {
      previous: Turn;
      senderId: number;
      windowId: number;
      resolve: () => void;
      reject: (error: Error) => void;
    }
  >();
  /**
   * Turns a forced abort detached from their caller whose ambiguous terminal is
   * still being written. The caller's `finally` takes a turn out of `attached`
   * a few microtasks after the abort, long before the append is done, so the
   * waits (quiesce, lease, quit) must read this set too, or a turn the sender's
   * own destruction just aborted would look like "no turn".
   */
  const forcedPending = new Set<Turn>();
  /** Turns with a Native read that has not settled (attached or not). */
  const readTurns = new Set<Turn>();
  const questionsByRequest = new Map<string, PendingQuestion>();
  // 回の終了後も残るのは、委譲の完了を照合する情報だけ。
  const delegatedWrites = new Map<
    string,
    Pick<
      PendingQuestion,
      "senderId" | "windowId" | "toolName" | "toolCallId"
    > & { finish: () => void }
  >();
  type HoldWrite = (done: Promise<void>) => void;
  type OpenInteraction = <T>(show: () => Promise<T>) => Promise<T>;
  type Interaction = {
    turn: Turn;
    start: () => void;
    reject: (error: Error) => void;
  };
  const interactions = new Map<number, Interaction[]>();
  /** closed-profile and closed-quit are one-way; a switch is a counter that resume lowers. */
  let closed: "profile" | "quit" | null = null;
  let switchDepth = 0;
  let shutdownPromise: Promise<void> | null = null;
  let runtimePromise: Promise<MastraAgentRuntime> | null = null;
  let readBindingsPromise: Promise<typeof MastraTurnReadBindings> | null = null;

  const profileClosed = (): boolean =>
    options.profile.restricted ||
    options.profile.unavailable ||
    options.profile.activating;

  const senderCount = (senderId: number): number => {
    let count = 0;
    for (const turn of slots) if (turn.senderId === senderId) count += 1;
    return count;
  };

  const releaseSlotIfIdle = (turn: Turn): void => {
    if (turn.slotReleased) return;
    if (
      turn.finished &&
      turn.nativeInFlight === 0 &&
      turn.readInFlight === 0 &&
      turn.writes.running === 0
    ) {
      turn.slotReleased = true;
      slots.delete(turn);
      for (const waiter of slotWaiters.values()) {
        if (waiter.previous === turn) waiter.resolve();
      }
    }
  };

  const loadRuntime = (): Promise<MastraAgentRuntime> => {
    if (runtimePromise === null) {
      runtimePromise = options
        .loadRuntime()
        .then((module) =>
          module.createMastraAgentRuntime({
            log: (level, message) => log(level, `mastra: ${message}`),
          }),
        )
        .catch((error: unknown) => {
          // A failed load, or a factory that throws, is not cached: the next
          // start tries once.
          runtimePromise = null;
          throw error;
        });
    }
    return runtimePromise;
  };

  const loadReadBindings = (): Promise<typeof MastraTurnReadBindings> => {
    if (readBindingsPromise === null) {
      if (!options.loadReadBindings) {
        return Promise.reject(
          new Error("MASTRA_AGENT_READ_BINDINGS_UNAVAILABLE"),
        );
      }
      readBindingsPromise = Promise.resolve()
        .then(() => options.loadReadBindings!())
        .catch((error: unknown) => {
          // Failed imports are retried on the next tool turn.
          readBindingsPromise = null;
          throw error;
        });
    }
    return readBindingsPromise;
  };

  /**
   * Forced abort (DR-MP3-6): once per turn. The caller's race settles at once
   * (`rejectForced`), the run's signal aborts, and the ambiguous terminal is
   * written after any begin in flight (so the handle exists), unless no row
   * was ever started. Returns the terminal's promise, which a caller bounds.
   */
  const forceAbort = (
    turn: Turn,
    cause: MainAgentAmbiguousCause,
  ): Promise<void> => {
    turn.writes.closeAll();
    if (turn.forcedTerminal !== null) return turn.forcedTerminal;
    turn.forcedCause = cause;
    turn.approval?.close("interrupted");
    closeTurnWaits(turn, new MastraTurnAborted(cause));
    turn.controller.abort();
    turn.rejectForced(new MastraTurnAborted(cause));
    const backgroundTerminals = [...turn.backgroundExecutions].map(
      async ([begin, sink]) => {
        const handle = await begin.catch(() => null);
        if (handle) await sink.ambiguous(handle, { cause });
      },
    );
    const terminal = (async (): Promise<void> => {
      const mainTerminal = async () => {
        await turn.beginPromise?.catch(() => undefined);
        if (turn.handle !== null) {
          await turn.sink.ambiguous(turn.handle, { cause });
        }
      };
      const results = await Promise.allSettled([
        mainTerminal(),
        ...backgroundTerminals,
      ]);
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    })();
    // The turn's own caller never awaits it: a failure is logged, and the
    // callers that bound it (quiesce, lease, shutdown) read the same promise.
    terminal.catch(() => {
      log(
        "warn",
        "main agent turn: the ambiguous terminal could not be written",
      );
    });
    turn.forcedTerminal = terminal;
    forcedPending.add(turn);
    const settled = (): void => {
      forcedPending.delete(turn);
    };
    terminal.then(settled, settled);
    return terminal;
  };

  /**
   * Every turn a wait must cover: the attached ones, the detached ones whose
   * terminal is still being written, and the detached ones Native still holds
   * (a send, read or write).
   */
  const coveredTurns = (): Turn[] => {
    const covered = new Set<Turn>([
      ...attached.values(),
      ...forcedPending,
      ...readTurns,
    ]);
    for (const turn of slots) {
      if (turn.nativeInFlight > 0 || turn.writes.running > 0) covered.add(turn);
    }
    return [...covered];
  };

  /**
   * Whether a wait must end the turn (`forceAbort`: the terminal) and not only
   * wait for it. A turn that ended normally, whose caller is gone and which
   * only a late read still keeps, already has its terminal: it is waited for
   * (its read), never aborted (no second terminal on an execution that observed
   * its response, and no failing append to fail a quiesce again).
   */
  const needsAbort = (turn: Turn): boolean =>
    !turn.finished || turn.forcedCause !== null || turn.nativeInFlight > 0;

  /**
   * The reads Native still holds and the optional memory participant. The read wait
   * ends once each covered turn has none left. `release` takes the waiters out and
   * resolves it, for a wait the bound cut (an unsettled read would otherwise
   * leave one waiter behind per wait).
   */
  const nativeCommandDrains = (
    turns: Turn[],
  ): { settled: Promise<void>; release: () => void } => {
    const memoryDrain = options.memoryOwner?.waitForIdle();
    const waiters: { turn: Turn; resolve: () => void }[] = [];
    const settled = Promise.all(
      turns.map((turn) =>
        turn.readInFlight === 0
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              waiters.push({ turn, resolve });
              turn.readIdleWaiters.push(resolve);
            }),
      ),
    ).then(() => undefined);
    return {
      settled: memoryDrain
        ? Promise.all([settled, memoryDrain.settled]).then(() => undefined)
        : settled,
      release: () => {
        memoryDrain?.release();
        for (const { turn, resolve } of waiters) {
          turn.readIdleWaiters = turn.readIdleWaiters.filter(
            (waiter) => waiter !== resolve,
          );
          resolve();
        }
      },
    };
  };
  /** The profile quiesce's drains, released when the gate force-stops the owner. */
  const profileDrains = new Set<() => void>();

  const removeQuestion = (pending: PendingQuestion): boolean => {
    if (questionsByRequest.get(pending.requestId) !== pending) return false;
    questionsByRequest.delete(pending.requestId);
    clearTimeout(pending.timer);
    return true;
  };

  const closeTurnWaits = (turn: Turn, error: Error): void => {
    for (const wake of turn.writeWaiters) wake();
    for (const item of interactions.get(turn.windowId) ?? []) {
      if (item.turn === turn) item.reject(error);
    }
    for (const pending of questionsByRequest.values()) {
      if (pending.turn === turn && removeQuestion(pending)) {
        pending.reject(error);
      }
    }
  };

  const closeApproval = (turn: Turn, reason: "stopped" | "finished") => {
    turn.approval?.close(reason);
    if (turn.detached) turn.draining = true;
  };

  const closeAndDrain = (turn: Turn, reason: "stopped" | "finished") => {
    closeApproval(turn, reason);
    closeTurnWaits(turn, new MastraAgentLoopStopped());
    return turn.detached;
  };

  // 受付を同期的に閉じる。決着の待ち合わせは停止を集計する側で行う。
  const stopTurn = (turn: Turn, observed = true) => {
    turn.userStop = true;
    if (observed) turn.cancelObserved = true;
    turn.stopStream?.();
    if (!observed || turn.detached) void closeAndDrain(turn, "stopped");
  };

  const expireQuestion = (pending: PendingQuestion): boolean => {
    if (!removeQuestion(pending)) return false;
    if (pending.toolName === "ask_user") {
      stopTurn(pending.turn);
      pending.reject(new MastraAgentLoopStopped());
    } else {
      pending.reject(
        new AgentToolGuidanceError(
          "MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT: outcome is uncertain; do not repeat the operation",
        ),
      );
    }
    return true;
  };

  /** Each send and each begin: the turn's own checks before anything leaves Main (DR-MP3-5). */
  const assertLive = (turn: Turn): void => {
    if (turn.forcedCause !== null)
      throw new MastraTurnAborted(turn.forcedCause);
    if (turn.userStop) {
      turn.cancelObserved = true;
      throw new MastraTurnCancelled();
    }
    if (profileClosed()) {
      void forceAbort(turn, "restricted");
      throw new MastraTurnAborted("restricted");
    }
    if (
      turn.sender.isDestroyed() ||
      !options.profile.isIssuedCallerIdentity(turn.identity)
    ) {
      // The identity is replaced by a workspace change, an epoch or an
      // activation; the sender is gone when it is destroyed.
      const cause = turn.sender.isDestroyed()
        ? "sender-gone"
        : "workspace-switch";
      void forceAbort(turn, cause);
      throw new MastraTurnAborted(cause);
    }
  };

  const assertActionLive = (turn: Turn): void => {
    assertLive(turn);
    turn.assertCurrentMemoryRun?.();
  };

  // 後続の質問・承認は窓の列にも作品の列にも入る前に待つ。
  async function waitForWrite(
    turn: Turn,
    previous: Promise<void>,
    expiresAtMs?: number,
  ) {
    if (!turn.finished && !turn.userStop && turn.forcedCause === null) {
      let wake!: () => void;
      const waiting = new Promise<void>((resolve) => {
        wake = resolve;
        turn.writeWaiters.add(wake);
        void previous.then(wake);
      });
      try {
        if (expiresAtMs === undefined) await waiting;
        else if (
          (await raceDeadline(waiting, expiresAtMs - Date.now())) === TIMED_OUT
        )
          throw new MastraAgentLoopStopped();
      } finally {
        turn.writeWaiters.delete(wake);
      }
    }
    if (turn.finished) throw new Error("MASTRA_AGENT_TURN_NOT_ACTIVE");
    assertActionLive(turn);
    if (turn.draining) throw new MastraAgentLoopStopped();
  }

  const projectWriteTails = new Map<string, Promise<void>>();

  async function runProjectWrite<T>(
    turn: Turn,
    write: (hold: HoldWrite) => Promise<T>,
    expiresAtMs?: number,
  ): Promise<T> {
    const key = JSON.stringify([turn.identity.workspaceId, turn.projectId]);
    const previous = projectWriteTails.get(key);
    // 先頭は待たずに開始する。再入に備え、書込みを呼ぶ前に末尾を登録する。
    let release!: () => void;
    const tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    projectWriteTails.set(key, tail);
    // 待機中に停止した分の末尾も、先行の書込みが終わるまで渡さない。
    let receipt = previous;
    const finish = () => {
      if (projectWriteTails.get(key) === tail) projectWriteTails.delete(key);
      release();
    };
    try {
      if (previous) {
        await waitForWrite(turn, previous, expiresAtMs);
        receipt = undefined;
      }
      if (expiresAtMs !== undefined && Date.now() >= expiresAtMs)
        throw new MastraAgentLoopStopped();
      return await write((done) => {
        receipt = done;
      });
    } finally {
      // 委譲後の停止・期限切れは呼び手だけに返す。後続は実行の終了を待つ。
      if (receipt) void receipt.then(finish);
      else finish();
    }
  }

  /** Whether reply text may go to this turn's window now. Reads only: unlike `assertLive`, it ends nothing. */
  const mayShowReplyText = (turn: Turn): boolean =>
    !turn.finished &&
    turn.forcedCause === null &&
    !turn.userStop &&
    !profileClosed() &&
    !turn.sender.isDestroyed() &&
    options.profile.isIssuedCallerIdentity(turn.identity);

  // -------------------------------------------------------------------------
  // The turn's reads (DR-MP4-5, W11): the hooks `runNativeRead` puts around a
  // Native read. Nothing connects a read to a turn yet; tests use `readHooks`.
  // -------------------------------------------------------------------------

  /**
   * The same checks as a send's (forced, user stop, the profile's three
   * states, the identity and the sender), called synchronously before the read
   * is sent and again after it answered. A turn the caller already left takes
   * no read (its slot may be released and no wait reads it): that check comes
   * right after the forced one and before the rest, so an ended turn is never
   * aborted nor marked cancelled by a late read.
   */
  const assertReadLive = (turn: Turn): void => {
    if (turn.forcedCause !== null)
      throw new MastraTurnAborted(turn.forcedCause);
    if (turn.finished) {
      throw new Error("MASTRA_TURN_READ_AFTER_END: the turn has ended");
    }
    assertLive(turn);
  };

  /** Counts a read from its start to Native's own settle, whoever stopped waiting. */
  const trackRead = (turn: Turn, settled: Promise<unknown>): void => {
    turn.readInFlight += 1;
    readTurns.add(turn);
    const done = (): void => {
      turn.readInFlight -= 1;
      if (turn.readInFlight === 0) {
        readTurns.delete(turn);
        const waiters = turn.readIdleWaiters;
        turn.readIdleWaiters = [];
        for (const resolve of waiters) resolve();
      }
      releaseSlotIfIdle(turn);
    };
    settled.then(done, done);
  };

  const readHooksOf = (turn: Turn): MainReadHooks => ({
    assertLive: () => assertReadLive(turn),
    trackInFlight: (settled) => trackRead(turn, settled),
  });

  // (g2): the errors that the chat-policy refusal throws, marked by identity. A user's
  // stop never reaches that branch: assertLive throws first, since userStop is set.
  const chatPolicyRefusals = new WeakSet<object>();
  // (g2): among those, the ones that met a refusal answer. The renderer refused, so it
  // did not run the operation (D51(c)). A result answer is not in this set: the renderer
  // had already run the proposal (mastraAgentTurnResponder), so its link stays pending.
  const refusedAnswerChecks = new WeakSet<object>();

  /** The same Stop/profile/identity/chat-policy check used before every send. */
  const assertTurnAuthority = async (
    turn: Turn,
    backend: MastraTurnBackend,
    waiting?: MemoryRunWait,
  ): Promise<void> => {
    assertLive(turn);
    turn.assertCurrentMemoryRun?.(waiting);
    const rawPolicy = await runNativeRead(
      () =>
        backend.dbExecute(
          "SELECT ai_policy FROM projects WHERE id = ? LIMIT 1",
          [turn.projectId],
          "get",
          JSON.stringify(turn.identity),
        ),
      {
        command: "db_execute",
        timeoutMs: MAIN_READ_CALLER_TIMEOUT_MS.db_execute,
        hooks: readHooksOf(turn),
      },
    );
    assertLive(turn);
    turn.assertCurrentMemoryRun?.(waiting);
    if (!projectAiChatPolicyAllows(rawPolicy)) {
      turn.userStop = true;
      turn.cancelObserved = true;
      // 回答の再検証中なら、質問は呼び手が拒否の印を付けてから閉じる。
      if (turn.detached) closeApproval(turn, "stopped");
      if (turn.completed === null && projectAiChatPolicyDamaged(rawPolicy))
        turn.policyDamage = new MastraAiPolicyDamaged();
      const refusal =
        turn.completed === null
          ? (turn.policyDamage ?? new MastraTurnCancelled())
          : new MastraAgentLoopStopped();
      chatPolicyRefusals.add(refusal);
      throw refusal;
    }
  };

  // -------------------------------------------------------------------------
  // The turn's sink: Main's sink, with the owner's checks and bookkeeping.
  // -------------------------------------------------------------------------

  const guardedSink = (turn: Turn): MainAgentAuditSink => {
    const inner = turn.sink;
    return {
      async begin(request: AgentAuditRequest) {
        assertActionLive(turn);
        const begun = inner.begin(request).then((handle) => {
          // Set inside the chain: a forced abort waiting for this begin sees it.
          turn.handle = handle;
          return handle;
        });
        turn.beginPromise = begun;
        const handle = await begun;
        if (turn.forcedCause !== null)
          throw new MastraTurnAborted(turn.forcedCause);
        return handle;
      },
      async dispatched(handle) {
        assertActionLive(turn);
        const inputId = options.injectedInputIdForDispatch?.(
          turn.turnId,
          handle.executionId,
        );
        await inner.dispatched(
          handle,
          inputId === undefined
            ? undefined
            : {
                conversationId: turn.chatSessionId,
                inputId,
                turnId: turn.turnId,
              },
        );
      },
      async complete(handle, completion: AgentAuditCompletion) {
        // A forced abort already closed the execution: the late completion is dropped.
        if (turn.forcedCause !== null) return;
        await inner.complete(handle, completion);
        if (turn.stoppedResponse === handle.executionId) assertLive(turn);
        turn.followUpSendPending = false;
        turn.completed = {
          executionId: handle.executionId,
          response: completion.response,
        };
      },
      async fail(handle, error) {
        if (error instanceof MastraTurnCancelled) {
          await inner.cancel(handle, {
            reason:
              turn.sentExecutionId === handle.executionId
                ? "user-stop-during-send"
                : "user-stop",
          });
        } else if (error instanceof MastraTurnAborted) {
          await inner.ambiguous(handle, { cause: error.cause2 });
        } else {
          await inner.fail(handle, error);
        }
      },
      ambiguous: (handle, input) => inner.ambiguous(handle, input),
      cancel: (handle, input) => inner.cancel(handle, input),
    };
  };

  // -------------------------------------------------------------------------
  // The turn's send: Native's `send_agent_message`, through Main's own closure.
  // -------------------------------------------------------------------------

  const trackNativeSend = <T>(turn: Turn, invoke: () => Promise<T>) => {
    turn.nativeInFlight += 1;
    const settled = (): void => {
      turn.nativeInFlight -= 1;
      releaseSlotIfIdle(turn);
    };
    try {
      const pending = Promise.resolve(invoke());
      pending.then(settled, settled);
      return pending;
    } catch (error) {
      settled();
      throw error;
    }
  };

  // A late start and the caller's finally share the same attempt budget.
  async function closeTurnRow(turn: Turn): Promise<void> {
    const { registryKey: key, forcedCause } = turn;
    if (!key || !lifecycle) return;
    const close: MastraCloseTarget = {
      forcedCause,
      quitting: closed === "quit",
      reason:
        turn.userStop || turn.cancelObserved ? "user_stop" : turn.closeWord,
    };
    rememberMastraClose(key, close);
    while (turn.closeAttempts < 3 && isMastraRunRegistered(key)) {
      turn.closeAttempts += 1;
      await closeRowOnce(key, close);
    }
  }

  async function canContinueReadOnly(turn: Turn): Promise<boolean> {
    const { projectId, chatSessionId } = turn;
    try {
      const scope = lifecycle?.openInterruptedRun?.();
      if (!scope?.isCurrent()) return false;
      const raw = await runNativeRead(
        () => scope.read("agentRunGetUnfinishedForSession", { chatSessionId }),
        {
          command: "agentRunGetUnfinishedForSession",
          timeoutMs: MAIN_READ_CALLER_TIMEOUT_MS.db_execute,
          hooks: readHooksOf(turn),
        },
      );
      const row: unknown = JSON.parse(raw);
      if (
        !scope.isCurrent() ||
        !isAgentRunReadRecord(row) ||
        !isBoundedId(row.runId) ||
        !isAgentRunReadVersion(row.version) ||
        row.projectId !== projectId ||
        row.chatSessionId !== chatSessionId ||
        typeof row.ownedByCaller !== "boolean" ||
        scope.isDriving(
          row.runId,
          chatSessionId,
          undefined,
          row.status === "interrupted" ? row.version : undefined,
        ) !== false
      )
        return false;
      switch (row.status) {
        case "interrupted":
        case "waiting_user":
        case "waiting_approval":
          return true;
        case "running":
        case "finalizing":
          return !row.ownedByCaller;
        default:
          return false;
      }
    } catch {
      return false;
    }
  }

  async function recheckReturnedMastraRuns(
    projectId: string,
    chatSessionId: string,
    returnedRows: ReturnType<typeof returnedMastraRuns>,
    turn?: Turn,
  ): Promise<boolean> {
    const scope = lifecycle?.openInterruptedRun?.();
    if (!scope?.isCurrent()) return false;
    try {
      const raw = await runNativeRead(
        () =>
          scope.read("agentRunGetUnfinishedForSession", {
            chatSessionId,
          }),
        {
          command: "agentRunGetUnfinishedForSession",
          timeoutMs: MAIN_READ_CALLER_TIMEOUT_MS.db_execute,
          hooks: turn ? readHooksOf(turn) : undefined,
        },
      );
      const row: unknown = JSON.parse(raw);
      if (!scope.isCurrent()) return false;
      if (row === null) {
        for (const { senderId, operationId } of returnedRows)
          forgetMastraRun({ senderId, operationId });
        return true;
      }
      if (
        !isAgentRunReadRecord(row) ||
        !isBoundedId(row.runId) ||
        !isAgentRunReadVersion(row.version) ||
        row.projectId !== projectId ||
        row.chatSessionId !== chatSessionId ||
        !(AGENT_RUN_STATUSES as readonly unknown[]).includes(row.status)
      )
        return false;
      let turnId = row.turnId;
      if (!isBoundedId(turnId)) {
        const viewRaw = await runNativeRead(
          () => scope.read("agentRunGetRunView", { runId: row.runId }),
          {
            command: "agentRunGetRunView",
            timeoutMs: MAIN_READ_CALLER_TIMEOUT_MS.db_execute,
            hooks: turn ? readHooksOf(turn) : undefined,
          },
        );
        const view: unknown = JSON.parse(viewRaw);
        if (
          !scope.isCurrent() ||
          !isAgentRunReadRecord(view) ||
          view.runId !== row.runId ||
          view.version !== row.version ||
          view.status !== row.status ||
          view.projectId !== projectId ||
          view.chatSessionId !== chatSessionId ||
          !isBoundedId(view.turnId)
        )
          return false;
        turnId = view.turnId;
      }
      const matching = returnedRows.filter(
        ({ operationId }) => operationId === turnId,
      );
      // Native の interrupted 記録は owner の回の終了証拠。DB 上は作者の破棄まで残る。
      if (
        [
          "interrupted",
          "completed",
          "failed",
          "cancelled",
          "discarded",
        ].includes(row.status as string)
      ) {
        for (const { senderId, operationId } of matching)
          forgetMastraRun({ senderId, operationId });
        return true;
      }
      if (matching.length === 0) {
        for (const { senderId, operationId } of returnedRows)
          forgetMastraRun({ senderId, operationId });
        return true;
      }
      // `returnedRows` exists only after this Main owner returned; active sends are not in it.
      return matching.length > 0;
    } catch {
      return false;
    }
  }

  async function startRecording(
    turn: Turn,
    key: RegistryKey,
    userMessageId: string,
    settings: unknown,
    route: AgentRoute,
    mastraOrigin?: MastraRunOrigin,
    mastraMemoryEnabled = false,
  ) {
    const binding = resolveAgentRunBinding(settings, route);
    if (!lifecycle || turn.recordingRefused || !binding || binding.reason) {
      if (options.memoryOwner) throw new Error("MASTRA_MEMORY_RUN_MISMATCH");
      turn.recordingRefused = true;
      return;
    }
    let remaining = returnedMastraRuns(key);
    if (
      remaining.length &&
      remaining.some(isMastraRunSaving) &&
      !remaining.some(({ close, readOnlySave }) => close || readOnlySave) &&
      !(await recheckReturnedMastraRuns(
        turn.projectId,
        turn.chatSessionId,
        remaining,
        turn,
      ))
    )
      throw new Error("MASTRA_AGENT_TURN_FAILED");
    remaining = returnedMastraRuns(key);
    if (remaining.some(isMastraRunSaving))
      throw new Error("MASTRA_AGENT_TURN_FAILED");
    for (let i = 0; remaining.length && i < 3; i++) {
      await Promise.all(
        remaining.map(({ senderId, operationId, projectId, close }) =>
          closeRowOnce({ senderId, operationId, projectId }, close),
        ),
      );
      assertActionLive(turn);
      remaining = remaining.filter(isMastraRunRegistered);
    }
    if (remaining.length) throw new Error("MASTRA_AGENT_TURN_FAILED");
    // Native may commit before start resolves. Fence early completion notifications too.
    if (options.memoryOwner) {
      if (isMastraRunRegistered(key))
        throw new Error("MASTRA_MEMORY_RUN_MISMATCH");
      registerMastraRun(key, true);
    }
    let result;
    try {
      result = await lifecycle.start({
        ...key,
        ...binding,
        userMessageId,
        route: "mastra",
        mastraMemoryTurn: true,
        ...(mastraOrigin && { mastraOrigin }),
        mastraMemoryEnabled,
      });
    } catch {
      // Never forward Native error text or treat an unknown failure as a write failure.
    }
    if (result?.kind !== "recorded") {
      if (options.memoryOwner) forgetMastraRun(key);
      turn.readOnlyContinuation =
        result?.kind === "unrecorded" &&
        result.cause === "conversation_busy" &&
        (await canContinueReadOnly(turn));
      const writeUnavailable =
        !options.memoryOwner &&
        (result?.kind === "not_recording" ||
          (result?.kind === "unrecorded" && result.cause === "write_failed"));
      if (!turn.readOnlyContinuation && !writeUnavailable)
        throw new Error("MASTRA_AGENT_TURN_FAILED");
      turn.recordingRefused = true;
      return;
    }
    if (!options.memoryOwner) registerMastraRun(key);
    turn.registryKey = key;
    turn.recordingStarted = { runId: result.runId, modelId: binding.modelId };
    // The caller may already have run its finally while Native was starting.
    if (turn.finished) await closeTurnRow(turn);
  }

  async function sendNativeAgent(
    turn: Turn,
    backend: MastraTurnBackend,
    args: Omit<AgentWireArgs, "callerIdentity">,
    settings: unknown,
    apiKey: string,
  ): Promise<AgentWireResponse> {
    const raw = await trackNativeSend(turn, () =>
      backend.sendAgentMessage!(args, settings, apiKey),
    );
    return JSON.parse(raw) as AgentWireResponse;
  }

  const sendFor = (
    turn: Turn,
    backend: MastraTurnBackend,
    credentials: { readonly settings: unknown; readonly apiKey: string },
    capabilities: Map<string, AgentWireCapabilityGrant>,
    announceSendAccepted: () => void,
    sameResponseDone: Set<string> | undefined,
    onDelta?: (delta: string) => void,
  ): AgentSend => {
    /** 停止に数えるのは、Native が停止の印だけを返した失敗。ほかの失敗は、そのまま伝える。 */
    const assertNotStopMark = (error: unknown): void => {
      if (
        turn.userStop &&
        error instanceof Error &&
        error.message === AI_REQUEST_STOPPED_BY_USER
      )
        assertActionLive(turn);
    };
    const receive = async (args: AgentWireArgs): Promise<AgentWireResponse> => {
      assertActionLive(turn);
      // Native does not take the caller identity here: a legacy permit, and the
      // identity was checked just above (DR-MP3-5). Never forwarded.
      const { callerIdentity: _identity, ...nativeArgs } = args;
      // Settings and the key were resolved once, before the turn began
      // (`start`): a run that cannot be sent is never begun (DR-MP3-13).
      const { settings, apiKey } = credentials;
      if (lifecycle && !turn.recordingStarted && !turn.recordingRefused)
        throw new Error("MASTRA_AGENT_TURN_FAILED");
      // The adapter has finished the audit appends, and the turn is still live.
      announceSendAccepted();
      const { executionId } = args.auditContext;
      // The slot is held until Native's own settle, whoever stopped waiting.
      if (onDelta) {
        if (args.tools.length || args.webSearch)
          throw new Error("MASTRA_AGENT_TURN_FAILED");
        const stop = new AbortController();
        turn.stopStream = () => stop.abort();
        turn.sentExecutionId = executionId;
        try {
          const response = await trackNativeSend(turn, () =>
            sendMastraChatStream(
              chatStreams,
              backend,
              {
                ...nativeArgs,
                callerIdentity: turn.identity,
                streamId: executionId,
              },
              settings,
              apiKey,
              AbortSignal.any([turn.controller.signal, stop.signal]),
              onDelta,
            ),
          );
          // 停止で切れた途中の本文は、届いた応答に数えない。
          if (turn.userStop && response.stopReason === "stopped")
            assertActionLive(turn);
          return response;
        } catch (error) {
          assertNotStopMark(error);
          throw error;
        } finally {
          turn.stopStream = undefined;
        }
      }
      if (typeof backend.sendAgentMessage !== "function") {
        throw new Error("IPC_BACKEND_UNAVAILABLE: sendAgentMessage");
      }
      turn.stopStream = () => {
        turn.stopStream = undefined;
        void backend.abortChatStream(executionId).catch(() => undefined);
      };
      turn.sentExecutionId = executionId;
      try {
        return await sendNativeAgent(
          turn,
          backend,
          nativeArgs,
          settings,
          apiKey,
        );
      } catch (error) {
        assertNotStopMark(error);
        throw error;
      } finally {
        turn.stopStream = undefined;
      }
    };
    /** 届いた応答を、段の記録・承認・書込みの許可へ渡す。 */
    const admit = async (
      args: AgentWireArgs,
      response: AgentWireResponse,
    ): Promise<AgentWireResponse> => {
      const toolUses = responseToolUses(response);
      // D65: the whole response is known here, before any of its calls runs. A
      // `done` that shares the response with a proposal is refused; the proposal runs.
      // Only while the plan tools are open: with the flag closed this is not run.
      if (sameResponseDone) {
        // 集合は応答ごとに作り直す。前の応答の id は、provider が次の応答で再利用しうる（P3-1）。
        // 前の応答の道具は、この応答を送る前に全部済んでいる（逐次の実行）。
        sameResponseDone.clear();
        const responseCalls = toolUses.map(({ name, input, id }) => ({
          name,
          args: input,
          id,
        }));
        for (const index of sameResponseDoneRefusals(responseCalls)) {
          const call = responseCalls[index];
          if (call) sameResponseDone.add(call.id);
        }
      }
      const guardGrants = !!(
        turn.assertCurrentMemoryRun ||
        turn.recordingStarted ||
        turn.deferredWriteGrants
      );
      if (guardGrants) assertActionLive(turn);
      if (recording && turn.recordingStarted && !turn.recordingRefused) {
        try {
          const result = await recording.recorder.recordResponse({
            senderId: turn.senderId,
            operationId: turn.turnId,
            projectId: turn.projectId,
            executionId: args.auditContext.executionId,
            chatMessageId: turn.chatMessageId,
            model: args.model ?? turn.recordingStarted.modelId,
            toolUses: toolUses.map(({ id, name, input, inputUnreadable }) => ({
              id,
              name,
              input,
              inputUnreadable,
            })),
          });
          if (result !== "recorded") turn.recordingRefused = true;
        } catch {
          turn.recordingRefused = true;
        }
        if (turn.recordingRefused && turn.detached)
          turn.approval?.close("finished");
        assertActionLive(turn);
      }
      if (turn.recordingRefused || turn.missingExposure) return response;
      if (turn.approval) {
        await turn.approval
          .observe(
            toolUses.filter(({ valid }) => valid),
            args.auditContext.executionId,
            args.model ?? null,
            turn.memoryEnabled,
          )
          .catch(() => undefined);
        assertActionLive(turn);
      }
      // 段を記録する回は、同じ応答の先行する読みで版が欠けることがある。
      // 方針の検査は応答時に行い、発行は各道具の実行判定を通るまで待つ。
      const pendingGrants: Array<() => void> = [];
      const withCapabilities = options.issueWriteCapabilities
        ? await options.issueWriteCapabilities(
            turn.senderId,
            args,
            response,
            backend,
            turn.identity,
            guardGrants
              ? (activate, id) => {
                  if (turn.deferredWriteGrants)
                    turn.deferredWriteGrants.set(
                      toolCallKey(args.auditContext.executionId, id),
                      activate,
                    );
                  else pendingGrants.push(activate);
                }
              : undefined,
          )
        : response;
      if (guardGrants) assertActionLive(turn);
      for (const activate of pendingGrants) activate();
      const issued = (withCapabilities as AgentWireResponse)
        .agentAuthorityCapabilities;
      const writeToolNames = new Set<string>(MASTRA_AGENT_WRITE_TOOL_NAMES);
      for (const [toolCallId, grant] of Object.entries(issued ?? {})) {
        const block = response.blocks.find(
          (candidate) =>
            candidate.type === "tool_use" && candidate.id === toolCallId,
        );
        if (block?.type === "tool_use" && writeToolNames.has(block.name)) {
          capabilities.set(toolCallKey(grant.executionId, toolCallId), grant);
        }
      }
      return withCapabilities as AgentWireResponse;
    };
    return async (args: AgentWireArgs) => {
      const response = await receive(args);
      // 停止の後に届いた応答は、使った量を監査に残すために返す。回は監査の後に止まる。
      const keepForAudit = () => {
        turn.stoppedResponse = args.auditContext.executionId;
        return response;
      };
      if (turn.userStop && turn.forcedCause === null) return keepForAudit();
      if (!hasReadableBlocks(response)) return response;
      try {
        return await admit(args, response);
      } catch (error) {
        if (error instanceof MastraTurnCancelled) return keepForAudit();
        throw error;
      }
    };
  };

  const summaryRole = (
    turn: Turn,
    backend: MastraTurnBackend,
    credentials: { readonly settings: unknown; readonly apiKey: string },
    expectedWorkspacePath: string,
    role: BackgroundMemoryRole,
    route: AgentRoute,
    admittedAtTurnStart: boolean,
  ): MastraSummaryRoleInput => {
    const append = backend.mastraMemoryAppendAuditBatch;
    if (!append) throw new Error("MASTRA_MEMORY_AUDIT_UNAVAILABLE");
    const selection = backgroundSelection(route);
    const sink = createMainAgentAuditSink({
      backend: {
        aiAuditAppendBatch: (workspace, _project, events) =>
          append.call(backend, workspace, turn.projectId, events, selection),
      },
      appVersion: options.appVersion,
      projectId: turn.projectId,
      expectedWorkspacePath,
      pathId: role,
      randomUUID,
    });
    const executions = new Map<string, Promise<MainAgentAuditHandle>>();
    const forget = (handle: MainAgentAuditHandle) => {
      const begin = executions.get(handle.executionId);
      if (begin) turn.backgroundExecutions.delete(begin);
      executions.delete(handle.executionId);
    };
    return {
      admittedAtTurnStart,
      route,
      async assertSendAllowed() {
        await assertTurnAuthority(turn, backend);
        if (!admittedAtTurnStart)
          throw new Error("MASTRA_MEMORY_CONSENT_REQUIRED");
        await authorizeBackgroundMemorySend(backend, role, selection);
        assertActionLive(turn);
      },
      audit: {
        async begin(request) {
          assertActionLive(turn);
          const begin = sink.begin(request);
          turn.backgroundExecutions.set(begin, sink);
          try {
            const handle = await begin;
            executions.set(handle.executionId, begin);
            return handle;
          } catch (error) {
            turn.backgroundExecutions.delete(begin);
            throw error;
          }
        },
        async dispatched(handle: MainAgentAuditHandle) {
          assertActionLive(turn);
          await sink.dispatched(handle);
        },
        async complete(handle: MainAgentAuditHandle, completion) {
          if (turn.forcedCause !== null) return;
          await sink.complete(handle, completion);
          forget(handle);
        },
        async fail(handle: MainAgentAuditHandle, error) {
          if (turn.forcedCause !== null) {
            await sink.ambiguous(handle, { cause: turn.forcedCause });
          } else if (error instanceof MastraTurnCancelled) {
            await sink.cancel(handle, { reason: "user-stop" });
          } else {
            await sink.fail(handle, error);
          }
          forget(handle);
        },
      },
      async send(request) {
        assertActionLive(turn);
        const raw = await trackNativeSend(turn, () =>
          backend.sendChatMessage(
            { ...request, callerIdentity: turn.identity },
            credentials.settings,
            credentials.apiKey,
          ),
        );
        if (turn.forcedCause !== null)
          throw new MastraTurnAborted(turn.forcedCause);
        return JSON.parse(raw) as AgentWireResponse;
      },
    };
  };

  const admittedMemorySummary = async (
    turn: Turn,
    backend: MastraTurnBackend,
    credentials: { readonly settings: unknown; readonly apiKey: string },
    expectedWorkspacePath: string,
    request: MastraAgentTurnStartRequest,
    model: string,
  ): Promise<NonNullable<MastraAgentTurnInput["memory"]>["summary"]> => {
    if (!backend.mastraMemoryAppendAuditBatch) return undefined;
    const route: AgentRoute = {
      provider: request.route.provider,
      model,
      endpointId: request.route.endpointId,
      expectedOllamaEndpoint: request.route.expectedOllamaEndpoint,
      apiVariant:
        model === request.route.model ? request.route.apiVariant : null,
      thinking: null,
      effort: null,
      reasoningEnabled: null,
      reasoningEffort: null,
      webSearch: null,
    };
    const selection = backgroundSelection(route);
    const [observer, reflector] = await Promise.allSettled([
      authorizeBackgroundMemorySend(backend, "memory_observer", selection),
      authorizeBackgroundMemorySend(backend, "memory_reflector", selection),
    ]);
    if (observer.status === "rejected" && reflector.status === "rejected")
      return undefined;
    assertActionLive(turn);
    const role = (
      name: BackgroundMemoryRole,
      result: PromiseSettledResult<void>,
    ) =>
      summaryRole(
        turn,
        backend,
        credentials,
        expectedWorkspacePath,
        name,
        route,
        result.status === "fulfilled",
      );
    return {
      language: request.loop.language,
      observer: role("memory_observer", observer),
      reflector: role("memory_reflector", reflector),
    };
  };

  // -------------------------------------------------------------------------
  // start
  // -------------------------------------------------------------------------

  /** The wire's messages as the runtime takes them: the leading system as `instructions`. */
  function splitMessages(request: MastraAgentTurnStartRequest): {
    readonly instructions: string;
    readonly messages: { role: "user" | "assistant"; content: string }[];
  } | null {
    const [first, ...rest] = request.messages;
    if (first === undefined || first.role !== "system") return null;
    const messages: { role: "user" | "assistant"; content: string }[] = [];
    for (const message of rest) {
      if (message.role === "system") return null;
      messages.push({ role: message.role, content: message.content });
    }
    const last = messages[messages.length - 1];
    if (last === undefined || last.role !== "user") return null;
    return { instructions: first.content, messages };
  }

  async function closeRowOnce(
    key: Pick<RegistryKey, "senderId" | "operationId" | "projectId">,
    close?: MastraCloseTarget,
  ): Promise<void> {
    if (!lifecycle) return;
    try {
      const attempt = close?.forcedCause
        ? interruptAfterMastraStart(
            key,
            close.forcedCause,
            close.quitting,
            lifecycle,
            log,
          )
        : closeRegistered(key, () =>
            close
              ? lifecycle.finishWithoutMessages(key, close.reason)
              : lifecycle.interrupt(
                  key,
                  closed === "quit" ? "app_shutdown" : "renderer_lost",
                ),
          );
      await raceDeadline<unknown>(attempt, 2_000);
    } catch {
      // A known terminal also removes the registration.
    }
    if (!close?.forcedCause && isMastraRunRegistered(key)) {
      try {
        log("warn", "MASTRA_RUN_INTERRUPT_FAILED");
      } catch {
        // The window has no caller left to handle a logging error.
      }
    }
  }

  function markReturned(
    turn: Turn,
    context: MastraTurnInvokeContext,
    key: RegistryKey,
    result: MastraAgentTurnStartResult,
  ) {
    // 画面が受け取れない応答には保存通知が来ない。
    if (turn.readOnlyContinuation && !parseMastraAgentTurnStartResult(result))
      throw new Error("MASTRA_AGENT_TURN_FAILED");
    turn.returned = true;
    if (turn.readOnlyContinuation) {
      watchReturnedMastraRun(key, context, closeRowOnce, false, {
        identity: turn.identity,
        profile: options.profile,
        assistantMessageId: turn.chatMessageId,
      });
    } else if (turn.registryKey)
      watchReturnedMastraRun(
        turn.registryKey,
        context,
        closeRowOnce,
        turn.memorySaveFailed,
      );
    return result.status === "completed" && turn.memorySaved !== undefined
      ? { ...result, memorySaved: turn.memorySaved }
      : result;
  }

  function assertInteractionCurrent(turn: Turn): void {
    assertActionLive(turn);
    if (
      turn.finished ||
      turn.win.isDestroyed() ||
      attached.get(turn.turnId) !== turn ||
      bySession.get(turn.chatSessionId) !== turn
    )
      throw new Error("MASTRA_AGENT_TURN_NOT_ACTIVE");
  }

  // 承認と質問は同じ窓の先頭だけが開ける。待機中には期限も回答先も作らない。
  async function withWindowInteraction<T>(
    turn: Turn,
    run: (open: OpenInteraction) => Promise<T>,
  ): Promise<T> {
    assertInteractionCurrent(turn);
    const backend = options.backend;
    if (!backend) throw new Error("IPC_BACKEND_UNAVAILABLE: dbExecute");
    const queue = interactions.get(turn.windowId) ?? [];
    let item!: Interaction;
    try {
      return await new Promise<T>((resolve, reject) => {
        const start = async () => {
          try {
            await assertTurnAuthority(turn, backend);
            assertInteractionCurrent(turn);
            const open: OpenInteraction = (show) => {
              assertInteractionCurrent(turn);
              // 表示後は既存の回答経路に委ね、受理済みの回答を停止で上書きしない。
              item.reject = () => {};
              return show();
            };
            resolve(await run(open));
          } catch (error) {
            reject(error);
          }
        };
        item = { turn, reject, start };
        queue.push(item);
        if (queue.length === 1) {
          interactions.set(turn.windowId, queue);
          item.start();
        }
      });
    } finally {
      const index = queue.indexOf(item);
      queue.splice(index, 1);
      if (index === 0 && turn.userStop)
        closeTurnWaits(turn, new MastraAgentLoopStopped());
      if (!queue.length) interactions.delete(turn.windowId);
      else if (index === 0) queue[0]!.start();
    }
  }

  async function requestUiTool(
    turnId: string,
    toolCallId: string,
    toolName: MastraAgentTurnQuestionToolName,
    args: Readonly<Record<string, unknown>>,
  ): Promise<MastraAgentTurnUiToolResult> {
    const turn = attached.get(turnId);
    if (!turn || turn.finished) throw new Error("MASTRA_AGENT_TURN_NOT_ACTIVE");
    if (toolName === "ask_user" && turn.detached)
      await waitForWrite(turn, turn.detached);
    const show = prepareQuestion(turn, toolCallId, toolName, args);
    return withWindowInteraction(turn, (open) => open(show));
  }

  function prepareQuestion(
    turn: Turn,
    toolCallId: string,
    toolName: MastraAgentTurnQuestionToolName,
    args: Readonly<Record<string, unknown>>,
    authorization?: AgentWireCapabilityGrant,
    hold?: HoldWrite,
  ) {
    const timeoutMs =
      toolName === "ask_user"
        ? MASTRA_AGENT_TURN_ASK_USER_TIMEOUT_MS
        : MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT_MS;
    const payload: MastraAgentTurnQuestionPayload = {
      turnId: turn.turnId,
      requestId: randomUUID(),
      toolCallId,
      toolName,
      args,
      ...(authorization ? { authorization } : {}),
      deadlineAt: Date.now() + timeoutMs,
    };
    const parsed = parseMastraAgentTurnQuestionPayload(payload);
    if (!parsed.ok) {
      if (parsed.issue === "body-too-long") {
        throw new Error(
          "Scene body text exceeds 60,000 UTF-16 characters. Propose it in several calls.",
        );
      }
      throw new Error("MASTRA_AGENT_TURN_QUESTION_INVALID");
    }
    return () =>
      deliverQuestion(
        turn,
        { ...parsed.value, deadlineAt: Date.now() + timeoutMs },
        timeoutMs,
        hold,
      );
  }

  /**
   * 出典に使う返答の行を、画面に用意させる。窓の質問の順番には入れない（作者の返事を待たせない）。
   * 作品の書込みの列に入る前に呼ぶ。用意できなければ投げ、書込みを始めない。
   * 待つ間に止まった回は、書込みの直前の確認が断る。
   */
  async function reserveReplyRow(
    turn: Turn,
    toolCallId: string,
    tool: SourceChatMessageToolName,
  ): Promise<void> {
    assertInteractionCurrent(turn);
    const reservation = (turn.replyRow ??= requestFromScreen(
      turn,
      toolCallId,
      RESERVE_REPLY_ROW,
      { tool },
      "assistant message row could not be reserved",
    ));
    try {
      await reservation;
    } catch (error) {
      if (turn.replyRow === reservation) turn.replyRow = undefined;
      throw error;
    }
  }

  /**
   * 出来事の付箋は、出来事と一緒に削除される。作者の取り消しで一緒に復元できるように、
   * 削除の前に画面へ控えさせる（保存を待つ付箋の変更は、画面だけが知っている）。
   * 作品の書込みの順番が来てから呼ぶ（待つ間に作者が変えた付箋も控える）。
   * 画面へ届かない時、失敗の返事、期限切れでは投げ、削除を始めない。
   * 付箋の一覧を読めない時は、作者の削除と同じく進み、取り消しの時に画面が知らせる。
   */
  async function holdEventStickies(
    turn: Turn,
    toolCallId: string,
    eventId: string,
  ): Promise<void> {
    assertInteractionCurrent(turn);
    await requestFromScreen(
      turn,
      toolCallId,
      HOLD_EVENT_STICKIES,
      { eventId },
      "the sticky notes of the event could not be kept for undo",
    );
  }

  async function requestFromScreen(
    turn: Turn,
    toolCallId: string,
    name: MastraAgentTurnScreenRequestName,
    args: Readonly<Record<string, unknown>>,
    failure: string,
  ): Promise<void> {
    try {
      const { error } = await prepareQuestion(turn, toolCallId, name, args)();
      if (error) throw new Error(error);
    } catch (error) {
      // 期限切れの文は「やり直さない」と伝える。この依頼はやり直せるので、別の文にする。
      if (error instanceof AgentToolGuidanceError)
        throw new Error(`${failure}: the app did not respond in time`, {
          cause: error,
        });
      throw error;
    }
  }

  function trackDelegatedWrite({
    turn: { sender, win },
    requestId,
    senderId,
    windowId,
    toolName,
    toolCallId,
  }: PendingQuestion) {
    return new Promise<void>((resolve) => {
      const finish = () => {
        delegatedWrites.delete(requestId);
        sender.removeListener("destroyed", finish);
        sender.removeListener("render-process-gone", finish);
        sender.removeListener("did-navigate", finish);
        win.removeListener("closed", finish);
        resolve();
      };
      delegatedWrites.set(requestId, {
        senderId,
        windowId,
        toolName,
        toolCallId,
        finish,
      });
      sender.on("destroyed", finish);
      sender.on("render-process-gone", finish);
      // 移動開始だけでは元の画面が残る場合がある。
      sender.on("did-navigate", finish);
      win.on("closed", finish);
    });
  }

  const questionLinkFailed = () =>
    log("warn", "MASTRA_AGENT_SESSION_PLAN_QUESTION_LINK_FAILED");

  async function sessionWork(turn: Turn, operation: Record<string, unknown>) {
    const backend = options.backend;
    if (
      !backend?.sessionWorkMain ||
      !options.profile.isIssuedCallerIdentity(turn.identity)
    )
      throw new Error();
    return backend.sessionWorkMain({
      ...operation,
      projectId: turn.projectId,
      chatSessionId: turn.chatSessionId,
    });
  }

  async function questionWork(
    turn: Turn,
    operation: Record<string, unknown>,
  ): Promise<unknown> {
    return JSON.parse(await sessionWork(turn, operation));
  }

  async function recordQuestion(
    turn: Turn,
    refId: string,
    sent: boolean,
    result: Promise<MastraAgentTurnUiToolResult>,
  ): Promise<void> {
    const candidate = await questionWork(turn, { op: "proposal_candidate" });
    if (candidate === null) return;
    if (typeof candidate !== "object" || !("taskId" in candidate))
      throw new Error();
    const { taskId } = candidate;
    if (taskId === null) return;
    if (typeof taskId !== "string" || !taskId) throw new Error();
    const record = async (
      outcome: "pending_answer" | "confirmed" | "failed",
    ) => {
      const written = await questionWork(turn, {
        op: "record_task_link",
        taskId,
        kind: "tool_call",
        refId,
        effect: "ui",
        outcome,
      });
      if (written !== "recorded" && written !== "unchanged") throw new Error();
    };
    if (!sent) return record("failed");
    // 採用された回答だけが resolve する。停止・失効・拒否は同じ質問の reject に集まる。
    await record("pending_answer");
    const answer = await result.catch(() => null);
    const content = answer?.content;
    const dismissed =
      typeof content === "object" &&
      content !== null &&
      "dismissed" in content &&
      content.dismissed === true;
    await record(
      answer && !answer.error && !dismissed ? "confirmed" : "failed",
    );
  }

  function deliverQuestion(
    turn: Turn,
    payload: MastraAgentTurnQuestionPayload,
    timeoutMs: number,
    hold?: HoldWrite,
  ): Promise<MastraAgentTurnUiToolResult> {
    // 同じ窓の別の質問を待つ間にも表示は変わる。
    if (!turn.sessionVisible && isUiOperationTool(payload.toolName))
      throw new Error(`Tool not available this turn: ${payload.toolName}`);
    if (
      questionsByRequest.has(payload.requestId) ||
      delegatedWrites.has(payload.requestId)
    ) {
      throw new Error("MASTRA_AGENT_TURN_QUESTION_ID_COLLISION");
    }
    const { toolCallId, toolName, deadlineAt, authorization } = payload;
    let pending!: PendingQuestion;
    const result = new Promise<MastraAgentTurnUiToolResult>(
      (resolve, reject) => {
        const timer = setTimeout(() => {
          expireQuestion(pending);
        }, timeoutMs);
        pending = {
          turn,
          requestId: payload.requestId,
          toolCallId,
          toolName,
          deadlineAt,
          senderId: turn.senderId,
          windowId: turn.windowId,
          resolve,
          reject,
          timer,
        };
      },
    );
    questionsByRequest.set(pending.requestId, pending);
    if (hold) hold(trackDelegatedWrite(pending));

    let sent = false;
    try {
      if (authorization) turn.writeDispatched = true;
      sent = sendQuestion(turn.senderId, payload);
    } catch {
      // A synchronous transport error closes the registered question below.
    }
    if (!sent) delegatedWrites.get(pending.requestId)?.finish();
    if (!sent && removeQuestion(pending)) {
      pending.reject(new Error("MASTRA_AGENT_TURN_QUESTION_DELIVERY_FAILED"));
    }
    const executionId = turn.handle?.executionId;
    if (
      toolName === "ask_user" &&
      turn.questionLinksEnabled &&
      !turn.recordingRefused &&
      executionId
    ) {
      // toolCallId は応答をまたぐと重なるので、実行 ID と組にする（links.rs が末尾で照合する）。
      const refId = `${executionId}:${toolCallId}`;
      // 記録だけを直列化し、表示・回答は Native の完了を待たせない。
      trackRead(
        turn,
        recordQuestion(turn, refId, sent, result).catch(questionLinkFailed),
      );
    }
    return result;
  }

  async function answer(
    context: MastraTurnInvokeContext,
    request: MastraAgentTurnAnswerRequest,
  ): Promise<MastraAgentTurnAnswerResult> {
    const pending = questionsByRequest.get(request.requestId);
    const delegated = delegatedWrites.get(request.requestId);
    const target = pending ?? delegated;
    if (
      !target ||
      target.senderId !== context.sender.id ||
      target.windowId !== context.win?.id
    ) {
      return { status: "refused", reason: "no-pending" };
    }
    if (
      "result" in request &&
      (request.result.toolCallId !== target.toolCallId ||
        request.result.name !== target.toolName)
    ) {
      return { status: "refused", reason: "invalid" };
    }
    // 実行終了の通知と回答の採用は別。遅れた回答は回に戻さない。
    delegated?.finish();
    if (!pending) return { status: "refused", reason: "no-pending" };
    if (Date.now() >= pending.deadlineAt) {
      expireQuestion(pending);
      return { status: "refused", reason: "no-pending" };
    }

    try {
      const backend = options.backend;
      if (!backend) throw new Error("IPC_BACKEND_UNAVAILABLE: dbExecute");
      // The recorder can legitimately be waiting for this exact interaction.
      const waiting =
        pending.toolName === "ask_user"
          ? "waiting_user"
          : pending.toolName === "apply_ai_tree_plan" ||
              pending.toolName === "propose_scene_body"
            ? "waiting_approval"
            : undefined;
      await assertTurnAuthority(pending.turn, backend, waiting);
      pending.turn.assertCurrentMemoryRun?.(waiting);
    } catch (error) {
      if (questionsByRequest.get(pending.requestId) !== pending) {
        return { status: "refused", reason: "no-pending" };
      }
      if (Date.now() >= pending.deadlineAt) {
        expireQuestion(pending);
        return { status: "refused", reason: "no-pending" };
      }
      // If Main cannot revalidate authority, consume the answer and stop this turn.
      if (removeQuestion(pending)) {
        stopTurn(pending.turn);
        // (g2): a refusal answer that main's chat check refuses did not run, as the
        // renderer's refusal did (D51(c)). A result answer did run (the renderer ran it).
        if ("refusal" in request && isMarked(chatPolicyRefusals, error)) {
          refusedAnswerChecks.add(error);
        }
        pending.reject(
          error instanceof MastraTurnAborted ||
            error instanceof MastraTurnCancelled ||
            error instanceof MastraAgentLoopStopped
            ? error
            : new MastraAgentLoopStopped(),
        );
      }
      return { status: "accepted", requestId: pending.requestId };
    }
    if (questionsByRequest.get(pending.requestId) !== pending) {
      return { status: "refused", reason: "no-pending" };
    }
    if (Date.now() >= pending.deadlineAt) {
      expireQuestion(pending);
      return { status: "refused", reason: "no-pending" };
    }
    if (!removeQuestion(pending)) {
      return { status: "refused", reason: "no-pending" };
    }
    if ("refusal" in request) {
      stopTurn(pending.turn);
      pending.reject(new MastraAgentUiRefused());
    } else {
      pending.resolve(request.result);
    }
    return { status: "accepted", requestId: pending.requestId };
  }

  /** The error the start rejects with, from what ended the turn. */
  function endError(turn: Turn, error: unknown): Error {
    // By the turn's own state first: Mastra and the adapter wrap what the
    // sink's guards throw, so the error's class is not what tells the cause.
    if (turn.forcedCause !== null)
      return new MastraTurnAborted(turn.forcedCause);
    if (turn.cancelObserved)
      return turn.policyDamage ?? new MastraTurnCancelled();
    if (error instanceof MastraTurnCancelled) return error;
    if (error instanceof MastraTurnAborted) return error;
    // The adapter wraps a send's failure. Check the message the renderer sees.
    const cause =
      isAgentModelError(error) && error.origin !== undefined
        ? error.origin
        : error;
    const message = cause instanceof Error ? cause.message : String(cause);
    if (turn.writeDispatched && message.includes(D2A_EGRESS_DENIED_MARKER)) {
      return new Error(
        "MASTRA_AGENT_TURN_FAILED: the turn failed after a write request",
      );
    }
    if (
      turn.recordingStarted &&
      !turn.writeDispatched &&
      message.includes(D2A_EGRESS_DENIED_MARKER)
    ) {
      return new Error(MASTRA_REGISTERED_TURN_FAILED);
    }
    return new Error(message);
  }

  const admissionRefusal = (
    context: MastraTurnInvokeContext,
  ): MastraAgentTurnStartResult | null => {
    if (!options.open) return refusal("gate-closed");
    if (closed === "quit") return refusal("unsupported");
    if (closed === "profile" || profileClosed()) return refusal("restricted");
    const { sender, win, callerIdentity } = context;
    if (
      sender.isDestroyed() ||
      !win ||
      win.isDestroyed() ||
      typeof callerIdentity !== "object" ||
      callerIdentity === null ||
      (callerIdentity as { senderId?: unknown }).senderId !== sender.id ||
      !options.profile.isIssuedCallerIdentity(callerIdentity)
    ) {
      return refusal("sender-refused");
    }
    return null;
  };

  const busyRefusal = (
    context: MastraTurnInvokeContext,
    request: MastraAgentTurnStartRequest,
  ): MastraAgentTurnStartResult | null => {
    const { sender } = context;
    const active = bySession.get(request.chatSessionId);
    // refused は旧経路へ回る。元の窓からの再入も保存終了の証拠にはならない。
    if (
      (active && (lifecycle || active.senderId !== sender.id)) ||
      isMastraRunSaving({ senderId: sender.id, operationId: request.turnId }) ||
      returnedMastraRuns(request).some(isMastraRunSaving)
    )
      throw new Error("MASTRA_AGENT_TURN_FAILED");
    if (switchDepth > 0 || options.memoryOwner?.accepting === false)
      return refusal("busy");
    if (
      attached.has(request.turnId) ||
      slotWaiters.has(request.turnId) ||
      active
    )
      return refusal("busy");
    if (senderCount(sender.id) >= perSenderMax || slots.size >= totalMax)
      return refusal("capacity");
    return null;
  };

  async function start(
    context: MastraTurnInvokeContext,
    request: MastraAgentTurnStartRequest,
  ): Promise<MastraAgentTurnStartResult> {
    const refused = admissionRefusal(context);
    if (refused !== null) return refused;
    const { model, provider } = request.route;
    if (
      typeof model !== "string" ||
      model.trim() === "" ||
      request.tools.includes(RESEARCH_SUBAGENT_TOOL) !==
        !!request.loop.research ||
      !allowedAgentProviders(request.route, request.agentOff).includes(provider)
    ) {
      return refusal("invalid");
    }
    const { sender, win, callerIdentity } = context;
    if (!win) return refusal("sender-refused");
    const backend = options.backend;
    const split = splitMessages(request);
    const workspacePath = (callerIdentity as { workspaceId?: unknown })
      .workspaceId;
    if (
      backend === null ||
      typeof backend.abortChatStream !== "function" ||
      (request.agentOff
        ? typeof backend.sendChatMessageStream !== "function" ||
          request.tools.length !== 0 ||
          request.route.webSearch !== null ||
          request.route.resolvedToolProtocol === "hermes" ||
          request.chatSessionId.startsWith("nir1-local-")
        : typeof backend.sendAgentMessage !== "function") ||
      typeof backend.aiAuditAppendBatch !== "function" ||
      split === null ||
      // Like the renderer, refuse only the unpublished placeholder (DR-MP4-1).
      (request.projectId === MASTRA_TURN_FALLBACK_PROJECT_ID &&
        !request.projectLoaded) ||
      typeof workspacePath !== "string" ||
      workspacePath.trim() === ""
    ) {
      return refusal("unsupported");
    }
    // The budget is counted on `loop.fallbackSystem`, and the model is sent the
    // leading system message (`split.instructions`). They are one text (the
    // legacy agent path passes the same string as both); where they differ the
    // budget would judge text that is not sent, so the start is refused.
    if (split.instructions !== request.loop.fallbackSystem) {
      return refusal("invalid");
    }
    const tokenizer = options.tokenizer;
    if (!tokenizer) return refusal("unsupported");
    const returnedRows = returnedMastraRuns(request);
    if (
      returnedRows.length &&
      returnedRows.some(isMastraRunSaving) &&
      !returnedRows.some(({ close, readOnlySave }) => close || readOnlySave) &&
      !(await recheckReturnedMastraRuns(
        request.projectId,
        request.chatSessionId,
        returnedRows,
      ))
    )
      throw new Error("MASTRA_AGENT_TURN_FAILED");
    const busy = busyRefusal(context, request);
    if (busy?.status === "refused" && busy.reason !== "capacity") return busy;
    const previous = [...slots].find(
      (turn) => turn.finished && turn.chatSessionId === request.chatSessionId,
    );
    if (previous) {
      // 書込みだけでなく、Native の送信と読取りも終えて枠を返すまで待つ。
      const waiting = new Promise<void>((resolve, reject) => {
        slotWaiters.set(request.turnId, {
          previous,
          senderId: sender.id,
          windowId: win.id,
          resolve,
          reject,
        });
      });
      const detach = listenForSenderExit(context, () => {
        slotWaiters
          .get(request.turnId)
          ?.reject(new MastraTurnAborted("sender-gone"));
      });
      try {
        if ((await raceDeadline(waiting, forcedBoundMs)) === TIMED_OUT)
          throw new Error("MASTRA_AGENT_TURN_FAILED");
      } finally {
        detach();
        slotWaiters.delete(request.turnId);
      }
      // 待つ間に公開条件や送信先が変わり得るため、画面で確かめ直す。
      return {
        status: "refused",
        command: "start",
        reason: "busy",
        waitedForSlot: true,
      };
    }
    if (busy !== null) return busy;
    const uiTools = request.tools.some((name) =>
      (MASTRA_UI_TOOL_NAMES as readonly string[]).includes(name),
    )
      ? new Map(
          createMastraUiToolDefinitions().map((tool) => [tool.name, tool]),
        )
      : null;
    const writeTools = request.tools.some((name) =>
      (MASTRA_AGENT_WRITE_TOOL_NAMES as readonly string[]).includes(name),
    )
      ? new Map(
          createMastraWriteToolDefinitions().map((tool) => [
            tool.name,
            tool.name === "propose_scene_body"
              ? {
                  ...tool,
                  description: `${tool.description}${PROPOSE_SCENE_BODY_DESCRIPTION_SUFFIX}`,
                }
              : tool,
          ]),
        )
      : null;
    const toolDefinitions: AgentReadToolDefinition[] = [];
    const readToolDefinitions: AgentReadToolDefinition[] = [];
    const readToolNames: M4ReadToolName[] = [];
    const uiToolNames: MastraUiToolName[] = [];
    const writeToolNames: MastraAgentWriteToolName[] = [];
    const planToolsOpen =
      !request.agentOff &&
      (options.sessionPlanToolsOpen ?? SESSION_PLAN_TOOLS_OPEN);
    const detachedApprovalOpen =
      planToolsOpen && (options.detachedApprovalOpen ?? DETACHED_APPROVAL_OPEN);
    let usedDetachedApproval = false;
    for (const name of request.tools) {
      if (
        !chatToolAllowed(
          name,
          request.route.provider,
          request.route.resolvedToolProtocol,
        )
      ) {
        return refusal("invalid");
      }
      if (isSessionPlanToolName(name)) {
        // D62: a request that names a plan tool is refused while the flag is closed;
        // while it is open, main presents the two tools itself (below).
        if (!planToolsOpen) return refusal("invalid");
        continue;
      }
      if (name === RESEARCH_SUBAGENT_TOOL) {
        toolDefinitions.push(RESEARCH_TOOL_DEFINITION);
        readToolDefinitions.push(RESEARCH_TOOL_DEFINITION);
        continue;
      }
      const readToolName = M4_READ_TOOL_NAMES.find(
        (candidate) => candidate === name,
      );
      if (readToolName) {
        const definition = m4Tools.get(name);
        if (!definition) return refusal("invalid");
        toolDefinitions.push(definition);
        readToolDefinitions.push(definition);
        readToolNames.push(readToolName);
        continue;
      }
      const uiToolName = MASTRA_UI_TOOL_NAMES.find(
        (candidate) => candidate === name,
      );
      const definition = uiToolName ? uiTools?.get(uiToolName) : undefined;
      if (uiToolName && definition) {
        toolDefinitions.push(definition);
        uiToolNames.push(uiToolName);
        continue;
      }
      const writeToolName = MASTRA_AGENT_WRITE_TOOL_NAMES.find(
        (candidate) => candidate === name,
      );
      const writeDefinition = writeToolName
        ? writeTools?.get(writeToolName)
        : undefined;
      if (!writeToolName || !writeDefinition) return refusal("invalid");
      toolDefinitions.push(writeDefinition);
      writeToolNames.push(writeToolName);
    }
    // D62: with the flag open, main presents both plan tools. The turn's names are
    // the request's other names plus these two, once each.
    if (planToolsOpen) {
      // The update's schema uses JSON Schema keys beyond the read subset type
      // (`maxItems`, `additionalProperties`). The shared type is not widened here
      // (D19); whether every key reaches the model is not checked by this change.
      toolDefinitions.push(
        createSessionPlanReadDefinition(),
        createSessionPlanUpdateDefinition() as AgentReadToolDefinition,
      );
    }
    const turnToolNames: readonly string[] = planToolsOpen
      ? [
          ...request.tools.filter((name) => !isSessionPlanToolName(name)),
          SESSION_PLAN_READ_TOOL_NAME,
          SESSION_PLAN_UPDATE_TOOL_NAME,
        ]
      : request.tools;
    // D65: the calls of a response whose `done` is refused, filled by `sendFor`.
    const sameResponseDone = new Set<string>();

    let rejectForced: (error: Error) => void = () => undefined;
    const forcedRace = new Promise<never>((_resolve, reject) => {
      rejectForced = reject;
    });
    // The race is awaited below; this keeps an abort that nobody awaits (the
    // turn ended first) from being an unhandled rejection.
    forcedRace.catch(() => undefined);
    const sink = createMainAgentAuditSink({
      backend,
      appVersion: options.appVersion,
      // The rows go in the project's chain, as the legacy route's do. The sink
      // hands this one value to the append and to the send's audit context, so
      // Native's dispatch precondition checks the same scope the rows are in.
      projectId: request.projectId,
      chatMessageId: request.chatMessageId,
      operationId: request.turnId,
      expectedWorkspacePath: workspacePath,
      randomUUID: request.agentOff
        ? () => MASTRA_CHAT_STREAM_PREFIX + randomUUID()
        : randomUUID,
    });
    const memoryRunRecorder =
      options.memoryOwner &&
      (options.runRecording?.memoryRunRecorder ?? options.memoryRunRecorder);
    const memoryRunKey = {
      senderId: sender.id,
      operationId: request.turnId,
      projectId: request.projectId,
      chatSessionId: request.chatSessionId,
      assistantMessageId: request.chatMessageId,
    };
    // Only a separate memory recorder expects an already admitted run.
    const startsHere = lifecycle && Object.is(memoryRunRecorder, lifecycle);
    const memoryRunId = startsHere
      ? undefined
      : memoryRunRecorder?.resolveMastraMemoryRun(memoryRunKey);
    if (memoryRunRecorder && !startsHere && !memoryRunId)
      throw new Error("MASTRA_MEMORY_RUN_MISMATCH");
    const turn: Turn = {
      assertCurrentMemoryRun: memoryRunRecorder
        ? (waiting) => {
            const expected = turn.recordingStarted?.runId ?? memoryRunId;
            if (
              turn.finished ||
              attached.get(turn.turnId) !== turn ||
              (expected !== undefined &&
                memoryRunRecorder.resolveMastraMemoryRun(
                  memoryRunKey,
                  waiting,
                ) !== expected)
            )
              throw new Error("MASTRA_MEMORY_RUN_MISMATCH");
          }
        : undefined,
      turnId: request.turnId,
      sender,
      win,
      senderId: sender.id,
      windowId: win.id,
      projectId: request.projectId,
      projectLoaded: request.projectLoaded,
      chatSessionId: request.chatSessionId,
      sessionVisible: request.sessionVisible === true,
      writerSessionId: request.writerSessionId,
      currentSceneId: request.currentSceneId,
      chatMessageId: request.chatMessageId,
      identity: callerIdentity as MainIssuedCallerIdentity,
      controller: new AbortController(),
      sink,
      handle: null,
      beginPromise: null,
      backgroundExecutions: new Map(),
      writes: createAgentWriteCounter({ now: Date.now }),
      writeWaiters: new Set(),
      writeDispatched: false,
      returned: false,
      memorySaveFailed: false,
      closeWord: "provider_error",
      closeAttempts: 0,
      recordingRefused:
        options.runRecording !== undefined &&
        (!lifecycle ||
          request.route.webSearch !== null ||
          !request.chatSessionId.trim()),
      userStop: false,
      cancelObserved: false,
      forcedCause: null,
      forcedTerminal: null,
      rejectForced,
      nativeInFlight: 0,
      readInFlight: 0,
      readIdleWaiters: [],
      followUpSendPending: false,
      completed: null,
      finished: false,
      slotReleased: false,
      detach: () => undefined,
    };
    // From here to the first await nothing else runs: the table and the
    // listeners are in place before the turn can be reached.
    attached.set(turn.turnId, turn);
    bySession.set(turn.chatSessionId, turn);
    slots.add(turn);
    turn.detach = listenForSenderExit(context, () => {
      void forceAbort(turn, "sender-gone");
    });
    const progress = createMastraAgentTurnProgressSender(sender, turn.turnId);
    const limits = {
      tokenBudget: request.loop.tokenBudget,
      maxToolCalls: request.loop.maxToolCalls,
      maxUserQuestions: request.loop.maxUserQuestions,
    };
    let loopState = createAgentLoopRuleState(limits);
    let limitReplyReceived = false;
    let finalText = "";
    let tokensIn: number | null = null;
    let tokensOut: number | null = null;
    let cost: number | null = null;
    const toolCallRecords: MastraAgentTurnToolCallRecord[] = [];
    const toolCallRecordIndexes = new Map<string, number>();
    // 同じ ID が後の応答で再利用されるので、この応答の拒否だけを段と共有する。
    const refusedApprovalArgs = new Map<string, MastraRefusedApprovalArgs>();
    const recordedIds = new Set<string>();
    // Reused IDs and Stop recoveries must not crowd out completed first uses.
    const deferrable: boolean[] = [];
    const startedToolCallKeys = new Set<string>();
    const completedToolCallKeys = new Set<string>();
    const uiToolResults = new Map<string, MastraAgentTurnUiToolResult>();
    const writeToolResults = new Map<
      string,
      { readonly content: unknown; readonly undoId?: string }
    >();
    const nativeWriteOutput = (name: string, content: unknown) => {
      const text = JSON.stringify(content);
      return {
        text,
        summary: `${name} completed`,
        tokensUsed: tokenizer.countTokens(text),
      };
    };
    let declaredToolNames = new Set<string>();
    const citations: MastraAgentTurnCitation[] = [];
    let finalThinkingBlocks: MastraAgentTurnThinkingBlock[] = [];
    let terminalSent = false;
    // One response that is not shown closes the rest: what the window has is
    // always the start of `finalText`.
    let replyTextOpen = true;
    let historyUnavailableReported = false;
    let preparedSendProgress: {
      sendIndex: number;
      restrictToReads: () => void;
      overflow?: ContextWindowExceededError;
      usage: ReturnType<typeof progressUsage>;
      cacheDowngradeReason: NonNullable<
        ReturnType<typeof finalizeTurnPayload>["cacheDowngradeReason"]
      > | null;
    } | null = null;
    const makeLoopResult = (
      stoppedReason = loopState.aborted
        ? "aborted"
        : (getAgentLimitReason(loopState) ??
          resolveAgentStoppedReason(loopState)),
    ): MastraAgentTurnLoopResult => {
      const result = {
        finalText,
        toolCallRecords: [...toolCallRecords],
        stoppedReason,
        usage: { totalTokens: loopState.tokensUsed, tokensIn, tokensOut, cost },
        citations,
        finalThinkingBlocks,
      };
      if (parseMastraAgentTurnLoopResult(result)) return result;

      // Check each record at its wire depth without rechecking the turn text.
      const validRecords: MastraAgentTurnToolCallRecord[] = [];
      const validDeferrable: boolean[] = [];
      for (const [i, record] of toolCallRecords.entries()) {
        if (
          parseMastraAgentTurnLoopResult({
            finalText: "",
            toolCallRecords: [record],
            stoppedReason,
            usage: result.usage,
            citations: [],
            finalThinkingBlocks: [],
          })
        ) {
          validRecords.push(record);
          validDeferrable.push(deferrable[i]!);
        }
      }
      result.toolCallRecords = validRecords;
      if (parseMastraAgentTurnLoopResult(result)) return result;
      if (!validDeferrable.includes(true)) return result;

      const records = validRecords.filter((_, i) => !validDeferrable[i]);
      result.toolCallRecords = records;
      let skipped = 0;
      for (const [i, record] of validRecords.entries()) {
        if (!validDeferrable[i]) continue;
        records.splice(i - skipped, 0, record);
        if (!parseMastraAgentTurnLoopResult(result)) {
          records.splice(i - skipped, 1);
          skipped++;
        }
      }
      return result;
    };
    const sendTerminalProgress = (
      event: MastraAgentTurnProgressEvent,
    ): boolean => {
      if (terminalSent) return false;
      terminalSent = true;
      progress.send(event);
      return true;
    };
    const controlMessages = {
      uiLanguage: request.loop.language,
      ...request.loop.controlMessages,
    };

    try {
      // The tokenizer is made ready AFTER the turn is registered: a Stop, a
      // closed window, a workspace switch or a profile quiesce that arrives
      // while it loads reaches this turn (the same races as the runtime load).
      // A tokenizer that cannot be made ready is a refusal to start (fail
      // closed): no audit row exists and the renderer takes its own engine.
      const tokenizerReady = await Promise.race([
        tokenizer.ensureReady().then(
          () => true,
          () => false,
        ),
        forcedRace,
      ]);
      if (turn.forcedCause !== null)
        throw new MastraTurnAborted(turn.forcedCause);
      if (turn.userStop) {
        turn.cancelObserved = true;
        throw new MastraTurnCancelled();
      }
      if (!tokenizerReady) return refusal("unsupported");
      let readBindingsModule: typeof MastraTurnReadBindings | null = null;
      if (readToolDefinitions.length > 0) {
        const loaded = await Promise.race([
          loadReadBindings().then(
            (module) => ({ module }),
            () => ({ module: null }),
          ),
          forcedRace,
        ]);
        if (turn.forcedCause !== null)
          throw new MastraTurnAborted(turn.forcedCause);
        if (turn.userStop) {
          turn.cancelObserved = true;
          throw new MastraTurnCancelled();
        }
        if (loaded.module === null) return refusal("unsupported");
        readBindingsModule = loaded.module;
      }
      const runtime = await Promise.race([loadRuntime(), forcedRace]);
      // Stopped or detached while the runtime was loading: no row was written.
      if (turn.forcedCause !== null)
        throw new MastraTurnAborted(turn.forcedCause);
      if (turn.userStop) {
        turn.cancelObserved = true;
        throw new MastraTurnCancelled();
      }
      // Settings and the key are resolved ONCE, here, through the contract's own
      // function (not a copy), before the Agent runs and before any audit row:
      // a run that is known not to be sendable (no key, unreadable settings) is
      // not begun, so no start-only row and no failed provider turn is made for
      // an ordinary user state. The failure is the caller's `ok:false`; it is
      // not logged here (it is not a fault of Main's).
      const credentials = await Promise.race([
        resolveRequiredAiKeyAndSettings(
          backend,
          {
            provider: request.route.provider,
            endpointId: request.route.endpointId,
          },
          { backend, shell: {}, secrets: options.secrets },
          "mastra_agent_turn_start",
          true,
        ),
        forcedRace,
      ]);
      // The identity, the profile or a stop may have changed during the await.
      assertLive(turn);
      const readContext = {
        backend: options.backend!,
        identity: turn.identity,
        hooks: readHooksOf(turn),
        projectId: turn.projectId,
        currentSceneId: turn.currentSceneId,
        tokenizer,
      };
      // 回の始めは空。再開した回も、読み直すまで前の読みを書き込みの根拠にしない。
      const eventReads = createAgentToolLoop();
      const turnReadBindings =
        readToolNames.length === 0
          ? null
          : await readBindingsModule!.createTurnReadBindings({
              ...readContext,
              request: { ...request, tools: readToolNames },
              toolDefinitions: readToolDefinitions,
              resultTokenCap: Math.max(
                1,
                Math.floor(
                  request.loop.tokenBudget * TOOL_RESULT_TOKEN_CAP_RATIO,
                ),
              ),
              eventReads,
            });
      let uiOperationAttempts = 0;
      const writeCapabilities = new Map<string, AgentWireCapabilityGrant>();
      if (
        options.approval &&
        writeToolNames.some((name) => MASTRA_APPROVAL_TOOLS.has(name))
      ) {
        turn.approval = createMastraApproval(options.approval, {
          backend,
          profile: options.profile,
          identity: turn.identity,
          sender: turn.sender,
          projectId: turn.projectId,
          turnId: turn.turnId,
          chatMessageId: turn.chatMessageId,
          chatSessionId: turn.chatSessionId,
          trackInFlight: readHooksOf(turn).trackInFlight,
          senderIsCurrent: () =>
            mayShowReplyText(turn) &&
            !win.isDestroyed() &&
            turn.identity.workspaceId === workspacePath,
        });
      }
      const runFigure = createFigureTurn();
      const runPage = createPageTurn();
      const uiToolBindings = uiToolNames.map((name) => {
        const definition = uiTools?.get(name);
        if (!definition) throw new Error("MASTRA_AGENT_UI_TOOL_MISSING");
        const readOnly =
          name === "get_ui_state" ||
          name === "get_app_help_index" ||
          name === "get_app_help";
        return {
          name,
          readOnly,
          description: definition.description,
          execute: async (
            args: unknown,
            { toolCallId }: { toolCallId: string },
          ) => {
            if (isUiOperationTool(name)) {
              uiOperationAttempts += 1;
              if (uiOperationAttempts > MAX_UI_OPERATIONS_PER_TURN) {
                const message = `UI operation limit reached (${MAX_UI_OPERATIONS_PER_TURN} per response). Do not operate the UI further; tell the user what you did and that they can undo it from the tool result.`;
                throw new Error(message);
              }
            }
            const key = toolCallKey(turn.handle?.executionId, toolCallId);
            const requestTool = () =>
              requestUiTool(
                turn.turnId,
                toolCallId,
                name,
                args as Readonly<Record<string, unknown>>,
              );
            const result: MastraAgentTurnUiToolResult =
              name === SHOW_FIGURE || name === SHOW_PAGE
                ? await (name === SHOW_PAGE ? runPage : runFigure)(
                    toolCallId,
                    async () => {
                      try {
                        return await requestTool();
                      } catch (error) {
                        if (
                          !(error instanceof Error) ||
                          error.message !== "MASTRA_AGENT_TURN_QUESTION_INVALID"
                        )
                          throw error;
                        return {
                          content: null,
                          summary: "",
                          error:
                            name === SHOW_PAGE
                              ? PAGE_ERRORS.input
                              : "Invalid diagram arguments or size.",
                          tokensUsed: 0,
                        };
                      }
                    },
                  )
                : await requestTool();
            uiToolResults.set(key, result);
            if (result.error) {
              if (readOnly) throw new AgentToolGuidanceError(result.error);
              throw new Error(result.error);
            }
            return {
              text:
                result.content == null
                  ? result.summary || "No result (not found)."
                  : JSON.stringify(result.content),
              summary: result.summary,
              tokensUsed: result.tokensUsed,
            };
          },
        };
      });
      const waitingForQuestion = () =>
        [...questionsByRequest.values()].some(
          (q) => q.turn === turn && q.toolName === "ask_user",
        );
      const work = (operation: Record<string, unknown>) =>
        sessionWork(turn, operation);
      const recordDetachedResult = (
        key: string,
        tokensUsed: number,
        outcome: ApprovalLinkOutcome,
        result: Parameters<typeof mastraApprovalText>[1],
        fieldRefusal: string | null,
      ) => {
        const write = writeToolResults.get(key);
        writeToolResults.delete(key);
        const index = toolCallRecordIndexes.get(key);
        if (index === undefined) return;
        // AI が受け取った固定文だけを、一度だけ計上する。遅い onToolResult も同じ鍵で拒む。
        if (!completedToolCallKeys.has(key)) {
          loopState = recordToolResultTokens(loopState, tokensUsed);
          completedToolCallKeys.add(key);
        }
        const call = toolCallRecords[index]!;
        toolCallRecords[index] = {
          ...call,
          ...write,
          tokensUsed,
          resultSummary: write
            ? `${call.name} completed`
            : outcome === "unknown"
              ? "MASTRA_AGENT_WRITE_RESULT_INVALID"
              : (fieldRefusal ??
                mastraApprovalText(request.loop.language, result)),
        };
      };
      const executeWrite = async (
        name: MastraAgentWriteToolName,
        args: unknown,
        toolCallId: string,
        executionId: string | undefined,
        openDelegated?: OpenInteraction,
        mayDetach = false,
      ) => {
        const key = toolCallKey(executionId, toolCallId);
        const needsApproval = MASTRA_APPROVAL_TOOLS.has(name);
        if (turn.missingExposure || (turn.recordingRefused && !needsApproval))
          throw new Error(MASTRA_WRITE_REFUSED);
        // 承認を求める前、許可を使う前に断る。
        const inputError = agentWriteInputError(
          name,
          args as Record<string, unknown>,
        );
        if (inputError) throw new Error(inputError);
        assertEventDetailRead(name, args, eventReads);
        const approval = turn.approval;
        let exchange: DetachedSettlement | undefined;
        let nativeFailure: ReturnType<typeof detachedNativeFailure> | undefined;
        let fieldRefusal: string | null = null;
        let settlement:
          | ((outcome: ApprovalLinkOutcome) => Promise<void>)
          | undefined;
        const dispatchWrite = async (hold?: HoldWrite) => {
          const grant = needsApproval ? exchange?.grant : directGrant;
          if (grant && name === "delete_event")
            await holdEventStickies(
              turn,
              toolCallId,
              eventIdOf(args as Record<string, unknown>),
            );
          if (needsApproval) {
            assertLive(turn);
            if (!grant || !exchange?.stillApproved())
              throw new Error(
                mastraApprovalText(request.loop.language, exchange?.result),
              );
            turn.assertCurrentMemoryRun?.();
          }
          if (!grant || !options.issueWriteCapabilities) {
            throw new Error("MASTRA_AGENT_WRITE_CAPABILITY_MISSING");
          }
          const command = MASTRA_WRITE_COMMANDS[name];
          const backend = options.backend;
          if (!backend) throw new Error("IPC_BACKEND_UNAVAILABLE: writer");
          const spec = NAPI_COMMANDS[command];
          if (!spec) throw new Error("MASTRA_AGENT_WRITE_COMMAND_MISSING");
          if (!args || typeof args !== "object" || Array.isArray(args)) {
            throw new Error("MASTRA_AGENT_WRITE_INPUT_INVALID");
          }
          const requestId = options.agentAuthorityRequestId?.({
            toolName: name,
            projectId: turn.projectId,
            executionId: grant.executionId,
            toolCallId,
          });
          if (!requestId || !options.bindWriteCapability) {
            throw new Error("MASTRA_AGENT_WRITE_BINDING_UNAVAILABLE");
          }
          const normalized = normalizeMastraAgentWriteInput(
            name,
            args as Record<string, unknown>,
          );
          if (name === "apply_ai_tree_plan" || name === "propose_scene_body") {
            if (!openDelegated)
              throw new Error("MASTRA_AGENT_WRITE_BINDING_UNAVAILABLE");
            const checkGrant = () => {
              if (
                (exchange && !exchange.stillApproved()) ||
                !isAgentAuthorityGrantCurrent(
                  grant,
                  turn.senderId,
                  turn.projectId,
                  toolCallId,
                  name,
                )
              )
                throw new Error(
                  exchange
                    ? mastraApprovalText(request.loop.language, exchange.result)
                    : "MASTRA_AGENT_WRITE_CAPABILITY_MISSING",
                );
            };
            const show = prepareQuestion(
              turn,
              toolCallId,
              name,
              normalized,
              grant,
              hold,
            );
            // D9a・D50・D51：結び付けは注入された時だけ行う（注入しない既定では行わない）。
            // D66: the link is written only while the plan tools are open.
            const linking =
              planToolsOpen && name === SESSION_PLAN_LINKED_PROPOSAL_TOOL_NAME
                ? options.sessionPlanProposal
                : undefined;
            const stagingId = linking
              ? linking.stagingIdOf(grant.capability, {
                  senderId: turn.senderId,
                  projectId: turn.projectId,
                  toolCallId,
                  executionId: grant.executionId,
                })
              : null;
            if (linking && !stagingId) {
              throw new Error("MASTRA_AGENT_WRITE_CAPABILITY_MISSING");
            }
            let linked: SessionPlanLinkResult | null = null;
            let sent = false;
            let result: MastraAgentTurnUiToolResult;
            let finishLink: (() => void) | undefined;
            try {
              if (linking && stagingId) {
                assertInteractionCurrent(turn);
                checkGrant();
                // 停止で窓の列を離れても、作品の列では紐付けの決着まで待つ。
                finishLink = turn.writes.open().start();
                linked = await linking.link({
                  backend,
                  projectId: turn.projectId,
                  chatSessionId: turn.chatSessionId,
                  stagingId,
                  assertLive: () => assertActionLive(turn),
                });
              }
              await assertTurnAuthority(turn, backend);
              result = await openDelegated(() => {
                checkGrant();
                sent = true;
                return show();
              });
            } catch (error) {
              // 送信前の失効と明示的な拒否だけが未実行。送信後の停止・期限切れは結果不明。
              if (
                linking &&
                stagingId &&
                linked &&
                (!sent ||
                  error instanceof MastraAgentUiRefused ||
                  isMarked(refusedAnswerChecks, error))
              ) {
                try {
                  await linking.settle({
                    backend,
                    projectId: turn.projectId,
                    chatSessionId: turn.chatSessionId,
                    stagingId,
                    taskId: linked.taskId,
                    outcome: "failed",
                  });
                } catch (settleError) {
                  // 例外の伝わり方は変えない（settle の例外が出る）。記録だけを残す（P3-3）。
                  log("warn", "MASTRA_AGENT_SESSION_PLAN_LINK_SETTLE_FAILED");
                  throw settleError;
                }
              }
              throw error;
            } finally {
              if (finishLink) {
                finishLink();
                releaseSlotIfIdle(turn);
              }
            }
            uiToolResults.set(key, result);
            if (result.error) throw new Error(result.error);
            if (linking && stagingId && linked) {
              // D51(a)：発行値と一致しない結果は壊れている。何も更新せず、link は pending のまま。
              const content = result.content as
                | Record<string, unknown>
                | undefined;
              if (content?.stagingId !== stagingId) {
                throw new Error("MASTRA_AGENT_WRITE_RESULT_INVALID");
              }
            }
            if (result.content !== undefined) {
              writeToolResults.set(key, {
                content: result.content,
                ...(result.undoId ? { undoId: result.undoId } : {}),
              });
            }
            if (name === "apply_ai_tree_plan") {
              if (!result.undoId) {
                throw new Error("MASTRA_AGENT_WRITE_RESULT_INVALID");
              }
              writeToolResults.set(key, {
                content: result.content,
                undoId: result.undoId,
              });
              const content = result.content as Record<string, unknown>;
              const targetId = ["createdIds", "movedIds", "renamedIds"]
                .flatMap((key) =>
                  Array.isArray(content?.[key])
                    ? (content[key] as unknown[])
                    : [],
                )
                .find((id): id is string => typeof id === "string");
              sendWriteCompleted(turn.senderId, {
                targetId: targetId ?? requestId,
                undoId: result.undoId,
              });
            }
            assertLive(turn);
            if (linking && stagingId && linked) {
              // D51(a)・D14：生きている turn の中でだけ、proposed に更新する。
              const finish = turn.writes.open().start();
              try {
                await linking.settle({
                  backend,
                  projectId: turn.projectId,
                  chatSessionId: turn.chatSessionId,
                  stagingId,
                  taskId: linked.taskId,
                  outcome: "proposed",
                });
              } finally {
                finish();
                releaseSlotIfIdle(turn);
              }
            }
            const text = JSON.stringify(result.content);
            return {
              text,
              summary: result.summary,
              tokensUsed: result.tokensUsed,
            };
          }
          const ticket = turn.writes.open();
          const canResolve = async (ids: readonly string[]) =>
            (await loadReadBindings()).canResolveCodexEntries(
              readContext,
              ids,
              turnReadBindings?.codexEntry,
            );
          if (name === "update_foreshadow") {
            const id =
              typeof normalized.foreshadowId === "string"
                ? normalized.foreshadowId.trim()
                : "";
            const visible =
              id &&
              (await loadReadBindings()
                .then((reads) => reads.canResolveForeshadow(readContext, id))
                .catch(() => false));
            assertActionLive(turn);
            if (!visible) throw new Error("foreshadow not found in project");
            normalized.foreshadowId = id;
          }
          if (name === "update_codex_entry") {
            const entryId =
              typeof normalized.entryId === "string"
                ? normalized.entryId.trim()
                : "";
            if (!entryId) throw new Error("Entry not found");
            normalized.entryId = entryId;
            let resolved = false;
            try {
              const raw = await runNativeRead(
                () =>
                  backend.dbExecute(
                    "SELECT version FROM codex_entries WHERE id = ? AND project_id = ? LIMIT 1",
                    [entryId, turn.projectId],
                    "get",
                    JSON.stringify(turn.identity),
                  ),
                {
                  command: "db_execute",
                  timeoutMs: MAIN_READ_CALLER_TIMEOUT_MS.db_execute,
                  hooks: readHooksOf(turn),
                },
              );
              const rows = (JSON.parse(raw) as { rows?: unknown }).rows;
              const version: unknown = Array.isArray(rows)
                ? rows[0]?.version
                : undefined;
              if (typeof version === "number") {
                normalized.baseVersion = version;
                resolved = await canResolve([entryId]);
              }
            } catch {
              assertActionLive(turn);
              throw new Error("MASTRA_AGENT_ENTRY_CHECK_UNAVAILABLE");
            }
            assertActionLive(turn);
            if (!resolved) throw new Error("Entry not found");
          }
          const linkedIds = linkedCodexIds(name, normalized);
          if (linkedIds.length > 0) {
            const resolved = await canResolve(linkedIds).catch(() => null);
            assertActionLive(turn);
            if (resolved === null)
              throw new Error("MASTRA_AGENT_ENTRY_CHECK_UNAVAILABLE");
            if (!resolved) throw new Error("Entry not found");
          }
          if (writesReadEvent(name)) {
            const eventId = eventIdOf(normalized);
            normalized.eventId = eventId;
            if (typeof backend.eventGetVersion !== "function") {
              throw new Error("MASTRA_AGENT_EVENT_VERSION_UNAVAILABLE");
            }
            const rawVersion = await backend.eventGetVersion(
              turn.projectId,
              eventId,
            );
            const version: unknown = JSON.parse(rawVersion);
            if (typeof version !== "number" || !Number.isSafeInteger(version)) {
              throw new Error("Event not found");
            }
            normalized.baseVersion = eventWriteVersion(
              name,
              normalized,
              eventReads,
              version,
            );
          }
          const payload: CommandArgs = {
            ...normalized,
            projectId: turn.projectId,
            sessionId: turn.writerSessionId,
            writerSessionId: turn.writerSessionId,
            requestId,
            eventUid: `${requestId}:event`,
            origin: "ai-apply",
            originalTransactionId: null,
            undoJournalId: null,
            toolCallId,
            executionId: grant.executionId,
            chatMessageId: grant.chatMessageId,
            mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
            agentAuthorityCapability: grant.capability,
          };
          turn.assertCurrentMemoryRun?.();
          const bound = await options.bindWriteCapability(
            command,
            payload,
            turn.senderId,
            backend,
            turn.identity,
          );
          if (!bound) throw new Error("MASTRA_AGENT_WRITE_CAPABILITY_INVALID");
          assertActionLive(turn);
          if (win.isDestroyed()) throw new MastraTurnAborted("sender-gone");
          if (exchange && !exchange.stillApproved())
            throw new Error(
              mastraApprovalText(request.loop.language, exchange.result),
            );
          const finishWrite = ticket.start();
          const settleNative = settlement;
          settlement = undefined;
          try {
            turn.writeDispatched = true;
            const content = await runMastraWriteForAgent(
              command,
              request.loop.language,
              () => {
                const write = spec.run(
                  backend,
                  { payload: bound },
                  { backend, shell: {} },
                );
                if (!settleNative) return write;
                // AI 向けの固定文に変換される前に、Native 自身の断りを識別する。
                return write.catch((error: unknown) => {
                  nativeFailure = detachedNativeFailure(command, error);
                  if (
                    name === "remove_event_relation" &&
                    error instanceof Error
                  )
                    fieldRefusal = fieldAuthorityRefusalText(
                      error.message,
                      request.loop.language,
                    );
                  throw error;
                });
              },
            ).catch((error: unknown) => {
              throw eventWriteFailure(name, normalized, error, eventReads);
            });
            if (
              !content ||
              typeof content !== "object" ||
              typeof (content as Record<string, unknown>).entityId !==
                "string" ||
              typeof (content as Record<string, unknown>).undoJournalId !==
                "string"
            ) {
              throw new Error("MASTRA_AGENT_WRITE_RESULT_INVALID");
            }
            const result = content as {
              entityId: string;
              undoJournalId: string;
            };
            noteEventWrite(name, normalized, result, eventReads);
            writeToolResults.set(key, {
              content,
              undoId: result.undoJournalId,
            });
            sendWriteCompleted(turn.senderId, {
              targetId: result.entityId,
              undoId: result.undoJournalId,
            });
            successfulWriteProcessor?.(command, bound, content, turn.senderId);
            assertLive(turn);
            return nativeWriteOutput(name, content);
          } finally {
            // 結び付けの記録を待つ間の読みにも、書込みの前の値を返さない。
            turnReadBindings?.clear();
            try {
              if (settleNative)
                await settleNative(
                  writeToolResults.has(key)
                    ? "confirmed"
                    : (nativeFailure ?? "unknown"),
                );
            } finally {
              finishWrite();
              releaseSlotIfIdle(turn);
            }
          }
        };

        const directGrant = needsApproval
          ? undefined
          : writeCapabilities.get(key);
        writeCapabilities.delete(key);
        if (directGrant && turn.deferredWriteGrants) {
          assertActionLive(turn);
          const activate = turn.deferredWriteGrants.get(key);
          if (!activate)
            throw new Error("MASTRA_AGENT_WRITE_CAPABILITY_MISSING");
          turn.deferredWriteGrants.delete(key);
          activate();
        }
        if (needsApproval && !turn.recordingRefused && approval) {
          const detach = (taskId: string) => {
            const text = mastraApprovalText(request.loop.language, {
              kind: "pending",
            });
            const pending = {
              text,
              summary: text,
              tokensUsed: tokenizer.countTokens(text),
            };
            let announce!: (value: typeof pending) => void;
            const announced = new Promise<typeof pending>((resolve) => {
              announce = resolve;
            });
            const begin = async () => {
              const started = await approval.begin(
                name,
                executionId,
                toolCallId,
                {
                  detached: true,
                  // 照合は列の先頭で始め、決着まで後続に先頭を渡さない。
                  beforeApproval: (expiresAtMs) =>
                    runProjectWrite(
                      turn,
                      async (hold) => hold(done),
                      expiresAtMs,
                    ),
                },
              );
              if (!started) return;
              usedDetachedApproval = true;
              const completion = started.completion.catch(() => undefined);
              return { completion, refId: await started.opened };
            };
            const settle = async () => {
              const wait = await withWindowInteraction(turn, (open) =>
                open(begin),
              ).catch(() => undefined);
              if (wait?.refId) {
                const record = approvalLink(work, name, taskId, wait.refId);
                const linkFailed = () =>
                  log("warn", "MASTRA_AGENT_SESSION_PLAN_LINK_SETTLE_FAILED");
                // 早い回答でも、pending の書込みを追い越して確定しない。
                try {
                  await record("pending_approval");
                  settlement = async (outcome) => {
                    recordDetachedResult(
                      key,
                      pending.tokensUsed,
                      outcome,
                      nativeFailure === "failed"
                        ? { kind: "executionFailed" }
                        : exchange?.result,
                      fieldRefusal,
                    );
                    await record(outcome).catch(linkFailed);
                  };
                  announce(pending);
                } catch {
                  linkFailed();
                }
              }
              exchange = await wait?.completion;
              try {
                // 承認済みなら照合前に列を取っている。二度並ばない。
                return await dispatchWrite();
              } finally {
                // 成否によらず、この後の読みは今の保存値から作る。
                turnReadBindings?.clear();
                if (settlement && turn.forcedCause === null) {
                  // 決定を記録できなければ行だけを閉じ、結び付きは次の回収に残す。
                  if (exchange?.recordFailed)
                    recordDetachedResult(
                      key,
                      pending.tokensUsed,
                      "failed",
                      { kind: "aborted" },
                      null,
                    );
                  else
                    await settlement(
                      exchange?.result.kind === "rejected"
                        ? "rejected"
                        : "failed",
                    );
                }
              }
            };
            const result = settle();
            const clear = () => {
              turn.detached = undefined;
            };
            const done: Promise<void> = result.then(clear, clear);
            turn.detached = done;
            trackRead(turn, done);
            return Promise.race([announced, result]);
          };
          if (mayDetach && !waitingForQuestion()) {
            const candidate = detachedApprovalTask(work);
            trackRead(turn, candidate);
            const taskId = await candidate;
            assertActionLive(turn);
            // 道具が並行実行されても、計画の読み取り中に開いた別の承認を追い越さない。
            if (turn.detached) await waitForWrite(turn, turn.detached);
            else if (taskId && !waitingForQuestion()) return detach(taskId);
          }
          const begin = () => approval.begin(name, executionId, toolCallId);
          exchange = await (
            openDelegated
              ? begin()
              : withWindowInteraction(turn, (open) => open(begin))
          ).catch(() => undefined);
          if (exchange?.result.kind === "timeout") {
            stopTurn(turn);
            closeTurnWaits(turn, new MastraAgentLoopStopped());
            throw new MastraAgentLoopStopped();
          }
        }
        const grant = directGrant ?? exchange?.grant;
        // 許可の無い呼び出しでは用意しない。断りは dispatchWrite が返す。
        if (grant && isSourceChatMessageTool(name))
          await reserveReplyRow(turn, toolCallId, name);
        // 承認待ちや拒否の処理では作品の書込みを止めない。
        try {
          return await (grant
            ? runProjectWrite(turn, dispatchWrite)
            : dispatchWrite());
        } finally {
          // 成否によらず、この後の読みは今の保存値から作る。
          turnReadBindings?.clear();
        }
      };
      const writeToolBindings = writeToolNames.map((name) => {
        const definition = writeTools?.get(name);
        if (!definition) throw new Error("MASTRA_AGENT_WRITE_TOOL_MISSING");
        return {
          name,
          description: definition.description,
          execute: async (
            args: unknown,
            { toolCallId }: { toolCallId: string },
          ) => {
            assertActionLive(turn);
            if (turn.memoryEnabled && mastraApprovalArgsTooLarge(name, args)) {
              const reason = "request_too_large";
              refusedApprovalArgs.set(toolCallId, {
                reason,
                digest: mastraToolArgsDigest(args),
              });
              throw new Error(
                mastraApprovalText(request.loop.language, {
                  kind: "refused",
                  reason,
                }),
              );
            }
            const executionId = turn.handle?.executionId;
            const prior = MASTRA_APPROVAL_TOOLS.has(name) && turn.detached;
            if (prior) await waitForWrite(turn, prior);
            // 委譲は窓の先頭で承認を取り、許可を得てから作品の書込み順を待つ。
            if (
              name === "apply_ai_tree_plan" ||
              name === "propose_scene_body"
            ) {
              return withWindowInteraction(turn, (open) =>
                executeWrite(name, args, toolCallId, executionId, open),
              );
            }
            return executeWrite(
              name,
              args,
              toolCallId,
              executionId,
              undefined,
              detachedApprovalOpen && !prior,
            );
          },
        };
      });
      // D62–D65, D64: the plan tools are bound only while the flag is open. Their
      // checks are the owner's own (`assertTurnAuthority`, the chat policy included).
      const planAuthority = () => assertTurnAuthority(turn, backend);
      const planLive = () => assertActionLive(turn);
      const planCountTokens = (text: string) => tokenizer.countTokens(text);
      const sessionPlanBindings: MastraAgentToolBinding[] = planToolsOpen
        ? [
            createSessionPlanReadBinding({
              backend,
              projectId: turn.projectId,
              chatSessionId: turn.chatSessionId,
              assertAuthority: planAuthority,
              assertLive: planLive,
              countTokens: planCountTokens,
            }),
            refuseSameResponseDone(
              createSessionPlanUpdateBinding({
                backend,
                projectId: turn.projectId,
                chatSessionId: turn.chatSessionId,
                assertAuthority: async () => {
                  if (turn.recordingRefused)
                    throw new Error(MASTRA_WRITE_REFUSED);
                  await planAuthority();
                },
                assertLive: planLive,
                countTokens: planCountTokens,
                maxCallsPerTurn: request.loop.maxToolCalls,
              }),
              sameResponseDone,
            ),
          ]
        : [];
      const route = request.route as unknown as AgentRoute;
      const isTurnStopped = () => {
        if (turn.finished) return true;
        try {
          assertActionLive(turn);
          return false;
        } catch {
          return true;
        }
      };
      const readBindings = [...(turnReadBindings?.bindings ?? [])];
      if (request.loop.research) {
        readBindings.push(
          createResearchTool({
            turn,
            request,
            runtime,
            readContext,
            requestUiTool,
            isTurnStopped,
            route: { ...route, webSearch: null },
            createReads: readBindingsModule!.createTurnReadBindings,
            progress: progress.send,
            sink: createMainAgentAuditSink({
              backend,
              appVersion: options.appVersion,
              projectId: turn.projectId,
              operationId: turn.turnId,
              expectedWorkspacePath: workspacePath,
              pathId: "agent_research_subagent",
            }),
            assertActionLive: () => assertActionLive(turn),
            async assertSendAllowed() {
              await assertTurnAuthority(turn, backend);
              turn.assertCurrentMemoryRun?.();
            },
            send({ callerIdentity: _identity, ...args }) {
              assertActionLive(turn);
              return sendNativeAgent(
                turn,
                backend,
                args,
                credentials.settings,
                credentials.apiKey,
              );
            },
            async abortInFlight(id) {
              await backend.abortChatStream(id);
            },
          }),
        );
      }
      const bindings = [
        ...readBindings,
        ...uiToolBindings,
        ...writeToolBindings,
        ...sessionPlanBindings,
      ];
      let starting: Promise<void> | undefined;
      let planCleanup: Promise<void> | undefined;
      const limitReached = new Error("Agent limit response received");
      const runtimeInput: MastraAgentTurnInput = {
        agentOff: request.agentOff,
        instructions: split.instructions,
        messages: split.messages,
        route,
        systemCacheSegments: request.systemCacheSegments,
        systemVolatileTail: request.systemVolatileTail,
        send: sendFor(
          turn,
          backend,
          credentials,
          writeCapabilities,
          () => {
            const prepared = preparedSendProgress;
            if (prepared === null) {
              throw new Error("MASTRA_AGENT_SEND_PROGRESS_MISSING");
            }
            preparedSendProgress = null;
            progress.send({
              kind: "send-accepted",
              sendIndex: prepared.sendIndex + 1,
              usage: prepared.usage,
              cacheDowngradeReason: prepared.cacheDowngradeReason,
            });
          },
          planToolsOpen ? sameResponseDone : undefined,
          request.agentOff
            ? (text) => {
                if (mayShowReplyText(turn))
                  progress.send({ kind: "response-text", text });
              }
            : undefined,
        ),
        audit: guardedSink(turn),
        assertSendAllowed: async ({ sendIndex }) => {
          await assertTurnAuthority(turn, backend);
          turn.assertCurrentMemoryRun?.();
          if (preparedSendProgress?.sendIndex !== sendIndex) {
            throw new Error("MASTRA_AGENT_SEND_PROGRESS_MISSING");
          }
          if (lifecycle && !turn.recordingStarted && !turn.recordingRefused) {
            const { overflow } = preparedSendProgress;
            if (overflow) {
              // 全道具では上限超過。通常の回は開始せず、残りを確認できた時だけ送る。
              if (!(await canContinueReadOnly(turn))) throw overflow;
              assertActionLive(turn);
              turn.readOnlyContinuation = true;
              turn.recordingRefused = true;
              return;
            }
            // memoryOwner が無い回は記憶を動かさないので、台帳に承認の引数を残さない（既定の false）。
            await (starting ??= startRecording(
              turn,
              memoryRunKey,
              request.userMessageId,
              credentials.settings,
              runtimeInput.route,
            ));
            assertActionLive(turn);
            // 記憶なしの初回は送信準備後に競合が分かる。監査の開始前に同じ引数を絞り直す。
            if (turn.readOnlyContinuation)
              preparedSendProgress.restrictToReads();
          }
          // 回の回収・登録後、最初の送信前だけ。記録できない回には書き込まない。
          if (
            planToolsOpen &&
            sendIndex === 0 &&
            !turn.recordingRefused &&
            (turn.recordingStarted || memoryRunId)
          ) {
            if (!planCleanup) {
              planCleanup = resolveStaleApprovalLinks({
                backend,
                projectId: turn.projectId,
                chatSessionId: turn.chatSessionId,
              }).then(async () => {
                assertActionLive(turn);
                turn.questionLinksEnabled = true;
                try {
                  const count = await questionWork(turn, {
                    op: "resolve_pending_answer_links",
                  });
                  if (
                    typeof count !== "number" ||
                    !Number.isSafeInteger(count) ||
                    count < 0
                  )
                    questionLinkFailed();
                } catch {
                  questionLinkFailed();
                }
              });
              // 切替時は、承認の操作と同じく Native の完了まで待つ。
              trackRead(turn, planCleanup);
            }
            await planCleanup;
            await assertTurnAuthority(turn, backend);
          }
        },
        toolDefinitions,
        bindings: turnToolNames.map(
          (name) => bindings.find((binding) => binding.name === name)!,
        ),
        isToolDeclared: (name) =>
          declaredToolNames.has(name) &&
          (turn.sessionVisible || !isUiOperationTool(name)),
        isTurnStopped,
        maxToolCalls: request.loop.maxToolCalls,
        maxUserQuestions: request.loop.maxUserQuestions,
        tokenBudget: request.loop.tokenBudget,
        countTokens: (text) => tokenizer.countTokens(text),
        prepareSend: (auditRequest, ctx) => {
          if (ctx.sendIndex > 0 && turn.userStop)
            throw new MastraAgentLoopStopped();
          turn.followUpSendPending = ctx.sendIndex > 0;
          turn.assertCurrentMemoryRun?.();

          let messages = auditRequest.messages;
          const closeTools = (limitReason: AgentLimitReason) => {
            loopState = insertLimitMessage(loopState, limitReason);
            // 定義は送信に残すが、送信準備が失敗しても実行は許可しない。
            declaredToolNames.clear();
            messages = [
              ...messages,
              {
                role: "user",
                content: selectAgentControlMessage(
                  limitReason,
                  controlMessages,
                ),
              },
            ];
          };
          const limitReason = getAgentLimitReason(loopState);
          if (limitReason !== null && !loopState.limitMessageInserted)
            closeTools(limitReason);
          const restrictedTools = turn.readOnlyContinuation
            ? readToolDefinitions
            : undefined;
          const preparedRequest: AgentAuditRequest = {
            ...auditRequest,
            messages,
          };
          const payloadRoute = {
            provider: request.route.provider,
            apiVariant: request.route.apiVariant,
            toolProtocol:
              auditRequest.resolvedToolProtocol ??
              request.route.resolvedToolProtocol ??
              "native",
          };
          const countTokens = cacheTokenCounts((text) =>
            tokenizer.countTokens(text),
          );
          const prepare = (
            tools?: AgentReadToolDefinition[],
            overflow?: ContextWindowExceededError,
          ) => {
            const finalized = finalizeTurnPayload(
              {
                route: {
                  surface: request.agentOff ? "chat" : "agent",
                  provider: request.route.provider,
                  model,
                  apiVariant: request.route.apiVariant,
                  toolProtocol: payloadRoute.toolProtocol,
                  contextWindow: request.loop.contextWindow,
                  wireOutputTokens: request.loop.requestMaxOutputTokens,
                },
                system: {
                  fallback: ctx.effectiveSystem ?? request.loop.fallbackSystem,
                  cacheSegments:
                    auditRequest.systemCacheSegments === null
                      ? undefined
                      : [...auditRequest.systemCacheSegments],
                  volatileTail: auditRequest.systemVolatileTail ?? undefined,
                },
                messages,
                renderedConversationPayloads: renderAgentConversationPayloads(
                  payloadRoute,
                  messages,
                ),
                renderedToolPayloads: renderAgentToolPayloads(
                  payloadRoute,
                  tools ?? toolDefinitions,
                  auditRequest.webSearch as Parameters<
                    typeof renderAgentToolPayloads
                  >[2],
                ),
                envelopeTokens: 0,
                safetyMarginTokens: TURN_PAYLOAD_SAFETY_MARGIN_TOKENS,
              },
              countTokens,
            );
            preparedRequest.messages = messages;
            preparedRequest.tools = tools ?? auditRequest.tools;
            preparedRequest.systemCacheSegments =
              finalized.transport.systemCacheSegments ?? null;
            preparedRequest.systemVolatileTail =
              finalized.transport.systemVolatileTail ?? null;
            if (!loopState.limitMessageInserted) {
              declaredToolNames = new Set(
                preparedRequest.tools?.map(({ name }) => name) ?? [],
              );
            }
            preparedSendProgress = {
              sendIndex: ctx.sendIndex,
              overflow,
              restrictToReads: () => prepare(readToolDefinitions),
              usage: progressUsage(finalized.usage, request.loop.contextWindow),
              cacheDowngradeReason: finalized.cacheDowngradeReason ?? null,
            };
          };
          /** 窓を超えたら、集めた結果を入る分まで短くし、道具を閉じて答えさせる。 */
          const prepareWithinWindow = (tools?: AgentReadToolDefinition[]) => {
            while (true) {
              try {
                return prepare(tools);
              } catch (error) {
                const overflow = getWindowOverflowTokens(error);
                const shortened =
                  overflow > 0 &&
                  shortenLargestReadResult(messages, overflow, countTokens);
                if (!shortened) throw error;
                messages = shortened;
                // 最初の送信では、まだこの回の道具を使わせる。
                if (ctx.sendIndex > 0 && !loopState.limitMessageInserted)
                  closeTools("limit_tokens");
              }
            }
          };
          try {
            const tools = restrictedTools ?? auditRequest.tools;
            prepareWithinWindow(
              turn.sessionVisible === true
                ? restrictedTools
                : tools.filter(({ name }) => !isUiOperationTool(name)),
            );
          } catch (error) {
            if (
              !(error instanceof ContextWindowExceededError) ||
              options.memoryOwner ||
              !lifecycle ||
              ctx.sendIndex !== 0 ||
              turn.recordingRefused ||
              loopState.limitMessageInserted ||
              restrictedTools ||
              toolDefinitions.length === readToolDefinitions.length ||
              returnedMastraRuns(memoryRunKey).length > 0 ||
              isMastraRunRegistered(memoryRunKey)
            )
              throw error;
            prepare(readToolDefinitions, error);
          }
          return preparedRequest;
        },
        observeResponse: (response) => {
          refusedApprovalArgs.clear();
          if (loopState.limitMessageInserted) limitReplyReceived = true;
          if (response.stopReason === "tool_use") {
            turnReadBindings?.clear();
            // 前の応答で渡した読みを、この応答の書き込みから根拠にする。
            eventReads.commit();
            eventReads.beginBatch();
          }
          const responseText = response.blocks
            .filter((block) => block.type === "text")
            .map((block) => block.content)
            .join("\n");
          finalText += responseText;

          const toolUses =
            response.stopReason === "tool_use"
              ? response.blocks.filter((block) => block.type === "tool_use")
              : [];
          loopState = recordToolUsesForResponse(
            loopState,
            response.stopReason,
            toolUses.map((block) => block.name),
          );
          if (!loopState.limitMessageInserted) {
            for (const block of toolUses) {
              const key = toolCallKey(turn.handle?.executionId, block.id);
              if (toolCallRecordIndexes.has(key)) continue;
              toolCallRecordIndexes.set(key, toolCallRecords.length);
              deferrable.push(recordedIds.has(block.id));
              recordedIds.add(block.id);
              toolCallRecords.push({
                name: block.name,
                params: chatToolRecordParams(block.name, block.input),
                resultSummary: "",
                tokensUsed: 0,
              });
            }
          }

          if (response.inputTokens != null)
            tokensIn = (tokensIn ?? 0) + response.inputTokens;
          if (response.outputTokens != null)
            tokensOut = (tokensOut ?? 0) + response.outputTokens;
          if (response.cost != null) cost = (cost ?? 0) + response.cost;
          for (const citation of response.citations ?? []) {
            if (!citations.some((item) => item.url === citation.url))
              citations.push(citation);
          }
          finalThinkingBlocks = response.blocks.flatMap((block) =>
            block.type === "thinking" &&
            typeof block.signature === "string" &&
            block.signature.length > 0
              ? [{ thinking: block.content, signature: block.signature }]
              : [],
          );
          if (!request.agentOff && responseText && replyTextOpen) {
            try {
              replyTextOpen =
                finalText.length <= MASTRA_AGENT_TURN_TOTAL_TEXT_UTF16_MAX &&
                mayShowReplyText(turn);
              if (replyTextOpen) {
                progress.send({ kind: "response-text", text: responseText });
              }
            } catch {
              // Showing text never changes how the turn ends.
              replyTextOpen = false;
            }
          }
          // 監査と集計は完了済み。SDK が道具を実行して次の送信を始める前に閉じる。
          if (
            loopState.limitMessageInserted &&
            response.stopReason === "tool_use"
          )
            throw limitReached;
        },
        onToolStart: ({ toolCallId, toolName }) => {
          const key = toolCallKey(turn.handle?.executionId, toolCallId);
          if (
            turn.forcedCause !== null ||
            turn.finished ||
            startedToolCallKeys.has(key) ||
            !m4Tools.has(toolName)
          ) {
            return;
          }
          startedToolCallKeys.add(key);
          progress.send({
            kind: "tool",
            phase: "started",
            toolCallId,
            toolName: toolName as M4ReadToolName,
            totalCalls: loopState.totalCalls,
            maxCalls: loopState.maxToolCalls,
            tokensUsed: loopState.tokensUsed,
            tokenBudget: loopState.tokenBudget,
          });
        },
        onToolResult: ({ toolCallId, toolName, tokens, summary }) => {
          if (turn.forcedCause !== null || turn.finished) return;
          if (!Number.isSafeInteger(tokens) || tokens < 0) {
            throw new Error("MASTRA_AGENT_TOOL_RESULT_TOKENS_INVALID");
          }
          const key = toolCallKey(turn.handle?.executionId, toolCallId);
          if (completedToolCallKeys.has(key)) return;
          completedToolCallKeys.add(key);
          const uiResult = uiToolResults.get(key);
          uiToolResults.delete(key);
          const writeResult = writeToolResults.get(key);
          writeToolResults.delete(key);
          // adapter は、失敗した道具を 0 で、切った結果を切った後の数で知らせる。
          // 画面の結果があって 0 で来た時（画面は成功し、後の検査で投げた書込み）は、画面の数を使う。
          const tokensUsed =
            uiResult && (uiResult.error || tokens === 0)
              ? uiResult.tokensUsed
              : tokens;
          loopState = recordToolResultTokens(loopState, tokensUsed);
          const recordIndex = toolCallRecordIndexes.get(key);
          if (recordIndex !== undefined) {
            const record = toolCallRecords[recordIndex];
            if (record && record.name === toolName) {
              const row = uiResult?.summary ?? summary;
              const refusal =
                !writeResult && writeToolNames.some((name) => name === toolName)
                  ? fieldAuthorityRefusalText(row, request.loop.language)
                  : null;
              toolCallRecords[recordIndex] = {
                ...record,
                params: refusedApprovalArgs.get(toolCallId) ?? record.params,
                resultSummary:
                  turn.recordingRefused && summary === MASTRA_WRITE_REFUSED
                    ? MASTRA_WRITE_REFUSED_SUMMARY
                    : (refusal ?? row),
                tokensUsed,
                ...(uiResult?.undoId ? { undoId: uiResult.undoId } : {}),
                ...(writeResult ? { content: writeResult.content } : {}),
                ...(typeof writeResult?.undoId === "string"
                  ? { undoId: writeResult.undoId }
                  : {}),
                ...(toolName === SHOW_PAGE && uiResult?.page && !uiResult.error
                  ? { page: uiResult.page }
                  : {}),
                ...(toolName === SHOW_FIGURE &&
                uiResult?.figure &&
                !uiResult.error
                  ? { figure: uiResult.figure }
                  : {}),
                ...(uiResult?.settingProposal && !uiResult.error
                  ? { settingProposal: uiResult.settingProposal }
                  : {}),
              };
            }
          }
          if (m4Tools.has(toolName) && startedToolCallKeys.has(key)) {
            progress.send({
              kind: "tool",
              phase: "finished",
              toolCallId,
              toolName: toolName as M4ReadToolName,
              totalCalls: loopState.totalCalls,
              maxCalls: loopState.maxToolCalls,
              tokensUsed: loopState.tokensUsed,
              tokenBudget: loopState.tokenBudget,
            });
          }
        },
        signal: turn.controller.signal,
      };
      const runTurn = async (input: MastraAgentTurnInput) => {
        try {
          return await runtime.runTurn(input);
        } catch (error) {
          if (error !== limitReached) throw error;
          return undefined;
        }
      };
      const run = (() => {
        if (!options.memoryOwner) return runTurn(runtimeInput);
        return options.memoryOwner.withTurn(
          () => {
            assertReadLive(turn);
            turn.assertCurrentMemoryRun?.();
          },
          async (scopedBackend, assertScope) => {
            const settings = await getAuthorMemorySettings(
              backend,
              workspacePath,
              turn.projectId,
            );
            assertActionLive(turn);
            const memoryEnabled =
              settings.workingMemory ||
              settings.observationalMemory ||
              settings.semanticRecall;
            turn.memoryEnabled = memoryEnabled;
            const summary = settings.observationalMemory
              ? await admittedMemorySummary(
                  turn,
                  backend,
                  credentials,
                  workspacePath,
                  request,
                  settings.memoryModel || model,
                )
              : undefined;
            assertActionLive(turn);
            const authorMessage = split.messages.at(-1)!.content;
            // 起点の発言が Native の上限を超える回は、起点と、起点を要する段ごとの計数を控えない。
            // 切り詰めず、生成と段の控えは続ける。
            const originTooLarge =
              Buffer.byteLength(authorMessage, "utf8") >
              AGENT_RUN_USER_MESSAGE_MAX_BYTES;
            if (options.runRecording || !memoryRunId) {
              await assertTurnAuthority(turn, backend);
              assertScope();
              await startRecording(
                turn,
                memoryRunKey,
                request.userMessageId,
                credentials.settings,
                runtimeInput.route,
                memoryEnabled && !originTooLarge
                  ? {
                      request: authorMessage,
                      // M の読み手の activeSceneId は、この回に渡された実効場面。
                      activeSceneId: turn.currentSceneId,
                      effectiveSceneId: turn.currentSceneId,
                      language: request.loop.language,
                      limits,
                    }
                  : undefined,
                memoryEnabled,
              );
              assertScope();
            }
            if (turn.readOnlyContinuation) {
              return runTurn({
                ...runtimeInput,
                toolDefinitions: readToolDefinitions,
                bindings: readBindings,
              });
            }
            const runId = turn.recordingStarted?.runId ?? memoryRunId;
            if (memoryEnabled && runId) turn.deferredWriteGrants = new Map();
            turn.memorySaved = false;
            let saveThrew = false;
            const generation = runTurn({
              ...runtimeInput,
              memory: {
                backend: scopedBackend,
                refusedApprovalArgs,
                isLimitResponse: () => loopState.limitMessageInserted,
                onMissingExposure: () => {
                  turn.missingExposure = true;
                  turn.deferredWriteGrants?.clear();
                  writeCapabilities.clear();
                },
                onSaveOutcome: ({ refusedNewMessages, failedMessages }) => {
                  saveThrew = failedMessages > 0;
                  if (refusedNewMessages > 0 || failedMessages > 0)
                    turn.memorySaveFailed = true;
                },
                onHistoryUnavailable: () => {
                  assertScope();
                  if (historyUnavailableReported) return;
                  historyUnavailableReported = true;
                  progress.send({ kind: "memory-degraded", source: "history" });
                },
                projectId: turn.projectId,
                chatSessionId: turn.chatSessionId,
                authorWorkingMemoryEnabled: settings.workingMemory,
                ...(summary ? { summary } : {}),
                getSaveRun: () =>
                  runId === undefined
                    ? undefined
                    : { runId, turnId: turn.turnId },
                ...(memoryEnabled && runId
                  ? {
                      durableRun: {
                        runId,
                        turnId: turn.turnId,
                        assistantMessageId: turn.chatMessageId,
                        // 上限の知らせを付ける次の送信では段を開かない。最後の結果と一緒に控える。
                        ...(!originTooLarge && {
                          getCounts: (nextSend: number | null) => ({
                            tokensUsed: loopState.tokensUsed,
                            limitNoticeSend: getAgentLimitReason(loopState)
                              ? nextSend
                              : null,
                          }),
                        }),
                      },
                    }
                  : {}),
              },
            });
            const outcome = await generation.catch((error: unknown) => {
              // 終端保存の例外でも、確定した返答は画面に渡して従来の場所に残す。
              if (
                !saveThrew ||
                !turn.completed ||
                (turn.completed.response.stopReason === "tool_use" &&
                  !limitReplyReceived)
              )
                throw error;
              assertActionLive(turn);
            });
            if (outcome?.hasSavedMessages === false)
              turn.memorySaveFailed = true;
            turn.memorySaved =
              outcome?.memorySaved === true && !turn.memorySaveFailed;
          },
          () => options.profile.isIssuedCallerIdentity(turn.identity),
          {
            workspaceId: workspacePath,
            projectId: turn.projectId,
            threadId: turn.chatSessionId,
            signal: turn.controller.signal,
          },
        );
      })();
      // A turn the owner stopped waiting on keeps running in the background
      // until its send settles; its late rejection is dropped.
      run.catch(() => undefined);
      await Promise.race([run, forcedRace]);
      if (turn.detached) await Promise.race([turn.detached, forcedRace]);
      if (turn.forcedCause !== null)
        throw new MastraTurnAborted(turn.forcedCause);
      if (usedDetachedApproval) {
        if (turn.userStop) throw new MastraAgentLoopStopped();
        turn.assertCurrentMemoryRun?.();
      }
      if (turn.completed === null) {
        throw new Error(
          "MASTRA_AGENT_TURN_NO_RESPONSE: the turn ended without a provider response",
        );
      }
      return markReturned(turn, context, memoryRunKey, {
        status: "completed",
        turnId: turn.turnId,
        ...turn.completed,
        loopResult: makeLoopResult(),
      });
    } catch (error) {
      if (turn.detached && turn.forcedCause === null) {
        const drain = closeAndDrain(
          turn,
          turn.userStop ? "stopped" : "finished",
        );
        if (drain)
          await Promise.race([drain, forcedRace.catch(() => undefined)]);
      }
      const overflow = findContextWindowExceeded(error);
      const loopStopped =
        findAgentLoopStopped(error) ||
        (turn.userStop &&
          turn.completed !== null &&
          (overflow !== null ||
            (turn.followUpSendPending &&
              hasTurnError(error, MastraTurnCancelled))));
      if (loopStopped && turn.forcedCause === null) {
        if (turn.completed === null) throw endError(turn, error);
        // Stop can skip the adapter's onToolResult after a successful write.
        // Normally that callback has already consumed the result and its tokens.
        for (const [key, write] of writeToolResults) {
          const i = toolCallRecordIndexes.get(key);
          if (i === undefined || completedToolCallKeys.has(key)) continue;
          const call = toolCallRecords[i]!;
          const uiResult = uiToolResults.get(key);
          if (uiResult?.error !== undefined) continue;
          if (call.name === "propose_scene_body" && write.content === null)
            continue;
          if (call.name === "apply_ai_tree_plan" && !write.undoId) continue;
          const { summary: resultSummary, tokensUsed } =
            uiResult ?? nativeWriteOutput(call.name, write.content);
          toolCallRecords[i] = { ...call, ...write, resultSummary, tokensUsed };
          deferrable[i] = true;
          loopState = recordToolResultTokens(loopState, tokensUsed);
          completedToolCallKeys.add(key);
        }
        // Keep actionable UI results, but not reads or already counted writes.
        for (const [key, result] of uiToolResults) {
          const {
            error,
            undoId,
            settingProposal,
            figure,
            page,
            summary,
            tokensUsed,
          } = result;
          if (
            error !== undefined ||
            (!undoId && !settingProposal && !figure && !page)
          )
            continue;
          const i = toolCallRecordIndexes.get(key);
          if (i === undefined || completedToolCallKeys.has(key)) continue;
          const call = toolCallRecords[i]!;
          if (!MASTRA_UI_TOOL_NAMES.some((name) => name === call.name))
            continue;
          toolCallRecords[i] = {
            ...call,
            resultSummary: summary,
            tokensUsed,
            ...(undoId ? { undoId } : {}),
            ...(settingProposal ? { settingProposal } : {}),
            ...(figure && call.name === SHOW_FIGURE ? { figure } : {}),
            ...(page && call.name === SHOW_PAGE ? { page } : {}),
          };
          deferrable[i] = true;
          loopState = recordToolResultTokens(loopState, tokensUsed);
          completedToolCallKeys.add(key);
        }
        const completedRecordIndexes = new Set(
          [...completedToolCallKeys]
            .map((key) => toolCallRecordIndexes.get(key))
            .filter((index): index is number => index !== undefined),
        );
        for (let index = toolCallRecords.length - 1; index >= 0; index -= 1) {
          if (completedRecordIndexes.has(index)) continue;
          toolCallRecords.splice(index, 1);
          deferrable.splice(index, 1);
        }
        loopState = markAgentLoopAborted(loopState);
        if (sendTerminalProgress({ kind: "stopped", reason: "user-stop" })) {
          return markReturned(turn, context, memoryRunKey, {
            status: "completed",
            turnId: turn.turnId,
            ...turn.completed,
            loopResult: makeLoopResult("aborted"),
          });
        }
      }
      // A Stop wins over an overflow found in the same send's `prepareSend`
      // (it runs before `audit.begin`, so the runtime has not observed the
      // stop yet): it keeps the pre-first-send cancellation, or aggregates a
      // loop that already has a completed response above.
      if (
        overflow &&
        turn.forcedCause === null &&
        turn.userStop &&
        turn.completed === null
      ) {
        turn.cancelObserved = true;
      }
      if (overflow && turn.forcedCause === null && !turn.cancelObserved) {
        turn.closeWord = "context_window_exceeded";
        const usage = progressUsage(
          overflow.usage,
          request.loop.contextWindow,
          overflow.overflowTokens,
        );
        if (
          !sendTerminalProgress({
            kind: "context-overflow",
            usage,
            overflowTokens: overflow.overflowTokens,
            cacheDowngradeReason: overflow.cacheDowngradeReason,
          })
        ) {
          throw endError(turn, error);
        }
        return {
          status: "context-window-exceeded",
          turnId: turn.turnId,
          usage,
          overflowTokens: overflow.overflowTokens,
        };
      }
      throw endError(turn, error);
    } finally {
      turn.approval?.close("finished");
      turn.writes.closeAll();
      closeTurnWaits(turn, new MastraAgentLoopStopped());
      turn.finished = true;
      attached.delete(turn.turnId);
      if (bySession.get(turn.chatSessionId) === turn)
        bySession.delete(turn.chatSessionId);
      turn.detach();
      releaseSlotIfIdle(turn);
      if (!turn.returned) await closeTurnRow(turn);
    }
  }

  // -------------------------------------------------------------------------
  // cancel
  // -------------------------------------------------------------------------

  function cancel(
    context: MastraTurnInvokeContext,
    request: MastraAgentTurnCancelRequest,
  ): MastraAgentTurnCancelResult {
    const turn =
      attached.get(request.turnId) ?? slotWaiters.get(request.turnId);
    // Only the sender that started a turn (in its own window) can stop it.
    if (
      turn === undefined ||
      turn.senderId !== context.sender.id ||
      turn.windowId !== context.win?.id
    ) {
      return { status: "ok", turnId: request.turnId, found: false };
    }
    if ("previous" in turn) {
      const stop = request.sessionVisible === undefined;
      if (stop) turn.reject(new MastraTurnCancelled());
      return { status: "ok", turnId: request.turnId, found: stop };
    }
    if (request.sessionVisible !== undefined) {
      turn.sessionVisible = request.sessionVisible;
      return { status: "ok", turnId: request.turnId, found: true };
    }
    // 実行中の送信は、応答を待たずにここで切る。
    stopTurn(turn, false);
    return { status: "ok", turnId: request.turnId, found: true };
  }

  // -------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------

  const attachedTurns = (): Turn[] => [...attached.values()];

  return {
    open: options.open,
    singleShotRoundTrip: options.singleShotRoundTrip,
    withObservationClear: options.memoryOwner
      ? async (identity, projectId, threadId, clear) => {
          // Take the workspace from the same Main binding as the SDK turn.
          // Native checks the author's expected path (including aliases).
          const workspaceId = (
            identity as { workspaceId?: unknown } | undefined
          )?.workspaceId;
          if (typeof workspaceId !== "string" || !workspaceId)
            throw new Error("MEMORY_ADMISSION_CLOSED");
          return options.memoryOwner!.withObservationClear(
            { workspaceId, projectId, threadId },
            () => options.profile.isIssuedCallerIdentity(identity),
            clear,
          );
        }
      : undefined,
    start: (context, request) => start(context, request),
    cancel: (context, request) => cancel(context, request),
    requestUiTool,
    answer,
    setSuccessfulWriteProcessor(processor) {
      successfulWriteProcessor = processor;
    },

    async quiesceForProfileEgress(context) {
      // Admission first, and for good (a restricted or unavailable profile
      // does not reopen until the process restarts).
      closed ??= "profile";
      options.memoryOwner?.close();
      const turns = coveredTurns();
      if (turns.length === 0 && !options.memoryOwner?.inFlight) return;
      const inNative = turns.some((turn) => turn.nativeInFlight > 0);
      const terminals = turns
        .filter(needsAbort)
        .map((turn) => forceAbort(turn, "restricted"));
      // Reserved: Native's own stop request for what is in Native, only when
      // something of ours is (a launch with no turn leaves stage 5 as it was).
      if (inNative) context?.abortNativeInFlight();
      // A terminal that cannot be written fails the quiesce: the activation
      // fails closed (unavailable), the existing path.
      // The reads Native still holds are waited for too, inside the gate's own
      // bound (no timer here): a read that never settles ends as the gate's
      // participant timeout, the same fail-closed end as a terminal that never
      // lands. `Promise.all` keeps a failed terminal failing the quiesce.
      const drains = nativeCommandDrains(turns);
      profileDrains.add(drains.release);
      try {
        await Promise.all([...terminals, drains.settled]);
      } finally {
        drains.release();
        profileDrains.delete(drains.release);
      }
    },

    forceStopForProfileEgress() {
      options.memoryOwner?.close();
      for (const turn of attachedTurns()) void forceAbort(turn, "restricted");
      // The gate's bound ran out: its wait is over, so the read waiters go too.
      for (const release of [...profileDrains]) release();
    },

    async quiesceForWorkspaceSwitch() {
      switchDepth += 1;
      const resumeMemory = options.memoryOwner?.beginSwitch();
      let resumed = false;
      const lease: MastraTurnSwitchLease = {
        async resume() {
          if (resumed) return;
          resumed = true;
          switchDepth = Math.max(0, switchDepth - 1);
          resumeMemory?.();
        },
      };
      const turns = coveredTurns();
      if (turns.length === 0 && !options.memoryOwner?.inFlight) return lease;
      const terminals = turns
        .filter(needsAbort)
        .map((turn) => forceAbort(turn, "workspace-switch"));
      const drains = nativeCommandDrains(turns);
      let timer: ReturnType<typeof setTimeout> | null = null;
      const bound = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), forcedBoundMs);
      });
      try {
        const outcome = await Promise.race([
          Promise.allSettled([
            ...terminals,
            drains.settled,
            ...turns.map((turn) => turn.writes.whenIdle(forcedBoundMs)),
          ]),
          bound,
        ]);
        if (outcome === "timeout") {
          log(
            "warn",
            "main agent turn: terminals or reads not settled within the switch bound",
          );
        }
      } finally {
        drains.release();
        if (timer !== null) clearTimeout(timer);
      }
      return lease;
    },

    shutdown() {
      if (shutdownPromise !== null) return shutdownPromise;
      closed = "quit";
      options.memoryOwner?.close();
      shutdownPromise = (async () => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        let drains: ReturnType<typeof nativeCommandDrains> | null = null;
        try {
          const turns = coveredTurns();
          if (turns.length === 0 && !options.memoryOwner?.inFlight) return;
          const terminals = turns.filter(needsAbort).map((turn) =>
            forceAbort(turn, "quit").then(
              () => undefined,
              () => undefined,
            ),
          );
          drains = nativeCommandDrains(turns);
          const bound = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, quitBoundMs);
          });
          await Promise.race([
            Promise.all([
              ...terminals,
              drains.settled,
              ...turns.map((turn) => turn.writes.whenIdle(quitBoundMs)),
            ]),
            bound,
          ]);
        } catch {
          // Bounded and never rejecting: a failure leaves a start-only row, which the report counts.
        } finally {
          drains?.release();
          if (timer !== null) clearTimeout(timer);
        }
      })();
      return shutdownPromise;
    },

    handleBackendEvent(channel, payload) {
      chatStreams.handleBackendEvent(channel, payload);
      if (
        channel !== "workspace:opened" &&
        channel !== "workspace:lifecycle-state"
      ) {
        return;
      }
      // Only a replaced identity ends a turn (a lifecycle event that changes
      // nothing does not): the profile gate has already observed the event.
      options.memoryOwner?.observeWorkspaceChange();
      forgetStaleReadOnlyMastraSaves();
      for (const turn of attachedTurns()) {
        if (!options.profile.isIssuedCallerIdentity(turn.identity)) {
          void forceAbort(turn, "workspace-switch");
        }
      }
    },

    activeTurnCount: () => attached.size,
    slotsInUse: () => slots.size,
    readHooks(turnId) {
      const turn = attached.get(turnId);
      return turn === undefined ? null : readHooksOf(turn);
    },
    readsInFlight() {
      let count = 0;
      for (const turn of readTurns) count += turn.readInFlight;
      return count;
    },
  };
}
