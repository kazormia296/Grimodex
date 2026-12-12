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
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { Editor } from "@tiptap/core";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useRef } from "react";
import { AppToaster } from "@/components/AppToaster";
import { SceneEditor } from "@/features/tree/SceneEditor";
import { useTreeStore } from "@/features/tree/treeStore";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import { _resetRetainedEditorRecoveryDraftsForTests } from "@/features/editor/editorSaveRegistry";
import { useProjectStore } from "@/features/project/projectStore";
import * as semanticScheduler from "@/features/semantic-search/scheduler";
import { useWorkspaceStore } from "@/features/workspace/store";
import i18next from "@/lib/i18n";
import { enqueueIpc } from "@/lib/ipcQueue";
import { useTabStore } from "@/features/editor/tabStore";
import { useSceneContentStore } from "@/features/editor/sceneContentStore";
import { encodeDocumentKey } from "@/features/editor/document/documentKey";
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
import { CodexDetailContent } from "./components/CodexDetailContent";
import { PhoneCodexNavigator } from "@/features/layout/adaptive/mobile/PhoneCodexNavigator";
import "@/application/composition/runtimeStoreComposition";
import {
  startExternalWriteFeed,
  stopExternalWriteFeed,
} from "@/features/concurrency/externalWriteFeed";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useCodexStore } from "./codexStore";
import { usePhaseStore } from "./phaseStore";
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
let beforeEntryRead: (() => Promise<void>) | undefined;
let afterWrite: (() => void) | undefined;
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
  beforeEntryRead = undefined;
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
            beforeEntryRead &&
            args?.sql?.includes('from "codex_entries"') &&
            args.params?.includes(entry.id)
          )
            await beforeEntryRead();
          try {
            const statement = db.prepare(args?.sql ?? "");
            const params = args?.params ?? [];
            if (statement.columns().length)
              return ok({ rows: statement.all(...params) });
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
        if (command === "codex_update") {
          const wait = holdReply;
          holdReply = undefined;
          const result = codexUpdate(args!.payload!);
          await wait;
          return result;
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

const marked = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text,
            marks: [{ type: "authorship", attrs: { source: "ai" } }],
          },
        ],
      },
    ],
  });

const detailKey = { kind: "codex", id: entry.id, phaseId: null } as const;
const dirty = () => useEditorSessionStore.getState().isDocumentDirty(detailKey);
function conflict() {
  act(() => {
    useExternalWriteStore.getState().pushConflict({
      documentKey: detailKey,
      sceneId: entry.id,
      domain: "codex",
      opType: "codex.update",
      entityId: entry.id,
    });
  });
}

function failReread() {
  afterWrite = () => {
    afterWrite = undefined;
    beforeEntryRead = async () => {
      beforeEntryRead = undefined;
      throw new Error("reread failed");
    };
  };
}

function pauseRead(n: number) {
  const gate = deferred<void>();
  let reached = false;
  beforeEntryRead = async () => {
    if (--n !== 0) return;
    beforeEntryRead = undefined;
    reached = true;
    await gate.promise;
  };
  return {
    wait: () => waitFor(() => expect(reached).toBe(true)),
    resume: () => gate.resolve(),
  };
}

