// H2 / U0: 観察点の値は仕様にしない。到達した画面と操作の前提だけを検査する。
import { page, userEvent } from "vitest/browser";
import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Editor, JSONContent } from "@tiptap/core";
import { getTableColumns, getTableName } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import initSqlJs, { type Database, type SqlValue } from "sql.js";
import sqliteWasm from "sql.js/dist/sql-wasm.wasm?url";
import "@/application/composition/runtimeStoreComposition";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  acquireQuiescenceLease,
  _resetQuiescenceLeasesForTests,
} from "@/application/lifecycle/quiescenceLease";
import { _resetQuiescenceParticipantsForTests } from "@/application/lifecycle/quiescenceParticipants";
import {
  flushStrictQuiescence,
  StrictQuiescenceError,
} from "@/application/lifecycle/quiescenceCoordinator";
import {
  abComparisonRuns,
  aiUsage,
  changeEvents,
  codexEntries,
  codexTypes,
  codexEntryPhases,
  codexPhaseDetailOverrides,
  projects,
  projectSettings,
  treeNodes,
} from "@/db/schema";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import {
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import { _resetDocumentSaveCoordinatorForTests } from "@/features/editor/document/documentSaveCoordinator";
import {
  clearRetainedEditorRecoveryDraftsForScopeChange,
  collectEditorRecoveryDrafts,
  discardAllRegisteredEditorDrafts,
  draftScope,
  hasRetainedRecoveryDraftForDocument,
  retainedDraftFor,
} from "@/features/editor/editorSaveRegistry";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { getInlineAiCommands } from "@/features/editor/inlineAi/inlineAiCommands";
import { assertInlineAiPromptCanSend } from "@/features/editor/inlineAi/inlineAiPhaseBody";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import type { InlineAiStreamCallbacks } from "@/features/editor/inlineAi/inlineAiStreaming";
import { guardInlineAiBeforeLeave } from "@/features/editor/inlineAi/pendingGuard";
import { useInlineAiDiff } from "@/features/editor/inlineAi/useInlineAiDiff";
import { useSceneContentStore } from "@/features/editor/sceneContentStore";
import { useTabStore } from "@/features/editor/tabStore";
import { CenterContent } from "@/features/layout/CenterContent";
import { useLayoutStore } from "@/features/layout/layoutStore";
import { useLicenseStore } from "@/features/license/store";
import { useProjectStore } from "@/features/project/projectStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { _resetRecorderForTests } from "@/features/timelapse/recorder";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import {
  discardAllAutoSaves,
  hasPendingOrFailedAutoSaveForDocument,
  hasRetiringSave,
} from "@/hooks/useAutoSave";
import {
  cancelEditorAnalysisTask,
  scheduleEditorAnalysisTask,
} from "@/lib/editorAnalysisScheduler";
import i18next from "@/lib/i18n";
import { useViewportProfile } from "@/runtime/useViewportProfile";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { WorkspaceViewportProvider } from "@/runtime/workspaceViewportContext";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { CodexManagementPanel } from "./CodexManagementPanel";
import { useCodexStore } from "./codexStore";
import { usePhaseStore } from "./phaseStore";
import {
  applyRemoteLockEvent,
  __resetCodexEditLockForTest,
} from "./multiwindow/codexEditLockStore";

vi.mock(
  "@tanstack/react-virtual",
  async (importOriginal) => await importOriginal(),
);
// 実時間。予約・取消の呼出だけを記録し、scheduler はそのまま動かす。
vi.mock("@/lib/editorAnalysisScheduler", { spy: true });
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

// retainedEditorDraft.browser.test.tsx のメモリ内 SQLite。保存は版が一致した時だけ反映する。
const sqlite = await initSqlJs({ locateFile: () => sqliteWasm });
const projectId = "observe-project";
const workspacePath = "/observe.gdx";
const entryId = "entry-1";
const other = "entry-2";
const sceneId = "scene-1";
const phaseId = "phase-1";
const scene = makeNodeData({ id: sceneId, projectId, title: "Scene A" });
const sceneB = makeNodeData({
  id: "scene-2",
  projectId,
  title: "Scene B",
  sortOrder: "a1",
});
const base = { kind: "codex", id: entryId, phaseId: null } as const;
const phase = { ...base, phaseId } as const;
const tree = { kind: "tree", id: sceneId, storage: "database" } as const;
const original = "Seed";
const X = "X321";
const delta = "Y654";
const createdAt = "2026-01-01T00:00:00.000Z";
const doc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
const textOf = (node: JSONContent): string =>
  node.text ?? node.content?.map(textOf).join("") ?? "";
