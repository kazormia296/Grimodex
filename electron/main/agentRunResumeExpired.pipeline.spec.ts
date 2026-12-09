import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { closeSync, openSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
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
import type { AgentApprovalGrant } from "../shared/agentApprovalWire.js";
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
import { createLegacyAgentApprovalHold } from "./agentApprovalLegacyHold.js";
import { createAgentApprovalResume } from "./agentApprovalResume.js";
import { createAgentApprovalRuns } from "./agentApprovalRuns.js";
import { createAgentApprovalWaits } from "./agentApprovalWaits.js";
import {
  createAgentApprovalChangedHandler,
  createAgentApprovalIpcWiring,
} from "./agentApprovalWiring.js";
import { readyRead } from "./agentRunInterrupted.js";
import type { createAgentRunRecorder } from "./agentRunRecorder.js";
import { createProductAgentRunRecording } from "./agentRunRecordingFactory.js";
import { readBatchResumeCandidate } from "./agentRunResumeBatchCandidate.js";
import { resolveAgentRunBinding } from "./agentRunStartBinding.js";
import { agentAuthorityRequestId, registerIpcRouter } from "./ipc.js";
import { createKeyStore } from "./keyStore.js";
import { getWindow } from "./windows.js";
import { createProfileEgressGate } from "./profileEgress.js";
import { raceDeadline, TIMED_OUT } from "./workspaceSwitchOutcome.js";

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
      | "openWorkspace"
      | "shutdownWorkspaceLifecycle"
      | "agentRunReadTurnPersistence"
      | "getLicenseState"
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
const writeTool = {
  id: "write",
  name: "update_foreshadow",
  input: { id: "fixture-foreshadow", baseVersion: 1, title: "伏線" },
};
const writeCall = { executionId: "response", toolCallId: writeTool.id };
const fixedTexts = {
  alreadyExecuted: "実行済み",
  executionFailed: "失敗",
  rejected: "却下",
  notExecuted: "未実行",
  staleResult: "古い結果",
};
const recorded = { ok: true, value: { status: "recorded" } };
const notResumable = { ok: true, value: { status: "not_resumable" } };
const timeoutMetadata = '{"stopped":true,"stop_reason":"approval_timeout"}';
const resumingMetadata = '{"stopped":true,"resuming":true}';
const assistantText = "テストの本文";
const approvalWindowMs = 30 * 60 * 1000;

type Statement = {
  sql: string;
  params: (string | number)[];
  mode?: "all" | "get";
};

function fixtureSql<T = unknown>(file: string, ...statements: Statement[]): T {
  // 既存の claim 試験と同じく、Native と node:sqlite の DB ハンドルをプロセスで分ける。
  const outputFile = path.join(path.dirname(file), "fixture-query-output.json");
  const output = openSync(outputFile, "w");
  try {
    execFileSync(
      process.execPath,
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
      { stdio: ["ignore", output, "inherit"], timeout: 15_000 },
    );
  } finally {
    closeSync(output);
  }
  return JSON.parse(readFileSync(outputFile, "utf8")) as T;
}

async function openRunFixture() {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-resume-expired-"),
  );
  const appData = path.join(root, "app-data");
  const workspace = path.join(root, "workspace");
  const close: (() => Promise<unknown>)[] = [];
  onTestFinished(async () => {
    try {
      for (const shutdown of close.reverse()) await shutdown();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  await mkdir(appData);
  await mkdir(workspace);
  const native = new Backend(appData);
  close.push(() => native.shutdownWorkspaceLifecycle());
  const profile = await createProfileEgressGate(native);
  const opened = await native.openWorkspace(workspace);
  expect(["ready", "migrated"]).toContain(JSON.parse(opened).status);
  profile.observeWorkspaceOpenResult?.(opened, workspace);

  const file = path.join(workspace, "grimodex.db");
  const projectId = "fixture-project";
  const chatSessionId = "chat";
  fixtureSql(
    file,
    {
      sql: "INSERT INTO projects (id, ai_policy) VALUES (?, ?)",
      params: [
        projectId,
        '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
      ],
    },
    {
      sql: "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
      params: [chatSessionId, projectId, "試験チャット"],
    },
    {
      sql: "INSERT INTO foreshadows (id, project_id, title, version, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0)",
      params: [
        writeTool.input.id,
        projectId,
        "更新前の伏線",
        writeTool.input.baseVersion,
      ],
    },
    {
      sql: "INSERT INTO narrative_field_authority (project_id, entity_kind, entity_id, field_path, owner_kind, explicit_lock, version, updated_at) VALUES (?, 'foreshadow', ?, '/title', 'ai', 0, 0, '1970-01-01T00:00:00Z')",
      params: [projectId, writeTool.input.id],
    },
  );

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
  close.push(() => recording.shutdown());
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

  let clock = Date.parse("2026-12-03T03:00:00.000Z");
  let approvalTimer: { at: number; expire: () => void } | undefined;
  const approvalDeps = {
    backend: native,
    profile,
    recorder: approvalRecorder,
    runs,
    waits,
    now: () => clock,
    setTimer(ms: number, expire: () => void) {
      if (ms !== approvalWindowMs) {
        const timer = setTimeout(expire, ms);
        return () => clearTimeout(timer);
      }
      const timer = { at: clock + ms, expire };
      approvalTimer = timer;
      return () => {
        if (approvalTimer === timer) approvalTimer = undefined;
      };
    },
  };
  const approvalResume = vi.fn(createAgentApprovalResume(approvalDeps));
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
    {
      ...legacyRunRecording,
      approvalHold: createLegacyAgentApprovalHold(approvalDeps),
      lifecycle: { ...lifecycle, approvalResume },
    },
    undefined,
    undefined,
    createAgentApprovalIpcWiring({ runs, waits, legacyApprovalEnabled: true }),
  );
  const handler = ipc.handle.mock.calls.find(
    ([channel]) => channel === IPC.invoke,
  )?.[1];
  if (!handler) throw new Error("IPC が登録されていません");
  const invoke = (command: string, args: unknown) =>
    handler({ sender }, command, args);

  const binding = resolveAgentRunBinding(
    JSON.parse(await native.getAiSettings()),
    selection,
  );
  if (!binding || binding.reason) throw new Error("接続先を解決できません");
  const turn = {
    senderId: sender.id,
    projectId,
    chatSessionId,
    operationId: "original-turn",
    userMessageId: "user-message",
    assistantMessageId: "assistant-message",
    route: "legacy",
    ...binding,
  } as const;
  const w0 = {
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
  };
  const started = await recorder.start({
    ...turn,
    userMessage: "テストの依頼",
    w0,
  });
  if (started.kind !== "recorded") throw new Error("Run を開始できません");
  const { runId } = started;
  await expect(
    recorder.recordCheckpointCut(turn, {
      kind: "injection",
      items: [],
      unrecorded: false,
    }),
  ).resolves.toBe("recorded");
  const blocks = [{ type: "tool_use", ...writeTool }];
  // 外部の応答だけを固定し、記録・承認・書込みには製品の router を使う。
  const provider = vi
    .spyOn(native, "sendAgentMessage")
    .mockResolvedValue(JSON.stringify({ blocks }));
  try {
    await expect(
      invoke("send_agent_message", {
        ...selection,
        messages: [],
        tools: [],
        chatMessageId: turn.assistantMessageId,
        auditContext: {
          projectId,
          expectedWorkspacePath: workspace,
          operationId: turn.operationId,
          executionId: writeCall.executionId,
          parentExecutionId: null,
          pathId: "chat_agent_main",
        },
      }),
    ).resolves.toMatchObject({ ok: true, value: { blocks } });
  } finally {
    provider.mockRestore();
  }

  const scope = { projectId, chatSessionId, expectedWorkspacePath: workspace };
  const snapshot = () => {
    const [run, interactions] = fixtureSql<
      [{ version: number; status: string }, unknown[]]
    >(
      file,
      {
        sql: "SELECT version, status, interrupt_reason, terminal_reason FROM agent_runs WHERE run_id = ?",
        params: [runId],
        mode: "get",
      },
      {
        sql: "SELECT interaction_id, status, resolution FROM agent_run_interactions WHERE run_id = ?",
        params: [runId],
        mode: "all",
      },
    );
    return { run, interactions };
  };
  return {
    native,
    file,
    invoke,
    route: invoke,
    approvalResume,
    waits,
    scope,
    runId,
    turn,
    w0,
    snapshot,
    now: approvalDeps.now,
    expireApproval() {
      if (!approvalTimer) throw new Error("承認のタイマーがありません");
      clock = approvalTimer.at;
      approvalTimer.expire();
    },
    request(attempt = 1): Request {
      return {
        ...scope,
        ...selection,
        runId,
        expectedVersion: snapshot().run.version,
        operationId: `resumed-turn-${attempt}`,
        requestId: `resume-request-${attempt}`,
        fixedTexts,
      };
    },
    async readCandidate(request: Request) {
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
      const { view } = await reader.readView(runId);
      return readBatchResumeCandidate(reader, request, view, native);
    },
    saveAssistant(content: string, metadata: string) {
      fixtureSql(file, {
        sql: "INSERT INTO chat_messages (id, session_id, role, content, metadata, created_at) VALUES (?, ?, 'assistant', ?, ?, ?)",
        params: [
          turn.assistantMessageId,
          chatSessionId,
          content,
          metadata,
          w0.assistantCreatedAt,
        ],
      });
    },
  };
}

type Fixture = Awaited<ReturnType<typeof openRunFixture>>;

function readCard(f: Fixture) {
  return vi.waitFor(
    async () => {
      const result = await f.invoke(AGENT_APPROVAL_GET_COMMAND, {
        projectId: f.scope.projectId,
        ...writeCall,
      });
      const card = result.ok ? parseAgentApprovalGetResult(result.value) : null;
      if (card?.kind !== "awaiting")
        throw new Error("承認の回答待ちを読めません");
      return card;
    },
    { timeout: 5_000 },
  );
}

async function expire(
  f: Fixture,
  begin: Promise<Envelope>,
  interactionId: string,
) {
  expect(f.snapshot().run.status).toBe("waiting_approval");
  f.expireApproval();
  await expect(raceDeadline(begin, 5_000)).resolves.toEqual({
    ok: true,
    value: { kind: "timeout" },
  });
  const { run, interactions } = f.snapshot();
  expect(run).toMatchObject({
    status: "interrupted",
    interrupt_reason: "approval_timeout",
  });
  expect(interactions).toEqual([
    { interaction_id: interactionId, status: "pending", resolution: null },
  ]);
  expect(f.waits.get(interactionId)).toBeUndefined();
}

async function openExpiredFixture() {
  const f = await openRunFixture();
  const begin = f.invoke(AGENT_APPROVAL_BEGIN_COMMAND, writeCall);
  const { interactionId, expiresAt } = await readCard(f);
  expect(Date.parse(expiresAt)).toBe(f.now() + approvalWindowMs);
  await expire(f, begin, interactionId);
  return { ...f, interactionId };
}

async function reopenCard(
  f: Fixture,
  request: Request,
  interactionId: string,
  attempt: number,
) {
  const {
    runId,
    expectedVersion,
    operationId,
    projectId,
    expectedWorkspacePath,
  } = request;
  await expect(f.invoke(interruptedStatus, f.scope)).resolves.toMatchObject({
    ok: true,
    value: {
      status: "found",
      runId,
      version: expectedVersion,
      phase: "resumable",
      resumeKind: "batch_resume",
      waitingFor: "approval",
    },
  });
  await expect(f.invoke(resume, request)).resolves.toMatchObject({
    ok: true,
    value: { status: "claimed", runId, version: expectedVersion + 1 },
  });
  expect(f.snapshot().run.status).toBe("waiting_approval");
  expect(f.waits.get(interactionId)).toBeUndefined();
  await expect(
    f.invoke(AGENT_RUN_NOTIFY_COMMAND, {
      projectId,
      expectedWorkspacePath,
      operationId,
      event: "resume_ack",
    }),
  ).resolves.toEqual(recorded);
  const expiresAt = new Date(f.now() + approvalWindowMs).toISOString();
  expect(f.approvalResume).toHaveBeenCalledTimes(attempt);
  await expect(f.approvalResume.mock.results.at(-1)?.value).resolves.toEqual({
    kind: "opened",
    expiresAt,
  });
  expect(f.waits.get(interactionId)).toMatchObject(writeCall);
}

function writeFixtureForeshadow(f: Fixture, grant: AgentApprovalGrant) {
  const { projectId } = f.scope;
  const { id: foreshadowId, baseVersion, title } = writeTool.input;
  const requestId = agentAuthorityRequestId({
    ...writeCall,
    projectId,
    toolName: writeTool.name,
  });
  return f.route("agent_foreshadow_update", {
    payload: {
      ...writeCall,
      projectId,
      requestId,
      sessionId: "writer-session",
      origin: "ai-apply",
      foreshadowId,
      baseVersion,
      title,
      chatMessageId: grant.chatMessageId,
      mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
      agentAuthorityCapability: grant.capability,
    },
  });
}

it("満了の部分保存を一覧から再開し、新しい30分のカードで承認した後だけ一度書ける", async () => {
  const f = await openExpiredFixture();
  f.saveAssistant(assistantText, timeoutMetadata);
  const writer = vi.spyOn(f.native, "agentForeshadowUpdate");
  await reopenCard(f, f.request(), f.interactionId, 1);
  const begin = f.invoke(AGENT_APPROVAL_BEGIN_COMMAND, writeCall);
  await expect(readCard(f)).resolves.toMatchObject({
    interactionId: f.interactionId,
    expiresAt: new Date(f.now() + approvalWindowMs).toISOString(),
  });
  expect(writer).not.toHaveBeenCalled();
  await expect(
    f.invoke(AGENT_APPROVAL_ANSWER_COMMAND, {
      projectId: f.scope.projectId,
      interactionId: f.interactionId,
      decision: "approved",
    }),
  ).resolves.toEqual({ ok: true, value: "accepted" });
  const result = await raceDeadline(begin, 5_000);
  const approval =
    result !== TIMED_OUT && result.ok
      ? parseAgentApprovalBeginResult(result.value)
      : null;
  if (approval?.kind !== "approved")
    throw new Error("承認の許可が発行されませんでした");
  await expect(
    writeFixtureForeshadow(f, approval.grant),
  ).resolves.toMatchObject({ ok: true });
  await expect(writeFixtureForeshadow(f, approval.grant)).resolves.toEqual({
    ok: false,
    error: "AGENT_LEDGER_RUN_UNAVAILABLE",
  });
  expect(writer).toHaveBeenCalledOnce();
  expect(
    fixtureSql(f.file, {
      sql: "SELECT title, version FROM foreshadows WHERE id = ?",
      params: [writeTool.input.id],
      mode: "get",
    }),
  ).toEqual([
    { title: writeTool.input.title, version: writeTool.input.baseVersion + 1 },
  ]);
  expect(f.snapshot().interactions).toEqual([
    {
      interaction_id: f.interactionId,
      status: "resolved",
      resolution: "approved",
    },
  ]);
});

it("出し直したカードが再び満了しても resuming の部分保存から続けられる (V8)", async () => {
  const f = await openExpiredFixture();
  f.saveAssistant(assistantText, timeoutMetadata);
  const request = f.request();
  await reopenCard(f, request, f.interactionId, 1);
  const { projectId, expectedWorkspacePath, chatSessionId } = f.scope;
  const messageId = f.turn.assistantMessageId;
  // renderer と同じ順で、ACK の後に元の行をそのまま resuming に切り替える。
  await expect(
    f.invoke("chat_message_metadata_record", {
      payload: {
        projectId,
        expectedWorkspacePath,
        sessionId: chatSessionId,
        messageId,
        kind: "beginResume",
      },
    }),
  ).resolves.toEqual({ ok: true, value: { updated: 1 } });
  await expect(
    f.invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
      projectId,
      expectedWorkspacePath,
      operationId: request.operationId,
      cut: {
        kind: "injection",
        items: [],
        unrecorded: false,
        generation: request.expectedVersion + 1,
      },
    }),
  ).resolves.toEqual(recorded);
  const begin = f.invoke(AGENT_APPROVAL_BEGIN_COMMAND, writeCall);
  await expect(readCard(f)).resolves.toMatchObject({
    interactionId: f.interactionId,
  });
  await expire(f, begin, f.interactionId);
  expect(
    fixtureSql(f.file, {
      sql: "SELECT content, metadata FROM chat_messages WHERE id = ?",
      params: [messageId],
      mode: "get",
    }),
  ).toEqual([{ content: assistantText, metadata: resumingMetadata }]);
  await reopenCard(f, f.request(2), f.interactionId, 2);
});

