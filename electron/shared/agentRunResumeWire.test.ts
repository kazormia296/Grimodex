import { describe, expect, it, vi } from "vitest";
import {
  AGENT_RUN_CHECKPOINT_MAX_BYTES,
  AGENT_RUN_LEDGER_MAX_ENTRIES,
  AGENT_RUN_START_LIMIT_CEILINGS,
} from "./agentRunLimits.js";
import {
  isAgentRunResumeResponse,
  parseAgentRunResumeRequest,
  type AgentRunFixedTexts,
  type AgentRunResumeBatch,
} from "./agentRunResumeWire.js";

const scope = {
  projectId: "project",
  chatSessionId: "chat",
  expectedWorkspacePath: "/workspace",
};
const target = { ...scope, runId: "run", expectedVersion: 0 };
const operation = { ...target, operationId: "operation" };
const resume = { ...operation, requestId: "request" };

it("破棄の返答本文は両方を保存する時だけ必須で、余分な欄・空白だけ・上限超過を拒む", () => {
  const ref = { id: "assistant", createdAt: "2026-12-04T00:00:00.000Z" };
  const assistantMessage = { ...ref, content: "途中の文" };
  const plan = {
    status: "found",
    next: "discard",
    scope: "user_and_assistant",
    userMessage: { ...ref, id: "user", content: "依頼", mentionedSceneIds: [] },
    assistantMessage,
  };
  const accepts = (fields: object) =>
    isAgentRunResumeResponse("agent_run_interrupted_content", {
      ...plan,
      ...fields,
    });
  expect(accepts({})).toBe(true);
  expect(accepts({ scope: "user_only", assistantMessage: ref })).toBe(true);
  const limit =
    "文".repeat(Math.floor(AGENT_RUN_CHECKPOINT_MAX_BYTES / 3)) + "xx";
  expect(accepts({ assistantMessage: { ...ref, content: limit } })).toBe(true);
  for (const fields of [
    { scope: "user_only" },
    { scope: "none", userMessage: null },
    { userMessage: null },
    { next: "finish_replay", stoppedAssistant: ref },
    { assistantMessage: null },
    { assistantMessage: ref },
    { assistantMessage: { ...assistantMessage, thinking: "秘密" } },
    { reason: "hidden" },
    ...["", " \n\t", limit + "x", 1].map((content) => ({
      assistantMessage: { ...ref, content },
    })),
  ])
    expect(accepts(fields)).toBe(false);
});

describe.each([
  ["agent_run_interrupted_status", scope],
  ["agent_run_interrupted_content", target],
  ["agent_run_close_after_preserve", operation],
  ["agent_run_resume", resume],
] as const)("%s の入力", (command, request) => {
  it("必須欄を持つ入力を受け付ける", () => {
    expect(parseAgentRunResumeRequest(command, request)).toEqual(request);
  });

  it("未知の欄や必須欄の欠落を拒む", () => {
    for (const key of ["senderId", "payload", Symbol("extra")]) {
      expect(
        parseAgentRunResumeRequest(command, { ...request, [key]: "extra" }),
      ).toBeUndefined();
    }
    for (const key of Object.keys(request)) {
      const missing: Record<string, unknown> = { ...request };
      delete missing[key];
      expect(parseAgentRunResumeRequest(command, missing)).toBeUndefined();
    }
  });

  it("アクセサーや継承から値を読まない", () => {
    const get = vi.fn(() => request.projectId);
    const accessor = Object.defineProperty({ ...request }, "projectId", {
      get,
    });
    expect(parseAgentRunResumeRequest(command, accessor)).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
    expect(
      parseAgentRunResumeRequest(command, Object.create(request)),
    ).toBeUndefined();
  });

  it("文字列の型・空白・長さと版番号の範囲を検証する", () => {
    for (const [key, field] of Object.entries(request)) {
      // `agent_run_notify` と同じく、作業場所の path だけ上限が長い。
      const limit = key === "expectedWorkspacePath" ? 16_384 : 512;
      const invalid =
        typeof field === "string"
          ? [null, 1, "", " ", " a", "a ", "x".repeat(limit + 1)]
          : [-1, 0.5, "0", NaN, Infinity, Number.MAX_SAFE_INTEGER + 1];
      for (const value of invalid) {
        expect(
          parseAgentRunResumeRequest(command, { ...request, [key]: value }),
        ).toBeUndefined();
      }
      const boundary =
        typeof field === "string" ? "x".repeat(limit) : Number.MAX_SAFE_INTEGER;
      expect(
        parseAgentRunResumeRequest(command, { ...request, [key]: boundary }),
      ).toEqual({ ...request, [key]: boundary });
    }
  });
});

