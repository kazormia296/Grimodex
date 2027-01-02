// DR-UND-1 (docs/plans/tree-undo-restore-decisions.md): the Undo of a delete puts
// the database row back, through the renderer's own API functions, the real
// router (argument validation, authority binding), and the real Native addon.
//
//   (1) a scene and a note: create, edit, delete (a real Undo Journal), then the
//       Undo's `tree_node_create` with `restoreState` -> the row equals the row
//       before the delete (version, updated_at and char_count are not restored)
//   (2) the response carries the new OCC token and the resolved references
//   (3) Main refuses `restoreState` for any origin but undo and an unknown key;
//       a Codex entry that vanished becomes NULL
//   (4) a folder with a child scene, a nested folder, its scene and a note
//       (DR-UND-2): one delete, then each node's `tree_node_create` (parents
//       first, all under the one Undo Journal) -> every row equals the row
//       before the delete; a Redo then a second Undo brings back the recorded
//       nodes only; a node the delete did not record is refused by Native
//   (5) the reading-order input the AI reads (`readReadInputs`) is what it was
//       before the delete (the store/DB divergence of DR-MP4-8 is closed)
//
// The real addon is needed (`pnpm napi:build`), so only
// `vitest.electron-native.config.ts` runs it:
//   pnpm exec vitest --config vitest.electron-native.config.ts --run electron/main/treeUndoRestore.pipeline.spec.ts
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { publishCurrentProjectId } from "../../src/application/project/currentProjectAuthority.js";
import type {
  TrashItemData,
  TrashItemInput,
  TrashStickyPayload,
} from "../../src/features/trash-bin/types.js";
import type { setCurrentWorkspaceIdentity } from "../../src/runtime/workspaceIdentity.js";
import type {
  DeletedCodexPhase,
  Envelope,
  NapiBackendLike,
} from "../shared/ipcContract.js";
import type { MainIssuedCallerIdentity } from "./profileEgress.js";
import { createCoreReadDb } from "../shared/readDomain/core/readDb.js";
import { readReadInputs } from "../shared/readDomain/core/readInputsReader.js";
import { createMainCodexVisibilityPorts } from "../shared/readDomain/core/codexMainContext.js";
import { resolveCodexAiVisibility } from "../shared/readDomain/core/codexVisibility.js";
import { createMainReadDb } from "./mastraRead/db.js";
import { openSqliteInChildProcess } from "./sqliteChildProcess.testSupport.js";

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
// Renderer side effects outside the writers under test (a workspace without a
// writing timelapse).
vi.mock("@/features/timelapse/recorder", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getRecorderSessionId: vi.fn(() => "t-session"),
  isRecorderEnabled: vi.fn(() => false),
  recordChangeEvent: vi.fn(),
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
  backend: NapiBackendLike;
  /**
   * Issues Main's caller identity for the sender. It must be called after
   * `open_workspace`: the identity names the open workspace, and opening one
   * invalidates every identity issued before (`profileEgress.ts`), after which
   * Native's `db_execute` refuses it. `mastraReadParity.pipeline.spec.ts` issues
   * it the same way, after opening.
   */
  issueIdentity: () => MainIssuedCallerIdentity;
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
  return {
    backend,
    issueIdentity: () => gate.issueCallerIdentity(7),
    route: (cmd, args) => handler(event, cmd, args ?? {}),
  };
}

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(`expected ok, got: ${envelope.error}`);
  return envelope.value as T;
}

/**
 * A renderer module, loaded through the `@` alias of
 * `vitest.electron-native.config.ts`. The specifier is not a literal so that
 * `tsc -p electron/tsconfig.json` (Node types, no DOM, no alias) does not
 * type-check the renderer tree; the renderer's own `tsc` does.
 */
type StickyDocumentKey =
  | { kind: "tree"; id: string; storage: "database" | "file" }
  | { kind: "codex"; id: string; phaseId: string | null }
  | { kind: "snippet"; id: string };

interface CodexEntryFixture {
  id: string;
  projectId: string;
  type: string;
  name: string;
  summary: string;
  content: string;
  contextMode: string;
  childrenBudget: string;
}

interface SnippetFixture {
  id: string;
  projectId: string;
  title: string;
  content: string;
}

type StickyRow = { id: string; version: number; colorSlot: number };

interface StickyCapture {
  projectId: string;
  tempId: string;
  stickies: readonly TrashStickyPayload[];
}

interface TrashStoreState {
  resetForProject(projectId: string): void;
  items: ReadonlyMap<string, TrashItemData>;
}

const treeTextFields = [
  ["title", "updateNodeTitle"],
  ["synopsis", "updateSynopsis"],
  ["intent", "updateIntent"],
] as const;
type TreeTextUpdate = (typeof treeTextFields)[number][1];
type BodyKey = { kind: "tree"; id: string; storage: "database" };

interface EntryStore {
  getState(): {
    loadEntries(): Promise<void>;
    remove(id: string): Promise<void>;
  };
}

interface RendererModules {
  sonner: {
    toast: {
      warning(message: string): string | number;
      success(message: string): string | number;
    };
  };
  "@/features/codex/codexStore": { useCodexStore: EntryStore };
  "@/features/snippets/snippetStore": { useSnippetStore: EntryStore };
  "@/features/external-mount/mountManager": {
    removeExternalMount(rootId: string): Promise<void>;
  };
  "@/features/external-mount/externalRootStore": {
    useExternalRootStore: {
      setState(state: {
        roots: Array<{ id: string; path: string; label: string }>;
        missingRoots: Array<{ id: string; path: string; label: string }>;
      }): void;
    };
  };
  "@/runtime/workspaceIdentity": {
    setCurrentWorkspaceIdentity: typeof setCurrentWorkspaceIdentity;
  };
  "@/application/project/currentProjectAuthority": {
    publishCurrentProjectId: typeof publishCurrentProjectId;
  };
  "@/application/project/ProjectLifecycleRegistry": {
    createProjectLifecycleRegistry(participants: readonly never[]): unknown;
  };
  "@/application/project/projectLifecycle": {
    registerProjectLifecycle(
      registry: unknown,
      resets: Record<
        | "resetChatForProject"
        | "resetPhaseStateForProject"
        | "resetUnplacedBeatsForProject",
        () => void
      >,
    ): void;
  };
  "@/application/project/projectRuntime": {
    registerProjectRuntime(port: { applyMetadata: () => void }): void;
  };
  "@/features/project/projectStore": {
    useProjectStore: {
      getState(): {
        createNewProject(input: { title: string }): Promise<unknown>;
      };
    };
  };
  "@/features/tree/api": TreeApiShape;
  "@/features/settings/api": {
    setProjectSetting(
      projectId: string,
      key: string,
      value: string,
    ): Promise<void>;
    getProjectSetting(projectId: string, key: string): Promise<string | null>;
  };
  "@/features/tree/deleteConfirmGate": {
    registerDeleteConfirmGate: (
      gate: (request: {
        ids: readonly string[];
        projectId: string;
      }) => Promise<boolean>,
    ) => void;
  };
  "@/features/tree/treeStore": {
    useTreeStore: {
      getState(): Record<
        TreeTextUpdate,
        (
          id: string,
          text: string,
          options?: { expected: string | null },
        ) => Promise<boolean | void>
      > & {
        reloadTreeOrThrow(projectId: string): Promise<void>;
        deleteNode(id: string): Promise<boolean>;
        deleteNodes(ids: string[]): Promise<boolean>;
        moveNode(
          id: string,
          newParentId: string | null,
          afterId?: string | null,
        ): Promise<void>;
      };
    };
  };
  "@/store/globalHistoryStore": {
    useGlobalHistoryStore: {
      getState(): {
        clear(): void;
        past: unknown[];
        future: unknown[];
        undo(): Promise<void>;
        redo(): Promise<void>;
      };
    };
    setHistoryDropHandler(handler: ((step: unknown) => void) | null): void;
  };
  "@/features/concurrency/notifyHistoryDropped": {
    notifyHistoryDropped(step: unknown): void;
  };
  "@/features/concurrency/externalWriteFeed": unknown;
  "@/features/concurrency/externalWriteStore": {
    useExternalWriteStore: {
      getState(): {
        clear(): void;
        conflicts: unknown[];
        reloadNonce: Record<string, number>;
      };
    };
    externalDocumentStateKey(key: BodyKey): string;
  };
  "@/features/editor/pendingSynopsisSaves": {
    schedulePendingSynopsisSave(options: {
      key: string;
      owner: symbol;
      value: string;
      persist: (
        value: string,
        options?: { expected: string | null },
      ) => Promise<void>;
      isOpen?: () => boolean;
      base?: string | null;
      shown?: string;
    }): void;
    unsavedSynopsisOf(key: string, current: string | null): string | undefined;
    flushPendingSynopsisSavesForNode(nodeId: string): Promise<void>;
    hasPendingSynopsisSaveForNode(nodeId: string): boolean;
    flushPendingSynopsisSaves(): Promise<void>;
    _resetPendingSynopsisSavesForTests(): void;
  };
  "@/lib/quiescenceProviders": {
    collectQuiescenceProviderRecovery(): unknown[];
  };
  "@/features/editor/editorSessionStore": {
    useEditorSessionStore: {
      getState(): { setDocumentDirty(key: BodyKey, dirty: boolean): void };
    };
  };
  "@/features/editor/stickies/editorStickyApi": {
    listEditorStickies(
      projectId: string,
      key: StickyDocumentKey,
    ): Promise<TrashStickyPayload[]>;
    createEditorSticky(
      input: TrashStickyPayload & {
        projectId: string;
        documentKey: StickyDocumentKey;
      },
    ): Promise<TrashStickyPayload>;
  };
  "@/features/editor/stickies/editorStickyStore": {
    loadEditorStickies(
      projectId: string,
      key: StickyDocumentKey,
    ): Promise<void>;
    useEditorStickyStore: {
      getState(): {
        getForDocument(projectId: string, key: StickyDocumentKey): StickyRow[];
        update(
          id: string,
          projectId: string,
          key: StickyDocumentKey,
          patch: { colorSlot: number },
        ): Promise<StickyRow>;
        remove(
          id: string,
          projectId: string,
          key: StickyDocumentKey,
          version: number,
        ): Promise<StickyRow>;
      };
    };
  };
  "@/features/editor/stickies/ownerStickyMemory": {
    createOwnerStickyMemory(projectId: string): {
      capture(
        ownerId: string,
        keys: StickyDocumentKey[] | Promise<StickyDocumentKey[]>,
      ): Promise<void>;
      captured(ownerId: string): readonly TrashStickyPayload[];
    };
    treeStickyKeys(nodeId: string): StickyDocumentKey[];
    snippetStickyKeys(snippetId: string): StickyDocumentKey[];
  };
  "@/features/trash-bin/captureHooks": {
    captureSceneDeletion(
      input: StickyCapture & {
        node: {
          id: string;
          projectId: string;
          title: string;
          parentId: string | null;
          nodeType: string;
          synopsis: string | null;
          status: string | null;
          sortOrder: string;
          storyTimeOrder: string | null;
          storyTimeLabel: string | null;
          povCharacterId: string | null;
          locationId: string | null;
          charCount: number;
        };
        content: string;
        folderHintName: string | null;
      },
    ): void;
    captureCodexDeletion(
      input: StickyCapture & {
        entry: CodexEntryFixture;
        categoryLabel: string | null;
        iconName: string | null;
        /** 削除の前に読んだフェーズ（読めなかった時は "unreadable"）。 */
        phases?: unknown;
      },
    ): void;
    captureSnippetDeletion(
      input: StickyCapture & { snippet: SnippetFixture },
    ): void;
  };
  "@/features/trash-bin/trashBinStore": {
    useTrashBinStore: { getState(): TrashStoreState };
    flushPendingTrashItemsStrict(): Promise<void>;
  };
  "@/features/trash-bin/pickupHandlers": {
    pickupAndDispatch(
      item: TrashItemData,
      target: { kind: "scenes-panel" | "codex-panel" },
      point: { x: number; y: number },
    ): Promise<
      | { ok: true; newId: string; brokenLinks: string[] }
      | { ok: false; reason: string }
    >;
  };
  "@/features/trash-bin/api": {
    listTrashItems(projectId: string): Promise<TrashItemData[]>;
    restoreStructuralTrashItem(
      item: TrashItemData,
    ): Promise<{ newId: string; brokenLinks: string[] }>;
    createTrashItem(
      input: TrashItemInput,
      options: {
        id: string;
        charCount: number;
        isInteresting: boolean;
        deletedAt: string;
      },
    ): Promise<unknown>;
  };
  "@/features/codex/api": {
    createCodexEntry(entry: CodexEntryFixture): Promise<unknown>;
    updateCodexEntry(
      projectId: string,
      id: string,
      data: { name: string },
    ): Promise<unknown>;
    deleteCodexEntry(
      projectId: string,
      id: string,
    ): Promise<
      { deletedPhases?: DeletedCodexPhase[] | "unreadable" } | undefined
    >;
  };
  "@/features/foreshadow/foreshadowStore": {
    useForeshadowStore: {
      getState(): {
        load(projectId: string): Promise<void>;
        create(data: {
          projectId: string;
          title: string;
        }): Promise<{ id: string }>;
        update(
          id: string,
          patch: { title: string },
          projectId: string,
        ): Promise<void>;
      };
    };
  };
  "@/features/chronicle/api": {
    updateEvent(
      projectId: string,
      id: string,
      patch: { title: string },
    ): Promise<unknown>;
  };
  "@/features/trash-bin/restoreLinks": {
    registerRestoredLinkListsReloader(next: unknown): void;
  };
  "@/application/composition/restoredLinkListsComposition": {
    reloadRestoredLinkLists: unknown;
  };
  "@/features/codex/codexStickyKeys": {
    codexStickyKeys(entryId: string): Promise<StickyDocumentKey[]>;
  };
  "@/features/codex/phaseApi": {
    createPhase(data: {
      id: string;
      entryId: string;
      anchorNodeId?: string | null;
      label: string;
      summaryOverride?: string | null;
      contentOverride?: string | null;
      contextModeOverride?: string | null;
    }): Promise<{ id: string; version: number }>;
    upsertDetailOverride(
      phaseId: string,
      definitionId: string,
      value: string | null,
    ): Promise<unknown>;
    updatePhase(
      id: string,
      data: { label?: string; contextModeOverride?: string | null },
      opts: { baseVersion: number },
    ): Promise<{ id: string; version: number } | undefined>;
    deletePhase(id: string): Promise<boolean>;
  };
  "@/features/codex/detailApi": {
    createDefinition(data: {
      id: string;
      projectId: string;
      typeSlug: string;
      name: string;
    }): Promise<unknown>;
  };
  "@/features/trash-bin/codexPhaseSnapshot": {
    readCodexPhasesForTrash(entryId: string): Promise<unknown>;
  };
  "@/features/snippets/api": {
    createSnippet(snippet: SnippetFixture): Promise<unknown>;
    incrementSnippetUsageCount(projectId: string, id: string): Promise<void>;
    updateSnippet(
      projectId: string,
      id: string,
      data: { title: string },
    ): Promise<unknown>;
    deleteSnippet(projectId: string, id: string): Promise<void>;
  };
  "@/features/settings/settingsStore": {
    useSettingsStore: {
      getState(): { loadAll(projectId: string): Promise<void> };
    };
  };
  "@/features/trash-bin/retention": {
    scheduledTrashPrune(): Promise<void>;
  };
  "@/application/project/defaultProjectLifecycle": {
    projectLifecycleParticipants: Array<{
      id: string;
      hydrateOptional?: (context: {
        projectId: string;
        workspaceOpenRevision: number;
      }) => Promise<void>;
    }>;
  };
  "@/application/lifecycle/quiescenceLease": {
    acquireQuiescenceLease(reason: "project-load"): {
      openTargetReadPhase(): void;
      release(): void;
    };
  };
}
function renderer<K extends keyof RendererModules>(
  specifier: K,
): Promise<RendererModules[K]> {
  return import(/* @vite-ignore */ specifier) as Promise<RendererModules[K]>;
}

