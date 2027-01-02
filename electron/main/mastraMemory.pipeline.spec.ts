import { deferred } from "../test-fixtures/deferred.js";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import { finalizeTurnPayload } from "../shared/turnPayloadFinalizer.js";
import type {
  NapiMemoryBackendLike,
  NapiMemoryVectorBackendLike,
} from "./mastra/napiMemoryBackend.js";
import { NativeMemoryStorage } from "./mastra/nativeMemoryStorage.js";
import { NativeMemoryVector } from "./mastra/nativeMemoryVector.js";
import {
  createAgentLanguageModel,
  grimodexProviderOptions,
} from "./mastra/agentLanguageModel.js";
import {
  createRecordingAudit,
  loadMastraForTest,
  type MastraTestKit,
} from "./mastra/agentModel.testSupport.js";
import type { MastraAgentTurnInput } from "./mastra/agentRuntime.js";
import { MemoryRuntimeOwner } from "./mastra/memoryRuntimeOwner.js";
import {
  AGENT_CALL_OPTIONS,
  AGENT_NO_RETRY_CONFIG,
} from "./mastra/agentModelPolicy.js";
import type { AgentWireArgs, AgentWireMessage } from "./mastra/agentWire.js";
import { openSqliteInChildProcess } from "./sqliteChildProcess.testSupport.js";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => os.tmpdir(),
    getGPUFeatureStatus: () => ({}),
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: {
    fromWebContents: vi.fn(() => null),
    getAllWindows: () => [],
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      mocks.handlers.set(channel, handler),
    on: vi.fn(),
  },
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: () => undefined,
}));

const require = createRequire(import.meta.url);
const ROOT = path.resolve(__dirname, "..", "..");
const ADDON = path.join(
  ROOT,
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
type NativeBackendInstance = NapiBackendLike &
  NapiMemoryBackendLike &
  NapiMemoryVectorBackendLike & {
    shutdownWorkspaceLifecycle(): Promise<void>;
  };
const { Backend: NativeBackend } = require(ADDON) as {
  Backend: new (appData: string) => NativeBackendInstance;
};
let backend: NativeBackendInstance | undefined;
let workspaceRoot: string | undefined;
let kit: MastraTestKit;

beforeAll(async () => {
  kit = await loadMastraForTest();
});

afterAll(() => {
  try {
    expect(kit.guard.external()).toEqual([]);
  } finally {
    kit.guard.restore();
  }
});

afterEach(async () => {
  if (backend) await backend.shutdownWorkspaceLifecycle!();
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true });
  backend = undefined;
  workspaceRoot = undefined;
});

async function openSampleWorkspace(withMemoryOwner = false) {
  const root = mkdtempSync(path.join(os.tmpdir(), "grimodex-mp8b-native-"));
  workspaceRoot = root;
  const appData = path.join(realpathSync(root), "app-data");
  mkdirSync(appData, { recursive: true });
  backend = new NativeBackend(appData);
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const { IPC } = await import("../shared/ipcContract.js");
  const gate = await createProfileEgressGate(backend as NapiBackendLike);
  const memoryOwner = withMemoryOwner
    ? new MemoryRuntimeOwner(backend)
    : undefined;
  const { createMastraTurnOwner } = await import("./mastraTurnOwner.js");
  const turnOwner =
    memoryOwner &&
    createMastraTurnOwner({
      open: false,
      backend,
      memoryOwner,
      profile: gate,
      appVersion: "test",
      loadRuntime: async () => {
        throw new Error("closed test gate");
      },
    });
  registerIpcRouter(
    backend as NapiBackendLike,
    {} as never,
    undefined,
    undefined,
    { active: false } as never,
    gate,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    turnOwner,
  );
  const handler = mocks.handlers.get(IPC.invoke) as (
    event: unknown,
    command: unknown,
    args: unknown,
  ) => Promise<{ ok: boolean; value: unknown; error?: string }>;
  const event = {
    sender: { id: 7, isDestroyed: () => false, once: () => undefined },
  };
  const route = async (command: string, args: Record<string, unknown> = {}) => {
    const response = await handler(event, command, args);
    if (!response.ok) throw new Error(response.error);
    return response.value as Record<string, unknown>;
  };
  const seeded = await route("seed_sample_workspace", {
    language: "ja",
    aiPolicy:
      '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
  });
  await route("open_workspace", { path: seeded.path });
  const scope = {
    expectedWorkspacePath: seeded.path as string,
    projectId: seeded.projectId as string,
  };
  return {
    backend,
    projectId: scope.projectId,
    workspacePath: scope.expectedWorkspacePath,
    scope,
    route,
    gate,
    memoryOwner,
  };
}

function saveKey(runId: string) {
  return { runId, turnId: `turn-${runId}` };
}

async function startMemoryRun(
  backend: NativeBackendInstance,
  projectId: string,
  chatSessionId: string,
  runId = chatSessionId,
) {
  const key = saveKey(runId);
  await backend.agentRunStart!({
    ...key,
    projectId,
    chatSessionId,
    route: "mastra",
    mastraMemoryTurn: true,
    originUserMessageId: `user-${runId}`,
    originAssistantMessageId: `assistant-${runId}`,
    modelProviderId: "anthropic",
    modelId: "fixture",
    endpointHash: "fixture",
  });
  return key;
}

function fixtureStorage(
  backend: NapiMemoryBackendLike,
  projectId: string,
  runId?: string,
) {
  return new NativeMemoryStorage(
    backend,
    projectId,
    undefined,
    undefined,
    undefined,
    () => {
      if (!runId) throw new Error("Unexpected message save");
      return saveKey(runId);
    },
  );
}

async function syntheticSummaryEngine(
  backend: NativeBackendInstance,
  storage: NativeMemoryStorage,
  reply: (prompt: string) => Promise<string>,
) {
  const { Memory } = await import("@mastra/memory");
  const { MastraCompositeStore } = await import("@mastra/core/storage");
  const { createMastraMemoryConfiguration } =
    await import("./mastra/memoryConfiguration.js");
  const { MockLanguageModelV3, convertArrayToReadableStream } =
    await import("ai/test");
  const model = new MockLanguageModelV3({
    doStream: async ({ prompt }) => {
      const summary = await reply(JSON.stringify(prompt));
      return {
        stream: convertArrayToReadableStream([
          { type: "text-start", id: "reply" },
          {
            type: "text-delta",
            id: "reply",
            delta: "<observations>\n" + summary + "\n</observations>",
          },
          { type: "text-end", id: "reply" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "end_turn" },
            usage: {
              inputTokens: {
                total: 20,
                noCache: 20,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: { total: 7, text: 7, reasoning: 0 },
            },
          },
        ]),
      };
    },
  });
  const config = createMastraMemoryConfiguration({
    enabled: true,
    language: "en",
    primaryModel: model,
    storage: new MastraCompositeStore({
      id: "test",
      domains: { memory: storage },
    }),
    vector: false,
    backend,
  })!;
  config.options = { ...config.options, semanticRecall: false };
  const om = await new Memory(config).omEngine;
  if (!om) throw new Error("Expected observational memory");
  return { om, model };
}

