import { page, userEvent } from "vitest/browser";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Editor } from "@tiptap/core";
import { getTableColumns, getTableName } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import initSqlJs, { type Database, type SqlValue } from "sql.js";
import sqliteWasm from "sql.js/dist/sql-wasm.wasm?url";
import { toast } from "sonner";
import "@/application/composition/runtimeStoreComposition";
import {
  getLoadedProjectId,
  publishCurrentProjectId,
} from "@/application/project/currentProjectAuthority";
import { invalidateWorkspaceProjectLoads } from "@/application/project/workspaceProjectCommands";
import {
  acquireQuiescenceLease,
  isQuiescenceLeaseActive,
} from "@/application/lifecycle/quiescenceLease";
import {
  _resetQuiescenceParticipantsForTests,
  collectQuiescenceParticipantRecovery,
  discardQuiescenceParticipants,
  hasPendingQuiescenceParticipantsForScopes,
} from "@/application/lifecycle/quiescenceParticipants";
import {
  _resetGridBeatMutationQueueForTests,
  isGridBeatMutationRunning,
  isGridBeatPending,
} from "@/features/editor/beat/gridBeatMutationQueue";
import { saveUnplacedBeatDraftFromGrid } from "@/features/editor/beat/addUnplacedBeatFromGrid";
import { editUnplacedBeatFromGrid } from "@/features/editor/beat/editUnplacedBeatFromGrid";
import {
  abComparisonRuns,
  aiUsage,
  codexEntries,
  narrativeSceneScopeBindings,
  projects,
  projectSettings,
  proseStaging,
  treeNodes,
} from "@/db/schema";
import {
  resetAutoAcceptProseConsumerForTest,
  setupAutoAcceptProseConsumer,
} from "@/features/agent-writes/autoAcceptFeed";
import {
  isAutoAcceptEnabled,
  isAutoApplyUnapplied,
  setAutoApplyUnapplied,
} from "@/features/agent-writes/autoAcceptGate";
import { useProseStagingStore } from "@/features/agent-writes/proseStagingStore";
import {
  processExternalEventsForTest,
  setProseProposalHandler,
  stopExternalWriteFeed,
} from "@/features/concurrency/externalWriteFeed";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { clearAllUnplacedBeatBases } from "@/features/editor/beat/unplacedBeatBasis";
import { useUnplacedBeatsStore } from "@/features/editor/beat/unplacedBeatsStore";
import { useCodexHighlightStore } from "@/features/editor/codexHighlightStore";
import {
  documentKeyForEditor,
  encodeDocumentKey,
} from "@/features/editor/document/documentKey";
import {
  discardAllRegisteredEditorDrafts,
  saveScene,
} from "@/features/editor/editorSaveRegistry";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { LinearSceneBlock } from "@/features/editor/LinearSceneBlock";
import { getSplitSceneEditors } from "@/features/editor/inlineAi/editorDocumentRegistry";
import { getInlineAiCommands } from "@/features/editor/inlineAi/inlineAiCommands";
import { assertInlineAiPromptCanSend } from "@/features/editor/inlineAi/inlineAiPhaseBody";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import type { InlineAiStreamCallbacks } from "@/features/editor/inlineAi/inlineAiStreaming";
import { useSceneContentStore } from "@/features/editor/sceneContentStore";
import { useTabStore } from "@/features/editor/tabStore";
import { CenterContent } from "@/features/layout/CenterContent";
import { useLayoutStore } from "@/features/layout/layoutStore";
import { isProjectLoading } from "@/features/project/projectLoadGate";
import { useProjectStore } from "@/features/project/projectStore";
import { runProjectLoadWithFailureToast } from "@/features/project/projectLoadFailure";
import { saveTextFile } from "@/lib/exportFile";
import { discardCloseDrafts } from "@/application/bootstrap/closeUnload";
import { useSettingsStore } from "@/features/settings/settingsStore";
import {
  _resetRecorderForTests,
  initRecorderForProject,
  recordChangeEvent,
  setRecorderEnabled,
} from "@/features/timelapse/recorder";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import {
  applyWorkspaceLifecycleProjectionForTest,
  resetWorkspaceLifecycleProjectionForTest,
  type WorkspaceLifecycleProjection,
} from "@/features/workspace/workspaceLifecycleProjection";
import { WorkspaceViewHost } from "@/features/workspace/WorkspaceViewHost";
import { useImeExportSync } from "@/features/ime/useImeExportSync";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import { _resetEditorAnalysisSchedulerForTests } from "@/lib/editorAnalysisScheduler";
import i18next from "@/lib/i18n";
import { useViewportProfile } from "@/runtime/useViewportProfile";
import {
  getCurrentWorkspaceIdentity,
  setCurrentWorkspaceIdentity,
  subscribeCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { WorkspaceViewportProvider } from "@/runtime/workspaceViewportContext";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { GridSceneCard } from "./GridSceneCard";

vi.mock("@/lib/exportFile", () => ({ saveTextFile: vi.fn() }));
vi.mock(import("@/application/bootstrap/closeUnload"), { spy: true });

vi.mock(import("@/runtime/workspaceIdentity"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    subscribeCurrentWorkspaceIdentity: vi.fn<
      typeof actual.subscribeCurrentWorkspaceIdentity
    >((listener) => vi.fn(actual.subscribeCurrentWorkspaceIdentity(listener))),
  };
});

const streams: InlineAiStreamCallbacks[] = [];
const streamInlineAi = async (
  messages: object[],
  context: { pathId: string },
  callbacks: InlineAiStreamCallbacks,
) => {
  assertInlineAiPromptCanSend(messages, context.pathId === "ab_inline");
  streams.push(callbacks);
  return () => {};
};
vi.mock("@/features/editor/inlineAi/inlineAiStreamLoader", () => ({
  sendInlineAiStream: (...args: Parameters<typeof streamInlineAi>) =>
    streamInlineAi(...args),
  loadInlineAiTransport: () =>
    import("@/features/editor/inlineAi/inlineAiTransport"),
}));
// transport 経由（beat の streamInlineAiText）も、同じ差し替えで止める。
vi.mock(
  "@/features/editor/inlineAi/inlineAiStreaming",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/features/editor/inlineAi/inlineAiStreaming")
    >()),
    sendInlineAiStream: (...args: Parameters<typeof streamInlineAi>) =>
      streamInlineAi(...args),
  }),
);

