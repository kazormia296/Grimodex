import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { createAutoSave } from "@/hooks/useAutoSave";
import {
  setHistoryDropHandler,
  useGlobalHistoryStore,
} from "@/store/globalHistoryStore";
import type { CodexEntryPhase } from "./phaseApi";
import { usePhaseStore } from "./phaseStore";

const history = useGlobalHistoryStore.getState;
const store = usePhaseStore.getState;
const dropped = vi.fn();
const conflict = "phase version conflict";
const restore = "NARRATIVE_CHANGE_FEED_REPLAY_SUPERSEDED_BY_RESTORE";
const lineage =
  "typed inverse Change Feed lineage does not match the forward phase operation";
const raw =
  '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"前","marks":[{"type":"authorship","attrs":{"source":"human"}}]}]}]}';

let row: CodexEntryPhase | undefined;
let phase: CodexEntryPhase;
let transaction: number;

type Mutation =
  | ({ operation: "phase.create"; phaseId: string } & Omit<
      CodexEntryPhase,
      "id" | "updatedAt"
    >)
  | { operation: "phase.update"; baseVersion: number; summaryOverride: string }
  | { operation: "phase.delete"; expectedVersion: number };

const mutate = vi.fn(async (payload: Mutation) => {
  if (payload.operation === "phase.create") {
    // db_execute の返り値は Drizzle の列順に並べる。
    row = {
      id: payload.phaseId,
      entryId: payload.entryId,
      anchorNodeId: payload.anchorNodeId,
      label: payload.label,
      summaryOverride: payload.summaryOverride,
      contentOverride: payload.contentOverride,
      contextModeOverride: payload.contextModeOverride,
      createdAt: payload.createdAt,
      updatedAt: payload.createdAt,
      version: payload.version,
    };
  } else if (payload.operation === "phase.update") {
    if (!row || row.version !== payload.baseVersion) throw new Error(conflict);
    row = {
      ...row,
      summaryOverride: payload.summaryOverride,
      version: row.version + 1,
    };
  } else {
    if (!row || row.version !== payload.expectedVersion)
      throw new Error(conflict);
    row = undefined;
  }
  return {
    version: row?.version,
    maintenanceTransactionId: `tx-${++transaction}`,
  };
});

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: async (command: string, args: { sql: string; payload: Mutation }) => {
    if (command === "codex_mutate") return mutate(args.payload);
    if (command === "editor_sticky_list") return [];
    if (command === "db_execute") {
      if (args.sql.includes('from "codex_entry_phases"')) {
        return { rows: row ? [row] : [] };
      }
      if (args.sql.includes('from "codex_entries"')) {
        return {
          rows: args.sql.includes('"project_id"')
            ? [{ projectId: getCurrentProjectId() }]
            : [{ contextMode: "always" }],
        };
      }
      return { rows: [] };
    }
    throw new Error(command);
  },
}));

beforeEach(async () => {
  dropped.mockClear();
  setHistoryDropHandler(dropped);
  row = undefined;
  transaction = 0;
  mutate.mockReset();
  history().push({
    kind: "phase",
    label: "前の段",
    undo: vi.fn(),
    redo: vi.fn(),
  });
  phase = await store().createPhase({
    entryId: "entry-1",
    label: "段階",
    summaryOverride: raw,
  });
  mutate.mockClear();
});

afterEach(() => {
  setHistoryDropHandler(null);
  history().clear();
  store().resetForProject();
  vi.useRealTimers();
});

type Direction = "undo" | "redo";

async function expectDrop(direction: Direction) {
  const { past, future } = history();
  const target = direction === "undo" ? past.at(-1) : future[0];
  const previous = direction === "undo" ? past.slice(0, -1) : past;
  expect(target?.entityId).toBe(phase.id);
  expect(previous.length).toBeGreaterThan(0);
  await history()[direction]();
  expect(dropped).toHaveBeenCalledExactlyOnceWith(target);
  expect(history().past).toEqual(previous);
  expect(history().future).toEqual([]);
}

async function expectClear(direction: Direction, message: string) {
  const failure = new Error(message);
  mutate.mockRejectedValueOnce(failure);
  await expect(history()[direction]()).rejects.toBe(failure);
  expect(history().past).toEqual([]);
  expect(history().future).toEqual([]);
  expect(dropped).not.toHaveBeenCalled();
}

