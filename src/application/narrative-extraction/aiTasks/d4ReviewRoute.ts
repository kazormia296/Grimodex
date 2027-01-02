import { resolveOutputBudgetPlan } from "@/features/ai-context/outputBudget";
import {
  getRegistryModelCaps,
  startRegistryModelCapsLoad,
} from "@/features/chat/agent/registryModelCaps";
import { resolveRoleSendOverride } from "@/features/chat/modelRouting";
import { resolveChatAuditRoute } from "@/features/chat/singleShotTransport";
import { useAiSettingsStore } from "@/features/chat/store";
import {
  AI_PROVIDERS,
  getOpenaiCompatibleEndpoints,
} from "@/features/chat/types";
import { capLimitsFor } from "../d4SendLimits";

// 能力表の読み込み中に設定が変わっても、別の送信先へ振り替えない。
export async function resolvePlotReviewRoute() {
  const settings = useAiSettingsStore.getState().settings;
  if (!settings) return null;
  const route = resolveChatAuditRoute({
    ...resolveRoleSendOverride("plot_thread_propose"),
  });
  const provider = AI_PROVIDERS.find((name) => name === route.provider);
  const { model, endpointId, apiVariant } = route;
  if (!provider || !model?.trim() || provider === "cli") return null;
  // Fusion の参加モデルは送信時の設定から決まる。
  if (
    provider === "openrouter" &&
    /^(?:openrouter\/)+fusion$/.test(model.trim())
  )
    return null;
  const pin = settings.openrouterProviderPin;
  const ollama =
    provider === "ollama" ? settings.ollamaEndpoint?.trim() : undefined;
  if (provider === "ollama" && !ollama) return null;
  const endpoint =
    provider === "openai-compatible"
      ? getOpenaiCompatibleEndpoints(settings).find(
          (item) => item.id === endpointId,
        )
      : undefined;
  const baseUrl = endpoint?.baseUrl.trim();
  const variant = endpoint?.apiVariant ?? null;
  if (provider === "openai-compatible" && (!baseUrl || !endpointId?.trim()))
    return null;
  const isCurrent = () => {
    const now = useAiSettingsStore.getState().settings;
    if (!now) return false;
    if (provider === "openrouter") return now.openrouterProviderPin === pin;
    if (provider !== "openai-compatible") return true;
    const current = getOpenaiCompatibleEndpoints(now).find(
      (item) => item.id === endpointId,
    );
    return (
      current?.baseUrl.trim() === baseUrl &&
      (current?.apiVariant ?? null) === variant
    );
  };

  await startRegistryModelCapsLoad();
  const caps = getRegistryModelCaps(provider, model);
  const max = caps?.maxOutputTokens;
  const contextWindow = caps?.contextWindow ?? endpoint?.customMaxContext;
  const limits = capLimitsFor(max);
  const maxCandidates = limits.kind === "decided" ? limits.maxCandidates : 14;
  // 小さいモデルも共通の出力予算を使い、入力が収まる範囲なら断らない。
  const visible =
    limits.kind === "decided"
      ? limits.outputCap
      : max && max >= 64_000
        ? 64_000
        : undefined;
  const budget = contextWindow
    ? resolveOutputBudgetPlan({
        provider,
        model,
        apiVariant,
        contextWindow,
        modelMaxOutputTokens: max ?? endpoint?.customMaxOutput,
        defaultVisibleOutputTokens: visible,
      })
    : null;
  const outputCap = max
    ? (budget?.requestMaxOutputTokens ?? visible ?? max)
    : undefined;
  const inputBudget =
    contextWindow && budget
      ? contextWindow - budget.responseReservationTokens
      : undefined;
  return {
    provider,
    model,
    endpointId,
    apiVariant,
    ollama,
    baseUrl,
    isCurrent,
    maxCandidates,
    outputCap,
    inputBudget,
  } as const;
}
