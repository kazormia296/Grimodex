import { afterEach, assert, expect, it, onTestFinished, vi } from "vitest";
import { isAgentRunResumeResponse } from "../shared/agentRunResumeWire.js";
import { deferred } from "../test-fixtures/deferred.js";
import {
  buildAgentRunResponseCheckpoint,
  buildInitialAgentRunCheckpoint,
} from "./agentRunCheckpoint.js";
import { ReadFailure, withheldResume } from "./agentRunInterrupted.js";
import { canonicalJson, sha256Hex } from "./mainGrant.js";
import { dispatchAgentRunInvoke } from "./agentRunLifecycleIpc.js";
import { createAgentRunRecorder } from "./agentRunRecorder.js";
import type { ProfileEgressGate } from "./profileEgress.js";

const { getWindow } = vi.hoisted(() => ({ getWindow: vi.fn() }));
vi.mock("./windows.js", () => ({ getWindow }));
vi.mock("electron", () => ({ dialog: {} }));

const statusCommand = "agent_run_interrupted_status";
const contentCommand = "agent_run_interrupted_content";
const closeCommand = "agent_run_close_after_preserve";
const resumeCommand = "agent_run_resume";
const scope = {
  projectId: "project",
  chatSessionId: "chat",
  expectedWorkspacePath: "/秘密のパス",
};
const target = { ...scope, runId: "run", expectedVersion: 2 };
const closeRequest = { ...target, operationId: "close" };
const user = {
  id: "user",
  content: "秘密の作者本文",
  createdAt: "2026-12-03T03:00:00.000Z",
  mentionedSceneIds: ["scene"],
};
const assistant = { id: "assistant", createdAt: "2026-12-03T03:00:01.000Z" };
const checkpoint = buildInitialAgentRunCheckpoint({
  userMessageId: user.id,
  userMessage: user.content,
  assistantMessageId: assistant.id,
  w0: {
    userCreatedAt: user.createdAt,
    assistantCreatedAt: assistant.createdAt,
    turn: {
      activeSceneId: null,
      effectiveSceneId: null,
      mentionedSceneIds: user.mentionedSceneIds,
      mentionedCodexIds: [],
      commandInstruction: null,
    },
    limits: { tokenBudget: 19_200, maxToolCalls: 12, maxUserQuestions: 8 },
  },
})!.checkpoint;
const view = {
  runId: "run",
  projectId: "project",
  chatSessionId: "chat",
  turnId: "turn",
  version: 2,
  status: "interrupted",
  route: "legacy",
  mastraMemoryTurn: false,
  originUserMessageId: "user",
  originAssistantMessageId: "assistant",
  terminalReason: null,
  interruptReason: "app_shutdown",
  notResumableReason: null,
  resumeBlockDetail: null,
  finalizingTargetStatus: null,
  finalizingTargetReason: null,
  resumable: true,
  checkpointStep: 1,
  checkpointBytes: 800,
  ledgerEntryCount: 0,
  pending: null,
  ownedByCaller: false,
  endpointHash: "秘密の接続先",
};
const stop = {
  status: "finalizing",
  interruptReason: null,
  finalizingTargetStatus: "cancelled",
  finalizingTargetReason: "user_stop",
};

function fixture(changes: Record<string, unknown> = {}) {
  const row = { ...view, ...changes };
  const reply = (value: unknown) => JSON.stringify(value);
  const terminalReply = (status: string) =>
    reply({ runId: row.runId, version: row.version + 1, status });
  let binding = "A-1";
  let path = scope.expectedWorkspacePath;
  const sender = { id: 7, isDestroyed: vi.fn(() => false) };
  const win = { webContents: sender, isDestroyed: vi.fn(() => false) };
  getWindow.mockReturnValue(win);
  const event = Object.defineProperty({}, "sender", {
    get: vi.fn(() => sender),
  }) as Parameters<typeof dispatchAgentRunInvoke>[2];
  const eventSender = Object.getOwnPropertyDescriptor(event, "sender")!.get;
  const identity = { senderId: sender.id };
  const gate = {
    issueCallerIdentity: vi.fn(() => identity),
    isIssuedCallerIdentity: vi.fn((value: unknown) => value === identity),
    assertInvoke: vi.fn(),
  };
  const readState = {
    runId: row.runId,
    version: row.version,
    status: row.status,
    ownedByCaller: row.ownedByCaller,
    checkpointStep: row.checkpointStep,
    checkpointDigest: "digest",
    checkpoint,
    ledger: [],
  };
  const backend = {
    dbExecute: vi.fn(),
    agentRunStart: vi.fn().mockResolvedValue(reply(row)),
    agentRunGetUnfinishedForSession: vi.fn((input: { chatSessionId: string }) =>
      Promise.resolve(
        row.chatSessionId !== scope.chatSessionId ||
          input.chatSessionId === row.chatSessionId
          ? reply(row)
          : "null",
      ),
    ),
    agentRunGetRunView: vi.fn((input: { runId: string }) =>
      Promise.resolve(input.runId === row.runId ? reply(row) : "null"),
    ),
    agentRunGetStatus: vi.fn().mockResolvedValue(reply(row)),
    agentRunReadResumeState: vi.fn().mockResolvedValue(reply(readState)),
    agentRunReadFinalizingOrigin: vi.fn().mockResolvedValue(
      reply({
        runId: row.runId,
        version: row.version,
        origin: checkpoint.origin,
      }),
    ),
    agentRunReadTurnPersistence: vi.fn().mockResolvedValue(
      reply({
        userMessageComplete: false,
        assistantMessageComplete: false,
        assistantContentPresent: false,
      }),
    ),
    agentRunDiscard: vi.fn().mockResolvedValue(terminalReply("discarded")),
    agentRunDiscardUnfinished: vi
      .fn()
      .mockResolvedValue(terminalReply("discarded")),
    agentRunFinishFinalizing: vi
      .fn()
      .mockResolvedValue(terminalReply("cancelled")),
    agentRunListFinalizing: vi.fn().mockResolvedValue("[]"),
    agentRunListOwned: vi.fn().mockResolvedValue("[]"),
    agentRunRecoverFinalizing: vi.fn(),
    agentRunRecover: vi.fn().mockResolvedValue(
      reply([
        {
          outcome: "recovered",
          results: [
            {
              runId: row.runId,
              version: row.version,
              outcome: "needs_stop_message_replay",
            },
          ],
        },
      ]),
    ),
  };
  onTestFinished(() => {
    expect(backend.dbExecute).not.toHaveBeenCalled();
  });
  const recorder = createAgentRunRecorder({
    backend: backend as unknown as Parameters<
      typeof createAgentRunRecorder
    >[0]["backend"],
    isEnabled: () => true,
    toolInputDigest: () => null,
    newRunId: () => row.runId,
    readTurnPersistence: async (key) =>
      JSON.parse(await backend.agentRunReadTurnPersistence(key)),
  });
  const lifecycle = {
    recorder,
    switching: {
      currentBindingToken: vi.fn(() => binding),
      readLifecycleSnapshot: vi.fn(),
    },
    workspaceMatches: vi.fn((expected: string) => path === expected),
    resolveStartBinding: vi.fn(),
    deadlineMs: 1000,
  };
  const recording = { enabled: true, lifecycle, recorder } as const;
  const invoke = (
    command = statusCommand,
    input: unknown = scope,
    config: Parameters<typeof dispatchAgentRunInvoke>[3] = recording,
    resumeDeps?: Parameters<typeof dispatchAgentRunInvoke>[5],
  ) =>
    dispatchAgentRunInvoke(
      command,
      input,
      event,
      config,
      gate as unknown as ProfileEgressGate,
      resumeDeps,
    );
  const recover = () => recorder.recoverWorkspace({ minActivityAgeSecs: 1800 });
  const close = (input: unknown = closeRequest) => invoke(closeCommand, input);
  const persistence = (
    userMessageComplete: boolean,
    assistantMessageComplete = false,
  ) =>
    backend.agentRunReadTurnPersistence.mockResolvedValue(
      reply({
        userMessageComplete,
        assistantMessageComplete,
        assistantContentPresent: false,
      }),
    );
  const switchAwayAndBack = () => {
    path = "/B";
    binding = "B-1";
    path = scope.expectedWorkspacePath;
    binding = "A-2";
  };
  return {
    backend,
    close,
    eventSender,
    gate,
    invoke,
    lifecycle,
    persistence,
    readState,
    recorder,
    recover,
    sender,
    switchAwayAndBack,
    win,
  };
}

function value(status: string, fields = {}) {
  return { ok: true, value: { status, ...fields } };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  getWindow.mockReset();
});

const approval = { kind: "approval", interactionId: "approval", version: 1 };

it.each([null, approval])("駆動中は mastra_active（%j）", async (pending) => {
  const f = fixture({ status: "running", route: "mastra", pending });
  const open = f.recorder.openInterruptedRun.bind(f.recorder);
  vi.spyOn(f.recorder, "openInterruptedRun").mockImplementation(() => ({
    ...open(),
    isDriving: () => true,
  }));
  await expect(f.invoke()).resolves.toEqual(
    value("mastra_active", { runId: view.runId, version: view.version }),
  );
  await expect(f.invoke(contentCommand, target)).resolves.toEqual(
    value("conflict", {
      reason: { kind: "fixed", code: "waiting_for_recovery" },
    }),
  );
  await expect(f.close()).resolves.toEqual(value("conflict"));
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
  expect(f.backend.agentRunReadTurnPersistence).not.toHaveBeenCalled();
  expect(f.backend.agentRunRecover).not.toHaveBeenCalled();
});

it("行の内容が読めない同じ会話の回には Native の参照を添える", async () => {
  const f = fixture();
  f.backend.agentRunGetRunView.mockRejectedValue(new Error("read failed"));
  await expect(f.invoke()).resolves.toEqual(
    value("unavailable", { runId: view.runId, version: view.version }),
  );
  await expect(f.close()).resolves.toEqual(value("unavailable"));
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
});

it.each([
  "未保存",
  "起点なし",
  "読取失敗",
  "保存判定なし",
  "再照合で未保存",
  "再照合で失敗",
])("控えが読めず依頼文が%sなら閉じない", async (kind) => {
  const f = fixture(kind === "起点なし" ? { originUserMessageId: null } : {});
  f.backend.agentRunReadResumeState.mockRejectedValue(
    new Error("AGENT_RUN_CHECKPOINT_INVALID"),
  );
  const read = f.backend.agentRunReadTurnPersistence;
  if (kind === "読取失敗") read.mockRejectedValue(new Error("read failed"));
  if (kind === "保存判定なし") read.mockResolvedValue("{}");
  if (kind.startsWith("再照合")) {
    f.persistence(true);
    await expect
      .soft(f.invoke())
      .resolves.toMatchObject(value("found", { canDiscardUnreadable: true }));
    read.mockResolvedValueOnce(
      JSON.stringify({
        userMessageComplete: true,
        assistantMessageComplete: false,
        assistantContentPresent: false,
      }),
    );
    if (kind === "再照合で失敗")
      read.mockRejectedValue(new Error("read failed"));
    else f.persistence(false);
  } else {
    await expect.soft(f.invoke()).resolves.toMatchObject(value("unavailable"));
  }
  await expect(f.close()).resolves.toEqual(value("unavailable"));
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
  expect(f.backend.agentRunFinishFinalizing).not.toHaveBeenCalled();
});

it("読めない回の破棄は参照を照合し本文のない専用結果を返す", async () => {
  const f = fixture();
  f.persistence(true);
  f.backend.agentRunReadResumeState.mockRejectedValue(
    new Error("AGENT_RUN_CHECKPOINT_INVALID"),
  );
  const response = await f.close();
  expect(response).toEqual(value("discarded_unreadable"));
  expect(f.backend.agentRunDiscard).toHaveBeenCalledExactlyOnceWith({
    runId: view.runId,
    version: view.version,
    replyOnly: true,
  });
  expect(JSON.stringify(response)).not.toContain(user.content);
});

it("読めない回は履歴の切り直しで閉じない", async () => {
  const f = fixture();
  f.persistence(true);
  f.backend.agentRunReadResumeState.mockRejectedValue(
    new Error("AGENT_RUN_CHECKPOINT_INVALID"),
  );
  await expect(
    f.close({ ...closeRequest, historyCutMessageId: user.id }),
  ).resolves.toEqual(value("unavailable"));
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
});

it.each([
  { ownedByCaller: true },
  { version: view.version + 1 },
  { runId: view.turnId },
])("読めない回の再照合で %o なら破棄しない", async (changes) => {
  const f = fixture();
  f.persistence(true);
  f.backend.agentRunReadResumeState.mockRejectedValue(
    new Error("AGENT_RUN_CHECKPOINT_INVALID"),
  );
  f.backend.agentRunGetRunView
    .mockResolvedValueOnce(JSON.stringify(view))
    .mockResolvedValue(JSON.stringify({ ...view, ...changes }));
  await expect(f.close()).resolves.toEqual(value("conflict"));
  expect(f.backend.agentRunReadResumeState).toHaveBeenCalledOnce();
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
});

it("所有中の読めない回には破棄を提示しない", async () => {
  const f = fixture({ ownedByCaller: true });
  f.persistence(true);
  f.backend.agentRunReadResumeState.mockRejectedValue(
    new Error("AGENT_RUN_CHECKPOINT_INVALID"),
  );
  await expect(f.invoke()).resolves.toEqual(
    value("unavailable", { runId: view.runId, version: view.version }),
  );
  await expect(f.close()).resolves.toEqual(value("conflict"));
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
});

it("駆動中の読めない回は破棄しない", async () => {
  const f = fixture();
  f.persistence(true);
  f.backend.agentRunReadResumeState.mockRejectedValue(
    new Error("AGENT_RUN_CHECKPOINT_INVALID"),
  );
  const open = f.recorder.openInterruptedRun.bind(f.recorder);
  vi.spyOn(f.recorder, "openInterruptedRun").mockImplementation(() => ({
    ...open(),
    isDriving: () => true,
  }));
  await expect(f.invoke()).resolves.toEqual(
    value("unavailable", { runId: view.runId, version: view.version }),
  );
  await expect(f.close()).resolves.toEqual(value("conflict"));
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
});

