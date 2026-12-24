import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { AGENT_APPROVAL_PROTECTED_TOOL_NAMES } from "../shared/agentApprovalChannel.js";
import { AGENT_RUN_NOTIFY_COMMAND } from "../shared/agentRunLifecycleWire.js";
import {
  IPC,
  type CommandArgs,
  type Envelope,
  type NapiBackendLike,
} from "../shared/ipcContract.js";
import {
  MASTRA_AGENT_TURN_START_COMMAND,
  type MastraAgentTurnStartRequest,
} from "../shared/mastraAgentTurnWire.js";
import { createPerCodePointTokenizer } from "../shared/mastraRead/tokenizer.testSupport.js";
import { createAgentApprovalRuns } from "./agentApprovalRuns.js";
import type { createAgentRunRecorder } from "./agentRunRecorder.js";
import {
  createProductAgentRunRecording,
  type ProductAgentRunRecording,
} from "./agentRunRecordingFactory.js";
import {
  agentAuthorityRequestId,
  consumeAndBindAgentAuthorityCapability,
  issueAgentAuthorityCapabilitiesForSender,
  registerIpcRouter,
} from "./ipc.js";
import { closeRegistered, isMastraRunRegistered } from "./mastraRunRegistry.js";
import { openSqliteInChildProcess } from "./sqliteChildProcess.testSupport.js";
import { deferred } from "../test-fixtures/deferred.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";
import { resolveAgentRunBinding } from "./agentRunStartBinding.js";
import type {
  AgentAuditRequest,
  AgentWireResponse,
} from "./mastra/agentWire.js";
import { createMastraTurnOwner } from "./mastraTurnOwner.js";
import {
  createProfileEgressGate,
  type MainIssuedCallerIdentity,
} from "./profileEgress.js";

const ipc = vi.hoisted(() => ({
  window: vi.fn(),
  handle:
    vi.fn<
      (
        name: string,
        invoke: (
          event: { sender: unknown },
          cmd: string,
          args: unknown,
        ) => Promise<Envelope>,
      ) => void
    >(),
}));
vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: ipc.window },
  dialog: {},
  ipcMain: { handle: ipc.handle, on: vi.fn() },
}));
vi.mock("./windows.js", async (original) => ({
  ...(await original<typeof import("./windows.js")>()),
  getWindow: ipc.window,
}));

type Recorder = ReturnType<typeof createAgentRunRecorder>;
type Native = NapiBackendLike &
  Parameters<typeof createAgentRunRecorder>[0]["backend"] &
  Required<
    Pick<
      NapiBackendLike,
      "seedSampleWorkspace" | "openWorkspace" | "shutdownWorkspaceLifecycle"
    >
  >;
const addon = path.resolve(
  __dirname,
  "../native/grimodex-node",
  "grimodex-node.node",
);
const { Backend } = createRequire(import.meta.url)(addon) as {
  Backend: new (appData: string) => Native;
};
const policy =
  '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}';
const call = (name: string, id = name) => ({
  type: "tool_use" as const,
  id,
  name,
  input: { marker: `input-${name}` },
});
const write = {
  ...call("create_foreshadow"),
  input: { title: "native-marker" },
};
const response = (
  ...blocks: AgentWireResponse["blocks"]
): AgentWireResponse => ({ blocks, stopReason: "tool_use" });