it.each(["provider", "model", "endpointId"])(
  "再開に限り送信先の申告 %s を受け付ける",
  (key) => {
    const parse = (value: unknown) =>
      parseAgentRunResumeRequest("agent_run_resume", {
        ...resume,
        [key]: value,
      });
    expect(parse(undefined)).toEqual(resume);
    expect(parse(null)).toEqual({ ...resume, [key]: null });
    expect(parse("x".repeat(512))).toEqual({
      ...resume,
      [key]: "x".repeat(512),
    });
    for (const value of [1, {}, "", " x", "x".repeat(513)]) {
      expect(parse(value)).toBeUndefined();
    }
    expect(
      parseAgentRunResumeRequest("agent_run_close_after_preserve", {
        ...operation,
        [key]: null,
      }),
    ).toBeUndefined();
  },
);

it("読み取りの operationId と再開以外の requestId を拒む", () => {
  expect(
    parseAgentRunResumeRequest("agent_run_interrupted_status", {
      ...scope,
      operationId: "operation",
    }),
  ).toBeUndefined();
  expect(
    parseAgentRunResumeRequest("agent_run_interrupted_content", operation),
  ).toBeUndefined();
  expect(
    parseAgentRunResumeRequest("agent_run_close_after_preserve", resume),
  ).toBeUndefined();
});

it("再開の入力では resumeKind を拒む", () => {
  expect(
    parseAgentRunResumeRequest("agent_run_resume", {
      ...resume,
      resumeKind: "batch_resume",
    }),
  ).toBeUndefined();
});

describe("再開の fixedTexts", () => {
  const fixedTexts = {
    alreadyExecuted: "実行済み",
    executionFailed: "実行失敗",
    rejected: "拒否",
    notExecuted: "未実行",
    staleResult: "古い結果",
  } satisfies AgentRunFixedTexts;
  const command = "agent_run_resume";
  const parse = (value: unknown) =>
    parseAgentRunResumeRequest(command, { ...resume, fixedTexts: value });

  it("5 キーの訳文を入力を書き換えずに読み取る", () => {
    const input = Object.freeze({
      ...resume,
      fixedTexts: Object.freeze({ ...fixedTexts }),
    });
    const parsed = parseAgentRunResumeRequest(command, input);
    expect(parsed).toEqual({ ...resume, fixedTexts });
    expect(input).toEqual({ ...resume, fixedTexts });
    expect(parsed?.fixedTexts).not.toBe(input.fixedTexts);
    expect(parse({ __proto__: null, ...fixedTexts })).toEqual({
      ...resume,
      fixedTexts,
    });
  });

  it("省略と undefined では従来の要求を返す", () => {
    expect(parseAgentRunResumeRequest(command, resume)).toStrictEqual(
      parse(undefined),
    );
    expect(parse(undefined)).toEqual(resume);
    expect(parse(undefined)).not.toHaveProperty("fixedTexts");
  });

  it.each([
    ["単 byte", "x".repeat(1_024)],
    ["多 byte", "あ".repeat(341) + "x"],
  ])("UTF-8 の上限を適用する（%s）", (_name, boundary) => {
    const texts = { ...fixedTexts, staleResult: boundary };
    expect(parse(texts)).toEqual({ ...resume, fixedTexts: texts });
    expect(parse({ ...texts, staleResult: boundary + "x" })).toBeUndefined();
  });

  it.each(Object.keys(fixedTexts))("%s の欠落や不正な値を拒む", (key) => {
    const missing: Record<string, unknown> = { ...fixedTexts };
    delete missing[key];
    expect(parse(missing)).toBeUndefined();
    expect(parse({ ...missing, extra: "余分" })).toBeUndefined();
    for (const value of ["", 1, null, undefined, ["訳文"]]) {
      expect(parse({ ...fixedTexts, [key]: value })).toBeUndefined();
    }
  });

  it.each([
    ["余分なキー", { ...fixedTexts, extra: "余分" }],
    ["symbol キー", { ...fixedTexts, [Symbol("extra")]: "余分" }],
    [
      "列挙できない余分なキー",
      Object.defineProperty({ ...fixedTexts }, "extra", { value: "余分" }),
    ],
    ["独自の prototype", { __proto__: {}, ...fixedTexts }],
    ["配列", Object.assign([], fixedTexts)],
    ["null", null],
  ])("%s を拒む", (_name, value) => {
    expect(parse(value)).toBeUndefined();
  });

  it("fixedTexts とその訳文の getter を呼ばずに拒む", () => {
    const readTexts = vi.fn(() => fixedTexts);
    const readText = vi.fn(() => fixedTexts.rejected);
    expect(
      parseAgentRunResumeRequest(
        command,
        Object.defineProperty({ ...resume }, "fixedTexts", { get: readTexts }),
      ),
    ).toBeUndefined();
    expect(
      parse(
        Object.defineProperty({ ...fixedTexts }, "rejected", { get: readText }),
      ),
    ).toBeUndefined();
    expect(readTexts).not.toHaveBeenCalled();
    expect(readText).not.toHaveBeenCalled();
  });

  it.each([
    ["agent_run_interrupted_status", scope],
    ["agent_run_interrupted_content", target],
    ["agent_run_close_after_preserve", operation],
  ] as const)("%s では fixedTexts を拒む", (other, request) => {
    for (const value of [fixedTexts, undefined]) {
      expect(
        parseAgentRunResumeRequest(other, { ...request, fixedTexts: value }),
      ).toBeUndefined();
    }
  });
});

