import { EventEmitter } from "node:events";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import {
  parseMastraAgentTurnStartResult,
  type MastraAgentTurnAnswerRequest,
  type MastraAgentTurnProgressPayload,
  type MastraAgentTurnQuestionPayload,
  type MastraAgentTurnStartRequest,
} from "../shared/mastraAgentTurnWire.js";
import { createPerCodePointTokenizer } from "../shared/mastraRead/tokenizer.testSupport.js";
import {
  agentAuthorityRequestId,
  consumeAndBindAgentAuthorityCapability,
  issueAgentAuthorityCapabilitiesForSender,
} from "./ipc.js";
import {
  loadMastraForTest,
  type NetworkGuard,
} from "./mastra/agentModel.testSupport.js";
import type { AgentWireArgs, AgentWireToolUse } from "./mastra/agentWire.js";
import { createMastraTurnOwner } from "./mastraTurnOwner.js";

const ui = vi.hoisted(() => ({
  progress: vi.fn(
    (
      _sender: number,
      _channel: string,
      _payload: MastraAgentTurnProgressPayload,
    ) => true,
  ),
  listen: vi.fn(),
  answer: vi.fn(),
  execute: vi.fn(),
}));
vi.mock("./events.js", async (original) => ({
  ...(await original<typeof import("./events.js")>()),
  sendMainEventToWindow: ui.progress,
}));
vi.mock("@/lib/mastraAgentTurn", () => ({
  listenMastraAgentTurnQuestion: ui.listen,
  answerMastraAgentTurnQuestion: ui.answer,
}));
vi.mock("@/features/chat/agent/toolExecutors", () => ({
  executeTool: ui.execute,
}));
vi.mock("../../src/application/chat/chatAgentToolHandlers", () => ({
  createAskUserToolHandler: () => ui.execute,
}));

let guard: NetworkGuard;
beforeAll(async () => {
  ({ guard } = await loadMastraForTest());
}, 30_000);
beforeEach(() => {
  vi.clearAllMocks();
});
afterAll(() => {
  guard.restore();
  expect(guard.external()).toEqual([]);
});

const turnId = "00000000-0000-4000-8000-00000000000a";
const projectId = "test-project";
const id = "X";
const write = "create_foreshadow";
const read = "list_open_foreshadows";
type Call = AgentWireToolUse & {
  name: MastraAgentTurnStartRequest["tools"][number];
};
const writes: Call[] = ["A", "B"].map((title) => ({
  id,
  name: write,
  input: { title },
}));
const receipts = [1, 2].map((i) => ({
  entityId: `item-${i}`,
  undoJournalId: `undo-${i}`,
}));

