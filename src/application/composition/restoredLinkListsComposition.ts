import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useChatHistoryStore } from "@/features/chat/chatHistoryStore";
import { resolveScopeSessionKey } from "@/features/chat/chatScope";
import { useChatStore } from "@/features/chat/chatStore";
import { useChronicleStore } from "@/features/chronicle/chronicleStore";
import { useSceneCodexPinsStore } from "@/features/codex/sceneCodexPinsStore";
import { encodeDocumentKey } from "@/features/editor/document/documentKey";
import { useEditorStore } from "@/features/editor/editorStore";
import { getEditorDocumentKey } from "@/features/editor/inlineAi/editorDocumentRegistry";
import { useLinearEditorStore } from "@/features/editor/linearEditorStore";
import { listSetups } from "@/features/foreshadow/api";
import {
  reloadForeshadowsAfterCommit,
  useForeshadowStore,
} from "@/features/foreshadow/foreshadowStore";
import { useLabelStore } from "@/features/labels/labelStore";
import { useMapStore } from "@/features/map/mapStore";
import { usePlotThreadStore } from "@/features/plot-threads/plotThreadStore";
import type {
  RestoredForeshadow,
  RestoredLinkListsReloader,
} from "@/features/trash-bin/restoreLinks";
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

async function reloadForeshadowLinks(
  projectId: string,
  isCurrent: () => boolean,
  restored?: RestoredForeshadow,
): Promise<void> {
  const reload = reloadForeshadowsAfterCommit(projectId, isCurrent);
  if (!restored) return reload;
  const { originalId, newId } = restored;
  const [, setups] = await Promise.all([reload, listSetups(newId)]);
  if (!isCurrent()) return;
  const { items } = useForeshadowStore.getState();
  const root = items.find(
    (row) => row.id === newId && row.projectId === projectId,
  );
  if (!root || items.some((row) => row.id === originalId)) return;

  // 番号が使用中で見送られた仕込みや、別の場面の印は動かさない。
  const byScene = new Map<string, Set<string>>();
  for (const row of setups) {
    if (row.foreshadowId !== newId || row.isOrphan) continue;
    if (!byScene.has(row.sceneId)) byScene.set(row.sceneId, new Set());
    byScene.get(row.sceneId)!.add(row.id);
  }
  if (root.payoffSceneId && !byScene.has(root.payoffSceneId)) {
    byScene.set(root.payoffSceneId, new Set());
  }
  const { editor, rightEditor } = useEditorStore.getState();
  const { editorsById } = useLinearEditorStore.getState();
  for (const [id, setupIds] of byScene) {
    const key = encodeDocumentKey({ kind: "tree", storage: "database", id });
    const panes = [editor, rightEditor].filter(
      (pane) => getEditorDocumentKey(pane) === key,
    );
    for (const pane of new Set([...panes, editorsById[id]])) {
      if (!pane || pane.isDestroyed) continue;
      const tr = pane.state.tr;
      tr.doc.descendants((node, pos) => {
        if (!node.isText) return;
        for (const { type, attrs } of node.marks) {
          if (attrs.foreshadowId !== originalId) continue;
          if (
            (type.name === "foreshadowSetup" && setupIds.has(attrs.setupId)) ||
            (type.name === "foreshadowPayoff" && id === root.payoffSceneId)
          ) {
            tr.addMark(
              pos,
              pos + node.nodeSize,
              type.create({
                ...attrs,
                foreshadowId: newId,
                baseVersion: root.version,
              }),
            );
          }
        }
      });
      if (tr.docChanged) {
        pane.view.dispatch(
          tr.setMeta("addToHistory", false).setMeta("preventUpdate", true),
        );
      }
    }
  }
}

export const reloadRestoredLinkLists: RestoredLinkListsReloader = async (
  projectId,
  isCurrent,
  foreshadow,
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
    reloadForeshadowLinks(projectId, isCurrent, foreshadow),
    useLabelStore.getState().load(projectId),
    usePlotThreadStore.getState().load(projectId),
    useSceneCodexPinsStore.getState().loadAllForProject(projectId),
    useTreeStore.getState().loadPinnedCodexIds(),
  ]);
};
