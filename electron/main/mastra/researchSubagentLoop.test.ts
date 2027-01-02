import { readFileSync } from "node:fs";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  createM4ReadToolDefinitions,
  M4_READ_TOOL_NAMES,
} from "../../shared/agentReadToolDefinitions.js";
import { AgentToolGuidanceError } from "../../shared/agentToolFailure.js";
import type { AiAuditEventInput } from "../../shared/aiAuditEvents.js";
import { AI_REQUEST_STOPPED_BY_USER } from "../../shared/aiRequestStop.js";
import { createMastraUiToolDefinitions } from "../../shared/mastraUiToolDefinitions.js";
import {
  createMainAgentAuditSink,
  type MainAgentAuditHandle,
  type MainAgentAuditSink,
} from "./agentAuditSink.js";
import {
  createAgentLanguageModel,
  grimodexProviderOptions,
  type AgentSendGuard,
} from "./agentLanguageModel.js";
import {
  createRecordingAudit,
  loadMastraForTest,
} from "./agentModel.testSupport.js";
import {
  AGENT_CALL_OPTIONS,
  AGENT_NO_RETRY_CONFIG,
  AgentModelError,
} from "./agentModelPolicy.js";
import type {
  MastraAgentRuntime,
  MastraAgentToolBinding,
  MastraAgentTurnInput,
} from "./agentRuntime.js";
import type {
  AgentRoute,
  AgentSend,
  AgentWireArgs,
  AgentWireResponse,
} from "./agentWire.js";
import {
  RESEARCH_SUBAGENT_TOOL_NAMES,
  runResearchSubagent,
} from "./researchSubagentLoop.js";

const route: AgentRoute = {
  provider: "anthropic",
  model: "claude-x",
  endpointId: null,
  apiVariant: null,
  expectedOllamaEndpoint: null,
  thinking: null,
  effort: null,
  reasoningEnabled: null,
  reasoningEffort: null,
  webSearch: null,
};
const pathId = "agent_research_subagent";
const guidance =
  "Research sub-agent limit reached (4 per turn). Summarize with the information you already have.";
const expectedNames = [
  ...M4_READ_TOOL_NAMES,
  "get_ui_state",
  "get_app_help_index",
  "get_app_help",
];
function definitions() {
  const all = [
    ...createM4ReadToolDefinitions(),
    ...createMastraUiToolDefinitions(),
  ];
  return expectedNames.map((name) => all.find((tool) => tool.name === name)!);
}

let runtime: MastraAgentRuntime;
let adapter: typeof import("./agentToolAdapter.js");
beforeAll(async () => {
  await loadMastraForTest();
  adapter = await import("./agentToolAdapter.js");
  runtime = (await import("./agentRuntime.js")).createMastraAgentRuntime();
});
afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
});
afterAll(async () => {
  const { guard } = await loadMastraForTest();
  guard.restore();
  vi.resetModules();
  expect(guard.external()).toEqual([]);
});

