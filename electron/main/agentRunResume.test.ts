import { EventEmitter } from "node:events";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { AGENT_RUN_NOTIFY_COMMAND } from "../shared/agentRunLifecycleWire.js";
import { AGENT_RUN_RESUME_COMMANDS } from "../shared/agentRunResumeWire.js";
import {
  IPC,
  type Envelope,
  type NapiBackendLike,
} from "../shared/ipcContract.js";
import { deferred } from "../test-fixtures/deferred.js";
import { buildInitialAgentRunCheckpoint } from "./agentRunCheckpoint.js";
import { dispatchAgentRunInvoke } from "./agentRunLifecycleIpc.js";
import { canonicalJson, sha256Hex } from "./mainGrant.js";
import { revokeAgentRunCapabilities } from "./agentRunResume.js";
import { createAgentRunRecording } from "./agentRunRecording.js";
import { createAgentRunStartBindingResolver } from "./agentRunStartBinding.js";
import { registerIpcRouter } from "./ipc.js";

const { getWindow, handle } = vi.hoisted(() => ({
  getWindow: vi.fn(),
  handle:
    vi.fn<
      (
        channel: string,
        invoke: (
          event: { sender: unknown },
          cmd: string,
          args: unknown,
        ) => Promise<Envelope>,
      ) => void
    >(),
}));
vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: () => null },
  ipcMain: { handle },
}));
vi.mock("./shellCommands.js", () => ({
  buildShellCommandHandlers: () => ({}),
  registerShellBridgeHandlers: () => {},
}));
vi.mock("./windows.js", () => ({
  getWindow,
  openPanelWindow: vi.fn(),
  focusPanelWindow: vi.fn(),
  hasPanelWindow: vi.fn(),
}));

const request = {
  projectId: "project",
  chatSessionId: "chat",
  expectedWorkspacePath: "/workspace",
  operationId: "new-operation",
  runId: "run",
  expectedVersion: 4,
  requestId: "request",
};
const w0 = {
  userCreatedAt: "2026-12-04T01:00:00.000Z",
  assistantCreatedAt: "2026-12-04T01:00:00.001Z",
  turn: {
    activeSceneId: null,
    effectiveSceneId: null,
    mentionedSceneIds: ["scene"],
    mentionedCodexIds: [],
    commandInstruction: null,
  },
  limits: { tokenBudget: 1000, maxToolCalls: 12, maxUserQuestions: 3 },
};
const initial = buildInitialAgentRunCheckpoint({
  userMessage: "作者の依頼",
  userMessageId: "user",
  assistantMessageId: "assistant",
  w0,
})!;
const blockedClaim = { status: "blocked", reason: "license_restricted" };
const running = { runId: "run", status: "running", version: 5 };

