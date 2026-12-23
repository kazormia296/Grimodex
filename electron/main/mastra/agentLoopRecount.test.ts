import { describe, expect, it } from "vitest";
import { recountAgentLoopState } from "./agentLoopRecount.js";
import {
  createAgentLoopRuleState,
  insertLimitMessage,
  recordToolResultTokens,
  recordToolUsesForResponse,
} from "./agentLoopRules.js";
import type { SavedMastraStep } from "./durableMemoryHistory.js";

const limits = { maxToolCalls: 3, maxUserQuestions: 3, tokenBudget: 100 };
const tool = "get_scene";
const question = "ask_user";

function step(stepNumber: number, ...names: string[]): SavedMastraStep {
  return {
    runId: "run",
    projectId: "project",
    chatSessionId: "session",
    turnId: "turn",
    stepNumber,
    sdkMessageId: `message-${stepNumber}`,
    calls: names.map((toolName, index) => ({
      toolCallId: `call-${index}`,
      toolName,
      args: {},
      result: "ok",
    })),
  };
}

const mixed = step(1, tool, question);
const afterNotice = step(3, question, tool);

describe("recountAgentLoopState", () => {
  it.each([
    { name: "道具 -1", steps: [mixed, step(2, tool)], k: null },
    { name: "道具 ±0", steps: [mixed, step(2, tool, tool)], k: null },
    { name: "道具 +1", steps: [mixed, step(2, tool, tool, tool)], k: null },
    { name: "質問 -1", steps: [mixed, step(2, question)], k: null },
    { name: "質問 ±0", steps: [mixed, step(2, question, question)], k: null },
    {
      name: "質問 +1",
      steps: [mixed, step(2, question, question, question)],
      k: null,
    },
    {
      name: "道具上限の知らせ付き送信で応答未保存",
      steps: [mixed, step(2, tool, tool)],
      k: 3,
    },
    {
      name: "質問上限の知らせ以降も保存",
      steps: [mixed, step(2, question, question), afterNotice, step(4, tool)],
      k: 3,
    },
    {
      name: "トークン上限到達、次の送信前",
      steps: [mixed, step(2, tool)],
      overrides: { tokenBudget: 10 },
      k: null,
    },
    {
      name: "limit_tokens の知らせ後に保存",
      steps: [mixed, step(2, tool), afterNotice],
      overrides: { tokenBudget: 10 },
      k: 3,
    },
    {
      name: "道具上限 0、最初の応答を保存",
      steps: [mixed],
      overrides: { maxToolCalls: 0 },
      k: 1,
    },
    {
      name: "質問上限 0、最初の応答未保存",
      steps: [],
      overrides: { maxUserQuestions: 0 },
      k: 1,
    },
    { name: "最初の送信前", steps: [], k: null },
  ])("持ち主と一致: $name", ({ steps, k, overrides }) => {
    const bounds = { ...limits, ...overrides };
    let owner = createAgentLoopRuleState(bounds);
    for (const saved of steps) {
      if (!owner.limitMessageInserted) owner = insertLimitMessage(owner);
      owner = recordToolUsesForResponse(
        owner,
        "tool_use",
        saved.calls.map((call) => call.toolName),
      );
      owner = recordToolResultTokens(owner, 5);
    }
    if (k === steps.length + 1) owner = insertLimitMessage(owner);

    const input = {
      steps,
      limits: bounds,
      tokensUsed: owner.tokensUsed,
      limitNoticeSend: k,
    };
    const before = structuredClone(input);
    expect(recountAgentLoopState(input)).toEqual(owner);
    expect(input).toEqual(before);
  });

  it("失敗・切り詰め・停止で飛ばした結果も、段をまたいで再利用した ID も数える", () => {
    const batch = step(2, tool, question, tool);
    const results = [
      { type: "error-text", value: "failed" },
      "...[truncated: 元 30 tokens]",
      "skipped due to stop",
    ];
    const calls = batch.calls.map((call, i) => ({
      ...call,
      result: results[i],
    }));
    expect(
      recountAgentLoopState({
        steps: [mixed, { ...batch, calls }],
        limits,
        tokensUsed: 7,
        limitNoticeSend: null,
      }),
    ).toMatchObject({ totalCalls: 3, userQuestionCalls: 2, aborted: false });
  });

  const history = { steps: [mixed], limits, limitNoticeSend: null };
  it.each(["7", null, undefined, -1, NaN, Infinity, 1.5])(
    "拒否: tokensUsed が %o",
    (tokensUsed) => {
      expect(() =>
        recountAgentLoopState({ ...history, tokensUsed: tokensUsed as number }),
      ).toThrow("MASTRA_MEMORY_REENTRY_HISTORY_INVALID");
    },
  );

  it("tokensUsed が欠けていると従来どおり undefined を返す", () => {
    // @ts-expect-error 保存値に必須キーがない場合を再現する
    const state = recountAgentLoopState(history);
    expect(state).toHaveProperty("tokensUsed", undefined);
  });

  it.each([0, 7, limits.tokenBudget + 1, Number.MAX_SAFE_INTEGER + 1])(
    "tokensUsed が非負整数ならそのまま復元する: %i",
    (tokensUsed) => {
      expect(recountAgentLoopState({ ...history, tokensUsed }).tokensUsed).toBe(
        tokensUsed,
      );
    },
  );

  const full = step(1, tool, tool, tool);
  const duplicate = { ...mixed, calls: [mixed.calls[0], mixed.calls[0]] };
  it.each([
    { name: "k < 1", steps: [mixed], k: 0, maxToolCalls: 0 },
    { name: "k > 段数 + 1", steps: [full], k: 3 },
    { name: "k が整数でない", steps: [full], k: 1.5 },
    { name: "上限未到達で知らせ", steps: [mixed], k: 2 },
    { name: "道具上限後の知らせなし", steps: [full, step(2, tool)], k: null },
    {
      name: "質問上限後の知らせが遅い",
      steps: [step(1, question, question, question), step(2, tool)],
      k: 3,
    },
    { name: "上限 0 で知らせなし", steps: [mixed], k: null, maxToolCalls: 0 },
    { name: "段の欠け", steps: [mixed, step(3, tool)], k: null },
    { name: "段の重複", steps: [mixed, mixed], k: null },
    { name: "段の入れ替わり", steps: [step(2, tool), mixed], k: null },
    { name: "知らせ後の空の段", steps: [full, step(2)], k: 2 },
    { name: "同じ段の ID 重複", steps: [duplicate], k: null },
  ])("拒否: $name", ({ steps, k, maxToolCalls = limits.maxToolCalls }) => {
    expect(() =>
      recountAgentLoopState({
        steps,
        limits: { ...limits, maxToolCalls },
        tokensUsed: 0,
        limitNoticeSend: k,
      }),
    ).toThrow("MASTRA_MEMORY_REENTRY_HISTORY_INVALID");
  });
});
