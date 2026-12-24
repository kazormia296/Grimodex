import { useTranslation } from "react-i18next";
import type { ChatRelationPathAttachment } from "./relationPathAttachment";
import {
  selectNextRelationPathAttachment,
  useRelationPathAttachmentStore,
} from "./relationPathAttachmentStore";

interface Props {
  attachment: ChatRelationPathAttachment | null;
  notices: readonly number[];
  remove(id: string): void;
}

export function RelationPathAttachmentBlock({
  attachment: selected,
  notices,
  remove,
}: Props) {
  const { t } = useTranslation();
  const attachment = useRelationPathAttachmentStore(
    ({ preparingId, checkingRetry }) =>
      selectNextRelationPathAttachment({
        attachment: selected,
        preparingId,
        checkingRetry,
      }),
  );
  if (!attachment && !notices.length) return null;
  return (
    <div>
      {attachment && (
        <>
          <h3>{t("chat.relationPath.heading")}</h3>
          <p className="whitespace-pre-wrap break-words">
            {attachment.shownText}
          </p>
          <p>{t("chat.relationPath.timing")}</p>
          <p>{t("chat.relationPath.reply")}</p>
          <button type="button" onClick={() => remove(attachment.id)}>
            {t("chat.relationPath.remove")}
          </button>
        </>
      )}
      <div role="status">
        {notices.map((notice) => (
          <p key={notice}>{t(`chat.relationPath.notice${notice}`)}</p>
        ))}
      </div>
    </div>
  );
}