it("会話の一致を確認できない場合は参照を返さない", async () => {
  const f = fixture();
  f.backend.agentRunGetUnfinishedForSession.mockResolvedValue(
    JSON.stringify({ ...view, chatSessionId: "other-chat" }),
  );
  await expect(f.invoke()).resolves.toEqual(value("refused"));
});

it("駆動中の回は識別情報があっても破棄しない", async () => {
  const f = fixture({ status: "running", route: "mastra" });
  const open = f.recorder.openInterruptedRun.bind(f.recorder);
  vi.spyOn(f.recorder, "openInterruptedRun").mockImplementation(() => ({
    ...open(),
    isDriving: () => true,
  }));
  f.backend.agentRunGetRunView.mockRejectedValueOnce(new Error("read failed"));
  await expect(f.invoke()).resolves.toEqual(
    value("unavailable", { runId: view.runId, version: view.version }),
  );
  await expect(f.invoke()).resolves.toEqual(
    value("mastra_active", { runId: view.runId, version: view.version }),
  );
  await expect(f.invoke(contentCommand, target)).resolves.toEqual(
    value("conflict", {
      reason: { kind: "fixed", code: "waiting_for_recovery" },
    }),
  );
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
});

it("読めない駆動中の回は content と close を拒否する", async () => {
  const f = fixture({ status: "running", route: "mastra" });
  const open = f.recorder.openInterruptedRun.bind(f.recorder);
  vi.spyOn(f.recorder, "openInterruptedRun").mockImplementation(() => ({
    ...open(),
    isDriving: () => true,
  }));
  f.backend.agentRunGetRunView.mockRejectedValue(new Error("read failed"));

  await expect(f.invoke(contentCommand, target)).resolves.toMatchObject(
    value("unavailable"),
  );
  await expect(f.close()).resolves.toMatchObject(value("unavailable"));
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
  expect(f.backend.agentRunFinishFinalizing).not.toHaveBeenCalled();
});

it("前の起動の Mastra running は回収待ちとして残す", async () => {
  const f = fixture({ status: "running", route: "mastra" });
  await expect(f.invoke()).resolves.toMatchObject(
    value("found", { originRoute: "mastra", phase: "waiting_for_recovery" }),
  );
});

it.each([statusCommand, contentCommand])(
  "%s の旗閉鎖と lifecycle 欠落では形だけ検査する",
  async (command) => {
    const f = fixture();
    const request = command === statusCommand ? scope : target;
    for (const config of [
      { enabled: false, lifecycle: f.lifecycle } as const,
      { enabled: true, recorder: f.recorder } as const,
    ]) {
      await expect(f.invoke(command, request, config)).resolves.toEqual(
        value("not_recording"),
      );
      await expect(
        f.invoke(command, { ...request, extra: 1 }, config),
      ).resolves.toEqual(value("invalid"));
    }
    for (const spy of [
      f.eventSender,
      getWindow,
      f.gate.issueCallerIdentity,
      f.lifecycle.workspaceMatches,
      f.lifecycle.switching.currentBindingToken,
      ...Object.values(f.backend),
    ])
      expect(spy).not.toHaveBeenCalled();
  },
);

it.each([
  [
    "別窓",
    (f: ReturnType<typeof fixture>) => {
      f.win.webContents = { ...f.sender };
    },
    "refused",
  ],
  [
    "失効 identity",
    (f: ReturnType<typeof fixture>) =>
      f.gate.isIssuedCallerIdentity.mockReturnValue(false),
    "refused",
  ],
  [
    "対象コマンドの認可拒否",
    (f: ReturnType<typeof fixture>) =>
      f.gate.assertInvoke.mockImplementation(() => {
        throw new Error("秘密");
      }),
    "refused",
  ],
  [
    "workspace のパス不一致",
    (f: ReturnType<typeof fixture>) =>
      f.lifecycle.workspaceMatches.mockReturnValue(false),
    "refused",
  ],
  [
    "Run の project 不一致",
    (f: ReturnType<typeof fixture>) =>
      f.backend.agentRunGetRunView.mockResolvedValue(
        JSON.stringify({ ...view, projectId: "other" }),
      ),
    "refused",
  ],
  [
    "Run の session 不一致",
    (f: ReturnType<typeof fixture>) =>
      f.backend.agentRunGetRunView.mockResolvedValue(
        JSON.stringify({ ...view, chatSessionId: "other" }),
      ),
    "refused",
  ],
  [
    "版不一致",
    (f: ReturnType<typeof fixture>) =>
      f.backend.agentRunGetRunView.mockResolvedValue(
        JSON.stringify({ ...view, version: 3 }),
      ),
    "conflict",
  ],
  [
    "対象消失",
    (f: ReturnType<typeof fixture>) =>
      f.backend.agentRunGetRunView.mockResolvedValue("null"),
    "conflict",
  ],
  [
    "await 中に A→B→A",
    (f: ReturnType<typeof fixture>) =>
      f.backend.agentRunGetRunView.mockImplementationOnce(async () => {
        f.switchAwayAndBack();
        return JSON.stringify(view);
      }),
    "refused",
  ],
  [
    "await 中に identity 失効",
    (f: ReturnType<typeof fixture>) =>
      f.backend.agentRunGetRunView.mockImplementationOnce(async () => {
        f.gate.isIssuedCallerIdentity.mockReturnValue(false);
        return JSON.stringify(view);
      }),
    "refused",
  ],
] as const)("%s なら本文を読む前に拒否する", async (_name, arrange, result) => {
  const f = fixture();
  arrange(f);
  await expect(f.invoke(contentCommand, target)).resolves.toEqual(
    value(result),
  );
  expect(f.backend.agentRunReadTurnPersistence).not.toHaveBeenCalled();
  expect(f.backend.agentRunReadResumeState).not.toHaveBeenCalled();
  expect(f.backend.agentRunReadFinalizingOrigin).not.toHaveBeenCalled();
});

it.each(["projectId", "chatSessionId"])(
  "未完了 Run の %s が依頼と違えば status を拒否する",
  async (field) => {
    const f = fixture({ [field]: "other" });
    await expect(f.invoke()).resolves.toEqual(value("refused"));
    expect(f.backend.agentRunGetRunView).not.toHaveBeenCalled();
    expect(f.backend.agentRunReadTurnPersistence).not.toHaveBeenCalled();
    expect(f.backend.agentRunReadResumeState).not.toHaveBeenCalled();
  },
);

it.each([
  ["a", {}, {}, "resumable", true, true, "before_response"],
  [
    "a' 保存予定あり",
    {
      finalizingTargetStatus: "completed",
      finalizingTargetReason: "completed",
    },
    {},
    "interrupted_during_save",
    true,
    false,
    null,
  ],
  [
    "a'' 返答本文あり、作者の行が未保存",
    {
      finalizingTargetStatus: "completed",
      finalizingTargetReason: "completed",
    },
    { assistantMessageComplete: true, assistantContentPresent: true },
    "saved_pending_discard",
    true,
    false,
    null,
  ],
  [
    "部分保存で本文あり",
    {},
    { assistantContentPresent: true, assistantPartial: true },
    "not_resumable",
    true,
    false,
    null,
  ],
  [
    "保存中の部分保存で本文あり",
    {
      finalizingTargetStatus: "completed",
      finalizingTargetReason: "completed",
    },
    { assistantContentPresent: true, assistantPartial: true },
    "interrupted_during_save",
    true,
    false,
    null,
  ],
  [
    "空の停止行だけでは a'' にならない",
    {
      finalizingTargetStatus: "cancelled",
      finalizingTargetReason: "user_stop",
    },
    { assistantMessageComplete: true },
    "interrupted_during_save",
    true,
    false,
    null,
  ],
  [
    "作者の行だけ保存",
    {},
    { userMessageComplete: true },
    "resumable",
    true,
    true,
    "before_response",
  ],
  [
    "復元が保存予定に優先",
    {
      resumable: false,
      notResumableReason: "restored_from_copy",
      finalizingTargetStatus: "completed",
      finalizingTargetReason: "completed",
    },
    {},
    "not_resumable",
    false,
    false,
    null,
  ],
  [
    "旧 step=0",
    { checkpointStep: 0, checkpointBytes: 0 },
    {},
    "not_resumable",
    false,
    false,
    null,
  ],
  [
    "再開不可でも作者本文は残る",
    { resumable: false, notResumableReason: "hidden_source_read" },
    {},
    "not_resumable",
    true,
    false,
    null,
  ],
  [
    "d 門の印",
    { resumeBlockDetail: "model_unavailable" },
    {},
    "blocked",
    true,
    false,
    null,
  ],
  [
    "質問 pending",
    {
      pending: { kind: "user_question", interactionId: "question", version: 1 },
    },
    {},
    "not_resumable",
    true,
    false,
    null,
  ],
  [
    "自 owner の承認 pending",
    { pending: approval, ownedByCaller: true },
    {},
    "not_resumable",
    true,
    false,
    null,
  ],
  [
    "他 owner の非終端",
    { status: "running", interruptReason: null },
    {},
    "waiting_for_recovery",
    false,
    false,
    null,
  ],
  ["未回収の停止保存", stop, {}, "waiting_for_recovery", false, false, null],
] as const)(
  "%s を分類する",
  async (
    _name,
    row,
    persistence,
    phase,
    contentAvailable,
    resumable,
    resumeKind,
  ) => {
    const f = fixture(row);
    f.backend.agentRunReadTurnPersistence.mockResolvedValue(
      JSON.stringify({
        userMessageComplete: false,
        assistantMessageComplete: false,
        assistantContentPresent: false,
        ...persistence,
      }),
    );
    await expect(f.invoke()).resolves.toMatchObject(
      value("found", {
        phase,
        contentAvailable,
        resumable,
        resumeKind,
        savedPendingDiscard: phase === "saved_pending_discard",
        waitingFor: "pending" in row ? row.pending.kind : null,
        userMessageComplete: "userMessageComplete" in persistence,
      }),
    );
    expect(f.backend.agentRunRecover).not.toHaveBeenCalled();
  },
);

it("他 owner が lock を保持中なら承認待ちのまま回収を待つ", async () => {
  const f = fixture({
    status: "running",
    interruptReason: null,
    pending: approval,
  });
  f.backend.agentRunRecover.mockResolvedValue(
    '[{"outcome":"recovered","results":[]}]',
  );
  await expect(f.invoke()).resolves.toMatchObject(
    value("found", {
      phase: "waiting_for_recovery",
      waitingFor: "approval",
      resumable: false,
    }),
  );
  expect(f.backend.agentRunRecover).toHaveBeenCalledOnce();
});

const responseToolUse = { id: "tool" };

it.each([
  ["テキスト応答", "terminal", [], false],
  ["ツール使用のある応答", "batch", [responseToolUse], false],
  ["台帳に記録したツール使用のある応答", "batch", [responseToolUse], true],
] as const)(
  "%s の中断は再開不可とし、作者の発言を返す",
  async (_name, phase, toolUses, hasLedger) => {
    const executionId = "execution";
    const response = buildAgentRunResponseCheckpoint(checkpoint, {
      executionId,
      responseBlocks: [{ type: "text", content: "返答本文" }],
      toolUses,
    })!;
    expect(response.checkpoint.phase).toBe(phase);
    const ledger = hasLedger
      ? [
          {
            toolCallId: responseToolUse.id,
            name: "list_scenes",
            canonicalArgs: {},
            argsDigest: "args-digest",
            executionId,
            chatMessageId: assistant.id,
            mainOwnedProvenanceId: "",
            model: "model",
            capabilityState: "not_issued",
            executionState: "pending",
          },
        ]
      : [];
    const f = fixture({
      checkpointStep: 2,
      checkpointBytes: Buffer.byteLength(JSON.stringify(response.checkpoint)),
      ledgerEntryCount: ledger.length,
    });
    f.backend.agentRunReadResumeState.mockResolvedValue(
      JSON.stringify({
        ...f.readState,
        checkpoint: response.checkpoint,
        checkpointDigest: response.digest,
        ledger,
      }),
    );
    const statusResult = await f.invoke();
    const contentResult = await f.invoke(contentCommand, target);
    expect(statusResult).not.toHaveProperty("value.ledger");
    expect(statusResult).toMatchObject(
      value("found", {
        phase: "not_resumable",
        resumable: false,
        contentAvailable: true,
        reason: { kind: "interrupt", code: "app_shutdown" },
      }),
    );
    expect(contentResult).toEqual(
      value("found", {
        next: "discard",
        scope: "user_only",
        userMessage: user,
        assistantMessage: null,
      }),
    );
  },
);

// DR-A3R-12：破棄の content は、assistant 行が部分保存の時だけその行の参照を返す。
it.each([
  [
    "部分保存",
    { assistantContentPresent: true, assistantPartial: true },
    { assistantMessage: assistant },
  ],
  [
    "部分保存で本文なし",
    { assistantPartial: true },
    { assistantMessage: assistant },
  ],
  [
    "完全に保存済み",
    { assistantMessageComplete: true, assistantContentPresent: true },
    { assistantMessage: null },
  ],
  ["assistant 行なし", {}, { assistantMessage: null }],
])(
  "破棄の content は %s の時、assistantMessage に期待どおりの参照か null を返す",
  async (_name, persistence, expected) => {
    const response = buildAgentRunResponseCheckpoint(checkpoint, {
      executionId: "execution",
      responseBlocks: [{ type: "text", content: "返答本文" }],
      toolUses: [],
    })!;
    const f = fixture({
      checkpointStep: 2,
      checkpointBytes: Buffer.byteLength(JSON.stringify(response.checkpoint)),
      ledgerEntryCount: 0,
    });
    f.backend.agentRunReadTurnPersistence.mockResolvedValue(
      JSON.stringify({
        userMessageComplete: false,
        assistantMessageComplete: false,
        assistantContentPresent: false,
        ...persistence,
      }),
    );
    f.backend.agentRunReadResumeState.mockResolvedValue(
      JSON.stringify({
        ...f.readState,
        checkpoint: response.checkpoint,
        checkpointDigest: response.digest,
        ledger: [],
      }),
    );
    const result = await f.invoke(contentCommand, target);
    expect(result).toMatchObject(
      value("found", { next: "discard", ...expected }),
    );
  },
);

