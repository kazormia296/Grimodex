import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { closeSync, openSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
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
import { createAgentApprovalResume } from "./agentApprovalResume.js";
import { createAgentApprovalRuns } from "./agentApprovalRuns.js";
import { createAgentApprovalWaits } from "./agentApprovalWaits.js";
import { createAgentApprovalChangedHandler } from "./agentApprovalWiring.js";
import type { createAgentRunRecorder } from "./agentRunRecorder.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";
import { createProductAgentRunRecording } from "./agentRunRecordingFactory.js";
import { resolveAgentRunBinding } from "./agentRunStartBinding.js";
import { agentToolInputDigest } from "./agentToolInputDigest.js";
import { registerIpcRouter } from "./ipc.js";
import { createKeyStore } from "./keyStore.js";
import { createProfileEgressGate } from "./profileEgress.js";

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
      | "shutdownWorkspaceLifecycle"
      | "agentRunInterrupt"
      | "agentRunInvalidateApproval"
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
const interactionId = "approval";
const writeTool = {
  id: "write",
  name: "update_foreshadow",
  input: { id: "test-foreshadow", baseVersion: 1, title: "テストの更新" },
};
const writeCall = { executionId, toolCallId: writeTool.id };
const fixedTexts = {
  alreadyExecuted: "実行済み",
  executionFailed: "失敗",
  rejected: "却下",
  notExecuted: "未実行",
  staleResult: "古い結果",
};
const recorded = { ok: true, value: { status: "recorded" } };
const unrecorded = { ok: true, value: { status: "unrecorded" } };

type Statement = {
  sql: string;
  params: (string | number)[];
  mode?: "all" | "get";
};
function fixtureSql<T>(file: string, ...statements: Statement[]): T {
  // Claim の試験と同じく SQLite のハンドルを Native と別プロセスに置く。
  const outputPath = path.join(path.dirname(file), "fixture-query-output.json");
  const output = openSync(outputPath, "w");
  try {
    execFileSync(
      process.execPath,
      [
        "--no-warnings",
        "-e",
        `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA busy_timeout = 10000; PRAGMA foreign_keys = ON; BEGIN");
      const results = JSON.parse(process.argv[2]).map(({ sql, params, mode = "run" }) =>
        db.prepare(sql)[mode](...params));
      db.exec("COMMIT");
      db.close();
      process.stdout.write(JSON.stringify(results));
    `,
        file,
        JSON.stringify(statements),
      ],
      {
        stdio: ["ignore", output, "inherit"],
        timeout: 15_000,
      },
    );
  } finally {
    closeSync(output);
  }
  return JSON.parse(readFileSync(outputPath, "utf8")) as T;
}

async function openRunFixture(state: "rejected" | "superseded" | "pending") {
  // サンプル作品を使わず、worktree 内の空の DB に必要な試験行だけを作る。
  const root = await mkdtemp(
    path.resolve(__dirname, "resume-superseded-test-"),
  );
  const appData = path.join(root, "app-data");
  const workspace = path.join(root, "workspace");
  await mkdir(appData);
  const native = new Backend(appData);
  const cleanup: { shutdownRecording?: () => Promise<unknown> } = {};
  onTestFinished(async () => {
    try {
      await cleanup.shutdownRecording?.();
    } finally {
      try {
        await native.shutdownWorkspaceLifecycle();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });
  const profile = await createProfileEgressGate(native);
  const opened = await native.openWorkspace(workspace);
  expect(["ready", "migrated"]).toContain(JSON.parse(opened).status);
  profile.observeWorkspaceOpenResult?.(opened, workspace);
  const projectId = "test-project";
  const chatSessionId = "chat";
  const file = path.join(workspace, "grimodex.db");
  fixtureSql(
    file,
    {
      sql: "INSERT INTO projects (id, title, ai_policy) VALUES (?, ?, ?)",
      params: [
        projectId,
        "テスト",
        '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
      ],
    },
    {
      sql: "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
      params: [chatSessionId, projectId, "テストのチャット"],
    },
    {
      sql: "INSERT INTO foreshadows (id, project_id, title, version, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0)",
      params: [
        writeTool.input.id,
        projectId,
        "テストの対象",
        writeTool.input.baseVersion,
      ],
    },
  );

  const waits = createAgentApprovalWaits();
  const runs = createAgentApprovalRuns({
    onChanged: (change) => changed(change),
  });
  const send = vi.fn(() => true);
  const changed = createAgentApprovalChangedHandler({ runs, waits, send });
  const recording = createProductAgentRunRecording({
    backend: native,
    profile,
    approvalRuns: runs,
  });
  cleanup.shutdownRecording = () => recording.shutdown();
  const { legacyRunRecording, approvalRecorder } = recording;
  if (
    !legacyRunRecording.enabled ||
    !legacyRunRecording.lifecycle ||
    !approvalRecorder
  )
    throw new Error("Run の記録器を起動できません");
  const recorder = legacyRunRecording.recorder as ReturnType<
    typeof createAgentRunRecorder
  >;
  const approvalResume = vi.fn(
    createAgentApprovalResume({
      backend: native,
      profile,
      recorder: approvalRecorder,
      runs,
      waits,
    }),
  );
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
      lifecycle: { ...legacyRunRecording.lifecycle, approvalResume },
    },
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
  const started = await recorder.start({
    ...turn,
    userMessage: "テストの依頼",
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
      items: [],
      unrecorded: false,
    }),
  ).resolves.toBe("recorded");
  await expect(
    recorder.recordResponse({
      ...turn,
      executionId,
      chatMessageId: turn.assistantMessageId,
      model: turn.modelId,
      toolUses: [writeTool],
    }),
  ).resolves.toBe("recorded");

  const digest = agentToolInputDigest(writeTool.name, writeTool.input);
  const handle = recorder.resolveRun({ ...turn, executionId });
  if (!digest || handle.kind !== "recorded")
    throw new Error("承認対象を解決できません");
  const { interactionVersion } = await handle.transact((expectedVersion) =>
    recorder.openApproval({
      ...writeCall,
      runId,
      expectedVersion,
      interactionId,
      toolName: writeTool.name,
      argsDigest: digest,
      request: "テストの対象を更新する",
      targetBasis: [
        {
          sourceKind: "foreshadow",
          sourceId: writeTool.input.id,
          version: String(writeTool.input.baseVersion),
        },
      ],
    }),
  );
  if (state !== "pending") {
    await handle.transact((expectedVersion) => {
      const input = {
        runId,
        expectedVersion,
        interactionId,
        interactionVersion,
      };
      return state === "rejected"
        ? recorder.decideApproval({ ...input, decision: "rejected" })
        : recorder.invalidateApproval({ ...input, outcome: "superseded" });
    });
    await recorder.updateToolCall(runId, writeCall, {
      executionState: "failed",
    });
  }
  await expect(
    recorder.interruptSender(sender.id, "renderer_lost"),
  ).resolves.toEqual([]);

  const snapshot = () => {
    const [run, interactions] = fixtureSql<
      [
        {
          status: string;
          version: number;
          checkpoint_step: number;
          checkpoint_digest: string;
          tool_call_ledger: string;
        },
        { status: string; resolution: string | null; version: number }[],
      ]
    >(
      file,
      {
        sql: "SELECT status, version, checkpoint_step, checkpoint_digest, tool_call_ledger FROM agent_runs WHERE run_id = ?",
        params: [runId],
        mode: "get",
      },
      {
        sql: "SELECT status, resolution, version FROM agent_run_interactions WHERE run_id = ?",
        params: [runId],
        mode: "all",
      },
    );
    return {
      run,
      interactions,
      ledger: JSON.parse(run.tool_call_ledger) as AgentRunLedgerEntry[],
    };
  };
  const scope = { projectId, chatSessionId, expectedWorkspacePath: workspace };
  const request = (expectedVersion: number, attempt: number): Request => ({
    ...scope,
    ...selection,
    runId,
    expectedVersion,
    fixedTexts,
    operationId: `resume-${attempt}`,
    requestId: `request-${attempt}`,
  });
  const ack = ({ operationId, projectId, expectedWorkspacePath }: Request) =>
    invoke(AGENT_RUN_NOTIFY_COMMAND, {
      operationId,
      projectId,
      expectedWorkspacePath,
      event: "resume_ack",
    });
  const changeTarget = () =>
    fixtureSql(file, {
      sql: "UPDATE foreshadows SET title = ?, version = version + 1 WHERE id = ?",
      params: ["変更後のテストの対象", writeTool.input.id],
    });
  const writer = vi.spyOn(native, "agentForeshadowUpdate");
  return {
    native,
    scope,
    snapshot,
    request,
    ack,
    invoke,
    changeTarget,
    writer,
    waits,
    send,
    approvalResume,
  };
}

type Fixture = Awaited<ReturnType<typeof openRunFixture>>;

async function resumeFixed(f: Fixture, request: Request, text: string) {
  await expect(f.invoke(interruptedStatus, f.scope)).resolves.toMatchObject({
    ok: true,
    value: {
      status: "found",
      runStatus: "interrupted",
      waitingFor: null,
      resumable: true,
      resumeKind: "batch_resume",
    },
  });
  await expect(f.invoke(resume, request)).resolves.toMatchObject({
    ok: true,
    value: {
      status: "claimed",
      runId: request.runId,
      bundle: {
        batch: {
          turns: [
            {
              executionId,
              results: [
                {
                  toolUseId: writeTool.id,
                  content: `Error: ${text}`,
                  summary: text,
                  isError: true,
                  tokensUsed: 0,
                },
              ],
            },
          ],
        },
      },
    },
  });
  await expect(f.ack(request)).resolves.toEqual(recorded);
  expect(f.waits.get(interactionId)).toBeUndefined();
  expect(f.send).not.toHaveBeenCalled();
  expect(f.writer).not.toHaveBeenCalled();
}

it.each(["rejected", "superseded"] as const)(
  "%s／実行失敗の回を固定の結果で再開する",
  async (state) => {
    const f = await openRunFixture(state);
    const { run, interactions, ledger } = f.snapshot();
    expect(interactions).toMatchObject([
      state === "rejected"
        ? { status: "resolved", resolution: "rejected" }
        : { status: "superseded", resolution: null },
    ]);
    expect(ledger).toMatchObject([
      { ...writeCall, executionState: "failed", mainOwnedProvenanceId: "" },
    ]);
    await resumeFixed(
      f,
      f.request(run.version, 1),
      state === "rejected" ? fixedTexts.rejected : fixedTexts.notExecuted,
    );
    expect(f.approvalResume).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "対象が変わった ACK はカードを開かずに中断へ戻す（無効化失敗: %s）",
  async (invalidateFails) => {
    const f = await openRunFixture("pending");
    const before = f.snapshot();
    const request = f.request(before.run.version, 1);
    f.changeTarget();
    await expect(f.invoke(resume, request)).resolves.toMatchObject({
      ok: true,
      value: {
        status: "claimed",
        runId: request.runId,
        version: request.expectedVersion + 1,
      },
    });
    const claimed = f.snapshot();
    expect(claimed.run.status).toBe("waiting_approval");
    expect(claimed.interactions).toMatchObject([{ status: "pending" }]);
    const invalidate = vi.spyOn(f.native, "agentRunInvalidateApproval");
    const update = vi.spyOn(f.native, "agentRunUpdateToolCall");
    const interrupt = vi.spyOn(f.native, "agentRunInterrupt");
    if (invalidateFails)
      invalidate.mockRejectedValueOnce(new Error("テストの無効化失敗"));

    await expect(f.ack(request)).resolves.toEqual(unrecorded);
    const interrupted = f.snapshot();
    expect(interrupted.run).toMatchObject({
      status: "interrupted",
      checkpoint_step: claimed.run.checkpoint_step,
      checkpoint_digest: claimed.run.checkpoint_digest,
    });
    expect(f.waits.get(interactionId)).toBeUndefined();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.writer).not.toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        runId: request.runId,
        runVersion: claimed.run.version,
        interactionId,
        interactionVersion: claimed.interactions[0].version,
        invalidation: "superseded",
      }),
    );
    await expect(f.approvalResume.mock.results[0]?.value).resolves.toEqual({
      kind: invalidateFails ? "unavailable" : "superseded",
    });
    if (invalidateFails) {
      expect(interrupted.interactions).toEqual(claimed.interactions);
      expect(interrupted.ledger).toEqual(claimed.ledger);
      expect(update).not.toHaveBeenCalled();
      return;
    }
    expect(interrupted.interactions).toMatchObject([
      {
        status: "superseded",
        resolution: null,
        version: claimed.interactions[0].version + 1,
      },
    ]);
    expect(interrupted.ledger).toEqual([
      { ...claimed.ledger[0], executionState: "failed" },
    ]);
    expect(update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ...writeCall,
        runId: request.runId,
        executionState: "failed",
      }),
    );
    // 版を進めるのは無効化と中断。台帳の更新は Run の版を変えない。
    expect(interrupt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        runId: request.runId,
        version: claimed.run.version + 1,
        expectedStatus: "running",
      }),
    );
    expect(interrupted.run.version).toBe(claimed.run.version + 2);
    await resumeFixed(
      f,
      f.request(interrupted.run.version, 2),
      fixedTexts.notExecuted,
    );
    expect(f.approvalResume).toHaveBeenCalledOnce();
  },
);
