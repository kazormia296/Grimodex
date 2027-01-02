import { describe, expect, it } from "vitest";
import type {
  IntervalRelationConstraint,
  TemporalConstraint,
} from "../constraints";
import type { TemporalConstraintGraph } from "../graph";
import type { TemporalNode, TemporalNodeId } from "../nodes";
import {
  compileConstraints,
  type CompiledDifferenceConstraint,
} from "./compileConstraints";
import { propagateDomains } from "./propagate";
import {
  solveTemporalGraph,
  type SolveTemporalGraphOptions,
} from "./solveTemporalGraph";
import {
  baselineBuildStnGraph,
  baselinePropagateDomains,
  baselineSolveTemporalGraph,
} from "./solverBaseline.testSupport";
import { buildStnGraph } from "./stn";

const fingerprint = `sha256:${"b".repeat(64)}` as const;
const calendarDigest = `sha256:${"c".repeat(64)}` as const;

/** 種から決まる乱数（mulberry32）。 */
function random(seed: number) {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (limit: number): number => Math.floor(next() * limit);
  return {
    int,
    chance: (rate: number): boolean => next() < rate,
    pick: <T>(items: readonly T[]): T => items[int(items.length)]!,
  };
}
type Random = ReturnType<typeof random>;

function difference(
  index: number,
  from: number,
  to: number,
  weight: number,
): CompiledDifferenceConstraint {
  return {
    id: `diff:${index}`,
    fromKey: `tn:${from}#start`,
    toKey: `tn:${to}#start`,
    weight,
    sourceConstraintId: `c${index}`,
    soft: false,
  };
}

function variableKeys(size: number): string[] {
  return Array.from({ length: size }, (_, i) => `tn:${i}#start`);
}

/** 新旧の graph を比べ、負の閉路があったかを返す。 */
function expectSameStnGraph(
  size: number,
  differences: readonly CompiledDifferenceConstraint[],
): boolean {
  const { distances, ...expected } = baselineBuildStnGraph(
    variableKeys(size),
    differences,
  );
  const actual = buildStnGraph(variableKeys(size), differences);
  expect(actual).toStrictEqual(expected);
  expect(actual.negativeCycle === null).toBe(distances !== null);
  return distances === null;
}

describe("buildStnGraph と全点対の最短路の実装", () => {
  const weights: Record<string, (r: Random) => number> = {
    "順序だけ（0 と -1）": (r) => (r.chance(0.4) ? -1 : 0),
    小さい整数: (r) => r.int(7) - 2,
    負の辺が少ない整数: (r) => (r.chance(0.15) ? -r.int(50) : r.int(30)),
    端数のある値: (r) => (r.int(11) - 4) / 10,
    丸めが起きる大きさ: (r) =>
      r.chance(0.5) ? (r.int(5) - 2) * 2 ** 53 : r.int(7) - 3,
    有限でない値を含む: (r) =>
      r.pick([Number.NaN, Infinity, -Infinity, -0, 0, 1, -1, 5]),
  };

  it.each(Object.entries(weights))(
    "乱数の辺で同じ閉路を取り出す: %s",
    (_name, weight) => {
      let negativeCycles = 0;
      for (let seed = 0; seed < 1_000; seed++) {
        const r = random(seed);
        const size = 1 + r.int(r.chance(0.95) ? 12 : 40);
        const twoWay = r.chance(0.4);
        const differences: CompiledDifferenceConstraint[] = [];
        for (let e = r.int(size * 4) + 1; e > 0; e--) {
          const from = r.int(size);
          const to = r.int(size);
          const value = weight(r);
          differences.push(difference(differences.length, from, to, value));
          if (twoWay) {
            const back = -value + (r.chance(0.7) ? r.int(3) : 0);
            differences.push(difference(differences.length, to, from, back));
          }
        }
        if (expectSameStnGraph(size, differences)) negativeCycles += 1;
      }
      expect(negativeCycles).toBeGreaterThan(200);
      expect(negativeCycles).toBeLessThan(1_000);
    },
  );

  it("閉路につながるだけの変数は、対角が負にならなければ起点にしない", () => {
    // 0 と 2 は行き来できるが、負の閉路は 1 と 2 の間だけにある。
    const differences = [
      difference(0, 0, 2, 0),
      difference(1, 2, 0, 0),
      difference(2, 2, 1, -1),
      difference(3, 1, 2, 0),
    ];
    const { distances, negativeCycle } = baselineBuildStnGraph(
      variableKeys(3),
      differences,
    );
    expect(distances).toBeNull();
    expect(negativeCycle).not.toBeNull();
    expectSameStnGraph(3, differences);
  });

  it("負の閉路が複数の成分にある時も、同じ閉路を取り出す", () => {
    expectSameStnGraph(6, [
      difference(0, 5, 1, -1),
      difference(1, 1, 5, 0),
      difference(2, 0, 3, 2),
      difference(3, 3, 0, -2),
      difference(4, 4, 2, -3),
      difference(5, 2, 4, 1),
    ]);
  });
});

