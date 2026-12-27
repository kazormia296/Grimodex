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
  createRecordingAudit,
  loadMastraForTest,
  type MastraTestKit,
} from "./agentModel.testSupport.js";
import type { AgentWireResponse } from "./agentWire.js";
import { createRoundTripAlphaModel } from "./roundTripAlphaModel.js";
import {
  createRoundTripContextModel,
  type RoundTripRequest,
} from "./roundTripContextModel.js";

const providers = ["anthropic", "openai", "openrouter"] as const;
const otherProviders = [
  "ollama",
  "openai-compatible",
  "sakana",
  "ai-novelist",
] as const;
const forms = ["W", "D", "A", "S", "I"] as const;
type Form = (typeof forms)[number];
const system = { role: "system", content: "s1" } as const;
const user = { role: "user", content: "u1" } as const;
const assistant = { role: "assistant", content: "a1" } as const;
const histories = {
  user: [user],
  system: [system, user],
  twoSystems: [system, { ...system, content: "s2" }, user],
  identicalSystems: [system, system, user],
  systemAssistant: [system, assistant, user],
  assistants: [user, assistant, { ...assistant, content: "a2" }, user],
  emptyAssistant: [user, { ...assistant, content: "" }, user],
  longSystem: [{ ...system, content: `s${"x".repeat(2048)}z` }, user],
  users: [user, { ...user, content: "u2" }],
};
function historyCases(names: readonly string[]) {
  return names.flatMap((provider) =>
    forms.flatMap((form) =>
      Object.entries(histories).map(([shape, messages]) => ({
        provider,
        form,
        shape,
        messages,
      })),
    ),
  );
}
const cases = historyCases(providers);
type Case = (typeof cases)[number];
const auditContext = {
  expectedWorkspacePath: "/fixture/workspace",
  projectId: "fixture-project",
  operationId: "fixture-operation",
  executionId: "exec-0",
  parentExecutionId: null,
  pathId: "fixture-path",
};
const reply: AgentWireResponse = {
  blocks: [{ type: "text", content: "r1" }],
  stopReason: "end_turn",
};

function request({ provider, form, shape, messages }: Case) {
  const stream = form === "S" || form === "I";
  const implicit = stream && shape !== "longSystem";
  const cached = shape === "longSystem" && provider !== "openai";
  return {
    messages: structuredClone(messages),
    thinking: form === "S" ? { type: "enabled" } : null,
    effort: form === "W" ? "low" : null,
    reasoningEnabled: form === "D" ? true : null,
    reasoningEffort: form === "D" ? "low" : null,
    provider: implicit ? null : provider,
    model:
      form === "A" || (form === "I" && shape === "users")
        ? "fixture-slot"
        : implicit
          ? null
          : "fixture-model",
    apiVariant: !implicit && provider === "openai" ? "responses" : null,
    endpointId: null,
    ...(form === "W" || form === "S"
      ? {
          systemCacheSegments: cached ? [messages[0].content] : null,
          systemVolatileTail: cached && stream ? "tail" : null,
          expectedOllamaEndpoint: null,
          ...(shape === "longSystem" ? { requestMaxOutputTokens: 123 } : {}),
        }
      : {}),
    ...(stream ? { streamId: auditContext.executionId } : {}),
    auditContext,
  };
}

async function capture(
  provider: string,
  form: Form,
  args: Record<string, unknown>,
  settings: object = { provider, model: "fixture-model" },
) {
  const command =
    form === "S"
      ? "send_chat_message_stream"
      : form === "I"
        ? "send_inline_ai_stream"
        : "send_chat_message";
  const calls: unknown[][] = [];
  const record = async (...values: unknown[]) => {
    calls.push(structuredClone(values));
    return JSON.stringify(reply);
  };
  const result = await dispatchInvoke(command, args, {
    backend: {
      getAiSettings: async () => JSON.stringify(settings),
      sendChatMessage: record,
      sendChatMessageStream: record,
      sendInlineAiStream: record,
    } as unknown as NapiBackendLike,
    shell: {},
    secrets: { resolveApiKeyForRequest: () => "" },
  });
  expect(result.ok).toBe(true);
  expect(calls).toHaveLength(1);
  return calls[0];
}

it("直呼びの IPC handler から Native への全引数を固定する", async () => {
  const rows = [];
  for (const example of cases) {
    const { provider, form, shape } = example;
    const nativeCall = await capture(provider, form, request(example));
    rows.push(JSON.stringify({ provider, form, shape, nativeCall }));
  }
  await expect(`[\n${rows.join(",\n")}\n]\n`).toMatchFileSnapshot(
    "./__fixtures__/wire-args-alpha-direct/captures.json",
  );
});

