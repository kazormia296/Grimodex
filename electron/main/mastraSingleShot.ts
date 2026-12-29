import type { NapiBackendLike } from "../shared/ipcContract.js";
import { AI_REQUEST_STOPPED_BY_USER } from "../shared/aiRequestStop.js";
import { mainRoundTripStreamTap } from "./roundTripStreamTap.js";
import { isRecord } from "./agentToolInputDigest.js";
import {
  loadMastraRoundTrip,
  type MastraRoundTripInput,
} from "./mastraAgentLoader.js";

/** 1 往復の送信の結果（Mastra の wire 応答）。 */
type RoundTripSendResult = Awaited<ReturnType<MastraRoundTripInput["send"]>>;

/**
 * 1 往復の実行口。製品は bundle を読む（既定）。差し込みは main の生成時の引数だけで、
 * env・IPC・preload からは渡せない（製品の入口は渡さない）。
 */
export type SingleShotRoundTrip = (
  input: MastraRoundTripInput,
) => Promise<unknown>;

function validAgentMessage(message: unknown): boolean {
  if (!isRecord(message) || typeof message.role !== "string") return false;
  switch (message.role) {
    case "user":
    case "system":
      return typeof message.content === "string";
    case "assistant":
      return (
        typeof message.content === "string" &&
        (message.toolUses === undefined ||
          (Array.isArray(message.toolUses) &&
            message.toolUses.every(
              (item) =>
                isRecord(item) &&
                typeof item.id === "string" &&
                typeof item.name === "string" &&
                Object.hasOwn(item, "input") &&
                item.input !== undefined,
            ))) &&
        (message.thinkingBlocks === undefined ||
          (Array.isArray(message.thinkingBlocks) &&
            message.thinkingBlocks.every(
              (item) =>
                isRecord(item) &&
                typeof item.thinking === "string" &&
                typeof item.signature === "string",
            )))
      );
    case "tool_result":
      return (
        typeof message.toolUseId === "string" &&
        typeof message.content === "string" &&
        (message.isError === undefined || typeof message.isError === "boolean")
      );
    default:
      return false;
  }
}

