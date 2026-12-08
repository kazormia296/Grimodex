// A scan import writes into its own staging project while another project stays
// open, publishes it, and the published project stays editable. Only Electron's
// bridge and post-publish refresh/IME/indexing side effects are mocked.
// Requires the real addon; run with:
// pnpm exec vitest --config vitest.electron-native.config.ts --run electron/main/scanImportPublish.pipeline.spec.ts
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";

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
vi.mock("@/features/project/projectStore", () => ({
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
  const gate = await createProfileEgressGate(backend as NapiBackendLike);
  registerEventBus(backend as NapiBackendLike, undefined, gate);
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
          if (args?.payload)
            sent.set(cmd, args.payload as Record<string, unknown>);
          return rig.route(cmd, args);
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

    // A discarded import cannot be written again.
    await createFolder(STAGING, { staging: true });
    await projects.deleteProject!(STAGING);
    await expect(createFolder(STAGING, { staging: true })).rejects.toThrow(
      refused,
    );

    expect(await nodesOf(projectId)).toHaveLength(publishedNodes.length);
    expect(await nodesOf(openProjectId)).toHaveLength(openNodes.length);
  });
});
