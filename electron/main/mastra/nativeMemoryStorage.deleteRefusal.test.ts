/**
 * Native refuses a message deletion when the record of the lost chat sources
 * cannot be added (K3/2 CW condition 8). Mastra deletes saved messages itself
 * after a tripwire; the turn must still end.
 */
import { MastraCompositeStore } from "@mastra/core/storage";
import { afterAll, describe, expect, it, vi } from "vitest";

import { loadMastraForTest } from "./agentModel.testSupport.js";
import type { NapiMemoryBackendLike } from "./napiMemoryBackend.js";
import { NativeMemoryStorage } from "./nativeMemoryStorage.js";

const REFUSAL = "NARRATIVE_CHANGE_FEED_DISCONTINUITY: fixture";
const NOW = "2026-12-08T00:00:00.000Z";

type Wire = Record<string, unknown> & { id: string };

function refusingBackend() {
  const messages = new Map<string, Wire>();
  const thread = {
    id: "t1",
    resourceId: "r1",
    title: "title",
    createdAt: NOW,
    updatedAt: NOW,
    metadata: {},
  };
  const json = (value: unknown) => JSON.stringify(value);
  const backend = {
    memoryThreadRead: vi.fn(async () => json(thread)),
    memoryThreadWrite: vi.fn(async () => json(thread)),
    memoryMessageRead: vi.fn(async (payload: unknown) => {
      const { operation, messageIds } = payload as {
        operation: string;
        messageIds?: string[];
      };
      const found =
        operation === "byId"
          ? (messageIds ?? []).flatMap((id) => messages.get(id) ?? [])
          : [...messages.values()];
      return json({
        messages: found,
        total: found.length,
        page: 0,
        perPage: false,
        hasMore: false,
      });
    }),
    memoryMessageWrite: vi.fn(async (payload: unknown) => {
      const written = (payload as { messages: Wire[] }).messages;
      for (const message of written) messages.set(message.id, message);
      return json({ messages: written });
    }),
    memoryMessageDelete: vi.fn(async () => {
      throw new Error(REFUSAL);
    }),
    memoryResourceRead: vi.fn(async () => json(null)),
    memoryResourceWrite: vi.fn(async () => json(null)),
  };
  return { backend, messages };
}

const kitPromise = loadMastraForTest();

afterAll(async () => {
  (await kitPromise).guard.restore();
});

describe("a refused message deletion in the conversation memory", () => {
  it("is returned to the caller and does not leave the turn running", async () => {
    const kit = await kitPromise;
    const { Memory } = await import("@mastra/memory");
    const { MockLanguageModelV4 } = await import("ai/test");
    const { backend } = refusingBackend();
    const storage = new NativeMemoryStorage(
      backend as unknown as NapiMemoryBackendLike,
      "p1",
      undefined,
      undefined,
      undefined,
      () => ({ runId: "run", turnId: "turn" }),
    );
    await expect(storage.deleteMessages(["m1"])).rejects.toThrow(REFUSAL);

    const agent = new kit.Agent({
      id: "delete-refusal",
      name: "Delete refusal",
      instructions: "Reply.",
      memory: new Memory({
        storage: new MastraCompositeStore({
          id: "grimodex-memory:p1",
          domains: { memory: storage },
        }),
        options: { lastMessages: 10, generateTitle: false },
      }),
      model: new MockLanguageModelV4({
        doGenerate: {
          content: [{ type: "text", text: "A synthetic reply." }],
          finishReason: { unified: "stop", raw: "end_turn" },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
          warnings: [],
        },
      }),
      // The only thing that makes Mastra delete what it has saved.
      outputProcessors: [
        {
          id: "refuse-reply",
          processOutputResult: ({ abort }) => abort("refused by fixture"),
        },
      ],
    });
    const finishTasks: Promise<unknown>[] = [];

    const result = await agent.generate("Describe the library.", {
      memory: { thread: "t1", resource: "r1" },
      savePerStep: true,
      serverless: {
        waitUntil: (task) => {
          finishTasks.push(task);
        },
      },
    });
    await Promise.all(finishTasks);

    expect(result.tripwire?.reason).toBe("refused by fixture");
    expect(backend.memoryMessageDelete).toHaveBeenCalledTimes(2);
  });
});
