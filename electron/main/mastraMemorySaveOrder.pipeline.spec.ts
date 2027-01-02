import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { parseMetadataRecord } from "../../src/application/chat/chatMessageMetadata.js";
import { loadMastraForTest } from "./mastra/agentModel.testSupport.js";
import { forgetMastraRun } from "./mastraRunRegistry.js";
import {
  bindCanonicalAuthorityContext,
  type CommandArgs,
  type NapiBackendLike,
} from "../shared/ipcContract.js";
import {
  agentAuthorityRequestId,
  consumeAndBindAgentAuthorityCapability,
  issueAgentAuthorityCapabilitiesForSender,
} from "./ipc.js";
import type { MainIssuedCallerIdentity } from "./profileEgress.js";
import {
  HOLD_EVENT_STICKIES,
  RESERVE_REPLY_ROW,
  type MastraAgentTurnStartRequest,
} from "../shared/mastraAgentTurnWire.js";
import { screenAnswer } from "./mastraScreenRequest.testSupport.js";
import { createPerCodePointTokenizer } from "../shared/mastraRead/tokenizer.testSupport.js";
import {
  AGENT_APPROVAL_FIXED_TEXT_LOCALES,
  AGENT_RUN_FIXED_TEXT_LOCALES,
} from "../shared/agentRunFixedTextLocales.js";
import { AGENT_RUN_LEDGER_ENTRY_ARGS_MAX_BYTES } from "../shared/agentRunLimits.js";
import { TOOL_INPUT_NOT_OBJECT_MESSAGE } from "../shared/agentToolFailure.js";
import { deferred } from "../test-fixtures/deferred.js";
import { mastraApprovalArgsTooLarge } from "./agentApprovalProtectedTools.js";
import { createAgentApprovalRuns } from "./agentApprovalRuns.js";
import { createAgentApprovalWaits } from "./agentApprovalWaits.js";
import {
  createAgentApprovalChangedHandler,
  createAgentApprovalIpcWiring,
} from "./agentApprovalWiring.js";
import { notifyAgentRun } from "./agentRunLifecycleRoute.js";
import type { createAgentRunRecorder } from "./agentRunRecorder.js";
import { createProductAgentRunRecording } from "./agentRunRecordingFactory.js";
import { agentToolInputDigest } from "./agentToolInputDigest.js";
import type { AgentWireArgs } from "./mastra/agentWire.js";
import { MemoryRuntimeOwner } from "./mastra/memoryRuntimeOwner.js";
import type { NativeMemoryBackend } from "./mastra/napiMemoryBackend.js";
import { NativeMemoryStorage } from "./mastra/nativeMemoryStorage.js";
import { scaffold } from "./mastraApproval.testSupport.js";
import { createMastraTurnOwner } from "./mastraTurnOwner.js";
import { createProfileEgressGate } from "./profileEgress.js";
import { openSqliteInChildProcess } from "./sqliteChildProcess.testSupport.js";

const windows = vi.hoisted(() => vi.fn((): unknown[] => []));
/** AI が詳細を読んだ後にする出来事と、その版。 */
const readEvents = vi.hoisted(() => new Map<string, number>());
vi.mock("../shared/agentEventReads.js", async (original) =>
  (await import("./agentEventReads.testSupport.js")).startWithReadEvents(
    original,
    readEvents,
  ),
);
vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: windows },
  dialog: {},
  ipcMain: {},
}));

beforeAll(async () => {
  await loadMastraForTest();
});
afterAll(async () => {
  const { guard } = await loadMastraForTest();
  guard.restore();
  expect(guard.external()).toEqual([]);
});

type Native = NapiBackendLike &
  NativeMemoryBackend &
  Parameters<typeof createAgentRunRecorder>[0]["backend"];
const { Backend } = createRequire(import.meta.url)(
  path.resolve(__dirname, "../native/grimodex-node/grimodex-node.node"),
) as { Backend: new (appData: string) => Native };
const policy =
  '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}';
const reply = JSON.stringify({
  blocks: [{ type: "text", content: "response" }],
  stopReason: "end_turn",
});
type Write = {
  operation: string;
  runId?: string;
  turnId?: string;
  messages?: {
    id: string;
    role: string;
    previouslyStored?: true;
    content: unknown;
  }[];
};

