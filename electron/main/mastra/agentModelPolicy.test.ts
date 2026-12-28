import { expect, it, vi } from "vitest";
import { MASTRA_AGENT_TURN_PROVIDERS } from "../../shared/mastraAgentTurnWire.js";
import {
  createAgentLanguageModel,
  grimodexProviderOptions,
} from "./agentLanguageModel.js";
import { AGENT_SUPPORTED_PROVIDERS } from "./agentModelPolicy.js";
import { createMastraMemoryConfiguration } from "./memoryConfiguration.js";

const added = ["ollama", "openai-compatible", "sakana", "ai-novelist"];

it("製品の入口は従来の3提供元に限り、Agent の変換ではさらに4提供元を扱う", () => {
  expect(AGENT_SUPPORTED_PROVIDERS).toEqual([
    ...MASTRA_AGENT_TURN_PROVIDERS,
    ...added,
  ]);
});

function options(provider: string, apiVariant: string | null) {
  return {
    route: {
      provider,
      apiVariant,
      model: "test-model",
      resolvedToolProtocol: "native" as const,
      thinking: null,
      effort: null,
      reasoningEnabled: null,
      reasoningEffort: null,
      webSearch: null,
      endpointId: null,
      expectedOllamaEndpoint: null,
    },
    systemCacheSegments: null,
    systemVolatileTail: null,
  };
}

function fakeTransport() {
  return {
    originalTools: [],
    send: vi.fn(),
    audit: {
      begin: vi.fn(),
      dispatched: vi.fn(),
      complete: vi.fn(),
      fail: vi.fn(),
    },
  };
}

it.each(added)("%s は用途未指定の固定経路では送らない", async (provider) => {
  const transport = fakeTransport();
  const { model } = createAgentLanguageModel({
    ...transport,
    fixedRequestOptions: options(
      provider,
      provider === "ai-novelist" ? "v1" : null,
    ),
  });
  const config = createMastraMemoryConfiguration({
    enabled: true,
    primaryModel: model,
    summaryModels: { observer: model, reflector: model },
    backend: { memoryEmbedTexts: vi.fn() },
    language: "ja",
    storage: {} as never,
    vector: false,
  });
  expect(config?.options).toMatchObject({
    generateTitle: false,
    observationalMemory: {
      observation: { model, threadTitle: false },
      reflection: { model },
    },
  });
  await expect(model.doGenerate({ prompt: [] })).rejects.toMatchObject({
    kind: "unsupported-provider",
  });
  expect(transport.audit.begin).not.toHaveBeenCalled();
  expect(transport.send).not.toHaveBeenCalled();
});

it.each(["memory_observer", "memory_reflector"] as const)(
  "AI のべりすとの v1 以外は %s の監査・送信前に断る",
  async (memoryRole) => {
    const transport = fakeTransport();
    for (const variant of [null, "legacy", "v2"]) {
      const { model } = createAgentLanguageModel({
        ...transport,
        fixedRequestOptions: { ...options("ai-novelist", variant), memoryRole },
      });
      await expect(model.doGenerate({ prompt: [] })).rejects.toMatchObject({
        kind: "unsupported-provider",
      });
    }
    expect(transport.audit.begin).not.toHaveBeenCalled();
    expect(transport.send).not.toHaveBeenCalled();
  },
);

it.each([null, "legacy", "v2"])(
  "AI のべりすとの v1 以外は Agent で断る (%s)",
  async (variant) => {
    const transport = fakeTransport();
    const { model } = createAgentLanguageModel(transport);
    await expect(
      model.doGenerate({
        prompt: [],
        providerOptions: grimodexProviderOptions(
          options("ai-novelist", variant),
        ),
      }),
    ).rejects.toMatchObject({ kind: "unsupported-provider" });
    expect(transport.audit.begin).not.toHaveBeenCalled();
    expect(transport.send).not.toHaveBeenCalled();
  },
);
