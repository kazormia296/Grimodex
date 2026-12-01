import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { loadMastraForTest } from "./mastra/agentModel.testSupport.js";
import type {
  NapiMemoryBackendLike,
  NapiMemoryVectorBackendLike,
} from "./mastra/napiMemoryBackend.js";
import type { NapiBackendLike } from "../shared/ipcContract.js";

type BackendType = NapiBackendLike &
  Required<Pick<NapiBackendLike, "projectCreate">> &
  NapiMemoryBackendLike &
  NapiMemoryVectorBackendLike & {
    shutdownWorkspaceLifecycle(): Promise<string>;
  };
const { Backend } = createRequire(import.meta.url)(
  "../native/grimodex-node/grimodex-node.node",
) as { Backend: new (appData: string) => BackendType };

const sqliteProbe = `
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(process.argv[1], { readOnly: true });
  const output = {
    rows: db.prepare("SELECT m.id, m.role, m.content, p.parts_json AS parts FROM chat_messages m LEFT JOIN mastra_message_parts p ON p.message_id = m.id WHERE m.session_id = ? ORDER BY m.rowid").all(process.argv[2]),
    vectors: db.prepare("SELECT id, message_id, json_extract(metadata_json, '$.message_id') AS metadata_id, json_extract(metadata_json, '$.role') AS role FROM mastra_memory_vectors").all(),
    foreignKeyViolations: db.prepare("PRAGMA foreign_key_check").all(),
  };
  db.close();
  process.stdout.write(JSON.stringify(output));
`;
function snapshot(workspace: string, threadId: string) {
  return JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--no-warnings",
        "-e",
        sqliteProbe,
        join(workspace, "grimodex.db"),
        threadId,
      ],
      { encoding: "utf8", timeout: 5000 },
    ),
  ) as {
    rows: { id: string; role: string; content: string; parts: string | null }[];
    vectors: {
      id: string;
      message_id: string;
      metadata_id: string;
      role: string;
    }[];
    foreignKeyViolations: unknown[];
  };
}

afterAll(async () => {
  const { guard } = await loadMastraForTest();
  try {
    expect(guard.external()).toEqual([]);
  } finally {
    guard.restore();
  }
});

