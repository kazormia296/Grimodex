import {
  afterEach,
  beforeAll,
  beforeEach,
  onTestFinished,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createElement } from "react";
import { toast } from "sonner";
import type { ChatStopCause } from "@/lib/activeTurnStopRegistry";
import i18next from "@/lib/i18n";
import { renderToStaticMarkup } from "react-dom/server";
import { ToolCallBlock } from "@/features/chat/components/ToolCallBlock";
import { ChatMessage } from "@/features/chat/components/ChatMessage";
import { useSettingsStore } from "@/features/settings/settingsStore";
import {
  MASTRA_AGENT_TURN_PROGRESS_EVENT,
  type NapiBackendLike,
} from "@/../electron/shared/ipcContract";
import * as contextBuilder from "@/features/chat/contextBuilder";
import * as bridge from "@/lib/tauri";
import * as engine from "./chatTurnMastraEngine";
import { holdAgentRows } from "./chatTurnUserRow";
import * as support from "./chatStoreSupport";
import * as reservations from "./chatAssistantRowReservation";
import * as runWiring from "./agentRunTurnWiring";
import { pendingCompletedTurnPersistence as pending } from "./pendingCompletedTurnPersistence";
import { useChatStore } from "@/features/chat/chatStore";
import * as chatApi from "@/features/chat/chatApi";
import * as cliApi from "@/features/chat/cliApi";
import * as codexAppApi from "@/features/chat/codexAppApi";
import { selectSummarizationCandidates } from "@/features/chat/conversationHistory";
import { useLicenseStore } from "@/features/license/store";
import * as legacy from "@/features/chat/agent/runAgentLoopLazy";
import * as snippets from "@/features/agent-writes/snippet";
import * as paths from "@/features/chat/relationPath/checkRelationPathForChat";
import { relationPathBlock } from "@/features/chat/relationPath/insertRelationPathBlock";
import { getAgentControlPrompts, getChatSystemPrompts } from "@/prompts/index";
import { useRelationPathAttachmentStore as attachments } from "@/features/chat/relationPath/relationPathAttachmentStore";
import * as planner from "@/features/chat/context/prepareTurn";
import { AGENT_TOOLS } from "@/features/chat/agent/toolDefinitions";
import { DEFAULT_AI_SETTINGS, useAiSettingsStore } from "@/features/chat/store";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import * as tree from "@/features/tree/api";
import { useProjectStore } from "@/features/project/projectStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { chatContextPreparationComposition } from "@/application/composition/chatContextPreparationComposition";
import { registerChatContextPreparation } from "./chatContextPreparation";
import { bindChatSendSources } from "@/features/chat/chatSendContext";
import * as capture from "@/features/timelapse/captureChat";
import type { MastraTurnExecutionContext } from "./chatTurnMastraEngine";
import { M4_READ_TOOL_NAMES } from "@/../electron/shared/agentReadToolDefinitions";
import { MASTRA_UI_TOOL_NAMES } from "@/../electron/shared/mastraUiToolDefinitions";
import { DEFAULT_MAX_USER_QUESTIONS } from "@/features/chat/agent/agentLoopDefaults";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { shouldAbortMastraTurn } from "./shouldAbortMastraTurn";
import { flushStrictQuiescence } from "@/application/lifecycle/quiescenceCoordinator";
import { createCloseQuiescenceController } from "@/application/lifecycle/closeQuiescenceController";
import {
  _resetQuiescenceLeasesForTests,
  acquireQuiescenceLease,
} from "@/application/lifecycle/quiescenceLease";
import { useChatStopConfirmStore } from "@/application/lifecycle/chatStopConfirm";
import { flushQuiescenceProviderStage } from "@/lib/quiescenceProviders";
import { getActiveTurnStopper } from "@/lib/activeTurnStopRegistry";
import type { MastraAgentTurnStartOutcome } from "@/lib/mastraAgentTurn";
import { parseMastraAgentTurnReplyTextPayload } from "@/../electron/shared/mastraAgentTurnReplyText";
import {
  MASTRA_AGENT_WRITE_TOOL_NAMES,
  parseMastraAgentTurnLoopResult,
  parseMastraAgentTurnStartRequest,
  parseMastraAgentTurnProgressPayload,
  type MastraAgentTurnAnswerRequest,
  type MastraAgentTurnQuestionPayload,
  type MastraAgentTurnLoopResult,
  type MastraAgentTurnProgressPayload,
  type MastraAgentTurnStartResult,
} from "@/../electron/shared/mastraAgentTurnWire";

const mastraMocks = vi.hoisted(() => ({
  start: vi.fn(),
  notifyEnabled: false,
  agentOffOpen: false,
  notify: vi.fn<typeof import("@/lib/agentRunNotifyApi").notifyAgentRun>(),
  cancel: vi.fn(),
  visibility: vi.fn(),
  registerQuestion: vi.fn(),
  listenQuestion: vi.fn(),
  answerQuestion: vi.fn(),
  listenProgress: vi.fn(),
  flushSceneWrites: vi.fn(),
  watchAuthority: vi.fn<(observe: () => void) => () => void>(
    () => () => undefined,
  ),
}));

vi.mock("./mastraAgentTurnProductGate", () => ({
  get MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN() {
    return mastraMocks.agentOffOpen;
  },
}));
vi.mock("./agentRunNotifyAvailability", () => ({
  get AGENT_RUN_NOTIFY_ENABLED() {
    return mastraMocks.notifyEnabled;
  },
}));
vi.mock("@/lib/agentRunNotifyApi", async (original) => ({
  ...(await original<typeof import("@/lib/agentRunNotifyApi")>()),
  notifyAgentRun: mastraMocks.notify,
}));
vi.mock("@/features/project/api", async (original) => ({
  ...(await original<typeof import("@/features/project/api")>()),
  getProject: async () => ({ id: "project-1", title: "test", language: "ja" }),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: async () => {},
}));
vi.mock("@/lib/mastraAgentTurn", () => ({
  startMastraAgentTurn: mastraMocks.start,
  cancelMastraAgentTurn: mastraMocks.cancel,
  updateMastraTurnVisibility: mastraMocks.visibility,
  listenMastraAgentTurnQuestion: mastraMocks.listenQuestion,
  answerMastraAgentTurnQuestion: mastraMocks.answerQuestion,
}));
vi.mock("./mastraAgentTurnResponder", () => ({
  registerMastraAgentTurnResponder: mastraMocks.registerQuestion,
  listenMastraAgentTurnProgress: mastraMocks.listenProgress,
}));
vi.mock("@/features/tree/pendingSceneWrites", async (original) => ({
  ...(await original<typeof import("@/features/tree/pendingSceneWrites")>()),
  awaitPendingSceneContentWrite: mastraMocks.flushSceneWrites,
}));
vi.mock("./shouldAbortMastraTurn", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./shouldAbortMastraTurn")>();
  return { shouldAbortMastraTurn: vi.fn(actual.shouldAbortMastraTurn) };
});
vi.mock("./mastraTurnAuthorityWatcher", () => ({
  watchMastraTurnAuthority: mastraMocks.watchAuthority,
}));
import {
  chatTurnMastraEngine,
  createMastraTurnAttempt as createMastraTurnAttemptWithDependencies,
  loadMastraTurnEngineDependencies,
} from "./chatTurnMastraEngine";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  _pendingAiAuditExecutionCountForTests,
  _resetPendingAiAuditExecutionsForTests,
} from "@/features/ai-audit/executionRegistry";

const eligibility = {
  provider: "openai",
  chatSessionId: "session-1",
  projectId: "project-1",
  projectLoaded: true,
  tools: ["search_codex"],
  mainToolNames: ["search_codex"],
  gateClosedObserved: false,
  pendingStart: false,
  hasAttachments: false,
  toolProtocol: "openai",
  publicWebSearch: false,
};

const admission = {
  turnId: "mastra-turn",
  provider: "openai",
  chatSessionId: "session-1",
  projectId: "project-1",
  projectLoaded: true,
  activeSceneId: "scene-1",
  tools: [],
  userMessage: {
    id: "user-1",
    sessionId: "session-1",
    role: "user" as const,
    content: "hello",
    metadata: null,
    createdAt: "",
  },
  toolProtocol: "openai",
  publicWebSearch: false,
  cancelBeforeTransport: () => false,
};

type EngineDependencies = Awaited<
  ReturnType<typeof loadMastraTurnEngineDependencies>
>;
let engineDependencies: EngineDependencies | undefined;

// Electron のグローバルな DOM 拡張を renderer の型に加えず、試験用の Main を使う。
const fixturePath = "@/../electron/main/mastraTurnOwner.stopWrite.testSupport";
const eventsPath = "@/../electron/main/events";
const registryPath = "@/../electron/main/mastraRunRegistry";
const profilePath = "@/../electron/main/profileEgress";
type RunKey = { senderId: number; operationId: string };
const {
  MASTRA_REGISTERED_TURN_FAILED,
  MASTRA_WRITE_REFUSED,
  MASTRA_WRITE_REFUSED_SUMMARY,
  registerMastraRun,
  rememberMastraClose,
  watchReturnedMastraRun,
  forgetMastraRun,
}: {
  MASTRA_REGISTERED_TURN_FAILED: string;
  MASTRA_WRITE_REFUSED: string;
  MASTRA_WRITE_REFUSED_SUMMARY: string;
  registerMastraRun(key: RunKey): void;
  rememberMastraClose(
    key: RunKey & { projectId: string; chatSessionId: string },
    close: {
      forcedCause: "sender-gone";
      quitting: false;
      reason: "provider_error";
    },
  ): void;
  watchReturnedMastraRun(
    key: RunKey & { projectId: string; chatSessionId: string },
    context: MainFixture["context"],
    gone: () => void,
  ): void;
  forgetMastraRun(key: RunKey): void;
} = await import(registryPath);
const { D2A_EGRESS_DENIED_MARKER }: Record<string, string> = await import(
  profilePath
);
interface MainFixture {
  context: { sender: { id: number } };
  start(): Promise<MastraAgentTurnStartResult>;
  stop(): boolean;
  question: Promise<MastraAgentTurnQuestionPayload>;
  owner: {
    answer(
      context: MainFixture["context"],
      answer: MastraAgentTurnAnswerRequest,
    ): Promise<unknown>;
  };
  sends(): number;
  backend: Pick<NapiBackendLike, "sendAgentMessage">;
  writer: ReturnType<typeof vi.fn<() => Promise<string>>>;
}
const {
  fixture,
  writes,
}: {
  fixture(
    calls: unknown[],
    text?: string,
    options?: {
      runRecording?: unknown;
      sendQuestion?: (
        sender: unknown,
        question: MastraAgentTurnQuestionPayload,
      ) => boolean;
    },
    backend?: { agentSnippetCreate?: () => Promise<string> },
  ): MainFixture;
  writes: unknown[];
} = await import(fixturePath);
const events: {
  sendMainEventToWindow(id: number, channel: string, payload: unknown): boolean;
} = await import(eventsPath);
// Main の通信検査を有効にする前に renderer のローカル WASM を初期化する。
await contextBuilder.ensureTokenizer();

beforeAll(async () => {
  engineDependencies = await loadMastraTurnEngineDependencies();
});

function createMastraTurnAttempt(input: typeof admission, runtime: unknown) {
  if (!engineDependencies)
    throw new Error("Mastra engine dependencies not loaded");
  return createMastraTurnAttemptWithDependencies(
    input,
    runtime as never,
    engineDependencies,
    {
      debugLog,
      errorDetail,
      defaultMaxUserQuestions: DEFAULT_MAX_USER_QUESTIONS,
    },
  );
}

function executionContext(): MastraTurnExecutionContext {
  return {
    turnId: admission.turnId,
    chatSessionId: admission.chatSessionId,
    projectId: admission.projectId,
    projectLoaded: admission.projectLoaded,
    currentSceneId: "scene-1",
    questionSceneId: "scene-1",
    chatMessageId: "assistant-1",
    updateAssistant: vi.fn(),
    userMessageId: admission.userMessage.id,
    assistantMessage: {
      id: "assistant-1",
      sessionId: "session-1",
      role: "assistant",
      content: "",
      metadata: null,
      createdAt: "",
    },
    messages: [],
    route: {
      provider: "openai",
      model: "gpt-test",
      resolvedEndpointId: null,
      endpointId: null,
      apiVariant: "openai",
      resolvedOllamaEndpoint: null,
      toolProtocol: "openai",
      outputBudget: { requestMaxOutputTokens: 32 },
      wireOutputTokens: 32,
      thinking: {},
    } as never,
    systemCacheSegments: null,
    systemVolatileTail: null,
    fullyInjectedIds: [],
    tokenBudget: 100,
    maxToolCalls: 10,
    contextWindow: 1000,
    language: "en",
    callLimitMessage: "limit",
    tokenBudgetMessage: "budget",
    userQuestionLimitMessage: "questions",
    fallbackSystem: "system",
    researchInstructions: "research instructions",
    researchLimit: "research limit",
    recordResearchUsage: vi.fn(),
    tools: [],
    set: vi.fn() as never,
    userQuestionRuntime: {} as never,
    dismissNote: "dismiss",
    assertAuthority: vi.fn(),
    signal: new AbortController().signal,
    checkRunningAuthority: vi.fn(),
    subscribeChat: vi.fn(() => vi.fn()),
    isSessionVisible: () => true,
    bindingIsCurrent: () => true,
    routeAuthorityKey: null,
    isCurrentTurn: () => true,
    isAborted: () => false,
    onSendAccepted: vi.fn(),
    onResponseText: vi.fn(),
    updateContextUsage: vi.fn(),
    cancelBeforeTransport: admission.cancelBeforeTransport,
    onLegacyFallback: vi.fn(),
    transitionAgentRunning: vi.fn(),
  };
}

describe("Mastra renderer turn admission", () => {
  it.each([
    ["anthropic", true],
    ["openai", true],
    ["openrouter", true],
    ["ollama", false],
    ["openai-compatible", false],
    ["sakana", false],
    ["ai-novelist", false],
  ] as const)("%s の Agent 受付と対象外の組合せ", (provider, base) => {
    const input = {
      ...eligibility,
      provider,
      apiVariant: provider === "ai-novelist" ? "v1" : null,
      resolvedEndpointId: provider === "openai-compatible" ? "local" : null,
      toolProtocol: "native",
    };
    const { shouldUse } = chatTurnMastraEngine;
    expect(shouldUse(input)).toBe(true);
    expect(shouldUse({ ...input, toolProtocol: "hermes" })).toBe(false);
    expect(shouldUse({ ...input, toolProtocol: undefined })).toBe(base);
    expect(shouldUse({ ...input, agentOff: true, tools: [] })).toBe(base);
  });

  it("門が開いても Agent オフと native 専用の提供元では Hermes を断る", () => {
    mastraMocks.agentOffOpen = true;
    onTestFinished(() => {
      mastraMocks.agentOffOpen = false;
    });
    const input = { ...eligibility, toolProtocol: "hermes" };
    const { shouldUse } = chatTurnMastraEngine;
    expect(shouldUse({ ...input, agentOff: true, tools: [] })).toBe(false);
    expect(shouldUse({ ...input, provider: "ollama" })).toBe(false);
    expect(shouldUse({ ...input, gateClosedObserved: true })).toBe(false);
  });

  it("門が閉じた後は指定先だけある openai-compatible も従来経路へ回す", () => {
    expect(
      chatTurnMastraEngine.shouldUse({
        ...eligibility,
        provider: "openai-compatible",
        toolProtocol: "native",
        resolvedEndpointId: null,
        endpointId: "x",
        gateClosedObserved: true,
      }),
    ).toBe(false);
  });

  it.each([null, "legacy", "v2"])(
    "AI のべりすとは native でも v1 以外（%s）を断る",
    (apiVariant) => {
      expect(
        chatTurnMastraEngine.shouldUse({
          ...eligibility,
          provider: "ai-novelist",
          toolProtocol: "native",
          apiVariant,
        }),
      ).toBe(false);
    },
  );

  it.each([
    ["provider", { provider: "cli" }],
    ["persisted session", { chatSessionId: null }],
    [
      "unpublished default project",
      { projectId: "default-project", projectLoaded: false },
    ],
    ["closed gate", { gateClosedObserved: true }],
    ["pending start", { pendingStart: true }],
    ["attachments", { hasAttachments: true }],
    ["Hermes", { toolProtocol: "hermes" }],
    ["public search", { publicWebSearch: true }],
    ["tool outside Main", { tools: ["unhandled_tool"] }],
  ])("refuses an ineligible %s turn", (_reason, override) => {
    expect(
      chatTurnMastraEngine.shouldUse({ ...eligibility, ...override }),
    ).toBe(false);
  });

  it("admits the published default project and other IDs regardless of publication", () => {
    expect(
      chatTurnMastraEngine.shouldUse({
        ...eligibility,
        projectId: "default-project",
      }),
    ).toBe(true);
    expect(
      chatTurnMastraEngine.shouldUse({ ...eligibility, projectLoaded: false }),
    ).toBe(true);
  });

  it("admits run_research as a main tool", () => {
    expect(chatTurnMastraEngine.mainToolNames).toContain("run_research");
    expect(
      chatTurnMastraEngine.shouldUse({
        ...eligibility,
        mainToolNames: chatTurnMastraEngine.mainToolNames,
        tools: ["run_research"],
      }),
    ).toBe(true);
  });

  it("admits an eligible tool subset", () => {
    expect(chatTurnMastraEngine.shouldUse(eligibility)).toBe(true);
  });

  it("keeps its deferred tool allowlist aligned with the shared definitions", () => {
    expect(chatTurnMastraEngine.mainToolNames).toEqual([
      ...M4_READ_TOOL_NAMES,
      ...MASTRA_UI_TOOL_NAMES,
      "run_research",
    ]);
  });

  it.each(MASTRA_AGENT_WRITE_TOOL_NAMES)(
    "門が閉じていると読取に %s を加えた回は旧経路に残す",
    (name) => {
      expect(
        chatTurnMastraEngine.shouldUse({
          ...eligibility,
          mainToolNames: chatTurnMastraEngine.mainToolNames,
          tools: [...eligibility.tools, name],
        }),
      ).toBe(false);
    },
  );

  it("uses the captured persisted session after session creation", () => {
    expect(
      chatTurnMastraEngine.shouldUse({
        ...eligibility,
        chatSessionId: "session-created-for-this-send",
      }),
    ).toBe(true);
  });

  it("derives attachment eligibility from legacy message metadata", () => {
    expect(
      chatTurnMastraEngine.hasAttachments({
        id: "m1",
        sessionId: "s1",
        role: "user",
        content: "hello",
        metadata: null,
        createdAt: "",
      }),
    ).toBe(false);
    expect(
      chatTurnMastraEngine.hasAttachments({
        id: "m2",
        sessionId: "s1",
        role: "user",
        content: "hello",
        metadata: JSON.stringify({ attachments: [{ name: "draft.pdf" }] }),
        createdAt: "",
      }),
    ).toBe(true);
  });

  it("keeps only structurally valid setting proposals from the wire", () => {
    expect(
      chatTurnMastraEngine.toSettingProposal({
        id: "p1",
        key: "editor.fontSize",
        value: "18",
      }),
    ).toEqual({
      id: "p1",
      key: "editor.fontSize",
      value: "18",
    });
    expect(
      chatTurnMastraEngine.toSettingProposal({
        id: "p1",
        key: "editor.fontSize",
      }),
    ).toBeUndefined();
  });
});

describe("Mastra captured-turn cancellation", () => {
  const valid = {
    explicitlyAborted: false,
    isCurrentTurn: true,
    workspaceIsCurrent: true,
    projectIsCurrent: true,
    chatPolicyAllows: true,
    licenseAllows: true,
    quiescenceAllowsMutation: true,
  };

  it("continues through view, scene, and route movement while authority remains", () => {
    expect(shouldAbortMastraTurn(valid)).toBe(false);
  });

  it.each([
    ["Stop", { explicitlyAborted: true }],
    ["current turn", { isCurrentTurn: false }],
    ["workspace", { workspaceIsCurrent: false }],
    ["project", { projectIsCurrent: false }],
    ["chat policy", { chatPolicyAllows: false }],
    ["license", { licenseAllows: false }],
    ["quiescence", { quiescenceAllowsMutation: false }],
  ])("stops when %s authority is lost", (_reason, override) => {
    expect(shouldAbortMastraTurn({ ...valid, ...override })).toBe(true);
  });
});

