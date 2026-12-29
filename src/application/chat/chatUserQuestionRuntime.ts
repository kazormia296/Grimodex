import type {
  ChatStoreActionPorts,
  ChatStoreSet,
} from "./chatStoreActionPorts";
import type { ChatState, PendingUserQuestion } from "./chatStoreTypes";
import {
  buildAskUserResult,
  dismissedAskUserResult,
} from "@/features/chat/agent/askUser";
import type { ToolResult } from "@/features/chat/agent/agentTypes";

type SessionId = PendingUserQuestion["sessionId"];
type Resolve = (result: ToolResult) => void;

export interface ChatUserQuestionRuntime {
  register: (
    question: PendingUserQuestion,
    resolve: Resolve,
    set: ChatStoreSet,
  ) => void;
  resolve: (sessionId: SessionId, result: ToolResult) => void;
  cancel: (sessionId: SessionId, toolCallId?: string) => void;
}

export function createChatUserQuestionRuntime(): ChatUserQuestionRuntime {
  // 並列の道具呼び出しでも、各会話の先頭だけを表示する。
  const queues = new Map<
    SessionId,
    { question: PendingUserQuestion; resolve: Resolve; set: ChatStoreSet }[]
  >();
  const publish = (set: ChatStoreSet) => {
    const pendingUserQuestionBySession = new Map<
      SessionId,
      PendingUserQuestion
    >();
    for (const [id, queue] of queues)
      pendingUserQuestionBySession.set(id, queue[0]!.question);
    set({ pendingUserQuestionBySession });
  };
  return {
    register(question, resolve, set) {
      const queue = queues.get(question.sessionId) ?? [];
      queue.push({ question, resolve, set });
      if (queue.length > 1) return;
      queues.set(question.sessionId, queue);
      publish(set);
    },
    resolve(sessionId, result) {
      const queue = queues.get(sessionId);
      const head = queue?.[0];
      if (!queue || !head || head.question.toolCallId !== result.toolCallId)
        return;
      queue.shift();
      if (!queue.length) queues.delete(sessionId);
      publish(head.set);
      head.resolve(result);
    },
    cancel(sessionId, toolCallId) {
      const queue = queues.get(sessionId);
      if (!queue) return;
      const index =
        toolCallId === undefined
          ? 0
          : queue.findIndex(
              ({ question }) => question.toolCallId === toolCallId,
            );
      if (index < 0) return;
      const removed = queue.splice(
        index,
        toolCallId === undefined ? queue.length : 1,
      );
      if (!queue.length) queues.delete(sessionId);
      if (index === 0) publish(removed[0]!.set);
      for (const { question, resolve } of removed) {
        resolve(
          dismissedAskUserResult(question.toolCallId, question.dismissNote),
        );
      }
    },
  };
}

export function createChatUserQuestionStoreActions(
  ports: Pick<ChatStoreActionPorts, "get"> & {
    runtime: ChatUserQuestionRuntime;
    abortTurn: (sessionId: SessionId) => void;
  },
): Pick<
  ChatState,
  "resolveUserQuestion" | "dismissUserQuestion" | "_cancelPendingUserQuestion"
> {
  const { get, runtime } = ports;
  return {
    resolveUserQuestion: (answer, expected) => {
      const { activeSessionId, pendingUserQuestionBySession } = get();
      const pending = pendingUserQuestionBySession.get(activeSessionId);
      if (!pending || (expected && pending !== expected)) return;
      runtime.resolve(
        activeSessionId,
        buildAskUserResult(pending.toolCallId, answer, pending.dismissNote),
      );
    },
    dismissUserQuestion: (expected) => {
      get().resolveUserQuestion({ answers: [], dismissed: true }, expected);
    },
    _cancelPendingUserQuestion: (
      sessionId = get().activeSessionId,
      options,
    ) => {
      if (!get().pendingUserQuestionBySession.has(sessionId)) return;
      if (options?.stopTurn !== false) ports.abortTurn(sessionId);
      runtime.cancel(sessionId);
    },
  };
}
