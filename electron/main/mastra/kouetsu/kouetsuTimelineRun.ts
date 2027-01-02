import { summarizeRun, type Multi } from "./kouetsuSceneResult.js";

export function runKouetsuTimeline(input: Multi) {
  return summarizeRun(input, "done");
}
