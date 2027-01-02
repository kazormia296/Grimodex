import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HOLD_EVENT_STICKIES,
  MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT_MS,
  type MastraAgentTurnQuestionPayload,
} from "../shared/mastraAgentTurnWire.js";
import { deferred } from "../test-fixtures/deferred.js";
import { AGENT_RUN_FIXED_TEXT_LOCALES } from "../shared/agentRunFixedTextLocales.js";
import { approvalFixture } from "./mastraApproval.testSupport.js";
import { screenAnswer } from "./mastraScreenRequest.testSupport.js";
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
/** e1 の詳細を AI が読んだ後の回にする。 */
const readEvents = vi.hoisted(() => new Map([["e1", 1]]));
vi.mock("../shared/agentEventReads.js", async (original) =>
  (await import("./agentEventReads.testSupport.js")).startWithReadEvents(
    original,
    readEvents,
  ),
);

const card = JSON.stringify({
  title: "出来事",
  note: null,
  kind: null,
  precision: null,
  startGranularity: null,
  endGranularity: null,
  startTime: null,
  endTime: null,
  startMinute: null,
  endMinute: null,
  primaryCodexId: null,
  locationCodexId: null,
  revealSceneId: null,
});

/** 作者の答えまで進めた、出来事を削除する回。 */
async function harness(
  decision: "approved" | "rejected",
  deliver: (question: MastraAgentTurnQuestionPayload) => boolean = () => true,
  /** 作者が決める前に、別の会話の書込みを始める。 */
  startOther?: (h: ReturnType<typeof fixture>, order: string[]) => unknown,
) {
  const order: string[] = [];
  const questions: MastraAgentTurnQuestionPayload[] = [];
  const { approval, wiring } = approvalFixture(false);
  const h = fixture(
    [
      { id: "call", name: "delete_event", input: { eventId: "e1" } },
      ...(startOther ? [writes[0]!] : []),
    ],
    "",
    {
      approval,
      sendQuestion: (_, question) => {
        order.push(`ask:${question.toolName}`);
        questions.push(question);
        return deliver(question);
      },
    },
  );
  const readDb = h.backend.dbExecute!;
  h.backend.dbExecute = async (sql, ...rest) =>
    sql.includes("event_card")
      ? JSON.stringify({
          __grimodexDbResultKind: "read",
          rows: [
            { kind: "event", id: "e1", value: 1, total: 2 },
            { kind: "event_card", id: "e1", value: card, total: 2 },
          ],
        })
      : readDb(sql, ...rest);
  Object.assign(h.backend, {
    agentEventDeleteCheckMain: () => "deletable",
    eventGetVersion: async () => "1",
    agentEventDelete: async () => {
      order.push("delete");
      return h.writer();
    },
  });
  // 道具の結果を受け取る、次の送信の中身。
  const sends: unknown[] = [];
  const send = h.backend.sendAgentMessage!.bind(h.backend);
  h.backend.sendAgentMessage = (args, ...rest) => {
    sends.push(structuredClone(args));
    return send(args, ...rest);
  };
  const running = h.run();
  await vi.waitFor(() => expect(approval.waits.size).toBe(1), {
    timeout: 10_000,
  });
  // 作者が決めるまでは頼まない。
  expect(questions).toEqual([]);
  await startOther?.(h, order);
  const { interactionId } = vi.mocked(approval.recorder.openApproval).mock
    .calls[0]![0];
  expect(
    wiring.answer({ senderId: 7, projectId, interactionId, decision }),
  ).toBe("accepted");
  const asked = async () => {
    await vi.waitFor(() => expect(questions).toHaveLength(1));
    return questions[0]!;
  };
  const answer = (question: MastraAgentTurnQuestionPayload, error?: string) =>
    h.owner.answer(h.context, screenAnswer(question, error));
  const summary = async () => (await running).toolCallRecords[0]?.resultSummary;
  return { h, order, questions, sends, running, asked, answer, summary };
}

afterEach(() => vi.useRealTimers());

