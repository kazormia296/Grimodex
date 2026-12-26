// @vitest-environment node
import type { PlotThreadHypothesisPayload } from "@/features/narrative-extraction/ir/inferences/plotThreadHypothesis";
import { describe, expect, it } from "vitest";
import { planPlotThreadProposalsWithExclusions } from "@/features/plot-threads/extraction/proposalPlanner";
import {
  buildPlotReviewPlan,
  type PlotReviewUnit,
} from "@/features/plot-threads/extraction/plotReviewPlan";
import { buildD4PlotReviewPayload } from "./d4PlotReviewPayload";
import fixtures from "./d4PlotReviewPayload.fixtures.json";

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
const bound: PlotThreadHypothesisPayload = {
  ...first,
  threadId: "plot-thread:bound",
  existingResolution: {
    status: "resolved",
    ref: "PT1",
    method: "user-confirmed",
  },
};

function unit(
  hypothesis: PlotThreadHypothesisPayload = first,
  existing?: (
    documentRef: string,
    index: number,
  ) =>
    | { readonly status: "absent" }
    | { readonly status: "same"; readonly markerRef: string }
    | {
        readonly status: "same-scene-different-phase";
        readonly markerRefs: readonly string[];
      },
  chosen: boolean = false,
): PlotReviewUnit {
  const plan = planPlotThreadProposalsWithExclusions({
    hypotheses: [hypothesis],
    ...(existing && {
      resolveExistingMarker: (_, marker) =>
        existing(
          marker.documentRef,
          marker.documentRef === "s2" ? 0 : marker.documentRef === "s1" ? 1 : 2,
        ),
    }),
  });
  return buildPlotReviewPlan(
    plan,
    chosen ? new Set([hypothesis.threadId]) : new Set(),
  ).units[0];
}

const expectedMarkers = [
  {
    threadHypothesisId: "plot-thread:2",
    documentRef: "s2",
    phaseType: "introduce",
    note: null,
    developmentInferenceIds: ["d1"],
    evidenceAnchorIds: ["anchor:s2"],
    existing: { status: "absent" },
  },
  {
    threadHypothesisId: "plot-thread:2",
    documentRef: "s1",
    phaseType: "develop",
    note: null,
    developmentInferenceIds: ["d2"],
    evidenceAnchorIds: ["anchor:s1"],
    existing: { status: "absent" },
  },
];

