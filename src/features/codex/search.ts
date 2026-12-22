import { summaryPlain } from "@/../electron/shared/summaryDocument";
import { db } from "@/db/client";
import { codexEntries } from "@/db/schema";
import { invoke } from "@/lib/tauri";
import { and, eq, inArray, like, notLike, or } from "drizzle-orm";

import type { CodexEntry } from "./api";

interface SparseSearchHit {
  sourceType: string;
  id: string;
}

function orderByHitIds<T extends { id: string }>(
  rows: T[],
  hitIds: string[],
): T[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return hitIds.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
}

/** 起動時に readDomain を引き込まないため、core/searchHelpers.ts の likeContains と揃える。 */
function likeContains(text: string, token: string): boolean {
  const fold = (s: string) => s.replace(/[A-Z]/gu, (c) => c.toLowerCase());
  const [haystack = ""] = fold(text).split("\0", 1);
  const [needle = "", nul] = fold(token).split("\0", 2);
  const runs = needle.split("%");
  let end = 0;
  for (const [i, run] of runs.entries()) {
    const literal = run
      .replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
      .replace(/_/gu, ".");
    const pattern = new RegExp(
      literal + (nul !== undefined && i === runs.length - 1 ? "$" : ""),
      "gsu",
    );
    pattern.lastIndex = end;
    if (!pattern.test(haystack)) return false;
    end = pattern.lastIndex;
  }
  return true;
}

/**
 * Search codex entries through the typed FTS repository, then hydrate the
 * complete Drizzle entity rows. `projectId` is required by app callsites; the
 * optional unscoped fallback remains for legacy callers and uses typed Drizzle
 * predicates rather than the generic SQL bridge.
 */
export async function searchCodexEntries(
  query: string,
  projectId?: string,
): Promise<CodexEntry[]> {
  const trimmed = query.trim();
  if (trimmed.length === 0) return [];

  if (!projectId) {
    const pattern = `%${trimmed}%`;
    const { summary } = codexEntries;
    const rows = await db
      .select()
      .from(codexEntries)
      .where(
        or(
          like(codexEntries.name, pattern),
          and(notLike(summary, "{%"), like(summary, pattern)),
          like(codexEntries.tagsCache, pattern),
          like(codexEntries.content, pattern),
        ),
      );
    const candidates = await db
      .select()
      .from(codexEntries)
      .where(like(summary, "{%"));
    const seen = new Set(rows.map((row) => row.id));
    return rows.concat(
      candidates.filter(
        (row) =>
          !seen.has(row.id) &&
          row.summary !== null &&
          likeContains(summaryPlain(row.summary), trimmed),
      ),
    );
  }

  const hits = await invoke<SparseSearchHit[]>("fts_search", {
    projectId,
    query: trimmed,
    scope: "codex",
    limit: 50,
  });
  const hitIds = hits
    .filter((hit) => hit.sourceType === "codex")
    .map((hit) => hit.id);
  if (hitIds.length === 0) return [];

  const rows = await db
    .select()
    .from(codexEntries)
    .where(
      and(
        eq(codexEntries.projectId, projectId),
        inArray(codexEntries.id, hitIds),
      ),
    );
  return orderByHitIds(rows, hitIds);
}
