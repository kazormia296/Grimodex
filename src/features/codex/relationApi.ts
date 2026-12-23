import { db } from "@/db/client";
import { codexDismissedRelations, codexEntries } from "@/db/schema";
import { eq, and } from "drizzle-orm";
import { invoke } from "@/lib/tauri";
import { createCanonicalWriteContext } from "@/features/native-writes/writeContext";
import { announceOwnWrite } from "./announceOwnWrite";
import { CodexVersionConflictError } from "./occ";

/**
 * List all dismissed relation IDs for a given entry.
 */
export async function listDismissedRelationIds(
  entryId: string,
): Promise<string[]> {
  const rows = await db
    .select({ dismissedId: codexDismissedRelations.dismissedId })
    .from(codexDismissedRelations)
    .where(eq(codexDismissedRelations.entryId, entryId));
  return rows.map((r) => r.dismissedId);
}

/**
 * Dismiss a suggested relation between two entries.
 * Silently ignores if the pair already exists.
 */
export async function dismissRelation(
  entryId: string,
  dismissedId: string,
): Promise<void> {
  await db
    .insert(codexDismissedRelations)
    .values({ entryId, dismissedId })
    .onConflictDoNothing();
}

/**
 * Un-dismiss a previously dismissed relation.
 */
export async function undismissRelation(
  entryId: string,
  dismissedId: string,
): Promise<void> {
  await db
    .delete(codexDismissedRelations)
    .where(
      and(
        eq(codexDismissedRelations.entryId, entryId),
        eq(codexDismissedRelations.dismissedId, dismissedId),
      ),
    );
}

/**
 * Set the parent of a codex entry.
 * Pass null to remove the parent.
 */
export async function setParentRelation(
  childId: string,
  parentId: string | null,
  options?: { expectedParentId?: string | null },
): Promise<{ previousParentId: string | null } | null> {
  const current = await db
    .select({
      projectId: codexEntries.projectId,
      parentId: codexEntries.parentId,
      version: codexEntries.version,
    })
    .from(codexEntries)
    .where(eq(codexEntries.id, childId))
    .limit(1);
  const entry = current[0];
  if (!entry) return null;
  if (
    options?.expectedParentId !== undefined &&
    entry.parentId !== options.expectedParentId
  ) {
    throw new CodexVersionConflictError(childId);
  }
  const written = await invoke<{ version: number } | null>("codex_update", {
    payload: {
      ...createCanonicalWriteContext(),
      projectId: entry.projectId,
      surface: "manual",
      entryId: childId,
      baseVersion: entry.version,
      parentId: parentId ?? "",
      model: null,
      chatMessageId: null,
      traceId: null,
      authorshipSpans: null,
      authorshipSpanLanes: null,
    },
  });
  if (written) announceOwnWrite("codex", childId, written.version);
  return { previousParentId: entry.parentId };
}
