import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { assertQueuedWorkspaceRefusal } from "./workspace-queue-helper.mjs";

const { Backend } = createRequire(import.meta.url)("../grimodex-node.node");
const startPayload = {
  runId: "run-1",
  projectId: "default-project",
  chatSessionId: "session-1",
  turnId: "turn-1",
  route: "legacy",
  originUserMessageId: "user-message-1",
  modelProviderId: "fixture-provider",
  modelId: "fixture-model",
  endpointHash: "fixture-endpoint-hash",
};
const { runId, projectId, chatSessionId, originUserMessageId } = startPayload;
const interaction = {
  runId,
  interactionId: "interaction-1",
  expectedVersion: 0,
  executionId: "execution-1",
  toolCallId: "tool-call-1",
  argsDigest: "fixture-args-hash",
};
const runState = (version, status) => ({ runId, version, status });
const ledgerEntry = {
  executionId: interaction.executionId,
  toolCallId: interaction.toolCallId,
  name: "ask_user",
  canonicalArgs: {},
  argsDigest: interaction.argsDigest,
  chatMessageId: "assistant-message-1",
  mainOwnedProvenanceId: "",
  model: startPayload.modelId,
  capabilityState: "not_issued",
  executionState: "pending",
};

function tempRoot() {
  return mkdtempSync(join(tmpdir(), "grimodex-node-agent-runs-"));
}

// Native はこのプロセスで DB を開いている。同じプロセスで別の SQLite（node:sqlite）が
// 同じ file を開閉すると POSIX の lock が外れ、WAL の共有メモリが切り詰められて SIGBUS で
// 落ちる。直接の読みは別のプロセスで行う。
function readStoredAuditExecutionIds(root, runId) {
  return readStoredJson(
    root,
    runId,
    "SELECT audit_execution_ids AS value FROM agent_runs WHERE run_id = ?",
  );
}

function readStoredJson(root, runId, query) {
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    const row = db
      .prepare(process.argv[3])
      .get(process.argv[2]);
    db.close();
    process.stdout.write(row.value);
  `;
  const stored = execFileSync(
    process.execPath,
    [
      "--no-warnings",
      "-e",
      script,
      join(root, "workspace", "grimodex.db"),
      runId,
      query,
    ],
    { encoding: "utf8" },
  );
  return JSON.parse(stored);
}

async function openWorkspace(t, root = tempRoot()) {
  const backend = new Backend(join(root, "app-data"));
  t.after(async () => {
    const shutdown = JSON.parse(await backend.shutdownWorkspaceLifecycle());
    assert.equal(shutdown.status, "closed");
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      // The Backend can still hold the owner file open on Windows.
      if (process.platform !== "win32" || error?.code !== "EPERM") throw error;
    }
  });
  const workspace = join(root, "workspace");
  await backend.openWorkspace(workspace);
  await backend.dbExecute(
    "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
    [chatSessionId, projectId, "AgentRun fixture"],
    "run",
  );
  await backend.dbExecute(
    "INSERT INTO chat_messages (id, session_id, role, content) VALUES (?, ?, ?, ?)",
    [originUserMessageId, chatSessionId, "user", "Draft an outline."],
    "run",
  );
  return backend;
}

async function withOwnerProcess(
  root,
  method,
  payload,
  check,
  run = startPayload,
  toolCalls = [],
  followUps = [],
) {
  // The owner file stays open for the Backend's lifetime. Process exit releases it deterministically.
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import { createRequire } from "node:module";
    process.on("disconnect", () => process.exit(0));
    const { Backend } = createRequire(${JSON.stringify(import.meta.url)})("../grimodex-node.node");
    const backend = new Backend(${JSON.stringify(join(root, "owner-app-data"))});
    await backend.openWorkspace(${JSON.stringify(join(root, "workspace"))});
    const input = ${JSON.stringify(run)};
    await backend.agentRunStart(input);
    const entries = ${JSON.stringify(toolCalls)};
    if (entries.length) await backend.agentRunAppendToolCalls({ runId: input.runId, entries });
    const run = await backend[${JSON.stringify(method)}](${JSON.stringify(payload)});
    for (const [name, request] of ${JSON.stringify(followUps)}) await backend[name](request);
    process.send(JSON.parse(run));
  `,
    ],
    { stdio: ["ignore", "inherit", "inherit", "ipc"], timeout: 60_000 },
  );
  const exited = once(child, "exit");
  try {
    const [ready] = await Promise.race([once(child, "message"), exited]);
    await check(ready);
  } finally {
    if (child.connected) child.disconnect();
    await exited;
  }
  assert.deepEqual(await exited, [0, null]);
}

test("sessionWorkMain excludes approval waits and closes only stale links", async (t) => {
  const backend = await openWorkspace(t);
  const call = async (op, args = {}) =>
    JSON.parse(
      await backend.sessionWorkMain({ projectId, chatSessionId, op, ...args }),
    );
  for (const op of ["proposal_candidate", "resolve_stale_approval_links"]) {
    await assert.rejects(call(op, { planId: "foreign" }), /invalid-input/);
    await assert.rejects(call(op, { projectId: "foreign" }), /not-found/);
  }
  assert.equal(await call("proposal_candidate"), null);
  const taskId = "task";
  await call("update_plan_agent", {
    update: {
      kind: "add_tasks",
      planId: "plan",
      tasks: [{ taskId, title: "T", expectsWrite: true }],
    },
  });
  await call("set_task_status_agent", {
    taskId,
    expectedTaskVersion: 0,
    status: "in_progress",
  });
  await call("record_task_link", {
    taskId,
    kind: "tool_call",
    refId: interaction.interactionId,
    effect: "mutate",
    outcome: "pending_approval",
  });
  assert.deepEqual(await call("proposal_candidate"), { taskId: null });
  assert.equal(await call("resolve_stale_approval_links"), 1);
  assert.equal(await call("resolve_stale_approval_links"), 0);
  assert.deepEqual(await call("proposal_candidate"), { taskId });
});

test("a queued AgentRun cannot attach its operation to a replacement workspace", async (t) => {
  const root = tempRoot();
  const backend = await openWorkspace(t, root);
  const source = join(root, "workspace");
  const target = join(root, "target");
  await backend.openWorkspace(target);
  await backend.dbExecute(
    "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
    [chatSessionId, projectId, "Second workspace"],
    "run",
  );
  await backend.openWorkspace(source);
  await assertQueuedWorkspaceRefusal(backend, target, () =>
    backend.agentRunStart(startPayload),
  );
  assert.equal(
    JSON.parse(
      await backend.agentRunGetUnfinishedForSession({ chatSessionId }),
    ),
    null,
  );
  assert.deepEqual(
    JSON.parse(await backend.agentRunStart(startPayload)),
    runState(0, "running"),
  );
  await assertQueuedWorkspaceRefusal(backend, source, () =>
    backend.agentRunGetStatus({ runId }),
  );
  assert.equal(JSON.parse(await backend.agentRunGetStatus({ runId })), null);
  await backend.openWorkspace(target);
  assert.equal(
    JSON.parse(await backend.agentRunGetStatus({ runId })).status,
    "running",
  );
});

test("AgentRun の初期チェックポイントを検証して開始と同時に保存する", async (t) => {
  const backend = await openWorkspace(t);
  const marker = "エラーに出さないチェックポイント本文";
  const checkpoint = { body: marker };
  const digest = "fixture-checkpoint-digest";
  for (const initialCheckpoint of [
    marker,
    null,
    [checkpoint, digest],
    { checkpoint },
    { checkpoint, digest, unexpected: true },
    { checkpoint: marker, digest },
  ]) {
    await assert.rejects(
      backend.agentRunStart({ ...startPayload, initialCheckpoint }),
      (error) => {
        assert.match(error.message, /AGENT_RUN_CHECKPOINT_INVALID/);
        assert.equal(error.message.includes(marker), false);
        assert.equal(error.message.includes(digest), false);
        return true;
      },
    );
  }
  assert.equal(JSON.parse(await backend.agentRunGetStatus({ runId })), null);
  assert.deepEqual(
    JSON.parse(
      await backend.agentRunStart({
        ...startPayload,
        initialCheckpoint: { checkpoint, digest },
      }),
    ),
    runState(0, "running"),
  );
  assert.deepEqual(
    JSON.parse(await backend.agentRunReadResumeState({ runId })),
    {
      ...runState(0, "running"),
      ownedByCaller: true,
      checkpointStep: 1,
      checkpointDigest: digest,
      checkpoint,
      ledger: [],
    },
  );
});

