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

      const result = resolveAgentRunBinding(JSON.parse(raw), request);
      return performance.now() < deadlineAt &&
        result &&
        result.reason === undefined
        ? result
        : undefined;
    } catch {
      return undefined;
    }
  };
}

export function resolveAgentRunBinding(
  settings: unknown,
  {
    provider,
    model,
    endpointId,
  }: {
    provider?: string | null;
    model?: string | null;
    endpointId?: string | null;
  },
) {
  if (!isRecord(settings)) return;
  const providerId = provider ?? settings.provider;
  const modelId = model ?? settings.model;
  if (typeof providerId !== "string" || !HTTP_PROVIDERS.has(providerId))
    return { reason: "provider_unavailable" } as const;
  if (!isIdentifier(modelId)) return { reason: "model_unavailable" } as const;
  if (endpointId != null && !isIdentifier(endpointId))
    return { reason: "route_unavailable" } as const;

  let endpointUrl: string | null = null;
  if (providerId === "ollama") {
    if (typeof settings.ollamaEndpoint !== "string")
      return { reason: "route_unavailable" } as const;
    endpointUrl = settings.ollamaEndpoint;
  } else if (providerId === "openai-compatible") {
    const endpoints = settings.openaiCompatibleEndpoints;
    if (!Array.isArray(endpoints))
      return { reason: "route_unavailable" } as const;
    const preferredId = endpointId ?? settings.activeOpenaiCompatibleEndpointId;
    // Native と同じ順序で接続先を選び、選んだ要素だけを検証する。
    const matchingEndpoint: unknown =
      typeof preferredId === "string" && preferredId.length > 0
        ? endpoints.find((entry) => isRecord(entry) && entry.id === preferredId)
        : undefined;
    const endpoint =
      matchingEndpoint ?? (endpointId == null ? endpoints[0] : undefined);
    if (!isConfiguredEndpoint(endpoint))
      return { reason: "route_unavailable" } as const;
    endpointUrl = endpoint.baseUrl;
  }

  const endpointHash = computeEndpointHash({ providerId, endpointUrl });
  return endpointHash
    ? { providerId, modelId, endpointHash }
    : ({ reason: "route_unavailable" } as const);
}
