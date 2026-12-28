import { SHOW_PAGE } from "@/../electron/shared/chatPageTool";
import { buildPageSummary, lastPage } from "../page/buildPageSummary";
import { parseStoredChatFigure } from "@/../electron/shared/chatFigure";
import { SHOW_FIGURE } from "@/../electron/shared/chatFigureTool";
import {
  captureFigureHistory,
  type ChatContextPreparationInput,
  type ChatContextPreparationSnapshotInput,
} from "@/application/chat/chatContextPreparation";
import { getLoadedProjectId } from "@/application/project/currentProjectAuthority";
import { listCodexContextMetadata } from "@/features/codex/api";
import { createEntryExclusionWatch } from "@/features/codex/context/codexExclusionCheck";
import { isNoteHiddenFromAi } from "@/features/codex/context/codexVisibilityPolicy";
import { fetchProjectContext } from "@/features/project/contextAtoms";
import { listNodes } from "@/features/tree/api";
import { isCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { listFigureExclusions } from "../agent/chatFigureTools";
import { useChatStore } from "../chatStore";
import { parseChatMessageMetadata } from "../chatTypes";
import { buildFigureSummary } from "./buildFigureSummary";

function lastFigure(metadata: readonly string[]) {
  for (let i = metadata.length - 1; i >= 0; i--) {
    const calls = parseChatMessageMetadata(metadata[i]).tool_calls;
    if (!Array.isArray(calls)) continue;
    for (let j = calls.length - 1; j >= 0; j--) {
      const call = calls[j];
      if (
        call &&
        typeof call === "object" &&
        "name" in call &&
        call.name === SHOW_FIGURE &&
        "figure" in call
      )
        return parseStoredChatFigure(call.figure);
    }
  }
  return null;
}

export async function prepareFigureAttachment(
  input: ChatContextPreparationInput,
  history: ChatContextPreparationSnapshotInput["figureHistory"],
  current: () => boolean,
  pageAvailable: boolean,
  figureAvailable: boolean,
) {
  const { projectId, sessionId, workspaceIdentity } = input;
  const isCurrent = () => {
    const { activeSessionId, activeProjectId } = useChatStore.getState();
    return (
      current() &&
      getLoadedProjectId() === projectId &&
      (!activeProjectId || activeProjectId === projectId) &&
      activeSessionId === sessionId &&
      (!workspaceIdentity ||
        isCurrentWorkspaceIdentity({
          path: workspaceIdentity.workspaceKey,
          openRevision: workspaceIdentity.workspaceOpenRevision,
        }))
    );
  };
  if (
    !sessionId ||
    !isCurrent() ||
    (history && history.sessionId !== sessionId)
  )
    return;
  // 再開時はその回より前に限った履歴が直接渡される。
  const tools = useChatStore.getState().sessionAgentToolsSnapshot;
  const allowed = (tool: string) =>
    history || !tools || tools.some(({ name }) => name === tool);
  const source = history ?? captureFigureHistory(sessionId, input.messages);
  const figure =
    figureAvailable && allowed(SHOW_FIGURE)
      ? lastFigure(source.metadata)
      : null;
  const page = pageAvailable && allowed(SHOW_PAGE) ? lastPage(source) : null;
  if (!figure && !page) return;

  const rows = await listCodexContextMetadata(projectId);
  const entryIds = new Set(rows.map(({ id }) => id));
  for (const { codexId } of figure?.nodes ?? [])
    if (codexId !== null) entryIds.add(codexId);
  for (const { kind, id } of page?.refs ?? [])
    if (kind === "codex") entryIds.add(id);
  const ids = [...entryIds];
  const watch = createEntryExclusionWatch(ids);
  if (watch.unsettled() || !isCurrent()) return;
  const excluded = await listFigureExclusions(
    projectId,
    ids,
    input.figureResumeAnchor?.anchorSceneId ?? input.effectiveSceneId,
    input.figureResumeAnchor?.checkLatest,
  );
  if (!isCurrent()) return;
  const nodes = (await listNodes(projectId)).filter(
    (node) => node.projectId === projectId,
  );
  const names: string[] = [];
  function addNames(name: string, aliases: string | null) {
    names.push(name);
    if (aliases === null) return true;
    if (typeof aliases !== "string") return false;
    const parsed: unknown = JSON.parse(aliases);
    if (!Array.isArray(parsed)) return false;
    for (const alias of parsed) {
      if (typeof alias !== "string") return false;
      names.push(alias);
    }
    return true;
  }
  for (const node of nodes) {
    if (!isNoteHiddenFromAi(node)) continue;
    excluded.add(node.id);
    if (!addNames(node.title, node.aliases ?? null)) return;
  }
  for (const { id, name, aliases } of rows) {
    if (excluded.has(id) && !addNames(name, aliases)) return;
  }
  if (!isCurrent()) return;
  const project = await fetchProjectContext(projectId);
  if (!project) return;
  const lang = project.language === "en" ? "en" : "ja";
  const diagram =
    figure && buildFigureSummary(figure, { ids: excluded, names }, lang);
  const document =
    page &&
    buildPageSummary(page, !!source.revise, nodes, rows, excluded, names, lang);
  const summary = [diagram, document].filter(Boolean).join("\n\n");
  if (!summary) return;
  return {
    summary,
    lang,
    canInsert: () => isCurrent() && !watch.changed() && !watch.unsettled(),
  } as const;
}