test("AgentRun の停止の起点は引数を厳密に検証し起点だけを返す", async (t) => {
  const root = tempRoot();
  const backend = await openWorkspace(t, root);
  const lockDir = join(root, "workspace", ".grimodex", "agent-run-owners");
  const read = { runId, minActivityAgeSecs: 0 };
  const marker = "エラーに出さない引数の値";
  for (const payload of [
    { runId },
    { ...read, minActivityAgeSecs: -1 },
    { ...read, minActivityAgeSecs: 0.5 },
    { ...read, minActivityAgeSecs: marker },
    { ...read, owner: marker },
    [runId, 0],
  ]) {
    await assert.rejects(
      backend.agentRunReadFinalizingOrigin(payload),
      (error) => {
        assert.match(error.message, /AgentRun の読み取り引数が不正です/);
        assert.equal(error.message.includes(marker), false);
        return true;
      },
    );
  }
  await assert.rejects(
    backend.agentRunReadFinalizingOrigin(read),
    /AGENT_RUN_NOT_FOUND/,
  );
  assert.equal(existsSync(lockDir), false);

  const origin = {
    user: {
      id: originUserMessageId,
      content: "依頼文",
      createdAt: "1",
      mentionedSceneIds: [],
    },
    assistant: { id: "assistant-message-1", createdAt: "2" },
  };
  await backend.agentRunStart({
    ...startPayload,
    initialCheckpoint: {
      checkpoint: { v: 1, origin, turn: { marker } },
      digest: "fixture-checkpoint-digest",
    },
  });
  await backend.agentRunBeginFinalizing({
    runId,
    expectedStatus: "running",
    version: 0,
    target: "user_stop",
    assistantMessageId: origin.assistant.id,
  });
  const files = readdirSync(lockDir);
  assert.deepEqual(
    JSON.parse(
      await backend.agentRunReadFinalizingOrigin({
        ...read,
        minActivityAgeSecs: 86_400,
      }),
    ),
    { runId, version: 1, origin },
  );
  assert.deepEqual(readdirSync(lockDir), files);
});

test("AgentRun は他のプロセスのロックが解放され活動下限に達した停止の起点を返す", async (t) => {
  const root = tempRoot();
  const observer = await openWorkspace(t, root);
  const origin = {
    user: {
      id: originUserMessageId,
      content: "依頼文",
      createdAt: "1",
      mentionedSceneIds: [],
    },
    assistant: { id: "assistant-message-1", createdAt: "2" },
  };
  await withOwnerProcess(
    root,
    "agentRunBeginFinalizing",
    {
      runId,
      expectedStatus: "running",
      version: 0,
      target: "user_stop",
      assistantMessageId: origin.assistant.id,
    },
    async (ready) => {
      assert.deepEqual(ready, runState(1, "finalizing"));
      await assert.rejects(
        observer.agentRunReadFinalizingOrigin({ runId, minActivityAgeSecs: 0 }),
        /AGENT_RUN_OWNER_LOCK_BUSY/,
      );
    },
    {
      ...startPayload,
      initialCheckpoint: {
        checkpoint: { v: 1, origin },
        digest: "fixture-checkpoint-digest",
      },
    },
  );

  const read = { runId, minActivityAgeSecs: 86_400 };
  await assert.rejects(
    observer.agentRunReadFinalizingOrigin(read),
    /AGENT_RUN_ACTIVITY_TOO_RECENT/,
  );
  // SQLite の時刻で、最後の活動を下限の秒数だけ過去にずらす。
  execFileSync(process.execPath, [
    "--no-warnings",
    "-e",
    `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      const { changes } = db
        .prepare("UPDATE agent_runs SET activity_at=datetime('now', ?) WHERE run_id=?")
        .run(process.argv[2], process.argv[3]);
      db.close();
      if (changes !== 1) throw new Error("活動時刻を更新できませんでした");
    `,
    join(root, "workspace", "grimodex.db"),
    `-${read.minActivityAgeSecs} seconds`,
    runId,
  ]);
  assert.deepEqual(
    JSON.parse(await observer.agentRunReadFinalizingOrigin(read)),
    {
      runId,
      version: 1,
      origin,
    },
  );
});

test("AgentRun の概要と再開状態を Native owner で読む", async (t) => {
  const root = tempRoot();
  const backend = await openWorkspace(t, root);
  const lockDir = join(root, "workspace", ".grimodex", "agent-run-owners");
  assert.equal(JSON.parse(await backend.agentRunGetRunView({ runId })), null);
  await assert.rejects(
    backend.agentRunReadResumeState({ runId }),
    /AGENT_RUN_NOT_FOUND/,
  );
  assert.equal(existsSync(lockDir), false);

  await backend.agentRunStart(startPayload);
  const checkpoint = { body: "チェックポイントの印" };
  const digest = "fixture-checkpoint-digest";
  await backend.agentRunWriteCheckpoint({ runId, step: 1, checkpoint, digest });
  await backend.agentRunAppendToolCalls({ runId, entries: [ledgerEntry] });
  const request = "質問文の印";
  await backend.agentRunOpenQuestion({ ...interaction, request });
  const status = JSON.parse(await backend.agentRunGetStatus({ runId }));
  const view = await backend.agentRunGetRunView({ runId });
  assert.equal(view.includes(checkpoint.body), false);
  assert.equal(view.includes(request), false);
  const runView = JSON.parse(view);
  assert.deepEqual(runView, {
    ...status,
    turnId: startPayload.turnId,
    route: "legacy",
    mastraMemoryTurn: false,
    originUserMessageId,
    originAssistantMessageId: null,
    modelProviderId: startPayload.modelProviderId,
    modelId: startPayload.modelId,
    endpointHash: startPayload.endpointHash,
    activityAt: runView.activityAt,
    createdAt: runView.createdAt,
    finalizingTargetStatus: null,
    checkpointStep: 1,
    checkpointBytes: Buffer.byteLength(JSON.stringify(checkpoint)),
    ledgerEntryCount: 1,
    pending: {
      kind: "user_question",
      interactionId: interaction.interactionId,
      version: 0,
    },
  });
  assert.equal(runView.ownedByCaller, true);
  assert.deepEqual(
    JSON.parse(await backend.agentRunReadResumeState({ runId })),
    {
      ...runState(1, "waiting_user"),
      ownedByCaller: true,
      checkpointStep: 1,
      checkpointDigest: digest,
      checkpoint,
      ledger: [ledgerEntry],
    },
  );

  const secret = "引数の値の印";
  for (const read of ["agentRunGetRunView", "agentRunReadResumeState"]) {
    for (const payload of [
      { runId, owner: secret },
      { runId: [secret] },
      [secret],
    ]) {
      await assert.rejects(backend[read](payload), (error) => {
        assert.match(error.message, /AgentRun の読み取り引数が不正です/);
        assert.equal(error.message.includes(secret), false);
        return true;
      });
    }
  }

  // 本文を壊す試験用の書込みは Native の SQLite 接続と別プロセスで行う。
  execFileSync(process.execPath, [
    "--no-warnings",
    "-e",
    `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      db.prepare("UPDATE agent_runs SET checkpoint=? WHERE run_id=?")
        .run("壊れた本文の印", process.argv[2]);
      db.close();
    `,
    join(root, "workspace", "grimodex.db"),
    runId,
  ]);
  await assert.rejects(backend.agentRunReadResumeState({ runId }), (error) => {
    assert.match(error.message, /AGENT_RUN_CHECKPOINT_INVALID/);
    assert.equal(error.message.includes("壊れた本文の印"), false);
    assert.equal(error.message.includes(runId), false);
    return true;
  });
  await backend.agentRunAnswer({
    runId,
    interactionId: interaction.interactionId,
    runVersion: 1,
    interactionVersion: 0,
    resolution: "回答",
  });
  await backend.agentRunFinishWithoutMessages({
    runId,
    expectedVersion: 2,
    target: "user_stop",
  });
  await assert.rejects(
    backend.agentRunReadResumeState({ runId }),
    /AGENT_RUN_TERMINAL/,
  );
  assert.equal(
    JSON.parse(await backend.agentRunGetRunView({ runId })).status,
    "cancelled",
  );
});

test("AgentRun の他 owner の実行中の再開状態を拒否する", async (t) => {
  const root = tempRoot();
  const observer = await openWorkspace(t, root);
  await withOwnerProcess(root, "agentRunGetStatus", { runId }, async () => {
    const lockDir = join(root, "workspace", ".grimodex", "agent-run-owners");
    const before = readdirSync(lockDir);
    const view = JSON.parse(await observer.agentRunGetRunView({ runId }));
    assert.equal(view.ownedByCaller, false);
    await assert.rejects(
      observer.agentRunReadResumeState({ runId }),
      /AGENT_RUN_OWNER_MISMATCH/,
    );
    assert.deepEqual(readdirSync(lockDir), before);
  });
});

