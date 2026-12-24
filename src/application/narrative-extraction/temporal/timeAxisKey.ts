import type { Binding } from "@/features/editor/sceneMeta/sceneScopeTypes";
import { hasLoneSurrogate } from "@/features/narrative-extraction/source/digest";
import type { TemporalTimelineRef } from "@/features/narrative-extraction/temporal/timeline";
import type { MAIN_LINE_REFS } from "@/lib/sceneScopeDefault";

// Check the registry literals without loading the IPC wrapper.
const main = {
  timeline: "timeline:main",
  worldline: "worldline:prime",
  narrativeLayer: "layer:manuscript",
} satisfies typeof MAIN_LINE_REFS;

export function timeAxisKey({
  timeline,
  worldline,
  narrativeLayer,
}: Binding["queryIdentity"]): TemporalTimelineRef | null {
  if (
    timeline.kind !== "exact" ||
    worldline.kind !== "exact" ||
    narrativeLayer.kind !== "exact"
  )
    return null;
  if (
    timeline.ref === main.timeline &&
    worldline.ref === main.worldline &&
    narrativeLayer.ref === main.narrativeLayer
  )
    return { kind: "primary" };

  const refs = [timeline.ref, worldline.ref, narrativeLayer.ref];
  if (refs.some((ref) => hasLoneSurrogate(ref) || /\p{Cc}/u.test(ref)))
    return null;
  return { kind: "alternate", key: refs.map(encodeURIComponent).join(":") };
}