describe("中断状態の resumeKind", () => {
  const status = {
    status: "found",
    runId: "run",
    version: 0,
    runStatus: "interrupted",
    phase: "resumable",
    waitingFor: null,
    resumable: true,
    contentAvailable: true,
    savedPendingDiscard: false,
    userMessageComplete: false,
    reason: null,
  };
  const notResumable = { phase: "not_resumable", resumable: false };

  const recovery = {
    ...status,
    originRoute: "mastra",
    runStatus: "running",
    phase: "waiting_for_recovery",
    waitingFor: "approval",
    resumable: false,
    resumeKind: null,
    contentAvailable: false,
    reason: { kind: "fixed", code: "waiting_for_recovery" },
  };
  const accepts = (value: unknown) =>
    isAgentRunResumeResponse("agent_run_interrupted_status", value);

  it("Mastra の回収待ちは承認・質問・待ちなしを通す", () => {
    for (const waitingFor of ["approval", "user_question", null])
      expect(accepts({ ...recovery, waitingFor })).toBe(true);
  });

  it("Mastra の回収待ちには本文・質問文を含められない", () => {
    for (const key of ["content", "userMessage", "question", "activityAt"])
      expect(
        accepts({ ...recovery, waitingFor: "user_question", [key]: "text" }),
      ).toBe(false);
    expect(accepts({ ...recovery, contentAvailable: true })).toBe(false);
    expect(
      accepts({
        ...recovery,
        runStatus: "finalizing",
        phase: "waiting_for_save_replay",
      }),
    ).toBe(false);
  });

  it("未完了の破棄可は依頼文を保存した回収待ちの 3 状態だけで真を許す", () => {
    const discardable = {
      ...recovery,
      waitingFor: null,
      userMessageComplete: true,
      canDiscardUnfinished: true,
    };
    for (const runStatus of ["running", "waiting_user", "waiting_approval"])
      expect(accepts({ ...discardable, runStatus })).toBe(true);
    for (const change of [
      { canDiscardUnfinished: false },
      { userMessageComplete: false },
      { runStatus: "finalizing" },
      { runStatus: "interrupted", phase: "not_resumable" },
      { activityAt: "2026-12-03 03:00:00" },
    ])
      expect(accepts({ ...discardable, ...change })).toBe(false);
  });

  it.each([
    ["応答前", { resumeKind: "before_response" }, true],
    [
      "応答前・承認待ち",
      { resumeKind: "before_response", waitingFor: "approval" },
      false,
    ],
    [
      "応答前・本文なし",
      { resumeKind: "before_response", contentAvailable: false },
      false,
    ],
    ["バッチ再開", { resumeKind: "batch_resume" }, true],
    [
      "バッチ再開・承認待ち",
      { resumeKind: "batch_resume", waitingFor: "approval" },
      true,
    ],
    [
      "バッチ再開・質問待ち",
      { resumeKind: "batch_resume", waitingFor: "user_question" },
      false,
    ],
    [
      "バッチ再開・本文なし",
      { resumeKind: "batch_resume", contentAvailable: false },
      false,
    ],
    ["再開不可", { ...notResumable, resumeKind: null }, true],
    [
      "Mastra の破棄専用の起点",
      {
        ...notResumable,
        resumeKind: null,
        originRoute: "mastra",
        contentAvailable: false,
      },
      true,
    ],
    [
      "Mastra を再開",
      { resumeKind: "before_response", originRoute: "mastra" },
      false,
    ],
    [
      "未知の起点",
      {
        ...notResumable,
        resumeKind: null,
        originRoute: "other",
        contentAvailable: false,
      },
      false,
    ],
    [
      "再開不可・承認待ち",
      { ...notResumable, resumeKind: null, waitingFor: "approval" },
      true,
    ],
    [
      "再開不可・質問待ち",
      { ...notResumable, resumeKind: null, waitingFor: "user_question" },
      true,
    ],
    [
      "再開不可・応答前",
      { ...notResumable, resumeKind: "before_response" },
      false,
    ],
    [
      "再開不可・バッチ再開",
      { ...notResumable, resumeKind: "batch_resume" },
      false,
    ],
    ["再開可能なのに null", { resumeKind: null }, false],
    [
      "resumable と phase が不一致",
      { resumable: false, resumeKind: "before_response" },
      false,
    ],
    ["resumeKind が欠落", {}, false],
    ["resumeKind が未知の語", { resumeKind: "unknown" }, false],
  ] as const)("%s", (_name, fields, accepted) => {
    expect(
      isAgentRunResumeResponse("agent_run_interrupted_status", {
        ...status,
        ...fields,
      }),
    ).toBe(accepted);
  });
});

