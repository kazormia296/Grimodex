import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { AGENT_APPROVAL_FIXED_TEXT_LOCALES } from "../shared/agentRunFixedTextLocales.js";
import { AGENT_RUN_LEDGER_ENTRY_ARGS_MAX_BYTES } from "../shared/agentRunLimits.js";
import { AGENT_APPROVAL_WAIT_TIMEOUT_MS } from "./agentApprovalExchange.js";
import {
  mastraApprovalArgsTooLarge,
  recalledMastraApprovalError,
} from "./agentApprovalProtectedTools.js";
import { createMastraApproval } from "./mastraApproval.js";
import { approvalFixture } from "./mastraApproval.testSupport.js";

vi.mock("electron", () => ({ BrowserWindow: {} }));
vi.mock("./shellCommands.js", () => ({}));
vi.mock("./windows.js", () => ({}));

afterEach(() => vi.useRealTimers());

const name = "remove_event_relation";
const call = { executionId: "execution", toolCallId: "call" };
const scope = { senderId: 7, projectId: "project" };
const args = [name, call.executionId, call.toolCallId] as const;

async function fixture() {
  vi.useFakeTimers();
  const { approval, wiring, begin } = approvalFixture(false);
  const { recorder } = approval;
  const recordDetachedApprovalFailure = vi.fn();
  const resolve = recorder.resolveRun;
  recorder.resolveRun = (input) => ({
    ...resolve(input),
    recordDetachedApprovalFailure,
  });
  const mastra = createMastraApproval(approval, {
    ...scope,
    turnId: "turn",
    chatSessionId: "chat",
    chatMessageId: "message",
    sender: { id: scope.senderId, isDestroyed: () => false },
    senderIsCurrent: () => true,
    identity: {
      senderId: scope.senderId,
      workspaceId: "workspace",
      profileId: "profile",
      callerId: "caller",
      callerEpoch: 1,
      sessionId: "session",
    },
    profile: {
      restricted: false,
      activating: false,
      unavailable: false,
      isIssuedCallerIdentity: () => true,
    },
    backend: {
      dbExecute: async (sql) =>
        JSON.stringify({
          __grimodexDbResultKind: "read",
          rows: sql.includes("ai_policy")
            ? [
                {
                  ai_policy: JSON.stringify({
                    preset: "full",
                    toggles: {
                      chat: true,
                      bodyWrite: true,
                      analysis: true,
                      knowledgeWrite: true,
                    },
                  }),
                },
              ]
            : [
                {
                  cause: "e1",
                  version: 1,
                  effect: "e2",
                  other: 1,
                  relation: "e1",
                  title: "a",
                  effectTitle: "b",
                },
              ],
        }),
    },
  });
  await mastra.observe(
    [
      {
        id: call.toolCallId,
        name,
        input: { causeEventId: "e1", effectEventId: "e2" },
      },
    ],
    call.executionId,
    "model",
  );
  return {
    mastra,
    recorder,
    wiring,
    begin,
    waits: approval.waits,
    runs: approval.runs,
    recordDetachedApprovalFailure,
    async start() {
      const started = mastra.begin(...args, { detached: true });
      const returned = vi.fn();
      void started.then(returned);
      await vi.advanceTimersByTimeAsync(0);
      expect(returned).toHaveBeenCalledOnce();
      const wait = await started;
      if (!wait) throw new Error("承認の預かりなし");
      return wait;
    },
  };
}

