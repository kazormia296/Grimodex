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
import { Activity } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { replaceSummary, summaryText } from "./summaryField.testSupport";
import { flushStrictQuiescence } from "@/application/lifecycle/quiescenceCoordinator";
import { acquireQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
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
import { registerExternalWriteProjectors } from "@/application/externalWrites/externalWriteProjectors";
import { processExternalEventsForTest } from "@/features/concurrency/externalWriteFeed";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import {
  externalDocumentStateKey,
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";
import { discardDetachedDrafts } from "@/hooks/detachedDrafts";
import {
  discardAllAutoSaves,
  hasAnyPendingOrFailedAutoSave,
} from "@/hooks/useAutoSave";
import { _resetEditorAnalysisSchedulerForTests } from "@/lib/editorAnalysisScheduler";
import {
  hasExternalEditConflictForId,
  hasExternalEditConflictForKind,
} from "@/lib/externalEditConflictRegistry";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { BUILTIN_CODEX_TYPES, getCodexEntry, type CodexEntry } from "../api";
import { useCodexStore } from "../codexStore";
import * as detailApi from "../detailApi";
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
type WriteResult = { ok: true } | { ok: false; error: string };
const versionConflict = { ok: false, error: "detail value version conflict" };
function persistDetail(payload: Payload): WriteResult {
  expect(payload).toMatchObject({
    operation: "detail.value.upsert",
    entryId: entry.id,
    projectId: entry.projectId,
  });
  const definitionId = String(payload.definitionId);
  const row = savedDetail(definitionId);
  if (!row) {
    insertDetail(definitionId, String(payload.value), payload.valueId);
    return { ok: true };
  }
  if (payload.baseVersion === undefined)
    return { ok: false, error: "baseVersion is required" };
  if (row.version !== payload.baseVersion) return versionConflict;
  db.prepare(
    "UPDATE codex_detail_values SET value = ?, version = version + 1 WHERE id = ?",
  ).run(payload.value, row.id);
  return { ok: true };
}
const mutate =
  vi.fn<(payload: Payload) => WriteResult | Promise<WriteResult>>(
    persistDetail,
  );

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

function readRows(sql: string, params: SQLInputValue[]) {
  // Preserve duplicate SELECT columns in the joined detail read.
  const rows = db.prepare(`SELECT * FROM (${sql})`).all(...params);
  return { ok: true, value: { rows } };
}
const read = vi.fn(async (sql: string, params: SQLInputValue[]) =>
  readRows(sql, params),
);

function seedField(
  id: string,
  name: string,
  sortOrder: number,
  fieldType = "text",
  value = doc(original),
  fieldConfig: string | null = null,
) {
  db.prepare(
    `INSERT INTO codex_detail_definitions
    (id, project_id, type_slug, name, field_type, field_config, sort_order, include_in_context, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)`,
  ).run(
    id,
    entry.projectId,
    entry.type,
    name,
    fieldType,
    fieldConfig,
    sortOrder,
  );
  insertDetail(id, value);
}

function insertDetail(
  id: string,
  value: string,
  valueId: SQLInputValue = `value-${id}`,
) {
  db.prepare(
    `INSERT INTO codex_detail_values
    (id, entry_id, definition_id, value, version) VALUES (?, ?, ?, ?, 1)`,
  ).run(valueId, entry.id, id, value);
}

function deleteDetail() {
  db.prepare("DELETE FROM codex_detail_values WHERE definition_id = ?").run(
    fieldId,
  );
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
  externalValueWrite(id, doc(value));
}

function externalValueWrite(id: string, value: string) {
  db.prepare(
    "UPDATE codex_detail_values SET value = ?, version = version + 1 WHERE entry_id = ? AND definition_id = ?",
  ).run(value, entry.id, id);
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
        if (command === "codex_rebuild_matcher")
          return { ok: true, value: "fixture-matcher" };
        if (command === "codex_match_text") return { ok: true, value: [] };
        throw new Error(`Unexpected IPC: ${command}`);
      },
    },
  });
});

