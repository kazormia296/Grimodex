// @vitest-environment node
import { describe, expect, it } from "vitest";
import i18next from "@/lib/i18n";
import { buildDroppedItemRows, droppedReasonKey } from "./d4DroppedItemRows";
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

const KEYS = {
  duplicate: "plotThread.reviewExtract.dropped.duplicateMarker",
  emptyRefs: "plotThread.reviewExtract.dropped.emptyRefs",
  createNew: "plotThread.reviewExtract.dropped.createNewExistingMarker",
  unknown: "plotThread.reviewExtract.dropped.unknownReason",
  sceneUnavailable: "plotThread.reviewExtract.dropped.sceneUnavailable",
};

describe("buildDroppedItemRows", () => {
  it("returns no rows for no drops", () => {
    expect(buildDroppedItemRows([], sceneNameOf)).toStrictEqual([]);
  });

  it("gives a row with the key of the duplicate-marker reason and the counts", () => {
    expect(buildDroppedItemRows([drop], sceneNameOf)).toStrictEqual([
      {
        sceneName: "駅前",
        sceneUnavailableKey: null,
        reasonKey: KEYS.duplicate,
        beforeCount: 3,
        afterCount: 2,
      },
    ]);
  });

  it("gives the scene-unavailable key when the scene name is missing", () => {
    expect(buildDroppedItemRows([drop], () => null)[0]).toStrictEqual({
      sceneName: null,
      sceneUnavailableKey: KEYS.sceneUnavailable,
      reasonKey: KEYS.duplicate,
      beforeCount: 3,
      afterCount: 2,
    });
  });

  it("omits the counts when the drop has none", () => {
    const row = buildDroppedItemRows(
      [
        {
          documentRef: "scene-1",
          phaseType: "introduce",
          ref: "",
          reason: "empty-refs",
          index: 0,
        },
      ],
      sceneNameOf,
    )[0];
    expect("beforeCount" in row).toBe(false);
    expect("afterCount" in row).toBe(false);
  });

  it("maps each upstream reason to its own key", () => {
    expect(droppedReasonKey("empty-refs")).toBe(KEYS.emptyRefs);
    expect(droppedReasonKey("create-new-existing-marker")).toBe(KEYS.createNew);
    expect(droppedReasonKey("duplicate-marker")).toBe(KEYS.duplicate);
  });

  it("every key exists in both the Japanese and the English dictionaries", () => {
    for (const key of Object.values(KEYS)) {
      expect(i18next.getResource("ja", "translation", key)).toEqual(
        expect.any(String),
      );
      expect(i18next.getResource("en", "translation", key)).toEqual(
        expect.any(String),
      );
    }
  });

  it("keeps the approved copy in both languages", () => {
    expect(i18next.t(KEYS.duplicate, { lng: "ja" })).toBe(
      "同じ場面の参照を 1 つにまとめた",
    );
    expect(i18next.t(KEYS.duplicate, { lng: "en" })).toBe(
      "Merged duplicate references in this scene",
    );
    expect(i18next.t(KEYS.unknown, { lng: "ja" })).toBe(
      "理由を確かめられませんでした",
    );
    expect(i18next.t(KEYS.unknown, { lng: "en" })).toBe(
      "The reason could not be confirmed",
    );
    expect(i18next.t(KEYS.sceneUnavailable, { lng: "ja" })).toBe(
      "場面を確かめられない",
    );
    expect(i18next.t(KEYS.sceneUnavailable, { lng: "en" })).toBe(
      "Could not verify the scene",
    );
    expect(i18next.t(KEYS.emptyRefs, { lng: "ja" })).toBe(
      "根拠の参照が空のため、この候補を外しました。",
    );
    expect(i18next.t(KEYS.emptyRefs, { lng: "en" })).toBe(
      "This candidate was removed because it has no references.",
    );
    expect(i18next.t(KEYS.createNew, { lng: "ja" })).toBe(
      "同じ印が既にあるため、新しく作らず外しました。",
    );
    expect(i18next.t(KEYS.createNew, { lng: "en" })).toBe(
      "A matching marker already exists, so it was not created again.",
    );
  });
});