async function fixture(settings = { provider: "openai", model: "model" }) {
  let binding = "workspace-1";
  const sender = Object.assign(new EventEmitter(), {
    id: 7,
    isDestroyed: vi.fn(() => false),
  });
  const window = { webContents: sender, isDestroyed: () => false };
  getWindow.mockReturnValue(window);
  const event = { sender } as unknown as Parameters<
    typeof dispatchAgentRunInvoke
  >[2];
  const identity = { senderId: sender.id };
  const gate = {
    issueCallerIdentity: vi.fn(() => identity),
    isIssuedCallerIdentity: vi.fn((value: unknown) => value === identity),
    assertInvoke: vi.fn((_cmd: string) => {}),
  };
  const getAiSettings = vi.fn(async () => JSON.stringify(settings));
  const resolveStartBinding = createAgentRunStartBindingResolver({
    getAiSettings,
  });
  const start = (await resolveStartBinding({
    senderId: sender.id,
    request: {
      ...request,
      event: "start",
      userMessageId: "user",
      assistantMessageId: "assistant",
    },
  }))!;
  const row = {
    runId: request.runId,
    projectId: request.projectId,
    chatSessionId: request.chatSessionId,
    turnId: "old-operation",
    status: "interrupted",
    version: request.expectedVersion,
    route: "legacy",
    mastraMemoryTurn: false,
    ownedByCaller: true,
    originUserMessageId: "user",
    originAssistantMessageId: "assistant",
    modelProviderId: start.providerId,
    modelId: start.modelId,
    endpointHash: start.endpointHash,
    terminalReason: null,
    interruptReason: "app_shutdown",
    resumeBlockDetail: null as string | null,
    finalizingTargetStatus: null as string | null,
    finalizingTargetReason: null as string | null,
    notResumableReason: null,
    resumable: true,
    checkpointBytes: 500,
    checkpointStep: 1,
    ledgerEntryCount: 0,
    pending: null as unknown,
  };
  const persistence = {
    userMessageComplete: false,
    assistantMessageComplete: false,
    assistantContentPresent: false,
  };
  const state = {
    checkpoint: { ...initial.checkpoint },
    checkpointDigest: initial.digest,
    ledger: [] as unknown[],
  };
  const license = { licensingEnabled: true, status: "licensed" };
  const auditExecutionIds: string[] = [];
  const claim = ({
    gate,
    expectedVersion,
  }: {
    expectedVersion: number;
    gate: { kind: string; detail?: string };
  }) => {
    if (row.status !== "interrupted" || row.version !== expectedVersion)
      throw new Error("AGENT_RUN_VERSION_OR_STATUS_MISMATCH");
    if (gate.kind === "blocked") {
      row.resumeBlockDetail = gate.detail!;
      return "null";
    }
    const claimed = { ...running, version: expectedVersion + 1 };
    Object.assign(row, claimed, { ownedByCaller: true, interruptReason: null });
    return JSON.stringify(claimed);
  };
  const backend = {
    getAiSettings,
    getLicenseState: vi.fn(async () => JSON.stringify(license)),
    dbExecute: vi.fn(async (sql: string, params: unknown[]) => {
      if (!sql.includes("audit_execution_ids"))
        return JSON.stringify({ rows: [{ ai_policy: null }] });
      expect(params).toEqual([
        row.runId,
        row.projectId,
        row.chatSessionId,
        row.version,
        row.status,
      ]);
      return JSON.stringify({
        rows: [{ audit_count: auditExecutionIds.length }],
      });
    }),
    agentRunStart: vi.fn(async () =>
      JSON.stringify({ ...running, version: 1 }),
    ),
    agentRunGetRunView: vi.fn(async () => JSON.stringify(row)),
    agentRunGetStatus: vi.fn(async () => JSON.stringify(row)),
    agentRunReadResumeState: vi.fn(async () =>
      JSON.stringify({ ...row, ...state }),
    ),
    agentRunReadTurnPersistence: vi.fn(async () => JSON.stringify(persistence)),
    agentRunClaim: vi.fn(async (payload: Parameters<typeof claim>[0]) =>
      claim(payload),
    ),
    agentRunInterrupt: vi.fn(async ({ reason }: { reason: string }) => {
      Object.assign(row, {
        status: "interrupted",
        version: row.version + 1,
        interruptReason: reason,
      });
      return JSON.stringify(row);
    }),
    agentRunBeginFinalizing: vi.fn(async () =>
      JSON.stringify({
        runId: row.runId,
        status: "finalizing",
        version: row.version + 1,
      }),
    ),
    agentRunFinishWithoutMessages: vi.fn(async () =>
      JSON.stringify({
        runId: row.runId,
        status: "completed",
        version: row.version + 1,
      }),
    ),
    agentRunAddAuditExecutionId: vi.fn(async () => "null"),
    agentRunWriteCheckpoint: vi.fn(async () => "null"),
    agentRunMarkNotResumable: vi.fn(async () => "null"),
  };
  const native = backend as unknown as Parameters<
    typeof createAgentRunRecording
  >[0]["backend"];
  const recording = createAgentRunRecording({
    backend: native,
    isEnabled: () => true,
    newRunId: () => request.runId,
    toolInputDigest: () => null,
    lifecycleDeps: {
      resolveStartBinding,
      deadlineMs: 1000,
      workspaceMatches: (path) => path === request.expectedWorkspacePath,
      switching: {
        currentBindingToken: () => binding,
        readLifecycleSnapshot: async () => undefined,
      },
    },
  });
  onTestFinished(() => recording.recorder.forgetAll());
  const tokens = new Map([["other", { executionId: "other-run" }]]);
  const deps = {
    backend: native as NapiBackendLike,
    secrets: { resolveApiKeyForRequest: vi.fn(() => "秘密のキー") },
    capabilities: tokens,
  };
  const invoke = async (command: string, input: unknown) => {
    const result = await dispatchAgentRunInvoke(
      command,
      input,
      event,
      { ...recording, enabled: true },
      gate as unknown as Parameters<typeof dispatchAgentRunInvoke>[4],
      deps,
    );
    expect(result?.ok).toBe(true);
    return result?.ok ? result.value : undefined;
  };
  return {
    ...recording,
    row,
    backend,
    license,
    auditExecutionIds,
    persistence,
    state,
    claim,
    sender,
    gate,
    settings,
    deps,
    tokens,
    replaceBinding: () => {
      binding = "workspace-2";
    },
    resume: (input: unknown = request) =>
      invoke(AGENT_RUN_RESUME_COMMANDS.resume, input),
    notify: (event: string, fields: Record<string, unknown> = {}) =>
      invoke(AGENT_RUN_NOTIFY_COMMAND, {
        event,
        operationId: request.operationId,
        projectId: request.projectId,
        expectedWorkspacePath: request.expectedWorkspacePath,
        ...fields,
      }),
  };
}

afterEach(() => vi.useRealTimers());

