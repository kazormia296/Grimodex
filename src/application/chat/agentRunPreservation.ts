import type {
  AgentRunInterruptedStatus,
  AgentRunResumeRequests,
} from "@/../electron/shared/agentRunResumeWire";
import { addMessage, listMessages } from "@/features/chat/chatApi";
import { isRetryCompatibleMetadata } from "@/features/chat/chatMessageRetryCompat";
import type { ChatMessage } from "@/features/chat/chatTypes";
import { reserveChatMessageAdds } from "@/features/timelapse/captureChat";
import {
  invokeAgentRunCloseAfterPreserve,
  invokeAgentRunInterruptedContent,
  invokeAgentRunInterruptedStatus,
} from "@/lib/agentRunResumeApi";
import { clearAssistantResuming } from "./chatAgentResumeBatch";

export async function preserveInterruptedRun(input: {
  request: AgentRunResumeRequests["agent_run_interrupted_status"];
  run: AgentRunInterruptedStatus;
  confirmed: boolean;
  historyCutMessageId?: string;
  canEdit?: () => Promise<boolean>;
  prepareDraft?: () => boolean;
  canWrite: () => boolean;
  canConfirmSavedUser: () => boolean;
  refresh: () => Promise<
    AgentRunInterruptedStatus | "none" | "unknown" | undefined
  >;
  showMessages: (
    messages: ChatMessage[] | undefined,
    saved: ChatMessage[],
  ) => void;
}): Promise<boolean | "cut_not_allowed" | "cut_conflict" | undefined> {
  const {
    request,
    run,
    confirmed,
    historyCutMessageId,
    canEdit,
    prepareDraft,
    canWrite,
    canConfirmSavedUser,
    refresh,
    showMessages,
  } = input;
  const sessionId = request.chatSessionId;
  const replay = run.phase === "waiting_for_save_replay";
  const saved: ChatMessage[] = [];
  let writeAttempted = false;
  let pendingUser:
    | {
        event: ReturnType<typeof reserveChatMessageAdds>;
        matches: (message: ChatMessage) => boolean;
      }
    | undefined;
  try {
    const status = await invokeAgentRunInterruptedStatus(request);
    if (
      typeof status !== "object" ||
      status.phase !== run.phase ||
      (confirmed && status.contentAvailable !== run.contentAvailable) ||
      (historyCutMessageId !== undefined &&
        status.userMessageComplete !== run.userMessageComplete) ||
      status.runId !== run.runId ||
      status.version !== run.version ||
      !canWrite()
    )
      return false;

    const identity = {
      ...request,
      runId: status.runId,
      expectedVersion: status.version,
    };
    if (canEdit && (!(await canEdit()) || !canWrite())) return;
    if (prepareDraft && (!prepareDraft() || !canWrite())) return;
    if (historyCutMessageId !== undefined) {
      const result = await invokeAgentRunCloseAfterPreserve({
        ...identity,
        operationId: crypto.randomUUID(),
        historyCutMessageId,
      });
      if (result === "needs_preserve") return "cut_not_allowed";
      if (
        result === "conflict" ||
        (typeof result === "object" && result.status === "conflict")
      )
        return "cut_conflict";
      return result === "discarded";
    }
    const plan = await invokeAgentRunInterruptedContent(identity);
    if (
      typeof plan !== "object" ||
      plan.status !== "found" ||
      plan.next !== (replay ? "finish_replay" : "discard") ||
      (plan.scope === "user_only") !== status.contentAvailable ||
      !canWrite()
    )
      return false;

    const { userMessage } = plan;
    if (userMessage) {
      const { id, content, createdAt, mentionedSceneIds } = userMessage;
      const metadata =
        mentionedSceneIds.length > 0
          ? JSON.stringify({ mentioned_scene_ids: mentionedSceneIds })
          : undefined;
      if (!status.userMessageComplete) {
        // 新しい行は書込み前に Chronicle の順序を予約する。
        pendingUser = {
          event: reserveChatMessageAdds([
            {
              projectId: request.projectId,
              sessionId,
              messageId: id,
              role: "user",
              text: content,
              createdAt,
            },
          ]),
          matches: (message) =>
            message.id === id &&
            message.role === "user" &&
            message.content === content &&
            message.createdAt === createdAt &&
            isRetryCompatibleMetadata(
              metadata ?? null,
              message.metadata ?? null,
            ),
        };
      }
      writeAttempted = true;
      saved.push(
        await addMessage(sessionId, "user", content, {
          id,
          createdAt,
          recordTimelapse: false,
          ...(metadata ? { metadata } : {}),
        }),
      );
      pendingUser?.event.commit();
      pendingUser = undefined;
    }

    if (plan.next === "finish_replay") {
      if (!canWrite()) return false;
      // 通常の停止保存でも、本文が空の assistant は Chronicle に予約しない。
      writeAttempted = true;
      saved.push(
        await addMessage(sessionId, "assistant", "", {
          ...plan.stoppedAssistant,
          metadata: JSON.stringify({ stopped: true }),
          recordTimelapse: false,
          replaceReservedAssistant: true,
        }),
      );
    }

    if (!canWrite()) return false;
    const result = await invokeAgentRunCloseAfterPreserve({
      ...identity,
      operationId: crypto.randomUUID(),
    });
    if (
      result === "discarded" &&
      plan.next === "discard" &&
      plan.assistantMessage &&
      canWrite()
    ) {
      writeAttempted = true;
      await clearAssistantResuming(
        {
          expectedWorkspacePath: request.expectedWorkspacePath,
          projectId: request.projectId,
          sessionId,
        },
        plan.assistantMessage.id,
      );
    }
    return result === (replay ? "finished" : "discarded");
  } finally {
    try {
      // 終端の再確認で対象の回が消える前に、保存済みの行を反映する。
      if (writeAttempted && canWrite()) {
        const messages = await listMessages(sessionId).catch(() => undefined);
        if (canWrite()) showMessages(messages, saved);
      }
      const status = await refresh();
      // INSERT 後のセッション更新だけが失敗した場合も、確定した依頼文は記録する。
      if (
        pendingUser &&
        canConfirmSavedUser() &&
        typeof status === "object" &&
        status.runId === run.runId &&
        status.version === run.version &&
        status.userMessageComplete &&
        (await listMessages(sessionId).catch(() => undefined))?.some(
          pendingUser.matches,
        ) &&
        canConfirmSavedUser()
      ) {
        pendingUser.event.commit();
        pendingUser = undefined;
      }
    } finally {
      pendingUser?.event.discard();
    }
  }
}
