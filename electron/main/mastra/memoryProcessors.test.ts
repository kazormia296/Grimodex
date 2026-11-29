import type { MastraDBMessage } from "@mastra/core/agent";
import { afterAll, describe, expect, it, vi } from "vitest";

import { loadMastraForTest } from "./agentModel.testSupport.js";
import { createMastraMemoryConfiguration } from "./memoryConfiguration.js";

async function memoryFixture() {
  const kit = await loadMastraForTest();
  const { InMemoryStore } = await import("@mastra/core/storage");
  const { Memory } = await import("@mastra/memory");
  const { MockLanguageModelV3 } = await import("ai/test");
  const model = new MockLanguageModelV3();
  const config = createMastraMemoryConfiguration({
    enabled: true,
    primaryModel: model,
    storage: new InMemoryStore(),
    vector: false,
    backend: { memoryEmbedTexts: vi.fn() },
    language: "en",
  })!;
  // Isolate the two processors under test from semantic recall and embedding.
  config.options = { ...config.options, semanticRecall: false };
  return { kit, Memory, model, config };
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
});
