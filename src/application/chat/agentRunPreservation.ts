import type {
  AgentRunInterruptedStatus,
  AgentRunResumeRequests,
  InterruptedSaveScope,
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
import {
  clearAssistantResuming,
  isPartialAssistant,
} from "./chatAgentResumeBatch";
import { parseMetadataRecord } from "./chatMessageMetadata";

function replyOptions(stored: ChatMessage | undefined, content: string) {
  if (!stored || !isPartialAssistant(stored.metadata))
    return { metadata: JSON.stringify({ stopped: true }) };
  if (content === stored.content || !content.startsWith(stored.content)) return;
  const metadata = parseMetadataRecord(stored.metadata);
  delete metadata.resuming;
  delete metadata.stop_reason;
  return {
    replacePartialAssistant: true,
    model: stored.model ?? undefined,
    tokensIn: stored.tokensIn ?? undefined,
    tokensOut: stored.tokensOut ?? undefined,
    metadata: JSON.stringify({ ...metadata, stopped: true }),
  };
}

export async function preserveInterruptedRun(input: {
  request: AgentRunResumeRequests["agent_run_interrupted_status"];
  run: AgentRunInterruptedStatus;
  confirmed: boolean;
  confirmedScope?: InterruptedSaveScope;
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
    userOnlyId?: string,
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
  let userOnlyId: string | undefined;
  let discarded = false;
  let storedMessages: ChatMessage[] | undefined;
  const reserve = (
    role: "user" | "assistant",
    {
      id,
      content,
      createdAt,
    }: Pick<ChatMessage, "id" | "content" | "createdAt">,
    metadata?: string,
    model?: string,
  ) => ({
    role,
    event: reserveChatMessageAdds([
      {
        projectId: request.projectId,
        sessionId,
        messageId: id,
        role,
        text: content,
        createdAt,
        ...(model ? { model } : {}),
      },
    ]),
    matches: (message: ChatMessage) =>
      message.id === id &&
      message.role === role &&
      message.content === content &&
      message.createdAt === createdAt &&
      isRetryCompatibleMetadata(metadata ?? null, message.metadata ?? null),
  });
  let pending: ReturnType<typeof reserve> | undefined;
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
      (plan.scope !== "none") !== status.contentAvailable ||
      (confirmed && !replay && plan.scope !== input.confirmedScope) ||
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
        pending = reserve("user", userMessage, metadata);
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
      pending?.event.commit();
      pending = undefined;
    }

    if (!canWrite()) return false;
    let clearId: string | undefined;
    if (plan.next === "finish_replay") {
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
    } else if (plan.scope === "user_and_assistant") {
      const { id, content, createdAt } = plan.assistantMessage;
      const stored = (await listMessages(sessionId)).find(
        (row) => row.id === id,
      );
      if (!canWrite()) return false;
      const options = replyOptions(stored, content);
      if (options) {
        pending = reserve(
          "assistant",
          plan.assistantMessage,
          options.metadata,
          stored?.model ?? undefined,
        );
        saved.push(
          await addMessage(sessionId, "assistant", content, {
            id,
            createdAt,
            recordTimelapse: false,
            replaceReservedAssistant: true,
            ...options,
          }),
        );
        pending.event.commit();
        pending = undefined;
      } else clearId = id;
    } else {
      clearId = plan.assistantMessage?.id;
      // 画面だけの返答と保存済みの行を区別できるまで閉じない。
      if (plan.scope === "user_only")
        storedMessages = await listMessages(sessionId);
    }

    if (!canWrite()) return false;
    const result = await invokeAgentRunCloseAfterPreserve({
      ...identity,
      operationId: crypto.randomUUID(),
    });
    discarded = result === "discarded";
    if (plan.next === "discard" && plan.scope === "user_only")
      userOnlyId = plan.userMessage.id;
    if (discarded && clearId && canWrite()) {
      writeAttempted = true;
      await clearAssistantResuming(
        {
          expectedWorkspacePath: request.expectedWorkspacePath,
          projectId: request.projectId,
          sessionId,
        },
        clearId,
      );
      storedMessages = await listMessages(sessionId).catch(
        () => storedMessages,
      );
    }
    return result === (replay ? "finished" : "discarded");
  } finally {
    try {
      // 破棄が確定したら、書き込みが止まっても同じ会話の表示は整理する。
      if (userOnlyId && discarded) {
        showMessages(storedMessages, saved, userOnlyId);
      } else if (!userOnlyId && writeAttempted && canWrite()) {
        const messages =
          storedMessages ??
          (await listMessages(sessionId).catch(() => undefined));
        if (canWrite()) showMessages(messages, saved);
      }
      const status = await refresh();
      // 破棄の応答だけが届かなかった場合は、回が消えたことを確認してから外す。
      if (userOnlyId && !discarded) {
        if (status === "none") showMessages(storedMessages, saved, userOnlyId);
        else if (canWrite()) showMessages(storedMessages, saved);
      }
      // セッション更新だけが失敗した場合も、保存を確認できた行は記録する。
      if (
        pending &&
        canConfirmSavedUser() &&
        typeof status === "object" &&
        status.runId === run.runId &&
        status.version === run.version &&
        (pending.role === "assistant" || status.userMessageComplete) &&
        (await listMessages(sessionId).catch(() => undefined))?.some(
          pending.matches,
        ) &&
        canConfirmSavedUser()
      ) {
        pending.event.commit();
        pending = undefined;
      }
    } finally {
      pending?.event.discard();
    }
  }
}
