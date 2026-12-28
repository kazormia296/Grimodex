import { parseStoredChatFigure } from "@/../electron/shared/chatFigure";
import { SHOW_FIGURE } from "@/../electron/shared/chatFigureTool";
import {
  captureFigureHistory,
  type ChatContextPreparationInput,
  type ChatContextPreparationSnapshotInput,
  type PreparedChatContext,
} from "@/application/chat/chatContextPreparation";
import { getLoadedProjectId } from "@/application/project/currentProjectAuthority";
import { listCodexContextMetadata } from "@/features/codex/api";
import { createEntryExclusionWatch } from "@/features/codex/context/codexExclusionCheck";
import { fetchProjectContext } from "@/features/project/contextAtoms";
import { isCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { listFigureExclusions } from "../agent/chatFigureTools";
import { useChatStore } from "../chatStore";
import { parseChatMessageMetadata } from "../chatTypes";
import { countTokens, ensureTokenizer } from "../contextBuilder";
import {
  insertRelationPathBlock,
  relationPathBlock,
} from "../relationPath/insertRelationPathBlock";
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
  if (!history && tools && !tools.some(({ name }) => name === SHOW_FIGURE))
    return;
  const figure = lastFigure(
    (history ?? captureFigureHistory(sessionId, input.messages)).metadata,
  );
  if (!figure) return;

  const rows = await listCodexContextMetadata(projectId);
  const entryIds = new Set(rows.map(({ id }) => id));
  for (const { codexId } of figure.nodes)
    if (codexId !== null) entryIds.add(codexId);
  const ids = [...entryIds];
  const watch = createEntryExclusionWatch(ids);
  if (watch.unsettled() || !isCurrent()) return;
  const excluded = await listFigureExclusions(
    projectId,
    ids,
    input.figureResumeAnchor?.anchorSceneId ?? input.effectiveSceneId,
    input.figureResumeAnchor?.checkLatest,
  );
  const names: string[] = [];
  for (const { id, name, aliases } of rows) {
    if (!excluded.has(id)) continue;
    names.push(name);
    if (aliases === null) continue;
    if (typeof aliases !== "string") return;
    const parsed: unknown = JSON.parse(aliases);
    if (!Array.isArray(parsed)) return;
    for (const alias of parsed) {
      if (typeof alias !== "string") return;
      names.push(alias);
    }
  }
  if (!isCurrent()) return;
  const project = await fetchProjectContext(projectId);
  if (!project) return;
  const lang = project.language === "en" ? "en" : "ja";
  const summary = buildFigureSummary(figure, { ids: excluded, names }, lang);
  if (!summary) return;
  const block = relationPathBlock(summary);
  await ensureTokenizer();
  const tokens = countTokens(block);
  return {
    tokens,
    insert(prepared: PreparedChatContext) {
      if (!isCurrent() || watch.changed() || watch.unsettled()) return prepared;
      return insertRelationPathBlock(prepared, block, tokens, lang);
    },
  };
}
