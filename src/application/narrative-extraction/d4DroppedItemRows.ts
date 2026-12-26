import type { D4PlotPayloadResult } from "./d4PlotReviewPayload";

type DroppedItems = Extract<D4PlotPayloadResult, { readonly ok: true }>["drops"];

export interface DroppedItemRow {
  readonly sceneName: string | null;
  readonly sceneNameUnavailable: "場面を確かめられない" | null;
  readonly reasonJa: string;
  readonly reasonEn: string;
  readonly beforeCount?: number;
  readonly afterCount?: number;
}

export function buildDroppedItemRows(
  drops: DroppedItems,
  sceneNameOf: (documentRef: string) => string | null,
): DroppedItemRow[] {
  return drops.map((drop) => {
    const sceneName = sceneNameOf(drop.documentRef);
    const reason =
      drop.reason === "duplicate-marker"
        ? {
            reasonJa: "同じ場面の参照を 1 つにまとめた",
            reasonEn: "Merged duplicate references in this scene",
          }
        : {
            reasonJa: "理由を確かめられませんでした",
            reasonEn: "The reason could not be confirmed",
          };
    return {
      sceneName,
      sceneNameUnavailable: sceneName === null ? "場面を確かめられない" : null,
      ...reason,
      ...(drop.beforeCount !== undefined && { beforeCount: drop.beforeCount }),
      ...(drop.afterCount !== undefined && { afterCount: drop.afterCount }),
    };
  });
}