describe("Mastra turn wiring", () => {
  const source = [
    "chatTurnStoreActions.ts",
    "chatTurnRuntime.ts",
    "chatTurnMastraEngine.ts",
  ]
    .map((file) => readFileSync(resolve(__dirname, file), "utf8"))
    .join("\n");

  it("checks eligibility only after the persisted session is established", () => {
    expect(
      source.indexOf("let sessionIdForPersist = activeSessionId;"),
    ).toBeGreaterThan(-1);
    expect(
      source.indexOf("let sessionIdForPersist = activeSessionId;"),
    ).toBeLessThan(source.indexOf("turnRuntime.tryMastraTurn({"));
  });

  it("Mastra の試行がない回だけ従来の Agent 経路に入れる", () => {
    expect(source).toMatch(/if \(useAgentPath\) \{/);
    expect(source).toMatch(
      /if \(mastraResult\?\.kind === "completed"\)[\s\S]*?else \{[\s\S]*?runAgentLoop\(/,
    );
    expect(source).toMatch(
      /if \(useAgentPath && !mastraAttempted && !enterLegacy\(\)\) return;/,
    );
    expect(source.match(/runAgentLoop\(\{/g)).toHaveLength(1);
    expect(
      chatTurnMastraEngine.shouldUse({
        ...eligibility,
        gateClosedObserved: true,
      }),
    ).toBe(false);
  });

  it("loads the engine through one lazy renderer loader", () => {
    expect(source.match(/\bawait import\s*\(/g)).toHaveLength(1);
  });

  it("keeps the start request bound to the captured session and invokes start only after admission", () => {
    expect(source).toMatch(
      /createMastraTurnAttempt\([\s\S]*?startMastraAgentTurn\(\s*request,/,
    );
    expect(source).toMatch(
      /chatSessionId: context.chatSessionId,[\s\S]*?projectId: context.projectId/,
    );
  });

  it("registers and releases response handlers even when the turn exits through finally", () => {
    expect(source).toMatch(
      /registerMastraAgentTurnResponder\([\s\S]*?listenMastraAgentTurnProgress\(/,
    );
    expect(source).toMatch(/finally \{\s*release\(\);/);
  });

  it("closes every audit reservation through complete or abandon, never persistence failure", () => {
    expect(source).not.toContain("failPendingAiAuditPersistence(sendTurnId");
    expect(
      source.match(/completePendingAiAuditExecution\(input\.turnId\)/g),
    ).toHaveLength(5);
    expect(
      source.match(/abandonPendingAiAuditExecution\(input\.turnId\)/g),
    ).toHaveLength(2);
    expect(source).toMatch(
      /if \(startInvoked\) \{[\s\S]*?completePendingAiAuditExecution\(input\.turnId\)[\s\S]*?\} else \{[\s\S]*?abandonPendingAiAuditExecution\(input\.turnId\)/,
    );
  });

  it("上限で待っている自動開始を止めると再送も未受理の回の取消しも行わない", async () => {
    const controller = new AbortController();
    mastraMocks.start.mockReset().mockImplementation(async (_, dispatch) => {
      expect(dispatch()).toBe(true);
      return { kind: "refused", reason: "capacity" };
    });
    mastraMocks.cancel.mockClear();
    mastraMocks.registerQuestion.mockResolvedValue(vi.fn());
    mastraMocks.listenProgress.mockResolvedValue(vi.fn());
    mastraMocks.flushSceneWrites.mockResolvedValue(undefined);
    const releaseMastraTurn = vi.fn();
    const attempt = createMastraTurnAttempt(admission, {
      claimMastraTurn: () => true,
      hasActiveMastraTurn: () => false,
      releaseMastraTurn,
    })!;
    await attempt.preflight;
    const context = executionContext();
    const running = attempt.run({
      ...context,
      signal: controller.signal,
      automatic: true,
    });
    try {
      await vi.waitFor(() => expect(mastraMocks.start).toHaveBeenCalledOnce());
    } finally {
      controller.abort();
    }
    await expect(running).resolves.toEqual({ kind: "cancelled" });
    expect(mastraMocks.start).toHaveBeenCalledOnce();
    expect(mastraMocks.cancel).not.toHaveBeenCalled();
    expect(context.onLegacyFallback).not.toHaveBeenCalled();
    expect(releaseMastraTurn).toHaveBeenCalledOnce();
    expect(_pendingAiAuditExecutionCountForTests()).toBe(0);
  });

  it.each(["capacity", "busy"])(
    "%s の後の自動開始は宛先を変えずに待つ",
    async (reason) => {
      mastraMocks.start
        .mockReset()
        .mockResolvedValueOnce({ kind: "refused", reason })
        .mockResolvedValueOnce({ kind: "completed", response: { blocks: [] } });
      mastraMocks.registerQuestion.mockResolvedValue(vi.fn());
      mastraMocks.listenProgress.mockResolvedValue(vi.fn());
      mastraMocks.flushSceneWrites.mockResolvedValue(undefined);
      const attempt = createMastraTurnAttempt(admission, {
        claimMastraTurn: () => true,
        hasActiveMastraTurn: () => false,
        releaseMastraTurn: vi.fn(),
      })!;
      await attempt.preflight;
      const context = executionContext();
      await expect(
        attempt.run({ ...context, automatic: true }),
      ).resolves.toMatchObject({ kind: "completed" });
      expect(mastraMocks.start).toHaveBeenCalledTimes(2);
      expect(mastraMocks.start.mock.calls[1]![0]).toEqual(
        mastraMocks.start.mock.calls[0]![0],
      );
      expect(
        mastraMocks.start.mock.calls.map(([request]) => request.sessionVisible),
      ).toEqual([true, true]);
      expect(context.onLegacyFallback).not.toHaveBeenCalled();
      expect(context.assertAuthority).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    [
      "開始と終了が 1 組で、終了が重ねて届く",
      ["started", "finished", "finished"],
      [1],
    ],
    [
      "開始と終了が 2 組、先に 2 件の開始",
      ["started", "started", "finished", "finished"],
      [1, 2],
    ],
    [
      "開始と終了が 2 組、交互",
      ["started", "finished", "started", "finished"],
      [1, 2],
    ],
  ] as const)(
    "調べ役の使用量は、開始と終了の組ごとに 1 回ずつ、表示中でなくても記録する（%s）",
    async (_, phases, recordedTokensIn) => {
      const usage = {
        totalTokens: 8,
        tokensIn: 5,
        tokensOut: 3,
        cost: 0.01,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        estimatedInputTokens: 5,
        normalizedActualInputTokens: 5,
        deltaInputTokens: 0,
        requestCount: 1,
      };
      mastraMocks.start.mockReset().mockImplementation(async () => {
        const listener = mastraMocks.listenProgress.mock.lastCall?.[1];
        expect(listener).toBeDefined();
        // 終了の件ごとに違う使用量を届け、どの件が記録されたかを値で確かめる。
        let finishes = 0;
        for (const phase of phases) {
          if (phase === "finished") finishes += 1;
          listener!({
            turnId: admission.turnId,
            event: {
              kind: "research",
              phase,
              totalCalls: 0,
              maxCalls: 3,
              ...(phase === "finished" && {
                usage: { ...usage, tokensIn: finishes },
              }),
            },
          } as never);
        }
        return { kind: "completed", response: { blocks: [] } };
      });
      mastraMocks.registerQuestion.mockResolvedValue(vi.fn());
      mastraMocks.listenProgress.mockResolvedValue(vi.fn());
      mastraMocks.flushSceneWrites.mockResolvedValue(undefined);
      const attempt = createMastraTurnAttempt(admission, {
        claimMastraTurn: () => true,
        hasActiveMastraTurn: () => false,
        releaseMastraTurn: vi.fn(),
      })!;
      await attempt.preflight;
      const context = executionContext();
      context.isCurrentTurn = () => false;
      context.isAborted = () => true;
      await attempt.run(context);
      expect(
        vi
          .mocked(context.recordResearchUsage!)
          .mock.calls.map(([recorded]) => recorded.tokensIn),
      ).toEqual(recordedTokensIn);
      expect(context.set).not.toHaveBeenCalled();
    },
  );

  it("adds research instructions only when the request includes run_research", async () => {
    mastraMocks.start.mockReset().mockResolvedValue({
      kind: "completed",
      response: { blocks: [] },
    });
    mastraMocks.registerQuestion.mockResolvedValue(vi.fn());
    mastraMocks.listenProgress.mockResolvedValue(vi.fn());
    mastraMocks.flushSceneWrites.mockResolvedValue(undefined);
    const attempt = createMastraTurnAttempt(admission, {
      claimMastraTurn: () => true,
      hasActiveMastraTurn: () => false,
      releaseMastraTurn: vi.fn(),
    })!;
    await attempt.preflight;
    const context = executionContext();
    await attempt.run({ ...context, tools: [{ name: "run_research" }] });
    expect(mastraMocks.start.mock.calls[0]![0].loop.research).toEqual({
      instructions: "research instructions",
      limitMessage: "research limit",
    });

    mastraMocks.start.mockClear();
    const withoutResearch = createMastraTurnAttempt(admission, {
      claimMastraTurn: () => true,
      hasActiveMastraTurn: () => false,
      releaseMastraTurn: vi.fn(),
    })!;
    await withoutResearch.preflight;
    await withoutResearch.run(executionContext());
    expect(mastraMocks.start.mock.calls[0]![0].loop).not.toHaveProperty(
      "research",
    );
  });

  it.each([
    ["length", true, true],
    ["content_filter", false, false],
    ["max_tokens", true, true],
    ["end_turn", false, false],
    [undefined, false, false],
  ] as const)(
    "maps stop reason %s and closes its audit reservation",
    async (stopReason, outputTruncated, outputTruncatedForContinuation) => {
      _resetPendingAiAuditExecutionsForTests();
      mastraMocks.start.mockReset().mockResolvedValue({
        kind: "completed",
        response: {
          blocks: [{ type: "text", content: "answer" }],
          stopReason,
        },
      });
      mastraMocks.registerQuestion.mockReset().mockResolvedValue(vi.fn());
      mastraMocks.listenProgress.mockReset().mockResolvedValue(vi.fn());
      mastraMocks.flushSceneWrites.mockReset().mockResolvedValue(undefined);
      const runtime = {
        claimMastraTurn: vi.fn(() => true),
        hasActiveMastraTurn: vi.fn(() => false),
        releaseMastraTurn: vi.fn(),
        setStreamCleanup: vi.fn(),
        clearStreamCleanupIf: vi.fn(),
      };
      const attempt = createMastraTurnAttempt(admission, runtime as never)!;
      await attempt.preflight;
      await expect(attempt.run(executionContext())).resolves.toMatchObject({
        kind: "completed",
        result: { finalText: "answer", outputTruncated },
        outputTruncatedForContinuation,
      });
      expect(_pendingAiAuditExecutionCountForTests()).toBe(0);
    },
  );
});

function emitProgress(
  sequence: number,
  event: MastraAgentTurnProgressPayload["event"],
) {
  const payload = {
    turnId: "00000000-0000-4000-8000-000000000001",
    sequence,
    event,
  };
  const wire = parseMastraAgentTurnProgressPayload(payload);
  const parsed = wire.ok ? wire : parseMastraAgentTurnReplyTextPayload(payload);
  if (!parsed.ok) throw new Error(parsed.issue);
  mastraMocks.listenProgress.mock.lastCall![1](parsed.value);
}

function reply(text: string, sequence = 2) {
  emitProgress(sequence, { kind: "response-text", text });
}

describe("Mastra の道具だけの返答の保存", () => {
  const session = {
    id: admission.chatSessionId,
    projectId: admission.projectId,
    nodeId: admission.activeSceneId,
    codexAnchorId: null,
    snippetAnchorId: null,
    title: "test",
    titleManual: 1,
    model: "gpt-4o",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const tool = {
    name: "run_app_command",
    params: { command: "focusCodex" },
    resultSummary: "ok",
    tokensUsed: 1,
    undoId: "undo-1",
  };
  const loop = {
    finalText: "",
    toolCallRecords: [tool],
    finalThinkingBlocks: [],
    citations: [],
    stoppedReason: "completed" as const,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
    useTreeStore.setState({ projectId: session.projectId });
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "openai",
        model: session.model,
      },
    });
    useChatStore.setState({
      activeSceneId: session.nodeId,
      activeProjectId: session.projectId,
      activeSessionId: session.id,
      sessions: [session],
      messages: [],
      agentMode: true,
      ragEnabled: false,
      sessionAgentToolsSnapshot: AGENT_TOOLS.filter(
        ({ name }) => name === tool.name,
      ),
      refreshContextLayers: async () => null,
    });
    vi.spyOn(chatApi, "getSessionForProject").mockResolvedValue(session);
    vi.spyOn(chatApi, "listSummaries").mockResolvedValue([]);
    vi.spyOn(chatApi, "deleteMessage").mockResolvedValue(undefined);
    vi.spyOn(chatApi, "addMessage").mockImplementation(
      async (sessionId, role, content, extra) => ({
        sessionId,
        role,
        content,
        id: extra?.id ?? "",
        createdAt: extra?.createdAt ?? session.createdAt,
        metadata: extra?.metadata,
      }),
    );
    vi.spyOn(capture, "reserveChatMessageAdds");
    vi.spyOn(legacy, "runAgentLoop").mockResolvedValue({
      ...loop,
      cost: null,
      tokensIn: null,
      tokensOut: null,
      outputTruncated: false,
    });
    mastraMocks.registerQuestion.mockResolvedValue(vi.fn());
    mastraMocks.listenProgress.mockResolvedValue(vi.fn());
    mastraMocks.flushSceneWrites.mockResolvedValue(undefined);
    mastraMocks.cancel.mockResolvedValue({ kind: "ok", found: true });
    mastraMocks.visibility.mockResolvedValue({ kind: "ok", found: true });
    respond();
    return registerChatContextPreparation(chatContextPreparationComposition);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["仮の値の後に別の作品が確定", null, "project-b", true, false],
    ["仮の値の後に既定の作品が確定", null, "default-project", true, false],
    ["別の作品だけが確定", "project-b", "project-b", true, false],
    ["作業場の切替中", "default-project", "default-project", false, false],
    ["確定後に公開先が変更", "default-project", "project-b", true, true],
  ] as const)(
    "%s：preflight の作品と印を一緒に固定する",
    async (_, initial, next, bound, projectLoaded) => {
      const projectId = "default-project";
      const projectSession = { ...session, projectId };
      useChatStore.setState({
        activeProjectId: projectId,
        sessions: [projectSession],
      });
      useTreeStore.setState({ projectId });
      if (!bound) setCurrentWorkspaceIdentity(null);
      const { projectPublication } = useProjectStore.getState();
      onTestFinished(() => useProjectStore.setState({ projectPublication }));
      useProjectStore.setState({
        projectPublication: { projectId: initial, revision: 1 },
      });
      vi.mocked(chatApi.getSessionForProject).mockImplementationOnce(
        async () => {
          useProjectStore.setState({
            projectPublication: { projectId: next, revision: 2 },
          });
          return projectSession;
        },
      );
      const attempt = vi.spyOn(engine, "createMastraTurnAttempt");
      await useChatStore.getState().sendMessage("test");
      expect(attempt.mock.calls[0]?.[0]).toMatchObject({
        projectId,
        projectLoaded,
      });
      if (projectLoaded) {
        expect(mastraMocks.start.mock.calls[0]?.[0]).toMatchObject({
          projectId,
          projectLoaded,
        });
      } else {
        expect(mastraMocks.start).not.toHaveBeenCalled();
      }
    },
  );

  // Main の応答と受理通知は、本番の型と wire の検証を通る形にする。
  function respond(
    overrides: Partial<MastraAgentTurnLoopResult> = {},
    afterAccepted?: () => MastraAgentTurnStartOutcome | void,
    memorySaved?: boolean,
  ) {
    const loopResult: MastraAgentTurnLoopResult = {
      ...loop,
      usage: { totalTokens: 1, tokensIn: null, tokensOut: null, cost: null },
      ...overrides,
    };
    expect(parseMastraAgentTurnLoopResult(loopResult)).not.toBeNull();
    mastraMocks.start.mockImplementation((_, dispatch) => {
      expect(dispatch()).toBe(true);
      const accepted = {
        turnId: "00000000-0000-4000-8000-000000000001",
        sequence: 1,
        event: {
          kind: "send-accepted",
          sendIndex: 1,
          usage: {
            contextTokens: 1,
            toolTokens: 0,
            envelopeTokens: 0,
            safetyMarginTokens: 0,
            inputTokens: 1,
            outputReservedTokens: 0,
            reservedTotalTokens: 1,
            contextWindow: 8192,
            remainingTokens: 8191,
            overflowTokens: 0,
          },
          cacheDowngradeReason: null,
        },
      } satisfies MastraAgentTurnProgressPayload;
      expect(parseMastraAgentTurnProgressPayload(accepted)).toMatchObject({
        ok: true,
      });
      mastraMocks.listenProgress.mock.lastCall![1](accepted);
      const outcome = afterAccepted?.();
      if (outcome) return outcome;
      if (!afterAccepted && loopResult.stoppedReason === "aborted")
        useChatStore.getState().stopGeneration();
      return {
        kind: "completed",
        turnId: accepted.turnId,
        executionId: "00000000-0000-4000-8000-000000000002",
        response: { blocks: [] },
        loopResult,
        ...(memorySaved === undefined ? {} : { memorySaved }),
      } satisfies MastraAgentTurnStartOutcome;
    });
  }

  it.each(["回答", "別会話の取消し", "期限切れ", "別会話で期限切れ"])(
    "Mastra の質問を起点の会話だけで解決する（%s）",
    async (action) => {
      const { registerMastraAgentTurnResponder } = await vi.importActual<
        typeof import("./mastraAgentTurnResponder")
      >("./mastraAgentTurnResponder");
      const main = fixture([
        {
          id: "ask",
          name: "ask_user",
          input: { questions: [{ question: "質問", kind: "text" }] },
        },
      ]);
      const other = { ...session, id: "other" };
      vi.mocked(chatApi.getSessionForProject).mockImplementation(async (id) =>
        id === session.id ? session : other,
      );
      vi.spyOn(chatApi, "listMessages").mockResolvedValue([]);
      useChatStore.setState({
        sessions: [session, other],
        sessionAgentToolsSnapshot: AGENT_TOOLS.filter(
          ({ name }) => name === "ask_user",
        ),
      });
      const unlisten = vi.fn();
      mastraMocks.registerQuestion.mockImplementationOnce(
        registerMastraAgentTurnResponder,
      );
      mastraMocks.listenQuestion.mockResolvedValueOnce(unlisten);
      mastraMocks.answerQuestion.mockImplementation((answer) =>
        main.owner.answer(main.context, answer),
      );
      const chat = useChatStore.getState;
      const waiting = () => chat().pendingUserQuestionBySession.has(session.id);
      const expires = action.endsWith("期限切れ");
      if (expires)
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const pendingAtStop: boolean[] = [];
      const sending = sendThroughMain(main, (progress) => {
        if (progress.event.kind === "stopped") pendingAtStop.push(waiting());
      });
      try {
        const question = await Promise.race([
          main.question,
          sending.then((outcome) => {
            throw new Error(`質問を待たずに終了: ${outcome.kind}`);
          }),
        ]);
        const [turnId, , { runtime, set }] = mastraMocks.registerQuestion.mock
          .lastCall! as Parameters<typeof registerMastraAgentTurnResponder>;
        // Main の fixture は独自の回 ID を使う。境界で表示側の ID に合わせる。
        mastraMocks.listenQuestion.mock.lastCall![0]({ ...question, turnId });
        await vi.waitFor(() => expect(waiting()).toBe(true));
        expect(chat().isStreaming).toBe(true);
        const rows = chat().messages;
        expect(rows.map(({ role }) => role)).toEqual(["user", "assistant"]);
        if (action !== "期限切れ") {
          await chat().selectSession(other.id);
          expect(chat().activeSessionId).toBe(other.id);
          expect(chat().messages).toEqual([]);
          expect(waiting()).toBe(true);
        }
        if (expires) {
          await vi.advanceTimersByTimeAsync(question.deadlineAt - Date.now());
          expect(waiting()).toBe(false);
          await expect(sending).resolves.toMatchObject({
            loopResult: { stoppedReason: "aborted" },
          });
          expect(pendingAtStop).toEqual([false]);
          expect(main.sends()).toBe(1);
          expect(mastraMocks.answerQuestion).not.toHaveBeenCalled();
          if (action === "別会話で期限切れ")
            expect(chat().messages).toEqual([]);
        } else {
          const resolveOther = vi.fn();
          runtime.register(
            {
              ...chat().pendingUserQuestionBySession.get(session.id)!,
              sessionId: other.id,
              toolCallId: "other-ask",
            },
            resolveOther,
            set,
          );
          if (action === "別会話の取消し") {
            chat()._cancelPendingUserQuestion(other.id);
            expect(resolveOther).toHaveBeenCalledOnce();
            expect(mastraMocks.cancel).not.toHaveBeenCalled();
          }
          await chat().selectSession(session.id);
          expect(chat().isStreaming).toBe(true);
          expect(chat().messages).toEqual(rows);
          expect(waiting()).toBe(true);
          const answer = {
            answers: [{ questionIndex: 0, question: "質問", text: "回答" }],
          };
          chat().resolveUserQuestion(answer);
          await expect(sending).resolves.toMatchObject({
            loopResult: { stoppedReason: "completed" },
          });
          expect(main.sends()).toBe(2);
          expect(mastraMocks.answerQuestion).toHaveBeenCalledWith(
            expect.objectContaining({
              result: expect.objectContaining({ content: answer }),
            }),
          );
          expect(
            vi
              .mocked(chatApi.addMessage)
              .mock.calls.map((args) => args.slice(0, 3)),
          ).toEqual([
            [session.id, "user", "first"],
            [session.id, "assistant", "done"],
          ]);
          if (action === "回答") expect(resolveOther).not.toHaveBeenCalled();
        }
        expect(unlisten).toHaveBeenCalledOnce();
        expect(chat().isStreaming).toBe(false);
      } finally {
        vi.useRealTimers();
        main.stop();
        chat()._cancelPendingUserQuestion(other.id, { stopTurn: false });
        await sending;
      }
    },
  );

  it("起点の会話を離れる時と戻る時だけ同じ回に通知し、停止も再送もしない", async () => {
    respond({ finalText: "done" }, () => {
      const isVisible = mastraMocks.registerQuestion.mock.lastCall![4];
      expect(isVisible()).toBe(true);
      useChatStore.setState({ activeSessionId: "other" });
      expect(isVisible()).toBe(false);
      useChatStore.setState({ activeSessionId: null });
      useChatStore.setState({ activeSessionId: session.id });
      expect(isVisible()).toBe(true);
    });
    await useChatStore.getState().sendMessage("test");
    useChatStore.setState({ activeSessionId: "after" });
    expect(mastraMocks.start).toHaveBeenCalledOnce();
    const { turnId } = mastraMocks.start.mock.calls[0]![0];
    expect(mastraMocks.visibility.mock.calls).toEqual([
      [turnId, false],
      [turnId, true],
    ]);
    expect(mastraMocks.cancel).not.toHaveBeenCalled();
    expect(legacy.runAgentLoop).not.toHaveBeenCalled();
  });

  it("開始要求に直前の非表示を載せ、初回受理までに戻れば表示を通知する", async () => {
    mastraMocks.listenProgress.mockImplementationOnce(async () => {
      useChatStore.setState({ activeSessionId: "other" });
      return vi.fn();
    });
    const respondNow = mastraMocks.start.getMockImplementation()!;
    mastraMocks.start.mockImplementationOnce((request, dispatch) =>
      respondNow(request, () => {
        const dispatched = dispatch();
        useChatStore.setState({ activeSessionId: session.id });
        return dispatched;
      }),
    );
    await useChatStore.getState().sendMessage("test");
    const request = mastraMocks.start.mock.calls[0]![0];
    expect(request.sessionVisible).toBe(false);
    expect(mastraMocks.visibility.mock.calls).toEqual([[request.turnId, true]]);
  });

  it("順番待ちの dispatch 後、send-accepted 前に会話を離れたらその回を取り消す", async () => {
    const chat = useChatStore.getState;
    const { resetChatInputReturnsForTests, queuedInputReturn } =
      await import("@/features/chat/chatInputReturns");
    const { chatInputDraftKey } =
      await import("@/features/chat/chatInputDraftStorage");
    respond({ finalText: "返事", toolCallRecords: [] }, () => {
      if (mastraMocks.start.mock.calls.length === 1)
        void chat().sendMessage("次");
    });
    const respondNow = mastraMocks.start.getMockImplementation()!;
    let cancelledBeforeAcceptance = false;
    mastraMocks.start
      .mockImplementationOnce(respondNow)
      .mockImplementationOnce((request, dispatch) =>
        respondNow(request, () => {
          const dispatched = dispatch();
          useChatStore.setState({ activeSessionId: "other" });
          cancelledBeforeAcceptance =
            mastraMocks.cancel.mock.calls.length === 1;
          return dispatched;
        }),
      );
    try {
      await chat().sendMessage("最初");
      await vi.waitFor(() => {
        expect(mastraMocks.start).toHaveBeenCalledTimes(2);
        expect(chat().streamingSessionIds.has(session.id)).toBe(false);
      });
      expect(cancelledBeforeAcceptance).toBe(true);
      expect(mastraMocks.cancel).toHaveBeenCalledWith({
        turnId: mastraMocks.start.mock.calls[1][0].turnId,
      });
      expect(
        queuedInputReturn(
          chatInputDraftKey({
            workspacePath: "/workspace",
            projectId: session.projectId,
            sessionId: session.id,
            scopeSlot: `scene:${session.nodeId}::`,
          }),
        ),
      ).toBe("次");
      expect(
        vi.mocked(chatApi.addMessage).mock.calls.map((call) => call[2]),
      ).not.toContain("次");
    } finally {
      resetChatInputReturnsForTests();
    }
  });

  it("初回の send-accepted より前に会話を離れたら受理時に非表示を通知する", async () => {
    const respondNow = mastraMocks.start.getMockImplementation()!;
    mastraMocks.start.mockImplementationOnce((request, dispatch) =>
      respondNow(request, () => {
        const dispatched = dispatch();
        useChatStore.setState({ activeSessionId: "other" });
        expect(mastraMocks.visibility).not.toHaveBeenCalled();
        return dispatched;
      }),
    );
    // 受理後の store 更新で購読が発火しなくても初回の同期が必要。
    const context = executionContext();
    context.tools = [{ name: "run_app_command" }];
    context.isSessionVisible = () =>
      useChatStore.getState().activeSessionId === session.id;
    const attempt = createMastraTurnAttempt(admission, {
      claimMastraTurn: () => true,
      hasActiveMastraTurn: () => false,
      releaseMastraTurn: vi.fn(),
    })!;
    await attempt.preflight;
    await attempt.run(context);
    expect(mastraMocks.visibility.mock.calls).toEqual([
      [context.turnId, false],
    ]);
  });

  it.each([false, true])(
    "表示通知の失敗は最新の通知だけを戻し、次の切替で再び通知する（後続の通知: %s）",
    async (hasNewerUpdate) => {
      const warn = vi.spyOn(debugLog, "warn").mockImplementation(() => {});
      mastraMocks.visibility.mockRejectedValueOnce(new Error("IPC failed"));
      const respondNow = mastraMocks.start.getMockImplementation()!;
      mastraMocks.start.mockImplementationOnce(async (request, dispatch) => {
        const result = respondNow(request, dispatch);
        useChatStore.setState({ activeSessionId: "other" });
        if (hasNewerUpdate) {
          useChatStore.setState({ activeSessionId: session.id });
          useChatStore.setState({ activeSessionId: "other" });
        }
        await vi.waitFor(() =>
          expect(warn).toHaveBeenCalledWith(
            "ChatStore",
            "update Mastra turn visibility",
            expect.anything(),
          ),
        );
        useChatStore.setState({ activeSessionId: session.id });
        useChatStore.setState({ activeSessionId: "other" });
        return result;
      });
      await useChatStore.getState().sendMessage("test");
      expect(
        mastraMocks.visibility.mock.calls.map(([, visible]) => visible),
      ).toEqual(
        hasNewerUpdate ? [false, true, false, true, false] : [false, false],
      );
      expect(mastraMocks.start).toHaveBeenCalledOnce();
      expect(mastraMocks.cancel).not.toHaveBeenCalled();
      expect(legacy.runAgentLoop).not.toHaveBeenCalled();
    },
  );

  it("別会話の表示に移っても開始した会話に利用者の発言と返答を保存する", async () => {
    respond({ finalText: "recovered" }, () => {
      expect(useChatStore.getState().isStreaming).toBe(true);
      useChatStore.setState({ activeSessionId: "other", messages: [] });
    });
    await useChatStore.getState().sendMessage("test");
    expect(
      vi.mocked(chatApi.addMessage).mock.calls.map((args) => args.slice(0, 3)),
    ).toEqual([
      [session.id, "user", "test"],
      [session.id, "assistant", "recovered"],
    ]);
    expect(useChatStore.getState().messages).toEqual([]);
  });

  describe("会話ごとの送信", () => {
    const chat = useChatStore.getState;
    const other = { ...session, id: "session-2" };
    const prior = { ...admission.userMessage, sessionId: other.id };

    function gate() {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    }

    beforeEach(() => {
      const rows: Awaited<ReturnType<typeof chatApi.listMessages>> = [prior];
      useChatStore.setState({ sessions: [session, other] });
      vi.mocked(chatApi.getSessionForProject).mockImplementation(async (id) =>
        id === session.id ? session : other,
      );
      vi.spyOn(chatApi, "listMessages").mockImplementation(async (id) =>
        rows.filter((row) => row.sessionId === id),
      );
      const save = vi.mocked(chatApi.addMessage).getMockImplementation()!;
      vi.mocked(chatApi.addMessage).mockImplementation(async (...args) => {
        const row = await save(...args);
        rows.push(row);
        return row;
      });
      mastraMocks.start.mockReset();
      respond({ finalText: "返事の全文" });
    });

    describe.each([
      "Mastra 通常",
      "Mastra Agent",
      "直接",
      "従来の Agent",
      "Codex App Server",
      "CLI",
    ])("%s の受理後の失敗", (route) => {
      it.each([
        "ECONNREFUSED",
        "HTTP 500",
        "HTTP 401",
        "途中の切断",
        "context_length_exceeded",
      ])("%s：作者の文と届いた本文を同じ ID・時刻で読み直す", async (error) => {
        const partial = error === "途中の切断" || route === "CLI";
        const accepted = vi.fn();
        const restored = vi.fn(() => true);
        const prompt = vi
          .spyOn(chatApi, "saveMessagePrompt")
          .mockResolvedValue(undefined);
        const notify = vi.spyOn(toast, "error").mockReturnValue("error");
        mastraMocks.agentOffOpen = route === "Mastra 通常";
        onTestFinished(() => {
          mastraMocks.agentOffOpen = false;
        });
        useChatStore.setState({ agentMode: route.endsWith("Agent") });
        const fail = (stream: chatApi.StreamCallbacks) => {
          if (partial) stream.onTextDelta("甲");
          stream.onError(error);
          return () => {};
        };
        if (route.startsWith("Mastra")) {
          respond({ toolCallRecords: [] }, () => {
            if (partial) reply("甲");
            throw new Error(error);
          });
        } else if (route === "直接") {
          vi.spyOn(chatApi, "sendChatMessageStream").mockImplementationOnce(
            async (_, _thinking, stream) => fail(stream),
          );
        } else if (route === "従来の Agent") {
          useAiSettingsStore.setState({
            settings: { ...DEFAULT_AI_SETTINGS, provider: "openai-compatible" },
          });
          vi.mocked(legacy.runAgentLoop).mockRestore();
          const sendAgent = vi.spyOn(chatApi, "sendAgentMessage");
          if (partial)
            sendAgent.mockResolvedValueOnce({
              blocks: [
                { type: "text", content: "甲" },
                {
                  type: "tool_use",
                  id: "t",
                  name: "unknown_probe_tool",
                  input: {},
                },
              ],
              stopReason: "tool_use",
            });
          sendAgent.mockRejectedValueOnce(new Error(error));
        } else {
          const codex = route === "Codex App Server";
          useAiSettingsStore.setState({
            settings: {
              ...DEFAULT_AI_SETTINGS,
              provider: "cli",
              model: "test",
              cli: {
                kind: codex ? "codex" : "claude",
                model: "test",
                binaryPath: "",
                codexTransport: codex ? "app-server" : "exec",
              },
            },
          });
          if (codex)
            vi.spyOn(codexAppApi, "sendCodexAppTurn").mockImplementationOnce(
              async (_, stream) => fail(stream),
            );
          else
            vi.spyOn(cliApi, "sendCliChatStream").mockImplementationOnce(
              async (_, _context, stream) => fail(stream),
            );
        }
        await chat().sendMessage("質問", undefined, {
          _onAccepted: accepted,
          _onCliNoResponse: restored,
        });
        expect(accepted).toHaveBeenCalledOnce();
        expect(restored).not.toHaveBeenCalled();
        expect(prompt).not.toHaveBeenCalled();
        expect(notify).toHaveBeenCalledOnce();
        const shown = reservations.sendableHistory(chat().messages);
        const saved = await chatApi.listMessages(session.id);
        expect(saved.map(({ role, content }) => [role, content])).toEqual(
          partial
            ? [
                ["user", "質問"],
                ["assistant", "甲"],
              ]
            : [["user", "質問"]],
        );
        if (partial) {
          expect(JSON.parse(saved[1]!.metadata!)).toMatchObject({
            runtime_error: chat().error,
          });
          expect(shown[1]!.metadata).toBe(saved[1]!.metadata);
        }
        const identity = ({
          id,
          createdAt,
          content,
        }: (typeof shown)[number]) => [id, createdAt, content];
        await chat().selectSession(other.id);
        expect(chat().messages).toEqual([prior]);
        await chat().selectSession(session.id);
        expect(chat().messages.map(identity)).toEqual(shown.map(identity));
      });
    });

    it.each(["失敗", "停止", "終端なし"])(
      "%s の保存行は、作者の直後なら履歴に残り、直近の外なら要約の候補になる",
      async (end) => {
        useChatStore.setState({ agentMode: false });
        vi.spyOn(chatApi, "sendChatMessageStream").mockImplementationOnce(
          async (_, _thinking, stream) => {
            stream.onTextDelta("途中");
            if (end === "失敗") stream.onError("切断");
            else
              stream.onDone({
                stopReason: end === "停止" ? "stopped" : "missing_terminal",
              });
            return () => {};
          },
        );
        await chat().sendMessage("質問");
        const saved = await chatApi.listMessages(session.id);
        expect(saved).toHaveLength(2);
        const [ask, answer] = saved;
        expect(JSON.parse(answer!.metadata!)).toMatchObject(
          end === "失敗"
            ? { runtime_error: "切断" }
            : end === "停止"
              ? { stopped: true }
              : { missing_terminal: true },
        );
        const tail = Array.from({ length: 6 }, (_, index) => ({
          ...(index % 2 ? answer! : ask!),
          id: `next-${index}`,
          metadata: null,
        }));
        for (const [rows, sent, candidate] of [
          [saved, true, false],
          [[...saved, ...tail], true, true],
          [[answer!, ...tail], false, false],
        ] as const) {
          const history = reservations.sendableHistory(rows);
          expect(history.includes(answer!)).toBe(sent);
          expect(
            selectSummarizationCandidates(history, 1000).includes(answer!),
          ).toBe(candidate);
        }
      },
    );

    it.each(["停止", "会話切替", "作品切替"])(
      "失敗の作者行の保存中に%s：別の回に書かず、同じ行で保存を続ける",
      async (change) => {
        const save = vi.mocked(chatApi.addMessage).getMockImplementation()!;
        const started = gate();
        const finish = gate();
        vi.mocked(chatApi.addMessage).mockImplementationOnce(
          async (...args) => {
            started.release();
            await finish.promise;
            return save(...args);
          },
        );
        const sending = failAfterReply();
        try {
          await Promise.race([started.promise, sending]);
          expect(chatApi.addMessage).toHaveBeenCalledOnce();
          if (change === "停止") stopButton();
          if (change === "会話切替") {
            await chat().selectSession(other.id);
            expect(chat().activeSessionId).toBe(session.id);
            useChatStore.setState({
              activeSessionId: other.id,
              messages: [prior],
            });
          }
          if (change === "作品切替")
            useTreeStore.setState({ projectId: "next" });
        } finally {
          finish.release();
          await sending;
        }
        if (change === "作品切替") {
          expect(savedAssistants()).toEqual([]);
          useTreeStore.setState({ projectId: session.projectId });
          await pending.retry();
        }
        expect(
          vi
            .mocked(chatApi.addMessage)
            .mock.calls.map((call) => call.slice(0, 3)),
        ).toEqual([
          [session.id, "user", "first"],
          [session.id, "assistant", "A"],
        ]);
        if (change === "会話切替") expect(chat().messages).toEqual([prior]);
        expect(pending.has()).toBe(false);
      },
    );

    it.each(["作品", "作業場", "書込み制限", "静止"])(
      "受理後に%sが変われば失敗の保存を始めない",
      async (change) => {
        const license = useLicenseStore.getState();
        onTestFinished(() => {
          useLicenseStore.setState(license);
          _resetQuiescenceLeasesForTests();
        });
        respond({}, () => {
          reply("甲");
          if (change === "作品") useTreeStore.setState({ projectId: "next" });
          if (change === "作業場") setCurrentWorkspaceIdentity(null);
          if (change === "書込み制限")
            useLicenseStore.setState({
              licensingEnabled: true,
              status: "revoked",
            });
          if (change === "静止") acquireQuiescenceLease("project-load");
          throw new Error("切断");
        });
        await send();
        expect(chatApi.addMessage).not.toHaveBeenCalled();
        expect(pending.has()).toBe(false);
      },
    );

    it.each([false, true])(
      "失敗の返答の保存を同じ行で再試行し、知らせは一つにする（間に書込み制限 %s）",
      async (restricted) => {
        const license = useLicenseStore.getState();
        onTestFinished(() => useLicenseStore.setState(license));
        const add = vi.mocked(chatApi.addMessage);
        add
          .mockImplementationOnce(add.getMockImplementation()!)
          .mockRejectedValueOnce(new Error("書込み失敗"));
        const notify = vi.spyOn(toast, "error").mockReturnValue("error");
        await failAfterReply();
        expect(pending.has()).toBe(true);
        if (restricted)
          useLicenseStore.setState({
            licensingEnabled: true,
            status: "revoked",
          });
        await pending.retry();
        expect(pending.has()).toBe(false);
        expect(add.mock.calls.map(([, role]) => role)).toEqual([
          "user",
          "assistant",
          "assistant",
        ]);
        expect(add.mock.calls[2]).toEqual(add.mock.calls[1]);
        expect(notify).toHaveBeenCalledOnce();
      },
    );

    function holdReply() {
      const wait = gate();
      const accept = mastraMocks.start.getMockImplementation()!;
      mastraMocks.start.mockImplementationOnce(async (request, dispatch) => {
        const outcome = accept(request, dispatch);
        await wait.promise;
        return outcome;
      });
      return wait.release;
    }

    function holdAssistantSave() {
      const saving = gate();
      const save = vi.mocked(chatApi.addMessage).getMockImplementation()!;
      vi.mocked(chatApi.addMessage).mockImplementation(async (...args) => {
        if (args[1] === "assistant") await saving.promise;
        return save(...args);
      });
      return saving.release;
    }

    describe("初回の題名", () => {
      const origin = { ...session, titleManual: 0 };

      beforeEach(() => {
        useChatStore.setState({ sessions: [origin, other] });
        vi.mocked(chatApi.getSessionForProject).mockImplementation(
          async (id) => (id === origin.id ? origin : other),
        );
        vi.spyOn(chatApi, "updateSessionTitleIfAutomatic").mockResolvedValue(
          true,
        );
        vi.spyOn(chatApi, "saveMessagePrompt").mockResolvedValue(undefined);
      });

      it.each([false, true])(
        "公開検索の応答中に別会話を表示したとき、従来経路の回だけ元の会話に付ける（Mastra 採用: %s）",
        async (admitted) => {
          useAiSettingsStore.setState({
            settings: {
              ...DEFAULT_AI_SETTINGS,
              provider: "anthropic",
              model: "claude-sonnet-4-6",
            },
          });
          useChatStore.setState({ agentMode: false, ragEnabled: true });
          const title = vi
            .spyOn(chatApi, "generateSessionTitle")
            .mockResolvedValue("元の題");
          vi.mocked(legacy.runAgentLoop).mockRestore();
          const wait = gate();
          const reply = vi
            .spyOn(chatApi, "sendAgentMessage")
            .mockImplementation(async () => {
              await wait.promise;
              return {
                blocks: [{ type: "text", content: "返事" }],
                stopReason: "end_turn",
              };
            });
          respond({ finalText: "返事", toolCallRecords: [] });
          if (!admitted)
            vi.spyOn(engine, "createMastraTurnAttempt").mockReturnValueOnce(
              null,
            );
          const release = admitted ? holdReply() : wait.release;
          const sending = chat().sendMessage("質問");
          try {
            await vi.waitFor(
              () =>
                expect(
                  admitted ? mastraMocks.start : reply,
                ).toHaveBeenCalledOnce(),
              { timeout: 10_000 },
            );
            expect(
              admitted
                ? mastraMocks.start.mock.calls[0]![0].route.webSearch.enabled
                : reply.mock.calls[0]![6]?.enabled,
            ).toBe(true);
            await chat().selectSession(other.id);
            expect(chat().messages).toEqual([prior]);
          } finally {
            release();
            await sending;
          }
          expect(savedAssistants()[0]?.slice(0, 3)).toEqual([
            origin.id,
            "assistant",
            "返事",
          ]);
          expect(title).toHaveBeenCalledTimes(admitted ? 0 : 1);
          if (!admitted) {
            await vi.waitFor(() =>
              expect(chat().sessions).toEqual([
                { ...origin, title: "元の題" },
                other,
              ]),
            );
            expect(
              chatApi.updateSessionTitleIfAutomatic,
            ).toHaveBeenCalledExactlyOnceWith(origin.id, "元の題");
          }
          expect(chat().messages).toEqual([prior]);
        },
      );

      const endpoint = {
        id: "first",
        label: "A",
        baseUrl: "https://example.org/a",
        apiVariant: "responses" as const,
      };
      const second = {
        id: "second",
        label: "B",
        baseUrl: "https://example.org/b",
      };
      const initial = {
        ...DEFAULT_AI_SETTINGS,
        provider: "openai-compatible" as const,
        model: "reply-model",
        openaiCompatibleEndpoints: [endpoint, second],
        activeOpenaiCompatibleEndpointId: endpoint.id,
      };

      function observeTitle(
        beforeDispatch?: () => void,
        titleResponse?: () => unknown,
      ) {
        const { activeWorkspacePath } = useWorkspaceStore.getState();
        const { cache } = useSettingsStore.getState();
        onTestFinished(() => {
          useWorkspaceStore.setState({ activeWorkspacePath });
          useSettingsStore.setState({ cache });
        });
        useWorkspaceStore.setState({ activeWorkspacePath: "/workspace" });
        const title = vi.spyOn(chatApi, "generateSessionTitle");
        const requests: unknown[] = [];
        vi.spyOn(bridge, "invoke").mockImplementation(
          async (cmd, args, guard) => {
            if (cmd !== "send_chat_message") return {};
            beforeDispatch?.();
            if (guard && !guard.allow()) return guard.cancelledValue;
            requests.push(args);
            if (titleResponse) return titleResponse();
            return {
              blocks: [{ type: "text", content: "題" }],
              stopReason: "end_turn",
            };
          },
        );
        return async () => {
          expect(title).toHaveBeenCalledOnce();
          await title.mock.results[0]!.value;
          return requests;
        };
      }

      it.each([
        "429",
        "通信断",
        "鍵の未設定",
        "応答の形が不正",
        "空の応答",
        "日本語の指示文",
      ])(
        "HTTP の題名を取得できないとき、再送せず質問の先頭 30 字を付ける（%s）",
        async (cause) => {
          const prompts = await import("@/prompts/index");
          const requests = observeTitle(undefined, () => {
            if (cause === "応答の形が不正") return { blocks: "invalid" };
            if (cause === "空の応答")
              return {
                blocks: [{ type: "text", content: "  " }],
                stopReason: "end_turn",
              };
            throw new Error(cause);
          });
          useAiSettingsStore.setState({ settings: initial });
          respond({ finalText: "返事", toolCallRecords: [] }, () => {
            if (cause === "日本語の指示文")
              vi.spyOn(
                prompts,
                "ensurePromptsForLanguage",
              ).mockRejectedValueOnce(new Error("chunk load failed"));
          });
          const question = "質問".repeat(20);
          await chat().sendMessage(question);
          expect(await requests()).toHaveLength(
            cause === "日本語の指示文" ? 0 : 1,
          );
          if (cause === "日本語の指示文")
            expect(prompts.ensurePromptsForLanguage).toHaveBeenCalledWith("ja");
          expect(
            chatApi.updateSessionTitleIfAutomatic,
          ).toHaveBeenCalledExactlyOnceWith(origin.id, question.slice(0, 30));
        },
      );

      it.each(["Mastra", "従来 stream"])(
        "%s の応答待ちに既定を変えても、題名は返事の接続先とモデルに固定する",
        async (path) => {
          const requests = observeTitle();
          useAiSettingsStore.setState({ settings: initial });
          const changeDefault = () =>
            useAiSettingsStore.setState({
              settings: {
                ...initial,
                provider: "anthropic",
                model: "changed-model",
                activeOpenaiCompatibleEndpointId: second.id,
              },
            });
          if (path === "Mastra") {
            respond({ finalText: "返事", toolCallRecords: [] }, changeDefault);
          } else {
            useChatStore.setState({ agentMode: false });
            vi.spyOn(chatApi, "sendChatMessageStream").mockImplementation(
              async (_, _thinking, stream) => {
                stream.onTextDelta("返事");
                changeDefault();
                stream.onDone({ stopReason: "end_turn" });
                return () => {};
              },
            );
          }
          await chat().sendMessage("質問");
          if (path === "Mastra") {
            expect(mastraMocks.start.mock.calls[0]![0].route).toMatchObject({
              provider: initial.provider,
              model: initial.model,
              endpointId: endpoint.id,
            });
          } else {
            expect(chatApi.sendChatMessageStream).toHaveBeenCalledOnce();
          }
          expect(await requests()).toEqual([
            expect.objectContaining({
              provider: initial.provider,
              model: initial.model,
              endpointId: endpoint.id,
              expectedOpenaiCompatibleBaseUrl: endpoint.baseUrl,
              apiVariant: endpoint.apiVariant,
              auditContext: expect.objectContaining({
                pathId: "session_title",
              }),
            }),
          ]);
          expect(
            chatApi.updateSessionTitleIfAutomatic,
          ).toHaveBeenCalledExactlyOnceWith(origin.id, "題");
        },
      );

      function setTitleRole(endpointId?: string, model = "title-model") {
        useSettingsStore.setState(({ cache }) => ({
          cache: {
            ...cache,
            "aiModel.role.cheap": model,
            "aiModel.roleProviders": JSON.stringify({
              cheap: endpointId
                ? { provider: initial.provider, endpointId }
                : {},
            }),
          },
        }));
      }

      it.each(["接続先も指定", "モデルだけ指定"])(
        "別の HTTP で返事をしても、題名は指定したロールへ一度だけ送る（%s）",
        async (selection) => {
          const requests = observeTitle();
          const explicit = selection === "接続先も指定";
          setTitleRole(explicit ? endpoint.id : undefined);
          useAiSettingsStore.setState({
            settings: {
              ...initial,
              activeOpenaiCompatibleEndpointId: second.id,
            },
            chatProviderOverride: "openai",
            chatModelOverride: "gpt-4o",
          });
          onTestFinished(() => {
            useAiSettingsStore.setState({
              chatProviderOverride: null,
              chatModelOverride: null,
            });
          });
          useChatStore.setState({ agentMode: false });
          const reply = vi
            .spyOn(chatApi, "sendChatMessageStream")
            .mockImplementation(async (_, _thinking, stream) => {
              stream.onTextDelta("返事");
              stream.onDone({ stopReason: "end_turn" });
              return () => {};
            });
          await chat().sendMessage("質問");
          expect(reply.mock.calls[0]?.[8]).toBe("openai");
          const target = explicit ? endpoint : second;
          expect(await requests()).toEqual([
            expect.objectContaining({
              provider: initial.provider,
              model: "title-model",
              endpointId: target.id,
              expectedOpenaiCompatibleBaseUrl: target.baseUrl,
              apiVariant: explicit ? endpoint.apiVariant : null,
              auditContext: expect.objectContaining({
                pathId: "session_title",
              }),
            }),
          ]);
        },
      );

      it.each([
        "接続先を変更",
        "モデルを変更",
        "ロールを解除",
        "IPC 直前に変更",
        "接続先が未登録",
        "接続先を削除",
        "同じ ID の URL を変更",
        "API 版を変更",
        "開始時に最大出力が 0",
        "応答中に最大出力を 0 に変更",
        "IPC 直前に最大出力を 0 に変更",
      ])(
        "題名ロール：%s → 返事は送り、題名は送らず仮題を付ける",
        async (change) => {
          const target = {
            ...endpoint,
            customMaxOutput: change === "開始時に最大出力が 0" ? 0 : 4096,
          };
          const requests = observeTitle(() => {
            if (change === "IPC 直前に変更") setTitleRole(second.id);
            if (change === "IPC 直前に最大出力を 0 に変更")
              target.customMaxOutput = 0;
          });
          const settings = {
            ...initial,
            activeOpenaiCompatibleEndpointId: second.id,
            openaiCompatibleEndpoints: [target, second],
          };
          useAiSettingsStore.setState({ settings });
          setTitleRole(change === "接続先が未登録" ? "missing" : target.id);
          respond({ finalText: "返事", toolCallRecords: [] }, () => {
            if (change === "応答中に最大出力を 0 に変更")
              target.customMaxOutput = 0;
            if (change === "接続先を変更") setTitleRole(second.id);
            if (change === "モデルを変更") setTitleRole(target.id, "other");
            if (change === "ロールを解除") setTitleRole(undefined, "");
            if (change === "同じ ID の URL を変更")
              target.baseUrl = second.baseUrl;
            if (change === "接続先を削除" || change === "API 版を変更") {
              useAiSettingsStore.setState({
                settings: {
                  ...settings,
                  openaiCompatibleEndpoints:
                    change === "接続先を削除"
                      ? [second]
                      : [{ ...target, apiVariant: null }, second],
                },
              });
            }
          });
          await chat().sendMessage("質問");
          expect(mastraMocks.start).toHaveBeenCalledOnce();
          expect(mastraMocks.start.mock.calls[0]![0].route.endpointId).toBe(
            second.id,
          );
          expect(savedAssistants()[0]?.slice(0, 3)).toEqual([
            origin.id,
            "assistant",
            "返事",
          ]);
          expect(await requests()).toEqual([]);
          expect(
            chatApi.updateSessionTitleIfAutomatic,
          ).toHaveBeenCalledExactlyOnceWith(origin.id, "質問");
        },
      );

      it("従来 Agent も返事と別の題名用ロールに送る", async () => {
        const requests = observeTitle();
        useSettingsStore.setState(({ cache }) => ({
          cache: {
            ...cache,
            "aiModel.role.cheap": "other-model",
            "aiModel.roleProviders": JSON.stringify({
              cheap: { provider: "openai" },
            }),
          },
        }));
        useAiSettingsStore.setState({ settings: initial });
        vi.spyOn(engine, "createMastraTurnAttempt").mockReturnValueOnce(null);
        vi.mocked(legacy.runAgentLoop).mockRestore();
        vi.spyOn(chatApi, "sendAgentMessage").mockResolvedValue({
          blocks: [{ type: "text", content: "返事" }],
          stopReason: "end_turn",
        });
        await chat().sendMessage("質問");
        expect(chatApi.sendAgentMessage).toHaveBeenCalledOnce();
        expect(await requests()).toEqual([
          expect.objectContaining({
            provider: "openai",
            model: "other-model",
            endpointId: null,
          }),
        ]);
      });

      it.each([
        "削除",
        "同じ ID で URL 変更",
        "同じ ID で URL を直接書換え",
        "監査後に削除",
        "API 版を変更",
        "監査後に API 版を変更",
      ])("題名ロールなし：%s → 題名は送らず仮題を付ける", async (change) => {
        const target = { ...endpoint, apiVariant: null as "responses" | null };
        const invalidate = () => {
          if (change === "同じ ID で URL を直接書換え")
            target.baseUrl = second.baseUrl;
          else if (change.includes("API 版")) target.apiVariant = "responses";
          else
            useAiSettingsStore.setState({
              settings: {
                ...initial,
                activeOpenaiCompatibleEndpointId: second.id,
                openaiCompatibleEndpoints:
                  change === "同じ ID で URL 変更"
                    ? [{ ...target, baseUrl: second.baseUrl }, second]
                    : [second],
              },
            });
        };
        const queued = change.startsWith("監査後");
        const requests = observeTitle(queued ? invalidate : undefined);
        useAiSettingsStore.setState({
          settings: { ...initial, openaiCompatibleEndpoints: [target, second] },
        });
        respond(
          { finalText: "返事", toolCallRecords: [] },
          queued ? undefined : invalidate,
        );
        await chat().sendMessage("質問");
        expect(await requests()).toEqual([]);
        expect(
          chatApi.updateSessionTitleIfAutomatic,
        ).toHaveBeenCalledExactlyOnceWith(origin.id, "質問");
      });
    });

    it("Mastra の読み込み中は B と A の両方を送り、除外は A だけに反映する", async () => {
      mastraMocks.agentOffOpen = true;
      onTestFinished(() => {
        mastraMocks.agentOffOpen = false;
      });
      const refreshContextLayers = vi.fn(chat().refreshContextLayers);
      useChatStore.setState({
        agentMode: false,
        excludedAutoEntryIds: ["always-1"],
        refreshContextLayers,
      });
      respond({ finalText: "回答", toolCallRecords: [] });
      const reading = gate();
      vi.mocked(chatApi.getSessionForProject).mockReturnValueOnce(
        reading.promise.then(() => session),
      );
      const sending = chat().sendMessage("質問 A");
      try {
        await vi.waitFor(() =>
          expect(chatApi.getSessionForProject).toHaveBeenCalled(),
        );
        await chat().selectSession(other.id);
        await chat().sendMessage("質問 B");
        expect(mastraMocks.start).toHaveBeenCalledOnce();
      } finally {
        reading.release();
        await sending;
      }
      expect(
        mastraMocks.start.mock.calls.map(([request]) => [
          request.chatSessionId,
          request.messages.at(-1).content,
        ]),
      ).toEqual([
        [other.id, "質問 B"],
        [session.id, "質問 A"],
      ]);
      expect(
        refreshContextLayers.mock.calls
          .filter(([input]) => input?.purpose === "send")
          .map(([input]) => [
            input?.turnSessionId,
            input?.preparationSeed?.excludedAutoEntryIds,
          ]),
      ).toEqual([
        [other.id, []],
        [session.id, ["always-1"]],
      ]);
    });

    it("通常の会話を Main へ渡す開始要求は、system を一つだけ持つ", async () => {
      mastraMocks.agentOffOpen = true;
      onTestFinished(() => {
        mastraMocks.agentOffOpen = false;
      });
      // 参照の行（system）が履歴に残っている会話。
      const reference = {
        ...admission.userMessage,
        id: "reference-1",
        sessionId: session.id,
        role: "system" as const,
        content: "参照の行",
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      useChatStore.setState({
        agentMode: false,
        activeSessionId: session.id,
        messages: [reference],
      });
      respond({ finalText: "回答", toolCallRecords: [] });
      await chat().sendMessage("質問");
      expect(mastraMocks.start).toHaveBeenCalledOnce();
      const [request] = mastraMocks.start.mock.calls[0]!;
      expect(
        request.messages.filter(
          ({ role }: { role: string }) => role === "system",
        ),
      ).toHaveLength(1);
      expect(request.messages[0]).toMatchObject({
        role: "system",
        content: "参照の行",
      });
      expect(request.loop.fallbackSystem).toBe("参照の行");
    });

    it("従来経路の実行中は別の会話を開始せず、終了後は送信できる", async () => {
      const writing = gate();
      const run = vi.mocked(legacy.runAgentLoop).getMockImplementation()!;
      vi.mocked(legacy.runAgentLoop).mockImplementationOnce(async (options) => {
        await writing.promise;
        return run(options);
      });
      vi.spyOn(engine, "createMastraTurnAttempt").mockReturnValueOnce(null);
      const sending = chat().sendMessage("質問 A");
      try {
        await vi.waitFor(() =>
          expect(legacy.runAgentLoop).toHaveBeenCalledOnce(),
        );
        await chat().selectSession(other.id);
        useChatStore.setState({
          sessionAgentToolsSnapshot: AGENT_TOOLS.filter(
            ({ name }) => name === tool.name,
          ),
        });
        await chat().sendMessage("質問 B");
        expect(mastraMocks.start).not.toHaveBeenCalled();
        expect(legacy.runAgentLoop).toHaveBeenCalledOnce();
        expect(chat().messages).toEqual([prior]);
      } finally {
        writing.release();
        await sending;
      }
      await chat().sendMessage("質問 B");
      expect(mastraMocks.start).toHaveBeenCalledOnce();
    });

    it.each(["busy", "対象外"])(
      "Mastra 実行中は別の会話の %s から従来経路を開始しない",
      async (reason) => {
        const finish = holdReply();
        const sending = chat().sendMessage("質問 A");
        try {
          await vi.waitFor(() =>
            expect(mastraMocks.start).toHaveBeenCalledOnce(),
          );
          await chat().selectSession(other.id);
          useChatStore.setState({
            sessionAgentToolsSnapshot: AGENT_TOOLS.filter(
              ({ name }) => name === tool.name,
            ),
          });
          if (reason === "busy")
            mastraMocks.start.mockResolvedValueOnce({
              kind: "refused",
              reason: "busy",
            });
          else
            useAiSettingsStore.setState({
              settings: {
                ...DEFAULT_AI_SETTINGS,
                provider: "openai-compatible",
                model: session.model,
              },
            });
          await chat().sendMessage("質問 B");
          expect(mastraMocks.start).toHaveBeenCalledTimes(
            reason === "busy" ? 2 : 1,
          );
          expect(legacy.runAgentLoop).not.toHaveBeenCalled();
          expect(chat().isStreaming).toBe(false);
        } finally {
          finish();
          await sending;
        }
      },
    );

    it.each([{ provider: "anthropic" }, { model: "other" }] as const)(
      "枠を待つ間に設定が変わったら、前の設定で再送しない（%j）",
      async (change) => {
        mastraMocks.start.mockImplementationOnce(async (_, dispatch) => {
          expect(dispatch()).toBe(true);
          useAiSettingsStore.setState({
            settings: { ...useAiSettingsStore.getState().settings!, ...change },
          });
          return { kind: "refused", reason: "busy", waitedForSlot: true };
        });
        await chat().sendMessage("質問");
        expect(mastraMocks.start).toHaveBeenCalledOnce();
        expect(legacy.runAgentLoop).not.toHaveBeenCalled();
        expect(chat().isStreaming).toBe(false);
        expect(_pendingAiAuditExecutionCountForTests()).toBe(0);
      },
    );

    it("Mastra の準備に失敗した回は要約を送らない", async () => {
      const messages = Array.from({ length: 12 }, (_, i) => ({
        ...admission.userMessage,
        id: `history-${i}`,
        role: i % 2 ? ("assistant" as const) : ("user" as const),
        content: `history ${i}`,
      }));
      useChatStore.setState({ messages });
      vi.mocked(chatApi.listMessages).mockResolvedValue(messages);
      const budgets = contextBuilder.allocateLayerBudgets;
      vi.spyOn(contextBuilder, "allocateLayerBudgets").mockImplementation(
        (...args) => ({ ...budgets(...args), l5: 1 }),
      );
      const summarize = vi
        .spyOn(chatApi, "sendChatMessageWithThinking")
        .mockRejectedValue(new Error("unexpected summary"));
      mastraMocks.flushSceneWrites.mockRejectedValueOnce(new Error("flush"));

      await chat().sendMessage("質問");

      expect(mastraMocks.flushSceneWrites).toHaveBeenCalledOnce();
      expect(summarize).not.toHaveBeenCalled();
      expect(chat().error).toBe(i18next.t("common.error"));
    });

    it.each(["capacity", "busy", "preflight", "setup"])(
      "手動送信で Mastra を開始できないときは再送せず汎用の失敗を知らせる: %s",
      async (reason) => {
        const error = vi.spyOn(toast, "error").mockReturnValue("test");
        if (reason === "preflight")
          mastraMocks.flushSceneWrites.mockRejectedValueOnce(
            new Error("flush"),
          );
        else if (reason === "setup")
          mastraMocks.listenProgress.mockRejectedValueOnce(
            new Error("listener"),
          );
        else
          mastraMocks.start.mockResolvedValueOnce({ kind: "refused", reason });
        await chat().sendMessage("質問");
        expect(mastraMocks.start).toHaveBeenCalledTimes(
          reason === "preflight" || reason === "setup" ? 0 : 1,
        );
        expect(legacy.runAgentLoop).not.toHaveBeenCalled();
        expect(chat().error).toBe(i18next.t("common.error"));
        expect(error).toHaveBeenCalledWith(i18next.t("common.error"));
        expect(savedAssistants()).toEqual([]);
        expect(chat().isStreaming).toBe(false);
        expect(_pendingAiAuditExecutionCountForTests()).toBe(0);
      },
    );

    it("開始前に中止した回は再送せず、失敗にも返答にも残さない", async () => {
      mastraMocks.start.mockImplementationOnce(() => {
        chat().stopGeneration();
        return { kind: "cancelled-before-dispatch" };
      });
      await chat().sendMessage("質問");
      expect(mastraMocks.start).toHaveBeenCalledOnce();
      expect(legacy.runAgentLoop).not.toHaveBeenCalled();
      expect(chat().error).toBeNull();
      expect(chat().isStreaming).toBe(false);
      expect(chat().messages).toEqual([]);
      expect(savedAssistants()).toEqual([]);
    });

    it("移動後の差分を混ぜず、起点の本文と道具の記録を一度だけ保存してから返す", async () => {
      const finish = holdReply();
      const commitSave = holdAssistantSave();
      let returned = false;
      const sending = chat()
        .sendMessage("質問")
        .then(() => {
          returned = true;
        });
      try {
        await vi.waitFor(() =>
          expect(mastraMocks.start).toHaveBeenCalledOnce(),
        );
        reply("返事");
        expect(lastReply().content).toBe("返事");
        await chat().selectSession(other.id);
        expect(chat().activeSessionId).toBe(other.id);
        expect(chat().isStreaming).toBe(false);
        reply("の全文", 3);
        expect(chat().messages).toEqual([prior]);
        expect(chat().streamingDraft).toBeNull();
        finish();
        await vi.waitFor(() => expect(savedAssistants()).toHaveLength(1));
        expect(returned).toBe(false);
        commitSave();
        await sending;
        expect(chat().messages).toEqual([prior]);
        expect(mastraMocks.cancel).not.toHaveBeenCalled();
        expect(
          vi
            .mocked(chatApi.addMessage)
            .mock.calls.map((args) => args.slice(0, 3)),
        ).toEqual([
          [session.id, "user", "質問"],
          [session.id, "assistant", "返事の全文"],
        ]);
        await chat().selectSession(session.id);
        expect(chat().messages.map((row) => row.content)).toEqual([
          "質問",
          "返事の全文",
        ]);
        expect(JSON.parse(lastReply().metadata!).tool_calls).toEqual([tool]);
      } finally {
        finish();
        commitSave();
        await sending;
      }
    });

    it("Agent オフの差分を移動先に出さず、戻った会話の下書きに反映する", async () => {
      mastraMocks.agentOffOpen = true;
      useChatStore.setState({ agentMode: false });
      respond({ finalText: "甲乙", toolCallRecords: [] });
      const finish = holdReply();
      const sending = chat().sendMessage("質問");
      try {
        await vi.waitFor(() =>
          expect(mastraMocks.start).toHaveBeenCalledOnce(),
        );
        reply("甲");
        expect(chat().streamingDraft?.content).toBe("甲");
        await chat().selectSession(other.id);
        expect(chat().activeSessionId).toBe(other.id);
        reply("乙", 3);
        expect(chat().streamingDraft).toBeNull();
        expect(chat().messages).toEqual([prior]);
        await chat().selectSession(session.id);
        expect(chat().streamingDraft?.content).toBe("甲乙");
      } finally {
        finish();
        await sending;
        mastraMocks.agentOffOpen = false;
      }
      expect(lastReply().content).toBe("甲乙");
      expect(chat().streamingDraft).toBeNull();
    });

    it("終了確認中に表示中の回が始まれば、再確認して両方の保存を待って閉じる", async () => {
      const close = vi.fn(async () => {});
      const onFailure = vi.fn();
      const controller = createCloseQuiescenceController({
        hasImmediateVeto: () => false,
        flush: () => flushQuiescenceProviderStage("scoped-mutations"),
        close,
        onFailure,
      });
      respond({ ...aborted, finalText: "途中 A" }, () => reply("途中 A"));
      const finishA = holdReply();
      const sendingA = chat().sendMessage("質問 A");
      let sendingB: Promise<void> | undefined;
      let finishB: (() => void) | undefined;
      try {
        await vi.waitFor(() =>
          expect(mastraMocks.start).toHaveBeenCalledOnce(),
        );
        const [, , { runtime, set }] = mastraMocks.registerQuestion.mock
          .lastCall! as Parameters<
          typeof import("./mastraAgentTurnResponder").registerMastraAgentTurnResponder
        >;
        const control = getActiveTurnStopper()!.scope!().controls![0];
        const resolved = vi.fn(() => [control.stopCause, control.aborted]);
        runtime.register(
          {
            sessionId: session.id,
            projectId: session.projectId,
            sceneId: session.nodeId,
            toolCallId: "ask-a",
            spec: {
              questions: [
                {
                  question: "質問",
                  kind: "text",
                  options: [],
                  allowFreeText: true,
                },
              ],
            },
            dismissNote: "",
          },
          resolved,
          set,
        );
        await chat().selectSession(other.id);
        controller.handleCloseRequest({ preventDefault: vi.fn() });
        const first = useChatStopConfirmStore.getState().request;
        expect(first?.kind).toBe("close");
        useChatStore.setState({
          sessionAgentToolsSnapshot: AGENT_TOOLS.filter(
            ({ name }) => name === tool.name,
          ),
        });
        respond({ ...aborted, finalText: "途中 B" }, () => reply("途中 B"));
        finishB = holdReply();
        sendingB = chat().sendMessage("質問 B");
        await vi.waitFor(() =>
          expect(mastraMocks.start).toHaveBeenCalledTimes(2),
        );
        first?.answer(true);
        await vi.waitFor(() =>
          expect(useChatStopConfirmStore.getState().request?.kind).toBe(
            "close",
          ),
        );
        expect(mastraMocks.cancel).not.toHaveBeenCalled();
        expect(close).not.toHaveBeenCalled();
        expect(resolved).not.toHaveBeenCalled();
        useChatStopConfirmStore.getState().request?.answer(true);
        expect(resolved).toHaveReturnedWith(["window_close", true]);
        expect(chat().pendingUserQuestionBySession.size).toBe(0);
        await vi.waitFor(() =>
          expect(mastraMocks.cancel).toHaveBeenCalledTimes(2),
        );
        expect(chat().streamingSessionIds).toEqual(
          new Set([session.id, other.id]),
        );
        finishB();
        await sendingB;
        expect(close).not.toHaveBeenCalled();
        finishA();
        await sendingA;
        await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
        expect(onFailure).not.toHaveBeenCalled();
        expect(chat().streamingSessionIds.size).toBe(0);
        expect(
          savedAssistants().map(([id, , text, extra]) => [
            id,
            text,
            JSON.parse(extra!.metadata!).stopped,
          ]),
        ).toEqual([
          [other.id, "途中 B", true],
          [session.id, "途中 A", true],
        ]);
      } finally {
        controller.cancel();
        finishA();
        finishB?.();
        await Promise.all([sendingA, sendingB]);
        _resetQuiescenceLeasesForTests();
      }
    });

    it.each([session.id, other.id])(
      "同じ会話の再入を断り、並行する二つの回のうち表示中の %s だけを停止する",
      async (target) => {
        const finishA = holdReply();
        const sendingA = chat().sendMessage("質問 A");
        let sendingB: Promise<void> | undefined;
        let finishB: (() => void) | undefined;
        try {
          await vi.waitFor(() =>
            expect(mastraMocks.start).toHaveBeenCalledOnce(),
          );
          await chat().sendMessage("再入");
          expect(mastraMocks.start).toHaveBeenCalledOnce();
          await chat().selectSession(other.id);
          expect(chat().activeSessionId).toBe(other.id);
          // どちらの回も同じ Mastra 対象の道具だけを使う。
          useChatStore.setState({
            sessionAgentToolsSnapshot: AGENT_TOOLS.filter(
              ({ name }) => name === tool.name,
            ),
          });
          finishB = holdReply();
          sendingB = chat().sendMessage("質問 B");
          await vi.waitFor(() =>
            expect(mastraMocks.start).toHaveBeenCalledTimes(2),
          );
          const requests = mastraMocks.start.mock.calls.map(
            ([request]) => request,
          );
          expect(requests.map((request) => request.chatSessionId)).toEqual([
            session.id,
            other.id,
          ]);
          expect(chat().streamingSessionIds).toEqual(
            new Set([session.id, other.id]),
          );
          if (target === session.id) await chat().selectSession(session.id);
          expect(chat().isStreaming).toBe(true);
          stopButton();
          const index = target === session.id ? 0 : 1;
          expect(mastraMocks.cancel).toHaveBeenCalledExactlyOnceWith({
            turnId: requests[index].turnId,
          });
          (index === 0 ? finishA : finishB)();
          await (index === 0 ? sendingA : sendingB);
          expect(chat().isStreaming).toBe(false);
          expect(chat().streamingSessionIds).toEqual(
            new Set([requests[1 - index].chatSessionId]),
          );
        } finally {
          finishA();
          finishB?.();
          await Promise.all([sendingA, sendingB]);
        }
        expect(legacy.runAgentLoop).not.toHaveBeenCalled();
        expect(chat().streamingSessionIds.size).toBe(0);
        expect(mastraMocks.cancel).toHaveBeenCalledOnce();
      },
    );

    it("完了した応答の保存中に停止しても、保存と終端通知を重複させない", async () => {
      mastraMocks.notifyEnabled = true;
      mastraMocks.notify.mockResolvedValue("recorded");
      const commitSave = holdAssistantSave();
      const sending = chat().sendMessage("質問");
      try {
        await vi.waitFor(() => expect(savedAssistants()).toHaveLength(1));
        stopButton();
        expect(mastraMocks.notify).not.toHaveBeenCalled();
      } finally {
        commitSave();
        await sending;
        mastraMocks.notifyEnabled = false;
      }
      expect(savedAssistants()).toHaveLength(1);
      expect(
        mastraMocks.notify.mock.calls.map(([event]) => event.event),
      ).toEqual(["finalizing", "finalized"]);
    });

    it("新規会話の確定前に別の会話に移っても、一覧から送信元に戻れる", async () => {
      const creating = gate();
      vi.spyOn(chatApi, "createSession").mockImplementation(async () => {
        await creating.promise;
        return session;
      });
      useChatStore.setState({ activeSessionId: null, sessions: [other] });
      const finish = holdReply();
      const sending = chat().sendMessage("最初");
      try {
        await vi.waitFor(() =>
          expect(chatApi.createSession).toHaveBeenCalledOnce(),
        );
        await chat().selectSession(other.id);
        creating.release();
        await vi.waitFor(() =>
          expect(mastraMocks.start).toHaveBeenCalledOnce(),
        );
        expect(chat().activeSessionId).toBe(other.id);
        expect(chat().messages).toEqual([prior]);
        expect(chat().streamingSessionIds).toEqual(new Set([session.id]));
        expect(chat().sessions.map(({ id }) => id)).toEqual([
          session.id,
          other.id,
        ]);
        await chat().selectSession(session.id);
        expect(chat().isStreaming).toBe(true);
        expect(chat().messages[0]?.content).toBe("最初");
      } finally {
        creating.release();
        finish();
        await sending;
      }
    });

    it("新規会話の二重送信を断り、ID が決まると仮の枠を付け替える", async () => {
      const creating = gate();
      vi.spyOn(chatApi, "createSession").mockImplementation(async () => {
        await creating.promise;
        return session;
      });
      useChatStore.setState({ activeSessionId: null, sessions: [] });
      const finish = holdReply();
      const sending = chat().sendMessage("最初");
      try {
        await vi.waitFor(() =>
          expect(chatApi.createSession).toHaveBeenCalledOnce(),
        );
        await chat().sendMessage("再入");
        expect(chatApi.createSession).toHaveBeenCalledOnce();
        expect(chat().streamingSessionIds).toEqual(new Set([null]));
        creating.release();
        await vi.waitFor(() =>
          expect(mastraMocks.start).toHaveBeenCalledOnce(),
        );
        expect(chat().activeSessionId).toBe(session.id);
        expect(chat().streamingSessionIds).toEqual(new Set([session.id]));
        await chat().sendMessage("再入");
        expect(mastraMocks.start).toHaveBeenCalledOnce();
        stopButton();
        expect(mastraMocks.cancel).toHaveBeenCalledExactlyOnceWith({
          turnId: mastraMocks.start.mock.calls[0]![0].turnId,
        });
      } finally {
        creating.release();
        finish();
        await sending;
      }
      expect(chat().streamingSessionIds.size).toBe(0);
    });
  });

  describe("Agent オフの回", () => {
    beforeEach(() => {
      mastraMocks.agentOffOpen = true;
      onTestFinished(() => {
        mastraMocks.agentOffOpen = false;
      });
      useChatStore.setState({ agentMode: false, error: null });
      vi.spyOn(chatApi, "sendChatMessageStream").mockImplementation(
        async (_, _thinking, callbacks) => {
          callbacks.onDone({ stopReason: "end_turn" });
          return () => {};
        },
      );
    });

    it("直近の文脈と道具なしで開始し、完了前に下書きを逐次表示して記憶の行は二重に書かない", async () => {
      useChatStore.setState({
        messages: [
          { ...admission.userMessage, role: "assistant", content: "直近" },
        ],
      });
      mastraMocks.notifyEnabled = true;
      mastraMocks.notify.mockResolvedValue("recorded");
      onTestFinished(() => {
        mastraMocks.notifyEnabled = false;
      });
      const drafts: (string | undefined)[] = [];
      respond(
        { finalText: "甲乙", toolCallRecords: [] },
        () => {
          for (const [index, text] of ["甲", "乙"].entries()) {
            reply(text, index + 2);
            drafts.push(useChatStore.getState().streamingDraft?.content);
          }
        },
        true,
      );
      await useChatStore.getState().sendMessage("今回");
      expect(mastraMocks.start.mock.calls[0]?.[0]).toMatchObject({
        agentOff: true,
        tools: [],
        route: { provider: "openai", model: session.model },
        messages: [
          { role: "system" },
          { role: "assistant", content: "直近" },
          { role: "user", content: "今回" },
        ],
      });
      expect(
        parseMastraAgentTurnStartRequest({
          ...mastraMocks.start.mock.calls[0]![0],
          writerSessionId: "writer",
        }),
      ).toMatchObject({ ok: true });
      expect(drafts).toEqual(["甲", "甲乙"]);
      expect(
        mastraMocks.notify.mock.calls.map(([event]) => event.event),
      ).toEqual(["finalizing", "finalized"]);
      expect(lastReply().content).toBe("甲乙");
      expect(useChatStore.getState().streamingDraft).toBeNull();
      expect(chatApi.addMessage).not.toHaveBeenCalled();
      expect(chatApi.sendChatMessageStream).not.toHaveBeenCalled();
    });

    it("停止時は回を取り消し、表示済みの文字だけを保存する", async () => {
      respond({ finalText: "甲乙", toolCallRecords: [] }, () => {
        reply("甲");
        stopButton();
        reply("乙", 3);
        throw new Error("MASTRA_AGENT_TURN_CANCELLED");
      });
      await useChatStore.getState().sendMessage("今回");
      expect(mastraMocks.cancel).toHaveBeenCalledOnce();
      expect(savedAssistants().map((args) => args[2])).toEqual(["甲"]);
      expect(chatApi.sendChatMessageStream).not.toHaveBeenCalled();
    });

    it("停止より先に本体で保存が済んだ回は、通知を待って二重保存を防ぐ", async () => {
      respond(
        { finalText: "甲", toolCallRecords: [] },
        () => {
          reply("甲");
          stopButton();
        },
        true,
      );
      await useChatStore.getState().sendMessage("今回");
      expect(chatApi.addMessage).not.toHaveBeenCalled();
      expect(lastReply().content).toBe("甲");
      expect(useChatStore.getState().isStreaming).toBe(false);
    });

    it.each([0, 4])(
      "履歴が %i 往復でも添付付きの発言は要約も本文も送らずに断る",
      async (turns) => {
        const messages = Array.from({ length: turns * 2 }, (_, i) => ({
          ...admission.userMessage,
          id: `history-${i}`,
          role: i % 2 ? ("assistant" as const) : ("user" as const),
          content: i % 2 ? " test".repeat(8000) : "質問",
        }));
        useChatStore.setState({ messages });
        // 再生成の判定とは独立に、新規の発言に添付情報を付ける。
        const { withTurnRows } = support;
        vi.spyOn(support, "withTurnRows").mockImplementationOnce(
          (rows, user, reply) => {
            user.metadata = JSON.stringify({
              attachments: [{ name: "draft.pdf" }],
            });
            return withTurnRows(rows, user, reply);
          },
        );
        vi.spyOn(chatApi, "sendChatMessageWithThinking").mockRejectedValue(
          new Error("unexpected summary"),
        );

        await useChatStore.getState().sendMessage("今回");

        expect(chatApi.sendChatMessageWithThinking).not.toHaveBeenCalled();
        expect(chatApi.listSummaries).not.toHaveBeenCalled();
        expect(mastraMocks.start).not.toHaveBeenCalled();
        expect(chatApi.sendChatMessageStream).not.toHaveBeenCalled();
        expect(useChatStore.getState().error).toBe(i18next.t("common.error"));
        expect(useChatStore.getState().isStreaming).toBe(false);
      },
    );

    it("元の発言行を使う再生成では二重保存する送信を開始しない", async () => {
      const user = { ...admission.userMessage, content: "今回" };
      const reply = {
        ...user,
        id: "reply",
        role: "assistant" as const,
        content: "前の答え",
      };
      useChatStore.setState({ messages: [user, reply] });
      await useChatStore.getState().sendMessage(user.content, undefined, {
        _sourceUserMessage: user,
        _replaceAssistantMessageId: reply.id,
      });
      expect(mastraMocks.start).not.toHaveBeenCalled();
      expect(chatApi.sendChatMessageStream).not.toHaveBeenCalled();
      expect(chatApi.deleteMessage).not.toHaveBeenCalled();
      expect(useChatStore.getState().error).toBeTruthy();
    });

    it.each(["busy", "capacity", "gate-closed", "preflight", "setup"])(
      "開いた画面で %s は再送せずエラーにする",
      async (reason) => {
        if (reason === "preflight")
          mastraMocks.flushSceneWrites.mockRejectedValueOnce(
            new Error("failed"),
          );
        else if (reason === "setup")
          mastraMocks.listenProgress.mockRejectedValueOnce(new Error("failed"));
        else
          mastraMocks.start.mockResolvedValueOnce({ kind: "refused", reason });
        await useChatStore.getState().sendMessage("今回");
        expect(chatApi.sendChatMessageStream).not.toHaveBeenCalled();
        expect(useChatStore.getState().error).toBeTruthy();
        expect(useChatStore.getState().isStreaming).toBe(false);
        expect(_pendingAiAuditExecutionCountForTests()).toBe(0);
      },
    );

    it("Agent オフでは native の追加提供元を送信前に断る", async () => {
      useAiSettingsStore.setState({
        settings: { ...DEFAULT_AI_SETTINGS, provider: "sakana", model: "fugu" },
      });
      await useChatStore.getState().sendMessage("今回");
      expect(mastraMocks.start).not.toHaveBeenCalled();
      expect(chatApi.sendChatMessageStream).not.toHaveBeenCalled();
      expect(useChatStore.getState().error).toBeTruthy();
    });

    it("閉じた画面では従来の逐次送信だけを呼ぶ", async () => {
      mastraMocks.agentOffOpen = false;
      await useChatStore.getState().sendMessage("今回");
      expect(mastraMocks.start).not.toHaveBeenCalled();
      expect(mastraMocks.listenProgress).not.toHaveBeenCalled();
      expect(chatApi.sendChatMessageStream).toHaveBeenCalledOnce();
      expect(
        vi.mocked(chatApi.sendChatMessageStream).mock.calls[0]?.[3],
      ).toMatchObject({ pathId: "chat_stream_non_agent" });
    });
  });

  it.each(["Agent", "Mastra", "通常"])(
    "%s の送信文と控えでは @ ノートの保存本文が1回、保存済みの除外が0回になる",
    async (path) => {
      const { nodes } = useTreeStore.getState();
      const { chatScope } = useChatStore.getState();
      onTestFinished(() => {
        useTreeStore.setState({ nodes });
        useChatStore.setState({ chatScope });
      });
      const note = (id: string, contextMode: string) =>
        ({
          id,
          title: `資料${id}`,
          nodeType: "note",
          projectId: session.projectId,
          parentId: null,
          sortOrder: id,
          contextMode,
          content: JSON.stringify({
            type: "doc",
            content: [
              {
                type: "paragraph",
                content: [{ type: "text", text: `保存本文${id}` }],
              },
            ],
          }),
        }) as tree.TreeNode;
      const saved = [
        note("a", "suppress"),
        note("b", "mentioned"),
        note("c", "always"),
        note("d", "hidden"),
      ];
      useTreeStore.setState({
        nodes: saved.map(
          (row) => ({ ...row, contextMode: "mentioned" }) as TreeNodeData,
        ),
      });
      vi.spyOn(tree, "listNodes").mockResolvedValue(saved);
      vi.spyOn(tree, "getNode").mockImplementation(async (id) =>
        saved.find((row) => row.id === id),
      );
      vi.mocked(legacy.runAgentLoop).mockRestore();
      const agent = vi.spyOn(chatApi, "sendAgentMessage").mockResolvedValue({
        blocks: [{ type: "text", content: "応答" }],
        stopReason: "end_turn",
      });
      const stream = vi
        .spyOn(chatApi, "sendChatMessageStream")
        .mockImplementation(async (_, _thinking, callbacks) => {
          callbacks.onDone({ stopReason: "end_turn" });
          return () => {};
        });
      const audit = vi
        .spyOn(chatApi, "saveMessagePrompt")
        .mockResolvedValue(undefined);
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: path === "Agent" ? "openai-compatible" : "openai",
          model: session.model,
        },
      });
      useChatStore.setState({
        chatScope: "project",
        agentMode: path !== "通常",
        refreshContextLayers:
          useChatStore.getInitialState().refreshContextLayers,
      });
      await useChatStore.getState().sendMessage("確認", undefined, {
        mentionedSceneIds: ["a", "b", "c", "d", "a"],
      });
      const messages =
        path === "Mastra"
          ? mastraMocks.start.mock.calls[0]?.[0].messages
          : path === "Agent"
            ? agent.mock.calls[0]?.[0]
            : stream.mock.calls[0]?.[0];
      expect(messages?.[0]).toMatchObject({ role: "system" });
      const prompt = messages[0].content;
      for (const id of ["a", "b", "c"])
        expect(prompt.split(`保存本文${id}`)).toHaveLength(2);
      expect(prompt).not.toContain("保存本文d");
      expect(prompt).not.toContain("資料d");
      expect(prompt).not.toContain("### シーン: 資料");
      expect(audit.mock.calls[0]?.[1].systemPrompt).toBe(prompt);

      if (path === "Agent") {
        // 前の発言の ID を引き継ぎ、作り直し時点の除外を使う。
        saved[1].contextMode = "hidden";
        await useChatStore.getState().regenerate(lastReply().id);
        const regenerated = agent.mock.calls[1]?.[0][0].content;
        expect(regenerated).toContain("保存本文a");
        expect(regenerated).not.toContain("保存本文b");
      }
    },
  );

  describe.each(["openai", "openai-compatible"] as const)(
    "関係の道（%s）",
    (provider) => {
      const relationPath = {
        id: "chosen",
        entryIds: ["entry-a", "entry-b"],
        shownText: "甲と乙は友人。",
        shownDecisions: [],
        target: {
          workspacePath: "/workspace",
          workspaceOpenRevision: 1,
          projectId: session.projectId,
          chatScope: "project" as const,
          activeSceneId: session.nodeId,
          scopeAnchorId: null,
          sessionId: session.id,
        },
      };
      const accepted = vi.fn();
      const send = () =>
        useChatStore.getState().sendMessage("test", undefined, {
          relationPath,
          _onAccepted: accepted,
        });
      const requests = () =>
        provider === "openai"
          ? mastraMocks.start.mock.calls.map(([request]) => ({
              messages: request.messages,
              cache: request.systemCacheSegments,
              tail: request.systemVolatileTail,
            }))
          : vi
              .mocked(chatApi.sendAgentMessage)
              .mock.calls.map(([messages, , , , cache, , , tail]) => ({
                messages,
                cache,
                tail,
              }));
      beforeEach(() => {
        const prev = useChatStore.getState().chatScope;
        vi.mocked(legacy.runAgentLoop).mockRestore();
        vi.spyOn(legacy, "runAgentLoop");
        vi.spyOn(chatApi, "sendAgentMessage").mockResolvedValue({
          blocks: [{ type: "text", content: "応答" }],
          stopReason: "end_turn",
        });
        vi.spyOn(chatApi, "saveMessagePrompt").mockResolvedValue(undefined);
        vi.spyOn(paths, "checkRelationPathForChat").mockResolvedValue({
          ...relationPath,
          kind: "ok",
          lang: "ja",
        });
        vi.spyOn(planner, "prepareTurn").mockResolvedValue({
          prompt: "system",
          layers: [],
          totalTokens: 0,
          detectedEntries: [],
          alwaysEntries: [],
          fullyInjectedIds: [],
          stableContextIds: [],
          recalledMessages: [],
          chapterOutlines: [],
        } as never);
        useAiSettingsStore.setState({
          settings: { ...DEFAULT_AI_SETTINGS, provider, model: session.model },
        });
        useChatStore.setState({
          chatScope: "project",
          refreshContextLayers:
            useChatStore.getInitialState().refreshContextLayers,
        });
        attachments.getState().offer(relationPath);
        return () => {
          attachments.setState(attachments.getInitialState(), true);
          useChatStore.setState({ chatScope: prev });
        };
      });

      it.each([
        ["hidden", [8, 11]],
        ["changed", [7]],
        ["missing", [9, 11]],
        ["unavailable", [10, 11]],
      ] as const)(
        "初回の確認が %s なら保存も送信もせず、次の回を受け付ける",
        async (kind, notices) => {
          vi.mocked(paths.checkRelationPathForChat).mockResolvedValueOnce({
            ...relationPath,
            kind,
            shownText: "甲と乙は兄弟。",
            lang: "ja",
          });
          await send();
          expect(paths.checkRelationPathForChat).toHaveBeenCalledOnce();
          expect(attachments.getState().notices).toEqual(notices);
          expect(accepted).not.toHaveBeenCalled();
          expect(mastraMocks.start).not.toHaveBeenCalled();
          expect(legacy.runAgentLoop).not.toHaveBeenCalled();
          expect(_pendingAiAuditExecutionCountForTests()).toBe(0);
          expect(chatApi.addMessage).not.toHaveBeenCalled();
          expect(chatApi.saveMessagePrompt).not.toHaveBeenCalled();
          expect(useChatStore.getState().messages).toEqual([]);
          attachments.getState().offer(relationPath);
          await send();
          expect(requests()).toHaveLength(1);
          expect(requests()[0].messages).toContainEqual({
            role: "system",
            content: expect.stringContaining(relationPath.shownText),
          });
          expect(
            JSON.stringify(vi.mocked(chatApi.addMessage).mock.calls),
          ).not.toMatch(/甲と乙|entry-a/);
        },
      );

      it.each(["次の送信", "除外後の再送"])(
        "道を添えた回と%sで控えが送信文と一致し、後の回は道なしと同じ",
        async (operation) => {
          await send();
          expect(attachments.getState().acceptedId).toBe(relationPath.id);
          const history = useChatStore.getState().messages;
          const retry = operation === "除外後の再送";
          if (retry) {
            vi.mocked(paths.checkRelationPathForChat).mockResolvedValueOnce({
              kind: "hidden",
            });
            await useChatStore.getState().sendMessage("test", undefined, {
              relationPath,
              _rateLimitRetry: 1,
              _pathSend: {
                preparedId: relationPath.id,
                acceptedId: relationPath.id,
              },
            });
          } else await send();
          expect(attachments.getState().notices).toEqual(retry ? [14] : []);
          expect(paths.checkRelationPathForChat).toHaveBeenCalledTimes(
            retry ? 2 : 1,
          );
          expect(requests()).toHaveLength(2);
          const [first, second] = requests();
          expect(first.messages[0].content).toBe(
            `system\n${relationPathBlock(relationPath.shownText)}\n${getChatSystemPrompts("ja").dataBoundaryReminder}`,
          );
          const saved = vi.mocked(chatApi.saveMessagePrompt).mock.calls;
          expect(saved).toHaveLength(2);
          for (const [i, request] of [first, second].entries()) {
            expect(request.messages[0]).toEqual({
              role: "system",
              content: saved[i][1].systemPrompt,
            });
          }
          expect(JSON.stringify([first, second, saved])).not.toMatch(
            /entry-[ab]|resendDropped|relationPath|notice14/,
          );
          expect(JSON.stringify([second, saved[1]])).not.toMatch(/甲|乙/);
          useChatStore.setState({ messages: history });
          await useChatStore.getState().sendMessage("test");
          expect(requests()[2]).toEqual(second);
          expect(saved[2][1]).toEqual(saved[1][1]);
        },
      );
    },
  );

  function savedAssistants() {
    return vi
      .mocked(chatApi.addMessage)
      .mock.calls.filter(([, role]) => role === "assistant");
  }

  const user = { ...admission.userMessage, createdAt: session.createdAt };
  const original = {
    ...user,
    role: "assistant" as const,
    id: "original",
    content: "old reply",
  };
  const lastReply = () => useChatStore.getState().messages.at(-1)!;
  function send(regenerate = false) {
    if (!regenerate) return useChatStore.getState().sendMessage("first");
    useChatStore.setState({ messages: [user, original] });
    return useChatStore.getState().regenerate(original.id);
  }

  it.each([false, true])(
    "Agent オフの初回の Web 検索は門が閉じていれば従来経路に入る（受理前に停止: %s）",
    async (stop) => {
      // 門の閉鎖を他の試験と共有しない。
      const fresh = await vi.importActual<typeof engine>(
        `./chatTurnMastraEngine.ts?closed=${stop}`,
      );
      vi.spyOn(engine, "createMastraTurnAttempt").mockImplementationOnce(
        fresh.createMastraTurnAttempt,
      );
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "anthropic",
          model: "claude-sonnet-4-6",
        },
      });
      useChatStore.setState({ agentMode: false, ragEnabled: true });
      mastraMocks.start.mockResolvedValueOnce({
        kind: "refused",
        reason: "gate-closed",
      });
      vi.mocked(legacy.runAgentLoop).mockRestore();
      const run = legacy.runAgentLoop;
      const loop = vi.spyOn(legacy, "runAgentLoop");
      if (stop)
        loop.mockImplementationOnce((options) => {
          useChatStore.getState().stopGeneration();
          return run(options);
        });
      const sendAgent = vi
        .spyOn(chatApi, "sendAgentMessage")
        .mockResolvedValue({
          blocks: [{ type: "text", content: "返事" }],
          stopReason: "end_turn",
        });
      const error = vi.spyOn(toast, "error").mockReturnValue("test");
      let draft = "質問";
      await useChatStore.getState().sendMessage(draft, undefined, {
        _onAccepted: () => {
          draft = "";
        },
      });

      expect(mastraMocks.start).toHaveBeenCalledOnce();
      expect(loop).toHaveBeenCalledOnce();
      expect(sendAgent).toHaveBeenCalledTimes(stop ? 0 : 1);
      if (!stop) expect(sendAgent.mock.calls[0]![6]?.enabled).toBe(true);
      expect(draft).toBe(stop ? "質問" : "");
      expect(error).not.toHaveBeenCalled();
      expect(useChatStore.getState().error).toBeNull();
    },
  );

  it.each(["openrouter", "anthropic"] as const)(
    "公開 RAG は開始時の Web 検索設定だけを %s に渡し、検証済みの引用を表示する",
    async (provider) => {
      const { cache } = useSettingsStore.getState();
      mastraMocks.notifyEnabled = true;
      mastraMocks.notify.mockResolvedValue("recorded");
      onTestFinished(() => {
        mastraMocks.notifyEnabled = false;
        useSettingsStore.setState({ cache });
      });
      useSettingsStore.setState({
        cache: {
          ...cache,
          "ai.webSearch.domainMode": "allow",
          "ai.webSearch.domains": '["https://example.org/"]',
          "ai.webSearch.maxContentTokens": "800",
        },
      });
      mastraMocks.flushSceneWrites.mockImplementationOnce(async () => {
        useSettingsStore.setState({ cache });
      });
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider,
          model: "claude-sonnet-4-6",
        },
      });
      useChatStore.setState({
        agentMode: false,
        ragEnabled: true,
        messages: [user, original],
        refreshContextLayers:
          useChatStore.getInitialState().refreshContextLayers,
      });
      const citation = { url: "https://example.org/source", title: "参考資料" };
      respond({
        finalText: "回答",
        toolCallRecords: [],
        citations: [citation, citation, { url: "file:///private" }],
      });
      await send();
      expect(legacy.runAgentLoop).not.toHaveBeenCalled();
      const request = mastraMocks.start.mock.calls[0]?.[0];
      expect(request).toMatchObject({
        route: {
          provider,
          webSearch: {
            enabled: true,
            agentic: false,
            maxResults: 5,
            maxUses: 3,
            allowedDomains: ["example.org"],
            maxContentTokens: 800,
          },
        },
        currentSceneId: null,
        tools: [],
        messages: [
          {
            role: "system",
            content: getAgentControlPrompts("ja").webSearchInstruction,
          },
          { role: "user", content: "first" },
        ],
      });
      expect(
        parseMastraAgentTurnStartRequest({
          ...request,
          writerSessionId: "writer",
        }),
      ).toMatchObject({ ok: true });
      const msg = lastReply();
      expect(JSON.parse(msg.metadata!).citations).toEqual([citation]);
      expect(savedAssistants()[0]?.[3]?.metadata).toBe(msg.metadata);
      expect(mastraMocks.notify).not.toHaveBeenCalled();
      expect(
        renderToStaticMarkup(
          createElement(ChatMessage, {
            msg,
            isStreaming: false,
            onInsert: vi.fn(),
          }),
        ),
      ).toContain(citation.title);
    },
  );

  it.each([false, true])(
    "非公開 Agent は Web 検索なし（RAG=%s）",
    async (ragEnabled) => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "anthropic",
          model: "claude-sonnet-4-6",
        },
      });
      useChatStore.setState({ ragEnabled });
      await send();
      expect(mastraMocks.start.mock.calls[0]?.[0].route.webSearch).toBeNull();
    },
  );

  it.each([true, false, undefined])(
    "完了時は本体が返答を保存した場合だけ画面の保存を省く（memorySaved=%s）",
    async (memorySaved) => {
      vi.spyOn(chatApi, "saveMessagePrompt").mockResolvedValue(undefined);
      respond(
        { finalText: "answer", toolCallRecords: [] },
        undefined,
        memorySaved,
      );
      await send();
      expect(lastReply().content).toBe("answer");
      if (memorySaved) {
        expect(chatApi.addMessage).not.toHaveBeenCalled();
        expect(chatApi.saveMessagePrompt).not.toHaveBeenCalled();
      } else {
        expect(
          vi
            .mocked(chatApi.addMessage)
            .mock.calls.map(([, role, text]) => [role, text]),
        ).toEqual([
          ["user", "first"],
          ["assistant", "answer"],
        ]);
      }
    },
  );

  /** 送る文に「控え」のノートを入れ、送る直前の照合ではそのノートを確かめられない回。 */
  function sendWithUnreadableNote(codexIds: string[] = []) {
    useChatStore.setState({
      refreshContextLayers: useChatStore.getInitialState().refreshContextLayers,
    });
    const announce = vi.fn();
    const system = (text: string) => ({
      prompt: text,
      cacheSegments: [text],
      volatileTail: "",
    });
    const unregister = registerChatContextPreparation({
      ...chatContextPreparationComposition,
      prepare: async () =>
        bindChatSendSources(
          {
            ...system("土台と控え"),
            privacy: "private" as const,
            totalTokens: 1,
            layers: [],
            contextPlan: {} as never,
            detectedEntries: [],
            alwaysEntries: [],
            fullyInjectedIds: [],
            stableContextIds: [],
            recalledMessages: [],
            scopeAnchor: null,
            projectOutline: undefined,
            chapterOutlines: [],
            authority: { chronicleRevision: 0 },
          },
          {
            projectId: session.projectId,
            codexIds,
            notes: {
              ids: ["note"],
              effectiveSceneId: session.nodeId,
              inputPinnedEntryIds: [],
              mentionedSceneIds: [],
              mentionedCodexIds: [],
            },
            without: ({ notes }) => system(`土台（${[...notes]} 無し）`),
            announce,
          },
        ),
    });
    onTestFinished(unregister);
    vi.spyOn(tree, "listNodes").mockRejectedValue(new Error("read failed"));
    return announce;
  }

  it.each(["Agent", "Agent オフ", "直接の送信"])(
    "%s：送る前に外した資料は、送る文にも送信文の控えにも入れない",
    async (mode) => {
      const agentMode = mode === "Agent";
      mastraMocks.agentOffOpen = mode === "Agent オフ";
      onTestFinished(() => {
        mastraMocks.agentOffOpen = false;
      });
      useChatStore.setState({ agentMode });
      const announce = sendWithUnreadableNote();
      const saved = vi
        .spyOn(chatApi, "saveMessagePrompt")
        .mockResolvedValue(undefined);
      respond({ finalText: "answer", toolCallRecords: [] });
      const direct = vi
        .spyOn(chatApi, "sendChatMessageStream")
        .mockImplementation(async (_, _thinking, stream, context) => {
          const omitted = {
            codex: new Set<string>(),
            manualOnly: new Set<string>(),
            notes: new Set(["note"]),
          };
          context.onSendAccepted?.(
            context.sendSources!.without(omitted),
            "sent",
          );
          stream.onTextDelta("answer");
          stream.onDone({ stopReason: "end_turn" });
          return () => {};
        });
      await send();
      expect(lastReply().content).toBe("answer");
      if (mode === "直接の送信") {
        expect(direct).toHaveBeenCalledOnce();
        expect(mastraMocks.start).not.toHaveBeenCalled();
        expect(saved.mock.calls.map(([, row]) => row.systemPrompt)).toEqual([
          "土台（note 無し）",
        ]);
        return;
      }
      expect(direct).not.toHaveBeenCalled();
      expect(mastraMocks.start).toHaveBeenCalledOnce();
      const [request] = mastraMocks.start.mock.calls[0]!;
      expect(request.messages[0].content).toContain("土台（note 無し）");
      expect(request.loop.fallbackSystem).toBe(request.messages[0].content);
      expect(JSON.stringify(request)).not.toContain("土台と控え");
      expect(saved.mock.calls.map(([, row]) => row.systemPrompt)).toEqual([
        request.messages[0].content,
      ]);
      expect(announce).toHaveBeenCalledOnce();
      expect(legacy.runAgentLoop).not.toHaveBeenCalled();
    },
  );

  it.each(["長さの上限で切れた", "作者が止めた"])(
    "資料を外して送った再生成が途中で終わった（%s）時は、元の返事を残し、途中の本文と送った文だけを足す",
    async (how) => {
      const announce = sendWithUnreadableNote();
      const saved = vi
        .spyOn(chatApi, "saveMessagePrompt")
        .mockResolvedValue(undefined);
      const stopped = how === "作者が止めた";
      respond({ finalText: "途中", toolCallRecords: [] }, () => {
        reply("途中");
        if (!stopped)
          return {
            kind: "completed",
            turnId: "00000000-0000-4000-8000-000000000001",
            executionId: "00000000-0000-4000-8000-000000000002",
            response: { blocks: [], stopReason: "max_tokens" },
            loopResult: {
              ...loop,
              finalText: "途中",
              toolCallRecords: [],
              usage: {
                totalTokens: 1,
                tokensIn: null,
                tokensOut: null,
                cost: null,
              },
            },
          };
        stopButton();
        throw new Error("MASTRA_AGENT_TURN_CANCELLED");
      });
      await send(true);
      expect(mastraMocks.start).toHaveBeenCalledOnce();
      const [request] = mastraMocks.start.mock.calls[0]!;
      expect(JSON.stringify(request)).not.toContain("土台と控え");
      expect(announce).toHaveBeenCalledOnce();
      expect(chatApi.deleteMessage).not.toHaveBeenCalled();
      expect(
        useChatStore.getState().messages.map(({ content }) => content),
      ).toEqual([user.content, original.content, "途中"]);
      expect(savedAssistants().map(([, , content]) => content)).toEqual([
        "途中",
      ]);
      expect(JSON.parse(lastReply().metadata!)).toMatchObject(
        stopped ? { stopped: true } : { output_truncated: true },
      );
      expect(
        saved.mock.calls.map(([id, row]) => [id, row.systemPrompt]),
      ).toEqual([[user.id, request.messages[0].content]]);
    },
  );

  it("除外の設定を読めずに送らなかった再生成は、元の返事も保存済みの行も変えない", async () => {
    const announce = sendWithUnreadableNote(["person"]);
    respond({ finalText: "answer", toolCallRecords: [] });
    await send(true);
    expect(mastraMocks.start).not.toHaveBeenCalled();
    expect(legacy.runAgentLoop).not.toHaveBeenCalled();
    expect(announce).not.toHaveBeenCalled();
    expect(chatApi.deleteMessage).not.toHaveBeenCalled();
    expect(savedAssistants()).toEqual([]);
    expect(useChatStore.getState().messages).toEqual([user, original]);
    expect(useChatStore.getState().error).toBe(
      i18next.t("aiVisibility.unconfirmed"),
    );
  });

  it.each(["閉", "開"])("門が%sの時の Hermes の送信先", async (gate) => {
    mastraMocks.agentOffOpen = gate === "開";
    onTestFinished(() => {
      mastraMocks.agentOffOpen = false;
    });
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "openrouter",
        model: "test-hermes",
        toolProtocolMode: "hermes",
      },
    });
    await send();
    if (gate === "閉") {
      expect(mastraMocks.start).not.toHaveBeenCalled();
      expect(legacy.runAgentLoop).toHaveBeenCalledOnce();
      expect(
        vi.mocked(legacy.runAgentLoop).mock.calls[0]![0].messages.at(-1),
      ).toMatchObject({ role: "user", content: "first" });
      return;
    }
    expect(legacy.runAgentLoop).not.toHaveBeenCalled();
    expect(mastraMocks.start).toHaveBeenCalledOnce();
    const request = mastraMocks.start.mock.calls[0]![0];
    expect(request.route).toMatchObject({
      provider: "openrouter",
      resolvedToolProtocol: "hermes",
    });
    expect(
      parseMastraAgentTurnStartRequest({
        ...request,
        writerSessionId: "writer",
      }),
    ).toMatchObject({ ok: true });
  });

  it.each([
    ["ai-novelist", "spiko_ultra", "v1", null],
    ["openai-compatible", "local-model", "responses", "local"],
  ] as const)(
    "%s の解決済みの API 版と接続先で Agent を開始する",
    async (provider, model, apiVariant, endpointId) => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider,
          model,
          openaiCompatibleEndpoints: [
            {
              id: "local",
              label: "local",
              baseUrl: "http://127.0.0.1:12345",
              apiVariant: "responses",
            },
          ],
        },
      });
      await send();
      expect(mastraMocks.start.mock.calls[0]?.[0].route).toMatchObject({
        provider,
        model,
        apiVariant,
        endpointId,
        resolvedToolProtocol: "native",
      });
      expect(legacy.runAgentLoop).not.toHaveBeenCalled();
    },
  );

  it.each(["x", null])(
    "openai-compatible の解決済み ID がない時は指定先 %s の有無で経路を選ぶ",
    async (endpointId) => {
      const { setChatModelOverride } = useAiSettingsStore.getState();
      setChatModelOverride("local-model", {
        provider: "openai-compatible",
        variant: "responses",
        endpointId,
      });
      onTestFinished(() => setChatModelOverride(null));
      const attempt = vi.spyOn(engine, "createMastraTurnAttempt");
      await send();
      expect(attempt.mock.calls[0]?.[0].route).toMatchObject({
        provider: "openai-compatible",
        toolProtocol: "native",
        resolvedEndpointId: null,
        endpointId,
      });
      if (endpointId === null) {
        expect(mastraMocks.start).not.toHaveBeenCalled();
        expect(legacy.runAgentLoop).toHaveBeenCalledOnce();
      } else {
        expect(mastraMocks.start).toHaveBeenCalledOnce();
        expect(mastraMocks.start.mock.calls[0]![0].route.endpointId).toBe("x");
        expect(legacy.runAgentLoop).not.toHaveBeenCalled();
      }
    },
  );

  it("開始要求の利用者 ID は会話の行と同じで、モデルの履歴には含まない", async () => {
    await send();
    const request = mastraMocks.start.mock.calls[0]![0];
    const userRow = useChatStore
      .getState()
      .messages.find(({ role }) => role === "user")!;
    expect(userRow.id).toBeTruthy();
    expect(request.userMessageId).toBe(userRow.id);
    expect(request.userMessageId).toBe(
      vi.mocked(chatApi.addMessage).mock.calls[0]![3]!.id,
    );
    expect(JSON.stringify(request.messages)).not.toContain(userRow.id);
  });

  async function sendThroughMain(
    main: MainFixture,
    afterProgress?: (progress: MastraAgentTurnProgressPayload) => void,
    regenerate?: boolean,
  ) {
    const { startMastraAgentTurn } = await vi.importActual<
      typeof import("@/lib/mastraAgentTurn")
    >("@/lib/mastraAgentTurn");
    vi.spyOn(events, "sendMainEventToWindow").mockImplementation(
      (_, channel, payload) => {
        if (channel === MASTRA_AGENT_TURN_PROGRESS_EVENT) {
          mastraMocks.listenProgress.mock.lastCall![1](payload);
          afterProgress?.(payload as MastraAgentTurnProgressPayload);
        }
        return true;
      },
    );
    // 書き込みの宣言は Main の試験用の要求から取り、応答は実際の wrapper で解釈する。
    mastraMocks.start.mockImplementationOnce((request, dispatch) => {
      vi.spyOn(bridge, "invoke").mockImplementationOnce(
        async (_, __, guard) => {
          if (!guard?.allow()) throw new Error("dispatch refused");
          return main.start();
        },
      );
      return startMastraAgentTurn(request, dispatch);
    });
    await send(regenerate);
    expect(mastraMocks.start).toHaveBeenCalledOnce();
    return mastraMocks.start.mock.results[0]!
      .value as Promise<MastraAgentTurnStartOutcome>;
  }

  describe.each(["Mastra", "従来の経路"])("%s：出典に使う返答の行", (path) => {
    const SNIPPET = {
      id: "make",
      name: "create_snippet",
      input: { title: "断片", content: "本文" },
    };
    /** スニペットを作る道具を 1 回呼び、`text` で答え終わる回。行の保存と作成を順に控える。 */
    async function run(
      turn: {
        text?: string;
        regenerate?: boolean;
        /** 空の行を置く保存の中で動く。投げると置けない。 */
        onRow?: () => void | Promise<void>;
        create?: () => Promise<void>;
        afterCreate?: () => void;
      } = {},
    ) {
      const order: string[] = [];
      const create = async () => {
        order.push("作成");
        await turn.create?.();
        return { id: "made", title: "断片" };
      };
      const add = vi.mocked(chatApi.addMessage).getMockImplementation()!;
      vi.mocked(chatApi.addMessage).mockImplementation(async (...args) => {
        const [, role, content, extra] = args;
        const update = extra?.replaceReservedAssistant;
        if (role === "assistant" && !update) await turn.onRow?.();
        if (role === "assistant")
          order.push(`${update ? "更新" : "行"}:${content}`);
        return add(...args);
      });
      const answered = () => {
        turn.afterCreate?.();
        return {
          blocks: [{ type: "text" as const, content: turn.text ?? "" }],
          stopReason: "end_turn" as const,
        };
      };
      if (path === "Mastra") {
        const { registerMastraAgentTurnResponder } = await vi.importActual<
          typeof import("./mastraAgentTurnResponder")
        >("./mastraAgentTurnResponder");
        mastraMocks.registerQuestion.mockImplementationOnce(
          registerMastraAgentTurnResponder,
        );
        mastraMocks.listenQuestion.mockResolvedValueOnce(vi.fn());
        const main = fixture(
          [SNIPPET],
          "",
          {
            sendQuestion: (_, question) => {
              const [turnId] = mastraMocks.registerQuestion.mock.lastCall!;
              mastraMocks.listenQuestion.mock.lastCall![0]({
                ...question,
                turnId,
              });
              return true;
            },
          },
          {
            agentSnippetCreate: async () => {
              await create();
              return JSON.stringify({
                entityId: "made",
                undoJournalId: "undo",
              });
            },
          },
        );
        mastraMocks.answerQuestion.mockImplementation((answer) =>
          main.owner.answer(main.context, answer),
        );
        mastraMocks.cancel.mockImplementation(async () => {
          main.stop();
          return { kind: "ok", found: true };
        });
        const sendProvider = main.backend.sendAgentMessage!;
        vi.spyOn(main.backend, "sendAgentMessage")
          .mockImplementationOnce(sendProvider)
          .mockImplementation(async () => JSON.stringify(answered()));
        await sendThroughMain(main, undefined, turn.regenerate);
      } else {
        vi.spyOn(engine, "createMastraTurnAttempt").mockReturnValue(null);
        useChatStore.setState({
          sessionAgentToolsSnapshot: AGENT_TOOLS.filter(
            ({ name }) => name === SNIPPET.name,
          ),
        });
        vi.mocked(legacy.runAgentLoop).mockRestore();
        vi.spyOn(snippets, "agentCreateSnippet").mockImplementation(
          create as never,
        );
        vi.spyOn(chatApi, "sendAgentMessage")
          .mockImplementationOnce(async (_, __, context) => ({
            blocks: [{ type: "tool_use", ...SNIPPET }],
            stopReason: "tool_use",
            agentAuthorityCapabilities: {
              [SNIPPET.id]: {
                capability: "capability",
                executionId: "execution",
                chatMessageId: context!.chatMessageId!,
                mainOwnedProvenanceId: "provenance",
              },
            },
          }))
          .mockImplementation(async () => answered());
        await send(turn.regenerate);
        expect(mastraMocks.start).not.toHaveBeenCalled();
      }
      return order;
    }

    it("作成の前に空の行を置き、答え終えたら同じ行を更新する", async () => {
      expect(await run({ text: "作りました" })).toEqual([
        "行:",
        "作成",
        "更新:作りました",
      ]);
      const [reserved, saved] = savedAssistants();
      expect(saved![3]!.id).toBe(reserved![3]!.id);
      expect(saved![3]!.createdAt).toBe(reserved![3]!.createdAt);
      expect(lastReply()).toMatchObject({
        id: reserved![3]!.id,
        content: "作りました",
      });
    });

    it.each(["", "作りました"])(
      "作り直した返答の本文が「%s」でも、作成に使った行で元の返答を置き換える",
      async (text) => {
        expect(await run({ text, regenerate: true })).toEqual([
          "行:",
          "作成",
          `更新:${text}`,
        ]);
        expect(chatApi.deleteMessage).toHaveBeenCalledExactlyOnceWith(
          original.id,
        );
        expect(
          useChatStore.getState().messages.map(({ content }) => content),
        ).toEqual([user.content, text]);
      },
    );

    it("作成に失敗しても、置いた行をその回の返答にする", async () => {
      const order = await run({
        text: "作れませんでした",
        create: async () => {
          throw new Error("write failed");
        },
      });
      expect(order).toEqual(["行:", "作成", "更新:作れませんでした"]);
      expect(JSON.parse(lastReply().metadata!).tool_calls).toMatchObject([
        { name: SNIPPET.name, resultSummary: expect.stringMatching(/./) },
      ]);
    });

    it("行を置けなければ作らない", async () => {
      vi.spyOn(chatApi, "listMessages").mockResolvedValue([]);
      const order = await run({
        text: "作れませんでした",
        onRow: () => {
          throw new Error("disk full");
        },
      });
      expect(order).toEqual(["更新:作れませんでした"]);
      expect(
        JSON.parse(lastReply().metadata!).tool_calls[0].resultSummary,
      ).toContain("assistant message row could not be reserved: disk full");
    });

    it.each([
      ["行を置く間", false],
      ["行を置く間", true],
      ["作成の後", false],
      ["作成の後", true],
    ])(
      "%sに停止したら、置いた行を停止の返答として更新する（作り直し=%s）",
      async (when, regenerate) => {
        const stop = () => useChatStore.getState().stopGeneration();
        const before = when === "行を置く間";
        const order = await run({
          regenerate,
          ...(before
            ? {
                // 回が止まった後に、行の保存が終わる。
                onRow: async () => {
                  stop();
                  await new Promise((resolve) => setTimeout(resolve, 50));
                },
              }
            : { afterCreate: stop }),
        });
        expect(order).toEqual(["行:", ...(before ? [] : ["作成"]), "更新:"]);
        const saved = savedAssistants().at(-1)![3]!;
        expect(JSON.parse(saved.metadata!)).toMatchObject({ stopped: true });
        expect(vi.mocked(chatApi.deleteMessage).mock.calls).toEqual(
          regenerate ? [[original.id]] : [],
        );
        expect(
          useChatStore
            .getState()
            .messages.filter(({ role }) => role === "assistant")
            .map(({ id }) => id),
        ).toEqual([saved.id]);
      },
    );

    const allowChat = (chat: boolean) =>
      useProjectStore.setState({
        currentProjectId: session.projectId,
        projects: [
          {
            id: session.projectId,
            aiPolicy: JSON.stringify({
              preset: "custom",
              toggles: {
                chat,
                bodyWrite: true,
                knowledgeWrite: true,
                analysis: true,
              },
            }),
          },
        ] as never,
      });
    const stopWith = (cause?: ChatStopCause) =>
      useChatStore.getState().stopGeneration(cause);

    it.runIf(path === "Mastra").each([
      [
        "AI の方針が変わって作者が停止した",
        () => {
          allowChat(false);
          stopWith();
        },
      ],
      [
        "AI の方針で止まり、保存の前に方針が再び許した",
        () => {
          allowChat(false);
          mastraMocks.watchAuthority.mock.lastCall![0]();
          allowChat(true);
        },
      ],
      ["作品を切り替えた", () => stopWith("project_switch")],
      ["作業場を切り替えた", () => stopWith("workspace_switch")],
      ["窓を閉じた", () => stopWith("window_close")],
    ])("作った後に%s回の作り直しは、元の返答を残す", async (_, afterCreate) => {
      const { currentProjectId, projects } = useProjectStore.getState();
      onTestFinished(() =>
        useProjectStore.setState({ currentProjectId, projects }),
      );
      await run({ regenerate: true, afterCreate });
      expect(savedAssistants()).toHaveLength(2);
      expect(chatApi.deleteMessage).not.toHaveBeenCalled();
    });
  });

  function recordedFixture(calls = [writes[0]!]) {
    type StartResult =
      | { kind: "recorded"; runId: string }
      | {
          kind: "unrecorded";
          cause: "write_failed" | "conversation_busy" | "other";
        };
    const recorder = {
      start: vi
        .fn<(key: RunKey) => Promise<StartResult>>()
        .mockResolvedValue({ kind: "recorded", runId: "fixture" }),
      recordResponse: vi.fn(async () => "recorded"),
      interrupt: vi.fn().mockRejectedValue(new Error("busy")),
    };
    onTestFinished(() => {
      for (const [key] of recorder.start.mock.calls) forgetMastraRun(key);
    });
    const runRecording = {
      recordingState: "recording",
      legacyRunRecording: { enabled: true, recorder, lifecycle: { recorder } },
    };
    return { recorder, main: fixture(calls, "", { runRecording }) };
  }

  it.each(["saving", "cleanup", "conversation_busy", "other"] as const)(
    "%s で開始を断られた回は旧経路でも送信しない",
    async (cause) => {
      const { main, recorder } = recordedFixture();
      const error = vi.spyOn(toast, "error").mockReturnValue("test");
      const provider = vi.spyOn(main.backend, "sendAgentMessage");
      if (cause === "saving" || cause === "cleanup") {
        const prior = {
          senderId: main.context.sender.id,
          operationId: "prior",
          projectId: "test-project",
          chatSessionId: "chat",
        };
        registerMastraRun(prior);
        if (cause === "saving")
          watchReturnedMastraRun(prior, main.context, vi.fn());
        else
          rememberMastraClose(prior, {
            forcedCause: "sender-gone",
            quitting: false,
            reason: "provider_error",
          });
        onTestFinished(() => forgetMastraRun(prior));
      } else {
        recorder.start.mockResolvedValueOnce({ kind: "unrecorded", cause });
      }
      await expect(sendThroughMain(main)).rejects.toThrow(
        "MASTRA_AGENT_TURN_FAILED",
      );
      expect(useChatStore.getState().error).toBe(i18next.t("common.error"));
      expect(error).toHaveBeenCalledWith(i18next.t("common.error"));
      expect(recorder.interrupt).toHaveBeenCalledTimes(
        cause === "cleanup" ? 3 : 0,
      );
      expect(recorder.start).toHaveBeenCalledTimes(
        cause === "saving" || cause === "cleanup" ? 0 : 1,
      );
      expect(provider).not.toHaveBeenCalled();
      expect(legacy.runAgentLoop).not.toHaveBeenCalled();
      expect(main.writer).not.toHaveBeenCalled();
    },
  );

  it.each([
    "Error invoking remote method 'mastra_agent_turn_start': Error: MASTRA_AGENT_TURN_FAILED",
    "mastra_agent_turn_start rejected: MASTRA_MEMORY_RUN_MISMATCH",
    "mastra_agent_turn_start rejected: MEMORY_ADMISSION_CLOSED",
    "Error: AGENT_AUDIT_NOT_BEGUN",
  ])("開始失敗時は再送せず内部符号を表示しない: %s", async (message) => {
    const error = vi.spyOn(toast, "error").mockReturnValue("test");
    mastraMocks.start.mockRejectedValueOnce(new Error(message));
    await send();
    expect(savedAssistants()).toEqual([]);
    expect(useChatStore.getState().error).toBe(i18next.t("common.error"));
    expect(error).toHaveBeenCalledWith(i18next.t("common.error"));
    expect(legacy.runAgentLoop).not.toHaveBeenCalled();
  });

  it("開始要求の失敗で途中の返答を保存するときも内部符号を残さない", async () => {
    respond({}, () => {
      reply("A");
      throw new Error("MASTRA_AGENT_TURN_FAILED");
    });
    await send();
    expect(legacy.runAgentLoop).not.toHaveBeenCalled();
    expect(useChatStore.getState().error).toBe(i18next.t("common.error"));
    expect(savedAssistants()).toHaveLength(1);
    const [, , text, extra] = savedAssistants()[0]!;
    expect(text).toBe("A");
    expect(JSON.parse(extra!.metadata!)).toEqual({
      runtime_error: i18next.t("common.error"),
    });
  });

  it("IPC が型付きで返した失敗を内部符号のまま表示しない", async () => {
    const { IpcInvokeError } = await import("@/lib/tauri");
    mastraMocks.start.mockRejectedValueOnce(
      new IpcInvokeError("mastra_agent_turn_start", {
        code: "IPC_BACKEND_UNAVAILABLE",
        message: "IPC_BACKEND_UNAVAILABLE: sendAgentMessage",
        retryable: false,
        outcome: "failed",
      }),
    );
    await send();
    expect(useChatStore.getState().error).toBe(i18next.t("common.error"));
    expect(legacy.runAgentLoop).not.toHaveBeenCalled();
  });

  it.each(["開始前", "開始拒否後"])(
    "Mastra-only の書き換えを%sに断るときは、今回の制限を通知する",
    async (when) => {
      const { ensureAgentRunInterruptTranslations } =
        await import("./agentRunInterruptTranslations");
      ensureAgentRunInterruptTranslations();
      const error = vi.spyOn(toast, "error").mockReturnValue("test");
      useChatStore.setState({
        sessionAgentToolsSnapshot: AGENT_TOOLS.filter(
          ({ name }) => name === "create_foreshadow",
        ),
      });
      if (when === "開始拒否後") {
        vi.spyOn(engine, "createMastraTurnAttempt").mockReturnValueOnce({
          preflight: Promise.resolve(false),
          skip: () => false,
          run: async () => ({ kind: "fallback" }),
          release: vi.fn(),
        });
      }
      await useChatStore
        .getState()
        .sendMessage("書き換えて", undefined, { _mastraOnly: true });
      expect(error).toHaveBeenCalledExactlyOnceWith(
        "今回は、AI が書き換えることはできません。",
      );
      expect(useChatStore.getState().error).toBe(
        i18next.t("agentRunInterrupt.rewriteUnavailable"),
      );
      expect(legacy.runAgentLoop).not.toHaveBeenCalled();
    },
  );

  it.each(["経路非対応", "書換え道具が未受付"])(
    "Mastra-only 送信は %s なら旧経路を使わない",
    async (failure) => {
      useChatStore.setState({
        sessionAgentToolsSnapshot: AGENT_TOOLS.filter(
          ({ name }) => name === "create_foreshadow",
        ),
      });
      if (failure === "経路非対応") {
        useAiSettingsStore.setState({
          settings: {
            ...DEFAULT_AI_SETTINGS,
            provider: "openai-compatible",
            model: session.model,
          },
        });
      }
      await useChatStore
        .getState()
        .sendMessage("first", undefined, { _mastraOnly: true });
      expect(mastraMocks.start).not.toHaveBeenCalled();
      expect(legacy.runAgentLoop).not.toHaveBeenCalled();
      expect(useChatStore.getState().isStreaming).toBe(false);
      expect(useChatStore.getState().error).toBe(
        i18next.t("agentRunInterrupt.rewriteUnavailable"),
      );
    },
  );

  it.each([
    ["道具非対応", "openrouter", "deepseek-r1"],
    ["fusion", "openrouter", "openrouter/fusion"],
  ] as const)(
    "Mastra-only 送信は %s なら通常の送信経路を使う",
    async (_label, provider, model) => {
      setCurrentWorkspaceIdentity({ path: "/dev/workspace", openRevision: 1 });
      useWorkspaceStore.setState({ activeWorkspacePath: "/dev/workspace" });
      useChatStore.setState({
        sessionAgentToolsSnapshot: AGENT_TOOLS.filter(
          ({ name }) => name === "create_foreshadow",
        ),
      });
      useAiSettingsStore.setState({
        settings: { ...DEFAULT_AI_SETTINGS, provider, model },
      });
      const { resolveCurrentChatTurnPolicy } =
        await import("./chatTurnRouting");
      const policy = resolveCurrentChatTurnPolicy({
        agentMode: true,
        ragEnabled: false,
      });
      expect(policy.route?.model).toBe(model);
      expect(policy.useAgentPath).toBe(false);
      expect(policy.agentToolsSuppressed).toBe(_label === "道具非対応");
      const ordinarySend = vi
        .spyOn(chatApi, "sendChatMessageStream")
        .mockImplementation(async (_messages, _thinking, callbacks) => {
          callbacks.onDone({ stopReason: "end_turn" });
          return () => {};
        });
      await useChatStore
        .getState()
        .sendMessage("first", undefined, { _mastraOnly: true });
      expect(ordinarySend).toHaveBeenCalledOnce();
      expect(JSON.stringify(ordinarySend.mock.calls)).not.toContain(
        "create_foreshadow",
      );
      expect(mastraMocks.start).not.toHaveBeenCalled();
      expect(legacy.runAgentLoop).not.toHaveBeenCalled();
      expect(useChatStore.getState().isStreaming).toBe(false);
      expect(useChatStore.getState().error).toBeNull();
    },
  );

  it("CLI の Mastra-only 送信は旧経路へ送らない", async () => {
    setCurrentWorkspaceIdentity({ path: "/dev/workspace", openRevision: 1 });
    useWorkspaceStore.setState({ activeWorkspacePath: "/dev/workspace" });
    useAiSettingsStore.setState({
      settings: { ...DEFAULT_AI_SETTINGS, provider: "cli", model: "codex" },
    });
    const ordinarySend = vi.spyOn(chatApi, "sendChatMessageStream");
    await useChatStore
      .getState()
      .sendMessage("first", undefined, { _mastraOnly: true });
    expect(ordinarySend).not.toHaveBeenCalled();
    expect(legacy.runAgentLoop).not.toHaveBeenCalled();
    expect(useChatStore.getState().error).toBe(
      i18next.t("agentRunInterrupt.rewriteUnavailable"),
    );
  });

  it("読取専用の Mastra-only 送信でも busy なら再送せず、中断記録を閉じない", async () => {
    useChatStore.setState({
      sessionAgentToolsSnapshot: AGENT_TOOLS.filter(
        ({ name }) => name === "get_scene",
      ),
    });
    mastraMocks.start.mockResolvedValueOnce({
      kind: "refused",
      reason: "busy",
    });
    await useChatStore
      .getState()
      .sendMessage("read only", undefined, { _mastraOnly: true });
    expect(mastraMocks.start).toHaveBeenCalledOnce();
    expect(legacy.runAgentLoop).not.toHaveBeenCalled();
    expect(useChatStore.getState().error).toBe(i18next.t("common.error"));
    expect(mastraMocks.notify).not.toHaveBeenCalled();
  });

  it.each([
    ["get_scene", "Scene 'MEMORY_TEST' (12 chars)"],
    ["get_foreshadow_detail", "MEMORY_TEST: 0 setup(s), payoff unset"],
  ] as const)(
    "内部符号に似た名前を読み取った %s の成功の概要は置き換えない",
    async (name, resultSummary) => {
      respond({
        toolCallRecords: [{ ...tool, name, resultSummary }],
      });
      await send();
      expect(
        JSON.parse(lastReply().metadata!).tool_calls[0].resultSummary,
      ).toBe(resultSummary);
    },
  );

  it("質問の回答に符号と同じ文字列が含まれても置き換えない", async () => {
    const resultSummary = JSON.stringify({
      answers: [{ text: "MASTRA_AGENT_TURN_FAILED" }],
    });
    respond({
      toolCallRecords: [{ ...tool, name: "ask_user", resultSummary }],
    });
    await send();
    expect(JSON.parse(lastReply().metadata!).tool_calls[0].resultSummary).toBe(
      resultSummary,
    );
  });

  it("道具の失敗時は内部符号を返答の表示と保存に残さない", async () => {
    const resultSummary = "MASTRA_AGENT_WRITE_RESULT_INVALID";
    respond({ toolCallRecords: [{ ...tool, resultSummary }] });
    await send();
    const metadata = savedAssistants()[0]![3]!.metadata!;
    expect(lastReply().metadata).toBe(metadata);
    expect(JSON.parse(metadata).tool_calls[0].resultSummary).toContain(
      i18next.t("common.error"),
    );
    expect(metadata).not.toContain(resultSummary);
  });

  it.each([true, false])(
    "開始の書込み失敗時は書込みを試みた時にだけ理由を表示する（書込み: %s）",
    async (write) => {
      const { main, recorder } = recordedFixture(write ? [writes[0]!] : []);
      recorder.start.mockResolvedValueOnce({
        kind: "unrecorded",
        cause: "write_failed",
      });
      expect((await sendThroughMain(main)).kind).toBe("completed");
      expect(recorder.interrupt).not.toHaveBeenCalled();
      expect(recorder.start).toHaveBeenCalledOnce();
      expect(main.writer).not.toHaveBeenCalled();
      const { metadata } = lastReply();
      expect(savedAssistants()[0]![3]!.metadata).toBe(metadata);
      const records = JSON.parse(metadata!).tool_calls;
      if (write) {
        const shown = renderToStaticMarkup(
          createElement(ToolCallBlock, { record: records[0] }),
        );
        expect(shown).toContain(`└─ ${MASTRA_WRITE_REFUSED_SUMMARY}`);
      } else {
        expect(records).toEqual([]);
        expect(JSON.stringify(lastReply())).not.toContain(
          MASTRA_WRITE_REFUSED_SUMMARY,
        );
      }
    },
  );

  it("記録中も Main の設定の値は応答と表示に含めない", async () => {
    const { recorder, main } = recordedFixture();
    const outcome = await sendThroughMain(main);
    expect(outcome.kind).toBe("completed");
    expect(recorder.start).toHaveBeenCalledOnce();
    expect(recorder.recordResponse).toHaveBeenCalledTimes(2);
    expect(main.writer).toHaveBeenCalledOnce();
    expect(
      JSON.stringify([outcome, savedAssistants(), lastReply()]),
    ).not.toMatch(/recordingState|unavailable|recording/);
  });

  it("記録の設定がないときの道具の結果と表示", async () => {
    const main = fixture([writes[0]!]);
    await sendThroughMain(main);
    expect(main.writer).toHaveBeenCalledOnce();
    const metadata = savedAssistants()[0]![3]!.metadata;
    expect(metadata).toBe(
      '{"tool_calls":[{"name":"create_foreshadow","params":{"title":"test-1"},"resultSummary":"create_foreshadow completed","tokensUsed":51,"content":{"entityId":"write-1","undoJournalId":"undo-first"},"undoId":"undo-first"}]}',
    );
    expect(lastReply().metadata).toBe(metadata);
    const record = JSON.parse(lastReply().metadata!).tool_calls[0];
    const shown = renderToStaticMarkup(
      createElement(ToolCallBlock, { record }),
    );
    expect(shown).toContain("└─ create_foreshadow completed");
    for (const text of [
      MASTRA_WRITE_REFUSED_SUMMARY,
      MASTRA_REGISTERED_TURN_FAILED,
    ]) {
      expect(metadata).not.toContain(text);
      expect(shown).not.toContain(text);
    }
  });

  it("記録先を利用できないときの道具の結果と表示", async () => {
    const main = fixture([writes[0]!], "", {
      runRecording: {
        recordingState: "unavailable",
        legacyRunRecording: { enabled: false },
        shutdown: async () => undefined,
      },
    });
    const outcome = await sendThroughMain(main);
    expect(outcome.kind).toBe("completed");
    expect(main.writer).not.toHaveBeenCalled();
    expect(savedAssistants()).toHaveLength(1);
    useChatStore.setState({
      messages: await Promise.all(
        vi.mocked(chatApi.addMessage).mock.results.map(({ value }) => value),
      ),
    });
    const { content, metadata } = lastReply();
    expect(content).toBe("done");
    const records = JSON.parse(metadata!).tool_calls;
    expect(records).toMatchObject([
      { resultSummary: MASTRA_WRITE_REFUSED_SUMMARY },
    ]);
    const shown = renderToStaticMarkup(
      createElement(ToolCallBlock, { record: records[0] }),
    );
    expect(shown.split(`└─ ${MASTRA_WRITE_REFUSED_SUMMARY}`)).toHaveLength(2);
    const output = JSON.stringify([outcome, metadata, shown]);
    expect(output).not.toContain(MASTRA_WRITE_REFUSED);
    expect(output).not.toMatch(/recordingState|unavailable|recording/);
  });

  const afterWrite =
    "MASTRA_AGENT_TURN_FAILED: the turn failed after a write request";
  it.each([
    [false, false, D2A_EGRESS_DENIED_MARKER, null],
    [false, true, D2A_EGRESS_DENIED_MARKER, afterWrite],
    [true, true, D2A_EGRESS_DENIED_MARKER, afterWrite],
    [true, false, D2A_EGRESS_DENIED_MARKER, MASTRA_REGISTERED_TURN_FAILED],
    [true, false, "send error", "send error"],
  ] as const)(
    "送信失敗時は旧経路で再送せずエラーを表示する: 登録 %s、書き込み %s、理由 %s",
    async (registered, write, failure, expected) => {
      const { main, recorder } = registered
        ? recordedFixture()
        : { main: fixture([writes[0]!]), recorder: undefined };
      const reservation = vi.spyOn(
        reservations,
        "createAssistantRowReservation",
      );
      const sendProvider = main.backend.sendAgentMessage!;
      const provider = vi.spyOn(main.backend, "sendAgentMessage");
      if (write) provider.mockImplementationOnce(sendProvider);
      provider.mockImplementationOnce(async () => {
        if (expected === MASTRA_REGISTERED_TURN_FAILED) {
          const row = reservation.mock.results[0]!.value;
          await row.before("create_codex_entry", "entry", true);
        }
        throw new Error(failure);
      });
      const fallback = vi.fn();
      const create = engine.createMastraTurnAttempt;
      vi.spyOn(engine, "createMastraTurnAttempt").mockImplementationOnce(
        (...args) => {
          const attempt = create(...args)!;
          const run = attempt.run;
          attempt.run = (context) =>
            run({
              ...context,
              onLegacyFallback() {
                fallback();
                context.onLegacyFallback();
              },
            });
          return attempt;
        },
      );
      const result = sendThroughMain(main);
      if (expected === null) {
        await expect(result).resolves.toEqual({
          kind: "refused",
          reason: "restricted",
        });
      } else {
        await expect(result).rejects.toThrow(expected);
      }
      expect(useChatStore.getState().error).toBe(
        expected === "send error" ? expected : i18next.t("common.error"),
      );
      expect(main.writer).toHaveBeenCalledTimes(Number(write));
      if (registered) expect(recorder!.start).toHaveBeenCalledOnce();
      expect(fallback).toHaveBeenCalledTimes(Number(expected === null));
      expect(legacy.runAgentLoop).not.toHaveBeenCalled();
      if (expected === MASTRA_REGISTERED_TURN_FAILED) {
        const rows = savedAssistants();
        expect(rows).toHaveLength(2);
        expect(rows[1]![3]).toMatchObject({
          id: rows[0]![3]!.id,
          replaceReservedAssistant: true,
          metadata: JSON.stringify({
            runtime_error: i18next.t("common.error"),
          }),
        });
      }
    },
  );

  function abortForAuthority() {
    vi.mocked(shouldAbortMastraTurn).mockReturnValueOnce(true);
    mastraMocks.watchAuthority.mock.lastCall![0]();
  }

  const stopButton = () =>
    useChatStore.getState().stopGeneration("author_stop", "author_button");
  const aborted = {
    toolCallRecords: [],
    stoppedReason: "aborted",
    finalText: "A",
  } as const;

  describe("返答を保存した回の通知", () => {
    const { notify } = mastraMocks;
    beforeEach(() => {
      mastraMocks.notifyEnabled = true;
      notify.mockReset().mockResolvedValue("recorded");
    });
    afterEach(() => {
      mastraMocks.notifyEnabled = false;
      pending.discard();
    });

    it.each(["completed", "author_stop"] as const)(
      "両方の行の保存の後で %s を通知する",
      async (word) => {
        const order: string[] = [];
        const create = vi.spyOn(runWiring, "createTurnAgentRun");
        const save = vi.mocked(chatApi.addMessage).getMockImplementation()!;
        vi.mocked(chatApi.addMessage).mockImplementation(async (...args) => {
          const result = await save(...args);
          order.push(args[1]);
          return result;
        });
        notify.mockImplementation(async ({ event }) => {
          order.push(event);
          return "recorded";
        });
        if (word === "author_stop")
          respond(aborted, () => {
            reply("A");
            stopButton();
          });
        await send();
        expect(create.mock.results[0]!.value?.recorded()).toBe(false);
        const request = mastraMocks.start.mock.calls[0]![0];
        const scope = {
          operationId: request.turnId,
          projectId: session.projectId,
          expectedWorkspacePath: "/workspace",
        };
        expect(order).toEqual(["user", "assistant", "finalizing", "finalized"]);
        expect(notify.mock.calls).toEqual([
          [
            {
              ...scope,
              event: "finalizing",
              word,
              assistantMessageId: savedAssistants()[0]![3]!.id,
            },
          ],
          [{ ...scope, event: "finalized" }],
        ]);
      },
    );

    it.each([
      ["停止ボタン", () => stopButton(), "author_stop", true],
      // stopGeneration() は既定の原因 author_stop で止まる（停止ボタンの印は付かない）。
      [
        "引数なし",
        () => useChatStore.getState().stopGeneration(),
        "author_stop",
        true,
      ],
      ["普通の完了", undefined, "completed", false],
    ] as const)(
      "返答を保存して終わる経路（%s）は、通知の語と行の停止の印を揃える",
      async (_label, stop, word, stopped) => {
        if (stop) {
          respond(aborted, () => {
            reply("A");
            stop();
          });
        } else {
          respond({ finalText: "A", toolCallRecords: [] }, () => reply("A"));
        }
        await send();
        const request = mastraMocks.start.mock.calls[0]![0];
        const scope = {
          operationId: request.turnId,
          projectId: session.projectId,
          expectedWorkspacePath: "/workspace",
        };
        const [, , , extra] = savedAssistants()[0]!;
        expect(JSON.parse(extra!.metadata!).stopped === true).toBe(stopped);
        expect(notify.mock.calls).toEqual([
          [
            {
              ...scope,
              event: "finalizing",
              word,
              assistantMessageId: extra!.id,
            },
          ],
          [{ ...scope, event: "finalized" }],
        ]);
      },
    );

    it("返答待ちに作品を移ったら元の回を放棄し、作品を再び開いた最初の送信を通す", async () => {
      respond(aborted, () => {
        useTreeStore.setState({ projectId: "other-project" });
        abortForAuthority();
      });
      await send();
      expect(savedAssistants()).toEqual([]);
      expect(notify).toHaveBeenCalledExactlyOnceWith({
        event: "closed",
        word: "abandoned",
        operationId: mastraMocks.start.mock.calls[0]![0].turnId,
        projectId: session.projectId,
        expectedWorkspacePath: "/workspace",
      });
      useTreeStore.setState({ projectId: session.projectId });
      respond({ finalText: "A", toolCallRecords: [] });
      await send();
      expect(mastraMocks.start).toHaveBeenCalledTimes(2);
      expect(savedAssistants()).toHaveLength(1);
    });

    it("作品の切替で止めた回は、印つきの行を残し、保存の後に closed の語で閉じる", async () => {
      respond(aborted, () => {
        reply("A");
        useChatStore.getState().stopGeneration("project_switch");
      });
      await send();
      const [, , , extra] = savedAssistants()[0]!;
      expect(JSON.parse(extra!.metadata!).stopped).toBe(true);
      expect(notify).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ event: "closed", word: "project_switch" }),
      );
      expect(notify.mock.invocationCallOrder[0]!).toBeGreaterThan(
        vi.mocked(chatApi.addMessage).mock.invocationCallOrder.at(-1)!,
      );
    });

    it("返事の行を残さない停止の回も、語は原因どおり project_switch で閉じる", async () => {
      respond({ ...aborted, finalText: "" }, () => {
        useChatStore.getState().stopGeneration("project_switch");
      });
      await send();
      expect(savedAssistants()).toHaveLength(0);
      expect(notify).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ event: "closed", word: "project_switch" }),
      );
    });

    it("記録中の回を本文なしで作者が停止し、書込みだけ成功したら保存した行で閉じる", async () => {
      const { main, recorder } = recordedFixture();
      mastraMocks.cancel.mockImplementationOnce(async () => ({
        kind: "ok",
        found: main.stop(),
      }));
      const write = main.writer.getMockImplementation()!;
      main.writer.mockImplementationOnce(() => {
        stopButton();
        return write();
      });
      const order: string[] = [];
      const save = vi.mocked(chatApi.addMessage).getMockImplementation()!;
      vi.mocked(chatApi.addMessage).mockImplementation(async (...args) => {
        const row = await save(...args);
        order.push(row.role);
        return row;
      });
      notify.mockImplementation(async ({ event }) => {
        order.push(event);
        return "recorded";
      });

      const outcome = await sendThroughMain(main);
      expect(recorder.start).toHaveBeenCalledOnce();
      expect(outcome).toMatchObject({
        kind: "completed",
        loopResult: { stoppedReason: "aborted", finalText: "" },
      });
      expect(order).toEqual(["user", "assistant", "finalizing", "finalized"]);
      const [, , content, extra] = savedAssistants()[0]!;
      expect(content).toBe("");
      expect(JSON.parse(extra!.metadata!)).toMatchObject({
        stopped: true,
        tool_calls: [{ name: "create_foreshadow", undoId: "undo-first" }],
      });
      expect(notify.mock.calls[0]![0]).toMatchObject({
        word: "author_stop",
        assistantMessageId: extra!.id,
      });
    });

    it.each([false, true])(
      "再試行を終えた時に一度だけ通知する（破棄: %s）",
      async (discard) => {
        respond({ finalText: "A", toolCallRecords: [] });
        const save = vi.mocked(chatApi.addMessage).getMockImplementation()!;
        vi.mocked(chatApi.addMessage)
          .mockImplementationOnce(save)
          .mockRejectedValueOnce(new Error("busy"));
        await send();
        expect(pending.has()).toBe(true);
        expect(notify).not.toHaveBeenCalled();
        if (discard) {
          expect(pending.discard()).toBe(1);
          expect(pending.discard()).toBe(0);
          await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
          expect(notify).toHaveBeenCalledWith(
            expect.objectContaining({ event: "closed", word: "record_failed" }),
          );
        } else {
          const now = Date.now();
          vi.spyOn(Date, "now").mockReturnValue(now + 301_000);
          await pending.retry();
          expect(savedAssistants()).toHaveLength(2);
          expect(notify.mock.calls.map(([r]) => r.event)).toEqual([
            "finalizing",
            "finalized",
          ]);
        }
      },
    );

    it("保存の再試行中に破棄した回の終端を一度に限る", async () => {
      vi.mocked(chatApi.addMessage).mockRejectedValueOnce(new Error("busy"));
      await send();
      expect(notify).not.toHaveBeenCalled();
      const retry = pending.retry();
      expect(pending.discard()).toBe(1);
      await retry;
      expect(notify).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ event: "closed", word: "record_failed" }),
      );
    });

    it("本文も道具もない回は利用者の行を保存して閉じる", async () => {
      respond({ toolCallRecords: [] });
      await send();
      expect(savedAssistants()).toHaveLength(0);
      expect(notify).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ event: "closed", word: "completed" }),
      );
      expect(chatApi.addMessage).toHaveBeenCalledBefore(notify);
    });

    it("同じ会話の保留を次の Mastra の開始前に通知する", async () => {
      notify
        .mockResolvedValueOnce("unrecorded")
        .mockResolvedValueOnce("unrecorded");
      await send();
      const first = notify.mock.calls.slice();
      expect(first).toHaveLength(2);
      await send();
      expect(notify.mock.calls.slice(2, 4)).toEqual(first);
      expect(notify.mock.invocationCallOrder[3]).toBeLessThan(
        mastraMocks.start.mock.invocationCallOrder[1]!,
      );
    });

    it("再送の待ちの間に停止したら、次の回の開始も送信も出ない", async () => {
      notify
        .mockResolvedValueOnce("unrecorded")
        .mockResolvedValueOnce("unrecorded");
      await send();
      expect(notify).toHaveBeenCalledTimes(2);
      let releaseRetry!: (status: "unrecorded") => void;
      notify.mockReturnValueOnce(
        new Promise<"unrecorded">((resolve) => {
          releaseRetry = resolve;
        }),
      );
      const create = vi.spyOn(runWiring, "createTurnAgentRun");
      const sending = send();
      await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(3), {
        timeout: 5_000,
      });
      stopButton();
      releaseRetry("unrecorded");
      await sending;
      // 前の回の終端は送り続け、次の回は開始の前に止まる（回の記録も作らない）。
      expect(
        notify.mock.calls.slice(2).map(([request]) => request.event),
      ).toEqual(["finalizing", "finalized"]);
      expect(mastraMocks.start).toHaveBeenCalledTimes(1);
      expect(create).not.toHaveBeenCalled();
    });

    it("通知が無効なら採用も再送待ちもしない", async () => {
      mastraMocks.notifyEnabled = false;
      const adopt = vi.spyOn(runWiring, "adoptTurnAgentRun");
      const retry = vi.spyOn(runWiring, "retryTurnTerminals");
      await send();
      expect(adopt).not.toHaveBeenCalled();
      expect(retry).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
    });
  });

  async function failAfterReply(
    stop?: () => void,
    regenerate = false,
    late = false,
  ) {
    let shown: string | undefined;
    respond({ toolCallRecords: [] }, () => {
      reply("A");
      shown = lastReply().content;
      stop?.();
      if (late) reply("A", 3);
      throw new Error("start failed");
    });
    await send(regenerate);
    expect(shown).toBe("A");
    expect(chatApi.deleteMessage).not.toHaveBeenCalled();
    if (regenerate)
      expect(useChatStore.getState().messages).toContainEqual(original);
  }

  function expectStoppedReply() {
    expect(savedAssistants()).toHaveLength(1);
    const [, , content, extra] = savedAssistants()[0]!;
    expect(content).toBe("A");
    expect(lastReply()).toMatchObject({
      id: extra!.id,
      role: "assistant",
      content,
    });
    expect(JSON.parse(lastReply().metadata!)).toMatchObject({ stopped: true });
    expect(JSON.parse(extra!.metadata!)).toMatchObject({ stopped: true });
  }

  function expectEmptyReply() {
    expect(lastReply()).toMatchObject({ role: "assistant", content: "" });
    expect(savedAssistants()).toEqual([]);
  }

  describe("Mastra の途中の本文", () => {
    it.each(["AB", "ABC"])(
      "応答ごとに本文を足し、終わりの本文で置き換えて、返答を 1 回だけ保存する: %s",
      async (finalText) => {
        const shown: string[] = [];
        respond({ finalText, toolCallRecords: [] }, () => {
          reply("A");
          shown.push(lastReply().content);
          reply("B", 3);
          shown.push(lastReply().content);
        });
        await send();
        expect(shown).toEqual(["A", "AB"]);
        expect(lastReply().content).toBe(finalText);
        expect(savedAssistants().map(([, , text]) => text)).toEqual([
          finalText,
        ]);
      },
    );

    it("停止の後に届いた本文は表示しない", async () => {
      let shown: string | undefined;
      respond(aborted, () => {
        reply("A");
        useChatStore.getState().stopGeneration();
        reply("B", 3);
        shown = lastReply().content;
      });
      await send();
      expect(shown).toBe("A");
      expectStoppedReply();
    });

    it.each(["送信", "再生成", "正常な停止"])(
      "停止ボタンで止めた回が失敗すると、途中の本文を「停止しました」の印つきで 1 回保存し、再生成の時は元の返答を残す: %s",
      async (mode) => {
        if (mode === "正常な停止") {
          respond(aborted, () => {
            reply("A");
            stopButton();
          });
          await send();
        } else {
          await failAfterReply(stopButton, mode === "再生成");
        }
        expectStoppedReply();
        expect(lastReply().id).not.toBe(original.id);
        expect(chatApi.deleteMessage).not.toHaveBeenCalled();
      },
    );

    it.each([false, true])(
      "受理後の失敗は途中の返答を作者の行と並べ、元の返答も保つ: 再生成 %s",
      async (regenerate) => {
        vi.spyOn(chatApi, "listMessages").mockResolvedValue([user, original]);
        const prompt = vi
          .spyOn(chatApi, "saveMessagePrompt")
          .mockResolvedValue(undefined);
        await failAfterReply(undefined, regenerate);
        expect(
          vi.mocked(chatApi.addMessage).mock.calls.map(([, role]) => role),
        ).toEqual(regenerate ? ["assistant"] : ["user", "assistant"]);
        expect(lastReply().content).toBe("A");
        expect(JSON.parse(lastReply().metadata!)).toMatchObject({
          runtime_error: "start failed",
        });
        expect(savedAssistants()[0]![3]).toMatchObject({
          id: lastReply().id,
          createdAt: lastReply().createdAt,
          metadata: lastReply().metadata,
        });
        expect(prompt).not.toHaveBeenCalled();
        expect(useChatStore.getState().error).toBeTruthy();
      },
    );

    it("作り直しの失敗は、DB に無い作者の行を同じ ID で補ってから返答を保存する", async () => {
      vi.spyOn(chatApi, "listMessages").mockResolvedValue([]);
      await failAfterReply(undefined, true);
      expect(
        vi
          .mocked(chatApi.addMessage)
          .mock.calls.map(([, role, , extra]) => [role, extra!.id]),
      ).toEqual([
        ["user", user.id],
        ["assistant", lastReply().id],
      ]);
    });

    it.each([false, true])(
      "失敗後の次の送信に作者の文と途中の本文を一度ずつ入れる（再読込 %s）",
      async (reload) => {
        await failAfterReply();
        if (reload) {
          const rows = await Promise.all(
            vi
              .mocked(chatApi.addMessage)
              .mock.results.map(({ value }) => value),
          );
          vi.spyOn(chatApi, "listMessages").mockResolvedValue(rows);
          await useChatStore.getState().selectSession(null);
          await useChatStore.getState().selectSession(session.id);
          useChatStore.setState({
            sessionAgentToolsSnapshot: AGENT_TOOLS.filter(
              ({ name }) => name === tool.name,
            ),
          });
        }
        respond({ finalText: "B", toolCallRecords: [] });
        await useChatStore.getState().sendMessage("second");
        expect(mastraMocks.start.mock.calls[1]![0].messages).toEqual([
          { role: "user", content: "first" },
          { role: "assistant", content: "A" },
          { role: "user", content: "second" },
        ]);
        const saved = vi.mocked(chatApi.addMessage).mock.calls;
        expect(saved.map(([, , text]) => text)).toEqual([
          "first",
          "A",
          "second",
          "B",
        ]);
        expect(saved.map(([, , , extra]) => extra!.id)).toEqual(
          useChatStore.getState().messages.map(({ id }) => id),
        );
      },
    );

    it.each([
      "authority",
      "window_close",
      "project_switch",
      "workspace_switch",
    ] as const)(
      "印の無い停止の回は、原因によらず失敗すると本文を残さない: %s",
      async (cause) => {
        await failAfterReply(
          cause === "authority"
            ? abortForAuthority
            : () => useChatStore.getState().stopGeneration(cause),
        );
        expectEmptyReply();
        expect(
          vi.mocked(chatApi.addMessage).mock.calls.map(([, role]) => role),
        ).toEqual(["user"]);
      },
    );

    it.each([true, false])(
      "受理後に拒否された回は本文の有無によらず再送せず失敗で終わる: 本文 %s",
      async (shown) => {
        respond({ toolCallRecords: [] }, () => {
          if (shown) reply("A");
          return { kind: "refused", reason: "restricted" };
        });
        await send();
        expect(legacy.runAgentLoop).not.toHaveBeenCalled();
        if (shown) {
          expect(useChatStore.getState().error).toBeTruthy();
          expect(lastReply().content).toBe("A");
          expect(savedAssistants().map(([, , text]) => text)).toEqual(["A"]);
        } else {
          expect(useChatStore.getState().error).toBe(i18next.t("common.error"));
          expect(savedAssistants()).toEqual([]);
        }
      },
    );

    it("道具を使った返事は、停止ボタンで止めても道具の記録が残らない（この版の制限）", async () => {
      const toolCallRecords: MastraAgentTurnLoopResult["toolCallRecords"] = [];
      respond({ toolCallRecords }, () => {
        reply("A");
        for (const phase of ["started", "finished"] as const) {
          emitProgress(phase === "started" ? 3 : 4, {
            kind: "tool",
            phase,
            toolCallId: "call-1",
            toolName: "get_scene",
            totalCalls: 1,
            maxCalls: 10,
            tokensUsed: 1,
            tokenBudget: 100,
          });
        }
        stopButton();
        throw new Error("start failed");
      });
      await send();
      expectStoppedReply();
      expect(
        JSON.parse(savedAssistants()[0]![3]!.metadata!),
      ).not.toHaveProperty("tool_calls");
      expect(toolCallRecords).toEqual([]);
    });

    async function historyAfterStop(regenerate: boolean) {
      await failAfterReply(stopButton, regenerate);
      expectStoppedReply();
      respond({ toolCallRecords: [] });
      await useChatStore.getState().sendMessage("second");
      return mastraMocks.start.mock.calls[1]![0].messages.slice(-3);
    }

    it("停止ボタンで止めた回の途中の本文は、次の送信の履歴に入る", async () => {
      expect(await historyAfterStop(false)).toEqual([
        { role: "user", content: "first" },
        { role: "assistant", content: "A" },
        { role: "user", content: "second" },
      ]);
    });

    // 依頼文の行は 1 つなので、元の返答と並ぶ途中の返答は、開き直した後と同じく送らない。
    it("停止ボタンで止めた再生成が元の返答を置き換えない回は、次の送信に元の返答が入る", async () => {
      expect(await historyAfterStop(true)).toEqual([
        { role: "user", content: user.content },
        { role: "assistant", content: original.content },
        { role: "user", content: "second" },
      ]);
    });

    it.each([true, false])(
      "場面の切替で止めた回が失敗しても、途中の本文は残らない（印が無い）: 失敗 %s",
      async (failed) => {
        const stop = () => useChatStore.getState().stopGeneration();
        if (failed) {
          await failAfterReply(stop, false, true);
          expectEmptyReply();
        } else {
          respond(aborted, () => {
            stop();
            reply("A");
          });
          await send();
          expectStoppedReply();
        }
      },
    );

    it("場面の切替後も元の会話にだけ最終結果を保存する", async () => {
      let shown: string | undefined;
      let afterSwitch: unknown;
      respond(aborted, () => {
        reply("A");
        shown = lastReply().content;
        useChatStore.getState().setActiveSceneId("other-scene");
        afterSwitch = useChatStore.getState().messages;
        reply("B", 3);
      });
      await send();
      // callback の中の expect は、失敗しても engine の失敗の枝が受けるので、外で確かめる。
      expect(shown).toBe("A");
      expect(afterSwitch).toEqual([]);
      expect(useChatStore.getState().messages).toEqual([]);
      expect(mastraMocks.cancel).not.toHaveBeenCalled();
      expect(savedAssistants()).toEqual([
        [session.id, "assistant", aborted.finalText, expect.anything()],
      ]);
    });

    it.each([
      ["停止ボタンを押さないときも", false, false],
      ["停止ボタンを権限の変化より先に押すときも", true, false],
      ["権限の変化の後に停止ボタンを押すときも", false, true],
    ] as const)(
      "束縛が外れて完了した回は、%s途中の本文を列に残し、保存しない（この版の制限）",
      async (_label, buttonFirst, buttonLast) => {
        respond({ ...aborted, finalText: "AB" }, () => {
          reply("A");
          if (buttonFirst) stopButton();
          useTreeStore.setState({ projectId: "other-project" });
          abortForAuthority();
          if (buttonLast) stopButton();
        });
        await send();
        expect(lastReply().content).toBe("A");
        expect(savedAssistants()).toEqual([]);
      },
    );

    it("切替の前の静止は、停止した回の完了と保存を待ってから返る", async () => {
      respond(aborted, () => {
        reply("A");
        useChatStore.getState().stopGeneration("project_switch");
      });
      // 保存は呼出しの回数ではなく、解決した後に数える。
      let persisted = 0;
      const addMessage = vi.mocked(chatApi.addMessage).getMockImplementation()!;
      vi.mocked(chatApi.addMessage).mockImplementation(async (...args) => {
        const row = await addMessage(...args);
        if (args[1] === "assistant") {
          await new Promise((resolve) => setTimeout(resolve, 100));
          persisted += 1;
        }
        return row;
      });
      const respondNow = mastraMocks.start.getMockImplementation()!;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      mastraMocks.start.mockImplementation(async (request, dispatch) => {
        const outcome = respondNow(request, dispatch);
        await gate;
        return outcome;
      });
      const sending = send();
      await vi.waitFor(() => expect(mastraMocks.start).toHaveBeenCalled());
      let atFlushEnd: { saved: number; shown: string | undefined } | undefined;
      const flushed = flushStrictQuiescence().then(() => {
        atFlushEnd = {
          saved: persisted,
          shown: lastReply().content,
        };
      });
      release();
      await Promise.all([sending, flushed]);
      expect(atFlushEnd).toEqual({ saved: 1, shown: "A" });
    });

    it("作品の切替で止めた回が失敗しても、途中の本文は残らない（印が無い）", async () => {
      await failAfterReply(
        () => useChatStore.getState().stopGeneration("project_switch"),
        false,
        true,
      );
      expectEmptyReply();
    });

    it("先に権限の変化で止まった回は、後から停止ボタンを押しても残らない", async () => {
      await failAfterReply(
        () => {
          abortForAuthority();
          stopButton();
        },
        false,
        true,
      );
      expectEmptyReply();
    });
  });

  it.each([
    "completed",
    "limit_calls",
    "limit_tokens",
    "limit_questions",
    "aborted",
  ] as const)(
    "%s: 本文なしでも undoId を含む記録を保存する",
    async (stoppedReason) => {
      respond({ stoppedReason });
      await useChatStore.getState().sendMessage("test");
      expect(mastraMocks.start).toHaveBeenCalledOnce();
      expect(savedAssistants()).toEqual([
        [
          session.id,
          "assistant",
          "",
          expect.objectContaining({ recordTimelapse: false }),
        ],
      ]);
      expect(JSON.parse(savedAssistants()[0]![3]!.metadata!)).toEqual({
        tool_calls: [tool],
        ...(stoppedReason === "aborted" ? { stopped: true } : {}),
      });
      expect(
        vi
          .mocked(capture.reserveChatMessageAdds)
          .mock.lastCall![0].map(({ role }) => role),
      ).toEqual(["user"]);
    },
  );

  it("本体が保存した再生成でも、画面は行を保存せず旧返答を消す", async () => {
    respond({ finalText: "new reply", toolCallRecords: [] }, undefined, true);
    await send(true);
    expect(lastReply().content).toBe("new reply");
    expect(chatApi.addMessage).not.toHaveBeenCalled();
    expect(chatApi.deleteMessage).toHaveBeenCalledExactlyOnceWith(original.id);
  });

  it.each(["limit_calls", "limit_tokens", "limit_questions"] as const)(
    "上限（%s）の後に普通に答え終わった再生成は、元の返事を置き換え、次の送信は新しい返事だけを使う",
    async (stoppedReason) => {
      const user = { ...admission.userMessage, createdAt: session.createdAt };
      const original = {
        ...user,
        role: "assistant" as const,
        id: "original",
        content: "old reply",
      };
      useChatStore.setState({ messages: [user, original] });
      respond({ finalText: "new reply", stoppedReason });
      await useChatStore.getState().regenerate(original.id);
      expect(chatApi.deleteMessage).toHaveBeenCalledExactlyOnceWith(
        original.id,
      );
      expect(
        useChatStore.getState().messages.map((message) => message.content),
      ).not.toContain("old reply");
      respond({ finalText: "次の返事" });
      await useChatStore.getState().sendMessage("次の質問");
      const request = mastraMocks.start.mock.calls.at(-1)![0];
      const history: { role: string; content: string }[] = request.messages;
      expect(
        history
          .filter((message) => message.role !== "system")
          .map((message) => message.content),
      ).toEqual([user.content, "new reply", "次の質問"]);
    },
  );

  it.each([
    ["refusal", "completed"],
    ["max_tokens", "completed"],
    ["content_filter", "completed"],
    ["tool_use", "limit_calls"],
  ] as const)(
    "書き込みが済んでいても、普通に答え終わらない再生成（%s）は旧返答を残し、次の送信に入れない",
    async (stopReason, stoppedReason) => {
      const write = {
        name: "update_event",
        params: { id: "e" },
        resultSummary: "Updated event e",
        tokensUsed: 1,
      };
      useChatStore.setState({ messages: [user, original] });
      respond({}, () => ({
        kind: "completed",
        turnId: "00000000-0000-4000-8000-000000000001",
        executionId: "00000000-0000-4000-8000-000000000002",
        response: { blocks: [], stopReason },
        loopResult: {
          ...loop,
          finalText: "途中の本文",
          toolCallRecords: [write],
          stoppedReason,
          usage: {
            totalTokens: 1,
            tokensIn: null,
            tokensOut: null,
            cost: null,
          },
        },
      }));
      await useChatStore.getState().regenerate(original.id);
      expect(chatApi.deleteMessage).not.toHaveBeenCalled();
      expect(
        useChatStore.getState().messages.map(({ content }) => content),
      ).toEqual([user.content, original.content, "途中の本文"]);
      expect(JSON.parse(savedAssistants()[0]![3]!.metadata!)).toEqual({
        tool_calls: [write],
        ...(stopReason === "max_tokens"
          ? { output_truncated: true }
          : { stop_reason: "other" }),
      });
      respond({ finalText: "次の返事" });
      await useChatStore.getState().sendMessage("次の質問");
      const request = mastraMocks.start.mock.calls.at(-1)![0];
      const history: { role: string; content: string }[] = request.messages;
      expect(
        history
          .filter((message) => message.role !== "system")
          .map((message) => message.content),
      ).toEqual([user.content, original.content, "次の質問"]);
    },
  );

  it.each(["", "new reply"])(
    "再生成した本文が「%s」のとき、本文がある場合だけ旧返答を消す",
    async (finalText) => {
      const user = { ...admission.userMessage, createdAt: session.createdAt };
      const original = {
        ...user,
        role: "assistant" as const,
        id: "original",
        content: "old reply",
      };
      useChatStore.setState({ messages: [user, original] });
      respond({ finalText });
      await useChatStore.getState().regenerate(original.id);
      expect(savedAssistants()).toEqual([
        [
          session.id,
          "assistant",
          finalText,
          expect.objectContaining({ id: expect.any(String) }),
        ],
      ]);
      expect(savedAssistants()[0]![3]!.id).not.toBe(original.id);
      if (finalText)
        expect(chatApi.deleteMessage).toHaveBeenCalledExactlyOnceWith(
          original.id,
        );
      else expect(chatApi.deleteMessage).not.toHaveBeenCalled();
    },
  );

  it("保存した空の返答は次の送信に入れず、道具も本文もなければ返答を保存しない", async () => {
    await useChatStore.getState().sendMessage("first");
    expect(savedAssistants()).toHaveLength(1);
    useChatStore.setState({
      messages: await Promise.all(
        vi.mocked(chatApi.addMessage).mock.results.map(({ value }) => value),
      ),
    });
    respond({ toolCallRecords: [] });
    await useChatStore.getState().sendMessage("second");
    expect(mastraMocks.start.mock.calls[1]![0].messages).toEqual([
      { role: "user", content: "first" },
      { role: "user", content: "second" },
    ]);
    expect(savedAssistants()).toHaveLength(1);
  });

  it("Mastra 対象外の回は従来経路で送り、道具だけでは保存しない", async () => {
    useAiSettingsStore.setState({
      settings: { ...DEFAULT_AI_SETTINGS, provider: "openai-compatible" },
    });
    await useChatStore.getState().sendMessage("test");
    expect(mastraMocks.start).not.toHaveBeenCalled();
    expect(legacy.runAgentLoop).toHaveBeenCalledOnce();
    expect(savedAssistants()).toEqual([]);
  });
});

