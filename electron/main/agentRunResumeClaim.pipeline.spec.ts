import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { closeSync, openSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { summaryPlain } from "../shared/summaryDocument.js";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  AGENT_APPROVAL_ANSWER_COMMAND,
  AGENT_APPROVAL_BEGIN_COMMAND,
  AGENT_APPROVAL_GET_COMMAND,
  parseAgentApprovalBeginResult,
  parseAgentApprovalGetResult,
} from "../shared/agentApprovalChannel.js";
import {
  buildAiAuditBeginEvents,
  buildAiAuditCancelledEvents,
  buildAiAuditDispatchedEvent,
} from "../shared/aiAuditEvents.js";
import { AGENT_RUN_CHECKPOINT_COMMAND } from "../shared/agentRunCheckpointWire.js";
import { AGENT_RUN_FIXED_TEXT_LOCALES } from "../shared/agentRunFixedTextLocales.js";
import { AGENT_RUN_NOTIFY_COMMAND } from "../shared/agentRunLifecycleWire.js";
import { AGENT_RUN_RESUME_ACK_REPLY_MS } from "../shared/agentRunLimits.js";
import {
  AGENT_RUN_RESUME_COMMANDS,
  type AgentRunResumeRequests,
} from "../shared/agentRunResumeWire.js";
import {
  IPC,
  type Envelope,
  type NapiBackendLike,
} from "../shared/ipcContract.js";
import { deferred } from "../test-fixtures/deferred.js";
import type { AgentApprovalPendingInfo } from "./agentApprovalExchange.js";
import { createLegacyAgentApprovalHold } from "./agentApprovalLegacyHold.js";
import { createMainAgentApprovalExchange } from "./agentApprovalMainReads.js";
import { createAgentApprovalResume } from "./agentApprovalResume.js";
import { createAgentApprovalRuns } from "./agentApprovalRuns.js";
import { createAgentApprovalWaits } from "./agentApprovalWaits.js";
import {
  createAgentApprovalChangedHandler,
  createAgentApprovalIpcWiring,
} from "./agentApprovalWiring.js";
import { bindAdoptedCreateDigest } from "./agentRunAdoptedCreateDigest.js";
import type { AgentRunCheckpointV1 } from "./agentRunCheckpoint.js";
import { AGENT_RUN_TAKEOVER_STALE_SECS } from "./agentRunHeartbeat.js";
import { readyRead } from "./agentRunInterrupted.js";
import type { createAgentRunRecorder } from "./agentRunRecorder.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";
import { createProductAgentRunRecording } from "./agentRunRecordingFactory.js";
import {
  isSameBatchCandidate,
  readBatchResumeCandidate,
} from "./agentRunResumeBatchCandidate.js";
import { resolveAgentRunBinding } from "./agentRunStartBinding.js";
import { agentToolInputDigest } from "./agentToolInputDigest.js";
import {
  agentAuthorityRequestId,
  registerIpcRouter,
  type AgentAuthorityCapabilityGrant,
} from "./ipc.js";
import { createKeyStore } from "./keyStore.js";
import { canonicalJson, sha256Hex } from "./mainGrant.js";
import { createProfileEgressGate } from "./profileEgress.js";
import { openSqliteInChildProcess } from "./sqliteChildProcess.testSupport.js";
import { getWindow } from "./windows.js";
import { raceDeadline, TIMED_OUT } from "./workspaceSwitchOutcome.js";

// 監査の経路の名前（IPC の命令名ではない）。
const RESEARCH_PATH_ID = "agent_research_subagent";

const ipc = vi.hoisted(() => ({
  getWindow: vi.fn(),
  fromWebContents: vi.fn(),
  handle:
    vi.fn<
      (
        channel: string,
        handler: (
          event: { sender: unknown },
          command: string,
          args: unknown,
        ) => Promise<Envelope>,
      ) => void
    >(),
}));

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: ipc.fromWebContents },
  dialog: {},
  ipcMain: { handle: ipc.handle, on: vi.fn() },
}));
vi.mock("./windows.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./windows.js")>()),
  getWindow: ipc.getWindow,
}));

type NativeBackend = NapiBackendLike &
  Required<
    Pick<
      NapiBackendLike,
      | "codexCreate"
      | "codexUpdate"
      | "codexMutate"
      | "seedSampleWorkspace"
      | "openWorkspace"
      | "shutdownWorkspaceLifecycle"
      | "getLicenseState"
      | "agentRunClaim"
      | "agentRunGetRunView"
      | "agentRunMarkNotResumable"
      | "agentRunReadResumeState"
      | "agentRunReadTurnPersistence"
      | "agentRunUpdateToolCall"
      | "agentRunWriteCheckpoint"
    >
  >;

const addon = path.join(
  path.resolve(__dirname, "..", ".."),
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const require = createRequire(import.meta.url);
const { Backend } = require(addon) as {
  Backend: new (appData: string) => NativeBackend;
};

const { resume, interruptedStatus } = AGENT_RUN_RESUME_COMMANDS;
type Request = AgentRunResumeRequests[typeof resume];
const selection = { provider: "openai", model: "fixture-model" };
const executionId = "response";
const writeTool = {
  id: "write",
  name: "update_foreshadow",
  input: { id: "fixture-foreshadow", baseVersion: 1, title: "伏線" },
};
const readTool = { id: "read", name: "get_scene", input: { sceneId: "scene" } };
const entryId = "fixture-hidden-entry";
const fixedTexts = AGENT_RUN_FIXED_TEXT_LOCALES.ja;
const notResumable = { ok: true, value: { status: "not_resumable" } };
const recorded = { ok: true, value: { status: "recorded" } };
const unrecordedAck = { ok: true, value: { status: "unrecorded" } };

type Statement = {
  sql: string;
  params: (string | number)[];
  mode?: "all" | "get";
};

function runNode(outputFile: string, args: string[]) {
  // sandbox でも子プロセスの出力を取得できるよう、パイプを使わない。
  const output = openSync(outputFile, "w");
  try {
    execFileSync(process.execPath, args, {
      stdio: ["ignore", output, "inherit"],
      timeout: 15_000,
    });
  } finally {
    closeSync(output);
  }
  return readFileSync(outputFile, "utf8");
}

async function fixtureSql<T = unknown>(
  file: string,
  ...statements: Statement[]
): Promise<T> {
  // Native と SQLite の DB ハンドルを別プロセスに隔離する（子 process の helper）。
  const db = await openSqliteInChildProcess(file);
  try {
    await db.exec("PRAGMA foreign_keys = ON; BEGIN");
    const results: unknown[] = [];
    for (const { sql, params, mode = "run" } of JSON.parse(
      JSON.stringify(statements),
    ) as Statement[]) {
      const statement = db.prepare(sql);
      results.push(
        mode === "all"
          ? await statement.all(...params)
          : mode === "get"
            ? await statement.get(...params)
            : await statement.run(...params),
      );
    }
    await db.exec("COMMIT");
    return JSON.parse(JSON.stringify(results)) as T;
  } finally {
    await db.close();
  }
}

async function openMain(
  native: NativeBackend,
  appData: string,
  workspace: string,
  legacyApprovalEnabled = false,
) {
  const profile = await createProfileEgressGate(native);
  const opened = await native.openWorkspace(workspace);
  expect(["ready", "migrated"]).toContain(JSON.parse(opened).status);
  profile.observeWorkspaceOpenResult?.(opened, workspace);

  const waits = createAgentApprovalWaits();
  const runs = createAgentApprovalRuns({
    onChanged: (change) => changed(change),
  });
  const changed = createAgentApprovalChangedHandler({
    runs,
    waits,
    send: () => true,
  });
  const recording = createProductAgentRunRecording({
    backend: native,
    profile,
    approvalRuns: runs,
  });
  const { legacyRunRecording, approvalRecorder } = recording;
  if (
    !legacyRunRecording.enabled ||
    !legacyRunRecording.lifecycle ||
    !approvalRecorder
  )
    throw new Error("Run の記録器を起動できません");
  const { lifecycle } = legacyRunRecording;
  const recorder = legacyRunRecording.recorder as ReturnType<
    typeof createAgentRunRecorder
  >;
  const approvalResume = legacyApprovalEnabled
    ? vi.fn(
        createAgentApprovalResume({
          backend: native,
          profile,
          recorder: approvalRecorder,
          runs,
          waits,
        }),
      )
    : undefined;
  const sender = Object.assign(new EventEmitter(), {
    id: 8,
    isDestroyed: () => false,
  });
  const window = { id: 1, isDestroyed: () => false, webContents: sender };
  ipc.getWindow.mockReturnValue(window);
  ipc.fromWebContents.mockReturnValue(window);
  const secrets = createKeyStore(appData, {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (value) => Buffer.from(value),
    decryptString: (value) => value.toString(),
  });
  secrets.saveApiKey(selection.provider, null, "offline-fixture-key");
  ipc.handle.mockClear();
  registerIpcRouter(
    native,
    {},
    secrets,
    undefined,
    undefined,
    profile,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    approvalResume
      ? {
          ...legacyRunRecording,
          approvalHold: createLegacyAgentApprovalHold({
            backend: native,
            profile,
            recorder: approvalRecorder,
            runs,
            waits,
          }),
          lifecycle: {
            ...lifecycle,
            approvalResume,
          },
        }
      : legacyRunRecording,
    undefined,
    undefined,
    legacyApprovalEnabled
      ? createAgentApprovalIpcWiring({ runs, waits, legacyApprovalEnabled })
      : undefined,
  );
  const handler = ipc.handle.mock.calls.find(
    ([channel]) => channel === IPC.invoke,
  )?.[1];
  if (!handler) throw new Error("IPC が登録されていません");
  const invoke = (command: string, args: unknown) =>
    handler({ sender }, command, args);

  async function readCandidate(request: Request) {
    const reader = readyRead(
      resume,
      request,
      lifecycle,
      () => ({
        sender,
        win: getWindow("main") ?? null,
        callerIdentity: profile.issueCallerIdentity(sender.id),
      }),
      profile,
    );
    const { view } = await reader.readView(request.runId);
    return readBatchResumeCandidate(reader, request, view, native);
  }

  return {
    native,
    profile,
    recorder,
    recording,
    approvalRuns: runs,
    approvalResume,
    waits,
    sender,
    invoke,
    // 画面が AI の命令を送るのと同じ製品の router。agentRunRecorder.pipeline.spec.ts と同じ呼び方。
    route: invoke,
    readCandidate,
  };
}

async function decideFixtureApproval(
  { native, profile, recorder, sender }: Awaited<ReturnType<typeof openMain>>,
  {
    projectId,
    assistantMessageId,
    modelId,
  }: {
    projectId: string;
    assistantMessageId: string;
    modelId: string;
  },
  decision: "approved" | "rejected",
) {
  const call = {
    senderId: sender.id,
    projectId,
    executionId,
    toolName: writeTool.name,
    toolCallId: writeTool.id,
    modelInput: writeTool.input,
    chatMessageId: assistantMessageId,
    model: modelId,
  };
  const run = recorder.resolveRun(call);
  if (run.kind !== "recorded") throw new Error("記録済み Run がありません");
  const pending = deferred<AgentApprovalPendingInfo>();
  const exchange = createMainAgentApprovalExchange(
    {
      backend: native,
      profile,
      sender,
      projectId,
      identity: profile.issueCallerIdentity(sender.id),
    },
    {
      port: recorder,
      acquireWait: () => () => undefined,
      onPending: pending.resolve,
      newId: () => "approval",
      setTimer: () => () => {},
    },
  );
  const open = await exchange.observeResponse(call);
  if (!open) throw new Error("応答の承認対象を読めません");
  const controller = new AbortController();
  const outcome = open(run, controller.signal);
  onTestFinished(async () => {
    controller.abort();
    await outcome;
  });
  const opened = await Promise.race([pending.promise, outcome]);
  if (!("interactionId" in opened) || "kind" in opened)
    throw new Error(`承認を開けません: ${JSON.stringify(opened)}`);
  expect(
    exchange.resolve({
      senderId: sender.id,
      projectId,
      interactionId: opened.interactionId,
      decision,
    }),
  ).toBe("accepted");
  return outcome;
}

async function openRunFixture({
  withLedger = true,
  pending = false,
  exposeEntry = false,
  unrecorded = false,
  exchangeDecision,
  recordRejectedResult = false,
  responseSource,
  aiOwnedTitle = false,
  sceneId = null,
  activeSceneId = sceneId,
  releaseAt,
  writeOnly = false,
}: {
  withLedger?: boolean;
  pending?: boolean;
  exposeEntry?: boolean;
  unrecorded?: boolean;
  exchangeDecision?: "approved" | "rejected";
  recordRejectedResult?: boolean;
  responseSource?: "legacy" | "approval";
  /** AI が書ける伏線にする。既存の値がある項目は、権限の行が無いと人の項目として拒まれる。 */
  aiOwnedTitle?: boolean;
  sceneId?: string | null;
  activeSceneId?: string | null;
  releaseAt?: string;
  /** 書き込み 1 件だけの応答にする（固定の結果だけで応答が揃う）。 */
  writeOnly?: boolean;
} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "grimodex-resume-claim-"));
  const close: (() => Promise<unknown>)[] = [];
  onTestFinished(async () => {
    try {
      for (const shutdown of close.reverse()) await shutdown();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  async function backend(label: string) {
    const appData = path.join(root, label);
    await mkdir(appData);
    const native = new Backend(appData);
    let closed: Promise<string> | undefined;
    const shutdownNative = () =>
      (closed ??= native.shutdownWorkspaceLifecycle());
    close.push(shutdownNative);
    return { native, appData, shutdownNative };
  }
  const { native, appData, shutdownNative } = await backend("app-data");
  const { path: workspace, projectId } = JSON.parse(
    await native.seedSampleWorkspace(
      "ja",
      '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
    ),
  ) as { path: string; projectId: string };
  const file = path.join(workspace, "grimodex.db");
  const chatSessionId = "chat";
  await fixtureSql(file, {
    sql: "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
    params: [chatSessionId, projectId, "試験チャット"],
  });
  if (exposeEntry)
    await fixtureSql(file, {
      sql: "INSERT INTO codex_entries (id, project_id, context_mode, version) VALUES (?, ?, 'always', 1)",
      params: [entryId, projectId],
    });
  if (pending || exchangeDecision || responseSource)
    await fixtureSql(file, {
      sql: "INSERT INTO foreshadows (id, project_id, title, version, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0)",
      params: [
        writeTool.input.id,
        projectId,
        "更新前の伏線",
        writeTool.input.baseVersion,
      ],
    });
  if (aiOwnedTitle)
    await fixtureSql(file, {
      sql: "INSERT INTO narrative_field_authority (project_id, entity_kind, entity_id, field_path, owner_kind, explicit_lock, version, updated_at) VALUES (?, 'foreshadow', ?, '/title', 'ai', 0, 0, '1970-01-01T00:00:00Z')",
      params: [projectId, writeTool.input.id],
    });
  async function connect(
    native: NativeBackend,
    appData: string,
    workspacePath = workspace,
  ) {
    const main = await openMain(
      native,
      appData,
      workspacePath,
      pending || responseSource === "approval",
    );
    close.push(() => main.recording.shutdown());
    return main;
  }
  const main = await connect(native, appData);
  const { recorder } = main;
  const binding = resolveAgentRunBinding(
    JSON.parse(await native.getAiSettings()),
    selection,
  );
  if (!binding || binding.reason) throw new Error("接続先を解決できません");
  const turn = {
    senderId: exchangeDecision || responseSource ? main.sender.id : 7,
    projectId,
    chatSessionId,
    operationId: "original-turn",
    userMessageId: "user-message",
    assistantMessageId: "assistant-message",
    route: "legacy",
    ...binding,
  } as const;
  const started = await recorder.start({
    ...turn,
    userMessage: "依頼",
    w0: {
      userCreatedAt: "2026-12-03T03:00:00.000Z",
      assistantCreatedAt: "2026-12-03T03:00:00.001Z",
      turn: {
        activeSceneId,
        effectiveSceneId: sceneId,
        mentionedSceneIds: [],
        mentionedCodexIds: [],
        commandInstruction: null,
      },
      limits: { tokenBudget: 19_200, maxToolCalls: 12, maxUserQuestions: 8 },
    },
  });
  if (started.kind !== "recorded") throw new Error("Run を開始できません");
  const { runId } = started;
  await expect(
    recorder.recordCheckpointCut(turn, {
      kind: "injection",
      items: exposeEntry
        ? [
            {
              entryId,
              entryVersion: 1,
              appliedPhases: releaseAt
                ? [{ phaseId: "public", phaseVersion: 1 }]
                : [],
              released: !!releaseAt,
            },
          ]
        : [],
      unrecorded,
    }),
  ).resolves.toBe("recorded");
  if (withLedger && !responseSource) {
    await expect(
      recorder.recordResponse({
        ...turn,
        executionId,
        chatMessageId: turn.assistantMessageId,
        model: turn.modelId,
        toolUses: writeOnly ? [writeTool] : [writeTool, readTool],
      }),
    ).resolves.toBe("recorded");
  }

  const approvalOutcome = exchangeDecision
    ? await decideFixtureApproval(main, turn, exchangeDecision)
    : undefined;
  if (recordRejectedResult) {
    expect(approvalOutcome).toEqual({ kind: "rejected" });
    await expect(
      main.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
        operationId: turn.operationId,
        projectId,
        expectedWorkspacePath: workspace,
        cut: {
          kind: "tool_result",
          toolUseId: writeTool.id,
          content: `Error: ${fixedTexts.rejected}`,
          summary: fixedTexts.rejected,
          isError: true,
          tokensUsed: 0,
        },
      }),
    ).resolves.toEqual(recorded);
  }
  if (withLedger && !exchangeDecision && !responseSource) {
    const call = { executionId, toolCallId: writeTool.id };
    const digest = agentToolInputDigest(writeTool.name, writeTool.input);
    const resolution = recorder.resolveRun({ ...turn, executionId });
    if (!digest || resolution.kind !== "recorded")
      throw new Error("承認対象を解決できません");
    const interactionId = "approval";
    const approval = await resolution.transact((expectedVersion) =>
      recorder.openApproval({
        ...call,
        runId,
        expectedVersion,
        interactionId,
        toolName: writeTool.name,
        argsDigest: digest,
        request: "伏線を更新する",
        targetBasis: pending
          ? [
              {
                sourceKind: "foreshadow",
                sourceId: writeTool.input.id,
                version: String(writeTool.input.baseVersion),
              },
            ]
          : null,
      }),
    );
    if (!pending) {
      await resolution.transact((expectedVersion) =>
        recorder.decideApproval({
          runId,
          expectedVersion,
          interactionId,
          interactionVersion: approval.interactionVersion,
          decision: "approved",
        }),
      );
      // 既存の合成応答には IPC が出した許可がないため、確定済みの台帳行を直接用意する。
      await recorder.updateToolCall(runId, call, {
        mainOwnedProvenanceId: "committed-provenance",
        capabilityState: "issued",
      });
      await recorder.updateToolCall(runId, call, {
        capabilityState: "consumed",
        executionState: "committed",
      });
    }
  }
  const snapshot = async (db = file) => {
    const [run, interactions, claims] = await fixtureSql<
      [
        {
          version: number;
          status: string;
          execution_owner: string;
          checkpoint: string | null;
          checkpoint_step: number;
          checkpoint_digest: string | null;
          tool_call_ledger: string;
        },
        unknown[],
        unknown[],
      ]
    >(
      db,
      {
        sql: "SELECT * FROM agent_runs WHERE run_id = ?",
        params: [runId],
        mode: "get",
      },
      {
        sql: "SELECT * FROM agent_run_interactions WHERE run_id = ? ORDER BY interaction_id",
        params: [runId],
        mode: "all",
      },
      {
        sql: "SELECT * FROM idempotency_requests WHERE domain = 'agent_run_claim' AND project_id = ? ORDER BY request_id",
        params: [projectId],
        mode: "all",
      },
    );
    return { run, interactions, claims };
  };
  const scope = { projectId, chatSessionId, expectedWorkspacePath: workspace };
  const resumeRequest = (expectedVersion: number): Request => ({
    ...scope,
    ...selection,
    runId,
    expectedVersion,
    operationId: "resumed-turn",
    requestId: "resume-request",
    fixedTexts,
  });

  return {
    ...main,
    root,
    file,
    workspace,
    turn,
    approvalOutcome,
    runId,
    snapshot,
    scope,
    resumeRequest,
    shutdownNative,
    async reopen(workspacePath: string) {
      const opened = await backend("reopened");
      return connect(opened.native, opened.appData, workspacePath);
    },
  };
}

type RunFixture = Awaited<ReturnType<typeof openRunFixture>>;

async function interruptFixture(f: RunFixture, notResumableReason?: string) {
  await expect(
    f.recorder.interruptSender(f.turn.senderId, "renderer_lost"),
  ).resolves.toEqual([]);
  const before = await f.snapshot();
  expect(before.run).toMatchObject({
    status: "interrupted",
    resumable: notResumableReason ? 0 : 1,
    ...(notResumableReason ? { not_resumable_reason: notResumableReason } : {}),
    resume_block_detail: null,
    resume_blocked_at: null,
  });
  expect(before.claims).toEqual([]);
  return { ...f, before, request: f.resumeRequest(before.run.version) };
}

async function openFixture(options?: Parameters<typeof openRunFixture>[0]) {
  return interruptFixture(await openRunFixture(options));
}

type Fixture = Awaited<ReturnType<typeof openFixture>>;

const writeCall = { executionId, toolCallId: writeTool.id };
const unexecuted = {
  toolUseId: writeTool.id,
  content: `Error: ${fixedTexts.notExecuted}`,
  summary: fixedTexts.notExecuted,
  isError: true,
  tokensUsed: 0,
};

async function sendFixtureResponse(
  f: RunFixture,
  tools: { id: string; name: string; input: Record<string, unknown> }[],
  {
    responseId = executionId,
    parentExecutionId = null,
    operationId = f.turn.operationId,
    messages = [],
  }: {
    responseId?: string;
    parentExecutionId?: string | null;
    operationId?: string;
    messages?: unknown[];
  } = {},
) {
  const blocks = tools.map((tool) => ({ type: "tool_use", ...tool }));
  // 外部の応答だけを固定し、応答の記録と許可の発行は製品 IPC を通す。
  const provider = vi
    .spyOn(f.native, "sendAgentMessage")
    .mockResolvedValue(JSON.stringify({ blocks }));
  try {
    const result = await f.invoke("send_agent_message", {
      ...selection,
      messages,
      tools: [],
      chatMessageId: f.turn.assistantMessageId,
      auditContext: {
        projectId: f.scope.projectId,
        expectedWorkspacePath: f.workspace,
        operationId,
        executionId: responseId,
        parentExecutionId,
        pathId: "chat_agent_main",
      },
    });
    if (!result.ok) throw new Error(result.error);
    expect(result.value).toMatchObject({ blocks });
    return result.value as {
      agentAuthorityCapabilities?: Record<
        string,
        AgentAuthorityCapabilityGrant
      >;
    };
  } finally {
    provider.mockRestore();
  }
}

function requireLegacyGrant(
  response: Awaited<ReturnType<typeof sendFixtureResponse>>,
  toolCallId = writeTool.id,
) {
  const grant = response.agentAuthorityCapabilities?.[toolCallId];
  if (!grant) throw new Error("旧式の許可が発行されませんでした");
  return grant;
}

