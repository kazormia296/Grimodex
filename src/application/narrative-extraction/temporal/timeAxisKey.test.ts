import { expect, it } from "vitest";
import { isTemporalTimelineRef } from "@/features/narrative-extraction/temporal/timeline";
import { MAIN_LINE_REFS, scopeDefaultAxes } from "@/lib/sceneScopeDefault";
import { timeAxisKey } from "./timeAxisKey";

const main = scopeDefaultAxes(MAIN_LINE_REFS);
const axes = ["timeline", "worldline", "narrativeLayer"] as const;

it.each([
  [
    "the main timeline",
    { kind: "exact", ref: "timeline:main" },
    { kind: "primary" },
  ],
  [
    "an alternate timeline",
    { kind: "exact", ref: "a:b/c" },
    {
      kind: "alternate",
      key: "a%3Ab%2Fc:worldline%3Aprime:layer%3Amanuscript",
    },
  ],
  ["an unspecified timeline", { kind: "any" }, null],
  ["a control character", { kind: "exact", ref: "a\tb" }, null],
  ["a lone surrogate", { kind: "exact", ref: "\ud800" }, null],
] as const)("returns the expected axis for %s", (_, timeline, expected) => {
  expect(timeAxisKey({ ...main, timeline })).toEqual(expected);
});

it("recognizes the three main line refs", () => {
  expect(timeAxisKey(main)).toEqual({ kind: "primary" });
});

it("encodes all three alternate refs without delimiter collisions", () => {
  const refs = { timeline: "a:b", worldline: "c", narrativeLayer: "語り %🌙" };
  const key = timeAxisKey(scopeDefaultAxes(refs));
  expect(key).toEqual(timeAxisKey(scopeDefaultAxes({ ...refs })));
  expect(isTemporalTimelineRef(key)).toBe(true);
  expect(key?.kind).toBe("alternate");
  if (key?.kind !== "alternate") throw new Error("Expected alternate");
  expect(key.key.split(":").map(decodeURIComponent)).toEqual(
    Object.values(refs),
  );
  for (const axis of axes) {
    expect(
      timeAxisKey(scopeDefaultAxes({ ...refs, [axis]: "other" })),
    ).not.toEqual(key);
  }
  expect(
    timeAxisKey(scopeDefaultAxes({ ...refs, timeline: "a", worldline: "b:c" })),
  ).not.toEqual(key);
});

it.each(axes)("requires an exact %s", (axis) => {
  expect(timeAxisKey({ ...main, [axis]: { kind: "any" } })).toBeNull();
  expect(
    timeAxisKey({ ...main, [axis]: { kind: "unresolved", reason: "unset" } }),
  ).toBeNull();
});

it.each(axes)("rejects invalid %s refs before encoding", (axis) => {
  for (const ref of ["a\ud800", "\udc00", "a\tb", "a\u0085"]) {
    expect(timeAxisKey({ ...main, [axis]: { kind: "exact", ref } })).toBeNull();
  }
});
