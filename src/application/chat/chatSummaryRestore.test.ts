import { expect, it } from "vitest";
import type { ChatMessage, ChatSummary } from "@/features/chat/chatTypes";
import { splitStaleSummaries } from "@/features/chat/conversationHistory";
import { restoreSummarizedRows } from "./chatSummaryRestore";

const row = (id: string, isSummarized: number): ChatMessage => ({
  id,
  sessionId: "session",
  role: "assistant",
  content: id,
  createdAt: "2026-01-01T00:00:00.000Z",
  isSummarized,
});

const summary = (
  generation: number,
  sourceMsgCount: number,
  sourceMessageIds: string[],
) =>
  ({
    id: `s${generation}`,
    sessionId: "session",
    summary: `要約${generation}`,
    generation,
    sourceMsgCount,
    sourceMessageIds,
  }) as ChatSummary;

/** 元の行数が 0 の要約は、どの行が元かを持たない。"old" がその元の行。 */
const unrecorded = summary(1, 0, []);
const shown = [row("old", 1), row("later", 1), row("recent", 0)];

it.each([
  ["要約も保存した印も外れた行", [unrecorded], 0],
  [
    "元の行が足りない要約の、残った行",
    [unrecorded, summary(2, 2, ["later"])],
    1,
  ],
] as const)(
  "元の行数が 0 の要約が残る会話では、%sだけを要約前に戻す",
  (_, summaries, savedMark) => {
    const restored = restoreSummarizedRows(
      shown,
      splitStaleSummaries([...summaries]),
      [row("old", 1), row("later", savedMark), row("recent", 0)],
    );
    expect(restored.map(({ id, isSummarized }) => [id, isSummarized])).toEqual([
      ["old", 1],
      ["later", 0],
      ["recent", 0],
    ]);
  },
);

it("元の行数が 0 の要約と保存した印がそろっていれば、一覧を変えない", () => {
  expect(
    restoreSummarizedRows(shown, splitStaleSummaries([unrecorded]), shown),
  ).toBe(shown);
});
