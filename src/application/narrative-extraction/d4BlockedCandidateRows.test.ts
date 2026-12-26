import { describe, expect, it } from "vitest";
import { buildBlockedCandidateRow } from "./d4BlockedCandidateRows";

describe("buildBlockedCandidateRow", () => {
  it("does not build a row when the candidate is not blocked", () => {
    expect(
      buildBlockedCandidateRow({
        blocked: false,
        conflictingCount: 2,
        locale: "ja",
      }),
    ).toBeNull();
  });

  it.each([
    ["ja", "衝突した参照：2 件"],
    ["en", "Conflicting references: 2"],
  ] as const)("includes the count in %s", (locale, expected) => {
    expect(
      buildBlockedCandidateRow({ blocked: true, conflictingCount: 2, locale }),
    ).toMatchObject({
      heading:
        locale === "ja"
          ? "この候補は止めています"
          : "This candidate is on hold",
      line:
        locale === "ja"
          ? "この候補の参照が、ほかの候補と衝突し、作者が決めるまで保留されています。"
          : "References in this candidate conflict with other candidates. It stays on hold until you decide.",
      detail: expected,
    });
  });

  it.each([null, 0, 1.5])(
    "uses the unconfirmed reason for count %s",
    (conflictingCount) => {
      expect(
        buildBlockedCandidateRow({
          blocked: true,
          conflictingCount,
          locale: "ja",
        }),
      ).toMatchObject({
        detail:
          "保留の理由を確かめられませんでした。元の候補をもう一度確認してください。",
      });
      expect(
        buildBlockedCandidateRow({
          blocked: true,
          conflictingCount,
          locale: "en",
        }),
      ).toMatchObject({
        detail:
          "The reason for the hold could not be confirmed. Please review the original candidate again.",
      });
    },
  );
});
