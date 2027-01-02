import { describe, expect, it, vi } from "vitest";
import type { AgentRunInterruptReason } from "../shared/agentRunTypes.js";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import {
  AGENT_APPROVAL_CAPABILITY_TTL_MS,
  AGENT_APPROVAL_WAIT_TIMEOUT_MS,
  createAgentApprovalExchange,
  type AgentApprovalRunHandle,
  type AgentApprovalTarget,
} from "./agentApprovalExchange.js";
import { FakeAgentRunApprovalPort } from "./agentRunApprovalPort.fake.js";
import { createAgentRunRecorder } from "./agentRunRecorder.js";
import type {
  AgentRunApprovalPort,
  AgentRunLedgerEntry,
  AgentRunState,
} from "./agentRunRecorderPort.js";

vi.mock("electron", () => ({ dialog: {} }));

const runId = "run-1";
const interactionId = "interaction-1";
const turn = {
  senderId: 7,
  operationId: "turn",
  projectId: "project",
  chatSessionId: "chat",
  route: "legacy",
  userMessageId: "user",
  assistantMessageId: "assistant",
  providerId: "provider",
  modelId: "model",
  endpointHash: "endpoint-hash",
} as const;
const call = { executionId: "execution", toolCallId: "call" };
const toolName = "update_event";
const modelInput = { eventId: "event-1", title: "Updated" };
const response = {
  ...turn,
  ...call,
  chatMessageId: turn.assistantMessageId,
  model: "model",
};
const target: AgentApprovalTarget = {
  summary: "Update event event-1",
  basis: [{ sourceKind: "event", sourceId: "event-1", version: "v1" }],
  baseVersions: [{ id: "event-1", version: 7 }],
  expected: null,
};

type Update = Parameters<AgentRunApprovalPort["updateToolCall"]>;
type Decision = Parameters<AgentRunApprovalPort["decideApproval"]>[0];
type DetachedRef = Parameters<
  NonNullable<NapiBackendLike["agentRunExpireDetachedApproval"]>
>[0];
type Interrupt = Pick<AgentRunState, "runId" | "version"> & {
  expectedStatus: AgentRunState["status"];
  reason: AgentRunInterruptReason;
};

