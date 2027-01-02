import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  dispatchInvoke,
  type NapiBackendLike,
} from "../../shared/ipcContract.js";
import {
  createRecordingAudit,
  loadMastraForTest,
} from "./agentModel.testSupport.js";
import type {
  MastraAgentRuntime,
  MastraAgentTurnInput,
} from "./agentRuntime.js";
import type {
  AgentRoute,
  AgentWireMessage,
  AgentWireResponse,
  AgentWireToolDefinition,
} from "./agentWire.js";

// Electron の試験には renderer の @ alias がない。chatApi の保存・監査は使わない。
const { invoke, auditApi, checkSendExclusions, allowSend } = vi.hoisted(() => ({
  invoke: vi.fn(),
  auditApi: {
    beginAiAuditExecution: async (input: unknown) => input,
    markAiAuditDispatched: vi.fn(),
    completeAiAuditExecution: vi.fn(),
    failAiAuditExecution: vi.fn(),
    cancelAiAuditExecution: vi.fn(),
  },
  checkSendExclusions: vi.fn(),
  allowSend: vi.fn(() => true),
}));
vi.mock("@/lib/tauri", () => ({ invoke }));
vi.mock("@/db/client", () => ({}));
vi.mock("@/db/schema", () => ({}));
vi.mock("@/features/timelapse/captureChat", () => ({}));
vi.mock("@/lib/prosemirror", () => ({}));
vi.mock("@/features/semantic-search/scheduler", () => ({}));
vi.mock("@/features/ime/workspaceScope", () => ({}));
vi.mock("@/application/chat/pendingCompletedTurnPersistence", () => ({}));
vi.mock("../../../src/features/chat/chatTypedWrites", () => ({}));
vi.mock("../../../src/features/chat/chatHistoryApi", () => ({}));
vi.mock("../../../src/features/chat/chatContentGeneration", () => ({}));
vi.mock("@/runtime/runtimeDocumentTarget", () => ({}));
vi.mock("../../../src/features/ai-audit/projectScope", () => ({}));
// 送信前の照合と最後の送信は本物を通す。DB と画面の状態を読む所だけを「除外なし」にする。
vi.mock("../../../src/features/ai-context/sendExclusion", () => ({
  checkSendExclusions,
}));
vi.mock("@/features/ai-context/checkedSend", () =>
  vi.importActual("../../../src/features/ai-context/checkedSend"),
);
// 見せ方の確かめは、この試験の対象ではない。送信の経路と許可だけを通す（電子の試験は @/ を解けない）。
vi.mock("@/features/ai-context/sendVisibilityGuard", () => ({
  createSendVisibilityGuard: () => ({
    begin: () => undefined,
    freeze: () => undefined,
    unchanged: () => true,
  }),
  beginVisibilityGate: (_guard: unknown, allowDispatch?: () => boolean) => ({
    allow: () => allowDispatch?.() ?? true,
    mapError: (error: unknown): never => {
      throw error;
    },
  }),
}));
vi.mock("@/features/ai-audit/api", () => auditApi);
vi.mock("@/features/ai-audit/transportContext", () =>
  vi.importActual("../../../src/features/ai-audit/transportContext"),
);
vi.mock("@/features/ai-audit/orderedStreamAudit", () => ({}));
vi.mock("@/features/codex/context/codexExclusionCheck", () => ({
  AiVisibilityUnconfirmedError: class extends Error {},
}));
vi.mock("@/lib/debugLog", () => ({ debugLog: { warn: vi.fn() } }));
vi.mock("@/../electron/shared/agentToolFailure", () =>
  vi.importActual("../../shared/agentToolFailure.js"),
);
vi.mock("@/../electron/shared/aiRequestStop", () =>
  vi.importActual("../../shared/aiRequestStop.js"),
);
vi.mock("../../../src/features/chat/singleShotTransport", () => ({
  resolveChatAuditRoute: vi.fn(),
  chatAuditRouteCoverage: vi.fn(),
}));
vi.mock("../../../src/features/chat/lazyTransportApi", () => ({
  loadAiAuditRuntime: async () => ({
    ...(await vi.importActual(
      "../../../src/features/ai-audit/transportContext",
    )),
    ...auditApi,
    resolveChatAuditRoute: vi.fn(),
    auditRequestFromChatArgs: vi.fn(),
    chatAuditRouteCoverage: vi.fn(),
    beforeIpcDispatchDetails: vi.fn(),
    ...(await vi.importActual("../../../src/features/ai-context/checkedSend")),
    ...(await vi.importActual(
      "../../../src/features/chat/chatStreamTransport",
    )),
  }),
}));
vi.mock("../../../src/features/chat/contextBuilder", () => ({
  ensureTokenizer: async () => undefined,
  countTokens: (text: string) => text.length,
}));

