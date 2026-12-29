import { describe, expect, it, vi } from "vitest";
import {
  AGENT_APPROVAL_ANSWER_COMMAND,
  AGENT_APPROVAL_BEGIN_COMMAND,
  AGENT_APPROVAL_GET_COMMAND,
  AGENT_APPROVAL_PROTECTED_TOOL_NAMES,
} from "../shared/agentApprovalChannel.js";
import {
  dispatchAgentApprovalInvoke,
  type AgentApprovalIpcWiring,
} from "./agentApprovalIpc.js";
import { AGENT_APPROVAL_PROTECTED_TOOLS } from "./agentApprovalProtectedTools.js";
import { d2aRouteLedgersForTest } from "./profileEgress.js";

const scope = { projectId: "project", interactionId: "interaction" };
const approved = {
  kind: "approved",
  interactionId: scope.interactionId,
  grant: {
    capability: "capability",
    executionId: "execution",
    chatMessageId: "message",
    mainOwnedProvenanceId: "provenance",
  },
} as const;
const closed = {
  kind: "closed",
  interactionId: scope.interactionId,
  state: "approved",
} as const;

function fixture(destroyed = false) {
  const wiring = {
    begin: vi.fn<AgentApprovalIpcWiring["begin"]>().mockResolvedValue(approved),
    answer: vi
      .fn<AgentApprovalIpcWiring["answer"]>()
      .mockReturnValue("accepted"),
    get: vi.fn<AgentApprovalIpcWiring["get"]>().mockReturnValue(closed),
  };
  const sender = { id: 42, isDestroyed: vi.fn(() => destroyed) };
  const event = { sender } as unknown as Parameters<
    typeof dispatchAgentApprovalInvoke
  >[2];
  return { event, sender, wiring };
}

it("上限の拒否理由を変えずに begin から返す", async () => {
  const { event, wiring } = fixture();
  const value = { kind: "refused", reason: "too_many_approvals" } as const;
  wiring.begin.mockResolvedValue(value);
  await expect(
    dispatchAgentApprovalInvoke(
      AGENT_APPROVAL_BEGIN_COMMAND,
      { executionId: "execution", toolCallId: "call" },
      event,
      wiring,
    ),
  ).resolves.toEqual({ ok: true, value });
});

it("leaves unrelated commands to the router", () => {
  const { event, wiring } = fixture();
  expect(
    dispatchAgentApprovalInvoke("get_profile_egress_status", {}, event, wiring),
  ).toBeUndefined();
});