async function fixture(
  enabled = true,
  replies = [response(write)],
  execute = false,
  reopen?: {
    workspace: string;
    appData: string;
    request: MastraAgentTurnStartRequest;
  },
) {
  const root = reopen
    ? path.dirname(reopen.appData)
    : await mkdtemp(path.join(os.tmpdir(), "grimodex-mastra-record-"));
  const appData = reopen?.appData ?? path.join(root, "app");
  if (!reopen) await mkdir(appData);
  const native = new Backend(appData);
  let shuttingDown: Promise<string> | undefined;
  const shutdown = () => (shuttingDown ??= native.shutdownWorkspaceLifecycle());
  onTestFinished(async () => {
    await shutdown();
    if (!reopen) await rm(root, { recursive: true, force: true });
  });
  const workspace =
    reopen?.workspace ??
    (
      JSON.parse(await native.seedSampleWorkspace("ja", policy)) as {
        path: string;
      }
    ).path;
  const opened = await native.openWorkspace(workspace);
  const profile = await createProfileEgressGate(native);
  profile.observeWorkspaceOpenResult?.(opened, workspace);
  const projectId = reopen?.request.projectId ?? randomUUID();
  if (!reopen) {
    const createdAt = new Date().toISOString();
    const context = { projectId, sessionId: "writer", origin: "human" };
    await native.projectCreate!({
      ...context,
      requestId: "create",
      eventUid: "create",
      createdAt,
      updatedAt: createdAt,
      title: "試験",
    });
    await native.projectPatch!({
      ...context,
      requestId: "policy",
      eventUid: "policy",
      baseUpdatedAt: createdAt,
      updatedAt: new Date().toISOString(),
      patch: { aiPolicy: policy },
    });
  }
  const journey = "../scripts/mastra-agent-turn-product-journey.mjs";
  const { startRequest } = (await import(journey)) as {
    startRequest(
      args: Partial<MastraAgentTurnStartRequest>,
    ): MastraAgentTurnStartRequest;
  };
  const request =
    reopen?.request ??
    startRequest({ projectId, tools: ["create_foreshadow"] });
  const insertChat = (id: string) =>
    native.dbExecute(
      "INSERT INTO chat_sessions(id,project_id,title) VALUES (?,?,?)",
      [id, projectId, "Chat"],
      "run",
    );
  if (!reopen) await insertChat(request.chatSessionId);
  const sender = Object.assign(new EventEmitter(), {
    id: 7,
    isDestroyed: () => false,
    send: vi.fn(),
  });
  ipc.window.mockReturnValue(
    Object.assign(new EventEmitter(), {
      id: 1,
      webContents: sender,
      isDestroyed: () => false,
    }),
  );
  const key = { senderId: sender.id, operationId: request.turnId };
  const send = vi.fn(async (_args: CommandArgs, _settings: unknown) =>
    JSON.stringify(replies.shift() ?? response(write)),
  );
  const nativeStart = vi.fn((input: unknown) => native.agentRunStart(input));
  const append = vi.fn((input: unknown) =>
    native.agentRunAppendToolCalls(input),
  );
  const audit = vi.fn((input: unknown) =>
    native.agentRunAddAuditExecutionId(input),
  );
  const settings = vi.fn(() => native.getAiSettings());
  const backend = new Proxy(native, {
    get(target, prop) {
      if (prop === "sendAgentMessage") return send;
      if (prop === "agentRunStart") return nativeStart;
      if (prop === "sendChatMessage")
        return async () =>
          JSON.stringify({ blocks: [], stopReason: "end_turn" });
      if (prop === "agentRunAppendToolCalls") return append;
      if (prop === "agentRunAddAuditExecutionId") return audit;
      if (prop === "getAiSettings") return settings;
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const factory = vi.fn(createProductAgentRunRecording);
  const recording: ProductAgentRunRecording = enabled
    ? factory({
        backend,
        profile,
        approvalRuns: createAgentApprovalRuns({ onChanged: () => undefined }),
        heartbeatIntervalMs: 0,
      })
    : {
        legacyRunRecording: { enabled: false },
        shutdown: async () => undefined,
      };
  const legacy = recording.legacyRunRecording;
  const recorder = legacy.enabled ? (legacy.recorder as Recorder) : undefined;
  onTestFinished(() => recorder?.forgetAll());
  const startRun = recorder?.start.bind(recorder);
  const start = recorder && vi.spyOn(recorder, "start");
  const record = recorder && vi.spyOn(recorder, "recordResponse");
  const secrets = { resolveApiKeyForRequest: () => "fixture" };
  const issue = vi.fn(issueAgentAuthorityCapabilitiesForSender);
  const owner = createMastraTurnOwner({
    ...("recordingState" in recording && { runRecording: recording }),
    open: true,
    backend,
    profile,
    secrets,
    tokenizer: createPerCodePointTokenizer(),
    agentAuthorityRequestId,
    bindWriteCapability: consumeAndBindAgentAuthorityCapability,
    sendWriteCompleted: () => true,
    appVersion: "0.0.0-test",
    issueWriteCapabilities: (id, args, reply, writer, identity, defer) =>
      issue(
        id,
        args as unknown as CommandArgs,
        reply,
        writer,
        identity as MainIssuedCallerIdentity,
        defer,
        { issuer: "mastra" },
      ),
    loadRuntime: async () => ({
      createMastraAgentRuntime: () => ({
        async runTurn(input) {
          expect(input.memory?.durableRun).toBeUndefined();
          const count = replies.length || 1;
          for (let sendIndex = 0; sendIndex < count; sendIndex++) {
            const ctx = { sendIndex, previous: null };
            const prepared = input.prepareSend!(
              {
                messages: [
                  { role: "system", content: input.instructions },
                  ...input.messages,
                ],
                tools: input.toolDefinitions ?? [],
                ...input.route,
                systemCacheSegments: input.systemCacheSegments,
                systemVolatileTail: input.systemVolatileTail,
              } as AgentAuditRequest,
              ctx,
            );
            await input.assertSendAllowed?.(ctx);
            const handle = await input.audit.begin(prepared);
            await input.audit.dispatched(handle);
            const reply = await input.send(
              {
                ...prepared,
                chatMessageId: handle.chatMessageId!,
                auditContext: handle.auditContext,
              },
              { signal: input.signal },
            );
            await input.audit.complete(handle, {
              response: reply,
              usage: {
                inputTokens: null,
                outputTokens: null,
                cost: null,
                cacheReadTokens: null,
                cacheWriteTokens: null,
                stopReason: reply.stopReason,
              },
            });
            input.observeResponse?.(reply);
            if (execute) {
              const binding = input.bindings?.find(
                ({ name }) => name === write.name,
              );
              if (!binding) throw new Error("Missing writer");
              await binding.execute(write.input, {
                toolCallId: write.id,
                signal: input.signal,
              });
            }
          }
        },
      }),
    }),
  });
  registerIpcRouter(
    backend,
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
    owner,
    legacy,
  );
  const [, invoke] = ipc.handle.mock.calls.findLast(
    ([name]) => name === IPC.invoke,
  )!;
  const run = (args: unknown = request) =>
    invoke({ sender }, MASTRA_AGENT_TURN_START_COMMAND, args);
  const db = await openSqliteInChildProcess(
    path.join(workspace, "grimodex.db"),
  );
  onTestFinished(() => db.close());
  const rows = (table: string) =>
    db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
  const runs = () => rows("agent_runs");
  const business = () =>
    Promise.all(
      [
        "foreshadows",
        "chat_messages",
        "undo_journal",
        "mastra_message_parts",
        "agent_run_interactions",
      ].map(rows),
    );
  const legacySend = (operationId: string) =>
    invoke({ sender }, "send_agent_message", {
      messages: [],
      tools: [],
      chatMessageId: request.chatMessageId,
      auditContext: {
        operationId,
        projectId,
        expectedWorkspacePath: workspace,
        executionId: randomUUID(),
        parentExecutionId: null,
        pathId: "chat_agent_main",
      },
    });
  const turn = (chatSessionId: string) => ({
    senderId: sender.id,
    operationId: randomUUID(),
    projectId,
    chatSessionId,
    route: "legacy" as const,
    userMessageId: request.userMessageId,
    assistantMessageId: request.chatMessageId,
    modelId: "fixture-model",
    providerId: "anthropic",
    endpointHash: "fixture-hash",
  });
  return {
    native,
    nativeStart,
    startRun,
    profile,
    shutdown,
    owner,
    recorder,
    request,
    key,
    factory,
    send,
    issue,
    start,
    record,
    rows,
    runs,
    run,
    workspace,
    appData,
    insertChat,
    invoke,
    sender,
    db,
    append,
    audit,
    business,
    turn,
    legacySend,
    settings,
  };
}

it.each([false, true])(
  "製品の記録設定を通して送信し、開始と台帳を照合する (%s)",
  async (enabled) => {
    const f = await fixture(enabled);
    const before = await f.business();
    for (const args of [
      { ...f.request, userMessageId: undefined },
      { ...f.request, chatSessionId: "" },
      { ...f.request, tools: ["update_session_plan"] },
    ]) {
      expect(await f.run(args)).toMatchObject({
        ok: true,
        value: { status: "refused" },
      });
    }
    expect(f.send).not.toHaveBeenCalled();
    expect(f.start?.mock.calls ?? []).toEqual([]);
    expect(await f.runs()).toEqual([]);
    expect(await f.business()).toEqual(before);
    const result = await f.run();
    expect(result).toMatchObject({ ok: true, value: { status: "completed" } });
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.factory).toHaveBeenCalledTimes(Number(enabled));
    expect(f.start?.mock.calls.length ?? 0).toBe(Number(enabled));
    const saved = await f.runs();
    expect(saved).toHaveLength(Number(enabled));
    expect(await f.business()).toEqual(before);
    expect(f.issue).toHaveBeenCalledOnce();
    expect(JSON.stringify([result, saved])).not.toMatch(
      /recordingState|"recording"|"unavailable"/,
    );
    if (enabled) {
      const [args, settings] = f.send.mock.calls[0]!;
      expect(JSON.stringify(args)).not.toContain(f.request.userMessageId);
      const binding = resolveAgentRunBinding(settings, args);
      if (!binding || binding.reason) throw new Error("Missing route");
      expect(f.settings).toHaveBeenCalledOnce();
      expect(saved[0]).toMatchObject({
        route: "mastra",
        mastra_memory_turn: 1,
        origin_user_message_id: f.request.userMessageId,
        origin_assistant_message_id: f.request.chatMessageId,
        checkpoint: null,
        model_provider_id: binding.providerId,
        model_id: binding.modelId,
        endpoint_hash: binding.endpointHash,
      });
      expect(ledger(saved[0]!)).toMatchObject([
        { toolCallId: write.id, name: write.name, canonicalArgs: write.input },
      ]);
      expect(f.record!.mock.calls[0]![0]).not.toHaveProperty("responseBlocks");
    }
    expect(
      await f.invoke({ sender: f.sender }, "send_chat_message", {
        messages: [],
        auditContext: {
          operationId: randomUUID(),
          executionId: randomUUID(),
          pathId: "chat_main",
          expectedWorkspacePath: f.workspace,
          projectId: f.request.projectId,
          parentExecutionId: null,
        },
      }),
    ).toMatchObject({ ok: true });
    expect(
      await f.run({
        ...f.request,
        turnId: randomUUID(),
        route: { ...f.request.route, webSearch: { enabled: true } },
      }),
    ).toMatchObject({ ok: true, value: { status: "completed" } });
    const identity = f.profile.issueCallerIdentity(f.sender.id);
    const noWorkspace = { ...identity, workspaceId: "" };
    vi.spyOn(f.profile, "isIssuedCallerIdentity").mockReturnValueOnce(true);
    expect(
      await f.owner.start(
        { sender: f.sender, win: ipc.window(), callerIdentity: noWorkspace },
        f.request,
      ),
    ).toMatchObject({ status: "refused", reason: "unsupported" });
    expect(f.start?.mock.calls.length ?? 0).toBe(Number(enabled));
    expect(await f.runs()).toEqual(saved);
    expect(await f.business()).toEqual(before);
  },
);

function ledger(row: Record<string, unknown>) {
  return JSON.parse(String(row.tool_call_ledger)) as AgentRunLedgerEntry[];
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

it("同じ呼び出し ID を含む応答を実行ごとに記録し、台帳の対象と入力を照合する", async () => {
  const calls = AGENT_APPROVAL_PROTECTED_TOOL_NAMES.map((name) => call(name));
  expect(calls).toHaveLength(14);
  const repeated = call(write.name, "second");
  const excluded = [call("propose_scene_body"), call("get_scene")];
  const f = await fixture(true, [
    response(...calls, ...excluded, repeated, {
      type: "text",
      content: "private-response-marker",
    }),
    response(repeated),
  ]);
  const before = await f.business();
  expect(await f.run()).toMatchObject({
    ok: true,
    value: { status: "completed" },
  });
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.record).toHaveBeenCalledTimes(2);
  expect(f.append).toHaveBeenCalledTimes(2);
  const saved = await f.runs();
  expect(saved).toHaveLength(1);
  const entries = ledger(saved[0]!);
  expect(entries).toHaveLength(16);
  const [first, second] = f.record!.mock.calls.map(([input]) => {
    expect(input).not.toHaveProperty("responseBlocks");
    return input.executionId;
  });
  expect(first).not.toBe(second);
  const expected = [...calls, repeated, repeated].map(
    ({ id, name, input }, i) => ({
      toolCallId: id,
      name,
      canonicalArgs: input,
      executionId: i === 15 ? second : first,
    }),
  );
  expect(entries).toMatchObject(expected);
  expect(entries.filter((e) => e.name === "apply_ai_tree_plan")).toHaveLength(
    1,
  );
  expect(JSON.stringify(saved)).not.toMatch(
    /get_scene|propose_scene_body|private-response-marker/,
  );
  expect(await f.business()).toEqual(before);
  await expect(
    f.native.agentRunAppendToolCalls({
      runId: saved[0]!.run_id,
      entries: [entries[0]],
    }),
  ).rejects.toThrow(/AGENT_RUN/);
  expect(await f.runs()).toEqual(saved);
});

it("通常の書き込みを行い、同じ操作の旧経路では応答だけを受け取る", async () => {
  const f = await fixture(true, [response(write)], true);
  const before = await f.rows("foreshadows");
  expect(await f.run()).toMatchObject({
    ok: true,
    value: { status: "completed" },
  });
  expect(await f.rows("foreshadows")).toHaveLength(before.length + 1);
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.factory).toHaveBeenCalledOnce();
  expect(f.append).toHaveBeenCalledOnce();
  expect(f.owner.activeTurnCount()).toBe(0);
  const saved = await f.runs();
  const old = f.turn(randomUUID());
  await f.insertChat(old.chatSessionId);
  expect(await f.recorder!.start(old)).toMatchObject({ kind: "recorded" });
  const both = await f.runs();
  const businessBefore = await f.business();
  await expectLegacyRefused(f);
  expect(await f.business()).toEqual(businessBefore);
  expect(await f.runs()).toEqual(both);
  expect(await f.legacySend(old.operationId)).toMatchObject({
    ok: true,
    value: { agentAuthorityCapabilities: { [write.id]: expect.any(Object) } },
  });
  const after = await f.runs();
  expect(after[0]).toEqual(saved[0]);
  expect(ledger(after[1]!)).toMatchObject([
    { toolCallId: write.id, name: write.name, canonicalArgs: write.input },
  ]);
});

async function expectLegacyRefused(f: Fixture) {
  f.record!.mockClear();
  expect(isMastraRunRegistered(f.key)).toBe(true);
  expect(await f.legacySend(f.key.operationId)).toEqual({
    ok: true,
    value: response(write),
  });
  expect(f.record).not.toHaveBeenCalled();
}

it.each([false, true])(
  "応答後に窓を閉じた回を一度だけ中断する（終了: %s）",
  async (quit) => {
    const f = await fixture();
    const interrupt = vi.spyOn(f.recorder!, "interrupt");
    const reason = quit ? "app_shutdown" : "renderer_lost";
    expect(await f.run()).toMatchObject({
      ok: true,
      value: { status: "completed" },
    });
    expect(f.sender.listenerCount("destroyed")).toBe(1);
    if (quit) await f.owner.shutdown();
    f.sender.emit("destroyed");
    f.sender.emit("render-process-gone");
    await vi.waitFor(() => expect(isMastraRunRegistered(f.key)).toBe(false));
    expect(interrupt).toHaveBeenCalledExactlyOnceWith(
      { ...f.key, projectId: f.request.projectId },
      reason,
    );
    expect(await f.runs()).toMatchObject([
      { status: "interrupted", interrupt_reason: reason },
    ]);
    expect(f.sender.listenerCount("destroyed")).toBe(0);
  },
);

it("完了の通知を記録した回は窓を閉じても版が同じ", async () => {
  const f = await fixture();
  const interrupt = vi.spyOn(f.recorder!, "interrupt");
  await f.run();
  expect(f.sender.listenerCount("destroyed")).toBe(1);
  const scope = {
    operationId: f.key.operationId,
    projectId: f.request.projectId,
    expectedWorkspacePath: f.workspace,
  };
  for (const payload of [
    {
      ...scope,
      event: "finalizing",
      word: "completed",
      assistantMessageId: f.request.chatMessageId,
    },
    { ...scope, event: "finalized" },
  ]) {
    expect(
      await f.invoke({ sender: f.sender }, AGENT_RUN_NOTIFY_COMMAND, payload),
    ).toEqual({
      ok: true,
      value: { status: "recorded" },
    });
  }
  const completed = await f.runs();
  expect(completed).toMatchObject([{ status: "completed" }]);
  expect(isMastraRunRegistered(f.key)).toBe(false);
  f.sender.emit("destroyed");
  expect(await f.runs()).toEqual(completed);
  expect(interrupt).not.toHaveBeenCalled();
});

it("終端を認識した記録器は中断を断り、登録だけを外す", async () => {
  const f = await fixture();
  await f.run();
  const key = { ...f.key, projectId: f.request.projectId };
  await f.recorder!.finishWithoutMessages(key, "completed");
  const completed = await f.runs();
  expect(completed).toMatchObject([{ status: "completed" }]);
  await expect(
    closeRegistered(key, () => f.recorder!.interrupt(key, "renderer_lost")),
  ).rejects.toThrow("AGENT_RUN_TERMINAL");
  expect(isMastraRunRegistered(key)).toBe(false);
  expect(await f.runs()).toEqual(completed);
});

it("切替成功時は返却済みの回の監視と登録を外す", async () => {
  const f = await fixture();
  await f.run();
  expect(f.sender.listenerCount("destroyed")).toBe(1);
  const lease = await f.recorder!.beginSwitch("workspace_switched");
  await lease.resume(true);
  expect(f.sender.listenerCount("destroyed")).toBe(0);
  expect(isMastraRunRegistered(f.key)).toBe(false);
});

it("送信中の窓の終了で記録を一度だけ中断する", async () => {
  const f = await fixture();
  const interrupt = vi.spyOn(f.recorder!, "interrupt");
  const sent = deferred<void>();
  const pending = deferred<string>();
  f.send.mockImplementationOnce(() => {
    sent.resolve();
    return pending.promise;
  });
  const result = f.run();
  await Promise.race([sent.promise, result]);
  expect(f.send).toHaveBeenCalledOnce();
  expect(isMastraRunRegistered(f.key)).toBe(true);
  expect(await f.runs()).toMatchObject([
    { route: "mastra", status: "running" },
  ]);
  f.sender.emit("destroyed");
  expect(await result).toMatchObject({
    ok: false,
    error: expect.stringContaining("sender-gone"),
  });
  pending.resolve(JSON.stringify(response(write)));
  expect(interrupt).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining(f.key),
    "renderer_lost",
  );
  expect(await f.runs()).toMatchObject([
    { status: "interrupted", interrupt_reason: "renderer_lost", version: 1 },
  ]);
  expect(isMastraRunRegistered(f.key)).toBe(false);
  expect(f.issue).not.toHaveBeenCalled();
});

