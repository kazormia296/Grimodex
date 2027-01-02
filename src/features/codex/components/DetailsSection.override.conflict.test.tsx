// @vitest-environment happy-dom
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
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushStrictQuiescence } from "@/application/lifecycle/quiescenceCoordinator";
import { acquireQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  codexDetailDefinitions,
  codexDetailValues,
  codexEntries,
  codexEntryPhases,
  codexPhaseDetailOverrides,
  codexTypes,
} from "@/db/schema";
import { registerExternalWriteProjectors } from "@/application/externalWrites/externalWriteProjectors";
import { processExternalEventsForTest } from "@/features/concurrency/externalWriteFeed";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { holdConflict } from "@/features/concurrency/keepConflictHold";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import {
  discardDetachedDrafts,
  latestDetachedDraft,
} from "@/hooks/detachedDrafts";
import {
  discardAllAutoSaves,
  hasAnyPendingOrFailedAutoSave,
} from "@/hooks/useAutoSave";
import {
  hasExternalEditConflictForId,
  hasExternalEditConflictForKind,
} from "@/lib/externalEditConflictRegistry";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import type { CodexEntry } from "../api";
import * as phaseApi from "../phaseApi";
import { PhaseVersionConflictError } from "../phaseOcc";
import { usePhaseStore } from "../phaseStore";
import { DetailsSection } from "./DetailsSection";
import { DetailsTab } from "./DetailsTab";
import * as detailValueSave from "./useDetailValueSave";

vi.mock("@/features/concurrency/externalWriteCodexFanOut", () => ({
  fanOutCodexChanges: vi.fn(),
}));

const sqlite = process.getBuiltinModule("node:sqlite");
const entry = {
  id: "entry-1",
  projectId: "project-1",
  type: "character",
  summary: "Base の要約",
  content: "{}",
} as CodexEntry;
const otherEntry = { ...entry, id: "entry-2" };
const phaseId = "phase-1";
const otherPhase = "phase-2";
const sceneId = "scene-1";
const fieldId = "field-1";
const neighborId = "field-2";
const original = "最初の値";
const local = "入力した値";
const remote = "外で保存した値";
const phaseSummary = "段階の要約";
const bannerId = "external-edit-conflict";
const versionConflict = { ok: false, error: "phase version conflict" };
let db: DatabaseSync;

type Payload = {
  operation: string;
  phaseId: string;
  baseVersion: number;
  detailOverrides: { definitionId: string; value: string | null }[];
};

function savedPhase(id = phaseId) {
  const row = db
    .prepare("SELECT * FROM codex_entry_phases WHERE id = ?")
    .get(id);
  if (!row) throw new Error(`Missing fixture phase: ${id}`);
  return row;
}

function savedValue(id = fieldId, target = phaseId) {
  return db
    .prepare(
      "SELECT value FROM codex_phase_detail_overrides WHERE phase_id = ? AND definition_id = ?",
    )
    .get(target, id)?.value;
}

// The native boundary checks the Phase version and replaces the entire collection.
function persist(payload: Payload) {
  const phase = savedPhase(payload.phaseId);
  if (phase.version !== payload.baseVersion) return versionConflict;
  expect(payload.operation).toBe("phase.aggregate");
  expect(payload).not.toHaveProperty("summaryOverride");
  expect(payload).not.toHaveProperty("contentOverride");
  db.prepare("DELETE FROM codex_phase_detail_overrides WHERE phase_id = ?").run(
    payload.phaseId,
  );
  for (const row of payload.detailOverrides) {
    db.prepare("INSERT INTO codex_phase_detail_overrides VALUES (?, ?, ?)").run(
      payload.phaseId,
      row.definitionId,
      row.value,
    );
  }
  bumpVersion(payload.phaseId);
  return { ok: true };
}

const mutate = vi.fn(persist);
function readRows(sql: string, params: SQLInputValue[]) {
  // Drizzle's joined detail read has duplicate column names.
  return {
    ok: true,
    value: { rows: db.prepare(`SELECT * FROM (${sql})`).all(...params) },
  };
}
const read = vi.fn(async (sql: string, params: SQLInputValue[]) =>
  readRows(sql, params),
);

function seedPhase(id: string, entryId = entry.id) {
  db.prepare(
    "INSERT INTO codex_entry_phases (id, entry_id, label, anchor_node_id, summary_override, content_override, version) VALUES (?, ?, ?, ?, ?, ?, 1)",
  ).run(id, entryId, "第一部", sceneId, phaseSummary, "{}");
  db.prepare("INSERT INTO codex_phase_detail_overrides VALUES (?, ?, ?)").run(
    id,
    fieldId,
    original,
  );
}

function seedNeighbor() {
  db.prepare(
    "INSERT INTO codex_detail_definitions SELECT ?, project_id, type_slug, ?, field_type, field_config, 1, include_in_context, version, created_at, updated_at FROM codex_detail_definitions WHERE id = ?",
  ).run(neighborId, "隣の欄", fieldId);
  db.prepare("INSERT INTO codex_phase_detail_overrides VALUES (?, ?, ?)").run(
    phaseId,
    neighborId,
    original,
  );
}

function bumpVersion(id = phaseId) {
  db.prepare(
    "UPDATE codex_entry_phases SET version = version + 1 WHERE id = ?",
  ).run(id);
}

function externalWrite(value: string | null = remote, id = fieldId) {
  db.prepare(
    "UPDATE codex_phase_detail_overrides SET value = ? WHERE phase_id = ? AND definition_id = ?",
  ).run(value, phaseId, id);
  bumpVersion();
}

