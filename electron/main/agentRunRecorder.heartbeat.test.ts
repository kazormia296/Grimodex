import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { notifyAgentRun } from "./agentRunLifecycleRoute.js";
import { createAgentRunRecorder } from "./agentRunRecorder.js";
import type {
  AgentRunLedgerEntry,
  AgentRunState,
} from "./agentRunRecorderPort.js";

vi.mock("electron", () => ({ dialog: {} }));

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
const checkpointTurn = {
  ...turn,
  userMessage: "作者本文の固有マーカー d9f774",
  w0: {
    userCreatedAt: "2026-12-03T03:00:00.000Z",
    assistantCreatedAt: "2026-12-03T03:00:00.001Z",
    turn: {
      activeSceneId: null,
      effectiveSceneId: "scene",
      mentionedSceneIds: [],
      mentionedCodexIds: [],
      commandInstruction: "指示の固有マーカー a2b006",
    },
    limits: { tokenBudget: 19_200, maxToolCalls: 12, maxUserQuestions: 8 },
  },
};
const otherTurn = { ...turn, operationId: "other", chatSessionId: "other" };
const entry = {
  toolCallId: "call",
  name: "read",
  canonicalArgs: {},
  argsDigest: "digest",
  executionId: "execution",
  chatMessageId: turn.assistantMessageId,
  mainOwnedProvenanceId: "",
  model: turn.modelId,
  capabilityState: "not_issued",
  executionState: "pending",
} as const satisfies AgentRunLedgerEntry;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture({
  enabled = true,
  withTouch = true,
  heartbeatIntervalMs,
}: {
  enabled?: boolean;
  withTouch?: boolean;
  heartbeatIntervalMs?: number;
} = {}) {
  type Payload = { runId: string; version?: number; expectedVersion?: number };
  const wire = (op: (payload: Payload) => unknown) =>
    vi.fn(async (payload: unknown) => JSON.stringify(op(payload as Payload)));
  const state = (status: AgentRunState["status"], increment = 1) =>
    wire(({ runId, version, expectedVersion }) => ({
      runId,
      version: (version ?? expectedVersion ?? 0) + increment,
      status,
    }));
  const unexpected = () =>
    wire(() => {
      throw new Error("試験で想定していない Native 呼び出し");
    });
  const touch = vi.fn<(payload: unknown) => Promise<string>>(
    async () => "null",
  );
  const backend = {
    agentRunStart: state("running", 0),
    agentRunStartSuperseding: unexpected(),
    agentRunGetStatus: unexpected(),
    agentRunAppendToolCalls: wire(() => null),
    agentRunAddAuditExecutionId: unexpected(),
    agentRunMarkNotResumable: unexpected(),
    agentRunBeginFinalizing: state("finalizing"),
    agentRunFinishFinalizing: state("completed"),
    agentRunFinishWithoutMessages: state("cancelled"),
    agentRunInterrupt: state("interrupted"),
    agentRunRecoverFinalizing: unexpected(),
    agentRunListFinalizing: wire(() => []),
    agentRunRecover: wire(() => []),
    agentRunListOwned: wire(() => []),
    agentRunOpenApproval: wire(({ runId, expectedVersion = 0 }) => ({
      runId,
      version: expectedVersion + 1,
      status: "waiting_approval",
      interactionVersion: 0,
    })),
    agentRunDecideApproval: unexpected(),
    agentRunInvalidateApproval: unexpected(),
    agentRunGetPendingApproval: unexpected(),
    agentRunUpdateToolCall: unexpected(),
    ...(withTouch ? { agentRunTouchActivity: touch } : {}),
  };
  let count = 0;
  const isEnabled = vi.fn(() => enabled);
  const warn = vi.fn();
  const recorder = createAgentRunRecorder({
    backend,
    isEnabled,
    toolInputDigest: () => entry.argsDigest,
    newRunId: () => `run-${++count}`,
    logger: { warn },
    heartbeatIntervalMs,
  });
  return { recorder, backend, touch, warn, isEnabled };
}

