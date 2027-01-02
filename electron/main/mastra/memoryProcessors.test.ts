import type { MastraDBMessage } from "@mastra/core/agent";
import type { ObservationalMemory } from "@mastra/memory/processors";
import type { MockLanguageModelV3 } from "ai/test";
import { afterAll, describe, expect, it, vi } from "vitest";

import {
  createRecordingAudit,
  loadMastraForTest,
} from "./agentModel.testSupport.js";
import type { AgentWireArgs } from "./agentWire.js";
import { createAgentLanguageModel } from "./agentLanguageModel.js";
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

async function seedAuthorPreference(memory: import("@mastra/memory").Memory) {
  const scope = { threadId: "session", resourceId: "project" };
  const store = await memory.storage.getStore("memory");
  if (!store) throw new Error("expected memory storage");
  const preference = "The author prefers short paragraphs.";
  await store.saveResource({
    resource: {
      id: scope.resourceId,
      workingMemory: preference,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    },
  });
  return { scope, store, preference };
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

  it.each(["observer", "reflector"] as const)(
    "checks %s admission before its audit and sends through its fixed model only",
    async (role) => {
      await loadMastraForTest();
      const { InMemoryStore } = await import("@mastra/core/storage");
      const { Memory } = await import("@mastra/memory");
      const events: string[] = [];
      let admitted = false;
      const modelFor = (name: "observer" | "reflector") => {
        const pathId = `memory_${name}`;
        const { model } = createAgentLanguageModel({
          originalTools: [],
          fixedRequestOptions: {
            route: {
              provider: "anthropic",
              model: name,
              thinking: null,
              effort: null,
              reasoningEnabled: null,
              reasoningEffort: null,
              apiVariant: null,
              webSearch: null,
              endpointId: null,
              expectedOllamaEndpoint: null,
            },
            systemCacheSegments: null,
            systemVolatileTail: null,
          },
          assertSendAllowed() {
            if (!admitted) throw new Error("MEMORY_CONSENT_REQUIRED");
            events.push(`${name}:authorized`);
          },
          audit: {
            async begin(request) {
              expect(request.model).toBe(name);
              expect(request.tools).toEqual([]);
              events.push(`${name}:begin`);
              return {
                auditContext: {
                  expectedWorkspacePath: "/synthetic",
                  projectId: "fiction",
                  executionId: name,
                  operationId: name,
                  parentExecutionId: null,
                  pathId,
                },
              };
            },
            async dispatched() {
              events.push(`${name}:dispatched`);
            },
            async complete() {
              events.push(`${name}:completed`);
            },
            async fail() {
              events.push(`${name}:failed`);
            },
          },
          async send(request) {
            events.push(`${name}:send`);
            expect(request.auditContext.pathId).toBe(pathId);
            expect(JSON.stringify(request.messages)).toContain("blue notebook");
            return {
              blocks: [
                {
                  type: "text",
                  content:
                    "<observations>\n- The blue notebook is in the north office.\n</observations>",
                },
              ],
              stopReason: "end_turn",
              inputTokens: 15,
              outputTokens: 12,
            };
          },
        });
        return model;
      };
      const observer = modelFor("observer");
      const reflector = modelFor("reflector");
      const config = createMastraMemoryConfiguration({
        enabled: true,
        language: "en",
        primaryModel: observer,
        summaryModels: { observer, reflector },
        semanticRecall: false,
        storage: new InMemoryStore(),
        vector: false,
        backend: { memoryEmbedTexts: vi.fn() },
      });
      const engine = await new Memory(config!).omEngine;
      if (!engine) throw new Error("expected observational memory");

      await expect(callSummaryRole(engine, role)).rejects.toThrow(
        "MEMORY_CONSENT_REQUIRED",
      );
      expect(events).toEqual([]);
      admitted = true;
      await callSummaryRole(engine, role);
      expect(events).toEqual(
        ["authorized", "begin", "dispatched", "send", "completed"].map(
          (step) => `${role}:${step}`,
        ),
      );
    },
  );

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
        expect(role.modelSettings).toEqual({});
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
    const { scope, preference } = await seedAuthorPreference(memory);
    // Explicit inspection only. Agent turns use the factory defaults.
    const memoryConfig = {
      workingMemory: {
        enabled: true,
        scope: "resource" as const,
        agentManaged: false,
      },
      readOnly: true,
    };
    expect(memory.listTools(memoryConfig)).not.toHaveProperty(
      "updateWorkingMemory",
    );
    const instruction = await memory.getSystemMessage({
      ...scope,
      memoryConfig,
    });
    expect(instruction).toContain(preference);
    expect(instruction).not.toMatch(
      /updateWorkingMemory|updated automatically/i,
    );

    const agentManaged = {
      workingMemory: { enabled: true, agentManaged: true },
    };
    expect(memory.listTools(agentManaged)).toHaveProperty(
      "updateWorkingMemory",
    );
  });

  it.each(["ollama", "openai-compatible", "sakana", "ai-novelist"])(
    "%s は空の見出しの自動生成を呼ばず、要約と見直しだけを送る",
    async (provider) => {
      const kit = await loadMastraForTest();
      const { InMemoryStore } = await import("@mastra/core/storage");
      const { Memory } = await import("@mastra/memory");
      const { createSummaryModel } = await import("./agentRuntime.js");
      let stopReason = "end_turn";
      const send = vi.fn(async (_args: AgentWireArgs) => ({
        blocks: [
          {
            type: "text" as const,
            content: "<observations>\n- Blue notebook.\n</observations>",
          },
        ],
        stopReason,
      }));
      const guard = vi.fn();
      const role = (pathId: "memory_observer" | "memory_reflector") =>
        createSummaryModel(pathId, {
          admittedAtTurnStart: true,
          assertSendAllowed: guard,
          audit: createRecordingAudit({
            expectedWorkspacePath: "/synthetic",
            projectId: "project",
            operationId: "memory",
            parentExecutionId: null,
            pathId,
          }),
          send,
          route: {
            provider,
            model: "test-model",
            apiVariant: provider === "ai-novelist" ? "v1" : null,
            endpointId: null,
            expectedOllamaEndpoint: null,
            thinking: null,
            effort: null,
            reasoningEnabled: null,
            reasoningEffort: null,
            webSearch: null,
          },
        });
      const observer = role("memory_observer");
      const reflector = role("memory_reflector");
      // 引数が object でない道具を返した要約は、応答の失敗にする。
      send.mockResolvedValueOnce({
        blocks: [{ type: "tool_use", id: "call", name: "x", input: "x" }],
        stopReason: "tool_use",
      } as never);
      await expect(
        observer.doGenerate({
          prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        }),
      ).rejects.toThrow(/malformed tool_use block/);
      send.mockClear();
      guard.mockClear();
      const memory = new Memory(
        createMastraMemoryConfiguration({
          enabled: true,
          primaryModel: observer,
          summaryModels: { observer, reflector },
          language: "ja",
          storage: new InMemoryStore(),
          semanticRecall: false,
          vector: false,
          backend: { memoryEmbedTexts: vi.fn() },
        })!,
      );
      const scope = { threadId: "session", resourceId: "project" };
      await memory.createThread({ ...scope, title: "" });
      const { MockLanguageModelV4 } = await import("ai/test");
      const model = new MockLanguageModelV4({
        doGenerate: {
          content: [{ type: "text", text: "Reply" }],
          finishReason: { unified: "stop", raw: "end_turn" },
          usage: {
            inputTokens: { total: 7, noCache: 7, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 6, text: 6, reasoning: 0 },
          },
          warnings: [],
        },
      });
      const agent = new kit.Agent({
        id: "test",
        name: "test",
        instructions: "Reply.",
        memory,
        model,
      });
      using title = vi.spyOn(agent, "generateTitleFromUserMessage");
      const tasks: Promise<unknown>[] = [];
      await agent.generate("Hello", {
        memory: { thread: scope.threadId, resource: scope.resourceId },
        serverless: {
          waitUntil: (task) => {
            tasks.push(task);
          },
        },
      });
      await Promise.all(tasks);
      expect(title).not.toHaveBeenCalled();
      expect(model.doGenerateCalls).toHaveLength(1);
      expect(model.doStreamCalls).toHaveLength(0);
      expect(guard).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect((await memory.getThreadById(scope))?.title).toBe("");

      // 同じモデルが実際に動くことと、要約に見出しの指示が混ざらないことも確認する。
      const engine = await memory.omEngine;
      if (!engine) throw new Error("expected observational memory");
      await callSummaryRole(engine, "observer");
      await callSummaryRole(engine, "reflector");
      expect(send.mock.calls.map(([args]) => args.auditContext.pathId)).toEqual(
        ["memory_observer", "memory_reflector"],
      );
      expect(JSON.stringify(send.mock.calls[0]![0].messages)).not.toContain(
        "thread-title",
      );

      // 途中で切れた・内容の制限・提供元の失敗で終わった要約も、普通に終わった時と同じく 1 回だけ送る。
      for (stopReason of ["length", "content_filter", "error"]) {
        for (const name of ["observer", "reflector"] as const) {
          send.mockClear();
          await callSummaryRole(engine, name);
          expect(send).toHaveBeenCalledOnce();
        }
      }
    },
  );

  it("keeps an existing author preference out of the turn and skips automatic titles while the manual editor is pending", async () => {
    const reply = "A synthetic reply.";
    const { Memory, config, kit } = await memoryFixture();
    const { MockLanguageModelV4 } = await import("ai/test");
    const model = new MockLanguageModelV4({
      doGenerate: {
        content: [{ type: "text", text: reply }],
        finishReason: { unified: "stop", raw: "end_turn" },
        usage: {
          inputTokens: { total: 7, noCache: 7, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 6, text: 6, reasoning: 0 },
        },
        warnings: [],
      },
    });
    const memory = new Memory(config);
    const { scope, store, preference } = await seedAuthorPreference(memory);
    await memory.createThread({ ...scope, title: "" });
    const agent = new kit.Agent({
      id: "author-memory-test",
      name: "Author memory test",
      instructions: "Reply to the user.",
      memory,
      model,
    });
    const input = "Describe the library.";
    const finishTasks: Promise<unknown>[] = [];
    const result = await agent.generate(input, {
      memory: { thread: scope.threadId, resource: scope.resourceId },
      serverless: {
        waitUntil: (task) => {
          finishTasks.push(task);
        },
      },
    });
    await Promise.all(finishTasks);
    expect(result.text).toBe(reply);
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(model.doStreamCalls).toHaveLength(0);
    const request = model.doGenerateCalls[0]!;
    const prompt = JSON.stringify(request.prompt);
    expect(prompt).toContain(input);
    expect(prompt).not.toMatch(
      /WORKING_MEMORY_SYSTEM_INSTRUCTION|updated automatically/i,
    );
    expect(prompt).not.toContain(preference);
    for (const name of [
      "updateWorkingMemory",
      "manageWorkingMemory",
      "setWorkingMemory",
    ]) {
      expect(memory.listTools()).not.toHaveProperty(name);
      expect(request.tools?.map((tool) => tool.name) ?? []).not.toContain(name);
    }
    expect(await memory.getSystemMessage(scope)).toBeNull();
    expect((await memory.getThreadById(scope))?.title).toBe("");
    expect(
      await memory.getWorkingMemory({
        ...scope,
        memoryConfig: { workingMemory: { enabled: true, scope: "resource" } },
      }),
    ).toBe(preference);
    const history = await store.listMessages({ threadId: scope.threadId });
    expect(history.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
    ]);
    expect(
      await store.getObservationalMemory(scope.threadId, scope.resourceId),
    ).toMatchObject(scope);
    const om = await memory.omEngine;
    if (!om) throw new Error("expected observational memory");
    expect(
      om.getObservationConfig().extractors.map((extractor) => extractor.slug),
    ).not.toContain("working-memory");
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
      const observer = stream.mock.contexts[0];
      if (!(observer instanceof kit.Agent))
        throw new Error("expected observer agent");
      const instructions = await observer.getInstructions();
      expect(instructions).toEqual(expect.stringContaining("observations"));
      expect(instructions).not.toContain("thread-title");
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
      const reason = {
        type: "reasoning" as const,
        reasoning: "synthetic-private-reason",
        details: [],
      };
      mixed.content.parts.push(reason);
      const prose = assistantMessage("prose", [
        reason,
        { type: "text", text: "Visible." },
      ]);
      const messages = [mixed, checkpoint, legacy, legacyResult, plain, prose];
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
      expect(request).toContain("Visible.");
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
      { type: "reasoning", reasoning: "reason-only", details: [] },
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
