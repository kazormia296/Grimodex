import i18next from "i18next";
import { afterEach, expect, it, vi } from "vitest";
import { AGENT_TOOL_STOP_CODE } from "@/../electron/shared/agentToolFailure";
import * as audit from "@/features/ai-audit/api";
import {
  runAgentLoop,
  type AgentLoopOptions,
} from "@/features/chat/agent/agentLoop";
import { AGENT_TOOLS } from "@/features/chat/agent/toolDefinitions";
import { sendAgentMessage } from "@/features/chat/chatApi";
import { debugLog } from "@/lib/debugLog";
import * as tauri from "@/lib/tauri";
import {
  alreadyInjectedCodexEntryResult,
  createChatResearchSubagentHandler,
} from "./chatAgentToolHandlers";

const gate = vi.hoisted(() => ({ notify: false }));
vi.mock("./agentRunNotifyAvailability", () => ({
  get AGENT_RUN_NOTIFY_ENABLED() {
    return gate.notify;
  },
}));
const failed =
  "read_failed: The read did not complete. Retry at most once; if it fails again, tell the user.";
afterEach(() => {
  vi.restoreAllMocks();
});

function handler(
  send: typeof sendAgentMessage,
  shouldAbortTurn: () => boolean = () => false,
) {
  return createChatResearchSubagentHandler({
    set: vi.fn(),
    sendAgentMessage: send,
    research: {
      executeReadOnlyTool: vi.fn(),
      sceneOrigin: { activeSceneId: null, effectiveSceneId: null },
    },
    recordAiUsage: vi.fn(),
    assertTurnAuthority: vi.fn(),
    isCurrentTurn: () => true,
    shouldAbortTurn,
    signal: new AbortController().signal,
    getParentAuditExecutionId: () => "parent",
    resolveTransportOverride: () => ({}),
    turnRoute: null,
    turnProjectId: "project",
    operationId: "turn",
    assistantMessageId: "assistant",
    projectLanguage: "ja",
    model: "model",
    provider: "provider",
    usageRoute: null,
    tokenEstimatorFamily: "o200k_base",
    apiVariant: null,
    thinkingParams: {},
    tokenBudget: 8000,
    parentMaxToolCalls: 10,
    systemPrompt: "Research",
    limitMessage: "Summarize",
  });
}

it.each(["送信", "監査保存"])(
  "run_research の%s失敗は親の記録と次の送信を分ける",
  async (source) => {
    const failure = new Error("research failure detail");
    const begin = vi
      .spyOn(audit, "beginAiAuditExecution")
      .mockRejectedValue(failure);
    const log = vi.spyOn(debugLog, "error").mockImplementation(() => {});
    for (const notify of [false, true]) {
      gate.notify = notify;
      const run = handler(
        source === "監査保存"
          ? sendAgentMessage
          : vi.fn().mockRejectedValue(failure),
      );
      const executeTool = vi.fn<AgentLoopOptions["executeTool"]>(
        (name, id, args) => run(name, id, args)!,
      );
      const sendToLLM = vi
        .fn<AgentLoopOptions["sendToLLM"]>()
        .mockResolvedValueOnce({
          blocks: [
            {
              type: "tool_use",
              name: "run_research",
              id: "child",
              input: { task: "調査" },
            },
          ],
          stopReason: "tool_use",
        })
        .mockResolvedValueOnce({ blocks: [], stopReason: "end_turn" });
      const parent = await runAgentLoop({
        messages: [],
        tools: AGENT_TOOLS,
        tokenBudget: 8000,
        sendToLLM,
        executeTool,
        onProgress: vi.fn(),
        onTextChunk: vi.fn(),
        callLimitMessage: "",
        tokenBudgetMessage: "",
      });
      const result = executeTool.mock.settledResults[0]!.value;
      const messages = sendToLLM.mock.calls[1]![0];
      const summary = `Error: ${i18next.t("common.error")}`;
      expect(result).toMatchObject({
        error: failed,
        summary,
        content: null,
        tokensUsed: 0,
      });
      expect(result).not.toHaveProperty("exposure");
      expect(parent.toolCallRecords[0]?.resultSummary).toBe(summary);
      expect(messages).toContainEqual({
        role: "tool_result",
        toolUseId: "child",
        content: `Error: ${failed}`,
        isError: true,
      });
      expect(JSON.stringify([result, messages])).not.toContain(failure.message);
      expect(log.mock.calls.map((call) => call[1])).toEqual([
        "read_failed tool=run_research kind=Error",
      ]);
      log.mockClear();
    }
    expect(begin).toHaveBeenCalledTimes(source === "監査保存" ? 2 : 0);
  },
  30000,
);

/** 送信の途中で停止（または作品の切替え）の合図が立ち、その送信が例外で終わる形。 */
function stoppedDuringSend(error: unknown) {
  let stopped = false;
  const send = vi.fn().mockImplementation(async () => {
    stopped = true;
    throw error;
  });
  return { send, shouldAbortTurn: () => stopped };
}

