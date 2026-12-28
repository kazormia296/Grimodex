import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentApprovalBeginResult } from "../shared/agentApprovalWire.js";
import { createLegacyAgentApprovalHold } from "./agentApprovalLegacyHold.js";
import { createAgentApprovalResume } from "./agentApprovalResume.js";
import { agentToolInputDigest } from "./agentToolInputDigest.js";
import { createMastraApproval } from "./mastraApproval.js";
import { approvalFixture, scaffold } from "./mastraApproval.testSupport.js";

vi.mock("electron", () => ({ BrowserWindow: {} }));
vi.mock("./shellCommands.js", () => ({}));
vi.mock("./windows.js", () => ({}));

const routes = ["legacy", "Mastra", "再開"] as const;
type Route = (typeof routes)[number];
const limit = { kind: "refused", reason: "too_many_approvals" };
const name = "apply_ai_tree_plan";
const argsDigest = agentToolInputDigest(name, scaffold)!;
const projectId = "project";

function fixture() {
  const { approval, wiring } = approvalFixture(false);
  const { runs, recorder, waits } = approval;
  let chatSessionId = "chat";
  const resolveRun = recorder.resolveRun;
  recorder.resolveRun = (input) => ({ ...resolveRun(input), chatSessionId });
  onTestFinished(() => runs.closeAll());
  const deps = {
    ...approval,
    profile: {
      restricted: false,
      activating: false,
      unavailable: false,
      isIssuedCallerIdentity: () => true,
    },
    backend: {
      dbExecute: async () =>
        JSON.stringify({
          rows: [
            {
              ai_policy: JSON.stringify({
                preset: "full",
                toggles: {
                  chat: true,
                  bodyWrite: true,
                  structureWrite: true,
                  knowledgeWrite: true,
                  analysis: true,
                },
              }),
            },
          ],
        }),
    },
  };
  const hold = createLegacyAgentApprovalHold(deps);
  const setTimer = vi.fn((_ms: number, _expire: () => void) => vi.fn());
  const resume = createAgentApprovalResume({ ...deps, setTimer });
  let next = 0;
  async function start(
    route: Route,
    chatMessageId: string,
    senderId = 7,
    operationId = `turn-${chatMessageId}`,
  ) {
    const toolCallId = `call-${++next}`;
    const executionId = `execution-${next}`;
    const key = { senderId, projectId, operationId };
    const call = { senderId, executionId, toolCallId };
    const identity = {
      senderId,
      workspaceId: "workspace",
      profileId: "profile",
      callerId: "caller",
      callerEpoch: 1,
      sessionId: "session",
    };
    const owner = {
      sender: { id: senderId, isDestroyed: () => false },
      callerIdentity: identity,
      senderIsCurrent: () => true,
    };
    const block = { type: "tool_use", id: toolCallId, name, input: scaffold };
    let result: Promise<AgentApprovalBeginResult | undefined>;
    let reopened;
    if (route === "legacy") {
      await hold({
        ...owner,
        args: {
          chatMessageId,
          auditContext: { ...key, executionId, pathId: "chat_agent_main" },
        },
        response: { blocks: [block] },
        model: "model",
      });
      result = wiring.begin(call);
    } else if (route === "Mastra") {
      const mastra = createMastraApproval(approval, {
        ...owner,
        ...deps,
        identity,
        projectId,
        turnId: operationId,
        chatSessionId,
        chatMessageId,
      });
      await mastra.observe([block], executionId, "model");
      result = mastra
        .begin(name, executionId, toolCallId)
        .then((r) => r?.result);
    } else {
      reopened = await resume({
        ...owner,
        projectId,
        operationId,
        runId: "run",
        interaction: {
          interactionId: `saved-${next}`,
          executionId,
          toolCallId,
          version: 1,
          toolName: name,
          argsDigest,
          targetBasis: null,
        },
        ledgerEntry: {
          executionId,
          toolCallId,
          name,
          canonicalArgs: scaffold,
          argsDigest,
          chatMessageId,
          mainOwnedProvenanceId: "",
          model: "model",
          capabilityState: "awaiting_approval",
          executionState: "pending",
        },
      });
      result = wiring.begin(call);
    }
    // 誤って開いた場合にも、拒否の試験をタイムアウトでなくカードの有無で落とす。
    const query = { ...call, projectId };
    let settled = false;
    void result.then(() => {
      settled = true;
    });
    await vi.waitUntil(() => settled || waits.findByCall(query), {
      interval: 1,
    });
    const card = await wiring.get(query);
    return {
      key,
      call,
      card,
      reopened,
      result,
      answer(decision: "approved" | "rejected") {
        if (card.kind !== "awaiting") throw new Error("承認待ちなし");
        expect(
          wiring.answer({
            senderId,
            projectId,
            interactionId: card.interactionId,
            decision,
          }),
        ).toBe("accepted");
      },
    };
  }
  async function refused(route: Route, message: string) {
    const before = [
      recorder.openApproval,
      recorder.updateToolCall,
      recorder.decideApproval,
      recorder.invalidateApproval,
      waits.register,
    ];
    const calls = () => before.map((fn) => vi.mocked(fn).mock.calls.length);
    const counts = calls();
    const request = await start(route, message);
    expect(request.card.kind).toBe("unavailable");
    if (route === "再開")
      expect(request.reopened).toEqual({ kind: "unavailable" });
    await expect(request.result).resolves.toEqual(limit);
    await expect(wiring.begin(request.call)).resolves.toEqual({
      kind: "refused",
      reason: "unavailable",
    });
    expect(calls()).toEqual(counts);
  }
  vi.spyOn(waits, "register");
  return {
    start,
    refused,
    runs,
    recorder,
    setTimer,
    switchChat(id: string) {
      chatSessionId = id;
    },
  };
}

