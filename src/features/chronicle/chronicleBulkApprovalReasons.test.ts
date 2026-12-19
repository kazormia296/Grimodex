import i18next from "i18next";
import { describe, expect, it } from "vitest";
import { readLocaleJson } from "@/test-utils/localeJson";
import {
  describeBulkApprovalOutcomeReason,
  describeBulkApprovalReasons,
  describeCandidateEventsCount,
  hasReviewReason,
  orderProposalsForReview,
} from "./chronicleBulkApprovalReasons";

const identity = (_key: string, fallback: string) => fallback;

/** The count sentence as i18next would fill it: `{{count}}` is replaced. */
const counted = (
  _key: string,
  fallback: string,
  options: { readonly count: number },
) => fallback.replace("{{count}}", String(options.count));

describe("describeBulkApprovalReasons", () => {
  it("gives the author-facing sentence for each review reason (RR/1)", () => {
    const sentence = (code: string) =>
      describeBulkApprovalReasons(
        { eligible: false, reasons: [code as never] },
        identity,
      );
    expect(sentence("r1-narrative-frame")).toEqual([
      "回想・伝聞など、地の文の出来事ではありません",
    ]);
    expect(sentence("r2-attribution")).toEqual([
      "登場人物の発言や心の声の中の出来事です",
    ]);
    expect(sentence("r3-significance")).toEqual(["物語の大きな出来事です"]);
    expect(sentence("r4-actuality")).toEqual([
      "試みたが成らなかった／阻まれた出来事です",
    ]);
    expect(sentence("r0-material-unavailable")).toEqual([
      "確かめられませんでした",
    ]);
  });

  it("explains edited, evidence and child-revision reasons", () => {
    const sentence = (code: string) =>
      describeBulkApprovalReasons(
        { eligible: false, reasons: [code as never] },
        identity,
      );
    expect(sentence("edited")).toEqual(["編集した提案です"]);
    expect(sentence("evidence-unverified")).toEqual([
      "根拠の引用を本文で確かめられませんでした",
    ]);
    expect(sentence("reveal-scene-unresolved")).toEqual([
      "根拠の文書の場面を確認できません",
    ]);
    expect(sentence("scope-authority-unavailable")).toEqual([
      "場面の Scope を確かめられません",
    ]);
    expect(sentence("semantic-epoch-missing")).toHaveLength(1);
    expect(sentence("parent-seal-missing")).toHaveLength(1);
    expect(sentence("already-nonsecret")).toHaveLength(1);
    expect(sentence("plan-unavailable")).toHaveLength(1);
  });

  it("gives the per-proposal sentence for a current candidate, which is not a review reason", () => {
    const judgement = {
      eligible: false,
      reasons: ["candidate-events"],
    } as const;
    expect(describeBulkApprovalReasons(judgement, identity)).toEqual([
      "似た出来事の候補があるため、1 件ずつ確かめてください",
    ]);
    expect(hasReviewReason(judgement)).toBe(false);
  });

  it("says nothing about review/apply state (the card already shows it)", () => {
    for (const code of [
      "approved",
      "rejected",
      "held",
      "deferred",
      "status-other",
      "applied",
    ]) {
      expect(
        describeBulkApprovalReasons(
          { eligible: false, reasons: [code as never] },
          identity,
        ),
      ).toEqual([]);
    }
  });

  it("puts reasons to show first, in R1..R4,R0 order, ignoring the input order", () => {
    expect(
      describeBulkApprovalReasons(
        {
          eligible: false,
          reasons: [
            "edited",
            "r0-material-unavailable",
            "r4-actuality",
            "r1-narrative-frame",
          ],
        },
        identity,
      ),
    ).toEqual([
      "回想・伝聞など、地の文の出来事ではありません",
      "試みたが成らなかった／阻まれた出来事です",
      "確かめられませんでした",
      "編集した提案です",
    ]);
  });

  it("gives no line once a state is reported, so an approved bulk-approved child is not 'edited'", () => {
    expect(
      describeBulkApprovalReasons(
        {
          eligible: false,
          reasons: ["approved", "edited", "already-nonsecret"],
        },
        identity,
      ),
    ).toEqual([]);
    expect(
      describeBulkApprovalReasons(
        { eligible: false, reasons: ["rejected", "r3-significance"] },
        identity,
      ),
    ).toEqual([]);
    expect(
      describeBulkApprovalReasons(
        { eligible: false, reasons: ["status-other", "r3-significance"] },
        identity,
      ),
    ).toEqual([]);
  });

  it("still gives the reasons of a held or deferred proposal", () => {
    expect(
      describeBulkApprovalReasons(
        { eligible: false, reasons: ["held", "r3-significance"] },
        identity,
      ),
    ).toEqual(["物語の大きな出来事です"]);
    expect(
      describeBulkApprovalReasons(
        { eligible: false, reasons: ["deferred", "edited"] },
        identity,
      ),
    ).toEqual(["編集した提案です"]);
  });

  it("omits probable-duplicate only when the card has its own duplicate display", () => {
    const judgement = {
      eligible: false,
      reasons: ["probable-duplicate"],
    } as const;
    expect(describeBulkApprovalReasons(judgement, identity)).toHaveLength(1);
    expect(
      describeBulkApprovalReasons(judgement, identity, { omitDuplicate: true }),
    ).toEqual([]);
  });

  it("gives one generic sentence for an unknown code, none when known ones exist", () => {
    expect(
      describeBulkApprovalReasons(
        { eligible: false, reasons: ["from-the-future" as never] },
        identity,
      ),
    ).toEqual(["まとめて承認の対象ではありません"]);
    expect(
      describeBulkApprovalReasons(
        { eligible: false, reasons: ["from-the-future" as never, "edited"] },
        identity,
      ),
    ).toEqual(["編集した提案です"]);
  });

  it("returns nothing for a target and for an unknown judgement", () => {
    expect(
      describeBulkApprovalReasons({ eligible: true, reasons: [] }, identity),
    ).toEqual([]);
    expect(describeBulkApprovalReasons(null, identity)).toEqual([]);
    expect(describeBulkApprovalReasons(undefined, identity)).toEqual([]);
  });

  it("goes through the translator (keys carry the default text)", () => {
    const seen: string[] = [];
    describeBulkApprovalReasons(
      { eligible: false, reasons: ["r3-significance"] },
      (key, fallback) => {
        seen.push(key);
        return `<${fallback}>`;
      },
    );
    expect(seen).toEqual(["chronicle.extract.bulkReason.r3"]);
  });
});

