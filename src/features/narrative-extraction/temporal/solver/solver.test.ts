import { describe, expect, it } from "vitest";
import type { TemporalConstraint } from "../constraints";
import type { TemporalConstraintGraph } from "../graph";
import type { TemporalNode } from "../nodes";
import { dayToEpochMinute, MINUTES_PER_DAY } from "../resolution";
import { resolveStoryRanks } from "./resolveStoryRanks";
import { solveTemporalGraph } from "./solveTemporalGraph";
import { calendarConstraintPass } from "./calendarConstraintPass";

const fingerprint = `sha256:${"b".repeat(64)}` as const;
const calendarDigest = `sha256:${"c".repeat(64)}` as const;

function node(
  id: TemporalNode["id"],
  shape: TemporalNode["shape"] = "point",
): TemporalNode {
  return {
    id,
    timeline: { kind: "primary" },
    subject: { kind: "event", eventId: id },
    shape,
    discoursePositions: [],
    fingerprint,
  };
}

function graph(
  nodes: readonly TemporalNode[],
  constraints: readonly TemporalConstraint[],
): TemporalConstraintGraph {
  return {
    schemaVersion: 1,
    graphVersion: "gdx-temporal-graph/1",
    timeline: { kind: "primary" },
    nodes,
    constraints,
    calendar: null,
    coverage: {
      status: "complete",
      documentRefs: [],
      omittedDocumentRefs: [],
    },
    diagnostics: [],
    digest: fingerprint,
  };
}

function absoluteDay(
  id: string,
  nodeId: TemporalNode["id"],
  day: number,
): TemporalConstraint {
  return {
    id,
    kind: "absolute-window",
    nodeId,
    endpoint: "point",
    literal: {
      kind: "absolute",
      calendarRef: "CAL001",
      year: 1,
      day,
      granularity: "day",
      precision: "exact",
    },
    resolved: {
      calendarRef: "CAL001",
      calendarDigest,
      startDay: day,
      endDay: day,
      startMinute: null,
      endMinute: null,
      granularity: "day",
      precision: "exact",
    },
    authority: "user-metadata",
    strictness: "hard",
    sourceIds: ["obs:1"],
    fingerprint,
  };
}

