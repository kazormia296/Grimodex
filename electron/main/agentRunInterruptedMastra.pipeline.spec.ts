import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  AGENT_RUN_RESUME_COMMANDS,
  isAgentRunResumeResponse,
} from "../shared/agentRunResumeWire.js";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import { deferred } from "../test-fixtures/deferred.js";
import { createAgentApprovalRuns } from "./agentApprovalRuns.js";
import { dispatchAgentRunInvoke } from "./agentRunLifecycleIpc.js";
import type { createAgentRunRecorder } from "./agentRunRecorder.js";
import { createProductAgentRunRecording } from "./agentRunRecordingFactory.js";
import { createProfileEgressGate } from "./profileEgress.js";
import { openSqliteInChildProcess } from "./sqliteChildProcess.testSupport.js";

const { getWindow } = vi.hoisted(() => ({ getWindow: vi.fn() }));
vi.mock("electron", () => ({ dialog: {} }));
vi.mock("./windows.js", () => ({ getWindow }));

type Native = NapiBackendLike &
  Required<
    Pick<
      NapiBackendLike,
      | "seedSampleWorkspace"
      | "openWorkspace"
      | "shutdownWorkspaceLifecycle"
      | "agentRunStart"
    >
  > & {
    memoryStepOpen(payload: unknown): Promise<string>;
    memoryStepFill(payload: unknown): Promise<string>;
    memoryStepClose(payload: unknown): Promise<string>;
  };
const addon = path.resolve(
  __dirname,
  "../native/grimodex-node/grimodex-node.node",
);
const { Backend } = createRequire(import.meta.url)(addon) as {
  Backend: new (appData: string) => Native;
};
const { interruptedStatus, interruptedContent, closeAfterPreserve, resume } =
  AGENT_RUN_RESUME_COMMANDS;
const result = (status: string, fields = {}) => ({
  ok: true,
  value: { status, ...fields },
});

async function fixture() {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-mastra-discard-"),
  );
  const native = new Backend(root);
  onTestFinished(async () => {
    await native.shutdownWorkspaceLifecycle();
    await rm(root, { recursive: true, force: true });
  });
  const { projectId, path: expectedWorkspacePath } = JSON.parse(
    await native.seedSampleWorkspace(
      "ja",
      '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
    ),
  ) as { projectId: string; path: string };
  const profile = await createProfileEgressGate(native);
  const opened = await native.openWorkspace(expectedWorkspacePath);
  profile.observeWorkspaceOpenResult?.(opened, expectedWorkspacePath);
  const recording = createProductAgentRunRecording({
    backend: native,
    profile,
    approvalRuns: createAgentApprovalRuns({ onChanged: () => undefined }),
    heartbeatIntervalMs: 0,
  });
  onTestFinished(() => recording.shutdown());
  const config = recording.legacyRunRecording;
  if (!config.enabled) throw new Error("記録を開始できません");
  const recorder = config.recorder as ReturnType<typeof createAgentRunRecorder>;
  const sender = Object.assign(new EventEmitter(), {
    id: 7,
    isDestroyed: () => false,
  });
  getWindow.mockReturnValue({ webContents: sender, isDestroyed: () => false });
  const event = { sender } as Parameters<typeof dispatchAgentRunInvoke>[2];
  const invoke = (command: string, args: unknown) =>
    dispatchAgentRunInvoke(command, args, event, config, profile, {
      backend: native,
      capabilities: new Map(),
    });
  const db = await openSqliteInChildProcess(
    path.join(expectedWorkspacePath, "grimodex.db"),
  );
  onTestFinished(() => db.close());
  const rows = (table: string) =>
    db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
  const related = () =>
    Promise.all(
      ["chat_messages", "agent_run_interactions", "mastra_message_parts"].map(
        rows,
      ),
    );
  const runs = () => rows("agent_runs");
  const scope = { projectId, expectedWorkspacePath, chatSessionId: "chat" };
  for (const id of [scope.chatSessionId, "other"]) {
    await db
      .prepare(
        "INSERT INTO chat_sessions(id, project_id, title) VALUES (?, ?, ?)",
      )
      .run(id, projectId, id);
  }
  const turn = (chatSessionId = scope.chatSessionId) => ({
    projectId,
    chatSessionId,
    senderId: sender.id,
    operationId: randomUUID(),
    route: "mastra" as const,
    mastraMemoryTurn: true,
    userMessageId: randomUUID(),
    assistantMessageId: randomUUID(),
    providerId: "anthropic",
    modelId: "fixture-model",
    endpointHash: "fixture-hash",
  });
  const first = turn();
  const started = await recorder.start(first);
  if (started.kind !== "recorded") throw new Error("記録を作成できません");
  const target = { ...scope, runId: started.runId, expectedVersion: 1 };
  const close = (changes = {}) =>
    invoke(closeAfterPreserve, {
      ...target,
      operationId: randomUUID(),
      ...changes,
    });
  const blocked = async () => {
    const next = turn();
    await expect(
      native.agentRunStart({
        runId: randomUUID(),
        projectId,
        chatSessionId: next.chatSessionId,
        turnId: next.operationId,
        route: next.route,
        mastraMemoryTurn: true,
        originUserMessageId: next.userMessageId,
        originAssistantMessageId: next.assistantMessageId,
        modelProviderId: next.providerId,
        modelId: next.modelId,
        endpointHash: next.endpointHash,
      }),
    ).rejects.toThrow("AGENT_RUN_UNFINISHED_SESSION_EXISTS");
  };
  return {
    native,
    db,
    recorder,
    shutdown: recording.shutdown,
    async reopen() {
      recorder.forgetAll();
      await native.openWorkspace(path.join(root, "other"));
      await native.agentRunListOwned!({});
      const reopened = await native.openWorkspace(expectedWorkspacePath);
      profile.observeWorkspaceOpenResult?.(reopened, expectedWorkspacePath);
    },
    first,
    turn,
    scope,
    target,
    invoke,
    close,
    runs,
    related,
    blocked,
  };
}

