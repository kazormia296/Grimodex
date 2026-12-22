import { expect, it } from "vitest";
import { toBatchFixedTexts } from "./agentRunResumeFixedTexts.js";

it("fold の固定結果 7 種類を対応する訳文に変換する", () => {
  expect(
    toBatchFixedTexts({
      alreadyExecuted: "実行済み",
      executionFailed: "実行失敗",
      rejected: "拒否",
      notExecuted: "未実行",
      staleResult: "古い結果",
    }),
  ).toEqual({
    fixed_rejected: "拒否",
    fixed_unexecuted: "未実行",
    fixed_superseded: "未実行",
    fixed_expired: "未実行",
    fixed_executed: "実行済み",
    fixed_failed: "実行失敗",
    stripped: "古い結果",
  });
});
