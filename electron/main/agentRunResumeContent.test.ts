import { expect, it } from "vitest";
import type { CheckpointExposureItem } from "../shared/agentRunCheckpointWire.js";
import {
  judgeResume,
  type ResumeExposureItem,
  type ResumeJudgeNow,
} from "../shared/agentRunResumeJudge.js";
import { buildSceneTimeIndex } from "../shared/readDomain/features/codex/context/sceneTimeIndex.js";
import type { AgentRunCheckpointV1 } from "./agentRunCheckpoint.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";
import {
  buildResumeExposure,
  collectBasisStrips,
  collectResumeReads,
} from "./agentRunResumeContent.js";

type Response = AgentRunCheckpointV1["conversation"][number];
type Result = Response["results"][number];
type Basis = NonNullable<Result["basis"]>;

const result: Result = {
  toolUseId: "call-1",
  isError: false,
  content: "結果",
  summary: "結果",
  tokensUsed: 0,
};
const response = (
  saved: Result = result,
  executionId = "response-1",
): Response => ({
  executionId,
  text: "",
  thinkingBlocks: [],
  toolUseIds: [saved.toolUseId],
  results: [saved],
});
const ledgerEntry = (
  name: string,
  executionId = "response-1",
  toolCallId = result.toolUseId,
): AgentRunLedgerEntry => ({
  name,
  executionId,
  toolCallId,
  canonicalArgs: {},
  argsDigest: "digest",
  chatMessageId: "assistant",
  mainOwnedProvenanceId: "",
  model: "model",
  capabilityState: "not_issued",
  executionState: "pending",
});

const exposureItem: CheckpointExposureItem = {
  entryId: "entry",
  entryVersion: 1,
  appliedPhases: [],
  released: false,
};
const injection = { items: [exposureItem], unrecorded: false };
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
    activeSceneId: "active",
    effectiveSceneId: "start",
    mentionedSceneIds: [],
    mentionedCodexIds: [],
    commandInstruction: null,
  },
  limits: { tokenBudget: 19_200, maxToolCalls: 12, maxUserQuestions: 8 },
  counters: {
    totalCalls: 1,
    userQuestionCalls: 0,
    totalTokens: 0,
    limitMessageInserted: false,
    limitReason: null,
    research: { callCount: 0 },
    uiOperations: { attempts: 0 },
    ir: { calls: 0, chars: 0 },
    tokensIn: null,
    tokensOut: null,
    cost: null,
  },
  conversation: [],
  phase: "awaiting_response",
  question: null,
};

const now: ResumeJudgeNow = {
  entries: [
    {
      id: "entry",
      contextMode: "always",
      summary: null,
      content: "基本設定",
      version: 1,
    },
  ],
  phases: [],
  sceneTimeIndex: {
    ...buildSceneTimeIndex([]),
    readingOrder: new Map([["start", 0]]),
    liveSceneCount: 1,
  },
  resolutionMode: { kind: "resolved", mode: "reading" },
};
const injected: ResumeExposureItem = { ...exposureItem, source: "injection" };
const exposed: ResumeExposureItem = {
  ...exposureItem,
  source: "tool",
  toolCallId: result.toolUseId,
};

function deepFreeze(value: object): void {
  for (const child of Object.values(value)) {
    if (child !== null && typeof child === "object") deepFreeze(child);
  }
  Object.freeze(value);
}

it.each([
  [
    "注入と結果の露出あり",
    injection,
    "get_codex_entry",
    { ...result, exposure: [exposureItem] },
    true,
    [injected, exposed],
  ],
  [
    "search_codex の結果の露出あり",
    { items: [], unrecorded: false },
    "search_codex",
    { ...result, exposure: [exposureItem] },
    true,
    [exposed],
  ],
  [
    "注入と結果の露出が空",
    { items: [], unrecorded: false },
    "get_codex_entry",
    { ...result, exposure: [] },
    true,
    [],
  ],
  [
    "注入欄なし",
    undefined,
    "get_codex_entry",
    { ...result, exposure: [exposureItem] },
    false,
    [exposed],
  ],
  [
    "注入に未記録あり",
    { ...injection, unrecorded: true },
    "get_codex_entry",
    { ...result, exposure: [] },
    false,
    [injected],
  ],
  [
    "Codex 結果の露出欄なし",
    injection,
    "get_codex_entry",
    result,
    false,
    [injected],
  ],
  [
    "Codex のエラー結果",
    injection,
    "get_codex_entry",
    { ...result, isError: true },
    false,
    [injected],
  ],
  [
    "Codex 以外のエラー結果",
    injection,
    "get_scene",
    { ...result, isError: true },
    true,
    [injected],
  ],
] satisfies [
  string,
  AgentRunCheckpointV1["injection"],
  string,
  Result,
  boolean,
  ResumeExposureItem[],
][])(
  "露出を組み立てる（%s）",
  (_label, savedInjection, name, saved, complete, items) => {
    const input = {
      ...checkpoint,
      injection: savedInjection,
      conversation: [response(saved)],
    };
    const ledger = [ledgerEntry(name)];
    deepFreeze(input);
    deepFreeze(ledger);
    const exposure = buildResumeExposure(input, ledger);
    expect(exposure).toEqual({ anchorSceneId: "start", complete, items });
    expect(judgeResume(exposure, now)).toEqual({
      kind: complete ? "continue" : "unverifiable",
    });
  },
);