// 削除の確認ゲートを、許可の代役で登録する（この試験は削除の後の挙動を見る。確認の判断は別の試験で扱う）。
beforeAll(async () => {
  const gate = await renderer("@/features/tree/deleteConfirmGate");
  gate.registerDeleteConfirmGate(async () => true);
});

/**
 * The part of the renderer's `src/features/tree/api.ts` this spec calls, with
 * the signatures that file declares. Keep it in step with the file:
 * createNode(data, options),
 * updateNode(id, data, options), updateTemporalScene(projectId, sceneId, patch,
 * options), getNode(id), deleteNode(id, projectId, options),
 * loadTreeNodeRestoreSnapshot(id), historyWriteContext(origin, receipt).
 */
interface TreeNodeRestoreSnapshotShape {
  content: string;
  sourceUri: string | null;
  sourceMtime: string | null;
  restoreState: Record<string, unknown>;
}
interface TemporalScenePatchShape {
  storyTimeOrder: string | null;
  storyTimeLabel: string | null;
  chronicleStartTime: number | null;
  chronicleStartMinute: number | null;
  chronicleStartGranularity: string;
  chronicleEndTime: number | null;
  chronicleEndMinute: number | null;
  chronicleEndGranularity: string;
  chroniclePrecision: string;
  baseVersion: number;
}
interface TreeApiShape {
  createNode(
    data: Record<string, unknown>,
    options?: {
      writeContext?: unknown;
      restoreState?: Record<string, unknown>;
    },
  ): Promise<Record<string, unknown>>;
  updateNode(
    id: string,
    data: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  updateTemporalScene(
    projectId: string,
    sceneId: string,
    patch: TemporalScenePatchShape,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  saveSceneBeatsOnly(
    sceneId: string,
    payload: {
      projectId: string;
      baseVersion: number;
      unplacedBeatsDoc: string;
    },
  ): Promise<unknown>;
  getNode(id: string): Promise<{ version: number } | undefined>;
  deleteNode(
    id: string,
    projectId?: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  loadTreeNodeRestoreSnapshot(
    nodeId: string,
  ): Promise<TreeNodeRestoreSnapshotShape | null>;
  historyWriteContext(origin: "undo" | "redo", receipt: unknown): unknown;
  takeDeletedRowSnapshots(receipt: unknown): Map<string, unknown>;
}
async function treeApi(): Promise<TreeApiShape> {
  return await renderer("@/features/tree/api");
}

interface Workspace {
  rig: Rig;
  /** Issued after the workspace was opened (see `Rig.issueIdentity`). */
  identity: MainIssuedCallerIdentity;
  /** A read-only handle onto the real Backend, as Main's read adapter takes it. */
  readBackend: Pick<NapiBackendLike, "dbExecute">;
  projectId: string;
  codexId: string;
  dbPath: string;
  rows: <T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => Promise<T[]>;
}

let shared: Promise<Workspace> | undefined;
function workspace(): Promise<Workspace> {
  shared ??= (async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "grimodex-tree-undo-"));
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
    // The renderer bridge, as the preload exposes it, onto Main's handler.
    (globalThis as Record<string, unknown>).window = {
      grimodex: {
        invoke: (cmd: string, args?: Record<string, unknown>) =>
          rig.route(cmd, args),
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => true,
    };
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
      identity: rig.issueIdentity(),
      readBackend: {
        dbExecute: (...args: Parameters<NapiBackendLike["dbExecute"]>) =>
          rig.backend.dbExecute(...args),
      },
      projectId: seeded.projectId,
      codexId,
      dbPath: path.join(seeded.path, "grimodex.db"),
      rows,
    };
  })();
  return shared;
}

const COLUMNS = `parent_id, node_type, title, sort_order, synopsis, status, content,
  intent, story_time_order, story_time_label, pov_character_id, location_id,
  context_mode, aliases, excluded_aliases, unplaced_beats_doc,
  unplaced_beat_preview, placed_beat_preview, source_uri, source_mtime,
  created_at, chronicle_start_time, chronicle_start_minute,
  chronicle_start_granularity, chronicle_end_time, chronicle_end_minute,
  chronicle_end_granularity, chronicle_precision`;

async function row(w: Workspace, id: string): Promise<Record<string, unknown>> {
  const found = await w.rows(
    `SELECT ${COLUMNS}, version, updated_at FROM tree_nodes WHERE id = ?`,
    [id],
  );
  return found[0] ?? {};
}

const withoutToken = (r: Record<string, unknown>): Record<string, unknown> => {
  const copy = { ...r };
  delete copy.version;
  delete copy.updated_at;
  return copy;
};

it("印への直接操作だけで章と場面の紐付けと登録を一緒に外す", async () => {
  const w = await workspace();
  const api = await treeApi();
  const settings = await renderer("@/features/settings/api");
  const projectId = w.projectId;
  const folder = crypto.randomUUID();
  const scene = crypto.randomUUID();
  const roots = JSON.stringify([{ id: "A" }, { id: "AB" }]);
  await settings.setProjectSetting(projectId, "external.roots", roots);
  await api.createNode({
    id: folder,
    projectId,
    nodeType: "folder",
    sortOrder: "a0",
    title: "A",
    sourceUri: "external-root://A/.mount",
  });
  await api.createNode({
    id: scene,
    projectId,
    nodeType: "scene",
    parentId: folder,
    sortOrder: "01.md",
    title: "Scene",
    sourceUri: "external-root://A/01.md",
  });
  const stickyApi = await renderer(
    "@/features/editor/stickies/editorStickyApi",
  );
  const fileKey = { kind: "tree", id: scene, storage: "file" } as const;
  const sticky = await stickyApi.createEditorSticky({
    projectId,
    documentKey: fileKey,
    body: '{"type":"doc","content":[{"type":"paragraph"}]}',
    paletteId: "post-it-playful",
    colorSlot: 1,
    inlineOffset: 20,
    blockOffset: 30,
    zIndex: 2,
  });
  const patch = { sourceUri: null, sourceMtime: null, archivedAt: null };
  await expect(
    api.updateNode(folder, { ...patch, title: "B" }),
  ).rejects.toThrow();
  const agent = await w.rig.route("tree_node_patch", {
    payload: {
      projectId,
      nodeId: folder,
      patch,
      bumpVersion: false,
      updatedAt: new Date().toISOString(),
      requestId: crypto.randomUUID(),
      sessionId: "t-session",
      eventUid: crypto.randomUUID(),
      origin: "ai-apply",
      authorityRoute: "interactive-agent-command",
      caller: "agent-tool",
      controls: [],
      originalTransactionId: null,
      undoJournalId: null,
    },
  });
  expect(agent.ok).toBe(false);
  expect(await settings.getProjectSetting(projectId, "external.roots")).toBe(
    roots,
  );
  await api.updateNode(folder, patch);
  expect((await row(w, folder)).source_uri).toBeNull();
  expect.soft(await row(w, scene)).toMatchObject({
    parent_id: folder,
    source_uri: null,
    sort_order: "a0",
  });
  const dbKey = { ...fileKey, storage: "database" } as const;
  expect
    .soft(await stickyApi.listEditorStickies(projectId, fileKey))
    .toEqual([]);
  expect(await stickyApi.listEditorStickies(projectId, dbKey)).toEqual([
    { ...sticky, documentKey: dbKey },
  ]);
  expect(await settings.getProjectSetting(projectId, "external.roots")).toBe(
    '[{"id":"AB"}]',
  );
});

it("印の章がない解除は、移した先の順のまま普通の場面にし、用意した章を残さない", async () => {
  const w = await workspace();
  const api = await treeApi();
  const settings = await renderer("@/features/settings/api");
  const mount = await renderer("@/features/external-mount/mountManager");
  const { useExternalRootStore } = await renderer(
    "@/features/external-mount/externalRootStore",
  );
  const projectId = w.projectId;
  const root = { id: "moved", path: "/not-there", label: "原稿" };
  await settings.setProjectSetting(
    projectId,
    "external.roots",
    JSON.stringify([root]),
  );
  const [dest, before, scene, after] = Array.from({ length: 4 }, () =>
    crypto.randomUUID(),
  );
  await api.createNode({
    id: dest,
    projectId,
    nodeType: "folder",
    sortOrder: "a5",
    title: "移した先",
  });
  for (const [id, sortOrder, sourceUri] of [
    [before, "a1", null],
    [scene, "a2", "external-root://moved/01.md"],
    [after, "a3", null],
  ] as const) {
    await api.createNode({
      id: id!,
      projectId,
      nodeType: "scene",
      parentId: dest,
      sortOrder,
      title: sortOrder,
      sourceUri,
    });
  }
  const count = async () =>
    (
      await w.rows("SELECT id FROM tree_nodes WHERE project_id = ?", [
        projectId,
      ])
    ).length;
  const rowsBefore = await count();
  // ディスクに見つからない登録（監視の世代がない）の解除。
  useExternalRootStore.setState({ roots: [root], missingRoots: [root] });

  await mount.removeExternalMount(root.id);

  expect(await count()).toBe(rowsBefore);
  expect(await row(w, scene!)).toMatchObject({
    parent_id: dest,
    source_uri: null,
    source_mtime: null,
  });
  const children = await w.rows<{ id: string }>(
    "SELECT id FROM tree_nodes WHERE parent_id = ? ORDER BY sort_order",
    [dest],
  );
  expect(children.map((child) => child.id)).toEqual([before, scene, after]);
  expect(await settings.getProjectSetting(projectId, "external.roots")).toBe(
    "[]",
  );
});

