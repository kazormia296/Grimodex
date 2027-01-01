import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { codexPhaseDetailOverrides } from "@/db/schema";
import {
  setHistoryDropHandler,
  useGlobalHistoryStore,
} from "@/store/globalHistoryStore";
import * as phaseApi from "./phaseApi";
import { clearPhaseUnverified, isPhaseUnverified } from "./phaseExclusion";
import { PhaseVersionConflictError } from "./phaseOcc";
import { usePhaseStore } from "./phaseStore";

const { invoke, read } = vi.hoisted(() => ({ invoke: vi.fn(), read: vi.fn() }));
vi.mock("@/lib/tauri", () => ({ invoke }));
vi.mock("@/db/client", () => ({
  db: {
    select: (fields?: Record<string, unknown>) => ({
      from: (table: unknown) => ({
        where: () => {
          if (table === codexPhaseDetailOverrides) return [];
          if (!fields) return Object.assign(read(), { orderBy: read });
          if (fields.contextMode) return [{ contextMode: "always" }];
          if (fields.snapshotJson) return [];
          return { limit: () => [{ projectId: getCurrentProjectId() }] };
        },
      }),
    }),
  },
}));

const initial: phaseApi.CodexEntryPhase = {
  id: "phase",
  entryId: "entry",
  anchorNodeId: null,
  label: "段階",
  summaryOverride: null,
  contentOverride: null,
  contextModeOverride: null,
  version: 0,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};
const history = useGlobalHistoryStore.getState;
const store = usePhaseStore.getState;
type Patch = Parameters<typeof phaseApi.updatePhase>[1];
const update = (patch: Patch) => store().updatePhase(initial.id, patch);
let row: phaseApi.CodexEntryPhase;

beforeEach(() => {
  history().clear();
  store().resetForProject();
  row = { ...initial };
  usePhaseStore.setState({ phasesByEntry: { entry: [{ ...row }] } });
  read.mockReset().mockImplementation(() => [{ ...row }]);
  invoke.mockReset().mockImplementation(async (command, { payload }) => {
    if (command === "editor_sticky_list") return [];
    expect(command).toBe("codex_mutate");
    if (payload.operation !== "phase.delete") {
      row.version = payload.version ?? payload.baseVersion + 1;
      row.label = payload.label ?? row.label;
      if (payload.summaryOverride !== undefined) {
        row.summaryOverride =
          payload.origin === "human" && payload.summaryOverride
            ? summaryDocFromPlain(payload.summaryOverride)
            : payload.summaryOverride;
      }
    }
    return {
      entityId: payload.phaseId,
      version: row.version,
      changeEventUid: payload.eventUid,
      maintenanceTransactionId: payload.eventUid,
    };
  });
});

afterEach(() => {
  setHistoryDropHandler(null);
  clearPhaseUnverified(initial.id);
  vi.restoreAllMocks();
});

/** 次の書込みの前の読みだけを通し、書込み後の読み直しを 2 回失敗させる。 */
function failReadback() {
  const fail = vi.fn(() => {
    throw new Error("読込失敗");
  });
  read
    .mockImplementationOnce(() => [{ ...row }])
    .mockImplementationOnce(fail)
    .mockImplementationOnce(fail);
  return fail;
}

const creates = () =>
  invoke.mock.calls
    .map(([, args]) => args?.payload)
    .filter((payload) => payload?.operation === "phase.create");

async function writeWithoutReadback(
  patch: Patch = { summaryOverride: "入力" },
) {
  const fail = failReadback();
  const local = await update(patch);
  expect(fail).toHaveBeenCalledTimes(2);
  expect(local).toMatchObject({ ...patch, version: row.version });
  expect(isPhaseUnverified(initial.id)).toBe(true);
}

async function expectRefusedUndo() {
  const updatePhase = vi.spyOn(phaseApi, "updatePhase");
  const createPhase = vi.spyOn(phaseApi, "createPhase");
  invoke.mockClear();
  await expect(history().past.at(-1)!.undo()).rejects.toBeInstanceOf(
    PhaseVersionConflictError,
  );
  expect(updatePhase).not.toHaveBeenCalled();
  expect(createPhase).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
}