beforeEach(() => {
  db = new sqlite.DatabaseSync(":memory:");
  for (const table of [
    codexEntries,
    codexDetailDefinitions,
    codexDetailValues,
    codexEntryPhases,
    codexPhaseDetailOverrides,
    codexTypes,
  ]) {
    const columns = Object.values(getTableColumns(table)).map(
      (col) => `"${col.name}"`,
    );
    db.exec(`CREATE TABLE ${getTableName(table)} (${columns.join(",")})`);
  }
  for (const item of [entry, otherEntry]) {
    db.prepare(
      "INSERT INTO codex_entries (id, project_id, type) VALUES (?, ?, ?)",
    ).run(item.id, item.projectId, item.type);
  }
  db.prepare(
    `INSERT INTO codex_detail_definitions
    (id, project_id, type_slug, name, field_type, sort_order, include_in_context, version)
    VALUES (?, ?, ?, '口調', 'text', 0, 0, 0)`,
  ).run(fieldId, entry.projectId, entry.type);
  seedPhase(phaseId);
  mutate.mockReset();
  read.mockReset();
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
        args: { sql: string; params: SQLInputValue[]; payload: Payload },
      ) => {
        if (command === "db_execute") return read(args.sql, args.params);
        if (command === "codex_mutate") return mutate(args.payload);
        throw new Error(`Unexpected IPC: ${command}`);
      },
    },
  });
});

