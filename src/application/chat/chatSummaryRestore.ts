import type { ChatMessage, ChatSummary } from "@/features/chat/chatTypes";
import {
  inheritsEarlierSummaries,
  splitStaleSummaries,
  summaryMarkerId,
} from "@/features/chat/conversationHistory";
import { debugLog } from "@/lib/debugLog";
import { parseMetadataRecord } from "./chatMessageMetadata";

const isSummaryMarker = (row: ChatMessage): boolean =>
  "summary_id" in parseMetadataRecord(row.metadata);

/** 要約で畳んだ行か、要約の印の行があるか。 */
export function hasSummarizedRows(messages: readonly ChatMessage[]): boolean {
  return messages.some((row) => !!row.isSummarized || isSummaryMarker(row));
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
    isSummaryMarker(row)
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

interface SummaryRepository {
  listSummaries: (sessionId: string) => Promise<ChatSummary[]>;
  listMessages: (sessionId: string) => Promise<ChatMessage[]>;
}

/**
 * 会話の要約を読み、使ってよい要約と、一覧を今の保存に合わせる関数を返す。戻す行がありうる
 * 時だけ、保存済みの行も読む。要約を読めない時は例外にする。
 */
export async function readUsableSummaries(
  repository: SummaryRepository,
  sessionId: string,
  shown: readonly ChatMessage[],
) {
  const usable = splitStaleSummaries(await repository.listSummaries(sessionId));
  const saved = shown.some(isUncovered(usable))
    ? await repository.listMessages(sessionId).catch(() => null)
    : null;
  return {
    ...usable,
    saved,
    restore: (rows: ChatMessage[]) =>
      restoreSummarizedRows(rows, usable, saved),
  };
}

/**
 * 一覧にある要約の行だけで、畳んだ行の内容を全部送れるか。要約の行は元の行の直後に入るので、最後の
 * 要約の行より後ろで畳んだ行は入っていない。別の窓で元の行が削除された要約も使わない。
 */
function markersCoverFoldedRows(
  shown: readonly ChatMessage[],
  saved: readonly ChatMessage[] | null,
): boolean {
  const last = shown.map(isSummaryMarker).lastIndexOf(true);
  const savedIds = new Set((saved ?? shown).map(({ id }) => id));
  return (
    shown.some(
      (row) => isSummaryMarker(row) && inheritsEarlierSummaries(row.content),
    ) &&
    shown.every(
      (row, index) =>
        !row.isSummarized || (index < last && savedIds.has(row.id)),
    )
  );
}

/**
 * 送る文に使う要約と、畳んだ行のうち、その要約に入っていない行を原文に戻す関数を返す。要約を
 * 読めない時は 1 度だけ読み直し、それでも読めなければ、畳んだ行を全部原文に戻して要約を使わない。
 * 畳んだ行の内容が一覧の要約の行に全部ある時は、その行を送るので戻さない。保存済みの行を読めない
 * 時は、一覧の行をそのまま使う。画面の一覧と、保存した印は変えない。畳んだ行が無ければ読まない。
 */
export async function readSentSummaries(
  repository: SummaryRepository,
  sessionId: string | null | undefined,
  shown: readonly ChatMessage[],
): Promise<{
  summaries?: readonly ChatSummary[];
  restore: (rows: ChatMessage[]) => ChatMessage[];
}> {
  if (!sessionId || !hasSummarizedRows(shown))
    return { restore: (rows) => rows };
  const read = () => readUsableSummaries(repository, sessionId, shown);
  const usable = await read()
    .catch(read)
    .catch(() => null);
  if (usable)
    return {
      summaries: usable.kept,
      restore: (rows) =>
        restoreSummarizedRows(rows, usable, usable.saved ?? rows),
    };
  debugLog.warn("ChatStore", "conversation summaries unavailable");
  const saved = await repository.listMessages(sessionId).catch(() => null);
  if (markersCoverFoldedRows(shown, saved))
    return { summaries: [], restore: (rows) => rows };
  return {
    summaries: [],
    restore: (rows) =>
      restoreSummarizedRows(rows, { kept: [], stale: [] }, saved ?? rows),
  };
}
