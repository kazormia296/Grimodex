import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  createRecordingAudit,
  loadMastraForTest,
  type NetworkGuard,
} from "./agentModel.testSupport.js";
import { MemoryRuntimeOwner } from "./memoryRuntimeOwner.js";
import type { NativeMemoryBackend } from "./napiMemoryBackend.js";

let guard: NetworkGuard;
let createMastraAgentRuntime: typeof import("./agentRuntime.js").createMastraAgentRuntime;
beforeAll(async () => {
  ({ guard } = await loadMastraForTest());
  ({ createMastraAgentRuntime } = await import("./agentRuntime.js"));
}, 30_000);
afterAll(() => {
  try {
    expect(guard.external()).toEqual([]);
  } finally {
    guard.restore();
  }
});

it.each(["result", "error"] as const)(
  "a rejected %s step stops the real SDK before another provider send or a terminal history save",
  async (outcome) => {
    const failed = new Error("fixture step could not commit");
    const memoryStepPersist = vi.fn().mockRejectedValue(failed);
    const memoryMessageWrite = vi.fn();
    const owner = new MemoryRuntimeOwner({
      memoryStepPersist,
      memoryMessageWrite,
      memoryResourceRead: async () => '{"id":"resource"}',
      memoryThreadRead: async () =>
        '{"id":"thread","resourceId":"resource","title":"test"}',
      memoryMessageRead: async () =>
        '{"messages":[],"page":0,"perPage":10,"hasMore":false,"total":0}',
    } as unknown as NativeMemoryBackend);
    const send = vi.fn(async () => ({
      blocks: [
        {
          type: "tool_use" as const,
          id: "call",
          name: "get_scene",
          input: { id: "scene" },
        },
      ],
      stopReason: "tool_use",
    }));
    const sourceBasis = [
      { sourceKind: "scene", sourceId: "scene", version: "7" },
    ];
    const execute = vi.fn(async () => ({
      text: "scene text",
      summary: "",
      tokensUsed: 2,
      sourceBasis,
    }));
    if (outcome === "error")
      execute.mockRejectedValue(new Error("scene unavailable"));
    const signal = new AbortController().signal;
    await expect(
      owner.withTurn(
        () => {},
        (backend) =>
          createMastraAgentRuntime().runTurn({
            memory: {
              backend,
              projectId: "project",
              chatSessionId: "thread",
              durableRun: { runId: "run", turnId: "turn" },
            },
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
            instructions: "system",
            messages: [{ role: "user", content: "read the scene" }],
            systemCacheSegments: null,
            systemVolatileTail: null,
            signal,
            audit: createRecordingAudit({
              expectedWorkspacePath: "/fixture",
              projectId: "project",
              operationId: "turn",
              parentExecutionId: null,
              pathId: "step",
            }),
            send,
            bindings: [
              { name: "get_scene", description: "read scene", execute },
            ],
            toolDefinitions: [
              {
                name: "get_scene",
                description: "read scene",
                inputSchema: {
                  type: "object",
                  properties: { id: { type: "string" } },
                  required: ["id"],
                },
              },
            ],
            countTokens: (text) => text.length,
            tokenBudget: 1000,
          }),
      ),
    ).rejects.toThrow(failed.message);
    expect(send).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      { id: "scene" },
      expect.objectContaining({ includeSourceBasis: true }),
    );
    expect(memoryStepPersist).toHaveBeenCalledExactlyOnceWith({
      runId: "run",
      turnId: "turn",
      projectId: "project",
      chatSessionId: "thread",
      stepNumber: 1,
      sdkMessageId: expect.any(String),
      calls: [
        {
          toolCallId: "call",
          toolName: "get_scene",
          args: { id: "scene" },
          ...(outcome === "result"
            ? { result: "scene text", sourceBasis }
            : { result: { type: "error-text", value: "scene unavailable" } }),
        },
      ],
    });
    expect(memoryMessageWrite).not.toHaveBeenCalled();
  },
);