async function openDetached(
  f: Awaited<ReturnType<typeof fixture>>,
  runId: string,
) {
  const tool = {
    executionId: randomUUID(),
    toolCallId: "call",
    argsDigest: "digest",
  };
  const name = "create_codex_entry";
  await f.recorder.appendToolCalls(runId, [
    {
      ...tool,
      name,
      canonicalArgs: { name: "場所" },
      chatMessageId: f.first.assistantMessageId,
      model: f.first.modelId,
      mainOwnedProvenanceId: "",
      capabilityState: "awaiting_approval",
      executionState: "pending",
    },
  ]);
  return f.recorder.openApproval({
    ...tool,
    runId,
    expectedVersion: 0,
    detached: true,
    interactionId: randomUUID(),
    toolName: name,
    request: "確認",
    targetBasis: null,
  });
}

it.each(["終了", "作品切替", "中断前に終了"])(
  "%s の直後に承認を開き直さず破棄して次の送信と承認を開始できる",
  async (mode) => {
    const f = await fixture();
    const { recorder, scope, invoke } = f;
    const target = { ...f.target, expectedVersion: 2 };
    await openDetached(f, target.runId);
    await recorder.recoverWorkspace({ minActivityAgeSecs: 1800 });
    expect(await invoke(interruptedStatus, scope)).toMatchObject(
      result("mastra_active"),
    );
    expect((await f.related())[1]).toMatchObject([{ status: "pending" }]);
    if (mode === "終了") {
      await f.shutdown();
      expect((await f.related())[1]).toMatchObject([{ status: "cancelled" }]);
    } else if (mode === "作品切替") {
      await recorder.interruptForSwitch("workspace_switched");
    }
    await f.reopen();
    expect(await invoke(interruptedStatus, scope)).toMatchObject(
      result("found", {
        runStatus: "interrupted",
        waitingFor: null,
        resumable: false,
      }),
    );
    expect(
      await invoke(resume, {
        ...target,
        requestId: randomUUID(),
        operationId: randomUUID(),
      }),
    ).toEqual(result("not_resumable"));
    // 引数のある承認は、閉じても依頼文と結果は残す（終端の破棄で空になる）。
    expect((await f.related())[1]).toMatchObject([
      {
        status: "cancelled",
        version: 1,
        request: "確認",
        resolution: null,
        target_basis: null,
      },
    ]);
    expect(await invoke(interruptedContent, target)).toMatchObject(
      result("found", { next: "discard" }),
    );
    expect(await f.close({ expectedVersion: 2 })).toEqual(result("discarded"));
    expect((await f.related())[1]).toMatchObject([
      {
        status: "cancelled",
        version: 1,
        request: "",
        resolution: "",
        target_basis: null,
      },
    ]);
    const next = await recorder.start(f.turn());
    if (next.kind !== "recorded") throw new Error("次の送信を開始できません");
    expect(await openDetached(f, next.runId)).toMatchObject({
      status: "running",
      version: 1,
    });
  },
);

