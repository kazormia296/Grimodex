import { deferred, type Deferred } from "../test-fixtures/deferred.js";
// MP-3c (DR-MP3-4, -5, -6, -7, -10, -11, -12, -13): Main's turn owner. The
// runtime here is a stand-in that makes the adapter's calls in the adapter's
// order (begin, dispatched, send, complete or fail) against Main's real audit
// sink; the real Agent and the third bundle are in `mastra/agentRuntime.bundle.test.ts`.
import { createAgentToolLoop } from "../shared/agentEventReads.js";
import type { MastraAgentWriteToolName } from "../shared/mastraAgentTurnWire.js";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

const writeCalls = vi.hoisted(() => ({ open: 0, start: 0 }));
/** AI が詳細を読んだ事にする出来事とその版。 */
const readEvents = vi.hoisted(() => new Map<string, number>());
vi.mock("../shared/agentEventReads.js", async (original) =>
  (await import("./agentEventReads.testSupport.js")).startWithReadEvents(
    original,
    readEvents,
  ),
);

vi.mock("./agentWriteTicket.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agentWriteTicket.js")>();
  return {
    ...actual,
    createAgentWriteCounter: (
      options: Parameters<typeof actual.createAgentWriteCounter>[0],
    ) => {
      const writes = actual.createAgentWriteCounter(options);
      const { open } = writes;
      writes.open = () => {
        writeCalls.open++;
        const ticket = open();
        const { start } = ticket;
        ticket.start = () => {
          writeCalls.start++;
          return start();
        };
        return ticket;
      };
      return writes;
    },
  };
});
const progressDeliveries = vi.hoisted(() => [] as unknown[][]);
const questionDeliveries = vi.hoisted(() => [] as unknown[][]);
const knownSenderIds = vi.hoisted(() => new Set<number>());
vi.mock("../../src/features/chat/contextBuilder", () => ({
  ensureTokenizer: async () => undefined,
  countTokens: (text: string) => text.length,
}));
vi.mock(
  "../../src/features/chat/agent/toolTurnCache.js",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../src/features/chat/agent/toolTurnCache.js")
    >()),
    beginAgentToolTurn: () => undefined,
  }),
);
vi.mock("../shared/mastraAgentTurnWire.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../shared/mastraAgentTurnWire.js")>();
  return {
    ...actual,
    parseMastraAgentTurnLoopResult: vi.fn(
      actual.parseMastraAgentTurnLoopResult,
    ),
  };
});
vi.mock("./events.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./events.js")>();
  return {
    ...actual,
    sendMainEventToWindow: (
      ...args: Parameters<typeof actual.sendMainEventToWindow>
    ) => {
      if (args[1] === "mastra:agent-turn-question") {
        questionDeliveries.push(args);
      } else {
        progressDeliveries.push(args);
      }
      return knownSenderIds.has(args[0] as number);
    },
  };
});

import type { AiAuditEventInput } from "../shared/aiAuditEvents.js";
import { AI_REQUEST_STOPPED_BY_USER } from "../shared/aiRequestStop.js";
import { CHRONICLE_EVENT_DATE_REQUIRED } from "../shared/chronicleEventDate.js";
import type { M4ReadToolName } from "../shared/agentReadToolDefinitions.js";
import { approvalFixture, scaffold } from "./mastraApproval.testSupport.js";
import { AGENT_APPROVAL_WAIT_TIMEOUT_MS } from "./agentApprovalExchange.js";
import { AGENT_APPROVAL_PROTECTED_TOOL_NAMES } from "../shared/agentApprovalChannel.js";
import { createProductAgentRunRecording } from "./agentRunRecordingFactory.js";
import { resolveAgentRunBinding } from "./agentRunStartBinding.js";
import * as registry from "./mastraRunRegistry.js";
import * as deadlines from "./workspaceSwitchOutcome.js";
import { D2A_EGRESS_DENIED_MARKER } from "./profileEgress.js";
import { MAIN_READ_CALLER_TIMEOUT_MS } from "../shared/ipcCallerTimeouts.js";
import { nativeSqlPolicyV3 } from "./d2aSqlPolicyFixture.js";
import {
  consumeProfileActivation,
  createProfileEgressGate,
} from "./profileEgress.js";
import type { CommandArgs, NapiBackendLike } from "../shared/ipcContract.js";
import {
  agentAuthorityRequestId,
  agentAuthorityStagingIdFor,
  consumeAndBindAgentAuthorityCapability,
  isAgentAuthorityGrantCurrent,
  issueAgentAuthorityCapabilitiesForSender,
} from "./ipc.js";
import {
  linkSessionPlanProposal,
  SESSION_PLAN_LINK_UNSETTLED_MESSAGE,
  SESSION_PLAN_PROPOSAL_IN_PROGRESS_REFUSAL,
  type SessionPlanProposalPort,
  SessionPlanProposalRefused,
  settleSessionPlanProposal,
} from "./sessionWork/sessionPlanProposal.js";
import type { CoreReadContext } from "../shared/mastraRead/ports.js";
import { createReadExecutors } from "../shared/readDomain/core/readExecutors.js";
import type {
  MastraAgentTurnAnswerRequest,
  MastraAgentTurnProgressPayload,
  MastraAgentTurnStartRequest,
  MastraAgentTurnStartResult,
  MastraAgentTurnQuestionPayload,
  MastraAgentTurnQuestionToolName,
  MastraAgentTurnScreenRequestName,
  MastraAgentTurnUiToolResult,
} from "../shared/mastraAgentTurnWire.js";
import {
  MASTRA_AGENT_TURN_ASK_USER_TIMEOUT_MS,
  MASTRA_AGENT_TURN_TOTAL_TEXT_UTF16_MAX,
  MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT_MS,
  parseMastraAgentTurnLoopResult,
  parseMastraAgentTurnStartResult,
  RESERVE_REPLY_ROW,
} from "../shared/mastraAgentTurnWire.js";
import {
  ALREADY_INJECTED_CODEX_ENTRY_SUMMARY,
  alreadyInjectedCodexEntryContent,
} from "../shared/readDomain/features/codex/alreadyInjectedEntry.js";
import * as turnEvents from "./mastraAgentTurnEvents.js";
import { createAgentLanguageModel } from "./mastra/agentLanguageModel.js";
import { AgentModelError } from "./mastra/agentModelPolicy.js";
import {
  createRecordingAudit,
  summaryMemoryFixture,
} from "./mastra/agentModel.testSupport.js";
import { createMastraAgentTools } from "./mastra/agentToolAdapter.js";
import { createMastraWriteToolDefinitions } from "../shared/mastraWriteToolDefinitions.js";
import { runNativeRead } from "./mastraRead/nativeCall.js";
import { MemoryRuntimeOwner } from "./mastra/memoryRuntimeOwner.js";
import { mastraMemoryOwnerWiring } from "./mastraMemoryOwnerWiring.js";
import type {
  MemoryStepRead,
  NativeMemoryBackend,
  ScopedMemoryBackend,
} from "./mastra/napiMemoryBackend.js";
import type {
  MastraAgentRuntimeModule,
  MastraAgentTurnInput,
  MastraSummaryRoleInput,
} from "./mastra/agentRuntime.js";
import type {
  AgentRoute,
  AgentAuditRequest,
  AgentWireArgs,
  AgentWireResponse,
} from "./mastra/agentWire.js";
import { createPerCodePointTokenizer } from "../shared/mastraRead/tokenizer.testSupport.js";
import {
  createMastraTurnOwner,
  MASTRA_TURN_FALLBACK_PROJECT_ID,
  MASTRA_TURN_FORCED_BOUND_MS,
  MASTRA_TURN_PER_SENDER_MAX,
  MASTRA_TURN_QUIT_BOUND_MS,
  MASTRA_TURN_TOTAL_MAX,
  SESSION_PLAN_TOOLS_OPEN,
  type MastraTurnInvokeContext,
  type MastraTurnOwner,
  type MastraTurnOwnerOptions,
} from "./mastraTurnOwner.js";

const WORKSPACE = "/work/old";
const TURN_A = "00000000-0000-4000-8000-00000000000a";
const RESPONSE = {
  blocks: [{ type: "text", content: "ok" }],
  stopReason: "end_turn",
};

class FakeSender extends EventEmitter {
  destroyed = false;
  constructor(readonly id: number) {
    super();
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
}

class FakeWindow extends EventEmitter {
  destroyed = false;
  readonly webContents = {};
  constructor(readonly id: number) {
    super();
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 32; i += 1) await Promise.resolve();
};

const PROJECT_ID = "project-1";
const CHAT_POLICY_SQL = "SELECT ai_policy FROM projects WHERE id = ? LIMIT 1";
const FULL_AI_POLICY_JSON =
  '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}';

// 真偽は semanticRecall の on・off。名前は、その設定だけを on にする。
// "unset" は設定が読めない（空の応答）、"invalid" は壊れた JSON。
function memorySettings(
  enabled:
    | boolean
    | "off"
    | "workingMemory"
    | "observationalMemory"
    | "semanticRecall"
    | "unset"
    | "invalid",
) {
  return {
    authorMemorySettingsGet: async () => {
      if (enabled === "unset") return "null";
      if (enabled === "invalid") return "{not json";
      const on =
        enabled === true
          ? "semanticRecall"
          : enabled === false || enabled === "off"
            ? undefined
            : enabled;
      return JSON.stringify({
        semanticRecall: on === "semanticRecall",
        workingMemory: on === "workingMemory",
        observationalMemory: on === "observationalMemory",
        memoryModel: "",
      });
    },
  };
}

function memoryStepMocks(sdkMessageId: string) {
  const receipt = async ({ runId, stepNumber }: MemoryStepRead) =>
    JSON.stringify({ runId, stepNumber, sdkMessageId });
  return {
    memoryStepOpen: vi.fn(receipt),
    memoryStepFill: vi.fn(receipt),
    memoryStepClose: vi.fn(receipt),
  };
}

function startRequest(
  turnId: string,
  extra: Partial<MastraAgentTurnStartRequest> = {},
): MastraAgentTurnStartRequest {
  const messages =
    extra.messages ??
    ([
      { role: "system", content: "You write." },
      { role: "user", content: "Continue." },
    ] as MastraAgentTurnStartRequest["messages"]);
  const loop: MastraAgentTurnStartRequest["loop"] = {
    tokenBudget: 2000,
    maxToolCalls: 10,
    maxUserQuestions: 8,
    contextWindow: 8000,
    requestMaxOutputTokens: 4096,
    language: "ja",
    controlMessages: {
      callLimitMessage: "calls",
      tokenBudgetMessage: "tokens",
      userQuestionLimitMessage: "questions",
    },
    ...extra.loop,
    fallbackSystem:
      extra.loop?.fallbackSystem ??
      (messages[0]?.role === "system" ? messages[0].content : "You write."),
  };
  return {
    turnId,
    chatSessionId: `session-${turnId}`,
    writerSessionId: `writer-${turnId}`,
    projectId: PROJECT_ID,
    projectLoaded: true,
    currentSceneId: "scene-1",
    chatMessageId: `message-${turnId}`,
    userMessageId: `user-${turnId}`,
    route: {
      provider: "anthropic",
      model: "claude-x",
      endpointId: null,
      apiVariant: null,
      expectedOllamaEndpoint: null,
      thinking: null,
      effort: null,
      reasoningEnabled: null,
      reasoningEffort: null,
      webSearch: null,
    },
    systemCacheSegments: null,
    systemVolatileTail: null,
    fullyInjectedIds: [],
    tools: [],
    ...extra,
    messages,
    loop,
  };
}

let nextTurn = 0;
let nextToolUseId = 0;
const uuid = (): string =>
  `00000000-0000-4000-8000-${String(100 + nextTurn++).padStart(12, "0")}`;

interface Harness {
  readonly owner: MastraTurnOwner;
  readonly appended: {
    path: string;
    projectId: string | null;
    events: AiAuditEventInput[];
  }[];
  readonly sends: { args: AgentWireArgs; settings: unknown; apiKey: string }[];
  readonly dbQueries: {
    sql: string;
    params: unknown;
    method: string;
    callerIdentity: unknown;
  }[];
  /** Resolves the oldest pending Native send. */
  nativeSends: Deferred<string>[];
  readonly loads: { count: number };
  readonly readBindingLoads: { count: number };
  readonly settingsReads: { count: number };
  readonly issued: Set<unknown>;
  readonly profile: {
    restricted: boolean;
    unavailable: boolean;
    activating: boolean;
  };
  readonly logs: string[];
  appendBehavior: { fail: boolean; hang: Deferred<void> | null };
  /** Runs while an append of the given event type is in flight: the window between the dispatch row and the send. */
  hooks: { onAppend: ((types: string[]) => void) | null };
  newContext(senderId?: number): {
    context: MastraTurnInvokeContext;
    sender: FakeSender;
    win: FakeWindow;
    identity: Record<string, unknown>;
  };
  terminalsOf(executionId?: string): AiAuditEventInput[];
  types(): string[];
}

/**
 * A runtime that calls the sink and the send as the adapter does. `native`
 * decides what Native does: `"hold"` keeps the send pending until the test
 * settles `nativeSends[n]`.
 */
function harness(
  overrides: Partial<Omit<MastraTurnOwnerOptions, "loadReadBindings">> & {
    loadReadBindings?: MastraTurnOwnerOptions["loadReadBindings"] | null;
    native?: "hold" | "immediate";
    getSettings?: () => string;
    sendError?: (index: number) => Error | undefined;
    loadFails?: boolean;
    responses?: readonly AgentWireResponse[];
    /** Runs in the turn after the dispatch row and before the send (a tool's read, as PR-4 will). */
    runRead?: (owner: MastraTurnOwner) => Promise<unknown>;
    runTurn?: (input: MastraAgentTurnInput) => Promise<void>;
    beforeModel?: (input: MastraAgentTurnInput) => Promise<void>;
    readDbExecute?: NapiBackendLike["dbExecute"];
    policyDbExecute?: NapiBackendLike["dbExecute"];
    nativeReadMethods?: Partial<
      Pick<
        NapiBackendLike,
        | "ftsSearch"
        | "codexSemanticSearch"
        | "eventsSemanticSearch"
        | "foreshadowListWithLabels"
        | "foreshadowListOpenForContext"
      >
    >;
    nativeWriterMethods?: Partial<
      Pick<
        NapiBackendLike,
        | "sessionWorkMain"
        | "agentForeshadowCreate"
        | "agentForeshadowUpdate"
        | "agentCodexUpdate"
        | "agentEventCreate"
        | "agentEventUpdate"
        | "agentEventRelationAdd"
        | "eventGetVersion"
      >
    >;
    nativeMemoryMethods?: Partial<
      Pick<
        NapiBackendLike,
        | "authorMemorySettingsGet"
        | "mastraMemoryAuthorizeSend"
        | "mastraMemoryAppendAuditBatch"
        | "sendChatMessageStream"
        | "abortChatStream"
        | "sendChatMessage"
      >
    >;
  } = {},
): Harness {
  const {
    loadReadBindings: readBindingsLoaderOverride,
    policyDbExecute,
    ...ownerOverrides
  } = overrides;
  const appended: Harness["appended"] = [];
  const sends: Harness["sends"] = [];
  const dbQueries: Harness["dbQueries"] = [];
  const nativeSends: Deferred<string>[] = [];
  const loads = { count: 0 };
  const readBindingLoads = { count: 0 };
  const settingsReads = { count: 0 };
  const issued = new Set<unknown>();
  const logs: string[] = [];
  const profile = { restricted: false, unavailable: false, activating: false };
  const appendBehavior: Harness["appendBehavior"] = { fail: false, hang: null };
  const hooks: Harness["hooks"] = { onAppend: null };
  const native = overrides.native ?? "immediate";
  let loadFailuresLeft = overrides.loadFails ? 1 : 0;

  const backend = {
    async aiAuditAppendBatch(
      path: string,
      projectId: string | null,
      events: unknown,
    ): Promise<string> {
      hooks.onAppend?.((events as AiAuditEventInput[]).map((e) => e.eventType));
      if (appendBehavior.hang) await appendBehavior.hang.promise;
      if (appendBehavior.fail) throw new Error("append failed");
      appended.push({ path, projectId, events: events as AiAuditEventInput[] });
      return JSON.stringify({ insertedCount: 1 });
    },
    async dbExecute(
      ...args: Parameters<NapiBackendLike["dbExecute"]>
    ): Promise<string> {
      dbQueries.push({
        sql: args[0],
        params: args[1],
        method: args[2],
        callerIdentity: args[3],
      });
      if (args[0] === CHAT_POLICY_SQL) {
        if (policyDbExecute) return policyDbExecute(...args);
        return JSON.stringify({
          __grimodexDbResultKind: "read",
          rows: [{ ai_policy: FULL_AI_POLICY_JSON }],
        });
      }
      if (overrides.readDbExecute) return overrides.readDbExecute(...args);
      return JSON.stringify({
        __grimodexDbResultKind: "read",
        rows: [],
      });
    },
    async getAiSettings(): Promise<string> {
      settingsReads.count += 1;
      return (
        overrides.getSettings?.() ?? JSON.stringify({ provider: "anthropic" })
      );
    },
    async sendAgentMessage(
      args: unknown,
      settings: unknown,
      apiKey: string,
    ): Promise<string> {
      sends.push({ args: args as AgentWireArgs, settings, apiKey });
      const error = overrides.sendError?.(sends.length);
      if (error) throw error;
      if (native === "immediate")
        return JSON.stringify(
          overrides.responses?.[sends.length - 1] ?? RESPONSE,
        );
      const hold = deferred<string>();
      nativeSends.push(hold);
      return hold.promise;
    },
    abortChatStream: async () => true,
    ...overrides.nativeReadMethods,
    ...overrides.nativeWriterMethods,
    ...overrides.nativeMemoryMethods,
  } as unknown as NapiBackendLike;

  const runtimeModule: MastraAgentRuntimeModule = {
    createMastraAgentRuntime: () => ({
      async runTurn(input: MastraAgentTurnInput) {
        if (overrides.runTurn) return overrides.runTurn(input);
        await overrides.beforeModel?.(input);
        const request = auditRequestFor(input);
        const preparedRequest = input.prepareSend
          ? input.prepareSend(request, { sendIndex: 0, previous: null })
          : request;
        await input.assertSendAllowed?.({ sendIndex: 0, previous: null });
        const handle = await input.audit.begin(preparedRequest);
        let raw;
        try {
          await input.audit.dispatched(handle);
          await overrides.runRead?.(owner);
          raw = await input.send(
            {
              ...preparedRequest,
              // As the adapter's `buildWireArgs` does.
              ...(handle.chatMessageId
                ? { chatMessageId: handle.chatMessageId }
                : {}),
              auditContext: handle.auditContext,
            } as AgentWireArgs,
            { signal: input.signal },
          );
        } catch (error) {
          await input.audit.fail(handle, error);
          throw error instanceof AgentModelError
            ? error
            : new AgentModelError("send-failed", "send failed", error);
        }
        await input.audit.complete(handle, {
          response: raw,
          usage: {
            inputTokens: null,
            outputTokens: null,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            cost: null,
            stopReason: raw.stopReason,
          },
        });
        input.observeResponse?.(structuredClone(raw));
      },
    }),
  };

  const owner = createMastraTurnOwner({
    open: true,
    backend,
    tokenizer: createPerCodePointTokenizer(),
    secrets: { resolveApiKeyForRequest: () => "key-1" },
    profile: {
      get restricted() {
        return profile.restricted;
      },
      get unavailable() {
        return profile.unavailable;
      },
      get activating() {
        return profile.activating;
      },
      isIssuedCallerIdentity: (identity) => issued.has(identity),
    },
    loadRuntime: async () => {
      loads.count += 1;
      if (loadFailuresLeft > 0) {
        loadFailuresLeft -= 1;
        throw new Error("MASTRA_LOAD_FAILED");
      }
      return runtimeModule;
    },
    ...(readBindingsLoaderOverride === null
      ? {}
      : {
          loadReadBindings: async () => {
            readBindingLoads.count += 1;
            return (
              readBindingsLoaderOverride ??
              (() => import("./mastraTurnReadBindings.js"))
            )();
          },
        }),
    appVersion: "0.0.0-test",
    log: (_level, message) => logs.push(message),
    randomUUID: uuid,
    ...ownerOverrides,
  });

  let senderSeq = 1;
  return {
    owner,
    appended,
    sends,
    dbQueries,
    nativeSends,
    loads,
    readBindingLoads,
    settingsReads,
    issued,
    profile,
    logs,
    appendBehavior,
    hooks,
    newContext(senderId = senderSeq++) {
      knownSenderIds.add(senderId);
      const sender = new FakeSender(senderId);
      const win = new FakeWindow(senderId + 1000);
      const identity = { senderId, workspaceId: WORKSPACE };
      issued.add(identity);
      return {
        context: { sender, win, callerIdentity: identity },
        sender,
        win,
        identity,
      };
    },
    terminalsOf(executionId) {
      return appended
        .flatMap((call) => call.events)
        .filter(
          (event) =>
            (event.eventType === "execution.failed" ||
              event.eventType === "execution.cancelled" ||
              event.eventType === "execution.succeeded") &&
            (executionId === undefined || event.executionId === executionId),
        );
    },
    types() {
      return appended.flatMap((call) =>
        call.events.map((event) => event.eventType),
      );
    },
  };
}

const completed = (
  value: unknown,
): MastraAgentTurnStartResult & {
  status: "completed";
} => {
  const result = value as MastraAgentTurnStartResult;
  expect(result.status).toBe("completed");
  return result as MastraAgentTurnStartResult & { status: "completed" };
};

const refusalReason = (value: unknown): string => {
  const result = value as { status: string; reason?: string };
  expect(result.status).toBe("refused");
  return result.reason ?? "";
};

const UI_TOOL_CALL_ID = "ui-tool-call-1";
const ASK_USER_ARGS = {
  questions: [{ question: "Which way?", kind: "single", options: ["A", "B"] }],
};

function answerForQuestion(
  question: MastraAgentTurnQuestionPayload,
): Extract<
  MastraAgentTurnAnswerRequest,
  { readonly result: MastraAgentTurnUiToolResult }
> {
  return {
    requestId: question.requestId,
    result: {
      toolCallId: question.toolCallId,
      name: question.toolName,
      content: { answer: "A" },
      summary: "answered",
      tokensUsed: 1,
    },
  };
}

async function startPendingUiQuestion(
  toolName: MastraAgentTurnQuestionToolName = "get_ui_state",
  args: Readonly<Record<string, unknown>> = {},
  ownerOverrides: Partial<Omit<MastraTurnOwnerOptions, "loadReadBindings">> & {
    policyDbExecute?: NapiBackendLike["dbExecute"];
    nativeWriterMethods?: Pick<NapiBackendLike, "sessionWorkMain">;
  } = {},
): Promise<{
  readonly h: Harness;
  readonly context: MastraTurnInvokeContext;
  readonly sender: FakeSender;
  readonly win: FakeWindow;
  readonly pending: Promise<MastraAgentTurnUiToolResult>;
  readonly start: Promise<MastraAgentTurnStartResult>;
  readonly question: MastraAgentTurnQuestionPayload;
}> {
  const ownerRef: { owner?: MastraTurnOwner } = {};
  const pendingReady = deferred<{
    readonly pending: Promise<MastraAgentTurnUiToolResult>;
  }>();
  const h = harness({
    ...ownerOverrides,
    runTurn: async (input) => {
      await sendPreparedRequest(input, auditRequestFor(input), 0);
      const pending = ownerRef.owner!.requestUiTool(
        TURN_A,
        UI_TOOL_CALL_ID,
        toolName,
        args,
      );
      pendingReady.resolve({ pending });
      try {
        await pending;
      } catch {
        await sendPreparedRequest(input, auditRequestFor(input), 1);
      }
    },
  });
  ownerRef.owner = h.owner;
  const { context, sender, win } = h.newContext();
  const start = h.owner.start(
    context,
    startRequest(TURN_A, { sessionVisible: true }),
  );
  void start.catch(() => undefined);
  const { pending } = await pendingReady.promise;
  await flush();
  const delivery = questionDeliveries[questionDeliveries.length - 1];
  if (!delivery) throw new Error("MP5_QUESTION_NOT_SENT");
  return {
    h,
    context,
    sender,
    win,
    pending,
    start,
    question: delivery[2] as MastraAgentTurnQuestionPayload,
  };
}

/** 画面の代わりに、出典に使う返答の行の依頼へ「用意できた」と答える。 */
async function acceptReplyRow(
  h: Harness,
  context: MastraTurnInvokeContext,
): Promise<void> {
  await flush();
  const { requestId, toolCallId, toolName } = questionDeliveries.at(
    -1,
  )![2] as MastraAgentTurnQuestionPayload;
  expect(toolName).toBe(RESERVE_REPLY_ROW);
  await h.owner.answer(context, {
    requestId,
    result: {
      toolCallId,
      name: toolName,
      content: null,
      summary: "",
      tokensUsed: 0,
    },
  });
}

async function startAdapterPendingUiTool(
  toolName: Exclude<
    MastraAgentTurnQuestionToolName,
    MastraAgentTurnScreenRequestName
  >,
  args: Readonly<Record<string, unknown>>,
  loop: Partial<MastraAgentTurnStartRequest["loop"]> = {},
  toolContext: Record<string, unknown> = {},
): Promise<{
  readonly h: Harness;
  readonly context: MastraTurnInvokeContext;
  readonly sender: FakeSender;
  readonly win: FakeWindow;
  readonly pending: Promise<string>;
  readonly start: Promise<MastraAgentTurnStartResult>;
  readonly question: MastraAgentTurnQuestionPayload;
}> {
  const response: AgentWireResponse = {
    blocks: [
      {
        type: "tool_use",
        id: UI_TOOL_CALL_ID,
        name: toolName,
        input: args,
      },
    ],
    stopReason: "tool_use",
  };
  const pendingReady = deferred<{ readonly pending: Promise<string> }>();
  const h = harness({
    responses: [
      response,
      { blocks: [{ type: "text", content: "Done." }], stopReason: "end_turn" },
    ],
    runTurn: async (input) =>
      driveCoreReadOwnerLoop(
        input,
        true,
        (execution) => {
          const pending = Promise.resolve(execution).then((result) =>
            String(result),
          );
          void pending.catch(() => undefined);
          pendingReady.resolve({
            pending,
          });
        },
        toolContext,
      ),
  });
  const { context, sender, win } = h.newContext();
  const request = startRequest(TURN_A);
  const start = h.owner.start(context, {
    ...request,
    sessionVisible: true,
    tools: [toolName],
    loop: { ...request.loop, ...loop },
  });
  void start.catch(() => undefined);
  const { pending } = await pendingReady.promise;
  await flush();
  const delivery = questionDeliveries[questionDeliveries.length - 1];
  if (!delivery) throw new Error("MP5_ADAPTER_QUESTION_NOT_SENT");
  return {
    h,
    context,
    sender,
    win,
    pending,
    start,
    question: delivery[2] as MastraAgentTurnQuestionPayload,
  };
}

function auditRequestFor(
  input: MastraAgentTurnInput,
  messages: AgentAuditRequest["messages"] = [...input.messages],
): AgentAuditRequest {
  return {
    messages: [{ role: "system", content: input.instructions }, ...messages],
    tools: input.toolDefinitions ?? [],
    ...input.route,
    systemCacheSegments: input.systemCacheSegments,
    systemVolatileTail: input.systemVolatileTail,
  } as unknown as AgentAuditRequest;
}

async function sendPreparedRequest(
  input: MastraAgentTurnInput,
  request: AgentAuditRequest,
  sendIndex: number,
): Promise<{ response: AgentWireResponse; prepared: AgentAuditRequest }> {
  if (!input.prepareSend) throw new Error("prepareSend missing");
  const prepared = input.prepareSend(request, { sendIndex, previous: null });
  await input.assertSendAllowed?.({ sendIndex, previous: null });
  const handle = await input.audit.begin(prepared);
  let response: AgentWireResponse;
  try {
    await input.audit.dispatched(handle);
    response = await input.send(
      {
        ...prepared,
        ...(handle.chatMessageId
          ? { chatMessageId: handle.chatMessageId }
          : {}),
        auditContext: handle.auditContext,
      } as AgentWireArgs,
      { signal: input.signal },
    );
  } catch (error) {
    await input.audit.fail(handle, error);
    throw error;
  }
  await input.audit.complete(handle, {
    response,
    usage: {
      inputTokens: response.inputTokens ?? null,
      outputTokens: response.outputTokens ?? null,
      cacheReadTokens: response.cacheReadTokens ?? null,
      cacheWriteTokens: response.cacheWriteTokens ?? null,
      cost: response.cost ?? null,
      stopReason: response.stopReason,
    },
  });
  input.observeResponse?.(structuredClone(response));
  return { response, prepared };
}

function textOf(response: AgentWireResponse): string {
  return response.blocks
    .filter((block) => block.type === "text")
    .map((block) => block.content)
    .join("\n");
}

async function driveOwnerLoop(input: MastraAgentTurnInput): Promise<void> {
  const messages: AgentAuditRequest["messages"] = [...input.messages];
  for (let sendIndex = 0; sendIndex < 20; sendIndex += 1) {
    const request = auditRequestFor(input, messages);
    const { response, prepared } = await sendPreparedRequest(
      input,
      request,
      sendIndex,
    );
    if (prepared.messages.length > request.messages.length) return;
    const toolUses =
      response.stopReason === "tool_use"
        ? response.blocks.filter((block) => block.type === "tool_use")
        : [];
    if (toolUses.length === 0) return;
    messages.push({
      role: "assistant",
      content: textOf(response),
      toolUses: toolUses.map(({ id, name, input: params }) => ({
        id,
        name,
        input: params,
      })),
    });
    for (const tool of toolUses) {
      input.onToolStart?.({
        toolCallId: tool.id,
        toolName: tool.name,
      });
      input.onToolResult?.({
        toolCallId: tool.id,
        tokens: 1,
        toolName: tool.name,
        summary: `${tool.name} result`,
      });
      messages.push({
        role: "tool_result",
        toolUseId: tool.id,
        content: `${tool.name} result`,
        isError: false,
      });
    }
  }
  throw new Error("fake runtime exceeded its send bound");
}

async function runLegacyLoop(input: {
  readonly responses: readonly AgentWireResponse[];
  readonly tokenBudget: number;
  readonly maxToolCalls: number;
  readonly maxUserQuestions: number;
  readonly executeTool?: (
    name: string,
    toolCallId: string,
    params: unknown,
  ) => Promise<unknown>;
}): Promise<{
  readonly result: {
    readonly finalThinkingBlocks: readonly unknown[];
    readonly citations: readonly unknown[];
    readonly toolCallRecords: readonly {
      readonly name: string;
      readonly params: Record<string, unknown>;
      readonly resultSummary: string;
      readonly tokensUsed: number;
    }[];
    readonly stoppedReason: string;
    readonly tokensIn: number | null;
    readonly tokensOut: number | null;
    readonly cost: number | null;
  };
  readonly sentMessages: unknown[][];
  readonly textChunks: string[];
}> {
  const legacy = await vi.importActual<{
    runAgentLoop(options: never): Promise<never>;
  }>("../../src/features/chat/agent/agentLoop");
  let responseIndex = 0;
  const sentMessages: unknown[][] = [];
  const textChunks: string[] = [];
  const toolNames = [
    ...new Set(
      input.responses.flatMap((response) =>
        response.blocks.flatMap((block) =>
          block.type === "tool_use" ? [block.name] : [],
        ),
      ),
    ),
  ];
  const result = await legacy.runAgentLoop({
    messages: [{ role: "user", content: "Continue." }],
    tools: toolNames.map((name) => ({ name })) as never,
    tokenBudget: input.tokenBudget,
    maxToolCalls: input.maxToolCalls,
    maxUserQuestions: input.maxUserQuestions,
    sendToLLM: async (messages: unknown[]) => {
      sentMessages.push(structuredClone(messages));
      return input.responses[responseIndex++] as never;
    },
    executeTool: async (name: string, toolCallId: string, params: unknown) => {
      if (input.executeTool) return input.executeTool(name, toolCallId, params);
      return {
        name,
        toolCallId,
        content: null,
        summary: `${name} result`,
        tokensUsed: 1,
        params,
      } as never;
    },
    onProgress: () => undefined,
    onTextChunk: (text: string) => textChunks.push(text),
    callLimitMessage: "calls",
    tokenBudgetMessage: "tokens",
    userQuestionLimitMessage: "questions",
  } as never);
  return { result: result as never, sentMessages, textChunks };
}

function responseWith(
  stopReason: string,
  text: string,
  toolNames: readonly string[] = [],
  usage: Partial<AgentWireResponse> = {},
): AgentWireResponse {
  return {
    blocks: [
      ...(text ? [{ type: "text" as const, content: text }] : []),
      ...toolNames.map((name, index) => ({
        type: "tool_use" as const,
        id: `tool-${nextToolUseId++}-${name}`,
        name,
        input: { ordinal: index },
      })),
    ],
    stopReason,
    ...usage,
  };
}

function readAnswer(rows: Record<string, unknown>[] = []): string {
  return JSON.stringify({ __grimodexDbResultKind: "read", rows });
}

function mainReadFixture(title: string): NapiBackendLike["dbExecute"] {
  return async (sql) => {
    if (sql.includes("phase_resolution_mode"))
      return readAnswer([{ phase_resolution_mode: "reading" }]);
    if (sql.includes("tree_nodes") && sql.includes("chronicle_start_time")) {
      return readAnswer([
        {
          id: "scene-1",
          parent_id: null,
          node_type: "scene",
          sort_order: "a0",
          story_time_order: null,
          archived_at: null,
          title,
          chronicle_start_time: null,
          chronicle_start_minute: null,
          chronicle_start_granularity: "minute",
          chronicle_precision: "minute",
        },
      ]);
    }
    if (sql.includes("tree_nodes")) {
      return readAnswer([
        {
          id: "scene-1",
          parent_id: null,
          node_type: "scene",
          title,
          status: "outline",
          sort_order: "a0",
        },
      ]);
    }
    return readAnswer();
  };
}

async function bindReads(
  tools: readonly M4ReadToolName[],
  dbExecute: NapiBackendLike["dbExecute"],
) {
  const { createTurnReadBindings } =
    await import("./mastraTurnReadBindings.js");
  return createTurnReadBindings({
    backend: { dbExecute } as NapiBackendLike,
    identity: {
      senderId: 7,
      workspaceId: WORKSPACE,
      profileId: "profile",
      sessionId: "session",
      callerId: "caller",
      callerEpoch: 1,
    },
    hooks: {},
    request: { ...startRequest(TURN_A), tools },
    projectId: PROJECT_ID,
    currentSceneId: "scene-1",
    tokenizer: createPerCodePointTokenizer(),
    toolDefinitions: tools.map((name) => ({ name, description: name })),
    resultTokenCap: 500,
    eventReads: createAgentToolLoop(),
  });
}

/** Drives the real T-a tool adapter and the owner's selected core bindings. */
async function driveCoreReadOwnerLoop(
  input: MastraAgentTurnInput,
  continueAfterControl = false,
  onToolExecute?: (execution: Promise<unknown>) => void,
  toolContext: Record<string, unknown> = {},
): Promise<void> {
  const tools = createMastraAgentTools({
    names: (input.toolDefinitions ?? []).map(({ name }) => name),
    bindings: input.bindings ?? [],
    tokenBudget: input.tokenBudget ?? 0,
    countTokens: input.countTokens ?? ((text) => text.length),
    signal: input.signal,
    isToolDeclared: input.isToolDeclared,
    isTurnStopped: input.isTurnStopped,
    onToolStart: input.onToolStart,
    onToolResult: input.onToolResult,
  });
  const messages: AgentAuditRequest["messages"] = [...input.messages];
  for (let sendIndex = 0; sendIndex < 20; sendIndex += 1) {
    const request = auditRequestFor(input, messages);
    const { response, prepared } = await sendPreparedRequest(
      input,
      request,
      sendIndex,
    );
    if (
      !continueAfterControl &&
      prepared.messages.length > request.messages.length
    )
      return;
    const toolUses =
      response.stopReason === "tool_use"
        ? response.blocks.filter((block) => block.type === "tool_use")
        : [];
    if (toolUses.length === 0) return;
    messages.push({
      role: "assistant",
      content: textOf(response),
      toolUses: toolUses.map(({ id, name, input: params }) => ({
        id,
        name,
        input: params,
      })),
    });
    for (const tool of toolUses) {
      const adapter = tools[tool.name];
      if (!adapter?.execute)
        throw new Error(`fake runtime has no tool: ${tool.name}`);
      let content: string;
      let isError = false;
      try {
        const execution = Promise.resolve(
          adapter.execute(tool.input, {
            agent: { toolCallId: tool.id },
            abortSignal: input.signal,
            ...toolContext,
          } as never),
        );
        onToolExecute?.(execution);
        content = String(await execution);
      } catch (error) {
        if (input.signal.aborted) throw error;
        content = `Error: ${error instanceof Error ? error.message : String(error)}`;
        isError = true;
      }
      messages.push({
        role: "tool_result",
        toolUseId: tool.id,
        content,
        isError,
      });
    }
  }
  throw new Error("fake runtime exceeded its send bound");
}

beforeEach(() => {
  nextTurn = 0;
  nextToolUseId = 0;
  progressDeliveries.length = 0;
  questionDeliveries.length = 0;
  knownSenderIds.clear();
  writeCalls.open = 0;
  writeCalls.start = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

type Recorder = ReturnType<
  typeof import("./agentRunRecorder.js").createAgentRunRecorder
>;
const recorded = { kind: "recorded", runId: "test-run" } as const;
const admittedMemoryRun = { resolveMastraMemoryRun: () => "trusted-run" };
function recording() {
  const recorder = {
    start: vi.fn<Recorder["start"]>().mockResolvedValue(recorded),
    recordResponse: vi
      .fn<Recorder["recordResponse"]>()
      .mockResolvedValue("recorded"),
    finishWithoutMessages: vi
      .fn<Recorder["finishWithoutMessages"]>()
      .mockResolvedValue({
        runId: recorded.runId,
        status: "failed",
        version: 1,
      }),
    interruptSender: vi.fn<Recorder["interruptSender"]>(),
    interrupt: vi.fn<Recorder["interrupt"]>().mockResolvedValue({
      runId: recorded.runId,
      status: "interrupted",
      version: 1,
    }),
  };
  onTestFinished(() => {
    for (const [key] of recorder.start.mock.calls)
      registry.forgetMastraRun(key);
  });
  const runRecording = {
    recordingState: "recording",
    legacyRunRecording: { enabled: true, recorder, lifecycle: { recorder } },
  } as unknown as NonNullable<MastraTurnOwnerOptions["runRecording"]>;
  return { recorder, runRecording };
}

describe("Mastra の回の記録", () => {
  const writeName = "create_foreshadow";
  const readName = "get_foreshadow_detail";
  function tools(...names: string[]): AgentWireResponse {
    return {
      stopReason: "tool_use",
      blocks: names.map((name, index) => ({
        type: "tool_use",
        id: `call-${index}`,
        name,
        input: { title: `fixture-${index}` },
      })),
    };
  }

  function writes(
    runRecording: MastraTurnOwnerOptions["runRecording"],
    overrides: Parameters<typeof harness>[0] = {},
  ) {
    const write = vi.fn(async () =>
      JSON.stringify({ entityId: "clue", undoJournalId: "undo" }),
    );
    const read = vi.fn(async () => ({
      text: "read result",
      summary: "read",
      tokensUsed: 1,
    }));
    const activate = vi.fn();
    const issue = vi.fn<
      NonNullable<MastraTurnOwnerOptions["issueWriteCapabilities"]>
    >(async (sender, args, response, backend, identity, defer) =>
      issueAgentAuthorityCapabilitiesForSender(
        sender,
        { ...args },
        response,
        backend,
        identity as never,
        defer &&
          ((publish, id) =>
            defer(() => {
              activate();
              publish();
            }, id)),
        { issuer: "mastra" },
      ),
    );
    const bind = vi.fn(consumeAndBindAgentAuthorityCapability);
    const h = harness({
      runRecording,
      responses: [tools(writeName, readName)],
      runTurn: driveCoreReadOwnerLoop,
      issueWriteCapabilities: issue,
      bindWriteCapability: bind,
      agentAuthorityRequestId,
      sendWriteCompleted: () => true,
      nativeWriterMethods: { agentForeshadowCreate: write },
      loadReadBindings: async () =>
        ({
          createTurnReadBindings: async () => ({
            clear: vi.fn(),
            bindings: [{ name: readName, description: "read", execute: read }],
          }),
        }) as never,
      ...overrides,
    });
    const request = startRequest(TURN_A, { tools: [writeName, readName] });
    return { ...h, request, write, read, activate, issue, bind };
  }

  async function expectReadOnly(h: ReturnType<typeof writes>) {
    const notOpened = [
      "delete_event",
      "remove_event_relation",
      "apply_ai_tree_plan",
    ].includes(h.request.tools[0]!)
      ? "承認を開けなかったため実行していません"
      : undefined;
    const result = completed(
      await h.owner.start(h.newContext().context, h.request),
    );
    expect(h.sends).toHaveLength(2);
    expect(result.loopResult?.finalText).toBe("ok");
    expect(
      result.loopResult?.toolCallRecords.map((call) => call.resultSummary),
    ).toEqual([notOpened ?? registry.MASTRA_WRITE_REFUSED_SUMMARY, "read"]);
    expect(
      h.sends[1]!.args.messages.filter(({ role }) => role === "tool_result"),
    ).toMatchObject([
      {
        content: expect.stringContaining(
          notOpened ?? registry.MASTRA_WRITE_REFUSED,
        ),
        isError: true,
      },
      { content: "read result", isError: false },
    ]);
    expect(h.issue).not.toHaveBeenCalled();
    expect(h.activate).not.toHaveBeenCalled();
    expect(h.bind).not.toHaveBeenCalled();
    expect(h.write).not.toHaveBeenCalled();
    expect(h.read).toHaveBeenCalledOnce();
    expect(writeCalls.open).toBe(0);
    expect(JSON.stringify(result)).not.toContain(registry.MASTRA_WRITE_REFUSED);
    expect(JSON.stringify(result)).not.toContain("recordingState");
  }

  it.each(["no backend", "profile", "participant"])(
    "工場が利用できない回でも読みと応答が続く: %s",
    async (why) => {
      const product = createProductAgentRunRecording({
        backend: why === "no backend" ? null : ({} as NapiBackendLike),
        profile: {
          unavailable: why === "profile",
          readTrustedWorkspaceBinding: () => null,
          registerMainEgressParticipant: () => {
            throw new Error("closed");
          },
        },
        approvalRuns: {
          close: vi.fn(),
          closeSender: vi.fn(),
          closeAll: vi.fn(),
        },
        logger: { warn: vi.fn() },
      });
      expect(product.recordingState).toBe("unavailable");
      await expectReadOnly(writes(product));
    },
  );

  it.each([{}, { recordingState: "other" }])(
    "状態が確定しない回は読みだけを行う: %j",
    async (state) => {
      const { runRecording, recorder } = recording();
      const { recordingState: _state, ...rest } = runRecording;
      await expectReadOnly(
        writes({ ...rest, ...state } as typeof runRecording),
      );
      expect(recorder.start).not.toHaveBeenCalled();
    },
  );

  it.each([
    "write_failed",
    "not_recording",
    "missing settings",
    "invalid model",
  ] as const)(
    "記録の開始（recorder.start）が成立しない回は読みと応答だけを続ける: %s",
    async (kind) => {
      const { runRecording, recorder } = recording();
      if (kind === "write_failed")
        recorder.start.mockResolvedValue({ kind: "unrecorded", cause: kind });
      if (kind === "not_recording") recorder.start.mockResolvedValue({ kind });
      const h = writes(
        runRecording,
        kind === "missing settings" ? { getSettings: () => "null" } : {},
      );
      if (kind === "invalid model")
        h.request = {
          ...h.request,
          route: { ...h.request.route, model: "invalid model" },
        };
      await expectReadOnly(h);
      expect(recorder.start).toHaveBeenCalledTimes(
        kind === "invalid model" || kind === "missing settings" ? 0 : 1,
      );
      expect(recorder.recordResponse).not.toHaveBeenCalled();
    },
  );

  function busyRecording(row: unknown, driving = false) {
    const { runRecording, recorder } = recording();
    recorder.start.mockResolvedValue({
      kind: "unrecorded",
      cause: "conversation_busy",
    });
    const read = vi.fn(async () => JSON.stringify(row));
    const isCurrent = vi.fn(() => true);
    Object.assign(recorder, {
      openInterruptedRun: () => ({ read, isCurrent, isDriving: () => driving }),
    });
    return { runRecording, recorder, read, isCurrent };
  }

  const prior = {
    runId: "prior",
    version: 1,
    projectId: PROJECT_ID,
    chatSessionId: startRequest(TURN_A).chatSessionId,
    ownedByCaller: true,
    status: "interrupted",
  };

  it.each([
    ["running", false, true],
    ["finalizing", false, false],
    ["interrupted", true, true],
    ["interrupted", true, false],
    ["waiting_user", true, true],
    ["waiting_approval", false, false],
  ] as const)(
    "動いていない %s（現所有者: %s、記憶あり: %s）は履歴と読み取りの道具だけで続ける",
    async (status, ownedByCaller, memory) => {
      const { runRecording, recorder, read } = busyRecording({
        ...prior,
        status,
        ownedByCaller,
      });
      const h = writes(runRecording, {
        ...(memory && {
          memoryOwner: new MemoryRuntimeOwner({} as NativeMemoryBackend),
          memoryRunRecorder: Object.assign(recorder, {
            resolveMastraMemoryRun: () => undefined,
          }),
        }),
        sessionPlanToolsOpen: true,
        responses: [tools(readName)],
        runTurn: async (input) => {
          expect(input.memory).toBeUndefined();
          if (memory) {
            expect(input.bindings?.map(({ name }) => name)).toEqual([readName]);
            expect(input.toolDefinitions?.map(({ name }) => name)).toEqual([
              readName,
            ]);
          }
          await driveCoreReadOwnerLoop(input);
          expect(input.isToolDeclared?.(writeName)).toBe(false);
        },
      });
      const request = startRequest(TURN_A, {
        tools: [writeName, readName, "ask_user"],
        loop: { ...h.request.loop, contextWindow: 32000 },
        messages: [
          { role: "system", content: "You write." },
          { role: "user", content: "First." },
          { role: "assistant", content: "Earlier." },
          { role: "user", content: "Continue." },
        ],
      });
      const result = completed(
        await h.owner.start(h.newContext().context, request),
      );
      expect(result.loopResult?.finalText).toBe("ok");
      expect(h.sends).toHaveLength(2);
      expect(h.sends[0]!.args.messages).toEqual(request.messages);
      for (const { args } of h.sends)
        expect(args.tools.map(({ name }) => name)).toEqual([readName]);
      const audits = h.appended
        .flatMap(({ events }) => events)
        .filter(({ eventType }) => eventType === "request.prepared");
      expect(audits).toHaveLength(2);
      expect(JSON.stringify(audits)).toContain(readName);
      expect(JSON.stringify(audits)).not.toContain(writeName);
      expect(h.read).toHaveBeenCalledOnce();
      expect(h.issue).not.toHaveBeenCalled();
      expect(h.write).not.toHaveBeenCalled();
      expect(recorder.start).toHaveBeenCalledOnce();
      expect(recorder.recordResponse).not.toHaveBeenCalled();
      expect(
        registry.isMastraRunRegistered(recorder.start.mock.calls[0]![0]),
      ).toBe(false);
      expect(read).toHaveBeenCalledExactlyOnceWith(
        "agentRunGetUnfinishedForSession",
        {
          chatSessionId: prior.chatSessionId,
        },
      );
    },
  );

  it("画面が受け取れない読取専用の応答を保存待ちにしない", async () => {
    const { runRecording } = busyRecording(prior);
    const h = writes(runRecording, {
      responses: [responseWith("end_turn", "reply", [], { cost: -1 })],
    });
    const { context, sender } = h.newContext(35);
    await expect(h.owner.start(context, h.request)).rejects.toThrow(
      "MASTRA_AGENT_TURN_FAILED",
    );
    expect(
      registry.isMastraRunSaving({ senderId: sender.id, operationId: TURN_A }),
    ).toBe(false);
    const next = startRequest(uuid(), { chatSessionId: prior.chatSessionId });
    completed(await h.owner.start(h.newContext(36).context, next));
    expect(h.sends).toHaveLength(2);
  });

  it.each(["destroyed", "workspace"])(
    "読取専用の返却後も保存中は別窓を止め、%s で元の回に触れずに外す",
    async (cause) => {
      const { runRecording, recorder } = busyRecording(prior);
      const h = harness({ runRecording });
      const { context, sender, identity } = h.newContext(31);
      completed(await h.owner.start(context, startRequest(TURN_A)));
      const other = h.newContext(32);
      const next = startRequest(uuid(), { chatSessionId: prior.chatSessionId });
      await expect(h.owner.start(other.context, next)).rejects.toThrow(
        "MASTRA_AGENT_TURN_FAILED",
      );
      expect(recorder.start).toHaveBeenCalledOnce();
      expect(h.sends).toHaveLength(1);
      if (cause === "workspace") {
        h.issued.delete(identity);
        h.owner.handleBackendEvent("workspace:opened", {});
      } else sender.emit("destroyed");
      expect(sender.eventNames()).toEqual([]);
      completed(await h.owner.start(other.context, next));
      expect(h.sends).toHaveLength(2);
      expect(recorder.interrupt).not.toHaveBeenCalled();
    },
  );

  it.each(["interrupted", "running", "none"])(
    "書込み道具だけで上限超過する時は残りを照合できた会話だけ読み取りで送る: %s",
    async (status) => {
      const { runRecording, recorder } = busyRecording(
        status === "none" ? null : { ...prior, status },
      );
      const h = writes(runRecording, {
        sessionPlanToolsOpen: true,
        responses: [tools(readName)],
      });
      const { context, sender } = h.newContext(34);
      onTestFinished(() => {
        sender.emit("destroyed");
      });
      const result = await h.owner.start(context, {
        ...h.request,
        tools: [...h.request.tools, "ask_user"],
      });
      expect(recorder.start).not.toHaveBeenCalled();
      if (status !== "interrupted") {
        expect(result.status).toBe("context-window-exceeded");
        expect(h.sends).toHaveLength(0);
        expect(h.appended).toHaveLength(0);
        return;
      }
      completed(result);
      expect(h.sends).toHaveLength(2);
      for (const { args } of h.sends)
        expect(args.tools.map(({ name }) => name)).toEqual([readName]);
      expect(h.read).toHaveBeenCalledOnce();
      expect(h.issue).not.toHaveBeenCalled();
      expect(h.write).not.toHaveBeenCalled();
      expect(
        registry.isMastraRunSaving({ senderId: 34, operationId: TURN_A }),
      ).toBe(true);
    },
  );

  it.each(["成功", "失敗", "結果不明"] as const)(
    "同じ応答の後の読みの前に、書込みの%sの後でも年表の控えを捨てる",
    async (outcome) => {
      const clear = vi.fn();
      const cleared: number[] = [];
      const read = vi.fn(async () => {
        cleared.push(clear.mock.calls.length);
        return { text: "read", summary: "read", tokensUsed: 1 };
      });
      const response = tools(readName, writeName);
      const again = { ...response.blocks[0]!, id: "read-again" };
      const h = writes(recording().runRecording, {
        responses: [{ ...response, blocks: [...response.blocks, again] }],
        nativeWriterMethods: {
          agentForeshadowCreate: async () => {
            if (outcome === "失敗") throw new Error("write failed");
            if (outcome === "結果不明") return "broken";
            return JSON.stringify({ entityId: "clue", undoJournalId: "undo" });
          },
        },
        loadReadBindings: async () =>
          ({
            createTurnReadBindings: async () => ({
              clear,
              bindings: [
                { name: readName, description: "read", execute: read },
              ],
            }),
          }) as never,
      });
      completed(await h.owner.start(h.newContext().context, h.request));
      expect(cleared).toHaveLength(2);
      expect(cleared[1]!).toBeGreaterThan(cleared[0]!);
    },
  );

  it("残りの回で宣言外の書換えが返っても実行せず、次の送信も読み取りだけにする", async () => {
    const { runRecording } = busyRecording(prior);
    const h = writes(runRecording);
    completed(await h.owner.start(h.newContext().context, h.request));
    expect(h.sends[1]!.args.messages).toContainEqual(
      expect.objectContaining({
        role: "tool_result",
        isError: true,
        content: expect.stringContaining("Tool not available this turn"),
      }),
    );
    expect(h.sends[1]!.args.tools.map(({ name }) => name)).toEqual([readName]);
    expect(h.read).toHaveBeenCalledOnce();
    expect(h.write).not.toHaveBeenCalled();
    expect(h.issue).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { status: "running" },
    { status: "running", ownedByCaller: false },
    { status: "finalizing" },
    { status: "interrupted" },
    { status: "waiting_approval" },
    { status: "unknown" },
    { ownedByCaller: undefined },
    { projectId: "other" },
    { chatSessionId: "other" },
    { runId: "" },
    { version: -1 },
  ])(
    "実行中または未終了の行を判別できない場合は監査開始より前に断る: %j",
    async (changes) => {
      const { runRecording } = busyRecording(
        changes && { ...prior, ...changes },
        true,
      );
      const h = writes(runRecording);
      await expect(
        h.owner.start(h.newContext().context, h.request),
      ).rejects.toThrow("MASTRA_AGENT_TURN_FAILED");
      expect(h.appended).toHaveLength(0);
      expect(h.sends).toHaveLength(0);
    },
  );

  it.each([
    ["running", false],
    ["finalizing", false],
    ["waiting_user", true],
    ["interrupted", true],
  ] as const)(
    "記憶ありでも現所有者の %s（駆動中: %s）は記憶にも送信にも進まない",
    async (status, driving) => {
      const { runRecording } = busyRecording({ ...prior, status }, driving);
      const runTurn = vi.fn();
      const h = harness({
        runRecording,
        memoryOwner: new MemoryRuntimeOwner({} as NativeMemoryBackend),
        runTurn,
      });
      await expect(
        h.owner.start(h.newContext().context, startRequest(TURN_A)),
      ).rejects.toThrow("MASTRA_AGENT_TURN_FAILED");
      expect(runTurn).not.toHaveBeenCalled();
      expect(h.appended).toHaveLength(0);
      expect(h.sends).toHaveLength(0);
    },
  );

  it.each(["read failed", "switched"])(
    "競合の照合中に %s なら送らない",
    async (failure) => {
      const { runRecording, read, isCurrent } = busyRecording(prior);
      if (failure === "read failed")
        read.mockRejectedValue(new Error("private"));
      else isCurrent.mockReturnValue(false);
      const h = writes(runRecording);
      await expect(
        h.owner.start(h.newContext().context, h.request),
      ).rejects.toThrow("MASTRA_AGENT_TURN_FAILED");
      expect(h.appended).toHaveLength(0);
      expect(h.sends).toHaveLength(0);
    },
  );

  it.each(["conversation_busy", "other", "missing", "throw"] as const)(
    "記憶なしでも開始理由が %s なら送信せず旧経路にも渡さない",
    async (cause) => {
      const { runRecording, recorder } = recording();
      if (cause === "throw")
        recorder.start.mockRejectedValue(new Error("unavailable"));
      else if (cause === "missing")
        recorder.start.mockResolvedValue({ kind: "unrecorded" } as never);
      else recorder.start.mockResolvedValue({ kind: "unrecorded", cause });
      const h = writes(runRecording);
      await expect(
        h.owner.start(h.newContext().context, h.request),
      ).rejects.toThrow();
      expect(recorder.start).toHaveBeenCalledOnce();
      expect(h.sends).toHaveLength(0);
      expect(h.write).not.toHaveBeenCalled();
      expect(h.read).not.toHaveBeenCalled();
      expect(h.appended).toHaveLength(0);
    },
  );

  it.each([
    "write_failed",
    "conversation_busy",
    "other",
    "not_recording",
    "unavailable",
    "absent",
    "throw",
    "missing",
  ] as const)(
    "記憶ありで開始できない時は最初の保存も送信も行わない: %s",
    async (cause) => {
      const { runRecording, recorder } = recording();
      if (cause === "throw")
        recorder.start.mockRejectedValue(new Error("unavailable"));
      else if (cause === "missing")
        recorder.start.mockResolvedValue({ kind: "unrecorded" } as never);
      else if (cause === "not_recording")
        recorder.start.mockResolvedValue({ kind: cause });
      else if (cause !== "absent" && cause !== "unavailable")
        recorder.start.mockResolvedValue({ kind: "unrecorded", cause });
      const write = vi.fn(async () => "{}");
      const h = harness({
        runRecording:
          cause === "absent"
            ? undefined
            : cause === "unavailable"
              ? { ...runRecording, recordingState: "unavailable" }
              : runRecording,
        memoryOwner: new MemoryRuntimeOwner({
          memoryMessageWrite: write,
        } as unknown as NativeMemoryBackend),
        beforeModel: async (input) => {
          await input.memory!.backend.memoryMessageWrite({});
        },
      });
      const { context } = h.newContext();
      await expect(
        h.owner.start(context, startRequest(TURN_A)),
      ).rejects.toThrow();
      expect(
        registry.isMastraRunRegistered({
          senderId: context.sender.id,
          operationId: TURN_A,
        }),
      ).toBe(false);
      expect(write).not.toHaveBeenCalled();
      expect(h.sends).toHaveLength(0);
      expect(h.appended).toHaveLength(0);
    },
  );

  it.each([
    [0, "record_failed"],
    [1, "completed"],
  ] as const)(
    "記憶の保存が拒否も例外もなく %i 行だった回の終端は %s",
    async (count, target) => {
      const request = startRequest(TURN_A);
      const { recorder, runRecording } = recording();
      const write = vi.fn(async ({ messages }: { messages: unknown[] }) =>
        JSON.stringify({ messages: messages.slice(0, count) }),
      );
      const h = harness({
        runRecording,
        loadRuntime: () => import("./mastra/agentRuntime.js"),
        memoryOwner: new MemoryRuntimeOwner({
          memoryResourceRead: async () => '{"id":"resource"}',
          memoryThreadRead: async () =>
            JSON.stringify({
              id: request.chatSessionId,
              resourceId: "resource",
            }),
          memoryMessageRead: async () =>
            '{"messages":[],"page":0,"perPage":10,"hasMore":false,"total":0}',
          memoryMessageWrite: write,
        } as unknown as NativeMemoryBackend),
      });
      const result = completed(
        await h.owner.start(h.newContext().context, request),
      );
      expect(write).toHaveBeenCalledOnce();
      expect(write.mock.calls[0]![0].messages).toMatchObject([
        { role: "user" },
        { role: "assistant" },
      ]);
      expect(result.memorySaved).toBe(false);
      const key = recorder.start.mock.calls[0]![0];
      expect(registry.mastraTerminalTarget(key, "completed")).toBe(target);
    },
  );

  it("記憶の保存失敗があっても AI 側で失敗した回は provider_error で閉じる", async () => {
    const { runRecording, recorder } = recording();
    const h = harness({
      runRecording,
      memoryOwner: new MemoryRuntimeOwner({} as NativeMemoryBackend),
      beforeModel: async (input) => {
        input.memory!.onSaveOutcome!({
          refusedNewMessages: 0,
          failedMessages: 1,
        });
      },
      sendError: () => new Error("provider 500"),
    });
    await expect(
      h.owner.start(h.newContext().context, startRequest(TURN_A)),
    ).rejects.toThrow("provider 500");
    expect(recorder.finishWithoutMessages).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      "provider_error",
    );
  });

  it("記憶の書込みより前に方針と記録開始を確認し、送信直前も方針を確かめる", async () => {
    const { runRecording, recorder } = recording();
    const order: string[] = [];
    recorder.start.mockImplementation(async () => {
      order.push("start");
      return recorded;
    });
    const h = harness({
      runRecording,
      policyDbExecute: async () => {
        order.push("policy");
        return readAnswer([{ ai_policy: FULL_AI_POLICY_JSON }]);
      },
      memoryOwner: new MemoryRuntimeOwner({
        memoryMessageWrite: async () => {
          order.push("write");
          return "{}";
        },
      } as unknown as NativeMemoryBackend),
      beforeModel: async (input) => {
        await input.memory!.backend.memoryMessageWrite({});
      },
    });
    completed(
      await h.owner.start(h.newContext().context, startRequest(TURN_A)),
    );
    expect(order).toEqual(["policy", "start", "write", "policy"]);
    expect(h.sends).toHaveLength(1);
    expect(recorder.start.mock.calls[0]![0]).toMatchObject(
      resolveAgentRunBinding(h.sends[0]!.settings, h.sends[0]!.args)!,
    );
  });

  it("記憶ありでも方針により送れない回は開始しない", async () => {
    const { runRecording, recorder } = recording();
    const runTurn = vi.fn();
    const h = harness({
      runRecording,
      memoryOwner: new MemoryRuntimeOwner({} as NativeMemoryBackend),
      policyDbExecute: async () =>
        readAnswer([
          {
            ai_policy: JSON.stringify({
              preset: "full",
              toggles: { chat: false },
            }),
          },
        ]),
      runTurn,
    });
    await expect(
      h.owner.start(h.newContext().context, startRequest(TURN_A)),
    ).rejects.toThrow(/CANCELLED|POLICY/);
    expect(recorder.start).not.toHaveBeenCalled();
    expect(runTurn).not.toHaveBeenCalled();
    expect(h.sends).toHaveLength(0);
  });

  it("記憶の開始待ちに窓を閉じたら遅れた開始を一度だけ中断し、記憶に触れない", async () => {
    const { runRecording, recorder } = recording();
    const pending = deferred<typeof recorded>();
    recorder.start.mockReturnValue(pending.promise);
    const beforeModel = vi.fn();
    const h = harness({
      runRecording,
      memoryOwner: new MemoryRuntimeOwner({} as NativeMemoryBackend),
      beforeModel,
    });
    const { context, sender } = h.newContext();
    const result = h.owner.start(context, startRequest(TURN_A));
    await vi.waitFor(() => expect(recorder.start).toHaveBeenCalledOnce());
    sender.emit("destroyed");
    await expect(result).rejects.toThrow("sender-gone");
    pending.resolve(recorded);
    await flush();
    expect(recorder.interrupt).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      "renderer_lost",
    );
    expect(beforeModel).not.toHaveBeenCalled();
    expect(h.sends).toHaveLength(0);
  });

  it.each(AGENT_APPROVAL_PROTECTED_TOOL_NAMES)(
    "記録できない回の %s は書き込まない",
    async (name) => {
      const h = writes(
        { ...recording().runRecording, recordingState: "unavailable" },
        { responses: [tools(name, readName)] },
      );
      h.request = { ...h.request, tools: [name, readName] };
      await expectReadOnly(h);
      expect(questionDeliveries).toHaveLength(0);
    },
  );

  it("計画の有効な回は記録開始後に一度だけ古い承認待ちと回答待ちを閉じ、初回送信はその完了を待つ", async () => {
    const { runRecording, recorder } = recording();
    const pending = deferred<string>();
    const sessionWorkMain = vi.fn(() => pending.promise);
    const h = harness({
      runRecording,
      sessionPlanToolsOpen: true,
      nativeWriterMethods: { sessionWorkMain },
      runTurn: async (input) => {
        await sendPreparedRequest(input, auditRequestFor(input), 0);
        await sendPreparedRequest(input, auditRequestFor(input), 1);
      },
    });
    const request = startRequest(TURN_A);
    const result = h.owner.start(h.newContext().context, request);
    await vi.waitFor(() => expect(sessionWorkMain).toHaveBeenCalledOnce());
    expect(recorder.start).toHaveBeenCalledBefore(sessionWorkMain);
    expect(sessionWorkMain).toHaveBeenCalledWith({
      op: "resolve_stale_approval_links",
      projectId: request.projectId,
      chatSessionId: request.chatSessionId,
    });
    expect(h.sends).toHaveLength(0);
    expect(h.appended).toHaveLength(0);
    pending.resolve("1");
    completed(await result);
    expect(h.sends).toHaveLength(2);
    expect(sessionWorkMain).toHaveBeenCalledTimes(2);
    expect(sessionWorkMain).toHaveBeenNthCalledWith(2, {
      op: "resolve_pending_answer_links",
      projectId: request.projectId,
      chatSessionId: request.chatSessionId,
    });
  });

  function questionPlan(write = async () => '"recorded"') {
    const scope = { projectId: PROJECT_ID, chatSessionId: `session-${TURN_A}` };
    const sessionWorkMain = vi.fn(async (input: unknown) => {
      const { op } = input as { op: string };
      if (op === "proposal_candidate") return '{"taskId":"task"}';
      if (op === "record_task_link") return write();
      return "0";
    });
    return {
      options: {
        runRecording: recording().runRecording,
        sessionPlanToolsOpen: true,
        nativeWriterMethods: { sessionWorkMain },
      },
      sessionWorkMain,
      expectLinks(h: Harness, ...outcomes: string[]) {
        const { executionId } = h.sends[0]!.args.auditContext;
        expect(sessionWorkMain.mock.calls.map(([input]) => input)).toEqual([
          { ...scope, op: "resolve_stale_approval_links" },
          { ...scope, op: "resolve_pending_answer_links" },
          { ...scope, op: "proposal_candidate" },
          ...outcomes.map((outcome) => ({
            ...scope,
            op: "record_task_link",
            taskId: "task",
            kind: "tool_call",
            refId: `${executionId}:${UI_TOOL_CALL_ID}`,
            effect: "ui",
            outcome,
          })),
        ]);
      },
    };
  }

  it.each(["回答", "閉じる", "期限切れ", "停止", "拒否"])(
    "回答待ちの質問だけを更新する: %s",
    async (end) => {
      vi.useFakeTimers();
      const plan = questionPlan();
      const { h, context, start, question } = await startPendingUiQuestion(
        "ask_user",
        ASK_USER_ARGS,
        plan.options,
      );
      plan.expectLinks(h, "pending_answer");
      const answer = answerForQuestion(question);
      if (end === "期限切れ") {
        await vi.advanceTimersByTimeAsync(
          MASTRA_AGENT_TURN_ASK_USER_TIMEOUT_MS,
        );
      } else if (end === "停止") {
        h.owner.cancel(context, { turnId: TURN_A });
      } else {
        const request =
          end === "拒否"
            ? {
                requestId: question.requestId,
                refusal: "authority-revoked" as const,
              }
            : end === "閉じる"
              ? {
                  ...answer,
                  result: {
                    ...answer.result,
                    content: { answers: [], dismissed: true },
                  },
                }
              : answer;
        expect(await h.owner.answer(context, request)).toMatchObject({
          status: "accepted",
        });
      }
      await start;
      expect(await h.owner.answer(context, answer)).toMatchObject({
        status: "refused",
      });
      plan.expectLinks(
        h,
        "pending_answer",
        end === "回答" ? "confirmed" : "failed",
      );
    },
  );

  it("同じ toolCallId の質問が次の応答で来ても、別の質問として記録する", async () => {
    const plan = questionPlan();
    const h: Harness = harness({
      ...plan.options,
      sendQuestion: (_senderId, question) => {
        queueMicrotask(
          () => void h.owner.answer(context, answerForQuestion(question)),
        );
        return true;
      },
      runTurn: async (input) => {
        for (const sendIndex of [0, 1]) {
          await sendPreparedRequest(input, auditRequestFor(input), sendIndex);
          await h.owner.requestUiTool(
            TURN_A,
            "hermes-0",
            "ask_user",
            ASK_USER_ARGS,
          );
        }
      },
    });
    const { context } = h.newContext();
    await h.owner.start(context, startRequest(TURN_A));
    await flush();
    const [first, second] = h.sends.map(
      ({ args }) => `${args.auditContext.executionId}:hermes-0`,
    );
    expect(first).not.toBe(second);
    const links = plan.sessionWorkMain.mock.calls
      .map(([input]) => input as { op: string; refId: string; outcome: string })
      .filter(({ op }) => op === "record_task_link")
      .map(({ refId, outcome }) => [refId, outcome]);
    expect(links).toHaveLength(4);
    expect(links).toEqual(
      expect.arrayContaining([
        [first, "pending_answer"],
        [first, "confirmed"],
        [second, "pending_answer"],
        [second, "confirmed"],
      ]),
    );
  });

  it("質問の表示中に作業場を切り替えると、失敗の記録が終わるまで待つ", async () => {
    const failing = deferred<string>();
    const write = vi
      .fn(() => failing.promise)
      .mockResolvedValueOnce('"recorded"');
    const plan = questionPlan(write);
    const { h, start } = await startPendingUiQuestion(
      "ask_user",
      ASK_USER_ARGS,
      plan.options,
    );
    plan.expectLinks(h, "pending_answer");
    const switching = h.owner.quiesceForWorkspaceSwitch();
    const switched = vi.fn();
    void switching.then(switched);
    try {
      await expect(start).rejects.toThrow("ABORTED: workspace-switch");
      await flush();
      plan.expectLinks(h, "pending_answer", "failed");
      expect(switched).not.toHaveBeenCalled();
    } finally {
      failing.resolve('"recorded"');
      await (await switching).resume(false);
    }
    expect(h.owner.slotsInUse()).toBe(0);
  });

  it("質問を送れなければ回答待ちを作らずその質問だけ失敗にする", async () => {
    const plan = questionPlan();
    const h = harness({
      ...plan.options,
      sendQuestion: () => false,
      runTurn: async (input) => {
        await sendPreparedRequest(input, auditRequestFor(input), 0);
        await h.owner.requestUiTool(
          TURN_A,
          UI_TOOL_CALL_ID,
          "ask_user",
          ASK_USER_ARGS,
        );
      },
    });
    await expect(
      h.owner.start(h.newContext().context, startRequest(TURN_A)),
    ).rejects.toThrow("MASTRA_AGENT_TURN_QUESTION_DELIVERY_FAILED");
    plan.expectLinks(h, "failed");
  });

  it("回答待ちの記録が遅れて失敗しても質問を送り回答を採用する", async () => {
    const writing = deferred<string>();
    const plan = questionPlan(() => writing.promise);
    const { h, context, pending, start, question } =
      await startPendingUiQuestion("ask_user", ASK_USER_ARGS, plan.options);
    const answer = answerForQuestion(question);
    expect(await h.owner.answer(context, answer)).toMatchObject({
      status: "accepted",
    });
    await expect(pending).resolves.toEqual(answer.result);
    plan.expectLinks(h, "pending_answer");
    writing.reject(new Error("private native detail"));
    await start;
    await flush();
    expect(h.logs.join(" ")).not.toContain("private native detail");
    expect(h.logs.join(" ")).toContain("QUESTION_LINK");
  });

  it("回答待ちの片付けに失敗しても初回送信を続ける", async () => {
    const plan = questionPlan();
    plan.sessionWorkMain
      .mockResolvedValueOnce("0")
      .mockRejectedValueOnce(new Error());
    const h = harness(plan.options);
    completed(
      await h.owner.start(h.newContext().context, startRequest(TURN_A)),
    );
    expect(h.sends).toHaveLength(1);
    expect(h.logs.join(" ")).toContain("QUESTION_LINK");
  });

  it("計画の片付け中の切替は Native の完了を待ち、元の回は送信しない", async () => {
    const { runRecording } = recording();
    const pending = deferred<string>();
    const sessionWorkMain = vi.fn(() => pending.promise);
    const h = harness({
      runRecording,
      sessionPlanToolsOpen: true,
      nativeWriterMethods: { sessionWorkMain },
    });
    const result = h.owner.start(h.newContext().context, startRequest(TURN_A));
    await vi.waitFor(() => expect(sessionWorkMain).toHaveBeenCalledOnce());
    const switching = h.owner.quiesceForWorkspaceSwitch();
    const switched = vi.fn();
    void switching.then(switched);
    try {
      await expect(result).rejects.toThrow("ABORTED: workspace-switch");
      await flush();
      expect(switched).not.toHaveBeenCalled();
    } finally {
      pending.resolve("0");
      await (await switching).resume(false);
    }
    expect(h.sends).toHaveLength(0);
    expect(h.owner.slotsInUse()).toBe(0);
  });

  it("計画の片付けに失敗したら送信せず、Native の例外を渡さない", async () => {
    const { runRecording } = recording();
    const h = harness({
      runRecording,
      sessionPlanToolsOpen: true,
      nativeWriterMethods: {
        sessionWorkMain: vi.fn().mockRejectedValue(new Error("native detail")),
      },
    });
    await expect(
      h.owner.start(h.newContext().context, startRequest(TURN_A)),
    ).rejects.toThrow("MASTRA_AGENT_TURN_FAILED");
    expect(h.sends).toHaveLength(0);
  });

  it("記録の開始（recorder.start）を待ってから送信を受理し、同じ設定で送る", async () => {
    const { runRecording, recorder } = recording();
    const pending = deferred<typeof recorded>();
    recorder.start.mockReturnValue(pending.promise);
    const h = harness({ runRecording });
    const request = startRequest(TURN_A);
    const result = h.owner.start(h.newContext().context, request);
    await vi.waitFor(() => expect(recorder.start).toHaveBeenCalledOnce());
    expect(h.sends).toHaveLength(0);
    expect(progressDeliveries).toHaveLength(0);
    expect(h.appended).toHaveLength(0);
    pending.resolve(recorded);
    completed(await result);
    expect(h.sends).toHaveLength(1);
    expect(
      progressDeliveries.filter(
        ([, , payload]) =>
          (payload as MastraAgentTurnProgressPayload).event.kind ===
          "send-accepted",
      ),
    ).toHaveLength(1);
    expect(JSON.stringify(h.sends[0]!.args)).not.toContain(
      request.userMessageId,
    );
    expect(recorder.start).toHaveBeenCalledWith(
      expect.objectContaining({
        route: "mastra",
        mastraMemoryTurn: true,
        operationId: request.turnId,
        userMessageId: request.userMessageId,
        assistantMessageId: request.chatMessageId,
      }),
    );
  });

  it.each([
    "off",
    "workingMemory",
    "observationalMemory",
    "semanticRecall",
  ] as const)(
    "記憶設定から台帳に引数を残せる回を決める（%s）",
    async (setting) => {
      const { runRecording, recorder } = recording();
      const h = harness({
        runRecording,
        memoryOwner: new MemoryRuntimeOwner({} as NativeMemoryBackend),
        nativeMemoryMethods: memorySettings(setting),
      });
      completed(
        await h.owner.start(h.newContext().context, startRequest(TURN_A)),
      );
      expect(recorder.start.mock.calls[0]![0]).toMatchObject({
        mastraMemoryTurn: true,
        mastraMemoryEnabled: setting !== "off",
      });
    },
  );

  it.each([
    "off",
    "workingMemory",
    "observationalMemory",
    "semanticRecall",
  ] as const)(
    "memoryOwner が無い回は、どの記憶の設定でも承認の引数を台帳に残さない（%s）",
    async (setting) => {
      const { runRecording, recorder } = recording();
      const h = harness({
        runRecording,
        nativeMemoryMethods: memorySettings(setting),
      });
      completed(
        await h.owner.start(h.newContext().context, startRequest(TURN_A)),
      );
      expect(recorder.start.mock.calls.length).toBeGreaterThan(0);
      for (const [input] of recorder.start.mock.calls) {
        expect(input).toMatchObject({
          mastraMemoryTurn: true,
          mastraMemoryEnabled: false,
        });
      }
    },
  );

  it.each(["unset", "invalid"] as const)(
    "記憶の設定が読めない（%s）回は、記憶なしとして開始に false を渡す",
    async (setting) => {
      const { runRecording, recorder } = recording();
      const h = harness({
        runRecording,
        memoryOwner: new MemoryRuntimeOwner({} as NativeMemoryBackend),
        memoryRunRecorder: { resolveMastraMemoryRun: () => recorded.runId },
        nativeMemoryMethods: memorySettings(setting),
      });
      completed(
        await h.owner.start(h.newContext().context, startRequest(TURN_A)),
      );
      expect(recorder.start.mock.calls.length).toBeGreaterThan(0);
      for (const [input] of recorder.start.mock.calls) {
        expect(input).toMatchObject({ mastraMemoryEnabled: false });
      }
    },
  );

  it.each(["off", "semanticRecall"] as const)(
    "memoryOwner がある回（memoryRunId あり）の開始にも、記憶の設定を渡す（%s）",
    async (setting) => {
      const { runRecording, recorder } = recording();
      const h = harness({
        runRecording,
        memoryOwner: new MemoryRuntimeOwner({} as NativeMemoryBackend),
        memoryRunRecorder: { resolveMastraMemoryRun: () => recorded.runId },
        nativeMemoryMethods: memorySettings(setting),
      });
      completed(
        await h.owner.start(h.newContext().context, startRequest(TURN_A)),
      );
      expect(recorder.start.mock.calls.length).toBeGreaterThan(0);
      for (const [input] of recorder.start.mock.calls) {
        expect(input).toMatchObject({
          mastraMemoryTurn: true,
          mastraMemoryEnabled: setting !== "off",
        });
      }
    },
  );

  it("記憶がすべて無効なら開始済みの回でも段を書かない", async () => {
    const h = harness({
      memoryOwner: new MemoryRuntimeOwner({} as NativeMemoryBackend),
      memoryRunRecorder: admittedMemoryRun,
      nativeMemoryMethods: memorySettings(false),
      beforeModel: async (input) => {
        expect(input.memory).toBeDefined();
        expect(input.memory).not.toHaveProperty("durableRun");
      },
    });
    completed(
      await h.owner.start(h.newContext().context, startRequest(TURN_A)),
    );
  });

  it.each([true, false])(
    "メモリと同じ記録器で設定を読めなければ回を照合し、段は渡さない（継続: %s）",
    async (live) => {
      const { runRecording, recorder } = recording();
      let current: string | undefined;
      const lookup = vi.fn(() => current);
      const memoryRunRecorder = Object.assign(recorder, {
        resolveMastraMemoryRun: lookup,
      });
      recorder.start.mockImplementation(async () => {
        current = recorded.runId;
        return recorded;
      });
      const h = harness({
        runRecording,
        memoryOwner: new MemoryRuntimeOwner({} as NativeMemoryBackend),
        memoryRunRecorder,
        beforeModel: async (input) => {
          expect(input.memory).toBeDefined();
          expect(input.memory).not.toHaveProperty("durableRun");
          expect(recorder.start).toHaveBeenCalledOnce();
          expect(lookup).toHaveReturnedWith(recorded.runId);
        },
        issueWriteCapabilities: async (_, __, response) => {
          if (!live) current = undefined;
          return response;
        },
      });
      const result = h.owner.start(
        h.newContext().context,
        startRequest(TURN_A),
      );
      if (live) completed(await result);
      else await expect(result).rejects.toThrow("MASTRA_MEMORY_RUN_MISMATCH");
      expect(recorder.start).toHaveBeenCalledOnce();
      expect(lookup).toHaveBeenCalled();
      expect(h.sends).toHaveLength(1);
    },
  );

  it.each([true, false])(
    "記録器が開始した回でだけ起点を渡し、設定が全て off なら段も作らない（記憶: %s）",
    async (enabled) => {
      const { runRecording, recorder } = recording();
      const request = startRequest(TURN_A);
      const memoryRunRecorder = Object.assign(recorder, {
        resolveMastraMemoryRun: vi.fn(() => recorded.runId),
      });
      const h = harness({
        runRecording: { ...runRecording, memoryRunRecorder },
        memoryRunRecorder: admittedMemoryRun,
        memoryOwner: new MemoryRuntimeOwner({} as NativeMemoryBackend),
        nativeMemoryMethods: memorySettings(enabled),
        beforeModel: async ({ memory }) => {
          expect(memory?.getSaveRun?.()?.runId).toBe(recorded.runId);
          if (enabled) expect(memory?.durableRun?.runId).toBe(recorded.runId);
          else expect(memory).not.toHaveProperty("durableRun");
        },
      });
      completed(await h.owner.start(h.newContext().context, request));
      expect(recorder.start).toHaveBeenCalledOnce();
      expect(memoryRunRecorder.resolveMastraMemoryRun).toHaveBeenCalled();
      const [start] = recorder.start.mock.calls[0]!;
      if (!enabled) expect(start).not.toHaveProperty("mastraOrigin");
      else
        expect(start.mastraOrigin).toEqual({
          request: "Continue.",
          activeSceneId: "scene-1",
          effectiveSceneId: "scene-1",
          language: "ja",
          limits: { tokenBudget: 2000, maxToolCalls: 10, maxUserQuestions: 8 },
        });
    },
  );

  it("初回の送信の設定から接続先を解決し、応答の記録後にだけ有効化する", async () => {
    const { runRecording, recorder } = recording();
    const settings = vi
      .fn()
      .mockReturnValueOnce(
        JSON.stringify({ provider: "openai", model: "other" }),
      )
      .mockReturnValue(
        JSON.stringify({
          provider: "ollama",
          ollamaEndpoint: "http://localhost",
        }),
      );
    const pending = deferred<"recorded">();
    recorder.recordResponse.mockReturnValueOnce(pending.promise);
    const h = writes(runRecording, { getSettings: settings });
    const result = h.owner.start(h.newContext().context, h.request);
    await vi.waitFor(() =>
      expect(recorder.recordResponse).toHaveBeenCalledOnce(),
    );
    expect(h.issue).not.toHaveBeenCalled();
    expect(h.read).not.toHaveBeenCalled();
    pending.resolve("recorded");
    completed(await result);
    expect(h.sends).toHaveLength(2);
    expect(settings).toHaveBeenCalledOnce();
    expect(recorder.start).toHaveBeenCalledOnce();
    const first = h.sends[0]!;
    expect(recorder.start.mock.calls[0]![0]).toMatchObject(
      resolveAgentRunBinding(first.settings, first.args)!,
    );
    expect(recorder.recordResponse).toHaveBeenCalledTimes(2);
    expect(recorder.recordResponse.mock.calls[0]![0]).toEqual({
      senderId: 1,
      operationId: TURN_A,
      projectId: PROJECT_ID,
      chatMessageId: h.request.chatMessageId,
      executionId: first.args.auditContext.executionId,
      model: first.args.model,
      toolUses: [
        { id: "call-0", name: writeName, input: { title: "fixture-0" } },
        { id: "call-1", name: readName, input: { title: "fixture-1" } },
      ],
    });
    expect(recorder.recordResponse.mock.calls[1]![0].toolUses).toEqual([]);
    expect(h.activate).toHaveBeenCalledOnce();
    expect(h.bind).toHaveBeenCalledOnce();
    expect(h.write).toHaveBeenCalledOnce();
    expect(writeCalls.start).toBe(1);
  });

  it.each([
    "failed",
    "marked_not_resumable",
    "not_recording",
    "throw",
  ] as const)(
    "応答を記録できなければ以降の書込みも断る: %s",
    async (failure) => {
      const { runRecording, recorder } = recording();
      recorder.recordResponse.mockResolvedValueOnce("recorded");
      if (failure === "throw")
        recorder.recordResponse.mockRejectedValueOnce(new Error("failed"));
      else recorder.recordResponse.mockResolvedValueOnce(failure);
      const h = writes(runRecording, {
        responses: [
          tools(writeName),
          tools(writeName),
          tools(writeName, readName),
        ],
      });
      const result = completed(
        await h.owner.start(h.newContext().context, h.request),
      );
      expect(h.sends).toHaveLength(4);
      expect(recorder.recordResponse).toHaveBeenCalledTimes(2);
      expect(h.issue).toHaveBeenCalledOnce();
      expect(h.activate).toHaveBeenCalledOnce();
      expect(h.bind).toHaveBeenCalledOnce();
      expect(h.write).toHaveBeenCalledOnce();
      expect(
        result.loopResult?.toolCallRecords.map(
          ({ resultSummary }) => resultSummary,
        ),
      ).toEqual([
        `${writeName} completed`,
        registry.MASTRA_WRITE_REFUSED_SUMMARY,
        registry.MASTRA_WRITE_REFUSED_SUMMARY,
        "read",
      ]);
      expect(result.loopResult?.finalText).toBe("ok");
    },
  );

  it("読みだけの応答を記録できなくても読みは許し、次の応答の書込みは断る", async () => {
    const { runRecording, recorder } = recording();
    recorder.recordResponse.mockResolvedValueOnce("marked_not_resumable");
    const h = writes(runRecording, {
      responses: [tools(readName), tools(writeName)],
    });
    const result = completed(
      await h.owner.start(h.newContext().context, h.request),
    );
    expect(recorder.recordResponse).toHaveBeenCalledOnce();
    expect(recorder.recordResponse.mock.calls[0]![0].toolUses).toMatchObject([
      { id: "call-0", name: readName },
    ]);
    expect(h.read).toHaveBeenCalledOnce();
    expect(h.issue).not.toHaveBeenCalled();
    expect(h.write).not.toHaveBeenCalled();
    expect(
      result.loopResult?.toolCallRecords.map((r) => r.resultSummary),
    ).toEqual(["read", registry.MASTRA_WRITE_REFUSED_SUMMARY]);
  });

  it("引数を読めなかった事を、台帳の記録に伝える", async () => {
    const { runRecording, recorder } = recording();
    const reply = tools(readName, readName);
    Object.assign(reply.blocks[0]!, { input: {}, inputUnreadable: true });
    const h = writes(runRecording, { responses: [reply] });
    completed(await h.owner.start(h.newContext().context, h.request));
    const { toolUses } = recorder.recordResponse.mock.calls[0]![0];
    expect(toolUses).toMatchObject([
      { id: "call-0", input: {}, inputUnreadable: true },
      { id: "call-1", input: { title: "fixture-1" } },
    ]);
    expect(toolUses[1]!.inputUnreadable).toBeUndefined();
  });

  it("応答の記録が失敗した後は発行済みの札も照会・消費しない", async () => {
    const { runRecording, recorder } = recording();
    recorder.recordResponse
      .mockResolvedValueOnce("recorded")
      .mockResolvedValueOnce("failed");
    const h = writes(runRecording, {
      responses: [tools(writeName, writeName)],
      runTurn: async (input) => {
        const { response } = await sendPreparedRequest(
          input,
          auditRequestFor(input),
          0,
        );
        const binding = input.bindings!.find(
          (item) => item.name === writeName,
        )!;
        const execute = (index: number) =>
          binding.execute(
            { title: `fixture-${index}` },
            { toolCallId: `call-${index}`, signal: input.signal },
          );
        expect(response.agentAuthorityCapabilities?.["call-1"]).toBeDefined();
        await execute(0);
        // Keep the execution ID so the second call still names an issued grant.
        const ctx = { sendIndex: 1, previous: null };
        input.prepareSend!(auditRequestFor(input), ctx);
        await input.assertSendAllowed!(ctx);
        await input.send(h.sends[0]!.args, { signal: input.signal });
        const lookup = vi.spyOn(Map.prototype, "get");
        try {
          await expect(execute(1)).rejects.toThrow(
            registry.MASTRA_WRITE_REFUSED,
          );
          expect(lookup).not.toHaveBeenCalledWith(
            JSON.stringify([
              h.sends[0]!.args.auditContext.executionId,
              "call-1",
            ]),
          );
        } finally {
          lookup.mockRestore();
        }
      },
    });
    completed(await h.owner.start(h.newContext().context, h.request));
    expect(recorder.recordResponse).toHaveBeenCalledTimes(2);
    expect(h.issue).toHaveBeenCalledOnce();
    expect(h.bind).toHaveBeenCalledOnce();
    expect(h.write).toHaveBeenCalledOnce();
  });

  it("応答の記録を待つ間に窓が閉じたら発行しない", async () => {
    const { runRecording, recorder } = recording();
    const pending = deferred<"recorded">();
    recorder.recordResponse.mockReturnValueOnce(pending.promise);
    const h = writes(runRecording);
    const { context, win } = h.newContext();
    const result = h.owner.start(context, h.request);
    await vi.waitFor(() =>
      expect(recorder.recordResponse).toHaveBeenCalledOnce(),
    );
    win.emit("closed");
    await expect(result).rejects.toThrow("sender-gone");
    pending.resolve("recorded");
    await flush();
    expect(h.issue).not.toHaveBeenCalled();
    expect(h.activate).not.toHaveBeenCalled();
  });

  it("応答時に記録の対象外になったら有効化も実行も行わない", async () => {
    const { runRecording, recorder } = recording();
    recorder.recordResponse.mockResolvedValueOnce("not_recording");
    await expectReadOnly(writes(runRecording));
    expect(recorder.recordResponse).toHaveBeenCalledOnce();
  });

  function recordedTurn(overrides: Parameters<typeof harness>[0] = {}) {
    const { runRecording, recorder } = recording();
    const h = harness({ runRecording, ...overrides });
    const key = { senderId: 37, operationId: TURN_A };
    const { context, sender, win } = h.newContext(key.senderId);
    const start = () => h.owner.start(context, startRequest(TURN_A));
    const stop = () => h.owner.cancel(context, { turnId: TURN_A });
    const registered = () => registry.isMastraRunRegistered(key);
    onTestFinished(async () => {
      await registry.closeRegistered(key, async () => ({
        runId: recorded.runId,
        status: "interrupted",
        version: 1,
      }));
    });
    return { h, recorder, key, context, sender, win, start, stop, registered };
  }

  it.each([
    "destroyed",
    "render-process-gone",
    "did-start-navigation",
    "closed",
    "quit",
  ])("応答後に窓を閉じた回だけを中断する: %s", async (event) => {
    const { h, recorder, key, sender, win, start, registered } = recordedTurn();
    const other = { ...key, operationId: "active" };
    registry.registerMastraRun(other);
    onTestFinished(() => registry.forgetMastraRun(other));
    completed(await start());
    expect(sender.listenerCount("destroyed")).toBe(1);
    expect(sender.listenerCount("render-process-gone")).toBe(1);
    expect(sender.listenerCount("did-start-navigation")).toBe(1);
    expect(win.listenerCount("closed")).toBe(1);
    sender.emit("did-start-navigation", { isMainFrame: false });
    sender.emit("did-start-navigation", {
      isMainFrame: true,
      isSameDocument: true,
    });
    if (event === "quit") await h.owner.shutdown();
    expect(sender.listenerCount("destroyed")).toBe(1);
    if (event === "closed") win.emit(event);
    else
      sender.emit(event === "quit" ? "destroyed" : event, {
        isMainFrame: true,
      });
    expect(sender.eventNames()).toEqual([]);
    expect(win.eventNames()).toEqual([]);
    win.emit("closed");
    await flush();
    expect(recorder.interrupt).toHaveBeenCalledExactlyOnceWith(
      { ...key, projectId: PROJECT_ID },
      event === "quit" ? "app_shutdown" : "renderer_lost",
    );
    expect(recorder.interruptSender).not.toHaveBeenCalled();
    expect(registry.isMastraRunRegistered(other)).toBe(true);
    expect(registered()).toBe(false);
  });

  it("同じ窓の監視を共有し、最後の回の終端で外す", async () => {
    const { h, recorder, key, context, sender, win, start, registered } =
      recordedTurn();
    const other = { ...key, operationId: TURN_A.slice(0, -1) + "b" };
    onTestFinished(() => registry.forgetMastraRun(other));
    for (let i = 0; i < 5; i++) {
      completed(await start());
      completed(await h.owner.start(context, startRequest(other.operationId)));
      expect(sender.listenerCount("destroyed")).toBe(1);
      expect(win.listenerCount("closed")).toBe(1);
      registry.forgetMastraRun(other);
      expect(sender.listenerCount("destroyed")).toBe(1);
      await registry.closeRegistered(key, async () => ({
        runId: recorded.runId,
        status: "completed",
        version: 2,
      }));
      expect(registered()).toBe(false);
      expect(sender.eventNames()).toEqual([]);
      expect(win.eventNames()).toEqual([]);
      sender.emit("destroyed");
    }
    expect(recorder.interrupt).not.toHaveBeenCalled();
  });

  it("同じ窓でも返却後の保存中は同じ会話の次の開始も片付けも断る", async () => {
    const { h, context, key, recorder, start, registered } = recordedTurn();
    completed(await start());
    const chatSessionId = startRequest(TURN_A).chatSessionId;
    const other = { ...key, operationId: TURN_A.slice(0, -1) + "b" };
    const next = { ...key, operationId: TURN_A.slice(0, -1) + "c" };
    onTestFinished(() => {
      registry.forgetMastraRun(other);
      registry.forgetMastraRun(next);
    });
    completed(await h.owner.start(context, startRequest(other.operationId)));
    expect(recorder.interrupt).not.toHaveBeenCalled();
    recorder.start.mockClear();
    await expect(
      h.owner.start(context, startRequest(next.operationId, { chatSessionId })),
    ).rejects.toThrow("MASTRA_AGENT_TURN_FAILED");
    expect(recorder.interrupt).not.toHaveBeenCalled();
    expect(recorder.start).not.toHaveBeenCalled();
    expect(registered()).toBe(true);
    expect(registry.isMastraRunRegistered(other)).toBe(true);
  });

  it.each([true, false])(
    "片付けが三回失敗したら開始せず、送信も断る（書込み: %s）",
    async (write) => {
      const { runRecording, recorder } = recording();
      const h = writes(runRecording, {
        responses: write ? [tools(writeName)] : [],
      });
      const { context, sender } = h.newContext(41);
      const key = {
        senderId: context.sender.id,
        operationId: "prior",
        projectId: PROJECT_ID,
        chatSessionId: h.request.chatSessionId,
      };
      registry.registerMastraRun(key);
      registry.watchReturnedMastraRun(key, context, vi.fn());
      sender.emit("render-process-gone");
      onTestFinished(() => registry.forgetMastraRun(key));
      recorder.interrupt.mockRejectedValue(new Error("busy"));
      await expect(h.owner.start(context, h.request)).rejects.toThrow();
      expect(recorder.interrupt).toHaveBeenCalledTimes(3);
      expect(registry.isMastraRunRegistered(key)).toBe(true);
      expect(recorder.start).not.toHaveBeenCalled();
      expect(h.write).not.toHaveBeenCalled();
      expect(h.sends).toHaveLength(0);
    },
  );

  it("片付けで保留中の中断を共有し、六秒で開始を断る", async () => {
    vi.useFakeTimers();
    const { h, context, sender, recorder, start, registered } = recordedTurn();
    completed(await start());
    const pending = deferred<Awaited<ReturnType<Recorder["interrupt"]>>>();
    recorder.interrupt.mockReturnValue(pending.promise);
    sender.emit("render-process-gone");
    const done = vi.fn();
    const next = startRequest(TURN_A.slice(0, -1) + "b", {
      chatSessionId: startRequest(TURN_A).chatSessionId,
    });
    const sending = h.owner.start(context, next).catch(done);
    await vi.advanceTimersByTimeAsync(5_999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await sending;
    expect(done).toHaveBeenCalledWith(expect.any(Error));
    expect(recorder.start).toHaveBeenCalledOnce();
    expect(recorder.interrupt).toHaveBeenCalledOnce();
    expect(registered()).toBe(true);
    pending.resolve({
      runId: recorded.runId,
      status: "interrupted",
      version: 1,
    });
    await flush();
    expect(registered()).toBe(false);
  });

  it("窓の終了時に中断できなければ監視だけを外す", async () => {
    vi.useFakeTimers();
    const { h, recorder, sender, start, registered } = recordedTurn();
    const pending = deferred<Awaited<ReturnType<Recorder["interrupt"]>>>();
    recorder.interrupt.mockReturnValue(pending.promise);
    await start();
    expect(sender.listenerCount("destroyed")).toBe(1);
    sender.emit("destroyed");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sender.eventNames()).toEqual([]);
    expect(recorder.interrupt).toHaveBeenCalledOnce();
    expect(h.logs).toEqual(["MASTRA_RUN_INTERRUPT_FAILED"]);
    expect(registered()).toBe(true);
    pending.resolve(undefined);
    await flush();
  });

  it.each([false, true])(
    "記録中の回がなければ切替と終了に待機を加えない: %s",
    async (enabled) => {
      const { runRecording, recorder } = recording();
      const h = harness(enabled ? { runRecording } : {});
      const { context, sender, win } = h.newContext(39);
      const race = vi.spyOn(deadlines, "raceDeadline");
      const watch = vi.spyOn(registry, "watchReturnedMastraRun");
      onTestFinished(() => {
        race.mockRestore();
        watch.mockRestore();
      });
      if (!enabled)
        completed(await h.owner.start(context, startRequest(TURN_A)));
      await (await h.owner.quiesceForWorkspaceSwitch()).resume(true);
      await h.owner.shutdown();
      expect(sender.eventNames()).toEqual([]);
      expect(win.eventNames()).toEqual([]);
      expect(watch).not.toHaveBeenCalled();
      expect(race).not.toHaveBeenCalled();
      expect(recorder.interrupt).not.toHaveBeenCalled();
      expect(recorder.finishWithoutMessages).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["sender-gone", "renderer_lost"],
    ["workspace-switch", "workspace_switched"],
  ] as const)("送信中に一度だけ中断する: %s", async (cause, reason) => {
    const { h, recorder, key, sender, start, registered } = recordedTurn({
      native: "hold",
    });
    const result = start();
    await vi.waitFor(() => expect(h.nativeSends).toHaveLength(1));
    expect(registered()).toBe(true);
    const aborted = expect(result).rejects.toThrow(cause);
    if (cause === "sender-gone") sender.emit("destroyed");
    else await h.owner.quiesceForWorkspaceSwitch();
    await aborted;
    h.nativeSends[0]!.resolve(JSON.stringify(RESPONSE));
    await flush();
    expect(recorder.interrupt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining(key),
      reason,
    );
    expect(recorder.finishWithoutMessages).not.toHaveBeenCalled();
    expect(registered()).toBe(false);
  });

  it("窓の終了で中断が失敗しても同じ理由で再試行する", async () => {
    const { h, recorder, key, sender, start, registered } = recordedTurn({
      native: "hold",
    });
    recorder.interrupt.mockRejectedValueOnce(new Error("busy"));
    const result = start();
    await vi.waitFor(() => expect(h.nativeSends).toHaveLength(1));
    sender.emit("destroyed");
    await expect(result).rejects.toThrow("sender-gone");
    h.nativeSends[0]!.resolve(JSON.stringify(RESPONSE));
    const call = [expect.objectContaining(key), "renderer_lost"];
    expect(recorder.interrupt.mock.calls).toEqual([call, call]);
    expect(h.logs).toEqual(["MASTRA_RUN_INTERRUPT_FAILED"]);
    expect(registered()).toBe(false);
  });

  it("窓の終了で中断できなかった回を別窓の次の開始前に元の鍵で閉じる", async () => {
    const { h, recorder, key, sender, start, registered } = recordedTurn({
      native: "hold",
    });
    for (let i = 0; i < 3; i++)
      recorder.interrupt.mockRejectedValueOnce(new Error("busy"));
    const result = start();
    await vi.waitFor(() => expect(h.nativeSends).toHaveLength(1));
    sender.emit("destroyed");
    await expect(result).rejects.toThrow("sender-gone");
    h.nativeSends[0]!.resolve(JSON.stringify(RESPONSE));
    expect(registered()).toBe(true);
    recorder.start.mockClear();
    const { context } = h.newContext(38);
    const request = startRequest(uuid(), {
      chatSessionId: startRequest(TURN_A).chatSessionId,
    });
    await expect(h.owner.start(context, request)).resolves.toMatchObject({
      status: "refused",
      reason: "busy",
      waitedForSlot: true,
    });
    expect(recorder.start).not.toHaveBeenCalled();
    const next = h.owner.start(context, request);
    await vi.waitFor(() => expect(h.nativeSends).toHaveLength(2));
    h.nativeSends[1]!.resolve(JSON.stringify(RESPONSE));
    completed(await next);
    expect(recorder.interrupt).toHaveBeenCalledTimes(4);
    expect(recorder.interrupt).toHaveBeenLastCalledWith(
      expect.objectContaining(key),
      "renderer_lost",
    );
    expect(recorder.interrupt.mock.invocationCallOrder.at(-1)).toBeLessThan(
      recorder.start.mock.invocationCallOrder[0]!,
    );
    expect(registered()).toBe(false);
  });

  it("閉じ口の例外と未確定の結果を合わせて三回で打ち切り、送信の例外を伝える", async () => {
    const log = vi.fn(() => {
      throw new Error("log failed");
    });
    const { recorder, start, registered } = recordedTurn({
      sendError: () => new Error("provider 500"),
      log,
    });
    recorder.finishWithoutMessages
      .mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({
        runId: recorded.runId,
        status: "running",
        version: 0,
      });
    await expect(start()).rejects.toThrow("provider 500");
    expect(recorder.finishWithoutMessages).toHaveBeenCalledTimes(3);
    expect(log.mock.calls).toEqual(
      Array(3).fill(["warn", "MASTRA_RUN_INTERRUPT_FAILED"]),
    );
    expect(registered()).toBe(true);
  });

  it("未完了の閉じ口を共有し、二秒ずつ計六秒で待機を終える", async () => {
    vi.useFakeTimers();
    const { h, recorder, start, registered } = recordedTurn({
      sendError: () => new Error("provider 500"),
    });
    const pending =
      deferred<Awaited<ReturnType<Recorder["finishWithoutMessages"]>>>();
    recorder.finishWithoutMessages.mockReturnValue(pending.promise);
    const settled = vi.fn();
    void start().then(settled, settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(recorder.finishWithoutMessages).toHaveBeenCalledOnce();
    for (let attempt = 1; attempt <= 3; attempt++) {
      await vi.advanceTimersByTimeAsync(1_999);
      expect(settled).not.toHaveBeenCalled();
      expect(h.logs).toHaveLength(attempt - 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.logs).toEqual(
        Array(attempt).fill("MASTRA_RUN_INTERRUPT_FAILED"),
      );
    }
    expect(settled).toHaveBeenCalledExactlyOnceWith(new Error("provider 500"));
    expect(recorder.finishWithoutMessages).toHaveBeenCalledOnce();
    expect(registered()).toBe(true);
    pending.resolve({ runId: recorded.runId, status: "failed", version: 1 });
    await flush();
    expect(registered()).toBe(false);
  });

  it("切替の後に登録された回でも中断を再試行する", async () => {
    const { h, recorder, start, registered } = recordedTurn();
    const pending = deferred<typeof recorded>();
    recorder.start.mockReturnValue(pending.promise);
    recorder.interrupt.mockRejectedValueOnce(new Error("busy"));
    const result = start();
    await vi.waitFor(() => expect(recorder.start).toHaveBeenCalledOnce());
    const aborted = expect(result).rejects.toThrow("workspace-switch");
    await h.owner.quiesceForWorkspaceSwitch();
    await aborted;
    expect(registered()).toBe(false);
    pending.resolve(recorded);
    await flush();
    expect(recorder.interrupt).toHaveBeenCalledTimes(2);
    expect(registered()).toBe(false);
    expect(h.sends).toHaveLength(0);
  });

  it.each([false, true])("応答を返す回は閉じない: %s", async (cancel) => {
    const { recorder, start, stop, registered } = recordedTurn({
      responses: cancel ? [tools("get_scene")] : undefined,
      runTurn: async (input) => {
        const request = auditRequestFor(input);
        await sendPreparedRequest(input, request, 0);
        if (cancel) {
          stop();
          await sendPreparedRequest(input, request, 1);
        }
      },
    });
    const reply = completed(await start());
    if (cancel) expect(reply.loopResult?.stoppedReason).toBe("aborted");
    expect(recorder.interrupt).not.toHaveBeenCalled();
    expect(recorder.finishWithoutMessages).not.toHaveBeenCalled();
    expect(registered()).toBe(true);
  });

  it("送信後の文脈上限超過で回を閉じ、上限超過を返す", async () => {
    const { h, recorder, start, registered, key } = recordedTurn({
      responses: [tools("get_scene")],
      runTurn: async (input) => {
        const request = auditRequestFor(input);
        await sendPreparedRequest(input, request, 0);
        await sendPreparedRequest(
          input,
          {
            ...request,
            messages: [
              ...request.messages,
              { role: "user", content: "x".repeat(8_000) },
            ],
          },
          1,
        );
      },
    });
    await expect(start()).resolves.toMatchObject({
      status: "context-window-exceeded",
    });
    expect(h.sends).toHaveLength(1);
    expect(recorder.finishWithoutMessages).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining(key),
      "context_window_exceeded",
    );
    expect(registered()).toBe(false);
  });

  it.each([true, false])("開始待ちの停止で送信しない: %s", async (success) => {
    const { h, recorder, start, stop, registered, key } = recordedTurn();
    const pending = deferred<typeof recorded>();
    recorder.start.mockReturnValue(pending.promise);
    if (!success)
      recorder.finishWithoutMessages.mockRejectedValue(new Error("busy"));
    const result = start();
    await vi.waitFor(() => expect(recorder.start).toHaveBeenCalledOnce());
    expect(stop()).toMatchObject({ found: true });
    pending.resolve(recorded);
    await expect(result).rejects.toThrow("MASTRA_AGENT_TURN_CANCELLED");
    expect(h.sends).toHaveLength(0);
    expect(recorder.interrupt).not.toHaveBeenCalled();
    expect(recorder.finishWithoutMessages.mock.calls).toEqual(
      Array(success ? 1 : 3).fill([expect.objectContaining(key), "user_stop"]),
    );
    expect(registered()).toBe(!success);
  });

  it.each([false, true])("送信失敗時の停止の印: %s", async (cancel) => {
    const { h, recorder, start, stop, registered, key } = recordedTurn({
      native: "hold",
    });
    const result = start();
    await vi.waitFor(() => expect(h.nativeSends).toHaveLength(1));
    if (cancel) stop();
    h.nativeSends[0]!.reject(new Error("provider 500"));
    await expect(result).rejects.toThrow("provider 500");
    expect(recorder.finishWithoutMessages).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining(key),
      cancel ? "user_stop" : "provider_error",
    );
    expect(registered()).toBe(false);
  });

  it.each(["recorded", "unrecorded", "not_recording", "throw"] as const)(
    "記録の開始（recorder.start）の待機中に切替を受けたら送信しない: %s",
    async (kind) => {
      const { runRecording, recorder } = recording();
      const pending = deferred<Awaited<ReturnType<Recorder["start"]>>>();
      recorder.start.mockReturnValue(pending.promise);
      const h = writes(runRecording);
      const key = { senderId: 35, operationId: TURN_A };
      const result = h.owner.start(
        h.newContext(key.senderId).context,
        h.request,
      );
      await vi.waitFor(() => expect(recorder.start).toHaveBeenCalledOnce());
      const aborted = expect(result).rejects.toThrow("workspace-switch");
      await h.owner.quiesceForWorkspaceSwitch();
      await aborted;
      expect(recorder.interrupt).not.toHaveBeenCalled();
      recorder.interrupt.mockImplementation(async () => {
        expect(registry.isMastraRunRegistered(key)).toBe(true);
        return { runId: recorded.runId, status: "interrupted", version: 1 };
      });
      if (kind === "throw") pending.reject(new Error("failed"));
      else if (kind === "unrecorded") pending.resolve({ kind, cause: "other" });
      else pending.resolve(kind === "recorded" ? recorded : { kind });
      await flush();
      expect(recorder.interrupt).toHaveBeenCalledTimes(
        kind === "recorded" ? 1 : 0,
      );
      if (kind === "recorded")
        expect(recorder.interrupt).toHaveBeenCalledWith(
          expect.objectContaining(key),
          "workspace_switched",
        );
      expect(registry.isMastraRunRegistered(key)).toBe(false);
      expect(h.sends).toHaveLength(0);
      expect(h.issue).not.toHaveBeenCalled();
    },
  );

  it.each([
    "sender-gone",
    "sender-gone during quit",
    "quit",
    "restricted",
    "unknown",
  ])("保留した回の登録後に強制の原因を判定する: %s", async (cause) => {
    const { runRecording, recorder } = recording();
    const pending = deferred<typeof recorded>();
    recorder.start.mockReturnValue(pending.promise);
    const h = harness({ runRecording });
    const { context, sender } = h.newContext(36);
    const result = h.owner.start(context, startRequest(TURN_A));
    await vi.waitFor(() => expect(recorder.start).toHaveBeenCalledOnce());
    const aborted = expect(result).rejects.toThrow("MASTRA_AGENT_TURN_ABORTED");
    if (cause === "quit") await h.owner.shutdown();
    else if (cause === "restricted") h.owner.forceStopForProfileEgress();
    else sender.emit("destroyed");
    await aborted;
    if (cause.endsWith("during quit")) await h.owner.shutdown();
    const interrupt = registry.interruptAfterMastraStart;
    const close = vi.spyOn(registry, "interruptAfterMastraStart");
    try {
      if (cause === "unknown")
        close.mockImplementation((key, _, ...args) =>
          interrupt(key, "unknown", ...args),
        );
      pending.resolve(recorded);
      await flush();
      expect(h.sends).toHaveLength(0);
      if (cause === "unknown") {
        expect(close).toHaveBeenCalledTimes(3);
        expect(recorder.interrupt).not.toHaveBeenCalled();
        expect(
          registry.isMastraRunRegistered({
            senderId: sender.id,
            operationId: TURN_A,
          }),
        ).toBe(true);
        await expect(close.mock.results[0]!.value).rejects.toThrow(
          "MASTRA_RUN_UNKNOWN_ABORT",
        );
        expect(h.logs).toEqual(Array(3).fill("MASTRA_RUN_INTERRUPT_FAILED"));
      } else {
        expect(close).toHaveBeenCalledOnce();
        const reason =
          cause === "sender-gone"
            ? "renderer_lost"
            : cause === "restricted"
              ? "profile_switched"
              : "app_shutdown";
        expect(recorder.interrupt).toHaveBeenCalledExactlyOnceWith(
          expect.anything(),
          reason,
        );
      }
    } finally {
      close.mockRestore();
    }
  });

  it.each([0, 1, 2])(
    "方針照会中に強制が立てば一括で有効化を控える（保留位置: %i）",
    async (hold) => {
      const { runRecording } = recording();
      const pending = deferred<void>();
      const entered = deferred<void>();
      let calls = 0;
      const h = writes(runRecording, {
        responses: [
          hold === 2 ? tools(writeName, writeName) : tools(writeName),
        ],
        policyDbExecute: async () => {
          if (++calls === hold + 1 && hold !== 0) {
            entered.resolve();
            await pending.promise;
          }
          return readAnswer([{ ai_policy: FULL_AI_POLICY_JSON }]);
        },
      });
      const result = h.owner.start(h.newContext().context, h.request);
      if (hold) {
        await entered.promise;
        const aborted = expect(result).rejects.toThrow("workspace-switch");
        await h.owner.quiesceForWorkspaceSwitch();
        await aborted;
        pending.resolve();
        await h.issue.mock.results[0]!.value;
        await flush();
      } else completed(await result);
      expect(h.activate).toHaveBeenCalledTimes(hold ? 0 : 1);
      expect(h.write).toHaveBeenCalledTimes(hold ? 0 : 1);
    },
  );

  it.each(["refused", "overflow", "audit"])(
    "送信前の拒否・上限超過は開始せず、監査失敗は開始した回を閉じる: %s",
    async (why) => {
      const { runRecording, recorder } = recording();
      const h = harness({ open: why !== "refused", runRecording });
      h.appendBehavior.fail = why === "audit";
      const request = startRequest(TURN_A);
      const result = h.owner.start(
        h.newContext().context,
        why === "overflow"
          ? {
              ...request,
              loop: { ...request.loop, contextWindow: 50 },
            }
          : request,
      );
      if (why === "audit") {
        await expect(result).rejects.toThrow();
        expect(recorder.start).toHaveBeenCalledOnce();
        expect(recorder.finishWithoutMessages).toHaveBeenCalledOnce();
        expect(
          registry.isMastraRunRegistered(recorder.start.mock.calls[0]![0]),
        ).toBe(false);
      } else {
        expect((await result).status).toBe(
          why === "refused" ? "refused" : "context-window-exceeded",
        );
        expect(recorder.start).not.toHaveBeenCalled();
      }
      expect(h.sends).toHaveLength(0);
      expect(h.appended).toHaveLength(0);
    },
  );

  it.each([
    [false, false, D2A_EGRESS_DENIED_MARKER],
    [
      false,
      true,
      "MASTRA_AGENT_TURN_FAILED: the turn failed after a write request",
    ],
    [
      true,
      true,
      "MASTRA_AGENT_TURN_FAILED: the turn failed after a write request",
    ],
    [true, false, registry.MASTRA_REGISTERED_TURN_FAILED],
    [true, false, "network failure"],
  ] as const)(
    "送信失敗の文は登録と書込みの有無で決める: %s, %s, %s",
    async (registered, dispatched, expected) => {
      const { runRecording, recorder } = recording();
      if (!registered)
        recorder.start.mockResolvedValue({
          kind: "unrecorded",
          cause: "write_failed",
        });
      const h = writes(!registered && dispatched ? undefined : runRecording, {
        responses: [tools(writeName)],
        sendError: (index) =>
          index === (dispatched ? 2 : 1)
            ? new Error(
                expected === "network failure"
                  ? expected
                  : D2A_EGRESS_DENIED_MARKER,
              )
            : undefined,
      });
      await expect(
        h.owner.start(h.newContext().context, h.request),
      ).rejects.toEqual(new Error(expected));
      expect(h.write).toHaveBeenCalledTimes(dispatched ? 1 : 0);
    },
  );
});

describe("reply text progress", () => {
  function progress() {
    return progressDeliveries.map(([windowId, , payload]) => ({
      windowId,
      ...(payload as MastraAgentTurnProgressPayload),
    }));
  }

  function replies() {
    return progress().flatMap(({ windowId, turnId, event }) =>
      event.kind === "response-text"
        ? [{ windowId, turnId, text: event.text }]
        : [],
    );
  }

  it("Agent オフの実 SDK は画面の要約と 10 件を超える文脈を保ち、想起だけを 10 件に限る", async () => {
    const request = startRequest(TURN_A, {
      agentOff: true,
      systemCacheSegments: ["You write."],
      messages: [
        { role: "system", content: "You write." },
        { role: "assistant", content: "既存の要約" },
        ...Array.from({ length: 12 }, (_, i) => ({
          role: i % 2 ? ("assistant" as const) : ("user" as const),
          content: `画面の履歴${i}`,
        })),
        { role: "user", content: "今回" },
      ],
    });
    const threadId = request.chatSessionId;
    const history = Array.from({ length: 11 }, (_, i) => ({
      id: `past-${i}`,
      threadId,
      role: i % 2 ? "user" : "assistant",
      createdAt: new Date(i * 1000),
      content: { format: 2, parts: [{ type: "text", text: `記憶${i}件目` }] },
    }));
    const read = vi.fn(async ({ perPage }: { perPage: number }) =>
      JSON.stringify({
        messages: history.slice(-perPage).reverse(),
        page: 0,
        perPage,
        hasMore: history.length > perPage,
        total: history.length,
      }),
    );
    const write = vi.fn(async ({ messages }: { messages: unknown[] }) =>
      JSON.stringify({ messages }),
    );
    const { recorder, runRecording } = recording();
    const sent: AgentWireArgs[] = [];
    const h = harness({
      runRecording,
      loadRuntime: () => import("./mastra/agentRuntime.js"),
      memoryOwner: new MemoryRuntimeOwner({
        memoryResourceRead: async () => '{"id":"resource"}',
        memoryThreadRead: async () =>
          JSON.stringify({ id: threadId, resourceId: "resource" }),
        memoryMessageRead: read,
        memoryMessageWrite: write,
      } as unknown as NativeMemoryBackend),
      nativeMemoryMethods: {
        abortChatStream: async () => true,
        async sendChatMessageStream(input) {
          const args = input as AgentWireArgs & { streamId: string };
          sent.push(args);
          h.owner.handleBackendEvent("chat:stream-chunk", {
            streamId: args.streamId,
            block_type: "text",
            delta: "返答",
          });
          h.owner.handleBackendEvent("chat:stream-done", {
            streamId: args.streamId,
            stop_reason: "end_turn",
          });
        },
      },
    });
    const result = completed(
      await h.owner.start(h.newContext().context, request),
    );
    expect(result.memorySaved).toBe(true);
    expect(read).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        operation: "turnHistory",
        projectId: request.projectId,
        threadId,
        resourceId: "resource",
        page: 0,
        perPage: 10,
      }),
    );
    expect(sent).toHaveLength(1);
    const args = sent[0]!;
    expect(args.messages.slice(1)).toEqual(request.messages.slice(1));
    expect(args.messages[0]).toMatchObject({
      role: "system",
      content: expect.stringContaining("You write."),
    });
    for (const system of [args.messages[0]!.content, args.systemVolatileTail]) {
      expect(system?.match(/記憶\d+件目/g)).toHaveLength(10);
      for (let i = 1; i <= 10; i++) expect(system).toContain(`記憶${i}件目`);
    }
    expect(args.tools).toEqual([]);
    expect(args.provider).toBe(request.route.provider);
    expect(args.auditContext.pathId).toBe("chat_agent_main");
    expect(h.types().filter((t) => t === "execution.started")).toHaveLength(1);
    expect(h.terminalsOf(args.auditContext.executionId)).toHaveLength(1);
    expect(recorder.start).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledOnce();
    const content = (text: string) => ({
      parts: expect.arrayContaining([expect.objectContaining({ text })]),
    });
    expect(write.mock.calls[0]![0]).toMatchObject({
      runId: recorded.runId,
      turnId: TURN_A,
      messages: [
        { role: "user", threadId, content: content("今回") },
        { role: "assistant", threadId, content: content("返答") },
      ],
    });
  });

  it.each([
    ["なし", null, "execution.succeeded"],
    ["あり", "stopped", "execution.cancelled"],
    ["あり、応答は最後まで届く", "end_turn", "execution.succeeded"],
  ] as const)(
    "Agent オフは回の中で Native の逐次通知を受ける（停止=%s）",
    async (_, stop, terminal) => {
      const abortChatStream = vi.fn(async () => true);
      const started = deferred<AgentWireArgs & { streamId: string }>();
      const settled = deferred<void>();
      const h = harness({
        sessionPlanToolsOpen: true,
        nativeMemoryMethods: {
          abortChatStream,
          sendChatMessageStream: async (args) => {
            started.resolve(args as AgentWireArgs & { streamId: string });
            await settled.promise;
          },
        },
      });
      const { context, sender } = h.newContext();
      const turn = h.owner.start(context, {
        ...startRequest(TURN_A),
        agentOff: true,
      });
      const args = await Promise.race([
        started.promise,
        turn.then(() => {
          throw new Error("not started");
        }),
      ]);
      const { streamId } = args;
      expect(args.tools).toEqual([]);
      expect(args.auditContext).toMatchObject({
        executionId: streamId,
        pathId: "chat_agent_main",
      });
      const chunk = (delta: string, id = streamId) =>
        h.owner.handleBackendEvent("chat:stream-chunk", {
          streamId: id,
          block_type: "text",
          delta,
        });
      chunk("別", "other");
      chunk("甲");
      expect(replies()).toEqual([
        { windowId: sender.id, turnId: TURN_A, text: "甲" },
      ]);
      if (stop) {
        h.owner.cancel(context, { turnId: TURN_A });
        expect(abortChatStream).toHaveBeenCalledExactlyOnceWith(streamId);
      }
      chunk("乙");
      settled.resolve();
      await flush();
      expect(h.owner.slotsInUse()).toBe(1);
      h.owner.handleBackendEvent("chat:stream-done", {
        streamId,
        stop_reason: stop ?? "end_turn",
      });
      if (stop)
        await expect(turn).rejects.toThrow("MASTRA_AGENT_TURN_CANCELLED");
      else expect(completed(await turn).loopResult?.finalText).toBe("甲乙");
      chunk("遅着");
      expect(replies().map(({ text }) => text)).toEqual(
        stop ? ["甲"] : ["甲", "乙"],
      );
      expect(h.sends).toEqual([]);
      expect(h.terminalsOf().map(({ eventType }) => eventType)).toEqual([
        terminal,
      ]);
      if (terminal === "execution.succeeded") {
        const [received] = h.appended
          .flatMap(({ events }) => events)
          .filter(({ eventType }) => eventType === "response.completed");
        expect(JSON.stringify(received!.payload)).toContain("甲乙");
      }
      expect(h.owner.slotsInUse()).toBe(0);
    },
  );

  it.each([
    [
      "停止の印",
      AI_REQUEST_STOPPED_BY_USER,
      "execution.cancelled",
      /MASTRA_AGENT_TURN_CANCELLED/,
    ],
    ["別の失敗", "provider 500", "execution.failed", /^provider 500$/],
  ] as const)(
    "Agent オフの停止の後に届いた失敗も、届いた物で監査に残す：%s",
    async (_, failure, terminal, message) => {
      const settled = deferred<void>();
      const send = vi.fn(() => settled.promise);
      const h = harness({
        nativeMemoryMethods: { sendChatMessageStream: send },
      });
      const { context } = h.newContext();
      const turn = h.owner.start(context, {
        ...startRequest(TURN_A),
        agentOff: true,
      });
      turn.catch(() => undefined);
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      h.owner.cancel(context, { turnId: TURN_A });
      settled.reject(new Error(failure));
      await expect(turn).rejects.toThrow(message);
      expect(h.terminalsOf().map(({ eventType }) => eventType)).toEqual([
        terminal,
      ]);
      expect(h.owner.slotsInUse()).toBe(0);
    },
  );

  it("sends each response's text once, before its tools run, and the pieces add up to the final text", async () => {
    const h = harness({
      runTurn: driveOwnerLoop,
      responses: [
        responseWith("tool_use", "A", ["get_scene"]),
        responseWith("end_turn", "B"),
      ],
    });
    const result = completed(
      await h.owner.start(
        h.newContext().context,
        startRequest(TURN_A, { tools: ["get_scene"] }),
      ),
    );
    expect(
      progress().map(({ sequence, event }) => [sequence, event.kind]),
    ).toEqual([
      [1, "send-accepted"],
      [2, "response-text"],
      [3, "tool"],
      [4, "tool"],
      [5, "send-accepted"],
      [6, "response-text"],
    ]);
    const pieces = replies().map(({ text }) => text);
    expect(pieces).toEqual(["A", "B"]);
    expect(result.loopResult?.finalText).toBe(pieces.join(""));
  });

  it("sends only the text blocks of a response", async () => {
    const h = harness({
      responses: [
        {
          stopReason: "tool_use",
          blocks: [
            { type: "text", content: "A" },
            { type: "thinking", content: "private-thought", signature: "sig" },
            { type: "text", content: "B" },
            {
              type: "tool_use",
              id: "call-1",
              name: "get_scene",
              input: { id: "private-argument" },
            },
          ],
        },
      ],
    });
    completed(
      await h.owner.start(
        h.newContext().context,
        startRequest(TURN_A, { tools: ["get_scene"] }),
      ),
    );
    expect(replies().map(({ text }) => text)).toEqual(["A\nB"]);
    expect(JSON.stringify(progressDeliveries)).not.toMatch(
      /private-thought|private-argument/,
    );
  });

  it("sends nothing for a response without text", async () => {
    const h = harness({
      runTurn: driveOwnerLoop,
      responses: [
        responseWith("tool_use", "", ["get_scene"]),
        responseWith("end_turn", "B"),
      ],
    });
    const create = turnEvents.createMastraAgentTurnProgressSender;
    const sender = vi
      .spyOn(turnEvents, "createMastraAgentTurnProgressSender")
      .mockImplementationOnce((...args) => {
        const target = create(...args);
        return { send: vi.fn(target.send) };
      });
    try {
      const result = completed(
        await h.owner.start(
          h.newContext().context,
          startRequest(TURN_A, { tools: ["get_scene"] }),
        ),
      );
      expect(sender.mock.results[0]!.value.send).not.toHaveBeenCalledWith({
        kind: "response-text",
        text: "",
      });
      expect(replies().map(({ text }) => text)).toEqual(["B"]);
      expect(result.loopResult?.finalText).toBe("B");
    } finally {
      sender.mockRestore();
    }
  });

  it("sends no reply text after a Stop that lands during a send", async () => {
    for (const stop of [true, false]) {
      const h = harness({ native: "hold" });
      const { context } = h.newContext();
      const started = h.owner.start(context, startRequest(TURN_A));
      started.catch(() => undefined);
      await flush();
      if (stop)
        expect(h.owner.cancel(context, { turnId: TURN_A })).toMatchObject({
          found: true,
        });
      h.nativeSends[0]!.resolve(
        JSON.stringify(responseWith("end_turn", "partial")),
      );
      if (stop)
        await expect(started).rejects.toThrow(/MASTRA_AGENT_TURN_CANCELLED/);
      else
        expect(completed(await started).loopResult?.finalText).toBe("partial");
      expect(replies().map(({ text }) => text)).toEqual(
        stop ? [] : ["partial"],
      );
      expect(h.terminalsOf().map(({ eventType }) => eventType)).toEqual([
        "execution.succeeded",
      ]);
    }
  });

  it("sends no reply text after a forced abort", async () => {
    const h = harness({ native: "hold" });
    const c = h.newContext();
    const started = h.owner.start(c.context, startRequest(TURN_A));
    await flush();
    c.sender.emit("did-start-navigation", {
      isMainFrame: true,
      isSameDocument: false,
    });
    await expect(started).rejects.toThrow(/MASTRA_AGENT_TURN_ABORTED/);
    h.nativeSends[0]!.resolve(JSON.stringify(RESPONSE));
    await flush();
    expect(h.owner.slotsInUse()).toBe(0);
    expect(replies()).toEqual([]);
  });

  it.each([
    "restricted",
    "unavailable",
    "activating",
    "identity",
    "window",
  ] as const)(
    "sends no reply text once the profile closes, the window is gone or the identity is replaced, and the turn still completes: %s",
    async (change) => {
      const h = harness();
      const c = h.newContext();
      h.hooks.onAppend = (types) => {
        if (!types.includes("response.completed")) return;
        if (change === "identity") h.issued.delete(c.identity);
        else if (change === "window") c.sender.destroyed = true;
        else h.profile[change] = true;
      };
      completed(await h.owner.start(c.context, startRequest(TURN_A)));
      expect(h.types()).toContain("response.completed");
      expect(h.terminalsOf()).toHaveLength(1);
      expect(replies()).toEqual([]);
    },
  );

  it("does not resume reply text after a response it did not send", async () => {
    const h = harness({
      responses: [responseWith("end_turn", "A"), responseWith("end_turn", "B")],
      runTurn: async (input) => {
        const request = auditRequestFor(input);
        await sendPreparedRequest(input, request, 0);
        h.hooks.onAppend = null;
        h.profile.activating = false;
        await sendPreparedRequest(input, request, 1);
      },
    });
    h.hooks.onAppend = (types) => {
      if (types.includes("response.completed")) h.profile.activating = true;
    };
    const result = completed(
      await h.owner.start(h.newContext().context, startRequest(TURN_A)),
    );
    expect(result.loopResult?.finalText).toBe("AB");
    expect(replies()).toEqual([]);
  });

  it("sends no reply text when the response is not recorded", async () => {
    const h = harness();
    h.hooks.onAppend = (types) => {
      if (types.includes("response.completed")) h.appendBehavior.fail = true;
    };
    await expect(
      h.owner.start(h.newContext().context, startRequest(TURN_A)),
    ).rejects.toThrow();
    expect(h.appendBehavior.fail).toBe(true);
    expect(replies()).toEqual([]);
    const control = harness();
    completed(
      await control.owner.start(
        control.newContext().context,
        startRequest(TURN_A),
      ),
    );
    expect(replies().map(({ text }) => text)).toEqual(["ok"]);
  });

  it("stops reply text at the reply's total bound", async () => {
    const full = "A".repeat(MASTRA_AGENT_TURN_TOTAL_TEXT_UTF16_MAX);
    const h = harness({
      responses: [
        responseWith("end_turn", full),
        responseWith("end_turn", "B"),
      ],
      runTurn: async (input) => {
        const request = auditRequestFor(input);
        await sendPreparedRequest(input, request, 0);
        await sendPreparedRequest(input, request, 1);
      },
    });
    await h.owner
      .start(h.newContext().context, startRequest(TURN_A))
      .catch(() => undefined);
    expect(
      h.types().filter((type) => type === "response.completed"),
    ).toHaveLength(2);
    expect(replies()).toHaveLength(1);
    expect(replies()[0]?.text).toBe(full);
  }, 30000);

  it("completes the turn when the delivery check throws", async () => {
    const h = harness();
    const c = h.newContext();
    h.hooks.onAppend = (types) => {
      if (types.includes("response.completed"))
        c.sender.isDestroyed = () => {
          throw new Error("window unavailable");
        };
    };
    completed(await h.owner.start(c.context, startRequest(TURN_A)));
    expect(h.terminalsOf()).toHaveLength(1);
    expect(replies()).toEqual([]);
  });

  it("delivers each turn's reply text to the window that started it", async () => {
    const h = harness({ native: "hold" });
    const a = h.newContext(41);
    const b = h.newContext(42);
    const turnB = uuid();
    const first = h.owner.start(a.context, startRequest(TURN_A));
    await flush();
    const second = h.owner.start(b.context, startRequest(turnB));
    await flush();
    h.nativeSends[1]!.resolve(JSON.stringify(responseWith("end_turn", "B")));
    completed(await second);
    h.nativeSends[0]!.resolve(JSON.stringify(responseWith("end_turn", "A")));
    completed(await first);
    expect(replies()).toEqual([
      { windowId: b.sender.id, turnId: turnB, text: "B" },
      { windowId: a.sender.id, turnId: TURN_A, text: "A" },
    ]);
  });
});

describe("start: the turn's route and result", () => {
  it("差し込みの記録に Turn の会話と回を使い、送信引数には加えない", async () => {
    const injectedInputIdForDispatch = vi.fn(() => "input-7");
    const h = harness({ injectedInputIdForDispatch });
    const request = startRequest(TURN_A);
    const result = completed(
      await h.owner.start(h.newContext().context, request),
    );
    expect(injectedInputIdForDispatch).toHaveBeenCalledWith(
      TURN_A,
      result.executionId,
    );
    expect(h.appended[1].events).toMatchObject([
      { eventType: "request.dispatched" },
      {
        eventType: "request.input.injected",
        payload: {
          conversationId: request.chatSessionId,
          inputId: "input-7",
          turnId: TURN_A,
          midTurn: true,
        },
      },
    ]);
    expect(h.sends[0].args).not.toHaveProperty("inputId");
  });

  it("メモリの旗が閉じていれば通常の送信と監査だけを行う", async () => {
    const memoryCall = vi.fn(async () => {
      throw new Error("unexpected memory call");
    });
    const backend = new Proxy({} as NapiBackendLike, { get: () => memoryCall });
    const inputs: MastraAgentTurnInput[] = [];
    const h = harness({
      open: true,
      ...mastraMemoryOwnerWiring({ enabled: false, open: true, backend }),
      nativeMemoryMethods: {
        authorMemorySettingsGet: memoryCall,
        mastraMemoryAuthorizeSend: memoryCall,
        mastraMemoryAppendAuditBatch: memoryCall,
      },
      async beforeModel(input) {
        inputs.push(input);
      },
    });
    expect(h.owner.withObservationClear).toBeUndefined();
    completed(
      await h.owner.start(h.newContext().context, startRequest(TURN_A)),
    );
    expect(inputs.map((input) => input.memory)).toStrictEqual([undefined]);
    expect(memoryCall).not.toHaveBeenCalled();
    expect(h.sends).toHaveLength(1);
    expect(h.types()).toEqual([
      "execution.started",
      "request.prepared",
      "request.dispatched",
      "response.completed",
      "execution.succeeded",
    ]);
  });

  it("runs one turn: audit rows in order, the raw response and Main's execution ID come back, settings and key are resolved for the send", async () => {
    const h = harness();
    const { context, identity } = h.newContext();
    const result = completed(
      await h.owner.start(context, startRequest(TURN_A)),
    );
    expect(result.turnId).toBe(TURN_A);
    expect(result.response).toEqual(RESPONSE);
    expect(h.types()).toEqual([
      "execution.started",
      "request.prepared",
      "request.dispatched",
      "response.completed",
      "execution.succeeded",
    ]);
    // Rows are written to the issued identity's workspace, in the request's
    // project chain (the legacy route's `project:<id>`; MP-4a).
    expect(h.appended.every((call) => call.path === identity.workspaceId)).toBe(
      true,
    );
    expect(h.appended.every((call) => call.projectId === PROJECT_ID)).toBe(
      true,
    );
    // The result's execution ID is the one of the rows.
    expect(h.terminalsOf()[0]?.executionId).toBe(result.executionId);
    expect(h.sends).toHaveLength(1);
    expect(h.sends[0]?.apiKey).toBe("key-1");
    expect(h.sends[0]?.settings).toEqual({ provider: "anthropic" });
    // Native does not get the caller identity (a legacy permit); the audit context is Main's.
    expect(h.sends[0]?.args).not.toHaveProperty("callerIdentity");
    expect(h.sends[0]?.args.auditContext).toMatchObject({
      expectedWorkspacePath: WORKSPACE,
      // The send names the scope the rows were appended to: Native's dispatch
      // precondition compares the two.
      projectId: PROJECT_ID,
      pathId: "chat_agent_main",
      parentExecutionId: null,
      executionId: result.executionId,
    });
    // The message ID rides the send's arguments (as in the legacy route), not a row.
    expect(h.sends[0]?.args.chatMessageId).toBe(`message-${TURN_A}`);
    expect(JSON.stringify(h.appended)).not.toContain(`message-${TURN_A}`);
    expect(h.owner.activeTurnCount()).toBe(0);
    expect(h.owner.slotsInUse()).toBe(0);
  });

  it("writes each turn to its own project's chain, and the append and the send name the same scope", async () => {
    const h = harness();
    const { context } = h.newContext();
    const a = completed(
      await h.owner.start(
        context,
        startRequest(TURN_A, { projectId: "project-a" }),
      ),
    );
    const b = completed(
      await h.owner.start(
        context,
        startRequest(uuid(), { projectId: "project-b", currentSceneId: null }),
      ),
    );
    for (const [result, projectId] of [
      [a, "project-a"],
      [b, "project-b"],
    ] as const) {
      const rows = h.appended.filter((call) =>
        call.events.some((event) => event.executionId === result.executionId),
      );
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((call) => call.projectId === projectId)).toBe(true);
      const send = h.sends.find(
        (candidate) =>
          (candidate.args.auditContext as { executionId?: string })
            .executionId === result.executionId,
      );
      expect(send?.args.auditContext).toMatchObject({ projectId });
    }
  });

  it("refuses the unpublished default project as unsupported: no runtime load, no row, no send, no slot", async () => {
    const h = harness();
    const { context } = h.newContext();
    expect(MASTRA_TURN_FALLBACK_PROJECT_ID).toBe("default-project");
    expect(
      refusalReason(
        await h.owner.start(
          context,
          startRequest(TURN_A, {
            projectId: MASTRA_TURN_FALLBACK_PROJECT_ID,
            projectLoaded: false,
          }),
        ),
      ),
    ).toBe("unsupported");
    expect(h.loads.count).toBe(0);
    expect(h.appended).toHaveLength(0);
    expect(h.sends).toHaveLength(0);
    expect(h.owner.activeTurnCount()).toBe(0);
    expect(h.owner.slotsInUse()).toBe(0);
    // Non-default projects do not require the publication flag to be true.
    completed(
      await h.owner.start(
        context,
        startRequest(TURN_A, { projectLoaded: false }),
      ),
    );
  });

  it("admits the published default project and uses its audit chain", async () => {
    const h = harness();
    const projectId = MASTRA_TURN_FALLBACK_PROJECT_ID;
    completed(
      await h.owner.start(
        h.newContext().context,
        startRequest(TURN_A, { projectId, projectLoaded: true }),
      ),
    );
    expect(h.appended[0]).toMatchObject({ projectId });
  });

  it("the fallback literal is the renderer's FALLBACK_PROJECT_ID", () => {
    const source = readFileSync(
      new URL(
        "../../src/application/project/currentProjectAuthority.ts",
        import.meta.url,
      ),
      "utf8",
    );
    expect(
      /export const FALLBACK_PROJECT_ID = "([^"]*)"/u.exec(source)?.[1],
    ).toBe(MASTRA_TURN_FALLBACK_PROJECT_ID);
  });

  it("loads the runtime once for many turns, and a failed load is not cached (no rows; the next start tries again)", async () => {
    const h = harness({ loadFails: true });
    const { context } = h.newContext();
    await expect(h.owner.start(context, startRequest(TURN_A))).rejects.toThrow(
      /MASTRA_LOAD_FAILED/,
    );
    expect(h.appended).toHaveLength(0);
    expect(h.owner.slotsInUse()).toBe(0);
    completed(await h.owner.start(context, startRequest(uuid())));
    completed(await h.owner.start(context, startRequest(uuid())));
    expect(h.loads.count).toBe(2);
  });

  it("a closed gate loads nothing and writes nothing", async () => {
    const { approval, send } = approvalFixture();
    const h = harness({ open: false, approval });
    const { context } = h.newContext();
    expect(
      refusalReason(
        await h.owner.start(
          context,
          startRequest(TURN_A, { tools: ["delete_event"] }),
        ),
      ),
    ).toBe("gate-closed");
    expect(send).not.toHaveBeenCalled();
    expect(h.loads.count).toBe(0);
    expect(h.appended).toHaveLength(0);
  });

  it("a provider failure ends the turn with one failed terminal (no ambiguous mark), the cause's message, and no second send", async () => {
    const h = harness({ native: "hold" });
    const { context } = h.newContext();
    const started = h.owner.start(context, startRequest(TURN_A));
    started.catch(() => undefined);
    await flush();
    h.nativeSends[0]!.reject(new Error("provider 500"));
    await expect(started).rejects.toThrow("provider 500");
    expect(h.sends).toHaveLength(1);
    expect(h.types().filter((t) => t === "execution.failed")).toHaveLength(1);
    expect(h.terminalsOf()[0]?.payload).not.toHaveProperty("remoteOutcome");
    expect(h.owner.slotsInUse()).toBe(0);
  });

  it("refuses what it cannot run as it is, and does not reassemble the messages", async () => {
    const h = harness();
    const { context } = h.newContext();
    const cases: [string, Partial<MastraAgentTurnStartRequest>][] = [
      ["no system first", { messages: [{ role: "user", content: "hi" }] }],
      [
        "a later system",
        {
          messages: [
            { role: "system", content: "a" },
            { role: "user", content: "b" },
            { role: "system", content: "c" },
            { role: "user", content: "d" },
          ],
        },
      ],
      [
        "the last is not the user's",
        {
          messages: [
            { role: "system", content: "a" },
            { role: "user", content: "b" },
            { role: "assistant", content: "c" },
          ],
        },
      ],
      ["system only", { messages: [{ role: "system", content: "a" }] }],
    ];
    for (const [label, extra] of cases) {
      expect(
        refusalReason(
          await h.owner.start(context, startRequest(uuid(), extra)),
        ),
        label,
      ).toBe("unsupported");
    }
    expect(h.loads.count).toBe(0);
    expect(h.appended).toHaveLength(0);
  });

  it("refuses a sender whose identity is not one Main issued, a destroyed sender and a profile that is closed", async () => {
    const h = harness();
    const { context, identity } = h.newContext();
    h.issued.delete(identity);
    expect(
      refusalReason(await h.owner.start(context, startRequest(uuid()))),
    ).toBe("sender-refused");
    const second = h.newContext();
    second.sender.destroyed = true;
    expect(
      refusalReason(await h.owner.start(second.context, startRequest(uuid()))),
    ).toBe("sender-refused");
    const third = h.newContext();
    h.profile.restricted = true;
    expect(
      refusalReason(await h.owner.start(third.context, startRequest(uuid()))),
    ).toBe("restricted");
    expect(h.loads.count).toBe(0);
  });

  it("a workspace path that is not on the identity is not run (the audit needs it)", async () => {
    const h = harness();
    const { context, identity } = h.newContext();
    identity.workspaceId = null;
    expect(
      refusalReason(await h.owner.start(context, startRequest(uuid()))),
    ).toBe("unsupported");
  });
});

describe("監査の行の操作 ID", () => {
  const rowsOf = (h: Harness): AiAuditEventInput[] =>
    h.appended.flatMap((call) => call.events);
  const operationsOf = (rows: readonly AiAuditEventInput[]) => [
    ...new Set(rows.map((row) => row.operationId)),
  ];

  it("1 つの回で 2 回送っても、全部の行と送信の文脈の操作 ID は、その回の ID になる", async () => {
    const h = harness({
      responses: [
        responseWith("tool_use", "Earlier answer.", ["get_scene"]),
        RESPONSE as AgentWireResponse,
      ],
      runTurn: async (input) => {
        const request = auditRequestFor(input);
        await sendPreparedRequest(input, request, 0);
        input.onToolResult?.({
          toolCallId: "call-1",
          tokens: 1,
          toolName: "get_scene",
          summary: "get_scene result",
        });
        await sendPreparedRequest(input, request, 1);
      },
    });
    const { context } = h.newContext();
    completed(await h.owner.start(context, startRequest(TURN_A)));
    const rows = rowsOf(h);
    expect(rows).toHaveLength(10);
    expect(operationsOf(rows)).toEqual([TURN_A]);
    const contexts = h.sends.map(
      (send) =>
        send.args.auditContext as { operationId: string; executionId: string },
    );
    expect(contexts.map((sent) => sent.operationId)).toEqual([TURN_A, TURN_A]);
    const executions = new Set(rows.map((row) => row.executionId));
    expect(executions.size).toBe(2);
    expect(executions.has(TURN_A)).toBe(false);
    expect(new Set(contexts.map((sent) => sent.executionId))).toEqual(
      executions,
    );
  });

  it("同時に動く 2 つの回の行は、それぞれの回の ID を操作 ID に持つ", async () => {
    const h = harness({ native: "hold" });
    const { context } = h.newContext();
    const ids = [TURN_A, uuid()];
    const starts = ids.map((turnId, index) =>
      h.owner.start(
        context,
        startRequest(turnId, { chatSessionId: `s${index}` }),
      ),
    );
    await flush();
    expect(h.nativeSends).toHaveLength(2);
    h.nativeSends[1]!.resolve(JSON.stringify(RESPONSE));
    await flush();
    h.nativeSends[0]!.resolve(JSON.stringify(RESPONSE));
    const results = (await Promise.all(starts)).map((value) =>
      completed(value),
    );
    expect(results.map((result) => result.turnId)).toEqual(ids);
    for (const result of results) {
      const rows = rowsOf(h).filter(
        (row) => row.executionId === result.executionId,
      );
      expect(rows).toHaveLength(5);
      expect(operationsOf(rows)).toEqual([result.turnId]);
    }
    expect(rowsOf(h)).toHaveLength(10);
  });

  it.each<
    [
      string,
      (h: Harness, c: ReturnType<Harness["newContext"]>) => Promise<void>,
    ]
  >([
    [
      "成功",
      async (h, c) => {
        const started = h.owner.start(c.context, startRequest(TURN_A));
        await flush();
        h.nativeSends[0]!.resolve(JSON.stringify(RESPONSE));
        completed(await started);
      },
    ],
    [
      "provider の失敗",
      async (h, c) => {
        const started = h.owner.start(c.context, startRequest(TURN_A));
        started.catch(() => undefined);
        await flush();
        h.nativeSends[0]!.reject(new Error("provider 500"));
        await expect(started).rejects.toThrow("provider 500");
      },
    ],
    [
      "送信の前の停止",
      async (h, c) => {
        h.appendBehavior.hang = deferred<void>();
        const started = h.owner.start(c.context, startRequest(TURN_A));
        started.catch(() => undefined);
        await flush();
        h.owner.cancel(c.context, { turnId: TURN_A });
        h.appendBehavior.hang.resolve();
        await expect(started).rejects.toThrow(/MASTRA_AGENT_TURN_CANCELLED/);
        expect(h.sends).toHaveLength(0);
      },
    ],
    [
      "送信中の送り手の破棄",
      async (h, c) => {
        const started = h.owner.start(c.context, startRequest(TURN_A));
        started.catch(() => undefined);
        await flush();
        c.sender.emit("destroyed");
        await expect(started).rejects.toThrow(/ABORTED: sender-gone/);
        await flush();
        h.nativeSends[0]!.resolve(JSON.stringify(RESPONSE));
        await flush();
      },
    ],
  ])(
    "終わり方が違っても、終端の行の操作 ID は、その回の ID になる（%s）",
    async (_label, run) => {
      const h = harness({ native: "hold" });
      await run(h, h.newContext());
      expect(h.terminalsOf()).toHaveLength(1);
      expect(rowsOf(h).length).toBeGreaterThanOrEqual(3);
      expect(operationsOf(rowsOf(h))).toEqual([TURN_A]);
    },
  );

  it.each(["restricted", "sender-refused", "invalid", "busy"] as const)(
    "受け付けなかった回は、監査の行を書かない（%s）",
    async (reason) => {
      const h = harness({ native: "hold" });
      const c = h.newContext();
      const base = startRequest(TURN_A);
      let request = base;
      let first: Promise<unknown> | null = null;
      if (reason === "restricted") h.profile.restricted = true;
      if (reason === "sender-refused") h.issued.delete(c.identity);
      if (reason === "invalid")
        request = { ...base, route: { ...base.route, model: null } };
      if (reason === "busy") {
        first = h.owner.start(c.context, base);
        await flush();
        request = startRequest(TURN_A, { chatSessionId: "other" });
      }
      const before = rowsOf(h).length;
      expect(before).toBe(reason === "busy" ? 3 : 0);
      expect(refusalReason(await h.owner.start(c.context, request))).toBe(
        reason,
      );
      expect(rowsOf(h)).toHaveLength(before);
      if (first) {
        h.nativeSends[0]!.resolve(JSON.stringify(RESPONSE));
        completed(await first);
      }
    },
  );
});

describe("per-send payload finalization (R2-b1)", () => {
  it("sends one ordered send-accepted event per successful send", async () => {
    const h = harness({
      runTurn: async (input) => {
        const request = auditRequestFor(input);
        await sendPreparedRequest(input, request, 0);
        await sendPreparedRequest(input, request, 1);
      },
    });
    const deliveriesAtDispatchAppend: number[] = [];
    h.hooks.onAppend = (eventTypes) => {
      if (eventTypes.includes("request.dispatched")) {
        deliveriesAtDispatchAppend.push(progressDeliveries.length);
      }
    };
    const { context } = h.newContext();
    completed(await h.owner.start(context, startRequest(TURN_A)));

    expect(h.sends).toHaveLength(2);
    expect(deliveriesAtDispatchAppend).toEqual([0, 2]);
    const events = progressDeliveries.map(
      ([, , payload]) =>
        payload as {
          sequence: number;
          event: { kind: string; sendIndex?: number };
        },
    );
    expect(
      events.map(({ sequence, event }) => [
        sequence,
        event.kind,
        event.sendIndex,
      ]),
    ).toEqual([
      [1, "send-accepted", 1],
      [2, "response-text", undefined],
      [3, "send-accepted", 2],
      [4, "response-text", undefined],
    ]);
  });

  it("accepts the exact window boundary and reports one-token overflow before audit begin", async () => {
    const base = startRequest(TURN_A);
    const contextWindow =
      base.loop.fallbackSystem.length +
      JSON.stringify({ role: "user", content: "Continue." }).length +
      8 +
      32;
    const requestAtBoundary = startRequest(TURN_A, {
      route: { ...base.route, requestMaxOutputTokens: 8 },
      loop: {
        ...base.loop,
        contextWindow,
        requestMaxOutputTokens: 8,
      },
    });
    const exact = harness();
    const exactContext = exact.newContext();
    completed(await exact.owner.start(exactContext.context, requestAtBoundary));
    expect(
      (
        progressDeliveries[0]?.[2] as {
          event: { usage: { remainingTokens: number } };
        }
      ).event.usage.remainingTokens,
    ).toBe(0);

    progressDeliveries.length = 0;
    const over = harness();
    const overContext = over.newContext();
    const result = await over.owner.start(
      overContext.context,
      startRequest(TURN_A, {
        route: { ...base.route, requestMaxOutputTokens: 8 },
        loop: {
          ...base.loop,
          contextWindow,
          requestMaxOutputTokens: 8,
        },
        messages: [
          { role: "system", content: "You write." },
          { role: "user", content: "Continued." },
        ],
      }),
    );
    expect(result.status).toBe("context-window-exceeded");
    if (result.status !== "context-window-exceeded")
      throw new Error("expected overflow");
    expect(result.overflowTokens).toBe(1);
    expect(over.appended).toHaveLength(0);
    expect(over.sends).toHaveLength(0);
    const overflowEvents = progressDeliveries.map(
      ([, , payload]) =>
        payload as { event: { kind: string; overflowTokens?: number } },
    );
    expect(overflowEvents).toHaveLength(1);
    expect(overflowEvents[0]?.event).toMatchObject({
      kind: "context-overflow",
      overflowTokens: 1,
    });
    // 回を 2 本通すので、遅い Windows の CI では既定の 5 秒を超える。
  }, 20_000);

  it("reflects a cache budget downgrade in the request before audit begin", async () => {
    const base = startRequest(TURN_A);
    const h = harness();
    const { context } = h.newContext();
    completed(
      await h.owner.start(
        context,
        startRequest(TURN_A, {
          route: { ...base.route, requestMaxOutputTokens: 8 },
          loop: {
            ...base.loop,
            contextWindow: 87,
            requestMaxOutputTokens: 8,
          },
          systemCacheSegments: ["x".repeat(40)],
          systemVolatileTail: "tail",
        }),
      ),
    );
    expect(h.sends[0]?.args.messages[0]).toEqual({
      role: "system",
      content: "You write.",
    });
    expect(h.sends[0]?.args.systemCacheSegments).toBeNull();
    expect(h.sends[0]?.args.systemVolatileTail).toBeNull();
    expect(
      (
        progressDeliveries[0]?.[2] as {
          event: { cacheDowngradeReason: string | null };
        }
      ).event.cacheDowngradeReason,
    ).toBe("budget");
  });

  it("returns one overflow terminal after the prior send, with no audit row for the overflowing send", async () => {
    const base = startRequest(TURN_A);
    const h = harness({
      responses: [responseWith("tool_use", "Earlier answer.", ["get_scene"])],
      runTurn: async (input) => {
        const request = auditRequestFor(input);
        await sendPreparedRequest(input, request, 0);
        input.onToolResult?.({
          toolCallId: "call-1",
          tokens: 1,
          toolName: "get_scene",
          summary: "get_scene result",
        });
        await sendPreparedRequest(
          input,
          {
            ...request,
            messages: [
              ...request.messages,
              { role: "assistant", content: "Earlier answer." },
              { role: "user", content: "x".repeat(100) },
            ],
          },
          1,
        );
      },
    });
    const { context } = h.newContext();
    const result = await h.owner.start(
      context,
      startRequest(TURN_A, {
        route: { ...base.route, requestMaxOutputTokens: 8 },
        loop: {
          ...base.loop,
          contextWindow: 128,
          requestMaxOutputTokens: 8,
        },
        systemCacheSegments: ["a", "b", "c", "d", "e"],
      }),
    );

    expect(result.status).toBe("context-window-exceeded");
    if (result.status !== "context-window-exceeded")
      throw new Error("expected overflow");
    expect(result.overflowTokens).toBeGreaterThan(0);
    expect(h.sends).toHaveLength(1);
    expect(
      h.types().filter((type) => type === "request.prepared"),
    ).toHaveLength(1);
    expect(
      h.types().filter((type) => type === "execution.succeeded"),
    ).toHaveLength(1);
    const events = progressDeliveries.map(
      ([, , payload]) =>
        payload as {
          sequence: number;
          event: {
            kind: string;
            sendIndex?: number;
            cacheDowngradeReason?: string | null;
          };
        },
    );
    expect(events).toHaveLength(3);
    expect(events.map(({ event }) => event.kind)).toEqual([
      "send-accepted",
      "response-text",
      "context-overflow",
    ]);
    expect(events[0]?.event).toMatchObject({
      sendIndex: 1,
      cacheDowngradeReason: "too-many-blocks",
    });
    expect(events[2]?.event).toMatchObject({
      cacheDowngradeReason: "too-many-blocks",
    });
  });

  function providerHarness() {
    const { recorder, runRecording } = recording();
    const stream = vi.fn(async (args: unknown) => {
      h.owner.handleBackendEvent("chat:stream-done", {
        streamId: (args as { streamId: string }).streamId,
        stop_reason: "end_turn",
      });
    });
    const h = harness({
      runRecording,
      nativeMemoryMethods: {
        abortChatStream: async () => true,
        sendChatMessageStream: stream,
      },
    });
    return { ...h, recorder, stream };
  }

  async function expectInvalidProvider(request: MastraAgentTurnStartRequest) {
    const h = providerHarness();
    expect(
      refusalReason(await h.owner.start(h.newContext().context, request)),
    ).toBe("invalid");
    expect(h.loads.count).toBe(0);
    expect(h.recorder.start).not.toHaveBeenCalled();
    expect(h.appended).toHaveLength(0);
    expect(h.sends).toHaveLength(0);
    expect(h.stream).not.toHaveBeenCalled();
  }

  it.each([
    ["unknown-provider", null],
    ["ai-novelist", null],
    ["ai-novelist", "legacy"],
    ["ai-novelist", "v2"],
  ])(
    "native でも対象外の %s / %s は起動前に断る",
    async (provider, apiVariant) => {
      const request = startRequest(TURN_A);
      Object.assign(request.route, {
        provider,
        apiVariant,
        resolvedToolProtocol: "native",
      });
      await expectInvalidProvider(request);
    },
  );

  describe.each(["ollama", "openai-compatible", "sakana", "ai-novelist"])(
    "%s の開始条件",
    (provider) => {
      it.each([
        ["Agent オフ", true, { resolvedToolProtocol: "native" }],
        ["Hermes", undefined, { resolvedToolProtocol: "hermes" }],
        ["プロトコル省略", undefined, {}],
      ] as const)("%s は起動前に断る", async (_, agentOff, protocol) => {
        const request = startRequest(TURN_A, { agentOff });
        Object.assign(request.route, {
          provider,
          apiVariant: provider === "ai-novelist" ? "v1" : null,
          ...protocol,
        });
        await expectInvalidProvider(request);
      });
    },
  );

  it.each(["anthropic", "openai", "openrouter"] as const)(
    "Agent オフでも %s は記録を開始してチャットで送る",
    async (provider) => {
      const h = providerHarness();
      const request = startRequest(TURN_A, { agentOff: true });
      completed(
        await h.owner.start(h.newContext().context, {
          ...request,
          route: { ...request.route, provider },
        }),
      );
      expect(h.recorder.start).toHaveBeenCalledOnce();
      expect(h.stream).toHaveBeenCalledOnce();
      expect(h.stream.mock.calls[0]![0]).toMatchObject({ provider });
      expect(h.sends).toHaveLength(0);
    },
  );

  it("refuses an unresolved model as invalid and refuses absent or unready tokenizers as unsupported", async () => {
    const model = harness();
    const modelContext = model.newContext();
    const base = startRequest(TURN_A);
    expect(
      refusalReason(
        await model.owner.start(modelContext.context, {
          ...base,
          route: { ...base.route, model: null },
        }),
      ),
    ).toBe("invalid");
    expect(
      refusalReason(
        await model.owner.start(
          modelContext.context,
          startRequest(uuid(), {
            route: { ...base.route, model: "" },
          }),
        ),
      ),
    ).toBe("invalid");
    expect(model.loads.count).toBe(0);

    const absent = harness({ tokenizer: undefined });
    const absentContext = absent.newContext();
    expect(
      refusalReason(
        await absent.owner.start(absentContext.context, startRequest(TURN_A)),
      ),
    ).toBe("unsupported");
    expect(absent.loads.count).toBe(0);

    const ensureReady = vi.fn(() =>
      Promise.reject(new Error("tokenizer unavailable")),
    );
    const unready = harness({
      tokenizer: {
        kind: "test-per-code-point",
        ensureReady,
        countTokens: (text) => Array.from(text).length,
      },
    });
    const unreadyContext = unready.newContext();
    expect(
      refusalReason(
        await unready.owner.start(unreadyContext.context, startRequest(TURN_A)),
      ),
    ).toBe("unsupported");
    expect(ensureReady).toHaveBeenCalledOnce();
    expect(unready.loads.count).toBe(0);
    expect(unready.appended).toHaveLength(0);
    expect(unready.owner.slotsInUse()).toBe(0);
  });
});

describe("turn owner payload and tokenizer guards", () => {
  it("refuses a system mismatch without reserving the turn, then accepts the corrected request", async () => {
    const h = harness();
    const { context } = h.newContext();
    const valid = startRequest(TURN_A);
    expect(
      refusalReason(
        await h.owner.start(context, {
          ...valid,
          loop: { ...valid.loop, fallbackSystem: "not sent" },
        }),
      ),
    ).toBe("invalid");
    expect(h.appended).toHaveLength(0);
    expect(h.owner.slotsInUse()).toBe(0);

    completed(await h.owner.start(context, valid));
    expect(h.owner.slotsInUse()).toBe(0);
    expect(h.sends).toHaveLength(1);
  });

  it("finds a cancel while tokenizer readiness is pending and writes no audit row", async () => {
    const ready = deferred<void>();
    const h = harness({
      tokenizer: {
        ...createPerCodePointTokenizer(),
        ensureReady: () => ready.promise,
      },
    });
    const { context } = h.newContext();
    const started = h.owner.start(context, startRequest(TURN_A));
    started.catch(() => undefined);
    await flush();

    expect(h.owner.cancel(context, { turnId: TURN_A })).toMatchObject({
      status: "ok",
      found: true,
    });
    expect(h.owner.slotsInUse()).toBe(1);
    ready.resolve();
    await expect(started).rejects.toThrow(/MASTRA_AGENT_TURN_CANCELLED/);
    expect(h.appended).toHaveLength(0);
    expect(h.sends).toHaveLength(0);
    expect(h.owner.slotsInUse()).toBe(0);
  });

  it("aborts a sender destroyed during tokenizer readiness without writing an audit row", async () => {
    const ready = deferred<void>();
    const h = harness({
      tokenizer: {
        ...createPerCodePointTokenizer(),
        ensureReady: () => ready.promise,
      },
    });
    const c = h.newContext();
    const started = h.owner.start(c.context, startRequest(TURN_A));
    const outcome = started.then(
      () => "resolved",
      (error: Error) => error.message,
    );
    await flush();
    c.sender.emit("destroyed");
    await flush();
    try {
      expect(
        await Promise.race([outcome, Promise.resolve("still waiting")]),
      ).toMatch(/MASTRA_AGENT_TURN_ABORTED: sender-gone/);
    } finally {
      ready.resolve();
    }
    expect(h.appended).toHaveLength(0);
    expect(h.sends).toHaveLength(0);
    expect(h.owner.slotsInUse()).toBe(0);
  });

  it("lets user stop win when prepareSend detects a context overflow", async () => {
    const cancellation: { run?: () => void; result?: unknown } = {};
    let cancelled = false;
    const h = harness({
      tokenizer: {
        ...createPerCodePointTokenizer(),
        countTokens(text: string) {
          if (!cancelled && text.includes("x".repeat(50))) {
            cancelled = true;
            cancellation.run?.();
          }
          return Array.from(text).length;
        },
      },
    });
    const { context } = h.newContext();
    cancellation.run = () => {
      cancellation.result = h.owner.cancel(context, { turnId: TURN_A });
    };
    const base = startRequest(TURN_A);
    const started = h.owner.start(
      context,
      startRequest(TURN_A, {
        messages: [
          { role: "system", content: "You write." },
          { role: "user", content: "x".repeat(100) },
        ],
        loop: {
          ...base.loop,
          contextWindow: 128,
          requestMaxOutputTokens: 8,
        },
      }),
    );
    await expect(started).rejects.toThrow(/MASTRA_AGENT_TURN_CANCELLED/);
    expect(cancellation.result).toMatchObject({ status: "ok", found: true });
    expect(h.appended).toHaveLength(0);
    expect(
      progressDeliveries.some(
        ([, , payload]) =>
          (payload as { event?: { kind?: string } }).event?.kind ===
          "context-overflow",
      ),
    ).toBe(false);
    expect(h.owner.slotsInUse()).toBe(0);
  });

  it("returns a stopped aggregate when Stop races a later context overflow", async () => {
    const cancellation: { run?: () => void; result?: unknown } = {};
    let cancelled = false;
    const h = harness({
      responses: [responseWith("tool_use", "Earlier answer.", ["get_scene"])],
      tokenizer: {
        ...createPerCodePointTokenizer(),
        countTokens(text: string) {
          if (!cancelled && text.includes("x".repeat(50))) {
            cancelled = true;
            cancellation.run?.();
          }
          return Array.from(text).length;
        },
      },
      runTurn: async (input) => {
        const first = await sendPreparedRequest(
          input,
          auditRequestFor(input),
          0,
        );
        const firstToolUse = first.response.blocks.find(
          (block) => block.type === "tool_use",
        );
        if (!firstToolUse) throw new Error("get_scene tool use missing");
        input.onToolResult?.({
          toolCallId: firstToolUse.id,
          tokens: 1,
          toolName: "get_scene",
          summary: "get_scene result",
        });
        await sendPreparedRequest(
          input,
          auditRequestFor(input, [
            ...input.messages,
            { role: "assistant", content: textOf(first.response) },
            {
              role: "tool_result",
              toolUseId: firstToolUse.id,
              content: "result",
            },
            { role: "user", content: "x".repeat(100) },
          ]),
          1,
        );
      },
    });
    const { context } = h.newContext();
    cancellation.run = () => {
      cancellation.result = h.owner.cancel(context, { turnId: TURN_A });
    };
    const base = startRequest(TURN_A);
    const result = completed(
      await h.owner.start(
        context,
        startRequest(TURN_A, {
          messages: [
            { role: "system", content: "You write." },
            { role: "user", content: "Continue." },
          ],
          route: { ...base.route, requestMaxOutputTokens: 8 },
          loop: {
            ...base.loop,
            contextWindow: 128,
            requestMaxOutputTokens: 8,
          },
        }),
      ),
    );

    expect(cancellation.result).toMatchObject({ status: "ok", found: true });
    expect(result.loopResult).toMatchObject({
      stoppedReason: "aborted",
      finalText: "Earlier answer.",
      usage: { totalTokens: 1 },
      toolCallRecords: [{ name: "get_scene" }],
    });
    expect(h.sends).toHaveLength(1);
    expect(h.types()).toEqual([
      "execution.started",
      "request.prepared",
      "request.dispatched",
      "response.completed",
      "execution.succeeded",
    ]);
    const events = progressDeliveries.map(
      ([, , payload]) =>
        payload as { event: { kind: string; reason?: string } },
    );
    expect(events.map(({ event }) => event.kind)).toEqual([
      "send-accepted",
      "response-text",
      "stopped",
    ]);
    expect(events.at(-1)?.event.reason).toBe("user-stop");
    expect(
      events.filter(({ event }) => event.kind === "context-overflow"),
    ).toHaveLength(0);
    expect(h.terminalsOf()).toHaveLength(1);
  });

  it("uses a tokenizer method with its receiver intact", async () => {
    const tokenizer = {
      kind: "test-per-code-point" as const,
      table: new Map<string, number>(),
      ensureReady: () => Promise.resolve(),
      countTokens(text: string) {
        return this.table.get(text) ?? Array.from(text).length;
      },
    };
    const h = harness({ tokenizer });
    const { context } = h.newContext();

    completed(await h.owner.start(context, startRequest(TURN_A)));
    expect(h.sends).toHaveLength(1);
  });

  it("refuses an unknown tool name directly without throwing or reserving a slot", async () => {
    const h = harness();
    const { context } = h.newContext();

    expect(
      refusalReason(
        await h.owner.start(
          context,
          startRequest(TURN_A, { tools: ["not_a_tool"] as never }),
        ),
      ),
    ).toBe("invalid");
    expect(h.appended).toHaveLength(0);
    expect(h.owner.slotsInUse()).toBe(0);
  });
});

describe("M4 read bindings (T-b)", () => {
  it("refuses a failed read-bindings load before runtime or audit, then retries on the next turn", async () => {
    let failuresLeft = 1;
    const h = harness({
      loadReadBindings: async () => {
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          throw new Error("read bindings unavailable");
        }
        return import("./mastraTurnReadBindings.js");
      },
    });
    const { context } = h.newContext();
    expect(
      refusalReason(
        await h.owner.start(
          context,
          startRequest(TURN_A, { tools: ["get_scene"] }),
        ),
      ),
    ).toBe("unsupported");
    expect(h.appended).toEqual([]);
    expect(h.loads.count).toBe(0);

    completed(
      await h.owner.start(
        context,
        startRequest(uuid(), { tools: ["get_scene"] }),
      ),
    );
    expect(h.readBindingLoads.count).toBe(2);
    expect(h.loads.count).toBe(1);
  });

  it("shares one successful loader call across tool turns", async () => {
    const h = harness();
    const { context } = h.newContext();
    completed(
      await h.owner.start(
        context,
        startRequest(TURN_A, { tools: ["get_scene"] }),
      ),
    );
    completed(
      await h.owner.start(
        context,
        startRequest(uuid(), { tools: ["list_chapters"] }),
      ),
    );
    expect(h.readBindingLoads.count).toBe(1);
  });

  it("passes a quarter of the loop budget, at least 1, as the tool-result cap", async () => {
    const real = await import("./mastraTurnReadBindings.js");
    const caps: number[] = [];
    const h = harness({
      loadReadBindings: async () => ({
        ...real,
        createTurnReadBindings: (input) => {
          caps.push(input.resultTokenCap);
          return real.createTurnReadBindings(input);
        },
      }),
    });
    const { context } = h.newContext();
    for (const tokenBudget of [2000, 2007, 1]) {
      const turnId = uuid();
      await h.owner.start(
        context,
        startRequest(turnId, {
          tools: ["get_scene"],
          loop: { ...startRequest(turnId).loop, tokenBudget },
        }),
      );
    }
    expect(caps).toEqual([500, 501, 1]);
  });

  it("does not start when the loader is absent", async () => {
    const h = harness({ loadReadBindings: null });
    const { context } = h.newContext();
    expect(
      refusalReason(
        await h.owner.start(
          context,
          startRequest(TURN_A, { tools: ["get_scene"] }),
        ),
      ),
    ).toBe("unsupported");
    expect(h.readBindingLoads.count).toBe(0);
    expect(h.loads.count).toBe(0);
    expect(h.appended).toEqual([]);
  });

  it("checks user Stop after the read-bindings loader settles", async () => {
    const module = deferred<typeof import("./mastraTurnReadBindings.js")>();
    const h = harness({ loadReadBindings: () => module.promise });
    const { context } = h.newContext();
    const started = h.owner.start(
      context,
      startRequest(TURN_A, { tools: ["get_scene"] }),
    );
    await flush();
    expect(h.owner.cancel(context, { turnId: TURN_A })).toMatchObject({
      status: "ok",
      found: true,
    });
    module.resolve(await import("./mastraTurnReadBindings.js"));
    await expect(started).rejects.toThrow(/MASTRA_AGENT_TURN_CANCELLED/);
    expect(h.loads.count).toBe(0);
    expect(h.appended).toEqual([]);
    expect(h.owner.slotsInUse()).toBe(0);
  });

  it("forced-aborts while the read-bindings loader is pending without writing audit rows", async () => {
    const module = deferred<typeof import("./mastraTurnReadBindings.js")>();
    const h = harness({ loadReadBindings: () => module.promise });
    const { context, sender } = h.newContext();
    const started = h.owner.start(
      context,
      startRequest(TURN_A, { tools: ["get_scene"] }),
    );
    const outcome = started.then(
      () => "resolved",
      (error: Error) => error.message,
    );
    await flush();
    sender.emit("destroyed");
    await flush();
    expect(
      await Promise.race([outcome, Promise.resolve("still waiting")]),
    ).toMatch(/MASTRA_AGENT_TURN_ABORTED: sender-gone/);
    module.resolve(await import("./mastraTurnReadBindings.js"));
    await flush();
    expect(h.loads.count).toBe(0);
    expect(h.appended).toEqual([]);
    expect(h.owner.slotsInUse()).toBe(0);
  });

  it("runs only selected shared-core tools through the Main adapters, preserves legacy result text and records, and reports batch counters", async () => {
    const title = `Scene ${"x".repeat(180)}`;
    const chapterContent = [
      {
        id: "scene-1",
        parentId: null,
        nodeType: "scene",
        title,
        status: "outline",
      },
    ];
    const chapterText = JSON.stringify(chapterContent);
    const tokenBudget = 400;
    const truncatedChapterText = `${chapterText.slice(0, 100)}...[truncated: 元 ${chapterText.length} tokens]`;
    const responses: AgentWireResponse[] = [
      {
        blocks: [
          { type: "text", content: "Reading." },
          {
            type: "tool_use",
            id: "tool-call-scene",
            name: "get_scene",
            input: {},
          },
          {
            type: "tool_use",
            id: "tool-call-chapters",
            name: "list_chapters",
            input: {},
          },
        ],
        stopReason: "tool_use",
        inputTokens: 5,
        outputTokens: 2,
        cost: 0.1,
      },
      {
        blocks: [{ type: "text", content: "Done." }],
        stopReason: "end_turn",
        inputTokens: 7,
        outputTokens: 3,
        cost: 0.2,
      },
    ];
    const h = harness({
      responses,
      runTurn: async (input) => {
        expect(input.bindings?.map(({ name }) => name)).toEqual([
          "get_scene",
          "list_chapters",
        ]);
        return driveCoreReadOwnerLoop(input);
      },
      readDbExecute: mainReadFixture(title),
    });
    const { context } = h.newContext();
    const result = completed(
      await h.owner.start(
        context,
        startRequest(TURN_A, {
          tools: ["get_scene", "list_chapters"],
          loop: { ...startRequest(TURN_A).loop, tokenBudget },
        }),
      ),
    );
    const ownerLoop = result.loopResult;
    expect(ownerLoop).toBeDefined();
    expect(ownerLoop?.stoppedReason).toBe("completed");
    expect(ownerLoop?.finalText).toBe("Reading.Done.");
    expect(ownerLoop?.toolCallRecords).toEqual([
      {
        name: "get_scene",
        params: {},
        resultSummary: "No id provided",
        tokensUsed: 0,
      },
      {
        name: "list_chapters",
        params: {},
        resultSummary: "1 nodes (parts/chapters/scenes)",
        tokensUsed: truncatedChapterText.length,
      },
    ]);
    expect(ownerLoop?.usage).toEqual({
      totalTokens: truncatedChapterText.length,
      tokensIn: 12,
      tokensOut: 5,
      cost: 0.1 + 0.2,
    });
    // 開始時・各呼出しの木と作品モード、list_chapters 本体の読み。
    expect(
      h.dbQueries.filter(({ sql }) => sql !== CHAT_POLICY_SQL),
    ).toHaveLength(7);
    expect(
      h.dbQueries.filter(({ sql }) => sql === CHAT_POLICY_SQL),
    ).toHaveLength(2);
    expect(h.sends).toHaveLength(2);
    expect(h.sends[0]?.args.tools?.map(({ name }) => name)).toEqual([
      "get_scene",
      "list_chapters",
    ]);
    const toolResults = h.sends[1]?.args.messages.filter(
      (message) => message.role === "tool_result",
    );
    expect(toolResults?.map(({ content }) => content)).toEqual([
      "No id provided",
      truncatedChapterText,
    ]);
    const events = progressDeliveries.map(
      ([, , payload]) => payload as { event: Record<string, unknown> },
    );
    expect(
      events.map(({ event }) => event).filter((event) => event.kind === "tool"),
    ).toEqual([
      {
        kind: "tool",
        phase: "started",
        toolCallId: "tool-call-scene",
        toolName: "get_scene",
        totalCalls: 2,
        maxCalls: 10,
        tokensUsed: 0,
        tokenBudget,
      },
      {
        kind: "tool",
        phase: "finished",
        toolCallId: "tool-call-scene",
        toolName: "get_scene",
        totalCalls: 2,
        maxCalls: 10,
        tokensUsed: 0,
        tokenBudget,
      },
      {
        kind: "tool",
        phase: "started",
        toolCallId: "tool-call-chapters",
        toolName: "list_chapters",
        totalCalls: 2,
        maxCalls: 10,
        tokensUsed: 0,
        tokenBudget,
      },
      {
        kind: "tool",
        phase: "finished",
        toolCallId: "tool-call-chapters",
        toolName: "list_chapters",
        totalCalls: 2,
        maxCalls: 10,
        tokensUsed: truncatedChapterText.length,
        tokenBudget,
      },
    ]);

    const legacy = await runLegacyLoop({
      responses,
      tokenBudget,
      maxToolCalls: 10,
      maxUserQuestions: 8,
      executeTool: async (name, toolCallId, params) => ({
        name,
        toolCallId,
        params,
        content: name === "list_chapters" ? chapterContent : null,
        summary:
          name === "list_chapters"
            ? "1 nodes (parts/chapters/scenes)"
            : "No id provided",
        tokensUsed: name === "list_chapters" ? chapterText.length : 0,
      }),
    });
    expect(ownerLoop?.stoppedReason).toBe(legacy.result.stoppedReason);
    expect(ownerLoop?.toolCallRecords).toEqual(legacy.result.toolCallRecords);
    expect(ownerLoop?.usage).toEqual({
      totalTokens: legacy.result.toolCallRecords.reduce(
        (total, record) => total + record.tokensUsed,
        0,
      ),
      tokensIn: legacy.result.tokensIn,
      tokensOut: legacy.result.tokensOut,
      cost: legacy.result.cost,
    });
    expect(ownerLoop?.finalText).toBe(legacy.textChunks.join(""));
    expect(
      h.sends.map(({ args }) =>
        args.messages.filter((message) => message.role !== "system"),
      ),
    ).toEqual(legacy.sentMessages);
  });

  it("窓を超える時は結果を短くし、道具を閉じて答えさせる", async () => {
    const read = (id: string) => ({
      type: "tool_use" as const,
      id,
      name: "list_chapters",
      input: {},
    });
    /** 道具を 3 件まとめて 2 回呼ぶ相手。3 回目に答える。 */
    const run = async (contextWindow: number) => {
      progressDeliveries.length = 0;
      let declared: boolean | undefined;
      const counted: string[] = [];
      const h = harness({
        responses: [
          ...["a", "b"].map((step) => ({
            blocks: [1, 2, 3].map((n) => read(`${step}-${n}`)),
            stopReason: "tool_use",
          })),
          {
            blocks: [{ type: "text", content: "Done." }],
            stopReason: "end_turn",
          },
        ],
        runTurn: async (input) => {
          await driveCoreReadOwnerLoop(input, true);
          declared = input.isToolDeclared?.("list_chapters");
        },
        readDbExecute: mainReadFixture("x".repeat(500)),
        tokenizer: {
          ...createPerCodePointTokenizer(),
          countTokens(text: string) {
            counted.push(text);
            return Array.from(text).length;
          },
        },
      });
      const request = startRequest(TURN_A, { tools: ["list_chapters"] });
      const result = completed(
        await h.owner.start(h.newContext().context, {
          ...request,
          loop: { ...request.loop, contextWindow, tokenBudget: 100_000 },
        }),
      );
      const sizes = progressDeliveries.flatMap(([, , payload]) => {
        const { usage } = (
          payload as { event: { usage?: { reservedTotalTokens?: number } } }
        ).event;
        return usage?.reservedTotalTokens ?? [];
      });
      const instructions = counted.filter(
        (text) => text === request.loop.fallbackSystem,
      );
      return {
        h,
        loop: result.loopResult!,
        sizes,
        declared,
        counts: instructions.length,
      };
    };
    const whole = await run(1_000_000);
    expect(whole.loop.stoppedReason).toBe("completed");
    expect(whole.declared).toBe(true);
    expect(whole.counts).toBeGreaterThan(0);
    const needed = whole.sizes[2]!;
    const messagesOf = ({ h }: typeof whole) => h.sends[2]!.args.messages;

    const fits = await run(needed);
    expect(fits.loop.stoppedReason).toBe("completed");
    expect(messagesOf(fits)).toEqual(messagesOf(whole));

    for (const missing of [1, 1_500]) {
      const cut = await run(needed - missing);
      expect(cut.loop.stoppedReason).toBe("limit_tokens");
      expect(cut.declared).toBe(false);
      // 数え直しでも、変わらない行は 1 回の送信につき 1 回だけ数える。
      expect(cut.counts).toBe(whole.counts);
      expect(cut.loop.toolCallRecords).toHaveLength(6);
      expect(cut.sizes[2]).toBeLessThanOrEqual(needed - missing);
      expect(messagesOf(cut).at(-1)).toMatchObject({
        role: "user",
        content: "tokens",
      });
      expect(messagesOf(cut)).toHaveLength(messagesOf(whole).length + 1);
      expect(JSON.stringify(messagesOf(cut))).toContain("[truncated: ");
    }
  });

  it("前の回の結果で窓を超える時は、最初の送信では短くするだけで、次の送信で道具を閉じる", async () => {
    const sent: AgentAuditRequest[] = [];
    const declared: (boolean | undefined)[] = [];
    const h = harness({
      runTurn: async (input) => {
        const request = auditRequestFor(input, [
          { role: "user", content: "First." },
          {
            role: "assistant",
            content: "",
            toolUses: [{ id: "old", name: "list_chapters", input: {} }],
          },
          {
            role: "tool_result",
            toolUseId: "old",
            content: "x".repeat(20_000),
            isError: false,
          },
          { role: "assistant", content: "Earlier." },
          ...input.messages,
        ]);
        for (const sendIndex of [0, 1]) {
          const { prepared } = await sendPreparedRequest(
            input,
            request,
            sendIndex,
          );
          sent.push(prepared);
          declared.push(input.isToolDeclared?.("list_chapters"));
        }
      },
      readDbExecute: mainReadFixture("x"),
    });
    const request = startRequest(TURN_A, { tools: ["list_chapters"] });
    const result = completed(
      await h.owner.start(h.newContext().context, request),
    );
    expect(result.loopResult?.stoppedReason).toBe("limit_tokens");
    expect(declared).toEqual([true, false]);
    for (const { messages } of sent)
      expect(
        messages.find(({ role }) => role === "tool_result")?.content,
      ).toContain("[truncated: ");
    expect(sent[0]!.messages.at(-1)).toEqual(request.messages.at(-1));
    expect(sent[1]!.messages.at(-1)).toMatchObject({
      role: "user",
      content: "tokens",
    });
  });

  it("keeps selected binding order when UI and read tools are interleaved", async () => {
    const tools = ["run_app_command", "get_scene"] as const;
    const h = harness({
      runTurn: async (input) => {
        expect(input.bindings?.map(({ name }) => name)).toEqual(tools);
        await sendPreparedRequest(input, auditRequestFor(input), 0);
      },
    });
    const { context } = h.newContext();
    await h.owner.start(context, startRequest(TURN_A, { tools }));
  });

  it("passes null, array, string, and number tool inputs through like the legacy executor", async () => {
    // The renderer's legacy dispatcher invokes this shared executor without input normalization.
    const legacyGetScene = createReadExecutors({
      getDb: () => {
        throw new Error("unexpected DB read for an empty id");
      },
      getTreeState: () => ({
        projectId: PROJECT_ID,
        nodes: [],
        activeSceneId: "scene-1",
      }),
      countTokens: (text: string) => text.length,
    } as unknown as CoreReadContext).get_scene;
    const { bindings } = await bindReads(["get_scene"], async () =>
      readAnswer(),
    );
    const mainGetScene = bindings[0]!;
    for (const params of [null, [], "raw", 7]) {
      const [main, legacy] = await Promise.allSettled([
        mainGetScene.execute(params, {
          toolCallId: "input-shape",
          signal: new AbortController().signal,
        }),
        legacyGetScene(params as never),
      ]);
      expect(main.status).toBe(legacy.status);
      if (main.status === "fulfilled" && legacy.status === "fulfilled") {
        expect(main.value).toEqual({
          text:
            legacy.value.content == null
              ? legacy.value.summary || "No result (not found)."
              : JSON.stringify(legacy.value.content),
          tokensUsed: legacy.value.tokensUsed,
          summary: legacy.value.summary,
        });
      } else if (main.status === "rejected" && legacy.status === "rejected") {
        expect((main.reason as Error).message).toBe(
          (legacy.reason as Error).message,
        );
      }
    }
  });

  it("does not let a non-object get_codex_entry input throw in the injected-entry shortcut", async () => {
    const h = harness({
      responses: [
        {
          blocks: [
            {
              type: "tool_use",
              id: "injected-null",
              name: "get_codex_entry",
              input: null as unknown as Record<string, unknown>,
            },
          ],
          stopReason: "tool_use",
        },
        {
          blocks: [{ type: "text", content: "Done." }],
          stopReason: "end_turn",
        },
      ],
      runTurn: driveCoreReadOwnerLoop,
    });
    const { context } = h.newContext();
    const result = completed(
      await h.owner.start(
        context,
        startRequest(TURN_A, {
          fullyInjectedIds: ["injected-entry"],
          tools: ["get_codex_entry"],
        }),
      ),
    );

    expect(result.loopResult?.stoppedReason).toBe("completed");
    expect(h.sends[1]?.args.messages).toContainEqual({
      role: "tool_result",
      toolUseId: "injected-null",
      content: "No id provided",
      isError: false,
    });
  });

  it("drops a read result when user Stop arrives after execution without recording or finishing it", async () => {
    let stop = (): void => undefined;
    let executions = 0;
    const h = harness({
      responses: [
        {
          blocks: [
            {
              type: "tool_use",
              id: "stop-after-read",
              name: "get_scene",
              input: {},
            },
          ],
          stopReason: "tool_use",
        },
      ],
      readDbExecute: mainReadFixture("Scene"),
      runTurn: async (input) => {
        const bindings = input.bindings?.map((binding) =>
          binding.name === "get_scene"
            ? {
                ...binding,
                async execute(
                  args: unknown,
                  ctx: {
                    toolCallId: string;
                    signal: AbortSignal;
                  },
                ) {
                  executions += 1;
                  const result = await binding.execute(args, ctx);
                  stop();
                  return result;
                },
              }
            : binding,
        );
        await driveCoreReadOwnerLoop({ ...input, bindings });
      },
    });
    const { context } = h.newContext();
    stop = () => h.owner.cancel(context, { turnId: TURN_A } as never);

    const result = completed(
      await h.owner.start(
        context,
        startRequest(TURN_A, { tools: ["get_scene"] }),
      ),
    );
    const toolEvents = progressDeliveries
      .map(
        ([, , payload]) =>
          (payload as { event: Record<string, unknown> }).event,
      )
      .filter((event) => event.kind === "tool");

    expect(executions).toBe(1);
    expect(result.loopResult).toMatchObject({
      stoppedReason: "aborted",
      toolCallRecords: [],
      usage: { totalTokens: 0 },
    });
    expect(toolEvents.map(({ phase }) => phase)).toEqual(["started"]);
    expect(h.sends).toHaveLength(1);
    expect(JSON.stringify(h.sends)).not.toContain(
      "Tool execution skipped because the turn stopped.",
    );
  });

  it("ends the turn on the first tool_use response after the limit without executing tools", async () => {
    const responses: AgentWireResponse[] = [
      {
        blocks: [
          { type: "tool_use", id: "first-call", name: "get_scene", input: {} },
        ],
        stopReason: "tool_use",
      },
      {
        blocks: [
          {
            type: "tool_use",
            id: "after-limit-call",
            name: "get_scene",
            input: {},
          },
          {
            type: "tool_use",
            id: "after-limit-search",
            name: "search_events",
            input: {},
          },
        ],
        stopReason: "tool_use",
      },
    ];
    const h = harness({
      responses,
      runTurn: async (input) => {
        const binding = input.bindings?.find(
          ({ name }) => name === "get_scene",
        );
        if (!binding) throw new Error("get_scene binding missing");
        const search = input.bindings?.find(
          ({ name }) => name === "search_events",
        );
        if (!search) throw new Error("search_events binding missing");
        const execution = vi.spyOn(binding, "execute");
        const afterLimit = vi.spyOn(search, "execute");
        const { createMastraAgentRuntime } =
          await import("./mastra/agentRuntime.js");
        try {
          await createMastraAgentRuntime().runTurn(input);
        } finally {
          expect(execution).toHaveBeenCalledTimes(1);
          expect(afterLimit).not.toHaveBeenCalled();
          expect(input.isToolDeclared?.("get_scene")).toBe(false);
          expect(input.isToolDeclared?.("search_events")).toBe(false);
        }
      },
    });
    const { context } = h.newContext();
    const result = completed(
      await h.owner.start(
        context,
        startRequest(TURN_A, {
          tools: ["get_scene", "search_events"],
          loop: { ...startRequest(TURN_A).loop, maxToolCalls: 1 },
        }),
      ),
    );

    expect(result.loopResult?.stoppedReason).toBe("limit_calls");
    expect(h.sends[0]?.args.tools?.map(({ name }) => name)).toEqual([
      "get_scene",
      "search_events",
    ]);
    expect(h.sends[1]?.args.tools).toEqual(h.sends[0]?.args.tools);
    expect(h.sends).toHaveLength(2);
    expect(h.sends[1]?.args.messages.at(-1)).toEqual({
      role: "user",
      content: "calls",
    });
    const audit = [
      "execution.started",
      "request.prepared",
      "request.dispatched",
      "response.completed",
      "execution.succeeded",
    ];
    expect(h.types()).toEqual([...audit, ...audit]);
  });

  async function runWithCodexRead(verified: boolean) {
    const request = startRequest(TURN_A, {
      tools: [
        "get_codex_entry",
        "create_foreshadow",
        "get_scene",
        "delete_event",
      ],
    });
    const { approval, begin } = approvalFixture();
    const resolveRun = vi.spyOn(approval.recorder, "resolveRun");
    const write = (id: string) => ({
      type: "tool_use" as const,
      id,
      name: "create_foreshadow",
      input: { title: id },
    });
    const writer = vi.fn(async () =>
      JSON.stringify({ entityId: "clue", undoJournalId: "undo" }),
    );
    const issue = vi.fn<
      NonNullable<MastraTurnOwnerOptions["issueWriteCapabilities"]>
    >((sender, args, response, backend, identity, defer) =>
      issueAgentAuthorityCapabilitiesForSender(
        sender,
        { ...args },
        response,
        backend,
        identity as never,
        defer,
        { issuer: "mastra" },
      ),
    );
    const execute = vi.fn(async () => ({
      text: "read",
      summary: "read",
      tokensUsed: 1,
      ...(verified && { exposure: [] }),
    }));
    const h = harness({
      memoryOwner: new MemoryRuntimeOwner({
        memoryResourceRead: async () => '{"id":"resource"}',
        memoryThreadRead: async () =>
          JSON.stringify({ id: request.chatSessionId, resourceId: "resource" }),
        memoryMessageRead: async () =>
          '{"messages":[],"page":0,"perPage":10,"hasMore":false,"total":0}',
        memoryMessageWrite: async ({ messages }: { messages: unknown[] }) =>
          JSON.stringify({ messages }),
        ...memoryStepMocks(request.chatMessageId),
      } as unknown as NativeMemoryBackend),
      memoryRunRecorder: admittedMemoryRun,
      nativeMemoryMethods: memorySettings(true),
      approval,
      issueWriteCapabilities: issue,
      bindWriteCapability: consumeAndBindAgentAuthorityCapability,
      agentAuthorityRequestId,
      nativeWriterMethods: { agentForeshadowCreate: writer },
      responses: [
        {
          stopReason: "tool_use",
          blocks: [
            write("before"),
            ...responseWith("tool_use", "", ["get_codex_entry"]).blocks,
            write("after"),
          ],
        },
        {
          stopReason: "tool_use",
          blocks: [
            write("later"),
            {
              type: "tool_use",
              id: "delete",
              name: "delete_event",
              input: { eventId: "event" },
            },
            ...responseWith("tool_use", "", ["get_scene"]).blocks,
          ],
        },
        responseWith("end_turn", "done"),
      ],
      runTurn: async (input) => {
        const { createMastraAgentRuntime } =
          await import("./mastra/agentRuntime.js");
        await createMastraAgentRuntime().runTurn({
          ...input,
          bindings: input.bindings?.map((binding) =>
            binding.readOnly ? { ...binding, execute } : binding,
          ),
        });
      },
    });
    const result = completed(
      await h.owner.start(h.newContext().context, request),
    );
    expect(result.loopResult?.finalText).toBe("done");
    expect(execute).toHaveBeenCalledTimes(2);
    return { issue, writer, resolveRun, begin, approval };
  }

  it("版を返せない読みの後は、同じ応答の後続の許可を発行せず、次の応答の承認対象も observe しない", async () => {
    const { issue, writer, resolveRun, begin, approval } =
      await runWithCodexRead(false);
    expect(issue).toHaveBeenCalledOnce();
    expect(writer).toHaveBeenCalledOnce();
    const reply = (await issue.mock.results[0]!.value) as AgentWireResponse;
    const after = reply.agentAuthorityCapabilities!.after!;
    expect(
      isAgentAuthorityGrantCurrent(
        after,
        issue.mock.calls[0]![0],
        PROJECT_ID,
        "after",
        "create_foreshadow",
      ),
    ).toBe(false);
    expect(resolveRun).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
    expect(approval.recorder.openApproval).not.toHaveBeenCalled();
  });

  it("露出なしを確認できた時は後続の許可を発行し、次の応答の承認対象を observe する", async () => {
    const { writer, resolveRun } = await runWithCodexRead(true);
    expect(writer).toHaveBeenCalledTimes(3);
    expect(resolveRun).toHaveBeenCalledOnce();
  });

  it.each([
    { durable: true, stopReason: "tool_use" },
    { durable: false, stopReason: "tool_use" },
    { durable: true, stopReason: "end_turn" },
    { durable: false, stopReason: "end_turn" },
  ])(
    "keeps the $stopReason reply text in memory after the tool limit (durable=$durable)",
    async ({ durable, stopReason }) => {
      const request = startRequest(TURN_A, {
        tools: ["get_scene"],
        loop: { ...startRequest(TURN_A).loop, maxToolCalls: 1 },
      });
      const steps = memoryStepMocks(request.chatMessageId);
      // 予算の 25% で切った結果は、段の控えにも切った後の長さで数える。
      const cut = `${"r".repeat(500)}...[truncated: 元 600 tokens]`;
      const memoryMessageWrite = vi.fn(
        async ({
          messages,
        }: {
          messages: { role: string; content: { parts: unknown[] } }[];
        }) => JSON.stringify({ messages }),
      );
      const memoryOwner = new MemoryRuntimeOwner({
        memoryResourceRead: async () => '{"id":"resource"}',
        memoryThreadRead: async () =>
          JSON.stringify({ id: request.chatSessionId, resourceId: "resource" }),
        memoryMessageRead: async () =>
          '{"messages":[],"page":0,"perPage":10,"hasMore":false,"total":0}',
        memoryMessageWrite,
        ...steps,
      } as unknown as NativeMemoryBackend);
      const execute = vi.fn(async () => ({
        text: "r".repeat(600),
        summary: "result",
        tokensUsed: 600,
      }));
      const reply = responseWith(
        stopReason,
        "final reply",
        stopReason === "tool_use" ? ["get_scene"] : [],
      );
      const h = harness({
        memoryOwner,
        memoryRunRecorder: admittedMemoryRun,
        nativeMemoryMethods: memorySettings(durable),
        responses: [responseWith("tool_use", "", ["get_scene"]), reply],
        runTurn: async (input) => {
          expect(Boolean(input.memory?.durableRun)).toBe(durable);
          const { createMastraAgentRuntime } =
            await import("./mastra/agentRuntime.js");
          await createMastraAgentRuntime().runTurn({
            ...input,
            bindings: input.bindings?.map((binding) => ({
              ...binding,
              execute,
            })),
          });
          expect(input.isToolDeclared?.("get_scene")).toBe(false);
        },
      });
      const result = completed(
        await h.owner.start(h.newContext().context, request),
      );
      expect(result.response).toEqual(reply);
      expect(result.loopResult).toMatchObject({
        stoppedReason: "limit_calls",
        finalText: "final reply",
      });
      expect(h.sends).toHaveLength(2);
      expect(h.sends[1]?.args.messages.at(-1)).toEqual({
        role: "user",
        content: "calls",
      });
      expect(execute).toHaveBeenCalledOnce();
      for (const method of Object.values(steps))
        expect(method).toHaveBeenCalledTimes(durable ? 1 : 0);
      if (durable) {
        expect(steps.memoryStepOpen).toHaveBeenCalledWith(
          expect.objectContaining({
            counts: { tokensUsed: 0, limitNoticeSend: null },
          }),
        );
        expect(steps.memoryStepFill).toHaveBeenCalledWith(
          expect.objectContaining({
            counts: { tokensUsed: cut.length, limitNoticeSend: 2 },
          }),
        );
      }
      expect(memoryMessageWrite).toHaveBeenCalledOnce();
      const [{ messages }] = memoryMessageWrite.mock.calls[0]!;
      const parts = messages.flatMap(({ role, content }) =>
        role === "assistant" ? content.parts : [],
      );
      expect(parts).toMatchObject([
        {
          type: "tool-invocation",
          toolInvocation: { state: "result", result: cut },
        },
        { type: "step-start" },
        { type: "text", text: "final reply" },
      ]);
    },
  );

  it("上限後の応答の保存が例外でも確定した返答を画面に渡す", async () => {
    const request = startRequest(TURN_A, {
      tools: ["get_scene"],
      loop: { ...startRequest(TURN_A).loop, maxToolCalls: 1 },
    });
    const memoryMessageWrite = vi.fn(async () => {
      throw new Error("save failed");
    });
    const reply = responseWith("tool_use", "final reply", ["get_scene"]);
    const observeLimitResponse = vi.fn();
    const h = harness({
      memoryOwner: new MemoryRuntimeOwner({
        memoryResourceRead: async () => '{"id":"resource"}',
        memoryThreadRead: async () =>
          JSON.stringify({ id: request.chatSessionId, resourceId: "resource" }),
        memoryMessageRead: async () =>
          '{"messages":[],"page":0,"perPage":10,"hasMore":false,"total":0}',
        ...memoryStepMocks(request.chatMessageId),
        memoryMessageWrite,
      } as unknown as NativeMemoryBackend),
      memoryRunRecorder: admittedMemoryRun,
      nativeMemoryMethods: memorySettings(true),
      responses: [responseWith("tool_use", "", ["get_scene"]), reply],
      runTurn: async (input) => {
        const { createMastraAgentRuntime } =
          await import("./mastra/agentRuntime.js");
        await createMastraAgentRuntime().runTurn({
          ...input,
          observeResponse(response) {
            if (input.memory?.isLimitResponse?.())
              observeLimitResponse(response);
            input.observeResponse?.(response);
          },
        });
      },
    });
    const result = completed(
      await h.owner.start(h.newContext().context, request),
    );
    expect(memoryMessageWrite).toHaveBeenCalledOnce();
    expect(observeLimitResponse).toHaveBeenCalledExactlyOnceWith({
      stopReason: "end_turn",
      blocks: [{ type: "text", content: "final reply" }],
    });
    expect(progressDeliveries.at(-1)?.[2]).toMatchObject({
      event: { kind: "response-text", text: "final reply" },
    });
    expect(result.response).toEqual(reply);
    expect(result.memorySaved).toBe(false);
    expect(result.loopResult).toMatchObject({
      stoppedReason: "limit_calls",
      finalText: "final reply",
    });
  });

  it("上限後の送信が失敗した時は直前の応答で完了しない", async () => {
    const { runRecording, recorder } = recording();
    const h = harness({
      runRecording,
      memoryOwner: new MemoryRuntimeOwner({} as NativeMemoryBackend),
      responses: [responseWith("tool_use", "途中", ["get_scene"])],
      sendError: (index) =>
        index === 2 ? new Error("provider 500") : undefined,
      runTurn: async (input) => {
        input.memory!.onSaveOutcome!({
          refusedNewMessages: 0,
          failedMessages: 1,
        });
        await driveOwnerLoop(input);
      },
    });
    const request = startRequest(TURN_A, {
      tools: ["get_scene"],
      loop: { ...startRequest(TURN_A).loop, maxToolCalls: 1 },
    });
    await expect(
      h.owner.start(h.newContext().context, request),
    ).rejects.toThrow("provider 500");
    expect(h.sends[1]?.args.messages.at(-1)).toEqual({
      role: "user",
      content: "calls",
    });
    expect(recorder.finishWithoutMessages).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      "provider_error",
    );
  });

  it.each([
    { text: "", rule: "本文が無い時は思考を残さない" },
    { text: "final reply", rule: "本文がある時は思考を残す" },
    {
      text: "",
      hasEmptyTextBlock: true,
      rule: "空の本文では思考を残さない",
    },
    {
      text: " ",
      expectedAssistantText: "",
      rule: "空白の本文では思考を残す",
    },
    {
      text: "\n\n",
      expectedAssistantText: "",
      rule: "空白の本文では思考を残す（改行の場合）",
    },
  ])(
    "上限後の応答で$rule（記憶と次の送信）",
    async ({
      text,
      expectedAssistantText = text,
      hasEmptyTextBlock = false,
    }) => {
      const request = startRequest(TURN_A, {
        tools: ["get_scene"],
        loop: { ...startRequest(TURN_A).loop, maxToolCalls: 1 },
      });
      type SavedMessage = {
        id: string;
        content: { parts: { type: string }[] };
      };
      const history: SavedMessage[] = [];
      const steps = memoryStepMocks(request.chatMessageId);
      // 保存した行を次の回に送るのは、要約が働く回。
      const {
        provider,
        model,
        endpointId,
        apiVariant,
        expectedOllamaEndpoint,
      } = request.route;
      const summaryRoute: AgentRoute = {
        provider,
        model,
        endpointId,
        apiVariant,
        expectedOllamaEndpoint,
        thinking: null,
        effort: null,
        reasoningEnabled: null,
        reasoningEffort: null,
        webSearch: null,
      };
      const { summary, backend: observations } = summaryMemoryFixture({
        route: summaryRoute,
        audit: createRecordingAudit({
          expectedWorkspacePath: "/fixture",
          projectId: request.projectId,
          operationId: request.turnId,
          parentExecutionId: null,
          pathId: "summary",
        }),
      });
      const memoryOwner = new MemoryRuntimeOwner({
        ...observations,
        memoryResourceRead: async () => '{"id":"resource"}',
        memoryThreadRead: async () =>
          JSON.stringify({ id: request.chatSessionId, resourceId: "resource" }),
        memoryMessageRead: async () =>
          JSON.stringify({
            messages: history,
            page: 0,
            perPage: 10,
            hasMore: false,
            total: history.length,
          }),
        memoryMessageWrite: async ({
          messages,
        }: {
          messages: SavedMessage[];
        }) => {
          for (const row of messages) {
            const index = history.findIndex(({ id }) => id === row.id);
            if (index < 0) history.push(row);
            else history[index] = row;
          }
          return JSON.stringify({ messages });
        },
        ...steps,
      } as unknown as NativeMemoryBackend);
      const thought = {
        type: "thinking",
        content: "thought",
        signature: "sig",
      } as const;
      const reply = responseWith("tool_use", text, ["get_scene"]);
      if (hasEmptyTextBlock) {
        reply.blocks.unshift({ type: "text", content: "" });
      }
      reply.blocks.unshift(thought);
      if (hasEmptyTextBlock || text) {
        expect(reply.blocks).toContainEqual({ type: "text", content: text });
      }
      const observeLimitResponse = vi.fn();
      const execute = vi.fn(async () => ({
        text: "result",
        summary: "result",
        tokensUsed: 1,
      }));
      const h = harness({
        memoryOwner,
        memoryRunRecorder: admittedMemoryRun,
        nativeMemoryMethods: memorySettings(true),
        responses: [responseWith("tool_use", "", ["get_scene"]), reply],
        runTurn: async (input) => {
          const { createMastraAgentRuntime } =
            await import("./mastra/agentRuntime.js");
          await createMastraAgentRuntime().runTurn({
            ...input,
            memory: input.memory && { ...input.memory, summary },
            bindings: input.bindings?.map((binding) => ({
              ...binding,
              execute,
            })),
            observeResponse(response) {
              if (input.memory?.isLimitResponse?.()) {
                expect(input.isToolDeclared?.("get_scene")).toBe(false);
                expect(execute).toHaveBeenCalledOnce();
                execute.mockClear();
                observeLimitResponse(response);
              }
              input.observeResponse?.(response);
            },
          });
        },
      });
      const { context } = h.newContext();
      const result = completed(await h.owner.start(context, request));
      expect(result.loopResult).toMatchObject({
        stoppedReason: "limit_calls",
        finalText: text,
      });
      expect(h.sends).toHaveLength(2);
      expect(h.sends[1]!.args.messages.at(-1)).toEqual({
        role: "user",
        content: "calls",
      });
      expect(execute).not.toHaveBeenCalled();
      for (const method of Object.values(steps))
        expect(method).toHaveBeenCalledOnce();
      expect.soft(observeLimitResponse).toHaveBeenCalledExactlyOnceWith({
        stopReason: "end_turn",
        blocks: text ? [thought, { type: "text", content: text }] : [],
      });
      const parts = history.flatMap(({ content }) => content.parts);
      expect
        .soft(parts.filter((part) => part.type === "reasoning"))
        .toMatchObject(text ? [{ reasoning: thought.content }] : []);

      const next = startRequest(uuid(), {
        chatSessionId: request.chatSessionId,
        messages: [request.messages[0]!, { role: "user", content: "Next." }],
      });
      completed(await h.owner.start(context, next));
      expect(h.sends).toHaveLength(3);
      const messages = h.sends[2]!.args.messages;
      const toolResult = messages.findIndex(
        (message) => message.role === "tool_result",
      );
      expect(toolResult).toBeGreaterThanOrEqual(0);
      const assistant = {
        role: "assistant",
        content: expectedAssistantText,
        thinkingBlocks: [
          { thinking: thought.content, signature: thought.signature },
        ],
      };
      expect(messages.slice(toolResult + 1)).toEqual([
        ...(text ? [assistant] : []),
        { role: "user", content: "Next." },
      ]);
    },
  );

  it("short-circuits a fully injected entry with the legacy handler result", async () => {
    const content = alreadyInjectedCodexEntryContent("injected-entry");
    const legacy = {
      name: "get_codex_entry",
      content,
      summary: ALREADY_INJECTED_CODEX_ENTRY_SUMMARY,
      tokensUsed: JSON.stringify(content).length,
    };
    let toolQueriesAtRun = 0;
    const toolQueryCount = (): number =>
      h.dbQueries.filter(({ sql }) => sql !== CHAT_POLICY_SQL).length;
    const h = harness({
      responses: [
        {
          blocks: [
            {
              type: "tool_use",
              id: "injected-call",
              name: "get_codex_entry",
              input: { id: "injected-entry" },
            },
          ],
          stopReason: "tool_use",
        },
        {
          blocks: [{ type: "text", content: "Done." }],
          stopReason: "end_turn",
        },
      ],
      runTurn: async (input) => {
        toolQueriesAtRun = toolQueryCount();
        await driveCoreReadOwnerLoop(input);
      },
    });
    const { context } = h.newContext();
    const result = completed(
      await h.owner.start(
        context,
        startRequest(TURN_A, {
          fullyInjectedIds: ["injected-entry"],
          tools: ["get_codex_entry"],
        }),
      ),
    );

    expect(toolQueryCount()).toBe(toolQueriesAtRun + 2);
    expect(h.dbQueries.some(({ sql }) => sql.includes("codex_entries"))).toBe(
      false,
    );
    expect(h.sends[1]?.args.messages).toContainEqual({
      role: "tool_result",
      toolUseId: "injected-call",
      content: JSON.stringify(legacy.content),
      isError: false,
    });
    expect(result.loopResult?.toolCallRecords).toEqual([
      {
        name: legacy.name,
        params: { id: "injected-entry" },
        resultSummary: legacy.summary,
        tokensUsed: legacy.tokensUsed,
      },
    ]);
  });

  it("checks chat policy without loading read ports when request.tools is empty", async () => {
    const h = harness({
      runTurn: async (input) => {
        expect(input.bindings).toEqual([]);
        await sendPreparedRequest(input, auditRequestFor(input), 0);
      },
    });
    const { context } = h.newContext();
    completed(await h.owner.start(context, startRequest(TURN_A)));
    expect(h.dbQueries.map(({ sql }) => sql)).toEqual([CHAT_POLICY_SQL]);
    expect(h.readBindingLoads.count).toBe(0);
  });

  it("applies user Stop to an in-flight Main read without recording a tool error", async () => {
    let readCallCount = 0;
    const readStarted = deferred<void>();
    const nativeRead = deferred<string>();
    const h = harness({
      responses: [responseWith("tool_use", "lookup", ["list_chapters"])],
      runTurn: driveCoreReadOwnerLoop,
      readDbExecute: async () => {
        readCallCount += 1;
        if (readCallCount === 3) {
          readStarted.resolve();
          return nativeRead.promise;
        }
        return readAnswer();
      },
    });
    const { context } = h.newContext();
    const started = h.owner.start(
      context,
      startRequest(TURN_A, { tools: ["list_chapters"] }),
    );
    await readStarted.promise;
    expect(h.owner.readsInFlight()).toBe(1);
    expect(h.owner.cancel(context, { turnId: TURN_A })).toMatchObject({
      status: "ok",
      found: true,
    });
    nativeRead.resolve(readAnswer());
    const result = completed(await started);
    await flush();
    expect(result.loopResult).toMatchObject({
      stoppedReason: "aborted",
      toolCallRecords: [],
    });
    const events = progressDeliveries.map(
      ([, , payload]) => (payload as { event: Record<string, unknown> }).event,
    );
    expect(
      events
        .filter((event) => event.kind === "tool")
        .map((event) => event.phase),
    ).toEqual(["started"]);
    expect(
      events.filter(
        (event) => event.kind === "stopped" && event.reason === "user-stop",
      ),
    ).toHaveLength(1);
    expect(h.sends).toHaveLength(1);
    expect(h.owner.readsInFlight()).toBe(0);
  });

  it("applies a forced abort to an in-flight Main read and ignores its late completion", async () => {
    let readCallCount = 0;
    const readStarted = deferred<void>();
    const nativeRead = deferred<string>();
    const h = harness({
      responses: [responseWith("tool_use", "lookup", ["list_chapters"])],
      runTurn: driveCoreReadOwnerLoop,
      readDbExecute: async () => {
        readCallCount += 1;
        if (readCallCount === 3) {
          readStarted.resolve();
          return nativeRead.promise;
        }
        return readAnswer();
      },
    });
    const { context, sender } = h.newContext();
    const outcome = h.owner
      .start(context, startRequest(TURN_A, { tools: ["list_chapters"] }))
      .then(
        () => "resolved",
        (error: Error) => error.message,
      );
    await readStarted.promise;
    expect(h.owner.readsInFlight()).toBe(1);
    sender.emit("destroyed");
    expect(await outcome).toMatch(/ABORTED: sender-gone/);
    const eventCount = progressDeliveries.length;
    nativeRead.resolve(readAnswer());
    await flush();
    expect(h.owner.readsInFlight()).toBe(0);
    expect(progressDeliveries).toHaveLength(eventCount);
  });

  it("keeps typed Native hooks through a user Stop and drops the in-flight result", async () => {
    const readStarted = deferred<void>();
    const nativeRead = deferred<string>();
    const h = harness({
      responses: [
        {
          blocks: [
            {
              type: "tool_use",
              id: "native-call",
              name: "search_events",
              input: { query: "arrival" },
            },
          ],
          stopReason: "tool_use",
        },
      ],
      nativeReadMethods: {
        eventsSemanticSearch: async () => {
          readStarted.resolve();
          return nativeRead.promise;
        },
      },
      runTurn: driveCoreReadOwnerLoop,
    });
    const { context } = h.newContext();
    const started = h.owner.start(
      context,
      startRequest(TURN_A, { tools: ["search_events"] }),
    );
    await readStarted.promise;
    expect(h.owner.readsInFlight()).toBe(1);
    expect(h.owner.cancel(context, { turnId: TURN_A })).toMatchObject({
      status: "ok",
      found: true,
    });
    nativeRead.resolve(JSON.stringify([]));
    const result = completed(await started);

    expect(result.loopResult).toMatchObject({
      stoppedReason: "aborted",
      toolCallRecords: [],
    });
    expect(h.owner.readsInFlight()).toBe(0);
    const events = progressDeliveries.map(
      ([, , payload]) => (payload as { event: Record<string, unknown> }).event,
    );
    expect(
      events
        .filter((event) => event.kind === "tool")
        .map((event) => event.phase),
    ).toEqual(["started"]);
  });

  it("keeps typed Native hooks through a forced abort and ignores the late result", async () => {
    const readStarted = deferred<void>();
    const nativeRead = deferred<string>();
    const h = harness({
      responses: [
        {
          blocks: [
            {
              type: "tool_use",
              id: "native-call",
              name: "search_events",
              input: { query: "arrival" },
            },
          ],
          stopReason: "tool_use",
        },
      ],
      nativeReadMethods: {
        eventsSemanticSearch: async () => {
          readStarted.resolve();
          return nativeRead.promise;
        },
      },
      runTurn: driveCoreReadOwnerLoop,
    });
    const { context, sender } = h.newContext();
    const outcome = h.owner
      .start(context, startRequest(TURN_A, { tools: ["search_events"] }))
      .then(
        () => "resolved",
        (error: Error) => error.message,
      );
    await readStarted.promise;
    expect(h.owner.readsInFlight()).toBe(1);
    sender.emit("destroyed");
    expect(await outcome).toMatch(/ABORTED: sender-gone/);
    expect(h.owner.readsInFlight()).toBe(1);
    const eventCount = progressDeliveries.length;
    nativeRead.resolve(JSON.stringify([]));
    await flush();

    expect(h.owner.readsInFlight()).toBe(0);
    expect(progressDeliveries).toHaveLength(eventCount);
    expect(h.terminalsOf()).toHaveLength(1);
  });
});

describe("loop results (R2-b2)", () => {
  it("matches legacy stop reasons, records, text, usage, and control-message position", async () => {
    const cite = {
      url: "https://example.test/source",
      title: "source",
      citedText: "quote",
    };
    const scenarios = [
      {
        name: "call cap counts an over-limit tool batch and suppresses final tool use",
        responses: [
          responseWith("tool_use", "first", ["get_scene", "search_events"], {
            inputTokens: 2,
            outputTokens: 3,
            cost: 0.25,
            citations: [cite],
          }),
          responseWith("tool_use", "last", ["get_scene"], {
            inputTokens: 4,
            outputTokens: 5,
            cost: 0.75,
            citations: [cite],
            blocks: [
              { type: "text", content: "last" },
              { type: "thinking", content: "final thought", signature: "sig" },
              {
                type: "tool_use",
                id: "tool-final",
                name: "get_scene",
                input: {},
              },
            ],
          }),
        ],
        limits: { tokenBudget: 100, maxToolCalls: 1, maxUserQuestions: 8 },
        tools: ["get_scene", "search_events"],
        stoppedReason: "limit_calls",
        control: "calls",
      },
      {
        name: "question limit keeps priority when all three caps are reached",
        responses: [
          responseWith("tool_use", "question", ["ask_user", "get_scene"]),
          responseWith("end_turn", "answered"),
        ],
        limits: { tokenBudget: 1, maxToolCalls: 1, maxUserQuestions: 1 },
        tools: ["get_scene"],
        stoppedReason: "limit_questions",
        control: "questions",
      },
      {
        name: "completed tool-result tokens select the token control",
        responses: [
          responseWith("tool_use", "lookup", ["get_scene"]),
          responseWith("end_turn", "finished"),
        ],
        limits: { tokenBudget: 1, maxToolCalls: 8, maxUserQuestions: 8 },
        tools: ["get_scene"],
        stoppedReason: "limit_tokens",
        control: "tokens",
      },
      {
        name: "a tool-use block on a non-tool stop reason is ignored",
        responses: [responseWith("end_turn", "text only", ["get_scene"])],
        limits: { tokenBudget: 100, maxToolCalls: 8, maxUserQuestions: 8 },
        tools: ["get_scene"],
        stoppedReason: "completed",
        control: null,
      },
      {
        name: "a plain text-only answer completes",
        responses: [responseWith("end_turn", "plain text")],
        limits: { tokenBudget: 100, maxToolCalls: 8, maxUserQuestions: 8 },
        tools: [],
        stoppedReason: "completed",
        control: null,
      },
    ];

    for (const scenario of scenarios) {
      const h = harness({
        responses: scenario.responses,
        runTurn: driveOwnerLoop,
      });
      const { context } = h.newContext();
      const ownerResult = completed(
        await h.owner.start(
          context,
          startRequest(TURN_A, {
            tools: scenario.tools as MastraAgentTurnStartRequest["tools"],
            loop: { ...startRequest(TURN_A).loop, ...scenario.limits },
          }),
        ),
      );
      const ownerLoop = ownerResult.loopResult;
      expect(ownerLoop, scenario.name).toBeDefined();
      const legacy = await runLegacyLoop({
        responses: scenario.responses,
        ...scenario.limits,
      });

      expect(ownerLoop?.stoppedReason, scenario.name).toBe(
        legacy.result.stoppedReason,
      );
      expect(ownerLoop?.stoppedReason, scenario.name).toBe(
        scenario.stoppedReason,
      );
      expect(
        ownerLoop?.toolCallRecords.map(({ name, params }) => ({
          name,
          params,
        })),
        scenario.name,
      ).toEqual(
        legacy.result.toolCallRecords.map(({ name, params }) => ({
          name,
          params,
        })),
      );
      expect(ownerLoop?.finalText, scenario.name).toBe(
        legacy.textChunks.join(""),
      );
      expect(ownerLoop?.usage, scenario.name).toEqual({
        totalTokens: legacy.result.toolCallRecords.reduce(
          (total, record) => total + record.tokensUsed,
          0,
        ),
        tokensIn: legacy.result.tokensIn,
        tokensOut: legacy.result.tokensOut,
        cost: legacy.result.cost,
      });
      expect(ownerLoop?.citations, scenario.name).toEqual(
        legacy.result.citations,
      );
      expect(ownerLoop?.finalThinkingBlocks, scenario.name).toEqual(
        legacy.result.finalThinkingBlocks,
      );
      expect(h.sends, scenario.name).toHaveLength(legacy.sentMessages.length);
      const ownerFinalMessages = h.sends
        .at(-1)
        ?.args.messages.filter((message) => message.role !== "system");
      if (scenario.control === null) {
        expect(
          ownerFinalMessages?.some(
            (message) =>
              message.role === "user" &&
              ["calls", "tokens", "questions"].includes(message.content),
          ),
        ).toBe(false);
      } else {
        const ownerControls = ownerFinalMessages?.filter(
          (message) =>
            message.role === "user" && message.content === scenario.control,
        );
        const legacyControls = legacy.sentMessages
          .at(-1)
          ?.filter(
            (message): message is { role: string; content: string } =>
              typeof message === "object" &&
              message !== null &&
              "role" in message &&
              "content" in message,
          )
          .filter(
            (message) =>
              message.role === "user" && message.content === scenario.control,
          );
        expect(ownerControls, scenario.name).toHaveLength(1);
        expect(
          ownerFinalMessages?.findIndex(
            (message) =>
              message.role === "user" && message.content === scenario.control,
          ),
          scenario.name,
        ).toBe(
          legacy.sentMessages
            .at(-1)
            ?.findIndex(
              (message) =>
                typeof message === "object" &&
                message !== null &&
                "role" in message &&
                "content" in message &&
                message.role === "user" &&
                message.content === scenario.control,
            ),
        );
        expect(ownerFinalMessages?.at(-1), scenario.name).toMatchObject({
          role: "user",
          content: scenario.control,
        });
        expect(legacyControls, scenario.name).toHaveLength(1);
        expect(legacy.sentMessages.at(-1)?.at(-1), scenario.name).toMatchObject(
          {
            role: "user",
            content: scenario.control,
          },
        );
      }
    }
  });

  it("ends on text after the limit with one control and the same tool definitions", async () => {
    const declaredTools: AgentAuditRequest["tools"] = [
      {
        name: "get_scene",
        description: "",
        inputSchema: { type: "object", properties: {}, required: [] },
      },
    ];
    const responses = [
      responseWith("tool_use", "first", ["get_scene", "search_events"]),
      responseWith("end_turn", "last"),
    ];
    const h = harness({
      responses,
      runTurn: async (input) => {
        const messages: AgentAuditRequest["messages"] = [...input.messages];
        const request = {
          ...auditRequestFor(input, messages),
          tools: declaredTools,
        };
        const { response } = await sendPreparedRequest(input, request, 0);
        messages.push({ role: "assistant", content: textOf(response) });
        messages.push({
          role: "tool_result",
          toolUseId: "used-1",
          content: "result",
        });
        input.onToolResult?.({
          toolCallId: "call-1",
          tokens: 0,
          toolName: "get_scene",
          summary: "get_scene result",
        });

        const secondRequest = auditRequestFor(input, messages);
        const second = await sendPreparedRequest(
          input,
          { ...secondRequest, tools: declaredTools },
          1,
        );
        expect(h.sends[0]?.args.tools).toEqual(declaredTools);
        expect(
          second.prepared.messages.filter(
            (message) => message.role === "user" && message.content === "calls",
          ),
        ).toHaveLength(1);
        expect(second.prepared.tools).toEqual(declaredTools);
        expect(h.sends[1]?.args.tools).toEqual(declaredTools);
        expect(input.isToolDeclared?.("get_scene")).toBe(false);
      },
    });
    const { context } = h.newContext();
    const result = completed(
      await h.owner.start(
        context,
        startRequest(TURN_A, {
          tools: ["get_scene", "search_events"],
          loop: { ...startRequest(TURN_A).loop, maxToolCalls: 1 },
        }),
      ),
    );
    expect(result.loopResult).toMatchObject({
      stoppedReason: "limit_calls",
      finalText: "firstlast",
    });
    expect(h.sends).toHaveLength(2);
  });

  it("closes execution even if preparing the limit message exceeds the context window", async () => {
    const h = harness({
      responses: [responseWith("tool_use", "first", ["get_scene"])],
      runTurn: async (input) => {
        await sendPreparedRequest(input, auditRequestFor(input), 0);
        expect(input.isToolDeclared?.("get_scene")).toBe(true);
        const next = auditRequestFor(input, [
          ...input.messages,
          { role: "assistant", content: "x".repeat(8000) },
        ]);
        try {
          await sendPreparedRequest(input, next, 1);
        } finally {
          expect(input.isToolDeclared?.("get_scene")).toBe(false);
        }
      },
    });
    const { context } = h.newContext();
    const result = await h.owner.start(
      context,
      startRequest(TURN_A, {
        tools: ["get_scene"],
        loop: { ...startRequest(TURN_A).loop, maxToolCalls: 1 },
      }),
    );
    expect(result.status).toBe("context-window-exceeded");
    expect(h.sends).toHaveLength(1);
  });

  it("reports a limit reached by the final response even when the runtime ends without another send", async () => {
    const h = harness({
      responses: [responseWith("tool_use", "lookup", ["get_scene"])],
      runTurn: async (input) => {
        await sendPreparedRequest(input, auditRequestFor(input), 0);
        input.onToolResult?.({
          toolCallId: "call-1",
          tokens: 1,
          toolName: "get_scene",
          summary: "get_scene result",
        });
      },
    });
    const { context } = h.newContext();
    const result = completed(
      await h.owner.start(
        context,
        startRequest(TURN_A, {
          tools: ["get_scene"],
          loop: { ...startRequest(TURN_A).loop, tokenBudget: 1 },
        }),
      ),
    );

    expect(result.loopResult).toMatchObject({
      stoppedReason: "limit_tokens",
      usage: { totalTokens: 1 },
    });
    expect(h.sends).toHaveLength(1);
  });

  it("keeps only completed owner records for a reused toolCallId on Stop", async () => {
    const call = { toolCallId: "reused-read", toolName: "get_scene" };
    const h = harness({
      responses: [1, 2, 3].map((id) => ({
        blocks: [
          {
            type: "tool_use",
            id: call.toolCallId,
            name: call.toolName,
            input: { id: `scene-${id}` },
          },
        ],
        stopReason: "tool_use",
      })),
      runTurn: async (input) => {
        const request = auditRequestFor(input);
        for (const index of [0, 1, 2]) {
          await sendPreparedRequest(input, request, index);
          input.onToolStart?.(call);
          if (index === 2) {
            h.owner.cancel(context, { turnId: TURN_A });
            break;
          }
          input.onToolResult?.({
            ...call,
            tokens: 1,
            summary: `read-${index}`,
          });
        }
        await sendPreparedRequest(input, request, 3);
      },
    });
    const { context } = h.newContext();
    const result = completed(
      await h.owner.start(
        context,
        startRequest(TURN_A, { tools: ["get_scene"] }),
      ),
    );
    expect(parseMastraAgentTurnStartResult(result)).not.toBeNull();
    expect(result.loopResult).toMatchObject({
      stoppedReason: "aborted",
      usage: { totalTokens: 2 },
      toolCallRecords: [
        { params: { id: "scene-1" }, resultSummary: "read-0" },
        { params: { id: "scene-2" }, resultSummary: "read-1" },
      ],
    });
    const events = progressDeliveries
      .map(
        ([, , payload]) =>
          (payload as { event: Record<string, unknown> }).event,
      )
      .filter((event) => event.kind === "tool");
    expect(events.map(({ phase, toolCallId }) => [phase, toolCallId])).toEqual([
      ["started", call.toolCallId],
      ["finished", call.toolCallId],
      ["started", call.toolCallId],
      ["finished", call.toolCallId],
      ["started", call.toolCallId],
    ]);
  });

  it("rejects invalid tool-result tokens synchronously without changing loop state", async () => {
    const invalidTokens = [Number.NaN, -1, 0.5, Number.POSITIVE_INFINITY];
    const h = harness({
      runTurn: async (input) => {
        await sendPreparedRequest(input, auditRequestFor(input), 0);
        for (const tokens of invalidTokens) {
          expect(() =>
            input.onToolResult?.({
              toolCallId: "call-1",
              tokens,
              toolName: "get_scene",
              summary: "get_scene result",
            }),
          ).toThrow("MASTRA_AGENT_TOOL_RESULT_TOKENS_INVALID");
        }
        input.onToolResult?.({
          toolCallId: "call-1",
          tokens: 0,
          toolName: "get_scene",
          summary: "get_scene result",
        });
      },
    });
    const { context } = h.newContext();
    const base = startRequest(TURN_A);
    const result = completed(
      await h.owner.start(
        context,
        startRequest(TURN_A, {
          loop: { ...base.loop, tokenBudget: 1 },
        }),
      ),
    );

    expect(result.loopResult).toMatchObject({
      stoppedReason: "completed",
      usage: { totalTokens: 0 },
    });
  });

  it("records duplicate blocks and callbacks for one toolCallId only once per response", async () => {
    const block = {
      type: "tool_use" as const,
      id: "duplicate-call",
      name: "get_scene",
      input: { id: "scene-1" },
    };
    const h = harness({
      responses: [{ blocks: [block, block], stopReason: "tool_use" }],
      runTurn: async (input) => {
        await sendPreparedRequest(input, auditRequestFor(input), 0);
        const start = { toolCallId: block.id, toolName: block.name };
        input.onToolStart?.(start);
        input.onToolStart?.(start);
        input.onToolResult?.({
          toolCallId: "duplicate-call",
          toolName: "get_scene",
          tokens: 7,
          summary: "first result",
        });
        input.onToolResult?.({
          toolCallId: "duplicate-call",
          toolName: "get_scene",
          tokens: 11,
          summary: "duplicate result",
        });
      },
    });
    const { context } = h.newContext();
    const result = completed(
      await h.owner.start(
        context,
        startRequest(TURN_A, { tools: ["get_scene"] }),
      ),
    );

    expect(result.loopResult?.toolCallRecords).toEqual([
      {
        name: "get_scene",
        params: { id: "scene-1" },
        resultSummary: "first result",
        tokensUsed: 7,
      },
    ]);
    expect(result.loopResult?.usage.totalTokens).toBe(7);
    const toolEvents = progressDeliveries
      .map(
        ([, , payload]) =>
          (payload as { event: Record<string, unknown> }).event,
      )
      .filter((event) => event.kind === "tool");
    expect(toolEvents.map((event) => event.phase)).toEqual([
      "started",
      "finished",
    ]);
  });
});

describe("re-entry and limits (DR-MP3-4)", () => {
  it("one turn per sender and chat session: a second is `busy`; another session of the same sender runs", async () => {
    const h = harness({ native: "hold" });
    const { context } = h.newContext();
    const first = h.owner.start(
      context,
      startRequest(TURN_A, { chatSessionId: "s1" }),
    );
    first.catch(() => undefined);
    await flush();
    expect(
      refusalReason(
        await h.owner.start(
          context,
          startRequest(uuid(), { chatSessionId: "s1" }),
        ),
      ),
    ).toBe("busy");
    // The same turn ID is not accepted twice either.
    expect(
      refusalReason(
        await h.owner.start(
          context,
          startRequest(TURN_A, { chatSessionId: "s2" }),
        ),
      ),
    ).toBe("busy");
    const other = h.owner.start(
      context,
      startRequest(uuid(), { chatSessionId: "s2" }),
    );
    other.catch(() => undefined);
    await flush();
    expect(h.owner.activeTurnCount()).toBe(2);
    for (const hold of h.nativeSends) hold.resolve(JSON.stringify(RESPONSE));
    completed(await first);
    completed(await other);
    // Free again once finished.
    expect(h.owner.slotsInUse()).toBe(0);
  });

  it(`at most ${MASTRA_TURN_PER_SENDER_MAX} turns per sender and ${MASTRA_TURN_TOTAL_MAX} in all`, async () => {
    const h = harness({ native: "hold" });
    const single = h.newContext();
    const running: Promise<unknown>[] = [];
    for (let i = 0; i < MASTRA_TURN_PER_SENDER_MAX; i += 1) {
      const started = h.owner.start(
        single.context,
        startRequest(uuid(), { chatSessionId: `s${i}` }),
      );
      started.catch(() => undefined);
      running.push(started);
    }
    await flush();
    expect(
      refusalReason(
        await h.owner.start(
          single.context,
          startRequest(uuid(), { chatSessionId: "over" }),
        ),
      ),
    ).toBe("capacity");
    // Other senders fill the rest; the total stops the next.
    for (
      let i = 0;
      i < MASTRA_TURN_TOTAL_MAX - MASTRA_TURN_PER_SENDER_MAX;
      i += 1
    ) {
      const other = h.newContext();
      const started = h.owner.start(other.context, startRequest(uuid()));
      started.catch(() => undefined);
      running.push(started);
    }
    await flush();
    expect(h.owner.slotsInUse()).toBe(MASTRA_TURN_TOTAL_MAX);
    const last = h.newContext();
    expect(
      refusalReason(await h.owner.start(last.context, startRequest(uuid()))),
    ).toBe("capacity");
    for (const hold of h.nativeSends) hold.resolve(JSON.stringify(RESPONSE));
    await Promise.all(running);
    expect(h.owner.slotsInUse()).toBe(0);
  });
});

describe("user-stop (a cancel; DR-MP3-6)", () => {
  it("during the begin append: no accepted progress or send, one unambiguous cancellation, and a cancelled start", async () => {
    const h = harness({ native: "hold" });
    const { context } = h.newContext();
    // The append of the begin batch is held so the cancel lands before the dispatch.
    h.appendBehavior.hang = deferred<void>();
    const started = h.owner.start(context, startRequest(TURN_A));
    started.catch(() => undefined);
    await flush();
    expect(h.owner.cancel(context, { turnId: TURN_A })).toEqual({
      status: "ok",
      turnId: TURN_A,
      found: true,
    });
    h.appendBehavior.hang.resolve();
    await expect(started).rejects.toThrow(/MASTRA_AGENT_TURN_CANCELLED/);
    expect(h.sends).toHaveLength(0);
    expect(progressDeliveries).toEqual([]);
    expect(h.types()).toEqual([
      "execution.started",
      "request.prepared",
      "execution.cancelled",
    ]);
    expect(h.terminalsOf()[0]?.payload).not.toHaveProperty("remoteOutcome");
  });

  it("stopped while the runtime loads: no row at all, and the runtime is not run", async () => {
    const gate = deferred<void>();
    const h = harness({
      loadRuntime: async () => {
        await gate.promise;
        return {
          createMastraAgentRuntime: () => ({
            runTurn: () => Promise.reject(new Error("must not run")),
          }),
        };
      },
    });
    const { context } = h.newContext();
    const started = h.owner.start(context, startRequest(TURN_A));
    started.catch(() => undefined);
    await flush();
    expect(
      (h.owner.cancel(context, { turnId: TURN_A }) as { found: boolean }).found,
    ).toBe(true);
    gate.resolve();
    await expect(started).rejects.toThrow(/MASTRA_AGENT_TURN_CANCELLED/);
    expect(h.appended).toHaveLength(0);
    expect(h.sends).toHaveLength(0);
  });

  it.each([
    [
      "停止の印",
      new Error(AI_REQUEST_STOPPED_BY_USER),
      "execution.cancelled",
      /MASTRA_AGENT_TURN_CANCELLED/,
    ],
    [
      "別の失敗",
      new Error("provider 500"),
      "execution.failed",
      /^provider 500$/,
    ],
    [
      "停止の印に別の知らせが付いた失敗",
      new Error(`${AI_REQUEST_STOPPED_BY_USER}; egress closed`),
      "execution.failed",
      /; egress closed$/,
    ],
    [
      "成功の応答",
      RESPONSE,
      "execution.succeeded",
      /MASTRA_AGENT_TURN_CANCELLED/,
    ],
  ] as const)(
    "送信の途中の停止は、その送信を 1 回だけ切る。届いた物は監査にだけ残す：%s",
    async (_, settled, terminal, message) => {
      const abortChatStream = vi.fn(async () => true);
      const issue = vi.fn(async (_id, _args, response) => response);
      const h = harness({
        native: "hold",
        issueWriteCapabilities: issue,
        nativeMemoryMethods: { abortChatStream },
      });
      const { context } = h.newContext();
      const started = h.owner.start(context, startRequest(TURN_A));
      started.catch(() => undefined);
      await flush();
      expect(h.sends).toHaveLength(1);
      expect(abortChatStream).not.toHaveBeenCalled();
      for (let i = 0; i < 2; i += 1)
        expect(h.owner.cancel(context, { turnId: TURN_A })).toMatchObject({
          found: true,
        });
      const { executionId } = h.sends[0]!.args.auditContext;
      expect(abortChatStream).toHaveBeenCalledExactlyOnceWith(executionId);
      expect(h.owner.slotsInUse()).toBe(1);
      if (settled instanceof Error) h.nativeSends[0]!.reject(settled);
      else h.nativeSends[0]!.resolve(JSON.stringify(settled));
      await expect(started).rejects.toThrow(message);
      expect(h.terminalsOf().map(({ eventType }) => eventType)).toEqual([
        terminal,
      ]);
      if (terminal === "execution.cancelled")
        expect(h.terminalsOf()[0]!.payload).toMatchObject({
          reason: "main agent turn stopped by the user during the send",
        });
      expect(issue).not.toHaveBeenCalled();
      expect(h.sends).toHaveLength(1);
      expect(h.owner.slotsInUse()).toBe(0);
    },
  );

  it("送信が片付いた後の停止は、その送信の中止を頼まない", async () => {
    const abortChatStream = vi.fn(async () => true);
    const sent = deferred<void>();
    const next = deferred<void>();
    const h = harness({
      nativeMemoryMethods: { abortChatStream },
      runTurn: async (input) => {
        const request = auditRequestFor(input);
        await sendPreparedRequest(input, request, 0);
        sent.resolve();
        await next.promise;
        await sendPreparedRequest(input, request, 1);
      },
    });
    const { context } = h.newContext();
    const started = h.owner.start(context, startRequest(TURN_A));
    await sent.promise;
    h.owner.cancel(context, { turnId: TURN_A });
    next.resolve();
    expect(completed(await started).loopResult?.stoppedReason).toBe("aborted");
    expect(abortChatStream).not.toHaveBeenCalled();
    expect(h.sends).toHaveLength(1);
  });

  it("送信を切る口が無い時は、回を始めない", async () => {
    const h = harness({ nativeMemoryMethods: { abortChatStream: undefined } });
    const { context } = h.newContext();
    expect(await h.owner.start(context, startRequest(TURN_A))).toMatchObject({
      status: "refused",
      reason: "unsupported",
    });
    expect(h.sends).toEqual([]);
    expect(h.appended).toEqual([]);
  });

  it("停止していない回に届いた停止の印は、失敗として伝える", async () => {
    const h = harness({
      sendError: () => new Error(AI_REQUEST_STOPPED_BY_USER),
    });
    const { context } = h.newContext();
    await expect(h.owner.start(context, startRequest(TURN_A))).rejects.toThrow(
      AI_REQUEST_STOPPED_BY_USER,
    );
    expect(h.terminalsOf().map(({ eventType }) => eventType)).toEqual([
      "execution.failed",
    ]);
  });

  it("中止の依頼が失敗しても、回は停止として終わる", async () => {
    const h = harness({
      native: "hold",
      nativeMemoryMethods: {
        abortChatStream: async () => {
          throw new Error("abort failed");
        },
      },
    });
    const { context } = h.newContext();
    const started = h.owner.start(context, startRequest(TURN_A));
    started.catch(() => undefined);
    await flush();
    h.owner.cancel(context, { turnId: TURN_A });
    h.nativeSends[0]!.resolve(JSON.stringify(RESPONSE));
    await expect(started).rejects.toThrow(/MASTRA_AGENT_TURN_CANCELLED/);
  });

  it("停止は、別の会話の送信と、次の回の送信を切らない", async () => {
    const abortChatStream = vi.fn(async () => true);
    const h = harness({
      native: "hold",
      nativeMemoryMethods: { abortChatStream },
    });
    const { context } = h.newContext();
    const start = (chatSessionId: string) => {
      const turnId = uuid();
      const result = h.owner.start(context, {
        ...startRequest(turnId),
        chatSessionId,
      });
      result.catch(() => undefined);
      return { turnId, result };
    };
    const stopped = start("session-stopped");
    await flush();
    const other = start("session-other");
    await flush();
    h.owner.cancel(context, { turnId: stopped.turnId });
    h.nativeSends[0]!.reject(new Error(AI_REQUEST_STOPPED_BY_USER));
    await expect(stopped.result).rejects.toThrow(/MASTRA_AGENT_TURN_CANCELLED/);
    const next = start("session-stopped");
    await flush();
    for (const send of h.nativeSends.slice(1))
      send.resolve(JSON.stringify(RESPONSE));
    completed(await other.result);
    completed(await next.result);
    expect(abortChatStream).toHaveBeenCalledExactlyOnceWith(
      h.sends[0]!.args.auditContext.executionId,
    );
  });

  it("returns an aborted aggregate when Stop lands during the second send", async () => {
    const abortChatStream = vi.fn(async () => true);
    const h = harness({
      native: "hold",
      nativeMemoryMethods: { abortChatStream },
      runTurn: async (input) => {
        const request = auditRequestFor(input);
        await sendPreparedRequest(input, request, 0);
        await sendPreparedRequest(input, request, 1);
      },
    });
    const { context } = h.newContext();
    const started = h.owner.start(context, startRequest(TURN_A));
    started.catch(() => undefined);
    await flush();
    expect(h.sends).toHaveLength(1);
    const partial = responseWith("tool_use", "partial", ["get_scene"]);
    h.nativeSends[0]!.resolve(JSON.stringify(partial));
    await vi.waitFor(() => expect(h.sends).toHaveLength(2));
    expect(h.owner.cancel(context, { turnId: TURN_A })).toMatchObject({
      status: "ok",
      found: true,
    });
    expect(abortChatStream).toHaveBeenCalledExactlyOnceWith(
      h.sends[1]!.args.auditContext.executionId,
    );
    h.nativeSends[1]!.reject(new Error(AI_REQUEST_STOPPED_BY_USER));

    const result = completed(await started);
    expect(result.response).toEqual(partial);
    expect(result.loopResult).toMatchObject({
      stoppedReason: "aborted",
      finalText: "partial",
    });
    expect(h.sends).toHaveLength(2);
    expect(h.terminalsOf().map(({ eventType }) => eventType)).toEqual([
      "execution.succeeded",
      "execution.cancelled",
    ]);
    expect(
      progressDeliveries
        .map(
          ([, , payload]) =>
            (payload as { event?: { kind?: string } }).event?.kind,
        )
        .filter((kind) => kind === "stopped"),
    ).toHaveLength(1);
  });

  it("only the sender that started a turn (in its own window) can stop it", async () => {
    const h = harness({ native: "hold" });
    const owner = h.newContext();
    const started = h.owner.start(owner.context, startRequest(TURN_A));
    started.catch(() => undefined);
    await flush();
    const stranger = h.newContext();
    expect(
      (
        h.owner.cancel(stranger.context, { turnId: TURN_A }) as {
          found: boolean;
        }
      ).found,
    ).toBe(false);
    expect(
      (
        h.owner.cancel(
          { ...owner.context, win: new FakeWindow(99) },
          { turnId: TURN_A },
        ) as { found: boolean }
      ).found,
    ).toBe(false);
    expect(
      (h.owner.cancel(owner.context, { turnId: uuid() }) as { found: boolean })
        .found,
    ).toBe(false);
    h.nativeSends[0]!.resolve(JSON.stringify(RESPONSE));
    completed(await started);
  });
});

describe("a sender that is gone (DR-MP3-7)", () => {
  for (const [label, trigger] of [
    [
      "destroyed",
      (c: { sender: FakeSender; win: FakeWindow }) =>
        c.sender.emit("destroyed"),
    ],
    [
      "render-process-gone",
      (c: { sender: FakeSender; win: FakeWindow }) =>
        c.sender.emit("render-process-gone"),
    ],
    [
      "a main-frame navigation (a reload)",
      (c: { sender: FakeSender; win: FakeWindow }) =>
        c.sender.emit("did-start-navigation", {
          isMainFrame: true,
          isSameDocument: false,
        }),
    ],
    [
      "the window's closed",
      (c: { sender: FakeSender; win: FakeWindow }) => c.win.emit("closed"),
    ],
  ] as const) {
    it(`${label}: the start settles at once, one ambiguous terminal is written, and the late Native settle is dropped`, async () => {
      const h = harness({ native: "hold" });
      const c = h.newContext();
      const started = h.owner.start(c.context, startRequest(TURN_A));
      const outcome = started.then(
        () => "resolved",
        (error: Error) => error.message,
      );
      await flush();
      trigger(c);
      expect(await outcome).toMatch(/MASTRA_AGENT_TURN_ABORTED: sender-gone/);
      await flush();
      const terminals = h.terminalsOf();
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.payload).toMatchObject({
        remoteOutcome: "unknown",
        conservative: true,
        captureState: "partial",
        responseObserved: false,
      });
      // Native's send was not stopped; the slot is held until it settles.
      expect(h.owner.activeTurnCount()).toBe(0);
      expect(h.owner.slotsInUse()).toBe(1);
      h.nativeSends[0]!.resolve(JSON.stringify(RESPONSE));
      await flush();
      expect(h.terminalsOf()).toHaveLength(1);
      expect(h.types().filter((t) => t === "execution.completed")).toHaveLength(
        0,
      );
      expect(h.owner.slotsInUse()).toBe(0);
      // No listener is left on the sender or the window.
      expect(c.sender.listenerCount("destroyed")).toBe(0);
      expect(c.sender.listenerCount("did-start-navigation")).toBe(0);
      expect(c.win.listenerCount("closed")).toBe(0);
    });
  }

  it("a sub-frame navigation and a same-document change do not end the turn; the listeners go with the turn", async () => {
    const h = harness({ native: "hold" });
    const c = h.newContext();
    const started = h.owner.start(c.context, startRequest(TURN_A));
    started.catch(() => undefined);
    await flush();
    c.sender.emit("did-start-navigation", { isMainFrame: false });
    c.sender.emit("did-start-navigation", {
      isMainFrame: true,
      isSameDocument: true,
    });
    await flush();
    expect(h.owner.activeTurnCount()).toBe(1);
    h.nativeSends[0]!.resolve(JSON.stringify(RESPONSE));
    completed(await started);
    expect(c.sender.listenerCount("destroyed")).toBe(0);
    expect(c.sender.listenerCount("render-process-gone")).toBe(0);
    expect(c.sender.listenerCount("did-start-navigation")).toBe(0);
    expect(c.win.listenerCount("closed")).toBe(0);
  });

  it("an identity that is replaced before the send (a workspace or epoch change) stops the send: Native is never called", async () => {
    const h = harness({ native: "hold" });
    const c = h.newContext();
    // Revoke the identity while the settings are being read (the await before the send).
    const owner = h.owner;
    const original = c.context.callerIdentity as object;
    const started = owner.start(c.context, startRequest(TURN_A));
    const outcome = started.then(
      () => "resolved",
      (error: Error) => error.message,
    );
    h.issued.delete(original);
    expect(await outcome).toMatch(
      /MASTRA_AGENT_TURN_ABORTED: workspace-switch/,
    );
    expect(h.sends).toHaveLength(0);
  });
});

describe("restricted: the egress participant (DR-MP3-11)", () => {
  it("closes admission, asks Native to stop what is in Native (reserved), and returns once the terminal is written", async () => {
    const h = harness({ native: "hold" });
    const c = h.newContext();
    const started = h.owner.start(c.context, startRequest(TURN_A));
    const outcome = started.then(
      () => "resolved",
      (error: Error) => error.message,
    );
    await flush();
    const abortNativeInFlight = vi.fn(() => true);
    await h.owner.quiesceForProfileEgress({ abortNativeInFlight });
    expect(abortNativeInFlight).toHaveBeenCalledTimes(1);
    expect(h.terminalsOf()).toHaveLength(1);
    expect(h.terminalsOf()[0]?.payload).toMatchObject({
      remoteOutcome: "unknown",
    });
    expect(await outcome).toMatch(/ABORTED: restricted/);
    // One-way: nothing new is admitted.
    expect(
      refusalReason(await h.owner.start(c.context, startRequest(uuid()))),
    ).toBe("restricted");
    // Native's late settle changes nothing.
    h.nativeSends[0]!.resolve(JSON.stringify(RESPONSE));
    await flush();
    expect(h.terminalsOf()).toHaveLength(1);
  });

  it("with no turn it does not touch Native's stop (the launch's stage 5 stays where it is)", async () => {
    const h = harness();
    const abortNativeInFlight = vi.fn(() => true);
    await h.owner.quiesceForProfileEgress({ abortNativeInFlight });
    expect(abortNativeInFlight).not.toHaveBeenCalled();
    expect(h.appended).toHaveLength(0);
  });

  it("a turn that is not yet in Native is aborted without Native's stop", async () => {
    const h = harness({ native: "hold" });
    const c = h.newContext();
    h.appendBehavior.hang = deferred<void>();
    const started = h.owner.start(c.context, startRequest(TURN_A));
    started.catch(() => undefined);
    await flush();
    const abortNativeInFlight = vi.fn(() => true);
    const quiesce = h.owner.quiesceForProfileEgress({ abortNativeInFlight });
    h.appendBehavior.hang.resolve();
    await quiesce;
    expect(abortNativeInFlight).not.toHaveBeenCalled();
    expect(h.sends).toHaveLength(0);
    // The begin batch finished first, then the terminal: never start-only.
    expect(h.types()).toEqual([
      "execution.started",
      "request.prepared",
      "execution.failed",
    ]);
  });

  it("a terminal that cannot be written fails the quiesce (the activation fails closed)", async () => {
    const held = deferred<string>();
    const memoryOwner = new MemoryRuntimeOwner({
      memoryMessageWrite: () => held.promise,
    } as unknown as NativeMemoryBackend);
    const wait = vi.spyOn(memoryOwner, "waitForIdle");
    const pending = memoryOwner.withTurn(
      () => {},
      (backend) => backend.memoryMessageWrite({}),
    );
    const h = harness({
      native: "hold",
      memoryOwner,
      memoryRunRecorder: admittedMemoryRun,
    });
    const c = h.newContext();
    const started = h.owner.start(c.context, startRequest(TURN_A));
    started.catch(() => undefined);
    await flush();
    h.appendBehavior.fail = true;
    await expect(
      h.owner.quiesceForProfileEgress({ abortNativeInFlight: () => true }),
    ).rejects.toThrow();
    // Terminal failure releases the quiesce's wait, not the Native command.
    await expect(wait.mock.results[0]!.value.settled).resolves.toBeUndefined();
    expect(memoryOwner.inFlight).toBe(1);
    held.resolve("late");
    await expect(pending).rejects.toThrow("ADAPTER_CLOSED");
    expect(memoryOwner.inFlight).toBe(0);
  });

  it("the profile gate's own state also stops a send: a turn that began is ended at the send", async () => {
    const h = harness({ native: "hold" });
    const c = h.newContext();
    h.appendBehavior.hang = deferred<void>();
    const started = h.owner.start(c.context, startRequest(TURN_A));
    const outcome = started.then(
      () => "resolved",
      (error: Error) => error.message,
    );
    await flush();
    h.profile.activating = true;
    h.appendBehavior.hang.resolve();
    expect(await outcome).toMatch(/ABORTED: restricted/);
    expect(h.sends).toHaveLength(0);
  });
});

describe("workspace lifecycle with the optional M participant", () => {
  function memoryRun() {
    let running = true;
    return {
      memoryOwner: new MemoryRuntimeOwner({} as NativeMemoryBackend),
      memoryRunRecorder: {
        resolveMastraMemoryRun: () => (running ? "trusted-run" : undefined),
      },
      revoke: () => {
        running = false;
      },
    };
  }

  function generateSummary(role: MastraSummaryRoleInput, signal?: AbortSignal) {
    const { model } = createAgentLanguageModel({
      audit: role.audit,
      send: role.send,
      assertSendAllowed: role.assertSendAllowed,
      originalTools: [],
      fixedRequestOptions: {
        route: role.route,
        systemCacheSegments: null,
        systemVolatileTail: null,
      },
    });
    return model.doGenerate({
      prompt: [
        { role: "user", content: [{ type: "text", text: "synthetic" }] },
      ],
      abortSignal: signal,
    });
  }

  for (const name of ["observer", "reflector"] as const) {
    it.each([
      ["ollama", "qwen3", null],
      ["openai-compatible", "test-model", null],
      ["openai-compatible", "test-model", "responses"],
      ["sakana", "fugu", null],
      ["sakana", "fugu", "responses"],
      ["ai-novelist", "spiko_ultra", "v1"],
    ] as const)(
      `記憶の ${name}：%s / %s / %s の Native 第1引数は従来の固定経路と一致する`,
      async (provider, model, apiVariant) => {
        const selection = {
          provider,
          model,
          apiVariant,
          endpointId: provider === "openai-compatible" ? "test-endpoint" : null,
          expectedOllamaEndpoint:
            provider === "ollama" ? "http://127.0.0.1:11434" : null,
        };
        const capture = async (legacy: boolean) => {
          const request = startRequest(TURN_A);
          // 製品の入口は広げず、検証後の Main の境界から試す。
          if (!legacy)
            Object.assign(request.route, selection, {
              resolvedToolProtocol: "native",
            });
          const authorize = vi.fn(async () => {});
          const send = vi.fn(async (_args: unknown) =>
            JSON.stringify(RESPONSE),
          );
          let id = 0;
          const h = harness({
            ...memoryRun(),
            randomUUID: () =>
              `00000000-0000-4000-8000-${String(++id).padStart(12, "0")}`,
            getSettings: () =>
              JSON.stringify({
                provider: request.route.provider,
                model: request.route.model,
                openaiCompatibleEndpoints: [{ id: "test-endpoint" }],
              }),
            nativeMemoryMethods: {
              authorMemorySettingsGet: async () =>
                JSON.stringify({
                  observationalMemory: true,
                  semanticRecall: false,
                  workingMemory: false,
                  memoryModel: "",
                }),
              mastraMemoryAuthorizeSend: authorize,
              mastraMemoryAppendAuditBatch: async () => '{"insertedCount":1}',
              sendChatMessage: send,
            },
            async beforeModel(input) {
              const role = input.memory?.summary?.[name];
              if (!role) throw new Error("expected summary model");
              if (legacy) {
                await generateSummary(role, input.signal);
                return;
              }
              const { createSummaryModel } =
                await import("./mastra/agentRuntime.js");
              await createSummaryModel(`memory_${name}`, role).doGenerate({
                prompt: [
                  {
                    role: "user",
                    content: [{ type: "text", text: "synthetic" }],
                  },
                ],
                abortSignal: input.signal,
              });
            },
          });
          const { context, identity } = h.newContext();
          completed(await h.owner.start(context, request));
          expect(authorize).toHaveBeenCalledTimes(3);
          expect(send).toHaveBeenCalledTimes(1);
          const args = send.mock.calls[0]![0] as AgentWireArgs;
          expect(args).toMatchObject({
            callerIdentity: identity,
            tools: [],
            auditContext: { pathId: `memory_${name}` },
          });
          if (!legacy)
            expect(authorize).toHaveBeenLastCalledWith(
              `memory_${name}`,
              selection,
            );
          return args;
        };
        const legacy = await capture(true);
        expect(JSON.stringify(await capture(false))).toBe(
          JSON.stringify({ ...legacy, ...selection }),
        );
      },
    );
  }

  it.each([
    "missing",
    "revoked",
    "observer-only",
    "current",
    "agent-off",
  ] as const)(
    "admits scoped background sends only with current consent (%s)",
    async (consent) => {
      const agentOff = consent === "agent-off";
      let allowed = consent !== "missing";
      const authorize = vi.fn(async (role: string) => {
        if (
          !allowed ||
          (consent === "observer-only" && role === "memory_reflector")
        )
          throw new Error("MASTRA_MEMORY_CONSENT_REQUIRED");
      });
      const append = vi.fn(async () => JSON.stringify({ insertedCount: 1 }));
      const send = vi.fn(async () => JSON.stringify(RESPONSE));
      const h = harness({
        ...memoryRun(),
        nativeMemoryMethods: {
          authorMemorySettingsGet: vi.fn(async () =>
            JSON.stringify({
              observationalMemory: true,
              semanticRecall: false,
              workingMemory: true,
              memoryModel: "background-model",
            }),
          ),
          mastraMemoryAuthorizeSend: authorize,
          mastraMemoryAppendAuditBatch: append,
          sendChatMessage: send,
          abortChatStream: async () => true,
          sendChatMessageStream: async (args) => {
            h.owner.handleBackendEvent("chat:stream-done", {
              streamId: (args as { streamId: string }).streamId,
              stop_reason: "end_turn",
            });
          },
        },
        async beforeModel(input) {
          expect(input.memory?.authorWorkingMemoryEnabled).toBe(true);
          const summary = input.memory?.summary;
          if (consent === "missing") {
            expect(summary).toBeUndefined();
            return;
          }
          if (!summary) throw new Error("expected summary models");
          if (consent === "revoked") allowed = false;
          for (const [name, role] of [
            ["observer", summary.observer],
            ["reflector", summary.reflector],
          ] as const) {
            const context = { sendIndex: 0, previous: null };
            if (
              consent === "revoked" ||
              (consent === "observer-only" && name === "reflector")
            ) {
              await expect(role.assertSendAllowed(context)).rejects.toThrow();
              continue;
            }
            await role.assertSendAllowed(context);
            const request = auditRequestFor({ ...input, route: role.route });
            const handle = await role.audit.begin(request);
            expect(handle.auditContext.pathId).toBe(`memory_${name}`);
            await role.audit.dispatched(handle);
            const response = await role.send(
              { ...request, auditContext: handle.auditContext },
              { signal: input.signal },
            );
            await role.audit.complete(handle, {
              response,
              usage: {
                inputTokens: 1,
                outputTokens: 1,
                cacheReadTokens: null,
                cacheWriteTokens: null,
                cost: null,
                stopReason: response.stopReason,
              },
            });
          }
        },
      });
      const { context, identity } = h.newContext();
      const request = startRequest(TURN_A, agentOff ? { agentOff: true } : {});
      completed(await h.owner.start(context, request));

      expect(h.sends).toHaveLength(agentOff ? 0 : 1);
      if (consent === "current" || consent === "observer-only" || agentOff) {
        const expectedSends = consent === "observer-only" ? 1 : 2;
        for (const call of send.mock.calls)
          expect(call).toMatchObject([
            expect.objectContaining({ provider: request.route.provider }),
            expect.anything(),
            expect.anything(),
          ]);
        expect(append).toHaveBeenCalledTimes(3 * expectedSends);
        expect(send).toHaveBeenCalledTimes(expectedSends);
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({
            model: "background-model",
            callerIdentity: identity,
            auditContext: expect.objectContaining({
              pathId: "memory_observer",
              projectId: PROJECT_ID,
              expectedWorkspacePath: WORKSPACE,
            }),
          }),
          { provider: "anthropic" },
          "key-1",
        );
        expect(authorize).toHaveBeenCalledWith(
          "memory_reflector",
          expect.objectContaining({ model: "background-model" }),
        );
      } else {
        expect(append).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["observer", "reflector"] as const)(
    "quit closes a dispatched %s send exactly once before its response returns",
    async (name) => {
      const dispatched = deferred<void>();
      const response = deferred<string>();
      const runtimeSettled = deferred<unknown>();
      const rows: AiAuditEventInput[] = [];
      const h = harness({
        ...memoryRun(),
        nativeMemoryMethods: {
          authorMemorySettingsGet: async () =>
            JSON.stringify({
              observationalMemory: true,
              semanticRecall: false,
              workingMemory: false,
              memoryModel: "",
            }),
          mastraMemoryAuthorizeSend: async () => undefined,
          async mastraMemoryAppendAuditBatch(_workspace, _project, events) {
            const batch = events as AiAuditEventInput[];
            rows.push(...batch);
            return JSON.stringify({ insertedCount: batch.length });
          },
          sendChatMessage: () => {
            dispatched.resolve();
            return response.promise;
          },
        },
        async runTurn(input) {
          try {
            const role = input.memory?.summary?.[name];
            if (!role) throw new Error("expected summary model");
            await generateSummary(role, input.signal);
            runtimeSettled.resolve(null);
          } catch (error) {
            runtimeSettled.resolve(error);
            throw error;
          }
        },
      });
      const turn = h.owner.start(h.newContext().context, startRequest(TURN_A));
      const ended = turn.catch((error: Error) => error.message);
      try {
        await Promise.race([
          dispatched.promise,
          ended.then((value) => {
            throw new Error(
              "turn ended before the send: " + JSON.stringify(value),
            );
          }),
        ]);
        await h.owner.shutdown();
        expect(await ended).toContain("ABORTED: quit");
        expect(rows.map((row) => row.eventType)).toEqual([
          "execution.started",
          "request.prepared",
          "request.dispatched",
          "execution.failed",
        ]);
        expect(
          rows.every(
            (row) =>
              row.pathId === `memory_${name}` &&
              row.executionId === rows[0]!.executionId,
          ),
        ).toBe(true);
        expect(rows.at(-1)?.payload).toMatchObject({
          remoteOutcome: "unknown",
          responseObserved: false,
        });
      } finally {
        response.resolve(JSON.stringify(RESPONSE));
      }
      expect(await runtimeSettled.promise).toMatchObject({
        kind: "send-failed",
        origin: { message: "MASTRA_AGENT_TURN_ABORTED: quit" },
      });
      expect(rows).toHaveLength(4);
    },
  );

  it.each([
    ["quit", "observer"],
    ["quit", "reflector"],
    ["workspace-switch", "observer"],
    ["workspace-switch", "reflector"],
  ] as const)(
    "%s waits for the owner's single ambiguous %s terminal in the old workspace",
    async (cause, name) => {
      const { InMemoryStore } = await import("@mastra/core/storage");
      const { Memory } = await import("@mastra/memory");
      const memory = new Memory({
        storage: new InMemoryStore(),
        options: {
          generateTitle: false,
          observationalMemory: {
            scope: "thread",
            retrieval: false,
            observation: { bufferTokens: false },
          },
        },
      });
      const engine = await memory.omEngine;
      if (!engine) throw new Error("expected observational memory");
      vi.useFakeTimers();

      const dispatched = deferred<void>();
      const response = deferred<string>();
      const terminalStarted = deferred<void>();
      const commitTerminal = deferred<void>();
      const lateFailure = deferred<void>();
      const summaryDone = deferred<unknown>();
      const rows: AiAuditEventInput[] = [];
      const terminalWorkspaces: string[] = [];
      const request = startRequest(TURN_A);
      // This Memory is separate from the owner. settled() sets up the scenario.
      // The assertions on the owner check slot ownership and terminal ordering.
      engine.trackBackgroundWork(dispatched.promise, {
        threadId: request.chatSessionId,
      });
      const h = harness({
        ...memoryRun(),
        nativeMemoryMethods: {
          authorMemorySettingsGet: async () =>
            JSON.stringify({
              observationalMemory: true,
              semanticRecall: false,
              workingMemory: false,
              memoryModel: "",
            }),
          mastraMemoryAuthorizeSend: async () => undefined,
          async mastraMemoryAppendAuditBatch(workspace, _project, events) {
            const batch = events as AiAuditEventInput[];
            if (batch.some((row) => row.eventType === "execution.failed")) {
              terminalStarted.resolve();
              await commitTerminal.promise;
              terminalWorkspaces.push(workspace);
            }
            rows.push(...batch);
            return JSON.stringify({ insertedCount: batch.length });
          },
          sendChatMessage: () => {
            dispatched.resolve();
            return response.promise;
          },
        },
        async beforeModel(input) {
          const role = input.memory?.summary?.[name];
          if (!role) throw new Error("expected summary model");
          const fail = role.audit.fail;
          vi.spyOn(role.audit, "fail").mockImplementation((handle, error) => {
            const write = fail(handle, error);
            lateFailure.resolve();
            return write;
          });
          const summary = generateSummary(role);
          void summary.then(summaryDone.resolve, summaryDone.resolve);
          await Promise.race([dispatched.promise, summary]);
        },
      });

      try {
        await expect(
          h.owner.start(h.newContext().context, request),
        ).resolves.toMatchObject({ status: "completed" });
        await memory.settled();
        const summarySettled = vi.fn();
        void summaryDone.promise.then(summarySettled);
        await vi.advanceTimersByTimeAsync(0);
        expect(summarySettled).not.toHaveBeenCalled();
        expect(rows.map((row) => row.eventType)).toEqual([
          "execution.started",
          "request.prepared",
          "request.dispatched",
        ]);

        const lifecycleDone = vi.fn();
        const finishing = (
          cause === "quit"
            ? h.owner.shutdown()
            : h.owner.quiesceForWorkspaceSwitch()
        ).then((lease) => {
          lifecycleDone(rows.length);
          return lease;
        });
        await Promise.race([terminalStarted.promise, finishing]);
        expect(lifecycleDone).not.toHaveBeenCalled();

        expect(h.owner.slotsInUse()).toBe(1);
        response.resolve(JSON.stringify(RESPONSE));
        await lateFailure.promise;
        await vi.advanceTimersByTimeAsync(0);
        expect(lifecycleDone).not.toHaveBeenCalled();
        expect(summarySettled).not.toHaveBeenCalled();

        commitTerminal.resolve();
        const lease = await finishing;
        expect(h.owner.slotsInUse()).toBe(0);
        expect(lifecycleDone).toHaveBeenCalledExactlyOnceWith(4);
        expect(terminalWorkspaces).toEqual([WORKSPACE]);
        expect(await summaryDone.promise).toMatchObject({
          kind: "send-failed",
        });
        expect(rows.map((row) => row.eventType)).toEqual([
          "execution.started",
          "request.prepared",
          "request.dispatched",
          "execution.failed",
        ]);
        expect(rows.at(-1)).toMatchObject({
          executionId: rows[0]!.executionId,
          pathId: `memory_${name}`,
          payload: {
            remoteOutcome: "unknown",
            responseObserved: false,
            error: {
              name: "AgentTurnAmbiguousOutcome",
              message: expect.stringContaining(cause),
            },
          },
        });
        await lease?.resume(true);
      } finally {
        response.resolve(JSON.stringify(RESPONSE));
        commitTerminal.resolve();
      }
    },
  );

  it("keeps both terminal writes owned when the chat append fails during a forced stop", async () => {
    const begun = deferred<void>();
    const finishRuntime = deferred<void>();
    const finishBackgroundTerminal = deferred<void>();
    const writingBackgroundTerminal = deferred<void>();
    const h = harness({
      ...memoryRun(),
      nativeMemoryMethods: {
        authorMemorySettingsGet: async () =>
          JSON.stringify({
            observationalMemory: true,
            semanticRecall: false,
            workingMemory: false,
            memoryModel: "",
          }),
        mastraMemoryAuthorizeSend: async () => undefined,
        async mastraMemoryAppendAuditBatch(_workspace, _project, events) {
          if (
            (events as AiAuditEventInput[]).some(
              (e) => e.eventType === "execution.failed",
            )
          ) {
            writingBackgroundTerminal.resolve();
            await finishBackgroundTerminal.promise;
          }
          return JSON.stringify({ insertedCount: 1 });
        },
      },
      async runTurn(input) {
        const summary = input.memory?.summary;
        if (!summary) throw new Error("expected summary models");
        await input.audit.begin(auditRequestFor(input));
        await summary.observer.audit.begin(auditRequestFor(input));
        begun.resolve();
        await finishRuntime.promise;
      },
    });
    const { context } = h.newContext();
    const started = h.owner.start(context, startRequest(TURN_A));
    const ended = started.catch((error: Error) => error.message);
    await begun.promise;
    h.appendBehavior.fail = true;
    const quiesce = h.owner.quiesceForProfileEgress();
    const outcome = quiesce.catch((error: Error) => error.message);
    try {
      await writingBackgroundTerminal.promise;
      finishRuntime.resolve();
      const settled = vi.fn();
      void outcome.then(settled);
      await flush();
      expect(settled).not.toHaveBeenCalled();
    } finally {
      finishRuntime.resolve();
      finishBackgroundTerminal.resolve();
    }
    expect(await outcome).toContain("append failed");
    expect(await ended).toContain("ABORTED: restricted");
  });

  it("the admitted SDK turn holds this conversation against an author clear from another window", async () => {
    const h = harness({ native: "hold", ...memoryRun() });
    const context = h.newContext().context;
    const otherWindow = h.newContext().context;
    const request = startRequest(TURN_A);
    const turn = h.owner.start(context, request);
    await vi.waitFor(() => expect(h.nativeSends).toHaveLength(1));
    const clear = vi.fn(async () => "cleared");
    await expect(
      h.owner.withObservationClear!(
        otherWindow.callerIdentity,
        request.projectId,
        request.chatSessionId,
        clear,
      ),
    ).rejects.toThrow("MEMORY_ADMISSION_CLOSED");
    expect(clear).not.toHaveBeenCalled();
    h.nativeSends[0]!.resolve(JSON.stringify(RESPONSE));
    await expect(turn).resolves.toMatchObject({ status: "completed" });
    await expect(
      h.owner.withObservationClear!(
        otherWindow.callerIdentity,
        request.projectId,
        request.chatSessionId,
        clear,
      ),
    ).resolves.toBe("cleared");
  });

  it.each([false, true])(
    "sender loss releases the SDK scope while preserving an issued Native write (%s)",
    async (hasNativeWrite) => {
      const model = deferred<void>();
      const entered = deferred<ScopedMemoryBackend>();
      const native = deferred<string>();
      const write = vi.fn(() => native.promise);
      const h = harness({
        memoryRunRecorder: admittedMemoryRun,
        memoryOwner: new MemoryRuntimeOwner({
          memoryMessageWrite: write,
        } as unknown as NativeMemoryBackend),
        runTurn: async (input) => {
          entered.resolve(input.memory!.backend);
          await model.promise;
        },
      });
      const first = h.newContext();
      const peer = h.newContext().context;
      const request = startRequest(TURN_A);
      const started = h.owner.start(first.context, request);
      const backend = await entered.promise;
      const pending = hasNativeWrite
        ? backend.memoryMessageWrite({})
        : undefined;
      first.sender.emit("destroyed");
      await expect(started).rejects.toThrow("sender-gone");
      const clear = vi.fn(async () => "cleared");
      const clearFromPeer = () =>
        h.owner.withObservationClear!(
          peer.callerIdentity,
          request.projectId,
          request.chatSessionId,
          clear,
        );
      try {
        if (pending) {
          await expect(clearFromPeer()).rejects.toThrow(
            "MEMORY_ADMISSION_CLOSED",
          );
          expect(clear).not.toHaveBeenCalled();
          native.resolve("old write committed");
          await expect(pending).rejects.toThrow();
        }
        await expect(clearFromPeer()).resolves.toBe("cleared");
        await expect(backend.memoryMessageWrite({})).rejects.toThrow();
        expect(write).toHaveBeenCalledTimes(hasNativeWrite ? 1 : 0);
      } finally {
        model.resolve();
      }
    },
  );

  it.each(["prepare", "policy", "send", "reply", "issuer"] as const)(
    "stops a superseded M turn at the %s boundary",
    async (phase) => {
      const memory = memoryRun();
      const activate = vi.fn();
      const stage = vi.fn();
      const responseConsumed = vi.fn();
      const issueWriteCapabilities: NonNullable<
        MastraTurnOwnerOptions["issueWriteCapabilities"]
      > = vi.fn(async (sender, args, response, backend, identity, defer) => {
        const issued = await issueAgentAuthorityCapabilitiesForSender(
          sender,
          args as never,
          response,
          backend,
          identity as never,
          (publish, id) => {
            stage();
            defer!(() => {
              activate();
              publish();
            }, id);
          },
        );
        if (phase === "issuer") await Promise.resolve().then(memory.revoke);
        return issued;
      });
      const h = harness({
        ...memory,
        native: phase === "reply" ? "hold" : "immediate",
        responses: [
          {
            blocks: [
              {
                type: "tool_use",
                id: "cap",
                name: "create_foreshadow",
                input: { title: "Clue" },
              },
            ],
            stopReason: "tool_use",
          },
        ],
        issueWriteCapabilities,
        policyDbExecute: async () => {
          if (phase === "policy") await Promise.resolve().then(memory.revoke);
          return readAnswer([{ ai_policy: FULL_AI_POLICY_JSON }]);
        },
        runTurn: async (input) => {
          if (phase === "prepare") memory.revoke();
          await sendPreparedRequest(
            {
              ...input,
              send: async (...args) => {
                if (phase === "send")
                  await Promise.resolve().then(memory.revoke);
                return input.send(...args);
              },
            },
            auditRequestFor(input),
            0,
          );
          responseConsumed();
        },
      });
      const result = h.owner.start(
        h.newContext().context,
        startRequest(TURN_A),
      );
      const refusal = expect(result).rejects.toThrow(
        "MASTRA_MEMORY_RUN_MISMATCH",
      );
      if (phase === "reply") {
        await vi.waitFor(() => expect(h.nativeSends).toHaveLength(1));
        memory.revoke();
        h.nativeSends[0]!.resolve(JSON.stringify(RESPONSE));
      }
      await refusal;
      expect(h.sends).toHaveLength(
        phase === "reply" || phase === "issuer" ? 1 : 0,
      );
      expect(issueWriteCapabilities).toHaveBeenCalledTimes(
        phase === "issuer" ? 1 : 0,
      );
      expect(stage).toHaveBeenCalledTimes(phase === "issuer" ? 1 : 0);
      expect(activate).not.toHaveBeenCalled();
      expect(responseConsumed).not.toHaveBeenCalled();
      if (phase === "prepare") expect(h.dbQueries).toHaveLength(0);
    },
  );

  it("keeps the Native writer closed when M changes during capability binding", async () => {
    const memory = memoryRun();
    const write = vi.fn();
    const tool = {
      type: "tool_use",
      id: "write-call",
      name: "create_foreshadow",
      input: { title: "clue" },
    } as const;
    const bindWriteCapability = vi.fn(
      async (_command: string, payload: CommandArgs) => {
        await Promise.resolve().then(memory.revoke);
        return payload;
      },
    );
    const h = harness({
      ...memory,
      responses: [{ blocks: [tool], stopReason: "tool_use" }],
      issueWriteCapabilities: (
        sender,
        args,
        response,
        backend,
        identity,
        defer,
      ) =>
        issueAgentAuthorityCapabilitiesForSender(
          sender,
          args as never,
          response,
          backend,
          identity as never,
          defer,
        ),
      agentAuthorityRequestId,
      bindWriteCapability,
      nativeWriterMethods: { agentForeshadowCreate: write },
      runTurn: async (input) => {
        await sendPreparedRequest(input, auditRequestFor(input), 0);
        await input
          .bindings!.find((binding) => binding.name === tool.name)!
          .execute(tool.input, {
            toolCallId: tool.id,
            signal: input.signal,
          });
      },
    });
    await expect(
      h.owner.start(
        h.newContext().context,
        startRequest(TURN_A, { tools: [tool.name] }),
      ),
    ).rejects.toThrow("MASTRA_MEMORY_RUN_MISMATCH");
    expect(bindWriteCapability).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
  });

  it("accepts the pending question while its M run is waiting for the user", async () => {
    let waiting = false;
    const session = await startPendingUiQuestion("ask_user", ASK_USER_ARGS, {
      memoryOwner: new MemoryRuntimeOwner({} as NativeMemoryBackend),
      memoryRunRecorder: {
        resolveMastraMemoryRun: (_key, allowed) =>
          !waiting || allowed === "waiting_user" ? "trusted-run" : undefined,
      },
    });
    waiting = true;
    const resumed = session.pending.then((result) => {
      waiting = false;
      return result;
    });
    const answer = answerForQuestion(session.question);
    await expect(
      session.h.owner.answer(session.context, answer),
    ).resolves.toMatchObject({ status: "accepted" });
    await expect(resumed).resolves.toEqual(answer.result);
    await session.start;
  });

  it("does not deliver a UI request when M changes during its policy read", async () => {
    const memory = memoryRun();
    const sendQuestion = vi.fn(() => true);
    const h = harness({
      ...memory,
      sendQuestion,
      policyDbExecute: async () => {
        await Promise.resolve().then(memory.revoke);
        return readAnswer([{ ai_policy: FULL_AI_POLICY_JSON }]);
      },
      runTurn: async () => {
        await h.owner.requestUiTool(TURN_A, "ui-call", "get_ui_state", {});
      },
    });
    await expect(
      h.owner.start(h.newContext().context, startRequest(TURN_A)),
    ).rejects.toThrow("MASTRA_MEMORY_RUN_MISMATCH");
    expect(sendQuestion).not.toHaveBeenCalled();
    expect(h.sends).toHaveLength(0);
  });

  it("sends a body-free history failure once to this turn's window and rejects late reports", async () => {
    const memory = memoryRun();
    let report: (() => void) | undefined;
    const h = harness({
      ...memory,
      runTurn: async (input) => {
        report = input.memory!.onHistoryUnavailable!;
        report();
        report();
        await driveOwnerLoop(input);
      },
    });
    const context = h.newContext().context;
    await h.owner.start(context, startRequest(TURN_A));
    expect(() => report!()).toThrow("ADAPTER_CLOSED");
    const events = progressDeliveries.filter(
      ([, , raw]) =>
        (raw as { event: { kind: string } }).event.kind === "memory-degraded",
    );
    expect(events).toEqual([
      [
        context.sender.id,
        "mastra:agent-turn-progress",
        {
          turnId: TURN_A,
          sequence: 1,
          event: { kind: "memory-degraded", source: "history" },
        },
      ],
    ]);
  });

  it("uses only the recorder's Run for this turn and rejects a scope that outlives it", async () => {
    const memoryStepOpen = vi.fn();
    const memoryOwner = new MemoryRuntimeOwner({
      memoryStepOpen,
    } as unknown as NativeMemoryBackend);
    let currentRun: string | undefined = "trusted-run";
    const resolveMastraMemoryRun = vi.fn(() => currentRun);
    const h = harness({
      memoryOwner,
      memoryRunRecorder: { resolveMastraMemoryRun },
      nativeMemoryMethods: memorySettings(true),
      runTurn: async (input) => {
        expect(input.memory?.durableRun).toEqual({
          runId: "trusted-run",
          turnId: TURN_A,
          assistantMessageId: request.chatMessageId,
          getCounts: expect.any(Function),
        });
        currentRun = "later-run";
        await input.memory!.backend.memoryStepOpen({} as never);
      },
    });
    const c = h.newContext();
    const request = startRequest(TURN_A);
    await expect(h.owner.start(c.context, request)).rejects.toThrow(
      "MASTRA_MEMORY_RUN_MISMATCH",
    );
    expect(resolveMastraMemoryRun).toHaveBeenCalledWith({
      senderId: c.context.sender.id,
      operationId: TURN_A,
      projectId: request.projectId,
      chatSessionId: request.chatSessionId,
      assistantMessageId: request.chatMessageId,
    });
    currentRun = undefined;
    await expect(h.owner.start(c.context, request)).rejects.toThrow(
      "MASTRA_MEMORY_RUN_MISMATCH",
    );
    expect(memoryStepOpen).not.toHaveBeenCalled();
    expect(h.sends).toHaveLength(0);
  });

  it.each(["switch", "profile", "quit"] as const)(
    "refuses old commands and waits for Native on %s",
    async (cause) => {
      const held = deferred<string>();
      const started = deferred<ScopedMemoryBackend>();
      const memoryRead = vi.fn(() => held.promise);
      const memoryWrite = vi.fn();
      const memoryOwner = new MemoryRuntimeOwner({
        memoryResourceRead: memoryRead,
        memoryMessageWrite: memoryWrite,
      } as unknown as NativeMemoryBackend);
      const lateRead = deferred<unknown>();
      const h = harness({
        memoryOwner,
        memoryRunRecorder: admittedMemoryRun,
        runTurn: async (input) => {
          const memory = input.memory!;
          started.resolve(memory.backend);
          await memory.backend
            .memoryResourceRead({
              operation: "get",
              projectId: memory.projectId,
            })
            .then(lateRead.resolve, lateRead.resolve);
        },
      });
      const first = h.newContext();
      const outcome = h.owner
        .start(first.context, startRequest(TURN_A))
        .catch((e: Error) => e);
      const old = await started.promise;
      expect(memoryRead).toHaveBeenCalledOnce();
      const transition =
        cause === "switch"
          ? h.owner.quiesceForWorkspaceSwitch()
          : cause === "profile"
            ? h.owner.quiesceForProfileEgress()
            : h.owner.shutdown();
      let settled = false;
      void transition.then(() => {
        settled = true;
      });
      await expect(old.memoryMessageWrite({})).rejects.toThrow(
        "ADAPTER_CLOSED",
      );
      expect(memoryWrite).not.toHaveBeenCalled();
      expect(settled).toBe(false);
      expect(memoryOwner.inFlight).toBe(1);
      held.resolve("old workspace result");
      expect(await lateRead.promise).toEqual(new Error("ADAPTER_CLOSED"));
      const lease = await transition;
      expect(await outcome).toBeInstanceOf(Error);
      expect(memoryOwner.inFlight).toBe(0);
      expect(memoryOwner.accepting).toBe(false);
      if (lease) {
        await lease.resume(true);
        expect(memoryOwner.accepting).toBe(true);
        await expect(old.memoryMessageWrite({})).rejects.toThrow(
          "ADAPTER_CLOSED",
        );
      }
    },
  );

  it("checks the workspace binding of an outstanding Native call after the SDK turn returns", async () => {
    const held = deferred<string>();
    const nativeResult = deferred<unknown>();
    const nativeRead = vi.fn(() => held.promise);
    const memoryOwner = new MemoryRuntimeOwner({
      memoryThreadRead: nativeRead,
    } as unknown as NativeMemoryBackend);
    const h = harness({
      native: "immediate",
      memoryOwner,
      memoryRunRecorder: admittedMemoryRun,
      runTurn: async (input) => {
        void input
          .memory!.backend.memoryThreadRead({})
          .then(nativeResult.resolve, nativeResult.resolve);
        await driveOwnerLoop(input);
      },
    });
    const old = h.newContext();
    completed(await h.owner.start(old.context, startRequest(TURN_A)));
    expect(h.owner.activeTurnCount()).toBe(0);
    h.owner.handleBackendEvent("workspace:lifecycle-state", {});
    expect(memoryOwner.accepting).toBe(true);
    h.issued.delete(old.identity);
    h.owner.handleBackendEvent("workspace:opened", {});
    const fresh = h.newContext();
    expect(
      refusalReason(await h.owner.start(fresh.context, startRequest(uuid()))),
    ).toBe("busy");
    expect(nativeRead).toHaveBeenCalledOnce();
    held.resolve("old");
    expect(await nativeResult.promise).toEqual(new Error("ADAPTER_CLOSED"));
    expect(memoryOwner.accepting).toBe(true);
  });

  it("refuses a Native write when the profile becomes restricted before the participant runs", async () => {
    const ready = deferred<void>();
    const proceed = deferred<void>();
    const memoryWrite = vi.fn();
    const memoryOwner = new MemoryRuntimeOwner({
      memoryMessageWrite: memoryWrite,
    } as unknown as NativeMemoryBackend);
    const h = harness({
      memoryOwner,
      memoryRunRecorder: admittedMemoryRun,
      runTurn: async (input) => {
        ready.resolve();
        await proceed.promise;
        await input.memory!.backend.memoryMessageWrite({});
      },
    });
    const turn = h.owner
      .start(h.newContext().context, startRequest(TURN_A))
      .catch((e: Error) => e);
    await ready.promise;
    h.profile.restricted = true;
    proceed.resolve();
    expect(await turn).toBeInstanceOf(Error);
    expect(memoryWrite).not.toHaveBeenCalled();
    expect(memoryOwner.inFlight).toBe(0);
  });

  it("keeps the next M turn closed after the existing switch bound until Native settles", async () => {
    vi.useFakeTimers();
    const held = deferred<string>();
    const memoryRead = vi
      .fn()
      .mockReturnValueOnce(held.promise)
      .mockResolvedValue("new");
    const memoryOwner = new MemoryRuntimeOwner({
      memoryResourceRead: memoryRead,
    } as unknown as NativeMemoryBackend);
    const h = harness({
      memoryOwner,
      memoryRunRecorder: admittedMemoryRun,
      native: "immediate",
      runTurn: async (input) => {
        await input.memory!.backend.memoryResourceRead({});
        await driveOwnerLoop(input);
      },
    });
    const c = h.newContext();
    const first = h.owner
      .start(c.context, startRequest(TURN_A))
      .catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(memoryRead).toHaveBeenCalledTimes(1);
    const switching = h.owner.quiesceForWorkspaceSwitch();
    await vi.advanceTimersByTimeAsync(MASTRA_TURN_FORCED_BOUND_MS);
    await (await switching).resume(true);
    expect(
      refusalReason(await h.owner.start(c.context, startRequest(uuid()))),
    ).toBe("busy");
    expect(memoryRead).toHaveBeenCalledTimes(1);
    held.resolve("old");
    await vi.advanceTimersByTimeAsync(0);
    expect(await first).toBeInstanceOf(Error);
    completed(await h.owner.start(c.context, startRequest(uuid())));
    expect(memoryRead).toHaveBeenCalledTimes(2);
    expect(h.sends).toHaveLength(1);
  });
});

describe("workspace switch: the owner's lease (DR-MP3-12)", () => {
  it("aborts, writes the ambiguous terminal to the OLD workspace before it returns, refuses new turns until resume, then reopens", async () => {
    const h = harness({ native: "hold" });
    const c = h.newContext();
    const started = h.owner.start(c.context, startRequest(TURN_A));
    const outcome = started.then(
      () => "resolved",
      (error: Error) => error.message,
    );
    await flush();
    const lease = await h.owner.quiesceForWorkspaceSwitch();
    // Nothing start-only is left on the old workspace.
    expect(h.types().filter((t) => t === "execution.started")).toHaveLength(1);
    expect(h.terminalsOf()).toHaveLength(1);
    expect(h.appended.every((call) => call.path === WORKSPACE)).toBe(true);
    expect(await outcome).toMatch(/ABORTED: workspace-switch/);
    expect(
      refusalReason(await h.owner.start(c.context, startRequest(uuid()))),
    ).toBe("busy");
    await lease.resume(true);
    await lease.resume(true);
    const again = h.newContext();
    h.nativeSends.length = 0;
    const next = h.owner.start(again.context, startRequest(uuid()));
    next.catch(() => undefined);
    await flush();
    h.nativeSends.at(-1)?.resolve(JSON.stringify(RESPONSE));
    h.nativeSends[0]?.resolve(JSON.stringify(RESPONSE));
    completed(await next);
  });

  it("the switch's ambiguous terminal goes to the old workspace only, and the lease (so the next workspace's open) waits for that write", async () => {
    const NEXT_WORKSPACE = "/work/next";
    const h = harness({ native: "hold" });
    const c = h.newContext();
    const started = h.owner.start(c.context, startRequest(TURN_A));
    started.catch(() => undefined);
    await flush();
    // Hold only the appends from here on: the switch's terminal write.
    h.appendBehavior.hang = deferred<void>();
    const order: string[] = [];
    const switching = h.owner.quiesceForWorkspaceSwitch().then((lease) => {
      order.push("lease");
      return lease;
    });
    await flush();
    expect(order).toEqual([]);
    expect(h.terminalsOf()).toHaveLength(0);
    h.appendBehavior.hang.resolve();
    const lease = await switching;
    expect(order).toEqual(["lease"]);
    // The one terminal is in the old workspace; the next workspace has none.
    expect(h.terminalsOf()).toHaveLength(1);
    expect(h.appended.filter((call) => call.path === WORKSPACE)).toHaveLength(
      h.appended.length,
    );
    expect(
      h.appended.filter((call) => call.path === NEXT_WORKSPACE),
    ).toHaveLength(0);
    await lease.resume(true);
    // The next workspace's turn writes its own rows there, not the old terminal.
    const next = h.newContext();
    (next.identity as { workspaceId: string }).workspaceId = NEXT_WORKSPACE;
    const nextStart = h.owner.start(next.context, startRequest(uuid()));
    nextStart.catch(() => undefined);
    await flush();
    expect(
      h.appended.filter((call) => call.path === NEXT_WORKSPACE).length,
    ).toBeGreaterThan(0);
    expect(h.terminalsOf()).toHaveLength(1);
    for (const hold of h.nativeSends) hold.resolve(JSON.stringify(RESPONSE));
  });

  it("with no turn it writes nothing; two switches at once keep admission closed until both resume", async () => {
    const h = harness();
    const first = await h.owner.quiesceForWorkspaceSwitch();
    const second = await h.owner.quiesceForWorkspaceSwitch();
    expect(h.appended).toHaveLength(0);
    const c = h.newContext();
    await first.resume(false);
    expect(
      refusalReason(
        await h.owner.start(
          c.context,
          startRequest(uuid(), {
            messages: [{ role: "user", content: "no system" }],
          }),
        ),
      ),
    ).toBe("unsupported");
    expect(
      refusalReason(await h.owner.start(c.context, startRequest(uuid()))),
    ).toBe("busy");
    await second.resume(true);
    completed(await h.owner.start(c.context, startRequest(uuid())));
  });

  it("the wait is bounded: a terminal that never lands does not hold the switch", async () => {
    vi.useFakeTimers();
    const h = harness({
      native: "hold",
      forcedBoundMs: MASTRA_TURN_FORCED_BOUND_MS,
    });
    const c = h.newContext();
    const started = h.owner.start(c.context, startRequest(TURN_A));
    started.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    h.appendBehavior.hang = deferred<void>();
    let leased = false;
    const lease = h.owner.quiesceForWorkspaceSwitch().then((value) => {
      leased = true;
      return value;
    });
    await vi.advanceTimersByTimeAsync(MASTRA_TURN_FORCED_BOUND_MS - 1);
    expect(leased).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(leased).toBe(true);
    await (await lease).resume(false);
    expect(
      h.logs.some((m) =>
        /terminals or reads not settled within the switch bound/.test(m),
      ),
    ).toBe(true);
    h.appendBehavior.hang.resolve();
  });
});

describe("quit (DR-MP3-13)", () => {
  it("ends the turns with an ambiguous terminal each and is idempotent", async () => {
    const h = harness({ native: "hold" });
    const c = h.newContext();
    const started = h.owner.start(c.context, startRequest(TURN_A));
    started.catch(() => undefined);
    await flush();
    const first = h.owner.shutdown();
    const second = h.owner.shutdown();
    expect(second).toBe(first);
    await first;
    expect(h.terminalsOf()).toHaveLength(1);
    await h.owner.shutdown();
    expect(h.terminalsOf()).toHaveLength(1);
    // Nothing is admitted after it.
    expect(
      refusalReason(await h.owner.start(c.context, startRequest(uuid()))),
    ).toBe("unsupported");
  });

  it(`is bounded by T_quit (${MASTRA_TURN_QUIT_BOUND_MS} ms) when the append hangs, and never rejects when it fails`, async () => {
    vi.useFakeTimers();
    const h = harness({
      native: "hold",
      quitBoundMs: MASTRA_TURN_QUIT_BOUND_MS,
    });
    const c = h.newContext();
    const started = h.owner.start(c.context, startRequest(TURN_A));
    started.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    h.appendBehavior.hang = deferred<void>();
    let done = false;
    const quit = h.owner.shutdown().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(MASTRA_TURN_QUIT_BOUND_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    await quit;
    expect(done).toBe(true);
    // A start-only row remains (no recovery; the report counts it).
    expect(h.terminalsOf()).toHaveLength(0);
    h.appendBehavior.hang.resolve();

    const failing = harness({ native: "hold" });
    const d = failing.newContext();
    const second = failing.owner.start(d.context, startRequest(TURN_A));
    second.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    failing.appendBehavior.fail = true;
    await expect(failing.owner.shutdown()).resolves.toBeUndefined();
  });

  it("with no turn it returns at once", async () => {
    const h = harness();
    await expect(h.owner.shutdown()).resolves.toBeUndefined();
    expect(h.appended).toHaveLength(0);
  });
});

describe("a replaced workspace binding (the event hook)", () => {
  it("ends only the turns whose identity is no longer issued; other events and unchanged identities are ignored", async () => {
    const h = harness({ native: "hold" });
    const stays = h.newContext();
    const goes = h.newContext();
    const keep = h.owner.start(stays.context, startRequest(uuid()));
    keep.catch(() => undefined);
    const drop = h.owner.start(goes.context, startRequest(uuid()));
    const dropped = drop.then(
      () => "resolved",
      (error: Error) => error.message,
    );
    await flush();
    h.owner.handleBackendEvent("workspace:lifecycle-state", {});
    h.owner.handleBackendEvent("some:other", {});
    expect(h.owner.activeTurnCount()).toBe(2);
    h.issued.delete(goes.identity);
    h.owner.handleBackendEvent("some:other", {});
    expect(h.owner.activeTurnCount()).toBe(2);
    h.owner.handleBackendEvent("workspace:opened", { path: "/work/new" });
    expect(await dropped).toMatch(/ABORTED: workspace-switch/);
    expect(h.owner.activeTurnCount()).toBe(1);
    for (const hold of h.nativeSends) hold.resolve(JSON.stringify(RESPONSE));
    await keep;
  });
});

describe("a turn a forced abort detached is still waited for (terminal in flight)", () => {
  /** A turn in Native whose sender is then destroyed, with the terminal's append held. */
  async function detachedWithHeldTerminal() {
    const h = harness({ native: "hold" });
    const c = h.newContext();
    const started = h.owner.start(c.context, startRequest(TURN_A));
    started.catch(() => undefined);
    await flush();
    h.appendBehavior.hang = deferred<void>();
    c.sender.emit("destroyed");
    await flush();
    // The caller already settled and left the attached table.
    expect(h.owner.activeTurnCount()).toBe(0);
    return h;
  }

  it("quit waits for the terminal of a turn the sender's destruction just aborted (no start-only)", async () => {
    const h = await detachedWithHeldTerminal();
    let done = false;
    const quit = h.owner.shutdown().then(() => {
      done = true;
    });
    await flush();
    expect(done).toBe(false);
    h.appendBehavior.hang!.resolve();
    await quit;
    expect(h.terminalsOf()).toHaveLength(1);
  });

  it("a workspace switch's lease waits for it, so the terminal still reaches the old workspace", async () => {
    const h = await detachedWithHeldTerminal();
    let leased = false;
    const lease = h.owner.quiesceForWorkspaceSwitch().then((value) => {
      leased = true;
      return value;
    });
    await flush();
    expect(leased).toBe(false);
    h.appendBehavior.hang!.resolve();
    await (await lease).resume(true);
    expect(h.terminalsOf()).toHaveLength(1);
    expect(h.appended.every((call) => call.path === WORKSPACE)).toBe(true);
  });

  it("the restricted quiesce waits for it and asks Native to stop what the detached turn still has there", async () => {
    const h = await detachedWithHeldTerminal();
    const abortNativeInFlight = vi.fn(() => true);
    let done = false;
    const quiesce = h.owner
      .quiesceForProfileEgress({ abortNativeInFlight })
      .then(() => {
        done = true;
      });
    await flush();
    expect(done).toBe(false);
    expect(abortNativeInFlight).toHaveBeenCalledTimes(1);
    h.appendBehavior.hang!.resolve();
    await quiesce;
    expect(h.terminalsOf()).toHaveLength(1);
  });
});

describe("settings and key are resolved once, before the turn begins (DR-MP3-13)", () => {
  it("a turn is run with settings read once and one key resolution", async () => {
    const resolve = vi.fn(() => "key-1");
    const h = harness({ secrets: { resolveApiKeyForRequest: resolve } });
    const { context } = h.newContext();
    completed(await h.owner.start(context, startRequest(TURN_A)));
    expect(h.settingsReads.count).toBe(1);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith(
      { provider: "anthropic" },
      "anthropic",
      null,
    );
  });

  it("no key: the Agent is not run, nothing is sent, no audit row is begun, nothing is logged, and the start is ok:false with the reason", async () => {
    let ran = 0;
    const h = harness({
      secrets: {
        resolveApiKeyForRequest: () => {
          throw new Error("No API key configured for anthropic");
        },
      },
      loadRuntime: async () => ({
        createMastraAgentRuntime: () => ({
          runTurn: async () => {
            ran += 1;
          },
        }),
      }),
    });
    const { context } = h.newContext();
    await expect(h.owner.start(context, startRequest(TURN_A))).rejects.toThrow(
      "No API key configured for anthropic",
    );
    expect(ran).toBe(0);
    expect(h.sends).toHaveLength(0);
    expect(h.appended).toHaveLength(0);
    expect(h.settingsReads.count).toBe(1);
    expect(h.logs).toEqual([]);
    expect(h.owner.activeTurnCount()).toBe(0);
    expect(h.owner.slotsInUse()).toBe(0);
  });

  it.each([
    ["登録なし", []],
    ["別の接続先だけを登録", [{ id: "y" }]],
  ] as const)(
    "%s：未登録の指定先 x は監査と送信の前に断る",
    async (_, openaiCompatibleEndpoints) => {
      const provider = "openai-compatible";
      const h = harness({
        getSettings: () =>
          JSON.stringify({ provider, openaiCompatibleEndpoints }),
      });
      const request = startRequest(TURN_A);
      await expect(
        h.owner.start(h.newContext().context, {
          ...request,
          route: {
            ...request.route,
            provider,
            endpointId: "x",
            resolvedToolProtocol: "native",
          },
        }),
      ).rejects.toThrow("OpenAI-compatible endpoint is not configured");
      expect(h.appended).toHaveLength(0);
      expect(h.sends).toHaveLength(0);
    },
  );

  it("unreadable settings behave the same", async () => {
    const bad = harness({
      backend: {
        getAiSettings: async () => {
          throw new Error("settings unreadable");
        },
        aiAuditAppendBatch: async () => "{}",
        abortChatStream: async () => true,
        sendAgentMessage: async () => "{}",
      } as unknown as NapiBackendLike,
    });
    const other = bad.newContext();
    await expect(
      bad.owner.start(other.context, startRequest(uuid())),
    ).rejects.toThrow("settings unreadable");
    expect(bad.appended).toHaveLength(0);
  });
});

describe("smaller lifecycle points", () => {
  it("a runtime factory that throws is not cached either: the next start builds again", async () => {
    let calls = 0;
    const h = harness({
      loadRuntime: async () => ({
        createMastraAgentRuntime: () => {
          calls += 1;
          if (calls === 1) throw new Error("factory failed");
          return {
            runTurn: async (input: MastraAgentTurnInput) => {
              const handle = await input.audit.begin({
                messages: [],
                tools: [],
                ...input.route,
              } as unknown as AgentAuditRequest);
              await input.audit.fail(handle, new Error("stop here"));
              throw new Error("stop here");
            },
          };
        },
      }),
    });
    const { context } = h.newContext();
    await expect(h.owner.start(context, startRequest(uuid()))).rejects.toThrow(
      "factory failed",
    );
    await expect(h.owner.start(context, startRequest(uuid()))).rejects.toThrow(
      "stop here",
    );
    expect(calls).toBe(2);
  });

  it("a cancel after the dispatch row and before the send to Native ends as cancelled with no send, and the row says so", async () => {
    const h = harness({ native: "hold" });
    const { context } = h.newContext();
    h.hooks.onAppend = (types) => {
      if (types.includes("request.dispatched")) {
        h.owner.cancel(context, { turnId: TURN_A });
      }
    };
    await expect(h.owner.start(context, startRequest(TURN_A))).rejects.toThrow(
      /MASTRA_AGENT_TURN_CANCELLED/,
    );
    expect(h.sends).toHaveLength(0);
    expect(h.types()).toEqual([
      "execution.started",
      "request.prepared",
      "request.dispatched",
      "execution.cancelled",
    ]);
    expect(JSON.stringify(h.terminalsOf()[0]?.payload)).toContain(
      "before the send to Native",
    );
    expect(h.terminalsOf()[0]?.payload).not.toHaveProperty("remoteOutcome");
  });

  it("the owner carries the gate flag the router reads", () => {
    expect(harness().owner.open).toBe(true);
    expect(harness({ open: false }).owner.open).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The real profile gate: the owner is registered as the product registers it
// (`index.ts`), and a real `beginProfileActivation` runs stages 2 to 7 over it.
// ---------------------------------------------------------------------------

describe("restricted: the real activation (stage 3 of the egress gate)", () => {
  const UNRESTRICTED = {
    profileId: "profile-1",
    callerEpoch: 4,
    restricted: false,
    handlesInvalidated: false,
    inFlightStopped: true,
    sqlPolicy: nativeSqlPolicyV3(),
  };
  const RESTRICTED = {
    ...UNRESTRICTED,
    callerEpoch: 5,
    restricted: true,
    handlesInvalidated: true,
  };

  async function activationRig(options: { participantBoundMs?: number } = {}) {
    const order: string[] = [];
    const native = {
      initializeProfileEgress: async () => JSON.stringify(UNRESTRICTED),
      registerProfileEgressCaller: () => undefined,
      invalidateProfileEgressCallers: () => undefined,
      profileActivationConsume: () => undefined,
      profileActivationCommit: vi.fn(async () => {
        order.push("commit");
        return JSON.stringify(RESTRICTED);
      }),
      profileActivationAbortInFlight: vi.fn(() => {
        order.push("native-abort");
        return true;
      }),
    } as unknown as NapiBackendLike;
    const gate = await createProfileEgressGate(native, options);
    // The workspace the identity will carry (Native's `workspace:opened` event).
    gate.observeBackendEvent?.("workspace:opened", { path: WORKSPACE });
    const h = harness({ native: "hold", profile: gate });
    gate.registerMainEgressParticipant(
      "mastra-turn-owner",
      (context) => h.owner.quiesceForProfileEgress(context),
      () => h.owner.forceStopForProfileEgress(),
    );
    const sender = new FakeSender(7);
    const win = new FakeWindow(70);
    const context: MastraTurnInvokeContext = {
      sender,
      win,
      callerIdentity: gate.issueCallerIdentity(7),
    };
    const activate = () =>
      gate.beginProfileActivation!(
        consumeProfileActivation(native, "grant", 7, 70),
      );
    return { gate, h, context, activate, native, order };
  }

  it("an in-flight turn is stopped inside stage 3: Native's stop is asked once, the terminal is written before Native's commit, and the profile becomes restricted", async () => {
    const { gate, h, context, activate, native, order } = await activationRig();
    const started = h.owner.start(context, startRequest(TURN_A));
    const outcome = started.then(
      () => "resolved",
      (error: Error) => error.message,
    );
    await flush();
    expect(h.sends).toHaveLength(1);
    const real = h.appendBehavior;
    // Record the append in the same order list as Native's own calls.
    const appendTypes = () => h.types().length;
    expect(appendTypes()).toBe(3);
    const view = await activate();
    expect(view).toEqual({ state: "restricted" });
    expect(gate.restricted).toBe(true);
    expect(
      (
        native.profileActivationAbortInFlight as unknown as ReturnType<
          typeof vi.fn
        >
      ).mock.calls,
    ).toHaveLength(1);
    expect(order).toEqual(["native-abort", "commit"]);
    // The terminal is durable by the time the activation went on to the commit.
    expect(h.terminalsOf()).toHaveLength(1);
    expect(h.terminalsOf()[0]?.payload).toMatchObject({
      remoteOutcome: "unknown",
    });
    expect(await outcome).toMatch(/ABORTED: restricted/);
    // Native's send (stopped by Native's own cancel in reality) settles late: nothing is added.
    h.nativeSends[0]!.reject(new Error("cancelled by Native"));
    await flush();
    expect(h.terminalsOf()).toHaveLength(1);
    expect(real.fail).toBe(false);
    // Closed for good.
    expect(
      refusalReason(await h.owner.start(context, startRequest(uuid()))),
    ).toBe("restricted");
  });

  it("with no turn the participant asks Native for nothing: stage 5 stays where it was", async () => {
    const { gate, activate, native } = await activationRig();
    expect(await activate()).toEqual({ state: "restricted" });
    expect(gate.restricted).toBe(true);
    expect(
      (
        native.profileActivationAbortInFlight as unknown as ReturnType<
          typeof vi.fn
        >
      ).mock.calls,
    ).toHaveLength(0);
  });

  it("a terminal that cannot be written makes the activation fail closed (participant-failed), and the owner stays closed", async () => {
    const { gate, h, context, activate, native } = await activationRig();
    const started = h.owner.start(context, startRequest(TURN_A));
    started.catch(() => undefined);
    await flush();
    h.appendBehavior.fail = true;
    expect(await activate()).toEqual({
      state: "unavailable",
      reason: "participant-failed",
    });
    expect(gate.unavailable).toBe(true);
    expect(
      (native.profileActivationCommit as unknown as ReturnType<typeof vi.fn>)
        .mock.calls,
    ).toHaveLength(0);
    h.appendBehavior.fail = false;
    expect(
      refusalReason(await h.owner.start(context, startRequest(uuid()))),
    ).toBe("restricted");
  });

  it("the stop request lent to a participant is valid for stage 3 only: a kept context does nothing afterwards", async () => {
    const { gate, activate, native } = await activationRig();
    let kept: { abortNativeInFlight(): boolean } | null = null;
    gate.registerMainEgressParticipant("keeper", async (context) => {
      kept = context;
    });
    expect(await activate()).toEqual({ state: "restricted" });
    const abort =
      native.profileActivationAbortInFlight as unknown as ReturnType<
        typeof vi.fn
      >;
    expect(abort).not.toHaveBeenCalled();
    expect(kept!.abortNativeInFlight()).toBe(false);
    expect(abort).not.toHaveBeenCalled();
  });

  it("a terminal that never lands is cut by the gate's bound: unavailable (participant-timeout), the owner is force-stopped", async () => {
    const { gate, h, context, activate } = await activationRig({
      participantBoundMs: 20,
    });
    const started = h.owner.start(context, startRequest(TURN_A));
    started.catch(() => undefined);
    await flush();
    h.appendBehavior.hang = deferred<void>();
    expect(await activate()).toEqual({
      state: "unavailable",
      reason: "participant-timeout",
    });
    expect(gate.unavailable).toBe(true);
    h.appendBehavior.hang.resolve();
  });
});

// ---------------------------------------------------------------------------
// MP-4b PR-2: the read lifecycle (DR-MP4-5, threat model W11). No tool is
// connected: the tests put the real `runNativeRead` of PR-1 between a fake
// Native read and the hooks the owner hands out for an attached turn.
// ---------------------------------------------------------------------------

describe("read lifecycle: the hooks, the count and the waits (DR-MP4-5)", () => {
  /** A turn held in Native (so it stays attached), and its read hooks. */
  async function heldTurn(overrides: Parameters<typeof harness>[0] = {}) {
    const h = harness({ native: "hold", ...overrides });
    const c = h.newContext();
    const started = h.owner.start(c.context, startRequest(TURN_A));
    const outcome = started.then(
      () => "resolved",
      (error: Error) => error.message,
    );
    await flush();
    const hooks = h.owner.readHooks(TURN_A);
    expect(hooks).not.toBeNull();
    return { h, c, started, outcome, hooks: hooks! };
  }

  /** One read through PR-1's runner; `native` is the call's own promise. */
  function read(
    hooks: NonNullable<ReturnType<MastraTurnOwner["readHooks"]>>,
    native: Deferred<string>,
    timeoutMs: number | null = null,
  ) {
    const call = vi.fn(() => native.promise);
    const result = runNativeRead(call, {
      command: "db_execute",
      timeoutMs,
      hooks,
    }).then(
      (value) => ({ ok: true as const, value }),
      (error: Error) => ({ ok: false as const, error }),
    );
    return { call, result };
  }

  it("an unknown turn has no hooks, and with no read the count is 0", async () => {
    const h = harness();
    expect(h.owner.readHooks(TURN_A)).toBeNull();
    expect(h.owner.readsInFlight()).toBe(0);
  });

  it("counts a read from the send to Native's settle, and goes back to 0", async () => {
    const { h, hooks, started } = await heldTurn();
    const native = deferred<string>();
    const { call, result } = read(hooks, native);
    expect(call).toHaveBeenCalledTimes(1);
    expect(h.owner.readsInFlight()).toBe(1);
    native.resolve("rows");
    expect(await result).toEqual({ ok: true, value: "rows" });
    await flush();
    expect(h.owner.readsInFlight()).toBe(0);
    for (const hold of h.nativeSends) hold.resolve(JSON.stringify(RESPONSE));
    completed(await started);
    expect(h.owner.slotsInUse()).toBe(0);
  });

  it("a failed read settles the count too", async () => {
    const { h, hooks, started } = await heldTurn();
    const native = deferred<string>();
    const { result } = read(hooks, native);
    native.reject(new Error("native failed"));
    expect(await result).toMatchObject({ ok: false });
    await flush();
    expect(h.owner.readsInFlight()).toBe(0);
    for (const hold of h.nativeSends) hold.resolve(JSON.stringify(RESPONSE));
    await started;
  });

  it("the slot of an ended turn is held until the read settles", async () => {
    const { h, hooks, started } = await heldTurn();
    const native = deferred<string>();
    const { result } = read(hooks, native);
    for (const hold of h.nativeSends) hold.resolve(JSON.stringify(RESPONSE));
    completed(await started);
    expect(h.owner.activeTurnCount()).toBe(0);
    expect(h.owner.slotsInUse()).toBe(1);
    native.resolve("rows");
    // The turn has ended: the answer is dropped, not returned.
    expect(await result).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/READ_AFTER_END/) },
    });
    await flush();
    expect(h.owner.slotsInUse()).toBe(0);
    expect(h.owner.readsInFlight()).toBe(0);
  });

  it("a read of a turn that has ended is refused before Native is called", async () => {
    const { h, hooks, started } = await heldTurn();
    for (const hold of h.nativeSends) hold.resolve(JSON.stringify(RESPONSE));
    completed(await started);
    const { call, result } = read(hooks, deferred<string>());
    expect(await result).toMatchObject({ ok: false });
    expect(call).not.toHaveBeenCalled();
    expect(h.owner.readsInFlight()).toBe(0);
  });

  describe("assertLive: the same conditions as a send", () => {
    it("after a forced abort the read throws before Native is called", async () => {
      const { h, hooks, outcome } = await heldTurn();
      const lease = await h.owner.quiesceForWorkspaceSwitch();
      expect(await outcome).toMatch(/ABORTED: workspace-switch/);
      const { call, result } = read(hooks, deferred<string>());
      expect(await result).toMatchObject({
        ok: false,
        error: { message: expect.stringMatching(/ABORTED: workspace-switch/) },
      });
      expect(call).not.toHaveBeenCalled();
      expect(h.owner.readsInFlight()).toBe(0);
      await lease.resume(false);
    });

    it("the three states of the profile close it, and the turn is aborted as restricted", async () => {
      for (const state of [
        "restricted",
        "unavailable",
        "activating",
      ] as const) {
        const { h, hooks, outcome } = await heldTurn();
        h.profile[state] = true;
        const { call, result } = read(hooks, deferred<string>());
        expect(await result).toMatchObject({
          ok: false,
          error: { message: expect.stringMatching(/ABORTED: restricted/) },
        });
        expect(call).not.toHaveBeenCalled();
        expect(await outcome).toMatch(/ABORTED: restricted/);
        nextTurn = 0;
      }
    });

    it("an identity Main no longer issues, or a destroyed sender, closes it", async () => {
      const revoked = await heldTurn();
      revoked.h.issued.delete(revoked.c.identity);
      const first = read(revoked.hooks, deferred<string>());
      expect(await first.result).toMatchObject({
        ok: false,
        error: { message: expect.stringMatching(/ABORTED: workspace-switch/) },
      });
      expect(first.call).not.toHaveBeenCalled();

      nextTurn = 0;
      const gone = await heldTurn();
      gone.c.sender.destroyed = true;
      const second = read(gone.hooks, deferred<string>());
      expect(await second.result).toMatchObject({
        ok: false,
        error: { message: expect.stringMatching(/ABORTED: sender-gone/) },
      });
      expect(second.call).not.toHaveBeenCalled();
    });

    it("a stop the user asked for closes it too (as for a send)", async () => {
      const { h, c, hooks } = await heldTurn();
      h.owner.cancel(c.context, { turnId: TURN_A } as never);
      const { call, result } = read(hooks, deferred<string>());
      expect(await result).toMatchObject({ ok: false });
      expect(call).not.toHaveBeenCalled();
    });

    it("re-checks after the await: a forced abort while Native answers drops the result", async () => {
      const { h, hooks, outcome } = await heldTurn();
      const native = deferred<string>();
      const { result } = read(hooks, native);
      const lease = h.owner.quiesceForWorkspaceSwitch();
      native.resolve("rows");
      expect(await result).toMatchObject({
        ok: false,
        error: { message: expect.stringMatching(/ABORTED: workspace-switch/) },
      });
      expect(await outcome).toMatch(/ABORTED: workspace-switch/);
      await (await lease).resume(false);
    });
  });

  describe("the waits count the reads (one bound, no new value)", () => {
    it("a workspace switch's lease waits for a read Native still holds, then returns", async () => {
      const { h, hooks } = await heldTurn();
      const native = deferred<string>();
      const { result } = read(hooks, native);
      let leased = false;
      const lease = h.owner.quiesceForWorkspaceSwitch().then((value) => {
        leased = true;
        return value;
      });
      await flush();
      // The terminal is written; only the read holds the lease.
      expect(h.terminalsOf()).toHaveLength(1);
      expect(leased).toBe(false);
      native.resolve("rows");
      await result;
      await (await lease).resume(false);
      expect(leased).toBe(true);
      expect(h.owner.readsInFlight()).toBe(0);
    });

    it(`is cut by the forced bound (${MASTRA_TURN_FORCED_BOUND_MS} ms); the count stays until Native settles`, async () => {
      vi.useFakeTimers();
      const { h, hooks } = await heldTurn({
        forcedBoundMs: MASTRA_TURN_FORCED_BOUND_MS,
      });
      await vi.advanceTimersByTimeAsync(0);
      const native = deferred<string>();
      const { result } = read(hooks, native);
      let leased = false;
      const lease = h.owner.quiesceForWorkspaceSwitch().then((value) => {
        leased = true;
        return value;
      });
      await vi.advanceTimersByTimeAsync(MASTRA_TURN_FORCED_BOUND_MS - 1);
      expect(leased).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(leased).toBe(true);
      expect(
        h.logs.some((m) =>
          /terminals or reads not settled within the switch bound/.test(m),
        ),
      ).toBe(true);
      // Not stopped, only no longer waited for.
      expect(h.owner.readsInFlight()).toBe(1);
      expect(h.owner.slotsInUse()).toBeGreaterThan(0);
      await (await lease).resume(false);
      native.resolve("rows");
      await result;
      expect(h.owner.readsInFlight()).toBe(0);
    });

    it("quit waits for a read Native still holds", async () => {
      const { h, hooks } = await heldTurn();
      const native = deferred<string>();
      const { result } = read(hooks, native);
      let done = false;
      const quit = h.owner.shutdown().then(() => {
        done = true;
      });
      await flush();
      expect(h.terminalsOf()).toHaveLength(1);
      expect(done).toBe(false);
      native.resolve("rows");
      await result;
      await quit;
      expect(done).toBe(true);
    });

    it(`quit is cut by T_quit (${MASTRA_TURN_QUIT_BOUND_MS} ms) and never rejects`, async () => {
      vi.useFakeTimers();
      const { h, hooks } = await heldTurn({
        quitBoundMs: MASTRA_TURN_QUIT_BOUND_MS,
      });
      await vi.advanceTimersByTimeAsync(0);
      const native = deferred<string>();
      read(hooks, native);
      let done = false;
      const quit = h.owner.shutdown().then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(MASTRA_TURN_QUIT_BOUND_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      await quit;
      expect(done).toBe(true);
      expect(h.owner.readsInFlight()).toBe(1);
    });

    it("the restricted quiesce waits for a read Native still holds (inside the gate's own bound)", async () => {
      const { h, hooks } = await heldTurn();
      const native = deferred<string>();
      const { result } = read(hooks, native);
      const abortNativeInFlight = vi.fn(() => true);
      let done = false;
      const quiesce = h.owner
        .quiesceForProfileEgress({ abortNativeInFlight })
        .then(() => {
          done = true;
        });
      await flush();
      expect(done).toBe(false);
      native.resolve("rows");
      await result;
      await quiesce;
      expect(done).toBe(true);
      // Native's stop request is for the AI in flight: the held send asks for
      // it, the read does not add a second one.
      expect(abortNativeInFlight).toHaveBeenCalledTimes(1);
    });

    it("a turn a forced abort detached, whose terminal is written, is still waited for while its read is in Native", async () => {
      const { h, c, hooks } = await heldTurn();
      const native = deferred<string>();
      const { result } = read(hooks, native);
      c.sender.emit("destroyed");
      await flush();
      // The caller left, and the terminal is on the old workspace already.
      expect(h.owner.activeTurnCount()).toBe(0);
      expect(h.terminalsOf()).toHaveLength(1);
      let leased = false;
      const lease = h.owner.quiesceForWorkspaceSwitch().then((value) => {
        leased = true;
        return value;
      });
      let quitDone = false;
      const quit = h.owner.shutdown().then(() => {
        quitDone = true;
      });
      await flush();
      expect(leased).toBe(false);
      expect(quitDone).toBe(false);
      native.resolve("rows");
      await result;
      await (await lease).resume(false);
      await quit;
      expect(h.terminalsOf()).toHaveLength(1);
    });
  });

  describe("a caller timeout does not stop Native (late settle)", () => {
    it("keeps the count and the slot until the late settle, then goes back to 0", async () => {
      vi.useFakeTimers();
      const { h, hooks } = await heldTurn();
      await vi.advanceTimersByTimeAsync(0);
      const native = deferred<string>();
      const { result } = read(hooks, native, 10_000);
      expect(h.owner.readsInFlight()).toBe(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await result).toMatchObject({
        ok: false,
        error: { message: expect.stringMatching(/did not answer within/) },
      });
      // The caller gave up; Native has not answered.
      expect(h.owner.readsInFlight()).toBe(1);
      // A quiesce still has it to wait for.
      let leased = false;
      const lease = h.owner.quiesceForWorkspaceSwitch().then((value) => {
        leased = true;
        return value;
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(leased).toBe(false);
      native.resolve("late");
      await vi.advanceTimersByTimeAsync(0);
      expect(h.owner.readsInFlight()).toBe(0);
      await (await lease).resume(false);
      expect(leased).toBe(true);
      for (const hold of h.nativeSends) hold.resolve(JSON.stringify(RESPONSE));
      await vi.advanceTimersByTimeAsync(0);
      expect(h.owner.slotsInUse()).toBe(0);
    });
  });

  describe("a turn that ended normally is waited for, never aborted again (reads only)", () => {
    /** A turn that completed while a read is still in Native; the append can be made to fail first. */
    async function endedWithLateRead(failAppend = false) {
      const { h, hooks, started } = await heldTurn();
      const native = deferred<string>();
      const { result } = read(hooks, native);
      if (failAppend) h.appendBehavior.fail = true;
      for (const hold of h.nativeSends) hold.resolve(JSON.stringify(RESPONSE));
      if (failAppend) await started.catch(() => undefined);
      else completed(await started);
      await flush();
      expect(h.owner.activeTurnCount()).toBe(0);
      expect(h.owner.readsInFlight()).toBe(1);
      return { h, native, result };
    }

    it("a workspace switch waits for the read and writes no second terminal", async () => {
      const { h, native, result } = await endedWithLateRead();
      const before = h.types();
      let leased = false;
      const lease = h.owner.quiesceForWorkspaceSwitch().then((value) => {
        leased = true;
        return value;
      });
      await flush();
      expect(leased).toBe(false);
      expect(h.types()).toEqual(before);
      native.resolve("rows");
      await result;
      await (await lease).resume(false);
      expect(h.types()).toEqual(before);
      expect(h.terminalsOf()).toHaveLength(1);
    });

    it("quit waits for the read and writes no second terminal", async () => {
      const { h, native, result } = await endedWithLateRead();
      const before = h.types();
      let done = false;
      const quit = h.owner.shutdown().then(() => {
        done = true;
      });
      await flush();
      expect(done).toBe(false);
      native.resolve("rows");
      await result;
      await quit;
      expect(h.types()).toEqual(before);
      expect(h.terminalsOf()).toHaveLength(1);
    });

    it("the restricted quiesce waits for the read, writes no second terminal, and asks Native to stop nothing (no send is in flight)", async () => {
      const { h, native, result } = await endedWithLateRead();
      const before = h.types();
      const abortNativeInFlight = vi.fn(() => true);
      let done = false;
      const quiesce = h.owner
        .quiesceForProfileEgress({ abortNativeInFlight })
        .then(() => {
          done = true;
        });
      await flush();
      expect(done).toBe(false);
      native.resolve("rows");
      await result;
      await quiesce;
      expect(h.types()).toEqual(before);
      expect(abortNativeInFlight).not.toHaveBeenCalled();
    });

    it("a turn whose last terminal could not be written is not aborted by the read's wait: the restricted quiesce does not fail on it", async () => {
      const { h, native, result } = await endedWithLateRead(true);
      const abortNativeInFlight = vi.fn(() => true);
      const quiesce = h.owner.quiesceForProfileEgress({ abortNativeInFlight });
      const settled = quiesce.then(
        () => "resolved",
        () => "rejected",
      );
      native.resolve("rows");
      await result;
      expect(await settled).toBe("resolved");
      // The failing append was not tried a second time.
      expect(h.terminalsOf()).toHaveLength(0);
    });

    it("a read that is refused for an ended turn touches nothing: no abort, no terminal, whatever the profile says", async () => {
      const { h, hooks, started } = await heldTurn();
      for (const hold of h.nativeSends) hold.resolve(JSON.stringify(RESPONSE));
      completed(await started);
      const before = h.types();
      h.profile.restricted = true;
      const { call, result } = read(hooks, deferred<string>());
      expect(await result).toMatchObject({
        ok: false,
        error: { message: expect.stringMatching(/READ_AFTER_END/) },
      });
      await flush();
      expect(call).not.toHaveBeenCalled();
      expect(h.types()).toEqual(before);
    });
  });

  describe("the count follows each read", () => {
    it("two reads of one turn: the first settling does not release the wait, the second does", async () => {
      const { h, hooks } = await heldTurn();
      const first = deferred<string>();
      const second = deferred<string>();
      const a = read(hooks, first);
      const b = read(hooks, second);
      expect(h.owner.readsInFlight()).toBe(2);
      let leased = false;
      const lease = h.owner.quiesceForWorkspaceSwitch().then((value) => {
        leased = true;
        return value;
      });
      first.resolve("1");
      await a.result;
      await flush();
      expect(h.owner.readsInFlight()).toBe(1);
      expect(leased).toBe(false);
      second.resolve("2");
      await b.result;
      await (await lease).resume(false);
      expect(leased).toBe(true);
      expect(h.owner.readsInFlight()).toBe(0);
    });

    it("once a read settled, the next switch does not wait for it (no bound is spent)", async () => {
      vi.useFakeTimers();
      const { h, c, hooks } = await heldTurn({
        forcedBoundMs: MASTRA_TURN_FORCED_BOUND_MS,
      });
      await vi.advanceTimersByTimeAsync(0);
      const native = deferred<string>();
      const { result } = read(hooks, native);
      c.sender.emit("destroyed");
      native.resolve("rows");
      await vi.advanceTimersByTimeAsync(0);
      await result;
      expect(h.owner.readsInFlight()).toBe(0);
      let leased = false;
      const lease = h.owner.quiesceForWorkspaceSwitch().then((value) => {
        leased = true;
        return value;
      });
      // No timer is advanced: nothing is waited for.
      await vi.advanceTimersByTimeAsync(0);
      expect(leased).toBe(true);
      await (await lease).resume(false);
    });
  });

  describe("the terminals and the reads share one bound", () => {
    it(`a switch with a terminal that never lands AND a read that never settles returns at ${MASTRA_TURN_FORCED_BOUND_MS} ms, not later`, async () => {
      vi.useFakeTimers();
      const { h, hooks } = await heldTurn({
        forcedBoundMs: MASTRA_TURN_FORCED_BOUND_MS,
      });
      await vi.advanceTimersByTimeAsync(0);
      read(hooks, deferred<string>());
      h.appendBehavior.hang = deferred<void>();
      let leased = false;
      const lease = h.owner.quiesceForWorkspaceSwitch().then((value) => {
        leased = true;
        return value;
      });
      await vi.advanceTimersByTimeAsync(MASTRA_TURN_FORCED_BOUND_MS - 1);
      expect(leased).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(leased).toBe(true);
      await (await lease).resume(false);
      h.appendBehavior.hang.resolve();
    });

    it(`quit with both returns at ${MASTRA_TURN_QUIT_BOUND_MS} ms, not later`, async () => {
      vi.useFakeTimers();
      const { h, hooks } = await heldTurn({
        quitBoundMs: MASTRA_TURN_QUIT_BOUND_MS,
      });
      await vi.advanceTimersByTimeAsync(0);
      read(hooks, deferred<string>());
      h.appendBehavior.hang = deferred<void>();
      let done = false;
      const quit = h.owner.shutdown().then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(MASTRA_TURN_QUIT_BOUND_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      await quit;
      expect(done).toBe(true);
      h.appendBehavior.hang.resolve();
    });

    it("a terminal that lands late and a read that never settles still return at the one bound (no second bound after the terminal)", async () => {
      vi.useFakeTimers();
      const { h, hooks } = await heldTurn({
        forcedBoundMs: MASTRA_TURN_FORCED_BOUND_MS,
        quitBoundMs: MASTRA_TURN_QUIT_BOUND_MS,
      });
      await vi.advanceTimersByTimeAsync(0);
      read(hooks, deferred<string>());
      h.appendBehavior.hang = deferred<void>();
      let leased = false;
      const lease = h.owner.quiesceForWorkspaceSwitch().then((value) => {
        leased = true;
        return value;
      });
      await vi.advanceTimersByTimeAsync(MASTRA_TURN_FORCED_BOUND_MS - 10_000);
      h.appendBehavior.hang.resolve();
      await vi.advanceTimersByTimeAsync(9_000);
      expect(leased).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(leased).toBe(true);
      await (await lease).resume(false);
    });

    it("a read that settles while the terminal still hangs does not end the wait early", async () => {
      vi.useFakeTimers();
      const { h, hooks } = await heldTurn({
        forcedBoundMs: MASTRA_TURN_FORCED_BOUND_MS,
      });
      await vi.advanceTimersByTimeAsync(0);
      const native = deferred<string>();
      read(hooks, native);
      h.appendBehavior.hang = deferred<void>();
      let leased = false;
      const lease = h.owner.quiesceForWorkspaceSwitch().then((value) => {
        leased = true;
        return value;
      });
      await vi.advanceTimersByTimeAsync(1_000);
      native.resolve("rows");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(leased).toBe(false);
      await vi.advanceTimersByTimeAsync(MASTRA_TURN_FORCED_BOUND_MS);
      expect(leased).toBe(true);
      await (await lease).resume(false);
      h.appendBehavior.hang.resolve();
    });
  });

  describe("a user stop inside a read", () => {
    it("the read throws CANCELLED before Native is called, and the turn ends as cancelled with one execution.cancelled", async () => {
      const call = vi.fn(() => Promise.resolve("rows"));
      let readError: Error | null = null;
      let context: MastraTurnInvokeContext | null = null;
      const h = harness({
        native: "hold",
        runRead: async (owner) => {
          owner.cancel(context!, { turnId: TURN_A } as never);
          try {
            await runNativeRead(call, {
              command: "db_execute",
              timeoutMs: null,
              hooks: owner.readHooks(TURN_A)!,
            });
          } catch (error) {
            readError = error as Error;
            throw error;
          }
        },
      });
      const c = h.newContext();
      context = c.context;
      const outcome = await h.owner.start(c.context, startRequest(TURN_A)).then(
        () => "resolved",
        (error: Error) => error.message,
      );
      expect(readError).not.toBeNull();
      expect((readError as unknown as Error).message).toMatch(/CANCELLED/);
      expect(call).not.toHaveBeenCalled();
      expect(outcome).toMatch(/CANCELLED/);
      expect(h.types().filter((t) => t === "execution.cancelled")).toHaveLength(
        1,
      );
      expect(h.sends).toHaveLength(0);
    });
  });
});

describe("the per-send chat policy check (DR-MP4-26)", () => {
  const storedPolicy = (chat: boolean): string =>
    JSON.stringify({
      preset: "full",
      toggles: { chat, bodyWrite: true, analysis: true },
    });

  it("blocks the first send before audit begin and reads with the turn identity", async () => {
    const h = harness({
      policyDbExecute: async () =>
        readAnswer([{ ai_policy: storedPolicy(false) }]),
    });
    const c = h.newContext();

    await expect(
      h.owner.start(c.context, startRequest(TURN_A)),
    ).rejects.toThrow(/CANCELLED/);

    expect(h.dbQueries).toEqual([
      {
        sql: CHAT_POLICY_SQL,
        params: [PROJECT_ID],
        method: "get",
        callerIdentity: JSON.stringify(c.identity),
      },
    ]);
    expect(h.appended).toEqual([]);
    expect(h.sends).toEqual([]);
    expect(
      progressDeliveries.map(
        ([, , payload]) => (payload as { event: { kind: string } }).event.kind,
      ),
    ).not.toContain("send-accepted");
  });

  it("blocks the next send after a tool round without beginning another audit row", async () => {
    let reads = 0;
    const h = harness({
      responses: [responseWith("tool_use", "", ["probe"])],
      runTurn: driveOwnerLoop,
      policyDbExecute: async () =>
        readAnswer([{ ai_policy: storedPolicy(reads++ === 0) }]),
    });
    const { context } = h.newContext();

    const result = completed(
      await h.owner.start(context, startRequest(TURN_A)),
    );

    expect(h.sends).toHaveLength(1);
    expect(
      h.dbQueries.filter(({ sql }) => sql === CHAT_POLICY_SQL),
    ).toHaveLength(2);
    expect(
      h.types().filter((type) => type === "execution.started"),
    ).toHaveLength(1);
    expect(
      progressDeliveries.filter(
        ([, , payload]) =>
          (payload as { event: { kind: string } }).event.kind ===
          "send-accepted",
      ),
    ).toHaveLength(1);
    expect(result.loopResult?.stoppedReason).toBe("aborted");
  });

  it("返答の後に AI 使用ポリシーが壊れたときは完了済みの返答を返す", async () => {
    let reads = 0;
    const h = harness({
      responses: [responseWith("tool_use", "", ["probe"])],
      runTurn: driveOwnerLoop,
      policyDbExecute: async () =>
        readAnswer([{ ai_policy: reads++ === 0 ? storedPolicy(true) : "bad" }]),
    });
    const result = completed(
      await h.owner.start(h.newContext().context, startRequest(uuid())),
    );
    expect(reads).toBe(2);
    expect(h.sends).toHaveLength(1);
    expect(result.loopResult?.stoppedReason).toBe("aborted");
    expect(progressDeliveries.at(-1)?.[2]).toMatchObject({
      event: { kind: "stopped", reason: "user-stop" },
    });
  });

  it("allows NULL and rejects a missing row, malformed row, or unreadable policy", async () => {
    const allowed = harness({
      policyDbExecute: async () => readAnswer([{ ai_policy: null }]),
    });
    const allowedContext = allowed.newContext();
    completed(
      await allowed.owner.start(allowedContext.context, startRequest(TURN_A)),
    );
    expect(allowed.sends).toHaveLength(1);

    for (const result of [
      readAnswer([]),
      JSON.stringify({ rows: [[null]] }),
      readAnswer([{}]),
      readAnswer([{ ai_policy: "not-json" }]),
    ]) {
      const h = harness({ policyDbExecute: async () => result });
      const { context } = h.newContext();
      await expect(
        h.owner.start(context, startRequest(uuid())),
      ).rejects.toThrow(
        result === readAnswer([{ ai_policy: "not-json" }])
          ? /^MASTRA_AI_POLICY_DAMAGED:/
          : /CANCELLED/,
      );
      expect(h.appended).toEqual([]);
      expect(h.sends).toEqual([]);
    }

    const failed = harness({
      policyDbExecute: async () => {
        throw new Error("policy read failed");
      },
    });
    const failedContext = failed.newContext();
    await expect(
      failed.owner.start(failedContext.context, startRequest(uuid())),
    ).rejects.toThrow("policy read failed");
    expect(failed.appended).toEqual([]);
    expect(failed.sends).toEqual([]);
  });

  it("re-checks Stop after the read resolves, before audit begin", async () => {
    const policyRead = deferred<string>();
    const h = harness({ policyDbExecute: () => policyRead.promise });
    const c = h.newContext();
    const started = h.owner.start(c.context, startRequest(TURN_A));

    await flush();
    expect(h.dbQueries).toHaveLength(1);
    h.owner.cancel(c.context, { turnId: TURN_A });
    policyRead.resolve(readAnswer([{ ai_policy: null }]));

    await expect(started).rejects.toThrow(/CANCELLED/);
    expect(h.appended).toEqual([]);
    expect(h.sends).toEqual([]);
  });

  it("re-checks a forced abort after the read and keeps its slot until Native settles", async () => {
    const policyRead = deferred<string>();
    const h = harness({ policyDbExecute: () => policyRead.promise });
    const c = h.newContext();
    const started = h.owner.start(c.context, startRequest(TURN_A));
    const outcome = started.then(
      () => "resolved",
      (error: Error) => error.message,
    );

    await flush();
    expect(h.dbQueries).toHaveLength(1);
    c.sender.emit("destroyed");
    expect(await outcome).toMatch(/ABORTED: sender-gone/);
    expect(h.owner.slotsInUse()).toBe(1);
    expect(h.appended).toEqual([]);
    expect(h.sends).toEqual([]);

    policyRead.resolve(readAnswer([{ ai_policy: null }]));
    await flush();
    expect(h.owner.slotsInUse()).toBe(0);
  });

  it("times out a silent policy read before send and ignores its late answer", async () => {
    vi.useFakeTimers();
    const policyRead = deferred<string>();
    const h = harness({ policyDbExecute: () => policyRead.promise });
    const { context } = h.newContext();
    const started = h.owner.start(context, startRequest(TURN_A));
    let outcome: unknown;
    let settled = false;
    void started.then(
      () => {
        settled = true;
      },
      (error: unknown) => {
        outcome = error;
        settled = true;
      },
    );

    await flush();
    expect(h.dbQueries).toHaveLength(1);
    expect(h.sends).toEqual([]);
    expect(h.owner.readsInFlight()).toBe(1);

    await vi.advanceTimersByTimeAsync(MAIN_READ_CALLER_TIMEOUT_MS.db_execute);
    await flush();
    expect(settled).toBe(true);
    expect(outcome).toMatchObject({
      message: expect.stringMatching(/did not answer within/),
    });
    expect(h.owner.activeTurnCount()).toBe(0);
    expect(h.sends).toEqual([]);
    expect(h.owner.readsInFlight()).toBe(1);
    expect(h.owner.slotsInUse()).toBe(1);

    policyRead.resolve(readAnswer([{ ai_policy: null }]));
    await flush();
    expect(h.sends).toEqual([]);
    expect(h.owner.readsInFlight()).toBe(0);
    expect(h.owner.slotsInUse()).toBe(0);
  });

  it("ends on forced abort before the policy read answers and drops the late result", async () => {
    const policyRead = deferred<string>();
    const h = harness({ policyDbExecute: () => policyRead.promise });
    const { context, sender } = h.newContext();
    const started = h.owner.start(context, startRequest(TURN_A));

    await flush();
    expect(h.owner.readsInFlight()).toBe(1);
    sender.emit("destroyed");

    await expect(started).rejects.toThrow(/ABORTED: sender-gone/);
    expect(h.owner.activeTurnCount()).toBe(0);
    expect(h.owner.readsInFlight()).toBe(1);
    expect(h.sends).toEqual([]);

    policyRead.resolve(readAnswer([{ ai_policy: null }]));
    await flush();
    expect(h.sends).toEqual([]);
    expect(h.owner.readsInFlight()).toBe(0);
    expect(h.owner.slotsInUse()).toBe(0);
  });
});

describe("MP-5 main-owned question holds", () => {
  async function heldTurns() {
    const finish = deferred<void>();
    let checking: Promise<void> | undefined;
    let revoked = false;
    const h = harness({
      policyDbExecute: async (_, params) => {
        if ((params as string[])[0] === "project-b") {
          if (checking) await checking;
          if (revoked) throw new Error("authority revoked");
        }
        return readAnswer([{ ai_policy: null }]);
      },
      runTurn: async (input) => {
        await sendPreparedRequest(input, auditRequestFor(input), 0);
        await finish.promise;
      },
    });
    const a = h.newContext();
    const other = h.newContext();
    const b = uuid();
    const c = uuid();
    const done = Promise.allSettled([
      h.owner.start(a.context, startRequest(TURN_A)),
      h.owner.start(a.context, startRequest(b, { projectId: "project-b" })),
      h.owner.start(other.context, startRequest(c)),
    ]);
    await vi.waitFor(() => expect(h.sends).toHaveLength(3));
    const ask = (id: string) => {
      const task = h.owner.requestUiTool(
        id,
        UI_TOOL_CALL_ID,
        "get_ui_state",
        {},
      );
      void task.catch(() => undefined);
      return task;
    };
    const question = (index: number) =>
      questionDeliveries[index]![2] as MastraAgentTurnQuestionPayload;
    const end = async () => {
      finish.resolve();
      await done;
      expect(h.owner.activeTurnCount()).toBe(0);
    };
    return {
      ...a,
      owner: h.owner,
      b,
      c,
      other,
      ask,
      question,
      end,
      revoke: () => {
        revoked = true;
      },
      hold: (gate: Promise<void>) => {
        checking = gate;
      },
    };
  }

  it("窓ごとに先頭だけを表示し、同じ呼出 ID の次の会話に前の回答を渡さない", async () => {
    const f = await heldTurns();
    const first = f.ask(TURN_A);
    const next = f.ask(f.b);
    const other = f.ask(f.c);
    await flush();
    expect(questionDeliveries).toHaveLength(2);
    expect(f.question(1).turnId).toBe(f.c);
    const answer = answerForQuestion(f.question(0));
    await expect(
      f.owner.answer(f.other.context, answer),
    ).resolves.toMatchObject({ status: "refused" });
    await f.owner.answer(f.context, answer);
    await expect(first).resolves.toEqual(answer.result);
    await flush();
    expect(f.question(2).turnId).toBe(f.b);
    await expect(f.owner.answer(f.context, answer)).resolves.toMatchObject({
      status: "refused",
    });
    await f.owner.answer(f.context, answerForQuestion(f.question(2)));
    await f.owner.answer(f.other.context, answerForQuestion(f.question(1)));
    await Promise.all([next, other]);
    await f.end();
  });

  it("先頭が閉じた時に次の作品の権限を確認できなければ表示しない", async () => {
    const f = await heldTurns();
    const first = f.ask(TURN_A);
    const next = f.ask(f.b);
    await flush();
    f.revoke();
    f.owner.cancel(f.context, { turnId: TURN_A });
    await expect(first).rejects.toThrow(/STOPPED/);
    await expect(next).rejects.toThrow(/authority revoked/);
    expect(questionDeliveries).toHaveLength(1);
    await f.end();
  });

  it("権限喪失の回答で同じ回の待ちも閉じ、別会話の回答を待たない", async () => {
    const f = await heldTurns();
    const first = f.ask(TURN_A);
    const next = f.ask(f.b);
    const closed = vi.fn();
    void f.ask(TURN_A).catch(closed);
    await flush();
    await f.owner.answer(f.context, {
      requestId: f.question(0).requestId,
      refusal: "authority-revoked",
    });
    await expect(first).rejects.toThrow(/STOPPED/);
    await flush();
    expect(closed).toHaveBeenCalledOnce();
    expect(f.question(1).turnId).toBe(f.b);
    await f.owner.answer(f.context, answerForQuestion(f.question(1)));
    await next;
    await f.end();
  });

  it("表示直前の権限確認中に停止しても次の会話を待たせず、遅れた確認で再表示しない", async () => {
    const f = await heldTurns();
    const gate = deferred<void>();
    f.hold(gate.promise);
    const checking = f.ask(f.b);
    const next = f.ask(TURN_A);
    await flush();
    expect(questionDeliveries).toHaveLength(0);
    f.owner.cancel(f.context, { turnId: f.b });
    await flush();
    expect(questionDeliveries).toHaveLength(1);
    expect(f.question(0).turnId).toBe(TURN_A);
    await expect(checking).rejects.toThrow(/STOPPED/);
    gate.resolve();
    await flush();
    expect(questionDeliveries).toHaveLength(1);
    await f.owner.answer(f.context, answerForQuestion(f.question(0)));
    await next;
    await f.end();
  });

  it.each(["stop", "closed", "profile"])(
    "表示中と待機中の要求を閉じる: %s",
    async (reason) => {
      const f = await heldTurns();
      const first = f.ask(TURN_A);
      const next = f.ask(f.b);
      await flush();
      if (reason === "closed") f.win.emit("closed");
      else if (reason === "profile") await f.owner.quiesceForProfileEgress();
      else {
        f.owner.cancel(f.context, { turnId: f.b });
        await expect(next).rejects.toThrow(/STOPPED/);
        f.owner.cancel(f.context, { turnId: TURN_A });
      }
      await expect(first).rejects.toThrow(/STOPPED|ABORTED/);
      await expect(next).rejects.toThrow(/STOPPED|ABORTED/);
      await expect(
        f.owner.answer(f.context, answerForQuestion(f.question(0))),
      ).resolves.toMatchObject({ status: "refused" });
      expect(questionDeliveries).toHaveLength(1);
      await f.end();
    },
  );

  it("binds the question to its turn, tool call and window, then completes the start once", async () => {
    const { h, context, pending, start, question } =
      await startPendingUiQuestion();
    const [windowId, channel, payload] =
      questionDeliveries[questionDeliveries.length - 1]!;
    expect(windowId).toBe(context.sender.id);
    expect(channel).toBe("mastra:agent-turn-question");
    expect(payload).toEqual(question);
    expect(question).toMatchObject({
      turnId: TURN_A,
      toolCallId: UI_TOOL_CALL_ID,
      toolName: "get_ui_state",
    });
    expect(question.deadlineAt - Date.now()).toBeLessThanOrEqual(
      MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT_MS,
    );

    const answer = answerForQuestion(question);
    await expect(h.owner.answer(context, answer)).resolves.toEqual({
      status: "accepted",
      requestId: question.requestId,
    });
    await expect(pending).resolves.toEqual(answer.result);
    expect(questionDeliveries).toHaveLength(1);
    expect(questionDeliveries[0]?.[0]).toBe(context.sender.id);
    expect(await start).toMatchObject({ status: "completed", turnId: TURN_A });
    expect(h.owner.activeTurnCount()).toBe(0);
    expect(h.types()).toContain("execution.succeeded");
  });

  it("rejects answers from another sender or window, unknown IDs, mismatched IDs and late duplicates", async () => {
    const { h, context, pending, start, question } =
      await startPendingUiQuestion();
    const strangerSender = h.newContext();
    await expect(
      h.owner.answer(
        { ...context, sender: strangerSender.sender },
        answerForQuestion(question),
      ),
    ).resolves.toEqual({ status: "refused", reason: "no-pending" });
    const strangerWindow = h.newContext();
    await expect(
      h.owner.answer(
        { ...context, win: strangerWindow.win },
        answerForQuestion(question),
      ),
    ).resolves.toEqual({ status: "refused", reason: "no-pending" });
    await expect(
      h.owner.answer(context, {
        requestId: "00000000-0000-4000-8000-000000000099",
        refusal: "authority-revoked",
      }),
    ).resolves.toEqual({ status: "refused", reason: "no-pending" });

    const answer = answerForQuestion(question);
    if (!("result" in answer)) throw new Error("test answer missing result");
    await expect(
      h.owner.answer(context, {
        ...answer,
        result: { ...answer.result, toolCallId: "different-tool-call" },
      }),
    ).resolves.toEqual({ status: "refused", reason: "invalid" });
    await expect(
      h.owner.answer(context, {
        ...answer,
        result: { ...answer.result, name: "ask_user" },
      }),
    ).resolves.toEqual({ status: "refused", reason: "invalid" });

    const raced = await Promise.all([
      h.owner.answer(context, answer),
      h.owner.answer(context, answer),
    ]);
    expect(raced.filter((result) => result.status === "accepted")).toHaveLength(
      1,
    );
    expect(raced.filter((result) => result.status === "refused")).toHaveLength(
      1,
    );
    await expect(pending).resolves.toEqual(answer.result);
    await expect(h.owner.answer(context, answer)).resolves.toMatchObject({
      status: "refused",
      reason: "no-pending",
    });
    expect(await start).toMatchObject({ status: "completed", turnId: TURN_A });
  });

  it("closes immediately when Main cannot send the question event", async () => {
    const h = harness({
      sendQuestion: () => false,
      runTurn: async (input) => {
        await sendPreparedRequest(input, auditRequestFor(input), 0);
        await h.owner.requestUiTool(
          TURN_A,
          UI_TOOL_CALL_ID,
          "get_ui_state",
          {},
        );
      },
    });
    const { context } = h.newContext();
    await expect(h.owner.start(context, startRequest(TURN_A))).rejects.toThrow(
      "MASTRA_AGENT_TURN_QUESTION_DELIVERY_FAILED",
    );
    expect(questionDeliveries).toHaveLength(0);
    expect(h.owner.activeTurnCount()).toBe(0);
    await expect(
      h.owner.answer(context, {
        requestId: "00000000-0000-4000-8000-000000000099",
        refusal: "authority-revoked",
      }),
    ).resolves.toEqual({ status: "refused", reason: "no-pending" });
  });

  it("同じ窓の並行要求を順番に表示し、表示するまで期限を消費しない", async () => {
    vi.useFakeTimers();
    const authorityGate = deferred<void>();
    const requests: Promise<MastraAgentTurnUiToolResult>[] = [];
    const questionsReady = deferred<void>();
    const ownerRef: { owner?: MastraTurnOwner } = {};
    let policyChecks = 0;
    const h = harness({
      policyDbExecute: async () => {
        policyChecks += 1;
        if (policyChecks > 1) await authorityGate.promise;
        return readAnswer([{ ai_policy: null }]);
      },
      runTurn: async (input) => {
        await sendPreparedRequest(input, auditRequestFor(input), 0);
        requests.push(
          ownerRef.owner!.requestUiTool(
            TURN_A,
            "first-tool-call",
            "get_ui_state",
            {},
          ),
          ownerRef.owner!.requestUiTool(
            TURN_A,
            "second-tool-call",
            "get_ui_state",
            {},
          ),
        );
        questionsReady.resolve();
        await Promise.all(requests);
      },
    });
    ownerRef.owner = h.owner;
    const { context } = h.newContext();
    const start = h.owner.start(context, startRequest(TURN_A));
    void start.catch(() => undefined);
    await questionsReady.promise;
    await flush();
    expect(questionDeliveries).toHaveLength(0);
    authorityGate.resolve();
    await flush();
    expect(questionDeliveries).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT_MS - 1);
    const question =
      questionDeliveries[0]?.[2] as MastraAgentTurnQuestionPayload;
    await expect(
      h.owner.answer(context, answerForQuestion(question)),
    ).resolves.toEqual({ status: "accepted", requestId: question.requestId });
    await expect(requests[0]).resolves.toMatchObject({
      toolCallId: "first-tool-call",
    });
    await flush();
    expect(questionDeliveries).toHaveLength(2);
    const second = questionDeliveries[1]![2] as MastraAgentTurnQuestionPayload;
    expect(second.toolCallId).toBe("second-tool-call");
    expect(second.deadlineAt - Date.now()).toBe(
      MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT_MS,
    );
    await vi.advanceTimersByTimeAsync(2);
    await expect(
      h.owner.answer(context, answerForQuestion(second)),
    ).resolves.toMatchObject({ status: "accepted" });
    await expect(requests[1]).resolves.toMatchObject({
      toolCallId: "second-tool-call",
    });
    await expect(start).resolves.toMatchObject({
      status: "completed",
      turnId: TURN_A,
    });
  });

  it.each([
    ["run_app_command", { command: "openSettings" }],
    ["apply_layout_preset", { preset: "compact" }],
    ["propose_setting_change", { key: "editor.fontSize", value: "16" }],
    ["get_ui_state", {}],
    ["get_app_help_index", {}],
    ["get_app_help", { id: "topic:layout.presets" }],
  ] as const)(
    "DR-MP5-5: %s timeout is a tool failure and the turn continues",
    async (toolName, args) => {
      vi.useFakeTimers();
      const { h, context, pending, start, question } =
        await startPendingUiQuestion(toolName, args);
      await vi.advanceTimersByTimeAsync(MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT_MS);
      await expect(pending).rejects.toThrow(
        /outcome is uncertain; do not repeat/,
      );
      await expect(start).resolves.toMatchObject({
        status: "completed",
        turnId: TURN_A,
      });
      await expect(
        h.owner.answer(context, answerForQuestion(question)),
      ).resolves.toEqual({
        status: "refused",
        reason: "no-pending",
      });
      expect(h.sends).toHaveLength(2);
      expect(h.owner.activeTurnCount()).toBe(0);
    },
  );

  it.each([
    ["run_app_command", { command: "focusScenes" }],
    ["apply_layout_preset", { preset: "builtin:plan" }],
    ["propose_setting_change", { key: "editor.fontSize", value: "16" }],
    ["get_ui_state", {}],
    ["get_app_help_index", {}],
    ["get_app_help", { id: "topic:layout.presets" }],
  ] as const)(
    "the real tool adapter returns the %s uncertain-timeout error without repeating the operation",
    async (toolName, args) => {
      vi.useFakeTimers();
      const { h, context, pending, start, question } =
        await startAdapterPendingUiTool(toolName, args);
      await vi.advanceTimersByTimeAsync(MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT_MS);
      await expect(pending).rejects.toThrow(
        /outcome is uncertain; do not repeat the operation/,
      );
      await expect(start).resolves.toMatchObject({ status: "completed" });
      await expect(
        h.owner.answer(context, answerForQuestion(question)),
      ).resolves.toEqual({ status: "refused", reason: "no-pending" });
      expect(questionDeliveries).toHaveLength(1);
      expect(h.sends).toHaveLength(2);
      expect(h.owner.activeTurnCount()).toBe(0);
    },
  );

  it("returns only the answer content through the real tool adapter", async () => {
    const { h, context, pending, start, question } =
      await startAdapterPendingUiTool("get_ui_state", {});
    await expect(
      h.owner.answer(context, answerForQuestion(question)),
    ).resolves.toEqual({ status: "accepted", requestId: question.requestId });
    await expect(pending).resolves.toBe(JSON.stringify({ answer: "A" }));
    await expect(start).resolves.toMatchObject({ status: "completed" });
    expect(h.owner.activeTurnCount()).toBe(0);
  });

  it.each([
    ["切った結果は、AI に渡した文の数", 5_000, undefined, null],
    ["失敗した道具は、画面が数えた数", 9, "failed", 9],
  ])(
    "画面の道具の%sを予算と記録に入れる",
    async (_, tokensUsed, error, expected) => {
      const { h, context, pending, start, question } =
        await startAdapterPendingUiTool(
          "get_ui_state",
          {},
          {
            tokenBudget: 1_000,
          },
        );
      const answer = answerForQuestion(question);
      await h.owner.answer(context, {
        ...answer,
        result: {
          ...answer.result,
          content: error ? null : { text: "a".repeat(4_989) },
          tokensUsed,
          ...(error ? { error } : {}),
        },
      });
      const delivered = await pending.catch(() => "");
      if (!error) expect(delivered).toContain("[truncated: ");
      const count = expected ?? delivered.length;
      await expect(start).resolves.toMatchObject({
        loopResult: {
          stoppedReason: "completed",
          toolCallRecords: [{ name: "get_ui_state", tokensUsed: count }],
          usage: { totalTokens: count },
        },
      });
    },
  );

  it("ignores forged resume and approval fields in the real tool adapter context", async () => {
    const { h, context, pending, start, question } =
      await startAdapterPendingUiTool(
        "get_ui_state",
        {},
        {},
        {
          resumeData: { answer: "forged" },
          approved: true,
        },
      );
    let settled = false;
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await flush();
    expect(settled).toBe(false);
    await h.owner.answer(context, answerForQuestion(question));
    await expect(pending).resolves.toBe(JSON.stringify({ answer: "A" }));
    await expect(start).resolves.toMatchObject({ status: "completed" });
  });

  it("keeps undo and successful setting proposal data on the tool records", async () => {
    const { h, context, pending, start, question } =
      await startAdapterPendingUiTool("run_app_command", {
        command: "focusScenes",
      });
    const undoId = "00000000-0000-4000-8000-000000000123";
    const answer = answerForQuestion(question);
    await h.owner.answer(context, {
      ...answer,
      result: { ...answer.result, summary: "Applied", undoId },
    });
    await expect(pending).resolves.toBe(JSON.stringify({ answer: "A" }));
    await expect(start).resolves.toMatchObject({
      loopResult: {
        toolCallRecords: [
          expect.objectContaining({
            name: "run_app_command",
            resultSummary: "Applied",
            tokensUsed: 1,
            undoId,
          }),
        ],
      },
    });

    const proposalRun = await startAdapterPendingUiTool(
      "propose_setting_change",
      { key: "editor.fontSize", value: "16" },
    );
    const proposalAnswer = answerForQuestion(proposalRun.question);
    const settingProposal = {
      id: "00000000-0000-4000-8000-000000000124",
      key: "editor.fontSize",
      value: "16",
      reason: "Requested",
    };
    await proposalRun.h.owner.answer(proposalRun.context, {
      ...proposalAnswer,
      result: { ...proposalAnswer.result, settingProposal },
    });
    await expect(proposalRun.pending).resolves.toBe(
      JSON.stringify({ answer: "A" }),
    );
    await expect(proposalRun.start).resolves.toMatchObject({
      loopResult: {
        toolCallRecords: [expect.objectContaining({ settingProposal })],
      },
    });

    const failedProposal = await startAdapterPendingUiTool(
      "propose_setting_change",
      { key: "editor.fontSize", value: "16" },
    );
    const failedAnswer = answerForQuestion(failedProposal.question);
    await failedProposal.h.owner.answer(failedProposal.context, {
      ...failedAnswer,
      result: {
        ...failedAnswer.result,
        error: "Rejected",
        settingProposal,
      },
    });
    await expect(failedProposal.pending).rejects.toThrow("Rejected");
    await expect(failedProposal.start).resolves.toMatchObject({
      loopResult: {
        toolCallRecords: [expect.not.objectContaining({ settingProposal })],
      },
    });
    expect(failedProposal.h.sends[1]?.args.messages.at(-1)).toMatchObject({
      role: "tool_result",
      isError: true,
    });
  });

  it("uses the legacy not-found text when a UI result has no content or summary", async () => {
    const { h, context, pending, start, question } =
      await startAdapterPendingUiTool("get_ui_state", {});
    const answer = answerForQuestion(question);
    await h.owner.answer(context, {
      ...answer,
      result: { ...answer.result, content: null, summary: "" },
    });
    await expect(pending).resolves.toBe("No result (not found).");
    await expect(start).resolves.toMatchObject({ status: "completed" });
  });

  it("the real tool adapter ends ask_user at its deadline without another send", async () => {
    vi.useFakeTimers();
    const { h, context, pending, start, question } =
      await startAdapterPendingUiTool("ask_user", ASK_USER_ARGS);
    expect(question.deadlineAt - Date.now()).toBe(
      MASTRA_AGENT_TURN_ASK_USER_TIMEOUT_MS,
    );
    await vi.advanceTimersByTimeAsync(MASTRA_AGENT_TURN_ASK_USER_TIMEOUT_MS);
    await expect(pending).resolves.toBe(
      "Tool execution skipped because the turn stopped.",
    );
    await expect(start).resolves.toMatchObject({
      status: "completed",
      loopResult: { stoppedReason: "aborted" },
    });
    await expect(
      h.owner.answer(context, answerForQuestion(question)),
    ).resolves.toEqual({ status: "refused", reason: "no-pending" });
    expect(h.sends).toHaveLength(1);
    expect(h.owner.activeTurnCount()).toBe(0);
  });

  it("ask_user still uses the separate legacy question limit", async () => {
    const { h, context, pending, start, question } =
      await startAdapterPendingUiTool("ask_user", ASK_USER_ARGS, {
        maxUserQuestions: 1,
      });
    await h.owner.answer(context, answerForQuestion(question));
    await expect(pending).resolves.toBe(JSON.stringify({ answer: "A" }));
    await expect(start).resolves.toMatchObject({
      status: "completed",
      loopResult: { stoppedReason: "limit_questions" },
    });
    expect(h.sends).toHaveLength(2);
    expect(
      h.sends[1]?.args.messages.some((message) =>
        message.content.includes("questions"),
      ),
    ).toBe(true);
  });

  it("a renderer authority refusal ends the real tool adapter turn", async () => {
    const { h, context, pending, start, question } =
      await startAdapterPendingUiTool("ask_user", ASK_USER_ARGS);
    await h.owner.answer(context, {
      requestId: question.requestId,
      refusal: "authority-revoked",
    });
    await expect(pending).resolves.toBe(
      "Tool execution skipped because the turn stopped.",
    );
    await expect(start).resolves.toMatchObject({
      status: "completed",
      loopResult: { stoppedReason: "aborted" },
    });
    expect(h.sends).toHaveLength(1);
    expect(h.owner.activeTurnCount()).toBe(0);
  });

  it.each([
    ["非表示", { sessionVisible: false }, ["get_ui_state"]],
    ["表示状態未指定", {}, ["get_ui_state"]],
    [
      "表示中",
      { sessionVisible: true },
      ["run_app_command", "get_ui_state", "apply_layout_preset"],
    ],
  ] as const)(
    "%sの会話では初回送信から画面操作の定義を出し分ける",
    async (_, visibility, expected) => {
      const h = harness();
      const { context } = h.newContext();
      const request = startRequest(TURN_A, {
        ...visibility,
        tools: ["run_app_command", "get_ui_state", "apply_layout_preset"],
      });
      completed(await h.owner.start(context, request));
      expect(h.sends[0]?.args.tools.map(({ name }) => name)).toEqual(expected);
    },
  );

  it("初回送信の準備中に会話を離れたら定義は残し、画面操作だけを断って完了する", async () => {
    const h = harness({
      runTurn: driveCoreReadOwnerLoop,
      responses: [
        {
          stopReason: "tool_use",
          blocks: [
            {
              type: "tool_use",
              id: "command",
              name: "run_app_command",
              input: { command: "focusScenes" },
            },
          ],
        },
      ],
    });
    const { context } = h.newContext();
    h.hooks.onAppend = (types) => {
      if (!types.includes("request.dispatched")) return;
      h.hooks.onAppend = null;
      expect(h.sends).toHaveLength(0);
      h.owner.cancel(context, { turnId: TURN_A, sessionVisible: false });
    };
    const request = startRequest(TURN_A, {
      sessionVisible: true,
      tools: ["run_app_command"],
    });
    const result = completed(await h.owner.start(context, request));
    expect(h.sends[0]?.args.tools.map(({ name }) => name)).toEqual([
      "run_app_command",
    ]);
    expect(questionDeliveries).toHaveLength(0);
    expect(result.loopResult?.toolCallRecords[0]?.resultSummary).toBe(
      "Tool not available this turn: run_app_command",
    );
    expect(result.loopResult?.stoppedReason).toBe("completed");
  });

  it("会話を離れた間は画面操作を提示・実行せず、戻った次の送信で復元する", async () => {
    const operations = ["run_app_command", "apply_layout_preset"] as const;
    const tools = [...operations, "get_ui_state"] as const;
    const calls = (step: number): AgentWireResponse => ({
      stopReason: "tool_use",
      blocks: operations.map((name) => ({
        type: "tool_use",
        id: `${step}-${name}`,
        name,
        input:
          name === "run_app_command"
            ? { command: "focusScenes" }
            : { preset: "builtin:plan" },
      })),
    });
    const delivered: string[] = [];
    let isToolDeclared: MastraAgentTurnInput["isToolDeclared"];
    const h = harness({
      responses: [calls(1), calls(2), calls(3)],
      runTurn: (input) => {
        isToolDeclared = input.isToolDeclared;
        return driveCoreReadOwnerLoop(input);
      },
      sendQuestion: (_, question) => {
        delivered.push(question.toolCallId);
        void h.owner.answer(context, answerForQuestion(question));
        return true;
      },
      sendError: (index) => {
        // 送信後、モデルからの呼出しが届く前に表示を切り替える。
        if (index <= 2) {
          const sessionVisible = index === 2;
          expect(
            h.owner.cancel(context, { turnId: TURN_A, sessionVisible }),
          ).toMatchObject({ found: true });
          expect(
            h.owner.cancel(other, {
              turnId: TURN_A,
              sessionVisible: !sessionVisible,
            }),
          ).toMatchObject({ found: false });
          // 2 回目は表示に戻っても送信時の宣言には含まれない。
          for (const name of operations)
            expect(isToolDeclared?.(name)).toBe(false);
        }
        return undefined;
      },
    });
    const { context } = h.newContext();
    const { context: other } = h.newContext();
    const request = startRequest(TURN_A, { tools, sessionVisible: true });
    const result = completed(
      await h.owner.start(context, {
        ...request,
        loop: { ...request.loop, tokenBudget: 20_000, contextWindow: 50_000 },
      }),
    );
    expect(
      h.sends.map(({ args }) => args.tools.map(({ name }) => name)),
    ).toEqual([tools, ["get_ui_state"], tools, tools]);
    expect(delivered).toEqual(operations.map((name) => `3-${name}`));
    expect(result.loopResult?.stoppedReason).toBe("completed");
    expect(
      result.loopResult?.toolCallRecords.map((call) => call.resultSummary),
    ).toEqual(
      [...operations, ...operations]
        .map((name) => `Tool not available this turn: ${name}`)
        .concat(["answered", "answered"]),
    );
  });

  it("先行する質問の配信中に会話を離れたら順番待ちの画面操作を配信しない", async () => {
    const delivered: string[] = [];
    const h = harness({
      runTurn: async (input) => {
        await sendPreparedRequest(input, auditRequestFor(input), 0);
        const { requestUiTool } = h.owner;
        const first = requestUiTool(TURN_A, "first", "get_ui_state", {});
        const command = requestUiTool(TURN_A, "command", "run_app_command", {
          command: "focusScenes",
        });
        const layout = requestUiTool(TURN_A, "layout", "apply_layout_preset", {
          preset: "builtin:plan",
        });
        await Promise.all([
          first,
          expect(command).rejects.toThrow(
            "Tool not available this turn: run_app_command",
          ),
          expect(layout).rejects.toThrow(
            "Tool not available this turn: apply_layout_preset",
          ),
        ]);
      },
      sendQuestion: (_, question) => {
        delivered.push(question.toolCallId);
        if (question.toolCallId !== "first") return false;
        h.owner.cancel(context, { turnId: TURN_A, sessionVisible: false });
        void h.owner.answer(context, answerForQuestion(question));
        return true;
      },
    });
    const { context } = h.newContext();
    const request = startRequest(TURN_A, {
      sessionVisible: true,
      tools: ["get_ui_state", "run_app_command", "apply_layout_preset"],
    });
    completed(await h.owner.start(context, request));
    expect(delivered).toEqual(["first"]);
  });

  it("limits UI operation attempts to the legacy ten per turn", async () => {
    let owner: MastraTurnOwner | null = null;
    let context: MastraTurnInvokeContext | null = null;
    let answered = 0;
    const toolUses: AgentWireResponse["blocks"] = Array.from(
      { length: 11 },
      (_, index) => {
        const name =
          index % 2 === 0 ? "run_app_command" : "apply_layout_preset";
        return {
          type: "tool_use" as const,
          id: `ui-op-${index}`,
          name,
          input:
            name === "run_app_command"
              ? { command: "focusScenes" }
              : { preset: "builtin:plan" },
        };
      },
    );
    const h = harness({
      responses: [
        { blocks: toolUses, stopReason: "tool_use" },
        {
          blocks: [{ type: "text", content: "Done." }],
          stopReason: "end_turn",
        },
      ],
      runTurn: async (input) => driveCoreReadOwnerLoop(input, true),
      sendQuestion: (_senderId, question) => {
        if (!owner || !context) return false;
        answered += 1;
        queueMicrotask(() => {
          void owner!.answer(context!, {
            requestId: question.requestId,
            result: {
              toolCallId: question.toolCallId,
              name: question.toolName,
              content: { ok: true },
              summary: "ok",
              tokensUsed: 1,
            },
          });
        });
        return true;
      },
    });
    owner = h.owner;
    const caller = h.newContext();
    context = caller.context;
    const request = startRequest(TURN_A);
    const result = completed(
      await h.owner.start(caller.context, {
        ...request,
        sessionVisible: true,
        tools: ["run_app_command", "apply_layout_preset"],
        loop: {
          ...request.loop,
          tokenBudget: 20_000,
          contextWindow: 50_000,
          maxToolCalls: 25,
        },
      }),
    );
    expect(answered).toBe(10);
    expect(h.readBindingLoads.count).toBe(0);
    expect(result.loopResult?.toolCallRecords).toHaveLength(11);
    expect(result.loopResult?.toolCallRecords.at(-1)?.resultSummary).toContain(
      "UI operation limit reached (10 per response)",
    );
    expect(
      h.sends[1]?.args.messages.some((message) =>
        message.content.includes("UI operation limit reached"),
      ),
    ).toBe(true);
    expect(h.sends[1]?.args.messages.at(-1)).toMatchObject({
      role: "tool_result",
      toolUseId: "ui-op-10",
      isError: true,
    });
  });

  it("closing the window ends a pending ask_user through the real tool adapter", async () => {
    const { h, win, pending, start } = await startAdapterPendingUiTool(
      "ask_user",
      ASK_USER_ARGS,
    );
    win.emit("closed");
    await expect(pending).resolves.toBe(
      "Tool execution skipped because the turn stopped.",
    );
    await expect(start).rejects.toThrow(
      /MASTRA_AGENT_TURN_ABORTED: sender-gone/,
    );
    expect(h.owner.activeTurnCount()).toBe(0);
  });

  it("rejects an answer at its absolute deadline even before the timer callback runs", async () => {
    vi.useFakeTimers();
    const { h, context, pending, start, question } =
      await startPendingUiQuestion();
    vi.setSystemTime(question.deadlineAt);
    await expect(
      h.owner.answer(context, answerForQuestion(question)),
    ).resolves.toEqual({ status: "refused", reason: "no-pending" });
    await expect(pending).rejects.toThrow(/outcome is uncertain/);
    await expect(start).resolves.toMatchObject({
      status: "completed",
      turnId: TURN_A,
    });
    expect(h.owner.activeTurnCount()).toBe(0);
  });

  it("ends the start at the ask_user deadline with no follow-up send", async () => {
    vi.useFakeTimers();
    const { h, context, pending, start, question } =
      await startPendingUiQuestion("ask_user", ASK_USER_ARGS);
    expect(question.deadlineAt - Date.now()).toBe(
      MASTRA_AGENT_TURN_ASK_USER_TIMEOUT_MS,
    );
    await vi.advanceTimersByTimeAsync(MASTRA_AGENT_TURN_ASK_USER_TIMEOUT_MS);
    await expect(pending).rejects.toThrow("MASTRA_AGENT_LOOP_STOPPED");
    expect(await start).toMatchObject({
      status: "completed",
      turnId: TURN_A,
      loopResult: { stoppedReason: "aborted" },
    });
    await expect(
      h.owner.answer(context, answerForQuestion(question)),
    ).resolves.toEqual({
      status: "refused",
      reason: "no-pending",
    });
    expect(h.sends).toHaveLength(1);
    expect(h.owner.activeTurnCount()).toBe(0);
  });

  it("Stop consumes the hold before a late answer", async () => {
    const { h, context, pending, start, question } =
      await startPendingUiQuestion();
    expect(h.owner.cancel(context, { turnId: TURN_A })).toMatchObject({
      status: "ok",
      found: true,
    });
    await expect(pending).rejects.toThrow("MASTRA_AGENT_LOOP_STOPPED");
    expect(await start).toMatchObject({ status: "completed", turnId: TURN_A });
    await expect(
      h.owner.answer(context, answerForQuestion(question)),
    ).resolves.toEqual({
      status: "refused",
      reason: "no-pending",
    });
  });

  it("a renderer authority refusal consumes the hold and ends the start", async () => {
    const { h, context, pending, start, question } =
      await startPendingUiQuestion();
    await expect(
      h.owner.answer(context, {
        requestId: question.requestId,
        refusal: "authority-revoked",
      }),
    ).resolves.toEqual({ status: "accepted", requestId: question.requestId });
    await expect(pending).rejects.toThrow("MASTRA_AGENT_LOOP_STOPPED");
    expect(await start).toMatchObject({
      status: "completed",
      turnId: TURN_A,
      loopResult: { stoppedReason: "aborted" },
    });
    expect(h.sends).toHaveLength(1);
    expect(h.owner.activeTurnCount()).toBe(0);
  });

  it("authority loss while accepting an answer stops before another send", async () => {
    let policyChecks = 0;
    const { h, context, pending, start, question } =
      await startPendingUiQuestion(
        "get_ui_state",
        {},
        {
          policyDbExecute: async () => {
            policyChecks += 1;
            if (policyChecks === 3) throw new Error("authority revoked");
            return readAnswer([{ ai_policy: null }]);
          },
        },
      );
    await expect(
      h.owner.answer(context, answerForQuestion(question)),
    ).resolves.toEqual({ status: "accepted", requestId: question.requestId });
    await expect(pending).rejects.toThrow("MASTRA_AGENT_LOOP_STOPPED");
    expect(await start).toMatchObject({
      status: "completed",
      loopResult: { stoppedReason: "aborted" },
    });
    expect(policyChecks).toBe(3);
    expect(h.sends).toHaveLength(1);
  });

  it("rechecks chat policy after the answer and does not pass a revoked result to the tool", async () => {
    let policyChecks = 0;
    const { h, context, pending, start, question } =
      await startPendingUiQuestion(
        "get_ui_state",
        {},
        {
          policyDbExecute: async () => {
            policyChecks += 1;
            return readAnswer([
              {
                ai_policy:
                  policyChecks === 3
                    ? JSON.stringify({
                        preset: "off",
                        toggles: {
                          chat: false,
                          bodyWrite: false,
                          analysis: false,
                          structureWrite: false,
                          knowledgeWrite: false,
                        },
                      })
                    : null,
              },
            ]);
          },
        },
      );
    expect(questionDeliveries).toHaveLength(1);
    await expect(
      h.owner.answer(context, answerForQuestion(question)),
    ).resolves.toEqual({ status: "accepted", requestId: question.requestId });
    await expect(pending).rejects.toThrow("MASTRA_AGENT_LOOP_STOPPED");
    expect(await start).toMatchObject({
      status: "completed",
      loopResult: { stoppedReason: "aborted" },
    });
    expect(policyChecks).toBe(3);
    expect(h.sends).toHaveLength(1);
  });

  it.each(["profile", "workspace", "quit"] as const)(
    "forced %s interruption consumes the hold and ends start",
    async (cause) => {
      const { h, context, pending, start, question } =
        await startPendingUiQuestion();
      if (cause === "profile") await h.owner.quiesceForProfileEgress();
      if (cause === "workspace") {
        const lease = await h.owner.quiesceForWorkspaceSwitch();
        await lease.resume(false);
      }
      if (cause === "quit") await h.owner.shutdown();
      await expect(pending).rejects.toThrow("MASTRA_AGENT_TURN_ABORTED");
      await expect(start).rejects.toThrow("MASTRA_AGENT_TURN_ABORTED");
      await expect(
        h.owner.answer(context, answerForQuestion(question)),
      ).resolves.toEqual({
        status: "refused",
        reason: "no-pending",
      });
      expect(h.owner.activeTurnCount()).toBe(0);
      expect(h.terminalsOf()).toHaveLength(1);
    },
  );

  it.each([
    "destroyed",
    "render-process-gone",
    "navigation",
    "closed",
  ] as const)(
    "screen loss (%s) consumes the hold and ends start",
    async (event) => {
      const { h, context, sender, win, pending, start, question } =
        await startPendingUiQuestion();
      if (event === "destroyed") sender.emit("destroyed");
      if (event === "render-process-gone") sender.emit("render-process-gone");
      if (event === "navigation") {
        sender.emit("did-start-navigation", {
          isMainFrame: true,
          isSameDocument: false,
        });
      }
      if (event === "closed") win.emit("closed");
      await expect(pending).rejects.toThrow("MASTRA_AGENT_TURN_ABORTED");
      await expect(start).rejects.toThrow("MASTRA_AGENT_TURN_ABORTED");
      await expect(
        h.owner.answer(context, answerForQuestion(question)),
      ).resolves.toEqual({
        status: "refused",
        reason: "no-pending",
      });
      expect(h.owner.activeTurnCount()).toBe(0);
    },
  );

  it("does not read resumeData or approved from tool context or answers", () => {
    const source = readFileSync(
      new URL("./mastraTurnOwner.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/\b(?:resumeData|approved)\b/u);
  });

  it.each([
    { 状態: "窓が有効", destroyed: false },
    { 状態: "窓が破棄済み", destroyed: true },
  ])(
    "Mastra の書き込み認可を待った後に $状態 のとき、窓の状態を再確認する",
    async ({ destroyed }) => {
      const toolName = "add_event_relation";
      const toolCallId = "relation";
      const modelInput = { causeEventId: "cause", effectEventId: "effect" };
      const bindingStarted = deferred<void>();
      const bindingReady = deferred<void>();
      const agentEventRelationAdd = vi.fn(async (_payload: unknown) =>
        JSON.stringify({ entityId: "effect", undoJournalId: "undo" }),
      );
      const h = harness({
        responses: [
          {
            blocks: [
              {
                type: "tool_use",
                id: toolCallId,
                name: toolName,
                input: modelInput,
              },
            ],
            stopReason: "tool_use",
          },
        ],
        nativeWriterMethods: { agentEventRelationAdd },
        issueWriteCapabilities: (senderId, args, response, backend, identity) =>
          issueAgentAuthorityCapabilitiesForSender(
            senderId,
            { ...args },
            response,
            backend,
            identity as Parameters<
              typeof issueAgentAuthorityCapabilitiesForSender
            >[4],
          ),
        agentAuthorityRequestId,
        bindWriteCapability: async (...args) => {
          bindingStarted.resolve();
          await bindingReady.promise;
          return consumeAndBindAgentAuthorityCapability(...args);
        },
        sendWriteCompleted: () => true,
        runTurn: async (input) => {
          await sendPreparedRequest(input, auditRequestFor(input), 0);
          const binding = input.bindings?.find(
            (item) => item.name === toolName,
          );
          if (!binding) throw new Error("書き込みツールが見つかりません");
          await binding.execute(
            { ...modelInput, expected: { forged: true } },
            {
              toolCallId,
              signal: input.signal,
            },
          );
        },
      });
      const { context, win } = h.newContext();
      const started = h.owner.start(
        context,
        startRequest(TURN_A, { tools: [toolName] }),
      );
      try {
        await Promise.race([bindingStarted.promise, started]);
        win.destroyed = destroyed;
      } finally {
        bindingReady.resolve();
      }
      if (destroyed) {
        await expect(started).rejects.toThrow(
          /MASTRA_AGENT_TURN_ABORTED: sender-gone/,
        );
        expect(agentEventRelationAdd).not.toHaveBeenCalled();
      } else {
        await expect(started).resolves.toMatchObject({ status: "completed" });
        expect(agentEventRelationAdd).toHaveBeenCalledTimes(1);
        expect(agentEventRelationAdd.mock.calls[0]?.[0]).not.toHaveProperty(
          "expected",
        );
      }
    },
  );

  it("回が束縛より先に終わったら、後から返った束縛の札は始まらず、Native の書込みは呼ばれない", async () => {
    const toolName = "create_foreshadow";
    const toolCallId = "write-after-turn";
    const bindingStarted = deferred<void>();
    const bindingReady = deferred<void>();
    const executed = deferred<unknown>();
    const agentForeshadowCreate = vi.fn(async (_payload: unknown) =>
      JSON.stringify({ entityId: "item", undoJournalId: "undo" }),
    );
    const bindWriteCapability = vi.fn(
      async (
        ...args: Parameters<typeof consumeAndBindAgentAuthorityCapability>
      ) => {
        bindingStarted.resolve();
        await bindingReady.promise;
        return consumeAndBindAgentAuthorityCapability(...args);
      },
    );
    const h = harness({
      responses: [
        {
          blocks: [
            {
              type: "tool_use",
              id: toolCallId,
              name: toolName,
              input: { title: "clue" },
            },
          ],
          stopReason: "tool_use",
        },
      ],
      nativeWriterMethods: { agentForeshadowCreate },
      issueWriteCapabilities: (senderId, args, response, backend, identity) =>
        issueAgentAuthorityCapabilitiesForSender(
          senderId,
          { ...args },
          response,
          backend,
          identity as Parameters<
            typeof issueAgentAuthorityCapabilitiesForSender
          >[4],
        ),
      agentAuthorityRequestId,
      bindWriteCapability,
      sendWriteCompleted: () => true,
      runTurn: async (input) => {
        await sendPreparedRequest(input, auditRequestFor(input), 0);
        const binding = input.bindings?.find((item) => item.name === toolName);
        if (!binding) throw new Error("書き込みツールが見つかりません");
        // The call is not awaited: the turn ends while its binding is held.
        void binding
          .execute({ title: "clue" }, { toolCallId, signal: input.signal })
          .then(executed.resolve, executed.resolve);
        await Promise.race([bindingStarted.promise, executed.promise]);
      },
    });
    const { context } = h.newContext();
    await expect(
      h.owner.start(context, startRequest(TURN_A, { tools: [toolName] })),
    ).resolves.toMatchObject({ status: "completed" });
    expect(bindWriteCapability).toHaveBeenCalledOnce();
    bindingReady.resolve();
    expect(await executed.promise).toEqual(
      new Error("AGENT_WRITE_TICKET_UNAVAILABLE"),
    );
    expect(agentForeshadowCreate).not.toHaveBeenCalled();
  });

  function foreshadowWriteHarness(
    responses: AgentWireResponse[],
    agentForeshadowCreate: NapiBackendLike["agentForeshadowCreate"],
    overrides: Parameters<typeof harness>[0] = {},
  ) {
    return harness({
      responses,
      nativeWriterMethods: { agentForeshadowCreate },
      issueWriteCapabilities: (senderId, args, response, backend, identity) =>
        issueAgentAuthorityCapabilitiesForSender(
          senderId,
          { ...args },
          response,
          backend,
          identity as Parameters<
            typeof issueAgentAuthorityCapabilitiesForSender
          >[4],
        ),
      agentAuthorityRequestId,
      bindWriteCapability: consumeAndBindAgentAuthorityCapability,
      sendWriteCompleted: () => true,
      runTurn: driveCoreReadOwnerLoop,
      ...overrides,
    });
  }

  function foreshadowPlacement(mode: string): NapiBackendLike["dbExecute"] {
    return async (_sql, params) =>
      readAnswer(
        Array.isArray(params) &&
          params[0] === PROJECT_ID &&
          params[1] === "foreshadow-1"
          ? [
              {
                id: "foreshadow-1",
                is_orphan: 0,
                project_id: PROJECT_ID,
                archived_at: null,
                node_type: "note",
                context_mode: mode,
              },
            ]
          : [],
      );
  }

  async function runForeshadowUpdate(
    mode: string,
    id: string,
    baseVersion: number,
  ) {
    const name = "update_foreshadow";
    const input = { id, baseVersion, title: "Revised" };
    const row = { title: "Original", version: 4 };
    const writer = vi.fn(async (payload: unknown) => {
      const patch = payload as {
        foreshadowId: string;
        baseVersion: number;
        title: string;
      };
      if (patch.foreshadowId !== "foreshadow-1")
        throw new Error("foreshadow not found in project");
      if (patch.baseVersion !== row.version)
        throw new Error(`FORESHADOW_VERSION_MISMATCH: ${row.version}`);
      row.title = patch.title;
      row.version++;
      return JSON.stringify({
        entityId: patch.foreshadowId,
        undoJournalId: "undo",
      });
    });
    const bind = vi.fn(consumeAndBindAgentAuthorityCapability);
    const h = foreshadowWriteHarness(
      [
        {
          blocks: [{ type: "tool_use", id: "call", name, input }],
          stopReason: "tool_use",
        },
      ],
      vi.fn(),
      {
        nativeWriterMethods: { agentForeshadowUpdate: writer },
        readDbExecute: foreshadowPlacement(mode),
        bindWriteCapability: bind,
      },
    );
    completed(
      await h.owner.start(
        h.newContext().context,
        startRequest(TURN_A, { tools: [name] }),
      ),
    );
    return { row, writer, bind, reply: h.sends[1]?.args.messages.at(-1) };
  }

  it("update_foreshadow: 除外は版にかかわらず未発見と同じ返答で書き込まない", async () => {
    const missing = await runForeshadowUpdate("hidden", "missing", 4);
    expect(missing.reply).toStrictEqual({
      role: "tool_result",
      toolUseId: "call",
      content: "Error: foreshadow not found in project",
      isError: true,
    });
    for (const version of [4, 3]) {
      const hidden = await runForeshadowUpdate(
        "hidden",
        "foreshadow-1",
        version,
      );
      expect.soft(hidden.reply).toStrictEqual(missing.reply);
      expect.soft(hidden.row).toStrictEqual({ title: "Original", version: 4 });
      expect.soft(hidden.bind).not.toHaveBeenCalled();
      expect.soft(hidden.writer).not.toHaveBeenCalled();
    }
    expect(missing.writer).not.toHaveBeenCalled();
  });

  it("update_foreshadow: 手動のみのノートの伏線は更新できる", async () => {
    const { row, writer, reply } = await runForeshadowUpdate(
      "suppress",
      "foreshadow-1",
      4,
    );
    expect(writer).toHaveBeenCalledOnce();
    expect(row).toStrictEqual({ title: "Revised", version: 5 });
    expect(reply).toStrictEqual({
      role: "tool_result",
      toolUseId: "call",
      content: JSON.stringify({
        entityId: "foreshadow-1",
        undoJournalId: "undo",
      }),
      isError: false,
    });
  });

  it.each([false, true])(
    "監査・書込み結果・表示用の記録を固定する（回の記録: %s）",
    async (enabled) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const ids = vi
        .spyOn(crypto, "randomUUID")
        .mockImplementation(uuid as typeof crypto.randomUUID);
      try {
        const { responses, name, writer } = foreshadowWriteSequence([
          "fixed-call",
        ]);
        const write = vi.fn(writer);
        const { recorder, runRecording } = recording();
        const h = foreshadowWriteHarness(
          responses,
          write,
          enabled ? { runRecording } : {},
        );
        const result = completed(
          await h.owner.start(
            h.newContext().context,
            startRequest(TURN_A, { tools: [name] }),
          ),
        );
        expect(recorder.start).toHaveBeenCalledTimes(Number(enabled));
        expect(recorder.recordResponse).toHaveBeenCalledTimes(enabled ? 2 : 0);
        expect(write).toHaveBeenCalledOnce();
        expect(writeCalls).toEqual({ open: 1, start: 1 });
        const digest = (value: unknown) =>
          createHash("sha256").update(JSON.stringify(value)).digest("hex");
        expect(digest(h.appended)).toBe(
          "41238f58789c63d6149faa63f67063ce9c4eb4ac9d7cbe0a39fcd12e20c9cb68",
        );
        expect(
          digest([
            h.sends.map(({ args }) => args.messages),
            result,
            progressDeliveries,
          ]),
        ).toBe(
          "f490850bb3f66b13049f34bf7067b62df22ab31251075d425372a986681fb82f",
        );
      } finally {
        ids.mockRestore();
      }
    },
  );

  // 代替ループの送信は実行の確認用。保証するのは owner の記録で、実 SDK の履歴ではない（U2c）。
  it("keeps both write records and undo IDs in the owner when two responses reuse a toolCallId", async () => {
    const name = "create_foreshadow";
    const id = "reused-write";
    const writes = [1, 2].map((n) => ({
      params: { title: `dummy-${n}` },
      content: { entityId: `item-${n}`, undoJournalId: `undo-${n}` },
    }));
    const writer = vi
      .fn<(payload: unknown) => Promise<string>>()
      .mockResolvedValueOnce(JSON.stringify(writes[0]!.content))
      .mockResolvedValueOnce(JSON.stringify(writes[1]!.content));
    const h = foreshadowWriteHarness(
      writes.map(({ params }) => ({
        blocks: [{ type: "tool_use", id, name, input: params }],
        stopReason: "tool_use",
      })),
      writer,
    );
    const { context } = h.newContext();
    const result = completed(
      await h.owner.start(context, startRequest(TURN_A, { tools: [name] })),
    );

    const executions = h.sends
      .slice(0, 2)
      .map(({ args }) => args.auditContext.executionId);
    expect(new Set(executions).size).toBe(2);
    expect(writer).toHaveBeenCalledTimes(2);
    writes.forEach(({ params }, index) => {
      expect(writer.mock.calls[index]?.[0]).toMatchObject({
        ...params,
        executionId: executions[index],
        toolCallId: id,
      });
    });
    expect(
      h.sends[2]?.args.messages.filter(({ role }) => role === "tool_result"),
    ).toEqual(
      writes.map(({ content }) => ({
        role: "tool_result",
        toolUseId: id,
        content: JSON.stringify(content),
        isError: false,
      })),
    );
    expect(parseMastraAgentTurnStartResult(result)).not.toBeNull();
    expect(result.loopResult?.toolCallRecords).toMatchObject(
      writes.map(({ params, content }) => ({
        name,
        params,
        content,
        undoId: content.undoJournalId,
        resultSummary: `${name} completed`,
      })),
    );
  });

  function foreshadowWriteSequence(ids: string[]) {
    const name = "create_foreshadow" as const;
    const records = ids.map((_, i) => ({
      name,
      params: { title: `dummy-${i}` },
      content: { entityId: `item-${i}`, undoJournalId: `undo-${i}` },
      undoId: `undo-${i}`,
      resultSummary: `${name} completed`,
    }));
    const responses: AgentWireResponse[] = ids.map((id, i) => ({
      blocks: [{ type: "tool_use", id, name, input: records[i]!.params }],
      stopReason: "tool_use",
    }));
    let n = 0;
    const writer = async () => JSON.stringify(records[n++]!.content);
    return { name, records, responses, writer };
  }

  it.each([false, true])(
    "直接の書込みは許可がある時だけ札を一度使う（許可: %s）",
    async (granted) => {
      const { name, responses, writer } = foreshadowWriteSequence(["write"]);
      const native = vi.fn(writer);
      const h = foreshadowWriteHarness(
        responses,
        native,
        granted
          ? {}
          : {
              issueWriteCapabilities: async (_sender, _args, response) =>
                response,
            },
      );
      const { context } = h.newContext();
      completed(
        await h.owner.start(context, startRequest(TURN_A, { tools: [name] })),
      );
      if (granted) {
        expect(native).toHaveBeenCalledTimes(1);
        expect(writeCalls).toEqual({ open: 1, start: 1 });
      } else {
        expect(h.sends[1]?.args.messages.at(-1)).toMatchObject({
          isError: true,
          content: expect.stringContaining(
            "MASTRA_AGENT_WRITE_CAPABILITY_MISSING",
          ),
        });
        expect(native).not.toHaveBeenCalled();
        expect(writeCalls).toEqual({ open: 0, start: 0 });
      }
    },
  );

  async function holdDirectWrite() {
    const { name, responses, records } = foreshadowWriteSequence(["write"]);
    const dispatched = deferred<void>();
    const native = deferred<string>();
    const h = foreshadowWriteHarness(responses, () => {
      dispatched.resolve();
      return native.promise;
    });
    const { context } = h.newContext();
    const started = h.owner.start(
      context,
      startRequest(TURN_A, { tools: [name] }),
    );
    await dispatched.promise;
    return {
      owner: h.owner,
      started,
      native,
      finish: () => native.resolve(JSON.stringify(records[0]!.content)),
    };
  }

  it("同じ作品の書込みだけを直列にし、Native で失敗しても枠を解放して次へ進む", async () => {
    const { name, responses, writer } = foreshadowWriteSequence([
      "first",
      "next",
      "other",
    ]);
    const dispatched = deferred<void>();
    const native = deferred<string>();
    const write = vi
      .fn<(payload: unknown) => Promise<string>>(writer)
      .mockImplementationOnce(() => {
        dispatched.resolve();
        return native.promise;
      });
    const h = foreshadowWriteHarness(responses, write);
    const start = (projectId: string) =>
      h.owner.start(
        h.newContext().context,
        startRequest(uuid(), { projectId, tools: [name] }),
      );
    const first = start(PROJECT_ID);
    await dispatched.promise;
    expect(writeCalls.start).toBe(1);
    const next = start(PROJECT_ID);
    const other = start("project-2");
    try {
      completed(await other);
      expect(writeCalls.start).toBe(2);
      expect(write.mock.calls[1]?.[0]).toMatchObject({
        projectId: "project-2",
        toolCallId: "other",
      });
    } finally {
      native.reject(new Error("write failed"));
      completed(await first);
      completed(await next);
    }
    expect(write).toHaveBeenCalledTimes(3);
    expect(write.mock.calls[2]?.[0]).toMatchObject({
      projectId: PROJECT_ID,
      toolCallId: "next",
    });
    expect(h.owner.slotsInUse()).toBe(0);
  });

  const proposal = {
    type: "tool_use" as const,
    id: "proposal",
    name: "propose_scene_body" as const,
    input: { sceneId: "scene-1", text: "dummy", mode: "append" },
  };

  it("委譲を送信できなければ窓の消失を待たず同じ作品の次の書込みを通す", async () => {
    const { name, responses, writer } = foreshadowWriteSequence(["next"]);
    const write = vi.fn(writer);
    const h = foreshadowWriteHarness(
      [{ blocks: [proposal], stopReason: "tool_use" }, ...responses],
      write,
      { sendQuestion: () => false },
    );
    const { context, win } = h.newContext();
    completed(
      await h.owner.start(
        context,
        startRequest(TURN_A, { tools: [proposal.name, name] }),
      ),
    );
    expect(write).toHaveBeenCalledOnce();
    expect(win.listenerCount("closed")).toBe(0);
  });

  it.each([
    ["停止", "完了"],
    ["期限切れ", "完了"],
    ["停止", "未実行の通知"],
    ["停止", "画面の交替"],
    ["停止", "窓の消失"],
    ["期限切れ", "窓の消失"],
  ])(
    "委譲後の%sで呼び手だけ戻り、%sまで同じ作品の書込みを待つ",
    async (end, receipt) => {
      vi.useFakeTimers();
      const { name, responses, writer } = foreshadowWriteSequence(["next"]);
      const write = vi.fn(writer);
      const executing = vi.fn();
      const turns: AgentWireResponse[] = [
        { blocks: [proposal], stopReason: "tool_use" },
      ];
      const h = foreshadowWriteHarness(turns, write, {
        runTurn: (input) => driveCoreReadOwnerLoop(input, false, executing),
      });
      const { context, win, sender } = h.newContext();
      const first = h.owner.start(
        context,
        startRequest(TURN_A, { tools: [proposal.name] }),
      );
      await vi.advanceTimersByTimeAsync(0);
      const question =
        questionDeliveries[0]![2] as MastraAgentTurnQuestionPayload;
      if (end === "停止") h.owner.cancel(context, { turnId: TURN_A });
      else
        await vi.advanceTimersByTimeAsync(MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT_MS);
      completed(await first);
      const next = h.newContext();
      const answer = {
        requestId: question.requestId,
        result: {
          toolCallId: proposal.id,
          name: proposal.name,
          content: null,
          summary: "done",
          tokensUsed: 1,
        },
      };
      await h.owner.answer(next.context, answer);
      await h.owner.answer(context, {
        ...answer,
        result: { ...answer.result, toolCallId: "other" },
      });
      sender.emit("did-start-navigation", { isMainFrame: true });
      turns[h.sends.length] = responses[0]!;
      const second = h.owner.start(
        next.context,
        startRequest(uuid(), { tools: [name] }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(executing).toHaveBeenCalledTimes(2);
      expect(write).not.toHaveBeenCalled();
      if (receipt === "完了" || receipt === "未実行の通知") {
        const response =
          receipt === "完了"
            ? answer
            : {
                requestId: question.requestId,
                refusal: "authority-revoked" as const,
              };
        expect(await h.owner.answer(context, response)).toEqual({
          status: "refused",
          reason: "no-pending",
        });
      } else if (receipt === "画面の交替") {
        sender.emit("did-navigate");
      } else {
        win.destroyed = true;
        win.emit("closed");
      }
      completed(await second);
      expect(write).toHaveBeenCalledOnce();
      expect(win.listenerCount("closed")).toBe(0);
      expect(sender.listenerCount("destroyed")).toBe(0);
    },
  );

  it.each(["完了通知", "窓の消失"])(
    "委譲待ちの直接書込みは停止ですぐ枠を返し、後続は%sまで待つ",
    async (receipt) => {
      vi.useFakeTimers();
      const { name, responses, writer } = foreshadowWriteSequence(["b", "c"]);
      const write = vi.fn<(payload: unknown) => Promise<string>>(writer);
      const executing = vi.fn();
      const h = foreshadowWriteHarness(
        [{ blocks: [proposal], stopReason: "tool_use" }, ...responses],
        write,
        { runTurn: (input) => driveCoreReadOwnerLoop(input, false, executing) },
      );
      const a = h.newContext();
      const first = h.owner.start(
        a.context,
        startRequest(TURN_A, { tools: [proposal.name] }),
      );
      await vi.advanceTimersByTimeAsync(0);
      const question =
        questionDeliveries[0]![2] as MastraAgentTurnQuestionPayload;
      h.owner.cancel(a.context, { turnId: TURN_A });
      completed(await first);

      const b = h.newContext();
      const turnId = uuid();
      const second = h.owner.start(
        b.context,
        startRequest(turnId, { tools: [name] }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(executing).toHaveBeenCalledTimes(2);
      expect(h.owner.slotsInUse()).toBe(1);
      h.owner.cancel(b.context, { turnId });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.owner.slotsInUse()).toBe(0);
      expect(completed(await second).loopResult?.stoppedReason).toBe("aborted");

      const third = h.owner.start(
        h.newContext().context,
        startRequest(uuid(), { tools: [name] }),
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(executing).toHaveBeenCalledTimes(3);
      expect(writeCalls.open).toBe(0);
      if (receipt === "窓の消失") {
        a.win.destroyed = true;
        a.win.emit("closed");
      } else {
        await h.owner.answer(a.context, {
          requestId: question.requestId,
          result: {
            toolCallId: question.toolCallId,
            name: question.toolName,
            content: null,
            summary: "done",
            tokensUsed: 1,
          },
        });
      }
      completed(await third);
      expect(write.mock.calls).toMatchObject([[{ toolCallId: "c" }]]);
      expect(h.owner.slotsInUse()).toBe(0);
    },
  );

  async function queueProjectWrites() {
    vi.useFakeTimers();
    const { name, responses, records, writer } = foreshadowWriteSequence([
      "a",
      "b",
      "c",
    ]);
    const native = deferred<string>();
    const write = vi
      .fn<(payload: unknown) => Promise<string>>(writer)
      .mockImplementationOnce(() => native.promise);
    const executing = vi.fn();
    const h = foreshadowWriteHarness(responses, write, {
      runTurn: (input) => driveCoreReadOwnerLoop(input, false, executing),
    });
    const start = async (position: number) => {
      const { context } = h.newContext();
      const turnId = uuid();
      const result = h.owner.start(
        context,
        startRequest(turnId, { tools: [name] }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(executing).toHaveBeenCalledTimes(position);
      return { context, turnId, result };
    };
    const a = await start(1);
    expect(write).toHaveBeenCalledOnce();
    const b = await start(2);
    return {
      owner: h.owner,
      a,
      b,
      startC: () => start(3),
      finishA: () => native.resolve(JSON.stringify(records[0]!.content)),
      async checkWrites(c: typeof a) {
        completed(await c.result);
        expect(write.mock.calls).toMatchObject([
          [{ toolCallId: "a" }],
          [{ toolCallId: "c" }],
        ]);
        // 束縛後にも生存を確認するので、待機直後に札を開いていないことも見る。
        expect(writeCalls).toEqual({ open: 2, start: 2 });
        expect(h.owner.slotsInUse()).toBe(0);
      },
    };
  }

  it("同じ作品の書込み待ちで B を停止すると、A の後に B の札を開かず C を書き込む", async () => {
    const { owner, a, b, startC, finishA, checkWrites } =
      await queueProjectWrites();
    const c = await startC();
    expect(owner.cancel(b.context, { turnId: b.turnId })).toMatchObject({
      found: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(writeCalls.open).toBe(1);
    finishA();
    completed(await a.result);
    expect(completed(await b.result).loopResult?.stoppedReason).toBe("aborted");
    await checkWrites(c);
  });

  it("同じ作品の書込み待ちで作業場を切り替えると、B の札を開かず再開後の C を書き込む", async () => {
    const { owner, a, b, startC, finishA, checkWrites } =
      await queueProjectWrites();
    const lease = owner.quiesceForWorkspaceSwitch();
    await expect(a.result).rejects.toThrow("ABORTED: workspace-switch");
    await expect(b.result).rejects.toThrow("ABORTED: workspace-switch");
    await vi.advanceTimersByTimeAsync(MASTRA_TURN_FORCED_BOUND_MS);
    await (await lease).resume(false);
    const c = await startC();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writeCalls.open).toBe(1);
    finishA();
    await checkWrites(c);
  });

  it.each([
    ["workspace-switch", MASTRA_TURN_FORCED_BOUND_MS],
    ["quit", MASTRA_TURN_QUIT_BOUND_MS],
  ] as const)(
    "%s は直接の書込みを上限まで待ち、その後も結果が届くまで枠を保つ",
    async (cause, bound) => {
      vi.useFakeTimers();
      const { owner, started, finish } = await holdDirectWrite();
      const done = vi.fn();
      const wait =
        cause === "quit" ? owner.shutdown() : owner.quiesceForWorkspaceSwitch();
      void wait.then(done);
      await expect(started).rejects.toThrow(`ABORTED: ${cause}`);
      await vi.advanceTimersByTimeAsync(bound - 1);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toHaveBeenCalledTimes(1);
      expect(owner.activeTurnCount()).toBe(0);
      expect(owner.slotsInUse()).toBe(1);
      const lease = await wait;
      if (lease) await lease.resume(false);
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(owner.slotsInUse()).toBe(0);
    },
  );

  it("二度目の切替も切り離した回の直接の書込みを待ち、結果が届けばすぐ進む", async () => {
    vi.useFakeTimers();
    const { owner, started, finish } = await holdDirectWrite();
    const first = owner.quiesceForWorkspaceSwitch();
    await expect(started).rejects.toThrow("ABORTED: workspace-switch");
    await vi.advanceTimersByTimeAsync(MASTRA_TURN_FORCED_BOUND_MS);
    await (await first).resume(false);
    const done = vi.fn();
    const second = owner.quiesceForWorkspaceSwitch();
    void second.then(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).not.toHaveBeenCalled();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledTimes(1);
    await (await second).resume(false);
    expect(owner.slotsInUse()).toBe(0);
  });

  it("終了は直接の書込みが返れば上限を待たない", async () => {
    vi.useFakeTimers();
    const { owner, started, finish } = await holdDirectWrite();
    const done = vi.fn();
    void owner.shutdown().then(done);
    await expect(started).rejects.toThrow("ABORTED: quit");
    await vi.advanceTimersByTimeAsync(0);
    expect(done).not.toHaveBeenCalled();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledTimes(1);
    expect(owner.slotsInUse()).toBe(0);
  });

  it.each([
    { ids: ["A", "A", "A"], checks: 1 },
    { ids: ["A", "B", "C"], checks: 1 },
  ])(
    "validates the loop aggregate for three valid writes with IDs $ids (checks: $checks)",
    async ({ ids, checks }) => {
      const { name, records, responses, writer } = foreshadowWriteSequence(ids);
      const h = foreshadowWriteHarness(responses, writer);
      const { context } = h.newContext();
      vi.mocked(parseMastraAgentTurnLoopResult).mockClear();
      const result = completed(
        await h.owner.start(context, startRequest(TURN_A, { tools: [name] })),
      );
      expect(parseMastraAgentTurnLoopResult).toHaveBeenCalledTimes(checks);
      expect(parseMastraAgentTurnStartResult(result)).not.toBeNull();
      expect(result.loopResult?.toolCallRecords).toMatchObject(records);
    },
  );

  it.each([
    { test: "R1", ids: ["A"], index: 1 },
    { test: "R2", ids: ["A"], index: 0 },
    { test: "R3", ids: ["A"], index: 1, deep: true },
    { test: "R4", ids: ["A", "C", "A"], index: 1 },
  ])(
    "U2d $test: skips only the unrecordable first B read and preserves writes $ids",
    async ({ ids, index, deep }) => {
      const { name, records, responses, writer } = foreshadowWriteSequence(ids);
      const readName = "list_open_foreshadows";
      let input: Record<string, unknown> = { constructor: 1 };
      if (deep) {
        input = {};
        for (let i = 0; i < 65; i++) input = { child: input };
      }
      responses.splice(index, 0, {
        blocks: [{ type: "tool_use", id: "B", name: readName, input }],
        stopReason: "tool_use",
      });
      const count = responses.length;
      responses.push({
        blocks: [{ type: "text", content: "dummy" }],
        stopReason: "end_turn",
        inputTokens: 12,
        outputTokens: 3,
        cost: 0.5,
      });
      const read = vi.fn(async () =>
        JSON.stringify({ foreshadows: [], setups: [] }),
      );
      const h = foreshadowWriteHarness(responses, writer, {
        nativeReadMethods: { foreshadowListOpenForContext: read },
      });
      const { context } = h.newContext();
      vi.mocked(parseMastraAgentTurnLoopResult).mockClear();
      const result = await h.owner.start(
        context,
        startRequest(TURN_A, { tools: [name, readName] }),
      );
      expect(read).toHaveBeenCalledTimes(1);
      expect(parseMastraAgentTurnStartResult(result)).toMatchObject({
        status: "completed",
        loopResult: {
          finalText: "dummy",
          usage: {
            totalTokens: records.reduce(
              (sum, record) => sum + JSON.stringify(record.content).length,
              "[]".length,
            ),
            tokensIn: 12,
            tokensOut: 3,
            cost: 0.5,
          },
          toolCallRecords: records,
        },
      });
      expect(parseMastraAgentTurnLoopResult).toHaveBeenCalledTimes(
        1 + count + 1,
      );
    },
  );

  it("U2d: reserves first writes when only the aggregate exceeds the text limit", async () => {
    const { name, records, responses, writer } = foreshadowWriteSequence([
      "A",
      "A",
      "C",
    ]);
    records[1]!.params.title = "x".repeat(2048);
    responses.push({
      blocks: [
        {
          type: "text",
          content: "x".repeat(MASTRA_AGENT_TURN_TOTAL_TEXT_UTF16_MAX - 1500),
        },
      ],
      stopReason: "end_turn",
    });
    const h = foreshadowWriteHarness(responses, writer);
    const { context } = h.newContext();
    vi.mocked(parseMastraAgentTurnLoopResult).mockClear();
    const result = completed(
      await h.owner.start(context, startRequest(TURN_A, { tools: [name] })),
    );
    expect(parseMastraAgentTurnStartResult(result)).not.toBeNull();
    expect(parseMastraAgentTurnLoopResult).toHaveBeenCalledTimes(1 + 3 + 1 + 1);
    expect(result.loopResult?.toolCallRecords).toMatchObject([
      records[0],
      records[2],
    ]);
  });

  it("keeps the later A write before the first B write after skipping an unrecordable A read", async () => {
    const { name, records, responses, writer } = foreshadowWriteSequence([
      "A",
      "A",
      "B",
    ]);
    const readName = "list_open_foreshadows";
    responses.splice(1, 0, {
      blocks: [
        {
          type: "tool_use",
          id: "A",
          name: readName,
          input: JSON.parse('{"constructor":1}'),
        },
      ],
      stopReason: "tool_use",
    });
    const read = vi.fn(async () =>
      JSON.stringify({ foreshadows: [], setups: [] }),
    );
    const h = foreshadowWriteHarness(responses, writer, {
      nativeReadMethods: { foreshadowListOpenForContext: read },
    });
    const { context } = h.newContext();
    const result = completed(
      await h.owner.start(
        context,
        startRequest(TURN_A, { tools: [name, readName] }),
      ),
    );
    expect(read).toHaveBeenCalledTimes(1);
    expect(parseMastraAgentTurnStartResult(result)).not.toBeNull();
    expect(result.loopResult?.toolCallRecords).toMatchObject(records);
  });

  it("preserves the owner's first undo ID when a staged proposal reuses the toolCallId", async () => {
    const id = "reused-write";
    const written = { entityId: "item-1", undoJournalId: "undo-1" };
    const staged = {
      stagingId: "stage-1",
      sceneId: "scene-1",
      status: "proposed",
    };
    const calls = [
      { name: "create_foreshadow", input: { title: "dummy" } },
      {
        name: "propose_scene_body",
        input: { sceneId: staged.sceneId, text: "dummy", mode: "append" },
      },
    ] as const;
    const h = foreshadowWriteHarness(
      calls.map((call) => ({
        blocks: [{ type: "tool_use", id, ...call }],
        stopReason: "tool_use",
      })),
      async () => JSON.stringify(written),
    );
    const { context } = h.newContext();
    const started = h.owner.start(
      context,
      startRequest(TURN_A, { tools: calls.map(({ name }) => name) }),
    );
    await vi.waitFor(() => expect(questionDeliveries).toHaveLength(1));
    const question =
      questionDeliveries[0]?.[2] as MastraAgentTurnQuestionPayload;
    const [first, second] = h.sends.map(
      ({ args }) => args.auditContext.executionId,
    );
    expect(second).not.toBe(first);
    expect(question.authorization?.executionId).toBe(second);
    await h.owner.answer(context, {
      requestId: question.requestId,
      result: {
        toolCallId: id,
        name: "propose_scene_body",
        content: staged,
        summary: "staged",
        tokensUsed: 1,
      },
    });
    const result = completed(await started);
    const records = result.loopResult!.toolCallRecords;
    expect(records).toMatchObject([
      {
        name: "create_foreshadow",
        content: written,
        undoId: written.undoJournalId,
      },
      { name: "propose_scene_body", content: staged },
    ]);
    expect.soft(Object.hasOwn(records[1], "undoId")).toBe(false);
    expect(parseMastraAgentTurnStartResult(result)?.status).toBe("completed");
  });

  it.each([
    ["R1", '{"constructor":1}'],
    ["R2", '{"__proto__":1}'],
  ])(
    "%s: the owner keeps the first write and runs the reused-ID read without recording %s",
    async (_, json) => {
      const id = "reused";
      const name = "create_foreshadow";
      const readName = "list_open_foreshadows";
      const params = { title: "dummy" };
      const content = { entityId: "item-1", undoJournalId: "undo-1" };
      const read = vi.fn(async () =>
        JSON.stringify({ foreshadows: [], setups: [] }),
      );
      const h = foreshadowWriteHarness(
        [
          {
            blocks: [{ type: "tool_use", id, name, input: params }],
            stopReason: "tool_use",
          },
          {
            blocks: [
              { type: "tool_use", id, name: readName, input: JSON.parse(json) },
            ],
            stopReason: "tool_use",
          },
        ],
        async () => JSON.stringify(content),
        { nativeReadMethods: { foreshadowListOpenForContext: read } },
      );
      const { context } = h.newContext();
      const started = h.owner.start(
        context,
        startRequest(TURN_A, { tools: [name, readName] }),
      );
      const result = completed(await started);
      expect(h.sends[1]!.args.auditContext.executionId).not.toBe(
        h.sends[0]!.args.auditContext.executionId,
      );
      expect(read).toHaveBeenCalledTimes(1);
      const messages = h.sends.map(({ args }) => args.messages);
      expect(messages[2]?.at(-1)).toEqual({
        role: "tool_result",
        toolUseId: id,
        content: "[]",
        isError: false,
      });
      expect(JSON.stringify([messages, result, h.logs])).not.toContain(
        "MASTRA_AGENT_TOOL_INPUT_UNRECORDABLE",
      );
      const records = result.loopResult!.toolCallRecords;
      expect(records[0]).toMatchObject({
        name,
        params,
        content,
        undoId: content.undoJournalId,
      });
      expect.soft(parseMastraAgentTurnStartResult(result)).not.toBeNull();
      expect(records.length).toBe(1);
    },
  );

  it.each([
    ["R3", "completed"],
    ["R4", "aborted"],
  ])(
    "%s: the owner keeps the first undo ID but omits a reused-ID write whose content exceeds aggregate depth (%s)",
    async (_, reason) => {
      const name = "create_foreshadow";
      const id = "reused";
      const stop = reason === "aborted";
      const first = { entityId: "item-1", undoJournalId: "undo-1" };
      // content 単体では深さ 62、集計内では 65（上限 64）。
      let nested: unknown = "leaf";
      for (let i = 0; i < 61; i++) nested = { child: nested };
      const second = { entityId: "item-2", undoJournalId: "undo-2", nested };
      const secondText = JSON.stringify(second);
      // 予算 2000 の 25% で切った、AI に渡す文。
      const delivered = `${secondText.slice(0, 500)}...[truncated: 元 ${secondText.length} tokens]`;
      const writer = vi
        .fn<(payload: unknown) => Promise<string>>()
        .mockResolvedValueOnce(JSON.stringify(first))
        .mockResolvedValueOnce(JSON.stringify(second));
      const pending = {
        type: "tool_use" as const,
        id: "pending",
        name: "get_scene",
        input: { id: "scene-1" },
      };
      const h = foreshadowWriteHarness(
        [1, 2].map((n) => ({
          blocks: [
            ...(stop && n === 2 ? [pending] : []),
            { type: "tool_use", id, name, input: { title: `dummy-${n}` } },
          ],
          stopReason: "tool_use",
        })),
        writer,
        {
          runTurn: (input) =>
            driveCoreReadOwnerLoop({
              ...input,
              onToolResult(event) {
                // Stop 時に後続の書込みより手前の未完了記録が取り除かれる。
                if (event.toolCallId === pending.id) return;
                input.onToolResult?.(event);
                if (stop && h.sends.length === 2)
                  h.owner.cancel(context, { turnId: TURN_A });
              },
            }),
        },
      );
      const { context } = h.newContext();
      const started = h.owner.start(
        context,
        startRequest(TURN_A, { tools: [name, "get_scene"] }),
      );
      const result = completed(await started);
      expect(writer).toHaveBeenCalledTimes(2);
      expect(result.loopResult).toMatchObject({
        stoppedReason: reason,
        usage: {
          totalTokens: JSON.stringify(first).length + delivered.length,
        },
      });
      const records = result.loopResult!.toolCallRecords;
      expect(records[0]).toMatchObject({
        name,
        content: first,
        undoId: first.undoJournalId,
      });
      expect.soft(parseMastraAgentTurnStartResult(result)).not.toBeNull();
      expect(records.length).toBe(1);
    },
  );

  it("executes a one-shot foreshadow write before the next read and records its Native result", async () => {
    const order: string[] = [];
    const writeReceipt = vi.fn(() => true);
    const writeResponse: AgentWireResponse = {
      blocks: [
        {
          type: "tool_use",
          id: "write-call-1",
          name: "create_foreshadow",
          input: { title: "A hidden clue" },
        },
      ],
      stopReason: "tool_use",
    };
    const readBindings = {
      clear: () => undefined,
      createTurnReadBindings: async () => ({
        clear: () => undefined,
        bindings: [
          {
            name: "get_foreshadow_detail",
            description: "read",
            execute: async () => {
              order.push("read");
              return { text: "read result", summary: "read", tokensUsed: 1 };
            },
          },
        ],
      }),
    };
    const h = harness({
      responses: [
        writeResponse,
        { blocks: [{ type: "text", content: "done" }], stopReason: "end_turn" },
      ],
      loadReadBindings: async () => readBindings as never,
      nativeWriterMethods: {
        agentForeshadowCreate: vi.fn(async () => {
          order.push("write");
          return JSON.stringify({
            entityId: "foreshadow-1",
            version: 0,
            changeEventUid: "event-1",
            undoJournalId: "undo-1",
          });
        }),
      },
      policyDbExecute: async () =>
        readAnswer([{ ai_policy: FULL_AI_POLICY_JSON }]),
      issueWriteCapabilities: (senderId, args, response, backend, identity) =>
        issueAgentAuthorityCapabilitiesForSender(
          senderId,
          args as never,
          response,
          backend,
          identity as never,
        ),
      agentAuthorityRequestId,
      bindWriteCapability: consumeAndBindAgentAuthorityCapability,
      sendWriteCompleted: writeReceipt,
      runTurn: async (input) => {
        const first = await sendPreparedRequest(
          input,
          auditRequestFor(input),
          0,
        );
        const tool = first.response.blocks.find(
          (block) => block.type === "tool_use",
        );
        if (tool?.type !== "tool_use") throw new Error("write tool missing");
        const bindings = input.bindings ?? [];
        const write = bindings.find((binding) => binding.name === tool.name);
        const read = bindings.find(
          (binding) => binding.name === "get_foreshadow_detail",
        );
        if (!write || !read) throw new Error("write/read binding missing");
        const writeResult = await write.execute(tool.input, {
          toolCallId: tool.id,
          signal: input.signal,
        });
        input.onToolResult?.({
          toolCallId: tool.id,
          toolName: tool.name,
          tokens: writeResult.tokensUsed,
          summary: writeResult.summary,
        });
        await read.execute(
          { id: "foreshadow-1" },
          {
            toolCallId: "read-call-1",
            signal: input.signal,
          },
        );
        await sendPreparedRequest(input, auditRequestFor(input), 1);
      },
    });
    const { context } = h.newContext();
    const result = completed(
      await h.owner.start(
        context,
        startRequest(TURN_A, {
          tools: ["create_foreshadow", "get_foreshadow_detail"] as never,
        }),
      ),
    );

    expect(order).toEqual(["write", "read"]);
    expect(writeReceipt).toHaveBeenCalledExactlyOnceWith(context.sender.id, {
      targetId: "foreshadow-1",
      undoId: "undo-1",
    });
    expect(result.loopResult?.toolCallRecords[0]).toMatchObject({
      name: "create_foreshadow",
      undoId: "undo-1",
      content: { entityId: "foreshadow-1", undoJournalId: "undo-1" },
    });
  });

  it("records and notifies a completed Native write even when Stop arrives during the write", async () => {
    const nativeStarted = deferred<void>();
    const nativeResult = deferred<string>();
    const writeReceipt = vi.fn(() => true);
    const processSuccessfulWrite = vi.fn();
    const h = harness({
      responses: [
        {
          blocks: [
            {
              type: "tool_use",
              id: "stop-write-call",
              name: "create_event",
              input: { title: "Arrival", startTime: 4, precision: "exact" },
            },
          ],
          stopReason: "tool_use",
        },
      ],
      nativeWriterMethods: {
        agentEventCreate: vi.fn(() => {
          nativeStarted.resolve();
          return nativeResult.promise;
        }),
      },
      policyDbExecute: async () =>
        readAnswer([{ ai_policy: FULL_AI_POLICY_JSON }]),
      issueWriteCapabilities: (senderId, args, response, backend, identity) =>
        issueAgentAuthorityCapabilitiesForSender(
          senderId,
          args as never,
          response,
          backend,
          identity as never,
        ),
      agentAuthorityRequestId,
      bindWriteCapability: consumeAndBindAgentAuthorityCapability,
      sendWriteCompleted: writeReceipt,
      runTurn: async (input) => {
        const sent = await sendPreparedRequest(
          input,
          auditRequestFor(input),
          0,
        );
        const tool = sent.response.blocks[0];
        if (tool?.type !== "tool_use") throw new Error("write tool missing");
        const binding = input.bindings?.find((item) => item.name === tool.name);
        if (!binding) throw new Error("write binding missing");
        await binding.execute(tool.input, {
          toolCallId: tool.id,
          signal: input.signal,
        });
      },
    });
    h.owner.setSuccessfulWriteProcessor(processSuccessfulWrite);
    const { context } = h.newContext();
    const started = h.owner.start(
      context,
      startRequest(TURN_A, { tools: ["create_event"] as never }),
    );
    await nativeStarted.promise;
    expect(h.owner.cancel(context, { turnId: TURN_A })).toMatchObject({
      status: "ok",
      found: true,
    });
    nativeResult.resolve(
      JSON.stringify({ entityId: "event-stop", undoJournalId: "undo-stop" }),
    );

    await expect(started).rejects.toThrow(/MASTRA_AGENT_TURN_CANCELLED/);
    expect(writeReceipt).toHaveBeenCalledExactlyOnceWith(context.sender.id, {
      targetId: "event-stop",
      undoId: "undo-stop",
    });
    expect(processSuccessfulWrite).toHaveBeenCalledExactlyOnceWith(
      "agent_event_create",
      expect.objectContaining({ projectId: "project-1" }),
      expect.objectContaining({ undoJournalId: "undo-stop" }),
      context.sender.id,
    );
  });

  it("executes create_event through the typed writer and records its undo id", async () => {
    const writeReceipt = vi.fn(() => true);
    const writeResponse: AgentWireResponse = {
      blocks: [
        {
          type: "tool_use",
          id: "event-call-1",
          name: "create_event",
          input: {
            title: "Arrival",
            startTime: 4,
            precision: "exact",
            secret: false,
          },
        },
      ],
      stopReason: "tool_use",
    };
    const eventWriter = vi.fn(async (_payload: unknown) =>
      JSON.stringify({
        entityId: "event-1",
        undoJournalId: "undo-event-1",
      }),
    );
    const h = harness({
      responses: [writeResponse],
      nativeWriterMethods: { agentEventCreate: eventWriter },
      policyDbExecute: async () =>
        readAnswer([{ ai_policy: FULL_AI_POLICY_JSON }]),
      issueWriteCapabilities: (senderId, args, response, backend, identity) =>
        issueAgentAuthorityCapabilitiesForSender(
          senderId,
          args as never,
          response,
          backend,
          identity as never,
        ),
      agentAuthorityRequestId,
      bindWriteCapability: consumeAndBindAgentAuthorityCapability,
      sendWriteCompleted: writeReceipt,
      runTurn: async (input) => {
        const first = await sendPreparedRequest(
          input,
          auditRequestFor(input),
          0,
        );
        const tool = first.response.blocks[0];
        if (tool?.type !== "tool_use") throw new Error("write tool missing");
        const binding = input.bindings?.find((item) => item.name === tool.name);
        if (!binding) throw new Error("write binding missing");
        const result = await binding.execute(tool.input, {
          toolCallId: tool.id,
          signal: input.signal,
        });
        input.onToolResult?.({
          toolCallId: tool.id,
          toolName: tool.name,
          tokens: result.tokensUsed,
          summary: result.summary,
        });
      },
    });
    const { context } = h.newContext();
    const result = completed(
      await h.owner.start(
        context,
        startRequest(TURN_A, { tools: ["create_event"] as never }),
      ),
    );

    expect(eventWriter).toHaveBeenCalledOnce();
    expect(eventWriter.mock.calls[0]?.[0]).not.toHaveProperty("secret");
    expect(writeReceipt).toHaveBeenCalledExactlyOnceWith(context.sender.id, {
      targetId: "event-1",
      undoId: "undo-event-1",
    });
    expect(result.loopResult?.toolCallRecords[0]).toMatchObject({
      name: "create_event",
      undoId: "undo-event-1",
      content: { entityId: "event-1", undoJournalId: "undo-event-1" },
    });
  });

  function codexFixture(
    mode: string | null,
    override: string | null = null,
    anchorOrder?: string,
  ): NapiBackendLike["dbExecute"] {
    const scene = mainReadFixture("scene");
    return async (sql, ...args) => {
      if (anchorOrder && sql.includes("chronicle_start_time")) {
        const { rows } = JSON.parse(await scene(sql, ...args));
        return readAnswer([
          ...rows,
          { ...rows[0], id: "anchor", sort_order: anchorOrder },
        ]);
      }
      if (sql.includes("codex_entry_phases")) {
        return readAnswer(
          override
            ? [
                {
                  id: "phase",
                  entry_id: "entry-1",
                  anchor_node_id: anchorOrder ? "anchor" : "scene-1",
                  label: "phase",
                  summary_override: null,
                  content_override: null,
                  context_mode_override: override,
                  created_at: "2026-01-01",
                  updated_at: "2026-01-01",
                  version: 1,
                },
              ]
            : [],
        );
      }
      if (sql.includes("codex_entries")) {
        if (sql.includes("tags_cache") && !sql.includes("context_mode")) {
          return readAnswer([
            {
              id: "entry-1",
              name: "MARK_NAME",
              summary: "MARK_SUMMARY",
              tags_cache: null,
              version: 7,
            },
          ]);
        }
        if (!sql.includes("context_mode")) return readAnswer([{ version: 7 }]);
        if (mode === "error") throw new Error("MARK_NAME MARK_SUMMARY");
        if (!mode) return readAnswer();
        if (sql.includes("excluded_aliases")) {
          return readAnswer([
            {
              id: "entry-1",
              project_id: PROJECT_ID,
              parent_id: null,
              type: "MARK_TYPE",
              name: "MARK_NAME",
            },
          ]);
        }
        return readAnswer([
          {
            id: "entry-1",
            summary: "MARK_SUMMARY",
            context_mode: mode,
            version: 7,
          },
        ]);
      }
      return scene(sql, ...args);
    };
  }

  it("段を記録する読みだけ、実際に適用した項目と phase の版を返す", async () => {
    const turn = await bindReads(
      ["list_codex_by_type"],
      codexFixture("hidden", "mentioned", "Zz"),
    );
    const ctx = { signal: new AbortController().signal, toolCallId: "read" };
    const list = turn.bindings[0]!.execute;
    expect(await list({ type: "MARK_TYPE" }, ctx)).not.toHaveProperty(
      "exposure",
    );
    const result = await list(
      { type: "MARK_TYPE" },
      { ...ctx, includeSourceBasis: true },
    );
    expect(result.exposure).toEqual([
      {
        entryId: "entry-1",
        entryVersion: 7,
        released: true,
        appliedPhases: [{ phaseId: "phase", phaseVersion: 1 }],
      },
    ]);
    expect(result.text).not.toContain("phaseVersion");
  });

  it("場面を動かすと次の読みの公開判定が変わり、開始時の更新用の記録は残る", async () => {
    let read = codexFixture("hidden", "mentioned", "Zz");
    const turn = await bindReads(["get_codex_entry"], (...args) =>
      read(...args),
    );
    const initial = turn.codexEntry!.getPhaseState();
    const signal = new AbortController().signal;
    const get = (toolCallId: string) =>
      turn.bindings[0]!.execute({ id: "entry-1" }, { signal, toolCallId });
    expect((await get("before")).text).toContain("MARK_NAME");
    read = codexFixture("hidden", "mentioned", "a1");
    expect((await get("after")).text).toBe("Entry not found");
    turn.clear();
    expect(turn.codexEntry!.getPhaseState()).toBe(initial);
    expect([...initial.sceneTimeIndex.readingOrder.keys()]).toEqual([
      "anchor",
      "scene-1",
    ]);
  });

  it("並行する詳細と一覧は、前の読みが終わる前に場面を動かしても互いの順を使わない", async () => {
    let read = codexFixture("hidden", "mentioned", "a1");
    const started = deferred<void>();
    const resume = deferred<void>();
    const { bindings } = await bindReads(
      ["get_codex_entry", "list_codex_by_type"],
      async (sql, ...args) => {
        if (sql.includes("excluded_aliases")) {
          started.resolve();
          await resume.promise;
        }
        return read(sql, ...args);
      },
    );
    const signal = new AbortController().signal;
    const detail = bindings[0]!.execute(
      { id: "entry-1" },
      { signal, toolCallId: "detail" },
    );
    await started.promise;
    read = codexFixture("hidden", "mentioned", "Zz");
    const list = await bindings[1]!
      .execute({ type: "MARK_TYPE" }, { signal, toolCallId: "list" })
      .finally(() => resume.resolve());
    expect((await detail).text).toBe("Entry not found");
    expect(list.text).toContain("MARK_NAME");
  });

  it("年表は毎回木を読み直し、出来事・場面との対応・項目名だけは clear まで共有する", async () => {
    let title = "before";
    const db = vi.fn<NapiBackendLike["dbExecute"]>((...args) =>
      mainReadFixture(title)(...args),
    );
    const turn = await bindReads(["list_events"], db);
    const signal = new AbortController().signal;
    const list = (toolCallId: string) =>
      turn.bindings[0]!.execute({}, { signal, toolCallId });
    const counts = () =>
      ["events", "scene_events", "codex_entries"].map(
        (table) =>
          db.mock.calls.filter(([sql]) => sql.includes(`from "${table}"`))
            .length,
      );
    expect((await list("before")).text).toContain("before");
    title = "after";
    expect((await list("after")).text).toContain("after");
    expect(counts()).toEqual([1, 1, 1]);
    turn.clear();
    await list("cleared");
    expect(counts()).toEqual([2, 2, 2]);
  });

  function startCodexUpdate(
    read: NapiBackendLike["dbExecute"],
    {
      id = "entry-1",
      initial = codexFixture("mentioned"),
      companion,
      name = "update_codex_entry",
      method = "agentCodexUpdate",
      input = { id, summary: "new" },
    }: {
      id?: string;
      initial?: NapiBackendLike["dbExecute"];
      companion?: "get_codex_entry" | "get_scene";
      name?: MastraAgentWriteToolName;
      method?: string;
      input?: Record<string, unknown>;
    } = {},
  ) {
    const writer = vi.fn(async (_payload: unknown) =>
      JSON.stringify({
        entityId: "entry-1",
        version: 8,
        changeEventUid: "change",
        undoJournalId: "undo",
      }),
    );
    const bind = vi.fn(consumeAndBindAgentAuthorityCapability);
    const toolResult = deferred<unknown>();
    let executing = false;
    let readSummary: string | undefined;
    const h = harness({
      responses: [
        {
          blocks: [{ type: "tool_use", id: "call", name, input }],
          stopReason: "tool_use",
        },
      ],
      nativeWriterMethods: { [method]: writer },
      readDbExecute: (...args) =>
        executing ? read(...args) : initial(...args),
      issueWriteCapabilities: (senderId, args, result, backend, identity) =>
        issueAgentAuthorityCapabilitiesForSender(
          senderId,
          args as never,
          result,
          backend,
          identity as never,
        ),
      agentAuthorityRequestId,
      bindWriteCapability: bind,
      sendWriteCompleted: vi.fn(() => true),
      runTurn: async (turn) => {
        await sendPreparedRequest(turn, auditRequestFor(turn), 0);
        executing = true;
        const reader = turn.bindings?.find(
          (item) => item.name === "get_codex_entry",
        );
        if (reader) {
          const result = await reader.execute(
            { id },
            { toolCallId: "read", signal: turn.signal },
          );
          readSummary = result.summary;
        }
        const binding = turn.bindings?.find(
          (candidate) => candidate.name === name,
        );
        const outcome = await binding
          ?.execute(input, { toolCallId: "call", signal: turn.signal })
          .catch((e: unknown) => String(e));
        toolResult.resolve(outcome);
      },
    });
    const { context, sender } = h.newContext();
    const started = h.owner.start(
      context,
      startRequest(TURN_A, {
        tools: companion ? [companion, name] : [name],
      }),
    );
    return {
      h,
      context,
      sender,
      started,
      writer,
      bind,
      outcome: toolResult.promise,
      get readSummary() {
        return readSummary;
      },
    };
  }

  async function runCodexUpdate(...args: Parameters<typeof startCodexUpdate>) {
    const update = startCodexUpdate(...args);
    await update.started;
    const queries = update.h.dbQueries.filter(({ sql }) =>
      sql.includes("codex_entries"),
    );
    return { ...update, outcome: await update.outcome, queries };
  }

  describe("項目の更新前の版の読み", () => {
    async function holdVersionRead() {
      const reading = deferred<void>();
      const native = deferred<string>();
      const read = codexFixture("mentioned");
      const update = startCodexUpdate((...args) => {
        if (!args[0].includes("SELECT version FROM codex_entries")) {
          return read(...args);
        }
        reading.resolve();
        return native.promise;
      });
      await reading.promise;
      return {
        ...update,
        answer: () => native.resolve(readAnswer([{ version: 7 }])),
      };
    }

    it("強制終了後も答えが来るまで読みを数え、席を保つ", async () => {
      const { h, sender, started, answer, outcome, bind, writer } =
        await holdVersionRead();
      expect.soft(h.owner.readsInFlight()).toBe(1);
      sender.emit("destroyed");
      await expect(started).rejects.toThrow(/ABORTED: sender-gone/);
      expect.soft(h.owner.readsInFlight()).toBe(1);
      expect.soft(h.owner.slotsInUse()).toBe(1);

      answer();
      await expect(outcome).resolves.toMatch(/ABORTED: sender-gone/);
      expect(h.owner.readsInFlight()).toBe(0);
      expect(h.owner.slotsInUse()).toBe(0);
      expect(bind).not.toHaveBeenCalled();
      expect(writer).not.toHaveBeenCalled();
    });

    it("作業場の切替は版の読みが答えるまで待つ", async () => {
      const { h, started, answer, outcome, writer } = await holdVersionRead();
      let leased = false;
      const lease = h.owner.quiesceForWorkspaceSwitch().then((value) => {
        leased = true;
        return value;
      });
      await expect(started).rejects.toThrow(/ABORTED: workspace-switch/);
      await flush();
      expect.soft(leased).toBe(false);

      answer();
      await (await lease).resume(false);
      await outcome;
      expect(leased).toBe(true);
      expect(writer).not.toHaveBeenCalled();
    });

    it("終了は版の読みが答えるまで待つ", async () => {
      const { h, started, answer, outcome } = await holdVersionRead();
      let done = false;
      const quit = h.owner.shutdown().then(() => {
        done = true;
      });
      await expect(started).rejects.toThrow(/ABORTED: quit/);
      await flush();
      expect.soft(done).toBe(false);

      answer();
      await quit;
      await outcome;
      expect(done).toBe(true);
    });

    it("10 秒で確認不能を返し、遅い答えまで読みを数える", async () => {
      vi.useFakeTimers();
      const { h, started, answer, outcome, bind, writer } =
        await holdVersionRead();
      const result = () =>
        Promise.race([outcome, Promise.resolve("still waiting")]);
      await vi.advanceTimersByTimeAsync(9_999);
      expect.soft(await result()).toBe("still waiting");
      await vi.advanceTimersByTimeAsync(1);
      expect
        .soft(await result())
        .toBe("Error: MASTRA_AGENT_ENTRY_CHECK_UNAVAILABLE");
      expect.soft(bind).not.toHaveBeenCalled();
      expect.soft(writer).toHaveBeenCalledTimes(0);
      expect.soft(h.owner.readsInFlight()).toBe(1);

      answer();
      await started;
      await flush();
      expect(h.owner.readsInFlight()).toBe(0);
      expect.soft(bind).toHaveBeenCalledTimes(0);
      expect(writer).toHaveBeenCalledTimes(0);
    });

    it("版の読みが失敗した時は確認不能を返す", async () => {
      const read = vi
        .fn(codexFixture("mentioned"))
        .mockRejectedValueOnce(new Error("MARK_VERSION"));
      const { outcome, bind, writer, queries } = await runCodexUpdate(read);
      expect(queries[0]?.sql).toContain("SELECT version FROM codex_entries");
      expect(outcome).toBe("Error: MASTRA_AGENT_ENTRY_CHECK_UNAVAILABLE");
      expect(bind).not.toHaveBeenCalled();
      expect(writer).not.toHaveBeenCalled();
    });

    it("版の行がない時は Entry not found を返す", async () => {
      const read = vi
        .fn(codexFixture("mentioned"))
        .mockResolvedValueOnce(readAnswer());
      const { outcome, bind, writer, queries } = await runCodexUpdate(read);
      expect(queries[0]?.sql).toContain("SELECT version FROM codex_entries");
      expect(outcome).toBe("Error: Entry not found");
      expect(bind).not.toHaveBeenCalled();
      expect(writer).not.toHaveBeenCalled();
    });

    it("版の応答時に利用者の停止を反映する", async () => {
      const { h, context, started, answer, outcome, bind, writer } =
        await holdVersionRead();
      expect(h.owner.cancel(context, { turnId: TURN_A })).toMatchObject({
        status: "ok",
        found: true,
      });
      answer();
      await expect(outcome).resolves.toMatch(/MASTRA_AGENT_TURN_CANCELLED/);
      await started;
      expect(bind).not.toHaveBeenCalled();
      expect(writer).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["基本が非公開", "hidden", null, false],
    ["現在の段階が非公開", "mentioned", "hidden", true],
    ["現在の段階で公開", "hidden", "mentioned", true],
    ["現在の段階が不明な mode", "mentioned", "unknown", false],
    ["作品にない項目", null, null, false],
    ["公開判定の読みが失敗", "error", null, false],
  ] as const)("更新の対象の解決: %s", async (_, mode, override, found) => {
    const { writer, bind, outcome, queries } = await runCodexUpdate(
      codexFixture(mode, override),
    );
    expect(queries[0]?.sql).toContain("SELECT version FROM codex_entries");
    expect(queries[1]?.sql).toContain("context_mode");
    expect(writer).toHaveBeenCalledTimes(found ? 1 : 0);
    expect(bind).toHaveBeenCalledTimes(found ? 1 : 0);
    if (found) expect(outcome).toHaveProperty("text");
    else if (mode === "error")
      expect(outcome).toBe("Error: MASTRA_AGENT_ENTRY_CHECK_UNAVAILABLE");
    else expect(outcome).toBe("Error: Entry not found");
    expect(JSON.stringify(outcome)).not.toContain("MARK_");
  });

  it.each([
    [
      "create_event",
      "agentEventCreate",
      {
        title: "到着",
        startTime: 1,
        precision: "exact",
        locationCodexId: "entry-1",
      },
    ],
    [
      "update_event",
      "agentEventUpdate",
      { eventId: "event-1", primaryCodexId: "entry-1" },
    ],
    [
      "set_event_participants",
      "agentEventSetParticipants",
      { eventId: "event-1", codexEntryIds: ["entry-1"] },
    ],
  ] as const)(
    "%s は、結ぶ項目の公開を確かめられない時と、AI に隠した時に書かない",
    async (name, method, input) => {
      for (const [read, text] of [
        [codexFixture("error"), "MASTRA_AGENT_ENTRY_CHECK_UNAVAILABLE"],
        [codexFixture("hidden"), "Entry not found"],
      ] as const) {
        const { writer, bind, outcome, queries } = await runCodexUpdate(read, {
          name,
          method,
          input,
        });
        expect(queries[0]?.sql).toContain("context_mode");
        expect(outcome).toBe(`Error: ${text}`);
        expect(bind).not.toHaveBeenCalled();
        expect(writer).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    ["a1", "Zz", false],
    ["Zz", "a1", false],
    ["Zz", "Zz", true],
  ] as const)(
    "回の開始時と更新時の段階の順: %s / %s",
    async (start, now, found) => {
      const at = (order: string) => codexFixture("hidden", "mentioned", order);
      const { writer, outcome, readSummary } = await runCodexUpdate(at(now), {
        initial: at(start),
        companion: "get_codex_entry",
      });
      expect(readSummary).toBe(
        now === "Zz" ? "MARK_NAME (MARK_TYPE)" : "Entry not found",
      );
      expect(writer).toHaveBeenCalledTimes(found ? 1 : 0);
      if (found) expect(outcome).toHaveProperty("text");
      else expect(outcome).toBe("Error: Entry not found");
    },
  );

  it("場面の読取と項目の更新を持つ回の対象の解決", async () => {
    const { writer } = await runCodexUpdate(
      codexFixture("hidden", "mentioned", "Zz"),
      {
        initial: codexFixture("hidden", "mentioned", "a1"),
        companion: "get_scene",
      },
    );
    expect(writer).toHaveBeenCalledOnce();
  });

  it.each(["mentioned", "hidden"])(
    "空白を含む項目 ID の照合: %s",
    async (mode) => {
      const { writer, bind, queries, outcome } = await runCodexUpdate(
        codexFixture(mode),
        {
          id: "  entry-1\t",
        },
      );
      expect(queries[0]?.params).toEqual(["entry-1", PROJECT_ID]);
      expect(queries[1]?.params).toEqual([PROJECT_ID, "entry-1"]);
      if (mode === "mentioned") {
        expect(bind).toHaveBeenCalledOnce();
        expect(writer).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ entryId: "entry-1", baseVersion: 7 }),
        );
        expect(outcome).toHaveProperty("text");
      } else {
        expect(bind).not.toHaveBeenCalled();
        expect(writer).not.toHaveBeenCalled();
        expect(outcome).toBe("Error: Entry not found");
      }
    },
  );

  it.each([
    ["startTime", "number"],
    ["title", "string"],
    ["note", "string"],
    ["kind", "string"],
    ["primaryCodexId", "string"],
    ["locationCodexId", "string"],
    ["endTime", "number"],
    ["startMinute", "number"],
    ["endMinute", "number"],
    ["startGranularity", "string"],
    ["endGranularity", "string"],
    ["precision", "string"],
    ["revealSceneId", "string"],
  ])(
    "update_event は %s が null なら他の変更も書かない",
    async (field, type) => {
      const name = "update_event";
      const input = {
        eventId: "event-1",
        [field]: null,
        [field === "title" ? "note" : "title"]: "変更",
      };
      const writer = vi.fn(async () =>
        JSON.stringify({
          entityId: input.eventId,
          version: 4,
          changeEventUid: "write-event",
          undoJournalId: "write-undo",
        }),
      );
      let failure: unknown;
      const h = harness({
        responses: [
          {
            blocks: [{ type: "tool_use", id: `call-${name}`, name, input }],
            stopReason: "tool_use",
          },
        ],
        nativeWriterMethods: {
          agentEventUpdate: writer,
          eventGetVersion: async () => "3",
        },
        readDbExecute: codexFixture("mentioned"),
        issueWriteCapabilities: (senderId, args, result, backend, identity) =>
          issueAgentAuthorityCapabilitiesForSender(
            senderId,
            args as never,
            result,
            backend,
            identity as never,
          ),
        agentAuthorityRequestId,
        bindWriteCapability: consumeAndBindAgentAuthorityCapability,
        sendWriteCompleted: vi.fn(() => true),
        runTurn: async (turn) => {
          await sendPreparedRequest(turn, auditRequestFor(turn), 0);
          const binding = turn.bindings?.find((item) => item.name === name);
          if (!binding) throw new Error("write binding missing");
          try {
            await binding.execute(input, {
              toolCallId: `call-${name}`,
              signal: turn.signal,
            });
          } catch (error) {
            failure = error;
          }
        },
      });
      const { context } = h.newContext();
      await h.owner.start(context, startRequest(TURN_A, { tools: [name] }));
      expect(failure).toEqual(
        new Error(
          field === "startTime"
            ? CHRONICLE_EVENT_DATE_REQUIRED
            : `invalid args \`${field}\` for command \`agent_event_update\`: expected a ${type}`,
        ),
      );
      expect(writer).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      name: "update_foreshadow",
      input: { id: "foreshadow-1", baseVersion: 4, title: "Revised" },
      method: "agentForeshadowUpdate",
      check: (payload: Record<string, unknown>) => {
        expect(payload).toMatchObject({
          foreshadowId: "foreshadow-1",
          baseVersion: 4,
        });
        expect(payload).not.toHaveProperty("id");
      },
    },
    {
      name: "create_codex_entry",
      input: {
        type: "character",
        name: "Mina",
        content: "# Bio\n\nText",
        aliases: [" Mina ", ""],
      },
      method: "agentCodexCreate",
      check: (payload: Record<string, unknown>) => {
        expect(payload).toMatchObject({
          typeSlug: "character",
          aliases: '["Mina"]',
        });
        expect(payload).not.toHaveProperty("type");
        expect(JSON.parse(String(payload.content))).toMatchObject({
          type: "doc",
        });
      },
    },
    {
      name: "update_codex_entry",
      input: { id: "entry-1", name: "Mina" },
      method: "agentCodexUpdate",
      check: (payload: Record<string, unknown>) => {
        expect(payload).toMatchObject({ entryId: "entry-1", baseVersion: 7 });
        expect(payload).not.toHaveProperty("id");
      },
    },
    {
      name: "update_event",
      input: { eventId: "event-1", title: "Arrival" },
      method: "agentEventUpdate",
      check: (payload: Record<string, unknown>) => {
        expect(payload).toMatchObject({
          eventId: "event-1",
          title: "Arrival",
          baseVersion: 2,
        });
      },
    },
    {
      name: "update_event",
      input: { eventId: "event-1", primaryCodexId: "", locationCodexId: "" },
      method: "agentEventUpdate",
      check: (payload: Record<string, unknown>) => {
        expect(payload).toMatchObject({
          eventId: "event-1",
          primaryCodexId: "",
          locationCodexId: "",
          baseVersion: 2,
        });
      },
    },
  ] as const)(
    "normalizes $name before capability binding and Native dispatch",
    async ({ name, input, method, check }) => {
      readEvents.set("event-1", 2);
      onTestFinished(() => readEvents.clear());
      const writer = vi.fn(async (_payload: unknown) =>
        JSON.stringify({
          entityId: `${name}-entity`,
          version: 8,
          changeEventUid: "write-event",
          undoJournalId: "write-undo",
        }),
      );
      const response: AgentWireResponse = {
        blocks: [{ type: "tool_use", id: `call-${name}`, name, input }],
        stopReason: "tool_use",
      };
      const h = harness({
        responses: [response],
        nativeWriterMethods: {
          [method]: writer,
          eventGetVersion: async () => "3",
        } as never,
        readDbExecute:
          name === "update_foreshadow"
            ? foreshadowPlacement("mentioned")
            : codexFixture("mentioned"),
        issueWriteCapabilities: (senderId, args, result, backend, identity) =>
          issueAgentAuthorityCapabilitiesForSender(
            senderId,
            args as never,
            result,
            backend,
            identity as never,
          ),
        agentAuthorityRequestId,
        bindWriteCapability: consumeAndBindAgentAuthorityCapability,
        sendWriteCompleted: vi.fn(() => true),
        runTurn: async (turn) => {
          await sendPreparedRequest(turn, auditRequestFor(turn), 0);
          const binding = turn.bindings?.find(
            (candidate) => candidate.name === name,
          );
          if (!binding) throw new Error("write binding missing");
          const executing = binding.execute(input, {
            toolCallId: `call-${name}`,
            signal: turn.signal,
          });
          if (name === "create_codex_entry") await acceptReplyRow(h, context);
          await executing;
        },
      });
      const { context } = h.newContext();
      await h.owner.start(
        context,
        startRequest(TURN_A, { tools: [name] as never }),
      );

      expect(writer).toHaveBeenCalledOnce();
      const payload = writer.mock.calls[0]?.[0] as Record<string, unknown>;
      check(payload);
      expect(payload).toMatchObject({
        projectId: "project-1",
        writerSessionId: expect.any(String),
      });
    },
  );

  it("同時に始めた 2 つの作成は、返答の行の依頼を 1 回だけ出す", async () => {
    const calls = ["a", "b"].map((id) => ({
      id,
      name: "create_snippet" as const,
      input: { title: id, content: "本文" },
    }));
    const writer = vi.fn(async (payload: unknown) =>
      JSON.stringify({
        entityId: (payload as { toolCallId: string }).toolCallId,
        version: 1,
        changeEventUid: "write-event",
        undoJournalId: "write-undo",
      }),
    );
    const h = harness({
      responses: [
        {
          blocks: calls.map((call) => ({ type: "tool_use", ...call })),
          stopReason: "tool_use",
        },
      ],
      nativeWriterMethods: { agentSnippetCreate: writer } as never,
      readDbExecute: codexFixture("mentioned"),
      issueWriteCapabilities: (senderId, args, result, backend, identity) =>
        issueAgentAuthorityCapabilitiesForSender(
          senderId,
          args as never,
          result,
          backend,
          identity as never,
        ),
      agentAuthorityRequestId,
      bindWriteCapability: consumeAndBindAgentAuthorityCapability,
      sendWriteCompleted: vi.fn(() => true),
      runTurn: async (turn) => {
        await sendPreparedRequest(turn, auditRequestFor(turn), 0);
        const executing = calls.map(({ id, name, input }) =>
          turn
            .bindings!.find((binding) => binding.name === name)!
            .execute(input, { toolCallId: id, signal: turn.signal }),
        );
        await acceptReplyRow(h, context);
        await Promise.all(executing);
      },
    });
    const { context } = h.newContext();
    await h.owner.start(
      context,
      startRequest(TURN_A, { tools: ["create_snippet"] }),
    );
    expect(questionDeliveries).toHaveLength(1);
    expect(writer.mock.calls).toMatchObject([
      [{ toolCallId: "a" }],
      [{ toolCallId: "b" }],
    ]);
  });
});

describe("the session-plan link of a proposal (D9a, D50, D51)", () => {
  /** The owner's proposal turn, with the link port injected (or not). */
  async function startProposalTurn(
    port: SessionPlanProposalPort | undefined,
    observed: { error?: unknown },
    extra: Partial<Parameters<typeof harness>[0]> = {},
    options: { reportFailureToOwner?: boolean } = {},
  ) {
    const name = "propose_scene_body";
    const args = { sceneId: "scene-1", text: "Proposal", mode: "append" };
    const response: AgentWireResponse = {
      blocks: [{ type: "tool_use", id: `call-${name}`, name, input: args }],
      stopReason: "tool_use",
    };
    const h = harness({
      // The link is written only while the plan tools are open (D66).
      sessionPlanToolsOpen: true,
      ...extra,
      sessionPlanProposal: port,
      responses: [response, { blocks: [], stopReason: "end_turn" }],
      issueWriteCapabilities: (
        senderId,
        request,
        result,
        backend,
        identity,
        defer,
      ) =>
        issueAgentAuthorityCapabilitiesForSender(
          senderId,
          request as never,
          result,
          backend,
          identity as never,
          defer,
        ),
      agentAuthorityRequestId,
      bindWriteCapability: consumeAndBindAgentAuthorityCapability,
      sendWriteCompleted: vi.fn(() => true),
      runTurn: async (input) => {
        const first = await sendPreparedRequest(
          input,
          auditRequestFor(input),
          0,
        );
        if (first.response.stopReason === "end_turn") return;
        const tool = first.response.blocks[0];
        if (tool?.type !== "tool_use") throw new Error("write tool missing");
        const binding = input.bindings?.find((item) => item.name === name);
        if (!binding) throw new Error("write binding missing");
        try {
          await binding.execute(tool.input, {
            toolCallId: tool.id,
            signal: input.signal,
          });
        } catch (error) {
          observed.error = error;
          // The adapter reports a failed tool to the owner with 0 tokens, then throws.
          if (options.reportFailureToOwner) {
            input.onToolResult?.({
              toolCallId: tool.id,
              toolName: name,
              tokens: 0,
              summary: error instanceof Error ? error.message : String(error),
            });
          }
        }
        await sendPreparedRequest(input, auditRequestFor(input), 1);
      },
    });
    const { context } = h.newContext();
    const started = h.owner.start(
      context,
      startRequest(TURN_A, { tools: [name] as never }),
    );
    return { h, context, started };
  }

  const resultFor = (
    question: MastraAgentTurnQuestionPayload,
    content: unknown,
    error?: string,
  ) => ({
    requestId: question.requestId,
    result: {
      toolCallId: question.toolCallId,
      name: "propose_scene_body" as const,
      content,
      summary: "staged",
      tokensUsed: 1,
      ...(error === undefined ? {} : { error }),
    },
  });

  it("記録できない回では提案の staging ID を照会しない", async () => {
    const observed: { error?: unknown } = {};
    const port = { stagingIdOf: vi.fn(), link: vi.fn(), settle: vi.fn() };
    const { started } = await startProposalTurn(port, observed, {
      runRecording: {
        recordingState: "unavailable",
        legacyRunRecording: { enabled: false },
        shutdown: async () => undefined,
      },
    });
    completed(await started);
    expect(observed.error).toEqual(new Error(registry.MASTRA_WRITE_REFUSED));
    expect(port.stagingIdOf).not.toHaveBeenCalled();
    expect(port.link).not.toHaveBeenCalled();
    expect(questionDeliveries).toHaveLength(0);
  });

  it("links the proposal before it is delivered, then settles it proposed (D9a, D51a)", async () => {
    const link = vi.fn(async (input: { stagingId: string }) => {
      expect(questionDeliveries).toHaveLength(0);
      expect(input.stagingId).toEqual(expect.any(String));
      return { taskId: "task-1" };
    });
    const settle = vi.fn(async () => undefined);
    const { h, context, started } = await startProposalTurn(
      { stagingIdOf: agentAuthorityStagingIdFor, link, settle },
      {},
    );
    await vi.waitFor(() => expect(questionDeliveries).toHaveLength(1));
    const question =
      questionDeliveries[0]?.[2] as MastraAgentTurnQuestionPayload;
    const stagingId = link.mock.calls[0]?.[0].stagingId;
    await h.owner.answer(
      context,
      resultFor(question, {
        stagingId,
        sceneId: "scene-1",
        status: "proposed",
      }),
    );
    completed(await started);
    expect(settle).toHaveBeenCalledExactlyOnceWith({
      backend: expect.anything(),
      projectId: "project-1",
      chatSessionId: `session-${TURN_A}`,
      stagingId,
      taskId: "task-1",
      outcome: "proposed",
    });
  });

  it("作業場の切替は、委譲した提案の結果を手順に書き終わるまで待つ", async () => {
    const gate = deferred<void>();
    const settle = vi.fn(() => gate.promise);
    const link = vi
      .fn<SessionPlanProposalPort["link"]>()
      .mockResolvedValue({ taskId: "task-1" });
    const { h, context, started } = await startProposalTurn(
      { stagingIdOf: agentAuthorityStagingIdFor, link, settle },
      {},
    );
    await vi.waitFor(() => expect(questionDeliveries).toHaveLength(1));
    const question =
      questionDeliveries[0]?.[2] as MastraAgentTurnQuestionPayload;
    await h.owner.answer(
      context,
      resultFor(question, { stagingId: link.mock.calls[0]![0].stagingId }),
    );
    await vi.waitFor(() => expect(settle).toHaveBeenCalledOnce());
    const switched = vi.fn();
    const switching = h.owner.quiesceForWorkspaceSwitch();
    void switching.then(switched);
    try {
      await expect(started).rejects.toThrow("ABORTED: workspace-switch");
      await flush();
      expect(switched).not.toHaveBeenCalled();
      expect(h.owner.slotsInUse()).toBe(1);
    } finally {
      gate.resolve();
      await (await switching).resume(false);
    }
    expect(h.owner.slotsInUse()).toBe(0);
  });

  it.each(["停止", "権限喪失"])(
    "手順への紐付け書込み中の%sでは、実ポートが pending を failed にして通知しない",
    async (reason) => {
      const gate = deferred<void>();
      const links = new Map<unknown, unknown>();
      const sessionWorkMain = vi.fn(
        async (payload: Record<string, unknown>) => {
          if (payload.op === "proposal_candidate") return oneCandidate;
          if (payload.op !== "record_task_link")
            throw new Error("unexpected op");
          if (payload.outcome === "pending") await gate.promise;
          links.set(payload.refId, payload.outcome);
          return '"recorded"';
        },
      );
      const link = vi.fn(linkSessionPlanProposal);
      const observed: { error?: unknown } = {};
      const { h, context, started } = await startProposalTurn(
        { ...proposalPort, link },
        observed,
        { nativeWriterMethods: { sessionWorkMain } as never },
      );
      await vi.waitFor(() => expect(sessionWorkMain).toHaveBeenCalledTimes(2));
      const pending = sessionWorkMain.mock.calls[1]![0];
      expect(pending).toMatchObject({
        op: "record_task_link",
        refId: expect.any(String),
        outcome: "pending",
      });
      if (reason === "停止") {
        h.owner.cancel(context, { turnId: TURN_A });
        await started;
        expect(observed.error).toMatchObject({
          name: "MastraAgentLoopStopped",
        });
        expect(h.owner.slotsInUse()).toBe(1);
        gate.resolve();
      } else {
        h.issued.delete(context.callerIdentity);
        gate.resolve();
        await expect(started).rejects.toMatchObject({
          cause2: "workspace-switch",
        });
      }
      await expect(link.mock.results[0]!.value).rejects.toMatchObject({
        name: reason === "停止" ? "MastraTurnCancelled" : "MastraTurnAborted",
      });
      expect([...links.values()]).toEqual(["failed"]);
      expect(sessionWorkMain).toHaveBeenCalledTimes(3);
      expect(sessionWorkMain).toHaveBeenLastCalledWith({
        ...pending,
        outcome: "failed",
      });
      expect(h.owner.slotsInUse()).toBe(0);
      expect(questionDeliveries).toHaveLength(0);
    },
  );

  async function stopWithLinkPending(perSenderMax = 1) {
    vi.useFakeTimers();
    const entered = deferred<void>();
    const finish = deferred<void>();
    const { h, context, started } = await startProposalTurn(
      {
        stagingIdOf: agentAuthorityStagingIdFor,
        async link() {
          entered.resolve();
          await finish.promise;
          return { taskId: "task-1" };
        },
        settle: async () => undefined,
      },
      {},
      { perSenderMax, forcedBoundMs: 50 },
    );
    await entered.promise;
    h.owner.cancel(context, { turnId: TURN_A });
    await started;
    expect(h.owner.activeTurnCount()).toBe(0);
    expect(h.owner.slotsInUse()).toBe(1);
    const next = startRequest(uuid(), { chatSessionId: `session-${TURN_A}` });
    const sent = h.sends.length;
    return { h, context, next, finish, sends: () => h.sends.length - sent };
  }

  it.each([1, 2])(
    "停止後の同じ会話は書込みが終わってから一度だけ送る（枠 %i）",
    async (limit) => {
      const { h, context, next, finish, sends } =
        await stopWithLinkPending(limit);
      const audits = h.appended.length;
      const waiting = h.owner.start(context, next);
      await vi.advanceTimersByTimeAsync(49);
      expect(await Promise.race([waiting, "pending"])).toBe("pending");
      expect(h.owner.activeTurnCount()).toBe(0);
      expect(sends()).toBe(0);
      finish.resolve();
      expect(parseMastraAgentTurnStartResult(await waiting)).toEqual({
        status: "refused",
        command: "start",
        reason: "busy",
        waitedForSlot: true,
      });
      expect(sends()).toBe(0);
      expect(h.appended).toHaveLength(audits);
      const started = h.owner.start(context, next);
      completed(await started);
      expect(sends()).toBe(1);
      expect(h.owner.slotsInUse()).toBe(0);
    },
  );

  it("停止後の同じ会話で書込みを待つ上限に達したら、断りを返さず失敗する", async () => {
    const { h, context, next, finish, sends } = await stopWithLinkPending();
    const started = h.owner.start(context, next);
    await vi.advanceTimersByTimeAsync(49);
    expect(await Promise.race([started, "pending"])).toBe("pending");
    const failed = expect(started).rejects.toThrow(
      /^MASTRA_AGENT_TURN_FAILED$/,
    );
    await vi.advanceTimersByTimeAsync(1);
    await failed;
    expect(h.owner.slotsInUse()).toBe(1);
    finish.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.owner.slotsInUse()).toBe(0);
    expect(sends()).toBe(0);
  });

  it("停止後の別の会話は書込みを待たず容量で断る", async () => {
    const { h, context, finish, sends } = await stopWithLinkPending();
    const started = h.owner.start(context, startRequest(uuid()));
    await flush();
    expect(await Promise.race([started, "pending"])).toMatchObject({
      status: "refused",
      reason: "capacity",
    });
    expect(sends()).toBe(0);
    finish.resolve();
  });

  it("停止後の同じ会話は書込みを待つ間に始まった作業場の切替を見落とさない", async () => {
    const { h, context, next, finish, sends } = await stopWithLinkPending();
    const started = h.owner.start(context, next);
    const switching = h.owner.quiesceForWorkspaceSwitch();
    finish.resolve();
    expect(refusalReason(await started)).toBe("busy");
    await (await switching).resume(false);
    expect(sends()).toBe(0);
  });

  it("停止後の同じ会話で待っている次の送信も停止できる", async () => {
    const { h, context, next, finish, sends } = await stopWithLinkPending();
    const started = h.owner.start(context, next);
    expect(
      h.owner.cancel(h.newContext().context, { turnId: next.turnId }),
    ).toMatchObject({ found: false });
    expect(h.owner.cancel(context, { turnId: next.turnId })).toMatchObject({
      found: true,
    });
    await expect(started).rejects.toThrow("MASTRA_AGENT_TURN_CANCELLED");
    finish.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(sends()).toBe(0);
  });

  it("停止後の同じ会話で待っている窓が閉じたら送らない", async () => {
    const { h, next, finish, sends } = await stopWithLinkPending();
    const { context, win } = h.newContext();
    const started = h.owner.start(context, next);
    win.emit("closed");
    await expect(started).rejects.toThrow("ABORTED: sender-gone");
    expect(win.listenerCount("closed")).toBe(0);
    finish.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(sends()).toBe(0);
  });

  it("紐付けの確認後に停止した場合も、遅れて届いた結果を一度だけ failed にする", async () => {
    const checked = deferred<void>();
    const gate = deferred<void>();
    const sessionWorkMain = vi.fn(async (payload: Record<string, unknown>) =>
      payload.op === "proposal_candidate" ? oneCandidate : '"recorded"',
    );
    const { h, context, started } = await startProposalTurn(
      {
        ...proposalPort,
        async link(input) {
          const result = await linkSessionPlanProposal(input);
          checked.resolve();
          await gate.promise;
          return result;
        },
      },
      {},
      { nativeWriterMethods: { sessionWorkMain } as never },
    );
    await checked.promise;
    h.owner.cancel(context, { turnId: TURN_A });
    await started;
    gate.resolve();
    await flush();
    expect(sessionWorkMain).toHaveBeenCalledTimes(3);
    expect(sessionWorkMain.mock.calls[2]![0]).toEqual({
      ...sessionWorkMain.mock.calls[1]![0],
      outcome: "failed",
    });
    expect(h.owner.slotsInUse()).toBe(0);
    expect(questionDeliveries).toHaveLength(0);
  });

  it("紐付けの failed 更新も失敗したら固定の警告を出し、確認の例外を保つ", async () => {
    const sessionWorkMain = vi
      .fn()
      .mockResolvedValueOnce(oneCandidate)
      .mockResolvedValueOnce('"recorded"')
      .mockRejectedValueOnce(new Error("native detail"));
    const stopped = new Error("stopped");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(
        linkSessionPlanProposal({
          backend: { sessionWorkMain },
          projectId: PROJECT_ID,
          chatSessionId: `session-${TURN_A}`,
          stagingId: "stage-1",
          assertLive: () => {
            if (sessionWorkMain.mock.calls.length === 2) throw stopped;
          },
        }),
      ).rejects.toBe(stopped);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "MASTRA_AGENT_SESSION_PLAN_LINK_SETTLE_FAILED",
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("sends no proposal and settles nothing when the link refuses (D9a, D50)", async () => {
    const link = vi.fn(async () => {
      throw new SessionPlanProposalRefused(
        SESSION_PLAN_PROPOSAL_IN_PROGRESS_REFUSAL,
      );
    });
    const settle = vi.fn(async () => undefined);
    const observed: { error?: unknown } = {};
    const { started } = await startProposalTurn(
      { stagingIdOf: agentAuthorityStagingIdFor, link, settle },
      observed,
    );
    await started;
    expect(questionDeliveries).toHaveLength(0);
    expect(observed.error).toBeInstanceOf(SessionPlanProposalRefused);
    expect((observed.error as Error).message).toBe(
      SESSION_PLAN_PROPOSAL_IN_PROGRESS_REFUSAL,
    );
    expect(settle).not.toHaveBeenCalled();
  });

  it("settles failed only for the renderer's authority-revoked refusal (D51c)", async () => {
    const link = vi.fn(async () => ({ taskId: "task-1" }));
    const settle = vi.fn(async () => undefined);
    const { h, context, started } = await startProposalTurn(
      { stagingIdOf: agentAuthorityStagingIdFor, link, settle },
      {},
    );
    await vi.waitFor(() => expect(questionDeliveries).toHaveLength(1));
    const question =
      questionDeliveries[0]?.[2] as MastraAgentTurnQuestionPayload;
    await h.owner.answer(context, {
      requestId: question.requestId,
      refusal: "authority-revoked",
    });
    await started.catch(() => undefined);
    expect(settle).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: "failed", taskId: "task-1" }),
    );
  });

  it("keeps the link pending when the renderer reports an error result (D51b)", async () => {
    const link = vi.fn(async () => ({ taskId: "task-1" }));
    const settle = vi.fn(async () => undefined);
    const observed: { error?: unknown } = {};
    const { h, context, started } = await startProposalTurn(
      { stagingIdOf: agentAuthorityStagingIdFor, link, settle },
      observed,
    );
    await vi.waitFor(() => expect(questionDeliveries).toHaveLength(1));
    const question =
      questionDeliveries[0]?.[2] as MastraAgentTurnQuestionPayload;
    await h.owner.answer(context, resultFor(question, null, "renderer failed"));
    await started;
    expect((observed.error as Error).message).toBe("renderer failed");
    expect(settle).not.toHaveBeenCalled();
  });

  it("keeps the link pending when the renderer's staging id differs from the issued one (D47, D51a)", async () => {
    const link = vi.fn(async () => ({ taskId: "task-1" }));
    const settle = vi.fn(async () => undefined);
    const observed: { error?: unknown } = {};
    const { h, context, started } = await startProposalTurn(
      { stagingIdOf: agentAuthorityStagingIdFor, link, settle },
      observed,
    );
    await vi.waitFor(() => expect(questionDeliveries).toHaveLength(1));
    const question =
      questionDeliveries[0]?.[2] as MastraAgentTurnQuestionPayload;
    await h.owner.answer(
      context,
      resultFor(question, {
        stagingId: "stage-other",
        sceneId: "scene-1",
        status: "proposed",
      }),
    );
    await started;
    expect((observed.error as Error).message).toBe(
      "MASTRA_AGENT_WRITE_RESULT_INVALID",
    );
    expect(settle).not.toHaveBeenCalled();
  });

  it("counts the renderer's result when the write then fails its checks, not zero (D47, budget)", async () => {
    const link = vi.fn(async () => ({ taskId: "task-1" }));
    const settle = vi.fn(async () => undefined);
    const observed: { error?: unknown } = {};
    const { h, context, started } = await startProposalTurn(
      { stagingIdOf: agentAuthorityStagingIdFor, link, settle },
      observed,
      {},
      { reportFailureToOwner: true },
    );
    await vi.waitFor(() => expect(questionDeliveries).toHaveLength(1));
    const question =
      questionDeliveries[0]?.[2] as MastraAgentTurnQuestionPayload;
    await h.owner.answer(
      context,
      resultFor(question, {
        stagingId: "stage-other",
        sceneId: "scene-1",
        status: "proposed",
      }),
    );
    const settled = await started;
    expect((observed.error as Error).message).toBe(
      "MASTRA_AGENT_WRITE_RESULT_INVALID",
    );
    expect(settled).toMatchObject({
      status: "completed",
      loopResult: {
        toolCallRecords: [{ name: "propose_scene_body", tokensUsed: 1 }],
      },
    });
  });

  it("refuses before the question when the proposal has no main-issued staging id (D47)", async () => {
    const link = vi.fn(async () => ({ taskId: "task-1" }));
    const settle = vi.fn(async () => undefined);
    const observed: { error?: unknown } = {};
    const { started } = await startProposalTurn(
      { stagingIdOf: () => null, link, settle },
      observed,
    );
    await started;
    expect(questionDeliveries).toHaveLength(0);
    expect((observed.error as Error).message).toBe(
      "MASTRA_AGENT_WRITE_CAPABILITY_MISSING",
    );
    expect(link).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  // The real link module through the owner, with the native `sessionWorkMain` spied.
  const oneCandidate = JSON.stringify({ taskId: "task-1" });

  const proposalPort: SessionPlanProposalPort = {
    stagingIdOf: agentAuthorityStagingIdFor,
    link: linkSessionPlanProposal,
    settle: settleSessionPlanProposal,
  };

  it("reads the plan, links pending before delivery, then settles proposed through the owner (D35)", async () => {
    const sessionWorkMain = vi.fn(async (payload: Record<string, unknown>) => {
      if (payload.op === "proposal_candidate") return oneCandidate;
      if (payload.op === "record_task_link") {
        // The pending link must already be written when the question is delivered.
        if (payload.outcome === "pending") {
          expect(questionDeliveries).toHaveLength(0);
        }
        return '"recorded"';
      }
      throw new Error(`unexpected op ${String(payload.op)}`);
    });
    const observed: { error?: unknown } = {};
    const { h, context, started } = await startProposalTurn(
      proposalPort,
      observed,
      { nativeWriterMethods: { sessionWorkMain } as never },
    );
    await vi.waitFor(() => expect(questionDeliveries).toHaveLength(1));
    const question =
      questionDeliveries[0]?.[2] as MastraAgentTurnQuestionPayload;
    const pending = sessionWorkMain.mock.calls.find(
      ([payload]) => payload.outcome === "pending",
    )?.[0];
    const stagingId = pending?.refId;
    expect(stagingId).toEqual(expect.any(String));
    await h.owner.answer(
      context,
      resultFor(question, {
        stagingId,
        sceneId: "scene-1",
        status: "proposed",
      }),
    );
    completed(await started);
    expect(observed.error).toBeUndefined();
    expect(sessionWorkMain.mock.calls.map(([payload]) => payload)).toEqual([
      {
        projectId: "project-1",
        chatSessionId: `session-${TURN_A}`,
        op: "proposal_candidate",
      },
      expect.objectContaining({
        op: "record_task_link",
        projectId: "project-1",
        chatSessionId: `session-${TURN_A}`,
        taskId: "task-1",
        kind: "tool_call",
        refId: stagingId,
        effect: "stage",
        outcome: "pending",
      }),
      expect.objectContaining({
        op: "record_task_link",
        projectId: "project-1",
        chatSessionId: `session-${TURN_A}`,
        taskId: "task-1",
        refId: stagingId,
        outcome: "proposed",
      }),
    ]);
  });

  it("makes no plan read or write and still stages the proposal when no port is injected (closed default, D49)", async () => {
    const sessionWorkMain = vi.fn(async () => "null");
    const observed: { error?: unknown } = {};
    const { h, context, started } = await startProposalTurn(
      undefined,
      observed,
      {
        sessionPlanToolsOpen: false,
        nativeWriterMethods: { sessionWorkMain } as never,
      },
    );
    await vi.waitFor(() => expect(questionDeliveries).toHaveLength(1));
    const question =
      questionDeliveries[0]?.[2] as MastraAgentTurnQuestionPayload;
    await h.owner.answer(
      context,
      resultFor(question, {
        stagingId: "stage-1",
        sceneId: "scene-1",
        status: "proposed",
      }),
    );
    completed(await started);
    expect(observed.error).toBeUndefined();
    expect(sessionWorkMain).not.toHaveBeenCalled();
  });
});

describe("the session-plan tools: the flag, the presentation, the bindings (D35, D61–D68)", () => {
  const PROPOSAL_ARGS = {
    sceneId: "scene-1",
    text: "Proposal",
    mode: "append",
  };
  const DISABLED_POLICY_JSON = JSON.stringify({
    preset: "off",
    toggles: {
      chat: false,
      bodyWrite: false,
      analysis: false,
      structureWrite: false,
      knowledgeWrite: false,
    },
  });
  const linkPort: SessionPlanProposalPort = {
    stagingIdOf: agentAuthorityStagingIdFor,
    link: linkSessionPlanProposal,
    settle: settleSessionPlanProposal,
  };

  interface ScriptedCall {
    readonly id: string;
    readonly name: string;
    readonly input: Record<string, unknown>;
  }

  /** A response that asks for these calls, in this order. */
  const callsResponse = (
    calls: readonly ScriptedCall[],
  ): AgentWireResponse => ({
    blocks: calls.map((call): AgentWireResponse["blocks"][number] => ({
      type: "tool_use",
      id: call.id,
      name: call.name,
      input: call.input,
    })),
    stopReason: "tool_use",
  });
  const END_RESPONSE: AgentWireResponse = {
    blocks: [],
    stopReason: "end_turn",
  };

  interface Observed {
    readonly results: { readonly id: string; readonly text: string }[];
    readonly errors: { readonly id: string; readonly message: string }[];
    readonly bindings: string[][];
    readonly toolDefinitions: string[][];
    readonly descriptions: string[][];
  }
  const newObserved = (): Observed => ({
    results: [],
    errors: [],
    bindings: [],
    toolDefinitions: [],
    descriptions: [],
  });

  /**
   * The turn as the adapter runs it: each response's calls run in order through the
   * turn's own bindings. A call that throws is recorded, and the next call still runs.
   */
  function scriptedRun(observed: Observed) {
    return async (input: MastraAgentTurnInput) => {
      observed.bindings.push(
        (input.bindings ?? []).map((binding) => binding.name),
      );
      observed.toolDefinitions.push(
        (input.toolDefinitions ?? []).map((definition) => definition.name),
      );
      observed.descriptions.push(
        (input.toolDefinitions ?? []).map(
          (definition) => definition.description,
        ),
      );
      for (let sendIndex = 0; sendIndex < 8; sendIndex += 1) {
        const { response } = await sendPreparedRequest(
          input,
          auditRequestFor(input),
          sendIndex,
        );
        let asked = 0;
        for (const block of response.blocks) {
          if (block.type !== "tool_use") continue;
          asked += 1;
          try {
            const binding = input.bindings?.find(
              (candidate) => candidate.name === block.name,
            );
            if (!binding) throw new Error(`no binding: ${block.name}`);
            const result = await binding.execute(block.input, {
              toolCallId: block.id,
              signal: input.signal,
            });
            observed.results.push({ id: block.id, text: result.text });
          } catch (error) {
            observed.errors.push({
              id: block.id,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }
        if (asked === 0) return;
      }
    };
  }

  /**
   * The native plan. `read_plan` returns it, a status write changes it, and a
   * link is recorded. A pending link must be written before the question is delivered.
   */
  function planNative(
    initialStatus: "ready" | "in_progress",
    onLinkWrite: (payload: Record<string, unknown>) => void = () => undefined,
  ) {
    let status: string = initialStatus;
    let version = 1;
    return vi.fn(async (payload: Record<string, unknown>) => {
      if (payload.op === "proposal_candidate") {
        return JSON.stringify({
          taskId: status === "in_progress" ? "task-1" : null,
        });
      }
      if (payload.op === "read_plan") {
        return JSON.stringify({
          planId: "plan-1",
          version: 1,
          tasks: [
            {
              taskId: "task-1",
              version,
              title: "T",
              criterion: null,
              expectsWrite: false,
              status,
              statusReason: null,
              doneBy: null,
            },
          ],
        });
      }
      if (payload.op === "set_task_status_agent") {
        status = String(payload.status);
        version += 1;
        return "null";
      }
      if (payload.op === "record_task_link") {
        if (payload.outcome === "pending") {
          expect(questionDeliveries).toHaveLength(0);
        }
        onLinkWrite(payload);
        return '"recorded"';
      }
      throw new Error(`unexpected op ${String(payload.op)}`);
    });
  }

  const proposalWiring = (): Pick<
    MastraTurnOwnerOptions,
    | "issueWriteCapabilities"
    | "agentAuthorityRequestId"
    | "bindWriteCapability"
    | "sendWriteCompleted"
  > => ({
    issueWriteCapabilities: (
      senderId,
      request,
      result,
      backend,
      identity,
      defer,
    ) =>
      issueAgentAuthorityCapabilitiesForSender(
        senderId,
        request as never,
        result,
        backend,
        identity as never,
        defer,
      ),
    agentAuthorityRequestId,
    bindWriteCapability: consumeAndBindAgentAuthorityCapability,
    sendWriteCompleted: vi.fn(() => true),
  });

  const proposalAnswer = (
    question: MastraAgentTurnQuestionPayload,
    content: unknown,
  ) => ({
    requestId: question.requestId,
    result: {
      toolCallId: question.toolCallId,
      name: "propose_scene_body" as const,
      content,
      summary: "staged",
      tokensUsed: 1,
    },
  });

  const tree = {
    id: "tree",
    name: "apply_ai_tree_plan",
    input: scaffold,
  } as const;
  const ask = { id: "ask", name: "ask_user", input: ASK_USER_ARGS } as const;
  const body = {
    id: "body",
    name: "propose_scene_body",
    input: PROPOSAL_ARGS,
  } as const;

  async function sameWindow(
    first: typeof tree | typeof ask,
    second: typeof tree | typeof ask | typeof body,
    sessionWorkMain = planNative("in_progress"),
  ) {
    const { approval, wiring } = approvalFixture(false);
    const observed = newObserved();
    const h = harness({
      ...proposalWiring(),
      approval,
      sessionPlanToolsOpen: true,
      sessionPlanProposal: linkPort,
      nativeWriterMethods: { sessionWorkMain } as never,
      responses: [
        callsResponse([first]),
        callsResponse([second]),
        END_RESPONSE,
      ],
      runTurn: scriptedRun(observed),
    });
    const { context } = h.newContext();
    const b = uuid();
    const start = (turnId: string, call: typeof first | typeof second) =>
      h.owner.start(context, startRequest(turnId, { tools: [call.name] }));
    const aDone = start(TURN_A, first);
    await vi.waitFor(() =>
      expect(approval.waits.size + questionDeliveries.length).toBe(1),
    );
    const bDone = start(b, second);
    const done = Promise.allSettled([aDone, bDone]);
    await vi.waitFor(() => expect(h.sends).toHaveLength(2));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const cancel = (turnId: string) => h.owner.cancel(context, { turnId });
    const question = () =>
      questionDeliveries[0]?.[2] as MastraAgentTurnQuestionPayload;
    return {
      approval,
      observed,
      done,
      cancel,
      question,
      approve() {
        const { interactionId } = vi.mocked(approval.recorder.openApproval).mock
          .calls[0]![0];
        expect(
          wiring.answer({
            senderId: context.sender.id,
            projectId: PROJECT_ID,
            interactionId,
            decision: "approved",
          }),
        ).toBe("accepted");
      },
      async answer(content?: unknown) {
        const q = question();
        questionDeliveries.shift();
        const answer = answerForQuestion(q);
        expect(
          await h.owner.answer(context, {
            ...answer,
            result: {
              ...answer.result,
              ...(content ? { content } : {}),
              ...(q.toolName === tree.name ? { undoId: "undo" } : {}),
            },
          }),
        ).toMatchObject({ status: "accepted" });
      },
      async close() {
        cancel(TURN_A);
        cancel(b);
        await done;
      },
    };
  }

  it.each(["承認", "停止", "時間切れ", "適用停止", "適用時間切れ"])(
    "承認表示中に別の会話の質問が待つ: %s",
    async (outcome) => {
      if (outcome.endsWith("時間切れ"))
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const f = await sameWindow(tree, ask);
      try {
        expect(f.approval.waits.size).toBe(1);
        expect(questionDeliveries).toHaveLength(0);
        if (outcome === "停止") {
          f.cancel(TURN_A);
        } else if (outcome === "時間切れ") {
          await vi.advanceTimersByTimeAsync(AGENT_APPROVAL_WAIT_TIMEOUT_MS);
        } else {
          f.approve();
          await vi.waitFor(() =>
            expect(f.question()?.toolName).toBe(tree.name),
          );
          expect(questionDeliveries).toHaveLength(1);
          if (outcome === "承認") {
            await f.answer({ createdIds: ["scene"] });
          } else {
            questionDeliveries.shift();
            if (outcome === "適用停止") f.cancel(TURN_A);
            else
              await vi.advanceTimersByTimeAsync(
                MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT_MS,
              );
          }
        }
        await vi.waitFor(() => expect(f.question()?.toolName).toBe(ask.name));
        expect(f.approval.waits.size).toBe(0);
        await f.answer();
        await f.done;
        expect(f.observed.results).toContainEqual(
          expect.objectContaining({ id: ask.id }),
        );
      } finally {
        await f.close();
      }
    },
  );

  it("別の会話の質問が先なら、その回答後に承認、適用の順に表示する", async () => {
    const f = await sameWindow(ask, tree);
    try {
      expect(f.question().toolName).toBe(ask.name);
      expect(f.approval.recorder.openApproval).not.toHaveBeenCalled();
      await f.answer();
      await vi.waitFor(() => expect(f.approval.waits.size).toBe(1));
      expect(questionDeliveries).toHaveLength(0);
      f.approve();
      await vi.waitFor(() => expect(f.question()?.toolName).toBe(tree.name));
      await f.answer({ createdIds: ["scene"] });
      await f.done;
      expect(f.observed.errors).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it.each(["成功", "待機中に失効", "紐付け中に失効", "紐付け失敗"])(
    "提案は質問の後で紐付け、未決を残さない: %s",
    async (outcome) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const expire = () => vi.setSystemTime(Date.now() + 301_000);
      const pending = new Set<unknown>();
      const sessionWorkMain = planNative(
        "in_progress",
        ({ outcome: state, refId }) => {
          if (state === "pending") {
            if (outcome === "紐付け失敗") throw new Error("not recorded");
            pending.add(refId);
            if (outcome === "紐付け中に失効") expire();
          } else pending.delete(refId);
        },
      );
      const f = await sameWindow(ask, body, sessionWorkMain);
      try {
        expect(sessionWorkMain).not.toHaveBeenCalled();
        if (outcome === "待機中に失効") expire();
        await f.answer();
        const links = () =>
          sessionWorkMain.mock.calls
            .map(([p]) => p)
            .filter((p) => p.op === "record_task_link");
        if (outcome === "成功") {
          await vi.waitFor(() =>
            expect(f.question()?.toolName).toBe(body.name),
          );
          await f.answer({
            stagingId: links()[0]!.refId,
            sceneId: "scene-1",
            status: "proposed",
          });
        } else {
          await vi.waitFor(() =>
            expect(f.observed.errors[0]?.id).toBe(body.id),
          );
          expect(questionDeliveries).toHaveLength(0);
        }
        await f.done;
        expect(pending.size).toBe(0);
        if (outcome === "待機中に失効") expect(links()).toEqual([]);
        else if (outcome === "紐付け失敗") expect(links()).toHaveLength(1);
        else
          expect(links()).toMatchObject([
            { outcome: "pending" },
            {
              outcome: outcome === "成功" ? "proposed" : "failed",
              refId: links()[0]!.refId,
            },
          ]);
      } finally {
        await f.close();
      }
    },
  );

  it("記録なしで続く回は計画も書き換えない", async () => {
    const sessionWorkMain = planNative("ready");
    const observed = newObserved();
    const { recorder, runRecording } = recording();
    recorder.start.mockResolvedValue({
      kind: "unrecorded",
      cause: "write_failed",
    });
    const h = harness({
      ...proposalWiring(),
      runRecording,
      sessionPlanToolsOpen: true,
      sessionPlanProposal: linkPort,
      nativeWriterMethods: { sessionWorkMain } as never,
      responses: [
        callsResponse([
          {
            id: "update",
            name: "update_session_plan",
            input: {
              action: "set_task_status",
              taskId: "task-1",
              expectedTaskVersion: 1,
              status: "in_progress",
            },
          },
        ]),
        END_RESPONSE,
      ],
      runTurn: scriptedRun(observed),
    });
    completed(
      await h.owner.start(h.newContext().context, startRequest(TURN_A)),
    );
    expect(sessionWorkMain).not.toHaveBeenCalled();
    expect(observed.errors).toEqual([
      { id: "update", message: registry.MASTRA_WRITE_REFUSED },
    ]);
  });

  it("returns the body-too-long reason from the owner binding", async () => {
    const observed = newObserved();
    const h = harness({
      ...proposalWiring(),
      responses: [
        callsResponse([
          {
            id: "call-too-long",
            name: "propose_scene_body",
            input: { ...PROPOSAL_ARGS, text: "x".repeat(60_001) },
          },
        ]),
        END_RESPONSE,
      ],
      runTurn: scriptedRun(observed),
    });

    completed(
      await h.owner.start(
        h.newContext().context,
        startRequest(TURN_A, { tools: ["propose_scene_body"] as never }),
      ),
    );

    expect(observed.errors).toEqual([
      {
        id: "call-too-long",
        message:
          "Scene body text exceeds 60,000 UTF-16 characters. Propose it in several calls.",
      },
    ]);
    expect(questionDeliveries).toHaveLength(0);
  });

  it("adds body length guidance only to the Mastra proposal tool description", async () => {
    const observed = newObserved();
    const h = harness({
      responses: [END_RESPONSE],
      runTurn: scriptedRun(observed),
    });
    completed(
      await h.owner.start(
        h.newContext().context,
        startRequest(TURN_A, { tools: ["propose_scene_body"] as never }),
      ),
    );

    const index =
      observed.toolDefinitions[0]?.indexOf("propose_scene_body") ?? -1;
    expect(index).toBeGreaterThanOrEqual(0);
    const description = observed.descriptions[0]?.[index] ?? "";
    expect(description).toContain("60,000");
    expect(description).toContain("several calls");
    const sharedDescription = createMastraWriteToolDefinitions().find(
      ({ name }) => name === "propose_scene_body",
    )?.description;
    expect(sharedDescription).toBeDefined();
    expect(sharedDescription).not.toContain("60,000");
    expect(sharedDescription).not.toContain("several calls");
  });

  it("(a) with the flag open, reads, sets a task in progress, links the proposal pending before delivery, and settles it proposed (D35, D62)", async () => {
    const sessionWorkMain = planNative("ready");
    const observed = newObserved();
    const h = harness({
      ...proposalWiring(),
      sessionPlanToolsOpen: true,
      sessionPlanProposal: linkPort,
      nativeWriterMethods: { sessionWorkMain } as never,
      responses: [
        callsResponse([
          { id: "call-read", name: "get_session_plan", input: {} },
        ]),
        callsResponse([
          {
            id: "call-set",
            name: "update_session_plan",
            input: {
              action: "set_task_status",
              taskId: "task-1",
              expectedTaskVersion: 1,
              status: "in_progress",
            },
          },
        ]),
        callsResponse([
          {
            id: "call-propose",
            name: "propose_scene_body",
            input: PROPOSAL_ARGS,
          },
        ]),
        END_RESPONSE,
      ],
      runTurn: scriptedRun(observed),
    });
    const { context } = h.newContext();
    // The request names only the proposal; main presents the two plan tools itself.
    const started = h.owner.start(
      context,
      startRequest(TURN_A, { tools: ["propose_scene_body"] as never }),
    );
    await vi.waitFor(() => expect(questionDeliveries).toHaveLength(1));
    const question =
      questionDeliveries[0]?.[2] as MastraAgentTurnQuestionPayload;
    const pending = sessionWorkMain.mock.calls.find(
      ([payload]) =>
        payload.op === "record_task_link" && payload.outcome === "pending",
    )?.[0];
    await h.owner.answer(
      context,
      proposalAnswer(question, {
        stagingId: pending?.refId,
        sceneId: "scene-1",
        status: "proposed",
      }),
    );
    completed(await started);

    expect(observed.errors).toEqual([]);
    expect(observed.bindings[0]).toEqual(
      expect.arrayContaining([
        "get_session_plan",
        "update_session_plan",
        "propose_scene_body",
      ]),
    );
    const readText = observed.results.find((r) => r.id === "call-read")?.text;
    expect(JSON.parse(readText ?? "null")).toMatchObject({
      plan: { tasks: [{ taskId: "task-1", status: "ready" }] },
    });
    expect(sessionWorkMain.mock.calls.map(([payload]) => payload.op)).toEqual([
      "read_plan",
      "set_task_status_agent",
      "proposal_candidate",
      "record_task_link",
      "record_task_link",
    ]);
    expect(sessionWorkMain.mock.calls.at(-1)?.[0]).toMatchObject({
      op: "record_task_link",
      outcome: "proposed",
      refId: pending?.refId,
    });
  });

  it("(b) by default the flag is closed: no plan tool is presented, and a proposal with the port injected reads and writes no plan (D61, D66)", async () => {
    const sessionWorkMain = planNative("in_progress");
    const observed = newObserved();
    const h = harness({
      ...proposalWiring(),
      sessionPlanProposal: linkPort,
      nativeWriterMethods: { sessionWorkMain } as never,
      responses: [
        callsResponse([
          { id: "call-read", name: "get_session_plan", input: {} },
          {
            id: "call-propose",
            name: "propose_scene_body",
            input: PROPOSAL_ARGS,
          },
        ]),
        END_RESPONSE,
      ],
      runTurn: scriptedRun(observed),
    });
    const { context } = h.newContext();
    const started = h.owner.start(
      context,
      startRequest(TURN_A, { tools: ["propose_scene_body"] as never }),
    );
    await vi.waitFor(() => expect(questionDeliveries).toHaveLength(1));
    const question =
      questionDeliveries[0]?.[2] as MastraAgentTurnQuestionPayload;
    await h.owner.answer(
      context,
      proposalAnswer(question, { sceneId: "scene-1", status: "proposed" }),
    );
    completed(await started);

    // 名前ごとに見る（片方だけが外れても通す形にしない。P3-6）。
    for (const name of ["get_session_plan", "update_session_plan"]) {
      expect(observed.bindings[0]).not.toContain(name);
      expect(observed.toolDefinitions[0]).not.toContain(name);
    }
    // A call to a plan tool that is not presented has no binding and runs nothing.
    expect(observed.errors).toEqual([
      { id: "call-read", message: "no binding: get_session_plan" },
    ]);
    expect(sessionWorkMain).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "既定の回は計画の更新を実行せず、記録時は呼び出しを残す（回の記録: %s）",
    async (enabled) => {
      const sessionWorkMain = planNative("ready");
      const observed = newObserved();
      const { recorder, runRecording } = recording();
      const h = harness({
        ...(enabled && { runRecording }),
        nativeWriterMethods: { sessionWorkMain } as never,
        responses: [
          callsResponse([
            {
              id: "update",
              name: "update_session_plan",
              input: {
                action: "set_task_status",
                taskId: "task-1",
                expectedTaskVersion: 1,
                status: "in_progress",
              },
            },
          ]),
          END_RESPONSE,
        ],
        runTurn: scriptedRun(observed),
      });
      completed(
        await h.owner.start(h.newContext().context, startRequest(TURN_A)),
      );
      expect(observed.bindings[0]).not.toContain("update_session_plan");
      expect(observed.errors).toEqual([
        { id: "update", message: "no binding: update_session_plan" },
      ]);
      expect(sessionWorkMain).not.toHaveBeenCalled();
      const uses = recorder.recordResponse.mock.calls.map(([r]) => r.toolUses);
      expect(uses).toMatchObject(
        enabled ? [[{ id: "update", name: "update_session_plan" }], []] : [],
      );
    },
  );

  it("(b2) with the flag closed, a request that names a plan tool is refused at start (D62)", async () => {
    const sessionWorkMain = planNative("in_progress");
    const h = harness({
      ...proposalWiring(),
      sessionPlanProposal: linkPort,
      nativeWriterMethods: { sessionWorkMain } as never,
    });
    const { context } = h.newContext();
    for (const name of ["get_session_plan", "update_session_plan"]) {
      expect(
        await h.owner.start(
          context,
          startRequest(uuid(), { tools: [name] as never }),
        ),
      ).toEqual({ status: "refused", command: "start", reason: "invalid" });
    }
    expect(sessionWorkMain).not.toHaveBeenCalled();
  });

  it("(c) a stop of the turn refuses the plan read before it reaches Native (D30, D64)", async () => {
    const sessionWorkMain = planNative("in_progress");
    let stop: () => void = () => undefined;
    const h = harness({
      ...proposalWiring(),
      sessionPlanToolsOpen: true,
      sessionPlanProposal: linkPort,
      nativeWriterMethods: { sessionWorkMain } as never,
      responses: [END_RESPONSE],
      runTurn: async (input) => {
        await sendPreparedRequest(input, auditRequestFor(input), 0);
        stop();
        const binding = input.bindings?.find(
          (candidate) => candidate.name === "get_session_plan",
        );
        if (!binding) throw new Error("read binding missing");
        await expect(
          binding.execute(
            {},
            { toolCallId: "call-read", signal: input.signal },
          ),
        ).rejects.toThrow();
        const write = input.bindings?.find(
          (candidate) => candidate.name === "update_session_plan",
        );
        if (!write) throw new Error("write binding missing");
        await expect(
          write.execute(
            {
              action: "set_task_status",
              taskId: "task-1",
              expectedTaskVersion: 1,
              status: "in_progress",
            },
            { toolCallId: "call-set", signal: input.signal },
          ),
        ).rejects.toThrow();
      },
    });
    const { context } = h.newContext();
    stop = () => {
      h.owner.cancel(context, { turnId: TURN_A });
    };
    await h.owner.start(context, startRequest(TURN_A));

    // Neither the read nor the write reached Native.
    expect(sessionWorkMain).not.toHaveBeenCalled();
  });

  it("(d) a revoked chat policy refuses the plan read before it reaches Native, as the send check does (D64)", async () => {
    const sessionWorkMain = planNative("in_progress");
    let policyAllowed = true;
    const h = harness({
      ...proposalWiring(),
      sessionPlanToolsOpen: true,
      sessionPlanProposal: linkPort,
      nativeWriterMethods: { sessionWorkMain } as never,
      policyDbExecute: async () =>
        readAnswer([
          {
            ai_policy: policyAllowed
              ? FULL_AI_POLICY_JSON
              : DISABLED_POLICY_JSON,
          },
        ]),
      responses: [END_RESPONSE],
      runTurn: async (input) => {
        await sendPreparedRequest(input, auditRequestFor(input), 0);
        policyAllowed = false;
        const binding = input.bindings?.find(
          (candidate) => candidate.name === "get_session_plan",
        );
        if (!binding) throw new Error("read binding missing");
        await expect(
          binding.execute(
            {},
            { toolCallId: "call-read", signal: input.signal },
          ),
        ).rejects.toThrow();
        const write = input.bindings?.find(
          (candidate) => candidate.name === "update_session_plan",
        );
        if (!write) throw new Error("write binding missing");
        await expect(
          write.execute(
            {
              action: "set_task_status",
              taskId: "task-1",
              expectedTaskVersion: 1,
              status: "in_progress",
            },
            { toolCallId: "call-set", signal: input.signal },
          ),
        ).rejects.toThrow();
      },
    });
    const { context } = h.newContext();
    await h.owner.start(context, startRequest(TURN_A));

    // Neither the read nor the write reached Native.
    expect(sessionWorkMain).not.toHaveBeenCalled();
  });

  it("(e) a done in the same response as a proposal is refused before Native, and the proposal still runs (D65)", async () => {
    const sessionWorkMain = planNative("in_progress");
    const observed = newObserved();
    const h = harness({
      ...proposalWiring(),
      sessionPlanToolsOpen: true,
      sessionPlanProposal: linkPort,
      nativeWriterMethods: { sessionWorkMain } as never,
      responses: [
        callsResponse([
          {
            id: "call-done",
            name: "update_session_plan",
            input: {
              action: "set_task_status",
              taskId: "task-1",
              expectedTaskVersion: 1,
              status: "done",
            },
          },
          {
            id: "call-propose",
            name: "propose_scene_body",
            input: PROPOSAL_ARGS,
          },
        ]),
        END_RESPONSE,
      ],
      runTurn: scriptedRun(observed),
    });
    const { context } = h.newContext();
    const started = h.owner.start(
      context,
      startRequest(TURN_A, { tools: ["propose_scene_body"] as never }),
    );
    await vi.waitFor(() => expect(questionDeliveries).toHaveLength(1));
    const question =
      questionDeliveries[0]?.[2] as MastraAgentTurnQuestionPayload;
    const pending = sessionWorkMain.mock.calls.find(
      ([payload]) =>
        payload.op === "record_task_link" && payload.outcome === "pending",
    )?.[0];
    await h.owner.answer(
      context,
      proposalAnswer(question, {
        stagingId: pending?.refId,
        sceneId: "scene-1",
        status: "proposed",
      }),
    );
    completed(await started);

    expect(observed.errors).toEqual([
      { id: "call-done", message: "SESSION_PLAN_REFUSED" },
    ]);
    expect(sessionWorkMain.mock.calls.map(([payload]) => payload.op)).toEqual([
      "proposal_candidate",
      "record_task_link",
      "record_task_link",
    ]);
  });

  it("(e2) a provider id reused in a later response is not refused by an earlier response's done (D65, P3-1)", async () => {
    const sessionWorkMain = planNative("in_progress");
    const observed = newObserved();
    const h = harness({
      ...proposalWiring(),
      sessionPlanToolsOpen: true,
      sessionPlanProposal: linkPort,
      nativeWriterMethods: { sessionWorkMain } as never,
      responses: [
        callsResponse([
          {
            id: "call-done",
            name: "update_session_plan",
            input: {
              action: "set_task_status",
              taskId: "task-1",
              expectedTaskVersion: 1,
              status: "done",
            },
          },
          {
            id: "call-propose",
            name: "propose_scene_body",
            input: PROPOSAL_ARGS,
          },
        ]),
        callsResponse([
          {
            id: "call-done",
            name: "update_session_plan",
            input: {
              action: "set_task_status",
              taskId: "task-1",
              expectedTaskVersion: 1,
              status: "ready",
            },
          },
        ]),
        END_RESPONSE,
      ],
      runTurn: scriptedRun(observed),
    });
    const { context } = h.newContext();
    const started = h.owner.start(
      context,
      startRequest(TURN_A, { tools: ["propose_scene_body"] as never }),
    );
    await vi.waitFor(() => expect(questionDeliveries).toHaveLength(1));
    const question =
      questionDeliveries[0]?.[2] as MastraAgentTurnQuestionPayload;
    const pending = sessionWorkMain.mock.calls.find(
      ([payload]) =>
        payload.op === "record_task_link" && payload.outcome === "pending",
    )?.[0];
    await h.owner.answer(
      context,
      proposalAnswer(question, {
        stagingId: pending?.refId,
        sceneId: "scene-1",
        status: "proposed",
      }),
    );
    completed(await started);

    // Only the first response's done is refused; the second response reuses the id,
    // and its update reaches Native.
    expect(observed.errors).toEqual([
      { id: "call-done", message: "SESSION_PLAN_REFUSED" },
    ]);
    expect(sessionWorkMain.mock.calls.map(([payload]) => payload.op)).toContain(
      "set_task_status_agent",
    );
  });

  it("(f) the plan writes are capped by the turn's tool-call budget, and a refused call never reaches Native (D54)", async () => {
    const sessionWorkMain = planNative("in_progress");
    const observed = newObserved();
    const setStatus = (id: string): ScriptedCall => ({
      id,
      name: "update_session_plan",
      input: {
        action: "set_task_status",
        taskId: "task-1",
        expectedTaskVersion: 1,
        status: "in_progress",
      },
    });
    const h = harness({
      ...proposalWiring(),
      sessionPlanToolsOpen: true,
      nativeWriterMethods: { sessionWorkMain } as never,
      responses: [
        callsResponse([setStatus("call-1")]),
        // 同じ応答内の超過分は binding が拒否し、上限の案内後は binding に渡さない。
        callsResponse([setStatus("call-2"), setStatus("call-3")]),
        callsResponse([setStatus("call-4")]),
      ],
      runTurn: scriptedRun(observed),
    });
    const { context } = h.newContext();
    const result = completed(
      await h.owner.start(
        context,
        startRequest(TURN_A, { loop: { maxToolCalls: 2 } as never }),
      ),
    );

    expect(result.loopResult?.stoppedReason).toBe("limit_calls");
    expect(h.sends).toHaveLength(3);
    expect(
      sessionWorkMain.mock.calls.filter(
        ([payload]) => payload.op === "set_task_status_agent",
      ),
    ).toHaveLength(2);
    expect(observed.results.map((r) => r.id)).toEqual(["call-1", "call-2"]);
    expect(observed.errors).toEqual([
      { id: "call-3", message: "SESSION_PLAN_LIMIT_EXCEEDED" },
    ]);
  });

  it("(g) after the renderer reports the authority revoked, the link settles failed once and no plan read or write follows (D67)", async () => {
    // The revocation takes effect once the renderer's refusal has settled the link: from
    // then on the chat policy refuses every plan call (D67).
    let policyAllowed = true;
    const sessionWorkMain = planNative("in_progress", (payload) => {
      if (payload.outcome === "failed") policyAllowed = false;
    });
    const observed = newObserved();
    const h = harness({
      ...proposalWiring(),
      sessionPlanToolsOpen: true,
      sessionPlanProposal: linkPort,
      nativeWriterMethods: { sessionWorkMain } as never,
      policyDbExecute: async () =>
        readAnswer([
          {
            ai_policy: policyAllowed
              ? FULL_AI_POLICY_JSON
              : DISABLED_POLICY_JSON,
          },
        ]),
      responses: [
        callsResponse([
          {
            id: "call-propose",
            name: "propose_scene_body",
            input: PROPOSAL_ARGS,
          },
          { id: "call-read", name: "get_session_plan", input: {} },
          {
            id: "call-set",
            name: "update_session_plan",
            input: {
              action: "set_task_status",
              taskId: "task-1",
              expectedTaskVersion: 1,
              status: "in_progress",
            },
          },
          {
            id: "call-again",
            name: "propose_scene_body",
            input: PROPOSAL_ARGS,
          },
        ]),
        END_RESPONSE,
      ],
      runTurn: scriptedRun(observed),
    });
    const { context } = h.newContext();
    const started = h.owner.start(
      context,
      startRequest(TURN_A, { tools: ["propose_scene_body"] as never }),
    );
    await vi.waitFor(() => expect(questionDeliveries).toHaveLength(1));
    const question =
      questionDeliveries[0]?.[2] as MastraAgentTurnQuestionPayload;
    await h.owner.answer(context, {
      requestId: question.requestId,
      refusal: "authority-revoked",
    });
    await started.catch(() => undefined);

    // After the revocation: the read, the write and a new proposal are all refused,
    // and no second question is delivered.
    expect(observed.errors.map((error) => error.id)).toEqual([
      "call-propose",
      "call-read",
      "call-set",
      "call-again",
    ]);
    expect(questionDeliveries).toHaveLength(1);
    expect(sessionWorkMain.mock.calls.map(([payload]) => payload.op)).toEqual([
      "proposal_candidate",
      "record_task_link",
      "record_task_link",
    ]);
    expect(sessionWorkMain.mock.calls.at(-1)?.[0]).toMatchObject({
      op: "record_task_link",
      outcome: "failed",
    });
  });

  it("(g2) when main's own chat check refuses at the answer, the link settles failed, as a revocation does (D51c, D67)", async () => {
    let policyAllowed = true;
    const sessionWorkMain = planNative("in_progress");
    const observed = newObserved();
    const h = harness({
      ...proposalWiring(),
      sessionPlanToolsOpen: true,
      sessionPlanProposal: linkPort,
      nativeWriterMethods: { sessionWorkMain } as never,
      policyDbExecute: async () =>
        readAnswer([
          {
            ai_policy: policyAllowed
              ? FULL_AI_POLICY_JSON
              : DISABLED_POLICY_JSON,
          },
        ]),
      responses: [
        callsResponse([
          {
            id: "call-propose",
            name: "propose_scene_body",
            input: PROPOSAL_ARGS,
          },
        ]),
        END_RESPONSE,
      ],
      runTurn: scriptedRun(observed),
    });
    const { context } = h.newContext();
    const started = h.owner.start(
      context,
      startRequest(TURN_A, { tools: ["propose_scene_body"] as never }),
    );
    await vi.waitFor(() => expect(questionDeliveries).toHaveLength(1));
    const question =
      questionDeliveries[0]?.[2] as MastraAgentTurnQuestionPayload;
    policyAllowed = false;
    await h.owner.answer(context, {
      requestId: question.requestId,
      refusal: "authority-revoked",
    });
    await started.catch(() => undefined);

    // The refusal is the same as an authority revocation (U4): pending -> failed, once.
    expect(sessionWorkMain.mock.calls.map(([payload]) => payload.op)).toEqual([
      "proposal_candidate",
      "record_task_link",
      "record_task_link",
    ]);
    expect(sessionWorkMain.mock.calls.at(-1)?.[0]).toMatchObject({
      outcome: "failed",
    });
    expect(observed.errors.map((error) => error.id)).toEqual(["call-propose"]);
  });

  it("(g2b) when the settle of a refused answer fails, a fixed warning is logged and the settle's own error comes out (P3-3)", async () => {
    let policyAllowed = true;
    const base = planNative("in_progress");
    const sessionWorkMain = vi.fn(async (payload: Record<string, unknown>) => {
      if (payload.op === "record_task_link" && payload.outcome === "failed") {
        throw new Error("database is locked");
      }
      return base(payload);
    });
    const observed = newObserved();
    const h = harness({
      ...proposalWiring(),
      sessionPlanToolsOpen: true,
      sessionPlanProposal: linkPort,
      nativeWriterMethods: { sessionWorkMain } as never,
      policyDbExecute: async () =>
        readAnswer([
          {
            ai_policy: policyAllowed
              ? FULL_AI_POLICY_JSON
              : DISABLED_POLICY_JSON,
          },
        ]),
      responses: [
        callsResponse([
          {
            id: "call-propose",
            name: "propose_scene_body",
            input: PROPOSAL_ARGS,
          },
        ]),
        END_RESPONSE,
      ],
      runTurn: scriptedRun(observed),
    });
    const { context } = h.newContext();
    const started = h.owner.start(
      context,
      startRequest(TURN_A, { tools: ["propose_scene_body"] as never }),
    );
    await vi.waitFor(() => expect(questionDeliveries).toHaveLength(1));
    const question =
      questionDeliveries[0]?.[2] as MastraAgentTurnQuestionPayload;
    policyAllowed = false;
    await h.owner.answer(context, {
      requestId: question.requestId,
      refusal: "authority-revoked",
    });
    await started.catch(() => undefined);

    // The fixed code is logged; the error that comes out is the settle's own (unchanged).
    expect(h.logs).toContain("MASTRA_AGENT_SESSION_PLAN_LINK_SETTLE_FAILED");
    expect(observed.errors).toEqual([
      { id: "call-propose", message: SESSION_PLAN_LINK_UNSETTLED_MESSAGE },
    ]);
  });

  it("(g3) a user's stop while the question waits keeps the link pending: a stop is not a refusal (g2, D67)", async () => {
    const sessionWorkMain = planNative("in_progress");
    const observed = newObserved();
    const h = harness({
      ...proposalWiring(),
      sessionPlanToolsOpen: true,
      sessionPlanProposal: linkPort,
      nativeWriterMethods: { sessionWorkMain } as never,
      policyDbExecute: async () =>
        readAnswer([{ ai_policy: FULL_AI_POLICY_JSON }]),
      responses: [
        callsResponse([
          {
            id: "call-propose",
            name: "propose_scene_body",
            input: PROPOSAL_ARGS,
          },
        ]),
        END_RESPONSE,
      ],
      runTurn: scriptedRun(observed),
    });
    const { context } = h.newContext();
    const started = h.owner.start(
      context,
      startRequest(TURN_A, { tools: ["propose_scene_body"] as never }),
    );
    await vi.waitFor(() => expect(questionDeliveries).toHaveLength(1));
    h.owner.cancel(context, { turnId: TURN_A });
    await started.catch(() => undefined);

    expect(sessionWorkMain.mock.calls.map(([payload]) => payload.op)).toEqual([
      "proposal_candidate",
      "record_task_link",
    ]);
    expect(sessionWorkMain.mock.calls.at(-1)?.[0]).toMatchObject({
      outcome: "pending",
    });
    expect(observed.errors.map((error) => error.id)).toEqual(["call-propose"]);
  });

  it("(g4) a result answer that main's chat check refuses keeps the link pending: the renderer had already run the proposal (D51c, g2)", async () => {
    let policyAllowed = true;
    const sessionWorkMain = planNative("in_progress");
    const observed = newObserved();
    const h = harness({
      ...proposalWiring(),
      sessionPlanToolsOpen: true,
      sessionPlanProposal: linkPort,
      nativeWriterMethods: { sessionWorkMain } as never,
      policyDbExecute: async () =>
        readAnswer([
          {
            ai_policy: policyAllowed
              ? FULL_AI_POLICY_JSON
              : DISABLED_POLICY_JSON,
          },
        ]),
      responses: [
        callsResponse([
          {
            id: "call-propose",
            name: "propose_scene_body",
            input: PROPOSAL_ARGS,
          },
        ]),
        END_RESPONSE,
      ],
      runTurn: scriptedRun(observed),
    });
    const { context } = h.newContext();
    const started = h.owner.start(
      context,
      startRequest(TURN_A, { tools: ["propose_scene_body"] as never }),
    );
    await vi.waitFor(() => expect(questionDeliveries).toHaveLength(1));
    const question =
      questionDeliveries[0]?.[2] as MastraAgentTurnQuestionPayload;
    policyAllowed = false;
    await h.owner.answer(context, proposalAnswer(question, { stagingId: "s" }));
    await started.catch(() => undefined);

    // A result answer is not a refusal: the proposal was run, so nothing settles it failed.
    expect(sessionWorkMain.mock.calls.map(([payload]) => payload.op)).toEqual([
      "proposal_candidate",
      "record_task_link",
    ]);
    expect(sessionWorkMain.mock.calls.at(-1)?.[0]).toMatchObject({
      outcome: "pending",
    });
    expect(observed.errors.map((error) => error.id)).toEqual(["call-propose"]);
  });

  it("keeps the flag closed in this change (D15, D61)", () => {
    expect(SESSION_PLAN_TOOLS_OPEN).toBe(false);
  });
});

describe("MP-6 Main bindings for the tree plan and staged scene body", () => {
  async function startWrite(
    name: "apply_ai_tree_plan" | "propose_scene_body",
    args: Record<string, unknown>,
    sendWriteCompleted: (senderId: number, payload: unknown) => boolean,
    memory?: Pick<MastraTurnOwnerOptions, "memoryOwner" | "memoryRunRecorder">,
  ) {
    const response: AgentWireResponse = {
      blocks: [{ type: "tool_use", id: `call-${name}`, name, input: args }],
      stopReason: "tool_use",
    };
    const h = harness({
      ...memory,
      approval: approvalFixture().approval,
      responses: [response, { blocks: [], stopReason: "end_turn" }],
      issueWriteCapabilities: (
        senderId,
        request,
        result,
        backend,
        identity,
        defer,
      ) =>
        issueAgentAuthorityCapabilitiesForSender(
          senderId,
          request as never,
          result,
          backend,
          identity as never,
          defer,
        ),
      agentAuthorityRequestId,
      bindWriteCapability: consumeAndBindAgentAuthorityCapability,
      sendWriteCompleted,
      runTurn: async (input) => {
        const first = await sendPreparedRequest(
          input,
          auditRequestFor(input),
          0,
        );
        const tool = first.response.blocks[0];
        if (tool?.type !== "tool_use") throw new Error("write tool missing");
        const binding = input.bindings?.find((item) => item.name === name);
        if (!binding) throw new Error("write binding missing");
        const result = await binding.execute(tool.input, {
          toolCallId: tool.id,
          signal: input.signal,
        });
        input.onToolResult?.({
          toolCallId: tool.id,
          toolName: name,
          tokens: result.tokensUsed,
          summary: result.summary,
        });
        await sendPreparedRequest(input, auditRequestFor(input), 1);
      },
    });
    const { context } = h.newContext();
    const started = h.owner.start(
      context,
      startRequest(TURN_A, { tools: [name] as never }),
    );
    await vi.waitFor(() => expect(questionDeliveries).toHaveLength(1));
    return {
      h,
      context,
      started,
      question: questionDeliveries[0]?.[2] as MastraAgentTurnQuestionPayload,
    };
  }

  it("routes propose_scene_body to the renderer staging handler without completing a body write", async () => {
    const sendWriteCompleted = vi.fn(() => true);
    const resolveMastraMemoryRun = vi.fn(() => "trusted-run");
    const text = "🌸".repeat(30_000);
    const { h, context, started, question } = await startWrite(
      "propose_scene_body",
      { sceneId: "scene-1", text, mode: "append" },
      sendWriteCompleted,
      {
        memoryOwner: new MemoryRuntimeOwner({} as NativeMemoryBackend),
        memoryRunRecorder: { resolveMastraMemoryRun },
      },
    );
    expect(question).toMatchObject({
      toolName: "propose_scene_body",
      args: { sceneId: "scene-1", text, mode: "append" },
      authorization: { capability: expect.any(String) },
    });
    await h.owner.answer(context, {
      requestId: question.requestId,
      result: {
        toolCallId: question.toolCallId,
        name: "propose_scene_body",
        content: {
          stagingId: "stage-1",
          sceneId: "scene-1",
          status: "proposed",
        },
        summary: "staged",
        tokensUsed: 1,
      },
    });
    const result = completed(await started);
    expect(resolveMastraMemoryRun).toHaveBeenCalledWith(
      expect.anything(),
      "waiting_approval",
    );
    const record = result.loopResult!.toolCallRecords[0];
    expect(record).toMatchObject({
      name: "propose_scene_body",
      content: { stagingId: "stage-1", status: "proposed" },
    });
    expect.soft(Object.hasOwn(record, "undoId")).toBe(false);
    expect(parseMastraAgentTurnStartResult(result)?.status).toBe("completed");
    expect(sendWriteCompleted).not.toHaveBeenCalled();
    expect(writeCalls.open).toBe(0);
  });

  it("records the native tree plan undo id and emits the identifier-only completion", async () => {
    const sendWriteCompleted = vi.fn(() => true);
    const { h, context, started, question } = await startWrite(
      "apply_ai_tree_plan",
      scaffold,
      sendWriteCompleted,
    );
    await h.owner.answer(context, {
      requestId: question.requestId,
      result: {
        toolCallId: question.toolCallId,
        name: "apply_ai_tree_plan",
        content: {
          createdIds: ["scene-1"],
          movedIds: [],
          renamedIds: [],
          undoId: "undo-tree-1",
        },
        summary: "Applied tree plan",
        tokensUsed: 4,
        undoId: "undo-tree-1",
      },
    });
    const result = completed(await started);
    expect(result.loopResult?.toolCallRecords[0]).toMatchObject({
      name: "apply_ai_tree_plan",
      undoId: "undo-tree-1",
      content: { createdIds: ["scene-1"], undoId: "undo-tree-1" },
    });
    expect(sendWriteCompleted).toHaveBeenCalledExactlyOnceWith(
      context.sender.id,
      {
        targetId: "scene-1",
        undoId: "undo-tree-1",
      },
    );
    expect(writeCalls.open).toBe(0);
  });
});

describe("U3f: restricted and quit, the reflector path and the ambiguous count", () => {
  function memoryRun() {
    let running = true;
    return {
      memoryOwner: new MemoryRuntimeOwner({} as NativeMemoryBackend),
      memoryRunRecorder: {
        resolveMastraMemoryRun: () => (running ? "trusted-run" : undefined),
      },
      revoke: () => {
        running = false;
      },
    };
  }

  function generateSummary(role: MastraSummaryRoleInput, signal?: AbortSignal) {
    const { model } = createAgentLanguageModel({
      audit: role.audit,
      send: role.send,
      assertSendAllowed: role.assertSendAllowed,
      originalTools: [],
      fixedRequestOptions: {
        route: role.route,
        systemCacheSegments: null,
        systemVolatileTail: null,
      },
    });
    return model.doGenerate({
      prompt: [
        { role: "user", content: [{ type: "text", text: "synthetic" }] },
      ],
      abortSignal: signal,
    });
  }

  it("restricted closes a dispatched reflector send: one ambiguous terminal in its own chain, and the runtime sees the abort", async () => {
    const dispatched = deferred<void>();
    const response = deferred<string>();
    const runtimeSettled = deferred<unknown>();
    const rows: AiAuditEventInput[] = [];
    const h = harness({
      ...memoryRun(),
      nativeMemoryMethods: {
        authorMemorySettingsGet: async () =>
          JSON.stringify({
            observationalMemory: true,
            semanticRecall: false,
            workingMemory: false,
            memoryModel: "",
          }),
        mastraMemoryAuthorizeSend: async () => undefined,
        async mastraMemoryAppendAuditBatch(_workspace, _project, events) {
          const batch = events as AiAuditEventInput[];
          rows.push(...batch);
          return JSON.stringify({ insertedCount: batch.length });
        },
        sendChatMessage: () => {
          dispatched.resolve();
          return response.promise;
        },
      },
      async runTurn(input) {
        try {
          const role = input.memory?.summary?.reflector;
          if (!role) throw new Error("expected summary model");
          await generateSummary(role, input.signal);
          runtimeSettled.resolve(null);
        } catch (error) {
          runtimeSettled.resolve(error);
          throw error;
        }
      },
    });
    const turn = h.owner.start(h.newContext().context, startRequest(TURN_A));
    const ended = turn.catch((error: Error) => error.message);
    try {
      await dispatched.promise;
      const abortNativeInFlight = vi.fn(() => true);
      await h.owner.quiesceForProfileEgress({ abortNativeInFlight });
      expect(abortNativeInFlight).toHaveBeenCalledTimes(1);
      expect(await ended).toMatch(/ABORTED: restricted/);
      expect(rows.map((row) => row.eventType)).toEqual([
        "execution.started",
        "request.prepared",
        "request.dispatched",
        "execution.failed",
      ]);
      expect(
        rows.every(
          (row) =>
            row.pathId === "memory_reflector" &&
            row.executionId === rows[0]!.executionId,
        ),
      ).toBe(true);
      expect(rows.at(-1)?.payload).toMatchObject({
        remoteOutcome: "unknown",
        responseObserved: false,
      });
    } finally {
      response.resolve(JSON.stringify(RESPONSE));
    }
    expect(await runtimeSettled.promise).toMatchObject({
      kind: "send-failed",
      origin: { message: "MASTRA_AGENT_TURN_ABORTED: restricted" },
    });
    expect(rows).toHaveLength(4);
  });

  it("quit writes one ambiguous terminal for the turn Native still holds, and none for the turn that completed", async () => {
    const h = harness({ native: "hold" });
    const c = h.newContext();
    const first = h.owner.start(c.context, startRequest(TURN_A));
    await flush();
    h.nativeSends[0]!.resolve(JSON.stringify(RESPONSE));
    await first;
    expect(
      h.types().filter((type) => type === "execution.succeeded"),
    ).toHaveLength(1);
    const second = h.owner.start(c.context, startRequest(uuid()));
    second.catch(() => undefined);
    await flush();
    await h.owner.shutdown();
    const ambiguous = h
      .terminalsOf()
      .filter((row) => row.payload?.remoteOutcome === "unknown");
    expect(ambiguous).toHaveLength(1);
    const succeeded = h.appended
      .flatMap((call) => call.events)
      .filter((event) => event.eventType === "execution.succeeded");
    expect(succeeded).toHaveLength(1);
    expect(ambiguous[0]?.executionId).not.toBe(succeeded[0]?.executionId);
    expect(
      h.types().filter((type) => type === "execution.failed"),
    ).toHaveLength(1);
    expect(
      h.types().filter((type) => type === "execution.succeeded"),
    ).toHaveLength(1);
  });
});
