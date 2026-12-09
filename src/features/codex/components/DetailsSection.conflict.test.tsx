// @vitest-environment happy-dom
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Editor } from "@tiptap/core";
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
import i18next from "i18next";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushStrictQuiescence } from "@/application/lifecycle/quiescenceCoordinator";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  codexDetailDefinitions,
  codexDetailValues,
  codexEntries,
  codexEntryPhases,
  codexEntryTags,
  codexPhaseDetailOverrides,
  codexTags,
  codexTypes,
} from "@/db/schema";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import {
  externalDocumentStateKey,
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";
import {
  discardAllAutoSaves,
  hasAnyPendingOrFailedAutoSave,
} from "@/hooks/useAutoSave";
import {
  hasExternalEditConflictForId,
  hasExternalEditConflictForKind,
} from "@/lib/externalEditConflictRegistry";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { getCodexEntry, type CodexEntry } from "../api";
import { useCodexStore } from "../codexStore";
import { usePhaseStore } from "../phaseStore";
import { CodexDetailContent } from "./CodexDetailContent";
import { DetailsSection } from "./DetailsSection";

const sqlite = process.getBuiltinModule("node:sqlite");
const entry = {
  id: "entry-1",
  projectId: "project-1",
  type: "character",
} as CodexEntry;
const itemKey = { kind: "codex", id: entry.id, phaseId: null } as const;
const original = "最初の値";
const local = "入力した値";
const remote = "外で保存した値";
const fieldId = "field-1";
const neighborId = "field-2";
const bannerId = "external-edit-conflict";
const keepId = "external-edit-keep";
const reloadId = "external-edit-reload";
const doc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
let db: DatabaseSync;

// Only the native IPC boundary is replaced. Check the persisted version at
// dispatch time, as both native writers do.
type Payload = Record<string, SQLInputValue>;
const versionConflict = { ok: false, error: "detail value version conflict" };
function persistDetail(payload: Payload) {
  expect(payload).toMatchObject({
    operation: "detail.value.upsert",
    entryId: entry.id,
    projectId: entry.projectId,
  });
  const row = savedDetail(String(payload.definitionId));
  if (!row) throw new Error("Missing fixture detail row");
  if (row.version !== payload.baseVersion) return versionConflict;
  db.prepare(
    "UPDATE codex_detail_values SET value = ?, version = version + 1 WHERE id = ?",
  ).run(payload.value, row.id);
  return { ok: true };
}
const mutate = vi.fn(persistDetail);

const updateEntry = vi.fn((payload: Payload) => {
  const persisted = savedEntry();
  expect(payload).toMatchObject({
    entryId: entry.id,
    projectId: entry.projectId,
  });
  if (persisted.version !== payload.baseVersion)
    return { ok: false, error: "codex version conflict" };
  const version = Number(persisted.version) + 1;
  db.prepare(
    "UPDATE codex_entries SET summary = ?, content = ?, notes = ?, version = ? WHERE id = ?",
  ).run(
    payload.summary ?? persisted.summary,
    payload.content ?? persisted.content,
    payload.notes ?? persisted.notes,
    version,
    entry.id,
  );
  return { ok: true, value: { version } };
});

const read = vi.fn((sql: string, params: SQLInputValue[]) => {
  // Preserve duplicate SELECT columns in the joined detail read.
  const rows = db.prepare(`SELECT * FROM (${sql})`).all(...params);
  return { ok: true, value: { rows } };
});

function seedField(id: string, name: string, sortOrder: number) {
  db.prepare(
    `INSERT INTO codex_detail_definitions
    (id, project_id, type_slug, name, field_type, sort_order, include_in_context, version)
    VALUES (?, ?, ?, ?, 'text', ?, 0, 0)`,
  ).run(id, entry.projectId, entry.type, name, sortOrder);
  db.prepare(
    `INSERT INTO codex_detail_values
    (id, entry_id, definition_id, value, version) VALUES (?, ?, ?, ?, 1)`,
  ).run(`value-${id}`, entry.id, id, doc(original));
}

function savedDetail(id = fieldId) {
  return db
    .prepare(
      "SELECT * FROM codex_detail_values WHERE entry_id = ? AND definition_id = ?",
    )
    .get(entry.id, id);
}

function savedEntry() {
  const row = db
    .prepare("SELECT * FROM codex_entries WHERE id = ?")
    .get(entry.id);
  if (!row) throw new Error("Missing fixture entry");
  return row;
}

function externalDetailWrite(value: string, id = fieldId) {
  db.prepare(
    "UPDATE codex_detail_values SET value = ?, version = version + 1 WHERE entry_id = ? AND definition_id = ?",
  ).run(doc(value), entry.id, id);
}

beforeEach(() => {
  db = new sqlite.DatabaseSync(":memory:");
  for (const table of [
    codexEntries,
    codexDetailDefinitions,
    codexDetailValues,
    codexEntryTags,
    codexEntryPhases,
    codexPhaseDetailOverrides,
    codexTags,
    codexTypes,
  ]) {
    const columns = Object.values(getTableColumns(table)).map(
      (col) => '"' + col.name + '"',
    );
    db.exec(`CREATE TABLE ${getTableName(table)} (${columns.join(",")})`);
  }
  db.prepare(
    `INSERT INTO codex_entries
    (id, project_id, type, name, summary, content, notes, version, context_mode)
    VALUES (?, ?, ?, '試験項目', '元の要約', ?, ?, 1, 'mentioned')`,
  ).run(
    entry.id,
    entry.projectId,
    entry.type,
    doc("元の本文"),
    doc("元のメモ"),
  );
  seedField(fieldId, "口調", 0);

  mutate.mockReset();
  read.mockReset();
  updateEntry.mockClear();
  usePhaseStore.getState().resetForProject();
  publishCurrentProjectId(entry.projectId);
  setCurrentWorkspaceIdentity({
    path: "/detail-conflict-test.gdx",
    openRevision: 1,
  });
  Object.defineProperty(window, "grimodex", {
    configurable: true,
    value: {
      shell: "electron",
      invoke: async (
        command: string,
        args: {
          sql: string;
          params: SQLInputValue[];
          payload: Payload;
        },
      ) => {
        if (command === "db_execute") return read(args.sql, args.params);
        if (command === "codex_mutate") return mutate(args.payload);
        if (command === "codex_update") return updateEntry(args.payload);
        throw new Error(`Unexpected IPC: ${command}`);
      },
    },
  });
});

afterEach(async () => {
  discardAllAutoSaves();
  await act(async () => cleanup());
  useExternalWriteStore.getState().clear();
  useCodexStore.setState({ entries: [], selectedEntry: null });
  usePhaseStore.getState().resetForProject();
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
  Reflect.deleteProperty(window, "grimodex");
  db.close();
  vi.useRealTimers();
});

function field(id = fieldId) {
  return screen.getByTestId(`detail-field-${id}`);
}

function editorIn(container: HTMLElement) {
  const dom = container.querySelector(".ProseMirror");
  expect(dom).not.toBeNull();
  return (dom as HTMLElement & { editor: Editor }).editor;
}

function textEditor(id = fieldId) {
  return editorIn(field(id));
}

function typeDetail(value: string, id = fieldId) {
  act(() => {
    textEditor(id).commands.setContent(JSON.parse(doc(value)));
  });
}

async function mountDetails() {
  const view = render(<DetailsSection entry={entry} />);
  await screen.findByTestId(`detail-field-${fieldId}`);
  expect(textEditor().getText()).toBe(original);
  vi.useFakeTimers();
  return view;
}

function elapse(ms = 2000) {
  return act(() => vi.advanceTimersByTimeAsync(ms));
}

function clickFieldAction(action: string, id = fieldId) {
  return act(async () => {
    fireEvent.click(within(field(id)).getByTestId(action));
  });
}

function banner(id = fieldId) {
  return within(field(id)).queryByTestId(bannerId);
}

async function createConflict(id = fieldId) {
  typeDetail(local, id);
  externalDetailWrite(remote, id);
  await elapse();
  expect(banner(id)).toBeInTheDocument();
}

async function saveOutcome() {
  let failure: unknown;
  await act(async () => {
    try {
      await flushStrictQuiescence();
    } catch (error) {
      failure = error;
    }
  });
  return failure;
}

const expectedSaveFailure = expect.objectContaining({
  name: "StrictQuiescenceError",
  failures: expect.arrayContaining([
    expect.objectContaining({ stage: "autosave" }),
  ]),
});

it("文字欄の自動保存が競合しても、保存待ちと再表示時の入力を残す", async () => {
  const view = render(<DetailsSection entry={entry} />);
  await waitFor(() => expect(textEditor().getText()).toBe(original));
  vi.useFakeTimers();
  act(() => {
    textEditor().commands.setContent(JSON.parse(doc(local)));
  });
  expect(textEditor().getText()).toBe(local);
  expect(hasAnyPendingOrFailedAutoSave()).toBe(true);

  externalDetailWrite(remote);
  await act(() => vi.advanceTimersByTimeAsync(2000));
  vi.useRealTimers();
  expect(mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      operation: "detail.value.upsert",
      baseVersion: 1,
      value: doc(local),
    }),
  );
  expect(mutate).toHaveReturnedWith({
    ok: false,
    error: "detail value version conflict",
  });

  const failure = await saveOutcome();
  const pending = hasAnyPendingOrFailedAutoSave();
  expect(textEditor().getText()).toBe(local);
  view.unmount();
  render(<DetailsSection entry={entry} />);
  await waitFor(() => expect(textEditor().getText()).not.toBe(""));
  expect({
    saveFailure: failure,
    pending,
    reopened: textEditor().getText(),
  }).toEqual({
    saveFailure: expectedSaveFailure,
    pending: true,
    reopened: local,
  });
});

