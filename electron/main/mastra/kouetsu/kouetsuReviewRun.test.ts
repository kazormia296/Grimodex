import { describe, expect, it } from "vitest";

import { runKouetsuReview } from "./kouetsuReviewRun.js";
import { parseKouetsuReply } from "./kouetsuSceneResult.js";

describe("parseKouetsuReply: review", () => {
  it("冒頭の思考を除き、最初のフェンスから所見を入力順で組み立てる", () => {
    const findings = [{ title: "構成" }, { found_text: "A", note: null }];
    const raw = `<think>\`\`\`{}\`\`\`</think>結果:\n\`\`\`json\n${JSON.stringify({ findings, extra: true })}\n\`\`\`\n{}`;
    expect(parseKouetsuReply("review", raw)).toEqual({ findings });
  });

  it("外側の波括弧が省略された複数の所見を復元する", () => {
    expect(
      parseKouetsuReply("review", '"findings":[{"title":"A"},{"title":"B"}]'),
    ).toEqual({
      findings: [{ title: "A" }, { title: "B" }],
    });
  });

  it.each(["", "  \n", "<think>{}</think>", "不正な応答"])(
    "空応答や解析不能な応答を指摘なしと扱わない: %j",
    (raw) => {
      expect(() => parseKouetsuReply("review", raw)).toThrow(
        "LLM 出力のパース失敗",
      );
    },
  );

  it.each([[], { issues: [] }, { findings: null }, { findings: {} }])(
    "ルートまたは配列キーの誤りを拒む: %j",
    (value) => {
      expect(() => parseKouetsuReply("review", JSON.stringify(value))).toThrow(
        "LLM 出力の構造が不正",
      );
    },
  );

  it.each([
    [null, { title: "" }],
    [[], { title: "" }],
    [{}, { title: "" }],
    [{ title: "A", confidence: 1 }, { title: "A" }],
    [{ found_text: 2 }, { title: "" }],
  ])("形の違う行も整えて入力順に残す: %j", (row, expected) => {
    const raw = JSON.stringify({ findings: [{ title: "A" }, row] });
    expect(parseKouetsuReply("review", raw)).toEqual({
      findings: [{ title: "A" }, expected],
    });
  });
});

describe("runKouetsuReview", () => {
  it("全件成功なら場面数ではなく保存された所見の合計を返す", () => {
    expect(
      runKouetsuReview({
        mode: "multi",
        scenes: ["a", "b"].map((id) => ({ id, text: id })),
        outcomes: new Map([
          ["b", { savedCount: 3 }],
          ["a", { savedCount: 2 }],
        ]),
      }),
    ).toEqual({ kind: "done", dbStatus: "completed", savedCount: 5 });
  });

  it("完了順でなく入力順で最初の失敗を選び、空場面を除く", () => {
    const scenes = ["z", "blank", "b", "a", "c", "d"].map((id) => ({
      id,
      text: id === "blank" ? "　\n" : id,
    }));
    const result = runKouetsuReview({
      mode: "multi",
      scenes,
      outcomes: new Map([
        ["a", { error: "AI 呼び出し失敗: A" }],
        ["b", { savedCount: 0 }],
        ["c", { savedCount: 3 }],
        ["d", { error: "LLM 出力のパース失敗" }],
        ["z", { error: new Error("保存失敗") }],
      ]),
    });
    expect(result).toEqual({
      kind: "done",
      dbStatus: "failed",
      savedCount: 3,
      summary:
        "3/5 シーンの解析に失敗しました（他 2 シーンは完了）。最初のエラー: 保存失敗",
    });
  });

  it("単発の失敗には複数場面用の要約を付けない", () => {
    expect(
      runKouetsuReview({ mode: "single", outcome: { error: "解析失敗" } }),
    ).toEqual({
      kind: "failed",
      dbStatus: "failed",
      savedCount: 0,
      summary: "解析失敗",
    });
  });
});
