import { describe, expect, it } from "vitest";
import {
  findRelationPaths,
  type RelationPath,
  type RelationPathHop,
  type RelationPathRow,
  type RelationPathSearchInput,
  type RelationPathSearchResult,
} from "./codexRelationPaths.js";

function row(
  id: string,
  fromCodexId: string,
  toCodexId: string,
  directionality: RelationPathRow["directionality"] = "directed",
): RelationPathRow {
  return { id, fromCodexId, toCodexId, directionality };
}

const base: RelationPathSearchInput = {
  relations: [row("1", "s", "a"), row("2", "a", "t")],
  allowedEntryIds: new Set(["s", "a", "b", "c", "Z", "t"]),
  startId: "s",
  endId: "t",
  direction: "follow",
  maxHops: 6,
  maxPaths: 1000,
  maxExpansions: 10000,
};

function search(input: RelationPathSearchInput) {
  const result = findRelationPaths(input);
  if (result.kind !== "searched") throw new Error(result.kind);
  return result;
}

const empty = {
  kind: "searched",
  paths: [],
  pathLimitReached: false,
  expansionLimitReached: false,
};

describe("findRelationPaths", () => {
  it("直線の各段を返す", () => {
    expect(search(base)).toStrictEqual({
      ...empty,
      paths: [
        {
          entryIds: ["s", "a", "t"],
          hops: [
            {
              fromId: "s",
              toId: "a",
              relations: [{ relationId: "1", reversed: false }],
            },
            {
              fromId: "a",
              toId: "t",
              relations: [{ relationId: "2", reversed: false }],
            },
          ],
        },
      ],
    });
  });

  it("循環を避け、段数と項目列の順に分岐をたどる", () => {
    const relations = [
      ...base.relations,
      row("3", "s", "Z"),
      row("4", "Z", "t"),
      row("5", "s", "t"),
      row("6", "Z", "a", "symmetric"),
      row("7", "a", "b"),
      row("8", "b", "t"),
      row("9", "b", "s"),
    ];
    const result = search({ ...base, relations });
    expect(result.paths.map((path) => path.entryIds)).toStrictEqual([
      ["s", "t"],
      ["s", "Z", "t"],
      ["s", "a", "t"],
      ["s", "Z", "a", "t"],
      ["s", "a", "Z", "t"],
      ["s", "a", "b", "t"],
      ["s", "Z", "a", "b", "t"],
    ]);
    expect(
      search({ ...base, relations: [...relations].reverse() }),
    ).toStrictEqual(result);
  });

  it("逆向きの有向辺は ignore だけで通れる", () => {
    const input = { ...base, relations: [row("r", "t", "s")] };
    expect(search(input)).toStrictEqual(empty);
    expect(
      search({ ...input, direction: "ignore" }).paths[0].hops[0].relations,
    ).toStrictEqual([{ relationId: "r", reversed: true }]);
  });

  it("通れる平行辺をまとめ、自己参照と重複を除く", () => {
    const relations = [
      row("b", "t", "s", "symmetric"),
      row("a", "t", "s"),
      row("Z", "s", "t"),
      row("b", "t", "s", "symmetric"),
      row("x", "s", "s"),
      row("y", "t", "t"),
    ];
    const forward = { relationId: "Z", reversed: false };
    const symmetric = { relationId: "b", reversed: true };
    for (const direction of ["follow", "ignore"] as const) {
      const result = search({
        ...base,
        relations,
        direction,
        maxExpansions: 1,
      });
      expect(result).toStrictEqual({
        ...empty,
        paths: [
          {
            entryIds: ["s", "t"],
            hops: [
              {
                fromId: "s",
                toId: "t",
                relations:
                  direction === "follow"
                    ? [forward, symmetric]
                    : [forward, { relationId: "a", reversed: true }, symmetric],
              },
            ],
          },
        ],
      });
    }
  });

  it("端の不許可と不在を区別せず、許可済みの同一点は空にする", () => {
    for (const allowedEntryIds of [new Set(["s"]), new Set(["t"])]) {
      for (const relations of [base.relations, []]) {
        expect(
          findRelationPaths({ ...base, allowedEntryIds, relations }),
        ).toStrictEqual({ kind: "endpoint_unavailable" });
      }
    }
    expect(
      findRelationPaths({ ...base, startId: "x", endId: "x" }),
    ).toStrictEqual({ kind: "endpoint_unavailable" });
    expect(search({ ...base, endId: "s" })).toStrictEqual(empty);
    expect(search({ ...base, relations: [] })).toStrictEqual(empty);
  });

  it.each(["maxHops", "maxPaths", "maxExpansions"])(
    "%s を端より先に検査する",
    (key) => {
      for (const value of [0, -1, 1.5, Infinity, NaN, undefined]) {
        expect(() =>
          findRelationPaths({ ...base, startId: "x", [key]: value }),
        ).toThrow(RangeError);
      }
    },
  );

  // L=1: t、L=2: a,t、L=3: a と b,c,t。Z は t からの逆向きの辺しかなく、t に届かない。
  const limits = {
    ...base,
    relations: [
      ...base.relations,
      row("3", "s", "t"),
      row("4", "s", "b"),
      row("5", "b", "c"),
      row("6", "c", "t"),
      row("7", "s", "Z"),
      row("8", "t", "Z"),
      row("9", "a", "s"),
    ],
  };

  it("再展開も数え、届かない枝や既訪問の点では次の走査を始めない", () => {
    const full = search({ ...limits, maxPaths: 3, maxExpansions: 7 });
    expect(full.paths.map((path) => path.entryIds)).toStrictEqual([
      ["s", "t"],
      ["s", "a", "t"],
      ["s", "b", "c", "t"],
    ]);
    expect(full).toMatchObject({
      pathLimitReached: false,
      expansionLimitReached: false,
    });
    expect(search({ ...limits, maxHops: 2, maxExpansions: 3 })).toStrictEqual({
      ...empty,
      paths: full.paths.slice(0, 2),
    });
    expect(search({ ...base, maxHops: 1 })).toStrictEqual(empty);
    expect(search({ ...base, maxExpansions: 1 })).toStrictEqual({
      ...empty,
      expansionLimitReached: true,
    });
  });

  it("上限の次の道を見つけるまでは展開の打ち切りを優先する", () => {
    const paths = search(limits).paths.slice(0, 2);
    expect(search({ ...limits, maxPaths: 2, maxExpansions: 6 })).toStrictEqual({
      ...empty,
      paths,
      expansionLimitReached: true,
    });
    expect(search({ ...limits, maxPaths: 2, maxExpansions: 7 })).toStrictEqual({
      ...empty,
      paths,
      pathLimitReached: true,
    });
  });
});

