import { and, eq, inArray, isNull } from "drizzle-orm";

import type { CoreReadContext } from "../../mastraRead/ports.js";
import { treeNodes } from "../db/schema.js";
import { isNoteHiddenFromAi } from "../features/codex/context/codexVisibilityPolicy.js";
import { cmpKeys } from "../features/tree/fractionalIndex.js";
import { orderNodesInReadingOrder } from "../features/tree/treeReadingOrder.js";
import { prosemirrorToSceneText } from "../lib/prosemirror.js";
import { requireCoreProjectId } from "./readContext.js";
import { readDocMentionNames } from "./searchHelpers.js";
import type { CoreToolResult } from "./toolResult.js";

/**
 * The tree and scene read tools of the shared core (Mastra migration MP-4b,
 * PR-4): `list_chapters`, `get_chapter_summaries`,
 * `get_scene_timeline_neighbors` and `get_scene`. The SQL, the order of the
 * statements, the strings and the key order of every result are those of the
 * renderer's executors they were moved from (the PR-0 golden fixes them).
 *
 * Each tool checks its own parameters first, then takes the project once
 * (`requireCoreProjectId`), then reads. The renderer's thin layer turns the
 * empty-project throw back into its `No active project` result.
 */

export async function listChapters(
  ctx: CoreReadContext,
  includeSourceBasis = false,
): Promise<CoreToolResult> {
  const projectId = requireCoreProjectId(ctx);
  const db = ctx.getDb();
  const nodes = await db
    .select({
      id: treeNodes.id,
      parentId: treeNodes.parentId,
      nodeType: treeNodes.nodeType,
      title: treeNodes.title,
      status: treeNodes.status,
      sortOrder: treeNodes.sortOrder,
      ...(includeSourceBasis && { version: treeNodes.version }),
    })
    .from(treeNodes)
    .where(
      and(
        eq(treeNodes.projectId, projectId),
        inArray(treeNodes.nodeType, ["folder", "scene"]),
        // 外部 Markdown のファイル消失・重複で自動の soft delete になった行は読ませない。
        // 祖先だけが archived の行は listNodes と同じく残る（root から届かない行として末尾に並ぶ）。
        isNull(treeNodes.archivedAt),
      ),
    );

  // tree の読む順（DFS。兄弟ごとの sortOrder）。全体を 1 回の sortOrder で並べない。
  const ordered = orderNodesInReadingOrder(nodes).map(({ node }) => node);
  const content = ordered.map((n) => ({
    id: n.id,
    parentId: n.parentId ?? null,
    nodeType: n.nodeType,
    title: n.title,
    status: n.status ?? "outline",
  }));
  const json = JSON.stringify(content);
  return {
    name: "list_chapters",
    content,
    ...(includeSourceBasis && ordered.length
      ? { sourceBasis: ordered.map(treeNodeBasis) }
      : {}),
    summary: `${content.length} nodes (parts/chapters/scenes)`,
    tokensUsed: ctx.countTokens(json),
  };
}

