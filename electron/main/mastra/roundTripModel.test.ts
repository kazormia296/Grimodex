import { describe, expect, it, vi } from "vitest";
import { createRoundTripModel } from "./roundTripModel.js";

const prompt = (
  messages: readonly {
    role: "system" | "user" | "assistant";
    content: string;
  }[],
) =>
  messages.map(({ role, content }) => ({
    role,
    content: role === "system" ? content : [{ type: "text", text: content }],
  }));
const request: {
  messages: { role: "user"; content: string }[];
  marker: object;
} = { messages: [{ role: "user", content: "質問" }], marker: {} };
const auditContext = { operationId: "op-1" };
const nativeResponse = { text: "応答", untouched: { value: 7 } };
const options = (
  messages: readonly {
    role: "system" | "user" | "assistant";
    content: string;
  }[] = request.messages,
) => ({
  prompt: prompt(messages),
  abortSignal: undefined,
  providerOptions: {},
  tools: undefined,
  temperature: undefined,
  maxOutputTokens: undefined,
  topP: undefined,
  topK: undefined,
  presencePenalty: undefined,
  frequencyPenalty: undefined,
  stopSequences: undefined,
  seed: undefined,
  headers: undefined,
  responseFormat: undefined,
  allowedTools: undefined,
  download: undefined,
  include: undefined,
  instructions: undefined,
  promptId: undefined,
  telemetry: undefined,
  context: undefined,
  experimental_output: undefined,
  experimental_transform: undefined,
  experimental_providerMetadata: undefined,
  experimental_toolCallStreaming: undefined,
  experimental_include: undefined,
});