it("切替の時に保留中の記録の開始（recorder.start）を確かめ、中断の版を固定する", async () => {
  const f = await fixture();
  const hold = await pendingStart(f);
  const lease = await f.owner.quiesceForWorkspaceSwitch();
  await hold.release();
  expect(await hold.interrupt.mock.results[0]!.value).toMatchObject({
    status: "interrupted",
    version: 1,
  });
  expect(await f.recorder!.interruptForSwitch("workspace_switched")).toEqual(
    [],
  );
  await expectInterrupted(f);
  expect(isMastraRunRegistered(f.key)).toBe(false);
  await lease.resume(false);
});

async function pendingStart(f: Fixture) {
  const started = deferred<void>();
  const unblock = deferred<void>();
  const interrupt = vi.spyOn(f.recorder!, "interrupt");
  f.start!.mockImplementationOnce(async (input) => {
    const result = await f.startRun!(input);
    started.resolve();
    await unblock.promise;
    return result;
  });
  const running = f.run();
  await Promise.race([
    started.promise,
    running.then(() => {
      throw new Error("Missing recording start");
    }),
  ]);
  return {
    interrupt,
    async release() {
      expect(await running).toMatchObject({
        ok: false,
        error: expect.stringContaining("workspace-switch"),
      });
      expect(f.send).not.toHaveBeenCalled();
      unblock.resolve();
      await vi.waitFor(() => expect(interrupt).toHaveBeenCalledOnce());
    },
  };
}

