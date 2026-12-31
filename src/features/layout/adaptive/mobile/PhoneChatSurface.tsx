import {
  lazy,
  Suspense,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  getCurrentWorkspaceIdentity,
  subscribeCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import {
  draftScopeSlot,
  putChatInputReturn,
  receiveChatInputReturns,
  stageReturnedDraft,
  subscribeChatInputReturns,
  textDraft,
} from "@/features/chat/chatInputReturns";
import { getActiveTurnStopper } from "@/lib/activeTurnStopRegistry";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useChatStore } from "@/features/chat/chatStore";
import { getChatInputDraftPurges } from "@/features/chat/chatInputDraftPurge";
import {
  chatInputDraftKey,
  hasChatInputDraft,
  isChatInputDraftPurged,
  stageChatInputDraft,
  type ChatInputDraftContent,
} from "@/features/chat/chatInputDraftStorage";
import { useTranslation } from "react-i18next";
import { createPhoneChatTranscript } from "./phoneChatTranscript";

const ChatFigureTranscriptText = lazy(() =>
  import("@/features/chat/figure/ChatFigureTranscriptText").then((module) => ({
    default: module.ChatFigureTranscriptText,
  })),
);

export interface PhoneChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  metadata?: string | null;
  streaming?: boolean;
}

export interface PhoneChatSession {
  id: string;
  title: string;
}

interface Props {
  messages: readonly PhoneChatMessage[];
  sessions?: readonly PhoneChatSession[];
  activeSessionId?: string | null;
  isLoadingSessions?: boolean;
  isLoadingMessages?: boolean;
  isCreatingSession?: boolean;
  onSelectSession?: (sessionId: string) => void;
  onCreateSession?: () => void;
  onSend: (
    text: string,
    onAccepted: (() => void) | undefined,
    onCliNoResponse: (
      sessionId: string,
      returnAs?: { text: string },
    ) => boolean,
  ) => Promise<void>;
  disabled?: boolean;
  sendDisabled?: boolean;
  disabledHint?: string | null;
  hideComposer?: boolean;
  onOpenSettings?: () => void;
}