const RELATIONS: readonly IntervalRelationConstraint["relation"][] = [
  "before",
  "before-or-equal",
  "after",
  "after-or-equal",
  "meets",
  "equals",
  "starts",
  "finishes",
  "during",
  "contains",
  "overlaps",
];

interface GraphShape {
  readonly groups: number;
  /** 隠れた時間の並びに従う関係の数（node 1 件あたり）。 */
  readonly ordered: number;
  /** 並びに従う登録だけにして、矛盾が起きないようにする。 */
  readonly consistent?: boolean;
  /** 並びと無関係に置く関係の数（まとまり 1 つの上限）。 */
  readonly arbitrary: number;
  readonly dateRate: number;
  /** 並びと合わない日付の割合。同じ node の二つ目の日付も、この割合で足す。 */
  readonly wrongDateRate: number;
}

/** node の id の順と時間の並びは無関係。まとまりをまたぐ登録は作らない。 */
function randomGraph(r: Random, shape: GraphShape): TemporalConstraintGraph {
  const nodes: TemporalNode[] = [];
  const constraints: TemporalConstraint[] = [];
  const usedIds = new Set<string>();
  const uniqueId = (prefix: string): string => {
    for (;;) {
      const id = `${prefix}${r.pick(["a", "B", "-", "_", "z"])}${r.int(100_000)}`;
      if (usedIds.has(id)) continue;
      usedIds.add(id);
      return id;
    }
  };
  const common = () => ({
    id: uniqueId("c"),
    authority: "explicit-story-text" as const,
    strictness: r.chance(0.15) ? ("soft" as const) : ("hard" as const),
    sourceIds: ["obs:1"],
    fingerprint,
  });
  const relation = (
    leftNodeId: TemporalNodeId,
    kind: IntervalRelationConstraint["relation"],
    rightNodeId: TemporalNodeId,
  ): void => {
    constraints.push({
      ...common(),
      kind: "interval-relation",
      leftNodeId,
      relation: kind,
      rightNodeId,
    });
  };

  for (let group = 0; group < shape.groups; group++) {
    const line = Array.from({ length: 2 + r.int(7) }, () => {
      const id = uniqueId("tn:") as TemporalNodeId;
      nodes.push({
        id,
        timeline: { kind: "primary" },
        subject: { kind: "event", eventId: id },
        shape: r.pick(["point", "point", "interval", "unknown"] as const),
        discoursePositions: [],
        fingerprint,
      });
      return id;
    });
    for (let k = Math.round(line.length * shape.ordered); k > 0; k--) {
      const earlier = r.int(line.length - 1);
      const later = earlier + 1 + r.int(line.length - earlier - 1);
      if (r.chance(0.7)) {
        const kind = r.pick(["before", "meets"] as const);
        relation(
          line[earlier]!,
          shape.consistent ? "before" : kind,
          line[later]!,
        );
        continue;
      }
      const min = (later - earlier) * 2;
      constraints.push({
        ...common(),
        kind: "relative-offset",
        left: { nodeId: line[later]!, endpoint: "start" },
        right: { nodeId: line[earlier]!, endpoint: "start" },
        offset: {
          min,
          max: min + r.int(4),
          unit: r.pick([
            "day",
            "day",
            "month",
            shape.consistent ? "day" : "week",
          ] as const),
          arithmetic: r.chance(0.9) ? "fixed" : "calendar",
        },
      });
    }
    for (let k = r.int(shape.arbitrary + 1); k > 0; k--) {
      relation(r.pick(line), r.pick(RELATIONS), r.pick(line));
    }
    line.forEach((nodeId, position) => {
      if (r.chance(0.1)) {
        const min = shape.consistent ? 0 : r.int(3);
        constraints.push({
          ...common(),
          kind: "duration",
          nodeId,
          duration: { min, max: min + r.int(3), unit: "day" },
        });
      }
      if (!r.chance(shape.dateRate)) return;
      for (let k = r.chance(shape.wrongDateRate) ? 2 : 1; k > 0; k--) {
        const day = r.chance(shape.wrongDateRate) ? r.int(60) : position * 2;
        const timed = r.chance(0.3);
        constraints.push({
          ...common(),
          kind: "absolute-window",
          nodeId,
          endpoint: r.pick(["point", "start", "end"] as const),
          literal: null,
          resolved: {
            calendarRef: "CAL001",
            calendarDigest,
            startDay: day,
            endDay: day,
            startMinute: timed ? 600 : null,
            endMinute: null,
            granularity: timed ? "time" : "day",
            precision: r.chance(0.9) ? "exact" : "approx",
          },
        });
      }
    });
  }
  // 入力の並びを崩す。
  for (let i = constraints.length - 1; i > 0; i--) {
    const j = r.int(i + 1);
    [constraints[i], constraints[j]] = [constraints[j]!, constraints[i]!];
  }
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

function randomOptions(
  r: Random,
  graph: TemporalConstraintGraph,
): SolveTemporalGraphOptions {
  const ids = graph.constraints.map((constraint) => constraint.id);
  return {
    ...(r.chance(0.5) ? { weekLengthDays: r.pick([7, 5, null]) } : {}),
    ...(r.chance(0.6) && ids.length > 0
      ? {
          recentlyTouchedConstraintIds: Array.from(
            { length: 1 + r.int(3) },
            () => r.pick(ids),
          ),
        }
      : {}),
    ...(r.chance(0.6)
      ? { maxConflictIterations: r.pick([0, 1, 2, 3, 20, Number.NaN]) }
      : {}),
  };
}

type PropagationPath = "ok" | "cycle" | "cycle-and-dates" | "dates";
type PathCount = PropagationPath | "cycleConflicts" | "moreConflicts";

/** 全体を 1 回解いた時の新旧を比べ、通った経路を返す。 */
function expectSamePropagation(
  graph: TemporalConstraintGraph,
  includeSoft: boolean,
): PropagationPath {
  const input = compileConstraints(graph.nodes, graph.constraints, {
    weekLengthDays: 7,
    includeSoft,
  });
  const expected = baselinePropagateDomains(input);
  const { distances, ...expectedGraph } = expected.graph;
  expect(propagateDomains(input)).toStrictEqual({
    ...expected,
    graph: expectedGraph,
  });
  if (expected.ok) return "ok";
  if (distances !== null) return "dates";
  return expected.emptyDomainKeys.length > 0 ? "cycle-and-dates" : "cycle";
}

describe("solveTemporalGraph と全点対の最短路の実装", () => {
  const SEEDS = 500;
  const cases: readonly {
    readonly name: string;
    readonly shape: GraphShape;
    /** 乱数の graph が、見たい経路を通った件数の下限。 */
    readonly atLeast: Partial<Record<PathCount, number>>;
  }[] = [
    {
      name: "矛盾なし",
      shape: {
        groups: 1,
        ordered: 1.2,
        consistent: true,
        arbitrary: 0,
        dateRate: 0.4,
        wrongDateRate: 0,
      },
      atLeast: { ok: SEEDS },
    },
    {
      name: "閉路の矛盾",
      shape: {
        groups: 1,
        ordered: 1,
        arbitrary: 5,
        dateRate: 0,
        wrongDateRate: 0,
      },
      atLeast: { cycle: 200 },
    },
    {
      name: "閉路と日付の矛盾の混在",
      shape: {
        groups: 1,
        ordered: 0.8,
        arbitrary: 3,
        dateRate: 0.8,
        wrongDateRate: 0.4,
      },
      atLeast: { cycle: 20, "cycle-and-dates": 50, dates: 50 },
    },
    {
      name: "複数のまとまり",
      shape: {
        groups: 3,
        ordered: 0.8,
        arbitrary: 2,
        dateRate: 0.4,
        wrongDateRate: 0.3,
      },
      atLeast: { cycleConflicts: 300, moreConflicts: 50 },
    },
  ];

  it.each(cases)("乱数の graph で同じ: $name", ({ shape, atLeast }) => {
    const counts: Record<PathCount, number> = {
      ok: 0,
      cycle: 0,
      "cycle-and-dates": 0,
      dates: 0,
      cycleConflicts: 0,
      moreConflicts: 0,
    };
    for (let seed = 0; seed < SEEDS; seed++) {
      const r = random(seed);
      const graph = randomGraph(r, shape);
      const options = randomOptions(r, graph);
      counts[expectSamePropagation(graph, false)] += 1;
      expectSamePropagation(graph, true);
      const expected = baselineSolveTemporalGraph(graph, options);
      expect(solveTemporalGraph(graph, options)).toStrictEqual(expected);
      counts.cycleConflicts += expected.conflicts.filter(
        (conflict) => conflict.cycle.length > 0,
      ).length;
      if (expected.hasMoreConflicts) counts.moreConflicts += 1;
    }
    for (const [path, minimum] of Object.entries(atLeast)) {
      expect(counts[path as PathCount], path).toBeGreaterThanOrEqual(minimum);
    }
  });
});

describe("件数が多い時の solveTemporalGraph", () => {
  function chain(count: number): TemporalConstraintGraph {
    const base = randomGraph(random(1), {
      groups: 0,
      ordered: 0,
      arbitrary: 0,
      dateRate: 0,
      wrongDateRate: 0,
    });
    const id = (i: number) => `tn:${(i * 7919) % count}` as TemporalNodeId;
    return {
      ...base,
      nodes: Array.from({ length: count }, (_, i) => ({
        id: id(i),
        timeline: { kind: "primary" as const },
        subject: { kind: "event" as const, eventId: id(i) },
        shape: "point" as const,
        discoursePositions: [],
        fingerprint,
      })),
      constraints: Array.from({ length: count - 1 }, (_, i) => ({
        id: `c${i}`,
        kind: "interval-relation" as const,
        leftNodeId: id(i),
        relation: "before" as const,
        rightNodeId: id(i + 1),
        authority: "user-metadata" as const,
        strictness: "hard" as const,
        sourceIds: ["obs:1"],
        fingerprint,
      })),
    };
  }

  it("800 件の順序の鎖を解き、全体を回る閉路も取り出す", () => {
    const graph = chain(800);
    const last = graph.constraints[798]!;
    const first = graph.constraints[0]!;
    if (last.kind !== "interval-relation") throw new Error("unexpected kind");
    if (first.kind !== "interval-relation") throw new Error("unexpected kind");
    const loop: TemporalConstraintGraph = {
      ...graph,
      constraints: [
        ...graph.constraints,
        {
          ...last,
          id: "back",
          leftNodeId: last.rightNodeId,
          rightNodeId: first.leftNodeId,
        },
      ],
    };

    // 混んだ機械では壁時計が順番待ちの分だけ伸びるので、解く 2 回の CPU 時間で
    // 上限を見る。
    const start = process.cpuUsage();
    const solved = solveTemporalGraph(graph);
    const looped = solveTemporalGraph(loop);
    const { user, system } = process.cpuUsage(start);

    expect(solved.conflicts).toEqual([]);
    expect(looped.conflicts).toHaveLength(1);
    expect(looped.conflicts[0]?.constraintIds).toHaveLength(800);
    expect((user + system) / 1_000).toBeLessThan(5_000);
    // 試験の上限は固まった時にだけ切れる長さにする。
  }, 60_000);
});
