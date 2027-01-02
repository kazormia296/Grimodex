import type { AgentAuditSink, AgentSend, AgentWireArgs } from "./agentWire.js";
import {
  createRoundTripLanguageModel,
  type RoundTripOptions,
  type RoundTripRequest,
} from "./roundTripContextModel.js";

type ChatArgs = RoundTripOptions &
  Pick<AgentWireArgs, "messages" | "auditContext">;

/** 未配線。元の履歴があるときは SDK による結合を送信に反映しない。 */
export function createRoundTripAlphaModel(options: {
  request: RoundTripOptions & Partial<Pick<RoundTripRequest, "messages">>;
  settingsProvider: string | null;
  audit: AgentAuditSink;
  send: (
    args: ChatArgs,
    context: Parameters<AgentSend>[1],
  ) => ReturnType<AgentSend>;
}) {
  const { request } = options;
  return createRoundTripLanguageModel({
    ...options,
    send(args, context) {
      const required = {
        messages: args.messages,
        provider: request.provider === null ? null : args.provider,
        model: args.model,
        endpointId: args.endpointId,
        auditContext: args.auditContext,
      };
      const fields = {
        ...required,
        thinking: args.thinking,
        effort: args.effort,
        reasoningEnabled: args.reasoningEnabled,
        reasoningEffort: args.reasoningEffort,
        apiVariant: args.apiVariant,
        systemCacheSegments: args.systemCacheSegments,
        systemVolatileTail: args.systemVolatileTail,
        expectedOllamaEndpoint: args.expectedOllamaEndpoint,
        requestMaxOutputTokens: args.requestMaxOutputTokens,
        streamId: request.streamId,
      } satisfies ChatArgs;
      // 元の key 順と省略を保つ。履歴と監査相関は呼び手の設定にない場合も必要。
      const entries = Object.keys(request)
        .filter((key): key is keyof typeof fields => Object.hasOwn(fields, key))
        .map((key) => [key, fields[key]]);
      return options.send(
        { ...Object.fromEntries(entries), ...required },
        context,
      );
    },
  });
}
