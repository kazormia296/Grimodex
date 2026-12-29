/**
 * 段階の取り消し・やり直し：後から別の変更があった段は外して前の操作へ進み、外の値を
 * 上書きしない。phaseApi は版を照合する模擬の DB（native と同じく、独自項目は全行の入替）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePhaseStore } from "./phaseStore";
import {
  setHistoryDropHandler,
  useGlobalHistoryStore,
} from "@/store/globalHistoryStore";
import { buildSceneTimeIndex } from "./context/sceneTimeIndex";
import type { CodexEntryPhase } from "./phaseApi";

type Rows = Record<string, string | null>;

const db = vi.hoisted(() => ({
  phase: null as unknown as Record<string, unknown> & { version: number },
  rows: {} as Record<string, string | null>,
  deleted: false,
  /** 版を読んだ直後に 1 回だけ走る、別の書き手の書込み。 */
  afterRead: null as null | (() => void),
  /** 付箋の控えの途中で 1 回だけ走る処理（欄を離れて始まった保存の完了）。 */
  duringCapture: null as null | (() => Promise<void>),
}));

vi.mock("@/features/editor/stickies/ownerStickyMemory", () => ({
  createOwnerStickyMemory: () => ({
    capture: async () => {
      const run = db.duringCapture;
      db.duringCapture = null;
      await run?.();
    },
    restore: async () => {},
  }),
}));

vi.mock("./phaseApi", async () => {
  const { PhaseVersionConflictError } = await import("./phaseOcc");
  const { attachNativeMutationMetadata } =
    await import("@/lib/nativeMutationMetadata");
  const check = (base: number | undefined) => {
    if (base !== db.phase.version) {
      throw new PhaseVersionConflictError("phase-1");
    }
  };
  const overrides = () =>
    Object.entries(db.rows).map(([definitionId, value]) => ({
      phaseId: "phase-1",
      definitionId,
      value,
    }));
  return {
    getPhase: vi.fn(async () => {
      const read = { ...db.phase };
      db.afterRead?.();
      db.afterRead = null;
      return read;
    }),
    listDetailOverridesByPhaseIds: vi.fn(async () => overrides()),
    createPhase: vi.fn(async () =>
      attachNativeMutationMetadata(
        { ...db.phase },
        {
          maintenanceTransactionId: "phase-create",
        },
      ),
    ),
    deletePhase: vi.fn(
      async (_id: string, opts: { expectedVersion?: number }) => {
        check(opts.expectedVersion);
        db.deleted = true;
        return true;
      },
    ),
    deletePhaseWithReceipt: vi.fn(
      async (_id: string, opts: { expectedVersion?: number }) => {
        check(opts.expectedVersion);
        db.deleted = true;
        return { deleted: true, maintenanceTransactionId: "phase-delete" };
      },
    ),
    updatePhase: vi.fn(
      async (
        _id: string,
        patch: Record<string, unknown>,
        opts: { baseVersion?: number },
      ) => {
        check(opts.baseVersion);
        db.phase = { ...db.phase, ...patch, version: db.phase.version + 1 };
        return attachNativeMutationMetadata(
          { ...db.phase },
          {
            maintenanceTransactionId: "phase-update",
          },
        );
      },
    ),
    patchPhaseAggregate: vi.fn(
      async (input: {
        baseVersion: number;
        detailOverrides: { definitionId: string; value: string | null }[];
      }) => {
        check(input.baseVersion);
        db.rows = Object.fromEntries(
          input.detailOverrides.map((o) => [o.definitionId, o.value]),
        );
        db.phase = { ...db.phase, version: db.phase.version + 1 };
        return attachNativeMutationMetadata(
          { phase: { ...db.phase }, overrides: overrides() },
          { maintenanceTransactionId: "phase-fields" },
        );
      },
    ),
  };
});

const history = () => useGlobalHistoryStore.getState();
const store = () => usePhaseStore.getState();
const dropped: string[] = [];

/** 画面を通らない書込み（AI、MCP、別の窓）。reloaded は画面が読み直した後。 */
function outsideWrite(change: (rows: Rows) => void, reloaded = false) {
  change(db.rows);
  db.phase = { ...db.phase, version: db.phase.version + 1 };
  if (!reloaded) return;
  usePhaseStore.setState({
    phasesByEntry: {
      "entry-1": [{ ...db.phase } as unknown as CodexEntryPhase],
    },
    detailOverrides: {
      "phase-1": Object.entries(db.rows).map(([definitionId, value]) => ({
        phaseId: "phase-1",
        definitionId,
        value,
      })),
    },
  });
}

const set = (definitionId: string, value: string | null) =>
  store().upsertDetailOverride("phase-1", definitionId, value);

