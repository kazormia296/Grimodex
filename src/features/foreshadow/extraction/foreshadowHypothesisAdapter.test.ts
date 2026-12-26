// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildForeshadowReviewHypotheses } from "./foreshadowHypothesisAdapter";
import type {
  ForeshadowPairedCandidate,
  ForeshadowPairingResult,
} from "./signalIndex";

function candidate(
  acceptedIndex: number,
  setups: string[],
  payoffs: string[],
  centralConcern = "関心",
): ForeshadowPairedCandidate {
  const source = (sceneId: string) => ({
    sceneId,
    explanation: sceneId,
    citations: [
      { sourceRef: `source-${sceneId}`, quote: sceneId },
      { sourceRef: `second-${sceneId}`, quote: sceneId },
    ],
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
        evidenceAnchorIds: [`anchor-${signalId}`, `second-${signalId}`],
      },
    } as const;
  }
  return {
    acceptedIndex,
    candidate: {
      title: "候補",
      intent: "意図",
      rationale: "理由",
      centralConcern,
      existingForeshadowId: "f1",
      entryIds: ["e1"],
      removedEntryIdCount: 0,
      setups: setups.map(source),
      payoffs: payoffs.map(source),
      links: [],
    },
    setupSignals: setups.map((ref, i) => ({
      kind: "foreshadow.setup-signal",
      ...signal(ref, `s${i}`),
    })),
    payoffSignals: payoffs.map((ref, i) => ({
      kind: "foreshadow.payoff-signal",
      ...signal(ref, `p${i}`),
    })),
    pairs: [],
    removedSameScenePairCount: 0,
  };
}

function build(
  candidates: ForeshadowPairedCandidate[],
  outcome: ForeshadowPairingResult["outcome"] = "accepted",
  coverage: "complete" | "partial" = "partial",
) {
  let thread = 0;
  let edge = 0;
  return buildForeshadowReviewHypotheses({
    paired: {
      outcome,
      candidates,
      removedSameScenePairCountTotal: candidates.reduce(
        (n, entry) => n + entry.removedSameScenePairCount,
        0,
      ),
      dropped: [],
    },
    createThreadId: () => `foreshadow-thread:${++thread}`,
    createInferenceId: () => `edge-${++edge}`,
    coverage,
  });
}

describe("buildForeshadowReviewHypotheses", () => {
  it("信号と組の順を別々に保ち、元の組・逆順の印・除外数を候補ごと残す", () => {
    const input = candidate(4, ["late", "early"], ["early", "late"]);
    const source: ForeshadowPairedCandidate = {
      ...input,
      candidate: {
        ...input.candidate,
        links: [
          { setupIndex: 1, payoffIndex: 1, bridgeKind: "object-return" },
          { setupIndex: 0, payoffIndex: 1 },
          { setupIndex: 0, payoffIndex: 0 },
        ],
      },
      pairs: [
        {
          setupSignalId: "s1",
          payoffSignalId: "p1",
          reversedSceneOrder: false,
        },
        { setupSignalId: "s0", payoffSignalId: "p0", reversedSceneOrder: true },
      ],
      removedSameScenePairCount: 1,
    };
    const result = build([source]);
    expect(result.outcome).toBe("accepted");
    expect(result.dropped).toEqual([]);
    expect(result.items).toHaveLength(1);
    const [item] = result.items;
    expect(item.source).toBe(source);
    expect(item.meetsExistingMinimum).toBe(true);
    expect(item.hypothesis).toStrictEqual({
      threadId: "foreshadow-thread:1",
      core: {
        kind: "setup-payoff-thread",
        bridgeKind: "other",
        setupSignalKind: "other",
        payoffSignalKind: "other",
        unifyingConcern: "関心",
      },
      titleSuggestion: "候補",
      intentSuggestion: "意図",
      loadBearingSuggestion: null,
      participantEntityIds: [],
      setupSignalIds: ["s0", "s1"],
      payoffSignalIds: ["p0", "p1"],
      edgeInferenceIds: ["edge-1", "edge-2"],
      setupMarkerCandidates: [
        {
          documentRef: "late",
          setupSignalId: "s0",
          readingOrderIndex: 8,
          noteSuggestion: null,
          evidenceAnchorIds: ["anchor-s0", "second-s0"],
        },
        {
          documentRef: "early",
          setupSignalId: "s1",
          readingOrderIndex: 0,
          noteSuggestion: null,
          evidenceAnchorIds: ["anchor-s1", "second-s1"],
        },
      ],
      payoffMarkerCandidates: [
        {
          documentRef: "early",
          payoffSignalId: "p0",
          readingOrderIndex: 0,
          noteSuggestion: null,
          evidenceAnchorIds: ["anchor-p0", "second-p0"],
        },
        {
          documentRef: "late",
          payoffSignalId: "p1",
          readingOrderIndex: 8,
          noteSuggestion: null,
          evidenceAnchorIds: ["anchor-p1", "second-p1"],
        },
      ],
      lifecycle: "seeded",
      coverage: "partial",
      existingResolution: { status: "none" },
    });
  });

  it("一場面の仕込みだけでも仮説を残し、回収や対応を補わない", () => {
    const result = build([candidate(2, ["early"], [])], "accepted", "complete");
    expect(result).toMatchObject({
      outcome: "accepted",
      dropped: [],
      items: [
        {
          meetsExistingMinimum: false,
          hypothesis: {
            lifecycle: "seeded",
            coverage: "complete",
            payoffSignalIds: [],
            payoffMarkerCandidates: [],
            edgeInferenceIds: [],
          },
        },
      ],
    });
  });

  it("一場面、回収不足、関心が空または空白なら最低条件だけを未達とする", () => {
    const result = build([
      candidate(0, ["early"], ["early"]),
      candidate(1, ["early", "late"], []),
      candidate(2, ["early"], ["late"], ""),
      candidate(3, ["early"], ["late"], " \t　"),
      candidate(4, ["early"], ["late"]),
    ]);
    expect(result.items.map((item) => item.meetsExistingMinimum)).toEqual([
      false,
      false,
      false,
      false,
      true,
    ]);
    for (const item of result.items)
      expect(item.hypothesis.lifecycle).toBe("seeded");
  });

  it("信号なしだけを元の番号で落とし、回収だけなら孤立した回収として残す", () => {
    const result = build([
      candidate(3, [], []),
      candidate(7, [], ["early", "late"]),
    ]);
    expect(result).toMatchObject({
      outcome: "accepted",
      dropped: [{ acceptedIndex: 3, reason: "no-signals" }],
      items: [
        {
          source: { acceptedIndex: 7 },
          meetsExistingMinimum: false,
          hypothesis: {
            threadId: "foreshadow-thread:1",
            lifecycle: "orphan-payoff",
            setupSignalIds: [],
            setupMarkerCandidates: [],
            payoffSignalIds: ["p0", "p1"],
          },
        },
      ],
    });
  });

  it("信号が全くない場合は成功にしない", () => {
    expect(build([candidate(5, [], [])])).toStrictEqual({
      outcome: "all-dropped",
      items: [],
      dropped: [{ acceptedIndex: 5, reason: "no-signals" }],
    });
  });

  it.each(["no-candidates", "all-dropped"] as const)(
    "前段の %s を引き継ぐ",
    (outcome) => {
      expect(build([], outcome)).toStrictEqual({
        outcome,
        items: [],
        dropped: [],
      });
    },
  );
});