describe("tree text history against the current Native row", () => {
  async function setup(initial: string | null = "A", sourceUri?: string) {
    const w = await workspace();
    const api = await treeApi();
    const { useTreeStore } = await renderer("@/features/tree/treeStore");
    const { useGlobalHistoryStore } = await renderer(
      "@/store/globalHistoryStore",
    );
    await renderer("@/features/concurrency/externalWriteFeed");
    const { useExternalWriteStore, externalDocumentStateKey } = await renderer(
      "@/features/concurrency/externalWriteStore",
    );
    const history = useGlobalHistoryStore.getState;
    history().clear();
    const external = useExternalWriteStore.getState;
    external().clear();
    const id = crypto.randomUUID();
    await api.createNode({
      id,
      projectId: w.projectId,
      nodeType: "scene",
      sortOrder: "a0",
      title: "A",
      synopsis: initial,
      sourceUri,
    });
    await api.updateNode(id, { intent: initial });
    const tree = useTreeStore.getState();
    await tree.reloadTreeOrThrow(w.projectId);
    return {
      id,
      history,
      tree,
      external,
      externalDocumentStateKey,
      read: () => row(w, id),
      saveOutsideHistory: (patch: Record<string, string>) =>
        api.updateNode(id, patch),
    };
  }

  it.each(treeTextFields)(
    "%s replays two consecutive edits in both directions",
    async (field, update) => {
      const { id, history, tree, read } = await setup();
      await tree[update](id, " B ");
      await tree[update](id, "C");
      const [first, second] = history().past;
      expect(await read()).toMatchObject({ [field]: "C" });

      await history().undo();
      expect(await read()).toMatchObject({ [field]: " B " });
      await history().undo();
      expect(await read()).toMatchObject({ [field]: "A" });
      expect(history().future).toEqual([first, second]);
      await history().redo();
      expect(await read()).toMatchObject({ [field]: " B " });
      await history().redo();
      expect(await read()).toMatchObject({ [field]: "C" });
      await history().undo();
      expect(await read()).toMatchObject({ [field]: " B " });
      expect(history().past).toEqual([first]);
      expect(history().future).toEqual([second]);
    },
  );

  it.each(treeTextFields.slice(1))(
    "%s preserves the distinction between null and an empty string",
    async (field, update) => {
      const { id, history, tree, read } = await setup(null);
      expect(await read()).toMatchObject({ [field]: null });
      await tree[update](id, "");
      expect(await read()).toMatchObject({ [field]: "" });
      await history().undo();
      expect(await read()).toMatchObject({ [field]: null });
      await history().redo();
      expect(await read()).toMatchObject({ [field]: "" });
      await history().undo();
      expect(await read()).toMatchObject({ [field]: null });
      expect(history().future).toHaveLength(1);
    },
  );

  it.each(treeTextFields.slice(1))(
    "%s を打った直後に削除しても、取り消しで最後の入力まで入り、次の取り消しで前の値になる",
    async (field, update) => {
      const { id, history, tree, read } = await setup();
      const { schedulePendingSynopsisSave } = await renderer(
        "@/features/editor/pendingSynopsisSaves",
      );
      schedulePendingSynopsisSave({
        key: `typed\u0000${id}`,
        owner: Symbol("欄"),
        value: "B",
        persist: async (value) => void (await tree[update](id, value)),
      });
      expect(await tree.deleteNode(id)).toBe(true);
      expect(history().past).toHaveLength(2);

      await history().undo();
      expect(await read()).toMatchObject({ [field]: "B" });
      await history().undo();
      expect(await read()).toMatchObject({ [field]: "A" });
      expect(history().past).toEqual([]);
      expect(history().future).toHaveLength(2);
    },
  );

  it.each(treeTextFields.slice(1))(
    "%s を打った直後に削除をやり直しても、場面に最後の入力が入ったまま、やり直さない",
    async (field, update) => {
      const { id, history, tree, read } = await setup();
      const { schedulePendingSynopsisSave } = await renderer(
        "@/features/editor/pendingSynopsisSaves",
      );
      expect(await tree.deleteNode(id)).toBe(true);
      await history().undo();
      schedulePendingSynopsisSave({
        key: `typed\u0000${id}`,
        owner: Symbol("欄"),
        value: "B",
        persist: async (value) => void (await tree[update](id, value)),
      });
      await history().redo();
      expect(await read()).toMatchObject({ [field]: "B" });
      expect(history().past).toEqual([]);
    },
  );

  it.each([
    ["synopsis", "updateSynopsis", "tree-synopsis"],
    ["intent", "updateIntent", "custom-inline-synopsis"],
  ] as const)(
    "%s：閉じた欄で保存できなかった入力は、取り消しとやり直しの後の値を書き換えない",
    async (field, update, kind) => {
      const { id, history, tree, read } = await setup();
      const saves = await renderer("@/features/editor/pendingSynopsisSaves");
      const flush = saves.flushPendingSynopsisSaves;
      let offline = true;
      const typeAndClose = async (base: string) => {
        offline = true;
        saves.schedulePendingSynopsisSave({
          key: `${kind}\u0000${id}`,
          owner: Symbol("欄"),
          value: "C",
          persist: async (...args) => {
            if (offline) throw new Error("offline");
            await tree[update](id, ...args);
          },
          isOpen: () => false,
          base,
        });
        await expect(flush()).rejects.toThrow("offline");
        offline = false;
      };
      try {
        await tree[update](id, "B");
        await typeAndClose("B");
        await history().undo();
        await expect(flush()).rejects.toThrow();
        expect(await read()).toMatchObject({ [field]: "A" });

        saves._resetPendingSynopsisSavesForTests();
        await typeAndClose("A");
        await history().redo();
        await expect(flush()).rejects.toThrow();
        expect(await read()).toMatchObject({ [field]: "B" });

        // 打つ前の値のままなら、後の書き終えで保存する。
        saves._resetPendingSynopsisSavesForTests();
        await typeAndClose("B");
        await flush();
        expect(await read()).toMatchObject({ [field]: "C" });
      } finally {
        saves._resetPendingSynopsisSavesForTests();
      }
    },
  );

  it("閉じた欄で保存できなかったあらすじを、次に開いた欄で打ち直して保存すれば、作品を新しく作れる", async () => {
    const { id, tree, read } = await setup();
    const { projectId } = await workspace();
    const saves = await renderer("@/features/editor/pendingSynopsisSaves");
    const { useProjectStore } = await renderer(
      "@/features/project/projectStore",
    );
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    // 作品の切り替えで読み直す画面は、この試験には無い。
    const { createProjectLifecycleRegistry } = await renderer(
      "@/application/project/ProjectLifecycleRegistry",
    );
    const { registerProjectLifecycle } = await renderer(
      "@/application/project/projectLifecycle",
    );
    registerProjectLifecycle(createProjectLifecycleRegistry([]), {
      resetChatForProject: () => {},
      resetPhaseStateForProject: () => {},
      resetUnplacedBeatsForProject: () => {},
    });
    const { registerProjectRuntime } = await renderer(
      "@/application/project/projectRuntime",
    );
    registerProjectRuntime({ applyMetadata: () => {} });
    const create = () =>
      useProjectStore.getState().createNewProject({ title: "二つ目" });
    const key = `tree-synopsis\u0000${id}`;
    const type = (value: string, open: boolean, shown?: string) =>
      saves.schedulePendingSynopsisSave({
        key,
        owner: Symbol("欄"),
        value,
        persist: async (...args) => {
          if (!open) throw new Error("offline");
          await tree.updateSynopsis(id, ...args);
        },
        isOpen: () => open,
        base: "A",
        shown,
      });
    try {
      type("B", false);
      await expect(create()).rejects.toThrow("offline");
      expect(await read()).toMatchObject({ synopsis: "A" });

      const shown = saves.unsavedSynopsisOf(key, "A");
      expect(shown).toBe("B");
      type("B の続き", true, shown);
      await create();
      expect(await read()).toMatchObject({ synopsis: "B の続き" });
    } finally {
      saves._resetPendingSynopsisSavesForTests();
      publishCurrentProjectId(projectId);
    }
  });

  it.each([
    ["synopsis", "新しい値を書く前", "updateSynopsis", "tree-synopsis"],
    ["intent", "新しい値を書く前", "updateIntent", "custom-inline-synopsis"],
    ["synopsis", "削除の前", "updateSynopsis", "tree-synopsis"],
    ["intent", "削除の前", "updateIntent", "custom-inline-synopsis"],
    ["synopsis", "削除の後", "updateSynopsis", "tree-synopsis"],
    ["intent", "削除の後", "updateIntent", "custom-inline-synopsis"],
  ] as const)(
    "%s：%sに閉じた欄で保存できなかった入力は、場面へ自動では書かずに持つ",
    async (field, when, update, kind) => {
      const { id, history, tree, read } = await setup();
      const saves = await renderer("@/features/editor/pendingSynopsisSaves");
      const { collectQuiescenceProviderRecovery } = await renderer(
        "@/lib/quiescenceProviders",
      );
      const key = `${kind}\u0000${id}`;
      let offline = when !== "削除の後";
      const typeAndClose = async () => {
        saves.schedulePendingSynopsisSave({
          key,
          owner: Symbol("欄"),
          value: "古い入力",
          // 製品の欄と同じに、行が無くて書けなかった時は失敗にする。
          persist: async (value) => {
            if (offline) throw new Error("offline");
            if ((await tree[update](id, value)) === false)
              throw new Error("no row");
          },
          isOpen: () => false,
        });
        await expect(
          saves.flushPendingSynopsisSavesForNode(id),
        ).rejects.toThrow();
      };
      try {
        if (when !== "削除の後") await typeAndClose();
        if (when === "新しい値を書く前") {
          offline = false;
          await tree[update](id, "B");
        }
        expect(await tree.deleteNode(id)).toBe(true);
        expect(saves.hasPendingSynopsisSaveForNode(id)).toBe(false);
        offline = false;
        if (when === "削除の後") await typeAndClose();
        await expect(saves.flushPendingSynopsisSaves()).rejects.toThrow();

        await history().undo();
        await expect(saves.flushPendingSynopsisSaves()).rejects.toThrow();
        expect(await read()).toMatchObject({
          [field]: when === "新しい値を書く前" ? "B" : "A",
        });
        expect(collectQuiescenceProviderRecovery()).toContainEqual({
          kind: "inline-synopsis",
          documentKey: key,
          value: "古い入力",
        });
      } finally {
        saves._resetPendingSynopsisSavesForTests();
      }
    },
  );

  it.each(treeTextFields)(
    "削除した場面への %s の書込みは履歴に積まず、削除を取り消せる",
    async (field, update) => {
      const { id, history, tree, read } = await setup();
      expect(await tree.deleteNode(id)).toBe(true);
      const deleted = history().past;
      expect(deleted).toHaveLength(1);

      await tree[update](id, "B");
      expect(history().past).toEqual(deleted);
      await history().undo();
      expect(await read()).toMatchObject({ [field]: "A" });
    },
  );

  it.each(treeTextFields)(
    "%s drops only the conflicting undo",
    async (field, update) => {
      const { id, history, tree, read, saveOutsideHistory, external } =
        await setup();
      await tree[update](id, "B");
      await tree[update](id, "C");
      const [first] = history().past;
      await saveOutsideHistory({ [field]: "B" });
      const before = await read();

      await history().undo();
      expect(await read()).toEqual(before);
      expect(external().conflicts).toEqual([]);
      expect(external().reloadNonce).toEqual({});
      expect(history().past).toEqual([first]);
      expect(history().future).toEqual([]);
      await history().undo();
      expect(await read()).toMatchObject({ [field]: "A" });
      expect(history().future).toEqual([first]);
    },
  );

  it.each(treeTextFields)(
    "%s drops only the conflicting redo",
    async (field, update) => {
      const { id, history, tree, read, saveOutsideHistory, external } =
        await setup();
      await tree[update](id, "B");
      await tree[update](id, "C");
      await history().undo();
      await history().undo();
      expect(await read()).toMatchObject({ [field]: "A" });
      const [, second] = history().future;
      await saveOutsideHistory({ [field]: "B" });
      const before = await read();

      await history().redo();
      expect(await read()).toEqual(before);
      expect(external().conflicts).toEqual([]);
      expect(external().reloadNonce).toEqual({});
      expect(history().past).toEqual([]);
      expect(history().future).toEqual([second]);
      await history().redo();
      expect(await read()).toMatchObject({ [field]: "C" });
      expect(history().past).toEqual([second]);
    },
  );

  it("replays a title change on a file-backed scene", async () => {
    const sourceUri = "external-root://undo-fields/01-scene.md";
    const { id, history, tree, read } = await setup("A", sourceUri);
    await tree.updateNodeTitle(id, "Renamed");
    expect(await read()).toMatchObject({
      title: "Renamed",
      source_uri: sourceUri,
    });
    await history().undo();
    expect(await read()).toMatchObject({ title: "A", source_uri: sourceUri });
    await history().redo();
    expect(await read()).toMatchObject({
      title: "Renamed",
      source_uri: sourceUri,
    });
    await history().undo();
    expect(await read()).toMatchObject({ title: "A", source_uri: sourceUri });
  });

  it.each([false, true])(
    "keeps a title conflict away from the body state (dirty: %s)",
    async (dirty) => {
      const {
        id,
        history,
        tree,
        read,
        saveOutsideHistory,
        external,
        externalDocumentStateKey,
      } = await setup();
      const { useEditorSessionStore } = await renderer(
        "@/features/editor/editorSessionStore",
      );
      const { setHistoryDropHandler } = await renderer(
        "@/store/globalHistoryStore",
      );
      const { notifyHistoryDropped } = await renderer(
        "@/features/concurrency/notifyHistoryDropped",
      );
      const key: BodyKey = { kind: "tree", id, storage: "database" };
      const stateKey = externalDocumentStateKey(key);
      const editor = useEditorSessionStore.getState();
      await tree.updateNodeTitle(id, "B");
      const [step] = history().past;
      await saveOutsideHistory({ title: "C" });
      const before = await read();

      const dropped = vi.fn();
      setHistoryDropHandler(dropped);
      editor.setDocumentDirty(key, dirty);
      try {
        await history().undo();
        expect(await read()).toEqual(before);
        expect(history().past).toEqual([]);
        expect(history().future).toEqual([]);
        expect(dropped).toHaveBeenCalledExactlyOnceWith(step);
        expect(external().conflicts).toEqual([]);
        expect(external().reloadNonce[stateKey]).toBeUndefined();
      } finally {
        setHistoryDropHandler(notifyHistoryDropped);
        editor.setDocumentDirty(key, false);
        external().clear();
      }
    },
  );
});

interface Deleted {
  before: Record<string, unknown>;
  snapshot: TreeNodeRestoreSnapshotShape | null;
  receipt: unknown;
}

/** What `treeStore.deleteNode` does before and during a delete. */
async function deleteLikeTheStore(w: Workspace, id: string): Promise<Deleted> {
  const api = await treeApi();
  const before = await row(w, id);
  const snapshot = await api.loadTreeNodeRestoreSnapshot(id);
  const receipt = await api.deleteNode(id, w.projectId);
  expect(await w.rows("SELECT id FROM tree_nodes WHERE id = ?", [id])).toEqual(
    [],
  );
  return { before, snapshot, receipt };
}

/** What `treeStore.restorePersisted` does for one node. */
async function undoLikeTheStore(
  w: Workspace,
  id: string,
  deleted: Deleted,
  overrides: {
    restoreState?: Record<string, unknown>;
    /** A key decided again, and the file link left off. */
    unlinkedSortOrder?: string;
  } = {},
): Promise<Record<string, unknown>> {
  const api = await treeApi();
  const b = deleted.before;
  const snapshot = deleted.snapshot!;
  return api.createNode(
    {
      id,
      projectId: w.projectId,
      parentId: (b.parent_id as string | null) ?? undefined,
      nodeType: b.node_type,
      title: b.title,
      synopsis: (b.synopsis as string | null) ?? undefined,
      sortOrder: overrides.unlinkedSortOrder ?? b.sort_order,
      status: (b.status as string | null) ?? undefined,
      content: snapshot.content,
      ...(snapshot.sourceUri && overrides.unlinkedSortOrder === undefined
        ? { sourceUri: snapshot.sourceUri }
        : {}),
      ...(snapshot.sourceMtime && overrides.unlinkedSortOrder === undefined
        ? { sourceMtime: snapshot.sourceMtime }
        : {}),
    },
    {
      writeContext: api.historyWriteContext("undo", deleted.receipt),
      restoreState: overrides.restoreState ?? snapshot.restoreState,
    },
  );
}

async function makeScene(
  w: Workspace,
  id: string,
  parentId?: string,
): Promise<void> {
  const api = await treeApi();
  await api.createNode({
    id,
    projectId: w.projectId,
    parentId,
    nodeType: "scene",
    title: `Scene ${id}`,
    sortOrder: `n${id.length}${id}`,
    synopsis: "syn",
    sourceUri: `external-root://undo/${id}.md`,
    sourceMtime: "2026-01-01T00:00:00Z",
  });
  await api.updateNode(id, { intent: "goal", locationId: w.codexId });
  await api.updateNode(id, { povCharacterId: w.codexId });
  const current = await api.getNode(id);
  await api.updateTemporalScene(w.projectId, id, {
    storyTimeOrder: "b3",
    storyTimeLabel: "night",
    chronicleStartTime: 100,
    chronicleStartMinute: 540,
    chronicleStartGranularity: "time",
    chronicleEndTime: 101,
    chronicleEndMinute: null,
    chronicleEndGranularity: "day",
    chroniclePrecision: "approx",
    baseVersion: current!.version,
  });
  await api.updateNode(id, { content: '{"type":"doc","content":[]}' });
}

