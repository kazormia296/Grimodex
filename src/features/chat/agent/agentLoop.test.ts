import { describe, it, expect, vi } from "vitest";

// ensureTokenizer は WASM ロードを伴うのでスタブ化（ループのロジックだけ検証する）。
// countTokens は 1 char = 1 token の決定的スタブ（truncation 計算を検証可能にする）。
vi.mock("../contextBuilder", () => ({
  ensureTokenizer: vi.fn(async () => {}),
  countTokens: (s: string) => (s ? s.length : 0),
}));

import {
  renderAgentConversationPayloads,
  renderAgentToolPayloads,
} from "../../../../electron/shared/agentPayloadRenderer";
import {
  ContextWindowExceededError,
  finalizeTurnPayload,
  type TurnPayloadProvider,
  type TurnToolProtocol,
} from "../../../../electron/shared/turnPayloadFinalizer";
import { runAgentLoop, type AgentLoopOptions } from "./agentLoop";
import type {
  AgentLLMResponse,
  AgentMessagePayload,
  AgentToolDefinition,
  ToolResult,
  Citation,
  ResponseBlock,
} from "./agentTypes";
import { parseHermesToolCalls } from "../toolProtocolParse";
import { showFigureTool, showPageTool } from "./chatFigureTools";

/** テスト用の最小ツール定義（dispatch 宣言ゲートが参照するのは name のみ）。 */
function tool(name: string): AgentToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: "object", properties: {}, required: [] },
  };
}

function toolUseResponse(
  name: string,
  id = "tool-1",
  input: Record<string, unknown> = {},
): AgentLLMResponse {
  return {
    blocks: [{ type: "tool_use", id, name, input }],
    stopReason: "tool_use",
  };
}

function endResponse(text = "done"): AgentLLMResponse {
  return { blocks: [{ type: "text", content: text }], stopReason: "end_turn" };
}

function toolResult(overrides: Partial<ToolResult> = {}): ToolResult {
  return {
    toolCallId: "tool-1",
    name: "search_codex",
    content: { ok: true },
    summary: "ok",
    tokensUsed: 5,
    ...overrides,
  };
}

