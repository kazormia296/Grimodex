import { expect, it, vi } from "vitest";
import {
  AGENT_READ_FAILURE_MESSAGE,
  TOOL_INPUT_NOT_OBJECT_MESSAGE,
} from "../shared/agentToolFailure.js";
import { M4_READ_TOOL_NAMES } from "../shared/agentReadToolDefinitions.js";
import type { AiAuditEventInput } from "../shared/aiAuditEvents.js";
import type {
  MastraAgentTurnProgressPayload,
  MastraAgentTurnQuestionPayload,
} from "../shared/mastraAgentTurnWire.js";
import { RESEARCH_UI_TOOL_NAMES } from "../shared/researchToolDefinitions.js";
import { deferred } from "../test-fixtures/deferred.js";
import type { AgentWireArgs } from "./mastra/agentWire.js";
import { MemoryRuntimeOwner } from "./mastra/memoryRuntimeOwner.js";
import type {
  MemoryStepFill,
  MemoryStepRead,
  NativeMemoryBackend,
} from "./mastra/napiMemoryBackend.js";
import { approvalFixture } from "./mastraApproval.testSupport.js";
import {
  fixture,
  projectId,
  sentEvents,
  writes,
} from "./mastraTurnOwner.stopWrite.testSupport.js";
import type { MastraTurnOwnerOptions } from "./mastraTurnOwner.js";

const research = (id = "research", task: unknown = "lookup") => ({
  id,
  name: "run_research" as const,
  input: { task },
});
const read = { id: "read", name: "get_codex_entry", input: { id: "entry" } };
const ui = { id: "a".repeat(200), name: "get_ui_state" as const, input: {} };
const childPath = "agent_research_subagent";
const sample = {
  inputTokens: 11,
  outputTokens: 2,
  cost: 0.5,
  cacheReadTokens: 3,
  cacheWriteTokens: 4,
};
const response = (text: string) =>
  JSON.stringify({
    ...sample,
    stopReason: "end_turn",
    blocks: [{ type: "text", content: text }],
  });
const calls = (...tools: { id: string; name: string; input: unknown }[]) =>
  JSON.stringify({
    ...sample,
    stopReason: "tool_use",
    blocks: tools.map((call) => ({ type: "tool_use", ...call })),
  });
const row = (...rows: object[]) =>
  JSON.stringify({ __grimodexDbResultKind: "read", rows });

function harness(
  replies: (string | Promise<string> | (() => string))[],
  tools: Parameters<typeof fixture>[0] = [research()],
  options: Parameters<typeof fixture>[2] = {},
) {
  const log = vi.fn();
  const events = sentEvents.mockClear();
  const h = fixture(
    tools,
    "",
    {
      log,
      loadReadBindings: () => import("./mastraTurnReadBindings.js"),
      ...options,
    },
    {
      authorMemorySettingsGet: async () =>
        JSON.stringify({
          semanticRecall: true,
          workingMemory: false,
          observationalMemory: false,
          memoryModel: "",
        }),
    },
  );
  const sent: AgentWireArgs[] = [];
  const rows: AiAuditEventInput[] = [];
  vi.spyOn(h.backend, "aiAuditAppendBatch").mockImplementation(
    async (_path, _project, events) => {
      rows.push(...(events as AiAuditEventInput[]));
      return "{}";
    },
  );
  const abort = vi.spyOn(h.backend, "abortChatStream");
  vi.spyOn(h.backend, "sendAgentMessage").mockImplementation(async (args) => {
    sent.push(args as AgentWireArgs);
    const next = replies.shift();
    if (next === undefined) throw new Error("unexpected send");
    return typeof next === "function" ? next() : next;
  });
  const db = vi
    .spyOn(h.backend, "dbExecute")
    .mockImplementation(async (sql) => {
      if (sql.includes("ai_policy")) return h.policyRow(true);
      if (sql.includes("phase_resolution_mode"))
        return row({ phase_resolution_mode: "reading" });
      if (
        sql.includes("codex_entries") &&
        !sql.includes("codex_detail") &&
        !/where .*parent_id/i.test(sql)
      ) {
        // 読み取りの行は SQL の select の列順に並ぶ（Drizzle は位置で読む）。偽の行も同じ順に組む。
        const fields: Record<string, unknown> = {
          id: "entry",
          name: "Example",
          type: "character",
          context_mode: "mentioned",
          summary: "child-visible",
          version: 7,
          project_id: projectId,
        };
        const columns = [
          ...(/^select (.*?) from /s.exec(sql)?.[1] ?? "").matchAll(
            /"([a-z_]+)"/g,
          ),
        ].map((match) => match[1]!);
        return row(
          Object.fromEntries(
            columns.map((column) => [column, fields[column] ?? null]),
          ),
        );
      }
      return row();
    });
  const progress = () =>
    events.mock.calls
      .map(([, , value]) => (value as MastraAgentTurnProgressPayload).event)
      .filter((event) => event?.kind === "research");
  const finished = () => progress().filter(({ phase }) => phase === "finished");
  const terminals = () =>
    rows.filter(({ eventType }) =>
      /^execution\.(succeeded|failed|cancelled)$/.test(eventType),
    );
  return { ...h, db, log, abort, sent, rows, progress, finished, terminals };
}

