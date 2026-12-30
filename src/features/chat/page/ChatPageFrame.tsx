import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ChatPage } from "@/../electron/shared/chatPage";
import {
  chatPageRef,
  CHAT_PAGE_URL,
  CHAT_PAGE_SANDBOX,
  CHAT_PAGE_MAX_HEIGHT,
  readChatPageSignal,
} from "@/../electron/shared/chatPageBridge";
import {
  getLoadedProjectId,
  getProjectRevision,
} from "@/application/project/currentProjectAuthority";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@/components/ui/dialog";
import { getCodexEntry } from "@/features/codex/api";
import { requestOpenInCodex } from "@/features/codex/multiwindow/codexSelectionRouting";
import { openSceneInEditor } from "@/features/kouetsu/triage/issueActions";
import { getNode } from "@/features/tree/api";
import { openExternalUrl } from "@/lib/safeUrl";
import type { ChatMessage } from "../chatTypes";

interface Props {
  page: ChatPage;
  message: ChatMessage;
  index: number;
}

// 仮想スクロールで同じ返答が再表示されても、断った回数を保つ。
const declines = new WeakMap<ChatMessage, Map<number, number>>();
let confirming: HTMLIFrameElement | null = null;

export function ChatPageFrame({ page, message, index }: Props) {
  const { t } = useTranslation();
  const frame = useRef<HTMLIFrameElement>(null);
  const [url, setUrl] = useState("");
  const [canOpen, setCanOpen] = useState(false);
  useLayoutEffect(() => {
    if (!url) return;
    const timer = window.setTimeout(() => setCanOpen(true), 500);
    return () => window.clearTimeout(timer);
  }, [url]);
  const [revision] = useState(getProjectRevision);
  const [counts] = useState(
    () => declines.get(message) ?? new Map<number, number>(),
  );
  const disabled = (counts.get(index) ?? 0) >= 2;
  useLayoutEffect(() => {
    declines.set(message, counts);
  }, [message, counts]);
  useLayoutEffect(() => {
    const element = frame.current!;
    return () => {
      if (confirming === element) confirming = null;
    };
  }, []);
  useLayoutEffect(() => {
    const element = frame.current!;
    const current = () =>
      frame.current === element && revision === getProjectRevision();
    async function openRef(signal: string) {
      const ref = chatPageRef(page, signal);
      const projectId = getLoadedProjectId();
      if (!ref || !projectId) return;
      const { id } = ref;
      if (ref.kind === "scene") {
        const node = await getNode(id);
        if (
          current() &&
          node?.projectId === projectId &&
          node.id === id &&
          node.nodeType === "scene" &&
          node.archivedAt === null &&
          node.contextMode === null
        )
          openSceneInEditor(id);
      } else {
        const entry = await getCodexEntry(projectId, id);
        if (current() && entry?.projectId === projectId && entry.id === id)
          await requestOpenInCodex(id);
      }
    }
    const receive = (event: MessageEvent) => {
      if (!current()) return;
      const signal = readChatPageSignal(event, element.contentWindow);
      if (signal?.type === "height")
        element.style.height = `${signal.height}px`;
      if (signal?.type === "open-ref")
        void openRef(signal.ref).catch(() => undefined);
      if (
        signal?.type === "open-link" &&
        !confirming &&
        (counts.get(index) ?? 0) < 2
      ) {
        confirming = element;
        setUrl(signal.url);
      }
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [page, counts, index, revision]);

  function decide(open: boolean) {
    if (
      !url ||
      !frame.current ||
      confirming !== frame.current ||
      (open && !canOpen)
    )
      return;
    setCanOpen(false);
    confirming = null;
    counts.set(index, open ? 0 : (counts.get(index) ?? 0) + 1);
    setUrl("");
    if (open && revision === getProjectRevision()) openExternalUrl(url);
  }
  function renderPage() {
    try {
      frame.current?.contentWindow?.postMessage(
        { type: "render", html: page.html },
        "*",
      );
    } catch {
      // 枠が閉じた後は再送しない。
    }
  }
  return (
    <>
      <iframe
        ref={frame}
        title={page.title}
        sandbox={CHAT_PAGE_SANDBOX}
        src={CHAT_PAGE_URL}
        className="block w-full border-0"
        style={{ maxHeight: CHAT_PAGE_MAX_HEIGHT }}
        onLoad={renderPage}
      />
      {disabled && <p role="status">{t("chatPage.linksOff")}</p>}
      <Dialog
        open={!!url}
        onOpenChange={(value) => {
          if (!value) decide(false);
        }}
      >
        <DialogContent showClose={false}>
          <DialogTitle>{t("chatPage.confirm")}</DialogTitle>
          <DialogDescription
            dir="ltr"
            className="max-h-[60vh] overflow-auto [overflow-wrap:anywhere]"
          >
            {url}
          </DialogDescription>
          <DialogFooter>
            <button type="button" onClick={() => decide(false)}>
              {t("chatPage.cancel")}
            </button>
            <button
              type="button"
              disabled={!canOpen}
              onClick={() => decide(true)}
            >
              {t("chatPage.open")}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
