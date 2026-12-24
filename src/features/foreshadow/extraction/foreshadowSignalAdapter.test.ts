// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ResolvedEvidenceAnchor } from "@/features/narrative-extraction/evidence/types";
import { parseForeshadowReviewResponse } from "./foreshadowReviewInput";
import {
  adaptForeshadowSignals,
  type ForeshadowSignalAdapterInput,
} from "./foreshadowSignalAdapter";

function anchor(id: string, documentRef: string): ResolvedEvidenceAnchor {
  return {
    id,
    documentRef,
    sourceRef: `source-${id}`,
    quote: id,
    canonicalRange: { start: 0, end: 1 },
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
const setup = {
  explanation: "仕込み",
  citations: [{ sourceRef: b.sourceRef, quote: b.quote }],
  signalKind: "object-plant",
  materiality: "major",
};
const other = {
  explanation: "別の仕込み",
  citations: [a, c].map(({ sourceRef, quote }) => ({ sourceRef, quote })),
};
const payoff = {
  explanation: "回収",
  citations: [{ sourceRef: a.sourceRef, quote: a.quote }],
  signalKind: "object-return",
  materiality: "moderate",
};
const candidate = {
  title: "候補",
  intent: "意図",
  rationale: "理由",
  centralConcern: "関心",
  existingForeshadowId: "f1",
  entryIds: ["e1"],
  setups: [setup, other],
  payoffs: [payoff],
  links: [{ setupIndex: 1, payoffIndex: 0 }],
};
const resolved = { setups: [[b], [a, c]], payoffs: [[a]] };

function input(
  candidates: unknown[],
  anchors: ForeshadowSignalAdapterInput["resolved"],
): ForeshadowSignalAdapterInput {
  const parse = parseForeshadowReviewResponse(
    JSON.stringify({ version: "foreshadow-review-response@1", candidates }),
    {
      sources: new Map([
        [a.sourceRef, "s1"],
        [b.sourceRef, "s2"],
        [c.sourceRef, "s1"],
      ]),
      existingForeshadowIds: new Set(["f1"]),
      entryIds: new Set(["e1"]),
    },
  );
  if (!parse.ok) throw new Error(parse.reason);
  let signal = 0;
  let inference = 0;
  return {
    parse,
    resolved: anchors,
    sceneDocumentRefs: new Map([
      ["s1", "doc1"],
      ["s2", "doc2"],
    ]),
    readingOrder: new Map([
      ["doc1", 0],
      ["doc2", 8],
    ]),
    createSignalId: () => `signal-${++signal}`,
    createInferenceId: () => `inference-${++inference}`,
  };
}

function adapt(data: ForeshadowSignalAdapterInput) {
  const result = adaptForeshadowSignals(data);
  expect(JSON.stringify(result)).not.toContain("ev:stub");
  return result;
}

describe("adaptForeshadowSignals", () => {
  it("場面順に並べ替えず、対応番号・根拠・種類・重要度を信号ごとに保つ", () => {
    const data = input([candidate], [resolved]);
    const result = adapt(data);
    expect(result.outcome).toBe("accepted");
    expect(result.candidates).toHaveLength(1);
    const accepted = result.candidates[0];
    expect(accepted.acceptedIndex).toBe(0);
    expect(accepted.candidate).toBe(data.parse.candidates[0]);
    expect(accepted.setupSignals).toStrictEqual([
      {
        kind: "foreshadow.setup-signal",
        inferenceId: "inference-1",
        sourceIds: [],
        payload: {
          signalId: "signal-1",
          documentRef: "doc2",
          readingOrderIndex: 8,
          proposition: "仕込み",
          signalKind: "object-plant",
          materiality: "major",
          relatedEntityIds: [],
          evidenceAnchorIds: ["b"],
        },
      },
      {
        kind: "foreshadow.setup-signal",
        inferenceId: "inference-2",
        sourceIds: [],
        payload: {
          signalId: "signal-2",
          documentRef: "doc1",
          readingOrderIndex: 0,
          proposition: "別の仕込み",
          signalKind: "unknown",
          materiality: "unknown",
          relatedEntityIds: [],
          evidenceAnchorIds: ["a", "c"],
        },
      },
    ]);
    expect(accepted.payoffSignals).toStrictEqual([
      {
        kind: "foreshadow.payoff-signal",
        inferenceId: "inference-3",
        sourceIds: [],
        payload: {
          signalId: "signal-3",
          documentRef: "doc1",
          readingOrderIndex: 0,
          proposition: "回収",
          signalKind: "object-return",
          materiality: "moderate",
          relatedEntityIds: [],
          evidenceAnchorIds: ["a"],
        },
      },
    ]);
  });

  it("仕込みだけ・回収だけでも残し、範囲外の分類だけを不明にする", () => {
    const result = adapt(
      input(
        [
          { ...candidate, payoffs: [], links: [] },
          {
            ...candidate,
            setups: [],
            payoffs: [
              { ...payoff, signalKind: "object-plant" },
              { ...payoff, explanation: "別の回収", materiality: "invalid" },
            ],
            links: [],
          },
        ],
        [
          { setups: resolved.setups, payoffs: [] },
          { setups: [], payoffs: [[a], [a]] },
        ],
      ),
    );
    expect(result.outcome).toBe("accepted");
    expect(result.candidates).toHaveLength(2);
    const [first, second] = result.candidates;
    expect(first.setupSignals).toHaveLength(2);
    expect(first.payoffSignals).toEqual([]);
    expect(second.setupSignals).toEqual([]);
    expect(second.payoffSignals).toMatchObject([
      {
        payload: {
          proposition: "回収",
          signalKind: "unknown",
          materiality: "moderate",
        },
      },
      {
        payload: {
          proposition: "別の回収",
          signalKind: "object-return",
          materiality: "unknown",
        },
      },
    ]);
  });

  it("未解決の候補ごとに落とし、返事の位置と採用後の位置を区別する", () => {
    const invalid = {
      ...candidate,
      setups: [{ ...setup, citations: [{ sourceRef: "ev:stub", quote: "x" }] }],
    };
    const data = input(
      [invalid, candidate, candidate, candidate, candidate],
      [
        { ...resolved, setups: [[b], null] },
        { ...resolved, payoffs: [null] },
        resolved,
        { ...resolved, setups: [[b], []] },
      ],
    );
    const result = adapt(data);
    expect(result.outcome).toBe("accepted");
    expect(result.parseDropped).toEqual([
      { index: 0, reason: "placeholder-evidence" },
    ]);
    expect(result.dropped).toEqual(
      [0, 1, 3].map((acceptedIndex) => ({
        acceptedIndex,
        reason: "unresolved-citation",
      })),
    );
    expect(result.candidates).toMatchObject([{ acceptedIndex: 2 }]);
    expect(result.candidates[0].candidate).toBe(data.parse.candidates[2]);
  });

  it("候補・信号・引用の欠けや仮の根拠を通さない", () => {
    const result = adapt(
      input(
        [candidate, candidate, candidate, candidate],
        [
          { ...resolved, payoffs: [] },
          { ...resolved, setups: [[b], [a]] },
          { ...resolved, setups: [[b], [a, { ...c, id: "ev:stub" }]] },
        ],
      ),
    );
    expect(result.outcome).toBe("all-dropped");
    expect(result.candidates).toEqual([]);
    expect(result.dropped).toEqual(
      [0, 1, 2, 3].map((acceptedIndex) => ({
        acceptedIndex,
        reason: "unresolved-citation",
      })),
    );
  });

  it("文書違いの後に未解決の信号があれば候補単位で未解決とする", () => {
    const result = adapt(
      input(
        [candidate, candidate],
        [
          { ...resolved, setups: [[a], null] },
          { setups: [[a], [a, c]], payoffs: [null] },
        ],
      ),
    );
    expect(result.dropped).toEqual([
      { acceptedIndex: 0, reason: "unresolved-citation" },
      { acceptedIndex: 1, reason: "unresolved-citation" },
    ]);
  });

  it("二つ目の根拠の文書違い・場面の対応なし・並びなしは文書不一致にする", () => {
    const data = input([candidate], [resolved]);
    for (const invalid of [
      { resolved: [{ ...resolved, setups: [[b], [a, b]] }] },
      { sceneDocumentRefs: new Map([["s1", "doc1"]]) },
      { readingOrder: new Map([["doc2", 8]]) },
    ]) {
      expect(adapt({ ...data, ...invalid })).toStrictEqual({
        outcome: "all-dropped",
        candidates: [],
        parseDropped: [],
        dropped: [{ acceptedIndex: 0, reason: "document-mismatch" }],
      });
    }
  });

  it("返事が空の場合と解析で全件落ちた場合を分ける", () => {
    expect(adapt(input([], []))).toStrictEqual({
      outcome: "no-candidates",
      candidates: [],
      parseDropped: [],
      dropped: [],
    });
    expect(adapt(input([null], []))).toStrictEqual({
      outcome: "all-dropped",
      candidates: [],
      parseDropped: [{ index: 0, reason: "invalid-candidate" }],
      dropped: [],
    });
  });
});
