// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import type {
  AgentApprovalAnswerRequest,
  AgentApprovalBeginResult,
  AgentApprovalGetResult,
} from "@/../electron/shared/agentApprovalWire";
import {
  answerAgentApproval,
  beginAgentApproval,
  getAgentApproval,
  onAgentApprovalChanged,
} from "./agentApprovalApi";
import { invoke as queuedInvoke } from "./tauri";

// bridge の `invoke` の戻り。`@/types` の import は scope の walker が解決できないので、ここで写す。
type GrimodexInvokeEnvelope =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

vi.mock("@/application/chat/agentApprovalAvailability", () => ({
  AGENT_APPROVAL_ENABLED: true,
}));
vi.mock("./tauri", () => ({ invoke: vi.fn() }));

const beginRequest = { executionId: "run", toolCallId: "tool-call" };
const getRequest = { projectId: "project", interactionId: "interaction" };
const answerRequest: AgentApprovalAnswerRequest = {
  ...getRequest,
  decision: "approved",
};
const approved: AgentApprovalBeginResult = {
  kind: "approved",
  interactionId: "interaction",
  grant: {
    capability: "capability",
    executionId: "run",
    chatMessageId: "message",
    mainOwnedProvenanceId: "provenance",
  },
};
const beginUnavailable = { kind: "refused", reason: "unavailable" };

function installBridge(methods: Record<string, unknown>) {
  Object.defineProperty(window, "grimodex", {
    configurable: true,
    value: { shell: "electron", ...methods },
  });
}

afterEach(() => {
  delete window.grimodex;
  vi.restoreAllMocks();
  expect(queuedInvoke).not.toHaveBeenCalled();
});

it("returns closed results without a preload bridge", async () => {
  await expect(
    beginAgentApproval(beginRequest, new AbortController().signal),
  ).resolves.toEqual(beginUnavailable);
  await expect(answerAgentApproval(answerRequest)).resolves.toBe("unknown");
  await expect(getAgentApproval(getRequest)).resolves.toEqual({
    kind: "unavailable",
  });
  const handler = vi.fn();
  expect(onAgentApprovalChanged(handler)).not.toThrow();
  expect(handler).not.toHaveBeenCalled();
});

it.each<AgentApprovalBeginResult>([
  approved,
  { kind: "rejected" },
  { kind: "superseded" },
  { kind: "timeout" },
  { kind: "aborted" },
  { kind: "refused", reason: "policy" },
])("returns the begin result $kind through preload", async (value) => {
  const invoke = vi.fn().mockResolvedValue({ ok: true, value });
  installBridge({ invoke });
  const { signal } = new AbortController();
  const addListener = vi.spyOn(signal, "addEventListener");
  const removeListener = vi.spyOn(signal, "removeEventListener");

  await expect(beginAgentApproval(beginRequest, signal)).resolves.toEqual(
    value,
  );
  expect(invoke).toHaveBeenCalledExactlyOnceWith(
    "agent_approval_begin",
    beginRequest,
  );
  expect(invoke.mock.calls[0][1]).toBe(beginRequest);
  expect(removeListener).toHaveBeenCalledExactlyOnceWith(
    "abort",
    addListener.mock.calls[0][1],
  );
});

it("does not invoke begin for a signal that is already aborted", async () => {
  const invoke = vi.fn();
  installBridge({ invoke });
  const controller = new AbortController();
  controller.abort();
  const addListener = vi.spyOn(controller.signal, "addEventListener");

  await expect(
    beginAgentApproval(beginRequest, controller.signal),
  ).resolves.toEqual({
    kind: "aborted",
  });
  expect(invoke).not.toHaveBeenCalled();
  expect(addListener).not.toHaveBeenCalled();
});

it.each(["an approval", "a rejection"])(
  "aborts begin before preload delivers %s",
  async (lateReply) => {
    let settleInvoke!: () => void;
    const transport = new Promise<GrimodexInvokeEnvelope>((resolve, reject) => {
      settleInvoke = () => {
        if (lateReply === "an approval") resolve({ ok: true, value: approved });
        else reject(new Error("late IPC failure"));
      };
    });
    const invoke = vi.fn().mockReturnValue(transport);
    installBridge({ invoke });
    const controller = new AbortController();
    const { signal } = controller;
    const addListener = vi.spyOn(signal, "addEventListener");
    const removeListener = vi.spyOn(signal, "removeEventListener");

    const result = beginAgentApproval(beginRequest, signal);
    expect(invoke).toHaveBeenCalledOnce();
    controller.abort();
    await expect(result).resolves.toEqual({ kind: "aborted" });
    expect(removeListener).toHaveBeenCalledExactlyOnceWith(
      "abort",
      addListener.mock.calls[0][1],
    );

    settleInvoke();
    // Let Vitest observe any unhandled IPC rejection.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(result).resolves.toEqual({ kind: "aborted" });
    expect(removeListener).toHaveBeenCalledOnce();
  },
);

