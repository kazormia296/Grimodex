import { describe, expect, it, vi } from "vitest";
import type { AgentApprovalBeginResult } from "../shared/agentApprovalWire.js";
import {
  AGENT_APPROVAL_CLOSED_RUN_LIMIT,
  AGENT_APPROVAL_HELD_CALL_LIMIT,
  AGENT_APPROVAL_OPEN_RUN_LIMIT,
  createAgentApprovalRuns,
} from "./agentApprovalRuns.js";

const run = { senderId: 11, operationId: "operation", projectId: "project" };
const call = {
  senderId: run.senderId,
  executionId: "execution",
  toolCallId: "tool-call",
};
const change = {
  senderId: run.senderId,
  projectId: run.projectId,
  interactionId: "interaction",
};
const unavailable = { kind: "refused", reason: "unavailable" } as const;
const aborted = { kind: "aborted" } as const;
const approved = {
  kind: "approved",
  interactionId: change.interactionId,
  grant: {
    capability: "capability",
    executionId: call.executionId,
    chatMessageId: "message",
    mainOwnedProvenanceId: "provenance",
  },
} as const satisfies AgentApprovalBeginResult;

function setup() {
  return createAgentApprovalRuns({ onChanged: vi.fn() });
}

function deferredResult() {
  let resolve!: (result: AgentApprovalBeginResult) => void;
  const promise = new Promise<AgentApprovalBeginResult>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function waitForAbort(signal: AbortSignal): Promise<AgentApprovalBeginResult> {
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(aborted), { once: true });
  });
}

