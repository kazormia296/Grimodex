import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  AGENT_APPROVAL_ANSWER_COMMAND,
  AGENT_APPROVAL_BEGIN_COMMAND,
  AGENT_APPROVAL_CHANGED_EVENT,
  AGENT_APPROVAL_GET_COMMAND,
} from "../shared/agentApprovalChannel.js";
import { dispatchAgentApprovalInvoke } from "./agentApprovalIpc.js";
import {
  createAgentApprovalRuns,
  type AgentApprovalCallKey,
} from "./agentApprovalRuns.js";
import {
  createAgentApprovalWaits,
  type AgentApprovalWaitEntry,
} from "./agentApprovalWaits.js";
import {
  createAgentApprovalChangedHandler,
  createAgentApprovalIpcWiring,
} from "./agentApprovalWiring.js";

type AgentApprovalRuns = ReturnType<typeof createAgentApprovalRuns>;

const call = { executionId: "execution", toolCallId: "call" };
const scope = { projectId: "project", interactionId: "interaction" };
const owner = { ...scope, senderId: 42 };
const answer = { ...owner, decision: "approved" } as const;
const unavailable = { kind: "unavailable" } as const;
const refused = { kind: "refused", reason: "unavailable" } as const;
const awaiting = {
  kind: "awaiting",
  interactionId: scope.interactionId,
  ...call,
  chatMessageId: "message",
  expiresAt: "2026-12-07T00:00:00.000Z",
  card: {
    layout: "fields",
    toolName: "create_event",
    target: null,
    fields: [],
  },
} satisfies NonNullable<ReturnType<AgentApprovalWaitEntry["getAwaiting"]>>;

function fixture() {
  const entry = {
    senderId: owner.senderId,
    projectId: owner.projectId,
    ...call,
    resolve: vi.fn<AgentApprovalWaitEntry["resolve"]>(),
    getAwaiting: vi
      .fn<AgentApprovalWaitEntry["getAwaiting"]>()
      .mockImplementation((query) =>
        query.senderId === owner.senderId && query.projectId === owner.projectId
          ? awaiting
          : null,
      ),
  };
  const runs = {
    begin: vi.fn<AgentApprovalRuns["begin"]>().mockResolvedValue(refused),
    closedState: vi.fn<AgentApprovalRuns["closedState"]>(),
    isUnsettled: vi.fn<AgentApprovalRuns["isUnsettled"]>(() => false),
  };
  const waits = {
    get: vi.fn<(id: string) => AgentApprovalWaitEntry | undefined>(() => entry),
    findByCall: vi.fn<(query: unknown) => AgentApprovalWaitEntry | undefined>(
      () => entry,
    ),
    drop: vi.fn<(id: string) => void>(),
    sweep: vi.fn<() => void>(),
  };
  const send = vi.fn<
    (id: number, channel: string, payload: unknown) => boolean
  >(() => true);
  const wiring = createAgentApprovalIpcWiring({ runs, waits });
  const changed = createAgentApprovalChangedHandler({ runs, waits, send });
  return { entry, runs, waits, wiring, send, changed };
}

function fail(): never {
  throw new Error("approval test failure");
}

