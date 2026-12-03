import { afterEach, describe, expect, it, vi } from "vitest";
import { computeEndpointHash } from "./agentRunEndpointHash.js";
import type { AgentRunLifecycle } from "./agentRunLifecycleRoute.js";
import { createAgentRunStartBindingResolver } from "./agentRunStartBinding.js";

type StartInput = Parameters<AgentRunLifecycle["resolveStartBinding"]>[0];

const settings = {
  provider: "openai",
  model: "saved-model",
  ollamaEndpoint: "http://LOCALHOST:11434/",
  openaiCompatibleEndpoints: [
    { id: "first", baseUrl: "https://first.test/v1", apiVariant: "v1" },
    {
      id: "active",
      baseUrl: "https://active.test/v1",
      apiVariant: "responses",
    },
  ],
  activeOpenaiCompatibleEndpointId: "active",
  modelApiVariant: "responses",
};
const start: StartInput["request"] = {
  event: "start",
  operationId: "operation",
  projectId: "project",
  expectedWorkspacePath: "/workspace",
  chatSessionId: "chat",
  userMessageId: "user",
  assistantMessageId: "assistant",
};
const invalidIdentifiers = [
  "https://u:p@example.test/v1?key=dummy",
  "model://example.test",
  "https:/example.test/v1",
  "http:/h",
  "x:/y",
  "user@model",
  "model?key=dummy",
  "model#private",
  "model name",
  "model\u0000name",
  "model\u0085name",
  "a".repeat(201),
];