describe("DR-UND-1: the Undo of a delete restores the row (real router, real Native)", () => {
  beforeAll(async () => {
    await workspace();
  });

  it("(1)(2) a scene comes back as it was, and the response carries the new token", async () => {
    const w = await workspace();
    await makeScene(w, "undo-scene-1");
    const deleted = await deleteLikeTheStore(w, "undo-scene-1");
    expect(deleted.before.story_time_order).toBe("b3");
    expect(deleted.before.chronicle_start_time).toBe(100);

    const created = await undoLikeTheStore(w, "undo-scene-1", deleted);
    const after = await row(w, "undo-scene-1");
    expect(withoutToken(after)).toEqual(withoutToken(deleted.before));
    expect(created).toMatchObject({
      id: "undo-scene-1",
      version: after.version,
      povCharacterId: w.codexId,
      locationId: w.codexId,
    });
    expect(typeof created.updatedAt).toBe("string");
    // version and updated_at are not rolled back.
    expect(after.version).toBeGreaterThan(Number(deleted.before.version));
    expect(after.updated_at).toBe(created.updatedAt);
  });

  it("(1) a note comes back with its AI context settings and its edited body", async () => {
    const w = await workspace();
    const api = await treeApi();
    await api.createNode({
      id: "undo-note-1",
      projectId: w.projectId,
      nodeType: "note",
      title: "Note",
      sortOrder: "n1",
    });
    await api.updateNode("undo-note-1", {
      contextMode: "hidden",
      aliases: '["a"]',
      excludedAliases: '["b"]',
      content: '{"type":"doc","edited":true}',
    });
    const deleted = await deleteLikeTheStore(w, "undo-note-1");
    expect(deleted.before.context_mode).toBe("hidden");
    await undoLikeTheStore(w, "undo-note-1", deleted);
    expect(withoutToken(await row(w, "undo-note-1"))).toEqual(
      withoutToken(deleted.before),
    );
  });

  it("an Undo that leaves the file link off writes the key decided for it", async () => {
    const w = await workspace();
    await makeScene(w, "undo-scene-key");
    const deleted = await deleteLikeTheStore(w, "undo-scene-key");
    await undoLikeTheStore(w, "undo-scene-key", deleted, {
      unlinkedSortOrder: "b0V",
    });
    const after = await row(w, "undo-scene-key");
    expect(after).toMatchObject({ sort_order: "b0V", source_uri: null });
    expect(after.story_time_order).toBe("b3");
  });

  it("(3) a Codex entry that vanished while the node was gone becomes NULL", async () => {
    const w = await workspace();
    await makeScene(w, "undo-scene-3");
    const deleted = await deleteLikeTheStore(w, "undo-scene-3");
    const created = await undoLikeTheStore(w, "undo-scene-3", deleted, {
      restoreState: {
        ...(deleted.snapshot!.restoreState as Record<string, unknown>),
        povCharacterId: "codex-that-never-existed",
      },
    });
    expect(created.povCharacterId).toBeNull();
    expect((await row(w, "undo-scene-3")).pov_character_id).toBeNull();
  });

  it("(3) Main refuses restoreState for a human create and an unknown key", async () => {
    const w = await workspace();
    const api = await treeApi();
    await expect(
      api.createNode(
        {
          id: "undo-forged",
          projectId: w.projectId,
          nodeType: "scene",
          title: "Forged",
          sortOrder: "n9",
        },
        { restoreState: { intent: "x" } },
      ),
    ).rejects.toThrow();
    expect(
      await w.rows("SELECT id FROM tree_nodes WHERE id = 'undo-forged'"),
    ).toEqual([]);

    await makeScene(w, "undo-scene-4");
    const deleted = await deleteLikeTheStore(w, "undo-scene-4");
    await expect(
      undoLikeTheStore(w, "undo-scene-4", deleted, {
        restoreState: { bogus: "x" },
      }),
    ).rejects.toThrow();
    expect(
      await w.rows("SELECT id FROM tree_nodes WHERE id = 'undo-scene-4'"),
    ).toEqual([]);
  });

  /** The folder, a scene, a nested folder with a scene and a note, as seeded. */
  async function makeChapter(
    w: Workspace,
    prefix: string,
  ): Promise<Array<[id: string, parentId: string | undefined]>> {
    const api = await treeApi();
    const root = `${prefix}-folder`;
    const inner = `${prefix}-inner`;
    await api.createNode({
      id: root,
      projectId: w.projectId,
      nodeType: "folder",
      title: "Folder",
      sortOrder: `n2${prefix}`,
    });
    await api.createNode({
      id: inner,
      projectId: w.projectId,
      parentId: root,
      nodeType: "folder",
      title: "Inner",
      sortOrder: `n3${prefix}`,
    });
    await makeScene(w, `${prefix}-scene`, root);
    await makeScene(w, `${prefix}-deep`, inner);
    await api.createNode({
      id: `${prefix}-note`,
      projectId: w.projectId,
      parentId: inner,
      nodeType: "note",
      title: "Note",
      sortOrder: `n4${prefix}`,
    });
    await api.updateNode(`${prefix}-note`, {
      contextMode: "hidden",
      aliases: '["a"]',
      content: '{"type":"doc","edited":true}',
    });
    return [
      [root, undefined],
      [`${prefix}-scene`, root],
      [inner, root],
      [`${prefix}-deep`, inner],
      [`${prefix}-note`, inner],
    ];
  }

  /** What the store reads for one node before the delete (the Undo's input). */
  async function captureBefore(
    w: Workspace,
    id: string,
  ): Promise<Omit<Deleted, "receipt">> {
    const api = await treeApi();
    return {
      before: await row(w, id),
      snapshot: await api.loadTreeNodeRestoreSnapshot(id),
    };
  }

  it("(4) a folder with a subtree: one delete, then every node comes back as it was, parents first (DR-UND-2)", async () => {
    const w = await workspace();
    const api = await treeApi();
    const chapter = await makeChapter(w, "undo-ch1");
    const captured = new Map<string, Omit<Deleted, "receipt">>();
    for (const [id] of chapter) captured.set(id, await captureBefore(w, id));
    const receipt = await api.deleteNode("undo-ch1-folder", w.projectId);
    expect(
      await w.rows("SELECT id FROM tree_nodes WHERE id LIKE 'undo-ch1-%'"),
    ).toEqual([]);

    for (const [id] of chapter) {
      await undoLikeTheStore(w, id, { ...captured.get(id)!, receipt });
    }
    for (const [id] of chapter) {
      expect(withoutToken(await row(w, id)), id).toEqual(
        withoutToken(captured.get(id)!.before),
      );
    }
  });

  it("(4) a child cannot be put back before its parent, and nothing is written", async () => {
    const w = await workspace();
    const api = await treeApi();
    const chapter = await makeChapter(w, "undo-ch2");
    const captured = new Map<string, Omit<Deleted, "receipt">>();
    for (const [id] of chapter) captured.set(id, await captureBefore(w, id));
    const receipt = await api.deleteNode("undo-ch2-folder", w.projectId);

    await expect(
      undoLikeTheStore(w, "undo-ch2-scene", {
        ...captured.get("undo-ch2-scene")!,
        receipt,
      }),
    ).rejects.toThrow(/parent/);
    expect(
      await w.rows("SELECT id FROM tree_nodes WHERE id LIKE 'undo-ch2-%'"),
    ).toEqual([]);
  });

  it("(4) a Redo is refused while a node added after the Undo is inside, and nothing is deleted", async () => {
    const w = await workspace();
    const api = await treeApi();
    const chapter = await makeChapter(w, "undo-ch3");
    const captured = new Map<string, Omit<Deleted, "receipt">>();
    for (const [id] of chapter) captured.set(id, await captureBefore(w, id));
    const receipt = await api.deleteNode("undo-ch3-folder", w.projectId);
    for (const [id] of chapter) {
      await undoLikeTheStore(w, id, { ...captured.get(id)!, receipt });
    }
    // Added to the nested folder after the Undo: the delete's record has no such id.
    await makeScene(w, "undo-ch3-late", "undo-ch3-inner");
    const nodes = () =>
      w.rows(
        "SELECT id FROM tree_nodes WHERE id LIKE 'undo-ch3-%' ORDER BY id",
      );
    const before = await nodes();

    await expect(
      api.deleteNode("undo-ch3-folder", w.projectId, {
        writeContext: api.historyWriteContext("redo", receipt),
      }),
    ).rejects.toThrow(/TREE_DELETE_REDO_CONTENT_CHANGED/);
    expect(await nodes()).toEqual(before);
  });

  it("(4) a Redo then a second Undo brings back the recorded nodes", async () => {
    const w = await workspace();
    const api = await treeApi();
    const chapter = await makeChapter(w, "undo-ch5");
    const captured = new Map<string, Omit<Deleted, "receipt">>();
    for (const [id] of chapter) captured.set(id, await captureBefore(w, id));
    const receipt = await api.deleteNode("undo-ch5-folder", w.projectId);
    for (const [id] of chapter) {
      await undoLikeTheStore(w, id, { ...captured.get(id)!, receipt });
    }

    await api.deleteNode("undo-ch5-folder", w.projectId, {
      writeContext: api.historyWriteContext("redo", receipt),
    });
    expect(
      await w.rows("SELECT id FROM tree_nodes WHERE id LIKE 'undo-ch5-%'"),
    ).toEqual([]);

    for (const [id] of chapter) {
      await undoLikeTheStore(w, id, { ...captured.get(id)!, receipt });
    }
    for (const [id] of chapter) {
      expect(withoutToken(await row(w, id)), id).toEqual(
        withoutToken(captured.get(id)!.before),
      );
    }
  });

  it("(4) a refused Redo also drops the later move, so no sort order is doubled", async () => {
    const w = await workspace();
    const api = await treeApi();
    const { useTreeStore } = await renderer("@/features/tree/treeStore");
    const { useGlobalHistoryStore } = await renderer(
      "@/store/globalHistoryStore",
    );
    const history = useGlobalHistoryStore.getState;
    const folder = "undo-ch6-folder";
    await api.createNode({
      id: folder,
      projectId: w.projectId,
      nodeType: "folder",
      title: "Folder",
      sortOrder: "a9",
    });
    for (const [id, sortOrder] of [
      ["undo-ch6-a", "a0"],
      ["undo-ch6-b", "a1"],
      ["undo-ch6-c", "a2"],
    ]) {
      await api.createNode({
        id,
        projectId: w.projectId,
        parentId: folder,
        nodeType: "scene",
        title: id,
        sortOrder,
      });
    }
    const tree = useTreeStore.getState();
    await tree.reloadTreeOrThrow(w.projectId);
    history().clear();

    await tree.deleteNode("undo-ch6-a");
    await tree.moveNode("undo-ch6-c", folder, null);
    await history().undo();
    await history().undo();
    await api.updateNode("undo-ch6-a", { synopsis: "written after the undo" });

    await history().redo();
    expect(history().past).toEqual([]);
    expect(history().future).toEqual([]);
    await history().redo();

    expect(
      await w.rows(
        "SELECT id, synopsis, sort_order FROM tree_nodes WHERE parent_id = ? ORDER BY sort_order, id",
        [folder],
      ),
    ).toEqual([
      {
        id: "undo-ch6-a",
        synopsis: "written after the undo",
        sort_order: "a0",
      },
      { id: "undo-ch6-b", synopsis: null, sort_order: "a1" },
      { id: "undo-ch6-c", synopsis: null, sort_order: "a2" },
    ]);
  });

  it("場面の削除を取り消し、やり直し、再度取り消した後に場面と付箋を編集できる", async () => {
    const w = await workspace();
    const api = await treeApi();
    const { useTreeStore } = await renderer("@/features/tree/treeStore");
    const { useGlobalHistoryStore } = await renderer(
      "@/store/globalHistoryStore",
    );
    const stickyApi = await renderer(
      "@/features/editor/stickies/editorStickyApi",
    );
    const history = useGlobalHistoryStore.getState;
    const id = "undo-sticky-redo";
    await api.createNode({
      id,
      projectId: w.projectId,
      nodeType: "scene",
      title: "Scene with stickies",
      sortOrder: "c9",
    });
    const keys: StickyDocumentKey[] = (["database", "file"] as const).map(
      (storage) => ({ kind: "tree", id, storage }),
    );
    for (const documentKey of keys) {
      await stickyApi.createEditorSticky({
        projectId: w.projectId,
        documentKey,
        body: JSON.stringify({
          type: "doc",
          content: [
            { type: "paragraph", content: [{ type: "text", text: "memo" }] },
          ],
        }),
        paletteId: "post-it-playful",
        colorSlot: 2,
        inlineOffset: 12.5,
        blockOffset: 40,
        zIndex: 1,
      });
    }
    const { loadEditorStickies, useEditorStickyStore } = await renderer(
      "@/features/editor/stickies/editorStickyStore",
    );
    const key = keys[0];
    const store = useEditorStickyStore.getState;
    const current = () => store().getForDocument(w.projectId, key)[0];
    const tree = useTreeStore.getState();
    await tree.reloadTreeOrThrow(w.projectId);
    await loadEditorStickies(w.projectId, key);
    const initial = current();
    expect(initial.version).toBe(0);
    history().clear();

    await tree.deleteNode(id);
    await history().undo();
    const first = current();
    expect(first.version).toBeGreaterThan(initial.version);
    for (const key of keys) {
      expect(await stickyApi.listEditorStickies(w.projectId, key)).toHaveLength(
        1,
      );
    }
    await history().redo();

    expect(history().past).toHaveLength(1);
    expect(
      await w.rows("SELECT id FROM tree_nodes WHERE id = ?", [id]),
    ).toEqual([]);
    await history().undo();
    expect(current().id).toBe(initial.id);
    expect(current().version).toBeGreaterThan(first.version);
    await tree.updateNodeTitle(id, "復元した場面");
    expect(
      await w.rows("SELECT title FROM tree_nodes WHERE id = ?", [id]),
    ).toEqual([{ title: "復元した場面" }]);
    const edited = await store().update(initial.id, w.projectId, key, {
      colorSlot: 3,
    });
    expect(edited.colorSlot).toBe(3);
    await store().remove(initial.id, w.projectId, key, edited.version);
    expect(await stickyApi.listEditorStickies(w.projectId, key)).toEqual([]);
  });

  it("(4) another delete's journal does not bring back a node it did not record", async () => {
    const w = await workspace();
    const api = await treeApi();
    const chapter = await makeChapter(w, "undo-ch4");
    const captured = new Map<string, Omit<Deleted, "receipt">>();
    for (const [id] of chapter) captured.set(id, await captureBefore(w, id));
    const receipt = await api.deleteNode("undo-ch4-folder", w.projectId);
    await undoLikeTheStore(w, "undo-ch4-folder", {
      ...captured.get("undo-ch4-folder")!,
      receipt,
    });

    // A scene deleted on its own has its own journal; this journal names it
    // nowhere, so the chapter's journal cannot create it.
    await makeScene(w, "undo-ch4-other");
    const other = await captureBefore(w, "undo-ch4-other");
    const otherReceipt = await api.deleteNode("undo-ch4-other", w.projectId);
    await expect(
      undoLikeTheStore(w, "undo-ch4-other", { ...other, receipt }),
    ).rejects.toThrow(/replay target|Undo Journal/);
    expect(
      await w.rows("SELECT id FROM tree_nodes WHERE id = 'undo-ch4-other'"),
    ).toEqual([]);
    // Its own journal does.
    await undoLikeTheStore(w, "undo-ch4-other", {
      ...other,
      receipt: otherReceipt,
    });
    expect(withoutToken(await row(w, "undo-ch4-other"))).toEqual(
      withoutToken(other.before),
    );
  });

  it("(5) the reading-order input the AI reads is what it was before the delete", async () => {
    const w = await workspace();
    await makeScene(w, "undo-scene-5");
    const read = async () => {
      const db = createCoreReadDb(
        createMainReadDb({ backend: w.readBackend, identity: w.identity }),
      );
      const inputs = await readReadInputs(db, {
        projectId: w.projectId,
        currentSceneId: null,
      });
      return {
        scheduledSceneCount: inputs.sceneTimeIndex.scheduledSceneCount,
        explicit: inputs.sceneTimeIndex.explicitStoryOrder.get("undo-scene-5"),
        reading: inputs.readingOrder.has("undo-scene-5"),
      };
    };
    const before = await read();
    expect(before.explicit).toBe("b3");
    const deleted = await deleteLikeTheStore(w, "undo-scene-5");
    const during = await read();
    expect(during.scheduledSceneCount).toBe(before.scheduledSceneCount - 1);
    await undoLikeTheStore(w, "undo-scene-5", deleted);
    expect(await read()).toEqual(before);
  });
});

// A structure item restored from the Trash gets its Editor stickies back. The
// calls are made in the order the stores make them: read the stickies before the
// delete, delete, capture to the Trash, restore from the Trash, then list the
// stickies by the key the Editor of the restored item uses.
async function aiView(w: Workspace, entryId: string, sceneId: string | null) {
  const db = createCoreReadDb(
    createMainReadDb({ backend: w.readBackend, identity: w.identity }),
  );
  const inputs = await readReadInputs(db, {
    projectId: w.projectId,
    currentSceneId: sceneId,
  });
  const result = await resolveCodexAiVisibility(
    createMainCodexVisibilityPorts({ db, inputs }),
    {
      projectId: w.projectId,
      entryIds: [entryId],
      sceneId,
      withContent: true,
    },
  );
  const text = result.texts.get(entryId);
  return {
    hidden: result.hidden.has(entryId),
    summary: text?.summary ?? null,
    content: text?.content ?? null,
    mode: text?.mode ?? null,
  };
}

