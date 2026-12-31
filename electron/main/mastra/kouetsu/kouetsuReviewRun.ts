import { summarizeRun, type Multi, type Single } from "./kouetsuSceneResult.js";

export { parseFindings as parseKouetsuReview } from "./kouetsuSceneResult.js";

export function runKouetsuReview(input: Single | Multi) {
  return summarizeRun(input, "done");
}