it("子の監査を親から順に結び、Web 検索・使用量・道具の回数を親から分ける", async () => {
  const h = harness([
    calls(research()),
    calls(read),
    calls(read),
    response("found"),
    response("done"),
  ]);
  const webSearch = { enabled: true };
  const result = await h.start({ webSearch }, { fullyInjectedIds: ["entry"] });
  const text = JSON.stringify({ findings: "found", toolCalls: 2 });
  expect(result).toMatchObject({
    status: "completed",
    loopResult: {
      finalText: "done",
      usage: { tokensIn: 22, tokensOut: 4, cost: 1, totalTokens: text.length },
      toolCallRecords: [
        {
          name: "run_research",
          resultSummary: "Research sub-agent completed (2 read calls)",
          tokensUsed: text.length,
        },
      ],
    },
  });
  const ids = h.sent.map(({ auditContext }) => auditContext.executionId);
  expect(new Set(ids).size).toBe(5);
  expect(h.terminals().map(({ executionId }) => executionId)).toEqual(ids);
  expect(h.sent.map(({ webSearch }) => webSearch)).toEqual([
    webSearch,
    null,
    null,
    null,
    webSearch,
  ]);
  for (const [i, args] of h.sent.entries()) {
    const child = i > 0 && i < 4;
    expect(args).not.toHaveProperty("callerIdentity");
    expect(args.tools).toHaveLength(child ? 24 : 1);
    expect(args.auditContext.parentExecutionId).toBe(child ? ids[i - 1] : null);
    for (const event of h.rows.filter((row) => row.executionId === ids[i])) {
      expect(event.parentExecutionId).toBe(child ? ids[i - 1] : null);
      expect(event.pathId === childPath).toBe(child);
      expect(event.operationId).toBe(h.sent[0]!.auditContext.operationId);
    }
  }
  expect(h.sent[1]!.messages).toEqual([
    { role: "system", content: "read only" },
    { role: "user", content: "lookup" },
  ]);
  expect(h.sent[2]!.messages.at(-1)?.content).toContain("child-visible");
  expect(h.sent[4]!.messages.at(-1)?.content).toBe(text);
  expect(h.progress()).toMatchObject([
    { phase: "started", totalCalls: 0, maxCalls: 5 },
    { phase: "tool", toolName: read.name, totalCalls: 1 },
    { phase: "tool", toolName: read.name, totalCalls: 2 },
    {
      phase: "finished",
      totalCalls: 2,
      usage: {
        tokensIn: 33,
        tokensOut: 6,
        cost: 1.5,
        cacheReadTokens: 9,
        cacheWriteTokens: 12,
        requestCount: 3,
      },
    },
  ]);
  expect(JSON.stringify(h.progress())).not.toMatch(
    /found|lookup|child-visible/,
  );
  expect(h.owner.slotsInUse()).toBe(0);
});

