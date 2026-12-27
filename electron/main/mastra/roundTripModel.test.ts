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
