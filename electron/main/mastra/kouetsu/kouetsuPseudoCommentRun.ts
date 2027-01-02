import { summarizeRun, type Single } from "./kouetsuSceneResult.js";

export function runKouetsuPseudoComment(input: Single) {
  return summarizeRun(input, "done");
}