describe("Mastra の途中の本文と会話の束縛", () => {
  async function run(context: MastraTurnExecutionContext, during: () => void) {
    mastraMocks.flushSceneWrites.mockResolvedValue(undefined);
    mastraMocks.registerQuestion.mockResolvedValue(vi.fn());
    mastraMocks.listenProgress.mockResolvedValue(vi.fn());
    mastraMocks.start.mockImplementationOnce((_, dispatch) => {
      expect(dispatch()).toBe(true);
      during();
      return {
        kind: "completed",
        response: { blocks: [{ type: "text", content: "AB" }] },
        loopResult: null,
      };
    });
    const attempt = createMastraTurnAttempt(admission, {
      claimMastraTurn: () => true,
      hasActiveMastraTurn: () => false,
      releaseMastraTurn: vi.fn(),
    })!;
    await attempt.preflight;
    return attempt.run(context);
  }

  function view(
    context: MastraTurnExecutionContext,
    row = context.assistantMessage,
  ) {
    let state = {
      ...useChatStore.getState(),
      activeSessionId: context.chatSessionId,
      messages: [row],
    };
    context.set = vi.fn((update) => {
      state = {
        ...state,
        ...(typeof update === "function" ? update(state) : update),
      };
    });
    context.updateAssistant = holdAgentRows(
      { sessionId: context.chatSessionId },
      admission.userMessage,
      context.assistantMessage,
      context.set,
    ).update;
    return () => state.messages;
  }

  it("Ollama の開始要求には控えに残った図を含めない", async () => {
    const context = executionContext();
    context.route = {
      ...context.route!,
      provider: "ollama",
      toolProtocol: "native",
    };
    context.tools = [{ name: "search_codex" }, { name: "show_figure" }];
    await run(context, () => {});
    expect(mastraMocks.start.mock.calls.at(-1)?.[0]).toMatchObject({
      route: { provider: "ollama", resolvedToolProtocol: "native" },
      tools: ["search_codex"],
    });
  });

  it("会話の束縛が変わった後は、途中の本文を表示しない", async () => {
    const context = executionContext();
    const messages = view(context);
    await run(context, () => {
      reply("A");
      expect(context.set).toHaveBeenCalledOnce();
      expect(messages()[0]!.content).toBe("A");
      context.bindingIsCurrent = () => false;
      vi.mocked(context.set).mockClear();
      reply("B", 3);
      expect(context.set).not.toHaveBeenCalled();
    });
  });

  it("別の会話の一覧には、途中の本文を足さない", async () => {
    const context = executionContext();
    const other = {
      ...context.assistantMessage,
      sessionId: "other",
      id: "other-reply",
      content: "other",
    };
    const messages = view(context, other);
    await run(context, () => {
      reply("A");
      expect(context.set).toHaveBeenCalledOnce();
      expect(messages()).toEqual([other]);
    });
  });

  it("受信の控えには、終わりの本文を 1 回だけ渡す", async () => {
    const context = executionContext();
    await run(context, () => {
      reply("A");
      reply("B", 3);
    });
    expect(context.onResponseText).toHaveBeenCalledExactlyOnceWith("AB");
  });

  it.each(["binding", "turn"])(
    "束縛が変わった後に停止ボタンで止めた回が失敗しても、途中の本文は残らない: %s",
    async (change) => {
      const context = executionContext();
      const messages = view(context);
      await expect(
        run(context, () => {
          reply("A");
          expect(messages()[0]!.content).toBe("A");
          context.isAuthorStopRequested = () => true;
          if (change === "binding") context.bindingIsCurrent = () => false;
          else context.isCurrentTurn = () => false;
          throw new Error("start failed");
        }),
      ).rejects.toThrow("start failed");
      expect(messages()[0]!.content).toBe("");
      expect(context.set).toHaveBeenCalledTimes(2);
    },
  );
});

