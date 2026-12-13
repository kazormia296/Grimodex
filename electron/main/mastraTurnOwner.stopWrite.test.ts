import { EventEmitter } from "node:events";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import {
  MASTRA_AGENT_TURN_TOTAL_TEXT_UTF16_MAX,
  parseMastraAgentTurnStartResult,
  type MastraAgentTurnQuestionPayload,
} from "../shared/mastraAgentTurnWire.js";
import { createPerCodePointTokenizer } from "../shared/mastraRead/tokenizer.testSupport.js";
import { deferred } from "../test-fixtures/deferred.js";
import {
  agentAuthorityRequestId,
  consumeAndBindAgentAuthorityCapability,
  issueAgentAuthorityCapabilitiesForSender,
} from "./ipc.js";
import {
  loadMastraForTest,
  type NetworkGuard,
} from "./mastra/agentModel.testSupport.js";
import { createMastraTurnOwner } from "./mastraTurnOwner.js";

vi.mock("./events.js", async (original) => ({
  ...(await original<typeof import("./events.js")>()),
  sendMainEventToWindow: () => true,
}));

let guard: NetworkGuard;
beforeAll(async () => {
  ({ guard } = await loadMastraForTest());
}, 30_000);
afterAll(() => {
  guard.restore();
  expect(guard.external()).toEqual([]);
});

const turnId = "00000000-0000-4000-8000-00000000000a";
const projectId = "test-project";
const writes = [1, 2].map((i) => ({
  id: `write-${i}`,
  name: "create_foreshadow" as const,
  input: { title: `test-${i}` },
}));
const records = writes.map(({ id, name, input }, i) => {
  const content = {
    entityId: id,
    undoJournalId: i === 0 ? "undo-first" : "undo-second",
  };
  return {
    name,
    params: input,
    content,
    undoId: content.undoJournalId,
    resultSummary: `${name} completed`,
    tokensUsed: JSON.stringify(content).length,
  };
});
const treeRow = { tempId: "tmp:s", nodeType: "scene", title: "test" };
const tree = {
  id: "tree-1",
  name: "apply_ai_tree_plan" as const,
  input: {
    kind: "scaffold",
    ops: [{ op: "create", ...treeRow, parentRef: null }],
  },
};

const body = {
  id: "body-1",
  name: "propose_scene_body",
  input: { sceneId: "scene", text: "test", mode: "append" },
} as const;
const staged = { stagingId: "stage-1", sceneId: "scene", status: "proposed" };
const command = {
  id: "command-1",
  name: "run_app_command",
  input: { command: "focusScenes" },
} as const;
const setting = {
  id: "setting-1",
  name: "propose_setting_change",
  input: { key: "editor.fontSize", value: "16" },
} as const;
const help = {
  id: "help-1",
  name: "get_app_help",
  input: { id: "topic:layout.presets" },
} as const;
type UiCall =
  | typeof tree
  | typeof body
  | typeof command
  | typeof setting
  | typeof help;

function fixture(
  calls: ((typeof writes)[number] | UiCall)[] = writes,
  secondText = "",
) {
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
  let sends = 0;
  let written = 0;
  const writer = vi.fn(async () => JSON.stringify(records[written++]!.content));
  const delivery = deferred<MastraAgentTurnQuestionPayload>();
  const sendWriteCompleted = vi.fn(() => true);
  const backend = {
    aiAuditAppendBatch: async () => "{}",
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
    sendAgentMessage: async () => {
      const call = calls[sends++];
      return JSON.stringify(
        call
          ? {
              blocks: [
                ...(sends === 2 && secondText
                  ? [{ type: "text", content: secondText }]
                  : []),
                { type: "tool_use", ...call },
              ],
              stopReason: "tool_use",
            }
          : {
              blocks: [{ type: "text", content: "done" }],
              stopReason: "end_turn",
            },
      );
    },
    agentForeshadowCreate: writer,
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
    bindWriteCapability: consumeAndBindAgentAuthorityCapability,
    sendWriteCompleted,
    sendQuestion: (_, question) => {
      delivery.resolve(question);
      return true;
    },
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
    return result.loopResult;
  }
  function stop() {
    const result = owner.cancel(context, { turnId });
    return result.status === "ok" && result.found;
  }
  return {
    run,
    stop,
    owner,
    context,
    writer,
    question: delivery.promise,
    sendWriteCompleted,
    sends: () => sends,
  };
}