test("AgentRun starts, answers a question, and completes finalization", async (t) => {
  const backend = await openWorkspace(t);
  const assistantMessageId = "assistant-message-1";
  const started = JSON.parse(
    await backend.agentRunStart({
      ...startPayload,
      originAssistantMessageId: assistantMessageId,
    }),
  );
  assert.deepEqual(started, runState(0, "running"));

  const questionPayload = {
    ...interaction,
    expectedVersion: started.version,
    request: "Which scene should the outline cover?",
  };
  await assert.rejects(
    backend.agentRunOpenQuestion(questionPayload),
    /AGENT_RUN_UNKNOWN_TOOL_CALL_ID/,
  );
  await backend.agentRunAppendToolCalls({ runId, entries: [ledgerEntry] });
  await assert.rejects(
    backend.agentRunOpenQuestion({ ...questionPayload, argsDigest: "wrong" }),
    /AGENT_RUN_TOOL_CALL_MISMATCH/,
  );
  const question = JSON.parse(
    await backend.agentRunOpenQuestion(questionPayload),
  );
  assert.deepEqual(question, {
    ...runState(1, "waiting_user"),
    interactionVersion: 0,
  });
  await assert.rejects(
    backend.agentRunFinishWithoutMessages({
      runId,
      expectedVersion: question.version,
      target: "user_stop",
    }),
    /AGENT_RUN_VERSION_OR_STATUS_MISMATCH/,
  );

  const answerPayload = {
    runId,
    runVersion: question.version,
    interactionId: interaction.interactionId,
    interactionVersion: question.interactionVersion,
    resolution: "The opening scene.",
  };
  const answered = JSON.parse(await backend.agentRunAnswer(answerPayload));
  assert.deepEqual(answered, runState(2, "running"));
  await assert.rejects(
    backend.agentRunAnswer(answerPayload),
    /AGENT_RUN_VERSION_OR_STATUS_MISMATCH/,
  );

  const begin = {
    runId,
    expectedStatus: answered.status,
    version: answered.version,
    target: "completed",
    assistantMessageId,
  };
  await assert.rejects(
    backend.agentRunBeginFinalizing({ ...begin, assistantMessageId: "wrong" }),
    /AGENT_RUN_ASSISTANT_MESSAGE_ID_MISMATCH/,
  );
  const finalizing = JSON.parse(await backend.agentRunBeginFinalizing(begin));
  assert.deepEqual(finalizing, runState(3, "finalizing"));
  assert.deepEqual(JSON.parse(await backend.agentRunListFinalizing({})), [
    {
      runId,
      targetStatus: "completed",
      targetReason: "completed",
      originUserMessageId,
      originAssistantMessageId: assistantMessageId,
      version: finalizing.version,
      ownedByCaller: true,
    },
  ]);
  const finalizingStatus = JSON.parse(
    await backend.agentRunGetStatus({ runId }),
  );
  assert.equal(finalizingStatus.ownedByCaller, true);
  assert.deepEqual(
    JSON.parse(
      await backend.agentRunGetUnfinishedForSession({ chatSessionId }),
    ),
    finalizingStatus,
  );

  await backend.dbExecute(
    "INSERT INTO chat_messages (id, session_id, role, content) VALUES (?, ?, ?, ?)",
    [assistantMessageId, chatSessionId, "assistant", "Opening scene outline"],
    "run",
  );
  const completed = JSON.parse(
    await backend.agentRunFinishFinalizing({
      runId,
      version: finalizing.version,
    }),
  );
  assert.deepEqual(completed, runState(4, "completed"));
  const status = JSON.parse(await backend.agentRunGetStatus({ runId }));
  assert.equal(status.terminalReason, "completed");
  assert.equal(status.version, completed.version);
  assert.equal(status.status, completed.status);
  assert.equal(Object.hasOwn(status, "executionOwner"), false);
});

test("AgentRun binds pending approval to the latest ledger entry and returns its versions", async (t) => {
  const backend = await openWorkspace(t);
  await backend.agentRunStart(startPayload);
  const targetBasis = [
    { sourceKind: "codex", sourceId: "entry-1", version: "rev-1" },
  ];
  const toolName = "codex_update";
  const newerExecutionId = "execution-2";
  for (const executionId of [interaction.executionId, newerExecutionId]) {
    await backend.agentRunAppendToolCalls({
      runId,
      entries: [{ ...ledgerEntry, name: toolName, executionId }],
    });
  }
  const approvalPayload = {
    ...interaction,
    toolName,
    request: "Update this Codex entry?",
    targetBasis,
  };
  await assert.rejects(
    backend.agentRunOpenApproval(approvalPayload),
    /AGENT_RUN_TOOL_CALL_EXECUTION_MISMATCH/,
  );
  const latestApproval = { ...approvalPayload, executionId: newerExecutionId };
  for (const mismatch of [
    { toolName: "other_tool" },
    { argsDigest: "wrong" },
  ]) {
    await assert.rejects(
      backend.agentRunOpenApproval({ ...latestApproval, ...mismatch }),
      /AGENT_RUN_TOOL_CALL_MISMATCH/,
    );
  }
  const approval = JSON.parse(
    await backend.agentRunOpenApproval(latestApproval),
  );
  assert.deepEqual(approval, {
    ...runState(1, "waiting_approval"),
    interactionVersion: 0,
  });
  await assert.rejects(
    backend.agentRunFinishWithoutMessages({
      runId,
      expectedVersion: approval.version,
      target: "user_stop",
    }),
    /AGENT_RUN_VERSION_OR_STATUS_MISMATCH/,
  );
  assert.deepEqual(
    JSON.parse(await backend.agentRunGetPendingApproval({ runId })),
    {
      interactionId: interaction.interactionId,
      interactionVersion: approval.interactionVersion,
      executionId: newerExecutionId,
      toolCallId: interaction.toolCallId,
      toolName,
      argsDigest: interaction.argsDigest,
      targetBasis,
    },
  );
  await assert.rejects(
    backend.agentRunAppendToolCalls({
      runId,
      entries: [{ ...ledgerEntry, executionId: "execution-3" }],
    }),
    /AGENT_RUN_PENDING_INTERACTION_EXISTS/,
  );
  const decided = JSON.parse(
    await backend.agentRunDecideApproval({
      runId,
      runVersion: approval.version,
      interactionId: interaction.interactionId,
      interactionVersion: approval.interactionVersion,
      decision: "approved",
    }),
  );
  assert.deepEqual(decided, runState(2, "running"));
  assert.equal(
    JSON.parse(await backend.agentRunGetPendingApproval({ runId })),
    null,
  );
});

test("AgentRun の切り出した承認判断は平坦な入力を受け付け、未知の欄を拒む", async (t) => {
  const backend = await openWorkspace(t);
  await backend.agentRunStart({ ...startPayload, route: "mastra" });
  const toolName = "codex_update";
  await backend.agentRunAppendToolCalls({
    runId,
    entries: [
      { ...ledgerEntry, name: toolName, capabilityState: "awaiting_approval" },
    ],
  });
  const opened = JSON.parse(
    await backend.agentRunOpenDetachedApproval({
      ...interaction,
      toolName,
      request: "Update this Codex entry?",
    }),
  );
  const payload = {
    runId,
    runVersion: opened.version,
    interactionId: interaction.interactionId,
    interactionVersion: opened.interactionVersion,
    executionId: interaction.executionId,
    toolCallId: interaction.toolCallId,
    decision: "approved",
  };
  await assert.rejects(
    backend.agentRunDecideDetachedApproval({ ...payload, owner: "caller" }),
    /unknown field `owner`/,
  );
  assert.deepEqual(
    JSON.parse(await backend.agentRunDecideDetachedApproval(payload)),
    runState(2, "running"),
  );
  assert.equal(
    JSON.parse(await backend.agentRunGetPendingApproval({ runId })),
    null,
  );
});

test("AgentRun interrupts and claims with the Native owner", async (t) => {
  const backend = await openWorkspace(t);
  await backend.agentRunStart(startPayload);
  await assert.rejects(
    backend.agentRunRecover({ finalizingEvidence: [] }),
    /missing field `minActivityAgeSecs`/,
  );
  assert.deepEqual(
    JSON.parse(
      await backend.agentRunRecover({
        minActivityAgeSecs: 0,
        finalizingEvidence: [],
      }),
    ),
    [],
  );
  const interrupted = JSON.parse(
    await backend.agentRunInterrupt({
      runId,
      expectedStatus: "running",
      version: 0,
      reason: "renderer_lost",
    }),
  );
  assert.deepEqual(interrupted, runState(1, "interrupted"));
  await assert.rejects(
    backend.agentRunAppendToolCalls({ runId, entries: [ledgerEntry] }),
    /AGENT_RUN_VERSION_OR_STATUS_MISMATCH/,
  );

  const claimPayload = {
    runId,
    expectedVersion: interrupted.version,
    requestId: "claim-1",
    gate: { kind: "allowed" },
  };
  await assert.rejects(
    backend.agentRunClaim({
      ...claimPayload,
      gate: { kind: "allowed", extra: 1 },
    }),
    /unknown field `extra`/,
  );
  const claimed = JSON.parse(await backend.agentRunClaim(claimPayload));
  assert.deepEqual(claimed, runState(2, "running"));
  assert.deepEqual(
    JSON.parse(await backend.agentRunClaim(claimPayload)),
    claimed,
  );
});

