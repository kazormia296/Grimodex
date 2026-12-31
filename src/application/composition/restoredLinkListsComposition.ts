import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useChatHistoryStore } from "@/features/chat/chatHistoryStore";
import { resolveScopeSessionKey } from "@/features/chat/chatScope";
import { useChatStore } from "@/features/chat/chatStore";
import { useChronicleStore } from "@/features/chronicle/chronicleStore";
import { useSceneCodexPinsStore } from "@/features/codex/sceneCodexPinsStore";
import { reloadForeshadowsAfterCommit } from "@/features/foreshadow/foreshadowStore";
import { useLabelStore } from "@/features/labels/labelStore";
import { useMapStore } from "@/features/map/mapStore";
import { usePlotThreadStore } from "@/features/plot-threads/plotThreadStore";
import type { RestoredLinkListsReloader } from "@/features/trash-bin/restoreLinks";
import { useTreeStore } from "@/features/tree/treeStore";

export async function reloadRestoredChatLinks(
  projectId: string,
): Promise<void> {
  const chat = useChatStore.getState();
  if ((chat.activeProjectId ?? getCurrentProjectId()) !== projectId) return;
  useChatStore.setState({ pinsVersion: chat.pinsVersion + 1 });
  // 生成中の会話は useChatSessionLifecycle が返事の保存後に読み直す。
  if (chat.isStreaming) return;
  const { nodeId, codexAnchorId, snippetAnchorId } = resolveScopeSessionKey(
    chat.chatScope,
    chat.activeSceneId,
    chat.scopeAnchorId,
  );
  if (nodeId === undefined && !codexAnchorId && !snippetAnchorId) return;
  await chat.loadSessions(nodeId, codexAnchorId, snippetAnchorId);
}

export const reloadRestoredLinkLists: RestoredLinkListsReloader = async (
  projectId,
  isCurrent,
) => {
  useChronicleStore.getState().bumpRevision();
  useMapStore.getState().bumpBoardDataVersion();
  const chatHistory = useChatHistoryStore.getState();
  await Promise.all([
    reloadRestoredChatLinks(projectId),
    chatHistory.isLoading
      ? chatHistory.loadSessions(projectId).then(() => {
          if (isCurrent()) return chatHistory.loadSessions(projectId);
        })
      : chatHistory.loadSessions(projectId),
    reloadForeshadowsAfterCommit(projectId, isCurrent),
    useLabelStore.getState().load(projectId),
    usePlotThreadStore.getState().load(projectId),
    useSceneCodexPinsStore.getState().loadAllForProject(projectId),
    useTreeStore.getState().loadPinnedCodexIds(),
  ]);
};