function response(text = "done", ...tools: string[]): AgentWireResponse {
  return {
    stopReason: tools.length ? "tool_use" : "end_turn",
    blocks: [
      ...(text ? [{ type: "text" as const, content: text }] : []),
      ...tools.map((name, index) => ({
        type: "tool_use" as const,
        id: `tool-${index}`,
        name,
        input: {},
      })),
    ],
    inputTokens: 10,
    outputTokens: 2,
    cacheReadTokens: 3,
    cacheWriteTokens: 4,
    cost: 0.5,
  };
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

function fixture() {
  const rows: AiAuditEventInput[] = [];
  const real = createMainAgentAuditSink({
    pathId,
    operationId: "operation",
    expectedWorkspacePath: "/workspace",
    projectId: "project",
    appVersion: "test",
    backend: {
      async aiAuditAppendBatch(_workspace, _project, events) {
        rows.push(...(events as AiAuditEventInput[]));
        return "{}";
      },
    },
  });
  const sink = {
    begin: vi.fn(real.begin),
    dispatched: vi.fn(real.dispatched),
    complete: vi.fn(real.complete),
    cancel: vi.fn(real.cancel),
    fail: vi.fn(real.fail),
    ambiguous: vi.fn(real.ambiguous),
  };
  const active = new Map<Promise<MainAgentAuditHandle>, MainAgentAuditSink>();
  const release = vi.fn((begin: Promise<MainAgentAuditHandle>) =>
    active.delete(begin),
  );
  const registerExecution = vi.fn(
    (begin: Promise<MainAgentAuditHandle>, owner: MainAgentAuditSink) => {
      active.set(begin, owner);
      return () => release(begin);
    },
  );
  const stop = new AbortController();
  const force = new AbortController();
  const execute = vi.fn<MastraAgentToolBinding["execute"]>().mockResolvedValue({
    text: "result",
    summary: "found",
    tokensUsed: 1,
  });
  const toolDefinitions = definitions();
  const bindings = toolDefinitions.map(({ name, description }) => ({
    name,
    description,
    readOnly: true,
    execute,
  }));
  const send = vi.fn<AgentSend>().mockResolvedValue(response());
  const options = {
    route,
    runtime,
    countTokens: (text: string) => text.length,
    tokenBudget: 4000,
    maxToolCalls: 6,
    inputWindowTokens: 1_000_000,
    toolDefinitions,
    bindings,
    send,
    sink,
    instructions: "read only",
    limitMessage: "summarize",
    researchInstruction: "task",
    parentExecutionId: "parent",
    callBox: { value: 0 },
    userStop: stop.signal,
    signal: force.signal,
    isTurnStopped: () => stop.signal.aborted || force.signal.aborted,
    abortInFlight: vi.fn(async (_executionId: string) => {}),
    registerExecution,
    assertSendAllowed: vi.fn<AgentSendGuard>(),
    onProgress: vi.fn(),
  };
  const run = (
    overrides: Partial<Parameters<typeof runResearchSubagent>[0]> = {},
  ) => runResearchSubagent({ ...options, ...overrides });
  const terminals = () =>
    rows.filter((row) =>
      /^execution\.(succeeded|cancelled|failed)$/.test(row.eventType),
    );
  const terminalCalls = () =>
    [sink.complete, sink.fail, sink.cancel, sink.ambiguous].reduce(
      (sum, fn) => sum + fn.mock.calls.length,
      0,
    );
  return {
    ...options,
    real,
    rows,
    run,
    execute,
    active,
    release,
    stop,
    force,
    terminals,
    terminalCalls,
  };
}

it("読みの名表から質問と調べ役を除いた集合だけを使う", () => {
  const manifest: { tools: { name: string; capability: string }[] } =
    JSON.parse(
      readFileSync(
        new URL("../../../agent-tool-manifest.json", import.meta.url),
        "utf8",
      ),
    );
  const reads = manifest.tools
    .filter((tool) => tool.capability === "read")
    .map((tool) => tool.name);
  expect(reads).toHaveLength(26);
  expect(RESEARCH_SUBAGENT_TOOL_NAMES).toHaveLength(24);
  expect(RESEARCH_SUBAGENT_TOOL_NAMES).toEqual(expectedNames);
  expect(new Set(RESEARCH_SUBAGENT_TOOL_NAMES)).toEqual(
    new Set(
      reads.filter((name) => name !== "run_research" && name !== "ask_user"),
    ),
  );
});

it("実 Agent の登録・送信・監査を読みの 24 件の共有定義に絞る", async () => {
  const create = vi.spyOn(adapter, "createMastraAgentTools");
  const model = vi.spyOn(
    await import("./agentLanguageModel.js"),
    "createAgentLanguageModel",
  );
  const f = fixture();
  const turn = vi.spyOn(runtime, "runTurn");
  const result = await f.run({ tokenBudget: 6000, maxToolCalls: 10 });
  expect(result.status).toBe("completed");
  expect(turn.mock.calls[0][0]).toMatchObject({
    tokenBudget: 3000,
    maxToolCalls: 5,
    maxUserQuestions: 8,
  });
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0].names).toEqual(expectedNames);
  expect(Object.keys(create.mock.results[0].value)).toEqual(expectedNames);
  expect(model.mock.calls[0][0].originalTools).toEqual(definitions());
  const sent = f.send.mock.calls[0][0];
  expect(sent.tools).toEqual(definitions());
  expect(f.sink.begin.mock.calls[0][0].tools).toEqual(definitions());
  expect(JSON.stringify(sent)).not.toContain("Tool unavailable this turn.");
  expect(sent).toMatchObject({
    messages: [
      { role: "system", content: "read only" },
      { role: "user", content: "task" },
    ],
    systemCacheSegments: null,
    systemVolatileTail: null,
    webSearch: null,
  });
  expect(sent).not.toHaveProperty("chatMessageId");
});