async function expectInterrupted(f: Fixture) {
  expect(await f.runs()).toMatchObject([
    {
      status: "interrupted",
      interrupt_reason: "workspace_switched",
      version: 1,
    },
  ]);
  expect(f.issue).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
}

it.each([true, false])(
  "IPC 切替の中断は先行する側によらず一度だけ確定する (owner first: %s)",
  async (ownerFirst) => {
    const f = await fixture();
    const hold = await pendingStart(f);
    const recorder = f.recorder!;
    const begin = recorder.beginSwitch.bind(recorder);
    const batch = vi
      .spyOn(recorder, "beginSwitch")
      .mockImplementationOnce(async (reason) => {
        const first = ownerFirst ? undefined : await begin(reason);
        await hold.release();
        return first ?? begin(reason);
      });
    const result = await f.invoke({ sender: f.sender }, "open_workspace", {
      path: f.workspace,
    });
    expect(result).toMatchObject({ ok: true });
    expect(batch).toHaveBeenCalledOnce();
    await expectInterrupted(f);
    const closed = hold.interrupt.mock.results[0]!.value;
    if (ownerFirst) {
      await expect(closed).resolves.toMatchObject({ status: "interrupted" });
      expect(isMastraRunRegistered(f.key)).toBe(false);
    } else {
      await expect(closed).rejects.toThrow("AGENT_RUN_QUIESCING");
      await expectLegacyRefused(f);
      recorder.forgetAll();
      await expect(
        closeRegistered(f.key, () =>
          recorder.interrupt(f.key, "workspace_switched"),
        ),
      ).rejects.toThrow("AGENT_RUN_NOT_FOUND");
      await expectLegacyRefused(f);
    }
  },
);

