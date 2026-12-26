import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_RUN_STOP_WORDS,
  type AgentRunStopWord,
} from "../shared/agentRunStopReason.js";
import type { AgentRunApprovalCloseReason } from "./agentRunApprovalWaits.js";
import {
  notifyAgentRun,
  recordAgentRunCheckpoint,
  type AgentRunLifecycle,
} from "./agentRunLifecycleRoute.js";
import type { OpenResumeApproval } from "./agentRunRecorderPort.js";
import {
  closeRegistered,
  isMastraRunRegistered,
  isMastraRunSaving,
  registerMastraRun,
  watchReturnedMastraRun,
} from "./mastraRunRegistry.js";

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
  userMessage: "作者の本文",
  w0: {
    userCreatedAt: "2026-12-03T03:00:00.000Z",
    assistantCreatedAt: "2026-12-03T03:00:00.001Z",
    turn: {
      activeSceneId: null,
      effectiveSceneId: "scene",
      mentionedSceneIds: [],
      mentionedCodexIds: [],
      commandInstruction: null,
    },
    limits: { tokenBudget: 19_200, maxToolCalls: 12, maxUserQuestions: 8 },
  },
};
const finalizing = {
  ...scope,
  event: "finalizing",
  assistantMessageId: "assistant",
  word: "author_stop",
};
const finalized = { ...scope, event: "finalized" };
const closed = { ...scope, event: "closed", word: "provider_error" };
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

