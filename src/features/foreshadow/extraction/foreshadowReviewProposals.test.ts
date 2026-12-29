// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { SetupPayoffBridgeKind } from "@/features/narrative-extraction/ir/inferences/setupPayoffSupportEdge";
import type { ForeshadowMatchedHypothesis } from "./existingForeshadowMatcher";
import { buildForeshadowReviewHypotheses } from "./foreshadowHypothesisAdapter";
import {
  planForeshadowProposals,
  planForeshadowReviewProposals,
} from "./proposalPlanner";

type Hypothesis = ForeshadowMatchedHypothesis["hypothesis"];

function item({
  setups = ["a"],
  payoffs = [],
  links = [],
  evidence = {},
  acceptedIndex = 7,
  existingResolution = { status: "none" },
  centralConcern = "関心",
  intent = "意図",
}: {
  setups?: string[];
  payoffs?: string[];
  links?: [number, number, SetupPayoffBridgeKind?][];
  evidence?: Record<string, [string, ...string[]]>;
  acceptedIndex?: number;
  existingResolution?: Hypothesis["existingResolution"];
  centralConcern?: string;
  intent?: string;
} = {}): ForeshadowMatchedHypothesis {
  const scene = (sceneId: string) => ({
    sceneId,
    explanation: sceneId,
    citations: [{ sourceRef: sceneId, quote: sceneId }],
  });
  const signal = (documentRef: string, signalId: string) =>
    ({
      inferenceId: `i-${signalId}`,
      sourceIds: [],
      payload: {
        signalId,
        documentRef,
        readingOrderIndex: documentRef === "a" ? 0 : 1,
        proposition: documentRef,
        signalKind: "unknown",
        materiality: "unknown",
        relatedEntityIds: [],
        evidenceAnchorIds: evidence[signalId] ?? [`ev:${signalId}`],
      },
    }) as const;
  let edge = 0;
  const [review] = buildForeshadowReviewHypotheses({
    paired: {
      outcome: "accepted",
      dropped: [],
      removedSameScenePairCountTotal: 0,
      candidates: [
        {
          acceptedIndex,
          candidate: {
            title: "候補",
            intent,
            centralConcern,
            rationale: "理由",
            entryIds: [],
            removedEntryIdCount: 0,
            setups: setups.map(scene),
            payoffs: payoffs.map(scene),
            links: links.map(([setupIndex, payoffIndex, bridgeKind]) => ({
              setupIndex,
              payoffIndex,
              ...(bridgeKind && { bridgeKind }),
            })),
          },
          setupSignals: setups.map((ref, i) => ({
            kind: "foreshadow.setup-signal",
            ...signal(ref, `s${i}`),
          })),
          payoffSignals: payoffs.map((ref, i) => ({
            kind: "foreshadow.payoff-signal",
            ...signal(ref, `p${i}`),
          })),
          pairs: links.map(([s, p]) => ({
            setupSignalId: `s${s}`,
            payoffSignalId: `p${p}`,
            reversedSceneOrder: false,
          })),
          removedSameScenePairCount: 0,
        },
      ],
    },
    createThreadId: () => `foreshadow-thread:${acceptedIndex}`,
    createInferenceId: () => `edge-${edge++}`,
    coverage: "partial",
  }).items;
  return {
    ...review,
    hypothesis: {
      ...review.hypothesis,
      existingResolution,
      participantEntityIds: ["e1"],
    },
  };
}

const multiple = {
  setups: ["a", "a"],
  payoffs: ["b", "b"],
  links: [
    [1, 1],
    [0, 0],
  ] as [number, number][],
};
const satisfied = {
  status: "already-satisfied",
  ref: "FS1",
  reason: "setup-and-payoff-present",
} as const;

function plan(
  items: ForeshadowMatchedHypothesis[],
  upstreamOutcome: "accepted" | "no-candidates" | "all-dropped" = "accepted",
) {
  let id = 0;
  return planForeshadowReviewProposals({
    items,
    upstreamOutcome,
    knownAnchorIds: new Set(["ev:s0", "ev:s1", "ev:p0", "ev:p1", "ev:stub"]),
    createId: () => `proposal-${id++}`,
    resolveExistingSetup: () => ({ status: "same", setupRef: "setup-1" }),
  });
}

