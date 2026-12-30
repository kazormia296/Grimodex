import { expect, it } from "vitest";
import type {
  ChronicleLayoutEvent,
  ChronicleLayoutScene,
  ChronicleTemporalLayoutInput,
} from "./chronicleTemporalLayout";
import { toChronicleLayoutScene } from "./sceneTemporalAdapter";
import { findChronicleRegistrationConflicts } from "./chronicleRegistrationConflicts";
import { MAIN_LINE_REFS, scopeDefaultAxes } from "@/lib/sceneScopeDefault";

const axis = scopeDefaultAxes(MAIN_LINE_REFS);
const selected = { kind: "primary" } as const;
const dated = (day: number) => ({
  startTime: day,
  startMinute: null,
  startGranularity: "day",
});
const event = (
  id: string,
  day: number | null,
  certainty: "確定" | "おおよそ" | "不明" = "確定",
): ChronicleLayoutEvent => ({
  id,
  timeAxis: selected,
  start: dated(day ?? 1),
  certainty,
  linkedSceneIds: [],
  hasDate: day !== null,
});
const scene = (
  id: string,
  day: number | null,
  chroniclePrecision: "exact" | "approx" | "unknown",
  storyTimeOrder: string | null = null,
  queryIdentity: ChronicleLayoutScene["timeAxis"] = axis,
) =>
  toChronicleLayoutScene({
    sceneId: id,
    queryIdentity,
    chronicleStartTime: day,
    chronicleStartMinute: null,
    chronicleStartGranularity: day === null ? "none" : "day",
    chroniclePrecision,
    storyTimeOrder,
  });
const input = (
  events: ReturnType<typeof event>[],
  extras: Partial<ChronicleTemporalLayoutInput> = {},
) => ({
  timeAxisKey: selected,
  events,
  scenes: [],
  registrations: [],
  causalRelations: [],
  calendar: null,
  ...extras,
});

const order = (
  id: string,
  beforeId: string,
  afterId: string,
  createdOrder: number,
) => ({ id, beforeId, afterId, createdOrder });
const conflicts = (source: ChronicleTemporalLayoutInput) =>
  [...findChronicleRegistrationConflicts(source)].sort();

it("日付の無い場面を端にした輪と、日付との食い違いも矛盾にする", () => {
  const scenes = [scene("s1", null, "unknown"), scene("s2", null, "unknown")];
  expect(
    conflicts(
      input([], {
        scenes,
        registrations: [order("o1", "s1", "s2", 0), order("o2", "s2", "s1", 1)],
      }),
    ),
  ).toEqual(["o2"]);
  expect(
    conflicts(
      input([event("e1", 20), event("e2", 10)], {
        scenes,
        registrations: [order("o1", "e1", "s1", 0), order("o2", "s1", "e2", 1)],
      }),
    ),
  ).toEqual(["o2"]);
});

it("因果や場面の順と逆向きの登録を矛盾にする", () => {
  const events = [event("a", null), event("b", null)];
  expect(
    conflicts(
      input(events, {
        registrations: [order("o1", "b", "a", 0)],
        causalRelations: [{ causeEventId: "a", resultEventId: "b" }],
      }),
    ),
  ).toEqual(["o1"]);
  expect(
    conflicts(
      input([], {
        scenes: [
          scene("s1", 1, "unknown", "a"),
          scene("s2", 1, "unknown", "b"),
        ],
        registrations: [order("o1", "s2", "s1", 0)],
      }),
    ),
  ).toEqual(["o1"]);
  // 因果と同じ向きの登録は矛盾にしない。
  expect(
    conflicts(
      input(events, {
        registrations: [order("o1", "a", "b", 0)],
        causalRelations: [{ causeEventId: "a", resultEventId: "b" }],
      }),
    ),
  ).toEqual([]);
});

it("主な時間軸のほかの組と、時間軸をまたぐ輪も矛盾にする", () => {
  const other = scopeDefaultAxes({
    ...MAIN_LINE_REFS,
    timeline: "timeline:other",
  });
  const alternate = (id: string, day: number | null) =>
    scene(id, day, "exact", null, other);
  expect(
    conflicts(
      input([], {
        scenes: [alternate("s1", 10), alternate("s2", 20)],
        registrations: [order("o1", "s2", "s1", 0)],
      }),
    ),
  ).toEqual(["o1"]);
  expect(
    conflicts(
      input([event("e", null)], {
        scenes: [alternate("s1", null)],
        registrations: [order("o1", "e", "s1", 0), order("o2", "s1", "e", 1)],
      }),
    ),
  ).toEqual(["o2"]);
});

