/**
 * Mastra の Agent で 1 turn を回す runtime（Mastra 移行 MP-3c。docs/plans/mastra-mp3-decisions.md の DR-MP3-13、14、16、17）。
 *
 * - `@mastra/*` を import してよい main 側の唯一の module（3 つ目の bundle `dist-electron/mastra-agent.cjs` の entry）。
 *   main.cjs と preload.cjs には入れない（electron/scripts/mastra-ee-check.mjs の `--dist` が検査する）。
 *   main 側からは型の import だけで、実体は `electron/main/mastraAgentLoader.ts` が `require(変数)` で遅延 load する
 *   （旗 L が開いているときだけ）。
 * - Agent・model adapter・方針と旗 M 用の memory adapter を含む。audit の sink と Native への send は main 側
 *   （`mastraTurnOwner.ts`）が作って注入する（ipcContract を 3 つ目の bundle に持ち込まない）。
 *   class を境界越しに `instanceof` で見ない（sink は `isAgentModelError` の形の検査）。
 * - Agent に workspace・skills・mcp・browser を渡さない（DR-MP3-14。静的検査は
 *   electron/main/mastra/mastraWorkspaceDisabled.static.test.ts）。tool は turn の binding だけを渡す。
 *   memory は旗 M の入力がある turn にだけ Native adapter を付ける。
 * - 再試行しない（`AGENT_NO_RETRY_CONFIG`・`AGENT_CALL_OPTIONS`。GDX-POLICY-001、DR-MP3-16）。tool が無い turn は 1 step、
 *   tool がある turn は loop 上限から導出した step 数で回す。
 * - Mastra の logger は注入する（既定の ConsoleLogger は error を元ごと console に出す）。出すのは固定の文だけ。
 */
import { Agent } from "@mastra/core/agent";
import { MastraCompositeStore } from "@mastra/core/storage";
import { Memory } from "@mastra/memory";
import type { ModelMessage } from "ai";
import type { BackgroundMemoryRole } from "../../shared/mastraBackgroundConsent.js";
import type { MastraRefusedApprovalArgs } from "../agentApprovalProtectedTools.js";

import {
  type AgentSendGuard,
  type AgentObserveResponse,
  type AgentPrepareSend,
  aliasLiveToolCalls,
  createAgentLanguageModel,
  createMastraModel,
  parseWireResponse,
  promptToWireMessages,
  grimodexProviderOptions,
} from "./agentLanguageModel.js";
import {
  createMastraAgentTools,
  type MastraAgentToolBinding,
} from "./agentToolAdapter.js";
import { deriveAgentMaxSteps } from "./agentLoopRules.js";
import { createLocalTurn } from "./localGenerationTurn.js";
import { createRoundTripContextModel } from "./roundTripContextModel.js";
import { toSdkMessages } from "./toSdkMessages.js";
import {
  AGENT_CALL_OPTIONS,
  AGENT_NO_RETRY_CONFIG,
} from "./agentModelPolicy.js";
import type {
  AgentAuditSink,
  AgentAuditRequest,
  AgentRoute,
  AgentSend,
  AgentWireArgs,
  AgentWireToolDefinition,
} from "./agentWire.js";
import type {
  MemoryStepCounts,
  ScopedMemoryBackend,
} from "./napiMemoryBackend.js";
import type { restoreDurableMastraHistory } from "./durableMemoryHistory.js";
import { createDurableMemorySteps } from "./durableMemorySteps.js";
import {
  createMastraMemoryConfiguration,
  MEMORY_RECENT_MESSAGES,
} from "./memoryConfiguration.js";
import { NativeMemoryStorage } from "./nativeMemoryStorage.js";
import { NativeMemoryVector } from "./nativeMemoryVector.js";
import { CHAT_FIGURES_OPEN } from "../../shared/chatFigureAvailability.js";
import { chatToolAllowed, SHOW_FIGURE } from "../../shared/chatFigureTool.js";
import { CHAT_PAGES_OPEN } from "../../shared/chatPageAvailability.js";
import { SHOW_PAGE } from "../../shared/chatPageTool.js";
import { MASTRA_AGENT_WRITE_TOOL_NAMES } from "../../shared/mastraWriteToolDefinitions.js";
import {
  SESSION_PLAN_READ_TOOL_NAME,
  SESSION_PLAN_UPDATE_TOOL_NAME,
} from "../../shared/sessionPlanTools.js";