function fixture(overrides: Record<string, unknown> = {}) {
  const getAiSettings = vi
    .fn<() => Promise<unknown>>()
    .mockResolvedValue(JSON.stringify({ ...settings, ...overrides }));
  const resolveStartBinding = createAgentRunStartBindingResolver({
    getAiSettings,
  });
  return {
    getAiSettings,
    resolve: (request: Partial<StartInput["request"]> = {}) =>
      resolveStartBinding({ senderId: 7, request: { ...start, ...request } }),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("AgentRun の開始時の束縛", () => {
  it("既定の provider と model を使い、設定は開始時に一度だけ読む", async () => {
    const { getAiSettings, resolve } = fixture();
    expect(getAiSettings).not.toHaveBeenCalled();
    await expect(resolve({ provider: null, model: null })).resolves.toEqual({
      providerId: "openai",
      modelId: "saved-model",
      endpointHash: computeEndpointHash({
        providerId: "openai",
        endpointUrl: null,
      }),
    });
    expect(getAiSettings).toHaveBeenCalledTimes(1);
  });

  it.each(["openai", "openrouter", "anthropic", "sakana", "ai-novelist"])(
    "固定 URL の %s と一時選択の model を束縛する",
    async (provider) => {
      const { resolve } = fixture();
      await expect(
        resolve({ provider, model: "temporary-model" }),
      ).resolves.toEqual({
        providerId: provider,
        modelId: "temporary-model",
        endpointHash: computeEndpointHash({
          providerId: provider,
          endpointUrl: null,
        }),
      });
    },
  );

  it("Sakana の API 設定を切り替えても同じハッシュになる", async () => {
    const provider = "sakana";
    const model = "sakana/fugu";
    const before = await fixture({
      provider,
      model,
      modelApiVariant: "responses",
    }).resolve();
    expect(before?.endpointHash).toMatch(/^[a-f0-9]{64}$/);
    for (const modelApiVariant of ["v1", {}]) {
      await expect(
        fixture({ provider, model, modelApiVariant }).resolve(),
      ).resolves.toEqual(before);
    }
  });

  it("Ollama の保存済み URL を正規化して束縛する", async () => {
    const { resolve } = fixture();
    await expect(resolve({ provider: "ollama" })).resolves.toEqual({
      providerId: "ollama",
      modelId: "saved-model",
      endpointHash: computeEndpointHash({
        providerId: "ollama",
        endpointUrl: "http://localhost:11434",
      }),
    });
  });

  it.each([
    ["first", "active", "first"],
    [undefined, "active", "active"],
    [undefined, undefined, "first"],
    [undefined, null, "first"],
    [undefined, "", "first"],
    [undefined, "removed", "first"],
    [undefined, "unused id", "first"],
    [undefined, 1, "first"],
  ])(
    "OpenAI 互換の指定 ID %s・active %s から %s を選ぶ",
    async (endpointId, active, expected) => {
      const { resolve } = fixture({ activeOpenaiCompatibleEndpointId: active });
      const providerId = "openai-compatible";
      await expect(
        resolve({ provider: providerId, endpointId }),
      ).resolves.toEqual({
        providerId,
        modelId: "saved-model",
        endpointHash: computeEndpointHash({
          providerId,
          endpointUrl: `https://${expected}.test/v1`,
        }),
      });
    },
  );

  it("保存済みの active ID に一致する接続先の ID が不正なら束縛しない", async () => {
    const { resolve } = fixture({
      provider: "openai-compatible",
      activeOpenaiCompatibleEndpointId: "bad id",
      openaiCompatibleEndpoints: [
        settings.openaiCompatibleEndpoints[0],
        { ...settings.openaiCompatibleEndpoints[1], id: "bad id" },
      ],
    });
    await expect(resolve()).resolves.toBeUndefined();
  });

  it("不正な active ID に一致する接続先がなければ先頭を束縛する", async () => {
    const provider = "openai-compatible";
    const { resolve } = fixture({
      provider,
      activeOpenaiCompatibleEndpointId: "bad id",
      openaiCompatibleEndpoints: [settings.openaiCompatibleEndpoints[0]],
    });
    await expect(resolve()).resolves.toMatchObject({
      endpointHash: computeEndpointHash({
        providerId: provider,
        endpointUrl: "https://first.test/v1",
      }),
    });
  });

  it.each([
    ["first", "active", "first"],
    [undefined, undefined, "first"],
    [undefined, "active", "active"],
  ])(
    "未選択の接続先が不正でも指定 ID %s・active %s から %s を束縛する",
    async (endpointId, active, expected) => {
      const providerId = "openai-compatible";
      const { resolve } = fixture({
        openaiCompatibleEndpoints: [
          settings.openaiCompatibleEndpoints[0],
          { id: "unused id", baseUrl: null },
          null,
          settings.openaiCompatibleEndpoints[1],
        ],
        activeOpenaiCompatibleEndpointId: active,
      });
      await expect(
        resolve({ provider: providerId, endpointId }),
      ).resolves.toEqual({
        providerId,
        modelId: "saved-model",
        endpointHash: computeEndpointHash({
          providerId,
          endpointUrl: `https://${expected}.test/v1`,
        }),
      });
    },
  );

  it.each(["active", undefined])(
    "指定 ID %s で最初に一致した接続先の URL が文字列でなければ束縛しない",
    async (endpointId) => {
      const provider = "openai-compatible";
      const { resolve } = fixture({
        provider,
        openaiCompatibleEndpoints: [
          settings.openaiCompatibleEndpoints[0],
          { id: "active", baseUrl: 42 },
          settings.openaiCompatibleEndpoints[1],
        ],
      });
      await expect(resolve({ endpointId })).resolves.toBeUndefined();
    },
  );

  it("active の接続先がなく先頭が不正なら後続の接続先を束縛しない", async () => {
    const { resolve } = fixture({
      provider: "openai-compatible",
      activeOpenaiCompatibleEndpointId: "removed",
      openaiCompatibleEndpoints: [null, ...settings.openaiCompatibleEndpoints],
    });
    await expect(resolve()).resolves.toBeUndefined();
  });

  it("OpenAI 互換の API 設定を切り替えても同じハッシュになる", async () => {
    const provider = "openai-compatible";
    const before = await fixture({
      openaiCompatibleEndpoints: [
        { id: "active", baseUrl: "https://active.test/v1" },
      ],
    }).resolve({ provider });
    expect(before?.endpointHash).toMatch(/^[a-f0-9]{64}$/);
    for (const apiVariant of ["v1", "responses", {}]) {
      await expect(
        fixture({
          openaiCompatibleEndpoints: [
            { id: "active", baseUrl: "https://active.test/v1", apiVariant },
          ],
        }).resolve({ provider }),
      ).resolves.toEqual(before);
    }
  });

  it("明示された OpenAI 互換の ID が未知なら束縛しない", async () => {
    await expect(
      fixture().resolve({
        provider: "openai-compatible",
        endpointId: "unknown",
      }),
    ).resolves.toBeUndefined();
  });

  it("同じ ID でも設定の URL が変わればハッシュが変わる", async () => {
    const { getAiSettings, resolve } = fixture();
    const request = { provider: "openai-compatible", endpointId: "active" };
    const before = await resolve(request);
    getAiSettings.mockResolvedValueOnce(
      JSON.stringify({
        ...settings,
        openaiCompatibleEndpoints: settings.openaiCompatibleEndpoints.map(
          (endpoint) =>
            endpoint.id === "active"
              ? { ...endpoint, baseUrl: "https://active.test/new-path" }
              : endpoint,
        ),
      }),
    );
    const after = await resolve(request);
    expect(before?.endpointHash).toMatch(/^[a-f0-9]{64}$/);
    expect(after?.endpointHash).toMatch(/^[a-f0-9]{64}$/);
    expect(after?.endpointHash).not.toBe(before?.endpointHash);
    expect(getAiSettings).toHaveBeenCalledTimes(2);
  });

  it.each(["cli", "codex-app-server"])(
    "%s の経路は束縛しない",
    async (provider) => {
      await expect(fixture().resolve({ provider })).resolves.toBeUndefined();
    },
  );

  it.each([
    { provider: "unknown" },
    { provider: "" },
    { model: "" },
    { model: " " },
    { endpointId: "" },
  ])("不正な申告 %j は束縛しない", async (request) => {
    await expect(fixture().resolve(request)).resolves.toBeUndefined();
  });

  it.each(invalidIdentifiers)(
    "不正な申告・既定のモデル ID を拒む（%#）",
    async (model) => {
      await expect(fixture().resolve({ model })).resolves.toBeUndefined();
      await expect(fixture({ model }).resolve()).resolves.toBeUndefined();
    },
  );

  it.each([
    "openrouter/fusion",
    "sakana/fugu",
    "llama3:8b",
    "anthropic/claude-x",
    "a".repeat(200),
  ])(
    "有効な識別子を申告・既定のモデル ID と接続先 ID に使える（%#）",
    async (id) => {
      const provider = "openai-compatible";
      const { resolve } = fixture({
        provider,
        model: id,
        openaiCompatibleEndpoints: [{ id, baseUrl: "https://first.test/v1" }],
        activeOpenaiCompatibleEndpointId: id,
      });
      await expect(resolve()).resolves.toMatchObject({
        providerId: provider,
        modelId: id,
      });
      await expect(
        resolve({ provider, model: id, endpointId: id }),
      ).resolves.toMatchObject({
        providerId: provider,
        modelId: id,
      });
    },
  );

  it.each(invalidIdentifiers)(
    "不正な申告・保存済みの接続先 ID を拒む（%#）",
    async (id) => {
      const provider = "openai-compatible";
      const { getAiSettings, resolve } = fixture({
        provider,
        openaiCompatibleEndpoints: [{ id, baseUrl: "https://first.test/v1" }],
      });
      await expect(resolve({ endpointId: id })).resolves.toBeUndefined();
      expect(getAiSettings).not.toHaveBeenCalled();
      await expect(resolve()).resolves.toBeUndefined();
    },
  );

  it.each([
    { provider: "cli", model: "" },
    {
      provider: 1,
      model: null,
      ollamaEndpoint: null,
      openaiCompatibleEndpoints: {},
      activeOpenaiCompatibleEndpointId: 1,
    },
  ])(
    "一時選択の OpenAI では使わない保存設定を検証しない（%#）",
    async (overrides) => {
      await expect(
        fixture(overrides).resolve({ provider: "openai", model: "gpt-5" }),
      ).resolves.toMatchObject({ providerId: "openai", modelId: "gpt-5" });
    },
  );

  it.each([1, "bad id"])(
    "接続先 ID の申告があれば保存済みの active ID %s を使わない",
    async (active) => {
      const { resolve } = fixture({
        activeOpenaiCompatibleEndpointId: active,
        openaiCompatibleEndpoints: [
          settings.openaiCompatibleEndpoints[0],
          { ...settings.openaiCompatibleEndpoints[1], id: "bad id" },
        ],
      });
      await expect(
        resolve({ provider: "openai-compatible", endpointId: "first" }),
      ).resolves.toMatchObject({
        endpointHash: computeEndpointHash({
          providerId: "openai-compatible",
          endpointUrl: "https://first.test/v1",
        }),
      });
    },
  );

  it.each(
    [
      null,
      settings,
      "{",
      "[]",
      "{}",
      JSON.stringify({ ...settings, provider: "unknown" }),
      JSON.stringify({ ...settings, model: "" }),
    ].map((value, index) => ({ value, index })),
  )("想定外の設定を例外なしで拒む（$index）", async ({ value }) => {
    const { getAiSettings, resolve } = fixture();
    getAiSettings.mockResolvedValueOnce(value);
    await expect(resolve()).resolves.toBeUndefined();
  });

  it.each([
    { provider: "ollama", ollamaEndpoint: "file:///private" },
    { provider: "ollama", ollamaEndpoint: 11434 },
    { provider: "openai-compatible", openaiCompatibleEndpoints: {} },
    { provider: "openai-compatible", openaiCompatibleEndpoints: [null] },
    {
      provider: "openai-compatible",
      openaiCompatibleEndpoints: [{ id: "active", baseUrl: "invalid" }],
    },
  ])(
    "対象の接続先が無効なら束縛しない %j",
    async ({ provider, ...overrides }) => {
      await expect(
        fixture(overrides).resolve({ provider }),
      ).resolves.toBeUndefined();
    },
  );

  it("設定読取の失敗を既定値で補わない", async () => {
    const { getAiSettings, resolve } = fixture();
    getAiSettings.mockRejectedValueOnce(new Error("設定読取失敗"));
    await expect(
      resolve({ provider: "openai", model: "temporary-model" }),
    ).resolves.toBeUndefined();
    expect(getAiSettings).toHaveBeenCalledTimes(1);
  });

  it("設定読取の期限で束縛を諦め、後から設定が届いても結果を変えない", async () => {
    vi.useFakeTimers();
    const { getAiSettings, resolve } = fixture();
    let completeRead!: (raw: string) => void;
    getAiSettings.mockReturnValueOnce(
      new Promise<string>((complete) => {
        completeRead = complete;
      }),
    );
    const result = resolve();
    const settled = vi.fn();
    void result.then(settled);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(settled).toHaveBeenCalledExactlyOnceWith(undefined);
    completeRead(JSON.stringify(settings));
    await expect(result).resolves.toBeUndefined();
    expect(getAiSettings).toHaveBeenCalledTimes(1);
  });

  it("設定の解析中に期限を越えたら束縛しない", async () => {
    const { resolve } = fixture();
    const now = vi
      .spyOn(performance, "now")
      .mockReturnValueOnce(0)
      .mockReturnValue(4_999);
    const parse = JSON.parse;
    vi.spyOn(JSON, "parse").mockImplementationOnce((raw) => {
      now.mockReturnValue(5_001);
      return parse(raw);
    });
    await expect(resolve()).resolves.toBeUndefined();
  });

  it("成功・失敗の返り値やログに URL と資格情報を出さない", async () => {
    const logs = (["debug", "info", "log", "warn", "error"] as const).map(
      (method) => vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    const url =
      "https://private-user:private-password@active.test/v1?key=private-query";
    const { getAiSettings, resolve } = fixture({
      apiKey: "private-api-key",
      openaiCompatibleEndpoints: [{ id: "active", baseUrl: url }],
    });
    const success = await resolve({ provider: "openai-compatible" });
    const invalidModel = await resolve({ model: url });
    const invalidEndpointId = await resolve({
      provider: "openai-compatible",
      endpointId: url,
    });
    const invalidDefaults = await fixture({ model: url }).resolve();
    getAiSettings.mockRejectedValueOnce(new Error(`${url} private-api-key`));
    const failure = await resolve();
    expect(success?.endpointHash).toMatch(/^[a-f0-9]{64}$/);
    expect(failure).toBeUndefined();
    expect(invalidModel).toBeUndefined();
    expect(invalidEndpointId).toBeUndefined();
    expect(invalidDefaults).toBeUndefined();
    expect(
      JSON.stringify({
        success,
        failure,
        invalidModel,
        invalidEndpointId,
        invalidDefaults,
      }),
    ).not.toMatch(/https:|active\.test|private-/);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });
});
