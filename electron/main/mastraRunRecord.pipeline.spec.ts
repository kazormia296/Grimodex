import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  AGENT_APPROVAL_ANSWER_COMMAND,
  AGENT_APPROVAL_GET_COMMAND,
  AGENT_APPROVAL_PROTECTED_TOOL_NAMES,
} from "../shared/agentApprovalChannel.js";
import { AGENT_RUN_NOTIFY_COMMAND } from "../shared/agentRunLifecycleWire.js";
import {
  AGENT_RUN_LEDGER_ENTRY_ARGS_MAX_BYTES,
  AGENT_RUN_LEDGER_MAX_BYTES,
  AGENT_RUN_LEDGER_MAX_ENTRIES,
} from "../shared/agentRunLimits.js";
import { AGENT_RUN_RESUME_COMMANDS } from "../shared/agentRunResumeWire.js";
import {
  IPC,
  MASTRA_AGENT_TURN_QUESTION_EVENT,
  bindCanonicalAuthorityContext,
  type CommandArgs,
  type Envelope,
  type NapiBackendLike,
} from "../shared/ipcContract.js";
import {
  HOLD_EVENT_STICKIES,
  MASTRA_AGENT_TURN_ANSWER_COMMAND,
  MASTRA_AGENT_TURN_CANCEL_COMMAND,
  MASTRA_AGENT_TURN_START_COMMAND,
  type MastraAgentTurnQuestionPayload,
  type MastraAgentTurnStartRequest,
} from "../shared/mastraAgentTurnWire.js";
import { screenAnswer } from "./mastraScreenRequest.testSupport.js";
import { createPerCodePointTokenizer } from "../shared/mastraRead/tokenizer.testSupport.js";
import { MASTRA_APPROVAL_TOOLS } from "./agentApprovalProtectedTools.js";
import { createAgentApprovalRuns } from "./agentApprovalRuns.js";
import { createAgentApprovalWaits } from "./agentApprovalWaits.js";
import {
  createAgentApprovalChangedHandler,
  createAgentApprovalIpcWiring,
} from "./agentApprovalWiring.js";
import { AGENT_APPROVAL_WAIT_TIMEOUT_MS } from "./agentApprovalExchange.js";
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
import { canonicalJson, sha256Hex } from "./mainGrant.js";
import { closeRegistered, isMastraRunRegistered } from "./mastraRunRegistry.js";
import { openSqliteInChildProcess } from "./sqliteChildProcess.testSupport.js";
import { deferred } from "../test-fixtures/deferred.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";
import { resolveAgentRunBinding } from "./agentRunStartBinding.js";
import type {
  AgentAuditRequest,
  AgentWireResponse,
} from "./mastra/agentWire.js";
import { MemoryRuntimeOwner } from "./mastra/memoryRuntimeOwner.js";
import type { NativeMemoryBackend } from "./mastra/napiMemoryBackend.js";
import { createMastraTurnOwner } from "./mastraTurnOwner.js";
import type { SingleShotRoundTrip } from "./mastraSingleShot.js";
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
  BrowserWindow: {
    fromWebContents: ipc.window,
    getAllWindows: () => [ipc.window()],
  },
  dialog: {},
  ipcMain: { handle: ipc.handle, on: vi.fn() },
}));
/** AI が詳細を読んだ後にする出来事と、その版。 */
const readEvents = vi.hoisted(() => new Map<string, number>());
vi.mock("../shared/agentEventReads.js", async (original) =>
  (await import("./agentEventReads.testSupport.js")).startWithReadEvents(
    original,
    readEvents,
  ),
);
vi.mock("./windows.js", async (original) => ({
  ...(await original<typeof import("./windows.js")>()),
  getWindow: ipc.window,
}));

// 構成案の適用は共有の定数がないため、ここで名前を 1 つ決める（呼びの引数に文字列を直接置かない）。
const AI_TREE_PLAN_APPLY_COMMAND = "ai_tree_plan_apply";