afterEach(async () => {
  discardAllAutoSaves();
  await act(async () => cleanup());
  useExternalWriteStore.getState().clear();
  useCodexStore.setState({
    entries: [],
    completionTargets: [],
    types: [],
    selectedEntry: null,
  });
  usePhaseStore.getState().resetForProject();
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
  Reflect.deleteProperty(window, "grimodex");
  db.close();
  // 偽時計と一緒に描画の予約だけが消え、次の試験に開始待ちが残るのを防ぐ。
  _resetEditorAnalysisSchedulerForTests();
  vi.useRealTimers();
  // 偽時計に替える前に張られた本物のタイマーも消す。
  _resetEditorAnalysisSchedulerForTests();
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

async function mountDetails(initialText = original) {
  const view = render(<DetailsSection entry={entry} />);
  await screen.findByTestId(`detail-field-${fieldId}`);
  expect(textEditor().getText()).toBe(initialText);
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

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

async function startDelayedAction(action: string) {
  const readStarted = deferred();
  const finishRead = deferred();
  read.mockImplementationOnce(async (sql, params) => {
    const result = readRows(sql, params);
    readStarted.resolve();
    await finishRead.promise;
    return result;
  });
  await clickFieldAction(action);
  await readStarted.promise;
  return () => act(async () => finishRead.resolve());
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

async function deliverChange(
  domain: string,
  opType: string,
  entityType: string,
  entityId: string,
) {
  registerExternalWriteProjectors({
    reloadForeshadows: vi.fn(),
    bumpChronicleRevision: vi.fn(),
    reloadPlotThreads: vi.fn(),
    reloadLabels: vi.fn(),
    reloadProjects: vi.fn(),
  });
  await act(() =>
    processExternalEventsForTest(
      [
        {
          id: 1,
          sequence: 1,
          timestamp: 1,
          projectId: entry.projectId,
          sessionId: "other",
          eventUid: opType,
          domain,
          opType,
          entityType,
          entityId,
          sceneId: null,
          payload: "{}",
          prevHash: "0",
          hash: "1",
        },
      ],
      entry.projectId,
    ),
  );
}

it("定義の作成は項目の行がなくても表示中の一覧に届く", async () => {
  await mountDetails();
  seedField(neighborId, "服装", 1);
  await deliverChange(
    "codex",
    "detail.definition.create",
    "detail",
    neighborId,
  );
  expect(textEditor(neighborId).getText()).toBe(original);
});

const notifyEntry = () =>
  deliverChange("codex", "entry.update", "codex_entry", entry.id);
const notifyDefinition = () =>
  deliverChange("codex", "detail.definition.update", "detail", fieldId);

function renameField() {
  db.prepare(
    "UPDATE codex_detail_definitions SET name = '話し方', version = version + 1 WHERE id = ?",
  ).run(fieldId);
}

it("文字欄の自動保存は太字・段落・作者の印を保ち、続けて打っても開き直しても形が変わらない", async () => {
  const formatted = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", marks: [{ type: "bold" }], text: "太字" },
          {
            type: "text",
            marks: [
              {
                type: "authorship",
                attrs: { source: "ai", timestamp: "2026-01-01T00:00:00.000Z" },
              },
            ],
            text: "生成した文",
          },
        ],
      },
      {
        type: "bulletList",
        content: [
          {
            type: "listItem",
            content: [
              { type: "paragraph", content: [{ type: "text", text: "箇条" }] },
            ],
          },
        ],
      },
      { type: "paragraph", content: [{ type: "text", text: "次の段落" }] },
    ],
  };
  externalValueWrite(fieldId, JSON.stringify(formatted));
  const view = render(<DetailsSection entry={entry} />);
  await screen.findByTestId(`detail-field-${fieldId}`);
  const opened = textEditor().getJSON();
  vi.useFakeTimers();
  const append = (text: string) =>
    act(() => {
      const editor = textEditor();
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, text);
    });

  append("を追記");
  await elapse();
  const edited = textEditor().getJSON();
  expect(JSON.parse(String(savedDetail()?.value))).toEqual(edited);
  // 打った所の前は、開いた時のまま。
  expect(edited.content?.slice(0, 2)).toEqual(opened.content?.slice(0, 2));
  const marks = edited.content?.[0]?.content?.map((node) => node.marks);
  expect(marks?.[0]).toEqual([expect.objectContaining({ type: "bold" })]);
  expect(marks?.[1]).toEqual([
    expect.objectContaining({
      type: "authorship",
      attrs: expect.objectContaining({
        source: "ai",
        timestamp: "2026-01-01T00:00:00.000Z",
      }),
    }),
  ]);

  append("、もう一度");
  await elapse();
  const saved = savedDetail();
  expect(JSON.parse(String(saved?.value))).toEqual(textEditor().getJSON());
  expect(banner()).not.toBeInTheDocument();

  view.unmount();
  vi.useRealTimers();
  render(<DetailsSection entry={entry} />);
  await screen.findByTestId(`detail-field-${fieldId}`);
  expect(JSON.stringify(textEditor().getJSON())).toBe(saved?.value);
  vi.useFakeTimers();
  await elapse(10_000);
  expect(mutate).toHaveBeenCalledTimes(2);
  expect(savedDetail()).toEqual(saved);
});

it("外の通知で隣の値だけが変わっても入力を残し、帯を出さず保存する", async () => {
  seedField(neighborId, "服装", 1);
  await mountDetails();
  typeDetail(local);
  externalDetailWrite(remote, neighborId);
  await notifyEntry();
  expect(banner()).toBeNull();
  expect(textEditor().getText()).toBe(local);
  expect(textEditor(neighborId).getText()).toBe(remote);
  await elapse();
  expect(savedDetail()?.value).toBe(doc(local));
  expect(savedDetail(neighborId)?.value).toBe(doc(remote));
});

it("項目の改名が波及しても値の変わらない欄は止めない", async () => {
  await mountDetails();
  typeDetail(local);
  await deliverChange(
    "codex",
    "codex.renamePropagate",
    "codex_entry",
    entry.id,
  );
  expect(banner()).toBeNull();
  await elapse();
  expect(savedDetail()?.value).toBe(doc(local));
});

it("外の通知で編集中の欄の名前だけが変われば帯を出さず、進んだ版で保存する", async () => {
  await mountDetails();
  typeDetail(local);
  renameField();
  externalDetailWrite(original);
  await notifyDefinition();
  expect(screen.getByText("話し方")).toBeInTheDocument();
  expect(banner()).toBeNull();
  expect(textEditor().getText()).toBe(local);
  await elapse();
  expect(mutate.mock.calls.map(([p]) => p.baseVersion)).toEqual([2]);
  expect(savedDetail()?.value).toBe(doc(local));
});

it("帯のある欄自身の改名を反映し、一度の保持の後に帯を残さない", async () => {
  await mountDetails();
  await createConflict();
  const existing = banner();
  renameField();
  await notifyDefinition();
  expect(screen.getByText("話し方")).toBeInTheDocument();
  expect(textEditor().getText()).toBe(local);
  expect(banner()).toBe(existing);
  await expectKeepSaved();
});

it("外の通知で編集中の値が変われば保存を止め、一度の保持で書く", async () => {
  await mountDetails();
  typeDetail(local);
  externalDetailWrite(remote);
  await notifyEntry();
  expect(banner()).toBeInTheDocument();
  await elapse();
  expect(mutate).not.toHaveBeenCalled();
  await expectKeepSaved();
});

it("項目の種類だけが変わり定義と値が残っても帯を出す", async () => {
  await mountDetails();
  typeDetail(local);
  db.exec("UPDATE codex_entries SET type = 'location', version = version + 1");
  await notifyEntry();
  await elapse();
  expect(banner()).toBeInTheDocument();
  expect(textEditor().getText()).toBe(local);
  expect(mutate).not.toHaveBeenCalled();
  expect(savedDetail()?.value).toBe(doc(original));
});

it("外の通知で値は同じでも型が変われば元の入力と帯を残す", async () => {
  await mountDetails();
  typeDetail(local);
  db.exec("UPDATE codex_detail_definitions SET field_type = 'dropdown'");
  await notifyDefinition();
  expect(banner()).toBeInTheDocument();
  expect(textEditor().getText()).toBe(local);
  await elapse();
  expect(mutate).not.toHaveBeenCalled();
});

it("外の通知で初回入力中の項目が消えれば保存を止める", async () => {
  deleteDetail();
  await mountDetails("");
  typeDetail(local);
  db.exec("DELETE FROM codex_entries");
  await deliverChange("codex", "entry.delete", "codex_entry", entry.id);
  expect(banner()).toBeInTheDocument();
  await elapse();
  expect(mutate).not.toHaveBeenCalled();
});

