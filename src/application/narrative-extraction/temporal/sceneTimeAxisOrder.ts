import type { Binding } from "@/features/editor/sceneMeta/sceneScopeTypes";
import { temporalTimelineKey } from "@/features/narrative-extraction/temporal/timeline";
import { cmpKeys } from "@/features/tree/fractionalIndex";
import { isNonEmpty } from "./adapterTypes";
import type { StoryOrderDomainRow } from "./storyOrderAdapter";
import { timeAxisKey } from "./timeAxisKey";

type Scene = Pick<StoryOrderDomainRow, "sceneId" | "storyTimeOrder"> &
  Pick<Binding, "queryIdentity">;

/** Adjacent story-order pairs within each axis of one project. */
export function sceneTimeAxisOrder(scenes: readonly Scene[]) {
  const seen = new Set<string>();
  const groups = new Map<string, Map<string, string[]>>();
  for (const { sceneId, storyTimeOrder, queryIdentity } of scenes) {
    if (!isNonEmpty(sceneId) || seen.has(sceneId)) continue;
    const order = storyTimeOrder?.trim();
    // Like the story-order adapter, blank rows reserve the id; invalid rows do not.
    if (order && !isNonEmpty(storyTimeOrder)) continue;
    seen.add(sceneId);
    if (!order) continue;
    const axis = timeAxisKey(queryIdentity);
    if (!axis) continue;
    const key = temporalTimelineKey(axis);
    const buckets = groups.get(key) ?? new Map<string, string[]>();
    groups.set(key, buckets);
    const bucket = buckets.get(order) ?? [];
    bucket.push(sceneId);
    buckets.set(order, bucket);
  }

  const pairs: [before: string, after: string][] = [];
  for (const buckets of groups.values()) {
    let previous: string[] = [];
    for (const order of [...buckets.keys()].sort(cmpKeys)) {
      const current = buckets.get(order)!.sort();
      for (const left of previous) {
        for (const right of current) pairs.push([left, right]);
      }
      previous = current;
    }
  }
  return pairs;
}
