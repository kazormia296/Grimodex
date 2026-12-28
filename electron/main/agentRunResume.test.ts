import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { createResearchExposureUnion } from "../../src/application/chat/researchExposure.js";
import type { CheckpointExposureItem } from "../shared/agentRunCheckpointWire.js";
import { deriveCheckpointByteCap } from "../shared/agentRunLimits.js";
import { AGENT_RUN_NOTIFY_COMMAND } from "../shared/agentRunLifecycleWire.js";
import {
  AGENT_RUN_RESUME_COMMANDS,
  AGENT_RUN_FIXED_TEXT_KEYS,
  FIXED_TEXT_MAX_BYTES,
  isAgentRunResumeResponse,
} from "../shared/agentRunResumeWire.js";
import {
  IPC,
  type Envelope,
  type NapiBackendLike,
} from "../shared/ipcContract.js";
import { deferred } from "../test-fixtures/deferred.js";
import { buildAgentRunAdoptBatch } from "./agentRunAdoptBatch.js";
import {
  buildAgentRunCutCheckpoint,
  buildInitialAgentRunCheckpoint,
} from "./agentRunCheckpoint.js";
import { ReadFailure } from "./agentRunInterrupted.js";
import { dispatchAgentRunInvoke } from "./agentRunLifecycleIpc.js";
import { canonicalJson, sha256Hex } from "./mainGrant.js";
import { agentAuthorityRequestId } from "./agentAuthorityRequestId.js";
import { revokeAgentRunCapabilities } from "./agentRunResume.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";
import * as batchCandidate from "./agentRunResumeBatchCandidate.js";
import { createAgentRunRecording } from "./agentRunRecording.js";
import { createAgentRunStartBindingResolver } from "./agentRunStartBinding.js";
import { agentToolInputDigest } from "./agentToolInputDigest.js";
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
vi.mock("../../src/features/chat/contextBuilder", () => ({
  ensureTokenizer: async () => undefined,
  countTokens: (text: string) => text.length,
}));
vi.mock(
  "../../src/features/chat/agent/toolTurnCache.js",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../src/features/chat/agent/toolTurnCache.js")
    >()),
    beginAgentToolTurn: () => undefined,
  }),
);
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

