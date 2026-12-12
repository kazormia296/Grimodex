import { expect, it } from "vitest";
import {
  alreadyInjectedCodexEntryContent,
  ALREADY_INJECTED_CODEX_ENTRY_SUMMARY,
} from "../shared/readDomain/features/codex/alreadyInjectedEntry.js";
import { AGENT_RUN_FIXED_TEXT_LOCALES } from "../shared/agentRunFixedTextLocales.js";
import { AGENT_RUN_TOOL_RECORDS } from "../shared/agentRunToolExposure.js";
import { judgeBatchResumeRecords } from "./agentRunBatchResumeRecords.js";
import type { AgentRunCheckpointV1 } from "./agentRunCheckpoint.js";

const codexResult = {
  toolUseId: "read",
  content: "Entry not found",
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

it.each([
  "search_codex",
  "list_events",
  "get_event_detail",
  "get_character_timeline",
])("%s の露出欄で記録の完全性を判定する", (name) => {
  const tools = [
    { ...readTool, name, canonicalArgs: { eventId: "e", codexId: "a" } },
    questionTool,
  ];
  const content =
    name === "list_events"
      ? '{"events":[]}'
      : name === "get_event_detail"
        ? '{"id":"e","participants":[],"primaryCharacter":null,"location":null}'
        : name === "get_character_timeline"
          ? "Character not found"
          : "[]";
  expect(
    judgeBatchResumeRecords(
      {
        ...checkpoint,
        conversation: [
          { ...read, results: [{ ...codexResult, content, exposure: [] }] },
          question,
        ],
      },
      tools,
    ),
  ).toEqual({ ok: true });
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

it("get_chronicle_state は露出欄があっても再開対象外のまま", () => {
  expect(
    judgeBatchResumeRecords(checkpoint, [
      { ...readTool, name: "get_chronicle_state" },
      questionTool,
    ]),
  ).toEqual({
    ok: false,
    reason: "records_incomplete",
  });
});

type Fields = Partial<
  Pick<
    (typeof checkpoint.conversation)[number]["results"][number],
    "content" | "basis" | "exposure" | "summary" | "isError"
  >
>;
const item = (entryId: string) => ({
  entryId,
  entryVersion: 1,
  released: false,
  appliedPhases: [],
});
const tree = (sourceId: string) => ({
  sourceKind: "tree_node" as const,
  sourceId,
  version: "1",
});
const entry = (sourceId: string) => ({
  sourceKind: "codex_entry" as const,
  sourceId,
  version: "1",
});
const args = {
  id: " a ",
  codexId: " a ",
  eventId: "e",
  query: "q",
  tags: ["t"],
};
function judgeRecord(
  name: string,
  fields: Fields,
  canonicalArgs: Record<string, unknown> = args,
) {
  return judgeBatchResumeRecords(
    {
      ...checkpoint,
      conversation: [
        { ...read, results: [{ ...codexResult, ...fields }] },
        question,
      ],
    },
    [{ ...readTool, name, canonicalArgs }, questionTool],
  );
}
const ids = [{ id: "a" }];
const list = { content: JSON.stringify(ids), exposure: [item("a")] };
const treeList = { content: JSON.stringify(ids), basis: [tree("a")] };
type Rules = typeof AGENT_RUN_TOOL_RECORDS;
type WithEvidence = {
  [K in keyof Rules]: Rules[K] extends { omitContent: true }
    ? K
    : Rules[K] extends {
          basis: "none";
          exposure: "none" | "unsupported";
        }
      ? never
      : K;
}[keyof Rules];
const cases = {
  get_codex_entry: [
    {
      content: JSON.stringify({
        id: "a",
        children: [{ id: "b" }],
        details: [],
      }),
      basis: [entry("a"), entry("b")],
      exposure: [item("a"), item("b")],
    },
    { exposure: [item("a"), item("other")] },
  ],
  get_character_timeline: [
    { content: '{"character":"A","events":[]}', exposure: [item("a")] },
    { exposure: [item("other")] },
  ],
  list_events: [
    {
      content: '{"events":[{"id":"e","primaryCharacter":null}]}',
      exposure: [],
    },
    { exposure: [item("other")] },
  ],
  get_event_detail: [
    {
      content:
        '{"id":"e","participants":[{"codexId":"a"}],"primaryCharacter":null,"location":null}',
      exposure: [item("a")],
    },
    { exposure: [item("other")] },
  ],
  search_events: [
    {
      isError: true,
      summary: AGENT_RUN_FIXED_TEXT_LOCALES.ja.staleResult,
      content: `Error: ${AGENT_RUN_FIXED_TEXT_LOCALES.ja.staleResult}`,
    },
    { exposure: [item("other")] },
  ],
  search_codex: [list, { exposure: [item("other")] }],
  list_codex_by_type: [list, { exposure: [item("other")] }],
  search_codex_by_tags: [list, { exposure: [item("other")] }],
  find_related_entries: [
    { content: '[{"id":"b"}]', exposure: [item("a"), item("b")] },
    { exposure: [item("b"), item("other")] },
  ],
  get_scene: [
    { content: '{"id":"a"}', basis: [tree("a")] },
    { basis: [tree("other")] },
  ],
  list_chapters: [treeList, { basis: [tree("other")] }],
  search_scenes: [treeList, { basis: [tree("other")] }],
  get_chapter_summaries: [
    {
      content: '[{"id":"a","scenes":[{"id":"b"}]}]',
      basis: [tree("a"), tree("b")],
    },
    { basis: [tree("a"), tree("other")] },
  ],
  create_codex_entry: [{ exposure: [] }, { exposure: [item("other")] }],
} satisfies Record<WithEvidence, [Fields, Fields]>;

it.each(
  Object.keys(
    AGENT_RUN_TOOL_RECORDS,
  ) as (keyof typeof AGENT_RUN_TOOL_RECORDS)[],
)("%s の記録契約：正規の欄と別 ID の欄を区別する", (name) => {
  const judge = (fields: Fields) => judgeRecord(name, fields);
  const denied = { ok: false, reason: "records_incomplete" };
  if (AGENT_RUN_TOOL_RECORDS[name].exposure === "unsupported") {
    expect(judge({})).toEqual(denied);
    expect(judge({ exposure: [item("other")] })).toEqual(denied);
    return;
  }
  const [good, bad] = Object.hasOwn(cases, name)
    ? cases[name as keyof typeof cases]
    : [{}, { exposure: [item("other")] }];
  expect(judge(good)).toEqual({ ok: true });
  expect(judge({ ...good, ...bad })).toEqual(denied);
  expect(judge({ ...good, basis: [] })).toEqual(denied);
});

it.each([
  ["search_events", { content: "検索結果" }, false],
  [
    "get_character_timeline",
    { content: '{"character":"A"}', exposure: [] },
    false,
  ],
  [
    "get_character_timeline",
    { content: '{"character":"A"}', exposure: [item("a"), item("a")] },
    false,
  ],
  [
    "get_character_timeline",
    { content: "{...[truncated: 元 123 tokens]", exposure: [item("other")] },
    false,
  ],
  [
    "get_codex_entry",
    {
      content: JSON.stringify(alreadyInjectedCodexEntryContent("a")),
      summary: ALREADY_INJECTED_CODEX_ENTRY_SUMMARY,
      exposure: [],
    },
    true,
  ],
  [
    "get_codex_entry",
    {
      content: '{"id":"a","children":[{"id":"b"}],"details":[{"value":"ref"}]}',
      basis: [
        entry("a"),
        { sourceKind: "codex_detail_value", sourceId: "field", version: "1" },
        entry("b"),
      ],
      exposure: [item("ref"), item("a"), item("b")],
    },
    true,
  ],
  [
    "get_codex_entry",
    {
      content: '{"id":"a","children":[{"id":"b"}],"details":[]}',
      exposure: [item("a")],
    },
    false,
  ],
  [
    "find_related_entries",
    { content: "[]", summary: "0 related to A", exposure: [] },
    false,
  ],
  [
    "find_related_entries",
    { content: "[]", summary: "Entry not found", exposure: [] },
    true,
  ],
  [
    "list_events",
    {
      content: '{"events":[{"primaryCharacter":"A"},{"primaryCharacter":"B"}]}',
      exposure: [item("a")],
    },
    false,
  ],
  [
    "list_events",
    {
      content: '{"events":[{"primaryCharacter":"A"},{"primaryCharacter":"A"}]}',
      exposure: [item("a"), item("b")],
    },
    true,
  ],
  [
    "list_events",
    {
      content: '{"events":[...[truncated: 元 123 tokens]',
      exposure: [item("a")],
    },
    true,
  ],
  [
    "find_related_entries",
    { content: '[{"id":"a"}]', exposure: [item("a")] },
    false,
  ],
] satisfies [string, Fields, boolean][])(
  "%s の同じ呼出しの証拠 %j：%s",
  (name, fields, ok) => {
    expect(judgeRecord(name, fields).ok).toBe(ok);
  },
);

it.each(["search_codex", "search_codex_by_tags", "search_scenes"] as const)(
  "%s は検索条件のない呼出しで ID を記録しない",
  (name) => {
    expect(judgeRecord(name, cases[name][0], { query: " ", tags: [] })).toEqual(
      { ok: false, reason: "records_incomplete" },
    );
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