it.each([
  {
    label: "満了の印",
    content: assistantText,
    metadata: timeoutMetadata,
    partial: true,
    complete: false,
  },
  {
    label: "resuming",
    content: assistantText,
    metadata: resumingMetadata,
    partial: true,
    complete: false,
  },
  {
    label: "本文なし・印なしの metadata",
    content: "",
    metadata: '{"tool_calls":[]}',
    partial: false,
    complete: true,
  },
  {
    label: "不正な JSON",
    content: assistantText,
    metadata: '{"resuming":true',
    partial: false,
    complete: true,
  },
  {
    label: "assistant 行なし",
    content: "",
    metadata: null,
    partial: false,
    complete: false,
  },
])(
  "部分保存の判定と候補: $label",
  async ({ content, metadata, partial, complete }) => {
    const f = await openExpiredFixture();
    if (metadata !== null) f.saveAssistant(content, metadata);
    const { projectId, chatSessionId } = f.scope;
    const { userMessageId, assistantMessageId } = f.turn;
    const saved = JSON.parse(
      await f.native.agentRunReadTurnPersistence({
        projectId,
        chatSessionId,
        userMessageId,
        assistantMessageId,
      }),
    );
    expect(saved).toMatchObject({
      assistantMessageComplete: complete,
      assistantContentPresent: content !== "",
    });
    expect(saved.assistantPartial ?? false).toBe(partial);
    await expect(f.readCandidate(f.request())).resolves.toMatchObject(
      complete
        ? { kind: "stop", reason: "assistant_persisted" }
        : { kind: "candidate", reissueCardToolCallId: writeCall.toolCallId },
    );
  },
);