describe("bulk approval reason locales", () => {
  const bulkReasons = (locale: "ja" | "en") =>
    (
      readLocaleJson(locale) as {
        chronicle: { extract: { bulkReason: Record<string, string> } };
      }
    ).chronicle.extract.bulkReason;

  it("uses evidence-scene wording while keeping the existing nonsecret wording", () => {
    expect(bulkReasons("ja").revealSceneUnresolved).toBe(
      "根拠の文書の場面を確認できません",
    );
    expect(bulkReasons("en").revealSceneUnresolved).toBe(
      "Could not resolve the scene of the evidence document",
    );
    expect(bulkReasons("ja").alreadyNonsecret).toBe(
      "すでに秘密の印が外れています",
    );
  });
});

describe("describeBulkApprovalOutcomeReason", () => {
  it("gives words for state codes and command-only codes too", () => {
    expect(describeBulkApprovalOutcomeReason("approved", identity)).toBe(
      "すでに判断済みか、取り込み済みでした",
    );
    expect(
      describeBulkApprovalOutcomeReason("revision-changed", identity),
    ).toBe("承認の前に提案が変わりました");
    expect(
      describeBulkApprovalOutcomeReason("proposal-not-found", identity),
    ).toBe("提案が見つかりませんでした");
    expect(describeBulkApprovalOutcomeReason("r3-significance", identity)).toBe(
      "物語の大きな出来事です",
    );
    expect(describeBulkApprovalOutcomeReason("nope", identity)).toBe(
      "まとめて承認の対象ではありません",
    );
    expect(
      describeBulkApprovalOutcomeReason("candidate-events", identity),
    ).toBe("似た出来事の候補があるため、1 件ずつ確かめてください");
  });
});

describe("describeCandidateEventsCount", () => {
  it("gives the count sentence of the proposals left out for a candidate", () => {
    expect(describeCandidateEventsCount(3, counted)).toBe(
      "3 件は、似た出来事があるため 1 件ずつ確かめてください",
    );
  });

  it("gives no line, and does not translate, when the count is 0, missing or NaN", () => {
    for (const count of [0, undefined as unknown as number, Number.NaN]) {
      const seen: string[] = [];
      expect(
        describeCandidateEventsCount(count, (key, fallback, options) => {
          seen.push(key);
          return counted(key, fallback, options);
        }),
      ).toBeNull();
      expect(seen).toEqual([]);
    }
  });
});

