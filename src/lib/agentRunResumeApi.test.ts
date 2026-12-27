import { afterEach, expect, it, vi } from "vitest";
import {
  canDiscardUnreadableRun,
  invokeAgentRunInterruptedContent,
  invokeAgentRunInterruptedStatus,
  invokeAgentRunCloseAfterPreserve,
  invokeAgentRunResume,
} from "./agentRunResumeApi";

const mocks = vi.hoisted(() => ({
  enabled: false,
  invoke: vi.fn(),
  loadTauri: vi.fn(),
}));
vi.mock("@/application/chat/agentRunNotifyAvailability", () => ({
  get AGENT_RUN_NOTIFY_ENABLED() {
    return mocks.enabled;
  },
}));
vi.mock("./tauri", () => {
  mocks.loadTauri();
  return { invoke: mocks.invoke };
});

const scope = {
  projectId: "project",
  chatSessionId: "chat",
  expectedWorkspacePath: "/workspace",
};
const target = { ...scope, runId: "run", expectedVersion: 0 };
const operation = { ...target, operationId: "operation" };
const resume = { ...operation, requestId: "request" };
const calls = [
  [
    "agent_run_interrupted_status",
    scope,
    () => invokeAgentRunInterruptedStatus(scope),
  ],
  [
    "agent_run_interrupted_content",
    target,
    () => invokeAgentRunInterruptedContent(target),
  ],
  [
    "agent_run_close_after_preserve",
    operation,
    () => invokeAgentRunCloseAfterPreserve(operation),
  ],
  ["agent_run_resume", resume, () => invokeAgentRunResume(resume)],
] as const;

afterEach(() => {
  mocks.enabled = false;
  vi.resetAllMocks();
});

it("旗が閉じていれば IPC モジュールを読まず全呼び出しが not_recording を返す", async () => {
  for (const [, , call] of calls) {
    await expect(call()).resolves.toBe("not_recording");
  }
  expect(mocks.loadTauri).not.toHaveBeenCalled();
  expect(mocks.invoke).not.toHaveBeenCalled();
});

it.each(calls)(
  "旗が開いていれば %s を呼び既知の応答を受け取る",
  async (command, request, call) => {
    mocks.enabled = true;
    for (const status of ["not_recording", "invalid", "refused"]) {
      mocks.invoke.mockResolvedValueOnce({ status });
      await expect(call()).resolves.toBe(status);
      expect(mocks.invoke).toHaveBeenLastCalledWith(command, request);
    }
    expect(mocks.invoke).toHaveBeenCalledTimes(3);
  },
);

it.each([
  [null],
  [[]],
  ["not_recording"],
  [{}],
  [{ status: 1 }],
  [{ status: "unknown" }],
])("不正な応答を error にする（%j）", async (response) => {
  mocks.enabled = true;
  mocks.invoke.mockResolvedValue(response);
  await expect(invokeAgentRunResume(resume)).resolves.toBe("error");
});

it("IPC の同期例外と拒否を error にする", async () => {
  mocks.enabled = true;
  mocks.invoke
    .mockImplementationOnce(() => {
      throw new Error("同期例外");
    })
    .mockRejectedValueOnce(new Error("拒否"));
  await expect(invokeAgentRunResume(resume)).resolves.toBe("error");
  await expect(invokeAgentRunResume(resume)).resolves.toBe("error");
});

const foundStatus = {
  status: "found",
  runId: "run",
  version: 0,
  runStatus: "interrupted",
  phase: "resumable",
  waitingFor: null,
  resumable: true,
  resumeKind: "before_response",
  contentAvailable: true,
  savedPendingDiscard: false,
  userMessageComplete: false,
  reason: null,
};
const partialAssistant = {
  id: "assistant",
  createdAt: "2026-12-03T03:00:01.000Z",
};
const foundContent = {
  status: "found",
  scope: "user_only",
  next: "discard",
  userMessage: {
    id: "user",
    createdAt: "2026-12-03T03:00:00.000Z",
    content: "作者の発言",
    mentionedSceneIds: ["scene"],
  },
  assistantMessage: null,
};

it("各読み取りの成功と失敗をコマンド別に受け取る", async () => {
  mocks.enabled = true;
  for (const [call, response] of [
    [() => invokeAgentRunInterruptedStatus(scope), foundStatus],
    [() => invokeAgentRunInterruptedContent(target), foundContent],
    // 破棄の時、部分保存の assistant 行の参照を受け取れる（DR-A3R-12）。
    [
      () => invokeAgentRunInterruptedContent(target),
      { ...foundContent, assistantMessage: partialAssistant },
    ],
    [
      () => invokeAgentRunInterruptedContent(target),
      {
        ...foundContent,
        next: "finish_replay",
        stoppedAssistant: {
          id: "assistant",
          createdAt: "2026-12-03T03:00:01.000Z",
        },
      },
    ],
    [() => invokeAgentRunInterruptedStatus(scope), "none"],
    [() => invokeAgentRunInterruptedContent(target), "conflict"],
    [
      () => invokeAgentRunInterruptedContent(target),
      {
        status: "conflict",
        reason: { kind: "fixed", code: "waiting_for_recovery" },
      },
    ],
    [() => invokeAgentRunInterruptedStatus(scope), "unavailable"],
  ] as const) {
    mocks.invoke.mockResolvedValueOnce(
      typeof response === "string" ? { status: response } : response,
    );
    await expect(call()).resolves.toEqual(response);
  }
});