function validateAgentRequest(
  args: unknown,
): asserts args is MastraRoundTripInput["request"] {
  const value = isRecord(args) ? args : {};
  const optionalString = (key: string) =>
    value[key] == null || typeof value[key] === "string";
  const optionalBoolean = (key: string) =>
    value[key] == null || typeof value[key] === "boolean";
  const optionalU32 = (key: string) =>
    value[key] == null ||
    (Number.isInteger(value[key]) &&
      (value[key] as number) >= 0 &&
      (value[key] as number) <= 0xffffffff);
  if (
    !isRecord(args) ||
    !Array.isArray(args.messages) ||
    !args.messages.every(validAgentMessage) ||
    !Array.isArray(args.tools) ||
    !args.tools.every(
      (tool) =>
        isRecord(tool) &&
        typeof tool.name === "string" &&
        typeof tool.description === "string" &&
        tool.inputSchema !== undefined,
    ) ||
    !optionalString("effort") ||
    !optionalBoolean("reasoningEnabled") ||
    !optionalString("reasoningEffort") ||
    !optionalString("apiVariant") ||
    !optionalString("systemVolatileTail") ||
    !optionalString("model") ||
    !optionalString("endpointId") ||
    !optionalString("expectedOllamaEndpoint") ||
    !optionalU32("requestMaxOutputTokens") ||
    (value.systemCacheSegments != null &&
      (!Array.isArray(value.systemCacheSegments) ||
        !value.systemCacheSegments.every(
          (item) => typeof item === "string",
        ))) ||
    (value.provider != null &&
      ![
        "openrouter",
        "openai",
        "anthropic",
        "ollama",
        "openai-compatible",
        "sakana",
        "ai-novelist",
        "cli",
      ].includes(value.provider as string)) ||
    (value.resolvedToolProtocol != null &&
      value.resolvedToolProtocol !== "native" &&
      value.resolvedToolProtocol !== "hermes") ||
    (value.thinking != null &&
      (!isRecord(value.thinking) ||
        (value.thinking.type === "adaptive"
          ? typeof value.thinking.effort !== "string" ||
            (value.thinking.display != null &&
              typeof value.thinking.display !== "string")
          : value.thinking.type === "enabled"
            ? !Number.isInteger(value.thinking.budget_tokens) ||
              (value.thinking.budget_tokens as number) < 0 ||
              (value.thinking.budget_tokens as number) > 0xffffffff ||
              (value.thinking.display != null &&
                typeof value.thinking.display !== "string")
            : true))) ||
    (value.webSearch != null &&
      (!isRecord(value.webSearch) ||
        typeof value.webSearch.enabled !== "boolean" ||
        (value.webSearch.agentic !== undefined &&
          typeof value.webSearch.agentic !== "boolean") ||
        ["maxResults", "maxUses", "maxContentTokens"].some((key) => {
          const count = (value.webSearch as Record<string, unknown>)[key];
          return (
            count !== undefined &&
            (!Number.isInteger(count) ||
              (count as number) < 0 ||
              (count as number) > 0xffffffff)
          );
        }) ||
        ["allowedDomains", "blockedDomains"].some((key) => {
          const domains = (value.webSearch as Record<string, unknown>)[key];
          return (
            domains !== undefined &&
            (!Array.isArray(domains) ||
              !domains.every((item) => typeof item === "string"))
          );
        }))) ||
    !isRecord(args.auditContext) ||
    Object.keys(args.auditContext).some(
      (key) =>
        ![
          "expectedWorkspacePath",
          "projectId",
          "operationId",
          "executionId",
          "parentExecutionId",
          "pathId",
        ].includes(key),
    ) ||
    typeof args.auditContext.expectedWorkspacePath !== "string" ||
    typeof args.auditContext.operationId !== "string" ||
    typeof args.auditContext.executionId !== "string" ||
    typeof args.auditContext.pathId !== "string" ||
    (args.auditContext.projectId !== undefined &&
      args.auditContext.projectId !== null &&
      typeof args.auditContext.projectId !== "string") ||
    (args.auditContext.parentExecutionId !== undefined &&
      args.auditContext.parentExecutionId !== null &&
      typeof args.auditContext.parentExecutionId !== "string") ||
    (value.callerIdentity != null &&
      (!isRecord(value.callerIdentity) ||
        typeof value.callerIdentity.profileId !== "string" ||
        typeof value.callerIdentity.callerId !== "string" ||
        !Number.isInteger(value.callerIdentity.callerEpoch) ||
        (value.callerIdentity.callerEpoch as number) < 0 ||
        !Number.isInteger(value.callerIdentity.senderId) ||
        (value.callerIdentity.senderId as number) < 0 ||
        typeof value.callerIdentity.sessionId !== "string" ||
        (value.callerIdentity.workspaceId !== undefined &&
          value.callerIdentity.workspaceId !== null &&
          typeof value.callerIdentity.workspaceId !== "string")))
  ) {
    throw new Error(
      "failed to deserialize args: invalid send_agent_message args",
    );
  }
}

export type SingleShotAgentControllers = Map<string, AbortController>;

