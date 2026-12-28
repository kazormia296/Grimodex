import { expect, it } from "vitest";
import { buildExtractionCalendarSnapshot } from "@/features/chronicle/calendar/extractionCalendarSnapshot";
import {
  buildTemporalConstraintGraph,
  verifyTemporalConstraintGraph,
  type TemporalConstraintGraph,
} from "@/features/narrative-extraction/temporal/graph";
import { solveTemporalGraph } from "@/features/narrative-extraction/temporal/solver/solveTemporalGraph";
import { MAIN_LINE_REFS, scopeDefaultAxes } from "@/lib/sceneScopeDefault";
import {
  buildAuthorOrderGraphs,
  type AuthorOrderGraphsInput,
  type AuthorOrderPair,
} from "./authorOrderGraphs";
import { semanticFingerprint } from "./domainAdapterHelpers";
import type { EventTemporalDomainRow } from "./eventTemporalAdapter";

const main = scopeDefaultAxes(MAIN_LINE_REFS);
const alternate = scopeDefaultAxes({ ...MAIN_LINE_REFS, timeline: "A" });
const unspecified = { ...main, timeline: { kind: "any" } } as const;
const primary = { kind: "primary" } as const;
const axisA = {
  kind: "alternate",
  key: "A:worldline%3Aprime:layer%3Amanuscript",
} as const;
const chronicleCalendar = {
  startYear: 1,
  daysPerYear: 360,
  months: Array.from({ length: 12 }, (_, i) => ({
    name: String(i + 1),
    days: 30,
  })),
  seasonBoundaries: [],
};
const built = await buildExtractionCalendarSnapshot({
  ...chronicleCalendar,
  version: 1,
  months: JSON.stringify(chronicleCalendar.months),
  seasonBoundaries: "[]",
  eras: "[]",
  weekdayNames: "[]",
  weekdayStartIndex: 0,
  leapRule: '{"kind":"none"}',
  reform: "null",
  timezone: "null",
  lunarTzMinutes: 0,
});
if (!built.ok) throw new Error(JSON.stringify(built.diagnostics));
const calendar = built.snapshot;
const adapterCalendar = {
  calendarRef: calendar.calendarRef,
  calendarDigest: calendar.digest,
};
const metadata = {
  projectId: "project",
  version: 1,
  updatedAt: "2026-08-10T01:02:03.000Z",
};
type Scene = AuthorOrderGraphsInput["scenes"][number];

function scene(
  sceneId: string,
  queryIdentity: Scene["queryIdentity"],
  storyTimeOrder: string | null,
  day: number | null = null,
): Scene {
  return {
    ...metadata,
    sceneId,
    documentRef: `D${sceneId}`,
    queryIdentity,
    storyTimeOrder,
    chronicleStartTime: day,
    chronicleStartMinute: null,
    chronicleStartGranularity: day === null ? "none" : "day",
    chronicleEndTime: null,
    chronicleEndMinute: null,
    chronicleEndGranularity: "none",
    chroniclePrecision: "exact",
  };
}

function event(
  eventId: string,
  linkedSceneIds: string[],
  startTime: number | null = null,
  endTime: number | null = null,
): EventTemporalDomainRow {
  return {
    ...metadata,
    eventId,
    narrativeEventId: eventId,
    linkedSceneIds,
    dateOrigin: "authored",
    ordinal: "a",
    startTime,
    startMinute: null,
    startGranularity: startTime === null ? "none" : "day",
    endTime,
    endMinute: null,
    endGranularity: endTime === null ? "none" : "day",
    precision: "exact",
  };
}