it("破棄の content は、複製から復元した Run では部分保存でも assistantMessage を null にする", async () => {
  const f = fixture({
    resumable: false,
    notResumableReason: "restored_from_copy",
  });
  f.backend.agentRunReadTurnPersistence.mockResolvedValue(
    JSON.stringify({
      userMessageComplete: false,
      assistantMessageComplete: false,
      assistantContentPresent: true,
      assistantPartial: true,
    }),
  );
  await expect(f.invoke(contentCommand, target)).resolves.toMatchObject(
    value("found", {
      next: "discard",
      scope: "none",
      assistantMessage: null,
    }),
  );
});

it.each([
  ["対象なし", null],
  ["終端済み", { ...view, status: "completed", terminalReason: "completed" }],
])("%s の status は none", async (_name, row) => {
  const f = fixture();
  f.backend.agentRunGetUnfinishedForSession.mockResolvedValue(
    JSON.stringify(row),
  );
  f.backend.agentRunGetRunView.mockResolvedValue(JSON.stringify(row));
  await expect(f.invoke()).resolves.toEqual(value("none"));
  expect(f.backend.agentRunReadResumeState).not.toHaveBeenCalled();
});

const mastra = {
  route: "mastra",
  mastraMemoryTurn: true,
  resumable: false,
  notResumableReason: "route_unsupported",
  checkpointStep: 0,
  checkpointBytes: 0,
};
const discardOnly = value("found", {
  next: "discard",
  scope: "none",
  userMessage: null,
  assistantMessage: null,
});

it.each(["route_unsupported", "restored_from_copy"])(
  "Mastra の中断 (%s) は起点を読まず、発言を追加せずに破棄できる",
  async (code) => {
    const f = fixture({
      ...mastra,
      notResumableReason: code,
      interruptReason:
        code === "restored_from_copy" ? "copied_snapshot" : "renderer_lost",
    });
    for (const [command, request] of [
      [statusCommand, scope],
      [contentCommand, target],
      [closeCommand, closeRequest],
    ] as const) {
      await expect(
        f.invoke(command, request, { enabled: false }),
      ).resolves.toEqual(value("not_recording"));
    }
    expect(f.backend.agentRunGetRunView).not.toHaveBeenCalled();
    await expect(f.invoke()).resolves.toMatchObject(
      value("found", {
        phase: "not_resumable",
        reason: { kind: "not_resumable", code },
        resumable: false,
        resumeKind: null,
        contentAvailable: false,
      }),
    );
    await expect(f.invoke(contentCommand, target)).resolves.toEqual(
      discardOnly,
    );
    await expect(f.close()).resolves.toEqual(value("discarded"));
    expect(f.backend.agentRunDiscard).toHaveBeenCalledOnce();
    expect(f.backend.agentRunReadResumeState).not.toHaveBeenCalled();
  },
);

const mastraOrigin = {
  route: "mastra",
  projectId: scope.projectId,
  chatSessionId: scope.chatSessionId,
  turnId: view.turnId,
  originUserMessageId: user.id,
  originAssistantMessageId: assistant.id,
};

it.each([
  [1, 800],
  [2, 0],
  [0, 800],
])(
  "Mastra の段 %i（控え %i バイト）は起点だけで破棄でき、再開も本文の追加もしない",
  async (checkpointStep, checkpointBytes) => {
    const f = fixture({
      ...mastra,
      checkpointStep,
      checkpointBytes,
      ledgerEntryCount: 2,
    });
    f.backend.agentRunReadResumeState.mockResolvedValue(
      JSON.stringify({
        ...f.readState,
        checkpoint: null,
        checkpointDigest: null,
        originOnly: mastraOrigin,
      }),
    );
    await expect(f.invoke()).resolves.toMatchObject(
      value("found", {
        phase: "not_resumable",
        originRoute: "mastra",
        resumable: false,
        resumeKind: null,
        contentAvailable: false,
      }),
    );
    await expect(f.invoke(contentCommand, target)).resolves.toEqual(
      discardOnly,
    );
    await expect(f.close()).resolves.toEqual(value("discarded"));
    expect(f.backend.agentRunReadResumeState).toHaveBeenCalledTimes(3);
    expect(f.backend.agentRunDiscard).toHaveBeenCalledOnce();
  },
);

it.each(Object.keys(mastraOrigin))(
  "Mastra の起点で %s が一致しないと破棄しない",
  async (key) => {
    const f = fixture({ ...mastra, checkpointStep: 1, checkpointBytes: 800 });
    f.backend.agentRunReadResumeState.mockResolvedValue(
      JSON.stringify({
        ...f.readState,
        checkpoint: null,
        checkpointDigest: null,
        originOnly: { ...mastraOrigin, [key]: "other" },
      }),
    );
    await expect(f.close()).resolves.toEqual(value("unavailable"));
    expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
  },
);

it("別の会話を指した content と close は refused で識別情報を返さない", async () => {
  const f = fixture();
  const content = await f.invoke(contentCommand, {
    ...target,
    chatSessionId: "other-chat",
  });
  const close = await f.close({
    ...closeRequest,
    chatSessionId: "other-chat",
  });
  expect(content).toEqual(value("refused"));
  expect(close).toEqual(value("refused"));
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
});

it("破棄の照合には Native の会話参照を使う", async () => {
  const f = fixture();
  await expect(
    f.invoke(contentCommand, { ...target, runId: "spoofed" }),
  ).resolves.toEqual(value("conflict"));
  await expect(f.close({ ...closeRequest, runId: "spoofed" })).resolves.toEqual(
    value("conflict"),
  );
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
});

it("Native の版が進んでいれば古い破棄要求を拒否する", async () => {
  const f = fixture();
  f.backend.agentRunGetUnfinishedForSession.mockResolvedValue(
    JSON.stringify({ ...view, version: target.expectedVersion + 1 }),
  );
  await expect(f.invoke(contentCommand, target)).resolves.toEqual(
    value("conflict"),
  );
  await expect(f.close()).resolves.toEqual(value("conflict"));
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
});

it("Mastra の step 1 で Native が起点を返さなければ照会も破棄も unavailable", async () => {
  const f = fixture({ ...mastra, checkpointStep: 1, checkpointBytes: 800 });
  f.backend.agentRunReadResumeState.mockResolvedValue(
    JSON.stringify({ ...f.readState, checkpoint: null }),
  );
  await expect(f.invoke()).resolves.toEqual(
    value("unavailable", { runId: view.runId, version: view.version }),
  );
  expect(f.backend.agentRunReadResumeState).toHaveBeenCalledOnce();
  await expect(f.invoke(contentCommand, target)).resolves.toEqual(
    value("unavailable"),
  );
  await expect(f.close()).resolves.toEqual(value("unavailable"));
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
});

it.each(["app_shutdown", "renderer_lost"])(
  "Mastra の中断 (%s) で保存済みの返答は破棄待ちを優先する",
  async (interruptReason) => {
    const f = fixture({ ...mastra, interruptReason });
    f.backend.agentRunReadTurnPersistence.mockResolvedValue(
      JSON.stringify({
        userMessageComplete: true,
        assistantMessageComplete: true,
        assistantContentPresent: true,
        assistantPartial: false,
      }),
    );
    await expect(f.invoke()).resolves.toMatchObject(
      value("found", {
        phase: "saved_pending_discard",
        reason: { kind: "interrupt", code: interruptReason },
        savedPendingDiscard: true,
        resumable: false,
        resumeKind: null,
      }),
    );
    await expect(f.invoke(contentCommand, target)).resolves.toEqual(
      discardOnly,
    );
    await expect(f.close()).resolves.toEqual(value("discarded"));
  },
);

it("Mastra の部分保存は再開の候補にせず、破棄で本文を追加しない", async () => {
  const f = fixture(mastra);
  f.backend.agentRunReadTurnPersistence.mockResolvedValue(
    JSON.stringify({
      userMessageComplete: true,
      assistantMessageComplete: false,
      assistantContentPresent: true,
      assistantPartial: true,
    }),
  );
  await expect(f.invoke()).resolves.toMatchObject(
    value("found", { resumable: false, resumeKind: null }),
  );
  await expect(f.invoke(contentCommand, target)).resolves.toEqual(discardOnly);
});

it("Mastra の承認回収の応答は waiting_approval でも running でも検証を通る", async () => {
  const f = fixture({
    ...mastra,
    status: "waiting_approval",
    interruptReason: null,
    pending: { kind: "approval", interactionId: "pending", version: 1 },
  });
  const result = await f.invoke();
  assert(result?.ok);
  expect(result.value).toMatchObject({
    status: "found",
    originRoute: "mastra",
    runStatus: "waiting_approval",
    phase: "waiting_for_recovery",
    waitingFor: "approval",
  });
  assert(isAgentRunResumeResponse(statusCommand, result.value));
  expect(
    isAgentRunResumeResponse(statusCommand, {
      ...result.value,
      runStatus: "running",
    }),
  ).toBe(true);
});

it.each([
  ["running", null],
  ["running", "approval"],
  ["waiting_user", "user_question"],
  ["waiting_approval", "approval"],
  ["finalizing", null],
] as const)("Mastra の %s（%s）は破棄の対象にしない", async (status, kind) => {
  const f = fixture({
    ...mastra,
    ...(status === "finalizing" ? stop : {}),
    status,
    interruptReason: null,
    pending: kind && { kind, interactionId: "pending", version: 1 },
  });
  await expect(f.invoke()).resolves.toMatchObject(
    value("found", {
      originRoute: "mastra",
      runStatus: status,
      waitingFor: kind,
      phase: "waiting_for_recovery",
    }),
  );
  await expect(f.invoke(contentCommand, target)).resolves.toMatchObject(
    value("conflict", {
      reason: { kind: "fixed", code: "waiting_for_recovery" },
    }),
  );
  await expect(f.close()).resolves.toEqual(value("conflict"));
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
  expect(f.backend.agentRunFinishFinalizing).not.toHaveBeenCalled();
});

it.each([
  ["running", null, null],
  ["running", null, approval],
  ["finalizing", null, null],
  ["finalizing", 1, null],
  ["finalizing", 2, null],
] as const)(
  // 画面の消失などの中断でも、流し直し待ちを読めることは下の試験が固定する。
  "自 owner が追跡する %s を流し直しの版 %s で分類する（pending: %j）",
  async (status, replayVersion, pending) => {
    const f = fixture({
      ...(status === "finalizing" ? stop : {}),
      status,
      pending,
      interruptReason: null,
      ownedByCaller: true,
    });
    await f.recorder.start({
      senderId: 7,
      operationId: "turn",
      projectId: "project",
      chatSessionId: "chat",
      route: "legacy",
      userMessageId: "user",
      assistantMessageId: "assistant",
      providerId: "provider",
      modelId: "model",
      endpointHash: "hash",
    });
    if (replayVersion !== null) {
      f.backend.agentRunRecover.mockResolvedValue(
        JSON.stringify([
          {
            outcome: "recovered",
            results: [
              {
                runId: target.runId,
                version: replayVersion,
                outcome: "needs_stop_message_replay",
              },
            ],
          },
        ]),
      );
      await f.recover();
    }
    const statusResult = await f.invoke();
    const contentResult = await f.invoke(contentCommand, target);
    if (replayVersion === target.expectedVersion) {
      expect(statusResult).toMatchObject(
        value("found", { phase: "waiting_for_save_replay" }),
      );
      expect(contentResult).toEqual(
        value("found", {
          next: "finish_replay",
          scope: "user_only",
          userMessage: user,
          assistantMessage: null,
          stoppedAssistant: assistant,
        }),
      );
    } else {
      expect(statusResult).toEqual(value("none"));
      expect(contentResult).toEqual(value("conflict"));
      expect(f.backend.agentRunReadFinalizingOrigin).not.toHaveBeenCalled();
    }
  },
);

it.each([
  ["turn がない", { turn: undefined }],
  [
    "activeSceneId がない",
    { turn: { ...checkpoint.turn, activeSceneId: undefined } },
  ],
  [
    "effectiveSceneId が文字列でも null でもない",
    { turn: { ...checkpoint.turn, effectiveSceneId: 1 } },
  ],
  [
    "mentionedSceneIds がない",
    { turn: { ...checkpoint.turn, mentionedSceneIds: undefined } },
  ],
  [
    "mentionedCodexIds が文字列の配列でない",
    { turn: { ...checkpoint.turn, mentionedCodexIds: [1] } },
  ],
  [
    "commandInstruction がない",
    { turn: { ...checkpoint.turn, commandInstruction: undefined } },
  ],
  ["limits がない", { limits: undefined }],
  [
    "tokenBudget が数値でない",
    { limits: { ...checkpoint.limits, tokenBudget: "19200" } },
  ],
  [
    "maxToolCalls がない",
    { limits: { ...checkpoint.limits, maxToolCalls: undefined } },
  ],
  [
    "maxUserQuestions がない",
    { limits: { ...checkpoint.limits, maxUserQuestions: undefined } },
  ],
  ["counters がない", { counters: undefined }],
  ["counters が配列", { counters: [] }],
  ["conversation が配列でない", { conversation: {} }],
  ["phase がない", { phase: undefined }],
  ["question がない", { question: undefined }],
] as const)(
  "v1 の不備（%s）があれば再開候補にせず作者の発言を返す",
  async (_name, changes) => {
    const f = fixture();
    f.backend.agentRunReadResumeState.mockResolvedValue(
      JSON.stringify({
        ...f.readState,
        checkpoint: { ...checkpoint, ...changes },
      }),
    );
    const statusResult = await f.invoke();
    const contentResult = await f.invoke(contentCommand, target);
    expect(statusResult).toMatchObject(
      value("found", {
        phase: "not_resumable",
        resumable: false,
        contentAvailable: true,
        reason: { kind: "fixed", code: "checkpoint_invalid" },
      }),
    );
    expect(contentResult).toEqual(
      value("found", {
        next: "discard",
        scope: "user_only",
        userMessage: user,
        assistantMessage: null,
      }),
    );
  },
);

