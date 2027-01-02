// NIR-1 PUB-G prerequisite 34 (inventory row 34; continuation plan
// "DA-2a／DA-2b の引き継ぎ" (6); DR-DA2B-R11 (a)): the typed writers that the
// real-Electron restricted run could not reach, called by the renderer's own
// functions, through the real router, the real profile gate and the real
// Native addon.
//
//   CW 4   `chatApi.deleteMessage` / `deleteMessages`  -> `chat_messages_delete`
//   T      `impactBaselineVisibility` (baseline CAS)  -> `impact_review_baseline_update_visibility`
//   M      `createProjectSnapshot` / `deleteProjectSnapshot`
//                                                       -> `project_snapshot_create` / `_delete`
//   D      `importChatSessionsBatch` (the chat part of an import; a generic
//          INSERT that is refused while restricted and must be counted, not
//          dropped silently)
//
// `d2bRendererWriters.pipeline.spec.ts` covers Map, Label, Prompt template, the
// pin's children and CW 5. This spec adds the rest of the list. Its bridge is the
// same: `window.grimodex.invoke` is a shim onto Main's `grim:invoke` handler, so
// `src/lib/tauri.ts` and the Drizzle sqlite-proxy client run unchanged, every
// request is re-validated by Main (`NAPI_COMMANDS`), classified by the gate and
// answered by the N-API addon over the shared Rust.
//
// The writers are exercised unrestricted first (the control), then restricted
// (the profile after activation), so a refusal is attributable to the gate and
// not to the renderer's call shape.
//
// The real addon is needed, so only `vitest.electron-native.config.ts` runs it.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { publishCurrentProjectId } from "../../src/application/project/currentProjectAuthority.js";
import type {
  ImportedNode,
  ParsedChapter,
} from "../../src/features/import/importTypes.js";
import type { setCurrentWorkspaceIdentity } from "../../src/runtime/workspaceIdentity.js";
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
// Renderer side effects outside the writers under test.
// The recorder is off, as in a workspace without a writing timelapse: an import
// does not re-anchor timelapse baselines (not under test).
vi.mock("@/features/timelapse/recorder", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getRecorderSessionId: vi.fn(() => "t-session"),
  isRecorderEnabled: vi.fn(() => false),
  recordChangeEvent: vi.fn(),
}));
vi.mock("@/features/timelapse/captureChat", () => ({
  recordChatMessageAdd: vi.fn(),
  recordChatMessageDelete: vi.fn(),
  recordChatMessagesDeleteFrom: vi.fn(),
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleChatIndex: vi.fn(),
  scheduleSceneIndex: vi.fn(),
  cancelSceneIndex: vi.fn(),
  scheduleCodexIndex: vi.fn(),
  cancelCodexIndex: vi.fn(),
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

const MARKER = "D2A_EGRESS_DENIED";

interface Rig {
  route: (cmd: string, args?: Record<string, unknown>) => Promise<Envelope>;
  gate: Awaited<
    ReturnType<(typeof import("./profileEgress.js"))["createProfileEgressGate"]>
  >;
  activate: () => Promise<void>;
  /** Every request the renderer sent, with Main's answer (args are not kept). */
  sent: Array<{ cmd: string; sql?: string; ok: boolean; error?: string }>;
}

async function startMain(appData: string): Promise<Rig> {
  mocks.handlers.clear();
  const backend = new NativeBackend(appData);
  backends.push(backend);
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { activateThroughMain } =
    await import("./profileActivation.test.support.js");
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
  return {
    gate,
    sent: [],
    activate: async () => {
      expect(
        await activateThroughMain(backend as NapiBackendLike, gate),
      ).toEqual({ status: "activated" });
    },
    route: (cmd, args) => handler(event, cmd, args ?? {}),
  };
}

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(`expected ok, got: ${envelope.error}`);
  return envelope.value as T;
}

function refusedBy(envelope: Envelope): string {
  if (envelope.ok) throw new Error("expected a refusal, got ok");
  return envelope.error;
}

/**
 * A renderer module, loaded through the `@` alias of
 * `vitest.electron-native.config.ts`. The specifier is not a literal so that
 * `tsc -p electron/tsconfig.json` (Node types, no DOM, no alias) does not
 * type-check the renderer tree; the renderer's own `tsc` does.
 */
type ImportDestination = {
  projectId: string;
  language: string;
  workspace: Parameters<typeof setCurrentWorkspaceIdentity>[0];
};
type ImportResult = { imported: number; errors: string[] };
type TreeImportResult = ImportResult & { sceneIds: string[] };
type ImportProgress = { total: number; done: number; currentName: string };

interface ImportedChatSession {
  id: string;
  title: string;
  titleFromFrontmatter: boolean;
  createdAt: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
}

interface ImportedCodexEntry {
  id: string;
  ncId: string;
  type: string;
  name: string;
  aliases: string[];
  summary: string;
  content: string;
  contextMode: "always" | "mentioned" | "hidden";
  tagsCache: string;
  fields?: Record<string, string>;
}

interface ImportedSnippet {
  id: string;
  ncId: string;
  title: string;
  content: string;
}

interface RendererModules {
  "@/runtime/workspaceIdentity": {
    setCurrentWorkspaceIdentity: typeof setCurrentWorkspaceIdentity;
  };
  "@/application/project/currentProjectAuthority": {
    publishCurrentProjectId: typeof publishCurrentProjectId;
  };
  "@/features/codex/typeApi": {
    createCodexType(data: {
      projectId: string;
      slug: string;
      label: string;
    }): Promise<{ projectId: string }>;
  };
  "@/features/codex/detailApi": {
    createDefinition(data: {
      id: string;
      projectId: string;
      typeSlug: string;
      name: string;
    }): Promise<{ projectId: string }>;
    upsertValue(
      entryId: string,
      definitionId: string,
      value: string,
    ): Promise<unknown>;
  };
  "@/features/project/api": {
    createProject(data: { id: string; title: string }): Promise<unknown>;
    updateProject(id: string, data: { outline: string }): Promise<unknown>;
  };
  "@/db/client": {
    db: {
      insert(table: unknown): {
        values(row: {
          id: string;
          projectId: string;
          title: string;
        }): Promise<unknown>;
      };
    };
  };
  "@/db/schema": { chatSessions: unknown };
  "@/features/codex/api": {
    createCodexEntry(data: {
      id: string;
      projectId: string;
      type: string;
      name: string;
    }): Promise<unknown>;
  };
  "@/features/snippets/api": {
    createSnippet(data: {
      id: string;
      projectId: string;
      title: string;
      content: string;
    }): Promise<unknown>;
  };
  "@/features/tree/api": {
    createNode(data: {
      id: string;
      projectId: string;
      title: string;
      nodeType: string;
      sortOrder: string;
      content: string;
    }): Promise<unknown>;
    updateNode(id: string, data: { content: string }): Promise<unknown>;
  };
  "@/features/chat/chatApi": {
    deleteMessage(id: string): Promise<void>;
    deleteMessages(ids: string[]): Promise<void>;
  };
  "@/features/codex/tagApi": {
    createCodexTag(data: {
      id: string;
      projectId: string;
      name: string;
    }): Promise<{ id: string }>;
    setEntryTags(id: string, tagIds: string[]): Promise<number | undefined>;
  };
  "@/features/codex/impactBaselineVisibility": {
    markImpactBaselinePhasesRestricted(entryId: string): Promise<void>;
    markImpactBaselinePhaseVisible(
      entryId: string,
      phaseId: string,
    ): Promise<void>;
    markImpactBaselinePhaseVisibleDeleted(
      entryId: string,
      phaseId: string,
      overrideRestriction: boolean,
    ): Promise<void>;
  };
  "@/features/impact-review/baseline": {
    getBaseline(entryId: string): Promise<typeof snapshotFixture | null>;
    saveBaseline(
      projectId: string,
      entryId: string,
      snapshot: typeof snapshotFixture,
      expectedContentHash?: string | null,
    ): Promise<string>;
  };
  "@/features/revision/projectSnapshotApi": {
    createProjectSnapshot(params: {
      name: string;
      description?: string;
    }): Promise<{ id: string; entryCount: number }>;
    deleteProjectSnapshot(id: string): Promise<void>;
    listProjectSnapshots(): Promise<
      Array<{ id: string; name: string; isStructural: boolean }>
    >;
    restoreProjectSnapshot(
      id: string,
      name: string,
    ): Promise<{
      format: "structural" | "legacy";
      restoredCount: number;
      safetySnapshotId: string;
      noOp: boolean;
    }>;
  };
  "@/features/import/importDestination": {
    captureImportDestination(): ImportDestination;
  };
  "@/features/settings/api": {
    setProjectSetting(
      projectId: string,
      key: string,
      value: string,
    ): Promise<unknown>;
  };
  "@/features/timelapse/recorder": {
    isRecorderEnabled(): boolean;
  };
  "@/features/timelapse/timelapseAdmin": {
    ensureGenesisBaselines(
      projectId: string,
      workspacePath: string,
    ): Promise<void>;
  };
  "@/features/import/importApi": {
    importChatSessionsBatch(
      destination: ImportDestination,
      sessions: ImportedChatSession[],
      onProgress?: (progress: ImportProgress) => void,
    ): Promise<ImportResult & { notImported: number }>;
    importChapters(
      destination: ImportDestination,
      chapters: ParsedChapter[],
    ): Promise<TreeImportResult>;
    importCodexEntries(
      destination: ImportDestination,
      entries: ImportedCodexEntry[],
    ): Promise<ImportResult>;
    importSnippets(
      destination: ImportDestination,
      snippets: ImportedSnippet[],
      onProgress?: (progress: { done: number }) => void,
    ): Promise<ImportResult>;
    importTree(
      destination: ImportDestination,
      roots: ImportedNode[],
    ): Promise<TreeImportResult>;
    importMemoNote(
      destination: ImportDestination,
      title: string,
      body: string,
    ): Promise<void>;
  };
  "@/features/import/chatImportNotice": {
    chatImportNotice(notImported: number): Promise<string>;
  };
}
function renderer<K extends keyof RendererModules>(
  specifier: K,
): Promise<RendererModules[K]> {
  return import(/* @vite-ignore */ specifier) as Promise<RendererModules[K]>;
}

/** The renderer bridge, as the preload exposes it, onto Main's handler. */
function installRendererBridge(
  rig: Rig,
  /** Runs before a request is routed (a concurrent writer, in the CAS test). */
  beforeRoute?: (cmd: string, args?: Record<string, unknown>) => Promise<void>,
): void {
  const invoke = async (cmd: string, args?: Record<string, unknown>) => {
    await beforeRoute?.(cmd, args);
    const envelope = await rig.route(cmd, args);
    rig.sent.push({
      cmd,
      sql: cmd === "db_execute" ? String(args?.sql) : undefined,
      ok: envelope.ok,
      error: envelope.ok ? undefined : envelope.error,
    });
    return envelope;
  };
  (globalThis as Record<string, unknown>).window = {
    grimodex: { invoke },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  };
}

/** The renderer's `stableHash` (32-bit FNV-1a over UTF-16 code units). */
function stableHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

interface Seeded {
  rig: Rig;
  workspacePath: string;
  projectId: string;
  codexId: string;
  run: (sql: string, params?: unknown[]) => Promise<unknown>;
  rows: <T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => Promise<T[]>;
}

/** One workspace for the whole file: seeded unrestricted, bridged to the renderer. */
let sharedRig: Promise<Seeded> | undefined;
function workspace(): Promise<Seeded> {
  sharedRig ??= (async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "grimodex-pubg-writers-"));
    roots.push(root);
    const appData = path.join(realpathSync(root), "app-data");
    mkdirSync(appData, { recursive: true });
    const rig = await startMain(appData);
    const seeded = ok<{ path: string; projectId: string }>(
      await rig.route("seed_sample_workspace", {
        language: "ja",
        aiPolicy:
          '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
      }),
    );
    ok(await rig.route("open_workspace", { path: seeded.path }));
    const run = async (sql: string, params: unknown[] = []) =>
      ok(await rig.route("db_execute", { sql, params, method: "run" }));
    const rows = async <T = Record<string, unknown>>(
      sql: string,
      params: unknown[] = [],
    ): Promise<T[]> =>
      ok<{ rows: T[] }>(
        await rig.route("db_execute", { sql, params, method: "all" }),
      ).rows;
    const [{ id: codexId }] = await rows<{ id: string }>(
      "SELECT id FROM codex_entries WHERE project_id = ? ORDER BY id LIMIT 1",
      [seeded.projectId],
    );
    installRendererBridge(rig);
    const { setCurrentWorkspaceIdentity } = await renderer(
      "@/runtime/workspaceIdentity",
    );
    setCurrentWorkspaceIdentity({ path: seeded.path, openRevision: 1 });
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    publishCurrentProjectId(seeded.projectId);
    return {
      rig,
      workspacePath: seeded.path,
      projectId: seeded.projectId,
      codexId,
      run,
      rows,
    };
  })();
  return sharedRig;
}

