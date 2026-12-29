import { and, eq, inArray } from "drizzle-orm";
import { parseChatFigureInput } from "@/../electron/shared/chatFigure";
import { FIGURE_SHOWN, SHOW_FIGURE } from "@/../electron/shared/chatFigureTool";
import {
  getLoadedProjectId,
  getProjectRevision,
} from "@/application/project/currentProjectAuthority";
import { db } from "@/db/client";
import { codexEntries } from "@/db/schema";
import { listCodexIdsClosedForAiWithoutScene } from "@/features/codex/context/codexHiddenAnyPhase";
import {
  listCodexIdsHiddenFromAi,
  listResumeLatestHiddenIds,
} from "@/features/codex/context/codexHiddenFromAi";
import { countTokens } from "../contextBuilder";
import type { ToolResult } from "./agentTypes";

export async function listFigureExclusions(
  projectId: string,
  entryIds: string[],
  sceneId: string | null,
  checkLatest = false,
) {
  const closed = await listCodexIdsClosedForAiWithoutScene({
    projectId,
    entryIds,
  });
  if (!sceneId && !checkLatest) return closed;
  for (let i = 0; i < entryIds.length; i += 500) {
    const chunk = { projectId, entryIds: entryIds.slice(i, i + 500) };
    if (sceneId) {
      const hidden = await listCodexIdsHiddenFromAi({ ...chunk, sceneId });
      for (const id of hidden) closed.add(id);
    }
    if (checkLatest) {
      for (const id of await listResumeLatestHiddenIds(chunk)) closed.add(id);
    }
  }
  return closed;
}

export async function showFigureTool(
  args: Record<string, unknown>,
  {
    projectId,
    currentSceneId,
  }: { projectId: string | null; currentSceneId: string | null },
): Promise<Omit<ToolResult, "toolCallId">> {
  const name = SHOW_FIGURE;
  const fail = (error: string) => ({
    name,
    error,
    summary: error,
    content: null,
    tokensUsed: 0,
  });
  // DB を読む前に形と件数を検査する。仮の名前は記録しない。
  const ids = new Set<string>();
  const checked = parseChatFigureInput(args, (id) => {
    ids.add(id);
    return { id, name: "-" };
  });
  if (!checked.ok) return fail(checked.reason);
  let result = checked;
  if (ids.size) {
    const unavailable = fail("指定された項目を参照できません。");
    const revision = getProjectRevision();
    if (!projectId || getLoadedProjectId() !== projectId) return unavailable;
    const entryIds = [...ids];
    try {
      const rows = await db
        .select({ id: codexEntries.id, name: codexEntries.name })
        .from(codexEntries)
        .where(
          and(
            eq(codexEntries.projectId, projectId),
            inArray(codexEntries.id, entryIds),
          ),
        );
      const closed = await listFigureExclusions(
        projectId,
        entryIds,
        currentSceneId,
      );
      if (getProjectRevision() !== revision || closed.size) return unavailable;
      const entries = new Map(rows.map((row) => [row.id, row]));
      const resolved = parseChatFigureInput(
        args,
        (id) => entries.get(id) ?? null,
      );
      if (!resolved.ok) return fail(resolved.reason);
      result = resolved;
    } catch {
      return unavailable;
    }
  }
  const content = { shown: true, fixes: result.fixes };
  return {
    name,
    content,
    summary: FIGURE_SHOWN,
    tokensUsed: countTokens(JSON.stringify(content)),
    figure: result.figure,
  };
}
