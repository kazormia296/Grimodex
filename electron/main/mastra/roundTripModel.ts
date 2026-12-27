import type { JSONValue, LanguageModel } from "ai";

type LanguageModelV4 = Extract<LanguageModel, { specificationVersion: "v4" }>;
type CallOptions = Parameters<LanguageModelV4["doGenerate"]>[0];
type RoundTripMessage = {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
};

export type RoundTripMatcher = (
  original: readonly RoundTripMessage[],
  prompt: CallOptions["prompt"],
) => boolean;

export const strictRoundTripMatcher: RoundTripMatcher = (original, prompt) => {
  if (original.length !== prompt.length) return false;
  return original.every((message, index) => {
    const candidate = prompt[index];
    if (!candidate || candidate.role !== message.role) return false;
    if (message.role === "system")
      return (
        candidate.role === "system" && candidate.content === message.content
      );
    return (
      candidate.role === message.role &&
      candidate.content.length === 1 &&
      candidate.content[0]?.type === "text" &&
      candidate.content[0].text === message.content
    );
  });
};

export function createRoundTripModel<
  Request,
  Response extends JSONValue,
  AuditContext extends JSONValue,
>(options: {
  readonly messages: readonly RoundTripMessage[];
  readonly request: Request;
  readonly auditContext: AuditContext;
  readonly send: (request: Request) => Promise<Response>;
  readonly sink: (context: AuditContext) => AuditContext;
  readonly matcher?: RoundTripMatcher;
}) {
  const matcher = options.matcher ?? strictRoundTripMatcher;
  const model = {
    specificationVersion: "v4" as const,
    provider: "grimodex-round-trip",
    modelId: "round-trip",
    supportedUrls: {},
    async doGenerate(callOptions: CallOptions) {
      if (!matcher(options.messages, callOptions.prompt))
        throw new Error("prompt mismatch");
      const response = await options.send(options.request);
      return {
        content: [],
        finishReason: { unified: "other", raw: "round-trip" },
        usage: {
          inputTokens: {
            total: undefined,
            noCache: undefined,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: {
            total: undefined,
            text: undefined,
            reasoning: undefined,
          },
        },
        warnings: [],
        providerMetadata: {
          roundTrip: { response, auditContext: options.auditContext },
        },
        request: { body: undefined },
      };
    },
    async doStream(callOptions: CallOptions) {
      if (!matcher(options.messages, callOptions.prompt))
        throw new Error("prompt mismatch");
      const response = await options.send(options.request);
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "other", raw: "round-trip" },
              usage: {
                inputTokens: {
                  total: undefined,
                  noCache: undefined,
                  cacheRead: undefined,
                  cacheWrite: undefined,
                },
                outputTokens: {
                  total: undefined,
                  text: undefined,
                  reasoning: undefined,
                },
              },
              providerMetadata: {
                roundTrip: { response, auditContext: options.auditContext },
              },
            });
            controller.close();
          },
        }),
      };
    },
  } as unknown as LanguageModelV4;
  return { model };
}