type Recorder = ReturnType<typeof createAgentRunRecorder>;
type Native = NapiBackendLike &
  NativeMemoryBackend &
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
  saves?: { refusedNewMessages: number; failedMessages: number }[],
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
  const waits = createAgentApprovalWaits();
  const runsForApproval = createAgentApprovalRuns({
    onChanged: (change) => changed(change),
  });
  const notification = vi.fn(
    (_id: number, _channel: string, _payload: unknown) => true,
  );
  const changed = createAgentApprovalChangedHandler({
    runs: runsForApproval,
    waits,
    send: notification,
  });
  const factory = vi.fn(createProductAgentRunRecording);
  const recording: ProductAgentRunRecording = enabled
    ? factory({
        backend,
        profile,
        approvalRuns: runsForApproval,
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
  const memoryTurns: boolean[] = [];
  // 作品の記憶を有効にする試験は、段を記録する回になるので真にする。
  const steps = { expected: false };
  // 単発の送信の 1 往復の差し込み（生成時の引数だけ。送信は backend へ通す）。
  const singleShotRoundTrip = vi.fn<SingleShotRoundTrip>(async (input) =>
    input.send(input.request, { signal: input.signal }),
  );
  const owner = createMastraTurnOwner({
    singleShotRoundTrip,
    ...("recordingState" in recording && { runRecording: recording }),
    approval: {
      runs: runsForApproval,
      waits,
      recorder: recording.approvalRecorder,
    },
    ...(saves && {
      memoryOwner: new MemoryRuntimeOwner(backend),
      memoryRunRecorder: recorder,
    }),
    open: true,
    backend,
    profile,
    secrets,
    tokenizer: createPerCodePointTokenizer(),
    agentAuthorityRequestId,
    bindWriteCapability: consumeAndBindAgentAuthorityCapability,
    sendWriteCompleted: () => true,
    sendQuestion: (_, question) => {
      if (question.toolName !== HOLD_EVENT_STICKIES) {
        sender.send(IPC.event, MASTRA_AGENT_TURN_QUESTION_EVENT, question);
        return true;
      }
      queueMicrotask(
        () =>
          void invoke(
            { sender },
            MASTRA_AGENT_TURN_ANSWER_COMMAND,
            screenAnswer(question),
          ),
      );
      return true;
    },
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
    loadReadBindings: () => import("./mastraTurnReadBindings.js"),
    loadRuntime: async () => ({
      createMastraAgentRuntime: () => ({
        async runTurn(input) {
          expect(!!input.memory?.durableRun).toBe(steps.expected);
          memoryTurns.push(!!input.memory);
          if (saves && input.memory) {
            expect(
              (await runs()).filter((row) => row.status === "running"),
            ).toMatchObject([{ chat_session_id: request.chatSessionId }]);
            for (const outcome of saves) input.memory!.onSaveOutcome!(outcome);
          }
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
              const tool = reply.blocks.find(
                (block) => block.type === "tool_use",
              );
              const binding = input.bindings?.find(
                ({ name }) => name === tool?.name,
              );
              if (!tool || !binding) throw new Error("Missing writer");
              await binding.execute(tool.input, {
                toolCallId: tool.id,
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
    undefined,
    undefined,
    createAgentApprovalIpcWiring({ runs: runsForApproval, waits }),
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
    notification,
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
    memoryTurns,
    steps,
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
    singleShotRoundTrip,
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
        { toolCallId: write.id, name: write.name, canonicalArgs: null },
      ]);
      expect(f.record!.mock.calls[0]![0]).not.toHaveProperty("responseBlocks");
    }
    const singleShotCalls = f.singleShotRoundTrip.mock.calls.length;
    const singleShotArgs = {
      messages: [{ role: "user", content: "単発の確認" }],
      provider: "openai-compatible",
      apiVariant: "slot-variant",
      auditContext: {
        operationId: randomUUID(),
        executionId: randomUUID(),
        pathId: "chat_main",
        expectedWorkspacePath: f.workspace,
        projectId: f.request.projectId,
        parentExecutionId: null,
      },
    };
    expect(
      await f.invoke({ sender: f.sender }, "send_chat_message", singleShotArgs),
    ).toMatchObject({ ok: true });
    // 差し込んだ往復と Native の送信が同じ引数で 1 回ずつ通ることを確かめる。
    expect(f.singleShotRoundTrip.mock.calls.length).toBe(singleShotCalls + 1);
    expect(f.singleShotRoundTrip.mock.calls.at(-1)?.[0].request).toEqual(
      singleShotArgs,
    );
    const route = { ...f.request.route, webSearch: { enabled: true } };
    if (enabled) {
      // 記録対象外の検索でも、先の回の保存中に同じ会話を使えない。
      expect(await f.run({ ...nextTurn(f), route })).toMatchObject({
        ok: false,
      });
      expect(f.send).toHaveBeenCalledOnce();
    }
    const webChat = randomUUID();
    await f.insertChat(webChat);
    expect(await f.run({ ...nextTurn(f, webChat), route })).toMatchObject({
      ok: true,
      value: { status: "completed" },
    });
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

it.each([false, true])(
  "作品の記憶が有効な回だけ承認する3種の全文を台帳に残す（%s）",
  async (enabled) => {
    const calls = AGENT_APPROVAL_PROTECTED_TOOL_NAMES.map((name) => call(name));
    const f = await fixture(true, [response(...calls)], false, undefined, []);
    await f.native.authorMemorySettingSet!(f.workspace, f.request.projectId, {
      key: "workingMemory",
      value: enabled,
    });
    f.steps.expected = enabled;
    expect(await f.run()).toMatchObject({
      ok: true,
      value: { status: "completed" },
    });
    const entries = ledger((await f.runs())[0]!);
    expect(entries).toMatchObject(
      calls.map(({ name, id, input }) => ({
        name,
        toolCallId: id,
        argsDigest: expect.any(String),
        canonicalArgs:
          enabled && MASTRA_APPROVAL_TOOLS.has(name) ? input : null,
      })),
    );
  },
);

it("同じ呼び出し ID を含む応答を実行ごとに記録し、台帳の対象と入力を照合する", async () => {
  const calls = AGENT_APPROVAL_PROTECTED_TOOL_NAMES.map((name) => call(name));
  expect(calls).toHaveLength(14);
  const repeated = call(write.name, "second");
  const compact = [call("propose_scene_body"), call("get_scene")];
  const f = await fixture(true, [
    response(...calls, ...compact, repeated, {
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
  expect(entries).toHaveLength(18);
  const [first, second] = f.record!.mock.calls.map(([input]) => {
    expect(input).not.toHaveProperty("responseBlocks");
    return input.executionId;
  });
  expect(first).not.toBe(second);
  const entry = ({ id, name }: typeof repeated) => ({
    toolCallId: id,
    name,
    canonicalArgs: null,
    argsDigest: expect.any(String),
    executionId: first,
  });
  expect(entries).toMatchObject([
    ...calls.map(entry),
    ...compact.map(({ id, name, input }) => ({
      toolCallId: id,
      name,
      canonicalArgs: null,
      argsDigest: sha256Hex(canonicalJson(input)),
      executionId: first,
      capabilityState: "not_issued",
      executionState: "pending",
    })),
    entry(repeated),
    { ...entry(repeated), executionId: second },
  ]);
  expect(entries.filter((e) => e.name === "apply_ai_tree_plan")).toHaveLength(
    1,
  );
  expect(JSON.stringify(saved)).not.toMatch(/input-|private-response-marker/);
  expect(await f.business()).toEqual(before);
  await expect(
    f.native.agentRunAppendToolCalls({
      runId: saved[0]!.run_id,
      entries: [entries[0]],
    }),
  ).rejects.toThrow(/AGENT_RUN/);
  expect(await f.runs()).toEqual(saved);
});

it.each(["approved", "rejected", "timeout"])(
  "Mastra の削除を実際の承認待ちから決着する: %s",
  async (decision) => {
    const eventId = randomUUID();
    const f = await fixture(
      true,
      [response({ ...call("delete_event"), input: { eventId } })],
      true,
    );
    const { projectId, chatSessionId } = f.request;
    await f.native.agentEventCreate({
      ...bindCanonicalAuthorityContext(
        {
          projectId,
          requestId: randomUUID(),
          sessionId: "writer",
          executionId: randomUUID(),
          mainOwnedProvenanceId: randomUUID(),
        },
        "interactive-agent-command",
      ),
      eventId,
      title: "Event",
      startTime: 0,
    });
    readEvents.set(eventId, 1);
    onTestFinished(() => readEvents.clear());
    const exists = async () =>
      (await f.rows("events")).some((row) => row.id === eventId);
    if (decision === "timeout")
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const open = vi.spyOn(f.recorder!, "openApproval");
    const started = f.run({ ...f.request, tools: ["delete_event"] });
    try {
      await vi.waitFor(() => expect(f.notification).toHaveBeenCalledOnce(), {
        timeout: 10000,
      });
      const { interactionId } = f.notification.mock.calls[0]![2] as {
        interactionId: string;
      };
      const scope = { projectId, interactionId };
      expect(f.notification.mock.calls[0]![2]).toEqual({
        ...scope,
        conversationId: chatSessionId,
      });
      expect(
        await f.invoke({ sender: f.sender }, AGENT_APPROVAL_GET_COMMAND, scope),
      ).toMatchObject({
        ok: true,
        value: { kind: "awaiting", card: { toolName: "delete_event" } },
      });
      expect(await exists()).toBe(true);
      expect(ledger((await f.runs())[0]!)).toMatchObject([
        { name: "delete_event", canonicalArgs: null },
      ]);
      const pending = await f.rows("agent_run_interactions");
      expect(pending).toMatchObject([{ status: "pending" }]);
      const [first] = open.mock.calls[0]!;
      await expect(
        f.native.agentRunOpenApproval({
          ...first,
          interactionId: randomUUID(),
          expectedVersion: first.expectedVersion + 1,
        }),
      ).rejects.toThrow("AGENT_RUN_PENDING_INTERACTION_EXISTS");
      expect(await f.run(nextTurn(f))).toMatchObject({
        ok: false,
        error: "MASTRA_AGENT_TURN_FAILED",
      });
      expect(f.send).toHaveBeenCalledOnce();
      expect(await f.rows("agent_run_interactions")).toEqual(pending);
      if (decision === "timeout")
        await vi.advanceTimersByTimeAsync(AGENT_APPROVAL_WAIT_TIMEOUT_MS);
      else
        expect(
          await f.invoke({ sender: f.sender }, AGENT_APPROVAL_ANSWER_COMMAND, {
            ...scope,
            decision,
          }),
        ).toMatchObject({ ok: true, value: "accepted" });
      const result = await started;
      if (decision === "approved")
        expect(result).toMatchObject({
          ok: true,
          value: { status: "completed" },
        });
      expect(await exists()).toBe(decision !== "approved");
      expect(await f.rows("agent_run_interactions")).toMatchObject([
        { status: decision === "timeout" ? "pending" : "resolved" },
      ]);
      if (decision === "timeout")
        expect(await f.runs()).toMatchObject([{ status: "interrupted" }]);
    } finally {
      vi.useRealTimers();
      f.owner.forceStopForProfileEgress();
      await started;
    }
  },
);

it.each([false, true])(
  "承認した構成案を画面から一度だけ適用する（invoke 前の Stop: %s）",
  async (stop) => {
    const scene = { tempId: "tmp:scene", nodeType: "scene", title: "朝" };
    const tool = {
      ...call("apply_ai_tree_plan"),
      input: {
        kind: "scaffold",
        ops: [{ op: "create", ...scene, parentRef: null }],
      },
    };
    const f = await fixture(true, [response(tool)], true);
    const { projectId, turnId, writerSessionId } = f.request;
    const invoke = (cmd: string, args: unknown) =>
      f.invoke({ sender: f.sender }, cmd, args);
    const writer = vi.spyOn(f.native, "aiTreePlanApply");
    const nodes = () =>
      f.db
        .prepare("SELECT id, title FROM tree_nodes WHERE project_id = ?")
        .all(projectId);
    const entries = async () => (await f.runs()).flatMap(ledger);
    const started = f.run({ ...f.request, tools: [tool.name] });
    try {
      await vi.waitFor(() => expect(f.notification).toHaveBeenCalledOnce(), {
        timeout: 10000,
      });
      const { interactionId } = f.notification.mock.calls[0]![2] as {
        interactionId: string;
      };
      const scope = { projectId, interactionId };
      expect(await invoke(AGENT_APPROVAL_GET_COMMAND, scope)).toMatchObject({
        ok: true,
        value: { kind: "awaiting", card: { toolName: tool.name } },
      });
      expect(
        await invoke(AGENT_APPROVAL_ANSWER_COMMAND, {
          ...scope,
          decision: "approved",
        }),
      ).toEqual({ ok: true, value: "accepted" });
      const question = await vi.waitFor(
        () => {
          const sent = f.sender.send.mock.calls.find(
            ([channel, event]) =>
              channel === IPC.event &&
              event === MASTRA_AGENT_TURN_QUESTION_EVENT,
          );
          expect(sent).toBeDefined();
          return sent![2] as MastraAgentTurnQuestionPayload;
        },
        { timeout: 10000 },
      );
      expect(question).toMatchObject({
        turnId,
        toolCallId: tool.id,
        toolName: tool.name,
      });
      const { toolCallId, toolName } = question;
      const { capability, executionId, chatMessageId, mainOwnedProvenanceId } =
        question.authorization!;
      const entry = {
        name: toolName,
        executionId,
        toolCallId,
        mainOwnedProvenanceId,
      };
      expect(await entries()).toMatchObject([
        { ...entry, capabilityState: "issued", executionState: "pending" },
      ]);
      expect(writer).not.toHaveBeenCalled();
      expect(await nodes()).toEqual([]);
      const id = randomUUID();
      const requestId = agentAuthorityRequestId({
        toolName,
        projectId,
        executionId,
        toolCallId,
      });
      const payload = {
        ...question.args,
        projectId,
        requestId,
        origin: "ai-apply",
        sessionId: writerSessionId,
        toolCallId,
        executionId,
        chatMessageId,
        mainOwnedProvenanceId,
        agentAuthorityCapability: capability,
        redo: false,
        updatedAt: new Date().toISOString(),
        creates: [
          { ...scene, id, parentId: null, sortOrder: "a0", synopsis: null },
        ],
        updates: [],
      };
      const apply = () =>
        invoke(AI_TREE_PLAN_APPLY_COMMAND, {
          payload: structuredClone(payload),
        });
      if (stop) {
        expect(
          await invoke(MASTRA_AGENT_TURN_CANCEL_COMMAND, { turnId }),
        ).toMatchObject({
          ok: true,
          value: { status: "ok", found: true },
        });
        expect(await apply()).toMatchObject({ ok: false });
        await started;
        expect(writer).not.toHaveBeenCalled();
        expect(await nodes()).toEqual([]);
        return;
      }
      expect(await apply()).toMatchObject({
        ok: true,
        value: { changeEventUid: requestId, undoJournalId: requestId },
      });
      const settled = await entries();
      expect(settled).toMatchObject([
        { ...entry, capabilityState: "consumed", executionState: "committed" },
      ]);
      expect(await apply()).toMatchObject({ ok: false });
      expect(writer).toHaveBeenCalledOnce();
      expect(await nodes()).toEqual([{ id, title: scene.title }]);
      expect(await entries()).toEqual(settled);
      expect(
        await invoke(MASTRA_AGENT_TURN_ANSWER_COMMAND, {
          requestId: question.requestId,
          result: {
            name: toolName,
            toolCallId,
            content: { createdIds: [id] },
            undoId: requestId,
            summary: "ok",
            tokensUsed: 1,
          },
        }),
      ).toMatchObject({ ok: true, value: { status: "accepted" } });
      expect(await started).toMatchObject({
        ok: true,
        value: { status: "completed" },
      });
    } finally {
      f.owner.forceStopForProfileEgress();
      await started;
    }
  },
);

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

it("二つの窓から同じ会話を始めても先の回だけを送り、別の会話は通す", async () => {
  const f = await fixture();
  const otherChat = randomUUID();
  await f.insertChat(otherChat);
  const held = deferred<string>();
  const entered = deferred<void>();
  f.send.mockImplementationOnce(() => {
    entered.resolve();
    return held.promise;
  });
  const first = f.run();
  await Promise.race([entered.promise, first]);
  expect(f.send).toHaveBeenCalledOnce();
  expect(await f.run(nextTurn(f))).toMatchObject({ ok: false });
  const sender = Object.assign(new EventEmitter(), {
    id: 8,
    isDestroyed: () => false,
    send: vi.fn(),
  });
  ipc.window.mockReturnValue(
    Object.assign(new EventEmitter(), {
      id: 2,
      webContents: sender,
      isDestroyed: () => false,
    }),
  );
  const peer = (chatSessionId: string) =>
    f.invoke({ sender }, MASTRA_AGENT_TURN_START_COMMAND, {
      ...f.request,
      turnId: randomUUID(),
      chatMessageId: randomUUID(),
      userMessageId: randomUUID(),
      chatSessionId,
    });
  try {
    // refused なら画面が旧経路で再送するため、エラーで止める。
    expect(await peer(f.request.chatSessionId)).toMatchObject({ ok: false });
    expect(f.send).toHaveBeenCalledOnce();
    expect(await peer(otherChat)).toMatchObject({
      ok: true,
      value: { status: "completed" },
    });
  } finally {
    held.resolve(JSON.stringify(response(write)));
    await first;
  }
  expect(await first).toMatchObject({
    ok: true,
    value: { status: "completed" },
  });
  // 返却済みでも元の窓が保存中の回は奪わない。
  expect(await peer(f.request.chatSessionId)).toMatchObject({ ok: false });
  expect(f.send).toHaveBeenCalledTimes(2);
  expect(await f.runs()).toMatchObject([
    { chat_session_id: f.request.chatSessionId, status: "running" },
    { chat_session_id: otherChat, status: "running" },
  ]);
});

it.each([
  [0, 0, "completed", "completed"],
  [1, 0, "failed", "record_failed"],
  [0, 1, "failed", "record_failed"],
] as const)(
  "記憶の保存結果（拒否 %i 件・失敗 %i 件）を画面からの完了通知に反映する",
  async (refusedNewMessages, failedMessages, status, terminal_reason) => {
    const f = await fixture(true, [response(write)], false, undefined, [
      { refusedNewMessages, failedMessages },
      { refusedNewMessages: 0, failedMessages: 0 },
    ]);
    expect(await f.run()).toMatchObject({
      ok: true,
      value: { status: "completed" },
    });
    expect(f.start).toHaveBeenCalledOnce();
    expect(f.send).toHaveBeenCalledOnce();
    await notifyCompleted(f);
    expect(await f.runs()).toMatchObject([{ status, terminal_reason }]);
    expect(isMastraRunRegistered(f.key)).toBe(false);
  },
);

it("記憶の開始待ちの完了通知は受けず、保存拒否後の closed も完了にしない", async () => {
  const f = await fixture(true, [response(write)], false, undefined, [
    { refusedNewMessages: 1, failedMessages: 0 },
  ]);
  const closed = () =>
    f.invoke({ sender: f.sender }, AGENT_RUN_NOTIFY_COMMAND, {
      operationId: f.key.operationId,
      projectId: f.request.projectId,
      expectedWorkspacePath: f.workspace,
      event: "closed",
      word: "limit_tokens",
    });
  const early = deferred<Envelope>();
  f.start!.mockImplementationOnce(async (input) => {
    const result = await f.startRun!(input);
    early.resolve(await closed());
    return result;
  });
  const result = await f.run();
  expect(await early.promise).toEqual({
    ok: true,
    value: { status: "unrecorded" },
  });
  expect(result).toMatchObject({ ok: true, value: { status: "completed" } });
  expect(await closed()).toEqual({ ok: true, value: { status: "recorded" } });
  expect(await f.runs()).toMatchObject([
    { status: "failed", terminal_reason: "record_failed" },
  ]);
});

async function notifyCompleted(f: Fixture, turn = f.request) {
  const scope = {
    operationId: turn.turnId,
    projectId: f.request.projectId,
    expectedWorkspacePath: f.workspace,
  };
  for (const payload of [
    {
      ...scope,
      event: "finalizing",
      word: "completed",
      assistantMessageId: turn.chatMessageId,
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
}

it.each(["success", "failure", "never"] as const)(
  "6 秒後の終端通知が %s でも、窓を閉じずに次の送信へ進める",
  async (outcome) => {
    const f = await fixture();
    await f.run();
    const original = (await f.runs())[0]!;
    const scope = {
      operationId: f.request.turnId,
      projectId: f.request.projectId,
      expectedWorkspacePath: f.workspace,
    };
    expect(
      await f.invoke({ sender: f.sender }, AGENT_RUN_NOTIFY_COMMAND, {
        ...scope,
        event: "finalizing",
        word: "completed",
        assistantMessageId: f.request.chatMessageId,
      }),
    ).toEqual({ ok: true, value: { status: "recorded" } });
    const finish = f.recorder!.finishFinalizing.bind(f.recorder);
    const delayedFinish = vi
      .spyOn(f.recorder!, "finishFinalizing")
      .mockImplementation(async (key) => {
        if (outcome === "never") return await new Promise<never>(() => {});
        await new Promise<void>((resolve) => setTimeout(resolve, 6_100));
        const result = await finish(key);
        if (outcome === "failure") throw new Error("AGENT_RUN_TERMINAL");
        return result;
      });
    const terminal = f.invoke({ sender: f.sender }, AGENT_RUN_NOTIFY_COMMAND, {
      ...scope,
      event: "finalized",
    });
    await expect(terminal).resolves.toEqual({
      ok: true,
      value: { status: "unrecorded" },
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 1_200));
    delayedFinish.mockRestore();

    const next = nextTurn(f);
    if (outcome === "never") {
      expect(await f.run(next)).toMatchObject({ ok: false });
      expect(await f.runs()).toMatchObject([
        { run_id: original.run_id, status: "finalizing" },
      ]);
      // Main の sender 終了経路で中断を記録し、時間だけでは owner を外さない。
      f.sender.emit("destroyed");
      await expect
        .poll(async () => (await f.runs())[0]?.status)
        .toBe("interrupted");
      const status = await f.invoke(
        { sender: f.sender },
        AGENT_RUN_RESUME_COMMANDS.interruptedStatus,
        {
          projectId: f.request.projectId,
          chatSessionId: f.request.chatSessionId,
          expectedWorkspacePath: f.workspace,
        },
      );
      expect(status).toMatchObject({
        ok: true,
        value: {
          status: "found",
          originRoute: "mastra",
          runId: original.run_id,
        },
      });
      const statusValue = (
        status as { value: { runId: string; version: number } }
      ).value;
      expect(
        await f.invoke(
          { sender: f.sender },
          AGENT_RUN_RESUME_COMMANDS.closeAfterPreserve,
          {
            projectId: f.request.projectId,
            chatSessionId: f.request.chatSessionId,
            expectedWorkspacePath: f.workspace,
            runId: statusValue.runId,
            expectedVersion: statusValue.version,
            operationId: randomUUID(),
          },
        ),
      ).toMatchObject({ ok: true, value: { status: "discarded" } });
    }
    const nextResult = await f.run(next);
    expect(nextResult).toMatchObject({
      ok: true,
      value: { status: "completed" },
    });
    await notifyCompleted(f, next);
    const rows = await f.runs();
    expect(rows).toHaveLength(2);
    expect(
      rows.find(({ run_id }) => run_id === original.run_id)?.status,
    ).toMatch(/^(completed|failed|cancelled|discarded)$/u);
    expect(f.send).toHaveBeenCalledTimes(2);
  },
);

it("完了の通知を記録した回は窓を閉じても版が同じ", async () => {
  const f = await fixture();
  const interrupt = vi.spyOn(f.recorder!, "interrupt");
  await f.run();
  expect(f.sender.listenerCount("destroyed")).toBe(1);
  await notifyCompleted(f);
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

it("読みの実行後も台帳は pending のままで、回を完了すると空になる", async () => {
  const read = { ...call("list_chapters"), input: {} };
  const f = await fixture(true, [response(read)], true);
  expect(await f.run({ ...f.request, tools: [read.name] })).toMatchObject({
    ok: true,
    value: { status: "completed" },
  });
  expect(ledger((await f.runs())[0]!)).toMatchObject([
    { name: read.name, canonicalArgs: null, executionState: "pending" },
  ]);
  await notifyCompleted(f);
  expect(await f.runs()).toMatchObject([
    { status: "completed", tool_call_ledger: "[]" },
  ]);
});

it("承認の引数が大きくても同じ応答の読みを記録し、次の応答の書込みを実行する", async () => {
  const large = {
    ...call("delete_event"),
    input: { eventId: "x".repeat(AGENT_RUN_LEDGER_ENTRY_ARGS_MAX_BYTES) },
  };
  const list = { ...call("list_chapters"), input: {} };
  const f = await fixture(
    true,
    [response(list, large), response(write)],
    true,
    undefined,
    [],
  );
  await f.native.authorMemorySettingSet!(f.workspace, f.request.projectId, {
    key: "workingMemory",
    value: true,
  });
  f.steps.expected = true;
  const writer = vi.spyOn(f.native, "agentForeshadowCreate");
  expect(
    await f.run({ ...f.request, tools: [list.name, write.name, large.name] }),
  ).toMatchObject({ ok: true, value: { status: "completed" } });
  expect(writer).toHaveBeenCalledOnce();
  await expect(f.record!.mock.results[0]!.value).resolves.toBe("recorded");
  expect(ledger((await f.runs())[0]!)).toMatchObject([
    { name: list.name, canonicalArgs: null },
    { name: large.name, canonicalArgs: null, argsDigest: expect.any(String) },
    { name: write.name, canonicalArgs: null },
  ]);
});

it.each(["読み", "書込み"])(
  "引数を読めない%sがあっても、読める書込みと、次の応答で直した書込みを 1 回ずつ実行する",
  async (kind) => {
    const unreadable = {
      ...call(kind === "読み" ? "list_chapters" : write.name, "unreadable"),
      input: {},
      inputUnreadable: true as const,
    };
    const fixed = { ...write, id: "fixed", input: { title: "fixed-marker" } };
    const f = await fixture(
      true,
      [response(write, unreadable), response(fixed)],
      true,
    );
    const before = await f.rows("foreshadows");
    const mark = vi.spyOn(f.native, "agentRunMarkNotResumable");
    expect(
      await f.run({ ...f.request, tools: ["list_chapters", write.name] }),
    ).toMatchObject({ ok: true, value: { status: "completed" } });
    expect((await f.rows("foreshadows")).slice(before.length)).toMatchObject([
      { title: "native-marker" },
      { title: "fixed-marker" },
    ]);
    for (const { value } of f.record!.mock.results)
      await expect(value).resolves.toBe("recorded");
    expect(mark).toHaveBeenCalledOnce();
    expect(mark.mock.invocationCallOrder[0]).toBeLessThan(
      f.append.mock.invocationCallOrder[0]!,
    );
    const [saved] = await f.runs();
    expect(ledger(saved!).map(({ toolCallId }) => toolCallId)).toEqual([
      write.id,
      fixed.id,
    ]);
    expect(JSON.stringify(saved)).not.toContain("inputUnreadable");
  },
);

it("引数を読めない呼び出しの印を書けない時は、台帳に足さず、書込みも実行しない", async () => {
  const unreadable = {
    ...call("list_chapters"),
    input: {},
    inputUnreadable: true as const,
  };
  const f = await fixture(
    true,
    [response(write, unreadable), response(write)],
    true,
  );
  const before = await f.rows("foreshadows");
  vi.spyOn(f.native, "agentRunMarkNotResumable").mockRejectedValueOnce(
    new Error("AGENT_RUN_VERSION_OR_STATUS_MISMATCH"),
  );
  await f.run({ ...f.request, tools: [unreadable.name, write.name] });
  expect(f.append).not.toHaveBeenCalled();
  expect(f.issue).not.toHaveBeenCalled();
  expect(await f.rows("foreshadows")).toEqual(before);
});

it.each(["件数", "合計"])(
  "台帳の上限（%s）を超えた応答はまとめて拒み、次の応答の書込みを実行しない",
  async (limit) => {
    const read = call("get_scene");
    const calls =
      limit === "件数"
        ? Array.from({ length: AGENT_RUN_LEDGER_MAX_ENTRIES }, (_, i) =>
            call(read.name, `read-${i}`),
          )
        : [call(read.name, "x".repeat(AGENT_RUN_LEDGER_MAX_BYTES))];
    const list = { ...call("list_chapters"), input: {} };
    const f = await fixture(
      true,
      [response(list, ...calls), response(write)],
      true,
    );
    const before = await f.rows("foreshadows");
    const writer = vi.spyOn(f.native, "agentForeshadowCreate");
    await f.run({ ...f.request, tools: [list.name, write.name] });
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(writer).not.toHaveBeenCalled();
    expect(f.record).toHaveBeenCalledOnce();
    await expect(f.record!.mock.results[0]!.value).resolves.toBe(
      "marked_not_resumable",
    );
    expect(f.issue).not.toHaveBeenCalled();
    expect(await f.rows("foreshadows")).toEqual(before);
    expect(ledger((await f.runs())[0]!)).toEqual([]);
  },
);

it("読み取りだけの応答も Native の所有者と実行状態の検査を受け、台帳と監査 ID を一緒に記録する", async () => {
  const read = response(call("get_scene"));
  const f = await fixture(true, [read]);
  const before = await f.business();
  for (const condition of ["running", "interrupted", "foreign", "terminal"]) {
    const turnId = randomUUID();
    const chatSessionId = randomUUID();
    await f.insertChat(chatSessionId);
    f.audit.mockClear();
    f.append.mockClear();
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
    const accepted = condition === "running";
    expect(f.audit).not.toHaveBeenCalled();
    expect(f.append).toHaveBeenCalledTimes(Number(condition !== "interrupted"));
    expect(f.issue).toHaveBeenCalledTimes(Number(accepted));
    expect(JSON.parse(String(current.audit_execution_ids))).toEqual(
      accepted ? [executionId] : [],
    );
    expect(ledger(current)).toMatchObject(
      accepted
        ? [
            {
              executionId,
              name: "get_scene",
              canonicalArgs: null,
              executionState: "pending",
            },
          ]
        : [],
    );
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
  expect(await f.recorder!.start(next)).toEqual({
    kind: "unrecorded",
    cause: "conversation_busy",
  });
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
    if (status === "waiting_user" || status === "waiting_approval") {
      f.issue.mockClear();
      expect(await f.run(nextTurn(f, status))).toMatchObject({
        ok: true,
        value: { status: "completed" },
      });
      expect(f.issue).not.toHaveBeenCalled();
    }
    expect(await f.runs()).toEqual(prior);
  }
  f.nativeStart.mockRejectedValueOnce(new Error("AGENT_RUN_READ_FAILED"));
  const unavailable = f.turn(f.request.chatSessionId);
  expect(await recorder.start(unavailable)).toEqual({
    kind: "unrecorded",
    cause: "other",
  });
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

function nextTurn(f: Fixture, chatSessionId = f.request.chatSessionId) {
  return {
    ...f.request,
    turnId: randomUUID(),
    userMessageId: randomUUID(),
    chatMessageId: randomUUID(),
    chatSessionId,
  };
}

it.each(["保存前", "段を保存", "控え破損"])(
  "中断した Mastra の回（%s）は記憶なしで返信し、帯から破棄した後は記憶ありで続ける",
  async (saved) => {
    const f = await fixture(true, [], false, undefined, []);
    const { projectId, chatSessionId } = f.request;
    const scope = {
      projectId,
      chatSessionId,
      expectedWorkspacePath: f.workspace,
    };
    const prior = {
      ...f.turn(chatSessionId),
      route: "mastra" as const,
      mastraMemoryTurn: true,
    };
    const started = await f.recorder!.start(prior);
    if (started.kind !== "recorded") throw new Error("Missing fixture run");
    if (saved !== "保存前") {
      await f.native.memoryStepPersist({
        runId: started.runId,
        projectId,
        chatSessionId,
        turnId: prior.operationId,
        stepNumber: 1,
        sdkMessageId: prior.assistantMessageId,
        calls: [
          {
            toolCallId: "read",
            toolName: "get_scene",
            args: { id: "private" },
            result: "private",
          },
        ],
      });
      expect(await f.runs()).toMatchObject([{ checkpoint_step: 1 }]);
    }
    const state = await f.recorder!.interrupt(prior, "renderer_lost");
    expect(state?.status).toBe("interrupted");
    if (saved === "控え破損") {
      await f.db
        .prepare("UPDATE agent_runs SET checkpoint='broken' WHERE run_id=?")
        .run(started.runId);
    }
    const { interruptedStatus, interruptedContent, closeAfterPreserve } =
      AGENT_RUN_RESUME_COMMANDS;
    const status = () =>
      f.invoke({ sender: f.sender }, interruptedStatus, scope);
    const before = await status();
    expect(before).toMatchObject({
      ok: true,
      value: {
        status: "found",
        originRoute: "mastra",
        phase: "not_resumable",
        runId: started.runId,
        version: state!.version,
        resumable: false,
        contentAvailable: false,
      },
    });
    const interrupted = await f.runs();
    const next = nextTurn(f);
    expect(await f.run(next)).toMatchObject({
      ok: true,
      value: { status: "completed" },
    });
    expect(await f.start!.mock.results.at(-1)!.value).toEqual({
      kind: "unrecorded",
      cause: "conversation_busy",
    });
    expect(f.memoryTurns).toEqual([false]);
    expect(f.issue).not.toHaveBeenCalled();
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.send.mock.calls[0]![0]).toMatchObject({
      tools: [],
      auditContext: { operationId: next.turnId, projectId },
    });
    // 読取専用でも、画面が返答を保存するまでは次の送信を受けない。
    expect(await f.run(nextTurn(f))).toMatchObject({ ok: false });
    expect(f.send).toHaveBeenCalledOnce();
    await notifyCompleted(f, next);
    expect(await f.runs()).toEqual(interrupted);
    expect(await status()).toEqual(before);
    expect(
      await f.invoke({ sender: f.sender }, interruptedContent, {
        ...scope,
        runId: state!.runId,
        expectedVersion: state!.version,
      }),
    ).toEqual({
      ok: true,
      value: {
        status: "found",
        next: "discard",
        scope: "none",
        userMessage: null,
        assistantMessage: null,
      },
    });
    expect(
      await f.invoke({ sender: f.sender }, closeAfterPreserve, {
        ...scope,
        runId: state!.runId,
        expectedVersion: state!.version,
        operationId: randomUUID(),
      }),
    ).toMatchObject({ ok: true, value: { status: "discarded" } });
    expect(await f.run(nextTurn(f))).toMatchObject({
      ok: true,
      value: { status: "completed" },
    });
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.memoryTurns).toEqual([false, true]);
    expect(await f.runs()).toMatchObject([
      { status: "discarded" },
      { status: "running" },
    ]);
  },
);

it("Mastra の起点を照合できない会話でも、破棄せずに記憶なしで返信する", async () => {
  const f = await fixture(true, [], false, undefined, []);
  const { projectId, chatSessionId } = f.request;
  const prior = {
    ...f.turn(chatSessionId),
    route: "mastra" as const,
    mastraMemoryTurn: true,
  };
  await f.recorder!.start(prior);
  const state = await f.recorder!.interrupt(prior, "renderer_lost");
  await f.db
    .prepare(
      "UPDATE agent_runs SET origin_assistant_message_id=NULL WHERE run_id=?",
    )
    .run(state!.runId);
  const interrupted = await f.runs();
  expect(
    await f.invoke(
      { sender: f.sender },
      AGENT_RUN_RESUME_COMMANDS.closeAfterPreserve,
      {
        projectId,
        chatSessionId,
        expectedWorkspacePath: f.workspace,
        runId: state!.runId,
        expectedVersion: state!.version,
        operationId: randomUUID(),
      },
    ),
  ).toMatchObject({ ok: true, value: { status: "unavailable" } });
  expect(await f.run()).toMatchObject({
    ok: true,
    value: { status: "completed" },
  });
  expect(f.memoryTurns).toEqual([false]);
  expect(f.issue).not.toHaveBeenCalled();
  await notifyCompleted(f);
  expect(await f.runs()).toEqual(interrupted);
});

it("同じ窓でも保存中は断り、作品切替の放棄通知後は次の最初の送信を読取専用で通す", async () => {
  const f = await fixture();
  expect(await f.run()).toMatchObject({ ok: true });
  expect(await f.run(nextTurn(f))).toMatchObject({ ok: false });
  expect(f.send).toHaveBeenCalledOnce();
  expect(await f.runs()).toMatchObject([{ status: "running" }]);
  expect(
    await f.invoke({ sender: f.sender }, AGENT_RUN_NOTIFY_COMMAND, {
      operationId: f.key.operationId,
      projectId: f.request.projectId,
      expectedWorkspacePath: f.workspace,
      event: "closed",
      word: "abandoned",
    }),
  ).toEqual({ ok: true, value: { status: "recorded" } });
  f.issue.mockClear();
  expect(await f.run(nextTurn(f))).toMatchObject({
    ok: true,
    value: { status: "completed" },
  });
  expect(f.send).toHaveBeenCalledTimes(2);
  expect(f.issue).not.toHaveBeenCalled();
  expect(await f.runs()).toMatchObject([{ status: "interrupted" }]);
});

it("失敗した回を閉じられなければ次の開始前に元の理由で閉じ直す", async () => {
  const f = await fixture();
  f.send.mockRejectedValueOnce(new Error("provider failed"));
  const close = vi.spyOn(f.recorder!, "finishWithoutMessages");
  for (let i = 0; i < 3; i++) close.mockRejectedValueOnce(new Error("busy"));
  expect(await f.run()).toMatchObject({ ok: false });
  expect(await f.runs()).toMatchObject([{ status: "running" }]);
  expect(await f.run(nextTurn(f))).toMatchObject({
    ok: true,
    value: { status: "completed" },
  });
  expect(close).toHaveBeenCalledTimes(4);
  expect(isMastraRunRegistered(f.key)).toBe(false);
  expect(await f.runs()).toMatchObject([
    { status: "failed", terminal_reason: "provider_error" },
    { status: "running" },
  ]);
});

it("窓の受付表にない未終了の回も Native の拒否で送信を止める", async () => {
  const f = await fixture();
  await f.native.agentRunStart(nativePayload(f.turn(f.request.chatSessionId)));
  expect(await f.run()).toMatchObject({ ok: false });
  expect(await f.start!.mock.results[0]!.value).toEqual({
    kind: "unrecorded",
    cause: "conversation_busy",
  });
  expect(f.send).not.toHaveBeenCalled();
  expect(await f.runs()).toMatchObject([
    { route: "legacy", status: "running" },
  ]);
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
  // 前の持ち主が残した running と finalizing は回収前でも読みと応答を続ける。
  const before = await reopened.runs();
  reopened.issue.mockClear();
  for (const row of [active, finishing]) {
    expect(
      await reopened.run(nextTurn(reopened, row.chatSessionId)),
    ).toMatchObject({
      ok: true,
      value: { status: "completed" },
    });
  }
  expect(reopened.issue).not.toHaveBeenCalled();
  expect(await reopened.runs()).toEqual(before);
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