it.each([false, true])(
  "IPC 前の2回目の読取り中に表示を戻しても同じ画面の入力だけを取り消す (再表示=%s)",
  async (reopen) => {
    const raw = marked("A\r\nA");
    db.prepare("UPDATE codex_entries SET summary=?").run(raw);
    await open("summary");
    const read = pauseRead(2);
    await edit("summary", "B");
    const saving = flushAllAutoSaves();
    await read.wait();
    if (reopen) await reopenDetail(entry.name);
    await edit("summary", "C");
    await edit("summary", "A\nA");
    await act(async () => {
      read.resume();
      if (reopen) await expect(saving).rejects.toThrow();
      else await saving;
    });
    if (reopen) {
      expect(log).toEqual([{ base: 0, ok: true, sent: { summary: "B" } }]);
      expect(row()).toMatchObject({ summary: "B", version: 1 });
      expect(summaryInput()).toHaveValue("A\nA");
      expectDraftConflict();
      await click(screen.getByTestId("external-edit-reload"));
      expect(summaryInput()).toHaveValue("B");
      return;
    }
    await flush();
    expect(log).toEqual([]);
    expect(row()).toMatchObject({ summary: raw, version: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM change_events").get()?.n).toBe(
      0,
    );
    expect(dirty()).toBe(false);
  },
);

it("IPC 列へ登録後も実送出前なら概要を取り消せる", async () => {
  const raw = marked("A");
  db.prepare("UPDATE codex_entries SET summary=?").run(raw);
  await open("summary");
  const gate = deferred<void>();
  let slots: Promise<void>[] = [];
  let reads = 0;
  beforeEntryRead = async () => {
    if (++reads !== 2) return;
    // API が読取り結果を受け取る前に IPC の空き枠を使い切る。
    slots = Array.from({ length: 4 }, () =>
      enqueueIpc("hold", () => gate.promise, null),
    );
  };
  await edit("summary", "B");
  const saving = flushAllAutoSaves();
  try {
    await waitFor(() => expect(slots).toHaveLength(4));
    await edit("summary", "A");
  } finally {
    gate.resolve();
    await Promise.all(slots);
  }
  await act(async () => saving);
  expect(log).toEqual([]);
  expect(row()).toMatchObject({ summary: raw, version: 0 });
  expect(dirty()).toBe(false);
});

it("2回目の読取りで同じ版の別の raw になったら下書きと保存値を両方残す", async () => {
  db.prepare("UPDATE codex_entries SET summary='A'").run();
  await open("summary");
  const read = pauseRead(2);
  await edit("summary", "B");
  const saving = flushAllAutoSaves();
  await read.wait();
  const raw = marked("X");
  db.prepare("UPDATE codex_entries SET summary=?").run(raw);
  await act(async () => {
    read.resume();
    await expect(saving).rejects.toThrow();
  });
  expect(log).toEqual([]);
  expect(row()).toMatchObject({ summary: raw, version: 0 });
  expect(summaryInput()).toHaveValue("B");
  expect(dirty()).toBe(true);
  await click(screen.getByTestId("external-edit-reload"));
  expect(summaryInput()).toHaveValue("X");
  expect(dirty()).toBe(false);
});

it("中央の保持の直送を再表示先で取り消さず、明示的な戻しは帯で解決する", async () => {
  const raw = marked("A");
  db.prepare("UPDATE codex_entries SET summary=?").run(raw);
  const show = () =>
    render(
      <CodexDetailContent
        entry={{ ...entry, summary: raw }}
        center="mounted"
        onDelete={() => {}}
      />,
    );
  const old = show();
  await edit("summary", "B");
  conflict();
  const read = pauseRead(3);
  await click(within(detail()).getByTestId("external-edit-keep"));
  await read.wait();
  old.unmount();
  show();
  await edit("summary", "C");
  await edit("summary", "A");
  await act(async () => read.resume());
  await waitFor(() =>
    expect(within(detail()).queryByTestId("external-edit-conflict")).toBeNull(),
  );
  await act(async () => {
    await expect(flushAllAutoSaves()).rejects.toThrow();
  });
  expect(log).toEqual([{ base: 0, ok: true, sent: { summary: "B" } }]);
  expect(row().summary).toBe("B");
  expect(summaryInput()).toHaveValue("A");
  expectDraftConflict();
  await click(screen.getByTestId("external-edit-reload"));
  expect(summaryInput()).toHaveValue("B");
  expect(dirty()).toBe(false);
});

it("中央の保持で IPC 前に取り消した概要はメモの patch と Feed に混ぜない", async () => {
  const raw = marked("A");
  db.prepare("UPDATE codex_entries SET summary=?").run(raw);
  await open("central");
  await edit("summary", "B");
  await edit("notes", "N");
  await click(screen.getByTestId("detail-tab-details"));
  conflict();
  const read = pauseRead(3); // 保持の読取り、prepare、API
  await click(within(detail()).getByTestId("external-edit-keep"));
  await read.wait();
  await edit("summary", "A");
  await act(async () => read.resume());
  await waitFor(() =>
    expect(within(detail()).queryByTestId("external-edit-conflict")).toBeNull(),
  );
  expect(log[0]?.sent).not.toHaveProperty("summary");
  await flush();
  // 詳細欄のメモを確定してから、保持を委譲された中央が本文を保存する。
  expect(log).toEqual([
    { base: 0, ok: true, sent: { notes: row().notes } },
    { base: 1, ok: true, sent: { content: row().content } },
  ]);
  expect(stored("notes")).toBe("N");
  expect(stored("content")).toBe(beforeBody);
  expect(row()).toMatchObject({ summary: raw, version: 2 });
  const events = db
    .prepare("SELECT payload FROM change_events ORDER BY sequence")
    .all();
  expect(
    events.map(({ payload }) => JSON.parse(String(payload)).fields),
  ).toEqual([["notes"], ["content"]]);
  expect(dirty()).toBe(false);
});

it.each(["summary", "content", "notes"] as const)(
  "再読失敗後、同じ %s の再試行は再送せず一覧と選択行と索引を復旧する",
  async (field) => {
    await open(field);
    const index = vi.spyOn(semanticScheduler, "scheduleCodexIndex");
    onTestFinished(() => {
      index.mockRestore();
    });
    failReread();
    await edit(field, "B");
    await act(async () => {
      await expect(flushAllAutoSaves()).rejects.toThrow("not persisted");
    });
    const confirmed = row();
    expect(stored(field)).toBe("B");
    expect(confirmed.version).toBe(1);
    expect(dirty()).toBe(true);
    await flush();
    expect.soft(log).toHaveLength(1);
    expect.soft(row()).toEqual(confirmed);
    expect
      .soft(db.prepare("SELECT count(*) AS n FROM change_events").get()?.n)
      .toBe(1);
    expect(dirty()).toBe(false);
    const { entries, selectedEntry } = useCodexStore.getState();
    expect.soft(entries[0]).toMatchObject(confirmed);
    expect.soft(selectedEntry).toMatchObject(confirmed);
    expect(index.mock.calls).toEqual(field === "notes" ? [] : [[entry.id]]);
    if (field !== "summary") {
      if (field === "notes")
        await click(screen.getByTestId("detail-tab-details"));
      await edit("summary", "S");
      await flush();
      expect(log.at(-1)).toEqual({ base: 1, ok: true, sent: { summary: "S" } });
    }
    await reopenDetail(entry.name);
    if (field === "summary") expect(summaryInput()).toHaveValue("B");
    else {
      if (field === "notes")
        await click(screen.getByTestId("detail-tab-research"));
      await waitFor(() => expect(editorIn(detail())?.getText()).toBe("B"));
    }
    await edit(field, "C");
    await flush();
    expect(stored(field)).toBe("C");
    expect(row().version).toBe(field === "summary" ? 2 : 3);
    expect(dirty()).toBe(false);
  },
);

it.each(["content", "notes"] as const)(
  "再読失敗後の保持でも確定済みの %s を再送しない",
  async (field) => {
    await open(field);
    failReread();
    await edit(field, "B");
    await act(async () => {
      await expect(flushAllAutoSaves()).rejects.toThrow("not persisted");
    });
    conflict();
    await click(screen.getByTestId("external-edit-keep"));
    await flush();
    expect(stored(field)).toBe("B");
    expect(log).toHaveLength(1);
    expect(row().version).toBe(1);
    expect(dirty()).toBe(false);
  },
);

it.each([false, true])(
  "確定後の再読だけ失敗しても A への編集を残す (応答前の入力=%s)",
  async (during) => {
    db.prepare("UPDATE codex_entries SET summary='A', version=1").run();
    await open("summary");
    const gate = deferred<void>();
    holdReply = gate.promise;
    failReread();
    await edit("summary", "B");
    const saving = flushAllAutoSaves();
    await waitFor(() =>
      expect(row()).toMatchObject({ summary: "B", version: 2 }),
    );
    if (during) await edit("summary", "A");
    await act(async () => {
      gate.resolve();
      await expect(saving).rejects.toThrow("not persisted");
    });
    if (!during) await edit("summary", "A");
    expect(dirty()).toBe(true);
    await flush();
    expect(row()).toMatchObject({ summary: "A", version: 3 });
    expect(log.at(-1)).toEqual({ base: 2, ok: true, sent: { summary: "A" } });
    expect(dirty()).toBe(false);
    await reopenDetail(entry.name);
    expect(summaryInput()).toHaveValue("A");
  },
);

it("本文だけを保持しても未編集の概要の土台を外の版に差し替えない", async () => {
  await open("content");
  await edit("content", "D");
  const raw = marked("X");
  advanceOutside("summary", raw);
  conflict();
  await click(screen.getByTestId("external-edit-keep"));
  await flush();
  expect(stored("content")).toBe("D");
  expect(summaryInput()).toHaveValue("");
  await edit("summary", "C");
  await act(async () => {
    await expect(flushAllAutoSaves()).rejects.toThrow();
  });
  expect(row()).toMatchObject({ summary: raw, version: 2 });
  expect(summaryInput()).toHaveValue("C");
  await click(screen.getByTestId("external-edit-keep"));
  await flush();
  expect(row()).toMatchObject({ summary: "C", version: 3 });
});

it("確定していないと分かる OCC 拒否の後は、表示を元に戻した概要を保持で上書きしない", async () => {
  db.prepare("UPDATE codex_entries SET summary='A'").run();
  await open("summary");
  advanceOutside("summary", "X");
  await edit("summary", "B");
  await act(async () => {
    await expect(flushAllAutoSaves()).rejects.toThrow("not persisted");
  });
  expect(log).toEqual([{ base: 0, ok: false, sent: { summary: "B" } }]);
  await edit("summary", "A");
  conflict();
  await click(screen.getByTestId("external-edit-keep"));
  await flush();
  expect(row()).toMatchObject({ summary: "X", version: 1 });
  expect(summaryInput()).toHaveValue("X");
  expect(dirty()).toBe(false);
});

it("送出後に receipt を失ったら旧土台で取り消さず、競合を保持で解決する", async () => {
  db.prepare("UPDATE codex_entries SET summary='A', version=1").run();
  await open("summary");
  afterWrite = () => {
    afterWrite = undefined;
    throw new Error("missing receipt");
  };
  await edit("summary", "B");
  await act(async () => {
    await expect(flushAllAutoSaves()).rejects.toThrow("not persisted");
  });
  expect(row()).toMatchObject({ summary: "B", version: 2 });
  await edit("summary", "A");
  expect(dirty()).toBe(true);
  await act(async () => {
    await expect(flushAllAutoSaves()).rejects.toThrow();
  });
  expect(log).toHaveLength(1);
  await click(screen.getByTestId("external-edit-keep"));
  await flush();
  expect(row()).toMatchObject({ summary: "A", version: 3 });
  expect(dirty()).toBe(false);
});

function expectDraftConflict() {
  const banner = within(detail()).getByTestId("external-edit-conflict");
  expect(banner).toHaveTextContent(t("externalWrite.conflictBody"));
  expect(within(banner).getByTestId("external-edit-keep")).toHaveTextContent(
    t("externalWrite.keepMine"),
  );
  expect(within(banner).getByTestId("external-edit-reload")).toHaveTextContent(
    t("externalWrite.reload"),
  );
}

it("失敗済みの概要の離脱時再試行を再表示先の入力で消さない", async () => {
  await open("summary");
  db.exec(`CREATE TRIGGER reject_b BEFORE UPDATE ON codex_entries
    WHEN NEW.summary = 'B' BEGIN SELECT RAISE(ABORT, 'failed'); END`);
  await edit("summary", "B");
  await act(async () => {
    await expect(flushAllAutoSaves()).rejects.toThrow("not persisted");
  });
  const read = pauseRead(1);
  await reopenDetail(entry.name);
  await read.wait();
  await edit("summary", "C");
  await act(async () => read.resume());
  expect(summaryInput()).toHaveValue("C");
  expect(dirty()).toBe(true);
  expect(log).toEqual([]);
  await reopenDetail(entry.name);
  expect(row()).toMatchObject({ summary: "C", version: 1 });
  expect(summaryInput()).toHaveValue("B");
  expect(dirty()).toBe(true);
  expectDraftConflict();
  await click(screen.getByTestId("external-edit-reload"));
  expect(summaryInput()).toHaveValue("C");
  expect(dirty()).toBe(false);
});

it.each(["keep", "reload"])(
  "先行保存中に表示へ戻した概要が再退避後も帯の選択に従う（%s）",
  async (choice) => {
    db.prepare("UPDATE codex_entries SET summary='A', version=1").run();
    await open("summary");
    const reread = pauseRead(3);
    await edit("summary", "B");
    await reopenDetail(entry.name);
    await reread.wait();
    expect(row()).toMatchObject({ summary: "B", version: 2 });
    expect(summaryInput()).toHaveValue("A");
    await edit("summary", "C");
    await edit("summary", "A");
    beforeEntryRead = async () => {
      beforeEntryRead = undefined;
      throw new Error("read failed");
    };
    await act(async () => useCodexStore.getState().setSelectedEntry(null));
    await act(async () => reread.resume());
    await openDetail(1);
    expect(summaryInput()).toHaveValue("A");
    expect(dirty()).toBe(true);
    expectDraftConflict();
    expect(log).toEqual([{ base: 1, ok: true, sent: { summary: "B" } }]);
    await click(screen.getByTestId(`external-edit-${choice}`));
    await flush();
    const kept = choice === "keep";
    expect(summaryInput()).toHaveValue(kept ? "A" : "B");
    expect(log).toHaveLength(kept ? 2 : 1);
    expect(row()).toMatchObject({
      summary: kept ? "A" : "B",
      version: kept ? 3 : 2,
    });
    expect(dirty()).toBe(false);
    await reopenDetail(entry.name);
    expect(summaryInput()).toHaveValue(kept ? "A" : "B");
  },
);

it.each(["content", "notes"] as const)(
  "先行応答前に同じ概要を flush しても次の %s を保存できる",
  async (field) => {
    db.prepare("UPDATE codex_entries SET summary='A', version=1").run();
    await open("summary");
    const gate = deferred<void>();
    holdReply = gate.promise;
    await edit("summary", "B");
    await reopenDetail(entry.name);
    expect(row()).toMatchObject({ summary: "B", version: 2 });
    expect(summaryInput()).toHaveValue("A");
    await edit("summary", "B");
    const saving = flushAllAutoSaves();
    await act(async () => {
      await Promise.resolve();
      gate.resolve();
      await saving;
    });
    expect(log).toEqual([{ base: 1, ok: true, sent: { summary: "B" } }]);
    expect(dirty()).toBe(false);
    await edit(field, "D");
    await flush();
    expectSaved(1, 2, { [field]: row()[field] });
    expect(stored(field)).toBe("D");
    expect(row()).toMatchObject({ summary: "B", version: 3 });
  },
);

it.each(["notes", "summary"] as const)(
  "先行応答前に %s を flush し、同値確認か保持の直後に本文を保存できる",
  async (field) => {
    db.prepare("UPDATE codex_entries SET summary='A', version=1").run();
    await open(field);
    const gate = deferred<void>();
    holdReply = gate.promise;
    await edit(field, "B");
    await reopenDetail(entry.name);
    expect(stored(field)).toBe("B");
    expect(row().version).toBe(2);
    if (field === "summary") {
      expect(summaryInput()).toHaveValue("A");
      await edit(field, "C");
      await edit(field, "A");
    } else await edit(field, "B");
    const saving = flushAllAutoSaves();
    await act(async () => {
      await Promise.resolve();
      gate.resolve();
      if (field === "summary") await expect(saving).rejects.toThrow();
      else await saving;
    });
    expect(log).toHaveLength(1);
    if (field === "summary") {
      expectDraftConflict();
      await click(screen.getByTestId("external-edit-keep"));
      await flush();
      expect(stored(field)).toBe("A");
    } else {
      expect(stored(field)).toBe("B");
      await click(screen.getByTestId("detail-tab-details"));
    }
    expect(dirty()).toBe(false);
    const version = field === "summary" ? 3 : 2;
    expect(row().version).toBe(version);
    await edit("content", "D");
    await flush();
    expectSaved(version - 1, version, { content: row().content });
    expect(stored("content")).toBe("D");
    expect(row().version).toBe(version + 1);
  },
);

it.each(["先に戻す", "応答後に戻す", "再読失敗", "再離脱"])(
  "退避元の B の応答待ちで再表示し C→A と編集する（%s）",
  async (order) => {
    db.prepare("UPDATE codex_entries SET summary='A', version=1").run();
    await open("summary");
    const gate = deferred<void>();
    holdReply = gate.promise;
    if (order === "再読失敗") failReread();
    await edit("summary", "B");
    await act(async () => useCodexStore.getState().setSelectedEntry(null));
    await waitFor(() =>
      expect(row()).toMatchObject({ summary: "B", version: 2 }),
    );
    await openDetail(1);
    expect(summaryInput()).toHaveValue("A");
    await edit("summary", "C");
    if (order !== "応答後に戻す") await edit("summary", "A");
    if (order === "再離脱") {
      await act(async () => useCodexStore.getState().setSelectedEntry(null));
    }
    await act(async () => gate.resolve());
    if (order === "応答後に戻す") {
      expect(summaryInput()).toHaveValue("C");
      await edit("summary", "A");
    }
    if (order === "再離脱") await openDetail(1);
    else
      await act(async () => {
        await expect(flushAllAutoSaves()).rejects.toThrow();
      });
    expect(summaryInput()).toHaveValue("A");
    expect(dirty()).toBe(true);
    expect(row()).toMatchObject({ summary: "B", version: 2 });
    expectDraftConflict();
    await click(screen.getByTestId("external-edit-keep"));
    await flush();
    expect(log).toEqual([
      { base: 1, ok: true, sent: { summary: "B" } },
      { base: 2, ok: true, sent: { summary: "A" } },
    ]);
    expect(row()).toMatchObject({ summary: "A", version: 3 });
    expect(dirty()).toBe(false);
    await reopenDetail(entry.name);
    expect(summaryInput()).toHaveValue("A");
  },
);

// 問224：保存中の項目は、外れた欄の保存の決着を待ってから開き直す。
it.each(
  (["summary", "content", "notes"] as const).flatMap((field) =>
    ["成功", "再読失敗"].map((order) => ({ field, order })),
  ),
)(
  "保存中に開き直した $field は決着まで出さず、決着後は 4 欄を続けて保存できる（$order）",
  async ({ field, order }) => {
    await open(field);
    if (order === "再読失敗") failReread();
    await edit(field, "AB");
    const gate = deferred<void>();
    holdReply = gate.promise;
    await act(async () => useCodexStore.getState().setSelectedEntry(null));
    await waitFor(() => expect(stored(field)).toBe("AB"));
    await click(screen.getByTestId("codex-entry-entry-1"));
    expect(screen.queryByTestId("codex-detail-content")).toBeNull();
    expect(screen.getByTestId("codex-detail-saving")).toHaveTextContent(
      t("editor.status.saving"),
    );
    await act(async () => gate.resolve());
    await waitFor(() => expect(nameInput()).toHaveValue(entry.name));
    if (field === "notes")
      await click(screen.getByTestId("detail-tab-research"));
    const value = () =>
      field === "summary"
        ? summaryInput().value
        : editorIn(detail())?.getText();
    await waitFor(() => expect(value()).toBe("AB"));
    await flush();
    expect(log).toEqual([{ base: 0, ok: true, sent: expect.anything() }]);
    expect(dirty()).toBe(false);
    if (field === "notes")
      await click(screen.getByTestId("detail-tab-details"));
    await edit("summary", "S");
    await flush();
    await edit("content", "D");
    await flush();
    await changeDetailType("location");
    await waitFor(() => expect(row().type).toBe("location"));
    await edit("notes", "N");
    await flush();
    expect(log.map(({ base, ok }) => ({ base, ok }))).toEqual(
      [0, 1, 2, 3, 4].map((base) => ({ base, ok: true })),
    );
    expect(row()).toMatchObject({ summary: "S", type: "location", version: 5 });
    expect([stored("content"), stored("notes")]).toEqual(["D", "N"]);
    expect(toasts()).toEqual([]);
  },
);

it("receipt を失った後に帯で再読み込みを選ぶと一覧も再読の行になり、開き直して保存できる", async () => {
  db.prepare("UPDATE codex_entries SET summary='A', version=1").run();
  await open("summary");
  afterWrite = () => {
    afterWrite = undefined;
    throw new Error("missing receipt");
  };
  await edit("summary", "B");
  await act(async () => {
    await expect(flushAllAutoSaves()).rejects.toThrow("not persisted");
  });
  await edit("summary", "A");
  await act(async () => {
    await expect(flushAllAutoSaves()).rejects.toThrow();
  });
  await click(screen.getByTestId("external-edit-reload"));
  await waitFor(() => expect(summaryInput()).toHaveValue("B"));
  expect(useCodexStore.getState().entries[0]).toMatchObject({
    summary: "B",
    version: 2,
  });
  await reopenDetail(entry.name);
  expect(summaryInput()).toHaveValue("B");
  await edit("summary", "C");
  await flush();
  expect(log.at(-1)).toMatchObject({ base: 2, ok: true });
  expect(row()).toMatchObject({ summary: "C", version: 3 });
});

it.each(
  (["summary", "content", "notes"] as const).flatMap((field) =>
    [
      "未編集",
      "入力済み",
      "保存開始済み",
      "未送出・未編集",
      "未送出・入力済み",
      "未送出・保存開始済み",
      "再読失敗・未編集",
      "再読失敗・入力済み",
      "再読失敗・保存開始済み",
    ].map((order) => ({ field, order })),
  ),
)(
  "退避元の応答前に再表示した $field は未表示の追記を上書きしない（$order）",
  async ({ field, order }) => {
    await open(field);
    const gate = deferred<void>();
    const rereadFailed = order.startsWith("再読失敗");
    const untouched = order.endsWith("未編集");
    if (rereadFailed) failReread();
    await edit(field, "AB");
    const read = order.startsWith("未送出") ? pauseRead(1) : null;
    if (!read) holdReply = gate.promise;
    await act(async () => useCodexStore.getState().setSelectedEntry(null));
    if (read) await read.wait();
    else await waitFor(() => expect(stored(field)).toBe("AB"));
    await openDetail(1);
    if (field === "notes")
      await click(screen.getByTestId("detail-tab-research"));
    const value = () =>
      field === "summary"
        ? summaryInput().value
        : editorIn(detail())?.getText();
    await waitFor(() =>
      expect(value()).toBe(field === "summary" ? "" : body(entry[field])),
    );
    if (!untouched) await edit(field, "AC");
    const trySave = () => flushAllAutoSaves().catch((error: unknown) => error);
    const saving = order.endsWith("保存開始済み") ? trySave() : null;
    await act(async () => {
      await Promise.resolve();
      read?.resume();
      gate.resolve();
    });
    if (untouched) {
      if (rereadFailed || field === "summary") {
        await waitFor(() => expect(value()).toBe("AB"));
        await flush();
        expect(log).toHaveLength(1);
        expect(row().version).toBe(1);
        expect(dirty()).toBe(false);
        await edit(field, "AC");
        await flush();
        expect(stored(field)).toBe("AC");
        expect(row().version).toBe(2);
        return;
      }
      expect(value()).toBe(body(entry[field]));
      await edit(field, "AC");
    }
    await act(async () => {
      expect.soft(await (saving ?? trySave())).toBeInstanceOf(AggregateError);
    });
    expect({
      writes: log.map(({ base, ok }) => ({ base, ok })),
      version: row().version,
      stored: stored(field),
      shown: value(),
      dirty: dirty(),
      banner: !!within(detail()).queryByTestId("external-edit-conflict"),
    }).toEqual({
      writes: [{ base: 0, ok: true }],
      version: 1,
      stored: "AB",
      shown: "AC",
      dirty: true,
      banner: true,
    });
    expectDraftConflict();
    await click(screen.getByTestId("external-edit-keep"));
    await flush();
    expect(log.at(-1)).toMatchObject({ base: 1, ok: true });
    expect(stored(field)).toBe("AC");
    expect(dirty()).toBe(false);
  },
);

it.each(["content", "notes"] as const)(
  "再読の追越し後も %s は送った値が土台になり、戻して保持できる",
  async (field) => {
    await open(field);
    await edit(field, "A");
    await flush();
    const original = row()[field];
    afterWrite = () => {
      afterWrite = undefined;
      advanceOutside("summary", "X");
    };
    await edit(field, "B");
    await flush();
    expect(stored(field)).toBe("B");
    expect(row().version).toBe(3);
    expect.soft(dirty()).toBe(false);
    await edit(field, "A");
    conflict();
    await click(screen.getByTestId("external-edit-keep"));
    await flush();
    expect(row()).toMatchObject({
      [field]: original,
      version: 4,
      summary: "X",
    });
    expect(log.at(-1)).toEqual({
      base: 3,
      ok: true,
      sent: { [field]: original },
    });
    expect(dirty()).toBe(false);
    await reopenDetail(entry.name);
    if (field === "notes")
      await click(screen.getByTestId("detail-tab-research"));
    await waitFor(() => expect(editorIn(detail())?.getText()).toBe("A"));
  },
);

it.each([1, 2])(
  "保存先が同値なら概要だけ次の照合版を進める（読取り%d）",
  async (n) => {
    db.prepare("UPDATE codex_entries SET summary='A', version=1").run();
    await open("summary");
    const read = pauseRead(n);
    await edit("summary", "B");
    const saving = flushAllAutoSaves();
    await read.wait();
    const raw = marked("B");
    const outside = entry.content!.replace(beforeBody, "X");
    db.prepare("UPDATE codex_entries SET version=2, summary=?, content=?").run(
      raw,
      outside,
    );
    await act(async () => {
      read.resume();
      await expect(saving).resolves.toBeUndefined();
    });
    expect(log).toEqual([]);
    expect(row()).toMatchObject({ version: 2, summary: raw });
    const { entries, selectedEntry } = useCodexStore.getState();
    expect(entries[0]).toMatchObject({ version: 2, summary: raw });
    expect(selectedEntry).toMatchObject({ version: 2, summary: raw });
    expect(dirty()).toBe(false);
    await edit("summary", "C");
    await act(async () => {
      await expect(flushAllAutoSaves()).resolves.toBeUndefined();
    });
    expectSaved(0, 2, { summary: "C" });
    expect(row()).toMatchObject({ version: 3, summary: "C" });
    await edit("content", "D");
    await act(async () => {
      await expect(flushAllAutoSaves()).rejects.toThrow("not persisted");
    });
    expect(log.at(-1)).toMatchObject({ base: 1, ok: false });
    expect(stored("content")).toBe("X");
  },
);

const settle = () =>
  act(async () => {
    await flushAllAutoSaves().catch(() => {});
  });

it("再読失敗のメモを同値確認した後、外部がメモを初期値に戻しても見ていない版で上書きしない", async () => {
  db.prepare("UPDATE codex_entries SET summary='A', version=1").run();
  await open("summary");
  failReread();
  await edit("notes", "M");
  await settle();
  expect(row().version).toBe(2);
  expect(stored("notes")).toBe("M");
  advanceOutside("summary", "X");
  // 再試行：保存先の M を同値確認し、メモの土台だけ M にする。
  await settle();
  expect(log).toHaveLength(1);
  db.prepare("UPDATE codex_entries SET summary='B', notes=?, version=4").run(
    entry.notes,
  );
  await click(screen.getByTestId("detail-tab-details"));
  await edit("summary", "B");
  await flush();
  expect(log).toHaveLength(1);
  await click(screen.getByTestId("detail-tab-research"));
  await edit("notes", "M2");
  await settle();
  expect(log.filter((write) => write.ok)).toHaveLength(1);
  expect(row()).toMatchObject({ notes: entry.notes, version: 4 });
});

it("旧画面のメモ保存が成功した後、未編集で開き直した画面から概要だけを保存できる", async () => {
  db.prepare("UPDATE codex_entries SET summary='A', version=1").run();
  await open("notes");
  const gate = deferred<void>();
  holdReply = gate.promise;
  await edit("notes", "B");
  await reopenDetail(entry.name);
  expect(stored("notes")).toBe("B");
  expect(row().version).toBe(2);
  await act(async () => gate.resolve());
  await flush();
  expect(log).toHaveLength(1);
  await click(screen.getByTestId("detail-tab-details"));
  await edit("summary", "S");
  await flush();
  expectSaved(1, 2, { summary: "S" });
  expect(row()).toMatchObject({ summary: "S", version: 3 });
  expect(stored("notes")).toBe("B");
});

it("旧画面のメモ保存の後に外部が概要を変えたら、欄の照合版で概要を上書きしない", async () => {
  db.prepare("UPDATE codex_entries SET summary='A', version=1").run();
  await open("notes");
  const gate = deferred<void>();
  holdReply = gate.promise;
  await edit("notes", "B");
  await reopenDetail(entry.name);
  await act(async () => gate.resolve());
  await flush();
  advanceOutside("summary", "X");
  await click(screen.getByTestId("detail-tab-details"));
  await edit("summary", "S");
  await act(async () => {
    await expect(flushAllAutoSaves()).rejects.toThrow("not persisted");
  });
  expect(log.at(-1)).toMatchObject({ base: 2, ok: false });
  expect(row()).toMatchObject({ summary: "X", version: 3 });
  expect(stored("notes")).toBe("B");
  expect(toasts()).toContain(t("codex.store.editConflict"));
});

// 同値で省いた時は共通版を進めない（残る制限：次の別欄は既存の拒否になり、開き直すと通る）。
it("自分の保存の後に保存先が同値でも共通版を進めず、別欄は拒否の後に開き直して保存できる", async () => {
  db.prepare("UPDATE codex_entries SET summary='A', version=1").run();
  await open("summary");
  await edit("summary", "S");
  await flush();
  expect(row()).toMatchObject({ summary: "S", version: 2 });
  advanceOutside("summary", "B");
  await edit("summary", "B");
  await flush();
  expect(log).toHaveLength(1);
  await edit("content", "D");
  await act(async () => {
    await expect(flushAllAutoSaves()).rejects.toThrow("not persisted");
  });
  expect(log.at(-1)).toMatchObject({ base: 2, ok: false });
  expect(stored("content")).toBe(beforeBody);
  expect(toasts()).toContain(t("codex.store.editConflict"));
  await reopenDetail(entry.name);
  await flush();
  expect(log.at(-1)).toMatchObject({ base: 3, ok: true });
  expect(row()).toMatchObject({ summary: "B", version: 4 });
  expect(stored("content")).toBe("D");
});

it("概要を表示上の元の値に戻して開き直しても raw と版と Feed を保つ", async () => {
  const raw = marked("A\r\nA");
  db.prepare("UPDATE codex_entries SET summary=? WHERE id=?").run(
    raw,
    entry.id,
  );
  await open("summary");
  expect(summaryInput()).toHaveValue("A\nA");
  await edit("summary", "B");
  await edit("summary", "A\nA");
  await flush();
  expect(log).toEqual([]);
  expect(row()).toMatchObject({ summary: raw, version: entry.version });
  expect(db.prepare("SELECT count(*) AS n FROM change_events").get()?.n).toBe(
    0,
  );
  await act(async () => useCodexStore.getState().setSelectedEntry(null));
  await openDetail(1);
  expect(summaryInput()).toHaveValue("A\nA");
  await edit("summary", "B");
  await flush();
  expectSaved(0, entry.version, { summary: "B" });
  expect(row()).toMatchObject({ summary: "B", version: entry.version + 1 });
});

it.each([false, true])(
  "先行保存中に元に戻すと実書込版で後続保存する (再読の追越し=%s)",
  async (outside) => {
    db.prepare(
      "UPDATE codex_entries SET version=1, summary='A' WHERE id=?",
    ).run(entry.id);
    await open("summary");
    const receipt = deferred<void>();
    holdReply = receipt.promise;
    await edit("summary", "B");
    const saving = flushAllAutoSaves();
    await waitFor(() =>
      expect(row()).toMatchObject({ version: 2, summary: "B" }),
    );
    await edit("summary", "A");
    if (outside) advanceOutside("summary", "C");
    await act(async () => {
      receipt.resolve();
      if (outside) await expect(saving).rejects.toThrow("not persisted");
      else await saving;
    });
    expect(summaryInput()).toHaveValue("A");
    expect(log).toEqual([
      { base: 1, ok: true, sent: { summary: "B" } },
      { base: 2, ok: !outside, sent: { summary: "A" } },
    ]);
    expect(row()).toMatchObject({ version: 3, summary: outside ? "C" : "A" });
    expect(
      useEditorSessionStore
        .getState()
        .isDocumentDirty({ kind: "codex", id: entry.id, phaseId: null }),
    ).toBe(outside);
  },
);

it("生成結果の CRLF が表示と同値なら概要の raw・版・Feed を変えない", async () => {
  await useProjectStore.getState().refreshProjects();
  const raw = marked("a\nb");
  db.prepare("UPDATE codex_entries SET summary=?").run(raw);
  await open("summary");
  expect(summaryInput()).toHaveValue("a\nb");
  await edit("summary", "");
  summaryReply = Promise.resolve("a\r\nb");
  await click(screen.getByTestId("codex-generate-summary"));
  await waitFor(() => expect(summaryRequests).toBe(1));
  await flush();
  expect(row()).toMatchObject({ summary: raw, version: 0 });
  expect(log).toEqual([]);
  expect(db.prepare("SELECT count(*) AS n FROM change_events").get()?.n).toBe(
    0,
  );
  expect(summaryInput()).toHaveValue("a\nb");
  expect(dirty()).toBe(false);
});

it("モバイルの種別だけの保存で出典付き概要を変更せず差分にも載せない", async () => {
  const raw = marked("A");
  db.prepare("UPDATE codex_entries SET summary=?").run(raw);
  await open("summary");
  await act(async () => {
    const store = useCodexStore.getState();
    expect(
      await store.saveTypeAndSummary(entry.id, {
        type: "location",
        summary: store.selectedEntry!.summary!,
      }),
    ).toBe(true);
  });
  expect(row()).toMatchObject({ type: "location", summary: raw, version: 1 });
  const event = db.prepare("SELECT payload FROM change_events").get();
  expect(JSON.parse(String(event?.payload))).toEqual({ fields: ["type"] });
  expect(log).toEqual([{ base: 0, ok: true, sent: { type: "location" } }]);
});

// ConnectedCodexSurface（MobileWorkspaceSurfaces.tsx）と同じ配線で、モバイルの保存入口を通す。
function MobileCodex() {
  const entries = useCodexStore((state) => state.entries);
  const selected = useCodexStore((state) => state.selectedEntry);
  return (
    <PhoneCodexNavigator
      entries={entries.map((row) => ({
        id: row.id,
        name: row.name,
        type: row.type,
        summary: row.summary ?? undefined,
      }))}
      entryTypes={["character", "location"].map((value) => ({
        value,
        label: value,
      }))}
      selectedEntryId={selected?.id ?? null}
      onSaveEntry={(entryId, edits) =>
        useCodexStore.getState().saveTypeAndSummary(entryId, edits)
      }
    />
  );
}

it("モバイル画面で前後に空白のある出典付き概要に触れず種別だけ保存しても概要を送らない", async () => {
  const raw = `\n  ${marked("A")}\n`;
  db.prepare("UPDATE codex_entries SET summary=?").run(raw);
  await open("summary");
  render(<MobileCodex />);
  const phone = within(
    document.querySelector<HTMLElement>("[data-phone-codex-navigator]")!,
  );
  const [select] = phone.getAllByRole("combobox");
  expect(phone.getByRole("textbox")).toHaveValue(raw);
  fireEvent.change(select!, { target: { value: "location" } });
  await act(async () => {
    fireEvent.submit(select!.closest("form")!);
  });
  await waitFor(() => expect(row().type).toBe("location"));
  expect(row()).toMatchObject({ summary: raw, version: 1 });
  const event = db.prepare("SELECT payload FROM change_events").get();
  expect(JSON.parse(String(event?.payload))).toEqual({ fields: ["type"] });
  expect(log).toEqual([{ base: 0, ok: true, sent: { type: "location" } }]);
});

it.each(["概要を消去", "別欄を保存", "本文を編集"])(
  "生成の後に%s：開始済みの保存では破棄せず、新しい入力では破棄する",
  async (order) => {
    await useProjectStore.getState().refreshProjects();
    if (order === "概要を消去")
      db.prepare("UPDATE codex_entries SET summary='A'").run();
    await open("summary");
    if (order === "概要を消去") await edit("summary", "");
    if (order === "別欄を保存") {
      await edit("notes", "N");
      await click(screen.getByTestId("detail-tab-details"));
    }
    const reply = deferred<string>();
    summaryReply = reply.promise;
    await click(screen.getByTestId("codex-generate-summary"));
    await waitFor(() => expect(summaryRequests).toBe(1));
    if (order === "本文を編集") {
      await edit("content", "D");
      expect(log).toEqual([]);
    } else {
      await waitFor(() => expect(row().version).toBe(1), { timeout: 4000 });
      await waitFor(() => expect(dirty()).toBe(false));
    }
    await act(async () => reply.resolve("G"));
    await waitFor(() =>
      expect(
        screen.queryByTestId<HTMLButtonElement>("codex-generate-summary")
          ?.disabled,
      ).not.toBe(true),
    );
    const expected = order === "本文を編集" ? "" : "G";
    expect.soft(summaryInput().value).toBe(expected);
    await flush();
    expect(row().summary).toBe(expected);
    if (order === "本文を編集") {
      expect(stored("content")).toBe("D");
      expect(log.some(({ sent }) => "summary" in sent)).toBe(false);
    } else
      expect(log.at(-1)).toEqual({ base: 1, ok: true, sent: { summary: "G" } });
  },
);

it("中央の入力直後、描画フレーム前に返った概要を適用しない", async () => {
  await useProjectStore.getState().refreshProjects();
  await open("central");
  const reply = deferred<string>();
  summaryReply = reply.promise;
  await click(screen.getByTestId("codex-generate-summary"));
  await waitFor(() => expect(summaryRequests).toBe(1));
  const frames: FrameRequestCallback[] = [];
  const raf = vi
    .spyOn(globalThis, "requestAnimationFrame")
    .mockImplementation((cb) => frames.push(cb));
  try {
    await edit("central", "D");
    const live =
      useSceneContentStore.getState().liveContent[encodeDocumentKey(detailKey)];
    expect(body(JSON.stringify(live))).toBe("D");
    expect(frames.length).toBeGreaterThan(0);
    await act(async () => reply.resolve("G"));
    await waitFor(() =>
      expect(
        screen.queryByTestId<HTMLButtonElement>("codex-generate-summary")
          ?.disabled,
      ).not.toBe(true),
    );
    expect.soft(summaryInput()).toHaveValue("");
  } finally {
    raf.mockRestore();
    await act(async () => frames.forEach((frame) => frame(performance.now())));
  }
  await flush();
  expect(stored("content")).toBe("D");
  expect(row().summary).toBe("");
  expect(log.some(({ sent }) => "summary" in sent)).toBe(false);
});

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
  const undoReply = deferred<void>();
  holdReply = undoReply.promise;
  await click(screen.getByTestId("history-undo"));
  expect(useGlobalHistoryStore.getState().isReplaying).toBe(true);
  await act(async () => reply.resolve("late AI summary"));
  await waitFor(() =>
    expect(screen.getByTestId("codex-generate-summary")).toBeEnabled(),
  );
  expect(summaryInput()).toHaveValue("");
  expect(
    useEditorSessionStore
      .getState()
      .isDocumentDirty({ kind: "codex", id: entry.id, phaseId: null }),
  ).toBe(false);
  await act(async () => undoReply.resolve());
  expect(summaryInput()).toHaveValue("restored summary");
  await flush();
  expect(row()).toMatchObject({ summary: "restored summary", version: 2 });
  expect(log).toHaveLength(2);
});

// master の順序（Undo の完了後に応答が届く）も残す。履歴再生の後まで生成世代の失効が続く。
it("Undo 完了後に届いた概要の生成応答も、復元した概要を上書きしない", async () => {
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
  expect(useGlobalHistoryStore.getState().isReplaying).toBe(false);
  expect(summaryInput()).toHaveValue("restored summary");
  const writes = log.length;
  await act(async () => reply.resolve("late AI summary"));
  await act(async () => new Promise((done) => setTimeout(done, 0)));
  // 概要が空でなくなったので生成ボタンは出ない。
  expect(screen.queryByTestId("codex-generate-summary")).toBeNull();
  expect(summaryInput()).toHaveValue("restored summary");
  expect(dirty()).toBe(false);
  await flush();
  expect(row()).toMatchObject({ summary: "restored summary", version: 2 });
  expect(log).toHaveLength(writes);
  expect(dirty()).toBe(false);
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
