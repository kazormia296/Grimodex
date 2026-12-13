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
  noteExplicitWorkspaceHydration,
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
    ].includes(command)
  )
    return success([]);
  if (command === "list_annotations_for_scene")
    return success({ annotations: [] });
  if (command === "get_global_settings")
    return success({ recentWorkspaces: [] });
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
  useWorkspaceStore.setState({
    activeWorkspacePath: "/grid.gdx",
    workspaceOpenRevision: 1,
  });
  useProjectStore.setState({ currentProjectId: projectId });
  useTreeStore.setState({
    ...useTreeStore.getInitialState(),
    projectId,
    nodes: [scene],
  });
  useSceneContentStore.getState().resetForProject();
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity({ path: "/grid.gdx", openRevision: 1 });
  useEditorSessionStore.getState().resetForProject();
  useTabStore.setState(useTabStore.getInitialState());
  useLayoutStore.setState(useLayoutStore.getInitialState());
  useExternalWriteStore.getState().clear();
  seedWritableProject();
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
async function open() {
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

const ready = {
  schemaVersion: 1,
  revision: 1,
  status: "ready",
  activation: "ready",
  bindingToken: "old",
} as const;
const transition = {
  ...ready,
  revision: 2,
  status: "transition",
  activation: "none",
  bindingToken: "switch",
} as const;
const notifications = {
  Transition: { ...transition, revision: 3, bindingToken: "next-switch" },
  "Ready（同じ束縛）": { ...ready, revision: 3 },
  "Ready（別の束縛）": { ...ready, revision: 3, bindingToken: "new" },
  "Ready（前回の Open 証明）": { ...ready, revision: 3, bindingToken: "late" },
  RecoveryRequired: {
    ...ready,
    revision: 3,
    status: "recovery-required",
    activation: "requires-open",
    bindingToken: "recovery",
  },
  Closed: { ...transition, revision: 3, status: "closed", bindingToken: null },
} satisfies Record<string, WorkspaceLifecycleProjection>;
interface RefusalOrder {
  scenario: string;
  events?: WorkspaceLifecycleProjection[];
  start?: "showLauncher 未着";
}
const orders: RefusalOrder[] = [
  {
    start: "showLauncher 未着",
    scenario: "Ready（前回の Open 証明）",
    events: [notifications["Ready（前回の Open 証明）"]],
  },
  {
    scenario: "Transition→Ready（同じ束縛）→Transition",
    events: [
      transition,
      notifications["Ready（同じ束縛）"],
      { ...notifications.Transition, revision: 4 },
    ],
  },
  ...["交替なし", "読込世代だけ", "A→B→A", "受信時だけ別作品"].map(
    (scenario) => ({ scenario }),
  ),
  ...Object.entries(notifications).flatMap(([name, event]) => [
    { scenario: name, events: [event] },
    { scenario: `Transition→${name}`, events: [transition, event] },
  ]),
  { scenario: "Ready 再送", events: [ready] },
  { scenario: "Transition 再送", events: [transition, transition] },
  { scenario: "前回の Open の Transition だけ", events: [transition] },
];

it.each<RefusalOrder & { token: string }>([
  ...["一致", "照合値なし", "不一致"].flatMap((token) =>
    orders.map((order) => ({ token, ...order })),
  ),
  { token: "照合値なし", scenario: "中央の書きかけ" },
  { token: "照合値なし", scenario: "Grid の書きかけ" },
])(
  "保存未決・$token × $scenario ($start): 完全復帰した時だけ Grid 追加と中央の打鍵を保存する",
  async ({ token, scenario, events, start }) => {
    const { getState, setState } = useWorkspaceStore;
    const project = (event: WorkspaceLifecycleProjection) =>
      applyWorkspaceLifecycleProjectionForTest(getState, setState, event);
    const proof = {
      workspaceId: "grid",
      workspaceName: "Grid",
      workspacePath: "/grid.gdx",
      openRevision: 1,
      lifecycleRevision: 1,
      lifecycleBindingToken: "old",
    };
    resetWorkspaceLifecycleProjectionForTest();
    noteExplicitWorkspaceHydration(proof);
    project(ready);
    if (scenario.includes("前回の Open"))
      noteExplicitWorkspaceHydration({
        ...proof,
        lifecycleRevision: 3,
        lifecycleBindingToken: "late",
      });
    setRecorderEnabled(true);
    expect(await initRecorderForProject(projectId, "/grid.gdx")).toBe(true);
    const code = "WORKSPACE_SAVE_UNSETTLED_PRE_NATIVE";
    const unchanged = scenario === "交替なし" || scenario === "Ready 再送";
    const restored = unchanged && token === "一致";
    const reactivated =
      scenario === "Transition→Ready（同じ束縛）" ||
      scenario.endsWith("Ready（前回の Open 証明）");
    const recovery = events?.at(-1)?.status === "recovery-required";
    const reply = latch();
    const changed = ["読込世代だけ", "A→B→A", "受信時だけ別作品"].includes(
      scenario,
    );
    const notice = vi.spyOn(toast, "error");
    if (scenario === "受信時だけ別作品") {
      onRefusal.mockImplementationOnce(() => {
        publishCurrentProjectId("other");
        queueMicrotask(() => publishCurrentProjectId(projectId));
      });
    }
    openWorkspace.mockImplementationOnce(async () => {
      if (events) {
        reply.entered();
        await reply.wait;
      }
      if (changed) setState({ error: "new" });
      if (scenario === "読込世代だけ") invalidateWorkspaceProjectLoads();
      if (scenario === "A→B→A") {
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
          details:
            token === "照合値なし"
              ? undefined
              : { bindingToken: token === "一致" ? (start ? "late" : "old") : "other" },
        },
      };
    });
    const bridge = vi.spyOn(window.grimodex!, "invoke");
    render(<WorkspaceViewHost />);
    await until(() => body()?.isEditable && body()?.getText() === "Seed");
    let dom = body()!.view.dom;
    let button = screen.getByText(i18next.t("grid.card.addBeatPrompt"));
    if (start) {
      await act(async () => getState().showLauncher());
      expect(getState().view).toBe("launcher");
      expect(button.isConnected).toBe(false);
    }
    const published = vi.fn();
    const stop = subscribeCurrentWorkspaceIdentity(published);
    let beforeReply = 0;
    try {
      if (scenario === "中央の書きかけ") {
        dom.focus();
        await userEvent.keyboard("before");
      }
      if (scenario === "Grid の書きかけ") {
        fireEvent.click(button);
        await until(() => document.querySelector("textarea"));
        await userEvent.keyboard("before");
      }
      if (events) {
        const opening = getState().openWorkspace("/next");
        try {
          await until(() => reply.entered.mock.calls.length);
          for (const event of events) {
            if (event.revision === 4) {
              expect(getCurrentWorkspaceIdentity()).toEqual({
                path: "/grid.gdx",
                openRevision: 1,
              });
              beforeReply = published.mock.calls.length;
            }
            expect(isQuiescenceLeaseActive("workspace-open")).toBe(true);
            await act(async () => project(event));
            expect(getState()).toMatchObject({
              workspaceLifecycleRevision: event.revision,
              workspaceLifecycleStatus: event.status,
              workspaceLifecycleActivation: event.activation,
              workspaceLifecycleBindingToken: event.bindingToken,
            });
          }
          if (reactivated) {
            // Ready 自身が切替印を下ろす。ここではまだ当回の lease がある。
            expect(isQuiescenceLeaseActive("workspace-open")).toBe(true);
            expect(getState()).toMatchObject({
              view: "editor",
              workspaceHydrated: true,
              workspaceSwitchInProgress: false,
            });
            if (start) {
              await until(() => body());
              dom = body()!.view.dom;
              button = screen.getByText(i18next.t("grid.card.addBeatPrompt"));
            }
            beforeReply = published.mock.calls.length;
          }
        } finally {
          await act(async () => {
            reply.release();
            expect(await opening).toBe("failed");
          });
        }
      } else {
        await act(async () => {
          expect(await getState().openWorkspace("/next")).toBe("failed");
        });
      }
      expect(isQuiescenceLeaseActive()).toBe(false);
      const notify = unchanged || (!events && !changed);
      const message = i18next.t("workspace.switchBlockedBySave");
      expect
        .soft(getState().error)
        .toBe(changed ? "new" : notify || start ? message : null);
      if (reactivated) {
        // lease 中の再読込エラーは専用拒否の案内とは別。
        expect.soft(notice).not.toHaveBeenCalledWith(message);
      } else expect.soft(notice).toHaveBeenCalledTimes(notify ? 1 : 0);
      expect(getState().workspaceSwitchInProgress).toBe(
        events?.at(-1)?.status === "transition",
      );
      expect(getLoadedProjectId()).toBe(projectId);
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
      expect.soft(getState()).toMatchObject({
        view: restored ? "editor" : recovery ? "recovery" : "launcher",
        workspaceHydrated: restored,
        activeWorkspacePath: restored ? "/grid.gdx" : null,
        activeWorkspaceId: restored ? "grid" : null,
        workspaceOpenRevision: 1,
        recoveryShell: recovery ? { workspacePath: "/grid.gdx" } : null,
      });
      expect.soft(resumed).toBe(restored);
      expect(getCurrentWorkspaceIdentity()).toEqual(
        restored ? { path: "/grid.gdx", openRevision: 1 } : null,
      );
      if (!restored)
        expect(
          published.mock.calls
            .slice(beforeReply)
            .every(([value]) => value === null),
        ).toBe(true);
    } finally {
      stop();
      cleanup();
      resetWorkspaceLifecycleProjectionForTest();
      setState(useWorkspaceStore.getInitialState());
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