describe("planForeshadowReviewProposals", () => {
  it("関心のある一場面の仕込みだけを新規提案に残し、除外は候補単位で返す", () => {
    const valid = item();
    const result = plan([
      item({ centralConcern: "  ", acceptedIndex: 3 }),
      valid,
    ]);
    expect(result.outcome).toBe("accepted");
    expect(result.notEligible).toEqual([
      { acceptedIndex: 3, reason: "setup-only-not-eligible" },
    ]);
    expect(result.planned).toHaveLength(1);
    expect(result.planned[0].item).toBe(valid);
    expect(result.planned[0].proposal).toMatchObject({
      blocked: false,
      threadProposal: { payload: { binding: { kind: "create-new" } } },
      setupProposals: [{ payload: { setupSignalId: "s0" } }],
      payoffProposals: [],
      edgeProposals: [],
      codexLinkProposals: [],
    });
  });

  it("回収が残れば組がなくても従来の場面数と仕込みの条件を課す", () => {
    const result = plan([
      item({ payoffs: ["a"] }),
      item({ setups: [], payoffs: ["a", "b"], acceptedIndex: 9 }),
    ]);
    expect(result).toEqual({
      outcome: "all-dropped",
      planned: [],
      notEligible: [7, 9].map((acceptedIndex) => ({
        acceptedIndex,
        reason: "not-meeting-new-foreshadow-minimum",
      })),
    });
  });

  it("同じ場面の組が外れた後も回収があれば、仕込みだけの条件では判定しない", () => {
    const matched = item({ payoffs: ["a", "b"], centralConcern: "" });
    const source = {
      ...matched.source,
      candidate: {
        ...matched.source.candidate,
        links: [{ setupIndex: 0, payoffIndex: 0 }],
      },
      removedSameScenePairCount: 1,
    };
    expect(plan([{ ...matched, source }]).notEligible).toEqual([
      { acceptedIndex: 7, reason: "not-meeting-new-foreshadow-minimum" },
    ]);
    expect(
      plan([item({ payoffs: ["b"] })]).planned[0].proposal.edgeProposals,
    ).toEqual([]);
  });

  it("複数の対応は組の順に各仕込みの根拠を残し、同じ場面の子も区別して確認待ちにする", () => {
    const { proposal } = plan([item(multiple)]).planned[0];
    expect(proposal).toMatchObject({
      blocked: true,
      blockedReason: "multiple-links",
    });
    expect(proposal.edgeProposals.map((edge) => edge.payload)).toMatchObject([
      {
        edgeInferenceId: "edge-0",
        setupSignalId: "s1",
        payoffSignalId: "p1",
        evidenceAnchorIds: ["ev:s1"],
      },
      {
        edgeInferenceId: "edge-1",
        setupSignalId: "s0",
        payoffSignalId: "p0",
        evidenceAnchorIds: ["ev:s0"],
      },
    ]);
    const children = [
      ...proposal.setupProposals,
      ...proposal.payoffProposals,
      ...proposal.edgeProposals,
    ];
    expect(new Set(children.map((child) => child.target.logicalRef)).size).toBe(
      6,
    );
  });

  it("後の組に対応する仕込みがなければ、最初の組だけで提案しない", () => {
    const result = plan([
      item({
        ...multiple,
        links: [
          [0, 0],
          [2, 1],
        ],
      }),
    ]);
    expect(result).toEqual({
      outcome: "all-dropped",
      planned: [],
      notEligible: [{ acceptedIndex: 7, reason: "unknown-evidence" }],
    });
  });

  it("一組でも先頭に置き換えず、既存への結びと仕込みの照合結果を保つ", () => {
    const matched = item({
      ...multiple,
      links: [[1, 1]],
      existingResolution: {
        status: "resolved",
        ref: "FS1",
        method: "user-confirmed",
      },
    });
    const { proposal } = plan([matched]).planned[0];
    expect(proposal).toMatchObject({
      blocked: false,
      threadProposal: {
        payload: {
          binding: { kind: "bind-existing", foreshadowRef: "FS1" },
          intent: { kind: "fill-if-empty", value: "意図" },
        },
      },
      edgeProposals: [
        {
          payload: {
            setupSignalId: "s1",
            payoffSignalId: "p1",
            evidenceAnchorIds: ["ev:s1"],
          },
        },
      ],
      codexLinkProposals: [],
    });
    expect(proposal.setupProposals[1].payload.existing).toEqual({
      status: "same",
      setupRef: "setup-1",
    });
  });

  it("照合済みでも全 marker の全根拠を確認し、仮の根拠と未知の根拠を通さない", () => {
    const result = plan([
      item({ centralConcern: "", evidence: { s0: ["ev:s0", "ev:stub"] } }),
      item({
        ...multiple,
        acceptedIndex: 8,
        existingResolution: satisfied,
        evidence: { p1: ["ev:p1", "missing"] },
      }),
      item({ acceptedIndex: 9 }),
    ]);
    expect(result.notEligible).toEqual([
      { acceptedIndex: 7, reason: "placeholder-evidence" },
      { acceptedIndex: 8, reason: "unknown-evidence" },
    ]);
    expect(result.planned).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain("ev:stub");
  });

  it("結びが曖昧な時は全ての子を残し、複数対応より結びの確認を優先する", () => {
    const ambiguous = item({
      ...multiple,
      existingResolution: {
        status: "ambiguous",
        candidates: [{ ref: "FS2", score: 1, reasons: [] }],
      },
    });
    const { proposal } = plan([ambiguous]).planned[0];
    expect(proposal).toMatchObject({
      blocked: true,
      blockedReason: "binding-unresolved",
      threadProposal: {
        payload: {
          binding: { kind: "unresolved", candidateForeshadowRefs: ["FS2"] },
        },
      },
    });
    expect(proposal.setupProposals).toHaveLength(2);
    expect(proposal.payoffProposals).toHaveLength(2);
    expect(proposal.edgeProposals).toHaveLength(2);
  });

  it("既に満たした時は複数対応でも子を返さず、意図を変更しない", () => {
    const { proposal } = plan([
      item({ ...multiple, existingResolution: satisfied }),
    ]).planned[0];
    expect(proposal).toMatchObject({
      blocked: true,
      blockedReason: "already-satisfied",
      threadProposal: {
        payload: {
          binding: { kind: "already-satisfied", foreshadowRef: "FS1" },
          intent: { kind: "leave" },
        },
      },
      setupProposals: [],
      payoffProposals: [],
      edgeProposals: [],
      codexLinkProposals: [],
    });
  });

  it("上流の候補なしと全件除外を区別し、空の成功にしない", () => {
    expect(plan([], "no-candidates").outcome).toBe("no-candidates");
    expect(plan([], "all-dropped").outcome).toBe("all-dropped");
    expect(plan([]).outcome).toBe("all-dropped");
  });

  it("返事の対応の種類を、その組の提案の種類にする", () => {
    const { proposal } = plan([
      item({ payoffs: ["b"], links: [[0, 0, "causal-unlock"]] }),
    ]).planned[0];
    expect(
      proposal.edgeProposals.map((edge) => edge.payload.bridgeKind),
    ).toEqual(["causal-unlock"]);
  });

  it("種類の無い返事の対応は other に寄せず、null のまま提案に残す", () => {
    const { proposal } = plan([item({ payoffs: ["b"], links: [[0, 0]] })])
      .planned[0];
    expect(
      proposal.edgeProposals.map((edge) => edge.payload.bridgeKind),
    ).toEqual([null]);
  });

  it("除かれた対応があっても、残る組の種類は信号 ID で返事の対応から引く", () => {
    const full = item({
      setups: ["a", "a"],
      payoffs: ["b", "b"],
      links: [
        [0, 0, "direct-echo"],
        [1, 1, "object-return"],
      ],
    });
    const matched: ForeshadowMatchedHypothesis = {
      ...full,
      source: { ...full.source, pairs: full.source.pairs.slice(1) },
      hypothesis: {
        ...full.hypothesis,
        edgeInferenceIds: full.hypothesis.edgeInferenceIds.slice(1),
      },
    };
    const { proposal } = plan([matched]).planned[0];
    expect(proposal.edgeProposals).toMatchObject([
      {
        payload: {
          setupSignalId: "s1",
          payoffSignalId: "p1",
          bridgeKind: "object-return",
        },
      },
    ]);
  });

  it("照合済みの回収だけの候補は、新規の最低条件で落とさず結びの確認として残す", () => {
    const result = plan([
      item({
        setups: [],
        payoffs: ["b"],
        existingResolution: {
          status: "resolved",
          ref: "FS1",
          method: "user-confirmed",
        },
      }),
    ]);
    expect(result.notEligible).toEqual([]);
    expect(result.planned[0].proposal).toMatchObject({
      blocked: false,
      threadProposal: {
        payload: { binding: { kind: "bind-existing", foreshadowRef: "FS1" } },
      },
    });
  });

  it("意図が空なら、照合済みと曖昧な結びは意図を変えず、新規は既存の作成と同じ形で渡す", () => {
    const blank = " ";
    const result = plan([
      item({
        payoffs: ["b"],
        intent: blank,
        existingResolution: {
          status: "resolved",
          ref: "FS1",
          method: "user-confirmed",
        },
      }),
      item({
        payoffs: ["b"],
        intent: blank,
        acceptedIndex: 8,
        existingResolution: {
          status: "ambiguous",
          candidates: [{ ref: "FS2", score: 1, reasons: [] }],
        },
      }),
      item({ payoffs: ["b"], intent: blank, acceptedIndex: 9 }),
    ]);
    expect(
      result.planned.map(
        ({ proposal }) => proposal.threadProposal.payload.intent,
      ),
    ).toEqual([
      { kind: "leave" },
      { kind: "leave" },
      { kind: "set-on-create", value: blank },
    ]);
  });
});

it("既存の planForeshadowProposals は仕込みだけなら引き続き除外する", () => {
  expect(
    planForeshadowProposals({
      hypotheses: [item().hypothesis],
      createId: () => "id",
    }),
  ).toEqual([]);
});