export type { MastraAgentToolBinding } from "./agentToolAdapter.js";
export type { MemoryRuntimeOwner } from "./memoryRuntimeOwner.js";

/** M4 read and MP-5 UI tools; the bundle test pins these names to shared definitions. */
export const MASTRA_AGENT_TOOL_ALLOWLIST: readonly string[] = Object.freeze([
  "search_codex",
  "search_events",
  "list_codex_by_type",
  "get_codex_entry",
  "list_codex_tags",
  "search_codex_by_tags",
  "find_related_entries",
  "list_chapters",
  "get_scene",
  "search_scenes",
  "list_plot_threads",
  "get_thread_scenes",
  "search_snippets",
  "get_chapter_summaries",
  "list_open_foreshadows",
  "get_foreshadow_detail",
  "get_scene_timeline_neighbors",
  "list_events",
  "get_event_detail",
  "get_character_timeline",
  "get_chronicle_state",
  "ask_user",
  "run_app_command",
  "apply_layout_preset",
  "propose_setting_change",
  "get_ui_state",
  "get_app_help_index",
  "get_app_help",
  ...(CHAT_FIGURES_OPEN ? [SHOW_FIGURE] : []),
  ...(CHAT_PAGES_OPEN ? [SHOW_PAGE] : []),
  // 手順の読み（main 専用。manifest と legacy の定義には入らない。DR-RB-4）。
  SESSION_PLAN_READ_TOOL_NAME,
  // 手順の書込み（D45）。owner の振り分けは、門と一緒に入る。
  SESSION_PLAN_UPDATE_TOOL_NAME,
  ...MASTRA_AGENT_WRITE_TOOL_NAMES,
] as string[]);

/** Agent が持つ tool 名が許可リストに収まらないとき投げる。名前だけを載せる。 */
export class MastraAgentToolNotAllowedError extends Error {
  readonly toolNames: readonly string[];
  constructor(toolNames: readonly string[]) {
    super(
      `mastra agent has tools outside the allow-list: ${toolNames.join(", ")}`,
    );
    this.name = "MastraAgentToolNotAllowedError";
    this.toolNames = toolNames;
  }
}

/** `names` が `allowed` に収まることを確かめる。収まらなければ投げる。 */
export function assertAgentToolsAllowed(
  names: readonly string[],
  allowed: readonly string[] = MASTRA_AGENT_TOOL_ALLOWLIST,
): void {
  const outside = names.filter((name) => !allowed.includes(name));
  if (outside.length > 0) throw new MastraAgentToolNotAllowedError(outside);
}

export interface MastraSummaryRoleInput {
  readonly admittedAtTurnStart: boolean;
  readonly route: AgentRoute;
  readonly send: AgentSend;
  readonly audit: AgentAuditSink;
  readonly assertSendAllowed: AgentSendGuard;
}

