import { describe, expect, it } from "vitest";
import {
  findRelationPaths,
  type RelationPathRow,
  type RelationPathSearchInput,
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
