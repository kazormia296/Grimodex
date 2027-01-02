import type { PlotReviewInput } from "./aiTasks/plotReviewExtractionCore";

export function plotScenesWithBody(scenes: PlotReviewInput["scenes"]) {
  return scenes.filter((scene) => scene.bodyText.trim());
}

export function estimatePlotReviewInput(
  input: Pick<
    PlotReviewInput,
    | "scenes"
    | "codexEntries"
    | "unreadableMark"
    | "existingThreadNames"
    | "customInstruction"
  >,
) {
  const scenes = plotScenesWithBody(input.scenes);
  const totalChars =
    scenes.reduce((sum, scene) => sum + scene.bodyText.length, 0) +
    input.codexEntries.reduce(
      (sum, entry) =>
        sum +
        (entry.summaryUnreadable
          ? input.unreadableMark.length
          : (entry.summary?.length ?? 0)) +
        entry.content.length +
        entry.details.reduce(
          (detailSum, detail) => detailSum + detail.value.length,
          0,
        ),
      0,
    ) +
    input.existingThreadNames.reduce((sum, name) => sum + name.length, 0) +
    input.customInstruction.length;
  return { scenes: scenes.length, totalChars };
}

export const D4_SEND_LIMITS = {
  maxScenes: 60,
  maxTotalChars: 100_000,
  maxEntries: 20,
  maxCharsPerEntry: 2_000,
  maxOutputTokens: 96_000,
} as const;

export type CapLimits =
  | {
      readonly kind: "unknown";
      readonly maxCandidates: 14;
      readonly outputCap: undefined;
    }
  | {
      readonly kind: "decided";
      readonly maxCandidates: 14 | 20;
      readonly outputCap: number;
    }
  | { readonly kind: "undecided" };

export function capLimitsFor(
  maxOutputTokens: number | null | undefined,
): CapLimits {
  if (!Number.isInteger(maxOutputTokens) || (maxOutputTokens ?? 0) <= 0)
    return { kind: "unknown", maxCandidates: 14, outputCap: undefined };
  if (maxOutputTokens! >= 128_000)
    return {
      kind: "decided",
      maxCandidates: 20,
      outputCap: D4_SEND_LIMITS.maxOutputTokens,
    };
  if (maxOutputTokens === 64_000)
    return { kind: "decided", maxCandidates: 14, outputCap: 64_000 };
  return { kind: "undecided" };
}
