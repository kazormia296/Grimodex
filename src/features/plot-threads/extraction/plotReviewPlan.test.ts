// @vitest-environment node
import ts from "typescript";
import { describe, expect, it } from "vitest";
import type { PlotThreadHypothesisPayload } from "@/features/narrative-extraction/ir/inferences/plotThreadHypothesis";
import { planPlotThreadProposalsWithExclusions } from "./proposalPlanner";
import { buildPlotReviewPlan } from "./plotReviewPlan";
import source from "./plotReviewPlan.ts?raw";

const first: PlotThreadHypothesisPayload = {
  threadId: "plot-thread:2",
  core: { kind: "composite", components: [], unifyingConcern: "帰路を探す" },
  nameSuggestion: "帰還",
  descriptionSuggestion: "故郷への旅",
  prominence: "supporting",
  coverage: "partial",
  participantEntityIds: [],
  developmentInferenceIds: ["d1", "d2"],
  markerCandidates: ["s2", "s1"].map((documentRef, index) => ({
    documentRef,
    developmentInferenceIds: [`d${index + 1}`],
    primaryPhase: index === 0 ? "introduce" : "develop",
    secondaryPhase: null,
    noteSuggestion: null,
    roleSupport: [],
    evidenceAnchorIds: [`anchor:${documentRef}`],
  })),
  lifecycle: "open",
  existingResolution: { status: "none" },
  scopeEntry: "introduced-in-scope",
};
const second: PlotThreadHypothesisPayload = {
  ...first,
  threadId: "plot-thread:1",
};
const bound: PlotThreadHypothesisPayload = {
  ...first,
  threadId: "plot-thread:bound",
  existingResolution: {
    status: "resolved",
    ref: "PT1",
    method: "user-confirmed",
  },
};