// 実 owner・実 SDK・Main の発行/消費を通す。Native と窓の配送だけを差し替える。
function fixture(calls: Call[]) {
  const context = {
    sender: Object.assign(new EventEmitter(), {
      id: 7,
      isDestroyed: () => false,
    }),
    win: Object.assign(new EventEmitter(), {
      id: 70,
      webContents: {},
      isDestroyed: () => false,
    }),
    callerIdentity: { senderId: 7, workspaceId: "/fixture" },
  };
  const sends: AgentWireArgs[] = [];
  const audit = vi.fn(async () => "{}");
  const writer = vi
    .fn<(payload: unknown) => Promise<string>>()
    .mockResolvedValueOnce(JSON.stringify(receipts[0]))
    .mockResolvedValueOnce(JSON.stringify(receipts[1]));
  const reader = vi.fn(async () =>
    JSON.stringify({ foreshadows: [], setups: [] }),
  );
  const bind = vi.fn(consumeAndBindAgentAuthorityCapability);
  const sendQuestion = vi.fn(
    (_sender: number, _payload: MastraAgentTurnQuestionPayload) => true,
  );
  const backend = {
    aiAuditAppendBatch: audit,
    getAiSettings: async () => '{"provider":"anthropic"}',
    dbExecute: async () =>
      JSON.stringify({
        __grimodexDbResultKind: "read",
        rows: [
          {
            ai_policy: JSON.stringify({
              preset: "full",
              toggles: {
                chat: true,
                bodyWrite: true,
                structureWrite: true,
                knowledgeWrite: true,
                analysis: true,
              },
            }),
          },
        ],
      }),
    sendAgentMessage: async (args: AgentWireArgs) => {
      const call = calls[sends.length];
      sends.push(structuredClone(args));
      return JSON.stringify(
        call
          ? { blocks: [{ type: "tool_use", ...call }], stopReason: "tool_use" }
          : {
              blocks: [{ type: "text", content: "done" }],
              stopReason: "end_turn",
            },
      );
    },
    agentForeshadowCreate: writer,
    foreshadowListOpenForContext: reader,
  } as unknown as NapiBackendLike;
  const owner = createMastraTurnOwner({
    open: true,
    backend,
    appVersion: "test",
    tokenizer: createPerCodePointTokenizer(),
    secrets: { resolveApiKeyForRequest: () => "dummy" },
    profile: {
      restricted: false,
      unavailable: false,
      activating: false,
      isIssuedCallerIdentity: (identity) => identity === context.callerIdentity,
    },
    loadRuntime: () => import("./mastra/agentRuntime.js"),
    loadReadBindings: () => import("./mastraTurnReadBindings.js"),
    issueWriteCapabilities: (
      sender,
      args,
      response,
      backend,
      identity,
      defer,
    ) =>
      issueAgentAuthorityCapabilitiesForSender(
        sender,
        { ...args },
        response,
        backend,
        identity as Parameters<
          typeof issueAgentAuthorityCapabilitiesForSender
        >[4],
        defer,
        { issuer: "mastra" },
      ),
    agentAuthorityRequestId,
    bindWriteCapability: bind,
    sendWriteCompleted: () => true,
    sendQuestion,
  });
  async function run() {
    const result = await owner.start(context, {
      turnId,
      projectId,
      chatSessionId: "chat",
      writerSessionId: "writer",
      currentSceneId: "scene",
      chatMessageId: "message",
      messages: [
        { role: "system", content: "system" },
        { role: "user", content: "start" },
      ],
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
      tools: [...new Set(calls.map((call) => call.name))],
      loop: {
        tokenBudget: 10000,
        maxToolCalls: 10,
        maxUserQuestions: 8,
        contextWindow: 32000,
        requestMaxOutputTokens: 4096,
        language: "ja",
        fallbackSystem: "system",
        controlMessages: {
          callLimitMessage: "calls",
          tokenBudgetMessage: "tokens",
          userQuestionLimitMessage: "questions",
        },
      },
    });
    expect(parseMastraAgentTurnStartResult(result)?.status).toBe("completed");
    if (result.status !== "completed" || !result.loopResult)
      throw new Error("missing loop result");
    expect(
      JSON.stringify([result, sends, audit.mock.calls, ui.progress.mock.calls]),
    ).not.toMatch(/u2c_|agentAuthorityCapabilit/);
    return result.loopResult;
  }
  return { run, context, owner, sends, writer, reader, bind, sendQuestion };
}

function expectHistory(
  sends: AgentWireArgs[],
  calls: Call[],
  outputs: unknown[],
) {
  expect(sends).toHaveLength(calls.length + 1);
  expect(
    sends
      .at(-1)!
      .messages.filter(
        (m) => m.role === "assistant" || m.role === "tool_result",
      ),
  ).toEqual(
    calls.flatMap((call, i) => [
      { role: "assistant", content: "", toolUses: [call] },
      {
        role: "tool_result",
        toolUseId: call.id,
        content: JSON.stringify(outputs[i]),
        isError: false,
      },
    ]),
  );
}

async function expectTwoWrites(toolCallId: string) {
  const calls = writes.map((call) => ({ ...call, id: toolCallId }));
  const h = fixture(calls);
  const loop = await h.run();
  expect(h.writer).toHaveBeenCalledTimes(2);
  expect(h.bind).toHaveBeenCalledTimes(2);
  const executions = h.sends.slice(0, 2).map((s) => s.auditContext.executionId);
  expect(new Set(executions).size).toBe(2);
  expect(
    new Set(
      h.bind.mock.calls.map(([, payload]) => payload.agentAuthorityCapability),
    ).size,
  ).toBe(2);
  for (const [i, args] of h.bind.mock.calls.entries()) {
    const executionId = executions[i]!;
    const requestId = agentAuthorityRequestId({
      toolName: write,
      projectId,
      executionId,
      toolCallId,
    });
    const expected = {
      ...calls[i]!.input,
      executionId,
      requestId,
      toolCallId,
    };
    expect(args[1]).toMatchObject(expected);
    expect(h.writer.mock.calls[i]![0]).toMatchObject(expected);
    expect(await consumeAndBindAgentAuthorityCapability(...args)).toBeNull();
  }
  expect(loop.toolCallRecords).toMatchObject(
    calls.map(({ name, input }, i) => ({
      name,
      params: input,
      content: receipts[i],
      undoId: receipts[i]!.undoJournalId,
      resultSummary: `${name} completed`,
      tokensUsed: JSON.stringify(receipts[i]).length,
    })),
  );
  expect(loop.usage.totalTokens).toBe(
    receipts.reduce(
      (total, receipt) => total + JSON.stringify(receipt).length,
      0,
    ),
  );
  expectHistory(h.sends, calls, receipts);
}

