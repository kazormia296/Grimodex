import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  dispatchInvoke,
  type NapiBackendLike,
} from "../../shared/ipcContract.js";
import {
  AGENT_CALL_OPTIONS,
  AGENT_NO_RETRY_CONFIG,
} from "./agentModelPolicy.js";
import {
  loadMastraForTest,
  type MastraTestKit,
} from "./agentModel.testSupport.js";
import type { AgentWireResponse } from "./agentWire.js";
import {
  createRoundTripContextModel,
  type RoundTripRequest,
} from "./roundTripContextModel.js";

type Capture = {
  provider: string;
  form: "W" | "D" | "A" | "S" | "I";
  shape: string;
  nativeCall: [RoundTripRequest, { provider: string; model: string }, string];
};
const captures: Capture[] = JSON.parse(
  readFileSync(
    new URL(
      "./__fixtures__/wire-args-alpha-direct/captures.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const reply: AgentWireResponse = {
  blocks: [{ type: "text", content: "r1" }],
  stopReason: "end_turn",
};

function projectChatRequest(args: Record<string, unknown>) {
  const keys = [
    "streamId",
    "messages",
    "thinking",
    "effort",
    "reasoningEnabled",
    "reasoningEffort",
    "systemCacheSegments",
    "apiVariant",
    "systemVolatileTail",
    "model",
    "provider",
    "endpointId",
    "expectedOllamaEndpoint",
    "requestMaxOutputTokens",
    "auditContext",
    "callerIdentity",
  ];
  return Object.fromEntries(
    keys
      .filter((key) => Object.hasOwn(args, key))
      .map((key) => [key, args[key]]),
  );
}

it("直呼びの基準は 3 提供元 × 5 形 × 9 履歴を網羅する", () => {
  const expected = ["anthropic", "openai", "openrouter"].flatMap((provider) =>
    ["W", "D", "A", "S", "I"].flatMap((form) =>
      [
        "user",
        "system",
        "twoSystems",
        "identicalSystems",
        "systemAssistant",
        "assistants",
        "emptyAssistant",
        "longSystem",
        "users",
      ].map((shape) => `${provider}/${form}/${shape}`),
    ),
  );
  const actual = captures.map(
    ({ provider, form, shape }) => `${provider}/${form}/${shape}`,
  );
  expect(actual.sort()).toStrictEqual(expected.sort());
});

describe("元の引数を保持する 1 往復の model", () => {
  let kit: MastraTestKit;
  beforeAll(async () => {
    kit = await loadMastraForTest();
  });
  afterAll(() => {
    expect(kit.guard.external()).toEqual([]);
  });

  it.each(captures)(
    "$provider/$form/$shape",
    async ({ provider, form, nativeCall }) => {
      const request = structuredClone(nativeCall[0]);
      const originalMessages = request.messages;
      const command =
        form === "S"
          ? "send_chat_message_stream"
          : form === "I"
            ? "send_inline_ai_stream"
            : "send_chat_message";
      const calls: unknown[][] = [];
      const record = async (...args: unknown[]) => {
        calls.push(structuredClone(args));
        return JSON.stringify(reply);
      };
      const send = vi.fn(async (args: RoundTripRequest) => {
        const result = await dispatchInvoke(command, args, {
          backend: {
            getAiSettings: async () =>
              JSON.stringify({ provider, model: "fixture-model" }),
            sendChatMessage: record,
            sendChatMessageStream: record,
            sendInlineAiStream: record,
          } as unknown as NapiBackendLike,
          shell: {},
          secrets: { resolveApiKeyForRequest: () => "" },
        });
        expect(result.ok).toBe(true);
        return reply;
      });
      const { model } = createRoundTripContextModel({
        request,
        settingsProvider: provider,
        send,
      });
      const agent = new kit.Agent({
        id: "fixture",
        name: "fixture",
        instructions: "",
        model,
        ...AGENT_NO_RETRY_CONFIG,
      });
      const messages = structuredClone(originalMessages);
      const options = { ...AGENT_CALL_OPTIONS, maxSteps: 1 };
      if (form === "S" || form === "I") {
        const output = await agent.stream(messages, options);
        for await (const chunk of output.fullStream) void chunk;
      } else {
        await agent.generate(messages, options);
      }
      expect(send).toHaveBeenCalledTimes(1);
      const sent = send.mock.calls[0][0];
      expect(sent).toBe(request);
      expect(sent.messages).toBe(originalMessages);
      expect(projectChatRequest(sent)).toStrictEqual(
        projectChatRequest(nativeCall[0]),
      );
      expect(calls).toStrictEqual([nativeCall]);
    },
  );

  it("別の prompt でも元の引数だけを送り、同じ回の再送を拒否する", async () => {
    const request = structuredClone(captures[0].nativeCall[0]);
    const send = vi.fn(async () => reply);
    const { model } = createRoundTripContextModel({
      request,
      settingsProvider: null,
      send,
    });
    const prompt = [{ role: "system" as const, content: "different" }];
    await model.doGenerate({ prompt });
    await expect(model.doStream({ prompt })).rejects.toMatchObject({
      kind: "unsupported-request",
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      captures[0].nativeCall[0],
      expect.anything(),
    );
  });

  it.each([
    "ollama",
    "openai-compatible",
    "sakana",
    "ai-novelist",
    "cli",
    null,
  ])("対象外の提供元 %s は送信前に拒否する", (provider) => {
    const send = vi.fn();
    const request = captures[0].nativeCall[0];
    for (const explicit of [true, false]) {
      expect(() =>
        createRoundTripContextModel({
          request: { ...request, provider: explicit ? provider : null },
          settingsProvider: explicit && provider !== null ? "openai" : provider,
          send,
        }),
      ).toThrow(expect.objectContaining({ kind: "unsupported-provider" }));
    }
    expect(send).not.toHaveBeenCalled();
  });
});
