import { SHOW_PAGE } from "@/../electron/shared/chatPageTool";
import { buildPageSummary } from "../page/buildPageSummary";
import { storedPageCall } from "../page/pageMessageText";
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
import { loadAgentToolsSnapshot } from "@/features/chat/agent/toolCatalog";
import { listAllNodes } from "@/features/tree/api";
import { isCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { listFigureExclusions } from "../agent/chatFigureTools";
import { useChatStore } from "../chatStore";
import { parseChatMessageMetadata } from "../chatTypes";
import { buildFigureSummary, compactKey } from "./buildFigureSummary";

export function lastDisplay({
  metadata,
  revise,
}: ReturnType<typeof captureFigureHistory>) {
  for (let i = metadata.length - 1; i >= 0; i--) {
    const calls = parseChatMessageMetadata(metadata[i]).tool_calls;
    if (!Array.isArray(calls)) continue;
    for (let j = calls.length - 1; j >= 0; j--) {
      const call = calls[j];
      const page = storedPageCall(call);
      if (page !== undefined)
        return { page, revise: revise?.row === i && revise.index === j };
      if (
        call &&
        typeof call === "object" &&
        "name" in call &&
        call.name === SHOW_FIGURE &&
        "figure" in call
      )
        return { figure: parseStoredChatFigure(call.figure) };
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
  const tools =
    useChatStore.getState().sessionAgentToolsSnapshot ??
    (await loadAgentToolsSnapshot());
  if (!isCurrent()) return;
  const allowed = (tool: string) =>
    history || !tools || tools.some(({ name }) => name === tool);
  // 使える道具で絞る前に最後の表示を決め、添付できなくても遡らない。
  const display = lastDisplay(
    history ?? captureFigureHistory(sessionId, input.messages),
  );
  if (!display) return;
  const { figure, page } = display;
  if (!figure && !page) return;
  if (figure && (!figureAvailable || !allowed(SHOW_FIGURE))) return;
  if (page && (!pageAvailable || !allowed(SHOW_PAGE))) return;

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
  const readScope = async () =>
    (await listAllNodes(projectId))
      .filter(
        (node) =>
          node.projectId === projectId &&
          (isNoteHiddenFromAi(node) || node.nodeType === "scene"),
      )
      .map(({ id, nodeType, title, aliases, contextMode, archivedAt }) => ({
        id,
        nodeType,
        title,
        aliases,
        contextMode,
        archivedAt,
      }));
  const nodes = await readScope();
  const names: string[] = [];
  function addNames(name: string, aliases: string | null) {
    if (compactKey(name)) names.push(name);
    if (aliases === null) return true;
    if (typeof aliases !== "string") return false;
    const parsed: unknown = JSON.parse(aliases);
    if (!Array.isArray(parsed)) return false;
    for (const alias of parsed) {
      if (typeof alias !== "string") return false;
      if (compactKey(alias)) names.push(alias);
    }
    return true;
  }
  for (const node of nodes) {
    if (
      node.nodeType === "scene" &&
      node.archivedAt === null &&
      node.contextMode === null
    )
      continue;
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
  const summary = figure
    ? buildFigureSummary(figure, { ids: excluded, names }, lang)
    : page &&
      buildPageSummary(
        page,
        display.revise,
        nodes,
        rows,
        excluded,
        names,
        lang,
      );
  if (!summary) return;
  return {
    summary,
    lang,
    canInsert: async () => {
      if (!isCurrent()) return false;
      const latest = await readScope();
      return (
        isCurrent() &&
        !watch.changed() &&
        !watch.unsettled() &&
        JSON.stringify(latest) === JSON.stringify(nodes)
      );
    },
  } as const;
}
