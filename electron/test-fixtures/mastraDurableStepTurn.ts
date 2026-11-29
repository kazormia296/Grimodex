import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import { loadMastraForTest } from "../main/mastra/agentModel.testSupport.js";
import type { AgentWireArgs } from "../main/mastra/agentWire.js";
import {
  fixtureAudit,
  instructions,
  question,
  route,
  tool,
} from "./mastraDurableStepProtocol.js";
import { MemoryRuntimeOwner } from "../main/mastra/memoryRuntimeOwner.js";
import type {
  MemoryStepIdentity,
  MemoryStepInput,
  NativeMemoryBackend,
} from "../main/mastra/napiMemoryBackend.js";

export type FixtureBackend = NativeMemoryBackend &
  Required<
    Pick<
      NapiBackendLike,
      | "agentRunStart"
      | "agentRunFinishWithoutMessages"
      | "agentRunGetStatus"
      | "seedSampleWorkspace"
      | "openWorkspace"
      | "shutdownWorkspaceLifecycle"
      | "dbExecute"
      | "getGlobalSettings"
      | "saveGlobalSettings"
    >
  >;

export type FixtureRun = MemoryStepIdentity & { workspacePath: string };
export interface SendObservation {
  request: AgentWireArgs;
  completed: MemoryStepInput[];
}

const [root, mode] = process.argv.slice(2);
assert.ok(root && (mode === "continuous" || mode === "interrupt"));
const appData = path.join(root, "app-data");
mkdirSync(appData, { recursive: true });
const addon = fileURLToPath(
  new URL("../native/grimodex-node/grimodex-node.node", import.meta.url),
);
const { Backend } = createRequire(import.meta.url)(addon) as {
  Backend: new (appData: string) => FixtureBackend;
};
const native = new Backend(appData);
const { guard } = await loadMastraForTest();
const { NativeMemoryStorage } =
  await import("../main/mastra/nativeMemoryStorage.js");
const { createMastraAgentRuntime } =
  await import("../main/mastra/agentRuntime.js");

try {
  const { path: workspacePath, projectId } = JSON.parse(
    await native.seedSampleWorkspace(
      "ja",
      JSON.stringify({
        preset: "full",
        toggles: {
          chat: true,
          analysis: true,
          bodyWrite: true,
          structureWrite: true,
          knowledgeWrite: true,
        },
      }),
    ),
  ) as { path: string; projectId: string };
  // Only the reopen in the observing process should export a backup.
  const settings = JSON.parse(await native.getGlobalSettings());
  await native.saveGlobalSettings({
    ...settings,
    userPreferences: {
      ...settings.userPreferences,
      "data.autoBackup": "false",
    },
  });
  await native.openWorkspace(workspacePath);
  const chatSessionId = "mp9-thread";
  const turnId = "mp9-turn";
  const runId = "mp9-run";
  await native.dbExecute(
    "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
    [chatSessionId, projectId, "MP9"],
    "run",
  );
  const started = JSON.parse(
    await native.agentRunStart({
      runId,
      projectId,
      chatSessionId,
      turnId,
      route: "mastra",
      mastraMemoryTurn: true,
      originUserMessageId: "mp9-user",
      originAssistantMessageId: "mp9-assistant",
      modelProviderId: "anthropic",
      modelId: "fixture",
      endpointHash: "fixture",
    }),
  );
  assert.equal(started.runId, runId);
  const scope = { runId, projectId, chatSessionId, turnId };
  writeFileSync(
    path.join(root, "run.json"),
    JSON.stringify({ ...scope, workspacePath }),
  );
  const time = new Date();
  const storage = new NativeMemoryStorage(native, projectId);
  const resourceId = "mp9-resource";
  await storage.saveResource({
    resource: { id: resourceId, createdAt: time, updatedAt: time },
  });
  await storage.saveThread({
    thread: {
      id: chatSessionId,
      resourceId,
      title: "MP9",
      createdAt: time,
      updatedAt: time,
    },
  });
  const signal = new AbortController().signal;
  let sends = 0;
  await new MemoryRuntimeOwner(native).withTurn(
    () => signal.throwIfAborted(),
    async (backend) => {
      await createMastraAgentRuntime().runTurn({
        instructions,
        messages: [question],
        route,
        memory: {
          backend,
          projectId,
          chatSessionId,
          durableRun: { runId, turnId },
        },
        audit: fixtureAudit(projectId, turnId),
        systemCacheSegments: null,
        systemVolatileTail: null,
        signal,
        tokenBudget: 1000,
        countTokens: (text) => text.length,
        toolDefinitions: [tool],
        bindings: [
          {
            name: tool.name,
            description: tool.description,
            async execute(args, { toolCallId, includeSourceBasis }) {
              assert.equal(includeSourceBasis, true);
              const { id } = args as { id: string };
              appendFileSync(
                path.join(root, "effects.jsonl"),
                JSON.stringify({ toolCallId, id }) + "\n",
              );
              return {
                text: "body for " + id,
                summary: "read",
                tokensUsed: 1,
                sourceBasis: [
                  { sourceKind: "tree_node", sourceId: id, version: "7" },
                ],
              };
            },
          },
        ],
        send: async (request) => {
          const completed: MemoryStepInput[] = [];
          for (let stepNumber = 1; stepNumber <= sends; stepNumber++) {
            const step = JSON.parse(
              await backend.memoryStepRead({ ...scope, stepNumber }),
            );
            assert.ok(
              step,
              "the next send outran persistence of the previous step",
            );
            completed.push(step);
          }
          appendFileSync(
            path.join(root, "sends.jsonl"),
            JSON.stringify({ request, completed }) + "\n",
          );
          if (sends === 1) {
            const step = completed[0];
            assert.deepEqual(
              JSON.parse(await backend.memoryStepPersist(step)),
              {
                runId,
                stepNumber: 1,
                sdkMessageId: step.sdkMessageId,
              },
            );
            await assert.rejects(
              backend.memoryStepRead({
                ...scope,
                turnId: "other-turn",
                stepNumber: 1,
              }),
              /MASTRA_STEP_SCOPE_MISMATCH/,
            );
          }
          if (sends++ === 2) {
            // Stop inside the next send, before the SDK or the owner can finalize this Run.
            assert.deepEqual(guard.external(), []);
            if (mode === "interrupt") process.exit(0);
            return {
              blocks: [{ type: "text", content: "finished" }],
              stopReason: "end_turn",
            };
          }
          const ids = sends === 1 ? ["alpha", "beta"] : ["gamma"];
          return {
            blocks: ids.map((id) => ({
              type: "tool_use" as const,
              id: "call-" + id,
              name: tool.name,
              input: { id, chapter: "A" },
            })),
            stopReason: "tool_use",
          };
        },
      });
    },
  );
  assert.equal(sends, 3);
  const finished = JSON.parse(
    await native.agentRunFinishWithoutMessages({
      runId,
      expectedVersion: started.version,
      target: "completed",
    }),
  );
  assert.equal(finished.status, "completed");
  assert.deepEqual(guard.external(), []);
} finally {
  await native.shutdownWorkspaceLifecycle();
  guard.restore();
}
