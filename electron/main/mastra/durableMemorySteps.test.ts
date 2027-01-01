import { createHash } from "node:crypto";
import type {
  IterationCompleteContext,
  MastraDBMessage,
} from "@mastra/core/agent";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  createRecordingAudit,
  loadMastraForTest,
  summaryMemoryFixture,
  type NetworkGuard,
} from "./agentModel.testSupport.js";
import { MemoryRuntimeOwner } from "./memoryRuntimeOwner.js";
import { createDurableMemorySteps } from "./durableMemorySteps.js";
import type { MastraAgentToolBinding } from "./agentToolAdapter.js";
import type { AgentSend, AgentWireMessage } from "./agentWire.js";
import type {
  MemoryStepOpen,
  MemoryStepFill,
  MemoryStepRead,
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

function savedArgs(id: string) {
  return {
    digest: createHash("sha256").update(JSON.stringify({ id })).digest("hex"),
  };
}

function toolCall(id: string, scene: string) {
  return {
    type: "tool_use" as const,
    id,
    name: "get_scene",
    input: { id: scene },
  };
}

function durableTurnFixture({
  durable = true,
  history = [],
}: { durable?: boolean; history?: unknown[] } = {}) {
  const receipt = ({ runId, stepNumber }: MemoryStepRead) =>
    JSON.stringify({ runId, stepNumber, sdkMessageId: "assistant" });
  const memoryStepOpen = vi.fn(async (step: MemoryStepOpen) => receipt(step));
  const memoryStepFill = vi.fn(async (step: MemoryStepFill) => receipt(step));
  const memoryStepClose = vi.fn(async (step: MemoryStepRead) => receipt(step));
  const memoryMessageWrite = vi.fn(
    async ({
      operation,
      messages,
    }: {
      operation: string;
      messages: Pick<MastraDBMessage, "id" | "content">[];
    }) => JSON.stringify(operation === "save" ? { messages } : messages),
  );
  const memoryMessageRead = vi.fn(async () =>
    JSON.stringify({
      messages: history,
      page: 0,
      perPage: 10,
      hasMore: false,
      total: history.length,
    }),
  );
  const audit = createRecordingAudit({
    expectedWorkspacePath: "/fixture",
    projectId: "project",
    operationId: "turn",
    parentExecutionId: null,
    pathId: "step",
  });
  const route = {
    provider: "anthropic" as const,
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
  // 保存した行を送るのは、要約が働く回。
  const { summary, backend: observations } = summaryMemoryFixture({
    route,
    audit,
  });
  const owner = new MemoryRuntimeOwner({
    ...observations,
    memoryStepOpen,
    memoryStepFill,
    memoryStepClose,
    memoryMessageWrite,
    memoryResourceRead: async () => '{"id":"resource"}',
    memoryThreadRead: async () =>
      '{"id":"thread","resourceId":"resource","title":"test"}',
    memoryMessageRead,
  } as unknown as NativeMemoryBackend);
  const sourceBasis = [
    { sourceKind: "scene", sourceId: "scene", version: "7" },
  ];
  const execute = vi.fn<MastraAgentToolBinding["execute"]>(async () => ({
    text: "scene text",
    summary: "",
    tokensUsed: 2,
    sourceBasis,
  }));
  const controller = new AbortController();
  const observeResponse = vi.fn();
  const onToolResult = vi.fn();
  const run = (
    send: AgentSend,
    bindings: MastraAgentToolBinding[] = [
      { name: "get_scene", description: "read scene", execute },
    ],
    isTurnStopped?: () => boolean,
  ) =>
    owner.withTurn(
      () => {},
      (backend) =>
        createMastraAgentRuntime().runTurn({
          memory: {
            backend,
            projectId: "project",
            chatSessionId: "thread",
            durableRun: durable
              ? {
                  runId: "run",
                  turnId: "turn",
                  assistantMessageId: "assistant",
                }
              : undefined,
            summary: history.length ? summary : undefined,
          },
          route,
          instructions: "system",
          messages: [{ role: "user", content: "read the scene" }],
          systemCacheSegments: null,
          systemVolatileTail: null,
          signal: controller.signal,
          audit,
          send,
          observeResponse,
          onToolResult,
          isTurnStopped,
          bindings,
          toolDefinitions: bindings.map(({ name, description }) => ({
            name,
            description,
            inputSchema: {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
            },
          })),
          countTokens: (text) => text.length,
          tokenBudget: 1000,
        }),
    );
  return {
    run,
    audit,
    memoryMessageRead,
    memoryStepOpen,
    memoryStepFill,
    memoryStepClose,
    memoryMessageWrite,
    execute,
    sourceBasis,
    observeResponse,
    onToolResult,
    controller,
  };
}

const finished = {
  stopReason: "end_turn",
  blocks: [{ type: "text" as const, content: "done" }],
};
const response = (scene: string, id = "X") => ({
  stopReason: "tool_use",
  blocks: [toolCall(id, scene)],
});
function oneCall(scene: string) {
  return vi
    .fn<AgentSend>()
    .mockResolvedValueOnce(response(scene))
    .mockResolvedValue(finished);
}
function twoCalls(secondId = "X") {
  return vi
    .fn<AgentSend>()
    .mockResolvedValueOnce(response("A"))
    .mockResolvedValueOnce(response("B", secondId))
    .mockResolvedValue(finished);
}
type SavedRow = Pick<MastraDBMessage, "id" | "content">;
/** 要約が働く回は段ごとにも保存する。同じ ID は後の保存が正。 */
function storedRows(write: {
  mock: { calls: [{ operation: string; messages: SavedRow[] }][] };
}) {
  const rows = new Map<string, SavedRow>();
  for (const [{ messages }] of write.mock.calls)
    for (const row of messages) rows.set(row.id, row);
  return [...rows.values()];
}
function pairs(messages: AgentWireMessage[]) {
  return messages.filter(
    (message) =>
      message.role === "tool_result" ||
      (message.role === "assistant" && message.toolUses?.length),
  );
}
function expectedPair(scene: string, content: string, isError = false) {
  return [
    {
      role: "assistant",
      content: "",
      toolUses: [{ id: "X", name: "get_scene", input: { id: scene } }],
    },
    { role: "tool_result", toolUseId: "X", content, isError },
  ];
}

it.each([
  { durable: true, error: false },
  { durable: true, error: true },
  { durable: false, error: false },
])(
  "keeps both X pairs with memory (durable=$durable, error=$error)",
  async ({ durable, error }) => {
    const {
      run,
      audit,
      execute,
      sourceBasis,
      memoryStepOpen,
      memoryStepFill,
      memoryStepClose,
      memoryMessageWrite,
    } = durableTurnFixture({ durable });
    const result = (text: string) => ({
      text,
      tokensUsed: 2,
      summary: "",
      sourceBasis,
    });
    execute.mockResolvedValueOnce(result("R1"));
    if (error) execute.mockRejectedValueOnce(new Error("R2"));
    else execute.mockResolvedValueOnce(result("R2"));
    const send = twoCalls();
    await run(send);
    expect(send).toHaveBeenCalledTimes(3);
    const expected = [
      ...expectedPair("A", "R1"),
      ...expectedPair("B", error ? "Error: R2" : "R2", error),
    ];
    expect(pairs(send.mock.calls[2]![0].messages)).toEqual(expected);
    expect(
      execute.mock.calls.map(([args, ctx]) => [ctx.toolCallId, args]),
    ).toEqual([
      ["X", { id: "A" }],
      ["X", { id: "B" }],
    ]);
    const keys = (durable ? [1, 2] : []).map((stepNumber) => ({
      runId: "run",
      projectId: "project",
      chatSessionId: "thread",
      turnId: "turn",
      stepNumber,
    }));
    expect(memoryStepOpen.mock.calls).toStrictEqual(
      keys.map((key, index) => [
        {
          ...key,
          sdkMessageId: "assistant",
          calls: [
            {
              toolCallId: "X",
              toolName: "get_scene",
              args: savedArgs(index ? "B" : "A"),
            },
          ],
          response: { blocks: [{ type: "tool_use", id: "X" }] },
        },
      ]),
    );
    expect(memoryStepFill.mock.calls).toStrictEqual(
      keys.map((key, index) => [
        {
          ...key,
          toolCallId: "X",
          ...(error && index === 1
            ? { result: { type: "error-text", value: "R2" } }
            : { result: `R${index + 1}`, sourceBasis }),
        },
      ]),
    );
    expect(memoryStepClose.mock.calls).toStrictEqual(keys.map((key) => [key]));
    expect(memoryMessageWrite).toHaveBeenCalledTimes(1);
    if (!durable) {
      const [{ messages }] = memoryMessageWrite.mock.calls[0]!;
      const next = durableTurnFixture({ durable, history: messages });
      const replay = vi.fn<AgentSend>().mockResolvedValue(finished);
      await next.run(replay);
      expect(pairs(replay.mock.calls[0]![0].messages)).toEqual(expected);
      expect(
        JSON.stringify([next.audit.events, replay.mock.calls]),
      ).not.toContain("u2c_");
    }
    expect(
      JSON.stringify([
        audit.events,
        send.mock.calls,
        memoryStepOpen.mock.calls,
        memoryStepFill.mock.calls,
        memoryMessageWrite.mock.calls,
      ]),
    ).not.toContain("u2c_");
  },
);

function previousTurn(scenes: string[], toolCallId = "X") {
  const base = {
    threadId: "thread",
    resourceId: "resource",
    createdAt: "2026-01-01T00:00:00Z",
  };
  const toolInvocations = scenes.map((id, index) => ({
    state: "result",
    toolCallId,
    toolName: "get_scene",
    args: { id },
    result: `R${index + 1}`,
  }));
  return [
    {
      ...base,
      id: "question",
      role: "user",
      content: { format: 2, parts: [{ type: "text", text: "previous" }] },
    },
    {
      ...base,
      id: "previous",
      role: "assistant",
      content: {
        format: 2,
        toolInvocations,
        parts: [
          ...toolInvocations.flatMap((toolInvocation) => [
            { type: "step-start" },
            { type: "tool-invocation", toolInvocation },
          ]),
          { type: "step-start" },
          { type: "text", text: "done" },
        ],
      },
    },
  ];
}

it.each([
  { durable: true, error: false },
  { durable: true, error: true },
  { durable: false, error: false },
  { durable: false, error: true },
])(
  "keeps past and live X pairs on the second send and replay (durable=$durable, error=$error)",
  async ({ durable, error }) => {
    const history = previousTurn(["A"]);
    const { run, execute, audit, memoryMessageWrite, memoryStepOpen } =
      durableTurnFixture({ durable, history });
    if (error) execute.mockRejectedValueOnce(new Error("R2"));
    else
      execute.mockResolvedValueOnce({ text: "R2", tokensUsed: 2, summary: "" });
    const send = oneCall("B");
    await run(send);
    const expected = [
      ...expectedPair("A", "R1"),
      ...expectedPair("B", error ? "Error: R2" : "R2", error),
    ];
    expect(send).toHaveBeenCalledTimes(2);
    expect(pairs(send.mock.calls[0]![0].messages)).toEqual(
      expectedPair("A", "R1"),
    );
    expect(pairs(send.mock.calls[1]![0].messages)).toEqual(expected);
    expect(
      audit.events
        .filter((event) => event.type === "begin")
        .map(({ request }) => request.messages),
    ).toEqual(send.mock.calls.map(([request]) => request.messages));
    expect(
      memoryStepOpen.mock.calls.map(([step]) =>
        step.calls.map((call) => call.toolCallId),
      ),
    ).toEqual(durable ? [["X"]] : []);
    const messages = storedRows(memoryMessageWrite);
    expect(
      JSON.stringify([
        audit.events,
        send.mock.calls,
        memoryMessageWrite.mock.calls,
      ]),
    ).not.toContain("u2c_");
    const next = durableTurnFixture({
      durable,
      history: [
        ...history.filter(({ id }) => !messages.some((row) => row.id === id)),
        ...messages,
      ],
    });
    const replay = vi.fn<AgentSend>().mockResolvedValue(finished);
    await next.run(replay);
    expect(replay).toHaveBeenCalledTimes(1);
    expect(pairs(replay.mock.calls[0]![0].messages)).toEqual(expected);
  },
);

it("writes back past and live X unchanged on save, update and byId update", async () => {
  const { NativeMemoryStorage } = await import("./nativeMemoryStorage.js");
  const history = previousTurn(["A"]);
  const past = history[1]!;
  const { run, memoryMessageRead, memoryMessageWrite } = durableTurnFixture({
    history,
  });
  const original = NativeMemoryStorage.prototype.saveMessages;
  const save = vi
    .spyOn(NativeMemoryStorage.prototype, "saveMessages")
    .mockImplementationOnce(async function (
      this: InstanceType<typeof NativeMemoryStorage>,
      args,
    ) {
      const saved = await original.call(this, args);
      const live = args.messages[1]!;
      expect(JSON.stringify(live.content)).toContain("u2c_l1_0_");
      await this.updateMessages({ messages: [live] });
      memoryMessageRead.mockResolvedValueOnce(
        JSON.stringify({ messages: [past, saved.messages[1]] }),
      );
      const { messages } = await this.listMessagesById({
        messageIds: [past.id, live.id],
      });
      await this.updateMessages({ messages });
      return saved;
    });
  try {
    await run(oneCall("B"));
    // 差し込んだ最初の保存と、続く 2 回の更新を見る。
    const writes = memoryMessageWrite.mock.calls
      .slice(0, 3)
      .map(([payload]) => payload);
    expect(writes.map(({ operation }) => operation)).toEqual([
      "save",
      "update",
      "update",
    ]);
    expect(writes[2]!.messages[0]).toEqual({
      id: past.id,
      content: past.content,
    });
    for (const { messages } of writes) {
      expect(
        messages
          .at(-1)!
          .content.parts.flatMap((part) =>
            part.type === "tool-invocation" ? [part.toolInvocation] : [],
          ),
      ).toMatchObject([
        { toolCallId: "X", args: { id: "B" }, result: "scene text" },
      ]);
    }
    expect(JSON.stringify(writes)).not.toContain("u2c_");
  } finally {
    save.mockRestore();
  }
});

it("keeps non-overlapping history and live IDs unchanged", async () => {
  const { run, audit, memoryMessageWrite } = durableTurnFixture({
    history: previousTurn(["A"], "Y"),
  });
  const send = oneCall("B");
  await run(send);
  expect(send).toHaveBeenCalledTimes(2);
  expect(pairs(send.mock.calls[1]![0].messages)).toEqual([
    {
      role: "assistant",
      content: "",
      toolUses: [{ id: "Y", name: "get_scene", input: { id: "A" } }],
    },
    { role: "tool_result", toolUseId: "Y", content: "R1", isError: false },
    ...expectedPair("B", "scene text"),
  ]);
  expect(storedRows(memoryMessageWrite)).not.toEqual([]);
  expect(
    JSON.stringify([
      send.mock.calls,
      audit.events,
      memoryMessageWrite.mock.calls,
    ]),
  ).not.toContain("u2c_");
});

function pendingHistory(toolCallId: string) {
  const [question, previous] = previousTurn(["old"]);
  const pending = {
    state: "call",
    toolCallId,
    toolName: "get_scene",
    args: { id: "old" },
  };
  const past = {
    ...previous!,
    createdAt: new Date(Date.now() + 60_000).toISOString(),
    content: {
      format: 2,
      parts: [
        { type: "step-start" },
        { type: "tool-invocation", toolInvocation: pending },
      ],
      toolInvocations: [pending],
    },
  };
  return { question, past, pending };
}

it.each([false, true])(
  "saves pending and live X separately (durable=%s)",
  async (durable) => {
    const { question, past, pending } = pendingHistory("X");
    const { run, memoryMessageWrite } = durableTurnFixture({
      durable,
      history: [question, past],
    });
    const send = oneCall("new");
    await run(send);
    expect(send).toHaveBeenCalledTimes(2);
    const messages = storedRows(memoryMessageWrite);
    const calls = messages.flatMap(({ content }) =>
      content.parts.flatMap((part) =>
        part.type === "tool-invocation" ? [part.toolInvocation] : [],
      ),
    );
    expect(calls).toMatchObject([
      pending,
      {
        state: "result",
        toolCallId: "X",
        args: { id: "new" },
        result: "scene text",
      },
    ]);
    expect(calls[0]).not.toHaveProperty("result");
    expect(JSON.stringify(messages)).not.toContain("u2c_");
  },
);

it("keeps an unfinished past call separate from a live result even when omitted from the prompt", async () => {
  const { question, past, pending } = pendingHistory("u2c_l1_0");
  const { run, memoryMessageWrite, execute } = durableTurnFixture({
    durable: false,
    history: [question, past],
  });
  const send = vi
    .fn<AgentSend>()
    .mockResolvedValueOnce(response("new", "u2c_live"))
    .mockResolvedValue(finished);
  await run(send);
  expect(pairs(send.mock.calls[0]![0].messages)).toEqual([]);
  expect(execute).toHaveBeenCalledExactlyOnceWith(
    { id: "new" },
    expect.objectContaining({ toolCallId: "u2c_live" }),
  );
  const merged = storedRows(memoryMessageWrite).find(
    ({ id }) => id === past.id,
  )!;
  const calls = merged.content.parts.flatMap((part) =>
    part.type === "tool-invocation" ? [part.toolInvocation] : [],
  );
  expect(calls).toMatchObject([
    pending,
    {
      state: "result",
      toolCallId: "u2c_live",
      args: { id: "new" },
      result: "scene text",
    },
  ]);
  expect(calls[0]).not.toHaveProperty("result");
});

it.each(["past-id", "u2c_l2_0"])(
  "restores both X calls appended to a loaded row with ID %s",
  async (pastId) => {
    const history = previousTurn(["old"], pastId);
    const past = history[1]!;
    // 時計の巻戻しで未封印の assistant が今回の user より後に並ぶ。
    past.createdAt = new Date(Date.now() + 60_000).toISOString();
    const { run, execute, memoryMessageWrite } = durableTurnFixture({
      durable: false,
      history,
    });
    execute.mockResolvedValueOnce({ text: "RA", tokensUsed: 2, summary: "" });
    execute.mockResolvedValueOnce({ text: "RB", tokensUsed: 2, summary: "" });
    await run(twoCalls());
    const merged = storedRows(memoryMessageWrite).find(
      ({ id }) => id === past.id,
    );
    expect(merged).toBeDefined();
    const { parts } = merged!.content;
    expect(parts.slice(0, past.content.parts.length)).toMatchObject(
      past.content.parts,
    );
    expect(
      parts.flatMap((part) =>
        part.type === "tool-invocation" ? [part.toolInvocation] : [],
      ),
    ).toMatchObject([
      { toolCallId: pastId, args: { id: "old" }, result: "R1" },
      { toolCallId: "X", args: { id: "A" }, result: "RA" },
      { toolCallId: "X", args: { id: "B" }, result: "RB" },
    ]);
    expect(JSON.stringify(memoryMessageWrite.mock.calls)).not.toContain(
      pastId === "past-id" ? "u2c_" : "u2c_l2_0_",
    );
  },
);

it("writes a past alias-shaped provider ID and a live SDK alias by message ID", async () => {
  const { NativeMemoryStorage } = await import("./nativeMemoryStorage.js");
  const { run, memoryMessageRead, memoryMessageWrite } = durableTurnFixture();
  const reserved = "u2c_l2_0";
  const past = previousTurn(["old"], reserved)[1]!;
  const original = NativeMemoryStorage.prototype.saveMessages;
  const save = vi
    .spyOn(NativeMemoryStorage.prototype, "saveMessages")
    .mockImplementationOnce(async function (
      this: InstanceType<typeof NativeMemoryStorage>,
      args,
    ) {
      const before = structuredClone(args.messages);
      const saved = await original.call(this, args);
      const live = args.messages[1]!;
      memoryMessageRead.mockResolvedValue(
        JSON.stringify({ messages: [past, saved.messages[1]] }),
      );
      const read = () =>
        this.listMessagesById({ messageIds: [past.id, live.id] });
      const { messages } = await read();
      await this.updateMessages({ messages });
      await this.updateMessages({ messages: [live] });
      expect(args.messages).toEqual(before);
      expect(JSON.stringify(live.content)).toContain(reserved);
      expect((await read()).messages).toEqual(messages);
      return saved;
    });
  try {
    await run(twoCalls());
    const writes = memoryMessageWrite.mock.calls.map(([payload]) => payload);
    expect(writes.map(({ operation }) => operation)).toEqual([
      "save",
      "update",
      "update",
    ]);
    expect(writes[1]!.messages[0]).toEqual({
      id: past.id,
      content: past.content,
    });
    for (const { messages } of writes) {
      const { content } = messages.at(-1)!;
      expect(
        content.parts.flatMap((part) =>
          part.type === "tool-invocation"
            ? [part.toolInvocation.toolCallId]
            : [],
        ),
      ).toEqual(["X", "X"]);
      expect(JSON.stringify(content)).not.toContain("u2c_");
    }
  } finally {
    save.mockRestore();
  }
});

it("keeps a reserved provider ID in earlier prompts when the live turn reuses X", async () => {
  const reserved = "u2c_l2_0";
  const { run, audit, execute } = durableTurnFixture({
    history: previousTurn(["old"], reserved),
  });
  execute.mockResolvedValueOnce({ text: "RA", tokensUsed: 2, summary: "" });
  execute.mockResolvedValueOnce({ text: "RB", tokensUsed: 2, summary: "" });
  const send = twoCalls();
  await run(send);
  expect(pairs(send.mock.calls[2]![0].messages)).toEqual([
    {
      role: "assistant",
      content: "",
      toolUses: [{ id: reserved, name: "get_scene", input: { id: "old" } }],
    },
    { role: "tool_result", toolUseId: reserved, content: "R1", isError: false },
    ...expectedPair("A", "RA"),
    ...expectedPair("B", "RB"),
  ]);
  expect(JSON.stringify(audit.events)).toContain(reserved);
});

it("preserves the complete unaliased save payload for unique IDs", async () => {
  const { NativeMemoryStorage } = await import("./nativeMemoryStorage.js");
  const save = vi.spyOn(NativeMemoryStorage.prototype, "saveMessages");
  try {
    const { run, memoryMessageWrite } = durableTurnFixture();
    memoryMessageWrite.mockImplementationOnce(async (payload) => {
      // SDK が保存後に part の時刻などを補う前に、基点の payload と比較する。
      const [{ messages }] = save.mock.calls[0]!;
      const expected = {
        operation: "save",
        messages: messages.map(
          ({ id, threadId, role, createdAt, content }) => ({
            id,
            threadId,
            role,
            createdAt: createdAt.toISOString(),
            content,
          }),
        ),
      };
      expect(payload).toStrictEqual(expected);
      expect(JSON.stringify(payload)).toBe(JSON.stringify(expected));
      return JSON.stringify({ messages: payload.messages });
    });
    await run(twoCalls("Y"));
    expect(memoryMessageWrite).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(memoryMessageWrite.mock.calls)).not.toContain("u2c_");
  } finally {
    save.mockRestore();
  }
});

it("keeps two X pairs in one stored assistant row on the next turn", async () => {
  const { run, execute } = durableTurnFixture({
    history: previousTurn(["A", "B"]),
  });
  const send = vi.fn<AgentSend>().mockResolvedValue(finished);
  await run(send);
  expect(execute).not.toHaveBeenCalled();
  expect(pairs(send.mock.calls[0]![0].messages)).toEqual([
    ...expectedPair("A", "R1"),
    ...expectedPair("B", "R2"),
  ]);
});

it("承認対象だけ引数を残し、読んだ版は結果と同じ段に渡す", async () => {
  const f = durableTurnFixture();
  const exposure = [
    {
      entryId: "entry",
      entryVersion: 7,
      released: true,
      appliedPhases: [{ phaseId: "phase", phaseVersion: 2 }],
    },
  ];
  f.execute.mockResolvedValueOnce({
    text: "read",
    summary: "",
    tokensUsed: 1,
    exposure,
  });
  const names = ["get_codex_entry", "create_foreshadow", "delete_event"];
  const send = vi
    .fn<AgentSend>()
    .mockResolvedValueOnce({
      stopReason: "tool_use",
      blocks: names.map((name) => ({ ...toolCall(name, "private"), name })),
    })
    .mockResolvedValue(finished);
  await f.run(
    send,
    names.map((name) => ({ name, description: name, execute: f.execute })),
  );
  expect(f.memoryStepOpen.mock.calls[0]![0].calls).toEqual(
    names.map((name) => ({
      toolCallId: name,
      toolName: name,
      args: name === "delete_event" ? { id: "private" } : savedArgs("private"),
    })),
  );
  expect(f.memoryStepFill.mock.calls[0]![0]).toMatchObject({
    toolCallId: "get_codex_entry",
    result: "read",
    exposure,
  });
  expect(f.execute).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(send.mock.calls)).not.toContain("phaseVersion");
});

