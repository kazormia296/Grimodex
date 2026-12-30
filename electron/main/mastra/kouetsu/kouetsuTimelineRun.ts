import { summarizeRun, type Multi } from "./kouetsuSceneResult.js";

export { parseFindings as parseKouetsuTimeline } from "./kouetsuSceneResult.js";

export function runKouetsuTimeline(input: Multi) {
  return summarizeRun(input, "done");
}
