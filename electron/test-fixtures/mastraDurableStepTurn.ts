import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  bindCanonicalAuthorityContext,
  type NapiBackendLike,
} from "../shared/ipcContract.js";
import { loadMastraForTest } from "../main/mastra/agentModel.testSupport.js";
import type { AgentWireArgs } from "../main/mastra/agentWire.js";
import {
  fixtureAudit,
  fixtureTreeMutation,
  instructions,
  lostReplyError,
  missingSceneId,
  question,
  readFixtureScene,
  route,
  snippetCallId,
  snippetRequestId,
  snippetTitle,
  snippetTool,
  tool,
  type WriteCrashPoint,
} from "./mastraDurableStepProtocol.js";
import { MemoryRuntimeOwner } from "../main/mastra/memoryRuntimeOwner.js";
import type {
  MemoryStepIdentity,
  MemoryStepInput,
  MemoryStepOpen,
  MemoryStepRead,
  NativeMemoryBackend,
} from "../main/mastra/napiMemoryBackend.js";

export type FixtureBackend = NativeMemoryBackend & {
  memoryStepOpenRead(key: MemoryStepRead): Promise<string>;
} & Required<
    Pick<
      NapiBackendLike,
      | "agentRunStart"
      | "agentSnippetCreate"
      | "agentRunFinishWithoutMessages"
      | "agentRunGetStatus"
      | "agentRunRecover"
      | "agentRunClaim"
      | "seedSampleWorkspace"
      | "openWorkspace"
      | "shutdownWorkspaceLifecycle"
      | "dbExecute"
      | "treeNodeCreate"
      | "treeNodeDelete"
      | "treeNodePatch"
      | "getGlobalSettings"
      | "saveGlobalSettings"
    >
  >;

export type FixtureRun = MemoryStepIdentity & { workspacePath: string };
export interface SendObservation {
  request: AgentWireArgs;
  completed: (MemoryStepInput & Pick<MemoryStepOpen, "response">)[];
}

const [root, mode, scenario = "read"] = process.argv.slice(2);
assert.ok(root && (mode === "continuous" || mode === "interrupt"));
assert.ok(
  [
    "read",
    "partial",
    "scene-revision",
    "missing-scene",
    "lost-reply",
    "before-native-write",
    "after-native-commit",
  ].includes(scenario),
);
const readScenario =
  scenario === "read" ||
  scenario === "scene-revision" ||
  scenario === "partial";
const definition = readScenario ? tool : snippetTool;
const readBatches = [["alpha", "beta"], ["gamma"]] as const;
const finalSend = readScenario ? 2 : 1;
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