describe("ゴミ箱から付箋と未配置ビートを復元する", () => {
  interface StickyShape {
    body: string;
    paletteId: string;
    colorSlot: number;
    inlineOffset: number;
    blockOffset: number;
    zIndex: number;
  }
  const doc = (text: string): string =>
    JSON.stringify({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    });
  const wanted = (text: string, zIndex: number): StickyShape => ({
    body: doc(text),
    paletteId: "post-it-playful",
    colorSlot: 2,
    inlineOffset: 12.5,
    blockOffset: 40,
    zIndex,
  });
  const shape = (sticky: StickyShape): StickyShape => ({
    body: sticky.body,
    paletteId: sticky.paletteId,
    colorSlot: sticky.colorSlot,
    inlineOffset: sticky.inlineOffset,
    blockOffset: sticky.blockOffset,
    zIndex: sticky.zIndex,
  });

  async function modules() {
    const [stickyApi, memory, hooks, store, trash] = await Promise.all([
      renderer("@/features/editor/stickies/editorStickyApi"),
      renderer("@/features/editor/stickies/ownerStickyMemory"),
      renderer("@/features/trash-bin/captureHooks"),
      renderer("@/features/trash-bin/trashBinStore"),
      renderer("@/features/trash-bin/api"),
    ]);
    return { stickyApi, memory, hooks, store, trash };
  }

  async function restoreFromTrash(
    projectId: string,
    originalId: string,
  ): Promise<{ newId: string; brokenLinks: string[] }> {
    const { store, trash } = await modules();
    await store.flushPendingTrashItemsStrict();
    const items = (await trash.listTrashItems(projectId)) as Array<
      TrashItemData & { payload: { originalId?: string } }
    >;
    const item = items.find((it) => it.payload.originalId === originalId);
    expect(item).toBeDefined();
    return trash.restoreStructuralTrashItem(item!);
  }

  async function listShapes(
    projectId: string,
    key: StickyDocumentKey,
  ): Promise<StickyShape[]> {
    const { stickyApi } = await modules();
    const rows = await stickyApi.listEditorStickies(projectId, key);
    return rows.map(shape);
  }

  async function prepare() {
    const w = await workspace();
    const loaded = await modules();
    loaded.store.useTrashBinStore.getState().resetForProject(w.projectId);
    const add = async (
      key: StickyDocumentKey,
      sticky: StickyShape,
    ): Promise<void> => {
      await loaded.stickyApi.createEditorSticky({
        projectId: w.projectId,
        documentKey: key,
        ...sticky,
      });
    };
    return { w, add, ...loaded };
  }

  const beats = '[ {"id":"b","content":[{"text":" 前\\n"},{"text":"後 "}]} ]';

  async function sceneWithBeats(
    w: Workspace,
    id: string,
    unplacedBeatsDoc: string,
    parentId?: string,
  ) {
    const api = await treeApi();
    await api.createNode({
      id,
      projectId: w.projectId,
      parentId,
      nodeType: "scene",
      title: id,
      content: parentId ? doc("本文") : "{}",
      sortOrder: "d1",
    });
    await api.saveSceneBeatsOnly(id, {
      projectId: w.projectId,
      baseVersion: (await api.getNode(id))!.version,
      unplacedBeatsDoc,
    });
    expect((await row(w, id)).unplaced_beats_doc).toBe(unplacedBeatsDoc);
  }

  async function deleteInTree(w: Workspace, id: string, chapter = false) {
    const { useTreeStore } = await renderer("@/features/tree/treeStore");
    const { useGlobalHistoryStore } = await renderer(
      "@/store/globalHistoryStore",
    );
    const tree = useTreeStore.getState();
    await tree.reloadTreeOrThrow(w.projectId);
    useGlobalHistoryStore.getState().clear();
    const deleted = chapter
      ? await tree.deleteNodes([id])
      : await tree.deleteNode(id);
    expect(deleted).toBe(true);
    expect(await row(w, id)).toEqual({});
    return useGlobalHistoryStore.getState();
  }

  async function deleteEntry(
    w: Workspace,
    table: "codex_entries" | "snippets",
    id: string,
    afterLoad?: () => Promise<void>,
  ) {
    const entries =
      table === "snippets"
        ? (await renderer("@/features/snippets/snippetStore")).useSnippetStore
        : (await renderer("@/features/codex/codexStore")).useCodexStore;
    const { useGlobalHistoryStore } = await renderer(
      "@/store/globalHistoryStore",
    );
    await entries.getState().loadEntries();
    await afterLoad?.();
    useGlobalHistoryStore.getState().clear();
    await entries.getState().remove(id);
    expect(await w.rows(`SELECT id FROM ${table} WHERE id = ?`, [id])).toEqual(
      [],
    );
    expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
    return useGlobalHistoryStore.getState();
  }

  async function seedFields(w: Workspace, prefix: string, body: string) {
    const scene = `${prefix}-scene`;
    const entry = `${prefix}-entry`;
    const snippet = `${prefix}-snippet`;
    const message = `${prefix}-message`;
    const db = await openSqliteInChildProcess(w.dbPath);
    try {
      await db
        .prepare("INSERT INTO chat_sessions (id, project_id) VALUES (?, ?)")
        .run(prefix, w.projectId);
      await db
        .prepare(
          `INSERT INTO chat_messages (id, session_id, role, content)
                        VALUES (?, ?, 'assistant', '出典')`,
        )
        .run(message, prefix);
      await db
        .prepare(
          `INSERT INTO tree_nodes
        (id, project_id, node_type, title, content, intent, pov_character_id, location_id,
         aliases, excluded_aliases, chronicle_start_time, chronicle_start_minute,
         chronicle_start_granularity, chronicle_end_time, chronicle_end_minute,
         chronicle_end_granularity, chronicle_precision)
        VALUES (?, ?, 'scene', '場面', ?, '狙い', ?, ?, '["別称"]', '["除外"]',
                100, 30, 'time', 101, 45, 'time', 'approx')`,
        )
        .run(scene, w.projectId, body, w.codexId, w.codexId);
      await db
        .prepare(
          `INSERT INTO codex_entries
        (id, project_id, type, name, content, context_mode, tags_cache, source_chat_message_id)
        SELECT ?, project_id, type, '項目', ?, 'hidden', '[{"name":"タグ","color":null}]', ? FROM codex_entries WHERE id = ?`,
        )
        .run(entry, body, message, w.codexId);
      await db
        .prepare(
          `INSERT INTO snippets
        (id, project_id, title, content, tags_cache, content_source, scene_id, source_chat_message_id, usage_count)
        VALUES (?, ?, '断片', ?, '["タグ"]', 'ai', ?, ?, 3)`,
        )
        .run(snippet, w.projectId, body, scene, message);
    } finally {
      await db.close();
    }
    return { scene, entry, snippet, message };
  }

  it.each([
    ["codex_entries", "ゴミ箱"],
    ["codex_entries", "取り消し"],
    ["snippets", "ゴミ箱"],
    ["snippets", "取り消し"],
  ] as const)(
    "%s の%sでタグ・Spotlight・会話の起点と関連行を復元する",
    async (table, path) => {
      const { w } = await prepare();
      const prefix = `links-${table}-${path}`;
      const codex = table === "codex_entries";
      const { entry, snippet, scene } = await seedFields(w, prefix, "{}");
      const id = codex ? entry : snippet;
      const tagTable = codex ? "codex_entry_tags" : "snippet_entry_tags";
      const owner = codex ? "entry_id" : "snippet_id";
      const target = codex ? "codex_entry_id" : "snippet_id";
      const anchor = codex ? "codex_anchor_id" : "snippet_anchor_id";
      const db = await openSqliteInChildProcess(w.dbPath);
      try {
        await db
          .prepare(`UPDATE ${table} SET tags_cache = NULL WHERE id = ?`)
          .run(id);
        await db
          .prepare(
            "INSERT INTO codex_tags (id, project_id, name) VALUES (?, ?, ?)",
          )
          .run(prefix, w.projectId, prefix);
        await db
          .prepare(`INSERT INTO ${tagTable} (${owner}, tag_id) VALUES (?, ?)`)
          .run(id, prefix);
        await db
          .prepare(
            `UPDATE chat_sessions SET ${anchor} = ?, title = '会話', updated_at = '固定' WHERE id = ?`,
          )
          .run(id, prefix);
        await db
          .prepare(
            `INSERT INTO chat_session_pinned_codex (id, session_id, ${target}, with_children, pin_source) VALUES (?, ?, ?, ?, ?)`,
          )
          .run(
            prefix,
            prefix,
            id,
            codex ? 1 : 0,
            codex ? "manual" : "chat_mention",
          );
        if (codex) {
          await db
            .prepare(
              "INSERT INTO scene_codex_pins (scene_id, entry_id, created_at) VALUES (?, ?, '保存時刻')",
            )
            .run(scene, entry);
          await db
            .prepare(
              "INSERT INTO codex_quick_pins (entry_id, created_at) VALUES (?, '保存時刻')",
            )
            .run(entry);
          await db
            .prepare(
              "INSERT INTO codex_dismissed_relations (entry_id, dismissed_id) VALUES (?, ?), (?, ?)",
            )
            .run(entry, w.codexId, w.codexId, entry);
          await db
            .prepare(
              "INSERT INTO events (id, project_id, title) VALUES (?, ?, '出来事')",
            )
            .run(prefix, w.projectId);
          await db
            .prepare(
              "INSERT INTO event_participants (event_id, codex_entry_id, role) VALUES (?, ?, '同行')",
            )
            .run(prefix, entry);
          await db
            .prepare(
              "INSERT INTO foreshadows (id, project_id, title, created_at, updated_at) VALUES (?, ?, '伏線', 1, 1)",
            )
            .run(prefix, w.projectId);
          await db
            .prepare(
              "INSERT INTO foreshadow_codex_links (foreshadow_id, codex_entry_id) VALUES (?, ?)",
            )
            .run(prefix, entry);
          await db
            .prepare(
              `INSERT INTO codex_detail_definitions (id, project_id, type_slug, name)
          SELECT ?, project_id, type, ? FROM codex_entries WHERE id = ?`,
            )
            .run(prefix, prefix, entry);
          await db
            .prepare(
              "INSERT INTO codex_detail_values (id, entry_id, definition_id, value) VALUES (?, ?, ?, '値')",
            )
            .run(prefix, entry, prefix);
          await db
            .prepare(
              "INSERT INTO codex_relations (id, project_id, from_codex_id, to_codex_id, label) VALUES (?, ?, ?, ?, '師匠')",
            )
            .run(prefix, w.projectId, entry, w.codexId);
        }
        const check = async (restored: string) => {
          const cache = await db
            .prepare(`SELECT tags_cache FROM ${table} WHERE id = ?`)
            .get(restored);
          expect(JSON.parse(String(cache?.tags_cache))).toEqual([
            { name: prefix, color: null },
          ]);
          expect(
            await db
              .prepare(`SELECT tag_id FROM ${tagTable} WHERE ${owner} = ?`)
              .all(restored),
          ).toEqual([{ tag_id: prefix }]);
          expect(
            await db
              .prepare(
                `SELECT ${anchor} AS owner, title, updated_at FROM chat_sessions WHERE id = ?`,
              )
              .get(prefix),
          ).toEqual({ owner: restored, title: "会話", updated_at: "固定" });
          expect(
            await db
              .prepare(
                `SELECT session_id, with_children, pin_source FROM chat_session_pinned_codex WHERE ${target} = ?`,
              )
              .all(restored),
          ).toEqual([
            {
              session_id: prefix,
              with_children: codex ? 1 : 0,
              pin_source: codex ? "manual" : "chat_mention",
            },
          ]);
          if (!codex) return;
          expect(await aiView(w, restored, scene)).toMatchObject({
            hidden: true,
            content: null,
          });
          expect(
            await db
              .prepare(
                "SELECT scene_id, created_at FROM scene_codex_pins WHERE entry_id = ?",
              )
              .all(restored),
          ).toEqual([{ scene_id: scene, created_at: "保存時刻" }]);
          expect(
            await db
              .prepare(
                "SELECT scene_id, role FROM scene_codex_mentions WHERE source = 'relation' AND codex_entry_id = ?",
              )
              .all(restored),
          ).toEqual([{ scene_id: scene, role: "mentioned" }]);
          expect(
            await db
              .prepare(
                "SELECT created_at FROM codex_quick_pins WHERE entry_id = ?",
              )
              .all(restored),
          ).toEqual([{ created_at: "保存時刻" }]);
          expect(
            await db
              .prepare(
                "SELECT entry_id, dismissed_id FROM codex_dismissed_relations WHERE entry_id = ? OR dismissed_id = ?",
              )
              .all(restored, restored),
          ).toEqual(
            expect.arrayContaining([
              { entry_id: restored, dismissed_id: w.codexId },
              { entry_id: w.codexId, dismissed_id: restored },
            ]),
          );
          expect(
            await db
              .prepare(
                "SELECT event_id, role FROM event_participants WHERE codex_entry_id = ?",
              )
              .all(restored),
          ).toEqual([{ event_id: prefix, role: "同行" }]);
          expect(
            await db
              .prepare(
                "SELECT foreshadow_id FROM foreshadow_codex_links WHERE codex_entry_id = ?",
              )
              .all(restored),
          ).toEqual([{ foreshadow_id: prefix }]);
          expect(
            await db
              .prepare(
                "SELECT definition_id, value FROM codex_detail_values WHERE entry_id = ?",
              )
              .all(restored),
          ).toEqual([{ definition_id: prefix, value: "値" }]);
          expect(
            await db
              .prepare(
                "SELECT to_codex_id, label FROM codex_relations WHERE from_codex_id = ?",
              )
              .all(restored),
          ).toEqual([{ to_codex_id: w.codexId, label: "師匠" }]);
        };
        const history = await deleteEntry(w, table, id);
        let restored = id;
        if (path === "ゴミ箱") {
          const result = await restoreFromTrash(w.projectId, id);
          expect(result.brokenLinks).toEqual([]);
          restored = result.newId;
        } else {
          await history.undo();
          await check(id);
          await history.redo();
          expect(
            await db.prepare(`SELECT id FROM ${table} WHERE id = ?`).all(id),
          ).toEqual([]);
          expect(
            await db
              .prepare(`SELECT tag_id FROM ${tagTable} WHERE ${owner} = ?`)
              .all(id),
          ).toEqual([]);
          await history.undo();
        }
        await check(restored);
        if (codex) {
          const api = await renderer("@/features/codex/api");
          await api.updateCodexEntry(w.projectId, restored, { name: "変更後" });
          await api.deleteCodexEntry(w.projectId, restored);
        } else {
          const api = await renderer("@/features/snippets/api");
          await api.updateSnippet(w.projectId, restored, { title: "変更後" });
          await api.deleteSnippet(w.projectId, restored);
        }
        expect(
          await db
            .prepare(`SELECT id FROM ${table} WHERE id = ?`)
            .all(restored),
        ).toEqual([]);
      } finally {
        await db.close();
      }
    },
  );

  it.each(["ゴミ箱", "取り消し"])(
    "章の%sで空の場面ごとに開示の欄を復元し、権限の記録を維持する",
    async (path) => {
      const { w } = await prepare();
      const chapter = `reveal-${path}`;
      const scenes = [`${chapter}-a`, `${chapter}-b`];
      const events = scenes.map((id) => `${id}-event`);
      const api = await treeApi();
      await api.createNode({
        id: chapter,
        projectId: w.projectId,
        nodeType: "folder",
        title: chapter,
        sortOrder: "f1",
      });
      const db = await openSqliteInChildProcess(w.dbPath);
      try {
        for (const [i, id] of scenes.entries()) {
          await api.createNode({
            id,
            projectId: w.projectId,
            nodeType: "scene",
            parentId: chapter,
            title: id,
            content: "{}",
            sortOrder: `f${i}`,
          });
          await db
            .prepare(
              "INSERT INTO events (id, project_id, title, reveal_scene_id, author_reveal_scene_id) VALUES (?, ?, '出来事', ?, ?)",
            )
            .run(events[i], w.projectId, id, id);
        }
        await db
          .prepare(
            `INSERT INTO narrative_field_authority (project_id, entity_kind, entity_id, field_path, owner_kind, updated_at)
        VALUES (?, 'chronicle-event', ?, '/title', 'human', '固定')`,
          )
          .run(w.projectId, events[0]);
        const authority = () =>
          db
            .prepare(
              "SELECT * FROM narrative_field_authority WHERE entity_id IN (?, ?) ORDER BY entity_id, field_path",
            )
            .all(...events);
        const reveals = () =>
          db
            .prepare(
              "SELECT reveal_scene_id, author_reveal_scene_id FROM events WHERE id IN (?, ?) ORDER BY id",
            )
            .all(...events);
        const before = await authority();
        const original = await reveals();
        const history = await deleteInTree(w, chapter, true);
        const blank = scenes.map(() => ({
          reveal_scene_id: null,
          author_reveal_scene_id: null,
        }));
        expect(await reveals()).toEqual(blank);
        if (path === "ゴミ箱") {
          const restored = [];
          for (const id of scenes) {
            const result = await restoreFromTrash(w.projectId, id);
            // 開示は控えから復元し、控えない紐づけは無い。章が無いことだけを知らせる。
            expect(result.brokenLinks).toEqual(["folder"]);
            restored.push({
              reveal_scene_id: result.newId,
              author_reveal_scene_id: result.newId,
            });
          }
          expect(await reveals()).toEqual(restored);
        } else {
          await history.undo();
          expect(await reveals()).toEqual(original);
          await history.redo();
          expect(await reveals()).toEqual(blank);
          await history.undo();
          expect(await reveals()).toEqual(original);
        }
        expect(await authority()).toEqual(before);
      } finally {
        await db.close();
      }
    },
  );

  it("断片の取り消しが失敗した時は保留中の記録を使い、本文の出所の印を復元する", async () => {
    const { w } = await prepare();
    const body = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "文章",
              marks: [{ type: "authorship", attrs: { source: "ai" } }],
            },
          ],
        },
      ],
    });
    const { snippet } = await seedFields(w, "retry-links", body);
    const db = await openSqliteInChildProcess(w.dbPath);
    try {
      await db.exec(
        `CREATE TRIGGER test_undo BEFORE INSERT ON snippets WHEN NEW.id = 'retry-links-snippet' BEGIN SELECT RAISE(ABORT, 'test'); END`,
      );
      const history = await deleteEntry(w, "snippets", snippet);
      await expect(history.undo()).rejects.toThrow();
      expect(
        await db.prepare("SELECT id FROM snippets WHERE id = ?").all(snippet),
      ).toEqual([]);
      const result = await restoreFromTrash(w.projectId, snippet);
      expect(result.brokenLinks).toEqual([]);
      expect(
        await db
          .prepare("SELECT content FROM snippets WHERE id = ?")
          .get(result.newId),
      ).toEqual({ content: body });
    } finally {
      await db.exec("DROP TRIGGER IF EXISTS test_undo");
      await db.close();
    }
  });

  it("場面の削除を取り消すと本文・狙い・作中日付・別名・視点人物・場所が一致する", async () => {
    const { w } = await prepare();
    const { scene } = await seedFields(w, "history-tree", doc("場面本文"));
    // 場面を、同じ親の最後の鍵の後ろ（重ならない鍵）に置く。seed の行と鍵が重なると、
    //  取り消しで鍵が振り直され、この試験の前提（取り消し後も同じ行）が崩れる。
    const keyed = await openSqliteInChildProcess(w.dbPath);
    const last = (await keyed
      .prepare(
        "SELECT MAX(sort_order) AS k FROM tree_nodes WHERE project_id = ? AND parent_id IS NULL AND id <> ?",
      )
      .get(w.projectId, scene)) as { k: string | null } | undefined;
    await keyed
      .prepare("UPDATE tree_nodes SET sort_order = ? WHERE id = ?")
      .run(`${last?.k ?? "a0"}V`, scene);
    await keyed.close();
    const before = withoutToken(await row(w, scene));
    const history = await deleteInTree(w, scene);
    await history.undo();
    expect(withoutToken(await row(w, scene))).toEqual(before);
  });

  it("断片の削除を取り消すと本文・タグの控え・場面・出典が一致する", async () => {
    const { w } = await prepare();
    const { snippet } = await seedFields(w, "history-snippet", doc("断片本文"));
    const read = () =>
      w.rows(
        `SELECT id, project_id, title, content, tags_cache, content_source,
      scene_id, source_chat_message_id FROM snippets WHERE id = ?`,
        [snippet],
      );
    const before = await read();
    const history = await deleteEntry(w, "snippets", snippet);
    await history.undo();
    expect(await read()).toEqual(before);
  });

  it("項目の削除を取り消すと本体・詳細値・双方向の関係・段階・タグ・子の親が一致する", async () => {
    const { w } = await prepare();
    const { entry, scene } = await seedFields(
      w,
      "history-codex",
      doc("項目本文"),
    );
    const db = await openSqliteInChildProcess(w.dbPath);
    try {
      await db
        .prepare(
          `UPDATE codex_entries SET aliases = '["別名"]', excluded_aliases = '["除外"]',
        readings = '{"項目":"こうもく"}', summary = '概要', icon = 'star', notes = '覚書',
        children_budget = 'generous' WHERE id = ?`,
        )
        .run(entry);
      await db
        .prepare(
          `INSERT INTO codex_entries (id, project_id, parent_id, type, name)
        SELECT 'history-child', project_id, id, type, '子' FROM codex_entries WHERE id = ?`,
        )
        .run(entry);
      await db
        .prepare(
          `INSERT INTO codex_detail_definitions (id, project_id, type_slug, name)
        SELECT 'history-def', project_id, type, '詳細' FROM codex_entries WHERE id = ?`,
        )
        .run(entry);
      await db
        .prepare(
          `INSERT INTO codex_detail_values (id, entry_id, definition_id, value)
        VALUES ('history-value', ?, 'history-def', '値')`,
        )
        .run(entry);
      await db
        .prepare(
          `INSERT INTO codex_relations (id, project_id, from_codex_id, to_codex_id, label)
        VALUES ('history-from', ?, ?, ?, '師匠'), ('history-to', ?, ?, ?, '弟子')`,
        )
        .run(w.projectId, entry, w.codexId, w.projectId, w.codexId, entry);
      await db
        .prepare(
          `INSERT INTO codex_entry_phases
        (id, entry_id, anchor_node_id, label, summary_override, context_mode_override)
        VALUES ('history-phase', ?, ?, '後半', '成長後', 'hidden')`,
        )
        .run(entry, scene);
      await db
        .prepare(
          `INSERT INTO codex_tags (id, project_id, name) VALUES ('history-tag', ?, 'タグ')`,
        )
        .run(w.projectId);
      await db
        .prepare(
          `INSERT INTO codex_entry_tags (entry_id, tag_id) VALUES (?, 'history-tag')`,
        )
        .run(entry);
    } finally {
      await db.close();
    }
    const read = () =>
      Promise.all([
        w.rows(
          `SELECT id, project_id, parent_id, type, name, aliases, excluded_aliases, readings,
        summary, content, icon, tags_cache, context_mode, children_budget, source_chat_message_id, notes
        FROM codex_entries WHERE id = ?`,
          [entry],
        ),
        w.rows(
          "SELECT id, definition_id, value FROM codex_detail_values WHERE entry_id = ?",
          [entry],
        ),
        w.rows(
          `SELECT id, from_codex_id, to_codex_id, label FROM codex_relations
        WHERE from_codex_id = ? OR to_codex_id = ? ORDER BY id`,
          [entry, entry],
        ),
        w.rows(
          `SELECT id, anchor_node_id, label, summary_override, context_mode_override
        FROM codex_entry_phases WHERE entry_id = ?`,
          [entry],
        ),
        w.rows("SELECT tag_id FROM codex_entry_tags WHERE entry_id = ?", [
          entry,
        ]),
        w.rows("SELECT id FROM codex_entries WHERE parent_id = ?", [entry]),
      ]);
    const before = await read();
    expect(before.map((rows) => rows.length)).toEqual([1, 1, 2, 1, 1, 1]);
    const history = await deleteEntry(w, "codex_entries", entry);
    await history.undo();
    expect(await read()).toEqual(before);
  });

  it("本文が空の場面を狙い・作中日付・別名・視点人物・場所付きで復元し、編集と削除を行う", async () => {
    const { w } = await prepare();
    const { scene } = await seedFields(w, "trash-tree", "{}");
    await deleteInTree(w, scene);
    const { newId, brokenLinks } = await restoreFromTrash(w.projectId, scene);
    expect(await row(w, newId)).toMatchObject({
      intent: "狙い",
      aliases: '["別称"]',
      excluded_aliases: '["除外"]',
      chronicle_start_time: 100,
      chronicle_start_minute: 30,
      chronicle_start_granularity: "time",
      chronicle_end_time: 101,
      chronicle_end_minute: 45,
      chronicle_end_granularity: "time",
      chronicle_precision: "approx",
      pov_character_id: w.codexId,
      location_id: w.codexId,
    });
    expect(brokenLinks).toEqual([]);
    const api = await treeApi();
    await api.updateNode(newId, { title: "変更後" });
    expect((await row(w, newId)).title).toBe("変更後");
    await api.deleteNode(newId, w.projectId);
    expect(await row(w, newId)).toEqual({});
  });

  it("本文が空の項目をタグ・出典・表示設定付きで復元し、編集と削除を行う", async () => {
    const { w } = await prepare();
    const { entry, message } = await seedFields(w, "trash-codex", "{}");
    await deleteEntry(w, "codex_entries", entry);
    const { newId, brokenLinks } = await restoreFromTrash(w.projectId, entry);
    const read = () =>
      w.rows(
        "SELECT name, context_mode, tags_cache, source_chat_message_id FROM codex_entries WHERE id = ?",
        [newId],
      );
    expect(await read()).toEqual([
      {
        name: "項目",
        context_mode: "hidden",
        tags_cache: '[{"name":"タグ","color":null}]',
        source_chat_message_id: message,
      },
    ]);
    expect(brokenLinks).toEqual([]);
    const api = await renderer("@/features/codex/api");
    await api.updateCodexEntry(w.projectId, newId, { name: "変更後" });
    expect((await read())[0].name).toBe("変更後");
    await api.deleteCodexEntry(w.projectId, newId);
    expect(await read()).toEqual([]);
  });

  it("本文が空の断片をタグ・削除時点の利用回数・出典付きで復元し、編集と削除を行う", async () => {
    const { w } = await prepare();
    const { snippet, message } = await seedFields(
      w,
      "trash-snippet",
      '{"type":"doc","content":[]}',
    );
    const api = await renderer("@/features/snippets/api");
    await deleteEntry(w, "snippets", snippet, () =>
      api.incrementSnippetUsageCount(w.projectId, snippet),
    );
    const { newId, brokenLinks } = await restoreFromTrash(w.projectId, snippet);
    const read = () =>
      w.rows(
        "SELECT title, tags_cache, usage_count, source_chat_message_id FROM snippets WHERE id = ?",
        [newId],
      );
    expect(await read()).toEqual([
      {
        title: "断片",
        tags_cache: '["タグ"]',
        usage_count: 4,
        source_chat_message_id: message,
      },
    ]);
    expect(brokenLinks).toEqual([]);
    await api.updateSnippet(w.projectId, newId, { title: "変更後" });
    expect((await read())[0].title).toBe("変更後");
    await api.deleteSnippet(w.projectId, newId);
    expect(await read()).toEqual([]);
  });

  it("既定値だけの空の場面は記録しない", async () => {
    const { w, store, trash } = await prepare();
    const id = "trash-empty-scene";
    await sceneWithBeats(w, id, "[]");
    await deleteInTree(w, id);
    await store.flushPendingTrashItemsStrict();
    expect(
      (await trash.listTrashItems(w.projectId)).some(
        ({ payload }) => "originalId" in payload && payload.originalId === id,
      ),
    ).toBe(false);
  });

  it("行を読めなかった空の場面も記録し、復元時に作中日付と別名を知らせる", async () => {
    const { w } = await prepare();
    const id = "trash-unreadable-scene";
    await sceneWithBeats(w, id, "[]");
    const api = await treeApi();
    const read = vi.spyOn(api, "loadTreeNodeRestoreSnapshot");
    const taken = vi.spyOn(api, "takeDeletedRowSnapshots");
    try {
      read.mockRejectedValueOnce(new Error("read"));
      // 削除の取引の行も得られない（行が読めないとは、どちらの読みでも行が無いこと）。
      taken.mockReturnValueOnce(new Map());
      await deleteInTree(w, id);
    } finally {
      read.mockRestore();
      taken.mockRestore();
    }
    const { newId, brokenLinks } = await restoreFromTrash(w.projectId, id);
    expect(brokenLinks).toEqual(["chronicle", "aliases"]);
    expect(await row(w, newId)).toMatchObject({
      chronicle_start_time: null,
      aliases: "[]",
      excluded_aliases: "[]",
    });
  });

  it("やり直しで行を読めなかった場面は前回の狙いを復元して作中日付と別名を知らせる", async () => {
    const { w } = await prepare();
    const { scene } = await seedFields(w, "trash-redo-read", "{}");
    const history = await deleteInTree(w, scene);
    await history.undo();
    expect((await row(w, scene)).intent).toBe("狙い");
    const api = await treeApi();
    const read = vi.spyOn(api, "loadTreeNodeRestoreSnapshot");
    const taken = vi.spyOn(api, "takeDeletedRowSnapshots");
    try {
      read.mockResolvedValueOnce(null);
      // やり直しの削除の取引の行も得られない。前回の控えが残る。
      taken.mockReturnValueOnce(new Map());
      await history.redo();
    } finally {
      read.mockRestore();
      taken.mockRestore();
    }
    expect(await row(w, scene)).toEqual({});
    const { newId, brokenLinks } = await restoreFromTrash(w.projectId, scene);
    expect(brokenLinks).toEqual(["chronicle", "aliases"]);
    expect(await row(w, newId)).toMatchObject({
      intent: "狙い",
      chronicle_start_time: null,
      aliases: "[]",
      excluded_aliases: "[]",
    });
  });

  it("旧形式の作中日付だけの場面を既定値で復元して知らせる", async () => {
    const { w } = await prepare();
    const id = "trash-legacy-date";
    const db = await openSqliteInChildProcess(w.dbPath);
    try {
      await db
        .prepare(
          `INSERT INTO tree_nodes (id, project_id, node_type, chronicle_start_time, chronicle_start_granularity)
        VALUES (?, ?, 'scene', 10, 'legacy')`,
        )
        .run(id, w.projectId);
    } finally {
      await db.close();
    }
    await deleteInTree(w, id);
    const { newId, brokenLinks } = await restoreFromTrash(w.projectId, id);
    expect(brokenLinks).toEqual(["chronicle"]);
    expect(await row(w, newId)).toMatchObject({
      chronicle_start_time: null,
      chronicle_start_granularity: "none",
    });
  });

  it("場面パネルへの復元で、紐づけの控えが無い記録は一度だけ知らせる", async () => {
    const { w, store, trash } = await prepare();
    const id = "trash-drop";
    await sceneWithBeats(w, id, beats);
    await deleteInTree(w, id);
    await store.flushPendingTrashItemsStrict();
    // 控えを持たない記録の形にする。
    const db = await openSqliteInChildProcess(w.dbPath);
    try {
      await db
        .prepare("DELETE FROM trash_link_snapshots WHERE original_id = ?")
        .run(id);
    } finally {
      await db.close();
    }
    const item = (await trash.listTrashItems(w.projectId)).find(
      ({ payload }) => "originalId" in payload && payload.originalId === id,
    )!;
    const { pickupAndDispatch } = await renderer(
      "@/features/trash-bin/pickupHandlers",
    );
    const { toast } = await renderer("sonner");
    const warning = vi.spyOn(toast, "warning").mockReturnValue(1);
    const success = vi.spyOn(toast, "success").mockReturnValue(2);
    try {
      const result = await pickupAndDispatch(
        item,
        { kind: "scenes-panel" },
        { x: 0, y: 0 },
      );
      if (!result.ok) throw new Error(result.reason);
      expect(warning.mock.calls).toEqual([
        ["この記録は紐づけを保存していないため、紐づけは戻りません"],
      ]);
      expect(success).toHaveBeenCalledExactlyOnceWith("復元しました");
      expect(success).toHaveBeenCalledBefore(warning);
      expect((await row(w, result.newId)).unplaced_beats_doc).toBe(beats);
    } finally {
      warning.mockRestore();
      success.mockRestore();
    }
  });

  it.each([
    ["foreshadows", "ゴミ箱", "戻す"],
    ["foreshadows", "取り消し", "戻す"],
    ["foreshadows", "ゴミ箱", "戻さない"],
    ["foreshadows", "取り消し", "戻さない"],
    ["events", "ゴミ箱", "戻す"],
    ["events", "取り消し", "戻す"],
  ] as const)(
    "復元より前の%sの編集を履歴で戻せる（%s、紐づけを%s）",
    async (table, path, links) => {
      const { w, store, trash } = await prepare();
      const prefix = `history-${table}-${path}-${links}`;
      const entry = `${prefix}-entry`;
      const foreshadow = table === "foreshadows";
      const { createCodexEntry } = await renderer("@/features/codex/api");
      await createCodexEntry({
        id: entry,
        projectId: w.projectId,
        type: "character",
        name: entry,
        summary: "",
        content: "{}",
        contextMode: "mentioned",
        childrenBudget: "none",
      });
      const { useCodexStore } = await renderer("@/features/codex/codexStore");
      const { useForeshadowStore } = await renderer(
        "@/features/foreshadow/foreshadowStore",
      );
      const { useGlobalHistoryStore } = await renderer(
        "@/store/globalHistoryStore",
      );
      const { registerRestoredLinkListsReloader } = await renderer(
        "@/features/trash-bin/restoreLinks",
      );
      const { reloadRestoredLinkLists } = await renderer(
        "@/application/composition/restoredLinkListsComposition",
      );
      registerRestoredLinkListsReloader(reloadRestoredLinkLists);
      const history = useGlobalHistoryStore.getState;
      const db = await openSqliteInChildProcess(w.dbPath);
      const { toast } = await renderer("sonner");
      const warning = vi.spyOn(toast, "warning").mockReturnValue(1);
      try {
        let target = prefix;
        if (foreshadow) {
          await useForeshadowStore.getState().load(w.projectId);
          target = (
            await useForeshadowStore
              .getState()
              .create({ projectId: w.projectId, title: "変更前" })
          ).id;
          await db
            .prepare(
              "INSERT INTO foreshadow_codex_links (foreshadow_id, codex_entry_id) VALUES (?, ?)",
            )
            .run(target, entry);
        } else {
          await db
            .prepare(
              "INSERT INTO events (id, project_id, title) VALUES (?, ?, '変更前')",
            )
            .run(target, w.projectId);
          await db
            .prepare(
              "INSERT INTO event_participants (event_id, codex_entry_id) VALUES (?, ?)",
            )
            .run(target, entry);
        }
        const current = () =>
          db
            .prepare(`SELECT title, version FROM ${table} WHERE id = ?`)
            .get(target);
        const edit = async () => {
          if (foreshadow) {
            await useForeshadowStore
              .getState()
              .update(target, { title: "変更後" }, w.projectId);
          } else {
            const { updateEvent } = await renderer("@/features/chronicle/api");
            await updateEvent(target, w.projectId, { title: "変更後" });
          }
          expect((await current())?.title).toBe("変更後");
        };
        // 紐づけの復元は、出来事の版を進めて履歴を付け替え、伏線の版は変えない。
        const restoredVersion = async (edited: unknown) => {
          if (links !== "戻す") return;
          const version = (await current())?.version;
          if (foreshadow) expect(version).toBe(edited);
          else expect(version).toBeGreaterThan(Number(edited));
        };
        const remove = async () => {
          await useCodexStore.getState().loadEntries();
          await useCodexStore.getState().remove(entry);
          if (links === "戻さない") {
            await db
              .prepare("DELETE FROM trash_link_snapshots WHERE original_id = ?")
              .run(entry);
          }
        };

        history().clear();
        let restored = entry;
        if (path === "取り消し") {
          await edit();
          await remove();
          const edited = await current();
          await history().undo();
          await restoredVersion(edited?.version);
        } else {
          await remove();
          await edit();
          const edited = await current();
          await store.flushPendingTrashItemsStrict();
          const item = (await trash.listTrashItems(w.projectId)).find(
            ({ payload }) =>
              "originalId" in payload && payload.originalId === entry,
          )!;
          const { pickupAndDispatch } = await renderer(
            "@/features/trash-bin/pickupHandlers",
          );
          const result = await pickupAndDispatch(
            item,
            { kind: "codex-panel" },
            { x: 0, y: 0 },
          );
          if (!result.ok) throw new Error(result.reason);
          restored = result.newId;
          await restoredVersion(edited?.version);
        }
        const linked = () =>
          db
            .prepare(
              foreshadow
                ? "SELECT foreshadow_id FROM foreshadow_codex_links WHERE codex_entry_id = ?"
                : "SELECT event_id FROM event_participants WHERE codex_entry_id = ?",
            )
            .all(restored);
        expect(await linked()).toHaveLength(links === "戻す" ? 1 : 0);

        await history().undo();
        expect((await current())?.title).toBe("変更前");
        await history().redo();
        expect((await current())?.title).toBe("変更後");
        await history().undo();
        expect((await current())?.title).toBe("変更前");
        expect(await linked()).toHaveLength(links === "戻す" ? 1 : 0);
      } finally {
        warning.mockRestore();
        await db.close();
      }
    },
  );

  it("場面の削除直後の取り消しで未配置ビートを復元する", async () => {
    const { w } = await prepare();
    const id = "undo-beats";
    await sceneWithBeats(w, id, beats);
    const history = await deleteInTree(w, id);
    await history.undo();
    expect((await row(w, id)).unplaced_beats_doc).toBe(beats);
  });

  it("読めないメモを含むまとめての削除は何も消さず、読めるようになれば削除して元のまま取り消せる", async () => {
    const { w } = await prepare();
    const api = await treeApi();
    const [folder, scene, note] = ["read-folder", "read-scene", "read-note"];
    const node = { projectId: w.projectId, sortOrder: "d3" };
    await api.createNode({
      ...node,
      id: folder,
      nodeType: "folder",
      title: "章",
    });
    await api.createNode({
      ...node,
      id: scene,
      nodeType: "scene",
      title: "場面",
      content: doc("場面の本文"),
    });
    await api.createNode({
      ...node,
      id: note,
      parentId: folder,
      nodeType: "note",
      title: "メモ",
      content: doc("メモの本文"),
    });
    await api.updateNode(note, { contextMode: "hidden" });
    const rows = async () =>
      Promise.all(
        [folder, scene, note].map(async (id) => withoutToken(await row(w, id))),
      );
    const before = await rows();
    // 取り消しの控えに使う列の読みだけを、メモを含む時に失敗させる。
    const bridge = (
      globalThis as unknown as {
        window: {
          grimodex: {
            invoke(
              cmd: string,
              args?: Record<string, unknown>,
            ): Promise<Envelope>;
          };
        };
      }
    ).window.grimodex;
    const invoke = bridge.invoke;
    let refused = 0;
    const refuseNoteRead: typeof invoke = async (cmd, args) => {
      const request = JSON.stringify(args ?? {});
      if (
        cmd === "db_execute" &&
        request.includes("placed_beat_preview") &&
        request.includes(note)
      ) {
        refused++;
        throw new Error("read failed");
      }
      return invoke(cmd, args);
    };
    const ids = [folder, note, scene];
    const present = async () =>
      (
        await w.rows(
          "SELECT id FROM tree_nodes WHERE id IN (?, ?, ?) ORDER BY id",
          ids,
        )
      ).map((found) => found.id);
    const { useTreeStore } = await renderer("@/features/tree/treeStore");
    const { useGlobalHistoryStore } = await renderer(
      "@/store/globalHistoryStore",
    );
    const tree = useTreeStore.getState();
    await tree.reloadTreeOrThrow(w.projectId);
    useGlobalHistoryStore.getState().clear();

    bridge.invoke = refuseNoteRead;
    try {
      expect(await tree.deleteNodes([scene, folder])).toBe(false);
      expect(await tree.deleteNode(folder)).toBe(false);
    } finally {
      bridge.invoke = invoke;
    }
    // まとめ読み、1 件ずつの読み、章だけの削除の読み。
    expect(refused).toBe(3);
    expect(await present()).toEqual(ids);
    expect(useGlobalHistoryStore.getState().past).toEqual([]);

    expect(await tree.deleteNodes([scene, folder])).toBe(true);
    expect(await present()).toEqual([]);
    await useGlobalHistoryStore.getState().undo();
    await useGlobalHistoryStore.getState().undo();
    expect(await rows()).toEqual(before);
    expect(before[2]).toMatchObject({
      context_mode: "hidden",
      content: doc("メモの本文"),
    });
  });

  it("本文が空の場面をゴミ箱から未配置ビートとプレビュー付きで復元する", async () => {
    const { w } = await prepare();
    const id = "trash-beats";
    await sceneWithBeats(w, id, beats);
    await deleteInTree(w, id);
    const { newId } = await restoreFromTrash(w.projectId, id);
    expect(await row(w, newId)).toMatchObject({
      unplaced_beats_doc: beats,
      unplaced_beat_preview: '["前 後"]',
    });
  });

  it("章の削除で場面ごとの未配置ビートを控え、取り消しには配列を使う", async () => {
    const { w } = await prepare();
    const folder = "trash-beats-folder";
    const api = await treeApi();
    await api.createNode({
      id: folder,
      projectId: w.projectId,
      nodeType: "folder",
      title: "章",
      sortOrder: "d2",
    });
    const many = JSON.stringify([
      null,
      { content: null },
      ...Array.from({ length: 10 }, (_, i) => ({
        content: [null, { text: `${i}\t\n${"あ".repeat(64)}` }],
      })),
    ]);
    const scenes = [
      ["beats-text", "not-json", "[]"],
      ["beats-object", "{}", "[]"],
      ["beats-null", '[null,{"content":null}]', '[null,{"content":null}]'],
      ["beats-valid", many, many],
    ] as const;
    const previews = new Map<string, unknown>();
    for (const [id, raw] of scenes) {
      await sceneWithBeats(w, id, raw, folder);
      previews.set(id, (await row(w, id)).unplaced_beat_preview);
    }
    const history = await deleteInTree(w, folder, true);
    for (const [id, raw] of scenes) {
      const { newId } = await restoreFromTrash(w.projectId, id);
      expect(await row(w, newId)).toMatchObject({
        unplaced_beats_doc: raw,
        unplaced_beat_preview: previews.get(id),
      });
    }
    await history.undo();
    for (const [id, , expected] of scenes) {
      expect((await row(w, id)).unplaced_beats_doc).toBe(expected);
    }
  });

  it("a Scene: database and file stickies come back on the restored Scene", async () => {
    const { w, add, memory, hooks } = await prepare();
    const api = await treeApi();
    const id = "trash-sticky-scene";
    await api.createNode({
      id,
      projectId: w.projectId,
      nodeType: "scene",
      title: "付箋つきの場面",
      content: doc("本文"),
      sortOrder: "c1",
    });
    await add({ kind: "tree", id, storage: "database" }, wanted("一枚目", 1));
    await add({ kind: "tree", id, storage: "database" }, wanted("二枚目", 2));
    await add({ kind: "tree", id, storage: "file" }, wanted("三枚目", 3));

    const stickies = memory.createOwnerStickyMemory(w.projectId);
    await stickies.capture(id, memory.treeStickyKeys(id));
    await api.deleteNode(id, w.projectId);
    hooks.captureSceneDeletion({
      projectId: w.projectId,
      node: {
        id,
        projectId: w.projectId,
        title: "付箋つきの場面",
        parentId: null,
        nodeType: "scene",
        synopsis: null,
        status: null,
        sortOrder: "c1",
        storyTimeOrder: null,
        storyTimeLabel: null,
        povCharacterId: null,
        locationId: null,
        charCount: 2,
      },
      content: doc("本文"),
      folderHintName: null,
      tempId: "trash-sticky-scene-item",
      stickies: stickies.captured(id),
    });

    const restored = await restoreFromTrash(w.projectId, id);
    expect(restored.brokenLinks).not.toContain("stickies");
    expect(
      await listShapes(w.projectId, {
        kind: "tree",
        id: restored.newId,
        storage: "database",
      }),
    ).toEqual([wanted("一枚目", 1), wanted("二枚目", 2), wanted("三枚目", 3)]);
  });

  it("a Codex entry: the base sticky comes back on the restored entry", async () => {
    const { w, add, memory, hooks } = await prepare();
    const codex = await renderer("@/features/codex/api");
    const { codexStickyKeys } = await renderer(
      "@/features/codex/codexStickyKeys",
    );
    const id = "trash-sticky-codex";
    const [{ slug }] = await w.rows<{ slug: string }>(
      "SELECT slug FROM codex_types WHERE project_id = ? ORDER BY slug LIMIT 1",
      [w.projectId],
    );
    const entry = {
      id,
      projectId: w.projectId,
      type: slug,
      name: "付箋つきの項目",
      summary: "概要",
      content: doc("本文"),
      contextMode: "mentioned",
      childrenBudget: "compact",
    };
    await codex.createCodexEntry(entry);
    await add({ kind: "codex", id, phaseId: null }, wanted("項目の付箋", 1));

    const stickies = memory.createOwnerStickyMemory(w.projectId);
    await stickies.capture(id, codexStickyKeys(id));
    await codex.deleteCodexEntry(w.projectId, id);
    hooks.captureCodexDeletion({
      projectId: w.projectId,
      entry,
      categoryLabel: null,
      iconName: null,
      tempId: "trash-sticky-codex-item",
      stickies: stickies.captured(id),
    });

    const restored = await restoreFromTrash(w.projectId, id);
    expect(restored.brokenLinks).not.toContain("stickies");
    expect(
      await listShapes(w.projectId, {
        kind: "codex",
        id: restored.newId,
        phaseId: null,
      }),
    ).toEqual([wanted("項目の付箋", 1)]);
  });

  it("a Snippet: the sticky comes back on the restored Snippet", async () => {
    const { w, add, memory, hooks } = await prepare();
    const snippets = await renderer("@/features/snippets/api");
    const id = "trash-sticky-snippet";
    const snippet = {
      id,
      projectId: w.projectId,
      title: "付箋つきの断片",
      content: doc("本文"),
    };
    await snippets.createSnippet(snippet);
    await add({ kind: "snippet", id }, wanted("断片の付箋", 1));

    const stickies = memory.createOwnerStickyMemory(w.projectId);
    await stickies.capture(id, memory.snippetStickyKeys(id));
    await snippets.deleteSnippet(w.projectId, id);
    hooks.captureSnippetDeletion({
      projectId: w.projectId,
      snippet,
      tempId: "trash-sticky-snippet-item",
      stickies: stickies.captured(id),
    });

    const restored = await restoreFromTrash(w.projectId, id);
    expect(restored.brokenLinks).not.toContain("stickies");
    expect(
      await listShapes(w.projectId, { kind: "snippet", id: restored.newId }),
    ).toEqual([wanted("断片の付箋", 1)]);
  });
});