describe.each(routes)("%s の承認上限", (route) => {
  it("同じ応答の回答済み5件を数え、6件目はカードも書き込みもなし", async () => {
    const f = fixture();
    for (let i = 0; i < 5; i++) {
      const request = await f.start(route, "same");
      request.answer("rejected");
      await expect(request.result).resolves.toEqual({ kind: "rejected" });
    }
    await f.refused(route, "same");
    expect((await f.start(route, "other")).card.kind).toBe("awaiting");
  });

  it("4件回答して中断した応答を続けると、あと1件で合計5件に達する", async () => {
    const f = fixture();
    for (let i = 0; i < 4; i++) {
      const request = await f.start(route, "same", 7, "before");
      request.answer("rejected");
      await expect(request.result).resolves.toEqual({ kind: "rejected" });
    }
    const pending = await f.start(route, "same", 7, "before");
    f.runs.close(pending.key, "interrupted");
    await expect(pending.result).resolves.toEqual({ kind: "aborted" });
    const last = await f.start("再開", "same");
    expect(last.card.kind).toBe("awaiting");
    await f.refused(route, "same");
    last.answer("rejected");
    await expect(last.result).resolves.toEqual({ kind: "rejected" });
    await f.refused(route, "same");
  });

  it("中断された待ちは同じ応答を再開しても5件に含まない", async () => {
    const f = fixture();
    const old = await f.start(route, "same", 7, "interrupted");
    f.runs.close(old.key, "interrupted");
    await expect(old.result).resolves.toEqual({ kind: "aborted" });
    for (let i = 0; i < 5; i++) {
      expect((await f.start(route, "same")).card.kind).toBe("awaiting");
    }
    await f.refused(route, "same");
  });

  it.each(["回答", "取りやめ", "中止", "窓の閉じ", "作業場の切替", "時間切れ"])(
    "17件目を拒み、%s で次が通る",
    async (end) => {
      const timed = end === "時間切れ" && route !== "再開";
      if (timed) {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        onTestFinished(() => {
          vi.useRealTimers();
        });
      }
      const f = fixture();
      // 同じ時刻に16件とも満了させず、最初の1件だけを先に開く。
      const earlier = timed ? [await f.start(route, "first")] : [];
      if (timed) await vi.advanceTimersByTimeAsync(1);
      const requests = await Promise.all([
        ...earlier,
        ...Array.from({ length: 16 - earlier.length }, (_, i) =>
          f.start(route, `m${i}`),
        ),
      ]);
      for (const r of requests) expect(r.card.kind).toBe("awaiting");
      await f.refused(route, "overflow");
      expect((await f.start(route, "overflow", 8)).card.kind).toBe("awaiting");
      const first = requests[0];
      if (end === "回答") first.answer("approved");
      if (end === "取りやめ") first.answer("rejected");
      if (end === "中止") f.runs.close(first.key, "stopped");
      if (end === "窓の閉じ") f.runs.closeSender(7);
      if (end === "作業場の切替") f.runs.closeAll();
      if (end === "時間切れ") {
        if (route === "再開") f.setTimer.mock.calls[0][1]();
        else await vi.advanceTimersToNextTimerAsync();
        await expect(first.result).resolves.toEqual({ kind: "timeout" });
        expect(f.recorder.interruptForApprovalTimeout).toHaveBeenCalledOnce();
      }
      expect((await f.start(route, "next")).card.kind).toBe("awaiting");
      if (end === "時間切れ") await f.refused(route, "overflow-again");
      await first.result;
    },
  );
});

async function answerSame(
  f: ReturnType<typeof fixture>,
  operationId: string,
  count: number,
) {
  for (let i = 0; i < count; i++) {
    const request = await f.start("legacy", "same", 7, operationId);
    request.answer("rejected");
    await expect(request.result).resolves.toEqual({ kind: "rejected" });
  }
}

it("上限で拒否された回だけが開いていても、別の会話から戻ると再び拒否する", async () => {
  const f = fixture();
  f.switchChat("before");
  await answerSame(f, "before", 5);
  f.runs.close({ senderId: 7, projectId, operationId: "before" }, "finished");
  await f.refused("legacy", "same");
  f.switchChat("other");
  await answerSame(f, "other", 1);
  f.switchChat("before");
  await f.refused("legacy", "same");
});

