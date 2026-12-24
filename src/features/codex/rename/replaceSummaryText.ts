import type { FlatSpan } from "./applyReplacementsToDoc";

export class SummaryHeldError extends Error {}

export function replaceSummaryText(
  raw: string,
  spans: readonly FlatSpan[],
  newName: string,
): { value: string; applied: number } {
  return { value: raw, applied: 0 };
}
