import { afterEach, expect, it, vi } from "vitest";
import { AGENT_RUN_FIXED_TEXT_LOCALES } from "../shared/agentRunFixedTextLocales.js";
import { TOOL_INPUT_NOT_OBJECT_MESSAGE } from "../shared/agentToolFailure.js";
import { AGENT_APPROVAL_WAIT_TIMEOUT_MS } from "./agentApprovalExchange.js";
import { approvalFixture, scaffold } from "./mastraApproval.testSupport.js";
import { consumeAndBindAgentAuthorityCapability } from "./ipc.js";
import { fixture, projectId } from "./mastraTurnOwner.stopWrite.testSupport.js";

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

afterEach(() => vi.useRealTimers());
const tools = [
  { name: "delete_event", input: { eventId: "e1" } },
  {
    name: "remove_event_relation",
    input: { causeEventId: "e1", effectEventId: "e2" },
  },
  {
    name: "apply_ai_tree_plan",
    input: {
      kind: "reorganize",
      ops: [{ op: "rename", nodeId: "scene", title: "new" }],
    },
  },
] as const;
const card = JSON.stringify({
  title: "event",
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

it("6件目の上限拒否を、他の拒否と同じ形で AI に返す", async () => {
  const { approval, wiring } = approvalFixture(false);
  const calls = Array.from({ length: 6 }, (_, i) => ({
    id: `call-${i}`,
    name: "apply_ai_tree_plan" as const,
    input: scaffold,
  }));
  const h = fixture(calls, "", { approval });
  const send = vi.spyOn(h.backend, "sendAgentMessage");
  const opened = approval.runs.opened;
  vi.spyOn(approval.runs, "opened").mockImplementation((call) => {
    opened(call);
    wiring.answer({ ...call, projectId, decision: "rejected" });
  });
  const result = await h.run();
  const text = "承認を求められる数の上限を超えた。";
  expect(result.toolCallRecords[5]?.resultSummary).toBe(text);
  expect(approval.recorder.openApproval).toHaveBeenCalledTimes(5);
  expect(h.writer).not.toHaveBeenCalled();
  expect(h.bindWriteCapability).not.toHaveBeenCalled();
  expect(send.mock.calls.at(-1)?.[0]).toMatchObject({
    messages: expect.arrayContaining([
      {
        role: "tool_result",
        toolUseId: "call-4",
        isError: true,
        content: `Error: ${AGENT_RUN_FIXED_TEXT_LOCALES.ja.rejected}`,
      },
      {
        role: "tool_result",
        toolUseId: "call-5",
        isError: true,
        content: `Error: ${text}`,
      },
    ]),
  });
});

it("引数を読めなかった呼び出しは、承認の用意をせずに断る", async () => {
  const { approval } = approvalFixture(false);
  const resolveRun = vi.spyOn(approval.recorder, "resolveRun");
  const unreadable = {
    id: "call",
    name: "apply_ai_tree_plan" as const,
    input: {},
    inputUnreadable: true,
  };
  const h = fixture([unreadable], "", { approval });
  const result = await h.run();
  expect(result.toolCallRecords.map((r) => r.resultSummary)).toEqual([
    TOOL_INPUT_NOT_OBJECT_MESSAGE,
  ]);
  expect(resolveRun).not.toHaveBeenCalled();
  expect(approval.recorder.openApproval).not.toHaveBeenCalled();
  expect(h.writer).not.toHaveBeenCalled();
});

it("承認が表示されている間は同じ窓の UI 道具を待たせる", async () => {
  const { approval, wiring } = approvalFixture(false);
  const held = vi.spyOn(approval.runs, "holdForMain");
  const h = fixture(
    [{ id: "call", name: "apply_ai_tree_plan", input: scaffold }],
    "",
    { approval },
  );
  const started = h.run();
  try {
    await vi.waitFor(() => expect(approval.waits.size).toBe(1));
    const { operationId, senderId } = held.mock.calls[0]![0];
    const { interactionId } = vi.mocked(approval.recorder.openApproval).mock
      .calls[0]![0];
    const shown = vi.fn();
    void h.question.then(shown);
    const ui = h.owner.requestUiTool(operationId, "ui", "get_ui_state", {});
    void ui.catch(() => undefined);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(shown).not.toHaveBeenCalled();
    expect(
      wiring.answer({
        senderId,
        projectId,
        interactionId,
        decision: "rejected",
      }),
    ).toBe("accepted");
    const q = await h.question;
    await h.owner.answer(h.context, {
      requestId: q.requestId,
      result: {
        name: q.toolName,
        toolCallId: q.toolCallId,
        content: {},
        summary: "ok",
        tokensUsed: 1,
      },
    });
    await expect(ui).resolves.toMatchObject({ toolCallId: "ui" });
    await started;
  } finally {
    h.stop();
    await started.catch(() => undefined);
  }
});

it("承認受理から送信直前の権限確認までに61秒経つと適用を送らない", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { approval } = approvalFixture();
  const h = fixture(
    [{ id: "call", name: "apply_ai_tree_plan", input: scaffold }],
    "",
    { approval },
  );
  const begin = approval.runs.beginFromMain;
  const delayed = vi.fn();
  approval.runs.beginFromMain = async (call) => {
    const result = await begin(call);
    vi.spyOn(h.backend, "dbExecute").mockImplementationOnce(async () => {
      delayed();
      vi.setSystemTime(Date.now() + 61_000);
      return h.policyRow(true);
    });
    return result;
  };
  const shown = vi.fn();
  void h.question.then(shown);
  const started = h.run();
  try {
    await vi.waitFor(() => expect(delayed).toHaveBeenCalledOnce());
    expect(shown).not.toHaveBeenCalled();
    const result = await started;
    expect(result.toolCallRecords[0]?.resultSummary).toBe(
      AGENT_RUN_FIXED_TEXT_LOCALES.ja.notExecuted,
    );
  } finally {
    h.stop();
    await started.catch(() => undefined);
  }
});

for (const tool of tools) {
  const delegated = tool.name === "apply_ai_tree_plan";
  it("交換なしでは応答時の許可を使わない: " + tool.name, async () => {
    const h = fixture([{ id: "call", ...tool }]);
    h.issueWriteCapabilities.mockImplementationOnce(
      async (_, args, response) => ({
        ...response,
        agentAuthorityCapabilities: {
          call: {
            capability: "untrusted",
            chatMessageId: "message",
            executionId: args.auditContext.executionId,
            mainOwnedProvenanceId: "untrusted",
          },
        },
      }),
    );
    const result = await h.run();
    expect(result.toolCallRecords[0]?.resultSummary).toBe(
      "承認を開けなかったため実行していません",
    );
    expect(h.bindWriteCapability).not.toHaveBeenCalled();
    expect(h.writer).not.toHaveBeenCalled();
  });
  it.each([
    "approved",
    "rejected",
    "expired",
    "stop",
    "superseded",
    "target_changed",
    "interrupted",
    "switch_waiting",
    "switch_approved",
    ...(delegated ? [] : ["revoked_after_bind"]),
  ])(`${tool.name}: %s`, async (outcome) => {
    if (outcome === "expired")
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { approval, wiring, begin, close, send } = approvalFixture(false);
    const h = fixture([{ id: "call", ...tool }], "", { approval });
    const version = vi.fn(() => 1);
    if (outcome === "target_changed") version.mockReturnValueOnce(0);
    h.backend.dbExecute = async (sql) => {
      if (sql.includes("ai_policy")) return h.policyRow(true);
      const rows = sql.includes("event_card")
        ? [
            { kind: "event", id: "e1", value: version(), total: 2 },
            { kind: "event_card", id: "e1", value: card, total: 2 },
          ]
        : sql.includes("cause_id")
          ? [
              {
                cause: "e1",
                version: version(),
                effect: "e2",
                other: 1,
                relation: "e1",
                title: "a",
                effectTitle: "b",
              },
            ]
          : [{ id: "scene", version: version(), title: "old", parent: null }];
      return JSON.stringify({ __grimodexDbResultKind: "read", rows });
    };
    Object.assign(h.backend, {
      agentEventDeleteCheckMain: () => "deletable",
      eventGetVersion: async () => "1",
      agentEventDelete: h.writer,
      agentEventRelationRemove: h.writer,
    });
    if (outcome === "revoked_after_bind") {
      h.bindWriteCapability.mockImplementationOnce(async (...args) => {
        const bound = await consumeAndBindAgentAuthorityCapability(...args);
        approval.runs.closeSender(7);
        return bound;
      });
    }
    const switched =
      outcome === "switch_waiting" || outcome === "switch_approved";
    const aborted = "MASTRA_AGENT_TURN_ABORTED: workspace-switch";
    const switchingRead = vi.fn(async (_sql: string) => {
      h.profile.isIssuedCallerIdentity = () => false;
      return h.policyRow(true);
    });
    if (outcome === "switch_approved" && delegated) {
      // 委譲の道具は画面が束縛する。承認の後、画面へ送る前の方針の読みで切り替える。
      approval.runs.beginFromMain = async (call) => {
        const result = await begin(call);
        vi.spyOn(h.backend, "dbExecute").mockImplementationOnce(switchingRead);
        return result;
      };
    } else if (outcome === "switch_approved") {
      h.bindWriteCapability.mockImplementationOnce(async (...args) => {
        const bound = await consumeAndBindAgentAuthorityCapability(...args);
        h.profile.isIssuedCallerIdentity = () => false;
        return bound;
      });
    }
    const question = vi.fn();
    void h.question.then(question);
    const started = h.run();
    try {
      if (outcome !== "target_changed") {
        await vi.waitFor(() => expect(approval.waits.size).toBe(1));
        const { interactionId } = vi.mocked(approval.recorder.openApproval).mock
          .calls[0]![0];
        const scope = { senderId: 7, projectId, interactionId };
        expect(send).toHaveBeenCalledWith(7, "agent-approval:changed", {
          projectId,
          interactionId,
          conversationId: "chat",
        });
        expect(wiring.get(scope)).toMatchObject({
          kind: "awaiting",
          card: { toolName: tool.name },
        });
        expect(h.writer).not.toHaveBeenCalled();
        expect(question).not.toHaveBeenCalled();
        if (outcome === "expired") {
          await vi.advanceTimersByTimeAsync(AGENT_APPROVAL_WAIT_TIMEOUT_MS);
          expect(
            approval.recorder.interruptForApprovalTimeout,
          ).toHaveBeenCalledOnce();
        } else if (outcome === "interrupted") {
          const rejected = expect(started).rejects.toThrow(/ABORTED/);
          h.context.sender.emit("destroyed");
          await rejected;
          expect(close).toHaveBeenCalledWith(expect.anything(), "interrupted");
        } else if (outcome === "switch_waiting") {
          const rejected = expect(started).rejects.toThrow(aborted);
          const switching = h.owner.quiesceForWorkspaceSwitch();
          // 切替を呼んだ時点（最初の await の前）で、承認は閉じている。
          expect(close).toHaveBeenCalledWith(expect.anything(), "interrupted");
          expect(wiring.answer({ ...scope, decision: "approved" })).toBe(
            "unknown",
          );
          const lease = await switching;
          await rejected;
          expect(wiring.answer({ ...scope, decision: "approved" })).toBe(
            "unknown",
          );
          // 閉じた後の続きを走らせてから、書込みの回数を数える。
          await new Promise<void>((resolve) => setImmediate(resolve));
          await lease.resume(true);
        } else {
          if (outcome === "superseded") version.mockReturnValue(2);
          if (outcome === "stop") {
            const update = approval.recorder.updateToolCall;
            vi.mocked(update).mockImplementationOnce(async () => {
              h.stop();
            });
          }
          expect(
            wiring.answer({
              ...scope,
              decision: outcome === "rejected" ? "rejected" : "approved",
            }),
          ).toBe("accepted");
          if (outcome === "switch_approved")
            await expect(started).rejects.toThrow(aborted);
          if (outcome === "approved" && delegated) {
            const q = await h.question;
            expect(q.authorization?.capability).toBeTruthy();
            await h.owner.answer(h.context, {
              requestId: q.requestId,
              result: {
                name: "apply_ai_tree_plan",
                toolCallId: q.toolCallId,
                content: { renamedIds: ["scene"] },
                undoId: "undo",
                summary: "ok",
                tokensUsed: 1,
              },
            });
          }
        }
      }
      if (outcome !== "interrupted" && !switched) {
        const loop = await started;
        if (outcome === "expired" || outcome === "stop") {
          expect(loop.stoppedReason).toBe("aborted");
          expect(h.sends()).toBe(1);
        } else if (outcome !== "approved") {
          expect(loop.toolCallRecords[0]?.resultSummary).toBe(
            outcome === "target_changed"
              ? "承認を開けなかったため実行していません"
              : AGENT_RUN_FIXED_TEXT_LOCALES.ja[
                  outcome === "rejected" ? "rejected" : "notExecuted"
                ],
          );
        }
      }
      expect(begin).toHaveBeenCalledOnce();
      if (switched)
        expect(close).toHaveBeenCalledWith(expect.anything(), "interrupted");
      if (outcome === "switch_waiting")
        expect(h.bindWriteCapability).not.toHaveBeenCalled();
      if (outcome === "switch_approved" && delegated) {
        expect(switchingRead).toHaveBeenCalledOnce();
        expect(switchingRead.mock.calls[0]![0]).toContain("ai_policy");
        expect(h.bindWriteCapability).not.toHaveBeenCalled();
      }
      if (
        outcome === "revoked_after_bind" ||
        (outcome === "switch_approved" && !delegated)
      ) {
        expect(h.bindWriteCapability).toHaveBeenCalledOnce();
        await expect(
          h.bindWriteCapability.mock.results[0]!.value,
        ).resolves.not.toBeNull();
      }
      if (outcome === "target_changed") {
        await expect(begin.mock.results[0]!.value).resolves.toEqual({
          kind: "refused",
          reason: "target_changed",
        });
        expect(send).not.toHaveBeenCalled();
      }
      if (outcome === "superseded")
        await expect(begin.mock.results[0]!.value).resolves.toEqual({
          kind: "superseded",
        });
      if (outcome === "stop")
        expect(close).toHaveBeenCalledWith(expect.anything(), "stopped");
      expect(close).toHaveBeenCalledWith(expect.anything(), "finished");
      expect(h.writer).toHaveBeenCalledTimes(
        outcome === "approved" && !delegated ? 1 : 0,
      );
      expect(question).toHaveBeenCalledTimes(
        outcome === "approved" && delegated ? 1 : 0,
      );
    } finally {
      h.stop();
      await started.catch(() => undefined);
    }
  });
}