function readFixtureApproval(f: RunFixture, call = writeCall) {
  const { projectId } = f.scope;
  return vi.waitFor(
    async () => {
      const result = await f.invoke(AGENT_APPROVAL_GET_COMMAND, {
        projectId,
        ...call,
      });
      const card = result.ok ? parseAgentApprovalGetResult(result.value) : null;
      if (card?.kind !== "awaiting")
        throw new Error("承認の回答待ちを読めません");
      return card.interactionId;
    },
    { timeout: 5_000 },
  );
}

async function approveFixtureWrite(
  f: RunFixture,
  call = writeCall,
  whileWaiting?: () => unknown,
) {
  const begin = f.invoke(AGENT_APPROVAL_BEGIN_COMMAND, call);
  const { projectId } = f.scope;
  const interactionId = await readFixtureApproval(f, call);
  await whileWaiting?.();
  await expect(
    f.invoke(AGENT_APPROVAL_ANSWER_COMMAND, {
      projectId,
      interactionId,
      decision: "approved",
    }),
  ).resolves.toEqual({ ok: true, value: "accepted" });
  const result = await raceDeadline(begin, 5_000);
  if (result === TIMED_OUT) throw new Error("承認の応答が返りませんでした");
  const approval = result.ok
    ? parseAgentApprovalBeginResult(result.value)
    : null;
  if (approval?.kind !== "approved")
    throw new Error("承認の許可が発行されませんでした");
  return approval.grant;
}

function writeFixtureForeshadow(
  f: RunFixture,
  grant: AgentAuthorityCapabilityGrant | undefined,
  call = writeCall,
) {
  const { projectId } = f.scope;
  const { id: foreshadowId, baseVersion, title } = writeTool.input;
  const requestId = agentAuthorityRequestId({
    ...call,
    projectId,
    toolName: writeTool.name,
  });
  return f.route("agent_foreshadow_update", {
    payload: {
      ...call,
      projectId,
      requestId,
      sessionId: "writer-session",
      origin: "ai-apply",
      foreshadowId,
      baseVersion,
      title,
      chatMessageId: grant?.chatMessageId ?? f.turn.assistantMessageId,
      mainOwnedProvenanceId: grant?.mainOwnedProvenanceId,
      agentAuthorityCapability: grant?.capability,
    },
  });
}

async function readFixtureForeshadow(f: RunFixture) {
  const [row] = await fixtureSql<{ title: string; version: number }[]>(f.file, {
    sql: "SELECT title, version FROM foreshadows WHERE project_id = ? AND id = ?",
    params: [f.scope.projectId, writeTool.input.id],
    mode: "get",
  });
  if (!row) throw new Error("版を確認する伏線がありません");
  return row;
}

async function readWriteLedger(f: RunFixture) {
  const ledger = JSON.parse(
    (await f.snapshot()).run.tool_call_ledger,
  ) as AgentRunLedgerEntry[];
  return ledger.find(
    (row) => row.executionId === executionId && row.toolCallId === writeTool.id,
  );
}

function expectUnexecutedBatch(
  result: Envelope,
  f: RunFixture,
  tools: unknown[],
) {
  expect(result).toMatchObject({
    ok: true,
    value: {
      status: "claimed",
      runId: f.runId,
      bundle: {
        batch: {
          phase: "batch",
          turns: [
            {
              executionId,
              toolUses: tools,
              results: [unexecuted],
            },
          ],
        },
      },
    },
  });
}

async function setFixtureChatPolicy(fixture: Fixture, enabled: boolean) {
  await fixtureSql(fixture.file, {
    sql: "UPDATE projects SET ai_policy = json_set(ai_policy, '$.toggles.chat', json(?)) WHERE id = ?",
    params: [enabled ? "true" : "false", fixture.request.projectId],
  });
}

async function expectNoClaim(
  fixture: Fixture,
  request = fixture.request,
  hidden = false,
) {
  const claim = vi.spyOn(fixture.native, "agentRunClaim");
  try {
    await expect(fixture.invoke(resume, request)).resolves.toEqual(
      notResumable,
    );
    expect(claim).not.toHaveBeenCalled();
    expect(await fixture.snapshot()).toEqual(
      hidden
        ? {
            ...fixture.before,
            run: {
              ...fixture.before.run,
              resumable: 0,
              not_resumable_reason: "hidden_source_read",
            },
          }
        : fixture.before,
    );
  } finally {
    claim.mockRestore();
  }
}

it("1 台帳のある回を再開し、同じ世代の注入と計数が届けば再中断後も claim できる", async () => {
  const f = await openFixture();
  const {
    runId,
    expectedVersion,
    operationId,
    projectId,
    expectedWorkspacePath,
  } = f.request;
  const resumed = { operationId, projectId, expectedWorkspacePath };
  const fixedWrite = {
    toolUseId: writeTool.id,
    content: fixedTexts.alreadyExecuted,
    summary: fixedTexts.alreadyExecuted,
    isError: false,
    tokensUsed: 0,
  };
  expect(f.before.run).toMatchObject({
    tool_call_ledger: expect.any(String),
  });
  await expect(f.route(interruptedStatus, f.scope)).resolves.toMatchObject({
    ok: true,
    value: {
      status: "found",
      runId,
      version: expectedVersion,
      runStatus: "interrupted",
      phase: "resumable",
      resumable: true,
      resumeKind: "batch_resume",
    },
  });
  expect(await f.snapshot()).toEqual(f.before);
  const candidate = await f.readCandidate(f.request);
  if (candidate.kind !== "candidate") throw new Error(candidate.reason);
  expect(candidate.ledger).toMatchObject([
    { toolCallId: writeTool.id, executionState: "committed" },
    { toolCallId: readTool.id, executionState: "pending" },
  ]);
  await expect(f.route(resume, f.request)).resolves.toMatchObject({
    ok: true,
    value: {
      status: "claimed",
      runId,
      version: expectedVersion + 1,
      bundle: {
        batch: {
          phase: "batch",
          turns: [
            {
              executionId,
              results: [fixedWrite],
            },
          ],
        },
      },
    },
  });
  await expect(
    f.invoke(AGENT_RUN_NOTIFY_COMMAND, { ...resumed, event: "resume_ack" }),
  ).resolves.toEqual(recorded);
  const afterAck = (await f.snapshot()).run;
  expect(afterAck.checkpoint_step).toBe(f.before.run.checkpoint_step + 1);
  expect(afterAck.version).toBe(expectedVersion + 1);
  expect(JSON.parse(afterAck.checkpoint!).injection).toStrictEqual({
    items: [],
    unrecorded: false,
    awaiting: expectedVersion + 1,
  });
  await expect(
    f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
      ...resumed,
      cut: {
        kind: "injection",
        items: [],
        unrecorded: false,
        generation: expectedVersion + 1,
      },
    }),
  ).resolves.toEqual(recorded);
  expect(
    JSON.parse((await f.snapshot()).run.checkpoint!).injection,
  ).toStrictEqual({
    items: [],
    unrecorded: false,
  });
  const result = {
    toolUseId: readTool.id,
    content: "続きの本文",
    summary: "続きの本文",
    isError: false,
    tokensUsed: 3,
  };
  await expect(
    f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
      ...resumed,
      cut: { kind: "tool_result", ...result },
    }),
  ).resolves.toEqual(recorded);
  await expect(
    f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
      ...resumed,
      cut: {
        kind: "counters",
        counters: {
          ...candidate.adopted.counters,
          totalCalls: 2,
          totalTokens: 3,
        },
      },
    }),
  ).resolves.toEqual(recorded);
  const checkpoint = JSON.parse(
    await f.native.agentRunReadResumeState({ runId }),
  ) as {
    checkpointStep: number;
    checkpoint: AgentRunCheckpointV1;
  };
  expect(checkpoint.checkpointStep).toBe(f.before.run.checkpoint_step + 4);
  expect(checkpoint.checkpoint.conversation[0]?.results).toEqual([
    fixedWrite,
    result,
  ]);
  await expect(
    f.recorder.interruptSender(f.sender.id, "renderer_lost"),
  ).resolves.toEqual([]);
  const before = await f.snapshot();
  expect(before.run).toMatchObject({
    status: "interrupted",
    version: expectedVersion + 2,
  });
  await expect(
    f.invoke(resume, {
      ...f.request,
      expectedVersion: before.run.version,
      operationId: "second-resume",
      requestId: "second-request",
    }),
  ).resolves.toMatchObject({
    ok: true,
    value: { status: "claimed", runId, version: expectedVersion + 3 },
  });
});

it("再開中に再中断した batch は、計数が届いた後なら、二度目の ACK と注入を受けて続行できる", async () => {
  const f = await interruptFixture(await openRunFixture({ writeOnly: true }));
  const { operationId, projectId, expectedWorkspacePath, expectedVersion } =
    f.request;
  const scope = { operationId, projectId, expectedWorkspacePath };
  const firstRequest = f.request;
  const candidate = await f.readCandidate(f.request);
  if (candidate.kind !== "candidate") throw new Error(candidate.reason);
  await expect(f.invoke(resume, firstRequest)).resolves.toMatchObject({
    ok: true,
    value: { status: "claimed", version: expectedVersion + 1 },
  });
  await expect(acknowledgeFixtureResume(f, firstRequest)).resolves.toEqual(
    recorded,
  );
  await expect(
    f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
      ...scope,
      cut: {
        kind: "injection",
        items: [],
        unrecorded: false,
        generation: expectedVersion + 1,
      },
    }),
  ).resolves.toEqual(recorded);
  // 計数の checkpoint が届いてから再中断する（届く前の再開は既存の試験で拒否を確かめる）。
  await expect(
    f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
      ...scope,
      cut: {
        kind: "counters",
        counters: { ...candidate.adopted.counters, totalCalls: 1 },
      },
    }),
  ).resolves.toEqual(recorded);
  await expect(
    f.recorder.interruptSender(f.sender.id, "renderer_lost"),
  ).resolves.toEqual([]);
  const interrupted = await f.snapshot();
  const secondRequest = {
    ...firstRequest,
    expectedVersion: interrupted.run.version,
    operationId: "second-resume",
    requestId: "second-request",
  };
  await expect(f.invoke(resume, secondRequest)).resolves.toMatchObject({
    ok: true,
    value: { status: "claimed", version: interrupted.run.version + 1 },
  });
  await expect(acknowledgeFixtureResume(f, secondRequest)).resolves.toEqual(
    recorded,
  );
  await expect(
    f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
      ...scope,
      operationId: "second-resume",
      cut: {
        kind: "injection",
        items: [],
        generation: interrupted.run.version + 1,
        unrecorded: true,
      },
    }),
  ).resolves.toEqual(recorded);
  expect(JSON.parse((await f.snapshot()).run.checkpoint!).injection).toEqual({
    items: [],
    unrecorded: true,
  });
});

it("二度目の claim の後、注入して計数の前に落ちた回は、三度目の再開を拒む", async () => {
  // 注入の分が計数されないまま次の再開が通ると、予算の数え落ちになるため、拒む側を確かめる。
  const f = await interruptFixture(await openRunFixture({ writeOnly: true }));
  const { operationId, projectId, expectedWorkspacePath, expectedVersion } =
    f.request;
  const scope = { operationId, projectId, expectedWorkspacePath };
  const candidate = await f.readCandidate(f.request);
  if (candidate.kind !== "candidate") throw new Error(candidate.reason);
  await expect(f.invoke(resume, f.request)).resolves.toMatchObject({
    ok: true,
    value: { status: "claimed", version: expectedVersion + 1 },
  });
  await expect(acknowledgeFixtureResume(f, f.request)).resolves.toEqual(
    recorded,
  );
  await expect(
    f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
      ...scope,
      cut: {
        kind: "injection",
        items: [],
        unrecorded: false,
        generation: expectedVersion + 1,
      },
    }),
  ).resolves.toEqual(recorded);
  await expect(
    f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
      ...scope,
      cut: {
        kind: "counters",
        counters: { ...candidate.adopted.counters, totalCalls: 1 },
      },
    }),
  ).resolves.toEqual(recorded);
  await expect(
    f.recorder.interruptSender(f.sender.id, "renderer_lost"),
  ).resolves.toEqual([]);
  const interrupted = await f.snapshot();
  const secondRequest = {
    ...f.request,
    expectedVersion: interrupted.run.version,
    operationId: "second-resume",
    requestId: "second-request",
  };
  await expect(f.invoke(resume, secondRequest)).resolves.toMatchObject({
    ok: true,
    value: { status: "claimed", version: interrupted.run.version + 1 },
  });
  await expect(acknowledgeFixtureResume(f, secondRequest)).resolves.toEqual(
    recorded,
  );
  // 二度目の注入の分（計数されていない）を書いてから、計数の前に落とす。
  await expect(
    f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
      ...scope,
      operationId: "second-resume",
      cut: {
        kind: "injection",
        items: [],
        generation: interrupted.run.version + 1,
        unrecorded: true,
      },
    }),
  ).resolves.toEqual(recorded);
  await expect(
    f.recorder.interruptSender(f.sender.id, "renderer_lost"),
  ).resolves.toEqual([]);
  const third = await f.readCandidate({
    ...f.request,
    expectedVersion: (await f.snapshot()).run.version,
    operationId: "third-resume",
    requestId: "third-request",
  });
  expect(third.kind).toBe("stop");
});

it.each([
  { when: "注入の後・計数の前", sendCounters: false },
  { when: "計数の後", sendCounters: true },
])(
  "固定の結果だけで応答が揃う batch は、$when に再中断した時の次の再開を、計数の到着で分ける",
  async ({ sendCounters }) => {
    // 再開した loop は、固定の結果だけの batch を AI の呼び出しなしで処理し、直後に計数を送る。
    const f = await interruptFixture(await openRunFixture({ writeOnly: true }));
    const { operationId, projectId, expectedWorkspacePath, expectedVersion } =
      f.request;
    const resumed = { operationId, projectId, expectedWorkspacePath };
    const candidate = await f.readCandidate(f.request);
    if (candidate.kind !== "candidate") throw new Error(candidate.reason);
    await expect(f.invoke(resume, f.request)).resolves.toMatchObject({
      ok: true,
      value: { status: "claimed", version: expectedVersion + 1 },
    });
    await expect(
      f.invoke(AGENT_RUN_NOTIFY_COMMAND, { ...resumed, event: "resume_ack" }),
    ).resolves.toEqual(recorded);
    await expect(
      f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
        ...resumed,
        cut: {
          kind: "injection",
          items: [],
          unrecorded: false,
          generation: expectedVersion + 1,
        },
      }),
    ).resolves.toEqual(recorded);
    if (sendCounters)
      await expect(
        f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
          ...resumed,
          cut: {
            kind: "counters",
            counters: { ...candidate.adopted.counters, totalCalls: 1 },
          },
        }),
      ).resolves.toEqual(recorded);
    await expect(
      f.recorder.interruptSender(f.sender.id, "renderer_lost"),
    ).resolves.toEqual([]);
    const second = await f.readCandidate({
      ...f.request,
      expectedVersion: expectedVersion + 2,
      operationId: "second-resume",
      requestId: "second-request",
    });
    // 計数の前に落ちた回は、理由を問わず止まる側（計数が結果に追いつくまでの一瞬）。
    expect(second.kind).toBe(sendCounters ? "candidate" : "stop");
  },
);

it.each(["空の cut", "組み直し前", "組み直し後", "応答前の監査 cancel"])(
  "再開の送信前に中断：%s で abandoned に戻した回をもう一度 claim できる",
  async (when) => {
    const beforeResponse = when === "応答前の監査 cancel";
    const rebuild = when === "組み直し前" || when === "組み直し後";
    const f = await openFixture({
      withLedger: !beforeResponse,
      writeOnly: rebuild,
    });
    const { operationId, projectId, expectedWorkspacePath, expectedVersion } =
      f.request;
    const scope = { operationId, projectId, expectedWorkspacePath };
    await fixtureSql(f.file, {
      sql: "INSERT INTO codex_entries (id, project_id, context_mode, version) VALUES ('first', ?, 'always', 1), ('second', ?, 'always', 1)",
      params: [projectId, projectId],
    });
    await expect(f.invoke(resume, f.request)).resolves.toMatchObject({
      ok: true,
      value: { status: "claimed", version: expectedVersion + 1 },
    });
    await expect(acknowledgeFixtureResume(f, f.request)).resolves.toEqual(
      recorded,
    );
    const injection = (id?: string) =>
      expect(
        f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
          ...scope,
          cut: {
            kind: "injection",
            items: id
              ? [
                  {
                    entryId: id,
                    entryVersion: 1,
                    appliedPhases: [],
                    released: false,
                  },
                ]
              : [],
            unrecorded: false,
            generation: expectedVersion + 1,
          },
        }),
      ).resolves.toEqual(recorded);
    if (when === "空の cut") await injection();
    else await injection("first");
    if (rebuild) {
      const { counters } = JSON.parse(
        (await f.snapshot()).run.checkpoint!,
      ) as AgentRunCheckpointV1;
      await expect(
        f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
          ...scope,
          cut: { kind: "counters", counters: { ...counters, totalCalls: 1 } },
        }),
      ).resolves.toEqual(recorded);
      if (when === "組み直し後") await injection("second");
      const saved = JSON.parse(
        (await f.snapshot()).run.checkpoint!,
      ) as AgentRunCheckpointV1;
      expect(saved.injection?.items.map(({ entryId }) => entryId)).toEqual(
        when === "組み直し後" ? ["first", "second"] : ["first"],
      );
    }
    if (beforeResponse) {
      const audit = {
        operationId,
        executionId: "first-attempt",
        parentExecutionId: null,
        pathId: "chat_agent_main",
        appVersion: "test",
      };
      const now = Date.now();
      await expect(
        f.invoke("ai_audit_append_batch", {
          projectId,
          expectedWorkspacePath,
          events: [
            ...buildAiAuditBeginEvents(audit, { request: selection }, now),
            buildAiAuditDispatchedEvent(audit, {}, now),
            ...buildAiAuditCancelledEvents(
              audit,
              { value: "send-authority-lost", redactions: [] },
              {},
              now,
            ),
          ],
        }),
      ).resolves.toMatchObject({ ok: true });
    }
    await expect(
      f.invoke(AGENT_RUN_NOTIFY_COMMAND, {
        ...scope,
        event: "closed",
        word: "abandoned",
      }),
    ).resolves.toEqual(recorded);
    await expect(f.invoke(interruptedStatus, f.scope)).resolves.toMatchObject({
      ok: true,
      value: {
        status: "found",
        runStatus: "interrupted",
        version: expectedVersion + 2,
        phase: "resumable",
        resumable: true,
        resumeKind: beforeResponse ? "before_response" : "batch_resume",
      },
    });
    await expect(
      f.invoke(resume, {
        ...f.request,
        expectedVersion: expectedVersion + 2,
        operationId: "second-resume",
        requestId: "second-request",
      }),
    ).resolves.toMatchObject({
      ok: true,
      value: { status: "claimed", version: expectedVersion + 3 },
    });
  },
);

it.each([
  ["組み直しに含まない", true],
  ["組み直しに含み送信前に中断", false],
  ["空の通知の直後に中断", true],
  ["前の回で送信済み", false],
] as const)(
  "保留のある再開で中断後に項目を非公開：%s（再開可=%s）",
  async (when, resumable) => {
    const exposeEntry = when === "前の回で送信済み";
    const f = await openFixture({ exposeEntry });
    const { operationId, projectId, expectedWorkspacePath, expectedVersion } =
      f.request;
    if (!exposeEntry)
      await fixtureSql(f.file, {
        sql: "INSERT INTO codex_entries (id, project_id, context_mode, version) VALUES (?, ?, 'always', 1)",
        params: [entryId, projectId],
      });
    const generation = expectedVersion + 1;
    await expect(f.invoke(resume, f.request)).resolves.toMatchObject({
      ok: true,
      value: {
        status: "claimed",
        version: generation,
        bundle: { batch: { phase: "batch" } },
      },
    });
    await expect(acknowledgeFixtureResume(f, f.request)).resolves.toEqual(
      recorded,
    );
    const inject = (include: boolean) =>
      f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
        operationId,
        projectId,
        expectedWorkspacePath,
        cut: {
          kind: "injection",
          items: include
            ? [{ entryId, entryVersion: 1, appliedPhases: [], released: false }]
            : [],
          unrecorded: false,
          generation,
        },
      });
    await expect(inject(false)).resolves.toEqual(recorded);
    if (when !== "空の通知の直後に中断")
      await expect(
        inject(when === "組み直しに含み送信前に中断"),
      ).resolves.toEqual(recorded);
    await expect(
      f.recorder.interruptSender(f.sender.id, "renderer_lost"),
    ).resolves.toEqual([]);
    await hideEntry(f, entryId);
    const request = {
      ...f.request,
      expectedVersion: generation + 1,
      operationId: "second-resume",
      requestId: "second-request",
    };
    await expect(f.invoke(interruptedStatus, f.scope)).resolves.toMatchObject({
      ok: true,
      value: {
        status: "found",
        phase: resumable ? "resumable" : "not_resumable",
        resumable,
      },
    });
    if (resumable)
      await expect(f.invoke(resume, request)).resolves.toMatchObject({
        ok: true,
        value: { status: "claimed" },
      });
    else
      await expect(f.readCandidate(request)).resolves.toMatchObject({
        kind: "stop",
        reason: "blocked_hidden",
      });
  },
);

it("世代の違う注入は保存せず、次の再開は注入の到着待ちで止まる", async () => {
  const f = await openFixture();
  const { operationId, projectId, expectedWorkspacePath, expectedVersion } =
    f.request;
  const scope = { operationId, projectId, expectedWorkspacePath };
  await expect(f.invoke(resume, f.request)).resolves.toMatchObject({
    ok: true,
    value: { status: "claimed", version: expectedVersion + 1 },
  });
  await expect(
    f.invoke(AGENT_RUN_NOTIFY_COMMAND, { ...scope, event: "resume_ack" }),
  ).resolves.toEqual(recorded);
  const beforeCut = (await f.snapshot()).run;
  await expect(
    f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
      ...scope,
      cut: {
        kind: "injection",
        items: [],
        unrecorded: true,
        generation: expectedVersion,
      },
    }),
  ).resolves.toEqual({ ok: true, value: { status: "unrecorded" } });
  expect((await f.snapshot()).run).toEqual(beforeCut);
  await expect(
    f.recorder.interruptSender(f.sender.id, "renderer_lost"),
  ).resolves.toEqual([]);
  const before = await f.snapshot();
  const request = {
    ...f.request,
    expectedVersion: expectedVersion + 2,
    operationId: "second-resume",
    requestId: "second-request",
  };
  await expect(f.readCandidate(request)).resolves.toMatchObject({
    kind: "stop",
    reason: "injection_awaiting",
  });
  await expect(f.route(interruptedStatus, f.scope)).resolves.toMatchObject({
    ok: true,
    value: {
      status: "found",
      phase: "not_resumable",
      resumable: false,
      reason: { kind: "fixed", code: "injection_awaiting" },
    },
  });
  await expectNoClaim({ ...f, before }, request);
});

