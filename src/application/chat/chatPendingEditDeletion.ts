/**
 * 「編集して送る」の削除の結果待ち。編集した行は先に一覧から外れるので、次の送信は
 * 削除の成功を確かめてから始める。待ちは store ごと・会話ごとに持つ。
 */
import type { ChatState } from "./chatStoreTypes";
import { getCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";

type Get = () => ChatState;

const pending = new WeakMap<Get, Map<string, Promise<boolean>>>();

const conversationKey = (state: ChatState): string =>
  JSON.stringify([
    getCurrentWorkspaceIdentity()?.path,
    state.activeProjectId,
    state.activeSessionId,
    state.chatScope,
    state.scopeAnchorId,
  ]);

/** `deletion` は成功で true、失敗の後始末を終えてから false を返す。 */
export function trackEditDeletion(
  get: Get,
  sessionId: string,
  deletion: Promise<boolean>,
): void {
  const sessions = pending.get(get) ?? new Map<string, Promise<boolean>>();
  pending.set(get, sessions);
  const earlier = sessions.get(sessionId);
  const all = earlier
    ? Promise.all([earlier, deletion]).then(([a, b]) => a && b)
    : deletion;
  sessions.set(sessionId, all);
  void all.then(() => {
    if (sessions.get(sessionId) === all) sessions.delete(sessionId);
  });
}

/**
 * いまの会話に終わっていない削除があれば、その待ちを返す。待ちは、削除が成功して
 * 会話も変わっていないときだけ true になる。削除が無ければ null。
 */
export function editDeletionSettled(get: Get): Promise<boolean> | null {
  const sessionId = get().activeSessionId;
  const deletion = sessionId ? pending.get(get)?.get(sessionId) : undefined;
  if (!deletion) return null;
  const at = conversationKey(get());
  return deletion.then((deleted) => deleted && conversationKey(get()) === at);
}

/** 削除を待つ必要がなければ、そのまま同じ順で `run` を呼ぶ。 */
export function afterEditDeletion(
  get: Get,
  run: () => Promise<void>,
): Promise<void> {
  const deletion = editDeletionSettled(get);
  return deletion
    ? deletion.then((ready) => (ready ? run() : undefined))
    : run();
}