export async function getChapterSummaries(
  ctx: CoreReadContext,
  includeSourceBasis = false,
): Promise<CoreToolResult> {
  const projectId = requireCoreProjectId(ctx);
  const db = ctx.getDb();
  // 現行 schema の node_type は folder／scene／note だけ。folder を章として扱う
  // （MCP の get_chapter_summaries と同じ形）。全階層の folder を tree の読む順（DFS）に並べる。
  const rows = await db
    .select({
      id: treeNodes.id,
      parentId: treeNodes.parentId,
      nodeType: treeNodes.nodeType,
      title: treeNodes.title,
      synopsis: treeNodes.synopsis,
      sortOrder: treeNodes.sortOrder,
      ...(includeSourceBasis && { version: treeNodes.version }),
    })
    .from(treeNodes)
    .where(
      and(
        eq(treeNodes.projectId, projectId),
        inArray(treeNodes.nodeType, ["folder", "scene"]),
        // 自動 soft delete（外部ファイルの消失・重複）の行は除く。listNodes と同じ行単位の規則。
        isNull(treeNodes.archivedAt),
      ),
    );

  const ordered = orderNodesInReadingOrder(rows).map(({ node }) => node);
  const chapters = ordered.filter((n) => n.nodeType === "folder");
  const scenesByParent = new Map<string, typeof ordered>();
  for (const n of ordered) {
    if (n.nodeType !== "scene" || n.parentId === null) continue;
    if ((n.synopsis ?? "").trim() === "") continue;
    const siblings = scenesByParent.get(n.parentId) ?? [];
    siblings.push(n);
    scenesByParent.set(n.parentId, siblings);
  }

  const content = chapters.map((ch) => ({
    id: ch.id,
    title: ch.title,
    scenes: (scenesByParent.get(ch.id) ?? []).map((s) => ({
      id: s.id,
      title: s.title,
      synopsis: s.synopsis ?? "",
    })),
  }));

  const json = JSON.stringify(content);
  return {
    name: "get_chapter_summaries",
    content,
    ...(includeSourceBasis && chapters.length
      ? {
          sourceBasis: chapters.flatMap((chapter) => [
            treeNodeBasis(chapter),
            ...(scenesByParent.get(chapter.id) ?? []).map(treeNodeBasis),
          ]),
        }
      : {}),
    summary: `${chapters.length} chapters with scene summaries`,
    tokensUsed: ctx.countTokens(json),
  };
}

function treeNodeBasis(node: { id: string; version?: number }) {
  if (node.version === undefined) throw new Error("Missing tree node version");
  return {
    sourceKind: "tree_node",
    sourceId: node.id,
    version: String(node.version),
  };
}

export async function getSceneTimelineNeighbors(
  ctx: CoreReadContext,
  params: Record<string, unknown>,
): Promise<CoreToolResult> {
  const sceneId = String(params["sceneId"] ?? "").trim();
  if (!sceneId) {
    return {
      name: "get_scene_timeline_neighbors",
      content: { previous: [], next: [], currentSceneStoryTimeLabel: null },
      summary: "No sceneId provided",
      tokensUsed: 0,
    };
  }

  // XPROJ defense: scope the target lookup to the active project. The neighbor
  // query below already filters by project, but an unscoped target lookup let a
  // foreign sceneId read another project's storyTimeLabel + neighbor titles.
  const projectId = requireCoreProjectId(ctx);
  const db = ctx.getDb();

  const [row] = await db
    .select({
      id: treeNodes.id,
      projectId: treeNodes.projectId,
      storyTimeOrder: treeNodes.storyTimeOrder,
      storyTimeLabel: treeNodes.storyTimeLabel,
      nodeType: treeNodes.nodeType,
      contextMode: treeNodes.contextMode,
    })
    .from(treeNodes)
    .where(
      and(
        eq(treeNodes.id, sceneId),
        eq(treeNodes.projectId, projectId),
        isNull(treeNodes.archivedAt),
      ),
    );
  // AI に見せる節点だけを対象にする。見せない節点は、無い場合と同じ応答になる。
  const target = row && !isNoteHiddenFromAi(row) ? row : undefined;

  if (!target || !target.storyTimeOrder) {
    return {
      name: "get_scene_timeline_neighbors",
      content: {
        previous: [],
        next: [],
        currentSceneStoryTimeLabel: target?.storyTimeLabel ?? null,
      },
      summary: target
        ? "Target scene has no storyTimeOrder set"
        : "Scene not found",
      tokensUsed: 0,
    };
  }

  // 同 project 内の story-time キーを持つシーンだけ拾い、JS で fractional-index 比較。
  // SQL の文字列順は base62 fractional key と一致するため、order by + limit が
  // 使えるが、cmpKeys との挙動差分を避けるため全件読み JS でソート分割する
  // (シーン数 << 数千件と想定)。
  const candidates = await db
    .select({
      id: treeNodes.id,
      title: treeNodes.title,
      synopsis: treeNodes.synopsis,
      storyTimeOrder: treeNodes.storyTimeOrder,
      storyTimeLabel: treeNodes.storyTimeLabel,
    })
    .from(treeNodes)
    .where(
      and(
        eq(treeNodes.projectId, target.projectId),
        eq(treeNodes.nodeType, "scene"),
        isNull(treeNodes.archivedAt),
      ),
    );

  const targetKey = target.storyTimeOrder;
  const previous = candidates
    .filter(
      (n) =>
        n.id !== sceneId &&
        n.storyTimeOrder != null &&
        cmpKeys(n.storyTimeOrder, targetKey) < 0,
    )
    .sort((a, b) =>
      cmpKeys(b.storyTimeOrder as string, a.storyTimeOrder as string),
    )
    .slice(0, 3)
    .map((n) => ({
      id: n.id,
      title: n.title,
      storyTimeLabel: n.storyTimeLabel ?? null,
      synopsis: n.synopsis ?? "",
    }));
  const next = candidates
    .filter(
      (n) =>
        n.id !== sceneId &&
        n.storyTimeOrder != null &&
        cmpKeys(n.storyTimeOrder, targetKey) > 0,
    )
    .sort((a, b) =>
      cmpKeys(a.storyTimeOrder as string, b.storyTimeOrder as string),
    )
    .slice(0, 3)
    .map((n) => ({
      id: n.id,
      title: n.title,
      storyTimeLabel: n.storyTimeLabel ?? null,
      synopsis: n.synopsis ?? "",
    }));

  const content = {
    currentSceneStoryTimeLabel: target.storyTimeLabel ?? null,
    previous,
    next,
  };
  const json = JSON.stringify(content);
  return {
    name: "get_scene_timeline_neighbors",
    content,
    summary: `previous: ${previous.length}, next: ${next.length}`,
    tokensUsed: ctx.countTokens(json),
  };
}

