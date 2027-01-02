import { eq } from "drizzle-orm";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { toast } from "sonner";
import { db } from "@/db/client";
import { projects, treeNodes } from "@/db/schema";
import "@/features/concurrency/historyConflictSurface";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { HISTORY_DROPPED_TOAST_ID } from "@/features/concurrency/notifyHistoryDropped";
import { useProjectStore } from "@/features/project/projectStore";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import * as api from "./api";
import { useTreeStore, type TreeNodeData } from "./treeStore";

// 場面の日付の保存・取り消し・やり直しの間に、外（別の窓など）から同じ場面へ書き込みが
// 入った時の動き。browser-mock の実 SQLite と、実物の履歴で確かめる。

const { beforeSceneDateWrite } = vi.hoisted(() => ({
  // 場面の日付の書き込みが保存の層へ渡る直前に 1 回だけ走らせる。
  beforeSceneDateWrite: { run: null as (() => Promise<void>) | null },
}));

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    warning: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    dismiss: vi.fn(),
  }),
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...original,
    invoke: async (command: string, args?: Record<string, unknown>) => {
      const run = beforeSceneDateWrite.run;
      if (command === "temporal_scene_patch" && run) {
        beforeSceneDateWrite.run = null;
        await run();
      }
      return original.invoke(command, args);
    },
  };
});

const PROJECT = "scene-date-conflict-project";
let scene = "";
let sequence = 0;

type DateColumns = Partial<
  Pick<
    TreeNodeData,
    | "chronicleStartTime"
    | "chronicleStartMinute"
    | "chronicleStartGranularity"
    | "chronicleEndTime"
    | "chronicleEndMinute"
    | "chronicleEndGranularity"
    | "chroniclePrecision"
  >
>;

async function savedScene() {
  const rows = await db.select().from(treeNodes).where(eq(treeNodes.id, scene));
  return rows[0];
}

/** 別の窓の保存と同じ書き込み口で書く。この窓の一覧には知らせない。 */
async function writeFromOutside(columns: DateColumns) {
  const current = await savedScene();
  await api.updateTemporalScene(PROJECT, scene, {
    storyTimeOrder: current.storyTimeOrder,
    storyTimeLabel: current.storyTimeLabel,
    chronicleStartTime: current.chronicleStartTime,
    chronicleStartMinute: current.chronicleStartMinute,
    chronicleStartGranularity: current.chronicleStartGranularity,
    chronicleEndTime: current.chronicleEndTime,
    chronicleEndMinute: current.chronicleEndMinute,
    chronicleEndGranularity: current.chronicleEndGranularity,
    chroniclePrecision: current.chroniclePrecision,
    ...columns,
    baseVersion: current.version,
  });
}

async function openScene(columns: DateColumns) {
  const now = new Date().toISOString();
  sequence += 1;
  scene = `scene-date-conflict-${sequence}`;
  await db.insert(treeNodes).values({
    id: scene,
    projectId: PROJECT,
    nodeType: "scene",
    title: "場面",
    sortOrder: `a${sequence}`,
    createdAt: now,
    updatedAt: now,
    ...columns,
  });
  useTreeStore.setState({
    projectId: PROJECT,
    nodes: (await api.listNodes(PROJECT)) as TreeNodeData[],
  });
}

function shownScene() {
  return useTreeStore.getState().nodes.find((node) => node.id === scene);
}

let externalWritesBefore: unknown = null;

/** 先に積んだ、日付と関係のない段。履歴が丸ごと消えていないかを見る。 */
const earlier = { undo: vi.fn(async () => {}), redo: vi.fn(async () => {}) };

// 最初の書き込みで DB を作るので、混んだ環境では時間がかかる。
beforeAll(async () => {
  const now = new Date().toISOString();
  await db
    .insert(projects)
    .values({ id: PROJECT, title: PROJECT, createdAt: now, updatedAt: now });
}, 60_000);

beforeEach(() => {
  vi.clearAllMocks();
  beforeSceneDateWrite.run = null;
  externalWritesBefore = useExternalWriteStore.getState();
  useProjectStore.setState({ currentProjectId: PROJECT });
  setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
  useGlobalHistoryStore.getState().clear();
  useGlobalHistoryStore
    .getState()
    .push({ kind: "scenes", label: "前の操作", ...earlier });
});

afterEach(() => {
  useGlobalHistoryStore.getState().clear();
  setCurrentWorkspaceIdentity(null);
  useProjectStore.setState({ currentProjectId: null });
});

const day = (time: number) => ({
  chronicleStartTime: time,
  chronicleStartGranularity: "day",
});
const endDay = (time: number) => ({
  chronicleEndTime: time,
  chronicleEndGranularity: "day",
});
const changeDate = (patch: DateColumns) =>
  useTreeStore.getState().updateChronicleDate(scene, patch);
const undo = () => useGlobalHistoryStore.getState().undo();
const redo = () => useGlobalHistoryStore.getState().redo();