describe("candidate-events wording in English and Japanese", () => {
  // A separate instance, so the language of other tests is not changed.
  const instance = i18next.createInstance();
  const ready = instance.init({
    lng: "ja",
    fallbackLng: "ja",
    resources: {
      ja: { translation: readLocaleJson("ja") as Record<string, unknown> },
      en: { translation: readLocaleJson("en") as Record<string, unknown> },
    },
    interpolation: { escapeValue: false },
  });
  // The same shape as the screen's translator: the Japanese default text is the fallback.
  const translate =
    (lng: "ja" | "en") =>
    (key: string, fallback: string, options?: { readonly count?: number }) =>
      instance.t(key, { ...options, lng, defaultValue: fallback }) as string;

  it("has the English count sentences and the English reason in the en dictionary", () => {
    const en = readLocaleJson("en") as {
      chronicle: {
        extract: {
          bulkResultCandidateEvents_one?: string;
          bulkResultCandidateEvents_other?: string;
          bulkReason: { candidateEvents?: string };
        };
      };
    };
    expect(en.chronicle.extract.bulkResultCandidateEvents_one).toBe(
      "1 proposal has similar events, so check it one at a time.",
    );
    expect(en.chronicle.extract.bulkResultCandidateEvents_other).toBe(
      "{{count}} proposals have similar events, so check each one at a time.",
    );
    expect(en.chronicle.extract.bulkReason.candidateEvents).toBe(
      "There are similar-event candidates, so check each one at a time.",
    );
  });

  it("uses the singular for one proposal and the plural for more", async () => {
    await ready;
    expect(describeCandidateEventsCount(1, translate("en"))).toBe(
      "1 proposal has similar events, so check it one at a time.",
    );
    expect(describeCandidateEventsCount(3, translate("en"))).toBe(
      "3 proposals have similar events, so check each one at a time.",
    );
  });

  it("gives the English reason in English and the Japanese reason in Japanese", async () => {
    await ready;
    const judgement = {
      eligible: false,
      reasons: ["candidate-events"],
    } as const;
    expect(describeBulkApprovalReasons(judgement, translate("en"))).toEqual([
      "There are similar-event candidates, so check each one at a time.",
    ]);
    expect(describeBulkApprovalReasons(judgement, translate("ja"))).toEqual([
      "似た出来事の候補があるため、1 件ずつ確かめてください",
    ]);
  });

  it("keeps the Japanese count sentences as the default", async () => {
    await ready;
    expect(describeCandidateEventsCount(1, translate("ja"))).toBe(
      "1 件は、似た出来事があるため 1 件ずつ確かめてください",
    );
    expect(describeCandidateEventsCount(3, translate("ja"))).toBe(
      "3 件は、似た出来事があるため 1 件ずつ確かめてください",
    );
  });
});

describe("hasReviewReason / orderProposalsForReview", () => {
  it("detects reasons to show only (R0..R4)", () => {
    expect(hasReviewReason({ eligible: false, reasons: ["edited"] })).toBe(
      false,
    );
    expect(
      hasReviewReason({
        eligible: false,
        reasons: ["edited", "r2-attribution"],
      }),
    ).toBe(true);
    expect(hasReviewReason(null)).toBe(false);
  });

  const row = (
    id: string,
    reasons: string[],
    extra: Partial<{
      status: string;
      application: unknown;
      applicability: string;
    }> = {},
  ) => ({
    id,
    applicability: "applicable",
    application: null,
    status: "unreviewed",
    bulkApproval: { eligible: reasons.length === 0, reasons: reasons as never },
    ...extra,
  });

  it("keeps the relative order inside each group and does not mutate the input", () => {
    const input = [
      row("a", []),
      row("b", ["r3-significance"]),
      row("c", ["edited"]),
      row("d", ["r1-narrative-frame"]),
      row("e", ["r3-significance"], { status: "approved" }),
      row("f", ["r3-significance"], { application: { commitId: "x" } }),
    ];
    const ids = input.map((item) => item.id);
    const ordered = orderProposalsForReview(input).map((item) => item.id);
    expect(ordered).toEqual(["b", "d", "a", "c", "e", "f"]);
    expect(input.map((item) => item.id)).toEqual(ids);
  });

  it("moves held and deferred proposals with a reason to show, not decided ones", () => {
    const input = [
      row("a", []),
      row("b", ["held", "r3-significance"], { status: "held" }),
      row("c", ["deferred", "r4-actuality"], { status: "deferred" }),
      row("d", ["rejected", "r3-significance"], { status: "rejected" }),
    ];
    expect(orderProposalsForReview(input).map((item) => item.id)).toEqual([
      "b",
      "c",
      "a",
      "d",
    ]);
  });

  it("returns the same array when nothing moves", () => {
    const input = [row("a", []), row("b", ["edited"])];
    expect(orderProposalsForReview(input)).toBe(input);
  });
});