it("保存中と保存済みの ACK を再送しても step と世代を進めない", async () => {
  const f = await openFixture();
  const { operationId, projectId, expectedWorkspacePath, expectedVersion } =
    f.request;
  const key = { senderId: f.sender.id, operationId, projectId };
  await expect(f.invoke(resume, f.request)).resolves.toMatchObject({
    ok: true,
    value: { status: "claimed", version: expectedVersion + 1 },
  });
  const entered = deferred<void>();
  const release = deferred<void>();
  onTestFinished(() => release.resolve());
  const writeNative = f.native.agentRunWriteCheckpoint.bind(f.native);
  const write = vi
    .spyOn(f.native, "agentRunWriteCheckpoint")
    .mockImplementationOnce(async (input) => {
      entered.resolve();
      await release.promise;
      return writeNative(input);
    });
  const first = f.recorder.acknowledgeResume(key, true);
  await entered.promise;
  const replay = f.recorder.acknowledgeResume(key, true);
  expect((await f.snapshot()).run.checkpoint_step).toBe(
    f.before.run.checkpoint_step,
  );
  release.resolve();
  await expect(Promise.all([first, replay])).resolves.toEqual([true, true]);
  const after = (await f.snapshot()).run;
  await expect(
    f.invoke(AGENT_RUN_NOTIFY_COMMAND, {
      operationId,
      projectId,
      expectedWorkspacePath,
      event: "resume_ack",
    }),
  ).resolves.toEqual(recorded);
  expect(write).toHaveBeenCalledTimes(1);
  expect((await f.snapshot()).run).toEqual(after);
  expect(after.checkpoint_step).toBe(f.before.run.checkpoint_step + 1);
  expect(after.version).toBe(expectedVersion + 1);
  expect(JSON.parse(after.checkpoint!).injection).toStrictEqual({
    items: [],
    unrecorded: false,
    awaiting: expectedVersion + 1,
  });
});

it("ACK 用の checkpoint の保存が失敗すれば中断に戻る", async () => {
  const f = await openFixture();
  const { operationId, projectId, expectedWorkspacePath, expectedVersion } =
    f.request;
  await expect(f.invoke(resume, f.request)).resolves.toMatchObject({
    ok: true,
    value: { status: "claimed", version: expectedVersion + 1 },
  });
  const write = vi
    .spyOn(f.native, "agentRunWriteCheckpoint")
    .mockRejectedValueOnce(new Error("試験用の保存失敗"));
  await expect(
    f.invoke(AGENT_RUN_NOTIFY_COMMAND, {
      operationId,
      projectId,
      expectedWorkspacePath,
      event: "resume_ack",
    }),
  ).resolves.toEqual({ ok: true, value: { status: "unrecorded" } });
  expect(write).toHaveBeenCalledTimes(1);
  expect((await f.snapshot()).run).toMatchObject({
    status: "interrupted",
    version: expectedVersion + 2,
    checkpoint_step: f.before.run.checkpoint_step,
    checkpoint: f.before.run.checkpoint,
    resumable: 0,
    not_resumable_reason: "checkpoint_write_failed",
  });
});

// 返事の期限（8 秒）は claim の ACK 期限（15 秒）より短い。画面が諦めた後に recorded を残さない。
it.each(["期限切れ", "返事の期限切れ", "中断要求"])(
  "ACK の保存完了時に %s なら中断に戻る",
  async (scenario) => {
    const f = await openFixture();
    const { operationId, projectId, expectedWorkspacePath, expectedVersion } =
      f.request;
    await expect(f.invoke(resume, f.request)).resolves.toMatchObject({
      ok: true,
      value: { status: "claimed", version: expectedVersion + 1 },
    });
    const writeNative = f.native.agentRunWriteCheckpoint.bind(f.native);
    const now =
      scenario !== "中断要求" ? vi.spyOn(performance, "now") : undefined;
    let stopping: Promise<string[]> | undefined;
    vi.spyOn(f.native, "agentRunWriteCheckpoint").mockImplementationOnce(
      async (input) => {
        const result = await writeNative(input);
        if (now)
          now.mockReturnValue(
            performance.now() + (scenario === "期限切れ" ? 15_000 : 9_000),
          );
        else
          stopping = f.recorder.interruptSender(
            f.sender.id,
            "profile_switched",
          );
        return result;
      },
    );
    try {
      await expect(
        f.invoke(AGENT_RUN_NOTIFY_COMMAND, {
          operationId,
          projectId,
          expectedWorkspacePath,
          event: "resume_ack",
        }),
      ).resolves.toEqual({ ok: true, value: { status: "unrecorded" } });
    } finally {
      now?.mockRestore();
    }
    if (stopping) await expect(stopping).resolves.toEqual([]);
    const after = (await f.snapshot()).run;
    expect(after).toMatchObject({
      status: "interrupted",
      version: expectedVersion + 2,
      checkpoint_step: f.before.run.checkpoint_step + 1,
      interrupt_reason:
        scenario === "中断要求" ? "profile_switched" : "renderer_lost",
    });
    expect(JSON.parse(after.checkpoint!).injection).toStrictEqual({
      items: [],
      unrecorded: false,
      awaiting: expectedVersion + 1,
    });
  },
);

it("読み取りだけが未完了の batch は ACK 後も旧 executionId を引けない", async () => {
  const f = await openFixture();
  const { runId, operationId, projectId, expectedWorkspacePath } = f.request;
  const lookup = { senderId: f.sender.id, projectId, executionId };
  await expect(f.route(resume, f.request)).resolves.toMatchObject({
    ok: true,
    value: { status: "claimed", runId, bundle: { batch: { phase: "batch" } } },
  });
  expect(f.recorder.resolveRun(lookup)).toEqual({ kind: "unrecorded" });
  await expect(
    f.route(AGENT_RUN_NOTIFY_COMMAND, {
      operationId,
      projectId,
      expectedWorkspacePath,
      event: "resume_ack",
    }),
  ).resolves.toEqual(recorded);
  expect(f.recorder.resolveRun(lookup)).toEqual({ kind: "unrecorded" });
});

it("consumed の Native 記録が失敗したら writer を呼ばず伏線の版を保つ", async () => {
  const f = await openRunFixture({ responseSource: "legacy" });
  const grant = requireLegacyGrant(await sendFixtureResponse(f, [writeTool]));
  const before = await readFixtureForeshadow(f);
  const ledger = await readWriteLedger(f);
  expect(ledger).toMatchObject({
    capabilityState: "issued",
    executionState: "pending",
  });
  const update = vi
    .spyOn(f.native, "agentRunUpdateToolCall")
    .mockRejectedValueOnce(new Error("AGENT_RUN_RECORDER_FAILED"));
  const writer = vi.spyOn(f.native, "agentForeshadowUpdate");
  await expect(writeFixtureForeshadow(f, grant)).resolves.toEqual({
    ok: false,
    error: "AGENT_RUN_RECORDER_FAILED",
  });
  expect(update).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledWith(
    expect.objectContaining({
      ...writeCall,
      runId: f.runId,
      capabilityState: "consumed",
    }),
  );
  expect(writer).not.toHaveBeenCalled();
  expect(await readWriteLedger(f)).toEqual(ledger);
  expect(await readFixtureForeshadow(f)).toEqual(before);
});

it("旧式の発行後に中断した書き換えは未実行で claim され、旧画面の許可を拒む", async () => {
  const live = await openRunFixture({ responseSource: "legacy" });
  const grant = requireLegacyGrant(
    await sendFixtureResponse(live, [writeTool]),
  );
  const f = await interruptFixture(live);
  expect(f.before.interactions).toEqual([]);
  expect(await readWriteLedger(f)).toMatchObject({
    capabilityState: "issued",
    executionState: "pending",
    mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
  });
  expectUnexecutedBatch(await f.invoke(resume, f.request), f, [writeTool]);
  const before = await f.snapshot();
  const foreshadow = await readFixtureForeshadow(f);
  const writer = vi.spyOn(f.native, "agentForeshadowUpdate");
  await expect(writeFixtureForeshadow(f, grant)).resolves.toEqual({
    ok: false,
    error: "AGENT_LEDGER_RUN_UNAVAILABLE",
  });
  expect(writer).not.toHaveBeenCalled();
  expect(await f.snapshot()).toEqual(before);
  expect(await readFixtureForeshadow(f)).toEqual(foreshadow);
});

it.each(["claim", "consumed"] as const)(
  "競合で %s が先にキューを通ると、後続の操作は通らない",
  async (first) => {
    const f = await openRunFixture({ responseSource: "legacy" });
    const grant = requireLegacyGrant(await sendFixtureResponse(f, [writeTool]));
    const foreshadow = await readFixtureForeshadow(f);
    const request = f.resumeRequest((await f.snapshot()).run.version + 1);
    const nativeUpdate = vi.spyOn(f.native, "agentRunUpdateToolCall");
    const writer = vi.spyOn(f.native, "agentForeshadowUpdate");
    const nativeClaim = vi.spyOn(f.native, "agentRunClaim");
    const release = deferred<void>();
    const claimQueued = deferred<void>();
    const consumeQueued = deferred<void>();
    // 中断を先頭に並べつつ、旧 Run が live の間に両方の IPC を受け付ける。
    const openPort = f.recorder.openInterruptedRun.bind(f.recorder);
    const blocked = openPort().enqueueClose(f.runId, () => release.promise);
    const observeClaim = vi
      .spyOn(f.recorder, "openInterruptedRun")
      .mockImplementation(() => {
        const port = openPort();
        const enqueueResume = port.enqueueResume;
        port.enqueueResume = (runId, work) => {
          const queued = enqueueResume(runId, work);
          claimQueued.resolve();
          return queued;
        };
        return port;
      });
    const updateToolCall = f.recorder.updateToolCall.bind(f.recorder);
    const observeConsume = vi
      .spyOn(f.recorder, "updateToolCall")
      .mockImplementation((...args) => {
        const queued = updateToolCall(...args);
        consumeQueued.resolve();
        return queued;
      });
    const interrupt = f.recorder.interruptSender(
      f.turn.senderId,
      "renderer_lost",
    );
    const startClaim = () => f.invoke(resume, request);
    const startConsume = () => writeFixtureForeshadow(f, grant);
    const waitQueued = async (
      queued: Promise<void>,
      result: Promise<Envelope>,
    ) => {
      const outcome = await raceDeadline(Promise.race([queued, result]), 5_000);
      if (outcome !== undefined) {
        throw new Error(
          `IPC がキューに入りませんでした: ${outcome === TIMED_OUT ? "時間切れ" : JSON.stringify(outcome)}`,
        );
      }
    };
    const firstResult = first === "claim" ? startClaim() : startConsume();
    let secondResult: Promise<Envelope> | undefined;
    try {
      await waitQueued(
        first === "claim" ? claimQueued.promise : consumeQueued.promise,
        firstResult,
      );
      secondResult = first === "claim" ? startConsume() : startClaim();
      await waitQueued(
        first === "claim" ? consumeQueued.promise : claimQueued.promise,
        secondResult,
      );
    } finally {
      release.resolve();
      await Promise.allSettled([blocked, interrupt, firstResult, secondResult]);
      observeClaim.mockRestore();
      observeConsume.mockRestore();
    }
    await expect(interrupt).resolves.toEqual([]);
    const claim = await (first === "claim" ? firstResult : secondResult);
    const consume = await (first === "claim" ? secondResult : firstResult);
    expect(consume).toMatchObject({ ok: false });
    expect(writer).not.toHaveBeenCalled();
    expect(await readFixtureForeshadow(f)).toEqual(foreshadow);
    const { run, claims } = await f.snapshot();
    if (first === "claim") {
      if (!claim) throw new Error("claim の応答がありません");
      expectUnexecutedBatch(claim, f, [writeTool]);
      expect(nativeClaim).toHaveBeenCalledTimes(1);
      expect(nativeUpdate).not.toHaveBeenCalled();
      expect(await readWriteLedger(f)).toMatchObject({
        capabilityState: "issued",
        executionState: "pending",
      });
      expect(run.status).toBe("running");
      expect(claims).toHaveLength(1);
    } else {
      expect(claim).toEqual(notResumable);
      expect(nativeClaim).not.toHaveBeenCalled();
      expect(nativeUpdate).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          ...writeCall,
          runId: f.runId,
          capabilityState: "consumed",
        }),
      );
      expect(await readWriteLedger(f)).toMatchObject({
        capabilityState: "consumed",
        executionState: "pending",
      });
      expect(run).toMatchObject({
        status: "interrupted",
        version: request.expectedVersion,
      });
      expect(claims).toEqual([]);
      await expect(f.readCandidate(request)).resolves.toMatchObject({
        kind: "stop",
        reason: "stop_and_show",
      });
    }
  },
);

it("版の食い違いを checkpoint に送り次の応答を受けた回は stop_and_show で止まる", async () => {
  const live = await openRunFixture({ responseSource: "legacy" });
  const grant = requireLegacyGrant(
    await sendFixtureResponse(live, [writeTool]),
  );
  const { id, baseVersion } = writeTool.input;
  const projectId = live.scope.projectId;
  const title = "作者が直した伏線";
  await expect(
    live.invoke("foreshadow_update", {
      id,
      patch: {
        projectId,
        baseVersion,
        title,
        origin: "human",
        sessionId: "author-session",
        requestId: "author-edit",
        eventUid: "author-edit",
      },
    }),
  ).resolves.toMatchObject({ ok: true });
  const writer = vi.spyOn(live.native, "agentForeshadowUpdate");
  const failed = await writeFixtureForeshadow(live, grant);
  if (failed.ok) throw new Error("古い版での書込みが成功しました");
  expect(failed.error).toContain("FORESHADOW_VERSION_MISMATCH");
  expect(writer).toHaveBeenCalledTimes(1);
  expect(await readFixtureForeshadow(live)).toEqual({
    title,
    version: baseVersion + 1,
  });
  const toolResult = {
    toolUseId: writeTool.id,
    content: `Error: ${failed.error}`,
    summary: failed.error,
    isError: true,
    tokensUsed: 0,
  };
  const checkpointScope = {
    projectId,
    expectedWorkspacePath: live.workspace,
    operationId: live.turn.operationId,
  };
  await expect(
    live.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
      ...checkpointScope,
      cut: { kind: "tool_result", ...toolResult },
    }),
  ).resolves.toEqual(recorded);
  const { counters } = JSON.parse(
    (await live.snapshot()).run.checkpoint!,
  ) as AgentRunCheckpointV1;
  await expect(
    live.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
      ...checkpointScope,
      cut: { kind: "counters", counters: { ...counters, totalCalls: 1 } },
    }),
  ).resolves.toEqual(recorded);
  const nextExecutionId = "next-response";
  await sendFixtureResponse(live, [readTool], {
    responseId: nextExecutionId,
    parentExecutionId: executionId,
  });
  const f = await interruptFixture(live);
  expect(JSON.parse(f.before.run.checkpoint!)).toMatchObject({
    phase: "batch",
    conversation: [
      { executionId, results: [toolResult] },
      { executionId: nextExecutionId, toolUseIds: [readTool.id], results: [] },
    ],
  });
  expect(await readWriteLedger(f)).toMatchObject({
    capabilityState: "consumed",
    executionState: "pending",
  });
  await expect(f.readCandidate(f.request)).resolves.toMatchObject({
    kind: "stop",
    reason: "stop_and_show",
  });
  await expectNoClaim(f);
});

it.each([
  { label: "承認の旗を閉じた構成", responseSource: "legacy" },
  { label: "承認の旗を開けた構成", responseSource: "approval" },
] as const)(
  "$label で読み取りを残して書き換えを未実行に固定し、ACK 後も旧 ID で許可を発行しない",
  async ({ responseSource }) => {
    const live = await openRunFixture({ responseSource });
    const tools = [readTool, writeTool];
    const response = await sendFixtureResponse(live, tools);
    if (responseSource === "approval") {
      expect(
        response.agentAuthorityCapabilities?.[writeTool.id],
      ).toBeUndefined();
    }
    const grant =
      responseSource === "approval"
        ? await approveFixtureWrite(live)
        : requireLegacyGrant(response);
    const f = await interruptFixture(live);
    const ledger = await readWriteLedger(f);
    expect(ledger).toMatchObject({
      capabilityState: "issued",
      executionState: "pending",
      mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
    });
    expectUnexecutedBatch(await f.invoke(resume, f.request), f, tools);
    const { operationId, projectId, expectedWorkspacePath } = f.request;
    await expect(
      f.invoke(AGENT_RUN_NOTIFY_COMMAND, {
        operationId,
        projectId,
        expectedWorkspacePath,
        event: "resume_ack",
      }),
    ).resolves.toEqual(recorded);
    const lookup = { senderId: f.sender.id, projectId, ...writeCall };
    expect(f.recorder.resolveRun(lookup)).toEqual({ kind: "unrecorded" });
    const replay = await sendFixtureResponse(f, tools);
    expect(replay.agentAuthorityCapabilities?.[writeTool.id]).toBeUndefined();
    if (responseSource === "approval") {
      await expect(
        f.invoke(AGENT_APPROVAL_BEGIN_COMMAND, writeCall),
      ).resolves.toEqual({
        ok: true,
        value: { kind: "refused", reason: "unavailable" },
      });
    }
    expect(f.recorder.resolveRun(lookup)).toEqual({ kind: "unrecorded" });
    expect(await readWriteLedger(f)).toEqual(ledger);
  },
);

it.each([
  { label: "承認の旗を閉じた構成", responseSource: "legacy" },
  { label: "承認の旗を開けた構成", responseSource: "approval" },
] as const)(
  "$label で未実行として再開し、新しい呼び出しで伏線を一度だけ更新する",
  async ({ responseSource }) => {
    const live = await openRunFixture({ responseSource, aiOwnedTitle: true });
    const approvalEnabled = responseSource === "approval";
    const hold = vi.spyOn(live.approvalRuns, "hold");
    const writer = vi.spyOn(live.native, "agentForeshadowUpdate");
    const foreshadow = await readFixtureForeshadow(live);
    const response = await sendFixtureResponse(live, [writeTool]);
    const oldGrant = approvalEnabled ? undefined : requireLegacyGrant(response);
    if (approvalEnabled) {
      expect(
        response.agentAuthorityCapabilities?.[writeTool.id],
      ).toBeUndefined();
      expect(hold).toHaveBeenCalledExactlyOnceWith(
        {
          senderId: live.sender.id,
          projectId: live.scope.projectId,
          operationId: live.turn.operationId,
        },
        writeCall,
        expect.any(Function),
      );
      expect(hold).toHaveReturnedWith(true);
    }
    expect((await live.snapshot()).interactions).toEqual([]);
    const oldLedger = await readWriteLedger(live);
    expect(oldLedger).toMatchObject({
      capabilityState: approvalEnabled ? "not_issued" : "issued",
      executionState: "pending",
      mainOwnedProvenanceId: oldGrant?.mainOwnedProvenanceId ?? "",
    });

    const f = await interruptFixture(live);
    expectUnexecutedBatch(await f.invoke(resume, f.request), f, [writeTool]);
    const { operationId, projectId, expectedWorkspacePath } = f.request;
    const scope = { operationId, projectId, expectedWorkspacePath };
    await expect(
      f.invoke(AGENT_RUN_NOTIFY_COMMAND, { ...scope, event: "resume_ack" }),
    ).resolves.toEqual(recorded);
    const { counters } = JSON.parse(
      f.before.run.checkpoint!,
    ) as AgentRunCheckpointV1;
    // 画面は 5b まで再開した回の checkpoint を通知しないため、main の IPC を直接呼ぶ。
    await expect(
      f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
        ...scope,
        cut: { kind: "counters", counters: { ...counters, totalCalls: 1 } },
      }),
    ).resolves.toEqual(recorded);
    const checkpoint = JSON.parse(
      (await f.snapshot()).run.checkpoint!,
    ) as AgentRunCheckpointV1;
    expect(checkpoint).toMatchObject({
      phase: "awaiting_response",
      counters: { totalCalls: 1 },
      conversation: [{ executionId, results: [unexecuted] }],
    });
    const { toolUseId, content, isError } =
      checkpoint.conversation[0]!.results[0]!;

    const newTool = { ...writeTool, id: "reproposed-write" };
    const newCall = {
      executionId: "reproposed-response",
      toolCallId: newTool.id,
    };
    const proposed = await sendFixtureResponse(f, [newTool], {
      operationId,
      responseId: newCall.executionId,
      parentExecutionId: executionId,
      messages: [
        { role: "user", content: checkpoint.origin.user.content },
        { role: "assistant", content: "", toolUses: [writeTool] },
        { role: "tool_result", toolUseId, content, isError },
      ],
    });
    if (approvalEnabled)
      expect(proposed.agentAuthorityCapabilities?.[newTool.id]).toBeUndefined();
    const grant = approvalEnabled
      ? await approveFixtureWrite(f, newCall)
      : requireLegacyGrant(proposed, newTool.id);
    expect(await readFixtureForeshadow(f)).toEqual(foreshadow);
    const written = await writeFixtureForeshadow(f, grant, newCall);
    // 拒まれた時に理由が見えるよう、結果の全体を失敗メッセージに付ける。
    expect(written, JSON.stringify(written)).toMatchObject({ ok: true });
    const afterWrite = await f.snapshot();
    expect(JSON.parse(afterWrite.run.tool_call_ledger)).toEqual([
      oldLedger,
      expect.objectContaining({
        ...newCall,
        name: newTool.name,
        canonicalArgs: newTool.input,
        mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
        capabilityState: "consumed",
        executionState: "committed",
      }),
    ]);

    if (approvalEnabled) {
      await expect(
        raceDeadline(f.invoke(AGENT_APPROVAL_BEGIN_COMMAND, writeCall), 5_000),
      ).resolves.toEqual({
        ok: true,
        value: { kind: "refused", reason: "unavailable" },
      });
    }
    await expect(writeFixtureForeshadow(f, oldGrant)).resolves.toEqual({
      ok: false,
      error: "AGENT_LEDGER_RUN_UNAVAILABLE",
    });
    expect(writer).toHaveBeenCalledTimes(1);
    expect(await f.snapshot()).toEqual(afterWrite);
    expect(await readFixtureForeshadow(f)).toEqual({
      title: writeTool.input.title,
      version: foreshadow.version + 1,
    });
  },
);

it("実 Native で committed・not_issued の台帳行を issued にできない", async () => {
  const f = await openFixture();
  const call = { runId: f.request.runId, executionId, toolCallId: readTool.id };
  await f.native.agentRunUpdateToolCall({
    ...call,
    executionState: "committed",
  });
  const before = await f.snapshot();
  expect(JSON.parse(before.run.tool_call_ledger)).toContainEqual(
    expect.objectContaining({
      executionId,
      toolCallId: readTool.id,
      capabilityState: "not_issued",
      executionState: "committed",
    }),
  );
  await expect(
    f.native.agentRunUpdateToolCall({
      ...call,
      capabilityState: "issued",
      mainOwnedProvenanceId: "new-provenance",
    }),
  ).rejects.toThrow("AGENT_RUN_TOOL_CALL_TRANSITION_INVALID");
  expect(await f.snapshot()).toEqual(before);
});

it("2 fixedTexts が無ければ候補を読まずに止まる", async () => {
  const f = await openFixture();
  const persistence = vi.spyOn(f.native, "agentRunReadTurnPersistence");
  const { fixedTexts: _fixedTexts, ...request } = f.request;
  await expectNoClaim(f, request);
  expect(persistence).not.toHaveBeenCalled();
});