it.each(["get_codex_entry", "search_codex"])(
  "%s の露出の版が変われば judgeResume が対応する結果 ID だけを返す",
  (name) => {
    const first = response({ ...result, exposure: [exposureItem] });
    const last = response(
      {
        ...result,
        toolUseId: "call-2",
        exposure: [{ ...exposureItem, entryVersion: 2 }],
      },
      "response-2",
    );
    const exposure = buildResumeExposure(
      {
        ...checkpoint,
        injection,
        counters: { ...checkpoint.counters, totalCalls: 2 },
        conversation: [first, last],
      },
      [ledgerEntry(name), ledgerEntry(name, last.executionId, "call-2")],
    );
    expect(judgeResume(exposure, now)).toEqual({
      kind: "strip",
      toolCallIds: ["call-2"],
    });
  },
);

const sceneBasis = {
  sourceKind: "tree_node",
  sourceId: "id",
  version: "7",
} as const;
const codexBasis = {
  sourceKind: "codex_entry",
  sourceId: "id",
  version: "12",
} as const;

it.each([
  ["版が同じ", [sceneBasis], [["tree_node:id", "7"]], false, false],
  ["版の文字列表現が違う", [sceneBasis], [["tree_node:id", "07"]], true, false],
  ["消失", [sceneBasis], [["tree_node:id", null]], true, false],
  ["現在の版が未取得", [sceneBasis], [], false, true],
  [
    "別の種別の同じ ID しか読めていない",
    [sceneBasis],
    [["codex_entry:id", "7"]],
    false,
    true,
  ],
  [
    "複数 basis の一部が古い",
    [sceneBasis, codexBasis],
    [
      ["tree_node:id", "7"],
      ["codex_entry:id", "13"],
    ],
    true,
    false,
  ],
  [
    "古い版と未取得が混在",
    [sceneBasis, codexBasis],
    [["tree_node:id", "8"]],
    false,
    true,
  ],
] satisfies [string, Basis, [string, string | null][], boolean, boolean][])(
  "読み取り結果を照合する（%s）",
  (_label, basis, versions, strip, unverifiable) => {
    expect(
      collectBasisStrips(
        collectResumeReads(
          [response({ ...result, basis })],
          [ledgerEntry("get_scene")],
        ),
        new Map(versions),
      ),
    ).toEqual({ toolCallIds: strip ? [result.toolUseId] : [], unverifiable });
  },
);

it.each([
  ["get_scene", false, true, false],
  ["get_scene", true, true, false],
  ["create_event", false, false, false],
  ["propose_scene_body", false, false, false],
  ["ask_user", false, false, false],
  ["apply_layout_preset", false, false, false],
  ["propose_setting_change", false, false, false],
  ["show_figure", false, false, false],
  ["show_page", false, false, false],
  ["unknown_tool", false, false, true],
] satisfies [string, boolean, boolean, boolean][])(
  "basis がない %s の結果（isError=%s）",
  (name, isError, strip, unverifiable) => {
    expect(
      collectBasisStrips(
        collectResumeReads(
          [response({ ...result, isError })],
          [ledgerEntry(name)],
        ),
        new Map(),
      ),
    ).toEqual({ toolCallIds: strip ? [result.toolUseId] : [], unverifiable });
  },
);

it.each([true, false])(
  "応答をまたぐ同じ ID は判定できない（後の結果あり=%s）",
  (hasResult) => {
    const later = response(result, "response-2");
    expect(
      collectResumeReads(
        [response(), { ...later, results: hasResult ? later.results : [] }],
        [
          ledgerEntry("get_scene"),
          ledgerEntry("create_event", later.executionId),
        ],
      ),
    ).toBeUndefined();
  },
);

it.each([
  ["文", { text: "応答" }, true],
  ["考え", { thinkingBlocks: [{ type: "thinking", thinking: "考え" }] }, true],
  ["道具", { toolUseIds: ["other"] }, true],
  ["空の応答", {}, false],
  ["並列", null, false],
  ["最後", null, false],
] satisfies [string, Partial<Response> | null, boolean][])(
  "U1 読みより後の出力：%s",
  (label, later, expected) => {
    const first = response();
    if (label === "並列") first.toolUseIds.push("parallel");
    const conversation = [first];
    if (later)
      conversation.push({
        executionId: "later",
        text: "",
        thinkingBlocks: [],
        toolUseIds: [],
        results: [],
        ...later,
      });
    const reads = collectResumeReads(conversation, [ledgerEntry("get_scene")]);
    expect(reads?.[0].hasLaterOutput).toBe(expected);
  },
);

it("台帳は応答 ID と toolUseId の両方で照合する", () => {
  expect(
    collectResumeReads(
      [response()],
      [ledgerEntry("get_scene", "different-response")],
    ),
  ).toBeUndefined();
});

it.each([
  ["直後の書込み", [2], "2", []],
  ["続けて 2 回の書込み", [2, 3], "3", []],
  ["書込みの前に別の更新", [3], "3", ["c"]],
  ["2 回の書込みの間に別の更新", [2, 4], "4", ["c"]],
  ["書込みの後に別の更新", [2], "3", ["c"]],
] as const)(
  "回自身の書込みで続く版だけを現在値として扱う：%s",
  (_, written, now, stripped) => {
    expect(
      collectBasisStrips(
        [
          {
            toolUseId: "c",
            unknownSource: false,
            hasLaterOutput: false,
            basis: [{ sourceKind: "codex_entry", sourceId: "e", version: "1" }],
          },
        ],
        new Map([["codex_entry:e", now]]),
        new Map([["codex_entry:e", new Set<number>(written)]]),
      ),
    ).toEqual({ toolCallIds: stripped, unverifiable: false });
  },
);
