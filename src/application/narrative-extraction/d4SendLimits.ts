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
