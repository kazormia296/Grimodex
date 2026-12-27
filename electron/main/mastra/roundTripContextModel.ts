import { createAgentLanguageModel } from "./agentLanguageModel.js";
import {
  AgentModelError,
  assertRoundTripProvider,
} from "./agentModelPolicy.js";
import type { AgentAuditSink, AgentSend, AgentWireArgs } from "./agentWire.js";

export type RoundTripOptions = Pick<
  AgentWireArgs,
  "model" | "provider" | "endpointId" | "requestMaxOutputTokens"
> &
  Partial<
    Pick<
      AgentWireArgs,
      | "thinking"
      | "effort"
      | "reasoningEnabled"
      | "reasoningEffort"
      | "apiVariant"
      | "systemCacheSegments"
      | "systemVolatileTail"
      | "expectedOllamaEndpoint"
    >
  > & { streamId?: string };

export type RoundTripRequest = RoundTripOptions &
  Pick<AgentWireArgs, "auditContext"> & {
    messages: (
      | { role: "system"; content: string }
      | { role: "user"; content: string }
      | { role: "assistant"; content: string }
    )[];
  };

export function createRoundTripLanguageModel(options: {
  request: RoundTripOptions & Partial<Pick<RoundTripRequest, "messages">>;
  settingsProvider: string | null;
  audit: AgentAuditSink;
  send: AgentSend;
}) {
  const { request } = options;
  const provider = assertRoundTripProvider(
    request.provider ?? options.settingsProvider,
  );
  let sent = false;
  return createAgentLanguageModel({
    originalTools: [],
    fixedRequestOptions: {
      roundTrip: true,
      route: {
        provider,
        model: request.model,
        apiVariant: request.apiVariant ?? null,
        endpointId: request.endpointId,
        expectedOllamaEndpoint: request.expectedOllamaEndpoint ?? null,
        thinking: request.thinking ?? null,
        effort: request.effort ?? null,
        reasoningEnabled: request.reasoningEnabled ?? null,
        reasoningEffort: request.reasoningEffort ?? null,
        requestMaxOutputTokens: request.requestMaxOutputTokens,
        webSearch: null,
      },
      systemCacheSegments: request.systemCacheSegments ?? null,
      systemVolatileTail: request.systemVolatileTail ?? null,
    },
    // 元の履歴があれば、SDK による結合を監査にも送信にも反映しない。
    prepareSend(args) {
      return request.messages ? { ...args, messages: request.messages } : args;
    },
    assertSendAllowed() {
      if (sent)
        throw new AgentModelError("unsupported-request", "single call only");
      sent = true;
    },
    audit: options.audit,
    send: options.send,
  });
}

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
  return createRoundTripLanguageModel({
    request,
    settingsProvider: options.settingsProvider,
    audit: {
      begin: async () => ({ auditContext: request.auditContext }),
      dispatched: async () => undefined,
      complete: async () => undefined,
      fail: async () => undefined,
    },
    send: (_converted, context) => send(request, context),
  });
}