const researchSubagentPathId = "agent_research_subagent";
const request = {
  projectId: "project",
  chatSessionId: "chat",
  expectedWorkspacePath: "/workspace",
  operationId: "new-operation",
  runId: "run",
  expectedVersion: 4,
  requestId: "request",
};
const { projectId, chatSessionId, expectedWorkspacePath } = request;
const scope = { projectId, chatSessionId, expectedWorkspacePath };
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
    assistantPartial: false,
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
    const claimed = {
      ...running,
      status: row.pending ? "waiting_approval" : "running",
      version: expectedVersion + 1,
    };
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
    agentRunGetUnfinishedForSession: vi.fn(async () => JSON.stringify(row)),
    agentRunGetStatus: vi.fn(async () => JSON.stringify(row)),
    agentRunReadResumeState: vi.fn(async () =>
      JSON.stringify({ ...row, ...state }),
    ),
    agentRunReadTurnPersistence: vi.fn(async () => JSON.stringify(persistence)),
    agentRunReadInteractions: vi.fn(async () => "[]"),
    agentRunGetPendingApproval: vi.fn(async (_input: unknown) => "null"),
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
    agentRunWriteCheckpoint: vi.fn(
      async (_payload: {
        step: number;
        checkpoint: typeof state.checkpoint;
        digest: string;
      }) => "null",
    ),
    agentRunMarkNotResumable: vi.fn(async () => "null"),
    agentRunDiscard: vi.fn(async () =>
      JSON.stringify({ ...running, status: "discarded" }),
    ),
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
  const invoke = async (
    command: string,
    input: unknown,
    resumeDeps: Parameters<typeof dispatchAgentRunInvoke>[5] = deps,
    recordingEnabled = true,
  ) => {
    const result = await dispatchAgentRunInvoke(
      command,
      input,
      event,
      recordingEnabled ? { ...recording, enabled: true } : { enabled: false },
      gate as unknown as Parameters<typeof dispatchAgentRunInvoke>[4],
      resumeDeps,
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
    invoke,
    status: (withBackend = true) =>
      invoke(AGENT_RUN_RESUME_COMMANDS.interruptedStatus, scope, {
        ...deps,
        backend: withBackend ? deps.backend : null,
      }),
    // 記録の旗が閉じた製品の照会。依存を渡しても、記録の側で止まる。
    closedStatus: () =>
      invoke(AGENT_RUN_RESUME_COMMANDS.interruptedStatus, scope, deps, false),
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

beforeAll(async () => {
  // 初回のモジュール読み込みを再開処理の期限に含めない。
  await import("../shared/agentRunResumeJudge.js");
  await import("./agentRunResumeAssemble.js");
  await import("./agentRunResumeNow.js");
});

afterEach(() => vi.useRealTimers());

function registerSend(
  f: Pick<
    Awaited<ReturnType<typeof fixture>>,
    "deps" | "recorder" | "lifecycle"
  >,
) {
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
  return { sendAgentMessage, invoke };
}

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

    const { sendAgentMessage, invoke } = registerSend(f);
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
  const writes = vi.mocked(f.backend.agentRunWriteCheckpoint).mock.calls;
  expect(writes).toMatchObject([
    [{ step: 3, checkpoint: { phase: "awaiting_response" } }],
    [{ step: 4, checkpoint: { phase: "terminal" } }],
  ]);
  expect(JSON.stringify(writes)).not.toContain('"injection"');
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

const ja = {
  alreadyExecuted:
    "この書き換えは実行済みです。内容は作品に反映されています。同じ書き換えをもう一度提案しないでください。",
  executionFailed:
    "この書き換えは失敗し、反映されていません。必要なら、もう一度提案してください。",
  rejected: "作者が拒否したため、この書き換えは実行していません。",
  notExecuted:
    "この書き換えは実行していません。必要なら、もう一度提案してください。",
  staleResult:
    "この結果は、元の内容が変更されたため使えません。必要なら、もう一度調べてください。",
};
const en = {
  alreadyExecuted:
    "This change was already applied and is reflected in the work. Do not propose the same change again.",
  executionFailed:
    "This change failed and was not applied. If it is still needed, propose it again.",
  rejected: "The author rejected this change, so nothing was changed.",
  notExecuted:
    "This change was not applied. If it is still needed, propose it again.",
  staleResult:
    "This result is no longer valid because its source changed. If it is still needed, look it up again.",
};
const batchRequest = { ...request, fixedTexts: ja };
const claimRequest = {
  runId: request.runId,
  expectedVersion: request.expectedVersion,
  requestId: request.requestId,
};
const notResumable = { status: "not_resumable" };
const readBatchCandidate = batchCandidate.readBatchResumeCandidate;
const readStatus = batchCandidate.readBatchResumeStatus;

async function batchFixture() {
  const f = await fixture();
  const ledgerEntry: AgentRunLedgerEntry = {
    toolCallId: "call",
    name: "get_scene",
    canonicalArgs: { sceneId: "scene" },
    argsDigest: "args-digest",
    executionId: "execution",
    chatMessageId: "assistant",
    mainOwnedProvenanceId: "",
    model: "model",
    capabilityState: "not_issued",
    executionState: "pending",
  };
  Object.assign(f.row, { ledgerEntryCount: 1, checkpointStep: 3 });
  f.state.ledger = [ledgerEntry];
  // 台帳に載らない応答も batch 内の executionId に含まれる。
  f.state.checkpoint = {
    ...f.state.checkpoint,
    phase: "batch",
    injection: { items: [], unrecorded: false },
    conversation: [
      {
        executionId: "first-execution",
        text: "道具を使う前の応答",
        thinkingBlocks: [],
        toolUseIds: [],
        results: [],
      },
      {
        executionId: ledgerEntry.executionId,
        text: "応答",
        thinkingBlocks: [],
        toolUseIds: [ledgerEntry.toolCallId],
        results: [],
      },
    ],
  };
  const refreshDigest = () => {
    f.state.checkpointDigest = sha256Hex(canonicalJson(f.state.checkpoint));
  };
  refreshDigest();
  f.backend.getAiSettings.mockClear();
  const port = f.recorder.openInterruptedRun();
  const open = vi.spyOn(f.recorder, "openInterruptedRun").mockReturnValue(port);
  const estimate = vi.spyOn(batchCandidate, "readBatchResumeStatus");
  const readCandidate = vi.spyOn(batchCandidate, "readBatchResumeCandidate");
  onTestFinished(() => {
    open.mockRestore();
    estimate.mockRestore();
    readCandidate.mockRestore();
  });
  const claim = vi.spyOn(port, "claim");
  const afterClaim = (change: () => void) =>
    claim.mockImplementationOnce(async (input, gate) => {
      const result: unknown = JSON.parse(f.claim({ ...input, gate }));
      change();
      return result;
    });
  const markHidden = vi.spyOn(port, "markHidden");
  const interruptClaim = vi.spyOn(port, "interruptClaim");
  const adoptResume = vi.spyOn(port, "adoptResume");
  const operation = vi.spyOn(port, "resumeOperation");
  const calls = {
    view: f.backend.agentRunGetRunView,
    persistence: f.backend.agentRunReadTurnPersistence,
    checkpoint: f.backend.agentRunReadResumeState,
    interactions: f.backend.agentRunReadInteractions,
    license: f.backend.getLicenseState,
    db: f.backend.dbExecute,
    settings: f.backend.getAiSettings,
    claim,
    markHidden,
    interruptClaim,
    adoptResume,
  };
  const order = () =>
    Object.entries(calls)
      .flatMap(([name, mock]) =>
        mock.mock.invocationCallOrder.map((index) => ({ name, index })),
      )
      .sort((a, b) => a.index - b.index)
      .map(({ name }) => name);
  const dbExecute = f.backend.dbExecute.getMockImplementation()!;
  const setEntryMode = (
    mode: "mentioned" | "hidden" | "deleted" | "invalid",
    releasedAt?: string,
    id = "entry",
  ) => {
    f.backend.dbExecute.mockImplementation(async (sql, params) => {
      if (sql.includes("ai_policy")) return dbExecute(sql, params);
      if (sql.includes("FROM chat_sessions"))
        return JSON.stringify({
          rows: [
            { node_id: null, codex_anchor_id: null, snippet_anchor_id: null },
          ],
        });
      if (sql.includes("phase_resolution_mode"))
        return JSON.stringify({ rows: [{ phase_resolution_mode: "reading" }] });
      if (releasedAt && sql.includes("FROM tree_nodes"))
        return JSON.stringify({
          rows: [
            {
              id: releasedAt,
              parent_id: null,
              node_type: "scene",
              sort_order: "a0",
              story_time_order: null,
            },
          ],
        });
      if (releasedAt && sql.includes("FROM codex_entry_phases"))
        return JSON.stringify({
          rows: [
            {
              id: "phase",
              entry_id: "entry",
              anchor_node_id: releasedAt,
              version: 1,
              context_mode_override: "mentioned",
              created_at: "2026-12-01T00:00:00.000Z",
              summary_override_present: null,
              content_override_present: null,
            },
          ],
        });
      return JSON.stringify({
        rows:
          sql.includes("FROM codex_entries") && mode !== "deleted"
            ? [
                {
                  id,
                  version:
                    mode === "invalid" ? null : mode === "hidden" ? 2 : 1,
                  context_mode: mode,
                  summary_present: "",
                },
              ]
            : [],
      });
    });
  };
  const hideEntry = () => {
    f.state.checkpoint.injection = {
      items: [
        {
          entryId: "entry",
          entryVersion: 1,
          appliedPhases: [],
          released: false,
        },
      ],
      unrecorded: false,
    };
    refreshDigest();
    setEntryMode("hidden");
  };
  const resume = (input: unknown = batchRequest) => f.resume(input);
  return {
    ...f,
    afterClaim,
    resume,
    estimate,
    readCandidate,
    ledgerEntry,
    refreshDigest,
    setEntryMode,
    hideEntry,
    order,
    claim,
    markHidden,
    interruptClaim,
    adoptResume,
    operation,
  };
}

function fixedResult(toolUseId: string, key: keyof typeof ja, summary: string) {
  const isError = key !== "alreadyExecuted";
  return {
    toolUseId,
    content: isError ? `Error: ${summary}` : summary,
    isError,
    summary,
    tokensUsed: 0,
  };
}

async function endedWriteFixture(
  name: string,
  outcome: "rejected" | "superseded" | "none" | "approved" | "expired",
) {
  const f = await batchFixture();
  if (name === "update_codex_entry") f.setEntryMode("mentioned");
  const ledgerEntry: AgentRunLedgerEntry = {
    ...f.ledgerEntry,
    name,
    canonicalArgs:
      name === "create_codex_entry"
        ? { name: "N", type: "T" }
        : { id: "entry", baseVersion: 1, name: "N" },
    capabilityState: "awaiting_approval",
    executionState: "failed",
  };
  f.state.ledger = [ledgerEntry];
  const setApproval = (
    state: typeof outcome,
    toolCallId = ledgerEntry.toolCallId,
  ) => {
    const resolved = state === "approved" || state === "rejected";
    const approval = {
      interactionId: "approval",
      toolCallId,
      kind: "approval",
      status: resolved ? "resolved" : state,
      resolution: resolved ? state : null,
      version: 2,
    };
    f.backend.agentRunReadInteractions.mockResolvedValue(
      JSON.stringify(state === "none" ? [] : [approval]),
    );
  };
  setApproval(outcome);
  f.backend.agentRunWriteCheckpoint.mockImplementation(
    async ({ step, checkpoint, digest }) => {
      Object.assign(f.state, { checkpoint, checkpointDigest: digest });
      f.row.checkpointStep = step;
      return "null";
    },
  );
  async function saveError() {
    const path = "../../src/features/chat/agent/agentLoopResume.ts";
    const { formatAgentLoopToolResult } = await import(path);
    const { checkpoint } = f.state;
    const batch = buildAgentRunAdoptBatch(checkpoint, [ledgerEntry]);
    const cut = formatAgentLoopToolResult(
      {
        toolCallId: ledgerEntry.toolCallId,
        name,
        content: null,
        summary: "保存された要約",
        error: "保存された本文",
        tokensUsed: 0,
      },
      checkpoint.limits.tokenBudget,
      (text: string) => text.length,
    );
    const saved = buildAgentRunCutCheckpoint(checkpoint, batch, cut);
    if (!saved || typeof saved === "string") throw new Error("expected cut");
    const counted = buildAgentRunCutCheckpoint(saved.checkpoint, batch, {
      kind: "counters",
      counters: { ...checkpoint.counters, totalCalls: 1 },
    });
    if (!counted || typeof counted === "string")
      throw new Error("expected counters");
    f.state.checkpoint = counted.checkpoint;
    f.state.checkpointDigest = counted.digest;
    const [result] = counted.checkpoint.conversation.at(-1)!.results;
    expect(result).not.toHaveProperty("exposure");
    expect(result).toMatchObject({
      isError: true,
      content: "Error: 保存された本文",
    });
    return result;
  }
  return { ...f, ledgerEntry, setApproval, saveError };
}

for (const [name, saved] of [
  ["create_codex_entry", "未着"],
  ["update_codex_entry", "未着"],
  ["update_foreshadow", "未着"],
  ["create_codex_entry", "エラー"],
  ["update_codex_entry", "エラー"],
  ["create_codex_entry", "成功表示"],
  ["update_codex_entry", "成功表示"],
] as const) {
  it.each(["rejected", "superseded"] as const)(
    `${name} の %s を再開しても書き込まない（保存結果: ${saved}）`,
    async (outcome) => {
      const f = await endedWriteFixture(name, outcome);
      if (saved !== "未着") {
        const result = await f.saveError();
        if (saved === "成功表示") {
          Object.assign(result, {
            content: en.alreadyExecuted,
            summary: "保存された別の要約",
            tokensUsed: 42,
            isError: false,
            exposure: [],
          });
          f.refreshDigest();
        }
      }
      const ledger = structuredClone(f.state.ledger);
      const updateLedger = vi.fn();
      Object.assign(f.backend, { agentRunUpdateToolCall: updateLedger });
      const executeTool = vi.fn();
      const key = outcome === "rejected" ? "rejected" : "notExecuted";
      const resumePath = "../../src/features/chat/agent/agentLoopResume.ts";
      const loopPath = "../../src/features/chat/agent/agentLoop.ts";
      const { rebuildAgentLoopResume } = await import(resumePath);
      const { runAgentLoop } = await import(loopPath);
      for (const [index, fixedTexts] of [ja, ja, en].entries()) {
        const operationId = `resume-${index}`;
        const text = name === "update_foreshadow" ? ja[key] : fixedTexts[key];
        const result = fixedResult(f.ledgerEntry.toolCallId, key, text);
        await expect(f.status()).resolves.toMatchObject({ resumable: true });
        const response = await f.resume({
          ...batchRequest,
          operationId,
          requestId: operationId,
          expectedVersion: f.row.version,
          fixedTexts,
        });
        if (
          !isAgentRunResumeResponse(
            AGENT_RUN_RESUME_COMMANDS.resume,
            response,
          ) ||
          response.status !== "claimed" ||
          !response.bundle.batch
        )
          throw new Error("expected batch");
        const { batch } = response.bundle;
        expect(batch.turns.at(-1)!.results).toStrictEqual([result]);
        expect(f.adoptResume.mock.calls.at(-1)![5]).toStrictEqual(ledger);
        await expect(f.notify("resume_ack", { operationId })).resolves.toEqual({
          status: "recorded",
        });
        expect(f.state.checkpoint.conversation.at(-1)!.results).toStrictEqual([
          name === "update_foreshadow" || saved === "エラー"
            ? result
            : { ...result, exposure: [] },
        ]);
        const operation = { senderId: f.sender.id, projectId, operationId };
        await expect(
          f.recorder.recordCheckpointCut(operation, {
            kind: "injection",
            items: [],
            unrecorded: false,
            generation: response.version,
          }),
        ).resolves.toBe("recorded");
        const limits = { callLimitMessage: "", tokenBudgetMessage: "" };
        const restored = rebuildAgentLoopResume({
          ...batch,
          ...limits,
          currentLimits: batch.savedLimits,
        });
        const sendToLLM = vi
          .fn()
          .mockResolvedValue({ stopReason: "end_turn", blocks: [] });
        await runAgentLoop({
          ...restored,
          ...limits,
          tools: [{ name }],
          executeTool,
          sendToLLM,
          onProgress: vi.fn(),
          onTextChunk: vi.fn(),
        });
        expect(executeTool).not.toHaveBeenCalled();
        expect(sendToLLM.mock.calls[0][0].at(-1)).toEqual({
          role: "tool_result",
          toolUseId: result.toolUseId,
          content: result.content,
          isError: true,
        });
        if (index === 0)
          await expect(
            f.recorder.recordCheckpointCut(operation, {
              kind: "counters",
              counters: {
                ...batch.counters,
                totalCalls: restored.resume.totalCalls,
              },
            }),
          ).resolves.toBe("recorded");
        await f.recorder.interruptSender(f.sender.id, "renderer_lost");
        expect(f.row.status).toBe("interrupted");
        expect(f.state.ledger).toStrictEqual(ledger);
        expect(updateLedger).not.toHaveBeenCalled();
      }
    },
  );
}

async function resumeAndSend(f: Awaited<ReturnType<typeof batchFixture>>) {
  const sendToLLM = vi
    .fn()
    .mockResolvedValue({ stopReason: "end_turn", blocks: [] });
  const response = await f.resume();
  if (
    isAgentRunResumeResponse(AGENT_RUN_RESUME_COMMANDS.resume, response) &&
    response.status === "claimed" &&
    response.bundle.batch
  ) {
    const { batch } = response.bundle;
    const resumePath = "../../src/features/chat/agent/agentLoopResume.ts";
    const loopPath = "../../src/features/chat/agent/agentLoop.ts";
    const { rebuildAgentLoopResume } = await import(resumePath);
    const { runAgentLoop } = await import(loopPath);
    const limits = { callLimitMessage: "", tokenBudgetMessage: "" };
    const executeTool = vi.fn();
    await runAgentLoop({
      ...rebuildAgentLoopResume({
        ...batch,
        ...limits,
        currentLimits: batch.savedLimits,
      }),
      ...limits,
      tools: [{ name: batch.turns.at(-1)!.toolUses[0].name }],
      executeTool,
      sendToLLM,
      onProgress: vi.fn(),
      onTextChunk: vi.fn(),
    });
    expect(executeTool).not.toHaveBeenCalled();
  }
  return { response, sendToLLM };
}

function expectedSend(
  name: string,
  input: unknown,
  content: string,
  isError: boolean,
) {
  return Buffer.from(
    JSON.stringify([
      [
        { role: "assistant", content: "道具を使う前の応答", toolUses: [] },
        {
          role: "assistant",
          content: "応答",
          toolUses: [{ id: "call", name, input }],
        },
        { role: "tool_result", toolUseId: "call", content, isError },
      ],
      [{ name }],
    ]),
  );
}

const visibilityCases = [
  ["公開", "mentioned"],
  ["非公開", "hidden"],
  ["削除済み", "deleted"],
  ["検証不能", "invalid"],
  ["claim 後に非公開", "mentioned"],
] as const;

async function checkWriteResume(
  f: Awaited<ReturnType<typeof batchFixture>>,
  condition: string,
  expected: Buffer,
) {
  const { response, sendToLLM } = await resumeAndSend(f);
  if (condition === "公開") {
    expect(sendToLLM).toHaveBeenCalledOnce();
    expect(Buffer.from(JSON.stringify(sendToLLM.mock.calls[0]))).toEqual(
      expected,
    );
    return;
  }
  const after = condition === "claim 後に非公開";
  expect(f.claim).toHaveBeenCalledTimes(after ? 1 : 0);
  expect(f.adoptResume).not.toHaveBeenCalled();
  expect(sendToLLM).not.toHaveBeenCalled();
  expect(response).toEqual(notResumable);
  expect(f.interruptClaim).toHaveBeenCalledTimes(after ? 1 : 0);
  const hidden = after || condition === "非公開";
  expect(f.markHidden).toHaveBeenCalledTimes(hidden ? 1 : 0);
  await expect(
    f.readCandidate.mock.results.at(-1)!.value,
  ).resolves.toMatchObject({
    reason: hidden ? "blocked_hidden" : "unverifiable",
  });
}

for (const [name, action, approval, executionState] of [
  ["update_codex_entry", "fixed_executed", "approved", "committed"],
  ["update_codex_entry", "fixed_unexecuted", "none", "pending"],
  ["update_codex_entry", "fixed_expired", "expired", "pending"],
  ["update_codex_entry", "fixed_failed", "approved", "failed"],
  ["update_codex_entry", "reuse_result", "none", "committed"],
  ["create_codex_entry", "fixed_executed", "approved", "committed"],
  ["create_codex_entry", "fixed_executed", "none", "committed"],
  ["create_codex_entry", "reuse_result", "none", "committed"],
] as const) {
  it.each(visibilityCases)(
    `Codex 引数 ${name} ${action} ${approval}：%s`,
    async (condition, mode) => {
      const f = await endedWriteFixture(name, approval);
      const update = name === "update_codex_entry";
      const input = update
        ? {
            id: executionState === "committed" ? " entry " : "entry",
            name: "名前",
          }
        : { id: "model-id", name: "名前", type: "T" };
      const row = {
        ...f.ledgerEntry,
        canonicalArgs: input,
        executionState,
        capabilityState:
          executionState === "pending" ? "awaiting_approval" : "consumed",
      };
      f.state.ledger = [row];
      const id = update
        ? "entry"
        : `codex-entry:${agentAuthorityRequestId({ projectId, ...row, toolName: name })}`;
      const receipt = JSON.stringify(
        update ? { id } : { id, name: "名前", type: "T" },
      );
      if (action === "reuse_result") {
        f.state.checkpoint.counters = {
          ...f.state.checkpoint.counters,
          totalCalls: 1,
        };
        f.state.checkpoint.conversation.at(-1)!.results = [
          {
            toolUseId: "call",
            content: receipt,
            isError: false,
            tokensUsed: 1,
            exposure: [],
            summary: update
              ? "Updated codex entry entry"
              : "Created codex entry '名前' (T)",
          },
        ];
        f.refreshDigest();
      }
      f.setEntryMode(mode, undefined, id);
      if (condition === "claim 後に非公開")
        f.afterClaim(() => f.setEntryMode("hidden", undefined, id));
      const content = {
        fixed_executed: ja.alreadyExecuted,
        fixed_failed: `Error: ${ja.executionFailed}`,
        fixed_expired: `Error: ${ja.notExecuted}`,
        fixed_unexecuted: `Error: ${ja.notExecuted}`,
        reuse_result: receipt,
      }[action];
      await checkWriteResume(
        f,
        condition,
        expectedSend(name, input, content, executionState !== "committed"),
      );
    },
  );
}

const treeTool = "apply_ai_tree_plan";
const createNote = {
  op: "create",
  nodeType: "note",
  tempId: "tmp:note",
  parentRef: "tmp:folder",
  title: "メモ",
  synopsis: "概要",
};
const createFolder = {
  op: "create",
  nodeType: "folder",
  tempId: "tmp:folder",
  parentRef: null,
  title: "章",
};
const rename = { op: "rename", nodeId: "note", title: "改名" };

async function treeFixture(
  ops: unknown,
  executionState: "pending" | "failed" | "committed",
  approval: Parameters<typeof endedWriteFixture>[1],
) {
  const f = await endedWriteFixture(treeTool, approval);
  const input = { kind: "reorganize", ops };
  const row = {
    ...f.ledgerEntry,
    canonicalArgs: input,
    executionState,
    capabilityState:
      executionState === "committed" ? "consumed" : "awaiting_approval",
  };
  f.state.ledger = [row];
  const id = agentAuthorityRequestId({ projectId, ...row, toolName: treeTool });
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  db.exec(`CREATE TABLE undo_journal (id, project_id, entity_kind, change_event_uid, after_json);
    CREATE TABLE tree_nodes (id, project_id, node_type, context_mode, archived_at, parent_id, sort_order, story_time_order);
    CREATE TABLE projects (id, phase_resolution_mode);
    INSERT INTO projects VALUES ('project', 'reading');
    INSERT INTO tree_nodes VALUES ('note', 'project', 'note', NULL, NULL, NULL, 'a0', NULL),
      ('other', 'project', 'note', 'hidden', NULL, NULL, 'a1', NULL),
      ('folder', 'project', 'folder', 'hidden', NULL, NULL, 'a2', NULL);`);
  db.prepare("INSERT INTO undo_journal VALUES (?, ?, 'tree_batch', ?, ?)").run(
    id,
    projectId,
    id,
    JSON.stringify({ createdIds: ["folder", "note"] }),
  );
  const dbExecute = f.backend.dbExecute.getMockImplementation()!;
  f.backend.dbExecute.mockImplementation(async (sql, params) =>
    sql.includes("ai_policy")
      ? dbExecute(sql, params)
      : JSON.stringify({ rows: db.prepare(sql).all(...params.map(String)) }),
  );
  return { f, input, db };
}

it.each([
  ["tmp", [{ ...rename, nodeId: "tmp:1" }]],
  ["欠落", [{ ...rename, nodeId: "missing" }]],
  ["不正な ops", "invalid"],
  ["不正な要素", [null, {}]],
  ["未知の操作", [{ op: "unknown", nodeId: "note" }]],
] as const)(
  "木の引数 %s は失敗結果が保存されている時だけ続ける",
  async (_, ops) => {
    const { f } = await treeFixture(ops, "failed", "approved");
    await checkWriteResume(f, "検証不能", Buffer.alloc(0));
    await f.saveError();
    await expect(f.resume()).resolves.toMatchObject({ status: "claimed" });
  },
);

it.each(["rename", "move", "unknown"])(
  "木の引数 失敗結果が保存済みでも %s の nodeId が生きた非公開メモなら止める",
  async (op) => {
    const { f } = await treeFixture(
      [null, { op, nodeId: "other" }],
      "failed",
      "approved",
    );
    await f.saveError();
    await checkWriteResume(f, "非公開", Buffer.alloc(0));
  },
);

it.each(["folder", "scene"])(
  "木の引数 archived の %s の改名をそのまま送る",
  async (type) => {
    const { f, input, db } = await treeFixture(
      [rename],
      "committed",
      "approved",
    );
    db.prepare(
      "UPDATE tree_nodes SET node_type = ?, archived_at = 'now' WHERE id = 'note'",
    ).run(type);
    await checkWriteResume(
      f,
      "公開",
      expectedSend(treeTool, input, ja.alreadyExecuted, false),
    );
  },
);

it.each(["単独", "非公開メモと混在", "作成記録の欠落と混在"])(
  "木の引数 改名先の行が無い時は非公開を優先する：%s",
  async (which) => {
    const ops =
      which === "単独" ? [rename] : [rename, { ...rename, nodeId: "other" }];
    const { f, db } = await treeFixture(
      which === "作成記録の欠落と混在" ? [...ops, createNote] : ops,
      "committed",
      "approved",
    );
    db.exec(
      "DELETE FROM tree_nodes WHERE id = 'note'; DELETE FROM undo_journal",
    );
    await checkWriteResume(
      f,
      which === "単独" ? "検証不能" : "非公開",
      Buffer.alloc(0),
    );
  },
);

for (const [op, action, state, approval, text] of [
  ["create", "fixed_executed", "committed", "approved", ja.alreadyExecuted],
  ["rename", "fixed_executed", "committed", "approved", ja.alreadyExecuted],
  ["rename", "fixed_unexecuted", "pending", "none", ja.notExecuted],
  ["rename", "fixed_expired", "pending", "expired", ja.notExecuted],
  ["rename", "fixed_failed", "failed", "approved", ja.executionFailed],
  ["rename", "fixed_rejected", "failed", "rejected", ja.rejected],
  ["rename", "fixed_superseded", "failed", "superseded", ja.notExecuted],
] as const) {
  it.each(visibilityCases)(
    `木の引数 ${op} ${action}：%s`,
    async (condition, mode) => {
      const { f, input, db } = await treeFixture(
        op === "create" ? [createNote, createFolder] : [rename],
        state,
        approval,
      );
      const hide = () =>
        db.exec(
          "UPDATE tree_nodes SET context_mode = 'hidden' WHERE id = 'note'",
        );
      if (mode === "hidden") hide();
      if (mode === "deleted")
        db.exec("UPDATE tree_nodes SET archived_at = 'now' WHERE id = 'note'");
      if (mode === "invalid")
        db.exec("UPDATE tree_nodes SET context_mode = 1 WHERE id = 'note'");
      if (condition === "claim 後に非公開") f.afterClaim(hide);
      const error = state !== "committed";
      await checkWriteResume(
        f,
        condition,
        expectedSend(treeTool, input, error ? `Error: ${text}` : text, error),
      );
    },
  );
}

it.each([
  "DELETE FROM undo_journal",
  "UPDATE undo_journal SET project_id = 'other'",
  "UPDATE undo_journal SET change_event_uid = 'other'",
  "UPDATE undo_journal SET after_json = '{}'",
  `UPDATE undo_journal SET after_json = '{"createdIds":["note","note"]}'`,
  `UPDATE undo_journal SET after_json = '{"createdIds":["folder"]}'`,
])(
  "木の引数 作成記録を照合できなければ保存結果の ID を使わない：%s",
  async (sql) => {
    const { f, db } = await treeFixture(
      [createNote, createFolder],
      "committed",
      "approved",
    );
    db.exec(sql);
    const { checkpoint } = f.state;
    checkpoint.counters = { ...checkpoint.counters, totalCalls: 1 };
    checkpoint.conversation.at(-1)!.results = [
      {
        toolUseId: "call",
        content: JSON.stringify({ createdIds: ["folder", "note"] }),
        summary: "作成",
        tokensUsed: 1,
        isError: false,
      },
    ];
    f.refreshDigest();
    await checkWriteResume(f, "検証不能", Buffer.alloc(0));
  },
);

it.each([
  ["未確定の作成", "pending", [createNote, createFolder]],
  [
    "場面・章の作成",
    "committed",
    [createFolder, { ...createNote, nodeType: "scene" }],
  ],
  ["移動", "committed", [{ op: "move", nodeId: "other", newParentRef: null }]],
] as const)("木の引数 %s は対象を読まない", async (_, state, ops) => {
  const { f } = await treeFixture([...ops], state, "approved");
  await expect(f.resume()).resolves.toMatchObject({ status: "claimed" });
  expect(
    f.backend.dbExecute.mock.calls.every(([sql]) => sql.includes("ai_policy")),
  ).toBe(true);
});

it.each(["rejected", "superseded"] as const)(
  "%s の Codex 更新だけが指す対象も claim 後に非公開なら採用せず中断する",
  async (outcome) => {
    const f = await endedWriteFixture("update_codex_entry", outcome);
    await f.saveError();
    f.afterClaim(() => f.setEntryMode("hidden"));
    await expect(f.resume()).resolves.toEqual(notResumable);
    expect(f.markHidden).toHaveBeenCalledExactlyOnceWith(
      request.runId,
      "running",
    );
    expect(f.adoptResume).not.toHaveBeenCalled();
    expect(f.interruptClaim).toHaveBeenCalledOnce();
  },
);

it.each([
  ["台帳なし", "rejected", null],
  ["承認なし", "none", {}],
  ["別の呼び出し", "rejected", {}],
  ["承認済み", "approved", {}],
  [
    "権限エラー",
    "none",
    { capabilityState: "not_issued", executionState: "pending" },
  ],
  [
    "読み取りエラー",
    "none",
    { capabilityState: "not_issued", executionState: "pending" },
  ],
  [
    "発行後",
    "rejected",
    { capabilityState: "issued", executionState: "pending" },
  ],
  [
    "消費後",
    "rejected",
    { capabilityState: "consumed", executionState: "pending" },
  ],
  ["確定済み", "rejected", { executionState: "committed" }],
  ["実行中", "rejected", { executionState: "executing" }],
] as const)(
  "露出のない保存結果から再開しない: %s",
  async (condition, approval, patch) => {
    const name =
      condition === "読み取りエラー" ? "get_codex_entry" : "create_codex_entry";
    const f = await endedWriteFixture(name, "rejected");
    const saved = await f.saveError();
    Object.assign(saved, fixedResult(saved.toolUseId, "rejected", ja.rejected));
    f.refreshDigest();
    f.setApproval(
      approval,
      condition === "別の呼び出し" ? "other" : saved.toolUseId,
    );
    f.state.ledger = patch ? [{ ...f.ledgerEntry, ...patch }] : [];
    f.row.ledgerEntryCount = f.state.ledger.length;
    await expect(f.status()).resolves.toMatchObject({ resumable: false });
    await expect(f.resume()).resolves.toEqual(
      condition === "実行中" ? { status: "unavailable" } : notResumable,
    );
    if (condition !== "台帳なし" && condition !== "実行中") {
      await expect(
        f.readCandidate.mock.results[0].value,
      ).resolves.toMatchObject({
        kind: "stop",
        reason: "records_incomplete",
      });
    }
    expect(f.claim).not.toHaveBeenCalled();
  },
);

it.each(["none", "approved", "expired"] as const)(
  "対象変更の固定文だけでは承認行が %s なら再開しない",
  async (outcome) => {
    const f = await endedWriteFixture("update_codex_entry", "superseded");
    const { checkpoint } = f.state;
    checkpoint.counters = { ...checkpoint.counters, totalCalls: 1 };
    checkpoint.conversation.at(-1)!.results = [
      {
        ...fixedResult(f.ledgerEntry.toolCallId, "notExecuted", ja.notExecuted),
        exposure: [],
      },
    ];
    f.state.ledger = [{ ...f.ledgerEntry, executionState: "pending" }];
    f.refreshDigest();
    await expect(f.status()).resolves.toMatchObject({ resumable: true });
    f.setApproval(outcome);
    await expect(f.status()).resolves.toMatchObject({ resumable: false });
    await expect(f.resume()).resolves.toEqual(notResumable);
    expect(f.claim).not.toHaveBeenCalled();
  },
);

function savedFixedResult(
  f: Awaited<ReturnType<typeof batchFixture>>,
  key: keyof typeof ja,
) {
  const { checkpoint } = f.state;
  const { toolCallId } = f.ledgerEntry;
  const response = checkpoint.conversation.at(-1)!;
  if (key === "staleResult") {
    // 本文を保存しない読み取り結果は、完了済みの履歴でだけ固定文に置き換わる。
    checkpoint.phase = "awaiting_response";
    f.state.ledger = [{ ...f.ledgerEntry, name: "search_events" }];
    response.results = [
      {
        toolUseId: toolCallId,
        contentOmitted: true,
        isError: false,
        summary: "旧",
        tokensUsed: 1,
      },
    ];
  } else {
    const writeStates = {
      rejected: ["not_issued", "pending", "rejected"],
      notExecuted: ["awaiting_approval", "pending", null],
      alreadyExecuted: ["consumed", "committed", "approved"],
      executionFailed: ["consumed", "failed", "approved"],
    } as const;
    const [capabilityState, executionState, resolution] = writeStates[key];
    f.state.ledger = [
      {
        ...f.ledgerEntry,
        name: "update_foreshadow",
        capabilityState,
        executionState,
      },
    ];
    if (resolution) {
      f.backend.agentRunReadInteractions.mockResolvedValue(
        JSON.stringify([
          {
            interactionId: "approval",
            kind: "approval",
            status: "resolved",
            resolution,
            version: 1,
            toolCallId,
          },
        ]),
      );
    }
    response.results = [fixedResult(toolCallId, key, ja[key])];
  }
  checkpoint.counters = { ...checkpoint.counters, totalCalls: 1 };
  f.refreshDigest();
}

it.each([
  ...AGENT_RUN_FIXED_TEXT_KEYS.map(
    (key) => [key, { ...ja, [key]: "x" }] as const,
  ),
  ["日英混在", { ...ja, rejected: en.rejected }],
  ["別キーの正規訳", { ...ja, rejected: ja.executionFailed }],
  [
    "照会用仮文",
    Object.fromEntries(
      AGENT_RUN_FIXED_TEXT_KEYS.map((key) => [
        key,
        "x".repeat(FIXED_TEXT_MAX_BYTES),
      ]),
    ),
  ],
] as const)(
  "正規の保存結果があっても非正規の固定文（%s）では claim しない",
  async (_label, fixedTexts) => {
    const f = await batchFixture();
    savedFixedResult(f, "rejected");
    await expect(f.resume({ ...request, fixedTexts })).resolves.toEqual(
      notResumable,
    );
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.adoptResume).not.toHaveBeenCalled();
    expect(f.backend.agentRunWriteCheckpoint).not.toHaveBeenCalled();
  },
);

it("応答前に不要な非正規の固定文を載せても採用しない", async () => {
  const f = await fixture();
  await expect(
    f.resume({ ...request, fixedTexts: { ...ja, rejected: "x" } }),
  ).resolves.toEqual(notResumable);
  expect(f.backend.agentRunClaim).not.toHaveBeenCalled();
});

it.each(
  AGENT_RUN_FIXED_TEXT_KEYS.flatMap((key) =>
    [0, 1].map((extra) => [key, extra] as const),
  ),
)(
  "%s の照会用の採用サイズが上限 +%i byte：実 claim は正本で再計算する",
  async (key, extra) => {
    const f = await batchFixture();
    savedFixedResult(f, key);
    const { checkpoint } = f.state;
    const estimate = structuredClone(checkpoint);
    const { toolCallId } = f.ledgerEntry;
    estimate.conversation.at(-1)!.results = [
      fixedResult(toolCallId, key, "x".repeat(FIXED_TEXT_MAX_BYTES)),
    ];
    checkpoint.conversation[0].text += "a".repeat(
      deriveCheckpointByteCap(checkpoint.limits.tokenBudget) +
        extra -
        Buffer.byteLength(JSON.stringify(estimate)),
    );
    f.refreshDigest();
    await expect(f.status()).resolves.toMatchObject({
      phase: extra ? "not_resumable" : "resumable",
      resumeKind: extra ? null : "batch_resume",
      resumable: !extra,
    });
    expect(f.estimate).toHaveBeenCalledOnce();
    expect(f.readCandidate).not.toHaveBeenCalled();
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.interruptClaim).not.toHaveBeenCalled();
    expect(f.adoptResume).not.toHaveBeenCalled();
    expect(f.markHidden).not.toHaveBeenCalled();
    expect(f.backend.agentRunWriteCheckpoint).not.toHaveBeenCalled();
    expect(f.backend.dbExecute).not.toHaveBeenCalled();
    await expect(f.resume()).resolves.toMatchObject({
      status: "claimed",
      bundle: {
        batch: {
          turns: [
            { results: [] },
            { results: [fixedResult(toolCallId, key, ja[key])] },
          ],
        },
      },
    });
  },
);

