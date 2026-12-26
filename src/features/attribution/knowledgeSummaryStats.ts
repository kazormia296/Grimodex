import { countJsonOrPlain } from "@/../electron/shared/authorshipCount";
import { isSummaryDocument } from "@/../electron/shared/summaryDocument";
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

const summaryModel = "__lane_summary__";

function addModel(models: Record<string, number>, model: string, len: number) {
  const next = (models[model] ?? 0) + len;
  if (next === 0) delete models[model];
  else models[model] = next;
}

export function computeKnowledgeSummaryAdjust({
  entries,
  phases,
  aiSpans,
}: KnowledgeSummaryInput): KnowledgeSummaryAdjust {
  const adjust: KnowledgeSummaryAdjust = {};
  const oldAi = new Map(entries.map(({ id }) => [id, 0]));
  for (const { entryId, model, phaseId, fromPos, toPos } of aiSpans) {
    if (model === summaryModel && phaseId === null && oldAi.has(entryId)) {
      oldAi.set(entryId, (oldAi.get(entryId) ?? 0) + (toPos - fromPos));
    }
  }

  function addSummary(entryId: string, value: string | null, removed = 0) {
    if (!value || !isSummaryDocument(value)) return;
    const counts = countJsonOrPlain(value);
    if (counts.human + counts.ai + counts.unknown === 0) return;
    if (!counts.ai && !removed) return;

    const key = `codex:${entryId}`;
    const row = (adjust[key] ??= {
      ai: 0,
      total: 0,
      modelBreakdown: Object.create(null) as Record<string, number>,
    });
    row.ai += counts.ai - removed;
    row.total = row.ai;
    if (removed) addModel(row.modelBreakdown, summaryModel, -removed);
    for (const [model, len] of Object.entries(counts.aiByModel)) {
      addModel(row.modelBreakdown, model, len);
    }
    if (!row.ai && !Object.keys(row.modelBreakdown).length) delete adjust[key];
  }

  for (const { id, summary } of entries) {
    addSummary(id, summary, oldAi.get(id));
  }
  for (const { entryId, summaryOverride } of phases) {
    if (oldAi.has(entryId)) addSummary(entryId, summaryOverride);
  }
  return adjust;
}

export function mergeKnowledgeSummaryStats(
  base: Record<string, KnowledgeAttributionStats>,
  adjust: KnowledgeSummaryAdjust,
): Record<string, KnowledgeAttributionStats> {
  const result = { ...base };
  for (const [key, delta] of Object.entries(adjust)) {
    const row = base[key] ?? {
      lane: "codex",
      entityId: key.slice("codex:".length),
      human: 0,
      ai: 0,
      unknown: 0,
      unmarked: 0,
      total: 0,
      modelBreakdown: {},
    };
    const modelBreakdown: Record<string, number> = Object.assign(
      Object.create(null),
      row.modelBreakdown,
    );
    for (const [model, len] of Object.entries(delta.modelBreakdown)) {
      addModel(modelBreakdown, model, len);
    }
    result[key] = {
      ...row,
      ai: row.ai + delta.ai,
      total: row.total + delta.total,
      modelBreakdown,
    };
  }
  return result;
}