it("承認待ちを一覧から claim し、ACK で開いた待ちを再中断してもう一度 claim できる", async () => {
  const f = await openFixture({ pending: true });
  const { runId, expectedVersion, operationId } = f.request;
  const { projectId, expectedWorkspacePath } = f.scope;
  const resumed = { operationId, projectId, expectedWorkspacePath };
  const interactionId = "approval";
  expect(f.before.interactions).toMatchObject([
    {
      interaction_id: interactionId,
      kind: "approval",
      status: "pending",
      resolution: null,
    },
  ]);
  await expect(f.route(interruptedStatus, f.scope)).resolves.toMatchObject({
    ok: true,
    value: {
      status: "found",
      version: expectedVersion,
      runStatus: "interrupted",
      waitingFor: "approval",
      phase: "resumable",
      resumable: true,
      resumeKind: "batch_resume",
    },
  });
  expect(await f.snapshot()).toEqual(f.before);
  await expect(f.route(resume, f.request)).resolves.toMatchObject({
    ok: true,
    value: {
      status: "claimed",
      runId,
      version: expectedVersion + 1,
      bundle: {
        batch: { phase: "batch", turns: [{ executionId, results: [] }] },
      },
    },
  });
  const claimed = await f.snapshot();
  expect(claimed.run).toMatchObject({
    status: "waiting_approval",
    version: expectedVersion + 1,
    checkpoint: f.before.run.checkpoint,
    checkpoint_step: f.before.run.checkpoint_step,
    checkpoint_digest: f.before.run.checkpoint_digest,
    tool_call_ledger: f.before.run.tool_call_ledger,
  });
  expect(claimed.interactions).toEqual(f.before.interactions);
  expect(claimed.claims).toHaveLength(1);
  expect(f.waits.get(interactionId)).toBeUndefined();
  await expect(
    f.invoke(AGENT_RUN_NOTIFY_COMMAND, { ...resumed, event: "resume_ack" }),
  ).resolves.toEqual(recorded);
  expect(f.waits.get(interactionId)).toMatchObject(writeCall);
  const afterAck = await f.snapshot();
  expect(afterAck.run).toMatchObject({
    status: "waiting_approval",
    version: claimed.run.version,
    checkpoint_step: claimed.run.checkpoint_step + 1,
    tool_call_ledger: claimed.run.tool_call_ledger,
  });
  expect(JSON.parse(afterAck.run.checkpoint!).injection).toMatchObject({
    awaiting: claimed.run.version,
  });
  expect(afterAck.interactions).toEqual(claimed.interactions);
  // 再開した loop と同じ世代の注入を記録してから、カード待ちのまま中断する。
  await expect(
    f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
      ...resumed,
      cut: {
        kind: "injection",
        items: [],
        unrecorded: false,
        generation: claimed.run.version,
      },
    }),
  ).resolves.toEqual(recorded);
  await expect(
    f.recorder.interruptSender(f.sender.id, "renderer_lost"),
  ).resolves.toEqual([]);
  expect(f.waits.get(interactionId)).toBeUndefined();
  const interrupted = await f.snapshot();
  expect(interrupted.run).toMatchObject({
    status: "interrupted",
    version: expectedVersion + 2,
  });
  expect(interrupted.interactions).toEqual(claimed.interactions);
  await expect(
    f.invoke(resume, {
      ...f.request,
      expectedVersion: interrupted.run.version,
      operationId: "second-resume",
      requestId: "second-request",
    }),
  ).resolves.toMatchObject({
    ok: true,
    value: { status: "claimed", runId, version: expectedVersion + 3 },
  });
});

const createTool = {
  id: "create",
  name: "create_codex_entry",
  input: { type: "character", name: "N" },
};
const createCall = { executionId, toolCallId: createTool.id };

const updateTool = {
  id: "update",
  name: "update_codex_entry",
  input: { id: "update-entry", summary: "S" },
};
const updateCall = { executionId, toolCallId: updateTool.id };

async function closedCodexUpdate(
  reason: "方針" | "却下" | "対象変更",
  readTarget = false,
) {
  const live = await openRunFixture({ responseSource: "approval" });
  const { projectId } = live.scope;
  const { id } = updateTool.input;
  await fixtureSql(live.file, {
    sql: "INSERT INTO codex_entries (id, project_id, context_mode, version) VALUES (?, ?, 'always', 1)",
    params: [id, projectId],
  });
  const read = { id: "read", name: "get_codex_entry", input: { id } };
  await sendFixtureResponse(
    live,
    readTarget ? [read, updateTool] : [updateTool],
  );
  const send = vi
    .spyOn(live.native, "sendAgentMessage")
    .mockRejectedValue(new Error("再開判定では送信しない"));
  if (readTarget) {
    await expect(
      live.recorder.recordCheckpointCut(live.turn, {
        kind: "tool_result",
        toolUseId: read.id,
        content: "対象の読み",
        summary: "概要",
        isError: false,
        tokensUsed: 1,
        exposure: [
          { entryId: id, entryVersion: 1, appliedPhases: [], released: false },
        ],
        basis: [{ sourceKind: "codex_entry", sourceId: id, version: "1" }],
      }),
    ).resolves.toBe("recorded");
  }
  const begin = live.invoke(AGENT_APPROVAL_BEGIN_COMMAND, updateCall);
  const interactionId = await readFixtureApproval(live, updateCall);
  if (reason === "対象変更")
    await fixtureSql(live.file, {
      sql: "UPDATE codex_entries SET version = version + 1 WHERE project_id = ? AND id = ?",
      params: [projectId, id],
    });
  if (reason === "方針") {
    // 承認を押した後、許可を発行する直前の再検査で書込みとチャットを禁止する。
    const db = live.native.dbExecute.bind(live.native);
    vi.spyOn(live.native, "dbExecute").mockImplementationOnce(
      async (...args) => {
        expect(args[0]).toContain("SELECT ai_policy");
        await fixtureSql(live.file, {
          sql: `UPDATE projects SET ai_policy = json_set(ai_policy, '$.toggles.knowledgeWrite', json('false'), '$.toggles.chat', json('false')) WHERE id = ?`,
          params: [projectId],
        });
        return db(...args);
      },
    );
  }
  await expect(
    live.invoke(AGENT_APPROVAL_ANSWER_COMMAND, {
      projectId,
      interactionId,
      decision: reason === "却下" ? "rejected" : "approved",
    }),
  ).resolves.toEqual({ ok: true, value: "accepted" });
  await expect(raceDeadline(begin, 5_000)).resolves.toEqual({
    ok: true,
    value: { kind: reason === "却下" ? "rejected" : "superseded" },
  });
  const f = await interruptFixture(live);
  expect(f.before.interactions).toMatchObject([
    reason === "却下"
      ? { status: "resolved", resolution: "rejected" }
      : { status: "superseded", resolution: null },
  ]);
  expect(JSON.parse(f.before.run.tool_call_ledger)).toContainEqual(
    expect.objectContaining({
      ...updateCall,
      capabilityState: "awaiting_approval",
      executionState: "failed",
    }),
  );
  return { f, send };
}

it.each(["前", "後"])(
  "承認後に方針で superseded になった Codex 更新を claim %sの禁止で送らない",
  async (when) => {
    const { f, send } = await closedCodexUpdate("方針");
    if (when === "後") {
      await setFixtureChatPolicy(f, true);
      const claim = f.native.agentRunClaim.bind(f.native);
      vi.spyOn(f.native, "agentRunClaim").mockImplementationOnce(
        async (input) => {
          const result = await claim(input);
          await setFixtureChatPolicy(f, false);
          return result;
        },
      );
    }
    await expect(f.invoke(resume, f.request)).resolves.toEqual({
      ok: true,
      value: { status: "blocked", reason: "ai_policy" },
    });
    expect(send).not.toHaveBeenCalled();
    const after = await f.snapshot();
    if (when === "前") {
      expect(after).toEqual({
        ...f.before,
        run: {
          ...f.before.run,
          resume_block_detail: "ai_policy",
          resume_blocked_at: expect.any(String),
        },
      });
    } else {
      expect(after.claims).toMatchObject([{ request_id: f.request.requestId }]);
      expect(after.run).toMatchObject({
        status: "interrupted",
        version: f.before.run.version + 2,
        checkpoint: f.before.run.checkpoint,
        tool_call_ledger: f.before.run.tool_call_ledger,
      });
    }
  },
);

it.each([
  ["却下", true],
  ["却下", false],
  ["対象変更", true],
  ["対象変更", false],
] as const)(
  "%s で閉じた Codex 更新は中断後に対象が非公開なら送らない（読みの記録: %s）",
  async (reason, readTarget) => {
    const { f, send } = await closedCodexUpdate(reason, readTarget);
    expect((await f.readCandidate(f.request)).kind).toBe("candidate");
    await fixtureSql(f.file, {
      sql: "UPDATE codex_entries SET context_mode = 'hidden', version = version + 1 WHERE project_id = ? AND id = ?",
      params: [f.scope.projectId, updateTool.input.id],
    });
    await expect(f.readCandidate(f.request)).resolves.toMatchObject({
      kind: "stop",
      reason: "blocked_hidden",
    });
    await expectNoClaim(f, f.request, true);
    expect(send).not.toHaveBeenCalled();
  },
);

const askTool = {
  id: "ask",
  name: "ask_user",
  input: {
    questions: [
      { question: "続けますか？", kind: "single", options: ["はい", "いいえ"] },
    ],
  },
};
const codexRead = {
  id: "read",
  name: "get_codex_entry",
  input: { id: "parent" },
};
const readResult = {
  toolUseId: codexRead.id,
  content: "項目の読み",
  isError: false,
};

async function prepareCodexResume(
  next: "承認" | "子" | "送信" | "メモ" | "改名失敗" | "更新" | "質問",
  read?: "項目" | "段階" | "strip" | "検索" | "場面" | "詳細" | "調査",
  {
    exposeEntry = false,
    otherRead,
    deletion,
    definition,
    activeSceneId,
    releaseAt,
    sessionTarget,
  }: {
    activeSceneId?: string | null;
    releaseAt?: string;
    sessionTarget?: "章" | "スニペット" | "Codex" | "削除したCodex" | "複数";
    exposeEntry?: boolean;
    definition?: "対象" | "別の型" | "除外済み";
    otherRead?: "後の応答" | "並列";
    deletion?: "記録なし" | "公開" | "公開（Native 時刻）" | "再削除";
  } = {},
) {
  const sceneId = read ? "read-scene" : null;
  const parent =
    read && next !== "更新" ? codexRead.input.id : updateTool.input.id;
  const live = await openRunFixture({
    responseSource: "approval",
    aiOwnedTitle: true,
    sceneId: activeSceneId === undefined ? sceneId : null,
    activeSceneId,
    releaseAt,
    exposeEntry,
  });
  const { projectId } = live.scope;
  const released = read === "段階";
  await fixtureSql(live.file, {
    sql: "INSERT INTO codex_entries (id, project_id, context_mode, version) VALUES (?, ?, 'always', 1)",
    params: [parent, projectId],
  });
  if (sceneId) {
    // 引数は親だけ。結果に含まれた子の読みを照合する。
    const child = {
      sql: "INSERT INTO codex_entries (id, project_id, parent_id, context_mode, version) VALUES (?, ?, ?, ?, 1)",
      params: [entryId, projectId, parent, released ? "hidden" : "always"],
    };
    await fixtureSql(
      live.file,
      // 注入する項目は openRunFixture で作成済み。
      ...(exposeEntry ? [] : [child]),
      {
        sql: "UPDATE projects SET phase_resolution_mode = 'reading' WHERE id = ?",
        params: [projectId],
      },
      {
        sql: "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order, version) VALUES (?, ?, 'scene', '場面', 'a0', 1)",
        params: [sceneId, projectId],
      },
    );
    if (read === "詳細")
      await fixtureSql(
        live.file,
        {
          sql: "INSERT INTO codex_detail_definitions (id, project_id, type_slug, name, include_in_context, version) VALUES ('def', ?, 'character', '詳細', 1, 1)",
          params: [projectId],
        },
        {
          sql: "INSERT INTO codex_detail_values (id, entry_id, definition_id, value, version) VALUES ('val', ?, 'def', '値', 1)",
          params: [parent],
        },
      );
    if (released)
      await fixtureSql(live.file, {
        sql: `INSERT INTO codex_entry_phases (id, entry_id, anchor_node_id, label, context_mode_override, content_override, version)
          VALUES ('release', ?, ?, '公開', 'always', NULL, 1), ('detail', ?, ?, '詳細', NULL, '詳細', 1)`,
        params: [entryId, sceneId, entryId, sceneId],
      });
  }
  if (activeSceneId !== undefined) {
    await fixtureSql(
      live.file,
      {
        sql: "UPDATE projects SET phase_resolution_mode = 'reading' WHERE id = ?",
        params: [projectId],
      },
      {
        sql: `INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order, version) VALUES
        ('earlier', ?, 'scene', '前', 'b1', 1), ('origin', ?, 'scene', '控え', 'b2', 1), ('later', ?, 'scene', '後', 'b4', 1), ('chapter', ?, 'folder', '章', 'b5', 1)`,
        params: [projectId, projectId, projectId, projectId],
      },
      {
        sql: "INSERT INTO snippets (id, project_id, title) VALUES ('snippet', ?, '断片')",
        params: [projectId],
      },
      {
        sql: "INSERT INTO codex_entries (id, project_id, context_mode, version) VALUES ('anchor', ?, 'always', 1), ('future', ?, 'hidden', 1)",
        params: [projectId, projectId],
      },
      {
        sql: "INSERT INTO codex_entry_phases (id, entry_id, anchor_node_id, label, context_mode_override, version) VALUES ('future-public', 'future', 'later', '公開', 'always', 1)",
        params: [],
      },
    );
    if (releaseAt)
      await fixtureSql(
        live.file,
        {
          sql: "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = ?",
          params: [entryId],
        },
        {
          sql: "INSERT INTO codex_entry_phases (id, entry_id, anchor_node_id, label, context_mode_override, version) VALUES ('public', ?, ?, '公開', 'always', 1)",
          params: [entryId, releaseAt],
        },
      );
    else if (exposeEntry) await fixtureSql(live.file, laterHidden);
    if (sessionTarget) {
      const target = {
        章: "node_id = 'chapter'",
        スニペット: "snippet_anchor_id = 'snippet'",
        Codex: "codex_anchor_id = 'anchor'",
        削除したCodex: "codex_anchor_id = 'anchor'",
        複数: "node_id = 'chapter', snippet_anchor_id = 'snippet'",
      }[sessionTarget];
      await fixtureSql(live.file, {
        sql: `UPDATE chat_sessions SET ${target} WHERE id = ?`,
        params: [live.scope.chatSessionId],
      });
      if (sessionTarget === "削除したCodex") {
        await fixtureSql(live.file, {
          sql: "DELETE FROM codex_entries WHERE id = 'anchor'",
          params: [],
        });
        expect(
          await fixtureSql(live.file, {
            sql: "SELECT node_id, codex_anchor_id, snippet_anchor_id FROM chat_sessions WHERE id = ?",
            params: [live.scope.chatSessionId],
            mode: "get",
          }),
        ).toEqual([
          { node_id: null, codex_anchor_id: null, snippet_anchor_id: null },
        ]);
      }
    }
  }
  const research = {
    id: "child",
    name: "run_research",
    input: { task: "調査" },
  };
  const rename = {
    id: "rename",
    name: "apply_ai_tree_plan",
    input: {
      kind: "reorganize",
      ops: [{ op: "rename", nodeId: "note", title: "改名" }],
    },
  };
  if (next === "メモ" || next === "改名失敗")
    await fixtureSql(live.file, {
      sql: "INSERT INTO tree_nodes (id, project_id, node_type, title) VALUES ('note', ?, 'note', 'メモ')",
      params: [projectId],
    });
  const remaining = {
    承認: [writeTool],
    更新: [updateTool],
    子: [research],
    質問: [askTool],
    メモ: [rename],
    改名失敗: [rename],
    送信: [],
  };
  const first = !read
    ? updateTool
    : read === "検索"
      ? { id: "read", name: "search_codex", input: { query: "項目" } }
      : read === "場面"
        ? { ...readTool, input: { sceneId } }
        : read === "調査"
          ? { ...research, id: "read" }
          : { ...codexRead, input: { id: parent } };
  const second = { ...readTool, id: "read2", input: { sceneId } };
  const tools = [
    ...(next === "改名失敗" ? [] : [first]),
    ...remaining[next],
    ...(otherRead === "並列" ? [second] : []),
  ];
  await sendFixtureResponse(live, tools);
  if (next === "改名失敗") {
    const call = { executionId, toolCallId: rename.id };
    await approveFixtureWrite(live, call);
    await live.native.agentRunUpdateToolCall({
      ...call,
      runId: live.runId,
      executionState: "failed",
    });
    await expect(
      live.recorder.recordCheckpointCut(live.turn, {
        kind: "tool_result",
        toolUseId: rename.id,
        content: `Error: ${fixedTexts.executionFailed}`,
        summary: fixedTexts.executionFailed,
        isError: true,
        tokensUsed: 0,
      }),
    ).resolves.toBe("recorded");
  }
  if (read) {
    const basis = [
      ...[parent, entryId].map((sourceId) => ({
        sourceKind: "codex_entry" as const,
        sourceId,
        version: "1",
      })),
      ...(read === "詳細"
        ? ([
            {
              sourceKind: "codex_detail_definition",
              sourceId: "def",
              version: "1",
            },
            { sourceKind: "codex_detail_value", sourceId: "val", version: "1" },
          ] as const)
        : []),
    ];
    await expect(
      live.recorder.recordCheckpointCut(live.turn, {
        kind: "tool_result",
        ...readResult,
        summary: "概要",
        tokensUsed: 1,
        exposure:
          read === "場面" || read === "調査"
            ? []
            : [
                {
                  entryId: parent,
                  entryVersion: 1,
                  appliedPhases: [],
                  released: false,
                },
                {
                  entryId,
                  entryVersion: 1,
                  released,
                  appliedPhases: released
                    ? ["release", "detail"].map((phaseId) => ({
                        phaseId,
                        phaseVersion: 1,
                      }))
                    : [],
                },
              ],
        ...(read === "検索" || read === "調査"
          ? {}
          : {
              basis:
                read === "場面"
                  ? [
                      {
                        sourceKind: "tree_node",
                        sourceId: sceneId!,
                        version: "1",
                      },
                    ]
                  : basis,
            }),
      }),
    ).resolves.toBe("recorded");
  }
  if ((read && next === "送信") || next === "改名失敗") {
    const { counters } = JSON.parse(
      (await live.snapshot()).run.checkpoint!,
    ) as AgentRunCheckpointV1;
    const count = (totalCalls: number) =>
      expect(
        live.recorder.recordCheckpointCut(live.turn, {
          kind: "counters",
          counters: { ...counters, totalCalls },
        }),
      ).resolves.toBe("recorded");
    if (otherRead !== "並列") await count(1);
    if (otherRead) {
      if (otherRead === "後の応答")
        await sendFixtureResponse(live, [second], {
          responseId: "response2",
          parentExecutionId: executionId,
        });
      await expect(
        live.recorder.recordCheckpointCut(live.turn, {
          kind: "tool_result",
          toolUseId: second.id,
          content: "場面",
          isError: false,
          summary: "場面",
          tokensUsed: 1,
          exposure: [],
          basis: [
            { sourceKind: "tree_node", sourceId: sceneId!, version: "1" },
          ],
        }),
      ).resolves.toBe("recorded");
      await count(2);
    }
  }
  const call = next === "更新" ? updateCall : writeCall;
  const pending =
    next === "承認" || next === "更新"
      ? live.invoke(AGENT_APPROVAL_BEGIN_COMMAND, call)
      : undefined;
  if (pending) await readFixtureApproval(live, call);
  const f = await interruptFixture(live);
  if (pending)
    await expect(raceDeadline(pending, 5_000)).resolves.toMatchObject({
      value: { kind: "aborted" },
    });
  if (read === "strip")
    await fixtureSql(f.file, {
      sql: "UPDATE codex_entries SET version = 2 WHERE id = ?",
      params: [entryId],
    });
  if (definition) {
    await createDefinition(
      f,
      "injected",
      definition === "別の型" ? "lore" : "character",
    );
    if (definition === "除外済み") await changeDefinition(f, "除外");
  }
  if (deletion === "再削除") await deleteAgain(f, "非公開");
  else if (deletion === "公開（Native 時刻）")
    await deleteEntry(f, "always", true, 1, null);
  else if (deletion) await deleteEntry(f, "always", deletion === "公開");
  return { f, tools, research, second };
}

async function claimCodexSend(f: Fixture, request: Request) {
  const claimed = await f.invoke(resume, request);
  expect(claimed).toMatchObject({ value: { status: "claimed" } });
  await expect(acknowledgeFixtureResume(f, request)).resolves.toEqual(recorded);
  const { projectId, operationId, expectedWorkspacePath } = request;
  const checkpoint = JSON.parse(
    (await f.snapshot()).run.checkpoint!,
  ) as AgentRunCheckpointV1;
  const cut = (cut: unknown) =>
    f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
      projectId,
      operationId,
      expectedWorkspacePath,
      cut,
    });
  await expect(
    cut({
      kind: "injection",
      items: [],
      unrecorded: false,
      generation: request.expectedVersion + 1,
    }),
  ).resolves.toEqual(recorded);
  return { claimed, checkpoint, cut };
}

async function codexSendFixture(
  ...args: Parameters<typeof prepareCodexResume>
) {
  return claimPreparedCodexSend(await prepareCodexResume(...args), ...args);
}

async function claimPreparedCodexSend(
  {
    f,
    tools,
    research,
    second,
  }: Awaited<ReturnType<typeof prepareCodexResume>>,
  ...args: Parameters<typeof prepareCodexResume>
) {
  const [next, read, { otherRead, deletion } = {}] = args;
  const { claimed, checkpoint, cut } = await claimCodexSend(f, f.request);
  const { projectId, expectedWorkspacePath } = f.request;
  const messages: unknown[] = [
    { role: "assistant", content: "", toolUses: tools },
  ];
  if (read || next === "改名失敗") {
    const { toolUseId, content, isError } =
      checkpoint.conversation[0].results[0];
    if (deletion || read === "strip" || read === "検索" || read === "調査")
      expect({ content, isError }).toEqual({
        content: `Error: ${fixedTexts.staleResult}`,
        isError: true,
      });
    else if (next === "改名失敗")
      expect({ toolUseId, content, isError }).toEqual({
        toolUseId: "rename",
        content: `Error: ${fixedTexts.executionFailed}`,
        isError: true,
      });
    else expect({ toolUseId, content, isError }).toEqual(readResult);
    messages.push({ role: "tool_result", toolUseId, content, isError });
    if (otherRead) {
      if (otherRead === "後の応答")
        messages.push({ role: "assistant", content: "", toolUses: [second] });
      const result = checkpoint.conversation.at(-1)!.results.at(-1)!;
      expect(result).toMatchObject({
        toolUseId: second.id,
        content: "場面",
        isError: false,
      });
      messages.push({
        role: "tool_result",
        toolUseId: second.id,
        content: result.content,
        isError: result.isError,
      });
    }
  }
  if (!read && next === "送信")
    await expect(
      cut({
        kind: "counters",
        counters: { ...checkpoint.counters, totalCalls: 1 },
      }),
    ).resolves.toEqual(recorded);
  const hide = async () =>
    await fixtureSql(f.file, {
      sql: "UPDATE codex_entries SET context_mode = 'hidden' WHERE project_id = ? AND id = ?",
      params: [projectId, updateTool.input.id],
    });
  const send = vi
    .spyOn(f.native, "sendAgentMessage")
    .mockResolvedValue(JSON.stringify({ blocks: [] }));
  const invokeSend = (id = "next", operationId = f.request.operationId) =>
    f.invoke("send_agent_message", {
      ...selection,
      messages:
        next === "子"
          ? [{ role: "user", content: research.input.task }]
          : messages,
      tools: [],
      chatMessageId: next === "子" ? null : f.turn.assistantMessageId,
      auditContext: {
        projectId,
        expectedWorkspacePath,
        operationId,
        executionId: id,
        parentExecutionId:
          id === "second"
            ? "next"
            : otherRead === "後の応答"
              ? "response2"
              : executionId,
        pathId: next === "子" ? RESEARCH_PATH_ID : "chat_agent_main",
      },
    });
  return { f, hide, send, invokeSend, cut, messages, claimed };
}

