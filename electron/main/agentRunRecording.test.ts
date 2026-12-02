import { EventEmitter } from "node:events";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import type { AgentRunLifecycle } from "./agentRunLifecycleRoute.js";
import {
  createAgentRunRecording,
  type SenderLike,
} from "./agentRunRecording.js";

vi.mock("electron", () => ({ dialog: {} }));

const turn = {
  senderId: 701,
  operationId: "private-operation",
  projectId: "private-project",
  chatSessionId: "chat",
  route: "legacy",
  userMessageId: "user",
  assistantMessageId: "assistant",
  providerId: "provider",
  modelId: "model",
  endpointHash: "endpoint-hash",
} as const;
const privateError = new Error("private-run at /private/workspace");
const senderEvents = [
  "destroyed",
  "render-process-gone",
  "did-start-navigation",
] as const;

function makeSender(id = turn.senderId, destroyed = false) {
  return Object.assign(new EventEmitter(), {
    id,
    isDestroyed: vi.fn(() => destroyed),
  });
}

function fixture({
  enabled = true,
  shutdownDeadlineMs,
}: { enabled?: boolean; shutdownDeadlineMs?: number } = {}) {
  const noop = vi.fn(async () => "null");
  const backend = {
    agentRunStart: vi.fn(async () =>
      JSON.stringify({ runId: "private-run", version: 0, status: "running" }),
    ),
    agentRunStartSuperseding: noop,
    agentRunGetStatus: noop,
    agentRunAppendToolCalls: noop,
    agentRunAddAuditExecutionId: noop,
    agentRunMarkNotResumable: noop,
    agentRunBeginFinalizing: noop,
    agentRunFinishFinalizing: noop,
    agentRunFinishWithoutMessages: noop,
    agentRunInterrupt: vi.fn(async () => "null"),
    agentRunRecoverFinalizing: noop,
    agentRunOpenApproval: noop,
    agentRunDecideApproval: noop,
    agentRunInvalidateApproval: noop,
    agentRunGetPendingApproval: noop,
    agentRunUpdateToolCall: noop,
    agentRunListFinalizing: noop,
    agentRunRecover: noop,
  };
  const lifecycleDeps = {
    resolveStartBinding: vi.fn(async () => undefined),
    workspaceMatches: vi.fn(() => true),
    switching: {
      currentBindingToken: vi.fn(() => null),
      readLifecycleSnapshot: vi.fn(async () => undefined),
    },
  };
  const isQuitting = vi.fn(() => false);
  const isEnabled = vi.fn(() => enabled);
  const warn = vi.fn();
  const recording = createAgentRunRecording({
    backend,
    isEnabled,
    toolInputDigest: () => null,
    newRunId: () => "private-run",
    logger: { warn },
    lifecycleDeps,
    isQuitting,
    shutdownDeadlineMs,
  });
  return { ...recording, backend, lifecycleDeps, isEnabled, isQuitting, warn };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("createAgentRunRecording", () => {
  it("shares the recorder and lifecycle dependencies with the route", () => {
    const { lifecycle, recorder, lifecycleDeps } = fixture();
    expectTypeOf(lifecycle).toEqualTypeOf<AgentRunLifecycle>();
    expectTypeOf<Electron.WebContents>().toExtend<SenderLike>();
    expect(lifecycle.recorder).toBe(recorder);
    expect(lifecycle.resolveStartBinding).toBe(
      lifecycleDeps.resolveStartBinding,
    );
    expect(lifecycle.workspaceMatches).toBe(lifecycleDeps.workspaceMatches);
    expect(lifecycle.switching).toBe(lifecycleDeps.switching);
  });

  it("does not call Native during creation or recorder use with the flag closed", async () => {
    const { backend, recorder } = fixture({ enabled: false });
    await expect(recorder.start(turn)).resolves.toEqual({
      kind: "not_recording",
    });
    await expect(
      recorder.recoverWorkspace({ minActivityAgeSecs: 0 }),
    ).resolves.toEqual({ kind: "skipped", reason: "not_recording" });
    for (const method of Object.values(backend)) {
      expect(method).not.toHaveBeenCalled();
    }
  });
});

describe("shutdown", () => {
  it("does not request interruption with the flag closed", async () => {
    const { backend, isEnabled, recorder, shutdown } = fixture({
      enabled: false,
    });
    const interruptAll = vi.spyOn(recorder, "interruptAll");
    const result = shutdown();
    isEnabled.mockReturnValue(true);
    await expect(result).resolves.toBeUndefined();
    expect(interruptAll).not.toHaveBeenCalled();
    for (const method of Object.values(backend)) {
      expect(method).not.toHaveBeenCalled();
    }
  });

  it("requests app shutdown once across concurrent calls and finalizer retries", async () => {
    const { recorder, shutdown, warn } = fixture();
    const interruptAll = vi.spyOn(recorder, "interruptAll");
    const result = shutdown();
    const concurrent = shutdown();
    await expect(result).resolves.toBeUndefined();
    const retry = shutdown();
    await expect(retry).resolves.toBeUndefined();
    expect(interruptAll.mock.calls).toEqual([["app_shutdown"]]);
    expect(concurrent).toBe(result);
    expect(retry).toBe(result);
    expect(warn).not.toHaveBeenCalled();
  });

  it("warns with only the unsettled shutdown code", async () => {
    const { recorder, shutdown, warn } = fixture();
    vi.spyOn(recorder, "interruptAll").mockResolvedValue([
      "private-run",
      "other-private-run",
    ]);
    await shutdown();
    expect(warn.mock.calls).toEqual([["AGENT_RUN_SHUTDOWN_UNSETTLED"]]);
  });

  it("does not warn for an empty shutdown result", async () => {
    const { recorder, shutdown, warn } = fixture();
    vi.spyOn(recorder, "interruptAll").mockResolvedValue([]);
    await shutdown();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    { shutdownDeadlineMs: undefined, deadline: 5_000 },
    { shutdownDeadlineMs: 25, deadline: 25 },
  ])(
    "resolves at the $deadline ms deadline and absorbs a late rejection",
    async ({ shutdownDeadlineMs, deadline }) => {
      vi.useFakeTimers();
      const { recorder, shutdown, warn } = fixture({ shutdownDeadlineMs });
      let rejectInterrupt!: (error: Error) => void;
      const interruptAll = vi.spyOn(recorder, "interruptAll").mockReturnValue(
        new Promise<string[]>((_, reject) => {
          rejectInterrupt = reject;
        }),
      );

      const result = shutdown();
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toBeUndefined();
      rejectInterrupt(privateError);
      await vi.advanceTimersByTimeAsync(0);
      expect(warn.mock.calls).toEqual([["AGENT_RUN_SHUTDOWN_TIMEOUT"]]);
      await expect(shutdown()).resolves.toBeUndefined();
      expect(interruptAll).toHaveBeenCalledTimes(1);
    },
  );

  it("resolves after an exception and logs only the shutdown code", async () => {
    const { recorder, shutdown, warn } = fixture();
    const interruptAll = vi
      .spyOn(recorder, "interruptAll")
      .mockImplementation(() => {
        throw privateError;
      });
    await expect(shutdown()).resolves.toBeUndefined();
    await expect(shutdown()).resolves.toBeUndefined();
    expect(interruptAll).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual([["AGENT_RUN_SHUTDOWN_FAILED"]]);
  });

  it("resolves when a workspace switch holds the recorder lease", async () => {
    const { recorder, shutdown, warn } = fixture();
    const lease = await recorder.beginSwitch("app_shutdown");
    try {
      await expect(shutdown()).resolves.toBeUndefined();
      expect(warn.mock.calls).toEqual([["AGENT_RUN_SHUTDOWN_FAILED"]]);
    } finally {
      await lease.resume(false);
    }
  });

  it("logs only codes when a Native interruption rejects", async () => {
    const { backend, recorder, shutdown, warn } = fixture();
    backend.agentRunInterrupt.mockRejectedValueOnce(privateError);
    await expect(recorder.start(turn)).resolves.toEqual({
      kind: "recorded",
      runId: "private-run",
    });
    await expect(shutdown()).resolves.toBeUndefined();
    expect(backend.agentRunInterrupt).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "app_shutdown" }),
    );
    expect(warn.mock.calls).toEqual([
      ["AGENT_RUN_RECORDER_FAILED"],
      ["AGENT_RUN_SHUTDOWN_UNSETTLED"],
    ]);
  });
});