it.each(["chat_agent_main", "agent_research_subagent"])(
  "再開後に同じ ID の URL が変わると %s の Native 送信を拒む",
  async (pathId) => {
    const endpoint = { id: "endpoint", baseUrl: "https://initial.example/v1" };
    const settings = {
      provider: "openai-compatible",
      model: "model",
      openaiCompatibleEndpoints: [endpoint],
      activeOpenaiCompatibleEndpointId: endpoint.id,
    };
    const f = await fixture(settings);
    await expect(f.resume()).resolves.toMatchObject({ status: "claimed" });
    await expect(f.notify("resume_ack")).resolves.toEqual({
      status: "recorded",
    });

    const sendAgentMessage = vi.fn(async (_args: unknown, _settings: unknown) =>
      JSON.stringify({ blocks: [], stopReason: "end_turn" }),
    );
    handle.mockClear();
    registerIpcRouter(
      { ...f.deps.backend, sendAgentMessage },
      {},
      { ...f.deps.secrets, getApiKeyForRequest: () => null },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { enabled: true, recorder: f.recorder, lifecycle: f.lifecycle },
    );
    const invoke = handle.mock.calls.find(
      ([channel]) => channel === IPC.invoke,
    )![1];
    const send = (operationId = request.operationId) =>
      invoke({ sender: f.sender }, "send_agent_message", {
        provider: settings.provider,
        model: settings.model,
        endpointId: endpoint.id,
        messages: [{ role: "user", content: "作者の依頼" }],
        tools: [],
        chatMessageId: "assistant",
        auditContext: {
          expectedWorkspacePath: request.expectedWorkspacePath,
          projectId: request.projectId,
          operationId,
          executionId: "execution",
          parentExecutionId: null,
          pathId,
        },
      });
    f.backend.getAiSettings.mockClear();
    const initialUrl = endpoint.baseUrl;
    f.deps.secrets.resolveApiKeyForRequest.mockImplementationOnce(() => {
      endpoint.baseUrl = "https://changed.example/v1";
      return "キー";
    });
    await expect(send()).resolves.toMatchObject({ ok: true });
    expect(f.backend.getAiSettings).toHaveBeenCalledOnce();
    expect(sendAgentMessage.mock.calls[0][1]).toMatchObject({
      openaiCompatibleEndpoints: [{ id: endpoint.id, baseUrl: initialUrl }],
    });
    sendAgentMessage.mockClear();
    await expect(send()).resolves.toMatchObject({ ok: false });
    expect(sendAgentMessage).not.toHaveBeenCalled();
    await expect(
      f.notify("closed", { word: "provider_error" }),
    ).resolves.toEqual({
      status: "recorded",
    });
    expect(f.row.status).toBe("interrupted");
    await expect(send("通常の回")).resolves.toMatchObject({ ok: true });
    expect(sendAgentMessage.mock.calls[0][1]).toMatchObject({
      openaiCompatibleEndpoints: [endpoint],
    });
  },
);

it("応答前に注入の記録だけが届いた回も続けられ、次の書込みに古い注入を引き継がない", async () => {
  const f = await fixture();
  const checkpoint = {
    ...initial.checkpoint,
    injection: {
      items: [
        {
          entryId: "entry",
          entryVersion: 1,
          appliedPhases: [],
          released: false,
        },
      ],
      unrecorded: false,
    },
  };
  Object.assign(f.state, {
    checkpoint,
    checkpointDigest: sha256Hex(canonicalJson(checkpoint)),
  });
  f.row.checkpointStep = 2;
  await expect(f.resume()).resolves.toMatchObject({
    status: "claimed",
    bundle: { turn: w0.turn },
  });
  await expect(f.notify("resume_ack")).resolves.toEqual({ status: "recorded" });
  await expect(
    f.recorder.recordResponse({
      senderId: f.sender.id,
      projectId: request.projectId,
      operationId: request.operationId,
      executionId: "new-execution",
      chatMessageId: "assistant",
      model: "model",
      toolUses: [],
    }),
  ).resolves.toBe("recorded");
  expect(f.backend.agentRunWriteCheckpoint).toHaveBeenCalledOnce();
  expect(
    JSON.stringify(vi.mocked(f.backend.agentRunWriteCheckpoint).mock.calls[0]),
  ).not.toContain('"injection"');
});

it("注入のほかに W0 に無い欄がある checkpoint は続けない", async () => {
  const f = await fixture();
  const checkpoint = {
    ...initial.checkpoint,
    extra: true,
    injection: { items: [], unrecorded: false },
  };
  Object.assign(f.state, {
    checkpoint,
    checkpointDigest: sha256Hex(canonicalJson(checkpoint)),
  });
  await expect(f.resume()).resolves.toEqual({ status: "unavailable" });
  expect(f.backend.agentRunClaim).not.toHaveBeenCalled();
});

