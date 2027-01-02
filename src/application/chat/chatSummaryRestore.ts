import type { ChatMessage, ChatSummary } from "@/features/chat/chatTypes";
import {
  splitStaleSummaries,
  summaryMarkerId,
} from "@/features/chat/conversationHistory";
import { parseMetadataRecord } from "./chatMessageMetadata";

const isMarker = (row: ChatMessage): boolean =>
  "summary_id" in parseMetadataRecord(row.metadata);

/** 要約で畳んだ行か、要約の印の行があるか。 */
export function hasSummarizedRows(messages: readonly ChatMessage[]): boolean {
  return messages.some((row) => !!row.isSummarized || isMarker(row));
}

type Usable = ReturnType<typeof splitStaleSummaries<ChatSummary>>;

/** 畳んだ行のうち、使ってよい要約の元ではない行か。 */
const isUncovered = ({ kept }: Usable) => {
  const sources = new Set(kept.flatMap((row) => row.sourceMessageIds));
  return (row: ChatMessage) => !!row.isSummarized && !sources.has(row.id);
};

/**
 * 捨てた要約の印の行を外し、どの要約にも入っていない行を要約前に戻す。保存されていない行
 * （別の窓で削除した行）は、戻さずに一覧から外す。元の行数が 0 の要約が残る時は、捨てた要約の
 * 元の行と、保存した印が外れた行だけを戻す。`saved` は保存済みの行で、読んでいない時（null）は
 * 畳んだままにする。変わらない時は同じ配列を返す。
 */
export function restoreSummarizedRows(
  messages: ChatMessage[],
  usable: Usable,
  saved: readonly ChatMessage[] | null,
): ChatMessage[] {
  const { kept, stale } = usable;
  const markers = new Set(kept.map(({ id }) => summaryMarkerId(id)));
  const discarded = new Set(stale.flatMap((row) => row.sourceMessageIds));
  const known = kept.every(({ sourceMsgCount }) => sourceMsgCount > 0);
  const savedRows = new Map(saved?.map((row) => [row.id, row]));
  const uncovered = isUncovered(usable);
  const gone = (row: ChatMessage) =>
    isMarker(row)
      ? !markers.has(row.id)
      : saved !== null && uncovered(row) && !savedRows.has(row.id);
  const restored = (row: ChatMessage) =>
    saved !== null &&
    uncovered(row) &&
    (known || discarded.has(row.id) || !savedRows.get(row.id)?.isSummarized);
  if (!messages.some((row) => gone(row) || restored(row))) return messages;
  return messages
    .filter((row) => !gone(row))
    .map((row) => (restored(row) ? { ...row, isSummarized: 0 } : row));
}

/**
 * 会話の要約を読み、使ってよい要約と、一覧を今の保存に合わせる関数を返す。戻す行がありうる
 * 時だけ、保存済みの行も読む。要約を読めない時は例外にする。
 */
export async function readUsableSummaries(
  repository: {
    listSummaries: (sessionId: string) => Promise<ChatSummary[]>;
    listMessages: (sessionId: string) => Promise<ChatMessage[]>;
  },
  sessionId: string,
  shown: readonly ChatMessage[],
) {
  const usable = splitStaleSummaries(await repository.listSummaries(sessionId));
  const saved = shown.some(isUncovered(usable))
    ? await repository.listMessages(sessionId).catch(() => null)
    : null;
  return {
    ...usable,
    restore: (rows: ChatMessage[]) =>
      restoreSummarizedRows(rows, usable, saved),
  };
}