it("同じ値で版だけ進むと、新しい版で一度だけ送り直す", async () => {
  await mountDetails();
  typeDetail(local);
  externalDetailWrite(original);
  await elapse();

  expect(mutate.mock.calls.map(([payload]) => payload.baseVersion)).toEqual([
    1, 2,
  ]);
  expect(savedDetail()).toMatchObject({ value: doc(local), version: 3 });
  expect(banner()).not.toBeInTheDocument();
  expect(await saveOutcome()).toBeUndefined();
  expect(mutate).toHaveBeenCalledTimes(2);
});

it("隣の欄の行が変わっても、編集した欄を一度で保存する", async () => {
  seedField(neighborId, "服装", 1);
  await mountDetails();
  typeDetail(local);
  externalDetailWrite(remote, neighborId);
  const neighbor = savedDetail(neighborId);
  await elapse();

  expect(mutate.mock.calls.map(([payload]) => payload.definitionId)).toEqual([
    fieldId,
  ]);
  expect(savedDetail()).toMatchObject({ value: doc(local), version: 2 });
  expect(savedDetail(neighborId)).toEqual(neighbor);
  expect(screen.queryByTestId(bannerId)).not.toBeInTheDocument();
  expect(await saveOutcome()).toBeUndefined();
});

it("同じ欄の外部変更でその欄だけに帯を出し、追加入力や流しで再送しない", async () => {
  await mountDetails();
  await createConflict();
  expect(screen.getAllByTestId(bannerId)).toEqual([banner()]);
  expect(savedDetail()).toMatchObject({ value: doc(remote), version: 2 });
  expect(mutate).toHaveBeenCalledTimes(1);

  const more = `${local}と追記`;
  typeDetail(more);
  await elapse(6000);
  expect(await saveOutcome()).toEqual(expectedSaveFailure);
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(textEditor().getText()).toBe(more);
  expect(savedDetail()).toMatchObject({ value: doc(remote), version: 2 });
  expect(banner()).toBeInTheDocument();
});

