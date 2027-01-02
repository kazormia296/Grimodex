import { toast } from "sonner";
import i18next from "@/lib/i18n";
import {
  blockIfPolicyOff,
  isAiFeatureBlockedByPolicy,
} from "@/features/ai-policy/policyGuard";
import {
  blockIfUnlicensed,
  isWriteRestrictedByLicense,
} from "@/features/license/gate";
import * as chatApi from "@/features/chat/chatApi";
import { cliApi, codexAppApi } from "@/features/chat/lazyRuntimeApi";
import {
  resolveModelForPath,
  resolveRolePathConfig,
} from "@/features/chat/modelRouting";
import {
  executeTool,
  executeReadOnlyTool,
} from "@/features/chat/agent/toolExecutorsLazy";
import { useAiSettingsStore } from "@/features/chat/store";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import {
  getCurrentProjectId,
  getLoadedProjectId,
} from "@/application/project/currentProjectAuthority";
import { getTreeProjectId } from "@/features/tree/treeProjection";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { chatEnglishPrompts } from "./chatEnglishPrompts";
import {
  getChatApiVariant,
  isTurnConversationCurrent,
  isTurnSendConditionUnchanged,
} from "./chatTurnRouting";
import { isCapturedWorkspaceCurrent } from "./chatSessionAuthority";
import * as chatStoreSupport from "./chatStoreSupport";
import {
  withAdmittedChatTurn,
  withChatTurnAdmission,
} from "./chatTurnLifecycle";
import {
  createChatTurnStoreActions,
  type ChatTurnStoreActionCompositionPorts,
} from "./chatTurnStoreActions";
import type { ChatState } from "./chatStoreTypes";
import type { ActiveTurnStopper } from "@/lib/activeTurnStopRegistry";
import { createChatRateLimitRetry } from "./chatRateLimitRetry";
import { createChatSendQueue } from "./chatSendQueue";
import {
  afterEditDeletion,
  prepareWithSettledRows,
} from "./chatPendingEditDeletion";
import { AGENT_RUN_NOTIFY_ENABLED } from "./agentRunNotifyAvailability";
import {
  checkAgentRunEntry,
  loadAgentRunInterruptionGate,
  type AgentRunSendOptions,
} from "./agentRunInterruptionEntry";
import { notifyAgentRun } from "@/lib/agentRunNotifyApi";
import { createAgentTextBatcher } from "@/features/chat/agent/agentTextBatcher";
import { sanitizeCitations } from "@/features/chat/citationVerify";
import {
  createTurnControl,
  createTurnRequest,
  resolvedChatTurnRouteAuthorityKey,
} from "@/features/chat/turn/resolveTurnRoute";
import { adoptTurnAgentRun } from "./agentRunTurnWiring";
import {
  failureWord,
  isFinalizingWord,
  terminalWordForAgentLoop,
} from "./agentRunTerminalWord";
import { prepareChatContext } from "./chatContextPreparation";
import { createAgentSendToLLM } from "./chatAgentSendToLLM";
import { regenerationSourceUser } from "@/features/chat/chatMessageRows";
import {
  getCurrentWorkspaceIdentity,
  isCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";

type ConfiguredChatTurnActions = Pick<
  ChatState,
  | "sendMessage"
  | "queuedMessages"
  | "cancelQueuedMessage"
  | "hasQueuedSend"
  | "stopGeneration"
  | "cancelRateLimitRetry"
  | "isRateLimitRetryPending"
> & { stopConfirmedTurns: NonNullable<ActiveTurnStopper["stopAll"]> };

export function createConfiguredChatTurnStoreActions(
  ports: ChatTurnStoreActionCompositionPorts,
): ConfiguredChatTurnActions {
  const retry = createChatRateLimitRetry(ports);
  const queue = createChatSendQueue(ports);
  const actions = createChatTurnStoreActions({
    ...ports,
    prepareChatTurn: (input) => {
      const { _lastCachedModel } = ports.get();
      return prepareWithSettledRows(
        ports.get,
        () => {
          // 準備し直す時も、モデルを変えた後の最初の送信だと分かるようにする。
          if (ports.get()._lastCachedModel !== _lastCachedModel)
            ports.set({ _lastCachedModel });
          return ports.prepareChatTurn(input);
        },
        (prepared, before) => {
          const current = ports.get();
          return (
            current.agentMode === before.agentMode &&
            current.ragEnabled === before.ragEnabled &&
            current.activeSceneId === before.activeSceneId &&
            isCapturedWorkspaceCurrent(prepared.turnWorkspaceIdentity) &&
            isTurnConversationCurrent(current, getCurrentProjectId, {
              ...prepared,
              turnSessionId: prepared.activeSessionId,
              sentAgent: false,
            }) &&
            isTurnSendConditionUnchanged(prepared, false)
          );
        },
      );
    },
    retry,
    chatApi,
    cliApi,
    codexAppApi,
    useAiSettingsStore,
    executeTool,
    executeReadOnlyTool,
    recordAiUsage,
    getTreeProjectId,
    getLoadedProjectId,
    getCurrentProjectId,
    isCapturedWorkspaceCurrent,
    isTurnSendConditionUnchanged,
    blockIfPolicyOff,
    isAiFeatureBlockedByPolicy,
    blockIfUnlicensed,
    isWriteRestrictedByLicense,
    createSessionForCurrentRuntime:
      chatStoreSupport.createSessionForCurrentRuntime,
    fetchRequiredProjectContext: chatStoreSupport.fetchRequiredProjectContext,
    resolveModelForPath,
    resolveRolePathConfig,
    getChatApiVariant,
    englishPrompts: chatEnglishPrompts,
    debugLog,
    errorDetail,
    toast,
    i18next,
  });
  const compose = (
    send: ChatState["sendMessage"],
  ): ConfiguredChatTurnActions => ({
    isRateLimitRetryPending: false,
    cancelRateLimitRetry: () => retry.cancel(),
    stopConfirmedTurns(cause, controls) {
      queue.stopAll();
      retry.cancel(true);
      const { coordinator, stopSessionTurn } = ports.turnRuntime;
      for (const control of controls) {
        if (coordinator.isCurrent(control) && !control.aborted) {
          stopSessionTurn?.(control.sessionId, cause);
        }
      }
    },
    stopGeneration: (
      ...[cause, origin]: Parameters<ChatState["stopGeneration"]>
    ) => {
      queue.stop(ports.get().activeSessionId);
      retry.cancel(true);
      actions.stopGeneration(cause, origin);
    },
    ...queue.compose(
      (
        content: string,
        instruction?: string,
        options?: AgentRunSendOptions,
      ) => {
        if (!options?._rateLimitRetry && content.trim()) retry.cancel();
        // 「編集して送る」の削除が終わるまで送らない。失敗したら受け付けない。
        return afterEditDeletion(ports.get, () =>
          options?._retryTurn && !options._retryTurn.current()
            ? Promise.resolve()
            : send(content, instruction, options),
        );
      },
    ),
  });
  if (AGENT_RUN_NOTIFY_ENABLED) {
    const interruptedRunRefresh = loadAgentRunInterruptionGate().then(
      ({ observeInterruptedRuns }) =>
        observeInterruptedRuns(ports, {
          userQuestionRuntime: ports.userQuestionRuntime,
          admit: (run) => withAdmittedChatTurn(ports.turnRuntime, run),
          // 既存の依存をここで渡し、再開専用の import で起動チャンクが分割されるのを防ぐ。
          dependencies: {
            support: chatStoreSupport,
            notifyAgentRun,
            createAgentTextBatcher,
            sanitizeCitations,
            createTurnControl,
            createTurnRequest,
            resolvedChatTurnRouteAuthorityKey,
            adoptTurnAgentRun,
            failureWord,
            isFinalizingWord,
            terminalWordForAgentLoop,
            prepareChatContext,
            createAgentSendToLLM,
          },
          load: () => import("./chatAgentResumeStoreActions"),
        }),
      () => null,
    );
    const sendMessage = withChatTurnAdmission(
      actions.sendMessage,
      ports.turnRuntime,
    );
    return compose((content, instruction, options?: AgentRunSendOptions) => {
      const workspace = getCurrentWorkspaceIdentity();
      const projectId = getLoadedProjectId();
      const { interruptedContinuation, beforeAdmittedSend, ...sendOptions } =
        options ?? {};
      const admittedSend = () => {
        const result = sendMessage(content, instruction, sendOptions);
        // 終端の保存まで含む追跡 Promise が完了してから読み直す。
        const refresh = async () => {
          const refreshInterruptedRun = await interruptedRunRefresh;
          if (
            workspace &&
            isCurrentWorkspaceIdentity(workspace) &&
            projectId === getLoadedProjectId()
          ) {
            await refreshInterruptedRun?.();
          }
        };
        void result.then(refresh, refresh);
        return result;
      };
      const send = () =>
        beforeAdmittedSend
          ? beforeAdmittedSend().then((ready) => {
              if (ready) return admittedSend();
            })
          : admittedSend();
      const replacement = sendOptions._replaceAssistantMessageId;
      if (!content.trim()) return send();
      const messages = ports.get().messages;
      const source = replacement
        ? regenerationSourceUser(messages, replacement)
        : null;
      const target = replacement
        ? messages.find(({ id }) => id === replacement)
        : null;
      const targetIsCurrent = () => {
        if (sendOptions._retryTurn && !sendOptions._retryTurn.current())
          return false;
        if (interruptedContinuation) return interruptedContinuation();
        if (!replacement) return true;
        const { messages } = ports.get();
        const currentSource = regenerationSourceUser(messages, replacement);
        const currentTarget = messages.find(({ id }) => id === replacement);
        return (
          !!source &&
          !!target &&
          currentSource?.id === source.id &&
          currentSource.content === content &&
          currentSource.metadata === source.metadata &&
          currentTarget?.role === "assistant" &&
          currentTarget.content === target.content
        );
      };
      const decision = checkAgentRunEntry(
        interruptedContinuation
          ? "continue"
          : replacement
            ? "regenerate"
            : "send",
        ports.get,
        targetIsCurrent,
        () => {
          sendOptions._mastraOnly = true;
        },
      );
      // 確認待ちには送信の admission を取らない。
      return decision === true
        ? send()
        : decision.then((ok) => {
            if (ok) return send();
          });
    });
  }
  return compose(withChatTurnAdmission(actions.sendMessage, ports.turnRuntime));
}