it.each([
  { status: "未知" },
  { notResumableReason: "未知" },
  { resumeBlockDetail: "未知" },
  { interruptReason: "未知" },
  { finalizingTargetStatus: "cancelled", finalizingTargetReason: "completed" },
  { checkpointBytes: 0 },
  { checkpointStep: 0 },
  { pending: { kind: "未知", interactionId: "i", version: 2 } },
  { status: "running", pending: { ...approval, kind: "user_question" } },
  { status: "waiting_approval", pending: null },
])("未知・矛盾のある行は unavailable（%j）", async (row) => {
  const f = fixture(row);
  await expect(f.invoke()).resolves.toEqual(
    value("unavailable", { runId: view.runId, version: view.version }),
  );
});

it.each([
  {
    ...checkpoint,
    origin: { ...checkpoint.origin, user: { ...user, id: "other" } },
  },
  { ...checkpoint, route: null },
  { ...checkpoint, v: "1" },
])(
  "控えの中身が不正なら、会話で依頼文を確認できた場合だけ破棄できる (%#)",
  async (payload) => {
    const f = fixture();
    f.backend.agentRunReadResumeState.mockResolvedValue(
      JSON.stringify({ ...f.readState, checkpoint: payload }),
    );
    const reference = { runId: view.runId, version: view.version };
    await expect(f.invoke()).resolves.toEqual(value("unavailable", reference));
    await expect(f.close()).resolves.toEqual(value("unavailable"));
    expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
    f.persistence(true);
    await expect(f.invoke()).resolves.toMatchObject(
      value("found", {
        ...reference,
        canDiscardUnreadable: true,
        contentAvailable: false,
      }),
    );
    await expect(f.close()).resolves.toEqual(value("discarded_unreadable"));
    expect(f.backend.agentRunDiscard).toHaveBeenCalledExactlyOnceWith({
      ...reference,
      replyOnly: true,
    });
  },
);

// 控えの起点も会話の依頼文も確かめられない場合は破棄しない。
it.each([
  [
    "既知版で作者の起点 ID が違う",
    {
      ...checkpoint,
      origin: { ...checkpoint.origin, user: { ...user, id: "other" } },
    },
    undefined,
  ],
  [
    "既知版で返答の起点 ID だけが違う",
    {
      ...checkpoint,
      origin: {
        ...checkpoint.origin,
        assistant: { ...checkpoint.origin.assistant, id: "other" },
      },
    },
    undefined,
  ],
  ["経路が欠けた", { ...checkpoint, route: null }, undefined],
  ["版の欄が壊れた", { ...checkpoint, v: "1" }, undefined],
  ["未知版", { ...checkpoint, v: 2 }, undefined],
  ["一時的な読み失敗", undefined, "秘密の読み失敗"],
  ["step と payload の矛盾", null, undefined],
] as const)(
  "%s 場合は content も close も何も破棄させない",
  async (_name, payload, error) => {
    const f = fixture();
    if (error)
      f.backend.agentRunReadResumeState.mockRejectedValue(new Error(error));
    else
      f.backend.agentRunReadResumeState.mockResolvedValue(
        JSON.stringify({ ...f.readState, checkpoint: payload }),
      );
    await expect(f.invoke(contentCommand, target)).resolves.toEqual(
      value("unavailable"),
    );
    await expect(
      f.invoke(closeCommand, { ...target, operationId: "close" }),
    ).resolves.toEqual(value("unavailable"));
    expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
  },
);

it.each([
  ["他 owner のロックが使用中", false, "AGENT_RUN_OWNER_LOCK_BUSY"],
  ["他 owner の最終活動から 30 分未満", false, "AGENT_RUN_ACTIVITY_TOO_RECENT"],
  ["他 owner の起点を読める", false, null],
  ["自 owner の未駆動 Run の起点を読める", true, null],
] as const)(
  "回収後の停止保存を照合する（%s）",
  async (_name, ownedByCaller, code) => {
    const f = fixture({ ...stop, ownedByCaller });
    if (ownedByCaller) {
      f.backend.agentRunRecover.mockResolvedValue("[]");
      f.backend.agentRunListOwned.mockResolvedValue(
        JSON.stringify([{ ...view, ...stop, ownedByCaller }]),
      );
      f.backend.agentRunRecoverFinalizing.mockResolvedValue(
        '{"outcome":"needs_stop_message_replay","runId":"run","version":2}',
      );
    }
    await f.recover();
    if (ownedByCaller)
      expect(f.backend.agentRunRecoverFinalizing).toHaveBeenCalledWith({
        runId: "run",
        version: 2,
        reason: "workspace_switched",
        userMessageComplete: false,
        assistantMessageComplete: false,
      });
    if (code)
      f.backend.agentRunReadFinalizingOrigin.mockRejectedValue(new Error(code));
    await expect(f.invoke()).resolves.toMatchObject(
      value("found", {
        runStatus: "finalizing",
        phase: code ? "waiting_for_recovery" : "waiting_for_save_replay",
      }),
    );
    await expect(f.invoke(contentCommand, target)).resolves.toEqual(
      code
        ? value("conflict", {
            reason: { kind: "fixed", code: "waiting_for_recovery" },
          })
        : value("found", {
            next: "finish_replay",
            scope: "user_only",
            userMessage: user,
            assistantMessage: null,
            stoppedAssistant: assistant,
          }),
    );
    expect(f.backend.agentRunReadFinalizingOrigin).toHaveBeenCalledTimes(2);
    expect(f.backend.agentRunReadFinalizingOrigin).toHaveBeenCalledWith({
      runId: "run",
      minActivityAgeSecs: 1800,
    });
    expect(f.backend.agentRunReadResumeState).not.toHaveBeenCalled();
    expect(f.backend.agentRunRecover).toHaveBeenCalledTimes(1);
  },
);

it("回収後に停止行だけ確認できても作者の発言は保存計画に残す", async () => {
  const f = fixture(stop);
  f.backend.agentRunReadTurnPersistence.mockResolvedValue(
    JSON.stringify({
      userMessageComplete: false,
      assistantMessageComplete: true,
      assistantContentPresent: false,
    }),
  );
  f.backend.agentRunListFinalizing.mockResolvedValue(
    JSON.stringify([
      {
        runId: "run",
        version: 2,
        ownedByCaller: false,
        originUserMessageId: user.id,
        originAssistantMessageId: assistant.id,
      },
    ]),
  );
  await f.recover();
  expect(f.backend.agentRunRecover).toHaveBeenCalledWith({
    minActivityAgeSecs: 1800,
    finalizingEvidence: [
      {
        runId: "run",
        version: 2,
        userMessageComplete: false,
        assistantMessageComplete: true,
      },
    ],
  });
  await expect(f.invoke(contentCommand, target)).resolves.toEqual(
    value("found", {
      next: "finish_replay",
      scope: "user_only",
      userMessage: user,
      assistantMessage: null,
      stoppedAssistant: assistant,
    }),
  );
});

it("停止保存でも Run の route が Mastra なら起点を読まない", async () => {
  const f = fixture({
    ...stop,
    route: "mastra",
    resumable: false,
    notResumableReason: "route_unsupported",
  });
  await f.recover();
  await expect(f.invoke()).resolves.toMatchObject(
    value("found", { originRoute: "mastra", phase: "waiting_for_recovery" }),
  );
  await expect(f.invoke(contentCommand, target)).resolves.toMatchObject(
    value("conflict", {
      reason: { kind: "fixed", code: "waiting_for_recovery" },
    }),
  );
  expect(f.backend.agentRunReadFinalizingOrigin).not.toHaveBeenCalled();
});

it("途中で版が変わった読みを返さない", async () => {
  const f = fixture();
  f.backend.agentRunGetRunView
    .mockResolvedValueOnce(JSON.stringify(view))
    .mockResolvedValueOnce(JSON.stringify({ ...view, version: 3 }));
  await expect(f.invoke(contentCommand, target)).resolves.toEqual(
    value("conflict"),
  );
});

it("本文の await 中に workspace が切り替われば作者本文も返さない", async () => {
  const f = fixture();
  f.backend.agentRunReadResumeState.mockImplementationOnce(async () => {
    f.switchAwayAndBack();
    return JSON.stringify(f.readState);
  });
  await expect(f.invoke(contentCommand, target)).resolves.toEqual(
    value("refused"),
  );
});

