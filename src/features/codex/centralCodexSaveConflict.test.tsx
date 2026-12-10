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
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Editor } from "@tiptap/core";
import { SceneEditor } from "@/features/tree/SceneEditor";
import { EditorPane } from "@/features/editor/EditorPane";
import { useTreeStore } from "@/features/tree/treeStore";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import {
  _resetRetainedEditorRecoveryDraftsForTests,
  saveScene,
} from "@/features/editor/editorSaveRegistry";
import { _resetRecorderForTests } from "@/features/timelapse/recorder";
import { useProjectStore } from "@/features/project/projectStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import i18next from "@/lib/i18n";
import { useTabStore } from "@/features/editor/tabStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import {
  changeEvents,
  codexEntries,
  codexTypes,
  codexEntryPhases,
  codexPhaseDetailOverrides,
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
  pollExternalWritesForTest,
  startExternalWriteFeed,
  stopExternalWriteFeed,
} from "@/features/concurrency/externalWriteFeed";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useCodexStore } from "./codexStore";
import { usePhaseStore } from "./phaseStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { ConnectedMobileWorkspaceSurface } from "@/features/layout/adaptive/MobileWorkspaceSurfaces";
import { useCompactNavigationStore } from "@/features/layout/adaptive/compactNavigationStore";