it("履歴切断の対象 ID は close に限って省略または有効な文字列を受け付ける", () => {
  const command = "agent_run_close_after_preserve";
  const input = { ...operation, historyCutMessageId: "x".repeat(512) };
  expect(parseAgentRunResumeRequest(command, operation)).toEqual(operation);
  expect(parseAgentRunResumeRequest(command, input)).toEqual(input);
  for (const historyCutMessageId of [
    null,
    undefined,
    1,
    {},
    "",
    " id",
    "id ",
    "x".repeat(513),
  ]) {
    expect(
      parseAgentRunResumeRequest(command, {
        ...operation,
        historyCutMessageId,
      }),
    ).toBeUndefined();
  }
  const get = vi.fn(() => "cut");
  expect(
    parseAgentRunResumeRequest(
      command,
      Object.defineProperty({ ...operation }, "historyCutMessageId", { get }),
    ),
  ).toBeUndefined();
  expect(get).not.toHaveBeenCalled();
  expect(
    parseAgentRunResumeRequest(command, {
      ...input,
      originUserCreatedAt: "時刻",
    }),
  ).toBeUndefined();
  for (const [other, request] of [
    ["agent_run_interrupted_status", scope],
    ["agent_run_interrupted_content", target],
    ["agent_run_resume", resume],
  ] as const) {
    expect(
      parseAgentRunResumeRequest(other, {
        ...request,
        historyCutMessageId: "cut",
      }),
    ).toBeUndefined();
  }
});

it("interrupted status は Mastra の active 判定を行単体で返す", () => {
  expect(
    isAgentRunResumeResponse("agent_run_interrupted_status", {
      status: "mastra_active",
    }),
  ).toBe(true);
  expect(
    isAgentRunResumeResponse("agent_run_interrupted_status", {
      status: "mastra_active",
      runId: "private-run",
    }),
  ).toBe(false);
  expect(
    isAgentRunResumeResponse("agent_run_interrupted_content", {
      status: "mastra_active",
    }),
  ).toBe(false);
});

it("interrupted status は unavailable と mastra_active の識別情報を対で許す", () => {
  const validate = (value: unknown) =>
    isAgentRunResumeResponse("agent_run_interrupted_status", value);
  for (const status of ["unavailable", "mastra_active"]) {
    expect(validate({ status, runId: "private-run", version: 2 })).toBe(true);
    for (const invalid of [
      { status, runId: "private-run" },
      { status, version: 2 },
      { status, runId: "private-run", version: 2, extra: true },
      { status, runId: 3, version: 2 },
      { status, runId: "private-run", version: "2" },
    ])
      expect(validate(invalid)).toBe(false);
  }
  expect(
    validate({ status: "refused", runId: "private-run", version: 2 }),
  ).toBe(false);
  expect(
    isAgentRunResumeResponse("agent_run_interrupted_content", {
      status: "unavailable",
      runId: "private-run",
      version: 2,
    }),
  ).toBe(false);
});

