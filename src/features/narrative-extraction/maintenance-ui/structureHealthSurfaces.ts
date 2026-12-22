import { db } from "@/db/client";
import { codexEntries } from "@/db/schema";
import { readSurfaceArray } from "@/features/codex/newEntryName";
import { eq } from "drizzle-orm";

export interface EntrySurfaceRow {
  id: string;
  name: string;
  aliases: string[];
  excludedAliases: string[];
}

export interface StoredEntrySurfaceRow {
  // id と name は DDL で NOT NULL が無いため、実際には null が入りうる。
  id: string | null;
  name: string | null;
  aliases: string | null;
  excludedAliases: string | null;
}

// Rust の collect_entry_surfaces（structure_health.rs）の写し：id・名前・別名・除外のどれかが
// 読めない行は、項目ごと外す（名前も数えない）。その時、一覧は未検査の数を返し、見出しは出ない。
// #1913 の collectTakenSurfaces は同じ行で名前を残す。この違いは試験で固定する。
export function surfaceRowsFromStored(
  rows: readonly StoredEntrySurfaceRow[],
): EntrySurfaceRow[] {
  return rows.flatMap((row) => {
    if (typeof row.id !== "string" || typeof row.name !== "string") return [];
    const aliases = readSurfaceArray(row.aliases);
    const excludedAliases = readSurfaceArray(row.excludedAliases);
    if (!aliases.readable || !excludedAliases.readable) return [];
    return [
      {
        id: row.id,
        name: row.name,
        aliases: aliases.values,
        excludedAliases: excludedAliases.values,
      },
    ];
  });
}

export async function readEntrySurfaceRows(
  projectId: string,
): Promise<EntrySurfaceRow[]> {
  const rows = await db
    .select({
      id: codexEntries.id,
      name: codexEntries.name,
      aliases: codexEntries.aliases,
      excludedAliases: codexEntries.excludedAliases,
    })
    .from(codexEntries)
    .where(eq(codexEntries.projectId, projectId));

  return surfaceRowsFromStored(rows);
}