it("親の操作と直前の実行を監査と送信の両方でたどれる", async () => {
  const f = fixture();
  f.send.mockResolvedValueOnce(response("draft", "get_app_help"));
  const result = await f.run();
  const ids = f.send.mock.calls.map(([args]) => args.auditContext.executionId);
  expect(new Set(ids).size).toBe(2);
  expect(result.executionIds).toEqual(ids);
  for (const [index, [args]] of f.send.mock.calls.entries()) {
    const context = {
      pathId,
      operationId: "operation",
      parentExecutionId: index ? ids[0] : "parent",
    };
    expect(args.auditContext).toMatchObject(context);
    const rows = f.rows.filter((row) => row.executionId === ids[index]);
    expect(rows.map((row) => row.eventType)).toEqual([
      "execution.started",
      "request.prepared",
      "request.dispatched",
      "response.completed",
      "execution.succeeded",
    ]);
    for (const row of rows) expect(row).toMatchObject(context);
    expect(rows[2].payload.command).toBe("send_agent_message");
  }
  expect(f.active.size).toBe(0);
  expect(f.release).toHaveBeenCalledTimes(2);
});

it("最後の文だけを返し、使用量と道具の直前の進捗を数える", async () => {
  const f = fixture();
  f.send.mockResolvedValueOnce(
    response("draft", "get_ui_state", "search_events"),
  );
  const result = await f.run({ countTokens: () => 1 });
  expect(result).toMatchObject({
    status: "completed",
    findings: "done",
    toolCalls: 2,
    summary: "Research sub-agent completed (2 read calls)",
    usage: {
      totalTokens: 2,
      tokensIn: 20,
      tokensOut: 4,
      cost: 1,
      cacheReadTokens: 6,
      cacheWriteTokens: 8,
      requestCount: 2,
      normalizedActualInputTokens: 34,
    },
  });
  expect(result.usage.estimatedInputTokens).toBeGreaterThan(0);
  expect(result.usage.deltaInputTokens).toBe(
    34 - result.usage.estimatedInputTokens,
  );
  expect(f.onProgress.mock.calls.map(([event]) => event)).toEqual([
    { phase: "started", totalCalls: 0, maxCalls: 3 },
    { phase: "tool", totalCalls: 1, maxCalls: 3, toolName: "get_ui_state" },
    { phase: "tool", totalCalls: 2, maxCalls: 3, toolName: "search_events" },
    { phase: "finished", totalCalls: 2, maxCalls: 3 },
  ]);
  expect(f.onProgress.mock.invocationCallOrder[1]).toBeLessThan(
    f.execute.mock.invocationCallOrder[0],
  );
  expect(f.onProgress.mock.invocationCallOrder[2]).toBeLessThan(
    f.execute.mock.invocationCallOrder[1],
  );
});

it("親が native を明示した経路で調べ役も送信と使用量の計算をする", async () => {
  const f = fixture();
  const result = await f.run({
    route: { ...route, provider: "ollama", resolvedToolProtocol: "native" },
  });
  expect(result).toMatchObject({
    status: "completed",
    usage: { requestCount: 1, normalizedActualInputTokens: 10 },
  });
  expect(f.send.mock.calls[0]![0]).toMatchObject({
    provider: "ollama",
    resolvedToolProtocol: "native",
  });
});

it("親ではなく調べ役の予算で道具の結果を切る", async () => {
  const f = fixture();
  f.execute.mockResolvedValue({
    text: "a".repeat(800),
    tokensUsed: 800,
    summary: "found",
  });
  f.send
    .mockResolvedValueOnce(response("", "search_events"))
    .mockResolvedValueOnce(response(" "));
  const cut = `${"a".repeat(500)}...[truncated: 元 800 tokens]`;
  expect(await f.run()).toMatchObject({
    status: "completed",
    findings: "(no findings)",
    usage: { totalTokens: cut.length },
  });
  expect(f.send.mock.calls[1][0].messages.at(-1)?.content).toBe(cut);
});