type Style = { style: "chat" | "responses" };
interface Scene {
  id: string;
  strip?: boolean;
  history?: unknown;
  tokenBudget?: number;
  script(route: Style): AgentWireResponse[];
  results: Record<string, { ok?: unknown; err?: string; summary?: string }>;
}

// renderer の既存の台本だけを読み、fixture を採取する試験は実行しない。
const scenarios = await vi.importActual<{
  scenesFor(route: Style): Scene[];
  buildAgentMsgs(strip: boolean, history: unknown): AgentWireMessage[];
  buildMastraMessages(
    strip: boolean,
    history: unknown,
  ): MastraAgentTurnInput["messages"];
  RAW_HISTORY: unknown;
  SYSTEM_PROMPT: string;
  SMALL_TOOLS: AgentWireToolDefinition[];
  DEFAULT_TOKEN_BUDGET: number;
}>("../../../src/features/chat/agent/mastraAdapterScenarios.testSupport");
const { runAgentLoop } = await vi.importActual<{
  runAgentLoop(input: {
    messages: AgentWireMessage[];
    tools: AgentWireToolDefinition[];
    tokenBudget: number;
    sendToLLM(
      messages: AgentWireMessage[],
      tools: AgentWireToolDefinition[],
    ): Promise<AgentWireResponse>;
    executeTool(name: string, id: string): Promise<unknown>;
    onProgress(): void;
    onTextChunk(): void;
    callLimitMessage: string;
    tokenBudgetMessage: string;
  }): Promise<unknown>;
}>("../../../src/features/chat/agent/agentLoop");
const { sendAgentMessage } = await vi.importActual<{
  sendAgentMessage(...args: unknown[]): Promise<AgentWireResponse>;
}>("../../../src/features/chat/chatApi");

const transport = {
  expectedWorkspacePath: "/workspace",
  projectId: "proj-1",
  operationId: "turn-1",
  parentExecutionId: null,
  pathId: "chat_agent_main",
  chatMessageId: "asst-1",
};

// AI のべりすと legacy は道具を使えないため Agent の回は適用外。
const routes = [
  ["ollama", "qwen3", null],
  ["openai-compatible", "fixture-model", null],
  ["openai-compatible", "fixture-model", "responses"],
  ["sakana", "fugu", null],
  ["sakana", "fugu", "responses"],
  ["ai-novelist", "spiko_ultra", "v1"],
] as const;

function fakeNative(script: AgentWireResponse[]) {
  const calls: string[] = [];
  return {
    calls,
    async sendAgentMessage(args: unknown) {
      // 旧 loop は送信後も messages に追記するので、呼出し時点で bytes を固定する。
      const response = script[calls.length];
      calls.push(JSON.stringify(args));
      if (!response) throw new Error("台本にない送信");
      return JSON.stringify(response);
    },
  };
}

