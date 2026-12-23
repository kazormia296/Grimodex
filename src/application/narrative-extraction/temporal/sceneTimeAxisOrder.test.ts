import { expect, it } from "vitest";
import type { Binding } from "@/features/editor/sceneMeta/sceneScopeTypes";
import { MAIN_LINE_REFS, scopeDefaultAxes } from "@/lib/sceneScopeDefault";
import { sceneTimeAxisOrder } from "./sceneTimeAxisOrder";

const main = scopeDefaultAxes(MAIN_LINE_REFS);
function row(
  sceneId: string,
  storyTimeOrder: string | null,
  queryIdentity: Binding["queryIdentity"] = main,
) {
  return { sceneId, storyTimeOrder, queryIdentity };
}
const a = row("a", "a0");
const b = row("b", "b0");

it("ignores absent and blank orders", () => {
  expect(
    sceneTimeAxisOrder([a, row("x", null), row("y", ""), row("z", "  ")]),
  ).toEqual([]);
});

it("leaves ties incomparable", () => {
  expect(sceneTimeAxisOrder([a, row("b", "a0")])).toEqual([]);
});

it.each(["timeline", "worldline", "narrativeLayer"])(
  "groups independently when only %s differs",
  (axis) => {
    const other = scopeDefaultAxes({ ...MAIN_LINE_REFS, [axis]: "other" });
    expect(
      sceneTimeAxisOrder([a, row("x", "a1", other), b, row("y", "c0", other)]),
    ).toEqual([
      ["a", "b"],
      ["x", "y"],
    ]);
  },
);

it("puts the earlier story key first regardless of input order", () => {
  expect(sceneTimeAxisOrder([b, a])).toEqual([["a", "b"]]);
});

it("skips an adjacent scene with an unresolved axis", () => {
  const unknown = { kind: "unresolved", reason: "unset" } as const;
  expect(
    sceneTimeAxisOrder([a, row("x", "a1", { ...main, timeline: unknown }), b]),
  ).toEqual([["a", "b"]]);
});

it("connects every pair of adjacent buckets but no distant pairs", () => {
  expect(sceneTimeAxisOrder([row("d", "c0"), row("c", "b0"), b, a])).toEqual([
    ["a", "b"],
    ["a", "c"],
    ["b", "d"],
    ["c", "d"],
  ]);
});

it("reserves ids for blank orders but not for malformed orders", () => {
  for (const empty of [null, " ", "\t"]) {
    expect(sceneTimeAxisOrder([row("a", empty), a, b])).toEqual([]);
  }
  for (const invalid of ["c\t0", "c\n0", "c\ud800", "\ta0"]) {
    expect(
      sceneTimeAxisOrder([row("x", invalid), row("a", invalid), a, b]),
    ).toEqual([["a", "b"]]);
  }
  expect(sceneTimeAxisOrder([a, row("a", "c0"), b])).toEqual([["a", "b"]]);
  expect(sceneTimeAxisOrder([row("a", " a0"), row("x", "a0 "), b])).toEqual([
    ["a", "b"],
    ["x", "b"],
  ]);
});