async function fixture(detached = false) {
  const native = new FakeAgentRunApprovalPort();
  const route = detached ? "mastra" : "legacy";
  const warn = vi.fn();
  const duringWrite: (string | undefined)[] = [];
  const lookup = (): string | undefined =>
    recorder.resolveMastraMemoryRun(turn);
  const detachedCas = ({
    runVersion,
    executionId,
    toolCallId,
    ...ids
  }: DetachedRef) => {
    duringWrite.push(lookup());
    expect(ids).toEqual({ runId, interactionId, interactionVersion: 0 });
    return {
      ...ids,
      expectedVersion: runVersion,
      detached: { executionId, toolCallId },
    };
  };
  const gate = () => {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  };
  let interrupted: (AgentRunState & Pick<Interrupt, "reason">) | undefined;
  let readGate: Promise<void> | undefined;
  const readRun = (id = runId) =>
    interrupted?.runId === id ? interrupted : native.readRun(id);
  const wire =
    <T>(op: (payload: T) => unknown) =>
    async (payload: unknown) =>
      JSON.stringify((await op(payload as T)) ?? null);
  const unexpected = () => {
    throw new Error("Unexpected Native command");
  };
  const recorder = createAgentRunRecorder({
    backend: {
      agentRunStart: wire(() => native.createRunningRun(runId, runId, route)),
      agentRunOpenDetachedApproval: wire(
        (input: Parameters<typeof native.openApproval>[0]) => {
          duringWrite.push(lookup());
          expect(input).not.toHaveProperty("detached");
          return native.openApproval({ ...input, detached: true });
        },
      ),
      agentRunDecideDetachedApproval: wire(
        ({ decision, ...ref }: DetachedRef & Pick<Decision, "decision">) =>
          native.decideApproval({ ...detachedCas(ref), decision }),
      ),
      agentRunInvalidateDetachedApproval: wire((ref: DetachedRef) =>
        native.invalidateApproval({
          ...detachedCas(ref),
          outcome: "superseded",
        }),
      ),
      agentRunExpireDetachedApproval: wire((ref: DetachedRef) =>
        native.invalidateApproval({ ...detachedCas(ref), outcome: "expired" }),
      ),
      agentRunStartSuperseding: unexpected,
      agentRunGetStatus: wire(({ runId }: { runId: string }) => ({
        ...readRun(runId),
        projectId: turn.projectId,
        chatSessionId: turn.chatSessionId,
        ownedByCaller: true,
      })),
      agentRunAppendToolCalls: wire(
        (input: { runId: string; entries: readonly AgentRunLedgerEntry[] }) =>
          native.appendToolCalls(input.runId, input.entries),
      ),
      agentRunUpdateToolCall: wire(
        (input: { runId: string } & Update[1] & Update[2]) =>
          native.updateToolCall(input.runId, input, input),
      ),
      agentRunOpenApproval: wire(native.openApproval.bind(native)),
      agentRunDecideApproval: wire(
        (input: Omit<Decision, "expectedVersion"> & { runVersion: number }) =>
          native.decideApproval({
            ...input,
            expectedVersion: input.runVersion,
          }),
      ),
      agentRunGetPendingApproval: wire(async ({ runId }: { runId: string }) => {
        await readGate;
        const pending = await native.getPendingApproval(runId);
        if (!pending) return null;
        const { version, ...rest } = pending;
        return { ...rest, interactionVersion: version };
      }),
      agentRunInterrupt: wire((input: Interrupt) => {
        const { version, status } = readRun();
        expect(input).toMatchObject({ runId, version, expectedStatus: status });
        interrupted = {
          runId,
          version: version + 1,
          status: "interrupted",
          reason: input.reason,
        };
        return interrupted;
      }),
      agentRunAddAuditExecutionId: unexpected,
      agentRunMarkNotResumable: unexpected,
      agentRunBeginFinalizing: unexpected,
      agentRunFinishFinalizing: unexpected,
      agentRunFinishWithoutMessages: wire((input: { runId: string }) => {
        expect(input).toEqual({
          runId,
          expectedVersion: 1,
          target: "user_stop",
        });
        return native.stopRun(input.runId);
      }),
      agentRunRecoverFinalizing: unexpected,
      agentRunInvalidateApproval: unexpected,
    },
    isEnabled: () => true,
    logger: { warn },
    toolInputDigest: () => "digest",
    newRunId: () => runId,
  });
  await recorder.start({ ...turn, route, mastraMemoryTurn: detached });
  expect(
    await recorder.recordResponse({
      ...response,
      toolUses: [{ id: call.toolCallId, name: toolName, input: modelInput }],
    }),
  ).toBe("recorded");
  const run = recorder.resolveRun(response);
  if (run.kind !== "recorded") throw new Error("expected recorded Run");
  expect(run).toMatchObject({ chatSessionId: turn.chatSessionId });
  const transactions = vi.spyOn(run, "transact");
  const controller = new AbortController();
  const pending = gate();
  const onPending = vi.fn(pending.release);
  let expire!: () => void;
  const newId = vi.fn(() => interactionId);
  const readTarget = vi.fn((): AgentApprovalTarget | null => target);
  const activate = vi.fn();
  const revoke = vi.fn();
  const timers: number[] = [];
  const exchange = createAgentApprovalExchange({
    port: recorder,
    acquireWait: () => () => undefined,
    isPolicyAllowed: () => true,
    inputDigest: () => "digest",
    readTarget,
    prepareCapability: () => ({
      grant: { mainOwnedProvenanceId: "grant" },
      activate,
      revoke,
    }),
    onPending,
    now: () => 1000,
    setTimer: (ms, fn) => {
      timers.push(ms);
      if (timers.length === 1) {
        expect(ms).toBe(AGENT_APPROVAL_WAIT_TIMEOUT_MS);
        expire = fn;
      } else {
        expect(ms).toBe(AGENT_APPROVAL_CAPABILITY_TTL_MS);
      }
      return () => {};
    },
    newId,
  });

  return {
    native,
    recorder,
    activate,
    revoke,
    timers,
    lookup,
    warn,
    duringWrite,
    readTarget,
    transactions,
    appendResponse: () =>
      recorder.recordResponse({
        ...response,
        executionId: "next-execution",
        toolUses: [{ id: "other", name: toolName, input: modelInput }],
      }),
    interrupt: vi.spyOn(recorder, "interruptForApprovalTimeout"),
    update: vi.spyOn(recorder, "updateToolCall"),
    reject: () =>
      exchange.resolve({ ...turn, interactionId, decision: "rejected" }),
    request: (handle: AgentApprovalRunHandle = run) =>
      exchange.request({
        ...response,
        ...(detached && { detached: true as const }),
        run: handle,
        toolName,
        modelInput,
        observed: target,
        signal: controller.signal,
      }),
    approve: () =>
      exchange.resolve({ ...turn, interactionId, decision: "approved" }),
    abort: () => controller.abort(),
    expire: () => expire(),
    pending: pending.promise,
    newId,
    holdQueue() {
      const readRelease = gate();
      readGate = readRelease.promise;
      const reading = recorder.getPendingApproval(runId);
      return async () => {
        const switching = recorder.interruptForSwitch("workspace_switched");
        readRelease.release();
        await reading;
        await expect(switching).resolves.toEqual([]);
      };
    },
    waitForAdmission: (count: number) =>
      vi.waitFor(() => expect(transactions).toHaveBeenCalledTimes(count)),
    state: () => ({
      interaction: native.readInteraction(interactionId)?.status ?? null,
      capabilityState: native.readToolCall(runId, call)?.capabilityState,
      run: readRun().status,
      reason: interrupted?.reason,
      notifications: onPending.mock.calls.length,
    }),
  };
}

