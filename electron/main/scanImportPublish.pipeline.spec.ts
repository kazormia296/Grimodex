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

type Row = {
  id: string;
  title?: string;
  name?: string;
  nodeType?: string;
  content?: unknown;
};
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

  it("AI import: saves every kind to a hidden project, publishes it, and leaves the open project alone", async () => {
    const current = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    await current.publishCurrentProjectId!(openProjectId);
    const tree = await renderer("@/features/tree/api");
    const codex = await renderer("@/features/codex/api");
    const snippets = await renderer("@/features/snippets/api");
    const projects = await renderer("@/features/project/api");
    const { applyAiImport } = await renderer(
      "@/features/import/ai/applyAiImport",
    );
    const openNodes = (await tree.listNodes!(openProjectId)) as Row[];
    const text = (stored: unknown): string[] =>
      (
        JSON.parse(stored as string) as {
          content: { content?: { text: string }[] }[];
        }
      ).content.map((block) =>
        (block.content ?? []).map((node) => node.text).join(""),
      );
    const markSources = (stored: unknown): string[] =>
      [...(stored as string).matchAll(/"source":"(\w+)"/gu)].map(
        (match) => match[1]!,
      );
    const body = ["第一章", "　朝だった。", "", "「おはよう」"];
    const range = (fileKey: string, startLine: number, endLine: number) => ({
      fileKey,
      startLine,
      endLine,
    });
    const file = (key: string, name: string, lines: string[]) => ({
      key,
      path: name,
      format: "text",
      encoding: "utf-8",
      lines,
      charCount: lines.join("").length,
    });
    const input = {
      title: "取り込み",
      language: "ja",
      model: "model-x",
      notesFolderTitle: "取り込んだノート",
      isCurrent: () => true,
      files: [
        file("F0001", "本文.txt", body),
        file("F0002", "設定.txt", [
          "神崎零：左利きの騎士。",
          "伏線メモ",
          "夕焼け",
        ]),
      ],
      selected: {
        tree: [
          {
            kind: "folder",
            id: id(201),
            title: "第一章",
            children: [
              {
                kind: "scene",
                id: id(202),
                title: "第一章",
                range: range("F0001", 1, 4),
                titleFromFirstLine: true,
              },
            ],
          },
        ],
        codex: [
          {
            id: id(203),
            type: "character",
            name: "神崎零",
            aliases: ["零"],
            description: "左利きの騎士。",
            sources: [range("F0002", 1, 1)],
            evidence: [range("F0002", 1, 1)],
          },
        ],
        notes: [
          { id: id(204), title: "メモ", range: range("F0002", 2, 2) },
          { id: id(205), title: "全体", range: range("F0002", 1, 3) },
        ],
        snippets: [{ id: id(206), title: "空", range: range("F0002", 3, 3) }],
        threads: [
          {
            id: id(207),
            name: "王位継承",
            sources: [range("F0002", 2, 3)],
            steps: [
              {
                phase: "introduce",
                place: "第一章",
                range: range("F0002", 2, 2),
                sceneId: id(202),
              },
              {
                phase: "introduce",
                place: "第一章",
                range: range("F0002", 3, 3),
                sceneId: id(202),
              },
              {
                phase: "resolve",
                place: "",
                range: range("F0002", 3, 3),
                sceneId: null,
              },
            ],
          },
          { id: id(208), name: "説明だけ", sources: [], steps: [] },
        ],
        foreshadows: [
          {
            id: id(209),
            title: "朝",
            sources: [range("F0002", 2, 2)],
            setup: { text: "朝だった。", sceneId: id(202) },
            payoff: { text: "「おはよう」", sceneId: id(202) },
          },
          {
            id: id(210),
            title: "位置なし",
            sources: [range("F0002", 2, 2)],
            setup: { text: "見つからない", sceneId: null },
            payoff: null,
          },
        ],
      },
    };
    const saved = (await applyAiImport!(input)) as { projectId: string };
    expect(saved).toMatchObject({
      scenes: 1,
      codex: 1,
      notes: 2,
      snippets: 1,
      threads: 2,
      foreshadows: 2,
    });
    expect(saved).not.toHaveProperty("openError");

    // Every attempt writes new ids, so rows are found by what they are.
    const rows = (await tree.listNodes!(saved.projectId)) as Row[];
    const savedNode = (type: string, title: string): Promise<unknown> =>
      tree.getNode!(
        rows.find((row) => row.nodeType === type && row.title === title)!.id,
      ) as Promise<unknown>;
    const scene = (await savedNode("scene", "第一章")) as Record<
      string,
      unknown
    >;
    expect(text(scene.content)).toEqual(body.slice(1));
    expect(new Set(markSources(scene.content))).toEqual(new Set(["unknown"]));
    expect(await savedNode("note", "メモ")).toMatchObject({
      nodeType: "note",
      contextMode: "suppress",
    });
    const entry = (await codex.getCodexEntry!(
      saved.projectId,
      ((await codex.listCodexEntries!(saved.projectId)) as Row[])[0]!.id,
    )) as Record<string, unknown>;
    expect(text(entry.summary)).toEqual(["左利きの騎士。"]);
    expect(markSources(entry.summary)).toEqual(["ai"]);
    expect(text(entry.content)).toEqual(["神崎零：左利きの騎士。"]);
    expect(markSources(entry.content)).toEqual(["unknown"]);
    const [snippet, ...others] = (await snippets.listSnippets!(
      saved.projectId,
    )) as Row[];
    expect(others).toEqual([]);
    expect(snippet!.title).toBe("空");
    expect(markSources(snippet!.content)).toEqual(["unknown"]);
    const plot = await renderer("@/features/plot-threads/api");
    const threads = (await plot.listPlotThreads!(saved.projectId)) as Row[];
    expect(threads).toMatchObject([
      { name: "王位継承", description: "伏線メモ\n夕焼け" },
      { name: "説明だけ" },
    ]);
    // One marker per scene and phase; a step without a scene is text only.
    expect(await plot.listPlotThreadLinks!(saved.projectId)).toMatchObject([
      {
        threadId: threads[0]!.id,
        nodeId: scene.id,
        phaseType: "introduce",
        note: "伏線メモ\n\n夕焼け",
      },
    ]);
    const foreshadow = await renderer("@/features/foreshadow/api");
    const found = (await foreshadow.listForeshadows!(saved.projectId)) as Row[];
    const planted = found.find(({ title }) => title === "朝")!;
    expect(planted).toMatchObject({
      notes: "伏線メモ",
      payoffSceneId: scene.id,
      payoffConfirmed: false,
    });
    const anchors = await renderer("@/features/foreshadow/saveAnchors");
    const marks = (await anchors.loadForeshadowAnchors!(scene.id)) as {
      from: number;
      to: number;
      markName: string;
    }[];
    // 「　朝だった。」 is the first paragraph, then a blank one, then the line.
    expect(marks.map(({ from, to, markName }) => [markName, from, to])).toEqual(
      [
        ["foreshadowSetup", 2, 7],
        ["foreshadowPayoff", 11, 17],
      ],
    );
    expect(
      await foreshadow.listSetups!(
        found.find(({ title }) => title === "位置なし")!.id,
      ),
    ).toEqual([]);
    expect(await tree.listNodes!(openProjectId)).toEqual(openNodes);

    // A switch part-way leaves no project, published or hidden.
    const before = ((await projects.listProjects!()) as Row[]).length;
    let writes = 0;
    await expect(
      applyAiImport!({
        ...input,
        selected: {
          ...input.selected,
          tree: [],
          notes: [],
          threads: [],
          foreshadows: [],
          codex: input.selected.codex.map((entryOf) => ({
            ...entryOf,
            id: id(213),
          })),
          snippets: [{ ...input.selected.snippets[0]!, id: id(216) }],
        },
        isCurrent: () => (writes += 1) < 3,
      }),
    ).rejects.toThrow("changed");
    expect((await projects.listProjects!()) as Row[]).toHaveLength(before);
    const settings = ok<{ rows: unknown[] }>(
      await rig.route("db_execute", {
        sql: "SELECT project_id FROM project_settings WHERE key = 'scan.import.state'",
        params: [],
        method: "all",
      }),
    );
    expect(settings.rows).toEqual([]);

    // The snippet writer itself refuses a project that is not staging.
    await expect(
      snippets.createSnippet!(
        {
          id: id(220),
          projectId: openProjectId,
          title: "probe",
          content: "{}",
        },
        { scanStagingImport: true },
      ),
    ).rejects.toThrow("SCAN_STAGING_REQUIRED");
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
    // A staging entry takes a summary document only when the AI wrote it all.
    const { aiSummaryDoc } = await renderer(
      "@/features/import/ai/aiImportContent",
    );
    const aiSummary = (await aiSummaryDoc!("説明", null)) as string;
    const createEntry = (summary: string) =>
      codex.createCodexEntry!(
        {
          id: crypto.randomUUID(),
          projectId: STAGING,
          type: "character",
          name: "probe",
          summary,
        },
        { scanStagingImport: true, summaryForm: "stored" },
      );
    await createEntry(aiSummary);
    for (const source of ["human", "unknown"]) {
      await expect(
        createEntry(aiSummary.replace('"ai"', `"${source}"`)),
      ).rejects.toThrow("summaryForm");
    }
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
    ) => {
      const callId = `agent-call-${++calls}`;
      const input =
        toolName === "create_codex_entry"
          ? { type: "character", name: callId }
          : { id: agentEntryId, name: callId };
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
            { requestId, ...input },
            "assistant-agent",
            writeOpts,
          )
        : agent.agentUpdateCodexEntry!(
            { requestId, entryId: agentEntryId, name: callId },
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
  });
});