it.each([
  ["ja", ja],
  ["en", en],
] as const)(
  "%s の実 claim：7 種の本文・要約・計数は返却と採用で一致する",
  async (_language, fixedTexts) => {
    const f = await batchFixture();
    savedFixedResult(f, "rejected");
    const { checkpoint } = f.state;
    const [history, pending] = checkpoint.conversation;
    const writes = [
      ["rejected", "resolved", "rejected", "pending", fixedTexts.rejected],
      ["unexecuted", null, null, "pending", fixedTexts.notExecuted],
      ["superseded", "superseded", null, "pending", fixedTexts.notExecuted],
      ["expired", "expired", null, "pending", fixedTexts.notExecuted],
      [
        "executed",
        "resolved",
        "approved",
        "committed",
        fixedTexts.alreadyExecuted,
      ],
      ["failed", "resolved", "approved", "failed", fixedTexts.executionFailed],
    ] as const;
    pending.toolUseIds = writes.map(([id]) => id);
    pending.results[0].toolUseId = "rejected";
    history.toolUseIds = ["stripped"];
    history.results = [
      {
        toolUseId: "stripped",
        contentOmitted: true,
        summary: "旧",
        tokensUsed: 2,
        isError: false,
      },
    ];
    f.state.ledger = [
      {
        ...f.ledgerEntry,
        executionId: history.executionId,
        toolCallId: "stripped",
        name: "search_events",
      },
      ...writes.map(([toolCallId, , , executionState]) => ({
        ...f.ledgerEntry,
        toolCallId,
        name: "update_foreshadow",
        capabilityState:
          executionState === "pending" ? "awaiting_approval" : "consumed",
        executionState,
      })),
    ];
    f.row.ledgerEntryCount = f.state.ledger.length;
    f.backend.agentRunReadInteractions.mockResolvedValue(
      JSON.stringify(
        writes.flatMap(([toolCallId, status, resolution]) =>
          status
            ? [
                {
                  interactionId: toolCallId,
                  toolCallId,
                  kind: "approval",
                  status,
                  resolution,
                  version: 1,
                },
              ]
            : [],
        ),
      ),
    );
    f.refreshDigest();
    const result = await f.resume({ ...request, fixedTexts });
    if (
      !isAgentRunResumeResponse("agent_run_resume", result) ||
      result.status !== "claimed" ||
      !result.bundle.batch
    )
      throw new Error("expected claimed batch");
    const expected = [
      [
        {
          toolUseId: "stripped",
          summary: fixedTexts.staleResult,
          content: `Error: ${fixedTexts.staleResult}`,
          isError: true,
          tokensUsed: 0,
        },
      ],
      writes.map(([toolUseId, , , , summary]) => ({
        toolUseId,
        summary,
        content: toolUseId === "executed" ? summary : `Error: ${summary}`,
        isError: toolUseId !== "executed",
        tokensUsed: 0,
      })),
    ];
    expect(result.bundle.batch.turns.map((turn) => turn.results)).toStrictEqual(
      expected,
    );
    expect(
      f.adoptResume.mock.calls[0][2].value.conversation.map(
        (turn) => turn.results,
      ),
    ).toStrictEqual(expected);
  },
);