const s = (sceneId: string) => ({ kind: "scene", sceneId }) as const;
const e = (eventId: string) => ({ kind: "event", eventId }) as const;
function pair(
  orderId: string,
  before: AuthorOrderPair["before"],
  after: AuthorOrderPair["after"],
): AuthorOrderPair {
  return { orderId, before, after };
}
const scenes = [
  scene("S1", main, "a"),
  scene("S2", main, "b"),
  scene("S3", alternate, "a"),
  scene("S4", alternate, "b"),
];
const events = [
  event("E1", ["S3"], 10, 12),
  event("E2", ["S4"]),
  event("E4", ["S1"]),
];
const a = pair("P_a", s("S1"), s("S2"));
const b = pair("P_b", e("E1"), e("E2"));
const c = pair("P_c", s("S1"), e("E1"));
const d = pair("P_d", e("E4"), s("S3"));
const story = pair("story", s("S3"), s("S4"));
const points = [event("EA", ["S3"], 11), event("EB", ["S4"], 9)];
const order = pair("order", e("EA"), e("EB"));
const fixture: AuthorOrderGraphsInput = {
  projectId: metadata.projectId,
  calendar,
  adapterCalendar,
  chronicleCalendar,
  scenes,
  events,
  pairs: [d, c, b, a],
};

async function compute(input: Partial<AuthorOrderGraphsInput> = {}) {
  const result = await buildAuthorOrderGraphs({ ...fixture, ...input });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result;
}

function relations(graph: TemporalConstraintGraph) {
  return graph.constraints.filter(
    (item) =>
      item.kind === "interval-relation" && item.id.startsWith("author-order:"),
  );
}

it("keeps only the registered relations on each shared axis", async () => {
  const { axes, results, undetermined } = await compute();
  expect(axes.map(({ timeline }) => timeline)).toEqual([axisA, primary]);
  expect(axes.map(({ graph }) => relations(graph).map(({ id }) => id))).toEqual(
    [[], ["author-order:P_a"]],
  );
  expect(results).toEqual([
    { orderId: "P_a", timeline: primary, basis: "story-order", kind: "before" },
    { orderId: "P_b", timeline: axisA, basis: "none", kind: "undetermined" },
  ]);
  expect(undetermined).toEqual([
    { orderId: "P_c", reason: "cross-axis" },
    { orderId: "P_d", reason: "cross-axis" },
  ]);
});

it("omits nodes and constraints used only by unresolved pairs", async () => {
  const { axes } = await compute();
  expect(axes.flatMap(({ graph }) => graph.nodes.map(({ id }) => id))).toEqual([
    "tn:event:E1",
    "tn:event:E2",
    "tn:scene:S1",
    "tn:scene:S2",
  ]);
  const ids = axes.flatMap(({ graph }) =>
    graph.constraints.map(({ id }) => id),
  );
  expect(ids).not.toContain("author-order:P_c");
  expect(ids).not.toContain("author-order:P_d");
});

it("uses only fully unresolved or absent scene axes as the main line", async () => {
  const unknown = {
    timeline: { kind: "unresolved", reason: "legacy-axis-unknown" },
    worldline: { kind: "unresolved", reason: "legacy-axis-unknown" },
    narrativeLayer: { kind: "unresolved", reason: "legacy-axis-unknown" },
  } as const;
  const partial = { ...unknown, worldline: { kind: "any" } } as const;
  const result = await compute({
    scenes: [
      ...scenes,
      scene("unknown", unknown, "c"),
      scene("partial", partial, "d"),
    ],
    events: [
      event("empty", []),
      event("mixed", ["S1", "S3"]),
      event("discarded-only", ["absent"]),
    ],
    pairs: [
      pair("a", s("unknown"), s("S1")),
      pair("b", e("empty"), s("S1")),
      pair("c", s("S1"), e("mixed")),
      pair("d", s("partial"), s("S1")),
      pair("e", e("discarded-only"), s("S1")),
    ],
  });
  expect(result.undetermined).toEqual([
    { orderId: "c", reason: "no-axis" },
    { orderId: "d", reason: "no-axis" },
  ]);
  expect(result.axes.map(({ timeline }) => timeline)).toEqual([primary]);
  expect(result.results).toEqual([
    { orderId: "a", timeline: primary, basis: "story-order", kind: "after" },
    { orderId: "b", timeline: primary, basis: "none", kind: "undetermined" },
    { orderId: "e", timeline: primary, basis: "none", kind: "undetermined" },
  ]);
});

