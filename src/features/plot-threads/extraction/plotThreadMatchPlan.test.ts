// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { PlotThreadHypothesisPayload } from "@/features/narrative-extraction/ir/inferences/plotThreadHypothesis";
import {
  matchExistingPlotThread,
  matchPlotThreadForReview,
  type ExistingPlotThreadCatalogRecord,
  type MatchExistingPlotThreadInput,
} from "./existingThreadMatcher";
import type { PlotThreadHypothesisDraft } from "./plotHypothesisAdapter";
import {
  planPlotThreadProposals,
  planPlotThreadProposalsWithExclusions,
} from "./proposalPlanner";

const draft: PlotThreadHypothesisDraft = {
  threadId: "plot-thread:1",
  core: { kind: "composite", components: [], unifyingConcern: "帰路を探す" },
  nameSuggestion: " 帰還 ",
  descriptionSuggestion: "故郷への旅",
  prominence: "unknown",
  coverage: "unknown",
  participantEntityIds: [],
  developmentInferenceIds: ["d1", "d2"],
  markerCandidates: ["s1", "s2"].map((documentRef, index) => ({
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
const input: MatchExistingPlotThreadInput = {
  nameSuggestion: draft.nameSuggestion,
  coreKind: draft.core.kind,
  markerDocumentRefs: draft.markerCandidates.map((m) => m.documentRef),
};
const row: ExistingPlotThreadCatalogRecord = {
  ref: "PT1",
  name: "帰還",
  coreKind: "composite",
  markerDocumentRefs: ["s1"],
};
const hypothesis: PlotThreadHypothesisPayload = {
  ...draft,
  prominence: "supporting",
  coverage: "partial",
};

describe("matchPlotThreadForReview", () => {
  const singleScene: MatchExistingPlotThreadInput = {
    nameSuggestion: "帰還",
    coreKind: "composite",
    markerDocumentRefs: ["s1"],
  };

  it("同じ場面で同名でも種類が異なれば低いスコアの未確定候補にする", () => {
    expect(
      matchPlotThreadForReview(singleScene, [{ ...row, coreKind: "conflict" }]),
    ).toEqual({
      status: "ambiguous",
      candidates: [{ ref: "PT1", score: 0.4, reasons: ["name-only"] }],
    });
  });

  it("同じ場面で同種でも別題なら候補にしない", () => {
    expect(
      matchPlotThreadForReview(singleScene, [{ ...row, name: "別題" }]),
    ).toEqual({ status: "none" });
  });

  it("同名・同種で場面が重なる全行を残し、旧 matcher だけが先頭を返す", () => {
    const rows: ExistingPlotThreadCatalogRecord[] = [
      row,
      { ...row, ref: "PT2" },
    ];
    expect(matchExistingPlotThread(input, rows)).toEqual({
      status: "resolved",
      ref: "PT1",
      method: "core-and-marker-overlap",
    });
    const existingResolution = matchPlotThreadForReview(input, rows);
    expect(existingResolution).toMatchObject({
      status: "ambiguous",
      candidates: [{ ref: "PT1" }, { ref: "PT2" }],
    });
    const { planned, notEligible } = planPlotThreadProposalsWithExclusions({
      hypotheses: [{ ...hypothesis, existingResolution }],
    });
    expect(planned[0].blocked).toBe(true);
    expect(planned[0].threadProposal.payload.binding).toEqual({
      kind: "unresolved",
      candidateThreadRefs: ["PT1", "PT2"],
    });
    expect(planned[0].markerProposals).toEqual([]);
    expect(notEligible).toEqual([]);
  });

  it("改題後も来歴で候補を特定し、同じ行の場面一致は重複して数えない", () => {
    const record = { ...row, applicationProvenanceKeys: ["key"] };
    for (const nameSuggestion of ["新しい題", row.name]) {
      expect(
        matchPlotThreadForReview(
          { ...input, nameSuggestion, provenanceKeys: ["key"] },
          [record],
        ),
      ).toEqual({
        status: "resolved",
        ref: "PT1",
        method: "application-provenance",
      });
    }
  });

  it("来歴が複数の行に一致し、場面一致もあるときはどれも優先しない", () => {
    const renamed = {
      ...row,
      name: "旧題",
      applicationProvenanceKeys: ["key"],
    };
    expect(
      matchPlotThreadForReview({ ...input, provenanceKeys: ["key"] }, [
        renamed,
        { ...renamed, ref: "PT2" },
        { ...row, ref: "PT3" },
      ]),
    ).toMatchObject({
      status: "ambiguous",
      candidates: [
        { ref: "PT1", score: 1, reasons: ["application-provenance"] },
        { ref: "PT2", score: 1, reasons: ["application-provenance"] },
        { ref: "PT3", score: 1, reasons: ["core-and-marker-overlap"] },
      ],
    });
  });

  it("同名だけなら種類別の既存スコアを保ち、一件でも結ばない", () => {
    const nameOnly = { ...input, markerDocumentRefs: [] };
    expect(matchPlotThreadForReview(nameOnly, [row])).toEqual({
      status: "ambiguous",
      candidates: [
        { ref: "PT1", score: 0.6, reasons: ["name-only", "core-kind-match"] },
      ],
    });
    expect(
      matchPlotThreadForReview(nameOnly, [{ ...row, coreKind: "conflict" }]),
    ).toEqual({
      status: "ambiguous",
      candidates: [{ ref: "PT1", score: 0.4, reasons: ["name-only"] }],
    });
    expect(matchPlotThreadForReview(input, [])).toEqual({ status: "none" });
  });
});

describe("planPlotThreadProposalsWithExclusions", () => {
  const confirmed: PlotThreadHypothesisPayload = {
    ...hypothesis,
    existingResolution: {
      status: "resolved",
      ref: "PT2",
      method: "user-confirmed",
    },
  };

  it("作者が選んだ既存行への結びを提案する", () => {
    const { planned } = planPlotThreadProposalsWithExclusions({
      hypotheses: [confirmed],
    });
    expect(planned[0].threadProposal.payload.binding).toEqual({
      kind: "bind-existing",
      threadRef: "PT2",
    });
  });

  it("既存行の説明は空欄補完だけを提案し、提案文が空なら何もしない", () => {
    const { planned } = planPlotThreadProposalsWithExclusions({
      hypotheses: [
        confirmed,
        { ...confirmed, threadId: "plot-thread:2", descriptionSuggestion: " " },
      ],
    });
    expect(planned.map((p) => p.threadProposal.payload.description)).toEqual([
      { kind: "fill-if-empty", value: hypothesis.descriptionSuggestion },
      { kind: "leave" },
    ]);
  });

  it("作者が別物を選んだ場合は元の候補を変えず、P08 に新規作成案を渡せる", () => {
    const original = { ...row, description: "記入済み" };
    const existing = Object.freeze({ ...original });
    const candidate = {
      ...hypothesis,
      existingResolution: matchPlotThreadForReview(input, [existing]),
    };
    // 別物という意思の印は P08 が持ち、ここでは既存行を指定せずに再計画する。
    const { planned } = planPlotThreadProposalsWithExclusions({
      hypotheses: [{ ...candidate, existingResolution: { status: "none" } }],
    });
    expect(planned[0].threadProposal.payload.binding).toEqual({
      kind: "create-new",
    });
    expect(existing).toEqual(original);
    expect(candidate.existingResolution).toEqual({
      status: "resolved",
      ref: "PT1",
      method: "core-and-marker-overlap",
    });
  });

  it("根拠が二つでも一場面なら除外理由を一件返し、他の提案は旧 planner と一致する", () => {
    const singleScene: PlotThreadHypothesisPayload = {
      ...hypothesis,
      threadId: "plot-thread:single",
      markerCandidates: hypothesis.markerCandidates.map((m) => ({
        ...m,
        documentRef: "s1",
      })),
    };
    const options = {
      hypotheses: [singleScene, hypothesis],
      createId: () => "fixed",
      resolveExistingMarker: () =>
        ({ status: "same", markerRef: "m1" }) as const,
    };
    const result = planPlotThreadProposalsWithExclusions(options);
    expect(result.notEligible).toEqual([
      {
        hypothesisId: singleScene.threadId,
        reason: "not-meeting-new-thread-minimum",
      },
    ]);
    expect(result.planned).toHaveLength(1);
    expect(result.planned).toEqual(planPlotThreadProposals(options));
  });
});