it("窓を超える時は道具を外し、それでも超える時は結果を短くしてまとめさせる", async () => {
  const text = "a".repeat(400);
  const run = async (inputWindowTokens = 1_000_000) => {
    const f = fixture();
    f.execute.mockResolvedValue({ text, tokensUsed: 1, summary: "found" });
    f.send
      .mockResolvedValueOnce(response("", "search_events"))
      .mockResolvedValue(response("まとめ"));
    const countTokens = vi.fn((value: string) => value.length);
    const result = await f.run({ inputWindowTokens, countTokens });
    const counts = countTokens.mock.calls.filter(
      ([value]) => value === f.instructions,
    ).length;
    return { f, result, counts, estimated: result.usage.estimatedInputTokens! };
  };
  const first = fixture();
  const firstSend = (await first.run()).usage.estimatedInputTokens!;
  const whole = await run();
  const needed = whole.estimated - firstSend;
  const sentTools = JSON.stringify(whole.f.send.mock.calls[1]![0].tools).length;

  const fits = await run(needed);
  expect(fits.f.send.mock.calls[1]![0].messages).toEqual(
    whole.f.send.mock.calls[1]![0].messages,
  );
  expect(fits.f.send.mock.calls[1]![0].tools).not.toEqual([]);

  const closed = await run(needed - 1);
  const last = closed.f.send.mock.calls[1]![0];
  expect(last.tools).toEqual([]);
  expect(last.messages.at(-2)?.content).toBe(text);
  expect(last.messages.at(-1)).toMatchObject({
    role: "user",
    content: "summarize",
  });
  expect(closed.result).toMatchObject({ status: "completed", toolCalls: 1 });

  const window = needed - sentTools - 100;
  const cut = await run(window);
  const shortened = cut.f.send.mock.calls[1]![0].messages.at(-2)!.content;
  expect(shortened).toMatch(/^a+\.\.\.\[truncated: /);
  expect(shortened.length).toBeLessThan(text.length);
  expect(cut.estimated - firstSend).toBeLessThanOrEqual(window);
  // 数え直しでも、変わらない指示は 1 回の送信につき 1 回だけ数える。
  expect(whole.counts).toBe(2);
  expect(cut.counts).toBe(2);
  expect(cut.result).toMatchObject({ status: "completed", toolCalls: 1 });
});

it("宣言外の登録済み道具は実行せず、次の送信に断りを載せる", async () => {
  const f = fixture();
  const name = "apply_layout_preset";
  const execute = vi
    .fn<MastraAgentToolBinding["execute"]>()
    .mockResolvedValue({ text: "test", summary: "test", tokensUsed: 1 });
  const extra = createMastraUiToolDefinitions().find(
    (tool) => tool.name === name,
  )!;
  const onToolStart = vi.fn();
  f.send.mockResolvedValueOnce(response("", name));
  // 試験だけで登録範囲を広げ、loop が渡した宣言判定はそのまま使う。
  const result = await f.run({
    runtime: {
      runTurn: (input) =>
        runtime.runTurn({
          ...input,
          toolNames: [...input.toolNames!, name],
          toolDefinitions: [...input.toolDefinitions!, extra],
          bindings: [
            ...input.bindings!,
            { name, description: extra.description, readOnly: true, execute },
          ],
          prepareSend: (request, context) =>
            input.prepareSend!({ ...request, tools: definitions() }, context),
          onToolStart: (event) => {
            onToolStart(event);
            input.onToolStart!(event);
          },
        }),
    },
  });
  expect(f.send.mock.calls[0][0].tools).toEqual(definitions());
  expect(execute).not.toHaveBeenCalled();
  expect(onToolStart).toHaveBeenCalledTimes(1);
  expect(f.send.mock.calls[1][0].messages.at(-1)).toMatchObject({
    role: "tool_result",
    isError: true,
    content: `Error: Tool not available this turn: ${name}`,
  });
  expect(result.status).toBe("completed");
});

it("引数を読めない呼び出しの道具は実行せず、断りを載せて続ける", async () => {
  const f = fixture();
  const unreadable = response("", "get_scene", "get_scene");
  Object.assign(unreadable.blocks[0]!, { inputUnreadable: true });
  f.send.mockResolvedValueOnce(unreadable);

  const result = await f.run();

  expect(f.execute).toHaveBeenCalledTimes(1);
  expect(
    f.send.mock.calls[1]![0].messages.filter(
      ({ role }) => role === "tool_result",
    ),
  ).toMatchObject([{ isError: true }, { isError: false }]);
  expect(result).toMatchObject({ status: "completed", findings: "done" });
});

it("途中で切れた応答の道具は実行せず、届いた文を返す", async () => {
  const f = fixture();
  f.send.mockResolvedValueOnce({
    ...response("途中までの文", "get_scene"),
    stopReason: "length",
  });

  const result = await f.run();

  expect(f.execute).not.toHaveBeenCalled();
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({
    status: "completed",
    findings: "途中までの文",
  });
});

it("外部検索の指定は監査も送信も始めずに断る", async () => {
  const f = fixture();
  await expect(
    f.run({ route: { ...route, webSearch: { enabled: false } } }),
  ).rejects.toThrow(/webSearch/);
  expect(f.sink.begin).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

it("次の送信の許可が下りなければ監査と使用量は初回分だけ", async () => {
  const f = fixture();
  f.send.mockResolvedValueOnce(response("draft", "get_scene"));
  f.assertSendAllowed.mockImplementation(({ sendIndex }) => {
    if (sendIndex === 1) throw new Error("denied");
  });
  expect(await f.run()).toMatchObject({
    status: "failed",
    error: "denied",
    usage: { requestCount: 1 },
  });
  expect(f.assertSendAllowed.mock.calls.map(([ctx]) => ctx.sendIndex)).toEqual([
    0, 1,
  ]);
  expect(f.sink.begin).toHaveBeenCalledTimes(1);
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.onProgress.mock.calls.map(([event]) => event.phase)).toEqual([
    "started",
    "tool",
    "finished",
  ]);
});

it("監査の開始が失敗しても登録を解除する", async () => {
  const f = fixture();
  f.sink.begin.mockRejectedValueOnce(new Error("begin failed"));
  expect((await f.run()).status).toBe("failed");
  expect(f.registerExecution).toHaveBeenCalledTimes(1);
  expect(f.release).toHaveBeenCalledTimes(1);
  expect(f.active.size).toBe(0);
  expect(f.send).not.toHaveBeenCalled();
});

describe("停止と強制中断", () => {
  it("既に停止している時は許可の確認も送信もしない", async () => {
    const f = fixture();
    f.stop.abort();
    expect((await f.run()).status).toBe("stopped");
    expect(f.assertSendAllowed).not.toHaveBeenCalled();
    expect(f.sink.begin).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each(["stop", "force"])(
    "道具の実行中に止まれば次の道具も送信も始めない: %s",
    async (mode) => {
      const f = fixture();
      const entered = gate(),
        resume = gate();
      f.send.mockResolvedValueOnce(
        response("draft", "get_scene", "get_app_help"),
      );
      f.execute.mockImplementationOnce(async () => {
        entered.open();
        await resume.wait;
        return { text: "late", tokensUsed: 9, summary: "late" };
      });
      const pending = f.run();
      await entered.wait;
      (mode === "stop" ? f.stop : f.force).abort();
      resume.open();
      expect(await pending).toMatchObject({
        status: "stopped",
        toolCalls: 1,
        usage: { totalTokens: 0, requestCount: 1 },
      });
      expect(f.execute).toHaveBeenCalledTimes(1);
      expect(f.abortInFlight).not.toHaveBeenCalled();
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.terminalCalls()).toBe(1);
    },
  );

  it("送信の検査中に停止したら監査の行を作らない", async () => {
    const f = fixture();
    f.assertSendAllowed.mockImplementation(() => f.stop.abort());
    expect(await f.run()).toMatchObject({
      status: "stopped",
      toolCalls: 0,
      executionIds: [],
    });
    expect(f.sink.begin).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.rows).toEqual([]);
    expect(f.onProgress.mock.calls.map(([event]) => event.phase)).toEqual([
      "started",
      "finished",
    ]);
  });

  it.each(["begin", "dispatched"] as const)(
    "%s の解決直後の停止は取消しだけを書く",
    async (point) => {
      const f = fixture();
      const runTurn = (input: MastraAgentTurnInput) =>
        runtime.runTurn({
          ...input,
          audit: {
            ...input.audit,
            async begin(request) {
              const handle = await input.audit.begin(request);
              if (point === "begin") f.stop.abort();
              return handle;
            },
            async dispatched(handle) {
              await input.audit.dispatched(handle);
              if (point === "dispatched") f.stop.abort();
            },
          },
        });
      expect((await f.run({ runtime: { runTurn } })).status).toBe("stopped");
      expect(f.sink.dispatched).toHaveBeenCalledTimes(
        point === "begin" ? 0 : 1,
      );
      expect(f.send).not.toHaveBeenCalled();
      expect(f.abortInFlight).not.toHaveBeenCalled();
      expect(f.terminalCalls()).toBe(1);
      expect(f.sink.cancel).toHaveBeenCalledWith(expect.anything(), {
        reason: "stopped",
      });
      expect(f.terminals().map((event) => event.eventType)).toEqual([
        "execution.cancelled",
      ]);
      expect(f.release).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["stop", "force", "both"])(
    "監査の開始待ちでも実行の登録を先に済ませる: %s",
    async (mode) => {
      const f = fixture();
      const entered = gate(),
        resume = gate();
      f.sink.begin.mockImplementationOnce(async (...args) => {
        entered.open();
        await resume.wait;
        return f.real.begin(...args);
      });
      const pending = f.run();
      await entered.wait;
      const begin = f.sink.begin.mock.results[0].value;
      expect(f.active.get(begin)).toBe(f.sink);
      if (mode !== "force") f.stop.abort();
      if (mode !== "stop") f.force.abort();
      resume.open();
      expect((await pending).status).toBe("stopped");
      expect(f.send).not.toHaveBeenCalled();
      expect(f.sink.dispatched).not.toHaveBeenCalled();
      if (mode === "stop") {
        expect(f.terminalCalls()).toBe(1);
        expect(f.sink.cancel).toHaveBeenCalledWith(expect.anything(), {
          reason: "stopped",
        });
        expect(f.active.size).toBe(0);
      } else {
        expect(f.terminalCalls()).toBe(0);
        expect(f.active.get(begin)).toBe(f.sink);
        expect(f.release).not.toHaveBeenCalled();
      }
    },
  );

  it("取消しの記録が失敗した時は監査の fail で一度だけ閉じる", async () => {
    const f = fixture();
    f.sink.dispatched.mockImplementationOnce(async (handle) => {
      await f.real.dispatched(handle);
      f.stop.abort();
    });
    const error = new Error("cancel failed");
    f.sink.cancel.mockRejectedValueOnce(error);
    expect((await f.run()).status).toBe("stopped");
    expect(f.send).not.toHaveBeenCalled();
    expect(f.sink.fail).toHaveBeenCalledWith(expect.anything(), error);
    expect(f.terminals().map((row) => row.eventType)).toEqual([
      "execution.failed",
    ]);
    expect(f.release).toHaveBeenCalledTimes(1);
  });

  it("完了の記録が失敗した実行は親の登録表に残す", async () => {
    const f = fixture();
    f.sink.complete.mockRejectedValueOnce(new Error("complete failed"));
    expect(await f.run()).toMatchObject({
      status: "failed",
      usage: { requestCount: 1 },
    });
    expect(f.release).not.toHaveBeenCalled();
    expect(f.active.size).toBe(1);
    expect(f.terminals()).toEqual([]);
    for (const [begin, sink] of f.active) {
      await sink.ambiguous(await begin, { cause: "unknown" });
    }
    expect(f.terminals().map((row) => row.eventType)).toEqual([
      "execution.failed",
    ]);
  });

  it("送信の印を書いている間の停止では実送信を始めない", async () => {
    const f = fixture();
    f.sink.dispatched.mockImplementationOnce(async (handle) => {
      await f.real.dispatched(handle);
      f.stop.abort();
    });
    expect((await f.run()).status).toBe("stopped");
    expect(f.send).not.toHaveBeenCalled();
    expect(f.terminalCalls()).toBe(1);
    expect(f.sink.cancel).toHaveBeenCalledTimes(1);
  });

  it.each([
    [AI_REQUEST_STOPPED_BY_USER, "execution.cancelled"],
    [
      new AgentModelError(
        "send-failed",
        "wrapped",
        new Error(AI_REQUEST_STOPPED_BY_USER),
      ),
      "execution.cancelled",
    ],
    [new Error("different"), "execution.failed"],
    [[AI_REQUEST_STOPPED_BY_USER], "execution.failed"],
    [` ${AI_REQUEST_STOPPED_BY_USER} `, "execution.failed"],
  ] as const)(
    "送信中の利用者停止は本文の完全一致で終端を選ぶ: %s → %s",
    async (failure, terminal) => {
      const f = fixture();
      const entered = gate(),
        resume = gate();
      f.send.mockImplementationOnce(async () => {
        entered.open();
        await resume.wait;
        throw failure;
      });
      const pending = f.run();
      await entered.wait;
      f.stop.abort();
      expect(f.terminalCalls()).toBe(0);
      resume.open();
      const result = await pending;
      expect(result).toMatchObject({
        status: "stopped",
        usage: { requestCount: 0 },
      });
      expect(result).not.toHaveProperty("findings");
      expect(f.abortInFlight).toHaveBeenCalledTimes(1);
      expect(f.abortInFlight).toHaveBeenCalledWith(
        f.send.mock.calls[0][0].auditContext.executionId,
      );
      expect(f.terminalCalls()).toBe(1);
      expect(f.terminals().map((row) => row.eventType)).toEqual([terminal]);
      if (terminal === "execution.cancelled")
        expect(f.sink.cancel.mock.calls[0][1].reason).toBe("stopped");
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.execute).not.toHaveBeenCalled();
    },
  );

  it("送信を切る口が失敗しても、終わりは書いて警告を一度残す", async () => {
    const f = fixture();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    f.abortInFlight.mockRejectedValueOnce(new Error("abort failed"));
    const entered = gate(),
      resume = gate();
    f.send.mockImplementationOnce(async () => {
      entered.open();
      await resume.wait;
      throw new Error(AI_REQUEST_STOPPED_BY_USER);
    });
    const pending = f.run();
    await entered.wait;
    f.stop.abort();
    resume.open();
    expect(await pending).toMatchObject({ status: "stopped" });
    expect(f.abortInFlight).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(f.terminals().map((row) => row.eventType)).toEqual([
      "execution.cancelled",
    ]);
  });

  it("停止の合図がなければ同じ本文でも失敗として返す", async () => {
    const f = fixture();
    f.send.mockRejectedValueOnce(new Error(AI_REQUEST_STOPPED_BY_USER));
    expect(await f.run()).toMatchObject({
      status: "failed",
      error: AI_REQUEST_STOPPED_BY_USER,
    });
    expect(f.sink.fail).toHaveBeenCalledTimes(1);
    expect(f.terminalCalls()).toBe(1);
  });

  it.each(["before", "after"])(
    "停止と完了が重なっても完了は一度、届いた応答の使用量は一度だけ数える: %s",
    async (point) => {
      const f = fixture();
      const entered = gate(),
        resume = gate();
      const pause = () => {
        entered.open();
        return resume.wait;
      };
      f.send.mockImplementationOnce(async () => {
        if (point === "before") await pause();
        return response("draft", "get_scene");
      });
      f.sink.complete.mockImplementationOnce(async (...args) => {
        if (point === "after") await pause();
        return f.real.complete(...args);
      });
      const pending = f.run();
      await entered.wait;
      f.stop.abort();
      resume.open();
      const result = await pending;
      expect(result.status).toBe("stopped");
      expect(result).not.toHaveProperty("findings");
      // 停止の後に届いた応答も、子の合計に一度だけ入る（親の回と同じ数え方）。
      expect(result.usage).toMatchObject({
        tokensIn: 10,
        tokensOut: 2,
        cacheReadTokens: 3,
        cacheWriteTokens: 4,
        cost: 0.5,
        requestCount: 1,
      });
      expect(f.sink.complete).toHaveBeenCalledTimes(1);
      expect(f.abortInFlight).toHaveBeenCalledTimes(point === "before" ? 1 : 0);
      expect(f.terminalCalls()).toBe(1);
      expect(f.terminals().map((row) => row.eventType)).toEqual([
        "execution.succeeded",
      ]);
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.release).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["complete", "fail"])(
    "強制後の %s は監査に渡さず登録を保持する",
    async (outcome) => {
      const f = fixture();
      const entered = gate(),
        resume = gate(),
        settled = gate();
      f.send.mockImplementationOnce(async () => {
        entered.open();
        await resume.wait;
        if (outcome === "fail") throw new Error("failed");
        return response("draft", "get_scene");
      });
      const runTurn = (input: MastraAgentTurnInput) =>
        runtime.runTurn({
          ...input,
          audit: {
            ...input.audit,
            complete: (...args) =>
              input.audit.complete(...args).finally(settled.open),
            fail: (...args) => input.audit.fail(...args).finally(settled.open),
          },
        });
      const pending = f.run({ runtime: { runTurn } });
      await entered.wait;
      f.force.abort();
      expect(f.send.mock.calls[0][1].signal?.aborted).toBe(true);
      resume.open();
      await settled.wait;
      const result = await pending;
      expect(result.status).toBe("stopped");
      // 届いた応答は強制の後でも数え、送信の失敗は数えない。
      expect(result.usage).toMatchObject(
        outcome === "complete"
          ? { requestCount: 1, cost: 0.5 }
          : { requestCount: 0 },
      );
      expect(f.terminalCalls()).toBe(0);
      expect(f.active.size).toBe(1);
      expect(f.release).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.send).toHaveBeenCalledTimes(1);
    },
  );
});

it.each(["calls", "tokens"])(
  "上限の文を一度送り、その応答の道具は使わない: %s",
  async (limit) => {
    const f = fixture();
    const names =
      limit === "calls"
        ? ["get_scene", "get_ui_state", "search_events"]
        : ["get_scene"];
    if (limit === "tokens")
      f.execute.mockResolvedValueOnce({
        text: "ok",
        summary: "found",
        tokensUsed: 2000,
      });
    f.send
      .mockResolvedValueOnce(response("draft", ...names))
      .mockResolvedValueOnce(
        response(limit === "calls" ? "final" : "", "get_app_help"),
      );
    const result = await f.run();
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.send.mock.calls[0][0].tools).toEqual(definitions());
    const last = f.send.mock.calls[1][0];
    expect(last.tools).toEqual([]);
    expect(last.messages.at(-1)).toEqual({
      role: "user",
      content: "summarize",
    });
    expect(last.messages.filter((m) => m.content === "summarize")).toHaveLength(
      1,
    );
    expect(f.execute).toHaveBeenCalledTimes(names.length);
    expect(result).toMatchObject({
      status: "completed",
      toolCalls: names.length,
      findings: limit === "calls" ? "final" : "(no findings)",
    });
  },
);