it("親と調べ役の読みの控え・結果上限は独立し、子も応答ごとに控えを消す", async () => {
  const caps: number[] = [];
  const clears: number[] = [];
  const h = harness(
    [
      calls(research()),
      calls(read),
      calls(read),
      response("found"),
      response("done"),
    ],
    [research(), { ...read, name: "get_codex_entry" }],
    {
      loadReadBindings: async () => {
        const module = await import("./mastraTurnReadBindings.js");
        return {
          ...module,
          async createTurnReadBindings(input) {
            const index = caps.length;
            caps.push(input.resultTokenCap);
            const reads = await module.createTurnReadBindings(input);
            return {
              ...reads,
              clear: () => {
                clears.push(index);
                reads.clear();
              },
            };
          },
        };
      },
    },
  );
  expect((await h.run()).finalText).toBe("done");
  expect(caps).toEqual([2500, 1250]);
  expect(clears).toEqual([0, 1, 1]);
});

it("子の送信だけを一度止め、停止後に届いた応答の使用量を一度だけ渡す", async () => {
  const held = deferred<string>();
  const h = harness([calls(research()), held.promise]);
  const result = h.run();
  await Promise.race([
    result,
    vi.waitFor(() => expect(h.sent).toHaveLength(2)),
  ]);
  expect(h.stop()).toBe(true);
  h.stop();
  expect(h.abort).toHaveBeenCalledExactlyOnceWith(
    h.sent[1]!.auditContext.executionId,
  );
  held.resolve(calls(read));
  expect(await result).toMatchObject({
    stoppedReason: "aborted",
    toolCallRecords: [],
  });
  expect(h.sent).toHaveLength(2);
  expect(h.finished()).toMatchObject([
    { usage: { requestCount: 1, tokensIn: 11 } },
  ]);
  expect(h.terminals()).toHaveLength(2);
});

it.each(["DB", "画面"])(
  "子が %s の読みを待つ間の停止で次の送信をしない",
  async (kind) => {
    const held = deferred<string>();
    const h = harness([calls(research()), calls(kind === "DB" ? read : ui)]);
    const db = h.db.getMockImplementation()!;
    let reading = false;
    h.db.mockImplementation(async (sql, ...rest) => {
      if (sql.includes("codex_entries")) {
        reading = true;
        return held.promise;
      }
      return db(sql, ...rest);
    });
    const result = h.run();
    if (kind === "DB")
      await Promise.race([
        result,
        vi.waitFor(() => expect(reading).toBe(true)),
      ]);
    else
      expect(await Promise.race([h.question, result])).toMatchObject({
        toolName: ui.name,
      });
    expect(h.stop()).toBe(true);
    held.resolve(row());
    expect((await result).stoppedReason).toBe("aborted");
    expect(h.abort).not.toHaveBeenCalled();
    expect(h.sent).toHaveLength(2);
    expect(h.finished()).toMatchObject([{ usage: { requestCount: 1 } }]);
  },
);

it.each(["sender-gone", "restricted", "workspace-switch"])(
  "%s で親子の監査を閉じ、遅れた応答では終端を増やさない",
  async (cause) => {
    const held = deferred<string>();
    const h = harness([calls(research()), held.promise]);
    const result = h.start().catch((error: Error) => error.message);
    await vi.waitFor(() => expect(h.sent).toHaveLength(2));
    if (cause === "sender-gone") h.context.sender.emit("destroyed");
    else if (cause === "restricted")
      await h.owner.quiesceForProfileEgress({
        abortNativeInFlight: () => true,
      });
    else await h.owner.quiesceForWorkspaceSwitch();
    expect(await result).toContain(cause);
    await vi.waitFor(() => expect(h.terminals()).toHaveLength(2));
    expect(h.terminals()).toMatchObject(
      h.sent.map(({ auditContext }, i) => ({
        executionId: auditContext.executionId,
        eventType: i ? "execution.failed" : "execution.succeeded",
      })),
    );
    expect(h.owner.slotsInUse()).toBe(1);
    held.resolve(response("late"));
    await vi.waitFor(() => expect(h.owner.slotsInUse()).toBe(0));
    expect(h.sent).toHaveLength(2);
    expect(h.terminals()).toHaveLength(2);
  },
);

it("調べ役の最初の送信後に方針が変わると次の送信を始めない", async () => {
  const h = harness([calls(research()), calls(read)]);
  const db = h.db.getMockImplementation()!;
  h.db.mockImplementation(async (sql, ...rest) =>
    sql.includes("ai_policy") && h.sent.length === 2
      ? row({ ai_policy: '{"preset":"off"}' })
      : db(sql, ...rest),
  );
  expect((await h.run()).stoppedReason).toBe("aborted");
  expect(h.sent).toHaveLength(2);
  expect(h.terminals()).toHaveLength(2);
});

