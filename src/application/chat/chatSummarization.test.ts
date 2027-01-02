import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ContextDecision } from "@/features/ai-context/types";
import { DEFAULT_AI_SETTINGS, useAiSettingsStore } from "@/features/chat/store";
import * as chatApi from "@/features/chat/chatApi";
import type { ChatMessage, ChatSummary } from "@/features/chat/chatTypes";
import { collectConversationSummary } from "@/features/chat/context/sources/conversationSummarySource";
import { countTokens } from "@/features/chat/contextBuilder";
import { computeL5UsedTokens } from "@/features/chat/conversationHistory";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { debugLog } from "@/lib/debugLog";
import { getPromptCatalog } from "@/prompts/index";
import { sendableHistory } from "./chatAssistantRowReservation";
import { maybeRunSummarization } from "./chatSummarization";
import type { ChatState } from "./chatStoreTypes";

const text = (length: number) => "あ".repeat(length);

/** 保存済みの要約と行を持つ会話で、送信の前の要約を続けて呼ぶ。 */
function conversation(saved: ChatSummary[] = [], length = 10) {
  const summaries = [...saved];
  const turn = (name: string): ChatMessage[] =>
    (["user", "assistant"] as const).map((role) => ({
      id: `${name}-${role}`,
      sessionId: "session",
      role,
      content: `${name}-${role} ${text(length)}`,
      createdAt: "2026-01-01T00:00:00.000Z",
    }));
  let state = {
    messages: ["0", "1", "2", "3"].flatMap(turn),
  } as ChatState;
  vi.spyOn(chatApi, "listSummaries").mockImplementation(async () => [
    ...summaries,
  ]);
  // 別の窓で保存が変わった時の行。
  let stored: ChatMessage[] | undefined;
  const list = vi
    .spyOn(chatApi, "listMessages")
    .mockImplementation(
      async () =>
        stored ?? state.messages.filter(({ id }) => !id.startsWith("summary-")),
    );
  const add = vi
    .spyOn(chatApi, "addSummary")
    .mockImplementation(
      async (sessionId, summary, sourceMessageIds, options) => {
        const row: ChatSummary = {
          id: String(summaries.length + 1),
          sessionId,
          summary,
          sourceMessageIds,
          generation: options!.generation!,
          sourceMsgCount: sourceMessageIds.length,
          createdAt: "2026-01-02T00:00:00.000Z",
        };
        summaries.push(row);
        return row;
      },
    );
  const mark = vi
    .spyOn(chatApi, "markMessagesSummarized")
    .mockResolvedValue(undefined);
  const ask = vi.spyOn(chatApi, "sendChatMessageWithThinking");
  return {
    add,
    ask,
    list,
    mark,
    store: (rows: ChatMessage[]) => {
      stored = rows;
    },
    summaries,
    rows: () => state.messages,
    fold: (rows: ChatMessage[]) => {
      state = { ...state, messages: rows };
    },
    run: (l5Budget = 1) =>
      maybeRunSummarization(
        "session",
        "project",
        "operation",
        state.messages,
        l5Budget,
        "ja",
        (partial) => {
          state = {
            ...state,
            ...(typeof partial === "function" ? partial(state) : partial),
          };
        },
        () => true,
      ),
    reply: (content: string, stopReason = "end_turn") =>
      ask.mockResolvedValueOnce({
        text: content,
        thinkingBlocks: [],
        stopReason,
      }),
    next: (name: string) => {
      state = { ...state, messages: [...state.messages, ...turn(name)] };
    },
    sentSummaries: () =>
      sendableHistory(state.messages)
        .filter(({ id }) => id.startsWith("summary-"))
        .map(({ content }) => content.split("\n\n")[1]),
  };
}

const savedSummary = (
  id: string,
  generation: number,
  summary: string,
): ChatSummary => ({
  id,
  sessionId: "session",
  summary,
  sourceMessageIds: [id],
  sourceMsgCount: 1,
  generation,
  createdAt: "2026-01-01T00:00:00.000Z",
});

