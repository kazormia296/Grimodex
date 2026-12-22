import i18next from "i18next";
import { historyClearedLabel } from "@/store/globalHistoryStore";

/**
 * 取り消し・やり直しが失敗した時の知らせ（1 つだけ出す）。失敗で履歴が全部
 * 消えた時は、そのことを伝える文にする。
 */
export function historyFailureMessage(
  direction: "undo" | "redo",
  error: unknown,
): string {
  const label = historyClearedLabel(error);
  if (label === undefined) {
    return direction === "undo"
      ? i18next.t("history.undoError", "元に戻す操作に失敗しました")
      : i18next.t("history.redoError", "やり直し操作に失敗しました");
  }
  return label
    ? i18next.t("history.clearedByFailure", { label })
    : i18next.t("history.clearedByFailureUnnamed");
}