function expectStopped() {
  // 本文の衝突の帯や読み直しは出さない。
  expect(useExternalWriteStore.getState()).toBe(externalWritesBefore);
  const { past, future, canRedo } = useGlobalHistoryStore.getState();
  expect(past.map((command) => command.label)).toEqual(["前の操作"]);
  expect(future).toEqual([]);
  expect(canRedo).toBe(false);
  expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("後から別の変更があったため"),
    { id: HISTORY_DROPPED_TOAST_ID },
  );
}

describe("場面の日付の取り消しと、外からの書き込み", () => {
  it("取り消しは変えた欄だけを戻し、外で変わった終わりを保つ", async () => {
    await openScene({ ...day(100), ...endDay(200) });
    await changeDate({ chronicleStartTime: 150 });
    await writeFromOutside(endDay(300));

    await undo();

    expect(await savedScene()).toMatchObject({ ...day(100), ...endDay(300) });
    expect(shownScene()).toMatchObject({ ...day(100), ...endDay(300) });
    expect(useGlobalHistoryStore.getState().canRedo).toBe(true);
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("やり直しは変えた欄だけを書き、外で変わった終わりを保つ", async () => {
    await openScene({ ...day(100), ...endDay(200) });
    await changeDate({ chronicleStartTime: 150 });
    await undo();
    await writeFromOutside(endDay(300));

    await redo();

    expect(await savedScene()).toMatchObject({ ...day(150), ...endDay(300) });
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("変えた欄が外で変わっていたら、取り消しは書かずに止まる", async () => {
    await openScene(day(100));
    await changeDate({ chronicleStartTime: 150 });
    await writeFromOutside(day(180));

    await undo();

    expect(await savedScene()).toMatchObject(day(180));
    expectStopped();
  });

  it("変えた欄が外で変わっていたら、やり直しは書かずに止まる", async () => {
    await openScene(day(100));
    await changeDate({ chronicleStartTime: 150 });
    await undo();
    await writeFromOutside(day(180));

    await redo();

    expect(await savedScene()).toMatchObject(day(180));
    expectStopped();
  });

  it("確度も、外で変わっていたら取り消しは書かずに止まる", async () => {
    await openScene({ ...day(100), chroniclePrecision: "exact" });
    await changeDate({ chroniclePrecision: "approx" });
    await writeFromOutside({ chroniclePrecision: "unknown" });

    await undo();

    expect((await savedScene()).chroniclePrecision).toBe("unknown");
    expectStopped();
  });

  it("戻すと外で変わった終わりより後になる時は、書かずに止まる", async () => {
    await openScene({ ...day(200), ...endDay(300) });
    await changeDate({ chronicleStartTime: 100 });
    await writeFromOutside(endDay(150));

    await undo();

    expect(await savedScene()).toMatchObject({ ...day(100), ...endDay(150) });
    expectStopped();
  });

  it("読みと書き込みの間に外の書き込みが入っても、書かずに止まる", async () => {
    await openScene(day(100));
    await changeDate({ chronicleStartTime: 150 });
    beforeSceneDateWrite.run = () => writeFromOutside(day(180));

    await undo();

    expect(await savedScene()).toMatchObject(day(180));
    expectStopped();
  });
});

describe("場面の日付の保存と、一覧にまだ届いていない外の書き込み", () => {
  it("始まりだけを変えた保存は、外で変わった終わりを保ち、一覧にも映す", async () => {
    await openScene({ ...day(100), ...endDay(200) });
    await writeFromOutside(endDay(300));

    await changeDate({ chronicleStartTime: 150 });

    expect(await savedScene()).toMatchObject({ ...day(150), ...endDay(300) });
    expect(shownScene()).toMatchObject({ ...day(150), ...endDay(300) });
  });

  it("時刻の分だけを変えた保存は、同じ頼みに入っている古い日を書かない", async () => {
    const time = (start: number, minute: number) => ({
      chronicleStartTime: start,
      chronicleStartMinute: minute,
      chronicleStartGranularity: "time",
    });
    await openScene(time(100, 0));
    await writeFromOutside(time(180, 0));

    // 時刻の欄は、日と粒度も付けて頼む。
    await changeDate(time(100, 600));

    expect(await savedScene()).toMatchObject(time(180, 600));
    expect(shownScene()).toMatchObject(time(180, 600));
    await undo();
    expect(await savedScene()).toMatchObject(time(180, 0));
  });
});

describe("古い形の日付を持つ場面の取り消し", () => {
  it("粒度が日なのに分が残る行は、分のない日へ戻す", async () => {
    await openScene({ ...day(100), chronicleStartMinute: 600 });
    await changeDate({ chronicleStartTime: 150 });

    await undo();

    expect(await savedScene()).toMatchObject({
      ...day(100),
      chronicleStartMinute: null,
    });
    await redo();
    expect(await savedScene()).toMatchObject(day(150));
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("終わりが始まりより前だった行は、直した後の日付のままにする", async () => {
    await openScene({ ...day(200), ...endDay(100) });
    await changeDate({ chronicleStartTime: 50 });

    await undo();

    expect(await savedScene()).toMatchObject({ ...day(50), ...endDay(100) });
    expect(toast.warning).not.toHaveBeenCalled();
    expect(useGlobalHistoryStore.getState().canUndo).toBe(true);
  });
});
