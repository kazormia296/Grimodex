import { and, eq, isNull } from "drizzle-orm";

import { AgentToolGuidanceError } from "../../agentToolFailure.js";
import type { CoreReadContext, CoreReadDb } from "../../mastraRead/ports.js";
import { foreshadows, foreshadowSetups, treeNodes } from "../db/schema.js";
import {
  foreshadowsForListFromWire,
  openForeshadowsFromWire,
} from "../features/foreshadow/readRows.js";
import { isNoteHiddenFromAi } from "../features/codex/context/codexVisibilityPolicy.js";
import { requireCoreProjectId } from "./readContext.js";
import type { CoreToolResult } from "./toolResult.js";
import { readMentionText } from "./searchHelpers.js";
import { replaceMentionSpansInHtml } from "../lib/codexMentionSpans.js";

async function intentReader(
  ctx: CoreReadContext,
  projectId: string,
  rows: readonly { intent: string | null }[],
) {
  const mentionText = await readMentionText(
    ctx,
    projectId,
    rows.map((r) => r.intent ?? ""),
  );
  return (intent: string | null) =>
    replaceMentionSpansInHtml(intent ?? "", mentionText, {
      dropSemanticLinks: true,
    });
}

/**
 * The foreshadow tools of the shared core (Mastra migration MP-4b, PR-5b):
 * `list_open_foreshadows` and `get_foreshadow_detail`. The SQL, the order of the
 * statements, the strings and the key order of every result are those of the
 * renderer's executors they were moved from (the PR-0 golden fixes them).
 *
 * Each tool checks its arguments first (an empty id is answered before the
 * project is looked at), then takes the project once (`requireCoreProjectId`),
 * then reads. The renderer's thin layer turns the empty-project throw back into
 * its `No active project` result.
 *
 * The tools differ in scope and detail: `list_open_foreshadows` returns the
 * project's open rows, while `get_foreshadow_detail` returns one project's
 * full foreshadow by id, including its `notes`.
 */

export interface ForeshadowPlacement {
  readonly isOrphan: boolean | null;
  readonly nodeProjectId: string | null;
  readonly archivedAt: string | null;
  readonly nodeType: string | null;
  readonly contextMode: string | null;
}

export function isForeshadowHiddenFromAi(
  placements: readonly ForeshadowPlacement[],
  projectId: string,
): boolean {
  let excluded = false;
  for (const placement of placements) {
    // LEFT JOIN: is_orphan は NOT NULL。ここでの null は仕掛けがない伏線。
    if (placement.isOrphan === null) continue;
    if (placement.nodeType === null || isNoteHiddenFromAi(placement)) {
      excluded = true;
    } else if (
      !placement.isOrphan &&
      placement.archivedAt === null &&
      placement.nodeProjectId === projectId
    ) {
      return false;
    }
  }
  return excluded;
}

export async function readAiVisibleForeshadowIds(
  db: CoreReadDb,
  projectId: string,
  foreshadowId?: string,
): Promise<ReadonlySet<string>> {
  const inProject = eq(foreshadows.projectId, projectId);
  const rows = await db
    .select({
      foreshadowId: foreshadows.id,
      isOrphan: foreshadowSetups.isOrphan,
      nodeProjectId: treeNodes.projectId,
      archivedAt: treeNodes.archivedAt,
      nodeType: treeNodes.nodeType,
      contextMode: treeNodes.contextMode,
    })
    .from(foreshadows)
    .leftJoin(
      foreshadowSetups,
      eq(foreshadowSetups.foreshadowId, foreshadows.id),
    )
    .leftJoin(treeNodes, eq(foreshadowSetups.sceneId, treeNodes.id))
    .where(
      foreshadowId === undefined
        ? inProject
        : and(inProject, eq(foreshadows.id, foreshadowId)),
    );
  const placements = new Map<string, ForeshadowPlacement[]>();
  for (const row of rows) {
    const list = placements.get(row.foreshadowId);
    if (list) list.push(row);
    else placements.set(row.foreshadowId, [row]);
  }
  const visible = new Set<string>();
  for (const [id, list] of placements) {
    if (!isForeshadowHiddenFromAi(list, projectId)) visible.add(id);
  }
  return visible;
}

const foreshadowNotFound = (): CoreToolResult => ({
  name: "get_foreshadow_detail",
  content: null,
  summary: "Foreshadow not found",
  tokensUsed: 0,
});

/**
 * The foreshadows of the project are fetched by `native.foreshadowOpen` for
 * open rows or `native.foreshadowListWithLabels` when settled rows are requested,
 * then built here from their wires. Only the open read is already AI-scoped.
 */
