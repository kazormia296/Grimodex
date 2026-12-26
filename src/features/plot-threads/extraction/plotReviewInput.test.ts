// @vitest-environment node
import { describe, expect, it } from "vitest";
import { parsePlotReviewResponse } from "./plotReviewInput";

const known = {
  sources: new Map([
    ["S0001", "scene-b"],
    ["S0002", "scene-a"],
    ["S0003", "scene-b"],
  ]),
  entryIds: new Set(["entry-1"]),
};
const version = "plot-review-response@2";
const citation = { sourceRef: "S0001", quote: " 引用 " };
const development = {
  advancement: "establishes",
  materiality: "major",
  centrality: "primary",
  explanation: "説明",
  citations: [citation],
};
const candidate = {
  name: "候補B",
  description: "概要",
  centralConcern: "主題",
  developments: [development],
};
const accepted = {
  ...candidate,
  reviewNote: "",
  relatedEntryIds: [],
  developments: [{ ...development, sceneId: "scene-b" }],
};

function withCitations(...citations: unknown[]) {
  return { ...candidate, developments: [{ ...development, citations }] };
}

function parse(...candidates: unknown[]) {
  return parsePlotReviewResponse(JSON.stringify({ version, candidates }), {
    ...known,
    existingThreadNames: ["既存1", "既存2"],
  });
}