async function stopDuringWrite(
  h: ReturnType<typeof fixture>,
  n: number,
  outcome: "success" | "failure" | "missing",
) {
  const entered = deferred<void>();
  const pending = deferred<string>();
  if (n === 2)
    h.writer.mockResolvedValueOnce(JSON.stringify(records[0]!.content));
  h.writer.mockImplementationOnce(() => {
    entered.resolve();
    return pending.promise;
  });
  const started = h.run();
  await entered.promise;
  expect(h.stop()).toBe(true);
  if (outcome === "failure") pending.reject(new Error("write failed"));
  else if (outcome === "missing") pending.resolve("null");
  else pending.resolve(JSON.stringify(records[n - 1]!.content));
  const loop = await started;
  expect(h.sends()).toBe(n);
  expect(h.writer).toHaveBeenCalledTimes(n);
  expect(h.sendWriteCompleted).toHaveBeenCalledTimes(
    outcome === "success" ? n : n - 1,
  );
  expect(loop.stoppedReason).toBe("aborted");
  return loop;
}

it.each([
  ["S1", 2, "success"],
  ["S2", 2, "failure"],
  ["S2", 2, "missing"],
  ["S3", 1, "success"],
] as const)("%s: Stop during Native write %i (%s)", async (_, n, outcome) => {
  const loop = await stopDuringWrite(fixture(), n, outcome);
  const expected = records.slice(0, outcome === "success" ? n : n - 1);
  expect(loop.toolCallRecords).toEqual(expected);
  expect(loop.usage.totalTokens).toBe(
    expected.reduce((sum, r) => sum + r.tokensUsed, 0),
  );
});

const nearLimit = "x".repeat(MASTRA_AGENT_TURN_TOTAL_TEXT_UTF16_MAX - 1500);

it("W1: Stop drops an overflowing write but charges both writes", async () => {
  const h = fixture(
    [writes[0]!, { ...writes[1]!, input: { title: "x".repeat(2048) } }],
    nearLimit,
  );
  const loop = await stopDuringWrite(h, 2, "success");
  expect(loop.finalText.length).toBe(nearLimit.length);
  expect(loop.toolCallRecords).toEqual([records[0]]);
  expect(loop.usage.totalTokens).toBe(
    records[0]!.tokensUsed + records[1]!.tokensUsed,
  );
});

it("W2: Stop drops an overflowing UI result but charges both calls", async () => {
  const h = fixture([writes[0]!, command], nearLimit);
  const started = h.run();
  const { requestId, toolCallId } = await h.question;
  const answer = await h.owner.answer(h.context, {
    requestId,
    result: {
      toolCallId,
      name: command.name,
      content: { test: true },
      summary: "x".repeat(2048),
      undoId: "undo-layout",
      tokensUsed: 7,
    },
  });
  expect(answer.status).toBe("accepted");
  expect(h.stop()).toBe(true);
  const loop = await started;
  expect(loop.stoppedReason).toBe("aborted");
  expect(loop.finalText.length).toBe(nearLimit.length);
  expect(loop.toolCallRecords).toEqual([records[0]]);
  expect(loop.usage.totalTokens).toBe(records[0]!.tokensUsed + 7);
});

it("W3: Stop cannot rescue a tree write without an undo ID as a UI proposal", async () => {
  const h = fixture([tree]);
  const started = h.run();
  const { requestId, toolCallId } = await h.question;
  const answer = await h.owner.answer(h.context, {
    requestId,
    result: {
      toolCallId,
      name: tree.name,
      content: { createdIds: ["s"] },
      summary: "invalid tree result",
      settingProposal: { id: "proposal-1", ...setting.input },
      tokensUsed: 7,
    },
  });
  expect(answer.status).toBe("accepted");
  expect(h.stop()).toBe(true);
  const loop = await started;
  expect(loop.stoppedReason).toBe("aborted");
  expect(loop.toolCallRecords).toEqual([]);
  expect(loop.usage.totalTokens).toBe(0);
});

it("W4: Stop keeps both writes when the next response reuses the ID", async () => {
  const h = fixture([writes[0]!, { ...writes[1]!, id: writes[0]!.id }]);
  const loop = await stopDuringWrite(h, 2, "success");
  expect(loop.toolCallRecords).toEqual(records);
  expect(loop.usage.totalTokens).toBe(
    records[0]!.tokensUsed + records[1]!.tokensUsed,
  );
});

it.each([
  ["X1", null, { error: "" }, false],
  ["X2", staged, { error: "" }, false],
  ["X3", null, {}, false],
  ["X4", staged, {}, true],
] as const)(
  "%s: Stop after accepting a scene body proposal result",
  async (_, content, fields, keep) => {
    const h = fixture([body]);
    const started = h.run();
    const { requestId, toolCallId } = await h.question;
    const answer = await h.owner.answer(h.context, {
      requestId,
      result: {
        toolCallId,
        name: body.name,
        content,
        summary: "staged",
        tokensUsed: 7,
        ...fields,
      },
    });
    expect(answer.status).toBe("accepted");
    expect(h.stop()).toBe(true);
    const loop = await started;
    expect(loop.stoppedReason).toBe("aborted");
    expect.soft(loop.toolCallRecords).toEqual(
      keep
        ? [
            {
              name: body.name,
              params: body.input,
              content: staged,
              resultSummary: "staged",
              tokensUsed: 7,
            },
          ]
        : [],
    );
    expect(loop.usage.totalTokens).toBe(keep ? 7 : 0);
  },
);