it("読み取りだけの応答は Native の所有者と終端の検査を受け、監査 ID だけを記録する", async () => {
  const read = response(call("get_scene"));
  const f = await fixture(true, [read]);
  const before = await f.business();
  for (const condition of ["running", "interrupted", "foreign", "terminal"]) {
    const turnId = randomUUID();
    const chatSessionId = randomUUID();
    await f.insertChat(chatSessionId);
    f.audit.mockClear();
    f.issue.mockClear();
    f.send.mockImplementationOnce(async () => {
      const current = (await f.runs()).at(-1)!;
      const runId = String(current.run_id);
      if (condition === "foreign")
        await f.db
          .prepare("UPDATE agent_runs SET execution_owner=? WHERE run_id=?")
          .run(randomUUID(), runId);
      if (condition === "terminal")
        await f.native.agentRunFinishWithoutMessages({
          runId,
          expectedVersion: 0,
          target: "provider_error",
        });
      if (condition === "interrupted")
        await f.recorder!.interrupt(
          { senderId: f.sender.id, operationId: turnId },
          "workspace_switched",
        );
      return JSON.stringify(read);
    });
    expect(await f.run({ ...f.request, turnId, chatSessionId })).toMatchObject({
      ok: true,
      value: { status: "completed" },
    });
    const current = (await f.runs()).at(-1)!;
    const executionId = f.record!.mock.calls.at(-1)![0].executionId;
    const accepted = condition === "running" || condition === "interrupted";
    expect(f.audit).toHaveBeenCalledOnce();
    expect(f.issue).toHaveBeenCalledTimes(Number(accepted));
    expect(JSON.parse(String(current.audit_execution_ids))).toEqual(
      accepted ? [executionId] : [],
    );
    expect(ledger(current)).toEqual([]);
    expect(f.append).not.toHaveBeenCalled();
    if (condition === "interrupted") {
      const recorded = f.record!.mock.calls.at(-1)![0];
      await expect(
        f.recorder!.recordResponse({
          ...recorded,
          executionId: randomUUID(),
          toolUses: [write],
        }),
      ).resolves.toBe("failed");
      expect(f.append).not.toHaveBeenCalled();
    }
  }
  expect(await f.business()).toEqual(before);
});

