import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { buildInitialAgentRunCheckpoint } from "./agentRunCheckpoint.js";
import { dispatchAgentRunInvoke } from "./agentRunLifecycleIpc.js";
import { createAgentRunRecorder } from "./agentRunRecorder.js";
import type { ProfileEgressGate } from "./profileEgress.js";

const { getWindow } = vi.hoisted(() => ({ getWindow: vi.fn() }));
vi.mock("./windows.js", () => ({ getWindow }));
vi.mock("electron", () => ({ dialog: {} }));

const statusCommand = "agent_run_interrupted_status";
const contentCommand = "agent_run_interrupted_content";
const scope = {
  projectId: "project",
  chatSessionId: "chat",
  expectedWorkspacePath: "/秘密のパス",
};
const target = { ...scope, runId: "run", expectedVersion: 2 };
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
    agentRunGetUnfinishedForSession: vi.fn().mockResolvedValue(reply(row)),
    agentRunGetRunView: vi.fn().mockResolvedValue(reply(row)),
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
  ) =>
    dispatchAgentRunInvoke(
      command,
      input,
      event,
      config,
      gate as unknown as ProfileEgressGate,
    );
  const recover = () => recorder.recoverWorkspace({ minActivityAgeSecs: 1800 });
  const switchAwayAndBack = () => {
    path = "/B";
    binding = "B-1";
    path = scope.expectedWorkspacePath;
    binding = "A-2";
  };
  return {
    backend,
    eventSender,
    gate,
    invoke,
    lifecycle,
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
  ["a", {}, {}, "resumable", true, true],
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
  ],
  [
    "作者の行だけ保存",
    {},
    { userMessageComplete: true },
    "resumable",
    true,
    true,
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
  ],
  [
    "旧 step=0",
    { checkpointStep: 0, checkpointBytes: 0 },
    {},
    "not_resumable",
    false,
    false,
  ],
  [
    "再開不可でも作者本文は残る",
    { resumable: false, notResumableReason: "hidden_source_read" },
    {},
    "not_resumable",
    true,
    false,
  ],
  [
    "d 門の印",
    { resumeBlockDetail: "model_unavailable" },
    {},
    "blocked",
    true,
    false,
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
  ],
  [
    "承認 pending",
    { pending: { kind: "approval", interactionId: "approval", version: 1 } },
    {},
    "not_resumable",
    true,
    false,
  ],
  [
    "他 owner の非終端",
    { status: "running", interruptReason: null },
    {},
    "waiting_for_recovery",
    false,
    false,
  ],
  ["未回収の停止保存", stop, {}, "waiting_for_recovery", false, false],
] as const)(
  "%s を分類する",
  async (_name, row, persistence, phase, contentAvailable, resumable) => {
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
        savedPendingDiscard: phase === "saved_pending_discard",
        waitingFor: "pending" in row ? row.pending.kind : null,
        userMessageComplete: "userMessageComplete" in persistence,
      }),
    );
    expect(f.backend.agentRunRecover).not.toHaveBeenCalled();
  },
);

it.each([
  ["対象なし", null],
  ["終端済み", { ...view, status: "completed", terminalReason: "completed" }],
  [
    "Mastra",
    {
      ...view,
      route: "mastra",
      resumable: false,
      notResumableReason: "route_unsupported",
    },
  ],
])("%s の status は none", async (_name, row) => {
  const f = fixture();
  f.backend.agentRunGetUnfinishedForSession.mockResolvedValue(
    JSON.stringify(row),
  );
  f.backend.agentRunGetRunView.mockResolvedValue(JSON.stringify(row));
  await expect(f.invoke()).resolves.toEqual(value("none"));
  expect(f.backend.agentRunReadResumeState).not.toHaveBeenCalled();
});

it.each([
  ["running", null],
  ["finalizing", null],
  ["finalizing", 1],
  ["finalizing", 2],
] as const)(
  // 画面の消失などの中断でも、流し直し待ちを読めることは下の試験が固定する。
  "自 owner が追跡する %s を流し直しの版 %s で分類する",
  async (status, replayVersion) => {
    const f = fixture({
      ...(status === "finalizing" ? stop : {}),
      status,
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
])("未知・矛盾のある行は unavailable（%j）", async (row) => {
  const f = fixture(row);
  await expect(f.invoke()).resolves.toEqual(value("unavailable"));
});

it.each([
  ["確定した破損", undefined, "AGENT_RUN_CHECKPOINT_INVALID", "found"],
  [
    "既知版で origin ID が違う",
    {
      ...checkpoint,
      origin: { ...checkpoint.origin, user: { ...user, id: "other" } },
    },
    undefined,
    "found",
  ],
  ["未知版", { ...checkpoint, v: 2 }, undefined, "unavailable"],
  ["一時的な読み失敗", undefined, "秘密の読み失敗", "unavailable"],
  ["step と payload の矛盾", null, undefined, "unavailable"],
] as const)(
  "%s の content を安全側に分類する",
  async (_name, payload, error, expected) => {
    const f = fixture();
    if (error)
      f.backend.agentRunReadResumeState.mockRejectedValue(new Error(error));
    else
      f.backend.agentRunReadResumeState.mockResolvedValue(
        JSON.stringify({ ...f.readState, checkpoint: payload }),
      );
    await expect(f.invoke(contentCommand, target)).resolves.toEqual(
      value(
        expected,
        expected === "found"
          ? {
              scope: "none",
              next: "discard",
              userMessage: null,
              assistantMessage: null,
            }
          : {},
      ),
    );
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
  await expect(f.invoke()).resolves.toEqual(value("none"));
  await expect(f.invoke(contentCommand, target)).resolves.toEqual(
    value("conflict"),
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
  await expect(f.invoke()).resolves.toEqual(value("unavailable"));
  for (const log of logs) expect(log).not.toHaveBeenCalled();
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

it("既知の破損は再開不可・保存用本文なしで表示する", async () => {
  const f = fixture();
  f.backend.agentRunReadResumeState.mockRejectedValue(
    new Error("AGENT_RUN_CHECKPOINT_INVALID"),
  );
  await expect(f.invoke()).resolves.toMatchObject(
    value("found", {
      phase: "not_resumable",
      contentAvailable: false,
      reason: { kind: "fixed", code: "checkpoint_invalid" },
    }),
  );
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
  await expect(f.invoke()).resolves.toEqual(value("unavailable"));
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

it.each([
  ["agent_run_close_after_preserve", { ...target, operationId: "close" }],
  [
    "agent_run_resume",
    { ...target, operationId: "resume", requestId: "request" },
  ],
] as const)("%s は旗が開いていても殻の応答を返す", async (command, request) => {
  const f = fixture();
  await expect(f.invoke(command, request)).resolves.toEqual(
    value("not_recording"),
  );
  expect(f.eventSender).not.toHaveBeenCalled();
  for (const spy of Object.values(f.backend))
    expect(spy).not.toHaveBeenCalled();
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

it("中断の処理が停止の保存の未完を返した追跡中の Run は、流し直し待ちとして読める", async () => {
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
});
