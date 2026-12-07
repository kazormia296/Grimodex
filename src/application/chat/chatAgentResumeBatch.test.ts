import { expect, it } from "vitest";
import { agentResumeBatch } from "./__fixtures__/agentResumeBatch";
import {
  isPartialAssistant,
  prepareBatchResume,
  previousAssistantText,
} from "./chatAgentResumeBatch";

it.each([
  [undefined, false],
  [null, false],
  ["null", false],
  ["{", false],
  ['[{"resuming":true}]', false],
  ['{"resuming":"1"}', false],
  ['{"resuming":false}', false],
  ['{"stopped":true}', false],
  ['{"stop_reason":"approval_timeout"}', true],
  ['{"resuming":true}', true],
  ['{"resuming":1}', true],
] as const)("部分保存の判定 %s", (metadata, expected) => {
  expect(isPartialAssistant(metadata)).toBe(expected);
});

it("保存された本文を優先し、本文がなければ応答を空行でつなぐ", () => {
  const batch = agentResumeBatch();
  const first = batch.turns[0]!;
  batch.turns.push({ ...first, text: "" }, { ...first, text: "次の応答" });
  expect(previousAssistantText("保存済み", batch)).toBe("保存済み");
  expect(previousAssistantText("", batch)).toBe("応答の途中\n\n次の応答");
  expect(previousAssistantText(undefined, { ...batch, turns: [] })).toBe("");
});

it("保存された応答・厳しい方の上限・各カウンタを再開に渡す", () => {
  const batch = agentResumeBatch({ phase: "awaiting_response" });
  batch.turns.push({
    ...batch.turns[0]!,
    executionId: "last-execution",
    text: "最後の応答",
  });
  batch.counters.research.callCount = 3;
  batch.counters.uiOperations.attempts = 4;
  batch.counters.ir = { calls: 5, chars: 60 };
  const limits = { tokenBudget: 2_000, maxToolCalls: 4 };
  const texts = {
    callLimitMessage: "calls",
    tokenBudgetMessage: "tokens",
    userQuestionLimitMessage: "questions",
  };
  expect(prepareBatchResume(batch, limits, texts)).toMatchObject({
    tokenBudget: 1_000,
    maxToolCalls: 4,
    maxUserQuestions: 3,
    parentAuditExecutionId: "last-execution",
    research: { callCount: 3 },
    uiOperations: { attempts: 4 },
    ir: { calls: 5, chars: 60 },
    messages: [
      { role: "assistant", content: "応答の途中" },
      { role: "assistant", content: "最後の応答" },
    ],
    resume: { tokensIn: 20, tokensOut: 10, cost: 0.25 },
  });
  expect(
    prepareBatchResume({ ...batch, turns: [] }, limits, texts)
      .parentAuditExecutionId,
  ).toBeNull();
});
