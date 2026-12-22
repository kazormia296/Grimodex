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

// Native fills optional fields on read. Keep array positions and opaque sampling JSON.
function normalize(value: unknown, field = "", arrayItem = false): unknown {
  const strict = [
    "sampling",
    "thinkingEnabled",
    "modelInfoAutoUpdate",
  ].includes(field);
  const keepEmpty = arrayItem || (strict && value !== null);
  if (!keepEmpty && (value == null || value === "" || value === false))
    return undefined;
  if (Array.isArray(value)) {
    return value.length || keepEmpty
      ? value.map((item) => normalize(item, field, true))
      : undefined;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort()
      .flatMap((key) => {
        const item = normalize(record[key], strict ? field : key, strict);
        return item === undefined ? [] : [[key, item]];
      });
    return entries.length || keepEmpty
      ? Object.fromEntries(entries)
      : undefined;
  }
  return value;
}

export function sameAiSettingsValue(
  left: unknown,
  right: unknown,
  field?: string,
): boolean {
  const normalized = JSON.stringify(normalize(left, field));
  return normalized === JSON.stringify(normalize(right, field));
}