test("AgentRun reads the unfinished run by session", async (t) => {
  const backend = await openWorkspace(t);
  const read = async () =>
    JSON.parse(
      await backend.agentRunGetUnfinishedForSession({ chatSessionId }),
    );
  assert.equal(await read(), null);
  await backend.agentRunStart(startPayload);
  assert.deepEqual(
    await read(),
    JSON.parse(await backend.agentRunGetStatus({ runId })),
  );
  await backend.agentRunInterrupt({
    runId,
    expectedStatus: "running",
    version: 0,
    reason: "renderer_lost",
  });
  assert.deepEqual(
    await read(),
    JSON.parse(await backend.agentRunGetStatus({ runId })),
  );
  await backend.agentRunDiscard({ runId, version: 1 });
  assert.equal(await read(), null);
  await assert.rejects(
    backend.agentRunGetUnfinishedForSession({
      chatSessionId,
      owner: "caller-owner",
    }),
    /unknown field `owner`/,
  );
});

const memoryRun = { ...startPayload, route: "mastra", mastraMemoryTurn: true };
test("N-API: 読めない控えの破棄には処理結果が付く", async (t) => {
  const root = tempRoot();
  const backend = await openWorkspace(t, root);
  await backend.agentRunStart(incrementalRun);
  await backend.agentRunInterrupt({
    runId,
    expectedStatus: "running",
    version: 0,
    reason: "renderer_lost",
  });
  execFileSync(process.execPath, [
    "--no-warnings",
    "-e",
    `
    const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
    db.prepare("UPDATE agent_runs SET checkpoint_digest='invalid' WHERE run_id=?").run(process.argv[2]);
    db.close();
  `,
    join(root, "workspace", "grimodex.db"),
    runId,
  ]);
  assert.deepEqual(
    JSON.parse(await backend.agentRunDiscard({ runId, version: 1 })),
    {
      ...runState(2, "discarded"),
      messageCleanupIncomplete: true,
    },
  );
});

const stepKey = {
  runId,
  projectId,
  chatSessionId,
  turnId: startPayload.turnId,
  stepNumber: 1,
};
const memoryStep = {
  ...stepKey,
  sdkMessageId: "sdk-assistant",
  calls: [
    {
      toolCallId: "call-read",
      toolName: "get_scene",
      args: { id: "scene" },
      result: "Scene read result",
      sourceBasis: [{ sourceKind: "scene", sourceId: "scene", version: "1" }],
    },
  ],
};
const stepReceipt = {
  runId,
  stepNumber: 1,
  sdkMessageId: memoryStep.sdkMessageId,
};

const incrementalRun = {
  ...memoryRun,
  originAssistantMessageId: memoryStep.sdkMessageId,
  initialCheckpoint: {
    checkpoint: {
      format: "mastra-resume-1",
      origin: {
        request: "private-request",
        activeSceneId: null,
        effectiveSceneId: "scene",
        language: "ja",
        limits: { tokenBudget: 20000, maxToolCalls: 12, maxUserQuestions: 8 },
        injectedItems: [],
      },
    },
    digest: "input-digest",
  },
};
const memoryKey = { runId, turnId: memoryRun.turnId };
const assistant = (id) => ({
  id,
  threadId: chatSessionId,
  role: "assistant",
  createdAt: "2026-11-29T00:00:00Z",
  content: { format: 2, parts: [{ type: "reasoning", reasoning: "later" }] },
});

for (const discard of [false, true]) {
  for (const next of [false, true]) {
    test(`N-API: 記憶の保存と更新の対象（${discard ? "破棄" : "停止"}、${next ? "次の回" : "直後"}）`, async (t) => {
      const root = tempRoot();
      const backend = await openWorkspace(t, root);
      await backend.agentRunStart(memoryRun);
      const saved = assistant("late-save");
      const updated = assistant("late-update");
      const write = async (payload) =>
        JSON.parse(await backend.memoryMessageWrite(payload));
      const save = { operation: "save", ...memoryKey, messages: [saved] };
      const update = {
        operation: "update",
        messages: [{ id: updated.id, content: updated.content }],
      };
      const initial = await write({ ...save, messages: [saved, updated] });
      assert.deepEqual(
        initial.messages.map((m) => m.id),
        [saved.id, updated.id],
      );
      assert.equal("refusedNewMessages" in initial, false);
      if (discard) {
        await backend.agentRunInterrupt({
          runId,
          version: 0,
          expectedStatus: "running",
          reason: "renderer_lost",
        });
        await backend.agentRunDiscard({ runId, version: 1 });
      } else {
        await backend.agentRunFinishWithoutMessages({
          runId,
          expectedVersion: 0,
          target: "user_stop",
        });
      }
      const nextKey = { runId: "next-run", turnId: "next-turn" };
      const peer = { runId: "peer", turnId: "peer-turn" };
      if (next) {
        await backend.agentRunStart({ ...memoryRun, ...nextKey });
        await backend.dbExecute(
          "INSERT INTO chat_sessions(id,project_id,title) VALUES ('peer',?,'Other')",
          [projectId],
          "run",
        );
        await backend.agentRunStart({
          ...memoryRun,
          ...peer,
          chatSessionId: "peer",
          originUserMessageId: "peer-user",
        });
      }
      const result = await write(save);
      const patched = await write(update);
      if (discard) {
        assert.deepEqual(result, { messages: [], refusedNewMessages: 1 });
        assert.deepEqual(patched, []);
        assert.deepEqual(
          readStoredJson(
            root,
            "late-%",
            `WITH pattern(p) AS (VALUES (?)) SELECT json_array(
          (SELECT count(*) FROM chat_messages WHERE id LIKE (SELECT p FROM pattern)),
          (SELECT count(*) FROM mastra_message_parts WHERE message_id LIKE (SELECT p FROM pattern))
        ) AS value`,
          ),
          [0, 0],
        );
      } else {
        assert.equal("refusedNewMessages" in result, false);
        assert.deepEqual(result.messages[0].content, saved.content);
        assert.deepEqual(patched[0].content, updated.content);
      }
      assert.deepEqual(await write({ ...save, messages: [assistant("new")] }), {
        messages: [],
        refusedNewMessages: 1,
      });
      if (next) {
        const other = await write({
          ...save,
          ...peer,
          messages: [{ ...assistant("other"), threadId: "peer" }],
        });
        assert.equal(other.messages[0].id, "other");
        await backend.agentRunFinishWithoutMessages({
          runId: peer.runId,
          expectedVersion: 0,
          target: "completed",
        });
        await backend.agentRunStart({
          ...memoryRun,
          runId: "peer-next",
          turnId: "peer-next",
          chatSessionId: "peer",
          originUserMessageId: "peer-next-user",
        });
        const current = await write({
          ...save,
          ...nextKey,
          messages: [assistant("current")],
        });
        assert.equal(current.messages[0].id, "current");
        assert.deepEqual(
          readStoredJson(
            root,
            nextKey.runId,
            "SELECT checkpoint AS value FROM agent_runs WHERE run_id=?",
          ).writtenMessageIds,
          ["current"],
        );
        await backend.agentRunFinishWithoutMessages({
          runId: nextKey.runId,
          expectedVersion: 0,
          target: "completed",
        });
        await backend.agentRunStart({
          ...memoryRun,
          runId: "third",
          turnId: "third-turn",
        });
      }
    });
  }
}

