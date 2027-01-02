import { describe, expect, it } from "vitest";
import type { ContextDecision } from "@/features/ai-context/types";
import type { ChatSummary } from "../../chatTypes";
import { MISSING_FROM_SUMMARY } from "../types";
import { collectConversationSummary } from "./conversationSummarySource";

type Kind = "complete" | "cut" | "empty";

/** 世代ごとに 1 つの要約。元の返答は `a<世代>-<番号>`。 */
const summaries = (kinds: readonly Kind[], sourceCount = 1): ChatSummary[] =>
  kinds.map((kind, index) => {
    const generation = index + 1;
    const header = `<!-- gen=${generation} source_msg_count=${sourceCount} last_msg_id=a generated_at=b${kind === "cut" ? " cut=1" : ""} -->`;
    return {
      id: String(generation),
      sessionId: "session-1",
      summary:
        kind === "empty" ? header : `${header}\n\n${generation} 世代目の要約`,
      sourceMessageIds: Array.from(
        { length: sourceCount },
        (_, n) => `a${generation}-${n + 1}`,
      ),
      sourceMsgCount: sourceCount,
      generation,
      createdAt: `2026-01-${String(generation).padStart(2, "0")}T00:00:00.000Z`,
    };
  });

async function collect(
  rows: ChatSummary[],
  messages: { id: string; isSummarized?: number }[] = [],
) {
  const decisions: ContextDecision[] = [];
  const text = await collectConversationSummary(
    { sessionId: "session-1", messages },
    async () => rows,
    [],
    decisions,
  );
  return { text, decisions };
}

