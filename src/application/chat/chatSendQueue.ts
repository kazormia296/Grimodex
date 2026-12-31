import { getChatInputDraftPurges } from "@/features/chat/chatInputDraftPurge";
import {
  draftScopeSlot,
  returnQueuedInput,
} from "@/features/chat/chatInputReturns";
import type { TurnControl } from "@/features/chat/turn/turnCoordinator";
import {
  captureSessionMutationAuthority,
  isSessionMutationAuthorityCurrent,
} from "./chatSessionAuthority";
import type { ChatState } from "./chatStoreTypes";
import type { ChatTurnStoreActionCompositionPorts } from "./chatTurnStoreActions";
import type { AgentRunSendOptions } from "./agentRunInterruptionEntry";

export interface QueueTurn {
  claim(control: TurnControl): void;
  current?: () => boolean;
  completed?: boolean;
}

type Item = ChatState["queuedMessages"][number] & {
  prepare?: () => Promise<boolean>;
  overrideAgentMode?: boolean;
};

export function createChatSendQueue({
  get,
  set,
  subscribe,
  turnRuntime,
}: ChatTurnStoreActionCompositionPorts) {
  const turns = new WeakMap<TurnControl, () => boolean>();
  const queues = new Map<string, ReturnType<typeof createQueue>>();
  const publish = () =>
    set({
      hasQueuedSend: queues.size > 0,
      queuedMessages: Array.from(queues.values()).flatMap((q) =>
        q.items.map(({ id, sessionId, content }) => ({
          id,
          sessionId,
          content,
        })),
      ),
    });

  function createQueue(
    sessionId: string,
    owner: TurnControl,
    current: () => boolean,
  ) {
    const state = get();
    const target = {
      sessionId,
      projectId: owner.request.projectId,
      workspacePath: owner.request.workspace?.path ?? null,
      scopeSlot: draftScopeSlot(
        state.chatScope,
        state.activeSceneId,
        state.scopeAnchorId,
      ),
    };
    const purgeIndex = getChatInputDraftPurges().length;
    const items: Item[] = [];
    let pending: Item | undefined;
    const active = (): boolean => queues.get(sessionId) === queue && current();
    const unsubscribe = subscribe(() => {
      if (!active() || owner.aborted) restore();
    });
    const close = () => {
      unsubscribe();
      queues.delete(sessionId);
      publish();
    };
    function restore() {
      if (queues.get(sessionId) !== queue) return;
      const remaining = pending ? [pending, ...items] : items;
      close();
      returnQueuedInput(
        target,
        purgeIndex,
        remaining.map((item) => item.content).join("\n\n"),
      );
    }
    async function advance(control: TurnControl, success: boolean) {
      if (owner !== control) return;
      if (!success || !active() || control.aborted) return restore();
      const item = items.shift();
      if (!item) return close();
      pending = item;
      publish();
      try {
        if (!active() || (item.prepare && !(await item.prepare())) || !active())
          return;
        await run(
          item.content,
          undefined,
          {
            overrideAgentMode: item.overrideAgentMode,
            _onAccepted: () => {
              const next = turnRuntime.coordinator.current(sessionId);
              if (!next || !active()) return;
              pending = undefined;
              owner = next;
              if (!items.length) close();
            },
          },
          () => pending !== item || active(),
        );
      } finally {
        if (pending === item) restore();
      }
    }
    const queue = {
      items,
      restore,
      advance,
      cancel(id: string) {
        const index = items.findIndex((item) => item.id === id);
        if (index < 0) return;
        items.splice(index, 1);
        if (!items.length && !pending) close();
        else publish();
      },
    };
    return queue;
  }

  let send: ChatState["sendMessage"];
  async function run(
    content: string,
    instruction?: string,
    options?: AgentRunSendOptions,
    current?: () => boolean,
  ) {
    let owner: TurnControl | undefined;
    const turn: QueueTurn = {
      current,
      claim(control) {
        owner = control;
        const state = get();
        const authority = captureSessionMutationAuthority(state);
        const { activeSceneId, threadFocusOverride } = state;
        turns.set(control, () => {
          const live = get();
          return (
            live.activeSessionId === control.sessionId &&
            live.activeSceneId === activeSceneId &&
            live.threadFocusOverride?.threadId ===
              threadFocusOverride?.threadId &&
            !live.isLoadingSessions &&
            !live.isLoadingMessages &&
            isSessionMutationAuthorityCurrent(authority, live)
          );
        });
      },
    };
    let success = false;
    try {
      await send(content, instruction, { ...options, _queueTurn: turn });
      success = !!turn.completed;
    } finally {
      if (owner?.sessionId) {
        const queue = queues.get(owner.sessionId);
        if (queue) void queue.advance(owner, success).catch(queue.restore);
      }
    }
  }

  return {
    stop(sessionId: string | null) {
      if (sessionId) queues.get(sessionId)?.restore();
    },
    stopAll() {
      for (const queue of queues.values()) queue.restore();
    },
    compose(dispatch: ChatState["sendMessage"]) {
      send = dispatch;
      return {
        queuedMessages: [],
        hasQueuedSend: false,
        cancelQueuedMessage(id: string) {
          for (const queue of queues.values()) queue.cancel(id);
        },
        async sendMessage(
          content: string,
          instruction?: string,
          options?: AgentRunSendOptions,
        ) {
          const state = get();
          const sessionId = state.activeSessionId;
          if (options?._retryTurn || options?._rateLimitRetry)
            return run(content, instruction, options);
          if (!sessionId || !state.isStreaming) {
            if (options?._onQueued || (sessionId && queues.has(sessionId)))
              return;
            return run(content, instruction, options);
          }
          const owner = turnRuntime.coordinator.current(sessionId);
          const current = owner && turns.get(owner);
          if (!owner?.transportStarted || owner.aborted || !current) {
            if (!options?._onQueued) return run(content, instruction, options);
            return;
          }
          if (
            !current() ||
            !content.trim() ||
            instruction ||
            (options?._onCliNoResponse && !options._onQueued) ||
            options?.mentionedSceneIds?.length ||
            options?.mentionedCodexIds?.length ||
            options?.relationPath ||
            options?.pageRevision ||
            options?._sourceUserMessage ||
            options?._replaceAssistantMessageId ||
            options?.interruptedContinuation ||
            options?._mastraOnly ||
            options?.beforeAdmittedSend
          )
            return;
          const queue =
            queues.get(sessionId) ?? createQueue(sessionId, owner, current);
          queues.set(sessionId, queue);
          queue.items.push({
            id: crypto.randomUUID(),
            sessionId,
            content,
            prepare: options?._prepareQueued,
            overrideAgentMode: options?.overrideAgentMode,
          });
          publish();
          options?._onQueued?.();
        },
      };
    },
  };
}