it("外の通知で値を読めなければ帯を出し、入力を残す", async () => {
  await mountDetails();
  typeDetail(local);
  read.mockImplementation(async (sql, params) => {
    if (sql.includes("codex_detail_values")) throw new Error("読み取り失敗");
    return readRows(sql, params);
  });
  await notifyEntry();
  expect(banner()).toBeInTheDocument();
  expect(textEditor().getText()).toBe(local);
  await elapse();
  expect(mutate).not.toHaveBeenCalled();
});

async function startDelayedSave() {
  const gate = deferred();
  mutate.mockImplementationOnce(async (payload) => {
    const result = persistDetail(payload);
    await gate.promise;
    return result;
  });
  typeDetail(local);
  await elapse();
  expect(savedDetail()).toMatchObject({ value: doc(local), version: 2 });
  typeDetail("追記");
  return () => act(async () => gate.resolve());
}

it("自動保存の応答待ちに同じ欄が外で変われば帯を出し、追記で上書きしない", async () => {
  await mountDetails();
  const finish = await startDelayedSave();
  externalDetailWrite(remote);
  await notifyEntry();
  await finish();
  await elapse();
  expect(banner()).toBeInTheDocument();
  expect(textEditor().getText()).toBe("追記");
  expect(savedDetail()).toMatchObject({ value: doc(remote), version: 3 });
  expect(mutate).toHaveBeenCalledTimes(1);
});

it("自動保存の応答待ちに隣の通知が来ても自分の書込みで帯を出さない", async () => {
  seedField(neighborId, "服装", 1);
  await mountDetails();
  const finish = await startDelayedSave();
  externalDetailWrite(remote, neighborId);
  await notifyEntry();
  const duringSave = banner();
  await finish();
  expect(duringSave).toBeNull();
  expect(banner()).toBeNull();
  await elapse();
  expect(savedDetail()?.value).toBe(doc("追記"));
  expect(mutate.mock.calls.map(([p]) => p.baseVersion)).toEqual([1, 2]);
});

async function startDelayedComparison() {
  const gate = deferred();
  // 保存側の値の読みは止めず、比較の定義読みだけを待たせる。
  const getDefinition = detailApi.getDefinition;
  const delayed = vi
    .spyOn(detailApi, "getDefinition")
    .mockImplementationOnce(async (id) => {
      const result = await getDefinition(id);
      await gate.promise;
      return result;
    });
  await notifyEntry();
  expect(delayed).toHaveBeenCalledExactlyOnceWith(fieldId);
  delayed.mockRestore();
  return () => act(async () => gate.resolve());
}

it.each([original, remote])(
  "比較中に欄を外して戻すと、戻った時の値が変わった場合だけ帯を出す（%s）",
  async (latest) => {
    const view = await mountDetails();
    typeDetail(local);
    const finish = await startDelayedComparison();
    await act(async () => view.unmount());
    expect(mutate).not.toHaveBeenCalled();
    externalDetailWrite(latest);
    await act(async () => {
      render(<DetailsSection entry={entry} />);
    });
    await finish();
    await elapse();
    expect(textEditor().getText()).toBe(local);
    if (latest === original) {
      expect(banner()).toBeNull();
      expect(mutate.mock.calls.map(([p]) => p.baseVersion)).toEqual([2]);
      expect(savedDetail()?.value).toBe(doc(local));
    } else {
      expect(banner()).toBeInTheDocument();
      expect(mutate).not.toHaveBeenCalled();
      await expectKeepSaved();
    }
  },
);

async function reopenHiddenField(latest: string) {
  const details = (mode: "visible" | "hidden") => (
    <Activity mode={mode}>
      <DetailsSection entry={entry} />
    </Activity>
  );
  const view = render(details("visible"));
  await screen.findByTestId(`detail-field-${fieldId}`);
  vi.useFakeTimers();
  typeDetail(local);
  const finish = await startDelayedComparison();
  await act(async () => view.rerender(details("hidden")));
  externalDetailWrite(latest);
  await act(async () => view.rerender(details("visible")));
  await finish();
  await elapse();
}

it("比較中に欄を隠して再表示すると、値が違えば帯を出し保存しない", async () => {
  await reopenHiddenField(remote);
  expect(banner()).toBeInTheDocument();
  expect(textEditor().getText()).toBe(local);
  expect(savedDetail()?.value).toBe(doc(remote));
  expect(mutate).not.toHaveBeenCalled();
});

it("比較中に欄を隠して再表示しても、同じ値なら帯を出さず最新の版で保存する", async () => {
  await reopenHiddenField(original);
  expect(banner()).toBeNull();
  expect(mutate.mock.calls.map(([p]) => p.baseVersion)).toEqual([2]);
  expect(savedDetail()?.value).toBe(doc(local));
});

it("外の通知の比較中は保存せず、次の通知の後に返った古い値は捨てる", async () => {
  await mountDetails();
  typeDetail(local);
  const finish = await startDelayedComparison();
  expect(banner()).toBeNull();
  await elapse();
  expect(mutate).not.toHaveBeenCalled();
  externalDetailWrite(remote);
  await notifyEntry();
  expect(banner()).toBeInTheDocument();
  await finish();
  await elapse();
  expect(mutate).not.toHaveBeenCalled();
  expect(banner()).toBeInTheDocument();
  await expectKeepSaved();
});

it("項目の行で定義を再読し、入力を残したまま未編集の欄を更新する", async () => {
  seedField(neighborId, "服装", 1);
  await mountDetails();
  typeDetail(local);
  externalDetailWrite(remote);
  externalDetailWrite(remote, neighborId);
  db.prepare("UPDATE codex_detail_definitions SET name = ? WHERE id = ?").run(
    "服装の変更",
    neighborId,
  );
  await deliverChange("codex", "entry.update", "codex_entry", entry.id);
  expect(screen.getByText("服装の変更")).toBeInTheDocument();
  expect(banner()).toBeInTheDocument();
  expect(banner(neighborId)).toBeNull();
  expect(textEditor(neighborId).getText()).toBe(remote);
  await elapse();
  expect(textEditor().getText()).toBe(local);
  expect(mutate).not.toHaveBeenCalled();
});

