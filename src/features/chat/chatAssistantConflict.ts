import { and, eq, isNull, or, sql } from "drizzle-orm";
import { chatMessages } from "@/db/schema";

export type AssistantReservationOptions = {
  /** 同じ会話の未確定の出典行（空の本文、metadata なし）だけ更新する。 */
  replaceReservedAssistant?: boolean;
  /** 再開の起点の時刻が一致するときだけ空の出典行を更新する。 */
  requireReservedAssistantCreatedAt?: boolean;
  /** 出典行の置き換え時に、同じ時刻の部分保存行も対象にする。 */
  replacePartialAssistant?: boolean;
};

export function assistantContentConditions(
  replacePartial: boolean | undefined,
) {
  const { metadata } = chatMessages;
  const emptyReservation = [eq(chatMessages.content, ""), isNull(metadata)];
  if (!replacePartial) return emptyReservation;

  // 部分保存の定義（A3 の DR 第 7 節）：満了の印か、再開中の印を持つ行。
  // 壊れた JSON で json_extract が失敗しないよう、json_valid の内側で読む。
  const partial = sql`CASE WHEN json_valid(${metadata}) THEN
    json_extract(${metadata}, '$.stop_reason') = 'approval_timeout'
    OR json_extract(${metadata}, '$.resuming') = 1
  END`;
  return [or(and(...emptyReservation), partial)];
}
