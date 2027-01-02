import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  configs: [] as Record<string, unknown>[],
  generate: vi.fn(),
}));

vi.mock("@mastra/core/agent", () => ({
  Agent: class {
    constructor(config: Record<string, unknown>) {
      mocks.configs.push(config);
    }
    __setLogger() {}
    async listTools() {
      return {};
    }
    generate = mocks.generate;
  },
}));

import { MastraCompositeStore } from "@mastra/core/storage";
import { Memory } from "@mastra/memory";
import type {
  NapiMemoryBackendLike,
  NapiMemoryVectorBackendLike,
} from "./napiMemoryBackend.js";
import { NativeMemoryStorage } from "./nativeMemoryStorage.js";
import {
  createMastraAgentRuntime,
  type MastraAgentTurnInput,
} from "./agentRuntime.js";
import { NativeMemoryVector } from "./nativeMemoryVector.js";
import { MemoryRuntimeOwner } from "./memoryRuntimeOwner.js";

const ROUTE = {
  thinking: null,
  effort: null,
  reasoningEnabled: null,
  reasoningEffort: null,
  apiVariant: null,
  webSearch: null,
  model: "test-model",
  provider: "anthropic",
  endpointId: null,
  expectedOllamaEndpoint: null,
} as const;

function turn(
  memory?: NonNullable<MastraAgentTurnInput["memory"]>,
): MastraAgentTurnInput {
  return {
    instructions: "system",
    messages: [{ role: "user", content: "hello" }],
    route: ROUTE,
    systemCacheSegments: null,
    systemVolatileTail: null,
    send: async () => ({ blocks: [], stopReason: "end_turn" }),
    audit: {} as never,
    signal: new AbortController().signal,
    ...(memory ? { memory } : {}),
  };
}

function mockBackend(): NapiMemoryBackendLike & NapiMemoryVectorBackendLike {
  return {
    memoryEmbedTexts: vi.fn(),
    memoryStepPersist: vi.fn(),
    memoryStepOpen: vi.fn(),
    memoryStepFill: vi.fn(),
    memoryStepClose: vi.fn(),
    memoryStepRead: vi.fn(),
    memoryThreadRead: vi
      .fn()
      .mockResolvedValue('{"id":"s1","resourceId":"r1"}'),
    memoryThreadWrite: vi.fn(),
    memoryThreadDelete: vi.fn(),
    memoryMessageRead: vi.fn(),
    memoryMessageWrite: vi.fn(),
    memoryMessageDelete: vi.fn(),
    memoryResourceRead: vi.fn().mockResolvedValue('{"id":"r1"}'),
    memoryResourceWrite: vi.fn(),
    memoryObservationalMemoryRead: vi.fn(),
    memoryObservationalMemoryWrite: vi.fn(),
    memoryVectorCreateIndex: vi.fn(),
    memoryVectorUpsert: vi.fn(),
    memoryVectorQuery: vi.fn(),
    memoryVectorListIndexes: vi.fn(),
    memoryVectorDescribeIndex: vi.fn(),
    memoryVectorDeleteIndex: vi.fn(),
    memoryVectorUpdate: vi.fn(),
    memoryVectorDelete: vi.fn(),
    memoryVectorDeleteMany: vi.fn(),
  };
}

describe("Mastra Memory flag M seam", () => {
  beforeEach(() => {
    mocks.configs.length = 0;
    mocks.generate
      .mockClear()
      .mockResolvedValue({ response: { dbMessages: [] } });
  });

  it("leaves Agent memory unset while flag M is closed", async () => {
    const messages = [
      { role: "user", content: "earlier" },
      { role: "assistant", content: "answer" },
      { role: "user", content: "hello" },
    ] as const;
    await createMastraAgentRuntime().runTurn({ ...turn(), messages });

    expect(mocks.configs[0]).not.toHaveProperty("memory");
    expect(mocks.generate).toHaveBeenCalledWith(
      messages,
      expect.not.objectContaining({ memory: expect.anything() }),
    );
  });

  it.each([true, undefined])(
    "作品行がない会話の初回だけ記憶を用意する (agentOff=%s)",
    async (agentOff) => {
      const native = mockBackend();
      vi.mocked(native.memoryResourceRead).mockResolvedValue("null");
      vi.mocked(native.memoryResourceWrite).mockResolvedValue('{"id":"r1"}');
      await new MemoryRuntimeOwner(native).withTurn(
        () => {},
        (backend) =>
          createMastraAgentRuntime().runTurn({
            ...turn({ backend, projectId: "p1", chatSessionId: "s1" }),
            agentOff: agentOff ? true : undefined,
          }),
      );
      expect(native.memoryResourceWrite).toHaveBeenCalledExactlyOnceWith({
        operation: "save",
        projectId: "p1",
        id: expect.any(String),
      });
      expect(native.memoryThreadWrite).not.toHaveBeenCalled();
      expect(native.memoryVectorQuery).not.toHaveBeenCalled();
    },
  );

  it("uses the Native adapters when flag M is open", async () => {
    const result = await new MemoryRuntimeOwner(mockBackend()).withTurn(
      () => {},
      (backend) =>
        createMastraAgentRuntime().runTurn(
          turn({ backend, projectId: "p1", chatSessionId: "s1" }),
        ),
    );
    expect(result).toEqual({ memorySaved: false, hasSavedMessages: false });

    const memory = mocks.configs[0]?.memory;
    expect(memory).toBeInstanceOf(Memory);
    expect((memory as Memory).getMergedThreadConfig()).toMatchObject({
      generateTitle: false,
      workingMemory: { enabled: false },
      observationalMemory: false,
      semanticRecall: false,
    });
    expect((memory as Memory).storage).toBeInstanceOf(MastraCompositeStore);
    expect((memory as Memory).storage.stores?.memory).toBeInstanceOf(
      NativeMemoryStorage,
    );
    expect((memory as Memory).vector).toBeInstanceOf(NativeMemoryVector);
    expect(mocks.generate).toHaveBeenCalledWith(
      [{ role: "user", content: "hello" }],
      expect.objectContaining({ memory: { thread: "s1", resource: "r1" } }),
    );
  });

  it.each([false, true])(
    "uses the scoped author notes only when enabled (%s)",
    async (authorWorkingMemoryEnabled) => {
      const native = mockBackend();
      const note = "Use short paragraphs.\nThe voice is restrained.";
      vi.mocked(native.memoryResourceRead).mockResolvedValue(
        JSON.stringify({ id: "r1", workingMemory: note }),
      );
      await new MemoryRuntimeOwner(native).withTurn(
        () => {},
        (backend) =>
          createMastraAgentRuntime().runTurn({
            ...turn({
              backend,
              projectId: "p1",
              chatSessionId: "s1",
              authorWorkingMemoryEnabled,
            }),
            systemCacheSegments: ["system"],
            systemVolatileTail: "current context",
          }),
      );

      const instructions = mocks.configs[0]?.instructions as string;
      const tail = mocks.generate.mock.calls[0]?.[1]?.providerOptions.grimodex
        .systemVolatileTail as string;
      if (authorWorkingMemoryEnabled) {
        expect(instructions).toContain(JSON.stringify(note));
        expect(instructions).toContain("Only the author can change");
        expect(tail).toContain(JSON.stringify(note));
        expect(tail).toContain("current context");
      } else {
        expect(instructions).toBe("system");
        expect(tail).toBe("current context");
      }
      expect(mocks.configs[0]?.tools).toEqual({});
      expect(native.memoryResourceWrite).not.toHaveBeenCalled();
    },
  );
});