it("同じ会話の片方の回を閉じても集計を保ち、2会話の待ちは窓全体で16件まで", async () => {
  const f = fixture();
  await answerSame(f, "first", 4);
  await answerSame(f, "turn-same", 1);
  f.switchChat("other");
  for (let i = 0; i < 8; i++) {
    expect((await f.start("legacy", `other-${i}`)).card.kind).toBe("awaiting");
  }
  f.runs.close({ senderId: 7, projectId, operationId: "first" }, "finished");
  f.switchChat("chat");
  await f.refused("legacy", "same");
  for (let i = 0; i < 8; i++) {
    expect((await f.start("legacy", `chat-${i}`)).card.kind).toBe("awaiting");
  }
  await f.refused("legacy", "overflow");
});

it("別の会話で回答しても、開いたままの応答は4件のあと1件だけ通る", async () => {
  const f = fixture();
  await answerSame(f, "turn-same", 4);
  f.switchChat("other");
  await answerSame(f, "other", 1);
  f.switchChat("chat");
  await answerSame(f, "turn-same", 1);
  await f.refused("legacy", "same");
});

it("別の会話の要求後に決着した待ちも元の会話に加算する", async () => {
  const f = fixture();
  const pending = await f.start("Mastra", "same");
  f.switchChat("other");
  await answerSame(f, "other", 1);
  pending.answer("rejected");
  await expect(pending.result).resolves.toEqual({ kind: "rejected" });
  f.switchChat("chat");
  await answerSame(f, "turn-same", 4);
  await f.refused("再開", "same");
});

it.each(["窓の閉じ", "作業場の切替"])(
  "%s で開いていた全会話の回答数を消す",
  async (change) => {
    const f = fixture();
    for (const chat of ["chat", "other"]) {
      f.switchChat(chat);
      await answerSame(f, chat, 5);
    }
    if (change === "窓の閉じ") f.runs.closeSender(7);
    else f.runs.closeAll();
    for (const chat of ["other", "chat"]) {
      f.switchChat(chat);
      await answerSame(f, `new-${chat}`, 1);
    }
  },
);

it("別の会話に移ってから前の会話の最後の回が閉じても回答数を消す", async () => {
  const f = fixture();
  await answerSame(f, "before", 5);
  f.switchChat("other");
  await answerSame(f, "other", 1);
  f.runs.close({ senderId: 7, projectId, operationId: "before" }, "finished");
  f.switchChat("chat");
  await answerSame(f, "after", 1);
});

it.each(["会話", "窓", "作業場"])(
  "%s が変わると回答済みの数を消す",
  async (change) => {
    const f = fixture();
    for (let i = 0; i < 5; i++) {
      const request = await f.start("legacy", "same", 7, "before");
      request.answer("rejected");
      await request.result;
    }
    f.runs.close(
      { senderId: 7, projectId, operationId: "before" },
      "interrupted",
    );
    if (change === "窓") f.runs.closeSender(7);
    if (change === "作業場") f.runs.closeAll();
    if (change === "会話") {
      f.switchChat("other");
      const other = await f.start("Mastra", "same", 7, "other");
      expect(other.card.kind).toBe("awaiting");
      f.switchChat("chat");
    }
    expect((await f.start("再開", "same")).card.kind).toBe("awaiting");
  },
);

it("時間切れで中断した再開分は次の5件に含まない", async () => {
  const f = fixture();
  const old = await f.start("再開", "same", 7, "expired");
  f.setTimer.mock.calls[0][1]();
  await expect(old.result).resolves.toEqual({ kind: "timeout" });
  expect(f.recorder.interruptForApprovalTimeout).toHaveBeenCalledOnce();
  for (let i = 0; i < 5; i++) {
    expect((await f.start("再開", "same")).card.kind).toBe("awaiting");
  }
  await f.refused("再開", "same");
});

it("書き込み前に枠を確保し、開けなかった分は戻す", async () => {
  const f = fixture();
  vi.mocked(f.recorder.updateToolCall).mockRejectedValueOnce(
    new Error("failed"),
  );
  await expect((await f.start("legacy", "same")).result).resolves.toEqual({
    kind: "refused",
    reason: "port_failed",
  });
  const requests = await Promise.all(
    Array.from({ length: 6 }, (_, i) => f.start(routes[i % 3], "same")),
  );
  expect(requests.filter((r) => r.card.kind === "awaiting")).toHaveLength(5);
  const refused = requests.find((r) => r.card.kind === "unavailable");
  await expect(refused?.result).resolves.toEqual(limit);
});

it("3経路で枠を共有し、中断した待ちは次の応答に持ち越さない", async () => {
  const f = fixture();
  const first = await f.start("legacy", "old");
  for (let i = 0; i < 15; i++) {
    expect((await f.start(routes[i % 3], `m${i}`)).card.kind).toBe("awaiting");
  }
  await f.refused("Mastra", "next");
  f.runs.close(first.key, "interrupted");
  await expect(first.result).resolves.toEqual({ kind: "aborted" });
  expect((await f.start("再開", "next")).card.kind).toBe("awaiting");
});
