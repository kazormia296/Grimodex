import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  roleSettingKey,
  ROLE_PROVIDERS_KEY,
} from "@/features/chat/modelRouting";
import { DEFAULT_AI_SETTINGS, useAiSettingsStore } from "@/features/chat/store";
import { resolvedChatTurnRouteAuthorityKey } from "@/features/chat/turn/resolveTurnRoute";
import type { AiSettings } from "@/features/chat/types";
import { useSettingsStore } from "@/features/settings/settingsStore";
import {
  captureAgentPreflightAuthority,
  isTurnSendConditionUnchanged,
  resolveCurrentChatTurnPolicy,
} from "./chatTurnRouting";

const SENT: AiSettings = {
  ...DEFAULT_AI_SETTINGS,
  provider: "openrouter",
  model: "openrouter/anthropic/claude-sonnet-4.6",
  thinkingEnabled: true,
  reasoningEffortOverride: "low",
};

function captureSend() {
  return {
    preflightAuthority: captureAgentPreflightAuthority(),
    turnRouteAuthorityKey: resolvedChatTurnRouteAuthorityKey(
      resolveCurrentChatTurnPolicy({ agentMode: true, ragEnabled: false })
        .route,
    ),
    agentModeForThisSend: true,
    capturedRagEnabled: false,
    useAgentPath: true,
  };
}

/** 送信を始めた後の agent の回の比較。 */
const unchangedAfterSend = (send: ReturnType<typeof captureSend>) =>
  isTurnSendConditionUnchanged(send, true);

const changeSettings = (patch: Record<string, unknown>) =>
  useAiSettingsStore.setState((state) => ({
    settings: { ...state.settings!, ...patch } as AiSettings,
  }));

describe("isTurnSendConditionUnchanged", () => {
  const previousAi = useAiSettingsStore.getState();
  const previousCache = useSettingsStore.getState().cache;

  beforeEach(() => {
    useAiSettingsStore.setState({
      settings: SENT,
      models: [],
      chatModelOverride: null,
      chatProviderOverride: null,
      chatModelVariantOverride: null,
      chatEndpointIdOverride: null,
    });
  });

  afterEach(() => {
    useAiSettingsStore.setState({
      settings: previousAi.settings,
      models: previousAi.models,
      chatModelOverride: previousAi.chatModelOverride,
      chatProviderOverride: previousAi.chatProviderOverride,
      chatModelVariantOverride: previousAi.chatModelVariantOverride,
      chatEndpointIdOverride: previousAi.chatEndpointIdOverride,
    });
    useSettingsStore.setState({ cache: previousCache });
  });

  it.each([
    ["Thinking off", { thinkingEnabled: false }],
    ["a higher reasoning effort", { reasoningEffortOverride: "high" }],
    ["the default reasoning effort", { reasoningEffortOverride: null }],
    ["no reasoning effort key", { reasoningEffortOverride: undefined }],
  ])("keeps the send condition after %s", (_label, patch) => {
    const send = captureSend();
    changeSettings(patch);
    expect(unchangedAfterSend(send)).toBe(true);
  });

  it.each([
    ["before the first send", { useAgentPath: true }, false],
    ["on a turn without the agent loop", { useAgentPath: false }, true],
  ])("compares Thinking as it is %s", (_label, turn, transportStarted) => {
    const send = { ...captureSend(), ...turn };
    expect(isTurnSendConditionUnchanged(send, transportStarted)).toBe(true);
    changeSettings({ thinkingEnabled: false });
    expect(isTurnSendConditionUnchanged(send, transportStarted)).toBe(false);
  });

  it("ignores only the key order of the settings", () => {
    const send = captureSend();
    useAiSettingsStore.setState({
      settings: Object.fromEntries(
        Object.entries(SENT).reverse(),
      ) as unknown as AiSettings,
    });
    expect(unchangedAfterSend(send)).toBe(true);
  });

  it.each<[string, Record<string, unknown>]>([
    ["provider", { provider: "anthropic" }],
    ["model", { model: "openrouter/openai/gpt-5.2" }],
    ["ollamaEndpoint", { ollamaEndpoint: "http://127.0.0.1:1" }],
    ["ollamaContextLengths", { ollamaContextLengths: { a: 1_024 } }],
    ["openaiCompatible", { openaiCompatible: { baseUrl: "http://a.test" } }],
    [
      "openaiCompatibleEndpoints",
      { openaiCompatibleEndpoints: [{ id: "a", baseUrl: "http://a.test" }] },
    ],
    [
      "activeOpenaiCompatibleEndpointId",
      { activeOpenaiCompatibleEndpointId: "a" },
    ],
    ["aiNovelist", { aiNovelist: { top_p: 0.5 } }],
    ["cli", { cli: { model: "a" } }],
    ["openrouterProviderPin", { openrouterProviderPin: "a" }],
    ["modelApiVariant", { modelApiVariant: "responses" }],
    ["toolProtocolMode", { toolProtocolMode: "hermes" }],
    ["fusion", { fusion: { preset: "a" } }],
    ["modelInfoAutoUpdate", { modelInfoAutoUpdate: false }],
    ["a setting added later", { settingAddedLater: 1 }],
  ])("reports a change of %s", (_label, patch) => {
    const send = captureSend();
    changeSettings(patch);
    expect(unchangedAfterSend(send)).toBe(false);
  });

  it.each([
    ["chatModelOverride", { chatModelOverride: "openrouter/openai/gpt-5.2" }],
    ["chatProviderOverride", { chatProviderOverride: "anthropic" as const }],
    ["chatModelVariantOverride", { chatModelVariantOverride: "v1" }],
    ["chatEndpointIdOverride", { chatEndpointIdOverride: "a" }],
  ])("reports a change of the composer %s", (_label, patch) => {
    const send = captureSend();
    useAiSettingsStore.setState(patch);
    expect(unchangedAfterSend(send)).toBe(false);
  });

  it.each([
    ["agent role model", roleSettingKey("agent")],
    ["conversation role model", roleSettingKey("conversation")],
    ["role providers", ROLE_PROVIDERS_KEY],
  ])("reports a change of the %s", (_label, key) => {
    const send = captureSend();
    useSettingsStore.setState((state) => ({
      cache: { ...state.cache, [key]: '{"agent":{"provider":"anthropic"}}' },
    }));
    expect(unchangedAfterSend(send)).toBe(false);
  });
});