it("再開は旧 operation を退役させ、同じ requestId を同じ operation にだけ再生する", async () => {
  const f = await fixture();
  await f.recorder.start({
    senderId: f.sender.id,
    projectId: request.projectId,
    chatSessionId: request.chatSessionId,
    operationId: f.row.turnId,
    route: "legacy",
    userMessageId: "user",
    assistantMessageId: "assistant",
    providerId: f.row.modelProviderId,
    modelId: f.row.modelId,
    endpointHash: f.row.endpointHash,
  });
  const result = {
    status: "claimed",
    runId: "run",
    version: 5,
    bundle: {
      userMessage: initial.checkpoint.origin.user,
      assistantMessage: initial.checkpoint.origin.assistant,
      turn: w0.turn,
    },
  };
  await expect(f.resume()).resolves.toEqual(result);
  await expect(f.resume()).resolves.toEqual(result);
  await expect(
    f.resume({ ...request, operationId: "another" }),
  ).resolves.toEqual({ status: "conflict" });
  await expect(f.resume({ ...request, requestId: "another" })).resolves.toEqual(
    { status: "conflict" },
  );
  expect(f.backend.agentRunClaim).toHaveBeenCalledExactlyOnceWith({
    runId: "run",
    expectedVersion: 4,
    requestId: "request",
    gate: { kind: "allowed" },
  });
  const recordResponse = (operationId: string, executionId: string) =>
    f.recorder.recordResponse({
      senderId: f.sender.id,
      projectId: request.projectId,
      operationId,
      executionId,
      chatMessageId: "assistant",
      model: "model",
      toolUses: [],
    });
  await expect(recordResponse(f.row.turnId, "old-execution")).resolves.toBe(
    "failed",
  );
  await expect(f.notify("resume_ack")).resolves.toEqual({ status: "recorded" });
  await expect(
    recordResponse(request.operationId, "new-execution"),
  ).resolves.toBe("recorded");
  expect(f.tokens.has("other")).toBe(true);
});

it("別窓・別会話・古い版は claim へ届かない", async () => {
  const f = await fixture();
  await expect(f.resume({ ...request, expectedVersion: 3 })).resolves.toEqual({
    status: "conflict",
  });
  await expect(
    f.resume({ ...request, chatSessionId: "other" }),
  ).resolves.toEqual({ status: "refused" });
  getWindow.mockReturnValue({ webContents: {}, isDestroyed: () => false });
  await expect(f.resume()).resolves.toEqual({ status: "refused" });
  expect(f.backend.agentRunGetRunView).toHaveBeenCalledTimes(2);
  expect(f.backend.agentRunClaim).not.toHaveBeenCalled();
});

it.each([
  "会話",
  "台帳",
  "保存中",
  "保存済み",
  "質問待ち",
  "結果と未解決の質問",
])("%s の証拠があれば第 2 段の再開を拒む", async (evidence) => {
  const f = await fixture();
  if (evidence === "会話") f.state.checkpoint.conversation = [{} as never];
  if (evidence === "結果と未解決の質問") {
    Object.assign(f.state.checkpoint, {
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
    });
  }
  if (evidence === "台帳") {
    f.row.ledgerEntryCount = 1;
    f.state.ledger = [{ executionId: "run-execution" }];
  }
  if (evidence === "保存中") {
    f.row.finalizingTargetStatus = "cancelled";
    f.row.finalizingTargetReason = "user_stop";
  }
  if (evidence === "保存済み") f.persistence.assistantMessageComplete = true;
  if (evidence === "質問待ち")
    f.row.pending = {
      interactionId: "question",
      version: 1,
      kind: "user_question",
    };
  await expect(f.resume()).resolves.toEqual({
    status: "not_resumable",
  });
  expect(f.backend.agentRunClaim).not.toHaveBeenCalled();
  expect(f.tokens.has("other")).toBe(true);
});

it("台帳のある回は fixedTexts を付けても再開しない", async () => {
  const f = await fixture();
  f.row.ledgerEntryCount = 1;
  f.state.ledger = [{ executionId: "run-execution" }];
  const port = f.recorder.openInterruptedRun();
  const open = vi.spyOn(f.recorder, "openInterruptedRun").mockReturnValue(port);
  onTestFinished(() => {
    open.mockRestore();
  });
  const writes = [
    vi.spyOn(port, "claim"),
    vi.spyOn(port, "markHidden"),
    vi.spyOn(port, "interruptClaim"),
    vi.spyOn(port, "adoptResume"),
  ];
  await expect(
    f.resume({
      ...request,
      fixedTexts: {
        alreadyExecuted: "実行済み",
        executionFailed: "失敗",
        rejected: "却下",
        notExecuted: "未実行",
        staleResult: "古い結果",
      },
    }),
  ).resolves.toEqual({ status: "not_resumable" });
  expect(open).toHaveBeenCalledOnce();
  for (const write of writes) expect(write).not.toHaveBeenCalled();
});

it("返答が部分保存なら応答前の再開を拒む", async () => {
  const f = await fixture();
  f.backend.agentRunReadTurnPersistence.mockResolvedValue(
    JSON.stringify({
      ...f.persistence,
      assistantContentPresent: true,
      assistantPartial: true,
    }),
  );
  await expect(f.resume()).resolves.toEqual({ status: "not_resumable" });
  expect(f.backend.agentRunReadResumeState).not.toHaveBeenCalled();
  expect(f.backend.agentRunClaim).not.toHaveBeenCalled();
});