beforeEach(() => {
  history().clear();
  dropped.length = 0;
  setHistoryDropHandler((cmd) => dropped.push(cmd.label));
  db.afterRead = null;
  db.duringCapture = null;
  db.deleted = false;
  db.rows = { a: "A0" };
  db.phase = {
    id: "phase-1",
    entryId: "entry-1",
    anchorNodeId: "scene-1",
    label: "L0",
    summaryOverride: null,
    contentOverride: null,
    contextModeOverride: null,
    version: 0,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  store().resetForProject();
  usePhaseStore.setState({
    projectEpoch: 0,
    phasesByEntry: {
      "entry-1": [{ ...db.phase } as unknown as CodexEntryPhase],
    },
    detailOverrides: {
      "phase-1": [{ phaseId: "phase-1", definitionId: "a", value: "A0" }],
    },
    globalSceneOrder: new Map(),
    sceneTimeIndex: buildSceneTimeIndex([]),
    resolvedStates: {},
    resolutionMode: "reading",
    cachedNodes: [],
  });
});

describe("段階の履歴：後から別の変更があった段", () => {
  it.each([false, true])(
    "Ctrl+Z を続けると、外の値を残して前の操作へ進む（読み直し後=%s）",
    async (reloaded) => {
      await set("b", "B1");
      await set("a", "A1");
      await store().updatePhase("phase-1", { label: "L1" });
      outsideWrite((rows) => (rows.a = "外"), reloaded);

      await history().undo(); // 段階の更新：版が違うので外す
      await history().undo(); // 項目 a：値が違うので外す
      await history().undo(); // 項目 b：外の変更が無いので戻る

      expect(db.rows).toEqual({ a: "外" });
      expect(db.phase.label).toBe("L1");
      expect(history().past).toEqual([]);
      expect(history().future).toHaveLength(1);
      expect(dropped).toHaveLength(2);
    },
  );

  it("Redo も、外の値を残して次の操作へ進む", async () => {
    await set("a", "A1");
    await set("b", "B1");
    await history().undo();
    await history().undo();
    outsideWrite((rows) => (rows.a = "外"));

    await history().redo(); // 項目 a：外す
    await history().redo(); // 項目 b：やり直せる

    expect(db.rows).toEqual({ a: "外", b: "B1" });
    expect(history().future).toEqual([]);
    expect(history().past).toHaveLength(1);
    expect(dropped).toHaveLength(1);
  });

  it("項目の削除の段も、外で作り直された値を上書きしない", async () => {
    await store().deleteDetailOverride("phase-1", "a");
    outsideWrite((rows) => (rows.a = "外"));

    await history().undo();

    expect(db.rows).toEqual({ a: "外" });
    expect(history().past).toEqual([]);
    expect(history().future).toEqual([]);
  });

  it("上書きなし（継承）と、値が null の行を取り違えない", async () => {
    await set("b", null);
    outsideWrite((rows) => delete rows.b);

    await history().undo();

    expect(history().future).toEqual([]);
    expect(dropped).toHaveLength(1);
  });

  it("照合と書込みの間に別の書込みが入っても、上書きしない", async () => {
    await set("a", "A1");
    db.afterRead = () => outsideWrite((rows) => (rows.a = "外"));

    await history().undo();

    expect(db.rows.a).toBe("外");
    expect(history().future).toEqual([]);
  });

  it("照合の後に別の項目が書かれても、読んだ版で拒まれてその値が残る", async () => {
    await set("a", "A1");
    db.afterRead = () => outsideWrite((rows) => (rows.c = "外"));

    await history().undo();

    expect(db.rows).toEqual({ a: "A1", c: "外" });
    expect(history().past).toEqual([]);
    expect(history().future).toEqual([]);
  });

  it("独自項目を変えた後も、先の段階の更新を戻して、やり直せる", async () => {
    await store().updatePhase("phase-1", { label: "L1" });
    await set("a", "A1");
    await store().deleteDetailOverride("phase-1", "a");

    for (let i = 0; i < 3; i++) await history().undo();
    expect([db.phase.label, db.rows]).toEqual(["L0", { a: "A0" }]);
    for (let i = 0; i < 3; i++) await history().redo();
    expect([db.phase.label, db.rows]).toEqual(["L1", {}]);
    expect(dropped).toEqual([]);
  });

  it("外の書込みの後に独自項目を変えても、更新の段は外の値を上書きしない", async () => {
    await store().updatePhase("phase-1", { label: "L1" });
    outsideWrite(() => {
      db.phase = { ...db.phase, label: "外の名前" };
    }, true);
    await set("a", "A1");

    await history().undo(); // 独自項目は戻る
    await history().undo(); // 段階の更新は外す

    expect([db.phase.label, db.rows]).toEqual(["外の名前", { a: "A0" }]);
    expect(history().past).toEqual([]);
    expect(dropped).toHaveLength(1);
  });

  it("作成の取り消しの途中で終わった保存の値を、段階ごと消さない", async () => {
    await store().createPhase({
      entryId: "entry-1",
      anchorNodeId: "scene-1",
      label: "L0",
    });
    db.duringCapture = () => set("a", "打った値");

    await history().undo();

    expect(db.rows.a).toBe("打った値");
    expect(db.deleted).toBe(false);
    expect(dropped).toHaveLength(1);
  });

  it("外の変更が無ければ、独自項目の取り消しとやり直しは今までどおり", async () => {
    await set("b", "");
    await set("a", "A1");
    await store().deleteDetailOverride("phase-1", "a");

    for (let i = 0; i < 3; i++) await history().undo();
    expect(db.rows).toEqual({ a: "A0" });
    for (let i = 0; i < 3; i++) await history().redo();
    expect(db.rows).toEqual({ b: "" });
    expect(store().detailOverrides["phase-1"]).toEqual([
      { phaseId: "phase-1", definitionId: "b", value: "" },
    ]);
    expect(dropped).toEqual([]);
  });
});
