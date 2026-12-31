import { db } from "@/db/client";
import { sceneCodexMentions, treeNodes } from "@/db/schema";
import { and, eq, exists, notInArray, sql, type SQL } from "drizzle-orm";
import { extractTextNodesOnly } from "@/features/codex/prosemirrorTextExtractor";
import { findMentionedEntriesAsync } from "@/features/codex/rustMatcher";
import type { CodexMatchTarget } from "@/features/codex/codexMatcher";
import { bumpMatrixDataVersion } from "@/features/matrix/matrixDataVersion";
import { markStart, markEnd } from "@/lib/perfLog";
import { getCodexSemanticLinkEntryIds } from "@/features/codex/semanticLinks";

/** 走査が読んだ本文の版。指定すると、その版が最新の時だけ行を書く。 */
export interface SceneBodyRevision {
  version: number;
  updatedAt: string;
}

/**
 * Scan the scene body for automatic mentions and explicit semantic links.
 * ProseMirror is the semantic-link source of truth; scene_codex_mentions is a
 * derived cache for Matrix/Galaxy and can always be rebuilt.
 *
 * Uses the same insert-then-prune ordering as upsertSceneBeatMentions to
 * avoid data loss when the prune step fails.
 *
 * No-op when allEntries is empty (matcher would have no patterns to match).
 */
export async function upsertSceneBodyMentions(
  sceneId: string,
  docJsonStr: string,
  allEntries: CodexMatchTarget[],
  assertCanWrite?: () => void,
  onlyAt?: SceneBodyRevision,
  /** onlyAt と併せて指定する。項目の組が変わっていれば何も書かない。 */
  matcherGuard?: SQL,
): Promise<void> {
  if (allEntries.length === 0) return;

  markStart("bodyMention.extractPlainText");
  const text = extractTextNodesOnly(docJsonStr);
  markEnd("bodyMention.extractPlainText");

  markStart("bodyMention.findMentionedEntriesAsync");
  const matched = await findMentionedEntriesAsync(text, allEntries);
  markEnd("bodyMention.findMentionedEntriesAsync");

  const validEntryIds = new Set(allEntries.map((entry) => entry.id));
  const semanticIds = getCodexSemanticLinkEntryIds(docJsonStr).filter((id) =>
    validEntryIds.has(id),
  );
  const rows = [
    ...matched.map((entry) => ({
      sceneId,
      codexEntryId: entry.id,
      source: "body",
      role: "mentioned",
    })),
    ...semanticIds.map((entryId) => ({
      sceneId,
      codexEntryId: entryId,
      source: "semantic",
      role: "mentioned",
    })),
  ];

  // 版の確認と書き込みを 1 つの文にする。分けると、間の保存で古い行が残る。
  const atRevision = onlyAt
    ? exists(
        db
          .select({ id: treeNodes.id })
          .from(treeNodes)
          .where(
            and(
              eq(treeNodes.id, sceneId),
              eq(treeNodes.version, onlyAt.version),
              eq(treeNodes.updatedAt, onlyAt.updatedAt),
              matcherGuard,
            ),
          ),
      )
    : undefined;

  if (rows.length > 0) {
    assertCanWrite?.();
    markStart("bodyMention.dbInsert");
    if (atRevision) {
      const values = sql.join(
        rows.map(
          (row) => sql`(${row.sceneId}, ${row.codexEntryId}, ${row.source})`,
        ),
        sql`, `,
      );
      await db.run(sql`
        INSERT INTO ${sceneCodexMentions} (scene_id, codex_entry_id, source, role)
        SELECT column1, column2, column3, 'mentioned' FROM (VALUES ${values})
        WHERE ${atRevision}
        ON CONFLICT (scene_id, codex_entry_id, source)
        DO UPDATE SET role = 'mentioned'
      `);
    } else {
      await db
        .insert(sceneCodexMentions)
        .values(rows)
        .onConflictDoUpdate({
          target: [
            sceneCodexMentions.sceneId,
            sceneCodexMentions.codexEntryId,
            sceneCodexMentions.source,
          ],
          set: { role: "mentioned" },
        });
    }
    markEnd("bodyMention.dbInsert");
  }

  const pruneSource = async (source: "body" | "semantic", ids: string[]) => {
    const baseCondition = and(
      eq(sceneCodexMentions.sceneId, sceneId),
      eq(sceneCodexMentions.source, source),
    );
    const condition =
      ids.length === 0
        ? baseCondition
        : and(baseCondition, notInArray(sceneCodexMentions.codexEntryId, ids));
    assertCanWrite?.();
    await db
      .delete(sceneCodexMentions)
      .where(atRevision ? and(condition, atRevision) : condition);
  };

  markStart("bodyMention.dbDelete");
  await pruneSource(
    "body",
    matched.map((entry) => entry.id),
  );
  await pruneSource("semantic", semanticIds);
  markEnd("bodyMention.dbDelete");

  bumpMatrixDataVersion();
}