function randomIndex(seed: number) {
  return (size: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * size);
  };
}

function graph(ids: string[], count: number, pick: (size: number) => number) {
  return Array.from({ length: count }, (_, i) =>
    row(
      String(i),
      ids[pick(ids.length)],
      ids[pick(ids.length)],
      pick(3) ? "directed" : "symmetric",
    ),
  );
}

const ids = ["s", "a", "b", "c", "t", "x", "y"];
const pick = randomIndex(12345);
const samples = Array.from(
  { length: 240 },
  (): RelationPathSearchInput => ({
    ...base,
    allowedEntryIds: new Set(ids.slice(0, 5)),
    relations: graph(ids, 10 + pick(15), pick),
    direction: pick(2) ? "follow" : "ignore",
    maxHops: 2 + pick(3),
  }),
);

describe("合成グラフ", () => {
  it("許可外の点と入力順は道にも打ち切りにも影響しない", () => {
    const limit = randomIndex(54321);
    const counts = { excluded: 0, found: 0, pathLimit: 0, expansionLimit: 0 };
    for (const sample of samples) {
      const { allowedEntryIds, relations } = sample;
      const all = search({ ...sample, allowedEntryIds: new Set(ids) });
      if (
        all.paths.some((path) =>
          path.entryIds.some((id) => !allowedEntryIds.has(id)),
        )
      ) {
        counts.excluded++;
      }
      const input = {
        ...sample,
        maxPaths: 1 + limit(2),
        maxExpansions: limit(2) ? 1 + limit(4) : 100,
      };
      const result = search(input);
      const filtered = relations.filter(
        ({ fromCodexId, toCodexId }) =>
          allowedEntryIds.has(fromCodexId) && allowedEntryIds.has(toCodexId),
      );
      expect(result).toStrictEqual(search({ ...input, relations: filtered }));
      expect(result).toStrictEqual(
        search({ ...input, relations: [...relations].reverse() }),
      );
      if (result.paths.length) counts.found++;
      if (result.pathLimitReached) counts.pathLimit++;
      if (result.expansionLimitReached) counts.expansionLimit++;
    }
    for (const [key, count] of Object.entries(counts))
      expect(count, key).toBeGreaterThanOrEqual(20);
  });

  it.each(["maxPaths", "maxExpansions"] as const)(
    "%s を増やすと先頭部分が伸びる",
    (key) => {
      let partial = 0;
      for (const sample of samples) {
        const full = search(sample);
        expect(full).toMatchObject({
          pathLimitReached: false,
          expansionLimitReached: false,
        });
        let previous = 0;
        for (let limit = 1; limit <= 100; limit++) {
          const result = search({ ...sample, [key]: limit });
          const n = result.paths.length;
          expect(n).toBeGreaterThanOrEqual(previous);
          expect(result.paths).toStrictEqual(full.paths.slice(0, n));
          previous = n;
          expect(result.pathLimitReached).toBe(
            key === "maxPaths" && limit < full.paths.length,
          );
          if (key === "maxPaths")
            expect(result.expansionLimitReached).toBe(false);
          if (!result.pathLimitReached && !result.expansionLimitReached) break;
          if (n > 0 && n < full.paths.length) partial++;
        }
        expect(previous).toBe(full.paths.length);
      }
      expect(partial).toBeGreaterThan(0);
    },
  );

  it("6 段の道を、途中の輪があっても落とさない", () => {
    const edges = "s>n1,n1>t,n1>n0,n0>n2,n2>n3,n3>n2,n3>n4,n4>t"
      .split(",")
      .map((edge) => edge.split(">"));
    const result = findRelationPaths({
      relations: edges.map(([from, to], i) =>
        row(String(i), from, to, "directed"),
      ),
      allowedEntryIds: new Set(edges.flat()),
      startId: "s",
      endId: "t",
      direction: "follow",
      maxHops: 6,
      maxPaths: 20,
      maxExpansions: 10000,
    });
    expect(
      result.kind === "searched" &&
        result.paths.map((path) => path.entryIds.join(">")),
    ).toStrictEqual(["s>n1>t", "s>n1>n0>n2>n3>n4>t"]);
  });

  it("500 項目・2000 関係を探索する", () => {
    const entries = Array.from({ length: 500 }, (_, i) => String(i));
    const input: RelationPathSearchInput = {
      relations: graph(entries, 2000, randomIndex(67890)),
      allowedEntryIds: new Set(entries),
      startId: "0",
      endId: "499",
      direction: "ignore",
      maxHops: 6,
      maxPaths: 20,
      maxExpansions: 200000,
    };
    const start = performance.now();
    const result = findRelationPaths(input);
    console.log(`500/2000: ${performance.now() - start} ms`);
    expect(result.kind).toBe("searched");
  }, 30000);
});

