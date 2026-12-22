import type { KnowledgeAttributionStats } from "./projectStats";

export interface KnowledgeSummaryInput {
  entries: { id: string; summary: string | null }[];
  phases: { entryId: string; summaryOverride: string | null }[];
  aiSpans: {
    entryId: string;
    fromPos: number;
    toPos: number;
    model: string | null;
    phaseId: string | null;
  }[];
}

export type KnowledgeSummaryAdjust = Record<
  string,
  Pick<KnowledgeAttributionStats, "ai" | "total" | "modelBreakdown">
>;

export function computeKnowledgeSummaryAdjust(
  _input: KnowledgeSummaryInput,
): KnowledgeSummaryAdjust {
  return {};
}

export function mergeKnowledgeSummaryStats(
  base: Record<string, KnowledgeAttributionStats>,
  _adjust: KnowledgeSummaryAdjust,
): Record<string, KnowledgeAttributionStats> {
  return base;
}
