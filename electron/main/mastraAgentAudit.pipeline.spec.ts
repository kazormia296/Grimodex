// MP-3b (DR-MP3-10, -23): the rows of Electron main's agent audit sink, through
// the real Native addon. A fake backend cannot say whether Native accepts what
// the sink writes (the three rows of a dispatch in two batches, an ambiguous
// terminal's payload, the kept path ID), so this spec drives the sink against
// the real audit ledger of a seeded workspace and reads the ledger back.
//
// The real addon is needed, so only `vitest.electron-native.config.ts` runs it.
// It is written without a built addon at hand (3b): run it before relying on it.
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type {
  MastraAgentTurnStartRequest,
  MastraAgentTurnStartResult,
} from "../shared/mastraAgentTurnWire.js";
import type { NetworkGuard } from "./mastra/agentModel.testSupport.js";
import {
  createMainO200kTokenizer,
  resolveMainTokenizerAssetPaths,
} from "./mastraRead/o200kTokenizer.js";
import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";
import { createMainAgentAuditSink } from "./mastra/agentAuditSink.js";
import type { AgentWireArgs, AgentAuditRequest } from "./mastra/agentWire.js";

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
  let workspacePath: string;
  let sampleProjectId: string;
  let db: DatabaseSync;
  let guard: NetworkGuard | undefined;
  let startRequest: StartRequest;
  let invoke: (
    request: MastraAgentTurnStartRequest,
  ) => Promise<MastraAgentTurnStartResult>;
  let send: SendAgentMessage;
  let nativeWrites = 0;

  beforeAll(async () => {
    const seeded = await seededWorkspace();
    ({ backend: native, projectId: sampleProjectId, workspacePath } = seeded);
    db = new DatabaseSync(path.join(workspacePath, "grimodex.db"));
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
          return (payload: unknown) => {
            nativeWrites++;
            return target[name](payload);
          };
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const owner = createMastraTurnOwner({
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
        ),
      bindWriteCapability: consumeAndBindAgentAuthorityCapability,
      agentAuthorityRequestId,
    });
    registerIpcRouter(
      backend,
      {},
      undefined,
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
  afterAll(async () => {
    const { BrowserWindow } = await import("electron");
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(null);
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([]);
    guard?.restore();
    db?.close();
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
      db.prepare(
        "INSERT INTO projects(id, title, ai_policy) SELECT ?, ?, ai_policy FROM projects WHERE id=?",
      ).run(projectId, "Synthetic project", sampleProjectId);
      if (!knowledgeWrite)
        db.prepare(
          "UPDATE projects SET ai_policy=json_set(ai_policy,'$.toggles.knowledgeWrite',json('false')) WHERE id=?",
        ).run(projectId);
      db.prepare("INSERT INTO chat_sessions(id, project_id) VALUES (?, ?)").run(
        chatSessionId,
        projectId,
      );
      if (reserved)
        db.prepare(
          "INSERT INTO chat_messages(id, session_id, role, content) VALUES (?,?,'assistant','')",
        ).run(chatMessageId, chatSessionId);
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
        expect(entity.all(projectId)).toEqual(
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
      const undo = db
        .prepare("SELECT id, entity_id FROM undo_journal WHERE project_id=?")
        .all(projectId);
      if (committed) {
        expect(record?.undoId).toEqual(expect.any(String));
        expect(undo).toEqual([
          { id: record?.undoId, entity_id: entity.get(projectId)?.id },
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
});