it("本文のある完全保存は assistant_persisted で止まり、claim できない", async () => {
  const f = await openExpiredFixture();
  f.saveAssistant(assistantText, '{"tool_calls":[]}');
  const request = f.request();
  await expect(f.readCandidate(request)).resolves.toMatchObject({
    kind: "stop",
    reason: "assistant_persisted",
  });
  await expect(f.invoke(resume, request)).resolves.toEqual(notResumable);
});

it("作者の Stop で cancelled になった回は続けられない", async () => {
  const f = await openRunFixture();
  const { projectId, expectedWorkspacePath } = f.scope;
  const { operationId, assistantMessageId } = f.turn;
  const notify = { projectId, expectedWorkspacePath, operationId };
  await expect(
    f.invoke(AGENT_RUN_NOTIFY_COMMAND, {
      ...notify,
      event: "finalizing",
      word: "author_stop",
      assistantMessageId,
    }),
  ).resolves.toEqual(recorded);
  f.saveAssistant(assistantText, '{"stopped":true}');
  await expect(
    f.invoke(AGENT_RUN_NOTIFY_COMMAND, { ...notify, event: "finalized" }),
  ).resolves.toEqual(recorded);
  expect(f.snapshot().run).toMatchObject({
    status: "cancelled",
    terminal_reason: "user_stop",
  });
  await expect(f.invoke(interruptedStatus, f.scope)).resolves.toEqual({
    ok: true,
    value: { status: "none" },
  });
  await expect(f.invoke(resume, f.request())).resolves.toEqual({
    ok: true,
    value: { status: "conflict" },
  });
});