it("未承認の Codex 更新を未実行にして再中断した回を破棄し、同じ会話で次の依頼を送る", async () => {
  const { f, claimed, send } = await codexSendFixture("送信");
  const result = { toolUseId: updateTool.id, summary: fixedTexts.notExecuted };
  expect(claimed).toMatchObject({
    value: { bundle: { batch: { turns: [{ results: [result] }] } } },
  });
  await expect(
    f.recorder.interruptSender(f.sender.id, "renderer_lost"),
  ).resolves.toEqual([]);
  const expectedVersion = (await f.snapshot()).run.version;
  await expect(
    f.readCandidate(f.resumeRequest(expectedVersion)),
  ).resolves.toMatchObject({ kind: "stop", reason: "records_incomplete" });
  await expect(f.invoke(interruptedStatus, f.scope)).resolves.toMatchObject({
    value: { phase: "not_resumable", resumable: false },
  });
  await discardAndSendNext(f, expectedVersion);
  expect(send).toHaveBeenCalledOnce();
});

async function discardAndSendNext(f: Fixture, expectedVersion: number) {
  await fixtureSql(f.file, {
    sql: "INSERT INTO chat_messages (id,session_id,role,content,created_at) VALUES (?,?,'user','依頼',?)",
    params: [
      f.turn.userMessageId,
      f.scope.chatSessionId,
      "2026-12-03T03:00:00.000Z",
    ],
  });
  await expect(
    f.invoke(AGENT_RUN_RESUME_COMMANDS.closeAfterPreserve, {
      ...f.scope,
      runId: f.runId,
      expectedVersion,
      operationId: "discard",
    }),
  ).resolves.toEqual({ ok: true, value: { status: "discarded" } });
  await expect(f.invoke(interruptedStatus, f.scope)).resolves.toEqual({
    ok: true,
    value: { status: "none" },
  });
  const operationId = "next-turn";
  const assistantMessageId = "next-assistant";
  await expect(
    f.invoke(AGENT_RUN_NOTIFY_COMMAND, {
      ...f.scope,
      ...selection,
      operationId,
      event: "start",
      userMessageId: "next-user",
      assistantMessageId,
      userMessage: "次の依頼",
      w0: {
        userCreatedAt: "2026-12-03T03:01:00.000Z",
        assistantCreatedAt: "2026-12-03T03:01:00.001Z",
        turn: {
          activeSceneId: null,
          effectiveSceneId: null,
          mentionedSceneIds: [],
          mentionedCodexIds: [],
          commandInstruction: null,
        },
        limits: { tokenBudget: 19200, maxToolCalls: 12, maxUserQuestions: 8 },
      },
    }),
  ).resolves.toEqual(recorded);
  await expect(
    f.invoke("send_agent_message", {
      ...selection,
      messages: [{ role: "user", content: "次の依頼" }],
      tools: [],
      chatMessageId: assistantMessageId,
      auditContext: {
        projectId: f.scope.projectId,
        expectedWorkspacePath: f.workspace,
        operationId,
        executionId: "next-response",
        parentExecutionId: null,
        pathId: "chat_agent_main",
      },
    }),
  ).resolves.toMatchObject({ ok: true });
}

const laterHidden = {
  sql: "INSERT INTO codex_entry_phases (id, entry_id, anchor_node_id, label, context_mode_override, version) VALUES ('private', ?, 'later', '非公開', 'hidden', 1)",
  params: [entryId],
};
const originInjection = {
  activeSceneId: "origin",
  exposeEntry: true,
  releaseAt: "origin",
};

it("作品全体：控えで公開の注入だけを照合し、後で公開の別項目があっても送る", async () => {
  const { send, invokeSend } = await codexSendFixture(
    "送信",
    undefined,
    originInjection,
  );
  expect((await invokeSend()).ok).toBe(true);
  expect(send).toHaveBeenCalledOnce();
});

it.each(["作品全体", "削除したCodex"] as const)(
  "対象なし（%s）：後で非公開の注入は破棄できる状態で止める",
  async (target) => {
    const { f } = await prepareCodexResume("送信", undefined, {
      activeSceneId: "origin",
      exposeEntry: true,
      sessionTarget: target === "作品全体" ? undefined : target,
    });
    const send = vi.spyOn(f.native, "sendAgentMessage");
    await expect(f.readCandidate(f.request)).resolves.toMatchObject({
      kind: "stop",
      reason: "blocked_hidden",
    });
    await expect(f.invoke(interruptedStatus, f.scope)).resolves.toMatchObject({
      value: { phase: "not_resumable", resumable: false },
    });
    await expectNoClaim(f, f.request, true);
    await expect(f.invoke(interruptedStatus, f.scope)).resolves.toMatchObject({
      value: {
        phase: "not_resumable",
        reason: { kind: "not_resumable", code: "hidden_source_read" },
      },
    });
    expect(send).not.toHaveBeenCalled();
  },
);

it("作品全体：最後に非公開の項目の照合で止まった回を破棄し、同じ会話で次の依頼を送る", async () => {
  const { f } = await prepareCodexResume("送信", undefined, {
    activeSceneId: "origin",
    exposeEntry: true,
  });
  const send = vi
    .spyOn(f.native, "sendAgentMessage")
    .mockResolvedValue(JSON.stringify({ blocks: [] }));
  await expectNoClaim(f, f.request, true);
  await expect(f.invoke(interruptedStatus, f.scope)).resolves.toMatchObject({
    value: {
      phase: "not_resumable",
      reason: { kind: "not_resumable", code: "hidden_source_read" },
    },
  });
  expect(send).not.toHaveBeenCalled();
  await discardAndSendNext(f, f.request.expectedVersion);
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][0]).toHaveProperty("messages", [
    { role: "user", content: "次の依頼" },
  ]);
});

it.each(["章", "スニペット"] as const)(
  "%s：後で非公開でも控えで公開なら送る",
  async (sessionTarget) => {
    const { send, invokeSend } = await codexSendFixture("送信", undefined, {
      activeSceneId: "origin",
      exposeEntry: true,
      sessionTarget,
    });
    expect((await invokeSend()).ok).toBe(true);
    expect(send).toHaveBeenCalledOnce();
  },
);

it.each(["Codex", "場面なし", "後で初めて公開"] as const)(
  "%s：照合の起点で非公開の注入は止める",
  async (kind) => {
    const { f } = await prepareCodexResume("送信", undefined, {
      ...originInjection,
      activeSceneId: kind === "場面なし" ? null : "origin",
      sessionTarget: kind === "Codex" ? kind : undefined,
      releaseAt: kind === "後で初めて公開" ? "later" : "origin",
    });
    await expectNoClaim(f, f.request, true);
  },
);

it("会話の対象が複数なら非公開の印を付けずに照合を中止する", async () => {
  const { f } = await prepareCodexResume("送信", undefined, {
    ...originInjection,
    sessionTarget: "複数",
  });
  const send = vi.spyOn(f.native, "sendAgentMessage");
  const claim = vi.spyOn(f.native, "agentRunClaim");
  await expect(f.invoke(resume, f.request)).resolves.toEqual({
    ok: true,
    value: { status: "unavailable" },
  });
  expect(claim).not.toHaveBeenCalled();
  expect(await f.snapshot()).toEqual(f.before);
  expect(send).not.toHaveBeenCalled();
});

it.each(["項目", "段階"] as const)(
  "作品全体：版と段階が同じ道具の読みをそのまま送る（%s）",
  async (read) => {
    const { send, invokeSend, messages } = await codexSendFixture(
      "送信",
      read,
      {
        activeSceneId: "origin",
      },
    );
    expect((await invokeSend()).ok).toBe(true);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toHaveProperty("messages", messages);
  },
);

const anchorChanges = [
  [
    "公開を外す",
    "UPDATE codex_entry_phases SET context_mode_override = 'hidden' WHERE id = 'public'",
  ],
  ["段階削除", "DELETE FROM codex_entry_phases WHERE id = 'public'"],
  ["控えの場面を削除", "DELETE FROM tree_nodes WHERE id = 'origin'"],
  [
    "控えの場面を archive",
    "UPDATE tree_nodes SET archived_at = '2026-12-01T00:00:00Z' WHERE id = 'origin'",
  ],
  [
    "公開より前へ移動",
    "UPDATE tree_nodes SET sort_order = 'b0' WHERE id = 'origin'",
  ],
  [
    "公開のまま移動",
    "UPDATE tree_nodes SET sort_order = 'b3' WHERE id = 'origin'",
  ],
] as const;
for (const timing of ["claim 前", "claim 後"]) {
  it.each(anchorChanges)(
    `${timing}の%s：控えの公開が続く時だけ送る`,
    async (kind, sql) => {
      const options = {
        ...originInjection,
        releaseAt: kind.endsWith("移動") ? "earlier" : "origin",
      };
      const change = { sql, params: [] };
      const allowed = kind === "公開のまま移動";
      const prepared = await prepareCodexResume("送信", undefined, options);
      if (timing === "claim 前") {
        await fixtureSql(prepared.f.file, change);
        if (!allowed)
          return expectNoClaim(prepared.f, prepared.f.request, true);
      }
      const { f, send, invokeSend } = await claimPreparedCodexSend(
        prepared,
        "送信",
      );
      if (timing === "claim 後") await fixtureSql(f.file, change);
      expect((await invokeSend()).ok).toBe(allowed);
      expect(send).toHaveBeenCalledTimes(allowed ? 1 : 0);
      if (!allowed)
        expect((await f.snapshot()).run).toMatchObject({
          not_resumable_reason: "hidden_source_read",
        });
    },
  );
}

it("作品全体：claim 後に後の非公開を追加したら送らない", async () => {
  const { f, send, invokeSend } = await codexSendFixture(
    "送信",
    undefined,
    originInjection,
  );
  await fixtureSql(f.file, laterHidden);
  expect((await invokeSend()).ok).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect((await f.snapshot()).run).toMatchObject({
    not_resumable_reason: "hidden_source_read",
  });
});

it.each([
  [
    "検索",
    "非公開",
    "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = 'fixture-hidden-entry'",
  ],
  ["場面", "削除", "DELETE FROM tree_nodes WHERE id = 'read-scene'"],
  [
    "詳細",
    "除外",
    "UPDATE codex_detail_definitions SET include_in_context = 0 WHERE id = 'def'",
  ],
  ["詳細", "値削除", "DELETE FROM codex_detail_values WHERE id = 'val'"],
  ["調査", "出所不明", ""],
  ["検索", "不変", ""],
  ["場面", "不変", ""],
  ["詳細", "不変", ""],
] as const)("Codex 注入なしの送信前照合：%s・%s", async (read, change, sql) => {
  const { f, send, invokeSend, messages } = await codexSendFixture(
    "送信",
    read,
  );
  if (sql) await fixtureSql(f.file, { sql, params: [] });
  const result = await invokeSend();
  if (change === "不変") {
    expect(result.ok).toBe(true);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toHaveProperty("messages", messages);
  } else {
    expect(send.mock.calls).toHaveLength(0);
    expect(result.ok).toBe(false);
    expect((await f.snapshot()).run).toMatchObject({
      status: "interrupted",
      not_resumable_reason: change === "非公開" ? "hidden_source_read" : null,
    });
  }
});

it.each(["非公開", "欄の除外", "不変"])(
  "保存済みの読みと ask_user の再開：質問待ちの間に%s",
  async (change) => {
    const { f, send, invokeSend, cut, messages, claimed } =
      await codexSendFixture("質問", "詳細");
    expect(claimed).toMatchObject({
      value: {
        bundle: {
          batch: {
            phase: "batch",
            turns: [
              {
                toolUses: [codexRead, askTool],
                results: [readResult],
              },
            ],
          },
        },
      },
    });
    // 再開した質問は画面で待ち、question の cut は発行しない。
    const waiting = (await f.snapshot()).run;
    expect(waiting.status).toBe("running");
    const { counters } = JSON.parse(
      waiting.checkpoint!,
    ) as AgentRunCheckpointV1;
    if (change === "非公開") await hideEntry(f, entryId);
    if (change === "欄の除外")
      await fixtureSql(f.file, {
        sql: "UPDATE codex_detail_definitions SET include_in_context = 0 WHERE id = 'def'",
        params: [],
      });
    expect((await f.snapshot()).run.status).toBe("running");
    const answer = { toolUseId: askTool.id, content: "はい", isError: false };
    await expect(
      cut({ kind: "tool_result", ...answer, summary: "回答", tokensUsed: 1 }),
    ).resolves.toEqual(recorded);
    messages.push({ role: "tool_result", ...answer });
    await expect(
      cut({
        kind: "counters",
        counters: {
          ...counters,
          totalCalls: 1,
          userQuestionCalls: 1,
          totalTokens: 2,
        },
      }),
    ).resolves.toEqual(recorded);
    await expect(
      cut({
        kind: "injection",
        items: [],
        unrecorded: false,
        generation: f.request.expectedVersion + 1,
      }),
    ).resolves.toEqual(recorded);
    expect(send).not.toHaveBeenCalled();
    const result = await invokeSend();
    if (change === "不変") {
      expect(result.ok).toBe(true);
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0][0]).toHaveProperty("messages", messages);
    } else {
      expect(result.ok).toBe(false);
      expect(send).not.toHaveBeenCalled();
      expect((await f.snapshot()).run).toMatchObject({
        status: "interrupted",
        not_resumable_reason: change === "非公開" ? "hidden_source_read" : null,
      });
    }
  },
);

it.each(["確定版", "作者の更新", "非公開", "受領なし", "受領不正"])(
  "Codex 読んだ項目の更新を再開後に承認：%s",
  async (change) => {
    const { f, hide, send, invokeSend, cut, messages } = await codexSendFixture(
      "更新",
      "項目",
    );
    const grant = await approveFixtureWrite(f, updateCall);
    const { id, write } = await reserveFixtureCodexWriter(f, true);
    await expect(write(grant)).resolves.toMatchObject({
      ok: true,
      value: { entityId: id, version: 2 },
    });
    const result = {
      toolUseId: updateTool.id,
      content: JSON.stringify({ id }),
      isError: false,
    };
    await expect(
      cut({
        kind: "tool_result",
        ...result,
        summary: `Updated codex entry ${id}`,
        tokensUsed: 1,
        exposure: [],
      }),
    ).resolves.toEqual(recorded);
    messages.push({ role: "tool_result", ...result });
    if (change === "非公開") await hide();
    if (change === "作者の更新")
      await fixtureSql(f.file, {
        sql: "UPDATE codex_entries SET version = version + 1, name = '作者の変更' WHERE id = ?",
        params: [id],
      });
    if (change === "受領なし" || change === "受領不正")
      await fixtureSql(f.file, {
        sql:
          change === "受領なし"
            ? "DELETE FROM idempotency_requests WHERE domain = 'agent_codex_update'"
            : "UPDATE idempotency_requests SET tombstone_json = '{}' WHERE domain = 'agent_codex_update'",
        params: [],
      });
    const sent = await invokeSend();
    if (change === "確定版") {
      expect(send).toHaveBeenCalledOnce();
      expect(sent.ok).toBe(true);
      expect(send.mock.calls[0][0]).toHaveProperty("messages", messages);
    } else {
      expect(send).not.toHaveBeenCalled();
      expect(sent.ok).toBe(false);
      expect((await f.snapshot()).run).toMatchObject({
        status: "interrupted",
        not_resumable_reason: change === "非公開" ? "hidden_source_read" : null,
      });
    }
  },
);

it.each([
  ["子", "更新対象"],
  ["承認", "更新対象"],
  ["送信", "更新対象"],
  ["承認", "段階を非公開"],
  ["承認", "項目を非公開"],
  ["承認", "項目を削除"],
  ["送信", "段階を非公開"],
  ["送信", "項目を非公開"],
  ["送信", "項目を削除"],
] as const)(
  "Codex 送信関門：%s の待ち（%s）で次の Native 送信は 0 回",
  async (next, change) => {
    const { f, hide, send, invokeSend, cut } = await codexSendFixture(
      next,
      change === "更新対象"
        ? undefined
        : change === "段階を非公開"
          ? "段階"
          : "項目",
    );
    if (next === "子") await hide();
    else {
      if (next === "送信") {
        send.mockResolvedValueOnce(
          JSON.stringify({ blocks: [{ type: "tool_use", ...writeTool }] }),
        );
        await expect(invokeSend()).resolves.toMatchObject({ ok: true });
        expect(send).toHaveBeenCalledOnce();
        send.mockClear();
      }
      const call =
        next === "承認" ? writeCall : { ...writeCall, executionId: "next" };
      const grant = await approveFixtureWrite(f, call, async () => {
        if (change === "更新対象") return hide();
        await fixtureSql(f.file, {
          sql:
            change === "段階を非公開"
              ? "UPDATE codex_entry_phases SET context_mode_override = 'hidden' WHERE entry_id = ? AND id = 'detail'"
              : change === "項目を非公開"
                ? "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = ?"
                : "DELETE FROM codex_entries WHERE id = ?",
          params: [entryId],
        });
      });
      await expect(
        writeFixtureForeshadow(f, grant, call),
      ).resolves.toMatchObject({ ok: true });
      await expect(
        cut({
          kind: "tool_result",
          toolUseId: writeTool.id,
          content: "済",
          summary: "済",
          tokensUsed: 1,
          isError: false,
        }),
      ).resolves.toEqual(recorded);
    }
    const result = await invokeSend(next === "送信" ? "second" : "next");
    expect(send.mock.calls).toHaveLength(0);
    expect(result.ok).toBe(false);
    expect((await f.snapshot()).run).toMatchObject({
      status: "interrupted",
      interrupt_reason: "renderer_lost",
      not_resumable_reason:
        change === "項目を削除" ? null : "hidden_source_read",
    });
  },
);

it.each(["段階", "strip"] as const)(
  "Codex 送信関門：claim 時の読みが変わらなければ同じ結果を送る（%s）",
  async (read) => {
    const { send, invokeSend } = await codexSendFixture("送信", read);
    await expect(invokeSend()).resolves.toMatchObject({ ok: true });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toHaveProperty("messages", [
      { role: "assistant", content: "", toolUses: [codexRead] },
      {
        role: "tool_result",
        toolUseId: codexRead.id,
        content:
          read === "strip"
            ? `Error: ${fixedTexts.staleResult}`
            : readResult.content,
        isError: read === "strip",
      },
    ]);
  },
);

it.each(["Codex", "メモ"])(
  "Codex 送信関門：%s が非公開なら他方の欠落より優先する",
  async (which) => {
    const { f, send, invokeSend, hide } = await codexSendFixture("メモ");
    if (which === "Codex") {
      await hide();
      await fixtureSql(f.file, {
        sql: "DELETE FROM tree_nodes WHERE id = 'note'",
        params: [],
      });
    } else {
      await fixtureSql(
        f.file,
        {
          sql: "UPDATE tree_nodes SET context_mode = 'hidden' WHERE id = 'note'",
          params: [],
        },
        {
          sql: "DELETE FROM codex_entries WHERE id = ?",
          params: [updateTool.input.id],
        },
      );
    }
    await expect(invokeSend()).resolves.toMatchObject({ ok: false });
    expect(send.mock.calls).toHaveLength(0);
    expect((await f.snapshot()).run).toMatchObject({
      status: "interrupted",
      not_resumable_reason: "hidden_source_read",
    });
  },
);

function gateWrite(f: Fixture, requestId: string) {
  return {
    projectId: f.scope.projectId,
    requestId,
    eventUid: requestId,
    sessionId: "writer-session",
    authoritySessionId: "fixture",
    origin: "human",
    surface: "manual",
    authorityRoute: "human-direct",
    caller: "human-ui",
    controls: [
      "runtime-policy",
      "actor-context",
      "typed-writer",
      "occ",
      "change-event",
      "change-feed",
    ],
    baseVersion: 1,
  };
}

function hideNote(f: Fixture) {
  return f.native.treeNodePatch({
    ...gateWrite(f, "note"),
    nodeId: "note",
    baseVersion: null,
    bumpVersion: false,
    patch: { contextMode: "hidden" },
    updatedAt: new Date().toISOString(),
  });
}

function hideEntry(f: Fixture, id: string) {
  return f.native.codexUpdate({
    ...gateWrite(f, "hide"),
    entryId: id,
    contextMode: "hidden",
    canonicalPayload: { fields: ["contextMode"] },
  });
}

async function deleteEntry(
  f: Fixture,
  mode: "hidden" | "always",
  record: boolean,
  baseVersion = 1,
  deletedAt: string | null = new Date(Date.now() + 60_000).toISOString(),
  requestId = "delete",
) {
  if (mode === "hidden") await hideEntry(f, entryId);
  await f.native.agentCodexDelete({
    ...gateWrite(f, requestId),
    entryId,
    baseVersion: mode === "hidden" ? 2 : baseVersion,
    canonicalPayload: { entryId },
  });
  if (record)
    await f.native.trashBinCreate({
      projectId: f.scope.projectId,
      kind: "object",
      subKind: "codex-entry",
      previewText: "項目",
      charCount: 2,
      isInteresting: false,
      ...(deletedAt === null ? {} : { deletedAt }),
      payload: JSON.stringify({ originalId: entryId, contextMode: mode }),
    });
}

async function deleteAgain(
  f: Fixture,
  change: "非公開" | "公開" | "event なし" | "以前は非公開",
) {
  const hidden = change === "以前は非公開";
  await deleteEntry(
    f,
    hidden ? "hidden" : "always",
    true,
    1,
    new Date(
      Date.now() + (change === "event なし" ? 60_000 : -60_000),
    ).toISOString(),
  );
  await f.native.codexCreate({
    ...gateWrite(f, "recreate"),
    baseVersion: null,
    entryId,
    typeSlug: "character",
    name: "項目",
    contextMode: "always",
    authorshipSpans: [],
    canonicalPayload: { type: "character", name: "項目", parentId: null },
  });
  if (change === "event なし")
    await fixtureSql(f.file, {
      sql: "DELETE FROM codex_entries WHERE id = ?",
      params: [entryId],
    });
  else
    await deleteEntry(
      f,
      change === "非公開" ? "hidden" : "always",
      hidden,
      1,
      undefined,
      "again",
    );
}

it.each(["非公開", "公開", "event なし", "道具の後に出力"] as const)(
  "再削除：%s で今の記録がなければ候補・照会・claim を止める",
  async (change) => {
    const tool = change === "道具の後に出力";
    const f = tool
      ? (await prepareCodexResume("送信", "項目", { otherRead: "後の応答" })).f
      : await openFixture({ exposeEntry: true });
    await deleteAgain(f, tool ? "非公開" : change);
    await expect(f.readCandidate(f.request)).resolves.toEqual({
      kind: "stop",
      reason: "unverifiable",
      markHidden: false,
    });
    await expect(f.route(interruptedStatus, f.scope)).resolves.toMatchObject({
      ok: true,
      value: { status: "found", phase: "not_resumable", resumable: false },
    });
    await expectNoClaim(f);
    expect((await f.snapshot()).run).toMatchObject({
      not_resumable_reason: null,
    });
  },
);

