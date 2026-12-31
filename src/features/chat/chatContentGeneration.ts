import { buildThinkingParams, getEffortForTask } from "./agent/modelLimits";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { requireAuditProjectId } from "@/features/ai-audit/projectScope";
import { isAiFeatureBlockedByPolicy } from "@/features/ai-policy/policyGuard";
import { isWriteRestrictedByLicense } from "@/features/license/gate";
import {
  isCurrentSynopsisOwner,
  type SynopsisContentOwner,
} from "./synopsisContentOwner";
import { getProject } from "@/features/project/api";
import { isCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  englishPromptsPending,
  ensurePromptsForLanguage,
  getPromptCatalog,
} from "@/prompts/index";
import { resolveRoleSendOverride } from "./modelRouting";
import { useAiSettingsStore } from "./store";
import type { ResolvedChatTurnRoute } from "./turn/resolveTurnRoute";
import { getOpenaiCompatibleEndpoints, type AiSettings } from "./types";
import { sanitizeSceneContent } from "./contextBuilder";
import { loadSingleShotTransport } from "./lazyTransportApi";

export type { SynopsisContentOwner } from "./synopsisContentOwner";

/**
 * B-8: One-shot synopsis generation from scene content.
 * Returns the generated synopsis text (100-200 chars).
 */
export async function generateSynopsisFromContent(
  sceneTitle: string,
  sceneContent: string,
  owner: SynopsisContentOwner,
  canSend?: () => boolean,
): Promise<string> {
  const { projectId, workspace } = owner;
  if (!workspace || requireAuditProjectId(projectId) !== projectId) {
    throw new Error();
  }
  const isOwnerCurrent = () => isCurrentSynopsisOwner(owner);
  const { invokeSingleShotChat } = await loadSingleShotTransport();
  if (!isOwnerCurrent()) throw new Error();
  const project = await getProject(projectId);
  if (!project || !isOwnerCurrent()) {
    throw new Error();
  }
  const lang = project.language ?? "ja";
  await ensurePromptsForLanguage(lang);
  if (!isOwnerCurrent()) throw new Error();
  const messages = [
    {
      role: "user",
      content: getPromptCatalog(lang).chatApi.buildSynopsisFromContentPrompt(
        sceneTitle,
        sanitizeSceneContent(sceneContent),
      ),
    },
  ];
  const ov = resolveRoleSendOverride("synopsis");
  const response = await invokeSingleShotChat(
    {
      messages,
      thinking: null,
      effort: null,
      reasoningEnabled: null,
      reasoningEffort: null,
      apiVariant: ov.apiVariant,
      model: ov.model,
      provider: ov.provider,
      endpointId: ov.endpointId,
    },
    {
      projectId,
      expectedWorkspacePath: workspace.path,
      pathId: "synopsis",
      ipcDispatchGuard: {
        allow: () => isOwnerCurrent() && (canSend?.() ?? true),
        cancellationReason: "workspace-scope-changed",
      },
    },
  );
  // 使用量の台帳は現在の DB に書く。別の DB に元の作品 ID で記録しない。
  if (isCurrentWorkspaceIdentity(workspace)) {
    void recordAiUsage({
      surface: "synopsis",
      tokensIn: response.inputTokens,
      tokensOut: response.outputTokens,
      projectId,
    });
  }
  return response.blocks
    .filter((b) => b.type === "text")
    .map((b) => (b as { type: "text"; content: string }).content)
    .join("\n");
}

// active や先頭への代替を許さず、同じ ID の URL 変更も検出する。
function endpointUrl(settings: AiSettings, id: string | null) {
  return getOpenaiCompatibleEndpoints(settings)
    .find((endpoint) => endpoint.id === id)
    ?.baseUrl?.trim();
}

