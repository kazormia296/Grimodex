import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  createRecordingAudit,
  loadMastraForTest,
  type NetworkGuard,
} from "./agentModel.testSupport.js";
import { MemoryRuntimeOwner } from "./memoryRuntimeOwner.js";
import type { AgentSend } from "./agentWire.js";
import type {
  MemoryStepInput,
  NativeMemoryBackend,
} from "./napiMemoryBackend.js";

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

function toolCall(id: string, scene: string) {
  return {
    type: "tool_use" as const,
    id,
    name: "get_scene",
    input: { id: scene },
  };
}

function durableTurnFixture() {
  const memoryStepPersist = vi.fn(
    async ({ runId, stepNumber, sdkMessageId }: MemoryStepInput) =>
      JSON.stringify({ runId, stepNumber, sdkMessageId }),
  );
  const memoryMessageWrite = vi.fn(
    async ({ messages }: { messages: unknown[] }) => JSON.stringify(messages),
  );
  const owner = new MemoryRuntimeOwner({
    memoryStepPersist,
    memoryMessageWrite,
    memoryResourceRead: async () => '{"id":"resource"}',
    memoryThreadRead: async () =>
      '{"id":"thread","resourceId":"resource","title":"test"}',
    memoryMessageRead: async () =>
      '{"messages":[],"page":0,"perPage":10,"hasMore":false,"total":0}',
  } as unknown as NativeMemoryBackend);
  const sourceBasis = [
    { sourceKind: "scene", sourceId: "scene", version: "7" },
  ];
  const execute = vi.fn(async () => ({
    text: "scene text",
    summary: "",
    tokensUsed: 2,
    sourceBasis,
  }));
  const controller = new AbortController();
  const observeResponse = vi.fn();
  const run = (send: AgentSend) =>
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
          signal: controller.signal,
          audit: createRecordingAudit({
            expectedWorkspacePath: "/fixture",
            projectId: "project",
            operationId: "turn",
            parentExecutionId: null,
            pathId: "step",
          }),
          send,
          observeResponse,
          bindings: [{ name: "get_scene", description: "read scene", execute }],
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
    );
  return {
    run,
    memoryStepPersist,
    memoryMessageWrite,
    execute,
    sourceBasis,
    observeResponse,
    controller,
  };
}

it.each(["result", "error"] as const)(
  "a rejected %s step stops the real SDK before another provider send or a terminal history save",
  async (outcome) => {
    const { run, memoryStepPersist, memoryMessageWrite, execute, sourceBasis } =
      durableTurnFixture();
    const failed = new Error("fixture step could not commit");
    memoryStepPersist.mockRejectedValue(failed);
    const send = vi.fn(async () => ({
      blocks: [toolCall("call", "scene")],
      stopReason: "tool_use",
    }));
    if (outcome === "error")
      execute.mockRejectedValue(new Error("scene unavailable"));
    await expect(run(send)).rejects.toThrow(failed.message);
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

it.each([
  { condition: "a duplicate ID", second: "repeated", third: "repeated" },
  { condition: "an empty ID", second: "", third: "last" },
])(
  "rejects $condition in a durable response before any tool executes",
  async ({ second, third }) => {
    const { run, memoryStepPersist, memoryMessageWrite, execute } =
      durableTurnFixture();
    const send = vi.fn(async () => ({
      stopReason: "tool_use",
      blocks: [
        toolCall("distinct", "first"),
        toolCall(second, "second"),
        toolCall(third, "third"),
      ],
    }));
    await expect(run(send)).rejects.toThrow("MASTRA_MEMORY_STEP_MISMATCH");
    expect(send).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    expect(memoryStepPersist).not.toHaveBeenCalled();
    expect(memoryMessageWrite).not.toHaveBeenCalled();
  },
);

it("admits reuse of a call ID in a later provider response", async () => {
  const {
    controller,
    run,
    memoryStepPersist,
    memoryMessageWrite,
    execute,
    observeResponse,
  } = durableTurnFixture();
  const first = { stopReason: "tool_use", blocks: [toolCall("same", "first")] };
  const second = {
    stopReason: "tool_use",
    blocks: [toolCall("same", "second")],
  };
  const send = vi
    .fn<AgentSend>()
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(second);
  // Stop at the owner's response observer. It runs after the durable batch
  // check and before the SDK consumes this second response.
  const stop = new Error("fixture stopped after the second admitted response");
  observeResponse
    .mockImplementationOnce(() => {})
    .mockImplementationOnce(() => {
      controller.abort(stop);
    });
  await expect(run(send)).rejects.toThrow(stop.message);
  expect(send).toHaveBeenCalledTimes(2);
  expect(
    observeResponse.mock.calls.map(([response]) => response.blocks),
  ).toEqual([first.blocks, second.blocks]);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(
    memoryStepPersist.mock.calls.map(([step]) => ({
      step: step.stepNumber,
      calls: step.calls.map(({ toolCallId, args }) => ({ toolCallId, args })),
    })),
  ).toEqual([
    { step: 1, calls: [{ toolCallId: "same", args: { id: "first" } }] },
  ]);
  expect(memoryMessageWrite).not.toHaveBeenCalled();
});