it.each(["trial_expired", "revoked"])(
  "Native の確定状態 %s は block detail だけを記録する",
  async (status) => {
    const f = await fixture();
    f.license.status = status;
    const before = { ...f.row };
    await expect(f.resume()).resolves.toEqual(blockedClaim);
    expect(f.row).toEqual({
      ...before,
      resumeBlockDetail: "license_restricted",
    });
    expect(f.backend.agentRunClaim).toHaveBeenCalledExactlyOnceWith({
      runId: "run",
      expectedVersion: 4,
      requestId: "request",
      gate: { kind: "blocked", detail: "license_restricted" },
    });
  },
);

it("無効ビルドではライセンスで拒まない", async () => {
  const f = await fixture();
  Object.assign(f.license, {
    licensingEnabled: false,
    status: "trial_expired",
  });
  await expect(f.resume()).resolves.toMatchObject({ status: "claimed" });
});

it.each([
  ["AI 方針", "ai_policy"],
  ["外部送信", "profile_egress"],
  ["model 変更", "endpoint_changed"],
  ["接続先変更", "endpoint_changed"],
  ["provider 未対応", "provider_unavailable"],
  ["model 未設定", "model_unavailable"],
])("%s の拒否は閉じた理由語だけを返す", async (test, reason) => {
  const f = await fixture();
  if (test === "AI 方針")
    f.backend.dbExecute.mockResolvedValue(
      '{"rows":[{"ai_policy":"壊れた設定"}]}',
    );
  if (test === "外部送信")
    f.gate.assertInvoke.mockImplementation((cmd) => {
      if (cmd === "send_agent_message") throw new Error("秘密の接続先");
    });
  if (test === "model 変更") f.settings.model = "別モデル";
  if (test === "接続先変更") f.row.endpointHash = "別のハッシュ";
  if (test === "provider 未対応") f.settings.provider = "cli";
  if (test === "model 未設定") f.settings.model = "";
  await expect(f.resume()).resolves.toEqual({ status: "blocked", reason });
  expect(f.row).toMatchObject({
    status: "interrupted",
    version: 4,
    resumeBlockDetail: reason,
  });
});

it("設定を読めない場合は状態を更新しない", async () => {
  const f = await fixture();
  f.backend.getAiSettings.mockRejectedValue(new Error("秘密の設定"));
  await expect(f.resume()).resolves.toEqual({ status: "unavailable" });
  expect(f.backend.agentRunClaim).not.toHaveBeenCalled();
});

it.each([
  ["AI 方針", "ai_policy"],
  ["ライセンス", "license_restricted"],
  ["送信設定", "endpoint_changed"],
  ["profile", "profile_egress"],
])("claim の完了前に %s が変われば中断に戻して拒む", async (kind, reason) => {
  const f = await fixture();
  f.backend.agentRunClaim.mockImplementation(async (input) => {
    const result = f.claim(input);
    if (kind === "AI 方針")
      f.backend.dbExecute.mockResolvedValueOnce(
        '{"rows":[{"ai_policy":"壊れた設定"}]}',
      );
    if (kind === "ライセンス") f.license.status = "revoked";
    if (kind === "送信設定") f.settings.model = "別モデル";
    if (kind === "profile")
      f.gate.assertInvoke.mockImplementation((cmd) => {
        if (cmd === "send_agent_message") throw new Error("制限中");
      });
    return result;
  });
  await expect(f.resume()).resolves.toEqual({ status: "blocked", reason });
  expect(f.row.status).toBe("interrupted");
  await expect(f.notify("resume_ack")).resolves.toEqual({
    status: "unrecorded",
  });
});

it.each(["claim 前", "claim 後"])(
  "%s に監査 ID があれば W1 が無くても再開を拒む",
  async (when) => {
    const f = await fixture();
    if (when === "claim 前") f.auditExecutionIds.push("response");
    else
      f.backend.agentRunClaim.mockImplementation(async (input) => {
        const result = f.claim(input);
        f.auditExecutionIds.push("response");
        return result;
      });
    await expect(f.resume()).resolves.toEqual({ status: "not_resumable" });
    expect(f.backend.agentRunClaim).toHaveBeenCalledTimes(
      when === "claim 前" ? 0 : 1,
    );
    expect(f.backend.agentRunInterrupt).toHaveBeenCalledTimes(
      when === "claim 前" ? 0 : 1,
    );
    expect(f.row.status).toBe("interrupted");
  },
);

it("Native の競合を語に畳み、別 owner の状態に触れない", async () => {
  const f = await fixture();
  f.backend.agentRunClaim.mockRejectedValue(
    new Error("AGENT_RUN_ACTIVE_SESSION_EXISTS"),
  );
  await expect(f.resume()).resolves.toEqual({ status: "conflict" });
  expect(f.backend.agentRunInterrupt).not.toHaveBeenCalled();
});

