// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  matchForeshadowReviewHypotheses,
  matchForeshadowReviewHypothesesWithDiagnostics,
  type ExistingForeshadowCatalogRecord,
  type ExistingForeshadowRef,
} from "./existingForeshadowMatcher";
import { buildForeshadowReviewHypotheses } from "./foreshadowHypothesisAdapter";

function reviewItems(...indices: number[]) {
  function signal(documentRef: string, readingOrderIndex: number) {
    return {
      inferenceId: `i-${documentRef}`,
      sourceIds: [],
      payload: {
        signalId: documentRef,
        documentRef,
        readingOrderIndex,
        proposition: documentRef,
        signalKind: "unknown",
        materiality: "unknown",
        relatedEntityIds: [],
        evidenceAnchorIds: [`anchor-${documentRef}`],
      },
    } as const;
  }
  function scene(sceneId: string) {
    return {
      sceneId,
      explanation: sceneId,
      citations: [{ sourceRef: sceneId, quote: sceneId }],
    };
  }
  let id = 0;
  return buildForeshadowReviewHypotheses({
    paired: {
      outcome: "accepted",
      dropped: [],
      removedSameScenePairCountTotal: 0,
      candidates: indices.map((acceptedIndex) => ({
        acceptedIndex,
        candidate: {
          title: " Café ",
          intent: "意図",
          centralConcern: "関心",
          rationale: "理由",
          existingForeshadowId: "suggestion",
          entryIds: [],
          removedEntryIdCount: 0,
          setups: [scene("setup")],
          payoffs: [scene("early"), scene("late")],
          links: [],
        },
        setupSignals: [
          { kind: "foreshadow.setup-signal", ...signal("setup", 0) },
        ],
        payoffSignals: ["early", "late"].map((ref, i) => ({
          kind: "foreshadow.payoff-signal",
          ...signal(ref, i + 1),
        })),
        pairs: [],
        removedSameScenePairCount: 0,
      })),
    },
    createThreadId: () => `foreshadow-thread:${++id}`,
    createInferenceId: () => `edge-${++id}`,
    coverage: "partial",
  }).items;
}

const first: ExistingForeshadowCatalogRecord = {
  ref: "FS1",
  title: "CAFE\u0301",
  coreBridgeKind: "object-return",
  setupDocumentRefs: ["setup"],
  payoffDocumentRef: "late",
  payoffConfirmed: false,
};
const second = { ...first, ref: "FS2" } as const;
const renamed = { ...first, title: "旧題", applicationProvenanceKeys: ["key"] };
const provenanceKeys = new Map([[7, ["key"]]]);
const suggestion = new Map<string, ExistingForeshadowRef>([
  ["suggestion", "FS2"],
]);

type Input = Parameters<typeof matchForeshadowReviewHypotheses>[0];
function resolution(catalog: Input["catalog"], options: Partial<Input> = {}) {
  return matchForeshadowReviewHypotheses({
    items: reviewItems(7),
    catalog,
    refByForeshadowId: new Map(),
    ...options,
  })[0].hypothesis.existingResolution;
}