/** HTTP の回は返事の経路で生成する。null は従来の仮題、undefined は題名を更新しない。 */
export async function generateSessionTitle(
  userMessage: string,
  assistantReply: string,
  target: ResolvedChatTurnRoute | string | null,
  lang = "ja",
  projectId?: string | null,
): Promise<string | null | undefined> {
  let titleProjectId: string;
  const allow = () =>
    !isAiFeatureBlockedByPolicy("chat", titleProjectId) &&
    !isWriteRestrictedByLicense();
  try {
    titleProjectId = requireAuditProjectId(
      projectId ?? useTreeStore.getState().projectId,
    );
    if (!allow()) return null;
  } catch {
    return null;
  }
  if (target === null) return undefined;
  const route = typeof target === "string" ? null : target;
  // CLI は単発送信に対応しない。明示した HTTP ロールを使う既存の回も、既定の切替後は送らない。
  const httpRoute = route?.provider === "cli" ? null : route;
  const baseUrl =
    route?.provider === "openai-compatible"
      ? endpointUrl(route.effectiveSettings, route.resolvedEndpointId)
      : undefined;
  const routeAvailable = () => {
    if (!route) return true;
    const settings = useAiSettingsStore.getState().settings;
    if (!settings) return false;
    if (route.provider === "cli") return settings.provider === "cli";
    if (!route.provider?.trim() || !route.model.trim()) return false;
    if (route.provider === "openai-compatible") {
      return (
        !!route.resolvedEndpointId?.trim() &&
        !!baseUrl &&
        endpointUrl(settings, route.resolvedEndpointId) === baseUrl
      );
    }
    if (route.provider === "ollama") {
      return (
        !!route.resolvedOllamaEndpoint &&
        settings.ollamaEndpoint?.trim() === route.resolvedOllamaEndpoint
      );
    }
    return true;
  };
  if (!routeAvailable()) return undefined;
  try {
    if (lang !== "en") await ensurePromptsForLanguage(lang);
    const { invokeSingleShotChat } = await loadSingleShotTransport();
    const ov = httpRoute
      ? {
          provider: httpRoute.provider,
          model: httpRoute.model,
          apiVariant: httpRoute.apiVariant,
          endpointId: httpRoute.resolvedEndpointId,
          expectedOllamaEndpoint: httpRoute.resolvedOllamaEndpoint,
          ...(baseUrl && { expectedOpenaiCompatibleBaseUrl: baseUrl }),
        }
      : resolveRoleSendOverride("session_title");
    if (route?.provider === "cli" && (!ov.provider || !ov.model?.trim()))
      return undefined;
    const effectiveModel =
      ov.model ?? (typeof target === "string" ? target : target.model);
    const thinkingParams = buildThinkingParams(
      effectiveModel,
      getEffortForTask("session_title"),
      "omitted",
    );
    if (englishPromptsPending(lang)) await ensurePromptsForLanguage(lang);
    const messages = [
      {
        role: "user",
        content: getPromptCatalog(lang).chatApi.buildSessionTitlePrompt(
          userMessage,
          assistantReply,
        ),
      },
    ];
    const response = await invokeSingleShotChat(
      {
        messages,
        thinking: thinkingParams.thinking ?? null,
        effort: thinkingParams.effort ?? null,
        reasoningEnabled: thinkingParams.reasoningEnabled ?? null,
        reasoningEffort: thinkingParams.reasoningEffort ?? null,
        ...ov,
      },
      {
        projectId: titleProjectId,
        pathId: "session_title",
        ipcDispatchGuard: {
          allow: () => allow() && routeAvailable(),
          cancellationReason: "send-authority-lost",
        },
      },
    );
    void recordAiUsage({
      surface: "session_title",
      model: effectiveModel,
      ...(httpRoute && { provider: httpRoute.provider }),
      projectId,
      tokensIn: response.inputTokens,
      tokensOut: response.outputTokens,
    });
    const title = response.blocks
      .filter((b) => b.type === "text")
      .map((b) => (b as { type: "text"; content: string }).content)
      .join("")
      .trim();
    return title || null;
  } catch {
    return route ? undefined : null;
  }
}
