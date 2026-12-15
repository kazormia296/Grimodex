import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import { createPerCodePointTokenizer } from "../shared/mastraRead/tokenizer.testSupport.js";
import { createAgentRunRecorder } from "./agentRunRecorder.js";
import { agentToolInputDigest } from "./agentToolInputDigest.js";
import { loadMastraForTest } from "./mastra/agentModel.testSupport.js";
import type { AgentWireArgs } from "./mastra/agentWire.js";
import { MemoryRuntimeOwner } from "./mastra/memoryRuntimeOwner.js";
import type {
  MemoryStepInput,
  NapiMemoryBackendLike,
  NapiMemoryVectorBackendLike,
} from "./mastra/napiMemoryBackend.js";
import { NativeMemoryStorage } from "./mastra/nativeMemoryStorage.js";
import { createMastraTurnOwner } from "./mastraTurnOwner.js";
import { createProfileEgressGate } from "./profileEgress.js";

vi.mock("electron", () => ({ dialog: {} }));

type NativeBackendInstance = NapiBackendLike &
  Parameters<typeof createAgentRunRecorder>[0]["backend"] &
  NapiMemoryBackendLike &
  NapiMemoryVectorBackendLike &
  Required<
    Pick<
      NapiBackendLike,
      | "projectCreate"
      | "seedSampleWorkspace"
      | "sendAgentMessage"
      | "shutdownWorkspaceLifecycle"
    >
  >;