it("帯のある欄も定義の再読後の版で AI への切替を反映し、入力を残す", async () => {
  seedField(neighborId, "服装", 1);
  await mountDetails();
  await createConflict();
  db.prepare(
    "UPDATE codex_detail_definitions SET name = '衣装' WHERE id = ?",
  ).run(neighborId);
  await deliverChange(
    "codex",
    "detail.definition.update",
    "detail",
    neighborId,
  );
  expect(screen.getByText("衣装")).toBeInTheDocument();
  const toggle = screen.getByTestId(`detail-include-context-${fieldId}`);
  expect(screen.getByText("口調")).toBeInTheDocument();
  expect(textEditor().getText()).toBe(local);
  expect(toggle).toHaveAttribute(
    "title",
    i18next.t("codex.detail.aiContextDisabled"),
  );
  for (const enabled of [1, 0]) {
    mutate.mockImplementationOnce((payload) => {
      const result = db
        .prepare(
          "UPDATE codex_detail_definitions SET include_in_context = ?, version = version + 1 WHERE id = ? AND version = ?",
        )
        .run(
          payload.includeInContext,
          payload.definitionId,
          payload.baseVersion,
        );
      return result.changes === 1
        ? { ok: true }
        : { ok: false, error: "detail definition version conflict" };
    });
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        operation: "detail.definition.update",
        definitionId: fieldId,
        includeInContext: enabled,
        baseVersion: enabled ? 0 : 1,
      }),
    );
    expect(
      db
        .prepare(
          "SELECT include_in_context FROM codex_detail_definitions WHERE id = ?",
        )
        .get(fieldId)?.include_in_context,
    ).toBe(enabled);
    expect(toggle).toHaveAttribute(
      "title",
      i18next.t(
        enabled
          ? "codex.detail.aiContextEnabled"
          : "codex.detail.aiContextDisabled",
      ),
    );
    expect(textEditor().getText()).toBe(local);
    expect(banner()).toBeInTheDocument();
  }
});

it("定義の再読で型が変わった欄は帯の解決まで残し、未編集の改名と削除は反映する", async () => {
  seedField(neighborId, "服装", 1);
  seedField("removed", "髪型", 2);
  await mountDetails();
  await createConflict();
  db.prepare(
    "UPDATE codex_detail_definitions SET name = '選択肢', field_type = 'dropdown' WHERE id = ?",
  ).run(fieldId);
  db.prepare(
    "UPDATE codex_detail_definitions SET name = '衣装' WHERE id = ?",
  ).run(neighborId);
  db.exec("DELETE FROM codex_detail_definitions WHERE id = 'removed'");
  await deliverChange("codex", "detail.definition.update", "detail", fieldId);
  expect(screen.getByText("衣装")).toBeInTheDocument();
  expect(screen.queryByTestId("detail-field-removed")).toBeNull();
  expect(screen.getByText("口調")).toBeInTheDocument();
  expect(textEditor().getText()).toBe(local);
  expect(banner()).toBeInTheDocument();
  await clickFieldAction(reloadId);
  expect(screen.getByText("選択肢")).toBeInTheDocument();
  expect(
    screen.getByTestId(`detail-field-dropdown-${fieldId}`),
  ).toBeInTheDocument();
});

it("初めて入力中の欄は定義の削除だけでも入力と帯を残す", async () => {
  deleteDetail();
  seedField(neighborId, "服装", 1);
  await mountDetails("");
  typeDetail(local);
  db.prepare("DELETE FROM codex_detail_definitions WHERE id = ?").run(fieldId);
  await deliverChange("codex", "detail.definition.delete", "detail", fieldId);
  expect(textEditor().getText()).toBe(local);
  expect(banner()).toBeInTheDocument();
  expect(banner(neighborId)).toBeNull();
  await elapse();
  expect(mutate).not.toHaveBeenCalled();
  await clickFieldAction(reloadId);
  expect(screen.queryByTestId(`detail-field-${fieldId}`)).toBeNull();
});

it("段階の上書き中に定義だけが削除されても帯と下書きを残す", async () => {
  const phase = { id: "phase-1", label: "第一部", version: 1 };
  db.prepare(
    "INSERT INTO codex_entry_phases (id, entry_id, label, version) VALUES (?, ?, ?, ?)",
  ).run(phase.id, entry.id, phase.label, phase.version);
  db.prepare("INSERT INTO codex_phase_detail_overrides VALUES (?, ?, ?)").run(
    phase.id,
    fieldId,
    original,
  );
  await usePhaseStore.getState().loadPhasesForEntry(entry.id);
  render(<DetailsSection entry={entry} activePhase={phase} />);
  const inputId = `detail-field-override-input-${fieldId}`;
  const input = await screen.findByTestId(inputId);
  vi.useFakeTimers();
  fireEvent.change(input, { target: { value: local } });
  db.exec(
    "DELETE FROM codex_phase_detail_overrides; DELETE FROM codex_detail_definitions",
  );
  await deliverChange("codex", "detail.definition.delete", "detail", fieldId);
  expect(screen.queryByTestId(inputId)).toBe(input);
  expect(input).toHaveValue(local);
  expect(screen.getByTestId(bannerId)).toBeInTheDocument();
  await elapse();
  expect(mutate).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(screen.getByTestId(reloadId));
  });
  expect(screen.getByTestId("details-section-empty")).toBeInTheDocument();
});

it("定義を削除したら未編集の欄を外し、編集中の欄は帯と入力を残す", async () => {
  seedField(neighborId, "服装", 1);
  await mountDetails();
  typeDetail(local);
  db.exec(
    "DELETE FROM codex_detail_values; DELETE FROM codex_detail_definitions",
  );
  await deliverChange("codex", "entry.update", "codex_entry", entry.id);
  expect(screen.queryByTestId(`detail-field-${neighborId}`)).toBeNull();
  expect(textEditor().getText()).toBe(local);
  expect(banner()).toBeInTheDocument();
  await clickFieldAction(reloadId);
  expect(screen.getByTestId("details-section-empty")).toBeInTheDocument();
});

it("複数の欄のハイライトが描画待ちでも入力から2秒で保存する", async () => {
  seedField(neighborId, "服装", 1);
  await mountDetails();
  await notifyEntry();
  const frame = vi
    .spyOn(globalThis, "requestAnimationFrame")
    .mockReturnValue(0);
  try {
    typeDetail(local);
    await elapse();
    expect(frame).toHaveBeenCalled();
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(savedDetail()?.value).toBe(doc(local));
  } finally {
    frame.mockRestore();
  }
});