describe("buildD4PlotReviewPayload", () => {
  it("uses the four fixture cases", () => {
    expect(fixtures).toHaveLength(4);
  });

  it.each(fixtures)("reports marker losses for $name", (fixture) => {
    const source = unit(fixture.thread === "new" ? first : bound);
    const withExtraMarker = fixture.extraMarker
      ? ({
          ...source,
          markerProposals: [
            ...source.markerProposals,
            {
              ...source.markerProposals[1],
              payload: {
                ...source.markerProposals[1].payload,
                documentRef: "s3",
                phaseType: "climax" as const,
              },
            },
          ],
        } as PlotReviewUnit)
      : source;
    const result = buildD4PlotReviewPayload({
      ...withExtraMarker,
      blocked: fixture.blocked,
      markerProposals: withExtraMarker.markerProposals.map(
        (proposal, index) => {
          const state = fixture.markerStates[index];
          const existing =
            state === "absent"
              ? { status: "absent" as const }
              : state === "same"
                ? { status: "same" as const, markerRef: "M1" }
                : {
                    status: "same-scene-different-phase" as const,
                    markerRefs: state.slice("refs:".length).split(","),
                  };
          return { ...proposal, payload: { ...proposal.payload, existing } };
        },
      ),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload).toStrictEqual(fixture.savedPayload);
    expect(result.drops).toStrictEqual(fixture.expectedDrops);
  });
  it("omits a marker with no refs so the payload has no empty markerRefs", () => {
    const source = unit(bound, (documentRef) =>
      documentRef === "s2"
        ? { status: "same-scene-different-phase", markerRefs: [] }
        : { status: "absent" },
    );
    const result = buildD4PlotReviewPayload(source);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.drops).toEqual([
      {
        documentRef: "s2",
        phaseType: "introduce",
        ref: "",
        reason: "empty-refs",
        index: 0,
        beforeCount: 0,
        afterCount: 0,
      },
    ]);
    expect(
      result.payload.markers.map(({ documentRef }) => documentRef),
    ).toEqual(["s1"]);
    expect(
      result.payload.markers.some(
        (marker) =>
          marker.existing.status === "same-scene-different-phase" &&
          marker.existing.markerRefs.length === 0,
      ),
    ).toBe(false);
  });
  it("builds the explicit persistence shape", () => {
    expect(buildD4PlotReviewPayload(unit())).toStrictEqual({
      ok: true,
      drops: [],
      payload: {
        thread: {
          threadHypothesisId: "plot-thread:2",
          binding: { kind: "create-new" },
          name: "帰還",
          description: { kind: "set-on-create", value: "故郷への旅" },
          prominence: null,
          core: {
            kind: "composite",
            components: [],
            unifyingConcern: "帰路を探す",
          },
        },
        markers: expectedMarkers,
        blocked: false,
      },
    });
  });

  it("includes chosen intent only when present", () => {
    const chosen = buildD4PlotReviewPayload(unit(first, undefined, true));
    const ordinary = buildD4PlotReviewPayload(unit());
    expect(chosen.ok).toBe(true);
    if (!chosen.ok) return;
    expect("intent" in chosen.payload).toBe(true);
    expect(ordinary.ok).toBe(true);
    if (!ordinary.ok) return;
    expect("intent" in ordinary.payload).toBe(false);
  });

  it("preserves binding and blocked state for existing threads", () => {
    const result = buildD4PlotReviewPayload(
      unit(bound, (ref) =>
        ref === "s2"
          ? { status: "same-scene-different-phase", markerRefs: ["M1"] }
          : { status: "absent" },
      ),
    );
    expect(result).toMatchObject({
      ok: true,
      payload: {
        blocked: true,
        thread: { binding: { kind: "bind-existing", threadRef: "PT1" } },
      },
    });
  });

  it("deduplicates evidence anchors and conflicting existing marker refs", () => {
    const source = unit(bound, (ref) =>
      ref === "s2"
        ? {
            status: "same-scene-different-phase",
            markerRefs: ["M1", "M1", "x"],
          }
        : { status: "absent" },
    );
    const mutated = {
      ...source,
      markerProposals: source.markerProposals.map((marker, index) =>
        index === 0
          ? {
              ...marker,
              payload: {
                ...marker.payload,
                evidenceAnchorIds: ["anchor:s2", "anchor:s2", "x"] as [
                  string,
                  ...string[],
                ],
              },
            }
          : marker,
      ),
    } as PlotReviewUnit;
    const result = buildD4PlotReviewPayload(mutated);
    expect(result).toMatchObject({
      ok: true,
      payload: {
        markers: [
          {
            evidenceAnchorIds: ["anchor:s2", "x"],
            existing: {
              status: "same-scene-different-phase",
              markerRefs: ["M1", "M1", "x"],
            },
          },
          { existing: { status: "absent" } },
        ],
      },
    });
  });

  it("drops a later same marker that reuses an earlier ref", () => {
    const result = buildD4PlotReviewPayload(
      unit(bound, () => ({ status: "same", markerRef: "M1" })),
    );
    expect(result).toMatchObject({
      ok: true,
      payload: {
        markers: [
          { documentRef: "s2", existing: { status: "same", markerRef: "M1" } },
        ],
      },
    });
  });

  it("drops already claimed same refs and retains only unclaimed phase refs", () => {
    const result = buildD4PlotReviewPayload(
      unit(bound, (ref) =>
        ref === "s2"
          ? { status: "same-scene-different-phase", markerRefs: ["M1", "M2"] }
          : { status: "same-scene-different-phase", markerRefs: ["M2", "M3"] },
      ),
    );
    expect(result).toMatchObject({
      ok: true,
      payload: {
        markers: [
          {
            existing: {
              status: "same-scene-different-phase",
              markerRefs: ["M1", "M2"],
            },
          },
          {
            existing: {
              status: "same-scene-different-phase",
              markerRefs: ["M3"],
            },
          },
        ],
      },
    });
    const exhausted = buildD4PlotReviewPayload(
      unit(bound, (ref) =>
        ref === "s2"
          ? { status: "same", markerRef: "M1" }
          : { status: "same-scene-different-phase", markerRefs: ["M1"] },
      ),
    );
    expect(exhausted).toMatchObject({
      ok: true,
      payload: { markers: [{ existing: { status: "same", markerRef: "M1" } }] },
    });
  });

  it.each(["\u3000", "\u0085", "\uFEFF"])(
    "rejects whitespace-only name %j",
    (name) => {
      const source = unit();
      const invalid = {
        ...source,
        threadProposal: {
          ...source.threadProposal,
          payload: { ...source.threadProposal.payload, name },
        },
      } as PlotReviewUnit;
      expect(buildD4PlotReviewPayload(invalid)).toStrictEqual({
        ok: false,
        reason: "blank-name",
      });
    },
  );

  it("preserves name whitespace and rejects unsupported or blank core", () => {
    const source = unit();
    const padded = {
      ...source,
      threadProposal: {
        ...source.threadProposal,
        payload: { ...source.threadProposal.payload, name: " 帰還 " },
      },
    } as PlotReviewUnit;
    expect(buildD4PlotReviewPayload(padded)).toMatchObject({
      ok: true,
      payload: { thread: { name: " 帰還 " } },
    });
    const processCore = {
      ...source,
      threadProposal: {
        ...source.threadProposal,
        payload: {
          ...source.threadProposal.payload,
          core: {
            kind: "process",
            subject: "x",
            processType: "journey",
            expectedEndpoint: null,
          },
        },
      },
    } as unknown as PlotReviewUnit;
    expect(buildD4PlotReviewPayload(processCore)).toStrictEqual({
      ok: false,
      reason: "unsupported-core",
    });
    const components = {
      ...source,
      threadProposal: {
        ...source.threadProposal,
        payload: {
          ...source.threadProposal.payload,
          core: {
            ...source.threadProposal.payload.core,
            components: [
              {
                kind: "process",
                subject: "x",
                processType: "journey",
                expectedEndpoint: null,
              },
            ],
          },
        },
      },
    } as unknown as PlotReviewUnit;
    expect(buildD4PlotReviewPayload(components)).toStrictEqual({
      ok: false,
      reason: "unsupported-core",
    });
    const blankConcern = {
      ...source,
      threadProposal: {
        ...source.threadProposal,
        payload: {
          ...source.threadProposal.payload,
          core: {
            ...source.threadProposal.payload.core,
            unifyingConcern: "\u3000",
          },
        },
      },
    } as PlotReviewUnit;
    expect(buildD4PlotReviewPayload(blankConcern)).toStrictEqual({
      ok: false,
      reason: "blank-concern",
    });
  });

  it("ignores unknown input keys and emits no proposal metadata", () => {
    const source = unit();
    const contaminated = {
      ...source,
      threadProposal: {
        ...source.threadProposal,
        payload: {
          ...source.threadProposal.payload,
          confidence: "high",
          core: { ...source.threadProposal.payload.core, confidence: "high" },
        },
      },
      markerProposals: source.markerProposals.map((marker) => ({
        ...marker,
        payload: {
          ...marker.payload,
          confidence: "high",
          existing: { ...marker.payload.existing, confidence: "high" },
        },
      })),
    } as unknown as PlotReviewUnit;
    expect(buildD4PlotReviewPayload(contaminated)).toStrictEqual(
      buildD4PlotReviewPayload(source),
    );
  });

  it.each([
    { kind: "create-new" },
    { kind: "bind-existing", threadRef: "PT1" },
    { kind: "unresolved", candidateThreadRefs: ["PT1", "PT2"] },
  ])("drops unknown keys from the $kind binding", (binding) => {
    const source = unit();
    const contaminated = {
      ...source,
      threadProposal: {
        ...source.threadProposal,
        payload: {
          ...source.threadProposal.payload,
          binding: { ...binding, confidence: "high" },
        },
      },
    } as unknown as PlotReviewUnit;
    const result = buildD4PlotReviewPayload(contaminated);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.thread.binding).toStrictEqual(binding);
  });

  it.each([
    { kind: "set-on-create", value: "故郷への旅" },
    { kind: "fill-if-empty", value: "故郷への旅" },
    { kind: "leave" },
  ])("drops unknown keys from the $kind description", (description) => {
    const source = unit();
    const contaminated = {
      ...source,
      threadProposal: {
        ...source.threadProposal,
        payload: {
          ...source.threadProposal.payload,
          description: { ...description, confidence: "high" },
        },
      },
    } as unknown as PlotReviewUnit;
    const result = buildD4PlotReviewPayload(contaminated);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.thread.description).toStrictEqual(description);
  });

  it.each([
    { status: "same", markerRef: "M1" },
    { status: "same-scene-different-phase", markerRefs: ["M1"] },
  ])("drops unknown keys from a $status existing marker", (existing) => {
    const source = unit(bound);
    const [marker] = source.markerProposals;
    const contaminated = {
      ...source,
      markerProposals: [
        {
          ...marker,
          payload: {
            ...marker.payload,
            existing: { ...existing, confidence: "high" },
          },
        },
      ],
    } as unknown as PlotReviewUnit;
    const result = buildD4PlotReviewPayload(contaminated);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.markers[0].existing).toStrictEqual(existing);
  });

  it("drops existing markers when the thread is create-new", () => {
    const source = unit(first, () => ({ status: "same", markerRef: "M1" }));
    const result = buildD4PlotReviewPayload(source);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.markers).toEqual([]);
    expect(result.drops).toEqual([
      {
        documentRef: "s2",
        phaseType: "introduce",
        ref: "M1",
        reason: "create-new-existing-marker",
        index: 0,
      },
      {
        documentRef: "s1",
        phaseType: "develop",
        ref: "M1",
        reason: "create-new-existing-marker",
        index: 1,
      },
    ]);
  });

  it("keeps a non-null marker note instead of filling null", () => {
    const source = unit();
    const [marker] = source.markerProposals;
    const noted = {
      ...source,
      markerProposals: [
        { ...marker, payload: { ...marker.payload, note: "帰路の手掛かり" } },
      ],
    } as PlotReviewUnit;
    const result = buildD4PlotReviewPayload(noted);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.markers[0].note).toBe("帰路の手掛かり");
  });
});