it("再開応答には閉じた理由語と、起点・turn の引数だけを許す", () => {
  const valid = (value: unknown) =>
    isAgentRunResumeResponse("agent_run_resume", value);
  for (const status of ["conflict", "unavailable", "not_resumable"]) {
    expect(valid({ status })).toBe(true);
    expect(valid({ status, detail: "本文" })).toBe(false);
  }
  expect(valid({ status: "blocked", reason: "endpoint_changed" })).toBe(true);
  expect(valid({ status: "blocked", reason: "内部の URL" })).toBe(false);
  expect(valid({ status: "blocked", reason: "ai_policy", key: "秘密" })).toBe(
    false,
  );
  const ref = { id: "message", createdAt: "2026-12-04T00:00:00.000Z" };
  const bundle = {
    userMessage: { ...ref, content: "作者の依頼", mentionedSceneIds: [] },
    assistantMessage: ref,
    turn: {
      activeSceneId: null,
      effectiveSceneId: null,
      mentionedSceneIds: [],
      mentionedCodexIds: [],
      commandInstruction: null,
    },
  };
  const claimed = { status: "claimed", runId: "run", version: 2, bundle };
  expect(valid(claimed)).toBe(true);
  expect(valid({ ...claimed, version: -1 })).toBe(false);
  expect(valid({ ...claimed, bundle: { ...bundle, capability: "権限" } })).toBe(
    false,
  );
  expect(
    valid({
      ...claimed,
      bundle: { ...bundle, assistantMessage: { ...ref, content: "本文" } },
    }),
  ).toBe(false);
  expect(
    valid({
      ...claimed,
      bundle: { ...bundle, turn: { ...bundle.turn, endpoint: "内部の URL" } },
    }),
  ).toBe(false);
});