it.each([
  "Native 欠落",
  "不正 JSON",
  "不正な保存証拠",
  "保存証拠の矛盾",
  "期限超過",
])("%s を unavailable にし、後から本文を読まない", async (failure) => {
  vi.useFakeTimers();
  const f = fixture();
  let settle: (value: string) => void = () => {};
  switch (failure) {
    case "Native 欠落":
      Reflect.deleteProperty(f.backend, "agentRunReadTurnPersistence");
      break;
    case "不正 JSON":
      f.backend.agentRunReadTurnPersistence.mockResolvedValue("{");
      break;
    case "不正な保存証拠":
      f.backend.agentRunReadTurnPersistence.mockResolvedValue("{}");
      break;
    case "保存証拠の矛盾":
      f.backend.agentRunReadTurnPersistence.mockResolvedValue(
        '{"userMessageComplete":false,"assistantMessageComplete":false,"assistantContentPresent":true}',
      );
      break;
    case "期限超過":
      f.backend.agentRunReadTurnPersistence.mockImplementation(
        () =>
          new Promise((resolve) => {
            settle = resolve;
          }),
      );
      break;
  }
  const result = f.invoke(contentCommand, target);
  await vi.advanceTimersByTimeAsync(1001);
  await expect(result).resolves.toEqual(value("unavailable"));
  settle(
    '{"userMessageComplete":false,"assistantMessageComplete":false,"assistantContentPresent":false}',
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(f.backend.agentRunReadResumeState).not.toHaveBeenCalled();
});

it.each([
  ["真偽でない部分保存", false, "true"],
  ["部分保存と完全保存が同時", true, true],
])("%s を unavailable にする", async (_name, complete, partial) => {
  const f = fixture();
  f.backend.agentRunReadTurnPersistence.mockResolvedValue(
    JSON.stringify({
      userMessageComplete: false,
      assistantMessageComplete: complete,
      assistantContentPresent: false,
      assistantPartial: partial,
    }),
  );
  await expect(f.invoke(contentCommand, target)).resolves.toEqual(
    value("unavailable"),
  );
  expect(f.backend.agentRunReadResumeState).not.toHaveBeenCalled();
});

it("status は定義した欄だけを返し、content とログに別の本文を混ぜない", async () => {
  const f = fixture({
    pending: {
      kind: "user_question",
      interactionId: "q",
      version: 1,
      spec: "秘密の質問",
    },
  });
  const logs = (["warn", "error", "log", "info", "debug"] as const).map(
    (name) => vi.spyOn(console, name).mockImplementation(() => {}),
  );
  f.backend.agentRunReadResumeState.mockResolvedValue(
    JSON.stringify({
      ...f.readState,
      checkpoint: {
        ...checkpoint,
        origin: {
          user: { ...user, extra: "秘密の設定" },
          assistant: { ...assistant, content: "秘密の返答" },
        },
        conversation: [{ content: "秘密の tool 結果" }],
        question: "秘密の質問",
      },
    }),
  );
  await expect(f.invoke()).resolves.toEqual(
    value("found", {
      runId: "run",
      version: 2,
      runStatus: "interrupted",
      phase: "not_resumable",
      waitingFor: "user_question",
      resumable: false,
      resumeKind: null,
      contentAvailable: true,
      savedPendingDiscard: false,
      userMessageComplete: false,
      reason: { kind: "interrupt", code: "app_shutdown" },
    }),
  );
  await expect(f.invoke(contentCommand, target)).resolves.toEqual(
    value("found", {
      next: "discard",
      scope: "user_only",
      userMessage: user,
      assistantMessage: null,
    }),
  );
  expect(f.gate.assertInvoke).toHaveBeenCalledWith(statusCommand, {
    callerIdentity: { senderId: 7 },
  });
  expect(f.gate.assertInvoke).toHaveBeenCalledWith(contentCommand, {
    callerIdentity: { senderId: 7 },
  });
  expect(f.backend.agentRunReadTurnPersistence).toHaveBeenCalledWith({
    projectId: "project",
    chatSessionId: "chat",
    userMessageId: "user",
    assistantMessageId: "assistant",
  });
  f.backend.agentRunReadResumeState.mockRejectedValue(
    new Error("秘密の作者本文と秘密のパス"),
  );
  await expect(f.invoke()).resolves.toEqual(
    value("unavailable", { runId: view.runId, version: view.version }),
  );
  for (const log of logs) expect(log).not.toHaveBeenCalled();
});

function partialFixture(
  changes: Record<string, unknown> = {},
  phase = "batch",
) {
  const f = fixture({ ledgerEntryCount: 2, ...changes });
  f.lifecycle.deadlineMs = 5000;
  const state = {
    ...f.readState,
    checkpoint: {
      ...checkpoint,
      phase,
      injection: { items: [], unrecorded: false },
      counters: { ...checkpoint.counters, totalCalls: 1 },
      conversation: [
        {
          executionId: "read",
          text: "最初の文",
          thinkingBlocks: [{ type: "thinking", thinking: "思考の目印" }],
          toolUseIds: ["scene"],
          results: [
            {
              toolUseId: "scene",
              content: "結果の目印",
              summary: "要約の目印",
              tokensUsed: 3,
              isError: false,
              basis: [
                { sourceKind: "tree_node", sourceId: "scene", version: "1" },
              ],
            },
          ],
        },
        {
          executionId: "empty",
          text: "",
          thinkingBlocks: [],
          toolUseIds: [],
          results: [],
        },
        {
          executionId: "last",
          text: "次の文",
          thinkingBlocks: [],
          toolUseIds: ["pending"],
          results: [],
        },
      ],
      question:
        phase === "question"
          ? {
              toolUseId: "pending",
              spec: { questions: [{ question: "質問の目印" }] },
            }
          : null,
    },
    ledger: [
      ["read", "scene", "get_scene"],
      [
        "last",
        "pending",
        phase === "question" ? "ask_user" : "update_foreshadow",
      ],
    ].map(([executionId, toolCallId, name]) => ({
      executionId,
      toolCallId,
      name,
      canonicalArgs: { value: "引数の目印" },
      argsDigest: "digest",
      chatMessageId: assistant.id,
      mainOwnedProvenanceId: "",
      model: "model",
      capabilityState: "not_issued",
      executionState: "pending",
    })),
  };
  f.backend.agentRunReadResumeState.mockImplementation(async () =>
    JSON.stringify({
      ...state,
      checkpointDigest: sha256Hex(canonicalJson(state.checkpoint)),
    }),
  );
  const dbExecute = vi.fn(async () => '{"rows":[]}');
  const deps = {
    backend: { dbExecute, getAiSettings: vi.fn() },
    capabilities: new Map(),
  };
  f.persistence(true);
  return {
    ...f,
    state,
    dbExecute,
    content: () => f.invoke(contentCommand, target, undefined, deps),
    discard: (extra = {}) =>
      f.invoke(closeCommand, { ...closeRequest, ...extra }, undefined, deps),
  };
}

const onlyUser = value("found", {
  next: "discard",
  scope: "user_only",
  userMessage: user,
  assistantMessage: null,
});

it.each(["batch", "question", "approval", "blocked", "finalizing"])(
  "%s は応答の本文だけを順に返し、返答の保存前には閉じない",
  async (kind) => {
    const changes =
      kind === "blocked"
        ? { resumeBlockDetail: "model_unavailable" }
        : kind === "finalizing"
          ? {
              finalizingTargetStatus: "completed",
              finalizingTargetReason: "completed",
            }
          : kind === "approval" || kind === "question"
            ? {
                pending: {
                  interactionId: "pending",
                  version: 1,
                  kind: kind === "question" ? "user_question" : "approval",
                },
              }
            : {};
    const f = partialFixture(
      changes,
      kind === "question" || kind === "approval" ? kind : "batch",
    );
    await expect(f.invoke(contentCommand, target)).resolves.toEqual(onlyUser);
    await expect(f.content()).resolves.toEqual(
      value("found", {
        next: "discard",
        scope: "user_and_assistant",
        userMessage: user,
        assistantMessage: { ...assistant, content: "最初の文\n\n次の文" },
      }),
    );
    await expect(f.discard()).resolves.toEqual(value("needs_preserve"));
    expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
    f.dbExecute.mockClear();
    f.backend.agentRunReadTurnPersistence.mockResolvedValue(
      JSON.stringify({
        userMessageComplete: true,
        assistantMessageComplete: true,
        assistantContentPresent: true,
      }),
    );
    await expect(f.discard()).resolves.toEqual(value("discarded"));
    expect(f.dbExecute).not.toHaveBeenCalled();
  },
);

it.each([
  "hidden_source_read",
  "checkpoint_write_failed",
  "ledger_write_failed",
  "route_unsupported",
  "空白",
  "返答確定済み",
])("%s では現在値を照会しない", async (reason) => {
  const f = partialFixture(
    reason.includes("_")
      ? { resumable: false, notResumableReason: reason }
      : {},
  );
  if (reason === "空白")
    f.state.checkpoint.conversation.forEach((row) => (row.text = " \t"));
  if (reason === "返答確定済み") f.persistence(true, true);
  await expect(f.content()).resolves.toEqual(onlyUser);
  await expect(f.discard()).resolves.toEqual(value("discarded"));
  expect(f.dbExecute).not.toHaveBeenCalled();
});

it("応答前は依頼文の取得と破棄で判定の部品を読み込まない", async () => {
  const f = fixture();
  f.persistence(true);
  const load = vi.fn(() => {
    throw new Error("unexpected load");
  });
  vi.doMock("./agentRunPartialReply.js", load);
  onTestFinished(() => {
    vi.doUnmock("./agentRunPartialReply.js");
  });
  const deps = {
    backend: { dbExecute: f.backend.dbExecute, getAiSettings: vi.fn() },
    capabilities: new Map(),
  };
  await expect(
    f.invoke(contentCommand, target, undefined, deps),
  ).resolves.toEqual(onlyUser);
  await expect(
    f.invoke(closeCommand, closeRequest, undefined, deps),
  ).resolves.toEqual(value("discarded"));
  expect(load).not.toHaveBeenCalled();
});

it("履歴の切断では返答を判定しない", async () => {
  const f = partialFixture();
  f.backend.agentRunReadTurnPersistence.mockResolvedValue(
    JSON.stringify({
      userMessageComplete: false,
      assistantMessageComplete: false,
      assistantContentPresent: false,
      historyCutAllowed: true,
    }),
  );
  await expect(f.discard({ historyCutMessageId: "earlier" })).resolves.toEqual(
    value("discarded"),
  );
  expect(f.dbExecute).not.toHaveBeenCalled();
});

it.each(["読込失敗", "例外", "期限"])(
  "判定の%sでも依頼文を保存して破棄できる",
  async (reason) => {
    const f = partialFixture();
    const load = vi.fn(() => {
      throw new Error("load");
    });
    if (reason === "読込失敗") {
      vi.doMock("./agentRunPartialReply.js", load);
      onTestFinished(() => {
        vi.doUnmock("./agentRunPartialReply.js");
      });
    } else if (reason === "例外")
      f.dbExecute.mockRejectedValue(new ReadFailure("unavailable"));
    else {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "performance"],
      });
      f.dbExecute.mockImplementation(() => new Promise(() => {}));
    }
    for (const [read, expected] of [
      [f.content, onlyUser],
      [f.discard, value("discarded")],
    ] as const) {
      const result = read();
      if (reason === "期限") {
        await vi.dynamicImportSettled();
        await vi.advanceTimersByTimeAsync(5000);
      }
      await expect(result).resolves.toEqual(expected);
    }
    expect(reason === "読込失敗" ? load : f.dbExecute).toHaveBeenCalled();
  },
);

it.each(["refused", "conflict", "窓", "作品", "版"] as const)(
  "判定中の %s で依頼文も返さず閉じない",
  async (reason) => {
    for (const close of [false, true]) {
      const f = partialFixture();
      f.dbExecute.mockImplementation(async () => {
        if (reason === "refused" || reason === "conflict")
          throw new ReadFailure(reason);
        if (reason === "窓") f.win.isDestroyed.mockReturnValue(true);
        if (reason === "作品") f.switchAwayAndBack();
        if (reason === "版")
          f.backend.agentRunGetRunView.mockResolvedValue(
            JSON.stringify({ ...view, version: 3 }),
          );
        return '{"rows":[]}';
      });
      await expect(close ? f.discard() : f.content()).resolves.toEqual(
        value(
          reason === "版" || reason === "conflict" ? "conflict" : "refused",
        ),
      );
      expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
    }
  },
);

it("結果と未解決の質問があっても、作者の発言だけを保存して破棄する", async () => {
  const checkpointWithProgress = {
    ...checkpoint,
    phase: "question",
    conversation: [
      {
        executionId: "execution",
        text: "応答",
        thinkingBlocks: [],
        toolUseIds: ["tool", "ask"],
        results: [
          {
            toolUseId: "tool",
            content: "秘密の tool 結果",
            summary: "要約",
            isError: false,
            tokensUsed: 1,
          },
        ],
      },
    ],
    question: {
      toolUseId: "ask",
      spec: {
        questions: [
          {
            question: "秘密の質問",
            kind: "text",
            options: [],
            allowFreeText: true,
          },
        ],
      },
    },
  };
  const f = fixture({
    checkpointStep: 4,
    checkpointBytes: Buffer.byteLength(JSON.stringify(checkpointWithProgress)),
  });
  f.backend.agentRunReadResumeState.mockResolvedValue(
    JSON.stringify({ ...f.readState, checkpoint: checkpointWithProgress }),
  );
  await expect(f.invoke()).resolves.toEqual(
    value("found", {
      runId: "run",
      version: 2,
      runStatus: "interrupted",
      phase: "not_resumable",
      waitingFor: null,
      resumable: false,
      resumeKind: null,
      contentAvailable: true,
      savedPendingDiscard: false,
      userMessageComplete: false,
      reason: { kind: "interrupt", code: "app_shutdown" },
    }),
  );
  await expect(f.invoke(contentCommand, target)).resolves.toEqual(
    value("found", {
      next: "discard",
      scope: "user_only",
      userMessage: user,
      assistantMessage: null,
    }),
  );
  await expect(f.close()).resolves.toEqual(value("needs_preserve"));
  f.persistence(true);
  await expect(f.close()).resolves.toEqual(value("discarded"));
});

it("同じ path の workspace を recorder が切り替えたら本文を読まない", async () => {
  const f = fixture();
  f.backend.agentRunGetRunView.mockImplementationOnce(async () => {
    f.recorder.forgetAll();
    return JSON.stringify(view);
  });
  await expect(f.invoke(contentCommand, target)).resolves.toEqual(
    value("refused"),
  );
  expect(f.backend.agentRunReadResumeState).not.toHaveBeenCalled();
});

it("台帳の破損で起点を読めない回は返信だけを対象に破棄する", async () => {
  const f = fixture({ ledgerEntryCount: 1 });
  f.persistence(true);
  f.backend.agentRunReadResumeState.mockRejectedValue(
    new Error("AGENT_RUN_CHECKPOINT_INVALID"),
  );
  await expect(f.invoke()).resolves.toMatchObject(
    value("found", {
      phase: "not_resumable",
      contentAvailable: false,
      canDiscardUnreadable: true,
      reason: { kind: "fixed", code: "checkpoint_invalid" },
    }),
  );
  await expect
    .soft(f.invoke(contentCommand, target))
    .resolves.toEqual(value("unavailable"));
  await expect(f.close()).resolves.toEqual(value("discarded_unreadable"));
  expect(f.backend.agentRunDiscard).toHaveBeenCalledExactlyOnceWith({
    runId: view.runId,
    version: view.version,
    replyOnly: true,
  });
  expect(f.backend.agentRunFinishFinalizing).not.toHaveBeenCalled();
});

it("停止保存で作者の行が確認済みなら本文を返さない", async () => {
  const f = fixture(stop);
  await f.recover();
  f.backend.agentRunReadTurnPersistence.mockResolvedValue(
    JSON.stringify({
      userMessageComplete: true,
      assistantMessageComplete: false,
      assistantContentPresent: false,
    }),
  );
  await expect(f.invoke(contentCommand, target)).resolves.toEqual(
    value("found", {
      next: "finish_replay",
      scope: "none",
      userMessage: null,
      assistantMessage: null,
      stoppedAssistant: assistant,
    }),
  );
});

it("回収の証拠が古い版なら停止の起点を読まない", async () => {
  const f = fixture(stop);
  f.backend.agentRunRecover.mockResolvedValue(
    '[{"outcome":"recovered","results":[{"outcome":"needs_stop_message_replay","runId":"run","version":1}]}]',
  );
  await f.recover();
  await expect(f.invoke(contentCommand, target)).resolves.toEqual(
    value("conflict", {
      reason: { kind: "fixed", code: "waiting_for_recovery" },
    }),
  );
  expect(f.backend.agentRunReadFinalizingOrigin).not.toHaveBeenCalled();
});

it("assistant の元 ID がない旧い行は unavailable にする", async () => {
  const f = fixture({
    originAssistantMessageId: null,
    checkpointStep: 0,
    checkpointBytes: 0,
  });
  await expect(f.invoke()).resolves.toEqual(
    value("unavailable", { runId: view.runId, version: view.version }),
  );
  await expect(f.invoke(contentCommand, target)).resolves.toEqual(
    value("unavailable"),
  );
  expect(f.backend.agentRunReadTurnPersistence).not.toHaveBeenCalled();
  expect(f.backend.agentRunReadResumeState).not.toHaveBeenCalled();
});

it("回収待ちでも作者の行の保存証拠を返す", async () => {
  const f = fixture({ status: "running", interruptReason: null });
  f.backend.agentRunReadTurnPersistence.mockResolvedValue(
    JSON.stringify({
      userMessageComplete: true,
      assistantMessageComplete: false,
      assistantContentPresent: false,
    }),
  );
  await expect(f.invoke()).resolves.toMatchObject(
    value("found", {
      phase: "waiting_for_recovery",
      userMessageComplete: true,
      contentAvailable: false,
    }),
  );
  expect(f.backend.agentRunReadResumeState).not.toHaveBeenCalled();
});

const staleRunning = {
  status: "running",
  interruptReason: null,
  activityAt: "2026-12-03 03:00:00",
};
const waitingForRecovery = value("found", { phase: "waiting_for_recovery" });

function setRecoveryClock() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-03T03:30:00Z"));
}

function completeRecovery(f: ReturnType<typeof fixture>) {
  const recovered = { ...view, version: view.version + 1 };
  f.backend.agentRunGetUnfinishedForSession.mockResolvedValue(
    JSON.stringify(recovered),
  );
  f.backend.agentRunGetRunView.mockResolvedValue(JSON.stringify(recovered));
  f.backend.agentRunReadResumeState.mockResolvedValue(
    JSON.stringify({
      ...f.readState,
      status: recovered.status,
      version: recovered.version,
    }),
  );
  return "[]";
}