it("保持は最新の版で自分の欄だけを書き、流しを通す", async () => {
  seedField(neighborId, "服装", 1);
  await mountDetails();
  await createConflict();
  const item = savedEntry();
  const neighbor = savedDetail(neighborId);

  await clickFieldAction(keepId);

  expect(mutate).toHaveBeenCalledTimes(2);
  expect(mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      definitionId: fieldId,
      baseVersion: 2,
      value: doc(local),
    }),
  );
  expect(savedDetail()).toMatchObject({ value: doc(local), version: 3 });
  expect(savedDetail(neighborId)).toEqual(neighbor);
  expect(savedEntry()).toEqual(item);
  expect(updateEntry).not.toHaveBeenCalled();
  expect(banner()).not.toBeInTheDocument();
  expect(await saveOutcome()).toBeUndefined();
  expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
});

it("保持の読み取り後に再び外部変更が来ると、帯と入力が残る", async () => {
  await mountDetails();
  await createConflict();
  mutate.mockImplementationOnce((payload) => {
    externalDetailWrite("保持中の外部変更");
    return persistDetail(payload);
  });

  await clickFieldAction(keepId);

  expect(mutate.mock.calls.map(([payload]) => payload.baseVersion)).toEqual([
    1, 2,
  ]);
  expect(banner()).toBeInTheDocument();
  expect(textEditor().getText()).toBe(local);
  expect(savedDetail()).toMatchObject({
    value: doc("保持中の外部変更"),
    version: 3,
  });
  expect(await saveOutcome()).toEqual(expectedSaveFailure);
  expect(mutate).toHaveBeenCalledTimes(2);
});