function waitForParentToKill(
  point: WriteCrashPoint | "partial",
): Promise<never> {
  assert.deepEqual(guard.external(), []);
  assert.ok(process.send, "the crash fixture needs a parent IPC channel");
  process.once("disconnect", () => process.exit(1));
  process.send(point);
  // Keep the tool unresolved. Only the parent observing this point may kill us.
  return new Promise<never>(() => {});
}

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
  if (scenario === "scene-revision") {
    for (const id of readBatches.flat()) {
      await native.treeNodeCreate({
        ...fixtureTreeMutation(projectId, `mp9-create-${id}`),
        id,
        parentId: null,
        nodeType: "scene",
        title: "body for " + id,
        sortOrder: `mp9-${id}`,
        content: "{}",
      });
    }
  }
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
  writeFileSync(path.join(root, "effects.jsonl"), "");
  const time = new Date();
  const getSaveRun = () => ({ runId, turnId });
  const storage = new NativeMemoryStorage(
    native,
    projectId,
    undefined,
    undefined,
    undefined,
    getSaveRun,
  );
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
          backend:
            scenario === "partial"
              ? {
                  ...backend,
                  async memoryStepFill(input) {
                    await backend.memoryStepFill(input);
                    writeFileSync(
                      path.join(root, "partial.json"),
                      await native.memoryStepOpenRead({
                        ...scope,
                        stepNumber: 1,
                      }),
                    );
                    return waitForParentToKill("partial");
                  },
                }
              : backend,
          projectId,
          chatSessionId,
          getSaveRun,
          durableRun: { runId, turnId, assistantMessageId: "mp9-assistant" },
        },
        audit: fixtureAudit(projectId, turnId),
        systemCacheSegments: null,
        systemVolatileTail: null,
        signal,
        tokenBudget: 1000,
        countTokens: (text) => text.length,
        toolDefinitions: [definition],
        bindings: [
          {
            name: definition.name,
            description: definition.description,
            async execute(args, { toolCallId, includeSourceBasis }) {
              assert.equal(includeSourceBasis, true);
              if (!readScenario) {
                assert.equal(toolCallId, snippetCallId);
                const { title, sceneId } = args as {
                  title: string;
                  sceneId?: string;
                };
                const payload = bindCanonicalAuthorityContext(
                  {
                    projectId,
                    sessionId: chatSessionId,
                    requestId: snippetRequestId,
                    toolCallId,
                    executionId: "mp9-write-execution",
                    mainOwnedProvenanceId: "mp9-write-provenance",
                    title,
                    ...(sceneId ? { sceneId } : {}),
                    authorshipSpans: [],
                  },
                  "interactive-agent-command",
                );
                if (scenario === "before-native-write")
                  return waitForParentToKill(scenario);
                appendFileSync(
                  path.join(root, "effects.jsonl"),
                  JSON.stringify({ toolCallId, id: snippetRequestId }) + "\n",
                );
                // A missing scene fails inside the Native transaction. Otherwise cut the
                // reply at this binding, after receiving the committed Native receipt.
                const receipt = JSON.parse(
                  await native.agentSnippetCreate(payload),
                );
                assert.equal(receipt.undoJournalId, snippetRequestId);
                assert.ok(receipt.entityId);
                if (scenario === "after-native-commit")
                  return waitForParentToKill(scenario);
                throw new Error(lostReplyError);
              }
              const { id } = args as { id: string };
              if (scenario === "partial") {
                if (id === "beta") return new Promise<never>(() => {});
                writeFileSync(
                  path.join(root, "open.json"),
                  await native.memoryStepOpenRead({ ...scope, stepNumber: 1 }),
                );
              }
              const scene =
                scenario === "scene-revision"
                  ? await readFixtureScene(native, projectId, id)
                  : { title: "body for " + id, version: 7 };
              assert.ok(scene);
              appendFileSync(
                path.join(root, "effects.jsonl"),
                JSON.stringify({ toolCallId, id }) + "\n",
              );
              return {
                text: scene.title,
                summary: "read",
                tokensUsed: 1,
                sourceBasis: [
                  {
                    sourceKind: "tree_node",
                    sourceId: id,
                    version: String(scene.version),
                  },
                ],
              };
            },
          },
        ],
        send: async (request) => {
          const completed: SendObservation["completed"] = [];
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
            const { sdkMessageId, calls, response } = completed[0]!;
            const key = { ...scope, stepNumber: 1 };
            const receipt = { runId, stepNumber: 1, sdkMessageId };
            assert.deepEqual(
              JSON.parse(
                await backend.memoryStepOpen({
                  ...key,
                  sdkMessageId,
                  response,
                  calls: calls.map(({ toolCallId, toolName, args }) => ({
                    toolCallId,
                    toolName,
                    args,
                  })),
                }),
              ),
              receipt,
            );
            for (const { toolCallId, result, sourceBasis } of calls) {
              assert.deepEqual(
                JSON.parse(
                  await backend.memoryStepFill({
                    ...key,
                    toolCallId,
                    result,
                    ...(sourceBasis ? { sourceBasis } : {}),
                  }),
                ),
                receipt,
              );
            }
            assert.deepEqual(
              JSON.parse(await backend.memoryStepClose(key)),
              receipt,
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
          if (sends++ === finalSend) {
            // Stop inside the next send, before the SDK or the owner can finalize this Run.
            assert.deepEqual(guard.external(), []);
            if (mode === "interrupt") process.exit(0);
            return {
              blocks: [{ type: "text", content: "finished" }],
              stopReason: "end_turn",
            };
          }
          if (!readScenario) {
            return {
              blocks: [
                {
                  type: "tool_use",
                  id: snippetCallId,
                  name: snippetTool.name,
                  input: {
                    title: snippetTitle,
                    ...(scenario === "missing-scene"
                      ? { sceneId: missingSceneId }
                      : {}),
                  },
                },
              ],
              stopReason: "tool_use",
            };
          }
          const ids = sends === 1 ? readBatches[0] : readBatches[1];
          return {
            blocks: [
              ...(scenario === "partial"
                ? [
                    {
                      type: "thinking" as const,
                      content: "think",
                      summary: "summary",
                      signature: "sig",
                    },
                    { type: "text" as const, content: "reading" },
                  ]
                : []),
              ...ids.map((id) => ({
                type: "tool_use" as const,
                id: "call-" + id,
                name: tool.name,
                input: { id, chapter: "A" },
              })),
            ],
            stopReason: "tool_use",
          };
        },
      });
    },
  );
  assert.equal(sends, finalSend + 1);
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