/** The profile after activation: the generic SQL is closed from here on. */
async function restrict(w: Seeded): Promise<void> {
  if (w.rig.gate.restricted) return;
  await w.rig.activate();
  expect(w.rig.gate.restricted).toBe(true);
}

const snapshotFixture = {
  visibilityProvenanceVersion: 1,
  allPhaseIds: ["p1", "p2"],
  restrictedPhaseIds: [] as string[],
  visibleDeletedPhaseIds: [] as string[],
  phases: [{ phaseId: "p1" }, { phaseId: "p2" }],
  name: "N",
};

async function seedChatSession(w: Seeded, sessionId: string): Promise<void> {
  await w.run(
    "INSERT INTO chat_sessions(id, project_id, title) VALUES (?, ?, ?)",
    [sessionId, w.projectId, sessionId],
  );
  const roles = ["user", "assistant", "user", "assistant"];
  for (const [i, role] of roles.entries()) {
    await w.run(
      "INSERT INTO chat_messages(id, session_id, role, content, created_at) VALUES (?, ?, ?, 'x', ?)",
      [
        `${sessionId}-m${i + 1}`,
        sessionId,
        role,
        `2026-11-08T00:00:0${i}.000Z`,
      ],
    );
  }
}

const messageIds = async (w: Seeded, sessionId: string) =>
  (
    await w.rows<{ id: string }>(
      "SELECT id FROM chat_messages WHERE session_id = ? ORDER BY created_at, id",
      [sessionId],
    )
  ).map((r) => r.id);

