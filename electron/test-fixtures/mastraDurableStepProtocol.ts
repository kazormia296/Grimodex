import { randomUUID } from "node:crypto";
import {
  createRecordingAudit,
  loadMastraForTest,
} from "../main/mastra/agentModel.testSupport.js";
import type {
  AgentRoute,
  AgentWireArgs,
  AgentWireToolDefinition,
} from "../main/mastra/agentWire.js";
import type {
  MemoryStepCall,
  MemoryStepIdentity,
} from "../main/mastra/napiMemoryBackend.js";
import {
  restoreDurableMastraHistory,
  type SavedMastraStep,
} from "../main/mastra/durableMemoryHistory.js";
import {
  bindCanonicalAuthorityContext,
  type NapiBackendLike,
} from "../shared/ipcContract.js";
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

export function fixtureTreeMutation(projectId: string, requestId: string) {
  return bindCanonicalAuthorityContext(
    {
      projectId,
      requestId,
      sessionId: `${requestId}:session`,
      eventUid: `${requestId}:event`,
    },
    "human-direct",
  );
}

export async function readFixtureScene(
  backend: Required<Pick<NapiBackendLike, "dbExecute">>,
  projectId: string,
  id: string,
) {
  const { rows } = JSON.parse(
    await backend.dbExecute(
      "SELECT title, version FROM tree_nodes WHERE project_id = ? AND id = ? AND node_type = 'scene'",
      [projectId, id],
      "all",
    ),
  ) as { rows: { title: string; version: number }[] };
  return rows.at(0);
}

/** Tool-only batches, using the test provider after the saved prefix is accepted. */
export async function replayToolOnlyHistory(input: {
  readonly steps: readonly SavedMastraStep[];
  readonly scope: MemoryStepIdentity;
  readonly lastCompletedStep: number;
  readonly definition?: AgentWireToolDefinition;
  readonly evaluate?: Parameters<
    typeof restoreDurableMastraHistory
  >[0]["evaluate"];
}) {
  const {
    steps,
    scope,
    lastCompletedStep,
    definition = tool,
    evaluate = async () => "current",
  } = input;
  const signal = new AbortController().signal;
  const { messages, priorToolUses } = await restoreDurableMastraHistory({
    scope,
    steps,
    lastCompletedStep,
    toolNames: new Set([definition.name]),
    signal,
    evaluate,
  });
  const { guard } = await loadMastraForTest();
  const { createClosedMReentryProbe } =
    await import("../main/mastra/agentRuntime.js");
  const requests: AgentWireArgs[] = [];
  let executions = 0;
  const runProbe = createClosedMReentryProbe(
    { messages, priorToolUses },
    (request) => requests.push(structuredClone(request)),
  );
  await runProbe({
    instructions,
    messages: [question],
    route,
    systemCacheSegments: null,
    systemVolatileTail: null,
    signal,
    toolDefinitions: [definition],
    bindings: [
      {
        name: definition.name,
        description: definition.description,
        execute: async () => {
          executions++;
          throw new Error("a completed tool was executed again");
        },
      },
    ],
    tokenBudget: 1000,
    countTokens: (text) => text.length,
    audit: fixtureAudit(scope.projectId, scope.turnId),
  });
  return { requests, executions, external: guard.external() };
}
