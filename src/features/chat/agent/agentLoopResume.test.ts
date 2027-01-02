import { describe, expect, it, vi } from "vitest";
import fixture from "../../../../electron/shared/__fixtures__/agentLoopCheckpoint.json";
import { FIGURE_SHOWN } from "../../../../electron/shared/chatFigureTool";
import {
  runAgentLoop,
  type AgentLoopCut,
  type AgentLoopOptions,
} from "./agentLoop";
import {
  agentLoopToolResultMessage,
  formatAgentLoopToolResult,
  rebuildAgentLoopResume,
  type AgentLoopCheckpointTurn,
  type AgentLoopCounters,
} from "./agentLoopResume";
import type {
  AgentLLMResponse,
  AgentMessagePayload,
  ToolResult,
} from "./agentTypes";

vi.mock("../contextBuilder", () => ({
  ensureTokenizer: vi.fn(async () => {}),
  countTokens: (text: string) => text.length,
}));

type FixtureTurn = (typeof fixture.turns)[number];
const origin = { role: "user", content: "調べて" } as const;
const limitMessages = {
  callLimitMessage: "呼出し上限",
  tokenBudgetMessage: "トークン上限",
  userQuestionLimitMessage: "質問上限",
};
const toolResults: Record<string, Omit<ToolResult, "toolCallId" | "name">> = {
  long: { content: { text: "x".repeat(60) }, summary: "長文", tokensUsed: 3 },
  error: { content: null, summary: "エラー", tokensUsed: 2, error: "読込失敗" },
  ask: { content: null, summary: "回答", tokensUsed: 4 },
  read: { content: { ok: true }, summary: "取得", tokensUsed: 5 },
  "ask-next": { content: null, summary: "", tokensUsed: 0 },
};

function response(turn: FixtureTurn): AgentLLMResponse {
  return {
    blocks: [
      { type: "text", content: turn.text },
      ...turn.thinkingBlocks.map(
        ({ thinking, signature }) =>
          ({ type: "thinking", content: thinking, signature }) as const,
      ),
      ...turn.toolUses.map((toolUse) => ({
        type: "tool_use" as const,
        ...toolUse,
      })),
    ],
    stopReason: turn.toolUses.length ? "tool_use" : "end_turn",
  };
}

function script(
  overrides: Partial<AgentLoopOptions> = {},
  index = 0,
  lastResponse?: AgentLLMResponse,
) {
  const sent: AgentMessagePayload[][] = [];
  const executeTool = vi.fn<AgentLoopOptions["executeTool"]>(
    async (name, toolCallId) => ({
      ...toolResults[toolCallId],
      name,
      toolCallId,
    }),
  );
  const onTextChunk = vi.fn();
  const options: AgentLoopOptions = {
    messages: [origin],
    tools: ["search_codex", "ask_user"].map((name) => ({
      name,
      description: name,
      inputSchema: { type: "object", properties: {}, required: [] },
    })),
    async sendToLLM(messages) {
      sent.push([...messages]);
      const turn = fixture.turns[index++];
      return turn === fixture.turns.at(-1) && lastResponse
        ? lastResponse
        : response(turn);
    },
    executeTool,
    onTextChunk,
    onProgress: vi.fn(),
    ...fixture.limits,
    ...limitMessages,
    ...overrides,
  };
  return { options, sent, executeTool, onTextChunk };
}

function expectedBatch(turn: FixtureTurn): AgentMessagePayload[] {
  return [
    {
      role: "assistant",
      content: turn.text,
      toolUses: turn.toolUses,
      ...(turn.thinkingBlocks.length
        ? { thinkingBlocks: turn.thinkingBlocks }
        : {}),
    },
    ...turn.cuts.flatMap((cut) =>
      cut.kind === "tool_result"
        ? [
            {
              role: "tool_result" as const,
              toolUseId: cut.toolUseId!,
              content: cut.content!,
              isError: cut.isError!,
            },
          ]
        : [],
    ),
  ];
}