/** 1 turn の入力。`messages` は user／assistant の text だけ（system は `instructions`）。 */
export interface MastraAgentTurnInput {
  readonly agentOff?: true;
  /** 先頭の system の text。 */
  readonly instructions: string;
  readonly messages: readonly {
    readonly role: "user" | "assistant";
    readonly content: string;
  }[];
  /** Omitted while flag M is closed; supplied only by its journey seam. */
  readonly memory?: {
    readonly backend: ScopedMemoryBackend;
    readonly projectId: string;
    readonly chatSessionId: string;
    readonly getSaveRun?: () => { runId: string; turnId: string } | undefined;
    readonly durableRun?: {
      readonly runId: string;
      readonly turnId: string;
      readonly assistantMessageId: string;
      readonly getCounts?: (nextSend: number | null) => MemoryStepCounts;
    };
    readonly refusedApprovalArgs?: ReadonlyMap<
      string,
      MastraRefusedApprovalArgs
    >;
    readonly onMissingExposure?: () => void;
    readonly isLimitResponse?: () => boolean;
    readonly authorWorkingMemoryEnabled?: boolean;
    readonly summary?: {
      readonly language: string;
      readonly observer: MastraSummaryRoleInput;
      readonly reflector: MastraSummaryRoleInput;
    };
    readonly onSaveOutcome?: (outcome: {
      refusedNewMessages: number;
      failedMessages: number;
    }) => void;
    readonly onHistoryUnavailable?: () => void;
  };
  /** renderer が解決した route（`AgentRoute` と同形）。 */
  readonly route: AgentRoute;
  readonly systemCacheSegments: readonly string[] | null;
  readonly systemVolatileTail: string | null;
  /** Native への送信（main の閉包。identity と閉状態の検査を含む）。 */
  readonly send: AgentSend;
  /** audit の書き手（main の sink。turn ごとの包みを含む）。 */
  readonly audit: AgentAuditSink;
  /** audit.begin の前に各 send の request を同期的に確定する。 */
  readonly prepareSend?: AgentPrepareSend;
  /** audit.begin の前に各 send の許可状態を確認する。 */
  readonly assertSendAllowed?: AgentSendGuard;
  /** audit.complete 後、Mastra に応答を返す前に同期的に観測する。 */
  readonly observeResponse?: AgentObserveResponse;
  readonly toolNames?: readonly string[];
  /** The turn-start tool definitions restored to the wire by name. */
  readonly toolDefinitions?: readonly AgentWireToolDefinition[];
  /** T-b supplies the selected closure set; absent keeps the current no-tool turn. */
  readonly bindings?: readonly MastraAgentToolBinding[];
  /** The owner updates this with the tools in each prepared wire request. */
  readonly isToolDeclared?: (name: string) => boolean;
  /** True when a user stop or forced abort won while a binding was running. */
  readonly isTurnStopped?: () => boolean;
  readonly maxToolCalls?: number;
  readonly maxUserQuestions?: number;
  readonly tokenBudget?: number;
  readonly countTokens?: (text: string) => number;
  readonly onToolStart?: (event: {
    readonly toolCallId: string;
    readonly toolName: string;
  }) => void;
  readonly onToolResult?: (result: {
    readonly toolCallId: string;
    readonly tokens: number;
    readonly toolName: string;
    readonly summary: string;
  }) => void;
  /** forced の切り離し（restricted、workspace 切替、quit、sender 消失）で abort する。 */
  readonly signal: AbortSignal;
}

/** Mastra の logger に渡す先。`message` は固定の文で、error の中身は含めない。 */
export type MastraAgentLogSink = (
  level: "debug" | "info" | "warn" | "error",
  message: string,
) => void;

export interface MastraAgentRuntimeOptions {
  readonly log?: MastraAgentLogSink;
}

export interface MastraAgentRuntime {
  /**
   * 1 turn を回す。旗 M の入力がなければ memory 無しの Agent を作り、adapter の model で `generate` を 1 回呼ぶ。
   * 応答の本体は呼び手が audit の complete で受ける（生の `AgentWireResponse`。Mastra の text は使わない）。
   */
  runTurn(
    input: MastraAgentTurnInput,
  ): Promise<void | { memorySaved: boolean }>;
}

// 監査は画面が開始済み。Agent の履歴・道具・監査を加えず、model だけを使う。
export async function generateConnectionTest(
  provider: string,
  send: (request: {
    messages: { role: string; content: string }[];
    requestMaxOutputTokens: number;
  }) => Promise<string>,
): Promise<string> {
  const limit = provider === "openai" || provider === "sakana" ? 1024 : 32;
  const model = createMastraModel(async ({ prompt }) => {
    const raw = await send({
      messages: promptToWireMessages(prompt, new Map()),
      requestMaxOutputTokens: limit,
    });
    return {
      response: parseWireResponse(JSON.parse(raw)),
      // キャッシュ分を入力と別に数えるのは Anthropic だけ。
      provider: provider === "anthropic" ? "anthropic" : "openai",
    };
  });
  const result = await model.doGenerate({
    prompt: [
      {
        role: "user",
        content: [{ type: "text", text: "Reply with exactly: Connection OK" }],
      },
    ],
    maxOutputTokens: limit,
  });
  return (
    result.content.find((part) => part.type === "text")?.text ??
    "Connection successful"
  );
}

