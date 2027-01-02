import type { TFunction } from "i18next";

/** 書き出しの失敗の文。入れる値（題名など）が空の時は、末尾の区切りを落とす。 */
export function exportFailedText(t: TFunction, error: string): string {
  return t("export.dialog.exportFailed", { error }).replace(/\s*[:：]\s*$/, "");
}