const require = createRequire(import.meta.url);
const addonPath = path.join(
  path.resolve(__dirname, "..", ".."),
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const { Backend } = require(addonPath) as {
  Backend: new (appData: string) => NativeBackendInstance;
};

it("persists the same tool step on either side of the owner's token limit", async () => {
  const kit = await loadMastraForTest();
  let root: string | undefined;
  let fixtureBackend: NativeBackendInstance | undefined;
  let closed = false;
  try {
    root = await mkdtemp(
      path.join(os.tmpdir(), "grimodex-mastra-reentry-budget-"),
    );
    const appData = path.join(await realpath(root), "app-data");
    await mkdir(appData);
    const backend = new Backend(appData);
    fixtureBackend = backend;
    const { path: workspacePath } = JSON.parse(
      await backend.seedSampleWorkspace(
        "ja",
        '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
      ),
    ) as { path: string };
    const openResult = await backend.openWorkspace(workspacePath);
    const gate = await createProfileEgressGate(backend);
    gate.observeWorkspaceOpenResult?.(openResult, workspacePath);

    const projectId = "budget-project";
    const createdAt = new Date();
    await backend.projectCreate({
      projectId,
      requestId: "create-budget-project",
      sessionId: "fixture",
      eventUid: "budget-project-event",
      origin: "human",
      title: "Budget",
      createdAt: createdAt.toISOString(),
      updatedAt: createdAt.toISOString(),
    });
    const sender = Object.assign(new EventEmitter(), {
      id: 7,
      isDestroyed: () => false,
    });
    const context = {
      sender,
      win: Object.assign(new EventEmitter(), {
        id: 8,
        webContents: sender,
        isDestroyed: () => false,
      }),
      callerIdentity: gate.issueCallerIdentity(sender.id),
    };
    expect(context.callerIdentity.workspaceId).toBe(workspacePath);
    const budget = 100;
    const name = "get_ui_state";
    const toolCallId = "read-ui";
    const limitNotice = "The tool result token budget was reached.";
    const resourceId = "budget-resource";
    const recorder = createAgentRunRecorder({
      backend,
      newRunId: randomUUID,
      isEnabled: () => true,
      toolInputDigest: agentToolInputDigest,
    });
    vi.spyOn(backend, "getAiSettings").mockResolvedValue(
      JSON.stringify({ provider: "anthropic" }),
    );
    const send = vi
      .spyOn(backend, "sendAgentMessage")
      .mockImplementation(async () => {
        throw new Error("unexpected third fixture send");
      });
    const storage = new NativeMemoryStorage(backend, projectId);
    await storage.saveResource({
      resource: { id: resourceId, createdAt, updatedAt: createdAt },
    });
    async function run(tokensUsed: number) {
      const turnId = randomUUID();
      const chatSessionId = randomUUID();
      const chatMessageId = randomUUID();
      await storage.saveThread({
        thread: {
          id: chatSessionId,
          resourceId,
          createdAt,
          updatedAt: createdAt,
        },
      });
      const started = await recorder.start({
        senderId: sender.id,
        operationId: turnId,
        chatSessionId,
        projectId,
        route: "mastra",
        mastraMemoryTurn: true,
        userMessageId: randomUUID(),
        assistantMessageId: chatMessageId,
        providerId: "anthropic",
        modelId: "fixture",
        endpointHash: "fixture",
      });
      if (started.kind !== "recorded")
        throw new Error("expected a recorded fixture Run");
      const scope = { runId: started.runId, turnId, chatSessionId, projectId };
      send
        .mockClear()
        .mockResolvedValueOnce(
          JSON.stringify({
            stopReason: "tool_use",
            blocks: [{ type: "tool_use", id: toolCallId, name, input: {} }],
          }),
        )
        .mockResolvedValueOnce(
          JSON.stringify({
            stopReason: "end_turn",
            blocks: [{ type: "text", content: "Done." }],
          }),
        );
      const owner = createMastraTurnOwner({
        open: true,
        appVersion: "test",
        profile: gate,
        tokenizer: createPerCodePointTokenizer(),
        secrets: { resolveApiKeyForRequest: () => "fixture" },
        backend,
        memoryOwner: new MemoryRuntimeOwner(backend),
        memoryRunRecorder: recorder,
        loadRuntime: () => import("./mastra/agentRuntime.js"),
        // The synthetic renderer varies only its reported cost. The SDK receives
        // the same tool content through the owner's ordinary answer path.
        sendQuestion(_senderId, question) {
          void owner.answer(context, {
            requestId: question.requestId,
            result: {
              toolCallId,
              name,
              content: "same",
              summary: "same",
              tokensUsed,
            },
          });
          return true;
        },
      });
      const result = await owner.start(context, {
        turnId,
        chatSessionId,
        chatMessageId,
        projectId,
        writerSessionId: "fixture",
        currentSceneId: null,
        route: {
          provider: "anthropic",
          model: "fixture",
          endpointId: null,
          apiVariant: null,
          expectedOllamaEndpoint: null,
          thinking: null,
          effort: null,
          reasoningEnabled: null,
          reasoningEffort: null,
          webSearch: null,
        },
        systemCacheSegments: null,
        systemVolatileTail: null,
        fullyInjectedIds: [],
        tools: [name],
        messages: [
          { role: "system", content: "Write." },
          { role: "user", content: "Continue." },
        ],
        loop: {
          tokenBudget: budget,
          maxToolCalls: 10,
          maxUserQuestions: 8,
          contextWindow: 8000,
          requestMaxOutputTokens: 1000,
          language: "en",
          controlMessages: {
            callLimitMessage: "Call limit.",
            tokenBudgetMessage: limitNotice,
            userQuestionLimitMessage: "Question limit.",
          },
          fallbackSystem: "Write.",
        },
      });
      if (result.status !== "completed")
        throw new Error(
          `expected a completed fixture turn, got ${result.status}`,
        );
      expect(send).toHaveBeenCalledTimes(2);
      const step = JSON.parse(
        await backend.memoryStepRead({ ...scope, stepNumber: 1 }),
      ) as MemoryStepInput;
      expect(step).toMatchObject({
        ...scope,
        stepNumber: 1,
        sdkMessageId: expect.any(String),
      });
      return {
        scope,
        calls: step.calls,
        next: send.mock.calls[1]![0] as AgentWireArgs,
        loop: result.loopResult,
      };
    }

    const below = await run(budget - 1);
    const reached = await run(budget);
    expect(below.calls).toEqual([
      { toolCallId, toolName: name, args: {}, result: '"same"' },
    ]);
    expect(reached.calls).toEqual(below.calls);
    expect(below.loop).toMatchObject({
      stoppedReason: "completed",
      usage: { totalTokens: budget - 1 },
    });
    expect(reached.loop).toMatchObject({
      stoppedReason: "limit_tokens",
      usage: { totalTokens: budget },
    });
    expect(below.next.tools.map((tool) => tool.name)).toEqual([name]);
    expect(reached.next.tools).toEqual([]);
    expect(reached.next.messages).toEqual([
      ...below.next.messages,
      { role: "user", content: limitNotice },
    ]);
    // Close Native before inspecting its file with a second SQLite library.
    const terminal = await backend.shutdownWorkspaceLifecycle();
    expect(JSON.parse(terminal)).toMatchObject({ status: "closed" });
    closed = true;
    const db = new DatabaseSync(path.join(workspacePath, "grimodex.db"), {
      readOnly: true,
    });
    try {
      const query = db.prepare(
        `SELECT p.parts_json, r.checkpoint FROM mastra_message_parts p
         JOIN agent_runs r ON r.run_id=p.run_id WHERE r.run_id=? AND p.step_number=1`,
      );
      const stored = [below, reached].map(({ scope: { runId, turnId } }) => {
        const row = query.get(runId);
        if (
          typeof row?.parts_json !== "string" ||
          typeof row.checkpoint !== "string"
        )
          throw new Error("expected a persisted tool step");
        expect(JSON.parse(row.checkpoint)).toEqual({
          turnId,
          lastStep: 1,
        });
        return row.parts_json;
      });
      expect(stored[1]).toEqual(stored[0]);
    } finally {
      db.close();
    }
    expect(kit.guard.external()).toEqual([]);
  } finally {
    try {
      if (!closed) await fixtureBackend?.shutdownWorkspaceLifecycle();
    } finally {
      kit.guard.restore();
      if (root) await rm(root, { recursive: true, force: true });
    }
  }
});
