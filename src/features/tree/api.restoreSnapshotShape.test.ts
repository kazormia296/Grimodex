// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

import { debugLog } from "@/lib/debugLog";

// `loadTreeNodeRestoreSnapshot` sends the date range only in the shape Main and
// Native accept (safe integers, known words). A legacy row can hold a REAL day
// or minute (tree_node_patch writes the columns unchecked), which the browser
// mock's writer will not make, so the row is supplied here.

const state = vi.hoisted(() => ({ row: {} as Record<string, unknown> }));

vi.mock("@/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => Promise.resolve([state.row]) }),
    }),
  },
}));

import { loadTreeNodeRestoreSnapshot, takeDeletedRowSnapshots } from "./api";

const base = {
  content: "{}",
  sourceUri: null,
  sourceMtime: null,
  intent: null,
  storyTimeOrder: null,
  storyTimeLabel: null,
  povCharacterId: null,
  locationId: null,
  contextMode: null,
  aliases: "[]",
  excludedAliases: "[]",
  unplacedBeatsDoc: "[]",
  unplacedBeatPreview: null,
  placedBeatPreview: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  chronicleStartTime: null,
  chronicleStartMinute: null,
  chronicleStartGranularity: "none",
  chronicleEndTime: null,
  chronicleEndMinute: null,
  chronicleEndGranularity: "none",
  chroniclePrecision: "exact",
};

const chronicleKeys = (restoreState: object): string[] =>
  Object.keys(restoreState).filter((key) => key.startsWith("chronicle"));

it.each([42, "not-json", "{}", '[{"content":null}]'])(
  "未配置ビートの読み値 %s を削除時の控えに保持する",
  async (unplacedBeatsDoc) => {
    state.row = { ...base, unplacedBeatsDoc };
    const snapshot = await loadTreeNodeRestoreSnapshot("node-1");
    expect(snapshot?.restoreState.unplacedBeatsDoc).toBe(unplacedBeatsDoc);
  },
);

describe("loadTreeNodeRestoreSnapshot date range shape", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [
      "a non-integer minute",
      {
        chronicleStartMinute: 30.5,
        chronicleStartTime: 5,
        chronicleStartGranularity: "time",
      },
    ],
    [
      "a non-integer day",
      { chronicleEndTime: 1.25, chronicleEndGranularity: "day" },
    ],
    [
      "an unsafe integer",
      { chronicleStartTime: 2 ** 60, chronicleStartGranularity: "day" },
    ],
    [
      "a text day",
      { chronicleStartTime: "5", chronicleStartGranularity: "day" },
    ],
    [
      "an unknown granularity",
      { chronicleStartTime: 5, chronicleStartGranularity: "century" },
    ],
    [
      "an unknown precision",
      {
        chronicleStartTime: 5,
        chronicleStartGranularity: "day",
        chroniclePrecision: "roughly",
      },
    ],
  ])(
    "%s: the date alone is left out and it is logged",
    async (_label, range) => {
      const warn = vi.spyOn(debugLog, "warn").mockImplementation(() => {});
      state.row = { ...base, intent: "goal", ...range };
      const snapshot = (await loadTreeNodeRestoreSnapshot("node-1"))!;
      expect(chronicleKeys(snapshot.restoreState)).toEqual([]);
      // the rest of the row is still restored
      expect(snapshot.restoreState.intent).toBe("goal");
      expect(warn).toHaveBeenCalledWith(
        "tree",
        "undo date range not restorable",
        expect.stringContaining("node-1"),
      );
    },
  );

  it("an inconsistent but well-shaped range is sent as it is, without a warning", async () => {
    const warn = vi.spyOn(debugLog, "warn").mockImplementation(() => {});
    state.row = {
      ...base,
      chronicleStartTime: 10,
      chronicleStartGranularity: "day",
      chronicleEndTime: 9,
      chronicleEndGranularity: "day",
    };
    const snapshot = (await loadTreeNodeRestoreSnapshot("node-1"))!;
    expect(snapshot.restoreState).toMatchObject({
      chronicleStartTime: 10,
      chronicleEndTime: 9,
      chronicleStartGranularity: "day",
      chronicleEndGranularity: "day",
      chroniclePrecision: "exact",
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("the default range sends no date key", async () => {
    state.row = { ...base };
    const snapshot = (await loadTreeNodeRestoreSnapshot("node-1"))!;
    expect(chronicleKeys(snapshot.restoreState)).toEqual([]);
  });
});

describe("takeDeletedRowSnapshots (the rows a delete read in its transaction)", () => {
  const wireRow = {
    ...base,
    id: "node-1",
    title: "題",
    synopsis: "後のあらすじ",
    status: "draft",
    intent: "後の狙い",
    content: "後の本文",
  };

  it("行を、取り消しの控えにして受け取りから外す", () => {
    const receipt: { restoreRows?: unknown[]; changeEventUid: string } = {
      restoreRows: [wireRow],
      changeEventUid: "uid",
    };
    const snapshots = takeDeletedRowSnapshots(receipt);
    expect(snapshots.get("node-1")).toMatchObject({
      content: "後の本文",
      title: "題",
      synopsis: "後のあらすじ",
      status: "draft",
      restoreState: { intent: "後の狙い" },
    });
    expect(receipt.restoreRows).toBeUndefined();
    expect(receipt.changeEventUid).toBe("uid");
  });

  it("題や本文の形が読めない行は取らず、ほかの場面の控えは残す", () => {
    const snapshots = takeDeletedRowSnapshots({
      restoreRows: [{ ...wireRow, id: "broken", title: 42 }, wireRow],
    });
    expect([...snapshots.keys()]).toEqual(["node-1"]);
  });

  it("受け取りが無い時は、空の控えを返す", () => {
    expect(takeDeletedRowSnapshots(undefined).size).toBe(0);
    expect(takeDeletedRowSnapshots({}).size).toBe(0);
  });
});
