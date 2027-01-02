import { expect, it } from "vitest";
import { eventSpan } from "@/../electron/shared/readDomain/features/chronicle/chronicleSpan";
import { relationOfSpans } from "@/../electron/shared/readDomain/features/chronicle/chronicleOrder";
import type {
  ChronicleLayoutEvent,
  ChronicleLayoutScene,
  ChronicleTemporalLayoutInput,
  ChronicleTemporalLayoutResult,
} from "./chronicleTemporalLayout";
import { toChronicleLayoutScene } from "./sceneTemporalAdapter";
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

it("rejects only cycle-closing edges in registration, scene and causal order", () => {
  const source = input([event("x", null), event("y", 9, "おおよそ")], {
    scenes: [scene("s1", 1, "unknown", "a"), scene("s2", 1, "unknown", "b")],
    registrations: [
      { id: "later", beforeId: "s1", afterId: "x", createdOrder: 3 },
      { id: "first", beforeId: "x", afterId: "s1", createdOrder: 1 },
      { id: "second", beforeId: "s2", afterId: "y", createdOrder: 2 },
    ],
    causalRelations: [{ causeEventId: "y", resultEventId: "x" }],
  });
  const result = buildChronicleTemporalLayout(source);
  expect(result.disagreements).toEqual(["causal:y:x", "later"]);
  expect(result.sections.find(({ id }) => id === "y")).toMatchObject({
    stage: 3,
    earliestStage: 3,
    latestStage: 3,
  });
  expect(
    buildChronicleTemporalLayout({
      ...source,
      registrations: [...source.registrations].reverse(),
      scenes: [...source.scenes].reverse(),
    }),
  ).toEqual(result);
});

it("keeps disconnected undated and unknown events only in storage", () => {
  const result = buildChronicleTemporalLayout(
    input([event("undated", null), event("unknown", 2, "不明")]),
  );
  expect(result.storageEventIds).toEqual(["undated", "unknown"]);
  expect(result.sections).toEqual([]);
});

it("moves a source next to its earliest successor without narrowing its band", () => {
  const result = buildChronicleTemporalLayout(
    input([event("a", 1), event("b", 2), event("c", 3), event("x", null)], {
      registrations: [
        { id: "xc", beforeId: "x", afterId: "c", createdOrder: 1 },
      ],
    }),
  );
  expect(result.sections.find(({ id }) => id === "c")?.stage).toBe(2);
  expect(result.sections.find(({ id }) => id === "x")).toMatchObject({
    stage: 1,
    earliestStage: 0,
    latestStage: 1,
  });
});

it("uses only exact scene dates as evidence", () => {
  const result = buildChronicleTemporalLayout(
    input([event("a", 1)], {
      scenes: [
        scene("b", 2, "exact"),
        scene("c", 3, "approx"),
        scene("d", 4, "unknown"),
      ],
    }),
  );
  const reasons = (key: string) =>
    result.sections.find(({ id }) => id === key)?.reasons;
  expect(reasons("b")).toEqual([{ kind: "日付", id: "event:a|scene:b" }]);
  expect(reasons("c")).toEqual([{ kind: "日付", id: "c", provisional: true }]);
  expect(reasons("d")).toEqual([]);
});

it("narrows isolated approximate bands without adding before or after pairs", () => {
  const result = buildChronicleTemporalLayout(
    input(
      [event("a", 1), event("b", 2), event("c", 3), event("x", 2, "おおよそ")],
      {
        scenes: [scene("y", 2, "approx")],
      },
    ),
  );
  for (const key of ["x", "y"]) {
    expect(result.sections.find(({ id }) => id === key)).toMatchObject({
      state: "未定",
      stage: 1,
      earliestStage: 1,
      latestStage: 1,
      reasons: [{ kind: "日付", id: key, provisional: true }],
    });
  }
});