describe("claimed の保存済み batch", () => {
  const ref = { id: "message", createdAt: "2026-12-04T00:00:00.000Z" };
  const bundle = {
    userMessage: { ...ref, content: "作者の依頼", mentionedSceneIds: [] },
    assistantMessage: ref,
    turn: {
      activeSceneId: null,
      effectiveSceneId: null,
      mentionedSceneIds: [],
      mentionedCodexIds: [],
      commandInstruction: null,
    },
  };
  const valid = (bundle: unknown) =>
    isAgentRunResumeResponse("agent_run_resume", {
      status: "claimed",
      runId: "run",
      version: 2,
      bundle,
    });
  const batch: AgentRunResumeBatch = {
    turns: [],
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
    phase: "awaiting_response",
    savedLimits: { tokenBudget: 1, maxToolCalls: 1, maxUserQuestions: 1 },
  };
  const thinking = { thinking: "考え", signature: "署名" };
  const tool = { id: "call-1", name: "search", input: { query: ["名前"] } };
  const result = {
    toolUseId: tool.id,
    content: "本文",
    isError: false,
    summary: "概要",
    tokensUsed: 0,
  };
  const turn = {
    executionId: "response-1",
    text: "",
    thinkingBlocks: [thinking],
    toolUses: [tool],
    results: [result],
  };
  const withTurn = (turn: unknown) => ({ ...batch, turns: [turn] });

  it("最小の batch と複数の turn・思考・結果を持つ batch を受理する", () => {
    expect(valid({ ...bundle, batch })).toBe(true);
    const second = { ...tool, id: "call-2" };
    const third = { ...tool, id: "call-3" };
    expect(
      valid({
        ...bundle,
        batch: {
          ...batch,
          turns: [
            {
              ...turn,
              thinkingBlocks: [thinking, { ...thinking, signature: "署名2" }],
              toolUses: [tool, second],
              results: [
                result,
                { ...result, toolUseId: second.id, tokensUsed: 2 },
              ],
            },
            { ...turn, toolUses: [third], results: [] },
          ],
          phase: "batch",
          savedLimits: AGENT_RUN_START_LIMIT_CEILINGS,
        },
      }),
    ).toBe(true);
  });

  it.each([
    ["batch 付き bundle の未知キー", { ...bundle, batch, extra: true }],
    ["bundle の必須キー欠落", { batch }],
    ["null の batch", { ...bundle, batch: null }],
    ["undefined の batch", { ...bundle, batch: undefined }],
  ])("%s を拒否する", (_label, candidate) => {
    expect(valid(candidate)).toBe(false);
  });

  it.each([
    ["batch の未知キー", { ...batch, extra: true }],
    ["turn の未知キー", withTurn({ ...turn, extra: true })],
    ["turn の executionId 欠け", withTurn({ ...turn, executionId: undefined })],
    ["turn の executionId が空", withTurn({ ...turn, executionId: "" })],
    [
      "turn の executionId が文字列でない",
      withTurn({ ...turn, executionId: 1 }),
    ],
    [
      "thinking の未知キー",
      withTurn({ ...turn, thinkingBlocks: [{ ...thinking, extra: true }] }),
    ],
    [
      "toolUse の未知キー",
      withTurn({ ...turn, toolUses: [{ ...tool, extra: true }] }),
    ],
    [
      "result の未知キー",
      withTurn({ ...turn, results: [{ ...result, extra: true }] }),
    ],
    [
      "counters の未知キー",
      { ...batch, counters: { ...batch.counters, extra: true } },
    ],
    [
      "savedLimits の未知キー",
      { ...batch, savedLimits: { ...batch.savedLimits, extra: true } },
    ],
    [
      "空の署名",
      withTurn({ ...turn, thinkingBlocks: [{ ...thinking, signature: "" }] }),
    ],
    ["空の toolUse ID", withTurn({ ...turn, toolUses: [{ ...tool, id: "" }] })],
    [
      "空の toolUse 名",
      withTurn({ ...turn, toolUses: [{ ...tool, name: "" }] }),
    ],
    [
      "不正な counters の入れ子",
      {
        ...batch,
        counters: {
          ...batch.counters,
          ir: { ...batch.counters.ir, extra: true },
        },
      },
    ],
    [
      "counters の負数",
      { ...batch, counters: { ...batch.counters, totalTokens: -1 } },
    ],
    ["counters の欠落", { ...batch, counters: { totalCalls: 0 } }],
    [
      "counters の型違い",
      { ...batch, counters: { ...batch.counters, totalCalls: "0" } },
    ],
    ["配列以外の turns", { ...batch, turns: {} }],
    ["穴のある配列", { ...batch, turns: Array<unknown>(1) }],
  ])("%s を拒否する", (_label, candidate) => {
    expect(valid({ ...bundle, batch: candidate })).toBe(false);
  });

  it.each(["basis", "exposure", "contentOmitted"])(
    "result に %s がある batch を拒否する",
    (key) => {
      const candidate = withTurn({
        ...turn,
        results: [{ ...result, [key]: [] }],
      });
      expect(valid({ ...bundle, batch: candidate })).toBe(false);
    },
  );

  it.each([[[]], [null], [42]])(
    "toolUses の input が %j の batch を拒否する",
    (input) => {
      const candidate = withTurn({ ...turn, toolUses: [{ ...tool, input }] });
      expect(valid({ ...bundle, batch: candidate })).toBe(false);
    },
  );

  it.each(["question", "terminal", "unknown"])(
    "phase が %s の batch を拒否する",
    (phase) => {
      expect(valid({ ...bundle, batch: { ...batch, phase } })).toBe(false);
    },
  );

  it.each(Object.entries(AGENT_RUN_START_LIMIT_CEILINGS))(
    "savedLimits の %s の上限超過・0・非整数を拒否する",
    (key, ceiling) => {
      for (const value of [ceiling + 1, 0, 0.5]) {
        const savedLimits = { ...batch.savedLimits, [key]: value };
        expect(valid({ ...bundle, batch: { ...batch, savedLimits } })).toBe(
          false,
        );
      }
    },
  );

  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    "tokensUsed が %s の batch を拒否する",
    (tokensUsed) => {
      const candidate = withTurn({
        ...turn,
        results: [{ ...result, tokensUsed }],
      });
      expect(valid({ ...bundle, batch: candidate })).toBe(false);
    },
  );

  it("turns と各 turn の toolUses は台帳の件数上限まで受理する", () => {
    const turns = Array.from({ length: AGENT_RUN_LEDGER_MAX_ENTRIES }, () => ({
      ...turn,
      toolUses: [],
      results: [],
    }));
    const toolUses = Array.from(
      { length: AGENT_RUN_LEDGER_MAX_ENTRIES },
      (_, index) => ({
        ...tool,
        id: `call-${index + 1}`,
      }),
    );
    expect(valid({ ...bundle, batch: { ...batch, turns } })).toBe(true);
    expect(valid({ ...bundle, batch: withTurn({ ...turn, toolUses }) })).toBe(
      true,
    );
    expect(
      valid({ ...bundle, batch: { ...batch, turns: [...turns, turn] } }),
    ).toBe(false);
    expect(
      valid({
        ...bundle,
        batch: withTurn({ ...turn, toolUses: [...toolUses, tool] }),
      }),
    ).toBe(false);
  });
});