it.each([
  ["revision", "project.snapshot.restore", "project_snapshot"],
  ["narrative", "narrative.commit.undo", "narrative_apply_commit"],
  ["narrative", "narrative.commit.redo", "narrative_apply_commit"],
])("%s の %s で値の変わった入力欄だけに帯を出す", async (domain, op, type) => {
  seedField(neighborId, "服装", 1);
  seedField("clean", "髪型", 2);
  await mountDetails();
  typeDetail(local);
  typeDetail(local, neighborId);
  externalDetailWrite(remote);
  externalDetailWrite(original, neighborId);
  externalDetailWrite(remote, "clean");
  await deliverChange(domain, op, type, "snapshot");
  expect(banner()).toBeInTheDocument();
  expect(banner(neighborId)).toBeNull();
  expect(banner("clean")).toBeNull();
  expect(textEditor("clean").getText()).toBe(remote);
  await elapse();
  expect(textEditor().getText()).toBe(local);
  expect(savedDetail()?.value).toBe(doc(remote));
  expect(savedDetail(neighborId)?.value).toBe(doc(local));
  expect(mutate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ definitionId: neighborId, baseVersion: 2 }),
  );
  await expectKeepSaved();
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

it("空でない土台の行が削除されると、作り直さず帯で保存を止める", async () => {
  await mountDetails();
  typeDetail(local);
  deleteDetail();
  await elapse();

  expect(banner()).toBeInTheDocument();
  expect(textEditor().getText()).toBe(local);
  expect(await saveOutcome()).toEqual(expectedSaveFailure);
  expect(mutate).not.toHaveBeenCalled();
  expect(savedDetail()).toBeUndefined();
});

it("空の土台の行が削除されると、行なしを読み直して一度だけ版なしで保存する", async () => {
  deleteDetail();
  insertDetail(fieldId, "{}");
  await mountDetails("");
  typeDetail(local);
  deleteDetail();
  read.mockClear();
  await elapse();

  expect(read).toHaveBeenCalledWith(
    expect.stringContaining('inner join "codex_detail_definitions"'),
    [entry.id],
  );
  expect(mutate.mock.calls.map(([payload]) => payload.baseVersion)).toEqual([
    undefined,
  ]);
  expect(savedDetail()).toMatchObject({ value: doc(local), version: 1 });
  expect(banner()).not.toBeInTheDocument();
  expect(await saveOutcome()).toBeUndefined();
});

it("初回保存が Native に届く直前に相手が同じ行を作ると、入力を残して帯を出す", async () => {
  deleteDetail();
  await mountDetails("");
  mutate.mockImplementationOnce((payload) => {
    expect(savedDetail()).toBeUndefined();
    insertDetail(fieldId, doc(remote));
    return persistDetail(payload);
  });
  typeDetail(local);
  await elapse();

  expect(banner()).toBeInTheDocument();
  expect(textEditor().getText()).toBe(local);
  expect(await saveOutcome()).toEqual(expectedSaveFailure);
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(savedDetail()).toMatchObject({ value: doc(remote), version: 1 });
});

it.each([{ content: undefined }, { content: [] }])(
  "保存先の段落が空なら空の土台と同じ値として送り直す (%j)",
  async ({ content }) => {
    deleteDetail();
    insertDetail(fieldId, "{}");
    await mountDetails("");
    typeDetail(local);
    db.prepare(
      "UPDATE codex_detail_values SET value = ?, version = 2 WHERE definition_id = ?",
    ).run(
      JSON.stringify({
        type: "doc",
        content: [{ type: "paragraph", content }],
      }),
      fieldId,
    );
    await elapse();

    expect(mutate.mock.calls.map(([payload]) => payload.baseVersion)).toEqual([
      1, 2,
    ]);
    expect(savedDetail()).toMatchObject({ value: doc(local), version: 3 });
    expect(banner()).not.toBeInTheDocument();
    expect(await saveOutcome()).toBeUndefined();
  },
);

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

