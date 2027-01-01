/**
 * 送り直しと再生成が、元の user 行（id・createdAt・metadata・位置）を使い続けるための口。
 * 呼び手は `_sourceUserMessage` に元の行を渡す。
 */
import type * as chatApi from "@/features/chat/chatApi";
import type { ChatMessage } from "@/features/chat/chatTypes";
import { parseMetadataRecord } from "./chatMessageMetadata";
import type { ChatStoreSet } from "./chatStoreActionPorts";
import type { TurnControl } from "@/features/chat/turn/turnCoordinator";

export function holdAgentRows(
  control: Pick<TurnControl, "sessionId" | "rows">,
  user: ChatMessage,
  assistant: ChatMessage,
  set: ChatStoreSet,
) {
  const sessionId = control.sessionId!;
  const rows = {
    user: { ...user, sessionId },
    assistant: { ...assistant, sessionId },
  };
  control.rows = rows;
  return {
    rows,
    getMessages: () => [rows.user, rows.assistant],
    update(patch: Partial<ChatMessage>) {
      rows.assistant = { ...rows.assistant, ...patch };
      set((state) =>
        state.activeSessionId !== sessionId
          ? state
          : {
              messages: state.messages.map((row) =>
                row.id === assistant.id ? rows.assistant : row,
              ),
            },
      );
    },
  };
}

/** 予約済みの空行も同じ ID で置き換え、再開時は後続の発言を後ろに保つ。 */
export function overlayAgentRows(
  messages: ChatMessage[],
  rows: NonNullable<TurnControl["rows"]>,
): ChatMessage[] {
  return [
    ...messages.filter(
      ({ id }) => id !== rows.user.id && id !== rows.assistant.id,
    ),
    rows.user,
    rows.assistant,
  ].sort((a, b) =>
    a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0,
  );
}

export function removeTurnRows(
  set: ChatStoreSet,
  user: ChatMessage,
  assistantId: string,
  keepCapturedHuman: boolean,
  reusesUserRow: boolean,
) {
  set((state) => {
    const messages = state.messages.filter(
      (message) =>
        message.id !== assistantId &&
        (keepCapturedHuman || reusesUserRow || message.id !== user.id),
    );
    if (
      keepCapturedHuman &&
      !messages.some((message) => message.id === user.id)
    )
      messages.push(user);
    return {
      messages,
      streamingDraft:
        state.streamingDraft?.messageId === assistantId
          ? null
          : state.streamingDraft,
    };
  });
}

export type SourceUserRow = Pick<ChatMessage, "id" | "createdAt" | "metadata">;

/** 一覧に回の user 行と返答の行を足す。元の user 行が一覧にあれば足さない。 */
export function withTurnRows(
  rows: readonly ChatMessage[],
  userMsg: ChatMessage,
  assistantMsg: ChatMessage,
): ChatMessage[] {
  return rows.some((row) => row.id === userMsg.id)
    ? [...rows, assistantMsg]
    : [...rows, userMsg, assistantMsg];
}

/**
 * 回の保存に使う口。元の行がある回の user 行は、DB にあれば書かない。
 * 無いとき（ほかの窓の削除など）だけ、同じ id・createdAt・metadata で作る。
 */
export function userRowApi(
  api: typeof chatApi,
  userMsg: ChatMessage,
  source: SourceUserRow | undefined,
): typeof chatApi {
  if (!source) return api;
  return {
    ...api,
    addMessage: async (sessionId, role, content, extra) => {
      if (extra?.id !== userMsg.id) {
        return api.addMessage(sessionId, role, content, extra);
      }
      const rows = await api.listMessages(sessionId);
      return (
        rows.find((row) => row.id === userMsg.id) ??
        api.addMessage(sessionId, role, content, {
          ...extra,
          metadata: userMsg.metadata ?? extra.metadata,
          // 呼び手は記録を予約していないので、行を作るときにここで記録する。
          recordTimelapse: true,
        })
      );
    },
  };
}

