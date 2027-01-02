// MP-3b (DR-MP3-10, -23): the rows of Electron main's agent audit sink, through
// the real Native addon. A fake backend cannot say whether Native accepts what
// the sink writes (the three rows of a dispatch in two batches, an ambiguous
// terminal's payload, the kept path ID), so this spec drives the sink against
// the real audit ledger of a seeded workspace and reads the ledger back.
//
// The real addon is needed, so only `vitest.electron-native.config.ts` runs it.
// It is written without a built addon at hand (3b): run it before relying on it.
import { randomUUID } from "node:crypto";
import { approvalFixture, scaffold } from "./mastraApproval.testSupport.js";
import { EventEmitter, once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { strFromU8, unzipSync } from "fflate";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  buildAiAuditBeginEvents,
  buildAiAuditCompletedEvents,
  buildAiAuditDispatchedEvent,
} from "../shared/aiAuditEvents.js";
import {
  RESERVE_REPLY_ROW,
  type MastraAgentTurnStartRequest,
  type MastraAgentTurnStartResult,
} from "../shared/mastraAgentTurnWire.js";
import type { NetworkGuard } from "./mastra/agentModel.testSupport.js";
import {
  createMainO200kTokenizer,
  resolveMainTokenizerAssetPaths,
} from "./mastraRead/o200kTokenizer.js";
import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";
import type { MainIssuedCallerIdentity } from "./profileEgress.js";
import { createMainAgentAuditSink } from "./mastra/agentAuditSink.js";
import type { AgentWireArgs, AgentAuditRequest } from "./mastra/agentWire.js";
import {
  openSqliteInChildProcess,
  type SqliteChildDb,
} from "./sqliteChildProcess.testSupport.js";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => os.tmpdir(),
    getGPUFeatureStatus: () => ({}),
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: {
    fromWebContents: vi.fn(() => null),
    getAllWindows: vi.fn(() => []),
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    },
    on: vi.fn(),
  },
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: () => undefined,
}));

// The renderer's writers load the recorder's own exports; only its session is fixed.
vi.mock("@/features/timelapse/recorder", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getRecorderSessionId: () => "t-session",
}));