describe("maybeRunSummarization", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(["max_tokens", "length", "error"])(
    "途中で切れた要約（%s）は前の要約と一緒に送り、次の要約が両方を引き継ぐ",
    async (reason) => {
      const chat = conversation();
      chat.reply("一つ目の要約");
      await chat.run();
      chat.next("4");
      chat.reply("切れた要約", reason);
      await chat.run();
      expect(chat.add).toHaveBeenCalledTimes(2);
      expect(chat.sentSummaries()).toEqual(["一つ目の要約", "切れた要約"]);

      chat.next("5");
      chat.reply("三つ目の要約");
      await chat.run();
      const prompt = chat.ask.mock.calls[2]![0][0]!.content;
      expect(prompt).toContain("一つ目の要約");
      expect(prompt).toContain("切れた要約");
      expect(chat.sentSummaries()).toEqual(["三つ目の要約"]);
      expect(chat.ask).toHaveBeenCalledTimes(3);
    },
  );

  it.each([
    "",
    "  \n",
    "<!-- gen=1 source_msg_count=1 last_msg_id=a generated_at=b -->",
    "<!-- gen=2 source_msg_count=1 last_msg_id=b generated_at=c -->\n\n<!-- gen=1 source_msg_count=1 last_msg_id=a generated_at=b -->\n",
    '<tool_call>{"name":"probe"}</tool_call>',
  ])("本文の無い要約は保存せず、元の返答を送る（%j）", async (content) => {
    const chat = conversation();
    chat.reply(content);
    const sent = await chat.run();
    expect(chat.ask).toHaveBeenCalledOnce();
    expect(chat.add).not.toHaveBeenCalled();
    expect(chat.mark).not.toHaveBeenCalled();
    expect(sent.some(({ isSummarized }) => isSummarized)).toBe(false);
    expect(chat.sentSummaries()).toEqual([]);
  });

  it("毎回切れても、並べる要約と依頼に渡す要約は増え続けない", async () => {
    const chat = conversation();
    chat.reply("全文の要約");
    await chat.run();
    for (let round = 1; round <= 5; round++) {
      chat.next(`r${round}`);
      chat.reply(`切れた要約${round}`, "max_tokens");
      await chat.run();
    }
    expect(chat.sentSummaries()).toEqual([
      "全文の要約",
      "切れた要約4",
      "切れた要約5",
    ]);
    const prompt = chat.ask.mock.calls.at(-1)![0][0]!.content;
    expect(prompt).toContain("全文の要約");
    expect(prompt).toContain("切れた要約3");
    expect(prompt).not.toContain("切れた要約2");
    expect(chat.add).toHaveBeenCalledTimes(6);
  });

  it("出力の上限が 400 の AI のべりすとの旧モデルで毎回切れても、送る要約は 3 つまでにする", async () => {
    const { settings } = useAiSettingsStore.getState();
    onTestFinished(() => useAiSettingsStore.setState({ settings }));
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "ai-novelist",
        model: "damsel",
      },
    });
    const chat = conversation();
    chat.reply("全文の要約", "stop");
    await chat.run();
    const sent: number[] = [];
    const asked: number[] = [];
    for (let round = 1; round <= 8; round++) {
      chat.next(`r${round}`);
      chat.reply(`${round}:${text(100)}`, "length");
      await chat.run();
      const call = chat.ask.mock.calls[round]!;
      // 依頼の上限と、送り先のモデル。
      expect([call[9], call[6], call[10]]).toEqual([
        400,
        "damsel",
        "ai-novelist",
      ]);
      asked.push(call[0][0]!.content.length);
      sent.push(chat.sentSummaries().length);
    }
    expect(sent).toEqual([2, 3, 3, 3, 3, 3, 3, 3]);
    // 3 回目からは、注釈の番号の桁の分しか変わらない。
    expect(Math.max(...asked) - asked[2]!).toBeLessThan(10);
    expect(chat.add).toHaveBeenCalledTimes(9);
  });

  it("終わり方が分からない要約は、切れた要約として扱わない", async () => {
    const chat = conversation([savedSummary("1", 1, "前の要約")]);
    chat.reply("次の要約", "tool_use");
    await chat.run();
    expect(chat.sentSummaries()).toEqual(["次の要約"]);
    expect(chat.add.mock.calls[0]![1]).not.toContain("cut=1");
  });

  it("長さは、送信に並べる要約だけで数える", async () => {
    const chat = conversation([
      savedSummary("1", 1, text(5_000)),
      savedSummary("2", 2, "短い要約"),
    ]);
    await chat.run(1_000);
    expect(chat.ask).not.toHaveBeenCalled();
  });

  it("世代の番号は、依頼に渡した要約の次にする", async () => {
    const chat = conversation([savedSummary("1", 4, "前の要約")]);
    chat.reply("次の要約");
    await chat.run();
    expect(chat.add.mock.calls[0]![3]).toMatchObject({ generation: 5 });
    expect(chat.add.mock.calls[0]![1]).toMatch(/^<!-- gen=5 /);
  });

  const marker = (id: string): ChatMessage => ({
    id: `summary-${id}`,
    sessionId: "session",
    role: "assistant",
    content: "要約",
    metadata: JSON.stringify({ summary_id: id }),
    createdAt: "2026-01-02T00:00:00.000Z",
  });

  it("元の行が削除された要約と後の世代は使わず、残った行を要約前に戻す", async () => {
    const chat = conversation([
      savedSummary("0-user", 1, "前の要約"),
      // 元の 2 行のうち 1 行が削除されている。
      {
        ...savedSummary("1-user", 2, "削除した行を含む要約"),
        sourceMsgCount: 2,
      },
      savedSummary("2-user", 3, "引き継いだ要約"),
    ]);
    const folded = new Set(["0-user", "1-user", "2-user"]);
    chat.fold([
      ...chat
        .rows()
        .map((row) => (folded.has(row.id) ? { ...row, isSummarized: 1 } : row)),
      ...["0-user", "1-user", "2-user"].map(marker),
    ]);
    const sent = await chat.run();
    for (const rows of [sent, chat.rows()]) {
      expect(
        rows.filter((row) => row.isSummarized).map(({ id }) => id),
      ).toEqual(["0-user"]);
      expect(
        rows.filter(({ id }) => id.startsWith("summary-")).map(({ id }) => id),
      ).toEqual(["summary-0-user"]);
    }
    expect(chat.ask).not.toHaveBeenCalled();
    expect(chat.add).not.toHaveBeenCalled();
  });

  const ids = (rows: ChatMessage[]) => rows.map(({ id }) => id);
  const foldedIds = (rows: ChatMessage[]) =>
    ids(rows.filter((row) => row.isSummarized));

  it("別の窓で捨てられた世代の行だけを戻し、残った要約と合わせて重なりも抜けもなく送る", async () => {
    const chat = conversation();
    chat.reply("一つ目の要約");
    await chat.run();
    const first = foldedIds(chat.rows());
    chat.next("4");
    chat.reply("二つ目の要約");
    await chat.run();
    const second = foldedIds(chat.rows()).filter((id) => !first.includes(id));
    expect([first.length, second.length].every((count) => count > 0)).toBe(
      true,
    );
    expect(chat.sentSummaries()).toEqual(["二つ目の要約"]);

    // 別の窓が、二つ目の要約の元の行を 1 つ削除した。
    const [deleted, ...rest] = second;
    chat.summaries.pop();
    chat.store(
      chat
        .rows()
        .filter(({ id }) => id !== deleted && !id.startsWith("summary-"))
        .map((row) =>
          rest.includes(row.id) ? { ...row, isSummarized: 0 } : row,
        ),
    );
    const sent = await chat.run(1_000_000);
    for (const rows of [sent, chat.rows()]) {
      expect(ids(rows)).not.toContain(deleted);
      expect(foldedIds(rows)).toEqual(first);
      const visible = ids(
        sendableHistory(rows).filter((row) => !row.isSummarized),
      ).filter((id) => id.endsWith("-assistant"));
      const all = ["0", "1", "2", "3", "4"].map((name) => `${name}-assistant`);
      expect(visible).toEqual(
        all.filter((id) => id !== deleted && !first.includes(id)),
      );
    }
    expect(chat.sentSummaries()).toEqual(["一つ目の要約"]);
  });

  it("要約が全部捨てられた時も、別の窓で削除した行は戻さずに外す", async () => {
    const chat = conversation();
    chat.reply("一つ目の要約");
    await chat.run();
    const [deleted, ...rest] = foldedIds(chat.rows());
    chat.summaries.length = 0;
    chat.store(chat.rows().filter(({ id }) => rest.includes(id)));
    const sent = await chat.run(1_000_000);
    expect(ids(sent)).not.toContain(deleted);
    expect(ids(sent)).toEqual(expect.arrayContaining(rest));
    expect(foldedIds(sent)).toEqual([]);
    expect(chat.sentSummaries()).toEqual([]);
  });

  it("保存済みの行を読めない時は畳んだままにし、次の送信で戻す", async () => {
    const chat = conversation();
    chat.reply("一つ目の要約");
    await chat.run();
    const folded = foldedIds(chat.rows());
    chat.summaries.length = 0;
    chat.list.mockRejectedValueOnce(new Error("fixture"));
    expect(foldedIds(await chat.run(1_000_000))).toEqual(folded);
    expect(chat.sentSummaries()).toEqual([]);
    expect(foldedIds(await chat.run(1_000_000))).toEqual([]);
  });

  it("畳んだ行に欠けが無い送信では、保存済みの行を読まない", async () => {
    const chat = conversation();
    chat.reply("一つ目の要約");
    await chat.run();
    chat.list.mockClear();
    await chat.run(1_000_000);
    expect(chat.list).not.toHaveBeenCalled();
  });

  it("各世代の依頼には、その世代の元の行と前の要約だけが入る", async () => {
    const chat = conversation();
    for (const round of ["1", "2", "3"]) {
      chat.reply(`世代${round}の要約`);
      await chat.run();
      if (round === "1")
        // 前の位置の返答が作り直された。次の世代の元になる。
        chat.fold([
          {
            ...chat.rows()[1]!,
            id: "redo-assistant",
            content: `redo-assistant ${text(10)}`,
            isSummarized: 0,
          },
          ...chat.rows(),
        ]);
      chat.next(`n${round}`);
    }
    const sources = chat.add.mock.calls.map((call) => call[2]);
    expect(sources[1]).toContain("redo-assistant");
    const prompts = chat.ask.mock.calls.map((call) => call[0][0]!.content);
    prompts.forEach((prompt, index) => {
      sources.forEach((own, generation) => {
        for (const id of own)
          expect(prompt.includes(`${id} ${text(10)}`), `${index}: ${id}`).toBe(
            generation === index,
          );
      });
      const previous = [1, 2, 3].filter((n) =>
        prompt.includes(`世代${n}の要約`),
      );
      expect(previous).toEqual(index === 0 ? [] : [index]);
    });
  });

  it.each([
    ["9-assistant", ["世代1"]],
    ["1-assistant", []],
  ])(
    "本文に差し込んだ返答が後の世代に入る会話で %s を削除すると、その内容を送らない",
    async (deleted, kept) => {
      const chat = conversation([], 200);
      const anchored = ["0", "3", "6", "9", "12"];
      const add = (from: number, to: number) => {
        for (let n = from; n <= to; n++) chat.next(String(n));
        chat.fold(
          chat
            .rows()
            .map((row) =>
              row.role === "assistant" &&
              anchored.includes(row.id.split("-")[0]!)
                ? { ...row, metadata: '{"insertedToEditor":true}' }
                : row,
            ),
        );
      };
      // 受け取った行を全部書き写す要約。
      const copyAll = () => {
        const round = chat.ask.mock.calls.length + 1;
        chat.ask.mockImplementationOnce(async ([message]) => ({
          text: `世代${round} ${message!.content.split("===").slice(2).join(" ")}`,
          thinkingBlocks: [],
          stopReason: "end_turn",
        }));
      };
      add(4, 13);
      copyAll();
      await chat.run(1_500);
      add(14, 23);
      copyAll();
      await chat.run(1_500);
      const [first, second] = chat.add.mock.calls.map((call) => call[2]);
      expect(first).toContain("1-assistant");
      expect(first).toContain("10-assistant");
      expect(second).toContain("9-assistant");

      // 保存の側は、削除した行が入った世代と、その後の世代を捨てる。
      const from = first!.includes(deleted) ? 0 : 1;
      const discarded = chat.summaries
        .splice(from)
        .flatMap((row) => row.sourceMessageIds);
      chat.store(
        chat
          .rows()
          .filter(({ id }) => id !== deleted && !id.startsWith("summary-"))
          .map((row) =>
            discarded.includes(row.id) ? { ...row, isSummarized: 0 } : row,
          ),
      );
      const sent = sendableHistory(await chat.run(1_000_000)).filter(
        (row) => !row.isSummarized,
      );
      expect(sent.map(({ content }) => content).join("\n")).not.toMatch(
        new RegExp(`(?<![0-9])${deleted}`),
      );
      expect(
        chat.sentSummaries().map((summary) => summary!.split(" ")[0]),
      ).toEqual(kept);
      const folded = new Set(from === 0 ? [] : first);
      expect(ids(sent).filter((id) => id.endsWith("-assistant"))).toEqual(
        Array.from({ length: 24 }, (_, n) => `${n}-assistant`).filter(
          (id) => id !== deleted && !folded.has(id),
        ),
      );
    },
  );

  it("別の窓で、この窓の候補に無い返答まで要約した時は、その要約も次の要約の入力に入れる", async () => {
    const chat = conversation([
      {
        ...savedSummary("other", 1, "別の窓の要約"),
        sourceMessageIds: ["0-assistant", "3-assistant"],
        sourceMsgCount: 2,
      },
    ]);
    chat.reply("次の要約");
    await chat.run();
    expect(JSON.stringify(chat.ask.mock.calls[0]![0])).toContain(
      "別の窓の要約",
    );
    const [, , sources, options] = chat.add.mock.calls[0]!;
    expect(sources).toContain("0-assistant");
    expect(sources).not.toContain("3-assistant");
    expect(options).toMatchObject({ generation: 2 });
    // 開き直すと、別の窓で畳んだ返答も畳まれている。内容は次の要約にある。
    const folded = new Set(
      chat.summaries.flatMap(({ sourceMessageIds }) => sourceMessageIds),
    );
    const reopened = chat
      .rows()
      .filter(({ id }) => !id.startsWith("summary-"))
      .map((row) => ({ ...row, isSummarized: folded.has(row.id) ? 1 : 0 }));
    const decisions: ContextDecision[] = [];
    const sent = await collectConversationSummary(
      { sessionId: "session", messages: reopened },
      chatApi.listSummaries,
      [],
      decisions,
    );
    expect(sent).toContain("次の要約");
    expect(decisions).toEqual([]);
  });

  it("原文と重なるので送らない要約の分は、要約を頼むかどうかの量に数えない", async () => {
    const chat = conversation([
      {
        ...savedSummary("half", 1, text(1_000)),
        sourceMessageIds: ["0-assistant"],
      },
    ]);
    const rowsOnly = computeL5UsedTokens(chat.rows(), [], 1_000_000);
    await chat.run(rowsOnly);
    expect(chat.ask).not.toHaveBeenCalled();
    chat.reply("次の要約");
    await chat.run(rowsOnly - 1);
    expect(chat.ask).toHaveBeenCalledOnce();
  });

  it("保存の途中で要約が捨てられた時は、元の行をそのまま送る", async () => {
    const chat = conversation();
    chat.reply("一つ目の要約");
    chat.add.mockRejectedValueOnce(new Error("FOREIGN KEY constraint failed"));
    const before = ids(chat.rows());
    const sent = await chat.run();
    expect(ids(sent)).toEqual(before);
    expect(foldedIds(sent)).toEqual([]);
    expect(chat.mark).not.toHaveBeenCalled();
    chat.reply("作り直した要約");
    await chat.run();
    expect(chat.sentSummaries()).toEqual(["作り直した要約"]);
  });

  describe("1 回の依頼に入れる量", () => {
    const use = (customMaxContext?: number) => {
      const { settings } = useAiSettingsStore.getState();
      onTestFinished(() => useAiSettingsStore.setState({ settings }));
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "openai-compatible",
          model: "unlisted-model",
          openaiCompatibleEndpoints: [
            {
              id: "local",
              label: "local",
              baseUrl: "http://localhost:1",
              customMaxContext,
            },
          ],
          activeOpenaiCompatibleEndpointId: "local",
        },
      });
    };
    const sources = (chat: ReturnType<typeof conversation>) =>
      chat.add.mock.calls.map((call) => call[2]);

    it("要約するモデルに収まる古い側だけを頼み、続きは次の送信で要約する", async () => {
      use(20_000);
      const chat = conversation([], 3_000);
      for (const name of ["4", "5", "6", "7", "8"]) chat.next(name);
      const folded: number[] = [];
      for (let send = 1; send <= 6; send++) {
        const asked = chat.ask.mock.calls.length;
        chat.reply(`要約${send}`);
        await chat.run();
        expect(chat.ask.mock.calls.length - asked).toBeLessThanOrEqual(1);
        folded.push(foldedIds(chat.rows()).length);
      }
      const all = sources(chat).flat();
      expect(sources(chat).length).toBeGreaterThan(1);
      // 古い側から順に、重なりなく要約する。
      expect(all).toEqual(
        [...new Set(all)].sort((a, b) => Number(a[0]) - Number(b[0])),
      );
      expect(folded[0]).toBeLessThan(folded.at(-1)!);
      expect(all).toHaveLength(folded.at(-1)!);
    });

    it("1 つだけで収まらない返答は、間を省いてそれだけを頼み、行の順と世代の順をそろえる", async () => {
      use(20_000);
      const chat = conversation([], 10);
      for (const name of ["4", "5", "6"]) chat.next(name);
      const long = "1-assistant";
      chat.fold(
        chat
          .rows()
          .map((row) =>
            row.id === long
              ? { ...row, content: `始まり${text(40_000)}終わり` }
              : row,
          ),
      );
      const rowIds = ids(chat.rows());
      for (let send = 1; send <= 3; send++) {
        chat.reply(`要約${send}`);
        const sent = ids(
          sendableHistory(await chat.run()).filter((row) => !row.isSummarized),
        );
        expect(chat.ask).toHaveBeenCalledTimes(send);
        // 要約より前に、要約していない返答を並べない。
        const before = sent.slice(0, sent.indexOf(`summary-${send}`));
        expect(before.filter((id) => id.endsWith("-assistant"))).toEqual([]);
      }
      expect(sources(chat)[1]).toEqual([long]);
      expect(sources(chat).flat()).toEqual(
        rowIds.filter((id) => sources(chat).flat().includes(id)),
      );
      const prompt = chat.ask.mock.calls[1]![0][0]!.content;
      expect(countTokens(prompt)).toBeLessThanOrEqual((20_000 - 4_096) * 0.9);
      expect(prompt).toContain("始まり");
      expect(prompt).toContain(getPromptCatalog("ja").summarization.omitted);
      expect(prompt).toContain("終わり");
      expect(
        chat.rows().find(({ id }) => id === long)!.content.length,
      ).toBeGreaterThan(40_000);
    });

    it("前の要約だけで収まらない時は、要約を頼まない", async () => {
      use(20_000);
      const warn = vi.spyOn(debugLog, "warn").mockImplementation(() => {});
      const chat = conversation([savedSummary("old", 1, text(40_000))]);
      const sent = await chat.run();
      expect(chat.ask).not.toHaveBeenCalled();
      // 会話の中身は記録しない。
      expect(warn.mock.calls).toEqual([
        ["ChatStore", "summarization skipped: no saved reply fits"],
      ]);
      expect(ids(sent)).toEqual(ids(chat.rows()));
    });

    it("文脈の大きさが分からないモデルでは、控えめな量だけを頼む", async () => {
      use();
      const unknown = conversation([], 1_000);
      for (const name of ["4", "5", "6", "7"]) unknown.next(name);
      unknown.reply("要約");
      await unknown.run();
      const limited = sources(unknown)[0]!.length;
      vi.restoreAllMocks();

      use(200_000);
      const known = conversation([], 1_000);
      for (const name of ["4", "5", "6", "7"]) known.next(name);
      known.reply("要約");
      await known.run();
      expect(limited).toBeGreaterThan(0);
      expect(limited).toBeLessThan(sources(known)[0]!.length);
    });

    it("設定を読む前は、大きさが分からないモデルと同じ量だけを頼む", async () => {
      const first = async () => {
        const chat = conversation([], 1_000);
        for (const name of ["4", "5", "6", "7"]) chat.next(name);
        chat.reply("要約");
        await chat.run();
        const [ids] = sources(chat);
        vi.restoreAllMocks();
        return ids;
      };
      use();
      const unknown = await first();
      useAiSettingsStore.setState({ settings: null });
      expect(await first()).toEqual(unknown);
    });

    it("会話のモデルではなく、要約の役のモデルの大きさで決める", async () => {
      const first = async () => {
        const chat = conversation([], 1_000);
        for (const name of ["4", "5", "6", "7"]) chat.next(name);
        chat.reply("要約");
        await chat.run();
        const [ids] = sources(chat);
        vi.restoreAllMocks();
        return ids!.length;
      };
      use(200_000);
      const own = await first();
      const { cache } = useSettingsStore.getState();
      onTestFinished(() => useSettingsStore.setState({ cache }));
      useSettingsStore.setState({
        cache: {
          ...cache,
          "aiModel.role.cheap": "gpt-4",
          "aiModel.roleProviders": JSON.stringify({
            cheap: { provider: "openai" },
          }),
        },
      });
      expect(await first()).toBeLessThan(own);
    });
  });

  it("元の行数が 0 の要約は、そのまま使う", async () => {
    const chat = conversation([
      {
        ...savedSummary("1", 1, "前の要約"),
        sourceMessageIds: [],
        sourceMsgCount: 0,
      },
    ]);
    chat.reply("次の要約");
    await chat.run();
    expect(chat.ask.mock.calls[0]![0][0]!.content).toContain("前の要約");
    expect(chat.add).toHaveBeenCalledOnce();
  });

  it("返事を待つ間に前の要約が捨てられたら、新しい要約を保存しない", async () => {
    const chat = conversation([savedSummary("1", 1, "前の要約")]);
    chat.ask.mockImplementationOnce(async () => {
      chat.summaries.length = 0;
      return { text: "次の要約", thinkingBlocks: [], stopReason: "end_turn" };
    });
    await chat.run();
    expect(chat.ask).toHaveBeenCalledOnce();
    expect(chat.add).not.toHaveBeenCalled();
    expect(chat.mark).not.toHaveBeenCalled();
  });
});
