import type { D4PlotPayloadResult } from "./d4PlotReviewPayload";

type DroppedItems = Extract<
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

const KEY_PREFIX = "plotThread.reviewExtract.dropped";

/*
 * Maps an upstream drop reason to a display key. Only duplicate-marker has its own text.
 * empty-refs and create-new-existing-marker use the existing fallback key until a
 * dedicated text is decided.
 */
export function droppedReasonKey(
  reason: DroppedItems[number]["reason"],
): string {
  switch (reason) {
    case "duplicate-marker":
      return `${KEY_PREFIX}.duplicateMarker`;
    case "empty-refs":
    case "create-new-existing-marker":
      return `${KEY_PREFIX}.unknownReason`;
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