describe("Detached approval recording", () => {
  it.each([
    ["timeout", "expired"],
    ["rejected", "resolved"],
    ["superseded", "superseded"],
  ] as const)(
    "keeps the Run visible during open and %s without issuing",
    async (kind, status) => {
      const f = await fixture(true);
      const request = f.request();
      await f.pending;
      expect(f.lookup()).toBe(runId);
      if (kind === "timeout") {
        f.expire();
        expect(f.approve()).toBe("unknown");
      } else if (kind === "rejected") f.reject();
      else {
        f.readTarget.mockReturnValue(null);
        f.approve();
      }
      expect(await request).toEqual(
        kind === "timeout" ? { kind, expired: true } : { kind },
      );
      expect(f.duringWrite).toEqual([runId, runId]);
      expect(f.lookup()).toBe(runId);
      expect(f.native.readRun(runId)).toEqual({
        runId,
        version: 2,
        status: "running",
      });
      expect(f.interrupt).not.toHaveBeenCalled();
      expect(f.state().interaction).toBe(status);
      expect(f.approve()).not.toBe("accepted");
      expect(f.update).not.toHaveBeenCalledWith(
        runId,
        call,
        expect.objectContaining({ capabilityState: "issued" }),
      );
      expect(f.activate).not.toHaveBeenCalled();
      if (kind === "timeout") {
        expect(f.update).toHaveBeenCalledTimes(1);
        expect(f.state().capabilityState).toBe("awaiting_approval");
        expect(await f.appendResponse()).toBe("recorded");
        expect(f.lookup()).toBe(runId);
      }
    },
  );

  it("issues the capability after detached approval without hiding the Run", async () => {
    const f = await fixture(true);
    const request = f.request();
    await f.pending;
    expect(f.approve()).toBe("accepted");
    expect(await request).toEqual({
      kind: "approved",
      interactionId,
      grant: { mainOwnedProvenanceId: "grant" },
    });
    expect(f.duringWrite).toEqual([runId, runId]);
    expect(f.lookup()).toBe(runId);
    expect(f.native.readRun(runId)).toEqual({
      runId,
      version: 2,
      status: "running",
    });
    expect(f.native.readInteraction(interactionId)).toMatchObject({
      status: "resolved",
      resolution: "approved",
    });
    expect(f.native.readToolCall(runId, call)).toMatchObject({
      capabilityState: "issued",
      mainOwnedProvenanceId: "grant",
    });
    expect(f.timers).toEqual([
      AGENT_APPROVAL_WAIT_TIMEOUT_MS,
      AGENT_APPROVAL_CAPABILITY_TTL_MS,
    ]);
    expect(f.activate).toHaveBeenCalledExactlyOnceWith(
      AGENT_APPROVAL_CAPABILITY_TTL_MS,
    );
    expect(f.revoke).not.toHaveBeenCalled();
    f.abort();
    expect(f.revoke).toHaveBeenCalledOnce();
  });

  it("refuses a detached wait without a failure recorder before writing", async () => {
    const f = await fixture(true);
    const transact = vi
      .fn()
      .mockRejectedValue(new Error("unexpected transaction"));
    expect(await f.request({ runId, transact })).toEqual({
      kind: "refused",
      reason: "port_failed",
    });
    expect(f.update).not.toHaveBeenCalled();
    expect(transact).not.toHaveBeenCalled();
  });

  it.each(["rejected", "superseded", "approved"] as const)(
    "closes the wait and refuses the next Run check when the %s transaction fails before Native",
    async (decision) => {
      const f = await fixture(true);
      const request = f.request();
      await f.pending;
      f.transactions.mockRejectedValueOnce(new Error("private data"));
      if (decision === "superseded") f.readTarget.mockReturnValue(null);
      expect(decision === "rejected" ? f.reject() : f.approve()).toBe(
        "accepted",
      );
      expect(await request).toEqual({ kind: "refused", reason: "port_failed" });
      expect(f.approve()).toBe("unknown");
      expect(f.duringWrite).toEqual([runId]);
      expect(f.activate).not.toHaveBeenCalled();
      expect(await f.appendResponse()).toBe("recorded");
      expect(f.lookup()).toBeUndefined();
      expect(f.warn).toHaveBeenCalledExactlyOnceWith(
        `${runId} AGENT_RUN_RECORDER_FAILED`,
      );
      // The owner stops the Run after the failed check; only terminal cleanup closes the stored wait.
      await f.recorder.finishWithoutMessages(turn, "user_stop");
      expect(f.state()).toMatchObject({
        run: "cancelled",
        interaction: "cancelled",
      });
    },
  );

  it.each(["rejected", "approved"] as const)(
    "does not mark a %s transaction aborted before Native as a recording failure",
    async (decision) => {
      const f = await fixture(true);
      const request = f.request();
      await f.pending;
      f.transactions.mockImplementationOnce(async () => {
        f.abort();
        throw new Error("aborted");
      });
      if (decision === "rejected") f.reject();
      else f.approve();
      expect(await request).toEqual({ kind: "aborted" });
      expect(f.lookup()).toBe(runId);
      expect(f.warn).not.toHaveBeenCalled();
    },
  );

  it("keeps a confirmed interruption available for read-only continuation after late expiry", async () => {
    const f = await fixture(true);
    const request = f.request();
    await f.pending;
    const receipt = await f.recorder.interrupt(turn, "renderer_lost");
    expect(receipt).toMatchObject({ status: "interrupted", version: 2 });
    f.expire();
    expect(await request).toEqual({ kind: "refused", reason: "port_failed" });
    expect(f.lookup()).toBeUndefined();
    const scope = f.recorder.openInterruptedRun();
    expect(scope.isCurrent()).toBe(true);
    expect(
      scope.isDriving(runId, turn.chatSessionId, undefined, receipt?.version),
    ).toBe(false);
    expect(scope.isDriving(runId, turn.chatSessionId, undefined, 1)).toBe(true);
  });

  it("does not accept a stale expiry receipt as a closed approval", async () => {
    const f = await fixture(true);
    const request = f.request();
    await f.pending;
    vi.spyOn(f.native, "invalidateApproval").mockResolvedValueOnce(
      f.native.readRun(runId),
    );
    f.expire();
    expect(await request).toEqual({ kind: "refused", reason: "port_failed" });
    expect(f.lookup()).toBeUndefined();
    expect(f.state().interaction).toBe("pending");
  });

  it("preserves ordinary timeout handling when interruption fails", async () => {
    const f = await fixture();
    const request = f.request();
    await f.pending;
    f.transactions.mockRejectedValueOnce(new Error("transaction failed"));
    f.expire();
    expect(await request).toEqual({ kind: "timeout" });
    expect(f.warn).not.toHaveBeenCalled();
  });

  it.each(["open", "expire", "transaction"] as const)(
    "refuses the next Run check after %s fails",
    async (failure) => {
      const f = await fixture(true);
      const error = new Error("private data");
      if (failure === "open")
        vi.spyOn(f.native, "openApproval").mockRejectedValueOnce(error);
      const request = f.request();
      if (failure !== "open") {
        await f.pending;
        if (failure === "expire")
          vi.spyOn(f.native, "invalidateApproval").mockRejectedValueOnce(error);
        else f.transactions.mockRejectedValueOnce(error);
        f.expire();
      }
      expect(await request).toEqual({ kind: "refused", reason: "port_failed" });
      // A queued append refreshes the Run status, not the failed Interaction.
      expect(await f.appendResponse()).toBe("recorded");
      expect(f.lookup()).toBeUndefined();
      expect(f.warn).toHaveBeenCalled();
      expect(JSON.stringify(f.warn.mock.calls)).not.toContain("private data");
      expect(f.interrupt).not.toHaveBeenCalled();
      expect(f.state().capabilityState).toBe("awaiting_approval");
    },
  );
});

