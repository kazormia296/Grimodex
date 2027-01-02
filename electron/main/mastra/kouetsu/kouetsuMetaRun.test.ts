import { describe, expect, it } from "vitest";

import { runKouetsuMeta } from "./kouetsuMetaRun.js";
import { parseKouetsuReply } from "./kouetsuSceneResult.js";

describe("parseKouetsuReply: meta_structure", () => {
  it("レンズと指標を保持し、保存する種類の選別は Rust に残す", () => {
    const lenses = [
      { lens_type: "plot_structure", finding: "構成", metrics: { count: 2 } },
      { lens_type: "pacing", severity: "warning", metrics: null },
      { lens_type: "other" },
    ];
    expect(
      parseKouetsuReply(
        "meta_structure",
        `結果: ${JSON.stringify({ lenses })}`,
      ),
    ).toEqual({
      lenses,
    });
  });

  it.each([
    [{ finding: "A" }, { finding: "A", lens_type: "" }],
    [{ lens_type: "pacing", metrics: [] }, { lens_type: "pacing" }],
    [{ lens_type: "pacing", finding: 1 }, { lens_type: "pacing" }],
  ])("レンズ名を補い、型が違う欄だけを外す: %j", (row, expected) => {
    const raw = JSON.stringify({ lenses: [row] });
    expect(parseKouetsuReply("meta_structure", raw)).toEqual({
      lenses: [expected],
    });
  });
});

describe("runKouetsuMeta", () => {
  it("一部のレンズが保存されても部分失敗は画面と DB の両方で失敗になる", () => {
    expect(
      runKouetsuMeta({
        mode: "multi",
        scenes: ["a", "b", "c"].map((id) => ({ id, text: id })),
        outcomes: new Map([
          ["c", { error: "保存失敗" }],
          ["b", { error: "解析失敗" }],
          ["a", { savedCount: 2 }],
        ]),
      }),
    ).toEqual({
      kind: "failed",
      dbStatus: "failed",
      savedCount: 2,
      summary:
        "2/3 シーンの解析に失敗しました（他 1 シーンは完了）。最初のエラー: 解析失敗",
    });
  });

  it("単発は保存したレンズ件数をそのまま返す", () => {
    expect(
      runKouetsuMeta({ mode: "single", outcome: { savedCount: 2 } }),
    ).toEqual({
      kind: "done",
      dbStatus: "completed",
      savedCount: 2,
    });
  });
});