describe("記憶が受け取った行の ID", () => {
  async function setup() {
    const { backend, projectId } = await openSampleWorkspace();
    const writer = fixtureStorage(backend, projectId, "first");
    const threadId = "history";
    const resourceId = "resource";
    const createdAt = new Date("2026-01-01T00:00:00Z");
    await writer.saveResource({
      resource: { id: resourceId, createdAt, updatedAt: createdAt },
    });
    for (const id of [threadId, "peer"])
      await writer.saveThread({
        thread: { id, resourceId, title: id, createdAt, updatedAt: createdAt },
      });
    const first = await startMemoryRun(backend, projectId, threadId, "first");
    const message = (id: string, index = 0) => ({
      id,
      threadId,
      resourceId,
      createdAt: new Date(createdAt.getTime() + index * 1000),
      role: "assistant" as const,
      content: {
        format: 2 as const,
        parts: [{ type: "text" as const, text: id }],
      },
    });
    const write = vi.fn((input: unknown) => backend.memoryMessageWrite(input));
    const read = vi.fn((input: unknown) => backend.memoryMessageRead(input));
    const raw = new Proxy(backend, {
      get(target, key) {
        if (key === "memoryMessageWrite") return write;
        if (key === "memoryMessageRead") return read;
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return {
      backend,
      projectId,
      writer,
      first,
      threadId,
      resourceId,
      message,
      write,
      read,
      raw,
    };
  }

  it.each(["鍵なし", "別の窓", "次の回"])(
    "%s で既読行を入れ直さず、実行中の回の鍵がある時だけ新規行を追加する",
    async (scenario) => {
      const {
        backend,
        projectId,
        writer,
        first,
        threadId,
        resourceId,
        message,
        write,
        read,
        raw,
      } = await setup();
      const ids = ["list", "include", "byId", "update", "turnHistory"];
      await startMemoryRun(backend, projectId, "peer");
      await fixtureStorage(backend, projectId, "peer").saveMessages({
        messages: [{ ...message("foreign"), threadId: "peer" }],
      });
      await new NativeMemoryStorage(
        backend,
        projectId,
        undefined,
        undefined,
        undefined,
        () => first,
      ).saveMessages({ messages: ids.map(message) });
      await new MemoryRuntimeOwner(raw).withTurn(
        () => undefined,
        async (scoped) => {
          let key: typeof first | undefined = first;
          const storage = new NativeMemoryStorage(
            scoped,
            projectId,
            undefined,
            { threadId, onUnavailable: vi.fn() },
            undefined,
            () => key,
          );
          const scope = { threadId, resourceId };
          const listed = await storage.listMessages({ ...scope, perPage: 1 });
          const included = await storage.listMessages({
            ...scope,
            perPage: 0,
            include: [{ id: "include" }, { id: "foreign", threadId: "peer" }],
          });
          const selected = await storage.listMessagesById({
            messageIds: ["byId"],
          });
          const updated = await storage.updateMessages({
            messages: [message("update")],
          });
          const history = await storage.listMessages({
            ...scope,
            includeTotal: false,
            perPage: 1,
            orderBy: { field: "createdAt", direction: "DESC" },
          });
          const saved = await storage.saveMessages({
            messages: [message("save")],
          });
          if (scenario === "鍵なし") key = undefined;
          const known = [
            ...listed.messages,
            ...included.messages,
            ...selected.messages,
            ...updated,
            ...history.messages,
            ...saved.messages,
          ];
          expect(known.map((m) => m.id)).toEqual([...ids, "save"]);
          expect(
            read.mock.calls.map(
              ([input]) => (input as { operation: string }).operation,
            ),
          ).toEqual(["list", "list", "byId", "turnHistory"]);
          await expect(
            storage.saveMessages({ messages: [message("foreign")] }),
          ).rejects.toThrow("scope-mismatch");
          const remove = async () => {
            if (scenario === "鍵なし") {
              await storage.deleteMessages(known.map((m) => m.id));
            } else {
              await backend.agentRunInterrupt!({
                runId: "first",
                expectedStatus: "running",
                version: 0,
                reason: "renderer_lost",
              });
              await backend.agentRunDiscard!({ runId: "first", version: 1 });
            }
            expect((await writer.listMessages(scope)).messages).toEqual([]);
          };
          if (scenario === "次の回") {
            await remove();
            key = await startMemoryRun(backend, projectId, threadId, "next");
          }
          const release = deferred<void>();
          write.mockImplementationOnce(async (input) => {
            await release.promise;
            return backend.memoryMessageWrite(input);
          });
          const pending = storage.saveMessages({
            messages: [...known, message("fresh")],
          });
          const [payload] = write.mock.calls.at(-1)! as [
            {
              messages: { id: string; previouslyStored?: boolean }[];
            },
          ];
          expect(
            payload.messages.map(({ id, previouslyStored }) => [
              id,
              previouslyStored,
            ]),
          ).toEqual([
            ...known.map(({ id }) => [id, true]),
            ["fresh", undefined],
          ]);
          if (scenario !== "次の回") await remove();
          release.resolve();
          const result = await pending;
          const expected = scenario === "次の回" ? ["fresh"] : [];
          expect(result.messages.map((m) => m.id)).toEqual(expected);
          if (scenario === "鍵なし") {
            expect(
              (await storage.saveMessages({ messages: known })).messages,
            ).toEqual([]);
          }
          expect(
            (await writer.listMessages(scope)).messages.map((m) => m.id),
          ).toEqual(expected);
          if (key) expect(payload).toMatchObject(key);
          else expect(payload).not.toHaveProperty("runId");
        },
      );
    },
  );

  it.each(["byId", "list"])(
    "観察の印を書き込むときに同じ実体で行を読み直す（%s）",
    async (operation) => {
      const {
        raw,
        projectId,
        writer,
        threadId,
        resourceId,
        message,
        read,
        write,
        backend,
      } = await setup();
      const target = message("observed");
      if (operation === "list") {
        // SDK の日付範囲を Native の文字列表現で渡し、再読込に成功する場合を検査する。
        read.mockImplementation((input) =>
          backend.memoryMessageRead(JSON.parse(JSON.stringify(input))),
        );
      }
      const { messages } = await writer.saveMessages({
        messages: [target, { ...message("prompt", 1), role: "user" }],
      });
      const storage = fixtureStorage(raw, projectId, "first");
      const { om } = await syntheticSummaryEngine(
        raw,
        storage,
        async () => "* 🟡 A note.",
      );
      await om.observe({
        force: true,
        threadId,
        resourceId,
        messages: operation === "list" ? messages.slice(1) : messages,
      });
      if (operation === "list") {
        expect(read).toHaveBeenCalledWith(
          expect.objectContaining({
            operation,
            threadId,
            perPage: 20,
            orderBy: { field: "createdAt", direction: "desc" },
          }),
        );
        const index = read.mock.calls.findIndex(
          ([input]) => (input as { operation: string }).operation === "list",
        );
        const listed = JSON.parse(await read.mock.results[index].value);
        expect(listed.messages).toContainEqual(
          expect.objectContaining({ id: target.id }),
        );
        await storage.saveMessages({ messages: [target] });
      } else {
        expect(read).toHaveBeenCalledWith({
          operation,
          messageIds: [target.id],
        });
      }
      expect(write).toHaveBeenCalledWith({
        operation: "save",
        ...saveKey("first"),
        messages: [
          expect.objectContaining({ id: "observed", previouslyStored: true }),
        ],
      });
    },
  );
});

describe("Mastra memory adapters against the real Native addon", () => {
  it("returns the requested neighbours and history page within their thread", async () => {
    const { backend, projectId } = await openSampleWorkspace();
    const threadId = "range-thread";
    const native = fixtureStorage(backend, projectId, threadId);
    const { InMemoryDB, InMemoryMemory } = await import("@mastra/core/storage");
    const sdk = new InMemoryMemory({ db: new InMemoryDB() });
    const resourceId = "range-resource";
    const createdAt = new Date("2026-11-29T00:00:00.000Z");
    for (const store of [native, sdk]) {
      await store.saveResource({
        resource: { id: resourceId, createdAt, updatedAt: createdAt },
      });
      const messages = ["a", "b", "other", "c", "d", "e", "f"].map((id, i) => ({
        id,
        threadId: id === "other" ? "range-other-thread" : threadId,
        resourceId,
        role: "assistant" as const,
        createdAt: new Date(createdAt.getTime() + i * 1000),
        content: {
          format: 2 as const,
          parts: [{ type: "text" as const, text: id }],
          metadata: { picked: id === "f" },
        },
      }));
      for (const id of [threadId, "range-other-thread"]) {
        await store.saveThread({
          thread: {
            id,
            title: id,
            resourceId,
            createdAt,
            updatedAt: createdAt,
          },
        });
        if (store === native) await startMemoryRun(backend, projectId, id);
        const writer =
          store === native && id !== threadId
            ? fixtureStorage(backend, projectId, id)
            : store;
        await writer.saveMessages({
          messages: messages.filter((row) => row.threadId === id),
        });
      }
    }
    const aroundB = {
      id: "b",
      threadId,
      withPreviousMessages: 1,
      withNextMessages: 1,
    };
    async function compare(
      options: Omit<
        Parameters<typeof native.listMessages>[0],
        "threadId" | "resourceId"
      >,
      ids: string[],
    ) {
      const request = { threadId, resourceId, ...options };
      const [result, expected] = await Promise.all([
        native.listMessages(request),
        sdk.listMessages(request),
      ]);
      expect(result.messages.map((m) => m.id)).toEqual(ids);
      expect(result).toMatchObject({
        messages: expected.messages.map((m) => ({
          id: m.id,
          threadId: m.threadId,
          content: m.content,
        })),
        total: expected.total,
        page: expected.page,
        perPage: expected.perPage,
        hasMore: expected.hasMore,
      });
    }
    await compare({}, ["a", "b", "c", "d", "e", "f"]);
    await compare({ perPage: 2, page: 1 }, ["c", "d"]);
    await compare(
      {
        perPage: 0,
        include: [aroundB, { ...aroundB, id: "c" }, { id: "missing" }],
      },
      ["a", "b", "c", "d"],
    );
    await compare(
      {
        perPage: 0,
        include: [
          { id: "a", withPreviousMessages: 99 },
          { id: "f", withNextMessages: 99 },
        ],
      },
      ["a", "f"],
    );
    await compare(
      {
        perPage: 1,
        page: 1,
        orderBy: { field: "createdAt", direction: "DESC" },
        include: [aroundB],
      },
      ["e", "c", "b", "a"],
    );
    for (const filter of [undefined, { metadata: {} }]) {
      await compare(
        {
          perPage: 1,
          filter,
          include: [
            { id: "c", withPreviousMessages: 99, withNextMessages: 99 },
          ],
        },
        ["a", "b", "c", "d", "e", "f"],
      );
    }
    await compare(
      {
        perPage: 1,
        filter: { metadata: { picked: true } },
        include: [aroundB],
      },
      ["a", "b", "c", "f"],
    );
    // 期間の両端は、c と e の保存の時刻。
    const start = new Date(createdAt.getTime() + 3000);
    const end = new Date(createdAt.getTime() + 5000);
    for (const [dateRange, ids] of [
      [{ start }, ["c", "d", "e", "f"]],
      // 要約の後の読みは、最後の発言の 1 ミリ秒後から始める。
      [{ start: new Date(start.getTime() + 1) }, ["d", "e", "f"]],
      [{ end }, ["a", "b", "c", "d", "e"]],
      [{ start, end }, ["c", "d", "e"]],
      [{ start, end, startExclusive: true, endExclusive: true }, ["d"]],
    ] as const)
      await compare({ filter: { dateRange } }, [...ids]);
    // An include can add neighbours only from a thread named in the request.
    const foreign = await native.listMessages({
      threadId,
      resourceId,
      perPage: 0,
      include: [
        { ...aroundB, id: "other", threadId: "range-other-thread" },
        { ...aroundB, threadId: "range-other-thread" },
      ],
    });
    expect(foreign).toMatchObject({ messages: [], total: 0, hasMore: false });
  });

  it("pages Native threads through the SDK without advertising observation history search", async () => {
    const ws = await openSampleWorkspace();
    const { AgentController } = await import("@mastra/core/agent-controller");
    const { MastraCompositeStore } = await import("@mastra/core/storage");
    const { noopObserve } = await import("@mastra/core/tools");
    const { Memory } = await import("@mastra/memory");
    const { MockLanguageModelV4 } = await import("ai/test");
    const storage = fixtureStorage(ws.backend, ws.projectId);
    const resourceId = "capability-resource";
    const threadId = "visible-thread";
    const now = new Date();
    await storage.saveResource({
      resource: { id: resourceId, createdAt: now, updatedAt: now },
    });
    await storage.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: "Visible thread",
        createdAt: now,
        updatedAt: now,
      },
    });
    // Fill the pinned SDK's first page with threads its caller excludes.
    for (let index = 1; index <= 50; index++) {
      const later = new Date(now.getTime() + index * 1000);
      await storage.saveThread({
        thread: {
          id: `forked-thread-${index}`,
          resourceId,
          title: `Forked thread ${index}`,
          createdAt: later,
          updatedAt: later,
          metadata: { forkedSubagent: true },
        },
      });
    }

    const store = new MastraCompositeStore({
      id: "capabilities",
      domains: { memory: storage },
    });
    const controller = new AgentController({
      id: "read-only",
      storage: store,
      modes: [{ id: "read" }],
    });
    const listThreads = vi.spyOn(storage, "listThreads");
    expect(storage.listThreadsPaginatesInMemory).toBe(false);
    const threads = await controller.queryThreads({ resourceId, limit: 1 });
    expect(threads.map((thread) => thread.id)).toEqual([threadId]);
    expect(listThreads.mock.calls.map(([request]) => request)).toEqual(
      [50, 100].map((perPage) => ({
        filter: { resourceId },
        page: 0,
        perPage,
        orderBy: { field: "updatedAt", direction: "DESC" },
      })),
    );

    const initial = await storage.initializeObservationalMemory({
      scope: "thread",
      threadId,
      resourceId,
      config: {},
    });
    const history = vi.spyOn(storage, "getObservationalMemoryHistory");
    expect(
      await storage.getObservationalMemoryHistory(threadId, resourceId, 1),
    ).toMatchObject([{ id: initial.id, threadId }]);
    history.mockClear();

    const model = new MockLanguageModelV4();
    const doEmbed = vi.fn(async () => {
      throw new Error("Observation history grouping does not use embeddings");
    });
    const memory = new Memory({
      storage: store,
      vector: new NativeMemoryVector(ws.backend, ws.projectId),
      embedder: {
        specificationVersion: "v2",
        provider: "fixture",
        modelId: "fixture-embedder",
        maxEmbeddingsPerCall: 1,
        supportsParallelCalls: false,
        doEmbed,
      },
      options: {
        semanticRecall: false,
        observationalMemory: {
          scope: "thread",
          model,
          retrieval: { scope: "thread", vector: true },
        },
      },
    });
    const recall = memory.listTools().recall?.execute;
    if (!recall) throw new Error("Expected the SDK recall tool");
    const context = {
      memory,
      observe: noopObserve,
      agent: {
        agentId: "read-only",
        toolCallId: "group-paging",
        messages: [],
        suspend: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        threadId,
        resourceId,
      },
    };
    expect(storage.supportsObservationalMemoryHistorySearch).toBe(false);
    await expect(
      recall({ mode: "observations", groupId: "synthetic-group" }, context),
    ).resolves.toMatchObject({
      count: 0,
      results: expect.stringContaining("supporting observation history search"),
    });
    expect(history).not.toHaveBeenCalled();
    expect(doEmbed).not.toHaveBeenCalled();
    expect(model.doGenerateCalls).toEqual([]);
    expect(model.doStreamCalls).toEqual([]);
  });

  it.each([false, true])(
    "includes stored author and observation context once in the primary request (cached=%s)",
    async (cached) => {
      const ws = await openSampleWorkspace();
      const now = new Date();
      const resourceId = "memory-context-resource";
      const chatSessionId = "memory-context-thread";
      const storage = fixtureStorage(ws.backend, ws.projectId, chatSessionId);
      const observation = "The silver telescope is locked in the west gallery.";
      const preference = "Use short paragraphs and a restrained voice.";
      const instructions = "Respond to the author.";
      await storage.saveResource({
        resource: {
          id: resourceId,
          workingMemory: preference,
          createdAt: now,
          updatedAt: now,
        },
      });
      await storage.saveThread({
        thread: {
          id: chatSessionId,
          resourceId,
          title: "Notes",
          createdAt: now,
          updatedAt: now,
        },
      });
      const key = await startMemoryRun(ws.backend, ws.projectId, chatSessionId);
      const initial = await storage.initializeObservationalMemory({
        threadId: chatSessionId,
        resourceId,
        scope: "thread",
        config: {},
      });
      await storage.insertObservationalMemoryRecord({
        ...initial,
        id: "stored-observation",
        activeObservations: `- ${observation}`,
        observationTokenCount: 14,
        updatedAt: new Date(initial.updatedAt.getTime() + 1000),
      });

      const { createMastraAgentRuntime } =
        await import("./mastra/agentRuntime.js");
      const route = {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        apiVariant: null,
        endpointId: null,
        expectedOllamaEndpoint: null,
        thinking: null,
        effort: null,
        reasoningEnabled: null,
        reasoningEffort: null,
        webSearch: null,
      } satisfies MastraAgentTurnInput["route"];
      const audit = createRecordingAudit({
        expectedWorkspacePath: "/fixture",
        projectId: ws.projectId,
        operationId: chatSessionId,
        parentExecutionId: null,
        pathId: "fixture",
      });
      const summarySend = vi.fn(async () => {
        throw new Error("stored context should not require summary generation");
      });
      const summaryRole = {
        admittedAtTurnStart: true,
        route,
        audit,
        send: summarySend,
        assertSendAllowed: () => undefined,
      };
      const requests: AgentWireArgs[] = [];
      const owner = new MemoryRuntimeOwner(ws.backend);
      await owner.withTurn(
        () => undefined,
        (backend) =>
          createMastraAgentRuntime().runTurn({
            instructions,
            messages: [{ role: "user", content: "Where is it?" }],
            memory: {
              backend,
              projectId: ws.projectId,
              chatSessionId,
              getSaveRun: () => key,
              authorWorkingMemoryEnabled: true,
              summary: {
                language: "en",
                observer: summaryRole,
                reflector: summaryRole,
              },
            },
            route,
            systemCacheSegments: cached ? [instructions] : null,
            systemVolatileTail: null,
            signal: new AbortController().signal,
            audit,
            prepareSend(request, context) {
              const system = {
                fallback: context.effectiveSystem ?? "",
                cacheSegments: request.systemCacheSegments ?? undefined,
                volatileTail: request.systemVolatileTail ?? undefined,
              };
              const payload = {
                route: {
                  surface: "agent" as const,
                  provider: "anthropic" as const,
                  model: route.model,
                  apiVariant: null,
                  toolProtocol: "native" as const,
                  contextWindow: 10_000,
                  wireOutputTokens: 1,
                },
                system,
                messages: request.messages,
              };
              const count = (text: string) => text.length;
              const result = finalizeTurnPayload(payload, count);
              expect(result.usage.systemTokens).toBeGreaterThan(
                instructions.length + preference.length + observation.length,
              );
              const withoutObservation = finalizeTurnPayload(
                {
                  ...payload,
                  system: {
                    ...system,
                    fallback: system.fallback.replace(observation, ""),
                    volatileTail: system.volatileTail?.replace(observation, ""),
                  },
                },
                count,
              );
              expect(() =>
                finalizeTurnPayload(
                  {
                    ...payload,
                    route: {
                      ...payload.route,
                      contextWindow:
                        withoutObservation.usage.reservedTotalTokens,
                    },
                  },
                  count,
                ),
              ).toThrow(/context window exceeded/);
              return {
                ...request,
                systemCacheSegments:
                  result.transport.systemCacheSegments ?? null,
                systemVolatileTail: result.transport.systemVolatileTail ?? null,
              };
            },
            async send(request) {
              requests.push(request);
              return {
                blocks: [{ type: "text", content: "A synthetic reply." }],
                stopReason: "end_turn",
              };
            },
          }),
      );
      expect(summarySend).not.toHaveBeenCalled();
      expect(requests).toHaveLength(1);
      const sent = requests[0]!;
      const systemMessages = sent.messages.filter(
        (message) => message.role === "system",
      );
      expect(systemMessages).toHaveLength(1);
      expect(Boolean(sent.systemCacheSegments)).toBe(cached);
      const delivered = cached
        ? sent.systemVolatileTail!
        : systemMessages[0]!.content;
      expect(delivered.split(preference)).toHaveLength(2);
      expect(delivered.split(observation)).toHaveLength(2);
    },
  );

  const resetActions = ["message deletion", "manual clear"] as const;
  async function checkNextTurn(action: (typeof resetActions)[number]) {
    const ws = await openSampleWorkspace();
    const threadId = "purged-observation-thread";
    const storage = fixtureStorage(ws.backend, ws.projectId, threadId);
    const resourceId = "purged-observation-resource";
    const now = new Date("2026-01-01T00:00:00.000Z");
    const survivingText = "Keep the chapter outline for the next reply.";
    const draftText = "An earlier draft in the same conversation.";
    const staleSummary = "An observation based on the removed draft.";
    await storage.saveResource({
      resource: { id: resourceId, createdAt: now, updatedAt: now },
    });
    await storage.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: "Notes",
        createdAt: now,
        updatedAt: now,
      },
    });
    const key = await startMemoryRun(ws.backend, ws.projectId, threadId);
    await storage.saveMessages({
      messages: [
        {
          id: "deleted-draft",
          threadId,
          resourceId,
          role: "user",
          createdAt: now,
          content: { format: 2, parts: [{ type: "text", text: draftText }] },
        },
        {
          id: "surviving-outline",
          threadId,
          resourceId,
          role: "assistant",
          createdAt: new Date(now.getTime() + 1000),
          content: {
            format: 2,
            parts: [
              { type: "text", text: survivingText },
              {
                type: "data-om-observation-end",
                data: { operationType: "observation", cycleId: "old-cycle" },
              },
            ],
          },
        },
      ],
    });
    const initial = await storage.initializeObservationalMemory({
      threadId,
      resourceId,
      scope: "thread",
      config: {},
    });
    await storage.insertObservationalMemoryRecord({
      ...initial,
      id: "obsolete-observation",
      activeObservations: staleSummary,
      lastObservedAt: new Date(now.getTime() + 1000),
      observationTokenCount: 10,
      observedMessageIds: ["deleted-draft", "surviving-outline"],
    });
    const readOutline = async () =>
      (await storage.listMessagesById({ messageIds: ["surviving-outline"] }))
        .messages[0]?.content.parts;
    expect(await readOutline()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "data-om-observation-end" }),
      ]),
    );
    if (action === "message deletion") {
      await ws.route("chat_messages_delete", {
        payload: {
          ...ws.scope,
          sessionId: threadId,
          messageIds: ["deleted-draft"],
        },
      });
    } else {
      await ws.route("author_memory_observations_clear", {
        ...ws.scope,
        threadId,
      });
    }
    expect(
      await storage.getObservationalMemoryHistory(threadId, resourceId),
    ).toEqual([]);
    expect(await readOutline()).toEqual([
      { type: "text", text: survivingText },
    ]);

    const { createMastraAgentRuntime } =
      await import("./mastra/agentRuntime.js");
    const route: MastraAgentTurnInput["route"] = {
      provider: "anthropic",
      model: "fixture-model",
      apiVariant: null,
      endpointId: null,
      expectedOllamaEndpoint: null,
      thinking: null,
      effort: null,
      reasoningEnabled: null,
      reasoningEffort: null,
      webSearch: null,
    };
    const audit = createRecordingAudit({
      expectedWorkspacePath: ws.workspacePath,
      projectId: ws.projectId,
      operationId: threadId,
      parentExecutionId: null,
      pathId: "fixture",
    });
    const summarySend = vi.fn(async () => {
      throw new Error("unexpected observation call");
    });
    const summaryRole = {
      admittedAtTurnStart: true,
      route,
      audit,
      send: summarySend,
      assertSendAllowed: () => undefined,
    };
    const sent: AgentWireArgs[] = [];
    const owner = new MemoryRuntimeOwner(ws.backend);
    await owner.withTurn(
      () => undefined,
      (backend) =>
        createMastraAgentRuntime().runTurn({
          instructions: "Continue the conversation.",
          messages: [{ role: "user", content: "Continue the outline." }],
          memory: {
            backend,
            getSaveRun: () => key,
            projectId: ws.projectId,
            chatSessionId: threadId,
            summary: {
              language: "en",
              observer: summaryRole,
              reflector: summaryRole,
            },
          },
          route,
          systemCacheSegments: null,
          systemVolatileTail: null,
          signal: new AbortController().signal,
          audit,
          send: async (request) => {
            sent.push(request);
            return {
              blocks: [{ type: "text", content: "I will continue it." }],
              stopReason: "end_turn",
            };
          },
        }),
    );
    expect(sent).toHaveLength(1);
    const prompt = JSON.stringify(sent[0].messages);
    expect(prompt).toContain(survivingText);
    if (action === "message deletion") expect(prompt).not.toContain(draftText);
    else expect(prompt).toContain(draftText);
    expect(prompt).not.toContain(staleSummary);
    expect(summarySend).not.toHaveBeenCalled();
  }
  it.each(resetActions)("the next turn sees history after %s", checkNextTurn);

  it("round-trips project settings and handwritten notes through the real IPC router", async () => {
    const { route, backend, scope } = await openSampleWorkspace();
    const { getAuthorMemorySettings } =
      await import("./mastra/authorMemorySettings.js");
    const { DEFAULT_AUTHOR_MEMORY_SETTINGS: defaults } =
      await import("../shared/authorMemorySettings.js");
    expect(await route("author_memory_settings_get", scope)).toEqual(defaults);
    await Promise.all([
      route("author_memory_setting_set", {
        ...scope,
        change: { key: "workingMemory", value: true },
      }),
      route("author_memory_setting_set", {
        ...scope,
        change: { key: "memoryModel", value: "author-selected-id" },
      }),
    ]);
    const persisted = {
      ...defaults,
      workingMemory: true,
      memoryModel: "author-selected-id",
    };
    expect(
      await getAuthorMemorySettings(
        backend,
        scope.expectedWorkspacePath,
        scope.projectId,
      ),
    ).toEqual(persisted);
    await expect(
      route("author_memory_setting_set", {
        ...scope,
        expectedWorkspacePath: path.dirname(scope.expectedWorkspacePath),
        change: { key: "semanticRecall", value: true },
      }),
    ).rejects.toThrow("AUTHOR_MEMORY_WORKSPACE_CHANGED");
    expect(await route("author_memory_settings_get", scope)).toEqual(persisted);
    await expect(
      route("author_memory_note_set", {
        ...scope,
        projectId: "missing",
        note: "unused",
      }),
    ).rejects.toThrow("scope-mismatch");
    const storage = fixtureStorage(backend, scope.projectId);
    expect(await storage.getProjectResource()).toBeNull();
    await route("author_memory_note_set", { ...scope, note: null });
    expect(await storage.getProjectResource()).toBeNull();
    expect(await route("author_memory_note_get", scope)).toBeNull();
    const note = " 改行を残す\n作者の手書きメモ。 ";
    await route("author_memory_note_set", { ...scope, note });
    const created = await storage.getProjectResource();
    expect(created?.workingMemory).toBe(note);
    await storage.updateResource({
      resourceId: created!.id,
      metadata: { other: true },
    });
    await route("author_memory_note_set", { ...scope, note: "修正したメモ" });
    expect(await route("author_memory_note_get", scope)).toBe("修正したメモ");
    await route("author_memory_setting_set", {
      ...scope,
      change: { key: "workingMemory", value: false },
    });
    expect(await route("author_memory_note_get", scope)).toBe("修正したメモ");
    await route("author_memory_note_set", { ...scope, note: null });
    expect(await route("author_memory_note_get", scope)).toBeNull();
    expect(await storage.getProjectResource()).toMatchObject({
      id: created!.id,
      metadata: { other: true },
    });
    expect(
      await route("author_memory_setting_set", {
        ...scope,
        change: { key: "memoryModel", value: "" },
      }),
    ).toEqual(defaults);
  });

  it("denies every author command through the restricted Main router and Native backend", async () => {
    const { backend, gate, route, scope } = await openSampleWorkspace();
    const { activateThroughMain } =
      await import("./profileActivation.test.support.js");
    await route("author_memory_note_set", {
      ...scope,
      note: "retained author note",
    });
    expect(await activateThroughMain(backend, gate)).toEqual({
      status: "activated",
    });
    for (const [command, args] of [
      ["author_memory_settings_get", scope],
      [
        "author_memory_setting_set",
        { ...scope, change: { key: "workingMemory", value: true } },
      ],
      ["author_memory_note_get", scope],
      ["author_memory_note_set", { ...scope, note: null }],
      ["author_memory_observations_clear", { ...scope, threadId: "unused" }],
    ] as const) {
      await expect(route(command, args)).rejects.toThrow(
        "D2A_EGRESS_DENIED: plaintext-publication",
      );
    }
    await expect(
      backend.authorMemoryNoteGet!(
        scope.expectedWorkspacePath,
        scope.projectId,
      ),
    ).rejects.toThrow("D2A_EGRESS_DENIED");
    await expect(
      backend.authorMemoryNoteSet!(
        scope.expectedWorkspacePath,
        scope.projectId,
        null,
      ),
    ).rejects.toThrow("D2A_EGRESS_DENIED");
  });

  it("manually clears every generation and SDK cursor for just the selected conversation", async () => {
    const { route, backend, scope, memoryOwner } =
      await openSampleWorkspace(true);
    const storage = fixtureStorage(backend, scope.projectId);
    const resourceId = "existing-resource";
    const now = new Date();
    await storage.saveResource({
      resource: {
        id: resourceId,
        createdAt: now,
        updatedAt: now,
        metadata: { legacy: 1 },
      },
    });
    await route("author_memory_note_set", { ...scope, note: "作者のメモ" });
    expect(await storage.getProjectResource()).toMatchObject({
      id: resourceId,
      workingMemory: "作者のメモ",
      metadata: { legacy: 1 },
    });
    const metadata = {
      keep: 2,
      mastra: {
        sibling: true,
        om: { extracted: { currentTask: "合成の観測" } },
      },
    };
    for (const threadId of ["chosen", "peer"]) {
      await storage.saveThread({
        thread: {
          id: threadId,
          resourceId,
          title: threadId,
          createdAt: now,
          updatedAt: now,
          metadata,
        },
      });
      const initial = await storage.initializeObservationalMemory({
        scope: "thread",
        threadId,
        resourceId,
        config: {},
      });
      await storage.insertObservationalMemoryRecord({
        ...initial,
        id: `${threadId}-reflection`,
        originType: "reflection",
        generationCount: 1,
      });
      expect(
        await storage.getObservationalMemoryHistory(threadId, resourceId),
      ).toHaveLength(2);
    }
    const otherProject = "other-project";
    await backend.projectCreate!({
      projectId: otherProject,
      requestId: "p",
      sessionId: "p",
      eventUid: "pe",
      origin: "human",
      title: "Other",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });
    await expect(
      route("author_memory_observations_clear", {
        ...scope,
        projectId: otherProject,
        threadId: "chosen",
      }),
    ).rejects.toThrow("scope-mismatch");
    await expect(
      route("author_memory_observations_clear", {
        ...scope,
        threadId: "nir1-local-test",
      }),
    ).rejects.toThrow("scope-mismatch");
    expect(
      await storage.getObservationalMemoryHistory("chosen", resourceId),
    ).toHaveLength(2);
    // The SDK writes its thread cursor in a later await after saving observations.
    // Hold that boundary with the real scoped storage and the real SQLite update.
    const thread = {
      threadId: "chosen",
      projectId: scope.projectId,
      workspaceId: scope.expectedWorkspacePath,
    };
    const cursorRead = deferred<void>();
    const resumeUpdate = deferred<void>();
    const lateCursor = {
      ...metadata,
      mastra: {
        ...metadata.mastra,
        om: {
          ...metadata.mastra.om,
          lastObservedMessageCursor: {
            createdAt: now.toISOString(),
            id: "late-sdk-cursor",
          },
        },
      },
    };
    const turn = memoryOwner!.withTurn(
      () => {},
      async (scoped) => {
        const sdkStorage = fixtureStorage(scoped, scope.projectId);
        const observed = await sdkStorage.getThreadById({
          threadId: thread.threadId,
          resourceId,
        });
        expect(observed?.metadata).toEqual(metadata);
        cursorRead.resolve();
        await resumeUpdate.promise;
        await sdkStorage.patchThread({
          id: thread.threadId,
          metadata: lateCursor,
        });
        return sdkStorage;
      },
      () => true,
      thread,
    );
    await Promise.race([cursorRead.promise, turn]);
    try {
      // Native accepts this spelling of the current workspace; the Main lock
      // uses its issued workspace binding and therefore covers aliases too.
      await expect(
        route("author_memory_observations_clear", {
          ...scope,
          expectedWorkspacePath: scope.expectedWorkspacePath + "/.",
          threadId: thread.threadId,
        }),
      ).rejects.toThrow("MEMORY_ADMISSION_CLOSED");
      await expect(
        route("author_memory_observations_clear", {
          ...scope,
          threadId: "missing-peer",
        }),
      ).rejects.toThrow("scope-mismatch");
    } finally {
      resumeUpdate.resolve();
    }
    const oldStorage = await turn;
    expect(
      (await storage.getThreadById({ threadId: thread.threadId, resourceId }))
        ?.metadata,
    ).toEqual(lateCursor);
    await route("author_memory_observations_clear", {
      ...scope,
      expectedWorkspacePath: scope.expectedWorkspacePath + "/.",
      threadId: "chosen",
    });
    await route("author_memory_observations_clear", {
      ...scope,
      threadId: "chosen",
    });
    await expect(
      oldStorage.patchThread({ id: thread.threadId, metadata: lateCursor }),
    ).rejects.toThrow("ADAPTER_CLOSED");
    expect(
      await storage.getObservationalMemoryHistory("chosen", resourceId),
    ).toEqual([]);
    expect(
      await storage.getObservationalMemoryHistory("peer", resourceId),
    ).toHaveLength(2);
    expect(
      (await storage.getThreadById({ threadId: "chosen", resourceId }))
        ?.metadata,
    ).toEqual({ keep: 2, mastra: { sibling: true } });
    expect(
      (await storage.getThreadById({ threadId: "peer", resourceId }))?.metadata,
    ).toEqual(metadata);
    expect(await route("author_memory_note_get", scope)).toBe("作者のメモ");
    expect(
      await route("author_memory_note_get", {
        ...scope,
        projectId: otherProject,
      }),
    ).toBeNull();
  });

  async function terminalFixture(recorded = true) {
    const { createMastraAgentRuntime } =
      await import("./mastra/agentRuntime.js");
    const { fixtureAudit, route, tool } =
      await import("../test-fixtures/mastraDurableStepProtocol.js");
    const { backend, projectId, workspacePath } = await openSampleWorkspace();
    const owner = new MemoryRuntimeOwner(backend);
    const resourceId = "terminal-resource";
    const threadId = "terminal-thread";
    const runId = "terminal-run";
    const getSaveRun = () => (recorded ? { runId, turnId: "turn" } : undefined);
    const storage = new NativeMemoryStorage(
      backend,
      projectId,
      undefined,
      undefined,
      undefined,
      getSaveRun,
    );
    const now = new Date();
    await storage.saveResource({
      resource: { id: resourceId, createdAt: now, updatedAt: now },
    });
    await storage.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: threadId,
        createdAt: now,
        updatedAt: now,
      },
    });
    const db = await openSqliteInChildProcess(
      path.join(workspacePath, "grimodex.db"),
    );
    const start = {
      runId,
      projectId,
      chatSessionId: threadId,
      turnId: "turn",
      route: "mastra",
      mastraMemoryTurn: true,
      originUserMessageId: "author",
      originAssistantMessageId: "reply",
      modelProviderId: "fixture",
      modelId: "fixture",
      endpointHash: "endpoint",
    };
    const rows = () =>
      db
        .prepare(
          `SELECT m.id,m.role,m.content,m.metadata,p.parts_json FROM chat_messages m LEFT JOIN mastra_message_parts p ON m.id=p.message_id WHERE session_id=? ORDER BY m.rowid`,
        )
        .all(threadId);
    const requests: AgentWireArgs[] = [];
    const summaryRole = {
      admittedAtTurnStart: true,
      route,
      audit: fixtureAudit(projectId, "summary"),
      assertSendAllowed: () => {},
      send: async () => ({
        stopReason: "end_turn" as const,
        blocks: [
          {
            type: "text" as const,
            content: "<observations>\n- Sample.\n</observations>",
          },
        ],
      }),
    };
    const definition = {
      ...tool,
      inputSchema: { ...tool.inputSchema, required: [] },
    };
    const run = (content: string, onSend?: (index: number) => Promise<void>) =>
      owner.withTurn(
        () => {},
        (scoped) =>
          createMastraAgentRuntime().runTurn({
            memory: {
              backend: scoped,
              projectId,
              chatSessionId: threadId,
              getSaveRun,
              summary: {
                language: "en",
                observer: summaryRole,
                reflector: summaryRole,
              },
            },
            instructions: "system",
            messages: [{ role: "user", content }],
            route,
            systemCacheSegments: null,
            systemVolatileTail: null,
            signal: new AbortController().signal,
            audit: fixtureAudit(projectId, "terminal"),
            toolDefinitions: [definition],
            bindings: [
              {
                ...definition,
                execute: async () => ({
                  text: "result-token",
                  summary: "",
                  tokensUsed: 2,
                }),
              },
            ],
            countTokens: (text) => text.length,
            tokenBudget: 500000,
            send: async (request) => {
              const index = requests.push(request);
              await onSend?.(index);
              return index === 1
                ? {
                    stopReason: "tool_use",
                    blocks: [
                      {
                        type: "thinking",
                        content: "reason-token",
                        signature: "sig-token",
                      },
                      { type: "text", content: "prose-token" },
                      {
                        type: "tool_use",
                        name: tool.name,
                        id: "one",
                        input: { id: "args-token" },
                      },
                      {
                        type: "tool_use",
                        name: tool.name,
                        id: "two",
                        input: {},
                      },
                    ],
                  }
                : {
                    stopReason: "end_turn",
                    blocks: [{ type: "text", content: "end-token" }],
                  };
            },
          }),
      );
    const interrupt = () =>
      backend.agentRunInterrupt!({
        runId,
        expectedStatus: "running",
        version: 0,
        reason: "renderer_lost",
      });
    const digest = `sha256:${createHash("sha256").update(JSON.stringify("result-token")).digest("hex")}`;
    return {
      backend,
      db,
      run,
      start,
      rows,
      requests,
      interrupt,
      digest,
      storage,
      resourceId,
      threadId,
    };
  }

  it.each([false, true])(
    "中断後の破棄は道具の結果を含む行を除く（起点あり=%s）",
    async (origin) => {
      const { backend, db, run, start, rows, interrupt, digest } =
        await terminalFixture();
      try {
        if (origin)
          await db
            .prepare(
              "INSERT INTO chat_messages(id,session_id,role,content) VALUES ('author',?,'user','request-token')",
            )
            .run(start.chatSessionId);
        await backend.agentRunStart!(start);
        await run("request-token", async (index) => {
          if (index !== 2) return;
          expect(JSON.stringify(await rows())).toContain(digest);
          await interrupt();
          throw new Error("interrupted");
        }).catch((e: unknown) =>
          expect(e).toMatchObject({ origin: new Error("interrupted") }),
        );
        const before = await rows();
        const checkpoint = await db
          .prepare("SELECT checkpoint FROM agent_runs WHERE run_id=?")
          .get(start.runId);
        const result = before.find((row) =>
          String(row.parts_json).includes(digest),
        );
        expect(result).toBeDefined();
        expect(
          JSON.parse(String(checkpoint?.checkpoint)).writtenMessageIds,
        ).toContain(result!.id);
        for (const marker of ["reason-token", "prose-token", "args-token"])
          expect(result!.parts_json).toContain(marker);
        await backend.agentRunDiscard!({ runId: start.runId, version: 1 });
        const after = await rows();
        expect(after.map((row) => row.id)).not.toContain(result!.id);
        expect(after.map((row) => row.content)).toEqual(
          origin ? ["request-token"] : [],
        );
      } finally {
        await db.close();
      }
    },
  );

  it("承認待ちの回で鍵なしの窓からの新規保存を拒み画面の返答を保つ", async () => {
    const { backend, db, run, start, rows, digest } =
      await terminalFixture(false);
    const { runId } = start;
    try {
      await db
        .prepare(
          "INSERT INTO chat_messages(id,session_id,role,content) VALUES ('reply',?,'assistant','screen')",
        )
        .run(start.chatSessionId);
      await backend.agentRunStart!(start);
      await run("request-token", async (index) => {
        if (index !== 1) return;
        const call = {
          executionId: "exec",
          toolCallId: "one",
          argsDigest: "args",
        };
        await backend.agentRunAppendToolCalls!({
          runId,
          entries: [
            {
              ...call,
              name: "get_scene",
              canonicalArgs: {},
              chatMessageId: "reply",
              mainOwnedProvenanceId: "",
              model: "fixture",
              capabilityState: "not_issued",
              executionState: "pending",
            },
          ],
        });
        await backend.agentRunOpenApproval!({
          ...call,
          runId,
          expectedVersion: 0,
          interactionId: "approval",
          toolName: "get_scene",
          request: "approve?",
          targetBasis: [
            { sourceKind: "codex", sourceId: "entry-1", version: "rev-1" },
          ],
        });
      });
      const messages = await rows();
      expect(messages.find((m) => m.id === "reply")).toMatchObject({
        content: "screen",
        parts_json: null,
      });
      const checkpoint = await db
        .prepare("SELECT checkpoint FROM agent_runs WHERE run_id=?")
        .get(runId);
      expect(messages).toHaveLength(1);
      expect(JSON.stringify(messages)).not.toContain(digest);
      expect(checkpoint?.checkpoint).toBeNull();
      await backend.agentRunInterrupt!({
        runId,
        expectedStatus: "waiting_approval",
        version: 1,
        reason: "renderer_lost",
      });
      await backend.agentRunDiscard!({ runId, version: 2 });
      expect(await rows()).toEqual(messages);
    } finally {
      await db.close();
    }
  });

  it("長い依頼文の破棄は起点の一行を保つ", async () => {
    const { backend, db, run, start, rows, interrupt } =
      await terminalFixture();
    const request = "long-token ".repeat(18000);
    try {
      await backend.agentRunStart!(start);
      await run(request, async () => {
        expect((await rows()).some((row) => row.content === request)).toBe(
          true,
        );
        await interrupt();
        throw new Error("interrupted");
      }).catch((e: unknown) =>
        expect(e).toMatchObject({ origin: new Error("interrupted") }),
      );
      await db
        .prepare(
          "INSERT INTO chat_messages(id,session_id,role,content) VALUES ('author',?,'user',?)",
        )
        .run(start.chatSessionId, request);
      const copies = async () =>
        (await rows())
          .filter((row) => row.content === request)
          .map((row) => row.id);
      expect(await copies()).toHaveLength(2);
      await backend.agentRunDiscard!({ runId: start.runId, version: 1 });
      expect(await copies()).toEqual(["author"]);
    } finally {
      await db.close();
    }
  });

  it.each(["completed", "record_failed", "user_stop", "invalid"])(
    "終端後の履歴は本文と道具の対を保つ（%s）",
    async (target) => {
      const {
        backend,
        db,
        run,
        start,
        rows,
        requests,
        digest,
        storage,
        threadId,
        resourceId,
      } = await terminalFixture();
      const { runId } = start;
      try {
        await backend.agentRunStart!(start);
        await run("request-token");
        await storage.saveMessages({
          messages: [
            {
              id: "thought",
              threadId,
              resourceId,
              role: "assistant",
              createdAt: new Date(),
              content: {
                format: 2,
                parts: [
                  { type: "reasoning", reasoning: "only-token", details: [] },
                ],
              },
            },
          ],
        });
        const before = await rows();
        expect(JSON.stringify(before)).toContain("reason-token");
        expect(JSON.stringify(before)).toContain(digest);
        if (target === "invalid")
          await db
            .prepare(
              "UPDATE agent_runs SET checkpoint_digest='invalid' WHERE run_id=?",
            )
            .run(runId);
        if (target === "completed" || target === "invalid") {
          await backend.agentRunBeginFinalizing!({
            runId,
            expectedStatus: "running",
            version: 0,
            target: "completed",
            assistantMessageId: "reply",
          });
          await backend.agentRunFinishFinalizing!({ runId, version: 1 });
        } else
          await backend.agentRunFinishWithoutMessages!({
            runId,
            expectedVersion: 0,
            target,
          });
        const after = await rows();
        await run("continue");
        const history = requests.at(-1)!.messages;
        expect(JSON.stringify(history)).toContain("end-token");
        expect(after).toEqual(
          before.map((row) => {
            const content = JSON.parse(String(row.parts_json));
            content.parts = content.parts.filter(
              (part: { type: string }) => part.type !== "reasoning",
            );
            delete content.reasoning;
            return { ...row, parts_json: JSON.stringify(content) };
          }),
        );
        expect(JSON.stringify([history, after])).not.toMatch(
          /reason-token|only-token|sig-token/,
        );
        expect(JSON.stringify(history)).toContain("prose-token");
        expect(
          history.filter(
            (m) => m.role === "assistant" && !m.content && !m.toolUses?.length,
          ),
        ).toEqual([]);
        expect(
          history.flatMap((m) =>
            m.role === "tool_result"
              ? [m.toolUseId]
              : m.role === "assistant"
                ? (m.toolUses ?? []).map((call) => `call:${call.id}`)
                : [],
          ),
        ).toEqual(["call:one", "call:two", "one", "two"]);
        expect(
          history.flatMap((m) =>
            m.role === "assistant" ? (m.toolUses ?? []) : [],
          ),
        ).toEqual([
          { name: "get_scene", id: "one", input: { id: "args-token" } },
          { name: "get_scene", id: "two", input: {} },
        ]);
        expect(
          history
            .filter((m) => m.role === "tool_result")
            .map((m) => [m.toolUseId, m.content]),
        ).toEqual([
          ["one", digest],
          ["two", digest],
        ]);
      } finally {
        await db.close();
      }
    },
  );

  async function reuseTurnFixture() {
    const { createMastraAgentRuntime } =
      await import("./mastra/agentRuntime.js");
    const { fixtureAudit, route, tool } =
      await import("../test-fixtures/mastraDurableStepProtocol.js");
    const { backend, projectId } = await openSampleWorkspace();
    const threadId = "reuse-thread";
    const storage = fixtureStorage(backend, projectId, threadId);
    const owner = new MemoryRuntimeOwner(backend);
    const resourceId = "reuse-resource";
    const now = new Date();
    await storage.saveResource({
      resource: { id: resourceId, createdAt: now, updatedAt: now },
    });
    await storage.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: threadId,
        createdAt: now,
        updatedAt: now,
      },
    });
    const key = await startMemoryRun(backend, projectId, threadId);
    const inputs = ["A", "B"].map((id) => ({ id, chapter: "fixture" }));
    const requests: AgentWireArgs[] = [];
    let execution = 0;
    const summaryRole = {
      admittedAtTurnStart: true,
      route,
      audit: fixtureAudit(projectId, "summary"),
      send: async () => {
        throw new Error("unexpected summary call");
      },
      assertSendAllowed: () => undefined,
    };
    const runWith = (
      {
        history = [],
        memory = {},
      }: {
        history?: MastraAgentTurnInput["messages"];
        /** 記憶の無い回は null。 */
        memory?: Partial<NonNullable<MastraAgentTurnInput["memory"]>> | null;
      },
      content: string,
      ...calls: typeof inputs
    ) =>
      owner.withTurn(
        () => {},
        (scoped) =>
          createMastraAgentRuntime().runTurn({
            ...(memory && {
              memory: {
                backend: scoped,
                projectId,
                chatSessionId: threadId,
                getSaveRun: () => key,
                ...memory,
              },
            }),
            instructions: "system",
            messages: [...history, { role: "user", content }],
            route,
            systemCacheSegments: null,
            systemVolatileTail: null,
            signal: new AbortController().signal,
            audit: fixtureAudit(projectId, content),
            toolDefinitions: [tool],
            bindings: [
              {
                ...tool,
                execute: async () => ({
                  text: `R${++execution}`,
                  summary: "",
                  tokensUsed: 2,
                }),
              },
            ],
            countTokens: (text) => text.length,
            tokenBudget: 1000,
            send: async (request) => {
              const input = calls.shift();
              requests.push(request);
              return input
                ? {
                    stopReason: "tool_use",
                    blocks: [
                      { type: "tool_use", id: "X", name: tool.name, input },
                    ],
                  }
                : {
                    stopReason: "end_turn",
                    blocks: [{ type: "text", content: "done" }],
                  };
            },
          }),
      );
    /** 要約が働く回。昔の発言は DB の行から送る。 */
    const run = (content: string, ...calls: typeof inputs) =>
      runWith(
        {
          memory: {
            summary: {
              language: "ja",
              observer: summaryRole,
              reflector: summaryRole,
            },
          },
        },
        content,
        ...calls,
      );
    const read = () =>
      storage.listMessages({ threadId, resourceId, perPage: false });
    const expected = inputs.map((args, index) => ({
      toolCallId: "X",
      toolName: tool.name,
      args,
      result: `sha256:${createHash("sha256")
        .update(JSON.stringify(`R${index + 1}`))
        .digest("hex")}`,
    }));
    return {
      run,
      runWith,
      inputs,
      requests,
      read,
      expected,
      tool,
      storage,
      resourceId,
    };
  }

  /** 記憶の無い回は、続いた AI の発言を SDK が 1 件につなぐ。画面の履歴は、そのままの区切りで送る。 */
  const joinAssistant = (messages: AgentWireArgs["messages"]) =>
    messages.reduce<AgentWireArgs["messages"]>((joined, message) => {
      const last = joined.at(-1);
      if (last?.role !== "assistant" || message.role !== "assistant")
        return [...joined, message];
      return [
        ...joined.slice(0, -1),
        { ...message, content: `${last.content}\n${message.content}` },
      ];
    }, []);
  const talk = (count: number): MastraAgentTurnInput["messages"] =>
    Array.from({ length: count }, (_, i) => ({
      role: i % 2 ? ("assistant" as const) : ("user" as const),
      content: `${i % 2 ? "返答" : "発言"}${i}`,
    }));
  it.each([
    ["無し", []],
    ["短い", talk(4)],
    ["10 件を超える", talk(40)],
    [
      "同じ文と、返答の無い発言",
      [
        { role: "user", content: "続けて" },
        { role: "user", content: "続けて" },
        { role: "assistant", content: "はい" },
        { role: "user", content: "次の依頼" },
      ],
    ],
    [
      "空の発言を含む",
      [
        { role: "user", content: "" },
        { role: "assistant", content: "前の返答" },
        { role: "user", content: " \n" },
        { role: "user", content: "発言" },
        { role: "assistant", content: "返答" },
      ],
    ],
    [
      "AI の発言から始まり、AI の発言が続く",
      [
        { role: "assistant", content: "ここまでの要約" },
        { role: "assistant", content: "前の返答" },
        { role: "user", content: "発言" },
        { role: "assistant", content: "返答" },
      ],
    ],
  ] as [string, MastraAgentTurnInput["messages"]][])(
    "要約が働かない回は、画面の履歴を記憶の無い回と同じ順で送り、今回だけを保存する（履歴：%s）",
    async (_, history) => {
      const sent: AgentWireArgs["messages"][][] = [];
      for (const memory of [null, { authorWorkingMemoryEnabled: false }]) {
        const f = await reuseTurnFixture();
        // 前の回の行は DB にもある。画面の履歴に無い行は送らない。
        await f.runWith({}, "DB だけの発言", f.inputs[0]!);
        const before = (await f.read()).messages;
        expect(before).toHaveLength(2);
        f.requests.length = 0;
        await f.runWith({ history, memory }, "続けて", ...f.inputs);
        sent.push(f.requests.map(({ messages }) => messages));
        const { messages } = await f.read();
        expect(messages.slice(0, 2)).toEqual(before);
        expect(
          messages.slice(2).map(({ role, content }) => [role, content.content]),
        ).toEqual(
          memory
            ? [
                ["user", "続けて"],
                ["assistant", "done"],
              ]
            : [],
        );
      }
      const [without, withMemory] = sent;
      const shown = history.filter(
        ({ role, content }) => role !== "user" || content.trim(),
      );
      expect(withMemory).toHaveLength(3);
      expect(withMemory!.map(joinAssistant)).toEqual(without);
      for (const [i, messages] of withMemory!.entries()) {
        expect(messages.slice(0, shown.length + 2)).toEqual([
          { role: "system", content: "system" },
          ...shown,
          { role: "user", content: "続けて" },
        ]);
        // この回の道具の往復は、今回の発言の後に並ぶ。
        expect(
          messages.slice(shown.length + 2).map(({ role }) => role),
        ).toEqual(
          Array.from({ length: i }, () => ["assistant", "tool_result"]).flat(),
        );
      }
    },
  );

  it("要約が働かない回も、作者の好みを system に 1 度だけ入れる", async () => {
    const f = await reuseTurnFixture();
    const preference = "短い段落で書く。";
    await f.storage.updateResource({
      resourceId: f.resourceId,
      workingMemory: preference,
    });
    const history = talk(12);
    await f.runWith(
      { history, memory: { authorWorkingMemoryEnabled: true } },
      "今回",
      f.inputs[0]!,
    );
    expect(f.requests).toHaveLength(2);
    for (const { messages } of f.requests) {
      expect(messages.filter(({ role }) => role === "system")).toHaveLength(1);
      expect(messages[0]!.content.split(preference)).toHaveLength(2);
      expect(messages.slice(1, 14)).toEqual([
        ...history,
        { role: "user", content: "今回" },
      ]);
    }
  });

  it("keeps X from separate turns paired on the second send and in SQLite", async () => {
    const { run, inputs, requests, read, expected, tool } =
      await reuseTurnFixture();
    await run("first", inputs[0]!);
    expect(requests).toHaveLength(2);
    await run("next", inputs[1]!);
    expect(requests).toHaveLength(4);
    expect(
      requests[3]!.messages.filter(
        (m) =>
          m.role === "tool_result" ||
          (m.role === "assistant" && m.toolUses?.length),
      ),
    ).toEqual(
      inputs.flatMap((input, i) => [
        {
          role: "assistant",
          content: "",
          toolUses: [{ id: "X", name: tool.name, input }],
        },
        {
          role: "tool_result",
          toolUseId: "X",
          content: i === 0 ? expected[0]!.result : "R2",
          isError: false,
        },
      ]),
    );
    const { messages } = await read();
    expect(
      messages
        .filter((m) => m.role === "assistant")
        .map(({ content }) =>
          content.parts.flatMap((part) =>
            part.type === "tool-invocation" ? [part.toolInvocation] : [],
          ),
        ),
    ).toMatchObject(expected.map((call) => [call]));
    expect(JSON.stringify([messages, requests])).not.toContain("u2c_");
  });

  it("keeps both X calls and their result digests across SQLite and a fresh memory turn", async () => {
    const { run, inputs, requests, read, expected, tool } =
      await reuseTurnFixture();
    await run("first", ...inputs);
    expect(requests).toHaveLength(3);
    const { messages } = await read();
    const calls = messages[1]!.content.parts.flatMap((part) =>
      part.type === "tool-invocation" ? [part.toolInvocation] : [],
    );
    expect(calls).toMatchObject(expected);
    await run("next");
    expect(requests).toHaveLength(4);
    expect(
      requests[3]!.messages.filter(
        (m) =>
          m.role === "tool_result" ||
          (m.role === "assistant" && m.toolUses?.length),
      ),
    ).toEqual(
      expected.flatMap(({ args, result }) => [
        {
          role: "assistant",
          content: "",
          toolUses: [{ id: "X", name: tool.name, input: args }],
        },
        {
          role: "tool_result",
          toolUseId: "X",
          content: result,
          isError: false,
        },
      ]),
    );
    expect(JSON.stringify([messages, requests])).not.toContain("u2c_");
  });

  it("sends the supplied conversation and saves each turn in its bound session", async () => {
    const ws = await openSampleWorkspace();
    const memoryOwner = new MemoryRuntimeOwner(ws.backend);
    const { createMastraAgentRuntime } =
      await import("./mastra/agentRuntime.js");
    const now = new Date();
    const otherProjectId = "journey-other-project";
    await ws.backend.projectCreate!({
      projectId: otherProjectId,
      requestId: "create-project",
      sessionId: "fixture",
      eventUid: "create-project-event",
      origin: "human",
      title: "Other project",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });
    async function setupProject(projectId: string, threadIds: string[]) {
      const storage = fixtureStorage(ws.backend, projectId);
      const resourceId = `resource-for-${projectId}`;
      await storage.saveResource({
        resource: { id: resourceId, createdAt: now, updatedAt: now },
      });
      for (const id of threadIds) {
        await storage.saveThread({
          thread: { id, resourceId, title: id, createdAt: now, updatedAt: now },
        });
        await startMemoryRun(ws.backend, projectId, id);
      }
      return { storage, resourceId };
    }
    const first = await setupProject(ws.projectId, ["journey", "peer"]);
    await setupProject(otherProjectId, ["other-project-thread"]);
    const user = (content: string) => ({ role: "user", content }) as const;
    const assistant = (content: string) =>
      ({ role: "assistant", content }) as const;
    const system = { role: "system", content: "system" };
    const requests: AgentWireMessage[][] = [];
    async function run(
      projectId: string,
      chatSessionId: string,
      messages: MastraAgentTurnInput["messages"],
      reply: string,
      signal = new AbortController().signal,
      onHistoryUnavailable?: () => void,
      agentOff?: true,
    ) {
      const input: MastraAgentTurnInput = {
        ...(agentOff && { agentOff }),
        instructions: system.content,
        messages,
        route: {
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
        },
        systemCacheSegments: null,
        systemVolatileTail: null,
        signal,
        audit: createRecordingAudit({
          expectedWorkspacePath: "/fixture",
          projectId,
          operationId: chatSessionId,
          parentExecutionId: null,
          pathId: "journey",
        }),
        send: async ({ messages }) => {
          requests.push(messages);
          return {
            blocks: [{ type: "text", content: reply }],
            stopReason: "end_turn",
          };
        },
      };
      await memoryOwner.withTurn(
        () => signal.throwIfAborted(),
        (backend) =>
          createMastraAgentRuntime().runTurn({
            ...input,
            memory: {
              backend,
              projectId,
              chatSessionId,
              getSaveRun: () => saveKey(chatSessionId),
              onHistoryUnavailable,
            },
          }),
      );
    }
    await run(ws.projectId, "journey", [user("first")], "one");
    await run(
      ws.projectId,
      "peer",
      [user("first"), assistant("one"), user("peer only")],
      "peer reply",
    );
    await run(
      otherProjectId,
      "other-project-thread",
      [user("other only")],
      "other reply",
    );
    await run(
      ws.projectId,
      "journey",
      [user("first"), assistant("one"), user("second")],
      "two",
    );
    expect(requests).toEqual([
      [system, user("first")],
      [system, user("first"), assistant("one"), user("peer only")],
      [system, user("other only")],
      [system, user("first"), assistant("one"), user("second")],
    ]);
    const messages = (
      await first.storage.listMessages({
        threadId: "journey",
        resourceId: first.resourceId,
        perPage: false,
      })
    ).messages;
    expect(
      messages.map(({ role, content }) => ({ role, content: content.content })),
    ).toEqual([
      user("first"),
      assistant("one"),
      user("second"),
      assistant("two"),
    ]);
    for (const thread of ["other-project-thread", "missing-thread"]) {
      await expect(
        run(ws.projectId, thread, [user("wrong scope")], "unreachable"),
      ).rejects.toThrow("MASTRA_AGENT_MEMORY_THREAD_UNAVAILABLE");
    }
    await expect(
      run(ws.projectId, "journey", [assistant("no new user")], "unreachable"),
    ).rejects.toThrow("MASTRA_AGENT_MEMORY_USER_MESSAGE_REQUIRED");
    expect(requests).toHaveLength(4);
    // Abort once the Native thread lookup succeeds, before the SDK starts its run.
    const controller = new AbortController();
    const stopped = new Error("fixture stopped during scope lookup");
    const storage = NativeMemoryStorage.prototype;
    const saveThread = vi.spyOn(storage, "saveThread");
    const saveMessages = vi.spyOn(storage, "saveMessages");
    const original = storage.getThreadById;
    const readThread = vi
      .spyOn(storage, "getThreadById")
      .mockImplementationOnce(async function (this: NativeMemoryStorage, args) {
        const thread = await original.call(this, args);
        controller.abort(stopped);
        return thread;
      });
    try {
      await expect(
        run(
          ws.projectId,
          "journey",
          [user("cancelled")],
          "unreachable",
          controller.signal,
        ),
      ).rejects.toBe(stopped);
      expect(saveThread).not.toHaveBeenCalled();
      expect(saveMessages).not.toHaveBeenCalled();
    } finally {
      readThread.mockRestore();
      saveThread.mockRestore();
      saveMessages.mockRestore();
    }
    expect(requests).toHaveLength(4);
    expect(
      (
        await first.storage.listMessages({
          threadId: "journey",
          resourceId: first.resourceId,
          perPage: false,
        })
      ).messages,
    ).toEqual(messages);

    // SQLite can store a BLOB in this legacy column. The scoped message read
    // rejects when it encounters the row while loading history as text.
    const fixtureDb = await openSqliteInChildProcess(
      path.join(ws.workspacePath, "grimodex.db"),
    );
    const onHistoryUnavailable = vi.fn();
    try {
      await fixtureDb
        .prepare(
          "UPDATE chat_messages SET created_at=CAST(created_at AS BLOB) WHERE id=?",
        )
        .run(messages[0]!.id);
      await run(
        ws.projectId,
        "journey",
        [user("renderer history"), user("current")],
        "saved",
        undefined,
        onHistoryUnavailable,
      );
      // The Agent turn does not read the stored rows for its history.
      expect(requests.at(-1)).toEqual([
        system,
        user("renderer history"),
        user("current"),
      ]);
      expect(onHistoryUnavailable).not.toHaveBeenCalled();
      await run(
        ws.projectId,
        "journey",
        [user("renderer history"), user("agent off")],
        "saved off",
        undefined,
        onHistoryUnavailable,
        true,
      );
      expect(requests.at(-1)).toEqual([
        system,
        user("renderer history"),
        user("agent off"),
      ]);
      expect(onHistoryUnavailable).toHaveBeenCalledExactlyOnceWith();
      await expect(
        run(
          ws.projectId,
          "other-project-thread",
          [user("must not send")],
          "unreachable",
          undefined,
          onHistoryUnavailable,
        ),
      ).rejects.toThrow("MASTRA_AGENT_MEMORY_THREAD_UNAVAILABLE");
      expect(requests).toHaveLength(6);
      expect(onHistoryUnavailable).toHaveBeenCalledTimes(1);
      await fixtureDb
        .prepare(
          "UPDATE chat_messages SET created_at=CAST(created_at AS TEXT) WHERE id=?",
        )
        .run(messages[0]!.id);
      const after = await first.storage.listMessages({
        threadId: "journey",
        resourceId: first.resourceId,
        perPage: false,
      });
      expect(after.messages.map((row) => row.content.content)).toEqual([
        "first",
        "one",
        "second",
        "two",
        "current",
        "saved",
        "agent off",
        "saved off",
      ]);

      // The SDK's recent-message window holds ten messages. An older broken
      // body is never loaded and cannot suppress the intact recent history.
      const recent = Array.from({ length: 10 }, (_, i) => ({
        id: `peer-recent-${i}`,
        threadId: "peer",
        role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
        createdAt: new Date(Date.UTC(2021, 0, 1, 0, 0, i)),
        content: {
          format: 2 as const,
          parts: [{ type: "text" as const, text: `recent ${i}` }],
        },
      }));
      await fixtureDb
        .prepare("UPDATE chat_messages SET created_at=? WHERE session_id=?")
        .run("2020-01-01T00:00:00.000Z", "peer");
      const older = await first.storage.listMessages({
        threadId: "peer",
        resourceId: first.resourceId,
      });
      await fixtureStorage(ws.backend, ws.projectId, "peer").saveMessages({
        messages: recent,
      });
      await fixtureDb
        .prepare(
          "UPDATE chat_messages SET content=CAST(content AS BLOB) WHERE id=?",
        )
        .run(older.messages[0]!.id);
      await run(
        ws.projectId,
        "peer",
        [user("next")],
        "done",
        undefined,
        onHistoryUnavailable,
        true,
      );
      const recalled = JSON.stringify(
        recent.map((row) => ({
          role: row.role,
          content: row.content.parts[0]!.text,
        })),
      );
      expect(requests.at(-1)).toEqual([
        {
          role: "system",
          content: expect.stringMatching(/^system\n\nConversation history /),
        },
        user("next"),
      ]);
      expect(requests.at(-1)![0]!.content.endsWith(recalled)).toBe(true);
      expect(onHistoryUnavailable).toHaveBeenCalledTimes(1);
    } finally {
      await fixtureDb.close();
    }
  });

  it("selects other-thread candidates in the bound project before topK, using real message owners", async () => {
    const { backend, projectId } = await openSampleWorkspace();
    const createdAt = "2026-11-30T00:00:00.000Z";
    const otherProject = "recall-foreign";
    await backend.projectCreate!({
      projectId: otherProject,
      title: otherProject,
      requestId: "recall-create",
      sessionId: "fixture",
      eventUid: "recall-created",
      origin: "human",
      createdAt,
      updatedAt: createdAt,
    });
    const resourceId = "recall-book";
    const foreignResource = "recall-other-book";
    for (const [project, id] of [
      [projectId, resourceId],
      [otherProject, foreignResource],
    ]) {
      await backend.memoryResourceWrite({
        operation: "save",
        id,
        projectId: project,
      });
    }
    const currentThreadId = "recall-current";
    for (const [id, resource] of [
      [currentThreadId, resourceId],
      ["recall-past", resourceId],
      ["recall-foreign-thread", foreignResource],
    ]) {
      await backend.memoryThreadWrite({
        operation: "save",
        thread: { id, resourceId: resource, title: id },
      });
      await startMemoryRun(
        backend,
        resource === foreignResource ? otherProject : projectId,
        id,
      );
    }
    const index = projectId + ":recall";
    await backend.memoryVectorCreateIndex(index, 2);
    const inputs = [
      { id: "current", threadId: currentThreadId, projectId, vector: [1, 0] },
      {
        id: "other-book",
        threadId: "recall-foreign-thread",
        projectId: otherProject,
        vector: [1, 0],
      },
      { id: "past", threadId: "recall-past", projectId, vector: [4, 3] },
      { id: "low", threadId: "recall-past", projectId, vector: [0, 1] },
    ];
    for (const { id, threadId, projectId: owner, vector } of inputs) {
      await backend.memoryMessageWrite({
        operation: "save",
        ...saveKey(threadId),
        messages: [
          {
            id,
            threadId,
            role: "user",
            createdAt,
            content: { format: 2, parts: [{ type: "text", text: id }] },
          },
        ],
      });
      // Even mixed-index rows and incorrect optional metadata cannot pick the owner.
      await backend.memoryVectorUpsert(index, [
        {
          id: "v-" + id,
          messageId: id,
          projectId: owner,
          vector,
          metadata: {
            message_id: "other-book",
            thread_id: currentThreadId,
            resource_id: foreignResource,
            chunk: "old text",
          },
        },
      ]);
    }
    const scope = { resourceId, currentThreadId, minScore: 0.8 };
    const vector = new NativeMemoryVector(backend, projectId, scope);
    const query = {
      indexName: "recall",
      queryVector: [1, 0],
      filter: { resource_id: resourceId },
    };
    const candidates = [
      {
        id: "v-past",
        messageId: "past",
        score: expect.closeTo(0.8),
        metadata: {
          message_id: "past",
          thread_id: "recall-past",
          resource_id: resourceId,
        },
      },
    ];
    for (const topK of [1, 4]) {
      await expect(vector.query({ ...query, topK })).resolves.toEqual(
        candidates,
      );
    }
    for (const mismatched of [
      { ...scope, currentThreadId: "recall-foreign-thread" },
      { ...scope, resourceId: foreignResource },
    ]) {
      await expect(
        backend.memoryVectorQuery(index, [1, 0], 1, {
          ...mismatched,
          projectId,
        }),
      ).rejects.toThrow("scope-mismatch");
    }
  });

  it("initializes one Native observation generation through independent SDK owners", async () => {
    const { ObservationalMemory } = await import("@mastra/memory/processors");
    const ws = await openSampleWorkspace();
    const storage = fixtureStorage(ws.backend, ws.projectId);
    const resourceId = "observation-resource";
    const threadId = "observation-thread";
    const now = new Date();
    await storage.saveResource({
      resource: { id: resourceId, createdAt: now, updatedAt: now },
    });
    await storage.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: "Conversation",
        createdAt: now,
        updatedAt: now,
      },
    });
    const first = new ObservationalMemory({ storage, scope: "thread" });
    const second = new ObservationalMemory({ storage, scope: "thread" });
    const [initial, same] = await Promise.all([
      first.getOrCreateRecord(threadId, resourceId),
      second.getOrCreateRecord(threadId, resourceId),
    ]);
    expect(same).toEqual(initial);
    expect(initial).toMatchObject({
      id: expect.any(String),
      threadId,
      resourceId,
      scope: "thread",
      originType: "initial",
      generationCount: 0,
      activeObservations: "",
      createdAt: expect.any(Date),
      updatedAt: expect.any(Date),
      config: { scope: "thread" },
      observedTimezone: expect.any(String),
      isObserving: false,
      isReflecting: false,
      isBufferingObservation: false,
      isBufferingReflection: false,
      totalTokensObserved: 0,
      observationTokenCount: 0,
      pendingMessageTokens: 0,
      metadata: {},
    });
    expect(
      await storage.getObservationalMemoryHistory(threadId, resourceId),
    ).toEqual([initial]);
    const reflected = {
      ...initial,
      id: "reflected",
      originType: "reflection" as const,
      generationCount: 1,
      activeObservations: "Existing generation",
      createdAt: new Date(0),
      updatedAt: new Date(initial.updatedAt.getTime() + 1000),
    };
    await storage.insertObservationalMemoryRecord(reflected);
    expect((await first.getOrCreateRecord(threadId, resourceId)).id).toBe(
      "reflected",
    );
    const initialize = () =>
      storage.initializeObservationalMemory({
        scope: "thread",
        threadId,
        resourceId,
        config: {},
      });
    expect(await initialize()).toMatchObject({
      id: "reflected",
      activeObservations: "Existing generation",
    });
    // Full-record writes can share a timestamp. Native reads then sort by ID descending.
    const tied = {
      ...reflected,
      id: "reflected-b",
      activeObservations: "Tied generation",
    };
    await storage.insertObservationalMemoryRecord(tied);
    const latest = await storage.getObservationalMemory(threadId, resourceId);
    expect(latest).toMatchObject({
      id: tied.id,
      activeObservations: tied.activeObservations,
    });
    expect(await first.getOrCreateRecord(threadId, resourceId)).toEqual(latest);
    expect(await initialize()).toEqual(latest);
    expect(
      (await storage.getObservationalMemoryHistory(threadId, resourceId)).map(
        (row) => row.id,
      ),
    ).toEqual([tied.id, reflected.id, initial.id]);
    const resourceOm = new ObservationalMemory({ storage, scope: "resource" });
    const independent = await resourceOm.getOrCreateRecord(
      threadId,
      resourceId,
    );
    expect(independent).toMatchObject({
      scope: "resource",
      threadId: null,
      resourceId,
    });
    await first.clear(threadId, resourceId);
    const replacement = await first.getOrCreateRecord(threadId, resourceId);
    expect(replacement.id).not.toEqual(initial.id);
    expect(replacement).toMatchObject({
      originType: "initial",
      generationCount: 0,
      activeObservations: "",
    });
    expect(await resourceOm.getRecord(threadId, resourceId)).toEqual(
      independent,
    );
    await expect(
      storage.initializeObservationalMemory({
        scope: "thread",
        threadId,
        resourceId: "missing",
        config: {},
      }),
    ).rejects.toThrow(/scope-mismatch/);
    await expect(
      ws.backend.memoryObservationalMemoryWrite({
        operation: "save",
        record: {
          scope: "thread",
          threadId,
          resourceId,
          config: {},
          activeObservations: "invalid initializer",
        },
      }),
    ).rejects.toThrow(/invalid-request/);
  });

  it("commits a synchronous SDK observation with its cursor and rejects competing or erased observations", async () => {
    const ws = await openSampleWorkspace();
    const resourceId = "observer-resource";
    const threadId = "observer-thread";
    const storage = fixtureStorage(ws.backend, ws.projectId, threadId);
    const now = new Date("2026-01-01T00:00:00Z");
    await storage.saveResource({
      resource: { id: resourceId, createdAt: now, updatedAt: now },
    });
    await storage.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: "Notes",
        createdAt: now,
        updatedAt: now,
      },
    });
    await startMemoryRun(ws.backend, ws.projectId, threadId);
    const text = "The brass key is in the cellar.";
    const hiddenTool = "synthetic-tool-body";
    const summary = "* 🟡 The cellar holds the brass key.";
    const { om, model } = await syntheticSummaryEngine(
      ws.backend,
      storage,
      async (prompt) => {
        expect(prompt).toContain(text);
        expect(prompt).not.toContain(hiddenTool);
        return summary;
      },
    );
    const result = await om.observe({
      force: true,
      threadId,
      resourceId,
      messages: [
        {
          id: "author-note",
          role: "user",
          threadId,
          resourceId,
          createdAt: now,
          content: { format: 2, parts: [{ type: "text", text }] },
        },
        {
          id: "tool",
          role: "assistant",
          threadId,
          resourceId,
          createdAt: now,
          content: {
            format: 2,
            parts: [
              {
                type: "tool-invocation",
                toolInvocation: {
                  state: "result",
                  toolCallId: "call",
                  toolName: "synthetic",
                  args: {},
                  result: hiddenTool,
                },
              },
            ],
          },
        },
      ],
    });
    expect(model.doStreamCalls).toHaveLength(1);
    expect(result.observed).toBe(true);
    const saved = await om.getRecord(threadId, resourceId);
    if (!saved) throw new Error("Missing saved observation");
    expect(saved.activeObservations).toContain(summary);
    expect(saved.activeObservations).not.toContain(hiddenTool);
    expect(saved.lastObservedAt).toEqual(now);
    expect(saved.observedMessageIds).toContain("author-note");
    expect(saved.observationTokenCount).toBeGreaterThan(0);
    expect(saved.totalTokensObserved).toBe(saved.observationTokenCount);
    expect(saved.pendingMessageTokens).toBe(0);

    // A new observation reads a durable, newer message. Deleting it during the model call
    // leaves the settled summary intact and prevents the in-flight text from joining it.
    const doomed = {
      id: "newer-message",
      role: "user" as const,
      threadId,
      resourceId,
      createdAt: new Date(now.getTime() + 1000),
      content: {
        format: 2 as const,
        parts: [
          { type: "text" as const, text: "The garden letter was misplaced." },
        ],
      },
    };
    await fixtureStorage(ws.backend, ws.projectId, threadId).saveMessages({
      messages: [doomed],
    });
    const { messages } = await storage.listMessagesById({
      messageIds: [doomed.id],
    });
    const pending = await syntheticSummaryEngine(
      ws.backend,
      storage,
      async (prompt) => {
        expect(prompt).toContain(doomed.content.parts[0].text);
        await storage.deleteMessages([doomed.id]);
        return "* 🟡 The garden letter was lost.";
      },
    );
    const discarded = await pending.om.observe({
      force: true,
      threadId,
      resourceId,
      messages,
    });
    expect(pending.model.doStreamCalls).toHaveLength(1);
    expect(discarded.observed).toBe(false);
    expect(await om.getRecord(threadId, resourceId)).toEqual(saved);

    const input = {
      id: saved.id,
      expectedActiveObservations: saved.activeObservations,
      observations: "updated observation",
      tokenCount: 5,
      lastObservedAt: new Date(0),
    };
    const competing = await Promise.all([
      storage.commitActiveObservations(input),
      storage.commitActiveObservations(input),
    ]);
    expect(competing).toEqual(
      expect.arrayContaining([
        { applied: true },
        { applied: false, reason: "conflict" },
      ]),
    );
    const updated = await om.getRecord(threadId, resourceId);
    if (!updated) throw new Error("Missing updated observation");
    expect(updated.totalTokensObserved).toBe(saved.totalTokensObserved + 5);
    expect(updated.lastObservedAt).toEqual(now);
    expect(updated.observedMessageIds).toEqual(saved.observedMessageIds);
    const reflected = await storage.createReflectionGeneration({
      currentRecord: updated,
      reflection: "reflected",
      tokenCount: 2,
      newRecordId: "next-generation",
    });
    expect(await storage.commitActiveObservations(input)).toEqual({
      applied: false,
      reason: "retired",
    });
    await expect(storage.updateActiveObservations(input)).rejects.toThrow(
      /superseded/,
    );
    expect(await om.getRecord(threadId, resourceId)).toEqual(reflected);
    const outside = fixtureStorage(ws.backend, "another-project");
    await expect(
      outside.commitActiveObservations({ ...input, id: reflected.id }),
    ).rejects.toThrow();
    await om.clear(threadId, resourceId);
    await expect(
      storage.commitActiveObservations({ ...input, id: reflected.id }),
    ).rejects.toThrow(/not-found/);
    expect(
      await storage.getObservationalMemoryHistory(threadId, resourceId),
    ).toEqual([]);
  });

  it.each(["edit", "delete"] as const)(
    "keeps cleared observation cursors and markers from overwriting a concurrent %s",
    async (action) => {
      const ws = await openSampleWorkspace();
      const threadId = "publication-thread";
      const storage = fixtureStorage(ws.backend, ws.projectId, threadId);
      const resourceId = "publication-resource";
      const at = new Date("2026-01-01T00:00:00Z");
      await storage.saveResource({
        resource: { id: resourceId, createdAt: at, updatedAt: at },
      });
      await storage.saveThread({
        thread: {
          id: threadId,
          resourceId,
          title: "Notes",
          createdAt: at,
          updatedAt: at,
          metadata: { authorTag: "keep" },
        },
      });
      await startMemoryRun(ws.backend, ws.projectId, threadId);
      const { messages } = await storage.saveMessages({
        messages: [
          {
            id: "deleted-input",
            threadId,
            resourceId,
            role: "user",
            createdAt: at,
            content: {
              format: 2,
              parts: [{ type: "text", text: "The fountain is dry." }],
            },
          },
          {
            id: "kept-reply",
            threadId,
            resourceId,
            role: "assistant",
            createdAt: new Date(at.getTime() + 1000),
            content: {
              format: 2,
              parts: [{ type: "text", text: "A bird is sheltering there." }],
            },
          },
        ],
      });
      const { om, model } = await syntheticSummaryEngine(
        ws.backend,
        storage,
        async () => "* 🟡 The dry fountain shelters a bird.",
      );
      const { MessageList } = await import("@mastra/core/agent");
      const messageList = new MessageList().add(
        structuredClone(messages),
        "memory",
      );
      const commit = storage.commitActiveObservations.bind(storage);
      let cycleId: string | undefined;
      const edited = "The author revised the surviving response.";
      let erased = false;
      vi.spyOn(storage, "commitActiveObservations").mockImplementationOnce(
        async (input) => {
          const applied = await commit(input);
          expect(applied).toEqual({ applied: true });
          const assistant = (
            await storage.listMessagesById({ messageIds: ["kept-reply"] })
          ).messages[0];
          for (const part of assistant.content.parts) {
            if (part.type === "data-om-observation-start")
              cycleId = (part.data as { cycleId: string }).cycleId;
          }
          await storage.deleteMessages(
            action === "delete"
              ? ["deleted-input", "kept-reply"]
              : ["deleted-input"],
          );
          if (action === "edit")
            await storage.updateMessages({
              messages: [
                {
                  id: "kept-reply",
                  content: {
                    format: 2,
                    parts: [{ type: "text", text: edited }],
                  },
                },
              ],
            });
          erased = true;
          return applied;
        },
      );
      await om.observe({
        force: true,
        threadId,
        resourceId,
        messages,
        messageList,
      });
      expect(erased).toBe(true);
      expect(model.doStreamCalls).toHaveLength(1);
      expect(cycleId).toBeTruthy();
      // The SDK's title marker names its cycle without repeating the generation ID.
      // A delayed marker must not restore either old titles or its old enclosing message.
      await storage.saveMessages({
        messages: [
          {
            ...messages[1],
            content: {
              ...messages[1].content,
              parts: [
                ...messages[1].content.parts,
                {
                  type: "data-om-thread-update",
                  data: {
                    cycleId,
                    oldTitle: "Notes",
                    newTitle: "Old proposal",
                  },
                },
              ],
            },
          },
        ],
      });
      const thread = await storage.getThreadById({ threadId });
      const kept = await storage.listMessagesById({
        messageIds: ["deleted-input", "kept-reply"],
      });
      expect({
        cursor: (thread?.metadata?.mastra as { om?: unknown } | undefined)?.om,
        markers: kept.messages
          .flatMap((m) =>
            m.content.parts.filter((part) => part.type.startsWith("data-om-")),
          )
          .map((p) => p.type),
        ids: kept.messages.map((m) => m.id),
      }).toEqual({
        cursor: undefined,
        markers: [],
        ids: action === "delete" ? [] : ["kept-reply"],
      });
      expect(thread?.metadata?.authorTag).toBe("keep");
      if (action === "edit")
        expect(kept.messages[0].content.parts).toEqual([
          { type: "text", text: edited },
        ]);
    },
  );

  it("keeps new model text appended to its own empty SDK reply and preserves an independently edited reply", async () => {
    const ws = await openSampleWorkspace();
    const resourceId = "empty-reply-resource",
      threadId = "empty-reply-thread";
    const storage = fixtureStorage(ws.backend, ws.projectId, threadId);
    const author = fixtureStorage(ws.backend, ws.projectId);
    const at = new Date("2026-01-01T00:00:00Z");
    await storage.saveResource({
      resource: { id: resourceId, createdAt: at, updatedAt: at },
    });
    await storage.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: "Notes",
        createdAt: at,
        updatedAt: at,
      },
    });
    await startMemoryRun(ws.backend, ws.projectId, threadId);
    const head = await storage.initializeObservationalMemory({
      threadId,
      resourceId,
      scope: "thread",
      config: {},
    });
    const message = (
      id: string,
      parts: import("@mastra/core/agent").MastraDBMessage["content"]["parts"],
    ) => ({
      id,
      role: "assistant" as const,
      threadId,
      resourceId,
      createdAt: at,
      content: { format: 2 as const, parts },
    });
    const start = {
      type: "data-om-observation-start" as const,
      data: { cycleId: "cycle", recordId: head.id },
    };
    const end = {
      type: "data-om-observation-end" as const,
      data: { cycleId: "cycle", recordId: head.id },
    };
    const normal = {
      type: "text" as const,
      text: "The model completed its reply.",
    };
    const edited = {
      type: "text" as const,
      text: "The author replaced this reply.",
    };
    // The fixed SDK writes its step-zero assistant seed, then its end marker, then
    // appends the primary model output to the very same message ID at turn end.
    await storage.saveMessages({
      messages: [message("seed", [start]), message("edited", [start])],
    });
    await storage.saveMessages({
      messages: [
        message("seed", [start, end]),
        message("edited", [start, end]),
      ],
    });
    await storage.clearObservationalMemory(threadId, resourceId);
    await author.updateMessages({
      messages: [{ id: "edited", content: { format: 2, parts: [edited] } }],
    });
    await ws.route("chat_message_metadata_record", {
      payload: {
        ...ws.scope,
        messageId: "seed",
        patch: { insertedToEditor: true },
      },
    });
    const result = await storage.saveMessages({
      messages: [
        message("seed", [start, end, normal]),
        message("edited", [start, end, normal]),
      ],
    });
    expect(result.messages.map((row) => row.content.parts)).toEqual([
      [normal],
      [edited],
    ]);
    expect(result.messages[0].content.metadata).toMatchObject({
      insertedToEditor: true,
    });
    const next = { type: "text" as const, text: "A second ordinary part." };
    await storage.saveMessages({
      messages: [message("seed", [start, end, normal, next])],
    });
    expect(
      (await author.listMessagesById({ messageIds: ["seed"] })).messages[0]
        .content,
    ).toMatchObject({
      parts: [normal, next],
      metadata: { insertedToEditor: true },
    });
    const custom = {
      type: "data-om-custom" as const,
      data: { recordId: head.id },
    };
    const fresh = await storage.saveMessages({
      messages: [message("new-reply", [end, custom, normal])],
    });
    expect(fresh.messages[0].content.parts).toEqual([custom, normal]);
  });

  it("recovers a persisted reflection flag at the next turn and preserves a live reflection", async () => {
    const ws = await openSampleWorkspace();
    const threadId = "reflection-restart-thread";
    const storage = fixtureStorage(ws.backend, ws.projectId, threadId);
    const resourceId = "reflection-restart-resource";
    const now = new Date("2026-01-01T00:00:00Z");
    await storage.saveResource({
      resource: { id: resourceId, createdAt: now, updatedAt: now },
    });
    await storage.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: "Notes",
        createdAt: now,
        updatedAt: now,
      },
    });
    const initial = await storage.initializeObservationalMemory({
      scope: "thread",
      threadId,
      resourceId,
      config: {},
    });
    // A previous process ended with this generation still marked busy.
    await storage.insertObservationalMemoryRecord({
      ...initial,
      activeObservations: "- A brass key is kept under the window.",
      observationTokenCount: 50_000,
      isReflecting: true,
      isObserving: true,
      isBufferingObservation: true,
      isBufferingReflection: true,
    });
    const readObservation = () =>
      storage.getObservationalMemory(threadId, resourceId);
    expect(await readObservation()).toMatchObject({
      id: initial.id,
      isReflecting: true,
      isObserving: true,
      isBufferingObservation: true,
      isBufferingReflection: true,
    });

    const { createMastraAgentRuntime } =
      await import("./mastra/agentRuntime.js");
    const runtime = createMastraAgentRuntime();
    const route: MastraAgentTurnInput["route"] = {
      provider: "anthropic",
      model: "fixture-model",
      apiVariant: null,
      endpointId: null,
      expectedOllamaEndpoint: null,
      thinking: null,
      effort: null,
      reasoningEnabled: null,
      reasoningEffort: null,
      webSearch: null,
    };
    const owner = new MemoryRuntimeOwner(ws.backend);
    const reflecting = deferred<void>();
    const releaseReflection = deferred<void>();
    const summary = "The brass key is below the window.";
    const reflector = vi.fn<MastraAgentTurnInput["send"]>(async () => {
      reflecting.resolve();
      await releaseReflection.promise;
      return {
        blocks: [
          {
            type: "text",
            content: `<observations>\n${summary}\n</observations>`,
          },
        ],
        stopReason: "end_turn",
      };
    });
    const observer = vi.fn(async () => {
      throw new Error("unexpected observation call");
    });
    const send = vi.fn<MastraAgentTurnInput["send"]>(async () => ({
      blocks: [{ type: "text", content: "I will check the window." }],
      stopReason: "end_turn",
    }));
    const audit = createRecordingAudit({
      expectedWorkspacePath: ws.workspacePath,
      projectId: ws.projectId,
      operationId: threadId,
      parentExecutionId: null,
      pathId: "fixture",
    });
    const role = {
      admittedAtTurnStart: true,
      route,
      audit,
      assertSendAllowed: () => undefined,
    };
    const key = await startMemoryRun(ws.backend, ws.projectId, threadId);
    const duplicate = await syntheticSummaryEngine(
      ws.backend,
      fixtureStorage(ws.backend, ws.projectId, threadId),
      async () => {
        throw new Error("a second reflector must not start");
      },
    );
    const flagWrites = vi.spyOn(
      NativeMemoryStorage.prototype,
      "setReflectingFlag",
    );
    const turn = owner.withTurn(
      () => undefined,
      (backend) =>
        runtime.runTurn({
          instructions: "Continue the conversation.",
          messages: [
            { role: "user", content: "Check where the key is stored." },
          ],
          memory: {
            backend,
            projectId: ws.projectId,
            chatSessionId: threadId,
            getSaveRun: () => key,
            summary: {
              language: "en",
              observer: { ...role, send: observer },
              reflector: { ...role, send: reflector },
            },
          },
          route,
          systemCacheSegments: null,
          systemVolatileTail: null,
          signal: new AbortController().signal,
          audit,
          send,
        }),
    );
    try {
      await Promise.race([reflecting.promise, turn]);
      expect(reflector).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
      expect(flagWrites.mock.calls).toEqual([
        [initial.id, false],
        [initial.id, true],
      ]);

      const skipped = await duplicate.om.reflect(threadId, resourceId);
      expect(skipped.reflected).toBe(false);
      expect(duplicate.model.doStreamCalls).toHaveLength(0);
      expect(flagWrites).toHaveBeenCalledTimes(2);
      expect(await readObservation()).toMatchObject({
        id: initial.id,
        generationCount: 0,
        isReflecting: true,
      });
    } finally {
      flagWrites.mockRestore();
      releaseReflection.resolve();
      await turn;
    }
    expect(send).toHaveBeenCalledTimes(1);
    expect(reflector).toHaveBeenCalledTimes(1);
    expect(observer).not.toHaveBeenCalled();
    expect(await readObservation()).toMatchObject({
      generationCount: 1,
      activeObservations: summary,
      isReflecting: false,
    });
  });

  it("commits a synchronous SDK reflection once and preserves observations appended during its model call", async () => {
    const ws = await openSampleWorkspace();
    const storage = fixtureStorage(ws.backend, ws.projectId);
    const resourceId = "reflect-resource";
    const threadId = "reflect-thread";
    const now = new Date("2026-01-01T00:00:00Z");
    await storage.saveResource({
      resource: { id: resourceId, createdAt: now, updatedAt: now },
    });
    await storage.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: "Notes",
        createdAt: now,
        updatedAt: now,
      },
    });
    const source = await storage.initializeObservationalMemory({
      scope: "thread",
      threadId,
      resourceId,
      config: {},
    });
    const snapshot = {
      ...source,
      activeObservations: "The telescope is in the tower.",
      observationTokenCount: 16,
    };
    await storage.insertObservationalMemoryRecord(snapshot);
    const chunk = {
      id: "chunk",
      cycleId: "cycle",
      observations: "A note awaits activation.",
      tokenCount: 5,
      messageIds: ["m"],
      messageTokens: 9,
      lastObservedAt: now,
      createdAt: now,
    };
    const tail = "The tower door is locked.";
    const summary = "The telescope is upstairs.";
    const { om, model } = await syntheticSummaryEngine(
      ws.backend,
      storage,
      async () => {
        await storage.insertObservationalMemoryRecord({
          ...snapshot,
          isReflecting: true,
          activeObservations: snapshot.activeObservations + "\n" + tail,
          observationTokenCount: 23,
          totalTokensObserved: 71,
          pendingMessageTokens: 19,
          lastObservedAt: now,
          lastBufferedAtTokens: 11,
          lastBufferedAtTime: now,
          bufferedObservationChunks: [chunk],
          isBufferingObservation: true,
          bufferedReflection: "Superseded preparation",
          isBufferingReflection: true,
        });
        return summary;
      },
    );
    const result = await om.reflect(threadId, resourceId);
    expect(model.doStreamCalls).toHaveLength(1);
    expect(result.reflected).toBe(true);
    expect(result.record).toMatchObject({
      originType: "reflection",
      generationCount: 1,
      activeObservations: summary + "\n\n" + tail,
      observationTokenCount:
        om.getTokenCounter().countObservations(summary) + 7,
      bufferedObservationChunks: [chunk],
      lastObservedAt: now,
      pendingMessageTokens: 19,
      totalTokensObserved: 71,
      isReflecting: false,
      isBufferingObservation: true,
      isBufferingReflection: false,
      bufferedReflection: null,
      lastBufferedAtTime: now,
      lastBufferedAtTokens: 11,
    });
    const reflectAgain = (currentRecord: typeof source, newRecordId: string) =>
      storage.createReflectionGeneration({
        currentRecord,
        reflection: "Late result",
        tokenCount: 2,
        newRecordId,
      });
    expect(await reflectAgain(snapshot, result.record.id)).toEqual(
      result.record,
    );
    expect(await reflectAgain(snapshot, "losing-reflector")).toEqual(
      result.record,
    );
    expect(await om.getRecord(threadId, resourceId)).toEqual(result.record);
    expect(
      await storage.getObservationalMemoryHistory(threadId, resourceId),
    ).toMatchObject([
      { id: result.record.id },
      {
        id: snapshot.id,
        supersededBy: result.record.id,
        bufferedObservationChunks: null,
        activeObservations: snapshot.activeObservations + "\n" + tail,
      },
    ]);
    // A collision cannot retire the live head, and a rewritten snapshot cannot replace it.
    await expect(reflectAgain(result.record, snapshot.id)).rejects.toThrow();
    expect(
      await reflectAgain(
        { ...result.record, activeObservations: "different" },
        "rewrite",
      ),
    ).toEqual(result.record);
    expect(await om.getRecord(threadId, resourceId)).toEqual(result.record);
    const [left, right] = await Promise.all([
      reflectAgain(result.record, "parallel-left"),
      reflectAgain(result.record, "parallel-right"),
    ]);
    expect(left).toEqual(right);
    expect(["parallel-left", "parallel-right"]).toContain(left.id);
    expect(left.generationCount).toBe(2);
    expect(
      await storage.getObservationalMemoryHistory(threadId, resourceId),
    ).toHaveLength(3);
    await om.clear(threadId, resourceId);
    expect(await reflectAgain(result.record, "cleared")).toEqual(result.record);
    expect(
      await storage.getObservationalMemoryHistory(threadId, resourceId),
    ).toEqual([]);
  });

  it("refuses SDK thread copying and cloning without creating a partial Native thread", async () => {
    const ws = await openSampleWorkspace();
    const { InMemoryStore, MastraCompositeStore } =
      await import("@mastra/core/storage");
    const { Memory } = await import("@mastra/memory");
    const threadId = "source-thread";
    const native = fixtureStorage(ws.backend, ws.projectId, threadId);
    const reference = new InMemoryStore();
    const inMemory = await reference.getStore("memory");
    if (!inMemory) throw new Error("Expected an SDK memory domain");

    const resourceId = "thread-copy-resource";
    const now = new Date("2026-11-27T00:00:00.000Z");
    const thread = {
      id: threadId,
      resourceId,
      title: "Source thread",
      createdAt: now,
      updatedAt: now,
    };
    const message = {
      id: "source-message",
      threadId,
      resourceId,
      role: "user" as const,
      createdAt: now,
      content: {
        format: 2 as const,
        parts: [{ type: "text" as const, text: "Keep the original" }],
      },
    };
    await native.saveResource({
      resource: { id: resourceId, createdAt: now, updatedAt: now },
    });
    for (const storage of [native, inMemory]) {
      await storage.saveThread({ thread });
      if (storage === native)
        await startMemoryRun(ws.backend, ws.projectId, threadId);
      await storage.saveMessages({ messages: [message] });
    }
    const sourceArgs = { threadId, resourceId, perPage: false as const };
    const threadArgs = { filter: { resourceId }, perPage: false as const };
    const originalThreads = await native.listThreads(threadArgs);
    expect(originalThreads.threads.map(({ id }) => id)).toContain(threadId);
    const original = await native.listMessages(sourceArgs);
    expect(original.messages).toMatchObject([
      { id: message.id, content: message.content },
    ]);

    const options = {
      semanticRecall: false,
      workingMemory: { enabled: false },
    } as const;
    const nativeSdk = new Memory({
      storage: new MastraCompositeStore({
        id: "native-thread-copy",
        domains: { memory: native },
      }),
      options,
    });
    const referenceSdk = new Memory({ storage: reference, options });
    for (const method of ["copyThread", "cloneThread"] as const) {
      const newThreadId = `requested-${method}`;
      const args = { sourceThreadId: threadId, newThreadId, resourceId };
      expect((await referenceSdk[method](args)).thread).toMatchObject({
        id: newThreadId,
        resourceId,
      });
      expect(
        (await inMemory.listMessages({ threadId: newThreadId, resourceId }))
          .messages,
      ).toMatchObject([{ content: message.content }]);

      // The fixed SDK sends both public operations through storage.copyThread.
      await expect(nativeSdk[method](args)).rejects.toThrow(
        "Mastra memory storage method is not implemented: copyThread",
      );
    }
    expect(await native.listThreads(threadArgs)).toEqual(originalThreads);
    expect(await native.listMessages(sourceArgs)).toEqual(original);
  });

  it("round-trips resource dates and OM, and cascades vector chunks with message deletion", async () => {
    const ws = await openSampleWorkspace();
    const threadId = `mp8b-thread-${Date.now()}`;
    const storage = fixtureStorage(ws.backend, ws.projectId, threadId);
    const vector = new NativeMemoryVector(
      ws.backend as unknown as NapiMemoryVectorBackendLike,
      ws.projectId,
    );
    const resourceId = `mp8b-resource-${Date.now()}`;
    const messageId = `mp8b-message-${Date.now()}`;
    const now = new Date();

    const resource = await storage.saveResource({
      resource: {
        id: resourceId,
        workingMemory: "{}",
        metadata: {},
        createdAt: now,
        updatedAt: now,
      } as never,
    });
    expect(resource.createdAt).toBeInstanceOf(Date);
    expect(resource.updatedAt).toBeInstanceOf(Date);
    const readResource = await storage.getResourceById({ resourceId });
    expect(readResource?.createdAt).toBeInstanceOf(Date);
    expect(readResource?.updatedAt).toBeInstanceOf(Date);

    const threadFilter = { resourceId, metadata: { fixture: "thread-order" } };
    await storage.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: "MP-8b",
        createdAt: now,
        updatedAt: now,
        metadata: threadFilter.metadata,
      },
    });
    await startMemoryRun(ws.backend, ws.projectId, threadId);
    const updatedThreadId = `${threadId}-updated`;
    await storage.saveThread({
      thread: {
        id: updatedThreadId,
        resourceId,
        title: "Updated thread",
        createdAt: new Date(now.getTime() - 60_000),
        updatedAt: new Date(now.getTime() + 60_000),
        metadata: threadFilter.metadata,
      },
    });
    for (const direction of ["ASC", "DESC"] as const) {
      const { threads } = await storage.listThreads({
        filter: threadFilter,
        orderBy: { field: "updatedAt", direction },
      });
      expect(threads.map((thread) => thread.id)).toEqual(
        direction === "ASC"
          ? [threadId, updatedThreadId]
          : [updatedThreadId, threadId],
      );
    }
    await storage.saveMessages({
      messages: [
        {
          id: messageId,
          threadId,
          resourceId,
          role: "user",
          createdAt: now,
          content: { text: "vector body" },
        } as never,
      ],
    });
    await storage.initializeObservationalMemory({
      id: `mp8b-om-${Date.now()}`,
      resourceId,
      createdAt: now,
      updatedAt: now,
      originType: "initial",
      activeObservations: "observed",
      config: {},
      metadata: {},
    } as never);
    const observation = await storage.getObservationalMemory(null, resourceId);
    expect(observation?.activeObservations).toBe("observed");

    await vector.createIndex({ indexName: "memory", dimension: 2 });
    await vector.upsert({
      indexName: "memory",
      ids: ["mp8b-vector"],
      vectors: [[1, 0]],
      metadata: [{ messageId }],
    });
    await expect(
      vector.query({ indexName: "memory", queryVector: [1, 0], topK: 1 }),
    ).resolves.toHaveLength(1);
    const keptMessageId = `${messageId}-kept`;
    await storage.saveMessages({
      messages: [
        {
          id: keptMessageId,
          threadId,
          resourceId,
          role: "user",
          createdAt: now,
          content: {
            format: 2,
            parts: [{ type: "text", text: "another message" }],
          },
        },
      ],
    });
    await vector.upsert({
      indexName: "memory",
      ids: ["second-chunk", "kept-chunk"],
      vectors: [
        [1, 0],
        [0, 1],
      ],
      metadata: [{ message_id: messageId }, { message_id: keptMessageId }],
    });
    await vector.deleteVectors({
      indexName: "memory",
      filter: { message_id: { $in: [messageId] } },
    });
    const remaining = await vector.query({
      indexName: "memory",
      queryVector: [1, 0],
    });
    expect(remaining.map((row) => row.id)).toEqual(["kept-chunk"]);
    await storage.deleteMessages([keptMessageId]);
    await expect(
      vector.query({ indexName: "memory", queryVector: [1, 0], topK: 1 }),
    ).resolves.toEqual([]);
    await vector.deleteIndex({ indexName: "memory" });
  });

  const r2Cases = [
    { method: "generate", rounds: 1 },
    { method: "generate", rounds: 2 },
    { method: "stream", rounds: 2 },
  ] as const;
  it.each(r2Cases)("R-2 $method, $rounds tool rounds", async (scenario) => {
    const { method, rounds } = scenario;
    const ws = await openSampleWorkspace();
    const { Agent, createTool, jsonSchema, guard } = kit;
    const { Memory } = await import("@mastra/memory");
    const { MastraCompositeStore } = await import("@mastra/core/storage");
    const resourceId = "mp9-fixture-resource";
    const threadId = "mp9-fixture-thread";
    const storage = fixtureStorage(ws.backend, ws.projectId, threadId);
    const reader = fixtureStorage(ws.backend, ws.projectId);
    const now = new Date();
    await storage.saveResource({
      resource: { id: resourceId, createdAt: now, updatedAt: now },
    });
    await storage.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: "R-2",
        createdAt: now,
        updatedAt: now,
      },
    });
    await startMemoryRun(ws.backend, ws.projectId, threadId);
    const saves = vi.spyOn(storage, "saveMessages");
    const memory = new Memory({
      storage: new MastraCompositeStore({
        id: "r2",
        domains: { memory: storage },
      }),
      options: { semanticRecall: false, workingMemory: { enabled: false } },
    });
    const readMessages = async () =>
      (await reader.listMessages({ threadId, resourceId, perPage: false }))
        .messages;
    const inputSchema = {
      type: "object" as const,
      properties: { step: { type: "integer" as const } },
      required: ["step"],
    };
    const sends: Array<{
      messages: AgentWireMessage[];
      saved: Awaited<ReturnType<typeof readMessages>>;
      saveCount: number;
    }> = [];
    const { model, stats } = createAgentLanguageModel({
      originalTools: [
        {
          name: "probe",
          description: "probe",
          inputSchema,
        },
      ],
      audit: createRecordingAudit({
        expectedWorkspacePath: "/fixture",
        projectId: ws.projectId,
        operationId: "r2",
        parentExecutionId: null,
        pathId: "r2",
      }),
      send: async ({ messages }) => {
        sends.push({
          messages,
          saved: await readMessages(),
          saveCount: saves.mock.calls.length,
        });
        const step = sends.length;
        if (step <= rounds) {
          return {
            blocks: [
              {
                type: "tool_use",
                id: `call-r2-${step}`,
                name: "probe",
                input: { step },
              },
            ],
            stopReason: "tool_use",
          };
        }
        return {
          blocks: [{ type: "text", content: "finished" }],
          stopReason: "end_turn",
        };
      },
    });
    const agent = new Agent({
      id: "r2",
      name: "r2",
      instructions: "system",
      memory,
      model,
      ...AGENT_NO_RETRY_CONFIG,
      tools: {
        probe: createTool({
          id: "probe",
          description: "probe",
          inputSchema: jsonSchema<{ step: number }>(inputSchema),
          execute: async ({ step }) => `synthetic tool result ${step}`,
        }),
      },
    });
    const options = {
      ...AGENT_CALL_OPTIONS,
      maxSteps: rounds + 1,
      memory: { thread: threadId, resource: resourceId },
      providerOptions: grimodexProviderOptions({
        route: {
          thinking: null,
          effort: null,
          reasoningEnabled: null,
          reasoningEffort: null,
          apiVariant: null,
          webSearch: null,
          model: "fixture",
          provider: "anthropic",
          endpointId: null,
          expectedOllamaEndpoint: null,
        },
        systemCacheSegments: null,
        systemVolatileTail: null,
      }),
    };
    let resultText: string;
    if (method === "stream") {
      const result = await agent.stream("synthetic input", options);
      for await (const chunk of result.fullStream) void chunk;
      resultText = await result.text;
    } else {
      resultText = (await agent.generate("synthetic input", options)).text;
    }
    await memory.settled();
    expect(resultText).toBe("finished");
    expect(stats).toEqual({
      doGenerateCalls: method === "generate" ? rounds + 1 : 0,
      doStreamCalls: method === "stream" ? rounds + 1 : 0,
    });
    expect(sends).toHaveLength(rounds + 1);
    for (const { saved, saveCount } of sends) {
      expect(saved).toEqual([]);
      expect(saveCount).toBe(0);
    }
    expect(
      saves.mock.calls.map(([args]) =>
        args.messages.map((message) => message.role),
      ),
    ).toEqual([["user", "assistant"]]);
    const rows = await readMessages();
    // These are the SDK's message IDs. This fixture has no A3 Run or checkpoint.
    expect(rows.map((row) => row.id)).toEqual(
      saves.mock.calls[0][0].messages.map((message) => message.id),
    );
    expect(rows).toMatchObject([
      {
        threadId,
        resourceId,
        role: "user",
        content: { content: "synthetic input" },
      },
      {
        threadId,
        resourceId,
        role: "assistant",
        content: { content: "finished" },
      },
    ]);
    const storedParts = rows[1].content.parts;
    for (let step = 1; step <= rounds; step++) {
      const toolResult = `synthetic tool result ${step}`;
      const toolCallId = `call-r2-${step}`;
      expect(sends[step]?.messages).toContainEqual({
        role: "tool_result",
        toolUseId: toolCallId,
        content: toolResult,
        isError: false,
      });
      const digest = createHash("sha256")
        .update(JSON.stringify(toolResult))
        .digest("hex");
      expect(storedParts).toContainEqual(
        expect.objectContaining({
          type: "tool-invocation",
          toolInvocation: {
            state: "result",
            args: { step },
            toolCallId,
            toolName: "probe",
            result: `sha256:${digest}`,
          },
        }),
      );
      expect(JSON.stringify(rows)).not.toContain(toolResult);
    }
    // An already-aborted loopback request reaches the guard without opening a socket.
    const recordCount = guard.records.length;
    await expect(
      fetch("http://127.0.0.1/", { signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(guard.records.slice(recordCount)).toContainEqual({
      kind: "fetch",
      target: "127.0.0.1",
      local: true,
    });
  });
});