describe.each(["undo", "redo"] as const)("段階の再生（%s）", (direction) => {
  it.each([conflict, lineage, restore])("更新の拒否：%s", async (message) => {
    await store().updatePhase(phase.id, { summaryOverride: "後" });
    if (direction === "redo") await history().undo();
    mutate.mockClear();
    if (message === conflict) {
      mutate.mockRejectedValueOnce(new Error(message));
      await expectDrop(direction);
    } else {
      await expectClear(direction, message);
    }
    expect(mutate.mock.calls.flat()).toMatchObject([
      { operation: "phase.update", origin: direction, phaseId: phase.id },
    ]);
  });

  it.each([restore, lineage])("作り直しの拒否：%s", async (message) => {
    if (direction === "undo") await store().deletePhase(phase.id);
    else await history().undo();
    // 同じ ID の行が既にあっても、再生の拒否を版の競合に置き換えない。
    row = { ...phase, version: 8 };
    mutate.mockClear();
    await expectClear(direction, message);
    expect(mutate.mock.calls.flat()).toMatchObject([
      { operation: "phase.create", origin: direction, phaseId: phase.id },
    ]);
  });

  async function prepareDelete() {
    if (direction === "redo") {
      await store().deletePhase(phase.id);
      await history().undo();
    }
    mutate.mockClear();
  }

  it.each([restore, conflict])("別の版の行の削除：%s", async (message) => {
    await prepareDelete();
    const expectedVersion = direction === "undo" ? 0 : 1;
    expect(row?.version).toBe(expectedVersion);
    row = { ...phase, version: expectedVersion + 1 };
    if (message === conflict) await expectDrop(direction);
    else await expectClear(direction, message);
    expect(mutate.mock.calls.flat()).toMatchObject([
      { operation: "phase.delete", origin: direction, expectedVersion },
    ]);
  });

  it("削除する行がなければ書き込まず、その段だけを外して知らせる", async () => {
    await prepareDelete();
    row = undefined;
    await expectDrop(direction);
    expect(mutate).not.toHaveBeenCalled();
  });
});

it("編集を取り消した後も、削除と復元を繰り返すたびに版が進む", async () => {
  history().clear();
  await store().updatePhase(phase.id, { summaryOverride: "後" });
  await history().undo();
  expect(row).toMatchObject({ version: 2, summaryOverride: raw });
  mutate.mockClear();
  await store().deletePhase(phase.id);
  expect(history().past).toHaveLength(1);
  const [deletion] = history().past;
  await history().undo();
  expect(history().future).toEqual([deletion]);
  await history().redo();
  expect(history().past).toEqual([deletion]);
  await history().undo();
  expect(history().future).toEqual([deletion]);
  expect(mutate.mock.calls.flat()).toMatchObject([
    { operation: "phase.delete", expectedVersion: 2 },
    { operation: "phase.create", origin: "undo", version: 3 },
    { operation: "phase.delete", origin: "redo", expectedVersion: 3 },
    { operation: "phase.create", origin: "undo", version: 4 },
  ]);
  expect(store().phasesByEntry[phase.entryId]).toEqual([
    { ...phase, version: 4 },
  ]);
  expect(dropped).not.toHaveBeenCalled();
});

it("続けて入力した概要は自動保存の一段になり、取り消すと入力前の生値を送る", async () => {
  history().clear();
  vi.useFakeTimers();
  let draft = "";
  const save = createAutoSave(async () => {
    await store().updatePhase(phase.id, { summaryOverride: draft });
  }, 1000);
  for (const input of ["あ", "い", "う"]) {
    draft += input;
    save.schedule();
    await vi.advanceTimersByTimeAsync(400);
  }
  expect(mutate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(600);
  expect(history().past).toHaveLength(1);
  await history().undo();
  expect(mutate.mock.calls.flat()).toMatchObject([
    { operation: "phase.update", summaryOverride: "あいう" },
    { operation: "phase.update", origin: "undo", summaryOverride: raw },
  ]);
  expect(history().past).toEqual([]);
  expect(history().future).toHaveLength(1);
});
