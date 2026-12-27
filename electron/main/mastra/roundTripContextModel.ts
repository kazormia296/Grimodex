import { createAgentLanguageModel } from "./agentLanguageModel.js";
import {
  AgentModelError,
  assertSupportedAgentProvider,
} from "./agentModelPolicy.js";
import type { AgentSend, AgentWireArgs } from "./agentWire.js";

export type RoundTripRequest = Pick<
  AgentWireArgs,
  | "thinking"
  | "effort"
  | "reasoningEnabled"
  | "reasoningEffort"
  | "model"
  | "provider"
  | "apiVariant"
  | "endpointId"
  | "requestMaxOutputTokens"
  | "auditContext"
> &
  Partial<
    Pick<
      AgentWireArgs,
      "systemCacheSegments" | "systemVolatileTail" | "expectedOllamaEndpoint"
    >
  > & {
    messages: (
      | { role: "system"; content: string }
      | { role: "user"; content: string }
      | { role: "assistant"; content: string }
    )[];
    streamId?: string;
  };

/** 未配線。回ごとに元の引数を保持し、SDK の prompt は送信に使わない。 */
export function createRoundTripContextModel(options: {
  request: RoundTripRequest;
  settingsProvider: string | null;
  send: (
    request: RoundTripRequest,
    context: Parameters<AgentSend>[1],
  ) => ReturnType<AgentSend>;
}) {
  const { request, send } = options;
  const provider = assertSupportedAgentProvider(
    request.provider ?? options.settingsProvider,
  );
  let sent = false;
  return createAgentLanguageModel({
    originalTools: [],
    fixedRequestOptions: {
      route: {
        provider,
        model: request.model,
        apiVariant: request.apiVariant,
        endpointId: request.endpointId,
        expectedOllamaEndpoint: request.expectedOllamaEndpoint ?? null,
        thinking: request.thinking,
        effort: request.effort,
        reasoningEnabled: request.reasoningEnabled,
        reasoningEffort: request.reasoningEffort,
        requestMaxOutputTokens: request.requestMaxOutputTokens,
        webSearch: null,
      },
      systemCacheSegments: request.systemCacheSegments ?? null,
      systemVolatileTail: request.systemVolatileTail ?? null,
    },
    assertSendAllowed() {
      if (sent)
        throw new AgentModelError("unsupported-request", "single call only");
      sent = true;
    },
    audit: {
      begin: async () => ({ auditContext: request.auditContext }),
      dispatched: async () => undefined,
      complete: async () => undefined,
      fail: async () => undefined,
    },
    send: (_converted, context) => send(request, context),
  });
}
