import { expect, it } from "vitest";
import ja from "@/locales/ja.json";
import en from "@/locales/en.json";

it("Grid 先で AI を開始できないときの案内は計画 317 の承認文と一致する", () => {
  expect(ja.inlineAi.gridBeatPending).toBe(
    "グリッドのビート編集が終わっていません。保存または取り消しが完了してから、もう一度 AI をお試しください。",
  );
  expect(en.inlineAi.gridBeatPending).toBe(
    "A beat edit is pending in the grid. Once saving or cancellation finishes, try AI again.",
  );
});
