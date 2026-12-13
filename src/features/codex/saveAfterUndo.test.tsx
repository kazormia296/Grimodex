// @vitest-environment happy-dom
// Renderer is real. Electron IPC uses an in-memory version-checked SQLite fixture.
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as scheduler from "@/features/semantic-search/scheduler";
import * as trash from "@/features/trash-bin/captureHooks";
import * as registry from "@/features/editor/editorSaveRegistry";
import { saveDetailBodies } from "@/features/editor/centerBodyClaims";
import { updateCodexEntry } from "./api";
import { writtenVersionOf } from "./writtenVersion";
import { CodexDetailContent } from "./components/CodexDetailContent";
import type { Editor } from "@tiptap/core";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useRef } from "react";
import { AppToaster } from "@/components/AppToaster";
import { SceneEditor } from "@/features/tree/SceneEditor";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  discardAllAutoSaves,
  flushAllAutoSaves,
  hasAnyPendingOrFailedAutoSave,
} from "@/hooks/useAutoSave";
import { _resetRetainedEditorRecoveryDraftsForTests } from "@/features/editor/editorSaveRegistry";
import { useProjectStore } from "@/features/project/projectStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import i18next from "@/lib/i18n";
import { useTabStore } from "@/features/editor/tabStore";
import { EditorContextMenu } from "@/features/editor/EditorContextMenu";
import { EditorPane } from "@/features/editor/EditorPane";
import { useCodexReadingRegistrationPrompt } from "@/features/editor/useCodexReadingRegistrationPrompt";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { toast } from "sonner";
import {
  changeEvents,
  codexEntries,
  codexEntryPhases,
  codexTags,
  codexTypes,
  projects,
  projectSettings,
} from "@/db/schema";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { HistoryButtons } from "@/features/history/HistoryButtons";
import { CodexManagementPanel } from "./CodexManagementPanel";
import "@/application/composition/runtimeStoreComposition";
import {
  startExternalWriteFeed,
  stopExternalWriteFeed,
} from "@/features/concurrency/externalWriteFeed";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useCodexStore } from "./codexStore";
import { usePhaseStore } from "./phaseStore";
import { useRenamePropagationStore } from "./rename/renamePropagationStore";
import { buildSceneTimeIndex } from "./context/sceneTimeIndex";
import { useSettingsStore } from "@/features/settings/settingsStore";

const projectId = "project-1";
const workspacePath = "/undo-test.gdx";
const timestamp = "2026-01-01T00:00:00.000Z";
const entry = {
  id: "entry-1",
  projectId,
  type: "character",
  name: "Entry One",
  content:
    '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"stored body"}]}]}',
  summary: "",
  aliases: '["original alias"]',
  readings: '{"Entry One":["original reading"]}',
  excludedAliases: '["original exclusion"]',
  notes:
    '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"stored notes"}]}]}',
  version: 0,
  contextMode: "always",
  tagsCache: "[]",
  createdAt: timestamp,
  updatedAt: timestamp,
} as typeof codexEntries.$inferSelect;

// happy-dom の試験では、静的な import だと Node 22（CI）の vite が `node:sqlite` を
// 読み込めないので、組み込みとして取り出す。
const sqlite = process.getBuiltinModule("node:sqlite");
let db: DatabaseSync;
type Write = { base: number; ok: boolean; sent: Record<string, unknown> };
type Append = { opType: string; entityId: string; payload: string };
let log: Write[];
let previousToasts: Set<ReturnType<typeof toast.getHistory>[number]>;
let afterWrite: (() => void) | undefined;
let failNextEntryRead: boolean;
let afterEntryRead: (() => void | Promise<void>) | undefined;
let mutations: number;
let holdReply: Promise<void> | undefined;
let summaryReply: Promise<string> | undefined;
let summaryRequests: number;
let candidateEnabled: boolean;
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const ok = (value: unknown = null) => ({ ok: true, value });

