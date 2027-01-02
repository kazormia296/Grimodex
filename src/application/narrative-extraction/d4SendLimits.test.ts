import { expect, it } from "vitest";
import { estimatePlotReviewInput } from "./d4SendLimits";

it("本文・概要の代替表示・詳細・筋の名前・指示を UTF-16 の長さで数える", () => {
  const entry = {
    id: "項目",
    name: "名前",
    mode: "mentioned",
    summary: "概要",
    summaryUnreadable: false,
    content: "内容",
    details: [{ label: "色", value: "白" }],
  };
  expect(
    estimatePlotReviewInput({
      scenes: [
        {
          sceneId: "場面",
          title: "題",
          sourceRef: "S0001",
          orderIndex: 0,
          bodyText: "🌙",
        },
      ],
      codexEntries: [entry, { ...entry, summaryUnreadable: true }],
      unreadableMark: "読めない",
      existingThreadNames: ["筋", "名前"],
      customInstruction: "指示",
    }),
  ).toEqual({
    scenes: 1,
    totalChars: "🌙概要内容白読めない内容白筋名前指示".length,
  });
});
