import { afterEach, describe, expect, it, vi } from "vitest";
import { createContextWindowUsage } from "@/features/ai-context/contextWindowUsage";
import { createInputTokenDriftTotals } from "@/features/ai-usage/inputTokenDrift";
import { resolveChatTurnRoute } from "@/features/chat/turn/resolveTurnRoute";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { createAgentSendToLLM } from "./chatAgentSendToLLM";
import {
  finalizeChatTurnPayload,
  finalizedChatTurnContextFields,
  materializeSystemDeliverySnapshot,
} from "./chatTurnPayload";

vi.mock("./chatTurnPayload", () => ({
  finalizeChatTurnPayload: vi.fn(),
  finalizedChatTurnContextFields: vi.fn(),
  materializeSystemDeliverySnapshot: vi.fn(),
}));

type Deps = Parameters<typeof createAgentSendToLLM>[0];
type Send = Deps["chatApi"]["sendAgentMessage"];

const route = resolveChatTurnRoute({
  surface: "agent",
  activeSettings: {
    ...DEFAULT_AI_SETTINGS,
    provider: "anthropic",
    model: "claude-sonnet-4-6",
  },
  taskEffort: "high",
});
const msgs: Parameters<Send>[0] = [{ role: "user", content: "次の場面" }];
const tools: Parameters<Send>[1] = [
  {
    name: "get_scene",
    description: "場面を取得",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
];
const overridesFromRoute = {
  model: route.model,
  provider: route.providerOverride,
  endpointId: route.endpointId,
};
const cancelled = "CHAT_TURN_CANCELLED_BEFORE_TRANSPORT";
const firstExecutionId = "11111111-0000-4000-8000-000000000000";
const secondExecutionId = "22222222-0000-4000-8000-000000000000";
const finalizedCache = ["確定後のキャッシュ"];
const finalizedTail = "確定後の末尾";

function setup() {
  const calls: string[] = [];
  const transport = { started: false, controlStarted: false };
  const signal = new AbortController().signal;
  const response: Awaited<ReturnType<Send>> = {
    blocks: [{ type: "text", content: "応答" }],
    stopReason: "end_turn",
    inputTokens: 18,
    cacheReadTokens: 3,
    cacheWriteTokens: 4,
  };
  let parentId: string | null = null;
  let drift = createInputTokenDriftTotals();
  let prompt = "作成時の指示";

  vi.spyOn(crypto, "randomUUID")
    .mockImplementationOnce(() => {
      calls.push("発番");
      return firstExecutionId;
    })
    .mockImplementation(() => {
      calls.push("発番");
      return secondExecutionId;
    });
  vi.mocked(finalizeChatTurnPayload).mockImplementation(() => {
    calls.push("確定");
    return {
      route,
      systemDelivery: { kind: "plain", text: "確定後の指示" },
      transport: {
        systemCacheSegments: finalizedCache,
        systemVolatileTail: finalizedTail,
      },
      usage: {
        systemTokens: 8,
        conversationTokens: 7,
        toolTokens: 6,
        envelopeTokens: 0,
        safetyMarginTokens: 4,
        inputTokens: 21,
        outputReservedTokens: 10,
        reservedTotalTokens: 35,
        remainingTokens: route.contextWindow - 35,
      },
    };
  });
  vi.mocked(materializeSystemDeliverySnapshot).mockImplementation(() => {
    calls.push("送信した system の取得");
    return "確定後の指示";
  });
  const context = {
    contextTokenCount: 21,
    contextWindowUsage: createContextWindowUsage({
      contextTokens: 15,
      toolTokens: 6,
      safetyMarginTokens: 4,
      outputReservedTokens: 10,
      contextWindow: route.contextWindow,
      estimated: false,
    }),
    contextWindowSize: route.contextWindow,
    contextModel: route.model,
    contextProvider: route.provider,
    contextRouteAuthorityKey: "確定したルート",
  };
  vi.mocked(finalizedChatTurnContextFields).mockImplementation(() => {
    calls.push("コンテキスト欄の取得");
    return context;
  });
  const sendAgentMessage = vi.fn<Send>(async () => {
    calls.push("送信");
    expect(transport).toEqual({ started: true, controlStarted: true });
    return response;
  });
  const startAgentRun = vi.fn<NonNullable<Deps["startAgentRun"]>>(async () => {
    calls.push("実行の開始");
  });
  const shouldAbortTurn = vi.fn(() => {
    calls.push("中断確認");
    return false;
  });
  const canScheduleQuiescenceMutation = vi.fn(() => {
    calls.push("更新許可の確認");
    return true;
  });
  const deps = {
    turnRoute: route,
    xprov: {
      model: "横断モデル",
      provider: "openai-compatible" as const,
      endpointId: "横断接続先",
    },
    agentRole: {
      model: "ロールモデル",
      provider: "openrouter" as const,
      endpointId: "ロール接続先",
    },
    chatModelOverride: "一時モデル",
    turnProjectId: "作品",
    sendTurnId: "ターン",
    assistantMessageId: "応答行",
    agentThinkingParams: { reasoningEnabled: true },
    systemCacheSegmentsForAgent: ["準備時のキャッシュ"],
    agentApiVariant: "responses",
    webSearchConfig: { enabled: true, agentic: false },
    systemVolatileTailForAgent: "準備時の末尾",
    currentProvider: "anthropic",
    getSystemPrompt: () => {
      calls.push("system の読取");
      return prompt;
    },
    isSessionVisible: () => true,
    assertTurnAuthority: () => {
      calls.push("権限確認");
    },
    retirePriorCapture: async () => {
      calls.push("前回記録の退役");
    },
    cancelBeforeTransport: vi.fn(() => {
      calls.push("送信前キャンセル");
      return false;
    }),
    setSentSystemPrompt: vi.fn(() => {
      calls.push("送信した system の保存");
    }),
    setSentContextTokenCount: vi.fn(() => {
      calls.push("送信したトークン数の保存");
    }),
    set: vi.fn(() => {
      calls.push("コンテキストの更新");
    }),
    notifyAccepted: () => {
      calls.push("受付の通知");
    },
    transitionToAgentRunning: () => {
      calls.push("実行中へ遷移");
    },
    markTransportStarted: () => {
      calls.push("送信開始フラグ");
      transport.started = true;
      transport.controlStarted = true;
    },
    startAgentRun,
    canScheduleQuiescenceMutation,
    shouldAbortTurn,
    chatApi: { sendAgentMessage },
    getParentAuditExecutionId: () => {
      calls.push("親実行 ID の読取");
      return parentId;
    },
    getSignal: () => {
      calls.push("中断シグナルの読取");
      return signal;
    },
    setParentAuditExecutionId: (id: string) => {
      calls.push("親実行 ID の更新");
      parentId = id;
    },
    getParentInputTokenDrift: () => {
      calls.push("累積使用量の読取");
      return drift;
    },
    setParentInputTokenDrift: (totals: typeof drift) => {
      calls.push("累積使用量の更新");
      drift = totals;
    },
  } satisfies Deps;
  return {
    calls,
    deps,
    context,
    response,
    signal,
    startAgentRun,
    sendAgentMessage,
    setPrompt: (value: string) => {
      prompt = value;
    },
    totals: () => drift,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("エージェント送信のコールバック", () => {
  it("初回の要求を作り直したら、次の回は送った文と実行 ID を引き継ぐ", async () => {
    const { deps, sendAgentMessage, response } = setup();
    const system = { prompt: "除外後", cacheSegments: ["残した資料"] };
    const sendSources = {
      projectId: deps.turnProjectId,
      codexIds: ["person"],
      without: () => system,
      announce: vi.fn(),
    };
    sendAgentMessage.mockImplementationOnce(async (_, _tools, context) => {
      expect(context.sendSources).toBe(sendSources);
      context.onSendAccepted?.(system, "replacement");
      return response;
    });
    const send = createAgentSendToLLM({
      ...deps,
      turnRoute: null,
      sendSources,
    });
    const messages = [{ role: "system" as const, content: "除外前" }, ...msgs];
    await send(messages, tools);
    await send(messages, tools);
    const [next, , context, , cache, , , tail] = sendAgentMessage.mock.calls[1];
    expect(next[0].content).toBe(system.prompt);
    expect(cache).toEqual(system.cacheSegments);
    expect(tail).toBeUndefined();
    expect(context.sendSources).toBeUndefined();
    expect(context.parentExecutionId).toBe("replacement");
  });
  it("受付・送信開始・実行開始を順に行い、確定した引数を元の位置で送信する", async () => {
    const {
      calls,
      context,
      deps,
      response,
      sendAgentMessage,
      setPrompt,
      signal,
      startAgentRun,
    } = setup();
    const turnRoute = {
      ...route,
      get model() {
        calls.push("モデルの読取");
        return route.model;
      },
      get providerOverride() {
        calls.push("プロバイダ指定の読取");
        return route.providerOverride;
      },
      get endpointId() {
        calls.push("接続先指定の読取");
        return route.endpointId;
      },
    };
    const send = createAgentSendToLLM({ ...deps, turnRoute });
    setPrompt("送信直前の指示");

    await expect(send(msgs, tools)).resolves.toBe(response);

    expect(calls).toEqual([
      "権限確認",
      "前回記録の退役",
      "送信前キャンセル",
      "system の読取",
      "確定",
      "送信した system の取得",
      "送信した system の保存",
      "送信したトークン数の保存",
      "コンテキスト欄の取得",
      "コンテキストの更新",
      "受付の通知",
      "権限確認",
      "実行中へ遷移",
      "送信開始フラグ",
      "発番",
      "モデルの読取",
      "プロバイダ指定の読取",
      "接続先指定の読取",
      "実行の開始",
      "更新許可の確認",
      "中断確認",
      "親実行 ID の読取",
      "中断シグナルの読取",
      "送信",
      "親実行 ID の更新",
      "累積使用量の読取",
      "累積使用量の更新",
    ]);
    expect(finalizeChatTurnPayload).toHaveBeenCalledExactlyOnceWith({
      route: turnRoute,
      fallbackSystemPrompt: "送信直前の指示",
      cacheSegments: deps.systemCacheSegmentsForAgent,
      volatileTail: deps.systemVolatileTailForAgent,
      messages: msgs,
      tools,
      webSearch: deps.webSearchConfig,
    });
    expect(deps.setSentSystemPrompt).toHaveBeenCalledExactlyOnceWith(
      "確定後の指示",
    );
    expect(deps.setSentContextTokenCount).toHaveBeenCalledExactlyOnceWith(21);
    expect(deps.set).toHaveBeenCalledExactlyOnceWith(context);
    expect(startAgentRun).toHaveBeenCalledExactlyOnceWith(
      overridesFromRoute,
      turnRoute,
    );
    expect(sendAgentMessage.mock.calls).toStrictEqual([
      [
        msgs,
        tools,
        {
          projectId: deps.turnProjectId,
          pathId: "chat_agent_main",
          operationId: deps.sendTurnId,
          executionId: firstExecutionId,
          parentExecutionId: null,
          chatMessageId: deps.assistantMessageId,
          visibilityGuard: expect.any(Object),
        },
        deps.agentThinkingParams,
        finalizedCache,
        deps.agentApiVariant,
        deps.webSearchConfig,
        finalizedTail,
        route.model,
        route.providerOverride,
        route.endpointId,
        route.outputBudget.requestMaxOutputTokens,
        route.provider,
        route.resolvedEndpointId,
        route.toolProtocol,
        route.resolvedOllamaEndpoint,
        signal,
      ],
    ]);
  });

  it("裏の回には画面を変える道具を提示しない", async () => {
    const { deps, sendAgentMessage } = setup();
    const send = createAgentSendToLLM({
      ...deps,
      isSessionVisible: () => false,
    });
    await send(msgs, [
      ...tools,
      { ...tools[0]!, name: "run_app_command" },
      { ...tools[0]!, name: "apply_layout_preset" },
    ]);
    expect(sendAgentMessage.mock.calls[0]![1]).toEqual(tools);
  });

  it("旗を閉じた送信では図を含む控えからも従来の定義だけを渡す", async () => {
    const { deps, sendAgentMessage } = setup();
    const snapshot = [...tools, { ...tools[0]!, name: "show_figure" }];
    await createAgentSendToLLM(deps)(msgs, snapshot);
    expect(JSON.stringify(sendAgentMessage.mock.calls[0]![1])).toBe(
      JSON.stringify(tools),
    );
  });

  it("実行の記録が無ければ開始とその直後の確認を省いて送信する", async () => {
    const { deps, sendAgentMessage, startAgentRun } = setup();
    await createAgentSendToLLM({ ...deps, startAgentRun: undefined })(
      msgs,
      tools,
    );
    expect(startAgentRun).not.toHaveBeenCalled();
    expect(deps.canScheduleQuiescenceMutation).not.toHaveBeenCalled();
    expect(deps.shouldAbortTurn).not.toHaveBeenCalled();
    expect(sendAgentMessage).toHaveBeenCalledOnce();
  });

  it("送信前キャンセルなら確定と送信へ進まない", async () => {
    const { deps, sendAgentMessage, startAgentRun } = setup();
    deps.cancelBeforeTransport.mockReturnValue(true);
    await expect(createAgentSendToLLM(deps)(msgs, tools)).rejects.toThrow(
      cancelled,
    );
    expect(finalizeChatTurnPayload).not.toHaveBeenCalled();
    expect(startAgentRun).not.toHaveBeenCalled();
    expect(sendAgentMessage).not.toHaveBeenCalled();
  });

  it.each(["中断", "更新禁止"])(
    "実行開始を待つ間に%sされたら送信しない",
    async (reason) => {
      const { deps, sendAgentMessage, startAgentRun } = setup();
      startAgentRun.mockImplementationOnce(async () => {
        await Promise.resolve();
        if (reason === "中断") deps.shouldAbortTurn.mockReturnValue(true);
        else deps.canScheduleQuiescenceMutation.mockReturnValue(false);
      });

      await expect(createAgentSendToLLM(deps)(msgs, tools)).rejects.toThrow(
        cancelled,
      );
      expect(startAgentRun).toHaveBeenCalledOnce();
      expect(sendAgentMessage).not.toHaveBeenCalled();
      expect(deps.shouldAbortTurn).toHaveBeenCalledTimes(
        reason === "中断" ? 1 : 0,
      );
    },
  );

  it.each([
    {
      name: "横断指定",
      xprov: true,
      role: true,
      temporary: true,
      expected: ["横断モデル", "openai-compatible", "横断接続先"],
    },
    {
      name: "ロール指定",
      xprov: false,
      role: true,
      temporary: true,
      expected: ["ロールモデル", "openrouter", "ロール接続先"],
    },
    {
      name: "一時モデル",
      xprov: false,
      role: false,
      temporary: true,
      expected: ["一時モデル", null, null],
    },
    {
      name: "既定値",
      xprov: false,
      role: false,
      temporary: false,
      expected: [null, null, null],
    },
  ])(
    "ルートが無いときは $name を使い、準備時のキャッシュと末尾を送信する",
    async ({ xprov, role, temporary, expected }) => {
      const { deps, sendAgentMessage, startAgentRun, signal } = setup();
      await createAgentSendToLLM({
        ...deps,
        turnRoute: null,
        xprov: xprov ? deps.xprov : null,
        agentRole: role ? deps.agentRole : undefined,
        chatModelOverride: temporary ? deps.chatModelOverride : null,
      })(msgs, tools);

      expect(finalizeChatTurnPayload).not.toHaveBeenCalled();
      expect(deps.set).not.toHaveBeenCalled();
      const [model, provider, endpointId] = expected;
      expect(startAgentRun).toHaveBeenCalledExactlyOnceWith(
        { model, provider, endpointId },
        null,
      );
      expect(sendAgentMessage.mock.calls[0]?.slice(3)).toStrictEqual([
        deps.agentThinkingParams,
        deps.systemCacheSegmentsForAgent,
        deps.agentApiVariant,
        deps.webSearchConfig,
        deps.systemVolatileTailForAgent,
        ...expected,
        null,
        null,
        null,
        null,
        null,
        signal,
      ]);
    },
  );

  it("次の送信に前回の実行 ID を渡し、確定分とキャッシュ込みの実測分を累積する", async () => {
    const { deps, sendAgentMessage, totals } = setup();
    const send = createAgentSendToLLM(deps);
    await send(msgs, tools);
    await send(msgs, tools);

    expect(sendAgentMessage.mock.calls[1]?.[2]).toMatchObject({
      executionId: secondExecutionId,
      parentExecutionId: firstExecutionId,
    });
    expect(totals()).toStrictEqual({
      estimatedInputTokens: 42,
      normalizedActualInputTokens: 50,
      safetyMarginTokens: 8,
      cacheReadTokens: 6,
      cacheWriteTokens: 8,
      requestCount: 2,
    });
  });
});
