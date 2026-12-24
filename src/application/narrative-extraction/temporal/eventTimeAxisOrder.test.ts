import { expect, expectTypeOf, it } from "vitest";
import type { ChronicleCalendar } from "@/features/chronicle/chronicleTime";
import type { Binding } from "@/features/editor/sceneMeta/sceneScopeTypes";
import { MAIN_LINE_REFS, scopeDefaultAxes } from "@/lib/sceneScopeDefault";
import { eventTimeAxisOrder } from "./eventTimeAxisOrder";

const calendar: ChronicleCalendar = {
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
const main = scopeDefaultAxes(MAIN_LINE_REFS);
const scenes = new Map<string, Binding["queryIdentity"]>([
  ["a", main],
  ["b", main],
]);
function event(
  startTime: number | null,
  startGranularity = "day",
  startMinute: number | null = null,
) {
  return {
    startTime,
    startGranularity,
    startMinute,
    dateOrigin: "authored" as const,
    linkedSceneIds: ["a"],
  };
}
const march = event(59);
const june = event(151);
const ten = event(151, "time", 600);
const year = event(0, "year");
const spring = event(100, "season");
const linked = { ...march, linkedSceneIds: ["a", "b"] };
const borrowed = (kind: string) => ({ kind, marks: ["borrowed-time-axis"] });
const unknown = { kind: "undetermined", marks: [] };
const before = borrowed("before");

it.each([
  ["before", march, june, ["borrowed-time-axis", "provisional-date"]],
  ["after", june, march, ["borrowed-time-axis", "provisional-date"]],
  ["same-instant", ten, ten, ["borrowed-time-axis", "provisional-date"]],
  ["same-day", june, june, ["borrowed-time-axis", "provisional-date"]],
  ["undetermined", ten, june, []],
] as const)(
  "reports the marks for a provisional start when the order is %s",
  (kind, left, right, marks) => {
    const provisional = { ...right, dateOrigin: "provisional" as const };
    expect(eventTimeAxisOrder(left, provisional, scenes, calendar)).toEqual({
      kind,
      marks,
    });
  },
);

it.each([
  ["identical minutes", ten, ten, borrowed("same-instant")],
  [
    "same day regardless of residual minutes",
    june,
    event(151, "day", 600),
    borrowed("same-day"),
  ],
  ["day containing a time", june, ten, unknown],
  ["year containing June", year, event(151, "month"), unknown],
  ["February of the next year", year, event(396, "month"), before],
  ["time on the next day", june, event(152, "time", 600), before],
  ["missing start", event(null), june, unknown],
  ["no granularity", event(0, "none"), june, unknown],
  ["same year", year, event(200, "year"), unknown],
  ["same month", event(151, "month"), event(172, "month"), unknown],
  [
    "missing minute means midnight",
    event(151, "time"),
    event(151, "time", 0),
    borrowed("same-instant"),
  ],
  ["spring before summer", spring, event(200, "season"), before],
  ["spring within the year", spring, year, unknown],
  ["day in spring", spring, june, unknown],
  ["adjacent minutes", ten, event(151, "time", 601), before],
  ["year before next January first", year, event(365), before],
  ["day before next midnight", june, event(152, "time", 0), before],
  [
    "10:01 after 10:00 on the same day",
    event(151, "time", 601),
    ten,
    borrowed("after"),
  ],
  [
    "midnight after the previous whole day",
    event(152, "time", 0),
    june,
    borrowed("after"),
  ],
] as const)("compares start spans: %s", (_, left, right, result) => {
  expect(eventTimeAxisOrder(left, right, scenes, calendar)).toEqual(result);
});
it("keeps a whole month when it is compared with its last day", () => {
  const lastDayOfJune = event(180);
  expect(
    eventTimeAxisOrder(event(151, "month"), lastDayOfJune, scenes, calendar),
  ).toEqual(unknown);
  expect(
    eventTimeAxisOrder(lastDayOfJune, event(151, "month"), scenes, calendar),
  ).toEqual(unknown);
});

const war = { ...march, endTime: 272, endMinute: null, endGranularity: "day" };
it("orders a war by its start whether it ends before or after the wedding", () => {
  const shorter = { ...war, endTime: 120 };
  for (const period of [war, shorter])
    expect(eventTimeAxisOrder(period, june, scenes, calendar)).toEqual(before);
});
it("ignores the presence of an end", () => {
  expect(eventTimeAxisOrder(war, june, scenes, calendar)).toEqual(
    eventTimeAxisOrder(march, june, scenes, calendar),
  );
});
it.each([
  ["unknown", "exact"],
  ["exact", "unknown"],
])("compares %s and %s precision", (left, right) => {
  const first = { ...march, precision: left };
  const second = { ...june, precision: right };
  expect(eventTimeAxisOrder(first, second, scenes, calendar)).toEqual(before);
});
it("marks provisional dates on either side only for comparable starts", () => {
  const provisional = { ...march, dateOrigin: "provisional" as const };
  const marks = ["borrowed-time-axis", "provisional-date"];
  expect(eventTimeAxisOrder(provisional, june, scenes, calendar)).toEqual({
    kind: "before",
    marks,
  });
  expect(eventTimeAxisOrder(june, provisional, scenes, calendar)).toEqual({
    kind: "after",
    marks,
  });
  expect(eventTimeAxisOrder(provisional, year, scenes, calendar)).toEqual(
    unknown,
  );
  expect(eventTimeAxisOrder(march, june, scenes, calendar)).toEqual(before);
});
it("borrows a common axis from every linked scene", () => {
  expect(eventTimeAxisOrder(linked, june, scenes, calendar)).toEqual(before);
});
it("requires all linked scenes to resolve", () => {
  const unresolved = new Map(scenes);
  unresolved.set("b", {
    ...main,
    timeline: { kind: "unresolved", reason: "unset" },
  });
  expect(eventTimeAxisOrder(linked, june, unresolved, calendar)).toEqual(
    unknown,
  );
  unresolved.delete("b");
  expect(eventTimeAxisOrder(linked, june, unresolved, calendar)).toEqual(
    unknown,
  );
  expect(eventTimeAxisOrder(linked, june, scenes, calendar)).toEqual(before);
});
it("does not favor either of two conflicting links", () => {
  const mixed = new Map(scenes);
  mixed.set("b", scopeDefaultAxes({ ...MAIN_LINE_REFS, timeline: "other" }));
  for (const linkedSceneIds of [
    ["a", "b"],
    ["b", "a"],
  ]) {
    expect(
      eventTimeAxisOrder({ ...march, linkedSceneIds }, june, mixed, calendar),
    ).toEqual(unknown);
  }
  expect(eventTimeAxisOrder(linked, june, scenes, calendar)).toEqual(before);
});
it("needs at least one scene link", () => {
  expect(
    eventTimeAxisOrder(
      { ...march, linkedSceneIds: [] },
      june,
      scenes,
      calendar,
    ),
  ).toEqual(unknown);
  expect(eventTimeAxisOrder(march, june, scenes, calendar)).toEqual(before);
});
it.each(["timeline", "worldline", "narrativeLayer"])(
  "requires matching %s across events",
  (axis) => {
    const mixed = new Map(scenes);
    mixed.set("b", scopeDefaultAxes({ ...MAIN_LINE_REFS, [axis]: "other" }));
    const other = { ...march, linkedSceneIds: ["b"] };
    expect(eventTimeAxisOrder(other, june, mixed, calendar)).toEqual(unknown);
    expect(
      eventTimeAxisOrder(
        other,
        { ...june, linkedSceneIds: ["b"] },
        mixed,
        calendar,
      ),
    ).toEqual(before);
  },
);
it("compares days but not calendar periods without a calendar", () => {
  expect(eventTimeAxisOrder(year, event(200, "month"), scenes, null)).toEqual(
    unknown,
  );
  expect(eventTimeAxisOrder(spring, event(200), scenes, null)).toEqual(unknown);
  expect(eventTimeAxisOrder(event(0), event(200), scenes, null)).toEqual(
    before,
  );
});
it("does not compare a month without a calendar by its saved day", () => {
  expect(
    eventTimeAxisOrder(event(59, "month"), event(200), scenes, null),
  ).toEqual(unknown);
  expect(
    eventTimeAxisOrder(event(200), event(59, "month"), scenes, null),
  ).toEqual(unknown);
});
it.each([
  ["year", 0, 365, 0],
  ["season", 100, 200, 365],
  ["month", 0, 40, 365],
] as const)(
  "does not substitute saved days for an undefined %s",
  (unit, a, b, daysPerYear) => {
    expect(
      eventTimeAxisOrder(event(a, unit), event(b, unit), scenes, {
        daysPerYear,
        seasonBoundaries: [],
      }),
    ).toEqual(unknown);
  },
);
it("marks every borrowed relation and nothing else", () => {
  for (const [left, right, kind] of [
    [march, june, "before"],
    [june, march, "after"],
    [ten, ten, "same-instant"],
    [june, june, "same-day"],
  ] as const) {
    expect(eventTimeAxisOrder(left, right, scenes, calendar)).toEqual(
      borrowed(kind),
    );
  }
  expect(eventTimeAxisOrder(ten, june, scenes, calendar)).toEqual(unknown);
});
it("returns only the relation and provenance marks", () => {
  type Result = ReturnType<typeof eventTimeAxisOrder>;
  expectTypeOf<keyof Result>().toEqualTypeOf<"kind" | "marks">();
  expectTypeOf<Result["kind"]>().toEqualTypeOf<
    "before" | "after" | "same-instant" | "same-day" | "undetermined"
  >();
  expectTypeOf<Result["marks"][number]>().toEqualTypeOf<
    "borrowed-time-axis" | "provisional-date"
  >();
});
