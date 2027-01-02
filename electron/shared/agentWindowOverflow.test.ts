import { expect, it, vi } from "vitest";
import {
  cacheTokenCounts,
  getWindowOverflowTokens,
  shortenLargestReadResult,
} from "./agentWindowOverflow.js";

const MARKER = "...[truncated: 窓に入る分だけ]";
const length = (text: string) => text.length;
/** 道具を 1 件ずつ呼んだ会話。結果は奇数の行に入る。 */
const conversation = (...results: [name: string, content: string][]) =>
  results.flatMap(([name, content], index) => [
    {
      role: "assistant",
      content: "x".repeat(5_000),
      toolUses: [{ id: `tool-${index}`, name }],
    },
    { role: "tool_result", content, toolUseId: `tool-${index}` },
  ]);
const contents = (messages: readonly { content: string }[] | null) =>
  messages?.filter((_, index) => index % 2).map(({ content }) => content);

it("一番大きい読みの結果だけを、超えた分より多めに短くする", () => {
  const messages = conversation(
    ["get_scene", "a".repeat(900)],
    ["run_research", "b".repeat(1_000)],
  );
  const shortened = shortenLargestReadResult(messages, 300, length)!;
  expect(shortened.slice(0, 3)).toEqual(messages.slice(0, 3));
  expect(shortened[3]).toEqual({
    ...messages[3],
    content: "b".repeat(636) + MARKER,
  });
  // 1 件を全部外しても足りない時は印だけを残し、次の呼出しで次に大きい結果を切る。
  const emptied = shortenLargestReadResult(messages, 1_500, length)!;
  expect(contents(emptied)).toEqual(["a".repeat(900), MARKER]);
  expect(contents(shortenLargestReadResult(emptied, 500, length))).toEqual([
    "a".repeat(336) + MARKER,
    MARKER,
  ]);
});

it("書込みの受領、利用者の答え、分からない道具、短い結果は切らない", () => {
  const long = "x".repeat(2_000);
  const kept: [string, string][] = [
    ["create_codex_entry", long],
    ["apply_ai_tree_plan", long],
    ["ask_user", long],
    ["run_app_command", long],
    ["unknown_tool", long],
    ["search_codex", "x".repeat(64)],
  ];
  expect(
    shortenLargestReadResult(conversation(...kept), 100, length),
  ).toBeNull();
  expect(
    contents(
      shortenLargestReadResult(
        conversation(...kept, ["search_codex", "x".repeat(500)]),
        100,
        length,
      ),
    ),
  ).toEqual([...kept.map(([, content]) => content), "x".repeat(336) + MARKER]);
});

it("同じ id を別の道具で使い回した時は、直前の呼出しの道具で見る", () => {
  const messages = conversation(
    ["get_scene", "a".repeat(500)],
    ["create_snippet", "b".repeat(900)],
  ).map((row) => ({
    ...row,
    ...(row.toolUseId !== undefined && { toolUseId: "same" }),
    ...(row.toolUses && {
      toolUses: row.toolUses.map(({ name }) => ({ id: "same", name })),
    }),
  }));
  expect(contents(shortenLargestReadResult(messages, 100, length))).toEqual([
    "a".repeat(336) + MARKER,
    "b".repeat(900),
  ]);
});

it("同じ文字列は 1 回だけ数える", () => {
  const countTokens = vi.fn(length);
  const count = cacheTokenCounts(countTokens);
  expect([count("本文"), count(""), count("本文"), count("")]).toEqual([
    2, 0, 2, 0,
  ]);
  expect(countTokens).toHaveBeenCalledTimes(2);
});

it("数え方がどれだけずれても、繰り返せば必ず終わる", () => {
  // 後ろほど軽く、前ほど重い結果。切っても思ったほど減らない。
  const weigh = (text: string) =>
    [...text].reduce((sum, char) => sum + (char === "重" ? 40 : 1), 0);
  for (const countTokens of [weigh, () => 1_000]) {
    let messages = conversation([
      "get_scene",
      "重".repeat(50) + "x".repeat(2_000),
    ]);
    let count = 0;
    for (; count < 1_000; count += 1) {
      const next = shortenLargestReadResult(messages, 1, countTokens);
      if (!next) break;
      messages = next as typeof messages;
    }
    const [content] = contents(messages)!;
    expect(content === MARKER || countTokens(content!) <= 64).toBe(true);
    expect(count).toBeLessThan(200);
  }
});

it("サロゲートの片方だけを残さない", () => {
  for (const excess of [1, 2])
    expect(
      contents(
        shortenLargestReadResult(
          conversation(["get_scene", "😀".repeat(500)]),
          excess,
          length,
        ),
      ),
    ).toEqual(["😀".repeat(467) + MARKER]);
});

it("窓の超過でない失敗は 0 とする", () => {
  expect(getWindowOverflowTokens(new Error("network"))).toBe(0);
});
