import { useEffect, useId, useRef, useState } from "react";
import { getCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useChatStore } from "@/features/chat/chatStore";
import { getChatInputDraftPurges } from "@/features/chat/chatInputDraftPurge";
import {
  chatInputDraftKey,
  hasChatInputDraft,
  isChatInputDraftPurged,
  stageChatInputDraft,
} from "@/features/chat/chatInputDraftStorage";
import { useTranslation } from "react-i18next";
import { AGENT_RUN_NOTIFY_ENABLED } from "@/application/chat/agentRunNotifyAvailability";

export interface PhoneChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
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
    onCliNoResponse: (sessionId: string) => boolean,
  ) => void;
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
  const [draft, updateDraft] = useState("");
  const current = useRef("");
  const setDraft = (text: string) => {
    current.current = text;
    updateDraft(text);
  };
  const pending = useRef(new Map<string, () => void>());
  // 別の会話へ移った時に書いた保存先。textarea の文が変わるか、送信が受け付けられた時に消す。
  const keptDraft = useRef<{ rollback: () => void } | null>(null);
  const workspacePath = getCurrentWorkspaceIdentity()?.path ?? null;
  const projectId =
    useChatStore((s) => s.activeProjectId) ?? getCurrentProjectId();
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
    if (!text || interactionDisabled || sendDisabled) return;
    const purgeIndex = getChatInputDraftPurges().length;
    let accepted = false;
    const accept = () => {
      if (!accepted && current.current === draft) setDraft("");
      accepted = true;
      keptDraft.current?.rollback();
      keptDraft.current = null;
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
        keptDraft.current = stored;
      });
      return true;
    };
    if (!AGENT_RUN_NOTIFY_ENABLED) accept();
    onSend(text, AGENT_RUN_NOTIFY_ENABLED ? accept : undefined, restore);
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
        {messages.map((message) => (
          <article
            key={message.id}
            data-message-role={message.role}
            className="rounded border p-3"
          >
            <p className="m-0 whitespace-pre-wrap">{message.text}</p>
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
              setDraft(event.target.value);
            }}
            disabled={interactionDisabled}
            rows={2}
            className="min-h-11 min-w-0 flex-1 resize-none rounded border p-2"
          />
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