it.each(["timer", "late answer"])(
  "切り出した承認だけを30分で閉じ、発行も中断もしない: %s",
  async (trigger) => {
    const f = await fixture();
    const wait = await f.start();
    const interactionId = await wait.opened;
    if (!interactionId) throw new Error("承認待ちなし");
    const query = { ...scope, interactionId };
    expect(f.wiring.get(query)).toMatchObject({ kind: "awaiting", ...call });
    expect(f.recorder.openApproval).toHaveBeenCalledWith(
      expect.objectContaining({ ...call, detached: true }),
    );
    const done = vi.fn();
    void wait.completion.then(done);
    await vi.advanceTimersByTimeAsync(AGENT_APPROVAL_WAIT_TIMEOUT_MS - 1);
    expect(done).not.toHaveBeenCalled();
    expect(f.recorder.invalidateApproval).not.toHaveBeenCalled();
    if (trigger === "timer") await vi.advanceTimersByTimeAsync(1);
    else vi.setSystemTime(Date.now() + 1);
    const answer = () => f.wiring.answer({ ...query, decision: "approved" });
    expect(answer()).toBe("unknown");
    const settled = await wait.completion;
    expect(settled.result).toEqual({ kind: "expired" });
    expect(settled.grant).toBeUndefined();
    expect(settled.stillApproved()).toBe(false);
    expect(f.waits.size).toBe(0);
    expect(answer()).toBe("unknown");
    expect(await f.mastra.begin(...args)).toBeUndefined();
    expect(f.wiring.get(query)).toEqual({ kind: "unavailable" });
    expect(f.recorder.invalidateApproval).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        interactionId,
        detached: call,
        outcome: "expired",
      }),
    );
    expect(f.recorder.interruptForApprovalTimeout).not.toHaveBeenCalled();
    expect(f.recorder.decideApproval).not.toHaveBeenCalled();
    expect(f.recorder.updateToolCall).toHaveBeenCalledExactlyOnceWith(
      "run",
      call,
      { capabilityState: "awaiting_approval" },
    );
    expect(f.recordDetachedApprovalFailure).not.toHaveBeenCalled();
  },
);

it("預かりの鍵が一致する1回だけ開始し、決着の時点で許可を返す", async () => {
  const f = await fixture();
  expect(
    await f.mastra.begin(name, "other", call.toolCallId, { detached: true }),
  ).toBeUndefined();
  const wait = await f.start();
  const interactionId = await wait.opened;
  if (!interactionId) throw new Error("承認待ちなし");
  expect(await f.mastra.begin(...args, { detached: true })).toBeUndefined();
  expect(f.begin).toHaveBeenCalledExactlyOnceWith({
    senderId: scope.senderId,
    ...call,
  });
  expect(f.recorder.decideApproval).not.toHaveBeenCalled();
  expect(
    f.wiring.answer({ ...scope, interactionId, decision: "approved" }),
  ).toBe("accepted");
  const settled = await wait.completion;
  expect(settled.result.kind).toBe("approved");
  expect(settled.grant).toBeDefined();
  expect(settled.stillApproved()).toBe(true);
  expect(f.recorder.decideApproval).toHaveBeenCalledWith(
    expect.objectContaining({
      interactionId,
      detached: call,
      decision: "approved",
    }),
  );
  f.mastra.close("stopped");
  expect(settled.stillApproved()).toBe(false);
});

it.each(["rejected", "approved"] as const)(
  "切り出しでは承認の回答だけが照合前に列を取り、停止なら発行しない: %s",
  async (decision) => {
    const f = await fixture();
    const beforeApproval = vi.fn(async () => f.mastra.close("stopped"));
    const wait = await f.mastra.begin(...args, {
      detached: true,
      beforeApproval,
    });
    const interactionId = await wait?.opened;
    if (!interactionId || !wait) throw new Error("承認待ちなし");
    expect(beforeApproval).not.toHaveBeenCalled();
    expect(f.wiring.answer({ ...scope, interactionId, decision })).toBe(
      "accepted",
    );
    const result = await wait.completion;
    expect(result.result.kind).toBe(
      decision === "approved" ? "aborted" : "rejected",
    );
    expect(beforeApproval).toHaveBeenCalledTimes(
      decision === "approved" ? 1 : 0,
    );
    expect(result.grant).toBeUndefined();
    expect(f.recorder.updateToolCall).not.toHaveBeenCalledWith(
      "run",
      call,
      expect.objectContaining({ capabilityState: "issued" }),
    );
  },
);

it("開く前の拒否でも両段を解き、待ちを登録しない", async () => {
  const f = await fixture();
  vi.mocked(f.recorder.openApproval).mockRejectedValueOnce(new Error());
  const wait = await f.start();
  expect(await wait.opened).toBeUndefined();
  expect((await wait.completion).result).toEqual({
    kind: "refused",
    reason: "port_failed",
  });
  expect(f.wiring.get({ ...scope, ...call })).toEqual({ kind: "unavailable" });
});