const expectedCuts = fixture.turns.flatMap<FixtureTurn["cuts"][number]>(
  (turn) => turn.cuts,
);
const initialCounters: AgentLoopCounters = {
  totalCalls: 0,
  userQuestionCalls: 0,
  totalTokens: 0,
  limitMessageInserted: false,
  limitReason: null,
  cost: null,
  tokensIn: null,
  tokensOut: null,
};

function foldCuts(cuts: AgentLoopCut[]) {
  const turns: AgentLoopCheckpointTurn[] = [];
  let counters = initialCounters;
  let turnIndex = 0;
  for (const cut of cuts) {
    const turn = (turns[turnIndex] ??= {
      ...fixture.turns[turnIndex],
      results: [],
    });
    if (cut.kind === "counters") {
      counters = cut.counters;
      turnIndex++;
    } else {
      turn.results.push(cut);
    }
  }
  return {
    turns,
    counters,
    phase:
      turnIndex === turns.length
        ? ("awaiting_response" as const)
        : ("batch" as const),
  };
}

describe("agent loop の途中経過", () => {
  it("ページを訂正した後の再開も検査した理由と成否だけを返す", () => {
    const name = "show_page";
    const params = { title: "題", kind: "html" } as const;
    const page = {
      ...params,
      version: 1,
      summary: "概要",
      html: "文",
      refs: [],
    } as const;
    const reason = "Invalid page title. Correct the page and retry once.";
    const { messages } = rebuildAgentLoopResume({
      turns: [
        {
          text: "",
          thinkingBlocks: [],
          toolUses: ["a", "b"].map((id) => ({ id, name, input: params })),
          results: [reason, "Page shown."].map((summary, i) => ({
            toolUseId: i ? "b" : "a",
            isError: !i,
            content: "private",
            summary,
            tokensUsed: 1,
          })),
        },
      ],
      toolCallRecords: [
        { name, params, resultSummary: reason, tokensUsed: 1 },
        { name, params, page, resultSummary: "Page shown.", tokensUsed: 1 },
      ],
      counters: initialCounters,
      phase: "awaiting_response",
      savedLimits: fixture.limits,
      currentLimits: fixture.limits,
      ...limitMessages,
    });
    expect(messages.slice(-2)).toMatchObject([
      { isError: true, content: `Error: ${reason}` },
      { isError: false, content: JSON.stringify({ shown: true, fixes: [] }) },
    ]);
  });
  it.each(["batch", "awaiting_response"] as const)(
    "%s の再開はページ本体を結果に入れず、記録がなければ訂正を求める",
    (phase) => {
      const { messages, resume } = rebuildAgentLoopResume({
        turns: [
          {
            text: "",
            thinkingBlocks: [],
            toolUses: [
              {
                id: "p",
                name: "show_page",
                input: { title: "題", html: "文" },
              },
            ],
            results: [
              {
                toolUseId: "p",
                isError: false,
                content: "private",
                summary: "Page shown.",
                tokensUsed: 1,
              },
            ],
          },
        ],
        counters: initialCounters,
        phase,
        savedLimits: fixture.limits,
        currentLimits: fixture.limits,
        ...limitMessages,
      });
      expect(resume.toolCallRecords[0]?.params).toEqual({
        kind: "html",
        title: "題",
      });
      expect(resume.batch?.done.get("p") ?? messages.at(-1)).toMatchObject({
        isError: true,
        content: expect.stringContaining("No page shown"),
      });
    },
  );
  it.each(["batch", "awaiting_response"] as const)(
    "%s の再開時に図が残っていなければ再作成できる結果を返す",
    (phase) => {
      const { messages, resume } = rebuildAgentLoopResume({
        turns: [
          {
            text: "",
            thinkingBlocks: [],
            toolUses: [
              { id: "a", name: "show_figure", input: { title: "図" } },
            ],
            results: [
              {
                toolUseId: "a",
                isError: false,
                content: '{"shown":true}',
                summary: FIGURE_SHOWN,
                tokensUsed: 1,
              },
            ],
          },
        ],
        counters: initialCounters,
        phase,
        savedLimits: fixture.limits,
        currentLimits: fixture.limits,
        ...limitMessages,
      });
      expect(resume.batch?.done.get("a") ?? messages.at(-1)).toMatchObject({
        isError: true,
        content: expect.stringContaining("No diagram shown"),
      });
    },
  );
  it("図の縮約後も完了済みの呼出しと結果は ID で対応し、再実行しない", async () => {
    const params = { title: "図", kind: "relation" };
    const toolUses = ["a", "b"].map((id) => ({
      id,
      name: "show_figure",
      input: params,
    }));
    const results = ["b", "a"].map((toolUseId) => ({
      toolUseId,
      content: `result-${toolUseId}`,
      isError: toolUseId === "a",
      summary: `summary-${toolUseId}`,
      tokensUsed: 1,
    }));
    const restored = rebuildAgentLoopResume({
      turns: [{ text: "", thinkingBlocks: [], toolUses, results }],
      counters: initialCounters,
      phase: "batch",
      savedLimits: fixture.limits,
      currentLimits: fixture.limits,
      ...limitMessages,
    });
    const { options, executeTool, sent } = script(
      restored,
      fixture.turns.length - 1,
    );
    const result = await runAgentLoop(options);
    expect(executeTool).not.toHaveBeenCalled();
    expect(sent[0]?.slice(0, 3)).toEqual([
      { role: "assistant", content: "", toolUses },
      {
        role: "tool_result",
        toolUseId: "a",
        content: "result-a",
        isError: true,
      },
      {
        role: "tool_result",
        toolUseId: "b",
        content: "result-b",
        isError: false,
      },
    ]);
    expect(
      result.toolCallRecords.map((record) => record.resultSummary),
    ).toEqual(["summary-a", "summary-b"]);
    const raw = { title: "図", nodes: [{ key: "secret" }], edges: [] };
    const fromLedger = rebuildAgentLoopResume({
      turns: [
        {
          text: "",
          thinkingBlocks: [],
          toolUses: [{ ...toolUses[0]!, input: raw }],
          results,
        },
      ],
      counters: initialCounters,
      phase: "awaiting_response",
      savedLimits: fixture.limits,
      currentLimits: fixture.limits,
      ...limitMessages,
    });
    expect(fromLedger.resume.toolCallRecords[0]?.params).toEqual(params);
  });
  it("成功の版は切れ目だけに載せ、エラーと空の版は省く", () => {
    const basis = [
      { sourceKind: "tree_node", sourceId: "scene", version: "8" },
    ];
    const result = {
      name: "get_scene",
      toolCallId: "tool",
      content: "本文",
      summary: "場面",
      tokensUsed: 2,
      sourceBasis: basis,
    };
    const cut = formatAgentLoopToolResult(result, 100, (text) => text.length);
    expect(cut.basis).toEqual(basis);
    expect(agentLoopToolResultMessage(cut.toolUseId, cut)).toStrictEqual({
      role: "tool_result",
      toolUseId: "tool",
      content: JSON.stringify(result.content),
      isError: false,
    });
    for (const other of [
      { ...result, error: "失敗" },
      { ...result, sourceBasis: [] },
    ]) {
      expect(
        formatAgentLoopToolResult(other, 100, (text) => text.length),
      ).not.toHaveProperty("basis");
    }
  });

  it.each([
    ["切らない結果は、道具が数えた数のまま", 100, 7, 7],
    ["切った結果は、切った文の数", 40, 90, null],
    ["切った文より小さい数は増やさない", 40, 3, 3],
  ])("%sを控える", (_, tokenBudget, tokensUsed, expected) => {
    const cut = formatAgentLoopToolResult(
      {
        name: "get_scene",
        toolCallId: "tool",
        content: "あ".repeat(20),
        summary: "場面",
        tokensUsed,
      },
      tokenBudget,
      (text) => text.length,
    );
    expect(cut.content.includes("[truncated: ")).toBe(tokenBudget === 40);
    expect(cut.tokensUsed).toBe(expected ?? cut.content.length);
  });

  it("失敗した道具の結果は、切っても道具が数えた数のまま", () => {
    const cut = formatAgentLoopToolResult(
      {
        name: "get_scene",
        toolCallId: "tool",
        content: "本文",
        summary: "場面",
        error: "あ".repeat(20),
        tokensUsed: 90,
      },
      40,
      (text) => text.length,
    );
    expect(cut.content.includes("[truncated: ")).toBe(true);
    expect(cut.tokensUsed).toBe(90);
  });

  it("途中経過の通知と再開を省略しても、整形済みの会話と実行結果を保つ", async () => {
    const { options, sent } = script();
    const first = expectedBatch(fixture.turns[0]);
    const second = expectedBatch(fixture.turns[1]);
    expect(await runAgentLoop(options)).toEqual({
      finalText: "完了",
      toolCallRecords: fixture.turns.flatMap((turn) =>
        turn.toolUses.map(({ id, name, input }) => {
          const cut = turn.cuts.find(({ toolUseId }) => toolUseId === id)!;
          return {
            name,
            params: input,
            resultSummary: cut.summary,
            tokensUsed: cut.tokensUsed,
          };
        }),
      ),
      finalThinkingBlocks: [],
      citations: [],
      cost: null,
      tokensIn: null,
      tokensOut: null,
      outputTruncated: false,
      stoppedReason: "limit_calls",
    });
    expect(sent).toEqual([
      [origin],
      [origin, ...first],
      [
        origin,
        ...first,
        ...second,
        { role: "user", content: limitMessages.callLimitMessage },
      ],
    ]);
  });

  it("拒否を含めて結果を一件ずつ通知し、会話と同じ本文を使う", async () => {
    const cuts: AgentLoopCut[] = [];
    const pending = new Promise<void>(() => {});
    const { options, sent } = script({
      onCheckpoint(cut) {
        cuts.push(cut);
        if (cut.kind === "tool_result") throw new Error("通知先の失敗");
        return pending;
      },
    });
    expect((await runAgentLoop(options)).finalText).toBe("完了");
    expect(cuts).toEqual(expectedCuts);
    expect(
      cuts.flatMap((cut) =>
        cut.kind === "tool_result"
          ? [
              {
                role: "tool_result",
                toolUseId: cut.toolUseId,
                content: cut.content,
                isError: cut.isError,
              },
            ]
          : [],
      ),
    ).toEqual(sent.at(-1)?.filter((message) => message.role === "tool_result"));
  });

  it("実行直後に中断して捨てた結果と計数は通知しない", async () => {
    const onCheckpoint = vi.fn();
    let stopped = false;
    const { options, sent } = script({
      onCheckpoint,
      shouldAbort: () => stopped,
    });
    const executeTool = options.executeTool;
    options.executeTool = async (...args) => {
      const result = await executeTool(...args);
      if (result.toolCallId === "error") stopped = true;
      return result;
    };
    expect((await runAgentLoop(options)).stoppedReason).toBe("aborted");
    expect(sent).toHaveLength(1);
    expect(onCheckpoint.mock.calls).toEqual([[expectedCuts[0]]]);
  });
});

