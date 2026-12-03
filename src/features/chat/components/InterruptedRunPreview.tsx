import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  isSelectedInterruptedRun,
  type InterruptedConversation,
} from "@/application/chat/agentRunInterruptionStore";
import { invokeAgentRunInterruptedContent } from "@/lib/agentRunResumeApi";

interface InterruptedRunPreviewProps {
  selection: InterruptedConversation;
  runId: string;
  version: number;
}

export default function InterruptedRunPreview({
  selection,
  runId,
  version,
}: InterruptedRunPreviewProps) {
  const { t } = useTranslation();
  const [content, setContent] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let open = true;
    // StrictMode の確認用 effect や、開く操作が取り消された場合は送信しない。
    queueMicrotask(() => {
      if (!open || !isSelectedInterruptedRun(selection, runId, version)) return;
      void invokeAgentRunInterruptedContent({
        ...selection.request,
        runId,
        expectedVersion: version,
      }).then((result) => {
        if (!open || !isSelectedInterruptedRun(selection, runId, version))
          return;
        setContent(
          typeof result === "object" && result.status === "found"
            ? (result.userMessage?.content ?? null)
            : null,
        );
      });
    });
    return () => {
      open = false;
    };
  }, [selection, runId, version]);

  if (content === undefined)
    return <p role="status">{t("agentRunInterrupt.loadingRequest")}</p>;
  if (content === null)
    return <p role="status">{t("agentRunInterrupt.requestUnavailable")}</p>;
  return (
    <p className="mt-1 max-h-32 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-background p-2 text-xs">
      {content}
    </p>
  );
}