const candidateReads = ["persistence", "checkpoint", "interactions"];
const gateReads = ["license", "db", "settings"];

function waitForApproval(
  f: Awaited<ReturnType<typeof batchFixture>>,
  toolName = "update_foreshadow",
) {
  const canonicalArgs =
    toolName === "update_codex_entry"
      ? { id: "entry", name: "名前" }
      : { id: "foreshadow", baseVersion: 1, title: "伏線" };
  const argsDigest = agentToolInputDigest(toolName, canonicalArgs)!;
  const { executionId, toolCallId } = f.ledgerEntry;
  const ledgerEntry: AgentRunLedgerEntry = {
    ...f.ledgerEntry,
    name: toolName,
    canonicalArgs,
    argsDigest,
    capabilityState: "awaiting_approval",
  };
  f.state.ledger = [ledgerEntry];
  const ref = { kind: "approval", interactionId: "approval", version: 1 };
  f.row.pending = ref;
  f.backend.agentRunReadInteractions.mockResolvedValue(
    JSON.stringify([
      { ...ref, toolCallId, status: "pending", resolution: null },
    ]),
  );
  const interaction = {
    interactionId: ref.interactionId,
    executionId,
    toolCallId,
    toolName,
    argsDigest,
    targetBasis: null,
  };
  const pending = { ...interaction, interactionVersion: ref.version };
  f.backend.agentRunGetPendingApproval.mockResolvedValue(
    JSON.stringify(pending),
  );
  return {
    pending,
    approval: {
      interaction: { ...interaction, version: ref.version },
      ledgerEntry,
    },
  };
}

it.each([
  ["再開可能", true],
  ["承認待ち", true],
  ["出し直すカードがない承認待ち", false],
  ["候補に pending ID だけ", false],
  ["候補に pending の版だけ", false],
  ["部分保存", true],
  ["隠した項目", false],
  ["注入記録が欠落", false],
] as const)(
  "%s の照会と claim は同じ判定になる",
  async (condition, allowed) => {
    const f = await batchFixture();
    if (condition === "承認待ち") waitForApproval(f);
    if (condition === "出し直すカードがない承認待ち")
      f.row.pending = {
        kind: "approval",
        interactionId: "approval",
        version: 1,
      };
    if (
      condition === "候補に pending ID だけ" ||
      condition === "候補に pending の版だけ"
    ) {
      // 実 view では waitingFor と連動するため、候補の欄だけ欠けるケースを作る。
      f.estimate.mockImplementation((reader, scope, view, backend) =>
        readStatus(
          reader,
          scope,
          {
            ...view,
            pendingId:
              condition === "候補に pending ID だけ" ? "approval" : null,
            pendingVersion: condition === "候補に pending の版だけ" ? 1 : null,
          },
          backend,
        ),
      );
      f.readCandidate.mockImplementation(async (...args) => {
        const candidate = await readBatchCandidate(...args);
        if (candidate.kind !== "candidate") throw new Error(candidate.reason);
        return {
          ...candidate,
          pending:
            condition === "候補に pending ID だけ"
              ? ["approval", null]
              : [null, 1],
        };
      });
    }
    if (condition === "部分保存")
      Object.assign(f.persistence, {
        assistantContentPresent: true,
        assistantPartial: true,
      });
    if (condition === "隠した項目") f.hideEntry();
    if (condition === "注入記録が欠落") {
      f.state.checkpoint.injection = { items: [], unrecorded: true };
      f.refreshDigest();
    }

    await expect(f.status()).resolves.toMatchObject({
      status: "found",
      phase: allowed ? "resumable" : "not_resumable",
      resumable: allowed,
      resumeKind: allowed ? "batch_resume" : null,
      contentAvailable: true,
    });
    expect(f.markHidden).not.toHaveBeenCalled();
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.adoptResume).not.toHaveBeenCalled();
    expect(f.backend.agentRunGetPendingApproval).not.toHaveBeenCalled();
    expect(f.estimate).toHaveBeenCalledOnce();
    expect(f.readCandidate).not.toHaveBeenCalled();
    await expect(f.resume()).resolves.toMatchObject({
      status: allowed ? "claimed" : "not_resumable",
    });
    expect(f.claim).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(f.markHidden).toHaveBeenCalledTimes(
      condition === "隠した項目" ? 1 : 0,
    );
    if (condition === "承認待ち")
      expect(
        f.backend.agentRunGetPendingApproval,
      ).toHaveBeenCalledExactlyOnceWith({ runId: request.runId });
  },
);

it.each([
  ["保存済み", "saved_pending_discard"],
  ["終端処理", "interrupted_during_save"],
  ["固定の再開不可理由", "not_resumable"],
  ["checkpoint 欠落", "not_resumable"],
  ["固定の門の停止", "blocked"],
  ["実行中", "waiting_for_recovery"],
  ["応答済みで台帳なし", "not_resumable"],
  ["backend なし", "not_resumable"],
] as const)(
  "%s の照会は既存の分類のまま候補を読まない",
  async (condition, phase) => {
    const f = await batchFixture();
    if (condition === "保存済み")
      Object.assign(f.persistence, {
        assistantMessageComplete: true,
        assistantContentPresent: true,
      });
    if (condition === "終端処理")
      Object.assign(f.row, {
        finalizingTargetStatus: "completed",
        finalizingTargetReason: "completed",
      });
    if (condition === "固定の再開不可理由")
      Object.assign(f.row, {
        resumable: false,
        notResumableReason: "hidden_source_read",
      });
    if (condition === "checkpoint 欠落")
      Object.assign(f.row, { checkpointStep: 0, checkpointBytes: 0 });
    if (condition === "固定の門の停止")
      f.row.resumeBlockDetail = "model_unavailable";
    if (condition === "実行中")
      Object.assign(f.row, { ...running, interruptReason: null });
    if (condition === "応答済みで台帳なし") {
      f.row.ledgerEntryCount = 0;
      f.state.ledger = [];
    }
    await expect(f.status(condition !== "backend なし")).resolves.toMatchObject(
      {
        phase,
        resumable: false,
        resumeKind: null,
      },
    );
    expect(f.estimate).not.toHaveBeenCalled();
  },
);

it("記録の旗が閉じている間の照会は、候補を判定せず、何も読まない", async () => {
  const f = await batchFixture();
  await expect(f.closedStatus()).resolves.toEqual({ status: "not_recording" });
  expect(f.estimate).not.toHaveBeenCalled();
  expect(f.backend.agentRunGetRunView).not.toHaveBeenCalled();
  expect(f.backend.dbExecute).not.toHaveBeenCalled();
  expect(f.backend.agentRunReadInteractions).not.toHaveBeenCalled();
});

it("backend があっても台帳が空の応答前は before_response のまま", async () => {
  const f = await fixture();
  const decide = vi.spyOn(batchCandidate, "readBatchResumeStatus");
  onTestFinished(() => decide.mockRestore());
  await expect(f.status()).resolves.toMatchObject({
    phase: "resumable",
    resumable: true,
    resumeKind: "before_response",
  });
  expect(decide).not.toHaveBeenCalled();
});