it("再読み込みはその欄の保留だけを捨て、隣の編集中の editor を維持する", async () => {
  seedField(neighborId, "服装", 1);
  await mountDetails();
  await createConflict();
  const neighbor = textEditor(neighborId);
  const draft = "隣の下書き";
  typeDetail(draft, neighborId);
  read.mockClear();

  await clickFieldAction(reloadId);

  expect(banner()).not.toBeInTheDocument();
  expect(textEditor().getText()).toBe(remote);
  expect(textEditor(neighborId)).toBe(neighbor);
  expect(neighbor.getText()).toBe(draft);
  expect(read).toHaveBeenCalledWith(
    expect.stringContaining('inner join "codex_detail_definitions"'),
    [entry.id],
  );
  expect(read).not.toHaveBeenCalledWith(
    expect.stringContaining('from "codex_detail_definitions"'),
    expect.anything(),
  );
  expect(savedDetail(neighborId)).toMatchObject({
    value: doc(original),
    version: 1,
  });
  expect(await saveOutcome()).toBeUndefined();
  expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
  expect(savedDetail(neighborId)).toMatchObject({
    value: doc(draft),
    version: 2,
  });
  expect(savedDetail()).toMatchObject({ value: doc(remote), version: 2 });
  expect(mutate.mock.calls.map(([payload]) => payload.definitionId)).toEqual([
    fieldId,
    neighborId,
  ]);
});

it("再読み込みの読み取りに失敗すると、入力と保留と帯を維持する", async () => {
  await mountDetails();
  await createConflict();
  read.mockImplementationOnce(() => {
    throw new Error("fixture read failure");
  });

  await clickFieldAction(reloadId);

  expect(banner()).toBeInTheDocument();
  expect(textEditor().getText()).toBe(local);
  expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
  expect(await saveOutcome()).toEqual(expectedSaveFailure);
  expect(savedDetail()).toMatchObject({ value: doc(remote), version: 2 });
  expect(mutate).toHaveBeenCalledTimes(1);
});

it("二つの欄で同時に競合しても、一方の保持はもう一方の行と帯に触れない", async () => {
  seedField(neighborId, "服装", 1);
  await mountDetails();
  typeDetail(local);
  typeDetail("隣の入力", neighborId);
  externalDetailWrite(remote);
  externalDetailWrite("隣の外部変更", neighborId);
  await elapse(2100);
  expect(screen.getAllByTestId(bannerId)).toHaveLength(2);
  expect(banner()).toBeInTheDocument();
  expect(banner(neighborId)).toBeInTheDocument();
  expect(mutate).toHaveBeenCalledTimes(2);
  const neighbor = savedDetail(neighborId);

  await clickFieldAction(keepId);

  expect(mutate).toHaveBeenCalledTimes(3);
  expect(savedDetail()).toMatchObject({ value: doc(local), version: 3 });
  expect(banner()).not.toBeInTheDocument();
  expect(banner(neighborId)).toBeInTheDocument();
  expect(savedDetail(neighborId)).toEqual(neighbor);
  expect(textEditor(neighborId).getText()).toBe("隣の入力");
  expect(await saveOutcome()).toEqual(expectedSaveFailure);
  expect(mutate).toHaveBeenCalledTimes(3);
});

