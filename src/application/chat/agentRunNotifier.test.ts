// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_RUN_START_COMMAND_MAX_BYTES,
  AGENT_RUN_START_LIMIT_CEILINGS,
  AGENT_RUN_START_MAX_MENTIONED_IDS,
  AGENT_RUN_USER_MESSAGE_MAX_BYTES,
} from "@/../electron/shared/agentRunLimits";
import { AGENT_RUN_NOTIFY_ENABLED } from "./agentRunNotifyAvailability";
import { createAgentRunNotifier } from "./agentRunNotifier";

const sendCheckpoint = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./agentRunCheckpointSend", () => ({
  sendAgentRunCheckpoint: sendCheckpoint,
}));

type Deps = Parameters<typeof createAgentRunNotifier>[0];
type Status = Awaited<ReturnType<Deps["notify"]>>;

const identity = {
  operationId: "op-1",
  projectId: "project",
  chatSessionId: "session",
  userMessageId: "user",
  assistantMessageId: "assistant",
};
const scope = {
  operationId: identity.operationId,
  projectId: identity.projectId,
  expectedWorkspacePath: "/workspace",
};
const w0 = {
  userCreatedAt: "2026-12-03T00:00:00.000Z",
  assistantCreatedAt: "2026-12-03T00:00:00.001Z",
  turn: {
    activeSceneId: null,
    effectiveSceneId: null,
    mentionedSceneIds: [],
    mentionedCodexIds: [],
    commandInstruction: null,
  },
  limits: { tokenBudget: 37_000, maxToolCalls: 16, maxUserQuestions: 8 },
};

function setup(enabled = true) {
  const notify = vi.fn<Deps["notify"]>().mockResolvedValue("recorded");
  const workspacePath = vi.fn(() => scope.expectedWorkspacePath);
  const { forTurn, adopt, retryTerminals } = createAgentRunNotifier({
    enabled,
    notify,
    workspacePath,
    waitMs: { start: 20, terminal: 30 },
  });
  return {
    forTurn,
    adopt,
    retryTerminals,
    turn: forTurn(identity),
    notify,
    workspacePath,
  };
}