it.each([
  ["応答の監査あり", false],
  ["本文が空の返答を保存済み", false],
  ["返答を部分保存", false],
  ["監査も返答の保存もなし", true],
] as const)("応答前の照会と再開が一致する：%s", async (condition, allowed) => {
  const f = await fixture();
  if (condition === "応答の監査あり") f.auditExecutionIds.push("response");
  if (condition === "本文が空の返答を保存済み")
    f.persistence.assistantMessageComplete = true;
  if (condition === "返答を部分保存") {
    f.persistence.assistantContentPresent = true;
    f.persistence.assistantPartial = true;
  }

  const status = await f.status();
  expect(f.backend.agentRunClaim).not.toHaveBeenCalled();
  expect(f.backend.agentRunMarkNotResumable).not.toHaveBeenCalled();
  expect(f.backend.agentRunWriteCheckpoint).not.toHaveBeenCalled();
  await expect(f.resume()).resolves.toMatchObject({
    status: allowed ? "claimed" : "not_resumable",
  });
  expect(f.backend.agentRunClaim).toHaveBeenCalledTimes(allowed ? 1 : 0);
  expect(status).toMatchObject({
    status: "found",
    phase: allowed ? "resumable" : "not_resumable",
    resumable: allowed,
    resumeKind: allowed ? "before_response" : null,
    contentAvailable: true,
    reason: { kind: "interrupt", code: "app_shutdown" },
  });
});

it("応答前の照会は送信の制限中に監査を読まず、再開は制限の理由を返す", async () => {
  const f = await fixture();
  f.auditExecutionIds.push("response");
  f.gate.assertInvoke.mockImplementation((cmd) => {
    if (cmd === "send_agent_message") throw new Error("制限中");
  });
  await expect(f.status()).resolves.toMatchObject({
    phase: "resumable",
    resumable: true,
    resumeKind: "before_response",
  });
  expect(f.backend.dbExecute).not.toHaveBeenCalled();
  await expect(f.resume()).resolves.toEqual({
    status: "blocked",
    reason: "profile_egress",
  });
});

it.each(["読み込み失敗", "件数の型が不正"])(
  "応答前の照会で監査の %s でも本文を取得できる",
  async (condition) => {
    const f = await fixture();
    if (condition === "読み込み失敗")
      f.backend.dbExecute.mockRejectedValueOnce(new Error("read failed"));
    else
      f.backend.dbExecute.mockResolvedValueOnce(
        '{"rows":[{"audit_count":"0"}]}',
      );
    await expect(f.status()).resolves.toMatchObject({
      status: "found",
      phase: "not_resumable",
      resumable: false,
      resumeKind: null,
      contentAvailable: true,
      reason: { kind: "interrupt", code: "app_shutdown" },
    });
    expect(f.backend.dbExecute).toHaveBeenCalledOnce();
  },
);

it.each([
  ["版の変化", "unavailable"],
  ["期限", "unavailable"],
  ["workspace 切替", "refused"],
  ["窓の破棄", "refused"],
  ["権限の無効化", "refused"],
] as const)(
  "応答前の照会で監査を読む間の %s は %s",
  async (condition, status) => {
    const f = await fixture();
    f.backend.dbExecute.mockImplementationOnce(async () => {
      if (condition === "版の変化")
        f.backend.agentRunGetRunView.mockImplementationOnce(async () =>
          JSON.stringify({ ...f.row, version: f.row.version + 1 }),
        );
      if (condition === "workspace 切替") f.replaceBinding();
      if (condition === "窓の破棄") f.sender.isDestroyed.mockReturnValue(true);
      if (condition === "権限の無効化")
        f.gate.isIssuedCallerIdentity.mockReturnValue(false);
      if (condition === "期限") await new Promise(() => {});
      return '{"rows":[{"audit_count":0}]}';
    });
    if (condition === "期限")
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "performance"],
      });
    const result = f.status();
    if (condition === "期限") await vi.advanceTimersByTimeAsync(1_000);
    // 読めない応答は、同じ会話の参照（runId・version）の 2 欄を添える。
    await expect(result).resolves.toEqual(
      status === "unavailable"
        ? { status, runId: "run", version: 4 }
        : { status },
    );
    expect(f.backend.dbExecute).toHaveBeenCalledOnce();
  },
);

const discardTarget = {
  ...scope,
  runId: request.runId,
  expectedVersion: request.expectedVersion,
};

it.each([
  ["公開", true, true],
  ["基本設定を非公開", false, false],
  ["公開を解除した段階が外れた", false, false],
  ["読んだ段階を非公開", false, false],
  ["読んでいない段階を非公開", true, true],
  ["読んだ段階を削除", true, false],
  ["項目を完全に削除", true, false],
  ["公開のままゴミ箱へ", true, true],
  ["道具で読んだ段階を削除してゴミ箱へ", true, false],
  ["注入した段階を削除してゴミ箱へ", true, false],
  ["非公開のままゴミ箱へ", false, false],
  ["ゴミ箱の段階を読めない", false, false],
  ["削除の記録がないままゴミ箱へ", true, false],
  ["公開のまま版が変化", true, true],
  ["場面の版が変化", true, true],
  ["版の根拠なし", true, true],
  ["注入記録なし", false, false],
  ["道具の記録なし", false, false],
  ["Codex の読みが失敗", false, false],
  ["未知の道具", false, false],
  ["台帳と不一致", false, false],
  ["台帳の形が不正", false, false],
  ["現在値の読みが失敗", false, false],
  ["現在値の形が不正", false, false],
  ["項目数の上限超過", false, false],
] as const)("%s の再開と破棄の保存範囲", async (condition, resumable, keep) => {
  const f = await batchFixture();
  const { checkpoint } = f.state;
  checkpoint.turn = { ...checkpoint.turn, effectiveSceneId: "scene" };
  checkpoint.counters = { ...checkpoint.counters, totalCalls: 1 };
  const entry = {
    entryId: "entry",
    entryVersion: 1,
    released: condition === "公開を解除した段階が外れた",
    appliedPhases: [
      "読んだ段階を削除",
      "道具で読んだ段階を削除してゴミ箱へ",
      "注入した段階を削除してゴミ箱へ",
      "読んだ段階を非公開",
      "公開を解除した段階が外れた",
    ].includes(condition)
      ? [{ phaseId: "phase", phaseVersion: 1 }]
      : [],
  };
  const injected = condition === "注入した段階を削除してゴミ箱へ";
  if (injected) checkpoint.injection = { items: [entry], unrecorded: false };
  const scene = condition === "場面の版が変化" || condition === "版の根拠なし";
  if (!scene) f.state.ledger[0] = { ...f.ledgerEntry, name: "get_codex_entry" };
  checkpoint.conversation[1].results.push({
    toolUseId: "call",
    content: "道具の本文",
    summary: "要約",
    tokensUsed: 2,
    isError: condition === "Codex の読みが失敗",
    ...(condition === "場面の版が変化"
      ? {
          basis: [{ sourceKind: "tree_node", sourceId: "scene", version: "2" }],
        }
      : {}),
    ...(!scene &&
    condition !== "道具の記録なし" &&
    condition !== "Codex の読みが失敗"
      ? { exposure: injected ? [] : [entry] }
      : {}),
  });
  if (condition === "注入記録なし") delete checkpoint.injection;
  if (condition === "未知の道具")
    f.state.ledger[0] = { ...f.ledgerEntry, name: "unknown" };
  if (condition === "台帳と不一致")
    f.state.ledger[0] = { ...f.ledgerEntry, toolCallId: "other" };
  if (condition === "台帳の形が不正") f.state.ledger = [{}];
  if (condition === "項目数の上限超過")
    checkpoint.injection = {
      items: Array.from({ length: 4097 }, (_, i) => ({
        ...entry,
        entryId: `other-${i}`,
      })),
      unrecorded: false,
    };
  f.refreshDigest();
  const trash = condition.includes("ゴミ箱");
  f.setEntryMode(
    condition === "基本設定を非公開" || entry.released ? "hidden" : "mentioned",
    "scene",
  );
  const read = f.backend.dbExecute.getMockImplementation()!;
  f.backend.dbExecute.mockImplementation(async (sql, params) => {
    if (condition === "現在値の読みが失敗") throw new Error("SQL");
    if (condition === "現在値の形が不正") return "{}";
    if (sql.includes("FROM trash_items"))
      return JSON.stringify({
        rows: trash
          ? [
              {
                original_id: "entry",
                deleted_at: "2026-12-07T10:00:00Z",
                context_mode:
                  condition === "非公開のままゴミ箱へ" ? "hidden" : "mentioned",
                phases_unreadable:
                  condition === "ゴミ箱の段階を読めない" ? 1 : 0,
                context_mode_override: null,
              },
            ]
          : [],
      });
    // ゴミ箱の行は、対応する削除の記録がある時だけ公開の記録に数える。
    if (sql.includes("FROM change_events"))
      return JSON.stringify({
        rows:
          trash && condition !== "削除の記録がないままゴミ箱へ"
            ? [
                {
                  id: "entry",
                  op_type: "entry.delete",
                  sequence: 1,
                  timestamp: 1,
                },
              ]
            : [],
      });
    if (
      sql.includes("FROM codex_entries") &&
      (trash || condition === "項目を完全に削除")
    )
      return '{"rows":[]}';
    if (
      sql.includes("FROM codex_entry_phases") &&
      (condition === "読んだ段階を削除" || entry.released)
    )
      return '{"rows":[]}';
    if (sql.includes("SELECT id, version FROM tree_nodes"))
      return '{"rows":[{"id":"scene","version":3}]}';
    const result = await read(sql, params);
    if (
      sql.includes("FROM codex_entry_phases") &&
      condition.includes("段階を非公開")
    )
      return result.replace("mentioned", "hidden");
    if (
      sql.includes("FROM codex_entries") &&
      condition === "公開のまま版が変化"
    )
      return result.replace('"version":1', '"version":2');
    return result;
  });
  await expect(f.status()).resolves.toMatchObject({
    status: "found",
    resumable,
  });
  f.backend.agentRunReadInteractions.mockClear();
  await expect(
    f.invoke(AGENT_RUN_RESUME_COMMANDS.interruptedContent, discardTarget),
  ).resolves.toEqual({
    status: "found",
    next: "discard",
    userMessage: initial.checkpoint.origin.user,
    scope: keep ? "user_and_assistant" : "user_only",
    assistantMessage: keep
      ? {
          ...initial.checkpoint.origin.assistant,
          content: "道具を使う前の応答\n\n応答",
        }
      : null,
  });
  expect(f.backend.agentRunReadInteractions).not.toHaveBeenCalled();
  const resumed = await f.resume();
  if (resumable) expect(resumed).toMatchObject({ status: "claimed" });
  else expect(f.claim).not.toHaveBeenCalled();
});

it.each(["承認の形が不正", "承認の読み込み失敗", "digest が不一致"])(
  "候補の %s でも承認を読み直さず、照合できた返答だけ破棄前の保存を求める",
  async (condition) => {
    const f = await batchFixture();
    if (condition === "digest が不一致") f.state.checkpointDigest = "different";
    else if (condition === "承認の形が不正")
      f.backend.agentRunReadInteractions.mockResolvedValue("{}");
    else
      f.backend.agentRunReadInteractions.mockRejectedValue(
        new Error("read failed"),
      );
    await expect(f.status()).resolves.toMatchObject({
      status: "found",
      phase: "not_resumable",
      resumable: false,
      resumeKind: null,
      contentAvailable: true,
    });
    expect(f.estimate).toHaveBeenCalledOnce();
    const interactionReads = condition === "digest が不一致" ? 0 : 1;
    expect(f.backend.agentRunReadInteractions).toHaveBeenCalledTimes(
      interactionReads,
    );
    expect(f.markHidden).not.toHaveBeenCalled();
    const target = {
      ...scope,
      runId: request.runId,
      expectedVersion: request.expectedVersion,
    };
    await expect(
      f.invoke(AGENT_RUN_RESUME_COMMANDS.interruptedContent, target),
    ).resolves.toMatchObject({
      status: "found",
      next: "discard",
      scope:
        condition === "digest が不一致" ? "user_only" : "user_and_assistant",
      userMessage: initial.checkpoint.origin.user,
    });
    f.persistence.userMessageComplete = true;
    if (condition !== "digest が不一致") {
      await expect(
        f.invoke(AGENT_RUN_RESUME_COMMANDS.closeAfterPreserve, {
          ...target,
          operationId: "discard",
        }),
      ).resolves.toEqual({ status: "needs_preserve" });
      expect(f.backend.agentRunDiscard).not.toHaveBeenCalled();
      f.persistence.assistantMessageComplete = true;
      f.persistence.assistantContentPresent = true;
    }
    await expect(
      f.invoke(AGENT_RUN_RESUME_COMMANDS.closeAfterPreserve, {
        ...target,
        operationId: "discard",
      }),
    ).resolves.toEqual({ status: "discarded" });
    expect(f.estimate).toHaveBeenCalledOnce();
    expect(f.backend.agentRunReadInteractions).toHaveBeenCalledTimes(
      interactionReads,
    );
  },
);