it("子は書込み・質問・再帰を実行せず、それぞれを断って続ける", async () => {
  const { approval } = approvalFixture(false);
  const sendQuestion = vi.fn(() => false);
  const forbidden = [
    writes[0]!,
    {
      id: "delete",
      name: "delete_event" as const,
      input: { eventId: "event" },
    },
    { id: "ask", name: "ask_user" as const, input: { question: "select" } },
    research("child"),
  ];
  const h = harness(
    [
      calls(research()),
      calls(...forbidden),
      response("found"),
      response("done"),
    ],
    [research(), ...forbidden.slice(0, 3)],
    { approval, sendQuestion },
  );
  expect((await h.run()).finalText).toBe("done");
  expect(h.sent).toHaveLength(4);
  expect(
    h.sent[2]!.messages.filter(({ role }) => role === "tool_result"),
  ).toMatchObject(
    forbidden.map(({ id }) => ({ toolUseId: id, isError: true })),
  );
  expect(
    h.issueWriteCapabilities.mock.calls.filter(
      ([, args]) => args.auditContext.pathId === childPath,
    ),
  ).toEqual([]);
  expect(h.bindWriteCapability).not.toHaveBeenCalled();
  expect(h.writer).not.toHaveBeenCalled();
  expect(approval.recorder.openApproval).not.toHaveBeenCalled();
  expect(sendQuestion).not.toHaveBeenCalled();
  expect(h.finished()).toHaveLength(1);
});

it("子の object でない引数は値を残さずその読みだけを断る", async () => {
  const h = harness([
    calls(research()),
    calls({ ...read, input: "discarded-value" }),
    response("found"),
    response("done"),
  ]);
  const result = await h.run();
  expect(h.sent[2]!.messages.at(-1)).toMatchObject({
    isError: true,
    content: `Error: ${TOOL_INPUT_NOT_OBJECT_MESSAGE}`,
  });
  expect(JSON.stringify([h.rows, result, h.progress(), h.sent])).not.toContain(
    "discarded-value",
  );
  expect(h.finished()).toMatchObject([{ totalCalls: 1 }]);
});

it("空と非文字列の task を数えず同じ応答の調べ役も直列に実行し、五回目を断る", async () => {
  const held = deferred<string>();
  const tasks = ["  ", 2, "a", "b", "c", "d", "e"].map((task, i) =>
    research(`task-${i}`, task),
  );
  const h = harness([
    calls(...tasks),
    held.promise,
    response("b"),
    response("c"),
    response("d"),
    response("done"),
  ]);
  const result = h.run();
  await Promise.race([
    result,
    vi.waitFor(() => expect(h.sent).toHaveLength(2)),
  ]);
  held.resolve(response("a"));
  const invalid = "run_research requires a non-empty 'task'.";
  expect(
    (await result).toolCallRecords.map(({ resultSummary }) => resultSummary),
  ).toEqual([
    invalid,
    invalid,
    ...Array(4).fill("Research sub-agent completed (0 read calls)"),
    "Research sub-agent limit reached (4 per turn). Summarize with the information you already have.",
  ]);
  expect(
    h.sent.slice(1, -1).map(({ messages }) => messages.at(-1)?.content),
  ).toEqual(["a", "b", "c", "d"]);
  expect(h.progress().map(({ phase }) => phase)).toEqual(
    Array(4).fill(["started", "finished"]).flat(),
  );
});

it("調べ役が失敗しても届いた分を集計し、親と画面とログに元の失敗の文を出さない", async () => {
  const h = harness([
    calls(research()),
    calls(read),
    () => {
      throw new Error("provider-private");
    },
    response("done"),
  ]);
  const result = await h.run();
  expect(result.toolCallRecords[0]!.resultSummary).toBe(
    AGENT_READ_FAILURE_MESSAGE,
  );
  expect(h.sent[3]!.messages.at(-1)).toMatchObject({
    isError: true,
    content: `Error: ${AGENT_READ_FAILURE_MESSAGE}`,
  });
  expect(
    JSON.stringify([h.sent, result, h.progress(), h.log.mock.calls]),
  ).not.toContain("provider-private");
  expect(h.finished()).toMatchObject([
    { usage: { requestCount: 1, tokensIn: 11 } },
  ]);
  expect(h.terminals()).toHaveLength(4);
});