const sqlite = await initSqlJs({ locateFile: () => sqliteWasm });
const projectId = "grid-test";
const scene = makeNodeData({ id: "scene-1", projectId });
const key = documentKeyForEditor("scene", scene.id);
const createdAt = "2026-01-01T00:00:00.000Z";
const doc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
let db: Database;
function insert(table: SQLiteTable, values: Record<string, SqlValue>) {
  const columns = getTableColumns(table);
  const keys = Object.keys(values);
  db.run(
    `INSERT INTO ${getTableName(table)} (${keys.map((k) => columns[k].name).join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
    Object.values(values),
  );
}

function latch() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release, entered: vi.fn() };
}
let context: ReturnType<typeof latch> | undefined;
let write: ReturnType<typeof latch> | undefined;
let failWrite: boolean;
let beatRead: ReturnType<typeof latch> | undefined;
let proposalRead: ReturnType<typeof latch> | undefined;
const beatReads = vi.fn();
const beatWrites = vi.fn();
const proseDecisions = vi.fn();
const openWorkspace = vi.fn();
let startup: "launcher" | "loading" | undefined;
const success = (value: unknown = null) => ({ ok: true, value });
async function invoke(
  command: string,
  args: {
    sql?: string;
    method?: string;
    params?: SqlValue[];
    payload?: Record<string, SqlValue> & {
      patch?: { unplacedBeatsDoc: string };
      body?: Record<string, SqlValue>;
    };
  } = {},
) {
  if (command === "open_workspace") return openWorkspace();
  if (command === "db_execute") {
    if (
      proposalRead &&
      args.sql?.includes('from "prose_staging"') &&
      args.params?.includes(scene.id)
    ) {
      proposalRead.entered();
      if (proposalRead.entered.mock.calls.length === 2) await proposalRead.wait;
    }
    if (
      args.sql?.includes('"unplaced_beats_doc"') &&
      args.params?.includes(scene.id)
    ) {
      beatReads(args.sql);
      if (beatRead && !beatRead.entered.mock.calls.length) {
        beatRead.entered();
        await beatRead.wait;
      }
    }
    if (context && args.params?.includes("matched-id")) {
      context.entered();
      await context.wait;
    }
    try {
      const [result] = db.exec(args.sql!, args.params ?? []);
      const rows = result?.values ?? [];
      return success({
        rows: ["all", "get", "values"].includes(args.method ?? "")
          ? rows
          : rows.map((values) =>
              Object.fromEntries(
                result.columns.map((name, i) => [name, values[i]]),
              ),
            ),
      });
    } catch (error) {
      if (!String(error).includes("no such table")) throw error;
      return success({ rows: [] });
    }
  }
  let p = args.payload;
  if (
    command === "agent_apply_prose_stage" ||
    command === "agent_accept_prose_stage" ||
    command === "agent_discard_prose_stage"
  ) {
    const stagingId = p!.stagingId;
    proseDecisions(command, stagingId);
    const status =
      command === "agent_discard_prose_stage" ? "discarded" : "accepted";
    db.run("UPDATE prose_staging SET status = ? WHERE id = ?", [
      status,
      stagingId,
    ]);
    if (command !== "agent_apply_prose_stage") {
      return success({ status, stagingId, sceneId: scene.id });
    }
    command = "save_scene_body_bundle";
    p = p!.body;
  }
  if (command === "save_scene_body_bundle" && p && write) {
    beatWrites(p);
    write.entered();
    await write.wait;
    db.run(
      "UPDATE tree_nodes SET content = ?, unplaced_beats_doc = ?, version = version + 1 WHERE id = ? AND project_id = ? AND version = ?",
      [
        p.contentJson,
        p.unplacedBeatsDoc,
        p.sceneId,
        p.projectId,
        p.baseVersion,
      ],
    );
    if (db.getRowsModified() !== 1) throw new Error("conflict");
    return success({
      placedBeatPreview: p.placedBeatPreview,
      unplacedBeatPreview: p.unplacedBeatPreview,
      contentVersion: Number(p.baseVersion) + 1,
      contentUpdatedAt: p.updatedAt,
      foreshadowRows: [],
      dbTransactionCount: 1,
    });
  }
  if (command === "save_scene_body_bundle" && p) {
    db.run(
      "UPDATE tree_nodes SET content = ?, version = version + 1 WHERE id = ? AND version = ?",
      [p.contentJson, p.sceneId, p.baseVersion],
    );
    if (db.getRowsModified() !== 1) throw new Error("conflict");
    return success({
      contentVersion: Number(p.baseVersion) + 1,
      contentUpdatedAt: p.updatedAt,
      placedBeatPreview: null,
      unplacedBeatPreview: p.unplacedBeatPreview ?? null,
      foreshadowRows: [],
      dbTransactionCount: 1,
    });
  }
  if (command === "tree_node_patch" && p?.patch?.unplacedBeatsDoc) {
    beatWrites(p.patch);
    write?.entered();
    await write?.wait;
    if (failWrite) return { ok: false, error: "write failed" };
    db.run(
      "UPDATE tree_nodes SET unplaced_beats_doc = ?, version = version + 1 WHERE id = ? AND project_id = ? AND version = ?",
      [p.patch.unplacedBeatsDoc, p.nodeId, p.projectId, p.baseVersion],
    );
    if (db.getRowsModified() !== 1) throw new Error("conflict");
    return success({
      id: p.nodeId,
      projectId,
      version: Number(p.baseVersion) + 1,
      updatedAt: p.updatedAt,
    });
  }
  if (
    [
      "codex_match_text",
      "editor_sticky_list",
      "foreshadow_load_anchors_for_scene",
      "lint_ignore_list_scene",
      "extract_codex_candidates",
      "trash_bin_list",
      "plot_thread_list",
      "plot_thread_list_links",
      "plot_thread_plan_list",
    ].includes(command)
  )
    return success([]);
  if (command === "foreshadow_list_with_labels")
    return success({ foreshadows: [], setups: [] });
  if (command === "list_annotations_for_scene")
    return success({ annotations: [] });
  if (command === "validate_workspace_path") return success(true);
  if (command === "get_global_settings")
    return success(
      startup
        ? {
            recentWorkspaces: [{ path: "/next" }],
            lastActiveWorkspace: "/next",
            trustedWorkspaces: ["/next"],
            showLauncherOnStartup: startup === "launcher",
          }
        : { recentWorkspaces: [] },
    );
  if (command === "narrative_extraction_capture_workspace_binding")
    return success({ authorityInstanceId: "grid" });
  if (command === "timelapse_append_batch") return success({ tailSequence: 1 });
  return success();
}

const starts = vi.fn();
let unsubscribe: () => void;
const ai = useInlineAiStore.getState;
const staging = useProseStagingStore.getState;
beforeEach(async () => {
  await i18next.changeLanguage("ja");
  streams.length = 0;
  starts.mockClear();
  beatReads.mockClear();
  beatWrites.mockClear();
  proseDecisions.mockClear();
  context = write = undefined;
  failWrite = false;
  vi.spyOn(toast, "info");
  unsubscribe = useInlineAiStore.subscribe((state, prev) => {
    if (prev.status === "idle" && state.status === "generating")
      starts(state.activeDocumentKey);
  });
  db = new sqlite.Database();
  for (const table of [
    abComparisonRuns,
    aiUsage,
    codexEntries,
    narrativeSceneScopeBindings,
    projects,
    projectSettings,
    proseStaging,
    treeNodes,
  ]) {
    const columns = Object.values(getTableColumns(table)).map(
      ({ name }) => `"${name}"`,
    );
    db.exec(`CREATE TABLE ${getTableName(table)} (${columns.join(",")})`);
  }
  db.exec(
    "CREATE UNIQUE INDEX project_settings_key ON project_settings(project_id, key)",
  );
  insert(projects, {
    id: projectId,
    title: "Test",
    createdAt,
    updatedAt: createdAt,
  });
  insert(treeNodes, {
    id: scene.id,
    projectId,
    nodeType: "scene",
    title: scene.title,
    version: 0,
    content: doc("Seed"),
    unplacedBeatsDoc: "[]",
    sortOrder: scene.sortOrder,
    charCount: 4,
    createdAt,
    updatedAt: createdAt,
  });
  // 未配置の書込みは、場面の binding（incarnation）が要る（loadBeatOperationTarget）。製品の作成時と同じく行を入れる。
  insert(narrativeSceneScopeBindings, {
    projectId,
    sceneId: scene.id,
    sceneIncarnationId: "incarnation-grid",
  });
  Object.defineProperty(window, "grimodex", {
    configurable: true,
    value: {
      shell: "electron",
      windowControls: {
        isMaximized: async () => false,
        onResized: () => () => {},
      },
      emit: async () => {},
      listen: () => () => {},
      invoke,
    },
  });
  startup = undefined;
  openWorkspace.mockReset();
  useTreeStore.setState({
    ...useTreeStore.getInitialState(),
    projectId,
    nodes: [scene],
  });
  useSceneContentStore.getState().resetForProject();
  useEditorSessionStore.getState().resetForProject();
  useTabStore.setState(useTabStore.getInitialState());
  useLayoutStore.setState(useLayoutStore.getInitialState());
  useExternalWriteStore.getState().clear();
  useLayoutStore.getState().setEditorOpen(true);
  useTabStore.getState().ensureTab(scene.id);
  useTreeStore.getState().setActiveScene(scene.id);
  await page.viewport(1400, 800);
});
afterEach(async () => {
  unsubscribe();
  await act(async () => {
    context?.release();
    beatRead?.release();
    beatRead = undefined;
    proposalRead?.release();
    proposalRead = undefined;
    write?.release();
    staging().clear();
    discardAllAutoSaves();
    discardAllRegisteredEditorDrafts();
  });
  cleanup();
  ai().reset();
  await act(async () => {});
  useProseStagingStore.setState(useProseStagingStore.getInitialState(), true);
  // 前の試験の保留（場面ごとの入力状態）と回復の登録を残さない。残すと後の試験が保留のまま始まる。
  _resetGridBeatMutationQueueForTests();
  _resetQuiescenceParticipantsForTests();
  useCodexHighlightStore.getState().setMatchedEntryIds([]);
  useUnplacedBeatsStore.getState().resetForProject();
  // 基点は場面の読込みで作る。試験を跨いで残さない（resetForProject は基点を消さない）。
  clearAllUnplacedBeatBases();
  useSettingsStore.getState().discardPending();
  useSettingsStore.setState(useSettingsStore.getInitialState());
  // 保存後の文脈更新による全列の SELECT を次の試験の番号補完に混ぜない。
  _resetEditorAnalysisSchedulerForTests();
  _resetRecorderForTests();
  resetWorkspaceLifecycleProjectionForTest();
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
  useProjectStore.setState(useProjectStore.getInitialState());
  setCurrentWorkspaceIdentity(null);
  vi.restoreAllMocks();
  db.close();
  Reflect.deleteProperty(window, "grimodex");
});

function EditorFrame() {
  const { profile, ref } = useViewportProfile();
  return (
    <div ref={ref} className="h-screen w-screen">
      <WorkspaceViewportProvider profile={profile}>
        <CenterContent />
      </WorkspaceViewportProvider>
    </div>
  );
}
const pane = () =>
  document.querySelector<HTMLElement>(
    '[data-editor-target-document-kind="tree"]',
  );
const body = () =>
  pane()?.querySelector<HTMLElement & { editor: Editor }>(".ProseMirror")
    ?.editor;
const until = (condition: () => unknown) =>
  waitFor(() => expect(condition()).toBeTruthy(), { timeout: 3500 });
function seedGridWorkspace() {
  useWorkspaceStore.setState({
    activeWorkspacePath: "/grid.gdx",
    workspaceOpenRevision: 1,
  });
  useProjectStore.setState({ currentProjectId: projectId });
  setCurrentWorkspaceIdentity({ path: "/grid.gdx", openRevision: 1 });
  seedWritableProject();
}
async function open() {
  seedGridWorkspace();
  const center = render(<EditorFrame />);
  await until(() => body()?.isEditable && body()?.getText() === "Seed");
  return center;
}
it.each(["読込途中", "同じパスの別世代", "Native の遷移"])(
  "切替拒否の対照: %s なら本文の読み直しを省かない",
  async (when) => {
    seedGridWorkspace();
    if (when === "読込途中") beatRead = latch();
    render(<EditorFrame />);
    if (beatRead) await until(() => beatRead?.entered.mock.calls.length);
    else await until(() => body()?.isEditable && body()?.getText() === "Seed");
    let lease!: ReturnType<typeof acquireQuiescenceLease>;
    act(() => {
      lease = acquireQuiescenceLease("workspace-open");
    });
    try {
      act(() =>
        useWorkspaceStore.setState({ workspaceSwitchInProgress: true }),
      );
      if (when === "Native の遷移") {
        act(() =>
          useWorkspaceStore.setState({
            workspaceLifecycleStatus: "transition",
          }),
        );
        expect(pane()?.dataset.editorDocumentLoading).toBe("true");
      }
      if (when === "同じパスの別世代")
        act(() => useWorkspaceStore.setState({ workspaceOpenRevision: 2 }));
      db.run("UPDATE tree_nodes SET content = ?", [doc("Reopened")]);
    } finally {
      await act(async () => {
        beatRead?.release();
        lease.release();
        useWorkspaceStore.setState({
          workspaceSwitchInProgress: false,
          workspaceLifecycleStatus: "ready",
        });
      });
    }
    await until(() => body()?.isEditable && body()?.getText() === "Reopened");
  },
);

function gridCard(target = scene) {
  return (
    <GridSceneCard
      scene={target}
      display={{
        showSynopsis: false,
        showBeats: true,
        showCodex: false,
        showStatusLabel: false,
        showLabelBar: false,
        showForeshadow: false,
        compactCards: false,
      }}
    />
  );
}
function BeatCard() {
  return gridCard();
}
function renderGrid() {
  return render(gridCard());
}
async function add() {
  const grid = renderGrid();
  fireEvent.click(grid.getByText(i18next.t("grid.card.addBeatPrompt")));
  await until(() => grid.container.querySelector("textarea"));
  const input = grid.container.querySelector("textarea")!;
  const change = () => fireEvent.change(input, { target: { value: "new" } });
  const cancel = () => fireEvent.keyDown(input, { key: "Escape" });
  return { input, change, cancel };
}
// 画面切替と IME は本物を通し、編集画面の配置だけを固定する。
vi.mock("@/features/editor/EditorWorkspaceController", () => ({
  EditorWorkspaceController: function EditorWorkspaceController() {
    useImeExportSync();
    return (
      <>
        <BeatCard />
        <EditorFrame />
      </>
    );
  },
}));

// IPC の待ち段数に依存せず、拒否を受け取った同期区間だけ作品を替える。
const onRefusal = vi.fn();
vi.mock(import("@/lib/tauri"), async (load) => {
  const actual = await load();
  return {
    ...actual,
    isUnsettledSaveError(error, command) {
      onRefusal();
      return actual.isUnsettledSaveError(error, command);
    },
  };
});

// 前回の成功も openWorkspace で発行する。設定とパネルの読込だけは Grid の fixture を使う。
vi.mock(import("@/application/workspace/workspaceHydration"), async (load) => ({
  ...(await load()),
  hydrateWorkspaceStores: async () => {},
}));
const ready = {
  schemaVersion: 1,
  revision: 1,
  status: "ready",
  activation: "ready",
  bindingToken: "old",
} as const;
const transition = {
  ...ready,
  revision: 3,
  status: "transition",
  activation: "none",
  bindingToken: "switch",
} as const;
const recovery = {
  ...ready,
  revision: 2,
  status: "recovery-required",
  activation: "requires-open",
  bindingToken: "recovery",
} as const;
const closed = {
  ...transition,
  revision: 1,
  status: "closed",
  bindingToken: null,
} as const;
const late = { ...ready, revision: 4, bindingToken: "late" };
function mockGridOpen(lifecycle: typeof ready | typeof late) {
  openWorkspace.mockResolvedValueOnce(
    success({
      status: "ready",
      workspace: { workspaceId: "grid", name: "Grid", isExisting: true },
      lifecycle,
    }),
  );
  vi.spyOn(
    useProjectStore.getState(),
    "loadProjectWithinLifecycle",
  ).mockResolvedValueOnce(undefined);
}
const sameReady = { ...ready, revision: 5 };
const nextTransition = {
  ...transition,
  revision: 6,
  bindingToken: "next-switch",
};
const startsFrom = [
  "editor",
  "showLauncher 未着",
  "showLauncher 着済み",
  "回復再試行",
  "launcher",
  "loading",
  "launcher Ready先着",
  "loading Ready先着",
] as const;
function startupView(start: RefusalOrder["start"]) {
  if (start === "launcher" || start === "launcher Ready先着") return "launcher";
  if (start === "loading" || start === "loading Ready先着") return "loading";
}
const projectChanges = ["読込世代だけ", "A→B→A", "受信時だけ別作品"] as const;
interface RefusalOrder {
  start:
    | (typeof startsFrom)[number]
    | "回復後の再Open成功"
    | "A成功・B一般失敗";
  scenario: string;
  events: WorkspaceLifecycleProjection[];
  replaced?: boolean;
  projectChange?: (typeof projectChanges)[number];
  pendingError?: "new";
  remount?: boolean;
  pendingProof?: boolean;
  switchAfterRestore?: "normal" | "with-error";
}
function refusalOrders(start: RefusalOrder["start"]): RefusalOrder[] {
  const cold = startupView(start);
  const retry = start === "回復再試行";
  const pending = start === "showLauncher 未着";
  const replay = cold === start ? closed : retry ? recovery : ready;
  const orders: RefusalOrder[] = [
    { start, scenario: "交替なし", events: [] },
    { start, scenario: `${replay.status} 再送`, events: [replay] },
    { start, scenario: "Transition", events: [transition] },
    { start, scenario: "Transition 再送", events: [transition, transition] },
    {
      start,
      scenario: "Transition→Transition",
      events: [transition, nextTransition],
    },
  ];
  // 元の作業場・回復先を失った場合と、未読込でも別の Ready 束縛に替わった場合は旧案内を出さない。
  for (const prefix of [[], [transition]]) {
    const add = (
      name: string,
      event: WorkspaceLifecycleProjection,
      flags: Partial<
        Pick<RefusalOrder, "replaced" | "remount" | "pendingProof">
      > = {},
    ) =>
      orders.push({
        start,
        scenario: (prefix.length ? "Transition→" : "") + name,
        events: [...prefix, event],
        ...flags,
      });
    add("Closed", { ...closed, revision: 5 }, { replaced: !cold });
    add("RecoveryRequired", { ...recovery, revision: 5 });
    add(
      replay === closed ? "初回 Ready" : "Ready（別の束縛）",
      { ...ready, revision: 5, bindingToken: "new" },
      { replaced: replay !== closed },
    );
    if (replay === ready) {
      const resume = !cold && !pending && prefix.length > 0;
      add("Ready（同じ束縛）", sameReady, {
        replaced: !cold && !resume,
        remount: resume,
      });
    }
    if (pending || start === "editor")
      add("Ready（前回の Open 証明）", late, {
        pendingProof: true,
        remount: true,
      });
  }
  if (!cold && !retry) {
    orders.push({
      start,
      scenario: pending
        ? "Transition→Ready（前回の Open 証明）→Transition"
        : "Transition→Ready（同じ束縛）→Transition",
      events: [transition, pending ? late : sameReady, nextTransition],
      remount: true,
    });
  }
  if (start === "editor") {
    orders.push({
      start,
      scenario: "前回の Open の Transition だけ",
      events: [transition],
      pendingProof: true,
    });
    for (const projectChange of projectChanges) {
      const order = { start, projectChange, events: [], replaced: true };
      orders.push(
        { ...order, scenario: projectChange, pendingError: "new" },
        { ...order, scenario: `${projectChange}（別エラーなし）` },
      );
    }
  }
  return orders;
}
const orders = startsFrom.flatMap(refusalOrders);

it.each<RefusalOrder & { token: string }>([
  ...orders.flatMap((order) => {
    // Closed に照合先は無い。未読込でも実際に一致する値は Ready 先着の列で通す。
    const tokens =
      order.start === startupView(order.start)
        ? ["値あり", "照合値なし", "別値"]
        : ["一致", "照合値なし", "不一致"];
    if (order.start === "showLauncher 未着" || order.pendingProof)
      tokens.push("前回の証明値");
    return tokens.map((token) => ({ token, ...order }));
  }),
  {
    token: "前回の証明値",
    start: "回復後の再Open成功",
    scenario: "Ready未着で次のOpenを拒否",
    events: [],
  },
  {
    token: "前回の証明値",
    start: "A成功・B一般失敗",
    scenario: "Cの拒否待ちにAのReady",
    pendingProof: true,
    events: [late],
    remount: true,
    replaced: true,
  },
  {
    token: "一致",
    start: "editor",
    scenario: "復帰後の作品切替→launcher",
    switchAfterRestore: "normal",
    events: [],
  },
  {
    token: "一致",
    start: "editor",
    scenario: "復帰後の作品切替→launcher（別エラーあり）",
    switchAfterRestore: "with-error",
    events: [],
  },
  {
    token: "照合値なし",
    start: "editor",
    scenario: "中央の書きかけ",
    events: [],
  },
  {
    token: "照合値なし",
    start: "editor",
    scenario: "Grid の書きかけ",
    events: [],
  },
])(
  "保存未決・$token × $scenario ($start): 完全復帰した時だけ Grid 追加と中央の打鍵を保存する",
  async ({
    token,
    scenario,
    events,
    start,
    replaced,
    projectChange,
    pendingError,
    pendingProof,
    remount,
    switchAfterRestore,
  }) => {
    const { getState, setState } = useWorkspaceStore;
    const project = (event: WorkspaceLifecycleProjection) =>
      applyWorkspaceLifecycleProjectionForTest(getState, setState, event);
    const cold = startupView(start);
    const retry = start === "回復再試行";
    const pending = pendingProof || start === "showLauncher 未着";
    const reopened = start === "回復後の再Open成功";
    const afterFailure = start === "A成功・B一般失敗";
    let otherError: string | null = null;
    const oldIdentity = { path: "/grid.gdx", openRevision: reopened ? 2 : 1 };
    const controls = () => ({
      dom: body()!.view.dom,
      button: screen.getByText(i18next.t("grid.card.addBeatPrompt")),
    });
    let editor: ReturnType<typeof controls> | undefined;
    setRecorderEnabled(true);
    if (cold) {
      startup = cold;
      project(cold === start ? closed : ready);
      if (cold === "launcher") await getState().initialize();
      expect(getState().view).toBe(cold);
      expect(getLoadedProjectId()).toBeNull();
      expect(getCurrentWorkspaceIdentity()).toBeNull();
      render(<WorkspaceViewHost />);
    } else {
      if (pending) project(afterFailure ? closed : ready);
      mockGridOpen(pending ? late : ready);
      expect(await getState().openWorkspace(oldIdentity.path)).toBe("opened");
      if (!pending) project(ready);
      expect(getLoadedProjectId()).toBe(projectId);
      seedWritableProject();
      expect(await initRecorderForProject(projectId, oldIdentity.path)).toBe(
        true,
      );
      render(<WorkspaceViewHost />);
      await until(() => body()?.isEditable && body()?.getText() === "Seed");
      editor = controls();
      if (retry || reopened) {
        await act(async () => project(recovery));
        expect(getState().view).toBe("recovery");
        const button = await screen.findByText(
          i18next.t("workspace.recovery.actions.retry"),
        );
        if (reopened) {
          mockGridOpen(late);
          fireEvent.click(button);
          await until(() => body()?.isEditable && body()?.getText() === "Seed");
          expect(getState()).toMatchObject({
            view: "editor",
            workspaceLifecycleStatus: "recovery-required",
            workspaceLifecycleRevision: recovery.revision,
          });
          expect(getCurrentWorkspaceIdentity()).toEqual(oldIdentity);
          expect(
            await initRecorderForProject(projectId, oldIdentity.path),
          ).toBe(true);
          editor = controls();
        }
      } else if (afterFailure) {
        openWorkspace.mockRejectedValueOnce(new Error("B failed"));
        await act(async () => {
          expect(await getState().openWorkspace("/B")).toBe("failed");
        });
        expect(getState()).toMatchObject({
          view: "launcher",
          error: "B failed",
        });
        expect(getCurrentWorkspaceIdentity()).toBeNull();
      } else if (start !== "editor") {
        await act(async () => getState().showLauncher());
        expect(getState().view).toBe("launcher");
      }
      expect(editor.button.isConnected).toBe(start === "editor" || reopened);
    }
    const initial = getState();
    expect(initial).toMatchObject({
      workspaceHydrated: !cold && !retry && !afterFailure,
      activeWorkspacePath:
        cold || retry ? null : afterFailure ? "/B" : oldIdentity.path,
      workspaceOpenRevision: cold ? 0 : oldIdentity.openRevision,
      recoveryShell: retry ? { workspacePath: oldIdentity.path } : null,
    });
    const bindingToken =
      token === "一致"
        ? initial.workspaceLifecycleBindingToken
        : token === "前回の証明値"
          ? late.bindingToken
          : token === "値あり"
            ? ready.bindingToken
            : "other";
    if (token === "一致") expect(bindingToken).toBeTruthy();
    const code = "WORKSPACE_SAVE_UNSETTLED_PRE_NATIVE";
    const restored =
      start === "editor" &&
      !replaced &&
      (events.length === 0 || events[0] === ready) &&
      token === "一致";
    const last = events.at(-1)?.status;
    const inRecovery =
      !cold &&
      (last === "recovery-required" ||
        (retry && (!last || last === "transition")));
    const reply = latch();
    const notice = vi.spyOn(toast, "error");
    if (projectChange === "受信時だけ別作品") {
      onRefusal.mockImplementationOnce(() => {
        publishCurrentProjectId("other");
        queueMicrotask(() => publishCurrentProjectId(projectId));
      });
    }
    openWorkspace.mockImplementationOnce(async () => {
      reply.entered();
      await reply.wait;
      if (pendingError) setState({ error: pendingError });
      if (projectChange === "読込世代だけ") invalidateWorkspaceProjectLoads();
      if (projectChange === "A→B→A") {
        publishCurrentProjectId("other");
        publishCurrentProjectId(projectId);
      }
      return {
        ok: false,
        error: code,
        errorInfo: {
          code,
          message: code,
          retryable: false,
          outcome: "failed",
          details: token === "照合値なし" ? undefined : { bindingToken },
        },
      };
    });
    const bridge = vi.spyOn(window.grimodex!, "invoke");
    const published = vi.fn();
    const stop = subscribeCurrentWorkspaceIdentity(published);
    let beforeReply = 0;
    try {
      if (scenario === "中央の書きかけ") {
        editor!.dom.focus();
        await userEvent.keyboard("before");
      }
      if (scenario === "Grid の書きかけ") {
        fireEvent.click(editor!.button);
        await until(() => document.querySelector("textarea"));
        await userEvent.keyboard("before");
      }
      const path = retry ? initial.recoveryShell!.workspacePath : "/next";
      const opening =
        cold === "loading"
          ? getState().initialize()
          : getState().openWorkspace(path);
      try {
        await until(() => reply.entered.mock.calls.length);
        expect(bridge).toHaveBeenCalledWith("open_workspace", { path });
        expect(getState().view).toBe(initial.view);
        expect(isQuiescenceLeaseActive("workspace-open")).toBe(true);
        expect(isProjectLoading()).toBe(true);
        if (switchAfterRestore === "with-error") {
          // 切替中の別のパス検証は既存の読込停止で失敗し、共有 error に残る。
          await getState().requestOpenWorkspace("/invalid");
          otherError = getState().error;
          expect(otherError).toMatch(
            /^IPC_READ_CANCELLED:.*validate_workspace_path/,
          );
        }
        for (const event of events) {
          await act(async () => project(event));
          expect(isQuiescenceLeaseActive("workspace-open")).toBe(true);
          expect(getState()).toMatchObject({
            workspaceLifecycleRevision: event.revision,
            workspaceLifecycleStatus: event.status,
            workspaceLifecycleActivation: event.activation,
            workspaceLifecycleBindingToken: event.bindingToken,
          });
          if (remount && event.status === "ready") {
            // Ready 自身が切替印を下ろす。ここではまだ当回の lease がある。
            expect(getState()).toMatchObject({
              view: "editor",
              workspaceHydrated: true,
              workspaceSwitchInProgress: false,
            });
            await until(() => body());
            editor = controls();
            expect(getCurrentWorkspaceIdentity()).toEqual(oldIdentity);
            beforeReply = published.mock.calls.length;
          }
        }
      } finally {
        await act(async () => {
          reply.release();
          expect(await opening).toBe(cold === "loading" ? undefined : "failed");
        });
      }
      expect(isQuiescenceLeaseActive()).toBe(false);
      expect(isProjectLoading()).toBe(false);
      expect(getState().workspaceOpenRequestInProgress).toBe(false);
      expect(getState().workspaceSwitchInProgress).toBe(last === "transition");
      expect(getLoadedProjectId()).toBe(cold ? null : projectId);
      expect.soft(getState()).toMatchObject({
        view: restored ? "editor" : inRecovery ? "recovery" : "launcher",
        workspaceHydrated: restored,
        activeWorkspacePath: restored ? oldIdentity.path : null,
        activeWorkspaceId: restored ? "grid" : null,
        activeWorkspaceName: restored ? "Grid" : null,
        workspaceOpenRevision: initial.workspaceOpenRevision,
        recoveryShell: inRecovery ? { workspacePath: oldIdentity.path } : null,
      });
      expect
        .soft(getCurrentWorkspaceIdentity())
        .toEqual(restored ? oldIdentity : null);
      const message = i18next.t("workspace.switchBlockedBySave");
      const text = screen.queryAllByText(message).length;
      if (!inRecovery) {
        expect.soft(text).toBe(replaced || restored ? 0 : 1);
        const launcherError = pendingError ?? (replaced ? null : message);
        expect
          .soft(getState().error)
          .toBe(restored ? otherError : launcherError);
      }
      // 再読込エラーも含めて数える。回復画面に残るときは有無を指定しない。
      const mayNotify = !replaced && (inRecovery || restored || text === 1);
      // B の失敗後に A が再表示されると読込エラーは出るが、C の拒否理由は出さない。
      if (afterFailure) expect(notice).not.toHaveBeenCalledWith(message);
      expect
        .soft(notice.mock.calls.length)
        .toBeLessThanOrEqual(mayNotify || afterFailure ? 1 : 0);
      const resumed =
        recordChangeEvent({ domain: "editor", opType: "step", payload: {} }) !==
        null;
      if (scenario === "中央の書きかけ")
        expect(
          db.exec("SELECT content FROM tree_nodes")[0].values[0][0],
        ).toContain("before");
      if (scenario === "Grid の書きかけ")
        expect(
          db.exec("SELECT unplaced_beats_doc FROM tree_nodes")[0].values[0][0],
        ).toContain("before");
      if (editor) {
        const { button, dom } = editor;
        expect.soft(button.isConnected).toBe(restored);
        expect.soft(dom.isConnected).toBe(restored);
        // 退避後も、元の操作対象を使ってクリック・入力・確定と本文入力を送る。
        await act(async () => {
          fireEvent.click(button);
        });
        if (button.isConnected)
          await until(() => document.querySelector("textarea"));
        await userEvent.keyboard("beat{Enter}");
        await until(() => !isGridBeatPending(scene.id));
        dom.focus();
        await userEvent.keyboard("body");
      } else {
        expect(body()).toBeUndefined();
        expect(
          screen.queryByText(i18next.t("grid.card.addBeatPrompt")),
        ).toBeNull();
      }
      await act(async () => flushAllAutoSaves());
      const commands = bridge.mock.calls.map(([cmd]) => cmd);
      expect(commands).toContain("open_workspace");
      const after = commands.slice(commands.indexOf("open_workspace") + 1);
      const grid = after.filter((cmd) => cmd === "tree_node_patch").length;
      const center = after.filter(
        (cmd) => cmd === "save_scene_body_bundle",
      ).length;
      expect
        .soft({ grid, center })
        .toEqual(restored ? { grid: 1, center: 1 } : { grid: 0, center: 0 });
      expect.soft(resumed).toBe(restored);
      expect(getCurrentWorkspaceIdentity()).toEqual(
        restored ? oldIdentity : null,
      );
      if (!restored)
        expect(
          published.mock.calls
            .slice(beforeReply)
            .every(([value]) => value === null),
        ).toBe(true);
      if (reopened) {
        await act(async () => project(late));
        expect(getState().view).toBe("launcher");
        expect(getCurrentWorkspaceIdentity()).toBeNull();
      }
      if (switchAfterRestore) {
        expect(notice).toHaveBeenCalledExactlyOnceWith(message);
        insert(projects, {
          id: "other",
          title: "B",
          createdAt,
          updatedAt: createdAt,
        });
        await act(async () => useProjectStore.getState().loadProject("other"));
        expect(getLoadedProjectId()).toBe("other");
        expect(getCurrentWorkspaceIdentity()).toEqual(oldIdentity);
        await act(async () => getState().showLauncher());
        expect(
          screen.getByText(i18next.t("launcher.recentWorkspaces")),
        ).toBeVisible();
        expect.soft(screen.queryByText(message)).toBeNull();
        expect.soft(getState().error).toBe(otherError);
        if (otherError) expect(screen.getByText(otherError)).toBeVisible();
        expect(notice).toHaveBeenCalledExactlyOnceWith(message);
      }
    } finally {
      stop();
    }
  },
);

function run() {
  const command = getInlineAiCommands().find((cmd) => cmd.id === "continue");
  body()!.view.dom.dispatchEvent(
    new CustomEvent("inlineai:slash-command", { detail: { command } }),
  );
}
function blocked() {
  expect.soft(starts).not.toHaveBeenCalled();
  expect.soft(streams).toHaveLength(0);
  expect(toast.info).toHaveBeenCalledWith(
    i18next.t("inlineAi.gridBeatPending"),
  );
}

it.each([
  "入力済み",
  "変換中",
  "保存中",
  "未取消失敗",
  "準備中の入力",
  "準備中に取消",
  "投影交替",
])("中央コマンド → context の照合: %s", async (order) => {
  await open();
  const { input, change, cancel } = await add();
  if (order === "変換中") fireEvent.compositionStart(input);
  else if (order !== "準備中の入力") change();
  if (order === "保存中" || order === "未取消失敗") {
    write = latch();
    fireEvent.keyDown(input, { key: "Enter" });
    await until(() => write?.entered.mock.calls.length);
    if (order === "未取消失敗") {
      failWrite = true;
      await act(async () => write?.release());
      expect(input.value).toBe("new");
      write = undefined;
    }
  }
  context = latch();
  useCodexHighlightStore.getState().setMatchedEntryIds(["matched-id"]);
  run();
  await until(() => context?.entered.mock.calls.length);
  expect(starts).not.toHaveBeenCalled();
  if (order === "準備中の入力") change();
  if (order === "準備中に取消") cancel();
  if (order === "投影交替") {
    const before = pane()!.dataset.editorLoadedProjectionKey;
    act(() => useExternalWriteStore.getState().bumpReloadNonce(key));
    await until(
      () =>
        body()?.isEditable &&
        pane()!.dataset.editorLoadedProjectionKey !== before,
    );
    cancel();
  }
  await act(async () => context?.release());
  if (order === "投影交替") {
    expect(starts).not.toHaveBeenCalled();
    expect(streams).toHaveLength(0);
    return;
  }
  if (order !== "準備中に取消") {
    blocked();
    if (write) {
      await act(async () => write?.release());
      await until(() => !input.isConnected);
      expect(db.exec("SELECT version FROM tree_nodes")[0].values[0][0]).toBe(1);
    } else cancel();
    expect(starts).not.toHaveBeenCalled();
    run();
  }
  await until(() => streams.length === 1);
  expect(starts).toHaveBeenCalledExactlyOnceWith(encodeDocumentKey(key));
  expect(ai().activeEditor).toBe(body());
});

it.each(["離脱直後", "破棄後"])(
  "中央コマンド → context 保留 → 中央離脱 → Grid 取消 → %sに解放しても開始しない",
  async (order) => {
    const center = await open();
    const editor = body()!;
    const { input, change, cancel } = await add();
    change();
    context = latch();
    useCodexHighlightStore.getState().setMatchedEntryIds(["matched-id"]);
    run();
    await until(() => context?.entered.mock.calls.length);
    expect(starts).not.toHaveBeenCalled();
    center.unmount();
    expect(pane()).toBeNull();
    expect(input.value).toBe("new");
    cancel();
    expect(input.isConnected).toBe(false);
    if (order === "破棄後") await until(() => editor.isDestroyed);
    await act(async () => context?.release());
    expect({
      starts: starts.mock.calls.length,
      sends: streams.length,
      sessions: Number(ai().sessionId !== null),
      status: ai().status,
    }).toEqual({ starts: 0, sends: 0, sessions: 0, status: "idle" });
    expect(ai().activeEditor).toBeNull();
  },
);

function seedOtherScene(unplacedBeatsDoc = "[]") {
  const other = makeNodeData({ id: "scene-2", projectId });
  insert(treeNodes, {
    id: other.id,
    projectId,
    nodeType: "scene",
    title: other.title,
    version: 0,
    content: doc("Other"),
    unplacedBeatsDoc,
    sortOrder: 1,
    charCount: 5,
    createdAt,
    updatedAt: createdAt,
  });
  // 別場面の未配置の書込みも binding（incarnation）が要る。製品の作成時と同じく行を入れる。
  insert(narrativeSceneScopeBindings, {
    projectId,
    sceneId: other.id,
    sceneIncarnationId: "incarnation-other",
  });
  useTreeStore.setState({ nodes: [scene, other] });
  return other;
}

async function linearPair() {
  seedGridWorkspace();
  const { useLinearEditorStore } =
    await import("@/features/editor/linearEditorStore");
  const other = seedOtherScene();
  const linear = useLinearEditorStore.getState;
  linear().setInlineAiOwner(null);
  async function block(id: string) {
    const view = render(
      <LinearSceneBlock
        sceneId={id}
        isMounted
        isActive={id === scene.id}
        placeholderHeight={300}
        onHeightChange={() => {}}
        onFocus={() => {}}
      />,
    );
    await until(() => linear().editorsById[id]?.isEditable);
    const editor = linear().editorsById[id];
    function slash(commandId = "continue") {
      const command = getInlineAiCommands().find((cmd) => cmd.id === commandId);
      fireEvent(
        editor.view.dom,
        new CustomEvent("inlineai:slash-command", {
          detail: { command },
        }),
      );
    }
    return { id, editor, slash, unmount: view.unmount };
  }
  const a = await block(other.id);
  const b = await block(scene.id);
  function owner() {
    return linear().inlineAiOwnerSceneId;
  }
  async function holdContext(target: typeof a) {
    context = latch();
    useCodexHighlightStore.getState().setMatchedEntryIds(["matched-id"]);
    target.slash();
    await until(() => context?.entered.mock.calls.length);
    useCodexHighlightStore.getState().setMatchedEntryIds([]);
  }
  return { a, b, owner, holdContext };
}

async function finishLinear() {
  await act(async () => {
    streams[0].onTextDelta("+");
    streams[0].onDone({
      stopReason: "end_turn",
      inputTokens: null,
      outputTokens: null,
    });
  });
  expect(ai().status).toBe("diffShown");
}

it.each(["採用", "却下", "離脱"])(
  "Linear 二場面: A 保留 → Grid で B 拒否 → A 開始後の%s",
  async (action) => {
    const { a, b, owner, holdContext } = await linearPair();
    await holdContext(a);
    const { change, cancel } = await add();
    change();
    b.slash();
    await until(() => vi.mocked(toast.info).mock.calls.length);
    blocked();
    expect.soft(owner()).not.toBe(b.id);
    await act(async () => context?.release());
    await until(() => streams.length === 1);
    expect(starts).toHaveBeenCalledOnce();
    expect(ai().activeEditor === a.editor).toBe(true);
    expect.soft(owner()).toBe(a.id);
    if (action === "離脱") {
      const signal = ai().abortController!.signal;
      a.unmount();
      expect.soft(signal.aborted).toBe(true);
    } else {
      await finishLinear();
      expect(a.editor.getText()).toContain("+");
      const label = action === "採用" ? "inlineAi.accept" : "inlineAi.reject";
      fireEvent.click(screen.getByText(i18next.t(label)));
      expect.soft(a.editor.getText().includes("+")).toBe(action === "採用");
    }
    expect(b.editor.getText()).toBe("Seed");
    expect(ai().status).toBe("idle");
    expect(ai().sessionId).toBeNull();
    expect(ai().activeEditor).toBeNull();
    expect(owner()).toBeNull();
    cancel();
  },
);

it("Linear 二場面: Grid なしなら先に開始した B を遅い A が奪わない", async () => {
  const { a, b, owner, holdContext } = await linearPair();
  await holdContext(a);
  b.slash();
  await until(() => streams.length === 1);
  const session = ai().sessionId;
  await act(async () => context?.release());
  a.unmount();
  expect(starts).toHaveBeenCalledOnce();
  expect(streams).toHaveLength(1);
  expect(ai().sessionId).toBe(session);
  expect(ai().activeEditor === b.editor).toBe(true);
  expect(owner()).toBe(b.id);
  b.unmount();
  expect(ai().sessionId).toBeNull();
});

it("Linear 二場面: B の遅い Grid 拒否と離脱は実行中の A を解放しない", async () => {
  const { a, b, owner, holdContext } = await linearPair();
  const { change, cancel } = await add();
  change();
  await holdContext(b);
  a.slash();
  await until(() => streams.length === 1);
  const session = ai().sessionId;
  await act(async () => context?.release());
  expect(toast.info).toHaveBeenCalledWith(
    i18next.t("inlineAi.gridBeatPending"),
  );
  b.unmount();
  expect(starts).toHaveBeenCalledOnce();
  expect(streams).toHaveLength(1);
  expect(ai().sessionId).toBe(session);
  expect(ai().activeEditor === a.editor).toBe(true);
  expect(owner()).toBe(a.id);
  cancel();
});

it("Linear 二場面: A 実行中の B のコマンド・パレット送信と A の再試行", async () => {
  const { a, b, owner } = await linearPair();
  b.slash("describe");
  const submit = await screen.findByText("▶");
  a.slash();
  await until(() => streams.length === 1);
  const session = ai().sessionId;
  b.slash();
  expect(toast.info).toHaveBeenCalledWith(i18next.t("inlineAi.sessionBusy"));
  fireEvent.click(submit);
  expect(starts).toHaveBeenCalledOnce();
  expect(ai().sessionId).toBe(session);
  expect(owner()).toBe(a.id);
  await finishLinear();
  fireEvent.click(screen.getByText(`↺ ${i18next.t("common.retry")}`));
  await until(() => streams.length === 2);
  expect(starts).toHaveBeenCalledTimes(2);
  expect(ai().sessionId).not.toBe(session);
  expect(ai().activeEditor === a.editor).toBe(true);
  expect(a.editor.getText()).toBe("Other");
  expect(owner()).toBe(a.id);
  a.unmount();
  expect(ai().sessionId).toBeNull();
});

function storeProposal(
  mode: "insert" | "append" | "replace",
  stagingId = "p",
  time = createdAt,
) {
  const proposal = {
    mode,
    text: "_",
    replaceFrom: 2,
    replaceTo: 3,
  };
  insert(proseStaging, {
    id: stagingId,
    projectId,
    sceneId: scene.id,
    baseVersion: 0,
    status: "proposed",
    createdAt: time,
    proposedContent: JSON.stringify(proposal),
  });
  return { ...proposal, stagingId, sceneId: scene.id };
}

async function requestProposal(mode: "insert" | "replace") {
  act(() => {
    body()!.commands.setTextSelection(1);
  });
  storeProposal(mode);
  await act(async () => staging().requestResurface(scene.id));
}

async function showProposal(mode: "insert" | "replace" = "insert") {
  await requestProposal(mode);
  expect(ai().status).toBe("diffShown");
  expect(ai().activeEditor).toBe(body());
  expect(ai().stagingId).toBe("p");
  expect(ai().mode).toBe(mode);
  expect(body()?.getText()).toBe(mode === "insert" ? "_Seed" : "Se_ed");
  return body()!.view.dom;
}

it.each(["insert", "replace"] as const)(
  "中央の専用提案 %s: 差分の表示中もクリックで本文にフォーカスできる",
  async (mode) => {
    await open();
    const dom = await showProposal(mode);
    expect(dom.isContentEditable).toBe(true);
    await userEvent.click(dom);
    expect(document.activeElement).toBe(dom);
    expect(ai().status).toBe("diffShown");
  },
);

function queued(sceneId: string) {
  return (staging().queue?.[sceneId] ?? []).map((p) => p.stagingId);
}

function expectUnshown(text = "Seed", saved = doc(text)) {
  expect(starts).not.toHaveBeenCalled();
  expect(ai().status).toBe("idle");
  expect(body()?.getText()).toBe(text);
  expect(proseDecisions).not.toHaveBeenCalled();
  expect(
    db.exec(
      "SELECT t.content, p.status FROM tree_nodes t JOIN prose_staging p ON t.id = p.scene_id WHERE p.id = 'p'",
    )[0].values,
  ).toEqual([[saved, "proposed"]]);
}

it.each(["insert", "replace"] as const)(
  "中央の専用提案 %s: Grid 入力中は列に残し、開き直すまで表示しない",
  async (mode) => {
    const center = await open();
    const { input, change, cancel } = await add();
    change();
    await requestProposal(mode);
    expect(input.value).toBe("new");
    expect(isGridBeatPending(scene.id)).toBe(true);
    expect(staging().pending).toBeNull();
    expect(queued(scene.id)).toEqual(["p"]);
    expectUnshown();
    expect(toast.info).not.toHaveBeenCalledWith(
      i18next.t("inlineAi.gridBeatPending"),
    );
    cancel();
    expect(isGridBeatPending(scene.id)).toBe(false);
    await act(async () => {
      body()!.commands.setTextSelection(2);
      staging().enqueue({ ...staging().queue[scene.id][0] });
      staging().requestResurface(scene.id);
    });
    expectUnshown();
    expect(staging().pending).toBeNull();
    expect(queued(scene.id)).toEqual(["p"]);
    expect(isAutoApplyUnapplied("p")).toBe(false);
    expect(streams).toHaveLength(0);
    center.unmount();
    render(<EditorFrame />);
    await until(() => ai().status === "diffShown");
    expect(ai().stagingId).toBe("p");
    expect(ai().mode).toBe(mode);
    expect(staging().pending).toBeNull();
  },
);

it.each(["事前保存", "分割準備"])(
  "中央の専用提案: %s中に Grid 入力が始まっても見送る",
  async (when) => {
    await open();
    const grid = await add();
    if (when === "事前保存") {
      act(() => {
        body()!.commands.insertContentAt(1, "z");
      });
      write = latch();
    } else {
      render(<EditorFrame />);
      await until(
        () => getSplitSceneEditors(encodeDocumentKey(key)).length === 2,
      );
    }
    const text = write ? "zSeed" : "Seed";
    const saved = write ? JSON.stringify(body()!.getJSON()) : doc(text);
    const p = storeProposal("replace");
    act(() => staging().enqueue(p));
    if (write) await until(() => write?.entered.mock.calls.length);
    expect(staging().pending).toBe(p);
    grid.change();
    await act(async () => write?.release());
    expect(isGridBeatPending(scene.id)).toBe(true);
    expectUnshown(text, saved);
    grid.cancel();
    await act(async () => {
      body()!.commands.setTextSelection(2);
    });
    expectUnshown(text, saved);
    expect(staging().pending).toBe(p);
  },
);

async function holdFinalRead() {
  const read = latch();
  proposalRead = read;
  act(() => staging().requestResurface(scene.id));
  await until(() => read.entered.mock.calls.length === 2);
  return read;
}

function enqueueOtherAppend(sceneId: string) {
  const q = { sceneId, stagingId: "q", mode: "append", text: "Q" } as const;
  act(() => staging().enqueue(q));
  expect(staging().pending).toBe(q);
  return q;
}

it.each(["入力中", "見送り後に取消"])(
  "中央の専用提案: Grid %s、遅い DB 照合で別場面の追記を上書きしない",
  async (order) => {
    const other = seedOtherScene();
    await open();
    const grid = await add();
    grid.change();
    const p = storeProposal("insert");
    const read = await holdFinalRead();
    if (order === "見送り後に取消") {
      act(() => staging().enqueue(p));
      expect(staging().pending).toBeNull();
      expect(queued(scene.id)).toEqual(["p"]);
      grid.cancel();
    }
    const q = enqueueOtherAppend(other.id);
    await act(async () => read.release());
    expect(staging().pending).toBe(q);
    expectUnshown();
    expect(isAutoApplyUnapplied("p")).toBe(false);
    if (order === "入力中") grid.cancel();
  },
);

async function enableAutoAccept() {
  act(() =>
    useSettingsStore.getState().set("ai.autoAcceptBodyProposals", "true"),
  );
  expect(await isAutoAcceptEnabled(projectId)).toBe(true);
}

it("Grid なし: 自動反映の最終照合中に別場面の提案が入る場合の表示を照合する", async () => {
  const other = seedOtherScene();
  await open();
  await enableAutoAccept();
  storeProposal("append");
  setAutoApplyUnapplied("p", true);
  try {
    const read = await holdFinalRead();
    enqueueOtherAppend(other.id);
    await act(async () => read.release());
    await until(() => ai().stagingId === "p");
    expect(body()?.getText()).toBe("Seed\n\n_");
    expect(staging().pending).toBeNull();
    expect(queued(other.id)).toEqual(["q"]);
  } finally {
    setAutoApplyUnapplied("p", false);
  }
});

it("Grid 入力中: 外部提案の通知と、同じ場面の後から届いた追記の扱いを照合する", async () => {
  await open();
  await enableAutoAccept();
  const grid = await add();
  grid.change();
  const r = storeProposal("insert", "r", "2025-12-31T00:00:00.000Z");
  const p = storeProposal("append");
  act(() => staging().enqueue(p));
  expect(staging().pending).toBeNull();
  expect(queued(scene.id)).toEqual(["p"]);
  setupAutoAcceptProseConsumer();
  try {
    await act(() =>
      processExternalEventsForTest(
        [
          {
            id: 1,
            eventUid: "proposal",
            projectId,
            sceneId: scene.id,
            domain: "prose",
            opType: "prose.propose",
            entityType: "prose_staging",
            entityId: r.stagingId,
            payload: "{}",
            sessionId: "external",
            sequence: 1,
            timestamp: Date.now(),
            prevHash: "0",
            hash: "1",
          },
        ],
        projectId,
      ),
    );
    expectUnshown();
    expect(staging().pending).toBeNull();
    expect(queued(scene.id)).toEqual(["p", "r"]);
    expect(isAutoApplyUnapplied("p")).toBe(false);
  } finally {
    stopExternalWriteFeed();
    setProseProposalHandler(null);
    resetAutoAcceptProseConsumerForTest();
    grid.cancel();
  }
});

describe("中央の専用提案のキー", () => {
  function expectUndecided() {
    expect(proseDecisions).not.toHaveBeenCalled();
    expect(ai().status).toBe("diffShown");
    expect(ai().stagingId).toBe("p");
    expect(ai().activeEditor).toBe(body());
    expect(body()?.getText()).toBe("_Seed");
    expect(body()?.view.dom.querySelector(".diff-add")?.textContent).toBe("_");
    expect(
      db.exec(
        "SELECT t.content, t.version, p.status FROM tree_nodes t JOIN prose_staging p ON t.id = p.scene_id WHERE p.id = 'p'",
      )[0].values,
    ).toEqual([[doc("Seed"), 0, "proposed"]]);
  }

  const press = (key: string) =>
    key === "Tab" ? userEvent.tab() : userEvent.keyboard("{Escape}");

  describe.each(["追加", "編集"])("別場面の Grid %s", (mode) => {
    it.each(["Tab", "Escape"])(
      "%s はその欄の移動・保存または取消だけ",
      async (key) => {
        const other = seedOtherScene(oldBeats);
        useTreeStore.getState().setNodePreview(other.id, {
          unplaced: '["old"]',
          unplacedBeatIds: ["b"],
        });
        await open();
        await showProposal();
        const grid = render(
          <>
            {gridCard(other)}
            <button type="button">次</button>
          </>,
        );
        if (mode === "追加") {
          await userEvent.click(
            grid.getByRole("button", {
              name: i18next.t("grid.card.addBeatPrompt"),
            }),
          );
        } else {
          await userEvent.dblClick(grid.getByText("old"));
        }
        const field = () => grid.container.querySelector("textarea");
        await until(field);
        const input = field()!;
        await userEvent.fill(input, "new");
        expect(document.activeElement).toBe(input);
        expect(isGridBeatPending(other.id)).toBe(true);
        await press(key);
        expectUndecided();
        await until(() => !field() && !isGridBeatPending(other.id));
        expect(beatWrites).toHaveBeenCalledTimes(key === "Tab" ? 1 : 0);
        const [version, beats] = db.exec(
          "SELECT version, unplaced_beats_doc FROM tree_nodes WHERE id = ?",
          [other.id],
        )[0].values[0];
        if (key === "Tab") {
          expect(grid.container.contains(document.activeElement)).toBe(true);
          expect(version).toBe(1);
          expect(beats).toContain("new");
          expect(String(beats).includes("old")).toBe(mode === "追加");
        } else {
          expect([version, beats]).toEqual([0, oldBeats]);
        }
        expectUndecided();
      },
    );
  });

  it("別 pane の本文では操作しない", async () => {
    useTabStore.getState().openInSecondaryGroup(seedOtherScene().id);
    useTabStore.getState().setActiveGroup(0);
    await open();
    const peer = () =>
      document.querySelector<HTMLElement>(
        '[data-editor-input-group="1"] .ProseMirror',
      );
    await until(() => peer()?.textContent === "Other");
    const dom = await showProposal();
    expect(peer()).not.toBe(dom);
    for (const key of ["Escape", "Tab"]) {
      await userEvent.click(peer()!);
      expect(document.activeElement).toBe(peer());
      await press(key);
      expectUndecided();
    }
  });

  function sendUnclaimedKeys(
    target: HTMLElement,
    flags: KeyboardEventInit = {},
  ) {
    for (const key of ["Tab", "Escape"]) {
      expect(document.activeElement).toBe(target);
      const event = new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...flags,
      });
      expect(event.isComposing).toBe(flags.isComposing ?? false);
      expect(event.keyCode).toBe(flags.keyCode ?? 0);
      // ProseMirror 等が自身で処理する前に、window からキーが届いたことを確認する。
      const delivered = vi.fn((e: KeyboardEvent) => e.defaultPrevented);
      document.addEventListener("keydown", delivered, {
        capture: true,
        once: true,
      });
      fireEvent(target, event);
      expect(delivered).toHaveReturnedWith(false);
    }
  }

  it("本文の内側の別の入力欄には両キーを届ける", async () => {
    await open();
    const dom = await showProposal();
    const input = document.createElement("input");
    dom.append(input);
    input.focus();
    sendUnclaimedKeys(input);
    input.remove();
    await act(async () => {});
    expectUndecided();
  });

  it("フォーカスなしでは操作せず、本文をクリックした後の Tab で一度だけ反映する", async () => {
    await open();
    const dom = await showProposal();
    for (const key of ["Escape", "Tab"]) {
      (document.activeElement as HTMLElement).blur();
      expect(document.activeElement).toBe(document.body);
      await press(key);
      expectUndecided();
    }
    await userEvent.click(dom);
    await userEvent.tab();
    await until(() => ai().status === "idle");
    expect(proseDecisions).toHaveBeenCalledExactlyOnceWith(
      "agent_apply_prose_stage",
      "p",
    );
  });

  it("toolbar の Tab は移動、Escape は一度だけ破棄", async () => {
    await open();
    await showProposal();
    screen.getByRole("button", { name: /^反映/ }).focus();
    await userEvent.tab();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: /^破棄/ }),
    );
    expectUndecided();
    await userEvent.keyboard("{Escape}");
    await until(() => ai().status === "idle");
    expect(proseDecisions).toHaveBeenCalledExactlyOnceWith(
      "agent_discard_prose_stage",
      "p",
    );
  });

  it.each(["Tab", "Escape", "反映", "破棄"])(
    "変換終了後の %s だけを一度使う",
    async (action) => {
      await open();
      const dom = await showProposal();
      await userEvent.click(dom);
      const editor = body()!;
      expect(editor.view.composing).toBe(false);
      sendUnclaimedKeys(dom, { isComposing: true });
      expect(editor.view.composing).toBe(false);
      sendUnclaimedKeys(dom, { keyCode: 229 });
      fireEvent.compositionStart(dom);
      expect(editor.view.composing).toBe(true);
      sendUnclaimedKeys(dom);
      fireEvent.compositionEnd(dom);
      await until(() => !editor.view.composing);
      expect(document.activeElement).toBe(dom);
      expectUndecided();
      if (action === "Tab" || action === "Escape") await press(action);
      else
        await userEvent.click(
          screen.getByRole("button", { name: new RegExp(`^${action}`) }),
        );
      await until(() => ai().status === "idle");
      expect(proseDecisions).toHaveBeenCalledExactlyOnceWith(
        action === "Tab" || action === "反映"
          ? "agent_apply_prose_stage"
          : "agent_discard_prose_stage",
        "p",
      );
    },
  );
});

it.each(["Tab", "Escape"])(
  "Linear 通常生成の差分は別場面からの %s も使える",
  async (key) => {
    const { a, b } = await linearPair();
    a.slash();
    await until(() => streams.length === 1);
    await finishLinear();
    expect(ai().stagingId).toBeNull();
    b.editor.view.dom.focus();
    expect(document.activeElement).toBe(b.editor.view.dom);
    await userEvent.keyboard(`{${key}}`);
    expect(ai().status).toBe("idle");
    expect(a.editor.getText().includes("+")).toBe(key === "Tab");
    expect(b.editor.getText()).toBe("Seed");
  },
);

it.each([0, 1])("A/B 候補 %i 採用: Grid 先で開始・送信 0", async (index) => {
  await open();
  const { input, change, cancel } = await add();
  change();
  failWrite = true;
  await userEvent.click(body()!.view.dom);
  expect(input.value).toBe("new");
  await userEvent.keyboard("{Control>}{Shift>}{Space}{/Shift}{/Control}");
  const button = (name: string) => screen.findByRole("button", { name });
  await userEvent.click(await button("A/B"));
  await userEvent.fill(
    await screen.findByPlaceholderText(
      i18next.t("abTest.promptVariantPlaceholder"),
    ),
    "B",
  );
  await userEvent.click(await button(i18next.t("abTest.run")));
  for (const i of [0, 1]) {
    await until(() => streams.length === i + 1);
    await act(async () => {
      streams[i].onTextDelta("answer");
      streams[i].onDone({
        stopReason: "end_turn",
        inputTokens: null,
        outputTokens: null,
      });
    });
  }
  const choices = await screen.findAllByRole("button", {
    name: i18next.t("abTest.adopt"),
  });
  streams.length = 0;
  await userEvent.click(choices[index]);
  blocked();
  expect(ai().sessionId).toBeNull();
  expect(body()?.getText()).toBe("Seed");
  cancel();
});

const beat = (id: string, text = id) => ({
  id,
  beatType: "free" as const,
  pov: null,
  collapsed: false,
  content: [{ type: "text", text }],
});
const preview = () => useTreeStore.getState().nodePreviews[scene.id];

it("binding の無い場面には Grid の追加を書かず、入力は欄に残して行を増やさない", async () => {
  // 製品では場面の作成が binding を作る。ここでは binding だけを消し、書込みの読みが拒むことを確かめる。
  db.run("DELETE FROM narrative_scene_scope_bindings WHERE scene_id = ?", [
    scene.id,
  ]);
  db.run("UPDATE tree_nodes SET unplaced_beats_doc = ?", [
    JSON.stringify([beat("A")]),
  ]);
  const savedRow = () =>
    db.exec("SELECT unplaced_beats_doc, version FROM tree_nodes WHERE id = ?", [
      scene.id,
    ])[0].values[0];
  const before = savedRow();
  const { input, change } = await add();
  change();
  fireEvent.keyDown(input, { key: "Enter" });
  // 入力が欄に残る間は保留の印が残るので、待つのは書込みの試みが終わったことだけにする。
  await until(() => !isGridBeatMutationRunning(scene.id));
  expect(beatWrites).not.toHaveBeenCalled();
  expect(savedRow()).toEqual(before);
  // 失敗は見える形で残す：入力は欄に残り、捨てられず、一覧に新しい行も出ない。
  expect(input.value).toBe("new");
  const rowTexts = [...document.querySelectorAll("ol li span:last-child")].map(
    (element) => element.textContent,
  );
  expect(rowTexts).not.toContain("new");
});

it("Grid の追加・編集で空欄を飛ばし、表示と番号を一緒に更新する", async () => {
  const field = () => document.querySelector("textarea");
  db.run("UPDATE tree_nodes SET unplaced_beats_doc = ?", [
    JSON.stringify([beat("A", " "), beat("B")]),
  ]);
  await saveUnplacedBeatDraftFromGrid(scene.id, "C", "C");
  const grid = renderGrid();
  expect(grid.queryByText("A")).toBeNull();
  expect(grid.getByText("B")).toBeVisible();
  expect(grid.getByText("C")).toBeVisible();
  expect(preview()).toMatchObject({
    unplaced: '["B","C"]',
    unplacedBeatIds: ["B", "C"],
  });
  await userEvent.dblClick(grid.getByText("B"));
  await until(field);
  expect(field()?.value).toBe("B");
  await userEvent.fill(field()!, "B edited");
  await userEvent.keyboard("{Enter}");
  await until(() => !field());
  expect(grid.getByText("B edited")).toBeVisible();
  expect(preview()).toMatchObject({
    unplaced: '["B edited","C"]',
    unplacedBeatIds: ["B", "C"],
  });
  const saved = JSON.stringify([
    beat("A", " "),
    beat("B", "B edited"),
    beat("C"),
  ]);
  expect(beatWrites).toHaveBeenLastCalledWith({
    unplacedBeatsDoc: saved,
    unplacedBeatPreview: '["B edited","C"]',
  });
  expect(
    db.exec("SELECT unplaced_beats_doc FROM tree_nodes")[0].values,
  ).toEqual([[saved]]);
});

describe("Grid の未配置ビートの番号", () => {
  const store = useUnplacedBeatsStore.getState;
  const saved = () =>
    JSON.parse(
      db.exec("SELECT unplaced_beats_doc FROM tree_nodes WHERE id = ?", [
        scene.id,
      ])[0].values[0][0] as string,
    );
  function card() {
    const view = renderGrid();
    const field = () => view.container.querySelector("textarea");
    const rows = () => view.container.querySelectorAll("ol li span:last-child");
    function expectClosed() {
      expect(field()).toBeNull();
      expect(isGridBeatPending(scene.id)).toBe(false);
      expect(collectQuiescenceParticipantRecovery()).toEqual([]);
      expect(beatWrites).not.toHaveBeenCalled();
    }
    async function editB(text: string) {
      const index = preview().unplacedBeatIds!.indexOf("B");
      await userEvent.dblClick(rows()[index]);
      await until(field);
      expect(field()?.value).toBe(text);
      await userEvent.fill(field()!, "B edited");
      expect(collectQuiescenceParticipantRecovery()).toMatchObject([
        { beatId: "B", text: "B edited" },
      ]);
      await userEvent.keyboard("{Enter}");
      await until(() => !field());
      expect(beatWrites).toHaveBeenCalledOnce();
    }
    return { ...view, field, rows, expectClosed, editB };
  }

  beforeEach(() => {
    seedGridWorkspace();
    db.run(
      "UPDATE tree_nodes SET unplaced_beats_doc = ?, unplaced_beat_preview = ?",
      [JSON.stringify([beat("A"), beat("B")]), '["古い一覧"]'],
    );
  });

  const rubyB = {
    ...beat("B"),
    content: [
      { type: "text", text: "後方" },
      { type: "ruby", attrs: { base: "漢字", annotation: "かんじ" } },
    ],
  };
  const mention = { type: "mention", attrs: { id: "e1", label: "名前" } };

  async function cardFromDb() {
    await useTreeStore.getState().reloadTreeOrThrow(projectId);
    const grid = card();
    await until(() => preview()?.unplacedBeatIds?.length);
    return grid;
  }

  it("一覧で番号が重複した後方を選んでも読込時に残った先頭は開かない", async () => {
    db.run("UPDATE tree_nodes SET unplaced_beats_doc = ?", [
      JSON.stringify([beat("B"), rubyB]),
    ]);
    const grid = await cardFromDb();
    beatRead = latch();
    await userEvent.dblClick(grid.getByText("後方漢字"));
    db.run(
      "UPDATE tree_nodes SET unplaced_beats_doc = ?, version = version + 1",
      [JSON.stringify([beat("B")])],
    );
    await act(async () => beatRead?.release());
    grid.expectClosed();
    expect(beatReads).toHaveBeenCalledOnce();
    expect(saved()).toEqual([beat("B")]);
  });

  it("中央の保存完了で番号が重複した一覧が戻っても両方の行を開かない", async () => {
    await open();
    const beats = [beat("B"), rubyB];
    act(() => store().setBeats(scene.id, beats));
    const grid = card();
    write = latch();
    const saving = saveScene(scene.id);
    await until(() => write?.entered.mock.calls.length);
    act(() => store().setBeats(scene.id, [beats[0]]));
    expect(preview().unplacedBeatIds).toEqual(["B"]);
    await act(async () => {
      write?.release();
      await saving;
    });
    expect(Array.from(grid.rows(), (row) => row.textContent)).toEqual([
      "B",
      "後方漢字",
    ]);
    expect(beatWrites).toHaveBeenCalledOnce();
    beatWrites.mockClear();
    for (const row of grid.rows()) {
      await userEvent.dblClick(row);
      grid.expectClosed();
    }
    expect(store().getBeats(scene.id)).toEqual([beats[0]]);
    expect(saved()).toEqual(beats);
  });

  it.each(["先頭", "後方", "表示範囲外", "空欄"])(
    "一覧では一意でも読込時に番号が重複した B は開かない（%s）",
    async (row) => {
      const beats = [
        beat("B"),
        ...(row === "表示範囲外"
          ? Array.from({ length: 7 }, (_, i) => beat(String(i)))
          : []),
        row === "空欄" ? beat("B", "  ") : rubyB,
      ];
      const other = row === "後方" ? 0 : beats.length - 1;
      db.run("UPDATE tree_nodes SET unplaced_beats_doc = ?", [
        JSON.stringify(
          beats.map((b, i) => (i === other ? { ...b, id: "C" } : b)),
        ),
      ]);
      const grid = await cardFromDb();
      db.run("UPDATE tree_nodes SET unplaced_beats_doc = ?", [
        JSON.stringify(beats),
      ]);
      await userEvent.dblClick(
        grid.getByText(row === "後方" ? "後方漢字" : "B"),
      );
      expect(store().getBeats(scene.id)).toEqual(beats);
      grid.expectClosed();
    },
  );

  it.each([
    ["番号が重複", "B edited"],
    ["番号が重複", ""],
    ["メンションだけ", "B edited"],
    ["メンションだけ", ""],
  ])("編集中の B（%s）に「%s」を書かず下書きを残す", async (change, text) => {
    const grid = await cardFromDb();
    await userEvent.dblClick(grid.getByText("B"));
    await until(grid.field);
    await userEvent.fill(grid.field()!, text);
    act(() => {
      if (change === "番号が重複") store().addBeat(scene.id, rubyB);
      else store().updateBeat(scene.id, "B", { content: [mention] });
    });
    const before = structuredClone(store().getBeats(scene.id));
    beatReads.mockClear();
    await act(async () => {
      fireEvent.keyDown(grid.field()!, { key: "Enter" });
    });
    expect(beatWrites).not.toHaveBeenCalled();
    expect(beatReads).toHaveBeenCalled();
    expect(store().getBeats(scene.id)).toEqual(before);
    expect(saved()).toEqual([beat("A"), beat("B")]);
    expect(grid.field()?.value).toBe(text);
    expect(collectQuiescenceParticipantRecovery()).toMatchObject([
      { beatId: "B", text },
    ]);
    fireEvent.keyDown(grid.field()!, { key: "Escape" });
  });

  it("B の保存中に中央で末尾をメンションだけにしたら古い表示からは開かない", async () => {
    await open();
    act(() => store().setBeats(scene.id, [beat("A"), beat("B")]));
    const grid = card();
    await userEvent.dblClick(grid.rows()[1]);
    await until(grid.field);
    await userEvent.fill(grid.field()!, "B saved");
    write = latch();
    await userEvent.keyboard("{Enter}");
    await until(() => write?.entered.mock.calls.length);
    act(() => store().updateBeat(scene.id, "B", { content: [mention] }));
    expect(preview().unplacedBeatIds).toEqual(["A"]);
    await act(async () => write?.release());
    expect(grid.rows()[1].textContent).toBe("B saved");
    expect(beatWrites).toHaveBeenCalledOnce();
    beatWrites.mockClear();
    await userEvent.dblClick(grid.rows()[1]);
    expect(store().getBeats(scene.id)[1].content).toEqual([mention]);
    grid.expectClosed();
  });

  it.each(["A", "B"])(
    "B の読込中に %s が消えても C を開かず、残った B だけを保存する",
    async (removed) => {
      await saveUnplacedBeatDraftFromGrid(scene.id, "C", "C");
      store().clearScene(scene.id);
      beatWrites.mockClear();
      beatReads.mockClear();
      const grid = card();
      beatRead = latch();
      await userEvent.dblClick(grid.getByText("B"));
      await until(() => beatRead?.entered.mock.calls.length);
      expect(beatReads).toHaveBeenCalledOnce();
      const remaining = [beat(removed === "A" ? "B" : "A"), beat("C")];
      db.run(
        "UPDATE tree_nodes SET unplaced_beats_doc = ?, version = version + 1",
        [JSON.stringify(remaining)],
      );
      await act(async () => beatRead?.release());
      if (removed === "B") {
        grid.expectClosed();
        expect(saved()).toEqual(remaining);
        return;
      }
      expect(grid.field()?.value).toBe("B");
      await userEvent.fill(grid.field()!, "B edited");
      await userEvent.keyboard("{Enter}");
      await until(() => !grid.field());
      expect(beatWrites).toHaveBeenCalledExactlyOnceWith({
        unplacedBeatsDoc: JSON.stringify([beat("B", "B edited"), beat("C")]),
        unplacedBeatPreview: '["B edited","C"]',
      });
      expect(saved()).toEqual([beat("B", "B edited"), beat("C")]);
    },
  );

  it("DB の一覧は置き場だけを一度読み直し、番号が付く前のダブルクリックを持ち越さない", async () => {
    await useTreeStore.getState().reloadTreeOrThrow(projectId);
    expect(beatReads).not.toHaveBeenCalled();
    beatRead = latch();
    const grid = card();
    await userEvent.dblClick(grid.getByText("古い一覧"));
    await until(() => beatRead?.entered.mock.calls.length);
    grid.expectClosed();
    await act(async () => beatRead?.release());
    grid.expectClosed();
    expect(beatReads).toHaveBeenCalledOnce();
    expect(beatReads.mock.calls[0][0]).not.toContain('"content"');
    expect(preview()).toMatchObject({
      unplaced: '["A","B"]',
      unplacedBeatIds: ["A", "B"],
    });
    await grid.editB("B");
    expect(saved()).toEqual([beat("A"), beat("B", "B edited")]);
  });

  it.each(["SELECT の失敗", "壊れた JSON"])(
    "番号の補完が失敗しても同じ一覧の再取得で開いて保存できる（%s）",
    async (failure) => {
      db.run(`UPDATE tree_nodes SET unplaced_beat_preview = '["A","B"]'`);
      await useTreeStore.getState().reloadTreeOrThrow(projectId);
      if (failure === "SELECT の失敗") {
        beatReads.mockImplementationOnce(() => {
          throw new Error("read failed");
        });
      } else {
        db.run("UPDATE tree_nodes SET unplaced_beats_doc = '['");
      }
      const grid = card();
      await act(async () => {});
      expect(preview().unplacedBeatIds).toBeUndefined();
      await userEvent.dblClick(grid.getByText("B"));
      grid.expectClosed();
      expect(beatReads).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(
          /^select "unplaced_beats_doc" from "tree_nodes"/i,
        ),
      );

      if (failure === "壊れた JSON") {
        db.run("UPDATE tree_nodes SET unplaced_beats_doc = ?", [
          JSON.stringify([beat("A"), beat("B")]),
        ]);
      }
      await act(async () =>
        useTreeStore.getState().reloadTreeOrThrow(projectId),
      );
      expect(beatReads).toHaveBeenCalledTimes(2);
      expect(preview().unplacedBeatIds).toEqual(["A", "B"]);
      await grid.editB("B");
      expect(saved()).toEqual([beat("A"), beat("B", "B edited")]);
    },
  );

  function mountCard(timing: string) {
    if (timing === "切替中") setCurrentWorkspaceIdentity(null);
    return card();
  }

  async function cancelWorkspaceSwitch(timing: string) {
    if (timing === "切替前")
      await act(async () => setCurrentWorkspaceIdentity(null));
    await act(async () =>
      setCurrentWorkspaceIdentity({ path: "/grid.gdx", openRevision: 1 }),
    );
  }

  it("発行前にマウントし、同じ作品・場面の別の置き場を SELECT できても古い一覧の本文と番号を変えない", async () => {
    await useTreeStore.getState().reloadTreeOrThrow(projectId);
    const other = [beat("other", "別の作業場の本文")];
    db.run("UPDATE tree_nodes SET unplaced_beats_doc = ?", [
      JSON.stringify(other),
    ]);
    const grid = mountCard("切替中");
    await act(async () => {});
    expect(saved()).toEqual(other);
    expect(preview().unplacedBeatIds).toBeUndefined();
    expect(preview().unplaced).toBe('["古い一覧"]');
    expect(Array.from(grid.rows(), (row) => row.textContent)).toEqual([
      "古い一覧",
    ]);
    expect(beatReads).not.toHaveBeenCalled();
    grid.expectClosed();
  });

  it.each(["元の世代の再発行", "一覧の再取得"])(
    "同じ act で一致・不一致の順に発行しても読まず、%sで一度だけ読んで保存できる",
    async (retry) => {
      await useTreeStore.getState().reloadTreeOrThrow(projectId);
      const grid = mountCard("切替中");
      db.run("UPDATE tree_nodes SET unplaced_beats_doc = ?", [
        JSON.stringify([beat("other", "別の作業場の本文")]),
      ]);
      await act(async () => {
        setCurrentWorkspaceIdentity({ path: "/grid.gdx", openRevision: 1 });
        setCurrentWorkspaceIdentity({ path: "/other.gdx", openRevision: 2 });
      });
      expect.soft(beatReads).not.toHaveBeenCalled();
      expect(preview()).toEqual({ placed: null, unplaced: '["古い一覧"]' });
      expect(grid.rows()[0].textContent).toBe("古い一覧");
      grid.expectClosed();

      db.run("UPDATE tree_nodes SET unplaced_beats_doc = ?", [
        JSON.stringify([beat("A"), beat("B")]),
      ]);
      if (retry === "元の世代の再発行") await cancelWorkspaceSwitch("切替中");
      else
        await act(async () =>
          useTreeStore.getState().reloadTreeOrThrow(projectId),
        );
      expect(beatReads).toHaveBeenCalledOnce();
      expect(preview().unplacedBeatIds).toEqual(["A", "B"]);
      await grid.editB("B");
      expect(saved()).toEqual([beat("A"), beat("B", "B edited")]);
    },
  );

  it.each(["前", "後"])(
    "SELECT 保留中にツリーの世代が替われば古い結果を採らない（identity の通知は応答の%s）",
    async (timing) => {
      await useTreeStore.getState().reloadTreeOrThrow(projectId);
      beatRead = latch();
      const grid = card();
      await until(() => beatRead?.entered.mock.calls.length);
      // 一覧の差し替えによるキャンセルとは独立に、世代だけを進める。
      act(() => useTreeStore.setState({ hydratedWorkspaceOpenRevision: 2 }));
      const publish = () =>
        setCurrentWorkspaceIdentity({ path: "/other.gdx", openRevision: 2 });
      if (timing === "前") act(publish);
      await act(async () => beatRead?.release());
      if (timing === "後") act(publish);
      expect(beatReads).toHaveBeenCalledOnce();
      expect(preview()).toEqual({ placed: null, unplaced: '["古い一覧"]' });
      expect(grid.rows()[0].textContent).toBe("古い一覧");
      grid.expectClosed();
    },
  );

  it.each(["元の作業場", "別の作業場"])(
    "発行前にマウントし、SELECT を保留して%sを発行しても、一覧更新なしで同世代の新しい読込だけを使う",
    async (target) => {
      await useTreeStore.getState().reloadTreeOrThrow(projectId);
      const old = latch();
      beatRead = old;
      const grid = mountCard("切替中");
      await act(async () => {});
      const same = target === "元の作業場";
      const identity = same
        ? { path: "/grid.gdx", openRevision: 1 }
        : { path: "/other.gdx", openRevision: 2 };
      beatRead = latch();
      await act(async () => setCurrentWorkspaceIdentity(identity));
      await act(async () => old.release());
      expect(preview().unplacedBeatIds).toBeUndefined();
      expect(grid.rows()[0].textContent).toBe("古い一覧");
      expect(old.entered).not.toHaveBeenCalled();
      expect(beatRead.entered).toHaveBeenCalledTimes(same ? 1 : 0);
      await act(async () => setCurrentWorkspaceIdentity(identity));
      db.run("UPDATE tree_nodes SET unplaced_beats_doc = ?", [
        JSON.stringify([beat("fresh", "発行後の本文")]),
      ]);
      await act(async () => beatRead?.release());
      expect(beatReads).toHaveBeenCalledTimes(same ? 1 : 0);
      expect(preview().unplacedBeatIds).toEqual(same ? ["fresh"] : undefined);
      expect(grid.rows()[0].textContent).toBe(
        same ? "発行後の本文" : "古い一覧",
      );
      grid.expectClosed();
    },
  );

  it("発行前にマウントしたカードを外すと作業場の購読を解除し、同世代の発行後も読まない", async () => {
    await useTreeStore.getState().reloadTreeOrThrow(projectId);
    const subscribed = vi.mocked(subscribeCurrentWorkspaceIdentity);
    subscribed.mockClear();
    const grid = mountCard("切替中");
    await act(async () => {});
    expect(subscribed).toHaveBeenCalledOnce();
    const stop = subscribed.mock.results[0].value;
    expect(stop).not.toHaveBeenCalled();
    grid.unmount();
    expect(stop).toHaveBeenCalledOnce();
    await cancelWorkspaceSwitch("切替中");
    expect(beatReads).not.toHaveBeenCalled();
  });

  it.each([
    ["切替前", "失敗"],
    ["切替前", "保留"],
    ["切替中", "失敗"],
    ["切替中", "保留"],
  ])(
    "%sにマウントし、作品切替の中止後は同じ一覧の再取得で一度だけ読み直し、2行目に保存できる（SELECT %s）",
    async (timing, result) => {
      db.run(
        "UPDATE tree_nodes SET unplaced_beats_doc = ?, unplaced_beat_preview = ?",
        [JSON.stringify([beat("A"), beat("old", "B")]), '["A","B"]'],
      );
      await useTreeStore.getState().reloadTreeOrThrow(projectId);
      if (result === "失敗") {
        beatReads.mockImplementationOnce(() => {
          throw new Error("read failed");
        });
      } else {
        beatRead = latch();
      }
      const grid = mountCard(timing);
      await act(async () => {});
      if (timing === "切替中") {
        expect(beatReads).not.toHaveBeenCalled();
        await cancelWorkspaceSwitch(timing);
      }
      expect(beatReads).toHaveBeenCalledOnce();
      if (beatRead) expect(beatRead.entered).toHaveBeenCalledOnce();

      if (timing === "切替前") {
        await cancelWorkspaceSwitch(timing);
        await act(async () => beatRead?.release());
      }
      expect(preview().unplacedBeatIds).toBeUndefined();
      await userEvent.dblClick(grid.rows()[1]);
      grid.expectClosed();
      expect(beatReads).toHaveBeenCalledOnce();

      db.run("UPDATE tree_nodes SET unplaced_beats_doc = ?", [
        JSON.stringify([beat("A"), beat("B")]),
      ]);
      const first = beatRead;
      beatRead = latch();
      await act(async () =>
        useTreeStore.getState().reloadTreeOrThrow(projectId),
      );
      await act(async () => first?.release());
      expect(beatReads).toHaveBeenCalledTimes(2);
      expect(beatRead.entered).toHaveBeenCalledOnce();
      expect(preview().unplacedBeatIds).toBeUndefined();
      await act(async () => beatRead?.release());
      expect(beatReads).toHaveBeenCalledTimes(2);
      expect(preview().unplacedBeatIds).toEqual(["A", "B"]);
      await grid.editB("B");
      expect(saved()).toEqual([beat("A"), beat("B", "B edited")]);
    },
  );

  it.each([
    ["切替前", "作業場"],
    ["切替前", "作品"],
    ["切替中", "作業場"],
    ["切替中", "作品"],
  ])(
    "%sにマウントし、別の%sに切り替えたままなら古いカードに番号を載せず同じ一覧でも読み直さない",
    async (timing, target) => {
      await useTreeStore.getState().reloadTreeOrThrow(projectId);
      beatRead = latch();
      const grid = mountCard(timing);
      await act(async () => {});
      const reads = timing === "切替中" ? 0 : 1;
      expect(beatRead.entered).toHaveBeenCalledTimes(reads);
      if (target === "作業場") {
        setCurrentWorkspaceIdentity({ path: "/other.gdx", openRevision: 2 });
      } else {
        useProjectStore.setState({ currentProjectId: "other" });
        if (timing === "切替中") await cancelWorkspaceSwitch(timing);
      }
      await act(async () => beatRead?.release());
      expect(preview().unplacedBeatIds).toBeUndefined();
      await act(async () =>
        useTreeStore.getState().reloadTreeOrThrow(projectId),
      );
      expect(beatReads).toHaveBeenCalledTimes(reads);
      expect(preview().unplacedBeatIds).toBeUndefined();
      grid.expectClosed();
    },
  );

  it("番号の補完後は再取得で一度だけ読み、配置済みだけの更新では読まない", async () => {
    await cardFromDb();
    expect(beatReads).toHaveBeenCalledOnce();
    await act(async () => useTreeStore.getState().reloadTreeOrThrow(projectId));
    expect(beatReads).toHaveBeenCalledTimes(2);
    await act(async () => {
      useTreeStore
        .getState()
        .setNodePreview(scene.id, { placed: '["配置済み"]' });
    });
    expect(beatReads).toHaveBeenCalledTimes(2);
    expect(preview().unplacedBeatIds).toEqual(["A", "B"]);
  });

  it.each(["切替なし", "切替前", "切替中"])(
    "%sにマウントし、番号の補完に失敗したカードを外すと購読が解除され再取得でも読まない",
    async (timing) => {
      await useTreeStore.getState().reloadTreeOrThrow(projectId);
      db.run("UPDATE tree_nodes SET unplaced_beats_doc = '['");
      // 離脱後は refresh が呼ばれても再描画されないので、通知自体も確認する。
      const subscribe = useTreeStore.subscribe;
      const notified = vi.fn();
      vi.spyOn(useTreeStore, "subscribe").mockImplementation((listener) =>
        subscribe((...args) => {
          notified();
          listener(...args);
        }),
      );
      const grid = mountCard(timing);
      await act(async () => {});
      expect(beatReads).toHaveBeenCalledTimes(timing === "切替中" ? 0 : 1);
      if (timing !== "切替なし") await cancelWorkspaceSwitch(timing);
      expect(beatReads).toHaveBeenCalledOnce();
      grid.unmount();
      notified.mockClear();
      await act(async () =>
        useTreeStore.getState().reloadTreeOrThrow(projectId),
      );
      expect(notified).not.toHaveBeenCalled();
      expect(beatReads).toHaveBeenCalledOnce();
    },
  );

  it("番号の補完中に配置済みだけを更新しても一度の読込で両方を表示する", async () => {
    await useTreeStore.getState().reloadTreeOrThrow(projectId);
    beatRead = latch();
    const grid = card();
    await until(() => beatRead?.entered.mock.calls.length);
    await act(async () => {
      useTreeStore
        .getState()
        .setNodePreview(scene.id, { placed: '["配置済み"]' });
    });
    await act(async () => beatRead?.release());
    expect(beatReads).toHaveBeenCalledOnce();
    expect(Array.from(grid.rows(), (row) => row.textContent)).toEqual([
      "配置済み",
      "A",
      "B",
    ]);
    expect(preview().unplacedBeatIds).toEqual(["A", "B"]);
    grid.expectClosed();
  });

  it("番号の補完中に同じ表示で未配置の番号が付いたら古い結果を載せない", async () => {
    await useTreeStore.getState().reloadTreeOrThrow(projectId);
    beatRead = latch();
    const grid = card();
    await until(() => beatRead?.entered.mock.calls.length);
    const next = { unplaced: preview().unplaced, unplacedBeatIds: ["C"] };
    await act(async () => {
      useTreeStore.getState().setNodePreview(scene.id, next);
      beatRead?.release();
    });
    expect(beatReads).toHaveBeenCalledOnce();
    expect(preview()).toMatchObject(next);
    grid.expectClosed();
  });

  it("番号の補完中に同じ表示の未配置一覧を再取得したら新しい読込だけを使う", async () => {
    await useTreeStore.getState().reloadTreeOrThrow(projectId);
    const old = latch();
    beatRead = old;
    const grid = card();
    await until(() => old.entered.mock.calls.length);
    beatRead = latch();
    db.run(`UPDATE tree_nodes SET placed_beat_preview = '["配置済み"]'`);
    await act(async () => useTreeStore.getState().reloadTreeOrThrow(projectId));
    await act(async () => old.release());
    expect(preview().unplaced).toBe('["古い一覧"]');
    expect(preview().unplacedBeatIds).toBeUndefined();
    expect(beatRead.entered).toHaveBeenCalledOnce();
    db.run("UPDATE tree_nodes SET unplaced_beats_doc = ?", [
      JSON.stringify([beat("C")]),
    ]);
    await act(async () => beatRead?.release());
    expect(beatReads).toHaveBeenCalledTimes(2);
    expect(preview()).toMatchObject({
      placed: '["配置済み"]',
      unplaced: '["C"]',
      unplacedBeatIds: ["C"],
    });
    grid.expectClosed();
  });

  it.each([
    "失敗",
    "離脱",
    "場面交替",
    "作品往復",
    "project 往復",
    "新しい一覧",
  ])("番号の補完が%sなら古い結果を載せない", async (exit) => {
    await useTreeStore.getState().reloadTreeOrThrow(projectId);
    beatRead = latch();
    const grid = card();
    await act(async () => {});
    expect(beatRead.entered).toHaveBeenCalledOnce();
    if (exit === "失敗")
      db.run("UPDATE tree_nodes SET unplaced_beats_doc = '['");
    if (exit === "離脱") grid.unmount();
    if (exit === "場面交替") grid.rerender(gridCard({ ...scene, id: "other" }));
    if (exit === "作品往復") {
      setCurrentWorkspaceIdentity({ path: "/other.gdx", openRevision: 2 });
      setCurrentWorkspaceIdentity({ path: "/grid.gdx", openRevision: 1 });
    }
    if (exit === "project 往復") {
      useProjectStore.setState({ currentProjectId: "other" });
      useProjectStore.setState({ currentProjectId: projectId });
    }
    if (exit === "新しい一覧") {
      await act(async () => saveUnplacedBeatDraftFromGrid(scene.id, "C", "C"));
      beatWrites.mockClear();
      db.run("UPDATE tree_nodes SET unplaced_beats_doc = '[]'");
    }
    await act(async () => beatRead?.release());
    if (exit === "新しい一覧") {
      expect(preview()).toMatchObject({
        unplaced: '["A","B","C"]',
        unplacedBeatIds: ["A", "B", "C"],
      });
    } else {
      if (exit !== "離脱" && exit !== "場面交替") {
        await userEvent.dblClick(grid.getByText("古い一覧"));
      }
      expect(beatReads).toHaveBeenCalledOnce();
      expect(preview()).not.toHaveProperty("unplacedBeatIds");
    }
    grid.expectClosed();
  });

  describe.each(["中央", "Grid 追加", "Grid 編集"])("%s の保存中", (mode) => {
    it.each([
      ["先頭 60 字が同じ", "x".repeat(60)],
      ["表示が違う", ""],
    ])(
      "中央で並べ替えても保存完了後はカードの番号の今の本文を開く（%s）",
      async (_, prefix) => {
        await open();
        const a = beat("A", prefix + "A");
        const b = beat("B", prefix + "B");
        act(() => {
          const initial = mode === "Grid 編集" ? beat("B", "old") : b;
          store().setBeats(scene.id, mode === "Grid 追加" ? [a] : [a, initial]);
        });
        const grid = card();
        write = latch();
        const saving =
          mode === "中央"
            ? saveScene(scene.id)
            : mode === "Grid 追加"
              ? saveUnplacedBeatDraftFromGrid(scene.id, "B", prefix + "B")
              : editUnplacedBeatFromGrid(
                  scene.id,
                  "B",
                  prefix + "B",
                  beat("B", "old"),
                );
        await until(() => write?.entered.mock.calls.length);
        expect(beatWrites).toHaveBeenLastCalledWith(
          expect.objectContaining({ unplacedBeatsDoc: JSON.stringify([a, b]) }),
        );
        act(() => {
          store().reorder(scene.id, 0, 1);
          store().updateBeat(scene.id, "B", {
            content: beat("B", prefix + "B now").content,
          });
          store().updateBeat(scene.id, "A", { beatType: "summary" });
        });
        await act(async () => {
          write?.release();
          await saving;
        });
        expect(saved()).toEqual([a, b]);
        beatWrites.mockClear();
        const index = preview().unplacedBeatIds!.indexOf("B");
        expect([prefix || "B", prefix || "B now"]).toContain(
          grid.rows()[index].textContent,
        );
        await grid.editB(prefix + "B now");
        expect(saved()).toEqual([
          beat("B", "B edited"),
          { ...a, beatType: "summary" },
        ]);
      },
    );
  });

  it("取消した B の保存中に同じ行で A を開いても、取消も次の保存も元の番号で行う", async () => {
    await open();
    act(() => store().setBeats(scene.id, [beat("A"), beat("B")]));
    const grid = card();
    await userEvent.dblClick(grid.rows()[1]);
    await until(grid.field);
    expect(grid.field()?.value).toBe("B");
    await userEvent.fill(grid.field()!, "cancelled");
    beatRead = latch();
    fireEvent.keyDown(grid.field()!, { key: "Enter" });
    await until(() => beatRead?.entered.mock.calls.length);
    fireEvent.keyDown(grid.field()!, { key: "Escape" });
    act(() => store().reorder(scene.id, 0, 1));
    expect(grid.rows()[1].textContent).toBe("A");
    await userEvent.dblClick(grid.rows()[1]);
    await until(grid.field);
    expect(grid.field()?.value).toBe("A");
    await userEvent.fill(grid.field()!, "A edited");
    await act(async () => beatRead?.release());
    await until(() => beatWrites.mock.calls.length === 2);
    expect(saved()).toEqual([beat("B"), beat("A")]);
    expect(isGridBeatPending(scene.id)).toBe(true);
    expect(grid.field()?.value).toBe("A edited");
    fireEvent.keyDown(grid.field()!, { key: "Enter" });
    await until(() => !grid.field());
    expect(saved()).toEqual([beat("B"), beat("A", "A edited")]);
  });

  it("中央の保存中に削除された B の番号では C を開かない", async () => {
    await open();
    act(() => store().setBeats(scene.id, [beat("A"), beat("B"), beat("C")]));
    const grid = card();
    write = latch();
    const saving = saveScene(scene.id);
    await until(() => write?.entered.mock.calls.length);
    act(() => store().removeBeat(scene.id, "B"));
    await act(async () => {
      write?.release();
      await saving;
    });
    beatWrites.mockClear();
    expect(grid.rows()[1].textContent).toBe("B");
    await act(async () => {
      fireEvent.doubleClick(grid.rows()[1]);
    });
    grid.expectClosed();
  });

  it.each(["Grid", "Linear"])(
    "%s で A を削除して保存中に Linear で C の種類を変えても A は残らない",
    async (writer) => {
      await saveUnplacedBeatDraftFromGrid(scene.id, "C", "C");
      await linearPair();
      const grid = card();
      expect(grid.rows()[0].textContent).toBe("A");
      write = latch();
      let saving: Promise<void> | undefined;
      if (writer === "Grid") {
        await userEvent.dblClick(grid.rows()[0]);
        await until(grid.field);
        expect(grid.field()?.value).toBe("A");
        await userEvent.fill(grid.field()!, "");
        await userEvent.keyboard("{Enter}");
      } else {
        act(() => store().removeBeat(scene.id, "A"));
        saving = saveScene(scene.id);
      }
      await until(() => write?.entered.mock.calls.length);
      act(() => store().updateBeat(scene.id, "C", { beatType: "summary" }));
      await act(async () => {
        write?.release();
        await saving;
      });
      await until(() => !grid.field());
      expect(saved()).toEqual([beat("B"), beat("C")]);
      expect(Array.from(grid.rows(), (row) => row.textContent)).toEqual([
        "B",
        "C",
      ]);
      if (writer === "Grid") {
        beatWrites.mockClear();
        await grid.editB("B");
        expect(saved()).toEqual([
          beat("B", "B edited"),
          { ...beat("C"), beatType: "summary" },
        ]);
      }
    },
  );

  it("保存中に中央が行を編集しても、表示していない別窓の行を後の Grid の書込みで消さない", async () => {
    await saveUnplacedBeatDraftFromGrid(scene.id, "C", "C");
    beatWrites.mockClear();
    // 置き場は [A, B, C] のまま、別窓が DB に行 X を足す（置き場は読まれていない）。
    db.run(
      "UPDATE tree_nodes SET unplaced_beats_doc = ?, version = version + 1 WHERE id = ?",
      [JSON.stringify([beat("A"), beat("B"), beat("C"), beat("X")]), scene.id],
    );
    const grid = card();
    write = latch();
    await userEvent.dblClick(grid.rows()[0]);
    await until(grid.field);
    await userEvent.fill(grid.field()!, "A2");
    await userEvent.keyboard("{Enter}");
    await until(() => write?.entered.mock.calls.length);
    // 保存の途中で中央が A の種類を変える。表示していない X は、置き場にも表示にも無い。
    act(() => store().updateBeat(scene.id, "A", { beatType: "summary" }));
    await act(async () => write?.release());
    await until(() => !grid.field());
    expect(beatWrites).toHaveBeenCalledOnce();
    expect(saved()).toEqual([beat("A", "A2"), beat("B"), beat("C"), beat("X")]);
    beatWrites.mockClear();
    // 基点は進めていない。次の Grid の書込みは、DB と手元が両方変わったと見て拒み、X を消さない。
    await act(async () => {
      await expect(
        saveUnplacedBeatDraftFromGrid(scene.id, "D", "D"),
      ).rejects.toThrow("Grid Beat write is rejected: stale-base");
    });
    expect(beatWrites).not.toHaveBeenCalled();
    expect(saved()).toEqual([beat("A", "A2"), beat("B"), beat("C"), beat("X")]);
  });
});

const oldBeats = JSON.stringify([
  {
    id: "b",
    beatType: "free",
    pov: null,
    collapsed: false,
    content: [{ type: "text", text: "old" }],
  },
]);
const locked =
  "この場面の AI 編集が終わってから、もう一度ビートを編集してください。";

function expectClean() {
  expect(isGridBeatPending(scene.id)).toBe(false);
  expect(
    hasPendingQuiescenceParticipantsForScopes([
      { kind: "tree-node", entityId: scene.id },
    ]),
  ).toBe(false);
  expect(beatWrites).not.toHaveBeenCalled();
  expect(
    db.exec("SELECT version, unplaced_beats_doc FROM tree_nodes WHERE id = ?", [
      scene.id,
    ])[0].values,
  ).toEqual([[0, oldBeats]]);
}

async function rejectAi() {
  const reject = () =>
    fireEvent.click(screen.getByText(i18next.t("inlineAi.reject")));
  if (ai().status === "generating") reject();
  reject();
  await until(() => ai().status === "idle");
}

describe.each(["追加", "編集"])("Grid %s", (mode) => {
  beforeEach(() => {
    db.run("UPDATE tree_nodes SET unplaced_beats_doc = ?", [oldBeats]);
    useTreeStore.getState().setNodePreview(scene.id, {
      unplaced: '["old"]',
      unplacedBeatIds: ["b"],
    });
  });

  function grid() {
    const view = render(
      <GridSceneCard
        scene={scene}
        display={{
          showSynopsis: false,
          showBeats: true,
          showCodex: false,
          showStatusLabel: false,
          showLabelBar: false,
          showForeshadow: false,
          compactCards: false,
        }}
      />,
    );
    const start = () =>
      mode === "追加"
        ? fireEvent.click(view.container.querySelector("ol + div button")!)
        : fireEvent.doubleClick(
            view.container.querySelector("li span:last-child")!,
          );
    const field = () => view.container.querySelector("textarea");
    async function edit() {
      start();
      await until(field);
      expect(field()!.value).toBe(mode === "追加" ? "" : "old");
      return field()!;
    }
    async function refused() {
      vi.mocked(toast.info).mockClear();
      beatReads.mockClear();
      await act(async () => {
        start();
      });
      expect.soft(field()).toBeNull();
      expect.soft(beatReads).not.toHaveBeenCalled();
      expect.soft(toast.info).toHaveBeenCalledWith(locked);
      expect(collectQuiescenceParticipantRecovery()).toEqual([]);
      expectClean();
    }
    return { start, edit, field, refused };
  }

  describe.each(["作品", "作業場"])("%sの切替拒否", (route) => {
    afterEach(() => {
      // 途中で検証が失敗しても、保存を拒む離脱稿を次の試験へ渡さない。
      act(() => discardQuiescenceParticipants());
    });
    it.each([
      "変更なし",
      "通知後",
      "書出中",
      "同値に戻す",
      "変換して戻す",
      "本文の変換",
      "本文を開いたまま",
    ])(
      "保存失敗後、数 tick 後の操作で元の稿だけを破棄する（%s）",
      async (when) => {
        seedGridWorkspace();
        insert(projects, {
          id: "other",
          title: "B",
          createdAt,
          updatedAt: createdAt,
        });
        const load = vi.fn(useProjectStore.getState().loadProject);
        const open = vi.fn(useWorkspaceStore.getState().openWorkspace);
        useWorkspaceStore.setState({
          view: "editor",
          workspaceHydrated: true,
          openWorkspace: open,
        });
        openWorkspace.mockResolvedValue(
          success({ name: "B", isExisting: true }),
        );
        if (when.startsWith("本文")) {
          db.run("UPDATE tree_nodes SET unplaced_beat_preview = ?", [
            '["old"]',
          ]);
          render(<EditorFrame />);
          await until(() => body()?.isEditable && body()?.getText() === "Seed");
        }
        vi.mocked(discardCloseDrafts).mockClear();
        const notices = vi.spyOn(toast, "error");
        const dialog = latch();
        const save = vi
          .mocked(saveTextFile)
          .mockReset()
          .mockImplementation(async () => {
            await dialog.wait;
            return "recovery.json";
          });
        const view = grid();
        const input = await view.edit();
        const type = (value: string) =>
          fireEvent.change(input, { target: { value } });
        type("未保存");
        failWrite = true;
        await act(async () => {
          if (route === "作品")
            await runProjectLoadWithFailureToast(() => load("other"));
          else expect(await open("/B")).toBe("failed");
        });
        expect(beatWrites).toHaveBeenCalledOnce();
        const before = collectQuiescenceParticipantRecovery();
        expect(before).toMatchObject([
          {
            text: "未保存",
            beatId: mode === "編集" ? "b" : expect.any(String),
          },
        ]);
        const action = notices.mock.lastCall?.[1]?.action;
        if (
          !action ||
          typeof action !== "object" ||
          !("onClick" in action) ||
          typeof action.onClick !== "function"
        )
          throw Error("操作なし");
        const click = action.onClick;
        const attempt = route === "作品" ? load : open;
        try {
          for (let i = 0; i < 3; i++)
            await new Promise((resolve) => setTimeout(resolve, 0));
          if (when === "通知後") type("新しい稿");
          Reflect.apply(click, action, []);
          if (when === "書出中") type("新しい稿");
          if (when === "同値に戻す") {
            type("途中");
            type("未保存");
          }
          if (when === "変換して戻す" || when === "本文の変換") {
            const target = when === "本文の変換" ? body()!.view.dom : input;
            fireEvent.compositionStart(target);
            fireEvent.compositionEnd(target);
          }
          expect(attempt).toHaveBeenCalledOnce();
          expect(isGridBeatPending(scene.id)).toBe(true);
        } finally {
          await act(async () => {
            dialog.release();
            await new Promise((resolve) => setTimeout(resolve, 0));
            await attempt.mock.results[1]?.value;
          });
        }
        expect(save).toHaveBeenCalledTimes(when === "通知後" ? 0 : 1);
        if (when !== "通知後")
          expect(JSON.parse(save.mock.calls[0][2]).participants).toEqual(
            before,
          );
        if (when === "変更なし" || when === "本文を開いたまま") {
          expect(discardCloseDrafts).toHaveBeenCalledOnce();
          expect(attempt).toHaveBeenCalledTimes(2);
          expect(view.field()).toBeNull();
          expect(collectQuiescenceParticipantRecovery()).toEqual([]);
          expect(isGridBeatPending(scene.id)).toBe(false);
          if (route === "作品") expect(getLoadedProjectId()).toBe("other");
          else {
            expect(await open.mock.results[1].value).toBe("opened");
            expect(useWorkspaceStore.getState().activeWorkspacePath).toBe("/B");
          }
        } else {
          const text = ["通知後", "書出中"].includes(when)
            ? "新しい稿"
            : "未保存";
          expect(attempt).toHaveBeenCalledOnce();
          expect(discardCloseDrafts).not.toHaveBeenCalled();
          expect(view.field()).toHaveValue(text);
          expect(collectQuiescenceParticipantRecovery()).toMatchObject([
            { text },
          ]);
          expect(isGridBeatPending(scene.id)).toBe(true);
          fireEvent.keyDown(input, { key: "Escape" });
        }
      },
    );
  });

  async function generate() {
    run();
    await until(() => streams.length === 1);
    expect(ai().activeEditor).toBe(body());
    expect(ai().activeDocumentKey).toBe(encodeDocumentKey(key));
  }

  it.each(["generating", "diffShown", "error"])(
    "中央 %s 中は読込もせず、終了後の再操作で開く",
    async (status) => {
      await open();
      const view = grid();
      await generate();
      if (status === "diffShown") await finishLinear();
      if (status === "error") await act(async () => streams[0].onError("test"));
      expect(ai().status).toBe(status);
      await view.refused();
      await rejectAi();
      // 却下の遅延フォーカス（次のフレーム）が、追加欄の mount より先に済むように待つ。
      if (status === "diffShown")
        await new Promise<void>((r) => requestAnimationFrame(() => r()));
      expect(view.field()).toBeNull();
      await view.edit();
      expectClean();
      expect(streams).toHaveLength(1);
    },
  );

  it.each(["入力", "変換開始"])(
    "未変更欄の最初の%sで値・印・dirty を変えない",
    async (event) => {
      await open();
      const view = grid();
      const input = await view.edit();
      const original = input.value;
      await generate();
      expect(input.isConnected).toBe(true);
      if (event === "変換開始") {
        fireEvent.compositionStart(input);
        expect.soft(toast.info).toHaveBeenCalledWith(locked);
        expectClean();
        fireEvent.input(input, {
          target: { value: "未確定" },
          isComposing: true,
        });
        fireEvent.compositionEnd(input);
      } else fireEvent.change(input, { target: { value: "new" } });
      expect.soft(input.value).toBe(original);
      expect.soft(toast.info).toHaveBeenCalledWith(locked);
      expectClean();
      await act(async () => {
        fireEvent.blur(input);
      });
      expect(view.field()).toBeNull();
      expectClean();
    },
  );

  it.each(["所有中", "所有終了後"])(
    "中央の%sに返った古い読込で開かない",
    async (when) => {
      await open();
      const view = grid();
      beatRead = latch();
      view.start();
      await until(() => beatRead?.entered.mock.calls.length);
      expectClean();
      await generate();
      if (when === "所有終了後") await rejectAi();
      await act(async () => beatRead?.release());
      expect.soft(view.field()).toBeNull();
      expect(toast.info).toHaveBeenCalledWith(locked);
      expectClean();
      if (when === "所有中") await rejectAi();
      await view.edit();
    },
  );

  it("所有終了後の新しい入力を遅い読込で消さない", async () => {
    await open();
    const view = grid();
    beatRead = latch();
    view.start();
    await until(() => beatRead?.entered.mock.calls.length);
    await generate();
    await rejectAi();
    const input = await view.edit();
    fireEvent.change(input, { target: { value: "next" } });
    await act(async () => beatRead?.release());
    expect(view.field()?.value).toBe("next");
    expect(isGridBeatPending(scene.id)).toBe(true);
    fireEvent.keyDown(input, { key: "Enter" });
    await until(() => !view.field());
    expect(beatWrites).toHaveBeenCalledOnce();
  });

  it.each(["同じ場面", "別の場面"])("Linear 生成中: %s", async (target) => {
    const { a, b } = await linearPair();
    const owner = target === "同じ場面" ? b : a;
    owner.slash();
    await until(() => streams.length === 1);
    expect(ai().activeEditor).toBe(owner.editor);
    expect(ai().activeDocumentKey).toBeNull();
    expect(ai().status).toBe("generating");
    const view = grid();
    if (target === "同じ場面") {
      await view.refused();
      await rejectAi();
    }
    const input = await view.edit();
    fireEvent.change(input, { target: { value: "new" } });
    expect(isGridBeatPending(scene.id)).toBe(true);
    fireEvent.keyDown(input, { key: "Enter" });
    await until(() => !view.field());
    expect(beatWrites).toHaveBeenCalledOnce();
    expect(
      db.exec("SELECT unplaced_beats_doc FROM tree_nodes WHERE id = ?", [
        scene.id,
      ])[0].values[0][0],
    ).toContain("new");
    if (target === "別の場面") expect(ai().status).toBe("generating");
  });

  it.each(["workspace", "project"])(
    "旧 %s の中央所有は同じ ID の欄を止めない",
    async (scope) => {
      await open();
      await generate();
      const view = grid();
      try {
        if (scope === "workspace")
          setCurrentWorkspaceIdentity({ path: "/grid.gdx", openRevision: 2 });
        else publishCurrentProjectId("other");
        const input = await view.edit();
        fireEvent.change(input, { target: { value: "next" } });
        expect(input.value).toBe("next");
        expect(isGridBeatPending(scene.id)).toBe(true);
        expect(ai().status).toBe("generating");
        fireEvent.keyDown(input, { key: "Escape" });
      } finally {
        setCurrentWorkspaceIdentity({ path: "/grid.gdx", openRevision: 1 });
        publishCurrentProjectId(projectId);
      }
    },
  );
});