test("N-API: 鍵なしの新規保存は拒み、鍵は対で受け、所有者は Native が決める", async (t) => {
  const root = tempRoot();
  const backend = await openWorkspace(t, root);
  const save = { operation: "save", messages: [assistant("ordinary")] };
  for (const key of [
    { runId },
    { turnId: memoryKey.turnId },
    { runId: null },
    { turnId: null },
    { ...memoryKey, owner: "caller" },
  ]) {
    await assert.rejects(backend.memoryMessageWrite({ ...save, ...key }));
  }
  assert.deepEqual(JSON.parse(await backend.memoryMessageWrite(save)), {
    messages: [],
    refusedNewMessages: 1,
  });
  const locks = join(root, "workspace", ".grimodex", "agent-run-owners");
  assert.equal(existsSync(locks) && readdirSync(locks).length > 0, false);
  await backend.agentRunStart(memoryRun);
  const saved = JSON.parse(
    await backend.memoryMessageWrite({ ...save, ...memoryKey }),
  );
  assert.equal(saved.messages[0].id, "ordinary");
  assert.equal("refusedNewMessages" in saved, false);
  const owners = readdirSync(locks);
  const content = {
    format: 2,
    parts: [{ type: "text", text: "private-body" }],
  };
  const requests = [
    save,
    {
      operation: "save",
      messages: [{ ...assistant("known"), previouslyStored: true }],
    },
    {
      operation: "save",
      ...memoryKey,
      messages: [
        { ...assistant("ordinary"), content },
        { ...assistant("injected"), role: "user", isInjected: true },
        { ...assistant("unsupported"), role: "tool" },
        {
          ...assistant("marker"),
          content: {
            format: 2,
            parts: [
              {
                type: "data-om-observation-start",
                data: { recordId: "missing" },
              },
            ],
          },
        },
        assistant("first"),
        assistant("second"),
      ],
    },
  ];
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { createRequire } from "node:module";
    const { Backend } = createRequire(${JSON.stringify(import.meta.url)})("../grimodex-node.node");
    const backend = new Backend(${JSON.stringify(join(root, "observer"))});
    await backend.openWorkspace(${JSON.stringify(join(root, "workspace"))});
    for (const request of ${JSON.stringify(requests)}) {
      console.log(await backend.memoryMessageWrite(request));
    }
    await backend.shutdownWorkspaceLifecycle();
  `,
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(readdirSync(locks), owners);
  const [ordinary, known, mixed] = child.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.deepEqual(ordinary, saved);
  assert.deepEqual(known, { messages: [], refusedNewMessages: 1 });
  assert.equal(mixed.refusedNewMessages, 2);
  assert.deepEqual(
    mixed.messages.map((m) => m.id),
    ["ordinary"],
  );
  const read = JSON.parse(
    await backend.memoryMessageRead({
      operation: "byId",
      messageIds: ["ordinary"],
    }),
  );
  assert.deepEqual(read.messages[0].content, content);
  assert.deepEqual(child.stderr.trim().split(/\r?\n/), [
    "Mastra memory: refused new messages: 1",
    "Mastra memory: refused new messages: 2",
  ]);
});

const opening = {
  ...stepKey,
  sdkMessageId: memoryStep.sdkMessageId,
  calls: [
    { toolCallId: "call-read", toolName: "get_scene", args: { id: "scene" } },
  ],
  response: {
    blocks: [
      {
        type: "thinking",
        content: "private-thinking",
        signature: "private-signature",
      },
      { type: "text", content: "partial\ud800" },
      { type: "tool_use", id: "call-read" },
    ],
  },
  counts: { tokensUsed: 7, limitNoticeSend: null },
};
const filling = {
  ...stepKey,
  toolCallId: "call-read",
  result: "private-result\udfff",
  exposure: [],
  sourceBasis: memoryStep.calls[0].sourceBasis,
  counts: { tokensUsed: 10, limitNoticeSend: 2 },
};

test("N-API: 起点から段を開く・埋める・閉じる。単独サロゲートの再送も同じ行になる", async (t) => {
  const root = tempRoot();
  const backend = await openWorkspace(t, root);
  await backend.agentRunStart(incrementalRun);
  assert.equal(JSON.parse(await backend.memoryStepOpenRead(stepKey)), null);
  for (const input of [opening, opening, filling, filling]) {
    const receipt =
      input === opening
        ? await backend.memoryStepOpen(input)
        : await backend.memoryStepFill(input);
    assert.deepEqual(JSON.parse(receipt), stepReceipt);
  }
  assert.equal(JSON.parse(await backend.memoryStepRead(stepKey)), null);
  const expected = {
    ...memoryStep,
    response: {
      blocks: [
        opening.response.blocks[0],
        { type: "text", content: "partial\ufffd" },
        opening.response.blocks[2],
      ],
    },
    calls: [
      {
        ...memoryStep.calls[0],
        result: "private-result\ufffd",
        exposure: [],
        state: "result",
      },
    ],
  };
  assert.deepEqual(
    JSON.parse(await backend.memoryStepOpenRead(stepKey)),
    expected,
  );
  assert.deepEqual(
    JSON.parse(await backend.memoryStepClose(stepKey)),
    stepReceipt,
  );
  assert.deepEqual(JSON.parse(await backend.memoryStepRead(stepKey)), expected);
  const rows = readStoredJson(
    root,
    runId,
    "SELECT json_group_array(json(parts_json)) AS value FROM mastra_message_parts WHERE run_id = ?",
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].response.blocks[1].content, "partial\ufffd");
  assert.equal(rows[0].parts[0].toolInvocation.result, "private-result\ufffd");
  assert.equal(
    JSON.parse(await backend.memoryStepOpenRead({ ...stepKey, stepNumber: 2 })),
    null,
  );
});

test("N-API: 型違いの拒否は依頼文・考え・結果を含まない固定 code だけ", async (t) => {
  const backend = await openWorkspace(t);
  const invalid = globalThis.structuredClone(incrementalRun);
  invalid.initialCheckpoint.checkpoint.origin.limits.tokenBudget =
    "private-request";
  await assert.rejects(backend.agentRunStart(invalid), (error) => {
    assert.match(error.message, /AGENT_RUN_CHECKPOINT_INVALID/);
    return !error.message.includes("private-request");
  });
  await backend.agentRunStart(incrementalRun);
  for (const [method, payload] of [
    [
      "memoryStepOpen",
      { ...opening, response: { blocks: [{ type: "private-thinking" }] } },
    ],
    ["memoryStepFill", { ...filling, exposure: "private-result" }],
    ["memoryStepClose", { ...stepKey, owner: "private-request" }],
    ["memoryStepOpenRead", { ...stepKey, stepNumber: "private-result" }],
    ["memoryStepRead", { ...stepKey, stepNumber: "private-request" }],
    [
      "memoryStepPersist",
      {
        ...memoryStep,
        calls: [{ ...memoryStep.calls[0], exposure: "private-result" }],
      },
    ],
  ]) {
    await assert.rejects(backend[method](payload), (error) => {
      assert.match(error.message, /MASTRA_STEP_PAYLOAD_INVALID/);
      assert.doesNotMatch(error.message, /private-|unknown field|invalid type/);
      return true;
    });
  }
});

test("N-API: 今の形の読みは format 2 のまま、新しい欄は一括保存できない", async (t) => {
  const backend = await openWorkspace(t);
  await backend.agentRunStart(memoryRun);
  for (const payload of [
    { ...memoryStep, response: opening.response },
    { ...memoryStep, calls: [{ ...memoryStep.calls[0], exposure: [] }] },
    { ...memoryStep, calls: [{ ...memoryStep.calls[0], state: "result" }] },
  ]) {
    await assert.rejects(backend.memoryStepPersist(payload), /MASTRA_STEP_/);
  }
  await backend.memoryStepPersist(memoryStep);
  assert.equal(
    await backend.memoryStepRead(stepKey),
    JSON.stringify(memoryStep),
  );
});

test("N-API: 別 process の持ち主は未完の段を読めない", async (t) => {
  const root = tempRoot();
  const observer = await openWorkspace(t, root);
  await withOwnerProcess(
    root,
    "memoryStepOpen",
    opening,
    async (receipt) => {
      assert.deepEqual(receipt, stepReceipt);
      await assert.rejects(
        observer.memoryStepOpenRead(stepKey),
        /AGENT_RUN_OWNER_MISMATCH/,
      );
    },
    incrementalRun,
  );
});

test("Mastra step reads and writes use the Native AgentRun owner and exact turn", async (t) => {
  const backend = await openWorkspace(t);
  await backend.agentRunStart(memoryRun);
  assert.equal(JSON.parse(await backend.memoryStepRead(stepKey)), null);
  assert.deepEqual(
    JSON.parse(await backend.memoryStepPersist(memoryStep)),
    stepReceipt,
  );
  assert.deepEqual(
    JSON.parse(await backend.memoryStepRead(stepKey)),
    memoryStep,
  );
  await assert.rejects(
    backend.memoryStepRead({ ...stepKey, turnId: "other-turn" }),
    /MASTRA_STEP_SCOPE_MISMATCH/,
  );
  await assert.rejects(
    backend.memoryStepPersist({ ...memoryStep, owner: "caller-owner" }),
    /unknown field `owner`/,
  );
});

test("中断した Mastra の保存済みの段は破棄用の起点だけを返す", async (t) => {
  const backend = await openWorkspace(t);
  await backend.agentRunStart(incrementalRun);
  await backend.memoryStepOpen(opening);
  await backend.memoryStepFill(filling);
  await backend.memoryStepClose(stepKey);
  await backend.agentRunInterrupt({
    runId,
    expectedStatus: "running",
    version: 0,
    reason: "renderer_lost",
  });
  assert.deepEqual(
    JSON.parse(await backend.agentRunReadResumeState({ runId })),
    {
      ...runState(1, "interrupted"),
      ownedByCaller: true,
      checkpointStep: 1,
      checkpointDigest: null,
      checkpoint: null,
      ledger: [],
      originOnly: {
        route: "mastra",
        projectId,
        chatSessionId,
        turnId: memoryRun.turnId,
        originUserMessageId,
        originAssistantMessageId: incrementalRun.originAssistantMessageId,
      },
    },
  );
});

test("a second process cannot read or overwrite the live owner's Mastra step", async (t) => {
  const root = tempRoot();
  const observer = await openWorkspace(t, root);
  await withOwnerProcess(
    root,
    "memoryStepPersist",
    memoryStep,
    async (receipt) => {
      assert.deepEqual(receipt, stepReceipt);
      await assert.rejects(
        observer.memoryStepRead(stepKey),
        /AGENT_RUN_OWNER_MISMATCH/,
      );
      await assert.rejects(
        observer.memoryStepPersist(memoryStep),
        /AGENT_RUN_OWNER_MISMATCH/,
      );
    },
    memoryRun,
  );
});

test("recovery retains the pending Mastra approval and rejects its decision while resume is unavailable", async (t) => {
  const root = tempRoot();
  const observer = await openWorkspace(t, root);
  const toolName = "create_codex_entry";
  const claimRequestId = "mastra-pending-claim";
  const modelInput = { type: "location", name: "Synthetic location" };
  const approval = {
    ...interaction,
    toolName,
    request: "Create this Codex entry?",
    targetBasis: null,
  };
  const pending = {
    interactionId: interaction.interactionId,
    interactionVersion: 0,
    executionId: interaction.executionId,
    toolCallId: interaction.toolCallId,
    toolName,
    argsDigest: interaction.argsDigest,
    targetBasis: null,
  };
  const readPending = async () =>
    JSON.parse(await observer.agentRunGetPendingApproval({ runId }));
  const readRun = async () =>
    JSON.parse(await observer.agentRunGetStatus({ runId }));
  const recover = async () =>
    JSON.parse(
      await observer.agentRunRecover({
        minActivityAgeSecs: 0,
        finalizingEvidence: [],
      }),
    );
  await withOwnerProcess(
    root,
    "agentRunOpenApproval",
    approval,
    async (ready) => {
      assert.deepEqual(ready, {
        ...runState(1, "waiting_approval"),
        interactionVersion: 0,
      });
      assert.deepEqual(await readPending(), pending);
      assert.deepEqual(
        (await recover()).flatMap(({ results }) => results),
        [],
      );
      assert.equal((await readRun()).status, "waiting_approval");
    },
    memoryRun,
    [{ ...ledgerEntry, name: toolName, canonicalArgs: modelInput }],
  );

  assert.deepEqual(await recover(), [
    {
      outcome: "recovered",
      results: [{ runId, version: 2, outcome: "interrupted" }],
    },
  ]);
  const interrupted = await readRun();
  assert.deepEqual(
    {
      status: interrupted.status,
      interruptReason: interrupted.interruptReason,
      ownedByCaller: interrupted.ownedByCaller,
      resumable: interrupted.resumable,
      notResumableReason: interrupted.notResumableReason,
    },
    {
      status: "interrupted",
      interruptReason: "app_shutdown",
      ownedByCaller: false,
      resumable: false,
      notResumableReason: "route_unsupported",
    },
  );
  assert.deepEqual(await readPending(), pending);
  await assert.rejects(
    observer.agentRunClaim({
      runId,
      expectedVersion: interrupted.version,
      requestId: claimRequestId,
      gate: { kind: "allowed" },
    }),
    /AGENT_RUN_NOT_RESUMABLE/,
  );
  await assert.rejects(
    observer.agentRunDecideApproval({
      runId,
      runVersion: interrupted.version,
      interactionId: pending.interactionId,
      interactionVersion: pending.interactionVersion,
      decision: "approved",
    }),
    /AGENT_RUN_OWNER_MISMATCH/,
  );
  assert.deepEqual(await readRun(), interrupted);
  assert.deepEqual(await readPending(), pending);
  const { rows } = JSON.parse(
    await observer.dbExecute(
      `SELECT i.status AS approvalStatus, i.request, i.resolution,
              json_extract(r.tool_call_ledger, '$[0].capabilityState') AS capabilityState,
              (SELECT COUNT(*) FROM codex_entries WHERE project_id = ? AND name = ?) AS entries,
              (SELECT COUNT(*) FROM idempotency_requests
                WHERE domain = 'agent_run_claim' AND request_id = ?) AS claimReceipts
         FROM agent_run_interactions i JOIN agent_runs r USING (run_id)
        WHERE r.run_id = ? AND i.interaction_id = ?`,
      [
        projectId,
        modelInput.name,
        claimRequestId,
        runId,
        pending.interactionId,
      ],
      "all",
    ),
  );
  assert.deepEqual(rows, [
    {
      approvalStatus: "pending",
      request: approval.request,
      resolution: null,
      capabilityState: "not_issued",
      entries: 0,
      claimReceipts: 0,
    },
  ]);
});

// 引数の全文を台帳に残さない道具の承認待ち。
const unresumableEntry = {
  ...ledgerEntry,
  name: "create_codex_entry",
  canonicalArgs: null,
};
const unresumableApproval = {
  ...interaction,
  toolName: unresumableEntry.name,
  request: "Create this Codex entry?",
  targetBasis: null,
};
const recoverAll = { minActivityAgeSecs: 0, finalizingEvidence: [] };

async function storedApproval(backend) {
  const { rows } = JSON.parse(
    await backend.dbExecute(
      `SELECT status, version, request, resolution
         FROM agent_run_interactions WHERE interaction_id = ?`,
      [interaction.interactionId],
      "all",
    ),
  );
  return rows;
}

const pendingRow = [
  {
    status: "pending",
    version: 0,
    request: unresumableApproval.request,
    resolution: null,
  },
];
const closedRow = [
  { status: "cancelled", version: 1, request: "", resolution: "" },
];

test("an approval left by an earlier process is closed only after that process releases its owner", async (t) => {
  const root = tempRoot();
  const observer = await openWorkspace(t, root);
  const recover = async () =>
    JSON.parse(await observer.agentRunRecover(recoverAll));
  await withOwnerProcess(
    root,
    "agentRunOpenApproval",
    unresumableApproval,
    async () => {
      assert.deepEqual(await recover(), [
        { outcome: "recovered", results: [] },
      ]);
      assert.deepEqual(await storedApproval(observer), pendingRow);
    },
    memoryRun,
    [unresumableEntry],
    [
      [
        "agentRunInterrupt",
        {
          runId,
          expectedStatus: "waiting_approval",
          version: 1,
          reason: "app_shutdown",
        },
      ],
    ],
  );
  const interrupted = JSON.parse(await observer.agentRunGetStatus({ runId }));

  assert.deepEqual(await recover(), [{ outcome: "recovered", results: [] }]);

  assert.deepEqual(await storedApproval(observer), closedRow);
  assert.equal(
    JSON.parse(await observer.agentRunGetPendingApproval({ runId })),
    null,
  );
  assert.deepEqual(
    JSON.parse(await observer.agentRunGetStatus({ runId })),
    interrupted,
  );
  assert.deepEqual(await recover(), []);
});

test("an approval opened in this process survives workspace switches until the next process", async (t) => {
  const root = tempRoot();
  const backend = await openWorkspace(t, root);
  const recover = async () =>
    JSON.parse(await backend.agentRunRecover(recoverAll));
  await backend.agentRunStart(memoryRun);
  await backend.agentRunAppendToolCalls({
    runId,
    entries: [unresumableEntry],
  });
  await backend.agentRunOpenApproval(unresumableApproval);
  await backend.openWorkspace(join(root, "other-workspace"));
  await backend.agentRunListOwned({});
  await backend.openWorkspace(join(root, "workspace"));
  assert.equal(
    JSON.parse(await backend.agentRunGetStatus({ runId })).ownedByCaller,
    false,
  );

  assert.deepEqual(await recover(), [
    {
      outcome: "recovered",
      results: [{ runId, version: 2, outcome: "interrupted" }],
    },
  ]);
  assert.deepEqual(await storedApproval(backend), pendingRow);
  assert.deepEqual(await recover(), [{ outcome: "recovered", results: [] }]);
  assert.deepEqual(await storedApproval(backend), pendingRow);

  const next = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { createRequire } from "node:module";
    const { Backend } = createRequire(${JSON.stringify(import.meta.url)})("../grimodex-node.node");
    const backend = new Backend(${JSON.stringify(join(root, "next-app-data"))});
    await backend.openWorkspace(${JSON.stringify(join(root, "workspace"))});
    console.log(await backend.agentRunRecover(${JSON.stringify(recoverAll)}));
    await backend.shutdownWorkspaceLifecycle();
  `,
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
  assert.equal(next.status, 0, next.stderr);
  assert.deepEqual(JSON.parse(next.stdout), [
    { outcome: "recovered", results: [] },
  ]);
  assert.deepEqual(await storedApproval(backend), closedRow);
});

