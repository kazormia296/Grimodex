import { jsonSchema } from "ai";
import { createTool } from "@mastra/core/tools";
import type { createDurableMemorySteps } from "./durableMemorySteps.js";
import type { MastraAgentToolBinding } from "../../shared/agentToolBinding.js";

import {
  AGENT_READ_FAILURE_MESSAGES,
  agentReadFailureCode,
  agentReadFailureLine,
  agentToolErrorKind,
  isAgentToolGuidanceError,
  TOOL_INPUT_NOT_OBJECT_MESSAGE,
} from "../../shared/agentToolFailure.js";
import { formatToolResult } from "./agentLoopRules.js";

// The binding's shape lives in shared (so the session-plan bridges need no adapter import).
export type { MastraAgentToolBinding } from "../../shared/agentToolBinding.js";

const PERMISSIVE_INPUT_SCHEMA = jsonSchema<unknown>({
  type: "object",
  additionalProperties: true,
});
const TURN_STOPPED_RESULT = "Tool execution skipped because the turn stopped.";

function truncatedToolError(
  message: string,
  tokenBudget: number,
  countTokens: (text: string) => number,
): string {
  const { content } = formatToolResult(
    { content: null, summary: "", error: message },
    tokenBudget,
    countTokens,
  );
  return content.startsWith("Error: ")
    ? content.slice("Error: ".length)
    : content;
}

export function createMastraAgentTools(input: {
  readonly names: readonly string[];
  readonly bindings: readonly MastraAgentToolBinding[];
  readonly logReadFailure?: (line: string) => void;
  readonly providerIdsBySdkId?: ReadonlyMap<string, string>;
  readonly malformedToolCalls?: ReadonlySet<string>;
  readonly tokenBudget: number;
  readonly countTokens: (text: string) => number;
  readonly signal: AbortSignal;
  readonly isToolDeclared?: (name: string) => boolean;
  readonly isTurnStopped?: () => boolean;
  readonly steps?: Pick<
    ReturnType<typeof createDurableMemorySteps>,
    "fill" | "canExecute" | "stopped"
  >;
  readonly onToolStart?: (event: {
    readonly toolCallId: string;
    readonly toolName: string;
  }) => void;
  readonly onToolResult?: (event: {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly tokens: number;
    readonly summary: string;
  }) => void;
}): Record<string, ReturnType<typeof createTool>> {
  const bindings = new Map(
    input.bindings.map((binding) => [binding.name, binding]),
  );
  return Object.fromEntries(
    input.names.map((name) => {
      const binding = bindings.get(name);
      return [
        name,
        createTool({
          id: name,
          description: binding?.description ?? "Tool unavailable this turn.",
          inputSchema: PERMISSIVE_INPUT_SCHEMA,
          execute: async (
            args: unknown,
            context: {
              agent?: { toolCallId: string };
              abortSignal?: AbortSignal;
            },
          ) => {
            if (typeof context.agent?.toolCallId !== "string") {
              throw new Error("MASTRA_AGENT_TOOL_CALL_ID_MISSING");
            }
            const sdkId = context.agent.toolCallId;
            const toolCallId = input.providerIdsBySdkId?.get(sdkId) ?? sdkId;
            const isStopped = () =>
              context.abortSignal?.aborted === true ||
              input.signal.aborted ||
              input.isTurnStopped?.() === true;
            const stopped = () => {
              input.steps?.stopped();
              return TURN_STOPPED_RESULT;
            };
            if (isStopped()) return stopped();
            input.onToolStart?.({ toolCallId, toolName: name });
            const unavailable =
              binding === undefined ||
              input.isToolDeclared?.(name) === false ||
              input.steps?.canExecute(toolCallId, name) === false;
            if (unavailable || input.malformedToolCalls?.has(sdkId)) {
              const message = unavailable
                ? `Tool not available this turn: ${name}`
                : TOOL_INPUT_NOT_OBJECT_MESSAGE;
              input.onToolResult?.({
                toolCallId,
                toolName: name,
                tokens: 0,
                summary: message,
              });
              const value = truncatedToolError(
                message,
                input.tokenBudget,
                input.countTokens,
              );
              if (input.steps)
                await input.steps.fill(toolCallId, name, {
                  type: "error-text",
                  value,
                });
              throw new Error(value);
            }

            let result: Awaited<ReturnType<typeof binding.execute>>;
            try {
              result = await binding.execute(args, {
                toolCallId,
                signal: context.abortSignal ?? input.signal,
                ...(input.steps ? { includeSourceBasis: true } : {}),
              });
            } catch (error) {
              if (isStopped()) return stopped();
              let message: string;
              if (binding.readOnly !== true) {
                message =
                  error instanceof Error ? error.message : String(error);
              } else if (isAgentToolGuidanceError(error)) {
                message = error.message;
              } else {
                const code = agentReadFailureCode(error);
                message = AGENT_READ_FAILURE_MESSAGES[code];
                try {
                  input.logReadFailure?.(
                    agentReadFailureLine(name, code, agentToolErrorKind(error)),
                  );
                } catch {
                  // 記録の失敗で道具の返答を変えない。
                }
              }
              input.onToolResult?.({
                toolCallId,
                toolName: name,
                tokens: 0,
                summary: message,
              });
              const value =
                binding.readOnly === true
                  ? message
                  : truncatedToolError(
                      message,
                      input.tokenBudget,
                      input.countTokens,
                    );
              if (input.steps)
                await input.steps.fill(toolCallId, name, {
                  type: "error-text",
                  value,
                });
              // eslint-disable-next-line preserve-caught-error -- 読みの元の例外は SDK に渡さない。
              if (binding.readOnly === true) throw new Error(value);
              throw new Error(value, { cause: error });
            }

            if (isStopped()) return stopped();

            const formatted = formatToolResult(
              { text: result.text, summary: result.summary },
              input.tokenBudget,
              input.countTokens,
            );
            result.onDelivered?.(formatted.content);
            input.onToolResult?.({
              toolCallId,
              toolName: name,
              // 切った時は、会話に積む文の分だけを数える。
              tokens:
                formatted.content === result.text
                  ? result.tokensUsed
                  : Math.min(
                      result.tokensUsed,
                      input.countTokens(formatted.content),
                    ),
              summary: result.summary,
            });
            if (input.steps)
              await input.steps.fill(
                toolCallId,
                name,
                formatted.content,
                result,
              );
            return formatted.content;
          },
        }),
      ];
    }),
  );
}