const tick = () => vi.advanceTimersByTimeAsync(30_000);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("最初の周期より前に質問待ち・承認待ちへ移った Run を 30 秒ごとに更新する", async () => {
  const { recorder, touch } = fixture();
  expect(await recorder.start(turn)).toEqual({
    kind: "recorded",
    runId: "run-1",
  });
  await recorder.appendToolCalls("run-1", [entry]);
  const run = recorder.resolveRun({ ...turn, executionId: entry.executionId });
  if (run.kind !== "recorded") throw new Error("Run が記録されていない");
  await run.transact(async (version) => ({
    runId: run.runId,
    version: version + 1,
    status: "waiting_user",
  }));
  await recorder.start(otherTurn);
  expect(
    await recorder.openApproval({
      runId: "run-2",
      expectedVersion: 0,
      interactionId: "approval",
      executionId: "other-execution",
      toolCallId: "write",
      toolName: "write",
      argsDigest: "digest",
      request: "承認待ち",
      targetBasis: null,
    }),
  ).toMatchObject({ status: "waiting_approval" });
  await vi.advanceTimersByTimeAsync(29_999);
  expect(touch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  const expectedTouches = [[{ runId: "run-1" }], [{ runId: "run-2" }]];
  expect(touch.mock.calls).toEqual(expectedTouches);
  await tick();
  expect(touch.mock.calls.slice(2)).toEqual(expectedTouches);
});

it("終了処理開始の Native 応答を待つ間も確定した後も Run を更新しない", async () => {
  const { recorder, backend, touch } = fixture();
  const pending = deferred<string>();
  backend.agentRunBeginFinalizing.mockImplementationOnce(() => pending.promise);
  await recorder.start(turn);
  const finalizing = recorder.beginFinalizing(
    turn,
    "completed",
    turn.assistantMessageId,
  );

  await tick();
  expect(backend.agentRunBeginFinalizing).toHaveBeenCalledTimes(1);
  expect(touch).not.toHaveBeenCalled();

  pending.resolve(
    JSON.stringify({ runId: "run-1", status: "finalizing", version: 1 }),
  );
  expect(await finalizing).toMatchObject({ status: "finalizing" });
  await tick();
  expect(touch).not.toHaveBeenCalled();
});

it("唯一の Run が承認待ちへ遷移する間は更新を止め、確定後の周期から更新する", async () => {
  const { recorder, backend, touch } = fixture();
  const pending = deferred<string>();
  backend.agentRunOpenApproval.mockImplementationOnce(() => pending.promise);
  await recorder.start(turn);
  const approval = recorder.openApproval({
    runId: "run-1",
    expectedVersion: 0,
    interactionId: "approval",
    executionId: "execution",
    toolCallId: "write",
    toolName: "write",
    argsDigest: "digest",
    request: "承認待ち",
    targetBasis: null,
  });

  await tick();
  expect(backend.agentRunOpenApproval).toHaveBeenCalledTimes(1);
  expect(touch).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);

  pending.resolve(
    JSON.stringify({
      runId: "run-1",
      status: "waiting_approval",
      version: 1,
      interactionVersion: 0,
    }),
  );
  expect(await approval).toMatchObject({ status: "waiting_approval" });
  await tick();
  expect(touch).toHaveBeenCalledExactlyOnceWith({ runId: "run-1" });
});