it.each<{ name: string; respond: () => Promise<GrimodexInvokeEnvelope> }>([
  {
    name: "a thrown error",
    respond: () => {
      throw new Error("IPC failure");
    },
  },
  {
    name: "a rejected invoke",
    respond: () => Promise.reject(new Error("IPC failure")),
  },
  {
    name: "a failed envelope",
    respond: async () => ({ ok: false, error: "IPC failure" }),
  },
  {
    name: "an invalid result",
    respond: async () => ({ ok: true, value: { kind: "approved" } }),
  },
])("closes begin and rejects answer and get for $name", async ({ respond }) => {
  const invoke = vi.fn(respond);
  installBridge({ invoke });
  const { signal } = new AbortController();
  const addListener = vi.spyOn(signal, "addEventListener");
  const removeListener = vi.spyOn(signal, "removeEventListener");

  await expect(beginAgentApproval(beginRequest, signal)).resolves.toEqual(
    beginUnavailable,
  );
  expect(removeListener).toHaveBeenCalledExactlyOnceWith(
    "abort",
    addListener.mock.calls[0][1],
  );
  // answer と get は、呼び出しの失敗を main の返答に写さない。
  await expect(answerAgentApproval(answerRequest)).rejects.toThrow(
    "agent approval answer failed",
  );
  await expect(getAgentApproval(getRequest)).rejects.toThrow(
    "agent approval read failed",
  );
  expect(invoke).toHaveBeenCalledTimes(3);
});

it.each(["accepted", "mismatch", "unknown"])(
  "returns the answer result %s through preload",
  async (value) => {
    const invoke = vi.fn().mockResolvedValue({ ok: true, value });
    installBridge({ invoke });

    await expect(answerAgentApproval(answerRequest)).resolves.toBe(value);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(
      "agent_approval_answer",
      answerRequest,
    );
    expect(invoke.mock.calls[0][1]).toBe(answerRequest);
  },
);

it.each<AgentApprovalGetResult>([
  {
    kind: "awaiting",
    interactionId: "interaction",
    executionId: "run",
    chatMessageId: "message",
    toolCallId: "tool-call",
    expiresAt: "2026-12-06T12:00:00Z",
    card: {
      layout: "fields",
      toolName: "create_codex_entry",
      target: null,
      fields: [],
    },
  },
  { kind: "closed", interactionId: "interaction", state: "rejected" },
  { kind: "unavailable" },
])("returns the get result $kind through preload", async (value) => {
  const invoke = vi.fn().mockResolvedValue({ ok: true, value });
  installBridge({ invoke });

  await expect(getAgentApproval(getRequest)).resolves.toEqual(value);
  expect(invoke).toHaveBeenCalledExactlyOnceWith(
    "agent_approval_get",
    getRequest,
  );
  expect(invoke.mock.calls[0][1]).toBe(getRequest);
});

it("passes the by-call get request through preload unchanged", async () => {
  const request = { projectId: getRequest.projectId, ...beginRequest };
  const value = {
    kind: "closed",
    interactionId: "interaction",
    state: "rejected",
  };
  const invoke = vi.fn().mockResolvedValue({ ok: true, value });
  installBridge({ invoke });

  await expect(getAgentApproval(request)).resolves.toEqual(value);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("agent_approval_get", request);
  expect(invoke.mock.calls[0][1]).toBe(request);
});

it("delivers valid changed events and passes back the preload unsubscribe", () => {
  const unsubscribe = vi.fn();
  const listen = vi
    .fn<(channel: string, callback: (payload: unknown) => void) => () => void>()
    .mockReturnValue(unsubscribe);
  installBridge({ listen });
  const handler = vi.fn();

  const stop = onAgentApprovalChanged(handler);
  expect(listen).toHaveBeenCalledExactlyOnceWith(
    "agent-approval:changed",
    expect.any(Function),
  );
  const callback = listen.mock.calls[0][1];
  callback(getRequest);
  callback({ ...getRequest, senderId: 1 });
  callback({ projectId: "project" });
  expect(handler).toHaveBeenCalledExactlyOnceWith(getRequest);
  expect(stop).toBe(unsubscribe);
  stop();
  expect(unsubscribe).toHaveBeenCalledOnce();
});