it("agent_run_checkpoint は記録器の unrecorded を返す", async () => {
  const { lifecycle, getContext, profile } = fixture();
  const recordCheckpointCut = vi.fn(async () => "unrecorded" as const);
  const cut = { kind: "injection", items: [], unrecorded: false };
  await expect(
    recordAgentRunCheckpoint(
      { ...scope, cut },
      () => ({
        ...lifecycle,
        recorder: {
          ...lifecycle.recorder,
          beginSwitch: vi.fn(),
          recoverWorkspace: vi.fn(),
          recordCheckpointCut,
        },
      }),
      getContext,
      profile,
    ),
  ).resolves.toEqual({ status: "unrecorded" });
  expect(recordCheckpointCut).toHaveBeenCalledExactlyOnceWith(projectKey, cut);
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
    { ...start, initialCheckpoint: {} },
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

  it("main が確認した送信元と接続先で legacy Run を開始する", async () => {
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
      userMessage: start.userMessage,
      w0: start.w0,
      assistantMessageId: start.assistantMessageId,
      ...binding,
    });
    expect(recorder.finishWithoutMessages).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "not_recording" },
    { kind: "unrecorded", cause: "conversation_busy" },
  ] as const)(
    "記録開始の結果は理由を含めず $kind だけを返す",
    async (result) => {
      const { notify, recorder } = fixture();
      recorder.start.mockResolvedValue(result);
      await expect(notify(start)).resolves.toEqual({ status: result.kind });
    },
  );

  it.each(["w0", "userMessage"] as const)(
    "%s が無い開始通知は binding を解決せず unrecorded を返す",
    async (field) => {
      const { notify, lifecycle, recorder } = fixture();
      const request: Partial<typeof start> = { ...start };
      delete request[field];
      await expect(notify(request)).resolves.toEqual({ status: "unrecorded" });
      expect(lifecycle.resolveStartBinding).not.toHaveBeenCalled();
      expect(recorder.start).not.toHaveBeenCalled();
      expect(recorder.finishWithoutMessages).not.toHaveBeenCalled();
    },
  );

  it("start の本文と同じ回の入力を recorder に渡し、応答とログには含めない", async () => {
    const { notify, recorder } = fixture();
    const userMessage = "作者本文の固有マーカー d9f774";
    const w0 = {
      ...start.w0,
      turn: {
        ...start.w0.turn,
        commandInstruction: "指示の固有マーカー a2b006",
      },
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(notify({ ...start, userMessage, w0 })).resolves.toEqual({
      status: "recorded",
    });
    expect(recorder.start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userMessage, w0 }),
    );
    expect(warn).not.toHaveBeenCalled();
  });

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

  it("ACK は開始・終了通知の 5 秒を超えても checkpoint の保存を待つ", async () => {
    vi.useFakeTimers();
    const { lifecycle, recorder, getContext, profile } = fixture();
    const work = deferred<boolean>();
    const acknowledgeResume = vi.fn(() => work.promise);
    const settled = vi.fn();
    const result = notifyAgentRun(
      { ...scope, event: "resume_ack" },
      {
        ...lifecycle,
        deadlineMs: undefined,
        recorder: { ...recorder, acknowledgeResume },
      },
      getContext,
      profile,
    ).then(settled);
    try {
      await vi.advanceTimersByTimeAsync(5_001);
      expect(acknowledgeResume).toHaveBeenCalledExactlyOnceWith(
        projectKey,
        true,
        undefined,
      );
      expect(settled).not.toHaveBeenCalled();
    } finally {
      work.resolve(true);
      await result;
    }
    expect(settled).toHaveBeenCalledExactlyOnceWith({ status: "recorded" });
  });

  it("ACK は段 8 に claim と送信元の世代確認を渡す", async () => {
    const { lifecycle, recorder, context, profile } = fixture();
    const sender = { ...context.sender, on: vi.fn(), removeListener: vi.fn() };
    const callerIdentity = { senderId: sender.id, workspaceId: "/workspace" };
    const senderIsCurrent = vi.fn(() => true);
    const watchSender = vi.fn(() => senderIsCurrent);
    const approvalResume = vi
      .fn<NonNullable<AgentRunLifecycle["approvalResume"]>>()
      .mockResolvedValue({ kind: "opened", expiresAt: "2026-12-09T00:00:00Z" });
    const claim = {
      runId: "claimed-run",
      interaction: {
        interactionId: "interaction",
        version: 2,
        executionId: "execution",
        toolCallId: "tool-call",
        toolName: "write",
        argsDigest: "digest",
        targetBasis: null,
      },
      ledgerEntry: {
        executionId: "execution",
        toolCallId: "tool-call",
        name: "write",
        canonicalArgs: {},
        argsDigest: "digest",
        chatMessageId: "assistant",
        mainOwnedProvenanceId: "",
        model: "model",
        capabilityState: "awaiting_approval",
        executionState: "pending",
      },
    } satisfies Parameters<OpenResumeApproval>[0];
    const acknowledgeResume = vi.fn<
      NonNullable<AgentRunLifecycle["recorder"]["acknowledgeResume"]>
    >(
      async (_key, _providerAllowed, openApproval) =>
        (await openApproval?.(claim))?.kind === "opened",
    );

    await expect(
      notifyAgentRun(
        { ...scope, event: "resume_ack" },
        {
          ...lifecycle,
          watchSender,
          approvalResume,
          recorder: { ...recorder, acknowledgeResume },
        },
        () => ({
          sender,
          win: { ...context.win, webContents: sender },
          callerIdentity,
        }),
        profile,
      ),
    ).resolves.toEqual({ status: "recorded" });
    expect(watchSender).toHaveBeenCalledExactlyOnceWith(sender);
    expect(acknowledgeResume).toHaveBeenCalledExactlyOnceWith(
      { ...projectKey, routeDeadlineAt: expect.any(Number) },
      true,
      expect.any(Function),
    );
    expect(approvalResume).toHaveBeenCalledExactlyOnceWith({
      ...claim,
      sender,
      senderIsCurrent,
      callerIdentity,
      projectId: scope.projectId,
      operationId: scope.operationId,
    });
  });

  it("ACK の返事は画面が諦める 10 秒より前の 8 秒で打ち切る", async () => {
    vi.useFakeTimers();
    const { lifecycle, recorder, getContext, profile } = fixture();
    const work = deferred<boolean>();
    const acknowledgeResume = vi.fn(() => work.promise);
    const settled = vi.fn();
    const result = notifyAgentRun(
      { ...scope, event: "resume_ack" },
      {
        ...lifecycle,
        deadlineMs: undefined,
        recorder: { ...recorder, acknowledgeResume },
      },
      getContext,
      profile,
    ).then(settled);
    try {
      await vi.advanceTimersByTimeAsync(7_999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2);
      await result;
      expect(settled).toHaveBeenCalledExactlyOnceWith({
        status: "unrecorded",
      });
    } finally {
      work.resolve(true);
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
    { kind: "unrecorded", cause: "other" },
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

  it("再通知の期限が先に切れても、期限内の開始と別の操作の開始は記録する", async () => {
    vi.useFakeTimers();
    const { notify, recorder, lifecycle } = fixture();
    const work = deferred<{ kind: "recorded"; runId: string }>();
    recorder.start.mockReturnValueOnce(work.promise);
    lifecycle.deadlineMs = 50;
    const starting = notify(start);
    await vi.advanceTimersByTimeAsync(0);
    expect(recorder.start).toHaveBeenCalledOnce();

    lifecycle.deadlineMs = 25;
    const replay = notify(start);
    await vi.advanceTimersByTimeAsync(lifecycle.deadlineMs);
    await expect(replay).resolves.toEqual({ status: "unrecorded" });
    await expect(notify({ ...start, operationId: "other" })).resolves.toEqual({
      status: "recorded",
    });

    work.resolve({ kind: "recorded", runId: "private-run" });
    await expect(starting).resolves.toEqual({ status: "recorded" });
    expect(recorder.start).toHaveBeenCalledTimes(2);
    expect(recorder.finishWithoutMessages).not.toHaveBeenCalled();
  });

  it("期限切れの開始が残る間の再通知は、何度でも結果を共有せず unrecorded を返す", async () => {
    vi.useFakeTimers();
    const { notify, recorder, lifecycle } = fixture();
    const work = deferred<{ kind: "recorded"; runId: string }>();
    recorder.start.mockReturnValueOnce(work.promise);
    lifecycle.deadlineMs = 25;
    const starting = notify(start);
    await vi.advanceTimersByTimeAsync(lifecycle.deadlineMs);
    await expect(starting).resolves.toEqual({ status: "unrecorded" });

    // 2 回目以降の再通知も、先行の開始が残る限り recorder に触れない。
    await expect(notify(start)).resolves.toEqual({ status: "unrecorded" });
    await expect(notify(start)).resolves.toEqual({ status: "unrecorded" });
    expect(recorder.start).toHaveBeenCalledOnce();
    expect(recorder.finishWithoutMessages).not.toHaveBeenCalled();

    work.resolve({ kind: "recorded", runId: "private-run" });
    await vi.advanceTimersByTimeAsync(0);
    expect(recorder.finishWithoutMessages).toHaveBeenCalledOnce();
    // 遅延 close の後の再通知は recorder の判定（終端した Run は unrecorded）に任せる。
    recorder.start.mockResolvedValueOnce({
      kind: "unrecorded",
      cause: "other",
    });
    await expect(notify(start)).resolves.toEqual({ status: "unrecorded" });
    expect(recorder.start).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["closed", closed, "finishWithoutMessages"],
    ["finalizing", finalizing, "beginFinalizing"],
  ] as const)(
    "waits for start before processing %s",
    async (_event, request, method) => {
      vi.useFakeTimers();
      const { notify, recorder } = fixture();
      const pending = deferred<void>();
      let started = false;
      recorder.start.mockImplementation(async () => {
        await pending.promise;
        started = true;
        return { kind: "recorded", runId: "private-run" };
      });
      const transition = recorder[method];
      const state = {
        runId: "private-run",
        version: 1,
        status: method === "finishWithoutMessages" ? "cancelled" : "finalizing",
      } as const;
      transition.mockImplementation(async () => (started ? state : undefined));

      const starting = notify(start);
      await vi.advanceTimersByTimeAsync(0);
      expect(recorder.start).toHaveBeenCalledOnce();
      const ending = notify(request);
      await vi.advanceTimersByTimeAsync(0);
      const callsBeforeStart = transition.mock.calls.length;
      pending.resolve(undefined);

      await expect(starting).resolves.toEqual({ status: "recorded" });
      await expect(ending).resolves.toEqual({ status: "recorded" });
      expect(callsBeforeStart).toBe(0);
      expect(transition).toHaveBeenCalledOnce();
    },
  );

  it.each(["operation", "sender"] as const)(
    "does not block a different %s",
    async (different) => {
      vi.useFakeTimers();
      const { notify, recorder, context, getContext } = fixture();
      const pending = deferred<{ kind: "unrecorded"; cause: "other" }>();
      recorder.start.mockReturnValue(pending.promise);
      const starting = notify(start);
      await vi.advanceTimersByTimeAsync(0);
      if (different === "sender") {
        const sender = { ...context.sender, id: key.senderId + 1 };
        getContext.mockReturnValueOnce({
          sender,
          win: { ...context.win, webContents: sender },
          callerIdentity: { senderId: sender.id },
        });
      }
      const settled = vi.fn();
      const ending = notify(
        different === "operation"
          ? { ...closed, operationId: "other" }
          : closed,
      ).then(settled);
      await vi.advanceTimersByTimeAsync(0);
      const earlyResult = settled.mock.calls.slice();
      pending.resolve({ kind: "unrecorded", cause: "other" });
      await Promise.all([starting, ending]);
      expect(earlyResult).toEqual([[{ status: "recorded" }]]);
    },
  );

  it("includes the queue wait in the deadline and releases the next notification after the previous deadline", async () => {
    vi.useFakeTimers();
    const { notify, recorder, lifecycle } = fixture();
    const pending = deferred<{ kind: "unrecorded"; cause: "other" }>();
    recorder.start.mockReturnValue(pending.promise);
    lifecycle.deadlineMs = 50;
    const starting = notify(start);
    lifecycle.deadlineMs = 25;
    const ending = notify(closed);
    await vi.advanceTimersByTimeAsync(25);
    await expect(ending).resolves.toEqual({ status: "unrecorded" });
    expect(recorder.finishWithoutMessages).not.toHaveBeenCalled();

    lifecycle.deadlineMs = 50;
    const next = notify(finalizing);
    await vi.advanceTimersByTimeAsync(0);
    expect(recorder.beginFinalizing).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25);
    await expect(starting).resolves.toEqual({ status: "unrecorded" });
    await expect(next).resolves.toEqual({ status: "recorded" });
    pending.resolve({ kind: "unrecorded", cause: "other" });
    await vi.advanceTimersByTimeAsync(0);
    expect(recorder.finishWithoutMessages).not.toHaveBeenCalled();
  });

  it("removes the queue after the last notification settles", async () => {
    vi.useFakeTimers();
    const { notify, recorder } = fixture();
    const deleteEntry = vi.spyOn(Map.prototype, "delete");
    const pending = deferred<undefined>();
    recorder.finishFinalizing.mockReturnValue(pending.promise);
    const first = notify(finalized);
    const last = notify(closed);
    const queueKey = JSON.stringify([key.senderId, key.operationId]);
    await vi.advanceTimersByTimeAsync(0);
    expect(deleteEntry).not.toHaveBeenCalledWith(queueKey);
    pending.resolve(undefined);
    await Promise.all([first, last]);
    await vi.advanceTimersByTimeAsync(0);
    // Map の delete は試験の実行環境などの無関係な呼び出しも数えるので、この鍵の分だけを見る。
    expect(
      deleteEntry.mock.calls.filter(([entry]) => entry === queueKey),
    ).toHaveLength(1);
  });

  it.each(["workspace", "caller"] as const)(
    "rechecks the %s after waiting for a prior notification",
    async (changed) => {
      vi.useFakeTimers();
      const { notify, recorder, lifecycle, context } = fixture();
      const pending = deferred<undefined>();
      recorder.finishFinalizing.mockReturnValue(pending.promise);
      const first = notify(finalized);
      const last = notify(closed);
      await vi.advanceTimersByTimeAsync(0);
      if (changed === "workspace") {
        lifecycle.workspaceMatches.mockReturnValue(false);
      } else {
        context.sender.isDestroyed.mockReturnValue(true);
      }
      pending.resolve(undefined);
      await first;
      await expect(last).resolves.toEqual({
        status: changed === "workspace" ? "unrecorded" : "refused",
      });
      expect(recorder.finishWithoutMessages).not.toHaveBeenCalled();
    },
  );

  it("records late terminal events so the run is released after the deadline", async () => {
    vi.useFakeTimers();
    const { notify, recorder, lifecycle } = fixture();
    const pending = deferred<{
      runId: string;
      version: number;
      status: "cancelled";
    }>();
    recorder.finishWithoutMessages.mockReturnValueOnce(pending.promise);
    const closing = notify(closed);
    await vi.advanceTimersByTimeAsync(lifecycle.deadlineMs);
    await expect(closing).resolves.toEqual({ status: "unrecorded" });
    pending.resolve({ runId: "private-run", version: 1, status: "cancelled" });
    await vi.advanceTimersByTimeAsync(0);
    await expect(notify(closed)).resolves.toEqual({ status: "recorded" });
    expect(recorder.finishWithoutMessages).toHaveBeenCalledOnce();
  });

  it.each([
    ["finalizing", finalizing, "beginFinalizing"],
    ["finalized", finalized, "finishFinalizing"],
    ["closed", closed, "finishWithoutMessages"],
  ] as const)(
    "replays a recorded %s without the recorder",
    async (_event, request, method) => {
      const { notify, recorder } = fixture();
      const first = notify(request);
      const duplicate = notify(request);
      await expect(first).resolves.toEqual({ status: "recorded" });
      await expect(duplicate).resolves.toEqual({ status: "recorded" });
      expect(recorder[method]).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [finalized, "finishFinalizing"],
    [closed, "finishWithoutMessages"],
  ] as const)(
    "%j の記録が確定した時だけ監視と登録を外す",
    async (request, method) => {
      const { notify, recorder } = fixture();
      const sender = new EventEmitter();
      const gone = vi.fn();
      registerMastraRun(key);
      watchReturnedMastraRun(
        { ...projectKey, chatSessionId: start.chatSessionId },
        { sender, win: null },
        gone,
      );
      await expect(notify(finalizing)).resolves.toEqual({ status: "recorded" });
      recorder[method].mockResolvedValueOnce(undefined);
      await expect(notify(request)).resolves.toEqual({ status: "unrecorded" });
      expect(isMastraRunRegistered(key)).toBe(true);
      expect(sender.listenerCount("destroyed")).toBe(1);
      await expect(notify(request)).resolves.toEqual({ status: "recorded" });
      expect(isMastraRunRegistered(key)).toBe(false);
      expect(sender.eventNames()).toEqual([]);
      sender.emit("destroyed");
      expect(gone).not.toHaveBeenCalled();
    },
  );

  it.each([finalized, { ...closed, word: "abandoned" }])(
    "読取専用の保存は元の窓の完了・放棄でだけ外し、永続 Run には触れない: %j",
    async (request) => {
      const { notify, recorder, context, profile } = fixture();
      const sender = new EventEmitter();
      const gone = vi.fn();
      watchReturnedMastraRun(
        { ...projectKey, chatSessionId: start.chatSessionId },
        { sender, win: null },
        gone,
        false,
        {
          identity: context.callerIdentity,
          profile,
          assistantMessageId: "assistant",
        },
      );
      try {
        expect(isMastraRunRegistered(key)).toBe(false);
        expect(isMastraRunSaving(key)).toBe(true);
        const rejected = { status: "unrecorded" };
        await expect(notify(finalized)).resolves.toEqual(rejected);
        await expect(
          notify({ ...finalizing, assistantMessageId: "other" }),
        ).resolves.toEqual(rejected);
        await expect(
          notify({ ...closed, projectId: "other" }),
        ).resolves.toEqual(rejected);
        const identity = context.callerIdentity;
        context.callerIdentity = { ...identity };
        await expect(notify(closed)).resolves.toEqual(rejected);
        context.callerIdentity = identity;
        if (request.event === "finalized")
          await expect(notify(finalizing)).resolves.toEqual({
            status: "recorded",
          });
        expect(isMastraRunSaving(key)).toBe(true);
        await expect(notify(request)).resolves.toEqual({ status: "recorded" });
        await expect(notify(request)).resolves.toEqual({ status: "recorded" });
        expect(isMastraRunSaving(key)).toBe(false);
        expect(sender.eventNames()).toEqual([]);
        expect(gone).not.toHaveBeenCalled();
        for (const method of Object.values(recorder))
          expect(method).not.toHaveBeenCalled();
      } finally {
        sender.emit("destroyed");
      }
    },
  );

  it.each([true, false])(
    "登録中の Mastra だけ応答 ID ごとに finalizing を照合する（登録: %s）",
    async (registered) => {
      const { notify, recorder } = fixture();
      if (registered) registerMastraRun(key);
      try {
        const recorded = { status: "recorded" };
        await expect(notify(finalizing)).resolves.toEqual(recorded);
        await expect(notify(finalizing)).resolves.toEqual(recorded);
        expect(recorder.beginFinalizing).toHaveBeenCalledOnce();

        recorder.beginFinalizing.mockResolvedValueOnce(undefined);
        const other = {
          ...finalizing,
          assistantMessageId: "another-assistant",
        };
        await expect(notify(other)).resolves.toEqual({
          status: registered ? "unrecorded" : "recorded",
        });
        expect(recorder.beginFinalizing).toHaveBeenCalledTimes(
          registered ? 2 : 1,
        );
        if (registered) {
          expect(recorder.beginFinalizing).toHaveBeenLastCalledWith(
            projectKey,
            "user_stop",
            other.assistantMessageId,
          );
        }
      } finally {
        if (registered)
          await closeRegistered(key, () =>
            recorder.finishFinalizing(projectKey),
          );
      }
    },
  );

  it("keeps recorded events independent by sender, operation, and event", async () => {
    const { notify, recorder, context, getContext } = fixture();
    await expect(notify(closed)).resolves.toEqual({ status: "recorded" });
    recorder.finishFinalizing.mockResolvedValue(undefined);
    await expect(notify(finalized)).resolves.toEqual({ status: "unrecorded" });
    expect(recorder.finishFinalizing).toHaveBeenCalledOnce();

    const sender = { ...context.sender, id: key.senderId + 1 };
    getContext.mockReturnValueOnce({
      sender,
      win: { ...context.win, webContents: sender },
      callerIdentity: { senderId: sender.id },
    });
    await expect(notify(closed)).resolves.toEqual({ status: "recorded" });
    await expect(notify({ ...closed, operationId: "other" })).resolves.toEqual({
      status: "recorded",
    });
    expect(recorder.finishWithoutMessages).toHaveBeenCalledTimes(3);
  });

  it("checks the project, workspace, and caller before replaying a recorded event", async () => {
    const { notify, recorder, lifecycle, context, getContext } = fixture();
    await expect(notify(closed)).resolves.toEqual({ status: "recorded" });
    recorder.finishWithoutMessages.mockResolvedValue(undefined);
    await expect(notify({ ...closed, projectId: "other" })).resolves.toEqual({
      status: "unrecorded",
    });
    lifecycle.workspaceMatches.mockImplementation((path) => path === "/other");
    await expect(
      notify({ ...closed, expectedWorkspacePath: "/other" }),
    ).resolves.toEqual({ status: "unrecorded" });
    lifecycle.workspaceMatches.mockReturnValue(true);
    getContext.mockReturnValueOnce({
      ...context,
      callerIdentity: { senderId: key.senderId },
    });
    await expect(notify(closed)).resolves.toEqual({ status: "unrecorded" });
    expect(recorder.finishWithoutMessages).toHaveBeenCalledTimes(4);
  });

  it("evicts the oldest recorded event at capacity", async () => {
    const { notify, recorder } = fixture();
    const at = (index: number) => ({ ...closed, operationId: `op-${index}` });
    for (let index = 0; index < 256; index += 1) {
      await expect(notify(at(index))).resolves.toEqual({ status: "recorded" });
    }
    await expect(notify(at(0))).resolves.toEqual({ status: "recorded" });
    expect(recorder.finishWithoutMessages).toHaveBeenCalledTimes(256);

    await expect(notify(at(256))).resolves.toEqual({ status: "recorded" });
    await expect(notify(at(1))).resolves.toEqual({ status: "recorded" });
    expect(recorder.finishWithoutMessages).toHaveBeenCalledTimes(257);
    recorder.finishWithoutMessages.mockResolvedValue(undefined);
    await expect(notify(at(0))).resolves.toEqual({ status: "unrecorded" });
    expect(recorder.finishWithoutMessages).toHaveBeenCalledTimes(258);
  });

  it("calls the recorder again for an unrecorded event and a duplicate start", async () => {
    const { notify, recorder } = fixture();
    recorder.beginFinalizing.mockResolvedValueOnce(undefined);
    await expect(notify(start)).resolves.toEqual({ status: "recorded" });
    await expect(notify(start)).resolves.toEqual({ status: "recorded" });
    await expect(notify(finalizing)).resolves.toEqual({ status: "unrecorded" });
    await expect(notify(finalizing)).resolves.toEqual({ status: "recorded" });
    expect(recorder.start).toHaveBeenCalledTimes(2);
    expect(recorder.beginFinalizing).toHaveBeenCalledTimes(2);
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

describe("通知で承認の待ちを解く", () => {
  // 理由は、その語で承認の行がどうなるかに合わせる。語が増えるとここが型で落ちる。
  const reasons: Record<AgentRunStopWord, AgentRunApprovalCloseReason> = {
    completed: "finished",
    limit_calls: "finished",
    limit_questions: "finished",
    limit_tokens: "finished",
    output_truncated: "finished",
    context_window_exceeded: "finished",
    provider_error: "finished",
    record_failed: "finished",
    timeout: "finished",
    author_stop: "stopped",
    project_switch: "interrupted",
    workspace_switch: "interrupted",
    window_close: "interrupted",
    abandoned: "interrupted",
  };
  const runKey = {
    senderId: 7,
    operationId: "operation",
    projectId: "project",
  };

  function approvalFixture() {
    const built = fixture();
    const close = vi.fn();
    const lifecycle = { ...built.lifecycle, approvalRuns: { close } };
    return {
      ...built,
      lifecycle,
      close,
      notify: (request: unknown) =>
        notifyAgentRun(request, lifecycle, built.getContext, built.profile),
    };
  }

  it.each(AGENT_RUN_STOP_WORDS)("closed の %s", async (word) => {
    const { notify, close } = approvalFixture();
    await notify({ ...closed, word });
    expect(close).toHaveBeenCalledExactlyOnceWith(runKey, reasons[word]);
  });

  // finalizing は会話の行を保存する語だけを受ける。ほかは形の誤りで、解かない。
  const finalizingWords: readonly AgentRunStopWord[] = [
    "completed",
    "limit_calls",
    "limit_questions",
    "limit_tokens",
    "output_truncated",
    "author_stop",
  ];

  it.each(AGENT_RUN_STOP_WORDS)("finalizing の %s", async (word) => {
    const { notify, close } = approvalFixture();
    const result = await notify({ ...finalizing, word });
    if (!finalizingWords.includes(word)) {
      expect(result).toEqual({ status: "invalid" });
      expect(close).not.toHaveBeenCalled();
      return;
    }
    expect(result).toEqual({ status: "recorded" });
    expect(close).toHaveBeenCalledExactlyOnceWith(runKey, reasons[word]);
  });

  it("記録の状態を変える前に解く", async () => {
    const { notify, close, recorder } = approvalFixture();
    await notify(finalizing);
    await notify(closed);
    expect(close.mock.invocationCallOrder[0]).toBeLessThan(
      recorder.beginFinalizing.mock.invocationCallOrder[0]!,
    );
    expect(close.mock.invocationCallOrder[1]).toBeLessThan(
      recorder.finishWithoutMessages.mock.invocationCallOrder[0]!,
    );
  });

  it("列の先行が返らなくても、待ちはすぐ解く", async () => {
    vi.useFakeTimers();
    const { notify, close, lifecycle, recorder } = approvalFixture();
    lifecycle.resolveStartBinding.mockReturnValue(new Promise(() => {}));
    const started = notify(start);
    const stopped = notify(finalizing);
    expect(close).toHaveBeenCalledExactlyOnceWith(runKey, "stopped");
    expect(recorder.beginFinalizing).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(lifecycle.deadlineMs);
    await expect(started).resolves.toEqual({ status: "unrecorded" });
    await expect(stopped).resolves.toEqual({ status: "unrecorded" });
  });

  it("start・finalized と、受け付けない要求では解かない", async () => {
    const { notify, close, context, profile } = approvalFixture();
    await notify(start);
    await notify(finalized);
    await notify({ ...closed, expectedWorkspacePath: "/other" });
    await notify({ ...closed, word: "unknown-word" });
    profile.assertInvoke.mockImplementation(() => {
      throw new Error("refused");
    });
    await expect(notify(closed)).resolves.toEqual({ status: "refused" });
    context.sender.isDestroyed.mockReturnValue(true);
    await expect(notify(closed)).resolves.toEqual({ status: "refused" });
    expect(close).not.toHaveBeenCalled();
  });

  it("口が投げても、記録は続ける", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { notify, close, recorder } = approvalFixture();
    close.mockImplementation(() => {
      throw new Error("private");
    });
    await expect(notify(finalizing)).resolves.toEqual({ status: "recorded" });
    expect(recorder.beginFinalizing).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      "AGENT_RUN_APPROVAL_RELEASE_FAILED",
    );
  });
});
