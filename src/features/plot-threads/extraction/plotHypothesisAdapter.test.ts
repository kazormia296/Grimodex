// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { ResolvedEvidenceAnchor } from "@/features/narrative-extraction/evidence/types";
import type { ThreadDevelopmentInferencePayload } from "@/features/narrative-extraction/ir/inferences/threadDevelopment";
import {
  adaptPlotHypotheses,
  type PlotHypothesisAdapterInput,
} from "./plotHypothesisAdapter";
import type { planPlotThreadProposals } from "./proposalPlanner";

function anchor(
  id: string,
  documentRef: string,
  start = 5,
): ResolvedEvidenceAnchor {
  return {
    id,
    documentRef,
    sourceRef: `source-${id}`,
    quote: "例",
    canonicalRange: { start, end: start + 1 },
    sourceRange: { start: 0, end: 1 },
    projection: { status: "exact", fragments: [] },
    context: { prefix: "", suffix: "" },
    method: "exact",
    initialMatchCount: 1,
    quoteDigest: "sha256:quote",
    snapshotDigest: "sha256:snapshot",
    contentDigest: "sha256:content",
    documentDigest: "sha256:document",
    documentArtifactDigest: "sha256:artifact",
    sourceDigest: "sha256:source",
  };
}

function ranged(
  id: string,
  documentRef: string,
  start: number,
  end: number,
): ResolvedEvidenceAnchor {
  return { ...anchor(id, documentRef), canonicalRange: { start, end } };
}

function development(
  developmentId: string,
  documentRef: string,
  advancement: ThreadDevelopmentInferencePayload["advancement"] = "establishes",
): ThreadDevelopmentInferencePayload {
  return {
    developmentId,
    documentRef,
    advancement,
    materiality: "major",
    centrality: "primary",
    explanation: "展開",
    sourceEventInferenceIds: [],
    sourceStateInferenceIds: [],
    sourceGoalInferenceIds: [],
    sourceConflictInferenceIds: [],
    sourceQuestionInferenceIds: [],
  };
}

const first = development("d1", "a");
const last = development("d2", "b", "resolves");
const candidate = {
  name: "筋",
  description: "説明",
  centralConcern: "関心",
  relatedEntryIds: ["entry"],
  developments: [],
};

function cluster(
  ...developmentIds: string[]
): PlotHypothesisAdapterInput["clusters"][number] {
  return {
    seed: { developmentIds },
    candidate,
    scopeEntry: "introduced-in-scope",
    hasStableClosureEvidence: false,
  };
}

function input(
  ...rows: ThreadDevelopmentInferencePayload[]
): PlotHypothesisAdapterInput {
  return {
    clusters: [cluster(...rows.map((row) => row.developmentId))],
    developmentsById: new Map(rows.map((row) => [row.developmentId, row])),
    inferenceIdsByDevelopmentId: new Map(
      rows.map(({ developmentId: id }) => [id, `inf-${id}`]),
    ),
    anchorsByDevelopmentId: new Map(
      rows.map(({ developmentId: id, documentRef }) => [
        id,
        [anchor(`ev-${id}`, documentRef)],
      ]),
    ),
    readingOrderByDocumentRef: new Map([
      ["a", 1],
      ["b", 1],
      ["c", 0],
    ]),
    createThreadId: () => "plot-thread:run",
  };
}

