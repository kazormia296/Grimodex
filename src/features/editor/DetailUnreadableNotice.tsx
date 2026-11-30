import { useTranslation } from "react-i18next";

/** 詳細欄の schema で読めない本文の欄に、読むだけである理由を出す。 */
export function DetailUnreadableNotice() {
  const { t } = useTranslation();
  return (
    <p role="status" className="py-1 text-xs text-muted-foreground">
      {t("editor.detailUnreadable")}
    </p>
  );
}