it.each([
  "候補の版の変化",
  "Native の競合",
  "期限",
  "workspace 切替",
  "窓の破棄",
  "権限の消失",
  "候補の読みで拒否",
])("候補を読む間の %s は従来の照会エラーを返す", async (condition) => {
  const f = await batchFixture();
  if (condition === "候補の版の変化") {
    const readState =
      f.backend.agentRunReadResumeState.getMockImplementation()!;
    f.backend.agentRunReadResumeState
      .mockImplementationOnce(readState)
      .mockResolvedValueOnce(
        JSON.stringify({ ...f.row, ...f.state, version: f.row.version + 1 }),
      );
  } else {
    f.backend.agentRunReadInteractions.mockImplementation(async () => {
      if (condition === "Native の競合")
        throw new Error("AGENT_RUN_VERSION_OR_STATUS_MISMATCH");
      if (condition === "workspace 切替") f.replaceBinding();
      if (condition === "窓の破棄") f.sender.isDestroyed.mockReturnValue(true);
      if (condition === "権限の消失")
        f.gate.isIssuedCallerIdentity.mockReturnValue(false);
      if (condition === "候補の読みで拒否") throw new ReadFailure("refused");
      if (condition === "期限") await new Promise(() => {});
      return "[]";
    });
  }
  if (condition === "期限")
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const result = f.status();
  if (condition === "期限") {
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.backend.agentRunReadInteractions).toHaveBeenCalledOnce();
  }
  // 読めない応答は、同じ会話の参照（runId・version）の 2 欄を添える。
  const unavailable = ["候補の版の変化", "Native の競合", "期限"].includes(
    condition,
  );
  await expect(result).resolves.toEqual(
    unavailable
      ? { status: "unavailable", runId: "run", version: 4 }
      : { status: "refused" },
  );
});

it.each([
  "fixedTexts なし",
  "質問待ち",
  "カードのない承認待ち",
  "保存済み",
  "候補の pending",
])("台帳付きの %s は門の確認前に止め、claim しない", async (condition) => {
  const f = await batchFixture();
  f.license.status = "revoked";
  if (condition === "カードのない承認待ち" || condition === "質問待ち")
    f.row.pending = {
      interactionId: "approval",
      kind: condition === "質問待ち" ? "user_question" : "approval",
      version: 1,
    };
  if (condition === "保存済み") f.persistence.assistantMessageComplete = true;
  if (condition === "候補の pending") {
    // Native view では waitingFor と連動するため、候補にだけ値がある場合を作る。
    f.readCandidate.mockImplementationOnce(
      async (reader, input, view, backend) => {
        return readBatchCandidate(
          reader,
          input,
          {
            ...view,
            pendingId: "approval",
            pendingVersion: 1,
          },
          backend,
        );
      },
    );
  }
  await expect(
    f.resume(condition === "fixedTexts なし" ? request : batchRequest),
  ).resolves.toEqual(notResumable);
  const reads =
    condition === "保存済み"
      ? ["persistence"]
      : condition === "候補の pending" || condition === "カードのない承認待ち"
        ? candidateReads
        : [];
  expect(f.order()).toEqual(["view", ...reads]);
  expect(f.row.version).toBe(request.expectedVersion);
});

it("台帳付きの候補が読めなければ unavailable を返して claim しない", async () => {
  const f = await batchFixture();
  f.state.checkpointDigest = "different";
  await expect(f.resume()).resolves.toEqual({ status: "unavailable" });
  expect(f.order()).toEqual(["view", "persistence", "checkpoint"]);
});

it.each(["未完了応答", "完了履歴", "claim 後の再読"])(
  "%s：作成結果だけが非公開 ID を指しても、送信歴を保存しない",
  async (when) => {
    const f = await batchFixture();
    const row = {
      ...f.ledgerEntry,
      name: "create_codex_entry",
      canonicalArgs: { name: "N", type: "T" },
      capabilityState: "consumed",
      executionState: "committed",
    } as const;
    f.state.ledger = [row];
    const { checkpoint } = f.state;
    const last = checkpoint.conversation.at(-1)!;
    checkpoint.phase = when === "完了履歴" ? "awaiting_response" : "batch";
    checkpoint.counters = { ...checkpoint.counters, totalCalls: 1 };
    const id = `codex-entry:${agentAuthorityRequestId({ projectId, ...row, toolName: row.name })}`;
    last.results = [
      {
        toolUseId: row.toolCallId,
        content: JSON.stringify({ id, ...row.canonicalArgs }),
        summary: "Created codex entry 'N' (T)",
        isError: false,
        tokensUsed: 1,
        exposure: [],
      },
    ];
    f.refreshDigest();
    const invalidReceipt = () => {
      f.hideEntry();
      last.results[0].exposure = checkpoint.injection!.items;
      checkpoint.injection = { items: [], unrecorded: false };
      f.refreshDigest();
    };
    const afterClaim = when === "claim 後の再読";
    if (afterClaim) {
      f.setEntryMode("mentioned", undefined, id);
      f.afterClaim(invalidReceipt);
    } else invalidReceipt();
    await expect(f.status()).resolves.toMatchObject({ resumable: afterClaim });
    await expect(f.resume()).resolves.toEqual(notResumable);
    expect(f.markHidden).not.toHaveBeenCalled();
    expect(f.backend.agentRunMarkNotResumable).not.toHaveBeenCalled();
    expect(
      f.backend.dbExecute.mock.calls.filter(([sql]) =>
        sql.includes("FROM codex_entries"),
      ),
    ).toHaveLength(afterClaim ? 2 : 0);
    expect(f.claim).toHaveBeenCalledTimes(afterClaim ? 1 : 0);
    expect(f.interruptClaim).toHaveBeenCalledTimes(afterClaim ? 1 : 0);
    expect(f.adoptResume).not.toHaveBeenCalled();
  },
);

it.each(["interrupted", "running", "waiting_approval"] as const)(
  "台帳付きの候補で非公開になった項目は %s で印を付ける",
  async (status) => {
    const f = await batchFixture();
    if (status === "waiting_approval") waitForApproval(f);
    if (status === "interrupted") {
      f.license.status = "revoked";
      f.hideEntry();
    } else {
      f.afterClaim(f.hideEntry);
    }
    await expect(f.resume()).resolves.toEqual(notResumable);
    expect(f.markHidden).toHaveBeenCalledExactlyOnceWith(request.runId, status);
    expect(f.adoptResume).not.toHaveBeenCalled();
    if (status === "interrupted") {
      expect(f.order()).toEqual([
        "view",
        "persistence",
        "checkpoint",
        "db",
        "db",
        "db",
        "db",
        "db",
        "markHidden",
      ]);
      expect(f.row.version).toBe(request.expectedVersion);
    } else {
      expect(f.order().slice(-9)).toEqual([
        "persistence",
        "checkpoint",
        "db",
        "db",
        "db",
        "db",
        "db",
        "markHidden",
        "interruptClaim",
      ]);
      expect(f.row).toMatchObject({ status: "interrupted", version: 6 });
    }
  },
);

it("候補の読みの途中で sender の世代が変わると書き込まない", async () => {
  const f = await batchFixture();
  f.hideEntry();
  const readState = f.backend.agentRunReadResumeState.getMockImplementation()!;
  f.backend.agentRunReadResumeState.mockImplementationOnce(async () => {
    f.sender.emit("render-process-gone");
    return readState();
  });

  await expect(f.resume()).resolves.toEqual({ status: "refused" });
  await expect(f.readCandidate.mock.results[0].value).resolves.toMatchObject({
    kind: "stop",
    markHidden: true,
  });
  expect(f.markHidden).not.toHaveBeenCalled();
  expect(f.claim).not.toHaveBeenCalled();
  expect(f.adoptResume).not.toHaveBeenCalled();
});

it("台帳付きの候補を読んだ後で門が拒否すると claim(blocked) する", async () => {
  const f = await batchFixture();
  f.license.status = "revoked";
  await expect(f.resume()).resolves.toEqual(blockedClaim);
  expect(f.order()).toEqual(["view", ...candidateReads, "license", "claim"]);
  expect(f.claim).toHaveBeenCalledExactlyOnceWith(claimRequest, {
    kind: "blocked",
    detail: "license_restricted",
  });
});

it.each(["license_restricted", "profile_egress"])(
  "台帳付きの claim 後に %s で拒まれると失効や採用をせず中断する",
  async (reason) => {
    const f = await batchFixture();
    f.tokens.set("old", { executionId: "execution" });
    if (reason === "license_restricted")
      f.afterClaim(() => {
        f.license.status = "revoked";
      });
    else {
      let providerChecks = 0;
      f.gate.assertInvoke.mockImplementation((cmd) => {
        if (cmd === "send_agent_message" && ++providerChecks === 3)
          throw new Error("profile egress denied");
      });
    }

    await expect(f.resume()).resolves.toEqual({ status: "blocked", reason });
    expect(f.order()).toEqual([
      "view",
      ...candidateReads,
      ...gateReads,
      "claim",
      "view",
      ...candidateReads,
      ...(reason === "license_restricted"
        ? ["license"]
        : [...gateReads, "view"]),
      "interruptClaim",
    ]);
    expect(f.claim).toHaveBeenCalledExactlyOnceWith(claimRequest, {
      kind: "allowed",
    });
    expect(f.tokens.has("old")).toBe(true);
    expect(f.row).toMatchObject({ status: "interrupted", version: 6 });
  },
);

it.each(["台帳", "batch", "digest", "pending"])(
  "claim 後に候補の %s が違えば採用せず中断に戻す",
  async (change) => {
    const f = await batchFixture();
    if (change === "pending") {
      f.readCandidate.mockImplementation((reader, input, view, backend) =>
        readBatchCandidate(
          reader,
          input,
          view.status === "running"
            ? { ...view, pendingId: "approval", pendingVersion: 1 }
            : view,
          backend,
        ),
      );
    }
    f.afterClaim(() => {
      if (change === "台帳")
        f.state.ledger = [{ ...f.ledgerEntry, model: "other-model" }];
      if (change === "batch")
        f.state.checkpoint.conversation[0].text = "変わった応答";
      if (change === "digest")
        Object.assign(f.state.checkpoint, { phase: "approval" });
      f.refreshDigest();
    });

    await expect(f.resume()).resolves.toEqual({ status: "unavailable" });
    expect(f.order()).toEqual([
      "view",
      ...candidateReads,
      ...gateReads,
      "claim",
      "view",
      ...candidateReads,
      "interruptClaim",
    ]);
    expect(f.claim).toHaveBeenCalledExactlyOnceWith(claimRequest, {
      kind: "allowed",
    });
    expect(f.interruptClaim).toHaveBeenCalledExactlyOnceWith(
      {
        ...batchRequest,
        senderId: f.sender.id,
      },
      expect.any(Function),
    );
    expect(f.row).toMatchObject({ status: "interrupted", version: 6 });
  },
);

it("claim 後の門の読みで版が進んだら、失効も採用もせず後始末に進む", async () => {
  const f = await batchFixture();
  f.tokens.set("old", { executionId: "execution" });
  const readLicense = f.backend.getLicenseState.getMockImplementation()!;
  f.backend.getLicenseState
    .mockImplementationOnce(readLicense)
    .mockImplementationOnce(() => {
      f.row.version++;
      return readLicense();
    });

  await expect(f.resume()).resolves.toEqual({ status: "conflict" });
  expect(f.order().slice(-5)).toEqual([...gateReads, "view", "interruptClaim"]);
  expect(f.adoptResume).not.toHaveBeenCalled();
  expect(f.tokens.has("old")).toBe(true);
  expect(f.backend.agentRunInterrupt).not.toHaveBeenCalled();
  expect(f.row).toMatchObject({ status: "running", version: 6 });
});

