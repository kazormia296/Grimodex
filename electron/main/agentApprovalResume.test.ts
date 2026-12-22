import { describe, expect, it, onTestFinished, vi } from "vitest";
import { AGENT_APPROVAL_CHANGED_EVENT } from "../shared/agentApprovalChannel.js";
import { buildAgentApprovalCard } from "./agentApprovalCardDispatch.js";
import { AGENT_APPROVAL_WAIT_TIMEOUT_MS } from "./agentApprovalExchange.js";
import { createMainAgentApprovalExchange } from "./agentApprovalMainReads.js";
import { createAgentApprovalResume } from "./agentApprovalResume.js";
import { createAgentApprovalRuns } from "./agentApprovalRuns.js";
import { createAgentApprovalWaits } from "./agentApprovalWaits.js";
import {
  createAgentApprovalChangedHandler,
  createAgentApprovalIpcWiring,
} from "./agentApprovalWiring.js";
import { FakeAgentRunApprovalPort } from "./agentRunApprovalPort.fake.js";
import type {
  AgentRunLedgerEntry,
  AgentRunResolution,
  AgentRunResolver,
} from "./agentRunRecorderPort.js";
import { agentToolInputDigest } from "./agentToolInputDigest.js";
import * as approvalCapabilities from "./ipc.js";

vi.mock("electron", () => ({ BrowserWindow: {} }));
vi.mock("./shellCommands.js", () => ({}));
vi.mock("./windows.js", () => ({}));

const sender = { id: 42, isDestroyed: () => false };
const callerIdentity = {
  senderId: sender.id,
  workspaceId: "/tmp/workspace",
  profileId: "profile",
  callerId: "caller",
  callerEpoch: 1,
  sessionId: "session",
};
const runId = "saved-run";
const runKey = {
  senderId: sender.id,
  projectId: "project",
  operationId: "resume",
};
const interactionId = "saved-interaction";
const scope = { projectId: runKey.projectId, interactionId };
const query = { senderId: sender.id, ...scope };
const call = {
  senderId: sender.id,
  executionId: "execution",
  toolCallId: "call",
};
const answer = { ...query, decision: "approved" } as const;
const unavailable = { kind: "unavailable" };
const refused = { kind: "refused", reason: "unavailable" };
const now = () => Date.parse("2026-12-08T01:00:00.000Z");
const expiresAt = "2026-12-08T01:30:00.000Z";
const opened = { kind: "opened", expiresAt };

type CreateExchange = NonNullable<
  Parameters<typeof createAgentApprovalResume>[0]["createExchange"]
>;

