import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  exerciseNativeSummary,
  summaryTraces,
} from "../shared/authorDeclarationOutputs.testSupport.js";
import {
  IPC,
  type Envelope,
  type NapiBackendLike,
} from "../shared/ipcContract.js";

const handlers = vi.hoisted(
  () => new Map<string, (...args: unknown[]) => Promise<Envelope>>(),
);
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
  ipcMain: { handle: handlers.set.bind(handlers), on: vi.fn() },
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: vi.fn(),
}));

const root = path.resolve(__dirname, "..", "..");
const { Backend } = createRequire(import.meta.url)(
  path.join(root, "electron", "native", "grimodex-node", "grimodex-node.node"),
) as {
  Backend: new (dir: string) => NapiBackendLike;
};
const appData = realpathSync(
  mkdtempSync(path.join(os.tmpdir(), "grim-output-")),
);
const backend = new Backend(appData);
const sender = Object.assign(new EventEmitter(), {
  id: 37,
  isDestroyed: () => false,
  send: vi.fn(),
});
const invoke = (command: string, args: unknown) =>
  handlers.get(IPC.invoke)!({ sender }, command, args);
function ok(response: Envelope) {
  if (!response.ok) throw new Error(response.error);
  return response.value;
}
let workspace: string;
// Native と同じプロセスでは SQLite の接続を開閉しない。
function writeFromAnotherProcess(sql: string) {
  execFileSync(
    process.execPath,
    [
      "--no-warnings",
      "-e",
      `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec('PRAGMA busy_timeout=10000');
    db.exec(process.argv[2]);
    db.close();`,
      path.join(workspace, "grimodex.db"),
      sql,
    ],
    { timeout: 30_000 },
  );
}
const projectId = "output-project";
function checkSummary() {
  return exerciseNativeSummary(invoke, projectId, (available) =>
    writeFromAnotherProcess(
      available
        ? "ALTER TABLE undo_journal_unavailable RENAME TO undo_journal"
        : "ALTER TABLE undo_journal RENAME TO undo_journal_unavailable",
    ),
  );
}

const agentPayload = JSON.parse(
  readFileSync(
    path.join(
      root,
      "src/features/chat/turn/fixtures/openaiNativeAgentPayload.json",
    ),
    "utf8",
  ),
);
const streamEvents: { channel: string; payload: { streamId: string } }[] = [];
const requests: string[] = [];
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req.setEncoding("utf8")) body += chunk;
  requests.push(`${req.method} ${req.url}\n${body}`);
  const usage = { prompt_tokens: 1, completion_tokens: 1 };
  if (JSON.parse(body).stream) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage })}\n\n`,
    );
    res.end("data: [DONE]\n\n");
  } else {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: "stop",
            message: { role: "assistant", content: "ok" },
          },
        ],
        usage,
      }),
    );
  }
});

beforeAll(async () => {
  backend.onEvent((channel, payload) => {
    if (typeof channel === "string" && channel.includes(":stream-")) {
      streamEvents.push({ channel, payload: JSON.parse(String(payload)) });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  writeFileSync(
    path.join(appData, "ai-settings.json"),
    JSON.stringify({
      provider: "openai-compatible",
      model: "mock-model",
      ollamaEndpoint: "",
      openaiCompatibleEndpoints: [
        { id: "test", baseUrl: `http://127.0.0.1:${address.port}` },
      ],
      activeOpenaiCompatibleEndpointId: "test",
    }),
  );
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const gate = await createProfileEgressGate(backend);
  registerIpcRouter(
    backend,
    {},
    {
      resolveApiKeyForRequest: () => "test-key",
      getApiKeyForRequest: () => "test-key",
    } as never,
    undefined,
    { active: false },
    gate,
  );
  const seed = ok(
    await invoke("seed_sample_workspace", {
      language: "ja",
      aiPolicy:
        '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
    }),
  ) as { path: string; projectId: string };
  workspace = seed.path;
  ok(await invoke("open_workspace", { path: workspace }));
  writeFromAnotherProcess(`
    INSERT INTO projects(id, title, ai_policy) SELECT '${projectId}', 'Output project', ai_policy FROM projects WHERE id='${seed.projectId}';
    INSERT INTO events(id, project_id, title)
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1543)
    SELECT 'output-event-' || printf('%06d', i), '${projectId}', 'output-title-' || printf('%06d', i) FROM n;`);
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  expect(JSON.parse(await backend.shutdownWorkspaceLifecycle!()).status).toBe(
    "closed",
  );
  rmSync(appData, { recursive: true, force: true });
});