describe("agentApprovalRuns", () => {
  it("画面からは main 用の待ちを開始できず、その後 main が開始できる", async () => {
    const runs = setup();
    const open = vi.fn(async () => approved);
    expect(runs.holdForMain(run, call, open)).toBe(true);
    await expect(runs.begin(call)).resolves.toEqual(unavailable);
    expect(open).not.toHaveBeenCalled();
    expect(runs.hold(run, call, open)).toBe(false);
    await expect(runs.beginFromMain(call)).resolves.toEqual(approved);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("画面用に預けた待ちは main が断られた後も画面から開始できる", async () => {
    const runs = setup();
    const open = vi.fn(async () => approved);
    expect(runs.hold(run, call, open)).toBe(true);
    await expect(runs.beginFromMain(call)).resolves.toEqual(unavailable);
    expect(open).not.toHaveBeenCalled();
    await expect(runs.begin(call)).resolves.toEqual(approved);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("reserve で確保した待ちは画面だけが開始できる", async () => {
    const runs = setup();
    const reservation = runs.reserve(run, call)!;
    expect(
      reservation.attach(change.interactionId, Promise.resolve(approved)),
    ).toBe(true);
    await expect(runs.beginFromMain(call)).resolves.toEqual(unavailable);
    expect(reservation.hasBegun()).toBe(false);
    await expect(runs.begin(call)).resolves.toEqual(approved);
    expect(reservation.hasBegun()).toBe(true);
  });

  it.each([
    ["stopped", "cancelled"],
    ["interrupted", "suspended"],
    ["finished", undefined],
  ] as const)(
    "aborts a waiting call when closed as %s",
    async (reason, state) => {
      const runs = setup();
      const open = vi.fn(waitForAbort);
      expect(runs.hold(run, call, open)).toBe(true);
      const result = runs.begin(call);
      runs.opened({ ...call, interactionId: change.interactionId });

      runs.close(run, reason);

      expect(open.mock.calls[0]?.[0].aborted).toBe(true);
      await expect(result).resolves.toEqual(aborted);
      expect(runs.closedState(change)).toBe(state);
    },
  );

  it("keeps the signal available to revoke an unused grant after begin resolves", async () => {
    const runs = setup();
    const revoke = vi.fn();
    runs.hold(run, call, async (signal) => {
      signal.addEventListener("abort", revoke, { once: true });
      return approved;
    });
    await expect(runs.begin(call)).resolves.toEqual(approved);
    expect(runs.closedState(change)).toBe("approved");
    expect(revoke).not.toHaveBeenCalled();

    runs.close(run, "stopped");

    expect(revoke).toHaveBeenCalledTimes(1);
    expect(runs.closedState(change)).toBe("approved");
  });

  it("drops a grant returned after abort and uses its interaction ID", async () => {
    const onChanged = vi.fn();
    const runs = createAgentApprovalRuns({ onChanged });
    const pending = deferredResult();
    runs.hold(run, call, () => pending.promise);
    const result = runs.begin(call);
    runs.close(run, "interrupted");
    pending.resolve(approved);

    await expect(result).resolves.toEqual(aborted);
    expect(runs.closedState(change)).toBe("suspended");
    expect(onChanged).toHaveBeenCalledExactlyOnceWith(change);
  });

  it("drops a grant if the settlement notification synchronously closes its run", async () => {
    const runs = createAgentApprovalRuns({
      onChanged: () => runs.close(run, "stopped"),
    });
    runs.hold(run, call, async () => approved);
    await expect(runs.begin(call)).resolves.toEqual(aborted);
  });

  it.each([true, false])(
    "refuses calls after close (previously held: %s)",
    async (held) => {
      const runs = setup();
      const open = vi.fn(async () => approved);
      if (held) expect(runs.hold(run, call, open)).toBe(true);

      runs.close(run, "stopped");

      expect(runs.hold(run, call, open)).toBe(false);
      expect(runs.hold(run, { ...call, toolCallId: "another" }, open)).toBe(
        false,
      );
      await expect(runs.begin(call)).resolves.toEqual(unavailable);
      expect(open).not.toHaveBeenCalled();
    },
  );

  it("keeps the first close reason and its result across later closes", async () => {
    const runs = setup();
    runs.hold(run, call, waitForAbort);
    const result = runs.begin(call);
    runs.opened({ ...call, interactionId: change.interactionId });

    runs.close(run, "stopped");
    runs.close(run, "interrupted");
    runs.close(run, "finished");
    await expect(result).resolves.toEqual(aborted);
    expect(runs.closedState(change)).toBe("cancelled");
  });

  it("keeps a recorded result when the run later finishes", async () => {
    const runs = setup();
    runs.hold(run, call, async () => ({ kind: "timeout" }));
    const result = runs.begin(call);
    runs.opened({ ...call, interactionId: change.interactionId });
    await expect(result).resolves.toEqual({ kind: "timeout" });

    runs.close(run, "finished");
    runs.close(run, "stopped");
    expect(runs.closedState(change)).toBe("suspended");
  });

  it("refuses a duplicate hold and begin, and isolates calls by sender", async () => {
    const runs = setup();
    const pending = deferredResult();
    const open = vi.fn(() => pending.promise);
    expect(runs.hold(run, call, open)).toBe(true);
    expect(runs.hold({ ...run, operationId: "other" }, call, open)).toBe(false);
    await expect(runs.begin({ ...call, senderId: 12 })).resolves.toEqual(
      unavailable,
    );
    const result = runs.begin(call);
    await expect(runs.begin(call)).resolves.toEqual(unavailable);
    expect(runs.hold(run, call, open)).toBe(false);
    expect(open).toHaveBeenCalledTimes(1);

    pending.resolve(approved);
    await expect(result).resolves.toEqual(approved);
    await expect(runs.begin(call)).resolves.toEqual(unavailable);
  });

  it("closes admission before abort listeners run", async () => {
    const runs = setup();
    const waitingCall = { ...call, toolCallId: "waiting" };
    const waitingOpen = vi.fn(async () => approved);
    let reentrantBegin: Promise<AgentApprovalBeginResult> | undefined;
    let reentrantHold: boolean | undefined;
    runs.hold(run, call, (signal) => {
      signal.addEventListener("abort", () => {
        reentrantBegin = runs.begin(waitingCall);
        reentrantHold = runs.hold(
          run,
          { ...call, toolCallId: "new" },
          waitingOpen,
        );
      });
      return waitForAbort(signal);
    });
    runs.hold(run, waitingCall, waitingOpen);
    const result = runs.begin(call);
    runs.close(run, "stopped");

    await expect(result).resolves.toEqual(aborted);
    await expect(reentrantBegin).resolves.toEqual(unavailable);
    expect(reentrantHold).toBe(false);
    expect(waitingOpen).not.toHaveBeenCalled();
  });

  it("counts held and unsettled calls toward the limit even after abort", async () => {
    const runs = setup();
    const pending = deferredResult();
    runs.hold(run, call, () => pending.promise);
    const result = runs.begin(call);
    const otherRun = { ...run, operationId: "other" };
    const open = vi.fn(async () => approved);
    for (let index = 1; index < AGENT_APPROVAL_HELD_CALL_LIMIT; index++) {
      expect(
        runs.hold(otherRun, { ...call, toolCallId: String(index) }, open),
      ).toBe(true);
    }
    const extra = { ...call, toolCallId: "extra" };
    expect(runs.hold(otherRun, extra, open)).toBe(false);
    runs.close(run, "stopped");
    expect(runs.hold(otherRun, extra, open)).toBe(false);

    pending.resolve(aborted);
    await expect(result).resolves.toEqual(aborted);
    expect(runs.hold(otherRun, extra, open)).toBe(true);
  });

  it("limits open runs and keeps settled runs open until close", async () => {
    const runs = setup();
    const open = vi.fn(async () => approved);
    runs.hold(run, call, open);
    await runs.begin(call);
    for (let index = 1; index < AGENT_APPROVAL_OPEN_RUN_LIMIT; index++) {
      expect(
        runs.hold(
          { ...run, operationId: String(index) },
          { ...call, toolCallId: String(index) },
          open,
        ),
      ).toBe(true);
    }
    const extra = { ...run, operationId: "extra" };
    expect(runs.hold(extra, call, open)).toBe(false);
    expect(runs.hold(run, call, open)).toBe(true);

    runs.close(run, "finished");
    expect(runs.hold(extra, call, open)).toBe(true);
  });

  it("evicts the oldest closed run and its result when the limit is exceeded", async () => {
    const runs = setup();
    const open = vi.fn(async () => approved);
    runs.hold(run, call, open);
    await runs.begin(call);
    runs.close(run, "stopped");
    for (let index = 1; index < AGENT_APPROVAL_CLOSED_RUN_LIMIT; index++) {
      runs.close({ ...run, operationId: String(index) }, "stopped");
    }
    runs.close(run, "interrupted");
    expect(runs.closedState(change)).toBe("approved");
    expect(runs.hold(run, call, open)).toBe(false);

    runs.close({ ...run, operationId: "newest" }, "stopped");

    expect(runs.closedState(change)).toBeUndefined();
    expect(runs.hold({ ...run, operationId: "1" }, call, open)).toBe(false);
    expect(runs.hold(run, call, open)).toBe(true);
  });

  it("notifies on opening and settlement even if notification delivery throws", async () => {
    const onChanged = vi.fn(() => {
      throw new Error("notification failed");
    });
    const runs = createAgentApprovalRuns({ onChanged });
    const pending = deferredResult();
    runs.hold(run, call, () => pending.promise);
    runs.opened({ ...call, interactionId: "too-early" });
    expect(onChanged).not.toHaveBeenCalled();
    const result = runs.begin(call);
    runs.opened({ ...call, interactionId: change.interactionId });
    expect(onChanged).toHaveBeenCalledExactlyOnceWith(change);

    pending.resolve({ kind: "rejected" });
    await expect(result).resolves.toEqual({ kind: "rejected" });
    runs.opened({ ...call, interactionId: "too-late" });
    expect(onChanged.mock.calls).toEqual([[change], [change]]);
    expect(runs.closedState(change)).toBe("rejected");
    expect(runs.closedState({ ...change, senderId: 12 })).toBeUndefined();
    expect(runs.closedState({ ...change, projectId: "other" })).toBeUndefined();
  });

  it.each([
    [{ kind: "superseded" }, "superseded"],
    [{ kind: "timeout" }, "suspended"],
    [{ kind: "aborted" }, undefined],
    [{ kind: "refused", reason: "policy" }, undefined],
  ] as const)("maps a result of %j to %s", async (outcome, state) => {
    const onChanged = vi.fn();
    const runs = createAgentApprovalRuns({ onChanged });
    runs.hold(run, call, async () => outcome);
    const result = runs.begin(call);
    runs.opened({ ...call, interactionId: change.interactionId });

    await expect(result).resolves.toEqual(outcome);
    expect(runs.closedState(change)).toBe(state);
    expect(onChanged.mock.calls).toEqual([[change], [change]]);
  });

  it("retains only the last recorded result for each run", async () => {
    const runs = setup();
    runs.hold(run, call, async () => approved);
    await runs.begin(call);
    expect(runs.closedState(change)).toBe("approved");
    const later = {
      ...call,
      toolCallId: "later",
      interactionId: "later-interaction",
    };
    runs.hold(run, later, async () => ({ kind: "rejected" }));
    const result = runs.begin(later);
    runs.opened(later);

    await result;
    expect(
      runs.closedState({ ...change, interactionId: later.interactionId }),
    ).toBe("rejected");
    expect(runs.closedState(change)).toBeUndefined();
  });

  it("refuses a synchronous throw and converts a rejection after close to aborted", async () => {
    const runs = setup();
    runs.hold(run, call, () => {
      throw new Error("open failed");
    });
    await expect(runs.begin(call)).resolves.toEqual(unavailable);

    runs.hold(
      run,
      call,
      (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
    );
    const result = runs.begin(call);
    runs.close(run, "stopped");
    await expect(result).resolves.toEqual(aborted);
  });

  it("closes only the requested sender, then all remaining runs", async () => {
    const runs = setup();
    const otherRun = { ...run, senderId: 12 };
    const otherCall = { ...call, senderId: otherRun.senderId };
    const open = vi.fn(waitForAbort);
    expect(runs.hold(run, call, open)).toBe(true);
    expect(runs.hold(otherRun, otherCall, open)).toBe(true);
    const result = runs.begin(call);
    const otherResult = runs.begin(otherCall);
    runs.opened({ ...call, interactionId: change.interactionId });
    runs.opened({ ...otherCall, interactionId: change.interactionId });
    const otherChange = { ...change, senderId: otherRun.senderId };

    runs.closeSender(run.senderId);

    expect(open.mock.calls.map(([signal]) => signal.aborted)).toEqual([
      true,
      false,
    ]);
    await expect(result).resolves.toEqual(aborted);
    expect(runs.closedState(change)).toBe("suspended");
    expect(runs.closedState(otherChange)).toBeUndefined();

    runs.closeAll();

    expect(open.mock.calls.map(([signal]) => signal.aborted)).toEqual([
      true,
      true,
    ]);
    await expect(otherResult).resolves.toEqual(aborted);
    expect(runs.closedState(otherChange)).toBe("suspended");
  });

  it.each(["closeSender", "closeAll"] as const)(
    "refuses runs held by an abort listener during %s",
    async (method) => {
      const runs = setup();
      const lateRun = { ...run, operationId: "late" };
      const lateCall = { ...call, toolCallId: "late" };
      const lateOpen = vi.fn(async () => approved);
      let lateHold: boolean | undefined;
      runs.hold(run, call, (signal) => {
        signal.addEventListener("abort", () => {
          lateHold = runs.hold(lateRun, lateCall, lateOpen);
        });
        return waitForAbort(signal);
      });
      const result = runs.begin(call);

      if (method === "closeSender") runs.closeSender(run.senderId);
      else runs.closeAll();

      await expect(result).resolves.toEqual(aborted);
      expect(lateHold).toBe(false);
      await expect(runs.begin(lateCall)).resolves.toEqual(unavailable);
      expect(lateOpen).not.toHaveBeenCalled();
      // The bulk close only blocks admission while it runs.
      expect(runs.hold(lateRun, lateCall, lateOpen)).toBe(true);
    },
  );

  it.each(["closeSender", "closeAll"] as const)(
    "does not start a held run from an abort listener during %s",
    async (method) => {
      const runs = setup();
      const nextRun = { ...run, operationId: "next" };
      const nextCall = { ...call, toolCallId: "next" };
      const nextOpen = vi.fn(async () => approved);
      let nextResult: Promise<AgentApprovalBeginResult> | undefined;
      runs.hold(run, call, (signal) => {
        signal.addEventListener("abort", () => {
          nextResult = runs.begin(nextCall);
        });
        return waitForAbort(signal);
      });
      runs.hold(nextRun, nextCall, nextOpen);
      const result = runs.begin(call);

      if (method === "closeSender") runs.closeSender(run.senderId);
      else runs.closeAll();

      await expect(result).resolves.toEqual(aborted);
      await expect(nextResult).resolves.toEqual(unavailable);
      expect(nextOpen).not.toHaveBeenCalled();
    },
  );
});

describe("reserved approval waits", () => {
  it("shares admission with hold and releases only its own seat", async () => {
    const runs = setup();
    const open = vi.fn(async () => approved);
    const reservation = runs.reserve(run, call)!;
    const otherRun = { ...run, operationId: "different" };
    const otherCall = { ...call, toolCallId: "other" };
    expect(runs.reserve(otherRun, call)).toBeNull();
    expect(runs.hold(otherRun, call, open)).toBe(false);
    expect(runs.hold(run, otherCall, open)).toBe(true);

    reservation.release();
    expect(reservation.signal.aborted).toBe(true);
    const replacement = runs.reserve(run, call)!;
    reservation.release();
    expect(replacement.signal.aborted).toBe(false);
    await expect(runs.begin(otherCall)).resolves.toEqual(approved);
    expect(open.mock.calls).toHaveLength(1);
    replacement.release();
    expect(runs.closedState(change)).toBe("approved");
    runs.close(run, "finished");
    expect(runs.reserve(run, call)).toBeNull();
  });

  it("returns the open-run slot after the last provisional reservation rolls back", () => {
    const runs = setup();
    const first = runs.reserve(run, call)!;
    const second = runs.reserve(run, { ...call, toolCallId: "second" })!;
    for (let index = 1; index < AGENT_APPROVAL_OPEN_RUN_LIMIT; index++) {
      expect(
        runs.reserve(
          { ...run, operationId: String(index) },
          { ...call, toolCallId: String(index) },
        ),
      ).not.toBeNull();
    }
    const otherRun = { ...run, operationId: "other" };
    const otherCall = { ...call, toolCallId: "other" };
    first.release();
    expect(runs.reserve(otherRun, otherCall)).toBeNull();
    expect(second.signal.aborted).toBe(false);
    second.release();
    expect(runs.reserve(otherRun, otherCall)).not.toBeNull();
  });

  it("clears a closed interaction state from a run that is still open", async () => {
    const onChanged = vi.fn(() => runs.closedState(change));
    const runs = createAgentApprovalRuns({ onChanged });
    runs.hold(run, call, async () => approved);
    await runs.begin(call);
    const reservation = runs.reserve({ ...run, operationId: "resume" }, call)!;
    const pending = deferredResult();

    expect(reservation.attach(change.interactionId, pending.promise)).toBe(
      true,
    );
    expect(runs.closedState(change)).toBeUndefined();
    expect(onChanged).toHaveBeenCalledOnce();
    const begun = runs.begin(call);
    expect(onChanged.mock.results.map(({ value }) => value)).toEqual([
      "approved",
      undefined,
    ]);
    pending.resolve({ kind: "rejected" });
    await expect(begun).resolves.toEqual({ kind: "rejected" });
  });

  it("handles rejection before begin without reporting an unsettled wait", async () => {
    const onChanged = vi.fn();
    const runs = createAgentApprovalRuns({ onChanged });
    const reservation = runs.reserve(run, call)!;
    let reject!: (error: Error) => void;
    const completion = new Promise<AgentApprovalBeginResult>(
      (_resolve, fail) => {
        reject = fail;
      },
    );
    reservation.attach(change.interactionId, completion);
    expect(runs.isUnsettled(change)).toBe(false);
    expect(onChanged).not.toHaveBeenCalled();

    reject(new Error("completion failed"));
    await Promise.resolve();
    expect(runs.isUnsettled(change)).toBe(false);
    expect(onChanged.mock.calls).toEqual([[change]]);
    await expect(runs.begin(call)).resolves.toEqual(unavailable);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it.each(["stopped", "interrupted"] as const)(
    "records a late completion once after close as %s without begin",
    async (reason) => {
      const onChanged = vi.fn();
      const runs = createAgentApprovalRuns({ onChanged });
      const reservation = runs.reserve(run, call)!;
      const pending = deferredResult();
      reservation.attach(change.interactionId, pending.promise);

      runs.close(run, reason);
      expect(reservation.signal.aborted).toBe(true);
      await expect(runs.begin(call)).resolves.toEqual(unavailable);
      pending.resolve(approved);
      await Promise.resolve();

      expect(runs.closedState(change)).toBe(
        reason === "stopped" ? "cancelled" : "suspended",
      );
      expect(onChanged.mock.calls).toEqual([[change]]);
    },
  );

  it("rejects a previously attached call only for the same run record", async () => {
    const runs = setup();
    const otherCall = { ...call, toolCallId: "second" };
    const otherInteractionId = "second-interaction";
    const pending = deferredResult();
    const second = deferredResult();
    expect(
      runs.reserve(run, call)?.attach(change.interactionId, pending.promise),
    ).toBe(true);
    const begun = runs.begin(call);
    pending.resolve({ kind: "timeout" });
    await expect(begun).resolves.toEqual({ kind: "timeout" });

    expect(
      runs.reserve(run, otherCall)?.attach(otherInteractionId, second.promise),
    ).toBe(true);
    expect(runs.reserve(run, call)).toBeNull();

    const nextRun = { ...run, operationId: "resume" };
    // Expiry consumes the call in the original operation but a resume has a new ID.
    expect(
      runs
        .reserve(nextRun, call)
        ?.attach(change.interactionId, Promise.resolve({ kind: "rejected" })),
    ).toBe(true);
    await expect(runs.begin(call)).resolves.toEqual({ kind: "rejected" });
    const nextBegun = runs.begin(otherCall);
    second.resolve({ kind: "rejected" });
    await expect(nextBegun).resolves.toEqual({ kind: "rejected" });
  });

  it("does not return a grant if the settlement notification closes its run", async () => {
    const runs = createAgentApprovalRuns({
      onChanged: () => {
        if (runs.closedState(change) === "approved") runs.close(run, "stopped");
      },
    });
    const reservation = runs.reserve(run, call)!;
    const pending = deferredResult();
    reservation.attach(change.interactionId, pending.promise);
    const begun = runs.begin(call);
    pending.resolve(approved);

    await expect(begun).resolves.toEqual(aborted);
  });
});
