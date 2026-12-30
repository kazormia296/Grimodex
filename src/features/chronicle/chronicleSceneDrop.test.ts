import { generateKeyBetween } from "fractional-indexing";
import { describe, expect, it } from "vitest";
import { planTiedStoryTimeDrop } from "@/features/timeline/storyTimeDrop";
import { planChronicleSceneDrop } from "./chronicleSceneDrop";

const scenes = [
  { id: "a", storyTimeOrder: "a0" },
  { id: "b", storyTimeOrder: "a1" },
  { id: "c", storyTimeOrder: "a1" },
  { id: "d", storyTimeOrder: "a2" },
  { id: "u", storyTimeOrder: null },
];

describe("planChronicleSceneDrop", () => {
  it.each([
    ["d", 0, null, "a0"],
    ["a", 3, "a1", "a2"],
    ["u", 4, "a2", null],
  ] as const)(
    "%s を位置 %i に落とすときは移動元を除いて間の値を作る",
    (id, at, prev, next) => {
      expect(planChronicleSceneDrop(scenes, id, at)).toEqual([
        { id, order: generateKeyBetween(prev, next) },
      ]);
    },
  );

  it("同値の間なら Timeline と同じ場面を同じ順で振り直す", () => {
    expect(planChronicleSceneDrop(scenes, "u", 2)).toEqual(
      planTiedStoryTimeDrop(scenes.slice(0, 4), "u", "c"),
    );
  });

  it("全て未設定でも先頭に置ける", () => {
    expect(planChronicleSceneDrop([scenes[4]], "u", 0)).toEqual([
      { id: "u", order: generateKeyBetween(null, null) },
    ]);
  });

  it("元の位置や一覧にない場面なら書かない", () => {
    expect(planChronicleSceneDrop(scenes, "b", 2)).toEqual([]);
    expect(planChronicleSceneDrop(scenes, "missing", 0)).toEqual([]);
  });
});
