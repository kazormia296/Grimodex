import { classifyStreamEnd } from "../../../electron/shared/chatStreamEnd";
import { isTruncatedStopReason } from "./agent/agentTypes";
import type { ChatMessage } from "./chatTypes";

type RowLike = Pick<ChatMessage, "id" | "role" | "content"> & {
  metadata?: string | null;
};

function parseRecord(raw: string | null | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** 既存の印なしの回答は完成扱い。終端不明の本文は単独なら履歴に残す。 */
export function savedAnswerKind(metadata: Record<string, unknown>) {
  const reason = metadata.stop_reason;
  if (
    metadata.stopped === true ||
    metadata.output_truncated === true ||
    metadata.missing_terminal === true
  )
    return "partial";
  if (typeof reason === "string") {
    const end = classifyStreamEnd(reason);
    if (
      end === "abnormal" &&
      reason !== "stopped" &&
      reason !== "missing_terminal" &&
      !isTruncatedStopReason(reason)
    )
      return "failed";
    if (end !== "normal") return "partial";
  }
  return "runtime_error" in metadata ? "partial" : "complete";
}

export function isCompletedAnswer(row: RowLike): boolean {
  if (row.role !== "assistant" || !row.content.trim()) return false;
  const metadata = parseRecord(row.metadata);
  return (
    !("summary_id" in metadata) && savedAnswerKind(metadata) === "complete"
  );
}

function isStoppedOrTruncated(row: RowLike): boolean {
  const metadata = parseRecord(row.metadata);
  return metadata.stopped === true || metadata.output_truncated === true;
}

/**
 * 停止・上限切れだけが並ぶときは、どの回答からでも同じ依頼を再生成できる。
 * 同じ依頼に完成回答があるときは、開き直して途中回答が先に並んでも完成回答を置き換える。
 * 完成回答を越えて、依頼のない失敗・停止の残り行から前の依頼を再送しない。
 */
export function regenerationSourceUser<T extends RowLike>(
  messages: readonly T[],
  assistantMessageId: string,
): T | null {
  const index = messages.findIndex(
    (message) => message.id === assistantMessageId,
  );
  const target = messages[index];
  if (
    target?.role !== "assistant" ||
    "summary_id" in parseRecord(target.metadata)
  )
    return null;
  const complete = isCompletedAnswer(target);
  for (let i = index - 1; i >= 0; i -= 1) {
    const candidate = messages[i]!;
    if (
      candidate.role === "system" ||
      "summary_id" in parseRecord(candidate.metadata)
    ) {
      continue;
    }
    if (candidate.role === "assistant") {
      if (isCompletedAnswer(candidate)) return null;
      if (
        !complete &&
        !(isStoppedOrTruncated(target) && isStoppedOrTruncated(candidate))
      )
        return null;
      continue;
    }
    if (!complete) {
      for (let j = index + 1; j < messages.length; j += 1) {
        const next = messages[j]!;
        if (next.role === "user") break;
        if (isCompletedAnswer(next)) return null;
      }
    }
    return candidate;
  }
  return null;
}

const DISPLAYED_METADATA_LISTS = [
  "tool_calls",
  "thinking_blocks",
  "citations",
  "codex_items",
  "codex_warnings",
] as const;

/**
 * 表示するものが何も無く、かつ「残り行」の印のある assistant の行。本文が空で、tool_calls・
 * thinking_blocks・引用・Codex の項目も無く、metadata が無い（出典用に予約したまま
 * 確定されなかった行）か、停止・失敗の印がある。
 * 正常に完了した空の回答（reasoning が上限で本文なしに終わった等。model・token の
 * meta 行を出す）や要約のマーカーは含めない。生成中かどうかは呼び出し側で判断する。
 */
export function isBlankAssistantRow(message: RowLike): boolean {
  if (message.role !== "assistant" || message.content.trim()) return false;
  const metadata = parseRecord(message.metadata);
  if ("summary_id" in metadata || metadata.stop_reason === "approval_timeout")
    return false;
  const hasDisplayed = DISPLAYED_METADATA_LISTS.some((key) => {
    const value = metadata[key];
    return Array.isArray(value) && value.length > 0;
  });
  if (hasDisplayed) return false;
  return (
    Object.keys(metadata).length === 0 ||
    metadata.stopped === true ||
    "runtime_error" in metadata ||
    (typeof metadata.stop_reason === "string" &&
      metadata.output_truncated !== true &&
      classifyStreamEnd(metadata.stop_reason) !== "normal")
  );
}

/**
 * 一覧に出す行（system と、表示するものが無い assistant 行を除く）。行そのものは消さない
 * （出典の参照先なので、DB にも store にも残す）。生成中は末尾の行を隠さない
 * （agent の経路では、本文が来る前の行が空のまま末尾にある）。
 */
export function visibleChatRows<T extends RowLike>(
  messages: readonly T[],
  isStreaming: boolean,
): T[] {
  const lastId = messages.at(-1)?.id;
  return messages.filter(
    (message) =>
      message.role !== "system" &&
      !(
        isBlankAssistantRow(message) && !(isStreaming && message.id === lastId)
      ),
  );
}