it.each([
  ["running", {}],
  [
    "waiting_user",
    {
      pending: { kind: "user_question", interactionId: "question", version: 1 },
    },
  ],
  [
    "waiting_approval",
    { pending: { kind: "approval", interactionId: "approval", version: 1 } },
  ],
  ["finalizing", stop],
] as const)(
  "下限に達した他 owner の %s を回収して状態を読み直す",
  async (status, changes) => {
    setRecoveryClock();
    const f = fixture({ ...staleRunning, ...changes, status });
    const retry = vi.spyOn(f.recorder, "recoverWorkspace");
    f.backend.agentRunRecover.mockImplementation(async () =>
      completeRecovery(f),
    );

    await expect(f.invoke()).resolves.toMatchObject(
      value("found", {
        version: view.version + 1,
        runStatus: "interrupted",
        phase: "resumable",
      }),
    );
    expect(retry).toHaveBeenCalledExactlyOnceWith({ minActivityAgeSecs: 1800 });
    expect(f.backend.agentRunGetUnfinishedForSession).toHaveBeenCalledTimes(2);
  },
);

it.each([
  ["下限の 1 秒前", { activityAt: "2026-12-03 03:00:01" }, "found"],
  ["活動時刻が不明", { activityAt: "不明" }, "found"],
  ["自 owner", { ownedByCaller: true }, "found"],
  ["終端済み", { status: "completed", terminalReason: "completed" }, "none"],
  ["interrupted", { status: "interrupted" }, "found"],
] as const)("%s の行からは回収を始めない", async (_name, changes, status) => {
  setRecoveryClock();
  const f = fixture({ ...staleRunning, ...changes });
  const retry = vi.spyOn(f.recorder, "recoverWorkspace");

  await expect(f.invoke()).resolves.toMatchObject(value(status));
  expect(retry).not.toHaveBeenCalled();
});

it.each([
  ["running", null],
  ["waiting_user", { kind: "user_question", interactionId: "q", version: 1 }],
  ["waiting_approval", approval],
] as const)(
  "保存済みの他 owner の %s は回収の下限を過ぎた後、専用の入口で破棄できる",
  async (status, pending) => {
    setRecoveryClock();
    const f = fixture({ ...staleRunning, status, pending });
    f.persistence(true);
    f.backend.agentRunRecover.mockResolvedValue("[]");
    const result = await f.invoke();
    assert(result?.ok);
    expect(result.value).toMatchObject({
      phase: "waiting_for_recovery",
      canDiscardUnfinished: true,
    });
    expect(result.value).not.toHaveProperty("activityAt");
    expect(isAgentRunResumeResponse(statusCommand, result.value)).toBe(true);
    await expect(f.close()).resolves.toEqual(value("discarded"));
    expect(f.backend.agentRunDiscardUnfinished).toHaveBeenCalledExactlyOnceWith(
      {
        runId: view.runId,
        version: view.version,
      },
    );
    expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
  },
);

it.each([
  ["未保存", {}, false],
  ["自 owner", { ownedByCaller: true }, true],
  ["保存中", stop, true],
] as const)(
  "%s の回収待ちは未完了の破棄を許さない",
  async (_, changes, saved) => {
    setRecoveryClock();
    const f = fixture({ ...staleRunning, ...changes });
    f.persistence(saved);
    f.backend.agentRunRecover.mockResolvedValue("[]");
    const result = await f.invoke();
    assert(result?.ok);
    expect(result.value).toMatchObject({ phase: "waiting_for_recovery" });
    expect(result.value).not.toHaveProperty("canDiscardUnfinished");
    await expect(f.close()).resolves.toMatchObject(value("conflict"));
    expect(f.backend.agentRunDiscardUnfinished).not.toHaveBeenCalled();
  },
);

it.each([
  ["下限前", { activityAt: "2026-12-03 03:00:01" }],
  ["活動時刻不明", { activityAt: null }],
] as const)(
  "%s でも、保存済みの他 owner の回は作者が破棄できる（活動時刻は問わない）",
  async (_, changes) => {
    setRecoveryClock();
    const f = fixture({ ...staleRunning, ...changes });
    f.persistence(true);
    f.backend.agentRunRecover.mockResolvedValue("[]");
    const result = await f.invoke();
    assert(result?.ok);
    expect(result.value).toMatchObject({
      phase: "waiting_for_recovery",
      canDiscardUnfinished: true,
    });
    await expect(f.close()).resolves.toEqual(value("discarded"));
    expect(f.backend.agentRunDiscardUnfinished).toHaveBeenCalledExactlyOnceWith(
      { runId: view.runId, version: view.version },
    );
  },
);

it("未完了の破棄は確認後も保存を照合し、履歴削除からは呼べない", async () => {
  setRecoveryClock();
  const f = fixture(staleRunning);
  f.persistence(true);
  await expect(f.invoke()).resolves.toMatchObject(
    value("found", { canDiscardUnfinished: true }),
  );
  await expect(
    f.close({ ...closeRequest, historyCutMessageId: user.id }),
  ).resolves.toEqual(value("conflict"));
  f.persistence(false);
  await expect(f.close()).resolves.toEqual(value("conflict"));
  expect(f.backend.agentRunDiscardUnfinished).not.toHaveBeenCalled();
});

it.each(["AGENT_RUN_OWNER_LOCK_BUSY", "AGENT_RUN_VERSION_OR_STATUS_MISMATCH"])(
  "未完了の破棄で %s は競合を返す",
  async (code) => {
    setRecoveryClock();
    const f = fixture(staleRunning);
    f.persistence(true);
    f.backend.agentRunDiscardUnfinished.mockRejectedValue(new Error(code));
    await expect(f.close()).resolves.toMatchObject(value("conflict"));
    expect(f.backend.agentRunDiscardUnfinished).toHaveBeenCalledOnce();
    expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
  },
);

async function retryBeforeFloor() {
  setRecoveryClock();
  const f = fixture(staleRunning);
  f.backend.agentRunRecover.mockResolvedValue("[]");
  const retry = vi.spyOn(f.recorder, "recoverWorkspace");
  await expect(f.invoke()).resolves.toMatchObject(waitingForRecovery);
  expect(retry).toHaveBeenCalledOnce();
  // 次に見る行は前回の回収開始の 1 分後に下限を迎える。
  f.backend.agentRunGetRunView.mockResolvedValue(
    JSON.stringify({
      ...view,
      ...staleRunning,
      activityAt: "2026-12-03 03:01:00",
    }),
  );
  return { f, retry };
}

it("回収開始の 1 分後が下限なら、下限の 1 秒後に間隔を待たず回収する", async () => {
  const { f, retry } = await retryBeforeFloor();
  await vi.advanceTimersByTimeAsync(61_000);
  await expect(f.invoke()).resolves.toMatchObject(waitingForRecovery);
  expect(retry).toHaveBeenCalledTimes(2);
  expect(retry).toHaveBeenLastCalledWith({ minActivityAgeSecs: 1800 });
});

it("下限直後の回収に合流し、その開始から 5 分間は再試行しない", async () => {
  const { f, retry } = await retryBeforeFloor();
  await vi.advanceTimersByTimeAsync(61_000);
  const recovery = deferred<string>();
  f.backend.agentRunRecover.mockReturnValueOnce(recovery.promise);
  const first = f.invoke();
  await vi.advanceTimersByTimeAsync(0);
  const second = f.invoke();
  await vi.advanceTimersByTimeAsync(0);
  expect.soft(retry).toHaveBeenCalledTimes(2);
  recovery.resolve("[]");
  await Promise.all([first, second]);
  expect(f.backend.agentRunGetUnfinishedForSession).toHaveBeenCalledTimes(6);
  await vi.advanceTimersByTimeAsync(299_999);
  await f.invoke();
  expect(retry).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2);
  await f.invoke();
  expect(retry).toHaveBeenCalledTimes(3);
});

it("前回の回収から間隔内で下限前なら回収を早めない", async () => {
  const { f, retry } = await retryBeforeFloor();
  await vi.advanceTimersByTimeAsync(59_999);
  await expect(f.invoke()).resolves.toMatchObject(waitingForRecovery);
  expect(retry).toHaveBeenCalledOnce();
});

it.each(["running", "waiting_approval", "interrupted"])(
  "直前まで活動していた旧 owner の承認待ちを閉じて読み直す（%s）",
  async (status) => {
    setRecoveryClock();
    const f = fixture({
      status,
      pending: approval,
      activityAt: "2026-12-03 03:29:59",
    });
    f.backend.agentRunRecover.mockImplementation(async () =>
      completeRecovery(f),
    );
    await expect(f.invoke()).resolves.toMatchObject(
      value("found", {
        version: 3,
        runStatus: "interrupted",
        waitingFor: null,
      }),
    );
    expect(f.backend.agentRunRecover).toHaveBeenCalledExactlyOnceWith({
      minActivityAgeSecs: 1800,
      finalizingEvidence: [],
    });
  },
);

it.each(["例外", "owner 失敗", "ほかの窓の lock"])(
  "承認の閉鎖が失敗しても、続きは出さず破棄だけ残す（%s）",
  async (failure) => {
    setRecoveryClock();
    const f = fixture({ pending: approval });
    if (failure === "例外")
      f.backend.agentRunRecover.mockRejectedValue(new Error());
    else if (failure === "owner 失敗")
      f.backend.agentRunRecover.mockResolvedValue('[{"outcome":"failed"}]');
    else f.backend.agentRunRecover.mockResolvedValue("[]");
    const read = f.invoke();
    await vi.advanceTimersByTimeAsync(1001);
    await expect(read).resolves.toMatchObject(
      value("found", {
        runStatus: "interrupted",
        phase: "not_resumable",
        resumable: false,
        resumeKind: null,
      }),
    );
  },
);

it("承認の閉鎖が期限を超えたら、今の読みは unavailable のまま（master と同じ）", async () => {
  setRecoveryClock();
  const f = fixture({ pending: approval });
  const pending = deferred<string>();
  f.backend.agentRunRecover.mockReturnValue(pending.promise);
  const read = f.invoke();
  await vi.advanceTimersByTimeAsync(1001);
  await expect(read).resolves.toMatchObject(value("unavailable"));
  expect(f.backend.agentRunReadResumeState).not.toHaveBeenCalled();
  pending.resolve("[]");
});

it("承認を閉じられない回は、再開できる候補でも続きを落とし、破棄だけ残す", () => {
  type Candidate = Parameters<typeof withheldResume>[0];
  const resumable = {
    status: "found",
    runId: "run",
    version: 2,
    runStatus: "interrupted",
    phase: "resumable",
    waitingFor: "approval",
    resumable: true,
    resumeKind: "batch_resume",
    contentAvailable: true,
    savedPendingDiscard: false,
    userMessageComplete: true,
    reason: null,
  } as Candidate;
  expect(withheldResume(resumable)).toMatchObject({
    runId: "run",
    version: 2,
    phase: "not_resumable",
    resumable: false,
    resumeKind: null,
    waitingFor: null,
    reason: null,
    contentAvailable: true,
  });
  expect(
    withheldResume({ ...resumable, originRoute: "mastra" } as Candidate),
  ).toMatchObject({ resumable: false, contentAvailable: false });
  const blocked = {
    ...resumable,
    phase: "blocked",
    resumable: false,
    resumeKind: null,
  } as Candidate;
  expect(withheldResume(blocked)).toBe(blocked);
});

it.each(["running", "interrupted"])(
  "保存済みの返答がある回は、承認を閉じて読み直しても続きから再開を出さない（開始 %s）",
  async (status) => {
    setRecoveryClock();
    const f = fixture({
      status,
      pending: approval,
      activityAt: "2026-12-03 03:29:59",
    });
    f.backend.agentRunReadTurnPersistence.mockResolvedValue(
      JSON.stringify({
        userMessageComplete: true,
        assistantMessageComplete: true,
        assistantContentPresent: true,
        assistantPartial: false,
      }),
    );
    f.backend.agentRunRecover.mockImplementation(async () =>
      completeRecovery(f),
    );
    await expect(f.invoke()).resolves.toMatchObject(
      value("found", {
        runStatus: "interrupted",
        waitingFor: null,
        phase: "saved_pending_discard",
        savedPendingDiscard: true,
        resumable: false,
        resumeKind: null,
      }),
    );
    // 閉じた後の版（3）で読み直した回に対して、続きの候補は破棄だけになる。
    await expect(
      f.invoke(contentCommand, { ...target, expectedVersion: 3 }),
    ).resolves.toMatchObject(value("found", { next: "discard" }));
  },
);

it("同じ束縛の再試行を間引き、開始から 5 分で再試行できる", async () => {
  setRecoveryClock();
  const f = fixture(staleRunning);
  const retry = vi.spyOn(f.recorder, "recoverWorkspace");
  f.backend.agentRunRecover.mockResolvedValue("[]");

  await expect(f.invoke()).resolves.toMatchObject(waitingForRecovery);
  expect(retry).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(299_999);
  await expect(f.invoke()).resolves.toMatchObject(waitingForRecovery);
  expect(retry).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await expect(f.invoke()).resolves.toMatchObject(waitingForRecovery);
  expect(retry).toHaveBeenCalledTimes(2);
});

it("同じ path に戻っても新しい束縛に間引きを引き継がない", async () => {
  setRecoveryClock();
  const f = fixture(staleRunning);
  const retry = vi.spyOn(f.recorder, "recoverWorkspace");
  f.backend.agentRunRecover.mockResolvedValue("[]");

  await expect(f.invoke()).resolves.toMatchObject(waitingForRecovery);
  expect(retry).toHaveBeenCalledTimes(1);
  f.recorder.forgetAll();
  f.switchAwayAndBack();
  await expect(f.invoke()).resolves.toMatchObject(waitingForRecovery);
  expect(retry).toHaveBeenCalledTimes(2);
});

