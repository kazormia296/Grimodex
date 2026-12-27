import { createAgentLanguageModel } from "./agentLanguageModel.js";
import {
  AgentModelError,
  assertSupportedAgentProvider,
} from "./agentModelPolicy.js";
import type { AgentAuditSink, AgentSend, AgentWireArgs } from "./agentWire.js";

type ChatOptions = Pick<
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
> &
  Partial<
    Pick<
      AgentWireArgs,
      "systemCacheSegments" | "systemVolatileTail" | "expectedOllamaEndpoint"
    >
  > & { streamId?: string };

type ChatArgs = ChatOptions & Pick<AgentWireArgs, "messages" | "auditContext">;

/** 未配線。履歴は model の prompt、監査相関は begin の結果だけから受け取る。 */
export function createRoundTripAlphaModel(options: {
  request: ChatOptions;
  settingsProvider: string | null;
  audit: AgentAuditSink;
  send: (
    args: ChatArgs,
    context: Parameters<AgentSend>[1],
  ) => ReturnType<AgentSend>;
}) {
  const { request } = options;
  const provider = assertSupportedAgentProvider(
    request.provider ?? options.settingsProvider,
  );
  let sent = false;
  return createAgentLanguageModel({
    originalTools: [],
    audit: options.audit,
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
    send(args, context) {
      // 逐次・inline の提供元未指定と、単発・inline の key 不在を区別する。
      return options.send(
        {
          messages: args.messages,
          thinking: args.thinking,
          effort: args.effort,
          reasoningEnabled: args.reasoningEnabled,
          reasoningEffort: args.reasoningEffort,
          provider: request.provider === null ? null : args.provider,
          model: args.model,
          apiVariant: args.apiVariant,
          endpointId: args.endpointId,
          ...("systemCacheSegments" in request && {
            systemCacheSegments: args.systemCacheSegments,
          }),
          ...("systemVolatileTail" in request && {
            systemVolatileTail: args.systemVolatileTail,
          }),
          ...("expectedOllamaEndpoint" in request && {
            expectedOllamaEndpoint: args.expectedOllamaEndpoint,
          }),
          ...(args.requestMaxOutputTokens !== undefined && {
            requestMaxOutputTokens: args.requestMaxOutputTokens,
          }),
          ...(request.streamId !== undefined && { streamId: request.streamId }),
          auditContext: args.auditContext,
        },
        context,
      );
    },
  });
}