describe("buildPlotReviewPlan", () => {
  it("異なる根で同じ文書を使えて、根と marker はどちらも P07 の順に残る", () => {
    const plan = planPlotThreadProposalsWithExclusions({
      hypotheses: [first, second],
    });
    const { units, rejected } = buildPlotReviewPlan(plan, new Set());
    expect(rejected).toEqual([]);
    expect(units).toHaveLength(2);
    for (const [index, unit] of units.entries()) {
      expect(unit.threadProposal).toEqual(plan.planned[index].threadProposal);
      expect(unit.markerProposals).toEqual(plan.planned[index].markerProposals);
      expect(unit.markerProposals.map((m) => m.payload.documentRef)).toEqual([
        "s2",
        "s1",
      ]);
      expect(unit.blocked).toBe(false);
    }
  });

  it("同じ根の文書参照が重複したら phase が違っても根ごと一件だけ拒否する", () => {
    const plan = planPlotThreadProposalsWithExclusions({
      hypotheses: [
        {
          ...first,
          markerCandidates: [
            ...first.markerCandidates,
            { ...first.markerCandidates[1], documentRef: "s2" },
            first.markerCandidates[1],
          ],
        },
        second,
      ],
    });
    const { units, rejected, unappliedChoices } = buildPlotReviewPlan(
      plan,
      new Set(),
    );
    expect(unappliedChoices).toEqual([]);
    expect(rejected).toEqual([
      { hypothesisId: first.threadId, reason: "duplicate-marker" },
    ]);
    expect(units.map((unit) => unit.threadProposal)).toEqual([
      plan.planned[1].threadProposal,
    ]);
  });

  it("別物指定のある根を二重 marker で拒否したら指定にも拒否理由を残す", () => {
    const plan = planPlotThreadProposalsWithExclusions({
      hypotheses: [
        {
          ...first,
          markerCandidates: [
            ...first.markerCandidates,
            first.markerCandidates[0],
          ],
        },
        second,
      ],
    });
    const result = buildPlotReviewPlan(
      plan,
      new Set([first.threadId, second.threadId]),
    );
    expect(result.rejected).toEqual([
      { hypothesisId: first.threadId, reason: "duplicate-marker" },
    ]);
    expect(result.unappliedChoices).toEqual(result.rejected);
    expect(result.units).toMatchObject([
      { hypothesisId: second.threadId, intent: "create-new-chosen" },
    ]);
  });

  it("同じ marker は既存参照のまま残し、新規の marker と区別する", () => {
    const plan = planPlotThreadProposalsWithExclusions({
      hypotheses: [bound],
      resolveExistingMarker: (_, marker) =>
        marker.documentRef === "s2"
          ? { status: "same", markerRef: "m1" }
          : { status: "absent" },
    });
    const { units } = buildPlotReviewPlan(plan, new Set());
    expect(units[0].blocked).toBe(false);
    expect(units[0].markerProposals.map((m) => m.payload.existing)).toEqual([
      { status: "same", markerRef: "m1" },
      { status: "absent" },
    ]);
  });

  it("別 phase の既存 marker は変更せず根ごと確認待ちにする", () => {
    const plan = planPlotThreadProposalsWithExclusions({
      hypotheses: [bound],
      resolveExistingMarker: (_, marker) =>
        marker.documentRef === "s1"
          ? { status: "same-scene-different-phase", markerRefs: ["m1", "m2"] }
          : { status: "absent" },
    });
    const original = structuredClone(plan);
    const { units } = buildPlotReviewPlan(plan, new Set());
    expect(units[0].blocked).toBe(true);
    expect(units[0].blockedReason).toBe("same-scene-different-phase");
    expect(units[0].markerProposals).toEqual(
      original.planned[0].markerProposals,
    );
    expect(plan).toEqual(original);
  });

  it("曖昧な結びは別物指定があっても未解決のまま取り込みを止める", () => {
    const plan = planPlotThreadProposalsWithExclusions({
      hypotheses: [
        {
          ...first,
          existingResolution: {
            status: "ambiguous",
            candidates: [{ ref: "PT1", score: 0.4, reasons: ["name-only"] }],
          },
        },
      ],
    });
    const { units, unappliedChoices } = buildPlotReviewPlan(
      plan,
      new Set([first.threadId]),
    );
    expect(units[0].blocked).toBe(true);
    expect(units[0].blockedReason).toBe(plan.planned[0].blockedReason);
    expect(units[0].threadProposal.payload.binding).toEqual({
      kind: "unresolved",
      candidateThreadRefs: ["PT1"],
    });
    expect(units[0]).not.toHaveProperty("intent");
    expect(unappliedChoices).toEqual([
      { hypothesisId: first.threadId, reason: "unresolved" },
    ]);
  });

  it("既存の根は別物指定があっても結びと説明の空欄補完だけを維持する", () => {
    const plan = planPlotThreadProposalsWithExclusions({ hypotheses: [bound] });
    const { units, unappliedChoices } = buildPlotReviewPlan(
      plan,
      new Set([bound.threadId]),
    );
    expect(units[0].threadProposal.payload).toMatchObject({
      binding: { kind: "bind-existing", threadRef: "PT1" },
      description: {
        kind: "fill-if-empty",
        value: bound.descriptionSuggestion,
      },
    });
    expect(units[0]).not.toHaveProperty("intent");
    expect(unappliedChoices).toEqual([
      { hypothesisId: bound.threadId, reason: "bind-existing" },
    ]);
  });

  it("新規候補が二件あっても作者が別物を選んだ一件だけに印を付ける", () => {
    const plan = planPlotThreadProposalsWithExclusions({
      hypotheses: [first, second],
    });
    const { units } = buildPlotReviewPlan(plan, new Set([second.threadId]));
    expect(units[0]).not.toHaveProperty("intent");
    expect(units[1].intent).toBe("create-new-chosen");
  });

  it("入力にない ID と新規条件に届かなかった ID の指定を理由別に残す", () => {
    const plan = planPlotThreadProposalsWithExclusions({
      hypotheses: [
        first,
        { ...second, markerCandidates: [second.markerCandidates[0]] },
      ],
    });
    const result = buildPlotReviewPlan(
      plan,
      new Set(["plot-thread:missing", second.threadId, first.threadId]),
    );
    expect(result.unappliedChoices).toEqual([
      { hypothesisId: "plot-thread:missing", reason: "unknown-hypothesis" },
      {
        hypothesisId: second.threadId,
        reason: "not-meeting-new-thread-minimum",
      },
    ]);
    expect(result.rejected).toEqual([]);
    expect(result.units).toHaveLength(1);
    expect(result.units[0].intent).toBe("create-new-chosen");
  });

  it("保存・IPC・DB・repository に依存せず P07 の型だけを import する", () => {
    const imports = ts.preProcessFile(source, true, true).importedFiles;
    expect(imports.map((entry) => entry.fileName)).toEqual([
      "./proposalPlanner",
    ]);
    expect(source).toMatch(/^import type /);
  });
});