test("Mastra AgentRuns can record, supersede and finish while resume is unavailable", async (t) => {
  const backend = await openWorkspace(t);
  const mastra = { ...startPayload, route: "mastra" };
  const assertUnavailable = async (id) => {
    const status = JSON.parse(await backend.agentRunGetStatus({ runId: id }));
    assert.equal(status.resumable, false);
    assert.equal(status.notResumableReason, "route_unsupported");
    assert.deepEqual(
      JSON.parse(
        await backend.agentRunGetUnfinishedForSession({ chatSessionId }),
      ),
      status,
    );
  };
  await backend.agentRunStart(mastra);
  await assert.rejects(
    backend.memoryStepRead(stepKey),
    /MASTRA_STEP_SCOPE_MISMATCH/,
  );
  await assertUnavailable(runId);
  await backend.agentRunAppendToolCalls({ runId, entries: [ledgerEntry] });
  await backend.agentRunInterrupt({
    runId,
    expectedStatus: "running",
    version: 0,
    reason: "renderer_lost",
  });
  await assert.rejects(
    backend.agentRunClaim({
      runId,
      expectedVersion: 1,
      requestId: "mastra-claim",
      gate: { kind: "allowed" },
    }),
    /AGENT_RUN_NOT_RESUMABLE/,
  );
  const next = { ...mastra, runId: "next-run", turnId: "next-turn" };
  const replacement = JSON.parse(
    await backend.agentRunStartSuperseding({
      oldRunId: runId,
      oldVersion: 1,
      newRun: next,
    }),
  );
  assert.deepEqual(replacement.discarded, runState(2, "discarded"));
  await assertUnavailable(next.runId);
  const stopped = JSON.parse(
    await backend.agentRunFinishWithoutMessages({
      runId: next.runId,
      expectedVersion: 0,
      target: "user_stop",
    }),
  );
  assert.deepEqual(stopped, {
    runId: next.runId,
    status: "cancelled",
    version: 1,
  });
});