// Opening a Project prunes its expired Trash. The open holds a quiescence lease
// while it loads, so the prune must run after writes are admitted again.
describe("Opening a Project prunes the expired Trash (real Main + Native)", () => {
  it("removes a record past the retention days and keeps a younger one", async () => {
    const w = await workspace();
    const trash = await renderer("@/features/trash-bin/api");
    const { useTrashBinStore } = await renderer(
      "@/features/trash-bin/trashBinStore",
    );
    const { useSettingsStore } = await renderer(
      "@/features/settings/settingsStore",
    );
    const { scheduledTrashPrune } = await renderer(
      "@/features/trash-bin/retention",
    );
    const { projectLifecycleParticipants } = await renderer(
      "@/application/project/defaultProjectLifecycle",
    );
    const { acquireQuiescenceLease } = await renderer(
      "@/application/lifecycle/quiescenceLease",
    );
    const daysAgo = (days: number): string =>
      new Date(Date.now() - days * 86_400_000).toISOString();
    const add = async (id: string, deletedAt: string): Promise<void> => {
      await trash.createTrashItem(
        {
          projectId: w.projectId,
          kind: "text-fragment",
          subKind: "text-fragment",
          originSceneId: null,
          originCodexId: null,
          previewText: id,
          previewMeta: null,
          payload: { text: id, spans: [] },
        },
        { id, charCount: id.length, isInteresting: false, deletedAt },
      );
    };
    useTrashBinStore.getState().resetForProject(w.projectId);
    await add("retention-expired", daysAgo(61));
    await add("retention-young", daysAgo(1));
    await useSettingsStore.getState().loadAll(w.projectId);

    const left = async (): Promise<string[]> =>
      (
        await w.rows<{ id: string }>(
          "SELECT id FROM trash_items WHERE id LIKE 'retention-%' ORDER BY id",
        )
      ).map((row) => row.id);
    const trashLoad = projectLifecycleParticipants.find(
      (participant) => participant.id === "trash-load",
    )!;

    const lease = acquireQuiescenceLease("project-load");
    lease.openTargetReadPhase();
    try {
      await trashLoad.hydrateOptional!({
        projectId: w.projectId,
        workspaceOpenRevision: 1,
      });
      expect(await left()).toEqual(["retention-expired", "retention-young"]);
    } finally {
      lease.release();
    }
    await scheduledTrashPrune();

    expect(await left()).toEqual(["retention-young"]);
    const listed = useTrashBinStore.getState().items;
    expect(listed.has("retention-young")).toBe(true);
    expect(listed.has("retention-expired")).toBe(false);
  });
});