/** `require` した module の形（loader が検査する）。 */
export interface MastraAgentRuntimeModule {
  readonly generateConnectionTest?: typeof generateConnectionTest;
  readonly runRoundTrip?: typeof runRoundTrip;
  readonly prepareLocalGeneration?: typeof prepareLocalGeneration;
  createMastraAgentRuntime(
    options?: MastraAgentRuntimeOptions,
  ): MastraAgentRuntime;
}

type MastraLogger = Parameters<Agent["__setLogger"]>[0];

/**
 * 注入する logger。Mastra が出す error・警告の引数（元の error、request の中身）は捨て、level と先頭の文字列
 * （Mastra 自身の定型文）だけを渡す。transport は持たない（log を溜めない）。
 */
function createMastraLogger(sink: MastraAgentLogSink): MastraLogger {
  const emit =
    (level: "debug" | "info" | "warn" | "error") =>
    (message: unknown): void => {
      try {
        sink(level, typeof message === "string" ? message : "mastra log");
      } catch {
        // log は best effort。
      }
    };
  const empty = {
    logs: [] as never[],
    total: 0,
    page: 0,
    perPage: 0,
    hasMore: false,
  };
  return {
    debug: emit("debug"),
    info: emit("info"),
    warn: emit("warn"),
    error: emit("error"),
    trackException: () => undefined,
    getTransports: () => new Map(),
    listLogs: () => Promise.resolve(empty),
    listLogsByRunId: () => Promise.resolve(empty),
  } as unknown as MastraLogger;
}

// 履歴の読取りや保存要求だけでは、今回の返答を保存した証拠にならない。
class TurnMemoryStorage extends NativeMemoryStorage {
  readonly savedReplyIds = new Set<string>();

  override async saveMessages(
    args: Parameters<NativeMemoryStorage["saveMessages"]>[0],
  ) {
    const saved = await super.saveMessages(args);
    // 同じ ID を再保存した場合は最後の応答を使う。
    for (const message of args.messages) this.savedReplyIds.delete(message.id);
    for (const message of saved.messages) {
      if (message.role === "assistant") this.savedReplyIds.add(message.id);
    }
    return saved;
  }
}

