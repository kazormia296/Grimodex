import type { ChatStoreActionPorts } from "./chatStoreActionPorts";
import type { ChatState } from "./chatStoreTypes";
import type {
  ChatMessage,
  ChatSummary,
  MessageRole,
} from "@/features/chat/chatTypes";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { PROFILE_ACTIVATION_UI_ENABLED } from "@/features/profile-egress/profileActivationAvailability";
import { useAiSettingsStore } from "@/features/chat/store";
import { AGENT_RUN_NOTIFY_ENABLED } from "./agentRunNotifyAvailability";
import { isWriteRestrictedByLicense } from "@/features/license/gate";
import { getLoadedProjectId } from "@/application/project/currentProjectAuthority";
import {
  MESSAGE_DELETE_BATCH,
  type ChatWriteScope,
} from "@/features/chat/chatTypedWrites";
import {
  captureAgentRunEntryAuthority,
  checkAgentRunEntry,
  runAgentRunHistoryCut,
} from "./agentRunInterruptionEntry";
import {
  editDeletionSettled,
  noteDeletedDuringLoad,
  trackEditDeletion,
  withRowsRemoved,
} from "./chatPendingEditDeletion";
import {
  currentSessionSelectionGeneration,
  hasForeignHistory,
  isCapturedWorkspaceCurrent,
  isSessionSelectionGenerationCurrent,
} from "./chatSessionAuthority";
import { hasSummarizedRows, readUsableSummaries } from "./chatSummaryRestore";

interface ChatPersistenceRepository {
  addMessage: (
    sessionId: string,
    role: MessageRole,
    content: string,
    extra?: {
      model?: string;
      metadata?: string;
    },
  ) => Promise<ChatMessage>;
  saveMessagePrompt: (
    messageId: string,
    snapshot: {
      systemPrompt: string;
      layers: [];
      totalTokens: null;
      model: string | null;
    },
  ) => Promise<void>;
  /** One session's messages, all-or-nothing in one typed call (CW). */
  deleteMessages: (
    messageIds: string[],
    confirmedScope?: ChatWriteScope,
  ) => Promise<void>;
  listSummaries: (sessionId: string) => Promise<ChatSummary[]>;
  listMessages: (sessionId: string) => Promise<ChatMessage[]>;
}

interface ChatPersistenceRuntime {
  hasPendingCompletedTurnPersistence: () => boolean;
  hasPendingCompletedTurnPersistenceForMessage: (messageId: string) => boolean;
  notifyPendingCompletedTurnPersistence: () => void;
  notifySaveFailure: () => void;
  notifyDeleteFailure: () => void;
  reportError: (operation: string, error: unknown) => void;
  reportWarning: (operation: string, error: unknown) => void;
  parseMentionedSceneIds: (
    metadata: string | null | undefined,
  ) => string[] | undefined;
}

/** 一覧から外した行のうち、今の一覧に無いものを元の位置へ出す。 */
function withRowsShownAgain(
  current: ChatMessage[],
  removed: ChatMessage[],
  index: number,
): ChatMessage[] {
  const shown = new Set(current.map((row) => row.id));
  const missing = removed.filter((row) => !shown.has(row.id));
  if (missing.length === 0) return current;
  return [...current.slice(0, index), ...missing, ...current.slice(index)];
}

export function createChatPersistenceStoreActions(
  deps: ChatStoreActionPorts & {
    repository: ChatPersistenceRepository;
    runtime: ChatPersistenceRuntime;
  },
): Pick<
  ChatState,
  | "persistMessage"
  | "appendAdoptedAbTurn"
  | "deleteMessage"
  | "editUserMessage"
  | "syncInsertedToEditorMetadata"
