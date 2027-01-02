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
        allow: () =>
          isOwnerCurrent() &&
          !isAiFeatureBlockedByPolicy("bodyWrite", projectId) &&
          (canSend?.() ?? true),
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

// active や先頭への代替を許さず、同じ ID の URL・API 版の変更も検出する。
function titleEndpoint(settings: AiSettings, id: string | null) {
  return getOpenaiCompatibleEndpoints(settings).find(
    (endpoint) => endpoint.id === id,
  );
}

export type SessionTitleRoute = ResolvedChatTurnRoute & {
  readonly isTitleRoleCurrent?: () => boolean;
};

/** 送信開始時の題名ロール、未指定なら返事の経路を使う。取得できないときは呼び手が仮題を付ける。 */
export async function generateSessionTitle(
  userMessage: string,
  assistantReply: string,
  route: SessionTitleRoute | null,
  lang = "ja",
  projectId?: string | null,
): Promise<string | null> {
  // CLI 自体は単発送信に対応しない。応答後に追加された HTTP ロールも使わない。
  if (!route || route.provider === "cli") return null;
  try {
    const titleProjectId = requireAuditProjectId(
      projectId ?? useTreeStore.getState().projectId,
    );
    const endpoint =
      route.provider === "openai-compatible"
        ? titleEndpoint(route.effectiveSettings, route.resolvedEndpointId)
        : undefined;
    const baseUrl = endpoint?.baseUrl?.trim();
    const allow = () => {
      if (
        isAiFeatureBlockedByPolicy("chat", titleProjectId) ||
        isWriteRestrictedByLicense()
      )
        return false;
      const settings = useAiSettingsStore.getState().settings;
      if (!settings || route.isTitleRoleCurrent?.() === false) return false;
      if (!route.provider?.trim() || !route.model.trim()) return false;
      if (route.provider === "openai-compatible") {
        const current = titleEndpoint(settings, route.resolvedEndpointId);
        return (
          !!route.resolvedEndpointId?.trim() &&
          !!baseUrl &&
          current?.baseUrl?.trim() === baseUrl &&
          (current.apiVariant ?? null) === (endpoint?.apiVariant ?? null)
        );
      }
      if (route.provider === "ollama") {
        return (
          !!route.resolvedOllamaEndpoint &&
          settings.ollamaEndpoint?.trim() === route.resolvedOllamaEndpoint
        );
      }
      if (route.provider === "openrouter") {
        // 固定する上流は、送る時の設定から付く。
        return (
          (settings.openrouterProviderPin ?? null) ===
          (route.effectiveSettings.openrouterProviderPin ?? null)
        );
      }
      return true;
    };
    if (!allow()) return null;
    if (lang !== "en") await ensurePromptsForLanguage(lang);
    const { invokeSingleShotChat } = await loadSingleShotTransport();
    const thinkingParams = buildThinkingParams(
      route.model,
      getEffortForTask("session_title"),
      "omitted",
      route.effectiveSettings.thinkingEnabled,
      route.effectiveSettings,
      route.apiVariant,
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
        provider: route.provider,
        model: route.model,
        apiVariant: route.apiVariant,
        endpointId: route.resolvedEndpointId,
        expectedOllamaEndpoint: route.resolvedOllamaEndpoint,
        ...(baseUrl && { expectedOpenaiCompatibleBaseUrl: baseUrl }),
      },
      {
        projectId: titleProjectId,
        pathId: "session_title",
        ipcDispatchGuard: {
          allow,
          cancellationReason: "send-authority-lost",
        },
      },
    );
    void recordAiUsage({
      surface: "session_title",
      model: route.model,
      provider: route.provider,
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
    return null;
  }
}