it.each([
  ["平文", "入力"],
  ["文書の形の文字列", summaryDocFromPlain("入力")],
])(
  "更新前の概要が未確認なら Undo で送らない（%s）",
  async (_, summaryOverride) => {
    await writeWithoutReadback({ summaryOverride });
    await update({ summaryOverride: "次の入力" });
    await expectRefusedUndo();
  },
);

it("ラベルだけの更新でも読み直せなければ、未確認の概要を含む Undo は全体を断る", async () => {
  await writeWithoutReadback();
  await writeWithoutReadback({ label: "変更" });
  await update({ label: "再変更", summaryOverride: "次の入力" });
  await expectRefusedUndo();
});

it("概要が未確認でもラベルだけの Undo はラベルだけを送る", async () => {
  await writeWithoutReadback();
  await update({ label: "変更" });
  const updatePhase = vi.spyOn(phaseApi, "updatePhase");
  await history().undo();
  expect(updatePhase.mock.calls[0][1]).toEqual({ label: initial.label });
  expect(row.label).toBe(initial.label);
  expect(history().future).toHaveLength(1);
});

it("読み直しで確認した後の Undo は保存済みの概要を送る", async () => {
  await writeWithoutReadback();
  await store().loadPhasesForEntry(initial.entryId);
  await update({ summaryOverride: "次の入力" });
  await history().undo();
  expect(invoke.mock.calls.at(-1)![1].payload).toMatchObject({
    origin: "undo",
    summaryOverride: summaryDocFromPlain("入力"),
  });
  expect(history().future).toHaveLength(1);
});

it("削除時の概要が未確認なら Undo で段階を作り直さない", async () => {
  await writeWithoutReadback();
  await store().deletePhase(initial.id);
  expect(store().phasesByEntry.entry).toEqual([]);
  await expectRefusedUndo();
});

it.each([
  ["外した", null],
  ["空にした", ""],
])(
  "概要を%s後に読み直せなくても、削除の Undo は段階を戻す",
  async (_, summaryOverride) => {
    await update({ summaryOverride: "最初" });
    await writeWithoutReadback({ summaryOverride });
    await store().deletePhase(initial.id);
    await history().undo();
    expect(creates()).toEqual([
      expect.objectContaining({ origin: "undo", summaryOverride }),
    ]);
    expect(store().phasesByEntry.entry).toHaveLength(1);
  },
);

it("未確認の概要を外した更新の Undo は、外す前の概要を送らずに断る", async () => {
  await writeWithoutReadback();
  await update({ summaryOverride: null });
  await expectRefusedUndo();
});

it.each(["undo", "redo"] as const)(
  "%s の後に読み直せなくても、削除の Undo は送った保存済みの概要を戻す",
  async (direction) => {
    await update({ summaryOverride: "最初" });
    await update({ summaryOverride: "次" });
    if (direction === "redo") await history().undo();
    failReadback();
    await history()[direction]();
    expect(isPhaseUnverified(initial.id)).toBe(true);
    await store().deletePhase(initial.id);
    await history().undo();
    expect(creates()).toEqual([
      expect.objectContaining({
        origin: "undo",
        summaryOverride: summaryDocFromPlain(
          direction === "undo" ? "最初" : "次",
        ),
      }),
    ]);
  },
);

it("未確認の概要は、ラベルの Undo の後に読み直せなくても未確認のまま", async () => {
  await writeWithoutReadback();
  await writeWithoutReadback({ label: "変更" });
  failReadback();
  await history().undo();
  await store().deletePhase(initial.id);
  await expectRefusedUndo();
});

it("未確認の概要を戻す段だけが外れ、次の Undo で前の操作へ進む", async () => {
  const dropped = vi.fn();
  setHistoryDropHandler(dropped);
  await writeWithoutReadback();
  const previous = {
    kind: "editor",
    label: "前の操作",
    undo: vi.fn(),
    redo: vi.fn(),
  } as const;
  history().push(previous);
  await update({ summaryOverride: "次の入力" });
  const refused = history().past.at(-1);
  invoke.mockClear();
  await history().undo();
  expect(invoke).not.toHaveBeenCalled();
  expect(dropped).toHaveBeenCalledExactlyOnceWith(refused);
  expect(history().past.at(-1)).toBe(previous);
  expect(history().future).toEqual([]);
  await history().undo();
  expect(previous.undo).toHaveBeenCalledTimes(1);
  expect(history().future).toEqual([previous]);
});
