import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePhaseStore } from "./phaseStore";
import { PhaseVersionConflictError } from "./phaseOcc";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { debugLog } from "@/lib/debugLog";
import { buildSceneTimeIndex } from "./context/sceneTimeIndex";

const db = vi.hoisted(() => ({
  version: 0,
  value: "before" as string | null | undefined,
  receipt: true,
  fail: null as unknown,
  writes: [] as { baseVersion: number; replay?: unknown }[],
}));

vi.mock("./phaseApi", async () => {
  const { attachNativeMutationMetadata } =
    await import("@/lib/nativeMutationMetadata");
  return {
    getPhase: vi.fn(async () => ({
      id: "phase-1",
      entryId: "entry-1",
      version: db.version,
      label: "phase",
      anchorNodeId: null,
      summaryOverride: null,
      contentOverride: null,
      contextModeOverride: null,
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
    })),
    listDetailOverridesByPhaseIds: vi.fn(async () =>
      db.value === undefined
        ? []
        : [{ phaseId: "phase-1", definitionId: "field", value: db.value }],
    ),
    patchPhaseAggregate: vi.fn(
      async (input: {
        baseVersion: number;
        detailOverrides: { definitionId: string; value: string | null }[];
        replay?: unknown;
      }) => {
        db.writes.push({
          baseVersion: input.baseVersion,
          replay: input.replay,
        });
        if (db.fail) throw db.fail;
        if (input.baseVersion !== db.version)
          throw new PhaseVersionConflictError("phase-1");
        db.version++;
        db.value = input.detailOverrides.find(
          (r) => r.definitionId === "field",
        )?.value;
        const result = {
          phase: {
            id: "phase-1",
            entryId: "entry-1",
            version: db.version,
            label: "phase",
            anchorNodeId: null,
            summaryOverride: null,
            contentOverride: null,
            contextModeOverride: null,
            createdAt: "2026-01-01",
            updatedAt: "2026-01-01",
          },
          overrides:
            db.value === undefined
              ? []
              : [
                  {
                    phaseId: "phase-1",
                    definitionId: "field",
                    value: db.value,
                  },
                ],
        };
        return db.receipt
          ? attachNativeMutationMetadata(result, {
              maintenanceTransactionId: "root-id",
            })
          : result;
      },
    ),
    listPhasesByEntry: vi.fn(async () => []),
    listPhasesByEntryIds: vi.fn(async () => []),
    createPhase: vi.fn(),
    updatePhase: vi.fn(),
    deletePhase: vi.fn(),
    deletePhaseWithReceipt: vi.fn(),
    upsertDetailOverride: vi.fn(),
    deleteDetailOverride: vi.fn(),
    filterOverridesWithDefinition: async (rows: unknown[]) => rows,
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  db.version = 0;
  db.value = "before";
  db.receipt = true;
  db.fail = null;
  db.writes = [];
  useGlobalHistoryStore.getState().clear();
  usePhaseStore.getState().resetForProject();
  usePhaseStore.setState({
    projectEpoch: 0,
    phasesByEntry: {
      "entry-1": [
        {
          id: "phase-1",
          entryId: "entry-1",
          version: 0,
          label: "phase",
          anchorNodeId: null,
          summaryOverride: null,
          contentOverride: null,
          contextModeOverride: null,
          createdAt: "2026-01-01",
          updatedAt: "2026-01-01",
        },
      ],
    },
    detailOverrides: {
      "phase-1": [
        { phaseId: "phase-1", definitionId: "field", value: "before" },
      ],
    },
    globalSceneOrder: new Map(),
    sceneTimeIndex: buildSceneTimeIndex([]),
    resolvedStates: {},
    resolutionMode: "reading",
    cachedNodes: [],
  });
});

describe("独自項目の履歴来歴", () => {
  it("再生を繰り返しても最初の受領 ID を引き継ぐ", async () => {
    await usePhaseStore
      .getState()
      .upsertDetailOverride("phase-1", "field", "after");
    for (let i = 0; i < 2; i++) {
      await useGlobalHistoryStore.getState().undo();
      await useGlobalHistoryStore.getState().redo();
    }
    expect(db.writes.slice(1).map((w) => w.replay)).toEqual([
      { origin: "undo", originalTransactionId: "root-id" },
      { origin: "redo", originalTransactionId: "root-id" },
      { origin: "undo", originalTransactionId: "root-id" },
      { origin: "redo", originalTransactionId: "root-id" },
    ]);
    expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
    expect(useGlobalHistoryStore.getState().future).toHaveLength(0);
  });

  it("受領が無ければ段と版別名を作らない", async () => {
    db.receipt = false;
    const error = vi.spyOn(debugLog, "error").mockImplementation(() => {});
    await usePhaseStore
      .getState()
      .upsertDetailOverride("phase-1", "field", "after");
    expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it("値が違う時は拒否用の版で送り、競合で履歴を外す", async () => {
    await usePhaseStore
      .getState()
      .upsertDetailOverride("phase-1", "field", "after");
    db.value = "external";
    db.version++;
    await useGlobalHistoryStore.getState().undo();
    expect(db.writes.at(-1)?.baseVersion).toBe(-1);
    expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
    expect(useGlobalHistoryStore.getState().future).toHaveLength(0);
  });

  it.each(["REPLAY_SUPERSEDED_BY_RESTORE", "Change Feed lineage"])(
    "再生の拒否 %s は履歴全体を消す",
    async (message) => {
      await usePhaseStore
        .getState()
        .upsertDetailOverride("phase-1", "field", "after");
      db.fail = new Error(message);
      await expect(useGlobalHistoryStore.getState().undo()).rejects.toThrow(
        message,
      );
      expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
      expect(useGlobalHistoryStore.getState().future).toHaveLength(0);
    },
  );
});