it("treats discarded-only links as primary but keeps present links authoritative", async () => {
  const result = await compute({
    scenes: [scene("S1", main, "a", 2), ...scenes.slice(1)],
    events: [
      event("discarded-only", ["discarded"], 1),
      event("mixed", ["S3", "discarded"], 1),
    ],
    pairs: [
      pair("discarded-only", e("discarded-only"), s("S1")),
      pair("mixed", e("mixed"), s("S1")),
    ],
  });
  expect(result.results).toEqual([
    {
      orderId: "discarded-only",
      timeline: primary,
      basis: "dates",
      kind: "before",
    },
  ]);
  expect(result.undetermined).toEqual([
    { orderId: "mixed", reason: "cross-axis" },
  ]);
});

it("treats events linked only to unset-axis scenes as primary", async () => {
  const unsetIdentity = {
    timeline: { kind: "unresolved", reason: "author-unset" },
    worldline: { kind: "unresolved", reason: "author-unset" },
    narrativeLayer: { kind: "unresolved", reason: "author-unset" },
  } as const;
  const unset = scene("unset", unsetIdentity, "c");
  const unsetOnly = event("unset-only", ["unset"]);
  const both = event("both", ["S1", "unset"]);
  const result = await compute({
    scenes: [...scenes, unset],
    events: [unsetOnly, both],
    pairs: [
      pair("unset-scene", s("S1"), s("unset")),
      pair("unset-event", e("unset-only"), s("S1")),
      pair("both-scenes", e("both"), s("S1")),
    ],
  });
  expect(result.undetermined).toEqual([]);
  expect(
    result.results.map(({ orderId, timeline }) => [orderId, timeline]),
  ).toEqual([
    ["both-scenes", primary],
    ["unset-event", primary],
    ["unset-scene", primary],
  ]);
});

it.each([
  [
    "scene",
    { scenes: [...scenes, scenes[0]] },
    "TEMPORAL_GRAPH_DUPLICATE_NODE_ID",
  ],
  [
    "event",
    { events: [...events, events[0]] },
    "TEMPORAL_GRAPH_DUPLICATE_NODE_ID",
  ],
  ["order", { pairs: [a, a] }, "TEMPORAL_GRAPH_DUPLICATE_CONSTRAINT_ID"],
] as const)(
  "rejects duplicate %s identifiers before building any axis",
  async (_, overrides, code) => {
    const result = await buildAuthorOrderGraphs({ ...fixture, ...overrides });
    expect(result).toMatchObject({ ok: false, diagnostics: [{ code }] });
    expect(result).not.toHaveProperty("axes");
  },
);

it("isolates a missing event from valid orders", async () => {
  const result = await compute({
    pairs: [a, pair("deleted", e("gone"), s("S1"))],
  });
  expect(result.undetermined).toEqual([
    { orderId: "deleted", reason: "missing-end" },
  ]);
  expect(result.results.map(({ orderId }) => orderId)).toEqual(["P_a"]);
});

it("does not encode an order id when an endpoint is missing", async () => {
  const result = await compute({
    pairs: [a, pair("\ud800", s("gone"), s("S1"))],
  });
  expect(result.undetermined).toEqual([
    { orderId: "\ud800", reason: "missing-end" },
  ]);
  expect(result.results.map(({ orderId }) => orderId)).toEqual(["P_a"]);
});

it("checks the axis on both sides of each pair", async () => {
  const result = await compute({
    pairs: [
      pair("left", s("S3"), s("S1")),
      pair("right", s("S1"), s("S3")),
      story,
    ],
  });
  expect(result.undetermined).toEqual([
    { orderId: "left", reason: "cross-axis" },
    { orderId: "right", reason: "cross-axis" },
  ]);
  expect(result.results).toEqual([
    { orderId: "story", timeline: axisA, basis: "story-order", kind: "before" },
  ]);
});

