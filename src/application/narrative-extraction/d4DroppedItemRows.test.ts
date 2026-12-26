// @vitest-environment node
import { describe, expect, it } from "vitest";
import i18next from "@/lib/i18n";
import { buildDroppedItemRows } from "./d4DroppedItemRows";
import type { D4PlotPayloadResult } from "./d4PlotReviewPayload";

type Drops = Extract<D4PlotPayloadResult, { readonly ok: true }>["drops"];

const drop: Drops[number] = {
  documentRef: "scene-1",
  phaseType: "introduce",
  ref: "marker-1",
  reason: "duplicate-marker",
  index: 1,
  beforeCount: 3,
  afterCount: 2,
};

const sceneNameOf = (documentRef: string) =>
  documentRef === "scene-1" ? "駅前" : null;

describe("buildDroppedItemRows", () => {
  it("keeps the dropped-row copy unchanged in the locales", () => {
    expect(
      i18next.t("plotThread.reviewExtract.dropped.duplicateMarker", {
        lng: "ja",
      }),
    ).toBe("同じ場面の参照を 1 つにまとめた");
    expect(
      i18next.t("plotThread.reviewExtract.dropped.duplicateMarker", {
        lng: "en",
      }),
    ).toBe("Merged duplicate references in this scene");
    expect(
      i18next.t("plotThread.reviewExtract.dropped.unknownReason", {
        lng: "ja",
      }),
    ).toBe("理由を確かめられませんでした");
    expect(
      i18next.t("plotThread.reviewExtract.dropped.unknownReason", {
        lng: "en",
      }),
    ).toBe("The reason could not be confirmed");
    expect(
      i18next.t("plotThread.reviewExtract.dropped.sceneUnavailable", {
        lng: "ja",
      }),
    ).toBe("場面を確かめられない");
  });

  it("returns no rows for no drops", () => {
    expect(buildDroppedItemRows([], sceneNameOf)).toStrictEqual([]);
  });

  it("includes scene, bilingual reason, and counts", () => {
    expect(buildDroppedItemRows([drop], sceneNameOf)).toStrictEqual([
      {
        sceneName: "駅前",
        sceneNameUnavailable: null,
        reasonJa: i18next.t(
          "plotThread.reviewExtract.dropped.duplicateMarker",
          {
            lng: "ja",
          },
        ),
        reasonEn: i18next.t(
          "plotThread.reviewExtract.dropped.duplicateMarker",
          {
            lng: "en",
          },
        ),
        beforeCount: 3,
        afterCount: 2,
      },
    ]);
  });

  it("keeps the row when the scene name is unavailable", () => {
    expect(buildDroppedItemRows([drop], () => null)).toStrictEqual([
      {
        sceneName: null,
        sceneNameUnavailable: i18next.t(
          "plotThread.reviewExtract.dropped.sceneUnavailable",
        ),
        reasonJa: i18next.t(
          "plotThread.reviewExtract.dropped.duplicateMarker",
          {
            lng: "ja",
          },
        ),
        reasonEn: i18next.t(
          "plotThread.reviewExtract.dropped.duplicateMarker",
          {
            lng: "en",
          },
        ),
        beforeCount: 3,
        afterCount: 2,
      },
    ]);
  });

  it("shows a fixed reason for unknown reason strings", () => {
    const unknown = {
      ...drop,
      reason: "future-reason",
    } as unknown as Drops[number];
    expect(buildDroppedItemRows([unknown], sceneNameOf)[0]).toMatchObject({
      reasonJa: i18next.t("plotThread.reviewExtract.dropped.unknownReason", {
        lng: "ja",
      }),
      reasonEn: i18next.t("plotThread.reviewExtract.dropped.unknownReason", {
        lng: "en",
      }),
    });
  });

  it("returns one row for every drop", () => {
    expect(buildDroppedItemRows([drop, drop, drop], sceneNameOf)).toHaveLength(
      3,
    );
  });
});