it("画面の読みは親や別の調べ役と同じ呼出 ID でも別々に答えられる", async () => {
  let next = deferred<MastraAgentTurnQuestionPayload>();
  const h = harness(
    [
      calls(ui, research(), research("another")),
      calls(ui),
      response("a"),
      calls(ui),
      response("b"),
      response("done"),
    ],
    [ui, research()],
    {
      sendQuestion: (_, question) => {
        next.resolve(question);
        return true;
      },
    },
  );
  const result = h.run();
  const ids = new Set<string>();
  for (let i = 0; i < 3; i++) {
    const question = await Promise.race([next.promise, result]);
    if (!("requestId" in question)) throw new Error("missing question");
    expect(question.toolCallId).toMatch(/^[A-Za-z0-9_.:-]{1,200}$/);
    ids.add(question.toolCallId);
    next = deferred<MastraAgentTurnQuestionPayload>();
    await h.owner.answer(h.context, {
      requestId: question.requestId,
      result: {
        name: question.toolName,
        toolCallId: question.toolCallId,
        content: {},
        summary: "answer",
        tokensUsed: 1,
      },
    });
  }
  expect(ids.size).toBe(3);
  expect((await result).finalText).toBe("done");
});

function memory() {
  const receipt = async ({ runId, stepNumber }: MemoryStepRead) =>
    JSON.stringify({ runId, stepNumber, sdkMessageId: "message" });
  const fill = vi.fn((input: MemoryStepFill) => receipt(input));
  const memoryOwner = new MemoryRuntimeOwner({
    memoryResourceRead: async () => '{"id":"resource"}',
    memoryThreadRead: async () => '{"id":"chat","resourceId":"resource"}',
    memoryMessageRead: async () =>
      '{"messages":[],"page":0,"perPage":10,"hasMore":false,"total":0}',
    memoryMessageWrite: async ({ messages }: { messages: unknown[] }) =>
      JSON.stringify({ messages }),
    memoryStepOpen: receipt,
    memoryStepClose: receipt,
    memoryStepFill: fill,
  } as unknown as NativeMemoryBackend);
  return { memoryOwner, fill };
}

it.each([true, false])(
  "記憶の段には子の読みの版がすべて分かる時だけ和集合を残し、後続の書込みを許す（版あり: %s）",
  async (known) => {
    const { memoryOwner, fill } = memory();
    const h = harness(
      [
        calls(research()),
        calls(read, { ...read, id: "other", input: { id: "other" } }),
        response("found"),
        calls(writes[0]!),
        response("done"),
      ],
      [research(), writes[0]!],
      {
        memoryOwner,
        memoryRunRecorder: { resolveMastraMemoryRun: () => "trusted" },
        loadReadBindings: async () => {
          const module = await import("./mastraTurnReadBindings.js");
          return {
            ...module,
            async createTurnReadBindings(input) {
              const reads = await module.createTurnReadBindings(input);
              return {
                ...reads,
                bindings: reads.bindings.map((binding) =>
                  binding.name !== read.name
                    ? binding
                    : {
                        ...binding,
                        async execute(args, context) {
                          const entryId = (args as { id: string }).id;
                          const entry = {
                            entryId,
                            entryVersion: 7,
                            released: false,
                            appliedPhases: [],
                          };
                          return {
                            text: entryId,
                            summary: "read",
                            tokensUsed: 1,
                            ...(context.includeSourceBasis &&
                              (known || entryId === "entry") && {
                                exposure: [entry],
                                sourceBasis: [
                                  {
                                    sourceKind: "codex_entry",
                                    sourceId: entryId,
                                    version: "7",
                                  },
                                ],
                              }),
                          };
                        },
                      },
                ),
              };
            },
          };
        },
      },
    );
    expect((await h.run()).finalText).toBe("done");
    const step = fill.mock.calls[0]![0];
    expect(step.toolCallId).toBe("research");
    expect(step).not.toHaveProperty("sourceBasis");
    if (known)
      expect(step.exposure).toMatchObject([
        { entryId: "entry", entryVersion: 7 },
        { entryId: "other", entryVersion: 7 },
      ]);
    else expect(step).not.toHaveProperty("exposure");
    expect(h.writer).toHaveBeenCalledTimes(known ? 1 : 0);
    // 版が分からない読みの後の書込みは、道具が使えないという固定の文で断る（書込みは呼ばれない）。
    const writeResult = h.sent
      .at(-1)!
      .messages.filter(({ role }) => role === "tool_result")
      .find(
        (result) => "toolUseId" in result && result.toolUseId === "write-1",
      );
    if (known) expect(writeResult).toMatchObject({ isError: false });
    else
      expect(writeResult).toMatchObject({
        content: "Error: Tool not available this turn: create_foreshadow",
        isError: true,
      });
  },
);