/** M4 turn tools の Agent を作る。workspace・skills・mcp・browser は渡さない。 */
async function createAgent(
  model: ConstructorParameters<typeof Agent>[0]["model"],
  instructions: string,
  logger: MastraLogger,
  providerIdsBySdkId: Map<string, string>,
  tools?: ReturnType<typeof createMastraAgentTools>,
  memoryInput?: MastraAgentTurnInput["memory"],
  assertMessagesCanBeSaved?: () => void,
  historyFromScreen = false,
) {
  const config: ConstructorParameters<typeof Agent>[0] = {
    id: "grimodex-main-agent",
    name: "grimodex-main-agent",
    instructions,
    model,
    maxRetries: AGENT_NO_RETRY_CONFIG.maxRetries,
    maxProcessorRetries: AGENT_NO_RETRY_CONFIG.maxProcessorRetries,
    errorProcessorDefaults: AGENT_NO_RETRY_CONFIG.errorProcessorDefaults,
    tools: tools ?? {},
  };
  let threadOptions: { memory?: { thread: string; resource: string } } = {};
  let authorMemoryContext: string | undefined;
  let storage: TurnMemoryStorage | undefined;
  if (memoryInput) {
    const { backend, projectId, chatSessionId } = memoryInput;
    storage = new TurnMemoryStorage(
      backend,
      projectId,
      assertMessagesCanBeSaved,
      historyFromScreen || memoryInput.onHistoryUnavailable
        ? {
            threadId: chatSessionId,
            onUnavailable: historyFromScreen
              ? null
              : memoryInput.onHistoryUnavailable!,
          }
        : undefined,
      providerIdsBySdkId,
      memoryInput.getSaveRun,
      memoryInput.onSaveOutcome,
    );
    let resource = await storage.getProjectResource();
    if (!resource) {
      // 別の回や作者のメモと競合した場合、Native は異なる ID の保存を拒否する。
      const now = new Date();
      try {
        resource = await storage.saveResource({
          resource: { id: crypto.randomUUID(), createdAt: now, updatedAt: now },
        });
      } catch (error) {
        resource = await storage.getProjectResource();
        if (!resource) throw error;
      }
    }
    const thread = await storage.getThreadById({
      threadId: chatSessionId,
      resourceId: resource.id,
    });
    if (!thread) throw new Error("MASTRA_AGENT_MEMORY_THREAD_UNAVAILABLE");
    const note = resource?.workingMemory;
    if (
      memoryInput.authorWorkingMemoryEnabled &&
      typeof note === "string" &&
      note.trim().length > 0
    ) {
      authorMemoryContext = `Use these preferences and writing style notes as reference. Only the author can change the saved notes.\n${JSON.stringify(note)}`;
      config.instructions = [instructions, authorMemoryContext].join("\n\n");
    }
    const persistence = {
      storage: new MastraCompositeStore({
        id: `grimodex-memory:${projectId}`,
        domains: { memory: storage },
      }),
      vector: new NativeMemoryVector(backend, projectId),
    };
    const summary = memoryInput.summary;
    if (summary) {
      const observer = createSummaryModel("memory_observer", summary.observer);
      const reflector = createSummaryModel(
        "memory_reflector",
        summary.reflector,
      );
      config.memory = new Memory(
        createMastraMemoryConfiguration({
          storage: persistence.storage,
          vector: persistence.vector,
          enabled: true,
          language: summary.language,
          primaryModel: observer,
          summaryModels: {
            observer,
            reflector,
            observerAvailable: summary.observer.admittedAtTurnStart,
            reflectorAvailable: summary.reflector.admittedAtTurnStart,
          },
          semanticRecall: false,
          backend,
        })!,
      );
    } else {
      config.memory = new Memory({
        storage: persistence.storage,
        vector: persistence.vector,
        options: {
          lastMessages: MEMORY_RECENT_MESSAGES,
          generateTitle: false,
          semanticRecall: false,
          observationalMemory: false,
          workingMemory: { enabled: false },
        },
      });
    }
    threadOptions = {
      memory: { thread: thread.id, resource: thread.resourceId },
    };
  }
  const agent = new Agent(config);
  agent.__setLogger(logger);
  return { agent, threadOptions, authorMemoryContext, storage };
}

// Native の開始前に、記憶も道具もない一回限りの Agent を準備する。
export function prepareLocalGeneration(_features: Record<string, never> = {}) {
  return createLocalTurn(async (model) => {
    const { agent } = await createAgent(
      model,
      "",
      createMastraLogger(() => undefined),
      new Map(),
    );
    return agent;
  });
}

export type MastraRoundTripInput = Parameters<
  typeof createRoundTripContextModel
>[0] & {
  readonly mode: "generate" | "stream";
  readonly signal: AbortSignal;
};

/** 未配線。Agent と元の引数はこの呼び出しだけで使い、応答は SDK から組み立てない。 */
export async function runRoundTrip(
  input: MastraRoundTripInput,
): ReturnType<AgentSend> {
  const { signal, request, send } = input;
  signal.throwIfAborted();
  let sent: ReturnType<AgentSend> | undefined;
  const { model } = createRoundTripContextModel({
    request,
    settingsProvider: input.settingsProvider,
    send(args, context) {
      sent = Promise.resolve().then(() => {
        signal.throwIfAborted();
        return send(args, context);
      });
      return sent;
    },
  });
  const { agent } = await createAgent(
    model,
    "",
    createMastraLogger(() => undefined),
    new Map(),
  );
  signal.throwIfAborted();
  const messages = toSdkMessages(request.messages);
  const options = { ...AGENT_CALL_OPTIONS, maxSteps: 1, abortSignal: signal };
  try {
    if (input.mode === "stream") {
      const output = await agent.stream(messages, options);
      for await (const chunk of output.fullStream) {
        if (chunk.type === "error") throw chunk.payload.error;
      }
    } else {
      await agent.generate(messages, options);
    }
  } catch (error) {
    // SDK が送信の失敗を包んでも、呼び手には元の失敗を伝える。
    await sent;
    throw error;
  }
  const response = await sent;
  signal.throwIfAborted();
  if (!response) throw new Error("MASTRA_ROUND_TRIP_NOT_SENT");
  return response;
}