function nativePayload(turn: ReturnType<Fixture["turn"]>) {
  return {
    runId: randomUUID(),
    projectId: turn.projectId,
    chatSessionId: turn.chatSessionId,
    turnId: turn.operationId,
    route: turn.route,
    originUserMessageId: turn.userMessageId,
    originAssistantMessageId: turn.assistantMessageId,
    modelProviderId: turn.providerId,
    modelId: turn.modelId,
    endpointHash: turn.endpointHash,
  };
}

async function expectBlocked(f: Fixture, chatSessionId: string) {
  const next = f.turn(chatSessionId);
  await expect(f.native.agentRunStart(nativePayload(next))).rejects.toThrow(
    "AGENT_RUN_UNFINISHED_SESSION_EXISTS",
  );
  expect(await f.recorder!.start(next)).toEqual({ kind: "unrecorded" });
  expect(await f.legacySend(next.operationId)).toEqual({
    ok: true,
    value: response(write),
  });
}

it("会話の未完了状態ごとに Native と旧経路の開始結果を照合する", async () => {
  const f = await fixture();
  const recorder = f.recorder!;
  for (const status of [
    "running",
    "waiting_user",
    "waiting_approval",
    "finalizing",
    "interrupted",
  ]) {
    const turn = f.turn(status);
    await f.insertChat(status);
    const result = await recorder.start(turn);
    if (result.kind !== "recorded") throw new Error("Missing fixture run");
    const { runId } = result;
    if (status === "finalizing")
      await recorder.beginFinalizing(
        turn,
        "completed",
        turn.assistantMessageId,
      );
    if (status === "interrupted")
      await recorder.interrupt(turn, "renderer_lost");
    if (status === "waiting_user" || status === "waiting_approval") {
      const executionId = randomUUID();
      const tool = status === "waiting_user" ? call("ask_user") : write;
      expect(
        await recorder.recordResponse({
          ...turn,
          executionId,
          chatMessageId: turn.assistantMessageId,
          model: turn.modelId,
          toolUses: [tool],
        }),
      ).toBe("recorded");
      const [{ argsDigest }] = ledger((await f.runs()).at(-1)!);
      const interaction = {
        runId,
        expectedVersion: 0,
        executionId,
        toolCallId: tool.id,
        argsDigest,
        interactionId: randomUUID(),
        request: "fixture",
      };
      if (status === "waiting_user")
        await f.native.agentRunOpenQuestion!(interaction);
      else
        await f.native.agentRunOpenApproval({
          ...interaction,
          toolName: tool.name,
          targetBasis: null,
        });
    }
    recorder.forgetAll();
    const prior = await f.runs();
    expect(prior.at(-1)).toMatchObject({ status });
    await expectBlocked(f, status);
    expect(await f.runs()).toEqual(prior);
  }
  f.nativeStart.mockRejectedValueOnce(new Error("AGENT_RUN_READ_FAILED"));
  const unavailable = f.turn(f.request.chatSessionId);
  expect(await recorder.start(unavailable)).toEqual({ kind: "unrecorded" });
  expect(await f.legacySend(unavailable.operationId)).toEqual({
    ok: true,
    value: response(write),
  });
  const next = f.turn(unavailable.chatSessionId);
  expect(
    await recorder.start({
      ...next,
      userMessage: "fixture",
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
        limits: { tokenBudget: 19200, maxToolCalls: 12, maxUserQuestions: 8 },
      },
    }),
  ).toMatchObject({ kind: "recorded" });
  expect((await f.runs()).at(-1)!.checkpoint).not.toBeNull();
  expect(await f.legacySend(next.operationId)).toMatchObject({
    ok: true,
    value: { agentAuthorityCapabilities: { [write.id]: expect.any(Object) } },
  });
});

