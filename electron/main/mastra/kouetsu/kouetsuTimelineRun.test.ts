import { describe, expect, it } from "vitest";

import {
  parseKouetsuTimeline,
  runKouetsuTimeline,
} from "./kouetsuTimelineRun.js";

describe("parseKouetsuTimeline", () => {
  it("時系列の関係と原因の場面を保持する", () => {
    const findings = [
      { found_text: "B", relation: "before", cause_scene_id: "a" },
    ];
    expect(parseKouetsuTimeline(JSON.stringify({ findings }))).toEqual({
      findings,
    });
  });

  it("空オブジェクトだけなら指摘なしとする", () => {
    expect(parseKouetsuTimeline("{}")).toEqual({ findings: [] });
  });

  it.each([{ relation: [] }, { cause_scene_id: 1 }, { note: false }])(
    "時系列の任意項目も型を検査する: %j",
    (fields) => {
      const raw = JSON.stringify({ findings: [{ title: "所見", ...fields }] });
      expect(() => parseKouetsuTimeline(raw)).toThrow("invalid_result");
    },
  );
});

describe("runKouetsuTimeline", () => {
  const scenes = ["a", "b"].map((id) => ({ id, text: id }));

  it("入力順の先頭の失敗で全滅を報告する", () => {
    expect(
      runKouetsuTimeline({
        mode: "multi",
        scenes,
        outcomes: new Map([
          ["b", { error: "B" }],
          ["a", { error: "A" }],
        ]),
      }),
    ).toEqual({
      kind: "failed",
      dbStatus: "failed",
      savedCount: 0,
      summary: "全 2 シーンの解析に失敗しました。最初のエラー: A",
    });
  });

  it("指摘なしの場面も成功に含め、部分失敗を done で返す", () => {
    expect(
      runKouetsuTimeline({
        mode: "multi",
        scenes,
        outcomes: new Map([
          ["b", { savedCount: 0 }],
          ["a", { error: "A" }],
        ]),
      }),
    ).toEqual({
      kind: "done",
      dbStatus: "failed",
      savedCount: 0,
      summary:
        "1/2 シーンの解析に失敗しました（他 1 シーンは完了）。最初のエラー: A",
    });
  });

  it("空場面だけなら保存件数ゼロで完了する", () => {
    expect(
      runKouetsuTimeline({
        mode: "multi",
        scenes: [{ id: "a", text: " " }],
        outcomes: new Map(),
      }),
    ).toEqual({
      kind: "done",
      dbStatus: "completed",
      savedCount: 0,
    });
  });
});
