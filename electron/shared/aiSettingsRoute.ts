export const AI_SETTINGS_CONFLICT = "AI_SETTINGS_CONFLICT";
export const AI_KEY_DESTINATION_CHANGED = "AI_KEY_DESTINATION_CHANGED";

export const AI_SETTINGS_FIELDS = {
  provider: "route",
  model: "route",
  modelApiVariant: "route",
  ollamaEndpoint: "route",
  openaiCompatibleEndpoints: "route",
  activeOpenaiCompatibleEndpointId: "route",
  openaiCompatible: "route",
  cli: "route",
  openrouterProviderPin: "route",
  fusion: "route",
  ollamaContextLengths: "independent",
  thinkingEnabled: "independent",
  reasoningEffortOverride: "independent",
  toolProtocolMode: "independent",
  modelInfoAutoUpdate: "independent",
  aiNovelist: {
    enableStructuredTasks: "route",
    sampling: "independent",
    multilingualMode: "independent",
  },
} as const;

export function isAiRouteField(key: string, subkey: string): boolean {
  const fields: Readonly<Record<string, unknown>> =
    key === "aiNovelist" ? AI_SETTINGS_FIELDS.aiNovelist : AI_SETTINGS_FIELDS;
  return fields[key === "aiNovelist" ? subkey : key] !== "independent";
}

// Native fills optional fields on read. Compare settings without their empty wire values.
function normalize(value: unknown): unknown {
  if (value == null || value === "" || value === false) return undefined;
  if (Array.isArray(value)) {
    const items = value.map(normalize).filter((item) => item !== undefined);
    return items.length ? items : undefined;
  }
  if (typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .flatMap((key) => {
        const item = normalize((value as Record<string, unknown>)[key]);
        return item === undefined ? [] : [[key, item]];
      });
    return entries.length ? Object.fromEntries(entries) : undefined;
  }
  return value;
}

export function sameAiSettingsValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
}
