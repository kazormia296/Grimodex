// @vitest-environment node
import { describe, expect, it } from "vitest";
import type {
  ForeshadowSignalAdapterResult,
  ForeshadowSignalCandidate,
} from "./foreshadowSignalAdapter";
import { pairForeshadowReviewSignals } from "./signalIndex";

const projectIdByDocumentRef = new Map([
  ["early", "p1"],
  ["late", "p1"],
  ["other", "p2"],
]);
const first = { setupIndex: 0, payoffIndex: 0 };

function candidate(
  acceptedIndex: number,
  setups: string[],
  payoffs: string[],
  links: ForeshadowSignalCandidate["candidate"]["links"] = [],
): ForeshadowSignalCandidate {
  const source = (sceneId: string) => ({
    sceneId,
    explanation: sceneId,
    citations: [{ sourceRef: `source-${sceneId}`, quote: sceneId }],
  });
  function signal(documentRef: string, signalId: string) {
    return {
      inferenceId: `i-${signalId}`,
      sourceIds: [],
      payload: {
        signalId,
        documentRef,
        readingOrderIndex: documentRef === "early" ? 0 : 8,
        proposition: documentRef,
        signalKind: "unknown",
        materiality: "unknown",
        relatedEntityIds: [],
        evidenceAnchorIds: [`anchor-${signalId}`],
      },
    } as const;
  }
  return {
    acceptedIndex,
    candidate: {
      title: "候補",
      intent: "意図",
      rationale: "理由",
      centralConcern: "関心",
      existingForeshadowId: "f1",
      entryIds: [],
      removedEntryIdCount: 0,
      setups: setups.map(source),
      payoffs: payoffs.map(source),
      links,
    },
    setupSignals: setups.map((ref, i) => ({
      kind: "foreshadow.setup-signal",
      ...signal(ref, `s${i}`),
    })),
    payoffSignals: payoffs.map((ref, i) => ({
      kind: "foreshadow.payoff-signal",
      ...signal(ref, `p${i}`),
    })),
  };
}

function pair(
  candidates: ForeshadowSignalCandidate[],
  outcome: ForeshadowSignalAdapterResult["outcome"] = "accepted",
) {
  return pairForeshadowReviewSignals({
    signals: { candidates, outcome, parseDropped: [], dropped: [] },
    projectIdByDocumentRef,
  });
}

describe("pairForeshadowReviewSignals", () => {
  it("同じ場面の組だけ外し、信号と対応順を保って回収が先の組に印を付ける", () => {
    const input = candidate(
      0,
      ["late", "early"],
      ["early", "late"],
      [
        { setupIndex: 1, payoffIndex: 1 },
        { setupIndex: 0, payoffIndex: 1 },
        first,
      ],
    );
    expect(pair([input])).toStrictEqual({
      outcome: "accepted",
      candidates: [
        {
          ...input,
          pairs: [
            {
              setupSignalId: "s1",
              payoffSignalId: "p1",
              reversedSceneOrder: false,
            },
            {
              setupSignalId: "s0",
              payoffSignalId: "p0",
              reversedSceneOrder: true,
            },
          ],
          removedSameScenePairCount: 1,
        },
      ],
      removedSameScenePairCountTotal: 1,
      dropped: [],
    });
  });

  it("全組を外しても信号が二場面に残る候補を保つ", () => {
    const input = candidate(
      0,
      ["early", "late"],
      ["early", "late"],
      [first, { setupIndex: 1, payoffIndex: 1 }],
    );
    const result = pair([input, candidate(1, ["early"], ["early"], [first])]);
    expect(result.candidates).toStrictEqual([
      { ...input, pairs: [], removedSameScenePairCount: 2 },
    ]);
    expect(result.removedSameScenePairCountTotal).toBe(3);
  });

  it("組の有無によらず回収を含む一場面だけの候補を落とし、外した組を合計に残す", () => {
    expect(
      pair([
        candidate(1, ["early"], ["early"], [first]),
        candidate(3, ["late"], ["late"]),
      ]),
    ).toStrictEqual({
      outcome: "all-dropped",
      candidates: [],
      removedSameScenePairCountTotal: 1,
      dropped: [
        { acceptedIndex: 1, reason: "same-scene-only" },
        { acceptedIndex: 3, reason: "same-scene-only" },
      ],
    });
  });

  it("一場面で仕込みだけなら残し、回収だけなら既存の手掛かりがあっても落とす", () => {
    const setup = candidate(0, ["early"], []);
    expect(pair([setup, candidate(1, [], ["late"])])).toStrictEqual({
      outcome: "accepted",
      candidates: [{ ...setup, pairs: [], removedSameScenePairCount: 0 }],
      removedSameScenePairCountTotal: 0,
      dropped: [{ acceptedIndex: 1, reason: "same-scene-only" }],
    });
  });

  it("別作品の組は候補ごと落とし、未対応の文書は組に含まれなくても先に検出する", () => {
    const result = pair([
      candidate(
        0,
        ["early"],
        ["other", "early"],
        [first, { setupIndex: 0, payoffIndex: 1 }],
      ),
      candidate(2, ["early", "missing"], ["other"], [first]),
      candidate(4, [], ["missing"]),
    ]);
    expect(result).toStrictEqual({
      outcome: "all-dropped",
      candidates: [],
      removedSameScenePairCountTotal: 1,
      dropped: [
        { acceptedIndex: 0, reason: "cross-project" },
        { acceptedIndex: 2, reason: "unknown-document" },
        { acceptedIndex: 4, reason: "unknown-document" },
      ],
    });
  });

  it.each(["no-candidates", "all-dropped"] as const)(
    "前段の %s を区別して引き継ぐ",
    (outcome) => {
      expect(pair([], outcome)).toStrictEqual({
        outcome,
        candidates: [],
        removedSameScenePairCountTotal: 0,
        dropped: [],
      });
    },
  );
});