it("returns frozen empty lists for an unambiguous scene order", async () => {
  const result = await compute({ pairs: [a], events: [] });
  expect(result.undetermined).toEqual([]);
  expect(result.annotations).toEqual([]);
  for (const item of [
    result,
    result.undetermined,
    result.annotations,
    result.results[0],
    result.axes[0],
  ]) {
    expect(Object.isFrozen(item)).toBe(true);
  }
  expect(Object.isFrozen(scenes[0])).toBe(false);
});

it("seals each graph with coverage for exactly its scene nodes", async () => {
  const { axes } = await compute();
  expect(axes.map(({ graph }) => graph.coverage.documentRefs)).toEqual([
    [],
    ["DS1", "DS2"],
  ]);
  for (const { graph, timeline } of axes) {
    expect(graph.timeline).toEqual(timeline);
    expect(
      graph.nodes.every((node) => node.timeline.kind === timeline.kind),
    ).toBe(true);
    const refs = graph.nodes.flatMap(({ subject }) =>
      subject.kind === "scene" ? [subject.documentRef] : [],
    );
    expect(graph.coverage.documentRefs).toEqual([...new Set(refs)].sort());
    expect(await verifyTemporalConstraintGraph(graph)).toMatchObject({
      ok: true,
      graph: { digest: graph.digest },
    });
  }
});

it("recomputes a saved pair from current scope without changing it", async () => {
  const saved = { ...c, savedMark: "undetermined" as const };
  const original = structuredClone(saved);
  for (const [queryIdentity, reason] of [
    [main, "cross-axis"],
    [alternate, null],
    [unspecified, "no-axis"],
    [alternate, null],
  ] as const) {
    const result = await compute({
      pairs: [saved],
      scenes: [{ ...scenes[0], queryIdentity }, ...scenes.slice(1)],
    });
    expect(saved).toEqual(original);
    expect(Object.isFrozen(saved)).toBe(false);
    if (reason) {
      expect(result.axes).toEqual([]);
      expect(result.undetermined).toEqual([{ orderId: "P_c", reason }]);
    } else {
      expect(result.undetermined).toEqual([]);
      expect(result.axes.map(({ timeline }) => timeline)).toEqual([axisA]);
      expect(relations(result.axes[0].graph)).toEqual([
        expect.objectContaining({ id: "author-order:P_c" }),
      ]);
    }
  }
});

it("compares interval starts without propagating the interval end", async () => {
  const war = event("war", [], 10, 12);
  const death = event("death", [], 11);
  const result = await compute({
    events: [war, death],
    pairs: [pair("war-before-death", e("war"), e("death"))],
  });
  expect(result.undetermined).toEqual([]);
  expect(result.results[0].kind).toBe("before");
  const graph = result.axes[0].graph;
  expect(relations(graph)).toEqual([]);
  const solution = solveTemporalGraph(graph);
  expect(solution.conflicts).toEqual([]);
  expect(
    solution.hardResolution.find((r) => r.nodeId === "tn:event:war")
      ?.actualStart.earliest,
  ).toBe(10 * 1440);
  expect(
    solution.hardResolution.find((r) => r.nodeId === "tn:event:death")
      ?.actualStart.earliest,
  ).toBe(11 * 1440);
});