it("競合中の欄を開き直すと、相手の変更を上書きせずに入力と帯が戻る", async () => {
  const view = await mountDetails();
  await createConflict();
  act(() => view.unmount());
  expect(useExternalWriteStore.getState().conflicts).toEqual([]);
  expect(await saveOutcome()).toEqual(expectedSaveFailure);
  expect(mutate).toHaveBeenCalledTimes(1);

  await act(async () => {
    render(<DetailsSection entry={entry} />, { reactStrictMode: true });
  });

  expect(textEditor().getText()).toBe(local);
  expect(banner()).toBeInTheDocument();
  expect(await saveOutcome()).toEqual(expectedSaveFailure);
  expect(savedDetail()).toMatchObject({ value: doc(remote), version: 2 });
  expect(mutate).toHaveBeenCalledTimes(1);
  await clickFieldAction(keepId);
  expect(savedDetail()).toMatchObject({ value: doc(local), version: 3 });
  expect(banner()).not.toBeInTheDocument();
  expect(await saveOutcome()).toBeUndefined();
});

it("競合以外の保存失敗で残った下書きを、開き直した欄で保存する", async () => {
  const view = await mountDetails();
  const fail = () => ({ ok: false, error: "fixture write failure" });
  mutate.mockImplementationOnce(fail).mockImplementationOnce(fail);
  typeDetail(local);
  await elapse();
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(banner()).not.toBeInTheDocument();
  await act(async () => view.unmount());
  expect(mutate).toHaveBeenCalledTimes(2);
  expect(savedDetail()).toMatchObject({ value: doc(original), version: 1 });

  await act(async () => {
    render(<DetailsSection entry={entry} />);
  });

  expect(textEditor().getText()).toBe(local);
  expect(banner()).not.toBeInTheDocument();
  expect(mutate.mock.calls.map(([payload]) => payload.baseVersion)).toEqual([
    1, 1, 1,
  ]);
  expect(savedDetail()).toMatchObject({ value: doc(local), version: 2 });
  expect(await saveOutcome()).toBeUndefined();
});

it("欄が外れた後に判明した競合は通知し、帯を登録せず流しを止める", async () => {
  const view = await mountDetails();
  typeDetail(local);
  mutate.mockImplementationOnce((payload) => {
    expect(screen.queryByTestId(`detail-field-${fieldId}`)).toBeNull();
    externalDetailWrite(remote);
    return persistDetail(payload);
  });
  const toastCount = toast.getHistory().length;

  await act(async () => view.unmount());

  expect(toast.getHistory().slice(toastCount)).toEqual([
    expect.objectContaining({
      type: "error",
      title: i18next.t("codex.detail.editConflict"),
    }),
  ]);
  expect(useExternalWriteStore.getState().conflicts).toEqual([]);
  expect(await saveOutcome()).toEqual(expectedSaveFailure);
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(savedDetail()).toMatchObject({ value: doc(remote), version: 2 });
});

it("文字欄の競合は項目の鍵と場面の競合判定から独立する", async () => {
  await mountDetails();
  await createConflict();

  expect(hasExternalEditConflictForId(entry.id)).toBe(false);
  expect(hasExternalEditConflictForKind("tree", { includeLegacy: true })).toBe(
    false,
  );
  const conflicts = useExternalWriteStore.getState().conflicts;
  expect(conflicts).toEqual([
    expect.objectContaining({
      documentKey: expect.objectContaining({ kind: "codex", draftOnly: true }),
    }),
  ]);
  const [conflict] = conflicts;
  expect(conflict.documentKey?.id).not.toBe(entry.id);
  expect(
    externalDocumentStateKey(conflict.documentKey ?? conflict.sceneId),
  ).not.toBe(externalDocumentStateKey(itemKey));
});