it("完了・中断した Run を除外し、対象がなくなるとタイマーを止める", async () => {
  const { recorder, touch } = fixture();
  await recorder.start(turn);
  await recorder.start(otherTurn);
  await recorder.beginFinalizing(turn, "completed", turn.assistantMessageId);
  expect(await recorder.finishFinalizing(turn)).toMatchObject({
    status: "completed",
  });

  await tick();
  expect(touch).toHaveBeenCalledExactlyOnceWith({ runId: "run-2" });
  expect(
    await recorder.interrupt(otherTurn, "workspace_switched"),
  ).toMatchObject({
    status: "interrupted",
  });
  await tick();
  expect(touch).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("同じ window の abandoned 通知で Run を中断し、heartbeat を止める", async () => {
  const { recorder, backend, touch } = fixture();
  const interrupt = vi.spyOn(recorder, "interrupt");
  const sender = { id: turn.senderId, isDestroyed: () => false };
  const win = { id: 1, isDestroyed: () => false, webContents: sender };
  const callerIdentity = { senderId: sender.id };
  const lifecycle = {
    recorder,
    workspaceMatches: (path: string) => path === "/workspace",
    resolveStartBinding: async () => ({
      providerId: turn.providerId,
      modelId: turn.modelId,
      endpointHash: turn.endpointHash,
    }),
  };
  const scope = {
    operationId: turn.operationId,
    projectId: turn.projectId,
    expectedWorkspacePath: "/workspace",
  };
  const notify = (event: object) =>
    notifyAgentRun(
      { ...scope, ...event },
      lifecycle,
      () => ({ sender, win, callerIdentity }),
      {
        isIssuedCallerIdentity: (value) => value === callerIdentity,
        assertInvoke: vi.fn(),
      },
    );
  await expect(
    notify({
      event: "start",
      chatSessionId: turn.chatSessionId,
      userMessageId: turn.userMessageId,
      assistantMessageId: turn.assistantMessageId,
      userMessage: checkpointTurn.userMessage,
      w0: checkpointTurn.w0,
    }),
  ).resolves.toEqual({ status: "recorded" });
  await tick();
  expect(touch).toHaveBeenCalledExactlyOnceWith({ runId: "run-1" });

  await expect(
    notify({
      event: "finalizing",
      word: "abandoned",
      assistantMessageId: turn.assistantMessageId,
    }),
  ).resolves.toEqual({ status: "invalid" });
  const closed = { event: "closed", word: "abandoned" };
  await expect(notify(closed)).resolves.toEqual({ status: "recorded" });
  await expect(notify(closed)).resolves.toEqual({ status: "recorded" });
  expect(interrupt).toHaveBeenCalledOnce();
  await expect(interrupt.mock.results[0]?.value).resolves.toMatchObject({
    status: "interrupted",
  });
  expect(backend.agentRunInterrupt).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ reason: "renderer_lost" }),
  );
  expect(backend.agentRunFinishWithoutMessages).not.toHaveBeenCalled();
  await tick();
  expect(touch).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("送信元喪失による中断の書き込みに失敗しても、その Run を以後更新しない", async () => {
  const { recorder, backend, touch } = fixture();
  await recorder.start(turn);
  await recorder.start({ ...otherTurn, senderId: turn.senderId + 1 });
  await tick();
  expect(touch.mock.calls).toEqual([
    [{ runId: "run-1" }],
    [{ runId: "run-2" }],
  ]);
  touch.mockClear();

  backend.agentRunInterrupt.mockRejectedValueOnce(
    new Error("一時的な書き込み失敗"),
  );
  expect(
    await recorder.interruptSender(turn.senderId, "renderer_lost"),
  ).toEqual(["run-1"]);
  expect(backend.agentRunInterrupt).toHaveBeenCalledTimes(1);
  await tick();
  await tick();
  expect(touch.mock.calls).toEqual([
    [{ runId: "run-2" }],
    [{ runId: "run-2" }],
  ]);
});

it("中断の前処理で状態を読めなかった Run の heartbeat は続く", async () => {
  const { recorder, backend, touch } = fixture();
  await recorder.start(turn);
  backend.agentRunBeginFinalizing.mockRejectedValueOnce(
    new Error("一時的な書込み失敗"),
  );
  await expect(
    recorder.beginFinalizing(turn, "completed", turn.assistantMessageId),
  ).rejects.toThrow("AGENT_RUN_RECORDER_FAILED");
  backend.agentRunGetStatus.mockRejectedValueOnce(new Error("読込み失敗"));
  expect(
    await recorder.interruptSender(turn.senderId, "renderer_lost"),
  ).toEqual(["run-1"]);
  expect(backend.agentRunGetStatus).toHaveBeenCalledOnce();
  expect(backend.agentRunInterrupt).not.toHaveBeenCalled();
  await tick();
  expect(touch).toHaveBeenCalledExactlyOnceWith({ runId: "run-1" });
});

it.each(["interruptAll", "interruptSender"] as const)(
  "%s で中断が確定した Run は以後更新しない",
  async (method) => {
    const { recorder, backend, touch } = fixture();
    await recorder.start(turn);
    await tick();
    expect(touch).toHaveBeenCalledExactlyOnceWith({ runId: "run-1" });

    const unsettled =
      method === "interruptAll"
        ? await recorder.interruptAll("app_shutdown")
        : await recorder.interruptSender(turn.senderId, "renderer_lost");
    expect(unsettled).toEqual([]);
    expect(backend.agentRunInterrupt).toHaveBeenCalledTimes(1);
    await tick();
    expect(touch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("ワークスペース回収後の周期では新しい Run だけを更新する", async () => {
  const { recorder, backend, touch } = fixture();
  await recorder.start(turn);
  await tick();
  expect(touch).toHaveBeenCalledExactlyOnceWith({ runId: "run-1" });
  recorder.forgetAll();

  backend.agentRunListOwned.mockResolvedValueOnce(
    JSON.stringify([
      {
        runId: "run-1",
        projectId: turn.projectId,
        chatSessionId: turn.chatSessionId,
        turnId: turn.operationId,
        version: 0,
        status: "running",
      },
    ]),
  );
  expect(
    await recorder.recoverWorkspace({ minActivityAgeSecs: 0 }),
  ).toMatchObject({
    kind: "done",
    ownLeftovers: [{ runId: "run-1", outcome: "interrupted" }],
  });
  await recorder.start(otherTurn);
  await tick();
  expect(touch.mock.calls.slice(1)).toEqual([[{ runId: "run-2" }]]);
});

it("切替開始時にタイマーを止めて更新完了を待ち、切替失敗後は新しい Run から更新する", async () => {
  const { recorder, backend, touch } = fixture();
  const pending = deferred<string>();
  touch.mockImplementationOnce(() => pending.promise);
  backend.agentRunInterrupt.mockRejectedValueOnce(
    new Error("AGENT_RUN_OWNER_MISMATCH"),
  );
  await recorder.start(turn);
  await tick();

  const switching = recorder.beginSwitch("workspace_switched");
  expect(vi.getTimerCount()).toBe(0);
  await tick();
  expect(backend.agentRunInterrupt).not.toHaveBeenCalled();
  expect(touch).toHaveBeenCalledTimes(1);

  pending.resolve("null");
  const lease = await switching;
  expect(lease.unsettled).toEqual(["run-1"]);
  await tick();
  expect(touch).toHaveBeenCalledTimes(1);
  await lease.resume(false);
  await tick();
  expect(touch).toHaveBeenCalledTimes(1);
  await recorder.start(otherTurn);
  await tick();
  expect(touch.mock.calls.slice(1)).toEqual([[{ runId: "run-2" }]]);

  recorder.forgetAll();
  expect(vi.getTimerCount()).toBe(0);
  await tick();
  expect(touch).toHaveBeenCalledTimes(2);
});

it("直接の切替中に開始済みの Run が登録されてもタイマーを再開しない", async () => {
  const { recorder, backend, touch } = fixture();
  const entered = deferred<void>();
  const pending = deferred<string>();
  backend.agentRunStart.mockImplementationOnce(() => {
    entered.resolve();
    return pending.promise;
  });
  const starting = recorder.start(turn);
  await entered.promise;
  const switching = recorder.interruptForSwitch("workspace_switched");
  pending.resolve(
    JSON.stringify({ runId: "run-1", status: "running", version: 0 }),
  );
  expect(await starting).toEqual({ kind: "recorded", runId: "run-1" });
  expect(await switching).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  await tick();
  expect(touch).not.toHaveBeenCalled();
});

it("記録フラグが閉じていると開始せず、稼働中に閉じると更新を止める", async () => {
  const { recorder, touch, isEnabled } = fixture({ enabled: false });
  expect(await recorder.start(turn)).toEqual({ kind: "not_recording" });
  expect(vi.getTimerCount()).toBe(0);
  await tick();
  expect(touch).not.toHaveBeenCalled();

  isEnabled.mockReturnValue(true);
  expect(await recorder.start(turn)).toMatchObject({ kind: "recorded" });
  isEnabled.mockReturnValue(false);
  await tick();
  expect(touch).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  { reason: "Native メソッドがない", withTouch: false },
  { reason: "周期が 0", heartbeatIntervalMs: 0 },
  { reason: "周期が負", heartbeatIntervalMs: -1 },
])("$reason ときも開始と終了は通常どおり進む", async (options) => {
  const { recorder, touch, warn } = fixture(options);
  expect(await recorder.start(turn)).toEqual({
    kind: "recorded",
    runId: "run-1",
  });
  expect(vi.getTimerCount()).toBe(0);
  await tick();
  expect(await recorder.finishWithoutMessages(turn, "user_stop")).toMatchObject(
    {
      status: "cancelled",
    },
  );
  expect(touch).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
});

it("Native の失敗を安全なコードに置き換えて同じ警告を一度だけ出す", async () => {
  const { recorder, touch, warn } = fixture();
  touch
    .mockRejectedValueOnce(new Error("非公開の本文 AGENT_RUN_OWNER_MISMATCH"))
    .mockRejectedValueOnce(new Error("別の非公開本文 AGENT_RUN_OWNER_MISMATCH"))
    .mockRejectedValueOnce(new Error("コードを含まない非公開の本文"));
  await recorder.start(turn);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(touch).toHaveBeenCalledTimes(3);
  expect(warn.mock.calls).toEqual([
    ["run-1 AGENT_RUN_OWNER_MISMATCH"],
    ["run-1 AGENT_RUN_RECORDER_FAILED"],
  ]);
});

it("更新は Run の操作キューに入らず、操作の順序と version を保つ", async () => {
  const { recorder, backend, touch } = fixture();
  await recorder.start(turn);
  await recorder.start(otherTurn);
  const appendEntered = deferred<void>();
  const appendPending = deferred<string>();
  backend.agentRunAppendToolCalls.mockImplementationOnce(() => {
    appendEntered.resolve();
    return appendPending.promise;
  });
  const touchPending = deferred<string>();
  touch.mockImplementationOnce(() => touchPending.promise);
  const first = recorder.appendToolCalls("run-1", [entry]);
  await appendEntered.promise;
  const nextEntry = { ...entry, toolCallId: "next" };
  const second = recorder.appendToolCalls("run-1", [nextEntry]);
  await tick();
  expect(touch.mock.calls).toEqual([
    [{ runId: "run-1" }],
    [{ runId: "run-2" }],
  ]);
  expect(backend.agentRunAppendToolCalls).toHaveBeenCalledExactlyOnceWith({
    runId: "run-1",
    entries: [entry],
  });

  appendPending.resolve("null");
  await Promise.all([first, second]);
  expect(backend.agentRunAppendToolCalls).toHaveBeenNthCalledWith(2, {
    runId: "run-1",
    entries: [nextEntry],
  });
  touchPending.resolve(
    JSON.stringify({ runId: "run-1", status: "running", version: 99 }),
  );
  await tick();
  await recorder.finishWithoutMessages(turn, "user_stop");
  await recorder.finishWithoutMessages(otherTurn, "user_stop");
  expect(backend.agentRunFinishWithoutMessages.mock.calls).toEqual([
    [{ runId: "run-1", expectedVersion: 0, target: "user_stop" }],
    [{ runId: "run-2", expectedVersion: 0, target: "user_stop" }],
  ]);
});

it.each(["Native の拒否", "トランザクションの例外", "workspace の切替"])(
  "%s では checkpoint 付きの開始を追跡せず、heartbeat と終了処理も呼ばない",
  async (failure) => {
    const { recorder, backend, touch, warn } = fixture();
    const details = JSON.stringify({
      content: checkpointTurn.userMessage,
      commandInstruction: checkpointTurn.w0.turn.commandInstruction,
    });
    const pending = deferred<string>();
    if (failure === "Native の拒否") {
      backend.agentRunStart.mockRejectedValueOnce(
        new Error(`AGENT_RUN_UNFINISHED_SESSION_EXISTS ${details}`),
      );
    } else if (failure === "トランザクションの例外") {
      backend.agentRunStart.mockImplementationOnce(() => {
        throw new Error(details);
      });
    } else {
      backend.agentRunStart.mockReturnValueOnce(pending.promise);
    }

    const starting = recorder.start(checkpointTurn);
    await vi.advanceTimersByTimeAsync(0);
    expect(backend.agentRunStart).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ initialCheckpoint: expect.any(Object) }),
    );
    if (failure === "workspace の切替") {
      recorder.forgetAll();
      pending.resolve(
        JSON.stringify({ runId: "run-1", status: "running", version: 0 }),
      );
    }
    expect(await starting).toEqual({
      kind: "unrecorded",
      cause: failure === "Native の拒否" ? "conversation_busy" : "other",
    });
    await tick();
    expect(touch).not.toHaveBeenCalled();
    expect(await recorder.interruptAll("app_shutdown")).toEqual([]);
    expect(backend.agentRunInterrupt).not.toHaveBeenCalled();
    expect(backend.agentRunFinishWithoutMessages).not.toHaveBeenCalled();
    const calls =
      failure === "Native の拒否"
        ? [["run-1 AGENT_RUN_UNFINISHED_SESSION_EXISTS"]]
        : failure === "トランザクションの例外"
          ? [["run-1 AGENT_RUN_RECORDER_FAILED"]]
          : [];
    expect(warn.mock.calls).toEqual(calls);
  },
);

it("main の 5 秒の期限後は開始の保留中も同じ開始の再通知を拒み、遅れて成功した開始を record_failed で閉じる", async () => {
  const { recorder, backend, touch } = fixture();
  const recorderStart = vi.spyOn(recorder, "start");
  const work = deferred<string>();
  const close = deferred<string>();
  backend.agentRunStart.mockReturnValueOnce(work.promise);
  backend.agentRunFinishWithoutMessages.mockReturnValueOnce(close.promise);
  const sender = { id: turn.senderId, isDestroyed: () => false };
  const callerIdentity = { senderId: sender.id };
  const lifecycle = {
    recorder,
    workspaceMatches: () => true,
    resolveStartBinding: async () => ({
      providerId: turn.providerId,
      modelId: turn.modelId,
      endpointHash: turn.endpointHash,
    }),
  };
  const notifyStart = () =>
    notifyAgentRun(
      {
        event: "start",
        expectedWorkspacePath: "/workspace",
        operationId: turn.operationId,
        projectId: turn.projectId,
        chatSessionId: turn.chatSessionId,
        userMessageId: turn.userMessageId,
        assistantMessageId: turn.assistantMessageId,
        userMessage: checkpointTurn.userMessage,
        w0: checkpointTurn.w0,
      },
      lifecycle,
      () => ({
        sender,
        win: { id: 1, isDestroyed: () => false, webContents: sender },
        callerIdentity,
      }),
      {
        isIssuedCallerIdentity: (value) => value === callerIdentity,
        assertInvoke: vi.fn(),
      },
    );
  const result = notifyStart();

  await vi.advanceTimersByTimeAsync(5_000);
  expect(backend.agentRunStart).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ initialCheckpoint: expect.any(Object) }),
  );
  await expect(result).resolves.toEqual({ status: "unrecorded" });
  expect(backend.agentRunFinishWithoutMessages).not.toHaveBeenCalled();
  expect(touch).not.toHaveBeenCalled();

  const replayWhileStarting = notifyStart();
  await vi.advanceTimersByTimeAsync(0);
  work.resolve(
    JSON.stringify({ runId: "run-1", status: "running", version: 0 }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(backend.agentRunFinishWithoutMessages).toHaveBeenCalledExactlyOnceWith(
    {
      runId: "run-1",
      expectedVersion: 0,
      target: "record_failed",
    },
  );
  const replayWhileClosing = await notifyStart();
  close.resolve(
    JSON.stringify({ runId: "run-1", status: "cancelled", version: 1 }),
  );
  await vi.advanceTimersByTimeAsync(0);
  await expect(notifyStart()).resolves.toEqual({ status: "unrecorded" });
  await expect(replayWhileStarting).resolves.toEqual({ status: "unrecorded" });
  expect(replayWhileClosing).toEqual({ status: "unrecorded" });
  // 開始・遅延 close の間の再通知は recorder に触れない。close の後の再通知だけ recorder が判定する。
  expect(recorderStart).toHaveBeenCalledTimes(2);
  expect(backend.agentRunStart).toHaveBeenCalledOnce();
  expect(backend.agentRunFinishWithoutMessages).toHaveBeenCalledOnce();
  await tick();
  expect(touch).not.toHaveBeenCalled();
});
