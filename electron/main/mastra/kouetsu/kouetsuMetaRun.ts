import { summarizeRun, type Multi, type Single } from "./kouetsuSceneResult.js";

export function runKouetsuMeta(input: Single | Multi) {
  // アウトラインに表示されるのは completed のレンズだけ。
  return summarizeRun(input, "failed");
}
