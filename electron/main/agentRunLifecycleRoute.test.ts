import { afterEach, describe, expect, it, vi } from "vitest";
import {
  notifyAgentRun,
  type AgentRunLifecycle,
} from "./agentRunLifecycleRoute.js";

const scope = {
  operationId: "operation",
  projectId: "project",
  expectedWorkspacePath: "/workspace",
};
const start = {
  ...scope,
  event: "start",
  chatSessionId: "chat",
  userMessageId: "user",
  assistantMessageId: "assistant",
  provider: "requested-provider",
};
const finalizing = {
  ...scope,
  event: "finalizing",
  assistantMessageId: "assistant",
  word: "author_stop",
};
const finalized = { ...scope, event: "finalized" };
const key = { senderId: 7, operationId: scope.operationId };
const projectKey = { ...key, projectId: scope.projectId };
const binding = {
  providerId: "bound-provider",
  modelId: "bound-model",
  endpointHash: "bound-endpoint",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function fixture() {
  const state = {
    runId: "private-run",
    version: 1,
    status: "finalizing",
  } as const;
  const recorder = {
    start: vi.fn<AgentRunLifecycle["recorder"]["start"]>().mockResolvedValue({
      kind: "recorded",
      runId: state.runId,
    }),
    beginFinalizing: vi
      .fn<AgentRunLifecycle["recorder"]["beginFinalizing"]>()
      .mockResolvedValue(state),
    finishFinalizing: vi
      .fn<AgentRunLifecycle["recorder"]["finishFinalizing"]>()
      .mockResolvedValue({ ...state, status: "completed" }),
    finishWithoutMessages: vi
      .fn<AgentRunLifecycle["recorder"]["finishWithoutMessages"]>()
      .mockResolvedValue({ ...state, status: "cancelled" }),
    interrupt: vi
      .fn<AgentRunLifecycle["recorder"]["interrupt"]>()
      .mockResolvedValue({ ...state, status: "interrupted" }),
  };
  const lifecycle = {
    recorder,
    resolveStartBinding: vi
      .fn<AgentRunLifecycle["resolveStartBinding"]>()
      .mockResolvedValue(binding),
    workspaceMatches: vi.fn((expected: string) => expected === "/workspace"),
    deadlineMs: 25,
  };
  const sender = { id: 7, isDestroyed: vi.fn(() => false) };
  const context = {
    sender,
    win: {
      id: 3,
      isDestroyed: vi.fn(() => false),
      webContents: sender as unknown,
    },
    callerIdentity: { senderId: sender.id },
  };
  const getContext = vi.fn(() => context);
  const profile = {
    isIssuedCallerIdentity: vi.fn(() => true),
    assertInvoke: vi.fn(),
  };
  return {
    lifecycle,
    recorder,
    context,
    getContext,
    profile,
    notify: (request: unknown) =>
      notifyAgentRun(request, lifecycle, getContext, profile),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("agent_run_notify route", () => {
  it("does not inspect the sender or dependencies while recording is closed", async () => {
    const { lifecycle, getContext, profile } = fixture();
    await expect(
      notifyAgentRun(start, undefined, getContext, profile),
    ).resolves.toEqual({
      status: "not_recording",
    });
    expect(getContext).not.toHaveBeenCalled();
    expect(profile.isIssuedCallerIdentity).not.toHaveBeenCalled();
    expect(profile.assertInvoke).not.toHaveBeenCalled();
    expect(lifecycle.resolveStartBinding).not.toHaveBeenCalled();
    expect(lifecycle.workspaceMatches).not.toHaveBeenCalled();
    for (const method of Object.values(lifecycle.recorder)) {
      expect(method).not.toHaveBeenCalled();
    }
  });

  it.each([
    "destroyed sender",
    "destroyed window",
    "other window",
    "wrong sender identity",
    "unissued identity",
    "profile refusal",
  ])("refuses a %s", async (scenario) => {
    const { context, profile, notify, lifecycle } = fixture();
    switch (scenario) {
      case "destroyed sender":
        context.sender.isDestroyed.mockReturnValue(true);
        break;
      case "destroyed window":
        context.win.isDestroyed.mockReturnValue(true);
        break;
      case "other window":
        context.win.webContents = {};
        break;
      case "wrong sender identity":
        context.callerIdentity.senderId += 1;
        break;
      case "unissued identity":
        profile.isIssuedCallerIdentity.mockReturnValue(false);
        break;
      case "profile refusal":
        profile.assertInvoke.mockImplementation(() => {
          throw new Error("private refusal");
        });
        break;
    }
    await expect(notify(start)).resolves.toEqual({ status: "refused" });
    expect(lifecycle.resolveStartBinding).not.toHaveBeenCalled();
    expect(lifecycle.recorder.start).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { ...scope, event: "unknown" },
    { ...start, senderId: 8 },
    { ...start, sender: { id: 8 } },
    { ...start, route: "mastra" },
    { ...start, callerIdentity: {} },
    { ...start, supersede: "other-run" },
    { ...finalizing, word: "timeout" },
    { ...finalizing, word: "project_switch" },
  ])(
    "rejects an invalid payload %# before calling the recorder",
    async (payload) => {
      const { notify, lifecycle } = fixture();
      await expect(notify(payload)).resolves.toEqual({ status: "invalid" });
      expect(lifecycle.workspaceMatches).not.toHaveBeenCalled();
      for (const method of Object.values(lifecycle.recorder)) {
        expect(method).not.toHaveBeenCalled();
      }
    },
  );

  it("does not look up settings or record in a different workspace", async () => {
    const { notify, lifecycle, recorder } = fixture();
    await expect(
      notify({ ...start, expectedWorkspacePath: "/other" }),
    ).resolves.toEqual({ status: "unrecorded" });
    expect(lifecycle.resolveStartBinding).not.toHaveBeenCalled();
    expect(recorder.start).not.toHaveBeenCalled();
  });

  it("rechecks the workspace after resolving a start binding", async () => {
    const { notify, lifecycle, recorder } = fixture();
    lifecycle.workspaceMatches.mockReturnValueOnce(true).mockReturnValue(false);
    await expect(notify(start)).resolves.toEqual({ status: "unrecorded" });
    expect(recorder.start).not.toHaveBeenCalled();
  });

  it("rechecks the caller after resolving a start binding", async () => {
    const { notify, profile, recorder } = fixture();
    profile.isIssuedCallerIdentity
      .mockReturnValueOnce(true)
      .mockReturnValue(false);
    await expect(notify(start)).resolves.toEqual({ status: "refused" });
    expect(recorder.start).not.toHaveBeenCalled();
  });

  it("starts a legacy run with the sender from main and the resolved binding", async () => {
    const { notify, lifecycle, recorder } = fixture();
    await expect(notify(start)).resolves.toEqual({ status: "recorded" });
    expect(lifecycle.resolveStartBinding).toHaveBeenCalledExactlyOnceWith({
      senderId: 7,
      request: start,
    });
    expect(recorder.start).toHaveBeenCalledExactlyOnceWith({
      ...key,
      projectId: scope.projectId,
      route: "legacy",
      chatSessionId: start.chatSessionId,
      userMessageId: start.userMessageId,
      assistantMessageId: start.assistantMessageId,
      ...binding,
    });
    expect(recorder.finishWithoutMessages).not.toHaveBeenCalled();
  });

  it.each(["not_recording", "unrecorded"] as const)(
    "returns the recorder's start outcome %s",
    async (kind) => {
      const { notify, recorder } = fixture();
      recorder.start.mockResolvedValue({ kind });
      await expect(notify(start)).resolves.toEqual({ status: kind });
    },
  );

  it("does not start without a binding", async () => {
    const { notify, lifecycle, recorder } = fixture();
    lifecycle.resolveStartBinding.mockResolvedValue(undefined);
    await expect(notify(start)).resolves.toEqual({ status: "unrecorded" });
    expect(recorder.start).not.toHaveBeenCalled();
  });

  it("passes the project to begin and finish finalizing", async () => {
    const { notify, recorder } = fixture();
    await expect(notify(finalizing)).resolves.toEqual({ status: "recorded" });
    expect(recorder.beginFinalizing).toHaveBeenCalledExactlyOnceWith(
      projectKey,
      "user_stop",
      "assistant",
    );
    await expect(notify(finalized)).resolves.toEqual({ status: "recorded" });
    expect(recorder.finishFinalizing).toHaveBeenCalledExactlyOnceWith(
      projectKey,
    );
  });

  // The real recorder rejects this transition, so the usual response is unrecorded.
  it("reports interrupted when the fake recorder returns that state for finalizing", async () => {
    const { notify, recorder } = fixture();
    recorder.beginFinalizing.mockResolvedValue({
      runId: "private-run",
      version: 1,
      status: "interrupted",
    });
    await expect(notify(finalizing)).resolves.toEqual({
      status: "interrupted",
    });
  });

  it("passes the project when closing a terminal stop without messages", async () => {
    const { notify, recorder } = fixture();
    await expect(
      notify({ ...scope, event: "closed", word: "provider_error" }),
    ).resolves.toEqual({ status: "recorded" });
    expect(recorder.finishWithoutMessages).toHaveBeenCalledExactlyOnceWith(
      projectKey,
      "provider_error",
    );
    expect(recorder.interrupt).not.toHaveBeenCalled();
  });

  it("passes the project when closing a project switch by interruption", async () => {
    const { notify, recorder } = fixture();
    await expect(
      notify({ ...scope, event: "closed", word: "project_switch" }),
    ).resolves.toEqual({ status: "recorded" });
    expect(recorder.interrupt).toHaveBeenCalledExactlyOnceWith(
      projectKey,
      "workspace_switched",
    );
    expect(recorder.finishWithoutMessages).not.toHaveBeenCalled();
  });

  it.each([
    [finalizing, "beginFinalizing"],
    [finalized, "finishFinalizing"],
    [{ ...scope, event: "closed", word: "timeout" }, "finishWithoutMessages"],
    [{ ...scope, event: "closed", word: "window_close" }, "interrupt"],
  ] as const)(
    "returns unrecorded when %j has no run",
    async (request, method) => {
      const { notify, recorder } = fixture();
      recorder[method].mockResolvedValue(undefined);
      await expect(notify(request)).resolves.toEqual({ status: "unrecorded" });
      expect(recorder[method]).toHaveBeenCalledOnce();
    },
  );

  it("reports only a fixed code when the recorder throws or rejects", async () => {
    const { notify, recorder } = fixture();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = new Error(
      "AGENT_RUN_VERSION_OR_STATUS_MISMATCH /secret/path private-id",
    );
    recorder.beginFinalizing.mockImplementationOnce(() => {
      throw error;
    });
    recorder.beginFinalizing.mockRejectedValueOnce(error);
    await expect(notify(finalizing)).resolves.toEqual({ status: "unrecorded" });
    await expect(notify(finalizing)).resolves.toEqual({ status: "unrecorded" });
    expect(warn.mock.calls).toEqual([
      ["AGENT_RUN_NOTIFY_ERROR"],
      ["AGENT_RUN_NOTIFY_ERROR"],
    ]);
  });

  it("settles by the deadline when the recorder is still pending", async () => {
    vi.useFakeTimers();
    const { notify, recorder, lifecycle } = fixture();
    const work = deferred<undefined>();
    recorder.finishFinalizing.mockReturnValue(work.promise);
    const settled = vi.fn();
    const result = notify(finalized).then(settled);
    await vi.advanceTimersByTimeAsync(lifecycle.deadlineMs);
    try {
      expect(settled).toHaveBeenCalledExactlyOnceWith({ status: "unrecorded" });
    } finally {
      work.resolve(undefined);
      await result;
    }
  });

  it("never starts a run when a binding arrives after the deadline", async () => {
    vi.useFakeTimers();
    const { notify, lifecycle, recorder } = fixture();
    const pending = deferred<typeof binding>();
    lifecycle.resolveStartBinding.mockReturnValue(pending.promise);
    const settled = vi.fn();
    const result = notify(start).then(settled);
    await vi.advanceTimersByTimeAsync(lifecycle.deadlineMs);
    try {
      expect(settled).toHaveBeenCalledExactlyOnceWith({ status: "unrecorded" });
    } finally {
      pending.resolve(binding);
      await result;
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(recorder.start).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "recorded", runId: "private-run" },
    { kind: "not_recording" },
    { kind: "unrecorded" },
  ] as const)("handles a late start returning $kind", async (outcome) => {
    vi.useFakeTimers();
    const { notify, recorder, lifecycle } = fixture();
    const work = deferred<typeof outcome>();
    recorder.start.mockReturnValue(work.promise);
    const result = notify(start);
    await vi.advanceTimersByTimeAsync(lifecycle.deadlineMs);
    expect(recorder.start).toHaveBeenCalledOnce();
    await expect(result).resolves.toEqual({ status: "unrecorded" });
    expect(recorder.finishWithoutMessages).not.toHaveBeenCalled();

    work.resolve(outcome);
    await vi.advanceTimersByTimeAsync(0);
    if (outcome.kind === "recorded") {
      expect(recorder.finishWithoutMessages).toHaveBeenCalledExactlyOnceWith(
        key,
        "record_failed",
      );
    } else {
      expect(recorder.finishWithoutMessages).not.toHaveBeenCalled();
    }
  });

  it.each(["throws", "rejects"])(
    "logs only the fixed code when closing a late start %s",
    async (failure) => {
      vi.useFakeTimers();
      const { notify, recorder, lifecycle } = fixture();
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      const work = deferred<{ kind: "recorded"; runId: string }>();
      recorder.start.mockReturnValue(work.promise);
      const error = new Error("private Run details");
      if (failure === "throws") {
        recorder.finishWithoutMessages.mockImplementation(() => {
          throw error;
        });
      } else {
        recorder.finishWithoutMessages.mockRejectedValue(error);
      }
      const result = notify(start);
      await vi.advanceTimersByTimeAsync(lifecycle.deadlineMs);
      await expect(result).resolves.toEqual({ status: "unrecorded" });

      work.resolve({ kind: "recorded", runId: "private-run" });
      await vi.advanceTimersByTimeAsync(0);
      expect(recorder.finishWithoutMessages).toHaveBeenCalledExactlyOnceWith(
        key,
        "record_failed",
      );
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "AGENT_RUN_NOTIFY_LATE_START_CLOSE_FAILED",
      );
    },
  );
});