it("台帳付きの claim は batch 全応答の許可を失効し、再読した候補を採用して返す", async () => {
  const f = await batchFixture();
  const fixedCall: AgentRunLedgerEntry = {
    ...f.ledgerEntry,
    toolCallId: "fixed-call",
    name: "update_foreshadow",
    capabilityState: "awaiting_approval",
  };
  f.row.ledgerEntryCount += 1;
  f.state.ledger.push(fixedCall);
  f.state.checkpoint.conversation.at(-1)!.toolUseIds.push(fixedCall.toolCallId);
  f.refreshDigest();
  const other = f.tokens.get("other");
  f.tokens.set("old-first", { executionId: "first-execution" });
  f.tokens.set("old-latest", { executionId: "execution" });
  f.auditExecutionIds.push("first-execution", "execution");
  const deleteToken = vi.spyOn(f.tokens, "delete");

  const result = await f.resume();
  expect([...f.tokens]).toEqual([["other", other]]);
  expect(deleteToken).toHaveBeenCalledTimes(2);
  for (const index of deleteToken.mock.invocationCallOrder)
    expect(index).toBeLessThan(f.adoptResume.mock.invocationCallOrder[0]);
  expect(f.order()).toEqual([
    "view",
    ...candidateReads,
    ...gateReads,
    "claim",
    "view",
    ...candidateReads,
    ...gateReads,
    "view",
    "adoptResume",
  ]);
  expect(f.claim).toHaveBeenCalledExactlyOnceWith(claimRequest, {
    kind: "allowed",
  });
  expect(f.backend.dbExecute.mock.calls.map(([sql]) => sql)).toEqual([
    "SELECT ai_policy FROM projects WHERE id = ? LIMIT 1",
    "SELECT ai_policy FROM projects WHERE id = ? LIMIT 1",
  ]);
  const [before, after] = await Promise.all(
    f.readCandidate.mock.results.map(({ value }) => value),
  );
  if (before.kind !== "candidate" || after.kind !== "candidate")
    throw new Error("expected candidates");
  expect(before).toEqual(after);
  expect(after.hasReissueCard).toBe(false);
  expect(after.batch.turns.at(-1)?.results).toMatchObject([
    { toolUseId: fixedCall.toolCallId, isError: true },
  ]);
  expect(before.adopted).not.toBe(after.adopted);
  expect(before.ledger).not.toBe(after.ledger);
  expect(f.adoptResume).toHaveBeenCalledExactlyOnceWith(
    { ...batchRequest, senderId: f.sender.id, status: "running" },
    canonicalJson(batchRequest),
    {
      value: {
        ...after.adopted,
        injection: { items: [], unrecorded: false, awaiting: 5 },
      },
      step: after.step,
      adoptedCreateIds: [],
    },
    expect.any(Number),
    { providerId: f.row.modelProviderId, endpointHash: f.row.endpointHash },
    after.ledger,
    undefined,
  );
  const [, , , , , ledger] = f.adoptResume.mock.calls[0];
  expect(after.adopted.injection).toStrictEqual({
    items: [],
    unrecorded: false,
  });
  expect(ledger).toBe(after.ledger);
  if (
    !isAgentRunResumeResponse(AGENT_RUN_RESUME_COMMANDS.resume, result) ||
    result.status !== "claimed"
  )
    throw new Error("expected claimed wire response");
  expect(result).toEqual({
    status: "claimed",
    runId: request.runId,
    version: 5,
    bundle: {
      userMessage: after.adopted.origin.user,
      assistantMessage: after.adopted.origin.assistant,
      turn: after.adopted.turn,
      batch: after.batch,
    },
  });
  expect(result.bundle.batch).toBe(after.batch);
});

it("最後の turn の結果がすべて固定された場合は executionId を渡さない", async () => {
  const f = await batchFixture();
  f.state.ledger = [
    {
      ...f.ledgerEntry,
      name: "update_foreshadow",
      capabilityState: "awaiting_approval",
    },
  ];
  await expect(f.resume()).resolves.toMatchObject({
    status: "claimed",
    bundle: {
      batch: {
        phase: "batch",
        turns: [
          expect.anything(),
          { results: [{ toolUseId: f.ledgerEntry.toolCallId, isError: true }] },
        ],
      },
    },
  });
  expect(f.adoptResume).toHaveBeenCalledOnce();
  expect(f.adoptResume.mock.calls[0][6]).toBeUndefined();
});

it.each(
  [
    "受領",
    "未着",
    "固定文のみ",
    "common.error",
    "再claim後に旧digest",
    "再claim後に非公開",
  ].flatMap((which) => [
    { operation: "作成", which },
    { operation: "更新", which },
  ]),
)(
  "別カード待ちで中断した Codex $operation：$which の照会・採用・再々開",
  async ({ operation, which }) => {
    const f = await batchFixture();
    const { pending } = waitForApproval(f);
    const update = operation === "更新";
    const entry = {
      ...f.ledgerEntry,
      name: update ? "update_codex_entry" : "create_codex_entry",
      toolCallId: update ? "updated" : "created",
      canonicalArgs: update
        ? { id: "entry", name: "N" }
        : { name: "N", type: "T" },
      capabilityState: "consumed",
      executionState: "committed",
    } as const;
    f.state.ledger.unshift(entry);
    f.row.ledgerEntryCount++;
    const last = f.state.checkpoint.conversation.at(-1)!;
    last.toolUseIds.unshift(entry.toolCallId);
    f.backend.agentRunReadInteractions.mockResolvedValue(
      JSON.stringify([
        {
          interactionId: "approved",
          kind: "approval",
          version: 1,
          toolCallId: entry.toolCallId,
          status: "resolved",
          resolution: "approved",
        },
        {
          interactionId: pending.interactionId,
          kind: "approval",
          version: 1,
          toolCallId: pending.toolCallId,
          status: "pending",
          resolution: null,
        },
      ]),
    );
    const id = update
      ? "entry"
      : `codex-entry:${agentAuthorityRequestId({ projectId, ...entry, toolName: entry.name })}`;
    f.setEntryMode("mentioned", undefined, id);
    const fixed = fixedResult(
      entry.toolCallId,
      "alreadyExecuted",
      ja.alreadyExecuted,
    );
    if (which === "固定文のみ") last.results.push({ ...fixed, exposure: [] });
    else if (which === "common.error")
      last.results.push({
        toolUseId: entry.toolCallId,
        content: "Error: An error occurred",
        summary: "An error occurred",
        isError: true,
        tokensUsed: 0,
      });
    else if (which !== "未着")
      last.results.push({
        toolUseId: entry.toolCallId,
        content: JSON.stringify(
          update ? { id } : { id, ...entry.canonicalArgs },
        ),
        summary: update
          ? `Updated codex entry ${id}`
          : "Created codex entry 'N' (T)",
        exposure: [],
        isError: false,
        tokensUsed: 7,
      });
    f.refreshDigest();
    if (which === "common.error" || which === "固定文のみ") {
      await expect(f.status()).resolves.toMatchObject({ resumable: false });
      await expect(f.resume()).resolves.toEqual(notResumable);
      await expect(
        f.readCandidate.mock.results.at(-1)!.value,
      ).resolves.toMatchObject({
        kind: "stop",
        reason: "records_incomplete",
      });
      expect(f.claim).not.toHaveBeenCalled();
      return;
    }
    Object.assign(f.lifecycle!, {
      approvalResume: async () => ({ kind: "opened" }),
    });
    f.backend.agentRunWriteCheckpoint.mockImplementation(
      async ({ step, checkpoint, digest }) => {
        Object.assign(f.state, { checkpoint, checkpointDigest: digest });
        f.row.checkpointStep = step;
        return "null";
      },
    );
    await expect(f.status()).resolves.toMatchObject({
      resumable: true,
      waitingFor: "approval",
    });
    await expect(f.resume()).resolves.toMatchObject({
      status: "claimed",
      bundle: { batch: { turns: [expect.anything(), { results: [fixed] }] } },
    });
    await expect(f.resume()).resolves.toEqual(notResumable);
    await expect(
      f.notify("resume_ack", { operationId: "wrong" }),
    ).resolves.toEqual({ status: "unrecorded" });
    expect(f.backend.agentRunWriteCheckpoint).not.toHaveBeenCalled();
    await expect(f.notify("resume_ack")).resolves.toEqual({
      status: "recorded",
    });
    expect(f.state.checkpoint.conversation.at(-1)!.results).toStrictEqual([
      which === "未着" ? fixed : { ...fixed, exposure: [] },
    ]);
    const generation = f.row.version;
    expect(f.state.checkpoint.injection?.awaiting).toBe(generation);
    await expect(
      f.recorder.recordCheckpointCut(
        { senderId: f.sender.id, projectId, operationId: request.operationId },
        {
          kind: "injection",
          items: [],
          unrecorded: false,
          generation,
        },
      ),
    ).resolves.toBe("recorded");
    await f.recorder.interruptSender(f.sender.id, "renderer_lost");
    const retry = {
      ...batchRequest,
      requestId: "retry",
      operationId: "retry",
      expectedVersion: f.row.version,
      fixedTexts: en,
    };
    if (which === "再claim後に非公開") {
      f.afterClaim(() => f.setEntryMode("hidden", undefined, id));
      await expect(f.resume(retry)).resolves.toEqual(notResumable);
      expect(f.claim).toHaveBeenCalledTimes(2);
      expect(f.adoptResume).toHaveBeenCalledOnce();
      expect(f.interruptClaim).toHaveBeenCalledOnce();
      expect(f.markHidden).toHaveBeenCalledExactlyOnceWith(
        request.runId,
        "waiting_approval",
      );
    } else if (which === "再claim後に旧digest") {
      await expect(f.status()).resolves.toMatchObject({ resumable: true });
      f.afterClaim(f.refreshDigest);
      await expect(f.resume(retry)).resolves.toEqual(notResumable);
      expect(f.adoptResume).toHaveBeenCalledTimes(1);
      expect(f.interruptClaim).toHaveBeenCalledOnce();
      expect(f.markHidden).not.toHaveBeenCalled();
    } else if (which === "受領") {
      await expect(f.resume(retry)).resolves.toMatchObject({
        status: "claimed",
        bundle: {
          batch: {
            turns: [
              expect.anything(),
              {
                results: [
                  fixedResult(
                    entry.toolCallId,
                    "alreadyExecuted",
                    en.alreadyExecuted,
                  ),
                ],
              },
            ],
          },
        },
      });
    } else {
      await expect(f.resume(retry)).resolves.toEqual(notResumable);
      await expect(
        f.readCandidate.mock.results.at(-1)!.value,
      ).resolves.toMatchObject({ kind: "stop", reason: "records_incomplete" });
    }
  },
);

async function researchWithApproval(
  order: "先に調査" | "先に承認" | "履歴",
  saved: boolean,
  record: { exposure?: readonly CheckpointExposureItem[] } = { exposure: [] },
) {
  const f = await batchFixture();
  const { pending } = waitForApproval(f);
  const checkpoint = f.state.checkpoint;
  checkpoint.counters = {
    ...checkpoint.counters,
    totalCalls: 3,
    research: { callCount: 3 },
  };
  const turn = checkpoint.conversation[order === "履歴" ? 0 : 1];
  const research = {
    ...f.ledgerEntry,
    executionId: turn.executionId,
    toolCallId: "research",
    name: "run_research",
    canonicalArgs: { task: "調査" },
  };
  // 台帳順ではなく応答内の実行順で判定する。
  f.state.ledger.push(research);
  f.row.ledgerEntryCount++;
  if (order === "先に承認") turn.toolUseIds.push(research.toolCallId);
  else turn.toolUseIds.unshift(research.toolCallId);
  const result = {
    toolUseId: research.toolCallId,
    content: JSON.stringify({ findings: "調査済み", toolCalls: 0 }),
    summary: "調査済み",
    isError: false,
    tokensUsed: 7,
    ...record,
  };
  if (saved) turn.results.push(result);
  f.refreshDigest();
  const reopen = vi.fn(async () => ({ kind: "opened" as const }));
  Object.assign(f.lifecycle!, { approvalResume: reopen });
  f.backend.agentRunWriteCheckpoint.mockImplementation(
    async ({ step, checkpoint, digest }) => {
      Object.assign(f.state, { checkpoint, checkpointDigest: digest });
      f.row.checkpointStep = step;
      return "null";
    },
  );
  return { ...f, pending, reopen, result };
}

it.each([true, false])(
  "承認待ちの前に調査を実行する回は照会と直接再開の両方で採用前に止める（保存結果: %s）",
  async (saved) => {
    const f = await researchWithApproval("先に調査", saved);
    if (saved) {
      f.row.interruptReason = "approval_timeout";
      f.persistence.assistantContentPresent = true;
      f.persistence.assistantPartial = true;
    }
    const before = structuredClone(f.state);
    const status = await f.status();
    const response = await f.resume();
    expect(status).toMatchObject({ resumable: false, resumeKind: null });
    expect(response).toEqual(notResumable);
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.adoptResume).not.toHaveBeenCalled();
    expect(f.markHidden).not.toHaveBeenCalled();
    expect(f.reopen).not.toHaveBeenCalled();
    expect(f.backend.agentRunWriteCheckpoint).not.toHaveBeenCalled();
    expect(f.row).toMatchObject({
      status: "interrupted",
      pending: { interactionId: "approval" },
    });
    expect(f.state).toStrictEqual(before);
  },
);

it("履歴の run_research は空の basis でも照会と直接再開を止め、欄がなければ保存本文を外す", async () => {
  const f = await researchWithApproval("履歴", true);
  const result = f.state.checkpoint.conversation[0].results[0];
  result.basis = [];
  f.refreshDigest();
  const assemble = vi.spyOn(
    await import("./agentRunResumeAssemble.js"),
    "assembleBatchResume",
  );
  onTestFinished(() => assemble.mockRestore());
  const stopped = {
    kind: "stop",
    reason: "records_incomplete",
    markHidden: false,
  };
  await expect(f.status()).resolves.toMatchObject({ resumable: false });
  await expect(assemble.mock.results[0].value).resolves.toEqual(stopped);
  await expect(f.resume()).resolves.toEqual(notResumable);
  await expect(f.readCandidate.mock.results[0].value).resolves.toEqual(stopped);
  expect(f.claim).not.toHaveBeenCalled();
  expect(f.adoptResume).not.toHaveBeenCalled();
  expect(f.markHidden).not.toHaveBeenCalled();

  delete result.basis;
  f.refreshDigest();
  await expect(f.status()).resolves.toMatchObject({ resumable: true });
  await expect(f.resume()).resolves.toMatchObject({
    status: "claimed",
    bundle: {
      batch: {
        turns: [
          { results: [fixedResult("research", "staleResult", ja.staleResult)] },
          { results: [] },
        ],
      },
    },
  });
  await expect(
    f.readCandidate.mock.results.at(-1)!.value,
  ).resolves.toMatchObject({
    kind: "candidate",
    strippedToolCallIds: ["research"],
  });
});