it("再削除：以前は非公開なら今の公開記録があっても非公開で止める", async () => {
  const f = await openFixture({ exposeEntry: true });
  await deleteAgain(f, "以前は非公開");
  await expect(f.readCandidate(f.request)).resolves.toMatchObject({
    kind: "stop",
    reason: "blocked_hidden",
    markHidden: true,
  });
  await expectNoClaim(f, f.request, true);
});

it("再削除：道具の後に出力がなければ固定文だけを送る", async () => {
  const { claimed, send, invokeSend } = await codexSendFixture("送信", "項目", {
    deletion: "再削除",
  });
  expect(JSON.stringify(claimed)).not.toContain(readResult.content);
  await expect(invokeSend()).resolves.toMatchObject({ ok: true });
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][0]).toHaveProperty(
    "messages.1.content",
    `Error: ${fixedTexts.staleResult}`,
  );
});

it.each(["B1 注入", "B2 道具の読み"])(
  "%s：後の出力があり記録なしなら候補・照会・claim を止める",
  async (which) => {
    const f =
      which === "B1 注入"
        ? await openFixture({ exposeEntry: true })
        : (await prepareCodexResume("送信", "項目", { otherRead: "後の応答" }))
            .f;
    await deleteEntry(f, "always", false);
    await expect(f.readCandidate(f.request)).resolves.toEqual({
      kind: "stop",
      reason: "unverifiable",
      markHidden: false,
    });
    await expect(f.route(interruptedStatus, f.scope)).resolves.toMatchObject({
      ok: true,
      value: { status: "found", phase: "not_resumable", resumable: false },
    });
    await expectNoClaim(f);
    expect((await f.snapshot()).run).toMatchObject({
      not_resumable_reason: null,
    });
  },
);

function createDefinition(f: Fixture, definitionId: string, typeSlug: string) {
  return f.native.codexMutate({
    ...gateWrite(f, definitionId),
    operation: "detail.definition.create",
    definitionId,
    typeSlug,
    name: definitionId,
    includeInContext: 1,
  });
}

function changeDefinition(f: Fixture, change: "除外" | "削除" | "改名") {
  return f.native.codexMutate({
    ...gateWrite(f, "change"),
    definitionId: "injected",
    baseVersion: 0,
    operation:
      change === "削除"
        ? "detail.definition.delete"
        : "detail.definition.update",
    ...(change === "改名" ? { name: "別名" } : { includeInContext: 0 }),
  });
}

it.each([
  "除外",
  "削除",
  "不変",
  "除外済み",
  "改名",
  "追加",
  "別の型",
] as const)("注入の送信前照合：欄の定義・%s", async (change) => {
  const { f, send, invokeSend } = await codexSendFixture("送信", undefined, {
    exposeEntry: true,
    definition: change === "別の型" || change === "除外済み" ? change : "対象",
  });
  if (change === "追加") await createDefinition(f, "another", "character");
  else if (change === "別の型") await changeDefinition(f, "除外");
  else if (change !== "不変" && change !== "除外済み")
    await changeDefinition(f, change);
  const result = await invokeSend();
  if (change === "除外" || change === "削除") {
    expect(send).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect((await f.snapshot()).run).toMatchObject({
      status: "interrupted",
      not_resumable_reason: null,
    });
  } else {
    expect(result.ok).toBe(true);
    expect(send).toHaveBeenCalledOnce();
  }
});

it.each(["B3 注入", "B4 固定文の読み"])(
  "%s：claim 後に記録なしで削除したら送らない",
  async (which) => {
    const { f, send, invokeSend } =
      which === "B3 注入"
        ? await codexSendFixture("送信", undefined, { exposeEntry: true })
        : await codexSendFixture("送信", "strip", { otherRead: "後の応答" });
    await deleteEntry(f, "always", false, which === "B4 固定文の読み" ? 2 : 1);
    const result = await invokeSend();
    expect(send.mock.calls).toHaveLength(0);
    expect(result.ok).toBe(false);
    expect((await f.snapshot()).run).toMatchObject({
      status: "interrupted",
      not_resumable_reason: null,
    });
  },
);

it("注入の送信前照合：claim 後の公開記録のある削除は送らない", async () => {
  const { f, send, invokeSend } = await codexSendFixture("送信", undefined, {
    exposeEntry: true,
  });
  await deleteEntry(f, "always", true);
  await expect(invokeSend()).resolves.toMatchObject({ ok: false });
  expect(send).not.toHaveBeenCalled();
  expect((await f.snapshot()).run).toMatchObject({
    status: "interrupted",
    not_resumable_reason: null,
  });
});

it.each(["欄の除外", "欄の削除", "公開記録つきの項目の削除"] as const)(
  "注入の送信前照合：%sで中断した回を再び claim して送れる",
  async (change) => {
    const deleteItem = change === "公開記録つきの項目の削除";
    const { f, send, invokeSend, messages } = await codexSendFixture(
      "送信",
      "場面",
      { exposeEntry: true, definition: deleteItem ? undefined : "対象" },
    );
    if (deleteItem) await deleteEntry(f, "always", true);
    else await changeDefinition(f, change === "欄の除外" ? "除外" : "削除");
    await expect(invokeSend()).resolves.toMatchObject({ ok: false });
    expect(send).not.toHaveBeenCalled();
    const { run } = await f.snapshot();
    expect(run).toMatchObject({
      status: "interrupted",
      resumable: 1,
      not_resumable_reason: null,
    });

    const request = {
      ...f.resumeRequest(run.version),
      operationId: "second-resume",
      requestId: "second-request",
    };
    const { claimed } = await claimCodexSend(f, request);
    expect(claimed).toMatchObject({
      ok: true,
      value: {
        status: "claimed",
        runId: f.runId,
        version: run.version + 1,
        bundle: { batch: { turns: [{ executionId, results: [readResult] }] } },
      },
    });
    await expect(
      invokeSend("retry", request.operationId),
    ).resolves.toMatchObject({ ok: true });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toHaveProperty("messages", messages);
  },
);

it("注入の項目を Native が付けた削除時刻の公開記録で再開して送れる", async () => {
  const { f, send, invokeSend } = await codexSendFixture("送信", undefined, {
    exposeEntry: true,
    deletion: "公開（Native 時刻）",
  });
  const [row] = await fixtureSql<{ deleted_at: string }[]>(f.file, {
    sql: `SELECT deleted_at FROM trash_items
          WHERE project_id = ? AND json_extract(payload, '$.originalId') = ?`,
    params: [f.scope.projectId, entryId],
    mode: "get",
  });
  expect(row).toMatchObject({ deleted_at: expect.stringMatching(/\S/) });
  await expect(invokeSend()).resolves.toMatchObject({ ok: true });
  expect(send).toHaveBeenCalledOnce();
});

it("B5 応答前の注入は記録なしで削除しても組み直して送れる", async () => {
  const f = await openFixture({ withLedger: false, exposeEntry: true });
  await deleteEntry(f, "always", false);
  await sendBeforeResponse(f);
});

it("再削除：応答前の注入は組み直して送れる", async () => {
  const f = await openFixture({ withLedger: false, exposeEntry: true });
  await deleteAgain(f, "非公開");
  await sendBeforeResponse(f);
});

async function sendBeforeResponse(f: Fixture) {
  await expect(f.invoke(resume, f.request)).resolves.toMatchObject({
    value: { status: "claimed" },
  });
  await expect(acknowledgeFixtureResume(f, f.request)).resolves.toEqual(
    recorded,
  );
  const { projectId, expectedWorkspacePath, operationId } = f.request;
  const send = vi
    .spyOn(f.native, "sendAgentMessage")
    .mockResolvedValue(JSON.stringify({ blocks: [] }));
  await expect(
    f.invoke("send_agent_message", {
      ...selection,
      messages: [{ role: "user", content: "依頼" }],
      tools: [],
      chatMessageId: f.turn.assistantMessageId,
      auditContext: {
        projectId,
        expectedWorkspacePath,
        operationId,
        executionId: "first",
        parentExecutionId: null,
        pathId: "chat_agent_main",
      },
    }),
  ).resolves.toMatchObject({ ok: true });
  expect(send).toHaveBeenCalledOnce();
}

it.each(["B6 並列のみ・記録なし", "B7 注入・公開", "B7 後の応答あり・公開"])(
  "%s：削除後も再開して送れる",
  async (which) => {
    const { send, invokeSend } =
      which === "B7 注入・公開"
        ? await codexSendFixture("送信", undefined, {
            exposeEntry: true,
            deletion: "公開",
          })
        : await codexSendFixture(
            "送信",
            "項目",
            which.startsWith("B6")
              ? { otherRead: "並列", deletion: "記録なし" }
              : { otherRead: "後の応答", deletion: "公開" },
          );
    await expect(invokeSend()).resolves.toMatchObject({ ok: true });
    expect(send).toHaveBeenCalledOnce();
  },
);

function afterSelect(
  f: Fixture,
  matches: (sql: string) => boolean,
  write: () => Promise<unknown>,
) {
  const db = f.native.dbExecute.bind(f.native);
  let started = false;
  let completed = false;
  let failure: unknown;
  vi.spyOn(f.native, "dbExecute").mockImplementation(async (...args) => {
    const result = await db(...args);
    if (!started && matches(args[0])) {
      started = true;
      try {
        await write();
        completed = true;
      } catch (error) {
        failure = error;
        throw error;
      }
    }
    return result;
  });
  return () => {
    if (failure) throw failure;
    expect(completed).toBe(true);
  };
}

it.each(["項目", "段階", "メモ", "最後の存在確認"] as const)(
  "送信前の印：%s の直後に非公開になれば送らない",
  async (which) => {
    const { f, send, invokeSend } = await codexSendFixture(
      which === "メモ" ? "メモ" : "送信",
      which === "段階" ? "段階" : undefined,
    );
    let existenceReads = 0;
    const check = afterSelect(
      f,
      (sql) => {
        if (which === "メモ")
          return (
            sql.includes("FROM tree_nodes") && sql.includes("context_mode")
          );
        if (which === "段階") return sql.includes("summary_override_present");
        if (which === "最後の存在確認")
          return (
            sql.includes("FROM codex_entries") &&
            !sql.includes("summary_present") &&
            ++existenceReads === 2
          );
        return sql.includes("summary_present");
      },
      () => {
        if (which === "メモ") return hideNote(f);
        if (which === "段階")
          return f.native.codexMutate({
            ...gateWrite(f, "phase"),
            operation: "phase.update",
            phaseId: "detail",
            contextModeOverride: "hidden",
          });
        return hideEntry(f, updateTool.input.id);
      },
    );
    const result = await invokeSend();
    check();
    expect(send).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect((await f.snapshot()).run).toMatchObject({
      status: "interrupted",
      not_resumable_reason: "hidden_source_read",
    });
  },
);

it("送信前の照合中に項目が非公開になり別の項目が消えたら、非公開の印を付けて中断する", async () => {
  const { f, send, invokeSend } = await codexSendFixture("送信", undefined, {
    exposeEntry: true,
  });
  const check = afterSelect(
    f,
    (sql) => sql.includes("summary_present"),
    async () => {
      await hideEntry(f, updateTool.input.id);
      await deleteEntry(f, "always", false);
    },
  );
  const result = await invokeSend();
  check();
  expect(send).not.toHaveBeenCalled();
  expect(result.ok).toBe(false);
  expect((await f.snapshot()).run).toMatchObject({
    status: "interrupted",
    not_resumable_reason: "hidden_source_read",
  });
});

it("改名に失敗したメモが送信前の照合中に非公開になって消えたら送らない", async () => {
  const { f, send, invokeSend } = await codexSendFixture("改名失敗");
  const check = afterSelect(
    f,
    (sql) => sql.includes("FROM tree_nodes") && sql.includes("context_mode"),
    async () => {
      await hideNote(f);
      await f.native.treeNodeDelete({
        ...gateWrite(f, "delete-note"),
        nodeId: "note",
        baseVersion: null,
      });
    },
  );
  const result = await invokeSend();
  check();
  expect(send).not.toHaveBeenCalled();
  expect(result.ok).toBe(false);
  expect((await f.snapshot()).run).toMatchObject({
    status: "interrupted",
    not_resumable_reason: null,
  });
});

it.each([
  "非公開の記録を消す",
  "非公開にして削除",
  "公開の記録を消す",
  "公開のまま削除",
])("送信前の印：%s と印なしで中断する", async (which) => {
  const { f, send, invokeSend } = await codexSendFixture("送信", undefined, {
    exposeEntry: true,
  });
  const clear = which.endsWith("記録を消す");
  const mode = which.startsWith("非公開") ? "hidden" : "always";
  if (clear) await deleteEntry(f, mode, true);
  const check = afterSelect(
    f,
    (sql) =>
      which === "公開の記録を消す"
        ? sql.includes("FROM trash_items") && !sql.includes("ORDER BY")
        : sql.includes("summary_present"),
    () =>
      clear
        ? f.native.trashBinClearAll(f.scope.projectId)
        : deleteEntry(f, mode, mode === "always"),
  );
  const result = await invokeSend();
  check();
  expect(send).not.toHaveBeenCalled();
  expect(result.ok).toBe(false);
  expect((await f.snapshot()).run).toMatchObject({
    status: "interrupted",
    not_resumable_reason: null,
  });
});

it.each([
  ["一度", 2],
  ["毎回", 4],
  ["期限超過", 2],
] as const)(
  "送信前の印：無関係な保存（%s）で読み直す",
  async (which, expected) => {
    const { f, send, invokeSend } = await codexSendFixture("送信", "項目");
    const db = f.native.dbExecute.bind(f.native);
    const now =
      which === "期限超過"
        ? vi.spyOn(performance, "now").mockReturnValue(performance.now())
        : undefined;
    onTestFinished(() => now?.mockRestore());
    let reads = 0;
    let writes = 0;
    vi.spyOn(f.native, "dbExecute").mockImplementation(async (...args) => {
      const result = await db(...args);
      if (
        args[0].includes("summary_present") &&
        (++reads === 1 || which !== "一度")
      ) {
        await f.native.treeNodePatch({
          ...gateWrite(f, `save-${reads}`),
          nodeId: "read-scene",
          baseVersion: reads,
          bumpVersion: true,
          patch: { title: `保存${reads}` },
          updatedAt: new Date().toISOString(),
        });
        writes++;
        now?.mockReturnValue(performance.now() + 3_000);
      }
      return result;
    });
    const result = await invokeSend();
    expect(writes).toBe(which === "一度" ? 1 : expected);
    expect(reads).toBe(expected);
    if (which === "一度") {
      expect(result.ok).toBe(true);
      expect(send).toHaveBeenCalledOnce();
    } else {
      expect(send).not.toHaveBeenCalled();
      expect(result.ok).toBe(false);
      expect((await f.snapshot()).run).toMatchObject({
        status: "interrupted",
        not_resumable_reason: null,
      });
    }
  },
);

it.each(["読取失敗", "対象欠落", "作品切替", "期限切れ"])(
  "Codex 送信関門：%s なら非公開の印を付けず送らない",
  async (which) => {
    const { f, send, invokeSend } = await codexSendFixture("送信");
    const db = f.native.dbExecute.bind(f.native);
    vi.spyOn(f.native, "dbExecute").mockImplementation(async (...args) => {
      if (args[0].includes("FROM codex_entries")) {
        if (which === "読取失敗") throw new Error("試験用の読取失敗");
        if (which === "対象欠落") return JSON.stringify({ rows: [] });
        const result = await db(...args);
        if (which === "期限切れ") {
          const now = vi
            .spyOn(performance, "now")
            .mockReturnValue(performance.now() + 6_000);
          onTestFinished(() => now.mockRestore());
          return result;
        }
        const binding = f.profile.readTrustedWorkspaceBinding()!;
        vi.spyOn(f.profile, "readTrustedWorkspaceBinding").mockReturnValue({
          ...binding,
          bindingToken: "changed",
        });
        return result;
      }
      return db(...args);
    });
    const result = await invokeSend();
    expect(send.mock.calls).toHaveLength(0);
    expect(result.ok).toBe(false);
    expect((await f.snapshot()).run).toMatchObject({
      status: "interrupted",
      not_resumable_reason: null,
    });
  },
);

it("Codex 送信関門：読み直しから同期確認と Native 送信まで他の待ちを挟まない", async () => {
  const { f, send, invokeSend } = await codexSendFixture("送信");
  const now = vi
    .spyOn(performance, "now")
    .mockReturnValue(performance.now() + 10_000);
  onTestFinished(() => now.mockRestore());
  const order: string[] = [];
  const prepare = f.recorder.prepareResumeSend.bind(f.recorder);
  vi.spyOn(f.recorder, "prepareResumeSend").mockImplementation((...args) => {
    const gate = prepare(...args)!;
    return {
      reread() {
        const pending = gate.reread!();
        void pending.then(() => {
          order.push("読了");
          queueMicrotask(() => order.push("次の待ち"));
        });
        return pending;
      },
      assertCurrent(settings, args) {
        gate.assertCurrent(settings, args);
        order.push("同期確認");
      },
    };
  });
  send.mockImplementationOnce(async () => {
    order.push("送信");
    return JSON.stringify({ blocks: [] });
  });
  await expect(invokeSend()).resolves.toMatchObject({ ok: true });
  expect(order).toEqual(["読了", "同期確認", "送信", "次の待ち"]);
});

it("Codex 送信関門：claim で外した読みは固定文で AI へ渡り、その後に項目が変わっても古い結果は戻らない", async () => {
  const { f, send, invokeSend, messages, claimed } = await codexSendFixture(
    "送信",
    "strip",
  );
  const path = "../../src/features/chat/agent/agentLoopResume.ts";
  const { rebuildAgentLoopResume } = await import(path);
  const { batch } = (
    claimed as { value: { bundle: { batch: { savedLimits: object } } } }
  ).value.bundle;
  const request = JSON.stringify(
    rebuildAgentLoopResume({
      ...batch,
      currentLimits: { ...batch.savedLimits, maxUserQuestions: 1 },
      callLimitMessage: () => "",
      tokenBudgetMessage: () => "",
      userQuestionLimitMessage: () => "",
    }),
  );
  const oldResult = JSON.stringify(readResult.content).slice(1, -1);
  expect(request).toContain(fixedTexts.staleResult);
  expect(request).not.toContain(oldResult);
  await fixtureSql(f.file, {
    sql: "UPDATE codex_entries SET version = version + 1 WHERE id = ?",
    params: [entryId],
  });
  await expect(invokeSend()).resolves.toMatchObject({ ok: true });
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][0]).toHaveProperty("messages", messages);
  const sent = JSON.stringify(send.mock.calls[0][0]);
  expect(sent).toContain(fixedTexts.staleResult);
  expect(sent).not.toContain(oldResult);
});

async function reserveFixtureCodexWriter(f: RunFixture, update = false) {
  const { projectId, chatSessionId } = f.scope;
  const checkpoint = JSON.parse(
    (await f.snapshot()).run.checkpoint!,
  ) as AgentRunCheckpointV1;
  const assistant = checkpoint.origin.assistant;
  await fixtureSql(f.file, {
    sql: "INSERT INTO chat_messages (id, session_id, role, content, created_at) VALUES (?, ?, 'assistant', '', ?)",
    params: [assistant.id, chatSessionId, assistant.createdAt],
  });
  const requestId = agentAuthorityRequestId({
    ...(update ? updateCall : createCall),
    projectId,
    toolName: update ? updateTool.name : createTool.name,
  });
  if (update) {
    const { id, summary } = updateTool.input;
    const write = (grant: AgentAuthorityCapabilityGrant) =>
      f.route("agent_codex_update", {
        payload: {
          ...updateCall,
          projectId,
          requestId,
          eventUid: `${requestId}:event`,
          sessionId: "writer-session",
          origin: "ai-apply",
          entryId: id,
          baseVersion: 1,
          summary,
          canonicalPayload: { fields: ["summary"] },
          chatMessageId: grant.chatMessageId,
          agentAuthorityCapability: grant.capability,
          mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
        },
      });
    return { id, write };
  }
  const id = `codex-entry:${requestId}`;
  const { name, type } = createTool.input;
  const write = (grant: AgentAuthorityCapabilityGrant) =>
    f.route("agent_codex_create", {
      payload: {
        ...createCall,
        projectId,
        requestId,
        eventUid: `${requestId}:event`,
        sessionId: "writer-session",
        origin: "ai-apply",
        entryId: id,
        name,
        typeSlug: type,
        canonicalPayload: { type, name, parentId: null },
        sourceChatMessageId: grant.chatMessageId,
        authorshipSpans: [],
        chatMessageId: grant.chatMessageId,
        agentAuthorityCapability: grant.capability,
        mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
      },
    });
  return { id, write };
}

it.each([false, true])(
  "却下した Codex 作成を再中断しても台帳と作品を変えない（結果保存: %s）",
  async (saved) => {
    const live = await openRunFixture({ responseSource: "approval" });
    const writer = vi.spyOn(live.native, "agentCodexCreate");
    await sendFixtureResponse(live, [createTool]);
    const begin = live.invoke(AGENT_APPROVAL_BEGIN_COMMAND, createCall);
    const interactionId = await readFixtureApproval(live, createCall);
    await expect(
      live.invoke(AGENT_APPROVAL_ANSWER_COMMAND, {
        projectId: live.scope.projectId,
        interactionId,
        decision: "rejected",
      }),
    ).resolves.toEqual({ ok: true, value: "accepted" });
    await expect(raceDeadline(begin, 5_000)).resolves.toEqual({
      ok: true,
      value: { kind: "rejected" },
    });
    const checkpoint = async () =>
      JSON.parse(
        (await live.snapshot()).run.checkpoint!,
      ) as AgentRunCheckpointV1;
    const counters = { ...(await checkpoint()).counters, totalCalls: 1 };
    if (saved) {
      const path = "../../src/features/chat/agent/agentLoopResume.ts";
      const { formatAgentLoopToolResult } = await import(path);
      const cut = formatAgentLoopToolResult(
        {
          name: createTool.name,
          toolCallId: createTool.id,
          content: null,
          error: "保存された本文",
          summary: "保存された要約",
          tokensUsed: 0,
        },
        (await checkpoint()).limits.tokenBudget,
        (text: string) => text.length,
      );
      await expect(
        live.recorder.recordCheckpointCut(live.turn, cut),
      ).resolves.toBe("recorded");
      await expect(
        live.recorder.recordCheckpointCut(live.turn, {
          kind: "counters",
          counters,
        }),
      ).resolves.toBe("recorded");
      expect(
        (await checkpoint()).conversation[0].results[0],
      ).not.toHaveProperty("exposure");
    }
    const f = await interruptFixture(live);
    const ledger = f.before.run.tool_call_ledger;
    expect(JSON.parse(ledger)).toMatchObject([
      {
        ...createCall,
        name: createTool.name,
        capabilityState: "awaiting_approval",
        executionState: "failed",
      },
    ]);
    const result = {
      toolUseId: createTool.id,
      content: `Error: ${fixedTexts.rejected}`,
      summary: fixedTexts.rejected,
      isError: true,
      tokensUsed: 0,
    };
    for (const operationId of ["first", "second", "third"]) {
      const { version } = (await f.snapshot()).run;
      await expect(f.invoke(interruptedStatus, f.scope)).resolves.toMatchObject(
        {
          ok: true,
          value: {
            runId: f.runId,
            version,
            phase: "resumable",
            resumable: true,
          },
        },
      );
      const request = {
        ...f.resumeRequest(version),
        operationId,
        requestId: operationId,
      };
      await expect(f.invoke(resume, request)).resolves.toMatchObject({
        ok: true,
        value: {
          status: "claimed",
          version: version + 1,
          bundle: { batch: { turns: [{ executionId, results: [result] }] } },
        },
      });
      await expect(acknowledgeFixtureResume(f, request)).resolves.toEqual(
        recorded,
      );
      expect((await checkpoint()).conversation[0].results).toStrictEqual([
        saved ? result : { ...result, exposure: [] },
      ]);
      const { projectId, expectedWorkspacePath } = request;
      for (const cut of [
        {
          kind: "injection",
          items: [],
          unrecorded: false,
          generation: version + 1,
        },
        { kind: "counters", counters },
      ]) {
        await expect(
          f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
            operationId,
            projectId,
            expectedWorkspacePath,
            cut,
          }),
        ).resolves.toEqual(recorded);
      }
      await expect(
        f.recorder.interruptSender(f.sender.id, "renderer_lost"),
      ).resolves.toEqual([]);
      const after = await f.snapshot();
      expect(after.run).toMatchObject({
        status: "interrupted",
        tool_call_ledger: ledger,
      });
      expect(after.interactions).toStrictEqual(f.before.interactions);
      expect(writer).not.toHaveBeenCalled();
    }
  },
);

