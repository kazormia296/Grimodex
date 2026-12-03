import { computeEndpointHash } from "./agentRunEndpointHash.js";
import type { AgentRunLifecycle } from "./agentRunLifecycleRoute.js";
import { raceDeadline, TIMED_OUT } from "./workspaceSwitchOutcome.js";

const SETTINGS_DEADLINE_MS = 5_000;
const HTTP_PROVIDERS = new Set([
  "openai",
  "openrouter",
  "anthropic",
  "sakana",
  "ai-novelist",
  "ollama",
  "openai-compatible",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 200 &&
    !/[\s\p{Cc}@?#]|:\//u.test(value)
  );
}

function isConfiguredEndpoint(value: unknown): value is {
  id: string;
  baseUrl: string;
} {
  return (
    isRecord(value) &&
    isIdentifier(value.id) &&
    typeof value.baseUrl === "string"
  );
}

export function createAgentRunStartBindingResolver(deps: {
  getAiSettings(): Promise<unknown>;
}): AgentRunLifecycle["resolveStartBinding"] {
  return async ({ request }) => {
    const { provider, model, endpointId } = request;
    if (
      (provider != null && !HTTP_PROVIDERS.has(provider)) ||
      (model != null && !isIdentifier(model)) ||
      (endpointId != null && !isIdentifier(endpointId))
    )
      return undefined;

    try {
      const deadlineAt = performance.now() + SETTINGS_DEADLINE_MS;
      const raw = await raceDeadline(
        deps.getAiSettings(),
        SETTINGS_DEADLINE_MS,
      );
      if (
        raw === TIMED_OUT ||
        performance.now() >= deadlineAt ||
        typeof raw !== "string"
      ) {
        return undefined;
      }

      const settings: unknown = JSON.parse(raw);
      if (!isRecord(settings)) return undefined;
      const providerId = provider ?? settings.provider;
      const modelId = model ?? settings.model;
      // Native は設定の読取・解析に失敗すると空 model の既定値を返す。
      if (
        typeof providerId !== "string" ||
        !HTTP_PROVIDERS.has(providerId) ||
        !isIdentifier(modelId)
      )
        return undefined;

      let endpointUrl: string | null = null;
      if (providerId === "ollama") {
        if (typeof settings.ollamaEndpoint !== "string") return undefined;
        endpointUrl = settings.ollamaEndpoint;
      } else if (providerId === "openai-compatible") {
        const endpoints = settings.openaiCompatibleEndpoints;
        if (!Array.isArray(endpoints)) return undefined;
        const preferredId =
          endpointId ?? settings.activeOpenaiCompatibleEndpointId;
        // Rust と同じ順序で接続先を選び、選んだ要素だけを検証する。
        const matchingEndpoint: unknown =
          typeof preferredId === "string" && preferredId.length > 0
            ? endpoints.find(
                (entry) => isRecord(entry) && entry.id === preferredId,
              )
            : undefined;
        const endpoint =
          matchingEndpoint ?? (endpointId == null ? endpoints[0] : undefined);
        if (!isConfiguredEndpoint(endpoint)) return undefined;
        endpointUrl = endpoint.baseUrl;
      }

      const endpointHash = computeEndpointHash({ providerId, endpointUrl });
      if (!endpointHash || performance.now() >= deadlineAt) return undefined;
      return { providerId, modelId, endpointHash };
    } catch {
      return undefined;
    }
  };
}