it("終了は別の読取を待つ前に切り出した承認を閉じる", async () => {
  const f = await fixture();
  await openDetached(f, f.target.runId);
  const { promise, resolve } = deferred<string>();
  vi.spyOn(f.native, "agentRunListFinalizing").mockReturnValueOnce(promise);
  const read = f.recorder.recoverWorkspace({ minActivityAgeSecs: 1800 });
  const shutdown = f.shutdown();
  try {
    await vi.waitFor(async () =>
      expect((await f.related())[1]).toMatchObject([{ status: "cancelled" }]),
    );
  } finally {
    resolve("[]");
    await Promise.all([read, shutdown]);
  }
});

it("終了時に承認の閉鎖が失敗しても他の回は中断し、残った待ちは次の起動で閉じる", async () => {
  const f = await fixture();
  await openDetached(f, f.target.runId);
  const other = await f.recorder.start(f.turn("other"));
  if (other.kind !== "recorded") throw new Error("別の回を開始できません");
  await f.db
    .exec(`CREATE TRIGGER refuse_close BEFORE UPDATE ON agent_run_interactions
    WHEN NEW.status='cancelled' BEGIN SELECT RAISE(ABORT,'refused'); END`);
  await f.shutdown();
  expect(await f.runs()).toMatchObject([
    { run_id: f.target.runId, status: "running", version: 1 },
    { run_id: other.runId, status: "interrupted" },
  ]);
  await f.db.exec("DROP TRIGGER refuse_close");
  await f.reopen();
  expect(await f.invoke(interruptedStatus, f.scope)).toMatchObject(
    result("found", { waitingFor: null, runStatus: "interrupted" }),
  );
});