it("Codex 作成カードを ACK で再提示し、その回答の許可で同じ呼び出しを一度だけ作成する", async () => {
  const live = await openRunFixture({ responseSource: "approval" });
  const writer = vi.spyOn(live.native, "agentCodexCreate");
  const response = await sendFixtureResponse(live, [createTool]);
  expect(response.agentAuthorityCapabilities?.[createTool.id]).toBeUndefined();
  const original = live.invoke(AGENT_APPROVAL_BEGIN_COMMAND, createCall);
  const interactionId = await readFixtureApproval(live, createCall);
  const f = await interruptFixture(live);
  await expect(raceDeadline(original, 5_000)).resolves.toEqual({
    ok: true,
    value: { kind: "aborted" },
  });
  await expect(f.invoke(resume, f.request)).resolves.toMatchObject({
    ok: true,
    value: {
      status: "claimed",
      bundle: {
        batch: {
          turns: [{ executionId, toolUses: [createTool], results: [] }],
        },
      },
    },
  });
  const { approvalResume } = f;
  if (!approvalResume) throw new Error("承認の再提示が配線されていません");
  expect(approvalResume).not.toHaveBeenCalled();
  await expect(acknowledgeFixtureResume(f, f.request)).resolves.toEqual(
    recorded,
  );
  expect(approvalResume).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      interaction: expect.objectContaining({ interactionId, ...createCall }),
      ledgerEntry: expect.objectContaining({
        ...createCall,
        name: createTool.name,
      }),
    }),
  );
  expect(f.waits.get(interactionId)).toMatchObject(createCall);
  const grant = await approveFixtureWrite(f, createCall);
  expect((await f.snapshot()).interactions).toMatchObject([
    {
      interaction_id: interactionId,
      tool_call_id: createTool.id,
      status: "resolved",
      resolution: "approved",
    },
  ]);
  const { id, write } = await reserveFixtureCodexWriter(f);
  expect(grant).toMatchObject({
    executionId,
    expectedEntityId: id,
    chatMessageId: f.turn.assistantMessageId,
  });
  await expect(
    write({ ...grant, capability: "not-issued" }),
  ).resolves.toMatchObject({ ok: false });
  expect(writer).not.toHaveBeenCalled();
  await expect(write(grant)).resolves.toMatchObject({
    ok: true,
    value: { entityId: id, version: 1 },
  });
  await expect(write(grant)).resolves.toMatchObject({ ok: false });
  expect(writer).toHaveBeenCalledOnce();
  expect(JSON.parse((await f.snapshot()).run.tool_call_ledger)).toMatchObject([
    {
      ...createCall,
      name: createTool.name,
      capabilityState: "consumed",
      executionState: "committed",
    },
  ]);
});

it.each([
  ["作成", "成功受領保存"],
  ["作成", "結果未着"],
  ["作成", "作成行だけに非公開 ID の露出"],
  ["更新", "成功受領保存"],
  ["更新", "結果未着"],
  ["更新", "更新行だけに非公開 ID の露出"],
  ["更新", "基本が非公開で段階が公開"],
])(
  "Codex %sを確定し、結果未着または別カード待ちで中断する（%s）",
  async (operation, which) => {
    const update = operation === "更新";
    const tool = update ? updateTool : createTool;
    const call = update ? updateCall : createCall;
    const saved = which !== "結果未着";
    const invalidExposure = which.endsWith("非公開 ID の露出");
    const sceneId = which === "基本が非公開で段階が公開" ? "anchor" : null;
    const live = await openRunFixture({ responseSource: "approval", sceneId });
    const { projectId, expectedWorkspacePath } = live.scope;
    if (update)
      await fixtureSql(live.file, {
        sql: "INSERT INTO codex_entries (id, project_id, version) VALUES (?, ?, 1)",
        params: [updateTool.input.id, projectId],
      });
    await sendFixtureResponse(live, [tool, saved ? writeTool : readTool]);
    const send = vi
      .spyOn(live.native, "sendAgentMessage")
      .mockRejectedValue(new Error("再開判定では送信しない"));
    const grant = await approveFixtureWrite(live, call);
    const { id, write } = await reserveFixtureCodexWriter(live, update);
    const checkpoint = async () =>
      JSON.parse(
        (await live.snapshot()).run.checkpoint!,
      ) as AgentRunCheckpointV1;
    const writer = vi.spyOn(
      live.native,
      update ? "agentCodexUpdate" : "agentCodexCreate",
    );
    const { name, type } = createTool.input;
    const version = update ? 2 : 1;
    expect(await write(grant)).toMatchObject({
      ok: true,
      value: { entityId: id, version },
    });
    const rows = await fixtureSql<{ summary: string; version: number }[]>(
      live.file,
      {
        sql: update
          ? "SELECT summary, version FROM codex_entries WHERE project_id = ? AND id = ?"
          : "SELECT name, version FROM codex_entries WHERE project_id = ? AND id = ?",
        params: [projectId, id],
        mode: "get",
      },
    );
    if (update) {
      expect(rows).toMatchObject([{ version: 2 }]);
      expect(summaryPlain(rows[0].summary)).toBe("S");
    } else {
      expect(rows).toEqual([{ name, version: 1 }]);
    }
    expect(
      JSON.parse((await live.snapshot()).run.tool_call_ledger),
    ).toContainEqual(
      expect.objectContaining({
        ...call,
        capabilityState: "consumed",
        executionState: "committed",
      }),
    );
    if (invalidExposure)
      await fixtureSql(live.file, {
        sql: "UPDATE codex_entries SET context_mode = 'hidden' WHERE project_id = ? AND id = ?",
        params: [projectId, id],
      });
    if (saved)
      await expect(
        live.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
          projectId,
          expectedWorkspacePath,
          operationId: live.turn.operationId,
          cut: {
            kind: "tool_result",
            toolUseId: tool.id,
            content: JSON.stringify(update ? { id } : { id, name, type }),
            summary: update
              ? `Updated codex entry ${id}`
              : `Created codex entry '${name}' (${type})`,
            isError: false,
            tokensUsed: 7,
            exposure: invalidExposure
              ? [
                  {
                    entryId: id,
                    entryVersion: version,
                    appliedPhases: [],
                    released: false,
                  },
                ]
              : [],
          },
        }),
      ).resolves.toEqual(invalidExposure ? unrecordedAck : recorded);
    const pending = saved
      ? live.invoke(AGENT_APPROVAL_BEGIN_COMMAND, writeCall)
      : undefined;
    if (pending) await readFixtureApproval(live);
    // 作成・更新の結果に非空の露出が付いた切れ目は保存されず、再開できない側に倒れる
    // （checkpoint_write_failed）。保存前の拒否なので、容量の余裕に左右されない。
    const f = await interruptFixture(
      live,
      invalidExposure ? "checkpoint_write_failed" : undefined,
    );
    if (pending)
      await expect(raceDeadline(pending, 5_000)).resolves.toMatchObject({
        ok: true,
        value: { kind: "aborted" },
      });
    if (invalidExposure) {
      await expect(f.invoke(interruptedStatus, f.scope)).resolves.toMatchObject(
        {
          ok: true,
          value: { resumable: false },
        },
      );
      await expectNoClaim(f);
      expect(writer).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
      return;
    }
    if (sceneId) {
      await fixtureSql(
        f.file,
        {
          sql: "UPDATE projects SET phase_resolution_mode = 'reading' WHERE id = ?",
          params: [projectId],
        },
        {
          sql: "INSERT INTO tree_nodes (id, project_id, node_type, title) VALUES (?, ?, 'scene', '場面')",
          params: [sceneId, projectId],
        },
        {
          sql: "INSERT INTO codex_entry_phases (id, entry_id, anchor_node_id, label, context_mode_override, version) VALUES ('public', ?, ?, '段階', 'always', 1)",
          params: [id, sceneId],
        },
        {
          sql: "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = ?",
          params: [id],
        },
      );
      await expect(f.invoke(interruptedStatus, f.scope)).resolves.toMatchObject(
        { value: { phase: "not_resumable", reason: { kind: "interrupt" } } },
      );
      await expectNoClaim(f, f.request, true);
      await expect(f.invoke(interruptedStatus, f.scope)).resolves.toMatchObject(
        {
          value: {
            phase: "not_resumable",
            reason: { kind: "not_resumable", code: "hidden_source_read" },
          },
        },
      );
      expect(
        await fixtureSql(f.file, {
          sql: "SELECT content, metadata FROM chat_messages WHERE id = ?",
          params: [live.turn.assistantMessageId],
          mode: "get",
        }),
      ).toEqual([{ content: "", metadata: null }]);
      expect((await checkpoint()).conversation[0].results).toMatchObject([
        { toolUseId: tool.id, content: JSON.stringify({ id }), isError: false },
      ]);
      expect(writer).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
      return;
    }
    const fixed = {
      toolUseId: tool.id,
      content: fixedTexts.alreadyExecuted,
      summary: fixedTexts.alreadyExecuted,
      isError: false,
      tokensUsed: 0,
    };
    await expect(f.invoke(interruptedStatus, f.scope)).resolves.toMatchObject({
      ok: true,
      value: { resumable: true, waitingFor: saved ? "approval" : null },
    });
    await expect(f.invoke(resume, f.request)).resolves.toMatchObject({
      ok: true,
      value: {
        status: "claimed",
        bundle: { batch: { turns: [{ results: [fixed] }] } },
      },
    });
    const claimed = await f.snapshot();
    await expect(f.invoke(resume, f.request)).resolves.toEqual(notResumable);
    await expect(
      acknowledgeFixtureResume(f, { ...f.request, operationId: "wrong" }),
    ).resolves.toEqual(unrecordedAck);
    expect(await f.snapshot()).toEqual(claimed);
    await expect(acknowledgeFixtureResume(f, f.request)).resolves.toEqual(
      recorded,
    );
    expect((await checkpoint()).conversation[0].results).toStrictEqual([
      saved ? { ...fixed, exposure: [] } : fixed,
    ]);
    // ACK で保存した checkpoint の digest：正規の受領から引き継いだ固定行がある時だけ、
    // checkpoint・run・採用した call 群を結んだ digest になる。結果未着は通常の digest。
    const plainDigest = sha256Hex(canonicalJson(await checkpoint()));
    expect((await f.snapshot()).run.checkpoint_digest).toBe(
      saved
        ? bindAdoptedCreateDigest(plainDigest, f.runId, [tool.id])
        : plainDigest,
    );
    await expect(
      f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
        projectId,
        expectedWorkspacePath,
        operationId: f.request.operationId,
        cut: {
          kind: "injection",
          items: [],
          unrecorded: false,
          generation: f.request.expectedVersion + 1,
        },
      }),
    ).resolves.toEqual(recorded);
    await expect(
      f.recorder.interruptSender(f.sender.id, "renderer_lost"),
    ).resolves.toEqual([]);
    const retry = {
      ...f.resumeRequest((await f.snapshot()).run.version),
      fixedTexts: AGENT_RUN_FIXED_TEXT_LOCALES.en,
      operationId: "retry",
      requestId: "retry",
    };
    if (saved) {
      await expect(f.invoke(resume, retry)).resolves.toMatchObject({
        ok: true,
        value: {
          status: "claimed",
          bundle: {
            batch: {
              turns: [
                {
                  results: [
                    {
                      ...fixed,
                      content: retry.fixedTexts.alreadyExecuted,
                      summary: retry.fixedTexts.alreadyExecuted,
                    },
                  ],
                },
              ],
            },
          },
        },
      });
    } else {
      await expect(f.readCandidate(retry)).resolves.toMatchObject({
        kind: "stop",
        reason: "records_incomplete",
      });
      await expect(f.invoke(resume, retry)).resolves.toEqual(notResumable);
    }
    expect(writer).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  },
);

it("承認待ちの claim を ACK 前に再送しても書き込まず not_resumable を返す", async () => {
  const f = await openFixture({ pending: true });
  const claim = vi.spyOn(f.native, "agentRunClaim");
  await expect(f.invoke(resume, f.request)).resolves.toMatchObject({
    ok: true,
    value: { status: "claimed" },
  });
  const claimed = await f.snapshot();
  expect(claimed.run.status).toBe("waiting_approval");
  await expect(f.invoke(resume, f.request)).resolves.toEqual(notResumable);
  expect(claim).toHaveBeenCalledOnce();
  expect(await f.snapshot()).toEqual(claimed);
});

function acknowledgeFixtureResume(
  f: RunFixture,
  { operationId, projectId, expectedWorkspacePath }: Request,
) {
  return f.invoke(AGENT_RUN_NOTIFY_COMMAND, {
    operationId,
    projectId,
    expectedWorkspacePath,
    event: "resume_ack",
  });
}

async function openClaimedApprovalFixture() {
  const f = await openFixture({ pending: true });
  const { approvalResume } = f;
  if (!approvalResume) throw new Error("段 8 が配線されていません");
  await expect(f.invoke(resume, f.request)).resolves.toMatchObject({
    ok: true,
    value: { status: "claimed", runId: f.runId },
  });
  const claimed = await f.snapshot();
  expect(claimed.run).toMatchObject({
    status: "waiting_approval",
    checkpoint: f.before.run.checkpoint,
    checkpoint_step: f.before.run.checkpoint_step,
  });
  expect(claimed.interactions).toMatchObject([
    {
      interaction_id: "approval",
      status: "pending",
      version: expect.any(Number),
    },
  ]);
  expect(claimed.interactions).toEqual(f.before.interactions);
  return {
    f,
    approvalResume,
    claimed,
    ack: () => acknowledgeFixtureResume(f, f.request),
  };
}

async function expectInterruptedApproval(
  f: Fixture,
  claimed: Awaited<ReturnType<Fixture["snapshot"]>>,
) {
  const interrupted = await f.snapshot();
  expect(interrupted.run).toMatchObject({
    status: "interrupted",
    checkpoint: claimed.run.checkpoint,
    checkpoint_step: claimed.run.checkpoint_step,
  });
  expect(JSON.parse(interrupted.run.checkpoint!).injection).not.toHaveProperty(
    "awaiting",
  );
  expect(interrupted.interactions).toEqual(claimed.interactions);
  expect(f.waits.get("approval")).toBeUndefined();
  return interrupted;
}

async function retryFixtureApproval(f: Fixture, expectedVersion: number) {
  const request = {
    ...f.request,
    expectedVersion,
    operationId: "second-resume",
    requestId: "second-request",
  };
  await expect(f.invoke(resume, request)).resolves.toMatchObject({
    ok: true,
    value: { status: "claimed", runId: f.runId, version: expectedVersion + 1 },
  });
  await expect(acknowledgeFixtureResume(f, request)).resolves.toEqual(recorded);
  // 同じ呼び出しを予約し直せたことを確かめる。
  expect(f.waits.get("approval")).toMatchObject(writeCall);
}

it.each(["unavailable", "superseded", "例外"] as const)(
  "承認待ちの ACK で段 8 が %s なら印を残さず中断し、再送を拒んで再 claim できる",
  async (failure) => {
    const { f, approvalResume, claimed, ack } =
      await openClaimedApprovalFixture();
    const invalidate = vi.spyOn(f.recorder, "invalidateApproval");
    if (failure === "例外") {
      approvalResume.mockImplementationOnce(() => {
        throw new Error("試験用の段 8 の失敗");
      });
    } else {
      approvalResume.mockResolvedValueOnce({ kind: failure });
    }

    await expect(ack()).resolves.toEqual(unrecordedAck);
    const interrupted = await expectInterruptedApproval(f, claimed);
    await expect(ack()).resolves.toEqual(unrecordedAck);
    expect(approvalResume).toHaveBeenCalledOnce();
    expect(await f.snapshot()).toEqual(interrupted);

    await retryFixtureApproval(f, interrupted.run.version);
    expect(approvalResume).toHaveBeenCalledTimes(2);
    expect(invalidate).not.toHaveBeenCalled();
    expect((await f.snapshot()).interactions).toEqual(claimed.interactions);
  },
);

it("ACK の返事の期限後に段 8 が opened を返すと待ちを閉じて再 claim できる", async () => {
  const { f, approvalResume, claimed, ack } =
    await openClaimedApprovalFixture();
  const openApproval = approvalResume.getMockImplementation()!;
  const now = vi.spyOn(performance, "now");
  let openedWait = false;
  approvalResume.mockImplementationOnce(async (input) => {
    const result = await openApproval(input);
    openedWait =
      result.kind === "opened" && f.waits.get("approval") !== undefined;
    now.mockReturnValue(performance.now() + AGENT_RUN_RESUME_ACK_REPLY_MS + 1);
    return result;
  });
  try {
    await expect(ack()).resolves.toEqual(unrecordedAck);
  } finally {
    now.mockRestore();
  }
  expect(openedWait).toBe(true);
  const interrupted = await expectInterruptedApproval(f, claimed);
  expect(
    f.approvalRuns.closedState({
      senderId: f.sender.id,
      projectId: f.scope.projectId,
      interactionId: "approval",
    }),
  ).toBe("suspended");

  await retryFixtureApproval(f, interrupted.run.version);
  expect(approvalResume).toHaveBeenCalledTimes(2);
});

it("承認待ちの ACK が同時に届いても保存後に再送されても段 8 と保存は一度だけ", async () => {
  const { f, approvalResume, claimed, ack } =
    await openClaimedApprovalFixture();
  const write = vi.spyOn(f.native, "agentRunWriteCheckpoint");
  await expect(Promise.all([ack(), ack()])).resolves.toEqual([
    recorded,
    recorded,
  ]);
  expect(approvalResume).toHaveBeenCalledOnce();
  const after = await f.snapshot();
  expect(after.run.checkpoint_step).toBe(claimed.run.checkpoint_step + 1);
  expect(JSON.parse(after.run.checkpoint!).injection).toMatchObject({
    awaiting: claimed.run.version,
  });

  await expect(ack()).resolves.toEqual(recorded);
  expect(approvalResume).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledOnce();
  expect(await f.snapshot()).toEqual(after);
});

it("承認待ちと旧式の許可が同じ batch にある時は出し直したカードだけで書ける", async () => {
  const live = await openRunFixture({
    responseSource: "approval",
    aiOwnedTitle: true,
  });
  const { projectId } = live.scope;
  const [scene] = await fixtureSql<{ id: string }[]>(live.file, {
    sql: "SELECT id FROM tree_nodes WHERE project_id = ? AND node_type = 'scene' ORDER BY id LIMIT 1",
    params: [projectId],
    mode: "get",
  });
  if (!scene) throw new Error("本文を提案するシーンがありません");
  // 本文提案は承認の旗を開いていても旧式の許可が発行される書き込み。
  const legacyTool = {
    id: "legacy-write",
    name: "propose_scene_body",
    input: { sceneId: scene.id, text: "試験本文", mode: "append" },
  };
  const legacyCall = { executionId, toolCallId: legacyTool.id };
  const tools = [legacyTool, writeTool];
  const response = await sendFixtureResponse(live, tools);
  const oldGrant = requireLegacyGrant(response, legacyTool.id);
  expect(response.agentAuthorityCapabilities?.[writeTool.id]).toBeUndefined();

  const original = live.invoke(AGENT_APPROVAL_BEGIN_COMMAND, writeCall);
  const interactionId = await readFixtureApproval(live);
  const f = await interruptFixture(live);
  await expect(raceDeadline(original, 5_000)).resolves.toEqual({
    ok: true,
    value: { kind: "aborted" },
  });
  const oldRow = expect.objectContaining({
    ...legacyCall,
    capabilityState: "issued",
    executionState: "pending",
    mainOwnedProvenanceId: oldGrant.mainOwnedProvenanceId,
  });
  expect(JSON.parse(f.before.run.tool_call_ledger)).toContainEqual(oldRow);
  expect(f.before.interactions).toMatchObject([
    {
      interaction_id: interactionId,
      tool_call_id: writeTool.id,
      status: "pending",
    },
  ]);
  await expect(f.invoke(resume, f.request)).resolves.toMatchObject({
    ok: true,
    value: {
      status: "claimed",
      runId: f.runId,
      bundle: {
        batch: {
          phase: "batch",
          turns: [
            {
              executionId,
              toolUses: tools,
              results: [{ ...unexecuted, toolUseId: legacyTool.id }],
            },
          ],
        },
      },
    },
  });
  await expect(acknowledgeFixtureResume(f, f.request)).resolves.toEqual(
    recorded,
  );
  expect(f.waits.get(interactionId)).toMatchObject(writeCall);
  await expect(
    f.invoke(AGENT_APPROVAL_BEGIN_COMMAND, legacyCall),
  ).resolves.toEqual({
    ok: true,
    value: { kind: "refused", reason: "unavailable" },
  });

  const legacyWriter = vi.spyOn(f.native, "agentProposeSceneBody");
  const writer = vi.spyOn(f.native, "agentForeshadowUpdate");
  const foreshadow = await readFixtureForeshadow(f);
  const beforeWrite = await f.snapshot();
  const requestId = agentAuthorityRequestId({
    ...legacyCall,
    projectId,
    toolName: legacyTool.name,
  });
  await expect(
    f.route("agent_propose_scene_body", {
      payload: {
        ...legacyCall,
        projectId,
        requestId,
        eventUid: `${requestId}:event`,
        sessionId: "writer-session",
        origin: "ai-apply",
        sceneId: legacyTool.input.sceneId,
        proposedContent: legacyTool.input.text,
        mode: legacyTool.input.mode,
        sourceSurface: "in-app-agent",
        chatMessageId: oldGrant.chatMessageId,
        mainOwnedProvenanceId: oldGrant.mainOwnedProvenanceId,
        agentAuthorityCapability: oldGrant.capability,
      },
    }),
  ).resolves.toEqual({ ok: false, error: "AGENT_LEDGER_RUN_UNAVAILABLE" });
  expect(legacyWriter).not.toHaveBeenCalled();
  expect(await f.snapshot()).toEqual(beforeWrite);

  const grant = await approveFixtureWrite(f);
  await expect(writeFixtureForeshadow(f, grant)).resolves.toMatchObject({
    ok: true,
  });
  await expect(writeFixtureForeshadow(f, grant)).resolves.toEqual({
    ok: false,
    error: "AGENT_LEDGER_RUN_UNAVAILABLE",
  });
  expect(writer).toHaveBeenCalledOnce();
  expect(await readFixtureForeshadow(f)).toEqual({
    title: writeTool.input.title,
    version: foreshadow.version + 1,
  });
  expect(JSON.parse((await f.snapshot()).run.tool_call_ledger)).toContainEqual(
    oldRow,
  );
});

