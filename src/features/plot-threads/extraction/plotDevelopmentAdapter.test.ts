// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { ResolvedEvidenceAnchor } from "@/features/narrative-extraction/evidence/types";
import {
  adaptPlotDevelopments,
  type PlotDevelopmentAdapterInput,
} from "./plotDevelopmentAdapter";
import type {
  PlotReviewCandidate,
  PlotReviewDevelopment,
} from "./plotReviewInput";

function anchor(id: string, documentRef: string): ResolvedEvidenceAnchor {
  return {
    id,
    documentRef,
    sourceRef: `source-${id}`,
    quote: id,
    canonicalRange: { start: 5, end: 6 },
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

const a = anchor("a", "doc1");
const b = anchor("b", "doc2");
const c = anchor("c", "doc1");
const first: PlotReviewDevelopment = {
  sceneId: "s1",
  advancement: "establishes",
  materiality: "moderate",
  centrality: "secondary",
  explanation: "発端",
  citations: [{ sourceRef: a.sourceRef, quote: a.quote }],
};
const mention: PlotReviewDevelopment = {
  ...first,
  materiality: "minor",
  citations: [{ sourceRef: c.sourceRef, quote: c.quote }],
};
const last: PlotReviewDevelopment = {
  ...mention,
  sceneId: "s2",
  advancement: "resolves",
  centrality: "primary",
  explanation: "決着",
  citations: [{ sourceRef: b.sourceRef, quote: b.quote }],
};

function candidate(
  ...developments: PlotReviewDevelopment[]
): PlotReviewCandidate {
  return {
    name: "筋",
    description: "説明",
    centralConcern: "関心",
    relatedEntryIds: [],
    developments,
  };
}

function input(
  candidates: PlotReviewCandidate[],
  resolved: PlotDevelopmentAdapterInput["resolved"],
): PlotDevelopmentAdapterInput {
  let next = 0;
  return {
    parse: { outcome: "accepted", candidates, dropped: [] },
    resolved,
    sceneDocumentRefs: new Map([
      ["s1", "doc1"],
      ["s2", "doc2"],
    ]),
    createInferenceId: () => `id-${++next}`,
  };
}

describe("adaptPlotDevelopments", () => {
  it("展開順に生成した ID と根拠の文書参照を持つ IR を返す", () => {
    const plot = candidate(first, last);
    const data = input([plot], [[[a], [b]]]);
    const createInferenceId = vi.fn(data.createInferenceId);
    const result = adaptPlotDevelopments({ ...data, createInferenceId });
    expect(result.outcome).toBe("accepted");
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0].candidate).toEqual(plot);
    expect(createInferenceId).toHaveBeenCalledTimes(2);
    const sources = {
      sourceEventInferenceIds: [],
      sourceStateInferenceIds: [],
      sourceGoalInferenceIds: [],
      sourceConflictInferenceIds: [],
      sourceQuestionInferenceIds: [],
    };
    expect(
      result.candidates[0].developments.map((d) => d.inference),
    ).toStrictEqual([
      {
        kind: "plot.thread-development",
        inferenceId: "id-1",
        payload: {
          ...sources,
          developmentId: "id-1",
          documentRef: "doc1",
          advancement: "establishes",
          materiality: "moderate",
          centrality: "secondary",
          explanation: "発端",
        },
      },
      {
        kind: "plot.thread-development",
        inferenceId: "id-2",
        payload: {
          ...sources,
          developmentId: "id-2",
          documentRef: "doc2",
          advancement: "resolves",
          materiality: "minor",
          centrality: "primary",
          explanation: "決着",
        },
      },
    ]);
  });

  it("単なる言及は IR に含めず数える", () => {
    const result = adaptPlotDevelopments(
      input([candidate(mention, first)], [[[c], [a]]]),
    );
    expect(result.nonMaterialCount).toBe(1);
    expect(result.candidates[0].developments.map((d) => d.anchors)).toEqual([
      [a],
    ]);
  });

  it("言及だけの候補と展開のない候補を落とし、言及の数は残す", () => {
    const result = adaptPlotDevelopments(
      input([candidate(mention), candidate()], [[[c]]]),
    );
    expect(result.dropped).toEqual([
      { acceptedIndex: 0, reason: "no-material-development" },
      { acceptedIndex: 1, reason: "no-material-development" },
    ]);
    expect(result.nonMaterialCount).toBe(1);
  });

  it("言及でも未解決なら候補ごと落とし、先の文書不一致より優先する", () => {
    const result = adaptPlotDevelopments(
      input(
        [candidate(first, mention), candidate(mention, last)],
        [
          [[a], null],
          [[b], null],
        ],
      ),
    );
    expect(result.candidates).toEqual([]);
    expect(result.nonMaterialCount).toBe(0);
    expect(result.dropped).toEqual([
      { acceptedIndex: 0, reason: "unresolved-citation" },
      { acceptedIndex: 1, reason: "unresolved-citation" },
    ]);
  });

  it("一つでも文書が違えば落とし、一致する前後の候補だけ順に残す", () => {
    const pair = {
      ...mention,
      citations: [...mention.citations, ...first.citations],
    };
    const result = adaptPlotDevelopments(
      input(
        [candidate(last), candidate(first, pair), candidate(pair, first)],
        [[[b]], [[a], [c, b]], [[c, a], [a]]],
      ),
    );
    expect(result.outcome).toBe("accepted");
    expect(result.candidates.map((row) => row.acceptedIndex)).toEqual([0, 2]);
    expect(result.dropped).toEqual([
      { acceptedIndex: 1, reason: "document-mismatch" },
    ]);
    expect(result.nonMaterialCount).toBe(1);
  });

  it("解析で全件落ちた結果を候補なしに変えない", () => {
    const dropped = [{ index: 0, reason: "invalid-kind" }] as const;
    const result = adaptPlotDevelopments({
      ...input([], []),
      parse: { outcome: "all-dropped", candidates: [], dropped },
    });
    expect(result.outcome).toBe("all-dropped");
    expect(result.parseDropped).toEqual(dropped);
    expect(result.dropped).toEqual([]);
  });

  it("解析で候補なしなら全件数がゼロになる", () => {
    expect(
      adaptPlotDevelopments({
        ...input([], []),
        parse: { outcome: "no-candidates", candidates: [], dropped: [] },
      }),
    ).toEqual({
      outcome: "no-candidates",
      candidates: [],
      nonMaterialCount: 0,
      parseDropped: [],
      dropped: [],
    });
  });

  it("返事の位置と採用候補の位置を分け、落とした件数を合算できる", () => {
    const data = input([candidate(first), candidate(last)], [[[a]], [null]]);
    const dropped = [{ index: 0, reason: "unknown-source" }] as const;
    const result = adaptPlotDevelopments({
      ...data,
      parse: { ...data.parse, dropped },
    });
    expect(result.parseDropped).toEqual(dropped);
    expect(result.dropped).toEqual([
      { acceptedIndex: 1, reason: "unresolved-citation" },
    ]);
    expect(result.candidates.length + result.dropped.length).toBe(
      data.parse.candidates.length,
    );
    expect(
      result.candidates.length +
        result.dropped.length +
        result.parseDropped.length,
    ).toBe(3);
  });

  it("解析後の候補をすべて落とした場合も all-dropped を返す", () => {
    const result = adaptPlotDevelopments(input([candidate(first)], [[null]]));
    expect(result.outcome).toBe("all-dropped");
    expect(result.candidates).toEqual([]);
  });

  it("根拠が空・過剰・不足・展開なし・候補なしのいずれでも未解決とする", () => {
    const pair = {
      ...first,
      citations: [...first.citations, ...mention.citations],
    };
    const result = adaptPlotDevelopments(
      input(
        [first, first, pair, first, first].map((d) => candidate(d)),
        [[[]], [[a, c]], [[a]], []],
      ),
    );
    expect(result.dropped).toEqual(
      [0, 1, 2, 3, 4].map((acceptedIndex) => ({
        acceptedIndex,
        reason: "unresolved-citation",
      })),
    );
  });

  it("場面の文書参照がなければ文書不一致とする", () => {
    const result = adaptPlotDevelopments(
      input([candidate({ ...first, sceneId: "s3" })], [[[a]]]),
    );
    expect(result.dropped).toEqual([
      { acceptedIndex: 0, reason: "document-mismatch" },
    ]);
  });

  it("間の言及を除いても各展開の根拠とその順を保つ", () => {
    const pair = {
      ...first,
      citations: [...first.citations, ...mention.citations],
    };
    const result = adaptPlotDevelopments(
      input([candidate(pair, mention, last)], [[[a, c], [c], [b]]]),
    );
    expect(result.candidates[0].developments.map((d) => d.anchors)).toEqual([
      [a, c],
      [b],
    ]);
  });
});