it("終了期限を過ぎて読取が終わっても新しい中断を書かない", async () => {
  const f = await fixture();
  const pending = deferred<string>();
  vi.spyOn(f.native, "agentRunListFinalizing").mockReturnValueOnce(
    pending.promise,
  );
  const interrupt = vi.spyOn(f.native, "agentRunInterrupt");
  const read = f.recorder.recoverWorkspace({ minActivityAgeSecs: 1800 });
  vi.useFakeTimers();
  try {
    const shutdown = f.shutdown();
    await vi.advanceTimersByTimeAsync(5000);
    await shutdown;
  } finally {
    vi.useRealTimers();
    pending.resolve("[]");
    await read;
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(interrupt).not.toHaveBeenCalled();
});

it("閉鎖の失敗なら旧 owner の承認を再開せず次の送信も拒む", async () => {
  const f = await fixture();
  await openDetached(f, f.target.runId);
  await f.recorder.interruptForSwitch("workspace_switched");
  await f.reopen();
  await f.db
    .exec(`CREATE TRIGGER refuse_close BEFORE UPDATE ON agent_run_interactions
    WHEN NEW.status='cancelled' BEGIN SELECT RAISE(ABORT,'refused'); END`);
  // 閉じられない承認は、続きも次の承認も出さず、作者の破棄だけ残す。
  expect(await f.invoke(interruptedStatus, f.scope)).toMatchObject(
    result("found", {
      runStatus: "interrupted",
      phase: "not_resumable",
      resumable: false,
      resumeKind: null,
    }),
  );
  expect(
    await f.invoke(resume, {
      ...f.target,
      expectedVersion: 2,
      requestId: randomUUID(),
      operationId: randomUUID(),
    }),
  ).toMatchObject(result("unavailable"));
  await f.blocked();
  expect((await f.related())[1]).toMatchObject([
    { status: "pending", version: 0 },
  ]);
  await f.db.exec("DROP TRIGGER refuse_close");
  // 回収が成功するまでは、置き換えによる開始にも進ませない。
  await expect(
    f.recorder.start({ ...f.turn(), supersede: f.target.runId }),
  ).resolves.toMatchObject({ kind: "unrecorded" });
  expect(await f.invoke(interruptedStatus, f.scope)).toMatchObject(
    result("found", { waitingFor: null }),
  );
});

it("閉鎖が残った中断の回は、続きを出さず、作者の破棄で承認ごと閉じる", async () => {
  const f = await fixture();
  await openDetached(f, f.target.runId);
  await f.recorder.interruptForSwitch("workspace_switched");
  await f.reopen();
  await f.db
    .exec(`CREATE TRIGGER refuse_close BEFORE UPDATE ON agent_run_interactions
    WHEN NEW.status='cancelled' BEGIN SELECT RAISE(ABORT,'refused'); END`);
  expect(await f.invoke(interruptedStatus, f.scope)).toMatchObject(
    result("found", {
      runStatus: "interrupted",
      resumable: false,
      resumeKind: null,
    }),
  );
  await f.db.exec("DROP TRIGGER refuse_close");
  expect(await f.close({ expectedVersion: 2 })).toEqual(result("discarded"));
  expect((await f.related())[1]).toMatchObject([{ status: "cancelled" }]);
});

it("Mastra の中断後、再開拒否を読んでも回の行と控えは変わらない", async () => {
  const f = await fixture();
  const { first, recorder, target, scope, invoke } = f;
  const save = f.db.prepare(
    "INSERT INTO chat_messages(id, session_id, role, content) VALUES (?, ?, ?, ?)",
  );
  await save.run(
    first.userMessageId,
    first.chatSessionId,
    "user",
    "保存済みの依頼",
  );
  await f.db
    .prepare(
      "INSERT INTO mastra_message_parts(message_id, parts_json) VALUES (?, ?)",
    )
    .run(
      first.userMessageId,
      JSON.stringify({ format: 2, parts: [{ type: "text", text: "控え" }] }),
    );
  const stepKey = {
    runId: target.runId,
    projectId: target.projectId,
    chatSessionId: target.chatSessionId,
    turnId: first.operationId,
    stepNumber: 1,
  };
  await f.native.memoryStepOpen({
    ...stepKey,
    sdkMessageId: first.assistantMessageId,
    calls: [
      { toolCallId: "call-read", toolName: "get_scene", args: { id: "scene" } },
    ],
    response: {
      blocks: [
        { type: "text", content: "下書き" },
        { type: "tool_use", id: "call-read" },
      ],
    },
  });
  await f.native.memoryStepFill({
    ...stepKey,
    toolCallId: "call-read",
    result: "結果",
    exposure: [],
  });
  await f.native.memoryStepClose(stepKey);

  const before = { runs: await f.runs(), related: await f.related() };
  await recorder.interrupt(first, "renderer_lost");
  const afterInterrupt = { runs: await f.runs(), related: await f.related() };
  expect(afterInterrupt.related).toEqual(before.related);
  expect(afterInterrupt.runs).toEqual(
    before.runs.map((run) => ({
      ...run,
      status: "interrupted",
      interrupt_reason: "renderer_lost",
      version: 1,
      activity_at: expect.any(String),
      updated_at: expect.any(String),
    })),
  );
  await expect(
    f.native.agentRunClaim!({
      runId: target.runId,
      expectedVersion: 1,
      requestId: randomUUID(),
      gate: { kind: "allowed" },
    }),
  ).rejects.toThrow("AGENT_RUN_NOT_RESUMABLE");
  expect(
    await invoke(resume, {
      ...target,
      requestId: randomUUID(),
      operationId: randomUUID(),
    }),
  ).toEqual(result("not_resumable"));
  expect(await invoke(interruptedStatus, scope)).toMatchObject(
    result("found", {
      originRoute: "mastra",
      resumable: false,
      resumeKind: null,
      reason: { kind: "not_resumable", code: "route_unsupported" },
    }),
  );
  expect(await invoke(interruptedContent, target)).toMatchObject(
    result("found", { next: "discard", scope: "none" }),
  );
  expect({ runs: await f.runs(), related: await f.related() }).toEqual(
    afterInterrupt,
  );
  expect(before.related[2]).toHaveLength(2);
});

it.each([null, "app_shutdown", "renderer_lost"] as const)(
  "Mastra の中断を破棄して同じ会話で次の記録を開始する (保存済み: %s)",
  async (saved) => {
    const f = await fixture();
    const { first, recorder, target, scope, invoke } = f;
    if (saved) {
      const insert = f.db.prepare(
        "INSERT INTO chat_messages(id, session_id, role, content) VALUES (?, ?, ?, ?)",
      );
      await insert.run(
        first.userMessageId,
        first.chatSessionId,
        "user",
        "依頼",
      );
      await insert.run(
        first.assistantMessageId,
        first.chatSessionId,
        "assistant",
        "返答",
      );
    }
    await recorder.interrupt(first, saved ?? "renderer_lost");
    expect(await f.runs()).toMatchObject([
      {
        run_id: target.runId,
        route: "mastra",
        status: "interrupted",
        checkpoint_step: 0,
        origin_assistant_message_id: first.assistantMessageId,
        finalizing_target_status: null,
      },
    ]);
    await f.blocked();
    expect(await invoke(interruptedStatus, scope)).toMatchObject(
      result("found", {
        phase: saved ? "saved_pending_discard" : "not_resumable",
        reason: saved
          ? { kind: "interrupt", code: saved }
          : { kind: "not_resumable", code: "route_unsupported" },
        resumable: false,
        resumeKind: null,
      }),
    );
    expect(
      await invoke(resume, {
        ...target,
        requestId: randomUUID(),
        operationId: randomUUID(),
      }),
    ).toEqual(result("not_resumable"));
    expect(await invoke(interruptedContent, target)).toEqual(
      result("found", {
        next: "discard",
        scope: "none",
        userMessage: null,
        assistantMessage: null,
      }),
    );
    const before = await f.related();
    expect(await f.close()).toEqual(result("discarded"));
    expect(await f.related()).toEqual(before);
    expect(await f.runs()).toMatchObject([
      {
        run_id: target.runId,
        status: "discarded",
        terminal_reason: "discarded_by_author",
        tool_call_ledger: "[]",
        version: 2,
      },
    ]);
    expect(await invoke(interruptedStatus, scope)).toEqual(result("none"));
    const next = f.turn();
    expect(next.operationId).not.toBe(first.operationId);
    expect(await recorder.start(next)).toMatchObject({ kind: "recorded" });
  },
);

async function openQuestion(f: Awaited<ReturnType<typeof fixture>>) {
  const { first, recorder } = f;
  const executionId = randomUUID();
  const tool = {
    id: "question",
    name: "ask_user",
    input: { question: "選択" },
  };
  expect(
    await recorder.recordResponse({
      ...first,
      executionId,
      chatMessageId: first.assistantMessageId,
      model: first.modelId,
      toolUses: [tool],
    }),
  ).toBe("recorded");
  const [{ argsDigest }] = JSON.parse(
    String((await f.runs())[0].tool_call_ledger),
  );
  await f.native.agentRunOpenQuestion!({
    runId: f.target.runId,
    expectedVersion: 0,
    executionId,
    toolCallId: tool.id,
    argsDigest,
    interactionId: randomUUID(),
    request: "選択",
  });
  recorder.forgetAll();
}

it("別の持ち主の質問待ちを、状態の読みから下限前でも破棄し、同じ会話で次の送信を開始できる", async () => {
  const f = await fixture();
  await openQuestion(f);
  await f.db
    .prepare(
      "INSERT INTO chat_messages(id, session_id, role, content) VALUES (?, ?, 'user', ?)",
    )
    .run(f.first.userMessageId, f.scope.chatSessionId, "依頼");
  await f.db
    .prepare("UPDATE agent_runs SET execution_owner=? WHERE run_id=?")
    .run(randomUUID(), f.target.runId);
  expect(await f.runs()).toMatchObject([
    { status: "waiting_user", version: 1 },
  ]);
  await f.blocked();
  // 画面と同じ順：状態を読み、破棄の釦が出る応答を受けてから、その回と版で破棄する。
  const read = await f.invoke(interruptedStatus, f.scope);
  expect(read).toMatchObject(result("found", { canDiscardUnfinished: true }));
  if (read?.ok !== true) throw new Error("状態の読みが ok ではありません");
  const found = read.value;
  if (
    !isAgentRunResumeResponse(interruptedStatus, found) ||
    found.status !== "found"
  )
    throw new Error("回の状態の応答が想定の形ではありません");
  const { runId, version } = found;
  expect(runId).toBe(f.target.runId);
  expect(await f.close({ runId, expectedVersion: version })).toEqual(
    result("discarded"),
  );
  expect(await f.runs()).toMatchObject([
    { status: "discarded", terminal_reason: "discarded_by_author", version: 2 },
  ]);
  expect(await f.invoke(interruptedStatus, f.scope)).toEqual(result("none"));
  expect(await f.recorder.start(f.turn())).toMatchObject({ kind: "recorded" });
});

it.each(["waiting_user", "finalizing"])(
  "Mastra の %s がある会話では開始と破棄を拒む",
  async (status) => {
    const f = await fixture();
    const { first, recorder } = f;
    if (status === "finalizing") {
      await recorder.beginFinalizing(
        first,
        "completed",
        first.assistantMessageId,
      );
    } else {
      await openQuestion(f);
    }
    const before = await f.runs();
    expect(before).toMatchObject([
      { status, version: f.target.expectedVersion },
    ]);
    const related = await f.related();
    await f.blocked();
    expect(await f.close()).toEqual(result("conflict"));
    expect(await f.runs()).toEqual(before);
    expect(await f.related()).toEqual(related);
  },
);

it("Mastra の破棄は会話・プロジェクト・版・状態を照合し、別の会話の開始を妨げない", async () => {
  const f = await fixture();
  const { recorder, first } = f;
  const unchanged = async (changes: object, status: string) => {
    const before = await f.runs();
    const related = await f.related();
    expect(await f.close(changes)).toEqual(result(status));
    expect(await f.runs()).toEqual(before);
    expect(await f.related()).toEqual(related);
  };
  await f.blocked();
  await unchanged({ expectedVersion: 0 }, "conflict");
  expect(
    await recorder.recordResponse({
      ...first,
      executionId: randomUUID(),
      chatMessageId: first.assistantMessageId,
      model: first.modelId,
      toolUses: [
        { id: "call", name: "create_foreshadow", input: { title: "試験" } },
      ],
    }),
  ).toBe("recorded");
  await recorder.interrupt(first, "renderer_lost");
  expect((await f.runs())[0].tool_call_ledger).not.toBe("[]");
  await unchanged({ chatSessionId: "other" }, "refused");
  await unchanged({ projectId: "other" }, "refused");
  await unchanged({ expectedVersion: 0 }, "conflict");
  const other = f.turn("other");
  const started = await recorder.start(other);
  if (started.kind !== "recorded") throw new Error("別の会話を開始できません");
  const completed = await recorder.finishWithoutMessages(other, "completed");
  expect(completed).toMatchObject({ status: "completed" });
  await unchanged(
    {
      runId: started.runId,
      chatSessionId: "other",
      expectedVersion: completed!.version,
    },
    "conflict",
  );
});