it.each(["before", "after", "none"])(
  "S4/U5: renderer write result (Stop: %s)",
  async (when) => {
    const h = fixture([tree]);
    const started = h.run();
    const question = await h.question;
    const { toolCallId, authorization } = question;
    const { executionId, chatMessageId, mainOwnedProvenanceId, capability } =
      authorization!;
    const requestId = agentAuthorityRequestId({
      toolName: tree.name,
      projectId,
      executionId,
      toolCallId,
    });
    const bound = await consumeAndBindAgentAuthorityCapability(
      "ai_tree_plan_apply",
      {
        ...question.args,
        projectId,
        requestId,
        origin: "ai-apply",
        toolCallId,
        executionId,
        chatMessageId,
        mainOwnedProvenanceId,
        agentAuthorityCapability: capability,
        creates: [{ ...treeRow, id: "s", parentId: null, sortOrder: "a0" }],
        updates: [],
      },
      h.context.sender.id,
    );
    expect(bound).not.toBeNull();
    const undoId = "undo-tree";
    const content = { createdIds: ["s"], movedIds: [], renamedIds: [], undoId };
    const result = {
      toolCallId,
      name: tree.name,
      content,
      undoId,
      summary: "applied",
      tokensUsed: 4,
    };
    if (when === "before") expect(h.stop()).toBe(true);
    else if (when === "after")
      h.sendWriteCompleted.mockImplementationOnce(h.stop);
    const answer = await h.owner.answer(h.context, {
      requestId: question.requestId,
      result,
    });
    const completed = when !== "before";
    expect(answer.status).toBe(completed ? "accepted" : "refused");
    const loop = await started;
    expect(h.sends()).toBe(when === "none" ? 2 : 1);
    expect(h.sendWriteCompleted).toHaveBeenCalledTimes(completed ? 1 : 0);
    expect(loop.stoppedReason).toBe(when === "none" ? "completed" : "aborted");
    expect(loop.toolCallRecords).toEqual(
      completed
        ? [
            {
              name: tree.name,
              params: tree.input,
              content,
              undoId,
              resultSummary: result.summary,
              tokensUsed: result.tokensUsed,
            },
          ]
        : [],
    );
    expect(loop.usage.totalTokens).toBe(completed ? result.tokensUsed : 0);
  },
);

it.each([
  ["U1", command, { undoId: "undo-layout" }, true],
  [
    "U2",
    setting,
    { settingProposal: { id: "proposal-1", ...setting.input, reason: "test" } },
    true,
  ],
  ["U3", help, {}, false],
  ["U4", command, { undoId: "undo-failed", error: "failed" }, false],
] as const)(
  "%s: Stop after accepting the UI result",
  async (_, call, fields, keep) => {
    async function run(stop: boolean) {
      const h = fixture([call]);
      const started = h.run();
      const { requestId, toolCallId } = await h.question;
      const answer = await h.owner.answer(h.context, {
        requestId,
        result: {
          toolCallId,
          name: call.name,
          content: { test: true },
          summary: "UI result",
          tokensUsed: 7,
          ...fields,
        },
      });
      expect(answer.status).toBe("accepted");
      if (stop) expect(h.stop()).toBe(true);
      const loop = await started;
      expect(h.sends()).toBe(stop ? 1 : 2);
      expect(loop.stoppedReason).toBe(stop ? "aborted" : "completed");
      return loop;
    }
    const stopped = await run(true);
    if (!keep) {
      expect(stopped.toolCallRecords).toEqual([]);
      expect(stopped.usage.totalTokens).toBe(0);
      return;
    }
    const normal = await run(false);
    expect(normal.toolCallRecords).toEqual([
      {
        name: call.name,
        params: call.input,
        resultSummary: "UI result",
        tokensUsed: 7,
        ...fields,
      },
    ]);
    expect(normal.usage.totalTokens).toBe(7);
    expect(stopped.toolCallRecords).toEqual(normal.toolCallRecords);
    expect(stopped.usage.totalTokens).toBe(normal.usage.totalTokens);
  },
);

it("S5: records and charges each successful write once without Stop", async () => {
  const h = fixture();
  const loop = await h.run();
  expect(h.sends()).toBe(3);
  expect(h.writer).toHaveBeenCalledTimes(2);
  expect(loop.stoppedReason).toBe("completed");
  expect(loop.toolCallRecords).toEqual(records);
  expect(loop.usage.totalTokens).toBe(
    records.reduce((sum, r) => sum + r.tokensUsed, 0),
  );
});