> {
  const { set, get, repository, runtime } = deps;
  const captureDeletion = () => {
    const authority = captureAgentRunEntryAuthority(get);
    const { activeProjectId } = get();
    const isShown = () => {
      const current = get();
      return (
        isCapturedWorkspaceCurrent(authority.workspace) &&
        getLoadedProjectId() === authority.projectId &&
        current.activeProjectId === activeProjectId &&
        current.activeSessionId === authority.sessionId
      );
    };
    const remove = async (ids: ReadonlySet<string>) => {
      // 削除済みの行は、同じ会話を開き直した一覧にも残さない。
      if (!isShown()) return;
      noteDeletedDuringLoad(get, ids);
      const before = get().messages;
      const messages = withRowsRemoved(before, ids);
      if (messages !== before) set({ messages });
      if (!authority.sessionId || !hasSummarizedRows(before)) return;
      // 削除で捨てられた要約の分は、残った行を要約前に戻す。読めない時は次の送信で戻す。
      try {
        const { kept, restore } = await readUsableSummaries(
          repository,
          authority.sessionId,
          get().messages,
        );
        if (!isShown()) return;
        set((state) => ({
          messages: restore(state.messages),
          summaryCount: kept.length,
          maxSummaryGeneration: Math.max(
            0,
            ...kept.map(({ generation }) => generation),
          ),
        }));
      } catch (error) {
        runtime.reportWarning("restoreSummarizedRows", error);
      }
    };
    return { authority, remove };
  };
  const blockForPendingCompletedTurn = (): boolean => {
    if (!runtime.hasPendingCompletedTurnPersistence()) return false;
    runtime.notifyPendingCompletedTurnPersistence();
    return true;
  };
  return {
    persistMessage: async (role: MessageRole, content: string) => {
      if (blockForPendingCompletedTurn()) return;
      const { activeSessionId } = get();
      if (!activeSessionId) return;

      try {
        const message = await repository.addMessage(
          activeSessionId,
          role,
          content,
        );
        set((state) => ({
          messages: [...state.messages, message],
        }));
      } catch (error) {
        runtime.notifySaveFailure();
        runtime.reportError("persistMessage", error);
      }
    },

    appendAdoptedAbTurn: async ({
      userDraft,
      basePrompt,
      mentionedSceneIds,
      assistantText,
      model,
    }) => {
      if (blockForPendingCompletedTurn()) return false;
      // DA-2b の PUB-G 前の必須 3 の C（DR-DA2B-R22）：外部送信の制限で AI の入口が閉じて
      // いる間は、会話の作成も行の追加（汎用の INSERT。Main の gate が拒否する）もしない。
      // 定数が false の間は分岐ごと消える（同じ chunk の import だけを使う）。
      if (
        PROFILE_ACTIVATION_UI_ENABLED &&
        useAiSettingsStore.getState().profileEgressClosed === true
      ) {
        toast.info(i18next.t("profileEgress.chat.abAdoptClosed"));
        return false;
      }
      // 「編集して送る」の削除が終わる前は、行を足さない。
      const deletion = editDeletionSettled(get);
      if (deletion && !(await deletion)) return false;
      // A/B ダイアログはスコープを変えずに開くため、ensureSession は現在のスコープ
      // (scene/folder/project/codex/snippet) に対応する正しいセッションを返す。
      const sessionId = await get().ensureSession();
      if (!sessionId) {
        runtime.notifySaveFailure();
        return false;
      }

      try {
        // user 下書き。@scene メンションは sendMessage と同じく metadata に残す。
        const userMetadata =
          mentionedSceneIds.length > 0
            ? JSON.stringify({ mentioned_scene_ids: mentionedSceneIds })
            : undefined;
        const userMsg = await repository.addMessage(
          sessionId,
          "user",
          userDraft,
          {
            ...(userMetadata ? { metadata: userMetadata } : {}),
          },
        );

        // 制作過程開示: A/B 各構成へ実際に送ったフルプロンプトをスナップショット保存
        // (通常送信の saveMessagePrompt と同じ chat_message_prompts へ)。fire-and-forget。
        // 比較は単発 user メッセージで投げているため layers は空・tokens は不明。
        if (basePrompt) {
          void repository
            .saveMessagePrompt(userMsg.id, {
              systemPrompt: basePrompt,
              layers: [],
              totalTokens: null,
              model,
            })
            .catch((error) =>
              runtime.reportWarning(
                "appendAdoptedAbTurn:saveMessagePrompt",
                error,
              ),
            );
        }

        // 採用応答。ab_adopted で provenance を残す (ライブ生成と区別)。
        // usage は A/B 実行時に recordAiUsage 済みなので二重記録しない。
        const assistantMsg = await repository.addMessage(
          sessionId,
          "assistant",
          assistantText,
          {
            ...(model ? { model } : {}),
            metadata: JSON.stringify({ ab_adopted: true }),
          },
        );

        set((state) => ({
          messages: [...state.messages, userMsg, assistantMsg],
        }));
        return true;
      } catch (error) {
        runtime.notifySaveFailure();
        runtime.reportError("appendAdoptedAbTurn", error);
        return false;
      }
    },

    deleteMessage: async (messageId, edit) => {
      if (
        (!edit &&
          (get().isStreaming || get().pendingUserQuestionBySession.size > 0)) ||
        blockForPendingCompletedTurn()
      )
        return;
      const state = get();
      const { activeSessionId } = state;
      if (activeSessionId && hasForeignHistory(state)) return;
      let { messages } = state;
      const index = messages.findIndex((message) => message.id === messageId);
      if (index === -1) return;
      const message = messages[index];
      const { authority, remove } = captureDeletion();
      // 次の送信は、この削除を待つ。消せなかった行は一覧に見えているので、編集でなければ
      // そのまま送れる。
      // 履歴の確認の中で消す時は、確認が閉じるまで待たせる（`closed`）。閉じる前の送信は断られる。
      const finishDeletion = (
        deleting: Promise<unknown>,
        cutIds: ReadonlySet<string>,
        closed?: Promise<void>,
      ): Promise<void> => {
        const deletion = (async () => {
          await deleting;
          await remove(cutIds);
        })();
        if (activeSessionId)
          trackEditDeletion(
            get,
            activeSessionId,
            deletion
              .then(
                () => true,
                () => !edit,
              )
              .then(async (ready) => {
                await closed;
                return ready;
              }),
          );
        return deletion;
      };
      if (AGENT_RUN_NOTIFY_ENABLED && message.role === "user") {
        if (!activeSessionId || !authority.workspace || !authority.projectId)
          return;
        const scope = {
          expectedWorkspacePath: authority.workspace.path,
          projectId: authority.projectId,
          sessionId: activeSessionId,
        };
        const cutIndex = () => messages.indexOf(message);
        const suffix = () =>
          messages.slice(cutIndex()).filter(({ role }) => role !== "system");
        const targetIsCurrent = () =>
          cutIndex() !== -1 &&
          message.sessionId === activeSessionId &&
          get().messages === messages &&
          authority.isCurrent() &&
          !runtime.hasPendingCompletedTurnPersistence() &&
          !isWriteRestrictedByLicense();
        if (suffix().length > MESSAGE_DELETE_BATCH) {
          runtime.notifyDeleteFailure();
          return;
        }
        let draft: ReturnType<NonNullable<typeof edit>["stageDraft"]>;
        let deleted = false;
        let closeCut!: () => void;
        const cutClosed = new Promise<void>((resolve) => {
          closeCut = resolve;
        });
        const prepareDraft = () => {
          if (!edit) return true;
          try {
            draft ??= edit.stageDraft(
              message.content,
              runtime.parseMentionedSceneIds(message.metadata) ?? [],
            );
          } catch {
            // 下書きの内容をエラーに含めない。
            runtime.notifySaveFailure();
          }
          return draft !== undefined;
        };
        try {
          await runAgentRunHistoryCut(authority, {
            messageId,
            isCurrent: () => targetIsCurrent() && (edit?.isCurrent() ?? true),
            canEdit: edit?.canEdit,
            prepareDraft: edit ? prepareDraft : undefined,
            onReplayMessages: (replayed) => {
              messages = replayed;
            },
            proceed: async () => {
              const toDelete = suffix();
              if (toDelete.length > MESSAGE_DELETE_BATCH) {
                runtime.notifyDeleteFailure();
                return;
              }
              const cutIds = new Set(
                messages.slice(cutIndex()).map(({ id }) => id),
              );
              if (
                !prepareDraft() ||
                !targetIsCurrent() ||
                (edit && !edit.isCurrent())
              )
                return;
              draft?.apply();
              if (!targetIsCurrent()) return;
              try {
                await finishDeletion(
                  repository.deleteMessages(
                    toDelete.map(({ id }) => id),
                    scope,
                  ),
                  cutIds,
                  cutClosed,
                );
                deleted = true;
              } catch (error) {
                runtime.notifyDeleteFailure();
                runtime.reportError("deleteMessage", error);
                return;
              }
            },
          });
        } catch (error) {
          runtime.notifyDeleteFailure();
          runtime.reportError("deleteMessage", error);
        } finally {
          closeCut();
          if (!deleted) draft?.rollback();
        }
        return;
      }
      if (AGENT_RUN_NOTIFY_ENABLED && edit) return;
      if (AGENT_RUN_NOTIFY_ENABLED && message.role === "assistant") {
        const decision = checkAgentRunEntry("deleteReply", get, () =>
          get().messages.some(
            (row) => row.id === messageId && row.role === "assistant",
          ),
        );
        if (decision !== true && !(await decision)) return;
        if (!authority.isCurrent()) return;
      }
      try {
        const cut = message.role === "user" ? messages.slice(index) : [message];
        const cutIds = new Set(cut.map(({ id }) => id));
        if (activeSessionId) {
          // 依頼以降の system 行は従来どおり表示だけから外す。
          const toDelete =
            message.role === "user"
              ? cut.filter(({ role }) => role !== "system")
              : cut;
          await finishDeletion(
            repository.deleteMessages(toDelete.map(({ id }) => id)),
            cutIds,
          );
        } else await remove(cutIds);
      } catch (error) {
        runtime.notifyDeleteFailure();
        runtime.reportError("deleteMessage", error);
      }
    },

    editUserMessage: (messageId) => {
      if (
        get().isStreaming ||
        get().pendingUserQuestionBySession.size > 0 ||
        blockForPendingCompletedTurn()
      )
        return { content: "" };
      const state = get();
      if (state.activeSessionId && hasForeignHistory(state))
        return { content: "" };
      const { activeSessionId, messages } = state;
      const index = messages.findIndex((message) => message.id === messageId);
      if (index === -1) return { content: "" };
      const message = messages[index];
      const content = message.content;
      const mentionedSceneIds = runtime.parseMentionedSceneIds(
        message.metadata,
      );
      const toDelete = messages
        .slice(index)
        .filter((candidate) => candidate.role !== "system");
      if (activeSessionId) {
        // 行は先に一覧から外す。次の送信はこの削除の成功を待つ。失敗は知らせて、
        // 開き直していない一覧にだけ外した行を戻す（K3/2 "D の扱い"）。
        const { authority, remove } = captureDeletion();
        const generation = currentSessionSelectionGeneration();
        const removed = messages.slice(index);
        const deletedIds = new Set(toDelete.map((candidate) => candidate.id));
        const deletion = repository.deleteMessages([...deletedIds]).then(
          async () => {
            await remove(deletedIds);
            return true;
          },
          (error: unknown) => {
            runtime.notifyDeleteFailure();
            runtime.reportError("editUserMessage", error);
            if (
              isSessionSelectionGenerationCurrent(generation) &&
              authority.isConversationCurrent()
            ) {
              set((state) => ({
                messages: withRowsShownAgain(state.messages, removed, index),
              }));
            }
            return false;
          },
        );
        trackEditDeletion(get, activeSessionId, deletion);
      }
      set({ messages: messages.slice(0, index) });
      return mentionedSceneIds ? { content, mentionedSceneIds } : { content };
    },

    syncInsertedToEditorMetadata: (messageId) => {
      if (runtime.hasPendingCompletedTurnPersistenceForMessage(messageId)) {
        runtime.notifyPendingCompletedTurnPersistence();
        return;
      }
      set((state) => ({
        messages: state.messages.map((message) => {
          if (message.id !== messageId) return message;
          let metadata: Record<string, unknown> = {};
          if (message.metadata) {
            try {
              metadata = JSON.parse(message.metadata) as Record<
                string,
                unknown
              >;
            } catch {
              metadata = {};
            }
          }
          return {
            ...message,
            metadata: JSON.stringify({
              ...metadata,
              insertedToEditor: true,
            }),
          };
        }),
      }));
    },
  };
}