async function fixture(open = true, emptyResource = false, detached = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), "memory-order-"));
  const appData = path.join(root, "app");
  await mkdir(appData);
  const native = new Backend(appData);
  onTestFinished(async () => {
    await native.shutdownWorkspaceLifecycle!();
    await rm(root, { recursive: true, force: true });
  });
  const workspace = path.join(root, "workspace");
  const profile = await createProfileEgressGate(native);
  const opened = await native.openWorkspace!(workspace);
  profile.observeWorkspaceOpenResult?.(opened, workspace);
  const projectId = randomUUID();
  const base = { projectId, sessionId: "writer", origin: "human" };
  const createdAt = new Date().toISOString();
  await native.projectCreate!({
    ...base,
    requestId: "create",
    eventUid: "create",
    createdAt,
    updatedAt: createdAt,
    title: "試験",
  });
  await native.projectPatch!({
    ...base,
    requestId: "policy",
    eventUid: "policy",
    baseUpdatedAt: createdAt,
    updatedAt: new Date().toISOString(),
    patch: { aiPolicy: policy },
  });
  const journey = "../scripts/mastra-agent-turn-product-journey.mjs";
  const { startRequest } = (await import(journey)) as {
    startRequest(
      args: Partial<MastraAgentTurnStartRequest>,
    ): MastraAgentTurnStartRequest;
  };
  const request = startRequest({ projectId });
  const pastKey = { runId: "past-run", turnId: "past-turn" };
  const storage = new NativeMemoryStorage(
    native,
    projectId,
    undefined,
    undefined,
    undefined,
    () => pastKey,
  );
  const now = new Date();
  const resourceId = randomUUID();
  if (emptyResource) {
    await native.dbExecute(
      "INSERT INTO chat_sessions(id,project_id,title) VALUES (?,?,?)",
      [request.chatSessionId, projectId, "Chat"],
      "run",
    );
  } else {
    await storage.saveResource({
      resource: { id: resourceId, createdAt: now, updatedAt: now },
    });
    await storage.saveThread({
      thread: {
        id: request.chatSessionId,
        resourceId,
        title: "Chat",
        createdAt: now,
        updatedAt: now,
      },
    });
  }
  const db = await openSqliteInChildProcess(
    path.join(workspace, "grimodex.db"),
  );
  onTestFinished(() => db.close());
  const run = (turnId = request.turnId) =>
    db
      .prepare("SELECT run_id,status,version FROM agent_runs WHERE turn_id=?")
      .get(turnId);
  const row = (id: string) =>
    db
      .prepare(
        "SELECT m.role,m.content,p.parts_json FROM chat_messages m LEFT JOIN mastra_message_parts p ON m.id=p.message_id WHERE m.id=?",
      )
      .get(id);
  const send = vi.fn<(args: AgentWireArgs) => Promise<string>>(
    async () => reply,
  );
  const stream = vi.fn<(args: CommandArgs) => Promise<void>>();
  const observe = vi.fn(async (..._args: unknown[]) =>
    JSON.stringify({
      blocks: [
        {
          type: "text",
          content: "<observations>\n* 🟡 A note.\n</observations>",
        },
      ],
      stopReason: "end_turn",
    }),
  );
  const start = vi.fn((input: unknown) => native.agentRunStart(input));
  const read = vi.fn((input: unknown) => native.memoryMessageRead(input));
  const writes: Write[] = [];
  const attempts = [
    vi.spyOn(NativeMemoryStorage.prototype, "saveMessages"),
    vi.spyOn(NativeMemoryStorage.prototype, "updateMessages"),
  ];
  onTestFinished(() => {
    for (const spy of attempts) spy.mockRestore();
  });
  const counts = () => [
    ...attempts.map((spy) => spy.mock.calls.length),
    writes.length,
  ];
  let returned = false;
  const pending: {
    gate: unknown;
    native: unknown;
    returned: boolean;
    present: boolean[];
    stored: boolean[];
  }[] = [];
  const before = vi
    .fn<(write: Write) => Promise<void>>()
    .mockResolvedValue(undefined);
  const results: string[] = [];
  const write =
    (method: "memoryMessageWrite" | "memoryObservationalMemoryWrite") =>
    async (input: Write) => {
      writes.push(input);
      const gate = (await run())?.status;
      const present = await Promise.all(
        input.messages?.map(async (m) => !!(await row(m.id))) ?? [],
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      const held = {
        gate,
        native: (await run())?.status,
        returned,
        present,
        stored: [] as boolean[],
      };
      pending.push(held);
      await before(input);
      const result = await native[method](input);
      results.push(result);
      held.stored = await Promise.all(
        input.messages?.map(async (m) => !!(await row(m.id))) ?? [],
      );
      return result;
    };
  const backend = new Proxy(native, {
    get(target, prop) {
      if (prop === "sendAgentMessage") return send;
      if (prop === "sendChatMessageStream") return stream;
      if (prop === "sendChatMessage") return observe;
      if (prop === "agentRunStart") return start;
      if (prop === "memoryMessageRead") return read;
      if (
        prop === "memoryMessageWrite" ||
        prop === "memoryObservationalMemoryWrite"
      )
        return write(prop);
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const waits = createAgentApprovalWaits();
  const approvalRuns = createAgentApprovalRuns({
    onChanged: (change) => approvalChanged(change),
  });
  const approvalNotice = vi.fn(
    (_id: number, _channel: string, _payload: unknown) => true,
  );
  const approvalChanged = createAgentApprovalChangedHandler({
    runs: approvalRuns,
    waits,
    send: approvalNotice,
  });
  const runRecording = createProductAgentRunRecording({
    backend,
    profile,
    approvalRuns,
    heartbeatIntervalMs: 0,
  });
  const legacy = runRecording.legacyRunRecording;
  if (!legacy.enabled || !legacy.lifecycle)
    throw new Error("recording required");
  const recorder = legacy.recorder as ReturnType<typeof createAgentRunRecorder>;
  onTestFinished(() => recorder.forgetAll());
  const memoryOwner = new MemoryRuntimeOwner(backend);
  const question = deferred<{ requestId: string; toolCallId: string }>();
  const owner = createMastraTurnOwner({
    agentAuthorityRequestId,
    bindWriteCapability: consumeAndBindAgentAuthorityCapability,
    sendWriteCompleted: () => true,
    issueWriteCapabilities: (id, args, response, backend, identity, defer) =>
      issueAgentAuthorityCapabilitiesForSender(
        id,
        args as unknown as CommandArgs,
        response,
        backend,
        identity as MainIssuedCallerIdentity,
        defer,
        { issuer: "mastra" },
      ),
    sendQuestion: (_, payload) => {
      if (payload.toolName === HOLD_EVENT_STICKIES)
        queueMicrotask(() => void owner.answer(context, screenAnswer(payload)));
      else question.resolve(payload);
      return true;
    },
    open,
    ...(detached && { sessionPlanToolsOpen: true, detachedApprovalOpen: true }),
    backend,
    profile,
    memoryOwner,
    memoryRunRecorder: recorder,
    runRecording,
    approval: {
      runs: approvalRuns,
      waits,
      recorder: runRecording.approvalRecorder,
    },
    appVersion: "test",
    secrets: { resolveApiKeyForRequest: () => "fixture" },
    tokenizer: createPerCodePointTokenizer(),
    loadRuntime: () => import("./mastra/agentRuntime.js"),
    loadReadBindings: () => import("./mastraTurnReadBindings.js"),
  });
  const contextFor = (id: number) => {
    const sender = Object.assign(new EventEmitter(), {
      id,
      isDestroyed: () => false,
      send: vi.fn(),
    });
    const win = Object.assign(new EventEmitter(), {
      id,
      webContents: sender,
      isDestroyed: () => false,
    });
    return { sender, win, callerIdentity: profile.issueCallerIdentity(id) };
  };
  const context = contextFor(7);
  const generate = async (args = request, ctx = context) => {
    returned = false;
    try {
      return await owner.start(ctx, args);
    } finally {
      returned = true;
    }
  };
  const finish = async (
    args = request,
    ctx = context,
    word = "completed",
    result?: Awaited<ReturnType<typeof generate>>,
    status = word === "completed" ? "completed" : "cancelled",
  ) => {
    const completed = result?.status === "completed" ? result : undefined;
    if (!completed?.memorySaved)
      await native.dbExecute(
        "INSERT INTO chat_messages(id,session_id,role,content,metadata) VALUES (?,?,'assistant',?,?)",
        [
          args.chatMessageId,
          args.chatSessionId,
          completed?.loopResult?.finalText ?? "response",
          completed?.loopResult
            ? JSON.stringify({
                tool_calls: completed.loopResult.toolCallRecords,
              })
            : null,
        ],
        "run",
      );
    for (const event of ["finalizing", "finalized"]) {
      expect(
        await notifyAgentRun(
          {
            operationId: args.turnId,
            projectId,
            expectedWorkspacePath: workspace,
            event,
            ...(event === "finalizing"
              ? { word, assistantMessageId: args.chatMessageId }
              : {}),
          },
          legacy.lifecycle,
          () => ctx,
          profile,
        ),
      ).toEqual({ status: "recorded" });
      expect((await run(args.turnId))?.status).toBe(
        event === "finalizing" ? "finalizing" : status,
      );
    }
  };
  return {
    pending,
    counts,
    storage,
    pastKey,
    resourceId,
    native,
    run,
    row,
    generate,
    finish,
    context,
    owner,
    request,
    send,
    stream,
    observe,
    start,
    read,
    before,
    writes,
    results,
    memoryOwner,
    question,
    db,
    contextFor,
    recorder,
    workspace,
    projectId,
    approvalNotice,
    approvalRuns,
    approval: createAgentApprovalIpcWiring({ runs: approvalRuns, waits }),
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** 作者が要約を入れ、送信先に同意した状態にする。 */
async function allowSummary(f: Fixture) {
  const { provider, model, endpointId, apiVariant, expectedOllamaEndpoint } =
    f.request.route;
  const selection = {
    provider,
    model,
    endpointId,
    apiVariant,
    expectedOllamaEndpoint,
  };
  const { identity } = JSON.parse(
    await f.native.mastraMemoryConsentStatus!("memory_observer", selection),
  );
  await f.native.mastraMemoryConsentAccept!(
    "memory_observer",
    selection,
    identity,
  );
  await f.native.authorMemorySettingSet!(f.workspace, f.request.projectId, {
    key: "observationalMemory",
    value: true,
  });
}

async function verifyWrites(f: Fixture) {
  const runId = (await f.run())?.run_id;
  expect(runId).toBeTruthy();
  const rows = new Map<
    string,
    {
      role: string;
      content: { content?: string; parts: { type: string; text?: string }[] };
    }
  >();
  for (const [i, input] of f.writes.entries()) {
    const held = f.pending[i];
    expect(held.returned).toBe(false);
    expect(held.native).toBe(held.gate);
    if (held.gate !== undefined) expect(held.gate).toBe("running");
    if (input.messages) {
      if (held.gate !== undefined)
        expect(input).toMatchObject({ runId, turnId: f.request.turnId });
      expect(input.messages.map((m) => !!m.previouslyStored)).toEqual(
        held.present,
      );
    }
    const raw = f.results[i];
    if (raw === undefined) continue;
    const result = JSON.parse(raw);
    expect(result ?? {}).not.toHaveProperty("refusedNewMessages");
    if (!input.messages) continue;
    expect(held.stored).toEqual(input.messages.map(() => true));
    expect(result.messages).toMatchObject(
      input.messages.map(({ id, role }) => ({ id, role })),
    );
    for (const message of result.messages) rows.set(message.id, message);
  }
  for (const [id, { role, content }] of rows) {
    const row = await f.row(id);
    expect(row?.role).toBe(role);
    expect(row?.content).toBe(
      content.content ??
        content.parts
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("\n"),
    );
    const parts = JSON.parse(String(row?.parts_json)).parts;
    expect(parts).toEqual(content.parts);
    const sent = f.writes
      .flatMap((w) => w.messages ?? [])
      .findLast((m) => m.id === id)!;
    const source = JSON.parse(JSON.stringify(sent.content)) as typeof content;
    expect(row?.role).toBe(sent.role);
    expect(parts.map((p: { type: string }) => p.type)).toEqual(
      source.parts.map((p) => p.type),
    );
    expect(parts.filter((p: { type: string }) => p.type === "text")).toEqual(
      source.parts.filter((p) => p.type === "text"),
    );
    if (role === "user")
      expect(row?.content).toBe(f.request.messages.at(-1)?.content);
  }
}

/**
 * Mastra は処理器が失敗すると `Processor workflow … failed with status: failed — <理由>` を
 * console.error に出す。この spec は失敗を仕込む試験があるため、期待した理由の log だけを受けて、
 * 理由と回数を断言する。それ以外の log は、そのまま出す。
 */
const processorFailureLog =
  /Processor workflow \S+ failed with status: failed — ([^;\n]+)/;
function watchProcessorFailureLogs(expected: string | undefined): {
  reasons: string[];
} {
  const reasons: string[] = [];
  const original = console.error;
  const spy = vi
    .spyOn(console, "error")
    .mockImplementation((...args: unknown[]) => {
      const text = args
        .map((arg) =>
          arg instanceof Error ? `${arg.name}: ${arg.message}` : String(arg),
        )
        .join(" ");
      const hit = processorFailureLog.exec(text);
      if (hit && expected && hit[1].trim().startsWith(expected))
        reasons.push(hit[1].trim());
      else original.apply(console, args);
    });
  onTestFinished(() => spy.mockRestore());
  return { reasons };
}

it("Agent オフも作品の記憶を初回に作り、想起と既存文脈を合わせて逐次送信し、今回だけを保存する", async () => {
  const f = await fixture(true, true);
  const request = {
    ...f.request,
    agentOff: true as const,
    messages: [
      f.request.messages[0]!,
      { role: "assistant" as const, content: "既存要約" },
      { role: "user" as const, content: "直近" },
      { role: "user" as const, content: "今回" },
    ],
  };
  for (let i = 0; i < 12; i++) {
    await f.native.dbExecute(
      "INSERT INTO chat_messages(id,session_id,role,content,created_at) VALUES (?,?,'assistant',?,?)",
      [
        randomUUID(),
        request.chatSessionId,
        `記憶${i}件目`,
        new Date(1000 * i).toISOString(),
      ],
      "run",
    );
  }
  expect(await f.storage.getProjectResource()).toBeNull();
  windows.mockReturnValue([f.context.win]);
  onTestFinished(() => {
    windows.mockReset();
  });
  const progress = () =>
    f.context.sender.send.mock.calls.flatMap(([, , payload]) =>
      payload?.event?.kind === "response-text" ? [payload.event.text] : [],
    );
  f.stream.mockImplementation(async ({ streamId }) => {
    for (const delta of ["甲", "乙"]) {
      f.owner.handleBackendEvent("chat:stream-chunk", {
        streamId,
        block_type: "text",
        delta,
      });
    }
    expect(progress()).toEqual(["甲", "乙"]);
    f.owner.handleBackendEvent("chat:stream-done", {
      streamId,
      stop_reason: "end_turn",
      input_tokens: 27,
      output_tokens: 2,
    });
  });
  const result = await f.generate(request);
  expect(result).toMatchObject({
    status: "completed",
    memorySaved: true,
    loopResult: { finalText: "甲乙", usage: { tokensIn: 27, tokensOut: 2 } },
  });
  expect(progress()).toEqual(["甲", "乙"]);
  expect(f.send).not.toHaveBeenCalled();
  expect(f.stream).toHaveBeenCalledOnce();
  const args = f.stream.mock.calls[0]![0];
  expect(args).toMatchObject({
    provider: request.route.provider,
    model: request.route.model,
    tools: [],
    auditContext: { pathId: "chat_agent_main", executionId: args.streamId },
  });
  const messages = args.messages as { role: string; content: string }[];
  expect(messages.slice(1)).toEqual(request.messages.slice(1));
  expect(messages[0]!.content).toContain("記憶11件目");
  expect(messages[0]!.content).not.toContain("記憶1件目");
  expect(f.read).toHaveBeenCalledWith(
    expect.objectContaining({ operation: "turnHistory", perPage: 10 }),
  );
  expect(await f.storage.getProjectResource()).toBeTruthy();
  await f.finish(request, f.context, "completed", result);
  // オンと同じく、回の記録の origin ではなく SDK が採番した ID が保存行の正本。
  const saved = f.writes.flatMap(({ messages }) => messages ?? []);
  expect(saved.map(({ role }) => role)).toEqual(["user", "assistant"]);
  expect(await f.row(saved[0]!.id)).toMatchObject({ content: "今回" });
  expect(await f.row(saved[1]!.id)).toMatchObject({ content: "甲乙" });
  const rows = await f.db
    .prepare("SELECT content FROM chat_messages WHERE session_id=?")
    .all(request.chatSessionId);
  expect(rows).toHaveLength(14);
  expect(rows).toEqual(
    expect.arrayContaining([{ content: "今回" }, { content: "甲乙" }]),
  );
});

it("Agent の回は、要約が働かない時に画面の履歴を送り、今回だけを保存する", async () => {
  const f = await fixture();
  const row = (text: string, at: number) =>
    f.native.dbExecute(
      "INSERT INTO chat_messages(id,session_id,role,content,created_at) VALUES (?,?,'user',?,?)",
      [
        randomUUID(),
        f.request.chatSessionId,
        text,
        new Date(1000 * at).toISOString(),
      ],
      "run",
    );
  await row("画面の履歴にある行", 1);
  await row("画面の履歴に無い行", 2);
  const request = {
    ...f.request,
    messages: [
      f.request.messages[0]!,
      { role: "user" as const, content: "画面の履歴にある行" },
      { role: "assistant" as const, content: "返事" },
      { role: "user" as const, content: "今回" },
    ],
  };
  const result = await f.generate(request);
  expect(result).toMatchObject({ status: "completed", memorySaved: true });
  expect(f.send).toHaveBeenCalledOnce();
  expect(f.send.mock.calls[0]![0].messages).toEqual(request.messages);
  expect(f.read).not.toHaveBeenCalledWith(
    expect.objectContaining({ operation: "turnHistory" }),
  );
  const { events } = JSON.parse(
    await f.native.aiAuditReadSnapshot(
      f.workspace,
      f.projectId,
      undefined,
      undefined,
      undefined,
    ),
  ) as {
    events: {
      eventType: string;
      payload: { request?: { messages?: unknown } };
    }[];
  };
  expect(
    events
      .filter(({ eventType }) => eventType === "request.prepared")
      .map(({ payload }) => payload.request?.messages),
  ).toEqual([request.messages]);
  const saved = f.writes.flatMap(({ messages }) => messages ?? []);
  expect(saved.map(({ role }) => role)).toEqual(["user", "assistant"]);
  expect(
    await f.db
      .prepare("SELECT content FROM chat_messages WHERE session_id=?")
      .all(request.chatSessionId),
  ).toHaveLength(4);
});

it("要約が働かない回は、画面の履歴を含めて枠を数え、超える時は送らない", async () => {
  const f = await fixture();
  const request = {
    ...f.request,
    messages: [
      f.request.messages[0]!,
      {
        role: "user" as const,
        content: "長".repeat(f.request.loop.contextWindow),
      },
      { role: "assistant" as const, content: "返事" },
      { role: "user" as const, content: "今回" },
    ],
  };
  expect(await f.generate(request)).toMatchObject({
    status: "context-window-exceeded",
  });
  expect(f.send).not.toHaveBeenCalled();
});

it.each([
  "complete",
  "tool",
  "provider",
  "storage",
  "start-stop",
  "send-stop",
  "save-stop",
  "follow-stop",
  "observe",
])("保存と終端の順 %s", async (mode) => {
  const f = await fixture();
  const logs = watchProcessorFailureLogs(
    mode === "storage"
      ? "storage"
      : ["start-stop", "send-stop", "save-stop", "follow-stop"].includes(mode)
        ? "MASTRA_AGENT_TURN_CANCELLED"
        : undefined,
  );
  const stop = () => f.owner.cancel(f.context, { turnId: f.request.turnId });
  if (mode === "provider") f.send.mockRejectedValueOnce(new Error("provider"));
  if (mode === "storage") f.before.mockRejectedValueOnce(new Error("storage"));
  if (mode === "start-stop")
    f.start.mockImplementationOnce(async (input) => {
      stop();
      return f.native.agentRunStart(input);
    });
  if (mode === "send-stop")
    f.send.mockImplementationOnce(async () => {
      stop();
      return reply;
    });
  if (mode === "save-stop")
    f.before.mockImplementationOnce(async () => {
      stop();
    });
  const tool = mode === "tool" || mode === "follow-stop";
  if (tool)
    f.send.mockResolvedValueOnce(
      JSON.stringify({
        blocks: [
          { type: "text", content: "part" },
          { type: "tool_use", name: "list_chapters", id: "tool", input: {} },
        ],
        stopReason: "tool_use",
      }),
    );
  if (mode === "follow-stop")
    f.send.mockImplementationOnce(async () => {
      stop();
      return reply;
    });
  if (mode === "observe") {
    await allowSummary(f);
    await f.native.agentRunStart({
      ...f.pastKey,
      projectId: f.request.projectId,
      chatSessionId: f.request.chatSessionId,
      route: "mastra",
      mastraMemoryTurn: true,
      originUserMessageId: "past-user",
      originAssistantMessageId: "past",
      modelProviderId: "fixture",
      modelId: "fixture",
      endpointHash: "fixture",
    });
    await f.storage.saveMessages({
      messages: [
        {
          id: "past",
          role: "assistant",
          threadId: f.request.chatSessionId,
          resourceId: f.resourceId,
          createdAt: new Date(),
          content: {
            format: 2,
            parts: [{ type: "text", text: "word ".repeat(36000) }],
          },
        },
      ],
    });
    await f.native.agentRunFinishWithoutMessages!({
      runId: f.pastKey.runId,
      expectedVersion: 0,
      target: "completed",
    });
  }
  const base = f.counts();
  const turn = f.generate({
    ...f.request,
    ...(tool ? { tools: ["list_chapters"] as const } : {}),
    loop: { ...f.request.loop, contextWindow: 500000 },
  });
  if (
    ["complete", "tool", "follow-stop", "observe", "storage"].includes(mode)
  ) {
    const result = await turn;
    const memorySaved = mode !== "storage" && mode !== "follow-stop";
    expect(result).toMatchObject({ status: "completed", memorySaved });
    if (mode === "storage") {
      expect(result).toMatchObject({ loopResult: { finalText: "response" } });
      expect(await f.row(f.request.chatMessageId)).toBeUndefined();
    }
    expect((await f.run())?.status).toBe("running");
    await f.finish(
      f.request,
      f.context,
      mode === "follow-stop" ? "author_stop" : "completed",
      result,
      mode === "storage" ? "failed" : undefined,
    );
    if (mode === "storage") {
      expect(await f.row(f.request.chatMessageId)).toMatchObject({
        content: "response",
        parts_json: null,
      });
    }
  } else {
    const failed = mode === "provider";
    await expect(turn).rejects.toThrow(
      failed ? mode : "MASTRA_AGENT_TURN_CANCELLED",
    );
    expect((await f.run())?.status).toBe(failed ? "failed" : "cancelled");
  }
  expect(f.send).toHaveBeenCalledTimes(
    tool ? 2 : mode === "start-stop" ? 0 : 1,
  );
  if (mode === "start-stop") expect(f.writes).toHaveLength(0);
  const count =
    mode === "observe"
      ? 4
      : ["start-stop", "send-stop", "follow-stop"].includes(mode)
        ? 0
        : 1;
  const expected = [base[0] + count, 0, mode === "observe" ? 7 : count];
  expect(f.counts()).toEqual(expected);
  expect(f.results).toHaveLength(mode === "storage" ? 0 : expected[2]);
  await verifyWrites(f);
  if (mode === "observe") {
    expect(f.writes.some((w) => w.operation === "observe")).toBe(true);
    expect(
      new Set(f.writes.flatMap((w) => w.messages?.map((m) => m.id) ?? [])).size,
    ).toBe(2);
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(f.counts()).toEqual(expected);
  // 仕込んだ失敗の理由の log は、1 回の失敗につき 2 回受ける。
  // 開始の途中で止めた回は Mastra の実行に入らないので、処理器の失敗の log は出ない。
  expect(logs.reasons).toHaveLength(
    mode === "storage" ||
      ["send-stop", "save-stop", "follow-stop"].includes(mode)
      ? 2
      : 0,
  );
});

it("要約を作った会話の次の回は、要約と、要約の後の発言を送る", async () => {
  const f = await fixture(true, true);
  await allowSummary(f);
  await f.native.dbExecute(
    "INSERT INTO chat_messages(id,session_id,role,content,created_at) VALUES (?,?,'user',?,?)",
    [
      "old",
      f.request.chatSessionId,
      `old-question ${"word ".repeat(36_000)}`,
      "2026-01-01T00:00:00.000Z",
    ],
    "run",
  );
  for (const round of [1, 2]) {
    f.send.mockResolvedValueOnce(
      JSON.stringify({
        blocks: [{ type: "text", content: `answer-${round}` }],
        stopReason: "end_turn",
      }),
    );
    const turn = {
      ...f.request,
      turnId: randomUUID(),
      userMessageId: `user-${round}`,
      chatMessageId: `reply-${round}`,
      messages: [
        f.request.messages[0]!,
        { role: "user" as const, content: "画面の履歴の発言" },
        { role: "assistant" as const, content: "画面の履歴の返答" },
        { role: "user" as const, content: `question-${round}` },
      ],
      loop: { ...f.request.loop, contextWindow: 500_000 },
    };
    const result = await f.generate(turn);
    expect(result).toMatchObject({ status: "completed", memorySaved: true });
    await f.finish(turn, f.context, "completed", result);
  }
  // 1 回目の質問までが要約の材料になり、その後の返答から先をそのまま送る。
  expect(f.observe).toHaveBeenCalledOnce();
  const observed = JSON.stringify(f.observe.mock.calls[0]);
  for (const text of ["old-question", "question-1"])
    expect(observed).toContain(text);
  const conversations = f.send.mock.calls.map(([{ messages }]) => {
    const [system, ...conversation] = messages;
    expect(system).toMatchObject({
      role: "system",
      content: expect.stringContaining("A note."),
    });
    expect(system!.content).not.toContain("old-question");
    return conversation;
  });
  // 要約の後に続ける時の、SDK の案内の文。
  const reminder = {
    role: "user",
    content: expect.stringMatching(/^<system-reminder>/),
  };
  expect(conversations).toEqual([
    [reminder, { role: "user", content: "question-1" }],
    [
      reminder,
      { role: "assistant", content: "answer-1" },
      { role: "user", content: "question-2" },
    ],
  ]);
});

const argsLimit = AGENT_RUN_LEDGER_ENTRY_ARGS_MAX_BYTES;
const bytes = (args: unknown) =>
  Buffer.byteLength(JSON.stringify(args), "utf8");

it("承認の引数の UTF-8 byte 数を Main と Native の段の再直列化で比べる", async () => {
  const f = await fixture();
  const { projectId, chatSessionId, turnId, userMessageId, chatMessageId } =
    f.request;
  const scope = { runId: randomUUID(), projectId, chatSessionId, turnId };
  await f.native.agentRunStart({
    ...scope,
    route: "mastra",
    mastraMemoryTurn: true,
    originUserMessageId: userMessageId,
    originAssistantMessageId: chatMessageId,
    modelProviderId: "fixture",
    modelId: "fixture",
    endpointHash: "fixture",
  });
  const open = (inputs: Record<string, unknown>[]) => {
    const calls = inputs.map((args, i) => ({
      toolCallId: `call-${i}`,
      toolName: "apply_ai_tree_plan",
      args,
    }));
    return f.native.memoryStepOpen({
      ...scope,
      stepNumber: 1,
      sdkMessageId: chatMessageId,
      calls,
      response: {
        blocks: calls.map(({ toolCallId: id }) => ({ type: "tool_use", id })),
      },
    });
  };
  const controls = String.fromCharCode(
    ...Array.from({ length: 32 }, (_, i) => i),
    127,
  );
  // 各値の Native 側の増減。大きい整数は .0 や指数表記で長くなる場合もある。
  const probes = [
    [controls, 0],
    [1e308, 0],
    [1e-7, 0],
    [-0, 0],
    [2 ** 53, 0],
    [1e20, -16],
    ["\ud800", -3],
    [-(2 ** 53 + 2), 2],
    [1.0000000000000002e16, 5],
  ] as const;
  const inputs = probes.map(([value]) => ({ value }));
  const edges = [
    ...["a", "あ", "😀"].map((suffix) => ({
      text: "a".repeat(argsLimit - bytes({ text: suffix })) + suffix,
    })),
    ...probes
      .filter(([, delta]) => delta > 0)
      .map(([value, delta]) => ({
        value,
        text: "a".repeat(argsLimit - bytes({ value, text: "" }) - delta),
      })),
  ];
  for (const edge of edges) {
    const over = { ...edge, text: `a${edge.text}` };
    expect(mastraApprovalArgsTooLarge("apply_ai_tree_plan", edge)).toBe(false);
    expect(mastraApprovalArgsTooLarge("apply_ai_tree_plan", over)).toBe(true);
    await expect(open([over])).rejects.toThrow("MASTRA_STEP_CALLS_INVALID");
  }
  await open([...inputs, ...edges]);
  // JS で読み直すと数の表現が戻るので、段に格納された JSON のまま測る。
  const stored = await f.db
    .prepare(
      `SELECT length(CAST(part.value -> '$.toolInvocation.args' AS BLOB)) AS bytes
     FROM mastra_message_parts, json_each(parts_json, '$.parts') AS part
     WHERE run_id=? ORDER BY part.key`,
    )
    .all(scope.runId);
  expect(stored.map((row) => row.bytes)).toEqual([
    ...probes.map(([value, delta]) => bytes({ value }) + delta),
    ...edges.map(() => 262_144),
  ]);
});

// Native の起点の上限（256 KiB、UTF-8 の byte 数）の両側。超えた回は起点と段ごとの計数を控えない。
it.each([
  ["ASCII で上限ちょうど", "a".repeat(262_144), true, false],
  ["ASCII で 1 byte 超え", "a".repeat(262_145), false, false],
  ["多 byte の文字で上限ちょうど", "あ".repeat(87_381) + "a", true, false],
  ["多 byte の文字が境目を跨ぐ", "a".repeat(262_143) + "あ", false, false],
  ["上限超えで作者が停止", "a".repeat(262_145), false, true],
  ["上限超えで道具を呼ばない", "a".repeat(262_145), false, false, false],
])(
  "起点の発言の大きさ（%s）にかかわらず、送信・段の控え・保存が動く",
  async (_, content, recorded, stopped, useTool = true) => {
    const f = await fixture();
    watchProcessorFailureLogs(
      stopped ? "MASTRA_AGENT_TURN_CANCELLED" : undefined,
    );
    await f.native.authorMemorySettingSet!(f.workspace, f.request.projectId, {
      key: "workingMemory",
      value: true,
    });
    if (useTool)
      f.send.mockResolvedValueOnce(
        JSON.stringify({
          blocks: [
            { type: "tool_use", name: "list_chapters", id: "tool", input: {} },
          ],
          stopReason: "tool_use",
        }),
      );
    if (stopped)
      f.send.mockImplementationOnce(async () => {
        f.owner.cancel(f.context, { turnId: f.request.turnId });
        return reply;
      });
    const request = {
      ...f.request,
      tools: ["list_chapters"] as const,
      messages: [f.request.messages[0]!, { role: "user" as const, content }],
      loop: { ...f.request.loop, contextWindow: 1_000_000 },
    };
    const outcome = f.generate(request).catch((error: unknown) => error);
    // 開始の待ち上限は 30 秒（既定は 1 秒）。
    await vi.waitFor(() => expect(f.start).toHaveBeenCalled(), {
      timeout: 30_000,
    });
    await expect(f.start.mock.results[0]!.value).resolves.toEqual(
      expect.anything(),
    );
    const result = await outcome;
    expect(result).toMatchObject({
      status: "completed",
      memorySaved: !stopped,
    });
    expect(f.send).toHaveBeenCalledTimes(useTool ? 2 : 1);

    const saved = await f.db
      .prepare("SELECT run_id,checkpoint FROM agent_runs WHERE turn_id=?")
      .get(request.turnId);
    const checkpoint = JSON.parse(String(saved!.checkpoint));
    if (recorded) {
      expect(checkpoint.format).toBe("mastra-resume-1");
      expect(checkpoint.origin.request).toBe(content);
      expect(checkpoint.counts).toBeDefined();
    } else {
      expect(checkpoint).not.toHaveProperty("format");
      expect(checkpoint).not.toHaveProperty("origin");
      expect(checkpoint).not.toHaveProperty("counts");
    }
    const steps = await f.db
      .prepare("SELECT step_number FROM mastra_message_parts WHERE run_id=?")
      .all(String(saved!.run_id));
    if (useTool) expect(steps.length).toBeGreaterThan(0);
    else expect(steps).toHaveLength(0);

    await f.finish(
      request,
      f.context,
      stopped ? "author_stop" : "completed",
      result as Awaited<ReturnType<typeof f.generate>>,
    );
    if (!stopped) await verifyWrites({ ...f, request });
  },
  60_000,
);

const treePlan = (synopsis: string) => ({
  ...scaffold,
  ops: [{ ...scaffold.ops[0]!, synopsis }],
});

it.each([
  ["記憶ありで9万字を断る", true, false, "ja", false],
  ["記憶の保存失敗後も会話に断りの印を残す", true, false, "ja", true],
  ["記憶なしで9万字を承認に進める", false, false, "ja", false],
  [
    "1 byte 超えだけを断り、同じ応答の上限ちょうどは承認に進める",
    true,
    true,
    "en",
    false,
  ],
] as const)(
  "構成案の引数: %s",
  async (_, memory, mixed, language, fallback) => {
    const f = await fixture();
    if (fallback) {
      watchProcessorFailureLogs("storage");
      f.before.mockRejectedValueOnce(new Error("storage"));
    }
    await f.native.authorMemorySettingSet!(f.workspace, f.projectId, {
      key: "workingMemory",
      value: memory,
    });
    const writer = vi.spyOn(f.native, "aiTreePlanApply");
    const handoff = vi.spyOn(f.question, "resolve");
    const hold = vi.spyOn(f.approvalRuns, "holdForMain");
    const begin = vi.spyOn(f.approvalRuns, "beginFromMain");
    const name = "apply_ai_tree_plan";
    const call = (id: string, synopsis: string) => ({
      type: "tool_use",
      id,
      name,
      input: treePlan(synopsis),
    });
    const room = argsLimit - bytes(treePlan("😀"));
    const edge =
      "あ".repeat(Math.floor(room / 3)) + "a".repeat(room % 3) + "😀";
    const synopsis = mixed ? `a${edge}` : "あ".repeat(90_000);
    const large = call("large", synopsis);
    const exact = call("exact", edge);
    const read = {
      type: "tool_use",
      name: "list_events",
      id: "read",
      input: { kind: "birth" },
    } as const;
    if (mixed) {
      expect(bytes(exact.input)).toBe(262_144);
      expect(bytes(large.input)).toBe(262_145);
    }
    f.send.mockResolvedValueOnce(
      JSON.stringify({
        blocks: mixed ? [large, exact, read] : [large],
        stopReason: "tool_use",
      }),
    );
    const request = {
      ...f.request,
      tools: [name, read.name] as const,
      loop: {
        ...f.request.loop,
        language,
        contextWindow: memory && !mixed && !fallback ? 32_768 : 1_000_000,
      },
    };
    const turn = f.generate(request);
    onTestFinished(async () => {
      f.owner.forceStopForProfileEgress();
      await turn.catch(() => undefined);
    });
    const waits = !memory || mixed;
    if (waits) {
      await Promise.race([
        vi.waitFor(() => expect(f.approvalNotice).toHaveBeenCalledOnce(), {
          timeout: 30_000,
        }),
        turn.then(() => {
          throw new Error("承認待ちなし");
        }),
      ]);
      const { interactionId } = f.approvalNotice.mock.calls[0]![2] as {
        interactionId: string;
      };
      expect(
        await f.approval.answer({
          senderId: f.context.sender.id,
          projectId: f.projectId,
          interactionId,
          decision: "rejected",
        }),
      ).toBe("accepted");
    }
    const result = await turn;
    expect(result).toMatchObject({ status: "completed" });
    expect(writer).not.toHaveBeenCalled();
    expect(handoff).not.toHaveBeenCalled();
    expect(hold).toHaveBeenCalledTimes(Number(waits));
    expect(begin).toHaveBeenCalledTimes(Number(waits));
    expect(
      await f.db
        .prepare("SELECT tool_call_id FROM agent_run_interactions")
        .all(),
    ).toEqual(waits ? [{ tool_call_id: mixed ? exact.id : large.id }] : []);
    expect(f.send).toHaveBeenCalledTimes(2);
    const digest = agentToolInputDigest(name, large.input);
    const marker = { reason: "request_too_large", digest };
    const uses = [
      { id: large.id, name, input: memory ? marker : large.input },
      ...(mixed
        ? [
            { id: exact.id, name, input: exact.input },
            { id: read.id, name: read.name, input: read.input },
          ]
        : []),
    ];
    const tooLarge = AGENT_APPROVAL_FIXED_TEXT_LOCALES[language].tooLarge;
    const refusal = (toolUseId: string, text: string) => ({
      toolUseId,
      isError: true,
      content: `Error: ${text}`,
    });
    const resultDigest = (text: string) =>
      `sha256:${createHash("sha256").update(JSON.stringify(text)).digest("hex")}`;
    const rejected = AGENT_RUN_FIXED_TEXT_LOCALES[language].rejected;
    const checkSend = ({ messages }: AgentWireArgs) => {
      expect(JSON.stringify(messages).includes(synopsis)).toBe(!memory);
      expect(
        messages.flatMap((m) =>
          m.role === "assistant" ? (m.toolUses ?? []) : [],
        ),
      ).toEqual(uses);
      expect(
        messages.filter(({ role }) => role === "tool_result"),
      ).toMatchObject([
        ...(memory ? [refusal(large.id, tooLarge)] : []),
        ...(waits ? [refusal(mixed ? exact.id : large.id, rejected)] : []),
        ...(mixed ? [{ toolUseId: read.id, isError: false }] : []),
      ]);
    };
    const saved = await f.db
      .prepare("SELECT tool_call_ledger FROM agent_runs WHERE turn_id=?")
      .get(request.turnId);
    expect(JSON.parse(String(saved!.tool_call_ledger))).toMatchObject([
      {
        toolCallId: large.id,
        canonicalArgs: null,
        argsDigest: digest,
      },
      ...(mixed
        ? [
            { toolCallId: exact.id, canonicalArgs: exact.input },
            { toolCallId: read.id, canonicalArgs: null },
          ]
        : []),
    ]);
    const steps = await f.db
      .prepare(
        "SELECT parts_json FROM mastra_message_parts WHERE json_extract(parts_json,'$.format')=3",
      )
      .all();
    expect(steps).toHaveLength(Number(memory));
    if (memory) {
      const { parts } = JSON.parse(String(steps[0]!.parts_json));
      expect(digest).toMatch(/^[a-f0-9]{64}$/);
      expect(parts[0].toolInvocation.args).toEqual({ digest });
      if (mixed) expect(parts[1].toolInvocation.args).toEqual(exact.input);
    }
    await f.finish(
      request,
      f.context,
      "completed",
      result,
      fallback ? "failed" : "completed",
    );
    const rows = await f.db
      .prepare(
        `SELECT m.metadata,p.parts_json FROM chat_messages m
         LEFT JOIN mastra_message_parts p ON p.message_id=m.id
         WHERE m.session_id=? AND m.role='assistant'`,
      )
      .all(request.chatSessionId);
    expect(rows).toHaveLength(1);
    const { metadata, parts_json } = rows[0]!;
    if (memory) {
      expect(String(metadata).includes(synopsis)).toBe(false);
      expect(String(parts_json).includes(synopsis)).toBe(false);
      if (fallback) {
        // chatTurnRecovery と同じ読み手と、再開時の道具の復元を通す。
        const raw = String(metadata);
        const resume = "../../src/application/chat/chatAgentResumeToolCalls.ts";
        const { mergeResumeToolCalls } = await import(resume);
        const calls = parseMetadataRecord(raw).tool_calls;
        expect(calls).toMatchObject([
          { name, params: marker, resultSummary: tooLarge },
        ]);
        expect(mergeResumeToolCalls([], raw)).toEqual(calls);
      } else {
        const { parts } = JSON.parse(String(parts_json));
        const invocations = parts.flatMap((p: { toolInvocation?: unknown }) =>
          p.toolInvocation ? [p.toolInvocation] : [],
        );
        expect(invocations).toMatchObject(
          uses.map(({ id, name, input }) => ({
            toolCallId: id,
            toolName: name,
            args: input,
          })),
        );
        expect(invocations[0].args).toEqual(marker);
        expect(invocations[0].errorText).toBe(resultDigest(tooLarge));
        if (mixed)
          expect(invocations[1].errorText).toBe(resultDigest(rejected));
      }
    }
    checkSend(f.send.mock.calls[1]![0]);
    if (result.status !== "completed") throw new Error("回が未完了");
    expect(
      result.loopResult?.toolCallRecords.map(({ name, params }) => ({
        name,
        params,
      })),
    ).toEqual(uses.map(({ name, input }) => ({ name, params: input })));
    if (memory && !fallback) {
      // 保存した行を次の回に送るのは、要約が働く回。
      await allowSummary(f);
      const next = {
        ...request,
        turnId: randomUUID(),
        chatMessageId: randomUUID(),
        userMessageId: randomUUID(),
      };
      const recalled = await f.generate(next);
      expect(recalled).toMatchObject({
        status: "completed",
        memorySaved: true,
      });
      const sent = f.send.mock.calls[2]![0];
      expect(f.observe).toHaveBeenCalledTimes(Number(mixed));
      if (mixed) {
        // 上限ちょうどの引数は要約の基準を超えるので、行の代わりに要約を送る。
        const text = JSON.stringify(sent.messages);
        expect(text).toContain("A note.");
        expect(text).not.toContain(edge);
        expect(
          sent.messages.flatMap((m) =>
            m.role === "assistant" ? (m.toolUses ?? []) : [],
          ),
        ).toEqual([]);
      } else checkSend(sent);
      await f.finish(next, f.context, "completed", recalled);
    }
  },
  60_000,
);

/** 記憶ありで、構成案を順に返す回の下ごしらえ。 */
async function treePlanFixture(
  calls: readonly { id: string; synopsis: string }[],
) {
  const f = await fixture();
  await f.native.authorMemorySettingSet!(f.workspace, f.projectId, {
    key: "workingMemory",
    value: true,
  });
  const name = "apply_ai_tree_plan";
  for (const { id, synopsis } of calls)
    f.send.mockResolvedValueOnce(
      JSON.stringify({
        blocks: [{ type: "tool_use", id, name, input: treePlan(synopsis) }],
        stopReason: "tool_use",
      }),
    );
  const request = {
    ...f.request,
    tools: [name] as const,
    loop: {
      ...f.request.loop,
      language: "ja" as const,
      contextWindow: 1_000_000,
    },
  };
  return { f, name, request };
}

it("大きさで断った ID を次の応答が承認の引数に使い、作者が拒んでも印を付けない", async () => {
  const synopsis = "あ".repeat(90_000);
  const { f, name, request } = await treePlanFixture([
    { id: "reused", synopsis },
    { id: "reused", synopsis: "短い概要" },
  ]);
  const turn = f.generate(request);
  onTestFinished(async () => {
    f.owner.forceStopForProfileEgress();
    await turn.catch(() => undefined);
  });
  await Promise.race([
    vi.waitFor(() => expect(f.approvalNotice).toHaveBeenCalledOnce(), {
      timeout: 30_000,
    }),
    turn.then(() => {
      throw new Error("承認待ちなし");
    }),
  ]);
  const { interactionId } = f.approvalNotice.mock.calls[0]![2] as {
    interactionId: string;
  };
  expect(
    await f.approval.answer({
      senderId: f.context.sender.id,
      projectId: f.projectId,
      interactionId,
      decision: "rejected",
    }),
  ).toBe("accepted");
  const result = await turn;
  expect(result).toMatchObject({ status: "completed", memorySaved: true });

  const marker = {
    reason: "request_too_large",
    digest: agentToolInputDigest(name, treePlan(synopsis)),
  };
  const inputs = [marker, treePlan("短い概要")];
  const tooLarge = AGENT_APPROVAL_FIXED_TEXT_LOCALES.ja.tooLarge;
  const rejected = AGENT_RUN_FIXED_TEXT_LOCALES.ja.rejected;
  const uses = ({ messages }: AgentWireArgs) =>
    messages.flatMap((m) => (m.role === "assistant" ? (m.toolUses ?? []) : []));
  const results = ({ messages }: AgentWireArgs) =>
    messages.filter(({ role }) => role === "tool_result");
  if (result.status !== "completed") throw new Error("回が未完了");
  expect(result.loopResult?.toolCallRecords.map((r) => r.params)).toEqual(
    inputs,
  );
  expect(f.send).toHaveBeenCalledTimes(3);
  expect(uses(f.send.mock.calls[2]![0]).map((u) => u.input)).toEqual(inputs);
  expect(results(f.send.mock.calls[2]![0])).toMatchObject([
    { content: `Error: ${tooLarge}` },
    { content: `Error: ${rejected}` },
  ]);
  const saved = await f.db
    .prepare(
      `SELECT p.parts_json FROM chat_messages m
       JOIN mastra_message_parts p ON p.message_id=m.id
       WHERE m.session_id=? AND m.role='assistant'`,
    )
    .all(request.chatSessionId);
  const { parts } = JSON.parse(String(saved[0]!.parts_json));
  expect(
    parts.flatMap((p: { toolInvocation?: { args: unknown } }) =>
      p.toolInvocation ? [p.toolInvocation.args] : [],
    ),
  ).toEqual(inputs);
  await f.finish(request, f.context, "completed", result);

  // 保存した行を次の回に送るのは、要約が働く回。
  await allowSummary(f);
  const next = {
    ...request,
    turnId: randomUUID(),
    chatMessageId: randomUUID(),
    userMessageId: randomUUID(),
  };
  const recalled = await f.generate(next);
  expect(recalled).toMatchObject({ status: "completed" });
  expect(uses(f.send.mock.calls[3]![0]).map((u) => u.input)).toEqual(inputs);
  await f.finish(next, f.context, "completed", recalled);
}, 60_000);

it("大きさで断った承認の呼び出しも、監査の応答には引数の全文が残る", async () => {
  const synopsis = "あ".repeat(90_000);
  const { f, request } = await treePlanFixture([{ id: "large", synopsis }]);
  const result = await f.generate(request);
  expect(result).toMatchObject({ status: "completed" });
  const { events } = JSON.parse(
    await f.native.aiAuditReadSnapshot(
      f.workspace,
      f.projectId,
      undefined,
      undefined,
      undefined,
    ),
  ) as {
    events: {
      eventType: string;
      payload: { response?: { blocks?: unknown[] } };
    }[];
  };
  const [first] = events.filter((e) => e.eventType === "response.completed");
  expect(first?.payload.response?.blocks).toMatchObject([
    { type: "tool_use", id: "large", input: treePlan(synopsis) },
  ]);
  await f.finish(request, f.context, "completed", result);
  const partRows = await f.db
    .prepare("SELECT parts_json FROM mastra_message_parts")
    .all();
  const saved = partRows.map((r) => String(r.parts_json)).join("\n");
  expect(saved).toContain('"reason":"request_too_large"');
  expect(saved.includes(synopsis)).toBe(false);
}, 60_000);

// 起点を控えない回でも、承認の道具は答えの通りに一度だけ決着し、同じ回の続きが動く。
it.each([
  ["at the origin limit", 262_144, "approved", true],
  ["over the origin limit", 262_145, "approved", false],
  ["over the origin limit", 262_145, "rejected", false],
] as const)(
  "an approval tool in a turn %s (%i bytes) settles once and continues: %s",
  async (_, bytes, decision, originRecorded) => {
    const f = await fixture();
    await f.native.authorMemorySettingSet!(f.workspace, f.projectId, {
      key: "workingMemory",
      value: true,
    });
    const eventId = randomUUID();
    await f.native.agentEventCreate!({
      ...bindCanonicalAuthorityContext(
        {
          projectId: f.projectId,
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
    const rows = (sql: string) => f.db.prepare(sql).all();
    const undoEntries = async () =>
      (await rows("SELECT * FROM undo_journal")).length;
    const undoBefore = await undoEntries();
    const remove = vi.spyOn(f.native, "agentEventDelete");
    f.send.mockResolvedValueOnce(
      JSON.stringify({
        blocks: [
          {
            type: "tool_use",
            id: "delete",
            name: "delete_event",
            input: { eventId },
          },
        ],
        stopReason: "tool_use",
      }),
    );
    const request = {
      ...f.request,
      tools: ["delete_event"] as const,
      messages: [
        f.request.messages[0]!,
        { role: "user" as const, content: "a".repeat(bytes) },
      ],
      loop: { ...f.request.loop, contextWindow: 1_000_000 },
    };
    const turn = f.generate(request);
    onTestFinished(async () => {
      f.owner.forceStopForProfileEgress();
      await turn.catch(() => undefined);
    });
    await Promise.race([
      vi.waitFor(() => expect(f.approvalNotice).toHaveBeenCalledOnce(), {
        timeout: 30_000,
      }),
      turn.then((result) => {
        throw new Error(`approval expected: ${JSON.stringify(result)}`);
      }),
    ]);
    const { interactionId } = f.approvalNotice.mock.calls[0]![2] as {
      interactionId: string;
    };
    expect(await rows("SELECT status FROM agent_run_interactions")).toEqual([
      { status: "pending" },
    ]);
    expect(remove).not.toHaveBeenCalled();

    expect(
      await f.approval.answer({
        senderId: f.context.sender.id,
        projectId: f.projectId,
        interactionId,
        decision,
      }),
    ).toBe("accepted");
    const result = await turn;

    expect(result).toMatchObject({ status: "completed", memorySaved: true });
    expect(f.send).toHaveBeenCalledTimes(2);
    const approved = decision === "approved";
    expect(remove).toHaveBeenCalledTimes(approved ? 1 : 0);
    expect(
      await f.db.prepare("SELECT id FROM events WHERE id=?").all(eventId),
    ).toHaveLength(approved ? 0 : 1);
    expect((await undoEntries()) - undoBefore).toBe(approved ? 1 : 0);
    expect(await rows("SELECT status FROM agent_run_interactions")).toEqual([
      { status: "resolved" },
    ]);
    const saved = await f.db
      .prepare("SELECT checkpoint FROM agent_runs WHERE turn_id=?")
      .get(request.turnId);
    const checkpoint = JSON.parse(String(saved!.checkpoint));
    expect("origin" in checkpoint).toBe(originRecorded);
    expect("counts" in checkpoint).toBe(originRecorded);
    // 2 回目の送信には、道具の結果（削除した内容か、拒否の決まった文）が載る。
    const [followUp] = f.send.mock.calls[1]!;
    const toolResults = followUp.messages.filter(
      ({ role }) => role === "tool_result",
    );
    expect(toolResults).toMatchObject([
      { toolUseId: "delete", isError: !approved },
    ]);
    expect(toolResults[0]!.content).toContain(
      approved ? eventId : AGENT_RUN_FIXED_TEXT_LOCALES.ja.rejected,
    );
    const [step] = await rows(
      "SELECT parts_json FROM mastra_message_parts WHERE json_extract(parts_json,'$.format')=3",
    );
    expect(JSON.parse(String(step!.parts_json)).parts).toMatchObject([
      {
        toolInvocation: {
          state: "result",
          toolName: "delete_event",
          args: { eventId },
        },
      },
    ]);

    await f.finish(request, f.context, "completed", result);
    await verifyWrites({ ...f, request });
  },
  60_000,
);

it.each([
  "approved",
  "read-then-approved",
  "refused",
  "expired",
  "stopped",
] as const)(
  "切り出した承認を待つ間に段と返事を保存し、決着後に回を閉じる: %s",
  async (decision) => {
    const f = await fixture(true, false, true);
    const { projectId, native, context, db } = f;
    const request = { ...f.request, tools: ["delete_event"] as const };
    await native.authorMemorySettingSet!(f.workspace, projectId, {
      key: "workingMemory",
      value: true,
    });
    const work = (payload: object) =>
      native.sessionWorkMain!({
        projectId,
        chatSessionId: request.chatSessionId,
        ...payload,
      });
    await work({
      op: "update_plan_agent",
      update: {
        kind: "add_tasks",
        planId: "plan",
        tasks: [
          { taskId: "a", title: "A", expectsWrite: true },
          { taskId: "b", title: "B", expectsWrite: false },
        ],
      },
    });
    await work({
      op: "set_task_status_agent",
      taskId: "a",
      expectedTaskVersion: 0,
      status: "in_progress",
    });
    const eventId = randomUUID();
    await native.agentEventCreate!({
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
    const refused = decision === "refused";
    const send = native.agentEventDelete!.bind(native);
    const remove = vi.spyOn(native, "agentEventDelete");
    if (refused) {
      // 最後の照合の後、Native が書く前に、作者が題名を自分の物にする。
      remove.mockImplementationOnce(async (...args) => {
        await db
          .prepare(
            "UPDATE narrative_field_authority SET owner_kind='human' WHERE entity_id=? AND field_path='/title'",
          )
          .run(eventId);
        return send(...args);
      });
    }
    const generation = vi.spyOn(f.memoryOwner, "withTurn");
    f.send.mockResolvedValueOnce(
      JSON.stringify({
        blocks: [
          {
            type: "tool_use",
            id: "delete",
            name: "delete_event",
            input: { eventId },
          },
        ],
        stopReason: "tool_use",
      }),
    );
    const readNext = decision === "read-then-approved";
    if (readNext) {
      f.send.mockResolvedValueOnce(
        JSON.stringify({
          blocks: [
            {
              type: "tool_use",
              id: "plan",
              name: "get_session_plan",
              input: {},
            },
          ],
          stopReason: "tool_use",
        }),
      );
    }
    const turn = f.generate(request);
    onTestFinished(async () => {
      f.owner.forceStopForProfileEgress();
      await turn.catch(() => undefined);
    });
    await Promise.race([
      vi.waitFor(() => expect(f.approvalNotice).toHaveBeenCalledOnce(), {
        timeout: 30_000,
      }),
      turn.then(() => {
        throw new Error("承認が開かなかった");
      }),
    ]);
    const { interactionId } = f.approvalNotice.mock.calls[0]![2] as {
      interactionId: string;
    };
    expect((await f.run())?.status).toBe("running");
    await generation.mock.results[0]!.value;
    expect(f.send).toHaveBeenCalledTimes(readNext ? 3 : 2);
    expect(f.owner.activeTurnCount()).toBe(1);
    expect((await f.run())?.status).toBe("running");
    await verifyWrites(f);
    // SDK の返事の ID は、開始要求の chatMessageId とは別。
    expect(
      await db
        .prepare(
          "SELECT content FROM chat_messages WHERE session_id=? AND role='assistant'",
        )
        .all(request.chatSessionId),
    ).toContainEqual({ content: expect.stringContaining("response") });
    const saved = await db
      .prepare(
        "SELECT checkpoint_step,tool_call_ledger FROM agent_runs WHERE turn_id=?",
      )
      .get(request.turnId);
    expect(saved?.checkpoint_step).toBe(readNext ? 2 : 1);
    if (readNext) {
      expect(JSON.parse(String(saved?.tool_call_ledger))).toMatchObject([
        {
          toolCallId: "delete",
          name: "delete_event",
          capabilityState: "awaiting_approval",
        },
        { toolCallId: "plan", name: "get_session_plan" },
      ]);
      expect(f.send.mock.calls[2]![0].messages).toContainEqual(
        expect.objectContaining({
          role: "tool_result",
          toolUseId: "plan",
          isError: false,
        }),
      );
    }
    const interaction = () =>
      db
        .prepare(
          "SELECT status FROM agent_run_interactions WHERE interaction_id=?",
        )
        .get(interactionId);
    const link = () =>
      db
        .prepare(
          "SELECT outcome FROM session_work_task_links WHERE task_id='a' AND ref_id=?",
        )
        .get(interactionId);
    expect(await interaction()).toEqual({ status: "pending" });
    expect(await link()).toEqual({ outcome: "pending_approval" });
    expect(remove).not.toHaveBeenCalled();
    const stopped = decision === "stopped";
    const approved = decision === "approved" || readNext || refused;
    const deleted = approved && !refused;
    if (stopped) {
      expect(f.owner.cancel(context, { turnId: request.turnId })).toMatchObject(
        { found: true },
      );
    } else {
      const clock =
        !approved &&
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30 * 60_000);
      try {
        expect(
          f.approval.answer({
            senderId: context.sender.id,
            projectId,
            interactionId,
            decision: "approved",
          }),
        ).toBe(approved ? "accepted" : "unknown");
      } finally {
        if (clock) clock.mockRestore();
      }
    }
    const result = await turn;
    expect(result).toMatchObject({
      status: "completed",
      memorySaved: true,
      loopResult: { stoppedReason: stopped ? "aborted" : "completed" },
    });
    await f.finish(
      request,
      context,
      stopped ? "author_stop" : "completed",
      result,
    );
    expect(await interaction()).toEqual({
      status: approved ? "resolved" : stopped ? "cancelled" : "expired",
    });
    expect(await link()).toEqual({
      outcome: deleted ? "confirmed" : "failed",
    });
    expect(remove).toHaveBeenCalledTimes(approved ? 1 : 0);
    expect(
      await db.prepare("SELECT id FROM events WHERE id=?").all(eventId),
    ).toHaveLength(deleted ? 0 : 1);
    if (stopped) {
      const next = {
        ...request,
        turnId: randomUUID(),
        chatMessageId: randomUUID(),
        userMessageId: randomUUID(),
      };
      const following = await f.generate(next);
      expect(following.status).toBe("completed");
      await f.finish(next, context, "completed", following);
    }
  },
  60_000,
);

it("開始の途中で止めた回の後も、同じ会話の次の回が始まって保存される", async () => {
  const f = await fixture();
  const stop = () => f.owner.cancel(f.context, { turnId: f.request.turnId });
  f.start.mockImplementationOnce(async (input) => {
    stop();
    return f.native.agentRunStart(input);
  });
  await expect(f.generate()).rejects.toThrow("MASTRA_AGENT_TURN_CANCELLED");
  expect((await f.run())?.status).toBe("cancelled");
  expect(f.send).not.toHaveBeenCalled();
  expect(f.writes).toHaveLength(0);
  expect(f.counts()).toEqual([0, 0, 0]);
  const next = {
    ...f.request,
    turnId: randomUUID(),
    chatMessageId: randomUUID(),
    userMessageId: randomUUID(),
  };
  await expect(f.generate(next)).resolves.toMatchObject({
    status: "completed",
  });
  await f.finish(next);
  expect(f.counts()).toEqual([1, 0, 1]);
  expect(f.writes.map((w) => w.operation)).toEqual(["save"]);
});

it.each(["ask_user", "propose_scene_body"] as const)(
  "対話の回答と保存の順 %s",
  async (name) => {
    const f = await fixture();
    const input =
      name === "ask_user"
        ? {
            questions: [
              { question: "Which way?", kind: "single", options: ["A", "B"] },
            ],
          }
        : { sceneId: "scene-1", text: "Proposal", mode: "append" };
    f.send.mockResolvedValueOnce(
      JSON.stringify({
        blocks: [{ type: "tool_use", id: "call", name, input }],
        stopReason: "tool_use",
      }),
    );
    const turn = f.generate({ ...f.request, tools: [name] });
    const { requestId, toolCallId } = await Promise.race([
      f.question.promise,
      turn.then(() => {
        throw new Error("dialog expected");
      }),
    ]);
    expect(f.writes).toHaveLength(0);
    expect((await f.run())?.status).toBe("running");
    expect(
      await f.owner.answer(f.context, {
        requestId,
        result: {
          toolCallId,
          name,
          content:
            name === "ask_user"
              ? { answer: "A" }
              : { stagingId: "stage", sceneId: "scene-1", status: "proposed" },
          summary: "answered",
          tokensUsed: 1,
        },
      }),
    ).toMatchObject({ status: "accepted" });
    await expect(turn).resolves.toMatchObject({ status: "completed" });
    expect(f.counts()).toEqual([1, 0, 1]);
    expect(f.pending).toMatchObject([
      { gate: "running", present: [false, false] },
    ]);
    await verifyWrites(f);
    await f.finish();
  },
);

it.each(["waiting_user", "waiting_approval"])(
  "DB だけが対話待ちになった回の新規行を省く %s",
  async (status) => {
    const f = await fixture();
    const name = status === "waiting_user" ? "ask_user" : "create_foreshadow";
    const call = {
      type: "tool_use" as const,
      id: "call",
      name,
      input:
        status === "waiting_user"
          ? {
              questions: [
                { question: "Which way?", kind: "single", options: ["A", "B"] },
              ],
            }
          : { title: "fixture" },
    };
    f.send.mockResolvedValueOnce(
      JSON.stringify({ blocks: [call], stopReason: "tool_use" }),
    );
    const record = f.recorder.recordResponse.bind(f.recorder);
    vi.spyOn(f.recorder, "recordResponse").mockImplementationOnce(
      async (input) => {
        const recorded = await record(
          status === "waiting_user" ? { ...input, toolUses: [call] } : input,
        );
        const row = await f.db
          .prepare(
            "SELECT run_id,version,tool_call_ledger FROM agent_runs WHERE turn_id=?",
          )
          .get(f.request.turnId);
        const [{ argsDigest }] = JSON.parse(String(row?.tool_call_ledger));
        const interaction = {
          runId: row?.run_id,
          expectedVersion: row?.version,
          executionId: input.executionId,
          toolCallId: "call",
          argsDigest,
          interactionId: randomUUID(),
          request: "fixture",
        };
        if (status === "waiting_user")
          await f.native.agentRunOpenQuestion!(interaction);
        else
          await f.native.agentRunOpenApproval({
            ...interaction,
            toolName: name,
            targetBasis: null,
          });
        return recorded;
      },
    );
    const turn = f.generate({ ...f.request, tools: [name] });
    if (status === "waiting_user") {
      const { requestId, toolCallId } = await Promise.race([
        f.question.promise,
        turn.then(() => {
          throw new Error("question expected");
        }),
      ]);
      expect((await f.run())?.status).toBe(status);
      await f.owner.answer(f.context, {
        requestId,
        result: {
          toolCallId,
          name: "ask_user",
          content: { answer: "A" },
          summary: "answered",
          tokensUsed: 1,
        },
      });
    }
    const result = await turn;
    expect(result.status).toBe("completed");
    expect((await f.run())?.status).toBe(status);
    expect(f.pending).toMatchObject([
      { gate: status, present: [false, false] },
    ]);
    expect(JSON.parse(f.results[0])).toEqual({
      messages: [],
      refusedNewMessages: 2,
    });
    expect(f.pending[0].stored).toEqual([false, false]);
    forgetMastraRun({ senderId: 7, operationId: f.request.turnId });
  },
);

it("閉じた入口では記憶と記録器を呼ばない", async () => {
  const f = await fixture(false);
  expect(await f.generate()).toMatchObject({
    status: "refused",
    reason: "gate-closed",
  });
  expect(f.counts()).toEqual([0, 0, 0]);
  expect(f.read).not.toHaveBeenCalled();
  expect(f.start).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

it("同じ応答で出来事を書いた後の読みは、書いた出来事を返す", async () => {
  const f = await fixture();
  const title = "書いた後に読める出来事";
  const create = (id: string, kind: string) => ({
    type: "tool_use",
    id,
    name: "create_event",
    // null と、無しの指定の空文字は、省略と同じに扱う。
    input: {
      title,
      startTime: 1,
      startGranularity: null,
      endGranularity: null,
      precision: null,
      revealSceneId: "",
      kind,
    },
  });
  const read = (id: string) => ({
    type: "tool_use",
    id,
    name: "list_events",
    input: {},
  });
  f.send.mockResolvedValueOnce(
    JSON.stringify({
      blocks: [
        read("before"),
        create("refused", "party"),
        create("write", "birth"),
        read("after"),
      ],
      stopReason: "tool_use",
    }),
  );
  const request = {
    ...f.request,
    tools: ["list_events", "create_event"] as const,
    loop: { ...f.request.loop, contextWindow: 500_000 },
  };
  const result = await f.generate(request);
  expect(result).toMatchObject({ status: "completed" });
  const [before, refused, write, after] =
    f.send.mock.calls[1]![0].messages.filter(
      ({ role }) => role === "tool_result",
    );
  expect(refused).toMatchObject({
    toolUseId: "refused",
    isError: true,
    content: "Error: kind must be one of: generic, birth, death",
  });
  expect(write).toMatchObject({ toolUseId: "write", isError: false });
  expect(before!.content).not.toContain(title);
  expect(after!.content).toContain(title);
  await f.finish(request, f.context, "completed", result);
});

it("引数が object でない読みは実行せず、記憶つきの回と記録を最後まで続ける", async () => {
  const f = await fixture();
  const name = "list_events";
  const raw = "not-an-object-argument";
  f.send.mockResolvedValueOnce(
    JSON.stringify({
      blocks: [
        { type: "tool_use", id: "bad", name, input: [raw] },
        { type: "tool_use", id: "good", name, input: { kind: "birth" } },
      ],
      stopReason: "tool_use",
    }),
  );
  const request = {
    ...f.request,
    tools: [name] as const,
    loop: { ...f.request.loop, contextWindow: 500_000 },
  };
  const result = await f.generate(request);
  expect(result).toMatchObject({ status: "completed", memorySaved: true });
  expect(f.send).toHaveBeenCalledTimes(2);
  expect(
    f.send.mock.calls[1]![0].messages.filter(
      ({ role }) => role === "tool_result",
    ),
  ).toMatchObject([
    {
      toolUseId: "bad",
      isError: true,
      content: `Error: ${TOOL_INPUT_NOT_OBJECT_MESSAGE}`,
    },
    { toolUseId: "good", isError: false },
  ]);
  const saved = await f.db
    .prepare("SELECT tool_call_ledger FROM agent_runs WHERE turn_id=?")
    .get(request.turnId);
  expect(JSON.parse(String(saved!.tool_call_ledger))).toMatchObject([
    {
      toolCallId: "bad",
      argsDigest: createHash("sha256").update("{}").digest("hex"),
    },
    { toolCallId: "good" },
  ]);
  const { events } = JSON.parse(
    await f.native.aiAuditReadSnapshot(
      f.workspace,
      f.projectId,
      undefined,
      undefined,
      undefined,
    ),
  ) as { events: { eventType: string; payload: object }[] };
  expect(
    events.find(({ eventType }) => eventType === "response.completed")?.payload,
  ).toMatchObject({ response: { blocks: [{ id: "bad", input: {} }, {}] } });
  // 元の引数の中身は、監査・段の記録・記憶のどれにも書かない。
  const parts = await f.db
    .prepare("SELECT parts_json FROM mastra_message_parts")
    .all();
  expect(parts.length).toBeGreaterThan(0);
  expect(
    JSON.stringify([events, saved, parts, f.send.mock.calls]),
  ).not.toContain(raw);
  await f.finish(request, f.context, "completed", result);
});

it("保存件数が同じでも今回の返答 ID が返らなければ画面が保存する", async () => {
  const f = await fixture();
  f.before.mockImplementationOnce(async ({ messages }) => {
    const reply = messages!.find((message) => message.role === "assistant")!;
    reply.id = randomUUID();
  });
  const result = await f.generate();
  expect(result).toMatchObject({ status: "completed", memorySaved: false });
  expect(JSON.parse(f.results[0]).messages).toHaveLength(2);
  await f.finish(f.request, f.context, "completed", result);
});

it("行を省いた保存は一度で決着し、次の送信に進める", async () => {
  const f = await fixture();
  f.before.mockImplementationOnce(async ({ runId }) => {
    await f.native.agentRunInterrupt({
      runId,
      expectedStatus: "running",
      version: 0,
      reason: "renderer_lost",
    });
    await f.native.agentRunDiscard!({ runId, version: 1 });
  });
  await expect(f.generate()).resolves.toMatchObject({
    status: "completed",
    memorySaved: false,
  });
  expect(f.counts()).toEqual([1, 0, 1]);
  expect(JSON.parse(f.results[0])).toEqual({
    messages: [],
    refusedNewMessages: 2,
  });
  expect(JSON.stringify(f.context.sender.send.mock.calls)).not.toMatch(
    /memory-degraded|save-failed/,
  );
  const next = {
    ...f.request,
    turnId: randomUUID(),
    chatMessageId: randomUUID(),
    userMessageId: randomUUID(),
  };
  await expect(f.generate(next)).resolves.toMatchObject({
    status: "completed",
  });
  await f.finish(next);
  expect(f.counts()).toEqual([2, 0, 2]);
  expect(JSON.parse(f.results[1]).messages).toHaveLength(2);
});

it.each([
  "interrupted",
  "discarded",
  "completed",
  "provider_error",
  "user_stop",
] as const)("実行状態で新規行を選ぶ %s", async (state) => {
  const f = await fixture();
  const logs = watchProcessorFailureLogs(
    state === "interrupted" || state === "discarded"
      ? "ADAPTER_CLOSED"
      : "MASTRA_MEMORY_RUN_MISMATCH",
  );
  const entered = deferred<Write>();
  const release = deferred<void>();
  f.before.mockImplementationOnce(async (write) => {
    entered.resolve(write);
    await release.promise;
  });
  const turn = f.generate().catch(() => null);
  const payload = await Promise.race([
    entered.promise,
    turn.then(() => {
      throw new Error("save expected");
    }),
  ]);
  const runId = String((await f.run())?.run_id);
  const { turnId, projectId } = f.request;
  const absent = async () => {
    expect(payload.messages?.map((m) => m.role)).toEqual(["user", "assistant"]);
    for (const m of payload.messages!) {
      expect(m.previouslyStored).toBeUndefined();
      expect(await f.row(m.id)).toBeUndefined();
      expect(
        await f.db
          .prepare("SELECT 1 FROM mastra_message_parts WHERE message_id=?")
          .get(m.id),
      ).toBeUndefined();
    }
  };
  const discard = () => f.native.agentRunDiscard!({ runId, version: 1 });
  try {
    await absent();
    if (state === "interrupted" || state === "discarded") {
      f.context.sender.emit("destroyed");
      await turn;
      expect((await f.run())?.status).toBe("interrupted");
      if (state === "discarded") await discard();
    } else {
      await f.recorder.finishWithoutMessages(
        { senderId: 7, operationId: turnId, projectId },
        state,
      );
    }
    expect((await f.run())?.status).toBe(
      state === "user_stop"
        ? "cancelled"
        : state === "provider_error"
          ? "failed"
          : state,
    );
  } finally {
    release.resolve();
  }
  await turn;
  await f.memoryOwner.waitForIdle().settled;
  await absent();
  expect(payload).toMatchObject({ runId, turnId });
  expect(f.results.map((raw) => JSON.parse(raw))).toEqual([
    { messages: [], refusedNewMessages: 2 },
  ]);
  if (state === "interrupted") {
    await discard();
    await absent();
  }
  if (state === "discarded") {
    const other = f.contextFor(8);
    const system = f.request.messages[0]!;
    const turns = [
      // 要約が働かない回は、画面の履歴だけを送る。
      { summary: false, text: "次の回", reply: "次の返事", stored: [] },
      // 要約が働く回は、保存した行を読んで送る。捨てた行は入らない。
      {
        summary: true,
        text: "その次の回",
        reply: "その次の返事",
        stored: ["次の回", "次の返事"],
      },
    ];
    for (const { summary, text, reply, stored } of turns) {
      if (summary) await allowSummary(f);
      const next = {
        ...f.request,
        turnId: randomUUID(),
        chatMessageId: randomUUID(),
        userMessageId: randomUUID(),
        messages: [system, { role: "user" as const, content: text }],
      };
      f.send.mockResolvedValueOnce(
        JSON.stringify({
          blocks: [{ type: "text", content: reply }],
          stopReason: "end_turn",
        }),
      );
      const reads = f.read.mock.calls.length;
      const result = await f.generate(next, other);
      expect(result).toMatchObject({ status: "completed", memorySaved: true });
      expect(f.read.mock.calls.length > reads).toBe(summary);
      expect(
        f.send.mock.lastCall![0].messages.flatMap((message) =>
          message.role === "system" ? [] : [message.content],
        ),
      ).toEqual([...stored, text]);
      expect(f.writes.at(-1)).toMatchObject({
        runId: (await f.run(next.turnId))?.run_id,
        turnId: next.turnId,
      });
      expect(JSON.parse(f.results.at(-1)!)).not.toHaveProperty(
        "refusedNewMessages",
      );
      await f.finish(next, other, "completed", result);
    }
    await absent();
  }
  // 保存を止めている間に終端が来て、その後で保存を放す試験。処理器の失敗は 2 回受ける。
  expect(logs.reasons).toHaveLength(2);
});

it.each([
  ["create_snippet", "snippets", { title: "断片", content: "内容" }],
  [
    "create_codex_entry",
    "codex_entries",
    { name: "項目", type: "character", parentId: "" },
  ],
] as const)(
  "%s：記憶つきの回でも、置いた行を出典にして作り、返答の本文は 1 つの行だけに入る",
  async (name, table, input) => {
    const f = await fixture();
    f.send.mockResolvedValueOnce(
      JSON.stringify({
        blocks: [{ type: "tool_use", id: "make", name, input }],
        stopReason: "tool_use",
      }),
    );
    const { chatMessageId, chatSessionId } = f.request;
    const turn = f.generate({
      ...f.request,
      tools: [name],
      loop: { ...f.request.loop, contextWindow: 500000 },
    });
    const { requestId, toolCallId } = await f.question.promise;
    await f.native.dbExecute(
      "INSERT INTO chat_messages(id,session_id,role,content) VALUES (?,?,'assistant','')",
      [chatMessageId, chatSessionId],
      "run",
    );
    await f.owner.answer(f.context, {
      requestId,
      result: {
        toolCallId,
        name: RESERVE_REPLY_ROW,
        content: null,
        summary: "",
        tokensUsed: 0,
      },
    });
    expect(await turn).toMatchObject({
      status: "completed",
      memorySaved: true,
      loopResult: {
        finalText: "response",
        toolCallRecords: [{ resultSummary: `${name} completed` }],
      },
    });
    const made = await f.db
      .prepare(`SELECT source_chat_message_id AS source FROM ${table}`)
      .all();
    expect(made).toEqual([{ source: chatMessageId }]);
    const replies = (await f.db
      .prepare(
        "SELECT id, content FROM chat_messages WHERE session_id=? AND role='assistant'",
      )
      .all(chatSessionId)) as { id: string; content: string }[];
    expect(replies.filter(({ content }) => content)).toEqual([
      { id: expect.any(String), content: "response" },
    ]);
  },
);