it("別の持ち主が残した実行中の Mastra の行を回収する", async () => {
  const f = await fixture();
  const recorder = f.recorder!;
  const { path: other } = JSON.parse(
    await f.native.seedSampleWorkspace("ja", policy),
  ) as { path: string };
  expect(other).not.toBe(f.workspace);
  const open = async (path: string) => {
    expect(
      await f.invoke({ sender: f.sender }, "open_workspace", { path }),
    ).toMatchObject({ ok: true });
  };
  const started = await recorder.start({
    ...f.turn(f.request.chatSessionId),
    route: "mastra",
    mastraMemoryTurn: true,
  });
  if (started.kind !== "recorded") throw new Error("Missing fixture run");
  const { runId } = started;
  const running = { run_id: runId, route: "mastra", status: "running" };
  expect(await f.runs()).toMatchObject([running]);

  const interrupt = vi
    .spyOn(f.native, "agentRunInterrupt")
    .mockRejectedValue(new Error("interrupt refused"));
  try {
    await open(other);
    expect(interrupt).toHaveBeenCalledWith(
      expect.objectContaining({ runId, reason: "workspace_switched" }),
    );
  } finally {
    interrupt.mockRestore();
  }
  await open(f.workspace);
  expect(await f.runs()).toMatchObject([running]);
  const status = JSON.parse(await f.native.agentRunGetStatus({ runId }));
  expect(status).toMatchObject({ ownedByCaller: false });
  expect(await recorder.recoverWorkspace({ minActivityAgeSecs: 0 })).toEqual({
    kind: "done",
    results: [{ runId, outcome: "interrupted" }],
    ownLeftovers: [],
    ownerFailures: 0,
  });
  expect(await f.runs()).toMatchObject([
    { ...running, status: "interrupted", interrupt_reason: "app_shutdown" },
  ]);
});