describe("Mastra attempt terminal cleanup", () => {
  it("does not start when authority changes during listener registration", async () => {
    const runtime = {
      claimMastraTurn: vi.fn(() => true),
      hasActiveMastraTurn: vi.fn(() => false),
      releaseMastraTurn: vi.fn(),
      setStreamCleanup: vi.fn(),
      clearStreamCleanupIf: vi.fn(),
    };
    mastraMocks.flushSceneWrites.mockReset().mockResolvedValue(undefined);
    let selectedModel = "gpt-test";
    mastraMocks.registerQuestion.mockReset().mockImplementation(async () => {
      selectedModel = "gpt-new";
      return vi.fn();
    });
    mastraMocks.listenProgress.mockReset().mockResolvedValue(vi.fn());
    mastraMocks.start.mockReset();

    const attempt = createMastraTurnAttempt(admission, runtime as never)!;
    await attempt.preflight;
    const context = executionContext();
    context.assertAuthority = vi.fn(() => {
      if (selectedModel !== "gpt-test") throw new Error("model changed");
    });
    context.cancelBeforeTransport = vi.fn(() => true);

    await expect(attempt.run(context)).resolves.toEqual({ kind: "cancelled" });
    expect(mastraMocks.start).not.toHaveBeenCalled();
    expect(context.cancelBeforeTransport).toHaveBeenCalledOnce();
  });

  it.each([
    ["scene-write preflight", "preflight"],
    ["listener registration", "listener"],
  ] as const)(
    "falls back and releases after %s failure",
    async (_label, failure) => {
      const runtime = {
        claimMastraTurn: vi.fn(() => true),
        hasActiveMastraTurn: vi.fn(() => false),
        releaseMastraTurn: vi.fn(),
        setStreamCleanup: vi.fn(),
        clearStreamCleanupIf: vi.fn(),
      };
      const unregisterQuestion = vi.fn();
      mastraMocks.flushSceneWrites.mockReset();
      mastraMocks.registerQuestion.mockReset();
      mastraMocks.listenProgress.mockReset();
      if (failure === "preflight") {
        mastraMocks.flushSceneWrites.mockRejectedValueOnce(new Error("flush"));
      } else {
        mastraMocks.flushSceneWrites.mockResolvedValue(undefined);
        mastraMocks.registerQuestion.mockResolvedValue(unregisterQuestion);
        mastraMocks.listenProgress.mockRejectedValueOnce(new Error("listener"));
      }
      const attempt = createMastraTurnAttempt(admission, runtime as never)!;
      await expect(attempt.preflight).resolves.toBe(false);
      const context = executionContext();
      await expect(attempt.run(context)).resolves.toMatchObject({
        kind: "fallback",
      });
      expect(context.onLegacyFallback).toHaveBeenCalledOnce();
      expect(runtime.releaseMastraTurn).toHaveBeenCalledOnce();
      if (failure === "listener")
        expect(unregisterQuestion).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["completed", { kind: "completed", response: { blocks: [] } }],
    ["refused", { kind: "refused", reason: "unsupported" }],
    ["overflow", { kind: "context-window-exceeded", usage: {} }],
    ["invalid response", { kind: "invalid-response" }],
    ["rejected start", new Error("start failed")],
  ] as const)("clears audit and listeners after %s", async (name, result) => {
    _resetPendingAiAuditExecutionsForTests();
    const unregisterQuestion = vi.fn();
    const unregisterProgress = vi.fn();
    mastraMocks.start.mockReset();
    mastraMocks.start.mockImplementation(async () => {
      if (result instanceof Error) throw result;
      return result;
    });
    mastraMocks.registerQuestion
      .mockReset()
      .mockResolvedValue(unregisterQuestion);
    mastraMocks.listenProgress
      .mockReset()
      .mockResolvedValue(unregisterProgress);
    mastraMocks.flushSceneWrites.mockReset().mockResolvedValue(undefined);
    const runtime = {
      claimMastraTurn: vi.fn(() => true),
      hasActiveMastraTurn: vi.fn(() => false),
      releaseMastraTurn: vi.fn(),
      setStreamCleanup: vi.fn(),
      clearStreamCleanupIf: vi.fn(),
    };
    const attempt = createMastraTurnAttempt(admission, runtime as never);
    expect(attempt).not.toBeNull();
    expect(await attempt!.preflight).toBe(false);

    const context = executionContext();
    if (result instanceof Error) {
      await expect(attempt!.run(context)).rejects.toThrow("start failed");
    } else if (
      result.kind === "invalid-response" ||
      result.kind === "context-window-exceeded"
    ) {
      await expect(attempt!.run(context)).rejects.toThrow();
    } else {
      const outcome = await attempt!.run(context);
      expect(outcome.kind).toBe(name === "refused" ? "fallback" : "completed");
      if (name === "refused") {
        expect(context.onLegacyFallback).toHaveBeenCalledOnce();
      }
    }

    expect(_pendingAiAuditExecutionCountForTests()).toBe(0);
    expect(unregisterQuestion).toHaveBeenCalledOnce();
    expect(unregisterProgress).toHaveBeenCalledOnce();
    expect(runtime.releaseMastraTurn).toHaveBeenCalledOnce();
    attempt!.release();
  });

  it.each(["stop", "authority"] as const)(
    "cancels a dispatched turn once on %s and holds the audit until Main settles",
    async (cause) => {
      const controller = new AbortController();
      const context = executionContext();
      context.signal = controller.signal;
      let expired = false;
      context.checkRunningAuthority = () => {
        if (expired) controller.abort();
      };
      const unwatch = vi.fn();
      let notify!: () => void;
      mastraMocks.watchAuthority.mockImplementationOnce(
        (observe: () => void) => {
          notify = observe;
          return unwatch;
        },
      );
      let finish!: () => void;
      mastraMocks.start.mockImplementationOnce((_, dispatch: () => boolean) => {
        expect(dispatch()).toBe(true);
        context.onSendAccepted();
        return new Promise((resolve) => {
          finish = () =>
            resolve({ kind: "completed", response: { blocks: [] } });
        });
      });
      mastraMocks.cancel
        .mockReset()
        .mockResolvedValue({ kind: "ok", found: true });
      const runtime = {
        claimMastraTurn: () => true,
        hasActiveMastraTurn: () => false,
        releaseMastraTurn: vi.fn(),
      };
      const attempt = createMastraTurnAttempt(admission, runtime)!;
      await attempt.preflight;
      const running = attempt.run(context);
      await vi.waitFor(() => expect(context.onSendAccepted).toHaveBeenCalled());
      notify();
      expect(mastraMocks.cancel).not.toHaveBeenCalled();
      if (cause === "stop") controller.abort();
      else expired = true;
      notify();
      notify();
      expect(mastraMocks.cancel).toHaveBeenCalledExactlyOnceWith({
        turnId: admission.turnId,
      });
      expect(_pendingAiAuditExecutionCountForTests()).toBe(1);
      expect(unwatch).not.toHaveBeenCalled();
      finish();
      await running;
      expect(unwatch).toHaveBeenCalledOnce();
      expect(_pendingAiAuditExecutionCountForTests()).toBe(0);
    },
  );

  it("withdraws a queued start when the lease closes admission", async () => {
    const controller = new AbortController();
    const context = executionContext();
    context.signal = controller.signal;
    context.checkRunningAuthority = () => controller.abort();
    mastraMocks.cancel.mockClear();
    mastraMocks.start.mockImplementationOnce((_, dispatch: () => boolean) => {
      expect(dispatch()).toBe(false);
      return { kind: "cancelled-before-dispatch" };
    });
    const attempt = createMastraTurnAttempt(admission, {
      claimMastraTurn: () => true,
      hasActiveMastraTurn: () => false,
      releaseMastraTurn: vi.fn(),
    })!;
    await attempt.preflight;
    await expect(attempt.run(context)).resolves.toEqual({ kind: "cancelled" });
    expect(mastraMocks.cancel).not.toHaveBeenCalled();
    expect(context.onLegacyFallback).not.toHaveBeenCalled();
    expect(_pendingAiAuditExecutionCountForTests()).toBe(0);
  });

  it("Main が門の閉鎖を返すと試行は fallback を返し、次の試行は作らない", async () => {
    _resetPendingAiAuditExecutionsForTests();
    mastraMocks.start.mockReset().mockResolvedValue({
      kind: "refused",
      reason: "gate-closed",
    });
    mastraMocks.registerQuestion.mockReset().mockResolvedValue(vi.fn());
    mastraMocks.listenProgress.mockReset().mockResolvedValue(vi.fn());
    mastraMocks.flushSceneWrites.mockReset().mockResolvedValue(undefined);
    const runtime = {
      claimMastraTurn: vi.fn(() => true),
      hasActiveMastraTurn: vi.fn(() => false),
      releaseMastraTurn: vi.fn(),
      setStreamCleanup: vi.fn(),
      clearStreamCleanupIf: vi.fn(),
    };
    const attempt = createMastraTurnAttempt(admission, runtime as never);
    expect(attempt).not.toBeNull();
    await attempt!.preflight;
    const context = executionContext();

    await expect(attempt!.run(context)).resolves.toEqual({
      kind: "fallback",
      reason: "gate-closed",
    });
    expect(context.onLegacyFallback).toHaveBeenCalledOnce();
    expect(_pendingAiAuditExecutionCountForTests()).toBe(0);
    expect(createMastraTurnAttempt(admission, runtime as never)).toBeNull();
  });
});
