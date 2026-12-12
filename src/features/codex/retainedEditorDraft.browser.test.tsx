import { page, userEvent } from "vitest/browser";
import { toast } from "sonner";
import initSqlJs, { type Database, type SqlValue } from "sql.js";
import sqliteWasm from "sql.js/dist/sql-wasm.wasm?url";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  _resetQuiescenceLeasesForTests,
  acquireQuiescenceLease,
} from "@/application/lifecycle/quiescenceLease";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { getTableColumns, getTableName } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
type SQLInputValue = SqlValue;
import type { Editor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discardCloseDrafts } from "@/application/bootstrap/closeUnload";
import { createCloseQuiescenceController } from "@/application/lifecycle/closeQuiescenceController";
import {
  exportRecoveryDrafts,
  hasRecoverableDrafts,
} from "@/application/lifecycle/exportRecoveryDrafts";
import {
  flushStrictQuiescence,
  StrictQuiescenceError,
} from "@/application/lifecycle/quiescenceCoordinator";
import {
  createQuiescenceProviderId,
  registerQuiescenceProvider,
} from "@/lib/quiescenceProviders";
import {
  changeEvents,
  codexEntries,
  codexTypes,
  codexEntryPhases,
  codexPhaseDetailOverrides,
  projects,
  projectSettings,
  treeNodes,
} from "@/db/schema";
import {
  clearRetainedEditorRecoveryDraftsForScopeChange,
  collectEditorRecoveryDrafts,
  discardAllRegisteredEditorDrafts,
  discardDocumentInGroup,
  draftScope,
  hasRetainedRecoveryDraftForDocument,
  retainEditorRecoveryDraft,
  retainedDraftFor,
  _resetRetainedEditorRecoveryDraftsForTests,
} from "@/features/editor/editorSaveRegistry";
import { _resetDocumentSaveCoordinatorForTests } from "@/features/editor/document/documentSaveCoordinator";
import { SaveDeferredError } from "@/features/editor/document/saveErrors";
import {
  createEditorInstanceId,
  type EditorInstanceId,
} from "@/features/editor/document/documentKey";
import { LinearSceneBlock } from "@/features/editor/LinearSceneBlock";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useTabStore } from "@/features/editor/tabStore";
import { runProjectLoadWithFailureToast } from "@/features/project/projectLoadFailure";
import { useProjectStore } from "@/features/project/projectStore";
import { restoreBackupWithWorkspaceAuthority } from "@/features/settings/backupRestoreAuthority";
import { _resetRecorderForTests } from "@/features/timelapse/recorder";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import {
  AlreadyNotifiedSaveError,
  discardAllAutoSaves,
  flushAllAutoSaves,
  flushDetachedAutoSaves,
  hasAutoSaveForEditor,
  hasPendingOrFailedAutoSaveForDocument,
  hasRetiringSave,
  useAutoSave,
} from "@/hooks/useAutoSave";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { useInlineAiDiff } from "@/features/editor/inlineAi/useInlineAiDiff";
import { generateInlineAi } from "@/features/editor/inlineAi/inlineAiApi";
import { getInlineAiCommands } from "@/features/editor/inlineAi/inlineAiCommands";
import { getStagedProsePreview } from "@/features/editor/inlineAi/stagedProsePreview";
import { useEditorPaneSave } from "@/features/editor/useEditorPaneSave";
import { createPaneSessionBinding } from "@/features/editor/sceneSession/paneSessionBinding";
import { createSplitLineage } from "@/features/editor/document/splitLineage";
import { keepMineInStandaloneEditor } from "@/features/editor/standaloneKeepMine";
import { seedWritableProject } from "@/test-utils/writableProject";
import i18next from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import "@/application/composition/runtimeStoreComposition";
import { _resetQuiescenceParticipantsForTests } from "@/application/lifecycle/quiescenceParticipants";
import { useCodexStore } from "./codexStore";
import { usePhaseStore } from "./phaseStore";

import { CenterContent } from "@/features/layout/CenterContent";
import { useLayoutStore } from "@/features/layout/layoutStore";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { CodexManagementPanel } from "./CodexManagementPanel";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { useViewportProfile } from "@/runtime/useViewportProfile";
import { WorkspaceViewportProvider } from "@/runtime/workspaceViewportContext";
import { useSceneContentStore } from "@/features/editor/sceneContentStore";

vi.mock(import("@/features/editor/inlineAi/inlineAiApi"), async (original) => ({
  ...(await original()),
  generateInlineAi: vi.fn(),
}));
vi.mock(
  "@tanstack/react-virtual",
  async (importOriginal) => await importOriginal(),
);

const sqlite = await initSqlJs({ locateFile: () => sqliteWasm });
const projectId = "observe-project";
const workspacePath = "/observe.gdx";
const entryId = "entry-1";
const sceneId = "scene-1";
const phaseId = "phase-1";
const scene = makeNodeData({ id: sceneId, projectId });

function tableFor(id: string) {
  if (id === sceneId) return "tree_nodes";
  return id === phaseId ? "codex_entry_phases" : "codex_entries";
}
const original = "original body";
const draft = "draft before narrowing";
const doc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
const body = (value: unknown) =>
  JSON.parse(String(value || "{}")).content?.[0]?.content?.[0]?.text;
const success = (value: unknown = null) => ({ ok: true, value });
let db: Database;
let writes: { base: unknown; before: unknown; saved: boolean; body: string }[];
let events: unknown[];
let gate: Promise<void> | undefined;
let release: () => void;
let failDraft: boolean;
let delayedText: string;
function delaySave(text = draft) {
  delayedText = text;
  gate = new Promise<void>((resolve) => {
    release = resolve;
  });
}

