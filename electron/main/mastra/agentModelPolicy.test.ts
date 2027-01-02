import { expect, it, vi } from "vitest";
import { MASTRA_AGENT_TURN_PROVIDERS } from "../../shared/mastraAgentTurnWire.js";
import {
  createAgentLanguageModel,
  grimodexProviderOptions,
} from "./agentLanguageModel.js";
import {
  AGENT_SUPPORTED_PROVIDERS,
  assertSupportedAgentProvider,
} from "./agentModelPolicy.js";
import { createMastraMemoryConfiguration } from "./memoryConfiguration.js";

const added = ["ollama", "openai-compatible", "sakana", "ai-novelist"];

it("Agent の wire と変換の提供元は順序も一致する", () => {
  expect(MASTRA_AGENT_TURN_PROVIDERS).toEqual(AGENT_SUPPORTED_PROVIDERS);
});

it.each(["anthropic", "openai", "openrouter"])(
  "%s は省略・Hermes・用途未指定の固定経路でも許可する",
  (provider) => {
    expect(assertSupportedAgentProvider(provider)).toBe(provider);
    expect(
      assertSupportedAgentProvider(provider, {
        apiVariant: null,
        resolvedToolProtocol: "hermes",
      }),
    ).toBe(provider);
    expect(
      assertSupportedAgentProvider(provider, { apiVariant: null }, {}),
    ).toBe(provider);
  },
);

it.each(added)("%s は Hermes の Agent では許可しない", (provider) => {
  expect(() =>
    assertSupportedAgentProvider(provider, {
      apiVariant: provider === "ai-novelist" ? "v1" : null,
      resolvedToolProtocol: "hermes",
    }),
  ).toThrow(expect.objectContaining({ kind: "unsupported-provider" }));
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

it.each(added)("Agent オフでは native でも %s に送らない", async (provider) => {
  const transport = fakeTransport();
  const { model } = createAgentLanguageModel({ ...transport, agentOff: true });
  await expect(
    model.doGenerate({
      prompt: [],
      providerOptions: grimodexProviderOptions(
        options(provider, provider === "ai-novelist" ? "v1" : null),
      ),
    }),
  ).rejects.toMatchObject({ kind: "unsupported-provider" });
  expect(transport.audit.begin).not.toHaveBeenCalled();
  expect(transport.send).not.toHaveBeenCalled();
});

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
