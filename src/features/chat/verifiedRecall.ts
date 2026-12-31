import { verifySemanticRecall } from "@/features/semantic-search/api";
import { isCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import type { ChatRecallMessage } from "./chatRecall";
import type { SemanticRecallChunk } from "./semanticRecall";
import type { BuildSystemPromptInput } from "./contextBuilder";

/** 再順位付け・メンション解決などの待ち時間に編集された候補は注入しない。 */
export async function verifiedRecall(
  projectId: string,
  workspace:
    | { workspaceKey: string; workspaceOpenRevision: number }
    | null
    | undefined,
  scenes: SemanticRecallChunk[],
  messages: ChatRecallMessage[],
): Promise<Pick<BuildSystemPromptInput, "semanticRecall" | "chatRecall">> {
  if (!workspace || (!scenes.length && !messages.length)) return {};
  const identity = {
    path: workspace.workspaceKey,
    openRevision: workspace.workspaceOpenRevision,
  };
  if (!isCurrentWorkspaceIdentity(identity)) return {};
  const keys = scenes.flatMap(({ indexKey, sceneId }) =>
    indexKey?.sceneId === sceneId ? [indexKey] : [],
  );
  const chat = messages.flatMap(({ messageId, sessionId, contentHash }) =>
    contentHash ? [{ messageId, sessionId, contentHash }] : [],
  );
  if (!keys.length && !chat.length) return {};
  try {
    const current = await verifySemanticRecall(projectId, keys, chat);
    if (!isCurrentWorkspaceIdentity(identity)) return {};
    const semanticRecall = scenes
      .filter(
        ({ sceneId, indexKey }) =>
          indexKey?.sceneId === sceneId && current.sceneIds.includes(sceneId),
      )
      .map(({ sceneTitle, chunkText }) => ({ sceneTitle, chunkText }));
    const chatRecall = messages
      .filter(
        ({ messageId, contentHash }) =>
          contentHash && current.messageIds.includes(messageId),
      )
      .map(({ label, text }) => ({ label, text }));
    return {
      semanticRecall: semanticRecall.length ? semanticRecall : undefined,
      chatRecall: chatRecall.length ? chatRecall : undefined,
    };
  } catch {
    // 本文が読めなくても、任意の文脈を省いて本来の送信は続ける。
    return {};
  }
}