it("keeps two writes, their one-shot grants, request IDs, undo IDs and token counts in the real SDK loop", () =>
  expectTwoWrites(id));

it("実 SDK の 2 回の書込みと履歴で呼出し ID __proto__ を保つ", () =>
  expectTwoWrites("__proto__"));

it.each(["grant", "input"])(
  "a mismatched %s does not authorize the second write or retry it",
  async (mismatch) => {
    const h = fixture(writes);
    h.bind
      .mockImplementationOnce(consumeAndBindAgentAuthorityCapability)
      .mockImplementationOnce((cmd, payload, ...rest) =>
        consumeAndBindAgentAuthorityCapability(
          cmd,
          {
            ...payload,
            ...(mismatch === "input"
              ? { title: "A" }
              : {
                  agentAuthorityCapability:
                    h.bind.mock.calls[0]![1].agentAuthorityCapability,
                }),
          },
          ...rest,
        ),
      );
    const loop = await h.run();
    expect(h.bind).toHaveBeenCalledTimes(2);
    expect(h.writer).toHaveBeenCalledOnce();
    expect(loop.toolCallRecords).toMatchObject([
      { undoId: "undo-1" },
      { resultSummary: "MASTRA_AGENT_WRITE_CAPABILITY_INVALID" },
    ]);
    expect(h.sends).toHaveLength(3);
    expect(
      h.sends[2]!.messages.filter((m) => m.role === "tool_result"),
    ).toMatchObject([
      { toolUseId: id, isError: false },
      { toolUseId: id, isError: true },
    ]);
  },
);

it("rejects an unused grant from another execution for the same second write without retrying", async () => {
  const other = fixture([writes[1]!]);
  // 実際に発行された grant を、Main が消費する直前で取り置く。
  other.bind.mockResolvedValueOnce(null);
  await other.run();
  expect(other.bind).toHaveBeenCalledOnce();
  expect(other.writer).not.toHaveBeenCalled();
  const [, grant] = other.bind.mock.calls[0]!;

  const h = fixture(writes);
  h.bind
    .mockImplementationOnce(consumeAndBindAgentAuthorityCapability)
    .mockImplementationOnce((cmd, payload, ...rest) =>
      consumeAndBindAgentAuthorityCapability(
        cmd,
        {
          ...payload,
          agentAuthorityCapability: grant.agentAuthorityCapability,
          mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
        },
        ...rest,
      ),
    );
  const loop = await h.run();
  expect(h.bind).toHaveBeenCalledTimes(2);
  expect(h.writer).toHaveBeenCalledOnce();
  expect(loop.toolCallRecords).toMatchObject([
    { undoId: "undo-1" },
    { resultSummary: "MASTRA_AGENT_WRITE_CAPABILITY_INVALID" },
  ]);
  expect(h.sends).toHaveLength(3);

  // 不一致でも消費されるので、同じ経路で発行され取り置かれた本来の 2 件目を対照にする。
  const control = h.bind.mock.calls[1]!;
  expect(grant.executionId).not.toBe(control[1].executionId);
  expect(grant.requestId).not.toBe(control[1].requestId);
  expect(
    await consumeAndBindAgentAuthorityCapability(...control),
  ).not.toBeNull();
  expect(await consumeAndBindAgentAuthorityCapability(...control)).toBeNull();
});

it("Stop during the second binding keeps only the first completed write", async () => {
  const h = fixture(writes);
  h.bind
    .mockImplementationOnce(consumeAndBindAgentAuthorityCapability)
    .mockImplementationOnce(async (...args) => {
      const bound = await consumeAndBindAgentAuthorityCapability(...args);
      h.owner.cancel(h.context, { turnId });
      return bound;
    });
  const loop = await h.run();
  expect(h.sends).toHaveLength(2);
  expect(h.bind).toHaveBeenCalledTimes(2);
  expect(h.writer).toHaveBeenCalledOnce();
  expect(loop).toMatchObject({
    stoppedReason: "aborted",
    toolCallRecords: [{ params: writes[0]!.input, undoId: "undo-1" }],
    usage: { totalTokens: JSON.stringify(receipts[0]).length },
  });
});

it("reserves first uses after an over-depth repeated write", async () => {
  const h = fixture([
    ...writes,
    { id: "Y", name: write, input: { title: "C" } },
  ]);
  let nested: unknown = "leaf";
  for (let i = 0; i < 61; i++) nested = { child: nested };
  h.writer
    .mockReset()
    .mockResolvedValueOnce(JSON.stringify(receipts[0]))
    .mockResolvedValueOnce(JSON.stringify({ ...receipts[1], nested }))
    .mockResolvedValueOnce(
      JSON.stringify({ entityId: "item-3", undoJournalId: "undo-3" }),
    );
  const loop = await h.run();
  expect(h.writer).toHaveBeenCalledTimes(3);
  expect(loop.toolCallRecords.map((r) => r.undoId)).toEqual([
    "undo-1",
    "undo-3",
  ]);
});

