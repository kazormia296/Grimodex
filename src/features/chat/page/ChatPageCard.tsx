import { Sparkles } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { parseStoredChatPage } from "@/../electron/shared/chatPage";
import { CHAT_PAGES_OPEN } from "@/../electron/shared/chatPageAvailability";
import { captureFigureHistory } from "@/application/chat/chatContextPreparation";
import { getProjectRevision } from "@/application/project/currentProjectAuthority";
import { copyChatMessageWithAttribution } from "@/lib/clipboardAttribution";
import { useChatStore } from "../chatStore";
import type { ChatMessage } from "../chatTypes";
import { lastDisplay } from "../figure/prepareFigureAttachment";
import { ChatPageFrame } from "./ChatPageFrame";
import { usePageRevision } from "./pageRevision";
import "./chatPageTranslations";

interface Props {
  page: unknown;
  message: ChatMessage;
  index: number;
}

function pageText(html: string) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const select = (selector: string) =>
    Document.prototype.querySelectorAll.call(doc, selector);
  for (const node of select(
    "script,style,template,noscript,iframe,object,form,textarea,select",
  ))
    Element.prototype.remove.call(node);
  for (const node of select("p,br,div,li,tr,h1,h2,h3,h4,h5,h6"))
    node.after("\n");
  return select("body")[0]?.textContent?.trim();
}

export default function ChatPageCard({ page: stored, message, index }: Props) {
  const { t } = useTranslation();
  const page = useMemo(() => parseStoredChatPage(stored), [stored]);
  const messages = useChatStore((s) => (CHAT_PAGES_OPEN ? s.messages : null));
  const canRevise = useMemo(() => {
    if (!messages) return false;
    const history = captureFigureHistory(message.sessionId, messages, (row) =>
      row === message ? index : undefined,
    );
    return lastDisplay(history)?.revise;
  }, [messages, message, index]);
  if (!page) return null;
  if (location.protocol !== "app:" || location.host !== "bundle")
    return <p>{t("chatPage.unavailable")}</p>;
  const revision = getProjectRevision();
  const copy = async () => {
    try {
      const text = pageText(page.html);
      if (!text) throw new Error();
      await copyChatMessageWithAttribution(text, message.id, message.model);
      toast.success(t("chat.copied"));
    } catch {
      toast.error(t("chat.copyFailed"));
    }
  };
  return (
    <div className="space-y-2 rounded-lg border border-border bg-background p-2">
      <div className="flex items-center gap-1 text-xs text-muted-foreground">
        <Sparkles className="h-3 w-3" aria-hidden />
        {t("chat.userQuestion.aiGenerated")}
      </div>
      <h4>{page.title}</h4>
      <ChatPageFrame
        key={JSON.stringify(page)}
        page={page}
        message={message}
        index={index}
      />
      <div className="flex gap-3 text-xs">
        {canRevise && (
          <button
            type="button"
            className="underline"
            onClick={() =>
              usePageRevision.setState(
                { message, index, title: page.title, revision },
                true,
              )
            }
          >
            {t("chatPage.revise")}
          </button>
        )}
        <button type="button" className="underline" onClick={() => void copy()}>
          {t("chatPage.copy")}
        </button>
      </div>
    </div>
  );
}