function baseOptions(over: Partial<AgentLoopOptions> = {}): AgentLoopOptions {
  return {
    messages: [{ role: "user", content: "hi" }],
    // 既存テストが使うツール名を宣言しておく（dispatch 宣言ゲートが
    // 未宣言ツールを拒否するため、宣言しないと実行されない）。
    tools: [tool("search_codex"), tool("ask_user")],
    tokenBudget: 100_000,
    sendToLLM: vi.fn(),
    executeTool: vi.fn(async () => toolResult()),
    onProgress: vi.fn(),
    onTextChunk: vi.fn(),
    callLimitMessage: "CALL_LIMIT",
    tokenBudgetMessage: "TOKEN_LIMIT",
    userQuestionLimitMessage: "UQ_LIMIT",
    ...over,
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("runAgentLoop", () => {
  it.each([true, false])(
    "ページの訂正は一度だけ（成功 %s）",
    async (corrected) => {
      const name = "show_page";
      const args = {
        title: "題",
        html: "<b>文</b>",
        summary: "概要",
        refs: [],
      };
      const executeTool = vi.fn<AgentLoopOptions["executeTool"]>(
        async (_, toolCallId, input) => ({
          ...(await showPageTool(input, {
            projectId: null,
            currentSceneId: null,
          })),
          toolCallId,
        }),
      );
      let calls = 0;
      const sendToLLM = vi.fn<AgentLoopOptions["sendToLLM"]>(async () =>
        ++calls <= 3
          ? toolUseResponse(
              name,
              String(calls),
              calls === 1 || !corrected ? { title: "題" } : args,
            )
          : endResponse(),
      );
      const { toolCallRecords } = await runAgentLoop(
        baseOptions({ tools: [tool(name)], sendToLLM, executeTool }),
      );
      expect(executeTool).toHaveBeenCalledTimes(2);
      expect(toolCallRecords.map((r) => r.params)).toEqual(
        Array(3).fill({ title: "題", kind: "html" }),
      );
      expect(toolCallRecords.flatMap((r) => r.page ?? [])).toEqual(
        corrected ? [{ version: 1, kind: "html", ...args }] : [],
      );
      expect(sendToLLM.mock.calls.at(-1)![0].at(-1)).toMatchObject({
        content: expect.stringContaining(
          corrected ? "Only one" : "answer in text",
        ),
      });
    },
  );
  it.each([null, "図", 1])(
    "図の引数 %j は空の題で記録し、失敗を返して続ける",
    async (input) => {
      const name = "show_figure";
      const sendToLLM = vi
        .fn<AgentLoopOptions["sendToLLM"]>()
        .mockResolvedValueOnce(toolUseResponse(name, "1", input as never))
        .mockResolvedValueOnce(endResponse());
      const result = await runAgentLoop(
        baseOptions({
          tools: [tool(name)],
          sendToLLM,
          executeTool: async (_, toolCallId, params) => ({
            ...(await showFigureTool(params, {
              projectId: null,
              currentSceneId: null,
            })),
            toolCallId,
          }),
        }),
      );
      expect(result.toolCallRecords).toMatchObject([
        { name, params: { kind: "relation", title: "" } },
      ]);
      expect(sendToLLM.mock.calls[1]?.[0].at(-1)).toMatchObject({
        toolUseId: "1",
        isError: true,
        content: expect.stringContaining("retry once"),
      });
    },
  );
  it.each([true, false])(
    "図は失敗後に一度だけ訂正できる（訂正成功 %s）",
    async (corrected) => {
      const name = "show_figure";
      const input = {
        title: "関係",
        nodes: [{ key: "a", name: "仮" }],
        edges: [],
      };
      const figure = {
        ...input,
        version: 1,
        kind: "relation",
        note: null,
        nodes: [{ key: "a", name: "登録名", codexId: "1" }],
      } as const;
      const executeTool = vi.fn<AgentLoopOptions["executeTool"]>(
        async (_, toolCallId) =>
          toolResult({
            name,
            toolCallId,
            ...(corrected && toolCallId === "2"
              ? { figure, content: { shown: true } }
              : { error: "invalid edge" }),
          }),
      );
      let calls = 0;
      const sendToLLM = vi.fn<AgentLoopOptions["sendToLLM"]>(async () =>
        ++calls <= 3
          ? toolUseResponse(name, String(calls), input)
          : endResponse(),
      );
      const { toolCallRecords } = await runAgentLoop(
        baseOptions({ tools: [tool(name)], executeTool, sendToLLM }),
      );
      expect(executeTool).toHaveBeenCalledTimes(2);
      expect(toolCallRecords.map((r) => r.params)).toEqual(
        Array(3).fill({ title: "関係", kind: "relation" }),
      );
      expect(toolCallRecords.flatMap((r) => r.figure ?? [])).toEqual(
        corrected ? [figure] : [],
      );
      const messages = sendToLLM.mock.calls.at(-1)![0];
      expect(JSON.stringify(messages)).not.toContain("登録名");
      expect(messages[1]).toMatchObject({ toolUses: [{ input }] });
      expect(messages[2]).toMatchObject({
        content: expect.stringMatching(/invalid edge.*retry/i),
      });
      if (!corrected)
        expect(messages[4]).toMatchObject({
          content: expect.stringContaining("answer in text"),
        });
      expect(messages[6]).toMatchObject({ toolUseId: "3", isError: true });
    },
  );
  it("awaits a slow tool Promise before calling the LLM again", async () => {
    let resolveTool!: (r: ToolResult) => void;
    const pending = new Promise<ToolResult>((res) => {
      resolveTool = res;
    });
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValueOnce(toolUseResponse("ask_user"))
      .mockResolvedValueOnce(endResponse());
    const executeTool = vi.fn(() => pending);

    const loop = runAgentLoop(baseOptions({ sendToLLM, executeTool }));
    await tick();

    // ツールが未解決の間は次の sendToLLM を呼ばない（= ループが待機している）。
    expect(sendToLLM).toHaveBeenCalledTimes(1);

    resolveTool(toolResult({ name: "ask_user" }));
    await loop;

    expect(sendToLLM).toHaveBeenCalledTimes(2);
  });

  // OpenAI Responses の推論継続: signature 付き thinking ブロックは次ターンの
  // assistant メッセージに thinkingBlocks として round-trip される(Rust 側で
  // reasoning item として echo するための土台)。signature 無しは round-trip しない。
  it("round-trips reasoning thinking blocks (with signature) into the next LLM call", async () => {
    const sig = JSON.stringify({ id: "rs_1", ec: "ENC==" });
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValueOnce({
        blocks: [
          { type: "thinking", content: "考え中", signature: sig },
          { type: "tool_use", id: "tool-1", name: "search_codex", input: {} },
        ],
        stopReason: "tool_use",
      })
      .mockResolvedValueOnce(endResponse());

    await runAgentLoop(
      baseOptions({ sendToLLM, executeTool: vi.fn(async () => toolResult()) }),
    );

    expect(sendToLLM).toHaveBeenCalledTimes(2);
    const secondCallMessages = sendToLLM.mock.calls[1][0];
    const assistant = secondCallMessages.find((m) => m.role === "assistant");
    expect(assistant?.thinkingBlocks).toEqual([
      { thinking: "考え中", signature: sig },
    ]);
  });

  it("drops thinking blocks without a signature (no round-trip)", async () => {
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValueOnce({
        blocks: [
          { type: "thinking", content: "x", signature: "" },
          { type: "tool_use", id: "tool-1", name: "search_codex", input: {} },
        ],
        stopReason: "tool_use",
      })
      .mockResolvedValueOnce(endResponse());

    await runAgentLoop(
      baseOptions({ sendToLLM, executeTool: vi.fn(async () => toolResult()) }),
    );

    const assistant = sendToLLM.mock.calls[1][0].find(
      (m) => m.role === "assistant",
    );
    expect(assistant?.thinkingBlocks).toBeUndefined();
  });

  it("aborts after a tool resolves without firing the next LLM call (runaway guard)", async () => {
    let resolveTool!: (r: ToolResult) => void;
    const pending = new Promise<ToolResult>((res) => {
      resolveTool = res;
    });
    let aborted = false;
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValue(toolUseResponse("ask_user"));
    const executeTool = vi.fn(() => pending);

    const loop = runAgentLoop(
      baseOptions({ sendToLLM, executeTool, shouldAbort: () => aborted }),
    );
    await tick();
    expect(sendToLLM).toHaveBeenCalledTimes(1);

    // Stop 相当: 中断フラグを立ててから Promise を解決する。
    aborted = true;
    resolveTool(toolResult({ name: "ask_user" }));
    await loop;

    // 解決後に sendToLLM が再発火していないこと（暴走しない）。
    expect(sendToLLM).toHaveBeenCalledTimes(1);
  });

  it.each([
    { keep: true, error: undefined, count: 1 },
    { keep: true, error: "失敗", count: 0 },
    { keep: true, error: "", count: 0 },
    { keep: false, error: undefined, count: 0 },
  ])(
    "停止後の道具: keep=$keep error=$error → 記録 $count 件",
    async ({ keep, error, count }) => {
      const name = "update_event";
      let stopped = false;
      const sendToLLM = vi.fn(async () => toolUseResponse(name));
      const onCheckpoint = vi.fn();
      const onToolComplete = vi.fn();
      const result = await runAgentLoop(
        baseOptions({
          tools: [tool(name)],
          sendToLLM,
          shouldAbort: () => stopped,
          keepsAfterStop: (toolName) => keep && toolName === name,
          executeTool: async () => {
            stopped = true;
            return toolResult({ name, error });
          },
          onCheckpoint,
          onToolComplete,
        }),
      );
      expect(result.stoppedReason).toBe("aborted");
      expect(sendToLLM).toHaveBeenCalledOnce();
      expect(onCheckpoint).not.toHaveBeenCalled();
      expect(result.toolCallRecords).toHaveLength(count);
      expect(onToolComplete).toHaveBeenCalledTimes(count);
      if (count) {
        expect(result.toolCallRecords[0]).toEqual({
          name,
          params: {},
          resultSummary: "ok",
          tokensUsed: 5,
        });
        expect(onToolComplete).toHaveBeenCalledWith(
          result.toolCallRecords[0],
          true,
        );
      }
    },
  );

  it.each([
    { declared: true, error: undefined, timing: false },
    { declared: true, error: "", timing: undefined },
    { declared: true, error: "失敗", timing: undefined },
    { declared: false, error: undefined, timing: undefined },
  ])(
    "停止前の成功だけ時点を伝える（宣言=$declared、エラー=$error）",
    async ({ declared, error, timing }) => {
      const name = "update_event";
      const onToolComplete = vi.fn();
      const executeTool = vi.fn(async () => toolResult({ name, error }));
      const result = await runAgentLoop(
        baseOptions({
          tools: declared ? [tool(name)] : [],
          sendToLLM: vi
            .fn()
            .mockResolvedValueOnce(toolUseResponse(name))
            .mockResolvedValueOnce(endResponse()),
          keepsAfterStop: () => true,
          onToolComplete,
          executeTool,
        }),
      );
      expect(executeTool).toHaveBeenCalledTimes(declared ? 1 : 0);
      expect(onToolComplete).toHaveBeenCalledOnce();
      expect(onToolComplete.mock.calls[0][1]).toBe(timing);
      expect(result.toolCallRecords[0]).toEqual({
        name,
        params: {},
        resultSummary: declared
          ? "ok"
          : `Tool not available this turn: ${name}`,
        tokensUsed: declared ? 5 : 0,
      });
    },
  );

  it("does not start a new turn when aborted between turns", async () => {
    let aborted = false;
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockImplementation(async () => {
        aborted = true; // 1ターン目の LLM 応答後に中断要求が入る想定
        return toolUseResponse("search_codex");
      });
    const loop = runAgentLoop(
      baseOptions({ sendToLLM, shouldAbort: () => aborted }),
    );
    await loop;
    // tool 実行直後の abort チェックで return するため、2ターン目は無い。
    expect(sendToLLM).toHaveBeenCalledTimes(1);
  });

  it("exempts ask_user from MAX_TOOL_CALLS and caps it via MAX_USER_QUESTIONS", async () => {
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValue(toolUseResponse("ask_user"));
    const executeTool = vi.fn(async () =>
      toolResult({ name: "ask_user", tokensUsed: 1 }),
    );
    await runAgentLoop(baseOptions({ sendToLLM, executeTool }));

    // ask_user だけを繰り返すと、データツール上限(10)ではなく質問上限(8)で止まる。
    // 挿入される制御メッセージが UQ_LIMIT であることがその証左。
    const lastCallMessages = sendToLLM.mock.calls.at(-1)?.[0] ?? [];
    const hasUqLimit = lastCallMessages.some(
      (m) => "content" in m && m.content === "UQ_LIMIT",
    );
    const hasCallLimit = lastCallMessages.some(
      (m) => "content" in m && m.content === "CALL_LIMIT",
    );
    expect(hasUqLimit).toBe(true);
    expect(hasCallLimit).toBe(false);
  });

  it("UI 操作ツールの結果の undoId を tool 呼び出しの記録に写す（無い結果には付けない）", async () => {
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValueOnce(toolUseResponse("run_app_command", "u1"))
      .mockResolvedValueOnce(toolUseResponse("search_codex", "u2"))
      .mockResolvedValue(endResponse());
    const executeTool = vi.fn(async (name: string, id: string) =>
      toolResult({
        toolCallId: id,
        name,
        ...(name === "run_app_command" ? { undoId: "undo-1" } : {}),
      }),
    );
    const result = await runAgentLoop(
      baseOptions({
        sendToLLM,
        executeTool,
        tools: [tool("run_app_command"), tool("search_codex")],
      }),
    );
    expect(result.toolCallRecords[0]).toMatchObject({
      name: "run_app_command",
      undoId: "undo-1",
    });
    expect(result.toolCallRecords[1]).not.toHaveProperty("undoId");
  });

  it("counts data tools toward MAX_TOOL_CALLS", async () => {
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValue(toolUseResponse("search_codex"));
    const executeTool = vi.fn(async () =>
      toolResult({ name: "search_codex", tokensUsed: 1 }),
    );
    await runAgentLoop(baseOptions({ sendToLLM, executeTool }));

    const lastCallMessages = sendToLLM.mock.calls.at(-1)?.[0] ?? [];
    const hasCallLimit = lastCallMessages.some(
      (m) => "content" in m && m.content === "CALL_LIMIT",
    );
    expect(hasCallLimit).toBe(true);
  });
});

describe("runAgentLoop — output truncation", () => {
  const truncatedResponses: [string, AgentLLMResponse][] = [
    [
      "text max_tokens",
      {
        blocks: [{ type: "text", content: "partial" }],
        stopReason: "max_tokens",
      },
    ],
    [
      "thinking max_tokens",
      {
        blocks: [{ type: "thinking", content: "partial", signature: "sig" }],
        stopReason: "max_tokens",
      },
    ],
    [
      "tool_use max_tokens",
      {
        blocks: [
          { type: "text", content: "partial" },
          { type: "tool_use", id: "tool-1", name: "search_codex", input: {} },
        ],
        stopReason: "max_tokens",
      },
    ],
    [
      "text length",
      {
        blocks: [{ type: "text", content: "partial" }],
        stopReason: "length",
      } as unknown as AgentLLMResponse,
    ],
  ];

  it.each(truncatedResponses)(
    "reports %s without executing tools",
    async (_label, response) => {
      const executeTool = vi.fn(async () => toolResult());
      const result = await runAgentLoop(
        baseOptions({
          sendToLLM: vi.fn().mockResolvedValue(response),
          executeTool,
        }),
      );

      expect(result.outputTruncated).toBe(true);
      expect(executeTool).not.toHaveBeenCalled();
    },
  );

  it("reports no truncation after tool_use followed by end_turn", async () => {
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValueOnce(toolUseResponse("search_codex"))
      .mockResolvedValueOnce(endResponse());
    const executeTool = vi.fn(async () => toolResult());
    const result = await runAgentLoop(baseOptions({ sendToLLM, executeTool }));

    expect(executeTool).toHaveBeenCalledOnce();
    expect(result.outputTruncated).toBe(false);
  });

  it("does not mark an aborted truncated response", async () => {
    let aborted = false;
    const result = await runAgentLoop(
      baseOptions({
        shouldAbort: () => aborted,
        sendToLLM: vi.fn<AgentLoopOptions["sendToLLM"]>(async () => {
          aborted = true;
          return {
            blocks: [{ type: "text", content: "partial" }],
            stopReason: "max_tokens",
          };
        }),
      }),
    );

    // 停止の扱い（stoppedReason と後続の処理）は呼び手のまま変えない。
    expect(result.outputTruncated).toBe(false);
  });
});

// ── tool_result content の整形（not-found 格上げ / 個別サイズ上限）──────────────
describe("runAgentLoop — tool_result content shaping", () => {
  /** 2 ターン目に LLM へ渡った tool_result メッセージを取り出す。 */
  function secondTurnToolResult(
    sendToLLM: ReturnType<typeof vi.fn<AgentLoopOptions["sendToLLM"]>>,
  ): Extract<AgentMessagePayload, { role: "tool_result" }> | undefined {
    const messages = sendToLLM.mock.calls[1]?.[0] ?? [];
    return messages.find(
      (m): m is Extract<AgentMessagePayload, { role: "tool_result" }> =>
        m.role === "tool_result",
    );
  }

  it("promotes summary to content when a tool returns null (not-found)", async () => {
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValueOnce(toolUseResponse("search_codex"))
      .mockResolvedValueOnce(endResponse());
    const executeTool = vi.fn(async () =>
      toolResult({ content: null, summary: "Scene not found" }),
    );

    await runAgentLoop(baseOptions({ sendToLLM, executeTool }));

    const tr = secondTurnToolResult(sendToLLM);
    expect(tr?.content).toBe("Scene not found");
    expect(tr?.content).not.toBe("null");
    expect(tr?.isError).toBe(false);
  });

  it("falls back to an explicit not-found message when summary is empty", async () => {
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValueOnce(toolUseResponse("search_codex"))
      .mockResolvedValueOnce(endResponse());
    const executeTool = vi.fn(async () =>
      toolResult({ content: null, summary: "" }),
    );

    await runAgentLoop(baseOptions({ sendToLLM, executeTool }));

    expect(secondTurnToolResult(sendToLLM)?.content).toBe(
      "No result (not found).",
    );
  });

  it("keeps small results intact (no truncation)", async () => {
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValueOnce(toolUseResponse("search_codex"))
      .mockResolvedValueOnce(endResponse());
    const executeTool = vi.fn(async () => toolResult());

    await runAgentLoop(baseOptions({ sendToLLM, executeTool }));

    expect(secondTurnToolResult(sendToLLM)?.content).toBe('{"ok":true}');
  });

  it("truncates an oversized tool_result to 25% of tokenBudget with a marker", async () => {
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValueOnce(toolUseResponse("search_codex"))
      .mockResolvedValueOnce(endResponse());
    // JSON 化すると 411 chars (= スタブで 411 tokens)。budget 100 → cap 25。
    const executeTool = vi.fn(async () =>
      toolResult({ content: { text: "x".repeat(400) }, tokensUsed: 1 }),
    );

    await runAgentLoop(
      baseOptions({ sendToLLM, executeTool, tokenBudget: 100 }),
    );

    const content = secondTurnToolResult(sendToLLM)?.content ?? "";
    expect(content).toContain("...[truncated: 元 411 tokens]");
    expect(content.startsWith('{"text":"' + "x".repeat(16))).toBe(true);
    expect(content.length).toBeLessThan(100);
  });

  it("切った結果は切った後の数で予算に入れ、次の応答の道具も実行する", async () => {
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValueOnce(toolUseResponse("search_codex"))
      .mockResolvedValueOnce(toolUseResponse("search_codex"))
      .mockResolvedValueOnce(endResponse());
    // 1 件目だけが予算 400 を超え、上限 100 で切れる。
    const executeTool = vi
      .fn<AgentLoopOptions["executeTool"]>()
      .mockResolvedValueOnce(
        toolResult({ content: { text: "x".repeat(400) }, tokensUsed: 411 }),
      )
      .mockResolvedValueOnce(toolResult({ tokensUsed: 11 }));
    const progress: number[] = [];

    const result = await runAgentLoop(
      baseOptions({
        sendToLLM,
        executeTool,
        tokenBudget: 400,
        onProgress: ({ tokensUsed }) => void progress.push(tokensUsed),
      }),
    );

    const sent = secondTurnToolResult(sendToLLM)!.content.length;
    expect(sent).toBeLessThan(411);
    expect(executeTool).toHaveBeenCalledTimes(2);
    expect(result.stoppedReason).toBe("completed");
    expect(result.toolCallRecords.map((row) => row.tokensUsed)).toEqual([
      sent,
      11,
    ]);
    expect(progress).toEqual([0, sent, sent, sent + 11]);
  });
});

describe("runAgentLoop — 窓の超過", () => {
  type Route = [
    name: string,
    provider: TurnPayloadProvider,
    apiVariant: string | null,
    toolProtocol: TurnToolProtocol,
  ];
  const routes: Route[] = [
    ["Anthropic", "anthropic", null, "native"],
    ["OpenAI", "openai", null, "native"],
    ["Responses", "openai", "responses", "native"],
    ["Hermes", "openai-compatible", null, "hermes"],
    ["Ollama", "ollama", null, "native"],
  ];
  const anthropic = routes[0]!;

  /** 1 回の応答で道具を 8 件呼び、次に答える相手。送る形で数え、窓を超えたら送らない。 */
  async function run(
    [, provider, apiVariant, toolProtocol]: Route,
    contextWindow: number,
    resume?: AgentLoopOptions["resume"],
    options: Partial<AgentLoopOptions> = {},
  ) {
    const sizes: number[] = [];
    const sent: AgentMessagePayload[][] = [];
    const call: AgentLLMResponse = {
      blocks: Array.from({ length: 8 }, (_, index) => ({
        type: "tool_use" as const,
        id: `read-${index}`,
        name: "search_codex",
        input: {},
      })),
      stopReason: "tool_use",
    };
    const sendToLLM = vi.fn<AgentLoopOptions["sendToLLM"]>(
      async (messages, tools) => {
        const route = { provider, apiVariant, toolProtocol };
        const { usage } = finalizeTurnPayload(
          {
            route: {
              ...route,
              surface: "agent",
              model: "test",
              contextWindow,
              contextWindowIsEffective: true,
              wireOutputTokens: 100,
            },
            system: { fallback: "" },
            messages,
            renderedConversationPayloads: renderAgentConversationPayloads(
              route,
              messages,
            ),
            renderedToolPayloads: renderAgentToolPayloads(route, tools),
          },
          (text) => text.length,
        );
        sizes.push(usage.reservedTotalTokens);
        sent.push([...messages]);
        return sent.length > 1 || resume ? endResponse() : call;
      },
    );
    const executeTool = vi.fn(async (_name: string, toolCallId: string) =>
      toolResult({
        toolCallId,
        content: Array.from({ length: 40 }, (_, n) => ({ n, 名前: "場面" })),
        tokensUsed: 1,
      }),
    );
    const result = await runAgentLoop(
      baseOptions({
        sendToLLM,
        executeTool,
        ...options,
        ...(resume && {
          resume: { ...resume, batch: { response: call, done: new Map() } },
        }),
      }),
    );
    return { result, sizes, sent, sendToLLM };
  }
  const resultsOf = (messages: AgentMessagePayload[]) =>
    messages.flatMap((row) => (row.role === "tool_result" ? row.content : []));

  it.each(routes)(
    "%s: 入る時は何も変えず、超える時は結果を短くして答えさせる",
    async (...route) => {
      const whole = await run(route, 1_000_000);
      expect(whole.result.stoppedReason).toBe("completed");
      const needed = whole.sizes[1]!;

      const fits = await run(route, needed);
      expect(fits.result).toMatchObject({
        stoppedReason: "completed",
        finalText: "done",
      });
      expect(fits.sent).toEqual(whole.sent);

      for (const missing of [1, 60, 2_000, 4_000]) {
        const { result, sizes, sent } = await run(route, needed - missing);
        expect(result).toMatchObject({
          stoppedReason: "limit_tokens",
          finalText: "done",
        });
        // 窓を超えた送信は相手に届かず、答えの送信は 1 回だけ。
        expect(sizes).toHaveLength(2);
        expect(sizes[1]).toBeLessThanOrEqual(needed - missing);
        expect(sent[1]!.at(-1)).toEqual({
          role: "user",
          content: "TOKEN_LIMIT",
        });
        expect(resultsOf(sent[1]!)).toHaveLength(8);
        expect(resultsOf(sent[1]!)).not.toEqual(resultsOf(whole.sent[1]!));
        expect(result.toolCallRecords).toEqual(whole.result.toolCallRecords);
      }
    },
  );

  it("回数の上限と重なった時は、知らせは 1 つで、理由は回数のまま", async () => {
    const whole = await run(anthropic, 1_000_000, undefined, {
      maxToolCalls: 8,
    });
    const { result, sent } = await run(
      anthropic,
      whole.sizes[1]! - 2_000,
      undefined,
      { maxToolCalls: 8 },
    );
    expect(result).toMatchObject({
      stoppedReason: "limit_calls",
      finalText: "done",
    });
    expect(sent[1]!.filter(({ role }) => role === "user")).toEqual([
      { role: "user", content: "hi" },
      { role: "user", content: "CALL_LIMIT" },
    ]);
  });

  it("控えから再開した最初の送信でも、同じように短くする", async () => {
    const resume: AgentLoopOptions["resume"] = {
      totalCalls: 0,
      userQuestionCalls: 0,
      totalTokens: 0,
      limitMessageInserted: false,
      limitReason: null,
      cost: null,
      tokensIn: null,
      tokensOut: null,
      toolCallRecords: [],
      citations: [],
    };
    const whole = await run(anthropic, 1_000_000, resume);
    expect(whole.result.stoppedReason).toBe("completed");
    const { result, sizes } = await run(
      anthropic,
      whole.sizes[0]! - 2_000,
      resume,
    );
    expect(result).toMatchObject({
      stoppedReason: "limit_tokens",
      finalText: "done",
    });
    expect(sizes).toHaveLength(1);
  });

  it("予算で切った結果が 2 回の応答にたまって窓を超える時も、答えまで進む", async () => {
    const sizes: number[] = [];
    const sendToLLM = vi.fn<AgentLoopOptions["sendToLLM"]>(async (messages) => {
      const used = JSON.stringify(messages).length;
      if (used > 1_000)
        throw new ContextWindowExceededError({
          systemTokens: 0,
          conversationTokens: used,
          toolTokens: 0,
          envelopeTokens: 0,
          safetyMarginTokens: 0,
          inputTokens: used,
          outputReservedTokens: 0,
          reservedTotalTokens: used,
          remainingTokens: 1_000 - used,
        });
      sizes.push(used);
      const last = messages.at(-1);
      return last?.role === "user" && last.content === "TOKEN_LIMIT"
        ? endResponse()
        : toolUseResponse("search_codex", `read-${sizes.length}`);
    });
    const executeTool = vi.fn(async (_name: string, toolCallId: string) =>
      toolResult({
        toolCallId,
        content: "x".repeat(5_000),
        tokensUsed: 5_000,
      }),
    );
    const result = await runAgentLoop(
      baseOptions({ sendToLLM, executeTool, tokenBudget: 1_600 }),
    );
    expect(result).toMatchObject({
      stoppedReason: "limit_tokens",
      finalText: "done",
    });
    expect(executeTool).toHaveBeenCalledTimes(2);
    expect(sizes).toHaveLength(3);
  });

  it("切る結果が無い送信と、窓のほかの失敗は、そのまま失敗する", async () => {
    await expect(run(anthropic, 150)).rejects.toMatchObject({
      code: "AI_CONTEXT_WINDOW_EXCEEDED",
    });
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValueOnce(toolUseResponse("search_codex"))
      .mockRejectedValueOnce(new Error("network"));
    const executeTool = vi.fn(async () =>
      toolResult({ content: "x".repeat(500) }),
    );
    await expect(
      runAgentLoop(baseOptions({ sendToLLM, executeTool })),
    ).rejects.toThrow("network");
    expect(sendToLLM).toHaveBeenCalledTimes(2);
  });
});

// ── dispatch 宣言ゲート (security review F-2) ────────────────────────────────
describe("runAgentLoop — 引数を読めなかった呼び出し", () => {
  const MESSAGE =
    "The tool input must be an object. Send a JSON object with fields from the tool schema.";
  const call = (id: string, name: string, unreadable = false) => ({
    type: "tool_use" as const,
    id,
    name,
    input: {},
    ...(unreadable ? { inputUnreadable: true as const } : {}),
  });

  it.each(["search_codex", "update_event", "ask_user"])(
    "%s を空の引数で実行せず、読める呼び出しと、直して送り直した呼び出しだけを実行する",
    async (name) => {
      const sendToLLM = vi
        .fn<AgentLoopOptions["sendToLLM"]>()
        .mockResolvedValueOnce({
          blocks: [call("bad", name, true), call("good", name)],
          stopReason: "tool_use",
        })
        .mockResolvedValueOnce({
          blocks: [call("fixed", name)],
          stopReason: "tool_use",
        })
        .mockResolvedValueOnce(endResponse());
      const executeTool = vi.fn<AgentLoopOptions["executeTool"]>(
        async (toolName, toolCallId) =>
          toolResult({ name: toolName, toolCallId }),
      );
      const res = await runAgentLoop(
        baseOptions({ tools: [tool(name)], sendToLLM, executeTool }),
      );
      expect(executeTool.mock.calls.map(([, id]) => id)).toEqual([
        "good",
        "fixed",
      ]);
      expect(res.toolCallRecords.map((r) => r.resultSummary)).toEqual([
        MESSAGE,
        "ok",
        "ok",
      ]);
      const next = sendToLLM.mock.calls[1]![0];
      expect(
        next.filter((message) => message.role === "tool_result"),
      ).toMatchObject([
        { toolUseId: "bad", content: `Error: ${MESSAGE}`, isError: true },
        { toolUseId: "good" },
        { toolUseId: "fixed" },
      ]);
      // 印は、次の送信にも道具の記録にも残さない。
      expect(JSON.stringify([next, res])).not.toContain("inputUnreadable");
    },
  );

  it.each(["length", "content_filter", "error"])(
    "途中で切れた応答（%s）の道具は 1 つも実行しない",
    async (stopReason) => {
      const executeTool = vi.fn(async () => toolResult());
      const sendToLLM = vi.fn(async () => ({
        blocks: [
          { type: "text" as const, content: "途中の本文" },
          call("closed", "search_codex"),
          call("cut", "search_codex", true),
        ],
        stopReason: stopReason as AgentLLMResponse["stopReason"],
      }));
      const res = await runAgentLoop(baseOptions({ sendToLLM, executeTool }));
      expect(executeTool).not.toHaveBeenCalled();
      expect(sendToLLM).toHaveBeenCalledOnce();
      expect(res).toMatchObject({
        finalText: "途中の本文",
        outputTruncated: stopReason === "length",
        endedEarly: true,
        toolCallRecords: [],
      });
    },
  );
});

describe("runAgentLoop — declared-tools dispatch gate", () => {
  // 実際の脅威を直接固定: get_scene は EXECUTORS に存在する実ツールだが、
  // このターンで宣言していなければ実行されてはならない（未実装名だと既存の
  // unknown-tool パスと区別できないため、あえて既存 executor 名でテストする）。
  it("rejects an undeclared but real executor (get_scene) without calling executeTool", async () => {
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValueOnce(toolUseResponse("get_scene"))
      .mockResolvedValueOnce(endResponse("recovered"));
    const executeTool = vi.fn(async () => toolResult());

    const res = await runAgentLoop(
      baseOptions({
        tools: [tool("search_codex")], // get_scene は宣言しない
        sendToLLM,
        executeTool,
      }),
    );

    // executeTool は未宣言ツールについて一度も呼ばれない。
    expect(executeTool).not.toHaveBeenCalled();
    // ループは止まらず error tool_result を積んで次ターンへ進み回復する。
    expect(sendToLLM).toHaveBeenCalledTimes(2);
    expect(res.finalText).toBe("recovered");
    // 拒否は error tool_result として次ターンの会話履歴に渡る。
    const secondTurnMessages = sendToLLM.mock.calls[1]?.[0] ?? [];
    const hasErrorToolResult = secondTurnMessages.some(
      (m) =>
        "content" in m &&
        typeof m.content === "string" &&
        m.content.includes("Tool not available this turn: get_scene"),
    );
    expect(hasErrorToolResult).toBe(true);
  });

  it("executes a declared tool normally (gate passes)", async () => {
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValueOnce(toolUseResponse("get_scene"))
      .mockResolvedValueOnce(endResponse());
    const executeTool = vi.fn(async () =>
      toolResult({ name: "get_scene", tokensUsed: 3 }),
    );

    await runAgentLoop(
      baseOptions({
        tools: [tool("get_scene")], // 今度は宣言する
        sendToLLM,
        executeTool,
      }),
    );

    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(executeTool).toHaveBeenCalledWith("get_scene", "tool-1", {});
  });
});

// ── Web 検索 (RAG): 引用・コストの累積 ──────────────────────────────────────
const cite = (url: string): Citation => ({ url, title: "t", citedText: "x" });

/** responses を順に返す sendToLLM を持つ options を作る（baseOptions 流用）。 */
function seqOptions(responses: AgentLLMResponse[]): AgentLoopOptions {
  let i = 0;
  return baseOptions({
    sendToLLM: vi.fn(() => Promise.resolve(responses[i++])),
    executeTool: vi.fn(async () =>
      toolResult({ name: "search_codex", tokensUsed: 10 }),
    ),
  });
}

describe("runAgentLoop — web search citations/cost accumulation", () => {
  it("returns citations and cost from a single end_turn response", async () => {
    const res = await runAgentLoop(
      seqOptions([
        {
          blocks: [{ type: "text", content: "answer" }],
          stopReason: "end_turn",
          citations: [cite("https://a.com")],
          cost: 0.012,
        },
      ]),
    );
    expect(res.finalText).toBe("answer");
    expect(res.citations.map((c) => c.url)).toEqual(["https://a.com"]);
    expect(res.cost).toBe(0.012);
  });

  it("accumulates across iterations, dedupes citations by url, sums cost", async () => {
    const res = await runAgentLoop(
      seqOptions([
        {
          blocks: [
            { type: "tool_use", id: "t1", name: "search_codex", input: {} },
          ],
          stopReason: "tool_use",
          citations: [cite("https://a.com")],
          cost: 0.01,
        },
        {
          blocks: [{ type: "text", content: "final" }],
          stopReason: "end_turn",
          citations: [cite("https://a.com"), cite("https://b.com")],
          cost: 0.02,
        },
      ]),
    );
    expect(res.finalText).toBe("final");
    expect(res.citations.map((c) => c.url)).toEqual([
      "https://a.com",
      "https://b.com",
    ]);
    expect(res.cost).toBeCloseTo(0.03, 5);
  });

  it("leaves cost null and citations empty when none provided (non-RAG)", async () => {
    const res = await runAgentLoop(
      seqOptions([
        {
          blocks: [{ type: "text", content: "plain" }],
          stopReason: "end_turn",
        },
      ]),
    );
    expect(res.citations).toEqual([]);
    expect(res.cost).toBeNull();
  });
});

// ── Hermes インバウンド契約 (受信パーサ) ────────────────────────────────────
// 実機なしで「本文 <tool_call> → 実 ToolUse → loop が turn-1 で終了しない」を
// 証明する。critical step (Hermes 本文 → blocks) は実パーサ parseHermesToolCalls
// を通すことで、parse_openai_response / parseOpenAIAgentResponse と同契約を担保。
describe("runAgentLoop — Hermes inbound contract", () => {
  /** parseOpenAIAgentResponse の Hermes 分岐と同じマッピングで応答を組む。 */
  function hermesResponse(body: string, allowed: string[]): AgentLLMResponse {
    const { strippedText, calls } = parseHermesToolCalls(body, allowed);
    const blocks: ResponseBlock[] = [];
    if (strippedText) blocks.push({ type: "text", content: strippedText });
    for (const c of calls) {
      blocks.push({ type: "tool_use", id: c.id, name: c.name, input: c.input });
    }
    return {
      blocks,
      stopReason: calls.length > 0 ? "tool_use" : "end_turn",
    };
  }

  it("continues past turn 1 on a body <tool_call> and executes the tool", async () => {
    const body =
      '検索します。\n<tool_call>{"name":"search_codex","arguments":{"query":"朱音"}}</tool_call>';
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValueOnce(hermesResponse(body, ["search_codex"]))
      .mockResolvedValueOnce(endResponse("final"));
    const executeTool = vi.fn(async () => toolResult({ name: "search_codex" }));

    const res = await runAgentLoop(baseOptions({ sendToLLM, executeTool }));

    // turn-1 で終了せず、合成 ID 付きでツールを実行し、2 ターン目で完了する。
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(executeTool).toHaveBeenCalledWith("search_codex", "hermes-0", {
      query: "朱音",
    });
    expect(sendToLLM).toHaveBeenCalledTimes(2);
    expect(res.finalText).toBe("final");
  });
});

// ── maxToolCalls / maxUserQuestions オーバーライド & stoppedReason ─────────────
describe("runAgentLoop — configurable limits & stoppedReason", () => {
  it.each([
    ["end_turn", undefined],
    ["stop_sequence", undefined],
    ["max_tokens", true],
    ["refusal", true],
    ["pause_turn", true],
    ["content_filter", true],
    ["tool_use", true],
  ])("最後の応答が %s なら endedEarly は %s", async (stopReason, expected) => {
    const res = await runAgentLoop(
      baseOptions({
        sendToLLM: vi.fn(async () => ({
          ...endResponse(),
          stopReason: stopReason as AgentLLMResponse["stopReason"],
        })),
      }),
    );
    expect(res.endedEarly).toBe(expected);
    expect(res.stoppedReason).toBe("completed");
  });

  it.each([
    ["普通に答えた", false, undefined],
    ["まだ道具を呼ぶ", true, true],
  ])(
    "上限の知らせの後に%s応答の endedEarly",
    async (_, callsTool, expected) => {
      let sends = 0;
      const res = await runAgentLoop(
        baseOptions({
          maxToolCalls: 1,
          sendToLLM: vi.fn(async () => {
            sends += 1;
            return sends === 1 || callsTool
              ? toolUseResponse("search_codex", `tool-${sends}`)
              : endResponse();
          }),
        }),
      );
      expect(sends).toBe(2);
      expect(res.stoppedReason).toBe("limit_calls");
      expect(res.endedEarly).toBe(expected);
    },
  );

  it("honors a custom maxToolCalls and reports limit_calls", async () => {
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValue(toolUseResponse("search_codex"));
    const executeTool = vi.fn(async () =>
      toolResult({ name: "search_codex", tokensUsed: 1 }),
    );

    const res = await runAgentLoop(
      baseOptions({ sendToLLM, executeTool, maxToolCalls: 2 }),
    );

    // 2 回でデータツール上限に達し、CALL_LIMIT を挿入してもう一度だけ応答を許す。
    expect(executeTool).toHaveBeenCalledTimes(2);
    expect(res.stoppedReason).toBe("limit_calls");
    const lastCallMessages = sendToLLM.mock.calls.at(-1)?.[0] ?? [];
    expect(
      lastCallMessages.some(
        (m) => "content" in m && m.content === "CALL_LIMIT",
      ),
    ).toBe(true);
  });

  it("honors a custom maxUserQuestions and reports limit_questions", async () => {
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValue(toolUseResponse("ask_user"));
    const executeTool = vi.fn(async () =>
      toolResult({ name: "ask_user", tokensUsed: 1 }),
    );

    const res = await runAgentLoop(
      baseOptions({ sendToLLM, executeTool, maxUserQuestions: 2 }),
    );

    expect(executeTool).toHaveBeenCalledTimes(2);
    expect(res.stoppedReason).toBe("limit_questions");
  });

  it("reports stoppedReason completed on a clean end_turn", async () => {
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValueOnce(endResponse("done"));
    const res = await runAgentLoop(baseOptions({ sendToLLM }));
    expect(res.stoppedReason).toBe("completed");
  });

  it("reports stoppedReason aborted when shouldAbort fires between turns", async () => {
    let aborted = false;
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockImplementation(async () => {
        aborted = true;
        return toolUseResponse("search_codex");
      });
    const res = await runAgentLoop(
      baseOptions({ sendToLLM, shouldAbort: () => aborted }),
    );
    expect(res.stoppedReason).toBe("aborted");
  });

  it("defaults to 10 data-tool calls when maxToolCalls is omitted", async () => {
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValue(toolUseResponse("search_codex"));
    const executeTool = vi.fn(async () =>
      toolResult({ name: "search_codex", tokensUsed: 1 }),
    );
    const res = await runAgentLoop(baseOptions({ sendToLLM, executeTool }));
    expect(executeTool).toHaveBeenCalledTimes(10);
    expect(res.stoppedReason).toBe("limit_calls");
  });
});

describe("runAgentLoop — settingProposal（propose_setting_change）", () => {
  const proposal = {
    id: "proposal-1",
    key: "editor.fontSize",
    value: "20",
  };

  it("成功した提案だけを record に載せ、モデルへの tool_result には載せない", async () => {
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValueOnce(
        toolUseResponse("propose_setting_change", "tool-1", {
          key: "editor.fontSize",
          value: "20",
        }),
      )
      .mockResolvedValueOnce(endResponse());
    const onToolComplete = vi.fn();
    const executeTool = vi.fn(async () =>
      toolResult({
        name: "propose_setting_change",
        content: { status: "proposed" },
        settingProposal: proposal,
      }),
    );
    const res = await runAgentLoop(
      baseOptions({
        sendToLLM,
        executeTool,
        onToolComplete,
        tools: [tool("propose_setting_change")],
      }),
    );
    expect(res.toolCallRecords[0]).toMatchObject({
      name: "propose_setting_change",
      settingProposal: proposal,
    });
    expect(onToolComplete).toHaveBeenCalledWith(
      expect.objectContaining({ settingProposal: proposal }),
    );
    const secondCall = sendToLLM.mock.calls[1]![0];
    expect(JSON.stringify(secondCall)).not.toContain("proposal-1");
  });

  it("error の結果・宣言外の呼び出しの record には提案を載せない（カードを出さない）", async () => {
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValueOnce({
        blocks: [
          {
            type: "tool_use",
            id: "tool-1",
            name: "propose_setting_change",
            input: {},
          },
          { type: "tool_use", id: "tool-2", name: "undeclared", input: {} },
        ],
        stopReason: "tool_use",
      })
      .mockResolvedValueOnce(endResponse());
    const executeTool = vi.fn(async () =>
      toolResult({
        name: "propose_setting_change",
        content: null,
        error: "Invalid value",
        settingProposal: proposal,
      }),
    );
    const res = await runAgentLoop(
      baseOptions({
        sendToLLM,
        executeTool,
        tools: [tool("propose_setting_change")],
      }),
    );
    expect(res.toolCallRecords).toHaveLength(2);
    for (const record of res.toolCallRecords) {
      expect(record.settingProposal).toBeUndefined();
    }
  });
});