function heldReply() {
  let resolve!: (value: Status) => void;
  const promise = new Promise<Status>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function events(notify: ReturnType<typeof setup>["notify"]) {
  return notify.mock.calls.map(([request]) => request.event);
}

afterEach(() => vi.useRealTimers());

describe("createAgentRunNotifier", () => {
  it("is inert with the production flag closed", async () => {
    expect(AGENT_RUN_NOTIFY_ENABLED).toBe(false);
    const { turn, notify, workspacePath, retryTerminals } = setup(
      AGENT_RUN_NOTIFY_ENABLED,
    );

    await expect(turn.start()).resolves.toBeUndefined();
    await expect(turn.finalizing("completed")).resolves.toBeUndefined();
    await expect(turn.finalized()).resolves.toBeUndefined();
    await expect(turn.closed("provider_error")).resolves.toBeUndefined();
    // 戻り値が無い（Promise ではない）ので、呼び手は await を一段も増やさない。
    expect(retryTerminals(identity.chatSessionId)).toBeUndefined();
    expect(turn.recorded()).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(workspacePath).not.toHaveBeenCalled();
  });

  it("本文と w0 は開始要求にだけ入れる", async () => {
    const { forTurn, notify, workspacePath } = setup();
    const startFields = { userMessage: "  作者の発言\n続き  ", w0 };
    const turn = forTurn({ ...identity, ...startFields });
    expect(turn.recorded()).toBe(false);
    await turn.start();
    expect(turn.recorded()).toBe(true);
    workspacePath.mockReturnValue("/next-workspace");
    await turn.finalizing("completed");
    await turn.finalized();

    expect(notify.mock.calls).toEqual([
      [{ ...identity, ...scope, event: "start", ...startFields }],
      [
        {
          ...scope,
          event: "finalizing",
          assistantMessageId: identity.assistantMessageId,
          word: "completed",
        },
      ],
      [{ ...scope, event: "finalized" }],
    ]);
  });

  it.each([
    [
      "本文の UTF-8 バイト数",
      {
        userMessage: "猫".repeat(
          Math.floor(AGENT_RUN_USER_MESSAGE_MAX_BYTES / 3) + 1,
        ),
      },
    ],
    [
      "命令の UTF-8 バイト数",
      {
        w0: {
          ...w0,
          turn: {
            ...w0.turn,
            commandInstruction: "猫".repeat(
              Math.floor(AGENT_RUN_START_COMMAND_MAX_BYTES / 3) + 1,
            ),
          },
        },
      },
    ],
    [
      "言及 ID の数",
      {
        w0: {
          ...w0,
          turn: {
            ...w0.turn,
            mentionedSceneIds: Array.from(
              { length: AGENT_RUN_START_MAX_MENTIONED_IDS + 1 },
              (_, index) => `scene-${index}`,
            ),
          },
        },
      },
    ],
    [
      "ループ上限",
      {
        w0: {
          ...w0,
          limits: {
            ...w0.limits,
            tokenBudget: AGENT_RUN_START_LIMIT_CEILINGS.tokenBudget + 1,
          },
        },
      },
    ],
  ] as const)(
    "%s が上限を超えた回は切り詰めず記録を見送る",
    async (_, patch) => {
      const { forTurn, notify } = setup();
      const turn = forTurn({
        ...identity,
        userMessage: "作者の発言",
        w0,
        ...patch,
      });
      await turn.start();
      await turn.finalizing("completed");
      await turn.finalized();
      await turn.closed("author_stop");

      expect(turn.recorded()).toBe(false);
      expect(notify).not.toHaveBeenCalled();
    },
  );

  it("sends start and closed, including only the supplied overrides on start", async () => {
    const { forTurn, notify } = setup();
    const turn = forTurn({
      ...identity,
      provider: "provider",
      model: null,
      endpointId: "endpoint",
    });
    await turn.start();
    await turn.closed("provider_error");

    expect(notify.mock.calls).toEqual([
      [
        {
          ...identity,
          ...scope,
          event: "start",
          provider: "provider",
          endpointId: "endpoint",
        },
      ],
      [{ ...scope, event: "closed", word: "provider_error" }],
    ]);
  });

  it.each<Status>([
    "not_recording",
    "unrecorded",
    "refused",
    "invalid",
    "interrupted",
  ])("開始が %s なら終端も通知しない", async (status) => {
    const { turn, notify } = setup();
    notify.mockResolvedValueOnce(status);
    await turn.start();
    await turn.finalizing("completed");
    await turn.finalized();
    await turn.closeUnconfirmed("provider_error");
    await turn.closed("provider_error");

    expect(turn.recorded()).toBe(false);
    expect(events(notify)).toEqual(["start"]);
  });

  it.each([
    ["author_stop", false],
    ["provider_error", false],
    ["record_failed", false],
    ["project_switch", true],
    ["workspace_switch", true],
    ["window_close", true],
  ] as const)(
    "開始結果が不明な回を %s で閉じるのは中断語の場合だけ",
    async (word, interrupt) => {
      const { turn, notify } = setup();
      notify.mockResolvedValueOnce("error");
      await turn.start();
      await turn.closeUnconfirmed(word);

      if (interrupt) {
        expect(notify).toHaveBeenLastCalledWith({
          ...scope,
          event: "closed",
          word,
        });
      } else {
        expect(events(notify)).toEqual(["start"]);
      }
    },
  );

  it.each([
    ["error", "error"],
    ["unexpected", "unexpected" as Status],
  ] as const)(
    "attempts each terminal once after an unknown start (%s)",
    async (_, status) => {
      const { turn, notify } = setup();
      notify.mockResolvedValueOnce(status);
      await turn.start();
      expect(turn.recorded()).toBe(false);
      await turn.finalizing("completed");
      await turn.finalized();
      await turn.closed("provider_error");
      await turn.closed("provider_error");
      expect(events(notify)).toEqual([
        "start",
        "finalizing",
        "finalized",
        "closed",
      ]);
    },
  );

  it.each<Status>(["interrupted", "unrecorded"])(
    "suppresses later terminals after finalizing returns %s",
    async (status) => {
      const { turn, notify } = setup();
      notify.mockResolvedValueOnce("recorded").mockResolvedValueOnce(status);
      await turn.start();
      await Promise.all([
        turn.finalizing("completed"),
        turn.finalized(),
        turn.closed("provider_error"),
      ]);
      expect(events(notify)).toEqual(["start", "finalizing"]);
    },
  );

  const mastra = { ...identity, ...scope, mastra: true } as const;
  it("Mastra の保留を同じ会話の次の送信前に順に再送する", async () => {
    const { adopt, notify, retryTerminals } = setup();
    const turn = adopt(mastra);
    notify.mockResolvedValue("unrecorded");
    await turn.finalizing("completed");
    await turn.finalized();
    expect(events(notify)).toEqual(["finalizing", "finalized"]);
    await retryTerminals("other");
    expect(notify).toHaveBeenCalledTimes(2);
    notify
      .mockResolvedValueOnce("unrecorded")
      .mockResolvedValueOnce("recorded");
    await retryTerminals(identity.chatSessionId);
    await retryTerminals(identity.chatSessionId);
    expect(events(notify)).toEqual([
      "finalizing",
      "finalized",
      "finalizing",
      "finalized",
    ]);
    expect(notify.mock.calls.slice(2)).toEqual(notify.mock.calls.slice(0, 2));
  });

  it.each(["interrupted", "not_recording", "invalid", "refused"] as const)(
    "Mastra の終端が %s なら再送しない",
    async (status) => {
      const { adopt, notify, retryTerminals } = setup();
      const turn = adopt(mastra);
      notify.mockResolvedValue(status);
      await turn.finalizing("completed");
      await turn.finalized();
      const sent =
        status === "interrupted" ? ["finalizing"] : ["finalizing", "finalized"];
      expect(events(notify)).toEqual(sent);
      await retryTerminals(identity.chatSessionId);
      expect(events(notify)).toEqual(sent);
    },
  );

  it("再送の最初の通知が期限に達しても次の開始より先に完了を通知する", async () => {
    vi.useFakeTimers();
    const { adopt, notify, retryTerminals } = setup();
    const turn = adopt(mastra);
    notify.mockResolvedValue("unrecorded");
    await turn.finalizing("completed");
    await turn.finalized();
    const held = heldReply();
    notify.mockReturnValueOnce(held.promise);
    const beforeStart = retryTerminals(identity.chatSessionId)!.then(() =>
      events(notify),
    );
    await vi.advanceTimersByTimeAsync(20);
    expect(await beforeStart).toEqual([
      "finalizing",
      "finalized",
      "finalizing",
      "finalized",
    ]);
    held.resolve("unrecorded");
  });

  it("Mastra の保留を五分で破棄する", async () => {
    vi.useFakeTimers();
    const { adopt, notify, retryTerminals } = setup();
    notify.mockResolvedValue("unrecorded");
    await adopt(mastra).closed("record_failed");
    await vi.advanceTimersByTimeAsync(299_999);
    await retryTerminals(identity.chatSessionId);
    await vi.advanceTimersByTimeAsync(1);
    await retryTerminals(identity.chatSessionId);
    expect(events(notify)).toEqual(["closed", "closed"]);
  });

  it("同じ会話の別の回は並列に再送し、回の中の順は守る", async () => {
    vi.useFakeTimers();
    const { adopt, notify, retryTerminals } = setup();
    const second = {
      ...mastra,
      operationId: "op-2",
      assistantMessageId: "assistant-2",
    };
    notify.mockResolvedValue("unrecorded");
    for (const turn of [adopt(mastra), adopt(second)]) {
      await turn.finalizing("completed");
      await turn.finalized();
    }
    const firstFinalizing = heldReply();
    const secondFinalizing = heldReply();
    notify
      .mockReturnValueOnce(firstFinalizing.promise)
      .mockReturnValueOnce(secondFinalizing.promise);
    const replayed = () =>
      notify.mock.calls
        .slice(4)
        .map(([request]) => [request.operationId, request.event]);
    const retried = retryTerminals(identity.chatSessionId)!;

    await vi.advanceTimersByTimeAsync(5);
    expect(replayed()).toEqual([
      ["op-1", "finalizing"],
      ["op-2", "finalizing"],
    ]);
    secondFinalizing.resolve("unrecorded");
    await vi.advanceTimersByTimeAsync(5);
    // 先頭の回の終端は、その回の finalizing が返るまで送らない。
    expect(replayed()).toEqual([
      ["op-1", "finalizing"],
      ["op-2", "finalizing"],
      ["op-2", "finalized"],
    ]);
    firstFinalizing.resolve("unrecorded");
    await vi.advanceTimersByTimeAsync(5);
    await retried;
    expect(replayed()).toEqual([
      ["op-1", "finalizing"],
      ["op-2", "finalizing"],
      ["op-2", "finalized"],
      ["op-1", "finalized"],
    ]);
  });

  it("件数によらず再送の待ちは開始の待ちの三倍以内に止まる", async () => {
    vi.useFakeTimers();
    const { adopt, notify, retryTerminals } = setup();
    notify.mockResolvedValue("unrecorded");
    for (let index = 1; index <= 10; index += 1) {
      const turn = adopt({
        ...mastra,
        operationId: `op-${index}`,
        assistantMessageId: `assistant-${index}`,
      });
      await turn.finalizing("completed");
      await turn.finalized();
    }
    notify.mockImplementation(() => new Promise<Status | "error">(() => {}));
    const retried = vi.fn();
    retryTerminals(identity.chatSessionId)!.then(retried);

    // 十回分の再送が、回どうしで並列に一斉に出る（直列なら二通だけ）。
    await vi.advanceTimersByTimeAsync(20);
    expect(notify.mock.calls.slice(20)).toHaveLength(20);
    // 呼び手の待ちは三単位（開始の待ち 20ms × 3 = 60ms）以内に終わる。
    await vi.advanceTimersByTimeAsync(40);
    expect(retried).toHaveBeenCalledOnce();
  });

  it("進行中の回があれば、次の呼び出しは重ねて再送せず、その回の終わりを待つ", async () => {
    vi.useFakeTimers();
    const { adopt, notify, retryTerminals } = setup();
    const second = {
      ...mastra,
      operationId: "op-2",
      assistantMessageId: "assistant-2",
    };
    notify.mockResolvedValue("unrecorded");
    for (const turn of [adopt(mastra), adopt(second)]) {
      await turn.finalizing("completed");
      await turn.finalized();
    }
    notify.mockImplementation(() => new Promise<Status | "error">(() => {}));
    const firstDone = vi.fn();
    const secondDone = vi.fn();
    retryTerminals(identity.chatSessionId)!.then(firstDone);
    await vi.advanceTimersByTimeAsync(5);
    const sent = notify.mock.calls.length;
    retryTerminals(identity.chatSessionId)!.then(secondDone);
    await vi.advanceTimersByTimeAsync(5);
    // 次の呼び出しは、新しい送信を出さない。
    expect(notify.mock.calls).toHaveLength(sent);
    expect(firstDone).not.toHaveBeenCalled();
    // 両方とも、最初の回の終わり（40ms）で返る。
    await vi.advanceTimersByTimeAsync(29);
    expect(firstDone).not.toHaveBeenCalled();
    expect(secondDone).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(firstDone).toHaveBeenCalledOnce();
    expect(secondDone).toHaveBeenCalledOnce();
  });

  it("先行の送信が応答を待って止まっていても、呼び手の再送の待ちは三単位で止まる", async () => {
    vi.useFakeTimers();
    const { adopt, notify, retryTerminals } = setup();
    notify.mockResolvedValue("unrecorded");
    const done = adopt(mastra);
    await done.finalizing("completed");
    await done.finalized();
    notify.mockImplementation(() => new Promise<Status | "error">(() => {}));
    // 先行の送信を、応答待ちのまま始めさせる。
    const stalled = adopt({
      ...mastra,
      operationId: "op-2",
      assistantMessageId: "assistant-2",
    });
    void stalled.finalizing("completed");
    await vi.advanceTimersByTimeAsync(0);
    const before = notify.mock.calls.length;
    const retried = vi.fn();
    retryTerminals(identity.chatSessionId)!.then(retried);
    // 先行は一単位（20ms）だけ待ってから、再送を始める。
    await vi.advanceTimersByTimeAsync(19);
    expect(notify.mock.calls).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(2);
    expect(notify.mock.calls).toHaveLength(before + 2);
    // 再送の窓は二単位（40ms）。呼び手の待ちは合計で三単位（60ms）に止まる。
    await vi.advanceTimersByTimeAsync(38);
    expect(retried).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(retried).toHaveBeenCalledOnce();
  });

  it("再送が上限に達したら、次の開始は上限の時点で送る", async () => {
    vi.useFakeTimers();
    const { adopt, notify, turn } = setup();
    notify.mockResolvedValue("unrecorded");
    const pending = adopt(mastra);
    await pending.finalizing("completed");
    await pending.finalized();
    notify.mockImplementation(() => new Promise<Status | "error">(() => {}));
    void turn.start();
    // 再送の上限は開始の待ちの二倍（40ms）。その前には開始を送らない。
    await vi.advanceTimersByTimeAsync(39);
    expect(events(notify)).not.toContain("start");
    await vi.advanceTimersByTimeAsync(2);
    expect(events(notify)).toContain("start");
  });

  it("開始は、自分の保留を受け持つ再送が済んでから送る", async () => {
    vi.useFakeTimers();
    const { adopt, notify, retryTerminals, turn } = setup();
    notify.mockResolvedValue("unrecorded");
    const pending = adopt(mastra);
    await pending.finalizing("completed");
    await pending.finalized();
    notify.mockImplementation(() => new Promise<Status | "error">(() => {}));
    const before = notify.mock.calls.length;
    // 開始を先に積み、そのあとで再送を呼ぶ。
    void turn.start();
    retryTerminals(identity.chatSessionId);
    await vi.advanceTimersByTimeAsync(1_000);
    const order = notify.mock.calls
      .slice(before)
      .map(([request]) => request.event);
    expect(order).toContain("finalizing");
    expect(order.indexOf("start")).toBeGreaterThan(order.indexOf("finalizing"));
  });

  it("同じ回の終端の再送は、その回の開始が送られた後に送る", async () => {
    vi.useFakeTimers();
    const { adopt, forTurn, notify, retryTerminals } = setup();
    notify.mockImplementation((request) =>
      request.operationId === "op-1"
        ? new Promise<Status | "error">(() => {})
        : Promise.resolve("recorded"),
    );
    // 先の回の終端は応答が返らず、保留のまま残る。そのため後の回の開始は待たされる。
    const earlier = adopt(mastra);
    void earlier.finalizing("completed");
    await vi.advanceTimersByTimeAsync(0);
    const later = forTurn({
      ...identity,
      operationId: "op-2",
      assistantMessageId: "assistant-2",
    });
    void later.start();
    await vi.advanceTimersByTimeAsync(5);
    // 開始がまだ出ていない時に、後の回の終端を積んで再送を呼ぶ。
    void later.finalizing("completed");
    retryTerminals(identity.chatSessionId);
    await vi.advanceTimersByTimeAsync(200);
    const laterEvents = notify.mock.calls
      .filter(([request]) => request.operationId === "op-2")
      .map(([request]) => request.event);
    expect(laterEvents).toEqual(["start", "finalizing"]);
  });

  it("同じ回の後続の終端は、先行の再送が返るまで送らない", async () => {
    vi.useFakeTimers();
    const { adopt, notify, retryTerminals } = setup();
    const turn = adopt(mastra);
    notify.mockResolvedValueOnce("unrecorded");
    await turn.finalizing("completed");
    notify.mockImplementation(() => new Promise<Status | "error">(() => {}));
    retryTerminals(identity.chatSessionId);
    await vi.advanceTimersByTimeAsync(5);
    void turn.finalized();
    retryTerminals(identity.chatSessionId);
    const finalizedSent = () =>
      notify.mock.calls.filter(([request]) => request.event === "finalized")
        .length;
    // 先行の終端の再送は二十ミリ秒で返る。その後まで、後続は出ない。
    await vi.advanceTimersByTimeAsync(14);
    expect(finalizedSent()).toBe(0);
    await vi.advanceTimersByTimeAsync(2);
    expect(finalizedSent()).toBe(1);
  });

  it("止まっている先行の回の再送を、別の回の終端は待たない", async () => {
    vi.useFakeTimers();
    const { adopt, notify, retryTerminals } = setup();
    const turnA = adopt(mastra);
    const turnB = adopt({
      ...mastra,
      operationId: "op-2",
      assistantMessageId: "assistant-2",
    });
    const turnC = adopt({
      ...mastra,
      operationId: "op-3",
      assistantMessageId: "assistant-3",
    });
    notify.mockResolvedValue("unrecorded");
    await turnA.finalizing("completed");
    await turnA.finalized();
    await turnB.finalizing("completed");
    // 先行の回のうち op-1 は応答を待って止まり、op-2 は即座に返る。
    notify.mockImplementation((request) =>
      request.operationId === "op-1"
        ? new Promise<Status | "error">(() => {})
        : Promise.resolve("unrecorded"),
    );
    retryTerminals(identity.chatSessionId);
    await vi.advanceTimersByTimeAsync(5);
    // 後続の回：op-2 に新しい終端を加え、op-3 の終端も加える。
    void turnB.finalized();
    void turnC.finalizing("completed");
    retryTerminals(identity.chatSessionId);
    // op-3 の再送は、op-1 の二件（40ms）を待たず、呼び出しの先行の一単位の後に出る。
    await vi.advanceTimersByTimeAsync(25);
    expect(
      notify.mock.calls.filter(
        ([request]) =>
          request.operationId === "op-3" && request.event === "finalizing",
      ),
    ).toHaveLength(1);
    // 同じ回（op-2）の後続の終端は、先行の回（op-1）を待たず、一度だけ送られる。
    const finalizedByOp2 = () =>
      notify.mock.calls.filter(
        ([request]) =>
          request.operationId === "op-2" && request.event === "finalized",
      ).length;
    expect(finalizedByOp2()).toBe(1);
    // 先行の回が終わった後（40ms より後）にも、重ねて送られない。
    await vi.advanceTimersByTimeAsync(40);
    expect(finalizedByOp2()).toBe(1);
  });

  it("開始を積んだ時点で進行中の回が受け持つ保留は、開始では再送し直さない", async () => {
    vi.useFakeTimers();
    const { adopt, notify, retryTerminals, turn } = setup();
    notify.mockResolvedValue("unrecorded");
    const pending = adopt(mastra);
    await pending.finalizing("completed");
    await pending.finalized();
    notify.mockImplementation(() => new Promise<Status | "error">(() => {}));
    const before = notify.mock.calls.length;
    // 再送の回を先に始め、そのあとで開始を積む。
    retryTerminals(identity.chatSessionId);
    void turn.start();
    await vi.advanceTimersByTimeAsync(1_000);
    const events = notify.mock.calls
      .slice(before)
      .map(([request]) => request.event);
    expect(events.filter((event) => event === "finalizing")).toHaveLength(1);
    expect(events).toContain("start");
  });

  it("再送を挟んでも、開始は作られた順に送る", async () => {
    vi.useFakeTimers();
    const { adopt, forTurn, notify, retryTerminals } = setup();
    notify.mockResolvedValue("unrecorded");
    const pending = adopt(mastra);
    await pending.finalizing("completed");
    await pending.finalized();
    notify.mockImplementation(() => new Promise<Status | "error">(() => {}));
    const startTurn = (operationId: string) =>
      forTurn({
        ...identity,
        operationId,
        assistantMessageId: `assistant-${operationId}`,
        userMessage: "本文",
        w0,
      }).start();
    void startTurn("op-a");
    void startTurn("op-b");
    retryTerminals(identity.chatSessionId);
    void startTurn("op-c");
    await vi.advanceTimersByTimeAsync(1_000);
    const started = notify.mock.calls
      .filter(([request]) => request.event === "start")
      .map(([request]) => request.operationId);
    expect(started).toEqual(["op-a", "op-b", "op-c"]);
  });

  it("回の途中で増えた保留は、次の呼び出しの回で一度だけ再送し、呼び手はその再送を待つ", async () => {
    vi.useFakeTimers();
    const { adopt, notify, retryTerminals } = setup();
    const later = {
      ...mastra,
      operationId: "op-2",
      assistantMessageId: "assistant-2",
    };
    notify.mockResolvedValue("unrecorded");
    const first = adopt(mastra);
    await first.finalizing("completed");
    await first.finalized();
    notify.mockImplementation(() => new Promise<Status | "error">(() => {}));
    retryTerminals(identity.chatSessionId);
    await vi.advanceTimersByTimeAsync(5);
    // 進行中の回の後に、別の回の終端が加わる。
    void adopt(later).finalizing("completed");
    const secondRound = vi.fn();
    retryTerminals(identity.chatSessionId)!.then(secondRound);
    const laterEvents = () =>
      notify.mock.calls
        .filter(([request]) => request.operationId === "op-2")
        .map(([request]) => request.event);
    // 次の回は、加わった終端を先行の待ち（一単位）の後に一度だけ再送する。
    await vi.advanceTimersByTimeAsync(20);
    expect(laterEvents()).toEqual(["finalizing"]);
    expect(secondRound).not.toHaveBeenCalled();
    // 初回送信は再送に任せるので、回が終わるまで二度目は出ない。呼び手は回の終わりで返る。
    await vi.advanceTimersByTimeAsync(25);
    expect(laterEvents()).toEqual(["finalizing"]);
    expect(secondRound).toHaveBeenCalledOnce();
  });

  it("bounds the start and terminal waits even when IPC stays pending", async () => {
    vi.useFakeTimers();
    const { turn, notify } = setup();
    const startReply = heldReply();
    const terminalReply = heldReply();
    notify
      .mockReturnValueOnce(startReply.promise)
      .mockReturnValueOnce(terminalReply.promise);

    const onStart = vi.fn();
    const started = turn.start().then(onStart);
    await vi.advanceTimersByTimeAsync(19);
    expect(onStart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onStart).toHaveBeenCalledOnce();
    await started;
    expect(turn.recorded()).toBe(false);

    const onClosed = vi.fn();
    const closed = turn.closed("timeout").then(onClosed);
    await vi.advanceTimersByTimeAsync(29);
    expect(onClosed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onClosed).toHaveBeenCalledOnce();
    await closed;
    expect(events(notify)).toEqual(["start", "closed"]);

    startReply.resolve("recorded");
    terminalReply.resolve("recorded");
    await vi.advanceTimersByTimeAsync(0);
    expect(turn.recorded()).toBe(false);
  });

  it("absorbs synchronous and asynchronous notification exceptions", async () => {
    const { turn, notify } = setup();
    notify
      .mockImplementationOnce(() => {
        throw new Error("synchronous");
      })
      .mockRejectedValueOnce(new Error("asynchronous"));
    await expect(turn.start()).resolves.toBeUndefined();
    await expect(turn.finalizing("completed")).resolves.toBeUndefined();
    await expect(turn.finalized()).resolves.toBeUndefined();
    expect(events(notify)).toEqual(["start", "finalizing", "finalized"]);
  });

  it("coalesces duplicate events and ignores terminals called before start", async () => {
    const { turn, notify } = setup();
    await turn.finalizing("completed");
    await turn.finalized();
    await turn.closed("provider_error");
    expect(notify).not.toHaveBeenCalled();

    await Promise.all([turn.start(), turn.start()]);
    await turn.finalized();
    expect(events(notify)).toEqual(["start"]);
    await Promise.all([
      turn.finalizing("completed"),
      turn.finalizing("completed"),
      turn.finalized(),
      turn.finalized(),
      turn.closed("provider_error"),
      turn.closed("provider_error"),
    ]);
    expect(events(notify)).toEqual([
      "start",
      "finalizing",
      "finalized",
      "closed",
    ]);
  });

  it("validates the actual wire before sending terminal words", async () => {
    const { turn, notify } = setup();
    await turn.start();

    // @ts-expect-error Exercise the runtime wire check behind the narrowed type.
    await turn.finalizing("provider_error");
    await turn.finalized();
    // @ts-expect-error Exercise the runtime wire check with an unknown word.
    await turn.closed("invented");
    expect(events(notify)).toEqual(["start"]);
  });

  it("serializes turns in the same session while another session proceeds", async () => {
    vi.useFakeTimers();
    const { turn, forTurn, notify } = setup();
    await turn.start();
    const reply = heldReply();
    notify.mockImplementation(async (request) =>
      request.event === "closed" ? reply.promise : "recorded",
    );
    const closed = turn.closed("timeout");
    const next = forTurn({ ...identity, operationId: "op-2" }).start();
    const other = forTurn({
      ...identity,
      chatSessionId: "other-session",
      operationId: "op-other",
    }).start();

    await vi.advanceTimersByTimeAsync(0);
    expect(
      notify.mock.calls.map(([request]) => request.operationId).sort(),
    ).toEqual(["op-1", "op-1", "op-other"]);
    reply.resolve("recorded");
    await Promise.all([closed, next, other]);
    expect(notify.mock.lastCall?.[0]).toMatchObject({
      event: "start",
      operationId: "op-2",
    });
  });

  it.each(["error", "timeout"] as const)(
    "keeps an unknown terminal until a retry returns a status (%s)",
    async (outcome) => {
      vi.useFakeTimers();
      const { turn, forTurn, notify, workspacePath } = setup();
      const reply = heldReply();
      await turn.start();
      if (outcome === "error") {
        notify.mockResolvedValueOnce("error");
      } else {
        notify.mockReturnValueOnce(reply.promise);
      }
      const closed = turn.closed("timeout");
      await vi.advanceTimersByTimeAsync(30);
      await closed;

      notify.mockResolvedValueOnce("error");
      workspacePath.mockReturnValue("/next-workspace");
      await forTurn({ ...identity, operationId: "op-2" }).start();
      const terminal = notify.mock.calls[1]?.[0];
      expect(terminal).toMatchObject({ expectedWorkspacePath: "/workspace" });
      expect(notify.mock.calls[2]?.[0]).toEqual(terminal);
      expect(notify.mock.calls[3]?.[0]).toMatchObject({
        event: "start",
        expectedWorkspacePath: "/next-workspace",
      });
      await forTurn({ ...identity, operationId: "op-3" }).start();
      expect(notify.mock.calls[4]?.[0]).toEqual(terminal);
      await forTurn({ ...identity, operationId: "op-4" }).start();
      expect(events(notify)).toEqual([
        "start",
        "closed",
        "closed",
        "start",
        "closed",
        "start",
        "start",
      ]);
      reply.resolve("recorded");
    },
  );

  it.each([
    ["recorded", 30],
    ["unrecorded", 20],
  ] as const)(
    "replays finalizing and queued finalized in order before start (%s)",
    async (status, replyAt) => {
      vi.useFakeTimers();
      const { turn, forTurn, notify } = setup();
      const first = heldReply();
      const replay = heldReply();
      await turn.start();
      notify
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(replay.promise);
      const finalizing = turn.finalizing("completed");
      const finalized = turn.finalized();
      await vi.advanceTimersByTimeAsync(0);
      const next = forTurn({ ...identity, operationId: "op-2" }).start();

      await vi.advanceTimersByTimeAsync(replyAt);
      expect(events(notify)).toEqual(["start", "finalizing", "finalizing"]);
      replay.resolve(status);
      await vi.advanceTimersByTimeAsync(30 - replyAt);
      await Promise.all([finalizing, finalized, next]);
      await forTurn({ ...identity, operationId: "op-3" }).start();
      expect(
        notify.mock.calls.map(([request]) => [
          request.operationId,
          request.event,
        ]),
      ).toEqual([
        ["op-1", "start"],
        ["op-1", "finalizing"],
        ["op-1", "finalizing"],
        ["op-1", "finalized"],
        ["op-2", "start"],
        ["op-3", "start"],
      ]);
      first.resolve("recorded");
    },
  );

  it.each(["forTurn", "start", "terminal"] as const)(
    "expires retained terminals and removes their empty session on %s",
    async (entry) => {
      vi.useFakeTimers();
      const { turn, forTurn, notify } = setup();
      const other = { ...identity, chatSessionId: "other-session" };
      const otherTurn = forTurn(other);
      await turn.start();
      notify.mockResolvedValueOnce("error");
      await turn.closed("timeout");
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);

      const deleteSession = vi.spyOn(Map.prototype, "delete");
      try {
        forTurn(other);
        expect(deleteSession).not.toHaveBeenCalledWith(identity.chatSessionId);
        await vi.advanceTimersByTimeAsync(2);
        if (entry === "forTurn") forTurn(other);
        if (entry === "start") await otherTurn.start();
        if (entry === "terminal") await turn.closed("timeout");
        expect(deleteSession).toHaveBeenCalledWith(identity.chatSessionId);
      } finally {
        deleteSession.mockRestore();
      }

      await forTurn({ ...identity, operationId: "op-2" }).start();
      expect(
        notify.mock.calls.filter(([request]) => request.event === "closed"),
      ).toHaveLength(1);
    },
  );

  it("suppresses terminals when start is refused after the caller wait ends", async () => {
    vi.useFakeTimers();
    const { turn, forTurn, notify } = setup();
    const replay = heldReply();
    await turn.start();
    notify.mockResolvedValueOnce("error");
    await turn.closed("timeout");
    notify.mockReturnValueOnce(replay.promise).mockResolvedValueOnce("refused");
    const nextTurn = forTurn({ ...identity, operationId: "op-2" });
    const started = nextTurn.start();
    await vi.advanceTimersByTimeAsync(20);
    await started;
    replay.resolve("recorded");
    await nextTurn.finalizing("completed");
    expect(events(notify)).toEqual(["start", "closed", "closed", "start"]);
    expect(nextTurn.recorded()).toBe(false);
  });

  it("bounds both the predecessor wait and the retry before dispatching the next start", async () => {
    vi.useFakeTimers();
    const { turn, forTurn, notify } = setup();
    await turn.start();
    const reply = heldReply();
    const retry = heldReply();
    notify
      .mockReturnValueOnce(reply.promise)
      .mockReturnValueOnce(retry.promise);
    const closed = turn.closed("timeout");
    await vi.advanceTimersByTimeAsync(0);
    const onNext = vi.fn();
    const next = forTurn({ ...identity, operationId: "op-2" })
      .start()
      .then(onNext);

    await vi.advanceTimersByTimeAsync(19);
    expect(events(notify)).toEqual(["start", "closed"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(onNext).toHaveBeenCalledOnce();
    await next;
    expect(events(notify)).toEqual(["start", "closed", "closed"]);
    await vi.advanceTimersByTimeAsync(20);
    expect(events(notify)).toEqual(["start", "closed", "closed", "start"]);
    await closed;
    reply.resolve("recorded");
    retry.resolve("recorded");
  });
});

describe("途中経過を送る条件", () => {
  const cut = {
    kind: "tool_result",
    toolUseId: "tool-1",
    content: "{}",
    isError: false,
    summary: "読んだ",
    tokensUsed: 1,
  } as const;
  afterEach(() => sendCheckpoint.mockClear());

  it("開始が記録された回は、開始の後に送る", async () => {
    const { turn } = setup();
    await turn.start();
    turn.checkpoint(cut);
    await vi.waitFor(() =>
      expect(sendCheckpoint).toHaveBeenCalledExactlyOnceWith(
        scope,
        cut,
        undefined,
      ),
    );
  });

  it("開始の前は送らない", async () => {
    const { turn } = setup();
    turn.checkpoint(cut);
    await vi.dynamicImportSettled();
    expect(sendCheckpoint).not.toHaveBeenCalled();
  });

  it.each(["not_recording", "unrecorded", "interrupted", "refused"] as const)(
    "開始の結果が %s の回は送らない",
    async (status) => {
      const { turn, notify } = setup();
      notify.mockResolvedValueOnce(status);
      await turn.start();
      turn.checkpoint(cut);
      await turn.closed("provider_error");
      await vi.dynamicImportSettled();
      expect(sendCheckpoint).not.toHaveBeenCalled();
    },
  );

  it("開始の結果が分からない回は送らない", async () => {
    const { turn, notify } = setup();
    notify.mockResolvedValueOnce("error");
    await turn.start();
    turn.checkpoint(cut);
    await turn.closed("provider_error");
    await vi.dynamicImportSettled();
    expect(sendCheckpoint).not.toHaveBeenCalled();
  });

  it("引き継ぎ後は開始通知なしで注入・結果・計数の順に送る", async () => {
    const { turn, adopt, notify } = setup();
    const injection = {
      kind: "injection",
      items: [],
      unrecorded: false,
      generation: 4,
    } as const;
    const counters = {
      kind: "counters",
      counters: {
        totalCalls: 1,
        userQuestionCalls: 0,
        totalTokens: 1,
        limitMessageInserted: false,
        limitReason: null,
        cost: null,
        tokensIn: null,
        tokensOut: null,
      },
    } as const;
    const counts = [1, 2, { calls: 3, chars: 40 }] as const;
    turn.checkpoint(injection);
    const adopted = adopt({
      ...identity,
      expectedWorkspacePath: scope.expectedWorkspacePath,
    });
    expect(adopted.recorded()).toBe(true);
    adopted.checkpoint(injection);
    adopted.checkpoint(cut);
    adopted.checkpoint(counters, counts);
    await vi.waitFor(() => expect(sendCheckpoint).toHaveBeenCalledTimes(3));
    await adopted.closed("provider_error");
    expect(sendCheckpoint.mock.calls).toEqual([
      [scope, injection, undefined],
      [scope, cut, undefined],
      [scope, counters, counts],
    ]);
    expect(events(notify)).toEqual(["closed"]);
  });

  it("再開の注入で読込期限を過ぎたら、閉じた後から発行しない", async () => {
    vi.useFakeTimers();
    const load = heldReply();
    const loading = heldReply();
    vi.doMock("./agentRunCheckpointSend", async () => {
      loading.resolve("recorded");
      await load.promise;
      return { sendAgentRunCheckpoint: sendCheckpoint };
    });
    try {
      const { adopt, notify } = setup();
      const adopted = adopt({ ...identity, ...scope });
      const receipt = adopted.checkpoint({
        kind: "injection",
        items: [],
        unrecorded: false,
        generation: 4,
      });
      await loading.promise;
      await vi.advanceTimersByTimeAsync(30);
      expect(await receipt).toBeUndefined();
      await adopted.closed("abandoned");
      expect(events(notify)).toEqual(["closed"]);
      load.resolve("recorded");
      await vi.dynamicImportSettled();
      expect(sendCheckpoint).not.toHaveBeenCalled();
    } finally {
      load.resolve("recorded");
      vi.doMock("./agentRunCheckpointSend", () => ({
        sendAgentRunCheckpoint: sendCheckpoint,
      }));
    }
  });

  it.each(["finalizing", "closed"] as const)(
    "%s を呼んだ後は送らない",
    async (event) => {
      const { turn } = setup();
      await turn.start();
      const ending =
        event === "closed"
          ? turn.closed("provider_error")
          : turn.finalizing("completed");
      turn.checkpoint(cut);
      await ending;
      await vi.dynamicImportSettled();
      expect(sendCheckpoint).not.toHaveBeenCalled();
    },
  );
});