it("carries scene order through a drawn event and leaves touch links unconnected", () => {
  const scenes = [
    scene("p", 1, "exact", "a"),
    scene("s", 2, "exact", "b"),
    scene("n", 3, "exact", "c"),
  ];
  const drawn = {
    ...event("e", null),
    linkedSceneIds: ["s"],
    sceneBindings: [{ sceneId: "s", kind: "draw" as const }],
  };
  const touched = {
    ...drawn,
    sceneBindings: [{ sceneId: "s", kind: "touch" as const }],
  };
  const unclassified = {
    ...drawn,
    sceneBindings: [{ sceneId: "s", kind: "unclassified" as const }],
  };
  const result = buildChronicleTemporalLayout(input([drawn], { scenes }));
  const touchResult = buildChronicleTemporalLayout(
    input([touched], { scenes }),
  );
  const unclassifiedResult = buildChronicleTemporalLayout(
    input([unclassified], { scenes }),
  );
  expect(
    Object.fromEntries(result.sections.map(({ id, stage }) => [id, stage])),
  ).toEqual({
    e: 1,
    n: 2,
    p: 0,
    s: 1,
  });
  expect(result.sections.find(({ id }) => id === "e")?.reasons).toEqual([
    { kind: "間に起きる", id: "during:event:e:scene:s" },
  ]);
  expect(touchResult.storageEventIds).toEqual(["e"]);
  expect(touchResult.sections.some(({ id }) => id === "e")).toBe(false);
  expect(unclassifiedResult.storageEventIds).toEqual(["e"]);
  expect(unclassifiedResult.sections.some(({ id }) => id === "e")).toBe(false);
  expect(
    unclassifiedResult.sections
      .find(({ id }) => id === "s")
      ?.reasons.some(({ kind }) => kind === "間に起きる"),
  ).toBe(false);
});

it("rejects cyclic carried edges and deduplicates identical carried lines", () => {
  const drawn = {
    ...event("e", null),
    linkedSceneIds: ["s"],
    sceneBindings: [
      { sceneId: "s", kind: "draw" as const },
      { sceneId: "s", kind: "draw" as const },
    ],
  };
  const result = buildChronicleTemporalLayout(
    input([drawn], {
      scenes: [scene("p", 1, "exact", "a"), scene("s", 2, "exact", "b")],
      registrations: [
        { id: "e-p", beforeId: "e", afterId: "p", createdOrder: 0 },
        { id: "p-s", beforeId: "p", afterId: "s", createdOrder: 1 },
      ],
    }),
  );
  expect(result.disagreements).toEqual(["during:event:e:scene:s"]);
  expect(result.sections.find(({ id }) => id === "e")?.reasons).toEqual(
    expect.arrayContaining([
      { kind: "登録", id: "event:e|scene:p" },
      { kind: "間に起きる", id: "during:event:e:scene:s" },
    ]),
  );
});

it("keeps undated scenes visible without adding them to the graph", () => {
  const result = buildChronicleTemporalLayout(
    input([event("before", 1), event("after", 3)], {
      scenes: [
        scene("dated", 2, "exact", "b"),
        scene("undated-later", null, "unknown", "c"),
        scene("undated-earlier", null, "unknown", "a"),
        scene("unset", null, "unknown"),
      ],
    }),
  );
  expect(result.sections.map(({ id }) => id)).toContain("undated-later");
  expect(result.sections.map(({ id }) => id)).toContain("undated-earlier");
  expect(result.sections.map(({ id }) => id)).toContain("unset");
  expect(
    result.sections.filter(({ kind }) => kind === "scene").map(({ id }) => id),
  ).toEqual(["dated", "undated-earlier", "undated-later", "unset"]);
  expect(result.sections.find(({ id }) => id === "dated")?.stage).toBe(1);
  expect(
    result.sections.find(({ id }) => id === "undated-earlier"),
  ).toMatchObject({
    stage: 3,
    reasons: [],
    state: "未定",
  });
  expect(result.sections.flatMap(({ reasons }) => reasons)).not.toContainEqual(
    expect.objectContaining({ kind: "場面の順" }),
  );
});

