import { page, userEvent } from "vitest/browser";
import initSqlJs, { type Database, type SqlValue } from "sql.js";
import sqliteWasm from "sql.js/dist/sql-wasm.wasm?url";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { _resetQuiescenceLeasesForTests } from "@/application/lifecycle/quiescenceLease";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { getTableColumns, getTableName } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
type SQLInputValue = SqlValue;
import type { Editor } from "@tiptap/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
  collectEditorRecoveryDrafts,
  _resetRetainedEditorRecoveryDraftsForTests,
} from "@/features/editor/editorSaveRegistry";
import {
  _resetDocumentSaveCoordinatorForTests,
  acquireExclusiveDocumentMutationLease,
} from "@/features/editor/document/documentSaveCoordinator";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useTabStore } from "@/features/editor/tabStore";
import { useProjectStore } from "@/features/project/projectStore";
import { _resetRecorderForTests } from "@/features/timelapse/recorder";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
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
import { rememberDiskContent } from "@/features/external-mount/diskContentBaseline";
import { useExternalRootStore } from "@/features/external-mount/externalRootStore";
import {
  handleFileEvent,
  resolveReloadConflict,
} from "@/features/external-mount/mountManager";
import { buildSourceUri } from "@/features/external-mount/sourceUri";
import {
  _resetWriteBackTimers,
  flushAllWriteBacksStrict,
} from "@/features/external-mount/writeBack";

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
const sourceUri = buildSourceUri("root-1", "scene.md");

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
let file: string;
let fileWrites: string[];
/** 立てると、ファイルの本文を場面に入れた後の、場面の読みを `finishRead` まで止める。 */
let holdRead: boolean;
let reading: Promise<void> | undefined;
let finishRead: () => void;
function delaySave() {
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
  file = original;
  fileWrites = [];
  holdRead = false;
  reading = undefined;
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
          content?: string;
        } = {},
      ) => {
        if (command === "db_execute") {
          if (reading && args.sql!.includes("tree_nodes")) await reading;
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
          if (savedText === draft && gate) await gate;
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
        if (command === "external_mount_read_file") return success(file);
        if (command === "external_mount_file_mtime") return success("mtime");
        if (command === "external_mount_write_file") {
          file = args.content!;
          fileWrites.push(file);
          return success("mtime");
        }
        const replaced = (
          args.payload?.patch as { content?: string } | undefined
        )?.content;
        if (command === "tree_node_patch" && replaced) {
          db.run(
            "UPDATE tree_nodes SET content = ?, version = version + 1 WHERE id = ?",
            [replaced, sceneId],
          );
          if (holdRead)
            reading = new Promise<void>((resolve) => {
              finishRead = resolve;
            });
        }
        if (command === "tree_node_patch")
          return success({
            ...scene,
            sourceUri,
            version: row(sceneId).version,
          });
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
  _resetWriteBackTimers();
  useExternalRootStore.setState(useExternalRootStore.getInitialState());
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
      await click(
        await screen.findByText(i18next.t("externalWrite.merge.apply")),
      );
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

/** 場面を外部フォルダのファイルと結ぶ。null は、結ばずに入れ直した場面。 */
function linkScene(uri: string | null) {
  db.run("UPDATE tree_nodes SET source_uri = ? WHERE id = ?", [uri, sceneId]);
  useTreeStore.setState({ nodes: [{ ...scene, sourceUri: uri }] });
}

async function expectDraftKept(persisted: ReturnType<typeof stored>) {
  await until(
    () =>
      wide("tree")?.isEditable && wide("tree")?.getText() === persisted.text,
    "saved body is editable",
  );
  await expect(flushAllAutoSaves()).rejects.toThrow("AutoSave is paused");
  await flushAllWriteBacksStrict();
  expect(recovery()).toEqual([draft]);
  expect(stored(sceneId)).toEqual(persisted);
  expect(fileWrites).toEqual([]);
}

async function leaveExternalDraft(state: (typeof sceneStates)[number]) {
  linkScene(sourceUri);
  rememberDiskContent(sceneId, sourceUri, file);
  const before = await setup("frame", "tree");
  await input(before, draft);
  if (state === "failure") failDraft = true;
  else externalWrite("external body", sceneId);
  await leave("frame");
  await until(
    () => savingFailed() || writes.some(({ saved }) => !saved),
    "external scene save failed",
  );
  expect(recovery()).toEqual([draft]);
}

it.each(
  sceneStates.flatMap((state) =>
    [true, false].map((restore) => ({ state, restore })),
  ),
)(
  "external scene offers a retained draft after $state (restore=$restore)",
  async ({ state, restore }) => {
    await leaveExternalDraft(state);
    await reopen("frame");
    await choice();
    await expectInputBlocked("tree");
    const persisted = stored(sceneId);
    failDraft = false;
    await click(
      screen.getByRole("button", {
        name: restore ? restoreLabel : openSavedLabel,
      }),
    );
    const shown = restore ? draft : persisted.text;
    await until(() => wide("tree")?.getText() === shown, "chosen body shown");
    if (!restore) {
      await expectDraftKept(persisted);
      return;
    }
    if (state === "banner") {
      await center("tree").findByTestId("external-edit-conflict");
      await flushAllWriteBacksStrict();
      expect(stored(sceneId)).toEqual(persisted);
      expect(fileWrites).toEqual([]);
      await click(center("tree").getByTestId("external-edit-keep"));
    }
    await until(
      () => stored(sceneId).text === draft && recovery().length === 0,
      "restored external scene saved",
    );
    await until(() => fileWrites.length > 0, "file written after the save");
    expect(fileWrites.map((text) => text.trim())).toEqual([draft]);
  },
);

it("external scene asks before replacing a file changed outside", async () => {
  await leaveExternalDraft("failure");
  file = "changed outside";
  await reopen("frame");
  await choice();
  failDraft = false;
  await click(screen.getByRole("button", { name: restoreLabel }));
  await until(() => stored(sceneId).text === draft, "restored scene saved");
  await until(
    () => useExternalRootStore.getState().conflicts.length === 1,
    "file conflict offered",
  );
  expect(useExternalRootStore.getState().conflicts[0]).toMatchObject({
    sceneId,
    incomingContent: "changed outside",
  });
  expect(file).toBe("changed outside");
  expect(fileWrites).toEqual([]);
});

/** ファイルがほかで変わり、「ファイルから再読み込み」を選ぶ。 */
function reloadChangedFile() {
  file = "changed outside";
  useExternalRootStore.getState().enqueueConflict({
    sceneId,
    rootId: "root-1",
    relPath: "scene.md",
    incomingContent: file,
    incomingMtime: "mtime",
  });
  return resolveReloadConflict("reload");
}

it("choosing the file version replaces the open edit and keeps the closed draft", async () => {
  await leaveExternalDraft("failure");
  await reopen("frame");
  await choice();
  await click(screen.getByRole("button", { name: openSavedLabel }));
  await until(() => wide("tree")?.isEditable, "saved body is editable");
  await input(wide("tree")!, "open edit");
  await act(reloadChangedFile);
  fileWrites = [];
  const persisted = stored(sceneId);
  expect(persisted.text).toBe("changed outside");
  await expectDraftKept(persisted);
  await leave("frame");
  await reopen("frame");
  await choice();
});

it("choosing the file version keeps no draft of an open edit whose screen closes while reloading", async () => {
  linkScene(sourceUri);
  rememberDiskContent(sceneId, sourceUri, file);
  const editor = await setup("frame", "tree");
  failDraft = true;
  await input(editor, draft);
  holdRead = true;
  const reloading = reloadChangedFile();
  await until(() => reading !== undefined, "file body stored");
  // 場面の読みは finishRead まで止まる。その間に画面を閉じる。
  await leave("frame");
  await act(async () => {
    finishRead();
    await reloading;
  });
  expect(recovery()).toEqual([]);
  await expect(flushAllAutoSaves()).resolves.toBeUndefined();
  expect(stored(sceneId).text).toBe("changed outside");
});

it("choosing the file version keeps the closed draft and offers it on each open", async () => {
  await leaveExternalDraft("failure");
  await act(reloadChangedFile);
  const persisted = stored(sceneId);
  expect(persisted.text).toBe("changed outside");
  expect(useExternalRootStore.getState().conflicts).toEqual([]);
  failDraft = false;
  fileWrites = [];
  for (let opened = 0; opened < 2; opened++) {
    await reopen("frame");
    await choice();
    await click(screen.getByRole("button", { name: openSavedLabel }));
    await expectDraftKept(persisted);
    await leave("frame");
  }
  await reopen("frame");
  await choice();
  await click(screen.getByRole("button", { name: restoreLabel }));
  await center("tree").findByTestId("external-edit-conflict");
  expect(wide("tree")?.getText()).toBe(draft);
  expect(stored(sceneId)).toEqual(persisted);
  expect(file).toBe("changed outside");
  await click(center("tree").getByTestId("external-edit-keep"));
  await until(
    () => stored(sceneId).text === draft && recovery().length === 0,
    "chosen draft saved",
  );
  await until(() => fileWrites.length > 0, "file written after the save");
  expect(file.trim()).toBe(draft);
});

/** ほかのアプリがファイルを変えた通知が届く。 */
async function changeFile(text: string) {
  file = text;
  useExternalRootStore.setState({
    roots: [{ id: "root-1", path: "/mount", label: "Mount" }],
    mutedWrites: [],
  });
  await act(() =>
    handleFileEvent({ rootId: "root-1", relPath: "scene.md", kind: "changed" }),
  );
}
const fileConflicts = () =>
  useExternalRootStore
    .getState()
    .conflicts.map(({ incomingContent }) => incomingContent);

it("after choosing the file version, later file changes come in and the kept draft asks before replacing them", async () => {
  await leaveExternalDraft("failure");
  await act(reloadChangedFile);
  await changeFile("changed again");
  expect(fileConflicts()).toEqual([]);
  const persisted = stored(sceneId);
  expect(persisted.text).toBe("changed again");
  expect(recovery()).toEqual([draft]);

  failDraft = false;
  fileWrites = [];
  await reopen("frame");
  await choice();
  file = "changed before its notice";
  await click(screen.getByRole("button", { name: restoreLabel }));
  await center("tree").findByTestId("external-edit-conflict");
  expect(wide("tree")?.getText()).toBe(draft);
  expect(stored(sceneId)).toEqual(persisted);
  await click(center("tree").getByTestId("external-edit-keep"));
  await until(
    () => stored(sceneId).text === draft && recovery().length === 0,
    "chosen draft saved",
  );
  await until(() => fileConflicts().length === 1, "file conflict offered");
  expect(fileConflicts()).toEqual(["changed before its notice"]);
  expect(file).toBe("changed before its notice");
  expect(fileWrites).toEqual([]);
});

it("after choosing the file version, a later file change asks while the scene has unsaved input", async () => {
  await leaveExternalDraft("failure");
  await act(reloadChangedFile);
  await reopen("frame");
  await choice();
  await click(screen.getByRole("button", { name: openSavedLabel }));
  await until(() => wide("tree")?.isEditable, "saved body is editable");
  const persisted = stored(sceneId);
  delaySave();
  await input(wide("tree")!, draft);
  await changeFile("changed again");
  expect(fileConflicts()).toEqual(["changed again"]);
  expect(stored(sceneId)).toEqual(persisted);
  expect(wide("tree")?.getText()).toBe(draft);
});

it("offers the kept draft again when its file changes before the choice", async () => {
  await leaveExternalDraft("failure");
  await act(reloadChangedFile);
  await reopen("frame");
  const first = await choice();
  await changeFile("changed again");
  await until(() => !first.isConnected, "scene is read again");
  await choice();
  await expectInputBlocked("tree");
  await click(screen.getByRole("button", { name: openSavedLabel }));
  const persisted = stored(sceneId);
  expect(persisted.text).toBe("changed again");
  fileWrites = [];
  failDraft = false;
  await expectDraftKept(persisted);
});

it.each([true, false])(
  "offers the external draft after its scene is recreated without a file (restore=%s)",
  async (restore) => {
    await leaveExternalDraft("failure");
    externalWrite(original, sceneId);
    linkScene(null);
    await reopen("frame");
    await choice();
    const persisted = stored(sceneId);
    failDraft = false;
    await click(
      screen.getByRole("button", {
        name: restore ? restoreLabel : openSavedLabel,
      }),
    );
    if (!restore) return expectDraftKept(persisted);
    await until(() => wide("tree")?.getText() === draft, "draft restored");
    await center("tree").findByTestId("external-edit-conflict");
    expect(stored(sceneId)).toEqual(persisted);
    await click(center("tree").getByTestId("external-edit-keep"));
    await click(
      await screen.findByText(i18next.t("externalWrite.merge.apply")),
    );
    await until(
      () => stored(sceneId).text === draft && recovery().length === 0,
      "restored scene saved",
    );
    await flushAllWriteBacksStrict();
    expect(fileWrites).toEqual([]);
    await expect(flushAllAutoSaves()).resolves.toBeUndefined();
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

it("項目の本文のビートは未配置に移せず、本文と DB に残る", async () => {
  const beat = {
    type: "sceneBeat",
    attrs: { id: "beat-1", beatType: "free", pov: null, collapsed: false },
    content: [{ type: "text", text: "beat text" }],
  };
  const content = JSON.parse(doc(original));
  content.content.push(beat);
  db.run("UPDATE codex_entries SET content = ? WHERE id = ?", [
    JSON.stringify(content),
    entryId,
  ]);
  await resize(1400);
  useLayoutStore.getState().setEditorOpen(true);
  openTab("codex");
  render(<EditorFrame />);
  await until(
    () => wide()?.isEditable && wide()?.getText().includes("beat text"),
    "beat in the body",
  );

  await userEvent.click(center().getByTestId("beat-menu-btn"));
  expect(await screen.findByTestId("beat-menu-unplace")).toBeDisabled();
  await act(async () => {
    wide()!.commands.insertContentAt(1, "edited ");
  });
  await act(async () => flushAllAutoSaves());

  expect(wide()!.getText()).toContain("beat text");
  expect(stored().text).toBe(`edited ${original}`);
  expect(String(row().content)).toContain("beat text");
});

it("restoring the kept draft waits while a file write holds the scene, then offers the choice again", async () => {
  await leaveExternalDraft("failure");
  await act(reloadChangedFile);
  // 取り込みの書込みが場面を押さえている間（排他の印）。
  const lease = acquireExclusiveDocumentMutationLease({
    kind: "tree",
    id: sceneId,
    storage: "file",
  });
  try {
    await reopen("frame");
    await choice();
    await click(screen.getByRole("button", { name: restoreLabel }));
    // 書込みの間は、下書きを戻さない。下書きは残り、本文は戻らない。
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(wide("tree")?.getText()).not.toBe(draft);
    expect(recovery()).toEqual([draft]);
  } finally {
    lease.release();
  }
  // 書込みが終わっても、すぐには戻さない。選ぶ画面を出し直すまで、確認なしに本文を替えない。
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(wide("tree")?.getText()).not.toBe(draft);
  expect(recovery()).toEqual([draft]);
  // 書込みが終わったら、選ぶ画面を出し直す。もう一度選ぶと戻る。
  // 書込みが終わると選ぶ画面を出し直す。出し直す前の画面のボタンは何もしないので、届くまで押す。
  for (let attempt = 0; attempt < 100; attempt++) {
    if (wide("tree")?.getText() === draft) break;
    const button = screen.queryByRole("button", { name: restoreLabel });
    if (button) await click(button);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await until(() => wide("tree")?.getText() === draft, "draft restored");
});
