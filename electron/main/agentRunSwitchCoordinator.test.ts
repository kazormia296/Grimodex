import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRunLifecycle } from "./agentRunLifecycleRoute.js";
import {
  createAgentRunSwitchCoordinator,
  type AgentRunSwitchHandle,
} from "./agentRunSwitchCoordinator.js";
import { classifyWorkspaceSwitchOutcome } from "./workspaceSwitchOutcome.js";

const COMMAND = "open_workspace";
const PRIVATE_PATH = "/home/author/private-workspace";
const PRIVATE_RUN = "private-run";
const oldReady = {
  schemaVersion: 1,
  revision: 1,
  status: "ready",
  activation: "ready",
  bindingToken: "old-binding",
} as const;
const newReady = { ...oldReady, bindingToken: "new-binding" };
const transition = {
  ...oldReady,
  status: "transition",
  activation: "none",
} as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function fixture() {
  const resume = vi.fn(async (_retired: boolean) => {});
  const lease = { resume, unsettled: [] as string[] };
  const recorder = {
    start: vi.fn(),
    beginFinalizing: vi.fn(),
    finishFinalizing: vi.fn(),
    finishWithoutMessages: vi.fn(),
    interrupt: vi.fn(),
    beginSwitch: vi.fn(async (_reason: string) => lease),
    recoverWorkspace: vi
      .fn<AgentRunLifecycle["recorder"]["recoverWorkspace"]>()
      .mockResolvedValue({
        kind: "done",
        results: [{ runId: PRIVATE_RUN, outcome: "interrupted" }],
        ownerFailures: 0,
      }),
  };
  const switching = {
    currentBindingToken: vi.fn(() => "old-binding"),
    readLifecycleSnapshot: vi.fn<
      NonNullable<AgentRunLifecycle["switching"]>["readLifecycleSnapshot"]
    >(async () => undefined),
    leaseDeadlineMs: 25,
    recovery: { minActivityAgeSecs: 42, deadlineMs: 30 },
  };
  const lifecycle = {
    recorder,
    switching,
    resolveStartBinding: vi.fn(),
    workspaceMatches: vi.fn(),
  };
  const coordinator = createAgentRunSwitchCoordinator(() => lifecycle);
  return { coordinator, lifecycle, recorder, lease, resume, switching };
}

async function begin(
  coordinator: ReturnType<typeof createAgentRunSwitchCoordinator>,
) {
  const handle = await coordinator.begin(COMMAND);
  if (!handle) throw new Error("expected an acquired switch handle");
  return handle;
}

