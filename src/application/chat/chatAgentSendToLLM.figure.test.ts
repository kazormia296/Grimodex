import { expect, it, vi } from "vitest";
import { createInputTokenDriftTotals } from "@/features/ai-usage/inputTokenDrift";
import { resolveChatTurnRoute } from "@/features/chat/turn/resolveTurnRoute";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { createAgentSendToLLM } from "./chatAgentSendToLLM";
import { finalizeChatTurnPayload } from "./chatTurnPayload";

vi.mock("@/../electron/shared/chatFigureAvailability", () => ({
  CHAT_FIGURES_OPEN: true,
}));
vi.mock("./chatTurnPayload", () => ({ finalizeChatTurnPayload: vi.fn() }));

const route = resolveChatTurnRoute({
  surface: "agent",
  activeSettings: {
    ...DEFAULT_AI_SETTINGS,
    provider: "anthropic",
    model: "claude-sonnet-4-6",
  },
  taskEffort: "high",
});
const tools = [
  {
    name: "get_scene",
    description: "場面を取得",
    inputSchema: { type: "object" as const, properties: {}, required: [] },
  },
];

it.each([
  "ollama",
  "openai-compatible",
  "sakana",
  "ai-novelist",
  "hermes",
] as const)(
  "同じ snapshot でも %s へ切替後は図を宣言しない",
  async (target) => {
    const sendAgentMessage = vi
      .fn()
      .mockResolvedValue({ blocks: [], stopReason: "end_turn" });
    const snapshot = [...tools, { ...tools[0]!, name: "show_figure" }];
    const switched =
      target === "hermes"
        ? { ...route, toolProtocol: "hermes" as const }
        : { ...route, provider: target };
    for (const turnRoute of [route, switched]) {
      await createAgentSendToLLM({
        turnRoute,
        xprov: null,
        agentRole: undefined,
        chatModelOverride: null,
        turnProjectId: "project",
        sendTurnId: "turn",
        assistantMessageId: "assistant",
        agentThinkingParams: {},
        systemCacheSegmentsForAgent: undefined,
        agentApiVariant: null,
        webSearchConfig: null,
        systemVolatileTailForAgent: undefined,
        currentProvider: turnRoute.provider,
        chatApi: { sendAgentMessage },
        getSystemPrompt: () => "system",
        assertTurnAuthority: vi.fn(),
        isSessionVisible: () => true,
        retirePriorCapture: vi.fn(),
        cancelBeforeTransport: () => false,
        setSentSystemPrompt: vi.fn(),
        setSentContextTokenCount: vi.fn(),
        set: vi.fn(),
        notifyAccepted: vi.fn(),
        transitionToAgentRunning: vi.fn(),
        markTransportStarted: vi.fn(),
        canScheduleQuiescenceMutation: () => true,
        shouldAbortTurn: () => false,
        getParentAuditExecutionId: () => null,
        getSignal: () => new AbortController().signal,
        setParentAuditExecutionId: vi.fn(),
        getParentInputTokenDrift: createInputTokenDriftTotals,
        setParentInputTokenDrift: vi.fn(),
      })([{ role: "user", content: "次の場面" }], snapshot);
    }
    expect(sendAgentMessage.mock.calls.map((call) => call[1])).toEqual([
      snapshot,
      tools,
    ]);
    expect(snapshot).toHaveLength(2);
    expect(finalizeChatTurnPayload).toHaveBeenLastCalledWith(
      expect.objectContaining({ tools }),
    );
  },
);