it("承認待ちの回を再開し、カード待ちで再中断してもう一度再開すると、回答後に一度だけ書ける", async () => {
  const live = await openRunFixture({
    responseSource: "approval",
    aiOwnedTitle: true,
  });
  await sendFixtureResponse(live, [writeTool]);
  const original = live.invoke(AGENT_APPROVAL_BEGIN_COMMAND, writeCall);
  const interactionId = await readFixtureApproval(live);
  const f = await interruptFixture(live);
  const { approvalResume } = f;
  if (!approvalResume) throw new Error("段 8 が配線されていません");
  await expect(raceDeadline(original, 5_000)).resolves.toEqual({
    ok: true,
    value: { kind: "aborted" },
  });
  const writer = vi.spyOn(f.native, "agentForeshadowUpdate");
  const foreshadow = await readFixtureForeshadow(f);
  const { runId, expectedVersion, operationId } = f.request;
  const { projectId, expectedWorkspacePath } = f.scope;
  await expect(f.route(interruptedStatus, f.scope)).resolves.toMatchObject({
    ok: true,
    value: {
      status: "found",
      version: expectedVersion,
      waitingFor: "approval",
    },
  });
  await expect(f.route(resume, f.request)).resolves.toMatchObject({
    ok: true,
    value: { status: "claimed", runId, version: expectedVersion + 1 },
  });
  await expect(acknowledgeFixtureResume(f, f.request)).resolves.toEqual(
    recorded,
  );
  const firstWait = f.waits.get(interactionId);
  if (!firstWait) throw new Error("1 回目に承認の待ちが開いていません");
  const firstBegin = f.invoke(AGENT_APPROVAL_BEGIN_COMMAND, writeCall);
  await expect(readFixtureApproval(f)).resolves.toBe(interactionId);
  await expect(
    f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
      operationId,
      projectId,
      expectedWorkspacePath,
      cut: {
        kind: "injection",
        items: [],
        unrecorded: false,
        generation: expectedVersion + 1,
      },
    }),
  ).resolves.toEqual(recorded);
  await expect(
    f.recorder.interruptSender(f.sender.id, "renderer_lost"),
  ).resolves.toEqual([]);
  await expect(raceDeadline(firstBegin, 5_000)).resolves.toEqual({
    ok: true,
    value: { kind: "aborted" },
  });
  expect(f.waits.get(interactionId)).toBeUndefined();
  const interrupted = await f.snapshot();
  expect(interrupted.run.status).toBe("interrupted");
  expect(interrupted.interactions).toMatchObject([
    { interaction_id: interactionId, status: "pending", resolution: null },
  ]);
  const answer = { projectId, interactionId, decision: "approved" } as const;
  await expect(
    f.invoke(AGENT_APPROVAL_ANSWER_COMMAND, answer),
  ).resolves.toEqual({
    ok: true,
    value: "unknown",
  });

  const secondRequest = {
    ...f.request,
    expectedVersion: interrupted.run.version,
    operationId: "second-resume",
    requestId: "second-request",
  };
  await expect(f.invoke(resume, secondRequest)).resolves.toMatchObject({
    ok: true,
    value: { status: "claimed", runId, version: interrupted.run.version + 1 },
  });
  await expect(acknowledgeFixtureResume(f, secondRequest)).resolves.toEqual(
    recorded,
  );
  expect(f.waits.get(interactionId)).toMatchObject(writeCall);
  expect(approvalResume).toHaveBeenCalledTimes(2);
  await expect(approvalResume.mock.results[1]?.value).resolves.toMatchObject({
    kind: "opened",
  });
  // 回答 IPC は同じ ID を使うため、開き直し後は旧世代の待ちに直接回答する。
  expect(firstWait.resolve({ ...answer, senderId: f.sender.id })).toBe(
    "unknown",
  );
  expect(writer).not.toHaveBeenCalled();
  expect(await readFixtureForeshadow(f)).toEqual(foreshadow);

  const grant = await approveFixtureWrite(f);
  await expect(writeFixtureForeshadow(f, grant)).resolves.toMatchObject({
    ok: true,
  });
  await expect(writeFixtureForeshadow(f, grant)).resolves.toEqual({
    ok: false,
    error: "AGENT_LEDGER_RUN_UNAVAILABLE",
  });
  expect(writer).toHaveBeenCalledOnce();
  expect(await readFixtureForeshadow(f)).toEqual({
    title: writeTool.input.title,
    version: foreshadow.version + 1,
  });
  expect((await f.snapshot()).interactions).toMatchObject([
    {
      interaction_id: interactionId,
      status: "resolved",
      resolution: "approved",
    },
  ]);
});

it("製品の記録器は承認待ちを再開して実行した後も DB の resumable を 1 に保つ", async () => {
  const live = await openRunFixture({
    responseSource: "approval",
    aiOwnedTitle: true,
  });
  await sendFixtureResponse(live, [writeTool]);
  const original = live.invoke(AGENT_APPROVAL_BEGIN_COMMAND, writeCall);
  await readFixtureApproval(live);
  const f = await interruptFixture(live);
  await expect(raceDeadline(original, 5_000)).resolves.toEqual({
    ok: true,
    value: { kind: "aborted" },
  });
  await expect(f.route(resume, f.request)).resolves.toMatchObject({
    ok: true,
    value: { status: "claimed", runId: f.runId },
  });
  await expect(acknowledgeFixtureResume(f, f.request)).resolves.toEqual(
    recorded,
  );
  const grant = await approveFixtureWrite(f);
  await expect(writeFixtureForeshadow(f, grant)).resolves.toMatchObject({
    ok: true,
  });
  expect(await readWriteLedger(f)).toMatchObject({
    executionState: "committed",
  });
  expect((await f.snapshot()).run).toMatchObject({ resumable: 1 });
});

it.each([true, false])(
  "却下した回は、固定の結果で再開できる（結果の記録: %s）",
  async (recordRejectedResult) => {
    const f = await openFixture({
      exchangeDecision: "rejected",
      recordRejectedResult,
    });
    expect(f.approvalOutcome).toEqual({ kind: "rejected" });
    expect(f.before.interactions).toMatchObject([
      {
        interaction_id: "approval",
        kind: "approval",
        status: "resolved",
        resolution: "rejected",
      },
    ]);
    const ledger = JSON.parse(
      f.before.run.tool_call_ledger,
    ) as AgentRunLedgerEntry[];
    expect(
      ledger.find(
        (row) =>
          row.executionId === executionId && row.toolCallId === writeTool.id,
      ),
    ).toMatchObject({
      capabilityState: "awaiting_approval",
      executionState: "failed",
      mainOwnedProvenanceId: "",
    });
    const { checkpoint } = JSON.parse(
      await f.native.agentRunReadResumeState({ runId: f.request.runId }),
    ) as { checkpoint: AgentRunCheckpointV1 };
    const fixedRejected = {
      toolUseId: writeTool.id,
      content: `Error: ${fixedTexts.rejected}`,
      summary: fixedTexts.rejected,
      isError: true,
      tokensUsed: 0,
    };
    expect(checkpoint.conversation[0]?.results).toEqual(
      recordRejectedResult ? [fixedRejected] : [],
    );
    const batch = {
      phase: "batch",
      turns: [{ executionId, results: [fixedRejected] }],
    };
    await expect(f.readCandidate(f.request)).resolves.toMatchObject({
      kind: "candidate",
      batch,
    });
    await expect(f.invoke(resume, f.request)).resolves.toMatchObject({
      ok: true,
      value: {
        status: "claimed",
        runId: f.request.runId,
        version: f.request.expectedVersion + 1,
        bundle: { batch },
      },
    });
  },
);

it("2 隠れた項目を検出して印を付け、版・状態・claim 記録を変えない", async () => {
  const f = await openFixture({ exposeEntry: true });
  await fixtureSql(f.file, {
    sql: "UPDATE codex_entries SET context_mode = 'hidden', version = version + 1 WHERE id = ?",
    params: [entryId],
  });
  await expect(f.readCandidate(f.request)).resolves.toMatchObject({
    kind: "stop",
    reason: "blocked_hidden",
    markHidden: true,
  });
  await expectNoClaim(f, f.request, true);
});

it("claim 後に隠れた項目は running で印を付け、adopt せず中断に戻す", async () => {
  const f = await openFixture({ exposeEntry: true });
  const {
    runId,
    expectedVersion,
    projectId,
    operationId,
    expectedWorkspacePath,
  } = f.request;
  const claimNative = f.native.agentRunClaim.bind(f.native);
  const claim = vi
    .spyOn(f.native, "agentRunClaim")
    .mockImplementationOnce(async (input) => {
      const result = await claimNative(input);
      expect((await f.snapshot()).run).toMatchObject({
        status: "running",
        version: expectedVersion + 1,
        resumable: 1,
      });
      await fixtureSql(f.file, {
        sql: "UPDATE codex_entries SET context_mode = 'hidden', version = version + 1 WHERE id = ?",
        params: [entryId],
      });
      return result;
    });
  const mark = vi.spyOn(f.native, "agentRunMarkNotResumable");
  await expect(f.invoke(resume, f.request)).resolves.toEqual(notResumable);
  expect(claim).toHaveBeenCalledTimes(1);
  expect(mark).toHaveBeenCalledExactlyOnceWith({
    runId,
    expectedStatus: "running",
    reason: "hidden_source_read",
  });
  const after = await f.snapshot();
  expect(after.run).toMatchObject({
    status: "interrupted",
    version: expectedVersion + 2,
    resumable: 0,
    not_resumable_reason: "hidden_source_read",
    checkpoint_step: f.before.run.checkpoint_step,
    tool_call_ledger: f.before.run.tool_call_ledger,
  });
  expect(after.claims).toHaveLength(1);
  expect(after.interactions).toEqual(f.before.interactions);
  await expect(
    f.invoke(AGENT_RUN_NOTIFY_COMMAND, {
      event: "resume_ack",
      projectId,
      operationId,
      expectedWorkspacePath,
    }),
  ).resolves.toEqual({ ok: true, value: { status: "unrecorded" } });
});

it("2 保存済みの返答を検出し、claim の前に止まる", async () => {
  const f = await openFixture();
  await fixtureSql(f.file, {
    sql: "INSERT INTO chat_messages (id, session_id, role, content) VALUES (?, ?, 'assistant', ?)",
    params: [f.turn.assistantMessageId, f.turn.chatSessionId, "保存済みの返答"],
  });
  await expect(f.readCandidate(f.request)).resolves.toMatchObject({
    kind: "stop",
    reason: "assistant_persisted",
  });
  await expectNoClaim(f);
});

it("2 注入の記録が欠けた候補を検出し、claim の前に止まる", async () => {
  const f = await openFixture({ unrecorded: true });
  expect(JSON.parse(f.before.run.checkpoint!).injection).toStrictEqual({
    items: [],
    unrecorded: true,
  });
  await expect(f.readCandidate(f.request)).resolves.toMatchObject({
    kind: "stop",
    reason: "injection_unrecorded",
  });
  await expectNoClaim(f);
});

it("4 正常な claim の前後で候補の比較欄が一致する", async () => {
  const f = await openFixture();
  const before = await f.readCandidate(f.request);
  const claimNative = f.native.agentRunClaim.bind(f.native);
  let after: Awaited<ReturnType<typeof f.readCandidate>> | undefined;
  const claim = vi
    .spyOn(f.native, "agentRunClaim")
    .mockImplementation(async (input) => {
      const result = await claimNative(input);
      after = await f.readCandidate(f.request);
      return result;
    });
  await expect(f.invoke(resume, f.request)).resolves.toMatchObject({
    ok: true,
    value: { status: "claimed" },
  });
  expect(claim).toHaveBeenCalledExactlyOnceWith({
    runId: f.request.runId,
    expectedVersion: f.request.expectedVersion,
    requestId: f.request.requestId,
    gate: { kind: "allowed" },
  });
  expect(before.kind).toBe("candidate");
  expect(after).toEqual(before);
  if (before.kind !== "candidate" || after?.kind !== "candidate")
    throw new Error("claim の前後で候補を読めません");
  expect(isSameBatchCandidate(before, after)).toBe(true);
});

it("台帳付きの claim 前に AI 方針が拒むと再開ブロックの印だけを保存する", async () => {
  const f = await openFixture();
  expect(f.before.interactions).toMatchObject([
    { interaction_id: "approval", status: "resolved", resolution: "approved" },
  ]);
  await setFixtureChatPolicy(f, false);

  await expect(f.route(resume, f.request)).resolves.toEqual({
    ok: true,
    value: { status: "blocked", reason: "ai_policy" },
  });
  expect(await f.snapshot()).toEqual({
    ...f.before,
    run: {
      ...f.before.run,
      resume_block_detail: "ai_policy",
      resume_blocked_at: expect.any(String),
    },
  });
});

it("台帳付きの claim 後に AI 方針が拒むと中断に戻り、許可後に同じ候補を読める", async () => {
  const f = await openFixture();
  const { expectedVersion, requestId } = f.request;
  const before = await f.readCandidate(f.request);
  expect(before.kind).toBe("candidate");

  // 2 回目の門の読みで、Native が claim を保存した後に方針を変える。
  const readLicense = f.native.getLicenseState.bind(f.native);
  const license = vi
    .spyOn(f.native, "getLicenseState")
    .mockImplementationOnce(readLicense)
    .mockImplementationOnce(async () => {
      expect((await f.snapshot()).run).toMatchObject({
        status: "running",
        version: expectedVersion + 1,
        execution_owner: f.before.run.execution_owner,
      });
      await setFixtureChatPolicy(f, false);
      return readLicense();
    });
  await expect(f.route(resume, f.request)).resolves.toEqual({
    ok: true,
    value: { status: "blocked", reason: "ai_policy" },
  });
  expect(license).toHaveBeenCalledTimes(2);
  license.mockRestore();

  const after = await f.snapshot();
  expect(after.run).toMatchObject({
    status: "interrupted",
    version: expectedVersion + 2,
    execution_owner: f.before.run.execution_owner,
    interrupt_reason: "renderer_lost",
    resumable: 1,
    resume_block_detail: null,
    resume_blocked_at: null,
    checkpoint: f.before.run.checkpoint,
    checkpoint_step: f.before.run.checkpoint_step,
    checkpoint_digest: f.before.run.checkpoint_digest,
    tool_call_ledger: f.before.run.tool_call_ledger,
  });
  expect(after.interactions).toEqual(f.before.interactions);
  expect(after.claims).toMatchObject([{ request_id: requestId }]);

  await setFixtureChatPolicy(f, true);
  await expect(
    f.readCandidate({ ...f.request, expectedVersion: after.run.version }),
  ).resolves.toEqual(before);
});

it.each([
  { route: "台帳付き", withLedger: true },
  { route: "台帳が空", withLedger: false },
])(
  "$route の Run は claim 後の門の読みで回収しても中断しない",
  async ({ withLedger }) => {
    const f = await openFixture({ withLedger });
    // DB に保存された中断 Run から再開し、元の開始操作による回収除外を避ける。
    f.recorder.forgetAll();
    const readLicense = f.native.getLicenseState.bind(f.native);
    const license = vi
      .spyOn(f.native, "getLicenseState")
      .mockImplementationOnce(readLicense)
      .mockImplementationOnce(async () => {
        expect((await f.snapshot()).run.status).toBe("running");
        await expect(
          f.recorder.recoverWorkspace({ minActivityAgeSecs: 0 }),
        ).resolves.toMatchObject({ kind: "done" });
        return readLicense();
      });

    await expect(f.invoke(resume, f.request)).resolves.toMatchObject({
      ok: true,
      value: { status: "claimed", version: f.request.expectedVersion + 1 },
    });
    expect(license).toHaveBeenCalledTimes(2);
    expect((await f.snapshot()).run).toMatchObject({
      status: "running",
      version: f.request.expectedVersion + 1,
    });
  },
);

it("5 claim 後に有効な候補の台帳が変わったら、adopt せず中断に戻す", async () => {
  const f = await openFixture();
  const before = await f.readCandidate(f.request);
  const claimNative = f.native.agentRunClaim.bind(f.native);
  const {
    runId,
    expectedVersion,
    projectId,
    operationId,
    expectedWorkspacePath,
  } = f.request;
  const claim = vi
    .spyOn(f.native, "agentRunClaim")
    .mockImplementation(async (input) => {
      const result = await claimNative(input);
      await f.native.agentRunUpdateToolCall({
        runId,
        executionId,
        toolCallId: readTool.id,
        mainOwnedProvenanceId: "changed-after-claim",
      });
      return result;
    });
  await expect(f.invoke(resume, f.request)).resolves.toEqual({
    ok: true,
    value: { status: "unavailable" },
  });
  expect(claim).toHaveBeenCalledTimes(1);
  expect((await f.snapshot()).run).toMatchObject({
    status: "interrupted",
    version: expectedVersion + 2,
    checkpoint_step: f.before.run.checkpoint_step,
  });
  const after = await f.readCandidate(f.request);
  if (before.kind !== "candidate" || after.kind !== "candidate")
    throw new Error("台帳の変更前後で有効な候補が必要です");
  expect(after.batch).toEqual(before.batch);
  expect(after.ledger).toContainEqual(
    expect.objectContaining({
      toolCallId: readTool.id,
      mainOwnedProvenanceId: "changed-after-claim",
    }),
  );
  expect(isSameBatchCandidate(before, after)).toBe(false);
  await expect(
    f.invoke(AGENT_RUN_NOTIFY_COMMAND, {
      event: "resume_ack",
      projectId,
      operationId,
      expectedWorkspacePath,
    }),
  ).resolves.toEqual({ ok: true, value: { status: "unrecorded" } });
});

it("6 承認交換が発行した許可は claimed 後の製品 IPC では使えない", async () => {
  const f = await openFixture({ exchangeDecision: "approved" });
  if (f.approvalOutcome?.kind !== "approved")
    throw new Error(
      `許可を発行できません: ${JSON.stringify(f.approvalOutcome)}`,
    );
  const { grant } = f.approvalOutcome;
  const { projectId } = f.turn;
  const { id: foreshadowId, baseVersion, title } = writeTool.input;
  const requestId = agentAuthorityRequestId({
    toolName: writeTool.name,
    projectId,
    executionId,
    toolCallId: writeTool.id,
  });
  const ledger = JSON.parse(
    f.before.run.tool_call_ledger,
  ) as AgentRunLedgerEntry[];
  expect(ledger).toContainEqual(
    expect.objectContaining({
      executionId,
      toolCallId: writeTool.id,
      capabilityState: "issued",
      executionState: "pending",
      mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
    }),
  );
  await expect(f.invoke(resume, f.request)).resolves.toMatchObject({
    ok: true,
    value: {
      status: "claimed",
      bundle: { batch: { turns: [{ executionId }] } },
    },
  });
  const dbBeforeWrite = await f.snapshot();
  const write = vi.spyOn(f.native, "agentForeshadowUpdate");
  // 失効していない承認許可なら、台帳で拒まれる場合も先に方針を再読する。
  const policyRead = vi.spyOn(f.native, "dbExecute");
  await expect(
    f.route("agent_foreshadow_update", {
      payload: {
        projectId,
        requestId,
        sessionId: "writer-session",
        eventUid: `${requestId}:event`,
        origin: "ai-apply",
        originalTransactionId: null,
        undoJournalId: null,
        foreshadowId,
        baseVersion,
        title,
        executionId: grant.executionId,
        chatMessageId: grant.chatMessageId,
        mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
        toolCallId: writeTool.id,
        agentAuthorityCapability: grant.capability,
      },
    }),
  ).resolves.toEqual({ ok: false, error: "AGENT_LEDGER_RUN_UNAVAILABLE" });
  expect(policyRead).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(await f.snapshot()).toEqual(dbBeforeWrite);
  expect(
    await fixtureSql(f.file, {
      sql: "SELECT title, version FROM foreshadows WHERE project_id = ? AND id = ?",
      params: [projectId, foreshadowId],
      mode: "get",
    }),
  ).toEqual([{ title: "更新前の伏線", version: baseVersion }]);
});

it("7 ACK 前の同一要求の再送は、claim を呼ばず一切書き込まない", async () => {
  const f = await openFixture();
  await expect(f.invoke(resume, f.request)).resolves.toMatchObject({
    ok: true,
    value: { status: "claimed" },
  });
  const before = await f.snapshot();
  expect(before.claims).toHaveLength(1);
  expect(before.run.status).toBe("running");
  await expectNoClaim({ ...f, before });
});

it("8 claim した Native の持ち主が adopt 前に終了すると、回収して同じ候補を読み直せる", async () => {
  const f = await openFixture();
  const before = await f.readCandidate(f.request);
  expect(before.kind).toBe("candidate");
  await f.recording.shutdown();
  await f.shutdownNative();

  // 終了済み Backend が元のパスの保守ロックを保持するため、同じ保存を別パスへ移す。
  const workspace = path.join(f.root, "recovery-workspace");
  await rename(f.workspace, workspace);
  const file = path.join(workspace, "grimodex.db");
  const scope = { ...f.scope, expectedWorkspacePath: workspace };
  const ownerAppData = path.join(f.root, "claim-owner");
  await mkdir(ownerAppData);
  const { runId, expectedVersion, requestId } = f.request;
  const claimed = runNode(path.join(ownerAppData, "claim-result.json"), [
    "-e",
    `const { writeSync } = require("node:fs");
     const [addon, appData, workspace, claim] = process.argv.slice(1);
     (async () => {
       const native = new (require(addon).Backend)(appData);
       const { status } = JSON.parse(await native.openWorkspace(workspace));
       if (status !== "ready" && status !== "migrated") throw new Error(status);
       writeSync(1, await native.agentRunClaim(JSON.parse(claim)));
       process.exit(0);
     })().catch((error) => { console.error(error); process.exit(1); });`,
    addon,
    ownerAppData,
    workspace,
    JSON.stringify({
      runId,
      expectedVersion,
      requestId,
      gate: { kind: "allowed" },
    }),
  ]);
  expect(JSON.parse(claimed)).toEqual({
    runId,
    status: "running",
    version: expectedVersion + 1,
  });
  // 経過時間だけを進め、持ち主と claim の保存状態は Native に委ねる。
  await fixtureSql(file, {
    sql: "UPDATE agent_runs SET activity_at = datetime('now', ?) WHERE run_id = ?",
    params: [`-${AGENT_RUN_TAKEOVER_STALE_SECS + 1} seconds`, runId],
  });
  const reopened = await f.reopen(workspace);
  expect(
    JSON.parse(await reopened.native.agentRunGetRunView({ runId })),
  ).toMatchObject({
    status: "running",
    version: expectedVersion + 1,
    ownedByCaller: false,
  });
  await expect(
    reopened.invoke(interruptedStatus, scope),
  ).resolves.toMatchObject({
    ok: true,
    value: {
      status: "found",
      runId,
      runStatus: "interrupted",
      version: expectedVersion + 2,
    },
  });
  expect((await f.snapshot(file)).run).toMatchObject({
    status: "interrupted",
    version: expectedVersion + 2,
  });
  await expect(
    reopened.readCandidate({
      ...f.request,
      ...scope,
      expectedVersion: expectedVersion + 2,
    }),
  ).resolves.toEqual(before);
});