function insert(table: SQLiteTable, values: Record<string, SQLInputValue>) {
  const columns = getTableColumns(table);
  const keys = Object.keys(values);
  db.run(
    `INSERT INTO ${getTableName(table)} (${keys.map((key) => columns[key].name).join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
    Object.values(values),
  );
}

const row = (id = entryId) => {
  const contentColumn = id === phaseId ? "content_override" : "content";
  const [result] = db.exec(
    `SELECT ${contentColumn} AS content, version FROM ${tableFor(id)} WHERE id = ?`,
    [id],
  );
  return Object.fromEntries(
    result.columns.map((name, i) => [name, result.values[0][i]]),
  );
};

beforeEach(async () => {
  await i18next.changeLanguage("ja");
  db = new sqlite.Database();
  writes = [];
  events = [];
  gate = undefined;
  failDraft = false;
  for (const table of [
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
  const createdAt = "2026-01-01T00:00:00.000Z";
  insert(projects, {
    id: projectId,
    title: "Current work",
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
  for (const id of [entryId, "entry-2"]) {
    insert(codexEntries, {
      id,
      projectId,
      type: "character",
      name: id,
      content: doc(original),
      summary: "",
      aliases: "[]",
      notes: null,
      version: 0,
      contextMode: "always",
      tagsCache: "[]",
      createdAt,
      updatedAt: createdAt,
    });
  }
  insert(treeNodes, {
    id: sceneId,
    projectId,
    nodeType: scene.nodeType,
    title: scene.title,
    version: 0,
    content: doc(original),
    unplacedBeatsDoc: "[]",
    sortOrder: scene.sortOrder,
    charCount: original.length,
    createdAt,
    updatedAt: createdAt,
  });
  Object.defineProperty(window, "grimodex", {
    configurable: true,
    value: {
      shell: "electron",
      emit: async () => {},
      listen: () => () => {},
      invoke: async (
        command: string,
        args: {
          sql?: string;
          params?: SQLInputValue[];
          payload?: Record<string, SQLInputValue>;
          contents?: string;
        } = {},
      ) => {
        if (command === "db_execute") {
          try {
            const [result] = db.exec(args.sql!, args.params ?? []);
            const rows = result?.values ?? [];
            const returnsRowsAsArrays =
              (args as { method?: string }).method === "all" ||
              (args as { method?: string }).method === "get" ||
              (args as { method?: string }).method === "values";
            return success({
              rows: returnsRowsAsArrays
                ? rows
                : rows.map((values) =>
                    Object.fromEntries(
                      result.columns.map((key, i) => [key, values[i]]),
                    ),
                  ),
            });
          } catch (error) {
            if (!String(error).includes("no such table")) throw error;
          }
          return success({ rows: [] });
        }
        const sceneWrite = command === "save_scene_body_bundle";
        const phaseWrite =
          command === "codex_mutate" &&
          args.payload?.operation === "phase.update";
        if (sceneWrite || phaseWrite || command === "codex_update") {
          const payload = args.payload!;
          const id = String(
            sceneWrite
              ? payload.sceneId
              : phaseWrite
                ? payload.phaseId
                : payload.entryId,
          );
          const { baseVersion, projectId: project } = payload;
          const content = sceneWrite
            ? payload.contentJson
            : phaseWrite
              ? payload.contentOverride
              : payload.content;
          const savedText = content === undefined ? null : body(content);
          events.push(["call", id, baseVersion, savedText]);
          if (savedText === delayedText && gate) await gate;
          if (failDraft && (phaseWrite || savedText === draft)) {
            events.push(["general failure", id, row(id).version]);
            return { ok: false, error: "simulated database I/O failure" };
          }
          const before = row(id).version;
          if (sceneWrite) {
            db.run(
              "UPDATE tree_nodes SET content = ?, updated_at = ?, unplaced_beats_doc = ?, version = version + 1 WHERE id = ? AND project_id = ? AND version = ?",
              [
                content,
                payload.updatedAt,
                payload.unplacedBeatsDoc,
                id,
                project,
                baseVersion,
              ],
            );
          } else if (phaseWrite) {
            db.run(
              "UPDATE codex_entry_phases SET content_override = ?, version = version + 1 WHERE id = ? AND version = ? AND entry_id IN (SELECT id FROM codex_entries WHERE project_id = ?)",
              [content, id, baseVersion, project],
            );
          } else {
            db.run(
              "UPDATE codex_entries SET content = coalesce(?, content), name = coalesce(?, name), version = version + 1 WHERE id = ? AND project_id = ? AND version = ?",
              [content ?? null, payload.name ?? null, id, project, baseVersion],
            );
          }
          const saved = db.getRowsModified() === 1;
          writes.push({ base: baseVersion, before, saved, body: savedText });
          if (!saved)
            return {
              ok: false,
              error: sceneWrite
                ? "scene content conflict or scene not found in project"
                : "Codex entry version conflict",
            };
          if (phaseWrite) return success({ version: row(id).version });
          return sceneWrite
            ? success({
                placedBeatPreview: null,
                unplacedBeatPreview: null,
                contentVersion: row(id).version,
                contentUpdatedAt: payload.updatedAt,
                foreshadowRows: [],
                dbTransactionCount: 1,
              })
            : success({
                entityId: id,
                version: row(id).version,
                changeEventUid: payload.eventUid,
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
        ) {
          return success([]);
        }
        if (command === "list_annotations_for_scene")
          return success({ annotations: [] });
        if (command === "get_global_settings")
          return success({ recentWorkspaces: [] });
        if (command === "narrative_extraction_capture_workspace_binding")
          return success({ authorityInstanceId: "observe" });
        if (command === "timelapse_append_batch")
          return success({ tailSequence: 1 });
        return success();
      },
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
});

afterEach(async () => {
  if (gate) await act(async () => release());
  discardAllAutoSaves();
  cleanup();
  _resetRetainedEditorRecoveryDraftsForTests();
  _resetQuiescenceParticipantsForTests();
  _resetRecorderForTests();
  _resetQuiescenceLeasesForTests();
  _resetDocumentSaveCoordinatorForTests();
  vi.unstubAllGlobals();
  db.close();
  Reflect.deleteProperty(window, "grimodex");
});

type Kind = "codex" | "tree";
const centralPane = (kind: Kind = "codex") =>
  document.querySelector<HTMLElement>(
    `[data-editor-target-document-kind="${kind}"]`,
  );
const editorIn = (container?: HTMLElement | null) =>
  container?.querySelector<HTMLElement & { editor?: Editor }>(".ProseMirror")
    ?.editor;
const wide = (kind: Kind = "codex") => editorIn(centralPane(kind));
const click = (element: HTMLElement) =>
  act(async () => {
    fireEvent.click(element);
  });
const resize = (width: number) =>
  act(async () => {
    await page.viewport(width, 800);
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
const select = async (id: string) =>
  click(await screen.findByTestId(`codex-entry-${id}`));
const recovery = () =>
  collectEditorRecoveryDrafts().map(({ plainText }) => plainText);
const stored = (id = entryId) => {
  const { version, content } = row(id);
  return { version, text: body(content) };
};

async function until(condition: () => unknown, description: string) {
  await waitFor(
    () => {
      if (!condition()) throw new Error(`Expected: ${description}`);
    },
    { timeout: 3500 },
  );
}

async function input(editor: Editor, text: string) {
  await userEvent.click(editor.view.dom);
  await userEvent.keyboard(`{Control>}a{/Control}${text}`);
  await until(() => editor.getText() === text, "ProseMirror received input");
}

const restoreLabel = "保存できていない本文に戻す";
const openSavedLabel = "保存済みの本文を開く";
const choice = () => screen.findByRole("button", { name: restoreLabel });
const center = (kind: Kind = "codex") => within(centralPane(kind)!);
const conflict = (kind: Kind = "codex") =>
  center(kind).queryByTestId("external-edit-conflict");
const saveCalls = () =>
  events.filter((event) => (event as string[])[0] === "call");

type Route = "width" | "frame" | "last tab";
const routes: Route[] = ["width", "frame", "last tab"];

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

function openTab(kind: Kind) {
  const tabs = useTabStore.getState();
  if (kind === "tree") tabs.ensureTab(sceneId);
  else tabs.openCodexTab(entryId, "__base__");
}

async function setup(route: Route, kind: Kind = "codex") {
  await resize(1400);
  if (route === "width") {
    render(<CodexManagementPanel />);
    await select(entryId);
  } else {
    useLayoutStore.getState().setEditorOpen(true);
    openTab(kind);
    render(<EditorFrame />);
  }
  await until(
    () => wide(kind)?.isEditable && wide(kind)?.getText() === original,
    "initial editor",
  );
  events.length = 0;
  return wide(kind)!;
}

async function leave(route: Route) {
  if (route === "width") await resize(900);
  else if (route === "frame")
    await act(async () => useLayoutStore.getState().setEditorOpen(false));
  else await act(async () => useTabStore.getState().closeTab(entryId));
}

async function reopen(route: Route) {
  if (route === "width") await resize(1400);
  else if (route === "frame")
    await act(async () => useLayoutStore.getState().setEditorOpen(true));
  else
    await act(async () =>
      useTabStore.getState().openCodexTab(entryId, "__base__"),
    );
}

function externalWrite(text = original, id = entryId) {
  db.run(
    `UPDATE ${tableFor(id)} SET content = ?, version = version + 1 WHERE id = ?`,
    [doc(text), id],
  );
}

async function showExistingConflict(kind: Kind = "codex") {
  await act(async () => {
    externalWrite("external body", kind === "tree" ? sceneId : entryId);
    if (kind === "tree") {
      notifySameRendererDocumentWrite(
        { kind: "tree", id: sceneId, storage: "database" },
        { domain: "editor", opType: "body.update" },
      );
    } else {
      notifySameRendererDocumentWrite(
        { kind: "codex", id: entryId, phaseId: null },
        { domain: "codex", opType: "codex.update" },
      );
    }
  });
  await center(kind).findByTestId("external-edit-conflict");
}

async function expectInputBlocked(kind: Kind = "codex") {
  await until(
    () => wide(kind) && !wide(kind)?.isEditable,
    "replacement editor is read-only",
  );
  const editor = wide(kind)!;
  const text = editor.getText();
  const count = saveCalls().length;
  editor.view.dom.focus();
  await userEvent.keyboard("ignored{Control>}s{/Control}");
  expect(editor.getText()).toBe(text);
  expect(saveCalls()).toHaveLength(count);
}

it.each(routes)(
  "%s offers the draft after detaching and failing to save",
  async (route) => {
    const before = await setup(route);
    await input(before, draft);
    failDraft = true;
    await leave(route);
    expect(wide()).toBeUndefined();
    await until(
      () =>
        events.some((event) => (event as string[])[0] === "general failure"),
      "save failed",
    );
    expect(recovery()).toEqual([draft]);
    await reopen(route);
    const restore = await choice();
    await expectInputBlocked();
    failDraft = false;
    await click(restore);
    await until(
      () => wide()?.isEditable && wide()?.getText() === draft,
      "draft restored",
    );
    expect(recovery()).toEqual([draft]);
    await until(() => stored().text === draft, "draft saved");
    expect(writes).toEqual([{ base: 0, before: 0, saved: true, body: draft }]);
    expect(recovery()).toEqual([]);
  },
);

it.each(routes.flatMap((route) => [true, false].map((ok) => ({ route, ok }))))(
  "$route waits for the previous save (success=$ok)",
  async ({ route, ok }) => {
    const before = await setup(route);
    delaySave();
    await input(before, draft);
    await leave(route);
    expect(wide()).toBeUndefined();
    await until(() => saveCalls().length === 1, "previous write started");
    await reopen(route);
    await expectInputBlocked();
    expect(screen.queryByRole("button", { name: restoreLabel })).toBeNull();
    failDraft = !ok;
    await act(async () => release());
    if (ok) {
      await until(
        () => wide()?.isEditable && wide()?.getText() === draft,
        "saved body loaded",
      );
      expect(screen.queryByRole("button", { name: restoreLabel })).toBeNull();
      expect(recovery()).toEqual([]);
    } else {
      await choice();
      expect(recovery()).toEqual([draft]);
      await click(screen.getByRole("button", { name: openSavedLabel }));
      await until(
        () => wide()?.isEditable && wide()?.getText() === original,
        "saved body opened",
      );
      failDraft = false;
      const count = saveCalls().length;
      await expect(flushAllAutoSaves()).rejects.toThrow("AutoSave is paused");
      expect(saveCalls()).toHaveLength(count);
      expect(stored()).toEqual({ version: 0, text: original });
      expect(recovery()).toEqual([draft]);
    }
  },
);

it.each(routes)(
  "%s handles an existing external-change banner",
  async (route) => {
    const before = await setup(route);
    await input(before, draft);
    await showExistingConflict();
    await leave(route);
    if (route === "last tab") {
      expect(wide()).toBe(before);
      expect(before.getText()).toBe(draft);
      expect(conflict()).toBeVisible();
      return;
    }
    expect(wide()).toBeUndefined();
    await reopen(route);
    await click(await choice());
    await until(
      () => wide()?.getText() === draft && conflict(),
      "restored draft and existing banner",
    );
    expect(saveCalls()).toHaveLength(0);
    expect(stored()).toEqual({ version: 1, text: "external body" });
    expect(recovery()).toEqual([draft]);
    await click(center().getByTestId("external-edit-keep"));
    await until(
      () => stored().text === draft,
      "explicit keep saved the restored body",
    );
    expect(writes).toEqual([{ base: 1, before: 1, saved: true, body: draft }]);
  },
);

it.each(["external body", original, "changed while choosing"])(
  "preserves OCC when the stored body is %s",
  async (text) => {
    const before = await setup("width");
    await input(before, draft);
    failDraft = true;
    await leave("width");
    await until(() => recovery().includes(draft), "detached draft");
    const late = text === "changed while choosing";
    if (!late) externalWrite(text);
    await reopen("width");
    const restore = await choice();
    const count = saveCalls().length;
    if (late) externalWrite(text);
    failDraft = false;
    await click(restore);
    await until(
      () => wide()?.getText() === draft && conflict(),
      "restoration conflict",
    );
    expect(stored()).toEqual({ version: 1, text });
    expect(writes).toEqual(
      late ? [{ base: 0, before: 1, saved: false, body: draft }] : [],
    );
    expect(saveCalls()).toHaveLength(count + Number(late));
    await click(center().getByTestId("external-edit-reload"));
    await until(
      () => wide()?.getText() === text && !conflict(),
      "DB version chosen explicitly",
    );
    expect(recovery()).toEqual([]);
  },
);

const sceneStates = ["failure", "banner"] as const;
const savingFailed = () =>
  events.some((event) => (event as string[])[0] === "general failure");

it.each(
  sceneStates.flatMap((state) =>
    [true, false].map((restore) => ({ state, restore })),
  ),
)(
  "scene frame offers a retained draft after $state (restore=$restore)",
  async ({ state, restore }) => {
    const before = await setup("frame", "tree");
    await input(before, draft);
    if (state === "banner") await showExistingConflict("tree");
    else failDraft = true;
    await leave("frame");
    expect(wide("tree")).toBeUndefined();
    if (state === "failure") await until(savingFailed, "scene save failed");
    expect(recovery()).toEqual([draft]);

    await reopen("frame");
    await choice();
    expect(wide("tree")).not.toBe(before);
    await expectInputBlocked("tree");
    const persisted = stored(sceneId);
    const count = saveCalls().length;
    await click(
      screen.getByRole("button", {
        name: restore ? restoreLabel : openSavedLabel,
      }),
    );

    if (!restore) {
      await until(
        () =>
          wide("tree")?.isEditable &&
          wide("tree")?.getText() === persisted.text,
        "saved scene opened",
      );
      failDraft = false;
      await expect(flushAllAutoSaves()).rejects.toThrow("AutoSave is paused");
      expect(recovery()).toEqual([draft]);
      expect(stored(sceneId)).toEqual(persisted);
      expect(saveCalls()).toHaveLength(count);
      return;
    }

    await until(
      () => wide("tree")?.getText() === draft,
      "scene draft restored",
    );
    if (state === "banner") {
      await center("tree").findByTestId("external-edit-conflict");
      expect(stored(sceneId)).toEqual({ version: 1, text: "external body" });
      expect(saveCalls()).toHaveLength(count);
      await click(center("tree").getByTestId("external-edit-keep"));
    } else {
      failDraft = false;
    }
    await until(
      () => stored(sceneId).text === draft && recovery().length === 0,
      "restored scene saved",
    );
    expect(writes.filter(({ saved }) => saved)).toEqual([
      {
        base: persisted.version,
        before: persisted.version,
        saved: true,
        body: draft,
      },
    ]);
    expect(recovery()).toEqual([]);
  },
);

it("scene frame waits for the detached save, then opens the saved text", async () => {
  const before = await setup("frame", "tree");
  delaySave();
  await input(before, draft);
  await leave("frame");
  expect(wide("tree")).toBeUndefined();
  await until(() => saveCalls().length === 1, "scene save started");
  await reopen("frame");
  await expectInputBlocked("tree");
  expect(screen.queryByRole("button", { name: restoreLabel })).toBeNull();
  await act(async () => release());
  await until(
    () => wide("tree")?.isEditable && wide("tree")?.getText() === draft,
    "saved scene body loaded",
  );
  expect(wide("tree")).not.toBe(before);
  expect(screen.queryByRole("button", { name: restoreLabel })).toBeNull();
  expect(stored(sceneId)).toEqual({ version: 1, text: draft });
  expect(recovery()).toEqual([]);
});

it("scene keeps the same editor and draft when the frame width changes", async () => {
  const before = await setup("frame", "tree");
  await input(before, draft);
  await resize(900);
  expect(wide("tree")).toBe(before);
  expect(before.getText()).toBe(draft);
  await resize(1400);
  expect(wide("tree")).toBe(before);
  expect(before.getText()).toBe(draft);
});

it.each(
  (["tree", "codex"] as const).flatMap((kind) =>
    sceneStates.map((state) => ({ kind, state })),
  ),
)(
  "$kind last tab stays open on $state, and explicitly discarding drops the draft",
  async ({ kind, state }) => {
    const id = kind === "tree" ? sceneId : entryId;
    const before = await setup("frame", kind);
    await input(before, draft);
    if (state === "banner") await showExistingConflict(kind);
    else failDraft = true;
    const saved = stored(id);
    const closeTab = async (action: "saveAndClose" | "closeWithoutSave") => {
      const tab = document.querySelector<HTMLElement>(
        `[data-editor-tab-id="${id}"]`,
      )!;
      await click(within(tab).getByTitle(i18next.t("common.close")));
      await click(
        await screen.findByRole("button", {
          name: i18next.t(`editor.tab.${action}`),
        }),
      );
    };
    expect(useTabStore.getState().tabs.map(({ nodeId }) => nodeId)).toEqual([
      id,
    ]);
    const priorWrites = writes.length;
    await closeTab("saveAndClose");
    if (state === "failure") await until(savingFailed, "save and close failed");
    else if (kind === "tree") {
      await until(
        () => writes.slice(priorWrites).some(({ saved }) => !saved),
        "save and close rejected the stale version",
      );
      expect(conflict(kind)).toBeVisible();
    } else {
      // 項目の本体は、帯が出ている間は書込みを試みず、保存して閉じるを止める。
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 400));
      });
      expect(writes.length).toBe(priorWrites);
      expect(conflict(kind)).toBeVisible();
    }
    expect(wide(kind)).toBe(before);
    expect(before.getText()).toBe(draft);
    expect(stored(id)).toEqual(saved);

    await closeTab("closeWithoutSave");
    expect(useTabStore.getState().tabs).toEqual([]);
    expect(wide(kind)).toBeUndefined();
    expect(recovery()).toEqual([]);
    await act(async () => openTab(kind));
    await until(
      () => wide(kind)?.isEditable && wide(kind)?.getText() === saved.text,
      "saved body reopened",
    );
    expect(screen.queryByRole("button", { name: restoreLabel })).toBeNull();
    expect(stored(id)).toEqual(saved);
    expect(recovery()).toEqual([]);
  },
);

it.each([true, false])(
  "restores a phase draft after its entry changes (inherited=%s)",
  async (inherited) => {
    const initial = inherited ? original : "phase override";
    const edited = `${initial} + author edit`;
    const override = inherited ? null : doc(initial);
    insert(codexEntryPhases, {
      id: phaseId,
      entryId,
      anchorNodeId: sceneId,
      label: "Phase P",
      contentOverride: override,
      version: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    usePhaseStore.getState().recomputeSceneOrder([scene]);
    await resize(1400);
    useLayoutStore.getState().setEditorOpen(true);
    useTabStore.getState().openCodexTab(entryId, phaseId);
    render(<EditorFrame />);
    await until(
      () => wide()?.isEditable && wide()?.getText() === initial,
      "phase editor loaded",
    );
    const before = wide()!;
    failDraft = true;
    await input(before, edited);
    await leave("frame");
    expect(wide()).toBeUndefined();
    await until(savingFailed, "phase save failed");
    expect(recovery()).toEqual([edited]);
    expect(row(phaseId)).toEqual({ content: override, version: 0 });

    externalWrite("updated entry body");
    const previousCalls = saveCalls().length;
    failDraft = false;
    await reopen("frame");
    const restore = await choice();
    expect(wide()).not.toBe(before);
    expect(wide()?.getText()).toBe(inherited ? "updated entry body" : initial);
    await click(restore);
    await until(
      () => wide()?.isEditable && wide()?.getText() === edited,
      "phase draft restored",
    );

    if (inherited) {
      await act(async () => {
        await flushAllAutoSaves().catch((error: unknown) => {
          expect(error).toMatchObject({
            message: expect.stringContaining("AutoSave is paused"),
          });
        });
      });
      expect(row(phaseId)).toEqual({ content: null, version: 0 });
      expect(saveCalls()).toHaveLength(previousCalls);
      expect(conflict()).toBeVisible();
      await click(center().getByTestId("external-edit-keep"));
    } else {
      expect(conflict()).toBeNull();
    }

    await until(
      () => stored(phaseId).text === edited && recovery().length === 0,
      "phase draft saved",
    );
    expect(conflict()).toBeNull();
    expect(writes).toEqual([{ base: 0, before: 0, saved: true, body: edited }]);
    expect(stored(entryId)).toEqual({ version: 1, text: "updated entry body" });
  },
);

describe("競合と幅変更後の自動保存", () => {
  const key = { kind: "codex", id: entryId, phaseId: null } as const;
  const retained = () => retainedDraftFor(key, draftScope(projectId));
  const pending = () => hasPendingOrFailedAutoSaveForDocument(key);
  const noChoice = () =>
    expect(screen.queryByRole("button", { name: restoreLabel })).toBeNull();

  afterEach(() => {
    act(() => {
      discardAllAutoSaves();
      discardAllRegisteredEditorDrafts();
      useExternalWriteStore.getState().clear();
      useInlineAiStore.getState().reset();
    });
    vi.restoreAllMocks();
  });

  async function editWide() {
    const editor = await setup("width");
    await act(async () => input(editor, draft));
    expect(pending()).toBe(true);
    return editor;
  }

  async function narrowPaused() {
    await editWide();
    await showExistingConflict();
    await leave("width");
    expect(wide()).toBeUndefined();
    expect(retained()).toMatchObject({
      plainText: draft,
      base: { version: 0 },
    });
    expect(writes).toEqual([]);
    return retained()!.instanceId;
  }

  async function openSaved() {
    const owner = await narrowPaused();
    await reopen("width");
    await choice();
    await click(screen.getByRole("button", { name: openSavedLabel }));
    await until(
      () => wide()?.isEditable && wide()?.getText() === "external body",
      "保存済みの本文を表示",
    );
    expect(conflict()).toBeNull();
    return owner;
  }

  // hasRetiringSave は停止中も偽。外れた面の持ち主を指定して区別する。
  async function expectPaused(owner: string) {
    expect(pending()).toBe(true);
    expect(retained()?.instanceId).toBe(owner);
    expect(recovery()).toEqual([draft]);
    await expect(flushDetachedAutoSaves(owner)).rejects.toMatchObject({
      errors: [
        expect.objectContaining({
          message: expect.stringContaining("AutoSave is paused"),
        }),
      ],
    });
  }

  async function pausedFailure() {
    try {
      await flushStrictQuiescence();
    } catch (error) {
      if (!(error instanceof StrictQuiescenceError)) throw error;
      expect(error.failures).toMatchObject([
        {
          stage: "autosave",
          providerId: "mounted-auto-saves",
          originalError: {
            message: expect.stringContaining("AutoSave is paused"),
            errors: [expect.any(AlreadyNotifiedSaveError)],
          },
        },
      ]);
      return error.failures;
    }
    throw new Error("終了・切替の静止検査が通った");
  }

  async function exportAndDiscard(
    text: string,
    failures: StrictQuiescenceError["failures"],
  ) {
    const bridge = window.grimodex!;
    const invoke = bridge.invoke;
    let bundle: unknown;
    vi.spyOn(bridge, "invoke").mockImplementation(async (cmd, args) => {
      if (cmd !== "export_save_text") return invoke(cmd, args);
      bundle = JSON.parse(String(args?.contents));
      return { ok: true, value: "recovery.json" };
    });
    expect(await exportRecoveryDrafts(failures)).toBe("recovery.json");
    expect(bundle).toMatchObject({
      documents: [{ documentId: entryId, plainText: text }],
    });
    act(discardCloseDrafts);
    expect(recovery()).toEqual([]);
    expect(pending()).toBe(false);
    await expect(flushStrictQuiescence()).resolves.toBeUndefined();
    expect(stored()).toEqual({ version: 1, text: "external body" });
  }

  async function restoreWithBanner(owner: string) {
    await click(await choice());
    await until(
      () => wide()?.getText() === draft && conflict(),
      "復元した本文と帯",
    );
    expect(hasRetiringSave(key)).toBe(false);
    expect(flushDetachedAutoSaves(owner)).toBeNull();
    expect(hasRetainedRecoveryDraftForDocument(key)).toBe(false);
    expect(recovery()).toEqual([draft]);
  }

  it("H0 戻すと旧面の保存と控えが外れ、版違いの帯から保持できる", async () => {
    const owner = await narrowPaused();
    await expectPaused(owner);
    await reopen("width");
    await restoreWithBanner(owner);
    await click(center().getByTestId("external-edit-keep"));
    await act(async () => flushStrictQuiescence());
    expect(writes).toEqual([{ base: 1, before: 1, saved: true, body: draft }]);
    expect(recovery()).toEqual([]);
    // 作者から見た出口：3a 戻して保持。
  });

  it("H1 保存済みを開くと旧面の停止が残り、書き出して破棄すると静止する", async () => {
    const owner = await openSaved();
    await expectPaused(owner);
    await exportAndDiscard(draft, await pausedFailure());
    // 作者から見た出口：3b この面からは書き出して破棄。
  });

  it.each(["中央", "LinearSceneBlock"])(
    "H2 前提：帯なしで外れた%sの保存が成功すると控えが消え、静止する",
    async (surface) => {
      delaySave();
      const linear = surface === "LinearSceneBlock";
      if (linear) {
        const view = render(
          <LinearSceneBlock
            sceneId={sceneId}
            scene={scene}
            isMounted
            isActive
            placeholderHeight={300}
            onHeightChange={vi.fn()}
            onFocus={vi.fn()}
          />,
        );
        await until(
          () =>
            wide("tree")?.isEditable && wide("tree")?.getText() === original,
          "リニアの本文を表示",
        );
        await input(wide("tree")!, draft);
        view.unmount();
      } else {
        await editWide();
        await leave("width");
      }
      expect(wide(linear ? "tree" : "codex")).toBeUndefined();
      await until(() => saveCalls().length === 1, "退役した面の保存開始");
      expect(recovery()).toEqual([draft]);
      await act(async () => {
        release();
        await flushStrictQuiescence();
      });
      expect(stored(linear ? sceneId : entryId)).toEqual({
        version: 1,
        text: draft,
      });
      expect(collectEditorRecoveryDrafts()).toEqual([]);
    },
  );

  it("H2 前提：戻した本文を保存すると控えが消え、静止する", async () => {
    await editWide();
    failDraft = true;
    await leave("width");
    await until(savingFailed, "退役した面の保存失敗");
    expect(retained()?.plainText).toBe(draft);
    await reopen("width");
    const restore = await choice();
    failDraft = false;
    await click(restore);
    await until(() => wide()?.getText() === draft, "旧稿を表示");
    await act(async () => flushStrictQuiescence());
    expect(stored()).toEqual({ version: 1, text: draft });
    expect(collectEditorRecoveryDrafts()).toEqual([]);
  });

  it("H2 前提：明示の再読み込みは自分の控えを消し、静止する", async () => {
    await editWide();
    const [{ instanceId, plainText, prosemirror }] =
      collectEditorRecoveryDrafts();
    retainEditorRecoveryDraft(key, instanceId as EditorInstanceId, {
      plainText,
      prosemirror,
    });
    expect(hasRetainedRecoveryDraftForDocument(key)).toBe(true);
    await reloadCurrent();
    expect(collectEditorRecoveryDrafts()).toEqual([]);
    await expect(flushStrictQuiescence()).resolves.toBeUndefined();
  });

  const addition = "乙。";
  type Preview = "plain" | "staged" | "stream" | "rewrite";
  async function showDiff(
    kind: Preview,
    route: Route = "width",
    author = "甲。",
  ) {
    seedWritableProject();
    const editor = await setup(route);
    await act(async () => {
      editor.commands.setContent(
        author.split("\n\n").map((text) => ({
          type: "paragraph",
          content: [{ type: "text", text }],
        })),
      );
      if (kind === "rewrite") editor.commands.selectAll();
      else editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    });
    expect(pending()).toBe(true);
    const authorDoc = editor.getJSON();
    const { projection, result } = inlineDiff(editor);
    await act(async () => {
      if (kind === "stream" || kind === "rewrite") {
        vi.mocked(generateInlineAi).mockImplementationOnce(
          async (_, __, chunk) => {
            chunk(addition);
            return {
              text: addition,
              model: "test",
              stopReason: "end_turn",
              promptText: "",
            };
          },
        );
        const id = kind === "rewrite" ? "rewrite" : "continue";
        await result.current.generate(
          getInlineAiCommands().find((cmd) => cmd.id === id)!,
          inlineContext(author),
        );
      } else {
        expect(
          await result.current.showProvidedText(addition, {
            mode: "insert",
            captureStagedBase: kind === "staged" ? () => true : undefined,
          }),
        ).toBe(true);
      }
    });
    expect(pending()).toBe(false);
    const ai = useInlineAiStore.getState();
    expect(ai.activeEditor).toBe(editor);
    expect(ai.status).toBe("diffShown");
    expect(ai.generatedText).toBe(
      kind === "stream" || kind === "rewrite" ? addition : "",
    );
    expect(!!getStagedProsePreview(editor, ai.sessionId)).toBe(
      kind === "staged",
    );
    if (kind !== "rewrite") {
      expect(editor.getText()).toBe(author + addition);
      expect(editor.view.dom.querySelector(".diff-add")).toHaveTextContent(
        addition,
      );
    }
    return { editor, projection, authorDoc, ai };
  }

  const inlineContext = (sceneText: string) => ({
    projectTitle: "",
    sceneTitle: "",
    sceneText,
    codexSummaries: "",
  });

  function inlineDiff(editor: Editor) {
    const projection = {
      keyRef: { current: centralPane()!.dataset.editorLoadedProjectionKey! },
      readyRef: { current: editor.isEditable },
    };
    expect(projection.keyRef.current).toBeTruthy();
    const { result } = renderHook(() => useInlineAiDiff(editor, 0, projection));
    return { projection, result };
  }

  async function expectUnownedDraftFailure(flush = flushStrictQuiescence()) {
    // strict は timelapse の前後で同じ段を流す。両方で同じ控えが拒む。
    const failure = {
      stage: "ipc-actual-tasks",
      providerId: "retained-editor-drafts",
    };
    await expect(flush).rejects.toMatchObject({
      name: "StrictQuiescenceError",
      failures: [failure, failure],
    });
    expect(hasRecoverableDrafts()).toBe(true);
  }

  async function exportH2(plainText: string, prosemirror: unknown) {
    expect(hasRecoverableDrafts()).toBe(true);
    const bridge = window.grimodex!;
    const invoke = bridge.invoke;
    let bundle: unknown;
    vi.spyOn(bridge, "invoke").mockImplementation(async (cmd, args) => {
      if (cmd !== "export_save_text") return invoke(cmd, args);
      bundle = JSON.parse(String(args?.contents));
      return { ok: true, value: "recovery.json" };
    });
    expect(await exportRecoveryDrafts([])).toBe("recovery.json");
    expect(bundle).toMatchObject({
      documents: [{ documentId: entryId, plainText, prosemirror }],
    });
    act(discardCloseDrafts);
    expect(hasRecoverableDrafts()).toBe(false);
    await expect(flushStrictQuiescence()).resolves.toBeUndefined();
  }

  it("H2 生きた差分表示中の面は予約なしでも作品切替の静止を拒む", async () => {
    const { editor, authorDoc } = await showDiff("plain");
    expect(hasRetainedRecoveryDraftForDocument(key)).toBe(false);
    const lease = await act(() => acquireQuiescenceLease("project-load"));
    try {
      await expect(
        flushStrictQuiescence(undefined, { transition: lease.transition }),
      ).rejects.toMatchObject({
        name: "StrictQuiescenceError",
        failures: [{ stage: "unresolved-editor" }],
      });
      expect(wide()).toBe(editor);
      expect(pending()).toBe(false);
      expect(hasRecoverableDrafts()).toBe(true);
    } finally {
      act(() => lease.release());
    }
    // lease で編集不可になると、生きた面は表示中の差分を巻き戻す。
    await exportH2("甲。", authorDoc);
  });

  it("H2 保存中の追加入力は先の保存成功では控えを消さず、追従保存で解消する", async () => {
    delaySave();
    const editor = await editWide();
    const saving = flushAllAutoSaves();
    await until(() => saveCalls().length === 1, "先の世代の保存開始");
    const latest = `${draft}!`;
    await input(editor, latest);
    await leave("width");
    const finishFirst = release;
    delaySave(latest);
    finishFirst();
    await until(() => saveCalls().length === 2, "追従保存の開始");
    expect(stored()).toEqual({ version: 1, text: draft });
    expect(recovery()).toEqual([latest]);
    expect(pending()).toBe(true);
    release();
    await saving;
    await flushStrictQuiescence();
    expect(stored()).toEqual({ version: 2, text: latest });
    expect(pending()).toBe(false);
    expect(hasRecoverableDrafts()).toBe(false);
  });

  function saveWithDraft(save: () => Promise<void>) {
    const owner = createEditorInstanceId();
    const hook = renderHook(() =>
      useAutoSave(save, 1, {
        documentKey: () => key,
        detachedOwner: () => owner,
      }),
    );
    retainEditorRecoveryDraft(key, owner, {
      plainText: draft,
      prosemirror: JSON.parse(doc(draft)),
    });
    expect(hook.result.current.schedule()).toBe(true);
    return hook;
  }

  it.each([
    Object.assign(new Error("隔離"), { code: "WORKSPACE_QUARANTINED" }),
    new AlreadyNotifiedSaveError("競合"),
  ])("H2 $message で止まった退役保存は仕事と控えを維持する", async (error) => {
    const save = vi.fn().mockRejectedValue(error);
    const { result, unmount } = saveWithDraft(save);
    await expect(result.current.flush()).rejects.toBe(error);
    unmount();
    await expect(flushStrictQuiescence()).rejects.toMatchObject({
      failures: [{ providerId: "mounted-auto-saves" }],
    });
    if (error.message === "隔離") expect(save).toHaveBeenCalledTimes(1);
    expect(pending()).toBe(true);
    expect(recovery()).toEqual([draft]);
    await exportH2(draft, JSON.parse(doc(draft)));
    expect(pending()).toBe(false);
  });

  it("H2 延期中は仕事が残り、cancel 後は控えだけが残る", async () => {
    const save = vi.fn().mockRejectedValue(new SaveDeferredError());
    const { result } = saveWithDraft(save);
    await until(
      () =>
        save.mock.calls.length >= 2 && result.current.status() === "unsaved",
      "背景保存を繰り返し延期",
    );
    expect(pending()).toBe(true);
    expect(recovery()).toEqual([draft]);
    result.current.cancel();
    expect(pending()).toBe(false);
    expect(recovery()).toEqual([draft]);
    await exportH2(draft, JSON.parse(doc(draft)));
  });

  async function rejectBeforeFirstChunk() {
    seedWritableProject();
    const editor = await editWide();
    const { result } = inlineDiff(editor);
    const generate = vi.mocked(generateInlineAi).mockClear();
    generate.mockImplementationOnce(async (_, __, ___, signal) => {
      await new Promise<void>((resolve) =>
        signal!.addEventListener("abort", () => resolve(), { once: true }),
      );
      return { text: "", model: "test", stopReason: "stopped", promptText: "" };
    });
    let generating!: Promise<void>;
    await act(async () => {
      generating = result.current.generate(
        getInlineAiCommands().find((cmd) => cmd.id === "continue")!,
        inlineContext(draft),
      );
    });
    await until(() => generate.mock.calls.length, "chunk を待つ");
    expect(useInlineAiStore.getState().status).toBe("generating");
    expect(pending()).toBe(false);
    await act(async () => {
      result.current.reject();
      await generating;
    });
    expect(useInlineAiStore.getState().status).toBe("idle");
    expect(editor.getText()).toBe(draft);
    expect(pending()).toBe(false);
    expect(hasRetainedRecoveryDraftForDocument(key)).toBe(false);
    return editor;
  }

  it("H2-a P0-1 最初の chunk 前に却下→A→B→A で保存済みを開いても旧稿が静止を拒む", async () => {
    const editor = await rejectBeforeFirstChunk();
    const json = editor.getJSON();
    const [live] = collectEditorRecoveryDrafts();
    await select("entry-2");
    await until(
      () => centralPane()?.dataset.editorLoadedDocumentId === "entry-2",
      "B を読み込む",
    );
    expect(retained()).toMatchObject(live);
    await select(entryId);
    await choice();
    await click(screen.getByRole("button", { name: openSavedLabel }));
    await until(
      () => wide()?.isEditable && wide()?.getText() === original,
      "保存済みの A",
    );
    expect(wide()).toBe(editor);
    expect(pending()).toBe(false);
    expect(retained()).toMatchObject(live);
    await expectUnownedDraftFailure();
    await exportH2(draft, json);
    expect(saveCalls()).toHaveLength(0);
  });

  it("H2-a P0-2 scene-writes の待ち中に幅を狭めて生じた無主の控えが静止を拒む", async () => {
    const editor = await rejectBeforeFirstChunk();
    const json = editor.getJSON();
    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const slow = vi.fn(() => waiting);
    const unregister = registerQuiescenceProvider({
      id: createQuiescenceProviderId("test-slow-scene-write"),
      stage: "scene-writes",
      flush: slow,
    });
    const lease = await act(() => acquireQuiescenceLease("project-load"));
    try {
      const flushing = flushStrictQuiescence();
      await until(() => slow.mock.calls.length, "scene-writes 開始");
      expect(hasRetainedRecoveryDraftForDocument(key)).toBe(false);
      await leave("width");
      expect(wide()).toBeUndefined();
      expect(recovery()).toEqual([draft]);
      expect(hasRetainedRecoveryDraftForDocument(key)).toBe(true);
      resume();
      await expectUnownedDraftFailure(flushing);
    } finally {
      resume();
      unregister();
      act(() => lease.release());
    }
    await exportH2(draft, json);
  });

  it.each(["debounce", "in-flight"])(
    "H2-a %s 中の幅縮小では退役保存を待って静止する",
    async (when) => {
      delaySave();
      await editWide();
      const [{ documentKey, instanceId }] = collectEditorRecoveryDrafts();
      const ownsDraft = () => hasAutoSaveForEditor(documentKey, instanceId);
      expect(ownsDraft()).toBe(true);
      expect(saveCalls()).toHaveLength(0);
      const flushing = when === "in-flight" ? flushStrictQuiescence() : null;
      if (flushing)
        await until(() => saveCalls().length === 1, "静止で保存開始");
      await leave("width");
      expect(wide()).toBeUndefined();
      await until(() => saveCalls().length === 1, "退役保存中");
      expect(ownsDraft()).toBe(true);
      expect(recovery()).toEqual([draft]);
      const completion = flushing ?? flushStrictQuiescence();
      release();
      await completion;
      expect(ownsDraft()).toBe(false);
      expect(stored()).toEqual({ version: 1, text: draft });
      expect(hasRecoverableDrafts()).toBe(false);
    },
  );

  it("H2 [元から・直していない] 広幅で差分のまま別項目を選ぶと AI の文を含む稿に base が付く", async () => {
    const { editor } = await showDiff("plain");
    expect(conflict()).toBeNull();
    const json = editor.getJSON();
    await select("entry-2");
    await until(
      () => centralPane()?.dataset.editorLoadedDocumentId === "entry-2",
      "同じ面に B を読み込む",
    );
    expect(wide()).toBe(editor);
    expect(useInlineAiStore.getState().status).toBe("idle");
    expect(retained()).toMatchObject({
      plainText: "甲。乙。",
      prosemirror: json,
      base: { version: 0, scope: draftScope(projectId) },
    });
  });

  const swap = (editor: Editor) => {
    act(() =>
      editor.view.dispatch(
        editor.state.tr
          .insertText("乙。甲。", 1, 5)
          .setMeta("addToHistory", false),
      ),
    );
    expect(editor.getText()).toBe("乙。甲。");
  };

  it.each([
    ["plain", false],
    ["stream", false],
    ["staged", false],
    ["stream", true],
    ["plain", true],
    ["rewrite", false],
  ] as const)(
    "H2 %s（文交換=%s）：保存 hook の cleanup は生きた本文と AI を変更しない",
    async (kind, swapped) => {
      const { editor, projection, ai } = await showDiff(kind);
      if (swapped) swap(editor);
      // EditorPane 自身の rollback effect を走らせず、保存 hook の登録だけを外す。
      const pane = createPaneSessionBinding();
      pane.mutationGate.commitLoad({ ...key, loadedVersion: 0 });
      pane.setDirtyRef.current(true);
      const instanceId = createEditorInstanceId();
      const editorRef: { current: Editor | null } = { current: editor };
      const options = {
        documentSession: {
          ...pane,
          ...pane.getState(),
          sceneBodyBaselineRef: { current: null },
        },
        sceneDocumentKey: null,
        editorRef,
        editorInstanceIdRef: { current: instanceId },
        loadedDocumentKeyRef: { current: key },
        loadedTimelapseDescriptorRef: { current: null },
        inputProjectionKeyRef: projection.keyRef,
        inputProjectionReadyRef: projection.readyRef,
        splitLineage: createSplitLineage(instanceId),
        beginApplyingExternalUpdate: () => () => {},
        runProgrammaticProjectionUpdate: (apply: () => void) => apply(),
        groupIndex: 0 as const,
      };
      const { rerender } = renderHook(
        (active: boolean) =>
          useEditorPaneSave({
            ...options,
            activeLoadedDocumentKey: active ? key : null,
          }),
        { initialProps: true },
      );
      const before = editor.state.doc;
      const text = editor.getText();
      const dispatch = vi.spyOn(editor.view, "dispatch");
      const reset = vi.spyOn(ai, "reset").mockClear();
      rerender(false);
      expect.soft(editor.getText()).toBe(text);
      expect.soft(dispatch).not.toHaveBeenCalled();
      expect.soft(reset).not.toHaveBeenCalled();
      reset.mockRestore();
      dispatch.mockRestore();
      expect(editor.state.doc).toBe(before);
      expect(useInlineAiStore.getState()).toBe(ai);
      const snapshot = collectEditorRecoveryDrafts().find(
        (r) => r.instanceId === instanceId,
      );
      expect(snapshot?.plainText).toBe(text);
      expect(snapshot?.prosemirror).toEqual(before.toJSON());
      expect(retainedDraftFor(key, draftScope())).toBeUndefined();
      // キーだけ戻っても、生の稿を提供できない間は控えを消さない。
      editorRef.current = null;
      rerender(true);
      expect(hasRetainedRecoveryDraftForDocument(key)).toBe(true);
      rerender(false);
      editorRef.current = editor;
      rerender(true);
      expect(hasRetainedRecoveryDraftForDocument(key)).toBe(false);
    },
  );

  it.each([
    ["plain", "帯なし"],
    ["plain", "帯あり"],
    ["plain", "文を交換"],
    ["stream", "帯なし"],
    ["stream", "文を交換"],
    ["stream", "複数段落"],
    ["staged", "帯なし"],
    ["staged", "帯あり"],
    ["staged", "枠"],
    ["rewrite", "全文選択"],
  ] as const)("H2 %s %s は差分ごと書き出し専用", async (kind, reason) => {
    const route = reason === "枠" ? "frame" : "width";
    const author = reason === "複数段落" ? "序。\n\n甲。" : "甲。";
    const { editor, ai } = await showDiff(kind, route, author);
    if (reason === "文を交換") swap(editor);
    if (kind === "rewrite") {
      expect(ai.originalRange).toEqual({ from: 0, to: 4 });
      expect(ai.generatedRange).toEqual({ from: 4, to: 6 });
      expect(editor.state.doc.textBetween(4, 6)).toBe("乙");
      expect(editor.getText()).toBe("甲。\n\n乙。");
    }
    if (reason === "帯あり") await showExistingConflict();
    else expect(conflict()).toBeNull();
    const plainText = editor.getText();
    const prosemirror = editor.getJSON();
    expect(plainText).toContain(author);
    expect(plainText).toContain(addition);
    await leave(route);
    if (route === "frame") {
      // 通常の枠閉じは差分ガードが止めるので、親ごと外す。
      expect(wide()).toBe(editor);
      cleanup();
    }
    expect(wide()).toBeUndefined();
    expect(pending()).toBe(false);
    expect(recovery()).toEqual([plainText]);
    expect(collectEditorRecoveryDrafts()[0].prosemirror).toEqual(prosemirror);
    expect(retained()).toBeUndefined();
    await expectUnownedDraftFailure();
    if (route === "frame") render(<EditorFrame />);
    else await reopen(route);
    await until(
      () => wide()?.isEditable && wide()?.getText() === stored().text,
      "保存済みの本文を表示",
    );
    noChoice();
    await expectUnownedDraftFailure();
    await exportH2(plainText, prosemirror);
    expect(saveCalls()).toHaveLength(0);
  });

  it.each(["破棄が先", "静止が先", "保存成功"])(
    "H2 切替前保存失敗で A に戻る→%s→B に移って静止できる",
    async (order) => {
      const editor = await setup("frame");
      failDraft = true;
      await input(editor, draft);
      await act(async () =>
        useTabStore.getState().openCodexTab("entry-2", "__base__"),
      );
      await until(
        () =>
          savingFailed() &&
          useTabStore.getState().activeTabId === entryId &&
          wide()?.isEditable,
        "I/O エラーで A に復帰",
      );
      expect(wide()).toBe(editor);
      expect(recovery()).toEqual([draft]);
      expect.soft(hasRetainedRecoveryDraftForDocument(key)).toBe(false);
      if (order === "静止が先") {
        await act(async () => {
          await expect(flushStrictQuiescence()).rejects.toMatchObject({
            failures: [
              { providerId: "mounted-auto-saves" },
              { stage: "unresolved-editor" },
            ],
          });
        });
        expect(hasRecoverableDrafts()).toBe(true);
      }
      if (order === "保存成功") {
        failDraft = false;
        await act(async () => flushStrictQuiescence());
        expect(stored()).toEqual({ version: 1, text: draft });
      } else {
        act(() => discardDocumentInGroup(entryId, 0));
        expect(stored()).toEqual({ version: 0, text: original });
      }
      act(() => useTabStore.getState().closeTab(entryId));
      await until(
        () =>
          centralPane()?.dataset.editorLoadedDocumentId === "entry-2" &&
          wide()?.isEditable,
        "B を読み込む",
      );
      await expect(flushStrictQuiescence()).resolves.toBeUndefined();
      expect(hasRetainedRecoveryDraftForDocument(key)).toBe(false);
      expect(hasRecoverableDrafts()).toBe(false);
    },
  );

  it("H2 グループ破棄は handler を呼んだ文書・instance の控えだけ消す", async () => {
    await editWide();
    const [{ instanceId, plainText, prosemirror }] =
      collectEditorRecoveryDrafts();
    const owner = instanceId as EditorInstanceId;
    const other = createEditorInstanceId();
    retainEditorRecoveryDraft(key, owner, { plainText, prosemirror });
    retainEditorRecoveryDraft(key, other, { plainText, prosemirror });
    retainEditorRecoveryDraft({ ...key, id: "entry-2" }, owner, {
      plainText,
      prosemirror,
    });
    act(() => discardDocumentInGroup(entryId, 0));
    expect(
      collectEditorRecoveryDrafts().map((r) => [r.documentId, r.instanceId]),
    ).toEqual([
      [entryId, other],
      ["entry-2", owner],
    ]);
  });

  it("H2 Linear の再読み込みは自分の控えを消し、静止する", async () => {
    render(
      <LinearSceneBlock
        sceneId={sceneId}
        scene={scene}
        isMounted
        isActive
        placeholderHeight={300}
        onHeightChange={vi.fn()}
        onFocus={vi.fn()}
      />,
    );
    await until(
      () => wide("tree")?.isEditable && wide("tree")?.getText() === original,
      "リニアの本文を表示",
    );
    await input(wide("tree")!, draft);
    const [{ instanceId, plainText, prosemirror }] =
      collectEditorRecoveryDrafts();
    retainEditorRecoveryDraft(
      { kind: "tree", id: sceneId, storage: "database" },
      instanceId as EditorInstanceId,
      { plainText, prosemirror },
    );
    await showExistingConflict("tree");
    await click(center("tree").getByTestId("external-edit-reload"));
    await until(
      () =>
        wide("tree")?.isEditable && wide("tree")?.getText() === "external body",
      "再読み込み",
    );
    expect(collectEditorRecoveryDrafts()).toEqual([]);
    await expect(flushStrictQuiescence()).resolves.toBeUndefined();
  });

  it("H2-a 同じ文書と instance でも clean な自動保存は控えの持ち主でない", async () => {
    const owner = createEditorInstanceId();
    const { unmount } = renderHook(() =>
      useAutoSave(async () => {}, 2000, {
        documentKey: () => key,
        detachedOwner: () => owner,
      }),
    );
    retainEditorRecoveryDraft(key, owner, {
      plainText: draft,
      prosemirror: JSON.parse(doc(draft)),
    });
    await expectUnownedDraftFailure();
    unmount();
    await expectUnownedDraftFailure();
  });

  it("H2-a 持ち主も base もない控えは切替・復元・終了を止め、書き出し破棄で再試行できる", async () => {
    retainEditorRecoveryDraft(key, createEditorInstanceId(), {
      plainText: draft,
      prosemirror: JSON.parse(doc(draft)),
    });
    const cleanupScope = vi.fn(clearRetainedEditorRecoveryDraftsForScopeChange);
    const switchScope = () => flushStrictQuiescence().then(cleanupScope);
    await expect(switchScope()).rejects.toBeInstanceOf(StrictQuiescenceError);
    expect(cleanupScope).not.toHaveBeenCalled();
    await expect(
      restoreBackupWithWorkspaceAuthority("sample"),
    ).rejects.toBeInstanceOf(StrictQuiescenceError);
    const close = vi.fn(async () => {});
    const onFailure = vi.fn();
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      close,
      flush: flushStrictQuiescence,
      onFailure,
    });
    controller.handleCloseRequest({ preventDefault: vi.fn() });
    await until(() => onFailure.mock.calls.length, "終了の失敗画面へ通知");
    expect(onFailure).toHaveBeenCalledWith(
      expect.any(StrictQuiescenceError),
      "strict-quiescence",
    );
    expect(close).not.toHaveBeenCalled();
    controller.cancel();
    expect(hasRecoverableDrafts()).toBe(true);
    expect(recovery()).toEqual([draft]);

    const bridge = window.grimodex!;
    const invoke = bridge.invoke;
    let bundle: unknown;
    vi.spyOn(bridge, "invoke").mockImplementation(async (cmd, args) => {
      if (cmd !== "export_save_text") return invoke(cmd, args);
      bundle = JSON.parse(String(args?.contents));
      return { ok: true, value: "recovery.json" };
    });
    const notice = vi.spyOn(toast, "error");
    await runProjectLoadWithFailureToast(switchScope);
    const options = notice.mock.lastCall?.[1];
    expect(options).toMatchObject({
      duration: Infinity,
      action: { label: i18next.t("closeSaveFailure.switchExportDiscard") },
    });
    expect(cleanupScope).not.toHaveBeenCalled();
    const action = options?.action;
    if (!action || typeof action !== "object" || !("onClick" in action))
      throw new Error("切替操作なし");
    Reflect.apply(action.onClick, action, []);
    await until(() => cleanupScope.mock.calls.length, "破棄後の静止が成功");
    expect(bundle).toMatchObject({
      documents: [{ documentId: entryId, plainText: draft }],
    });
    expect(recovery()).toEqual([]);
    expect(hasRecoverableDrafts()).toBe(false);
  });

  async function reloadCurrent() {
    const current = wide()!;
    await act(async () => input(current, "abc"));
    await act(async () => {
      externalWrite("かきく");
      expect(
        notifySameRendererDocumentWrite(key, {
          domain: "codex",
          opType: "codex.update",
        }),
      ).toBe("conflict");
    });
    await click(await center().findByTestId("external-edit-reload"));
    await until(
      () => wide()?.isEditable && wide()?.getText() === "かきく" && !conflict(),
      "DB から再読み込み",
    );
    expect(wide()).toBe(current);
    noChoice();
    expect(centralPane()).not.toHaveTextContent(draft);
  }

  it("H3 保存済みを開いた面で再読み込みしても、画面にない旧稿が静止を拒む", async () => {
    const owner = await openSaved();
    await reloadCurrent();
    await expectPaused(owner);
    await pausedFailure();
    expect(stored()).toEqual({ version: 2, text: "かきく" });
    // 作者から見た出口：3b 再読み込みした面からは書き出して破棄。
  });

  it.each([
    { route: "H1", reload: false },
    { route: "H3 [再現しなかった]", reload: true },
  ])(
    "$route もう一度幅を往復すると旧稿に戻して保持できる",
    async ({ reload }) => {
      const owner = await openSaved();
      if (reload) await reloadCurrent();
      await leave("width");
      await reopen("width");
      await restoreWithBanner(owner);
      await click(center().getByTestId("external-edit-keep"));
      await act(async () => flushStrictQuiescence());
      expect(stored().text).toBe(draft);
      // 作者から見た出口：3a 幅を再度往復して戻し、保持。
    },
  );

  it("H4 中央がない間の詳細欄の保持では停止が残り、広げると選び直せる", async () => {
    const owner = await narrowPaused();
    expect(await keepMineInStandaloneEditor(key)).toBeUndefined();
    await expectPaused(owner);
    const detail = within(screen.getByTestId("codex-detail-content"));
    await click(await detail.findByTestId("external-edit-keep"));
    await until(
      () => !detail.queryByTestId("external-edit-conflict"),
      "詳細欄の帯が消える",
    );
    await expectPaused(owner);
    expect(writes).toEqual([]);
    await reopen("width");
    await restoreWithBanner(owner);
    // 作者から見た出口：3a 広げて戻す。
  });

  it.each([
    {
      native: false,
      result: "短い版違い応答では帯なしで退役し、静止時にも再度拒まれる",
    },
    {
      native: true,
      result: "[再現しなかった] 版を含む応答では退役前に帯が出て停止する",
    },
  ])("H5 $result", async ({ native }) => {
    await editWide();
    if (native) {
      // SQLite で実際に拒まれた応答だけ、centralCodexSaveConflict と同じ版つきの文にする。
      const bridge = window.grimodex!;
      const invoke = bridge.invoke;
      vi.spyOn(bridge, "invoke").mockImplementation(async (cmd, args) => {
        const reply = await invoke(cmd, args);
        if (
          cmd !== "codex_update" ||
          reply.ok ||
          reply.error !== "Codex entry version conflict"
        )
          return reply;
        const { base, before } = writes.at(-1)!;
        return {
          ok: false,
          error: `Codex entry '${entryId}' version conflict: expected ${base} but database has ${before}`,
        };
      });
    }
    externalWrite("かきく");
    expect(conflict()).toBeNull();
    await act(async () => {
      await expect(flushAllAutoSaves()).rejects.toThrow();
    });
    const rejected = { base: 0, before: 1, saved: false, body: draft };
    expect(writes).toEqual([rejected]);
    if (native) expect(conflict()).toBeVisible();
    else expect(conflict()).toBeNull();
    await leave("width");
    expect(wide()).toBeUndefined();
    await until(() => !hasRetiringSave(key), "退役時の保存が終了");
    const owner = retained()!.instanceId;
    await reopen("width");
    await choice();
    expect(pending()).toBe(true);
    expect(recovery()).toEqual([draft]);
    if (native) {
      await pausedFailure();
      expect(writes).toEqual([rejected]);
    } else {
      expect(writes).toEqual([rejected, rejected]);
      await expect(flushStrictQuiescence()).rejects.toMatchObject({
        name: "StrictQuiescenceError",
        message: `Codex save not persisted: ${entryId}`,
        failures: [{ stage: "autosave", providerId: "mounted-auto-saves" }],
      });
      expect(writes).toEqual([rejected, rejected, rejected]);
    }
    await restoreWithBanner(owner);
    // 作者から見た出口：3a 戻して保持。
  });

  it("H6 終了の静止検査を二度再試行しても、旧面の停止と表示は変わらない", async () => {
    const owner = await openSaved();
    await pausedFailure();
    const editor = wide();
    for (let retry = 0; retry < 2; retry++) {
      await pausedFailure();
      expect(wide()).toBe(editor);
      expect(wide()?.getText()).toBe("external body");
      expect(wide()?.isEditable).toBe(true);
      expect(conflict()).toBeNull();
      noChoice();
      expect(retained()?.instanceId).toBe(owner);
      expect(recovery()).toEqual([draft]);
      expect(pending()).toBe(true);
      expect(writes).toEqual([]);
    }
    // 作者から見た出口：3b 再試行では解けず、書き出して破棄。
  });
});