it("前の起動のロックと活動時刻の両方を確かめて実行中の行だけを回収する", async () => {
  const f = await fixture();
  const active = nativePayload(f.turn(f.request.chatSessionId));
  const finishing = nativePayload(f.turn(randomUUID()));
  await f.insertChat(finishing.chatSessionId);
  await f.db.close();
  await f.shutdown();
  const root = path.dirname(f.appData);
  const previous = path.join(root, "previous");
  const workspace = path.join(root, "reopened");
  await rename(f.workspace, previous);
  // 前の起動で Native の行を作り、終了までは所有者のロックを保持する。
  const child = execFile(
    process.execPath,
    [
      "-e",
      `
    const [addon,appData,workspace,first,second] = process.argv.slice(1);
    (async()=>{
      const native = new (require(addon).Backend)(appData);
      await native.openWorkspace(workspace);
      await native.agentRunStart(JSON.parse(first));
      const next = JSON.parse(second);
      await native.agentRunStart(next);
      await native.agentRunBeginFinalizing({runId:next.runId,version:0,expectedStatus:'running',target:'completed',assistantMessageId:next.originAssistantMessageId});
      await native.shutdownWorkspaceLifecycle();
      process.stdout.write('ready');
      process.stdin.resume();
      process.stdin.once('end',()=>process.exit(0));
    })().catch(error=>{console.error(error);process.exit(1)});`,
      addon,
      f.appData,
      previous,
      JSON.stringify(active),
      JSON.stringify(finishing),
    ],
    { timeout: 60000 },
  );
  const closed = once(child, "close");
  const close = async () => {
    child.stdin!.end();
    expect((await closed)[0]).toBe(0);
  };
  onTestFinished(async () => {
    if (child.exitCode === null) await close();
  });
  const ready = await Promise.race([once(child.stdout!, "data"), closed]);
  expect(String(ready[0])).toContain("ready");
  await rename(previous, workspace);
  const reopened = await fixture(true, [], false, {
    workspace,
    appData: f.appData,
    request: f.request,
  });
  const { native } = reopened;
  const recover = async (minActivityAgeSecs: number) =>
    JSON.parse(
      await native.agentRunRecover!({
        minActivityAgeSecs,
        finalizingEvidence: [],
      }),
    );
  const refused = () => expectBlocked(reopened, active.chatSessionId);
  await refused();
  expect(await recover(0)).toEqual([{ outcome: "recovered", results: [] }]);
  await close();
  expect(await recover(86400)).toEqual([{ outcome: "recovered", results: [] }]);
  await refused();
  const recovered = await recover(0);
  expect(recovered).toMatchObject([{ outcome: "recovered" }]);
  expect(
    recovered[0].results.filter(
      (result: { outcome: string }) => result.outcome === "interrupted",
    ),
  ).toEqual([{ runId: active.runId, version: 1, outcome: "interrupted" }]);
  expect(
    JSON.parse(await native.agentRunGetStatus({ runId: finishing.runId })),
  ).toMatchObject({ status: "finalizing" });
  await refused();
});
