import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT_MS,
  RESERVE_REPLY_ROW,
  type MastraAgentTurnQuestionPayload,
} from "../shared/mastraAgentTurnWire.js";
import { MASTRA_APPROVAL_TOOLS } from "../shared/mastraRefusedApprovalArgs.js";
import { approvalFixture } from "./mastraApproval.testSupport.js";
import {
  fixture,
  projectId,
  writes,
} from "./mastraTurnOwner.stopWrite.testSupport.js";

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: () => null },
  ipcMain: { handle: vi.fn() },
}));
vi.mock("./shellCommands.js", () => ({
  buildShellCommandHandlers: () => ({}),
  registerShellBridgeHandlers: vi.fn(),
}));

const entry = (id: string) => ({
  id,
  name: "create_codex_entry" as const,
  input: { type: "character", name: id },
});
const snippet = (id: string) => ({
  id,
  name: "create_snippet" as const,
  input: { title: id, content: "本文" },
});
/** 同じ窓の別の会話の回。 */
const other = {
  turnId: "00000000-0000-4000-8000-00000000000b",
  chatSessionId: "other",
  chatMessageId: "other-message",
  userMessageId: "other-user",
};
type Calls = NonNullable<Parameters<typeof fixture>[0]>;

/** 画面の返事を試験から返す回。`order` に依頼と書込みを起きた順で入れる。 */
function harness(
  calls: Calls,
  overrides: NonNullable<Parameters<typeof fixture>[2]> = {},
) {
  const order: string[] = [];
  const questions: MastraAgentTurnQuestionPayload[] = [];
  const native = vi.fn(async (payload: unknown) => {
    const { toolCallId, sourceChatMessageId } = payload as Record<
      string,
      unknown
    >;
    order.push(`write:${toolCallId}:${sourceChatMessageId}`);
    return JSON.stringify({
      entityId: `made-${toolCallId}`,
      undoJournalId: `undo-${toolCallId}`,
    });
  });
  const h = fixture(
    calls,
    "",
    {
      sendQuestion: (_, question) => {
        order.push(`ask:${question.toolName}`);
        questions.push(question);
        return true;
      },
      ...overrides,
    },
    {
      agentCodexCreate: native as never,
      agentSnippetCreate: native as never,
    },
  );
  const asked = async (count: number) => {
    // 最初の回は実行時の読込みも待つ。
    await vi.waitFor(() => expect(questions).toHaveLength(count), {
      timeout: 10_000,
    });
    return questions[count - 1]!;
  };
  const answer = (
    { requestId, toolCallId, toolName }: MastraAgentTurnQuestionPayload,
    error?: string,
  ) =>
    h.owner.answer(h.context, {
      requestId,
      result: {
        toolCallId,
        name: toolName,
        content: null,
        summary: "",
        tokensUsed: 0,
        ...(error ? { error } : {}),
      },
    });
  return { h, order, questions, native, asked, answer };
}

const summaries = (loop: {
  toolCallRecords: readonly { resultSummary: string }[];
}) => loop.toolCallRecords.map(({ resultSummary }) => resultSummary);

afterEach(() => vi.useRealTimers());