describe("solveTemporalGraph", () => {
  it("resolves an absolute day onto an event node", () => {
    const result = solveTemporalGraph(
      graph([node("tn:a")], [absoluteDay("c1", "tn:a", 10)]),
    );
    const a = result.hardResolution.find((r) => r.nodeId === "tn:a");
    expect(a?.resolution).toBe("bounded");
    expect(a?.actualStart.earliest).toBe(dayToEpochMinute(10, 0));
    expect(a?.actualStart.latest).toBe(
      dayToEpochMinute(10, MINUTES_PER_DAY - 1),
    );
    expect(result.conflicts).toEqual([]);
    expect(result.hasMoreConflicts).toBe(false);
  });

  it("propagates a relative day offset", () => {
    const constraints: TemporalConstraint[] = [
      absoluteDay("c1", "tn:a", 10),
      {
        id: "c2",
        kind: "relative-offset",
        left: { nodeId: "tn:b", endpoint: "point" },
        right: { nodeId: "tn:a", endpoint: "point" },
        offset: { min: 3, max: 3, unit: "day", arithmetic: "fixed" },
        authority: "explicit-story-text",
        strictness: "hard",
        sourceIds: ["obs:2"],
        fingerprint,
      },
    ];
    const result = solveTemporalGraph(
      graph([node("tn:a"), node("tn:b")], constraints),
    );
    const b = result.hardResolution.find((r) => r.nodeId === "tn:b");
    expect(b?.actualStart.earliest).toBe(dayToEpochMinute(13, 0));
    expect(b?.actualStart.latest).toBe(
      dayToEpochMinute(13, MINUTES_PER_DAY - 1),
    );
  });

  it("propagates multi-hop offsets", () => {
    const constraints: TemporalConstraint[] = [
      absoluteDay("c1", "tn:a", 10),
      {
        id: "c2",
        kind: "relative-offset",
        left: { nodeId: "tn:b", endpoint: "point" },
        right: { nodeId: "tn:a", endpoint: "point" },
        offset: { min: 3, max: 3, unit: "day", arithmetic: "fixed" },
        authority: "explicit-story-text",
        strictness: "hard",
        sourceIds: ["obs:2"],
        fingerprint,
      },
      {
        id: "c3",
        kind: "relative-offset",
        left: { nodeId: "tn:c", endpoint: "point" },
        right: { nodeId: "tn:b", endpoint: "point" },
        offset: { min: 1, max: 1, unit: "day", arithmetic: "fixed" },
        authority: "explicit-story-text",
        strictness: "hard",
        sourceIds: ["obs:3"],
        fingerprint,
      },
    ];
    const result = solveTemporalGraph(
      graph([node("tn:a"), node("tn:b"), node("tn:c")], constraints),
    );
    const c = result.hardResolution.find((r) => r.nodeId === "tn:c");
    expect(c?.actualStart.earliest).toBe(dayToEpochMinute(14, 0));
  });

  it("detects a negative cycle between absolute and relative constraints", () => {
    const constraints: TemporalConstraint[] = [
      absoluteDay("c1", "tn:a", 10),
      absoluteDay("c2", "tn:b", 12),
      {
        id: "c3",
        kind: "relative-offset",
        left: { nodeId: "tn:b", endpoint: "point" },
        right: { nodeId: "tn:a", endpoint: "point" },
        offset: { min: 3, max: 3, unit: "day", arithmetic: "fixed" },
        authority: "explicit-story-text",
        strictness: "hard",
        sourceIds: ["obs:3"],
        fingerprint,
      },
    ];
    const result = solveTemporalGraph(
      graph([node("tn:a"), node("tn:b")], constraints),
    );
    expect(result.conflicts.length).toBeGreaterThan(0);
    expect(result.conflicts[0]?.constraintIds.length).toBeGreaterThan(0);
  });

  it("returns disjoint conflicts without sharing registrations", () => {
    const result = solveTemporalGraph(
      graph(
        [node("tn:a"), node("tn:b")],
        [
          absoluteDay("a-early", "tn:a", 10),
          absoluteDay("a-late", "tn:a", 11),
          absoluteDay("b-early", "tn:b", 20),
          absoluteDay("b-late", "tn:b", 21),
        ],
      ),
    );
    expect(result.conflicts).toHaveLength(2);
    const firstIds = new Set(result.conflicts[0]?.constraintIds);
    expect(
      result.conflicts[1]?.constraintIds.every((id) => !firstIds.has(id)),
    ).toBe(true);
  });

  it("extracts one conflict when separate inconsistent cycles share a registration", () => {
    const shared: TemporalConstraint = {
      id: "shared",
      kind: "relative-offset",
      left: { nodeId: "tn:b", endpoint: "point" },
      right: { nodeId: "tn:a", endpoint: "point" },
      offset: { min: 0, max: 0, unit: "day", arithmetic: "fixed" },
      authority: "explicit-story-text",
      strictness: "hard",
      sourceIds: ["obs:shared"],
      fingerprint,
    };
    const result = solveTemporalGraph(
      graph(
        [node("tn:a"), node("tn:b")],
        [
          shared,
          absoluteDay("a-day", "tn:a", 10),
          absoluteDay("b-day", "tn:b", 20),
        ],
      ),
    );
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]?.constraintIds).toContain("shared");
  });

  it("prioritizes a conflict containing a recently touched registration", () => {
    const result = solveTemporalGraph(
      graph(
        [node("tn:a"), node("tn:b")],
        [
          absoluteDay("a-early", "tn:a", 10),
          absoluteDay("a-late", "tn:a", 11),
          absoluteDay("z-b-early", "tn:b", 20),
          absoluteDay("z-b-late", "tn:b", 21),
        ],
      ),
      { recentlyTouchedConstraintIds: ["z-b-late"] },
    );
    expect(result.conflicts[0]?.constraintIds).toContain("z-b-late");
  });

  it("continues across the component when the focused touched subset is satisfiable", () => {
    const result = solveTemporalGraph(
      graph(
        [node("tn:a"), node("tn:b")],
        [
          absoluteDay("a1", "tn:a", 10),
          absoluteDay("a2", "tn:a", 11),
          {
            id: "link",
            kind: "relative-offset",
            left: { nodeId: "tn:b", endpoint: "point" },
            right: { nodeId: "tn:a", endpoint: "point" },
            offset: { min: 0, max: 0, unit: "day", arithmetic: "fixed" },
            authority: "explicit-story-text",
            strictness: "hard",
            sourceIds: ["obs:link"],
            fingerprint,
          },
          absoluteDay("touched", "tn:b", 20),
        ],
      ),
      { recentlyTouchedConstraintIds: ["touched"] },
    );
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]?.constraintIds).toEqual(["a1", "a2", "link"]);
    expect(result.conflicts[0]?.nodeIds).toEqual(["tn:a"]);
  });

  it("keeps reporting the other conflicts of a touched component", () => {
    const result = solveTemporalGraph(
      graph(
        [node("tn:a"), node("tn:b")],
        [
          absoluteDay("a1", "tn:a", 10),
          absoluteDay("a2", "tn:a", 11),
          {
            id: "link",
            kind: "relative-offset",
            left: { nodeId: "tn:b", endpoint: "point" },
            right: { nodeId: "tn:a", endpoint: "point" },
            offset: { min: 0, max: 0, unit: "day", arithmetic: "fixed" },
            authority: "explicit-story-text",
            strictness: "hard",
            sourceIds: ["obs:link"],
            fingerprint,
          },
          absoluteDay("z1", "tn:b", 20),
          absoluteDay("z2", "tn:b", 21),
        ],
      ),
      { recentlyTouchedConstraintIds: ["a1"] },
    );
    expect(result.conflicts).toHaveLength(2);
    expect(result.conflicts[1]?.constraintIds).toEqual(["link", "z1", "z2"]);
    expect(result.hasMoreConflicts).toBe(false);
  });

  it("prioritizes touched conflicts across independent components", () => {
    const result = solveTemporalGraph(
      graph(
        [node("tn:a"), node("tn:b"), node("tn:c")],
        [
          absoluteDay("a1", "tn:a", 10),
          absoluteDay("a2", "tn:a", 11),
          absoluteDay("b1", "tn:b", 10),
          absoluteDay("b2", "tn:b", 11),
          absoluteDay("c1", "tn:c", 10),
          absoluteDay("c2", "tn:c", 11),
        ],
      ),
      { recentlyTouchedConstraintIds: ["b2", "c2"], maxConflictIterations: 1 },
    );
    expect(result.conflicts[0]?.constraintIds).toContain("b2");
  });

  it("prioritizes a later touched conflict in the same connected component", () => {
    const result = solveTemporalGraph(
      graph(
        [node("tn:a"), node("tn:b")],
        [
          absoluteDay("a1", "tn:a", 10),
          absoluteDay("a2", "tn:a", 11),
          absoluteDay("b1", "tn:b", 20),
          absoluteDay("b2", "tn:b", 21),
          {
            id: "link",
            kind: "relative-offset",
            left: { nodeId: "tn:b", endpoint: "point" },
            right: { nodeId: "tn:a", endpoint: "point" },
            offset: { min: 0, max: 0, unit: "day", arithmetic: "fixed" },
            authority: "explicit-story-text",
            strictness: "hard",
            sourceIds: ["obs:link"],
            fingerprint,
          },
        ],
      ),
      { recentlyTouchedConstraintIds: ["b2"], maxConflictIterations: 1 },
    );
    expect(result.conflicts[0]?.constraintIds).toContain("b2");
  });

  it("keeps the base violated-soft ordering when soft constraints conflict", () => {
    const constraints = [
      absoluteDay("a1", "tn:a", 10),
      { ...absoluteDay("s1", "tn:a", 11), strictness: "soft" as const },
      { ...absoluteDay("s2", "tn:b", 5), strictness: "soft" as const },
    ];
    expect(
      solveTemporalGraph(graph([node("tn:a"), node("tn:b")], constraints))
        .violatedSoftConstraintIds,
    ).toEqual(["s1", "s2"]);
  });

  it("reports the soft registration conflicting with duplicate hard dates", () => {
    const constraints = [
      absoluteDay("a1", "tn:a", 10),
      absoluteDay("a2", "tn:a", 11),
      { ...absoluteDay("s", "tn:a", 12), strictness: "soft" as const },
    ];
    expect(
      solveTemporalGraph(graph([node("tn:a")], constraints))
        .violatedSoftConstraintIds,
    ).toEqual(["s"]);
  });

  it("orders all touched conflict components before untouched components", () => {
    const constraints: TemporalConstraint[] = [
      absoluteDay("a1", "tn:a", 10),
      absoluteDay("a2", "tn:a", 11),
      {
        id: "link",
        kind: "relative-offset" as const,
        left: { nodeId: "tn:b", endpoint: "point" as const },
        right: { nodeId: "tn:a", endpoint: "point" as const },
        offset: {
          min: 0,
          max: 0,
          unit: "day" as const,
          arithmetic: "fixed" as const,
        },
        authority: "explicit-story-text" as const,
        strictness: "hard" as const,
        sourceIds: ["obs:link"],
        fingerprint,
      },
      absoluteDay("z1", "tn:b", 20),
      absoluteDay("z2", "tn:b", 21),
      absoluteDay("c1", "tn:c", 10),
      absoluteDay("c2", "tn:c", 11),
    ];
    const result = solveTemporalGraph(
      graph([node("tn:a"), node("tn:b"), node("tn:c")], constraints),
      { recentlyTouchedConstraintIds: ["z2", "c2"], maxConflictIterations: 2 },
    );
    expect(result.conflicts.map((conflict) => conflict.nodeIds)).toEqual([
      ["tn:b"],
      ["tn:c"],
    ]);
    expect(result.hasMoreConflicts).toBe(true);
  });

  it("prioritizes touched independent and linked conflicts stably", () => {
    const constraints: TemporalConstraint[] = [
      absoluteDay("p1", "tn:p", 10),
      absoluteDay("p2", "tn:p", 11),
      absoluteDay("a1", "tn:a", 10),
      absoluteDay("a2", "tn:a", 11),
      {
        id: "link",
        kind: "relative-offset" as const,
        left: { nodeId: "tn:b", endpoint: "point" as const },
        right: { nodeId: "tn:a", endpoint: "point" as const },
        offset: {
          min: 0,
          max: 0,
          unit: "day" as const,
          arithmetic: "fixed" as const,
        },
        authority: "explicit-story-text" as const,
        strictness: "hard" as const,
        sourceIds: ["obs:link"],
        fingerprint,
      },
      absoluteDay("z1", "tn:b", 20),
      absoluteDay("z2", "tn:b", 21),
    ];
    const result = solveTemporalGraph(
      graph([node("tn:p"), node("tn:a"), node("tn:b")], constraints),
      { recentlyTouchedConstraintIds: ["p2", "z2"] },
    );
    expect(
      result.conflicts.slice(0, 2).flatMap((conflict) => conflict.nodeIds),
    ).toEqual(["tn:b", "tn:p"]);
    expect(result.conflicts[2]?.nodeIds).toEqual(["tn:a"]);
  });

  it("keeps the base solution and metadata regardless of conflict extraction", () => {
    const constraints: TemporalConstraint[] = [
      absoluteDay("a1", "tn:a", 10),
      absoluteDay("a2", "tn:a", 11),
      absoluteDay("b", "tn:b", 1),
      {
        id: "o",
        kind: "relative-offset",
        left: { nodeId: "tn:z", endpoint: "point" },
        right: { nodeId: "tn:b", endpoint: "point" },
        offset: { min: 1, max: 1, unit: "day", arithmetic: "fixed" },
        authority: "explicit-story-text",
        strictness: "hard",
        sourceIds: ["obs:o"],
        fingerprint,
      },
      {
        id: "s",
        kind: "relative-offset",
        left: { nodeId: "tn:z", endpoint: "point" },
        right: { nodeId: "tn:b", endpoint: "point" },
        offset: { min: 5, max: 5, unit: "day", arithmetic: "fixed" },
        authority: "model-inferred",
        strictness: "soft",
        sourceIds: ["obs:s"],
        fingerprint,
      },
    ];
    const input = graph(
      [node("tn:a"), node("tn:b"), node("tn:z")],
      constraints,
    );
    const baseline = solveTemporalGraph(input);
    const extracted = solveTemporalGraph(input, {
      recentlyTouchedConstraintIds: ["a2"],
    });
    expect(extracted.hardResolution).toEqual(baseline.hardResolution);
    expect(extracted.suggestedResolution).toEqual(baseline.suggestedResolution);
    expect(extracted.violatedSoftConstraintIds).toEqual(["s"]);
    expect(
      baseline.hardResolution.find((item) => item.nodeId === "tn:a")
        ?.derivationConstraintIds,
    ).toEqual(["a1", "a2"]);
    expect(
      extracted.hardResolution.find((item) => item.nodeId === "tn:a")
        ?.derivationConstraintIds,
    ).toEqual(["a1", "a2"]);
  });

  it("extracts a three-registration conflict as one conflict", () => {
    const result = solveTemporalGraph(
      graph(
        [node("tn:a")],
        [
          absoluteDay("a1", "tn:a", 10),
          absoluteDay("a2", "tn:a", 11),
          absoluteDay("a3", "tn:a", 12),
        ],
      ),
      { maxConflictIterations: 1 },
    );
    expect(result.conflicts).toHaveLength(1);
    expect(result.hasMoreConflicts).toBe(false);
  });

  it("does not report more conflicts at an exact extraction limit", () => {
    const one = solveTemporalGraph(
      graph(
        [node("tn:a")],
        [absoluteDay("a1", "tn:a", 10), absoluteDay("a2", "tn:a", 11)],
      ),
      { maxConflictIterations: 1 },
    );
    const defaultLimit = solveTemporalGraph(
      graph(
        [node("tn:a")],
        [absoluteDay("a1", "tn:a", 10), absoluteDay("a2", "tn:a", 11)],
      ),
    );
    expect(one.hasMoreConflicts).toBe(false);
    expect(defaultLimit.hasMoreConflicts).toBe(false);
  });

  it("assigns distinct ids to multiple extracted conflicts", () => {
    const result = solveTemporalGraph(
      graph(
        [node("tn:a"), node("tn:b")],
        [
          absoluteDay("a1", "tn:a", 10),
          absoluteDay("a2", "tn:a", 11),
          absoluteDay("b1", "tn:b", 20),
          absoluteDay("b2", "tn:b", 21),
        ],
      ),
    );
    expect(
      new Set(result.conflicts.map((conflict) => conflict.conflictId)).size,
    ).toBe(result.conflicts.length);
  });

  it("signals that conflicts remain when the iteration limit is reached", () => {
    const nodes = Array.from({ length: 3 }, (_, i) => node(`tn:${i}`));
    const constraints = nodes.flatMap((item, i) => [
      absoluteDay(`c${i}-early`, item.id, i * 10),
      absoluteDay(`c${i}-late`, item.id, i * 10 + 1),
    ]);
    const result = solveTemporalGraph(graph(nodes, constraints), {
      maxConflictIterations: 1,
    });
    expect(result.conflicts).toHaveLength(1);
    expect(result.hasMoreConflicts).toBe(true);
  });

  it("bounds extraction for an expanded set of 64 conflicts", () => {
    const nodes = Array.from({ length: 64 }, (_, i) =>
      node(`tn:expanded-${i}`),
    );
    const constraints = nodes.flatMap((item, i) => [
      absoluteDay(`expanded-${i}-early`, item.id, i * 10),
      absoluteDay(`expanded-${i}-late`, item.id, i * 10 + 1),
    ]);
    const result = solveTemporalGraph(graph(nodes, constraints));
    expect(result.conflicts).toHaveLength(8);
    expect(result.hasMoreConflicts).toBe(true);
  });

  it("extracts a touched conflict after more than 16 earlier components", () => {
    const nodes = Array.from({ length: 21 }, (_, i) =>
      node(`tn:${String(i + 1).padStart(3, "0")}`),
    );
    const constraints: TemporalConstraint[] = [
      ...nodes.flatMap((item) => [
        absoluteDay(`${item.id}-early`, item.id, 10),
        absoluteDay(`${item.id}-late`, item.id, 11),
      ]),
      ...Array.from({ length: 20 }, (_, i) => ({
        id: `ftn:${String(i + 1).padStart(3, "0")}`,
        kind: "relative-offset" as const,
        left: { nodeId: nodes[i + 1]!.id, endpoint: "point" as const },
        right: { nodeId: nodes[i]!.id, endpoint: "point" as const },
        offset: {
          min: 0,
          max: 0,
          unit: "day" as const,
          arithmetic: "fixed" as const,
        },
        authority: "explicit-story-text" as const,
        strictness: "hard" as const,
        sourceIds: [`obs:${i + 1}`],
        fingerprint,
      })),
    ];
    const result = solveTemporalGraph(graph(nodes, constraints), {
      recentlyTouchedConstraintIds: ["ftn:020"],
    });
    expect(result.conflicts[0]?.constraintIds).toContain("ftn:020");
  });

  it("detects remaining conflicts when a reported conflict removes a bridge", () => {
    const constraints: TemporalConstraint[] = [
      absoluteDay("a1", "tn:a", 10),
      absoluteDay("a2", "tn:a", 11),
      {
        id: "l1",
        kind: "relative-offset",
        left: { nodeId: "tn:a", endpoint: "point" },
        right: { nodeId: "tn:c", endpoint: "point" },
        offset: { min: 0, max: 0, unit: "day", arithmetic: "fixed" },
        authority: "explicit-story-text",
        strictness: "hard",
        sourceIds: ["obs:l1"],
        fingerprint,
      },
      {
        id: "l2",
        kind: "relative-offset",
        left: { nodeId: "tn:b", endpoint: "point" },
        right: { nodeId: "tn:a", endpoint: "point" },
        offset: { min: 0, max: 0, unit: "day", arithmetic: "fixed" },
        authority: "explicit-story-text",
        strictness: "hard",
        sourceIds: ["obs:l2"],
        fingerprint,
      },
      absoluteDay("c1", "tn:c", 1),
      absoluteDay("b1", "tn:b", 100),
    ];
    const result = solveTemporalGraph(
      graph([node("tn:a"), node("tn:b"), node("tn:c")], constraints),
    );
    expect(result.hasMoreConflicts).toBe(true);
  });

  it.each([
    { nodeCount: 3, relativeCount: 1 },
    { nodeCount: 4, relativeCount: 3 },
    { nodeCount: 20, relativeCount: 3 },
  ])(
    "detects remaining outside-node constraints with $nodeCount nodes and $relativeCount removed relatives",
    ({ nodeCount, relativeCount }) => {
      const nodes = Array.from({ length: nodeCount }, (_, i) =>
        node(`tn:bridge-${i}`),
      );
      const constraints: TemporalConstraint[] = [
        absoluteDay("bridge-a1", nodes[0]!.id, 10),
        absoluteDay("bridge-a2", nodes[0]!.id, 11),
        ...nodes
          .slice(1)
          .map((item, i) => absoluteDay(`bridge-${i}`, item.id, i)),
        ...nodes.slice(1, relativeCount + 1).map((item, i) => ({
          id: `bridge-link-${i}`,
          kind: "relative-offset" as const,
          left: { nodeId: item.id, endpoint: "point" as const },
          right: { nodeId: nodes[0]!.id, endpoint: "point" as const },
          offset: {
            min: 0,
            max: 0,
            unit: "day" as const,
            arithmetic: "fixed" as const,
          },
          authority: "explicit-story-text" as const,
          strictness: "hard" as const,
          sourceIds: [`obs:bridge-${i}`],
          fingerprint,
        })),
      ];
      const result = solveTemporalGraph(graph(nodes, constraints));
      expect(result.hasMoreConflicts).toBe(true);
    },
  );

  it("bounds conflict extraction for 64 and 256 independent components", () => {
    for (const count of [64, 256]) {
      const nodes = Array.from({ length: count }, (_, i) =>
        node(`tn:independent-${i}`),
      );
      const constraints = nodes.flatMap((item, i) => [
        absoluteDay(`independent-${i}-early`, item.id, i * 10),
        absoluteDay(`independent-${i}-late`, item.id, i * 10 + 1),
      ]);
      const result = solveTemporalGraph(graph(nodes, constraints));
      expect(result.conflicts).toHaveLength(8);
      expect(result.hasMoreConflicts).toBe(true);
      expect(result.conflicts[0]?.nodeIds).toEqual(["tn:independent-0"]);
    }
  });

  it("solves a small conflicting component without re-solving unrelated nodes", () => {
    const nodes = [
      node("tn:conflict-a"),
      ...Array.from({ length: 200 }, (_, i) => node(`tn:unrelated-${i}`)),
    ];
    const constraints: TemporalConstraint[] = [
      absoluteDay("a1", "tn:conflict-a", 10),
      absoluteDay("a2", "tn:conflict-a", 11),
      ...nodes
        .slice(1)
        .map((item, i) => absoluteDay(`unrelated-${i}`, item.id, i)),
    ];
    const start = performance.now();
    const result = solveTemporalGraph(graph(nodes, constraints));
    expect(result.conflicts).toHaveLength(1);
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it("bounds re-solving inside one 512-constraint component", () => {
    const nodes = Array.from({ length: 256 }, (_, i) => node(`tn:chain-${i}`));
    const constraints: TemporalConstraint[] = [
      absoluteDay("chain-start", "tn:chain-0", 0),
      ...Array.from({ length: 510 }, (_, i) => ({
        id: `chain-link-${i}`,
        kind: "relative-offset" as const,
        left: {
          nodeId: `tn:chain-${i + 1}` as TemporalNode["id"],
          endpoint: "point" as const,
        },
        right: {
          nodeId: `tn:chain-${i}` as TemporalNode["id"],
          endpoint: "point" as const,
        },
        offset: {
          min: 0,
          max: 0,
          unit: "day" as const,
          arithmetic: "fixed" as const,
        },
        authority: "explicit-story-text" as const,
        strictness: "hard" as const,
        sourceIds: [`obs:chain-${i}`],
        fingerprint,
      })),
      absoluteDay("chain-end", "tn:chain-255", 1),
    ];
    const result = solveTemporalGraph(graph(nodes, constraints));
    expect(result.conflicts).toHaveLength(1);
    expect(result.hasMoreConflicts).toBe(true);
  });

  it("keeps soft constraints out of hardResolution conflicts", () => {
    const constraints: TemporalConstraint[] = [
      absoluteDay("c1", "tn:a", 10),
      absoluteDay("c2", "tn:b", 11),
      {
        id: "c3",
        kind: "relative-offset",
        left: { nodeId: "tn:b", endpoint: "point" },
        right: { nodeId: "tn:a", endpoint: "point" },
        offset: { min: 5, max: 5, unit: "day", arithmetic: "fixed" },
        authority: "model-inferred",
        strictness: "soft",
        sourceIds: ["obs:3"],
        fingerprint,
      },
    ];
    const result = solveTemporalGraph(
      graph([node("tn:a"), node("tn:b")], constraints),
    );
    expect(result.conflicts).toEqual([]);
    expect(
      result.hardResolution.every((r) => r.resolution !== "contradictory"),
    ).toBe(true);
  });

  it("does not invent week length when weekday names are absent", () => {
    const constraints: TemporalConstraint[] = [
      absoluteDay("c1", "tn:a", 10),
      {
        id: "c2",
        kind: "relative-offset",
        left: { nodeId: "tn:b", endpoint: "point" },
        right: { nodeId: "tn:a", endpoint: "point" },
        offset: { min: 1, max: 1, unit: "week", arithmetic: "fixed" },
        authority: "explicit-story-text",
        strictness: "hard",
        sourceIds: ["obs:2"],
        fingerprint,
      },
    ];
    const result = solveTemporalGraph(
      graph([node("tn:a"), node("tn:b")], constraints),
    );
    const b = result.hardResolution.find((r) => r.nodeId === "tn:b");
    expect(b?.actualStart.earliest).toBeNull();
    expect(b?.actualStart.latest).toBeNull();
  });

  it("is independent of constraint input order", () => {
    const a = absoluteDay("c1", "tn:a", 10);
    const rel: TemporalConstraint = {
      id: "c2",
      kind: "relative-offset",
      left: { nodeId: "tn:b", endpoint: "point" },
      right: { nodeId: "tn:a", endpoint: "point" },
      offset: { min: 2, max: 2, unit: "day", arithmetic: "fixed" },
      authority: "explicit-story-text",
      strictness: "hard",
      sourceIds: ["obs:2"],
      fingerprint,
    };
    const nodes = [node("tn:a"), node("tn:b")];
    const forward = solveTemporalGraph(graph(nodes, [a, rel]));
    const reverse = solveTemporalGraph(graph(nodes, [rel, a]));
    expect(forward.hardResolution).toEqual(reverse.hardResolution);
  });

  it("marks symbolic constraints without inventing minutes", () => {
    const constraints: TemporalConstraint[] = [
      {
        id: "c1",
        kind: "symbolic",
        nodeId: "tn:a",
        relation: "same-night",
        anchorNodeId: null,
        label: "同じ夜",
        authority: "explicit-story-text",
        strictness: "hard",
        sourceIds: ["obs:1"],
        fingerprint,
      },
    ];
    const result = solveTemporalGraph(graph([node("tn:a")], constraints));
    expect(result.hardResolution[0]?.resolution).toBe("symbolic");
    expect(result.hardResolution[0]?.actualStart.earliest).toBeNull();
  });
});

