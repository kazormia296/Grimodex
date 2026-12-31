import type { D4PlotPayloadResult } from "./d4PlotReviewPayload";
import type { ForeshadowReviewDrop } from "@/features/foreshadow/extraction/foreshadowReviewInput";

export type DroppedItems = Extract<
  D4PlotPayloadResult,
  { readonly ok: true }
>["drops"];

/*
 * Row for display. Holds i18n keys, not texts; the text is looked up at render time
 * in the current language.
 */
export interface DroppedItemRow {
  readonly sceneName: string | null;
  readonly sceneUnavailableKey: string | null;
  readonly reasonKey: string;
  readonly beforeCount?: number;
  readonly afterCount?: number;
}

export function buildForeshadowDroppedItemRows(
  drops: readonly ForeshadowReviewDrop[],
  sceneNameOf: (sceneId: string) => string | null,
): DroppedItemRow[] {
  return drops.map(({ sceneId, reason }) => ({
    sceneName: sceneId ? sceneNameOf(sceneId) : null,
    sceneUnavailableKey: null,
    reasonKey: `foreshadow.reviewExtract.dropped.${reason}`,
  }));
}

const KEY_PREFIX = "plotThread.reviewExtract.dropped";

/*
 * Maps an upstream drop reason to a display key. Each reason has its own text.
 */
export function droppedReasonKey(
  reason: DroppedItems[number]["reason"],
): string {
  switch (reason) {
    case "duplicate-marker":
      return `${KEY_PREFIX}.duplicateMarker`;
    case "empty-refs":
      return `${KEY_PREFIX}.emptyRefs`;
    case "create-new-existing-marker":
      return `${KEY_PREFIX}.createNewExistingMarker`;
    default: {
      const unhandled: never = reason;
      throw new Error(`unhandled D4 drop reason: ${String(unhandled)}`);
    }
  }
}

export function buildDroppedItemRows(
  drops: DroppedItems,
  sceneNameOf: (documentRef: string) => string | null,
): DroppedItemRow[] {
  return drops.map((drop) => {
    const sceneName = sceneNameOf(drop.documentRef);
    return {
      sceneName,
      sceneUnavailableKey:
        sceneName === null ? `${KEY_PREFIX}.sceneUnavailable` : null,
      reasonKey: droppedReasonKey(drop.reason),
      ...(drop.beforeCount !== undefined && { beforeCount: drop.beforeCount }),
      ...(drop.afterCount !== undefined && { afterCount: drop.afterCount }),
    };
  });
}