interface BaselineRow {
  project_id: string;
  snapshot_json: string;
  content_hash: string;
}
const baselineRow = async (w: Seeded): Promise<BaselineRow> =>
  (
    await w.rows<BaselineRow>(
      "SELECT project_id, snapshot_json, content_hash FROM impact_review_baselines WHERE entry_id = ?",
      [w.codexId],
    )
  )[0];

const count = async (w: Seeded, table: string, column: string, id: string) =>
  Number(
    (
      await w.rows<{ n: number }>(
        `SELECT count(*) AS n FROM ${table} WHERE ${column} = ?`,
        [id],
      )
    )[0].n,
  );

/** Drizzle wraps the Native refusal as `Failed query: …`; read the whole cause chain. */
const errorChain = (e: unknown): string => {
  const parts: string[] = [];
  let cur: unknown = e;
  for (let i = 0; cur != null && i < 8; i++) {
    parts.push(cur instanceof Error ? cur.message : String(cur));
    cur =
      cur instanceof Error
        ? (cur as Error & { cause?: unknown }).cause
        : undefined;
  }
  return parts.join(" <- ");
};

let restoreSnapshotId = "";
let restoreSceneId = "";
let restoreSceneSnapshotBody = "";

const importedChapters = (prefix: string) => [
  {
    id: `${prefix}-chapter`,
    title: "Imported chapter",
    scenes: [{ id: `${prefix}-scene`, title: "Imported scene", body: "text" }],
  },
];

const importedSessions = (prefix: string) =>
  ["a", "b", "c"].map<ImportedChatSession>((id) => ({
    id: `${prefix}-${id}`,
    title: `Chat ${id}`,
    titleFromFrontmatter: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    messages: [
      { role: "user", content: `hello ${id}` },
      { role: "assistant", content: `reply ${id}` },
    ],
  }));