describe("削除する出来事の付箋の控え", () => {
  it("承認の後、画面が控えてから削除する", async () => {
    const { order, asked, answer, summary } = await harness("approved");
    const question = await asked();
    expect(question).toMatchObject({
      toolName: HOLD_EVENT_STICKIES,
      toolCallId: "call",
      args: { eventId: "e1" },
    });
    expect(question).not.toHaveProperty("authorization");
    expect(order).toEqual([`ask:${HOLD_EVENT_STICKIES}`]);
    expect(await answer(question)).toMatchObject({ status: "accepted" });
    expect(await summary()).toBe("delete_event completed");
    expect(order).toEqual([`ask:${HOLD_EVENT_STICKIES}`, "delete"]);
  });

  it("同じ作品の先の書込みを待つ間は頼まず、順番が来てから控えて削除する", async () => {
    const first = deferred<string>();
    let other: Promise<unknown> | undefined;
    const { h, order, questions, asked, answer, summary } = await harness(
      "approved",
      undefined,
      async (h, order) => {
        h.backend.agentForeshadowCreate = vi.fn(async () => {
          order.push("other");
          return first.promise;
        });
        other = h.start(
          {},
          {
            turnId: "00000000-0000-4000-8000-00000000000b",
            chatSessionId: "other",
            chatMessageId: "other-message",
            userMessageId: "other-user",
          },
        );
        await vi.waitFor(() => expect(order).toEqual(["other"]), {
          timeout: 10_000,
        });
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(questions).toEqual([]);
    first.resolve(await h.writer());
    await answer(await asked());
    expect(await summary()).toBe("delete_event completed");
    expect(order).toEqual(["other", `ask:${HOLD_EVENT_STICKIES}`, "delete"]);
    await other;
  });

  it("却下された削除では頼まない", async () => {
    const { h, questions, summary } = await harness("rejected");
    expect(await summary()).toBe(AGENT_RUN_FIXED_TEXT_LOCALES.ja.rejected);
    expect(questions).toEqual([]);
    expect(h.writer).not.toHaveBeenCalled();
  });

  it("控えに失敗したら削除しない", async () => {
    const { h, asked, answer, summary } = await harness("approved");
    await answer(await asked(), "not kept");
    expect(await summary()).toBe("not kept");
    expect(h.writer).not.toHaveBeenCalled();
  });

  it("画面へ届かなければ削除しない", async () => {
    const { h, summary } = await harness("approved", () => false);
    expect(await summary()).toBe("MASTRA_AGENT_TURN_QUESTION_DELIVERY_FAILED");
    expect(h.writer).not.toHaveBeenCalled();
  });

  it("返事が期限（10 秒）を過ぎたら、削除せず失敗として AI に返し、遅れた返事も使わない", async () => {
    expect(MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT_MS).toBe(10_000);
    const { h, sends, asked, answer, summary } = await harness(
      "approved",
      () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        return true;
      },
    );
    const question = await asked();
    await vi.advanceTimersByTimeAsync(MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT_MS);
    expect(await answer(question)).toMatchObject({
      status: "refused",
      reason: "no-pending",
    });
    const failed =
      "the sticky notes of the event could not be kept for undo: the app did not respond in time";
    expect(await summary()).toBe(failed);
    expect(sends).toHaveLength(2);
    expect(sends[1]).toMatchObject({
      messages: expect.arrayContaining([
        expect.objectContaining({
          role: "tool_result",
          toolUseId: "call",
          isError: true,
          content: `Error: ${failed}`,
        }),
      ]),
    });
    expect(h.writer).not.toHaveBeenCalled();
  });

  it.each(["返事の前", "返事の後"])(
    "控えを待つ間に停止したら削除しない（%s）",
    async (when) => {
      const { h, running, asked, answer } = await harness("approved");
      const question = await asked();
      if (when === "返事の前") {
        expect(h.stop()).toBe(true);
        expect(await answer(question)).toMatchObject({ status: "refused" });
      } else {
        // 返事を受けた後、書く直前の版の読みの間に停止する。
        const readVersion = vi.fn(async () => {
          expect(h.stop()).toBe(true);
          return "1";
        });
        h.backend.eventGetVersion = readVersion;
        expect(await answer(question)).toMatchObject({ status: "accepted" });
        await running;
        expect(readVersion).toHaveBeenCalledOnce();
      }
      expect((await running).stoppedReason).toBe("aborted");
      expect(h.writer).not.toHaveBeenCalled();
    },
  );
});