export async function getScene(
  ctx: CoreReadContext,
  params: Record<string, unknown>,
  includeSourceBasis = false,
): Promise<CoreToolResult> {
  const id = String(params["id"] ?? "").trim();
  if (!id)
    return {
      name: "get_scene",
      content: null,
      summary: "No id provided",
      tokensUsed: 0,
    };

  const projectId = requireCoreProjectId(ctx);
  const db = ctx.getDb();

  const fields = {
    id: treeNodes.id,
    title: treeNodes.title,
    nodeType: treeNodes.nodeType,
  };
  const scope = and(
    eq(treeNodes.id, id),
    eq(treeNodes.projectId, projectId),
    isNull(treeNodes.archivedAt),
  );
  // For a durable main read, body and OCC version must come from the same SQLite row.
  // The renderer still goes through its pending editor-write barrier.
  type Node = typeof treeNodes.$inferSelect;
  type Scene = Pick<Node, "id" | "title" | "nodeType"> &
    Partial<Pick<Node, "content" | "version">>;
  const [node]: Scene[] =
    includeSourceBasis && ctx.body.barrier === "none"
      ? await db
          .select({
            ...fields,
            content: treeNodes.content,
            version: treeNodes.version,
          })
          .from(treeNodes)
          .where(and(scope, eq(treeNodes.nodeType, "scene")))
      : await db.select(fields).from(treeNodes).where(scope);

  if (!node || node.nodeType !== "scene") {
    return {
      name: "get_scene",
      content: null,
      summary: "Scene not found",
      tokensUsed: 0,
    };
  }

  const scene =
    includeSourceBasis && node.version === undefined
      ? ((await ctx.body.readSceneWithVersion?.(id)) ?? node)
      : node;
  const rawContent =
    scene.version === undefined
      ? await ctx.body.readSceneBody(id)
      : (scene.content ?? "");
  const names = await readDocMentionNames(ctx, projectId, [rawContent]);
  const markdown = prosemirrorToSceneText(rawContent, names);
  const content = { id, title: scene.title, content: markdown };
  const json = JSON.stringify(content);
  return {
    name: "get_scene",
    content,
    ...(scene.version === undefined
      ? {}
      : {
          sourceBasis: [
            {
              sourceKind: "tree_node",
              sourceId: node.id,
              version: String(scene.version),
            },
          ],
        }),
    summary: `Scene '${scene.title}' (${markdown.length} chars)`,
    tokensUsed: ctx.countTokens(json),
  };
}
