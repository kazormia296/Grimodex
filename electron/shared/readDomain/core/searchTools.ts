import { and, eq, inArray, isNull, like, or } from "drizzle-orm";

import type { CoreReadContext } from "../../mastraRead/ports.js";
import { projects, snippets, treeNodes } from "../db/schema.js";
import { codepointLength, tokenizeFtsQuery } from "../lib/fts.js";
import {
  isStoredBodyHtml,
  storedBodyPreviewText,
} from "../lib/storedBodyText.js";
import { requireCoreProjectId } from "./readContext.js";
import {
  buildLikeOrCondition,
  ftsHitIds,
  likeContains,
  orderByIds,
  parseTagsCacheNames,
  plainTextExcerpt,
  readDocMentionNames,
  readMentionText,
  snippetBodyExcerpt,
  snippetSearchText,
} from "./searchHelpers.js";
import type { CoreToolResult } from "./toolResult.js";

/**
 * The scene and snippet search tools of the shared core (Mastra migration
 * MP-4b, PR-5a): `search_scenes` and `search_snippets`. The SQL, the order of
 * the statements, the strings and the key order of every result are those of
 * the renderer's executors they were moved from (the PR-0 golden fixes them).
 *
 * Each tool checks its query first (an empty one is answered before the project
 * is looked at), then takes the project once (`requireCoreProjectId`), then
 * reads. A query whose tokens are all at least three code points long goes to
 * the full-text read (`native.fts`) and is then fetched by id; any shorter token
 * sends the whole query to a LIKE-OR over the columns (the trigram index cannot
 * match it). The renderer's thin layer turns the empty-project throw back into
 * its `No active project` result.
 */

/**
 * The most scenes `search_scenes` returns, and what it asks `fts` for: Native's
 * `scenes_live` scope leaves the archived scenes out in its own WHERE (before
 * its limit), so the top ten it answers are already live ones.
 */
const SEARCH_SCENES_LIMIT = 10;
/** Native FTS は言及を除いて照合した後に最大50件を返す。 */
const SNIPPET_CANDIDATE_LIMIT = 50;
const SEARCH_SNIPPETS_LIMIT = 10;
const SNIPPET_SEARCH_LIMIT_NOTE =
  "Only the top candidates are checked, so a snippet may exist even if it is not listed.";
/** 注記は、確かめなかった候補があり得る時だけ付ける。 */
const snippetSearchSummary = (count: number, mayHaveUnchecked = false) =>
  `${count} snippets found${mayHaveUnchecked ? `. ${SNIPPET_SEARCH_LIMIT_NOTE}` : ""}`;

export async function searchScenes(
  ctx: CoreReadContext,
  params: Record<string, unknown>,
  includeSourceBasis = false,
): Promise<CoreToolResult> {
  const query = String(params["query"] ?? "").trim();
  if (!query)
    return {
      name: "search_scenes",
      content: [],
      summary: "0 scenes found",
      tokensUsed: 0,
    };

  const projectId = requireCoreProjectId(ctx);
  const db = ctx.getDb();

  // `tree_nodes_fts` is a trigram index: a short token falls back to LIKE-OR.
  const tokens = tokenizeFtsQuery(query);
  const allTrigramFriendly =
    tokens.length > 0 && tokens.every((t) => codepointLength(t) >= 3);

  const fields = {
    id: treeNodes.id,
    title: treeNodes.title,
    content: treeNodes.content,
    ...(includeSourceBasis && { version: treeNodes.version }),
  };
  let rows: Array<{
    id: string;
    title: string;
    content: string;
    version?: number;
  }>;
  if (allTrigramFriendly) {
    // Native's `scenes_live` scope already leaves archived scenes out. The
    // condition stays in the statement below as well: the in-browser mock's
    // `fts` answers every scope in one list and drops nothing, the LIKE-OR arm
    // does not go through `fts`, and a scene archived between the two reads
    // must not come back. The rows are put back in the fts order, then cut.
    const hitIds = ftsHitIds(
      await ctx.native.fts({
        projectId,
        query,
        scope: "scenes_live",
        limit: SEARCH_SCENES_LIMIT,
      }),
      "scene",
    );
    if (hitIds.length === 0) {
      rows = [];
    } else {
      rows = orderByIds(
        await db
          .select(fields)
          .from(treeNodes)
          .where(
            and(
              eq(treeNodes.projectId, projectId),
              eq(treeNodes.nodeType, "scene"),
              isNull(treeNodes.archivedAt),
              inArray(treeNodes.id, hitIds),
            ),
          ),
        hitIds,
      ).slice(0, SEARCH_SCENES_LIMIT);
    }
  } else {
    rows = await db
      .select(fields)
      .from(treeNodes)
      .where(
        and(
          eq(treeNodes.projectId, projectId),
          eq(treeNodes.nodeType, "scene"),
          isNull(treeNodes.archivedAt),
          buildLikeOrCondition(tokens.length > 0 ? tokens : [query], [
            treeNodes.title,
            treeNodes.content,
          ]),
        ),
      )
      .limit(SEARCH_SCENES_LIMIT);
  }

  const names = await readDocMentionNames(
    ctx,
    projectId,
    rows.map((row) => row.content),
  );
  const content = rows.map((row) => ({
    id: row.id,
    title: row.title,
    excerpt: plainTextExcerpt(row.content, tokens, names),
  }));
  const json = JSON.stringify(content);
  return {
    name: "search_scenes",
    content,
    summary: `${content.length} scenes found`,
    tokensUsed: ctx.countTokens(json),
    ...(includeSourceBasis &&
      rows.length > 0 && {
        sourceBasis: rows.map(({ id, version }) => {
          if (version === undefined)
            throw new Error("Missing scene source version");
          return {
            sourceKind: "tree_node",
            sourceId: id,
            version: String(version),
          };
        }),
      }),
  };
}

