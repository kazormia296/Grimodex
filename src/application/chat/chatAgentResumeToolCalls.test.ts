import { expect, it } from "vitest";
import type { ToolCallRecord } from "@/features/chat/agent/agentTypes";
import { mergeResumeToolCalls } from "./chatAgentResumeToolCalls";

function record(
  name: string,
  params: Record<string, unknown> = {},
): ToolCallRecord {
  return { name, params, resultSummary: name, tokensUsed: 1 };
}

it("引数のキー順に依らず照合し、同じ引数で実行した別の記録と片側だけの記録を残す", () => {
  const params = { nested: [{ b: 2, a: 1 }, "x"], query: "q" };
  const stored = record("tool", params);
  const first = { ...stored, undoId: "first" };
  const second = { ...stored, undoId: "second" };
  const rebuilt = record("tool", { query: "q", nested: [{ a: 1, b: 2 }, "x"] });
  const differentArray = record("tool", {
    ...params,
    nested: ["x", { a: 1, b: 2 }],
  });
  expect(
    mergeResumeToolCalls(
      [
        record("batch only"),
        { ...rebuilt, resultSummary: "fixed one", tokensUsed: 0 },
        differentArray,
        { ...rebuilt, resultSummary: "fixed two" },
      ],
      JSON.stringify({ tool_calls: [first, record("row only"), second] }),
    ),
  ).toEqual([
    record("batch only"),
    { ...first, resultSummary: "fixed one" },
    record("row only"),
    differentArray,
    { ...second, resultSummary: "fixed two" },
  ]);
});

it("後続の一致を失う位置の重複を照合しない", () => {
  const repeated = record("same");
  const anchor = record("anchor");
  const stored = { ...repeated, undoId: "after anchor" };
  expect(
    mergeResumeToolCalls(
      [repeated, anchor, repeated],
      JSON.stringify({ tool_calls: [anchor, stored] }),
    ),
  ).toEqual([repeated, anchor, stored]);
});

it.each([undefined, "{", '{"tool_calls":{}}', '{"tool_calls":[null,{},[]]}'])(
  "行に使える記録がなければ batch の記録を使う %j",
  (metadata) => {
    const rebuilt = [record("tool")];
    expect(mergeResumeToolCalls(rebuilt, metadata)).toEqual(rebuilt);
  },
);
