import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { DEFAULT_AI_SETTINGS, useAiSettingsStore } from "@/features/chat/store";
import * as chatApi from "@/features/chat/chatApi";
import type { ChatMessage, ChatSummary } from "@/features/chat/chatTypes";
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
  vi.spyOn(chatApi, "listMessages").mockImplementation(async () =>
    state.messages.filter(({ id }) => !id.startsWith("summary-")),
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
    mark,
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
});
