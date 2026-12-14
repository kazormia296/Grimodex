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
import { isQuiescenceLeaseActive } from "@/application/lifecycle/quiescenceLease";
import {
  collectQuiescenceParticipantRecovery,
  hasPendingQuiescenceParticipantsForScopes,
} from "@/application/lifecycle/quiescenceParticipants";
import { isGridBeatPending } from "@/features/editor/beat/gridBeatMutationQueue";
import {
  abComparisonRuns,
  aiUsage,
  codexEntries,
  projects,
  projectSettings,
  proseStaging,
  treeNodes,
} from "@/db/schema";
import { useProseStagingStore } from "@/features/agent-writes/proseStagingStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useUnplacedBeatsStore } from "@/features/editor/beat/unplacedBeatsStore";
import { useCodexHighlightStore } from "@/features/editor/codexHighlightStore";
import {
  documentKeyForEditor,
  encodeDocumentKey,
} from "@/features/editor/document/documentKey";
import { discardAllRegisteredEditorDrafts } from "@/features/editor/editorSaveRegistry";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { LinearSceneBlock } from "@/features/editor/LinearSceneBlock";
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

const streams: InlineAiStreamCallbacks[] = [];
vi.mock("@/features/editor/inlineAi/inlineAiStreamLoader", () => ({
  sendInlineAiStream: async (
    messages: object[],
    context: { pathId: string },
    callbacks: InlineAiStreamCallbacks,
  ) => {
    assertInlineAiPromptCanSend(messages, context.pathId === "ab_inline");
    streams.push(callbacks);
    return () => {};
  },
}));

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
const beatReads = vi.fn();
const beatWrites = vi.fn();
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
    };
  } = {},
) {
  if (command === "open_workspace") return openWorkspace();
  if (command === "db_execute") {
    if (
      args.sql?.includes('"unplaced_beats_doc"') &&
      args.params?.includes(scene.id)
    ) {
      beatReads();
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
  const p = args.payload;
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
      unplacedBeatPreview: null,
      foreshadowRows: [],
      dbTransactionCount: 1,
    });
  }
  if (command === "tree_node_patch" && p?.patch?.unplacedBeatsDoc) {
    beatWrites();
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
    write?.release();
    staging().clear();
    ai().reset();
    discardAllAutoSaves();
    discardAllRegisteredEditorDrafts();
  });
  cleanup();
  await act(async () => {});
  useCodexHighlightStore.getState().setMatchedEntryIds([]);
  useUnplacedBeatsStore.getState().resetForProject();
  useSettingsStore.getState().discardPending();
  useSettingsStore.setState(useSettingsStore.getInitialState());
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
function BeatCard() {
  return (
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
    />
  );
}
async function add() {
  const grid = render(<BeatCard />);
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

async function linearPair() {
  seedGridWorkspace();
  const { useLinearEditorStore } =
    await import("@/features/editor/linearEditorStore");
  const other = makeNodeData({ id: "scene-2", projectId });
  insert(treeNodes, {
    id: other.id,
    projectId,
    nodeType: "scene",
    title: other.title,
    version: 0,
    content: doc("Other"),
    unplacedBeatsDoc: "[]",
    sortOrder: 1,
    charCount: 5,
    createdAt,
    updatedAt: createdAt,
  });
  useTreeStore.setState({ nodes: [scene, other] });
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

it.each(["insert", "replace"])(
  "中央の専用提案 %s: Grid 入力中でも tryShow で一度だけ表示",
  async (mode) => {
    await open();
    const { input, change, cancel } = await add();
    change();
    act(() => {
      body()!.commands.setTextSelection(1);
    });
    insert(proseStaging, {
      id: "p",
      projectId,
      sceneId: scene.id,
      status: "proposed",
      createdAt,
      proposedContent: JSON.stringify({
        mode,
        text: "_",
        replaceFrom: 2,
        replaceTo: 3,
      }),
    });
    await act(async () => staging().requestResurface(scene.id));
    expect(input.value).toBe("new");
    expect(ai().status).toBe("diffShown");
    expect(ai().activeEditor).toBe(body());
    expect(ai().stagingId).toBe("p");
    expect(ai().mode).toBe(mode);
    expect(body()?.getText()).toBe(mode === "insert" ? "_Seed" : "Se_ed");
    expect(staging().pending).toBeNull();
    expect(toast.info).not.toHaveBeenCalledWith(
      i18next.t("inlineAi.gridBeatPending"),
    );
    cancel();
    expect(starts).toHaveBeenCalledExactlyOnceWith(encodeDocumentKey(key));
    expect(streams).toHaveLength(0);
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

describe.each(["追加", "編集"])("AI 先着 → Grid %s", (mode) => {
  beforeEach(() => {
    db.run("UPDATE tree_nodes SET unplaced_beats_doc = ?", [oldBeats]);
    useTreeStore.getState().setNodePreview(scene.id, { unplaced: '["old"]' });
    beatWrites.mockClear();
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
