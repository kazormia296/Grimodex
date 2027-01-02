// @vitest-environment happy-dom
// Renderer is real. Electron IPC uses an in-memory version-checked SQLite fixture.
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { getTableColumns, getTableName } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  summaryDisplay,
  summaryDocFromPlain,
} from "@/../electron/shared/summaryDocument";
import {
  isSummaryEditorDom,
  replaceSummary,
  summaryText,
} from "./components/summaryField.testSupport";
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
import {
  acquireQuiescenceLease,
  isQuiescenceLeaseActive,
} from "@/application/lifecycle/quiescenceLease";
import {
  captureAiAuditExportIdentity,
  runAiAuditExportBoundary,
} from "@/features/ai-audit/exportBoundary";
import { flushStrictQuiescence } from "@/application/lifecycle/quiescenceCoordinator";
import { acquireQuiescenceLeaseAfterTimelapseGenesis } from "@/features/timelapse/genesisQuiescence";
import { AdaptiveWorkspaceShell } from "@/features/layout/adaptive/AdaptiveWorkspaceShell";
import { ConnectedMobileWorkspaceSurface } from "@/features/layout/adaptive/MobileWorkspaceSurfaces";
import { useCompactNavigationStore } from "@/features/layout/adaptive/compactNavigationStore";
import { getCodexEntry } from "./api";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { HistoryButtons } from "@/features/history/HistoryButtons";
import { CodexManagementPanel } from "./CodexManagementPanel";
import { CodexDetailContent } from "./components/CodexDetailContent";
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

// 混んだ機械では、手順の途中で概要（1 秒）や本文（2 秒）の自動保存が先に走り、版が
// 1 つ進む。それが困る試験だけ delayMs を入れて時間での発火を遠ざけ、保存は flush()
// で起こす。null の間は製品の間隔のまま。
const autoSaveHold = vi.hoisted(() => ({ delayMs: null as number | null }));
vi.mock("@/hooks/useAutoSave", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useAutoSave")>();
  return {
    ...actual,
    useAutoSave: (
      saveFn: Parameters<typeof actual.useAutoSave>[0],
      delayMs?: number,
      lifecycle?: Parameters<typeof actual.useAutoSave>[2],
    ) => actual.useAutoSave(saveFn, autoSaveHold.delayMs ?? delayMs, lifecycle),
  };
});
const holdAutoSaveTimers = () => {
  autoSaveHold.delayMs = 60 * 60 * 1000;
};

// 混んだ機械では画面の読込みと保存の反映が既定の 1 秒と 5 秒を超えるので、
// 待ちと試験の上限を延ばす。固定の時間だけ待つ箇所の長さは変わらない。
configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 60_000 });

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
let holdRead: Promise<void> | undefined;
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
          try {
            const statement = db.prepare(args?.sql ?? "");
            const params = args?.params ?? [];
            if (holdRead && args?.sql?.includes('from "codex_entries"')) {
              expect(params).toEqual([entry.id, projectId]);
              const wait = holdRead;
              holdRead = undefined;
              await wait;
            }
            if (statement.columns().length)
              return ok({ rows: statement.all(...params) });
            statement.run(...params);
          } catch (error) {
            if (!String(error).includes("no such table")) throw error;
          }
          return ok({ rows: [] });
        }
        if (command === "extract_codex_candidates") {
          const forAi = {
            surface: "Rinny",
            lemma: "Rinny",
            count: 2,
            context: "Rinny went home.",
          };
          return ok(
            candidateEnabled
              ? [{ ...forAi, firstSceneId: "scene-1", forAi }]
              : [],
          );
        }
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
  autoSaveHold.delayMs = null;
});

const nameInput = () =>
  screen.getByTestId("codex-detail-name") as HTMLInputElement;
