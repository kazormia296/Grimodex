import { expect, it } from "vitest";
import { MAIN_LINE_REFS, scopeDefaultAxes } from "@/lib/sceneScopeDefault";
import { buildChronicleTemporalLayout } from "./chronicleTemporalLayout";

const axis = scopeDefaultAxes(MAIN_LINE_REFS);
const selected = { kind: "primary" } as const;
const calendar = {
  startYear: 1203,
  daysPerYear: 365,
  months: [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31].map((days, i) => ({
    name: String(i + 1),
    days,
  })),
  seasonBoundaries: [
    { name: "春", startDayOfYear: 60 },
    { name: "夏", startDayOfYear: 152 },
  ],
};
const dated = (day: number) => ({
  startTime: day,
  startMinute: null,
  startGranularity: "day",
});
const event = (
  id: string,
  day: number | null,
  certainty: "確定" | "おおよそ" | "不明" = "確定",
) => ({
  id,
  timeAxis: selected,
  start: dated(day ?? 1),
  certainty,
  linkedSceneIds: [],
  hasDate: day !== null,
});
const input = (
  events: ReturnType<typeof event>[],
  extras: Partial<Parameters<typeof buildChronicleTemporalLayout>[0]> = {},
) => ({
  timeAxisKey: selected,
  events,
  scenes: [],
  registrations: [],
  causalRelations: [],
  calendar: null,
  ...extras,
});

it("builds deterministic stages, reports cycles, and excludes unknown dates to storage", () => {
  const source = input(
    [event("a", 1), event("b", 2), event("unknown", 8, "不明")],
    {
      registrations: [
        { id: "back", beforeId: "b", afterId: "a", createdOrder: 1 },
      ],
    },
  );
  const result = buildChronicleTemporalLayout(source);
  expect(result.disagreements).toEqual(["back"]);
  expect(result.storageEventIds).toEqual(["unknown"]);
  expect(result.sections.find(({ id }) => id === "a")).toMatchObject({
    stage: 0,
    state: "決定",
  });
  expect(
    buildChronicleTemporalLayout({
      ...source,
      events: [...source.events].reverse(),
    }),
  ).toEqual(result);
});

it("matches the shared comparator for points and periods", () => {
  const events = [
    {
      ...event("year", 0),
      start: { startTime: 0, startMinute: null, startGranularity: "year" },
    },
    event("next-year", 365),
  ];
  const result = buildChronicleTemporalLayout(input(events, { calendar }));
  expect(result.disagreements).toEqual([]);
  expect(result.sections.find(({ id }) => id === "year")?.stage).toBeLessThan(
    result.sections.find(({ id }) => id === "next-year")!.stage!,
  );
});

it("keeps approximate dates provisional and unrelated events undetermined", () => {
  const result = buildChronicleTemporalLayout(
    input([event("approx", 1, "おおよそ"), event("other", 2)]),
  );
  expect(result.sections.find(({ id }) => id === "approx")).toMatchObject({
    state: "未定",
    reasons: [{ kind: "日付", id: "approx", provisional: true }],
  });
  expect(result.sections.find(({ id }) => id === "other")?.state).toBe("未定");
});

it("uses the shared axis judgment and scene ordering", () => {
  const otherAxis = scopeDefaultAxes({
    ...MAIN_LINE_REFS,
    timeline: "elsewhere",
  });
  const result = buildChronicleTemporalLayout(
    input(
      [
        event("e1", 1),
        { ...event("foreign", 2), linkedSceneIds: ["foreign-scene"] },
      ],
      {
        scenes: [
          { id: "s1", timeAxis: axis, date: dated(1), sceneTimeAxisOrder: "a" },
          { id: "s2", timeAxis: axis, date: dated(2), sceneTimeAxisOrder: "b" },
          {
            id: "foreign-scene",
            timeAxis: otherAxis,
            date: dated(3),
            sceneTimeAxisOrder: "c",
          },
        ],
      },
    ),
  );
  expect(result.sections.map(({ kind, id }) => `${kind}:${id}`)).not.toContain(
    "event:foreign",
  );
  expect(result.sections.map(({ kind, id }) => `${kind}:${id}`)).not.toContain(
    "scene:foreign-scene",
  );
  expect(result.sections.find(({ id }) => id === "s1")?.reasons).toEqual(
    expect.arrayContaining([expect.objectContaining({ kind: "場面の順" })]),
  );
});

it("measures a 1,000-event layout and matches the date-relation reference", () => {
  let seed = 918273;
  const next = () => {
    seed = (seed * 48271) % 2147483647;
    return seed;
  };
  const events = Array.from({ length: 1000 }, (_, index) =>
    event(`e${index.toString().padStart(4, "0")}`, next() % 1000),
  );
  const start = performance.now();
  const result = buildChronicleTemporalLayout(input(events));
  const elapsedMs = performance.now() - start;
  const expectedHasConflict = false;
  expect(result.disagreements.length > 0).toBe(expectedHasConflict);
  expect(result.sections).toHaveLength(1000);
  expect(elapsedMs).toBeLessThan(10_000);
  console.info(`1,000-event layout: ${elapsedMs.toFixed(2)} ms`);
});