describe("approval IPC wiring", () => {
  it("待ちの窓と作品の両方が一致する時だけ会話 ID を載せる", () => {
    const { entry, waits, changed, send } = fixture();
    waits.get.mockReturnValue({ ...entry, conversationId: "chat" });
    changed(owner);
    changed({ ...owner, senderId: 43 });
    changed({ ...owner, projectId: "other" });
    expect(send.mock.calls.map(([, , payload]) => payload)).toStrictEqual([
      { ...scope, conversationId: "chat" },
      scope,
      { ...scope, projectId: "other" },
    ]);
  });

  it("画面用の配線には main 用の開始を含めない", () => {
    type Runs = Parameters<typeof createAgentApprovalIpcWiring>[0]["runs"];
    expectTypeOf<Runs>().not.toHaveProperty("beginFromMain");
  });

  it("画面と main の開始は呼び出しの鍵だけを受け取る", () => {
    expectTypeOf<AgentApprovalRuns["begin"]>().parameters.toEqualTypeOf<
      [AgentApprovalCallKey]
    >();
    expectTypeOf<AgentApprovalRuns["beginFromMain"]>().parameters.toEqualTypeOf<
      [AgentApprovalCallKey]
    >();
  });

  it("passes the sender and call IDs directly to runs.begin", () => {
    const { runs, wiring } = fixture();
    const request = { ...call, senderId: owner.senderId };
    const result = wiring.begin(request);
    expect(runs.begin).toHaveBeenCalledExactlyOnceWith(request);
    expect(result).toBe(runs.begin.mock.results[0]?.value);
  });

  it.each(["accepted", "unknown", "mismatch"] as const)(
    "returns the exchange's answer result (%s)",
    (result) => {
      const { entry, waits, wiring } = fixture();
      entry.resolve.mockReturnValue(result);
      expect(wiring.answer(answer)).toBe(result);
      expect(waits.get).toHaveBeenCalledExactlyOnceWith(scope.interactionId);
      expect(entry.resolve).toHaveBeenCalledExactlyOnceWith(answer);
    },
  );

  it("returns unknown when the wait is absent and lets a resolver failure out", () => {
    const { entry, waits, wiring } = fixture();
    waits.get.mockReturnValueOnce(undefined);
    expect(wiring.answer(answer)).toBe("unknown");
    expect(entry.resolve).not.toHaveBeenCalled();
    entry.resolve.mockImplementationOnce(fail);
    expect(() => wiring.answer(answer)).toThrow("approval test failure");
  });

  it("returns the waiting card before reading closed state", () => {
    const { entry, runs, waits, wiring } = fixture();
    expect(wiring.get(owner)).toBe(awaiting);
    expect(waits.get).toHaveBeenCalledExactlyOnceWith(scope.interactionId);
    expect(entry.getAwaiting).toHaveBeenCalledExactlyOnceWith(owner);
    expect(runs.closedState).not.toHaveBeenCalled();
  });

  it("reads closed state when no waiting card is available", () => {
    const { entry, runs, waits, wiring } = fixture();
    entry.getAwaiting.mockReturnValueOnce(null);
    runs.closedState.mockReturnValueOnce("rejected");
    expect(wiring.get(owner)).toEqual({
      kind: "closed",
      interactionId: scope.interactionId,
      state: "rejected",
    });
    expect(runs.closedState).toHaveBeenCalledExactlyOnceWith(owner);
    waits.get.mockReturnValueOnce(undefined);
    expect(wiring.get(owner)).toEqual(unavailable);
  });

  it.each([{ senderId: 43 }, { projectId: "other-project" }])(
    "returns unavailable when the exchange and runs reject the scope (%j)",
    (other) => {
      const { entry, runs, wiring } = fixture();
      const query = { ...owner, ...other };
      expect(wiring.get(query)).toEqual(unavailable);
      expect(entry.getAwaiting).toHaveBeenCalledExactlyOnceWith(query);
      expect(runs.closedState).toHaveBeenCalledExactlyOnceWith(query);
    },
  );

  it("finds the waiting card by the call keys without reading closed state", () => {
    const { entry, waits, runs, wiring } = fixture();
    const query = {
      ...call,
      senderId: owner.senderId,
      projectId: scope.projectId,
    };
    expect(wiring.get(query)).toEqual(awaiting);
    expect(waits.findByCall).toHaveBeenCalledExactlyOnceWith(query);
    expect(entry.getAwaiting).toHaveBeenCalledExactlyOnceWith(query);

    waits.findByCall.mockReturnValueOnce(undefined);
    expect(wiring.get(query)).toEqual(unavailable);
    entry.getAwaiting.mockReturnValueOnce(null);
    expect(wiring.get(query)).toEqual(unavailable);
    expect(runs.closedState).not.toHaveBeenCalled();
    expect(waits.get).not.toHaveBeenCalled();
  });

  it("lets a failed waiting or closed-state lookup out", () => {
    const { entry, runs, wiring } = fixture();
    entry.getAwaiting.mockImplementationOnce(fail).mockReturnValueOnce(null);
    expect(() => wiring.get(owner)).toThrow("approval test failure");
    expect(runs.closedState).not.toHaveBeenCalled();
    runs.closedState.mockImplementationOnce(fail);
    expect(() => wiring.get(owner)).toThrow("approval test failure");
  });

  // 実の runs で、begin の結果が出る前と後の答えを確かめる。
  async function openedApproval() {
    const runs = createAgentApprovalRuns({ onChanged: vi.fn() });
    const { entry, waits } = fixture();
    const wiring = createAgentApprovalIpcWiring({ runs, waits });
    const run = {
      senderId: owner.senderId,
      operationId: "op",
      projectId: owner.projectId,
    };
    let resolve!: (
      value: Awaited<ReturnType<AgentApprovalRuns["begin"]>>,
    ) => void;
    let reject!: (error: Error) => void;
    const opened = new Promise<Awaited<ReturnType<AgentApprovalRuns["begin"]>>>(
      (ok, ng) => {
        resolve = ok;
        reject = ng;
      },
    );
    expect(runs.hold(run, call, () => opened)).toBe(true);
    const done = runs.begin({ ...call, senderId: owner.senderId });
    runs.opened({
      ...call,
      senderId: owner.senderId,
      interactionId: scope.interactionId,
    });
    // 回答を受けた後は、回答待ちのカードは返らない。
    entry.getAwaiting.mockReturnValue(null);
    return { runs, run, wiring, resolve, reject, done };
  }

  it("throws only to the owner while the opened approval has no result yet", async () => {
    const { wiring, resolve, done } = await openedApproval();
    expect(() => wiring.get(owner)).toThrow("AGENT_APPROVAL_RESULT_PENDING");
    for (const other of [
      { senderId: 43 },
      { projectId: "other-project" },
      { interactionId: "other-interaction" },
    ]) {
      expect(wiring.get({ ...owner, ...other })).toEqual(unavailable);
    }
    resolve({ kind: "rejected" });
    await done;
    expect(wiring.get(owner)).toEqual({
      kind: "closed",
      interactionId: scope.interactionId,
      state: "rejected",
    });
  });

  it.each([
    [
      "refused",
      (x: Awaited<ReturnType<typeof openedApproval>>) => x.resolve(refused),
      unavailable,
    ],
    [
      "failed open",
      (x: Awaited<ReturnType<typeof openedApproval>>) =>
        x.reject(new Error("open failed")),
      unavailable,
    ],
    [
      "aborted without a close reason",
      (x: Awaited<ReturnType<typeof openedApproval>>) =>
        x.resolve({ kind: "aborted" }),
      unavailable,
    ],
    [
      "stopped",
      (x: Awaited<ReturnType<typeof openedApproval>>) => {
        x.runs.close(x.run, "stopped");
        // 止めた直後も、結果が決まるまでは同じ扱い。
        expect(() => x.wiring.get(owner)).toThrow(
          "AGENT_APPROVAL_RESULT_PENDING",
        );
        x.resolve({ kind: "aborted" });
      },
      {
        kind: "closed",
        interactionId: scope.interactionId,
        state: "cancelled",
      },
    ],
  ] as const)(
    "stops throwing once the open ends (%s)",
    async (_name, end, expected) => {
      const approval = await openedApproval();
      end(approval);
      await approval.done;
      expect(approval.wiring.get(owner)).toEqual(expected);
    },
  );
});