describe("watchSender", () => {
  it("registers no listeners or interruptions with the flag closed", () => {
    const { recorder, watchSender } = fixture({ enabled: false });
    const interruptSender = vi.spyOn(recorder, "interruptSender");
    const sender = makeSender();
    watchSender(sender);
    watchSender(makeSender(sender.id, true));
    expect(sender.eventNames()).toEqual([]);
    expect(interruptSender).not.toHaveBeenCalled();
  });

  it("registers all three listeners once per sender ID", () => {
    const { watchSender } = fixture();
    const sender = makeSender();
    const sameId = makeSender();
    watchSender(sender);
    watchSender(sender);
    watchSender(sameId);
    for (const event of senderEvents) {
      expect(sender.listenerCount(event)).toBe(1);
      expect(sameId.listenerCount(event)).toBe(0);
    }
  });

  it("interrupts once across process loss and destruction", () => {
    const { recorder, watchSender } = fixture();
    const interruptSender = vi.spyOn(recorder, "interruptSender");
    const sender = makeSender();
    watchSender(sender);
    sender.emit("render-process-gone");
    sender.emit("render-process-gone");
    sender.emit("destroyed");
    expect(interruptSender.mock.calls).toEqual([[sender.id, "renderer_lost"]]);
    expect(sender.eventNames()).toEqual([]);
  });

  it("interrupts once when destruction comes first", () => {
    const { recorder, watchSender } = fixture();
    const interruptSender = vi.spyOn(recorder, "interruptSender");
    const sender = makeSender();
    watchSender(sender);
    sender.emit("destroyed");
    sender.emit("render-process-gone");
    sender.emit("did-start-navigation", {}, "private-url", false, true);
    expect(interruptSender.mock.calls).toEqual([[sender.id, "renderer_lost"]]);
    expect(sender.eventNames()).toEqual([]);
  });

  it("registers a reused sender ID after destruction", () => {
    const { recorder, watchSender } = fixture();
    const interruptSender = vi.spyOn(recorder, "interruptSender");
    const sender = makeSender();
    watchSender(sender);
    sender.emit("destroyed");

    const replacement = makeSender(sender.id);
    watchSender(replacement);
    for (const event of senderEvents) {
      expect(replacement.listenerCount(event)).toBe(1);
    }
    replacement.emit("render-process-gone");
    expect(interruptSender.mock.calls).toEqual([
      [sender.id, "renderer_lost"],
      [replacement.id, "renderer_lost"],
    ]);
  });

  it("interrupts on every main frame navigation and again once on process loss", () => {
    const { recorder, watchSender } = fixture();
    const interruptSender = vi.spyOn(recorder, "interruptSender");
    const sender = makeSender();
    watchSender(sender);
    sender.emit("did-start-navigation", {
      isMainFrame: true,
      isSameDocument: false,
    });
    sender.emit("did-start-navigation", {}, "private-url", false, true);
    expect(interruptSender.mock.calls).toEqual([
      [sender.id, "renderer_lost"],
      [sender.id, "renderer_lost"],
    ]);
    // Runs started after a navigation still need the process-loss interrupt.
    sender.emit("render-process-gone");
    sender.emit("destroyed");
    expect(interruptSender).toHaveBeenCalledTimes(3);
  });

  it("keeps a destroyed sender unwatched after main frame navigation", () => {
    const { recorder, watchSender } = fixture();
    const interruptSender = vi.spyOn(recorder, "interruptSender");
    const sender = makeSender();
    watchSender(sender);
    sender.emit("did-start-navigation", {
      isMainFrame: true,
      isSameDocument: false,
    });
    sender.emit("did-start-navigation", {}, "private-url", false, true);
    sender.emit("render-process-gone");
    sender.emit("render-process-gone");
    sender.emit("destroyed");
    expect(interruptSender.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [sender.id, "renderer_lost"]),
    );
    expect(sender.eventNames()).toEqual([]);
    watchSender(sender);
    expect(sender.eventNames()).toEqual([]);
  });

  it("ignores subframe and same-document navigation in both argument forms", () => {
    const { recorder, watchSender } = fixture();
    const interruptSender = vi.spyOn(recorder, "interruptSender");
    const sender = makeSender();
    watchSender(sender);
    sender.emit("did-start-navigation", {
      isMainFrame: false,
      isSameDocument: false,
    });
    sender.emit("did-start-navigation", {
      isMainFrame: true,
      isSameDocument: true,
    });
    sender.emit("did-start-navigation", {}, "private-url", false, false);
    sender.emit("did-start-navigation", {}, "private-url", true, true);
    expect(interruptSender).not.toHaveBeenCalled();
  });

  it("uses app shutdown when the sender is lost during quit", () => {
    const { isQuitting, recorder, watchSender } = fixture();
    const interruptSender = vi.spyOn(recorder, "interruptSender");
    const sender = makeSender();
    watchSender(sender);
    isQuitting.mockReturnValue(true);
    sender.emit("destroyed");
    expect(interruptSender.mock.calls).toEqual([[sender.id, "app_shutdown"]]);
  });

  it("immediately interrupts an already destroyed sender just once", () => {
    const { recorder, watchSender } = fixture();
    const interruptSender = vi.spyOn(recorder, "interruptSender");
    const sender = makeSender(turn.senderId, true);
    watchSender(sender);
    watchSender(sender);
    expect(interruptSender.mock.calls).toEqual([[sender.id, "renderer_lost"]]);
    expect(sender.eventNames()).toEqual([]);
  });

  it("absorbs an interrupt exception and logs only the sender loss code", async () => {
    const { recorder, watchSender, warn } = fixture();
    vi.spyOn(recorder, "interruptSender").mockImplementation(() => {
      throw privateError;
    });
    const sender = makeSender();
    watchSender(sender);
    expect(() => sender.emit("destroyed")).not.toThrow();
    await Promise.resolve();
    expect(warn.mock.calls).toEqual([
      ["AGENT_RUN_SENDER_LOST_INTERRUPT_FAILED"],
    ]);
    expect(sender.eventNames()).toEqual([]);
  });

  it("absorbs the sender interruption rejection during a workspace switch", async () => {
    const { recorder, watchSender, warn } = fixture();
    const lease = await recorder.beginSwitch("app_shutdown");
    try {
      const sender = makeSender();
      watchSender(sender);
      sender.emit("render-process-gone");
      await Promise.resolve();
      expect(warn.mock.calls).toEqual([
        ["AGENT_RUN_SENDER_LOST_INTERRUPT_FAILED"],
      ]);
    } finally {
      await lease.resume(false);
    }
  });
});