it("reports a hard conflict for two points registered against their dates", async () => {
  const result = await compute({ pairs: [order], events: points });
  expect(result.results).toEqual([
    { orderId: "order", timeline: axisA, basis: "dates", kind: "after" },
  ]);
  expect(result.undetermined).toEqual([]);
  expect(result.annotations).toEqual([
    { orderId: "order", kind: "borrowed-time-axis" },
    { orderId: "order", kind: "date-conflict" },
  ]);
  const graph = result.axes[0].graph;
  expect(graph.nodes.map(({ shape }) => shape)).toEqual(["point", "point"]);
  const solution = solveTemporalGraph(graph);
  expect(
    solution.conflicts.flatMap(({ constraintIds }) => constraintIds),
  ).toContain("author-order:order");
  expect(solution.violatedSoftConstraintIds).toEqual([]);
});

it.each([
  ["day", "same-day", null],
  ["time", "same-instant", 35],
] as const)(
  "marks equal %s starts without a date conflict",
  async (startGranularity, kind, startMinute) => {
    const equal = points.map((row) => ({
      ...row,
      startTime: 9,
      startGranularity,
      startMinute,
      dateOrigin: "provisional" as const,
    }));
    const result = await compute({ pairs: [order], events: equal });
    expect(result.results).toMatchObject([{ basis: "dates", kind }]);
    expect(result.annotations).toEqual([
      { orderId: "order", kind: "borrowed-time-axis" },
      { orderId: "order", kind: "provisional-date" },
    ]);
    if (kind === "same-instant") {
      expect(
        solveTemporalGraph(result.axes[0].graph).conflicts.flatMap(
          ({ constraintIds }) => constraintIds,
        ),
      ).toContain("author-order:order");
    }
  },
);

it("compares scenes by story order even when dates disagree", async () => {
  const result = await compute({
    pairs: [a],
    scenes: [scene("S1", main, "a", 11), scene("S2", main, "b", 9)],
  });
  expect(result.results).toEqual([
    { orderId: "P_a", timeline: primary, basis: "story-order", kind: "before" },
  ]);
  expect(result.annotations).toEqual([
    { orderId: "P_a", kind: "date-conflict" },
  ]);
});

it("uses registration direction rather than input order for date conflicts", async () => {
  const input = { pairs: [order, story], events: points };
  const result = await compute(input);
  expect(
    await compute({
      pairs: [story, order],
      events: [...points].reverse(),
      scenes: [...scenes].reverse(),
    }),
  ).toEqual(result);
  const reversed = await compute({
    pairs: [pair("order", order.after, order.before)],
    events: points,
  });
  expect(reversed.results).toMatchObject([{ basis: "dates", kind: "before" }]);
  expect(reversed.annotations).toEqual([
    { orderId: "order", kind: "borrowed-time-axis" },
  ]);
});

it("marks provisional event dates only when the dates determine an order", async () => {
  const provisional = { ...points[1], dateOrigin: "provisional" as const };
  const result = await compute({
    pairs: [order],
    events: [points[0], provisional],
  });
  expect(result.annotations.map(({ kind }) => kind)).toEqual([
    "borrowed-time-axis",
    "date-conflict",
    "provisional-date",
  ]);
  const overlap = await compute({
    pairs: [order],
    events: [points[0], { ...provisional, startGranularity: "year" }],
  });
  expect(overlap.results).toMatchObject([
    { basis: "none", kind: "undetermined" },
  ]);
  expect(solveTemporalGraph(overlap.axes[0].graph).conflicts).toEqual([]);
  expect(overlap.annotations).toEqual([]);
  expect(overlap.undetermined).toEqual([]);
});

it("marks a borrowed axis only for comparable pairs containing events", async () => {
  const result = await compute({
    scenes: [scene("S3", alternate, "a", 8), scene("S4", alternate, "b", 12)],
    events: points,
    pairs: [
      story,
      pair("mixed", s("S3"), e("EA")),
      pair("other", e("EB"), s("S4")),
    ],
  });
  expect(result.results.map(({ basis, kind }) => [basis, kind])).toEqual([
    ["dates", "before"],
    ["dates", "before"],
    ["story-order", "before"],
  ]);
  expect(result.annotations).toEqual([
    { orderId: "mixed", kind: "borrowed-time-axis" },
    { orderId: "other", kind: "borrowed-time-axis" },
  ]);
});