describe("adaptPlotHypotheses", () => {
  it("展開 ID を推論 ID に引き直し、対応のない展開を数えて外す", () => {
    const result = adaptPlotHypotheses({
      ...input(first, last),
      inferenceIdsByDevelopmentId: new Map([["d2", "inf-only"]]),
    });
    expect(result.droppedDevelopmentCount).toBe(1);
    expect(result.hypotheses[0].developmentInferenceIds).toEqual(["inf-only"]);
    expect(result.hypotheses[0].markerCandidates).toEqual([
      {
        documentRef: "b",
        developmentInferenceIds: ["inf-only"],
        evidenceAnchorIds: ["ev-d2"],
        primaryPhase: "develop",
        secondaryPhase: null,
        noteSuggestion: null,
        roleSupport: [
          { reason: "incremental-progress", sourceIds: ["inf-only"] },
        ],
      },
    ]);
  });

  it("推論 ID が一つも残らなければ仮説を作らない", () => {
    expect(
      adaptPlotHypotheses({
        ...input(first),
        inferenceIdsByDevelopmentId: new Map(),
      }),
    ).toMatchObject({
      hypotheses: [],
      skippedHypothesisCount: 1,
      droppedDevelopmentCount: 1,
    });
  });

  it("一場面でも仮説を残し、同じ場面の展開は seed 順の先頭の phase に束ねる", () => {
    const result = adaptPlotHypotheses({
      ...input(first, development("d2", "a", "reveals")),
      clusters: [cluster("d2", "d1")],
      anchorsByDevelopmentId: new Map([
        ["d1", [anchor("ev1", "a")]],
        ["d2", [anchor("ev2", "a", 7)]],
      ]),
    });
    expect(result.hypotheses).toHaveLength(1);
    expect(result.hypotheses[0].markerCandidates).toEqual([
      {
        documentRef: "a",
        primaryPhase: "turn",
        developmentInferenceIds: ["inf-d2", "inf-d1"],
        evidenceAnchorIds: ["ev2", "ev1"],
        roleSupport: [
          { reason: "decisive-revelation", sourceIds: ["inf-d2", "inf-d1"] },
        ],
        secondaryPhase: null,
        noteSuggestion: null,
      },
    ]);
  });

  it.each([
    [false, "develop", "open"],
    [true, "resolve", "resolved"],
  ] as const)(
    "resolves の phase と lifecycle は終結根拠 %s に従う",
    (hasStableClosureEvidence, phase, lifecycle) => {
      const { hypotheses } = adaptPlotHypotheses({
        ...input(last),
        clusters: [{ ...cluster("d2"), hasStableClosureEvidence }],
      });
      expect(hypotheses[0].markerCandidates[0].primaryPhase).toBe(phase);
      expect(hypotheses[0].lifecycle).toBe(lifecycle);
    },
  );

  it("入力順にかかわらず読順、同順は documentRef 順に並べる", () => {
    const early = development("d3", "c");
    for (const rows of [
      [last, first, early],
      [early, first, last],
    ]) {
      const [draft] = adaptPlotHypotheses(input(...rows)).hypotheses;
      expect(draft.markerCandidates.map((m) => m.documentRef)).toEqual([
        "c",
        "a",
        "b",
      ]);
    }
  });

  it("範囲より前からある筋の establishes は develop にする", () => {
    const [draft] = adaptPlotHypotheses({
      ...input(first),
      clusters: [{ ...cluster("d1"), scopeEntry: "preexisting-before-scope" }],
    }).hypotheses;
    expect(draft.scopeEntry).toBe("preexisting-before-scope");
    expect(draft.markerCandidates[0].primaryPhase).toBe("develop");
  });

  it("候補ごとの名前・説明・関心を使い、既存の筋とは照合しない", () => {
    const { hypotheses } = adaptPlotHypotheses({
      ...input(first, last),
      clusters: [
        cluster("d1"),
        {
          ...cluster("d2"),
          candidate: {
            ...candidate,
            name: "別筋",
            description: "別の説明",
            centralConcern: "別の関心",
          },
        },
      ],
    });
    expect(hypotheses).toMatchObject([
      { nameSuggestion: "筋", existingResolution: { status: "none" } },
      {
        nameSuggestion: "別筋",
        descriptionSuggestion: "別の説明",
        core: {
          kind: "composite",
          components: [],
          unifyingConcern: "別の関心",
        },
        participantEntityIds: [],
        existingResolution: { status: "none" },
      },
    ]);
  });

  it("空白だけの関心は数えて除き、作る仮説だけに呼び手の ID を使う", () => {
    const createThreadId = vi.fn(() => "plot-thread:caller" as const);
    const result = adaptPlotHypotheses({
      ...input(first, last),
      clusters: [
        {
          ...cluster("d1"),
          candidate: { ...candidate, centralConcern: " \t　" },
        },
        cluster("d2"),
      ],
      createThreadId,
    });
    expect(result.skippedHypothesisCount).toBe(1);
    expect(result.hypotheses.map((h) => h.threadId)).toEqual([
      "plot-thread:caller",
    ]);
    expect(createThreadId).toHaveBeenCalledTimes(1);
  });

  it("同一文書の同一 canonicalRange は展開をまたいで一つにし、別文書は残す", () => {
    const [draft] = adaptPlotHypotheses(
      input(first, development("d3", "a"), last),
    ).hypotheses;
    expect(draft.markerCandidates.map((m) => m.evidenceAnchorIds)).toEqual([
      ["ev-d1"],
      ["ev-d2"],
    ]);
    expect(draft.markerCandidates[0].developmentInferenceIds).toEqual([
      "inf-d1",
      "inf-d3",
    ]);
  });

  it("minor・primary・progresses は marker だけを外す", () => {
    const result = adaptPlotHypotheses(
      input({ ...first, materiality: "minor", advancement: "progresses" }),
    );
    expect(result.excludedMarkerCount).toBe(1);
    expect(result.droppedDevelopmentCount).toBe(0);
    expect(result.hypotheses[0].developmentInferenceIds).toEqual(["inf-d1"]);
    expect(result.hypotheses[0].markerCandidates).toEqual([]);
  });

  it("読順や同じ文書の根拠を欠く行は marker を作らず推論 ID を残す", () => {
    const result = adaptPlotHypotheses({
      ...input(first, last, development("d3", "c")),
      readingOrderByDocumentRef: new Map([
        ["a", 0],
        ["b", 1],
      ]),
      anchorsByDevelopmentId: new Map([
        ["d2", [anchor("wrong", "a")]],
        ["d3", [anchor("ev3", "c")]],
      ]),
    });
    expect(result.excludedMarkerCount).toBe(3);
    expect(result.hypotheses[0].developmentInferenceIds).toEqual([
      "inf-d1",
      "inf-d2",
      "inf-d3",
    ]);
    expect(result.hypotheses[0].markerCandidates).toEqual([]);
  });

  it.each([
    {
      label: "start",
      left: { start: 5, end: 6 },
      right: { start: 4, end: 6 },
    },
    {
      label: "end",
      left: { start: 5, end: 6 },
      right: { start: 5, end: 7 },
    },
  ])(
    "同じ文書で範囲の $label だけ違う二つの引用は、重複にせず残す",
    ({ left, right }) => {
      const result = adaptPlotHypotheses({
        ...input(first),
        anchorsByDevelopmentId: new Map([
          [
            "d1",
            [
              ranged("ev-left", "a", left.start, left.end),
              ranged("ev-right", "a", right.start, right.end),
            ],
          ],
        ]),
      });
      expect(result.hypotheses[0].markerCandidates).toMatchObject([
        { evidenceAnchorIds: ["ev-left", "ev-right"] },
      ]);
    },
  );

  it("二つの候補が同じ箇所を引いても、仮説ごとに自分の引用を残す", () => {
    const result = adaptPlotHypotheses({
      ...input(first, development("d2", "a")),
      clusters: [cluster("d1"), cluster("d2")],
      anchorsByDevelopmentId: new Map([
        ["d1", [ranged("ev-1", "a", 5, 6)]],
        ["d2", [ranged("ev-2", "a", 5, 6)]],
      ]),
    });
    expect(
      result.hypotheses.map((h) => h.markerCandidates[0].evidenceAnchorIds),
    ).toEqual([["ev-1"], ["ev-2"]]);
  });

  it("根拠が空の展開は推論 ID を残し、marker は作らずに数える", () => {
    const result = adaptPlotHypotheses({
      ...input(first),
      anchorsByDevelopmentId: new Map([["d1", []]]),
    });
    expect(result.excludedMarkerCount).toBe(1);
    expect(result.hypotheses[0].developmentInferenceIds).toEqual(["inf-d1"]);
    expect(result.hypotheses[0].markerCandidates).toEqual([]);
  });

  it("本体を欠く展開は推論 ID があっても数えて外し、残りだけで仮説を作る", () => {
    const result = adaptPlotHypotheses({
      ...input(first, last),
      developmentsById: new Map([["d1", first]]),
    });
    expect(result.droppedDevelopmentCount).toBe(1);
    expect(result.hypotheses[0].developmentInferenceIds).toEqual(["inf-d1"]);
    expect(
      result.hypotheses[0].markerCandidates.map((m) => m.documentRef),
    ).toEqual(["a"]);
  });

  it("未指定の prominence と coverage は unknown のまま planner へ渡せない", () => {
    const { hypotheses } = adaptPlotHypotheses(input(first));
    expect(hypotheses[0]).toMatchObject({
      prominence: "unknown",
      coverage: "unknown",
    });
    // @ts-expect-error 未確定の draft は planner の入力ではない
    void ({ hypotheses } satisfies Parameters<
      typeof planPlotThreadProposals
    >[0]);
  });

  it("指定された prominence と coverage はそのまま写す", () => {
    const { hypotheses } = adaptPlotHypotheses({
      ...input(first),
      clusters: [
        { ...cluster("d1"), prominence: "supporting", coverage: "partial" },
      ],
    });
    expect(hypotheses[0]).toMatchObject({
      prominence: "supporting",
      coverage: "partial",
    });
  });
});
