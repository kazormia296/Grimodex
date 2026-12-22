import { expect, it } from "vitest";
import { AGENT_RUN_FIXED_TEXT_LOCALES } from "../shared/agentRunFixedTextLocales.js";
import { deriveCheckpointByteCap } from "../shared/agentRunLimits.js";
import {
  buildAgentRunCutCheckpoint,
  buildInitialAgentRunCheckpoint,
  hasAgentRunCheckpointV1State,
  ledgerCoveredByCheckpoint,
  type AgentRunCheckpointBatch,
  type AgentRunCheckpointV1,
} from "./agentRunCheckpoint.js";

const input = {
  userMessageId: "user",
  userMessage: "  作者の本文 e\u0301\r\n",
  assistantMessageId: "assistant",
  w0: {
    userCreatedAt: "2026-12-03T03:00:00.000Z",
    assistantCreatedAt: "2026-12-03T03:00:00.001Z",
    turn: {
      activeSceneId: "scene-1",
      effectiveSceneId: null,
      mentionedSceneIds: ["scene-2", "scene-1"],
      mentionedCodexIds: ["codex"],
      commandInstruction: "  指示  ",
    },
    limits: { tokenBudget: 19_200, maxToolCalls: 12, maxUserQuestions: 8 },
  },
};

const digest =
  "7559816de35e84979c91fbd7d646c562814767b918a2510013bf95e8b7589421";