describe("approval change notifications", () => {
  it("sends only the wire IDs to the owning window and drops a closed wait", () => {
    const { runs, waits, send, changed } = fixture();
    runs.closedState.mockReturnValue("approved");
    changed(owner);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      owner.senderId,
      AGENT_APPROVAL_CHANGED_EVENT,
      scope,
    );
    expect(runs.closedState).toHaveBeenCalledExactlyOnceWith(owner);
    expect(waits.drop).toHaveBeenCalledExactlyOnceWith(scope.interactionId);
    expect(waits.sweep).toHaveBeenCalledOnce();
  });

  it("keeps the wait and sweeps other entries when delivery fails before closing", () => {
    const { waits, send, changed } = fixture();
    send.mockReturnValue(false);
    changed(owner);
    expect(send).toHaveBeenCalledOnce();
    expect(waits.drop).not.toHaveBeenCalled();
    expect(waits.sweep).toHaveBeenCalledOnce();
  });

  it("keeps a wait that another window has reopened under the same ID", () => {
    const { runs, waits, changed } = fixture();
    runs.closedState.mockReturnValue("suspended");
    changed({ ...owner, senderId: owner.senderId + 1 });
    expect(waits.drop).not.toHaveBeenCalled();
    expect(waits.sweep).toHaveBeenCalledOnce();
  });

  it("rejects malformed wire IDs but still cleans up the wait", () => {
    const { runs, waits, send, changed } = fixture();
    runs.closedState.mockReturnValue("cancelled");
    changed({ ...owner, projectId: " " });
    expect(send).not.toHaveBeenCalled();
    expect(waits.drop).toHaveBeenCalledExactlyOnceWith(scope.interactionId);
    expect(waits.sweep).toHaveBeenCalledOnce();
  });

  it.each(["send", "closedState", "drop", "sweep"] as const)(
    "continues cleanup when %s throws",
    (step) => {
      const { runs, waits, send, changed } = fixture();
      runs.closedState.mockReturnValue("cancelled");
      const operations = { send, closedState: runs.closedState, ...waits };
      operations[step].mockImplementationOnce(fail);

      expect(() => changed(owner)).not.toThrow();
      expect(send).toHaveBeenCalledOnce();
      expect(runs.closedState).toHaveBeenCalledOnce();
      expect(waits.drop).toHaveBeenCalledTimes(step === "closedState" ? 0 : 1);
      expect(waits.sweep).toHaveBeenCalledOnce();
    },
  );
});

it("returns the unwired defaults without leaving approval state when wired but empty", async () => {
  const onChanged = vi.fn();
  const runs = createAgentApprovalRuns({ onChanged });
  const waits = createAgentApprovalWaits();
  const wiring = createAgentApprovalIpcWiring({ runs, waits });
  const sender = { id: owner.senderId, isDestroyed: vi.fn(() => false) };
  const event = { sender } as unknown as Parameters<
    typeof dispatchAgentApprovalInvoke
  >[2];

  for (const [command, args, fallback] of [
    [AGENT_APPROVAL_BEGIN_COMMAND, call, refused],
    [
      AGENT_APPROVAL_ANSWER_COMMAND,
      { ...scope, decision: "approved" },
      "unknown",
    ],
    [AGENT_APPROVAL_GET_COMMAND, scope, unavailable],
  ] as const) {
    const envelope = { ok: true, value: fallback };
    await expect(
      dispatchAgentApprovalInvoke(command, args, event, undefined),
    ).resolves.toEqual(envelope);
    await expect(
      dispatchAgentApprovalInvoke(command, args, event, wiring),
    ).resolves.toEqual(envelope);
    expect(runs.closedState(owner)).toBeUndefined();
  }
  expect(sender.isDestroyed).toHaveBeenCalled();
  expect(onChanged).not.toHaveBeenCalled();
  expect(waits.size).toBe(0);
});