it("connects dated scenes across a missing date", () => {
  const result = buildChronicleTemporalLayout(
    input([], {
      scenes: [
        scene("s3", 1, "exact", "c"),
        scene("s2", null, "exact", "b"),
        scene("s1", 1, "exact", "a"),
      ],
    }),
  );
  expect(result.sections.map(({ id, stage }) => [id, stage])).toEqual([
    ["s1", 0],
    ["s3", 1],
    ["s2", 2],
  ]);
  expect(result.sections[0].reasons).toEqual([
    { kind: "場面の順", id: "s1|s3" },
  ]);
});

it("orders an unset scene together with explicit primary scenes", () => {
  const unset = { kind: "unresolved", reason: "author-unset" } as const;
  const result = buildChronicleTemporalLayout(
    input([], {
      scenes: [
        scene("s1", 1, "unknown", "a", {
          timeline: unset,
          worldline: unset,
          narrativeLayer: unset,
        }),
        scene("s2", 1, "unknown", "b"),
      ],
    }),
  );
  expect(result.sections[1].reasons).toEqual([
    { kind: "場面の順", id: "s1|s2" },
  ]);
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

it("uses the displayed stage of shifted anchors for approximate date bands", () => {
  const result = buildChronicleTemporalLayout(
    input(
      [
        event("a", 1),
        event("u0", null),
        event("u1", null),
        event("u2", null),
        event("u3", null),
        event("u4", null),
        event("z", null),
        event("x", 10, "おおよそ"),
      ],
      {
        registrations: [
          { id: "u0-u1", beforeId: "u0", afterId: "u1", createdOrder: 0 },
          { id: "u1-u2", beforeId: "u1", afterId: "u2", createdOrder: 1 },
          { id: "u2-u3", beforeId: "u2", afterId: "u3", createdOrder: 2 },
          { id: "u3-u4", beforeId: "u3", afterId: "u4", createdOrder: 3 },
          { id: "u4-z", beforeId: "u4", afterId: "z", createdOrder: 4 },
          { id: "a-z", beforeId: "a", afterId: "z", createdOrder: 5 },
        ],
        calendar,
      },
    ),
  );
  const a = result.sections.find(({ id }) => id === "a")!;
  const x = result.sections.find(({ id }) => id === "x")!;
  expect(x.earliestStage).toBeGreaterThan(a.stage!);
});

it("keeps the later bound of approximate date bands at the anchor's latest stage", () => {
  const result = buildChronicleTemporalLayout(
    input(
      [
        event("a", 1),
        event("c", 5),
        event("p", null),
        event("q", null),
        event("r", null),
        event("x", 3, "おおよそ"),
      ],
      {
        registrations: [
          { id: "p-q", beforeId: "p", afterId: "q", createdOrder: 0 },
          { id: "q-r", beforeId: "q", afterId: "r", createdOrder: 1 },
        ],
        calendar,
      },
    ),
  );
  const x = result.sections.find(({ id }) => id === "x")!;
  expect(x).toMatchObject({ earliestStage: 1, latestStage: 1, stage: 1 });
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
          scene("s1", 1, "exact", "a"),
          scene("s2", 2, "exact", "b"),
          scene("foreign-scene", 3, "exact", "c", otherAxis),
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
  checkDatePairs(input(events, { calendar }), result);
  expect(result.disagreements).toEqual([]);
  expect(result.sections).toHaveLength(1000);
  expect(elapsedMs).toBeLessThan(10_000);
  console.info(`1,000-event layout: ${elapsedMs.toFixed(2)} ms`);
});

function checkDatePairs(
  source: ChronicleTemporalLayoutInput,
  result: ChronicleTemporalLayoutResult,
) {
  const stages = new Map(
    result.sections.map(({ kind, id, stage }) => [`${kind}:${id}`, stage]),
  );
  const rows = [
    ...source.events.map(({ id, start, hasDate, certainty }) => ({
      key: `event:${id}`,
      date: hasDate ? start : null,
      certainty,
    })),
    ...source.scenes.map(({ id, date, certainty }) => ({
      key: `scene:${id}`,
      date,
      certainty,
    })),
  ].map(({ key, date, certainty }) => ({
    key,
    span:
      date && certainty === "確定"
        ? eventSpan(
            { ...date, endTime: null, endMinute: null, endGranularity: "none" },
            source.calendar,
          )
        : null,
  }));
  const expected = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const relation = relationOfSpans(rows[i].span, rows[j].span, false);
      if (relation !== "before" && relation !== "after") continue;
      const before = rows[relation === "before" ? i : j].key;
      const after = rows[relation === "before" ? j : i].key;
      const a = stages.get(before);
      const b = stages.get(after);
      if (a == null || b == null || a >= b)
        throw new Error(`${before} (${a}) !< ${after} (${b})`);
      expected.add(`${before}|${after}`);
    }
  }
  const actual = new Set<string>();
  for (const section of result.sections) {
    for (const reason of section.reasons) {
      if (reason.kind === "日付" && !reason.provisional) actual.add(reason.id);
    }
  }
  expect(actual).toEqual(expected);
  console.info(`Strict date pairs: ${expected.size}`);
}

