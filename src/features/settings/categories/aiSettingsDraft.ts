import {
  isAiRouteField,
  sameAiSettingsValue,
} from "@/../electron/shared/aiSettingsRoute";
import {
  getOpenaiCompatibleEndpoints,
  type AiSettings,
  type OpenaiCompatibleEndpoint,
} from "@/features/chat/types";
import { applyEndpointsToSettings } from "./openaiCompatibleEndpointsHelpers";

function connection(settings: AiSettings) {
  const route = Object.entries(settings).filter(
    ([key]) => key !== "aiNovelist" && isAiRouteField(key, key),
  );
  const aiNovelist = Object.entries(settings.aiNovelist ?? {}).filter(([key]) =>
    isAiRouteField("aiNovelist", key),
  );
  return {
    ...Object.fromEntries(route),
    aiNovelist: Object.fromEntries(aiNovelist),
  };
}

export function sameConnection(before: AiSettings, current: AiSettings) {
  return (
    before === current ||
    sameAiSettingsValue(connection(before), connection(current))
  );
}

// sampling の各欄に入った JSON は分解せず、欄の削除も変更として扱う。
function applyEdits<T extends object>(
  before: T,
  next: T,
  current: T,
  field?: string,
): T {
  const result = { ...current };
  const keys = Object.keys({ ...before, ...next }) as (keyof T)[];
  for (const key of keys) {
    if (
      Object.hasOwn(before, key) === Object.hasOwn(next, key) &&
      sameAiSettingsValue(before[key], next[key], field ?? String(key))
    )
      continue;
    if (Object.hasOwn(next, key)) result[key] = next[key];
    else delete result[key];
  }
  return result;
}

/** 競合後の打ち直しは同じ ID の欄だけ。既定の選択や並び順は現在のものを使う。 */
export function retypeEndpoint(
  shown: AiSettings,
  list: OpenaiCompatibleEndpoint[],
  current: AiSettings,
): AiSettings | null {
  if (current.provider !== "openai-compatible") return null;
  const previous = getOpenaiCompatibleEndpoints(shown);
  const index = list.findIndex(
    (item, i) => !sameAiSettingsValue(item, previous[i]),
  );
  if (index < 0 || list[index].id !== previous[index]?.id) return null;
  const endpoints = getOpenaiCompatibleEndpoints(current);
  const target = endpoints.find((item) => item.id === list[index].id);
  if (!target) return null;
  const edited = applyEdits(previous[index], list[index], target);
  return applyEndpointsToSettings(
    current,
    endpoints.map((item) => (item === target ? edited : item)),
    current.activeOpenaiCompatibleEndpointId ?? null,
  );
}

/** 接続の一致を確認した後で、独立して編集できる欄だけを重ね直す。 */
export function applyDraftEdits(
  before: AiSettings,
  next: AiSettings,
  current: AiSettings,
): AiSettings {
  const result = applyEdits(before, next, current);
  if (before.aiNovelist !== next.aiNovelist) {
    result.aiNovelist = applyEdits(
      before.aiNovelist ?? {},
      next.aiNovelist ?? {},
      current.aiNovelist ?? {},
    );
    if (before.aiNovelist?.sampling !== next.aiNovelist?.sampling) {
      result.aiNovelist.sampling = applyEdits(
        before.aiNovelist?.sampling ?? {},
        next.aiNovelist?.sampling ?? {},
        current.aiNovelist?.sampling ?? {},
        "sampling",
      );
    }
  }
  if (before.ollamaContextLengths !== next.ollamaContextLengths) {
    result.ollamaContextLengths = applyEdits(
      before.ollamaContextLengths ?? {},
      next.ollamaContextLengths ?? {},
      current.ollamaContextLengths ?? {},
    );
  }
  return result;
}
