import { and, eq, sql, type SQL } from "drizzle-orm";
import { db } from "@/db/client";
import { codexEntries, treeNodes } from "@/db/schema";
import type { CodexMatchRow } from "./codexMatchTargets";

export interface RescanSceneRevision {
  version: number;
  updatedAt: string;
}

/**
 * 「照合に使った項目の組のまま」という条件。別窓の項目の編集はこの窓からは
 * 分からないので、書き込みの文の中で確かめる。古い組の結果で新しい組の行を
 * 消した後、印を書く前に止まると、次に開いても直らないため。
 */
export function rescanMatcherGuard(
  projectId: string,
  entries: readonly CodexMatchRow[],
): SQL {
  const snapshot = JSON.stringify(
    entries.map((entry) => [
      entry.id,
      entry.name,
      entry.type,
      entry.aliases,
      entry.excludedAliases,
    ]),
  );
  const scope = eq(codexEntries.projectId, projectId);
  return sql`(SELECT count(*) FROM ${codexEntries} WHERE ${scope}) = ${entries.length}
    AND NOT EXISTS (
      SELECT ${codexEntries.id}, ${codexEntries.name}, ${codexEntries.type},
        ${codexEntries.aliases}, ${codexEntries.excludedAliases}
      FROM ${codexEntries} WHERE ${scope}
      EXCEPT
      SELECT value->>0, value->>1, value->>2, value->>3, value->>4
      FROM json_each(${snapshot})
    )`;
}

/** 照合の直前に読む。走査の初めに読んだ本文は、途中の保存で古くなる。 */
export async function readRescanScene(
  sceneId: string,
): Promise<(RescanSceneRevision & { content: string }) | undefined> {
  const [row] = await db
    .select({
      content: treeNodes.content,
      version: treeNodes.version,
      updatedAt: treeNodes.updatedAt,
    })
    .from(treeNodes)
    .where(eq(treeNodes.id, sceneId));
  return row;
}

/** 行を書いた後の確認用。本文は読まない。条件が崩れていれば何も返さない。 */
export async function readRescanRevision(
  sceneId: string,
  matcherGuard?: SQL,
): Promise<RescanSceneRevision | undefined> {
  const [row] = await db
    .select({ version: treeNodes.version, updatedAt: treeNodes.updatedAt })
    .from(treeNodes)
    .where(and(eq(treeNodes.id, sceneId), matcherGuard));
  return row;
}