it("4 回目は走り、次は回数を増やさずに断る", async () => {
  const f = fixture();
  f.callBox.value = 3;
  expect((await f.run()).status).toBe("completed");
  expect(f.callBox.value).toBe(4);
  await expect(f.run()).rejects.toThrow(AgentToolGuidanceError);
  expect(f.callBox.value).toBe(4);
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.sink.begin).toHaveBeenCalledTimes(1);
});

// 調べ役の結果を親へ返す adapter を単独で確かめる。
async function parentTurn(
  execute: MastraAgentToolBinding["execute"],
  realAdapter = false,
) {
  const { Agent, createTool, jsonSchema } = await loadMastraForTest();
  const definition = {
    name: "run_research",
    description: "research",
    inputSchema: { type: "object" as const, properties: {}, required: [] },
  };
  const sends: AgentWireArgs[] = [];
  const indices: number[] = [];
  const { model } = createAgentLanguageModel({
    originalTools: [definition],
    audit: createRecordingAudit({
      pathId: "chat_agent_main",
      projectId: "project",
      operationId: "operation",
      expectedWorkspacePath: "/workspace",
      parentExecutionId: null,
    }),
    prepareSend(request, context) {
      indices.push(context.sendIndex);
      return request;
    },
    async send(args) {
      sends.push(args);
      return sends.length === 1 ? response("", definition.name) : response();
    },
  });
  const agent = new Agent({
    id: "parent",
    name: "parent",
    instructions: "parent system",
    model,
    ...AGENT_NO_RETRY_CONFIG,
    tools: realAdapter
      ? adapter.createMastraAgentTools({
          names: [definition.name],
          bindings: [{ ...definition, readOnly: true, execute }],
          countTokens: (text) => text.length,
          tokenBudget: 4000,
          signal: new AbortController().signal,
        })
      : {
          run_research: createTool({
            id: definition.name,
            description: definition.description,
            inputSchema: jsonSchema<Record<string, never>>(
              definition.inputSchema,
            ),
            async execute(args) {
              return (
                await execute(args, {
                  toolCallId: "tool-0",
                  signal: new AbortController().signal,
                })
              ).text;
            },
          }),
        },
  });
  await agent.generate([{ role: "user", content: "parent user" }], {
    ...AGENT_CALL_OPTIONS,
    maxSteps: 2,
    providerOptions: grimodexProviderOptions({
      route,
      systemCacheSegments: ["parent cache"],
      systemVolatileTail: "parent tail",
    }),
  });
  expect(sends).toHaveLength(2);
  expect(indices).toEqual([0, 1]);
  return {
    tools: sends[1].tools,
    messages: sends[1].messages,
    sendIndex: indices[1],
  };
}

