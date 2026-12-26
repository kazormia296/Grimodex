import i18next from "@/lib/i18n";
import type { D4PlotPayloadResult } from "./d4PlotReviewPayload";

type DroppedItems = Extract<
  D4PlotPayloadResult,
  { readonly ok: true }
>["drops"];

export interface DroppedItemRow {
  readonly sceneName: string | null;
  readonly sceneNameUnavailable: string | null;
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
            reasonJa: i18next.t(
              "plotThread.reviewExtract.dropped.duplicateMarker",
              { lng: "ja" },
            ),
            reasonEn: i18next.t(
              "plotThread.reviewExtract.dropped.duplicateMarker",
              { lng: "en" },
            ),
          }
        : {
            reasonJa: i18next.t(
              "plotThread.reviewExtract.dropped.unknownReason",
              {
                lng: "ja",
              },
            ),
            reasonEn: i18next.t(
              "plotThread.reviewExtract.dropped.unknownReason",
              {
                lng: "en",
              },
            ),
          };
    return {
      sceneName,
      sceneNameUnavailable:
        sceneName === null
          ? i18next.t("plotThread.reviewExtract.dropped.sceneUnavailable")
          : null,
      ...reason,
      ...(drop.beforeCount !== undefined && { beforeCount: drop.beforeCount }),
      ...(drop.afterCount !== undefined && { afterCount: drop.afterCount }),
    };
  });
}