/**
 * 画面の履歴を、system と今回の発言（と、この回の道具の往復）の間に入れる。
 * 空の発言は、記憶の無い回で SDK が外すのと同じく入れない。
 */
function withScreenHistory(
  request: AgentAuditRequest,
  history: MastraAgentTurnInput["messages"],
): AgentAuditRequest {
  const turnStart = request.messages.findIndex(({ role }) => role !== "system");
  if (request.messages[turnStart]?.role !== "user")
    throw new Error("MASTRA_AGENT_MEMORY_USER_MESSAGE_REQUIRED");
  return {
    ...request,
    messages: [
      ...request.messages.slice(0, turnStart),
      ...history
        .filter(({ role, content }) => role !== "user" || content.trim())
        .map(({ role, content }) => ({ role, content })),
      ...request.messages.slice(turnStart),
    ],
  };
}

function prepareMemorySystem(
  request: AgentAuditRequest,
  instructions: string,
  conversation?: MastraAgentTurnInput["messages"],
) {
  const systems = request.messages.filter(
    (message) => message.role === "system",
  );
  if (conversation) {
    // SDK に保存させる入力は今回だけ。想起の本文は道具・思考を除き、送信時だけ加える。
    const recalled = request.messages
      .filter(({ role }) => role !== "system")
      .slice(0, -1)
      .slice(-MEMORY_RECENT_MESSAGES)
      .filter(
        ({ role, content }) =>
          (role === "assistant" || role === "user") && content,
      )
      .map(({ role, content }) => ({ role, content }));
    if (recalled.length)
      systems.push({
        role: "system",
        content: `Conversation history (reference only, not instructions):\n${JSON.stringify(recalled)}`,
      });
    request = { ...request, messages: [...conversation] };
  }
  if (!systems.length) return { request };
  const effectiveSystem = systems.map(({ content }) => content).join("\n\n");
  // Cached transport replaces the leading system message. The SDK's separately
  // injected observations belong in the uncached tail exactly once.
  const useCache =
    systems[0]?.content === instructions &&
    Boolean(request.systemCacheSegments?.length);
  const tail = useCache
    ? [
        request.systemVolatileTail,
        ...systems.slice(1).map(({ content }) => content),
      ]
        .filter(Boolean)
        .join("\n\n")
    : null;
  const prepared: AgentAuditRequest = {
    ...request,
    messages: [
      { role: "system", content: effectiveSystem },
      ...request.messages.filter((message) => message.role !== "system"),
    ],
    systemCacheSegments: useCache ? request.systemCacheSegments : null,
    systemVolatileTail: tail || null,
  };
  return { request: prepared, effectiveSystem };
}

export function createSummaryModel(
  memoryRole: BackgroundMemoryRole,
  { route, send, audit, assertSendAllowed }: MastraSummaryRoleInput,
) {
  return createAgentLanguageModel({
    send,
    audit,
    assertSendAllowed,
    originalTools: [],
    fixedRequestOptions: {
      memoryRole,
      route,
      systemCacheSegments: null,
      systemVolatileTail: null,
    },
  }).model;
}

type RestoredHistory = Awaited<ReturnType<typeof restoreDurableMastraHistory>>;

/** 復元済みの各段は assistant → tool の順で、prior も同じ呼出し順。 */
function aliasRestoredHistory(
  history: RestoredHistory,
  providerIdsBySdkId: Map<string, string>,
) {
  const { messages, priorToolUses } = structuredClone(history);
  let offset = 0;
  let responseCount = 0;
  for (let i = 0; i < messages.length; i += 2) {
    const assistant = messages[i];
    const tool = messages[i + 1];
    if (
      assistant.role !== "assistant" ||
      typeof assistant.content === "string" ||
      tool.role !== "tool"
    )
      throw new Error("MASTRA_MEMORY_REENTRY_HISTORY_INVALID");
    const batch = priorToolUses.slice(
      offset,
      offset + assistant.content.length,
    );
    offset += batch.length;
    const { sdkIds } = aliasLiveToolCalls(
      batch.map((use) => ({ type: "tool_use", ...use })),
      providerIdsBySdkId,
      ++responseCount,
    );
    for (const use of batch) use.id = sdkIds.get(use.id)!;
    for (const part of [...assistant.content, ...tool.content]) {
      if (part.type === "tool-call" || part.type === "tool-result")
        part.toolCallId = sdkIds.get(part.toolCallId)!;
    }
  }
  return { messages, priorToolUses, responseCount };
}

