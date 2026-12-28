import { and, eq, isNotNull } from "drizzle-orm";
import { db } from "@/db/client";
import { authorshipSpans, codexEntries, codexEntryPhases } from "@/db/schema";
import {
  computeKnowledgeSummaryAdjust,
  type KnowledgeSummaryAdjust,
} from "./knowledgeSummaryStats";

export async function loadKnowledgeSummaryAdjust(
  projectId: string,
): Promise<KnowledgeSummaryAdjust> {
  const [entries, phases, aiSpans] = await Promise.all([
    db
      .select({ id: codexEntries.id, summary: codexEntries.summary })
      .from(codexEntries)
      .where(eq(codexEntries.projectId, projectId)),
    db
      .select({
        entryId: codexEntryPhases.entryId,
        summaryOverride: codexEntryPhases.summaryOverride,
      })
      .from(codexEntryPhases)
      .innerJoin(codexEntries, eq(codexEntryPhases.entryId, codexEntries.id))
      .where(
        and(
          eq(codexEntries.projectId, projectId),
          isNotNull(codexEntryPhases.summaryOverride),
        ),
      ),
    db
      .select({
        entryId: codexEntries.id,
        fromPos: authorshipSpans.fromPos,
        toPos: authorshipSpans.toPos,
        model: authorshipSpans.model,
        phaseId: authorshipSpans.phaseId,
      })
      .from(authorshipSpans)
      .innerJoin(
        codexEntries,
        eq(authorshipSpans.codexEntryId, codexEntries.id),
      )
      .where(
        and(
          eq(codexEntries.projectId, projectId),
          eq(authorshipSpans.source, "ai"),
          isNotNull(authorshipSpans.codexEntryId),
        ),
      ),
  ]);
  return computeKnowledgeSummaryAdjust({ entries, phases, aiSpans });
}
