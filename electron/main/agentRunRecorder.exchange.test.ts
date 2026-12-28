import { describe, expect, it, vi } from "vitest";
import type { AgentRunInterruptReason } from "../shared/agentRunTypes.js";
import {
  AGENT_APPROVAL_WAIT_TIMEOUT_MS,
  createAgentApprovalExchange,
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
type Interrupt = Pick<AgentRunState, "runId" | "version"> & {
  expectedStatus: AgentRunState["status"];
  reason: AgentRunInterruptReason;
};

async function fixture() {
  const native = new FakeAgentRunApprovalPort();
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
      agentRunStart: wire(() => native.createRunningRun(runId)),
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
      agentRunFinishWithoutMessages: unexpected,
      agentRunRecoverFinalizing: unexpected,
      agentRunInvalidateApproval: unexpected,
    },
    isEnabled: () => true,
    toolInputDigest: () => "digest",
    newRunId: () => runId,
  });
  await recorder.start(turn);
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
  const exchange = createAgentApprovalExchange({
    port: recorder,
    acquireWait: () => () => undefined,
    isPolicyAllowed: () => true,
    inputDigest: () => "digest",
    readTarget: () => target,
    prepareCapability: () => ({
      grant: { mainOwnedProvenanceId: "grant" },
      activate: vi.fn(),
      revoke: vi.fn(),
    }),
    onPending,
    setTimer: (ms, fn) => {
      expect(ms).toBe(AGENT_APPROVAL_WAIT_TIMEOUT_MS);
      expire = fn;
      return () => {};
    },
    newId,
  });

  return {
    request: () =>
      exchange.request({
        ...response,
        run,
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
