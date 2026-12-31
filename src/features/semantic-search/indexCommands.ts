import { invoke } from "@/lib/tauri";
import {
  getCurrentWorkspaceIdentity,
  isCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";

export interface SemanticIndexAuthority {
  expectedWorkspacePath: string;
  projectId: string;
}

export async function invokeSemanticInference<T>(
  command: string,
  args: Record<string, unknown>,
): Promise<T> {
  const identity = getCurrentWorkspaceIdentity();
  if (!identity) {
    throw new Error(
      "SEMANTIC_WORKSPACE_UNAVAILABLE: no renderer workspace identity",
    );
  }
  const result = await invoke<T>(command, {
    expectedWorkspacePath: identity.path,
    ...args,
  });
  if (!isCurrentWorkspaceIdentity(identity)) {
    throw new Error(
      "SEMANTIC_WORKSPACE_CHANGED: renderer workspace changed during inference",
    );
  }
  return result;
}

/** シーン 1 件をインデックス再構築。戻り値は投入チャンク数 (0 = race/非 scene)。 */
export function semanticIndexScene(
  sceneId: string,
  authority: SemanticIndexAuthority,
): Promise<number> {
  return invoke<number>("semantic_index_scene", { sceneId, ...authority });
}

/** runId は進捗の照合用。起動時だけ補完対象を絞り込む。 */
export function semanticReindexAll(
  projectId: string,
  runId?: string,
  onOpen = false,
): Promise<number> {
  return invokeSemanticInference<number>("semantic_reindex_all", {
    projectId,
    ...(onOpen ? { onOpen } : {}),
    ...(runId ? { runId } : {}),
  });
}

/** Codex エントリ 1 件を index 再構築。戻り値は投入ベクトル数 (0 = race/欠落)。 */
export function codexIndexEntry(
  entryId: string,
  authority: SemanticIndexAuthority,
): Promise<number> {
  return invoke<number>("codex_index_entry", { entryId, ...authority });
}

/** Chronicle event 1 件を index 再構築。戻り値は投入ベクトル数 (0 = race/欠落)。 */
export function eventsIndexEntry(
  eventId: string,
  authority: SemanticIndexAuthority,
): Promise<number> {
  return invoke<number>("events_index_entry", { eventId, ...authority });
}

/** チャットメッセージ 1 件を index 再構築。戻り値は投入ベクトル数 (0 = race/対象外)。 */
export function chatIndexMessage(
  messageId: string,
  authority: SemanticIndexAuthority,
): Promise<number> {
  return invoke<number>("chat_index_message", { messageId, ...authority });
}
