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
  /** 版を読んだ直後に 1 回だけ走る、別の書き手の書込み。 */
  afterRead: null as null | (() => void),
}));

vi.mock("./phaseApi", async () => {
  const { PhaseVersionConflictError } = await import("./phaseOcc");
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
    updatePhase: vi.fn(
      async (
        _id: string,
        patch: Record<string, unknown>,
        opts: { baseVersion?: number },
      ) => {
        check(opts.baseVersion);
        db.phase = { ...db.phase, ...patch, version: db.phase.version + 1 };
        return { ...db.phase };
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
        return { phase: { ...db.phase }, overrides: overrides() };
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