it("回数の上限の案内を読み取り adapter がそのまま親へ渡す", async () => {
  const f = fixture();
  f.callBox.value = 4;
  await expect(f.run()).rejects.toThrow(guidance);
  const parent = await parentTurn(async () => {
    await f.run();
    throw new Error("unexpected success");
  }, true);
  expect(parent.messages.at(-1)).toMatchObject({
    role: "tool_result",
    isError: true,
    content: `Error: ${guidance}`,
  });
  expect(f.send).not.toHaveBeenCalled();
  expect(f.sink.begin).not.toHaveBeenCalled();
  expect(f.onProgress).not.toHaveBeenCalled();
  expect(f.callBox.value).toBe(4);
});

it("入れ子の実行でも親の次の道具・会話・送信番号は固定結果の時と同じ", async () => {
  const f = fixture();
  f.send.mockResolvedValueOnce(response("draft", "get_scene"));
  const reply = (findings: string) => ({
    text: findings,
    summary: "ok",
    tokensUsed: 1,
  });
  const fixed = await parentTurn(async () => reply("done"));
  const nested = await parentTurn(async () => {
    const result = await f.run();
    if (result.status !== "completed") throw new Error(result.status);
    return reply(result.findings);
  });
  expect(f.assertSendAllowed.mock.calls.map(([ctx]) => ctx.sendIndex)).toEqual([
    0, 1,
  ]);
  expect(f.send.mock.calls[0][0]).toMatchObject({
    messages: [
      { role: "system", content: "read only" },
      { role: "user", content: "task" },
    ],
    systemCacheSegments: null,
    systemVolatileTail: null,
  });
  expect(nested).toEqual(fixed);
});
