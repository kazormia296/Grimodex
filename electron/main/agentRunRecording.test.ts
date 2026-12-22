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
  approvalRuns,
}: {
  enabled?: boolean;
  shutdownDeadlineMs?: number;
  approvalRuns?: Parameters<typeof createAgentRunRecording>[0]["approvalRuns"];
} = {}) {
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
    approvalRuns,
  });
  return { ...recording, backend, lifecycleDeps, isEnabled, isQuitting, warn };
}

function approvalWaits() {
  return { close: vi.fn(), closeSender: vi.fn(), closeAll: vi.fn() };
}

/** 記録済みの回を 1 つ持つ組み立て。中断の書込みは成功する。 */
async function recordedFixture(waits = approvalWaits()) {
  const built = fixture({ approvalRuns: waits });
  built.backend.agentRunInterrupt.mockImplementation(async () =>
    JSON.stringify({
      runId: "private-run",
      version: 1,
      status: "interrupted",
    }),
  );
  await expect(built.recorder.start(turn)).resolves.toMatchObject({
    kind: "recorded",
  });
  return { ...built, waits };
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
  it("旗が閉じていれば中断を依頼しない", async () => {
    const { backend, isEnabled, recorder, shutdown } = fixture({
      enabled: false,
    });
    const interruptForSwitch = vi.spyOn(recorder, "interruptForSwitch");
    const result = shutdown();
    isEnabled.mockReturnValue(true);
    await expect(result).resolves.toBeUndefined();
    expect(interruptForSwitch).not.toHaveBeenCalled();
    for (const method of Object.values(backend)) {
      expect(method).not.toHaveBeenCalled();
    }
  });

  it("並行の終了要求と再試行で中断を一度だけ依頼する", async () => {
    const { recorder, shutdown, warn } = fixture();
    const interruptForSwitch = vi.spyOn(recorder, "interruptForSwitch");
    const result = shutdown();
    const concurrent = shutdown();
    await expect(result).resolves.toBeUndefined();
    const retry = shutdown();
    await expect(retry).resolves.toBeUndefined();
    expect(interruptForSwitch.mock.calls).toEqual([["app_shutdown"]]);
    expect(concurrent).toBe(result);
    expect(retry).toBe(result);
    expect(warn).not.toHaveBeenCalled();
  });

  it("未確定の終了を符号だけで記録する", async () => {
    const { recorder, shutdown, warn } = fixture();
    vi.spyOn(recorder, "interruptForSwitch").mockResolvedValue([
      "private-run",
      "other-private-run",
    ]);
    await shutdown();
    expect(warn.mock.calls).toEqual([["AGENT_RUN_SHUTDOWN_UNSETTLED"]]);
  });

  it("空の結果ではログを出さない", async () => {
    const { recorder, shutdown, warn } = fixture();
    vi.spyOn(recorder, "interruptForSwitch").mockResolvedValue([]);
    await shutdown();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    { shutdownDeadlineMs: undefined, deadline: 5_000 },
    { shutdownDeadlineMs: 25, deadline: 25 },
  ])(
    "$deadline ms の期限で返し、後着した失敗を処理する",
    async ({ shutdownDeadlineMs, deadline }) => {
      vi.useFakeTimers();
      const { recorder, shutdown, warn } = fixture({ shutdownDeadlineMs });
      let rejectInterrupt!: (error: Error) => void;
      const interruptForSwitch = vi
        .spyOn(recorder, "interruptForSwitch")
        .mockReturnValue(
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
      expect(interruptForSwitch).toHaveBeenCalledTimes(1);
    },
  );

  it("例外でも終了を返し、符号だけを記録する", async () => {
    const { recorder, shutdown, warn } = fixture();
    const interruptForSwitch = vi
      .spyOn(recorder, "interruptForSwitch")
      .mockImplementation(() => {
        throw privateError;
      });
    await expect(shutdown()).resolves.toBeUndefined();
    await expect(shutdown()).resolves.toBeUndefined();
    expect(interruptForSwitch).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual([["AGENT_RUN_SHUTDOWN_FAILED"]]);
  });

  it("workspace 切替の受付停止中も終了できる", async () => {
    const { recorder, shutdown, warn } = fixture();
    const lease = await recorder.beginSwitch("app_shutdown");
    try {
      await expect(shutdown()).resolves.toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await lease.resume(false);
    }
  });

  it("Native の中断が失敗したときは符号だけを記録する", async () => {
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

describe("承認の待ちの解除", () => {
  it("経路と記録器が同じ持ち主を受け、渡さなければ欄を作らない", () => {
    const waits = approvalWaits();
    expect(fixture({ approvalRuns: waits }).lifecycle.approvalRuns).toBe(waits);
    expect(fixture().lifecycle).not.toHaveProperty("approvalRuns");
  });

  it("窓の中断は、記録の中断より先にその窓の待ちを解く", async () => {
    const { recorder, backend, waits } = await recordedFixture();
    await recorder.interruptSender(turn.senderId, "renderer_lost");
    expect(waits.closeSender).toHaveBeenCalledExactlyOnceWith(turn.senderId);
    expect(waits.closeAll).not.toHaveBeenCalled();
    expect(waits.closeSender.mock.invocationCallOrder[0]).toBeLessThan(
      backend.agentRunInterrupt.mock.invocationCallOrder[0]!,
    );
  });

  it("窓が消えた通知でも、その窓の待ちを解く", async () => {
    const { watchSender, waits } = await recordedFixture();
    const sender = makeSender();
    watchSender(sender);
    sender.emit("render-process-gone");
    expect(waits.closeSender).toHaveBeenCalledExactlyOnceWith(turn.senderId);
  });

  it.each([
    [
      "interruptAll",
      (recorder: ReturnType<typeof fixture>["recorder"]) =>
        recorder.interruptAll("workspace_switched"),
    ],
    [
      "interruptForSwitch",
      (recorder: ReturnType<typeof fixture>["recorder"]) =>
        recorder.interruptForSwitch("workspace_switched"),
    ],
    [
      "beginSwitch",
      (recorder: ReturnType<typeof fixture>["recorder"]) =>
        recorder.beginSwitch("workspace_switched"),
    ],
  ])("%s は、記録の中断より先に全部の待ちを解く", async (_name, interrupt) => {
    const { recorder, backend, waits } = await recordedFixture();
    const result = interrupt(recorder);
    // 呼んだ時点で解いている（記録の書込みを待たない）。
    expect(waits.closeAll).toHaveBeenCalledTimes(1);
    await result;
    expect(backend.agentRunInterrupt).toHaveBeenCalledTimes(1);
    expect(waits.closeAll.mock.invocationCallOrder[0]).toBeLessThan(
      backend.agentRunInterrupt.mock.invocationCallOrder[0]!,
    );
  });

  it("終了の処理でも全部の待ちを解く", async () => {
    const { shutdown, waits } = await recordedFixture();
    await shutdown();
    expect(waits.closeAll).toHaveBeenCalled();
  });

  it("口が投げても、記録の中断は続ける", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const waits = approvalWaits();
    waits.closeSender.mockImplementation(() => {
      throw privateError;
    });
    const { recorder, backend } = await recordedFixture(waits);
    await expect(
      recorder.interruptSender(turn.senderId, "renderer_lost"),
    ).resolves.toEqual([]);
    expect(backend.agentRunInterrupt).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      "AGENT_RUN_APPROVAL_RELEASE_FAILED",
    );
    warning.mockRestore();
  });
});

describe("interruptForProfile", () => {
  it("旗が閉じていれば中断を依頼せず、Native も呼ばない", async () => {
    const { backend, isEnabled, recorder, interruptForProfile } = fixture({
      enabled: false,
    });
    const interruptAll = vi.spyOn(recorder, "interruptAll");
    const result = interruptForProfile();
    isEnabled.mockReturnValue(true);
    await expect(result).resolves.toBeUndefined();
    expect(interruptAll).not.toHaveBeenCalled();
    for (const method of Object.values(backend)) {
      expect(method).not.toHaveBeenCalled();
    }
  });

  it("記録済みの回を profile_switched で中断し、承認の待ちを先に解く", async () => {
    const waits = approvalWaits();
    const { backend, interruptForProfile, warn } = await recordedFixture(waits);
    await expect(interruptForProfile()).resolves.toBeUndefined();
    expect(backend.agentRunInterrupt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ reason: "profile_switched" }),
    );
    expect(waits.closeAll).toHaveBeenCalledTimes(1);
    expect(waits.closeAll.mock.invocationCallOrder[0]).toBeLessThan(
      backend.agentRunInterrupt.mock.invocationCallOrder[0] ?? 0,
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it("同時の呼びと forceStop の再呼びで、中断は一度だけ", async () => {
    const { recorder, interruptForProfile, warn } = fixture();
    const interruptAll = vi.spyOn(recorder, "interruptAll");
    const result = interruptForProfile();
    const concurrent = interruptForProfile();
    await expect(result).resolves.toBeUndefined();
    const retry = interruptForProfile();
    await expect(retry).resolves.toBeUndefined();
    expect(interruptAll.mock.calls).toEqual([["profile_switched"]]);
    expect(concurrent).toBe(result);
    expect(retry).toBe(result);
    expect(warn).not.toHaveBeenCalled();
  });

  it("未確定の中断を符号だけで記録する", async () => {
    const { recorder, interruptForProfile, warn } = fixture();
    vi.spyOn(recorder, "interruptAll").mockResolvedValue(["private-run"]);
    await interruptForProfile();
    expect(warn.mock.calls).toEqual([
      ["AGENT_RUN_PROFILE_INTERRUPT_UNSETTLED"],
    ]);
  });

  it("期限で返し、後着した失敗は処理して符号だけを記録する", async () => {
    vi.useFakeTimers();
    const { recorder, interruptForProfile, warn } = fixture({
      shutdownDeadlineMs: 25,
    });
    let rejectInterrupt!: (error: Error) => void;
    const interruptAll = vi.spyOn(recorder, "interruptAll").mockReturnValue(
      new Promise<string[]>((_, reject) => {
        rejectInterrupt = reject;
      }),
    );
    const result = interruptForProfile();
    await vi.advanceTimersByTimeAsync(24);
    expect(warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBeUndefined();
    rejectInterrupt(privateError);
    await vi.advanceTimersByTimeAsync(0);
    expect(warn.mock.calls).toEqual([["AGENT_RUN_PROFILE_INTERRUPT_TIMEOUT"]]);
    await expect(interruptForProfile()).resolves.toBeUndefined();
    expect(interruptAll).toHaveBeenCalledTimes(1);
  });

  it("例外でも返し、符号だけを記録する", async () => {
    const { recorder, interruptForProfile, warn } = fixture();
    vi.spyOn(recorder, "interruptAll").mockImplementation(() => {
      throw privateError;
    });
    await expect(interruptForProfile()).resolves.toBeUndefined();
    expect(warn.mock.calls).toEqual([["AGENT_RUN_PROFILE_INTERRUPT_FAILED"]]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
  });

  it("workspace 切替の受付停止中は、中断を断られても返し、符号だけを記録する", async () => {
    const { recorder, interruptForProfile, warn } = fixture();
    const lease = await recorder.beginSwitch("workspace_switched");
    try {
      await expect(interruptForProfile()).resolves.toBeUndefined();
      expect(warn.mock.calls).toEqual([["AGENT_RUN_PROFILE_INTERRUPT_FAILED"]]);
    } finally {
      await lease.resume(false);
    }
  });
});