const ROOT = path.resolve(__dirname, "..", "..");
const ADDON = path.join(
  ROOT,
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type NativeBackendInstance = NapiBackendLike & Record<string, any>;
const { Backend: NativeBackend } = require(ADDON) as {
  Backend: new (appData: string) => NativeBackendInstance;
};
const backends: NativeBackendInstance[] = [];
const roots: string[] = [];

afterAll(async () => {
  for (const backend of backends) {
    const wire = await backend.shutdownWorkspaceLifecycle!();
    expect(JSON.parse(wire).status).toBe("closed");
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(`expected ok, got: ${envelope.error}`);
  return envelope.value as T;
}

interface StoredEvent {
  readonly eventType: string;
  readonly executionId: string;
  readonly pathId: string;
  readonly parentExecutionId: string | null;
  readonly payload: Record<string, unknown>;
}

const REQUEST = {
  messages: [
    { role: "system", content: "You write." },
    { role: "user", content: "Continue the scene." },
  ],
  tools: [],
  thinking: null,
  effort: null,
  reasoningEnabled: null,
  reasoningEffort: null,
  systemCacheSegments: null,
  apiVariant: null,
  webSearch: null,
  systemVolatileTail: null,
  model: "claude-x",
  provider: "anthropic",
  endpointId: null,
  expectedOllamaEndpoint: null,
} as unknown as AgentAuditRequest;

async function seededWorkspace(): Promise<{
  backend: NativeBackendInstance;
  workspacePath: string;
  projectId: string;
  callerIdentity: MainIssuedCallerIdentity;
  gate: Awaited<
    ReturnType<typeof import("./profileEgress.js").createProfileEgressGate>
  >;
  appData: string;
}> {
  const root = mkdtempSync(path.join(os.tmpdir(), "grimodex-mp3b-audit-"));
  roots.push(root);
  const appData = path.join(realpathSync(root), "app-data");
  mkdirSync(appData, { recursive: true });
  mocks.handlers.clear();
  const backend = new NativeBackend(appData);
  backends.push(backend);
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const { IPC } = await import("../shared/ipcContract.js");
  const gate = await createProfileEgressGate(backend as NapiBackendLike);
  registerIpcRouter(
    backend as NapiBackendLike,
    {} as never,
    undefined,
    undefined,
    { active: false } as never,
    gate,
  );
  const handler = mocks.handlers.get(IPC.invoke) as (
    event: unknown,
    cmd: unknown,
    args: unknown,
  ) => Promise<Envelope>;
  const event = {
    sender: { id: 7, isDestroyed: () => false, once: () => undefined },
  };
  const route = (cmd: string, args: Record<string, unknown> = {}) =>
    handler(event, cmd, args);
  const seeded = ok<{ path: string; projectId: string }>(
    await route("seed_sample_workspace", {
      language: "ja",
      aiPolicy:
        '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
    }),
  );
  ok(await route("open_workspace", { path: seeded.path }));
  return {
    backend,
    workspacePath: seeded.path,
    projectId: seeded.projectId,
    callerIdentity: gate.issueCallerIdentity(event.sender.id),
    gate,
    appData,
  };
}

async function ledger(
  backend: NativeBackendInstance,
  workspacePath: string,
  projectId: string,
): Promise<StoredEvent[]> {
  const snapshot = JSON.parse(
    await backend.aiAuditReadSnapshot(
      workspacePath,
      projectId,
      undefined,
      undefined,
      undefined,
    ),
  ) as { events: StoredEvent[] };
  return snapshot.events;
}

describe("the main agent audit sink against the real audit ledger", () => {
  it.each(["memory_observer", "memory_reflector"] as const)(
    "retains the quit terminal for %s while Native waits for its loopback response before Closed",
    async (pathId) => {
      const { backend, workspacePath, projectId, callerIdentity } =
        await seededWorkspace();
      const server = createServer();
      await new Promise<void>((resolve, reject) =>
        server.once("error", reject).listen(0, "127.0.0.1", resolve),
      );
      try {
        const address = server.address();
        if (!address || typeof address === "string")
          throw new Error("missing test port");
        const base = `http://127.0.0.1:${address.port}`;
        const selection = { provider: "ollama", model: "synthetic" };
        const settings = {
          ...JSON.parse(await backend.getAiSettings!()),
          ...selection,
          ollamaEndpoint: base,
        };
        await backend.saveAiSettings!(settings);
        const { identity } = JSON.parse(
          await backend.mastraMemoryConsentStatus!(pathId, selection),
        );
        expect(identity.destination).toBe(base + "/v1/chat/completions");
        await backend.mastraMemoryConsentAccept!(pathId, selection, identity);
        const sink = createMainAgentAuditSink({
          backend: {
            aiAuditAppendBatch: (workspace, _project, events) =>
              backend.mastraMemoryAppendAuditBatch!(
                workspace,
                projectId,
                events,
                selection,
              ),
          },
          appVersion: "test",
          expectedWorkspacePath: workspacePath,
          projectId,
          pathId,
        });
        const request = {
          ...REQUEST,
          ...selection,
          expectedOllamaEndpoint: base,
        };
        const handle = await sink.begin(request);
        await sink.dispatched(handle);
        const received = once(server, "request", {
          signal: AbortSignal.timeout(5000),
        });
        const sending = backend.sendChatMessage(
          { ...request, auditContext: handle.auditContext, callerIdentity },
          settings,
          "",
        );
        const [incoming, response] = (await Promise.race([
          received,
          sending.then(() => {
            throw new Error("send returned before loopback request");
          }),
        ])) as [IncomingMessage, ServerResponse];
        const bodyReceived = once(incoming, "end", {
          signal: AbortSignal.timeout(5000),
        });
        incoming.resume();
        await bodyReceived;
        expect([incoming.method, incoming.url]).toEqual([
          "POST",
          "/v1/chat/completions",
        ]);

        // Main's supported turn providers have fixed external destinations. Drive
        // its production quit sink explicitly while this admitted Native send is live.
        await sink.ambiguous(handle, { cause: "quit" });
        const before = (await ledger(backend, workspacePath, projectId)).filter(
          (event) => event.executionId === handle.executionId,
        );
        const kinds = before.map((event) => event.eventType);
        expect(before.every((event) => event.pathId === pathId)).toBe(true);
        expect(kinds.filter((type) => type !== "request.prepared")).toEqual([
          "execution.started",
          "request.dispatched",
          "transport.attempt.started",
          "execution.failed",
        ]);
        expect(before.at(-1)?.payload).toMatchObject({
          remoteOutcome: "unknown",
          conservative: true,
          captureState: "partial",
          responseObserved: false,
        });

        const closing = backend.shutdownWorkspaceLifecycle!().then(
          (wire: string) => {
            expect(response.writableEnded).toBe(true);
            return JSON.parse(wire);
          },
        );
        await Promise.race([
          closing,
          vi.waitFor(
            async () => {
              expect(
                JSON.parse(await backend.getWorkspaceLifecycleView!()).status,
              ).toBe("transition");
            },
            { timeout: 5000 },
          ),
        ]);
        expect(response.destroyed).toBe(false);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: { role: "assistant", content: "synthetic" },
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }),
        );
        // A late transport receipt cannot append after the forced terminal.
        await expect(sending).rejects.toThrow(
          /transport[.]attempt[.]finished.*already reached terminal event execution[.]failed/,
        );
        await sink.ambiguous(handle, { cause: "quit" });
        await expect(closing).resolves.toMatchObject({ status: "closed" });

        const db = await openSqliteInChildProcess(
          path.join(workspacePath, "grimodex.db"),
          { readOnly: true },
        );
        try {
          const rows = await db
            .prepare(
              "SELECT event_type FROM ai_audit_events WHERE project_id=? AND path_id=? AND execution_id=? ORDER BY sequence",
            )
            .all(projectId, pathId, handle.executionId);
          expect(rows.map((row) => row.event_type)).toEqual(kinds);
        } finally {
          await db.close();
        }
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it("Native accepts the begin in two batches, the three terminals and the kept path ID, and the chain verifies", async () => {
    const { backend, workspacePath, projectId } = await seededWorkspace();
    const sink = createMainAgentAuditSink({
      backend,
      appVersion: "0.0.0-test",
      projectId,
      expectedWorkspacePath: workspacePath,
    });

    // 1. a turn that completes
    const completed = await sink.begin(REQUEST);
    await sink.dispatched(completed);
    await sink.complete(completed, {
      response: {
        blocks: [{ type: "text", content: "Done." }],
        stopReason: "end_turn",
        inputTokens: 10,
        outputTokens: 2,
      },
      usage: {
        inputTokens: 10,
        outputTokens: 2,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        cost: null,
        stopReason: "end_turn",
      },
    });
    // 2. a turn the adapter fails
    const failed = await sink.begin(REQUEST);
    await sink.dispatched(failed);
    await sink.fail(failed, new Error("provider said no"));
    // 3. a turn Main closes as ambiguous (a switch, a quit, a gone sender)
    const ambiguous = await sink.begin(REQUEST);
    await sink.dispatched(ambiguous);
    await sink.ambiguous(ambiguous, { cause: "workspace-switch" });
    // The adapter's late terminal for the same execution writes nothing.
    await sink.fail(ambiguous, new Error("late"));

    const events = await ledger(backend, workspacePath, projectId);
    const byExecution = (executionId: string) =>
      events.filter((event) => event.executionId === executionId);
    expect(byExecution(completed.executionId).map((e) => e.eventType)).toEqual([
      "execution.started",
      "request.prepared",
      "request.dispatched",
      "response.completed",
      "execution.succeeded",
    ]);
    expect(byExecution(failed.executionId).map((e) => e.eventType)).toEqual([
      "execution.started",
      "request.prepared",
      "request.dispatched",
      "execution.failed",
    ]);
    const closed = byExecution(ambiguous.executionId);
    expect(closed.map((e) => e.eventType)).toEqual([
      "execution.started",
      "request.prepared",
      "request.dispatched",
      "execution.failed",
    ]);
    // The ambiguous terminal keeps its four marks through the ledger.
    expect(closed.at(-1)!.payload).toMatchObject({
      remoteOutcome: "unknown",
      conservative: true,
      captureState: "partial",
      responseObserved: false,
    });
    // The path ID is the main chat agent's, the parent is null (tool 0).
    for (const event of events.filter((e) => e.pathId === "chat_agent_main")) {
      expect(event.parentExecutionId).toBeNull();
    }
    // 5 + 4 + 4 rows: the adapter's late terminal for the ambiguous one wrote none.
    expect(events.filter((e) => e.pathId === "chat_agent_main")).toHaveLength(
      13,
    );

    const verify = JSON.parse(
      await backend.aiAuditVerify(workspacePath, projectId, undefined),
    ) as { ok: boolean };
    expect(verify.ok).toBe(true);
  });

  it("counts quit outcomes separately from switches and missing terminals on the durable ledger", async () => {
    const { backend, workspacePath, projectId } = await seededWorkspace();
    const sink = createMainAgentAuditSink({
      backend,
      expectedWorkspacePath: workspacePath,
      projectId,
      appVersion: "0.0.0-test",
    });
    const quit = await sink.begin(REQUEST);
    await sink.dispatched(quit);
    await sink.ambiguous(quit, { cause: "quit" });
    await sink.fail(quit, new Error("late response"));
    const cancelled = await sink.begin(REQUEST);
    await sink.ambiguous(cancelled, { cause: "quit", kind: "cancelled" });
    const switched = await sink.begin(REQUEST);
    await sink.dispatched(switched);
    await sink.ambiguous(switched, { cause: "workspace-switch" });
    await sink.begin(REQUEST);

    // Load the renderer's export reader through Vite, as in the other
    // Native pipeline specs. Main and the renderer compile separately.
    const reader = "../../src/features/ai-audit/reportCoverage.ts";
    const { calculateAiAuditCoverage } = await import(
      /* @vite-ignore */ reader
    );
    const events = await ledger(backend, workspacePath, projectId);
    expect(calculateAiAuditCoverage(events)).toMatchObject({
      executionCount: 4,
      mainAgentQuitAmbiguousExecutionCount: 2,
      ambiguousExecutionCount: 1,
      multipleTerminalExecutionCount: 0,
      postTerminalEventCount: 0,
    });
    expect(
      JSON.parse(
        await backend.aiAuditVerify(workspacePath, projectId, undefined),
      ),
    ).toMatchObject({ ok: true });
  });

  it("a begin under another workspace's path is refused by Native and writes nothing", async () => {
    const { backend, workspacePath, projectId } = await seededWorkspace();
    const before = (await ledger(backend, workspacePath, projectId)).length;
    const sink = createMainAgentAuditSink({
      backend,
      appVersion: "0.0.0-test",
      projectId,
      expectedWorkspacePath: path.join(
        workspacePath,
        "..",
        "another-workspace",
      ),
    });
    await expect(sink.begin(REQUEST)).rejects.toThrow();
    expect((await ledger(backend, workspacePath, projectId)).length).toBe(
      before,
    );
  });
});

type StartRequest = (
  changes?: Partial<MastraAgentTurnStartRequest>,
) => MastraAgentTurnStartRequest;
type SendAgentMessage = NonNullable<NapiBackendLike["sendAgentMessage"]>;
const productJourney = "../scripts/mastra-agent-turn-product-journey.mjs";

describe("closed-L writer turn through Main, Mastra and Native", () => {
  const sender = Object.assign(new EventEmitter(), {
    id: 37,
    isDestroyed: () => false,
    send: vi.fn(),
  });
  const win = Object.assign(new EventEmitter(), {
    id: 71,
    isDestroyed: () => false,
    webContents: sender,
  });
  let native: NativeBackendInstance;
  let gate: import("./profileEgress.js").ProfileEgressGate;
  let owner: import("./mastraTurnOwner.js").MastraTurnOwner;
  let workspacePath: string;
  let sampleProjectId: string;
  let db: SqliteChildDb;
  let guard: NetworkGuard | undefined;
  let startRequest: StartRequest;
  let invoke: (
    request: MastraAgentTurnStartRequest,
  ) => Promise<MastraAgentTurnStartResult>;
  let send: SendAgentMessage;
  let nativeWrites = 0;
  /** Runs after Native saved the row and before the writer's caller hears of it. */
  let afterSave: () => void = () => undefined;
  /** Once armed, the policy reads with these ordinals are denied. */
  let policy = { armed: false, seen: 0, deny: [] as readonly number[] };

  beforeAll(async () => {
    const seeded = await seededWorkspace();
    ({ backend: native, projectId: sampleProjectId, workspacePath } = seeded);
    db = await openSqliteInChildProcess(
      path.join(workspacePath, "grimodex.db"),
    );
    const { loadMastraForTest } =
      await import("./mastra/agentModel.testSupport.js");
    guard = (await loadMastraForTest()).guard;
    ({ startRequest } = (await import(productJourney)) as {
      startRequest: StartRequest;
    });
    const { BrowserWindow } = await import("electron");
    const electronWindow = win as unknown as InstanceType<typeof BrowserWindow>;
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(electronWindow);
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([electronWindow]);
    const { IPC } = await import("../shared/ipcContract.js");
    invoke = async (request) =>
      ok<MastraAgentTurnStartResult>(
        (await mocks.handlers.get(IPC.invoke)!(
          { sender },
          "mastra_agent_turn_start",
          request,
        )) as Envelope,
      );
    // The normal registration stays closed, including when a writer is requested.
    expect(
      await invoke(startRequest({ tools: ["create_snippet"] })),
    ).toMatchObject({ status: "refused", reason: "gate-closed" });

    const {
      registerIpcRouter,
      issueAgentAuthorityCapabilitiesForSender,
      consumeAndBindAgentAuthorityCapability,
      agentAuthorityRequestId,
    } = await import("./ipc.js");
    const { createMastraTurnOwner } = await import("./mastraTurnOwner.js");
    const {
      openMastraAgentTurnGate,
      parseMastraAgentTurnCiSeam,
      MASTRA_AGENT_TURN_CI_NONCE_ENV,
      MASTRA_AGENT_TURN_CI_OWNER_TOKEN_ENV,
      MASTRA_AGENT_TURN_CI_OWNER_TOKEN,
      MASTRA_AGENT_TURN_CI_USER_DATA_ENV,
    } = await import("./mastraAgentTurnGate.js");
    const launch = {
      isPackaged: false,
      env: {
        CI: "true",
        [MASTRA_AGENT_TURN_CI_NONCE_ENV]: randomUUID(),
        [MASTRA_AGENT_TURN_CI_OWNER_TOKEN_ENV]:
          MASTRA_AGENT_TURN_CI_OWNER_TOKEN,
        [MASTRA_AGENT_TURN_CI_USER_DATA_ENV]: seeded.appData,
      },
      userDataDir: seeded.appData,
      defaultUserDataDirs: () => [],
    };
    // Only the provider transport is synthetic. Main grants, Native typed writers, the
    // SQLite audit ledger and the workspace/profile identity are all exercised.
    const backend = new Proxy(native, {
      get(target, name) {
        if (name === "sendAgentMessage")
          return (...args: Parameters<SendAgentMessage>) => send(...args);
        const value = Reflect.get(target, name);
        if (name === "agentSnippetCreate" || name === "agentCodexCreate")
          return async (payload: unknown) => {
            nativeWrites++;
            const saved: unknown = await target[name](payload);
            afterSave();
            return saved;
          };
        if (name === "dbExecute")
          return async (...args: Parameters<NapiBackendLike["dbExecute"]>) => {
            if (
              policy.armed &&
              args[0].startsWith("SELECT ai_policy") &&
              policy.deny.includes(++policy.seen)
            )
              throw new Error("D2A_EGRESS_DENIED: db_execute: synthetic");
            return target.dbExecute(...args);
          };
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    gate = seeded.gate;
    owner = createMastraTurnOwner({
      approval: approvalFixture().approval,
      open: openMastraAgentTurnGate({
        seam: parseMastraAgentTurnCiSeam(launch),
        isPackaged: false,
      }),
      backend,
      profile: seeded.gate,
      tokenizer: createMainO200kTokenizer(() =>
        resolveMainTokenizerAssetPaths({
          isPackaged: false,
          resourcesPath: "",
          mainDir: path.join(ROOT, "dist-electron"),
        }),
      ),
      secrets: { resolveApiKeyForRequest: () => "synthetic" },
      appVersion: "0.0.0-test",
      loadRuntime: () => import("./mastra/agentRuntime.js"),
      loadReadBindings: () => import("./mastraTurnReadBindings.js"),
      // 単発の経路（断られた後の別の経路）も、同じ runtime の実体を読む（bundle の場所に依らない）。
      singleShotRoundTrip: (input) =>
        import("./mastra/agentRuntime.js").then((m) => m.runRoundTrip(input)),
      issueWriteCapabilities: (
        senderId,
        args,
        response,
        writer,
        identity,
        deferActivation,
      ) =>
        issueAgentAuthorityCapabilitiesForSender(
          senderId,
          { ...args },
          response,
          writer,
          identity as Parameters<
            typeof issueAgentAuthorityCapabilitiesForSender
          >[4],
          deferActivation,
          { issuer: "mastra" },
        ),
      bindWriteCapability: async (...args) => {
        const payload = args[1];
        if (payload.toolCallId === "restrict-after-issue") {
          expect(payload.agentAuthorityCapability).toBeTruthy();
          expect(
            (
              await db
                .prepare(
                  "UPDATE projects SET ai_policy=json_set(ai_policy,'$.toggles.knowledgeWrite',json('false')) WHERE id=?",
                )
                .run(payload.projectId as string)
            ).changes,
          ).toBe(1);
        }
        return consumeAndBindAgentAuthorityCapability(...args);
      },
      agentAuthorityRequestId,
    });
    registerIpcRouter(
      backend,
      {},
      {
        resolveApiKeyForRequest: () => "synthetic",
        getApiKeyForRequest: () => null,
      },
      undefined,
      { active: false },
      seeded.gate,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      launch,
      owner,
    );
  });
  // Activating the profile is one way for this process, so the test that does it
  // is kept last in this suite.
  beforeEach(() => {
    expect(gate.restricted, "a test after the activating one").toBe(false);
    sender.send.mockImplementation(answerReplyRow);
  });
  afterAll(async () => {
    const { BrowserWindow } = await import("electron");
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(null);
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([]);
    guard?.restore();
    await db?.close();
    delete (globalThis as Record<string, unknown>).window;
  });

  const writers = [
    {
      name: "create_snippet",
      input: { title: "Fixture snippet", content: "draft" },
      query:
        "SELECT id,source_chat_message_id FROM snippets WHERE project_id=? AND title='Fixture snippet'",
    },
    {
      name: "create_codex_entry",
      input: { type: "character", name: "Fixture character", content: "draft" },
      query:
        "SELECT id,source_chat_message_id FROM codex_entries WHERE project_id=? AND name='Fixture character'",
    },
  ] as const;
  it("返事をしない送り先への送信は、停止で接続が閉じ、回が取り消しで終わる", async () => {
    const projectId = randomUUID();
    const chatSessionId = randomUUID();
    await db
      .prepare(
        "INSERT INTO projects(id, title, ai_policy) SELECT ?, ?, ai_policy FROM projects WHERE id=?",
      )
      .run(projectId, "Silent destination", sampleProjectId);
    await db
      .prepare("INSERT INTO chat_sessions(id, project_id) VALUES (?, ?)")
      .run(chatSessionId, projectId);
    const server = createServer();
    await new Promise<void>((resolve, reject) =>
      server.once("error", reject).listen(0, "127.0.0.1", resolve),
    );
    const savedSettings = JSON.parse(await native.getAiSettings!());
    try {
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("missing test port");
      const ollamaEndpoint = `http://127.0.0.1:${address.port}`;
      await native.saveAiSettings!({ ...savedSettings, ollamaEndpoint });
      send = (...args) => native.sendAgentMessage!(...args);
      const received = once(server, "request", {
        signal: AbortSignal.timeout(30_000),
      });
      const base = startRequest();
      const request = startRequest({
        projectId,
        chatSessionId,
        route: {
          ...base.route,
          provider: "ollama",
          model: "synthetic",
          expectedOllamaEndpoint: ollamaEndpoint,
          resolvedToolProtocol: "native",
        },
      });
      const turn = invoke(request);
      const [incoming, response] = (await Promise.race([
        received,
        turn.then((answer) => {
          throw new Error(`no request: ${JSON.stringify(answer)}`);
        }),
      ])) as [IncomingMessage, ServerResponse];
      const closed = once(response, "close", {
        signal: AbortSignal.timeout(30_000),
      });
      incoming.resume();
      expect(incoming.url).toBe("/v1/chat/completions");
      expect(response.destroyed).toBe(false);

      const settled = expect(turn).rejects.toThrow(
        "MASTRA_AGENT_TURN_CANCELLED",
      );
      expect(
        ok(
          (await route("mastra_agent_turn_cancel", {
            turnId: request.turnId,
          })) as Envelope,
        ),
      ).toMatchObject({ status: "ok", found: true });
      await closed;
      await settled;
      expect(response.writableEnded).toBe(false);
      const kinds = (await ledger(native, workspacePath, projectId)).map(
        ({ eventType }) => eventType,
      );
      expect(kinds).toContain("transport.attempt.started");
      expect(kinds.filter((type) => type.startsWith("execution."))).toEqual([
        "execution.started",
        "execution.cancelled",
      ]);
      expect(kinds).not.toContain("response.completed");
      expect(owner.slotsInUse()).toBe(0);
    } finally {
      await native.saveAiSettings!(savedSettings);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("調べ役を呼んだ実行から子をたどれ、親子の終端が監査に一つずつ記録される", async () => {
    const sent: AgentWireArgs[] = [];
    send = async (args) => {
      sent.push(args as AgentWireArgs);
      return JSON.stringify(
        sent.length === 1
          ? {
              stopReason: "tool_use",
              blocks: [
                {
                  type: "tool_use",
                  id: "research",
                  name: "run_research",
                  input: { task: "lookup" },
                },
              ],
            }
          : {
              stopReason: "end_turn",
              blocks: [
                { type: "text", content: sent.length === 2 ? "found" : "done" },
              ],
            },
      );
    };
    const answer = await invoke(
      startRequest({
        projectId: sampleProjectId,
        tools: ["run_research"],
        loop: {
          ...startRequest().loop,
          research: { instructions: "read", limitMessage: "limit" },
        },
      }),
    );
    expect(answer.status).toBe("completed");
    expect(sent).toHaveLength(3);
    expect(sent[2]!.messages.at(-1)).toMatchObject({
      role: "tool_result",
      content: JSON.stringify({ findings: "found", toolCalls: 0 }),
    });
    const ids = sent.map(({ auditContext }) => auditContext.executionId);
    expect(new Set(ids).size).toBe(3);
    const rows = await ledger(native, workspacePath, sampleProjectId);
    for (const [index, id] of ids.entries()) {
      const events = rows.filter((row) => row.executionId === id);
      expect(
        events
          .filter((row) => row.eventType.startsWith("execution."))
          .map((row) => row.eventType),
      ).toEqual(["execution.started", "execution.succeeded"]);
      for (const row of events) {
        expect(row.parentExecutionId).toBe(index === 1 ? ids[0] : null);
        if (index === 1) expect(row.pathId).toBe("agent_research_subagent");
      }
    }
  });

  it("発行後に knowledgeWrite が無効になると書込みと履歴を作らない", async () => {
    const { name, input, query } = writers[0];
    const projectId = randomUUID();
    const chatSessionId = randomUUID();
    const chatMessageId = randomUUID();
    await db
      .prepare(
        "INSERT INTO projects(id, title, ai_policy) SELECT ?, ?, ai_policy FROM projects WHERE id=?",
      )
      .run(projectId, "Synthetic project", sampleProjectId);
    await db
      .prepare("INSERT INTO chat_sessions(id, project_id) VALUES (?, ?)")
      .run(chatSessionId, projectId);
    await db
      .prepare(
        "INSERT INTO chat_messages(id, session_id, role, content) VALUES (?,?,'assistant','')",
      )
      .run(chatMessageId, chatSessionId);
    const writesBefore = nativeWrites;
    const sent: AgentWireArgs[] = [];
    send = async (request) => {
      sent.push(request as AgentWireArgs);
      return JSON.stringify(
        sent.length === 1
          ? {
              blocks: [
                { type: "tool_use", id: "restrict-after-issue", name, input },
              ],
              stopReason: "tool_use",
            }
          : {
              blocks: [{ type: "text", content: "finished" }],
              stopReason: "end_turn",
            },
      );
    };
    const answer = await invoke(
      startRequest({
        projectId,
        chatSessionId,
        chatMessageId,
        tools: [name],
        loop: {
          ...startRequest().loop,
          tokenBudget: 20_000,
          contextWindow: 80_000,
        },
      }),
    );
    expect(answer.status).toBe("completed");
    expect(sent[1]?.messages).toContainEqual(
      expect.objectContaining({
        role: "tool_result",
        toolUseId: "restrict-after-issue",
        isError: true,
        content: expect.stringContaining(
          "MASTRA_AGENT_WRITE_CAPABILITY_INVALID",
        ),
      }),
    );
    expect(nativeWrites).toBe(writesBefore);
    expect(await db.prepare(query).all(projectId)).toEqual([]);
    expect(
      await db
        .prepare("SELECT id FROM undo_journal WHERE project_id=?")
        .all(projectId),
    ).toEqual([]);
  });

  it.each([
    ...writers.flatMap((writer) =>
      [false, true].map((reserved) => ({
        ...writer,
        reserved,
        knowledgeWrite: true,
      })),
    ),
    { ...writers[0], reserved: true, knowledgeWrite: false },
  ])(
    "$name with reserved=$reserved and knowledgeWrite=$knowledgeWrite",
    async ({ name, input, query, reserved, knowledgeWrite }) => {
      const writesBefore = nativeWrites;
      const committed = reserved && knowledgeWrite;
      const projectId = randomUUID();
      const chatSessionId = randomUUID();
      const chatMessageId = randomUUID();
      await db
        .prepare(
          "INSERT INTO projects(id, title, ai_policy) SELECT ?, ?, ai_policy FROM projects WHERE id=?",
        )
        .run(projectId, "Synthetic project", sampleProjectId);
      if (!knowledgeWrite)
        await db
          .prepare(
            "UPDATE projects SET ai_policy=json_set(ai_policy,'$.toggles.knowledgeWrite',json('false')) WHERE id=?",
          )
          .run(projectId);
      await db
        .prepare("INSERT INTO chat_sessions(id, project_id) VALUES (?, ?)")
        .run(chatSessionId, projectId);
      if (reserved)
        await db
          .prepare(
            "INSERT INTO chat_messages(id, session_id, role, content) VALUES (?,?,'assistant','')",
          )
          .run(chatMessageId, chatSessionId);
      const sent: AgentWireArgs[] = [];
      const entity = db.prepare(query);
      send = async (request) => {
        sent.push(request as AgentWireArgs);
        if (sent.length === 1)
          return JSON.stringify({
            blocks: [{ type: "tool_use", id: "call-create", name, input }],
            stopReason: "tool_use",
          });
        // The re-entry observes the committed writer result before its model reply.
        expect(sent).toHaveLength(2);
        expect(sent[1]!.messages).toContainEqual(
          expect.objectContaining({
            role: "tool_result",
            toolUseId: "call-create",
            isError: !committed,
          }),
        );
        if (!committed) {
          const failure = sent[1]!.messages.find(
            (message) => message.role === "tool_result",
          );
          expect(failure?.content).toMatch(
            !knowledgeWrite
              ? /MASTRA_AGENT_WRITE_CAPABILITY_MISSING/
              : name === "create_snippet"
                ? /snippet source chat message is not in project/i
                : /foreign key constraint failed/i,
          );
        }
        expect(nativeWrites - writesBefore).toBe(knowledgeWrite ? 1 : 0);
        expect(await entity.all(projectId)).toEqual(
          committed
            ? [
                {
                  id: expect.any(String),
                  source_chat_message_id: chatMessageId,
                },
              ]
            : [],
        );
        return JSON.stringify({
          blocks: [{ type: "text", content: "finished" }],
          stopReason: "end_turn",
        });
      };
      const answer = await invoke(
        startRequest({
          projectId,
          chatSessionId,
          chatMessageId,
          tools: [name],
          loop: {
            ...startRequest().loop,
            tokenBudget: 20_000,
            contextWindow: 80_000,
          },
        }),
      );
      if (answer.status !== "completed")
        throw new Error(JSON.stringify(answer));
      expect(sent).toHaveLength(2);
      const record = answer.loopResult?.toolCallRecords[0];
      expect(record?.name).toBe(name);
      const undo = await db
        .prepare("SELECT id, entity_id FROM undo_journal WHERE project_id=?")
        .all(projectId);
      if (committed) {
        expect(record?.undoId).toEqual(expect.any(String));
        const entityRow = await entity.get(projectId);
        expect(undo).toEqual([
          { id: record?.undoId, entity_id: entityRow?.id },
        ]);
      } else {
        expect(record?.undoId).toBeUndefined();
        expect(undo).toEqual([]);
      }
      const events = await ledger(native, workspacePath, projectId);
      expect(
        events.filter(
          (row) =>
            row.pathId === "chat_agent_main" &&
            row.eventType === "execution.succeeded",
        ),
      ).toHaveLength(2);
      expect(guard?.external()).toEqual([]);
    },
  );

  // The renderer's own modules, through the config's `@` alias.
  interface RendererModules {
    "@/application/chat/chatTurnMastraEngine": {
      createMastraTurnAttempt(
        input: object,
        runtime: object,
        dependencies: object,
        values: object,
      ): {
        preflight: Promise<boolean>;
        run(context: object): Promise<{ kind: string }>;
      } | null;
    };
    "@/lib/mastraAgentTurn": object;
    "@/features/chat/agent/runAgentLoopLazy": {
      runAgentLoop(options: object): Promise<{
        toolCallRecords: { resultSummary: string }[];
      }>;
    };
    "@/features/chat/agent/toolExecutors": { executeTool: unknown };
    "@/features/project/projectStore": {
      useProjectStore: { setState(state: object): void };
    };
  }
  const renderer = <K extends keyof RendererModules>(specifier: K) =>
    import(/* @vite-ignore */ specifier) as Promise<RendererModules[K]>;
  const route = async (cmd: string, args: object) => {
    const { IPC } = await import("../shared/ipcContract.js");
    return (await mocks.handlers.get(IPC.invoke)!(
      { sender },
      cmd,
      args,
    )) as Envelope;
  };
  const sql = async (statement: string, params: string[], method = "run") =>
    ok<{ rows: { value: unknown }[] }>(
      await route("db_execute", { sql: statement, params, method }),
    ).rows;
  const noop = () => undefined;
  const never = () => false;
  /** 画面の代わりに、返答の行を用意したと答える。行そのものは各試験が置く。 */
  function answerReplyRow(
    _channel: string,
    event: string,
    payload: { requestId: string; toolCallId: string; toolName: string },
  ): boolean {
    if (
      event !== "mastra:agent-turn-question" ||
      payload.toolName !== RESERVE_REPLY_ROW
    )
      return false;
    void route("mastra_agent_turn_answer", {
      requestId: payload.requestId,
      result: {
        toolCallId: payload.toolCallId,
        name: RESERVE_REPLY_ROW,
        content: null,
        summary: "",
        tokensUsed: 0,
      },
    });
    return true;
  }

  /** Drives one send: the attempt, then the loop when the attempt returns a fallback. */
  async function sendChat(
    tool: "create_snippet" | "apply_ai_tree_plan",
    prepare: () => void,
    legacyDenials?: string[],
  ) {
    const projectId = randomUUID();
    const chatSessionId = randomUUID();
    const chatMessageId = randomUUID();
    const turnId = randomUUID();
    const now = new Date().toISOString();
    const write = () => ({
      projectId,
      requestId: randomUUID(),
      sessionId: "chat-send-fixture",
      eventUid: randomUUID(),
      origin: "human",
      updatedAt: now,
    });
    await native.projectCreate!({
      ...write(),
      title: "Synthetic project",
      createdAt: now,
    });
    const aiPolicy = JSON.stringify({
      preset: "full",
      toggles: {
        chat: true,
        bodyWrite: true,
        analysis: true,
        structureWrite: true,
        knowledgeWrite: true,
      },
    });
    await native.projectPatch!({
      ...write(),
      baseUpdatedAt: now,
      patch: { aiPolicy },
    });
    await sql("INSERT INTO chat_sessions(id, project_id) VALUES (?, ?)", [
      chatSessionId,
      projectId,
    ]);
    await sql(
      "INSERT INTO chat_messages(id, session_id, role, content) VALUES (?, ?, 'assistant', '')",
      [chatMessageId, chatSessionId],
    );

    // The preload's bridge onto Main's own handler; the screen answers a write
    // request with a result that does not say whether it was applied.
    (globalThis as Record<string, unknown>).window = {
      grimodex: { invoke: route, listen: () => noop },
    };
    let requests = 0;
    sender.send.mockImplementation((channel, event, payload) => {
      if (answerReplyRow(channel, event, payload)) return;
      if (event !== "mastra:agent-turn-question") return;
      requests++;
      policy.armed = true;
      void route("mastra_agent_turn_answer", {
        requestId: payload.requestId,
        result: {
          toolCallId: payload.toolCallId,
          name: payload.toolName,
          content: null,
          summary: "synthetic",
          tokensUsed: 0,
          error: "synthetic: no result",
        },
      });
    });
    const { useProjectStore } = await renderer(
      "@/features/project/projectStore",
    );
    useProjectStore.setState({
      currentProjectId: projectId,
      projects: [{ id: projectId, title: "Synthetic project", aiPolicy }],
    });

    const input = tool === "create_snippet" ? writers[0].input : scaffold;
    let sends = 0;
    const provider: SendAgentMessage = async () =>
      JSON.stringify(
        ++sends === 1
          ? {
              blocks: [
                { type: "tool_use", id: "call-write", name: tool, input },
              ],
              stopReason: "tool_use",
            }
          : {
              blocks: [{ type: "text", content: "finished" }],
              stopReason: "end_turn",
            },
      );
    send = provider;
    policy = { armed: false, seen: 0, deny: [] };
    afterSave = noop;
    prepare();

    const base = startRequest();
    const { createMastraTurnAttempt } = await renderer(
      "@/application/chat/chatTurnMastraEngine",
    );
    // The chat admits no writer into a Main turn yet, so the admission names no
    // tool and only the request carries the writer.
    const attempt = createMastraTurnAttempt(
      {
        turnId,
        provider: base.route.provider,
        chatSessionId,
        projectId,
        projectLoaded: true,
        activeSceneId: "",
        tools: [],
        userMessage: { role: "user", content: "", metadata: null },
        toolProtocol: "native",
        publicWebSearch: false,
        cancelBeforeTransport: never,
      },
      {
        claimMastraTurn: () => true,
        hasActiveMastraTurn: never,
        releaseMastraTurn: noop,
      },
      {
        ...(await renderer("@/lib/mastraAgentTurn")),
        listenMastraAgentTurnProgress: async () => noop,
        registerMastraAgentTurnResponder: async () => noop,
        reservePendingAiAuditExecution: noop,
        completePendingAiAuditExecution: noop,
        abandonPendingAiAuditExecution: noop,
        awaitPendingSceneContentWrite: async () => undefined,
        watchMastraTurnAuthority: () => noop,
      },
      {
        debugLog: { warn: noop },
        errorDetail: String,
        defaultMaxUserQuestions: 8,
      },
    );
    let ended: string;
    let message = "";
    try {
      const result = await attempt!.run({
        turnId,
        chatSessionId,
        projectId,
        projectLoaded: true,
        currentSceneId: null,
        chatMessageId,
        userMessageId: base.userMessageId,
        messages: base.messages,
        route: {
          ...base.route,
          resolvedEndpointId: null,
          resolvedOllamaEndpoint: null,
          toolProtocol: "native",
          thinking: {},
          outputBudget: { requestMaxOutputTokens: 4096 },
        },
        systemCacheSegments: null,
        systemVolatileTail: null,
        fullyInjectedIds: [],
        tokenBudget: 20_000,
        maxToolCalls: 10,
        contextWindow: 80_000,
        language: "ja",
        ...base.loop.controlMessages,
        fallbackSystem: base.loop.fallbackSystem,
        tools: [{ name: tool }],
        signal: new AbortController().signal,
        // 表示中の会話として扱う（この試験は画面の切替を見ない）。
        isSessionVisible: () => true,
        assertAuthority: noop,
        checkRunningAuthority: noop,
        transitionAgentRunning: noop,
        isCurrentTurn: never,
        cancelBeforeTransport: never,
        onLegacyFallback: noop,
      });
      ended = result.kind;
    } catch (error) {
      ended = "failed";
      message = (error as Error).message;
    }

    // Drives the loop for this send when the attempt returns a fallback.
    policy = { armed: false, seen: 0, deny: [] };
    afterSave = noop;
    const records: string[] = [];
    if (ended === "fallback" && tool === "create_snippet") {
      sends = 0;
      const { runAgentLoop } = await renderer(
        "@/features/chat/agent/runAgentLoopLazy",
      );
      const { executeTool } = await renderer(
        "@/features/chat/agent/toolExecutors",
      );
      const loop = await runAgentLoop({
        messages: base.messages,
        tools: [
          {
            name: tool,
            description: "",
            inputSchema: { type: "object", properties: {}, required: [] },
          },
        ],
        tokenBudget: 20_000,
        maxToolCalls: 10,
        ...base.loop.controlMessages,
        sendToLLM: async (messages: unknown, tools: unknown) => {
          const envelope = await route("send_agent_message", {
            messages,
            tools,
            chatMessageId,
            auditContext: {
              projectId,
              operationId: turnId,
              expectedWorkspacePath: workspacePath,
              executionId: randomUUID(),
              parentExecutionId: null,
              pathId: "chat_agent_main",
            },
          });
          if (!envelope.ok && legacyDenials) {
            legacyDenials.push(envelope.error);
            return { blocks: [], stopReason: "end_turn" };
          }
          return ok(envelope);
        },
        executeTool,
        onProgress: noop,
        onTextChunk: noop,
      });
      records.push(...loop.toolCallRecords.map((row) => row.resultSummary));
    }
    sender.send.mockReset();
    const count =
      "SELECT count(*) AS value FROM snippets WHERE source_chat_message_id = ?";
    const saved = legacyDenials
      ? await db.prepare(count).get(chatMessageId)
      : (await sql(count, [chatMessageId], "all"))[0];
    return { ended, message, snippets: saved!.value, requests, records };
  }
  const failed = {
    ended: "failed",
    message: expect.not.stringContaining("D2A_EGRESS_DENIED"),
    records: [],
  };

  it("書込みを送った回は、次の送信の前の確認が断られたら、失敗として終わる", async () => {
    const result = await sendChat("create_snippet", () => {
      policy.deny = [1];
      afterSave = () => {
        policy.armed = true;
      };
    });
    expect(result).toEqual({ ...failed, snippets: 1, requests: 0 });
    expect(result.message).toContain("MASTRA_AGENT_TURN_FAILED");
  });

  it("書込みの結果を受け取れなかった回も、次の送信の前の確認が断られたら、失敗として終わる", async () => {
    const result = await sendChat("create_snippet", () => {
      policy.deny = [1];
      afterSave = () => {
        policy.armed = true;
        throw new Error("synthetic: no result");
      };
    });
    expect(result).toEqual({ ...failed, snippets: 1, requests: 0 });
    expect(result.message).toContain("MASTRA_AGENT_TURN_FAILED");
  });

  it("画面へ書込みを依頼した回は、次の送信の前の確認が断られたら、失敗として終わる", async () => {
    // 依頼の後の 1 回目の確認は画面の答えの受け取り、2 回目が次の送信の前。
    const result = await sendChat("apply_ai_tree_plan", () => {
      policy.deny = [2];
    });
    expect(result).toEqual({ ...failed, snippets: 0, requests: 1 });
    expect(result.message).toContain("MASTRA_AGENT_TURN_FAILED");
  });

  it("書込みを送った回は、次の送信が断られたら、失敗として終わる", async () => {
    const result = await sendChat("create_snippet", () => {
      const inner = send;
      let calls = 0;
      send = async (...args) => {
        if (++calls === 2) throw new Error("D2A_EGRESS_DENIED: synthetic");
        return inner(...args);
      };
    });
    expect(result).toEqual({ ...failed, snippets: 1, requests: 0 });
    expect(result.message).toContain("MASTRA_AGENT_TURN_FAILED");
  });

  it("書込みを送ったかどうかは、回ごとに決まる", async () => {
    expect(await sendChat("create_snippet", noop)).toMatchObject({
      ended: "completed",
      snippets: 1,
    });
    expect(
      await sendChat("create_snippet", () => {
        policy = { armed: true, seen: 0, deny: [1] };
      }),
    ).toMatchObject({ ended: "fallback", snippets: 1 });
  });

  it("書込みを送る前に断られた回は、今のとおり別の経路へ進み、書込みは 1 件になる", async () => {
    expect(
      await sendChat("create_snippet", () => {
        policy = { armed: true, seen: 0, deny: [1] };
      }),
    ).toEqual({
      ended: "fallback",
      message: "",
      snippets: 1,
      requests: 0,
      records: ["Created snippet 'Fixture snippet'"],
    });
  });

  it("画面へ依頼する前に断られた回は、今のとおり別の経路へ進む", async () => {
    // 送信前、承認を開く前、承認の決着時、依頼前、次の送信前の順に確認する。
    expect(
      await sendChat("apply_ai_tree_plan", () => {
        policy = { armed: true, seen: 0, deny: [4, 5] };
      }),
    ).toMatchObject({ ended: "fallback", requests: 0 });
  });

  const seedProject = async (projectId: string = randomUUID()) => {
    const ids = {
      projectId,
      chatSessionId: randomUUID(),
      chatMessageId: randomUUID(),
      turnId: randomUUID(),
    };
    if (projectId !== sampleProjectId) {
      await db
        .prepare(
          "INSERT INTO projects(id, title, ai_policy) SELECT ?, ?, ai_policy FROM projects WHERE id=?",
        )
        .run(projectId, "Synthetic project", sampleProjectId);
    }
    await db
      .prepare("INSERT INTO chat_sessions(id, project_id) VALUES (?, ?)")
      .run(ids.chatSessionId, ids.projectId);
    await db
      .prepare(
        "INSERT INTO chat_messages(id, session_id, role, content) VALUES (?,?,'assistant','')",
      )
      .run(ids.chatMessageId, ids.chatSessionId);
    return ids;
  };
  const runTurn = async (ids: Awaited<ReturnType<typeof seedProject>>) => {
    let count = 0;
    send = async () =>
      JSON.stringify(
        ++count === 1
          ? {
              blocks: [
                {
                  type: "tool_use",
                  id: "call-operation",
                  name: "create_snippet",
                  input: { title: "Operation snippet", content: "draft" },
                },
              ],
              stopReason: "tool_use",
            }
          : {
              blocks: [{ type: "text", content: "finished" }],
              stopReason: "end_turn",
            },
      );
    const answer = await invoke(
      startRequest({
        ...ids,
        tools: ["create_snippet"],
        loop: {
          ...startRequest().loop,
          tokenBudget: 20_000,
          contextWindow: 80_000,
        },
      }),
    );
    expect(answer.status).toBe("completed");
    expect(count).toBe(2);
  };
  type Row = StoredEvent & {
    readonly operationId: string;
    readonly sequence: number;
  };
  type Page = {
    events: Row[];
    highWaterSequence: number;
    nextAfterSequence: number | null;
  };
  const readPage = async (
    projectId: string | null,
    options: {
      afterSequence?: number;
      highWaterSequence?: number;
      limit?: number;
    } = {},
  ) =>
    JSON.parse(
      await native.aiAuditReadSnapshot(
        workspacePath,
        projectId,
        options.afterSequence,
        options.highWaterSequence,
        options.limit,
      ),
    ) as Page;
  const verify = async (
    projectId: string | null,
    options: { highWaterSequence?: number } = {},
  ) =>
    JSON.parse(
      await native.aiAuditVerify(
        workspacePath,
        projectId,
        options.highWaterSequence,
      ),
    ) as { ok: boolean; brokenAtSequence: number | null };
  it("確定した既定の作品の回を、その作業場の default-project の chain に記録する", async () => {
    expect(sampleProjectId).toBe("default-project");
    const ids = await seedProject(sampleProjectId);
    await runTurn(ids);
    const { events } = await readPage(sampleProjectId);
    expect(events.some((row) => row.operationId === ids.turnId)).toBe(true);
    expect(await verify(sampleProjectId)).toMatchObject({ ok: true });
  });

  const checkPages = async (projectId: string, events: Row[]) => {
    const limit = Math.ceil(events.length / 2);
    const first = await readPage(projectId, { limit });
    expect(first.events).toHaveLength(limit);
    expect(first.nextAfterSequence).not.toBeNull();
    const second = await readPage(projectId, {
      afterSequence: first.nextAfterSequence!,
      highWaterSequence: first.highWaterSequence,
      limit,
    });
    expect([...first.events, ...second.events]).toEqual(events);
    expect(await verify(projectId)).toMatchObject({ ok: true });
  };
  const appendOther = async (ids: Awaited<ReturnType<typeof seedProject>>) => {
    const other = {
      executionId: randomUUID(),
      operationId: ids.turnId,
      parentExecutionId: null,
      pathId: "chat_agent_main",
      appVersion: "0.0.0-test",
    };
    const now = Date.now();
    for (const events of [
      buildAiAuditBeginEvents(other, { request: { messages: [] } }, now),
      [buildAiAuditDispatchedEvent(other, {}, now)],
      buildAiAuditCompletedEvents(other, { response: {} }, now),
    ])
      await native.aiAuditAppendBatch(workspacePath, ids.projectId, events);
    return other;
  };
  const mixedLedger = async () => {
    const ids = await seedProject();
    const sink = createMainAgentAuditSink({
      backend: native,
      appVersion: "0.0.0-test",
      projectId: ids.projectId,
      expectedWorkspacePath: workspacePath,
    });
    const done = await sink.begin(REQUEST);
    await sink.dispatched(done);
    await sink.complete(done, {
      response: {
        blocks: [{ type: "text", content: "Done." }],
        stopReason: "end_turn",
        inputTokens: 1,
        outputTokens: 1,
      },
      usage: {
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        cost: null,
        stopReason: "end_turn",
      },
    });
    const failed = await sink.begin(REQUEST);
    await sink.dispatched(failed);
    await sink.fail(failed, new Error("provider said no"));
    await runTurn(ids);
    const other = await appendOther(ids);
    return { ids, own: [done, failed], other };
  };

  it("操作 ID の違う実行が同じ記録に並んでも、読み・照合・集計が成り立つ", async () => {
    const { ids, own, other } = await mixedLedger();
    const all = await readPage(ids.projectId);
    const operationOf = new Map<string, Set<string>>();
    for (const row of all.events) {
      const seen = operationOf.get(row.executionId) ?? new Set<string>();
      seen.add(row.operationId);
      operationOf.set(row.executionId, seen);
    }
    for (const seen of operationOf.values()) expect(seen.size).toBe(1);
    const one = (executionId: string) => [...operationOf.get(executionId)!][0];
    expect(one(own[0]!.executionId)).toBe(own[0]!.operationId);
    expect(one(own[1]!.executionId)).toBe(own[0]!.operationId);
    expect(own[0]!.operationId).not.toBe(ids.turnId);
    const known = new Set([
      ...own.map((h) => h.executionId),
      other.executionId,
    ]);
    const turn = [...operationOf.keys()].filter((id) => !known.has(id));
    expect(turn).toHaveLength(2);
    expect(turn.map(one)).toEqual([ids.turnId, ids.turnId]);
    expect(one(other.executionId)).toBe(ids.turnId);
    await checkPages(ids.projectId, all.events);

    const reader = "../../src/features/ai-audit/reportCoverage.ts";
    const { calculateAiAuditCoverage } = await import(
      /* @vite-ignore */ reader
    );
    expect(calculateAiAuditCoverage(all.events)).toMatchObject({
      executionCount: 5,
      multipleTerminalExecutionCount: 0,
      postTerminalEventCount: 0,
    });
  });

  const exportBundle = async (projectId: string) => {
    const bundlePath = "../../src/features/ai-audit/exportBundle.ts";
    const legacyPath = "../../src/features/ai-audit/legacyEvidence.ts";
    const { buildAiAuditBundle, parseAiAuditJsonl } = await import(
      /* @vite-ignore */ bundlePath
    );
    const { createEmptyLegacyEvidenceCollection } = await import(
      /* @vite-ignore */ legacyPath
    );
    const totals = {
      human: 0,
      ai: 0,
      unknown: 0,
      unmarked: 0,
      total: 0,
      humanRatio: 0,
    };
    const report = {
      projectId,
      projectTitle: "Synthetic project",
      generatedAt: "2026-12-22T00:00:00.000Z",
      scope: "body-text-only",
      totals,
    };
    const built = await buildAiAuditBundle(projectId, {
      generatedAt: "2026-12-22T00:00:00.000Z",
      dependencies: {
        readSnapshot: readPage,
        verifyChain: verify,
        buildAuthorship: async () => ({
          ...report,
          chapters: [],
          unparentedScenes: [],
        }),
        buildProvenance: async () => ({
          ...report,
          breakdown: {
            chat: 0,
            inlineAi: 0,
            beat: 0,
            orphanChat: 0,
            unknownAi: 0,
          },
          orphanChatCount: 0,
        }),
        buildLegacyEvidence: async (id: string) =>
          createEmptyLegacyEvidenceCollection(id),
        readChronicleAiEvents: async () => [],
      },
    });
    const files = unzipSync(built.bytes);
    return {
      project: built.manifest.chains.project,
      rows: parseAiAuditJsonl(strFromU8(files["ledger/project-events.jsonl"]!)),
      summary: JSON.parse(strFromU8(files["reports/execution-summary.json"]!)),
    };
  };

  it("操作 ID の違う実行が並ぶ記録を、値を変えずに書き出す", async () => {
    const { ids } = await mixedLedger();
    const exported = await exportBundle(ids.projectId);
    const { events } = await readPage(ids.projectId);
    expect(events.length).toBeGreaterThan(0);
    expect(exported.rows).toEqual(events);
    expect(exported.project.verification.status).toBe("verified");
  });

  // Main の実行が失敗で終わった後に、同じ操作 ID の別の実行が続く記録。
  const failedThenOther = async () => {
    const ids = await seedProject();
    const sent: AgentWireArgs[] = [];
    send = async (request) => {
      sent.push(request as AgentWireArgs);
      throw new Error("D2A_EGRESS_DENIED: synthetic");
    };
    await expect(invoke(startRequest(ids))).rejects.toThrow(
      /D2A_EGRESS_DENIED/,
    );
    expect(sent).toHaveLength(1);
    const failed = sent[0]!.auditContext.executionId;
    const other = await appendOther(ids);
    const { events } = await readPage(ids.projectId);
    expect(
      events.map((row) => [row.operationId, row.executionId, row.eventType]),
    ).toEqual([
      [ids.turnId, failed, "execution.started"],
      [ids.turnId, failed, "request.prepared"],
      [ids.turnId, failed, "request.dispatched"],
      [ids.turnId, failed, "execution.failed"],
      [ids.turnId, other.executionId, "execution.started"],
      [ids.turnId, other.executionId, "request.prepared"],
      [ids.turnId, other.executionId, "request.dispatched"],
      [ids.turnId, other.executionId, "response.completed"],
      [ids.turnId, other.executionId, "execution.succeeded"],
    ]);
    return { ids, events };
  };
  const twoExecutions = {
    executionCount: 2,
    terminalExecutions: { "execution.failed": 1, "execution.succeeded": 1 },
    ambiguousExecutionCount: 0,
    multipleTerminalExecutionCount: 0,
    postTerminalEventCount: 0,
  };

  it("同じ操作 ID を持つ 2 つの実行は、読み・照合・集計で別の実行になる", async () => {
    const { ids, events } = await failedThenOther();
    await checkPages(ids.projectId, events);
    const reader = "../../src/features/ai-audit/reportCoverage.ts";
    const { calculateAiAuditCoverage } = await import(
      /* @vite-ignore */ reader
    );
    expect(calculateAiAuditCoverage(events)).toMatchObject(twoExecutions);
  });

  it("同じ操作 ID を持つ 2 つの実行は、書き出した ZIP でも別の実行になる", async () => {
    const { ids, events } = await failedThenOther();
    const exported = await exportBundle(ids.projectId);
    expect(exported.rows).toEqual(events);
    expect(exported.project.verification.status).toBe("verified");
    expect(exported.project.coverage).toMatchObject(twoExecutions);
    expect(exported.summary.chains.project.coverage).toMatchObject(
      twoExecutions,
    );
  });

  it("操作 ID を書き換えた行は、照合で見つかる", async () => {
    const ids = await seedProject();
    await runTurn(ids);
    expect(await verify(ids.projectId)).toMatchObject({ ok: true });
    const target = (await readPage(ids.projectId)).events[2]!;
    const write = async (operationId: string) =>
      (
        await db
          .prepare(
            "UPDATE ai_audit_events SET operation_id=? WHERE project_id=? AND sequence=?",
          )
          .run(operationId, ids.projectId, target.sequence)
      ).changes;
    expect(await write(randomUUID())).toBe(1);
    expect(await verify(ids.projectId)).toMatchObject({
      ok: false,
      brokenAtSequence: target.sequence,
    });
    expect(await write(target.operationId)).toBe(1);
    expect(await verify(ids.projectId)).toMatchObject({ ok: true });
  });

  it("書込みを送った回は、終わりの再検査で断られた時、書込みは 1 件", async () => {
    const { activateThroughMain } =
      await import("./profileActivation.test.support.js");
    const start = owner.start.bind(owner);
    vi.spyOn(owner, "start").mockImplementationOnce(async (...args) => {
      const result = await start(...args);
      expect(result.status).toBe("completed");
      expect(await activateThroughMain(native, gate)).toEqual({
        status: "activated",
      });
      return result;
    });
    const denials: string[] = [];
    const result = await sendChat("create_snippet", noop, denials);
    expect(result).toMatchObject({ ended: "fallback", snippets: 1 });
    expect(gate.restricted).toBe(true);
    expect(denials).toEqual([expect.stringContaining("D2A_EGRESS_DENIED")]);
  });
});