it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  "saves canonical messages before SDK indexing (tool=%s, observation=%s)",
  async (useTool, observe) => {
    const kit = await loadMastraForTest();
    const { MastraCompositeStore } = await import("@mastra/core/storage");
    const { Memory } = await import("@mastra/memory");
    const { SemanticRecall } = await import("@mastra/core/processors");
    const { parseMemoryRequestContext } = await import("@mastra/core/memory");
    const { MockLanguageModelV4 } = await import("ai/test");
    const { createMastraMemoryConfiguration } =
      await import("./mastra/memoryConfiguration.js");
    const { NativeMemoryStorage } =
      await import("./mastra/nativeMemoryStorage.js");
    const { NativeMemoryVector } =
      await import("./mastra/nativeMemoryVector.js");
    const root = mkdtempSync(
      join(tmpdir(), "grimodex-mastra-vector-identity-"),
    );
    const appData = join(root, "app-data");
    mkdirSync(appData);
    const backend = new Backend(appData);
    const workspace = join(root, "workspace");
    const projectId = "r15-project";
    const threadId = "r15-thread";
    const resourceId = "r15-resource";
    const now = new Date("2026-01-01T00:00:00.000Z");
    const color = useTool ? "green" : "blue";
    const shelf = observe ? "upper" : "lower";
    const question = `Is the synthetic ${color} notebook on the ${shelf} shelf?`;
    const reply = `The synthetic ${color} notebook is on the ${shelf} shelf.`;
    try {
      await backend.openWorkspace(workspace);
      await backend.projectCreate({
        projectId,
        title: "Synthetic R15 probe",
        language: "en",
        requestId: "r15-create",
        sessionId: "r15-project-session",
        eventUid: "r15-event",
        origin: "human",
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      });
      const storage = new NativeMemoryStorage(backend, projectId);
      // This test-only indexer records the IDs that Native saved during this turn.
      // It follows the existing history or observation processor in both configurations.
      const savedTurnIds = new Set<string>();
      class CanonicalSemanticRecall extends SemanticRecall {
        async processOutputResult(
          args: Parameters<
            InstanceType<typeof SemanticRecall>["processOutputResult"]
          >[0],
        ) {
          const { messageList, ...context } = args;
          const memoryContext = parseMemoryRequestContext(
            context.requestContext,
          );
          const targetThread = memoryContext?.thread?.id;
          if (
            !messageList ||
            !targetThread ||
            memoryContext.memoryConfig?.readOnly
          )
            return messageList ?? args.messages;
          const messageIds = Array.from(savedTurnIds);
          if (!messageIds.length) return messageList;
          const { messages } = await storage.listMessagesById({ messageIds });
          await super.processOutputResult({
            ...context,
            messages: messages.filter(
              (row) =>
                row.threadId === targetThread &&
                row.resourceId === memoryContext.resourceId &&
                (row.role === "user" || row.role === "assistant"),
            ),
          });
          return messageList;
        }
      }
      const vector = new NativeMemoryVector(backend, projectId);
      const vectorQuery = vi.spyOn(vector, "query");
      const vectorUpsert = vi.spyOn(vector, "upsert");
      const originalSave = storage.saveMessages.bind(storage);
      vi.spyOn(storage, "saveMessages").mockImplementation(async (args) => {
        const saved = await originalSave(args);
        for (const { id, role, threadId: owner } of saved.messages) {
          if (owner === threadId && (role === "user" || role === "assistant"))
            savedTurnIds.add(id);
        }
        return saved;
      });
      await storage.saveResource({
        resource: { id: resourceId, createdAt: now, updatedAt: now },
      });
      await storage.saveThread({
        thread: {
          id: threadId,
          resourceId,
          title: "Synthetic R15",
          createdAt: now,
          updatedAt: now,
        },
      });
      if (observe) {
        await storage.initializeObservationalMemory({
          scope: "thread",
          threadId,
          resourceId,
          config: {},
        });
      }
      const previousId = "prior-user-message";
      await originalSave({
        messages: [
          {
            id: previousId,
            role: "user",
            threadId,
            resourceId,
            createdAt: now,
            content: {
              format: 2,
              parts: [{ type: "text", text: "My previous notebook is red." }],
            },
          },
        ],
      });

      const usage = {
        inputTokens: { total: 7, noCache: 7, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 6, text: 6, reasoning: 0 },
      };
      type Generation = Awaited<
        ReturnType<InstanceType<typeof MockLanguageModelV4>["doGenerate"]>
      >;
      const respond: Generation = {
        content: [{ type: "text", text: reply }],
        finishReason: { unified: "stop", raw: "end_turn" },
        usage,
        warnings: [],
      };
      const callTool: Generation = {
        content: [
          {
            type: "tool-call",
            toolCallId: "r15-tool-1",
            toolName: "syntheticLookup",
            input: "{}",
          },
        ],
        finishReason: { unified: "tool-calls", raw: "tool_use" },
        usage,
        warnings: [],
      };
      const model = new MockLanguageModelV4({
        doGenerate: useTool ? [callTool, respond] : respond,
      });
      const toolOnlyText = "private synthetic tool marker";
      const lookup = vi.fn(async () => ({ trace: toolOnlyText }));
      const tool = kit.createTool({
        id: "syntheticLookup",
        description: "Return a synthetic shelf.",
        inputSchema: kit.jsonSchema<Record<string, never>>({
          type: "object",
          properties: {},
          additionalProperties: false,
        }),
        execute: lookup,
      });
      const memoryEmbedTexts = vi.fn(
        async (_language: string, values: string[]) =>
          JSON.stringify({
            dimension: 384,
            vectors: values.map(() =>
              Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)),
            ),
          }),
      );
      // The test supplies an output processor and leaves SDK recall queries disabled.
      const configuration = createMastraMemoryConfiguration({
        enabled: true,
        language: "en",
        primaryModel: model,
        storage: new MastraCompositeStore({
          id: "r15-probe",
          domains: { memory: storage },
        }),
        vector,
        backend: { memoryEmbedTexts },
      })!;
      const { embedder } = configuration;
      if (!embedder || typeof embedder === "string") {
        throw new Error("The fixture requires an injected embedder");
      }
      const recall = new CanonicalSemanticRecall({
        storage,
        vector,
        embedder,
        embeddingDimension: configuration.embeddingDimension,
        scope: "thread",
      });
      class CanonicalIndexMemory extends Memory {
        async getOutputProcessors(
          ...args: Parameters<
            InstanceType<typeof Memory>["getOutputProcessors"]
          >
        ) {
          return [...(await super.getOutputProcessors(...args)), recall];
        }
      }
      const memory = new CanonicalIndexMemory({
        ...configuration,
        options: {
          ...configuration.options,
          semanticRecall: false,
          ...(observe ? {} : { observationalMemory: false }),
        },
      });
      const agent = new kit.Agent({
        id: "r15-agent",
        name: "R15 probe",
        instructions: "Reply to a synthetic request.",
        model,
        memory,
        ...(useTool ? { tools: { syntheticLookup: tool } } : {}),
      });
      const tasks: Promise<unknown>[] = [];
      const answer = await agent.generate(question, {
        memory: { thread: threadId, resource: resourceId },
        maxSteps: useTool ? 2 : 1,
        serverless: {
          waitUntil: (task) => {
            tasks.push(task);
          },
        },
      });
      await Promise.all(tasks);
      expect(answer.text).toBe(reply);
      expect(vectorQuery).not.toHaveBeenCalled();
      expect(model.doGenerateCalls).toHaveLength(useTool ? 2 : 1);
      expect(lookup).toHaveBeenCalledTimes(useTool ? 1 : 0);

      const before = snapshot(workspace, threadId);
      const finalAssistants = before.rows.filter(
        ({ role, content }) => role === "assistant" && content.includes(reply),
      );
      const attempts = vectorUpsert.mock.calls.flatMap(
        ([args]) => args.metadata ?? [],
      );

      const embeddedTexts = memoryEmbedTexts.mock.calls.flatMap(
        ([, values]) => values,
      );
      expect(embeddedTexts).toEqual(expect.arrayContaining([question, reply]));
      expect(embeddedTexts.join("\n")).not.toContain(toolOnlyText);
      expect(finalAssistants).toHaveLength(1);
      const currentUsers = before.rows.filter(
        ({ role, content }) => role === "user" && content === question,
      );
      expect(currentUsers).toHaveLength(1);
      const assistantId = finalAssistants[0]!.id;
      const expectedIds = [currentUsers[0]!.id, assistantId].sort();
      expect(expectedIds.every((id) => savedTurnIds.has(id))).toBe(true);
      expect(vectorUpsert).toHaveBeenCalledTimes(1);
      expect(attempts.map((row) => row?.message_id).sort()).toEqual(
        expectedIds,
      );
      expect(before.foreignKeyViolations).toEqual([]);
      if (useTool) {
        expect(
          before.rows.some(({ parts }) => parts?.includes("r15-tool-1")),
        ).toBe(true);
      }
      expect(before.vectors).toHaveLength(2);
      expect(
        before.vectors.some(({ message_id }) => message_id === previousId),
      ).toBe(false);
      expect(
        before.vectors.filter(({ message_id }) => message_id === assistantId),
      ).toMatchObject([
        {
          message_id: assistantId,
          metadata_id: assistantId,
          role: "assistant",
        },
      ]);
      expect(
        before.vectors.every(
          ({ message_id, metadata_id, role }) =>
            message_id === metadata_id &&
            before.rows.some(
              (row) => row.id === message_id && row.role === role,
            ),
        ),
      ).toBe(true);

      await storage.deleteMessages([assistantId]);
      const after = snapshot(workspace, threadId);
      expect(after.rows).toEqual(
        before.rows.filter(({ id }) => id !== assistantId),
      );
      expect(after.vectors).toEqual(
        before.vectors.filter(({ message_id }) => message_id !== assistantId),
      );
      expect(after.foreignKeyViolations).toEqual([]);
    } finally {
      try {
        await backend.shutdownWorkspaceLifecycle();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  },
);
