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
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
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
import { isAutoAcceptEnabled } from "@/features/agent-writes/autoAcceptGate";
import { markProseDeferred } from "@/features/agent-writes/proseDeferral";
import { useProseStagingStore } from "@/features/agent-writes/proseStagingStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { runGridBeatMutation } from "@/features/editor/beat/gridBeatMutationQueue";
import { beginBeatStream } from "@/features/editor/beat/insertBeatStream";
import { useUnplacedBeatsStore } from "@/features/editor/beat/unplacedBeatsStore";
import { useCodexHighlightStore } from "@/features/editor/codexHighlightStore";
import {
  documentKeyForEditor,
  encodeDocumentKey,
} from "@/features/editor/document/documentKey";
import {
  discardAllRegisteredEditorDrafts,
  saveDocument,
} from "@/features/editor/editorSaveRegistry";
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
import { _resetRecorderForTests } from "@/features/timelapse/recorder";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import i18next from "@/lib/i18n";
import { useViewportProfile } from "@/runtime/useViewportProfile";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { WorkspaceViewportProvider } from "@/runtime/workspaceViewportContext";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { GridSceneCard } from "./GridSceneCard";
import {
  later,
  registerGridBeatStagingCases,
} from "./__tests__/gridBeatStagingCases";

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
let bodyWrite: ReturnType<typeof latch> | undefined;
let proposalRead:
  | (ReturnType<typeof latch> & { finalOnly?: boolean })
  | undefined;