it("調べ役の送信が失敗した回は、同じ回の書込みを断り、内部の詳細を出さない", async () => {
  const { memoryOwner } = memory();
  const h = harness(
    [
      calls(research("research")),
      () => {
        throw new Error("provider-private");
      },
      calls(writes[0]!),
      response("done"),
    ],
    [research(), writes[0]!],
    {
      memoryOwner,
      memoryRunRecorder: { resolveMastraMemoryRun: () => "trusted" },
    },
  );
  expect((await h.run()).finalText).toBe("done");
  // 調べ役の失敗は子の内容の版を返せないので、以後の書込みはこの回では通さない。
  expect(h.writer).not.toHaveBeenCalled();
  const lastResults = h.sent
    .at(-1)!
    .messages.filter(({ role }) => role === "tool_result");
  expect(lastResults).toContainEqual(
    expect.objectContaining({
      toolUseId: "write-1",
      content: "Error: Tool not available this turn: create_foreshadow",
      isError: true,
    }),
  );
  expect(
    JSON.stringify([h.sent, h.progress(), h.log.mock.calls]),
  ).not.toContain("provider-private");
});

it.each([
  {
    case: "引数が不正",
    index: 0,
    summary: "run_research requires a non-empty 'task'.",
    tools: [research(), writes[0]!],
    replies: [calls(research("bad", "")), calls(writes[0]!), response("done")],
  },
  {
    case: "宣言していない道具",
    index: 0,
    summary: "Tool not available this turn: run_research",
    tools: [writes[0]!],
    replies: [
      calls(research("undeclared")),
      calls(writes[0]!),
      response("done"),
    ],
  },
  {
    case: "同じ返答の五回目",
    index: 4,
    summary:
      "Research sub-agent limit reached (4 per turn). Summarize with the information you already have.",
    tools: [research(), writes[0]!],
    replies: [
      calls(
        ...["a", "b", "c", "d", "e"].map((task, i) =>
          research(`task-${i}`, task),
        ),
      ),
      response("a"),
      response("b"),
      response("c"),
      response("d"),
      calls(writes[0]!),
      response("done"),
    ],
  },
])(
  "調べ役が子の始まる前に失敗した回（$case）は、同じ回の書込みを断る",
  async ({ tools, replies, index, summary }) => {
    const { memoryOwner } = memory();
    const h = harness(replies, tools, {
      memoryOwner,
      memoryRunRecorder: { resolveMastraMemoryRun: () => "trusted" },
    });
    const result = await h.run();
    expect(result.finalText).toBe("done");
    // どの理由で子の前に断られたかを、その呼出しの結果の文で確かめる。
    expect(result.toolCallRecords[index]!.resultSummary).toBe(summary);
    expect(h.writer).not.toHaveBeenCalled();
    const lastResults = h.sent
      .at(-1)!
      .messages.filter(({ role }) => role === "tool_result");
    expect(lastResults).toContainEqual(
      expect.objectContaining({
        toolUseId: "write-1",
        content: "Error: Tool not available this turn: create_foreshadow",
        isError: true,
      }),
    );
  },
);

