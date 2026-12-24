import { describe, expect, it } from "vitest";
import { judgeBatchResumeRecords } from "./agentRunBatchResumeRecords.js";
import type { AgentRunCheckpointV1 } from "./agentRunCheckpoint.js";

const codexResult = {
  toolUseId: "read",
  content: "結果",
  summary: "1 件",
  isError: false,
  tokensUsed: 0,
};
const read = {
  executionId: "read-response",
  text: "",
  thinkingBlocks: [],
  toolUseIds: ["read"],
  results: [{ ...codexResult, exposure: [] }],
};
const question = {
  executionId: "question-response",
  text: "",
  thinkingBlocks: [],
  toolUseIds: ["question"],
  results: [{ ...codexResult, toolUseId: "question" }],
};
const counters = {
  totalCalls: 1,
  userQuestionCalls: 1,
  totalTokens: 0,
  limitMessageInserted: false,
  limitReason: null,
  research: { callCount: 0 },
  uiOperations: { attempts: 0 },
  ir: { calls: 0, chars: 0 },
  tokensIn: null,
  tokensOut: null,
  cost: null,
};
const checkpoint: AgentRunCheckpointV1 = {
  v: 1,
  route: "legacy",
  origin: {
    user: {
      id: "user",
      content: "依頼",
      createdAt: "start",
      mentionedSceneIds: [],
    },
    assistant: { id: "assistant", createdAt: "start" },
  },
  turn: {
    activeSceneId: null,
    effectiveSceneId: null,
    mentionedSceneIds: [],
    mentionedCodexIds: [],
    commandInstruction: null,
  },
  limits: { tokenBudget: 19_200, maxToolCalls: 12, maxUserQuestions: 8 },
  counters,
  conversation: [read, question],
  injection: { items: [], unrecorded: false },
  phase: "awaiting_response",
  question: null,
};
const readTool = {
  executionId: read.executionId,
  toolCallId: "read",
  name: "get_codex_entry",
};
const questionTool = {
  executionId: question.executionId,
  toolCallId: "question",
  name: "ask_user",
};
const ledger = [readTool, questionTool];

it.each([
  ["計数がちょうど下限で注入と露出が空", checkpoint, ledger],
  [
    "最後の応答の結果がまだ無い",
    {
      ...checkpoint,
      phase: "batch",
      counters: { ...counters, userQuestionCalls: 0 },
      conversation: [read, { ...question, results: [] }],
    },
    ledger,
  ],
  ["台帳と応答が空", { ...checkpoint, conversation: [] }, []],
] satisfies [string, AgentRunCheckpointV1, readonly unknown[]][])(
  "%s 回は記録がそろっている",
  (_name, value, rows) => {
    expect(judgeBatchResumeRecords(value, rows)).toEqual({ ok: true });
  },
);

describe.each([
  "search_codex",
  "list_events",
  "get_event_detail",
  "get_character_timeline",
  "get_chronicle_state",
  "run_research",
])("%s の露出欄で記録の完全性を判定する", (name) => {
  const tools = [{ ...readTool, name }, questionTool];
  it("露出欄があれば続けられる", () => {
    expect(judgeBatchResumeRecords(checkpoint, tools)).toEqual({ ok: true });
  });
  it("露出欄のない旧結果では続けられない", () => {
    expect(
      judgeBatchResumeRecords(
        {
          ...checkpoint,
          conversation: [{ ...read, results: [codexResult] }, question],
        },
        tools,
      ),
    ).toEqual({ ok: false, reason: "records_incomplete" });
  });
});

const incomplete = { ok: false, reason: "records_incomplete" };

it.each(["create_codex_entry", "update_codex_entry", "get_codex_entry"])(
  "%s の露出欠落は照合済みの書込みだけに限る",
  (name) => {
    const value = {
      ...checkpoint,
      conversation: [{ ...read, results: [codexResult] }],
    };
    const rows = [{ ...readTool, name }];
    expect(judgeBatchResumeRecords(value, rows)).toEqual(incomplete);
    expect(judgeBatchResumeRecords(value, rows, new Set(["other"]))).toEqual(
      incomplete,
    );
    expect(judgeBatchResumeRecords(value, rows, new Set(["read"]))).toEqual(
      name === "get_codex_entry" ? incomplete : { ok: true },
    );
  },
);
const codexBasis = {
  sourceKind: "codex_entry",
  sourceId: "entry",
  version: "1",
} as const;

it.each([
  ["run_research", {}, { ok: true }],
  ["run_research", { basis: [] }, incomplete],
  ["run_research", { basis: [codexBasis] }, incomplete],
  ["get_codex_entry", { basis: [] }, { ok: true }],
] as const)(
  "%s の結果の版の根拠 %j で記録の完全性を判定する",
  (name, fields, expected) => {
    const results = [{ ...codexResult, exposure: [], ...fields }];
    expect(
      judgeBatchResumeRecords(
        { ...checkpoint, conversation: [{ ...read, results }] },
        [{ ...readTool, name }],
      ),
    ).toEqual(expected);
  },
);

const { injection: _injection, ...withoutInjection } = checkpoint;

it.each([
  [
    "台帳にだけ応答 ID がある",
    checkpoint,
    [{ ...readTool, executionId: "absent-response" }, questionTool],
    "ledger_not_covered",
  ],
  [
    "最後より前の応答に結果がない",
    { ...checkpoint, conversation: [{ ...read, results: [] }, question] },
    ledger,
    "ledger_not_covered",
  ],
  [
    "計数が下限に 1 件足りない",
    { ...checkpoint, counters: { ...counters, totalCalls: 0 } },
    ledger,
    "counter_below_lower_bound",
  ],
  ["注入の欄がない", withoutInjection, ledger, "injection_missing"],
  [
    "注入が世代 0 の到着を待っている",
    { ...checkpoint, injection: { items: [], unrecorded: false, awaiting: 0 } },
    ledger,
    "injection_awaiting",
  ],
  [
    "注入に未記録の印がある",
    { ...checkpoint, injection: { items: [], unrecorded: true } },
    ledger,
    "injection_unrecorded",
  ],
  [
    "道具名が分類表にない",
    checkpoint,
    [{ ...readTool, name: "toString" }, questionTool],
    "records_incomplete",
  ],
  [
    "Codex の結果に露出の欄がない",
    {
      ...checkpoint,
      conversation: [{ ...read, results: [codexResult] }, question],
    },
    ledger,
    "records_incomplete",
  ],
  [
    "台帳の呼び出し ID が別の応答にある",
    checkpoint,
    [{ ...readTool, toolCallId: questionTool.toolCallId }, questionTool],
    "ledger_not_covered",
  ],
  [
    "一部の呼び出しの道具名を台帳から引けない",
    checkpoint,
    [questionTool],
    "records_incomplete",
  ],
] satisfies [string, AgentRunCheckpointV1, readonly unknown[], string][])(
  "%s 回は続行を拒む",
  (_name, value, rows, reason) => {
    expect(judgeBatchResumeRecords(value, rows)).toEqual({ ok: false, reason });
  },
);
