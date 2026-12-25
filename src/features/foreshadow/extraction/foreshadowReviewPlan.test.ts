// @vitest-environment node
import { describe, expect, it } from "vitest";
import { matchForeshadowReviewHypotheses } from "./existingForeshadowMatcher";
import { buildForeshadowReviewHypotheses } from "./foreshadowHypothesisAdapter";
import { buildForeshadowReviewPlan } from "./foreshadowReviewPlan";
import source from "./foreshadowReviewPlan.ts?raw";
import {
  planForeshadowReviewProposals,
  type ForeshadowReviewPlanned,
  type ForeshadowReviewProposal,
} from "./proposalPlanner";
import { pairForeshadowReviewSignals } from "./signalIndex";

const locations = new Map([
  ["a1", { documentRef: "a", start: 1, end: 2 }],
  ["a2", { documentRef: "a", start: 2, end: 3 }],
  ["a3", { documentRef: "a", start: 3, end: 4 }],
  ["alias", { documentRef: "a", start: 1, end: 2 }],
  ["long", { documentRef: "a", start: 1, end: 4 }],
  ["b1", { documentRef: "b", start: 1, end: 2 }],
  ["b2", { documentRef: "b", start: 2, end: 3 }],
]);

type Evidence = [string, ...string[]];
type Resolution =
  ForeshadowReviewPlanned["item"]["hypothesis"]["existingResolution"];
type Existing =
  ForeshadowReviewProposal["setupProposals"][number]["payload"]["existing"];

function planned({
  acceptedIndex = 7,
  setups = [["a1"]],
  payoffs = [],
  links = [],
  resolution,
  existing = { status: "absent" },
  chooseNew = false,
}: {
  acceptedIndex?: number;
  setups?: Evidence[];
  payoffs?: Evidence[];
  links?: [number, number][];
  resolution?: Resolution;
  existing?: Existing;
  chooseNew?: boolean;
} = {}): ForeshadowReviewPlanned {
  const scene = (ids: Evidence) => ({
    sceneId: locations.get(ids[0])!.documentRef,
    explanation: ids[0],
    citations: ids.map((id) => ({ sourceRef: id, quote: id })),
  });
  function signal(signalId: string, evidenceAnchorIds: Evidence) {
    const { sceneId: documentRef } = scene(evidenceAnchorIds);
    return {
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
        evidenceAnchorIds,
      },
    } as const;
  }
  const paired = pairForeshadowReviewSignals({
    projectIdByDocumentRef: new Map([
      ["a", "project"],
      ["b", "project"],
    ]),
    signals: {
      outcome: "accepted",
      dropped: [],
      parseDropped: [],
      candidates: [
        {
          acceptedIndex,
          candidate: {
            title: "候補",
            intent: "意図",
            rationale: "理由",
            centralConcern: "関心",
            entryIds: [],
            removedEntryIdCount: 0,
            setups: setups.map(scene),
            payoffs: payoffs.map(scene),
            links: links.map(([setupIndex, payoffIndex]) => ({
              setupIndex,
              payoffIndex,
            })),
          },
          setupSignals: setups.map((ids, i) => ({
            kind: "foreshadow.setup-signal",
            ...signal(`s${i}`, ids),
          })),
          payoffSignals: payoffs.map((ids, i) => ({
            kind: "foreshadow.payoff-signal",
            ...signal(`p${i}`, ids),
          })),
        },
      ],
    },
  });
  let id = 0;
  const createId = () => `${acceptedIndex}-${id++}`;
  const { items } = buildForeshadowReviewHypotheses({
    paired,
    createThreadId: () => `foreshadow-thread:${acceptedIndex}`,
    createInferenceId: createId,
    coverage: "partial",
  });
  const [item] = matchForeshadowReviewHypotheses({
    items,
    catalog: [],
    refByForeshadowId: new Map(),
    createNewHypothesisIds: new Set(
      chooseNew ? [items[0].hypothesis.threadId] : [],
    ),
  });
  return planForeshadowReviewProposals({
    items: resolution
      ? [
          {
            ...item,
            hypothesis: { ...item.hypothesis, existingResolution: resolution },
          },
        ]
      : [item],
    createId,
    upstreamOutcome: "accepted",
    knownAnchorIds: new Set(locations.keys()),
    resolveExistingSetup: () => existing,
  }).planned[0];
}

function review(rows: ForeshadowReviewPlanned[], anchorLocations = locations) {
  return buildForeshadowReviewPlan({
    plan: { outcome: "accepted", planned: rows, notEligible: [] },
    anchorLocations,
  });
}

function change(
  row: ForeshadowReviewPlanned,
  changes: Partial<ForeshadowReviewProposal>,
) {
  return { ...row, proposal: { ...row.proposal, ...changes } };
}