test("AgentRun records a blocked gate and marks an interrupted run under its old owner", async (t) => {
  const root = tempRoot();
  const observer = await openWorkspace(t, root);
  const interrupt = {
    runId,
    expectedStatus: "running",
    version: 0,
    reason: "renderer_lost",
  };
  await withOwnerProcess(
    root,
    "agentRunInterrupt",
    interrupt,
    async (ready) => {
      assert.deepEqual(ready, runState(1, "interrupted"));
      const mark = {
        runId,
        expectedStatus: "interrupted",
        reason: "route_unsupported",
      };
      const claim = { runId, expectedVersion: 1, requestId: "foreign-claim" };
      await assert.rejects(
        observer.agentRunClaim({
          ...claim,
          gate: { kind: "blocked", detail: "free text" },
        }),
        /unknown variant `free text`/,
      );
      const detail = "route_unavailable";
      const blocked = await observer.agentRunClaim({
        ...claim,
        gate: { kind: "blocked", detail },
      });
      assert.equal(JSON.parse(blocked), null);
      assert.equal(
        JSON.parse(await observer.agentRunGetStatus({ runId }))
          .resumeBlockDetail,
        detail,
      );
      await assert.rejects(
        observer.agentRunMarkNotResumable({
          ...mark,
          expectedStatus: "running",
        }),
        /AGENT_RUN_OWNER_MISMATCH/,
      );
      const marked = await observer.agentRunMarkNotResumable(mark);
      assert.deepEqual(JSON.parse(marked), runState(1, "interrupted"));
      const status = JSON.parse(await observer.agentRunGetStatus({ runId }));
      assert.equal(status.resumable, false);
      assert.equal(status.notResumableReason, mark.reason);
      await assert.rejects(
        observer.agentRunClaim({ ...claim, gate: { kind: "allowed" } }),
        /AGENT_RUN_NOT_RESUMABLE/,
      );
    },
  );
});

test("AgentRun requires both an old-enough finalizing run and a dead foreign owner", async (t) => {
  const root = tempRoot();
  const observer = await openWorkspace(t, root);
  const assistantMessageId = "assistant-message-1";
  const finalizing = { runId, version: 1 };
  const evidence = {
    ...finalizing,
    userMessageComplete: true,
    assistantMessageComplete: true,
  };
  const recovery = { ...evidence, reason: "renderer_lost" };
  await observer.dbExecute(
    "INSERT INTO chat_messages (id, session_id, role, content) VALUES (?, ?, ?, ?)",
    [assistantMessageId, chatSessionId, "assistant", "Opening scene outline"],
    "run",
  );
  const begin = {
    runId,
    expectedStatus: "running",
    version: 0,
    target: "completed",
    assistantMessageId,
  };
  await withOwnerProcess(
    root,
    "agentRunBeginFinalizing",
    begin,
    async (ready) => {
      assert.deepEqual(ready, runState(finalizing.version, "finalizing"));
      await assert.rejects(
        observer.agentRunMarkNotResumable({
          runId,
          expectedStatus: "finalizing",
          reason: "route_unsupported",
        }),
        /AGENT_RUN_OWNER_MISMATCH/,
      );
      // The live owner's run is left out; it does not fail the whole list.
      assert.deepEqual(
        JSON.parse(await observer.agentRunListFinalizing({})),
        [],
      );
      assert.deepEqual(JSON.parse(await observer.agentRunListOwned({})), []);
      await assert.rejects(
        observer.agentRunFinishFinalizing({
          ...finalizing,
          minActivityAgeSecs: 0,
        }),
        /AGENT_RUN_OWNER_LOCK_BUSY/,
      );
      await assert.rejects(
        observer.agentRunRecoverFinalizing({
          ...recovery,
          minActivityAgeSecs: 0,
        }),
        /AGENT_RUN_OWNER_LOCK_BUSY/,
      );
    },
  );

  assert.deepEqual(JSON.parse(await observer.agentRunListFinalizing({})), [
    {
      ...finalizing,
      targetStatus: "completed",
      targetReason: "completed",
      originUserMessageId,
      originAssistantMessageId: assistantMessageId,
      ownedByCaller: false,
    },
  ]);
  const status = JSON.parse(await observer.agentRunGetStatus({ runId }));
  assert.equal(status.ownedByCaller, false);
  assert.equal(Object.hasOwn(status, "executionOwner"), false);
  assert.deepEqual(
    JSON.parse(
      await observer.agentRunGetUnfinishedForSession({ chatSessionId }),
    ),
    status,
  );
  await assert.rejects(
    observer.agentRunFinishFinalizing(finalizing),
    /AGENT_RUN_ACTIVITY_AGE_REQUIRED/,
  );
  await assert.rejects(
    observer.agentRunRecoverFinalizing(recovery),
    /AGENT_RUN_ACTIVITY_AGE_REQUIRED/,
  );
  const minActivityAgeSecs = 86_400;
  const skipped = {
    ...finalizing,
    outcome: "skipped",
    reason: "AGENT_RUN_ACTIVITY_TOO_RECENT",
  };
  assert.deepEqual(
    JSON.parse(
      await observer.agentRunFinishFinalizing({
        ...finalizing,
        minActivityAgeSecs,
      }),
    ),
    skipped,
  );
  assert.deepEqual(
    JSON.parse(
      await observer.agentRunRecoverFinalizing({
        ...recovery,
        minActivityAgeSecs,
      }),
    ),
    skipped,
  );
  assert.deepEqual(
    JSON.parse(
      await observer.agentRunRecover({
        finalizingEvidence: [evidence],
        minActivityAgeSecs,
      }),
    ),
    [{ outcome: "recovered", results: [] }],
  );
  assert.deepEqual(
    JSON.parse(await observer.agentRunGetStatus({ runId })),
    status,
  );
  const completed = await observer.agentRunFinishFinalizing({
    ...finalizing,
    minActivityAgeSecs: 0,
  });
  assert.deepEqual(JSON.parse(completed), runState(2, "completed"));
});