const success = (value: unknown = null) => ({ ok: true, value });
let db: Database;
let key: DocumentKey;
const writes: { id: string; text: string; saved: boolean }[] = [];

function insert(table: SQLiteTable, values: Record<string, SqlValue>) {
  const columns = getTableColumns(table);
  const keys = Object.keys(values);
  db.run(
    `INSERT INTO ${getTableName(table)} (${keys.map((k) => columns[k].name).join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
    Object.values(values),
  );
}

function row(id: string) {
  const table =
    id === sceneId || id === sceneB.id
      ? "tree_nodes"
      : id === phaseId
        ? "codex_entry_phases"
        : "codex_entries";
  const column = id === phaseId ? "content_override" : "content";
  const [content, version] = db.exec(
    `SELECT ${column}, version FROM ${table} WHERE id = ?`,
    [id],
  )[0].values[0];
  return { text: textOf(JSON.parse(String(content))), version };
}

async function invoke(
  command: string,
  args: {
    sql?: string;
    method?: string;
    params?: SqlValue[];
    payload?: Record<string, SqlValue>;
  } = {},
) {
  if (command === "db_execute") {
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
  const isScene = command === "save_scene_body_bundle";
  const isPhase = command === "codex_mutate" && p?.operation === "phase.update";
  if (p && (isScene || isPhase || command === "codex_update")) {
    const id = String(isScene ? p.sceneId : isPhase ? p.phaseId : p.entryId);
    const content = isScene
      ? p.contentJson
      : isPhase
        ? p.contentOverride
        : p.content;
    if (isScene) {
      db.run(
        "UPDATE tree_nodes SET content = ?, updated_at = ?, unplaced_beats_doc = ?, version = version + 1 WHERE id = ? AND project_id = ? AND version = ?",
        [
          content,
          p.updatedAt,
          p.unplacedBeatsDoc,
          id,
          p.projectId,
          p.baseVersion,
        ],
      );
    } else if (isPhase) {
      db.run(
        "UPDATE codex_entry_phases SET content_override = ?, version = version + 1 WHERE id = ? AND version = ? AND entry_id IN (SELECT id FROM codex_entries WHERE project_id = ?)",
        [content, id, p.baseVersion, p.projectId],
      );
    } else {
      db.run(
        "UPDATE codex_entries SET content = coalesce(?, content), name = coalesce(?, name), version = version + 1 WHERE id = ? AND project_id = ? AND version = ?",
        [content ?? null, p.name ?? null, id, p.projectId, p.baseVersion],
      );
    }
    const saved = db.getRowsModified() === 1;
    const { version, text } = row(id);
    writes.push({ id, text, saved });
    if (!saved)
      return {
        ok: false,
        error: isScene
          ? "scene content conflict or scene not found in project"
          : "Codex entry version conflict",
      };
    if (isPhase) return success({ version });
    return isScene
      ? success({
          placedBeatPreview: null,
          unplacedBeatPreview: null,
          contentVersion: version,
          contentUpdatedAt: p.updatedAt,
          foreshadowRows: [],
          dbTransactionCount: 1,
        })
      : success({
          entityId: id,
          version,
          changeEventUid: p.eventUid,
          maintenanceTransactionId: "transaction",
          undoJournalId: "journal",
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
    return success({ authorityInstanceId: "observe" });
  if (command === "timelapse_append_batch") return success({ tailSequence: 1 });
  return success();
}

function insertScene(node: typeof scene, text: string) {
  insert(treeNodes, {
    id: node.id,
    projectId,
    nodeType: node.nodeType,
    title: node.title,
    version: 0,
    content: doc(text),
    unplacedBeatsDoc: "[]",
    sortOrder: node.sortOrder,
    charCount: text.length,
    createdAt,
    updatedAt: createdAt,
  });
}

beforeEach(async () => {
  await i18next.changeLanguage("ja");
  key = base;
  streams.length = writes.length = 0;
  vi.clearAllMocks();
  db = new sqlite.Database();
  for (const table of [
    abComparisonRuns,
    aiUsage,
    changeEvents,
    codexEntries,
    codexTypes,
    codexEntryPhases,
    codexPhaseDetailOverrides,
    projects,
    projectSettings,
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
  db.exec("CREATE TABLE codex_entry_tags(entry_id, tag_id)");
  insert(projects, {
    id: projectId,
    title: "Test",
    createdAt,
    updatedAt: createdAt,
  });
  insert(codexTypes, {
    id: "character",
    slug: "character",
    label: "character",
    color: "#444444",
    sortOrder: 0,
    projectId,
    createdAt,
  });
  for (const id of [entryId, other]) {
    insert(codexEntries, {
      id,
      projectId,
      type: "character",
      name: id,
      content: doc(id === entryId ? original : "Other"),
      summary: "",
      aliases: "[]",
      version: 0,
      contextMode: "always",
      tagsCache: "[]",
      createdAt,
      updatedAt: createdAt,
    });
  }
  insertScene(scene, original);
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
    ...useWorkspaceStore.getInitialState(),
    activeWorkspacePath: workspacePath,
    workspaceOpenRevision: 1,
  });
  useProjectStore.setState({
    ...useProjectStore.getInitialState(),
    currentProjectId: projectId,
  });
  useTreeStore.setState({
    ...useTreeStore.getInitialState(),
    projectId,
    nodes: [scene],
  });
  useSceneContentStore.getState().resetForProject();
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity({ path: workspacePath, openRevision: 1 });
  useEditorSessionStore.getState().resetForProject();
  usePhaseStore.getState().resetForProject();
  useGlobalHistoryStore.getState().clear();
  useTabStore.setState(useTabStore.getInitialState());
  useLayoutStore.setState(useLayoutStore.getInitialState());
  useExternalWriteStore.getState().clear();
  useCodexStore.setState(useCodexStore.getInitialState());
  seedWritableProject();
  await page.viewport(1400, 800);
});

afterEach(() => {
  act(() => {
    discardAllAutoSaves();
    discardAllRegisteredEditorDrafts();
    useInlineAiStore.getState().reset();
  });
  cleanup();
  useSettingsStore.getState().discardPending();
  useSettingsStore.setState(useSettingsStore.getInitialState());
  useLicenseStore.setState(useLicenseStore.getInitialState());
  __resetCodexEditLockForTest();
  _resetQuiescenceParticipantsForTests();
  _resetRecorderForTests();
  _resetQuiescenceLeasesForTests();
  _resetDocumentSaveCoordinatorForTests();
  db.close();
  Reflect.deleteProperty(window, "grimodex");
});

const pane = () =>
  document.querySelector<HTMLElement>(
    `[data-editor-target-document-kind="${key.kind}"]`,
  );
const editor = () =>
  pane()?.querySelector<HTMLElement & { editor?: Editor }>(".ProseMirror")
    ?.editor;
const ai = useInlineAiStore.getState;
const command = (id: string) =>
  getInlineAiCommands().find((cmd) => cmd.id === id)!;
const select = async (id: string) =>
  userEvent.click(await screen.findByTestId(`codex-entry-${id}`));
const openSaved = () =>
  screen.queryByRole("button", { name: "保存済みの本文を開く" });
const until = async (condition: () => unknown, description: string) => {
  await waitFor(
    () => {
      if (!condition()) throw new Error(`Expected: ${description}`);
    },
    { timeout: 3500 },
  );
};
const frames = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );

async function openCodex(withPhase = false, readOnly = false) {
  if (withPhase) {
    insert(codexEntryPhases, {
      id: phaseId,
      entryId,
      anchorNodeId: sceneId,
      label: "Phase P",
      contentOverride: doc("PhaseSeed"),
      version: 0,
      createdAt,
      updatedAt: createdAt,
    });
    usePhaseStore.getState().recomputeSceneOrder([scene]);
  }
  render(<CodexManagementPanel />);
  await select(entryId);
  await until(
    () =>
      editor()?.getText() === original && editor()?.isEditable === !readOnly,
    "広い Codex 本体",
  );
  if (withPhase) {
    await userEvent.click(
      await screen.findByRole("button", { name: /^Phase:/ }),
    );
    await userEvent.click(
      await screen.findByRole("button", { name: /^Phase P/ }),
    );
    key = phase;
    await until(
      () => editor()?.isEditable && editor()?.getText() === "PhaseSeed",
      "Phase の本文",
    );
  }
  expect(pane()?.dataset.editorLoadedDocumentKey).toBe(encodeDocumentKey(key));
}

async function typeX() {
  const ed = editor()!;
  await userEvent.click(ed.view.dom);
  await userEvent.keyboard(`{End}${X}`);
  await until(() => ed.getText().endsWith(X), "作者の入力");
}

async function rewrite() {
  await userEvent.keyboard("{Shift>}{Home}{/Shift}");
  await userEvent.click(await screen.findByTestId("bubble-ai"));
  await userEvent.click(await screen.findByTestId("bubble-ai-rewrite"));
}

function snapshot() {
  const { status, activeCommandId } = ai();
  const encoded = encodeDocumentKey(key);
  const drafts = collectEditorRecoveryDrafts().filter(
    (d) => d.documentKey === encoded,
  );
  const candidate = retainedDraftFor(key, draftScope(projectId));
  const retained = hasRetainedRecoveryDraftForDocument(key);
  const work = hasPendingOrFailedAutoSaveForDocument(key);
  const schedules = vi
    .mocked(scheduleEditorAnalysisTask)
    .mock.calls.flatMap(([task]) => (task.kind === "save" ? [task] : []));
  const cancels = vi
    .mocked(cancelEditorAnalysisTask)
    .mock.calls.filter(([id]) => id.startsWith("autosave:"));
  return {
    ai: status,
    command: activeCommandId,
    sends: streams.length,
    db: row(key.kind === "codex" && key.phaseId ? key.phaseId : key.id),
    retained,
    recovery: drafts.map((d) => d.plainText),
    candidate: candidate ? [candidate.plainText, candidate.base.version] : null,
    choice: !!openSaved(),
    live:
      pane()?.dataset.editorLoadedDocumentKey === encoded
        ? editor()?.getText()
        : null,
    work,
    retiring: hasRetiringSave(key),
    schedules: schedules.length,
    delay: schedules.at(-1)?.delayMs,
    cancels: cancels.length,
    writes: [...writes],
  };
}

type Observations = Record<string, unknown>;
async function start(points: Observations) {
  await until(
    () => streams.length && ai().status === "generating",
    "生成中、初回応答前",
  );
  await frames();
  expect(ai().activeEditor).toBe(editor());
  points.t1 = snapshot();
}

async function finishStream(index = 0) {
  await act(async () => {
    streams[index].onTextDelta(delta);
    streams[index].onDone({
      stopReason: "end_turn",
      inputTokens: null,
      outputTokens: null,
    });
  });
}

async function diff(points: Observations) {
  await until(
    () =>
      ai().status === "diffShown" &&
      editor()
        ?.view.dom.querySelector(".diff-add")
        ?.textContent?.includes(delta),
    "差分の表示",
  );
  points.diff = snapshot();
}

async function resize(width: number) {
  await act(async () => {
    await page.viewport(width, 800);
    await frames();
  });
  expect(
    screen.getByTestId("codex-management-panel").getBoundingClientRect().width,
  ).toBe(width);
}

async function detach(
  points: Observations,
  route: "width" | "item" | "return",
) {
  if (route === "width") {
    await resize(1199);
    await until(() => !pane(), "中央が外れた");
    points.t2 = snapshot();
    await resize(1400);
  } else {
    await select(other);
    await until(() => editor()?.getText() === "Other", "項目 B");
    points.t2 = snapshot();
    if (route === "item") return;
    await select(entryId);
  }
  await until(
    () =>
      openSaved() ||
      (pane()?.dataset.editorLoadedDocumentId === entryId &&
        pane()?.dataset.editorDocumentLoading === "false" &&
        editor()),
    "A の再表示または選択待ち",
  );
  await frames();
  points.reopen = snapshot();
}

// 作品切替と同じ入口ガード・静止・消去まで。別作品の読込は行わない。
async function boundary(name: string, points: Observations) {
  points.pendingSettings = [...useSettingsStore.getState()._pending.keys()];
  await act(async () => {
    const lease = acquireQuiescenceLease("project-load");
    try {
      if (guardInlineAiBeforeLeave()) {
        points.blocked = "inline-ai";
        return;
      }
      await flushStrictQuiescence(undefined, { transition: lease.transition });
      points.strict = "success";
      points.beforeClear = snapshot();
      clearRetainedEditorRecoveryDraftsForScopeChange();
      points.t3 = snapshot();
    } catch (error) {
      if (!(error instanceof StrictQuiescenceError)) throw error;
      points.strict = error.failures.map(
        ({ stage, providerId, originalError }) => ({
          stage,
          providerId,
          reason: String(originalError),
          causes:
            originalError instanceof AggregateError
              ? originalError.errors.map(String)
              : undefined,
        }),
      );
      points.refused = snapshot();
    } finally {
      lease.release();
    }
  });
  console.info(`H2OBS ${JSON.stringify({ name, ...points })}`);
}

it.each(["S1", "S1-banner", "S1-phase", "S2", "S4-saved", "S4-clean"])(
  "%s 選択メニューの書き直し",
  async (name) => {
    await openCodex(name === "S1-phase");
    if (name === "S4-clean") {
      await userEvent.click(editor()!.view.dom);
      await userEvent.keyboard("{End}");
    } else await typeX();
    const points: Observations = { input: snapshot() };
    if (name === "S4-saved") {
      await new Promise((resolve) => setTimeout(resolve, 2200));
      points.waited = snapshot();
    }
    await rewrite();
    await start(points);
    await finishStream();
    await diff(points);
    if (name === "S1-banner") {
      await act(async () => {
        db.run(
          "UPDATE codex_entries SET content = ?, version = version + 1 WHERE id = ?",
          [doc("External"), entryId],
        );
        notifySameRendererDocumentWrite(base, {
          domain: "codex",
          opType: "codex.update",
        });
      });
      await within(pane()!).findByTestId("external-edit-conflict");
      points.banner = snapshot();
    }
    await detach(points, name === "S2" ? "item" : "width");
    await boundary(name, points);
  },
);

it.each(["S3", "control-hook"])("%s 最初の応答前の却下", async (name) => {
  await openCodex();
  await typeX();
  const points: Observations = { input: snapshot() };
  if (name === "S3") {
    await rewrite();
    await start(points);
    await stopAndReject(points);
  } else {
    const ed = editor()!;
    const projection = {
      keyRef: { current: pane()!.dataset.editorLoadedProjectionKey! },
      readyRef: { current: ed.isEditable },
    };
    const { result } = renderHook(() => useInlineAiDiff(ed, 0, projection));
    let generation!: Promise<void>;
    await act(async () => {
      generation = result.current.generate(command("continue"), {
        projectTitle: "",
        sceneTitle: "",
        sceneText: ed.getText(),
        codexSummaries: "",
      });
    });
    await start(points);
    await act(async () => {
      result.current.reject();
      await generation;
    });
  }
  await until(() => ai().status === "idle", "却下後");
  points.rejected = snapshot();
  await detach(points, "return");
  await boundary(name, points);
});

async function stopAndReject(points: Observations) {
  const reject = () => screen.findByRole("button", { name: /^破棄/ });
  await userEvent.click(await reject());
  points.firstClick = snapshot();
  if (ai().status === "diffShown") await userEvent.click(await reject());
}

const shortcut = () =>
  userEvent.keyboard("{Control>}{Shift>}{Space}{/Shift}{/Control}");
const button = (name: string) => screen.findByRole("button", { name });
async function slash(id: string) {
  await userEvent.keyboard("{Enter}/");
  const menu = await screen.findByRole("listbox", {
    name: i18next.t("inlineAi.slashMenuLabel"),
  });
  await userEvent.click(within(menu).getByText(command(id).label));
}

it.each(["S5-slash", "S5-insert", "S5-key", "S5-beat", "S6"])(
  "%s slash とパレット",
  async (name) => {
    await openCodex();
    await typeX();
    const points: Observations = { input: snapshot() };
    if (name === "S5-slash" || name === "S5-insert") {
      await slash(name === "S5-slash" ? "continue" : "sceneBeat");
      if (name === "S5-insert") {
        await frames();
        points.afterSlash = snapshot();
        points.nodes = editor()
          ?.getJSON()
          .content?.map((node) => node.type);
        await detach(points, "width");
        await boundary(name, points);
        return;
      }
    } else {
      await shortcut();
      if (name !== "S5-key")
        await userEvent.click(await button(command("sceneBeat").label));
      if (name === "S6") {
        await userEvent.click(await button("A/B"));
        const variant = await screen.findByPlaceholderText(
          i18next.t("abTest.promptVariantPlaceholder"),
        );
        await userEvent.fill(variant, "Test B");
        await userEvent.click(await button(i18next.t("abTest.run")));
        await until(() => streams.length === 1, "比較 A");
        points.running = snapshot();
        await finishStream();
        await until(() => streams.length === 2, "比較 B");
        await finishStream(1);
        const choices = await screen.findAllByRole("button", {
          name: i18next.t("abTest.adopt"),
        });
        points.beforeAdopt = snapshot();
        await userEvent.click(choices[0]);
        await diff(points);
        points.t1 = points.diff;
        await detach(points, "width");
        await boundary(name, points);
        return;
      }
      await userEvent.click(await button("▶"));
    }
    await start(points);
    await finishStream();
    await diff(points);
    await detach(points, "width");
    await boundary(name, points);
  },
);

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

const toggleLinear = () =>
  userEvent.click(
    screen
      .getByTitle(i18next.t("editor.tabBar.linearMode"))
      .querySelector("button")!,
  );

it.each([
  "S7-single",
  "S7-linear",
  "S7-tab",
  "S7-single-stop",
  "S7-linear-stop",
  "S7-tab-stop",
  "S7-single-stop-settled",
  "S7-linear-stop-settled",
])("%s 場面の表示切替", async (name) => {
  key = tree;
  const linear = name.includes("linear");
  const tab = name.includes("tab");
  useLayoutStore.getState().setEditorOpen(true);
  if (tab) {
    insertScene(sceneB, "Other");
    useTreeStore.setState({ nodes: [scene, sceneB] });
    useTabStore.getState().ensureTab(sceneB.id);
  }
  useTabStore.getState().ensureTab(sceneId);
  useTreeStore.getState().setActiveScene(sceneId);
  render(<EditorFrame />);
  await until(
    () => editor()?.isEditable && editor()?.getText() === original,
    "単面",
  );
  if (linear) {
    await toggleLinear();
    await until(
      () =>
        pane()?.dataset.editorInputAuthority === "linear" &&
        editor()?.isEditable &&
        editor()?.getText() === original,
      "Linear",
    );
  }
  await typeX();
  const points: Observations = { input: snapshot() };
  if (linear) await slash("continue");
  else await rewrite();
  await start(points);
  if (name.includes("stop")) {
    await stopAndReject(points);
    points.rejected = snapshot();
  } else {
    await finishStream();
    await diff(points);
  }
  const old = editor();
  if (tab) await userEvent.click(screen.getByText(sceneB.title));
  else await toggleLinear();
  await frames();
  const { activeTabId, isLinearMode } = useTabStore.getState();
  points.toggle = {
    activeTabId,
    linear: isLinearMode,
    sameEditor: editor() === old,
    ...snapshot(),
  };
  if (tab ? activeTabId === sceneB.id : isLinearMode !== linear) {
    await until(
      () =>
        tab
          ? editor()?.getText() === "Other"
          : editor() !== old &&
            editor() &&
            (editor()?.isEditable || openSaved()),
      "表示切替後",
    );
    points.t2 = snapshot();
    // 本文とは別のパネル幅の設定保存（300 ms）を待つ操作も、即時切替と分ける。
    if (name.endsWith("settled"))
      await new Promise((resolve) => setTimeout(resolve, 500));
  }
  await boundary(name, points);
});

it.each(["S8-hidden", "S8-readonly", "S8-license"])(
  "%s 開始制限",
  async (name) => {
    if (name === "S8-hidden")
      db.run("UPDATE codex_entries SET context_mode = 'hidden' WHERE id = ?", [
        entryId,
      ]);
    if (name === "S8-readonly")
      applyRemoteLockEvent({
        type: "acquire",
        windowId: "other",
        entryId,
        ts: Date.now(),
      });
    if (name === "S8-license")
      useLicenseStore.setState({
        licensingEnabled: true,
        status: "trial_expired",
      });
    await openCodex(false, name !== "S8-hidden");
    const points: Observations = { editable: editor()?.isEditable };
    if (name === "S8-hidden") {
      await typeX();
      points.input = snapshot();
      await rewrite();
    } else {
      await userEvent.dblClick(editor()!.view.dom.querySelector("p")!);
      await frames();
      points.bubble = !!screen.queryByTestId("bubble-ai");
      await shortcut();
      await frames();
      const submit = screen.queryByRole("button", { name: "▶" });
      points.palette = !!submit;
      if (submit) await userEvent.click(submit);
    }
    await frames();
    points.afterAttempt = snapshot();
    await detach(points, "width");
    await boundary(name, points);
  },
);