export async function searchSnippets(
  ctx: CoreReadContext,
  params: Record<string, unknown>,
): Promise<CoreToolResult> {
  const query = String(params["query"] ?? "").trim();
  if (!query)
    return {
      name: "search_snippets",
      content: [],
      summary: snippetSearchSummary(0),
      tokensUsed: 0,
    };

  const projectId = requireCoreProjectId(ctx);
  const db = ctx.getDb();

  // `snippets_fts` is a trigram index: a short token falls back to LIKE-OR.
  const tokens = tokenizeFtsQuery(query);
  const allTrigramFriendly =
    tokens.length > 0 && tokens.every((t) => codepointLength(t) >= 3);

  let rows: Array<{
    id: string;
    title: string;
    tagsCache: string | null;
    content: string;
  }>;
  if (allTrigramFriendly) {
    const hitIds = ftsHitIds(
      await ctx.native.fts({
        projectId,
        query,
        scope: "snippets",
        limit: SNIPPET_CANDIDATE_LIMIT,
      }),
      "snippet",
    );
    if (hitIds.length === 0) {
      rows = [];
    } else {
      rows = orderByIds(
        await db
          .select({
            id: snippets.id,
            title: snippets.title,
            tagsCache: snippets.tagsCache,
            content: snippets.content,
          })
          .from(snippets)
          .where(
            and(
              eq(snippets.projectId, projectId),
              inArray(snippets.id, hitIds),
            ),
          ),
        hitIds,
      );
    }
  } else {
    rows = await db
      .select({
        id: snippets.id,
        title: snippets.title,
        tagsCache: snippets.tagsCache,
        content: snippets.content,
      })
      .from(snippets)
      .where(
        and(
          eq(snippets.projectId, projectId),
          or(
            buildLikeOrCondition(tokens, [
              snippets.title,
              snippets.content,
              snippets.tagsCache,
            ]),
            // 言及や意味リンクのタグを除いて初めて隣り合う文字も調べる。
            like(snippets.content, "%<span%mention%"),
            like(snippets.content, "%<span%data-codex-entry-label%"),
          ),
        ),
      );
  }

  const matches = (text: string) =>
    tokens.some((token) =>
      likeContains(text, token, codepointLength(token) >= 3),
    );
  const selected = [];
  let english: boolean | undefined;
  for (const { id, title, tagsCache, content: body } of rows) {
    const labeled =
      isStoredBodyHtml(body) && /\sdata-codex-entry-label\s*=/i.test(body);
    const text =
      snippetSearchText(body) ?? (labeled ? storedBodyPreviewText(body) : null);
    const tags = parseTagsCacheNames(tagsCache);
    if (labeled && text !== null) {
      // LIKE の候補も、短い語を含めて表示文字に文字どおり照合する。
      const fields = [title, ...tags, text].map((field) => field.toLowerCase());
      if (
        !tokens.some((t) =>
          fields.some((field) => field.includes(t.toLowerCase())),
        )
      ) {
        if (!allTrigramFriendly) continue;
        // 英語の Native 候補は可視索引の porter 一致。部分一致で落とさない。
        if (english === undefined) {
          const [project] = await db
            .select({ language: projects.language })
            .from(projects)
            .where(eq(projects.id, projectId));
          english = /^en/i.test(project?.language ?? "");
        }
        if (!english) continue;
      }
    } else if (text !== null) {
      if (!matches(title) && !tags.some(matches) && !matches(text)) continue;
    } else if (
      !allTrigramFriendly &&
      !tokens.some((token) =>
        [title, body, tagsCache ?? ""].some((field) =>
          likeContains(field, token),
        ),
      )
    ) {
      // 通常の行には元の LIKE 条件だけを使う。
      continue;
    }
    selected.push({ id, title, tags, body });
    if (selected.length > SEARCH_SNIPPETS_LIMIT) break;
  }
  const page = selected.slice(0, SEARCH_SNIPPETS_LIMIT);
  const mentionText = await readMentionText(
    ctx,
    projectId,
    page.map((row) => row.body).filter(isStoredBodyHtml),
  );
  const content = page.map(({ id, title, tags, body }) => ({
    id,
    title,
    tags,
    preview: snippetBodyExcerpt(body, tokens, mentionText),
  }));
  const json = JSON.stringify(content);
  return {
    name: "search_snippets",
    content,
    summary: snippetSearchSummary(
      content.length,
      selected.length > page.length,
    ),
    tokensUsed: ctx.countTokens(json),
  };
}