type LegacyRow = {
  provider: string;
  scene: "single" | "chat-sequential" | "inline";
  shape: string;
} & (
  | { status: "not-applicable" }
  | { status: "captured"; nativeCall: [RoundTripRequest, object, string] }
);
const legacy: LegacyRow[] = JSON.parse(
  readFileSync(
    new URL(
      "./__fixtures__/wire-args-alpha-four-providers/captures.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const captured = legacy.filter((row) => row.status === "captured");
const otherCases = historyCases(otherProviders);

it("追加の直呼び基準は採取済み 42 件と適用外 18 件、履歴の組合せは 180 件", () => {
  expect(captured).toHaveLength(42);
  expect(legacy.filter((row) => row.status === "not-applicable")).toHaveLength(
    18,
  );
  expect(otherCases).toHaveLength(180);
});

describe("1 往復の model", () => {
  let kit: MastraTestKit;
  beforeAll(async () => {
    kit = await loadMastraForTest();
  });
  afterAll(() => {
    expect(kit.guard.external()).toEqual([]);
  });

  async function invoke(
    model: ReturnType<typeof createRoundTripAlphaModel>["model"],
    form: Form,
    history: RoundTripRequest["messages"],
  ) {
    const agent = new kit.Agent({
      id: "fixture",
      name: "fixture",
      instructions: "",
      model,
      ...AGENT_NO_RETRY_CONFIG,
    });
    const options = { ...AGENT_CALL_OPTIONS, maxSteps: 1 };
    const messages = structuredClone(history);
    if (form === "S" || form === "I") {
      const output = await agent.stream(messages, options);
      for await (const chunk of output.fullStream) void chunk;
    } else {
      await agent.generate(messages, options);
    }
  }

  it.each(cases)("$provider/$form/$shape", async (example) => {
    const { provider, form } = example;
    const original = request(example);
    const direct = await capture(provider, form, original);
    // 元の履歴を渡さない場合の SDK による変換も観測する。
    const { messages: history, ...chatOptions } = original;
    const projected: unknown[] = [];
    const native: unknown[] = [];
    const { model } = createRoundTripAlphaModel({
      request: chatOptions,
      settingsProvider: provider,
      audit: createRecordingAudit(auditContext),
      send: async (args) => {
        projected.push(structuredClone(args));
        native.push(await capture(provider, form, args));
        return reply;
      },
    });
    await invoke(model, form, history);
    if (
      example.shape === "identicalSystems" ||
      example.shape === "assistants"
    ) {
      expect(projected).not.toStrictEqual([original]);
      expect(native).not.toStrictEqual([direct]);
      const changed = {
        ...original,
        messages:
          example.shape === "identicalSystems"
            ? [system, user]
            : [user, { role: "assistant", content: "a1\na2" }, user],
      };
      expect(projected).toStrictEqual([changed]);
      expect(native).toStrictEqual([[changed, direct[1], direct[2]]]);
    } else {
      expect(projected).toStrictEqual([original]);
      expect(native).toStrictEqual([direct]);
    }
  });

  describe.each(["alpha", "context"])("%s の元の引数", (variant) => {
    async function check(
      provider: string,
      form: Form,
      original: RoundTripRequest,
      direct: unknown[],
      settings?: object,
    ) {
      const request = structuredClone(original);
      const native: unknown[][] = [];
      const send = vi.fn(async (args: Record<string, unknown>) => {
        native.push(await capture(provider, form, args, settings));
        return reply;
      });
      const options = { request, settingsProvider: provider, send };
      const begin = vi.fn(async () => ({ auditContext: request.auditContext }));
      const { model } =
        variant === "context"
          ? createRoundTripContextModel(options)
          : createRoundTripAlphaModel({
              ...options,
              audit: {
                ...createRecordingAudit(request.auditContext),
                begin,
              },
            });
      await invoke(model, form, request.messages);
      expect(send).toHaveBeenCalledTimes(1);
      if (variant === "alpha") {
        expect(begin).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ messages: original.messages }),
        );
      }
      // 射影の全 key に加えて、余分な key がないことも確認する。
      expect(send.mock.calls[0][0]).toStrictEqual(direct[0]);
      expect(native).toStrictEqual([direct]);
      expect(JSON.stringify(native[0])).toBe(JSON.stringify(direct));
    }

    it.each(captured)(
      "$provider/$scene/$shape",
      async ({ provider, scene, nativeCall }) => {
        const form = scene === "single" ? "W" : scene === "inline" ? "I" : "S";
        const [original, settings] = nativeCall;
        const direct = await capture(
          provider,
          form,
          structuredClone(original),
          settings,
        );
        expect(direct).toStrictEqual(nativeCall);
        await check(provider, form, original, nativeCall, settings);
      },
    );

    const examples =
      variant === "alpha" ? [...cases, ...otherCases] : otherCases;
    it.each(examples)("$provider/$form/$shape", async (example) => {
      const { provider, form } = example;
      const original = request(example);
      const direct = await capture(provider, form, structuredClone(original));
      await check(provider, form, original, direct);
    });
  });

  it("変換では ChatRequest にない項目を渡さず、監査相関は begin の値を使う", async () => {
    const original = request(otherCases[0]);
    const input = {
      ...original,
      tools: [],
      webSearch: {},
      auditContext: { ...auditContext, executionId: "other" },
    };
    const send = vi.fn(async () => reply);
    const { model } = createRoundTripAlphaModel({
      request: input,
      settingsProvider: null,
      audit: createRecordingAudit(auditContext),
      send,
    });
    await invoke(model, "W", original.messages);
    expect(send).toHaveBeenCalledExactlyOnceWith(original, expect.anything());
  });

  it("同じ model からの 2 回目は監査と送信の前に拒否する", async () => {
    const audit = createRecordingAudit(auditContext);
    const send = vi.fn(async () => reply);
    const { model } = createRoundTripAlphaModel({
      request: request(cases[0]),
      settingsProvider: "anthropic",
      audit,
      send,
    });
    const call = () =>
      model.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "u1" }] }],
      });
    await call();
    await expect(call()).rejects.toMatchObject({ kind: "unsupported-request" });
    expect(audit.count("begin")).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(["cli", "unknown", "", null])(
    "対象外の提供元 %s は監査と送信の前に拒否する",
    (provider) => {
      const audit = createRecordingAudit(auditContext);
      const send = vi.fn();
      expect(() =>
        createRoundTripAlphaModel({
          request: { ...request(cases[0]), provider },
          settingsProvider: provider === null ? null : "openai",
          audit,
          send,
        }),
      ).toThrow(expect.objectContaining({ kind: "unsupported-provider" }));
      expect(audit.events).toEqual([]);
      expect(send).not.toHaveBeenCalled();
    },
  );
});