it.each(["abort", "throw"])(
  "登録直後の通知中に %s でも開始と決着を解き、登録を外す",
  async (cause) => {
    const f = await fixture();
    vi.spyOn(f.runs, "opened").mockImplementationOnce(() => {
      if (cause === "throw") throw new Error();
      f.mastra.close("finished");
    });
    const wait = await f.start();
    expect(await wait.opened).toBeUndefined();
    expect((await wait.completion).result.kind).toBe(
      cause === "throw" ? "refused" : "aborted",
    );
    expect(f.waits.size).toBe(0);
    expect(f.recorder.decideApproval).not.toHaveBeenCalled();
  },
);

it("期限切れの記録に失敗した場合は期限切れとせず、要確認にする", async () => {
  const f = await fixture();
  vi.mocked(f.recorder.invalidateApproval).mockRejectedValueOnce(new Error());
  const wait = await f.start();
  expect(await wait.opened).toBeTruthy();
  await vi.advanceTimersByTimeAsync(AGENT_APPROVAL_WAIT_TIMEOUT_MS);
  expect((await wait.completion).result).toEqual({
    kind: "refused",
    reason: "port_failed",
  });
  expect(f.waits.size).toBe(0);
  expect(f.recordDetachedApprovalFailure).toHaveBeenCalledOnce();
  expect(f.recorder.interruptForApprovalTimeout).not.toHaveBeenCalled();
});

it("切り出さない場合は決着を待ち、30分後も通常の timeout を返す", async () => {
  const f = await fixture();
  const result = f.mastra.begin(...args);
  const done = vi.fn();
  void result.then(done);
  await vi.advanceTimersByTimeAsync(AGENT_APPROVAL_WAIT_TIMEOUT_MS - 1);
  expect(done).not.toHaveBeenCalled();
  expect(f.wiring.get({ ...scope, ...call })).toMatchObject({
    kind: "awaiting",
  });
  await vi.advanceTimersByTimeAsync(1);
  expect((await result)?.result).toEqual({ kind: "timeout" });
  expect(f.recorder.interruptForApprovalTimeout).toHaveBeenCalledOnce();
  expect(f.recorder.invalidateApproval).not.toHaveBeenCalled();
});

it("承認の断りの印と既存の固定文の照合値がともに一致した時だけ、想起で文に戻す", () => {
  const { tooLarge } = AGENT_APPROVAL_FIXED_TEXT_LOCALES.ja;
  const args = { reason: "request_too_large", digest: "a".repeat(64) };
  const call = {
    toolName: "delete_event",
    state: "output-error",
    args,
    errorText: `sha256:${createHash("sha256").update(JSON.stringify(tooLarge)).digest("hex")}`,
  };
  expect(recalledMastraApprovalError(call)).toBe(tooLarge);
  for (const other of [
    { toolName: "create_event" },
    { state: "result" },
    { args: { ...args, eventId: "normal" } },
    { args: { ...args, digest: "short" } },
    { args: { ...args, reason: "rejected" } },
    { errorText: `sha256:${"0".repeat(64)}` },
  ]) {
    expect(recalledMastraApprovalError({ ...call, ...other })).toBeUndefined();
  }
});

it.each(["delete_event", "remove_event_relation", "apply_ai_tree_plan"])(
  "%s は入れ子の大きな整数を Native で再直列化したときの増分も合算する",
  (name) => {
    const values = [2 ** 53 + 2, { n: -1.0000000000000002e16 }];
    const overhead = Buffer.byteLength(JSON.stringify({ values, text: "" }));
    // Native では末尾の .0 が 2 byte、指数表記への変換でさらに 5 byte 増える。
    const text = "x".repeat(
      AGENT_RUN_LEDGER_ENTRY_ARGS_MAX_BYTES - overhead - 7,
    );
    expect(mastraApprovalArgsTooLarge(name, { values, text })).toBe(false);
    expect(mastraApprovalArgsTooLarge(name, { values, text: text + "x" })).toBe(
      true,
    );
  },
);

