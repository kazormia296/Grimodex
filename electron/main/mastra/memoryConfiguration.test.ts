import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  createMastraMemoryConfiguration,
  resolveMemoryModel,
} from "./memoryConfiguration.js";
import type { NapiMemoryBackendLike } from "./napiMemoryBackend.js";

function memoryConfig(
  language: string,
  memoryEmbedTexts = vi.fn<NapiMemoryBackendLike["memoryEmbedTexts"]>(),
) {
  return createMastraMemoryConfiguration({
    enabled: true,
    primaryModel: { modelId: "primary" },
    backend: { memoryEmbedTexts },
    language,
    storage: {} as never,
    vector: false,
  })!;
}

function embed(config: ReturnType<typeof memoryConfig>, values: string[]) {
  const model = config.embedder;
  if (!model || typeof model === "string" || !("doEmbed" in model)) {
    throw new Error("expected a local embedding model");
  }
  return model.doEmbed({ values });
}

describe("Mastra memory configuration", () => {
  it("resolves empty memoryModel to the primary object and rejects string ids", () => {
    const primary = { modelId: "primary" };
    expect(resolveMemoryModel(primary, "")).toBe(primary);
    expect(resolveMemoryModel(primary, { modelId: "memory" })).toEqual({
      modelId: "memory",
    });
    expect(() =>
      // @ts-expect-error The typed API rejects model ids, as does the runtime.
      resolveMemoryModel(primary, "provider/model"),
    ).toThrow("Mastra memory model must be a model object");
  });

  it("does not build configuration while the M gate is closed", () => {
    expect(
      createMastraMemoryConfiguration({
        enabled: false,
        primaryModel: {},
        backend: { memoryEmbedTexts: vi.fn() },
        language: "ja",
        storage: {} as never,
        vector: false,
      }),
    ).toBeNull();
  });

  it("観察に本文を渡し、考えだけの発言は渡さない", () => {
    const om = memoryConfig("ja").options!.observationalMemory;
    if (!om || typeof om !== "object") throw new Error("expected OM config");
    const reason = { type: "reasoning", reasoning: "thought" };
    const text = { type: "text", text: "reply" };
    const messages = [
      { content: { parts: [reason, text], reasoning: "legacy" } },
      { content: { parts: [reason, { type: "step-start" }] } },
      { content: { reasoning: "legacy" } },
      { content: { content: "plain", reasoning: "legacy" } },
    ];
    const result = om.hooks!.beforeObservation!({ messages } as never);
    expect(result).toEqual({
      messages: [
        { content: { parts: [text] } },
        { content: { content: "plain" } },
      ],
    });
    expect(messages[0]!.content.parts).toEqual([reason, text]);
  });

  it("sets the active memory options explicitly", () => {
    const options = memoryConfig("ja").options!;
    expect(options.lastMessages).toBe(10);
    expect(options.generateTitle).toBe(false);
    expect(options.observationalMemory).toMatchObject({
      model: { modelId: "primary" },
      retrieval: false,
      scope: "thread",
      shareTokenBudget: false,
      observation: {
        messageTokens: 30_000,
        maxTokensPerBatch: 10_000,
        bufferTokens: false,
        bufferOnIdle: false,
        observeAttachments: false,
        observeOnContextOverflow: true,
        manageWorkingMemory: false,
        threadTitle: false,
        maxRetries: 0,
        continuationHints: true,
        failurePolicy: "abort",
      },
      reflection: {
        observationTokens: 40_000,
        maxRetries: 0,
        continuationHints: true,
        failurePolicy: "abort",
      },
    });
    expect(options.semanticRecall).toEqual({
      scope: "thread",
      topK: 4,
      messageRange: { before: 1, after: 1 },
    });
    expect(options.workingMemory).toMatchObject({
      enabled: false,
      scope: "resource",
      agentManaged: false,
      template: expect.stringMatching(/Preferences and writing style/),
    });
  });

  it.each([
    ["ja", "ja"],
    ["ja-JP", "ja"],
    ["fr", "ja"],
    ["", "ja"],
    ["EN-US", "ja"],
    ["en", "en"],
    ["en-GB", "en"],
  ])(
    "embeds project language %j with the scene index's %s model and dimension",
    async (language, embeddingLanguage) => {
      const fixture =
        embeddingLanguage === "en"
          ? "bge_small_en_v15_golden.json"
          : "ruri_v3_30m_golden.json";
      const golden = JSON.parse(
        readFileSync(path.resolve("src-tauri/tests/fixtures", fixture), "utf8"),
      ) as {
        model_id: string;
        embedding_dim: number;
        samples: { kind: string; text: string; embedding: number[] }[];
      };
      const samples = golden.samples
        .filter((sample) => sample.kind === "document")
        .slice(0, 2);
      const values = samples.map((sample) => sample.text);
      const vectors = samples.map((sample) => sample.embedding);
      // MemoryEmbeddings is returned by memoryEmbedTexts as serialized Rust JSON.
      const native = vi
        .fn<NapiMemoryBackendLike["memoryEmbedTexts"]>()
        .mockResolvedValue(
          JSON.stringify({
            modelId: golden.model_id,
            dimension: golden.embedding_dim,
            vectors,
          }),
        );
      const config = memoryConfig(language, native);
      expect(config.embeddingDimension).toBe(golden.embedding_dim);
      expect(config.embedder).toMatchObject({
        modelId: `grimodex-local-memory-${embeddingLanguage}`,
      });
      await expect(embed(config, values)).resolves.toMatchObject({
        embeddings: vectors,
      });
      expect(native).toHaveBeenCalledExactlyOnceWith(embeddingLanguage, values);
    },
  );

  it.each([
    { dimension: 384, vectors: [Array(384).fill(0)] },
    { dimension: 256, vectors: [[1]] },
    { dimension: 256, vectors: [] },
  ])(
    "rejects a Native vector batch that disagrees with the request or configured dimension",
    async (batch) => {
      const native = vi
        .fn<NapiMemoryBackendLike["memoryEmbedTexts"]>()
        .mockResolvedValue(JSON.stringify(batch));
      await expect(embed(memoryConfig("ja", native), ["本文"])).rejects.toThrow(
        "MEMORY_EMBED_INVALID_RESPONSE",
      );
    },
  );

  it("preserves the Native model-unavailable error", async () => {
    const missing = new Error("MEMORY_EMBED_MODEL_UNAVAILABLE");
    const native = vi
      .fn<NapiMemoryBackendLike["memoryEmbedTexts"]>()
      .mockRejectedValue(missing);
    await expect(embed(memoryConfig("en", native), ["story"])).rejects.toBe(
      missing,
    );
    expect(native).toHaveBeenCalledTimes(1);
  });

  it("pins the Mastra dist contract for the untyped bufferOnIdle option", () => {
    const distPath = path.resolve(
      process.cwd(),
      "node_modules/@mastra/memory/dist/src-BkElV36S.js",
    );
    expect(readFileSync(distPath, "utf8")).toContain(
      "config.observation?.bufferOnIdle ?? false",
    );
  });
});