it.each([
  "応答が壊れた",
  "claim 後に応答が見つかった",
  "claim 後に digest が変わった",
])("%s 場合に同じ版を interrupted に戻す", async (test) => {
  const f = await fixture();
  f.backend.agentRunClaim.mockImplementation(async (input) => {
    const result = f.claim(input);
    if (test === "応答が壊れた") throw new Error("秘密の Native 応答");
    if (test === "claim 後に digest が変わった")
      f.state.checkpointDigest = "changed";
    if (test === "claim 後に応答が見つかった")
      f.persistence.assistantMessageComplete = true;
    return result;
  });
  await expect(f.resume()).resolves.toEqual({
    status:
      test === "claim 後に応答が見つかった" ? "not_resumable" : "unavailable",
  });
  expect(f.backend.agentRunInterrupt).toHaveBeenCalledExactlyOnceWith({
    runId: "run",
    version: 5,
    expectedStatus: "running",
    reason: "renderer_lost",
  });
  expect(f.row.status).toBe("interrupted");
  expect(f.tokens.has("other")).toBe(true);
});

it("本文付き・別の operation の ack は 15 秒の期限を解除できない", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const f = await fixture();
  await expect(f.resume()).resolves.toMatchObject({ status: "claimed" });
  await expect(f.notify("resume_ack", { content: "本文" })).resolves.toEqual({
    status: "invalid",
  });
  await expect(
    f.notify("resume_ack", { operationId: "other" }),
  ).resolves.toEqual({ status: "unrecorded" });
  await vi.advanceTimersByTimeAsync(14_999);
  expect(f.row.status).toBe("running");
  await vi.advanceTimersByTimeAsync(1);
  expect(f.row.status).toBe("interrupted");
  await expect(f.resume()).resolves.toEqual({ status: "conflict" });
});

it("正しい ack を受け取れば応答が 15 秒を超えても中断しない", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const f = await fixture();
  await f.resume();
  await expect(f.notify("resume_ack")).resolves.toEqual({ status: "recorded" });
  await expect(f.notify("resume_ack")).resolves.toEqual({ status: "recorded" });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.backend.agentRunInterrupt).not.toHaveBeenCalled();
});

it("claim 後に profile が制限されたら ack で中断に戻す", async () => {
  const f = await fixture();
  await expect(f.resume()).resolves.toMatchObject({ status: "claimed" });
  f.gate.assertInvoke.mockImplementation((cmd) => {
    if (cmd === "send_agent_message") throw new Error("制限中");
  });
  await expect(
    f.notify("resume_ack", { operationId: "other" }),
  ).resolves.toEqual({ status: "unrecorded" });
  expect(f.row.status).toBe("running");
  await expect(f.notify("resume_ack")).resolves.toEqual({
    status: "unrecorded",
  });
  expect(f.row.status).toBe("interrupted");
});

it.each(["provider_error", "timeout", "context_window_exceeded"])(
  "再開後に %s で閉じると依頼文を保持して中断する",
  async (word) => {
    const f = await fixture();
    await expect(f.resume()).resolves.toMatchObject({ status: "claimed" });
    await expect(f.notify("resume_ack")).resolves.toEqual({
      status: "recorded",
    });
    await expect(f.notify("closed", { word })).resolves.toEqual({
      status: "recorded",
    });
    expect(f.backend.agentRunFinishWithoutMessages).not.toHaveBeenCalled();
    expect(f.row.status).toBe("interrupted");
    await expect(
      f.resume({
        ...request,
        expectedVersion: f.row.version,
        operationId: "次の再開",
        requestId: "次の要求",
      }),
    ).resolves.toMatchObject({
      status: "claimed",
      bundle: { userMessage: initial.checkpoint.origin.user },
    });
  },
);

it.each(["provider_error", "timeout", "context_window_exceeded"])(
  "通常の開始後に %s で閉じると従来どおり終端にする",
  async (word) => {
    const f = await fixture();
    await expect(
      f.notify("start", {
        chatSessionId: request.chatSessionId,
        userMessageId: "user",
        assistantMessageId: "assistant",
        userMessage: "作者の依頼",
        w0,
      }),
    ).resolves.toEqual({ status: "recorded" });
    await expect(f.notify("closed", { word })).resolves.toEqual({
      status: "recorded",
    });
    expect(
      f.backend.agentRunFinishWithoutMessages,
    ).toHaveBeenCalledExactlyOnceWith({
      runId: request.runId,
      expectedVersion: 1,
      target: word,
    });
    expect(f.backend.agentRunInterrupt).not.toHaveBeenCalled();
  },
);

it.each(["受付停止", "終了", "sender 喪失", "期限"])(
  "claim が %s に重なっても後着の状態を中断へ戻す",
  async (caseName) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const f = await fixture();
    const entered = deferred<void>();
    const release = deferred<void>();
    f.backend.agentRunClaim.mockImplementation(async (input) => {
      entered.resolve();
      await release.promise;
      return f.claim(input);
    });
    const pending = f.resume();
    await entered.promise;
    expect(f.recorder.hasPendingResume()).toBe(true);
    const quiesce = caseName === "受付停止" ? f.recorder.quiesce() : undefined;
    if (caseName === "sender 喪失") f.sender.emit("render-process-gone");
    const shutdown = caseName === "終了" ? f.shutdown() : undefined;
    if (shutdown) await Promise.resolve();
    if (caseName === "期限") {
      await vi.advanceTimersByTimeAsync(1000);
      await expect(pending).resolves.toEqual({ status: "unavailable" });
    }
    release.resolve();
    if (quiesce || shutdown) await (quiesce ?? shutdown);
    else await vi.advanceTimersByTimeAsync(0);
    await expect(pending).resolves.not.toMatchObject({ status: "claimed" });
    expect(f.row.status).toBe("interrupted");
  },
);