describe("matchForeshadowReviewHypotheses", () => {
  it("改題後も acceptedIndex に対応する来歴から候補を返す", () => {
    expect(resolution([renamed], { provenanceKeys })).toEqual({
      status: "resolved",
      ref: "FS1",
      method: "application-provenance",
    });
  });

  it("題の正規化と仕込みの一致だけで候補にするが、確定も入力の更新もしない", () => {
    const input = {
      items: reviewItems(7),
      catalog: [first],
      refByForeshadowId: new Map(),
    };
    const before = structuredClone(input);
    const result = matchForeshadowReviewHypotheses(input);
    expect(input).toStrictEqual(before);
    expect(result).toStrictEqual([
      {
        ...before.items[0],
        hypothesis: {
          ...before.items[0].hypothesis,
          existingResolution: {
            status: "resolved",
            ref: "FS1",
            method: "core-and-marker-overlap",
          },
        },
      },
    ]);
    expect(result[0].source).toBe(input.items[0].source);
  });

  it.each([
    ["来歴二件", renamed, { ...renamed, ref: "FS2" }],
    ["題と仕込み二件", first, second],
    ["来歴と題・仕込み", renamed, second],
    [
      "確定回収二件",
      { ...first, payoffConfirmed: true },
      { ...second, payoffConfirmed: true },
    ],
  ] as const)("%s は先頭を確定せず両方残す", (_, a, b) => {
    expect(resolution([a, b], { provenanceKeys })).toMatchObject({
      status: "ambiguous",
      candidates: [{ ref: "FS1" }, { ref: "FS2" }],
    });
  });

  it("題だけなら候補、重なりも来歴もなければ該当なし", () => {
    expect(
      resolution([{ ...first, setupDocumentRefs: ["late"] }]),
    ).toMatchObject({
      status: "ambiguous",
      candidates: [{ ref: "FS1", reasons: ["name-only"] }],
    });
    expect(resolution([renamed])).toEqual({ status: "none" });
  });

  it("同じ行の二種類の一致は一件とし、二番目の回収でも確定済みなら満たす", () => {
    const record = {
      ...first,
      applicationProvenanceKeys: ["key"],
      payoffConfirmed: true,
    };
    expect(resolution([record], { provenanceKeys })).toEqual({
      status: "already-satisfied",
      ref: "FS1",
      reason: "setup-and-payoff-present",
    });
    expect(
      resolution([{ ...record, payoffDocumentRef: "elsewhere" }]),
    ).toMatchObject({ status: "resolved" });
  });

  it("返事の id だけでは結ばず、別の有力候補と食い違っても両方残す", () => {
    const hint = { refByForeshadowId: suggestion };
    const other = { ...second, title: "別題" };
    const ai = { ref: "FS2", reasons: ["ai-suggested"] };
    expect(resolution([other], hint)).toMatchObject({
      status: "ambiguous",
      candidates: [ai],
    });
    expect(resolution([first, other], hint)).toMatchObject({
      status: "ambiguous",
      candidates: [{ ref: "FS1" }, ai],
    });
    expect(resolution([second], hint)).toEqual({
      status: "resolved",
      ref: "FS2",
      method: "core-and-marker-overlap",
    });
  });

  it("作者が既存・別物を選んだ場合だけ反映し、順序と照合以外の欄を保つ", () => {
    const items = reviewItems(8, 2, 9, 4);
    const result = matchForeshadowReviewHypotheses({
      items,
      catalog: [first, second],
      refByForeshadowId: suggestion,
      choices: new Map<
        number,
        { kind: "existing"; ref: ExistingForeshadowRef } | { kind: "new" }
      >([
        [2, { kind: "existing", ref: "FS1" }],
        [9, { kind: "new" }],
      ]),
      createNewHypothesisIds: new Set([items[3].hypothesis.threadId]),
    });
    expect(
      result.map((item) => item.hypothesis.existingResolution),
    ).toMatchObject([
      { status: "ambiguous" },
      { status: "resolved", ref: "FS1", method: "user-confirmed" },
      { status: "none" },
      { status: "none" },
    ]);
    expect(result.map((item) => item.authorChoice)).toEqual([
      undefined,
      undefined,
      "create-new-chosen",
      "create-new-chosen",
    ]);
    result.forEach(({ source, hypothesis, meetsExistingMinimum }, i) => {
      expect(source).toBe(items[i].source);
      expect(meetsExistingMinimum).toBe(items[i].meetsExistingMinimum);
      expect(hypothesis).toStrictEqual({
        ...items[i].hypothesis,
        existingResolution: hypothesis.existingResolution,
      });
    });
  });

  it("消えた参照や食い違う指定で結ばず、対応先のない指定も理由を残す", () => {
    const items = reviewItems(7, 3);
    const result = matchForeshadowReviewHypothesesWithDiagnostics({
      items,
      catalog: [first],
      refByForeshadowId: new Map(),
      choices: new Map([
        [7, { kind: "existing", ref: "FS9" }],
        [3, { kind: "existing", ref: "FS1" }],
        [10, { kind: "existing", ref: "FS1" }],
      ]),
      createNewHypothesisIds: new Set([
        items[1].hypothesis.threadId,
        "foreshadow-thread:missing",
      ]),
    });
    expect(
      result.items.map((item) => item.hypothesis.existingResolution),
    ).toMatchObject([
      { status: "ambiguous", candidates: [{ ref: "FS1" }] },
      { status: "ambiguous" },
    ]);
    expect(result.unappliedChoices).toEqual([
      { acceptedIndex: 7, reason: "missing-existing-ref" },
      { acceptedIndex: 3, reason: "conflicting-choices" },
      { acceptedIndex: 10, reason: "unknown-accepted-index" },
      {
        hypothesisId: "foreshadow-thread:missing",
        reason: "unknown-hypothesis",
      },
    ]);
  });

  it("回収が確定した強い一致と返事の id が別の行なら、already-satisfied にせず両方を候補にする", () => {
    const confirmed = { ...first, payoffConfirmed: true };
    expect(
      resolution([confirmed, { ...second, title: "別題" }], {
        refByForeshadowId: suggestion,
      }),
    ).toEqual({
      status: "ambiguous",
      candidates: [
        { ref: "FS1", score: 1, reasons: ["core-and-marker-overlap"] },
        { ref: "FS2", score: 0, reasons: ["ai-suggested"] },
      ],
    });
  });

  it("返事の id が確定済みの行と同じなら、already-satisfied のまま", () => {
    expect(
      resolution([{ ...first, payoffConfirmed: true }], {
        refByForeshadowId: new Map<string, ExistingForeshadowRef>([
          ["suggestion", "FS1"],
        ]),
      }),
    ).toEqual({
      status: "already-satisfied",
      ref: "FS1",
      reason: "setup-and-payoff-present",
    });
  });

  it("catalog に無い返事の id は候補にせず、他に候補がなければ該当なし", () => {
    expect(
      resolution([{ ...second, title: "別題" }], {
        refByForeshadowId: new Map<string, ExistingForeshadowRef>([
          ["suggestion", "FS99"],
        ]),
      }),
    ).toEqual({ status: "none" });
  });

  it("catalog に無い返事の id は、他の候補があればその候補だけを残す", () => {
    expect(
      resolution([{ ...first, setupDocumentRefs: ["late"] }], {
        refByForeshadowId: new Map<string, ExistingForeshadowRef>([
          ["suggestion", "FS99"],
        ]),
      }),
    ).toEqual({
      status: "ambiguous",
      candidates: [{ ref: "FS1", score: 0.4, reasons: ["name-only"] }],
    });
  });

  it("catalog に無い返事の id は、強い一致が一件なら判定を変えない", () => {
    expect(
      resolution([first], {
        refByForeshadowId: new Map<string, ExistingForeshadowRef>([
          ["suggestion", "FS99"],
        ]),
      }),
    ).toEqual({
      status: "resolved",
      ref: "FS1",
      method: "core-and-marker-overlap",
    });
  });

  it.each(["other", "object-return"] as const)(
    "種類 %s を一致の根拠にせず、仕込みが重ならない題だけの一致は名前の候補のまま",
    (coreBridgeKind) => {
      expect(
        resolution([{ ...first, coreBridgeKind, setupDocumentRefs: ["late"] }]),
      ).toEqual({
        status: "ambiguous",
        candidates: [{ ref: "FS1", score: 0.4, reasons: ["name-only"] }],
      });
    },
  );

  it("作者の既存と新規の指定が競合したら authorChoice を付けず、既存の指定で結ばない", () => {
    const items = reviewItems(7);
    const result = matchForeshadowReviewHypothesesWithDiagnostics({
      items,
      catalog: [first],
      refByForeshadowId: new Map(),
      choices: new Map([[7, { kind: "existing", ref: "FS1" }]]),
      createNewHypothesisIds: new Set([items[0].hypothesis.threadId]),
    });
    expect(result.items[0].authorChoice).toBeUndefined();
    expect(result.items[0].hypothesis.existingResolution).toMatchObject({
      status: "ambiguous",
      candidates: [{ ref: "FS1" }],
    });
    expect(result.unappliedChoices).toEqual([
      { acceptedIndex: 7, reason: "conflicting-choices" },
    ]);
  });

  it("返事の id が既に候補の行と同じなら、既存の理由に ai-suggested を併記する", () => {
    expect(
      resolution([{ ...first, setupDocumentRefs: ["late"] }], {
        refByForeshadowId: new Map<string, ExistingForeshadowRef>([
          ["suggestion", "FS1"],
        ]),
      }),
    ).toEqual({
      status: "ambiguous",
      candidates: [
        { ref: "FS1", score: 0.4, reasons: ["name-only", "ai-suggested"] },
      ],
    });
    expect(
      resolution([first, second], { refByForeshadowId: suggestion }),
    ).toEqual({
      status: "ambiguous",
      candidates: [
        { ref: "FS1", score: 1, reasons: ["core-and-marker-overlap"] },
        {
          ref: "FS2",
          score: 1,
          reasons: ["core-and-marker-overlap", "ai-suggested"],
        },
      ],
    });
  });
});