it("チェックポイント v1 の JSON と digest を固定し、許可された欄だけを写す", () => {
  const privateFields = {
    systemPrompt: "対象外のシステム指示",
    injectedContent: "対象外の注入本文",
    tools: ["対象外のツール"],
    routeSnapshot: { url: "対象外の URL" },
    apiKey: "対象外のキー",
    conversation: ["対象外の過去の会話"],
    initialCodexRefs: [{ entryId: "対象外の設定資料", version: 7 }],
  };
  const result = buildInitialAgentRunCheckpoint({
    ...input,
    ...privateFields,
    w0: {
      ...input.w0,
      ...privateFields,
      turn: { ...input.w0.turn, ...privateFields },
      limits: { ...input.w0.limits, ...privateFields },
    },
  });
  const expected = {
    v: 1,
    route: "legacy",
    origin: {
      user: {
        id: "user",
        content: "  作者の本文 e\u0301\r\n",
        createdAt: "2026-12-03T03:00:00.000Z",
        mentionedSceneIds: ["scene-2", "scene-1"],
      },
      assistant: { id: "assistant", createdAt: "2026-12-03T03:00:00.001Z" },
    },
    turn: {
      activeSceneId: "scene-1",
      effectiveSceneId: null,
      mentionedSceneIds: ["scene-2", "scene-1"],
      mentionedCodexIds: ["codex"],
      commandInstruction: "  指示  ",
    },
    limits: { tokenBudget: 19_200, maxToolCalls: 12, maxUserQuestions: 8 },
    counters: {
      totalCalls: 0,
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
  expect(result?.checkpoint).toEqual(expected);
  expect(result?.digest).toBe(digest);
  expect(result?.checkpoint.origin.user.mentionedSceneIds).not.toBe(
    result?.checkpoint.turn.mentionedSceneIds,
  );
});

it("入力のキー順を変えても digest が一致する", () => {
  const { turn, limits } = input.w0;
  const reversed = {
    ...input,
    w0: {
      limits: {
        maxUserQuestions: limits.maxUserQuestions,
        maxToolCalls: limits.maxToolCalls,
        tokenBudget: limits.tokenBudget,
      },
      turn: {
        commandInstruction: turn.commandInstruction,
        mentionedCodexIds: turn.mentionedCodexIds,
        mentionedSceneIds: turn.mentionedSceneIds,
        effectiveSceneId: turn.effectiveSceneId,
        activeSceneId: turn.activeSceneId,
      },
      assistantCreatedAt: input.w0.assistantCreatedAt,
      userCreatedAt: input.w0.userCreatedAt,
    },
  };
  expect(buildInitialAgentRunCheckpoint(reversed)?.digest).toBe(digest);
});

const w0 = buildInitialAgentRunCheckpoint(input)!.checkpoint;
const entry = {
  executionId: "batch",
  text: "応答",
  thinkingBlocks: [],
  toolUseIds: ["tool"],
  results: [],
};
const result = {
  toolUseId: "tool",
  summary: "1 件",
  isError: false,
  tokensUsed: 0,
  contentOmitted: true,
};
it.each([
  [
    "日訳",
    {
      content: AGENT_RUN_FIXED_TEXT_LOCALES.ja.alreadyExecuted,
      summary: AGENT_RUN_FIXED_TEXT_LOCALES.ja.alreadyExecuted,
    },
  ],
  [
    "英訳",
    {
      content: AGENT_RUN_FIXED_TEXT_LOCALES.en.alreadyExecuted,
      summary: AGENT_RUN_FIXED_TEXT_LOCALES.en.alreadyExecuted,
    },
  ],
  [
    "basis",
    { basis: [{ sourceKind: "codex_entry", sourceId: "e", version: "1" }] },
  ],
  ["空の basis", { basis: [] }],
  [
    "非空の露出",
    {
      exposure: [
        { entryId: "e", entryVersion: 1, appliedPhases: [], released: false },
      ],
    },
  ],
] as const)("更新の新規 cut の %s は保存前に拒む", (_, patch) => {
  const checkpoint = { ...w0, phase: "batch" as const, conversation: [entry] };
  const batch = {
    tools: new Map([["tool", { name: "update_codex_entry" }]]),
    totalCalls: 1,
    userQuestionCalls: 0,
  };
  const cut = {
    kind: "tool_result" as const,
    toolUseId: "tool",
    summary: "Updated codex entry e",
    content: '{"id":"e"}',
    tokensUsed: 0,
    isError: false,
    exposure: [],
  };
  expect(
    buildAgentRunCutCheckpoint(checkpoint, batch, { ...cut, ...patch }),
  ).toBeUndefined();
  expect(buildAgentRunCutCheckpoint(checkpoint, batch, cut)).toMatchObject({
    checkpoint: {
      conversation: [{ results: [{ content: cut.content, exposure: [] }] }],
    },
  });
});

it.each(Object.values(AGENT_RUN_FIXED_TEXT_LOCALES))(
  "作成の新規 cut に採用専用の固定文 $alreadyExecuted を保存しない",
  ({ alreadyExecuted }) => {
    expect(
      buildAgentRunCutCheckpoint(
        { ...w0, phase: "batch", conversation: [entry] },
        {
          tools: new Map([["tool", { name: "create_codex_entry" }]]),
          totalCalls: 1,
          userQuestionCalls: 0,
        },
        {
          kind: "tool_result",
          toolUseId: "tool",
          summary: alreadyExecuted,
          content: alreadyExecuted,
          tokensUsed: 0,
          isError: false,
          exposure: [],
        },
      ),
    ).toBeUndefined();
  },
);

it.each([
  [
    "basis",
    { basis: [{ sourceKind: "codex_entry", sourceId: "e", version: "1" }] },
  ],
  ["空の basis", { basis: [] }],
  ["非空の露出", { exposure: [{ entryId: "e", entryVersion: 1 }] }],
])(
  "作成の新規 cut が %s を持てば保存しない（容量の余裕によらない）",
  (_label, fields) => {
    const cut = {
      kind: "tool_result" as const,
      toolUseId: "tool",
      summary: "Created codex entry 'N' (T)",
      content: '{"id":"codex-entry:x","name":"N","type":"T"}',
      tokensUsed: 7,
      isError: false,
      exposure: [] as never[],
      ...fields,
    };
    const batch = {
      tools: new Map([["tool", { name: "create_codex_entry" }]]),
      totalCalls: 1,
      userQuestionCalls: 0,
    };
    const checkpoint = {
      ...w0,
      phase: "batch" as const,
      conversation: [entry],
    };
    expect(
      buildAgentRunCutCheckpoint(checkpoint, batch, cut as never),
    ).toBeUndefined();
    // 対照：欄のない正規の受領は保存でき、空の露出が残る。
    const { basis: _basis, ...receipt } = { ...cut, basis: undefined };
    void _basis;
    const accepted = buildAgentRunCutCheckpoint(checkpoint, batch, {
      ...receipt,
      exposure: [],
    } as never);
    expect(accepted).toBeTruthy();
    expect(
      typeof accepted === "object" &&
        accepted?.checkpoint.conversation.at(-1)?.results[0],
    ).toMatchObject({ exposure: [] });
  },
);

const terminal = { ...entry, executionId: "terminal", toolUseIds: [] };
const w1 = {
  ...w0,
  phase: "terminal",
  conversation: [{ ...entry, results: [result] }, terminal],
};

it.each([
  { bodyTooLarge: false, exposureTooLarge: false, empty: false },
  { bodyTooLarge: false, exposureTooLarge: false, empty: true },
  { bodyTooLarge: false, exposureTooLarge: true, empty: false },
  { bodyTooLarge: true, exposureTooLarge: true, empty: false },
])(
  "保存上限を超えたときに版、露出の順に落とす（%j）",
  ({ bodyTooLarge, exposureTooLarge, empty }) => {
    const checkpoint: AgentRunCheckpointV1 = {
      ...w0,
      phase: "batch",
      conversation: [entry],
    };
    const batch: AgentRunCheckpointBatch = {
      tools: new Map([["tool", { name: "get_codex_entry" }]]),
      totalCalls: 1,
      userQuestionCalls: 0,
    };
    const cap = deriveCheckpointByteCap(checkpoint.limits.tokenBudget);
    const withoutBasis = {
      kind: "tool_result",
      toolUseId: "tool",
      isError: false,
      summary: "場面",
      tokensUsed: 5,
      content: "a".repeat(bodyTooLarge ? cap : cap - 2048),
    } as const;
    const exposure = (empty ? [] : ["場", "面"]).map((char) => ({
      entryId: char.repeat(exposureTooLarge ? 512 : 1),
      entryVersion: 1,
      released: false,
      appliedPhases: [],
    }));
    const cut = {
      ...withoutBasis,
      exposure,
      basis: ["場", "面"].map((char) => ({
        sourceKind: "tree_node" as const,
        sourceId: char.repeat(512),
        version: "10",
      })),
    };
    const next = buildAgentRunCutCheckpoint(checkpoint, batch, cut);
    if (bodyTooLarge) {
      expect(next).toBeUndefined();
      expect(batch.tools.get("tool")).not.toHaveProperty("cutDigest");
    } else {
      if (!next || typeof next === "string")
        throw new Error("試験の結果を保存できません");
      const { kind: _kind, ...savedResult } = withoutBasis;
      expect(next.checkpoint.conversation.at(-1)?.results).toStrictEqual([
        exposureTooLarge ? savedResult : { ...savedResult, exposure },
      ]);
      expect(
        buildAgentRunCutCheckpoint(next.checkpoint, batch, cut),
      ).toBeNull();
      expect(
        buildAgentRunCutCheckpoint(next.checkpoint, batch, withoutBasis),
      ).toBeUndefined();
    }
  },
);

it("新しい欄を持たない v1 を読み、従来の計数を併合する", () => {
  const checkpoint: AgentRunCheckpointV1 = JSON.parse(
    JSON.stringify({
      ...w0,
      phase: "batch",
      conversation: [{ ...entry, results: [result] }],
    }),
  );
  expect(
    hasAgentRunCheckpointV1State({ ...checkpoint }, checkpoint.origin),
  ).toBe(true);
  expect(ledgerCoveredByCheckpoint(["batch"], checkpoint)).toBe(true);
  const counters = { ...checkpoint.counters, totalCalls: 1 };
  const next = buildAgentRunCutCheckpoint(
    checkpoint,
    {
      tools: new Map([["tool", { name: "search_events" }]]),
      totalCalls: 1,
      userQuestionCalls: 0,
    },
    { kind: "counters", counters },
  );
  if (!next || typeof next === "string")
    throw new Error("試験の計数を保存できません");
  expect(next.checkpoint).toStrictEqual({
    ...checkpoint,
    counters,
    phase: "awaiting_response",
  });
});

it.each([
  [false, false, false],
  [true, false, true],
  [false, true, true],
])(
  "同じ世代の到着で注入を併合し、未記録を保存 %s と通知 %s の OR で残す",
  (storedUnrecorded, cutUnrecorded, expectedUnrecorded) => {
    const previous = {
      entryId: "old",
      entryVersion: 1,
      appliedPhases: [],
      released: false,
    };
    const added = {
      entryId: "new",
      entryVersion: 1,
      appliedPhases: [],
      released: false,
    };
    const checkpoint = {
      ...w0,
      injection: {
        items: [previous],
        unrecorded: storedUnrecorded,
        awaiting: 4,
      },
    };
    const next = buildAgentRunCutCheckpoint(checkpoint, undefined, {
      kind: "injection",
      items: [previous, added],
      unrecorded: cutUnrecorded,
      generation: 4,
    });
    if (!next || typeof next === "string")
      throw new Error("同じ世代の注入を保存できません");
    expect(next.checkpoint.injection).toStrictEqual({
      items: [previous, added],
      unrecorded: expectedUnrecorded,
    });
  },
);

it.each([{}, { generation: 3 }])(
  "世代の省略・不一致（%j）で注入を取り込まない",
  (generation) => {
    const checkpoint = {
      ...w0,
      injection: { items: [], unrecorded: false, awaiting: 4 },
    };
    expect(
      buildAgentRunCutCheckpoint(checkpoint, undefined, {
        kind: "injection",
        items: [],
        unrecorded: true,
        ...generation,
      }),
    ).toBe("injection_generation_mismatch");
    expect(checkpoint.injection).toStrictEqual({
      items: [],
      unrecorded: false,
      awaiting: 4,
    });
  },
);

it.each([
  ["台帳が空で有効な W0", [], w0, true],
  [
    "実行中の batch",
    ["batch"],
    { ...w1, phase: "batch", conversation: [entry] },
    true,
  ],
  [
    "質問待ち",
    ["batch"],
    { ...w1, phase: "question", conversation: [entry] },
    true,
  ],
  [
    "前の応答に結果がない",
    ["batch"],
    { ...w1, conversation: [entry, terminal] },
    false,
  ],
  [
    "別の応答に結果がある",
    ["batch"],
    { ...w1, conversation: [entry, { ...terminal, results: [result] }] },
    false,
  ],
  [
    "前の応答の一部に結果がない",
    ["batch"],
    {
      ...w1,
      conversation: [
        { ...entry, toolUseIds: ["tool", "other"], results: [result] },
        terminal,
      ],
    },
    false,
  ],
  ["台帳の全 ID を含む", ["terminal", "batch", "batch"], w1, true],
  ["台帳の一部の ID が欠ける", ["batch", "missing"], w1, false],
  ["台帳の ID があるが応答が空", ["batch"], w0, false],
  ["台帳もチェックポイントも空", [], undefined, false],
  ["バージョンが異なる", ["batch"], { ...w1, v: 2 }, false],
  ["経路が異なる", ["batch"], { ...w1, route: "mastra" }, false],
  ["起点がない", ["batch"], { ...w1, origin: null }, false],
  [
    "起点のユーザー ID が空",
    ["batch"],
    { ...w1, origin: { ...w0.origin, user: { id: "" } } },
    false,
  ],
  [
    "起点のアシスタント ID が文字列でない",
    ["batch"],
    { ...w1, origin: { ...w0.origin, assistant: { id: 1 } } },
    false,
  ],
  ["段階が認識できない", ["batch"], { ...w1, phase: "unknown" }, false],
  ["応答一覧が配列でない", [], { ...w1, conversation: {} }, false],
  [
    "応答の ID が文字列でない",
    [],
    { ...w1, conversation: [{ ...entry, executionId: 1 }] },
    false,
  ],
  [
    "応答の形が異なる",
    ["batch"],
    { ...w1, conversation: [{ executionId: "batch" }] },
    false,
  ],
  [
    "思考の要素の形が異なる",
    ["batch"],
    { ...w1, conversation: [{ ...entry, thinkingBlocks: [{ type: "text" }] }] },
    false,
  ],
  [
    "ツール ID の要素が文字列でない",
    ["batch"],
    { ...w1, conversation: [{ ...entry, toolUseIds: [1] }] },
    false,
  ],
  [
    "ツール結果が配列でない",
    ["batch"],
    { ...w1, conversation: [{ ...entry, results: null }] },
    false,
  ],
  [
    "ツール結果の要素が object でない",
    ["batch"],
    { ...w1, conversation: [{ ...entry, results: [null] }] },
    false,
  ],
] as const)(
  "%s 場合の台帳との突合せ",
  (_name, ledger, checkpoint, expected) => {
    expect(ledgerCoveredByCheckpoint(ledger, checkpoint)).toBe(expected);
  },
);