it("Native で短くなる値も Main で上限を超えたら断る。承認不要の道具は対象外", () => {
  const input = { value: 1e20, text: "" };
  input.text = "x".repeat(
    AGENT_RUN_LEDGER_ENTRY_ARGS_MAX_BYTES +
      1 -
      Buffer.byteLength(JSON.stringify(input)),
  );
  expect(mastraApprovalArgsTooLarge("apply_ai_tree_plan", input)).toBe(true);
  expect(mastraApprovalArgsTooLarge("create_foreshadow", input)).toBe(false);
});
it.each(["Stop", "closeSender", "closeAll"] as const)(
  "回答待ちの最中の %s は中断で決着し、登録とタイマーを残さず、後の回答を受けない",
  async (method) => {
    const f = await fixture();
    const wait = await f.start();
    const interactionId = await wait.opened;
    if (!interactionId) throw new Error("承認待ちなし");
    const answer = { ...scope, interactionId, decision: "approved" as const };
    const entry = f.waits.get(interactionId);
    if (!entry) throw new Error("承認の登録なし");
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    if (method === "Stop") f.mastra.close("stopped");
    else if (method === "closeSender") f.runs.closeSender(scope.senderId);
    else f.runs.closeAll();

    const settled = await wait.completion;
    expect(settled.result).toEqual({ kind: "aborted" });
    expect(settled.grant).toBeUndefined();
    expect(settled.stillApproved()).toBe(false);
    expect(f.waits.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(f.wiring.answer(answer)).toBe("unknown");
    // 控えた受け口へ直接回答しても、交換に待ちは残っていない。
    expect(entry.resolve(answer)).toBe("unknown");
    await vi.advanceTimersByTimeAsync(AGENT_APPROVAL_WAIT_TIMEOUT_MS);
    expect(f.recorder.decideApproval).not.toHaveBeenCalled();
    expect(f.recorder.invalidateApproval).not.toHaveBeenCalled();
    expect(f.recorder.interruptForApprovalTimeout).not.toHaveBeenCalled();
    expect(f.recorder.updateToolCall).toHaveBeenCalledExactlyOnceWith(
      "run",
      call,
      { capabilityState: "awaiting_approval" },
    );
    expect(f.recordDetachedApprovalFailure).not.toHaveBeenCalled();
  },
);

it("期限の直前に受けた回答は、記録が期限をまたいでも承認だけで決着し、許可を二重に作らない", async () => {
  const f = await fixture();
  const wait = await f.start();
  const interactionId = await wait.opened;
  if (!interactionId) throw new Error("承認待ちなし");
  const answer = () =>
    f.wiring.answer({ ...scope, interactionId, decision: "approved" });
  const record = vi.mocked(f.recorder.decideApproval).getMockImplementation();
  if (!record) throw new Error("記録の mock なし");
  let finishRecord!: () => void;
  const recording = new Promise<void>((resolve) => {
    finishRecord = resolve;
  });
  vi.mocked(f.recorder.decideApproval).mockImplementationOnce(async (input) => {
    await recording;
    return record(input);
  });
  const done = vi.fn();
  void wait.completion.then(done);

  await vi.advanceTimersByTimeAsync(AGENT_APPROVAL_WAIT_TIMEOUT_MS - 1);
  expect(answer()).toBe("accepted");
  await vi.advanceTimersByTimeAsync(0);
  expect(f.recorder.decideApproval).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(2);
  expect(done).not.toHaveBeenCalled();
  expect(answer()).toBe("unknown");
  expect(f.recorder.invalidateApproval).not.toHaveBeenCalled();

  finishRecord();
  const settled = await wait.completion;
  expect(settled.result.kind).toBe("approved");
  expect(settled.grant).toBeDefined();
  expect(settled.stillApproved()).toBe(true);
  expect(done).toHaveBeenCalledOnce();
  expect(f.waits.size).toBe(0);
  expect(answer()).toBe("unknown");
  expect(await f.mastra.begin(...args)).toBeUndefined();
  expect(f.recorder.decideApproval).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      interactionId,
      detached: call,
      decision: "approved",
    }),
  );
  // 開く時の 1 回と、許可を発行した 1 回だけ。
  expect(f.recorder.updateToolCall).toHaveBeenCalledTimes(2);
  expect(f.recorder.updateToolCall).toHaveBeenLastCalledWith("run", call, {
    mainOwnedProvenanceId: settled.grant?.mainOwnedProvenanceId,
    capabilityState: "issued",
  });
  expect(f.recorder.invalidateApproval).not.toHaveBeenCalled();
  expect(f.recorder.interruptForApprovalTimeout).not.toHaveBeenCalled();
  expect(f.recordDetachedApprovalFailure).not.toHaveBeenCalled();
});