it("an unavailable summary response carries no work text", async () => {
  await checkSummary();
  expect(requests).toHaveLength(0);
});

it.each([
  ["non-streaming", "send_chat_message"],
  ["streaming", "send_chat_message_stream"],
  ["inline", "send_inline_ai_stream"],
  ["agent", "send_agent_message"],
] as const)(
  "keeps the summary out of the %s request",
  async (kind, command) => {
    requests.length = 0;
    await checkSummary();
    expect(requests).toHaveLength(0);
    const content = `HTTP-SAMPLE-${kind}`;
    const messages = [{ role: "user", content }];
    const executionId = randomUUID();
    const ids = {
      executionId,
      operationId: randomUUID(),
      parentExecutionId: null,
      pathId: `napi_${command}`,
    };
    const auditContext = {
      ...ids,
      expectedWorkspacePath: workspace,
      projectId: null,
    };
    await backend.aiAuditAppendBatch(
      workspace,
      null,
      [
        ["execution.started", { appVersion: "2.0.10" }],
        [
          "request.prepared",
          { credentialsExcluded: true, request: { messages } },
        ],
        [
          "request.dispatched",
          { dispatchBoundary: "before_electron_native_ipc_invoke" },
        ],
      ].map(([eventType, payload]) => ({
        ...ids,
        eventId: randomUUID(),
        timestamp: Date.now(),
        eventType,
        payload: { captureState: "complete", ...(payload as object) },
      })),
    );
    const agent =
      kind === "agent"
        ? {
            resolvedToolProtocol: "native",
            webSearch: null,
            tools: agentPayload.input.tools,
          }
        : {};
    const streaming = kind === "streaming" || kind === "inline";
    const response = ok(
      await invoke(command, {
        messages,
        model: "mock-model",
        auditContext,
        ...agent,
        ...(streaming ? { streamId: executionId } : {}),
      }),
    );
    if (streaming) expect(response).toBeNull();
    else expect(JSON.stringify(response)).toContain("ok");
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.join("\n")).toContain("POST /chat/completions");
    expect(requests.join("\n")).toContain(content);
    expect(summaryTraces(requests.join("\n"), [1543])).toEqual([]);
    for (const request of requests) {
      const body = JSON.parse(request.slice(request.indexOf("\n") + 1));
      if (streaming) {
        expect(body.stream).toBe(true);
      } else {
        expect(body).not.toHaveProperty("stream");
      }
      if (kind === "agent") {
        expect(body.tools).toEqual(agentPayload.expected.tools);
      } else {
        expect(body).not.toHaveProperty("tools");
      }
    }
    if (streaming) {
      const prefix = kind === "inline" ? "inline-ai" : "chat";
      const events = () =>
        streamEvents.filter(({ payload }) => payload.streamId === executionId);
      await vi.waitFor(() => expect(events()).toHaveLength(2));
      expect(events()).toMatchObject([
        {
          channel: `${prefix}:stream-chunk`,
          payload: { block_type: "text", delta: "ok" },
        },
        {
          channel: `${prefix}:stream-done`,
          payload: {
            stop_reason: "end_turn",
            input_tokens: 1,
            output_tokens: 1,
          },
        },
      ]);
    }
  },
);