let failWrite: boolean;
let failBodyWrite: boolean;
let checkRead: (ReturnType<typeof latch> & { fail?: boolean }) | undefined;
let beatRead: ReturnType<typeof latch> | undefined;
const beatReads = vi.fn();
const beatWrites = vi.fn();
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
  if (command === "db_execute") {
    if (
      checkRead &&
      args.sql?.includes("prose_staging") &&
      args.params?.length === 2
    ) {
      checkRead.entered();
      await checkRead.wait;
      if (checkRead.fail) throw new Error("read failed");
    }
    if (
      proposalRead &&
      args.sql?.includes("prose_staging") &&
      args.params?.includes(scene.id)
    ) {
      proposalRead.entered();
      if (
        !proposalRead.finalOnly ||
        proposalRead.entered.mock.calls.length === 2
      )
        await proposalRead.wait;
    }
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
    bodyWrite?.entered();
    await bodyWrite?.wait;
    if (failBodyWrite) return { ok: false, error: "write failed" };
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
    if (db.getRowsModified() !== 1)
      return {
        ok: false,
        error: "scene content conflict or scene not found in project",
      };
    return success({
      placedBeatPreview: null,
      unplacedBeatPreview: null,
      contentVersion: Number(p.baseVersion) + 1,
      contentUpdatedAt: p.updatedAt,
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
  context = write = bodyWrite = proposalRead = checkRead = undefined;
  failWrite = failBodyWrite = false;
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
    bodyWrite?.release();
    proposalRead?.release();
    checkRead?.release();
    staging().clear();
    ai().reset();
    discardAllAutoSaves();
    discardAllRegisteredEditorDrafts();
  });
  cleanup();
  setCurrentWorkspaceIdentity(null);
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
    <div ref={ref} data-profile={profile} className="h-screen w-screen">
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
async function add(target = scene) {
  const grid = render(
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
    />,
  );
  fireEvent.click(grid.getByText(i18next.t("grid.card.addBeatPrompt")));
  await until(() => grid.container.querySelector("textarea"));
  const input = grid.container.querySelector("textarea")!;
  const change = () => fireEvent.change(input, { target: { value: "new" } });
  const cancel = () => fireEvent.keyDown(input, { key: "Escape" });
  return { input, change, cancel, unmount: grid.unmount };
}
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
  "中央の専用提案 %s: Grid 入力中は表示せず、挿入は解消後、置換は再開時だけ表示",
  async (mode) => {
    const center = await open();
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
    expect(starts).not.toHaveBeenCalled();
    expect(body()?.getText()).toBe("Seed");
    await act(async () => {
      cancel();
    });
    if (mode === "replace") {
      expect(starts).not.toHaveBeenCalled();
      expect(body()?.getText()).toBe("Seed");
      center.unmount();
      render(<EditorFrame />);
    }
    await until(() => ai().status === "diffShown");
    expect(ai().activeEditor).toBe(body());
    expect(ai().stagingId).toBe("p");
    expect(ai().mode).toBe(mode);
    expect(body()?.getText()).toBe(mode === "insert" ? "_Seed" : "Se_ed");
    expect(staging().pending).toBeNull();
    expect(toast.info).not.toHaveBeenCalledWith(
      i18next.t("inlineAi.gridBeatPending"),
    );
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

function propose(
  mode: "insert" | "append" | "replace",
  sceneId = scene.id,
  text = "_",
) {
  const proposal = {
    mode,
    sceneId,
    stagingId: `proposal-${sceneId}${text === "_" ? "" : text}`,
    text,
    replaceFrom: 2,
    replaceTo: 3,
  };
  insert(proseStaging, {
    id: proposal.stagingId,
    projectId,
    sceneId,
    baseVersion: 0,
    status: "proposed",
    createdAt,
    proposedContent: JSON.stringify(proposal),
  });
  act(() => staging().enqueue(proposal));
  return proposal;
}

function freshProposal(sceneId = scene.id) {
  db.run("DELETE FROM prose_staging WHERE scene_id = ?", [sceneId]);
  insert(proseStaging, {
    id: `proposal-${sceneId}`,
    projectId,
    sceneId,
    status: "proposed",
    createdAt,
    proposedContent: JSON.stringify({ mode: "insert", text: "fresh" }),
  });
}

function switchWorkspace() {
  db.run("DELETE FROM prose_staging");
  useWorkspaceStore.setState({
    activeWorkspacePath: "/other.gdx",
    workspaceOpenRevision: 2,
  });
  setCurrentWorkspaceIdentity({ path: "/other.gdx", openRevision: 2 });
}

function prepend() {
  act(() => {
    body()!.commands.insertContentAt(1, "z");
  });
}

for (const mode of ["insert", "replace"] as const) {
  it.each(["変換中", "確定中", "失敗", "印が最後", "列が最後", "事前保存中"])(
    `中央の専用提案 ${mode}: %s の先着中は開始せず、置換は開き直すまで出さない`,
    async (order) => {
      const center = await open();
      const { input, change, cancel } = await add();
      if (order === "事前保存中") {
        prepend();
        bodyWrite = latch();
      } else if (order === "変換中") fireEvent.compositionStart(input);
      else change();
      if (order === "確定中" || order === "失敗") {
        write = latch();
        fireEvent.keyDown(input, { key: "Enter" });
        await until(() => write?.entered.mock.calls.length);
        if (order === "失敗") {
          failWrite = true;
          await act(async () => write?.release());
        }
      }
      const pending = propose(mode);
      if (bodyWrite) {
        await until(() => bodyWrite?.entered.mock.calls.length);
        change();
        await act(async () => bodyWrite?.release());
      }
      if (order === "列が最後" || order === "印が最後") {
        const tail = latch();
        const queued = runGridBeatMutation(scene.id, () => tail.wait);
        const finish = () =>
          act(async () => {
            tail.release();
            await queued;
          });
        try {
          if (order === "列が最後") cancel();
          else await finish();
          await act(async () => {});
          expect(starts).not.toHaveBeenCalled();
          expect(body()?.getText()).toBe("Seed");
        } finally {
          if (order === "列が最後") await finish();
          else cancel();
        }
      } else {
        await act(async () => {});
        expect(starts).not.toHaveBeenCalled();
        expect(body()?.getText()).toBe(bodyWrite ? "zSeed" : "Seed");
        expect(input.isConnected).toBe(true);
        if (order === "確定中") await act(async () => write?.release());
        else if (order === "変換中") fireEvent.compositionEnd(input);
        else cancel();
      }
      if (mode === "replace") {
        await act(async () => {});
        expect(starts).not.toHaveBeenCalled();
        expect(body()?.getText()).toBe(bodyWrite ? "zSeed" : "Seed");
        center.unmount();
        render(<EditorFrame />);
      }
      await until(() => ai().status === "diffShown");
      expect(starts).toHaveBeenCalledExactlyOnceWith(encodeDocumentKey(key));
      expect(ai().stagingId).toBe(pending.stagingId);
      expect(body()?.getText()).toContain("_");
      expect(body()?.getText().replace("_", "")).toBe(
        bodyWrite ? "zSeed" : "Seed",
      );
      expect(staging().pending).toBeNull();
      expect(streams).toHaveLength(0);
    },
  );

  it.each(["note", "codex", "scene"] as const)(
    `中央の専用提案 ${mode}: 別 workspace の同じ ID の %s に旧提案を入れない`,
    async (kind) => {
      const center = await open();
      const grid = await add();
      grid.change();
      propose(mode);
      expect(body()?.getText()).toBe("Seed");
      center.unmount();
      grid.cancel();
      await act(async () => {});
      expect(starts).not.toHaveBeenCalled();
      grid.unmount();
      switchWorkspace();
      if (kind === "codex") {
        insert(codexEntries, {
          id: scene.id,
          projectId,
          type: "character",
          name: "Entry",
          content: doc("Other"),
          summary: "",
          aliases: "[]",
          tagsCache: "[]",
          version: 0,
          contextMode: "always",
          createdAt,
          updatedAt: createdAt,
        });
        useTabStore.setState(useTabStore.getInitialState());
        useTabStore.getState().openCodexTab(scene.id, "__base__");
      } else if (kind === "note") {
        db.run("UPDATE tree_nodes SET node_type = 'note', content = ?", [
          doc("Other"),
        ]);
        useTreeStore.setState({ nodes: [{ ...scene, nodeType: "note" }] });
      }
      const view = render(<EditorFrame />);
      const target = () =>
        view.container.querySelector<HTMLElement & { editor: Editor }>(
          `[data-editor-loaded-document-kind="${kind === "codex" ? "codex" : "tree"}"] .ProseMirror`,
        )?.editor;
      await until(() => target()?.isEditable || starts.mock.calls.length);
      await act(async () => {});
      expect(starts).not.toHaveBeenCalled();
      expect(target()?.getText()).toBe(kind === "scene" ? "Seed" : "Other");
      expect(staging().pending).toBeNull();
      expect(streams).toHaveLength(0);
    },
  );

  it(`中央の専用提案 ${mode}: 同じ面で世代交替後は同じ ID の新しい行だけ表示`, async () => {
    await open();
    const grid = await add();
    grid.change();
    propose(mode);
    expect(starts).not.toHaveBeenCalled();
    freshProposal();
    act(() => {
      body()!.commands.setTextSelection(1);
    });
    setCurrentWorkspaceIdentity({ path: "/grid.gdx", openRevision: 2 });
    await act(async () => {
      grid.cancel();
    });
    await until(() => ai().status === "diffShown");
    expect(starts).toHaveBeenCalledOnce();
    expect(body()?.getText()).toBe("freshSeed");
    expect(staging().pending).toBeNull();
  });
}

it.each([
  "先頭入力",
  "事前保存中",
  "保存後に再作成",
  "事前保存失敗",
  "Beat と重複",
  "受理時も Beat 中",
])("中央の置換: %s で動いた本文に旧座標を使わない", async (order) => {
  const center = await open();
  const grid = await add();
  if (order === "事前保存中" || order === "事前保存失敗") {
    prepend();
    bodyWrite = latch();
  } else grid.change();
  if (order === "保存後に再作成") {
    failWrite = true;
    write = latch();
    fireEvent.keyDown(grid.input, { key: "Enter" });
    await until(() => write?.entered.mock.calls.length);
    await act(async () => write?.release());
    await act(async () => saveDocument(key));
  }
  const beat = order === "受理時も Beat 中" ? beginBeatStream(body()!) : null;
  propose("replace");
  if (bodyWrite) {
    await until(() => bodyWrite?.entered.mock.calls.length);
    grid.change();
    failBodyWrite = order === "事前保存失敗";
    if (failBodyWrite) prepend();
    await act(async () => bodyWrite?.release());
    failBodyWrite = false;
  }
  await act(async () => {});
  expect(starts).not.toHaveBeenCalled();
  const end = order === "Beat と重複" ? beginBeatStream(body()!) : beat;
  if (end) grid.cancel();
  if (order !== "事前保存失敗") prepend();
  if (order === "保存後に再作成") {
    await act(async () => saveDocument(key));
    expect(db.exec("SELECT content FROM tree_nodes")[0].values[0][0]).toContain(
      "zSeed",
    );
    expect(starts).not.toHaveBeenCalled();
    const old = body();
    center.unmount();
    render(<EditorFrame />);
    await until(() => body()?.isEditable && body() !== old);
  }
  await act(async () => {
    if (end) end();
    else grid.cancel();
  });
  if (order === "事前保存失敗") await act(async () => saveDocument(key));
  expect(starts).not.toHaveBeenCalled();
  expect(body()?.getText()).toBe(bodyWrite ? "zzSeed" : "zSeed");
  expect(staging().pending).toBeNull();
  expect(streams).toHaveLength(0);
});

function addOtherScene() {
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
  return other;
}

registerGridBeatStagingCases({
  scene,
  addOtherScene,
  switchWorkspace,
  EditorFrame,
  add,
  propose,
  freshProposal,
  starts,
  holdFinalRead: () => (proposalRead = { ...latch(), finalOnly: true }),
});

it("中央の失効再読込: 後から届き別場面の Grid で見送った提案を上書きしない", async () => {
  const other = addOtherScene();
  useTabStore.getState().openInSecondaryGroup(other.id);
  const center = await open();
  const second = () =>
    center.container.querySelector<HTMLElement & { editor: Editor }>(
      `[data-editor-loaded-document-id="${other.id}"] .ProseMirror`,
    )?.editor;
  await until(() => second()?.isEditable);
  const first = await add();
  first.change();
  propose("replace");
  expect(starts).not.toHaveBeenCalled();
  setCurrentWorkspaceIdentity({ path: "/grid.gdx", openRevision: 2 });
  freshProposal();
  proposalRead = latch();
  first.cancel();
  await until(() => proposalRead?.entered.mock.calls.length);
  first.unmount();
  const next = await add(other);
  next.change();
  act(() => {
    second()!.commands.setTextSelection(1);
  });
  const nextProposal = propose("insert", other.id);
  await act(async () => proposalRead?.release());
  expect(ai().stagingId).toBe(`proposal-${scene.id}`);
  expect(starts).toHaveBeenCalledOnce();
  expect(second()?.getText()).toBe("Other");
  await later();
  next.cancel();
  await until(() => ai().status === "diffShown");
  expect(starts).toHaveBeenCalledTimes(2);
  expect(ai().stagingId).toBe(nextProposal.stagingId);
  expect(body()?.getText()).toBe("Seed");
  expect(second()?.getText()).toBe("_Other");
  expect(staging().pending).toBeNull();
  expect(streams).toHaveLength(0);
});

async function enableAutoAccept() {
  useSettingsStore.setState(({ cache }) => ({
    cache: { ...cache, "ai.autoAcceptBodyProposals": "true" },
  }));
  expect(await isAutoAcceptEnabled(projectId)).toBe(true);
}

it.each(["見送り前", "見送り後", "解消直前に閉じる"])(
  "中央の枠: %s、閉じた別場面の自動反映対象の直接追記も失わない",
  async (order) => {
    const other = addOtherScene();
    await enableAutoAccept();
    await open();
    const grid = await add();
    grid.change();
    if (order === "見送り前") propose("append", other.id);
    const x = propose("append");
    if (order === "見送り後") propose("append", other.id);
    if (order === "解消直前に閉じる") {
      act(() => useTabStore.getState().openInSecondaryGroup(other.id));
      const second = () =>
        document.querySelector<HTMLElement & { editor: Editor }>(
          `[data-editor-loaded-document-id="${other.id}"] .ProseMirror`,
        )?.editor;
      await until(() => second()?.isEditable);
      const end = beginBeatStream(second()!);
      propose("append", other.id);
      act(() => useTabStore.getState().closeSecondaryTab(other.id));
      await until(() => !second());
      end();
    }
    expect(starts).not.toHaveBeenCalled();
    expect(body()?.getText()).toBe("Seed");
    grid.cancel();
    await until(() => ai().stagingId === x.stagingId);
    expect(body()?.getText()).toContain("_");
    await later();
    expect(starts).toHaveBeenCalledOnce();
    await enableAutoAccept();
    act(() => useTabStore.getState().openInSecondaryGroup(other.id));
    await until(() => ai().stagingId === `proposal-${other.id}`);
    expect(ai().activeEditor?.getText()).toContain("Other");
    expect(ai().activeEditor?.getText()).toContain("_");
    await later();
    expect(starts).toHaveBeenCalledTimes(2);
    expect(ai().status).toBe("idle");
  },
);

it("中央の phone 投影: desktop と違う場面を選び、解消後に元の追記を出す", async () => {
  const other = addOtherScene();
  await enableAutoAccept();
  await open();
  const grid = await add();
  grid.change();
  const x = propose("append");
  await page.viewport(390, 844);
  await until(() => document.querySelector('[data-profile="phone"]'));
  freshProposal(other.id);
  act(() => useTreeStore.getState().setActiveScene(other.id));
  await until(() => ai().stagingId === `proposal-${other.id}`);
  expect(body()?.getText()).toContain("fresh");
  expect(useTabStore.getState().activeTabId).toBe(scene.id);
  await later();
  await act(async () => {
    grid.cancel();
  });
  expect(starts).toHaveBeenCalledOnce();
  expect(body()?.getText()).toBe("Other");
  act(() => useTreeStore.getState().setActiveScene(scene.id));
  await until(() => ai().stagingId === x.stagingId);
  expect(starts).toHaveBeenCalledTimes(2);
  expect(body()?.getText()).toContain("_");
});

it.each([
  "あとで",
  "確定済み",
  "削除",
  "同一場面の後着",
  "同一 ID の再読込",
  "読込失敗",
])("中央の復帰照合: %s", async (order) => {
  await open();
  const grid = await add();
  grid.change();
  const x = propose("insert");
  if (order === "あとで") await markProseDeferred(x.stagingId);
  if (order === "確定済み")
    db.run("UPDATE prose_staging SET status = 'accepted'");
  if (order === "削除") act(() => useTreeStore.setState({ nodes: [] }));
  if (order === "同一場面の後着") propose("insert", scene.id, "new");
  if (order === "読込失敗" || order === "同一 ID の再読込") {
    checkRead = { ...latch(), fail: order === "読込失敗" };
    if (checkRead.fail) checkRead.release();
  }
  expect(starts).not.toHaveBeenCalled();
  await act(async () => {
    grid.cancel();
  });
  if (checkRead) {
    expect(checkRead.entered).toHaveBeenCalledOnce();
    if (checkRead.fail) {
      expect(starts).not.toHaveBeenCalled();
      prepend();
      prepend();
      expect(checkRead.entered).toHaveBeenCalledOnce();
      checkRead.fail = false;
      await act(async () => runGridBeatMutation(scene.id, async () => {}));
    } else {
      await act(async () => staging().requestResurface(scene.id));
      expect(ai().stagingId).toBe(x.stagingId);
      await later();
      await act(async () => checkRead?.release());
    }
  }
  if (order === "同一場面の後着" || checkRead) {
    expect(starts).toHaveBeenCalledOnce();
    if (order === "同一場面の後着") expect(body()?.getText()).toContain("new");
    if (ai().status !== "idle") await later();
    expect(starts).toHaveBeenCalledOnce();
  } else {
    expect(starts).not.toHaveBeenCalled();
    if (order !== "削除") expect(body()?.getText()).toBe("Seed");
  }
});

it.each(["再入力", "別場面が表示中", "離脱", "作品交替"])(
  "中央の復帰照合を保留 → %s → 旧応答は表示しない",
  async (order) => {
    await enableAutoAccept();
    const other = addOtherScene();
    useTabStore.getState().openInSecondaryGroup(other.id);
    const center = await open();
    const grid = await add();
    grid.change();
    const x = propose("append");
    checkRead = latch();
    grid.cancel();
    await until(() => checkRead?.entered.mock.calls.length);
    grid.unmount();
    const again = order === "再入力" ? await add() : null;
    again?.change();
    if (order === "離脱") center.unmount();
    if (order === "作品交替") switchWorkspace();
    const y = order === "別場面が表示中" ? propose("insert", other.id) : null;
    await act(async () => checkRead?.release());
    expect(starts).toHaveBeenCalledTimes(y ? 1 : 0);
    expect(ai().stagingId).toBe(y?.stagingId ?? null);
    if (order === "作品交替") return;
    if (order === "離脱") render(<EditorFrame />);
    if (y) await later();
    again?.cancel();
    await until(() => ai().stagingId === x.stagingId);
    expect(starts).toHaveBeenCalledTimes(y ? 2 : 1);
  },
);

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
