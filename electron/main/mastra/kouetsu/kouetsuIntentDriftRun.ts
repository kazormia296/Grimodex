import { summarizeRun, type Single } from "./kouetsuSceneResult.js";

export function runKouetsuIntentDrift(input: Single) {
  return summarizeRun(input, "done");
}
