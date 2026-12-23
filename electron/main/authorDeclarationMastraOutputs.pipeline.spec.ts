import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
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

import {
  loadMastraForTest,
  type MastraTestKit,
} from "./mastra/agentModel.testSupport.js";
import type { MastraAgentTurnStartRequest } from "../shared/mastraAgentTurnWire.js";
import {
  createMainO200kTokenizer,
  resolveMainTokenizerAssetPaths,
} from "./mastraRead/o200kTokenizer.js";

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
const projectId = randomUUID();
function checkSummary() {
  return exerciseNativeSummary(invoke, projectId, (available) =>
    writeFromAnotherProcess(
      available
        ? "ALTER TABLE undo_journal_unavailable RENAME TO undo_journal"
        : "ALTER TABLE undo_journal RENAME TO undo_journal_unavailable",
    ),
  );
}

const sent: Parameters<NonNullable<NapiBackendLike["sendAgentMessage"]>>[] = [];
let kit: MastraTestKit;
let startRequest: () => MastraAgentTurnStartRequest;
const journey = "../scripts/mastra-agent-turn-product-journey.mjs";

beforeAll(async () => {
  kit = await loadMastraForTest();
  ({ startRequest } = await import(journey));
  const { BrowserWindow } = await import("electron");
  const win = Object.assign(new EventEmitter(), {
    id: 71,
    isDestroyed: () => false,
    webContents: sender,
  }) as unknown as InstanceType<typeof BrowserWindow>;
  vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(win);
  vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([win]);
  const { createProfileEgressGate } = await import("./profileEgress.js");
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
      [MASTRA_AGENT_TURN_CI_OWNER_TOKEN_ENV]: MASTRA_AGENT_TURN_CI_OWNER_TOKEN,
      [MASTRA_AGENT_TURN_CI_USER_DATA_ENV]: appData,
    },
    userDataDir: appData,
    defaultUserDataDirs: () => [],
  };
  const proxy = new Proxy(backend, {
    get(target, name) {
      if (name === "sendAgentMessage")
        return async (...args: (typeof sent)[number]) => {
          sent.push(args);
          return JSON.stringify({
            blocks: [{ type: "text", content: "finished" }],
            stopReason: "end_turn",
          });
        };
      const value = Reflect.get(target, name);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const gate = await createProfileEgressGate(proxy);
  const owner = createMastraTurnOwner({
    open: openMastraAgentTurnGate({
      seam: parseMastraAgentTurnCiSeam(launch),
      isPackaged: false,
    }),
    backend: proxy,
    profile: gate,
    tokenizer: createMainO200kTokenizer(() =>
      resolveMainTokenizerAssetPaths({
        isPackaged: false,
        resourcesPath: "",
        mainDir: path.join(root, "dist-electron"),
      }),
    ),
    secrets: { resolveApiKeyForRequest: () => "synthetic" },
    appVersion: "0.0.0-test",
    loadRuntime: () => import("./mastra/agentRuntime.js"),
    issueWriteCapabilities: (id, args, response, writer, identity, defer) =>
      issueAgentAuthorityCapabilitiesForSender(
        id,
        { ...args },
        response,
        writer,
        identity as Parameters<
          typeof issueAgentAuthorityCapabilitiesForSender
        >[4],
        defer,
      ),
    bindWriteCapability: consumeAndBindAgentAuthorityCapability,
    agentAuthorityRequestId,
  });
  registerIpcRouter(
    proxy,
    {},
    undefined,
    undefined,
    { active: false },
    gate,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    launch,
    owner,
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
    SELECT 'output-event-' || printf('%06d', i), '${projectId}', 'output-title-' || printf('%06d', i) FROM n;
    UPDATE events SET id='private-marker-mastra-id', title='private-marker-mastra-title',
      note='private-marker-mastra-note', detail='private-marker-mastra-detail' WHERE id='output-event-000001';`);
});
afterAll(async () => {
  kit?.guard.restore();
  expect(JSON.parse(await backend.shutdownWorkspaceLifecycle!()).status).toBe(
    "closed",
  );
  rmSync(appData, { recursive: true, force: true });
});

async function runTurn() {
  sent.length = 0;
  const chatSessionId = randomUUID();
  const chatMessageId = randomUUID();
  writeFromAnotherProcess(`
    INSERT INTO chat_sessions(id, project_id) VALUES ('${chatSessionId}', '${projectId}');
    INSERT INTO chat_messages(id, session_id, role, content) VALUES ('${chatMessageId}', '${chatSessionId}', 'assistant', '');`);
  const list = vi.spyOn(kit.Agent.prototype, "listTools");
  try {
    await checkSummary();
    expect(sent).toHaveLength(0);
    expect(list.mock.calls).toHaveLength(0);
    const request = startRequest();
    const answer = ok(
      await invoke("mastra_agent_turn_start", {
        ...request,
        projectId,
        chatSessionId,
        chatMessageId,
        tools: ["create_snippet"],
        loop: { ...request.loop, tokenBudget: 20_000, contextWindow: 80_000 },
      }),
    );
    expect(answer).toMatchObject({ status: "completed" });
    expect(kit.guard.external()).toEqual([]);
    expect(JSON.stringify(sent)).toContain("MASTRA-AGENT-TURN-JOURNEY prompt");
    return await Promise.all(list.mock.results.map((result) => result.value));
  } finally {
    list.mockRestore();
  }
}

it("keeps the summary out of the Mastra agent send", async () => {
  await runTurn();
  expect(summaryTraces("private-marker-mastra-note", [])).toEqual([
    "work text",
  ]);
  expect(summaryTraces(JSON.stringify(sent), [1543])).toEqual([]);
});

it("keeps the summary out of the registered agent tools", async () => {
  const lists = await runTurn();
  const tools = lists.flatMap((list) =>
    Object.entries(list).map(([name, tool]) => {
      const { id, description, inputSchema } = tool as {
        id: string;
        description: string;
        inputSchema: unknown;
      };
      return { name, id, description, inputSchema };
    }),
  );
  expect(tools.map((tool) => tool.name)).toContain("create_snippet");
  expect(summaryTraces(JSON.stringify(tools), [1543])).toEqual([]);
  const wire = JSON.stringify(
    sent.map(([args]) => (args as { tools: unknown }).tools),
  );
  expect(wire).toContain("create_snippet");
  expect(summaryTraces(wire, [1543])).toEqual([]);
});
