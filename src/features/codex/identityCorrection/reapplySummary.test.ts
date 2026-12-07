import { describe, expect, it } from "vitest";
import { mergeReapplySummaries, summarizeReapply } from "./reapplySummary";

const ZERO = {
  bound: 0,
  unbound: 0,
  restored: 0,
  unchanged: 0,
  conflict: 0,
  sceneSplit: 0,
  stale: 0,
  authorEdited: 0,
  heldByAuthor: 0,
  approved: 0,
  relatedDecided: 0,
  entryUnavailable: 0,
  unsupported: 0,
};

describe("summarizeReapply", () => {
  it("直した件数は、規則で結んだ分と元の結び先に戻した分の合計で、0 件の理由は含めない", () => {
    expect(summarizeReapply({ ...ZERO, bound: 2, restored: 1 })).toEqual({
      fixed: 3,
      unbound: 0,
      notFixed: [],
    });
  });

  it("結び先を外した件数を別に集計する", () => {
    expect(summarizeReapply({ ...ZERO, unbound: 1 })).toEqual({
      fixed: 0,
      unbound: 1,
      notFixed: [],
    });
  });

  it("結び先が変わらなかった提案は、直さなかった提案に数えない", () => {
    expect(summarizeReapply({ ...ZERO, unchanged: 5 })).toEqual({
      fixed: 0,
      unbound: 0,
      notFixed: [],
    });
  });

  it("直さなかった提案を、確認済みの順の理由ごとにまとめる（食い違いと場面の分かれ、直せない 2 種は合算）", () => {
    expect(
      summarizeReapply({
        ...ZERO,
        bound: 3,
        approved: 1,
        heldByAuthor: 2,
        authorEdited: 1,
        stale: 2,
        relatedDecided: 4,
        conflict: 1,
        sceneSplit: 2,
        entryUnavailable: 1,
        unsupported: 1,
      }),
    ).toEqual({
      fixed: 3,
      unbound: 0,
      notFixed: [
        { reason: "approved", count: 1 },
        { reason: "held", count: 2 },
        { reason: "authorEdited", count: 1 },
        { reason: "stale", count: 2 },
        { reason: "relatedDecided", count: 4 },
        { reason: "conflict", count: 3 },
        { reason: "unavailable", count: 2 },
      ],
    });
  });
});

describe("mergeReapplySummaries", () => {
  it("直した件数と、理由ごとの件数を足し、理由の並びは単独の時と同じにする", () => {
    const first = summarizeReapply({
      ...ZERO,
      bound: 1,
      unbound: 1,
      stale: 2,
      approved: 1,
    });
    const second = summarizeReapply({
      ...ZERO,
      restored: 2,
      unbound: 2,
      approved: 2,
      unsupported: 1,
    });
    expect(mergeReapplySummaries([first, second])).toEqual({
      fixed: 3,
      unbound: 3,
      notFixed: [
        { reason: "approved", count: 3 },
        { reason: "stale", count: 2 },
        { reason: "unavailable", count: 1 },
      ],
    });
  });

  it("1 件だけならそのまま、0 件なら何も直さず理由も無い", () => {
    const only = summarizeReapply({ ...ZERO, bound: 2 });
    expect(mergeReapplySummaries([only])).toEqual(only);
    expect(mergeReapplySummaries([])).toEqual({
      fixed: 0,
      unbound: 0,
      notFixed: [],
    });
  });
});
