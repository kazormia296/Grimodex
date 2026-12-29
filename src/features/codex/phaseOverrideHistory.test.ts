import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePhaseStore } from "./phaseStore";
import { PhaseVersionConflictError } from "./phaseOcc";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { debugLog } from "@/lib/debugLog";
import { buildSceneTimeIndex } from "./context/sceneTimeIndex";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import * as phaseApi from "./phaseApi";

const state = vi.hoisted(() => ({
  version: 0,
  label: "phase",
  value: "before" as string | null | undefined,
  receipt: true,
  fail: null as unknown,
  writes: [] as { baseVersion: number; replay?: unknown; origin?: unknown }[],
  reads: [] as (unknown[] | Error)[],
  receiptCount: 0,
}));
const invoke = vi.hoisted(() => vi.fn());
const takeRead = () => {
  const result = state.reads.shift() ?? [];
  return result instanceof Error
    ? Promise.reject(result)
    : Promise.resolve(result);
};

vi.mock("@/lib/tauri", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));
vi.mock("@/features/editor/stickies/ownerStickyMemory", () => ({
  createOwnerStickyMemory: () => ({ capture: vi.fn(), restore: vi.fn() }),
}));
vi.mock("./impactBaselineVisibility", () => ({
  clearImpactBaselinePhaseDeletion: async () => {},
  markImpactBaselinePhaseVisibleDeleted: async () => {},
}));
vi.mock("@/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => takeRead(),
          orderBy: async () => [phase(state.version)],
          then: (
            resolve: (value: unknown[]) => void,
            reject: (reason: unknown) => void,
          ) => takeRead().then(resolve, reject),
        }),
      }),
    }),
  },
}));

const phase = (version: number) => ({
  id: "phase-1",
  entryId: "entry-1",
  version,
  label: state.label,
  anchorNodeId: null,
  summaryOverride: null,
  contentOverride: null,
  contextModeOverride: null,
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
});
const patchPhaseAggregateSpy = vi.spyOn(phaseApi, "patchPhaseAggregate");
const rows = (value: string | null | undefined) =>
  value === undefined
    ? []
    : [{ phaseId: "phase-1", definitionId: "field", value }];

function queueDelete() {
  state.reads.push(
    [phase(state.version)],
    [{ contextMode: "always" }],
    [{ projectId: "project-1" }],
  );
}

function queueRestore(readback: number) {
  const project = [{ projectId: "project-1" }];
  state.reads.push(project, project, [phase(readback)]);
}

function queueForward(
  value: string | null | undefined,
  version = state.version,
) {
  state.reads.push([phase(version)], [{ projectId: "project-1" }]);
  state.reads.push([phase(version + 1)], rows(value));
}

function queueLabel(label: string) {
  state.reads.push(
    [phase(state.version)],
    [{ projectId: "project-1" }],
    [{ ...phase(state.version + 1), label }],
  );
}

function queueReplay(value: string | null | undefined) {
  state.reads.push([phase(state.version)], rows(state.value));
  state.reads.push([phase(state.version + 1)], rows(value));
}

function addRecordedWrite(value: string | null) {
  queueForward(value);
  return usePhaseStore
    .getState()
    .upsertDetailOverride("phase-1", "field", value);
}

beforeEach(() => {
  vi.clearAllMocks();
  state.version = 0;
  state.label = "phase";
  state.value = "before";
  state.receipt = true;
  state.fail = null;
  state.writes = [];
  state.reads = [];
  state.receiptCount = 0;
  invoke.mockImplementation(
    async (_command: string, args: { payload: Record<string, unknown> }) => {
      const payload = args.payload;
      if (payload.operation === "phase.create") {
        state.version = Number(payload.version);
        state.value = undefined;
        return { version: state.version, maintenanceTransactionId: "create" };
      }
      if (payload.operation === "phase.delete") {
        if (payload.expectedVersion !== state.version)
          throw new Error("Phase version conflict");
        state.value = undefined;
        return { maintenanceTransactionId: "delete" };
      }
      const replay = payload.origin === "undo" || payload.origin === "redo";
      const baseVersion = Number(payload.baseVersion);
      state.writes.push({
        baseVersion,
        origin: payload.origin,
        ...(replay
          ? {
              replay: {
                origin: payload.origin,
                originalTransactionId: payload.originalTransactionId,
              },
            }
          : {}),
      });
      if (state.fail) throw state.fail;
      if (baseVersion !== state.version)
        throw new Error("Phase version conflict");
      state.version++;
      const next = (
        (payload.detailOverrides as
          | { definitionId: string; value: string | null }[]
          | undefined) ?? []
      ).find((row) => row.definitionId === "field");
      if (typeof payload.label === "string") state.label = payload.label;
      if (payload.detailOverrides !== undefined) state.value = next?.value;
      state.receiptCount++;
      return state.receipt
        ? { maintenanceTransactionId: `txn-${state.receiptCount}` }
        : null;
    },
  );
  useGlobalHistoryStore.getState().clear();
  usePhaseStore.getState().resetForProject();
  usePhaseStore.setState({
    projectEpoch: 0,
    phasesByEntry: { "entry-1": [phase(0)] },
    detailOverrides: { "phase-1": rows("before") },
    globalSceneOrder: new Map(),
    sceneTimeIndex: buildSceneTimeIndex([]),
    resolvedStates: {},
    resolutionMode: "reading",
    cachedNodes: [],
  });
  publishCurrentProjectId("project-1");
});

