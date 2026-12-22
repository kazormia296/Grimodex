import { toast } from "sonner";
import i18next from "@/lib/i18n";
import type { HistoryCommand } from "@/store/globalHistoryStore";

/** 続けて外れても積み上がらないように、知らせは 1 つの id を使い回す。 */
export const HISTORY_DROPPED_TOAST_ID = "history-dropped-by-conflict";

/**
 * 版の衝突で段が履歴から外れたことを知らせる。外れた Ctrl+Z は画面で何も
 * 起こさないので、外れるたびに出す。
 */
export function notifyHistoryDropped(cmd: HistoryCommand): void {
  const label = cmd.label.trim();
  toast.warning(
    label
      ? i18next.t("history.droppedByConflict", { label })
      : i18next.t("history.droppedByConflictUnnamed"),
    { id: HISTORY_DROPPED_TOAST_ID },
  );
}