// 候補を毎回走査する版を比較用に固定し、制限なしの展開数も記録する。
function compareIds(a: string, b: string) {
  return a === b ? 0 : a < b ? -1 : 1;
}

function buildGraph({
  relations,
  allowedEntryIds,
  direction,
}: RelationPathSearchInput) {
  type Relation = RelationPathHop["relations"][number];
  const groups = new Map<string, Map<string, Relation[]>>();
  const incoming = new Map<string, string[]>();

  function add(
    fromId: string,
    toId: string,
    relationId: string,
    reversed: boolean,
  ) {
    const neighbors = groups.get(fromId) ?? new Map<string, Relation[]>();
    groups.set(fromId, neighbors);
    const parallel = neighbors.get(toId) ?? [];
    if (!parallel.length) {
      neighbors.set(toId, parallel);
      const sources = incoming.get(toId) ?? [];
      sources.push(fromId);
      incoming.set(toId, sources);
    }
    parallel.push({ relationId, reversed });
  }

  const seen = new Set<string>();
  for (const {
    id,
    fromCodexId: from,
    toCodexId: to,
    directionality,
  } of relations) {
    if (!allowedEntryIds.has(from) || !allowedEntryIds.has(to)) continue;
    if (from === to || seen.has(id)) continue;
    seen.add(id);
    add(from, to, id, false);
    if (direction === "ignore" || directionality === "symmetric")
      add(to, from, id, true);
  }

  const outgoing = new Map<string, RelationPathHop[]>();
  for (const [fromId, neighbors] of groups) {
    const hops: RelationPathHop[] = [];
    for (const [toId, parallel] of neighbors) {
      parallel.sort((a, b) => compareIds(a.relationId, b.relationId));
      hops.push({ fromId, toId, relations: parallel });
    }
    outgoing.set(
      fromId,
      hops.sort((a, b) => compareIds(a.toId, b.toId)),
    );
  }
  return { outgoing, incoming };
}

function distancesToEnd(incoming: Map<string, string[]>, endId: string) {
  const distances = new Map([[endId, 0]]);
  const queue = [endId];
  for (const id of queue) {
    const distance = distances.get(id)! + 1;
    for (const source of incoming.get(id) ?? []) {
      if (distances.has(source)) continue;
      distances.set(source, distance);
      queue.push(source);
    }
  }
  return distances;
}