it.each([
  [event("E5", ["S3"], 10), null, "no-calendar"],
  [event("E6", ["S3"], 12, 10), adapterCalendar, "invalid-row"],
  [event("E6", ["S3"], 12, 10), null, "no-calendar"],
] as const)(
  "isolates an unusable event as $2 and preserves its diagnostic",
  async (row, adapterCalendar, reason) => {
    const result = await compute({
      events: [row],
      adapterCalendar,
      pairs: [pair("bad", e(row.eventId), s("S4")), story],
    });
    expect(result.undetermined).toEqual([{ orderId: "bad", reason }]);
    expect(result.results).toEqual([
      {
        orderId: "story",
        timeline: axisA,
        basis: "story-order",
        kind: "before",
      },
    ]);
    expect(result.annotations).toEqual([]);
    const graph = result.axes[0].graph;
    expect(graph.nodes.map(({ id }) => id)).toEqual([
      "tn:scene:S3",
      "tn:scene:S4",
    ]);
    expect(graph.diagnostics).toMatchObject([
      { code: "TEMPORAL_ADAPTER_INVALID_ROW" },
    ]);
    expect(result.adapterDiagnostics).toEqual([
      { timeline: axisA, diagnostics: graph.diagnostics },
    ]);
  },
);

it("omits the valid partner of an invalid scene unless another order uses it", async () => {
  const invalid = { ...scene("bad", main, "a", 11), version: -1 };
  const result = await compute({
    scenes: [...scenes, invalid, scene("only", main, "b", 9)],
    pairs: [a, pair("bad", s("bad"), s("only"))],
  });
  expect(result.undetermined).toEqual([
    { orderId: "bad", reason: "invalid-row" },
  ]);
  expect(result.axes[0].graph.nodes.map(({ id }) => id)).toEqual([
    "tn:scene:S1",
    "tn:scene:S2",
  ]);
  expect(result.annotations).toEqual([]);
  expect(result.axes[0].graph.constraints).toHaveLength(1);
});

it.each([
  ["b", null, "story-order", "before"],
  ["0", null, "story-order", "after"],
  [null, null, "none", "undetermined"],
  ["a", null, "none", "undetermined"],
  [null, 9, "none", "undetermined"],
  ["a", 9, "none", "undetermined"],
] as const)(
  "uses story order %s with starting day %s without falling back to dates",
  async (second, day, basis, kind) => {
    const result = await compute({
      pairs: [a],
      scenes: [
        scene("S1", main, "a", day),
        scene("S2", main, second, day === null ? null : 11),
      ],
    });
    expect(result.results).toEqual([
      { orderId: "P_a", timeline: primary, basis, kind },
    ]);
    expect(result.annotations).toEqual([]);
    expect(result.undetermined).toEqual([]);
    expect(relations(result.axes[0].graph)).toMatchObject([
      { id: "author-order:P_a" },
    ]);
  },
);

it("fingerprints a point-only encoded hard relation as user-confirmed", async () => {
  const { axes } = await compute({ pairs: [{ ...a, orderId: "a:/ b" }] });
  const relation = {
    id: "author-order:a%3A%2F%20b",
    kind: "interval-relation",
    leftNodeId: "tn:scene:S1",
    relation: "before",
    rightNodeId: "tn:scene:S2",
    strictness: "hard",
    authority: "user-confirmed",
    sourceIds: [],
  };
  expect(relations(axes[0].graph)).toEqual([
    { ...relation, fingerprint: await semanticFingerprint(relation) },
  ]);
  expect((await verifyTemporalConstraintGraph(axes[0].graph)).ok).toBe(true);
});