describe("PUB-G 34: renderer typed writers through the real router, gate and Native", () => {
  // The restricted specs' fixtures (a conversation and the baseline row) are
  // seeded here, before any spec and before `restrict()` closes the generic SQL
  // for good, so that each spec also passes when it runs alone (`-t`, a retry).
  beforeAll(async () => {
    const w = await workspace();
    expect(w.rig.gate.restricted).toBe(false);
    const { saveBaseline } = await renderer(
      "@/features/impact-review/baseline",
    );
    await seedChatSession(w, "cw4-closed");
    await saveBaseline(w.projectId, w.codexId, snapshotFixture);

    const [{ id: sceneId }] = await w.rows<{ id: string }>(
      "SELECT id FROM tree_nodes WHERE project_id = ? AND node_type = 'scene' AND archived_at IS NULL ORDER BY id LIMIT 1",
      [w.projectId],
    );
    restoreSceneId = sceneId;
    restoreSceneSnapshotBody = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "snapshot body" }],
        },
      ],
    });
    const { updateNode } = await renderer("@/features/tree/api");
    await updateNode(restoreSceneId, { content: restoreSceneSnapshotBody });
    const { createProjectSnapshot } = await renderer(
      "@/features/revision/projectSnapshotApi",
    );
    restoreSnapshotId = (
      await createProjectSnapshot({ name: "restricted-restore-target" })
    ).id;
    await updateNode(restoreSceneId, {
      content: JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: "changed after snapshot" }],
          },
        ],
      }),
    });
  });

  // The control runs unrestricted: the same renderer calls, so a restricted
  // failure below is the gate's and not the call shape's. `restrict()` is
  // one-way, so the control is the first spec of the file (declaration order);
  // the restricted specs do not depend on it.
  it("control (unrestricted): the same renderer calls succeed on the open generic SQL", async () => {
    const w = await workspace();
    expect(w.rig.gate.restricted).toBe(false);
    const chatApi = await renderer("@/features/chat/chatApi");
    const { saveBaseline, getBaseline } = await renderer(
      "@/features/impact-review/baseline",
    );
    const { markImpactBaselinePhasesRestricted } = await renderer(
      "@/features/codex/impactBaselineVisibility",
    );
    const { createProjectSnapshot, deleteProjectSnapshot } = await renderer(
      "@/features/revision/projectSnapshotApi",
    );
    const { importChatSessionsBatch, importChapters } = await renderer(
      "@/features/import/importApi",
    );

    // CW 4.
    await seedChatSession(w, "cw4-open");
    await chatApi.deleteMessage("cw4-open-m2");
    expect(await messageIds(w, "cw4-open")).toEqual([
      "cw4-open-m1",
      "cw4-open-m3",
      "cw4-open-m4",
    ]);

    // Baseline: the renderer's own `saveBaseline` writes the row (the
    // restricted tests' `beforeAll` seeds the same one) that the restricted
    // tests then update only through the typed writer.
    await saveBaseline(w.projectId, w.codexId, snapshotFixture);
    await markImpactBaselinePhasesRestricted(w.codexId);
    expect(await getBaseline(w.codexId)).toMatchObject({
      restrictedPhaseIds: ["p1", "p2"],
    });
    // Back to the fixture, so the restricted test starts from a known row.
    await saveBaseline(w.projectId, w.codexId, snapshotFixture);

    // Snapshot: create and delete.
    const created = await createProjectSnapshot({ name: "open" });
    expect(created.entryCount).toBeGreaterThan(0);
    await deleteProjectSnapshot(created.id);
    expect(
      await w.rows("SELECT id FROM project_snapshots WHERE id = ?", [
        created.id,
      ]),
    ).toEqual([]);

    // An import: the chapters (typed Native writers) and then the chat part.
    const destination = (
      await renderer("@/features/import/importDestination")
    ).captureImportDestination();
    expect(
      await importChapters(destination, importedChapters("imp-open")),
    ).toMatchObject({
      imported: 2,
      errors: [],
    });
    await expect(
      importChatSessionsBatch(destination, importedSessions("imp-open")),
    ).resolves.toEqual({ imported: 3, errors: [], notImported: 0 });
    expect(
      await w.rows<{ n: number }>(
        "SELECT count(*) AS n FROM chat_messages WHERE session_id LIKE 'imp-open-%'",
      ),
    ).toEqual([{ n: 6 }]);
  });

  it("取り込み中に作品を切り替えても、後続の会話は切替先に混ざらない", async () => {
    const { projectId, rows } = await workspace();
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    const api = await renderer("@/features/import/importApi");
    const other = "import-other";
    const { createProject } = await renderer("@/features/project/api");
    await createProject({ id: other, title: other });
    const otherRows = () =>
      rows(
        `SELECT
      (SELECT count(*) FROM codex_entries WHERE project_id=?) AS entries,
      (SELECT count(*) FROM codex_tags WHERE project_id=?) AS tags,
      (SELECT count(*) FROM codex_types WHERE project_id=?) AS types,
      (SELECT count(*) FROM codex_detail_definitions WHERE project_id=?) AS definitions,
      (SELECT count(*) FROM snippets WHERE project_id=?) AS snippets,
      (SELECT count(*) FROM tree_nodes WHERE project_id=?) AS nodes,
      (SELECT count(*) FROM chat_sessions WHERE project_id=?) AS chats`,
        Array(7).fill(other),
      );
    const before = await otherRows();
    const entry: ImportedCodexEntry = {
      id: "pin-entry",
      ncId: "c",
      type: "character",
      name: "Pin",
      aliases: [],
      summary: "summary",
      content: "{}",
      contextMode: "mentioned",
      tagsCache: JSON.stringify([{ name: "pin-tag" }]),
      fields: { "pin-detail": "value" },
    };
    const destination = (
      await renderer("@/features/import/importDestination")
    ).captureImportDestination();
    expect(await api.importCodexEntries(destination, [entry])).toEqual({
      imported: 1,
      errors: [],
    });
    expect(
      await api.importSnippets(destination, [
        { id: "pin-snippet", ncId: "s", title: "Pin", content: "text" },
      ]),
    ).toEqual({ imported: 1, errors: [] });
    expect(
      await api.importChapters(destination, importedChapters("pin")),
    ).toMatchObject({ imported: 2, errors: [] });
    try {
      const result = api.importChatSessionsBatch(
        destination,
        importedSessions("pin"),
        ({ done }) => {
          if (done === 1) publishCurrentProjectId(other);
        },
      );
      await expect(result).rejects.toMatchObject({
        name: "ImportDestinationChangedError",
      });
      expect(await otherRows()).toEqual(before);
      expect(
        await rows(
          `SELECT e.id FROM codex_entries e
        JOIN codex_entry_tags et ON et.entry_id=e.id JOIN codex_tags t ON t.id=et.tag_id
        JOIN codex_detail_values v ON v.entry_id=e.id JOIN codex_detail_definitions d ON d.id=v.definition_id
        WHERE e.project_id=? AND t.project_id=e.project_id AND d.project_id=e.project_id AND t.name='pin-tag' AND d.name='pin-detail'`,
          [projectId],
        ),
      ).toEqual([{ id: entry.id }]);
      expect(
        await rows(
          "SELECT id FROM snippets WHERE project_id=? AND id='pin-snippet'",
          [projectId],
        ),
      ).toEqual([{ id: "pin-snippet" }]);
      expect(
        await rows(
          "SELECT id FROM tree_nodes WHERE project_id=? AND id='pin-scene'",
          [projectId],
        ),
      ).toEqual([{ id: "pin-scene" }]);
      expect(
        await rows(
          "SELECT id, project_id FROM chat_sessions WHERE id LIKE 'pin-%'",
        ),
      ).toEqual([{ id: "pin-a", project_id: projectId }]);
      expect(
        await rows("SELECT id FROM chat_messages WHERE session_id='pin-a'"),
      ).toHaveLength(2);
    } finally {
      publishCurrentProjectId(projectId);
    }
  });

  it("記録を切った作品への取り込みの途中で、記録する作品へ切り替わっても、本文の写しを残さない", async () => {
    const { projectId, workspacePath, rows } = await workspace();
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    const { createProject } = await renderer("@/features/project/api");
    const { setProjectSetting } = await renderer("@/features/settings/api");
    const recording = vi.mocked(
      (await renderer("@/features/timelapse/recorder")).isRecorderEnabled,
    );
    const { importSnippets } = await renderer("@/features/import/importApi");
    const recorded = "recorded-other";
    await createProject({ id: recorded, title: recorded });
    await setProjectSetting(projectId, "timelapse.enabled", "false");
    const destination = (
      await renderer("@/features/import/importDestination")
    ).captureImportDestination();
    const copies = () =>
      rows(
        "SELECT project_id FROM state_snapshots WHERE entity_id LIKE 'rec-%'",
      );
    try {
      await expect(
        importSnippets(
          destination,
          ["rec-1", "rec-2"].map((id) => ({
            id,
            ncId: id,
            title: id,
            content: "text",
          })),
          ({ done }) => {
            if (done !== 1) return;
            publishCurrentProjectId(recorded);
            recording.mockReturnValue(true);
          },
        ),
      ).rejects.toMatchObject({ name: "ImportDestinationChangedError" });
      expect(await copies()).toEqual([]);

      // 記録する作品なら、次に開いた時に補われる。
      publishCurrentProjectId(projectId);
      const { ensureGenesisBaselines } = await renderer(
        "@/features/timelapse/timelapseAdmin",
      );
      await ensureGenesisBaselines(projectId, workspacePath);
      expect(await copies()).toEqual([{ project_id: projectId }]);
    } finally {
      recording.mockReturnValue(false);
      publishCurrentProjectId(projectId);
      await setProjectSetting(projectId, "timelapse.enabled", "true");
    }
  });

  it.each([
    ["作成の直後に作品を切り替えた", "switch"],
    ["続きの書込みと取り消しが断られた", "denied"],
  ])("%s時も、取り込んだ AI への渡し方の設定を保つ", async (_name, how) => {
    const { projectId, rig, rows } = await workspace();
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    const { importCodexEntries } = await renderer(
      "@/features/import/importApi",
    );
    const id = `mode-${how}`;
    const destination = (
      await renderer("@/features/import/importDestination")
    ).captureImportDestination();
    installRendererBridge(rig, async (cmd) => {
      if (how === "switch") {
        if (cmd === "codex_create") publishCurrentProjectId("mode-other");
      } else if (cmd === "codex_update" || cmd === "codex_delete") {
        throw new Error("denied");
      }
    });
    try {
      const result = importCodexEntries(destination, [
        {
          id,
          ncId: id,
          type: "character",
          name: id,
          aliases: [],
          summary: "summary",
          content: "{}",
          contextMode: "hidden",
          tagsCache: "[]",
        },
      ]);
      if (how === "switch")
        await expect(result).rejects.toMatchObject({
          name: "ImportDestinationChangedError",
        });
      else await expect(result).resolves.toMatchObject({ imported: 0 });
      expect(
        await rows(
          "SELECT project_id, context_mode FROM codex_entries WHERE id = ?",
          [id],
        ),
      ).toEqual([{ project_id: projectId, context_mode: "hidden" }]);
    } finally {
      publishCurrentProjectId(projectId);
      installRendererBridge(rig);
    }
  });

  it("取り込んだメモは、作成と AI への渡し方を 1 回で書き、書込みの途中で作品を切り替えても保つ", async () => {
    const { projectId, rig, rows } = await workspace();
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    const { importMemoNote } = await renderer("@/features/import/importApi");
    const destination = (
      await renderer("@/features/import/importDestination")
    ).captureImportDestination();
    const start = rig.sent.length;
    installRendererBridge(rig, async (cmd) => {
      if (cmd === "tree_node_create") publishCurrentProjectId("memo-other");
    });
    try {
      // 切り替わった事は誤りとして返るが、1 回の書込みは終わっている。
      await expect(
        importMemoNote(destination, "memo-mode", "本文"),
      ).rejects.toThrow("mutation authority is not current");
      expect(
        rig.sent
          .slice(start)
          .filter(({ cmd }) => cmd.startsWith("tree_node_"))
          .map(({ cmd, ok }) => [cmd, ok]),
      ).toEqual([["tree_node_create", true]]);
      const [note] = await rows(
        "SELECT id, project_id, node_type, context_mode FROM tree_nodes WHERE title = 'memo-mode'",
      );
      expect(note).toMatchObject({
        project_id: projectId,
        node_type: "note",
        context_mode: "suppress",
      });
      expect(
        await rows("SELECT op_kind FROM undo_journal WHERE entity_id = ?", [
          note.id,
        ]),
      ).toEqual([{ op_kind: "create" }]);
    } finally {
      publishCurrentProjectId(projectId);
      installRendererBridge(rig);
    }
  });

  it("別作品を表示した時の各書込みの受付を実際の保存先で確かめる", async () => {
    const { projectId, rows, rig } = await workspace();
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    const other = "writer-other";
    const { createProject, updateProject } = await renderer(
      "@/features/project/api",
    );
    await createProject({ id: other, title: other });
    const { createCodexTag } = await renderer("@/features/codex/tagApi");
    const { createCodexType } = await renderer("@/features/codex/typeApi");
    const { createDefinition, upsertValue } = await renderer(
      "@/features/codex/detailApi",
    );
    const { db } = await renderer("@/db/client");
    const { chatSessions } = await renderer("@/db/schema");
    const { createNode } = await renderer("@/features/tree/api");
    const { createCodexEntry } = await renderer("@/features/codex/api");
    const { createSnippet } = await renderer("@/features/snippets/api");
    const name = "writer-probe";
    const entry = { id: "probe-entry", projectId, name, type: "character" };
    await createCodexEntry(entry);
    publishCurrentProjectId(other);
    try {
      await createCodexTag({ id: "probe-tag", projectId, name });
      expect(
        await createCodexType({ projectId, slug: "probe_type", label: name }),
      ).toMatchObject({ projectId });
      expect(
        await createDefinition({
          id: "probe-def",
          projectId,
          typeSlug: entry.type,
          name,
        }),
      ).toMatchObject({ projectId });
      await upsertValue(entry.id, "probe-def", "value");
      await updateProject(projectId, { outline: name });
      await db
        .insert(chatSessions)
        .values({ id: "probe-chat", projectId, title: name });
      expect(
        await rows(
          `SELECT p.id FROM projects p
        JOIN codex_tags t ON t.project_id=p.id JOIN chat_sessions s ON s.project_id=p.id
        JOIN codex_entries e ON e.project_id=p.id JOIN codex_detail_values v ON v.entry_id=e.id
        WHERE p.outline=? AND t.id='probe-tag' AND s.id='probe-chat' AND v.definition_id='probe-def'`,
          [name],
        ),
      ).toEqual([{ id: projectId }]);
      const start = rig.sent.length;
      const data = { projectId, title: name, content: "{}" };
      await expect(
        createNode({
          ...data,
          id: "probe-scene",
          nodeType: "scene",
          sortOrder: "a0",
        }),
      ).rejects.toThrow(/mutation authority/);
      await expect(
        createCodexEntry({ ...entry, id: "probe-denied" }),
      ).rejects.toThrow(/mutation authority/);
      await expect(
        createSnippet({ ...data, id: "probe-snippet" }),
      ).rejects.toThrow(/mutation authority/);
      expect(
        rig.sent
          .slice(start)
          .filter(({ cmd }) =>
            ["tree_node_create", "codex_mutate", "snippet_create"].includes(
              cmd,
            ),
          ),
      ).toEqual([]);
    } finally {
      publishCurrentProjectId(projectId);
    }
  });

  it("CW 4 restricted: deleteMessage / deleteMessages reach chat_messages_delete", async () => {
    const w = await workspace();
    await restrict(w);
    const { deleteMessage, deleteMessages } = await renderer(
      "@/features/chat/chatApi",
    );
    const { setCurrentWorkspaceIdentity } = await renderer(
      "@/runtime/workspaceIdentity",
    );
    const sentBefore = w.rig.sent.length;

    // The generic statement is closed now, so the typed writer is the only way.
    expect(
      refusedBy(
        await w.rig.route("db_execute", {
          sql: "DELETE FROM chat_messages WHERE id = 'cw4-closed-m1'",
          params: [],
          method: "run",
        }),
      ),
    ).toContain(MARKER);

    await deleteMessage("cw4-closed-m2");
    expect(await messageIds(w, "cw4-closed")).toEqual([
      "cw4-closed-m1",
      "cw4-closed-m3",
      "cw4-closed-m4",
    ]);
    // A user row and the rows after it go in one call (edit and resend).
    await deleteMessages(["cw4-closed-m3", "cw4-closed-m4"]);
    expect(await messageIds(w, "cw4-closed")).toEqual(["cw4-closed-m1"]);
    // A row that is already gone writes nothing and is not an error.
    await deleteMessage("cw4-closed-gone");
    expect(await messageIds(w, "cw4-closed")).toEqual(["cw4-closed-m1"]);

    // Native re-checks the workspace binding the renderer sent: a stale
    // identity is refused with the typed prefix and nothing is deleted.
    setCurrentWorkspaceIdentity({
      path: `${w.workspacePath}-other`,
      openRevision: 2,
    });
    await expect(deleteMessage("cw4-closed-m1")).rejects.toThrow(
      /CHAT_WRITE_REFUSED/,
    );
    setCurrentWorkspaceIdentity({ path: w.workspacePath, openRevision: 1 });
    expect(await messageIds(w, "cw4-closed")).toEqual(["cw4-closed-m1"]);

    // Main re-validates the payload before Native sees it.
    const scope = {
      expectedWorkspacePath: w.workspacePath,
      projectId: w.projectId,
      sessionId: "cw4-closed",
    };
    for (const payload of [
      { ...scope, messageIds: ["cw4-closed-m1"], extra: 1 },
      { ...scope, messageIds: [] },
      { ...scope, messageIds: [""] },
    ]) {
      expect(
        refusedBy(await w.rig.route("chat_messages_delete", { payload })),
      ).toMatch(/invalid args/);
    }
    expect(await messageIds(w, "cw4-closed")).toEqual(["cw4-closed-m1"]);

    const sent = w.rig.sent.slice(sentBefore);
    // deleteMessage, deleteMessages, then the stale identity; the absent id
    // never reached Native.
    expect(
      sent.filter((s) => s.cmd === "chat_messages_delete").map((s) => s.ok),
    ).toEqual([true, true, false]);
    expect(sent.filter((s) => s.sql && /\bdelete\b/i.test(s.sql))).toEqual([]);
  });

  it("baseline CAS restricted: impact_review_baseline_update_visibility, including a lost CAS", async () => {
    const w = await workspace();
    await restrict(w);
    const { getBaseline } = await renderer("@/features/impact-review/baseline");
    const {
      markImpactBaselinePhasesRestricted,
      markImpactBaselinePhaseVisible,
      markImpactBaselinePhaseVisibleDeleted,
    } = await renderer("@/features/codex/impactBaselineVisibility");
    const entryId = w.codexId;
    const sentBefore = w.rig.sent.length;

    // `impact_review_baselines` is read-open: the generic UPDATE is refused.
    expect(
      refusedBy(
        await w.rig.route("db_execute", {
          sql: "UPDATE impact_review_baselines SET content_hash = 'x' WHERE entry_id = ?",
          params: [entryId],
          method: "run",
        }),
      ),
    ).toContain(MARKER);
    expect(await getBaseline(entryId)).toMatchObject({
      restrictedPhaseIds: [],
    });

    await markImpactBaselinePhasesRestricted(entryId);
    expect(await getBaseline(entryId)).toMatchObject({
      restrictedPhaseIds: ["p1", "p2"],
      visibleDeletedPhaseIds: [],
      name: "N",
    });
    await markImpactBaselinePhaseVisible(entryId, "p1");
    expect(await getBaseline(entryId)).toMatchObject({
      restrictedPhaseIds: ["p2"],
    });
    await markImpactBaselinePhaseVisibleDeleted(entryId, "p1", false);
    expect(await getBaseline(entryId)).toMatchObject({
      restrictedPhaseIds: ["p2"],
      visibleDeletedPhaseIds: ["p1"],
    });

    // A competing writer commits between the renderer's read and its write.
    // Native answers `updated: false` to the stale hash, the renderer re-reads
    // and retries, and neither update is lost.
    let competed = 0;
    installRendererBridge(w.rig, async (cmd) => {
      if (cmd !== "impact_review_baseline_update_visibility" || competed)
        return;
      competed++;
      const current = await baselineRow(w);
      const next = JSON.parse(current.snapshot_json) as typeof snapshotFixture;
      next.restrictedPhaseIds = [...next.restrictedPhaseIds, "p1"].sort();
      const nextJson = JSON.stringify(next);
      expect(
        ok(
          await w.rig.route("impact_review_baseline_update_visibility", {
            payload: {
              projectId: current.project_id,
              entryId,
              expectedContentHash: current.content_hash,
              snapshotJson: nextJson,
              contentHash: stableHash(nextJson),
            },
          }),
        ),
      ).toEqual({ updated: true });
    });
    await markImpactBaselinePhaseVisible(entryId, "p2");
    expect(competed).toBe(1);
    expect(await getBaseline(entryId)).toMatchObject({
      restrictedPhaseIds: ["p1"],
      visibleDeletedPhaseIds: ["p1"],
    });
    // The lost CAS is `updated: false` in an ok envelope; the retry then wins.
    // The bridge's `sent` log only has the renderer's own calls (the competitor
    // used `route` directly), so the renderer made two attempts.
    expect(
      w.rig.sent
        .slice(sentBefore)
        .filter((s) => s.cmd === "impact_review_baseline_update_visibility"),
    ).toHaveLength(2 + 1 + 1 + 1);

    // Native refuses a write that is not visibility-only, a hash that is not
    // the FNV-1a of the JSON, and Main refuses an extra key; the row stays.
    const stored = await baselineRow(w);
    const tampered = JSON.stringify({
      ...JSON.parse(stored.snapshot_json),
      name: "changed",
    });
    const cas = (payload: Record<string, unknown>) =>
      w.rig.route("impact_review_baseline_update_visibility", {
        payload: {
          projectId: stored.project_id,
          entryId,
          expectedContentHash: stored.content_hash,
          ...payload,
        },
      });
    expect(
      refusedBy(
        await cas({
          snapshotJson: tampered,
          contentHash: stableHash(tampered),
        }),
      ),
    ).toMatch(/IMPACT_BASELINE_WRITE_REFUSED:not-visibility-only/);
    expect(
      refusedBy(
        await cas({
          snapshotJson: stored.snapshot_json,
          contentHash: "00000000",
        }),
      ),
    ).toMatch(/IMPACT_BASELINE_WRITE_REFUSED:hash-mismatch/);
    expect(
      refusedBy(
        await cas({
          snapshotJson: stored.snapshot_json,
          contentHash: stored.content_hash,
          extra: true,
        }),
      ),
    ).toMatch(/invalid args/);
    expect(await baselineRow(w)).toEqual(stored);
    expect(
      w.rig.sent.filter((s) => s.sql && s.error?.includes(MARKER)),
    ).toEqual([]);
  });

  it("snapshot restricted: createProjectSnapshot and deleteProjectSnapshot reach the typed writers", async () => {
    const w = await workspace();
    await restrict(w);
    const {
      createProjectSnapshot,
      deleteProjectSnapshot,
      listProjectSnapshots,
    } = await renderer("@/features/revision/projectSnapshotApi");
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    const sentBefore = w.rig.sent.length;
    const versions = async () =>
      Number(
        (
          await w.rows<{ n: number }>(
            "SELECT count(*) AS n FROM content_versions",
          )
        )[0].n,
      );

    // The snapshot tables are read-open: no generic DELETE.
    expect(
      refusedBy(
        await w.rig.route("db_execute", {
          sql: "DELETE FROM project_snapshots",
          params: [],
          method: "run",
        }),
      ),
    ).toContain(MARKER);

    const created = await createProjectSnapshot({
      name: "restricted",
      description: "d",
    });
    expect(created.entryCount).toBeGreaterThan(0);
    expect(await count(w, "project_snapshots", "id", created.id)).toBe(1);
    expect(
      await count(w, "project_snapshot_entries", "snapshot_id", created.id),
    ).toBeGreaterThan(0);
    expect(
      await count(w, "project_snapshot_aux", "snapshot_id", created.id),
    ).toBeGreaterThan(0);
    const listed = await listProjectSnapshots();
    expect(
      listed.find((s: { id: string }) => s.id === created.id),
    ).toMatchObject({ name: "restricted", isStructural: true });

    // An id that is not the current project's deletes nothing.
    publishCurrentProjectId("another-project");
    await deleteProjectSnapshot(created.id);
    publishCurrentProjectId(w.projectId);
    expect(await count(w, "project_snapshots", "id", created.id)).toBe(1);

    const versionsBefore = await versions();
    await deleteProjectSnapshot(created.id);
    expect(await count(w, "project_snapshots", "id", created.id)).toBe(0);
    expect(
      await count(w, "project_snapshot_entries", "snapshot_id", created.id),
    ).toBe(0);
    expect(
      await count(w, "project_snapshot_aux", "snapshot_id", created.id),
    ).toBe(0);
    expect(
      await count(w, "project_snapshot_tree_nodes", "snapshot_id", created.id),
    ).toBe(0);
    // The snapshot's bodies are content_versions rows; deleting it keeps them.
    expect(await versions()).toBe(versionsBefore);

    // Main re-validates the create payload (exact keys) before Native.
    expect(
      refusedBy(
        await w.rig.route("project_snapshot_create", {
          payload: { projectId: w.projectId, snapshotId: "s", extra: 1 },
        }),
      ),
    ).toMatch(/invalid args/);

    const sent = w.rig.sent.slice(sentBefore);
    const typed = sent.filter((s) =>
      ["project_snapshot_create", "project_snapshot_delete"].includes(s.cmd),
    );
    expect(typed.map((s) => s.cmd)).toEqual([
      "project_snapshot_create",
      "project_snapshot_delete",
      "project_snapshot_delete",
    ]);
    // The renderer sent no generic DML of its own: every write was typed.
    expect(
      sent.filter((s) => s.sql && /\b(insert|update|delete)\b/i.test(s.sql)),
    ).toEqual([]);
  });

  it("chat import restricted: the conversation part is counted, not taken in and not dropped silently", async () => {
    const w = await workspace();
    await restrict(w);
    const { importChatSessionsBatch, importChapters } = await renderer(
      "@/features/import/importApi",
    );
    const { chatImportNotice } = await renderer(
      "@/features/import/chatImportNotice",
    );
    const progress: Array<Record<string, unknown>> = [];

    // The flow's order: the other items first (they are not refused), then the
    // conversations.
    const destination = (
      await renderer("@/features/import/importDestination")
    ).captureImportDestination();
    expect(
      await importChapters(destination, importedChapters("imp-closed")),
    ).toMatchObject({
      imported: 2,
      errors: [],
    });
    expect(
      await w.rows("SELECT id FROM tree_nodes WHERE id = 'imp-closed-scene'"),
    ).toHaveLength(1);
    const sentBeforeChat = w.rig.sent.length;
    const result = await importChatSessionsBatch(
      destination,
      importedSessions("imp-closed"),
      (p: Record<string, unknown>) => progress.push(p),
    );
    expect(result).toEqual({ imported: 0, errors: [], notImported: 3 });
    expect(
      await w.rows("SELECT id FROM chat_sessions WHERE id LIKE 'imp-closed-%'"),
    ).toEqual([]);
    expect(
      await w.rows(
        "SELECT id FROM chat_messages WHERE session_id LIKE 'imp-closed-%'",
      ),
    ).toEqual([]);
    expect(progress.at(-1)).toEqual({ total: 3, done: 3, currentName: "" });
    // One refused INSERT with the real marker, then nothing more is tried.
    const inserts = w.rig.sent
      .slice(sentBeforeChat)
      .filter((s) => s.sql && /\binsert\b/i.test(s.sql));
    expect(inserts).toHaveLength(1);
    expect(inserts[0].ok).toBe(false);
    expect(inserts[0].error).toContain(MARKER);
    // The notice that the flow shows is not empty.
    expect(await chatImportNotice(3)).toEqual(expect.any(String));
    expect((await chatImportNotice(3)).length).toBeGreaterThan(0);
  });

  it("snapshot restore restricted: applies through the aggregate writer and creates a safety snapshot", async () => {
    const w = await workspace();
    await restrict(w);
    const { restoreProjectSnapshot } = await renderer(
      "@/features/revision/projectSnapshotApi",
    );
    const snapshotsBefore = await count(
      w,
      "project_snapshots",
      "project_id",
      w.projectId,
    );
    expect(
      (
        await w.rows<{ content: string }>(
          "SELECT content FROM tree_nodes WHERE id = ?",
          [restoreSceneId],
        )
      )[0].content,
    ).not.toBe(restoreSceneSnapshotBody);
    const sentBefore = w.rig.sent.length;

    const result = await restoreProjectSnapshot(
      restoreSnapshotId,
      "restricted-restore-target",
    );

    expect(result.format).toBe("structural");
    expect(result.restoredCount).toBeGreaterThan(0);
    expect(result.noOp).toBe(false);
    expect(
      (
        await w.rows<{ content: string }>(
          "SELECT content FROM tree_nodes WHERE id = ?",
          [restoreSceneId],
        )
      )[0].content,
    ).toBe(restoreSceneSnapshotBody);
    expect(await count(w, "project_snapshots", "project_id", w.projectId)).toBe(
      snapshotsBefore + 1,
    );
    expect(
      await count(w, "project_snapshots", "id", result.safetySnapshotId),
    ).toBe(1);
    expect(
      (
        await w.rows<{ name: string }>(
          "SELECT name FROM project_snapshots WHERE id = ?",
          [result.safetySnapshotId],
        )
      )[0].name,
    ).toContain("Before restore to 'restricted-restore-target'");

    const sent = w.rig.sent.slice(sentBefore);
    for (const cmd of [
      "project_snapshot_restore_context",
      "project_snapshot_apply_restore",
      "project_snapshot_create",
    ]) {
      expect(sent.some((s) => s.cmd === cmd && s.ok)).toBe(true);
    }
    expect(
      sent
        .filter((s) =>
          [
            "project_snapshot_restore_context",
            "project_snapshot_apply_restore",
            "project_snapshot_create",
          ].includes(s.cmd),
        )
        .some((s) => !s.ok),
    ).toBe(false);
    expect(
      sent.filter((s) => s.sql && /\b(insert|update|delete)\b/i.test(s.sql)),
    ).toEqual([]);
  });

  it("entity_tags_set: 画面には関連を変えた書込みの版だけを返す", async () => {
    const w = await workspace();
    await restrict(w);
    const { createCodexTag, setEntryTags } = await renderer(
      "@/features/codex/tagApi",
    );
    const tag = await createCodexTag({
      id: "ui-tag",
      projectId: w.projectId,
      name: "UI",
    });
    const version = async () =>
      (
        await w.rows<{ version: number }>(
          "SELECT version FROM codex_entries WHERE id = ?",
          [w.codexId],
        )
      )[0].version;
    const before = await version();
    expect(await setEntryTags(w.codexId, [tag.id])).toBe(before + 1);
    expect(await setEntryTags(w.codexId, [tag.id])).toBeUndefined();
    expect(await version()).toBe(before + 1);
    expect(await setEntryTags(w.codexId, [])).toBe(before + 2);
    expect(await version()).toBe(before + 2);
  });

  // The Codex import sets each imported entry's tags with `entity_tags_set` in
  // the import session (import-apply), with or without tags. Main used to treat
  // the tag writer as human-only and blanked the route, so every imported
  // entry was refused and rolled back ("invalid args `authorityRoute` …
  // expected a non-empty string") in Electron; the browser mock does not
  // derive the route, so its tests passed.
  it("Codex import restricted: entity_tags_set takes the import-apply route, with and without tags", async () => {
    const w = await workspace();
    await restrict(w);
    const { importCodexEntries } = await renderer(
      "@/features/import/importApi",
    );
    const rowCount = async (sql: string, id: string) =>
      Number((await w.rows<{ n: number }>(sql, [id]))[0].n);
    const sentBefore = w.rig.sent.length;
    const entry = (id: string, tagsCache: string): ImportedCodexEntry => ({
      id,
      ncId: `nc-${id}`,
      type: "character",
      name: `Imported ${id}`,
      aliases: [],
      summary: "imported codex body",
      content: "{}",
      contextMode: "mentioned",
      tagsCache,
    });
    expect(
      await importCodexEntries(
        (
          await renderer("@/features/import/importDestination")
        ).captureImportDestination(),
        [
          entry("imp-codex-untagged", "[]"),
          entry(
            "imp-codex-tagged",
            JSON.stringify([{ name: "imported-tag", color: null }]),
          ),
        ],
      ),
    ).toEqual({ imported: 2, errors: [] });

    for (const id of ["imp-codex-untagged", "imp-codex-tagged"]) {
      expect(
        await rowCount(
          "SELECT count(*) AS n FROM codex_entries WHERE id = ?",
          id,
        ),
      ).toBe(1);
    }
    expect(
      await rowCount(
        "SELECT count(*) AS n FROM codex_entry_tags WHERE entry_id = ?",
        "imp-codex-untagged",
      ),
    ).toBe(0);
    expect(
      await rowCount(
        `SELECT count(*) AS n FROM codex_entry_tags et
           JOIN codex_tags t ON t.id = et.tag_id
          WHERE et.entry_id = ? AND t.name = 'imported-tag'`,
        "imp-codex-tagged",
      ),
    ).toBe(1);
    const sent = w.rig.sent.slice(sentBefore);
    expect(
      sent.filter((s) => s.cmd === "entity_tags_set").map((s) => s.ok),
    ).toEqual([true, true]);
    expect(
      sent.filter((s) => s.sql && /\b(insert|update|delete)\b/i.test(s.sql)),
    ).toEqual([]);
  });

  // The Codex entrance is pinned by the "Codex import restricted" spec above.
  it("restricted importTree, memo and snippet use typed writers", async () => {
    const w = await workspace();
    await restrict(w);
    const destination = (
      await renderer("@/features/import/importDestination")
    ).captureImportDestination();
    const { importMemoNote, importSnippets, importTree } = await renderer(
      "@/features/import/importApi",
    );
    const treeNodesBefore = await count(
      w,
      "tree_nodes",
      "project_id",
      w.projectId,
    );
    const snippetsBefore = await count(
      w,
      "snippets",
      "project_id",
      w.projectId,
    );
    const sentBefore = w.rig.sent.length;

    expect(
      await importTree(destination, [
        {
          kind: "folder",
          id: "imp-restricted-folder",
          title: "Imported folder",
          children: [
            {
              kind: "scene",
              id: "imp-restricted-scene",
              title: "Imported scene",
              body: "restricted scene body",
            },
          ],
        },
      ]),
    ).toEqual({
      imported: 2,
      errors: [],
      sceneIds: ["imp-restricted-scene"],
    });
    await importMemoNote(
      destination,
      "imp-restricted-memo",
      "restricted memo body",
    );
    expect(
      await importSnippets(destination, [
        {
          id: "imp-restricted-snippet",
          ncId: "nc-imp-restricted-snippet",
          title: "Imported snippet",
          content: "restricted snippet body",
        },
      ]),
    ).toEqual({ imported: 1, errors: [] });

    expect(await count(w, "tree_nodes", "project_id", w.projectId)).toBe(
      treeNodesBefore + 3,
    );
    expect(await count(w, "snippets", "project_id", w.projectId)).toBe(
      snippetsBefore + 1,
    );
    expect(
      await w.rows(
        "SELECT id FROM tree_nodes WHERE id IN ('imp-restricted-folder', 'imp-restricted-scene')",
      ),
    ).toHaveLength(2);
    expect(
      await w.rows(
        "SELECT context_mode FROM tree_nodes WHERE node_type = 'note' AND title = 'imp-restricted-memo'",
      ),
    ).toEqual([{ context_mode: "suppress" }]);
    expect(
      await w.rows(
        "SELECT id FROM snippets WHERE id = 'imp-restricted-snippet'",
      ),
    ).toHaveLength(1);

    const sent = w.rig.sent.slice(sentBefore);
    const writers = ["tree_node_create", "snippet_create"];
    for (const cmd of writers) {
      expect(sent.some((s) => s.cmd === cmd && s.ok)).toBe(true);
    }
    expect(sent.filter((s) => writers.includes(s.cmd) && !s.ok)).toEqual([]);
    expect(
      sent.filter((s) => s.sql && /\b(insert|update|delete)\b/i.test(s.sql)),
    ).toEqual([]);
  });

  it("saveBaseline restricted: generic INSERT upsert and hash UPDATE are denied without changing the row", async () => {
    const w = await workspace();
    await restrict(w);
    const { saveBaseline } = await renderer(
      "@/features/impact-review/baseline",
    );
    const before = await baselineRow(w);
    // The full-scope restore above runs first; the row must still be there,
    // or "the row did not change" below would hold vacuously.
    expect(before).toMatchObject({
      project_id: w.projectId,
      content_hash: expect.any(String),
    });
    const sentBefore = w.rig.sent.length;

    await expect(
      saveBaseline(w.projectId, w.codexId, {
        ...snapshotFixture,
        name: "blocked upsert",
      }).catch((e: unknown) => {
        throw new Error(errorChain(e));
      }),
    ).rejects.toThrow(MARKER);
    expect(await baselineRow(w)).toEqual(before);

    await expect(
      saveBaseline(
        w.projectId,
        w.codexId,
        { ...snapshotFixture, name: "blocked update" },
        before.content_hash,
      ).catch((e: unknown) => {
        throw new Error(errorChain(e));
      }),
    ).rejects.toThrow(MARKER);
    expect(await baselineRow(w)).toEqual(before);

    const writes = w.rig.sent
      .slice(sentBefore)
      .filter((s) => s.sql && /\b(insert|update|delete)\b/i.test(s.sql));
    expect(writes).toHaveLength(2);
    expect(writes.every((s) => !s.ok && s.error?.includes(MARKER))).toBe(true);
  });
});