export async function listOpenForeshadows(
  ctx: CoreReadContext,
  params: Record<string, unknown> = {},
): Promise<CoreToolResult> {
  // An absent or undefined value is omission; any other non-boolean is rejected.
  if (
    params["includeSettled"] !== undefined &&
    typeof params["includeSettled"] !== "boolean"
  ) {
    throw new AgentToolGuidanceError("includeSettled must be a boolean");
  }
  const projectId = requireCoreProjectId(ctx);
  if (params["includeSettled"] === true) {
    const all = foreshadowsForListFromWire(
      await ctx.native.foreshadowListWithLabels({ projectId }),
    );
    const visible = await readAiVisibleForeshadowIds(ctx.getDb(), projectId);
    const rows = all.filter((row) => visible.has(row.id));
    const readIntent = await intentReader(ctx, projectId, rows);
    const content = rows.map(
      ({ id, title, intent, loadBearing, setupCount, settled }) => {
        const row = {
          id,
          title,
          intent: readIntent(intent),
          loadBearing,
          setupCount,
        };
        return settled ? { ...row, settled: true } : row;
      },
    );
    const json = JSON.stringify(content);
    const settledCount = rows.filter((row) => row.settled).length;
    return {
      name: "list_open_foreshadows",
      content,
      summary:
        content.length + " foreshadowing items (" + settledCount + " settled)",
      tokensUsed: ctx.countTokens(json),
    };
  }

  const rows = openForeshadowsFromWire(
    await ctx.native.foreshadowOpen({ projectId }),
  );
  const readIntent = await intentReader(ctx, projectId, rows);
  const content = rows.map((r) => ({
    id: r.id,
    title: r.title,
    intent: readIntent(r.intent),
    loadBearing: r.loadBearing,
    setupCount: r.setupCount,
  }));
  const json = JSON.stringify(content);
  return {
    name: "list_open_foreshadows",
    content,
    summary: `${content.length} open foreshadowing items`,
    tokensUsed: ctx.countTokens(json),
  };
}

export async function getForeshadowDetail(
  ctx: CoreReadContext,
  params: Record<string, unknown>,
): Promise<CoreToolResult> {
  const id = String(params["id"] ?? "").trim();
  if (!id) {
    return {
      name: "get_foreshadow_detail",
      content: null,
      summary: "No id provided",
      tokensUsed: 0,
    };
  }

  // XPROJ defense: scope the read-by-id to the active project. Without this,
  // an injected agent could pass another project's foreshadow UUID and read its
  // (secret) plot intent/notes/setups. This is the only project condition of
  // the tool: the setups and the payoff scene below are reached from a
  // foreshadow that is already the project's.
  const projectId = requireCoreProjectId(ctx);
  const db = ctx.getDb();

  const [fs] = await db
    .select()
    .from(foreshadows)
    .where(and(eq(foreshadows.id, id), eq(foreshadows.projectId, projectId)));
  if (!fs) return foreshadowNotFound();

  // Setups + scene title (innerJoin); an orphan is a field of its own. A setup on
  // an archived scene (archived automatically when an external Markdown file
  // disappears or is duplicated) is left out, like the links of get_thread_scenes:
  // its scene id is not handed to the model, which would only get "Scene not
  // found" from get_scene. The count in the summary is the count after that.
  const setups = await db
    .select({
      sceneId: foreshadowSetups.sceneId,
      kind: foreshadowSetups.kind,
      strength: foreshadowSetups.strength,
      aiStrength: foreshadowSetups.aiStrength,
      attribution: foreshadowSetups.attribution,
      aiRationale: foreshadowSetups.aiRationale,
      isOrphan: foreshadowSetups.isOrphan,
      sceneTitle: treeNodes.title,
      nodeType: treeNodes.nodeType,
      contextMode: treeNodes.contextMode,
    })
    .from(foreshadowSetups)
    .innerJoin(treeNodes, eq(foreshadowSetups.sceneId, treeNodes.id))
    .where(
      and(eq(foreshadowSetups.foreshadowId, id), isNull(treeNodes.archivedAt)),
    );

  const setupRows = setups.filter((row) => !isNoteHiddenFromAi(row));

  // The title of the payoff scene (null when there is no `payoffSceneId`). A payoff
  // scene that is archived is null, the same as when there is no row: its id is not
  // handed to the model either (see the setups above). The summary below follows it
  // (planned -> unset), and `payoffConfirmed` is left as it is.
  let payoffScene: { id: string; title: string } | null = null;
  if (fs.payoffSceneId) {
    const [row] = await db
      .select({
        id: treeNodes.id,
        title: treeNodes.title,
        nodeType: treeNodes.nodeType,
        contextMode: treeNodes.contextMode,
      })
      .from(treeNodes)
      .where(
        and(eq(treeNodes.id, fs.payoffSceneId), isNull(treeNodes.archivedAt)),
      );
    if (row && !isNoteHiddenFromAi(row))
      payoffScene = { id: row.id, title: row.title };
  }

  if (!(await readAiVisibleForeshadowIds(db, projectId, fs.id)).has(fs.id)) {
    return foreshadowNotFound();
  }
  const readIntent = await intentReader(ctx, projectId, [fs]);
  const content = {
    id: fs.id,
    title: fs.title,
    intent: readIntent(fs.intent),
    notes: fs.notes ?? "",
    loadBearing: fs.loadBearing,
    payoffConfirmed: fs.payoffConfirmed,
    abandoned: fs.abandoned,
    payoffScene,
    setups: setupRows.map((s) => ({
      sceneId: s.sceneId,
      sceneTitle: s.sceneTitle,
      kind: s.kind,
      // Show the AI's rating when there is no human one (a reference value).
      strength: s.strength ?? s.aiStrength ?? null,
      attribution: s.attribution,
      aiRationale: s.aiRationale ?? "",
      isOrphan: s.isOrphan,
    })),
  };
  const json = JSON.stringify(content);
  return {
    name: "get_foreshadow_detail",
    content,
    summary: `${fs.title}: ${setupRows.length} setup(s), payoff ${
      fs.payoffConfirmed ? "confirmed" : payoffScene ? "planned" : "unset"
    }`,
    tokensUsed: ctx.countTokens(json),
  };
}