it("再読み込み中に追記すると帯と入力が残り、保持中にさらに打った値も保存できる", async () => {
  await mountDetails();
  await createConflict();
  const finishReload = await startDelayedAction(reloadId);
  const more = `${local}と追記`;
  typeDetail(more);
  await finishReload();

  expect(banner()).toBeInTheDocument();
  expect(textEditor().getText()).toBe(more);
  expect(await saveOutcome()).toEqual(expectedSaveFailure);
  expect(mutate).toHaveBeenCalledTimes(1);

  const finishKeep = await startDelayedAction(keepId);
  const newest = `${more}ともう一文`;
  typeDetail(newest);
  await finishKeep();
  expect(savedDetail()).toMatchObject({ value: doc(newest), version: 3 });
  expect(banner()).not.toBeInTheDocument();
  expect(await saveOutcome()).toBeUndefined();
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

it.each([keepId, reloadId])(
  "外れた欄の読み取りが終わっても開き直した欄の競合は解消されない (%s)",
  async (action) => {
    const old = await mountDetails();
    await createConflict();
    const finishRead = await startDelayedAction(action);
    await act(async () => old.unmount());
    await act(async () => {
      render(<DetailsSection entry={entry} />);
    });
    expect(textEditor().getText()).toBe(local);
    expect(banner()).toBeInTheDocument();
    const reloadNonce = useExternalWriteStore.getState().reloadNonce;

    await finishRead();
    await elapse(6000);

    expect(banner()).toBeInTheDocument();
    expect(textEditor().getText()).toBe(local);
    expect(useExternalWriteStore.getState().reloadNonce).toEqual(reloadNonce);
    expect(await saveOutcome()).toEqual(expectedSaveFailure);
    expect(mutate).toHaveBeenCalledTimes(1);
  },
);

it.each([keepId, reloadId])(
  "開き直した欄の競合を解決すると、外れた欄の同じ鍵の保留も消える (%s)",
  async (action) => {
    const old = await mountDetails();
    const oldWriteStarted = deferred();
    const finishOldWrite = deferred();
    mutate.mockImplementationOnce(async (payload) => {
      oldWriteStarted.resolve();
      await finishOldWrite.promise;
      return persistDetail(payload);
    });
    typeDetail(local);
    await act(async () => old.unmount());
    await oldWriteStarted.promise;
    await act(async () => {
      render(<DetailsSection entry={entry} />);
    });
    expect(textEditor().getText()).toBe(original);
    const newDraft = `${local}と開き直して追記`;
    typeDetail(newDraft);
    externalDetailWrite(remote);
    await act(async () => finishOldWrite.resolve());
    expect(textEditor().getText()).toBe(newDraft);
    expect(banner()).not.toBeInTheDocument();
    await elapse();
    expect(banner()).toBeInTheDocument();
    expect(await saveOutcome()).toEqual(expectedSaveFailure);
    expect(mutate).toHaveBeenCalledTimes(2);

    await clickFieldAction(action);

    expect(banner()).not.toBeInTheDocument();
    const chosen = action === keepId ? newDraft : remote;
    expect(textEditor().getText()).toBe(chosen);
    expect(savedDetail()).toMatchObject({ value: doc(chosen) });
    expect(await saveOutcome()).toBeUndefined();
    expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
  },
);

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

const dropdown = {
  id: "field-dropdown",
  type: "dropdown",
  initial: "味方",
  local: "中立",
  remote: "敵",
  other: "不明",
} as const;
const reference = {
  id: "field-reference",
  type: "codex_reference",
  initial: "ref-initial",
  local: "ref-local",
  remote: "ref-remote",
  other: "ref-other",
} as const;
type ChoiceField = typeof dropdown | typeof reference;
const referenceNames: Record<string, string> = {
  [reference.initial]: "最初の参照先",
  [reference.local]: "手元の参照先",
  [reference.remote]: "相手の参照先",
  [reference.other]: "別の参照先",
};

function seedChoiceField(choice: ChoiceField) {
  if (choice.type === "dropdown") {
    seedField(
      choice.id,
      "立場",
      1,
      choice.type,
      choice.initial,
      JSON.stringify({
        options: [choice.initial, choice.local, choice.remote, choice.other],
      }),
    );
    return;
  }
  seedField(choice.id, "参照先", 2, choice.type, choice.initial);
  const insertEntry = db.prepare(
    "INSERT INTO codex_entries (id, project_id, type, name) VALUES (?, ?, ?, ?)",
  );
  for (const [id, name] of Object.entries(referenceNames)) {
    insertEntry.run(id, entry.projectId, entry.type, name);
  }
  const insertType = db.prepare(
    "INSERT INTO codex_types (id, project_id, slug, label, palette_index) VALUES (?, ?, ?, ?, ?)",
  );
  BUILTIN_CODEX_TYPES.forEach((slug, index) =>
    insertType.run(slug, entry.projectId, slug, slug, index),
  );
}

function dropdownControl() {
  return screen.getByTestId(`detail-field-dropdown-${dropdown.id}`);
}

function referenceControl() {
  return screen.getByTestId(`detail-field-ref-${reference.id}`);
}

function expectChoice(choice: ChoiceField, value: string) {
  if (choice.type === "dropdown") {
    expect(dropdownControl()).toHaveValue(value);
  } else {
    expect(referenceControl()).toHaveTextContent(
      referenceNames[value] ?? value,
    );
  }
}

async function choose(choice: ChoiceField, value: string) {
  if (choice.type === "dropdown") {
    await act(async () =>
      fireEvent.change(dropdownControl(), { target: { value } }),
    );
  } else {
    await act(async () => fireEvent.click(referenceControl()));
    await act(async () =>
      fireEvent.click(screen.getByTestId(`pin-entry-pick-${value}`)),
    );
  }
}

async function conflictChoice(choice: ChoiceField) {
  externalValueWrite(choice.id, choice.remote);
  await choose(choice, choice.local);
  expect(banner(choice.id)).toBeInTheDocument();
}

it("切替の保存待ち中は選択を受け付けず、解除後は保存する", async () => {
  seedChoiceField(dropdown);
  await mountDetails();
  expectChoice(dropdown, dropdown.initial);

  let lease!: ReturnType<typeof acquireQuiescenceLease>;
  act(() => {
    lease = acquireQuiescenceLease("workspace-open");
  });
  try {
    await choose(dropdown, dropdown.local);
    expectChoice(dropdown, dropdown.initial);
    expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
    expect(mutate).not.toHaveBeenCalled();
  } finally {
    act(() => lease.release());
  }

  await choose(dropdown, dropdown.local);
  expectChoice(dropdown, dropdown.local);
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(savedDetail(dropdown.id)).toMatchObject({
    value: dropdown.local,
    version: 2,
  });
});

it("選択の保存が競合以外で失敗すると通知し、次の流しで保存する", async () => {
  seedChoiceField(dropdown);
  await mountDetails();
  const reason = "fixture write failure";
  mutate.mockReturnValueOnce({ ok: false, error: reason });
  const toastCount = toast.getHistory().length;

  await choose(dropdown, dropdown.local);

  expectChoice(dropdown, dropdown.local);
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(savedDetail(dropdown.id)).toMatchObject({
    value: dropdown.initial,
    version: 1,
  });
  expect(toast.getHistory().slice(toastCount)).toEqual([
    expect.objectContaining({
      type: "error",
      title: i18next.t("autoSave.failed", { reason }),
    }),
  ]);
  expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
  expect(banner(dropdown.id)).not.toBeInTheDocument();

  expect(await saveOutcome()).toBeUndefined();
  expect(mutate).toHaveBeenCalledTimes(2);
  expect(savedDetail(dropdown.id)).toMatchObject({
    value: dropdown.local,
    version: 2,
  });
  expectChoice(dropdown, dropdown.local);
  expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
  expect(banner(dropdown.id)).not.toBeInTheDocument();
});

it.each([dropdown, reference])(
  "$type の競合は欄の直下に帯を出し、再選択や流しで再送しない",
  async (choice) => {
    seedChoiceField(choice);
    await mountDetails();
    await elapse(0);
    expectChoice(choice, choice.initial);
    await conflictChoice(choice);
    const control =
      choice.type === "dropdown" ? dropdownControl() : referenceControl();
    const controlRow =
      choice.type === "dropdown" ? control : control.parentElement;
    expect(controlRow?.nextElementSibling).toBe(banner(choice.id));
    expect(screen.getAllByTestId(bannerId)).toEqual([banner(choice.id)]);
    expectChoice(choice, choice.local);
    expect(mutate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        definitionId: choice.id,
        value: choice.local,
        baseVersion: 1,
      }),
    );
    expect(hasExternalEditConflictForId(entry.id)).toBe(false);
    expect(
      hasExternalEditConflictForKind("tree", { includeLegacy: true }),
    ).toBe(false);

    await choose(choice, choice.other);
    await elapse(6000);

    expectChoice(choice, choice.other);
    expect(banner(choice.id)).toBeInTheDocument();
    expect(await saveOutcome()).toEqual(expectedSaveFailure);
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(savedDetail(choice.id)).toMatchObject({
      value: choice.remote,
      version: 2,
    });
  },
);