// ゴミ箱の控えから項目と段階を復元する。
describe("Trash restore brings back the Codex phases (real Main + Native)", () => {
  interface PhaseRow {
    id: string;
    anchor_node_id: string | null;
    label: string;
    summary_override: string | null;
    content_override: string | null;
    context_mode_override: string | null;
    version: number;
  }
  const doc = (text: string): string =>
    JSON.stringify({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    });

  async function modules() {
    const [hooks, store, trash, codex, phases, details, snapshot] =
      await Promise.all([
        renderer("@/features/trash-bin/captureHooks"),
        renderer("@/features/trash-bin/trashBinStore"),
        renderer("@/features/trash-bin/api"),
        renderer("@/features/codex/api"),
        renderer("@/features/codex/phaseApi"),
        renderer("@/features/codex/detailApi"),
        renderer("@/features/trash-bin/codexPhaseSnapshot"),
      ]);
    return { hooks, store, trash, codex, phases, details, snapshot };
  }

  async function seed() {
    const w = await workspace();
    const m = await modules();
    m.store.useTrashBinStore.getState().resetForProject(w.projectId);
    const [{ slug }] = await w.rows<{ slug: string }>(
      "SELECT slug FROM codex_types WHERE project_id = ? ORDER BY slug LIMIT 1",
      [w.projectId],
    );
    const entryOf = (id: string, over: Partial<CodexEntryFixture> = {}) => ({
      id,
      projectId: w.projectId,
      type: slug,
      name: "フェーズつきの項目",
      summary: "概要",
      content: doc("本文"),
      contextMode: "mentioned",
      childrenBudget: "compact",
      ...over,
    });
    return { w, m, slug, entryOf };
  }

  async function restoreFromTrash(
    projectId: string,
    originalId: string,
  ): Promise<{ newId: string; brokenLinks: string[] }> {
    const { store, trash } = await modules();
    await store.flushPendingTrashItemsStrict();
    const items = (await trash.listTrashItems(projectId)) as Array<
      TrashItemData & { payload: { originalId?: string } }
    >;
    const item = items.find((it) => it.payload.originalId === originalId);
    expect(item).toBeDefined();
    return trash.restoreStructuralTrashItem(item!);
  }

  async function phaseRows(
    w: Awaited<ReturnType<typeof workspace>>,
    entryId: string,
  ): Promise<PhaseRow[]> {
    return w.rows<PhaseRow>(
      `SELECT id, anchor_node_id, label, summary_override, content_override,
              context_mode_override, version
         FROM codex_entry_phases WHERE entry_id = ? ORDER BY label`,
      [entryId],
    );
  }

  async function entryMode(
    w: Awaited<ReturnType<typeof workspace>>,
    entryId: string,
  ): Promise<string | undefined> {
    const [row] = await w.rows<{ context_mode: string }>(
      "SELECT context_mode FROM codex_entries WHERE id = ?",
      [entryId],
    );
    return row?.context_mode;
  }

  it("削除の応答から段階の表示設定と値とアンカーを復元する", async () => {
    const { w, m, slug, entryOf } = await seed();
    const id = "trash-phase-entry";
    const scene = "trash-phase-scene";
    await (
      await treeApi()
    ).createNode({
      id: scene,
      projectId: w.projectId,
      nodeType: "scene",
      title: "アンカーの場面",
      content: doc("本文"),
      sortOrder: "c11",
    });
    const entry = entryOf(id);
    await m.codex.createCodexEntry(entry);
    await m.details.createDefinition({
      id: "trash-phase-def",
      projectId: w.projectId,
      typeSlug: slug,
      name: "段階の値",
    });
    await m.phases.createPhase({
      id: "trash-phase-open",
      entryId: id,
      anchorNodeId: scene,
      label: "前半",
      summaryOverride: "前半の概要",
      contextModeOverride: null,
    });
    await m.phases.createPhase({
      id: "trash-phase-hidden",
      entryId: id,
      anchorNodeId: null,
      label: "後半",
      contentOverride: doc("後半だけの内容"),
      contextModeOverride: "hidden",
    });
    await m.phases.upsertDetailOverride(
      "trash-phase-hidden",
      "trash-phase-def",
      "後半の値",
    );
    const before = await phaseRows(w, id);
    expect(before).toHaveLength(2);

    const deleted = await m.codex.deleteCodexEntry(w.projectId, id);
    const phases = deleted?.deletedPhases;
    if (!Array.isArray(phases)) throw new Error("段階の控えが必要です");
    const db = await openSqliteInChildProcess(w.dbPath, { readOnly: true });
    try {
      const columns = await db
        .prepare("PRAGMA table_info(codex_entry_phases)")
        .all();
      for (const { name } of columns) {
        const field = String(name).replace(/_([a-z])/g, (_, c: string) =>
          c.toUpperCase(),
        );
        for (const phase of phases) expect(phase).toHaveProperty(field);
      }
    } finally {
      await db.close();
    }
    expect(phases).toContainEqual(
      expect.objectContaining({
        id: "trash-phase-hidden",
        contextModeOverride: "hidden",
      }),
    );
    expect(await phaseRows(w, id)).toHaveLength(0);
    m.hooks.captureCodexDeletion({
      projectId: w.projectId,
      entry,
      categoryLabel: null,
      iconName: null,
      tempId: "trash-phase-entry-item",
      stickies: [],
      phases,
    });

    const restored = await restoreFromTrash(w.projectId, id);
    expect(restored.brokenLinks).toEqual(["linksNotSaved"]);
    const after = await phaseRows(w, restored.newId);
    expect(after).toHaveLength(2);
    // Every copied column matches except the id (derived for the new entry).
    const strip = (rows: PhaseRow[]) =>
      rows.map(({ id: _id, ...rest }) => rest);
    expect(strip(after)).toEqual(strip(before));
    const hidden = after.find((row) => row.label === "後半")!;
    expect(hidden.context_mode_override).toBe("hidden");
    expect(
      await w.rows(
        "SELECT definition_id, value FROM codex_phase_detail_overrides WHERE phase_id = ?",
        [hidden.id],
      ),
    ).toEqual([{ definition_id: "trash-phase-def", value: "後半の値" }]);
    // The entry itself stays visible; only the phase's own content is hidden.
    expect(await entryMode(w, restored.newId)).toBe("mentioned");
    // `createPhase` marks the Impact baseline fail-closed before it makes a hidden
    // phase. A restored entry has a new id and the old baseline went with the delete
    // (ON DELETE CASCADE), so there is no row for the mark to land on (DR-M2R-19).
    expect(
      await w.rows(
        "SELECT entry_id FROM impact_review_baselines WHERE entry_id IN (?, ?)",
        [id, restored.newId],
      ),
    ).toEqual([]);
  });

  it("an anchor Scene deleted after the capture: the phase comes back with no anchor and is still hidden", async () => {
    const { w, m, entryOf } = await seed();
    const id = "trash-phase-anchor-entry";
    const scene = "trash-phase-anchor-scene";
    const tree = await treeApi();
    await tree.createNode({
      id: scene,
      projectId: w.projectId,
      nodeType: "scene",
      title: "消える場面",
      content: doc("本文"),
      sortOrder: "c12",
    });
    const entry = entryOf(id);
    await m.codex.createCodexEntry(entry);
    await m.phases.createPhase({
      id: "trash-phase-anchor-phase",
      entryId: id,
      anchorNodeId: scene,
      label: "後半",
      contextModeOverride: "hidden",
    });
    const phases = await m.snapshot.readCodexPhasesForTrash(id);
    await m.codex.deleteCodexEntry(w.projectId, id);
    m.hooks.captureCodexDeletion({
      projectId: w.projectId,
      entry,
      categoryLabel: null,
      iconName: null,
      tempId: "trash-phase-anchor-item",
      stickies: [],
      phases,
    });
    await tree.deleteNode(scene, w.projectId);

    const restored = await restoreFromTrash(w.projectId, id);
    expect(restored.brokenLinks).toContain("phaseAnchor");
    const [row] = await phaseRows(w, restored.newId);
    expect(row.anchor_node_id).toBeNull();
    expect(row.context_mode_override).toBe("hidden");
  });

  it("phases the Renderer could not read: the entry comes back hidden and says so", async () => {
    const { w, m, entryOf } = await seed();
    const id = "trash-phase-unreadable";
    const entry = entryOf(id);
    await m.codex.createCodexEntry(entry);
    await m.codex.deleteCodexEntry(w.projectId, id);
    m.hooks.captureCodexDeletion({
      projectId: w.projectId,
      entry,
      categoryLabel: null,
      iconName: null,
      tempId: "trash-phase-unreadable-item",
      stickies: [],
      phases: "unreadable",
    });

    const restored = await restoreFromTrash(w.projectId, id);
    expect(restored.brokenLinks).toContain("entryHidden");
    expect(await entryMode(w, restored.newId)).toBe("hidden");
    // The AI cannot read it (it could read the entry before: its mode was "mentioned").
    expect((await aiView(w, restored.newId, null)).hidden).toBe(true);
  });

  it("a Trash row from before phases were kept (no phases): restored as before, nothing hidden", async () => {
    const { w, m, entryOf } = await seed();
    const id = "trash-phase-legacy";
    const entry = entryOf(id);
    await m.codex.createCodexEntry(entry);
    await m.codex.deleteCodexEntry(w.projectId, id);
    // No `phases` option: the payload has neither `phases` nor `phasesUnreadable`.
    m.hooks.captureCodexDeletion({
      projectId: w.projectId,
      entry,
      categoryLabel: null,
      iconName: null,
      tempId: "trash-phase-legacy-item",
      stickies: [],
    });

    const restored = await restoreFromTrash(w.projectId, id);
    expect(restored.brokenLinks).toEqual(["linksNotSaved"]);
    expect(await phaseRows(w, restored.newId)).toHaveLength(0);
    expect(await entryMode(w, restored.newId)).toBe("mentioned");
  });

  it("an entry hidden as a whole stays hidden, with its phase", async () => {
    const { w, m, entryOf } = await seed();
    const id = "trash-phase-whole-hidden";
    const entry = entryOf(id, { contextMode: "hidden" });
    await m.codex.createCodexEntry(entry);
    await m.phases.createPhase({
      id: "trash-phase-whole-hidden-phase",
      entryId: id,
      anchorNodeId: null,
      label: "前半",
      contextModeOverride: null,
    });
    const phases = await m.snapshot.readCodexPhasesForTrash(id);
    await m.codex.deleteCodexEntry(w.projectId, id);
    m.hooks.captureCodexDeletion({
      projectId: w.projectId,
      entry,
      categoryLabel: null,
      iconName: null,
      tempId: "trash-phase-whole-hidden-item",
      stickies: [],
      phases,
    });

    const restored = await restoreFromTrash(w.projectId, id);
    expect(restored.brokenLinks).toEqual(["linksNotSaved"]);
    expect(await entryMode(w, restored.newId)).toBe("hidden");
    expect(await phaseRows(w, restored.newId)).toHaveLength(1);
  });

  it("an entry with no text but a phase is kept in the Trash, and its phase comes back", async () => {
    const { w, m, entryOf } = await seed();
    const id = "trash-phase-text-less";
    const entry = entryOf(id, { summary: "", content: "{}" });
    await m.codex.createCodexEntry(entry);
    await m.phases.createPhase({
      id: "trash-phase-text-less-phase",
      entryId: id,
      anchorNodeId: null,
      label: "後半",
      contextModeOverride: "hidden",
    });
    const phases = await m.snapshot.readCodexPhasesForTrash(id);
    await m.codex.deleteCodexEntry(w.projectId, id);
    m.hooks.captureCodexDeletion({
      projectId: w.projectId,
      entry,
      categoryLabel: null,
      iconName: null,
      tempId: "trash-phase-text-less-item",
      stickies: [],
      phases,
    });

    const restored = await restoreFromTrash(w.projectId, id);
    const [row] = await phaseRows(w, restored.newId);
    expect(row.context_mode_override).toBe("hidden");
  });

  it("the restored phase can be updated and deleted by the real writers", async () => {
    const { w, m, entryOf } = await seed();
    const id = "trash-phase-writers";
    const entry = entryOf(id);
    await m.codex.createCodexEntry(entry);
    await m.phases.createPhase({
      id: "trash-phase-writers-phase",
      entryId: id,
      anchorNodeId: null,
      label: "後半",
      contextModeOverride: "hidden",
    });
    const phases = await m.snapshot.readCodexPhasesForTrash(id);
    await m.codex.deleteCodexEntry(w.projectId, id);
    m.hooks.captureCodexDeletion({
      projectId: w.projectId,
      entry,
      categoryLabel: null,
      iconName: null,
      tempId: "trash-phase-writers-item",
      stickies: [],
      phases,
    });

    const restored = await restoreFromTrash(w.projectId, id);
    const [row] = await phaseRows(w, restored.newId);
    // No NARRATIVE_CHANGE_FEED_DISCONTINUITY: the restored row looks like one the
    // writers made themselves.
    const updated = await m.phases.updatePhase(
      row.id,
      { label: "改名した後半" },
      { baseVersion: row.version },
    );
    expect(updated?.id).toBe(row.id);
    expect(await m.phases.deletePhase(row.id)).toBe(true);
    expect(await phaseRows(w, restored.newId)).toHaveLength(0);
  });

  it("what the AI may read at each scene after the restore is what it could read before the delete (the hidden phase's text stays out)", async () => {
    const { w, m, entryOf } = await seed();
    const tree = await treeApi();
    const scenes = ["trash-ai-s1", "trash-ai-s2", "trash-ai-s3"];
    for (const [index, sceneId] of scenes.entries()) {
      await tree.createNode({
        id: sceneId,
        projectId: w.projectId,
        nodeType: "scene",
        title: `場面${index + 1}`,
        content: doc("本文"),
        sortOrder: `c2${index + 1}`,
      });
    }
    // Hidden as a whole, released from the first scene on by a phase. A later phase hides
    // its own text: the AI folds over it and reads the released text. If the restore
    // dropped the hidden mark, the later phase's text would be read from the second scene.
    const entry = entryOf("trash-ai-entry", {
      contextMode: "hidden",
      summary: "基本の概要",
      content: doc("基本の本文"),
    });
    await m.codex.createCodexEntry(entry);
    await m.phases.createPhase({
      id: "trash-ai-phase-releasing",
      entryId: entry.id,
      anchorNodeId: scenes[0],
      label: "解禁",
      summaryOverride: "解禁後の概要",
      contentOverride: doc("解禁後の本文"),
      contextModeOverride: "always",
    });
    await m.phases.createPhase({
      id: "trash-ai-phase-hiding",
      entryId: entry.id,
      anchorNodeId: scenes[1],
      label: "秘匿",
      summaryOverride: "秘匿の概要",
      contentOverride: doc("秘匿の本文"),
      contextModeOverride: "hidden",
    });

    const queries: Array<string | null> = [null, ...scenes];
    type View = Awaited<ReturnType<typeof aiView>>;
    const read = async (entryId: string): Promise<Map<string | null, View>> => {
      const views = new Map<string | null, View>();
      for (const sceneId of queries)
        views.set(sceneId, await aiView(w, entryId, sceneId));
      return views;
    };
    const before = await read(entry.id);
    // The fixture does exercise the phases: no scene reads nothing, the first scene reads
    // the released text, and the hidden phase's text is never read.
    expect(before.get(null)?.hidden).toBe(true);
    expect(before.get(scenes[0])?.hidden).toBe(false);
    expect(before.get(scenes[0])?.summary).toBe("解禁後の概要");
    for (const view of before.values())
      expect(JSON.stringify(view)).not.toContain("秘匿");

    const phases = await m.snapshot.readCodexPhasesForTrash(entry.id);
    await m.codex.deleteCodexEntry(w.projectId, entry.id);
    m.hooks.captureCodexDeletion({
      projectId: w.projectId,
      entry,
      categoryLabel: null,
      iconName: null,
      tempId: "trash-ai-item",
      stickies: [],
      phases,
    });
    const restored = await restoreFromTrash(w.projectId, entry.id);
    expect(restored.brokenLinks).toEqual(["linksNotSaved"]);

    const after = await read(restored.newId);
    for (const sceneId of queries) {
      expect(after.get(sceneId), String(sceneId)).toEqual(before.get(sceneId));
      expect(JSON.stringify(after.get(sceneId))).not.toContain("秘匿");
    }
  });

  it("a phase whose mode override is unknown: the entry comes back hidden at every scene, and says so", async () => {
    const { w, m, entryOf } = await seed();
    const id = "trash-ai-unknown-override";
    const scene = "trash-ai-unknown-scene";
    await (
      await treeApi()
    ).createNode({
      id: scene,
      projectId: w.projectId,
      nodeType: "scene",
      title: "場面",
      content: doc("本文"),
      sortOrder: "c25",
    });
    const entry = entryOf(id, { contextMode: "always" });
    await m.codex.createCodexEntry(entry);
    await m.phases.createPhase({
      id: "trash-ai-unknown-phase",
      entryId: id,
      anchorNodeId: scene,
      label: "後半",
      contextModeOverride: "hidden",
    });
    // The Renderer is not trusted: a record whose override is a value Native does not know
    // (it may have been "hidden") must not bring the entry back readable.
    const read = await m.snapshot.readCodexPhasesForTrash(id);
    const tampered = (read as Array<Record<string, unknown>>).map((phase) => ({
      ...phase,
      contextModeOverride: "public",
    }));
    await m.codex.deleteCodexEntry(w.projectId, id);
    m.hooks.captureCodexDeletion({
      projectId: w.projectId,
      entry,
      categoryLabel: null,
      iconName: null,
      tempId: "trash-ai-unknown-item",
      stickies: [],
      phases: tampered,
    });

    const restored = await restoreFromTrash(w.projectId, id);
    expect(restored.brokenLinks).toEqual(
      expect.arrayContaining(["entryHidden", "phaseHidden"]),
    );
    expect(await entryMode(w, restored.newId)).toBe("hidden");
    for (const sceneId of [null, scene])
      expect(
        (await aiView(w, restored.newId, sceneId)).hidden,
        String(sceneId),
      ).toBe(true);
  });
});
