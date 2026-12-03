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
} from "@/features/chat/agent/toolExecutors";
import { useAiSettingsStore } from "@/features/chat/store";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import {
  getCurrentProjectId,
  getLoadedProjectId,
} from "@/application/project/currentProjectAuthority";
import { getTreeProjectId } from "@/features/tree/treeProjection";
import { getPromptCatalog } from "@/prompts/index";
import { debugLog, errorDetail } from "@/lib/debugLog";
import {
  getChatApiVariant,
  isTurnSendConditionUnchanged,
} from "./chatTurnRouting";
import { isCapturedWorkspaceCurrent } from "./chatSessionAuthority";
import {
  createSessionForCurrentRuntime,
  fetchRequiredProjectContext,
} from "./chatStoreSupport";
import { withChatTurnAdmission } from "./chatTurnLifecycle";
import {
  createChatTurnStoreActions,
  type ChatTurnStoreActionCompositionPorts,
} from "./chatTurnStoreActions";
import type { ChatState } from "./chatStoreTypes";

export function createConfiguredChatTurnStoreActions(
  ports: ChatTurnStoreActionCompositionPorts,
): Pick<ChatState, "sendMessage" | "stopGeneration"> {
  const actions = createChatTurnStoreActions({
    ...ports,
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
    createSessionForCurrentRuntime,
    fetchRequiredProjectContext,
    resolveModelForPath,
    resolveRolePathConfig,
    getChatApiVariant,
    getPromptCatalog,
    debugLog,
    errorDetail,
    toast,
    i18next,
  });
  return {
    ...actions,
    sendMessage: withChatTurnAdmission(actions.sendMessage, ports.turnRuntime),
  };
}