describe("round trip model strict matching", () => {
  it.each([
    [
      "先頭の system",
      [
        { role: "system", content: "指示" },
        { role: "user", content: "質問" },
      ],
    ],
    [
      "異なる system の連続",
      [
        { role: "system", content: "一" },
        { role: "system", content: "二" },
        { role: "user", content: "質問" },
      ],
    ],
    [
      "長い system",
      [
        { role: "system", content: `始${"長文\n".repeat(20000)}終` },
        { role: "user", content: "質問" },
      ],
    ],
    [
      "末尾の assistant",
      [
        { role: "system", content: "指示" },
        { role: "user", content: "質問" },
        { role: "assistant", content: "応答" },
      ],
    ],
    [
      "連続する user",
      [
        { role: "user", content: "質問" },
        { role: "user", content: "続き" },
      ],
    ],
    [
      "空の assistant",
      [
        { role: "user", content: "質問" },
        { role: "assistant", content: "" },
      ],
    ],
  ] as const)("元の形: %s", async (_name, messages) => {
    const send = vi.fn(async (value: typeof request) => {
      expect(value).toBe(request);
      return nativeResponse;
    });
    const sink = vi.fn((context: typeof auditContext) => context);
    const model = createRoundTripModel({
      messages,
      request,
      auditContext,
      send,
      sink,
    }).model;
    const result = await model.doGenerate(options(messages) as never);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toBe(request);
    expect(result.providerMetadata?.roundTrip?.response).toBe(nativeResponse);
    expect(sink).not.toHaveBeenCalled();
  });

  it.each([
    [
      "途中の system は先頭へ移る",
      [
        { role: "user", content: "質問" },
        { role: "system", content: "指示" },
        { role: "user", content: "続き" },
      ],
      [
        { role: "system", content: "指示" },
        { role: "user", content: "質問" },
        { role: "user", content: "続き" },
      ],
    ],
    [
      "同じ文の連続 system は 1 件にまとまる",
      [
        { role: "system", content: "指示" },
        { role: "system", content: "指示" },
        { role: "user", content: "質問" },
      ],
      [
        { role: "system", content: "指示" },
        { role: "user", content: "質問" },
      ],
    ],
    [
      "空の user は除かれる",
      [
        { role: "system", content: "指示" },
        { role: "user", content: "" },
      ],
      [{ role: "system", content: "指示" }],
    ],
    [
      "空の system は拒否される",
      [
        { role: "system", content: "" },
        { role: "user", content: "質問" },
      ],
      [{ role: "user", content: "質問" }],
    ],
    [
      "非空 instructions の system は前に足される",
      [
        { role: "system", content: "指示" },
        { role: "user", content: "質問" },
      ],
      [
        { role: "system", content: "追加" },
        { role: "system", content: "指示" },
        { role: "user", content: "質問" },
      ],
    ],
  ] as const)(
    "照合せず送信しない: %s",
    async (_name, original, transformed) => {
      const send = vi.fn();
      const messages = original;
      const model = createRoundTripModel({
        messages,
        request,
        auditContext,
        send,
        sink: vi.fn((x) => x),
      }).model;
      await expect(
        model.doGenerate(options(transformed) as never),
      ).rejects.toThrow("prompt mismatch");
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "異なる文の system が 2 つ",
      [
        { role: "system", content: "一" },
        { role: "system", content: "二" },
        { role: "user", content: "質問" },
      ],
      true,
      1,
    ],
    [
      "同じ文の system が 2 つ",
      [
        { role: "system", content: "指示" },
        { role: "system", content: "指示" },
        { role: "user", content: "質問" },
      ],
      false,
      0,
    ],
    [
      "system の直後が assistant",
      [
        { role: "system", content: "指示" },
        { role: "assistant", content: "取り込んだ返答" },
        { role: "user", content: "質問" },
      ],
      true,
      1,
    ],
    [
      "assistant が続く",
      [
        { role: "user", content: "質問" },
        { role: "assistant", content: "一つ目" },
        { role: "assistant", content: "二つ目" },
      ],
      true,
      1,
    ],
    [
      "空の assistant",
      [
        { role: "user", content: "質問" },
        { role: "assistant", content: "" },
      ],
      true,
      1,
    ],
  ] as const)("追加形: %s", async (_name, messages, matches, sendCount) => {
    const send = vi.fn(async (value: typeof request) => {
      expect(value).toBe(request);
      return nativeResponse;
    });
    const model = createRoundTripModel({
      messages,
      request,
      auditContext,
      send,
      sink: vi.fn((x) => x),
    }).model;
    const promptMessages =
      _name === "同じ文の system が 2 つ"
        ? [messages[0]!, messages[2]!]
        : messages;
    const call = model.doGenerate(options(promptMessages) as never);
    if (matches) {
      await expect(call).resolves.toMatchObject({
        providerMetadata: { roundTrip: { response: nativeResponse } },
      });
    } else {
      await expect(call).rejects.toThrow("prompt mismatch");
    }
    expect(send).toHaveBeenCalledTimes(sendCount);
    if (matches) expect(send.mock.calls[0]?.[0]).toBe(request);
  });

  it.each([
    [
      "D",
      {
        messages: request.messages,
        provider: "resolved-provider",
        model: "resolved-model",
      },
    ],
    [
      "A",
      {
        messages: request.messages,
        provider: "slot-provider",
        model: "slot-model",
      },
    ],
    [
      "S",
      {
        messages: request.messages,
        provider: null,
        model: null,
        systemCacheSegments: null,
        systemVolatileTail: null,
        expectedOllamaEndpoint: null,
        streamId: "chat-stream-1",
      },
    ],
    [
      "I",
      {
        messages: request.messages,
        provider: null,
        model: null,
        streamId: "inline-stream-1",
      },
    ],
  ] as const)("入力引数の key と値を保持: %s", async (shape, input) => {
    const send = vi.fn(async (value: typeof input) => {
      expect(value).toBe(input);
      return nativeResponse;
    });
    const model = createRoundTripModel({
      messages: request.messages,
      request: input,
      auditContext,
      send,
      sink: vi.fn((x) => x),
    }).model;
    await model.doGenerate(options() as never);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toBe(input);
    if (shape === "D" || shape === "A") {
      expect(input).not.toHaveProperty("systemCacheSegments");
      expect(input).not.toHaveProperty("systemVolatileTail");
      expect(input).not.toHaveProperty("expectedOllamaEndpoint");
      expect(input).not.toHaveProperty("streamId");
    } else if (shape === "S") {
      expect(input).toHaveProperty("streamId", "chat-stream-1");
    } else {
      expect(input).not.toHaveProperty("systemCacheSegments");
      expect(input).not.toHaveProperty("systemVolatileTail");
      expect(input).not.toHaveProperty("expectedOllamaEndpoint");
      expect(input).toHaveProperty("streamId", "inline-stream-1");
    }
  });

  it("Native の失敗を同じ値で呼び手へ返す", async () => {
    const failure = new Error("native failure");
    const send = vi.fn(async () => {
      throw failure;
    });
    const model = createRoundTripModel({
      messages: request.messages,
      request,
      auditContext,
      send,
      sink: vi.fn((x) => x),
    }).model;
    await expect(model.doGenerate(options() as never)).rejects.toBe(failure);
  });

  it("doStream も一致時だけ 1 回送信し、Native 応答を保つ", async () => {
    const send = vi.fn(async () => nativeResponse);
    const model = createRoundTripModel({
      messages: request.messages,
      request,
      auditContext,
      send,
      sink: vi.fn((x) => x),
    }).model;
    const result = await model.doStream(options() as never);
    expect(send).toHaveBeenCalledTimes(1);
    const chunks = [];
    for await (const chunk of result.stream) chunks.push(chunk);
    const finish = chunks.find((chunk) => chunk.type === "finish");
    expect(
      finish?.type === "finish"
        ? finish.providerMetadata?.roundTrip?.response
        : undefined,
    ).toBe(nativeResponse);
  });
});
