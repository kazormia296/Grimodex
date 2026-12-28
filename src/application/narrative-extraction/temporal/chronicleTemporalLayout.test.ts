import { expect, it } from "vitest";
import { eventSpan } from "@/../electron/shared/readDomain/features/chronicle/chronicleSpan";
import { relationOfSpans } from "@/../electron/shared/readDomain/features/chronicle/chronicleOrder";
import type { ChronicleLayoutEvent } from "./chronicleTemporalLayout";
import { buildChronicleTemporalLayout } from "./chronicleTemporalLayout";
import { MAIN_LINE_REFS, scopeDefaultAxes } from "@/lib/sceneScopeDefault";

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
): ChronicleLayoutEvent => ({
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
  expect(result.sections.find(({ id }) => id === "approx")?.reasons).toEqual([
    expect.objectContaining({ provisional: true }),
  ]);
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

it("measures a 1,000-event layout and matches every date-relation pair", () => {
  let seed = 918273;
  const next = () => {
    seed = (seed * 48271) % 2147483647;
    return seed;
  };
  const granularities = ["day", "month", "year"] as const;
  const events: ChronicleLayoutEvent[] = Array.from(
    { length: 1000 },
    (_, index) => {
      const value = event(
        `e${index.toString().padStart(4, "0")}`,
        next() % 1000,
      );
      return {
        ...value,
        start: {
          ...value.start,
          startGranularity: granularities[next() % granularities.length],
        },
      };
    },
  );
  const start = performance.now();
  const result = buildChronicleTemporalLayout(input(events, { calendar }));
  const elapsedMs = performance.now() - start;
  const expected = new Set<string>();
  for (let i = 0; i < events.length; i++) {
    for (let j = i + 1; j < events.length; j++) {
      const left = events[i];
      const right = events[j];
      const relation = relationOfSpans(
        eventSpan(
          {
            startTime: left.start.startTime,
            startMinute: left.start.startMinute,
            startGranularity: left.start.startGranularity,
            endTime: null,
            endMinute: null,
            endGranularity: "none",
          },
          calendar,
        ),
        eventSpan(
          {
            startTime: right.start.startTime,
            startMinute: right.start.startMinute,
            startGranularity: right.start.startGranularity,
            endTime: null,
            endMinute: null,
            endGranularity: "none",
          },
          calendar,
        ),
        false,
      );
      if (relation === "before") expected.add(`${left.id}|${right.id}`);
      if (relation === "after") expected.add(`${right.id}|${left.id}`);
    }
  }
  const actual = new Set(
    result.sections.flatMap(({ reasons }) =>
      reasons
        .filter(({ kind }) => kind === "日付")
        .map(({ id: pair }) =>
          pair.replace(/^event:/g, "").replace("|event:", "|"),
        ),
    ),
  );
  expect(actual).toEqual(expected);
  expect(result.disagreements).toEqual([]);
  expect(result.sections).toHaveLength(1000);
  expect(elapsedMs).toBeLessThan(10_000);
  console.info(`1,000-event layout: ${elapsedMs.toFixed(2)} ms`);
});
