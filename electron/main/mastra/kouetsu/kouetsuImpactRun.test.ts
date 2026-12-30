import { describe, expect, it } from "vitest";

import { parseKouetsuImpact, runKouetsuImpact } from "./kouetsuImpactRun.js";

describe("parseKouetsuImpact", () => {
  it("判定だけを組み立て、変更の材料は応答から採らない", () => {
    const judgments = [
      { found_text: "A", contradiction_score: 0.8, reason: "理由" },
      { found_text: "B", contradiction_score: null },
    ];
    expect(parseKouetsuImpact(JSON.stringify({ judgments, diff: {} }))).toEqual(
      { judgments },
    );
  });

  it.each([
    { title: "A" },
    { found_text: "A", contradiction_score: "1" },
    { found_text: "B", found_context: {} },
  ])("本文アンカーとスコアを検査する: %j", (row) => {
    expect(() =>
      parseKouetsuImpact(JSON.stringify({ judgments: [row] })),
    ).toThrow("invalid_result");
  });
});

describe("runKouetsuImpact", () => {
  const scenes = ["a", "b"].map((id) => ({ id, text: id }));

  it("設定確認で拒否された場面を失敗として数える", () => {
    const error = "項目の設定を確認できないため、この場面は確認していません";
    expect(
      runKouetsuImpact({
        mode: "multi",
        scenes,
        outcomes: new Map([
          ["b", { savedCount: 2 }],
          ["a", { error }],
        ]),
      }),
    ).toEqual({
      kind: "done",
      dbStatus: "failed",
      savedCount: 2,
      summary: `1/2 シーンの解析に失敗しました（他 1 シーンは完了）。最初のエラー: ${error}`,
    });
  });

  it("中止後も送信済み場面の保存件数を残す", () => {
    expect(
      runKouetsuImpact({
        mode: "multi",
        scenes,
        outcomes: new Map([
          ["b", { cancelled: true }],
          ["a", { savedCount: 3 }],
        ]),
      }),
    ).toEqual({ kind: "cancelled", dbStatus: "cancelled", savedCount: 3 });
  });

  it("未回収の場面を成功にしない", () => {
    expect(() =>
      runKouetsuImpact({ mode: "multi", scenes, outcomes: new Map() }),
    ).toThrow("invalid_result");
  });
});