it("確認済みの控えだけを破棄用の参照にする", async () => {
  mocks.enabled = true;
  const status = {
    ...foundStatus,
    phase: "not_resumable",
    resumable: false,
    resumeKind: null,
    contentAvailable: false,
    userMessageComplete: true,
    canDiscardUnreadable: true,
    reason: { kind: "fixed", code: "checkpoint_invalid" },
  };
  const reference = {
    status: "unavailable",
    runId: status.runId,
    version: status.version,
  };
  mocks.invoke.mockResolvedValueOnce(status).mockResolvedValueOnce(reference);
  const confirmed = await invokeAgentRunInterruptedStatus(scope);
  expect(confirmed).toEqual({ ...reference, canDiscardUnreadable: true });
  expect(canDiscardUnreadableRun(confirmed)).toBe(true);
  const unverified = await invokeAgentRunInterruptedStatus(scope);
  expect(unverified).toEqual(reference);
  expect(canDiscardUnreadableRun(unverified)).toBe(false);
  for (const change of [
    { userMessageComplete: false },
    { canDiscardUnreadable: "true" },
    { contentAvailable: true },
    { phase: "resumable", resumable: true, resumeKind: "before_response" },
  ]) {
    mocks.invoke.mockResolvedValueOnce({ ...status, ...change });
    await expect(invokeAgentRunInterruptedStatus(scope)).resolves.toBe("error");
  }
});

it("close の固定応答と回収待ちの理由を受け取る", async () => {
  mocks.enabled = true;
  for (const status of [
    "discarded",
    "discarded_unreadable",
    "finished",
    "needs_preserve",
    "conflict",
    "unavailable",
  ]) {
    mocks.invoke.mockResolvedValueOnce({ status });
    await expect(invokeAgentRunCloseAfterPreserve(operation)).resolves.toBe(
      status,
    );
  }
  const waiting = { status: "conflict", reason: "waiting_for_recovery" };
  mocks.invoke.mockResolvedValueOnce(waiting);
  await expect(invokeAgentRunCloseAfterPreserve(operation)).resolves.toEqual(
    waiting,
  );
});

it("close で不正な理由や余分な欄を拒み、再開には close の語を通さない", async () => {
  mocks.enabled = true;
  for (const response of [
    { status: "conflict", reason: "未知" },
    {
      status: "conflict",
      reason: { kind: "fixed", code: "waiting_for_recovery" },
    },
    { status: "finished", reason: "waiting_for_recovery" },
    { status: "discarded", extra: "余分な欄" },
    { status: "discarded_unreadable", content: "本文" },
  ]) {
    mocks.invoke.mockResolvedValueOnce(response);
    await expect(invokeAgentRunCloseAfterPreserve(operation)).resolves.toBe(
      "error",
    );
  }
  mocks.invoke.mockResolvedValueOnce({ status: "discarded" });
  await expect(invokeAgentRunResume(resume)).resolves.toBe("error");
});

it("別 command の形・余分な欄・未知語・矛盾を error にする", async () => {
  mocks.enabled = true;
  for (const response of [
    foundContent,
    { ...foundStatus, reason: { kind: "interrupt", code: "秘密" } },
    { ...foundStatus, phase: "未知" },
    { ...foundStatus, version: -1 },
    { ...foundStatus, checkpoint: "秘密" },
    { ...foundStatus, resumable: false },
  ]) {
    mocks.invoke.mockResolvedValueOnce(response);
    await expect(invokeAgentRunInterruptedStatus(scope)).resolves.toBe("error");
  }
  for (const response of [
    foundStatus,
    { ...foundContent, assistantMessage: "秘密" },
    {
      ...foundContent,
      assistantMessage: { ...partialAssistant, extra: "秘密" },
    },
    { ...foundContent, assistantMessage: { ...partialAssistant, id: "" } },
    {
      ...foundContent,
      assistantMessage: { ...partialAssistant, createdAt: "昨日" },
    },
    // 参照を返せるのは破棄だけ。再保存（finish_replay）では stoppedAssistant が別に担う。
    {
      ...foundContent,
      next: "finish_replay",
      assistantMessage: partialAssistant,
      stoppedAssistant: partialAssistant,
    },
    { ...foundContent, scope: "user_and_assistant" },
    { ...foundContent, scope: "none" },
    { ...foundContent, next: "finish_replay" },
    {
      ...foundContent,
      userMessage: { ...foundContent.userMessage, extra: "秘密" },
    },
    { status: "none" },
    { status: "refused", extra: "秘密" },
  ]) {
    mocks.invoke.mockResolvedValueOnce(response);
    await expect(invokeAgentRunInterruptedContent(target)).resolves.toBe(
      "error",
    );
  }
  mocks.invoke.mockResolvedValueOnce(foundStatus);
  await expect(invokeAgentRunResume(resume)).resolves.toBe("error");
});
