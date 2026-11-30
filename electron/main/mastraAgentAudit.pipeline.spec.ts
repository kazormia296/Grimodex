// MP-3b (DR-MP3-10, -23): the rows of Electron main's agent audit sink, through
// the real Native addon. A fake backend cannot say whether Native accepts what
// the sink writes (the three rows of a dispatch in two batches, an ambiguous
// terminal's payload, the kept path ID), so this spec drives the sink against
// the real audit ledger of a seeded workspace and reads the ledger back.
//
// The real addon is needed, so only `vitest.electron-native.config.ts` runs it.
// It is written without a built addon at hand (3b): run it before relying on it.
import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";
import type { MainIssuedCallerIdentity } from "./profileEgress.js";
import { createMainAgentAuditSink } from "./mastra/agentAuditSink.js";
import type { AgentAuditRequest } from "./mastra/agentWire.js";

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
    getAllWindows: () => [],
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
  callerIdentity: MainIssuedCallerIdentity;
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

        const db = new DatabaseSync(path.join(workspacePath, "grimodex.db"), {
          readOnly: true,
        });
        try {
          const rows = db
            .prepare(
              "SELECT event_type FROM ai_audit_events WHERE project_id=? AND path_id=? AND execution_id=? ORDER BY sequence",
            )
            .all(projectId, pathId, handle.executionId);
          expect(rows.map((row) => row.event_type)).toEqual(kinds);
        } finally {
          db.close();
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