describe("送る要約に入っていない返答の記録", () => {
  it.each<[string, Kind[], number]>([
    ["切れていない要約だけ", ["complete", "complete", "complete"], 0],
    ["切れた要約が 2 つまで", ["cut", "cut"], 0],
    ["切れた要約が 3 つ続く", ["cut", "cut", "cut"], 2],
    ["切れた要約が 4 つ続く", ["cut", "cut", "cut", "cut"], 4],
    [
      "切れていない要約の後に、切れた要約が 3 つ続く",
      ["complete", "cut", "cut", "cut"],
      2,
    ],
    [
      "切れた要約が 3 つ続いた後に、切れていない要約ができる",
      ["cut", "cut", "cut", "complete"],
      2,
    ],
    ["本文の無い要約だけ", ["empty"], 2],
    [
      "本文の無い要約の後に、切れていない要約ができる",
      ["empty", "complete"],
      2,
    ],
    ["切れていない要約の後に、本文の無い要約がある", ["complete", "empty"], 2],
  ])("%s時の数", async (_, kinds, count) => {
    const { decisions } = await collect(summaries(kinds, 2));
    expect(decisions).toEqual(
      count
        ? [
            {
              key: "conversation:older-replies",
              status: "excluded",
              reason: MISSING_FROM_SUMMARY,
              tokensBefore: 0,
              tokensAfter: 0,
              count,
            },
          ]
        : [],
    );
  });

  it("原文を送る返答は数えず、畳んだままの返答は数える", async () => {
    const rows = summaries(["cut", "cut", "cut"], 2);
    const counts = async (isSummarized: number) =>
      (await collect(rows, [{ id: "a1-1", isSummarized }])).decisions.map(
        ({ count }) => count,
      );
    expect(await counts(0)).toEqual([1]);
    expect(await counts(1)).toEqual([2]);
    expect(
      (await collect(rows, [{ id: "a1-1" }, { id: "a1-2" }])).decisions,
    ).toEqual([]);
  });

  it("原文と重なる要約があっても、ほかの要約に入っていない返答を数える", async () => {
    const rows = summaries(["cut", "cut", "cut", "complete"], 2);
    const messages = [{ id: "a2-1" }, { id: "a2-2" }];
    const { text, decisions } = await collect(rows, messages);
    expect(text).toBe(rows[3]!.summary);
    // 4 つ目が引き継ぐのは 2 つ目と 3 つ目だけなので、1 つ目の 2 件が抜ける。
    expect(decisions).toMatchObject([{ count: 2 }]);
  });

  it("もともと抜けている返答があっても、原文と重なる要約は外す", async () => {
    const rows = summaries(["cut", "cut", "cut", "cut"], 2);
    const messages = [{ id: "a4-1" }, { id: "a4-2" }];
    const { text, decisions } = await collect(rows, messages);
    expect(text).toBe(`${rows[1]!.summary}\n\n${rows[2]!.summary}`);
    expect(decisions).toMatchObject([{ count: 2 }]);
  });

  it("元の返答が分からない要約は、原文と重なると見なさずに送る", async () => {
    const rows = summaries(["complete"]);
    Object.assign(rows[0]!, { sourceMessageIds: [], sourceMsgCount: 0 });
    expect((await collect(rows, [{ id: "a1-1" }])).text).toBe(rows[0]!.summary);
  });

  it("元の返答を削除して使わなくなった要約の分は数えない", async () => {
    const rows = summaries(["cut", "cut", "cut", "cut"], 2);
    // 4 つ目の要約の元の返答を 1 つ削除した。残る 3 つのうち、1 つ目だけを送らない。
    rows[3]!.sourceMessageIds.pop();
    expect((await collect(rows)).decisions).toMatchObject([{ count: 2 }]);
    // 2 つ目の元の返答も削除すると、送らない要約は無くなる。
    rows[1]!.sourceMessageIds.pop();
    expect((await collect(rows)).decisions).toEqual([]);
  });

  it("元の返答が分からない要約の分は数えない", async () => {
    const rows = summaries(["cut", "cut", "cut", "cut"]);
    expect((await collect(rows)).decisions).toMatchObject([{ count: 2 }]);
    Object.assign(rows[0]!, { sourceMessageIds: [], sourceMsgCount: 0 });
    expect((await collect(rows)).decisions).toMatchObject([{ count: 1 }]);
  });

  it("一覧の印の行で送る要約の分は数えない", async () => {
    // 3 つ目と同じ世代の要約を別の窓で作り、この窓の一覧には、その印の行が無い。
    const rows = summaries(["cut", "cut", "cut", "cut"]);
    rows[3]!.generation = 3;
    const markers = [2, 3].map((id) => ({ id: `summary-${id}` }));
    const { text, decisions } = await collect(rows, markers);
    // 指示の側に 4 つ目、履歴の側に 2 つ目と 3 つ目が入る。
    expect(text).toBe(rows[3]!.summary);
    expect(decisions).toMatchObject([{ count: 1 }]);
    expect((await collect(rows)).decisions).toMatchObject([{ count: 2 }]);
  });

  it.each<[string, Kind[], string[], number[]]>([
    ["前の世代がある", ["complete", "complete"], ["a2-1", "a2-2"], [1]],
    ["前の世代が無い", ["complete"], ["a1-1", "a1-2"], []],
    [
      "2 つの世代とも原文で並ぶ",
      ["complete", "complete", "complete"],
      ["a2-1", "a2-2", "a3-1", "a3-2"],
      [1],
    ],
    ["途中で切れた要約の", ["cut", "cut"], ["a2-1", "a2-2"], [1]],
    ["一部だけが原文で並ぶ", ["complete", "complete"], ["a2-1"], [2]],
    [
      "一部だけが原文で並ぶ要約の次に、全部が原文で並ぶ要約がある",
      ["complete", "complete", "complete"],
      ["a2-1", "a3-1", "a3-2"],
      [2],
    ],
    [
      "外すと、引き継いだ返答の内容が抜ける",
      ["cut", "cut", "complete", "cut"],
      ["a3-1", "a3-2"],
      [3, 4],
    ],
  ])(
    "元の返答が原文で並ぶ要約は、内容が抜けない時だけ外す：%s時",
    async (_, kinds, unfolded, sent) => {
      const rows = summaries(kinds, 2);
      const messages = unfolded.map((id) => ({ id, isSummarized: 0 }));
      const { text, decisions } = await collect(rows, messages);
      expect(text).toBe(
        sent.length
          ? sent.map((generation) => rows[generation - 1]!.summary).join("\n\n")
          : undefined,
      );
      expect(decisions).toEqual([]);
      // 畳んだ返答だけの一覧では、今までどおり送る。
      const folded = messages.map((row) => ({ ...row, isSummarized: 1 }));
      expect((await collect(rows, folded)).text).toBe(
        (await collect(rows)).text,
      );
    },
  );

  it("本文の無い要約が何度も挟まっても、すぐに数え終わる", async () => {
    const kinds = Array.from(
      { length: 60 },
      (_, index): Kind => (index % 2 ? "empty" : "complete"),
    );
    expect((await collect(summaries(kinds))).decisions).toMatchObject([
      { count: 30 },
    ]);
  });

  it("送る要約の文は、記録の有無で変わらない", async () => {
    const rows = summaries(["cut", "cut", "cut"]);
    const { text, decisions } = await collect(rows);
    expect(decisions).toHaveLength(1);
    expect(text).toBe(`${rows[1]!.summary}\n\n${rows[2]!.summary}`);
  });
});