it.each([dropdown, reference])(
  "$type の保持は最後に選び直した値を最新の版で保存する",
  async (choice) => {
    seedChoiceField(choice);
    await mountDetails();
    await conflictChoice(choice);
    await choose(choice, choice.other);
    externalValueWrite(choice.id, choice.remote);

    await clickFieldAction(keepId, choice.id);

    expect(mutate.mock.calls.map(([payload]) => payload.baseVersion)).toEqual([
      1, 3,
    ]);
    expect(savedDetail(choice.id)).toMatchObject({
      value: choice.other,
      version: 4,
    });
    expectChoice(choice, choice.other);
    expect(banner(choice.id)).not.toBeInTheDocument();
    expect(await saveOutcome()).toBeUndefined();
  },
);

it.each([dropdown, reference])(
  "$type の再読み込みは失敗時に選択を残し、成功時に保存先の値を表示する",
  async (choice) => {
    seedChoiceField(choice);
    await mountDetails();
    await conflictChoice(choice);
    read.mockImplementationOnce(() => {
      throw new Error("fixture read failure");
    });

    await clickFieldAction(reloadId, choice.id);

    expectChoice(choice, choice.local);
    expect(banner(choice.id)).toBeInTheDocument();
    expect(await saveOutcome()).toEqual(expectedSaveFailure);

    await clickFieldAction(reloadId, choice.id);

    expectChoice(choice, choice.remote);
    expect(banner(choice.id)).not.toBeInTheDocument();
    expect(await saveOutcome()).toBeUndefined();
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(savedDetail(choice.id)).toMatchObject({
      value: choice.remote,
      version: 2,
    });
  },
);

it.each([dropdown, reference])(
  "$type の値が同じで版だけ進むと一度だけ送り直す",
  async (choice) => {
    seedChoiceField(choice);
    await mountDetails();
    externalValueWrite(choice.id, choice.initial);

    await choose(choice, choice.local);

    expect(mutate.mock.calls.map(([payload]) => payload.baseVersion)).toEqual([
      1, 2,
    ]);
    expect(savedDetail(choice.id)).toMatchObject({
      value: choice.local,
      version: 3,
    });
    expect(banner(choice.id)).not.toBeInTheDocument();
    expect(await saveOutcome()).toBeUndefined();
    expect(mutate).toHaveBeenCalledTimes(2);
  },
);

it("再読み込みで参照先が見つからなければ、前の名前の代わりに現在の ID を表示する", async () => {
  seedChoiceField(reference);
  await mountDetails();
  await conflictChoice(reference);
  const missingId = "missing-reference";
  externalValueWrite(reference.id, missingId);

  await clickFieldAction(reloadId, reference.id);

  expect(referenceControl()).toHaveTextContent(missingId);
  expect(referenceControl()).not.toHaveTextContent(
    referenceNames[reference.local],
  );
  expect(banner(reference.id)).not.toBeInTheDocument();
});

it("参照のクリアが競合すると、空の表示と帯を残して保存を止める", async () => {
  seedChoiceField(reference);
  await mountDetails();
  externalValueWrite(reference.id, reference.remote);

  await act(async () =>
    fireEvent.click(
      screen.getByTestId(`detail-field-ref-clear-${reference.id}`),
    ),
  );

  expect(referenceControl()).toHaveTextContent(
    i18next.t("codex.detail.selectReference"),
  );
  expect(banner(reference.id)).toBeInTheDocument();
  expect(await saveOutcome()).toEqual(expectedSaveFailure);
  expect(mutate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      definitionId: reference.id,
      value: "",
      baseVersion: 1,
    }),
  );
  expect(savedDetail(reference.id)).toMatchObject({
    value: reference.remote,
    version: 2,
  });
});

it("選択と参照を項目・欄ごとの鍵で預け、項目を切り替えて戻ると両方の入力と帯が戻る", async () => {
  seedChoiceField(dropdown);
  seedChoiceField(reference);
  const view = await mountDetails();
  await conflictChoice(dropdown);
  await conflictChoice(reference);
  const otherEntry = { ...entry, id: reference.other };
  const switchTo = (target: CodexEntry) =>
    act(async () => view.rerender(<DetailsSection entry={target} />));

  await switchTo(otherEntry);
  expect(dropdownControl()).toHaveValue("");
  expect(screen.queryByTestId(bannerId)).not.toBeInTheDocument();
  expect(await saveOutcome()).toEqual(expectedSaveFailure);

  await switchTo(entry);
  for (const choice of [dropdown, reference]) {
    expectChoice(choice, choice.local);
    expect(banner(choice.id)).toBeInTheDocument();
    expect(savedDetail(choice.id)).toMatchObject({
      value: choice.remote,
      version: 2,
    });
  }
  expect(await saveOutcome()).toEqual(expectedSaveFailure);
  expect(mutate).toHaveBeenCalledTimes(2);

  await switchTo(otherEntry);
  for (const choice of [dropdown, reference]) {
    discardDetachedDrafts(`codex:${entry.id}:detail:${choice.id}`);
  }
  await switchTo(entry);
  for (const choice of [dropdown, reference]) {
    expectChoice(choice, choice.remote);
    expect(banner(choice.id)).not.toBeInTheDocument();
  }
  expect(await saveOutcome()).toBeUndefined();
  expect(mutate).toHaveBeenCalledTimes(2);
});