it("日付と因果が食い違うだけの輪では、間の正しい登録を矛盾にしない", () => {
  const events = [
    event("a", 10),
    event("x", 12),
    event("y", 15),
    event("b", 20),
  ];
  const causalRelations = [{ causeEventId: "b", resultEventId: "a" }];
  expect(
    conflicts(
      input(events, {
        registrations: [order("o1", "x", "y", 0)],
        causalRelations,
      }),
    ),
  ).toEqual([]);
  // 日付と同じ向きでも、因果と逆向きの登録は矛盾にする。
  expect(
    conflicts(
      input(events, {
        registrations: [order("o1", "a", "b", 0)],
        causalRelations,
      }),
    ),
  ).toEqual(["o1"]);
});

it("矛盾にした登録を使って、逆向きの正しい登録を矛盾にしない", () => {
  expect(
    conflicts(
      input([event("a", 10), event("b", 20)], {
        registrations: [order("o1", "b", "a", 0), order("o2", "a", "b", 1)],
      }),
    ),
  ).toEqual(["o1"]);
});

it("時間軸の違う出来事の因果と逆向きの登録も矛盾にする", () => {
  const other = scopeDefaultAxes({
    ...MAIN_LINE_REFS,
    timeline: "timeline:other",
  });
  expect(
    conflicts(
      input(
        [{ ...event("a", null), linkedSceneIds: ["s1"] }, event("b", null)],
        {
          scenes: [scene("s1", null, "unknown", null, other)],
          registrations: [order("o1", "b", "a", 0)],
          causalRelations: [{ causeEventId: "a", resultEventId: "b" }],
        },
      ),
    ),
  ).toEqual(["o1"]);
});

it("場面の順の線が日付と食い違う時も、場面の順を通る輪を見落とさない", () => {
  expect(
    conflicts(
      input([event("e0", 6), event("e1", null), event("e2", 4)], {
        scenes: [
          scene("s0", 4, "exact", "a4"),
          scene("s1", null, "unknown", "a3"),
        ],
        registrations: [
          order("o0", "e0", "s1", 0),
          order("o1", "e1", "s1", 1),
          order("o2", "e2", "e1", 2),
          order("o3", "s0", "e0", 3),
        ],
        causalRelations: [{ causeEventId: "e0", resultEventId: "e1" }],
      }),
    ),
  ).toEqual(["o0", "o1"]);
});

it("線どうしの食い違いがあっても、日付と逆の登録を見落とさない", () => {
  const events = [
    event("a", 10),
    event("x", 12),
    event("y", 15),
    event("b", 20),
  ];
  expect(
    conflicts(
      input(events, {
        registrations: [order("o1", "y", "x", 0)],
        causalRelations: [{ causeEventId: "b", resultEventId: "a" }],
      }),
    ),
  ).toEqual(["o1"]);
  expect(
    conflicts(
      input([event("x", 12), event("y", 15)], {
        scenes: [
          scene("s1", 20, "exact", "a1"),
          scene("s2", 10, "exact", "a2"),
        ],
        registrations: [order("o1", "y", "x", 0)],
      }),
    ),
  ).toEqual(["o1"]);
});

it("線どうしの食い違いを、日付と合う登録のせいにしない", () => {
  expect(
    conflicts(
      input(
        [event("a", 10), event("x", 12), event("b", 20), event("u", null)],
        {
          registrations: [order("o1", "a", "u", 0), order("o2", "u", "x", 1)],
          causalRelations: [{ causeEventId: "b", resultEventId: "a" }],
        },
      ),
    ),
  ).toEqual([]);
});

it("場面の順の一部が日付と食い違っても、ほかの場面の順と逆の登録を見落とさない", () => {
  const scenes = [
    scene("s1", null, "unknown", "a1"),
    scene("s2", 20, "exact", "a2"),
    scene("s3", 10, "exact", "a3"),
    scene("s4", null, "unknown", "a4"),
  ];
  expect(
    conflicts(
      input([], { scenes, registrations: [order("o1", "s4", "s1", 0)] }),
    ),
  ).toEqual(["o1"]);
  expect(
    conflicts(
      input([event("u", null)], {
        scenes,
        registrations: [order("o1", "s4", "u", 0), order("o2", "u", "s1", 1)],
      }),
    ),
  ).toEqual(["o2"]);
});
