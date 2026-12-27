// 送信のうち関係の道の添付に関わる部分：試行ごとの準備、最初の送信で作る
// session への控えの結び付け、知らせ済みの読み取り失敗の判定。
import { resolveScopeSessionKey } from "@/features/chat/chatScope";
import { CodexContextReadError } from "@/features/chat/context/codexContextReadError";
import {
  beginRelationPathSend,
  capturePendingRelationPathBinding,
} from "./chatContextPreparation";
import type { ChatTurnStorePorts } from "./chatStoreActionPorts";
import type { createSessionForCurrentRuntime } from "./chatStoreSupport";
import type { ChatState } from "./chatStoreTypes";
import type { ChatTurnPreflightResult } from "./chatTurnPreflight";

type Send = ChatState["sendMessage"];

export function withRelationPathPreparation(
  send: (
    ...args: [
      ...Parameters<Send>,
      begin?: () => ReturnType<typeof beginRelationPathSend>,
    ]
  ) => Promise<void>,
): Send {
  return (content, instruction, options) => {
    const path = options?.relationPath;
    if (!path) return send(content, instruction, options);
    // seed と再送の札で共有する記録は試行ごとに作り、前の準備の印は引き継がない。
    const retry = (options._rateLimitRetry ?? 0) >= 1;
    const attempt = retry ? { ...options._pathSend, token: undefined } : {};
    let preparation: ReturnType<typeof beginRelationPathSend>;
    const finish = () => {
      preparation?.finish();
      preparation = undefined;
    };
    return send(
      content,
      instruction,
      {
        ...options,
        _pathSend: attempt,
        _onAccepted: () => {
          preparation?.accept();
          finish();
          options._onAccepted?.();
        },
      },
      () => {
        if (retry && options._pathSend?.preparedId !== path.id) return;
        return (preparation = beginRelationPathSend(path.id, attempt));
      },
    ).finally(finish);
  };
}

/**
 * 最初の送信で session を作り始める。除外の控えは作成を待つ前に取り、
 * adopt は呼び手が作成結果を確かめた後に呼ぶ。
 */
export function beginTurnSessionCreation(
  ports: Pick<ChatTurnStorePorts, "set"> & {
    createSessionForCurrentRuntime: typeof createSessionForCurrentRuntime;
  },
  turn: ChatTurnPreflightResult,
  relationPath: boolean,
  pathSend: ReturnType<typeof beginRelationPathSend>,
) {
  const {
    turnWorkspaceIdentity,
    turnProjectId,
    chatScope,
    activeSceneId,
    effectiveSceneId,
    scopeAnchorId,
  } = turn;
  const { nodeId, codexAnchorId, snippetAnchorId } = resolveScopeSessionKey(
    chatScope,
    effectiveSceneId,
    scopeAnchorId,
  );
  const bindCreatedSession = relationPath
    ? pathSend?.bindCreatedSession
    : capturePendingRelationPathBinding();
  const created = ports.createSessionForCurrentRuntime(
    turnProjectId,
    "New session",
    nodeId === null ? undefined : nodeId,
    codexAnchorId,
    snippetAnchorId,
  );
  return {
    created,
    adopt(session: Awaited<typeof created>): void {
      if (turnWorkspaceIdentity)
        bindCreatedSession?.(session.id, {
          workspacePath: turnWorkspaceIdentity.path,
          workspaceOpenRevision: turnWorkspaceIdentity.openRevision,
          projectId: turnProjectId,
          chatScope,
          activeSceneId,
          scopeAnchorId,
          sessionId: null,
        });
      ports.set((state) => ({
        sessions: [session, ...state.sessions],
        activeSessionId: session.id,
        messages: state.messages.map((m) => ({
          ...m,
          sessionId: session.id,
        })),
      }));
    },
  };
}

/** Codex の読み取り失敗で、知らせを出し終えているもの。 */
export function isNotifiedCodexReadError(error: unknown): boolean {
  return error instanceof CodexContextReadError && Boolean(error.notified);
}