describe("calendarConstraintPass", () => {
  it("refuses silent month clip", () => {
    const result = calendarConstraintPass(
      [
        {
          id: "c-month",
          kind: "relative-offset",
          left: { nodeId: "tn:b", endpoint: "point" },
          right: { nodeId: "tn:a", endpoint: "point" },
          offset: { min: 1, max: 1, unit: "month", arithmetic: "calendar" },
          authority: "explicit-story-text",
          strictness: "hard",
          sourceIds: ["obs:1"],
          fingerprint,
        },
      ],
      null,
      new Map(),
    );
    expect(
      result.diagnostics.some(
        (d) => d.code === "calendar-arithmetic-invalid-target",
      ),
    ).toBe(true);
  });
});

describe("resolveStoryRanks", () => {
  it("keeps incomparable nodes from inventing total order", () => {
    const ranks = resolveStoryRanks(
      ["tn:a", "tn:b", "tn:c"],
      [
        { earlier: "tn:a", later: "tn:b" },
        { earlier: "tn:a", later: "tn:c" },
      ],
    );
    expect(ranks.compare("tn:b", "tn:c")).toEqual({ kind: "incomparable" });
    expect(ranks.compare("tn:a", "tn:b")).toEqual({ kind: "before" });
  });

  it("preserves same-time groups", () => {
    const ranks = resolveStoryRanks(
      ["tn:a", "tn:b"],
      [{ earlier: "tn:a", later: "tn:b", equal: true }],
    );
    expect(ranks.compare("tn:a", "tn:b")).toEqual({ kind: "equal" });
    expect(ranks.equalTimeGroups.get("tn:a")).toBe(
      ranks.equalTimeGroups.get("tn:b"),
    );
  });
});