describe("AgentRun workspace switch coordinator", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(["missing lifecycle", "missing switching"] as const)(
    "does not touch the recorder with %s",
    async (missing) => {
      const { lifecycle, recorder, switching } = fixture();
      const coordinator = createAgentRunSwitchCoordinator(() =>
        missing === "missing lifecycle"
          ? undefined
          : { ...lifecycle, switching: undefined },
      );
      const onTimeout = vi.fn();

      await expect(
        coordinator.begin(COMMAND, onTimeout),
      ).resolves.toBeUndefined();
      for (const method of Object.values(recorder))
        expect(method).not.toHaveBeenCalled();
      expect(switching.currentBindingToken).not.toHaveBeenCalled();
      expect(switching.readLifecycleSnapshot).not.toHaveBeenCalled();
      expect(onTimeout).not.toHaveBeenCalled();
    },
  );

  it("resumes a retired lease before recovery with the injected age", async () => {
    const { coordinator, resume, recorder, switching } = fixture();
    const releasing = deferred<void>();
    resume.mockReturnValueOnce(releasing.promise);
    const handle = await begin(coordinator);
    expect(handle.before).toEqual({ bindingToken: "old-binding" });
    expect(switching.currentBindingToken).toHaveBeenCalledExactlyOnceWith();
    expect(recorder.beginSwitch).toHaveBeenCalledExactlyOnceWith(
      "workspace_switched",
    );

    const settled = handle.settle("retired", COMMAND);
    expect(resume).toHaveBeenCalledExactlyOnceWith(true);
    expect(recorder.recoverWorkspace).not.toHaveBeenCalled();
    releasing.resolve();
    await settled;
    expect(recorder.recoverWorkspace).toHaveBeenCalledExactlyOnceWith({
      minActivityAgeSecs: 42,
    });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("retires without recovery when no recovery settings were supplied", async () => {
    const { lifecycle, resume, recorder, switching } = fixture();
    const coordinator = createAgentRunSwitchCoordinator(() => ({
      ...lifecycle,
      switching: { ...switching, recovery: undefined },
    }));
    await (await begin(coordinator)).settle("retired", COMMAND);
    expect(resume).toHaveBeenCalledExactlyOnceWith(true);
    expect(recorder.recoverWorkspace).not.toHaveBeenCalled();
  });

  it.each(["timeout", "rejection", "skipped"] as const)(
    "swallows recovery %s and logs only a code",
    async (failure) => {
      vi.useFakeTimers();
      const { coordinator, recorder, switching } = fixture();
      const delayed = deferred<never>();
      if (failure === "timeout")
        recorder.recoverWorkspace.mockReturnValueOnce(delayed.promise);
      else if (failure === "rejection")
        recorder.recoverWorkspace.mockRejectedValueOnce(
          new Error(PRIVATE_PATH),
        );
      else
        recorder.recoverWorkspace.mockResolvedValueOnce({
          kind: "skipped",
          reason: "quiescing",
        });

      const settled = (await begin(coordinator)).settle("retired", COMMAND);
      await vi.advanceTimersByTimeAsync(switching.recovery.deadlineMs);
      await expect(settled).resolves.toBeUndefined();
      if (failure === "timeout") {
        delayed.reject(new Error(PRIVATE_PATH));
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(console.warn).toHaveBeenCalledExactlyOnceWith(
        `AGENT_RUN_SWITCH_RECOVERY_${failure === "rejection" ? "FAILED" : failure.toUpperCase()}`,
      );
    },
  );

  it("resumes an intact lease without recovery and settles only once", async () => {
    const { coordinator, resume, recorder } = fixture();
    const handle = await begin(coordinator);
    await handle.settle("intact", COMMAND);
    await handle.settle("retired", COMMAND);
    await handle.abort();
    expect(resume).toHaveBeenCalledExactlyOnceWith(false);
    expect(recorder.recoverWorkspace).not.toHaveBeenCalled();
  });

  it("aborts an undispatched switch without recovery", async () => {
    const { coordinator, resume, recorder } = fixture();
    const handle = await begin(coordinator);
    await handle.abort();
    await handle.settle("retired", COMMAND);
    expect(resume).toHaveBeenCalledExactlyOnceWith(false);
    expect(recorder.recoverWorkspace).not.toHaveBeenCalled();
  });

  it.each(["retired", "intact", "unknown"] as const)(
    "rechecks held leases only after a known outcome (%s)",
    async (next) => {
      const { coordinator, resume, recorder, switching } = fixture();
      const secondResume = vi.fn(async (_retired: boolean) => {});
      const thirdResume = vi.fn(async (_retired: boolean) => {});
      const first = await begin(coordinator);
      await first.settle("unknown", COMMAND);
      await first.settle("retired", COMMAND);
      expect(resume).not.toHaveBeenCalled();
      expect(recorder.recoverWorkspace).not.toHaveBeenCalled();

      recorder.beginSwitch.mockResolvedValueOnce({
        resume: secondResume,
        unsettled: [],
      });
      switching.readLifecycleSnapshot.mockResolvedValueOnce(
        next === "intact" ? oldReady : newReady,
      );
      await (await begin(coordinator)).settle(next, COMMAND);
      if (next === "unknown") {
        expect(resume).not.toHaveBeenCalled();
        expect(secondResume).not.toHaveBeenCalled();
        expect(switching.readLifecycleSnapshot).not.toHaveBeenCalled();
        recorder.beginSwitch.mockResolvedValueOnce({
          resume: thirdResume,
          unsettled: [],
        });
        await (await begin(coordinator)).settle("retired", COMMAND);
        expect(thirdResume).toHaveBeenCalledExactlyOnceWith(true);
      }
      expect(switching.readLifecycleSnapshot).toHaveBeenCalledOnce();
      expect(resume).toHaveBeenCalledExactlyOnceWith(next !== "intact");
      expect(secondResume).toHaveBeenCalledExactlyOnceWith(next !== "intact");
      expect(recorder.recoverWorkspace).toHaveBeenCalledTimes(
        next === "intact" ? 0 : 1,
      );
    },
  );

  it("aborts only its own lease while an earlier lease is held", async () => {
    const { coordinator, recorder, resume, switching } = fixture();
    await (await begin(coordinator)).settle("unknown", COMMAND);
    const secondResume = vi.fn(async (_retired: boolean) => {});
    recorder.beginSwitch.mockResolvedValueOnce({
      resume: secondResume,
      unsettled: [],
    });

    await (await begin(coordinator)).abort();

    expect(secondResume).toHaveBeenCalledExactlyOnceWith(false);
    expect(resume).not.toHaveBeenCalled();
    expect(switching.readLifecycleSnapshot).not.toHaveBeenCalled();
  });

  it.each([
    ["the same ready token", oldReady, false],
    ["a different ready token", newReady, true],
    ["a transition", transition, undefined],
  ] as const)(
    "rechecks a held lease against its own token with %s",
    async (_name, snapshot, retired) => {
      const { coordinator, recorder, resume, switching } = fixture();
      await (await begin(coordinator)).settle("unknown", COMMAND);
      const secondResume = vi.fn(async (_retired: boolean) => {});
      recorder.beginSwitch.mockResolvedValueOnce({
        resume: secondResume,
        unsettled: [],
      });
      switching.currentBindingToken.mockReturnValueOnce("new-binding");
      switching.readLifecycleSnapshot.mockResolvedValueOnce(snapshot);

      await (await begin(coordinator)).settle("intact", COMMAND);

      expect(secondResume).toHaveBeenCalledExactlyOnceWith(false);
      if (retired === undefined) expect(resume).not.toHaveBeenCalled();
      else expect(resume).toHaveBeenCalledExactlyOnceWith(retired);
      expect(switching.readLifecycleSnapshot).toHaveBeenCalledOnce();
    },
  );

  it.each(["settle", "abort"] as const)(
    "waits for the previous %s to finish before beginning",
    async (finish) => {
      vi.useFakeTimers();
      const { coordinator, recorder, resume, switching } = fixture();
      const first = await begin(coordinator);
      const releasing = deferred<void>();
      resume.mockReturnValueOnce(releasing.promise);

      const ending =
        finish === "settle" ? first.settle("intact", COMMAND) : first.abort();
      const waiting = begin(coordinator);
      await vi.advanceTimersByTimeAsync(0);
      expect(recorder.beginSwitch).toHaveBeenCalledOnce();
      expect(switching.currentBindingToken).toHaveBeenCalledOnce();

      switching.currentBindingToken.mockReturnValueOnce("new-binding");
      if (finish === "settle") releasing.resolve();
      else releasing.reject(new Error(PRIVATE_PATH));
      await ending;
      const second = await waiting;
      expect(second.before.bindingToken).toBe("new-binding");
      expect(recorder.beginSwitch).toHaveBeenCalledTimes(2);
      await second.abort();
    },
  );

  it("proceeds without a lease when waiting for another switch times out", async () => {
    vi.useFakeTimers();
    const { coordinator, recorder, switching } = fixture();
    const first = await begin(coordinator);
    const onPending = vi.fn();
    const waiting = coordinator.begin(COMMAND, onPending);
    await vi.advanceTimersByTimeAsync(switching.leaseDeadlineMs);

    await expect(waiting).resolves.toBeUndefined();
    expect(onPending).not.toHaveBeenCalled();
    await first.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(recorder.beginSwitch).toHaveBeenCalledOnce();
  });

  it("classifies a snapshot read that exceeds its deadline as unknown", async () => {
    vi.useFakeTimers();
    const { coordinator, switching } = fixture();
    const snapshot = deferred<typeof oldReady>();
    switching.readLifecycleSnapshot.mockReturnValueOnce(snapshot.promise);
    const { command, before, readSnapshot } = await begin(coordinator);
    const result = vi.fn();
    const classified = classifyWorkspaceSwitchOutcome({
      command,
      before,
      readSnapshot,
      envelope: { ok: false, error: PRIVATE_PATH },
    }).then(result);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(result).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toHaveBeenCalledExactlyOnceWith("unknown");
    snapshot.resolve(oldReady);
    await classified;
  });

  it("finishes settling when resume exceeds its deadline", async () => {
    vi.useFakeTimers();
    const { coordinator, resume } = fixture();
    const releasing = deferred<void>();
    resume.mockReturnValueOnce(releasing.promise);
    const done = vi.fn();
    const ending = (await begin(coordinator))
      .settle("intact", COMMAND)
      .then(done);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledOnce();
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      "AGENT_RUN_SWITCH_RESUME_TIMEOUT",
    );
    releasing.reject(new Error(PRIVATE_PATH));
    await ending;
  });

  it("returns an unsettled lease and logs only its count", async () => {
    const { coordinator, recorder, lease } = fixture();
    recorder.beginSwitch.mockResolvedValueOnce({
      ...lease,
      unsettled: [PRIVATE_RUN],
    });
    await (await begin(coordinator)).abort();
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      "AGENT_RUN_SWITCH_UNSETTLED",
      1,
    );
  });

  it("proceeds when beginSwitch rejects and logs only a code", async () => {
    const { coordinator, recorder } = fixture();
    recorder.beginSwitch.mockRejectedValueOnce(
      new Error(`${PRIVATE_PATH}/${PRIVATE_RUN}`),
    );
    await expect(coordinator.begin(COMMAND)).resolves.toBeUndefined();
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      "AGENT_RUN_SWITCH_BEGIN_FAILED",
    );
  });

  it("swallows a resume rejection and still attempts recovery", async () => {
    const { coordinator, resume, recorder } = fixture();
    resume.mockRejectedValueOnce(new Error(`${PRIVATE_PATH}/${PRIVATE_RUN}`));
    await (await begin(coordinator)).settle("retired", COMMAND);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      "AGENT_RUN_SWITCH_RESUME_FAILED",
    );
    expect(recorder.recoverWorkspace).toHaveBeenCalledOnce();
  });

  it.each([
    { arrival: "before classification", outcome: "retired" },
    { arrival: "after classification", outcome: "retired" },
    { arrival: "after classification", outcome: "intact" },
    { arrival: "between attempts", outcome: "unknown" },
    { arrival: "after the next switch", outcome: "unknown" },
  ] as const)(
    "releases a lease that arrives $arrival after timing out with outcome $outcome",
    async ({ arrival, outcome }) => {
      vi.useFakeTimers();
      const { coordinator, recorder, switching, lease, resume } = fixture();
      const late = deferred<typeof lease>();
      const attempt = vi.fn<(handle: AgentRunSwitchHandle) => void>();
      recorder.beginSwitch.mockReturnValueOnce(late.promise);

      const waiting = coordinator.begin(COMMAND, attempt);
      await vi.advanceTimersByTimeAsync(switching.leaseDeadlineMs);
      await expect(waiting).resolves.toBeUndefined();
      expect(attempt).toHaveBeenCalledOnce();
      const [[handle]] = attempt.mock.calls;
      expect(console.warn).toHaveBeenCalledExactlyOnceWith(
        "AGENT_RUN_SWITCH_BEGIN_TIMEOUT",
      );
      if (arrival === "before classification") {
        late.resolve(lease);
        await vi.advanceTimersByTimeAsync(0);
        expect(resume).not.toHaveBeenCalled();
      }

      await handle.settle(outcome, COMMAND);
      if (arrival === "after classification" || arrival === "between attempts")
        late.resolve(lease);
      await vi.advanceTimersByTimeAsync(0);

      if (outcome === "unknown") {
        expect(resume).not.toHaveBeenCalled();
        const nextResume = vi.fn(async (_retired: boolean) => {});
        recorder.beginSwitch.mockResolvedValueOnce({
          resume: nextResume,
          unsettled: [],
        });
        switching.readLifecycleSnapshot.mockResolvedValueOnce(newReady);
        await (await begin(coordinator)).settle("retired", COMMAND);
        expect(nextResume).toHaveBeenCalledExactlyOnceWith(true);
        if (arrival === "after the next switch") late.resolve(lease);
        await vi.advanceTimersByTimeAsync(0);
      }

      expect(resume).toHaveBeenCalledExactlyOnceWith(outcome !== "intact");
    },
  );

  it("recovers after the late retired lease finishes resuming", async () => {
    vi.useFakeTimers();
    const { coordinator, recorder, switching, lease, resume } = fixture();
    const late = deferred<typeof lease>();
    const releasing = deferred<void>();
    recorder.beginSwitch.mockReturnValueOnce(late.promise);
    resume.mockReturnValueOnce(releasing.promise);
    const pending = vi.fn<(handle: AgentRunSwitchHandle) => void>();
    const waiting = coordinator.begin(COMMAND, pending);
    await vi.advanceTimersByTimeAsync(switching.leaseDeadlineMs);
    await waiting;
    const [[handle]] = pending.mock.calls;

    await handle.settle("retired", COMMAND);
    expect(recorder.recoverWorkspace).not.toHaveBeenCalled();
    late.resolve(lease);
    await vi.advanceTimersByTimeAsync(0);
    expect(resume).toHaveBeenCalledExactlyOnceWith(true);
    expect(recorder.recoverWorkspace).not.toHaveBeenCalled();

    releasing.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(recorder.recoverWorkspace).toHaveBeenCalledExactlyOnceWith({
      minActivityAgeSecs: 42,
    });
  });

  it("recovers on retirement after the lease acquisition rejects", async () => {
    const { coordinator, recorder, resume } = fixture();
    recorder.beginSwitch.mockRejectedValueOnce(new Error(PRIVATE_PATH));
    const pending = vi.fn<(handle: AgentRunSwitchHandle) => void>();

    await expect(coordinator.begin(COMMAND, pending)).resolves.toBeUndefined();
    expect(pending).toHaveBeenCalledOnce();
    const [[handle]] = pending.mock.calls;
    await handle.settle("retired", COMMAND);

    expect(resume).not.toHaveBeenCalled();
    expect(recorder.recoverWorkspace).toHaveBeenCalledExactlyOnceWith({
      minActivityAgeSecs: 42,
    });
  });
});
