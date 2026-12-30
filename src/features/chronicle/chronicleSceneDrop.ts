import { generateKeyBetween } from "fractional-indexing";
import {
  planTiedStoryTimeDrop,
  type StoryTimeWrite,
} from "@/features/timeline/storyTimeDrop";
import type { TreeNodeData } from "@/features/tree/types";

type Scene = Pick<TreeNodeData, "id" | "storyTimeOrder">;

/** at は移動元を取り除く前の表示位置。同値の振り直しだけは Timeline と同じ全場面を使う。 */
export function planChronicleSceneDrop(
  { visible, all }: { visible: readonly Scene[]; all: readonly Scene[] },
  movedId: string,
  at: number,
): StoryTimeWrite[] {
  const from = visible.findIndex(({ id }) => id === movedId);
  const scheduled = visible.filter((scene) => scene.storyTimeOrder !== null);
  if (from < 0 || at < 0 || at > scheduled.length) return [];
  if (from < scheduled.length && (at === from || at === from + 1)) return [];

  const prev = scheduled[at - 1]?.storyTimeOrder ?? null;
  const next = scheduled[at];
  return prev !== null && prev === next?.storyTimeOrder
    ? planTiedStoryTimeDrop(
        all.filter((scene) => scene.storyTimeOrder !== null),
        movedId,
        next.id,
      )
    : [
        {
          id: movedId,
          order: generateKeyBetween(prev, next?.storyTimeOrder ?? null),
        },
      ];
}
