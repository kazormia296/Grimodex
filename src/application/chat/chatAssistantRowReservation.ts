import type * as chatApi from "@/features/chat/chatApi";
import { savedAnswerKind } from "@/features/chat/chatMessageRows";
import { cliFailureText } from "@/features/chat/cliFailureText";
import type { ChatMessage } from "@/features/chat/chatTypes";
import type { ToolResult } from "@/features/chat/agent/agentTypes";
import { SOURCE_CHAT_MESSAGE_TOOLS } from "@/features/chat/agent/sourceChatMessageTools";
import { isWriteRestrictedByLicense } from "@/features/license/gate";
import { canScheduleQuiescenceMutation } from "@/application/lifecycle/quiescenceLease";
import { ChatTurnPersistenceError } from "./chatTurnPersistence";
import { CLI_INPUT_RETURNED, parseMetadataRecord } from "./chatMessageMetadata";
import { failureWord } from "./agentRunTerminalWord";
import type { AgentRunTurnHooks } from "./agentRunTurnHooks";

export { parseMetadataRecord } from "./chatMessageMetadata";

/**
 * 送信と要約に使う履歴。同じ依頼（次の user まで）に本文のある通常の返答があれば、
 * その前後の途中の返答は送らない。system と要約のマーカーは判定に含めず、そのまま通す。
 * 要約後も通常の返答を判定できるよう、`isSummarized` で絞る前に掛ける。
 */
export function sendableHistory<
  T extends Pick<ChatMessage, "role" | "content"> & {
    metadata?: string | null;
  },
>(messages: readonly T[]): T[] {
  const sendable: (T | null)[] = [];
  const partialIndices: number[] = [];
  let hasAnswer = false;
  let hasRequest = false;
  for (const message of messages) {
    const metadata = parseMetadataRecord(message.metadata);
    // 欄へ返した文は、表示用の仮行ではなく次の送信からだけ渡す。
    if (
      message.role === "user" &&
      metadata.runtime_error === CLI_INPUT_RETURNED
    )
      continue;
    if (message.role === "system" || "summary_id" in metadata) {
      sendable.push(message);
      continue;
    }
    if (message.role === "user") {
      partialIndices.length = 0;
      hasAnswer = false;
      hasRequest = true;
    } else {
      if (!message.content.trim()) continue;
      const kind = savedAnswerKind(metadata);
      if (kind === "failed") continue;
      if (kind === "partial") {
        // 依頼を欠く出典行と、回答の後に残った失敗行は送らない。停止同士は残す。
        if (
          !hasRequest ||
          hasAnswer ||
          ("runtime_error" in metadata && partialIndices.length > 0)
        )
          continue;
        partialIndices.push(sendable.length);
      } else if (!hasAnswer) {
        // 開き直すと再生成した返答が途中の行より後ろに並ぶこともある。
        for (const index of partialIndices) sendable[index] = null;
        hasAnswer = true;
      }
    }
    sendable.push(message);
  }
  return sendable.filter((message) => message !== null);
}

export interface AssistantRowReservation {
  /**
   * 出典に使う書き込み tool なら、実行の直前に行を（まだなら）作る。作れなければ
   * tool の失敗結果を返す（tool は実行しない）。
   */
  before(
    name: string,
    toolCallId: string,
    authorized: boolean,
  ): Promise<ToolResult | null>;
  /** 行を作った後か（作れたか分からないときも true。完了時は UPSERT で書く）。 */
  readonly reserved: boolean;
  /** 本文の断片を控える（turn が current でなくなり store から消えた後の確定に使う）。 */
  observeText(text: string): void;
  /** 完了・停止時の保存。行を作っていれば更新し、無ければ INSERT する。 */
  persist(
    sessionId: string,
    content: string,
    extra: {
      model?: string;
      tokensIn?: number;
      tokensOut?: number;
      metadata?: string;
    },
  ): Promise<ChatMessage>;
  /** 失敗した turn の残り（その時点の内容）で行を確定する。保存の失敗は返さず記録する。 */
  finalizeAfterFailure(
    error: unknown,
    failure: string,
    model: string,
    agentRun?: AgentRunTurnHooks,
  ): Promise<ChatMessage | undefined>;
  /**
   * 確定も失敗の確定もせずに turn を抜けるとき（停止の後に turn が current でない、
   * 完了時に turn の権限を失った等）、行を `stopped` で確定する。行を作っていない、
   * 確定済み、または書いてよくない（`writeGuards`）なら何もしない。
   */
  settleAbandoned(model: string): Promise<void>;
}