async function fixture() {
  const waits = createAgentApprovalWaits({ now });
  const send = vi.fn(() => true);
  const runs = createAgentApprovalRuns({
    onChanged: (change) => changed(change),
  });
  const changed = createAgentApprovalChangedHandler({ runs, waits, send });
  const wiring = createAgentApprovalIpcWiring({ runs, waits });
  onTestFinished(() => runs.closeAll());

  const port = new FakeAgentRunApprovalPort();
  const { version } = port.createRunningRun(runId);
  const { executionId, toolCallId } = call;
  const name = "create_foreshadow";
  const canonicalArgs = { title: "Saved foreshadow" };
  const argsDigest = agentToolInputDigest(name, canonicalArgs)!;
  const ledgerEntry: AgentRunLedgerEntry = {
    executionId,
    toolCallId,
    name,
    canonicalArgs,
    argsDigest,
    chatMessageId: "message",
    mainOwnedProvenanceId: "",
    model: "model",
    capabilityState: "awaiting_approval",
    executionState: "pending",
  };
  await port.appendToolCalls(runId, [ledgerEntry]);
  const saved = await port.openApproval({
    runId,
    expectedVersion: version,
    interactionId,
    executionId,
    toolCallId,
    toolName: name,
    argsDigest,
    request: "Saved summary",
    targetBasis: null,
  });
  const interaction = (await port.getPendingApproval(runId))!;
  const run: Extract<AgentRunResolution, { kind: "recorded" }> = {
    kind: "recorded",
    runId,
    isCurrent: () => true,
    transact: (op) => op(port.readRun(runId).version),
  };
  const recorder = Object.assign(port, {
    resolveRun: vi.fn<AgentRunResolver["resolveRun"]>(() => run),
  });
  const transact = vi.spyOn(run, "transact");
  const decide = vi.spyOn(port, "decideApproval");
  const invalidate = vi.spyOn(port, "invalidateApproval");
  const openApproval = vi.spyOn(port, "openApproval");
  const readPending = vi.spyOn(port, "getPendingApproval");
  const interrupt = vi.spyOn(port, "interruptForApprovalTimeout");
  const profile = {
    restricted: false,
    activating: false,
    unavailable: false,
    isIssuedCallerIdentity: (identity: unknown) => identity === callerIdentity,
  };
  const createExchange = vi.fn<CreateExchange>(createMainAgentApprovalExchange);
  const setTimer = vi.fn((_ms: number, _expire: () => void) => vi.fn());
  const resume = createAgentApprovalResume({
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
                  analysis: true,
                  structureWrite: true,
                  knowledgeWrite: true,
                },
              }),
            },
          ],
        }),
    },
    profile,
    recorder,
    runs,
    waits,
    createExchange,
    setTimer,
    now,
  });
  const input = {
    sender,
    callerIdentity,
    senderIsCurrent: () => true,
    projectId: runKey.projectId,
    operationId: runKey.operationId,
    runId,
    interaction,
    ledgerEntry,
  };
  const submit = (overrides?: Partial<Parameters<typeof resume>[0]>) =>
    resume({ ...input, ...overrides });
  return {
    runs,
    waits,
    wiring,
    send,
    recorder,
    run,
    saved,
    interaction,
    profile,
    transact,
    decide,
    invalidate,
    openApproval,
    readPending,
    interrupt,
    createExchange,
    setTimer,
    submit,
  };
}