it.each([
  [
    "AbortError の例外",
    () => Object.assign(new Error("中断"), { name: "AbortError" }),
  ],
  [
    "作品の切替えによる読みの取消し",
    () =>
      new tauri.IpcInvokeError("send_agent_message", {
        code: "IPC_READ_CANCELLED",
        message: "read cancelled",
        retryable: true,
        outcome: "failed",
      }),
  ],
  [
    "権限の変更（停止の code）",
    () => Object.assign(new Error("権限"), { code: AGENT_TOOL_STOP_CODE }),
  ],
])(
  "停止中に%sで止まった run_research は、固定文の返答と記録 0 行になる",
  async (_label, make) => {
    const log = vi.spyOn(debugLog, "error").mockImplementation(() => {});
    const { send, shouldAbortTurn } = stoppedDuringSend(make());
    const result = await handler(send, shouldAbortTurn)(
      "run_research",
      "child",
      { task: "調査" },
    );
    expect(result).toMatchObject({
      error: failed,
      summary: `Error: ${i18next.t("common.error")}`,
      content: null,
      tokensUsed: 0,
    });
    expect(log).not.toHaveBeenCalled();
  },
);

it.each([
  ["TypeError", new TypeError("型")],
  [
    "メッセージに中断の語を含むだけの Error",
    new Error("The operation was aborted"),
  ],
])(
  "停止中でも%sは停止の例外ではないので、記録は 1 行になる",
  async (_label, error) => {
    const log = vi.spyOn(debugLog, "error").mockImplementation(() => {});
    const { send, shouldAbortTurn } = stoppedDuringSend(error);
    const result = await handler(send, shouldAbortTurn)(
      "run_research",
      "child",
      { task: "調査" },
    );
    expect(result).toMatchObject({ error: failed });
    expect(log.mock.calls.map((call) => call[1])).toEqual([
      `read_failed tool=run_research kind=${error instanceof TypeError ? "TypeError" : "Error"}`,
    ]);
  },
);

it("停止の合図が立っていなければ、停止の名前の例外も記録は 1 行になる", async () => {
  const log = vi.spyOn(debugLog, "error").mockImplementation(() => {});
  const send = vi
    .fn()
    .mockRejectedValue(
      Object.assign(new Error("中断"), { name: "AbortError" }),
    );
  const result = await handler(send)("run_research", "child", { task: "調査" });
  expect(result).toMatchObject({ error: failed });
  expect(log.mock.calls.map((call) => call[1])).toEqual([
    "read_failed tool=run_research kind=Error",
  ]);
});

/** 文字列にできない引数。JSON から届く形（toString が関数でない）と、prototype のない循環する値。 */
const unstringableArgs = [
  ["toString が関数でないオブジェクト", () => ({ toString: 1 })],
  [
    "prototype のない循環する値",
    () => {
      const value: Record<string, unknown> = Object.create(null);
      value["self"] = value;
      return value;
    },
  ],
] as const;

it.each(unstringableArgs)(
  "run_research の task が%sでも、固定文の返答で親の turn は続く",
  async (_label, make) => {
    const log = vi.spyOn(debugLog, "error").mockImplementation(() => {});
    const run = handler(vi.fn().mockRejectedValue(new Error("unused")));
    const executeTool = vi.fn<AgentLoopOptions["executeTool"]>(
      (name, id, args) => run(name, id, args)!,
    );
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValueOnce({
        blocks: [
          {
            type: "tool_use",
            name: "run_research",
            id: "child",
            input: { task: make() },
          },
        ],
        stopReason: "tool_use",
      })
      .mockResolvedValueOnce({ blocks: [], stopReason: "end_turn" });
    await runAgentLoop({
      messages: [],
      tools: AGENT_TOOLS,
      tokenBudget: 8000,
      sendToLLM,
      executeTool,
      onProgress: vi.fn(),
      onTextChunk: vi.fn(),
      callLimitMessage: "",
      tokenBudgetMessage: "",
    });
    expect(sendToLLM.mock.calls[1]![0]).toContainEqual({
      role: "tool_result",
      toolUseId: "child",
      content: `Error: ${failed}`,
      isError: true,
    });
    expect(log.mock.calls.map((call) => call[1])).toEqual([
      "read_failed tool=run_research kind=TypeError",
    ]);
  },
);

it("get_codex_entry の id が文字列にできない時は、注入済みの判定を null で返して道具の本体へ回す", () => {
  expect(
    alreadyInjectedCodexEntryResult(
      "get_codex_entry",
      "c",
      { id: { toString: 1 } },
      new Set(["x"]),
    ),
  ).toBeNull();
});

// 記録モジュールの差し替えは、この試験で最後に行う（後ろの試験へ残さない）。
it("run_research の記録モジュールを読めなくても固定の返答になる", async ({
  onTestFinished,
}) => {
  onTestFinished(() => {
    vi.resetModules();
  });
  const load = vi.fn(() => {
    throw new Error("load failed");
  });
  vi.doMock("@/features/chat/agent/agentToolFailureLog", load);
  const log = vi.spyOn(debugLog, "error");
  for (const notify of [false, true]) {
    gate.notify = notify;
    const result = await handler(
      vi.fn().mockRejectedValue(new Error("send failed")),
    )("run_research", "child", { task: "調査" });
    expect(result).toMatchObject({
      error: failed,
      summary: `Error: ${i18next.t("common.error")}`,
    });
    expect(result).not.toHaveProperty("exposure");
  }
  expect(load).toHaveBeenCalled();
  expect(log).not.toHaveBeenCalled();
});