describe("checkpoint からの agent loop の再開", () => {
  it("応答を受けて結果が０件の切れ目では、全ツールを一度ずつ実行する", async () => {
    const whole = script();
    const result = await runAgentLoop(whole.options);
    const cutoff = new Error("応答を受けた直後に中断");
    const interrupted = script({
      onTextChunk: () => {
        throw cutoff;
      },
      onCheckpoint: vi.fn(),
    });
    await expect(runAgentLoop(interrupted.options)).rejects.toBe(cutoff);
    expect(interrupted.executeTool).not.toHaveBeenCalled();
    expect(interrupted.options.onCheckpoint).not.toHaveBeenCalled();
    const restored = rebuildAgentLoopResume({
      turns: [{ ...fixture.turns[0], results: [] }],
      phase: "batch",
      counters: initialCounters,
      savedLimits: fixture.limits,
      currentLimits: fixture.limits,
      ...limitMessages,
    });
    const continuation = script(
      { ...restored, messages: [origin, ...restored.messages] },
      1,
    );
    expect(await runAgentLoop(continuation.options)).toEqual(result);
    expect(continuation.sent).toEqual(whole.sent.slice(1));
    expect(continuation.executeTool.mock.calls).toEqual(
      whole.executeTool.mock.calls,
    );
    expect(continuation.executeTool.mock.calls.map(([, id]) => id)).toEqual([
      "long",
      "error",
      "ask",
      "read",
      "ask-next",
    ]);
  });

  it("上限の文を足した切れ目から再開し、最後の tool_use を実行せず終わる", async () => {
    const lastResponse: AgentLLMResponse = {
      blocks: [
        { type: "text", content: "上限で終了" },
        { type: "tool_use", id: "late", name: "search_codex", input: {} },
      ],
      stopReason: "tool_use",
    };
    const whole = script({}, 0, lastResponse);
    const result = await runAgentLoop(whole.options);
    const cuts: AgentLoopCut[] = [];
    const interrupted = script(
      {
        shouldAbort: () => {
          const latest = cuts.at(-1);
          return (
            latest?.kind === "counters" && latest.counters.limitMessageInserted
          );
        },
        onCheckpoint: (cut) => cuts.push(cut),
      },
      0,
      lastResponse,
    );
    expect((await runAgentLoop(interrupted.options)).stoppedReason).toBe(
      "aborted",
    );
    expect(interrupted.sent).toEqual(whole.sent.slice(0, 2));
    const restored = rebuildAgentLoopResume({
      ...foldCuts(cuts),
      savedLimits: fixture.limits,
      currentLimits: fixture.limits,
      ...limitMessages,
    });
    const continuation = script(
      { ...restored, messages: [origin, ...restored.messages] },
      2,
      lastResponse,
    );
    expect(await runAgentLoop(continuation.options)).toEqual(result);
    expect(result).toMatchObject({
      finalText: "上限で終了",
      stoppedReason: "limit_calls",
    });
    expect(continuation.sent).toEqual(whole.sent.slice(2));
    expect(continuation.sent[0].at(-1)).toEqual({
      role: "user",
      content: limitMessages.callLimitMessage,
    });
    expect(continuation.executeTool).not.toHaveBeenCalled();
  });

  it.each([
    { label: "上限未到達", maxToolCalls: 10 },
    { label: "上限到達", maxToolCalls: fixture.limits.maxToolCalls },
  ])(
    "$label の台本はすべての切れ目から同じ結果に続く",
    async ({ maxToolCalls }) => {
      const limits = { ...fixture.limits, maxToolCalls };
      const cuts: AgentLoopCut[] = [];
      const whole = script({
        ...limits,
        onCheckpoint: (cut) => cuts.push(cut),
      });
      const result = await runAgentLoop(whole.options);
      expect(cuts).toHaveLength(expectedCuts.length);

      for (let cutCount = 1; cutCount <= cuts.length; cutCount++) {
        const prefix: AgentLoopCut[] = [];
        const interrupted = script({
          ...limits,
          shouldAbort: () => prefix.length === cutCount,
          onCheckpoint(cut) {
            // 中断の境界までに届いた cut だけを保存する。
            if (prefix.length < cutCount) prefix.push(cut);
          },
        });
        expect((await runAgentLoop(interrupted.options)).stoppedReason).toBe(
          "aborted",
        );
        expect(prefix).toEqual(cuts.slice(0, cutCount));
        const saved = foldCuts(prefix);
        expect(interrupted.sent).toEqual(
          whole.sent.slice(0, saved.turns.length),
        );
        const { messages, ...restored } = rebuildAgentLoopResume({
          ...saved,
          savedLimits: limits,
          currentLimits: limits,
          ...limitMessages,
        });
        const resumedCuts: AgentLoopCut[] = [];
        const continuation = script(
          {
            ...restored,
            messages: [origin, ...messages],
            onCheckpoint: (cut) => resumedCuts.push(cut),
          },
          saved.turns.length,
        );
        const suffix = cuts.slice(cutCount);
        expect(
          await runAgentLoop(continuation.options),
          `cut ${cutCount}`,
        ).toEqual(result);
        expect(continuation.sent).toEqual(whole.sent.slice(saved.turns.length));
        expect(continuation.onTextChunk.mock.calls).toEqual(
          whole.onTextChunk.mock.calls.slice(saved.turns.length),
        );
        expect(resumedCuts).toEqual(suffix);
        expect(continuation.executeTool.mock.calls.map(([, id]) => id)).toEqual(
          suffix.flatMap((cut) =>
            cut.kind === "tool_result" &&
            Object.hasOwn(toolResults, cut.toolUseId)
              ? [cut.toolUseId]
              : [],
          ),
        );
        const { turnIndex, cutCount: fixtureCutCount } = fixture.resumeAfter;
        if (
          maxToolCalls === fixture.limits.maxToolCalls &&
          cutCount === fixture.turns[0].cuts.length + fixtureCutCount
        ) {
          expect(resumedCuts).toEqual(
            fixture.turns[turnIndex].cuts.slice(fixtureCutCount),
          );
        }
      }
    },
  );

  it("質問の手前から再開し、保存済みの結果と古い capability は渡し直さない", async () => {
    const cuts: AgentLoopCut[] = [];
    const whole = script({ onCheckpoint: (cut) => cuts.push(cut) });
    await runAgentLoop(whole.options);
    const saved = foldCuts(cuts.slice(0, 2));
    const { messages, resume } = rebuildAgentLoopResume({
      ...saved,
      phase: "question",
      savedLimits: fixture.limits,
      currentLimits: fixture.limits,
      ...limitMessages,
    });
    expect(resume.batch?.done.size).toBe(2);
    const batch = resume.batch!;
    batch.response.agentAuthorityCapabilities = {
      ask: {
        capability: "古い capability",
        executionId: "以前の実行",
        chatMessageId: "assistant",
        mainOwnedProvenanceId: "provenance",
      },
    };
    const records = Object.freeze([...resume.toolCallRecords]);
    const citations = Object.freeze([
      { url: "https://example.com", title: "引用", citedText: "本文" },
    ]);
    const continuation = script(
      {
        messages: [origin, ...messages],
        resume: { ...resume, toolCallRecords: records, citations },
      },
      1,
    );
    const result = await runAgentLoop(continuation.options);
    expect(continuation.executeTool.mock.calls[0]).toEqual([
      "ask_user",
      "ask",
      fixture.turns[0].toolUses[2].input,
    ]);
    expect(records).toHaveLength(2);
    expect(result.toolCallRecords).toHaveLength(6);
    expect(result.toolCallRecords).not.toBe(records);
    expect(result.citations).toEqual(citations);
    expect(result.citations).not.toBe(citations);
  });

  it.each([
    {
      limitMessageInserted: false,
      limitReason: null,
      message: limitMessages.userQuestionLimitMessage,
      reason: "limit_questions",
    },
    {
      limitMessageInserted: true,
      limitReason: "limit_tokens" as const,
      message: limitMessages.tokenBudgetMessage,
      reason: "limit_tokens",
    },
  ])(
    "保存された上限を緩めず、上限メッセージを復元する ($reason)",
    ({ limitMessageInserted, limitReason, message, reason }) => {
      const result = rebuildAgentLoopResume({
        turns: [],
        phase: "awaiting_response",
        counters: {
          ...initialCounters,
          totalCalls: 4,
          userQuestionCalls: 1,
          totalTokens: 201,
          limitMessageInserted,
          limitReason,
          cost: 0.25,
          tokensIn: 45,
          tokensOut: 12,
        },
        savedLimits: fixture.limits,
        currentLimits: {
          tokenBudget: 250,
          maxToolCalls: 99,
          maxUserQuestions: 1,
        },
        ...limitMessages,
      });
      expect(result).toEqual({
        messages: [{ role: "user", content: message }],
        tokenBudget: 200,
        maxToolCalls: 4,
        maxUserQuestions: 1,
        resume: {
          ...initialCounters,
          totalCalls: 4,
          userQuestionCalls: 1,
          totalTokens: 201,
          limitMessageInserted: true,
          limitReason: reason,
          cost: 0.25,
          tokensIn: 45,
          tokensOut: 12,
          toolCallRecords: [],
          citations: [],
        },
      });
    },
  );
});