function SelectedDetail() {
  const selected = useCodexStore((state) => state.selectedEntry);
  return (
    selected && <CodexDetailContent entry={selected} onDelete={() => {}} />
  );
}

async function openWithBothConflicts() {
  const persisted = await getCodexEntry(entry.projectId, entry.id);
  if (!persisted) throw new Error("Missing fixture entry");
  useCodexStore.setState({ entries: [persisted], selectedEntry: persisted });
  render(<SelectedDetail />);
  await screen.findByTestId(`detail-field-${fieldId}`);
  const summary = screen.getByTestId("codex-detail-summary");
  vi.useFakeTimers();
  await createConflict();

  fireEvent.change(summary, { target: { value: "要約の下書き" } });
  db.prepare(
    "UPDATE codex_entries SET summary = ?, version = version + 1 WHERE id = ?",
  ).run("外で保存した要約", entry.id);
  act(() => {
    expect(
      notifySameRendererDocumentWrite(itemKey, {
        domain: "codex",
        opType: "codex.update",
      }),
    ).toBe("conflict");
  });

  const banners = within(
    screen.getByTestId("codex-detail-content"),
  ).getAllByTestId(bannerId);
  expect(banners).toHaveLength(2);
  const itemBanner = banners.find((node) => !field().contains(node));
  if (!itemBanner) throw new Error("Missing item banner outside the field");
  expect(banner()).toBeInTheDocument();
  return { itemBanner: within(itemBanner), summary };
}

it("同時に帯がある時、欄の保持は欄だけを書き、項目の帯が残る", async () => {
  const { itemBanner, summary } = await openWithBothConflicts();
  const before = savedEntry();

  await clickFieldAction(keepId);

  expect(savedDetail()).toMatchObject({ value: doc(local), version: 3 });
  expect(mutate).toHaveBeenCalledTimes(2);
  expect(banner()).not.toBeInTheDocument();
  expect(itemBanner.getByTestId(keepId)).toBeInTheDocument();
  expect(summary).toHaveValue("要約の下書き");
  expect(savedEntry()).toEqual(before);
  expect(updateEntry).not.toHaveBeenCalled();
});

it("同時に帯がある時、項目の保持は要約だけを書き、欄の帯と入力が残る", async () => {
  const { itemBanner } = await openWithBothConflicts();
  const before = savedEntry();
  const detail = savedDetail();

  await act(async () => {
    fireEvent.click(itemBanner.getByTestId(keepId));
  });
  await elapse(1000);

  expect(updateEntry).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ summary: "要約の下書き", baseVersion: 2 }),
  );
  expect(savedEntry()).toEqual({
    ...before,
    summary: "要約の下書き",
    version: 3,
  });
  expect(itemBanner.queryByTestId(keepId)).not.toBeInTheDocument();
  expect(banner()).toBeInTheDocument();
  expect(textEditor().getText()).toBe(local);
  expect(savedDetail()).toEqual(detail);
  expect(mutate).toHaveBeenCalledTimes(1);
});

it("同時に帯がある時、項目を再読み込みしても、欄の帯と入力が残る", async () => {
  const { itemBanner, summary } = await openWithBothConflicts();
  const before = savedEntry();
  const detail = savedDetail();

  await act(async () => {
    fireEvent.click(itemBanner.getByTestId(reloadId));
  });
  await elapse();

  expect(summary).toHaveValue("外で保存した要約");
  expect(itemBanner.queryByTestId(reloadId)).not.toBeInTheDocument();
  expect(banner()).toBeInTheDocument();
  expect(textEditor().getText()).toBe(local);
  expect(savedDetail()).toEqual(detail);
  expect(savedEntry()).toEqual(before);
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(updateEntry).not.toHaveBeenCalled();
});