it("履歴の調査は固定文になり、後の応答で待つ承認の再提示を妨げない", async () => {
  const f = await researchWithApproval("履歴", true);
  await expect(f.status()).resolves.toMatchObject({ resumable: true });
  await expect(f.resume()).resolves.toMatchObject({
    status: "claimed",
    bundle: {
      batch: {
        turns: [
          { results: [{ toolUseId: "research", summary: ja.staleResult }] },
          { results: [] },
        ],
      },
    },
  });
  await expect(f.notify("resume_ack")).resolves.toEqual({ status: "recorded" });
  expect(f.reopen).toHaveBeenCalledOnce();
  expect(f.state.checkpoint.conversation[0].results[0].exposure).toEqual([]);
});

async function researchHistoryWithExposure() {
  const f = await researchWithApproval("履歴", true, {
    exposure: [
      { entryId: "entry", entryVersion: 1, appliedPhases: [], released: false },
    ],
  });
  // 注入には加えず、子が読んだ項目の公開状態だけを変える。
  f.setEntryMode("mentioned");
  return { ...f, hideEntry: () => f.setEntryMode("hidden") };
}

it("履歴の run_research が読んだ項目が公開のままなら固定文で再開する", async () => {
  const f = await researchHistoryWithExposure();
  await expect(f.resume()).resolves.toMatchObject({
    status: "claimed",
    bundle: {
      batch: {
        turns: [
          { results: [fixedResult("research", "staleResult", ja.staleResult)] },
          { results: [] },
        ],
      },
    },
  });
});

it.each(["interrupted", "waiting_approval"] as const)(
  "履歴の run_research が読んだ項目が %s で非公開になると固定文の採用前に回全体を止める",
  async (status) => {
    const f = await researchHistoryWithExposure();
    if (status === "interrupted") f.hideEntry();
    else f.afterClaim(f.hideEntry);
    const before = structuredClone(f.state);

    await expect(f.resume()).resolves.toEqual(notResumable);
    expect(f.markHidden).toHaveBeenCalledExactlyOnceWith(request.runId, status);
    const claimed = status === "waiting_approval";
    expect(f.claim).toHaveBeenCalledTimes(claimed ? 1 : 0);
    expect(f.interruptClaim).toHaveBeenCalledTimes(claimed ? 1 : 0);
    expect(f.adoptResume).not.toHaveBeenCalled();
    expect(f.reopen).not.toHaveBeenCalled();
    expect(f.backend.agentRunWriteCheckpoint).not.toHaveBeenCalled();
    expect(f.state).toStrictEqual(before);
  },
);

it.each(["scene", null])(
  "履歴の run_research で解除時の項目と Phase が不変なら hidden にしない（再開起点 %s）",
  async (effectiveSceneId) => {
    const activeSceneId = "scene";
    const item = {
      entryId: "entry",
      entryVersion: 2,
      released: true,
      appliedPhases: [{ phaseId: "phase", phaseVersion: 1 }],
    };
    const union = createResearchExposureUnion(activeSceneId, effectiveSceneId);
    union.add("search_codex", { exposure: [item] });
    const f = await researchWithApproval("履歴", true, union.finish());
    const checkpoint = f.state.checkpoint;
    checkpoint.turn = { ...checkpoint.turn, activeSceneId, effectiveSceneId };
    f.refreshDigest();
    f.setEntryMode("hidden", activeSceneId);

    const status = await f.status();
    const response = await f.resume();
    if (effectiveSceneId === null) {
      expect(status).toMatchObject({ resumable: false });
      expect(response).toEqual(notResumable);
      await expect(
        f.readCandidate.mock.results.at(-1)!.value,
      ).resolves.toMatchObject({
        kind: "stop",
        reason: "records_incomplete",
        markHidden: false,
      });
      expect(f.result).not.toHaveProperty("exposure");
      expect(f.claim).not.toHaveBeenCalled();
    } else {
      expect(f.result.exposure).toEqual([item]);
      expect(status).toMatchObject({ resumable: true });
      expect(response).toMatchObject({ status: "claimed" });
    }
    expect(f.markHidden).not.toHaveBeenCalled();
  },
);

it("先に承認を決着できる順なら決着後だけ子を再送でき、再中断に調査結果と計数を残す", async () => {
  const f = await researchWithApproval("先に承認", false);
  const { interactionId, interactionVersion, toolCallId, executionId } =
    f.pending;
  Object.assign(f.backend, {
    agentRunDecideApproval: async () => {
      f.row.pending = null;
      f.row.status = "running";
      f.row.version++;
      f.backend.agentRunReadInteractions.mockResolvedValue(
        JSON.stringify([
          {
            interactionId,
            kind: "approval",
            version: interactionVersion + 1,
            toolCallId,
            status: "resolved",
            resolution: "rejected",
          },
        ]),
      );
      return JSON.stringify(f.row);
    },
  });
  await expect(f.status()).resolves.toMatchObject({ resumable: true });
  await expect(f.resume()).resolves.toMatchObject({
    status: "claimed",
    bundle: {
      batch: {
        counters: { research: { callCount: 3 } },
        turns: [
          expect.anything(),
          { toolUses: [{ id: toolCallId }, { id: "research" }], results: [] },
        ],
      },
    },
  });
  await expect(f.notify("resume_ack")).resolves.toEqual({ status: "recorded" });
  expect(f.reopen).toHaveBeenCalledOnce();
  const key = {
    senderId: f.sender.id,
    projectId,
    operationId: request.operationId,
  };
  await expect(
    f.recorder.recordCheckpointCut(key, {
      kind: "injection",
      items: [],
      unrecorded: false,
      generation: f.row.version,
    }),
  ).resolves.toBe("recorded");
  const { sendAgentMessage, invoke } = registerSend(f);
  const send = () =>
    invoke({ sender: f.sender }, "send_agent_message", {
      ...f.settings,
      messages: [{ role: "user", content: "調査" }],
      tools: [],
      chatMessageId: "assistant",
      auditContext: {
        expectedWorkspacePath,
        projectId,
        operationId: request.operationId,
        executionId: "child-send",
        parentExecutionId: executionId,
        pathId: researchSubagentPathId,
      },
    });
  expect(f.row.status).toBe("waiting_approval");
  await expect(send()).resolves.toMatchObject({ ok: false });
  expect(sendAgentMessage).not.toHaveBeenCalled();
  await f.recorder.decideApproval({
    runId: request.runId,
    expectedVersion: f.row.version,
    interactionId,
    interactionVersion,
    decision: "rejected",
  });
  await expect(
    f.recorder.recordCheckpointCut(key, {
      kind: "tool_result",
      ...fixedResult(toolCallId, "rejected", ja.rejected),
    }),
  ).resolves.toBe("recorded");
  await expect(send()).resolves.toMatchObject({ ok: true });
  expect(sendAgentMessage).toHaveBeenCalledOnce();
  expect(f.backend.agentRunAddAuditExecutionId).toHaveBeenCalledWith({
    runId: request.runId,
    executionId: "child-send",
  });
  await expect(
    f.recorder.recordCheckpointCut(key, {
      kind: "tool_result",
      ...f.result,
    }),
  ).resolves.toBe("recorded");
  await expect(
    f.recorder.recordCheckpointCut(key, {
      kind: "counters",
      counters: {
        ...f.state.checkpoint.counters,
        totalCalls: 5,
        totalTokens: 7,
        research: { callCount: 4 },
      },
    }),
  ).resolves.toBe("recorded");
  await f.recorder.interruptSender(f.sender.id, "renderer_lost");
  expect(f.row.status).toBe("interrupted");
  expect(f.state.checkpoint.conversation.at(-1)?.results.at(-1)).toStrictEqual(
    f.result,
  );
  expect(f.state.checkpoint.counters.research.callCount).toBe(4);
  await expect(f.status()).resolves.toMatchObject({ resumable: true });
  await expect(
    f.resume({
      ...batchRequest,
      operationId: "retry",
      requestId: "retry",
      expectedVersion: f.row.version,
    }),
  ).resolves.toMatchObject({
    status: "claimed",
    bundle: {
      batch: {
        phase: "awaiting_response",
        counters: { research: { callCount: 4 } },
      },
    },
  });
  expect(f.reopen).toHaveBeenCalledOnce();
  expect(sendAgentMessage).toHaveBeenCalledOnce();
});

it.each(["公開", "非公開", "claim 後に非公開"])(
  "Codex 引数 reissue_card：%s",
  async (condition) => {
    const f = await batchFixture();
    waitForApproval(f, "update_codex_entry");
    f.setEntryMode(condition === "非公開" ? "hidden" : "mentioned");
    if (condition === "claim 後に非公開")
      f.afterClaim(() => f.setEntryMode("hidden"));
    const result = await f.resume();
    expect(f.claim).toHaveBeenCalledTimes(condition === "非公開" ? 0 : 1);
    expect(f.adoptResume).toHaveBeenCalledTimes(condition === "公開" ? 1 : 0);
    if (condition === "公開")
      expect(result).toMatchObject({ status: "claimed" });
    else expect(result).toEqual(notResumable);
  },
);

it("最後の応答に再発行するカードがあると実状態と承認の控えを渡す", async () => {
  const f = await batchFixture();
  const { approval } = waitForApproval(f);

  await expect(f.resume()).resolves.toMatchObject({
    status: "claimed",
    bundle: {
      batch: {
        phase: "batch",
        turns: [
          expect.anything(),
          { toolUses: [{ id: f.ledgerEntry.toolCallId }], results: [] },
        ],
      },
    },
  });
  expect(f.adoptResume).toHaveBeenCalledOnce();
  expect(f.adoptResume.mock.calls[0][0]).toMatchObject({
    status: "waiting_approval",
    approval,
  });
  expect(f.adoptResume.mock.calls[0][6]).toBe(f.ledgerEntry.executionId);
});

it.each([
  null,
  { interactionId: "別の承認" },
  { interactionVersion: 2 },
  { executionId: "別の応答" },
  { toolCallId: "別の呼び出し" },
  { toolName: "get_scene" },
  { argsDigest: "別の digest" },
])("claim 後の保留承認 %j が候補と合わなければ中断へ戻す", async (change) => {
  const f = await batchFixture();
  const { pending } = waitForApproval(f);
  f.backend.agentRunGetPendingApproval.mockResolvedValueOnce(
    JSON.stringify(change === null ? null : { ...pending, ...change }),
  );
  await expect(f.resume()).resolves.toEqual({ status: "unavailable" });
  expect(f.claim).toHaveBeenCalledOnce();
  expect(f.adoptResume).not.toHaveBeenCalled();
  expect(f.row).toMatchObject({ status: "interrupted", version: 6 });
});

it("承認 claim 後の view が running なら承認の詳細を読まずに中断へ戻す", async () => {
  const f = await batchFixture();
  waitForApproval(f);
  f.afterClaim(() => {
    f.row.status = "running";
    f.row.pending = null;
  });
  await expect(f.resume()).resolves.toEqual({ status: "conflict" });
  expect(f.backend.agentRunGetPendingApproval).not.toHaveBeenCalled();
  expect(f.adoptResume).not.toHaveBeenCalled();
  expect(f.row).toMatchObject({ status: "interrupted", version: 6 });
});

it.each(["awaiting_response", "最後より前の turn"])(
  "%s に未結果の道具があっても executionId を渡さない",
  async (condition) => {
    const f = await batchFixture();
    f.readCandidate.mockImplementation(async (...args) => {
      const candidate = await readBatchCandidate(...args);
      if (candidate.kind !== "candidate") return candidate;
      const { batch } = candidate;
      return {
        ...candidate,
        batch:
          condition === "awaiting_response"
            ? { ...batch, phase: "awaiting_response" }
            : {
                ...batch,
                turns: [
                  ...batch.turns,
                  { ...batch.turns[0], executionId: "last-no-tools" },
                ],
              },
      };
    });
    await expect(f.resume()).resolves.toMatchObject({ status: "claimed" });
    expect(f.adoptResume).toHaveBeenCalledOnce();
    expect(f.adoptResume.mock.calls[0][6]).toBeUndefined();
  },
);

it("台帳付きの同じ要求を再送しても書き込まない", async () => {
  const f = await batchFixture();
  expect(await f.resume()).toMatchObject({ status: "claimed" });
  const firstOrder = f.order();
  await expect(f.resume()).resolves.toEqual(notResumable);
  expect(f.operation).toHaveLastReturnedWith("replay");
  expect(f.order()).toEqual([...firstOrder, "view"]);
  expect(f.row).toMatchObject({ status: "running", version: 5 });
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