function referenceFindRelationPaths(
  input: RelationPathSearchInput,
  meter = { expansions: 0 },
): RelationPathSearchResult {
  const { startId, endId, allowedEntryIds, maxHops, maxPaths, maxExpansions } =
    input;
  for (const limit of [maxHops, maxPaths, maxExpansions]) {
    if (!Number.isInteger(limit) || limit < 1)
      throw new RangeError("Expected a positive integer");
  }
  if (!allowedEntryIds.has(startId) || !allowedEntryIds.has(endId)) {
    return { kind: "endpoint_unavailable" };
  }

  const paths: RelationPath[] = [];
  const result = {
    kind: "searched" as const,
    paths,
    pathLimitReached: false,
    expansionLimitReached: false,
  };
  if (startId === endId) return result;

  const { outgoing, incoming } = buildGraph(input);
  const distances = distancesToEnd(incoming, endId);
  if (!distances.has(startId)) return result;

  let expansions = 0;
  for (let length = 1; length <= maxHops; length++) {
    let mayBeLonger = false;
    // 各段の次の候補だけを保持し、訪問集合の挿入順を現在の項目列として使う。
    const visited = new Set([startId]);
    const hops: RelationPathHop[] = [];
    const stack = [outgoing.get(startId)!.values()];
    while (stack.length) {
      const next = stack[stack.length - 1].next();
      if (next.done) {
        stack.pop();
        const last = hops.pop();
        if (last) visited.delete(last.toId);
        continue;
      }

      const hop = next.value;
      const { toId } = hop;
      const remaining = length - hops.length - 1;
      if (toId === endId) {
        if (remaining !== 0) continue;
      } else {
        if (visited.has(toId)) continue;
        const distance = distances.get(toId);
        if (distance === undefined) continue;
        if (distance > remaining) {
          mayBeLonger = true;
          continue;
        }
      }

      if (expansions === maxExpansions)
        return { ...result, expansionLimitReached: true };
      expansions++;
      meter.expansions = expansions;
      if (toId === endId) {
        if (paths.length === maxPaths)
          return { ...result, pathLimitReached: true };
        paths.push({ entryIds: [...visited, endId], hops: [...hops, hop] });
      } else {
        visited.add(toId);
        hops.push(hop);
        stack.push(outgoing.get(toId)!.values());
      }
    }
    if (!mayBeLonger) break;
  }
  return result;
}

it("候補を毎回走査した場合と道の順序と上限判定が一致する", () => {
  const counts = {
    directed: 0,
    symmetric: 0,
    parallel: 0,
    cycle: 0,
    excluded: 0,
    direct: 0,
    follow: 0,
    ignore: 0,
    unavailable: 0,
    comparisons: 0,
    swept: 0,
    fullBoundaryGrid: 0,
  };
  function compare(input: RelationPathSearchInput) {
    const expected = referenceFindRelationPaths(input);
    expect(findRelationPaths(input)).toStrictEqual(expected);
    if (expected.kind === "endpoint_unavailable") counts.unavailable++;
    counts.comparisons++;
  }

  for (const sample of samples) {
    const edges = sample.relations.filter((r) => r.fromCodexId !== r.toCodexId);
    const allowed = edges.filter(
      ({ fromCodexId, toCodexId }) =>
        sample.allowedEntryIds.has(fromCodexId) &&
        sample.allowedEntryIds.has(toCodexId),
    );
    if (allowed.length < edges.length) counts.excluded++;
    if (allowed.some((r) => r.directionality === "directed")) counts.directed++;
    if (allowed.some((r) => r.directionality === "symmetric"))
      counts.symmetric++;
    compare({ ...sample, endId: "x" });

    for (const direction of ["follow", "ignore"] as const) {
      counts[direction]++;
      const input = { ...sample, direction };
      const meter = { expansions: 0 };
      const full = referenceFindRelationPaths(input, meter);
      if (
        full.kind !== "searched" ||
        full.pathLimitReached ||
        full.expansionLimitReached
      )
        throw new Error("比較用の探索が完了しなかった");
      if (full.paths.some((p) => p.hops.length === 1)) counts.direct++;
      if (
        full.paths.some((p) => p.hops.some((hop) => hop.relations.length > 1))
      )
        counts.parallel++;
      const { outgoing } = buildGraph(input);
      const connects = (from: string, to: string) =>
        outgoing.get(from)?.some((hop) => hop.toId === to);
      if (connects("s", "a") && connects("a", "b") && connects("b", "s"))
        counts.cycle++;

      const { expansions } = meter;
      const paths = full.paths.length;
      for (
        let maxExpansions = 1;
        maxExpansions <= expansions;
        maxExpansions++
      ) {
        compare({ ...input, maxExpansions });
        counts.swept++;
      }
      let combinations = 0;
      for (const maxExpansions of [
        expansions - 1,
        expansions,
        expansions + 1,
      ]) {
        if (maxExpansions < 1) continue;
        for (const maxPaths of [paths - 1, paths, paths + 1]) {
          if (maxPaths < 1) continue;
          compare({ ...input, maxExpansions, maxPaths });
          combinations++;
        }
      }
      if (combinations === 9) counts.fullBoundaryGrid++;
    }
  }
  console.log(counts);
  for (const [key, count] of Object.entries(counts))
    expect(count, key).toBeGreaterThan(0);
});
