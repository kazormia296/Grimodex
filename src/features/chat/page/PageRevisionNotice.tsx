import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useChatStore } from "../chatStore";
import { usePageRevision } from "./pageRevision";
import "./chatPageTranslations";

export function PageRevisionNotice() {
  const { t } = useTranslation();
  const selection = usePageRevision();
  const current = useChatStore(
    (s) =>
      !!selection &&
      s.activeSessionId === selection.message.sessionId &&
      s.messages.includes(selection.message),
  );
  useEffect(() => {
    if (!current && selection === usePageRevision.getState())
      usePageRevision.setState(null, true);
  }, [selection, current]);
  if (!current || !selection) return null;
  return (
    <div className="mb-1 flex justify-between gap-2 text-xs [overflow-wrap:anywhere]">
      {t("chatPage.revising", { title: selection.title })}
      <button
        type="button"
        className="shrink-0 underline"
        onClick={() => usePageRevision.setState(null, true)}
      >
        {t("chatPage.cancel")}
      </button>
    </div>
  );
}