it("並行する状態読みは回収を 1 回だけ共有して両方が読み直す", async () => {
  setRecoveryClock();
  const f = fixture(staleRunning);
  const retry = vi.spyOn(f.recorder, "recoverWorkspace");
  const recovery = deferred<string>();
  f.backend.agentRunRecover.mockReturnValue(recovery.promise);

  const first = f.invoke();
  await vi.advanceTimersByTimeAsync(0);
  const second = f.invoke();
  await vi.advanceTimersByTimeAsync(0);
  expect.soft(retry).toHaveBeenCalledTimes(1);
  recovery.resolve(completeRecovery(f));

  for (const result of await Promise.all([first, second])) {
    expect(result).toMatchObject(
      value("found", { runStatus: "interrupted", phase: "resumable" }),
    );
  }
});

it("後続が古い Run を読んだ後に先行の回収が完了しても、1 回読み直して新しい版を返す", async () => {
  setRecoveryClock();
  const f = fixture(staleRunning);
  const retry = vi.spyOn(f.recorder, "recoverWorkspace");
  const recovery = deferred<string>();
  f.backend.agentRunRecover.mockReturnValue(recovery.promise);
  const first = f.invoke();
  await vi.advanceTimersByTimeAsync(0);

  const persistence = deferred<string>();
  f.backend.agentRunReadTurnPersistence.mockReturnValueOnce(
    persistence.promise,
  );
  const second = f.invoke();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.backend.agentRunReadTurnPersistence).toHaveBeenCalledTimes(2);
  expect(f.backend.agentRunGetRunView).toHaveBeenCalledTimes(3);

  const recovered = value("found", {
    version: view.version + 1,
    runStatus: "interrupted",
    phase: "resumable",
  });
  recovery.resolve(completeRecovery(f));
  await expect(first).resolves.toMatchObject(recovered);
  persistence.resolve(
    '{"userMessageComplete":false,"assistantMessageComplete":false,"assistantContentPresent":false}',
  );

  await expect(second).resolves.toMatchObject(recovered);
  expect(retry).toHaveBeenCalledTimes(1);
  expect(f.backend.agentRunGetUnfinishedForSession).toHaveBeenCalledTimes(4);
});

it.each(["期限超過", "読取失敗"] as const)(
  "期限直前に回収が成功しても読み直しが%sなら回収前の状態を返す",
  async (failure) => {
    setRecoveryClock();
    const f = fixture(staleRunning);
    const recovery = deferred<string>();
    const reread = deferred<string>();
    f.backend.agentRunRecover.mockReturnValue(recovery.promise);

    const pending = f.invoke();
    await vi.advanceTimersByTimeAsync(f.lifecycle.deadlineMs - 1);
    expect(f.backend.agentRunRecover).toHaveBeenCalledTimes(1);
    const result = completeRecovery(f);
    f.backend.agentRunGetUnfinishedForSession.mockReturnValueOnce(
      reread.promise,
    );
    recovery.resolve(result);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.backend.agentRunGetUnfinishedForSession).toHaveBeenCalledTimes(2);

    if (failure === "期限超過") {
      await vi.advanceTimersByTimeAsync(1);
      reread.resolve("null");
    } else {
      reread.reject(new Error("読取失敗"));
    }
    await expect(pending).resolves.toMatchObject(
      value("found", {
        phase: "waiting_for_recovery",
        version: view.version,
        runStatus: "running",
      }),
    );
  },
);

it.each(["identity", "workspace の束縛"] as const)(
  "受付後に %s が失効したら回収を始めない",
  async (revoked) => {
    setRecoveryClock();
    const f = fixture(staleRunning);
    const retry = vi.spyOn(f.recorder, "recoverWorkspace");
    const now = Date.now();
    vi.spyOn(Date, "now").mockImplementationOnce(() => {
      // 回収の下限を判定した直後に失効を検出できるようにする。
      if (revoked === "identity")
        f.gate.isIssuedCallerIdentity.mockReturnValue(false);
      else f.switchAwayAndBack();
      return now;
    });

    await expect(f.invoke()).resolves.toEqual(value("refused"));
    expect(retry).not.toHaveBeenCalled();
  },
);

it.each(["Native の失敗", "対象 owner の回収失敗", "recorder の例外"] as const)(
  "%sでも回収前の状態を返す",
  async (failure) => {
    setRecoveryClock();
    const f = fixture(staleRunning);
    const retry = vi.spyOn(f.recorder, "recoverWorkspace");
    const error = new Error("秘密の作者本文");
    if (failure === "Native の失敗")
      f.backend.agentRunRecover.mockRejectedValue(error);
    else if (failure === "対象 owner の回収失敗")
      f.backend.agentRunRecover.mockResolvedValue('[{"outcome":"failed"}]');
    else
      retry.mockImplementation(() => {
        throw error;
      });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(f.invoke()).resolves.toMatchObject(waitingForRecovery);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(f.backend.agentRunGetUnfinishedForSession).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  },
);

it("回収の期限超過後も回収前の状態を返し、処理が残る間は再試行を重ねない", async () => {
  setRecoveryClock();
  const f = fixture(staleRunning);
  const retry = vi.spyOn(f.recorder, "recoverWorkspace");
  const recovery = deferred<string>();
  f.backend.agentRunRecover.mockReturnValue(recovery.promise);

  const first = f.invoke();
  await vi.advanceTimersByTimeAsync(f.lifecycle.deadlineMs);
  await expect(first).resolves.toMatchObject(waitingForRecovery);
  expect(retry).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(300_000);
  const second = f.invoke();
  await vi.advanceTimersByTimeAsync(f.lifecycle.deadlineMs);
  await expect(second).resolves.toMatchObject(waitingForRecovery);
  expect(retry).toHaveBeenCalledTimes(1);
  recovery.resolve("[]");
  await vi.advanceTimersByTimeAsync(0);
});

it("回収待ちの間に束縛が変わったら古い状態を返さない", async () => {
  setRecoveryClock();
  const f = fixture(staleRunning);
  const recovery = deferred<string>();
  f.backend.agentRunRecover.mockReturnValue(recovery.promise);

  const pending = f.invoke();
  await vi.advanceTimersByTimeAsync(0);
  expect.soft(f.backend.agentRunRecover).toHaveBeenCalledTimes(1);
  f.recorder.forgetAll();
  f.switchAwayAndBack();
  recovery.resolve("[]");

  await expect(pending).resolves.toEqual(value("refused"));
});

it("旗が閉じていれば下限に達した他 owner の行も回収しない", async () => {
  setRecoveryClock();
  const f = fixture(staleRunning);
  const retry = vi.spyOn(f.recorder, "recoverWorkspace");

  await expect(
    f.invoke(statusCommand, scope, { enabled: false }),
  ).resolves.toEqual(value("not_recording"));
  expect(retry).not.toHaveBeenCalled();
});

it("再開の依存が無ければ sender や Native に触れず unavailable を返す", async () => {
  const f = fixture();
  await expect(
    f.invoke(resumeCommand, {
      ...target,
      operationId: "resume",
      requestId: "request",
    }),
  ).resolves.toEqual(value("unavailable"));
  expect(f.eventSender).not.toHaveBeenCalled();
  for (const spy of Object.values(f.backend))
    expect(spy).not.toHaveBeenCalled();
});

it.each([
  ["none", false, "discarded"],
  ["none", true, "discarded"],
  ["user_only", false, "needs_preserve"],
  ["user_only", true, "discarded"],
] as const)(
  "破棄の保存範囲 %s、作者行 %s なら %s",
  async (saveScope, saved, status) => {
    const f = fixture(
      saveScope === "none" ? { checkpointStep: 0, checkpointBytes: 0 } : {},
    );
    f.persistence(saved);
    await expect(f.close()).resolves.toEqual(value(status));
    expect(f.backend.agentRunReadTurnPersistence).toHaveBeenLastCalledWith({
      projectId: scope.projectId,
      chatSessionId: scope.chatSessionId,
      userMessageId: user.id,
      assistantMessageId: assistant.id,
    });
    if (status === "discarded") {
      expect(f.backend.agentRunDiscard).toHaveBeenCalledExactlyOnceWith({
        runId: target.runId,
        version: target.expectedVersion,
      });
    } else {
      expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
    }
    expect(f.backend.agentRunFinishFinalizing).not.toHaveBeenCalled();
  },
);

const historyCutRequest = { ...closeRequest, historyCutMessageId: "cut" };

it.each([
  { name: "未保存の起点", saved: false, allowed: true, status: "discarded" },
  { name: "保存済みの起点", saved: true, allowed: true, status: "discarded" },
  {
    name: "対象の照合失敗",
    saved: true,
    allowed: false,
    status: "needs_preserve",
  },
  {
    name: "照合結果の欠落",
    saved: true,
    allowed: undefined,
    status: "unavailable",
  },
  {
    name: "照合結果の型違い",
    saved: true,
    allowed: "true",
    status: "unavailable",
  },
])(
  "履歴切断の close は $name で $status を返す",
  async ({ saved, allowed, status }) => {
    const f = fixture();
    const persistence = {
      userMessageComplete: saved,
      assistantMessageComplete: false,
      assistantContentPresent: false,
    };
    f.persistence(saved)
      .mockResolvedValueOnce(JSON.stringify(persistence))
      .mockResolvedValueOnce(
        JSON.stringify({ ...persistence, historyCutAllowed: allowed }),
      );

    await expect(f.close(historyCutRequest)).resolves.toEqual(value(status));
    expect(f.backend.agentRunReadTurnPersistence).toHaveBeenLastCalledWith({
      projectId: scope.projectId,
      chatSessionId: scope.chatSessionId,
      userMessageId: user.id,
      assistantMessageId: assistant.id,
      historyCutMessageId: "cut",
      originUserCreatedAt: user.createdAt,
    });
    if (status === "discarded") {
      expect(f.backend.agentRunDiscard).toHaveBeenCalledExactlyOnceWith({
        runId: target.runId,
        version: target.expectedVersion,
      });
    } else {
      expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
    }
    expect(f.backend.agentRunFinishFinalizing).not.toHaveBeenCalled();
  },
);

it.each([
  ["保存の流し直し待ち", stop, true],
  ["回収待ち", stop, false],
  ["版ずれ", { version: 3 }, false],
] as const)("履歴切断は%sなら書き込まない", async (_name, row, replay) => {
  const f = fixture(row);
  if (replay) await f.recover();
  f.persistence(true, true);
  await expect(f.close(historyCutRequest)).resolves.toEqual(value("conflict"));
  expect(f.backend.agentRunReadTurnPersistence).not.toHaveBeenCalledWith(
    expect.objectContaining({ historyCutMessageId: "cut" }),
  );
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
  expect(f.backend.agentRunFinishFinalizing).not.toHaveBeenCalled();
});

it("履歴切断の照合中に版が進めば破棄しない", async () => {
  const f = fixture();
  f.persistence(false)
    .mockResolvedValueOnce(
      '{"userMessageComplete":false,"assistantMessageComplete":false,"assistantContentPresent":false}',
    )
    .mockImplementationOnce(async () => {
      f.backend.agentRunGetRunView.mockResolvedValue(
        JSON.stringify({ ...view, version: view.version + 1 }),
      );
      return '{"userMessageComplete":false,"assistantMessageComplete":false,"assistantContentPresent":false,"historyCutAllowed":true}';
    });
  await expect(f.close(historyCutRequest)).resolves.toEqual(value("conflict"));
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
  expect(f.backend.agentRunFinishFinalizing).not.toHaveBeenCalled();
});

it("旗が閉じていれば履歴切断の close も Native に触れない", async () => {
  const f = fixture();
  await expect(
    f.invoke(closeCommand, historyCutRequest, { enabled: false }),
  ).resolves.toEqual(value("not_recording"));
  for (const spy of Object.values(f.backend))
    expect(spy).not.toHaveBeenCalled();
});

it.each([
  ["checkpoint なし", { checkpointStep: 0, checkpointBytes: 0 }],
  [
    "コピーから復元",
    { resumable: false, notResumableReason: "restored_from_copy" },
  ],
] as const)(
  "本文がないと確定していれば保存なしで破棄できる（%s）",
  async (_name, row) => {
    const f = fixture(row);
    await expect(f.invoke(contentCommand, target)).resolves.toEqual(
      value("found", {
        next: "discard",
        scope: "none",
        userMessage: null,
        assistantMessage: null,
      }),
    );
    await expect(f.close()).resolves.toEqual(value("discarded"));
    expect(f.backend.agentRunReadResumeState).not.toHaveBeenCalled();
    expect(f.backend.agentRunDiscard).toHaveBeenCalledExactlyOnceWith({
      runId: target.runId,
      version: target.expectedVersion,
    });
  },
);

it.each([
  [false, "行なし", false, "needs_preserve"],
  [true, "行なし", false, "needs_preserve"],
  [false, "空の予約行", false, "needs_preserve"],
  [true, "空の予約行", false, "needs_preserve"],
  [false, "停止行", true, "needs_preserve"],
  [true, "停止行", true, "finished"],
] as const)(
  "停止の流し直しで作者行 %s、assistant が %s",
  async (saved, _kind, complete, status) => {
    const f = fixture(stop);
    await f.recover();
    f.persistence(saved, complete);
    await expect(f.close()).resolves.toEqual(value(status));
    if (status === "finished") {
      expect(
        f.backend.agentRunFinishFinalizing,
      ).toHaveBeenCalledExactlyOnceWith({
        runId: target.runId,
        version: target.expectedVersion,
        minActivityAgeSecs: 1800,
      });
    } else {
      expect(f.backend.agentRunFinishFinalizing).not.toHaveBeenCalled();
    }
    expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
  },
);