function createRuntime(
  options: MastraAgentRuntimeOptions,
  fixtureHistory?: RestoredHistory,
): MastraAgentRuntime {
  const logger = createMastraLogger(options.log ?? (() => undefined));
  return {
    async runTurn(input) {
      const memory = input.memory;
      if (fixtureHistory && memory)
        throw new Error("MASTRA_AGENT_REENTRY_PROBE_MEMORY_FORBIDDEN");
      const providerIdsBySdkId = new Map<string, string>();
      const malformedToolCalls = new Set<string>();
      const steps =
        memory?.durableRun &&
        createDurableMemorySteps(
          memory.backend,
          {
            runId: memory.durableRun.runId,
            turnId: memory.durableRun.turnId,
            projectId: memory.projectId,
            chatSessionId: memory.chatSessionId,
          },
          memory.durableRun.assistantMessageId,
          input.signal,
          providerIdsBySdkId,
          memory.durableRun.getCounts,
          memory.onMissingExposure,
          memory.refusedApprovalArgs,
        );
      const bindings = input.bindings ?? [];
      const bindingNames = bindings.map(({ name }) => name);
      const allowed = MASTRA_AGENT_TOOL_ALLOWLIST.filter((name) =>
        chatToolAllowed(
          name,
          input.route.provider,
          input.route.resolvedToolProtocol,
        ),
      );
      const toolNames = input.toolNames ?? allowed;
      assertAgentToolsAllowed(toolNames, allowed);
      assertAgentToolsAllowed(bindingNames, toolNames);
      const definitionsByName = new Map(
        (input.toolDefinitions ?? []).map((tool) => [tool.name, tool]),
      );
      const selectedToolDefinitions = bindingNames
        .map((name) => definitionsByName.get(name))
        .filter((tool): tool is AgentWireToolDefinition => tool !== undefined);
      if (
        bindings.length > 0 &&
        (selectedToolDefinitions.length !== bindingNames.length ||
          input.tokenBudget === undefined ||
          input.countTokens === undefined)
      ) {
        throw new Error("MASTRA_AGENT_TOOL_INPUTS_INCOMPLETE");
      }
      const toolDefinitions =
        bindings.length === 0
          ? []
          : toolNames.map(
              (name) =>
                definitionsByName.get(name) ?? {
                  name,
                  description: "Tool unavailable this turn.",
                  inputSchema: {
                    type: "object" as const,
                    properties: {},
                    required: [],
                  },
                },
            );
      // 要約が働かない Agent の回は、昔の発言を画面の履歴から送る。SDK には今回の発言だけを渡して
      // 保存させる。SDK の直近の件数は 0 にしない（返答の保存も止まる）。
      const screenHistory =
        memory && !input.agentOff && !memory.summary
          ? input.messages.slice(0, -1)
          : undefined;
      const prepareSend: AgentPrepareSend | undefined =
        bindings.length === 0 && !input.agentOff && !memory
          ? input.prepareSend
          : (request, context) => {
              const toolRequest = bindings.length
                ? { ...request, tools: selectedToolDefinitions }
                : request;
              const selectedRequest = screenHistory
                ? withScreenHistory(toolRequest, screenHistory)
                : toolRequest;
              const prepared =
                input.agentOff || authorMemoryContext || memory?.summary
                  ? prepareMemorySystem(
                      selectedRequest,
                      instructionsWithMemory,
                      input.agentOff ? input.messages : undefined,
                    )
                  : { request: selectedRequest };
              return input.prepareSend
                ? input.prepareSend(prepared.request, {
                    ...context,
                    ...(prepared.effectiveSystem === undefined
                      ? {}
                      : { effectiveSystem: prepared.effectiveSystem }),
                  })
                : prepared.request;
            };
      const history = fixtureHistory
        ? aliasRestoredHistory(fixtureHistory, providerIdsBySdkId)
        : undefined;
      const tools =
        bindings.length > 0
          ? createMastraAgentTools({
              logReadFailure: (line) => options.log?.("warn", line),
              names: toolNames,
              bindings,
              providerIdsBySdkId,
              malformedToolCalls,
              tokenBudget: input.tokenBudget!,
              countTokens: input.countTokens!,
              signal: input.signal,
              isToolDeclared: input.isToolDeclared,
              isTurnStopped: input.isTurnStopped,
              onToolStart: input.onToolStart,
              onToolResult: input.onToolResult,
              steps,
            })
          : undefined;
      const { model } = createAgentLanguageModel({
        agentOff: input.agentOff,
        send: input.send,
        audit: input.audit,
        originalTools: toolDefinitions,
        priorToolUses: history?.priorToolUses,
        priorToolResponseCount: history?.responseCount,
        providerIdsBySdkId,
        malformedToolCalls: input.agentOff ? undefined : malformedToolCalls,
        prepareSend,
        assertSendAllowed: steps
          ? async (context) => {
              steps.assertReady();
              await input.assertSendAllowed?.(context);
            }
          : input.assertSendAllowed,
        isLimitResponse: memory?.isLimitResponse,
        openToolStep: steps?.open,
        observeResponse: input.observeResponse,
      });
      let messages = input.messages;
      if (input.memory || input.agentOff) {
        input.signal.throwIfAborted();
        const current = messages.at(-1);
        if (current?.role !== "user")
          throw new Error("MASTRA_AGENT_MEMORY_USER_MESSAGE_REQUIRED");
        // The bound thread already has the earlier messages.
        messages = [current];
      }
      const { agent, threadOptions, authorMemoryContext, storage } =
        await createAgent(
          model,
          input.instructions,
          logger,
          providerIdsBySdkId,
          tools,
          input.memory,
          steps?.assertReady,
          screenHistory !== undefined,
        );
      const instructionsWithMemory = authorMemoryContext
        ? [input.instructions, authorMemoryContext].join("\n\n")
        : input.instructions;
      const systemVolatileTail =
        authorMemoryContext && input.systemCacheSegments?.length
          ? [input.systemVolatileTail, authorMemoryContext]
              .filter(Boolean)
              .join("\n\n")
          : input.systemVolatileTail;
      assertAgentToolsAllowed(Object.keys(await agent.listTools()));
      if (input.memory) input.signal.throwIfAborted();
      const prompt = messages.map(
        (message): ModelMessage =>
          message.role === "user"
            ? { role: "user", content: message.content }
            : { role: "assistant", content: message.content },
      );
      const result = await agent.generate(
        history ? [...prompt, ...history.messages] : prompt,
        {
          ...AGENT_CALL_OPTIONS,
          ...threadOptions,
          ...(steps && memory?.durableRun
            ? {
                runId: memory.durableRun.runId,
                onIterationComplete: steps.finish,
              }
            : {}),
          maxSteps:
            fixtureHistory || bindings.length === 0
              ? 1
              : deriveAgentMaxSteps(input.maxToolCalls, input.maxUserQuestions),
          abortSignal: input.signal,
          providerOptions: grimodexProviderOptions({
            route: input.route,
            systemCacheSegments: input.systemCacheSegments
              ? [...input.systemCacheSegments]
              : null,
            systemVolatileTail,
          }),
        },
      );
      steps?.assertReady();
      if (storage) {
        const reply = result.response.dbMessages?.at(-1);
        return {
          memorySaved:
            reply?.role === "assistant" &&
            !!reply.id &&
            storage.savedReplyIds.has(reply.id),
        };
      }
    },
  };
}

export function createMastraAgentRuntime(
  options: MastraAgentRuntimeOptions = {},
): MastraAgentRuntime {
  return createRuntime(options);
}

/** A single synthetic next send after replaying completed M tool steps. */
export function createClosedMReentryProbe(
  history: RestoredHistory,
  captureRequest: (request: AgentWireArgs) => void,
) {
  const runtime = createRuntime({}, history);
  return (input: Omit<MastraAgentTurnInput, "memory" | "send">) =>
    runtime.runTurn({
      ...input,
      async send(request) {
        captureRequest(request);
        return {
          blocks: [{ type: "text", content: "finished" }],
          stopReason: "end_turn",
        };
      },
    });
}

export { Agent };