export function createAssistantRowReservation(deps: {
  chatApi: Pick<typeof chatApi, "addMessage" | "listMessages">;
  getSessionId: () => string | null;
  message: Pick<ChatMessage, "id" | "createdAt">;
  resume?: {
    alreadyReserved: boolean;
    replacePartial?: boolean;
    persistUnreservedFailure?: () => boolean;
  };
  /** 失敗時の確定に、その時点の assistant の本文を読む。 */
  getMessages: () => readonly Pick<
    ChatMessage,
    "id" | "content" | "metadata"
  >[];
  /** 行を作った後に turn がまだ有効かを確かめる（無効なら投げる）。 */
  assertCurrent: () => void;
  /**
   * turn を抜けた後に、捕まえた workspace／project の DB へまだ書いてよいか（すべて true）。
   * 切り替わった後、license の書込み制限中、quiescence の lease 中は書かない
   * （空の行は sendableHistory が送信から外す）。
   */
  writeGuards: readonly (() => boolean)[];
  onAbandoned?: () => Promise<void> | undefined;
  debugLog: { warn: (scope: string, what: string, detail: string) => void };
  errorDetail: (error: unknown) => string;
}): AssistantRowReservation {
  let pending: Promise<void> | null = null;
  let reserved = deps.resume?.alreadyReserved ?? false;
  // 予約の書込みを一度でも試みたか。試みた後は、行の有無の判定が外れても衝突しない
  // よう、確定は常に UPSERT（未確定の行だけ更新、無ければ INSERT）で書く。
  let attempted = deps.resume !== undefined;
  let finalized = false;
  let observedText = "";
  let abandonmentNotification: Promise<void | undefined> | undefined;
  const { message } = deps;
  const write = (
    sessionId: string,
    content: string,
    extra: Record<string, unknown>,
    replace: boolean,
  ) =>
    deps.chatApi.addMessage(sessionId, "assistant", content, {
      ...extra,
      id: message.id,
      createdAt: message.createdAt,
      recordTimelapse: false,
      ...(replace ? { replaceReservedAssistant: true } : {}),
      ...(deps.resume ? { requireReservedAssistantCreatedAt: true } : {}),
    });
  const persist: AssistantRowReservation["persist"] = async (
    sessionId,
    content,
    extra,
  ) => {
    const saved = await write(
      sessionId,
      content,
      deps.resume?.replacePartial
        ? { ...extra, replacePartialAssistant: true }
        : extra,
      reserved || attempted,
    );
    finalized = true;
    return saved;
  };
  /** 失敗・停止の残り（その時点の内容）で行を確定する。保存の失敗は返さず記録する。 */
  const settle = async (
    model: string,
    marker: Record<string, unknown>,
    allowInsert = false,
  ): Promise<ChatMessage | undefined> => {
    const sessionId = deps.getSessionId();
    if ((!reserved && !allowInsert) || finalized || !sessionId) return;
    const current = deps.getMessages().find((m) => m.id === message.id);
    try {
      return await persist(sessionId, current?.content ?? observedText, {
        ...(model ? { model } : {}),
        // 正規の停止と同じく、tool_calls など store の metadata に印を重ねる。
        metadata: JSON.stringify({
          ...parseMetadataRecord(current?.metadata),
          ...marker,
        }),
      });
    } catch (persistError) {
      deps.debugLog.warn(
        "ChatStore",
        "reserved assistant row",
        deps.errorDetail(persistError),
      );
    }
  };
  return {
    get reserved() {
      return reserved;
    },
    persist,
    async before(name, toolCallId, authorized) {
      const sessionId = deps.getSessionId();
      if (!authorized || !sessionId || !SOURCE_CHAT_MESSAGE_TOOLS.has(name)) {
        return null;
      }
      if (deps.resume?.replacePartial) {
        reserved = true;
        deps.assertCurrent();
        return null;
      }
      attempted = true;
      pending ??= write(sessionId, "", {}, deps.resume !== undefined).then(
        () => {
          reserved = true;
        },
        async (error: unknown) => {
          pending = null;
          // INSERT の後（chat_sessions の UPDATE など）で失敗しても行は残る。
          // 行の有無を読み直し、読めなければ「あるかもしれない」とする（完了時は
          // UPSERT なので、どちらでも同じ id へ書ける）。
          reserved = await deps.chatApi.listMessages(sessionId).then(
            (rows) => rows.some((row) => row.id === message.id),
            () => true,
          );
          throw error;
        },
      );
      try {
        await pending;
      } catch (error) {
        const summary = `assistant message row could not be reserved: ${deps.errorDetail(error)}`;
        return {
          toolCallId,
          name,
          content: null,
          summary,
          tokensUsed: 0,
          error: summary,
        };
      }
      deps.assertCurrent();
      return null;
    },
    observeText(text) {
      observedText += text;
    },
    async finalizeAfterFailure(error, failure, model, agentRun) {
      if (error instanceof ChatTurnPersistenceError) return;
      const saved = await settle(
        model,
        { runtime_error: cliFailureText(failure) ?? failure },
        deps.resume?.persistUnreservedFailure?.(),
      );
      if (agentRun) {
        try {
          await agentRun.closed(failureWord(error));
        } catch {
          // The notification must not affect failure handling.
        }
      }
      return saved;
    },
    async settleAbandoned(model) {
      const settlement = (async () => {
        const writable =
          deps.writeGuards.every((guard) => guard()) &&
          canScheduleQuiescenceMutation() &&
          !isWriteRestrictedByLicense();
        if (writable) await settle(model, { stopped: true });
      })();
      // 期限のない書込みが止まっても、終端通知は送る。
      abandonmentNotification ??= Promise.resolve().then(deps.onAbandoned);
      const [saved, notified] = await Promise.allSettled([
        settlement,
        abandonmentNotification,
      ]);
      if (notified.status === "rejected") throw notified.reason;
      if (saved.status === "rejected") throw saved.reason;
    },
  };
}

/**
 * 再生成した返答を残せたら、置き換える元の返答を消す（1 回だけ）。
 * `mayReplace` はその時点で書き込んでよいかを返す。
 */
export function createAssistantReplacement(deps: {
  replacementMessageId: string | null;
  defaultMayReplace: () => boolean;
  deleteMessage: (messageId: string) => Promise<unknown>;
  removeFromView: (messageId: string) => void;
  logFailure: (error: unknown) => void;
  notifyFailure: () => void;
}): (mayReplace?: () => boolean) => Promise<void> {
  let committed = false;
  return async (mayReplace = deps.defaultMayReplace) => {
    const messageId = deps.replacementMessageId;
    if (!messageId || committed || !mayReplace()) return;
    try {
      await deps.deleteMessage(messageId);
      committed = true;
      if (mayReplace()) deps.removeFromView(messageId);
    } catch (error) {
      deps.logFailure(error);
      if (mayReplace()) deps.notifyFailure();
    }
  };
}
