import type { MastraDBMessage } from "@mastra/core/agent";
import type { ObservationalMemory } from "@mastra/memory/processors";
import type { MockLanguageModelV3 } from "ai/test";
import { afterAll, describe, expect, it, vi } from "vitest";

import { loadMastraForTest } from "./agentModel.testSupport.js";
import { createMastraMemoryConfiguration } from "./memoryConfiguration.js";

async function memoryFixture(
  language = "en",
  doStream?: MockLanguageModelV3["doStream"],
) {
  const kit = await loadMastraForTest();
  const { InMemoryStore } = await import("@mastra/core/storage");
  const { Memory } = await import("@mastra/memory");
  const { MockLanguageModelV3 } = await import("ai/test");
  const model = new MockLanguageModelV3({ doStream });
  const config = createMastraMemoryConfiguration({
    enabled: true,
    primaryModel: model,
    storage: new InMemoryStore(),
    vector: false,
    backend: { memoryEmbedTexts: vi.fn() },
    language,
  })!;
  // Isolate the two processors under test from semantic recall and embedding.
  config.options = { ...config.options, semanticRecall: false };
  return { kit, Memory, model, config };
}

function callSummaryRole(
  engine: ObservationalMemory,
  role: "observer" | "reflector",
) {
  const text = "The blue notebook is in the north office.";
  return role === "observer"
    ? engine.observer.call(undefined, [
        assistantMessage("note", [{ type: "text", text }]),
      ])
    : engine.reflector.call(text);
}

function assistantMessage(
  id: string,
  parts: MastraDBMessage["content"]["parts"],
): MastraDBMessage {
  return {
    id,
    threadId: "session",
    role: "assistant",
    createdAt: new Date(0),
    content: { format: 2, parts },
  };
}

function toolResult(toolCallId: string, result: string) {
  return {
    type: "tool-invocation",
    toolInvocation: {
      state: "result",
      toolName: "synthetic_lookup",
      toolCallId,
      args: { query: "synthetic-private-query" },
      result,
    },
  } as const;
}

afterAll(async () => {
  const { guard } = await loadMastraForTest();
  try {
    expect(guard.external()).toEqual([]);
  } finally {
    guard.restore();
  }
});

