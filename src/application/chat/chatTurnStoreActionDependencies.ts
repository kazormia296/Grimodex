import type { ChatEnglishPromptPort } from "./chatEnglishPrompts";
import type {
  blockIfPolicyOff,
  isAiFeatureBlockedByPolicy,
} from "@/features/ai-policy/policyGuard";
import type {
  blockIfUnlicensed,
  isWriteRestrictedByLicense,
} from "@/features/license/gate";
import type * as chatApi from "@/features/chat/chatApi";
import type { cliApi, codexAppApi } from "@/features/chat/lazyRuntimeApi";
import type { createChatRateLimitRetry } from "./chatRateLimitRetry";
import type {
  createSessionForCurrentRuntime,
  fetchRequiredProjectContext,
} from "./chatStoreSupport";
import type { debugLog, errorDetail } from "@/lib/debugLog";
import type {
  executeReadOnlyTool,
  executeTool,
} from "@/features/chat/agent/toolExecutors";
import type {
  getChatApiVariant,
  isTurnSendConditionUnchanged,
} from "./chatTurnRouting";
import type {
  getCurrentProjectId,
  getLoadedProjectId,
} from "@/application/project/currentProjectAuthority";
import type { getTreeProjectId } from "@/features/tree/treeProjection";
import type i18next from "@/lib/i18n";
import type { isCapturedWorkspaceCurrent } from "./chatSessionAuthority";
import type { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import type {
  resolveModelForPath,
  resolveRolePathConfig,
} from "@/features/chat/modelRouting";
import type { toast } from "sonner";
import type { useAiSettingsStore } from "@/features/chat/store";

export interface ChatTurnStoreActionDependencies {
  retry: ReturnType<typeof createChatRateLimitRetry>;
  chatApi: typeof chatApi;
  cliApi: typeof cliApi;
  codexAppApi: typeof codexAppApi;
  useAiSettingsStore: typeof useAiSettingsStore;
  executeTool: typeof executeTool;
  executeReadOnlyTool: typeof executeReadOnlyTool;
  recordAiUsage: typeof recordAiUsage;
  getTreeProjectId: typeof getTreeProjectId;
  getLoadedProjectId: typeof getLoadedProjectId;
  getCurrentProjectId: typeof getCurrentProjectId;
  isCapturedWorkspaceCurrent: typeof isCapturedWorkspaceCurrent;
  isTurnSendConditionUnchanged: typeof isTurnSendConditionUnchanged;
  blockIfPolicyOff: typeof blockIfPolicyOff;
  isAiFeatureBlockedByPolicy: typeof isAiFeatureBlockedByPolicy;
  blockIfUnlicensed: typeof blockIfUnlicensed;
  isWriteRestrictedByLicense: typeof isWriteRestrictedByLicense;
  createSessionForCurrentRuntime: typeof createSessionForCurrentRuntime;
  fetchRequiredProjectContext: typeof fetchRequiredProjectContext;
  resolveModelForPath: typeof resolveModelForPath;
  resolveRolePathConfig: typeof resolveRolePathConfig;
  getChatApiVariant: typeof getChatApiVariant;
  englishPrompts: ChatEnglishPromptPort;
  debugLog: typeof debugLog;
  errorDetail: typeof errorDetail;
  toast: typeof toast;
  i18next: typeof i18next;
}
