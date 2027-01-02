import type * as chatApi from "@/features/chat/chatApi";
import { classifyStreamEnd } from "../../../electron/shared/chatStreamEnd";
import { cliFailureText } from "@/features/chat/cliFailureText";
import type { ChatMessage } from "@/features/chat/chatTypes";
import {
  parseHandoffMetaComment,
  summariesToSend,
} from "@/features/chat/conversationHistory";
import type { ToolResult } from "@/features/chat/agent/agentTypes";
import { SOURCE_CHAT_MESSAGE_TOOLS } from "@/features/chat/agent/sourceChatMessageTools";
import { isWriteRestrictedByLicense } from "@/features/license/gate";
import { canScheduleQuiescenceMutation } from "@/application/lifecycle/quiescenceLease";
import { ChatTurnPersistenceError } from "./chatTurnPersistence";
import { CLI_INPUT_RETURNED, parseMetadataRecord } from "./chatMessageMetadata";
import { failureWord } from "./agentRunTerminalWord";
import type { AgentRunTurnHooks } from "./agentRunTurnHooks";

export { parseMetadataRecord } from "./chatMessageMetadata";

function markersToSend<
  T extends Pick<ChatMessage, "content"> & { metadata?: string | null },
>(messages: readonly T[]): ReadonlySet<T> {
  const markers = messages
    .filter((row) => "summary_id" in parseMetadataRecord(row.metadata))
    .map((row) => ({
      row,
      summary: row.content,
      generation: parseHandoffMetaComment(row.content).generation ?? 1,
    }))
    .sort((a, b) => a.generation - b.generation);
  return new Set(summariesToSend(markers).map(({ row }) => row));
}

/**
 * 本文のない assistant と、直前に user のない失敗・停止・置換しなかった再生成の
 * 返答を履歴から除く。system の行と要約のマーカー（metadata の `summary_id`）は
 * 交互に数えない。マーカーは、`summariesToSend` が選ぶ物だけを通す。印の無い
 * 既存の行は位置で落とさない。要約は live store から列を作り直すので、
 * `maybeRunSummarization` の戻り値（`isSummarized` で絞る前）に掛ける。
 */
export function sendableHistory<
  T extends Pick<ChatMessage, "role" | "content"> & {
    metadata?: string | null;
  },
>(messages: readonly T[]): T[] {
  const sendable: T[] = [];
  let previousRole: ChatMessage["role"] | null = null;
  const markers = markersToSend(messages);
  for (const message of messages) {
    const metadata = parseMetadataRecord(message.metadata);
    if (message.role === "system") {
      sendable.push(message);
      continue;
    }
    if ("summary_id" in metadata) {
      if (markers.has(message)) sendable.push(message);
      continue;
    }
    // 欄へ返した文は、表示用の仮行ではなく次の送信からだけ渡す。
    if (
      message.role === "user" &&
      metadata.runtime_error === CLI_INPUT_RETURNED
    )
      continue;
    const extraReply =
      previousRole !== "user" &&
      ("runtime_error" in metadata ||
        metadata.stopped === true ||
        metadata.missing_terminal === true ||
        metadata.output_truncated === true ||
        (typeof metadata.stop_reason === "string" &&
          classifyStreamEnd(metadata.stop_reason) !== "normal"));
    const orphan =
      message.role === "assistant" && (!message.content.trim() || extraReply);
    if (!orphan) {
      sendable.push(message);
      previousRole = message.role;
    }
  }
  return sendable;
}