describe("出典に使う返答の行の用意", () => {
  it.each([entry("a"), snippet("a")])(
    "$name：画面が行を用意した後に、その行を出典にして書く",
    async (call) => {
      const { h, order, asked, answer } = harness([call]);
      const running = h.run();
      const question = await asked(1);
      expect(question).toMatchObject({
        toolName: RESERVE_REPLY_ROW,
        toolCallId: "a",
        args: { tool: call.name },
      });
      expect(question).not.toHaveProperty("authorization");
      expect(order).toEqual([`ask:${RESERVE_REPLY_ROW}`]);
      expect(await answer(question)).toMatchObject({ status: "accepted" });
      expect(summaries(await running)).toEqual([`${call.name} completed`]);
      expect(order).toEqual([`ask:${RESERVE_REPLY_ROW}`, "write:a:message"]);
    },
  );

  it("出典を使わない道具では頼まない", async () => {
    const { h, questions } = harness([writes[0]!]);
    await h.run();
    expect(h.writer).toHaveBeenCalledOnce();
    expect(questions).toEqual([]);
  });

  it("空白だけの親の ID は行の用意も許可の照合もせずに断り、欄を外した作成は通る", async () => {
    const good = entry("good");
    const { h, native, asked, answer, questions } = harness([
      { ...good, id: "bad", input: { ...good.input, parentId: " " } },
      good,
    ]);
    const running = h.run();
    const question = await asked(1);
    expect(question.toolCallId).toBe("good");
    expect(h.bindWriteCapability).not.toHaveBeenCalled();
    await answer(question);
    expect(summaries(await running)).toEqual([
      "parentId must not be empty",
      "create_codex_entry completed",
    ]);
    expect(questions).toHaveLength(1);
    expect(h.bindWriteCapability).toHaveBeenCalledOnce();
    expect(native).toHaveBeenCalledExactlyOnceWith(
      expect.not.objectContaining({ parentId: expect.anything() }),
    );
  });

  it("用意に失敗したら書かず、次の作成でもう一度頼む", async () => {
    const { h, native, asked, answer, questions } = harness([
      snippet("a"),
      snippet("b"),
      entry("c"),
    ]);
    const running = h.run();
    await answer(await asked(1), "row failed");
    const second = await asked(2);
    expect(native).not.toHaveBeenCalled();
    await answer(second);
    expect(summaries(await running)).toEqual([
      "row failed",
      "create_snippet completed",
      "create_codex_entry completed",
    ]);
    // 用意できた行は、後の作成でも使う。
    expect(questions).toHaveLength(2);
    expect(native).toHaveBeenCalledTimes(2);
  });

  it("画面へ届かなければ書かない", async () => {
    const { h, native } = harness([snippet("a")], {
      sendQuestion: () => false,
    });
    expect(summaries(await h.run())).toEqual([
      "MASTRA_AGENT_TURN_QUESTION_DELIVERY_FAILED",
    ]);
    expect(native).not.toHaveBeenCalled();
  });

  it("期限までに返事が無ければ書かず、遅れた返事も使わない", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { h, native, asked, answer } = harness([snippet("a")]);
    const running = h.run();
    const question = await asked(1);
    await vi.advanceTimersByTimeAsync(MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT_MS);
    expect(await answer(question)).toMatchObject({
      status: "refused",
      reason: "no-pending",
    });
    expect(summaries(await running)).toEqual([
      "assistant message row could not be reserved: the app did not respond in time",
    ]);
    expect(native).not.toHaveBeenCalled();
  });

  it.each(["返事の前", "返事の後"])(
    "行の用意を待つ間に停止したら書かない（%s）",
    async (when) => {
      const { h, native, asked, answer } = harness([snippet("a")]);
      const running = h.run();
      const question = await asked(1);
      if (when === "返事の前") {
        expect(h.stop()).toBe(true);
        expect(await answer(question)).toMatchObject({ status: "refused" });
      } else {
        const answered = answer(question);
        expect(h.stop()).toBe(true);
        await answered;
      }
      expect((await running).stoppedReason).toBe("aborted");
      expect(native).not.toHaveBeenCalled();
    },
  );

  it("1 つの応答に並んだ作成は、1 回の用意で書く", async () => {
    const { h, native, asked, answer, questions } = harness([
      [snippet("a"), entry("b")],
    ]);
    const running = h.run();
    const question = await asked(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(questions).toHaveLength(1);
    expect(native).not.toHaveBeenCalled();
    await answer(question);
    expect(summaries(await running)).toEqual([
      "create_snippet completed",
      "create_codex_entry completed",
    ]);
    expect(native.mock.calls).toMatchObject([
      [{ toolCallId: "a", sourceChatMessageId: "message" }],
      [{ toolCallId: "b", sourceChatMessageId: "message" }],
    ]);
  });

  it("同じ窓の別の会話が作者の返事を待つ間も、行を用意して書ける", async () => {
    const { h, asked, answer, native } = harness([
      {
        id: "ask",
        name: "ask_user",
        input: { questions: [{ question: "質問", kind: "text" }] },
      },
      snippet("a"),
    ]);
    const waiting = h.start();
    expect(await asked(1)).toMatchObject({ toolName: "ask_user" });
    const running = h.start({}, other);
    const question = await asked(2);
    expect(question.toolName).toBe(RESERVE_REPLY_ROW);
    await answer(question);
    expect(await running).toMatchObject({
      loopResult: { stoppedReason: "completed" },
    });
    expect(native).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sourceChatMessageId: "other-message" }),
    );
    h.stop();
    await waiting;
  });

  it("行の用意を待つ間も、同じ作品の別の会話の書込みは進む", async () => {
    const { h, asked, answer, native } = harness([snippet("a"), writes[0]!]);
    const first = h.start();
    const question = await asked(1);
    expect(await h.start({}, other)).toMatchObject({
      loopResult: { stoppedReason: "completed" },
    });
    expect(h.writer).toHaveBeenCalledOnce();
    expect(native).not.toHaveBeenCalled();
    await answer(question);
    expect(await first).toMatchObject({
      loopResult: { stoppedReason: "completed" },
    });
    expect(native).toHaveBeenCalledOnce();
  });

  it.each(["承認", "却下", "停止"])(
    "承認の対象なら、%sの後に決まる",
    async (then) => {
      (MASTRA_APPROVAL_TOOLS as Set<string>).add("create_snippet");
      onTestFinished(() => {
        (MASTRA_APPROVAL_TOOLS as Set<string>).delete("create_snippet");
      });
      const { approval, begin, wiring, send } = approvalFixture(false);
      const { h, native, asked, answer, questions } = harness([snippet("a")], {
        approval,
      });
      const running = h.run();
      await vi.waitFor(() => expect(send).toHaveBeenCalled());
      expect(begin).toHaveBeenCalledOnce();
      expect(questions).toEqual([]);
      if (then === "停止") {
        expect(h.stop()).toBe(true);
        expect((await running).stoppedReason).toBe("aborted");
        expect(questions).toEqual([]);
        expect(native).not.toHaveBeenCalled();
        return;
      }
      const { interactionId } = (send.mock.calls[0] as unknown[])[2] as {
        interactionId: string;
      };
      expect(
        wiring.answer({
          senderId: h.context.sender.id,
          projectId,
          interactionId,
          decision: then === "承認" ? "approved" : "rejected",
        }),
      ).toBe("accepted");
      if (then === "却下") {
        await running;
        expect(questions).toEqual([]);
        expect(native).not.toHaveBeenCalled();
        return;
      }
      await answer(await asked(1));
      expect(summaries(await running)).toEqual(["create_snippet completed"]);
      expect(native).toHaveBeenCalledOnce();
    },
  );

  it("画面が回の無効を返したら、回を止めて書かない", async () => {
    const { h, native, asked } = harness([snippet("a"), snippet("b")]);
    const running = h.run();
    const { requestId } = await asked(1);
    await h.owner.answer(h.context, {
      requestId,
      refusal: "authority-revoked",
    });
    expect((await running).stoppedReason).toBe("aborted");
    expect(native).not.toHaveBeenCalled();
    expect(h.sends()).toBe(1);
  });
});