describe("agentApprovalResume", () => {
  it("再表示の交換に承認カードを作る関数を渡す", async () => {
    const f = await fixture();
    await expect(f.submit()).resolves.toEqual(opened);
    expect(f.createExchange.mock.calls[0][1].buildCard).toBe(
      buildAgentApprovalCard,
    );
  });

  it("opens the saved card and hands off approval once after begin", async () => {
    const f = await fixture();
    const prepareCapability = vi.spyOn(
      approvalCapabilities,
      "prepareAgentAuthorityCapability",
    );
    onTestFinished(() => prepareCapability.mockRestore());
    await expect(f.submit()).resolves.toEqual(opened);
    expect(f.recorder.resolveRun).toHaveBeenCalledExactlyOnceWith({
      senderId: call.senderId,
      projectId: scope.projectId,
      executionId: call.executionId,
    });
    for (const operation of [
      f.transact,
      f.openApproval,
      f.readPending,
      f.invalidate,
    ]) {
      expect(operation).not.toHaveBeenCalled();
    }
    const registered = f.waits.get(interactionId)!;
    const callQuery = { ...call, projectId: scope.projectId };
    expect(f.send).not.toHaveBeenCalled();
    expect(registered.getAwaiting(query)).toBeNull();
    expect(registered.getAwaiting(callQuery)).toBeNull();
    expect(f.wiring.get(query)).toEqual(unavailable);
    expect(f.wiring.get(callQuery)).toEqual(unavailable);
    expect(f.runs.isUnsettled(query)).toBe(false);
    expect(registered.resolve(answer)).toBe("unknown");
    expect(f.wiring.answer(answer)).toBe("unknown");
    await Promise.resolve();
    expect(f.decide).not.toHaveBeenCalled();
    expect(prepareCapability).not.toHaveBeenCalled();

    const begun = f.wiring.begin(call);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(
      sender.id,
      AGENT_APPROVAL_CHANGED_EVENT,
      scope,
    );
    expect(f.wiring.get(query)).toMatchObject({
      kind: "awaiting",
      interactionId,
      expiresAt,
      card: { toolName: "create_foreshadow" },
    });
    expect(f.wiring.get({ ...call, projectId: scope.projectId })).toMatchObject(
      {
        kind: "awaiting",
        interactionId,
      },
    );
    expect(f.runs.isUnsettled(query)).toBe(true);
    await expect(f.wiring.begin(call)).resolves.toEqual(refused);

    expect(["unknown", "mismatch"]).toContain(
      f.wiring.answer({ ...answer, senderId: sender.id + 1 }),
    );
    expect(f.wiring.get(query)).toMatchObject({ kind: "awaiting" });
    expect(f.decide).not.toHaveBeenCalled();
    expect(prepareCapability).not.toHaveBeenCalled();
    expect(f.wiring.answer(answer)).toBe("accepted");
    expect(f.wiring.answer(answer)).toBe("unknown");
    expect(() => f.wiring.get(query)).toThrow("AGENT_APPROVAL_RESULT_PENDING");
    await vi.waitFor(() =>
      expect(f.wiring.get(query)).toEqual({
        kind: "closed",
        interactionId,
        state: "approved",
      }),
    );
    expect(f.runs.isUnsettled(query)).toBe(false);
    expect(f.waits.size).toBe(0);
    expect(f.setTimer.mock.results[0]?.value).toHaveBeenCalledOnce();
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.recorder.readInteraction(interactionId)?.status).toBe("resolved");
    expect(f.recorder.readRun(runId).status).toBe("running");
    expect(f.decide).toHaveBeenCalledExactlyOnceWith({
      runId,
      expectedVersion: f.saved.version,
      interactionId,
      interactionVersion: f.saved.interactionVersion,
      decision: "approved",
    });

    await expect(begun).resolves.toMatchObject({
      kind: "approved",
      interactionId,
      grant: { executionId: call.executionId },
    });
    await expect(f.wiring.begin(call)).resolves.toEqual(refused);
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.recorder.resolveRun).toHaveBeenCalledOnce();
    expect(prepareCapability).toHaveBeenCalledOnce();
  });

  it("keeps its seat when begin arrives during reopen", async () => {
    const f = await fixture();
    const reopening = f.submit();

    await expect(f.wiring.begin(call)).resolves.toEqual(refused);
    await expect(reopening).resolves.toEqual(opened);
    const begun = f.wiring.begin(call);
    expect(f.wiring.answer({ ...answer, decision: "rejected" })).toBe(
      "accepted",
    );
    await expect(begun).resolves.toEqual({ kind: "rejected" });
  });

  it("times out without begin and leaves the saved Interaction pending", async () => {
    const f = await fixture();
    await expect(f.submit()).resolves.toEqual(opened);
    const [ms, expire] = f.setTimer.mock.calls[0]!;
    expect(ms).toBe(AGENT_APPROVAL_WAIT_TIMEOUT_MS);
    expire();

    await vi.waitFor(() =>
      expect(f.wiring.get(query)).toEqual({
        kind: "closed",
        interactionId,
        state: "suspended",
      }),
    );
    expect(f.interrupt).toHaveBeenCalledExactlyOnceWith({
      runId,
      expectedVersion: f.saved.version,
    });
    expect(f.recorder.readRun(runId).status).toBe("interrupted");
    expect(f.recorder.readInteraction(interactionId)?.status).toBe("pending");
    expect(f.setTimer.mock.results[0]?.value).toHaveBeenCalledOnce();
    expect(f.waits.size).toBe(0);
    expect(f.recorder.resolveRun).toHaveBeenCalledOnce();
    await expect(f.wiring.begin(call)).resolves.toEqual({ kind: "timeout" });
    await expect(f.wiring.begin(call)).resolves.toEqual(refused);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(
      sender.id,
      AGENT_APPROVAL_CHANGED_EVENT,
      scope,
    );
    await expect(f.submit({ operationId: "after-timeout" })).resolves.toEqual(
      opened,
    );
    expect(f.setTimer).toHaveBeenCalledTimes(2);
  });

  it.each(["Stop", "closeSender", "closeAll"] as const)(
    "aborts and discards the unclaimed wait on %s",
    async (method) => {
      const f = await fixture();
      await expect(f.submit()).resolves.toEqual(opened);
      if (method === "Stop") {
        f.runs.close(runKey, "stopped");
        f.recorder.stopRun(runId);
      } else if (method === "closeSender") {
        f.runs.closeSender(sender.id);
      } else {
        f.runs.closeAll();
      }

      expect(f.setTimer.mock.results[0]?.value).toHaveBeenCalledOnce();
      expect(f.wiring.answer(answer)).toBe("unknown");
      await expect(f.wiring.begin(call)).resolves.toEqual(refused);
      expect(f.wiring.get(query)).toEqual({
        kind: "closed",
        interactionId,
        state: method === "Stop" ? "cancelled" : "suspended",
      });
      expect(f.waits.size).toBe(0);
      expect(f.transact).not.toHaveBeenCalled();
      expect(f.recorder.readInteraction(interactionId)?.status).toBe(
        method === "Stop" ? "cancelled" : "pending",
      );
    },
  );

  it("drops the registration when the turn finishes before begin", async () => {
    const f = await fixture();
    await expect(f.submit()).resolves.toEqual(opened);
    expect(f.waits.size).toBe(1);

    // 自然な終了には閉じた状態が付かないので、changed の掃除は登録を外さない。
    f.runs.close(runKey, "finished");

    expect(f.setTimer.mock.results[0]?.value).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(f.waits.size).toBe(0));
    await expect(f.wiring.begin(call)).resolves.toEqual(refused);
    expect(f.transact).not.toHaveBeenCalled();
    expect(f.recorder.readInteraction(interactionId)?.status).toBe("pending");
  });

  it("keeps a reopened wait registered after an interruption in the same process", async () => {
    const f = await fixture();
    await expect(f.submit()).resolves.toEqual(opened);
    f.runs.close(runKey, "interrupted");
    await vi.waitFor(() =>
      expect(f.wiring.get(query)).toEqual({
        kind: "closed",
        interactionId,
        state: "suspended",
      }),
    );

    await expect(f.submit({ operationId: "another-resume" })).resolves.toEqual(
      opened,
    );
    expect(f.runs.closedState(query)).toBeUndefined();
    const begun = f.wiring.begin(call);
    expect(f.wiring.get(query)).toMatchObject({
      kind: "awaiting",
      interactionId,
    });
    expect(f.wiring.answer({ ...answer, decision: "rejected" })).toBe(
      "accepted",
    );
    await expect(begun).resolves.toEqual({ kind: "rejected" });
  });

  it.each(["before", "after"] as const)(
    "keeps the new wait if the interrupted exchange completes %s reattachment",
    async (when) => {
      const f = await fixture();
      let finishOldWait!: () => void;
      let oldCompletion!: Promise<unknown>;
      const gate = new Promise<void>((resolve) => {
        finishOldWait = resolve;
      });
      f.createExchange.mockImplementationOnce((owner, options) => {
        const exchange = createMainAgentApprovalExchange(owner, options);
        return {
          ...exchange,
          async reopen(input) {
            const result = await exchange.reopen(input);
            if (result.kind !== "opened") return result;
            const completion = result.completion.then(async (outcome) => {
              await gate;
              return outcome;
            });
            oldCompletion = completion;
            return { ...result, completion };
          },
        };
      });
      if (when === "before") {
        f.createExchange.mockImplementationOnce((owner, options) => {
          const exchange = createMainAgentApprovalExchange(owner, options);
          return {
            ...exchange,
            async reopen(input) {
              const result = await exchange.reopen(input);
              finishOldWait();
              await oldCompletion;
              expect(f.waits.size).toBe(0);
              return result;
            },
          };
        });
      }

      try {
        await expect(f.submit()).resolves.toEqual(opened);
        f.runs.close(runKey, "interrupted");
        await expect(
          f.submit({ operationId: "another-resume" }),
        ).resolves.toEqual(opened);
      } finally {
        finishOldWait();
      }
      await oldCompletion;
      expect(f.send).toHaveBeenCalledOnce();
      const begun = f.wiring.begin(call);
      expect(f.send).toHaveBeenCalledTimes(2);
      expect(f.wiring.get(query)).toMatchObject({ kind: "awaiting" });
      expect(f.wiring.answer({ ...answer, decision: "rejected" })).toBe(
        "accepted",
      );
      await expect(begun).resolves.toEqual({ kind: "rejected" });
      expect(f.send).toHaveBeenCalledTimes(3);
    },
  );

  it("keeps another window's reopened wait when the closed window's exchange settles late", async () => {
    const f = await fixture();
    const otherSender = { id: sender.id + 1, isDestroyed: () => false };
    const otherIdentity = { ...callerIdentity, senderId: otherSender.id };
    f.profile.isIssuedCallerIdentity = (identity: unknown) =>
      identity === callerIdentity || identity === otherIdentity;
    let finishOldWait!: () => void;
    let oldCompletion!: Promise<unknown>;
    const gate = new Promise<void>((resolve) => {
      finishOldWait = resolve;
    });
    f.createExchange.mockImplementationOnce((owner, options) => {
      const exchange = createMainAgentApprovalExchange(owner, options);
      return {
        ...exchange,
        async reopen(input) {
          const result = await exchange.reopen(input);
          if (result.kind !== "opened") return result;
          const completion = result.completion.then(async (outcome) => {
            await gate;
            return outcome;
          });
          oldCompletion = completion;
          return { ...result, completion };
        },
      };
    });

    try {
      await expect(f.submit()).resolves.toEqual(opened);
      f.runs.closeSender(sender.id);
      await expect(
        f.submit({
          sender: otherSender,
          callerIdentity: otherIdentity,
          operationId: "another-resume",
        }),
      ).resolves.toEqual(opened);
    } finally {
      finishOldWait();
    }
    await oldCompletion;
    // 前の窓の決着は、閉じた状態を持ったまま通知される。
    expect(f.runs.closedState(query)).toBe("suspended");
    expect(f.waits.get(interactionId)?.senderId).toBe(otherSender.id);

    const begun = f.wiring.begin({ ...call, senderId: otherSender.id });
    const otherQuery = { ...query, senderId: otherSender.id };
    expect(f.wiring.get(otherQuery)).toMatchObject({ kind: "awaiting" });
    expect(f.wiring.answer({ ...otherQuery, decision: "rejected" })).toBe(
      "accepted",
    );
    await expect(begun).resolves.toEqual({ kind: "rejected" });
  });

  it("rejects concurrent and later duplicates while preserving the first open wait", async () => {
    const f = await fixture();
    const first = f.submit();
    await expect(f.submit()).resolves.toEqual(unavailable);
    await expect(first).resolves.toEqual(opened);
    const original = f.waits.get(interactionId);
    await expect(f.submit({ projectId: "other-project" })).resolves.toEqual(
      unavailable,
    );
    expect(f.createExchange).toHaveBeenCalledOnce();
    expect(f.waits.size).toBe(1);
    expect(f.waits.get(interactionId)).toBe(original);
    const begun = f.wiring.begin(call);
    expect(f.wiring.get(query)).toMatchObject({ kind: "awaiting" });
    expect(f.wiring.answer({ ...answer, decision: "rejected" })).toBe(
      "accepted",
    );
    await expect(begun).resolves.toEqual({ kind: "rejected" });
  });

  it("refuses to reopen until the old begin has settled", async () => {
    const f = await fixture();
    const oldRun = { ...runKey, operationId: "old" };
    let finish!: () => void;
    expect(
      f.runs.hold(
        oldRun,
        call,
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ kind: "aborted" });
          }),
      ),
    ).toBe(true);
    const oldBegin = f.wiring.begin(call);
    f.runs.opened({ ...call, interactionId });
    f.runs.close(oldRun, "interrupted");

    try {
      await expect(f.submit()).resolves.toEqual(unavailable);
      expect(f.setTimer).not.toHaveBeenCalled();
    } finally {
      finish();
    }
    await expect(oldBegin).resolves.toEqual({ kind: "aborted" });
    await expect(f.submit()).resolves.toEqual(opened);
  });

  it("replaces a registration whose exchange is no longer awaiting", async () => {
    const f = await fixture();
    const oldResolve = vi.fn(() => "unknown" as const);
    expect(
      f.waits.register(interactionId, {
        ...call,
        projectId: scope.projectId,
        resolve: oldResolve,
        getAwaiting: () => null,
      }),
    ).toBe(true);

    await expect(f.submit()).resolves.toEqual(opened);
    const begun = f.wiring.begin(call);
    expect(f.wiring.answer({ ...answer, decision: "rejected" })).toBe(
      "accepted",
    );
    await expect(begun).resolves.toEqual({ kind: "rejected" });
    expect(oldResolve).not.toHaveBeenCalled();
  });

  it("rejects a recorder handle for a different Run before creating the exchange", async () => {
    const f = await fixture();
    await expect(f.submit({ runId: "different-run" })).resolves.toEqual(
      unavailable,
    );
    expect(f.createExchange).not.toHaveBeenCalled();
    expect(f.waits.size).toBe(0);
  });

  it("continues using the original handle if a replacement claim exists at answer time", async () => {
    const f = await fixture();
    await expect(f.submit()).resolves.toEqual(opened);
    const replacementUsed = vi.fn();
    f.recorder.resolveRun.mockReturnValue({
      ...f.run,
      transact(op) {
        replacementUsed();
        return op(f.recorder.readRun(runId).version);
      },
    });
    f.transact.mockRejectedValueOnce(new Error("stale claim"));

    const begun = f.wiring.begin(call);
    expect(f.wiring.answer(answer)).toBe("accepted");
    await expect(begun).resolves.toEqual({
      kind: "refused",
      reason: "port_failed",
    });
    expect(f.recorder.resolveRun).toHaveBeenCalledOnce();
    expect(f.transact).toHaveBeenCalledOnce();
    expect(replacementUsed).not.toHaveBeenCalled();
    expect(f.decide).not.toHaveBeenCalled();
    expect(f.recorder.readInteraction(interactionId)?.status).toBe("pending");
    expect(f.wiring.get(query)).toEqual(unavailable);
    // 拒否の終わりには閉じた状態が付かないので、口が自分の登録を外す。
    expect(f.waits.size).toBe(0);
  });

  it("returns superseded after invalidating the Interaction and releases the reservation without a card", async () => {
    const f = await fixture();
    await expect(
      f.submit({
        interaction: {
          ...f.interaction,
          targetBasis: [{ sourceKind: "event", sourceId: "old", version: "1" }],
        },
      }),
    ).resolves.toEqual({ kind: "superseded" });
    expect(f.transact).toHaveBeenCalledOnce();
    expect(f.invalidate).toHaveBeenCalledExactlyOnceWith({
      runId,
      expectedVersion: f.saved.version,
      interactionId,
      interactionVersion: f.saved.interactionVersion,
      outcome: "superseded",
    });
    expect(f.recorder.readInteraction(interactionId)?.status).toBe(
      "superseded",
    );
    expect(f.waits.size).toBe(0);
    expect(f.setTimer).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    const reservation = f.runs.reserve(runKey, call);
    expect(reservation).not.toBeNull();
    reservation?.release();
  });

  it("unwinds a failed registration before retrying the same call", async () => {
    const f = await fixture();
    vi.spyOn(f.waits, "register").mockReturnValueOnce(false);

    await expect(f.submit()).resolves.toEqual(unavailable);
    expect(f.setTimer.mock.results[0]?.value).toHaveBeenCalledOnce();
    expect(f.transact).not.toHaveBeenCalled();
    expect(f.waits.size).toBe(0);
    expect(f.send).not.toHaveBeenCalled();
    await expect(f.submit()).resolves.toEqual(opened);
  });

  it("removes its wait and aborts its timer if reopen throws after registration", async () => {
    const f = await fixture();
    f.createExchange.mockImplementationOnce((owner, options) => {
      const exchange = createMainAgentApprovalExchange(owner, options);
      return {
        ...exchange,
        async reopen(input) {
          await exchange.reopen(input);
          throw new Error("exchange failed");
        },
      };
    });

    await expect(f.submit()).resolves.toEqual(unavailable);
    expect(f.setTimer.mock.results[0]?.value).toHaveBeenCalledOnce();
    expect(f.waits.size).toBe(0);
    expect(f.wiring.answer(answer)).toBe("unknown");
    await expect(f.submit()).resolves.toEqual(opened);
  });

  it("refuses a missing caller, a superseded sender, and a closed profile before resolving the Run", async () => {
    const f = await fixture();
    await expect(f.submit({ callerIdentity: undefined })).resolves.toEqual(
      unavailable,
    );
    await expect(f.submit({ senderIsCurrent: () => false })).resolves.toEqual(
      unavailable,
    );
    f.profile.restricted = true;
    await expect(f.submit()).resolves.toEqual(unavailable);
    expect(f.recorder.resolveRun).not.toHaveBeenCalled();
    expect(f.createExchange).not.toHaveBeenCalled();
  });
});