it("版のない読みを保存し、同じ応答と後の段で書込みだけを断る", async () => {
  const f = durableTurnFixture();
  const write = vi.fn<MastraAgentToolBinding["execute"]>();
  const readName = "get_codex_entry";
  const writeName = "create_foreshadow";
  const batch = (names: string[]) => ({
    stopReason: "tool_use",
    blocks: names.map((name) => ({ ...toolCall(name, "entry"), name })),
  });
  const nextRead = vi.fn(async () => ({
    text: "no entries",
    summary: "",
    tokensUsed: 1,
    exposure: [],
  }));
  const send = vi
    .fn<AgentSend>()
    .mockResolvedValueOnce(batch([readName, writeName, "get_scene"]))
    .mockResolvedValueOnce(batch(["search_codex", writeName]))
    .mockResolvedValue(finished);
  await f.run(send, [
    { name: readName, description: "read", readOnly: true, execute: f.execute },
    {
      name: "get_scene",
      description: "read",
      readOnly: true,
      execute: f.execute,
    },
    {
      name: "search_codex",
      description: "read",
      readOnly: true,
      execute: nextRead,
    },
    { name: writeName, description: "write", execute: write },
  ]);
  expect(f.execute).toHaveBeenCalledTimes(2);
  expect(nextRead).toHaveBeenCalledOnce();
  expect(write).not.toHaveBeenCalled();
  const fills = f.memoryStepFill.mock.calls.map(([fill]) => fill);
  expect(fills[0]).not.toHaveProperty("exposure");
  expect(fills).toMatchObject([
    { toolCallId: readName, result: "scene text", sourceBasis: f.sourceBasis },
    { toolCallId: writeName, result: { type: "error-text" } },
    { toolCallId: "get_scene", result: "scene text" },
    { toolCallId: "search_codex", result: "no entries", exposure: [] },
    { toolCallId: writeName, result: { type: "error-text" } },
  ]);
  expect(f.memoryStepClose).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledTimes(3);
  expect(f.memoryMessageWrite).toHaveBeenCalledOnce();
});

