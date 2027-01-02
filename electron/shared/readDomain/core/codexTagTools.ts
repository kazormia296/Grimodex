import { and, desc, eq, isNull, like, or } from "drizzle-orm";

import type {
  CoreCodexVisibilityPorts,
  CoreReadContext,
} from "../../mastraRead/ports.js";
import { codexEntryTags, codexTags } from "../db/schema.js";
import { resolveCodexAiVisibility } from "./codexVisibility.js";
import { requireCoreProjectId } from "./readContext.js";
import type { CoreToolResult } from "./toolResult.js";

/** The codex tag read tool of the shared core (Mastra migration MP-4b, PR-4). */

export async function listCodexTags(
  ctx: CoreCodexVisibilityPorts &
    Pick<CoreReadContext, "getTreeState" | "countTokens">,
  params: Record<string, unknown>,
): Promise<CoreToolResult> {
  const typeFilter = params["type"] ? String(params["type"]) : undefined;

  const projectId = requireCoreProjectId(ctx);
  const db = ctx.getDb();

  const rows = await db
    .select({
      id: codexTags.id,
      name: codexTags.name,
      entryId: codexEntryTags.entryId,
    })
    .from(codexTags)
    .leftJoin(codexEntryTags, eq(codexTags.id, codexEntryTags.tagId))
    .where(
      and(
        eq(codexTags.projectId, projectId),
        typeFilter
          ? or(
              isNull(codexTags.typeFilter),
              like(codexTags.typeFilter, `%${typeFilter}%`),
            )
          : undefined,
      ),
    )
    .orderBy(desc(codexTags.id));

  const { texts } = await resolveCodexAiVisibility(ctx, {
    entryIds: [
      ...new Set(
        rows.flatMap(({ entryId }) => (entryId === null ? [] : [entryId])),
      ),
    ],
    projectId,
    sceneId: ctx.getTreeState().activeSceneId,
  });
  const tags = new Map<
    string,
    { id: string; name: string; usageCount: number; linked: boolean }
  >();
  for (const { id, name, entryId } of rows) {
    const tag = tags.get(id) ?? { id, name, usageCount: 0, linked: false };
    if (entryId !== null) {
      tag.linked = true;
      if (texts.has(entryId)) tag.usageCount++;
    }
    tags.set(id, tag);
  }
  // Stable sort keeps the previous SQLite tie order by descending tag id.
  // 付いている項目が全部 AI から見えないタグは、名前も返さない。未使用のタグは返す。
  const content = [...tags.values()]
    .filter((tag) => !tag.linked || tag.usageCount > 0)
    .sort((a, b) => b.usageCount - a.usageCount)
    .map(({ id, name, usageCount }) => ({ id, name, usageCount }));
  const json = JSON.stringify(content);
  return {
    name: "list_codex_tags",
    content,
    summary: `${content.length} tags`,
    tokensUsed: ctx.countTokens(json),
  };
}
