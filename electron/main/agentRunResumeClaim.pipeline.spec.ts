import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { closeSync, openSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { AGENT_RUN_CHECKPOINT_COMMAND } from "../shared/agentRunCheckpointWire.js";
import { AGENT_RUN_NOTIFY_COMMAND } from "../shared/agentRunLifecycleWire.js";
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
import { createMainAgentApprovalExchange } from "./agentApprovalMainReads.js";
import { createAgentApprovalRuns } from "./agentApprovalRuns.js";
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
import { agentAuthorityRequestId, registerIpcRouter } from "./ipc.js";
import { createKeyStore } from "./keyStore.js";
import { createProfileEgressGate } from "./profileEgress.js";
import { getWindow } from "./windows.js";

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
const fixedTexts = {
  alreadyExecuted: "実行済み",
  executionFailed: "失敗",
  rejected: "却下",
  notExecuted: "未実行",
  staleResult: "古い結果",
};
const notResumable = { ok: true, value: { status: "not_resumable" } };
const recorded = { ok: true, value: { status: "recorded" } };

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

function fixtureSql<T = unknown>(file: string, ...statements: Statement[]): T {
  // Native と node:sqlite の DB ハンドルを別プロセスに隔離する。
  const stdout = runNode(
    path.join(path.dirname(file), "fixture-query-output.json"),
    [
      "--no-warnings",
      "-e",
      `const { DatabaseSync } = require("node:sqlite");
         const db = new DatabaseSync(process.argv[1]);
         db.exec("PRAGMA busy_timeout = 10000; PRAGMA foreign_keys = ON; BEGIN");
         const results = JSON.parse(process.argv[2]).map(({ sql, params, mode = "run" }) =>
           db.prepare(sql)[mode](...params));
         db.exec("COMMIT");
         db.close();
         process.stdout.write(JSON.stringify(results));`,
      file,
      JSON.stringify(statements),
    ],
  );
  return JSON.parse(stdout) as T;
}

async function openMain(
  native: NativeBackend,
  appData: string,
  workspace: string,
) {
  const profile = await createProfileEgressGate(native);
  const opened = await native.openWorkspace(workspace);
  expect(["ready", "migrated"]).toContain(JSON.parse(opened).status);
  profile.observeWorkspaceOpenResult?.(opened, workspace);

  const recording = createProductAgentRunRecording({
    backend: native,
    profile,
    approvalRuns: createAgentApprovalRuns({ onChanged: () => {} }),
  });
  const { legacyRunRecording } = recording;
  if (!legacyRunRecording.enabled || !legacyRunRecording.lifecycle)
    throw new Error("Run の記録器を起動できません");
  const { lifecycle } = legacyRunRecording;
  const recorder = legacyRunRecording.recorder as ReturnType<
    typeof createAgentRunRecorder
  >;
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
    legacyRunRecording,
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

async function openFixture({
  withLedger = true,
  pending = false,
  exposeEntry = false,
  unrecorded = false,
  exchangeDecision,
  recordRejectedResult = false,
}: {
  withLedger?: boolean;
  pending?: boolean;
  exposeEntry?: boolean;
  unrecorded?: boolean;
  exchangeDecision?: "approved" | "rejected";
  recordRejectedResult?: boolean;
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
  fixtureSql(file, {
    sql: "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
    params: [chatSessionId, projectId, "試験チャット"],
  });
  if (exposeEntry)
    fixtureSql(file, {
      sql: "INSERT INTO codex_entries (id, project_id, context_mode, version) VALUES (?, ?, 'always', 1)",
      params: [entryId, projectId],
    });
  if (exchangeDecision)
    fixtureSql(file, {
      sql: "INSERT INTO foreshadows (id, project_id, title, version, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0)",
      params: [
        writeTool.input.id,
        projectId,
        "更新前の伏線",
        writeTool.input.baseVersion,
      ],
    });
  async function connect(
    native: NativeBackend,
    appData: string,
    workspacePath = workspace,
  ) {
    const main = await openMain(native, appData, workspacePath);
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
    senderId: exchangeDecision ? main.sender.id : 7,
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
        activeSceneId: null,
        effectiveSceneId: null,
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
        ? [{ entryId, entryVersion: 1, appliedPhases: [], released: false }]
        : [],
      unrecorded,
    }),
  ).resolves.toBe("recorded");
  if (withLedger) {
    await expect(
      recorder.recordResponse({
        ...turn,
        executionId,
        chatMessageId: turn.assistantMessageId,
        model: turn.modelId,
        toolUses: [writeTool, readTool],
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
  if (withLedger && !exchangeDecision) {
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
        targetBasis: null,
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
  await expect(
    recorder.interruptSender(turn.senderId, "renderer_lost"),
  ).resolves.toEqual([]);

  const snapshot = (db = file) => {
    const [run, interactions, claims] = fixtureSql<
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
  const before = snapshot();
  expect(before.run).toMatchObject({
    status: "interrupted",
    resumable: 1,
    resume_block_detail: null,
    resume_blocked_at: null,
  });
  expect(before.claims).toEqual([]);
  const scope = { projectId, chatSessionId, expectedWorkspacePath: workspace };
  const request: Request = {
    ...scope,
    ...selection,
    runId,
    expectedVersion: before.run.version,
    operationId: "resumed-turn",
    requestId: "resume-request",
    fixedTexts,
  };

  return {
    ...main,
    root,
    file,
    workspace,
    turn,
    approvalOutcome,
    before,
    snapshot,
    scope,
    request,
    shutdownNative,
    async reopen(workspacePath: string) {
      const opened = await backend("reopened");
      return connect(opened.native, opened.appData, workspacePath);
    },
  };
}

type Fixture = Awaited<ReturnType<typeof openFixture>>;

function setFixtureChatPolicy(fixture: Fixture, enabled: boolean) {
  fixtureSql(fixture.file, {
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
    expect(fixture.snapshot()).toEqual(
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

it("1 台帳のある回を claim し、ACK と結果を記録し、再中断後は claim しない", async () => {
  const f = await openFixture();
  const {
    runId,
    expectedVersion,
    operationId,
    projectId,
    expectedWorkspacePath,
  } = f.request;
  const resumed = { operationId, projectId, expectedWorkspacePath };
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
  expect(f.snapshot()).toEqual(f.before);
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
              results: [
                {
                  toolUseId: writeTool.id,
                  content: fixedTexts.alreadyExecuted,
                  summary: fixedTexts.alreadyExecuted,
                  isError: false,
                  tokensUsed: 0,
                },
              ],
            },
          ],
        },
      },
    },
  });
  await expect(
    f.invoke(AGENT_RUN_NOTIFY_COMMAND, { ...resumed, event: "resume_ack" }),
  ).resolves.toEqual(recorded);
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
  expect(checkpoint.checkpointStep).toBe(f.before.run.checkpoint_step + 2);
  expect(checkpoint.checkpoint.conversation[0]?.results).toEqual([
    ...candidate.adopted.conversation[0]!.results,
    result,
  ]);
  await expect(
    f.recorder.interruptSender(f.sender.id, "renderer_lost"),
  ).resolves.toEqual([]);
  const before = f.snapshot();
  expect(before.run).toMatchObject({
    status: "interrupted",
    version: expectedVersion + 2,
  });
  await expectNoClaim(
    { ...f, before },
    {
      ...f.request,
      expectedVersion: before.run.version,
      operationId: "second-resume",
      requestId: "second-request",
    },
  );
});

it("claim した batch の未結果の応答は ACK 後に resolveRun で引ける", async () => {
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
  expect(f.recorder.resolveRun(lookup)).toMatchObject({
    kind: "recorded",
    runId,
  });
});

it("実 Native で committed・not_issued の台帳行を issued にできない", async () => {
  const f = await openFixture();
  const call = { runId: f.request.runId, executionId, toolCallId: readTool.id };
  await f.native.agentRunUpdateToolCall({
    ...call,
    executionState: "committed",
  });
  const before = f.snapshot();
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
  expect(f.snapshot()).toEqual(before);
});

it("2 fixedTexts が無ければ候補を読まずに止まる", async () => {
  const f = await openFixture();
  const persistence = vi.spyOn(f.native, "agentRunReadTurnPersistence");
  const { fixedTexts: _fixedTexts, ...request } = f.request;
  await expectNoClaim(f, request);
  expect(persistence).not.toHaveBeenCalled();
});

it("2・3 承認待ちで止め、Run と未回答の承認を保存したままにする", async () => {
  const f = await openFixture({ pending: true });
  expect(f.before.interactions).toMatchObject([
    {
      interaction_id: "approval",
      kind: "approval",
      status: "pending",
      resolution: null,
    },
  ]);
  await expect(f.route(interruptedStatus, f.scope)).resolves.toMatchObject({
    ok: true,
    value: {
      status: "found",
      runStatus: "interrupted",
      waitingFor: "approval",
      phase: "not_resumable",
      resumable: false,
      resumeKind: null,
    },
  });
  expect(f.snapshot()).toEqual(f.before);
  await expectNoClaim(f);
});

it.each([true, false])(
  "却下した回は再開しない（結果の記録: %s）",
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
    expect(checkpoint.conversation[0]?.results).toEqual(
      recordRejectedResult
        ? [
            {
              toolUseId: writeTool.id,
              content: `Error: ${fixedTexts.rejected}`,
              summary: fixedTexts.rejected,
              isError: true,
              tokensUsed: 0,
            },
          ]
        : [],
    );
    await expect(f.readCandidate(f.request)).resolves.toMatchObject({
      kind: "stop",
      reason: "stop_and_show",
    });
    await expectNoClaim(f);
  },
);

it("2 隠れた項目を検出して印を付け、版・状態・claim 記録を変えない", async () => {
  const f = await openFixture({ exposeEntry: true });
  fixtureSql(f.file, {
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
      expect(f.snapshot().run).toMatchObject({
        status: "running",
        version: expectedVersion + 1,
        resumable: 1,
      });
      fixtureSql(f.file, {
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
  const after = f.snapshot();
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
  fixtureSql(f.file, {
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
  await expect(f.readCandidate(f.request)).resolves.toMatchObject({
    kind: "stop",
    reason: "records_incomplete",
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
  setFixtureChatPolicy(f, false);

  await expect(f.route(resume, f.request)).resolves.toEqual({
    ok: true,
    value: { status: "blocked", reason: "ai_policy" },
  });
  expect(f.snapshot()).toEqual({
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
      expect(f.snapshot().run).toMatchObject({
        status: "running",
        version: expectedVersion + 1,
        execution_owner: f.before.run.execution_owner,
      });
      setFixtureChatPolicy(f, false);
      return readLicense();
    });
  await expect(f.route(resume, f.request)).resolves.toEqual({
    ok: true,
    value: { status: "blocked", reason: "ai_policy" },
  });
  expect(license).toHaveBeenCalledTimes(2);
  license.mockRestore();

  const after = f.snapshot();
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

  setFixtureChatPolicy(f, true);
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
        expect(f.snapshot().run.status).toBe("running");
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
    expect(f.snapshot().run).toMatchObject({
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
  expect(f.snapshot().run).toMatchObject({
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
  const dbBeforeWrite = f.snapshot();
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
  expect(f.snapshot()).toEqual(dbBeforeWrite);
  expect(
    fixtureSql(f.file, {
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
  const before = f.snapshot();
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
  fixtureSql(file, {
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
  expect(f.snapshot(file).run).toMatchObject({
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