it.each(["保存失敗", "計数失敗"])(
  "読みの%sで同じ応答の書込みを止める",
  async (cause) => {
    const f = durableTurnFixture();
    const write = vi.fn(async () => ({
      text: "written",
      summary: "",
      tokensUsed: 1,
    }));
    const name = "get_scene";
    if (cause === "計数失敗")
      f.onToolResult.mockImplementationOnce(() => {
        throw new Error("MASTRA_AGENT_TOOL_RESULT_TOKENS_INVALID");
      });
    if (cause === "保存失敗")
      f.memoryStepFill.mockRejectedValueOnce(new Error("save failed"));
    const send = vi
      .fn<AgentSend>()
      .mockResolvedValueOnce({
        stopReason: "tool_use",
        blocks: [
          { ...toolCall("r", "entry"), name },
          { ...toolCall("w", "write"), name: "create_foreshadow" },
        ],
      })
      .mockResolvedValue(finished);
    await expect(
      f.run(send, [
        { name, description: "read", readOnly: true, execute: f.execute },
        { name: "create_foreshadow", description: "write", execute: write },
      ]),
    ).rejects.toThrow();
    expect(f.execute).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    expect(f.memoryStepClose).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
  },
);

it("停止で結果を埋めなかった段を照合失敗と区別する", async () => {
  const f = durableTurnFixture();
  await expect(f.run(oneCall("scene"), undefined, () => true)).rejects.toThrow(
    "MASTRA_MEMORY_STEP_NOT_FILLED_ON_STOP",
  );
  expect(f.memoryStepFill).not.toHaveBeenCalled();
  expect(f.memoryStepClose).not.toHaveBeenCalled();
});