function mixedInput() {
  const events = Array.from({ length: 900 }, (_, i) =>
    event(`e${i}`, i % 800, i < 800 ? "確定" : i < 850 ? "おおよそ" : "不明"),
  );
  const scenes = Array.from({ length: 100 }, (_, i) =>
    scene(
      `s${i}`,
      i * 8,
      i % 2 === 0 ? "exact" : i % 4 === 1 ? "approx" : "unknown",
      `a${String(i).padStart(2, "0")}`,
    ),
  );
  const registrations = Array.from({ length: 50 }, (_, i) => ({
    id: `r${i}`,
    beforeId: `e${i}`,
    afterId: `e${850 + i}`,
    createdOrder: i,
  }));
  const causalRelations = Array.from({ length: 50 }, (_, i) => ({
    causeEventId: `e${850 + i}`,
    resultEventId: `e${i + 2}`,
  }));
  return input(events, { calendar, scenes, registrations, causalRelations });
}

it("matches all date pairs and stages for 1,000 mixed events and scenes", () => {
  const source = mixedInput();
  const result = buildChronicleTemporalLayout(source);
  expect(result.sections).toHaveLength(1000);
  expect(result.disagreements).toEqual([]);
  checkDatePairs(source, result);
  const stages = new Map(result.sections.map(({ id, stage }) => [id, stage!]));
  for (const { beforeId, afterId } of source.registrations)
    expect(stages.get(beforeId)).toBeLessThan(stages.get(afterId)!);
  for (const { causeEventId, resultEventId } of source.causalRelations)
    expect(stages.get(causeEventId)).toBeLessThan(stages.get(resultEventId)!);
  for (let i = 1; i < source.scenes.length; i++)
    expect(stages.get(`s${i - 1}`)).toBeLessThan(stages.get(`s${i}`)!);
});

// 混んだ機械では壁時計が順番待ちの分だけ伸びるので、使った CPU 時間で上限を見る。
// 試験の上限は固まった時にだけ切れる長さにする。
it("measures the 1,000-node mixed layout separately", () => {
  const source = mixedInput();
  const start = process.cpuUsage();
  const result = buildChronicleTemporalLayout(source);
  const { user, system } = process.cpuUsage(start);
  const cpuMs = (user + system) / 1_000;
  expect(result.sections).toHaveLength(1000);
  expect(cpuMs).toBeLessThan(10_000);
  console.info(`1,000-node mixed layout: ${cpuMs.toFixed(2)} ms CPU`);
}, 120_000);