test("AgentRun batch append is atomic and keys updates by execution and call", async (t) => {
  const backend = await openWorkspace(t);
  await backend.agentRunStart(startPayload);
  const extraEntry = { ...ledgerEntry, toolCallId: "tool-call-2" };
  const otherExecution = { ...ledgerEntry, executionId: "execution-2" };
  await assert.rejects(
    backend.agentRunAppendToolCalls({
      runId,
      entries: [ledgerEntry, otherExecution],
    }),
    /AGENT_RUN_TOOL_CALL_BATCH_EXECUTION_MISMATCH/,
  );
  const append = { runId, entries: [ledgerEntry, extraEntry] };
  assert.equal(JSON.parse(await backend.agentRunAppendToolCalls(append)), null);
  await assert.rejects(
    backend.agentRunAppendToolCalls(append),
    /AGENT_RUN_DUPLICATE_TOOL_CALL_ID/,
  );
  await backend.agentRunAppendToolCalls({ runId, entries: [otherExecution] });
  for (const { executionId, toolCallId } of [
    ledgerEntry,
    extraEntry,
    otherExecution,
  ]) {
    assert.equal(
      JSON.parse(
        await backend.agentRunUpdateToolCall({
          runId,
          executionId,
          toolCallId,
          mainOwnedProvenanceId: `${executionId}-${toolCallId}`,
        }),
      ),
      null,
    );
  }
  await assert.rejects(
    backend.agentRunUpdateToolCall({
      runId,
      executionId: otherExecution.executionId,
      toolCallId: extraEntry.toolCallId,
    }),
    /AGENT_RUN_UNKNOWN_TOOL_CALL_ID/,
  );
});

test("AgentRun lists owned unfinished runs, records audit IDs and finishes without messages", async (t) => {
  const root = tempRoot();
  const backend = await openWorkspace(t, root);
  const owned = async () => JSON.parse(await backend.agentRunListOwned({}));
  assert.deepEqual(await owned(), []);
  const originAssistantMessageId = "assistant-at-start";
  await backend.agentRunStart({ ...startPayload, originAssistantMessageId });
  const [run] = await owned();
  assert.deepEqual(await owned(), [
    {
      ...runState(0, "running"),
      projectId,
      chatSessionId,
      turnId: startPayload.turnId,
      originUserMessageId,
      originAssistantMessageId,
      activityAt: run.activityAt,
      interruptReason: null,
      finalizingTargetStatus: null,
    },
  ]);
  assert.equal(typeof run.activityAt, "string");
  const audit = { runId, executionId: "child-execution-1" };
  assert.equal(
    JSON.parse(await backend.agentRunAddAuditExecutionId(audit)),
    null,
  );
  assert.equal(
    JSON.parse(await backend.agentRunAddAuditExecutionId(audit)),
    null,
  );
  assert.deepEqual(readStoredAuditExecutionIds(root, runId), [
    audit.executionId,
  ]);
  await assert.rejects(
    backend.agentRunAddAuditExecutionId({ ...audit, executionId: "" }),
    /AGENT_RUN_EXECUTION_ID_INVALID/,
  );
  const finish = {
    runId,
    expectedVersion: 0,
    target: "user_stop",
  };
  await assert.rejects(
    backend.agentRunFinishWithoutMessages({
      ...finish,
      expectedStatus: "running",
    }),
    /unknown field `expectedStatus`/,
  );
  await assert.rejects(
    backend.agentRunFinishWithoutMessages({ ...finish, expectedVersion: 1 }),
    /AGENT_RUN_VERSION_OR_STATUS_MISMATCH/,
  );
  assert.deepEqual(
    JSON.parse(await backend.agentRunFinishWithoutMessages(finish)),
    runState(1, "cancelled"),
  );
  assert.equal(
    JSON.parse(await backend.agentRunGetStatus({ runId })).terminalReason,
    "user_stop",
  );
  assert.deepEqual(await owned(), []);
  await assert.rejects(
    backend.agentRunAddAuditExecutionId(audit),
    /AGENT_RUN_TERMINAL/,
  );
});

test("AgentRun recovers owned finalizing with the supplied reason and no age minimum", async (t) => {
  const backend = await openWorkspace(t);
  await backend.agentRunStart(startPayload);
  await backend.agentRunBeginFinalizing({
    runId,
    expectedStatus: "running",
    version: 0,
    target: "completed",
    assistantMessageId: "incomplete-assistant",
  });
  const recovered = await backend.agentRunRecoverFinalizing({
    runId,
    version: 1,
    userMessageComplete: true,
    assistantMessageComplete: false,
    reason: "profile_switched",
  });
  assert.deepEqual(JSON.parse(recovered), {
    runId,
    version: 2,
    outcome: "interrupted",
  });
  const [run] = JSON.parse(await backend.agentRunListOwned({}));
  assert.equal(run.status, "interrupted");
  assert.equal(run.interruptReason, "profile_switched");
  const newRun = {
    ...startPayload,
    runId: "run-2",
    turnId: "turn-2",
    originAssistantMessageId: "superseding-assistant",
  };
  assert.deepEqual(
    JSON.parse(
      await backend.agentRunStartSuperseding({
        oldRunId: runId,
        oldVersion: run.version,
        newRun,
      }),
    ),
    {
      discarded: runState(3, "discarded"),
      started: { runId: newRun.runId, version: 0, status: "running" },
    },
  );
  const [superseding] = JSON.parse(await backend.agentRunListOwned({}));
  assert.equal(
    superseding.originAssistantMessageId,
    newRun.originAssistantMessageId,
  );
});

test("AgentRun recovery groups successes and failures by owner without owner IDs", async (t) => {
  const root = tempRoot();
  const observer = await openWorkspace(t, root);
  const lockDir = join(root, "workspace", ".grimodex", "agent-run-owners");
  await withOwnerProcess(root, "agentRunGetStatus", { runId }, () => {});
  const [failedLock] = readdirSync(lockDir);
  const path = join(lockDir, failedLock);
  renameSync(path, `${path}.fixture`);
  mkdirSync(path);

  const otherRun = {
    ...startPayload,
    runId: "run-2",
    turnId: "turn-2",
    chatSessionId: "session-2",
    originUserMessageId: "user-message-2",
  };
  await observer.dbExecute(
    "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
    [otherRun.chatSessionId, projectId, "Second recovery fixture"],
    "run",
  );
  await observer.dbExecute(
    "INSERT INTO chat_messages (id, session_id, role, content) VALUES (?, ?, ?, ?)",
    [
      otherRun.originUserMessageId,
      otherRun.chatSessionId,
      "user",
      "Draft a scene.",
    ],
    "run",
  );
  await withOwnerProcess(
    root,
    "agentRunGetStatus",
    { runId: otherRun.runId },
    () => {},
    otherRun,
  );
  const recovered = JSON.parse(
    await observer.agentRunRecover({
      minActivityAgeSecs: 0,
      finalizingEvidence: [],
    }),
  );
  assert.deepEqual(
    recovered.sort((a, b) => a.outcome.localeCompare(b.outcome)),
    [
      { outcome: "failed", reason: "AGENT_RUN_OWNER_RECOVERY_FAILED" },
      {
        outcome: "recovered",
        results: [
          { runId: otherRun.runId, version: 1, outcome: "interrupted" },
        ],
      },
    ],
  );
  assert.equal(
    JSON.parse(await observer.agentRunGetStatus({ runId })).status,
    "running",
  );
});

test("AgentRun rejects unknown fields and caller-supplied owner IDs", async (t) => {
  const backend = await openWorkspace(t);
  await assert.rejects(
    backend.agentRunListOwned({ owner: "caller-owner" }),
    /unknown field `owner`/,
  );
  await assert.rejects(
    backend.agentRunAppendToolCalls({
      runId,
      entries: [{ ...ledgerEntry, unexpected: true }],
    }),
    /unknown field `unexpected`/,
  );
  await assert.rejects(
    backend.agentRunRecoverFinalizing({
      runId,
      version: 0,
      userMessageComplete: false,
      assistantMessageComplete: false,
      reason: "invalid_reason",
    }),
    /unknown variant `invalid_reason`/,
  );
  await assert.rejects(
    backend.agentRunStart({ ...startPayload, unexpected: true }),
    /unknown field `unexpected`/,
  );
  await assert.rejects(
    backend.agentRunStart({ ...startPayload, owner: "caller-owner" }),
    /unknown field `owner`/,
  );
  await assert.rejects(
    backend.agentRunStart({ ...startPayload, route: "bad_route" }),
    /unknown variant `bad_route`/,
  );
  await assert.rejects(
    backend.agentRunStartSuperseding({
      oldRunId: runId,
      oldVersion: 0,
      newRun: { ...startPayload, executionOwner: "caller-owner" },
    }),
    /unknown field `executionOwner`/,
  );
  assert.equal(JSON.parse(await backend.agentRunGetStatus({ runId })), null);
});
