// A scan import writes into its own staging project while another project stays
// open, publishes it, and the published project stays editable. Only Electron's
// bridge and post-publish refresh/IME/indexing side effects are mocked.
// Requires the real addon; run with:
// pnpm exec vitest --config vitest.electron-native.config.ts --run electron/main/scanImportPublish.pipeline.spec.ts
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";

// The Native CI job does not build the Scan workspace package's dist exports.
vi.mock("@grimodex/scan-contract", () =>
  vi.importActual("../../packages/scan-contract/src/index.ts"),
);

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
vi.mock("@/features/project/projectStore", async () => ({
  // The Agent wrappers read it; the real one lives in the authority module.
  getCurrentProjectId: (
    await vi.importActual<{ getCurrentProjectId: () => string }>(
      "@/application/project/currentProjectAuthority",
    )
  ).getCurrentProjectId,
  useProjectStore: {
    getState: () => ({
      refreshProjects: async () => undefined,
      loadProject: async () => undefined,
    }),
  },
}));
vi.mock("@/features/ime/scheduler", () => ({
  scheduleImeExportRefresh: vi.fn(),
  cancelScheduledImeExports: vi.fn(),
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleChatIndex: vi.fn(),
  scheduleCodexIndex: vi.fn(),
  scheduleEventIndex: vi.fn(),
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
const { Backend: NativeBackend } = require(ADDON) as {
  Backend: new (appData: string) => NapiBackendLike;
};
const backends: NapiBackendLike[] = [];
const roots: string[] = [];

afterAll(async () => {
  delete (globalThis as Record<string, unknown>).window;
  for (const backend of backends) {
    const wire = await backend.shutdownWorkspaceLifecycle!();
    expect(JSON.parse(wire).status).toBe("closed");
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** The tool call the fake model answers with, so Main issues its capability. */
let modelToolUse: { id: string; name: string; input: unknown } | undefined;

interface Rig {
  route: (cmd: string, args?: Record<string, unknown>) => Promise<Envelope>;
}

async function startMain(appData: string): Promise<Rig> {
  mocks.handlers.clear();
  const backend = new NativeBackend(appData);
  backends.push(backend);
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const { IPC } = await import("../shared/ipcContract.js");
  const proxied = new Proxy(backend, {
    get(target, property) {
      if (property === "getAiSettings") {
        return async () =>
          JSON.stringify({ provider: "openai", model: "gpt-test" });
      }
      if (property === "sendAgentMessage") {
        return async () =>
          JSON.stringify({
            blocks: [{ type: "tool_use", ...modelToolUse }],
            stopReason: "tool_use",
          });
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as NapiBackendLike;
  const gate = await createProfileEgressGate(proxied);
  registerEventBus(proxied, undefined, gate);
  registerIpcRouter(
    proxied,
    {} as never,
    {
      resolveApiKeyForRequest: () => "test-key",
      getApiKeyForRequest: () => null,
    },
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
  return { route: (cmd, args) => handler(event, cmd, args ?? {}) };
}

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(`expected ok, got: ${envelope.error}`);
  return envelope.value as T;
}

type Row = { id: string; title?: string; name?: string };
type Write = (...args: unknown[]) => Promise<unknown>;

// Renderer modules are loaded by specifier so that their types stay out of the
// Electron compile.
async function renderer(specifier: string): Promise<Record<string, Write>> {
  return (await import(/* @vite-ignore */ specifier)) as Record<string, Write>;
}

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const FOLDER = id(1);
const SCENE = id(2);
const CODEX_A = id(3);
const CODEX_B = id(4);
const EVENT = id(7);
const STAGING = id(100);

const relation = (
  n: number,
  from: string,
  to: string,
  type: string,
  label?: string,
) => ({
  id: id(n),
  sourceRelationId: `relation-${n}`,
  fromCodexId: from,
  toCodexId: to,
  type,
  ...(label === undefined ? {} : { label }),
  confidence: 1,
  evidence: [],
});

const codexEntry = (entryId: string, name: string, parentId?: string) => ({
  id: entryId,
  sourceEntityId: `source-${name}`,
  type: "character",
  name,
  aliases: [],
  ...(parentId ? { parentId } : {}),
  confidence: 1,
  evidence: [],
});

const plan = {
  schemaVersion: "grimodex-scan/import-plan/1",
  importInstanceId: "scan-import-pipeline-test",
  projectTitle: "Project A",
  language: "ja",
  sourceFingerprint: "a".repeat(64),
  nodes: [
    {
      kind: "folder",
      id: FOLDER,
      title: "Folder A",
      children: [
        { kind: "scene", id: SCENE, title: "scene A", body: "scene A" },
      ],
    },
  ],
  codexEntries: [
    codexEntry(CODEX_A, "Codex A"),
    codexEntry(CODEX_B, "Codex B", CODEX_A),
  ],
  relations: [
    relation(5, CODEX_A, CODEX_B, "related"),
    relation(9, CODEX_B, CODEX_A, "mentor", "kept label"),
    relation(10, CODEX_A, CODEX_B, ""),
  ],
  phases: [
    {
      id: id(6),
      sourcePhaseId: "phase-a",
      title: "Phase A",
      confidence: 1,
      entityIds: [CODEX_A],
      anchors: [],
      anchorNodeId: SCENE,
    },
  ],
  events: [
    {
      id: EVENT,
      sectionId: FOLDER,
      sourceEventId: "event-a",
      sourceSectionId: "section-a",
      sceneId: SCENE,
      paragraphIds: [],
      entityIds: [CODEX_A],
      title: "Event A",
      order: 0,
      evidence: [],
    },
  ],
  findings: [
    {
      id: id(8),
      sourceFindingId: "finding-a",
      kind: "other",
      status: "candidate",
      title: "Finding A",
      summary: "Finding A",
      evidence: [],
    },
  ],
  idMap: {
    sections: {},
    paragraphs: {},
    entities: {},
    relations: {},
    phases: {},
    events: {},
    findings: {},
  },
  warnings: [],
};

describe("Scan import publish pipeline", () => {
  const sent = new Map<string, Record<string, unknown>>();
  // Added to what the Agent wrappers send, on the way to the router.
  let agentExtra: Record<string, unknown> = {};
  let workspacePath: string;
  let rig: Rig;
  let openProjectId: string;
  let projectId: string;

  beforeAll(async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "grimodex-scan-publish-"));
    roots.push(root);
    const appData = path.join(realpathSync(root), "app-data");
    mkdirSync(appData, { recursive: true });
    rig = await startMain(appData);
    const seeded = ok<{ path: string; projectId: string }>(
      await rig.route("seed_sample_workspace", {
        language: "ja",
        aiPolicy:
          '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
      }),
    );
    ok(await rig.route("open_workspace", { path: seeded.path }));
    (globalThis as Record<string, unknown>).window = {
      grimodex: {
        invoke: (cmd: string, args?: Record<string, unknown>) => {
          const payload = args?.payload as Record<string, unknown> | undefined;
          if (!payload) return rig.route(cmd, args);
          sent.set(cmd, payload);
          return rig.route(
            cmd,
            cmd.startsWith("agent_codex_")
              ? { ...args, payload: { ...payload, ...agentExtra } }
              : args,
          );
        },
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => true,
    };
    const workspace = await renderer("@/runtime/workspaceIdentity");
    await workspace.setCurrentWorkspaceIdentity!({
      path: seeded.path,
      openRevision: 1,
    });
    const current = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    openProjectId = seeded.projectId;
    workspacePath = seeded.path;
    await current.publishCurrentProjectId!(openProjectId);
  });

  it("publishes the import while another project stays open, then edits it", async () => {
    const apply = await renderer("@/features/import/scan/applyScanImportPlan");
    const operations = await renderer(
      "@/features/import/scan/scanImportOperations",
    );
    const result = (await apply.applyScanImportPlan!(
      plan,
      await operations.createScanImportOperationsForPlan!(plan),
    )) as { projectId: string };
    projectId = result.projectId;
    expect(projectId).not.toBe(openProjectId);

    const relations = await renderer("@/features/codex/codexRelationApi");
    const labels = (
      (await relations.listCodexRelations!(projectId)) as {
        relationType: string;
        label: string | null;
      }[]
    ).map((row) => `${row.relationType}:${row.label}`);
    expect(labels.sort()).toEqual([
      "custom:custom",
      "mentor:kept label",
      "related:related",
    ]);

    const projects = await renderer("@/features/project/api");
    const tree = await renderer("@/features/tree/api");
    const codex = await renderer("@/features/codex/api");
    const chronicle = await renderer("@/features/chronicle/api");
    await projects.updateProject!(projectId, { title: "Project B" });
    expect(await projects.getProject!(projectId)).toMatchObject({
      title: "Project B",
    });

    const current = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    await current.publishCurrentProjectId!(projectId);
    await tree.updateNode!(SCENE, { title: "scene B" });
    expect(await tree.getNode!(SCENE)).toMatchObject({ title: "scene B" });
    await codex.updateCodexEntry!(projectId, CODEX_A, { name: "Codex C" });
    expect(await codex.getCodexEntry!(projectId, CODEX_A)).toMatchObject({
      name: "Codex C",
    });
    await chronicle.updateEvent!(EVENT, projectId, { title: "Event B" });
    await tree.deleteNode!(FOLDER, projectId);
    expect(await tree.getNode!(SCENE)).toBeUndefined();
    // The folder deletion unlinked the event from its scene; it stays deletable.
    await chronicle.deleteEvent!(EVENT, projectId);
    expect(await chronicle.getEvent!(projectId, EVENT)).toBeNull();
  });

  it("refuses a staging write outside an unpublished scan import", async () => {
    const current = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    await current.publishCurrentProjectId!(openProjectId);
    const tree = await renderer("@/features/tree/api");
    const codex = await renderer("@/features/codex/api");
    const phases = await renderer("@/features/codex/phaseApi");
    const staging = await renderer("@/features/import/scan/scanStagingProject");
    const projects = await renderer("@/features/project/api");
    await staging.createScanStagingProject!({
      id: STAGING,
      title: "Staging",
      language: "ja",
    });
    const nodesOf = async (owner: string) =>
      (await tree.listNodes!(owner)) as Row[];
    const publishedNodes = await nodesOf(projectId);
    const openNodes = await nodesOf(openProjectId);
    const createFolder = (
      owner: string,
      options: { parentId?: string; staging: boolean },
    ) =>
      tree.createNode!(
        {
          id: crypto.randomUUID(),
          projectId: owner,
          ...(options.parentId ? { parentId: options.parentId } : {}),
          nodeType: "folder",
          title: "probe",
          sortOrder: "a0",
        },
        { scanStagingImport: options.staging },
      );
    const refused = "SCAN_STAGING_REQUIRED";

    // A published project and one that never was a scan import.
    for (const owner of [projectId, openProjectId]) {
      await expect(createFolder(owner, { staging: true })).rejects.toThrow(
        refused,
      );
    }
    await expect(
      codex.createCodexEntry!(
        {
          id: crypto.randomUUID(),
          projectId,
          type: "character",
          name: "probe",
        },
        { scanStagingImport: true },
      ),
    ).rejects.toThrow(refused);
    await expect(
      codex.updateCodexEntry!(
        projectId,
        CODEX_A,
        { notes: "probe" },
        { scanStagingImport: true },
      ),
    ).rejects.toThrow(refused);
    await expect(
      phases.createPhase!(
        { id: crypto.randomUUID(), entryId: CODEX_A, label: "probe" },
        { scanStagingImport: true },
      ),
    ).rejects.toThrow(refused);

    // The staging id with a row of another project.
    await expect(
      createFolder(STAGING, {
        parentId: publishedNodes[0]!.id,
        staging: true,
      }),
    ).rejects.toThrow(refused);
    const replayed = await rig.route("codex_update", {
      payload: {
        ...sent.get("codex_update"),
        projectId: STAGING,
        entryId: CODEX_A,
        requestId: crypto.randomUUID(),
        eventUid: crypto.randomUUID(),
        requireScanStaging: true,
      },
    });
    expect(replayed).toMatchObject({ ok: false });
    expect(JSON.stringify(replayed)).toContain(refused);

    // Without the flag the current-project check is what it was.
    await expect(createFolder(STAGING, { staging: false })).rejects.toThrow(
      "mutation authority is not current",
    );
    // Main accepts only a boolean.
    const notBoolean = await rig.route("tree_node_create", {
      payload: { ...sent.get("tree_node_create"), requireScanStaging: "true" },
    });
    expect(JSON.stringify(notBoolean)).toContain("expected a boolean");
    const phaseNotBoolean = await rig.route("codex_mutate", {
      payload: { ...sent.get("codex_mutate"), requireScanStaging: "true" },
    });
    expect(JSON.stringify(phaseNotBoolean)).toContain("expected a boolean");

    // A discarded import cannot be written again.
    await createFolder(STAGING, { staging: true });
    await projects.deleteProject!(STAGING);
    await expect(createFolder(STAGING, { staging: true })).rejects.toThrow(
      refused,
    );

    expect(await nodesOf(projectId)).toHaveLength(publishedNodes.length);
    expect(await nodesOf(openProjectId)).toHaveLength(openNodes.length);
  });

  it("reads the flag only as a top-level boolean of the human commands", async () => {
    const current = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    await current.publishCurrentProjectId!(openProjectId);
    const tree = await renderer("@/features/tree/api");
    const codex = await renderer("@/features/codex/api");
    const phases = await renderer("@/features/codex/phaseApi");
    const agent = await renderer("@/features/agent-writes/codex");

    // The payloads are the ones the product wrappers send.
    const entryId = crypto.randomUUID();
    await tree.createNode!({
      id: crypto.randomUUID(),
      projectId: openProjectId,
      nodeType: "folder",
      title: "matrix",
      sortOrder: "a1",
    });
    await codex.createCodexEntry!({
      id: entryId,
      projectId: openProjectId,
      type: "character",
      name: "matrix",
    });
    await codex.updateCodexEntry!(openProjectId, entryId, { notes: "matrix" });
    await phases.createPhase!({
      id: crypto.randomUUID(),
      entryId,
      label: "matrix",
    });
    const captured = new Map(
      ["tree_node_create", "codex_create", "codex_update", "codex_mutate"].map(
        (cmd) => [cmd, { ...sent.get(cmd)! }],
      ),
    );
    expect(captured.get("codex_mutate")!.operation).toBe("phase.create");

    const fresh = async (cmd: string) => {
      const row = (await codex.getCodexEntry!(openProjectId, entryId)) as {
        version: number;
      };
      const ownIds: Record<string, Record<string, unknown>> = {
        tree_node_create: { id: crypto.randomUUID() },
        codex_create: { entryId: crypto.randomUUID() },
        codex_update: { baseVersion: row.version },
        codex_mutate: { phaseId: crypto.randomUUID() },
      };
      return {
        ...captured.get(cmd),
        ...ownIds[cmd],
        requestId: crypto.randomUUID(),
        eventUid: crypto.randomUUID(),
      };
    };
    for (const cmd of captured.keys()) {
      const send = async (extra: Record<string, unknown>) =>
        JSON.stringify(
          await rig.route(cmd, {
            payload: { ...(await fresh(cmd)), ...extra },
          }),
        );
      // Absent, false and a nested flag are all the ordinary write.
      for (const extra of [
        {},
        { requireScanStaging: false },
        { fields: { requireScanStaging: true } },
      ]) {
        expect(await send(extra), `${cmd} ${JSON.stringify(extra)}`).toContain(
          '"ok":true',
        );
      }
      expect(await send({ requireScanStaging: true }), cmd).toContain(
        "SCAN_STAGING_REQUIRED",
      );
      for (const value of ["true", 1, null]) {
        expect(
          await send({ requireScanStaging: value }),
          `${cmd} ${String(value)}`,
        ).toContain("expected a boolean");
      }
    }

    // The Agent create and update: Main issues a capability for each tool
    // call, the product wrapper builds the payload, the real router answers.
    const store = (await renderer(
      "@/features/codex/codexStore",
    )) as unknown as {
      useCodexStore: { getState(): { loadEntries(): Promise<void> } };
    };
    await store.useCodexStore.getState().loadEntries();
    // A capability names the assistant message that called the tool.
    const chat = await renderer("@/features/chat/chatApi");
    const session = (await chat.createSession!(openProjectId, "agent")) as Row;
    await chat.addMessage!(session.id, "assistant", "write", {
      id: "assistant-agent",
    });
    let calls = 0;
    // An Agent may rename only an entry it created itself.
    let agentEntryId = "";
    const agentCall = async (
      toolName: "create_codex_entry" | "update_codex_entry",
      extra: Record<string, unknown>,
      patch: { summary?: string; content?: string } = {},
    ) => {
      const callId = `agent-call-${++calls}`;
      const input =
        toolName === "create_codex_entry"
          ? { type: "character", name: callId, ...patch }
          : {
              id: agentEntryId,
              ...(Object.keys(patch).length ? patch : { name: callId }),
            };
      modelToolUse = { id: callId, name: toolName, input };
      agentExtra = {};
      const issued = ok<{
        agentAuthorityCapabilities: Record<
          string,
          {
            capability: string;
            executionId: string;
            mainOwnedProvenanceId: string;
          }
        >;
      }>(
        await rig.route("send_agent_message", {
          messages: [{ role: "user", content: "write" }],
          tools: [{ name: toolName }],
          provider: "openai",
          model: "gpt-test",
          chatMessageId: "assistant-agent",
          auditContext: {
            expectedWorkspacePath: workspacePath,
            projectId: openProjectId,
            operationId: `operation-${callId}`,
            executionId: `execution-${callId}`,
            parentExecutionId: null,
            pathId: "chat_agent_main",
          },
        }),
      );
      const grant = issued.agentAuthorityCapabilities[callId]!;
      const requestId = `agent-tool:${createHash("sha256")
        .update(
          `${toolName}\0${openProjectId}\0${grant.executionId}\0${callId}`,
        )
        .digest("hex")}`;
      const writeOpts = {
        projectId: openProjectId,
        skipPolicyGate: true,
        agentAuthorityCapability: grant.capability,
        chatMessageId: "assistant-agent",
        toolCallId: callId,
        executionId: grant.executionId,
        mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
      };
      agentExtra = extra;
      return toolName === "create_codex_entry"
        ? agent.agentCreateCodexEntry!(
            {
              requestId,
              ...input,
              ...(patch.content && {
                content: JSON.stringify({
                  type: "doc",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: patch.content }],
                    },
                  ],
                }),
              }),
            },
            "assistant-agent",
            writeOpts,
          )
        : agent.agentUpdateCodexEntry!(
            {
              requestId,
              entryId: agentEntryId,
              ...(patch.summary !== undefined ? patch : { name: callId }),
            },
            "assistant-agent",
            { writeOpts },
          );
    };
    const flagged = [
      { requireScanStaging: true },
      { requireScanStaging: false },
      { fields: { requireScanStaging: true } },
    ];
    for (const toolName of [
      "create_codex_entry",
      "update_codex_entry",
    ] as const) {
      const written = (await agentCall(toolName, {})) as Row;
      if (toolName === "create_codex_entry") {
        agentEntryId = written.id;
        await store.useCodexStore.getState().loadEntries();
      }
      for (const extra of flagged) {
        await expect(agentCall(toolName, extra), toolName).rejects.toThrow(
          "invalid args `requireScanStaging`",
        );
      }
    }

    // No tool targets agent_codex_mutate and no wrapper calls it, so Main
    // never issues a capability for it: the router refuses it whatever it
    // carries. The flag check itself is pinned in ipcContract.test.ts.
    agentExtra = {};
    const agentIdentity = Object.fromEntries(
      [
        "requestId",
        "eventUid",
        "sessionId",
        "origin",
        "authorityRoute",
        "caller",
        "controls",
        "provenance",
        "writesAuthorityProtectedField",
        "originalTransactionId",
        "undoJournalId",
      ].map((key) => [key, sent.get("agent_codex_create")![key]]),
    );
    const mutate = { ...captured.get("codex_mutate"), ...agentIdentity };
    const routed = await rig.route("agent_codex_mutate", { payload: mutate });
    expect(routed.ok).toBe(false);

    const withBody = (await agentCall(
      "create_codex_entry",
      {},
      {
        summary: "zeta",
        content: "nubo",
      },
    )) as Row;
    const query = async <T>(sql: string) =>
      ok<{ rows: T[] }>(
        await rig.route("db_execute", {
          sql,
          params: [withBody.id],
          method: "all",
        }),
      ).rows;
    const spans = () =>
      query<{ codex_field: string; model: string; to_pos: number }>(
        "SELECT codex_field, model, to_pos FROM authorship_spans WHERE codex_entry_id = ? ORDER BY codex_field",
      );
    const createdSpans = [
      { codex_field: "content", model: "gpt-test", to_pos: 4 },
      { codex_field: "summary", model: "gpt-test", to_pos: 4 },
    ];
    const updatedSpans = [
      createdSpans[0],
      { codex_field: "summary", model: "__lane_summary__", to_pos: 6 },
    ];
    expect(await spans()).toEqual(createdSpans);
    agentEntryId = withBody.id;
    await agentCall("update_codex_entry", {}, { summary: "zetafo" });
    expect(await spans()).toEqual(updatedSpans);
    const [journal] = await query<{ id: string }>(
      "SELECT id FROM undo_journal WHERE entity_id = ? AND op_kind = 'update'",
    );
    const { applyUndoJournal } = await renderer(
      "@/features/agent-writes/undoJournal",
    );
    await applyUndoJournal!(journal.id, "undo");
    expect(await spans()).toEqual(createdSpans);
    await applyUndoJournal!(journal.id, "redo");
    expect(await spans()).toEqual(updatedSpans);

    // 実際に保存された写しで、欄の key が codex_entry の最上位 authorshipSpans の
    // 行にだけあり、監査の書き出しでは原文から key だけが除かれることを確かめる。
    const journalRows = await query<{
      id: string;
      entity_kind: string;
      surface: string;
      op_kind: string;
      before_json: string | null;
      after_json: string | null;
    }>(
      "SELECT id, entity_kind, surface, op_kind, before_json, after_json FROM undo_journal WHERE entity_id = ?",
    );
    const fieldKey = /"codexField"/g;
    const withoutField = (raw: string | null): string | null => {
      if (raw === null) return null;
      const parsed = JSON.parse(raw) as {
        authorshipSpans?: Record<string, unknown>[];
      };
      const spanRows = parsed.authorshipSpans ?? [];
      const present = spanRows.filter((row) => "codexField" in row);
      // 最上位以外（入れ子・別の key）に同名の key が無い。
      expect(raw.match(fieldKey)?.length ?? 0).toBe(present.length);
      for (const row of present) {
        expect(["content", "summary"]).toContain(row.codexField);
      }
      for (const row of present) delete row.codexField;
      return JSON.stringify(parsed);
    };
    let carriers = 0;
    for (const row of journalRows) {
      for (const raw of [row.before_json, row.after_json]) {
        if (raw?.includes('"codexField"')) {
          carriers += 1;
          expect(row.entity_kind).toBe("codex_entry");
        }
      }
    }
    expect(carriers).toBeGreaterThan(0);
    const { loadLegacyEvidence } = await renderer(
      "@/features/ai-audit/legacyEvidence",
    );
    const evidence = (await loadLegacyEvidence!(projectId, {
      assertWorkspaceUnchanged: () => {},
      querySource: {
        async readTable(table: string, scopeProjectId: string) {
          if (table !== "undo_journal") return [];
          return journalRows.map((row) => ({
            scopeProjectId,
            row: {
              id: row.id,
              entityKind: row.entity_kind,
              surface: row.surface,
              opKind: row.op_kind,
              beforeJson: row.before_json,
              afterJson: row.after_json,
            },
          }));
        },
      },
    })) as { artifacts: { sourceTable: string; jsonl: string }[] };
    const artifact = evidence.artifacts.find(
      (item) => item.sourceTable === "undo_journal",
    );
    const exported = artifact!.jsonl
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(exported).toHaveLength(journalRows.length);
    expect(artifact!.jsonl).not.toContain("codexField");
    for (const row of exported) {
      const source = journalRows.find((item) => item.id === row.id)!;
      expect(row.beforeJson ?? null).toBe(withoutField(source.before_json));
      expect(row.afterJson ?? null).toBe(withoutField(source.after_json));
    }
  });
});
