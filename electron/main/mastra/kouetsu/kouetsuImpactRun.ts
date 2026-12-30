import type { SceneResult } from "../../mastraPostEffectResults.js";
import { parseRows, summarizeRun, type Multi } from "./kouetsuSceneResult.js";

export function parseKouetsuImpact(raw: string) {
  const judgments = parseRows(
    raw,
    "judgments",
    (row) =>
      typeof row.found_text === "string" &&
      (row.contradiction_score == null ||
        Number.isFinite(row.contradiction_score)),
  );
  return { judgments } satisfies SceneResult;
}

export function runKouetsuImpact(input: Multi) {
  return summarizeRun(input, "done");
}