it("版が分からない読みの後も二回目の調べ役は使え、書込みは 0 回のまま。子の道具は読みだけ", async () => {
  const { memoryOwner, fill } = memory();
  const h = harness(
    [
      calls(research("research")),
      calls(read, { ...read, id: "other", input: { id: "other" } }),
      response("found"),
      calls(research("research-2")),
      calls({ ...read, id: "read-2" }),
      response("found again"),
      calls(writes[0]!),
      response("done"),
    ],
    [research(), writes[0]!],
    {
      memoryOwner,
      memoryRunRecorder: { resolveMastraMemoryRun: () => "trusted" },
      loadReadBindings: async () => {
        const module = await import("./mastraTurnReadBindings.js");
        return {
          ...module,
          async createTurnReadBindings(input) {
            const reads = await module.createTurnReadBindings(input);
            return {
              ...reads,
              bindings: reads.bindings.map((binding) =>
                binding.name !== read.name
                  ? binding
                  : {
                      ...binding,
                      async execute(args, context) {
                        const entryId = (args as { id: string }).id;
                        return {
                          text: entryId,
                          summary: "read",
                          tokensUsed: 1,
                          ...(context.includeSourceBasis &&
                            entryId === "entry" && {
                              exposure: [
                                {
                                  entryId,
                                  entryVersion: 7,
                                  released: false,
                                  appliedPhases: [],
                                },
                              ],
                              sourceBasis: [
                                {
                                  sourceKind: "codex_entry",
                                  sourceId: entryId,
                                  version: "7",
                                },
                              ],
                            }),
                        };
                      },
                    },
              ),
            };
          },
        };
      },
    },
  );
  expect((await h.run()).finalText).toBe("done");
  // 一回目で版が分からなくなったので、この回の以後の書込みは止まる。読み取りだけの調べ役は、この回でも使える。
  expect(fill.mock.calls.map(([step]) => step.toolCallId)).toEqual(
    expect.arrayContaining(["research", "research-2"]),
  );
  expect(h.writer).not.toHaveBeenCalled();
  const lastResults = h.sent
    .at(-1)!
    .messages.filter(({ role }) => role === "tool_result");
  expect(lastResults).toContainEqual(
    expect.objectContaining({ toolUseId: "research-2", isError: false }),
  );
  expect(lastResults).toContainEqual(
    expect.objectContaining({
      toolUseId: "write-1",
      content: "Error: Tool not available this turn: create_foreshadow",
      isError: true,
    }),
  );
  // 子に渡す道具は、一回目も二回目も読みだけ（書込み・質問・調べ役は含まない）。
  const readNames = new Set<string>([
    ...M4_READ_TOOL_NAMES,
    ...RESEARCH_UI_TOOL_NAMES,
  ]);
  for (const sent of [h.sent[1]!, h.sent[4]!]) {
    const childTools = sent.tools.map(({ name }) => name);
    expect(childTools.length).toBeGreaterThan(0);
    expect(childTools.filter((name) => !readNames.has(name))).toEqual([]);
    expect(childTools).not.toContain("run_research");
  }
});

it("読み取り専用の回でも調べ役は使え、親にも子にも書込みを許さない", async () => {
  const recorder = {
    start: async () => ({ kind: "unrecorded", cause: "conversation_busy" }),
    resolveMastraMemoryRun: () => undefined,
    openInterruptedRun: () => ({
      isCurrent: () => true,
      isDriving: () => false,
      read: async () =>
        JSON.stringify({
          runId: "prior",
          version: 1,
          projectId,
          chatSessionId: "chat",
          ownedByCaller: true,
          status: "interrupted",
        }),
    }),
  };
  const h = harness(
    [
      calls(research()),
      calls(writes[0]!),
      response("found"),
      calls(writes[1]!),
      response("done"),
    ],
    [research(), writes[0]!],
    {
      memoryOwner: memory().memoryOwner,
      memoryRunRecorder: recorder,
      runRecording: {
        recordingState: "recording",
        legacyRunRecording: {
          enabled: true,
          recorder,
          lifecycle: { recorder },
        },
      } as unknown as MastraTurnOwnerOptions["runRecording"],
    },
  );
  expect((await h.run()).finalText).toBe("done");
  expect(h.sent).toHaveLength(5);
  for (const args of h.sent) {
    const names = args.tools.map(({ name }) => name);
    if (args.auditContext.pathId === childPath) expect(names).toHaveLength(24);
    else expect(names).toEqual(["run_research"]);
    expect(names).not.toContain(writes[0]!.name);
  }
  expect(h.writer).not.toHaveBeenCalled();
  expect(h.issueWriteCapabilities).not.toHaveBeenCalled();
});
