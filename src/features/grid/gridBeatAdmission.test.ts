import { expect, it } from "vitest";
import ja from "@/locales/ja.json";
import en from "@/locales/en.json";

it("Grid と AI の先着の案内は承認済みの 2 件だけを使う", () => {
  expect(ja.inlineAi.gridBeatLocked).toBe(
    "この場面の AI 編集が終わってから、もう一度ビートを編集してください。",
  );
  expect(en.inlineAi.gridBeatLocked).toBe(
    "Finish AI editing in this scene, then try editing the beat again.",
  );
  expect(ja.inlineAi.gridBeatPending).toBe(
    "グリッドのビート編集が終わっていません。保存または取り消しが完了してから、もう一度 AI をお試しください。",
  );
  expect(en.inlineAi.gridBeatPending).toBe(
    "A beat edit is pending in the grid. Once saving or cancellation finishes, try AI again.",
  );
});