/** 送信の本文に並べる行。要約で畳んだ行の代わりには、要約が入る。 */
export function historyToSend(messages: readonly ChatMessage[]): ChatMessage[] {
  return sendableHistory(messages).filter((message) => !message.isSummarized);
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
  /**
   * 残す返答（置き換えない途中・停止の返答）の時刻。元の返答の後ろに行があれば予約の時の
   * 並びで決めた時刻、無ければ呼ばれた時刻（仕上げの時刻）。
   */
  keptCreatedAt(): string;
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
      /**
       * 置き換えない返答（途中・停止）の時刻。早い予約の行が無いときだけ使い、店の行も
       * この時刻に移す。予約の行があるときは予約の時刻のまま（UPSERT の照合に合わせる）。
       */
      settledAt?: string;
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
  /**
   * 作り直しの回の情報（元の返答を残す可能性がある回。作り直しでない回は null）。
   * `keptCreatedAt` は、元の返答の後ろに行がある時の、残す返答の時刻（予約の時の並びで決めた値）。
   * null なら、残す返答は仕上げの時刻にする（並びの最後に居る行の時刻を、読込みの並べ替えに合わせる）。
   */
  regeneratesReply?: { keptCreatedAt: string | null } | null;
  /** 置き換えない返答の時刻を、店の行にも移す（`persist` の `settledAt`）。 */
  settleStored?: (replyId: string, createdAt: string) => void;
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
  const keptCreatedAt = (): string =>
    deps.regeneratesReply?.keptCreatedAt ?? new Date().toISOString();
  const write = (
    sessionId: string,
    content: string,
    extra: Record<string, unknown>,
    replace: boolean,
    createdAt: string = message.createdAt,
  ) =>
    deps.chatApi.addMessage(sessionId, "assistant", content, {
      ...extra,
      id: message.id,
      createdAt,
      recordTimelapse: false,
      ...(replace ? { replaceReservedAssistant: true } : {}),
      ...(deps.resume ? { requireReservedAssistantCreatedAt: true } : {}),
    });
  const persist: AssistantRowReservation["persist"] = async (
    sessionId,
    content,
    extra,
  ) => {
    const { settledAt, ...saveExtra } = extra;
    const early = reserved || attempted;
    // 作り直しの回で、行が確かに無い（予約の書込みが失敗し、読み直しでも無かった）時は、
    // 置き換えない返答と同じく仕上げの時刻にする。再開は予約の時刻を変えない（requireReservedAssistantCreatedAt）。
    const atSettled =
      !reserved &&
      settledAt !== undefined &&
      deps.resume === undefined &&
      Boolean(deps.regeneratesReply);
    const saved = await write(
      sessionId,
      content,
      deps.resume?.replacePartial
        ? { ...saveExtra, replacePartialAssistant: true }
        : saveExtra,
      early,
      atSettled ? settledAt : message.createdAt,
    );
    if (atSettled) deps.settleStored?.(message.id, settledAt);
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
        // 作り直しの予約の無い失敗の行は、置き換えない返答として仕上げの時刻にする（予約の行は時刻を変えない）。
        ...(reserved || !deps.regeneratesReply
          ? {}
          : { settledAt: keptCreatedAt() }),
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
    keptCreatedAt,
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
 * 作り直しの元の返答を、この回の返答で置き換えるかの判定（保存・画面・次の送信で共通）。
 * 停止と完了の確定で使う。書込み tool の出典の行（予約の行）がある回は、終わり方によらず置き換える（従来どおり）。
 * 予約の無い回は、最後まで普通に答え終わり、本文がある時だけ置き換える
 * （persistAgentTurn は、道具の呼び出しがある回も本文ありとして渡す）。
 * 途中で切れた回・停止した回は元の返答を残す。承認の満了は、本文があれば置き換える。
 * 失敗と放棄の確定は、置き換えを呼ばない（予約があっても元の返答は残る）。
 */
export function replacesOriginalReply(turn: {
  reserved: boolean;
  /** 最後まで普通に答え終わった（上限の後に普通に答えた回も含む）。 */
  normalEnd: boolean;
  /** 本文か道具の呼び出しがある。 */
  hasBody: boolean;
  approvalTimedOut?: boolean;
}): boolean {
  if (turn.reserved) return true;
  if (turn.approvalTimedOut) return turn.hasBody;
  return turn.normalEnd && turn.hasBody;
}

/**
 * 再生成した返答を残せたら、置き換える元の返答を消す（1 回だけ）。
 * `mayReplace` はその時点で書き込んでよいかを返す。消せた行は DB に無いので、消す間に設定などが
 * 替わっていても画面から外す（表示中の会話かは `removeFromView` が確かめる）。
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
      deps.removeFromView(messageId);
    } catch (error) {
      deps.logFailure(error);
      if (mayReplace()) deps.notifyFailure();
    }
  };
}