function insert(
  table:
    | typeof codexEntries
    | typeof codexEntryPhases
    | typeof codexTypes
    | typeof projects,
  values: Record<string, SQLInputValue>,
) {
  const cols = getTableColumns(table);
  const keys = Object.keys(values);
  db.prepare(
    `INSERT INTO ${getTableName(table)} (${keys.map((key) => cols[key as keyof typeof cols].name).join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
  ).run(...Object.values(values));
}

function codexUpdate(payload: Record<string, unknown>) {
  const cols = getTableColumns(codexEntries);
  const fields = [
    "name",
    "type",
    "summary",
    "content",
    "notes",
    "readings",
    "aliases",
    "excludedAliases",
  ] as const;
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  const sent: Record<string, unknown> = {};
  for (const field of fields) {
    const wireField = field === "type" ? "typeSlug" : field;
    if (!Object.hasOwn(payload, wireField)) continue;
    sets.push(`"${cols[field].name}"=?`);
    const value = payload[wireField] as SQLInputValue;
    values.push(
      ["notes", "readings", "aliases", "excludedAliases"].includes(field) &&
        value === ""
        ? null
        : value,
    );
    sent[field] = value;
  }
  const result = db
    .prepare(
      `UPDATE codex_entries SET ${[...sets, "version=version+1"].join(",")} WHERE id=? AND project_id=? AND version=?`,
    )
    .run(
      ...values,
      payload.entryId as SQLInputValue,
      payload.projectId as SQLInputValue,
      payload.baseVersion as SQLInputValue,
    );
  const okay = result.changes === 1;
  log.push({
    base: payload.baseVersion as number,
    ok: okay,
    sent,
  });
  if (!okay) {
    const actual = db
      .prepare(
        "SELECT version FROM codex_entries WHERE id = ? AND project_id = ?",
      )
      .get(
        payload.entryId as SQLInputValue,
        payload.projectId as SQLInputValue,
      )?.version;
    return {
      ok: false,
      error: `Codex entry '${payload.entryId}' version conflict: expected ${payload.baseVersion} but database has ${actual}`,
    };
  }
  // The production external-write poller excludes these local events by session.
  db.prepare(
    "INSERT INTO change_events(sequence, event_uid, project_id, session_id, domain, op_type, entity_type, entity_id, payload) VALUES (?, ?, ?, ?, 'codex', 'entry.update', 'codex_entry', ?, ?)",
  ).run(
    log.length,
    payload.eventUid as string,
    payload.projectId as string,
    payload.sessionId as string,
    payload.entryId as string,
    JSON.stringify(payload.canonicalPayload),
  );
  afterWrite?.();
  return ok({
    entityId: payload.entryId,
    version: Number(payload.baseVersion) + 1,
    changeEventUid: payload.eventUid,
    maintenanceTransactionId: "transaction",
    undoJournalId: "journal",
  });
}

const row = () =>
  db
    .prepare(
      "SELECT name, type, aliases, readings, excluded_aliases AS excludedAliases, summary, content, notes, version FROM codex_entries WHERE id='entry-1'",
    )
    .get() as Record<string, unknown>;

beforeEach(async () => {
  db = new sqlite.DatabaseSync(":memory:");
  log = [];
  failNextEntryRead = false;
  afterEntryRead = undefined;
  mutations = 0;
  afterWrite = undefined;
  holdReply = undefined;
  summaryReply = undefined;
  summaryRequests = 0;
  candidateEnabled = false;
  previousToasts = new Set(toast.getHistory());
  for (const table of [
    changeEvents,
    codexEntries,
    codexEntryPhases,
    codexTags,
    codexTypes,
    projects,
    projectSettings,
  ] as const) {
    db.exec(
      `CREATE TABLE ${getTableName(table)} (${Object.values(
        getTableColumns(table),
      )
        .map((col) => '"' + col.name + '"')
        .join(",")})`,
    );
  }
  db.exec("CREATE TABLE codex_entry_tags(entry_id, tag_id)");
  insert(projects, {
    id: projectId,
    title: "Current work",
    language: "ja",
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  insert(codexEntries, entry);
  for (const [index, slug] of ["character", "location"].entries()) {
    insert(codexTypes, {
      id: slug,
      slug,
      label: slug,
      color: "#444444",
      sortOrder: index,
      projectId,
      createdAt: timestamp,
    });
  }
  let deletedVersion: number;
  Object.defineProperty(window, "grimodex", {
    configurable: true,
    value: {
      shell: "electron",
      emit: async () => {},
      listen: () => () => {},
      invoke: async (
        command: string,
        args?: {
          sql?: string;
          params?: SQLInputValue[];
          payload?: Record<string, unknown>;
          events?: Append[];
        },
      ) => {
        if (command === "db_execute") {
          if (
            failNextEntryRead &&
            /from "codex_entries"/i.test(args?.sql ?? "")
          ) {
            failNextEntryRead = false;
            return { ok: false, error: "entry read failed after commit" };
          }
          try {
            const statement = db.prepare(args?.sql ?? "");
            const params = args?.params ?? [];
            if (statement.columns().length) {
              const rows = statement.all(...params);
              if (
                afterEntryRead &&
                /from "codex_entries"/i.test(args?.sql ?? "")
              ) {
                const outside = afterEntryRead;
                afterEntryRead = undefined;
                await outside();
              }
              return ok({ rows });
            }
            statement.run(...params);
          } catch (error) {
            if (!String(error).includes("no such table")) throw error;
          }
          return ok({ rows: [] });
        }
        if (command === "extract_codex_candidates")
          return ok(
            candidateEnabled
              ? [
                  {
                    surface: "Rinny",
                    lemma: "Rinny",
                    count: 2,
                    firstSceneId: "scene-1",
                    context: "Rinny went home.",
                  },
                ]
              : [],
          );
        if (["codex_match_text", "editor_sticky_list"].includes(command))
          return ok([]);
        if (command === "narrative_extraction_capture_workspace_binding")
          return ok({ authorityInstanceId: "undo-fixture" });
        if (command === "timelapse_append_batch") {
          return ok({ tailSequence: args!.events!.length });
        }
        if (command === "get_global_settings")
          return ok({ recentWorkspaces: [] });
        if (command === "codex_mutate") mutations++;
        if (command === "codex_update") {
          const wait = holdReply;
          holdReply = undefined;
          const result = codexUpdate(args!.payload!);
          await wait;
          return result;
        }
        if (command === "codex_delete" || command === "codex_create") {
          const { entryId, eventUid, baseVersion, summary } = args!.payload!;
          if (command === "codex_delete") {
            const result = db
              .prepare(
                "DELETE FROM codex_entries WHERE id=? AND project_id=? AND version=?",
              )
              .run(String(entryId), projectId, Number(baseVersion));
            if (!result.changes)
              return { ok: false, error: "version conflict" };
            deletedVersion = Number(baseVersion);
          } else {
            insert(codexEntries, {
              ...entry,
              id: String(entryId),
              summary: summary as string | null,
              version: deletedVersion + 1,
            });
          }
          return ok({
            entityId: entryId,
            version: deletedVersion + 1,
            changeEventUid: eventUid,
            maintenanceTransactionId: "transaction",
            undoJournalId: "journal",
          });
        }
        if (command === "send_chat_message") {
          if (candidateEnabled)
            return ok({
              stopReason: "end_turn",
              blocks: [
                {
                  type: "text",
                  content: JSON.stringify({
                    judgments: [
                      {
                        surface: "Rinny",
                        suggestedType: "character",
                        summary: "",
                        aliasOfId: entry.id,
                      },
                    ],
                  }),
                },
              ],
            });
          summaryRequests++;
          return ok({
            blocks: [{ type: "text", content: await summaryReply }],
            stopReason: "end_turn",
            inputTokens: 1,
            outputTokens: 1,
          });
        }
        return ok();
      },
    },
  });
  useProjectStore.setState({ currentProjectId: projectId });
  useTreeStore.setState({ projectId });
  useSettingsStore.setState({ projectLanguage: "ja" });
  useWorkspaceStore.setState({
    activeWorkspacePath: workspacePath,
    workspaceOpenRevision: 1,
  });
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity({ path: workspacePath, openRevision: 1 });
  useEditorSessionStore.getState().resetForProject();
  useGlobalHistoryStore.getState().clear();
  useExternalWriteStore.setState(useExternalWriteStore.getInitialState());
  useTabStore.setState(useTabStore.getInitialState());
  useCodexStore.setState({ entries: [], selectedEntry: null });
  await startExternalWriteFeed(projectId);
});

afterEach(() => {
  stopExternalWriteFeed();
  discardAllAutoSaves();
  cleanup();
  _resetRetainedEditorRecoveryDraftsForTests();
  usePhaseStore.getState().resetForProject();
  useTreeStore.setState({
    projectId: useTreeStore.getInitialState().projectId,
  });
  useTabStore.setState(useTabStore.getInitialState());
  db.close();
  Reflect.deleteProperty(window, "grimodex");
});

const nameInput = () =>
  screen.getByTestId("codex-detail-name") as HTMLInputElement;
const summaryInput = () =>
  screen.getByTestId("codex-detail-summary") as HTMLTextAreaElement;
const toasts = () =>
  toast
    .getHistory()
    .filter((item) => !previousToasts.has(item))
    .map((item) => ("title" in item ? String(item.title) : null));
const t = (key: string) => i18next.t(key);
const draft = "my draft after undo";
const beforeBody = "stored body";
const getTab = (index: 1 | 2) =>
  document.querySelector<HTMLElement>(`[data-editor-tab-id="entry-${index}"]`);
const host = () =>
  document.querySelector<HTMLElement>('[data-editor-group="0"]')!;
const editorIn = (container: HTMLElement) =>
  container.querySelector<HTMLElement & { editor?: Editor }>(".ProseMirror")
    ?.editor;
const central = () => editorIn(host());
const body = (value: unknown) =>
  JSON.parse(String(value || "{}")).content?.[0]?.content?.[0]?.text ?? "";
const detail = () => screen.getByTestId("codex-detail-content");
const surfaceUI = (surface: Surface) =>
  within(surface === "central" ? host() : detail());
function mount() {
  render(
    <>
      <AppToaster />
      <HistoryButtons />
      <RubyPrompt />
      <SceneEditor />
      <CodexManagementPanel />
    </>,
  );
}

async function click(element: HTMLElement) {
  await act(async () => {
    fireEvent.click(element);
  });
}

async function openDetail(index: 1 | 2) {
  await click(await screen.findByTestId(`codex-entry-entry-${index}`));
  await waitFor(() =>
    expect(nameInput().value).toBe(index === 1 ? entry.name : "Entry Two"),
  );
}

async function openCenter(index: 1 | 2, text = beforeBody) {
  await click(
    within(detail()).getByRole("button", {
      name: t("codex.detail.openInEditor"),
    }),
  );
  await waitFor(
    () => {
      expect(getTab(index)).not.toBeNull();
      expect(central()?.isEditable).toBe(true);
      expect(central()?.getText()).toBe(text);
    },
    { timeout: 5000 },
  );
}

async function changeDetailName(value: string) {
  fireEvent.change(nameInput(), { target: { value } });
  await act(async () => {
    fireEvent.blur(nameInput());
  });
}

async function rename() {
  await changeDetailName("Renamed");
  await waitFor(() => expect(row().name).toBe("Renamed"));
  await waitFor(() =>
    expect(useGlobalHistoryStore.getState().past).toHaveLength(1),
  );
}

async function undo() {
  await click(screen.getByTestId("history-undo"));
  await waitFor(() =>
    expect(useGlobalHistoryStore.getState()).toMatchObject({
      canUndo: false,
      canRedo: true,
      isReplaying: false,
    }),
  );
  expect(row().version).toBe(2);
  expect(log).toHaveLength(2);
}

async function typeEditor(editor: Editor, value: string) {
  expect(editor.isEditable).toBe(true);
  await act(async () => {
    const editable = editor.view.dom;
    editable.focus();
    const paragraph = editable.querySelector("p")!;
    const text = document.createTextNode(value);
    // Simulate the browser's DOM edit. ProseMirror observes it and runs the
    // normal input/update path without dispatching an editor command.
    paragraph.replaceChildren(text);
    document.getSelection()?.collapse(text, text.length);
    fireEvent.input(editable, { inputType: "insertText", data: value });
  });
  await waitFor(() => expect(editor.getText()).toBe(value));
}

type Surface = "central" | "summary" | "content" | "notes";
type Field = Exclude<Surface, "central">;

function fieldOf(surface: Surface): Field {
  return surface === "central" ? "content" : surface;
}

async function changeDetailType(type: string) {
  await click(screen.getByTestId("codex-detail-type"));
  await click(
    within(screen.getByRole("listbox")).getByText(t(`codex.${type}`)),
  );
}

async function addAlias(value: string) {
  await click(screen.getByTestId("aliases-add-button"));
  const input = screen.getByTestId("aliases-input");
  await act(async () => {
    fireEvent.change(input, { target: { value } });
    fireEvent.keyDown(input, { key: "Enter" });
  });
}

async function open(surface: Surface) {
  mount();
  await openDetail(1);
  if (surface === "central") await openCenter(1);
  else await waitFor(() => expect(editorIn(detail())?.isEditable).toBe(true));
}

async function edit(surface: Surface, value = draft) {
  if (surface === "summary") {
    fireEvent.change(summaryInput(), { target: { value } });
  } else if (surface === "central") {
    await typeEditor(central()!, value);
  } else {
    if (surface === "notes")
      await click(screen.getByTestId("detail-tab-research"));
    await waitFor(() => expect(editorIn(detail())?.isEditable).toBe(true));
    await typeEditor(editorIn(detail())!, value);
  }
}

function stored(field: Field) {
  return field === "summary" ? row().summary : body(row()[field]);
}

async function replay(direction: "undo" | "redo") {
  await click(screen.getByTestId(`history-${direction}`));
  expect(useGlobalHistoryStore.getState().isReplaying).toBe(false);
}

function expectSaved(
  start: number,
  base: number,
  sent: Record<string, unknown>,
) {
  expect(log.slice(start)).toEqual([
    { base, ok: true, sent: expect.objectContaining(sent) },
  ]);
  expect(toasts()).toEqual([]);
  expect(screen.queryByTestId("external-edit-conflict")).toBeNull();
}

const cases = (["name", "type"] as const).flatMap((change) =>
  (["undo", "redo"] as const).flatMap((direction) =>
    (["central", "summary", "content", "notes"] as const).map(
      (surface) => [change, direction, surface] as const,
    ),
  ),
);

it.each(cases)(
  "saves %s after %s in %s on the first attempt",
  async (change, direction, surface) => {
    await open(surface);
    if (change === "name") await rename();
    else await changeDetailType("location");
    await undo();
    if (direction === "redo") await replay("redo");
    const prior = row();
    expect(prior.version).toBe(direction === "redo" ? 3 : 2);
    await edit(surface);
    await act(async () => {
      await flushAllAutoSaves();
    });
    const field = fieldOf(surface);
    expect(stored(field)).toBe(draft);
    expect(row()).toMatchObject({ name: prior.name, type: prior.type });
    expectSaved(prior.version as number, prior.version as number, {
      [field]: row()[field],
    });
  },
);

it("accepts a central title and detail name, alias and type after undo, with subsequent replay", async () => {
  await open("central");
  await rename();
  await undo();
  const center = surfaceUI("central");
  await click(center.getByRole("button", { name: entry.name }));
  const title = center.getByDisplayValue(entry.name);
  await act(async () => {
    fireEvent.change(title, { target: { value: "Center name" } });
    fireEvent.keyDown(title, { key: "Enter" });
  });
  expectSaved(2, 2, { name: "Center name" });
  await changeDetailName("Detail name");
  expectSaved(3, 3, { name: "Detail name" });
  await addAlias("Added alias");
  expectSaved(4, 4, { aliases: '["original alias","Added alias"]' });
  await changeDetailType("location");
  expectSaved(5, 5, { type: "location" });
  await replay("undo");
  expect(row().type).toBe("character");
  await replay("undo");
  expect(row().aliases).toBe('["original alias"]');
  await replay("redo");
  expect(row().aliases).toBe('["original alias","Added alias"]');
  await replay("redo");
  expect(row()).toMatchObject({
    name: "Detail name",
    type: "location",
    version: 10,
  });
});

function advanceOutside(patch: "content" | "summary", value: string) {
  db.prepare(
    `UPDATE codex_entries SET ${patch}=?, version=version+1 WHERE id=?`,
  ).run(value, entry.id);
}

async function flush() {
  await act(async () => {
    await flushAllAutoSaves();
  });
}

async function structureAction(
  field: "type" | "readings" | "excludedAliases" | "aliases",
) {
  if (field === "type") return changeDetailType("location");
  if (field === "aliases") return addAlias("undone alias");
  if (field === "excludedAliases")
    await click(screen.getByTestId("detail-tab-tracking"));
  const input =
    field === "readings"
      ? screen.getByTestId("codex-hero-reading-input")
      : (await click(screen.getByTestId("excluded-aliases-add-button")),
        screen.getByTestId("excluded-aliases-input"));
  await act(async () => {
    fireEvent.change(input, { target: { value: "undone value" } });
    if (field === "readings") fireEvent.blur(input);
    else fireEvent.keyDown(input, { key: "Enter" });
  });
}

it.each(["type", "readings", "excludedAliases", "aliases"] as const)(
  "shows the restored %s and preserves it when an alias is added",
  async (field) => {
    await open("summary");
    await structureAction(field);
    expect(row()[field]).not.toBe(entry[field]);
    await undo();
    expect(row()[field]).toBe(entry[field]);
    if (field === "type")
      expect(screen.getByTestId("codex-detail-type")).toHaveTextContent(
        t("codex.character"),
      );
    if (field === "readings")
      expect(screen.getByTestId("codex-hero-reading-input")).toHaveValue(
        "original reading",
      );
    if (field === "excludedAliases") {
      expect(
        screen.getByTestId("excluded-aliases-remove-0"),
      ).toHaveAccessibleName("Remove original exclusion");
      expect(screen.queryByTestId("excluded-aliases-remove-1")).toBeNull();
    }
    if (field === "aliases")
      expect(
        screen.queryByRole("button", { name: "Remove undone alias" }),
      ).toBeNull();
    await addAlias("new alias");
    expect(row()).toMatchObject({
      ...(field === "aliases" ? {} : { [field]: entry[field] }),
      aliases: '["original alias","new alias"]',
      version: 3,
    });
    expectSaved(2, 2, { aliases: '["original alias","new alias"]' });
  },
);

it.each(["name", "aliases", "readings", "summary"] as const)(
  "keeps a pending %s when a structural replay arrives",
  async (field) => {
    await open("summary");
    if (field === "aliases" || field === "readings") {
      await structureAction(field);
    } else await rename();
    if (field === "aliases")
      await click(screen.getByTestId("aliases-add-button"));
    const input =
      field === "name"
        ? nameInput()
        : field === "summary"
          ? summaryInput()
          : screen.getByTestId(
              field === "readings"
                ? "codex-hero-reading-input"
                : "aliases-input",
            );
    fireEvent.change(input, { target: { value: draft } });
    await undo();
    expect(input).toBeInTheDocument();
    expect(input).toHaveValue(draft);
    if (field === "summary") {
      await flush();
      expect(row()).toMatchObject({
        name: entry.name,
        summary: draft,
        version: 3,
      });
      expectSaved(2, 2, { summary: draft });
    } else {
      await act(async () => {
        if (field === "aliases") fireEvent.keyDown(input, { key: "Enter" });
        else fireEvent.blur(input);
      });
      const values = {
        name: draft,
        aliases: JSON.stringify(["original alias", draft]),
        readings: JSON.stringify({ [entry.name]: [draft] }),
      };
      expect(row()).toMatchObject({ [field]: values[field], version: 3 });
      expectSaved(2, 2, { [field]: values[field] });
    }
  },
);

it.each([
  ["central", "content"],
  ["summary", "summary"],
] as const)(
  "does not advance %s after replay writes %s",
  async (surface, field) => {
    mount();
    await openDetail(1);
    const changed =
      field === "content"
        ? entry.content!.replace(beforeBody, "changed body")
        : "changed summary";
    await act(async () => {
      await useCodexStore.getState().update(entry.id, { [field]: changed });
    });
    await act(async () => {
      useCodexStore.getState().setSelectedEntry(null);
    });
    await openDetail(1);
    if (surface === "central") await openCenter(1, "changed body");
    await undo();
    await edit(surface);
    await act(async () => {
      await expect(flushAllAutoSaves()).rejects.toThrow("not persisted");
    });
    expect(log.at(-1)).toMatchObject({ base: 1, ok: false });
    expect(row()).toMatchObject({ [field]: entry[field], version: 2 });
  },
);

it("cannot overwrite restored summary with a delayed generated summary", async () => {
  await useProjectStore.getState().refreshProjects();
  db.prepare(
    "UPDATE codex_entries SET summary='restored summary' WHERE id=?",
  ).run(entry.id);
  mount();
  await openDetail(1);
  await act(async () => {
    await useCodexStore
      .getState()
      .saveTypeAndSummary(entry.id, { type: "character", summary: "" });
  });
  await act(async () => {
    useCodexStore.getState().setSelectedEntry(null);
  });
  await openDetail(1);
  const reply = deferred<string>();
  summaryReply = reply.promise;
  await click(screen.getByTestId("codex-generate-summary"));
  await waitFor(() => expect(summaryRequests).toBe(1));
  await undo();
  await act(async () => {
    reply.resolve("late AI summary");
  });
  await waitFor(() => expect(summaryInput()).toHaveValue("late AI summary"));
  await act(async () => {
    await expect(flushAllAutoSaves()).rejects.toThrow("not persisted");
  });
  expect(row()).toMatchObject({ summary: "restored summary", version: 2 });
  expect(log.at(-1)).toMatchObject({ base: 1, ok: false });
});

it.each(["central", "summary"] as const)(
  "does not adopt an external writer's version in %s",
  async (surface) => {
    await open(surface);
    await rename();
    afterWrite = () => {
      afterWrite = undefined;
      advanceOutside(
        "content",
        entry.content!.replace(beforeBody, "external winner"),
      );
    };
    await replay("undo");
    expect(row().version).toBe(3);
    await edit(surface);
    await act(async () => {
      await expect(flushAllAutoSaves()).rejects.toThrow("not persisted");
    });
    // The notification uses the write receipt (2), even though the store read 3.
    expect(log.at(-1)).toMatchObject({ base: 2, ok: false });
    expect(stored("content")).toBe("external winner");
  },
);

it("can save after a central write arrived before the replay reply", async () => {
  await open("central");
  await rename();
  const reply = deferred<void>();
  holdReply = reply.promise;
  await click(screen.getByTestId("history-undo"));
  expect(row().version).toBe(2);
  expect(useGlobalHistoryStore.getState().isReplaying).toBe(true);
  await edit("central", "draft during replay");
  await act(async () => {
    await expect(flushAllAutoSaves()).rejects.toThrow("not persisted");
  });
  expect(log.at(-1)).toMatchObject({ base: 1, ok: false });
  await act(async () => {
    reply.resolve();
  });
  expect(useGlobalHistoryStore.getState().isReplaying).toBe(false);
  await edit("central");
  await flush();
  expect(log.at(-1)).toMatchObject({ base: 2, ok: true });
  expect(stored("content")).toBe(draft);
});

it("saves the text typed while the replay reply was pending, with no banner and no new typing", async () => {
  await open("central");
  await rename();
  const reply = deferred<void>();
  holdReply = reply.promise;
  await click(screen.getByTestId("history-undo"));
  expect(row().version).toBe(2);
  await edit("central", "draft during replay");
  await act(async () => {
    await expect(flushAllAutoSaves()).rejects.toThrow("not persisted");
  });
  expect(log.at(-1)).toMatchObject({ base: 1, ok: false });
  expect(useExternalWriteStore.getState().conflicts).toEqual([]);
  expect(screen.queryByTestId("external-edit-conflict")).toBeNull();
  await act(async () => {
    reply.resolve();
  });
  expect(useGlobalHistoryStore.getState().isReplaying).toBe(false);
  await flush();
  expect(log.at(-1)).toMatchObject({ base: 2, ok: true });
  expect(stored("content")).toBe("draft during replay");
  expect(useExternalWriteStore.getState().conflicts).toEqual([]);
});

it("can save after undo, redo, and undo in succession", async () => {
  await open("central");
  await rename();
  await undo();
  await replay("redo");
  await replay("undo");
  expect(row()).toMatchObject({ name: entry.name, version: 4 });
  await edit("central");
  await flush();
  expectSaved(4, 4, { content: row().content });
});

it.each(["type form", "ruby registration"] as const)(
  "announces undo and redo from %s to the open renderers",
  async (operation) => {
    mount();
    await openDetail(1);
    await act(async () => {
      const store = useCodexStore.getState();
      const saved =
        operation === "type form"
          ? await store.saveTypeAndSummary(entry.id, {
              type: "location",
              summary: "",
            })
          : await store.registerRubyReading(
              entry.id,
              "original alias",
              "ruby reading",
            );
      expect(saved).toBe(true);
      store.setSelectedEntry(null);
    });
    await openDetail(1);
    await openCenter(1);
    await undo();
    if (operation === "type form")
      expect(screen.getByTestId("codex-detail-type")).toHaveTextContent(
        t("codex.character"),
      );
    else expect(row().readings).toBe(entry.readings);
    await replay("redo");
    await edit("summary");
    await flush();
    expectSaved(3, 3, { summary: draft });
    await edit("central", "central draft");
    await flush();
    expectSaved(4, 4, { content: row().content });
  },
);

it("keeps the input of a Tracking reading whose alias is removed by undo", async () => {
  await open("summary");
  await addAlias("alias being undone");
  await click(screen.getByTestId("detail-tab-tracking"));
  await click(screen.getByTestId("reading-2-add-button"));
  const input = screen.getByTestId("reading-2-input");
  fireEvent.change(input, { target: { value: "typing a reading" } });
  await undo();
  expect(input).toBeInTheDocument();
  expect(input).toHaveValue("typing a reading");
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.queryByTestId("reading-2-input")).toBeNull();
  expect(screen.queryByTestId("reading-2-add-button")).toBeNull();
  expect(row().aliases).toBe(entry.aliases);
});

it("restores an originally empty alias list before the next alias is saved", async () => {
  db.prepare("UPDATE codex_entries SET aliases=NULL WHERE id=?").run(entry.id);
  await open("summary");
  await addAlias("only alias");
  await undo();
  expect(row().aliases).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Remove only alias" }),
  ).toBeNull();
  await addAlias("first remaining alias");
  expectSaved(2, 2, { aliases: '["first remaining alias"]' });
});

function RubyPrompt() {
  const prompt = useCodexReadingRegistrationPrompt();
  return (
    <button onClick={() => prompt("original alias", "aruyomi")}>
      Prompt reading
    </button>
  );
}

function OtherEditor() {
  const ref = useRef<HTMLDivElement>(null);
  const editor = useEditor({
    extensions: [StarterKit],
    content: `<p>${entry.name}</p>`,
  });
  return (
    <div ref={ref} data-testid="other-editor">
      <EditorContent editor={editor} />
      <EditorContextMenu editor={editor} containerRef={ref} />
    </div>
  );
}

const listName = "List rename";

async function listWrite(field: "name" | "type") {
  fireEvent.contextMenu(screen.getByTestId("codex-entry-entry-1"));
  await click(
    screen.getByTestId(
      field === "name"
        ? "entry-context-menu-rename"
        : "entry-context-menu-change-type",
    ),
  );
  if (field === "type") {
    await click(screen.getByTestId("entry-context-menu-type-location"));
    return;
  }
  const input = within(
    screen.getByTestId("codex-list-panel"),
  ).getByDisplayValue(entry.name);
  fireEvent.change(input, { target: { value: listName } });
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
}

const outsideWrites = {
  name: () => listWrite("name"),
  type: () => listWrite("type"),
  aliases: async () => {
    await useProjectStore.getState().refreshProjects();
    const toggle = await screen.findByTestId("codex-candidates-toggle");
    await click(toggle);
    const report = within(toggle.parentElement!);
    await click(report.getByTestId("codex-candidates-judge"));
    await click(await report.findByTestId("codex-candidates-register-alias"));
  },
  excludedAliases: async () => {
    const other = render(<OtherEditor />);
    const container = other.getByTestId("other-editor");
    await waitFor(() => expect(editorIn(container)).toBeDefined());
    const editor = editorIn(container)!;
    act(() => {
      editor.commands.setTextSelection({ from: 1, to: 1 + entry.name.length });
    });
    fireEvent.contextMenu(editor.view.dom, { clientX: 20, clientY: 20 });
    await click(
      await screen.findByText(
        i18next.t("editor.contextMenu.registerAsExcludedAlias", {
          name: entry.name,
        }),
      ),
    );
    other.unmount();
  },
  readings: async () => {
    await click(screen.getByRole("button", { name: "Prompt reading" }));
    await click(
      await screen.findByRole("button", {
        name: t("editor.toolbar.codexReadingPromptRegister"),
      }),
    );
  },
};

type OutsideField = keyof typeof outsideWrites;
const outsideFields = Object.keys(outsideWrites) as OutsideField[];

const outsideValues = {
  name: listName,
  type: "location",
  aliases: '["original alias","Rinny"]',
  excludedAliases: '["original exclusion","Entry One"]',
  readings: '{"Entry One":["original reading"],"original alias":["aruyomi"]}',
};

async function applyOutsideWrite(field: OutsideField, version = 1) {
  await outsideWrites[field]();
  await waitFor(() =>
    expect(row()).toMatchObject({ [field]: outsideValues[field], version }),
  );
}

async function openTitle(view = within(host()), name = String(row().name)) {
  await click(view.getByRole("button", { name }));
  return view.getByRole("textbox", { name: "" }) as HTMLInputElement;
}

async function submitTitle(input: HTMLInputElement, value: string) {
  await act(async () => {
    fireEvent.change(input, { target: { value } });
    fireEvent.keyDown(input, { key: "Enter" });
  });
}

const outsideSaveCases = outsideFields.flatMap((field) =>
  (["central", "title", "summary", "content", "notes"] as const).map(
    (surface) => [field, surface] as const,
  ),
);

it.each(outsideSaveCases)(
  "an unversioned %s write leaves %s able to save once",
  async (field, surface) => {
    candidateEnabled = field === "aliases";
    await open(surface === "title" ? "central" : surface);
    await applyOutsideWrite(field);
    if (surface === "title") await submitTitle(await openTitle(), draft);
    else {
      await edit(surface);
      await flush();
      expect(stored(fieldOf(surface))).toBe(draft);
    }
    const saved = surface === "title" ? "name" : fieldOf(surface);
    expect(log.slice(1)).toEqual([
      {
        base: 1,
        ok: true,
        sent: expect.objectContaining({ [saved]: row()[saved] }),
      },
    ]);
    expect(row().version).toBe(2);
    if (field !== saved) expect(row()[field]).toBe(outsideValues[field]);
    expect(screen.queryByTestId("external-edit-conflict")).toBeNull();
  },
);

it.each(outsideFields)(
  "an unversioned %s write refreshes detail and a later alias extends the saved list",
  async (field) => {
    candidateEnabled = field === "aliases";
    await open("central");
    await applyOutsideWrite(field);
    if (field === "name") {
      expect(
        within(host()).getByRole("button", { name: listName }),
      ).toBeInTheDocument();
      const title = await openTitle();
      expect(title).toHaveValue(listName);
      await act(async () => {
        fireEvent.blur(title);
      });
      expect(
        within(host()).getByRole("button", { name: listName }),
      ).toBeInTheDocument();
      expect(nameInput()).toHaveValue(listName);
      expect(log).toHaveLength(1);
    }
    if (field === "type")
      expect(screen.getByTestId("codex-detail-type")).toHaveTextContent(
        t("codex.location"),
      );
    if (field === "aliases")
      expect(
        screen.getByRole("button", { name: "Remove Rinny" }),
      ).toBeInTheDocument();
    if (field === "readings" || field === "excludedAliases") {
      await click(screen.getByTestId("detail-tab-tracking"));
      expect(
        screen.getByRole("button", {
          name: field === "readings" ? "Remove aruyomi" : "Remove Entry One",
        }),
      ).toBeInTheDocument();
    }
    const aliases = JSON.parse(String(row().aliases)) as string[];
    await addAlias("added afterwards");
    expect(row()).toMatchObject({
      aliases: JSON.stringify([...aliases, "added afterwards"]),
      version: 2,
    });
    if (field !== "aliases") expect(row()[field]).toBe(outsideValues[field]);
  },
);

it.each([
  "central",
  "title",
  "name",
  "aliases",
  "readings",
  "summary",
] as const)("an unversioned write preserves a draft in %s", async (field) => {
  await open("central");
  if (field === "aliases")
    await click(screen.getByTestId("aliases-add-button"));
  const input =
    field === "central"
      ? null
      : field === "title"
        ? await openTitle()
        : field === "name"
          ? nameInput()
          : field === "summary"
            ? summaryInput()
            : screen.getByTestId(
                field === "aliases"
                  ? "aliases-input"
                  : "codex-hero-reading-input",
              );
  if (input) fireEvent.change(input, { target: { value: draft } });
  else await edit("central");
  const operation = field === "title" || field === "aliases" ? "type" : "name";
  await applyOutsideWrite(operation);
  if (input) expect(input).toHaveValue(draft);
  else expect(central()?.getText()).toBe(draft);
  if (field === "central" || field === "summary") {
    await flush();
    expect(stored(fieldOf(field))).toBe(draft);
  } else {
    await act(async () => {
      if (field === "title" || field === "aliases")
        fireEvent.keyDown(input!, { key: "Enter" });
      else fireEvent.blur(input!);
    });
    const patchField = field === "title" ? "name" : field;
    expect(log.at(-1)).toMatchObject({ base: 1, ok: true });
    expect(row()[patchField]).toContain(draft);
    if (field === "readings")
      expect(JSON.parse(String(row().readings))[listName]).toEqual([draft]);
  }
  expect(row().version).toBe(2);
});

it.each(["central", "summary"] as const)(
  "an unversioned list write leaves the external body protected in %s",
  async (surface) => {
    await open(surface);
    advanceOutside(
      "content",
      entry.content!.replace(beforeBody, "external body"),
    );
    await applyOutsideWrite("name", 2);
    await edit(surface);
    await act(async () => {
      await expect(flushAllAutoSaves()).rejects.toThrow("not persisted");
    });
    expect(log).toMatchObject([
      { base: 1, ok: true },
      { base: 0, ok: false },
    ]);
    expect(row().version).toBe(2);
    expect(stored("content")).toBe("external body");
  },
);

it("an unversioned phase title save advances a dirty base editor and the detail form", async () => {
  insert(codexEntryPhases, {
    id: "phase-1",
    entryId: entry.id,
    label: "First stage",
    anchorNodeId: "scene-1",
    version: 9,
    contentOverride: entry.content!.replace(beforeBody, "phase body"),
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  await open("central");
  act(() => {
    usePhaseStore.setState({
      sceneTimeIndex: buildSceneTimeIndex([
        {
          id: "scene-1",
          nodeType: "scene",
          parentId: null,
          sortOrder: "a0",
        } as never,
      ]),
      resolutionMode: "reading",
    });
  });
  const phase = render(
    <EditorPane
      nodeId={entry.id}
      contentType="codex"
      groupIndex={1}
      onFocus={() => {}}
      phaseIdOverride="phase-1"
    />,
  );
  await waitFor(() =>
    expect(editorIn(phase.container)?.getText()).toBe("phase body"),
  );
  await edit("central");
  await submitTitle(await openTitle(within(phase.container)), "Stage title");
  expect(row()).toMatchObject({ name: "Stage title", version: 1 });
  await flush();
  expect(stored("content")).toBe(draft);
  await edit("summary", "Saved summary");
  await flush();
  expect(row()).toMatchObject({
    version: 3,
    name: "Stage title",
    summary: "Saved summary",
  });
  expect(log).toMatchObject([
    { base: 0, ok: true },
    { base: 1, ok: true },
    { base: 2, ok: true },
  ]);
  expect(
    db
      .prepare("SELECT version FROM codex_entry_phases WHERE id='phase-1'")
      .get()?.version,
  ).toBe(9);
});

it("an unversioned rename updates a clean title already being displayed", async () => {
  await open("central");
  const input = await openTitle();
  await act(async () => {
    await useCodexStore.getState().update(entry.id, { name: listName });
  });
  expect(input).toHaveValue(listName);
  await act(async () => {
    fireEvent.blur(input);
  });
  expect(
    within(host()).getByRole("button", { name: listName }),
  ).toBeInTheDocument();
  expect(row()).toMatchObject({ name: listName, version: 1 });
  expect(log).toHaveLength(1);
});

async function reopenDetail(name: string) {
  await act(async () => {
    useCodexStore.getState().setSelectedEntry(null);
  });
  expect(screen.queryByTestId("codex-detail-content")).toBeNull();
  await click(screen.getByTestId("codex-entry-entry-1"));
  await waitFor(() => expect(nameInput()).toHaveValue(name));
}

it("keeps the adopted alias when another alias is queued behind a detail type write", async () => {
  candidateEnabled = true;
  await open("central");

  const typeReply = deferred<void>();
  holdReply = typeReply.promise;
  await changeDetailType("location");
  expect(log).toMatchObject([
    { base: 0, ok: true, sent: { type: "location" } },
  ]);
  await addAlias("queued alias");
  expect(log).toHaveLength(1);

  const candidateReply = deferred<void>();
  holdReply = candidateReply.promise;
  await outsideWrites.aliases();
  expect(row()).toMatchObject({ aliases: outsideValues.aliases, version: 2 });

  await act(async () => {
    // The detail type receipt completes first. The candidate receipt then
    // reaches the detail before its queued alias patch can start.
    typeReply.resolve();
    for (let i = 0; i < 4; i++) await Promise.resolve();
    candidateReply.resolve();
  });

  expect(row()).toMatchObject({ aliases: outsideValues.aliases, version: 2 });
  expect(log.at(-1)).toMatchObject({
    base: 1,
    ok: false,
    sent: { aliases: '["original alias","queued alias"]' },
  });
  expect(
    screen.getByRole("button", { name: "Remove queued alias" }),
  ).toBeVisible();
  expect(toasts()).toContain(t("codex.store.editConflict"));
  const count = log.length;
  await edit("central", "central body after the candidate write");
  await flush();
  expect(log.slice(count)).toMatchObject([{ base: 2, ok: true }]);
  expect(stored("content")).toBe("central body after the candidate write");

  await reopenDetail(entry.name);
  expect(screen.getByRole("button", { name: "Remove Rinny" })).toBeVisible();
  await addAlias("queued alias");
  expect(row()).toMatchObject({
    aliases: '["original alias","Rinny","queued alias"]',
    version: 4,
  });
});

it("keeps a list rename when Escape restores the focused detail name", async () => {
  await open("central");
  const renameReply = deferred<void>();
  holdReply = renameReply.promise;
  await outsideWrites.name();
  expect(row()).toMatchObject({ name: listName, version: 1 });
  const input = nameInput();
  act(() => input.focus());
  expect(input).toHaveFocus();
  await act(async () => renameReply.resolve());
  expect(input).toHaveFocus();

  await act(async () => {
    fireEvent.keyDown(input, { key: "Escape" });
  });
  await act(async () => {
    input.focus();
    input.blur();
  });
  expect(row()).toMatchObject({ name: listName, version: 1 });
  expect(log.at(-1)).toMatchObject({
    base: 0,
    ok: false,
    sent: { name: entry.name },
  });
  expect(input).toHaveValue(entry.name);
  expect(toasts()).toContain(t("codex.store.editConflict"));

  const count = log.length;
  await edit("central", "central body after the list rename");
  await flush();
  expect(log.slice(count)).toMatchObject([{ base: 1, ok: true }]);

  await reopenDetail(listName);
  await changeDetailName("Name after reopening");
  expect(row()).toMatchObject({ name: "Name after reopening", version: 3 });
});

describe("Base 概要", () => {
  beforeEach(() => {
    // 前の改名試験の確認ダイアログが、次のパネルを aria-hidden にしないようにする。
    useRenamePropagationStore.getState().close();
  });

  const key = { kind: "codex", id: entry.id, phaseId: null } as const;
  const marked = (text: string, source = "ai") =>
    JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text,
              marks: [{ type: "authorship", attrs: { source } }],
            },
          ],
        },
      ],
    });
  const dirty = () => useEditorSessionStore.getState().isDocumentDirty(key);
  const feed = () =>
    db
      .prepare("SELECT payload FROM change_events ORDER BY sequence")
      .all()
      .map(({ payload }) => JSON.parse(String(payload)));

  function seed(summary: string, version = 0) {
    db.prepare("UPDATE codex_entries SET summary=?, version=? WHERE id=?").run(
      summary,
      version,
      entry.id,
    );
    const initial = { ...entry, summary, version };
    useCodexStore.setState({ entries: [initial], selectedEntry: initial });
    return initial;
  }

  function show(summary: string, version = 0) {
    const initial = seed(summary, version);
    const panel = (center: "mounted" | "none") => (
      <CodexDetailContent entry={initial} center={center} onDelete={vi.fn()} />
    );
    const view = render(panel("none"));
    return { ...view, panel };
  }

  function expectStored(summary: string, version: number) {
    expect(row()).toMatchObject({ summary, version });
    const { selectedEntry, entries } = useCodexStore.getState();
    expect(selectedEntry).toMatchObject({ summary, version });
    expect(entries[0]).toMatchObject({ summary, version });
    expect(dirty()).toBe(false);
    expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("T1 他欄だけの保存では概要の mark と生値を残し、版は他欄の分だけ進む", async () => {
    const raw = marked("甲");
    show(raw);
    await changeDetailType("location");
    await flush();
    expectStored(raw, 1);
    expect(log).toEqual([{ base: 0, ok: true, sent: { type: "location" } }]);
    expect(feed()).toEqual([{ fields: ["type"] }]);
    expect(summaryInput()).toHaveValue("甲");
  });

  for (const format of ["P", "D"]) {
    for (const same of [true, false]) {
      const cell = `${format}${same ? "=" : "≠"}`;
      it.each(["自動", "明示", "離脱", "改名"])(
        `${format === "D" ? "T2" : "T3"}%s${cell} 入力を戻した時だけ省く`,
        async (route) => {
          const index = vi.spyOn(scheduler, "scheduleCodexIndex");
          const raw = format === "D" ? marked("A\r\nB\rC") : "A";
          const original = format === "D" ? "A\nB\nC" : "A";
          const changed = " B ";
          const view = show(raw);
          if (route === "自動") vi.useFakeTimers();
          await edit("summary", changed);
          if (same) await edit("summary", original);
          expect(dirty()).toBe(true);
          if (route === "自動")
            await act(() => vi.advanceTimersByTimeAsync(1001));
          if (route === "明示") await flush();
          if (route === "離脱") await act(async () => view.unmount());
          if (route === "改名") await changeDetailName("別名");

          const rename = Number(route === "改名");
          const writes = rename + Number(!same);
          expectStored(same ? raw : changed, writes);
          expect(log).toHaveLength(writes);
          expect(log.filter(({ sent }) => "summary" in sent)).toEqual(
            same
              ? []
              : [{ base: rename, ok: true, sent: { summary: changed } }],
          );
          expect(feed()).toHaveLength(writes);
          expect(index).toHaveBeenCalledTimes(writes);
          expect(useGlobalHistoryStore.getState().past).toHaveLength(rename);
        },
      );

      it(`T7${cell} 生成結果の CRLF は比較だけ LF に揃える`, async () => {
        await useProjectStore.getState().refreshProjects();
        const raw = format === "D" ? marked("A\nB") : "A\nB";
        const generated = same ? "A\r\nB" : "A\r\nC";
        show(raw);
        await edit("summary", "");
        summaryReply = Promise.resolve(generated);
        await click(screen.getByTestId("codex-generate-summary"));
        await waitFor(() =>
          expect(summaryInput().value.replace(/\r\n/g, "\n")).toBe(
            same ? "A\nB" : "A\nC",
          ),
        );
        expect(summaryRequests).toBe(1);
        await flush();
        expectStored(same ? raw : generated, Number(!same));
        expect(log).toHaveLength(Number(!same));
      });
    }

    it.each(["初期", "再読", "中央"])(
      `T4/T5 %s${format} 編集・preview・Timeline に一度だけ平文化し、土台も替える`,
      async (route) => {
        const plain = format === "D" ? '{"type":"doc"}' : "<甲>\n乙";
        const raw = format === "D" ? marked(plain) : "<甲>\r\n乙";
        // Phase が 0 件の Timeline は空状態だけで、Base の表示欄がない。
        insert(codexEntryPhases, {
          id: "phase-1",
          entryId: entry.id,
          label: "段階",
          version: 0,
          createdAt: timestamp,
          updatedAt: timestamp,
        });
        const { panel, rerender } = show(route === "初期" ? raw : "A");
        if (route !== "初期") {
          advanceOutside("summary", raw);
          if (route === "再読") {
            await edit("summary", "未保存");
            await act(async () =>
              useExternalWriteStore.getState().bumpReloadNonce(key),
            );
            await click(screen.getByTestId("external-edit-reload"));
          } else {
            rerender(panel("mounted"));
            rerender(panel("none"));
          }
        }
        await waitFor(() => expect(summaryInput()).toHaveValue(plain));
        act(() =>
          useCodexStore.getState().setPreviewPhase(entry.id, "__base__"),
        );
        expect(summaryInput().readOnly).toBe(true);
        expect(summaryInput()).toHaveValue(plain);
        await click(screen.getByTestId("detail-tab-timeline"));
        expect(
          within(detail()).getByText(plain, { normalizer: (s) => s }),
        ).toBeVisible();
        await click(screen.getByTestId("detail-tab-details"));
        await edit("summary", "仮");
        await edit("summary", plain);
        await flush();
        const base = Number(route !== "初期");
        expect(row()).toMatchObject({ summary: raw, version: base });
        expect(dirty()).toBe(false);
        expect(log).toHaveLength(0);
        await edit("summary", "A");
        await flush();
        expectStored("A", base + 1);
        expectSaved(0, base, { summary: "A" });
      },
    );
  }

  function conflict() {
    act(() =>
      useExternalWriteStore.getState().pushConflict({
        documentKey: key,
        sceneId: entry.id,
        domain: "codex",
        opType: "codex.update",
        entityId: entry.id,
      }),
    );
  }

  function failReadAfterWrite() {
    afterWrite = () => {
      afterWrite = undefined;
      failNextEntryRead = true;
    };
  }

  async function refused() {
    await act(async () => {
      await expect(flushAllAutoSaves()).rejects.toThrow("not persisted");
    });
    expect(dirty()).toBe(true);
    expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
  }

  it("B3-T1 再取得だけ失敗した後の A は旧版で拒否され未保存のまま", async () => {
    show("A");
    await edit("summary", "B");
    failReadAfterWrite();
    await refused();
    expect(log).toEqual([{ base: 0, ok: true, sent: { summary: "B" } }]);
    expect(toasts()).toContain(t("codex.store.updateFailed"));
    await edit("summary", "A");
    await refused();
    expect(log.slice(1)).toEqual([
      { base: 0, ok: false, sent: { summary: "A" } },
    ]);
    expect(toasts()).toContain(t("codex.store.editConflict"));
    expect(summaryInput()).toHaveValue("A");
    expect(row()).toMatchObject({ summary: "B", version: 1 });
    expect(useCodexStore.getState().selectedEntry).toMatchObject({
      summary: "A",
      version: 0,
    });
  });

  it.each(["none", "mounted"] as const)(
    "B3-T2 保持の前に戻した概要の mark を残す（%s）",
    async (center) => {
      const raw = marked("A");
      const view = show(raw);
      view.rerender(view.panel(center));
      await edit("summary", "B");
      await edit("summary", "A");
      advanceOutside("content", entry.content!);
      conflict();
      await click(screen.getByTestId("external-edit-keep"));
      await flush();
      expectStored(raw, 1);
      expect(log).toEqual([]);
      expect(toasts()).toEqual([]);
    },
  );

  it("B3-T2 中央の保持で構造再送中に A に戻し、外で C が先行したら拒否", async () => {
    const raw = marked("A");
    const view = show(raw);
    view.rerender(view.panel("mounted"));
    advanceOutside("content", entry.content!);
    await changeDetailType("location");
    await edit("summary", "B");
    conflict();
    const structure = deferred<void>();
    holdReply = structure.promise;
    await click(screen.getByTestId("external-edit-keep"));
    expect(row()).toMatchObject({ type: "location", version: 2 });
    await edit("summary", "A");
    // 構造更新の再読で A/2 を得た直後、概要の直送より先に C/3 が入る。
    afterEntryRead = () => advanceOutside("summary", marked("C"));
    await act(async () => structure.resolve());
    expect(row()).toMatchObject({ summary: marked("C"), version: 3 });
    expect(dirty()).toBe(true);
    expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
    expect(summaryInput()).toHaveValue("A");
    expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
    expect(log.slice(2)).toEqual([
      { base: 2, ok: false, sent: { summary: "A" } },
    ]);
    expect(useCodexStore.getState().selectedEntry).toMatchObject({
      summary: raw,
      version: 2,
    });
  });

  it.each([false, true])(
    "B3-T3 同値なら行を替えず、通知せず dirty を解く（外のメモ=%s）",
    async (stale) => {
      const raw = marked("A");
      const announce = vi.spyOn(registry, "announcePersistedBinding");
      show(raw, 1);
      const before = useCodexStore.getState();
      if (stale) db.exec("UPDATE codex_entries SET notes='outside', version=2");
      await edit("summary", "B");
      await edit("summary", "A");
      expect(dirty()).toBe(true);
      await flush();
      expect(row()).toMatchObject({ summary: raw, version: stale ? 2 : 1 });
      expect(log).toEqual([]);
      expect(mutations).toBe(0);
      expect(feed()).toEqual([]);
      expect(useGlobalHistoryStore.getState().past).toEqual([]);
      const { entries, selectedEntry } = useCodexStore.getState();
      expect(entries).toBe(before.entries);
      expect(selectedEntry).toBe(before.selectedEntry);
      expect(before.selectedEntry).toMatchObject({ summary: raw, version: 1 });
      expect(dirty()).toBe(false);
      expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
      expect(toasts()).toEqual([]);
      expect(announce).not.toHaveBeenCalled();
      if (stale) {
        await edit("notes", "新メモ");
        await refused();
        expect(log).toMatchObject([{ base: 1, ok: false }]);
        expect(row()).toMatchObject({
          summary: raw,
          notes: "outside",
          version: 2,
        });
        expect(toasts()).toContain(t("codex.store.editConflict"));
      }
    },
  );

  it("B3-T3-b 文書に見える入力も平文で比べ、外の版でなく基準版を返す", async () => {
    const plain = '{"type":"doc"}';
    const raw = marked(plain);
    const old = seed(raw, 1);
    const before = useCodexStore.getState();
    db.exec("UPDATE codex_entries SET notes='outside', version=2");
    const saved = await before.updateText(
      entry.id,
      { summary: plain },
      {
        baseVersion: 1,
        skipUnchangedSummary: true,
      },
    );
    expect(saved).toEqual({ persisted: true, skipped: true, version: 1 });
    expect(row()).toMatchObject({ summary: raw, notes: "outside", version: 2 });
    const { entries, selectedEntry } = useCodexStore.getState();
    expect(entries).toBe(before.entries);
    expect(entries[0]).toBe(old);
    expect(selectedEntry).toBe(old);
    expect(old).not.toHaveProperty("__skippedKeys");
    expect(old).not.toHaveProperty("__writtenVersion");
    expect(writtenVersionOf(old)).toBe(1);
    expect(log).toEqual([]);
    expect(toasts()).toEqual([]);
  });

  it("B3-T4 同値の概要とメモを一緒に渡すとメモだけ保存し、再 index しない", async () => {
    const raw = marked("A");
    seed(raw);
    const index = vi.spyOn(scheduler, "scheduleCodexIndex");
    const patch = { summary: "A", notes: "新メモ" };
    const saved = await useCodexStore.getState().updateText(entry.id, patch, {
      baseVersion: 0,
      skipUnchangedSummary: true,
    });
    expect(saved).toEqual({ persisted: true, version: 1 });
    expectStored(raw, 1);
    expect(row().notes).toBe("新メモ");
    expect(patch.summary).toBe("A");
    expect(log).toEqual([{ base: 0, ok: true, sent: { notes: "新メモ" } }]);
    expect(feed()).toEqual([{ fields: ["notes"] }]);
    expect(index).not.toHaveBeenCalled();
    const updated = useCodexStore.getState().selectedEntry!;
    expect(updated).toHaveProperty("__skippedKeys", ["summary"]);
    expect({ ...updated }).not.toHaveProperty("__skippedKeys");
  });

  it("B3-T5 異なる平文なら保存し mark 付きの行との差を平文で残す", async () => {
    show(marked("B"));
    await edit("summary", "A");
    await flush();
    expectStored("A", 1);
    expectSaved(0, 0, { summary: "A" });
    expect(feed()).toEqual([
      {
        fields: ["summary"],
        diffs: {
          summary: {
            segments: [
              [-1, "B"],
              [1, "A"],
            ],
          },
        },
      },
    ]);
  });

  it("B3-T5 CRLF と CR の平文は LF 入力と同値で、版も receipt も作らない", async () => {
    const raw = "A\r\nB\rC";
    seed(raw, 1);
    const result = await updateCodexEntry(
      projectId,
      entry.id,
      {
        summary: "A\nB\nC",
        notes: undefined,
      },
      { baseVersion: 1, skipUnchangedSummary: true },
    );
    expect(result).toMatchObject({ summary: raw, version: 1 });
    expect(writtenVersionOf(result!)).toBe(1);
    expect(result).not.toHaveProperty("__writeReceipt");
    expect(result).toHaveProperty("__skippedKeys", ["summary"]);
    expect(JSON.stringify(result)).not.toContain("__skippedKeys");
    expectStored(raw, 1);
    expect(log).toEqual([]);
    expect(mutations).toBe(0);
  });

  it("B3-T6 印のない直接更新は同じ平文でも書く", async () => {
    const raw = marked("A");
    seed(raw);
    const result = await updateCodexEntry(projectId, entry.id, {
      summary: "A",
    });
    expect(result).toMatchObject({ summary: "A", version: 1 });
    expect(result).toHaveProperty("__writeReceipt");
    expect(row()).toMatchObject({ summary: "A", version: 1 });
    expectSaved(0, 0, { summary: "A" });
    expect(feed()).toEqual([{ fields: ["summary"] }]);
    expect(useCodexStore.getState().selectedEntry?.summary).toBe(raw);
  });

  it.each([true, false])(
    "B3-T7 現在行の読取直後に外の書込みが先行する（同値=%s）",
    async (same) => {
      const raw = marked("A");
      show(raw, 1);
      await edit("summary", "B");
      if (same) await edit("summary", "A");
      afterEntryRead = () => advanceOutside("summary", marked("C"));
      if (same) {
        await flush();
        expect(dirty()).toBe(false);
        expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
        expect(log).toEqual([]);
        expect(toasts()).toEqual([]);
      } else {
        await refused();
        expect(log).toEqual([{ base: 1, ok: false, sent: { summary: "B" } }]);
        expect(toasts()).toContain(t("codex.store.editConflict"));
      }
      expect(row()).toMatchObject({ summary: marked("C"), version: 2 });
      expect(useCodexStore.getState().selectedEntry).toMatchObject({
        summary: raw,
        version: 1,
      });
      expect(feed()).toEqual([]);
    },
  );

  it("B3-T9 B の離脱保存が確定し再取得だけ失敗、古い一覧から復帰して A に戻す", async () => {
    const view = show("A");
    await edit("summary", "B");
    failReadAfterWrite();
    await act(async () => view.unmount());
    expect(row()).toMatchObject({ summary: "B", version: 1 });
    expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
    const stale = useCodexStore.getState().entries[0]!;
    expect(stale).toMatchObject({ summary: "A", version: 0 });
    await act(async () => {
      render(<CodexDetailContent entry={stale} onDelete={vi.fn()} />);
    });
    expect(summaryInput()).toHaveValue("B");
    await edit("summary", "A");
    await refused();
    expect(summaryInput()).toHaveValue("A");
    expect(log).toEqual([
      { base: 0, ok: true, sent: { summary: "B" } },
      { base: 0, ok: false, sent: { summary: "A" } },
    ]);
    expect(toasts()).toContain(t("codex.store.editConflict"));
    expect(row()).toMatchObject({ summary: "B", version: 1 });
    expect(useCodexStore.getState().entries[0]).toBe(stale);
    expect(useCodexStore.getState().selectedEntry).toBe(stale);
  });

  it.each(["none", "mounted"] as const)(
    "B3-T10 SELECT 失敗後に A に戻してメモを保持しても外の C を上書きしない（%s）",
    async (center) => {
      const view = show(marked("A"), 1);
      view.rerender(view.panel(center));
      await edit("summary", "B");
      failNextEntryRead = true;
      await refused();
      expect(log).toEqual([]);
      expect(toasts()).toContain(t("codex.store.updateFailed"));
      await edit("summary", "A");
      await edit("notes", "メモ");
      advanceOutside("summary", marked("C"));
      conflict();
      await click(screen.getByTestId("external-edit-keep"));
      await flush();
      expectStored(marked("C"), 3);
      expect(stored("notes")).toBe("メモ");
      expect(log).toEqual([
        { base: 2, ok: true, sent: { notes: row().notes } },
      ]);
      expect(feed()).toEqual([{ fields: ["notes"] }]);
    },
  );

  it("B3-T11 Phase が継承する Base を元に戻しても mark と継承を残す", async () => {
    insert(codexEntryPhases, {
      id: "phase-1",
      entryId: entry.id,
      label: "段階",
      summaryOverride: null,
      version: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    await usePhaseStore.getState().loadPhasesForEntry(entry.id);
    const update = vi.spyOn(usePhaseStore.getState(), "updatePhase");
    const raw = marked("A");
    show(raw);
    await edit("summary", "B");
    await edit("summary", "A");
    await flush();
    expectStored(raw, 0);
    expect(log).toEqual([]);
    expect(mutations).toBe(0);
    expect(update).not.toHaveBeenCalled();
    expect(usePhaseStore.getState().phasesByEntry[entry.id]).toMatchObject([
      { summaryOverride: null, version: 0 },
    ]);
    expect(useGlobalHistoryStore.getState().past).toEqual([]);
  });

  async function startGeneration(
    raw: string,
    center: "none" | "mounted" = "none",
  ) {
    await useProjectStore.getState().refreshProjects();
    const view = show(raw);
    view.rerender(view.panel(center));
    const reply = deferred<string>();
    summaryReply = reply.promise;
    await edit("summary", "");
    await click(screen.getByTestId("codex-generate-summary"));
    await waitFor(() => expect(summaryRequests).toBe(1));
    expect(log).toEqual([]);
    return {
      unmount: view.unmount,
      finish: async (value: string) => {
        await act(async () => reply.resolve(value));
        await waitFor(() =>
          expect(summaryInput().value.replace(/\r\n/g, "\n")).toBe(
            value.replace(/\r\n/g, "\n"),
          ),
        );
        expect(dirty()).toBe(true);
      },
    };
  }

  it.each([
    ["T12", "none"],
    ["T13", "mounted"],
  ] as const)(
    "B3-%s 元と同じ CRLF の生成結果を保持しても外の C と mark が残る（%s）",
    async (_, center) => {
      const original = "A\r\nB";
      const generation = await startGeneration(original, center);
      const outside = marked("C", "human");
      advanceOutside("summary", outside);
      conflict();
      await generation.finish(original);
      expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
      await click(screen.getByTestId("external-edit-keep"));
      await flush();
      expectStored(outside, 1);
      expect(log.filter(({ sent }) => "summary" in sent)).toEqual([]);
      expect(screen.queryByTestId("external-edit-conflict")).toBeNull();
    },
  );

  it("B3-T14 CRLF の離脱保存後に再取得だけ失敗しても復元で競合しない", async () => {
    const generation = await startGeneration("A");
    const generated = "B\r\nC";
    await generation.finish(generated);
    failReadAfterWrite();
    await act(async () => generation.unmount());
    expect(row()).toMatchObject({ summary: generated, version: 1 });
    expect(toasts()).toContain(t("codex.store.updateFailed"));
    expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
    const stale = useCodexStore.getState().entries[0]!;
    expect(stale).toMatchObject({ summary: "A", version: 0 });
    await act(async () => {
      render(<CodexDetailContent entry={stale} onDelete={vi.fn()} />);
    });
    expect(summaryInput().value.replace(/\r\n/g, "\n")).toBe("B\nC");
    expect(screen.queryByTestId("external-edit-conflict")).toBeNull();
    expect(dirty()).toBe(false);
    expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
    expect(log).toHaveLength(1);
    expect(row()).toMatchObject({ summary: generated, version: 1 });
    expect(useCodexStore.getState().entries[0]).toBe(stale);
  });

  it.todo(
    "制限（問238）：保存の読み戻しだけが失敗した直後に別の項目を選び直して戻ると、保存済みでない古い一覧の内容が出ることがある（重なった例外のときだけ）",
  );
  it.todo(
    "制限（問238）：保存の読み戻しだけが失敗し、下書きの復元が完了した直後にパネルを再マウントすると、古い選択行の内容が出ることがある",
  );

  it("B3-T15 保存中の同じ CRLF を自動再読で未保存の下書きに数えない", async ({
    onTestFinished,
  }) => {
    const { updateText } = useCodexStore.getState();
    onTestFinished(() => useCodexStore.setState({ updateText }));
    const reply = deferred<void>();
    // 実 API の同値判定後、wrote が土台を更新する前に再読を通知する。
    const delayed = vi.fn<typeof updateText>(async (...args) => {
      const result = await updateText(...args);
      await reply.promise;
      return result;
    });
    useCodexStore.setState({ updateText: delayed });
    const raw = marked("A\nB");
    const generation = await startGeneration(raw);
    await generation.finish("A\r\nB");
    let saving!: Promise<void>;
    await act(async () => {
      saving = flushAllAutoSaves();
    });
    expect(delayed).toHaveBeenCalledOnce();
    await act(async () =>
      useExternalWriteStore.getState().bumpReloadNonce(key),
    );
    const held = screen.queryByTestId("external-edit-conflict");
    await act(async () => {
      reply.resolve();
      await saving;
    });
    expect(held).toBeNull();
    expectStored(raw, 0);
    expect(log).toEqual([]);
  });

  it("B3-T16 中央の DB 確定後、応答前に同値 flush しても本文と概要の続きが書ける", async () => {
    const raw = marked("A");
    seed(raw);
    await open("central");
    const announce = vi.spyOn(registry, "announcePersistedBinding");
    const reply = deferred<void>();
    await edit("central", "本文1");
    holdReply = reply.promise;
    let saving!: Promise<void>;
    await act(async () => {
      saving = registry.saveDocument(key, () => true);
    });
    try {
      expect(stored("content")).toBe("本文1");
      expect(row().version).toBe(1);
      const before = useCodexStore.getState();
      expect(before.entries[0]?.version).toBe(0);
      expect(before.selectedEntry?.version).toBe(0);
      await edit("summary", "仮");
      await edit("summary", "A");
      await act(async () => {
        await saveDetailBodies("codex", entry.id);
      });
      const { entries, selectedEntry } = useCodexStore.getState();
      expect(entries).toBe(before.entries);
      expect(selectedEntry).toBe(before.selectedEntry);
      expect.soft(announce).not.toHaveBeenCalled();
      expect(summaryInput()).toHaveValue("A");
      expect(dirty()).toBe(true);
    } finally {
      await act(async () => {
        reply.resolve();
        await saving;
      });
    }
    expectStored(raw, 1);
    expect
      .soft(announce.mock.calls.map((call) => call[2].loadedVersion))
      .toEqual([1]);
    await edit("central", "本文2");
    await flush();
    expectSaved(1, 1, { content: row().content });
    expect(stored("content")).toBe("本文2");
    await edit("summary", "続き");
    await flush();
    expectSaved(2, 2, { summary: "続き" });
    expectStored("続き", 3);
  });

  it("B3-T17 中央の通知後に版 0 の同値結果が届いても詳細は版 1 で保存する", async () => {
    const raw = marked("A");
    seed(raw);
    await open("central");
    const announce = vi.spyOn(registry, "announcePersistedBinding");
    await edit("summary", "仮");
    await edit("summary", "A");
    const reply = deferred<void>();
    // 概要用の SELECT は版 0 を取得済み。行を返す前に中央の書込み・通知を完了させる。
    afterEntryRead = () => reply.promise;
    let saving!: Promise<void>;
    await act(async () => {
      saving = saveDetailBodies("codex", entry.id)!;
    });
    try {
      expect(afterEntryRead).toBeUndefined();
      expect(row().version).toBe(0);
      await edit("central", "本文1");
      await act(async () => registry.saveDocument(key, () => true));
      expect(stored("content")).toBe("本文1");
      expect(announce.mock.calls.map((call) => call[2].loadedVersion)).toEqual([
        1,
      ]);
    } finally {
      await act(async () => {
        reply.resolve();
        await saving;
      });
    }
    expectStored(raw, 1);
    expect.soft(announce).toHaveBeenCalledOnce();
    await edit("summary", "続き");
    await flush();
    expectSaved(1, 1, { summary: "続き" });
    expectStored("続き", 2);
    expect(stored("content")).toBe("本文1");
  });

  it("B3-T18 全省略の成功にだけ skipped が付く", async () => {
    const raw = marked("A");
    seed(raw);
    const save = (summary: string) =>
      useCodexStore
        .getState()
        .updateText(
          entry.id,
          { summary },
          { baseVersion: 0, skipUnchangedSummary: true },
        );
    expect
      .soft(await save("A"))
      .toEqual({ persisted: true, skipped: true, version: 0 });
    expectStored(raw, 0);
    expect(await save("B")).toStrictEqual({ persisted: true, version: 1 });
    expectStored("B", 1);
    expectSaved(0, 0, { summary: "B" });
  });

  it.each([0, 1, null])(
    "B3-T19 同版・古い読取行・対象なしでは store を更新しない（手元=%s）",
    async (version) => {
      const initial = seed("A");
      const current = version === null ? null : { ...initial, version };
      useCodexStore.setState({
        entries: current ? [current] : [],
        selectedEntry: current,
      });
      const before = useCodexStore.getState();
      const result = await before.updateText(
        entry.id,
        { summary: "A" },
        { baseVersion: 0, skipUnchangedSummary: true },
      );
      expect(useCodexStore.getState()).toBe(before);
      expect(row()).toMatchObject({ summary: "A", version: 0 });
      expect(result).toEqual({ persisted: true, version: 0, skipped: true });
    },
  );

  it("B3-T20 全省略後に名前欄を未編集で離れ、外部通知で保持しても改名を戻さない", async () => {
    await open("summary");
    await edit("summary", "仮");
    await edit("summary", "");
    db.exec("UPDATE codex_entries SET name='別名', version=1");
    await flush();
    const input = nameInput();
    expect(input).toHaveValue(entry.name);
    expect(summaryInput()).toHaveValue("");
    expect(screen.queryByTestId("external-edit-conflict")).toBeNull();
    expect(dirty()).toBe(false);
    expect(log).toEqual([]);

    act(() => input.focus());
    expect(input).toHaveFocus();
    await act(async () => input.blur());
    expect(input).not.toHaveFocus();
    conflict();
    expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
    await click(screen.getByTestId("external-edit-keep"));
    expect(screen.queryByTestId("external-edit-conflict")).toBeNull();
    expect.soft(log.filter(({ sent }) => "name" in sent)).toEqual([]);
    expect(useRenamePropagationStore.getState().pending).toBeNull();
    expect.soft(row()).toMatchObject({ name: "別名", version: 1 });
    expect(nameInput()).toHaveValue("別名");
    expect(dirty()).toBe(false);
  });

  it("B3-T21 保持より前の同値応答が届いても、再入力で外の C と出典を消さない", async () => {
    show(marked("A"));
    await edit("summary", "仮");
    await edit("summary", "A");
    const reply = deferred<void>();
    afterEntryRead = () => reply.promise;
    let saving!: Promise<void>;
    await act(async () => {
      saving = saveDetailBodies("codex", entry.id)!;
    });
    const outside = marked("C");
    try {
      expect(afterEntryRead).toBeUndefined();
      advanceOutside("summary", outside);
      conflict();
      await click(screen.getByTestId("external-edit-keep"));
      expect(screen.queryByTestId("external-edit-conflict")).toBeNull();
      expect(summaryInput()).toHaveValue("A");
      expect(useCodexStore.getState().selectedEntry?.version).toBe(1);
    } finally {
      await act(async () => {
        reply.resolve();
        await saving;
      });
    }
    await edit("summary", "仮");
    await edit("summary", "A");
    await act(async () => {
      await saveDetailBodies("codex", entry.id);
    });
    expect.soft(log.filter(({ sent }) => sent.summary === "A")).toEqual([]);
    expect.soft(row()).toMatchObject({ summary: outside, version: 1 });
    expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
    expect(dirty()).toBe(true);
  });

  it("B3-T22 付け替えのない全省略は A を土台にし、旧版で拒否された B を保持で書く", async () => {
    show("B");
    const announce = vi.spyOn(registry, "announcePersistedBinding");
    advanceOutside("summary", "A");
    await edit("summary", "A");
    await flush();
    expect(row()).toMatchObject({ summary: "A", version: 1 });
    expect(log).toEqual([]);
    expect(announce).not.toHaveBeenCalled();
    expect(dirty()).toBe(false);
    await edit("summary", "B");
    await refused();
    expect(log).toEqual([{ base: 0, ok: false, sent: { summary: "B" } }]);
    conflict();
    await click(screen.getByTestId("external-edit-keep"));
    await flush();
    expectStored("B", 2);
    expect(log.slice(1)).toEqual([
      { base: 1, ok: true, sent: { summary: "B" } },
    ]);
  });

  it("B3-T23 再読と全省略の後は一覧の A でなく DB の B をゴミ箱と Undo に残す", async () => {
    const capture = vi.spyOn(trash, "captureCodexDeletion");
    show("A");
    await edit("summary", "B");
    failReadAfterWrite();
    await refused();
    conflict();
    await click(screen.getByTestId("external-edit-reload"));
    expect(summaryInput()).toHaveValue("B");
    await edit("summary", "仮");
    await edit("summary", "B");
    await flush();
    expect(dirty()).toBe(false);
    expect(row()).toMatchObject({ summary: "B", version: 1 });
    const { entries, selectedEntry, remove } = useCodexStore.getState();
    expect(entries[0]).toMatchObject({ summary: "A", version: 0 });
    expect(selectedEntry).toMatchObject({ summary: "B", version: 1 });

    await act(async () => remove(entry.id));
    expect(row()).toBeUndefined();
    expect.soft(capture.mock.calls[0]?.[0].entry).toMatchObject({
      summary: "B",
      version: 1,
    });
    await act(async () => useGlobalHistoryStore.getState().undo());
    expect(row()).toMatchObject({ summary: "B", version: 2 });
  });

  it.each(["読取失敗", "削除済み", "読取直後の更新"])(
    "B3-T24 削除できなければゴミ箱と Undo を作らない（%s）",
    async (route) => {
      const capture = vi.spyOn(trash, "captureCodexDeletion");
      seed("A");
      if (route === "読取失敗") failNextEntryRead = true;
      if (route === "削除済み") db.exec("DELETE FROM codex_entries");
      if (route === "読取直後の更新")
        afterEntryRead = () => advanceOutside("summary", "C");
      await useCodexStore.getState().remove(entry.id);
      if (route === "削除済み") {
        expect(row()).toBeUndefined();
        expect(toasts()).not.toContain(t("codex.store.deleteFailed"));
      } else {
        expect(row()).toMatchObject(
          route === "読取失敗"
            ? { summary: "A", version: 0 }
            : { summary: "C", version: 1 },
        );
        expect(toasts()).toContain(t("codex.store.deleteFailed"));
      }
      expect(capture).not.toHaveBeenCalled();
      expect(useGlobalHistoryStore.getState().past).toEqual([]);
    },
  );

  it("B3-T19 全省略で一覧・選択行・開いている詳細を変えない", async () => {
    await open("summary");
    await edit("summary", "下書き");
    conflict();
    const banner = screen.getByTestId("external-edit-conflict");
    expect(banner).toBeVisible();
    expect(dirty()).toBe(true);
    const index = vi.spyOn(scheduler, "scheduleCodexIndex");
    const before = useCodexStore.getState();
    advanceOutside("summary", "B");
    await act(async () => {
      await before.updateText(
        entry.id,
        { summary: "B" },
        { baseVersion: 0, skipUnchangedSummary: true },
      );
    });
    const { selectedEntry, entries, completionTargets } =
      useCodexStore.getState();
    expect(entries).toBe(before.entries);
    expect(selectedEntry).toBe(before.selectedEntry);
    expect(completionTargets).toBe(before.completionTargets);
    expect(index).not.toHaveBeenCalled();
    expect(summaryInput()).toHaveValue("下書き");
    expect(nameInput()).toHaveValue(entry.name);
    expect(screen.getByTestId("external-edit-conflict")).toBe(banner);
    expect(dirty()).toBe(true);
    expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
    act(() => useExternalWriteStore.getState().shiftConflict(key));
    await refused();
    expect(log).toEqual([{ base: 0, ok: false, sent: { summary: "下書き" } }]);
    expect(row()).toMatchObject({ summary: "B", version: 1 });
  });

  it.each(["離脱", "再読", "保持", "中央の保持"])(
    "R1 再取得失敗後の A を未保存に残し、再読した B を基に保存する（%s）",
    async (route) => {
      const view = show("A");
      if (route === "中央の保持") view.rerender(view.panel("mounted"));
      await edit("summary", "B");
      failReadAfterWrite();
      if (route === "中央の保持") {
        conflict();
        await click(screen.getByTestId("external-edit-keep"));
        expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
      } else {
        await act(async () => {
          await expect(flushAllAutoSaves()).rejects.toThrow("not persisted");
        });
      }
      expect(row()).toMatchObject({ summary: "B", version: 1 });
      expect(useCodexStore.getState().selectedEntry?.summary).toBe("A");
      await edit("summary", "A");
      if (route === "離脱") {
        await act(async () => view.unmount());
        expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
        expect(row()).toMatchObject({ summary: "B", version: 1 });
        await act(async () => {
          render(view.panel("none"));
        });
        expect(summaryInput()).toHaveValue("A");
        expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
      }
      await act(async () => {
        await expect(flushAllAutoSaves()).rejects.toThrow();
      });
      expect(dirty()).toBe(true);
      expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
      expect(summaryInput()).toHaveValue("A");
      expect(feed()).toHaveLength(1);
      if (route === "再読" || route === "保持") {
        expect(toasts()).toContain(t("codex.store.editConflict"));
        conflict();
      }
      await click(screen.getByTestId("external-edit-reload"));
      expect(summaryInput()).toHaveValue("B");
      if (route === "再読") {
        const before = useCodexStore.getState();
        await edit("summary", "仮");
        await edit("summary", "B");
        await flush();
        expect(row()).toMatchObject({ summary: "B", version: 1 });
        const { selectedEntry, entries } = useCodexStore.getState();
        expect(selectedEntry).toMatchObject({ summary: "B", version: 1 });
        expect(entries).toBe(before.entries);
        expect(selectedEntry).toBe(before.selectedEntry);
        expect(dirty()).toBe(false);
        expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
      } else {
        // 読み直す前の A は元の土台と同じで、保持の対象ではない。
        await edit("summary", "A");
        conflict();
        await click(screen.getByTestId("external-edit-keep"));
        await flush();
        expectStored("A", 2);
        expect(log.at(-1)).toEqual({
          base: 1,
          ok: true,
          sent: { summary: "A" },
        });
      }
    },
  );

  it("R1 先行する概要の応答待ちに保持し、その間に戻した A を保存する", async () => {
    show("A");
    vi.useFakeTimers();
    const reply = deferred<void>();
    holdReply = reply.promise;
    await edit("summary", "B");
    await act(() => vi.advanceTimersByTimeAsync(1001));
    expect(row()).toMatchObject({ summary: "B", version: 1 });
    conflict();
    await click(screen.getByTestId("external-edit-keep"));
    await edit("summary", "A");
    expect(dirty()).toBe(true);
    await act(async () => reply.resolve());
    await flush();
    expectStored("A", 2);
  });

  it.each([false, true])(
    "R2 中央の保持で構造の再送中に概要を戻しても mark と後続入力を残す（メモ=%s）",
    async (withNotes) => {
      const raw = marked("A\r\n甲");
      const view = show(raw);
      view.rerender(view.panel("mounted"));
      advanceOutside("content", entry.content!);
      await changeDetailType("location");
      expect(log).toEqual([{ base: 0, ok: false, sent: { type: "location" } }]);
      if (withNotes) {
        await edit("notes", "メモ");
        await click(screen.getByTestId("detail-tab-details"));
      }
      await edit("summary", "B");
      conflict();
      const structure = deferred<void>();
      holdReply = structure.promise;
      await click(screen.getByTestId("external-edit-keep"));
      expect(row()).toMatchObject({ type: "location", version: 2 });
      expect(screen.getByTestId("external-edit-keep")).toBeDisabled();
      await edit("summary", "A\n甲");
      const notes = deferred<void>();
      if (withNotes) holdReply = notes.promise;
      await act(async () => structure.resolve());
      expect(row()).toMatchObject({ summary: raw, version: withNotes ? 3 : 2 });
      expect(log.some(({ sent }) => "summary" in sent)).toBe(false);
      if (withNotes) {
        expect(stored("notes")).toBe("メモ");
        await edit("summary", "後続");
        await act(async () => notes.resolve());
        expect(dirty()).toBe(true);
      }
      await flush();
      expectStored(withNotes ? "後続" : raw, withNotes ? 4 : 2);
      expect(log.filter(({ sent }) => "summary" in sent)).toHaveLength(
        Number(withNotes),
      );
    },
  );

  it("T3 A→B の保存後に A を打つと B から一度だけ書く", async () => {
    show("A");
    await edit("summary", "B");
    await flush();
    expectStored("B", 1);
    await edit("summary", "A");
    await flush();
    expectStored("A", 2);
    expectSaved(1, 1, { summary: "A" });
  });

  it("T2 他欄の保存中に同値へ戻すと、その保存が終わるまでだけ dirty を保つ", async () => {
    const raw = marked("甲");
    show(raw);
    const reply = deferred<void>();
    holdReply = reply.promise;
    await changeDetailType("location");
    vi.useFakeTimers();
    await edit("summary", "乙");
    await edit("summary", "甲");
    await act(() => vi.advanceTimersByTimeAsync(1001));
    expect(dirty()).toBe(true);
    await act(async () => reply.resolve());
    expectStored(raw, 1);
    expect(log).toHaveLength(1);
  });

  it.each(["甲", "乙"])(
    "T6 履歴は生値を復元し、Feed は平文の差だけを残す (%s)",
    async (text) => {
      const original = marked("甲");
      const next = marked(text, "human");
      seed(original);
      await useCodexStore.getState().update(entry.id, { summary: next });
      await useGlobalHistoryStore.getState().undo();
      expectStored(original, 2);
      await useGlobalHistoryStore.getState().redo();
      expectStored(next, 3);
      const event = (from: string, to: string) => ({
        fields: ["summary"],
        ...(from !== to && {
          diffs: {
            summary: {
              segments: [
                [-1, from],
                [1, to],
              ],
            },
          },
        }),
      });
      expect(feed()).toEqual([
        event("甲", text),
        event(text, "甲"),
        event("甲", text),
      ]);
    },
  );

  it("T6 種別だけの保存で生値を渡しても概要の差分は残らない", async () => {
    const raw = marked("甲");
    seed(raw);
    await useCodexStore
      .getState()
      .saveTypeAndSummary(entry.id, { type: "location", summary: raw });
    expectStored(raw, 1);
    expect(row().type).toBe("location");
    expect(feed()).toEqual([{ fields: ["summary", "type"] }]);
  });
});