it("claim と同じ operation の停止通知を claim の後に処理する", async () => {
  const f = await fixture();
  const entered = deferred<void>();
  const release = deferred<void>();
  f.backend.agentRunClaim.mockImplementation(async (input) => {
    entered.resolve();
    await release.promise;
    return f.claim(input);
  });
  const pending = f.resume();
  await entered.promise;
  const close = f.notify("closed", { word: "abandoned" });
  release.resolve();
  await expect(pending).resolves.toMatchObject({ status: "claimed" });
  await expect(close).resolves.toEqual({ status: "recorded" });
  expect(f.row.status).toBe("interrupted");
});

it("capability の失効は台帳と同じ executionId の token だけを消す", () => {
  const capabilities = new Map([
    ["old", { executionId: "resumed-run" }],
    ["old-2", { executionId: "resumed-run" }],
    ["unrelated", { executionId: "another-run" }],
  ]);
  revokeAgentRunCapabilities(capabilities, new Set(["resumed-run"]));
  expect([...capabilities.keys()]).toEqual(["unrelated"]);
});

it("renderer process 喪失後も同じ窓の新しい要求で再開できる", async () => {
  const f = await fixture();
  await expect(f.resume()).resolves.toMatchObject({ status: "claimed" });
  f.sender.emit("render-process-gone");
  await vi.waitFor(() => expect(f.row.status).toBe("interrupted"));
  await expect(
    f.resume({
      ...request,
      expectedVersion: f.row.version,
      requestId: "reloaded",
      operationId: "reloaded",
    }),
  ).resolves.toMatchObject({ status: "claimed" });
  f.sender.emit("render-process-gone");
  await vi.waitFor(() => expect(f.row.status).toBe("interrupted"));
});

it("workspace の束縛が変わった後は別 workspace に中断を書かない", async () => {
  const f = await fixture();
  f.backend.agentRunClaim.mockImplementation(async (input) => {
    const result = f.claim(input);
    f.replaceBinding();
    return result;
  });
  await expect(f.resume()).resolves.toEqual({ status: "refused" });
  expect(f.backend.agentRunGetStatus).not.toHaveBeenCalled();
  expect(f.backend.agentRunInterrupt).not.toHaveBeenCalled();
});

it("中断の応答を一度失っても同じ workspace の状態を照合し直す", async () => {
  const f = await fixture();
  f.backend.agentRunClaim.mockImplementation(async (input) => {
    f.claim(input);
    throw new Error("claim の応答喪失");
  });
  f.backend.agentRunInterrupt.mockRejectedValueOnce(
    new Error("中断の応答喪失"),
  );
  await expect(f.resume()).resolves.toEqual({ status: "unavailable" });
  expect(f.backend.agentRunInterrupt).toHaveBeenCalledTimes(2);
  expect(f.row.status).toBe("interrupted");
});

it("claim 待ちに入った旧 operation の差分も、採用後の Run へ書かない", async () => {
  const f = await fixture();
  await f.recorder.start({
    senderId: f.sender.id,
    projectId: request.projectId,
    chatSessionId: request.chatSessionId,
    operationId: f.row.turnId,
    route: "legacy",
    userMessageId: "user",
    assistantMessageId: "assistant",
    providerId: f.row.modelProviderId,
    modelId: f.row.modelId,
    endpointHash: f.row.endpointHash,
  });
  const entered = deferred<void>();
  const release = deferred<void>();
  f.backend.agentRunClaim.mockImplementation(async (input) => {
    entered.resolve();
    await release.promise;
    return f.claim(input);
  });
  const opening = f.resume();
  await entered.promise;
  const queued = f.recorder.recordResponse({
    senderId: f.sender.id,
    projectId: request.projectId,
    operationId: f.row.turnId,
    executionId: "old-execution",
    chatMessageId: "assistant",
    model: "model",
    toolUses: [],
  });
  release.resolve();
  await expect(opening).resolves.toMatchObject({ status: "claimed" });
  await expect(queued).resolves.toBe("failed");
  expect(f.backend.agentRunAddAuditExecutionId).not.toHaveBeenCalled();
});

it("再中断しても退役済みの operationId では取り直せない", async () => {
  const f = await fixture();
  await expect(f.resume()).resolves.toMatchObject({ status: "claimed" });
  await f.notify("closed", { word: "abandoned" });
  const next = {
    ...request,
    operationId: "next",
    expectedVersion: f.row.version,
    requestId: "next",
  };
  await expect(f.resume(next)).resolves.toMatchObject({ status: "claimed" });
  await f.notify("closed", { word: "abandoned", operationId: "next" });
  await expect(
    f.resume({
      ...request,
      expectedVersion: f.row.version,
      requestId: "retry",
    }),
  ).resolves.toEqual({ status: "conflict" });
  expect(f.backend.agentRunClaim).toHaveBeenCalledTimes(2);
  expect(f.row.status).toBe("interrupted");
});