const projectId = "project-1";
const workspacePath = "/undo-test.gdx";
const timestamp = "2026-01-01T00:00:00.000Z";
const phaseId = "phase-1";
const entry = {
  id: "entry-1",
  projectId,
  type: "character",
  name: "リン",
  content:
    '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"リン stored body"}]}]}',
  summary: "stored summary",
  aliases: '["original alias"]',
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
let deleted: { root: typeof entry; children: string[] } | undefined;
let failWrite: string | undefined;
let failPhaseRead: boolean;
let pendingRejectionReply: Promise<void> | undefined;
type Write = {
  id: string;
  base: number;
  ok: boolean;
  sent: Record<string, unknown>;
};
type Append = { opType: string; entityId: string; payload: string };
let log: Write[];
let phaseLog: Write[];
let appends: Append[];

const ok = (value: unknown = null) => ({ ok: true, value });

function insert(table: SQLiteTable, values: Record<string, SQLInputValue>) {
  const cols = getTableColumns(table);
  const keys = Object.keys(values);
  db.prepare(
    `INSERT INTO ${getTableName(table)} (${keys.map((key) => cols[key].name).join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
  ).run(...Object.values(values));
}

function codexUpdate(payload: Record<string, unknown>) {
  const cols = getTableColumns(codexEntries);
  const fields = ["type", "summary", "content", "notes"] as const;
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  const sent: Record<string, unknown> = {};
  for (const field of fields) {
    const wireField = field === "type" ? "typeSlug" : field;
    if (!Object.hasOwn(payload, wireField)) continue;
    sets.push(`"${cols[field].name}"=?`);
    const value = payload[wireField] as SQLInputValue;
    values.push(field === "notes" && value === "" ? null : value);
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
    id: String(payload.entryId),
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
    JSON.stringify(payload.canonicalPayload ?? sent),
  );
  return ok({
    entityId: payload.entryId,
    version: Number(payload.baseVersion) + 1,
    changeEventUid: payload.eventUid,
    maintenanceTransactionId: "transaction",
    undoJournalId: "journal",
  });
}

const row = (id = entry.id) =>
  db
    .prepare(
      "SELECT name, type, tags_cache, aliases, excluded_aliases, readings, parent_id, summary, content, notes, version FROM codex_entries WHERE id = ?",
    )
    .get(id) as Record<string, unknown>;

const phaseRow = () =>
  db
    .prepare("SELECT * FROM codex_entry_phases WHERE id = ?")
    .get(phaseId) as Record<string, unknown>;

function phaseUpdate(payload: Record<string, unknown>) {
  const columns = getTableColumns(codexEntryPhases);
  const fields = (
    [
      "label",
      "anchorNodeId",
      "summaryOverride",
      "contentOverride",
      "contextModeOverride",
    ] as const
  ).filter((field) => Object.hasOwn(payload, field));
  const sent = Object.fromEntries(
    fields.map((field) => [field, payload[field]]),
  );
  if (Object.hasOwn(payload, "detailOverrides")) {
    sent.detailOverrides = payload.detailOverrides;
  }
  const base = Number(payload.baseVersion);
  const id = String(payload.phaseId);
  const saved =
    !failWrite &&
    db
      .prepare(
        `UPDATE codex_entry_phases SET ${fields.map((field) => columns[field].name + " = ?").join(", ")}, version = version + 1
      WHERE id = ? AND version = ? AND entry_id IN (SELECT id FROM codex_entries WHERE project_id = ?)`,
      )
      .run(
        ...(fields.map((field) => payload[field]) as SQLInputValue[]),
        id,
        base,
        String(payload.projectId),
      ).changes === 1;
  phaseLog.push({ id, base, ok: !!saved, sent });
  return saved
    ? ok({ version: base + 1 })
    : { ok: false, error: failWrite ?? "phase version conflict" };
}

beforeEach(async () => {
  db = new sqlite.DatabaseSync(":memory:");
  log = [];
  phaseLog = [];
  deleted = undefined;
  failWrite = undefined;
  failPhaseRead = false;
  pendingRejectionReply = undefined;
  appends = [];
  for (const table of [
    changeEvents,
    codexEntries,
    codexTypes,
    codexEntryPhases,
    codexPhaseDetailOverrides,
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
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  insert(codexEntries, entry);
  insert(codexEntries, { ...entry, id: "entry-2", name: "Entry Two" });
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
            failPhaseRead &&
            args?.sql?.includes('from "codex_entry_phases"')
          ) {
            return { ok: false, error: "phase read failed" };
          }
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
        if (
          [
            "codex_match_text",
            "editor_sticky_list",
            "extract_codex_candidates",
          ].includes(command)
        )
          return ok([]);
        if (command === "narrative_extraction_capture_workspace_binding")
          return ok({ authorityInstanceId: "undo-fixture" });
        if (command === "timelapse_append_batch") {
          appends.push(...args!.events!);
          return ok({ tailSequence: appends.length });
        }
        if (command === "get_global_settings")
          return ok({ recentWorkspaces: [] });
        if (command === "codex_update") {
          if (failWrite) return { ok: false, error: failWrite };
          const result = codexUpdate(args!.payload!);
          if (!result.ok) await pendingRejectionReply;
          return result;
        }
        if (command === "codex_delete" || command === "codex_create")
          return deleteOrRestore(command, args!.payload!);
        if (
          command === "codex_mutate" &&
          args?.payload?.operation === "phase.update"
        )
          return phaseUpdate(args.payload);
        return ok();
      },
    },
  });
  useProjectStore.setState({ currentProjectId: projectId });
  useTreeStore.setState({ projectId });
  useWorkspaceStore.setState({
    activeWorkspacePath: workspacePath,
    workspaceOpenRevision: 1,
  });
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity({ path: workspacePath, openRevision: 1 });
  useEditorSessionStore.getState().resetForProject();
  usePhaseStore.getState().resetForProject();
  useGlobalHistoryStore.getState().clear();
  useExternalWriteStore.getState().clear();
  useTabStore.setState(useTabStore.getInitialState());
  useCodexStore.setState({ entries: [], selectedEntry: null });
  await startExternalWriteFeed(projectId);
});

afterEach(() => {
  stopExternalWriteFeed();
  discardAllAutoSaves();
  cleanup();
  _resetRetainedEditorRecoveryDraftsForTests();
  _resetRecorderForTests();
  useSettingsStore.setState({
    cache: useSettingsStore.getInitialState().cache,
  });
  useCompactNavigationStore.setState(
    useCompactNavigationStore.getInitialState(),
  );
  useTreeStore.setState({
    projectId: useTreeStore.getInitialState().projectId,
  });
  useTabStore.setState(useTabStore.getInitialState());
  db.close();
  Reflect.deleteProperty(window, "grimodex");
});

const t = (key: string) => i18next.t(key);
const draft = "my unsaved draft";
const beforeBody = "リン stored body";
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
function mount() {
  render(
    <>
      <HistoryButtons />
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
    expect(
      (screen.getByTestId("codex-detail-name") as HTMLInputElement).value,
    ).toBe(index === 1 ? entry.name : "Entry Two"),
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

it("一覧に外部の hidden 更新が届くと、未保存の本文は残して概要生成だけを隠す", async () => {
  db.prepare("UPDATE codex_entries SET summary='' WHERE id=?").run(entry.id);
  render(<CodexManagementPanel />);
  await openDetail(1);
  const buttonId = "codex-generate-summary";
  await screen.findByTestId(buttonId);
  const editor = () => editorIn(screen.getByTestId("codex-content-editor"))!;
  await typeEditor(editor(), draft);
  expect(screen.getByTestId(buttonId)).toBeEnabled();
  await act(async () => {
    db.prepare(
      "UPDATE codex_entries SET context_mode='hidden', version=1 WHERE id=?",
    ).run(entry.id);
    insert(changeEvents, {
      id: 1,
      sequence: 1,
      eventUid: "external-hidden",
      projectId,
      sessionId: "peer",
      domain: "codex",
      opType: "entry.update",
      entityType: "codex_entry",
      entityId: entry.id,
      timestamp: Date.now(),
      payload: JSON.stringify({ fields: ["contextMode"] }),
    });
    await pollExternalWritesForTest();
  });
  expect(
    useCodexStore.getState().entries.find((e) => e.id === entry.id),
  ).toMatchObject({ version: 1, contextMode: "hidden" });
  expect(screen.getByTestId("external-edit-conflict")).toBeInTheDocument();
  expect(editor().getText()).toBe(draft);
  expect(body(row().content)).toBe(beforeBody);
  expect(screen.queryByTestId(buttonId)).toBeNull();
});

function deleteOrRestore(
  command: "codex_delete" | "codex_create",
  payload: Record<string, unknown>,
) {
  const rootId = String(payload.entryId ?? payload.id);
  const receipt = {
    entityId: rootId,
    changeEventUid: payload.eventUid,
    maintenanceTransactionId: "transaction",
    undoJournalId: "journal",
  };
  if (command === "codex_delete") {
    const root = row(rootId);
    if (root.version !== payload.baseVersion)
      throw new Error("Unexpected delete base version");
    const children = db
      .prepare("SELECT id FROM codex_entries WHERE parent_id = ?")
      .all(rootId)
      .map(({ id }) => String(id));
    deleted = {
      root: {
        ...entry,
        id: rootId,
        name: String(root.name),
        parentId: root.parent_id as string | null,
        version: Number(root.version),
      },
      children,
    };
    db.prepare("DELETE FROM codex_entries WHERE id = ? AND version = ?").run(
      rootId,
      Number(root.version),
    );
    db.prepare(
      "UPDATE codex_entries SET parent_id = NULL WHERE parent_id = ?",
    ).run(rootId);
    return ok({ ...receipt, version: Number(root.version) + 1 });
  }
  expect(payload.undoJournalId).toBe("journal");
  const { root, children } = deleted!;
  const version = root.version + 1;
  insert(codexEntries, { ...root, version });
  for (const child of children) {
    expect(
      db
        .prepare(
          "UPDATE codex_entries SET parent_id = ?, version = version + 1 WHERE id = ? AND parent_id IS NULL",
        )
        .run(root.id, child).changes,
    ).toBe(1);
  }
  return ok({ ...receipt, version });
}

async function replay(direction: "undo" | "redo") {
  await waitFor(() => {
    const history = useGlobalHistoryStore.getState();
    expect(direction === "undo" ? history.canUndo : history.canRedo).toBe(true);
  });
  await click(screen.getByTestId(`history-${direction}`));
  await waitFor(() =>
    expect(useGlobalHistoryStore.getState().isReplaying).toBe(false),
  );
}

const documentKey = { kind: "codex", id: entry.id, phaseId: null } as const;
const nextText = "text from the history step";

function doc(text: string) {
  return JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
}

async function open() {
  mount();
  await openDetail(1);
  await openCenter(1);
}

async function flush() {
  await act(async () => {
    await flushAllAutoSaves();
  });
}

async function flushRejected() {
  await act(async () => {
    await expect(flushAllAutoSaves()).rejects.toThrow();
  });
}

function outsideBodyChange() {
  db.prepare(
    "UPDATE codex_entries SET content = ?, version = version + 1 WHERE id = ?",
  ).run(doc("outside body"), entry.id);
}

async function expectConflict() {
  expect(
    await within(host()).findByTestId("external-edit-conflict"),
  ).toBeTruthy();
  expect(useExternalWriteStore.getState().conflicts).toMatchObject([
    { documentKey },
  ]);
}

async function keep(text = draft) {
  const before = row();
  const start = log.length;
  await click(within(host()).getByTestId("external-edit-keep"));
  await waitFor(() =>
    expect(within(host()).queryByTestId("external-edit-conflict")).toBeNull(),
  );
  await flush();
  expect(log.slice(start)).toMatchObject([
    { base: before.version, ok: true, sent: { content: expect.any(String) } },
  ]);
  expect(Object.keys(log[start].sent)).toEqual(["content"]);
  expect(row()).toEqual({
    ...before,
    content: log[start].sent.content,
    version: Number(before.version) + 1,
  });
  expect(body(row().content)).toBe(text);
  expect(central()?.getText()).toBe(text);
}

async function rejectAndKeep() {
  const before = row();
  const start = log.length;
  await typeEditor(central()!, draft);
  expect(within(host()).queryByTestId("external-edit-conflict")).toBeNull();
  await flushRejected();
  expect(log.slice(start)).toMatchObject([{ base: 0, ok: false }]);
  expect(row()).toEqual(before);
  expect(central()?.getText()).toBe(draft);
  await expectConflict();
  await keep();
}

it.each(
  (["content", "summary", "notes"] as const).flatMap((field) =>
    (["undo", "redo"] as const).map((direction) => [field, direction] as const),
  ),
)(
  "recovers the central draft after %s history %s",
  async (field, direction) => {
    await open();
    await act(async () => {
      await useCodexStore.getState().update(entry.id, {
        [field]: field === "summary" ? nextText : doc(nextText),
      });
    });
    await replay("undo");
    if (direction === "redo") await replay("redo");
    expect(row().version).toBe(direction === "undo" ? 2 : 3);
    await rejectAndKeep();
  },
);

it("recovers the open child after restoring its deleted parent", async () => {
  db.prepare("UPDATE codex_entries SET parent_id = 'entry-2' WHERE id = ?").run(
    entry.id,
  );
  await open();
  fireEvent.contextMenu(screen.getByTestId("codex-entry-entry-2"));
  await click(screen.getByTestId("entry-context-menu-delete"));
  await click(screen.getByRole("button", { name: t("common.deleteConfirm") }));
  await waitFor(() =>
    expect(useGlobalHistoryStore.getState().canUndo).toBe(true),
  );
  expect(row("entry-2")).toBeUndefined();
  expect(row()).toMatchObject({ version: 0, parent_id: null });
  await replay("undo");
  expect(row()).toMatchObject({ version: 1, parent_id: "entry-2" });
  await rejectAndKeep();
});

it.each(["save", "undo", "redo"] as const)(
  "recovers the central draft after mobile type and summary %s",
  async (direction) => {
    await open();
    act(() => useCompactNavigationStore.getState().openSurface("codex"));
    const mobile = render(
      <ConnectedMobileWorkspaceSurface
        surface="codex"
        onOpenSettings={() => {}}
      />,
    );
    fireEvent.change(
      mobile.getByLabelText(t("mobileWorkspace.surfaces.codex.type")),
      { target: { value: "location" } },
    );
    fireEvent.change(
      mobile.getByLabelText(t("mobileWorkspace.surfaces.codex.summary")),
      { target: { value: nextText } },
    );
    await click(
      mobile.getByRole("button", {
        name: t("mobileWorkspace.surfaces.codex.save"),
      }),
    );
    await waitFor(() =>
      expect(row()).toMatchObject({
        version: 1,
        type: "location",
        summary: nextText,
      }),
    );
    if (direction !== "save") {
      await replay("undo");
      expect(row()).toMatchObject({
        version: 2,
        type: "character",
        summary: entry.summary,
      });
      if (direction === "redo") {
        await replay("redo");
        expect(row()).toMatchObject({
          version: 3,
          type: "location",
          summary: nextText,
        });
      }
    }
    mobile.unmount();
    await rejectAndKeep();
  },
);

it("keeps the latest input after a failed save and a second save request", async () => {
  await open();
  outsideBodyChange();
  await typeEditor(central()!, draft);
  await flushRejected();
  expect(body(row().content)).toBe("outside body");
  await expectConflict();
  const latest = "more typing before choosing";
  await typeEditor(central()!, latest);
  await act(async () => {
    await expect(saveScene(entry.id)).rejects.toThrow();
  });
  expect(log).toMatchObject([{ base: 0, ok: false }]);
  expect(body(row().content)).toBe("outside body");
  await keep(latest);
  await typeEditor(central()!, "typing after keeping");
  await flush();
  expect(log.at(-1)).toMatchObject({ base: 2, ok: true });
  expect(body(row().content)).toBe("typing after keeping");
});

it("reloads the outside body after a rejected save", async () => {
  await open();
  outsideBodyChange();
  await typeEditor(central()!, draft);
  await flushRejected();
  await expectConflict();
  await click(within(host()).getByTestId("external-edit-reload"));
  await waitFor(() => {
    expect(central()?.getText()).toBe("outside body");
    expect(within(host()).queryByTestId("external-edit-conflict")).toBeNull();
  });
  expect(log).toMatchObject([{ base: 0, ok: false }]);
  expect(row().version).toBe(1);
});

it.each([
  "IPC_BACKEND_UNAVAILABLE: connection failed",
  "LICENSE_DENIED: version conflict is unavailable",
  "WORKSPACE_QUARANTINED: mutations blocked",
  "version conflict",
])("keeps other failures out of the conflict banner (%s)", async (error) => {
  await open();
  outsideBodyChange();
  failWrite = error;
  await typeEditor(central()!, draft);
  await flushRejected();
  expect(useExternalWriteStore.getState().conflicts).toEqual([]);
  expect(within(host()).queryByTestId("external-edit-conflict")).toBeNull();
  expect(body(row().content)).toBe("outside body");
  expect(central()?.getText()).toBe(draft);
});

it("offers the conflict choice after Save and Close rejects", async () => {
  await open();
  outsideBodyChange();
  await typeEditor(central()!, draft);
  await click(within(getTab(1)!).getByTitle(t("common.close")));
  await click(
    screen.getByRole("button", { name: t("editor.tab.saveAndClose") }),
  );
  await expectConflict();
  expect(getTab(1)).not.toBeNull();
  expect(body(row().content)).toBe("outside body");
  await keep();
  await click(within(getTab(1)!).getByTitle(t("common.close")));
  await waitFor(() => expect(getTab(1)).toBeNull());
});

it("does not publish a late conflict after Close Without Saving", async () => {
  await open();
  outsideBodyChange();
  await typeEditor(central()!, draft);
  let finishReply!: () => void;
  pendingRejectionReply = new Promise((resolve) => {
    finishReply = resolve;
  });
  const save = saveScene(entry.id).then(
    () => undefined,
    (error: unknown) => error,
  );
  try {
    await waitFor(() => expect(log).toMatchObject([{ base: 0, ok: false }]));
    await click(within(getTab(1)!).getByTitle(t("common.close")));
    await click(
      screen.getByRole("button", { name: t("editor.tab.closeWithoutSave") }),
    );
    await waitFor(() => expect(getTab(1)).toBeNull());
  } finally {
    finishReply();
    await act(async () => expect(await save).toBeInstanceOf(Error));
  }
  expect(useExternalWriteStore.getState().conflicts).toEqual([]);
  await openCenter(1, "outside body");
  expect(within(host()).queryByTestId("external-edit-conflict")).toBeNull();
});

const phaseKey = { ...documentKey, phaseId };
const phaseBanner = "external-edit-conflict";
const phaseInitialBody = "original phase body";

function seedPhase() {
  const sceneId = "phase-anchor";
  usePhaseStore.getState().recomputeSceneOrder([
    {
      id: sceneId,
      projectId,
      parentId: null,
      nodeType: "scene",
      title: "Phase anchor",
      synopsis: null,
      intent: null,
      sortOrder: "a0",
      status: null,
      storyTimeOrder: null,
      storyTimeLabel: null,
      povCharacterId: null,
      locationId: null,
      charCount: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  ]);
  insert(codexEntryPhases, {
    id: phaseId,
    entryId: entry.id,
    anchorNodeId: sceneId,
    label: "original label",
    summaryOverride: "original summary",
    contentOverride: doc(phaseInitialBody),
    version: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  insert(codexPhaseDetailOverrides, {
    phaseId,
    definitionId: "detail-1",
    value: "original detail",
  });
  useCodexStore.setState({ entries: [entry] });
  // Drive the real autosave queue explicitly after each competing write.
  useSettingsStore.setState((state) => ({
    cache: { ...state.cache, "editor.autoSaveDelay": "600000" },
  }));
}

async function openPhasePane(groupIndex: 0 | 1 = 0) {
  const view = render(
    <EditorPane
      nodeId={entry.id}
      contentType="codex"
      phaseIdOverride={phaseId}
      groupIndex={groupIndex}
      onFocus={() => {}}
    />,
  );
  const editor = () => editorIn(view.container)!;
  await waitFor(() => {
    expect(editor()?.getText()).toBe(phaseInitialBody);
    expect(editor()?.isEditable).toBe(true);
  });
  return { view: within(view.container), editor };
}

async function outsidePhaseWriteWithNotice() {
  await act(async () => {
    expect(
      await usePhaseStore.getState().updatePhase(phaseId, {
        contentOverride: doc("first outside body"),
        label: "outside label",
        summaryOverride: "outside summary",
      }),
    ).toMatchObject({ version: 1 });
  });
}

async function clickPhaseKeep(view: ReturnType<typeof within>) {
  await click(await view.findByTestId("external-edit-keep"));
  await waitFor(() => expect(view.queryByTestId(phaseBanner)).toBeNull());
}

it("restores the phase conflict for the second dirty pane after the first keeps and saves", async () => {
  seedPhase();
  const left = await openPhasePane();
  const right = await openPhasePane(1);
  await typeEditor(left.editor(), "left phase draft");
  await typeEditor(right.editor(), "right phase draft");
  await outsidePhaseWriteWithNotice();
  expect(left.view.getByTestId(phaseBanner)).toBeTruthy();
  expect(right.view.getByTestId(phaseBanner)).toBeTruthy();

  await clickPhaseKeep(left.view);
  expect(right.view.queryByTestId(phaseBanner)).toBeNull();
  await flushRejected();
  expect(phaseLog.slice(1)).toMatchObject([
    { base: 1, ok: true },
    { base: 0, ok: false },
  ]);
  expect(body(phaseRow().content_override)).toBe("left phase draft");
  expect(right.editor().getText()).toBe("right phase draft");
  expect(await right.view.findByTestId(phaseBanner)).toBeTruthy();
  expect(useExternalWriteStore.getState().conflicts).toMatchObject([
    { documentKey: phaseKey },
  ]);

  const beforeKeep = phaseRow();
  await clickPhaseKeep(right.view);
  await flush();
  expect(phaseLog.at(-1)).toMatchObject({ base: 2, ok: true });
  expect(Object.keys(phaseLog.at(-1)!.sent)).toEqual(["contentOverride"]);
  expect(phaseRow()).toEqual({
    ...beforeKeep,
    content_override: phaseLog.at(-1)!.sent.contentOverride,
    version: 3,
  });
  expect(body(phaseRow().content_override)).toBe("right phase draft");
  expect(
    db
      .prepare(
        "SELECT value FROM codex_phase_detail_overrides WHERE phase_id = ?",
      )
      .get(phaseId),
  ).toEqual({ value: "original detail" });

  await typeEditor(right.editor(), "continued phase draft");
  await flush();
  expect(phaseLog.at(-1)).toMatchObject({ base: 3, ok: true });
  expect(body(phaseRow().content_override)).toBe("continued phase draft");
});

it("restores the phase banner when another writer wins after Keep, then reloads its body", async () => {
  seedPhase();
  const { view, editor } = await openPhasePane();
  await typeEditor(editor(), draft);
  await outsidePhaseWriteWithNotice();
  await clickPhaseKeep(view);
  expect(phaseLog).toHaveLength(1);
  db.prepare(
    "UPDATE codex_entry_phases SET content_override = ?, version = version + 1 WHERE id = ?",
  ).run(doc("winner after Keep"), phaseId);
  const winner = phaseRow();

  await flushRejected();
  expect(phaseLog.slice(1)).toMatchObject([{ base: 1, ok: false }]);
  expect(phaseRow()).toEqual(winner);
  expect(editor().getText()).toBe(draft);
  expect(await view.findByTestId(phaseBanner)).toBeTruthy();
  await click(view.getByTestId("external-edit-reload"));
  await waitFor(() => {
    expect(editor().getText()).toBe("winner after Keep");
    expect(view.queryByTestId(phaseBanner)).toBeNull();
  });
  expect(phaseRow()).toEqual(winner);
});

it.each([
  "IPC_BACKEND_UNAVAILABLE: connection failed",
  "LICENSE_DENIED: phase version conflict is unavailable",
  "WORKSPACE_QUARANTINED: mutations blocked",
])("does not open a phase banner for %s", async (error) => {
  seedPhase();
  const { view, editor } = await openPhasePane();
  failWrite = error;
  await typeEditor(editor(), draft);
  await flushRejected();
  expect(phaseLog).toMatchObject([{ base: 0, ok: false }]);
  expect(useExternalWriteStore.getState().conflicts).toEqual([]);
  expect(view.queryByTestId(phaseBanner)).toBeNull();
  expect(editor().getText()).toBe(draft);
  expect(body(phaseRow().content_override)).toBe(phaseInitialBody);
});

it("keeps the existing cached phase reload behavior when reading SQLite fails", async () => {
  seedPhase();
  const { view, editor } = await openPhasePane();
  await typeEditor(editor(), draft);
  await outsidePhaseWriteWithNotice();
  db.prepare(
    "UPDATE codex_entry_phases SET content_override = ?, version = version + 1 WHERE id = ?",
  ).run(doc("unreadable latest body"), phaseId);
  failPhaseRead = true;
  await click(await view.findByTestId("external-edit-reload"));
  await waitFor(() => {
    expect(editor().getText()).toBe("first outside body");
    expect(view.queryByTestId(phaseBanner)).toBeNull();
  });
  expect(body(phaseRow().content_override)).toBe("unreadable latest body");
});