describe("Mastra memory processors", () => {
  // This is the exact instruction used in the first local Japanese measurement.
  const measuredInstruction =
    "日本語の創作小説の記録です。要約本文は日本語で書き、登場人物の固有名、物語中の出来事の順序、舞台の設定を正確に残してください。SDK指定のタグ名は変更しないでください。";

  it.each(["ja", "en", "other"])(
    "resolves both summary role options for %s",
    async (language) => {
      const { Memory, config } = await memoryFixture(language);
      const engine = await new Memory(config).omEngine;
      if (!engine) throw new Error("expected observational memory");
      for (const role of [
        engine.getObservationConfig(),
        engine.getReflectionConfig(),
      ]) {
        expect(role.maxRetries).toBe(0);
        expect(role.instruction).toBe(
          language === "ja" ? measuredInstruction : undefined,
        );
      }
    },
  );

  it.each(["observer", "reflector"] as const)(
    "passes the measured Japanese instruction to the %s model and propagates an ordinary failure after one call",
    async (role) => {
      const { Memory, config, model } = await memoryFixture("ja", async () => {
        throw Object.assign(new Error("synthetic model failure"), {
          statusCode: 503,
        });
      });
      const engine = await new Memory(config).omEngine;
      if (!engine) throw new Error("expected observational memory");
      await expect(callSummaryRole(engine, role)).rejects.toThrow(
        "synthetic model failure",
      );
      expect(model.doStreamCalls).toHaveLength(1);
      expect(model.doGenerateCalls).toHaveLength(0);
      expect(model.doStreamCalls[0]!.prompt).toContainEqual({
        role: "system",
        content: expect.stringContaining(measuredInstruction),
      });
    },
  );

  it.each([
    ["observer", 2],
    ["reflector", 4],
  ] as const)(
    "counts the %s SDK's separate attempts for a repeatedly degenerate output",
    async (role, attempts) => {
      const repeated =
        "- Repeated synthetic observation number one.\n- Repeated synthetic observation number two.\n".repeat(
          25,
        );
      const { Memory, config, model } = await memoryFixture("ja", async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-start", id: "reply" });
            controller.enqueue({
              type: "text-delta",
              id: "reply",
              delta: `<observations>\n${repeated}\n</observations>`,
            });
            controller.enqueue({ type: "text-end", id: "reply" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: "end_turn" },
              usage: {
                inputTokens: {
                  total: 7,
                  noCache: 7,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: { total: 6, text: 6, reasoning: 0 },
              },
            });
            controller.close();
          },
        }),
      }));
      const engine = await new Memory(config).omEngine;
      if (!engine) throw new Error("expected observational memory");
      await expect(callSummaryRole(engine, role)).rejects.toThrow(
        /degenerate output|empty output/i,
      );
      expect(model.doStreamCalls).toHaveLength(attempts);
      expect(model.doGenerateCalls).toHaveLength(0);
    },
  );

  it("X5 exposes working memory as context without an agent update tool", async () => {
    const { Memory, config } = await memoryFixture();
    const memory = new Memory(config);
    const scope = { threadId: "session", resourceId: "project" };
    const preference = "The author prefers short paragraphs.";
    await memory.updateWorkingMemory({ ...scope, workingMemory: preference });

    expect(memory.listTools()).not.toHaveProperty("updateWorkingMemory");
    const instruction = await memory.getSystemMessage(scope);
    expect(instruction).toContain(preference);
    expect(instruction).not.toContain("updateWorkingMemory");

    const agentManaged = {
      workingMemory: { enabled: true, agentManaged: true },
    };
    expect(memory.listTools(agentManaged)).toHaveProperty(
      "updateWorkingMemory",
    );
  });

  it.each([false, true])(
    "P6 builds the observer request with attachments enabled=%s",
    async (allowAttachments) => {
      const { kit, Memory, model, config } = await memoryFixture();
      if (allowAttachments) {
        // Positive control: the same two files are recognized by the SDK.
        const om = config.options?.observationalMemory;
        if (!om || typeof om !== "object")
          throw new Error("expected OM config");
        config.options = {
          ...config.options,
          observationalMemory: {
            ...om,
            observation: {
              ...om.observation,
              observeAttachments: ["image/*", "application/pdf"],
            },
          },
        };
      }
      const engine = await new Memory(config).omEngine;
      if (!engine) throw new Error("expected an observer");
      const text = "Synthetic caption for the observer.";
      const pdf = "data:application/pdf;base64,JVBERi1zeW50aGV0aWM=";
      const png = "data:image/png;base64,iVBORw0KGgo=";
      const message: MastraDBMessage = {
        id: "attached",
        threadId: "session",
        role: "user",
        createdAt: new Date(0),
        content: {
          format: 2,
          parts: [
            { type: "text", text },
            { type: "file", mimeType: "application/pdf", data: pdf },
            { type: "file", mimeType: "image/png", data: png },
            toolResult("read", "synthetic-private-attachment-result"),
          ],
        },
      };
      // Capture the actual Observer input before Agent.stream can start a model.
      const stop = new Error("captured observer request");
      using stream = vi
        .spyOn(kit.Agent.prototype, "stream")
        .mockRejectedValue(stop);
      await expect(engine.observer.call(undefined, [message])).rejects.toBe(
        stop,
      );
      expect(stream).toHaveBeenCalledTimes(1);
      const request = stream.mock.calls[0]![0];
      const serialized = JSON.stringify(request);
      expect(serialized).toContain(text);
      expect(serialized).not.toContain("synthetic-private-attachment-result");
      if (allowAttachments) {
        expect(request).toMatchObject([
          {
            role: "user",
            content: expect.arrayContaining([
              expect.objectContaining({
                type: "file",
                data: pdf,
                mimeType: "application/pdf",
              }),
              expect.objectContaining({
                type: "image",
                image: png,
                mimeType: "image/png",
              }),
            ]),
          },
        ]);
      } else {
        expect(serialized).not.toMatch(/"type":"(?:file|image)"/);
        expect(serialized).not.toContain(pdf.split(",")[1]);
        expect(serialized).not.toContain(png.split(",")[1]);
      }
      expect(model.doStreamCalls).toHaveLength(0);
      expect(model.doGenerateCalls).toHaveLength(0);
    },
  );

  it.each([true, false])(
    "builds the same-turn Observer input with its tool filter enabled=%s",
    async (filterEnabled) => {
      const { kit, Memory, config } = await memoryFixture();
      if (!filterEnabled) {
        // Positive control uses the same SDK formatter and messages.
        const om = config.options?.observationalMemory;
        if (!om || typeof om !== "object")
          throw new Error("expected OM config");
        config.options = {
          ...config.options,
          observationalMemory: { ...om, hooks: {} },
        };
      }
      const engine = await new Memory(config).omEngine;
      if (!engine) throw new Error("expected an observer");
      const first = toolResult("one", "synthetic-private-result");
      const second = toolResult("two", "synthetic-private-original");
      const mixed = assistantMessage("mixed", [
        { type: "text", text: "Opening prose." },
        { type: "step-start" },
        {
          ...first,
          toolInvocation: { ...first.toolInvocation, state: "call" },
        },
        first,
        { type: "step-start" },
        {
          ...second,
          providerMetadata: {
            mastra: {
              modelOutput: {
                type: "text",
                value: "synthetic-private-provider",
              },
            },
          },
        },
        {
          ...first,
          toolInvocation: {
            ...first.toolInvocation,
            toolCallId: "three",
            state: "output-error",
            errorText: "synthetic-private-failure",
          },
        },
        {
          ...first,
          toolInvocation: {
            ...first.toolInvocation,
            toolCallId: "four",
            state: "output-denied",
            approval: {
              id: "approval",
              approved: false,
              reason: "synthetic-private-denial",
            },
          },
        },
        { type: "text", text: "Closing prose." },
      ]);
      // The Native MP-9 checkpoint stores a format-2 tool-invocation result.
      const checkpoint = assistantMessage("checkpoint", [
        toolResult("five", "synthetic-private-checkpoint"),
      ]);
      const legacy = assistantMessage("legacy", []);
      // Native returns old content objects verbatim, including rows without parts.
      Reflect.deleteProperty(legacy.content, "parts");
      legacy.content.toolInvocations = [first.toolInvocation];
      legacy.content.content = "synthetic-private-fallback";
      const legacyResult = assistantMessage("legacy-result", []);
      legacyResult.type = "tool-result";
      legacyResult.content.content = "synthetic-private-envelope";
      const plain = assistantMessage("plain", []);
      Reflect.deleteProperty(plain.content, "parts");
      plain.content.content = "Next turn.";
      const messages = [mixed, checkpoint, legacy, legacyResult, plain];
      const original = structuredClone(messages);
      const stop = new Error("captured observer request");
      using stream = vi
        .spyOn(kit.Agent.prototype, "stream")
        .mockRejectedValue(stop);
      await expect(engine.observer.call(undefined, messages)).rejects.toBe(
        stop,
      );
      expect(stream).toHaveBeenCalledTimes(1);
      const request = JSON.stringify(stream.mock.calls[0]![0]);
      expect(request).toMatch(/Opening prose\..*Closing prose\..*Next turn\./s);
      if (filterEnabled) {
        expect(request).not.toMatch(/synthetic-private-|synthetic_lookup/);
        expect(messages).toStrictEqual(original);
      } else {
        for (const key of [
          "query",
          "result",
          "provider",
          "failure",
          "denial",
          "checkpoint",
          "fallback",
          "envelope",
        ]) {
          expect(request).toContain(`synthetic-private-${key}`);
        }
      }
    },
  );

  it("skips tool-only batches in the single- and multi-thread Observer", async () => {
    const { kit, Memory, config } = await memoryFixture();
    const engine = await new Memory(config).omEngine;
    if (!engine) throw new Error("expected an observer");
    const onlyTools = assistantMessage("step", [
      { type: "step-start" },
      toolResult("one", "synthetic-private-checkpoint"),
    ]);
    onlyTools.content.content = "synthetic-private-fallback";
    // Raw Core parts can occur in old JSON. The pinned observer formatter has
    // no text representation for either of these part types.
    const raw = assistantMessage("raw-core-parts", []);
    raw.content.parts = JSON.parse(
      '[{"type":"tool-call","toolName":"raw_lookup","args":{"query":"raw private query"}},{"type":"tool-result","toolName":"raw_lookup","result":"raw private result"}]',
    );
    const messages = [onlyTools, raw];
    const original = structuredClone(messages);
    using stream = vi.spyOn(kit.Agent.prototype, "stream");
    await expect(engine.observer.call(undefined, messages)).resolves.toEqual({
      observations: "",
    });
    const grouped = await engine.observer.callMultiThread(
      undefined,
      new Map([["session", messages]]),
      ["session"],
    );
    expect(grouped.results.get("session")).toEqual({ observations: "" });
    expect(stream).not.toHaveBeenCalled();
    expect(messages).toStrictEqual(original);
  });
});
