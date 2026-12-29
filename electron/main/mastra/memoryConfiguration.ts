import type { MastraDBMessage } from "@mastra/core/agent";
import type { Memory } from "@mastra/memory";

import type { NapiMemoryBackendLike } from "./napiMemoryBackend.js";
import observationInstructionJa from "./observationInstructionJa.json" with { type: "json" };

export const MEMORY_RECENT_MESSAGES = 10;

type MemoryOptions = NonNullable<
  NonNullable<ConstructorParameters<typeof Memory>[0]>["options"]
>;
type ObservationalMemoryOptions = Exclude<
  MemoryOptions["observationalMemory"],
  boolean | undefined
>;

// dist/src-BkElV36S.js reads config.observation?.bufferOnIdle ?? false; the public type omits it.
type ExplicitMemoryOptions = MemoryOptions & {
  observationalMemory: object & {
    observation: object & { bufferOnIdle: false };
  };
};

export interface MemoryConfigurationInput {
  readonly enabled: boolean;
  readonly primaryModel: object;
  readonly memoryModel?: object | "" | null;
  readonly summaryModels?: {
    readonly observer: object;
    readonly reflector: object;
    readonly observerAvailable?: boolean;
    readonly reflectorAvailable?: boolean;
  };
  readonly semanticRecall?: false;
  readonly backend: Pick<NapiMemoryBackendLike, "memoryEmbedTexts">;
  readonly language: string;
  readonly storage: NonNullable<
    ConstructorParameters<typeof Memory>[0]
  >["storage"];
  readonly vector: NonNullable<
    ConstructorParameters<typeof Memory>[0]
  >["vector"];
}

export function resolveMemoryModel(
  primaryModel: object,
  memoryModel?: object | "" | null,
): object;
export function resolveMemoryModel(
  primaryModel: unknown,
  memoryModel?: unknown,
): object {
  const resolved =
    memoryModel === "" || memoryModel == null ? primaryModel : memoryModel;
  if (typeof resolved !== "object" || resolved === null) {
    throw new TypeError("Mastra memory model must be a model object");
  }
  return resolved;
}

function beforeObservation({ messages }: { messages: MastraDBMessage[] }) {
  const observed = messages.flatMap((message) => {
    if (message.type === "tool-call" || message.type === "tool-result")
      return [];
    const { content } = message;
    // Older stored content may consist solely of a text or toolInvocations field.
    const sourceParts = Array.isArray(content.parts) ? content.parts : [];
    if (
      !content.toolInvocations?.length &&
      !sourceParts.some((part) =>
        ["tool-invocation", "tool-call", "tool-result"].includes(part.type),
      )
    ) {
      const parts = sourceParts.filter((part) => part.type !== "reasoning");
      if (parts.length === sourceParts.length && !("reasoning" in content))
        return [message];
      if (
        !content.content &&
        !parts.some((part) => ["text", "file", "image"].includes(part.type))
      )
        return [];
      const visible = { ...content };
      delete visible.reasoning;
      if (Array.isArray(content.parts)) visible.parts = parts;
      return [{ ...message, content: visible }];
    }
    // Rebuild mixed messages from observer-visible parts. The SDK can also read
    // legacy content when parts is empty, or a tool's provider-specific output.
    const parts = sourceParts.filter((part) =>
      ["text", "file", "image"].includes(part.type),
    );
    if (!parts.length) return [];
    return [
      {
        ...message,
        content: { format: content.format, parts, metadata: content.metadata },
      },
    ];
  });
  // The Observer's token counter annotates both messages and their parts.
  return { messages: structuredClone(observed) };
}

export function createMastraMemoryConfiguration(
  input: MemoryConfigurationInput,
): NonNullable<ConstructorParameters<typeof Memory>[0]> | null {
  if (!input.enabled) return null;
  const { language } = input;
  // Match spec_for_language in grimodex-semantic for both model selection and index dimensions.
  const embeddingLanguage = language.startsWith("en") ? "en" : "ja";
  const embeddingDimension = embeddingLanguage === "en" ? 384 : 256;
  const embedder = {
    specificationVersion: "v2" as const,
    provider: "grimodex",
    modelId: `grimodex-local-memory-${embeddingLanguage}`,
    maxEmbeddingsPerCall: 64,
    supportsParallelCalls: false,
    async doEmbed({ values }: { values: string[] }) {
      const result = JSON.parse(
        await input.backend.memoryEmbedTexts(embeddingLanguage, values),
      ) as { dimension?: unknown; vectors?: unknown } | null;
      if (
        result?.dimension !== embeddingDimension ||
        !Array.isArray(result.vectors) ||
        result.vectors.length !== values.length ||
        !result.vectors.every(
          (row): row is number[] =>
            Array.isArray(row) &&
            row.length === embeddingDimension &&
            row.every(Number.isFinite),
        )
      ) {
        throw new Error("MEMORY_EMBED_INVALID_RESPONSE");
      }
      return { embeddings: result.vectors };
    },
  };
  const summaryOptions = {
    maxRetries: 0,
    // The supplied Native models own sampling and output limits.
    modelSettings: {},
    continuationHints: true,
    instruction: language === "ja" ? observationInstructionJa : undefined,
  } satisfies ObservationalMemoryOptions["observation"] &
    ObservationalMemoryOptions["reflection"];
  const options: ExplicitMemoryOptions = {
    lastMessages: MEMORY_RECENT_MESSAGES,
    generateTitle: false,
    observationalMemory: {
      ...(input.summaryModels
        ? {}
        : { model: resolveMemoryModel(input.primaryModel, input.memoryModel) }),
      retrieval: false,
      scope: "thread",
      shareTokenBudget: false,
      hooks: { beforeObservation },
      observation: {
        ...summaryOptions,
        messageTokens: 30_000,
        maxTokensPerBatch: 10_000,
        bufferTokens: false,
        observeAttachments: false,
        observeOnContextOverflow: true,
        manageWorkingMemory: false,
        threadTitle: false,
        bufferOnIdle: false,
        ...(input.summaryModels ? { model: input.summaryModels.observer } : {}),
        failurePolicy:
          input.summaryModels?.observerAvailable === false
            ? "continue"
            : "abort",
      },
      reflection: {
        ...summaryOptions,
        observationTokens: 40_000,
        ...(input.summaryModels
          ? { model: input.summaryModels.reflector }
          : {}),
        failurePolicy:
          input.summaryModels?.reflectorAvailable === false
            ? "continue"
            : "abort",
      },
    },
    semanticRecall: input.semanticRecall ?? {
      scope: "thread",
      topK: 4,
      messageRange: { before: 1, after: 1 },
    },
    workingMemory: {
      // Keep author preferences out of model input until the manual editor is available.
      enabled: false,
      scope: "resource",
      agentManaged: false,
      template:
        "# Preferences and writing style\n- Preferences:\n- Writing style:",
    },
  } as ExplicitMemoryOptions;
  return {
    storage: input.storage,
    vector: input.vector,
    options,
    embedder,
    embeddingDimension,
  };
}