it("保存計画を取得した後に作者行が消えれば破棄しない", async () => {
  const f = fixture();
  f.persistence(true);
  await expect(f.invoke(contentCommand, target)).resolves.toMatchObject(
    value("found", { scope: "user_only" }),
  );
  f.persistence(false);
  await expect(f.close()).resolves.toEqual(value("needs_preserve"));
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
});

it("同じ close で最初の照会後に作者行が消えれば保存を求めて破棄しない", async () => {
  const f = fixture();
  f.persistence(false).mockResolvedValueOnce(
    '{"userMessageComplete":true,"assistantMessageComplete":false,"assistantContentPresent":false}',
  );
  await expect(f.close()).resolves.toEqual(value("needs_preserve"));
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
});

it.each([
  ["会話の連鎖削除で消失", null],
  ["別の版に更新", { ...view, version: view.version + 1 }],
] as const)(
  "終端直前の保存照会で Run が変われば競合を返す（%s）",
  async (_name, current) => {
    const f = fixture();
    f.persistence(false)
      .mockResolvedValueOnce(
        '{"userMessageComplete":true,"assistantMessageComplete":false,"assistantContentPresent":false}',
      )
      .mockImplementationOnce(async () => {
        f.backend.agentRunGetRunView.mockResolvedValue(JSON.stringify(current));
        return '{"userMessageComplete":false,"assistantMessageComplete":false,"assistantContentPresent":false}';
      });
    await expect(f.close()).resolves.toEqual(value("conflict"));
    expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
    expect(f.backend.agentRunFinishFinalizing).not.toHaveBeenCalled();
  },
);

it("流し直しの保存範囲が none でも終端直前に作者行が欠ければ閉じない", async () => {
  const f = fixture(stop);
  await f.recover();
  f.persistence(false, true).mockResolvedValueOnce(
    '{"userMessageComplete":true,"assistantMessageComplete":true,"assistantContentPresent":false}',
  );
  await expect(f.close()).resolves.toEqual(value("needs_preserve"));
  expect(f.backend.agentRunFinishFinalizing).not.toHaveBeenCalled();
});

it("流し直しで作者行が保存済みでも返答が部分保存なら閉じない", async () => {
  const f = fixture(stop);
  await f.recover();
  f.backend.agentRunReadTurnPersistence.mockResolvedValue(
    JSON.stringify({
      userMessageComplete: true,
      assistantMessageComplete: false,
      assistantContentPresent: true,
      assistantPartial: true,
    }),
  );
  await expect(f.close()).resolves.toEqual(value("needs_preserve"));
  expect(f.backend.agentRunFinishFinalizing).not.toHaveBeenCalled();
});

it("申告された scope と保存の真偽を拒み Native に触れない", async () => {
  const f = fixture();
  for (const extra of [
    { scope: "none" },
    { userMessageComplete: true },
    { assistantMessageComplete: true },
  ]) {
    await expect(f.close({ ...closeRequest, ...extra })).resolves.toEqual(
      value("invalid"),
    );
  }
  expect(f.eventSender).not.toHaveBeenCalled();
  for (const spy of Object.values(f.backend))
    expect(spy).not.toHaveBeenCalled();
});

it("旗が閉じていれば入力も送信元も読まない", async () => {
  const f = fixture();
  const ownKeys = vi.fn(() => {
    throw new Error("入力に触れた");
  });
  const input = new Proxy(closeRequest, { ownKeys });
  await expect(
    f.invoke(closeCommand, input, { enabled: false }),
  ).resolves.toEqual(value("not_recording"));
  expect(ownKeys).not.toHaveBeenCalled();
  expect(f.eventSender).not.toHaveBeenCalled();
  expect(f.lifecycle.workspaceMatches).not.toHaveBeenCalled();
  expect(f.gate.issueCallerIdentity).not.toHaveBeenCalled();
  for (const spy of Object.values(f.backend))
    expect(spy).not.toHaveBeenCalled();
});

it("close 固有の認可で拒否されたら Native に触れない", async () => {
  const f = fixture();
  f.gate.assertInvoke.mockImplementation((...args: unknown[]) => {
    if (args[0] === closeCommand) throw new Error("拒否");
  });
  await expect(f.close()).resolves.toEqual(value("refused"));
  for (const spy of Object.values(f.backend))
    expect(spy).not.toHaveBeenCalled();
});

it.each([
  ["版の不一致", { version: 3 }],
  ["駆動中", { status: "running", interruptReason: null, ownedByCaller: true }],
  [
    "別の終端予定",
    {
      ...stop,
      finalizingTargetStatus: "completed",
      finalizingTargetReason: "completed",
    },
  ],
  ["流し直し待ちになる前", stop],
  ["既に終端", { status: "discarded", terminalReason: "discarded_by_author" }],
  ["対象の消失", null],
] as const)("%s なら競合を返して終端を書かない", async (_name, changes) => {
  const f = fixture(changes ?? {});
  if (!changes) f.backend.agentRunGetRunView.mockResolvedValue("null");
  f.persistence(true, true);
  await expect(f.close()).resolves.toEqual(value("conflict"));
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
  expect(f.backend.agentRunFinishFinalizing).not.toHaveBeenCalled();
});

it("起点が読めない停止は両行があっても終端を書かない", async () => {
  const f = fixture(stop);
  await f.recover();
  f.persistence(true, true);
  f.backend.agentRunReadFinalizingOrigin.mockResolvedValue("null");
  await expect(f.close()).resolves.toEqual(value("unavailable"));
  expect(f.backend.agentRunFinishFinalizing).not.toHaveBeenCalled();
});

it.each([
  ["起点照合のロック", "read", "AGENT_RUN_OWNER_LOCK_BUSY"],
  ["起点照合の活動時刻", "read", "AGENT_RUN_ACTIVITY_TOO_RECENT"],
  ["終端のロック", "write", "AGENT_RUN_OWNER_LOCK_BUSY"],
  ["終端の活動時刻", "write", "AGENT_RUN_ACTIVITY_TOO_RECENT"],
] as const)(
  "他 owner の%sで拒まれたら回収待ちを返す",
  async (_name, phase, code) => {
    const f = fixture(stop);
    await f.recover();
    f.persistence(true, true);
    if (phase === "read") {
      f.backend.agentRunReadFinalizingOrigin.mockRejectedValue(new Error(code));
    } else if (code === "AGENT_RUN_ACTIVITY_TOO_RECENT") {
      f.backend.agentRunFinishFinalizing.mockResolvedValue(
        JSON.stringify({
          runId: target.runId,
          version: target.expectedVersion,
          outcome: "skipped",
          reason: code,
        }),
      );
    } else {
      f.backend.agentRunFinishFinalizing.mockRejectedValue(new Error(code));
    }
    await expect(f.close()).resolves.toEqual(
      value("conflict", { reason: "waiting_for_recovery" }),
    );
    expect(f.backend.agentRunFinishFinalizing).toHaveBeenCalledTimes(
      phase === "read" ? 0 : 1,
    );
  },
);

it("Native の CAS に負けたら競合を返す", async () => {
  const f = fixture();
  f.persistence(true);
  f.backend.agentRunDiscard.mockRejectedValue(
    new Error("AGENT_RUN_VERSION_OR_STATUS_MISMATCH"),
  );
  await expect(f.close()).resolves.toEqual(value("conflict"));
});

it.each(["保存証拠の読取エラー", "不正な保存証拠", "不正な終端応答"])(
  "%s を unavailable にする",
  async (failure) => {
    const f = fixture();
    f.persistence(true);
    if (failure === "保存証拠の読取エラー") {
      f.backend.agentRunReadTurnPersistence.mockRejectedValue(
        new Error("読取失敗"),
      );
    } else if (failure === "不正な保存証拠") {
      f.backend.agentRunReadTurnPersistence.mockResolvedValue("{}");
    } else {
      f.backend.agentRunDiscard.mockResolvedValue(
        JSON.stringify({
          runId: target.runId,
          version: 3,
          status: "cancelled",
        }),
      );
    }
    await expect(f.close()).resolves.toEqual(value("unavailable"));
    expect(f.backend.agentRunDiscard).toHaveBeenCalledTimes(
      failure === "不正な終端応答" ? 1 : 0,
    );
  },
);

it.each(["close", "別の操作"])(
  "同時の close を直列化し後続を再照合する（%s）",
  async (operationId) => {
    vi.useFakeTimers();
    const f = fixture();
    f.persistence(true);
    const write = deferred<string>();
    f.backend.agentRunDiscard.mockReturnValue(write.promise);
    const first = f.close();
    const second = f.close({ ...closeRequest, operationId });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.backend.agentRunDiscard).toHaveBeenCalledTimes(1);
    f.backend.agentRunGetRunView.mockResolvedValue(
      JSON.stringify({
        ...view,
        version: 3,
        status: "discarded",
        terminalReason: "discarded_by_author",
      }),
    );
    write.resolve(
      JSON.stringify({ runId: target.runId, version: 3, status: "discarded" }),
    );
    await expect(first).resolves.toEqual(value("discarded"));
    await expect(second).resolves.toEqual(value("conflict"));
    await expect(f.close()).resolves.toEqual(value("conflict"));
    expect(f.backend.agentRunDiscard).toHaveBeenCalledTimes(1);
  },
);

it("保存証拠を待つ間に切替が始まれば終端を書かない", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const evidence = deferred<string>();
  f.backend.agentRunReadTurnPersistence.mockReturnValue(evidence.promise);
  const result = f.close();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.backend.agentRunReadTurnPersistence).toHaveBeenCalled();
  const switching = f.recorder.beginSwitch("workspace_switched");
  evidence.resolve(
    '{"userMessageComplete":true,"assistantMessageComplete":false,"assistantContentPresent":false}',
  );
  await expect(result).resolves.toEqual(value("conflict"));
  const lease = await switching;
  await expect(f.close()).resolves.toEqual(value("conflict"));
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
  await lease.resume(false);
});

it("読みが期限を過ぎた close は証拠が後着しても終端を書かない", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const evidence = deferred<string>();
  f.backend.agentRunReadTurnPersistence.mockReturnValue(evidence.promise);
  const result = f.close();
  await vi.advanceTimersByTimeAsync(1001);
  await expect(result).resolves.toEqual(value("unavailable"));
  evidence.resolve(
    '{"userMessageComplete":true,"assistantMessageComplete":false,"assistantContentPresent":false}',
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
});

it("応答期限を過ぎた終端書き込みも切替が完了まで待つ", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.persistence(true);
  const write = deferred<string>();
  f.backend.agentRunDiscard.mockReturnValue(write.promise);
  const result = f.close();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.backend.agentRunDiscard).toHaveBeenCalledTimes(1);
  const done = vi.fn();
  const switching = f.recorder
    .beginSwitch("workspace_switched")
    .then((lease) => {
      done();
      return lease;
    });
  await vi.advanceTimersByTimeAsync(1001);
  await expect(result).resolves.toEqual(value("unavailable"));
  expect(done).not.toHaveBeenCalled();
  write.resolve(
    JSON.stringify({ runId: target.runId, version: 3, status: "discarded" }),
  );
  const lease = await switching;
  expect(done).toHaveBeenCalledOnce();
  await lease.resume(true);
});

it("先行の close を待つ間に期限を過ぎた後続は読みも書きもしない", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.persistence(true);
  const write = deferred<string>();
  f.backend.agentRunDiscard.mockReturnValue(write.promise);
  const first = f.close();
  await vi.advanceTimersByTimeAsync(0);
  const reads = f.backend.agentRunGetRunView.mock.calls.length;
  const second = f.close({ ...closeRequest, operationId: "後続" });
  await vi.advanceTimersByTimeAsync(1001);
  await expect(first).resolves.toEqual(value("unavailable"));
  await expect(second).resolves.toEqual(value("unavailable"));
  write.reject(new Error("AGENT_RUN_VERSION_OR_STATUS_MISMATCH"));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.backend.agentRunGetRunView).toHaveBeenCalledTimes(reads);
  expect(f.backend.agentRunDiscard).toHaveBeenCalledTimes(1);
});

it("台帳が空でなければ応答前の再開候補にしない", async () => {
  const f = fixture({ ledgerEntryCount: 1 });
  f.backend.agentRunReadResumeState.mockResolvedValue(
    JSON.stringify({
      ...f.readState,
      ledger: [{ input: "秘密の tool 引数" }],
    }),
  );
  await expect(f.invoke()).resolves.toMatchObject(
    value("found", {
      phase: "not_resumable",
      resumable: false,
      contentAvailable: true,
    }),
  );
});

it("中断で停止の保存が未完だった自 owner の Run は流し直して閉じられる", async () => {
  const f = fixture({
    ...stop,
    status: "finalizing",
    interruptReason: null,
    ownedByCaller: true,
  });
  await f.recorder.start({
    senderId: 7,
    operationId: "turn",
    projectId: "project",
    chatSessionId: "chat",
    route: "legacy",
    userMessageId: "user",
    assistantMessageId: "assistant",
    providerId: "provider",
    modelId: "model",
    endpointHash: "hash",
  });
  f.backend.agentRunRecoverFinalizing.mockResolvedValue(
    JSON.stringify({
      outcome: "needs_stop_message_replay",
      runId: target.runId,
      version: target.expectedVersion,
    }),
  );
  await f.recorder.interrupt(
    { senderId: 7, operationId: "turn", projectId: "project" },
    "renderer_lost",
  );

  expect(await f.invoke()).toMatchObject(
    value("found", { phase: "waiting_for_save_replay" }),
  );
  f.persistence(true, true);
  await expect(f.close()).resolves.toEqual(value("finished"));
  expect(f.backend.agentRunFinishFinalizing).toHaveBeenCalledExactlyOnceWith({
    runId: target.runId,
    version: target.expectedVersion,
  });
  const lease = await f.recorder.beginSwitch("workspace_switched");
  expect(f.backend.agentRunRecoverFinalizing).toHaveBeenCalledTimes(1);
  await lease.resume(true);
});
