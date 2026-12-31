import { toast } from "sonner";
import { aiFailureToastText, turnErrorText } from "./chatStoreSupport";
import { getChatInputDraftPurges } from "@/features/chat/chatInputDraftPurge";
import { isChatInputDraftPurged } from "@/features/chat/chatInputDraftStorage";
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
  control?: TurnControl;
  prepare?: () => Promise<boolean>;
  overrideAgentMode?: boolean;
  onCliNoResponse?: AgentRunSendOptions["_onCliNoResponse"];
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
    let resume: (() => void) | undefined;
    const unsubscribe = subscribe((state) => {
      if (!active() || owner.aborted) {
        restore();
        // 通常の Mastra は会話切替を許す。列から開始した未受理の回だけを止める。
        if (pending?.control) turnRuntime.coordinator.abort(pending.control);
      } else if (!state.isLoadingSessions) resume?.();
    });
    const close = () => {
      unsubscribe();
      resume?.();
      queues.delete(sessionId);
      publish();
    };
    function restore(first = pending) {
      if (queues.get(sessionId) !== queue) return;
      const remaining = first ? [first, ...items] : items;
      close();
      returnQueuedInput(
        target,
        purgeIndex,
        remaining.map((item) => item.content).join("\n\n"),
      );
    }
    async function advance(
      control: TurnControl,
      success: boolean,
    ): Promise<void> {
      if (owner !== control) return;
      if (!success || !active() || control.aborted) return restore();
      // 一覧の読込だけでは会話は変わらない。準備中に開いた場合も読込後に再確認する。
      while (active() && get().isLoadingSessions) {
        await new Promise<void>((resolve) => {
          resume = resolve;
        });
        resume = undefined;
      }
      if (!active()) return restore();
      const item = items.shift();
      if (!item) return close();
      pending = item;
      publish();
      try {
        if (!active() || (item.prepare && !(await item.prepare())) || !active())
          return;
        if (get().isLoadingSessions) {
          pending = undefined;
          items.unshift(item);
          publish();
          return advance(control, success);
        }
        await run(
          item.content,
          undefined,
          {
            overrideAgentMode: item.overrideAgentMode,
            _onCliNoResponse: (id, returnAs) => {
              if (returnAs)
                return item.onCliNoResponse?.(id, returnAs) ?? false;
              if (isChatInputDraftPurged(target, purgeIndex)) return false;
              // 受理で元の列が閉じた後に、同じ回に後続が並ぶこともある。
              const following = queues.get(sessionId);
              if (following?.owns(item.control)) following.restore(item);
              else returnQueuedInput(target, purgeIndex, item.content);
              return true;
            },
            _onAccepted: () => {
              const next = turnRuntime.coordinator.current(sessionId);
              if (!next || !active()) return;
              pending = undefined;
              owner = next;
              if (!items.length) close();
            },
          },
          { item, current: () => pending !== item || active() },
        );
      } finally {
        if (pending === item) restore();
      }
    }
    const queue = {
      items,
      owns: (control?: TurnControl) => owner === control,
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
    queued?: { item: Item; current(): boolean },
  ) {
    let owner: TurnControl | undefined;
    const turn: QueueTurn = {
      current: queued?.current,
      claim(control) {
        owner = control;
        if (queued) queued.item.control = control;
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
            !live.isLoadingMessages &&
            isSessionMutationAuthorityCurrent(authority, live)
          );
        });
      },
    };
    const request = { ...options, _queueTurn: turn };
    const notify = options?._onCliNoResponse;
    if (!queued && notify) {
      request._onCliNoResponse = (id, returnAs) => {
        if (returnAs) return notify(id, returnAs);
        // 一件目は入力欄が元のノードを持つ。先に同じ回の後続を返しておく。
        const following = queues.get(id);
        if (following?.owns(owner)) following.restore();
        return notify(id);
      };
    }
    let success = false;
    try {
      await send(content, instruction, request);
      success = !!turn.completed;
    } finally {
      if (owner?.sessionId) {
        const queue = queues.get(owner.sessionId);
        if (queue)
          void queue.advance(owner, success).catch((error) => {
            queue.restore();
            toast.error(
              aiFailureToastText("chat.sendFailed", turnErrorText(error)),
            );
          });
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
          // 準備中に列へ入れるのは入力欄からの明示的な操作だけ。受理通知からの再入は除く。
          if (
            !owner ||
            owner.aborted ||
            !current ||
            (!owner.transportStarted && !options?._onQueued)
          ) {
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
            onCliNoResponse: options?._onCliNoResponse,
            overrideAgentMode: options?.overrideAgentMode,
          });
          publish();
          options?._onQueued?.();
        },
      };
    },
  };
}