it("15 秒は Native が claim を確定した時点から数える", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const f = await fixture();
  const entered = deferred<void>();
  f.backend.agentRunClaim.mockImplementation(async (input) => {
    entered.resolve();
    await new Promise((resolve) => setTimeout(resolve, 500));
    return f.claim(input);
  });
  const opening = f.resume();
  await entered.promise;
  await vi.advanceTimersByTimeAsync(500);
  await expect(opening).resolves.toMatchObject({ status: "claimed" });
  await vi.advanceTimersByTimeAsync(14_999);
  expect(f.row.status).toBe("running");
  await vi.advanceTimersByTimeAsync(1);
  expect(f.row.status).toBe("interrupted");
});

it("引き渡し期限の中断が一度失敗しても同じ Run を中断する", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const f = await fixture();
  await expect(f.resume()).resolves.toMatchObject({ status: "claimed" });
  f.backend.agentRunInterrupt.mockRejectedValueOnce(new Error("一時的な失敗"));
  await vi.advanceTimersByTimeAsync(15_000);
  expect(f.backend.agentRunInterrupt).toHaveBeenCalledTimes(2);
  expect(f.row.status).toBe("interrupted");
});

it("claim の中断が二度失敗した回を切替時に再照合して中断する", async () => {
  const f = await fixture();
  f.backend.agentRunClaim.mockImplementation(async (input) => {
    f.claim(input);
    throw new Error("claim の応答喪失");
  });
  f.backend.agentRunInterrupt
    .mockRejectedValueOnce(new Error("中断の一時失敗"))
    .mockRejectedValueOnce(new Error("中断の一時失敗"));
  await expect(f.resume()).resolves.toEqual({ status: "unavailable" });
  expect(f.recorder.hasPendingResume()).toBe(true);
  expect(f.row.status).toBe("running");
  const lease = await f.recorder.beginSwitch("workspace_switched");
  expect(lease.unsettled).toEqual([]);
  expect(f.row.status).toBe("interrupted");
  expect(f.recorder.hasPendingResume()).toBe(false);
  await lease.resume(false);
});

it("採用済みの回は切替時の中断に失敗しても片づけの対象に残す", async () => {
  const f = await fixture();
  await expect(f.resume()).resolves.toMatchObject({ status: "claimed" });
  await expect(f.notify("resume_ack")).resolves.toEqual({ status: "recorded" });
  f.backend.agentRunInterrupt.mockRejectedValueOnce(new Error("中断に失敗"));
  const first = await f.recorder.beginSwitch("workspace_switched");
  expect(first.unsettled).toEqual([request.runId]);
  expect(f.row.status).toBe("running");
  expect(f.recorder.hasPendingResume()).toBe(true);
  await first.resume(false);

  const second = await f.recorder.beginSwitch("workspace_switched");
  expect(second.unsettled).toEqual([]);
  expect(f.row.status).toBe("interrupted");
  expect(f.recorder.hasPendingResume()).toBe(false);
  await second.resume(false);
});

it("ack 前の応答・確定通知で引き渡し期限を飛ばせない", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const f = await fixture();
  await expect(f.resume()).resolves.toMatchObject({ status: "claimed" });
  await expect(
    f.recorder.recordResponse({
      senderId: f.sender.id,
      projectId: request.projectId,
      operationId: request.operationId,
      executionId: "早着した応答",
      chatMessageId: "assistant",
      model: "model",
      toolUses: [],
    }),
  ).resolves.toBe("failed");
  await expect(
    f.recorder.recordCheckpointCut(
      {
        senderId: f.sender.id,
        projectId: request.projectId,
        operationId: request.operationId,
      },
      {
        kind: "tool_result",
        toolUseId: "tool",
        content: "早着した結果",
        summary: "",
        isError: false,
        tokensUsed: 0,
      },
    ),
  ).resolves.toBe("unrecorded");
  expect(f.backend.agentRunWriteCheckpoint).not.toHaveBeenCalled();
  expect(f.backend.agentRunMarkNotResumable).not.toHaveBeenCalled();
  await expect(
    f.notify("finalizing", {
      assistantMessageId: "assistant",
      word: "completed",
    }),
  ).resolves.toEqual({ status: "unrecorded" });
  await expect(f.notify("closed", { word: "completed" })).resolves.toEqual({
    status: "unrecorded",
  });
  expect(f.backend.agentRunAddAuditExecutionId).not.toHaveBeenCalled();
  expect(f.backend.agentRunBeginFinalizing).not.toHaveBeenCalled();
  expect(f.backend.agentRunFinishWithoutMessages).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(f.row.status).toBe("interrupted");
});
