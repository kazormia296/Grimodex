import { generateKeyBetween } from "fractional-indexing";
import {
  planTiedStoryTimeDrop,
  type StoryTimeWrite,
} from "@/features/timeline/storyTimeDrop";
import type { TreeNodeData } from "@/features/tree/types";

/** at は移動元を取り除く前の、作中順がある場面の間の位置。 */
export function planChronicleSceneDrop(
  scenes: readonly Pick<TreeNodeData, "id" | "storyTimeOrder">[],
  movedId: string,
  at: number,
): StoryTimeWrite[] {
  const from = scenes.findIndex(({ id }) => id === movedId);
  const scheduled = scenes.filter((scene) => scene.storyTimeOrder !== null);
  if (from < 0 || at < 0 || at > scheduled.length) return [];
  if (from < scheduled.length && (at === from || at === from + 1)) return [];

  const prev = scheduled[at - 1]?.storyTimeOrder ?? null;
  const next = scheduled[at];
  return prev !== null && prev === next?.storyTimeOrder
    ? planTiedStoryTimeDrop(scheduled, movedId, next.id)
    : [
        {
          id: movedId,
          order: generateKeyBetween(prev, next?.storyTimeOrder ?? null),
        },
      ];
}