describe("Agent の回：旧 loop と Mastra の Native 第 1 引数", () => {
  let runtime: MastraAgentRuntime;
  beforeAll(async () => {
    await loadMastraForTest();
    const { createMastraAgentRuntime } = await import("./agentRuntime.js");
    runtime = createMastraAgentRuntime();
  });
  afterAll(async () => {
    const { guard } = await loadMastraForTest();
    guard.restore();
    expect(guard.external()).toEqual([]);
  });

  for (const [provider, model, apiVariant] of routes) {
    const style: Style = {
      style: apiVariant === "responses" ? "responses" : "chat",
    };
    const route: AgentRoute = {
      provider,
      model,
      apiVariant,
      endpointId: provider === "openai-compatible" ? "fixture-endpoint" : null,
      expectedOllamaEndpoint:
        provider === "ollama" ? "http://127.0.0.1:11434" : null,
      thinking: null,
      effort: null,
      reasoningEnabled: null,
      reasoningEffort: null,
      webSearch: null,
      requestMaxOutputTokens: 8000,
      resolvedToolProtocol: "native",
    };
    it.each(scenarios.scenesFor(style))(
      `${provider}/${apiVariant ?? "chat"} / $id`,
      async (scene) => {
        const script = scene.script(style);
        const legacy = fakeNative(script);
        const mastra = fakeNative(script);
        const strip = scene.strip ?? true;
        const history = scene.history ?? scenarios.RAW_HISTORY;
        const tokenBudget = scene.tokenBudget ?? scenarios.DEFAULT_TOKEN_BUDGET;
        const tools = scenarios.SMALL_TOOLS;
        const settings = {
          provider,
          model,
          openaiCompatibleEndpoints: route.endpointId
            ? [{ id: route.endpointId }]
            : [],
        };
        const backend: Partial<NapiBackendLike> = {
          getAiSettings: async () => JSON.stringify(settings),
          sendAgentMessage: legacy.sendAgentMessage,
        };
        checkSendExclusions.mockReset().mockResolvedValue(allowSend);
        allowSend.mockClear();
        const sendSources = {
          projectId: transport.projectId,
          codexIds: [],
          without: vi.fn(),
          announce: vi.fn(),
        };
        invoke.mockImplementation(
          async (
            command: string,
            args: Record<string, unknown>,
            guard?: { allow(): boolean; cancelledValue: unknown },
          ) => {
            // 本物の invoke と同じく、送る直前に許可を読む。
            if (guard && !guard.allow()) return guard.cancelledValue;
            const result = await dispatchInvoke(command, args, {
              backend: backend as NapiBackendLike,
              shell: {},
              secrets: { resolveApiKeyForRequest: () => "" },
            });
            if (!result.ok) throw new Error(result.error);
            return result.value;
          },
        );
        await runAgentLoop({
          messages: scenarios.buildAgentMsgs(strip, history),
          tools: structuredClone(tools),
          tokenBudget,
          callLimitMessage: "CALL_LIMIT",
          tokenBudgetMessage: "TOKEN_LIMIT",
          onProgress: () => {},
          onTextChunk: () => {},
          sendToLLM: (messages, definitions) =>
            sendAgentMessage(
              messages,
              definitions,
              {
                ...transport,
                executionId: `exec-${legacy.calls.length}`,
                sendSources,
              },
              undefined,
              undefined,
              apiVariant,
              null,
              undefined,
              model,
              null,
              null,
              route.requestMaxOutputTokens,
              provider,
              route.endpointId,
              route.resolvedToolProtocol,
              route.expectedOllamaEndpoint,
            ),
          executeTool: async (name, toolCallId) => {
            const result = scene.results[name];
            return {
              name,
              toolCallId,
              content: result.ok,
              summary: result.err ?? result.summary ?? "ok",
              error: result.err,
              tokensUsed: 5,
            };
          },
        });
        expect(legacy.calls).toHaveLength(script.length);
        // 送信ごとに、組み立ての前と送る直前の 2 回照合し、許可を読んでから送る。
        expect(checkSendExclusions).toHaveBeenCalledTimes(script.length * 2);
        expect(allowSend).toHaveBeenCalledTimes(script.length * 2);
        expect(sendSources.without).not.toHaveBeenCalled();
        expect(sendSources.announce).not.toHaveBeenCalled();
        expect(JSON.parse(legacy.calls[0])).toMatchObject(route);

        await runtime.runTurn({
          instructions: scenarios.SYSTEM_PROMPT,
          messages: scenarios.buildMastraMessages(strip, history),
          route,
          systemCacheSegments: null,
          systemVolatileTail: null,
          signal: new AbortController().signal,
          audit: createRecordingAudit(transport),
          send: async (args) => JSON.parse(await mastra.sendAgentMessage(args)),
          toolNames: tools.map(({ name }) => name),
          toolDefinitions: tools,
          tokenBudget,
          countTokens: (text) => text.length,
          bindings: tools.map(({ name, description }) => ({
            name,
            description,
            execute: async () => {
              const result = scene.results[name];
              if (result.err) throw new Error(result.err);
              const summary = result.summary ?? "ok";
              return {
                text: result.ok == null ? summary : JSON.stringify(result.ok),
                summary,
                tokensUsed: 5,
              };
            },
          })),
        });
        expect(mastra.calls).toEqual(legacy.calls);
      },
    );
  }
});
