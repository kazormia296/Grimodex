import { useTranslation } from "react-i18next";
import { useChatStore } from "../chatStore";

export function SessionActivity({
  sessionId,
  inline,
}: {
  sessionId: string;
  inline?: boolean;
}) {
  const { t } = useTranslation();
  const status = useChatStore((state) =>
    state.pendingUserQuestionBySession?.has(sessionId)
      ? "chat.waitingForAnswer"
      : state.streamingSessionIds?.has(sessionId)
        ? "chat.replying"
        : null,
  );
  if (!status) return null;
  return (
    <span
      className={inline ? "ml-1 text-primary" : "block text-xs text-primary"}
    >
      {t(status)}
    </span>
  );
}