it.each(["memoryStepOpen", "memoryStepClose"] as const)(
  "stops before another send or history save when %s fails",
  async (method) => {
    const fixture = durableTurnFixture();
    fixture[method].mockRejectedValue(new Error("step failed"));
    const send = oneCall("scene");
    await expect(fixture.run(send)).rejects.toThrow("step failed");
    expect(send).toHaveBeenCalledOnce();
    expect(fixture.execute).toHaveBeenCalledTimes(
      method === "memoryStepOpen" ? 0 : 1,
    );
    expect(fixture.memoryMessageWrite).not.toHaveBeenCalled();
  },
);

it.each(["result", "error"] as const)(
  "a rejected %s step stops the real SDK before another provider send or a terminal history save",
  async (outcome) => {
    const {
      run,
      memoryStepFill,
      memoryStepClose,
      memoryMessageWrite,
      execute,
      sourceBasis,
    } = durableTurnFixture();
    const failed = new Error("fixture step could not commit");
    memoryStepFill.mockRejectedValue(failed);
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
    expect(memoryStepClose).not.toHaveBeenCalled();
    expect(memoryStepFill).toHaveBeenCalledExactlyOnceWith({
      runId: "run",
      turnId: "turn",
      projectId: "project",
      chatSessionId: "thread",
      stepNumber: 1,
      toolCallId: "call",
      ...(outcome === "result"
        ? { result: "scene text", sourceBasis }
        : { result: { type: "error-text", value: "scene unavailable" } }),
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
    const { run, memoryStepOpen, memoryMessageWrite, execute } =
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
    expect(memoryStepOpen).not.toHaveBeenCalled();
    expect(memoryMessageWrite).not.toHaveBeenCalled();
  },
);

it("rejects a finish whose iteration does not match the durable step number", async () => {
  const memoryStepClose = vi.fn(async () => "{}");
  const steps = createDurableMemorySteps(
    {
      memoryStepOpen: async (step: MemoryStepOpen) =>
        JSON.stringify({
          runId: step.runId,
          stepNumber: step.stepNumber,
          sdkMessageId: "assistant",
        }),
      memoryStepFill: async (step: MemoryStepFill) =>
        JSON.stringify({
          runId: step.runId,
          stepNumber: step.stepNumber,
          sdkMessageId: "assistant",
        }),
      memoryStepClose,
    } as unknown as Parameters<typeof createDurableMemorySteps>[0],
    {
      runId: "run",
      turnId: "turn",
      projectId: "project",
      chatSessionId: "thread",
    },
    "assistant",
    new AbortController().signal,
    new Map(),
  );
  await steps.open([toolCall("call", "scene")]);
  await steps.fill("call", "get_scene", "scene text");

  const result = await steps.finish({
    runId: "run",
    threadId: "thread",
    iteration: 2,
    messages: [
      {
        role: "assistant",
        id: "assistant",
        threadId: "thread",
        content: {
          parts: [
            {
              type: "tool-invocation",
              toolInvocation: {
                state: "result",
                toolCallId: "call",
                toolName: "get_scene",
                args: { id: "scene" },
                result: "scene text",
              },
            },
          ],
        },
      },
    ],
    toolResults: [{ id: "call", name: "get_scene", result: "scene text" }],
  } as IterationCompleteContext);

  expect(memoryStepClose).not.toHaveBeenCalled();
  expect(result).toEqual({ continue: false });
  expect(() => steps.assertReady()).toThrow("MASTRA_MEMORY_STEP_MISMATCH");
});

it("admits reuse of a call ID in a later provider response", async () => {
  const {
    controller,
    run,
    memoryStepOpen,
    memoryStepClose,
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
    memoryStepOpen.mock.calls.map(([step]) => ({
      step: step.stepNumber,
      calls: step.calls.map(({ toolCallId, args }) => ({ toolCallId, args })),
    })),
  ).toEqual([
    { step: 1, calls: [{ toolCallId: "same", args: savedArgs("first") }] },
    { step: 2, calls: [{ toolCallId: "same", args: savedArgs("second") }] },
  ]);
  expect(memoryStepClose).toHaveBeenCalledOnce();
  expect(memoryMessageWrite).not.toHaveBeenCalled();
});