it("excludes comparison results and marks from every graph digest", async () => {
  const result = await compute({ pairs: [order, a], events: points });
  const changed = await compute({
    pairs: [a, order],
    events: [
      { ...points[0], dateOrigin: "provisional", linkedSceneIds: ["S4", "S3"] },
      points[1],
    ],
    scenes: [{ ...scenes[0], storyTimeOrder: null }, ...scenes.slice(1)],
  });
  expect(changed.annotations).not.toEqual(result.annotations);
  expect(changed.results).not.toEqual(result.results);
  expect(changed.axes).toEqual(result.axes);
  for (const { timeline, graph } of result.axes) {
    const direct = await buildTemporalConstraintGraph({
      timeline,
      calendar,
      nodes: graph.nodes,
      constraints: graph.constraints,
      coverage: graph.coverage,
      diagnostics: [],
    });
    expect(direct).toMatchObject({ ok: true, graph: { digest: graph.digest } });
  }
});

it("fails the whole build when dated windows lack a graph calendar", async () => {
  const result = await buildAuthorOrderGraphs({ ...fixture, calendar: null });
  expect(result.ok).toBe(false);
  if (!result.ok)
    expect(result.diagnostics.map(({ code }) => code)).toContain(
      "TEMPORAL_GRAPH_CALENDAR_DIGEST_MISMATCH",
    );
});

it.each([null, "b"])(
  "keeps monthly scenes with story key %s without a comparison calendar",
  async (second) => {
    const monthly = [
      scene("S1", main, "a", 62),
      scene("S2", main, second, 1),
    ].map((row) => ({ ...row, chronicleStartGranularity: "month" }));
    const result = await compute({
      scenes: monthly,
      pairs: [a],
      chronicleCalendar: null,
    });
    expect(result.results).toMatchObject([
      second
        ? { basis: "story-order", kind: "before" }
        : { basis: "none", kind: "undetermined" },
    ]);
    expect(result.annotations).toEqual([]);
    expect(result.undetermined).toEqual([]);
    expect(relations(result.axes[0].graph)).toMatchObject([
      { id: "author-order:P_a" },
    ]);
  },
);

it.each([
  ["approx" as const, "approx" as const],
  ["approx" as const, "exact" as const],
  ["unknown" as const, "exact" as const],
])(
  "does not mark a date conflict for %s and %s precision",
  async (beforePrecision, afterPrecision) => {
    const rows = [
      { ...points[0], precision: beforePrecision },
      { ...points[1], precision: afterPrecision },
    ];
    const result = await compute({ pairs: [order], events: rows });
    expect(result.results).toMatchObject([{ basis: "dates", kind: "after" }]);
    expect(result.annotations.map(({ kind }) => kind)).toEqual([
      "borrowed-time-axis",
      ...(rows.some(({ precision }) => precision === "unknown")
        ? ["unknown-precision"]
        : []),
    ]);
  },
);

it("marks unknown precision without changing the order", async () => {
  const unsure = { ...points[1], precision: "unknown" };
  const result = await compute({ pairs: [order], events: [points[0], unsure] });
  expect(result.results).toMatchObject([{ basis: "dates", kind: "after" }]);
  expect(result.annotations.map(({ kind }) => kind)).toEqual([
    "borrowed-time-axis",
    "unknown-precision",
  ]);
  const scenePair = await compute({
    scenes: [
      { ...scene("S3", alternate, "a", 8), chroniclePrecision: "unknown" },
      scene("S4", alternate, "b", 12),
    ],
    pairs: [story],
  });
  expect(scenePair.annotations).toEqual([
    { orderId: "story", kind: "unknown-precision" },
  ]);
});

it("keeps two different alternate axes apart", async () => {
  const other = scopeDefaultAxes({ ...MAIN_LINE_REFS, timeline: "B" });
  const result = await compute({
    scenes: [scene("S3", alternate, "a"), scene("S4", other, "b")],
    pairs: [order],
    events: points,
  });
  expect(result.results).toEqual([]);
  expect(result.undetermined).toEqual([
    { orderId: "order", reason: "cross-axis" },
  ]);
});