afterEach(async () => {
  discardAllAutoSaves();
  await act(async () => cleanup());
  for (const id of [fieldId, neighborId]) {
    discardDetachedDrafts(`codex:${entry.id}:override:${phaseId}:${id}`);
  }
  useExternalWriteStore.getState().clear();
  useEditorSessionStore.getState().resetForProject();
  useGlobalHistoryStore.getState().clear();
  usePhaseStore.getState().resetForProject();
  useTreeStore.setState({ activeSceneId: undefined });
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
  Reflect.deleteProperty(window, "grimodex");
  db.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function PhaseDetails({
  item = entry,
  id = phaseId,
}: {
  item?: CodexEntry;
  id?: string;
}) {
  const phase = usePhaseStore((state) =>
    state.phasesByEntry[item.id]?.find((p) => p.id === id),
  );
  return <DetailsSection entry={item} activePhase={phase} />;
}

const fieldTestId = (id = fieldId) => `detail-field-override-input-${id}`;
const input = (id = fieldId) =>
  screen.getByTestId<HTMLInputElement>(fieldTestId(id));
const typeValue = (value = local, id = fieldId) =>
  fireEvent.change(input(id), { target: { value } });
const blur = (id = fieldId) =>
  act(async () => {
    fireEvent.blur(input(id));
  });
function banner(control: HTMLElement = input()) {
  const next = control.nextElementSibling;
  return next?.getAttribute("data-testid") === bannerId
    ? (next as HTMLElement)
    : null;
}
const actionButton = (action: "keep" | "reload", control?: HTMLElement) => {
  const conflict = banner(control);
  expect(conflict).not.toBeNull();
  return within(conflict!).getByTestId(`external-edit-${action}`);
};
const choose = (action: "keep" | "reload", control?: HTMLElement) =>
  act(async () => {
    fireEvent.click(actionButton(action, control));
  });

async function mountDetails(expected = original) {
  await usePhaseStore.getState().loadPhasesForEntry(entry.id);
  const view = render(<PhaseDetails />);
  expect(await screen.findByTestId(fieldTestId())).toHaveValue(expected);
  return view;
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

function notify(
  opType = "phase.update",
  entityType = "phase",
  entityId = phaseId,
  valueId?: string,
) {
  registerExternalWriteProjectors({
    reloadForeshadows: vi.fn(),
    bumpChronicleRevision: vi.fn(),
    reloadPlotThreads: vi.fn(),
    reloadLabels: vi.fn(),
    reloadProjects: vi.fn(),
  });
  const event = {
    id: 1,
    sequence: 1,
    timestamp: 1,
    projectId: entry.projectId,
    sessionId: "other",
    eventUid: opType,
    domain: "codex",
    opType,
    entityType,
    entityId,
    sceneId: null,
    payload: "{}",
    prevHash: "0",
    hash: "1",
  };
  // 値の保存では、値の行とその持ち主への通知がこの順で届く。
  const events = valueId
    ? [
        {
          ...event,
          eventUid: "detail.value.upsert",
          opType: "detail.value.upsert",
          entityType: "detail",
          entityId: valueId,
        },
        { ...event, id: 2, sequence: 2 },
      ]
    : [event];
  return act(() => processExternalEventsForTest(events, entry.projectId));
}

it("段階の通知で隣だけ変われば上書きの入力を残し、新しい版で一度だけ保存する", async () => {
  seedNeighbor();
  await mountDetails();
  typeValue();
  externalWrite(remote, neighborId);
  await notify();
  expect(input()).toHaveValue(local);
  expect(banner()).toBeNull();
  await blur();
  expect(mutate.mock.calls.map(([p]) => p.baseVersion)).toEqual([2]);
  expect(savedValue()).toBe(local);
  expect(savedValue(neighborId)).toBe(remote);
});

it("段階の通知で編集中の上書きだけに帯を出し、一度の保持で保存する", async () => {
  await mountDetails();
  typeValue();
  externalWrite();
  await notify("phase.update", "phase", otherPhase);
  expect(banner()).toBeNull();
  await notify();
  expect(banner()).toBeInTheDocument();
  await blur();
  expect(mutate).not.toHaveBeenCalled();
  await choose("keep");
  expect(savedValue()).toBe(local);
  expect(banner()).toBeNull();
});

it("定義の通知で上書きの名前だけ変われば帯を出さずに表示を更新する", async () => {
  await mountDetails();
  typeValue();
  db.exec("UPDATE codex_detail_definitions SET name = '話し方'");
  await notify("detail.definition.update", "detail", fieldId);
  expect(screen.getByText("話し方")).toBeInTheDocument();
  expect(input()).toHaveValue(local);
  expect(banner()).toBeNull();
  await blur();
  expect(savedValue()).toBe(local);
});

it.each([original, null])(
  "段階の通知で上書きが消えれば入力と帯を残す（元の値: %s）",
  async (value) => {
    if (value === null) externalWrite(null);
    await mountDetails(value ?? "");
    typeValue();
    db.exec("DELETE FROM codex_phase_detail_overrides");
    bumpVersion();
    await notify();
    expect(input()).toHaveValue(local);
    expect(banner()).toBeInTheDocument();
    await blur();
    expect(mutate).not.toHaveBeenCalled();
  },
);

it.each([
  ["phase.delete", "phase", phaseId, "codex_entry_phases"],
  ["entry.delete", "codex_entry", entry.id, "codex_entries"],
])("%s で上書きの親が消えたら入力と帯を残す", async (op, kind, id, table) => {
  await mountDetails();
  typeValue();
  db.exec(`DELETE FROM ${table}`);
  await notify(op, kind, id);
  expect(input()).toHaveValue(local);
  expect(banner()).toBeInTheDocument();
  await blur();
  expect(mutate).not.toHaveBeenCalled();
});

it("上書きの比較中の blur は保存せず、新しい通知と前後した古い変更は採用しない", async () => {
  await mountDetails();
  typeValue();
  externalWrite();
  const list = phaseApi.listDetailOverridesByPhase;
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const delayed = vi
    .spyOn(phaseApi, "listDetailOverridesByPhase")
    .mockImplementationOnce(async (id) => {
      const result = await list(id);
      await gate;
      return result;
    });
  await notify();
  expect(delayed).toHaveBeenCalledWith(phaseId);
  await blur();
  expect(mutate).not.toHaveBeenCalled();
  expect(banner()).toBeNull();
  externalWrite(original);
  await notify();
  await act(async () => finish());
  expect(banner()).toBeNull();
  await blur();
  expect(mutate.mock.calls.map(([p]) => p.baseVersion)).toEqual([3]);
  expect(savedValue()).toBe(local);
});

it("033-1: 版が土台と同じでも対象欄の DB の値が変わっていれば書かない", async () => {
  await mountDetails();
  typeValue();
  db.prepare(
    "UPDATE codex_phase_detail_overrides SET value = ? WHERE phase_id = ? AND definition_id = ?",
  ).run(remote, phaseId, fieldId);
  expect(savedPhase().version).toBe(1);
  await blur();
  expect(savedValue()).toBe(remote);
  expect(mutate).not.toHaveBeenCalled();
  expect(banner()).toBeInTheDocument();
  expect(input()).toHaveValue(local);
});

it("033-2: 終了の流しだけで上書きの初回保存と送り直しに既存下書きの許可を渡す", async () => {
  seedNeighbor();
  await mountDetails();
  const patch = vi.spyOn(phaseApi, "patchPhaseAggregate");
  typeValue();
  await blur();
  expect(patch.mock.calls[0]?.[0]).not.toHaveProperty("preexistingDraft");
  expect(savedValue()).toBe(local);

  typeValue("終了前の入力");
  externalWrite(remote, neighborId);
  const lease = acquireQuiescenceLease("window-close");
  try {
    const failure = await saveOutcome();
    expect(patch.mock.calls.slice(1).map(([args]) => args)).toEqual([
      expect.objectContaining({ baseVersion: 2, preexistingDraft: true }),
      expect.objectContaining({ baseVersion: 3, preexistingDraft: true }),
    ]);
    expect(failure).toBeUndefined();
    expect(savedValue()).toBe("終了前の入力");
    expect(savedValue(neighborId)).toBe(remote);
  } finally {
    lease.release();
  }
});

it("033-3: 保存後に隣が版を進めても保存済みとし、次の編集はその版で書く", async () => {
  seedNeighbor();
  await mountDetails();
  mutate.mockImplementationOnce((payload) => {
    const result = persist(payload);
    externalWrite(remote, neighborId);
    return result;
  });
  typeValue();
  await blur();
  expect(savedPhase().version).toBe(3);
  expect(savedValue()).toBe(local);
  expect(banner()).not.toBeInTheDocument();
  expect(input(neighborId)).toHaveValue(remote);
  expect(hasAnyPendingOrFailedAutoSave()).toBe(false);

  typeValue("次の入力");
  await blur();
  expect(mutate.mock.calls.map(([p]) => p.baseVersion)).toEqual([1, 3]);
  expect(savedValue()).toBe("次の入力");
  expect(savedValue(neighborId)).toBe(remote);
});

it("033-4: 読み直し中に隣だけがもう一度変わっても、DB の版で一度だけ送り直す", async () => {
  seedNeighbor();
  await mountDetails();
  const store = usePhaseStore.getState();
  const load = store.loadPhasesForEntry;
  const latestNeighbor = "隣の二度目の変更";
  vi.spyOn(store, "loadPhasesForEntry").mockImplementationOnce(async (id) => {
    await load(id);
    externalWrite(latestNeighbor, neighborId);
  });
  mutate.mockImplementationOnce(persist).mockImplementationOnce((payload) => {
    expect(usePhaseStore.getState().phasesByEntry[entry.id]?.[0]?.version).toBe(
      2,
    );
    return persist(payload);
  });
  typeValue();
  externalWrite(remote, neighborId);
  await blur();
  expect(mutate.mock.calls.map(([p]) => p.baseVersion)).toEqual([1, 3]);
  expect(banner()).not.toBeInTheDocument();
  expect(savedValue()).toBe(local);
  expect(savedValue(neighborId)).toBe(latestNeighbor);
});

it("037: 上書きの保存成功後は adapter が DB を読み直さない", async () => {
  await mountDetails();
  const getPhase = vi.spyOn(phaseApi, "getPhase");
  const listOverrides = vi.spyOn(phaseApi, "listDetailOverridesByPhase");
  typeValue();
  await blur();
  expect(savedValue()).toBe(local);
  // phaseApi 内部の呼び出しは spy を通らない。store は保存前に一覧だけ読む。
  expect({
    phase: getPhase.mock.calls.length,
    overrides: listOverrides.mock.calls.length,
  }).toEqual({
    phase: 0,
    overrides: 1,
  });
});

it("039: store に段階がなくても終了の流しが成功し、次の保存は進んだ版を使う", async () => {
  await usePhaseStore.getState().loadPhasesForEntry(entry.id);
  const phase = usePhaseStore.getState().phasesByEntry[entry.id][0];
  usePhaseStore.setState({ phasesByEntry: {} });
  render(<DetailsSection entry={entry} activePhase={phase} />);
  expect(await screen.findByTestId(fieldTestId())).toHaveValue(original);

  // store の保存前の取得だけ許し、追加の取得は失敗させる。
  const readPhase = phaseApi.getPhase;
  const getPhase = vi
    .spyOn(phaseApi, "getPhase")
    .mockImplementationOnce(readPhase)
    .mockRejectedValue(new Error("追加の読み取り失敗"));
  typeValue();
  expect(await saveOutcome()).toBeUndefined();
  expect(savedValue()).toBe(local);
  expect(getPhase).toHaveBeenCalledExactlyOnceWith(phaseId);
  expect(usePhaseStore.getState().phasesByEntry).toEqual({});

  getPhase.mockClear().mockImplementationOnce(readPhase);
  const next = "次の入力";
  typeValue(next);
  expect(await saveOutcome()).toBeUndefined();
  expect(savedValue()).toBe(next);
  expect(getPhase).toHaveBeenCalledExactlyOnceWith(phaseId);
  expect(mutate.mock.calls.map(([p]) => p.baseVersion)).toEqual([1, 2]);
});

it("037: 保存成功直後に外が土台の値へ戻しても送り直さない", async () => {
  await mountDetails();
  const store = usePhaseStore.getState();
  const upsert = store.upsertDetailOverride;
  vi.spyOn(store, "upsertDetailOverride").mockImplementationOnce(
    async (...args) => {
      await upsert(...args);
      externalWrite(original);
    },
  );
  const patch = vi.spyOn(phaseApi, "patchPhaseAggregate");
  typeValue();
  await blur();
  expect({ writes: patch.mock.calls.length, value: savedValue() }).toEqual({
    writes: 1,
    value: original,
  });
  expect(savedPhase().version).toBe(3);
  expect(await saveOutcome()).toBeUndefined();
});

it("037: 保存時の版競合を確認する読み直しが失敗しても元の競合を返す", async () => {
  const rowSave = vi.spyOn(detailValueSave, "useDetailRowSave");
  await mountDetails();
  const conflict = new PhaseVersionConflictError(phaseId);
  vi.spyOn(
    usePhaseStore.getState(),
    "upsertDetailOverride",
  ).mockRejectedValueOnce(conflict);
  const getPhase = vi
    .spyOn(phaseApi, "getPhase")
    .mockRejectedValueOnce(new Error("読み直し失敗"));
  const options = rowSave.mock.lastCall![0];
  await expect(options.write(local, 1, original)).rejects.toBe(conflict);
  expect(getPhase).toHaveBeenCalledWith(phaseId);
});

it("段階の上書き欄が blur で競合しても、保存待ちと再表示時の入力を残す", async () => {
  const view = await mountDetails();
  typeValue();
  expect(input()).toHaveValue(local);
  mutate.mockImplementationOnce((payload) => {
    externalWrite();
    return persist(payload);
  });
  await blur();
  expect(mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      operation: "phase.aggregate",
      baseVersion: 1,
      phaseId,
      detailOverrides: [{ definitionId: fieldId, value: local }],
    }),
  );
  expect(mutate).toHaveReturnedWith(versionConflict);

  expect(await saveOutcome()).toEqual(expectedSaveFailure);
  expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
  expect(input()).toHaveValue(local);
  view.unmount();
  await usePhaseStore.getState().loadPhasesForEntry(entry.id);
  render(<PhaseDetails />);
  // 欄の初回描画ではなく、退避した下書きが戻った描画を待つ。
  await waitFor(() => {
    expect(input()).toHaveValue(local);
    expect(banner()).toBeInTheDocument();
  });
  expect(savedValue()).toBe(remote);
  expect(mutate).toHaveBeenCalledTimes(1);
});

it("隣の欄だけが変わった時は新しい版で一度だけ送り直し、隣の変更を残す", async () => {
  seedNeighbor();
  await mountDetails();
  typeValue();
  externalWrite(remote, neighborId);
  mutate.mockImplementationOnce(persist).mockImplementationOnce((payload) => {
    expect(usePhaseStore.getState().detailOverrides[phaseId]).toContainEqual({
      phaseId,
      definitionId: neighborId,
      value: remote,
    });
    return persist(payload);
  });
  await blur();
  expect(mutate.mock.calls.map(([p]) => p.baseVersion)).toEqual([1, 2]);
  expect(banner()).not.toBeInTheDocument();
  expect(savedValue()).toBe(local);
  expect(savedValue(neighborId)).toBe(remote);
  expect(input(neighborId)).toHaveValue(remote);
  expect(await saveOutcome()).toBeUndefined();
});

it("自動の送り直しも競合したら、再度送らずに帯を出す", async () => {
  seedNeighbor();
  await mountDetails();
  typeValue();
  externalWrite(remote, neighborId);
  mutate.mockImplementationOnce(persist).mockImplementationOnce((payload) => {
    externalWrite("隣の二度目の変更", neighborId);
    return persist(payload);
  });
  await blur();
  expect(mutate.mock.calls.map(([p]) => p.baseVersion)).toEqual([1, 2]);
  expect(banner()).toBeInTheDocument();
  expect(input()).toHaveValue(local);
  expect(savedValue()).toBe(original);
  expect(savedValue(neighborId)).toBe("隣の二度目の変更");
  expect(await saveOutcome()).toEqual(expectedSaveFailure);
  expect(mutate).toHaveBeenCalledTimes(2);
});

it("同じ欄が null から空文字に変わった時は、表示が同じでも自動で送り直さない", async () => {
  externalWrite(null);
  await mountDetails("");
  typeValue();
  externalWrite("");
  await blur();
  expect(banner()).toBeInTheDocument();
  expect(input()).toHaveValue(local);
  expect(savedValue()).toBe("");
  expect(mutate).not.toHaveBeenCalled();
});

async function conflict() {
  typeValue();
  externalWrite();
  await blur();
  expect(banner()).toBeInTheDocument();
}

async function mountWithValues() {
  seedNeighbor();
  const insert = db.prepare(
    "INSERT INTO codex_detail_values (id, entry_id, definition_id, version) VALUES (?, ?, ?, 1)",
  );
  insert.run("value-a", entry.id, fieldId);
  insert.run("value-b", entry.id, neighborId);
  return mountDetails();
}

async function releaseAfterNotification(valueId?: string) {
  await conflict();
  const key = useExternalWriteStore.getState().conflicts[0].documentKey!;
  const held = holdConflict(key);
  if (valueId) await notify("entry.update", "codex_entry", entry.id, valueId);
  else await notify();
  expect(mutate).not.toHaveBeenCalled();
  return act(() => held.release());
}

it("上書きの保持中に同じ項目の別の欄の値が届いても取りやめない", async () => {
  await mountWithValues();
  expect(await releaseAfterNotification("value-b")).toBe(true);
  expect(banner()).toBeNull();
});

it.each([
  ["同じ欄の値", "value-a"],
  ["未登録の値", "unknown"],
  ["段階", undefined],
])("上書きの保持中に%sの通知が届くと取りやめる", async (_, valueId) => {
  await mountWithValues();
  expect(await releaseAfterNotification(valueId)).toBe(false);
  expect(banner()).toBeInTheDocument();
});

it("閉じた画面でだけ読んだ値の通知は上書きの保持を取りやめる", async () => {
  const view = await mountWithValues();
  view.unmount();
  db.exec("DELETE FROM codex_detail_values");
  await mountDetails();
  expect(await releaseAfterNotification("value-b")).toBe(false);
  expect(banner()).toBeInTheDocument();
});

it("同じ欄の競合では直下の帯を出し、打ち足しや流しでも書き直さない", async () => {
  await mountDetails();
  await conflict();
  vi.useFakeTimers();
  typeValue("打ち足し");
  await act(() => vi.advanceTimersByTimeAsync(2000));
  vi.useRealTimers();
  expect(await saveOutcome()).toEqual(expectedSaveFailure);
  expect(input()).toHaveValue("打ち足し");
  expect(savedValue()).toBe(remote);
  expect(mutate).not.toHaveBeenCalled();
});

it("保持は最新の版でその欄だけを書き、隣の欄・要約・本文を変えない", async () => {
  seedNeighbor();
  await mountDetails();
  await conflict();
  externalWrite(remote, neighborId);
  db.prepare(
    "UPDATE codex_entry_phases SET summary_override = ?, content_override = ?, version = version + 1 WHERE id = ?",
  ).run("外の要約", "外の本文", phaseId);
  await choose("keep");
  expect(mutate.mock.calls.map(([p]) => p.baseVersion)).toEqual([4]);
  expect(savedValue()).toBe(local);
  expect(savedValue(neighborId)).toBe(remote);
  expect(savedPhase()).toMatchObject({
    summary_override: "外の要約",
    content_override: "外の本文",
  });
  expect(banner()).not.toBeInTheDocument();
  expect(await saveOutcome()).toBeUndefined();
});

it("保持の書き込み直前に版が進むと帯と下書きが残る", async () => {
  seedNeighbor();
  await mountDetails();
  await conflict();
  mutate.mockImplementationOnce((payload) => {
    externalWrite("保持中の変更", neighborId);
    return persist(payload);
  });
  await choose("keep");
  expect(banner()).toBeInTheDocument();
  expect(input()).toHaveValue(local);
  expect(savedValue()).toBe(remote);
  expect(savedValue(neighborId)).toBe("保持中の変更");
  expect(mutate).toHaveBeenCalledTimes(1);
});

it("再読み込みは読めてから適用し、読めない間は下書きを残す", async () => {
  await mountDetails();
  await conflict();
  read.mockRejectedValue(new Error("読み込み失敗"));
  await choose("reload");
  expect(banner()).toBeInTheDocument();
  expect(input()).toHaveValue(local);
  read.mockImplementation(async (sql, params) => readRows(sql, params));
  await choose("reload");
  expect(input()).toHaveValue(remote);
  expect(banner()).not.toBeInTheDocument();
  expect(await saveOutcome()).toBeUndefined();
  expect(mutate).not.toHaveBeenCalled();
});

it("再読み込み中に打ち足した値を差し替えない", async () => {
  await mountDetails();
  await conflict();
  let finishRead!: () => void;
  const gate = new Promise<void>((resolve) => {
    finishRead = resolve;
  });
  read.mockImplementationOnce(async (sql, params) => {
    await gate;
    return readRows(sql, params);
  });
  const reload = actionButton("reload");
  fireEvent.click(reload);
  expect(reload).toBeDisabled();
  typeValue("読み込み中の入力");
  await act(async () => finishRead());
  expect(reload).toBeEnabled();
  expect(banner()).toBeInTheDocument();
  expect(input()).toHaveValue("読み込み中の入力");
  expect(mutate).not.toHaveBeenCalled();
});

it("外で行が消えても帯と下書きを表示し、再読み込みで欠落を受け入れる", async () => {
  await mountDetails();
  typeValue();
  db.prepare("DELETE FROM codex_phase_detail_overrides WHERE phase_id = ?").run(
    phaseId,
  );
  bumpVersion();
  await blur();
  expect(banner()).toBeInTheDocument();
  expect(input()).toHaveValue(local);
  expect(savedValue()).toBeUndefined();
  await choose("reload");
  expect(screen.queryByTestId(fieldTestId())).not.toBeInTheDocument();
  expect(
    screen.getByTestId(`detail-field-override-add-${fieldId}`),
  ).toBeInTheDocument();
  expect(await saveOutcome()).toBeUndefined();
  expect(mutate).not.toHaveBeenCalled();
});

it("二つの欄の競合は独立し、片方の保持で他方の行も帯も変わらない", async () => {
  seedNeighbor();
  await mountDetails();
  typeValue();
  typeValue("隣の下書き", neighborId);
  externalWrite();
  externalWrite("外の隣の値", neighborId);
  await act(async () => {
    fireEvent.blur(input());
    fireEvent.blur(input(neighborId));
  });
  expect(screen.getAllByTestId(bannerId)).toHaveLength(2);
  await choose("keep");
  expect(banner()).not.toBeInTheDocument();
  expect(banner(input(neighborId))).toBeInTheDocument();
  expect(input(neighborId)).toHaveValue("隣の下書き");
  expect(savedValue(neighborId)).toBe("外の隣の値");
  expect(savedValue()).toBe(local);
  expect(await saveOutcome()).toEqual(expectedSaveFailure);
  expect(mutate).toHaveBeenCalledTimes(1);
});

it.each(["段階", "項目"])(
  "%sを切り替えて戻ると下書きと帯が復元する",
  async (target) => {
    seedPhase(otherPhase, target === "段階" ? entry.id : otherEntry.id);
    await usePhaseStore.getState().loadPhasesForEntry(otherEntry.id);
    const view = await mountDetails();
    await conflict();
    const errors = vi.spyOn(toast, "error");
    view.rerender(
      <PhaseDetails
        item={target === "段階" ? entry : otherEntry}
        id={otherPhase}
      />,
    );
    expect(await screen.findByTestId(fieldTestId())).toHaveValue(original);
    expect(banner()).not.toBeInTheDocument();
    expect(errors).not.toHaveBeenCalled();
    view.rerender(<PhaseDetails />);
    // 欄の初回描画ではなく、退避した下書きが戻った描画を待つ。
    await waitFor(() => {
      expect(input()).toHaveValue(local);
      expect(banner()).toBeInTheDocument();
    });
    expect(savedValue()).toBe(remote);
    expect(savedValue(fieldId, otherPhase)).toBe(original);
    expect(mutate).not.toHaveBeenCalled();
  },
);

it("blur せずに段階を切り替えた時は、元の段階へ保存する", async () => {
  seedPhase(otherPhase);
  const view = await mountDetails();
  typeValue();
  await act(async () => view.rerender(<PhaseDetails id={otherPhase} />));
  expect(input()).toHaveValue(original);
  expect(savedValue()).toBe(local);
  expect(savedValue(fieldId, otherPhase)).toBe(original);
  expect(mutate).toHaveBeenCalledTimes(1);
});

it("選択の上書きも競合し、保持と再読み込みを選べる", async () => {
  db.prepare(
    "UPDATE codex_detail_definitions SET field_type = 'dropdown', field_config = ? WHERE id = ?",
  ).run(JSON.stringify({ options: [original, local, remote] }), fieldId);
  await usePhaseStore.getState().loadPhasesForEntry(entry.id);
  render(<PhaseDetails />);
  const select = await screen.findByTestId<HTMLSelectElement>(
    `detail-field-override-select-${fieldId}`,
  );
  expect(select).toHaveValue(original);
  const selectLocal = () =>
    act(async () => {
      fireEvent.change(select, { target: { value: local } });
    });
  externalWrite();
  await selectLocal();
  expect(select).toHaveValue(local);
  expect(banner(select)).toBeInTheDocument();
  await choose("reload", select);
  expect(select).toHaveValue(remote);
  expect(banner(select)).not.toBeInTheDocument();
  externalWrite(original);
  await selectLocal();
  expect(banner(select)).toBeInTheDocument();
  await choose("keep", select);
  expect(savedValue()).toBe(local);
  expect(banner(select)).not.toBeInTheDocument();
  expect(await saveOutcome()).toBeUndefined();
});

async function mountDetailsTab() {
  const scene = {
    id: sceneId,
    projectId: entry.projectId,
    parentId: null,
    nodeType: "scene",
    sortOrder: "a0",
  } as TreeNodeData;
  usePhaseStore.getState().recomputeSceneOrder([scene]);
  useTreeStore.setState({ activeSceneId: sceneId });
  await usePhaseStore.getState().loadPhasesForEntry(entry.id);
  render(
    <DetailsTab
      entry={entry}
      summaryOwner={{ projectId: entry.projectId, workspace: null }}
      draftContextModeRef={{ current: entry.contextMode }}
      summary={entry.summary ?? ""}
      onSummaryChange={vi.fn()}
      onContentChange={vi.fn()}
    />,
  );
  await screen.findByTestId(fieldTestId());
}

it.each(["通常", "比較中"])(
  "DetailsTab で外から段階が消えると上書きの未保存入力を退避して知らせる（%s）",
  async (timing) => {
    const { default: i18next } = await import("i18next");
    await mountDetailsTab();
    const errors = vi.spyOn(toast, "error");
    typeValue();
    db.exec(
      "DELETE FROM codex_phase_detail_overrides; DELETE FROM codex_entry_phases",
    );
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const readPhase = vi.spyOn(phaseApi, "getPhase");
    if (timing === "比較中") {
      readPhase.mockReturnValueOnce(gate.then(() => undefined));
    }
    await notify("phase.delete");
    expect(readPhase).toHaveBeenCalledWith(phaseId);
    expect(screen.queryByTestId(fieldTestId())).toBeNull();
    expect(screen.queryByTestId(bannerId)).toBeNull();
    const draft = latestDetachedDraft(
      `codex:${entry.id}:override:${phaseId}:${fieldId}`,
    );
    expect(draft?.status()).toBe("unsaved");
    expect(draft?.read().value).toMatchObject({ value: local });
    expect(errors).toHaveBeenCalledExactlyOnceWith(
      i18next.t("codex.detail.editConflict"),
    );
    await act(async () => finish());
    expect(errors).toHaveBeenCalledTimes(1);
    expect(mutate).not.toHaveBeenCalled();
  },
);

it("欄の競合を項目・場面の守りに数えず、保持は段階の帯と要約の下書きを残す", async () => {
  await mountDetailsTab();
  await conflict();
  expect(hasExternalEditConflictForId(entry.id)).toBe(false);
  expect(hasExternalEditConflictForKind("tree", { includeLegacy: true })).toBe(
    false,
  );
  const summary = screen.getByDisplayValue(phaseSummary);
  fireEvent.change(summary, { target: { value: "要約の下書き" } });
  act(() =>
    useExternalWriteStore.getState().pushConflict({
      documentKey: { kind: "codex", id: entry.id, phaseId },
      sceneId: entry.id,
      domain: "codex",
      opType: "phase.update",
      entityId: phaseId,
    }),
  );
  expect(screen.getAllByTestId(bannerId)).toHaveLength(2);
  await choose("keep");
  expect(banner()).not.toBeInTheDocument();
  expect(screen.getAllByTestId(bannerId)).toHaveLength(1);
  expect(summary).toHaveValue("要約の下書き");
  expect(savedValue()).toBe(local);
  expect(savedPhase().summary_override).toBe(phaseSummary);
  expect(mutate).toHaveBeenCalledTimes(1);
});

it("競合でない失敗は通知して下書きを残し、次の流しで再試行する", async () => {
  await mountDetails();
  const notify = vi.spyOn(toast, "error");
  mutate.mockReturnValueOnce({ ok: false, error: "一時的な書き込み失敗" });
  typeValue();
  await blur();
  expect(notify).toHaveBeenCalledWith(
    expect.stringContaining("一時的な書き込み失敗"),
  );
  expect(input()).toHaveValue(local);
  expect(banner()).not.toBeInTheDocument();
  expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
  expect(savedValue()).toBe(original);
  expect(await saveOutcome()).toBeUndefined();
  expect(savedValue()).toBe(local);
  expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
  expect(mutate).toHaveBeenCalledTimes(2);
});

async function keepErrors() {
  const notify = vi.spyOn(toast, "error");
  try {
    await choose("keep");
    return [...notify.mock.calls];
  } finally {
    notify.mockRestore();
  }
}

async function expectKeepInterrupted(
  expected: string | null | undefined,
  writes = 0,
) {
  const { default: i18next } = await import("i18next");
  const { externalDocumentStateKey } =
    await import("@/features/concurrency/externalWriteStore");
  const key = useExternalWriteStore.getState().conflicts[0].documentKey!;
  const before = mutate.mock.calls.length;
  const errors = await keepErrors();
  expect(mutate).toHaveBeenCalledTimes(before + writes);
  expect(savedValue()).toBe(expected);
  expect(banner()).toBeInTheDocument();
  expect(input()).toHaveValue(local);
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
  expect(savedValue()).toBe(local);
  expect(banner()).not.toBeInTheDocument();
}

it("帯の後に段階の欄が空文字から null に変わると保持を止め、押し直すと保存する", async () => {
  await mountDetails();
  typeValue();
  externalWrite("");
  await blur();
  expect(banner()).toBeInTheDocument();
  externalWrite(null);
  await expectKeepInterrupted(null);
  await expectKeepSaved();
});

it("自動保存の競合時に段階を読めなければ土台と同じ値でも保持を止める", async () => {
  await mountDetails();
  typeValue();
  externalWrite(original);
  const readPhase = phaseApi.getPhase;
  vi.spyOn(phaseApi, "getPhase")
    .mockImplementationOnce(readPhase)
    .mockRejectedValueOnce(new Error("読み取り失敗"));
  await blur();
  expect(banner()).toBeInTheDocument();
  await expectKeepInterrupted(original);
  await expectKeepSaved();
});

it.each(["変更なし", "変更あり"])(
  "段階の欄を開き直して保持すると退避した値と比べる（%s）",
  async (change) => {
    const view = await mountDetails();
    await conflict();
    view.unmount();
    await usePhaseStore.getState().loadPhasesForEntry(entry.id);
    render(<PhaseDetails />);
    await waitFor(() => expect(banner()).toBeInTheDocument());
    expect(input()).toHaveValue(local);
    if (change === "変更あり") {
      externalWrite("開き直した後の値");
      await expectKeepInterrupted("開き直した後の値");
    }
    await expectKeepSaved();
  },
);

it("保持の書き込み中に段階の欄が変わると通知し、押し直すと保存する", async () => {
  await mountDetails();
  await conflict();
  mutate.mockImplementationOnce((payload) => {
    externalWrite("保持中の値");
    return persist(payload);
  });
  await expectKeepInterrupted("保持中の値", 1);
  await expectKeepSaved();
});

it("保持の競合後に段階を読み直せなければ次の保持で欄の変化を確かめる", async () => {
  await mountDetails();
  await conflict();
  mutate.mockImplementationOnce((payload) => {
    externalWrite("保持中の値");
    const readPhase = phaseApi.getPhase;
    vi.spyOn(phaseApi, "getPhase")
      .mockImplementationOnce(readPhase)
      .mockRejectedValueOnce(new Error("読み直し失敗"));
    return persist(payload);
  });
  await expectKeepInterrupted("保持中の値", 1);
  await expectKeepInterrupted("保持中の値");
  await expectKeepSaved();
});

it("保持で段階を読めなければ保存失敗だけを通知し、押し直すと保存する", async () => {
  const { default: i18next } = await import("i18next");
  await mountDetails();
  await conflict();
  const reason = "保持の読み取り失敗";
  vi.spyOn(phaseApi, "getPhase").mockRejectedValueOnce(new Error(reason));
  expect(await keepErrors()).toEqual([
    [i18next.t("autoSave.failed", { reason })],
  ]);
  expect(mutate).not.toHaveBeenCalled();
  expect(savedValue()).toBe(remote);
  expect(banner()).toBeInTheDocument();
  await expectKeepSaved();
});

it("保持中に続けて段階の欄が変わると毎回通知し、変わらなくなると保存する", async () => {
  await mountDetails();
  await conflict();
  for (const value of ["途中の値", "最後の値"]) {
    mutate.mockImplementationOnce((payload) => {
      externalWrite(value);
      return persist(payload);
    });
    await expectKeepInterrupted(value, 1);
  }
  await expectKeepSaved();
});

it("段階の保持の書き込みが競合以外で失敗しても押し直すと保存する", async () => {
  const { default: i18next } = await import("i18next");
  await mountDetails();
  await conflict();
  mutate.mockReturnValueOnce({ ok: false, error: "書き込み失敗" });
  const errors = await keepErrors();
  expect(errors.map(([message]) => message)).not.toContain(
    i18next.t("externalWrite.conflictBody"),
  );
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(savedValue()).toBe(remote);
  expect(banner()).toBeInTheDocument();
  await expectKeepSaved();
});

it("帯の後に段階の要約だけが変わると保持は新しい版で保存する", async () => {
  await mountDetails();
  await conflict();
  db.prepare(
    "UPDATE codex_entry_phases SET summary_override = ?, version = version + 1 WHERE id = ?",
  ).run("外の要約", phaseId);
  await expectKeepSaved();
  expect(mutate.mock.lastCall?.[0].baseVersion).toBe(3);
  expect(savedPhase().summary_override).toBe("外の要約");
});

it("保持の読みで明示の空の段階の行が消えると、値が同じでも書かずに止め、押し直すと保存する", async () => {
  await mountDetails();
  typeValue();
  externalWrite(null);
  await blur();
  expect(banner()).toBeInTheDocument();
  db.prepare(
    "DELETE FROM codex_phase_detail_overrides WHERE phase_id = ? AND definition_id = ?",
  ).run(phaseId, fieldId);
  bumpVersion();
  await expectKeepInterrupted(undefined);
  await expectKeepSaved();
});

it("保持の読みで行が消えてから明示の空の行が戻ると、値が同じでも書かずに止め、押し直すと保存する", async () => {
  db.prepare(
    "UPDATE codex_phase_detail_overrides SET value = NULL WHERE phase_id = ? AND definition_id = ?",
  ).run(phaseId, fieldId);
  await mountDetails("");
  typeValue();
  db.prepare(
    "DELETE FROM codex_phase_detail_overrides WHERE phase_id = ? AND definition_id = ?",
  ).run(phaseId, fieldId);
  bumpVersion();
  await blur();
  expect(banner()).toBeInTheDocument();
  db.prepare("INSERT INTO codex_phase_detail_overrides VALUES (?, ?, ?)").run(
    phaseId,
    fieldId,
    null,
  );
  bumpVersion();
  await expectKeepInterrupted(null);
  await expectKeepSaved();
});

it("保持の書き込み中の打ち足しが競合以外で失敗しても、押し直しは変更なしとして止めず保存する", async () => {
  const { default: i18next } = await import("i18next");
  await mountDetails();
  await conflict();
  mutate.mockImplementationOnce((payload) => {
    typeValue("打ち足し");
    return persist(payload);
  });
  mutate.mockReturnValueOnce({ ok: false, error: "書き込み失敗" });
  const errors = await keepErrors();
  // 押し直しは、最初の押下の処理（ボタンの処理中の解除）が終わってから行う。
  await waitFor(() => expect(actionButton("keep")).toBeEnabled());
  expect(errors.map(([message]) => message)).not.toContain(
    i18next.t("externalWrite.conflictBody"),
  );
  expect(mutate).toHaveBeenCalledTimes(2);
  expect(savedValue()).toBe(local);
  expect(banner()).toBeInTheDocument();
  const before = mutate.mock.calls.length;
  expect(await keepErrors()).toEqual([]);
  expect(mutate).toHaveBeenCalledTimes(before + 1);
  expect(savedValue()).toBe("打ち足し");
  expect(banner()).not.toBeInTheDocument();
});

it("保持の競合後の読み直し中に段階の欄が外れると、競合の通知を出さずに止める", async () => {
  const { default: i18next } = await import("i18next");
  const view = await mountDetails();
  await conflict();
  mutate.mockImplementationOnce((payload) => {
    externalWrite("保持中の値");
    const readPhase = phaseApi.getPhase;
    vi.spyOn(phaseApi, "getPhase")
      .mockImplementationOnce(readPhase)
      .mockImplementationOnce(async (id) => {
        view.unmount();
        return readPhase(id);
      });
    return persist(payload);
  });
  const errors = await keepErrors();
  expect(errors.map(([message]) => message)).not.toContain(
    i18next.t("externalWrite.conflictBody"),
  );
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(savedValue()).toBe("保持中の値");
});