describe("buildForeshadowReviewPlan", () => {
  it("F08 の順と根への所属、未分類の対応、逆順の印と外した組の数を保つ", () => {
    const linked = planned({
      setups: [["b1"], ["a1"]],
      payoffs: [["a2"]],
      links: [
        [1, 0],
        [0, 0],
      ],
    });
    const setupOnly = planned({ acceptedIndex: 2 });
    const { units, outcome, rejected } = review([linked, setupOnly]);
    expect(outcome).toBe("accepted");
    expect(rejected).toEqual([]);
    expect(units.map((u) => u.noPayoffFound)).toEqual([false, true]);
    expect(units[0].planned).toBe(linked);
    expect(units[1].planned).toBe(setupOnly);
    expect(units[0].planned.item.source).toMatchObject({
      pairs: [{ reversedSceneOrder: true }],
      removedSameScenePairCount: 1,
    });
    const { setupProposals, payoffProposals, edgeProposals, hypothesisId } =
      units[0].planned.proposal;
    expect(edgeProposals[0].payload.bridgeKind).toBeNull();
    for (const child of [
      ...setupProposals,
      ...payoffProposals,
      ...edgeProposals,
    ]) {
      expect(child.payload.threadHypothesisId).toBe(hypothesisId);
    }
  });

  it.each(["setupProposals", "payoffProposals", "edgeProposals"] as const)(
    "%s の所属違いを位置の欠落より先に拒否する",
    (key) => {
      const linked = planned({ payoffs: [["b1"]], links: [[0, 0]] });
      const other = planned({
        acceptedIndex: 8,
        payoffs: [["b1"]],
        links: [[0, 0]],
      });
      const foreign = change(linked, { [key]: other.proposal[key] });
      expect(review([foreign], new Map())).toEqual({
        outcome: "all-dropped",
        units: [],
        rejected: [{ acceptedIndex: 7, reason: "foreign-child" }],
      });
    },
  );

  it("全根拠と対応を調べ、重複より位置不明を優先して候補ごとに一度だけ数える", () => {
    const duplicate = planned({ setups: [["a1"], ["alias"], ["a2", "a3"]] });
    const row = planned({
      acceptedIndex: 3,
      payoffs: [["b1"]],
      links: [[0, 0]],
    });
    const [edge] = row.proposal.edgeProposals;
    const missing = change(row, {
      edgeProposals: [
        {
          ...edge,
          payload: { ...edge.payload, evidenceAnchorIds: ["a1", "unknown"] },
        },
      ],
    });
    const partial = new Map(locations);
    partial.delete("a3");
    expect(
      review([duplicate, missing, planned({ acceptedIndex: 4 })], partial),
    ).toMatchObject({
      outcome: "accepted",
      rejected: [7, 3].map((acceptedIndex) => ({
        acceptedIndex,
        reason: "unknown-location",
      })),
      units: [{ planned: { item: { source: { acceptedIndex: 4 } } } }],
    });
  });

  it("仕込み同士・回収同士で位置の集合が同じ時だけ根ごと拒否する", () => {
    const setups = planned({
      setups: [
        ["a1", "a2"],
        ["a2", "alias"],
      ],
    });
    const payoffs = planned({
      acceptedIndex: 9,
      setups: [["b1"]],
      payoffs: [["a1"], ["alias"]],
    });
    const distinct = planned({
      acceptedIndex: 5,
      setups: [["a1"], ["long"], ["a2"], ["b1"]],
    });
    const result = review([setups, payoffs, distinct]);
    expect(result.rejected).toEqual(
      [7, 9].map((acceptedIndex) => ({
        acceptedIndex,
        reason: "duplicate-child",
      })),
    );
    expect(result.units.map((u) => u.planned)).toEqual([distinct]);
  });

  it("根だけは拒否し、既に満たした候補は提案の列が空でも返事の回収を数える", () => {
    const root = change(planned(), { setupProposals: [] });
    const satisfied = planned({
      acceptedIndex: 1,
      payoffs: [["b1"]],
      resolution: {
        status: "already-satisfied",
        ref: "FS1",
        reason: "setup-and-payoff-present",
      },
    });
    expect(review([root, satisfied])).toMatchObject({
      rejected: [{ acceptedIndex: 7, reason: "root-only" }],
      units: [{ planned: satisfied, blocked: true, noPayoffFound: false }],
    });
  });

  it("既存の同じ仕込みはそのまま残し、位置が違えば作者が根を確認済みでも確認を求める", () => {
    const same = { status: "same", setupRef: "old" } as const;
    const row = planned({ existing: same });
    const other = planned({
      resolution: { status: "resolved", ref: "FS1", method: "user-confirmed" },
      existing: { status: "same-scene-different-anchor", setupRefs: ["old"] },
    });
    const { units } = review([row, other]);
    expect(
      units[0].planned.proposal.setupProposals[0].payload.existing,
    ).toEqual(same);
    expect(units.map((u) => u.needsConfirmation)).toEqual([false, true]);
  });

  it("自動照合と曖昧な候補だけ確認待ちにし、作者が別物に指定した根だけに印を残す", () => {
    const resolved = { status: "resolved", ref: "FS1" } as const;
    const rows = [
      planned({
        resolution: { ...resolved, method: "core-and-marker-overlap" },
      }),
      planned({
        resolution: { ...resolved, method: "application-provenance" },
      }),
      planned({ resolution: { status: "ambiguous", candidates: [] } }),
      planned({ resolution: { ...resolved, method: "user-confirmed" } }),
      planned({ acceptedIndex: 2, chooseNew: true }),
      planned({ acceptedIndex: 3 }),
    ];
    const { units } = review(rows);
    expect(units.map((u) => u.needsConfirmation)).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
    expect(units[2].blocked).toBe(true);
    expect(
      units
        .filter((u) => u.intent === "create-new-chosen")
        .map((u) => u.planned),
    ).toEqual([rows[4]]);
  });

  it("Native の全組条件（同じ場面なら仕込み開始 < 回収開始）と対応なしでも一致する", () => {
    for (const setup of ["a1", "a2", "a3"]) {
      for (const payoff of ["a1", "a2", "a3"]) {
        const row = planned({ setups: [["b1"], [setup]], payoffs: [[payoff]] });
        const [unit] = review([row]).units;
        const allowed =
          locations.get(setup)!.start < locations.get(payoff)!.start;
        expect(unit.sameSceneOrderConflict).toBe(!allowed);
        expect(unit.blocked).toBe(!allowed);
      }
    }
  });

  it("各行の最小開始で違反の組を特定し、片方を外すか場面を変えて再計画すれば解除する", () => {
    const row = planned({
      setups: [["a3", "a1"], ["a2"]],
      payoffs: [["b1"], ["a3", "a2"]],
    });
    expect(review([row]).units[0]).toMatchObject({
      blocked: true,
      sameSceneOrderConflicts: [
        {
          reason: "same-scene-order",
          setupSignalId: "s1",
          payoffSignalId: "p1",
        },
      ],
    });
    const moved = planned({
      setups: [["a3", "a1"], ["a2"]],
      payoffs: [["b1"], ["b2"]],
    });
    for (const corrected of [
      change(row, { setupProposals: row.proposal.setupProposals.slice(0, 1) }),
      change(row, {
        payoffProposals: row.proposal.payoffProposals.slice(0, 1),
      }),
      moved,
    ]) {
      expect(review([corrected]).units[0]).toMatchObject({
        blocked: false,
        sameSceneOrderConflict: false,
        sameSceneOrderConflicts: [],
      });
    }
  });

  it("対応の種類が無い組は bridge-kind-required で blocked にし、信号 ID で組を特定する", () => {
    const row = planned({
      setups: [["a1"]],
      payoffs: [["b1"]],
      links: [[0, 0]],
    });
    expect(review([row]).units[0]).toMatchObject({
      blocked: true,
      sameSceneOrderConflicts: [],
      bridgeKindRequired: [
        {
          reason: "bridge-kind-required",
          setupSignalId: "s0",
          payoffSignalId: "p0",
        },
      ],
    });
  });

  it("作者が種類を選んだ組は bridge-kind-required を立てない", () => {
    const row = planned({
      setups: [["a1"]],
      payoffs: [["b1"]],
      links: [[0, 0]],
    });
    const [edge] = row.proposal.edgeProposals;
    const chosen = change(row, {
      edgeProposals: [
        { ...edge, payload: { ...edge.payload, bridgeKind: "direct-echo" } },
      ],
    });
    expect(review([chosen]).units[0]).toMatchObject({
      blocked: false,
      bridgeKindRequired: [],
    });
  });

  it("種類の無い組は、同じ場面の逆順と既存の blocked 理由を並べて残す", () => {
    const row = planned({
      setups: [["a2"], ["b1"]],
      payoffs: [["a1"]],
      links: [[1, 0]],
    });
    const withReason = change(row, {
      blocked: true,
      blockedReason: "既存の理由",
    });
    expect(review([withReason]).units[0]).toMatchObject({
      blocked: true,
      sameSceneOrderConflicts: [
        {
          reason: "same-scene-order",
          setupSignalId: "s0",
          payoffSignalId: "p0",
        },
      ],
      bridgeKindRequired: [
        {
          reason: "bridge-kind-required",
          setupSignalId: "s1",
          payoffSignalId: "p0",
        },
      ],
      planned: { proposal: { blockedReason: "既存の理由" } },
    });
  });

  it("上流の候補なしと全件除外を区別し、他段の除外は写さない", () => {
    for (const outcome of ["no-candidates", "all-dropped"] as const) {
      expect(
        buildForeshadowReviewPlan({
          plan: { outcome, planned: [], notEligible: [] },
          anchorLocations: locations,
        }),
      ).toEqual({ outcome, units: [], rejected: [] });
    }
    expect(review([]).outcome).toBe("all-dropped");
  });

  it("計画の型以外を import せず、保存・IPC・DB・repository に依存しない", () => {
    expect(source.match(/\b(?:import|from)\s*['"][^'"]+['"]/g)).toEqual([
      'from "./proposalPlanner"',
    ]);
    expect(source).not.toMatch(/\bimport(?!\s+type\b)/);
  });
});