describe("parsePlotReviewResponse", () => {
  it("候補と展開の順を保ち、引用の出典から場面を決める", () => {
    const second = {
      ...candidate,
      name: "候補A",
      relatedEntryIds: ["entry-1"],
      developments: [
        { ...development, citations: [{ ...citation, sourceRef: "S0002" }] },
        {
          ...development,
          advancement: "reopens",
          materiality: "minor",
          centrality: "secondary",
          citations: [
            citation,
            { sourceRef: "S0003", quote: "別", prefix: "前", suffix: "後" },
          ],
        },
      ],
    };
    expect(parse(candidate, second)).toStrictEqual({
      ok: true,
      outcome: "accepted",
      candidates: [
        accepted,
        {
          ...second,
          reviewNote: "",
          developments: [
            { ...second.developments[0], sceneId: "scene-a" },
            { ...second.developments[1], sceneId: "scene-b" },
          ],
        },
      ],
      dropped: [],
    });
  });

  it("番号を既存名へ解決し、注記は独立して300字に切る", () => {
    expect(
      parse({
        ...candidate,
        existingThreadNo: 1,
        reviewNote: "注記".repeat(151),
      }),
    ).toMatchObject({
      candidates: [
        {
          existingThreadName: "既存1",
          reviewNote: "注記".repeat(150),
          description: "概要",
          centralConcern: "主題",
        },
      ],
    });
  });

  it("reviewNote を code point 単位で 300 文字に切り、絵文字を分割しない", () => {
    const note = `${"a".repeat(299)}😀b`;
    const parsed = parse({ ...candidate, reviewNote: note });
    const reviewNote = parsed.ok ? parsed.candidates[0]?.reviewNote : undefined;
    expect(Array.from(reviewNote ?? "")).toHaveLength(300);
    expect(reviewNote).toBe(`${"a".repeat(299)}😀`);
    expect(
      Array.from(reviewNote ?? "").some((character) => {
        const codePoint = character.charCodeAt(0);
        return (
          character.length === 1 && codePoint >= 0xd800 && codePoint <= 0xdfff
        );
      }),
    ).toBe(false);
  });

  it.each([0, 3, 1.5, "1", null])(
    "番号欄が無効なら無視して候補を残す (%j)",
    (existingThreadNo) => {
      expect(parse({ ...candidate, existingThreadNo })).toMatchObject({
        outcome: "accepted",
        candidates: [{ name: "候補B", reviewNote: "" }],
        dropped: [],
      });
    },
  );

  it("reviewNote を保存する説明や関心へ混ぜない", () => {
    expect(parse({ ...candidate, reviewNote: "推測の理由" })).toMatchObject({
      candidates: [
        {
          reviewNote: "推測の理由",
          description: "概要",
          centralConcern: "主題",
        },
      ],
    });
  });

  it("旧版の返事も追加欄なしで受け付ける", () => {
    expect(
      parsePlotReviewResponse(
        JSON.stringify({
          version: "plot-review-response@1",
          candidates: [candidate],
        }),
        { ...known, existingThreadNames: ["既存1"] },
      ),
    ).toMatchObject({ ok: true, candidates: [{ reviewNote: "" }] });
  });

  it("前置きがある場合も JSON オブジェクトを取り出す", () => {
    const json = JSON.stringify({ version, candidates: [candidate] });
    expect(parsePlotReviewResponse(`結果: ${json}`, known)).toStrictEqual(
      parse(candidate),
    );
  });

  it("空の配列は候補なしとして扱う", () => {
    expect(parse()).toStrictEqual({
      ok: true,
      outcome: "no-candidates",
      candidates: [],
      dropped: [],
    });
  });

  it("未知の出典が後続の展開にあってもその候補だけを元の位置で落とす", () => {
    const bad = withCitations({ ...citation, sourceRef: "scene-b" });
    expect(
      parse(
        candidate,
        { ...bad, developments: [development, ...bad.developments] },
        candidate,
      ),
    ).toStrictEqual({
      ok: true,
      outcome: "accepted",
      candidates: [accepted, accepted],
      dropped: [{ index: 1, reason: "unknown-source" }],
    });
  });

  it("未知の項目があれば最初の理由だけを記録する", () => {
    expect(
      parse({ ...withCitations(), relatedEntryIds: ["entry-1", "other"] }),
    ).toMatchObject({
      dropped: [{ index: 0, reason: "unknown-entry" }],
    });
  });

  it("引用なしと引用文字列の不正を区別する", () => {
    expect(
      parse(
        withCitations(),
        withCitations({ ...citation, quote: "" }),
        withCitations(citation, { ...citation, quote: 1 }),
      ),
    ).toMatchObject({
      dropped: [
        { index: 0, reason: "no-evidence" },
        { index: 1, reason: "invalid-quote" },
        { index: 2, reason: "invalid-quote" },
      ],
    });
  });

  it.each(["advancement", "materiality", "centrality"])(
    "集合外の %s は認めない",
    (key) => {
      const invalid = { ...development, [key]: "other" };
      expect(parse({ ...candidate, developments: [invalid] })).toMatchObject({
        dropped: [{ index: 0, reason: "invalid-kind" }],
      });
    },
  );

  it("形が不正な候補は落とし、正常な候補を残す", () => {
    const invalid = [
      null,
      "文字列",
      { name: "欠落" },
      { ...candidate, developments: [] },
      { ...candidate, relatedEntryIds: null },
      { ...candidate, relatedEntryIds: [1] },
      { ...candidate, developments: [null] },
      { ...candidate, developments: [{ ...development, explanation: null }] },
      { ...candidate, developments: [{ ...development, citations: {} }] },
      withCitations(null),
      withCitations({ ...citation, prefix: 1 }),
      withCitations({ ...citation, suffix: null }),
    ];
    expect(parse(...invalid, candidate)).toStrictEqual({
      ok: true,
      outcome: "accepted",
      candidates: [accepted],
      dropped: invalid.map((_, index) => ({
        index,
        reason: "invalid-candidate",
      })),
    });
  });

  it("一つの展開では複数の場面を引用できない", () => {
    expect(
      parse(withCitations(citation, { ...citation, sourceRef: "S0002" })),
    ).toMatchObject({
      dropped: [{ index: 0, reason: "mixed-scene" }],
    });
  });

  it("全件落ちた場合は候補なしと区別する", () => {
    expect(parse(null, withCitations())).toStrictEqual({
      ok: true,
      outcome: "all-dropped",
      candidates: [],
      dropped: [
        { index: 0, reason: "invalid-candidate" },
        { index: 1, reason: "no-evidence" },
      ],
    });
  });

  it.each([
    "not JSON",
    "{bad}",
    "null",
    JSON.stringify([{ version, candidates: [] }]),
  ])("JSON オブジェクトでない返事を拒否する: %s", (text) => {
    expect(parsePlotReviewResponse(text, known)).toEqual({
      ok: false,
      reason: "invalid-json",
    });
  });

  it.each([
    { version, candidates: {} },
    { version: "plot-review-response@3", candidates: [] },
  ])("候補配列か版が不正なら返事全体を拒否する: %j", (response) => {
    expect(parsePlotReviewResponse(JSON.stringify(response), known)).toEqual({
      ok: false,
      reason: "invalid-shape",
    });
  });

  it("見本の空の JSON の後ろに本回答や途切れた JSON があれば、候補なしにせず失敗にする", () => {
    const sample = JSON.stringify({ version, candidates: [] });
    for (const text of [
      `見本: ${sample}\n本回答: ${JSON.stringify({ version, candidates: [candidate] })}`,
      `見本: ${sample}\n本回答: {"version"`,
    ]) {
      expect(parsePlotReviewResponse(text, known)).toEqual({
        ok: false,
        reason: "invalid-json",
      });
    }
  });

  it("位置、メモ、モデルが指定した場面や役割は出力に含めない", () => {
    const extra = {
      memo: "メモ",
      canonicalRange: null,
      start: 1,
      end: 2,
      offset: 3,
    };
    const row = {
      ...development,
      ...extra,
      sceneId: "scene-a",
      role: "turn",
      citations: [{ ...citation, ...extra }],
    };
    expect(
      parse({ ...candidate, ...extra, developments: [row] }),
    ).toStrictEqual({
      ok: true,
      outcome: "accepted",
      candidates: [accepted],
      dropped: [],
    });
  });
});