export function PhoneChatSurface({
  messages,
  sessions = [],
  activeSessionId = null,
  isLoadingSessions = false,
  isLoadingMessages = false,
  isCreatingSession = false,
  onSelectSession,
  onCreateSession,
  onSend,
  disabled = false,
  sendDisabled = false,
  disabledHint,
  hideComposer = false,
  onOpenSettings,
}: Props) {
  const { t } = useTranslation();
  const transcript = useMemo(createPhoneChatTranscript, []);
  const rows = useMemo(() => transcript(messages), [transcript, messages]);
  const [draft, updateDraft] = useState("");
  const current = useRef("");
  const submission = useRef<symbol | undefined>(undefined);
  const setDraft = (text: string) => {
    submission.current = undefined;
    current.current = text;
    updateDraft(text);
  };
  const pending = useRef(new Map<string, () => void>());
  // 別の会話へ移った時に書いた保存先と、その鍵。textarea の文が変わるか、送信が受け付けられた時に消す。
  const keptDraft = useRef<{
    key: string;
    rollback: () => void;
    isStored: () => boolean;
  } | null>(null);
  const returned = useRef<ChatInputDraftContent | null>(null);
  const keepReturn = useRef<(content: ChatInputDraftContent) => void>(() => {});
  const submitting = useRef(false);
  const undoPageHide = useRef<(() => void) | undefined>(undefined);
  const receive = useRef<() => void>(() => {});
  const workspacePath = useSyncExternalStore(
    subscribeCurrentWorkspaceIdentity,
    () => getCurrentWorkspaceIdentity()?.path ?? null,
  );
  const retryWaiting = useChatStore((s) => s.isRateLimitRetryPending);
  const projectId =
    useChatStore((s) => s.activeProjectId) ?? getCurrentProjectId();
  const scopeSlot = useChatStore((s) =>
    activeSessionId
      ? ""
      : draftScopeSlot(s.chatScope, s.activeSceneId, s.scopeAnchorId),
  );
  useEffect(() => {
    if (hideComposer) return;
    const onEscape = (event: KeyboardEvent) => {
      // IME の変換取り消しの Escape は、再送待ちの停止に使わない。
      if (
        event.key === "Escape" &&
        !event.isComposing &&
        event.keyCode !== 229 &&
        useChatStore.getState().isRateLimitRetryPending
      )
        getActiveTurnStopper()?.stop();
    };
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, [hideComposer]);
  useEffect(() => {
    if (!activeSessionId || current.current) return;
    const key = chatInputDraftKey({
      workspacePath,
      projectId,
      sessionId: activeSessionId,
      scopeSlot: "",
    });
    pending.current.get(key)?.();
    pending.current.delete(key);
  }, [activeSessionId, projectId, workspacePath]);
  useLayoutEffect(() => {
    if (!workspacePath || hideComposer) return;
    const target = {
      workspacePath,
      projectId,
      sessionId: activeSessionId,
      scopeSlot,
    };
    const key = chatInputDraftKey(target);
    const purgeIndex = getChatInputDraftPurges().length;
    const binding = { key, target, purgeIndex };
    keepReturn.current = (content) => {
      keptDraft.current?.rollback();
      returned.current = content;
      const staged = stageReturnedDraft(binding, content);
      keptDraft.current = staged ? { ...staged, key } : null;
    };
    if (returned.current) keepReturn.current(returned.current);
    const take = (mode?: "pagehide") => {
      const chat = useChatStore.getState();
      if (
        chat.activeSessionId !== activeSessionId ||
        (chat.activeProjectId ?? getCurrentProjectId()) !== projectId ||
        getCurrentWorkspaceIdentity()?.path !== workspacePath
      )
        return;
      // 操作が続く場合は、終了用に合成した一時稿を取り込みの前に戻す。
      undoPageHide.current?.();
      undoPageHide.current = receiveChatInputReturns({
        key,
        mode,
        // 欄が持つ保存稿は、この鍵のものだけ。別の鍵なら移り先の保存済みの下書きを読む。
        phone: {
          ownsDraft:
            keptDraft.current?.key === key && keptDraft.current.isStored(),
        },
        busy: submitting.current,
        read: () =>
          current.current
            ? {
                text: current.current,
                submission: submission.current,
                ...(returned.current ?? textDraft(current.current)),
              }
            : null,
        write: ({ text, doc, commandId }) => {
          keepReturn.current({ doc, commandId });
          setDraft(text);
        },
      });
    };
    receive.current = take;
    const unsubscribe = subscribeChatInputReturns(key, take);
    const onPageHide = () => take("pagehide");
    window.addEventListener("pagehide", onPageHide);
    return () => {
      unsubscribe();
      window.removeEventListener("pagehide", onPageHide);
      receive.current = () => {};
      undoPageHide.current = undefined;
      if (!returned.current) return;
      const chat = useChatStore.getState();
      const cleared =
        chat.activeSessionId === null &&
        isChatInputDraftPurged(target, purgeIndex) &&
        !isChatInputDraftPurged(target, Number.MAX_SAFE_INTEGER);
      const created =
        !activeSessionId && submitting.current && chat.activeSessionId;
      if (
        (cleared || created) &&
        chat.activeProjectId === projectId &&
        getCurrentWorkspaceIdentity()?.path === workspacePath
      )
        return;
      putChatInputReturn({
        target,
        purgeIndex,
        text: current.current,
        ...returned.current,
        staged: keptDraft.current ?? undefined,
      });
      setDraft("");
      returned.current = null;
      keptDraft.current = null;
    };
  }, [activeSessionId, projectId, workspacePath, scopeSlot, hideComposer]);
  const disabledHintId = useId();
  const showSessionControls =
    sessions.length > 0 ||
    isLoadingSessions ||
    !!onSelectSession ||
    !!onCreateSession;
  const interactionDisabled =
    disabled || isLoadingSessions || isLoadingMessages || isCreatingSession;
  const sessionMutationsDisabled = interactionDisabled;
  const submit = (form: HTMLFormElement) => {
    const text = draft.trim();
    if (!text || interactionDisabled || sendDisabled || submitting.current)
      return;
    submitting.current = true;
    const sent = Symbol();
    submission.current = sent;
    const cancelled = useChatStore.getState().cancelRateLimitRetry();
    const purgeIndex = getChatInputDraftPurges().length;
    let accepted = false;
    const settle = () => {
      submitting.current = false;
      receive.current();
    };
    const accept = () => {
      if (accepted) return;
      accepted = true;
      undoPageHide.current?.();
      undoPageHide.current = undefined;
      if (current.current === draft) {
        setDraft("");
        returned.current = null;
        keptDraft.current?.rollback();
        keptDraft.current = null;
      }
      settle();
    };
    const restore = (sessionId: string) => {
      const target = { workspacePath, projectId, sessionId, scopeSlot: "" };
      const key = chatInputDraftKey(target);
      if (
        !workspacePath ||
        isChatInputDraftPurged(target, purgeIndex) ||
        hasChatInputDraft(key)
      )
        return false;
      const chat = useChatStore.getState();
      if (
        form.isConnected &&
        chat.activeSessionId === sessionId &&
        (chat.activeProjectId ?? getCurrentProjectId()) === projectId &&
        getCurrentWorkspaceIdentity()?.path === workspacePath
      ) {
        if (current.current) return false;
        setDraft(draft);
        return true;
      }
      const paragraph = {
        type: "paragraph",
        content: [{ type: "text", text: draft }],
      };
      const stored = stageChatInputDraft(
        { key, target, purgeIndex },
        {
          doc: { type: "doc", content: [paragraph] },
          commandId: null,
        },
      );
      if (typeof stored === "string") return false;
      pending.current.set(key, () => {
        if (!stored.isStored()) return;
        setDraft(draft);
        keptDraft.current = { ...stored, key };
      });
      return true;
    };
    const done = () => {
      if (!accepted) settle();
    };
    const send = onSend(text, accept, (sessionId, returnAs) => {
      if (!returnAs && restore(sessionId)) return true;
      if (!workspacePath || (!returnAs && !cancelled)) return false;
      return putChatInputReturn({
        target: { workspacePath, projectId, sessionId, scopeSlot: "" },
        purgeIndex,
        text: returnAs?.text ?? draft,
        submission: sent,
      });
    });
    void Promise.resolve(send).then(done, done);
  };
  return (
    <section
      aria-label={t("mobileWorkspace.surfaces.ai.label")}
      data-phone-chat-surface
      className="flex min-h-full flex-col"
    >
      {showSessionControls && (
        <div className="flex items-center gap-2 border-b border-border p-3">
          <select
            aria-label={t("mobileWorkspace.surfaces.ai.history")}
            value={activeSessionId ?? ""}
            disabled={sessionMutationsDisabled || !onSelectSession}
            onChange={(event) => {
              if (event.target.value) onSelectSession?.(event.target.value);
            }}
            className="min-h-11 min-w-0 flex-1 rounded border bg-background px-3"
          >
            <option value="">
              {isLoadingSessions
                ? t("mobileWorkspace.surfaces.ai.loadingHistory")
                : sessions.length === 0
                  ? t("mobileWorkspace.surfaces.ai.noHistory")
                  : t("mobileWorkspace.surfaces.ai.selectHistory")}
            </option>
            {sessions.map((session) => (
              <option key={session.id} value={session.id}>
                {session.title}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="min-h-11 shrink-0 rounded border px-3 font-medium disabled:cursor-not-allowed disabled:opacity-40"
            disabled={sessionMutationsDisabled || !onCreateSession}
            onClick={() => onCreateSession?.()}
          >
            {t("mobileWorkspace.surfaces.ai.newChat")}
          </button>
        </div>
      )}
      <div
        className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3"
        aria-live="polite"
      >
        {messages.length === 0 && (
          <p className="mx-auto max-w-xs py-10 text-center text-sm text-muted-foreground">
            {t("mobileWorkspace.surfaces.ai.empty")}
          </p>
        )}
        {rows.map((message) => (
          <article
            key={message.id}
            data-message-role={message.role}
            className="rounded border p-3"
          >
            <p className="m-0 whitespace-pre-wrap">{message.text}</p>
            {message.figureCalls && (
              <Suspense fallback={null}>
                <ChatFigureTranscriptText calls={message.figureCalls} />
              </Suspense>
            )}
            {message.streaming && (
              <span className="text-xs text-muted-foreground">
                {t("mobileWorkspace.surfaces.ai.streaming")}
              </span>
            )}
          </article>
        ))}
      </div>
      {disabledHint && (
        <div
          id={disabledHintId}
          role="status"
          className="flex items-center justify-between gap-3 border-t border-border px-3 py-2 text-xs text-muted-foreground"
        >
          <span>{disabledHint}</span>
          {onOpenSettings && (
            <button
              type="button"
              className="min-h-11 shrink-0 rounded px-3 font-medium text-foreground underline"
              onClick={onOpenSettings}
            >
              {t("mobileWorkspace.surfaces.ai.openSettings")}
            </button>
          )}
        </div>
      )}
      {!hideComposer && (
        <form
          data-phone-chat-composer
          className="sticky bottom-0 flex gap-2 border-t bg-background p-3 pb-[calc(12px+env(safe-area-inset-bottom))]"
          onSubmit={(event) => {
            event.preventDefault();
            submit(event.currentTarget);
          }}
        >
          <textarea
            aria-label={t("mobileWorkspace.surfaces.ai.message")}
            aria-describedby={disabledHint ? disabledHintId : undefined}
            value={draft}
            onChange={(event) => {
              keptDraft.current?.rollback();
              keptDraft.current = null;
              const value = event.target.value;
              if (!value) returned.current = null;
              else if (returned.current) keepReturn.current(textDraft(value));
              setDraft(value);
              if (!value) receive.current();
            }}
            disabled={interactionDisabled}
            rows={2}
            className="min-h-11 min-w-0 flex-1 resize-none rounded border p-2"
          />
          {retryWaiting && (
            <button
              type="button"
              data-phone-chat-stop
              aria-label={t("chat.stopAriaLabel")}
              title={t("chat.stopTitle")}
              className="bg-destructive text-white"
              onClick={() => getActiveTurnStopper()?.stop()}
            >
              <svg
                aria-hidden="true"
                width="24"
                height="24"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
              >
                <rect x="3" y="3" width="18" height="18" rx="2" />
              </svg>
            </button>
          )}
          <button
            type="submit"
            className="min-h-11 min-w-11 rounded bg-primary px-3 text-primary-foreground disabled:cursor-not-allowed disabled:opacity-40"
            disabled={interactionDisabled || sendDisabled || !draft.trim()}
            aria-describedby={disabledHint ? disabledHintId : undefined}
          >
            {t("mobileWorkspace.surfaces.ai.send")}
          </button>
        </form>
      )}
    </section>
  );
}