it("選択・参照・文字が同時に競合しても、選択の保持はその欄だけを解決する", async () => {
  seedChoiceField(dropdown);
  seedChoiceField(reference);
  await mountDetails();
  await conflictChoice(dropdown);
  await conflictChoice(reference);
  await createConflict();
  expect(screen.getAllByTestId(bannerId)).toHaveLength(3);
  const referenceRow = savedDetail(reference.id);
  const textRow = savedDetail();

  await clickFieldAction(keepId, dropdown.id);

  expect(banner(dropdown.id)).not.toBeInTheDocument();
  expect(savedDetail(dropdown.id)).toMatchObject({
    value: dropdown.local,
    version: 3,
  });
  expect(banner(reference.id)).toBeInTheDocument();
  expectChoice(reference, reference.local);
  expect(savedDetail(reference.id)).toEqual(referenceRow);
  expect(banner()).toBeInTheDocument();
  expect(textEditor().getText()).toBe(local);
  expect(savedDetail()).toEqual(textRow);
  expect(await saveOutcome()).toEqual(expectedSaveFailure);
  expect(mutate.mock.calls.map(([payload]) => payload.definitionId)).toEqual([
    dropdown.id,
    reference.id,
    fieldId,
    dropdown.id,
  ]);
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

  replaceSummary(summary, "要約の下書き");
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
  expect(summaryText(summary)).toBe("要約の下書き");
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
    expect.objectContaining({
      summary: summaryDocFromPlain("要約の下書き"),
      baseVersion: 2,
    }),
  );
  expect(savedEntry()).toEqual({
    ...before,
    summary: summaryDocFromPlain("要約の下書き"),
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

  expect(summaryText(summary)).toBe("外で保存した要約");
  expect(itemBanner.queryByTestId(reloadId)).not.toBeInTheDocument();
  expect(banner()).toBeInTheDocument();
  expect(textEditor().getText()).toBe(local);
  expect(savedDetail()).toEqual(detail);
  expect(savedEntry()).toEqual(before);
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(updateEntry).not.toHaveBeenCalled();
});

async function keepErrors() {
  const notify = vi.spyOn(toast, "error");
  try {
    await clickFieldAction(keepId);
    return [...notify.mock.calls];
  } finally {
    notify.mockRestore();
  }
}

async function expectKeepInterrupted(
  expected: string,
  writes = 0,
  stored = doc(expected),
) {
  const key = useExternalWriteStore.getState().conflicts[0].documentKey!;
  const before = mutate.mock.calls.length;
  const errors = await keepErrors();
  expect(mutate).toHaveBeenCalledTimes(before + writes);
  expect(savedDetail()?.value).toBe(stored);
  expect(banner()).toBeInTheDocument();
  expect(textEditor().getText()).toBe(local);
  expect(errors).toEqual([
    [
      i18next.t("externalWrite.conflictBody"),
      { id: `keep-interrupted:${externalDocumentStateKey(key)}` },
    ],
  ]);
}

async function expectKeepSaved() {
  const before = mutate.mock.calls.length;
  expect(await keepErrors()).toEqual([]);
  expect(mutate).toHaveBeenCalledTimes(before + 1);
  expect(savedDetail()?.value).toBe(doc(local));
  expect(banner()).not.toBeInTheDocument();
}

it("帯の後に欄の値が変わると保持を止め、押し直すと保存する", async () => {
  await mountDetails();
  await createConflict();
  externalDetailWrite("帯の後の値");
  await expectKeepInterrupted("帯の後の値");
  await expectKeepSaved();
});

it("自動保存の競合時に読めなければ土台と同じ値でも保持を止める", async () => {
  await mountDetails();
  typeDetail(local);
  externalDetailWrite(original);
  mutate.mockImplementationOnce((payload) => {
    read.mockRejectedValueOnce(new Error("読み取り失敗"));
    return persistDetail(payload);
  });
  await elapse();
  expect(banner()).toBeInTheDocument();
  await expectKeepInterrupted(original);
  await expectKeepSaved();
});

it("自動の送り直しも競合すると直前に読んだ欄の値と保持時の値を比べる", async () => {
  await mountDetails();
  typeDetail(local);
  externalDetailWrite(original);
  mutate
    .mockImplementationOnce(persistDetail)
    .mockImplementationOnce((payload) => {
      externalDetailWrite(remote);
      return persistDetail(payload);
    });
  await elapse();
  expect(mutate).toHaveBeenCalledTimes(2);
  expect(banner()).toBeInTheDocument();
  await expectKeepInterrupted(remote);
  await expectKeepSaved();
});

it("欄を開き直した後に値が変わると保持を止め、押し直すと保存する", async () => {
  const view = await mountDetails();
  await createConflict();
  view.unmount();
  await act(async () => {
    render(<DetailsSection entry={entry} />, { reactStrictMode: true });
  });
  expect(banner()).toBeInTheDocument();
  externalDetailWrite("開き直した後の値");
  await expectKeepInterrupted("開き直した後の値");
  await expectKeepSaved();
});

it("保持の書き込み中に欄の値が変わると通知し、押し直すと保存する", async () => {
  await mountDetails();
  await createConflict();
  mutate.mockImplementationOnce((payload) => {
    externalDetailWrite("保持中の値");
    return persistDetail(payload);
  });
  await expectKeepInterrupted("保持中の値", 1);
  await expectKeepSaved();
});

it("保持で読めなければ保存失敗だけを通知し、押し直すと保存する", async () => {
  await mountDetails();
  await createConflict();
  const reason = "保持の読み取り失敗";
  read.mockRejectedValueOnce(new Error(reason));
  expect(await keepErrors()).toEqual([
    [i18next.t("autoSave.failed", { reason })],
  ]);
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(savedDetail()?.value).toBe(doc(remote));
  expect(banner()).toBeInTheDocument();
  await expectKeepSaved();
});

it("保持中に続けて欄の値が変わると毎回通知し、変わらなくなると保存する", async () => {
  await mountDetails();
  await createConflict();
  for (const value of ["途中の値", "最後の値"]) {
    mutate.mockImplementationOnce((payload) => {
      externalDetailWrite(value);
      return persistDetail(payload);
    });
    await expectKeepInterrupted(value, 1);
  }
  await expectKeepSaved();
});

it("保持の書き込みが競合以外で失敗しても押し直すと保存する", async () => {
  await mountDetails();
  await createConflict();
  mutate.mockReturnValueOnce({ ok: false, error: "書き込み失敗" });
  const errors = await keepErrors();
  expect(errors.map(([message]) => message)).not.toContain(
    i18next.t("externalWrite.conflictBody"),
  );
  expect(mutate).toHaveBeenCalledTimes(2);
  expect(savedDetail()?.value).toBe(doc(remote));
  expect(banner()).toBeInTheDocument();
  await expectKeepSaved();
});

it("帯の後に欄の版だけが進むと保持は新しい版で保存する", async () => {
  await mountDetails();
  await createConflict();
  externalDetailWrite(remote);
  await expectKeepSaved();
  expect(mutate.mock.lastCall?.[0].baseVersion).toBe(3);
});

it("帯の後に空の文字欄の保存表現だけが変わっても保持で保存する", async () => {
  await mountDetails();
  typeDetail(local);
  externalValueWrite(fieldId, "{}");
  await elapse();
  expect(banner()).toBeInTheDocument();
  externalValueWrite(fieldId, "");
  await expectKeepSaved();
});

it("読めずに出た帯の後に文字欄の値が空になると、保持は止め、押し直すと保存する", async () => {
  await mountDetails();
  typeDetail(local);
  externalDetailWrite(original);
  mutate.mockImplementationOnce((payload) => {
    read.mockRejectedValueOnce(new Error("読み取り失敗"));
    return persistDetail(payload);
  });
  await elapse();
  expect(banner()).toBeInTheDocument();
  externalValueWrite(fieldId, "");
  await expectKeepInterrupted("", 0, "");
  await expectKeepSaved();
});