afterEach(() => publishCurrentProjectId(null));

describe("独自項目の履歴来歴", () => {
  it("独自項目の Undo は記録した書込みの版で通る", async () => {
    await addRecordedWrite("after");
    queueReplay("before");
    await useGlobalHistoryStore.getState().undo();
    expect(state.writes.at(-1)?.baseVersion).toBe(1);
    expect(state.value).toBe("before");
    expect(useGlobalHistoryStore.getState().future).toHaveLength(1);
  });

  it("Undo の後に新しく積んだ段も、前の段から続けて Redo できる", async () => {
    await addRecordedWrite("first");
    await addRecordedWrite("second");
    queueReplay("first");
    await useGlobalHistoryStore.getState().undo();
    await addRecordedWrite("replacement");
    for (const target of ["first", "before"]) {
      queueReplay(target);
      await useGlobalHistoryStore.getState().undo();
    }
    for (const target of ["first", "replacement"]) {
      queueReplay(target);
      await useGlobalHistoryStore.getState().redo();
      expect(state.value).toBe(target);
    }
  });

  it.each([false, true])(
    "名前と独自項目の混在履歴で積み直した独自項目の Redo（外の書込み=%s）",
    async (externalWrite) => {
      const history = useGlobalHistoryStore.getState;
      queueLabel("renamed");
      await usePhaseStore
        .getState()
        .updatePhase("phase-1", { label: "renamed" });
      const nameStep = history().past[0];
      await addRecordedWrite("first");
      queueReplay("before");
      await history().undo();
      await addRecordedWrite("replacement");
      const fieldStep = history().past[1];
      queueReplay("before");
      await history().undo();
      queueLabel("phase");
      await history().undo();
      expect(state.label).toBe("phase");
      queueLabel("renamed");
      await history().redo();
      expect(state.label).toBe("renamed");
      expect(history().past).toEqual([nameStep]);
      expect(history().future).toEqual([fieldStep]);

      // 値は同じでも、名前の Redo が書いた版より先へは進めない。
      const writtenVersion = state.version;
      if (externalWrite) state.version++;
      queueReplay("replacement");
      await history().redo();
      expect(state.writes.at(-1)).toMatchObject({
        baseVersion: writtenVersion,
        replay: { origin: "redo", originalTransactionId: "txn-4" },
      });
      expect(state.value).toBe(externalWrite ? "before" : "replacement");
      expect(history().past).toEqual(
        externalWrite ? [nameStep] : [nameStep, fieldStep],
      );
      expect(history().future).toHaveLength(0);
    },
  );

  it.each(["なし", "作成後", "読み直し前"])(
    "作成の Redo 後に積み直した独自項目を Redo（外の書込み=%s）",
    async (externalWrite) => {
      const history = useGlobalHistoryStore.getState;
      usePhaseStore.setState({ phasesByEntry: {}, detailOverrides: {} });
      state.reads.push([{ projectId: "project-1" }], [phase(0)]);
      await usePhaseStore
        .getState()
        .createPhase({ entryId: "entry-1", label: "phase" });
      await addRecordedWrite("first");
      queueReplay(undefined);
      await history().undo();
      await addRecordedWrite("replacement");
      const [createStep, fieldStep] = history().past;
      queueReplay(undefined);
      await history().undo();
      queueDelete();
      await history().undo();
      expect(history().future).toEqual([createStep, fieldStep]);
      queueRestore(externalWrite === "読み直し前" ? 6 : 5);
      await history().redo();
      expect(state.version).toBe(5);
      const conflict = externalWrite !== "なし";
      if (conflict) state.version++;
      queueReplay("replacement");
      await history().redo();
      expect(state.writes.at(-1)).toMatchObject({
        baseVersion: 5,
        replay: { origin: "redo", originalTransactionId: "txn-3" },
      });
      expect(state.value).toBe(conflict ? undefined : "replacement");
      expect(history().past).toEqual(
        conflict ? [createStep] : [createStep, fieldStep],
      );
      expect(history().future).toEqual([]);
    },
  );

  it.each([false, true])(
    "削除をやり直して再び戻した後に独自項目を Undo（外の書込み=%s）",
    async (externalWrite) => {
      const history = useGlobalHistoryStore.getState;
      await addRecordedWrite("F");
      await addRecordedWrite("G");
      queueReplay("F");
      await history().undo();
      queueDelete();
      await usePhaseStore.getState().deletePhase("phase-1");
      const [fieldStep, deleteStep] = history().past;
      async function undoDelete(version: number) {
        queueRestore(version);
        state.reads.push([{ id: "field" }]);
        queueForward("F", version);
        await history().undo();
        expect(state.value).toBe("F");
        expect(state.version).toBe(version + 1);
      }
      await undoDelete(4);
      queueReplay("before");
      await history().undo();
      expect(state.value).toBe("before");
      queueReplay("F");
      await history().redo();
      queueDelete();
      await history().redo();
      expect(history().past).toEqual([fieldStep, deleteStep]);
      await undoDelete(8);
      if (externalWrite) state.version++;
      queueReplay("before");
      await history().undo();
      expect(state.writes.at(-1)).toMatchObject({
        baseVersion: 9,
        replay: { origin: "undo", originalTransactionId: "txn-1" },
      });
      expect(state.value).toBe(externalWrite ? "F" : "before");
      expect(history().past).toEqual([]);
      expect(history().future).toEqual(
        externalWrite ? [deleteStep] : [fieldStep, deleteStep],
      );
    },
  );

  it("値が同じでも外で進んだ版を Undo の照合に使わない", async () => {
    await addRecordedWrite("after");
    state.version++;
    queueReplay("before");
    await useGlobalHistoryStore.getState().undo();
    expect(state.writes.at(-1)?.baseVersion).toBe(1);
    expect(state.value).toBe("after");
    expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
    expect(useGlobalHistoryStore.getState().future).toHaveLength(0);
  });

  it("追加・変更・削除の段を二周再生して最初の受領 ID を使う", async () => {
    await addRecordedWrite("after");
    await addRecordedWrite("changed");
    await addRecordedWrite(null);
    for (let i = 0; i < 2; i++) {
      for (let j = 0; j < 3; j++) {
        const target = ["changed", "after", "before"][j];
        queueReplay(target);
        await useGlobalHistoryStore.getState().undo();
        expect(useGlobalHistoryStore.getState().past.length).toBe(2 - j);
        expect(useGlobalHistoryStore.getState().future.length).toBe(j + 1);
      }
      for (let j = 0; j < 3; j++) {
        const target = ["after", "changed", null][j];
        queueReplay(target);
        await useGlobalHistoryStore.getState().redo();
        expect(useGlobalHistoryStore.getState().past.length).toBe(1 + j);
        expect(useGlobalHistoryStore.getState().future.length).toBe(2 - j);
      }
    }
    expect(state.writes.slice(3).map((write) => write.replay)).toEqual(
      Array.from({ length: 12 }, (_, index) => ({
        origin: index % 6 < 3 ? "undo" : "redo",
        originalTransactionId: `txn-${
          index % 6 < 3 ? 3 - (index % 3) : (index % 3) + 1
        }`,
      })),
    );
    expect(state.writes.slice(0, 3).map((write) => write.origin)).toEqual([
      "human",
      "human",
      "human",
    ]);
    expect(useGlobalHistoryStore.getState().past).toHaveLength(3);
    expect(useGlobalHistoryStore.getState().future).toHaveLength(0);
  });

  it("受領なしでは段と版別名を増やさず、前の段は競合で外れる", async () => {
    const error = vi.spyOn(debugLog, "error").mockImplementation(() => {});
    await addRecordedWrite("after");
    state.receipt = false;
    await addRecordedWrite("unreceived");
    expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
    expect(error).toHaveBeenCalledTimes(1);
    state.fail = new PhaseVersionConflictError("phase-1");
    queueReplay("before");
    await useGlobalHistoryStore.getState().undo();
    expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it.each(["REPLAY_SUPERSEDED_BY_RESTORE", "Change Feed lineage"])(
    "復元・来歴の拒否 %s は履歴全体を空にする",
    async (message) => {
      await addRecordedWrite("after");
      state.fail = new Error(message);
      await expect(useGlobalHistoryStore.getState().undo()).rejects.toThrow(
        message,
      );
      expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
      expect(useGlobalHistoryStore.getState().future).toHaveLength(0);
    },
  );

  it("値が違う undo/redo は拒否用の版で送り、対象段だけ外す", async () => {
    await addRecordedWrite("after");
    state.value = "external";
    state.version++;
    state.fail = new PhaseVersionConflictError("phase-1");
    queueReplay("before");
    await useGlobalHistoryStore.getState().undo();
    expect(state.writes.at(-1)?.baseVersion).toBe(-1);
    expect(patchPhaseAggregateSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ baseVersion: -1 }),
    );
    expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
    expect(useGlobalHistoryStore.getState().future).toHaveLength(0);
  });

  it.each(["定義の失敗", "DB 読みの失敗"])(
    "%s は記録して段を進める",
    async (failure) => {
      const error = vi.spyOn(debugLog, "error").mockImplementation(() => {});
      await addRecordedWrite("after");
      if (failure === "DB 読みの失敗") {
        state.reads.push(new Error("DB read failed"));
      } else {
        state.fail = new Error("definition missing");
        queueReplay("before");
      }
      await expect(
        useGlobalHistoryStore.getState().undo(),
      ).resolves.toBeUndefined();
      expect(error).toHaveBeenCalledTimes(1);
      expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
      expect(useGlobalHistoryStore.getState().future).toHaveLength(1);
      error.mockRestore();
    },
  );

  it("外部変更後の redo も拒否用の版で送り段を外す", async () => {
    await addRecordedWrite("after");
    queueReplay("before");
    await useGlobalHistoryStore.getState().undo();
    state.value = "external";
    state.version++;
    state.fail = new PhaseVersionConflictError("phase-1");
    queueReplay("after");
    await useGlobalHistoryStore.getState().redo();
    expect(state.writes.at(-1)?.baseVersion).toBe(-1);
    expect(patchPhaseAggregateSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ baseVersion: -1 }),
    );
    expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
    expect(useGlobalHistoryStore.getState().future).toHaveLength(0);
  });

  it("一回の保存で一段だけ積む", async () => {
    await addRecordedWrite("after");
    expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
  });

  it("保存の返事を待つ間に作品が切り替われば段を積まない", async () => {
    let finishWrite!: () => void;
    const waiting = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    invoke.mockImplementationOnce(async () => {
      await waiting;
      return { maintenanceTransactionId: "late-id" };
    });
    queueForward("after");
    const pending = usePhaseStore
      .getState()
      .upsertDetailOverride("phase-1", "field", "after");
    usePhaseStore.getState().resetForProject();
    finishWrite();
    await pending;
    expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
  });

  it.each(["REPLAY_SUPERSEDED_BY_RESTORE", "Phase version conflict"])(
    "段が無い再生の拒否 %s は行を作らず版 -1 を送る",
    async (message) => {
      state.reads.push([]);
      state.fail = new Error(message);
      const result = await phaseApi
        .updatePhase(
          "phase-1",
          { label: "restored" },
          {
            baseVersion: 3,
            replay: { origin: "undo", originalTransactionId: "root" },
          },
        )
        .catch((error: unknown) => error);
      expect(state.writes).toEqual([
        expect.objectContaining({ baseVersion: -1, origin: "undo" }),
      ]);
      expect(invoke).toHaveBeenCalledOnce();
      if (message.includes("conflict")) {
        expect(result).toBeInstanceOf(PhaseVersionConflictError);
      } else {
        expect(result).toMatchObject({ message });
      }
    },
  );

  it("再生の書込み後に行が無ければ競合として返す", async () => {
    state.reads.push([]);
    state.reads.push([]);
    await expect(
      phaseApi.updatePhase(
        "phase-1",
        { label: "restored" },
        {
          baseVersion: 3,
          replay: { origin: "redo", originalTransactionId: "root" },
        },
      ),
    ).rejects.toBeInstanceOf(PhaseVersionConflictError);
    expect(state.writes[0]?.baseVersion).toBe(-1);
  });

  it("本文待ちの後に行が無くても再生を送る", async () => {
    state.reads.push([phase(3)]);
    state.reads.push([{ projectId: "project-1" }]);
    state.reads.push([]);
    state.reads.push([]);
    await expect(
      phaseApi.updatePhase(
        "phase-1",
        { contentOverride: "restored body" },
        {
          baseVersion: 3,
          replay: { origin: "undo", originalTransactionId: "root" },
        },
      ),
    ).rejects.toBeInstanceOf(PhaseVersionConflictError);
    expect(state.writes[0]?.baseVersion).toBe(-1);
    expect(invoke).toHaveBeenCalledOnce();
  });

  it("通常の更新は行が無ければ書かない", async () => {
    state.reads.push([]);
    await expect(
      phaseApi.updatePhase(
        "phase-1",
        { label: "ordinary" },
        { baseVersion: 3 },
      ),
    ).resolves.toBeUndefined();
    expect(invoke).not.toHaveBeenCalled();
  });
});
