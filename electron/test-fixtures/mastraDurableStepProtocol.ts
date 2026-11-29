import { randomUUID } from "node:crypto";
import type { ModelMessage } from "ai";
import {
  createRecordingAudit,
  loadMastraForTest,
} from "../main/mastra/agentModel.testSupport.js";
import type {
  AgentRoute,
  AgentWireArgs,
  AgentWireToolDefinition,
} from "../main/mastra/agentWire.js";
import type { MemoryStepCall } from "../main/mastra/napiMemoryBackend.js";
import { createMastraWriteToolDefinitions } from "../shared/mastraWriteToolDefinitions.js";

export const instructions = "fixture system";
export const question = { role: "user" as const, content: "fixture question" };
export const tool = {
  name: "get_scene",
  description: "read a fixture scene",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string" as const },
      chapter: { type: "string" as const },
    },
    required: ["id", "chapter"],
  },
} satisfies AgentWireToolDefinition;
export const snippetTool = createMastraWriteToolDefinitions().find(
  ({ name }) => name === "create_snippet",
)!;
export type WriteCrashPoint = "before-native-write" | "after-native-commit";
export type WriteScenario = "missing-scene" | "lost-reply" | WriteCrashPoint;
export const snippetCallId = "mp9-snippet-call";
export const snippetRequestId = "agent-tool:" + snippetCallId;
export const snippetTitle = "MP9 write replay";
export const missingSceneId = "mp9-missing-scene";
export const lostReplyError = "fixture lost the committed snippet reply";
export const route: AgentRoute = {
  provider: "anthropic",
  model: "fixture",
  apiVariant: null,
  endpointId: null,
  expectedOllamaEndpoint: null,
  thinking: null,
  effort: null,
  reasoningEnabled: null,
  reasoningEffort: null,
  webSearch: null,
};
export function fixtureAudit(projectId: string, turnId: string) {
  const audit = createRecordingAudit({
    expectedWorkspacePath: "/synthetic-mp9-workspace",
    projectId,
    operationId: turnId,
    pathId: "fixture",
    parentExecutionId: null,
  });
  return {
    ...audit,
    begin: async (request: Parameters<typeof audit.begin>[0]) => {
      const handle = await audit.begin(request);
      return {
        ...handle,
        auditContext: { ...handle.auditContext, executionId: randomUUID() },
      };
    },
  };
}

export type ObservedCall = Omit<MemoryStepCall, "args"> & { args: unknown };

function replayOutput(result: unknown) {
  if (typeof result === "string")
    return { type: "text" as const, value: result };
  if (
    result &&
    typeof result === "object" &&
    "type" in result &&
    result.type === "error-text" &&
    "value" in result &&
    typeof result.value === "string"
  )
    return { type: "error-text" as const, value: result.value };
  throw new Error("expected a persisted text or error-text tool result");
}

/** Tool-only batches. No A3 claim, live Native owner or resumed product dispatch. */
export async function replayToolOnlyHistory(
  steps: readonly { calls: readonly ObservedCall[] }[],
  projectId: string,
  turnId: string,
  definition: AgentWireToolDefinition = tool,
) {
  const { Agent, createTool, jsonSchema, guard } = await loadMastraForTest();
  try {
    const { createAgentLanguageModel, grimodexProviderOptions } =
      await import("../main/mastra/agentLanguageModel.js");
    const { AGENT_CALL_OPTIONS, AGENT_NO_RETRY_CONFIG } =
      await import("../main/mastra/agentModelPolicy.js");
    const history: ModelMessage[] = [question];
    const priorToolUses = [];
    for (const { calls } of steps) {
      const invocations = calls.map((call) => {
        if (
          !call.args ||
          typeof call.args !== "object" ||
          Array.isArray(call.args)
        ) {
          throw new Error("expected persisted tool call arguments");
        }
        return {
          id: call.toolCallId,
          name: call.toolName,
          input: call.args as Record<string, unknown>,
          output: replayOutput(call.result),
        };
      });
      priorToolUses.push(
        ...invocations.map(({ id, name, input }) => ({ id, name, input })),
      );
      history.push(
        {
          role: "assistant",
          content: invocations.map(({ id, name, input }) => ({
            type: "tool-call",
            toolCallId: id,
            toolName: name,
            input,
          })),
        },
        {
          role: "tool",
          content: invocations.map(({ id, name, output }) => ({
            type: "tool-result",
            toolCallId: id,
            toolName: name,
            output,
          })),
        },
      );
    }
    const requests: AgentWireArgs[] = [];
    let executions = 0;
    const { model } = createAgentLanguageModel({
      originalTools: [definition],
      priorToolUses,
      audit: fixtureAudit(projectId, turnId),
      send: async (args) => {
        requests.push(structuredClone(args));
        return {
          blocks: [{ type: "text", content: "finished" }],
          stopReason: "end_turn",
        };
      },
    });
    const agent = new Agent({
      id: "mp9-replay",
      name: "mp9-replay",
      instructions,
      model,
      ...AGENT_NO_RETRY_CONFIG,
      tools: {
        [definition.name]: createTool({
          id: definition.name,
          description: definition.description,
          inputSchema: jsonSchema<Record<string, unknown>>({
            type: "object",
            additionalProperties: true,
          }),
          execute: async () => {
            executions++;
            throw new Error("a completed tool was executed again");
          },
        }),
      },
    });
    await agent.generate(history, {
      ...AGENT_CALL_OPTIONS,
      maxSteps: 2,
      providerOptions: grimodexProviderOptions({
        route,
        systemCacheSegments: null,
        systemVolatileTail: null,
      }),
    });
    return { requests, executions, external: guard.external() };
  } finally {
    guard.restore();
  }
}