const summaryInput = () => screen.getByTestId("codex-detail-summary");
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
  Array.from(
    container.querySelectorAll<HTMLElement & { editor?: Editor }>(
      ".ProseMirror",
    ),
  ).find((el) => !isSummaryEditorDom(el))?.editor;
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
    replaceSummary(summaryInput(), value);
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
  return field === "summary"
    ? summaryDisplay(row().summary as string)
    : body(row()[field]);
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
    if (field === "summary") replaceSummary(input, draft);
    else fireEvent.change(input, { target: { value: draft } });
    await undo();
    expect(input).toBeInTheDocument();
    if (field === "summary") expect(summaryText(input)).toBe(draft);
    else expect(input).toHaveValue(draft);
    if (field === "summary") {
      await flush();
      expect(row()).toMatchObject({
        name: entry.name,
        summary: summaryDocFromPlain(draft),
        version: 3,
      });
      expectSaved(2, 2, { summary: summaryDocFromPlain(draft) });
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

const reasons = [
  "project-load",
  "workspace-open",
  "window-close",
  "audit-export",
] as const;
describe.each(reasons)("狭い画面の Codex 保存と静止: %s", (reason) => {
  const button = (key: string) => screen.getByRole("button", { name: t(key) });
  const save = "mobileWorkspace.surfaces.codex.save";
  const keep = "externalWrite.keepMine";
  const sent = { summary: ` ${draft} ` };
  const conflict = { base: entry.version, ok: false, sent };
  let pause: ReturnType<typeof deferred<void>>;

  beforeEach(async () => {
    pause = deferred<void>();
    vi.stubGlobal("innerWidth", 390);
    useCompactNavigationStore.getState().openSurface("codex");
    const codex = (
      <ConnectedMobileWorkspaceSurface
        surface="codex"
        onOpenSettings={vi.fn()}
      />
    );
    render(<AdaptiveWorkspaceShell editor={null} mobileSurfaces={{ codex }} />);
    await click(await screen.findByRole("button", { name: /Entry One/ }));
    const field = screen.getByRole("textbox");
    fireEvent.change(field, { target: { value: ` ${draft} ` } });
  });

  afterEach(async () => {
    holdRead = undefined;
    await act(async () => {
      pause.resolve();
      useCompactNavigationStore.getState().reset();
    });
    vi.unstubAllGlobals();
  });

  async function pauseSelect(key: string) {
    holdRead = pause.promise;
    await click(button(key));
    expect(holdRead).toBeUndefined();
    expect(log).toEqual(key === keep ? [conflict] : []);
  }

  function widen() {
    vi.stubGlobal("innerWidth", 720);
    fireEvent(window, new Event("resize"));
    expect(screen.queryByRole("textbox")).toBeNull();
  }

  if (reason === "audit-export") {
    it("保存の最初の SELECT 中に欄を外して監査の書き出しを始めても一度書く", async () => {
      await pauseSelect(save);
      widen();
      await act(async () => {
        const identity = captureAiAuditExportIdentity(projectId);
        // 更新後の再取得が閉じられ、書き出し自体は断られてもよい。
        const audit = Promise.allSettled([
          runAiAuditExportBoundary(identity, async () => {}),
        ]);
        try {
          await waitFor(() =>
            expect(isQuiescenceLeaseActive(reason)).toBe(true),
          );
        } finally {
          pause.resolve();
          await audit;
        }
      });
      expect(isQuiescenceLeaseActive(reason)).toBe(false);
      expect(log).toEqual([{ base: entry.version, ok: true, sent }]);
      expect(row()).toMatchObject({
        type: entry.type,
        ...sent,
        version: entry.version + 1,
      });
    });
    return;
  }

  async function quiesce() {
    const start = log.length;
    let writesAtLease: number | undefined;
    const pending = acquireQuiescenceLeaseAfterTimelapseGenesis(reason, {
      allowDegraded: true,
    }).then(async (lease) => {
      try {
        writesAtLease = log.length;
        await flushStrictQuiescence();
        if (reason !== "window-close") {
          const read = getCodexEntry(projectId, entry.id);
          await expect(read).rejects.toThrow("Failed query");
        }
      } finally {
        lease.release();
      }
    });
    // 切替は枠の前、終了は枠の中の editor-writes まで進ませる。
    await new Promise((resolve) => setTimeout(resolve, 0));
    const closing = reason === "window-close";
    expect.soft(isQuiescenceLeaseActive(reason)).toBe(closing);
    expect.soft(writesAtLease).toBe(closing ? start : undefined);
    pause.resolve();
    await pending;
    if (!closing) expect(writesAtLease).toBe(log.length);
  }

  it("名前だけが変わった版競合の応答を待って成功する", async () => {
    db.exec("UPDATE codex_entries SET name='other', version=1");
    holdReply = pause.promise;
    await click(button(save));
    expect(log).toEqual([conflict]);
    await act(quiesce);
    expect(log).toEqual([conflict]);
    expect(button(keep)).toBeEnabled();
  });

  const saves = [
    ["保存", false],
    ["保持", false],
    ["保存", true],
    ["保持", true],
  ] as const;
  const switches = [...saves, ["外の変更", true], ["書込失敗", false]] as const;
  const cases = reason === "window-close" ? saves : switches;
  it.each(cases)("%s の SELECT を待つ（幅変更: %s）", async (action, wide) => {
    if (action === "保持") {
      advanceOutside("summary", "outside");
      await click(button(save));
      expect(row()).toMatchObject({ summary: "outside", version: 1 });
    }
    await pauseSelect(action === "保持" ? keep : save);
    const start = log.length;
    if (wide) widen();
    if (action === "保持" || action === "外の変更") {
      advanceOutside("summary", "newer");
    }
    if (action === "書込失敗") {
      db.exec(
        "CREATE TRIGGER fail BEFORE UPDATE ON codex_entries BEGIN SELECT RAISE(ABORT, 'write failed'); END",
      );
      await act(async () => {
        await expect(quiesce()).rejects.toThrow(
          "One or more editor writes failed",
        );
      });
      return;
    }
    await act(quiesce);
    if (action === "外の変更") {
      expect(log).toEqual([conflict]);
      expect(row()).toMatchObject({ summary: "newer", version: 1 });
      return;
    }
    const base = action === "保持" ? 2 : entry.version;
    expectSaved(start, base, sent);
    expect(row()).toMatchObject({
      type: entry.type,
      ...sent,
      version: base + 1,
    });
    expect(useCodexStore.getState().entries[0]).toMatchObject({
      ...entry,
      ...sent,
      version: base + 1,
    });
  });
});

it("終了の静止中は押し済みの種別・概要保存だけを書き切る", async () => {
  const save = useCodexStore.getState().saveTypeAndSummary;
  const edits = { type: entry.type, summary: "before close" };
  const pending = save(entry.id, edits, entry);
  const lease = acquireQuiescenceLease("window-close");
  try {
    const late = save(entry.id, { ...edits, summary: "too late" }, entry);
    await expect(pending).resolves.toMatchObject({ status: "saved" });
    await expect(late).resolves.toEqual({ status: "failed" });
    expect(log).toEqual([{ base: entry.version, ok: true, sent: edits }]);
    expect(row().summary).toBe(edits.summary);
  } finally {
    lease.release();
  }
});

it("cannot overwrite restored summary with a delayed generated summary", async () => {
  await useProjectStore.getState().refreshProjects();
  db.prepare(
    "UPDATE codex_entries SET summary='restored summary' WHERE id=?",
  ).run(entry.id);
  mount();
  await openDetail(1);
  await act(async () => {
    const store = useCodexStore.getState();
    await store.saveTypeAndSummary(
      entry.id,
      { type: "character", summary: "" },
      store.entries.find((item) => item.id === entry.id)!,
    );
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
  const before = summaryText(summaryInput());
  const count = log.length;
  const button = screen.getByTestId("codex-generate-summary");
  expect(button).toBeDisabled();
  await act(async () => {
    reply.resolve("late AI summary");
  });
  await waitFor(() => {
    if (button.isConnected) expect(button).toBeEnabled();
  });
  expect(summaryText(summaryInput())).toBe(before);
  await act(async () => {
    await flushAllAutoSaves();
  });
  expect(log).toHaveLength(count);
  expect(row()).toMatchObject({ summary: "restored summary", version: 2 });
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

it.each([
  ["type form", { type: "location", summary: "" }],
  ["type form without summary", { type: "location" }],
  ["ruby registration", null],
] as const)(
  "announces undo and redo from %s to the open renderers",
  async (_, edits) => {
    mount();
    await openDetail(1);
    await act(async () => {
      const store = useCodexStore.getState();
      if (edits) {
        const seen = store.entries.find((item) => item.id === entry.id)!;
        const saved = await store.saveTypeAndSummary(entry.id, edits, seen);
        expect(saved.status).toBe("saved");
      } else {
        const saved = await store.registerRubyReading(
          entry.id,
          "original alias",
          "ruby reading",
        );
        expect(saved).toBe(true);
      }
      store.setSelectedEntry(null);
    });
    await openDetail(1);
    await openCenter(1);
    await undo();
    if (edits) {
      expect(screen.getByTestId("codex-detail-type")).toHaveTextContent(
        t("codex.character"),
      );
      expect(log[0].sent).toStrictEqual(edits);
      expect(log[1].sent).toStrictEqual({ type: "character" });
    } else expect(row().readings).toBe(entry.readings);
    await replay("redo");
    if (edits) expect(log[2].sent).toStrictEqual({ type: "location" });
    await edit("summary");
    await flush();
    expectSaved(3, 3, { summary: summaryDocFromPlain(draft) });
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

describe("詳細の別名と読みの保存", () => {
  async function openTracking() {
    await useCodexStore.getState().loadEntries();
    const [loaded] = useCodexStore.getState().entries;
    await act(async () => {
      render(
        <CodexDetailContent
          entry={loaded}
          initialTab="tracking"
          onDelete={vi.fn()}
        />,
      );
    });
  }

  it.each(["[", "{}", '"x"'])(
    "別名が %s でも、改名で別名と除外別名の原文を保ち、名前の読みだけ移す",
    async (aliases) => {
      const excludedAliases = " [ ";
      const others = {
        別名: ["べつめい", " 別称 ", "べつめい"],
        旧称: ["きゅうしょう"],
      };
      const primary = ["なまえ", "めい"];
      db.prepare(
        "UPDATE codex_entries SET aliases=?, excluded_aliases=?, readings=? WHERE id=?",
      ).run(
        aliases,
        excludedAliases,
        JSON.stringify({ [entry.name]: primary, ...others }),
        entry.id,
      );
      await openTracking();
      await rename();
      expect(row()).toMatchObject({
        name: "Renamed",
        aliases,
        excludedAliases,
        version: 1,
      });
      expect(JSON.parse(String(row().readings))).toEqual({
        Renamed: primary,
        ...others,
      });
      expect(log[0].sent).not.toHaveProperty("aliases");
      expect(log[0].sent).not.toHaveProperty("excludedAliases");
    },
  );

  it.each(["[", "[]", '"x"'])(
    "読みが %s なら改名しても読みの列を書かない",
    async (readings) => {
      db.prepare(
        "UPDATE codex_entries SET aliases='[', readings=? WHERE id=?",
      ).run(readings, entry.id);
      await openTracking();
      await rename();
      expect(log[0].sent).toEqual({ name: "Renamed" });
      expect(row()).toMatchObject({ aliases: "[", readings, version: 1 });
    },
  );

  it("読めない別名の列に別名を足しても、読みの列は動かさない", async () => {
    const readings = JSON.stringify({ 旧別名: ["ふるいよみ"] });
    db.prepare(
      "UPDATE codex_entries SET aliases='[', readings=? WHERE id=?",
    ).run(readings, entry.id);
    await openTracking();
    await addAlias("新しい別名");
    await waitFor(() =>
      expect(row()).toMatchObject({ aliases: '["新しい別名"]' }),
    );
    expect(row().readings).toBe(readings);
  });

  it("配列を読めない欄は、追加すると原文を新しい一覧に置き換えて保存する", async () => {
    db.prepare(
      "UPDATE codex_entries SET aliases='[', excluded_aliases='{}' WHERE id=?",
    ).run(entry.id);
    await openTracking();
    expect(log).toEqual([]);
    expect(screen.getByTestId("aliases-add-button")).toBeEnabled();
    expect(screen.getByTestId("excluded-aliases-add-button")).toBeEnabled();
    await addAlias("追加");
    await waitFor(() => expect(row()).toMatchObject({ aliases: '["追加"]' }));
  });

  it("有効な空配列なら改名時に表記のない読みを整理する", async () => {
    db.prepare(
      "UPDATE codex_entries SET aliases='[]', readings=? WHERE id=?",
    ).run(
      JSON.stringify({ [entry.name]: ["なまえ"], 旧称: ["きゅうしょう"] }),
      entry.id,
    );
    await openTracking();
    await rename();
    expect(JSON.parse(String(row().readings))).toEqual({ Renamed: ["なまえ"] });
  });

  it.each([
    ["aliases", "aliases"],
    ["excludedAliases", "excluded-aliases"],
  ] as const)(
    "%s の追加・削除で、表示の文字として保存する",
    async (column, field) => {
      const raw = JSON.stringify(["1", 1, true]);
      db.prepare(
        "UPDATE codex_entries SET aliases=?, excluded_aliases=? WHERE id=?",
      ).run(raw, raw, entry.id);
      await openTracking();
      await click(screen.getByTestId(`${field}-add-button`));
      const input = screen.getByTestId(`${field}-input`);
      fireEvent.change(input, { target: { value: "x" } });
      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter" });
      });
      const saved = () => JSON.parse(String(row()[column]));
      expect(saved()).toEqual(["1", "1", "true", "x"]);
      await click(screen.getByTestId(`${field}-remove-0`));
      expect(saved()).toEqual(["1", "true", "x"]);
      await click(screen.getByTestId(`${field}-remove-0`));
      expect(saved()).toEqual(["true", "x"]);
      const other = column === "aliases" ? "excludedAliases" : "aliases";
      expect(row()[other]).toBe(raw);
    },
  );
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
  holdAutoSaveTimers();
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
  if (field === "summary") replaceSummary(input!, draft);
  else if (input) fireEvent.change(input, { target: { value: draft } });
  else await edit("central");
  const operation = field === "title" || field === "aliases" ? "type" : "name";
  await applyOutsideWrite(operation);
  if (field === "summary") expect(summaryText(input!)).toBe(draft);
  else if (input) expect(input).toHaveValue(draft);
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
    // 本文の編集中に一覧だけが先に新しい版を受け取る。
    await act(async () => useCodexStore.getState().loadEntries());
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
  holdAutoSaveTimers();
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
  // 段階の解決条件が変わると中央も読み直すので、書けるようになるまで待つ。
  await waitFor(() => expect(central()?.isEditable).toBe(true));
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
    summary: summaryDocFromPlain("Saved summary"),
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