describe.each([
  {
    method: "begin",
    command: AGENT_APPROVAL_BEGIN_COMMAND,
    args: { executionId: "execution", toolCallId: "call" },
    result: approved,
    fallback: { kind: "refused", reason: "unavailable" },
  },
  {
    method: "answer",
    command: AGENT_APPROVAL_ANSWER_COMMAND,
    args: { ...scope, decision: "approved" },
    result: "accepted",
    fallback: "unknown",
  },
  {
    method: "get",
    command: AGENT_APPROVAL_GET_COMMAND,
    args: scope,
    result: closed,
    fallback: { kind: "unavailable" },
  },
] as const)("$command", ({ method, command, args, result, fallback }) => {
  const closedEnvelope = { ok: true, value: fallback };
  // begin は閉じた結果のまま。answer と get は、固定の文の失敗にする。
  const portFailureEnvelope =
    method === "begin"
      ? closedEnvelope
      : { ok: false, error: "agent approval request failed" };

  it("is classified in the internal ledger", () => {
    const ledgers = d2aRouteLedgersForTest();
    expect(ledgers.internal).toContain(command);
    expect(ledgers.ownDataRead).not.toContain(command);
  });

  it("returns the closed result without wiring", async () => {
    const { event, sender } = fixture();
    await expect(
      dispatchAgentApprovalInvoke(command, args, event, undefined),
    ).resolves.toEqual(closedEnvelope);
    expect(sender.isDestroyed).not.toHaveBeenCalled();
  });

  it("passes sender.id and validated arguments to the wiring", async () => {
    const { event, sender, wiring } = fixture();
    await expect(
      dispatchAgentApprovalInvoke(command, args, event, wiring),
    ).resolves.toEqual({ ok: true, value: result });
    expect(wiring[method]).toHaveBeenCalledExactlyOnceWith({
      ...args,
      senderId: sender.id,
    });
  });

  it("closes for invalid arguments, including renderer-supplied senderId", async () => {
    const { event, wiring } = fixture();
    for (const invalid of [null, { ...args, senderId: 42 }]) {
      await expect(
        dispatchAgentApprovalInvoke(command, invalid, event, wiring),
      ).resolves.toEqual(closedEnvelope);
    }
    expect(wiring[method]).not.toHaveBeenCalled();
  });

  it.each(["throw", "reject"])(
    "hides the detail when the wiring fails (%s)",
    async (failure) => {
      const { event, wiring } = fixture();
      if (failure === "throw") {
        wiring[method].mockImplementationOnce(() => {
          throw new Error("wiring details");
        });
      } else {
        wiring[method].mockRejectedValueOnce(new Error("wiring details"));
      }
      await expect(
        dispatchAgentApprovalInvoke(command, args, event, wiring),
      ).resolves.toStrictEqual(portFailureEnvelope);
      expect(wiring[method]).toHaveBeenCalledOnce();
    },
  );

  it("closes when the sender is gone before the wiring fails", async () => {
    const { event, sender, wiring } = fixture();
    wiring[method].mockImplementationOnce(() => {
      sender.isDestroyed.mockReturnValue(true);
      throw new Error("wiring details");
    });
    await expect(
      dispatchAgentApprovalInvoke(command, args, event, wiring),
    ).resolves.toStrictEqual(closedEnvelope);
  });

  it("does not pass on an invalid wiring result", async () => {
    const { event, wiring } = fixture();
    wiring[method].mockResolvedValueOnce({ kind: "invalid" } as never);
    await expect(
      dispatchAgentApprovalInvoke(command, args, event, wiring),
    ).resolves.toStrictEqual(portFailureEnvelope);
  });

  it("does not call the wiring for a destroyed sender", async () => {
    const { event, wiring } = fixture(true);
    await expect(
      dispatchAgentApprovalInvoke(command, args, event, wiring),
    ).resolves.toEqual(closedEnvelope);
    expect(wiring[method]).not.toHaveBeenCalled();
  });

  it.each([
    { restricted: true, unavailable: false, activating: false },
    { restricted: false, unavailable: true, activating: false },
    { restricted: false, unavailable: false, activating: true },
  ])(
    "closes before the wiring while the profile gate is not open (%j)",
    async (gate) => {
      const { event, wiring } = fixture();
      await expect(
        dispatchAgentApprovalInvoke(command, args, event, wiring, gate),
      ).resolves.toEqual(closedEnvelope);
      expect(wiring[method]).not.toHaveBeenCalled();
    },
  );

  it("reaches the wiring while the profile gate is open", async () => {
    const { event, wiring } = fixture();
    await expect(
      dispatchAgentApprovalInvoke(command, args, event, wiring, {
        restricted: false,
        unavailable: false,
        activating: false,
      }),
    ).resolves.toEqual({ ok: true, value: result });
  });

  it("closes when profile activation begins before the wiring result returns", async () => {
    const { event, wiring } = fixture();
    const gate = { restricted: false, unavailable: false, activating: false };
    const response = dispatchAgentApprovalInvoke(
      command,
      args,
      event,
      wiring,
      gate,
    );
    expect(wiring[method]).toHaveBeenCalledOnce();
    gate.activating = true;
    await expect(response).resolves.toEqual(closedEnvelope);
  });

  it("closes when profile activation begins before the wiring fails", async () => {
    const { event, wiring } = fixture();
    const gate = { restricted: false, unavailable: false, activating: false };
    wiring[method].mockImplementationOnce(() => {
      gate.activating = true;
      throw new Error("wiring details");
    });
    await expect(
      dispatchAgentApprovalInvoke(command, args, event, wiring, gate),
    ).resolves.toStrictEqual(closedEnvelope);
  });
});

it("passes the by-call get request and sender ID to the wiring", async () => {
  const { event, sender, wiring } = fixture();
  const args = {
    projectId: scope.projectId,
    executionId: "execution",
    toolCallId: "call",
  };
  await expect(
    dispatchAgentApprovalInvoke(
      AGENT_APPROVAL_GET_COMMAND,
      args,
      event,
      wiring,
    ),
  ).resolves.toEqual({ ok: true, value: closed });
  expect(wiring.get).toHaveBeenCalledExactlyOnceWith({
    ...args,
    senderId: sender.id,
  });
});

it.each([{ executionId: "execution" }, { toolCallId: "call" }])(
  "closes get without both call IDs (%j)",
  async (partialCall) => {
    const { event, wiring } = fixture();
    await expect(
      dispatchAgentApprovalInvoke(
        AGENT_APPROVAL_GET_COMMAND,
        { projectId: scope.projectId, ...partialCall },
        event,
        wiring,
      ),
    ).resolves.toEqual({ ok: true, value: { kind: "unavailable" } });
    expect(wiring.get).not.toHaveBeenCalled();
  },
);

it("uses the shared protected tool names in main", () => {
  expect(AGENT_APPROVAL_PROTECTED_TOOLS).toEqual(
    new Set(AGENT_APPROVAL_PROTECTED_TOOL_NAMES),
  );
});

it("closes if the sender is destroyed before a pending begin completes", async () => {
  const { event, sender, wiring } = fixture();
  const response = dispatchAgentApprovalInvoke(
    AGENT_APPROVAL_BEGIN_COMMAND,
    { executionId: "execution", toolCallId: "call" },
    event,
    wiring,
  );
  expect(wiring.begin).toHaveBeenCalledOnce();
  sender.isDestroyed.mockReturnValue(true);
  await expect(response).resolves.toEqual({
    ok: true,
    value: { kind: "refused", reason: "unavailable" },
  });
});
