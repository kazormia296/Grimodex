/**
 * 終わっていない削除の控え。次の送信は、削除の結果を確かめてから始める（待ちは store ごと・
 * 会話ごと）。会話の読込み中に消えた行は、読み込んだ一覧からも外す。
 */
import type { ChatMessage } from "@/features/chat/chatTypes";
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

/** `deletion` は、次の送信を始めてよければ true、受け付けないなら false を返す。 */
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
 * いまの会話に終わっていない削除があれば、その待ちを返す。待ちは、送信を始めてよく、
 * 会話も変わっていないときだけ true になる。削除が無ければ null。
 */
export function editDeletionSettled(get: Get): Promise<boolean> | null {
  const sessionId = get().activeSessionId;
  const deletion = sessionId ? pending.get(get)?.get(sessionId) : undefined;
  if (!deletion) return null;
  const at = conversationKey(get());
  return deletion.then((deleted) => deleted && conversationKey(get()) === at);
}

/** 待つ間に始まった削除も待つ。待つ必要がなければ、そのまま同じ順で `run` を呼ぶ。 */
export function afterEditDeletion(
  get: Get,
  run: () => Promise<void>,
): Promise<void> {
  const deletion = editDeletionSettled(get);
  return deletion
    ? deletion.then((ready) =>
        ready ? afterEditDeletion(get, run) : undefined,
      )
    : run();
}

/**
 * 送信の準備の間に始まった削除も待つ。待った時と、準備した履歴の行が一覧に無い時は、ほかの
 * 送信条件が同じなら今の一覧で準備し直す。削除が無い時と、準備が送信を断った時（null）は、
 * `prepare` の結果をそのまま返す。
 */
export function prepareWithSettledRows<
  T extends { readonly capturedMessages: readonly ChatMessage[] },
>(
  get: Get,
  prepare: () => T | null | Promise<T | null>,
  isUnchanged: (prepared: T, before: ChatState) => boolean,
): T | null | Promise<T | null> {
  const before = get();
  const settle = (prepared: T | null): T | null | Promise<T | null> => {
    if (!prepared) return null;
    const again = () =>
      isUnchanged(prepared, before)
        ? prepareWithSettledRows(get, prepare, isUnchanged)
        : null;
    const deletion = editDeletionSettled(get);
    if (deletion) return deletion.then((ready) => (ready ? again() : null));
    const shown = new Set(get().messages.map(({ id }) => id));
    return prepared.capturedMessages.every(({ id }) => shown.has(id))
      ? prepared
      : again();
  };
  const prepared = prepare();
  return prepared instanceof Promise ? prepared.then(settle) : settle(prepared);
}

/** 削除できた行を一覧から外す。待つ間の読込みで一覧に入った分も含める。 */
export function withRowsRemoved(
  current: ChatMessage[],
  deletedIds: ReadonlySet<string>,
): ChatMessage[] {
  if (deletedIds.size === 0) return current;
  const kept = current.filter((row) => !deletedIds.has(row.id));
  return kept.length === current.length ? current : kept;
}

// selectSession は直列。読込みが終わるまでは、空の一覧から外せなかった ID も持つ。
const loadingDeletions = new WeakMap<
  Get,
  { isCurrent: () => boolean; ids: Set<string> }
>();

export function trackDeletionsDuringLoad(get: Get, isCurrent: () => boolean) {
  const ids = new Set<string>();
  loadingDeletions.set(get, { isCurrent, ids });
  return {
    apply: (messages: ChatMessage[]) => withRowsRemoved(messages, ids),
    release: () => loadingDeletions.delete(get),
  };
}

/** 会話の読込み中なら、消えた行の ID を控える。 */
export function noteDeletedDuringLoad(get: Get, ids: Iterable<string>): void {
  const load = loadingDeletions.get(get);
  if (!load?.isCurrent()) return;
  for (const id of ids) load.ids.add(id);
}
