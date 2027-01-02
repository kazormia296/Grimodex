import { expect, it, onTestFinished, vi } from "vitest";
import { AGENT_RUN_FIXED_TEXT_LOCALES } from "../shared/agentRunFixedTextLocales.js";
import { deferred } from "../test-fixtures/deferred.js";
import { AGENT_APPROVAL_WAIT_TIMEOUT_MS } from "./agentApprovalExchange.js";
import { FakeAgentRunApprovalPort } from "./agentRunApprovalPort.fake.js";
import type { AgentRunResolution } from "./agentRunRecorderPort.js";
import { agentToolInputDigest } from "./agentToolInputDigest.js";
import type { AgentWireArgs } from "./mastra/agentWire.js";
import { approvalFixture } from "./mastraApproval.testSupport.js";
import { fixture, projectId } from "./mastraTurnOwner.stopWrite.testSupport.js";

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: () => null },
  ipcMain: { handle: vi.fn() },
}));
vi.mock("./shellCommands.js", () => ({
  buildShellCommandHandlers: () => ({}),
  registerShellBridgeHandlers: vi.fn(),
}));

const write = {
  id: "remove",
  name: "remove_event_relation",
  input: { causeEventId: "e1", effectEventId: "e2" },
} as const;
const help = {
  id: "help",
  name: "get_app_help",
  input: { id: "topic:layout.presets" },
} as const;

async function waitingTurn() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const { approval, wiring, send } = approvalFixture(false);
  const port = new FakeAgentRunApprovalPort();
  const { runId } = port.createRunningRun("run");
  const recorder = Object.assign(port, {
    resolveRun: (): AgentRunResolution => ({
      kind: "recorded",
      runId,
      isCurrent: () => true,
      transact: (op) => op(port.readRun(runId).version),
    }),
  });
  const h = fixture([write, help], "", { approval: { ...approval, recorder } });
  h.backend.agentEventRelationRemove = h.writer;
  h.backend.dbExecute = async (sql) => {
    if (sql.includes("ai_policy")) return h.policyRow(true);
    const relation = {
      cause: "e1",
      version: 1,
      effect: "e2",
      other: 1,
      relation: "e1",
      title: "a",
      effectTitle: "b",
    };
    return JSON.stringify({ __grimodexDbResultKind: "read", rows: [relation] });
  };
  // 次の送信を待たず、同じ応答に含まれる二つ目の道具の実行を観測する。
  const model = vi.spyOn(h.backend, "sendAgentMessage");
  model.mockImplementationOnce(async (args) => {
    const { auditContext, model } = args as AgentWireArgs;
    await port.appendToolCalls(runId, [
      {
        toolCallId: write.id,
        name: write.name,
        canonicalArgs: write.input,
        argsDigest: agentToolInputDigest(write.name, write.input)!,
        executionId: auditContext.executionId,
        chatMessageId: "message",
        mainOwnedProvenanceId: "",
        model: model ?? "fixture",
        capabilityState: "not_issued",
        executionState: "pending",
      },
    ]);
    return JSON.stringify({
      blocks: [write, help].map((call) => ({ type: "tool_use", ...call })),
      stopReason: "tool_use",
    });
  });
  model.mockResolvedValue(
    JSON.stringify({
      blocks: [{ type: "text", content: "done" }],
      stopReason: "end_turn",
    }),
  );
  const opened = deferred<void>();
  send.mockImplementationOnce(() => {
    opened.resolve();
    return true;
  });
  const next = vi.fn();
  void h.question.then(next);
  const loop = h.run();
  onTestFinished(async () => {
    h.stop();
    await loop.finally(() => vi.useRealTimers());
  });
  await Promise.race([opened.promise, loop]);
  const pending = await port.getPendingApproval(runId);
  expect(pending?.toolCallId).toBe(write.id);
  const scope = {
    senderId: h.context.sender.id,
    projectId,
    interactionId: pending!.interactionId,
  };
  const card = () => wiring.get(scope);
  expect(card()).toMatchObject({ kind: "awaiting", toolCallId: write.id });

  async function answer(decision: "approved" | "rejected") {
    expect(h.writer).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    expect(wiring.answer({ ...scope, decision })).toBe("accepted");
    const question = await Promise.race([h.question, loop]);
    if (!("requestId" in question)) throw new Error("次の道具が呼ばれなかった");
    expect(question.toolCallId).toBe(help.id);
    await h.owner.answer(h.context, {
      requestId: question.requestId,
      result: {
        toolCallId: help.id,
        name: help.name,
        content: {},
        summary: "help",
        tokensUsed: 1,
      },
    });
    expect((await loop).stoppedReason).toBe("completed");
    expect(model).toHaveBeenCalledTimes(2);
  }
  return { h, port, runId, scope, card, model, next, loop, answer };
}

it("作者の回答までは同じ応答の次の道具を呼ばない", async () => {
  const { h, model, next, loop, card } = await waitingTurn();
  await vi.advanceTimersByTimeAsync(AGENT_APPROVAL_WAIT_TIMEOUT_MS - 1);
  expect(card()).toMatchObject({ kind: "awaiting" });
  expect(await Promise.race([loop, "pending"])).toBe("pending");
  expect(h.writer).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();
  expect(model).toHaveBeenCalledOnce();
});

it("承認すると一度だけ書き込んでから回を続ける", async () => {
  const { h, next, answer } = await waitingTurn();
  await answer("approved");
  expect(h.writer).toHaveBeenCalledOnce();
  expect(h.sendWriteCompleted).toHaveBeenCalledOnce();
  expect(h.sendWriteCompleted).toHaveBeenCalledBefore(next);
});

it("却下すると書き込まず、拒否を道具のエラーとして返して回を続ける", async () => {
  const { h, model, answer } = await waitingTurn();
  await answer("rejected");
  expect(h.writer).not.toHaveBeenCalled();
  expect(model.mock.calls[1]?.[0]).toMatchObject({
    messages: expect.arrayContaining([
      {
        role: "tool_result",
        toolUseId: write.id,
        isError: true,
        content: `Error: ${AGENT_RUN_FIXED_TEXT_LOCALES.ja.rejected}`,
      },
    ]),
  });
});

it("30分間回答がないと回を中断し、同じ承認を pending で残す", async () => {
  const { h, port, runId, scope, card, model, next, loop } =
    await waitingTurn();
  expect(AGENT_APPROVAL_WAIT_TIMEOUT_MS).toBe(30 * 60 * 1000);
  await vi.advanceTimersByTimeAsync(AGENT_APPROVAL_WAIT_TIMEOUT_MS);
  expect((await loop).stoppedReason).toBe("aborted");
  expect(port.readRun(runId).status).toBe("interrupted");
  expect(port.readInteraction(scope.interactionId)?.status).toBe("pending");
  expect(card()).toMatchObject({ kind: "closed", state: "suspended" });
  expect(h.writer).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();
  expect(model).toHaveBeenCalledOnce();
});

it("承認待ちで停止すると終端の片付けで pending が cancelled になる", async () => {
  const { h, port, runId, scope, card, next, loop } = await waitingTurn();
  expect(h.stop()).toBe(true);
  expect((await loop).stoppedReason).toBe("aborted");
  expect(card()).toMatchObject({ kind: "closed", state: "cancelled" });
  expect(h.writer).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();
  // 回の返却後、保存側が行う終端処理は既存の fake port に任せる。
  port.stopRun(runId);
  expect(port.readInteraction(scope.interactionId)?.status).toBe("cancelled");
  expect(await port.getPendingApproval(runId)).toBeNull();
});
