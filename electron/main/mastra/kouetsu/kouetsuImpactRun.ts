import { summarizeRun, type Multi } from "./kouetsuSceneResult.js";

export function runKouetsuImpact(input: Multi) {
  return summarizeRun(input, "done");
}