it("sends started and finished with the provider ID for each read after a write", async () => {
  const calls: Call[] = [
    writes[0]!,
    { id, name: read, input: {} },
    { id, name: read, input: {} },
  ];
  const h = fixture(calls);
  const loop = await h.run();
  expect(h.writer).toHaveBeenCalledOnce();
  expect(h.reader).toHaveBeenCalledTimes(2);
  expect(h.writer).toHaveBeenCalledBefore(h.reader);
  const progress = ui.progress.mock.calls.map(([, , payload]) => payload.event);
  expect(progress.filter((event) => event.kind === "tool")).toMatchObject(
    ["started", "finished", "started", "finished"].map((phase) => ({
      phase,
      toolName: read,
      toolCallId: id,
    })),
  );
  expect(loop.toolCallRecords.map((r) => r.name)).toEqual([write, read, read]);
  expectHistory(h.sends, calls, [receipts[0], [], []]);
});

it.each(["ask_user", "apply_ai_tree_plan"] as const)(
  "%s: the renderer responds to separate UUIDs with the same provider ID",
  async (name) => {
    const { registerMastraAgentTurnResponder } = await vi.importActual<{
      registerMastraAgentTurnResponder(
        turnId: string,
        check: () => void,
        context: object,
      ): Promise<() => void>;
    }>("../../src/application/chat/mastraAgentTurnResponder");
    const ask = name === "ask_user";
    const calls: Call[] = [1, 2].map((i) => ({
      id,
      name,
      input: ask
        ? {
            questions: [
              { question: `Q${i}`, kind: "single", options: ["A", "B"] },
            ],
          }
        : { kind: "scaffold", ops: [{ op: "create" }] },
    }));
    const outputs = [1, 2].map((i) =>
      ask
        ? { answer: `A${i}` }
        : {
            createdIds: [`item-${i}`],
            movedIds: [],
            renamedIds: [],
            undoId: `undo-${i}`,
          },
    );
    const h = fixture(calls);
    ui.listen.mockImplementation(async (receive) => {
      h.sendQuestion.mockImplementation((_, question) => {
        receive(question);
        return true;
      });
      return () => {};
    });
    for (const content of outputs)
      ui.execute.mockResolvedValueOnce({
        content,
        summary: "ok",
        tokensUsed: 1,
      });
    const refused: unknown[] = [];
    const answers: MastraAgentTurnAnswerRequest[] = [];
    ui.answer.mockImplementation(
      async (answer: MastraAgentTurnAnswerRequest) => {
        if (answers.length) {
          refused.push(await h.owner.answer(h.context, answers[0]!));
          refused.push(
            await h.owner.answer(
              {
                ...h.context,
                win: Object.assign(new EventEmitter(), {
                  ...h.context.win,
                  id: 71,
                }),
              },
              answer,
            ),
          );
        }
        answers.push(answer);
        return h.owner.answer(h.context, answer);
      },
    );
    const unregister = await registerMastraAgentTurnResponder(
      turnId,
      () => {},
      {},
    );
    try {
      const loop = await h.run();
      const questions = h.sendQuestion.mock.calls.map(
        ([, question]) => question,
      );
      expect(new Set(questions.map((q) => q.requestId)).size).toBe(2);
      expect(refused).toEqual(
        Array(2).fill({ status: "refused", reason: "no-pending" }),
      );
      expect(ui.execute).toHaveBeenCalledTimes(2);
      for (const [i, question] of questions.entries()) {
        expect(question).toMatchObject({
          toolCallId: id,
          toolName: name,
          args: calls[i]!.input,
        });
        if (!ask) {
          expect(question.authorization?.executionId).toBe(
            h.sends[i]!.auditContext.executionId,
          );
          expect(ui.execute.mock.calls[i]![3]?.executionId).toBe(
            question.authorization?.executionId,
          );
        }
        expect(ui.execute.mock.calls[i]!.slice(0, 3)).toEqual([
          name,
          id,
          question.args,
        ]);
        expect(answers[i]).toMatchObject({
          requestId: question.requestId,
          result: { toolCallId: id, name, content: outputs[i] },
        });
      }
      expect(loop.toolCallRecords).toHaveLength(2);
      if (!ask)
        expect(loop.toolCallRecords.map((r) => r.undoId)).toEqual([
          "undo-1",
          "undo-2",
        ]);
      expectHistory(h.sends, calls, outputs);
    } finally {
      unregister();
    }
  },
);