export function singleShotAgentBackend(
  backend: NapiBackendLike,
  open: boolean,
  roundTrip?: SingleShotRoundTrip,
  controllers: SingleShotAgentControllers = new Map(),
): NapiBackendLike {
  if (!open) return backend;
  const send: NapiBackendLike["sendAgentMessage"] = async (
    args,
    settings,
    apiKey,
  ) => {
    validateAgentRequest(args);
    const executionId = args.auditContext.executionId;
    const run = roundTrip ?? loadMastraRoundTrip(open);
    const controller = new AbortController();
    controllers.set(executionId, controller);
    let wire: string | undefined;
    let nativeFailure = false;
    try {
      await run({
        mode: "generate",
        signal: controller.signal,
        request: args,
        settingsProvider:
          isRecord(settings) && typeof settings.provider === "string"
            ? settings.provider
            : null,
        async send(request) {
          try {
            wire = await backend.sendAgentMessage!(request, settings, apiKey);
            return JSON.parse(wire) as RoundTripSendResult;
          } catch (error) {
            nativeFailure = true;
            throw error;
          }
        },
      });
      if (wire === undefined) throw new Error("MASTRA_ROUND_TRIP_NOT_SENT");
      if (controller.signal.aborted) {
        throw new Error(AI_REQUEST_STOPPED_BY_USER);
      }
      return wire;
    } catch (error) {
      if (controller.signal.aborted && !nativeFailure) {
        throw new Error(AI_REQUEST_STOPPED_BY_USER, { cause: error });
      }
      throw error;
    } finally {
      if (controllers.get(executionId) === controller) {
        controllers.delete(executionId);
      }
    }
  };
  return new Proxy(backend, {
    get(target, property) {
      if (property === "sendAgentMessage") return send;
      if (
        property === "sendInlineAiStream" &&
        typeof target.sendInlineAiStream === "function"
      ) {
        return streamShotSend(target, property, open, roundTrip);
      }
      if (property === "abortChatStream") {
        return async (executionId: string) => {
          controllers.get(executionId)?.abort();
          return target.abortChatStream(executionId);
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function streamShotSend(
  backend: NapiBackendLike,
  method: "sendChatMessageStream" | "sendInlineAiStream",
  open: boolean,
  roundTrip?: SingleShotRoundTrip,
): NapiBackendLike["sendChatMessageStream"] {
  return async (args, settings, apiKey) => {
    if (
      !isRecord(args) ||
      typeof args.streamId !== "string" ||
      !Array.isArray(args.messages) ||
      !args.messages.every(
        (message: unknown) =>
          isRecord(message) &&
          Object.keys(message).length === 2 &&
          (message.role === "system" ||
            message.role === "user" ||
            message.role === "assistant") &&
          typeof message.content === "string",
      )
    ) {
      const command =
        method === "sendInlineAiStream"
          ? "send_inline_ai_stream"
          : "send_chat_message_stream";
      throw new Error(`invalid messages for ${command}`);
    }
    const run = roundTrip ?? loadMastraRoundTrip(open);
    const dispose = mainRoundTripStreamTap.register(args.streamId, () => {});
    try {
      await run({
        mode: "stream",
        signal: new AbortController().signal,
        request: args as MastraRoundTripInput["request"],
        settingsProvider:
          isRecord(settings) && typeof settings.provider === "string"
            ? settings.provider
            : null,
        async send(request) {
          await backend[method]!(request, settings, apiKey);
          return { blocks: [], stopReason: "end_turn" };
        },
      });
    } finally {
      dispose();
    }
  };
}

export function streamShotBackend(
  backend: NapiBackendLike,
  open: boolean,
  roundTrip?: SingleShotRoundTrip,
): NapiBackendLike {
  if (!open) return backend;
  const send = streamShotSend(
    backend,
    "sendChatMessageStream",
    open,
    roundTrip,
  );
  return new Proxy(backend, {
    get(target, property) {
      if (property === "sendChatMessageStream") return send;
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function singleShotBackend(
  backend: NapiBackendLike,
  open: boolean,
  roundTrip?: SingleShotRoundTrip,
): NapiBackendLike {
  if (!open) return backend;
  const send: NapiBackendLike["sendChatMessage"] = async (
    args,
    settings,
    apiKey,
  ) => {
    // SDK が添付や URL を解釈しないよう、単発のテキスト履歴だけを通す。
    if (
      !isRecord(args) ||
      !Array.isArray(args.messages) ||
      !args.messages.every(
        (message: unknown) =>
          isRecord(message) &&
          Object.keys(message).length === 2 &&
          (message.role === "system" ||
            message.role === "user" ||
            message.role === "assistant") &&
          typeof message.content === "string",
      )
    ) {
      throw new Error("invalid messages for send_chat_message");
    }
    const run = roundTrip ?? loadMastraRoundTrip(open);
    let wire: string | undefined;
    await run({
      mode: "generate",
      signal: new AbortController().signal,
      request: args as MastraRoundTripInput["request"],
      settingsProvider:
        isRecord(settings) && typeof settings.provider === "string"
          ? settings.provider
          : null,
      async send(request) {
        wire = await backend.sendChatMessage(request, settings, apiKey);
        return JSON.parse(wire) as RoundTripSendResult;
      },
    });
    // IPC には SDK の表現ではなく Native の JSON をそのまま渡す。
    if (wire === undefined) throw new Error("MASTRA_ROUND_TRIP_NOT_SENT");
    return wire;
  };
  return new Proxy(backend, {
    get(target, property) {
      if (property === "sendChatMessage") return send;
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
