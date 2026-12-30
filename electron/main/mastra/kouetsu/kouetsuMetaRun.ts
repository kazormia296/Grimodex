import type { SceneResult } from "../../mastraPostEffectResults.js";
import {
  isObject,
  optionalStrings,
  parseRows,
  summarizeRun,
  type Multi,
  type Single,
} from "./kouetsuSceneResult.js";

export function parseKouetsuMeta(raw: string) {
  const lenses = parseRows(
    raw,
    "lenses",
    (row) =>
      typeof row.lens_type === "string" &&
      optionalStrings(row, ["finding"]) &&
      (row.metrics == null || isObject(row.metrics)),
  );
  return { lenses } satisfies SceneResult;
}

export function runKouetsuMeta(input: Single | Multi) {
  // アウトラインに表示されるのは completed のレンズだけ。
  return summarizeRun(input, "failed");
}