/** user 行に残す `@シーン名` の控え。 */
export function mentionedScenesMetadata(options?: {
  mentionedSceneIds?: string[];
}): string | undefined {
  return options?.mentionedSceneIds && options.mentionedSceneIds.length > 0
    ? JSON.stringify({ mentioned_scene_ids: options.mentionedSceneIds })
    : undefined;
}

/** 自動の送り直しの指定。保存済みの user 行は、送り直しでも使い続ける。 */
export function retryOptions<T extends object>(
  options: T | undefined,
  userMsg: ChatMessage,
  saved: boolean,
): T | undefined {
  return saved
    ? ({ ...options, _sourceUserMessage: userMsg } as unknown as T)
    : options;
}

/**
 * 失敗した回の返答の行の metadata。Codex App の回と、元の user 行を使う回に付ける
 * （それ以外は null）。`runtime_error` の行は、直前が user でなければ送る履歴に入らない。
 */
function failedReplyMetadata(
  transport: string,
  reusesUserRow: boolean,
  message: string,
  codex: { threadId?: string; turnId?: string } = {},
): string | null {
  const isCodex = transport === "codex-app-server";
  if (!isCodex && !reusesUserRow) return null;
  return JSON.stringify({
    ...(isCodex ? { runtime: "codex-app-server" } : {}),
    runtime_error: message,
    ...(codex.threadId ? { codex_thread_id: codex.threadId } : {}),
    ...(codex.turnId ? { codex_turn_id: codex.turnId } : {}),
  });
}

/**
 * 画面に残る途中の返答へ `failedReplyMetadata` の印を重ねる（`tool_calls` などは残す）。
 * 印があれば、次の再生成や送信でこの返答だけが依頼文なしで AI に届くことはない。
 */
export function markFailedReply(
  set: ChatStoreSet,
  replyId: string,
  ...failure: Parameters<typeof failedReplyMetadata>
): void {
  const marker = failedReplyMetadata(...failure);
  if (!marker) return;
  set((s) => ({
    messages: s.messages.map((item) =>
      item.id === replyId
        ? {
            ...item,
            metadata: JSON.stringify({
              ...parseMetadataRecord(item.metadata),
              ...parseMetadataRecord(marker),
            }),
          }
        : item,
    ),
  }));
}

/** 置き換えた返答の位置へ、新しい返答の行を移す。 */
export function replaceReplyRow(
  rows: readonly ChatMessage[],
  replacedId: string,
  replyId: string,
): ChatMessage[] {
  const reply = rows.find((row) => row.id === replyId);
  return rows.flatMap((row) => {
    if (row.id === replacedId) return reply ? [reply] : [];
    return row === reply && rows.some((other) => other.id === replacedId)
      ? []
      : [row];
  });
}

/**
 * 置き換えない返答（途中で切れた・停止した）の時刻を仕上げの時刻にし、並びの最後へ移す。
 * 画面の並びを、読み直した後の並び（createdAt 順）と同じにするため。
 */
export function settleReplyRow(
  rows: readonly ChatMessage[],
  replyId: string,
  createdAt: string,
): ChatMessage[] {
  const row = rows.find((item) => item.id === replyId);
  if (!row) return [...rows];
  return [...rows.filter((item) => item.id !== replyId), { ...row, createdAt }];
}

/**
 * 置き換える返答の createdAt。読込みの順でも元の返答の位置になるように、元の返答の
 * 直後の時刻にする。後ろに行が無い（末尾の返答）なら null（今の時刻）。
 * 後ろの行は元の返答の後で AI の応答を待つ間に作られるので、通常は 1ms より後になる。
 * 同じ時刻の行の並びは保証しない（時刻を分けて作る）。
 */
export function replacementCreatedAt(
  rows: readonly ChatMessage[],
  replacedId: string | null,
): string | null {
  const index = rows.findIndex((row) => row.id === replacedId);
  if (index === -1) return null;
  if (index === rows.length - 1) return null;
  const at = Date.parse(rows[index]!.createdAt);
  return Number.isFinite(at) ? new Date(at + 1).toISOString() : null;
}