describe("Agent approval exchange during a recorder switch", () => {
  it("opens an admitted request before interrupting the Run", async () => {
    const f = await fixture();
    let switchAndRelease!: ReturnType<typeof f.holdQueue>;
    f.newId.mockImplementationOnce(() => {
      switchAndRelease = f.holdQueue();
      return interactionId;
    });
    const request = f.request();
    await f.waitForAdmission(1);
    await switchAndRelease();
    f.abort();

    expect(f.state()).toEqual({
      interaction: "pending",
      capabilityState: "awaiting_approval",
      run: "interrupted",
      reason: "workspace_switched",
      notifications: 1,
    });
    expect(await request).toEqual({ kind: "aborted" });
  });

  it("records the resolution while switch admission blocks capability issuance", async () => {
    const f = await fixture();
    const request = f.request();
    await f.pending;
    const switchAndRelease = f.holdQueue();
    expect(f.approve()).toBe("accepted");
    await f.waitForAdmission(2);
    await switchAndRelease();

    expect(await request).toEqual({ kind: "refused", reason: "port_failed" });
    // The exchange still has a window between persisting the decision and issuing the capability.
    expect(f.state()).toEqual({
      interaction: "resolved",
      capabilityState: "awaiting_approval",
      run: "interrupted",
      reason: "workspace_switched",
      notifications: 1,
    });
  });

  it.each(["before abort", "after abort"])(
    "preserves the admitted timeout %s across the switch",
    async (timing) => {
      const f = await fixture();
      const request = f.request();
      await f.pending;
      const switchAndRelease = f.holdQueue();
      f.expire();
      await f.waitForAdmission(2);
      // Once timeout settles the wait, abort cannot cancel its admitted transaction.
      if (timing === "after abort") f.abort();
      await switchAndRelease();

      expect(await request).toEqual({ kind: "timeout" });
      expect(f.state()).toEqual({
        interaction: "pending",
        capabilityState: "awaiting_approval",
        run: "interrupted",
        reason: "approval_timeout",
        notifications: 1,
      });
    },
  );

  it("keeps the pending interaction when abort settles the wait before the switch", async () => {
    const f = await fixture();
    const request = f.request();
    await f.pending;
    const switchAndRelease = f.holdQueue();
    f.abort();
    await switchAndRelease();

    expect(await request).toEqual({ kind: "aborted" });
    expect(f.state()).toEqual({
      interaction: "pending",
      capabilityState: "awaiting_approval",
      run: "interrupted",
      reason: "workspace_switched",
      notifications: 1,
    });
  });
});
