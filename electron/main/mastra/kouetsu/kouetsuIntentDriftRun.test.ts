import { describe, expect, it } from "vitest";

import { runKouetsuIntentDrift } from "./kouetsuIntentDriftRun.js";
import { parseKouetsuReply } from "./kouetsuSceneResult.js";

describe("parseKouetsuReply: intent_drift", () => {
  it("見出しだけの所見と本文を指す所見を入力順で残す", () => {
    const findings = [
      { title: "動機" },
      {
        found_text: "A",
        found_context: "前A後",
        relation: "ambiguous",
        note: "理由",
      },
    ];
    expect(
      parseKouetsuReply("intent_drift", JSON.stringify({ findings })),
    ).toEqual({ findings });
  });

  it("型の違う欄を外し、見出しも本文もない行は空の見出しで渡す", () => {
    const findings = [{ found_text: "A", relation: false }, { title: 1 }];
    expect(
      parseKouetsuReply("intent_drift", JSON.stringify({ findings })),
    ).toEqual({ findings: [{ found_text: "A" }, { title: "" }] });
  });

  it("コメントの配列を所見なしとして扱わない", () => {
    expect(() => parseKouetsuReply("intent_drift", '{"comments":[]}')).toThrow(
      "期待キー 'findings' がありません",
    );
  });
});

describe("runKouetsuIntentDrift", () => {
  it("単発で保存された所見の件数を返す", () => {
    expect(
      runKouetsuIntentDrift({ mode: "single", outcome: { savedCount: 2 } }),
    ).toEqual({ kind: "done", dbStatus: "completed", savedCount: 2 });
  });

  it("単発の失敗には場面数を付けずに理由を返す", () => {
    expect(
      runKouetsuIntentDrift({
        mode: "single",
        outcome: { error: new Error("保存失敗") },
      }),
    ).toEqual({
      kind: "failed",
      dbStatus: "failed",
      savedCount: 0,
      summary: "保存失敗",
    });
  });
});
