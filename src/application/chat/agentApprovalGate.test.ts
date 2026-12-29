import { AGENT_APPROVAL_PROTECTED_TOOL_NAMES } from "@/../electron/shared/agentApprovalChannel";
import {
  runAgentLoop,
  type AgentLoopOptions,
} from "@/features/chat/agent/agentLoop";
import { PROTECTED_TOOLS } from "@/features/chat/agent/toolWriteAuthorization";
import type {
  AgentApprovalBeginResult,
  AgentApprovalChangedEvent,
  AgentApprovalGetResult,
} from "@/../electron/shared/agentApprovalWire";
import i18next from "@/lib/i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runApprovalGate, type ApprovalGateDeps } from "./agentApprovalGate";
import {
  clearPendingAgentApproval,
  getPendingAgentApproval,
  setPendingAgentApproval,
} from "./agentApprovalRegistry";

vi.mock("@/features/chat/contextBuilder", () => ({
  ensureTokenizer: async () => {},
  countTokens: (text: string) => text.length,
}));

const conversationId = "conversation";
const projectId = "project";
const interactionId = "private-interaction";
const executionId = "execution";
const toolCallId = "tool-call";
const name = "create_event";
const entry = { conversationId, projectId, interactionId };
const awaiting = {
  kind: "awaiting",
  interactionId,
  executionId,
  toolCallId,
  chatMessageId: "assistant-message",
  expiresAt: "2026-12-06T00:30:00Z",
  card: {
    layout: "fields",
    toolName: name,
    target: null,
    fields: [
      {
        field: "title",
        before: null,
        after: { kind: "text", text: "カードの本文" },
      },
    ],
  },
} as const satisfies AgentApprovalGetResult;
const approved = {
  kind: "approved",
  interactionId,
  grant: {
    capability: "capability",
    executionId: "grant-execution",
    chatMessageId: "grant-assistant-message",
    mainOwnedProvenanceId: "provenance",
  },
} as const satisfies AgentApprovalBeginResult;
const unavailable = { kind: "unavailable" } as const;
const closed = { kind: "closed", state: "rejected", interactionId } as const;
const notExecuted =
  "この書き換えは実行していません。必要なら、もう一度提案してください。";
const rejectedByAuthor = "作者が拒否したため、この書き換えは実行していません。";
const notChecked = "承認を確かめられなかったため実行していません";
const notOpened = "承認を開けなかったため実行していません";
const tooLarge = "変更の内容が大きすぎて表示できないため、実行していません。";

function toolResult(summary: string, error = summary) {
  return {
    kind: "result",
    result: { name, toolCallId, content: null, tokensUsed: 0, summary, error },
  };
}

const aborted = toolResult("", "approval aborted");

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function setupGate() {
  const controller = new AbortController();
  const decision = deferred<AgentApprovalBeginResult>();
  let onChanged: ((event: AgentApprovalChangedEvent) => void) | undefined;
  const unsubscribe = vi.fn(() => {
    onChanged = undefined;
  });
  const deps = {
    begin: vi.fn<ApprovalGateDeps["begin"]>(() => decision.promise),
    get: vi.fn<ApprovalGateDeps["get"]>().mockResolvedValue(unavailable),
    onChanged: vi.fn<ApprovalGateDeps["onChanged"]>((handler) => {
      onChanged = handler;
      return unsubscribe;
    }),
  };
  const turn = {
    projectId,
    getConversationId: vi.fn<() => string | null>(() => conversationId),
    getExecutionId: vi.fn<() => string | null>(() => executionId),
    getSignal: () => controller.signal,
    abortTurn: vi.fn(() => controller.abort()),
    assertTurnAuthority: vi.fn(),
  };
  return {
    controller,
    decision,
    deps,
    turn,
    unsubscribe,
    start: (toolName = name as string) =>
      runApprovalGate({ name: toolName, toolCallId, turn }, deps),
    emitChanged: (event = { projectId, interactionId }) => onChanged?.(event),
  };
}

describe("書き換えの承認関門", () => {
  beforeEach(async () => {
    await i18next.changeLanguage("ja");
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    clearPendingAgentApproval(conversationId, interactionId);
  });

  it("差し込みの前段の判定（PROTECTED_TOOLS）と承認の対象の14本が一致している", () => {
    // 前段は manifest の mutate／destructive、関門は main と共有する14本を見る。
    // どちらかだけが増えると、承認なしで断る道具や、関門に入らない道具が出る。
    expect([...PROTECTED_TOOLS.keys()].sort()).toEqual(
      [...AGENT_APPROVAL_PROTECTED_TOOL_NAMES].sort(),
    );
  });

  it("対象の14本に入らない道具はそのまま通す", async () => {
    const { start, deps } = setupGate();
    await expect(start("propose_scene_body")).resolves.toEqual({
      kind: "pass",
    });
    expect(deps.begin).not.toHaveBeenCalled();
    expect(deps.onChanged).not.toHaveBeenCalled();
  });

  it.each([
    ["応答IDがない", "getExecutionId", null],
    ["応答IDが空", "getExecutionId", ""],
    ["会話IDがない", "getConversationId", null],
    ["会話IDが空", "getConversationId", ""],
  ] as const)(
    "%s場合は承認を始めず再提案を求める",
    async (_, getter, value) => {
      const { start, turn, deps } = setupGate();
      turn[getter].mockReturnValue(value);
      await expect(start()).resolves.toEqual(toolResult(notExecuted));
      expect(deps.begin).not.toHaveBeenCalled();
    },
  );

  it("開始前に中断済みなら承認を始めない", async () => {
    const { start, controller, deps } = setupGate();
    controller.abort();
    await expect(start()).resolves.toEqual(aborted);
    expect(deps.begin).not.toHaveBeenCalled();
    expect(deps.onChanged).not.toHaveBeenCalled();
  });

  it.each([undefined, "expected-entity"])(
    "承認後に回の権限を確かめ、許可を組み立てる（予定ID: %s）",
    async (expectedEntityId) => {
      const { start, decision, deps, turn, controller } = setupGate();
      const result = start();
      const grant = {
        ...approved.grant,
        ...(expectedEntityId === undefined ? {} : { expectedEntityId }),
      };
      expect(deps.begin).toHaveBeenCalledWith(
        { executionId, toolCallId },
        controller.signal,
      );
      expect(turn.assertTurnAuthority).not.toHaveBeenCalled();
      decision.resolve({ ...approved, grant });
      expect(await result).toStrictEqual({
        kind: "granted",
        authorization: { ...grant, toolCallId },
      });
      expect(turn.assertTurnAuthority).toHaveBeenCalledTimes(1);
    },
  );

  it("承認が返っても回が中断済みなら許可を返さない", async () => {
    const { start, decision, controller, turn } = setupGate();
    const result = start();
    controller.abort();
    decision.resolve(approved);
    expect(await result).toEqual(aborted);
    expect(turn.assertTurnAuthority).toHaveBeenCalledTimes(1);
  });

  it("承認後の回の権限確認で出た例外を伝える", async () => {
    const { start, deps, turn } = setupGate();
    const error = new Error("回の権限が無効");
    deps.begin.mockResolvedValue(approved);
    turn.assertTurnAuthority.mockImplementation(() => {
      throw error;
    });
    await expect(start()).rejects.toBe(error);
  });

  it.each([
    ["rejected", rejectedByAuthor],
    ["superseded", notExecuted],
  ] as const)("決着が %s なら実行しない結果を返す", async (kind, text) => {
    const { start, deps, turn } = setupGate();
    deps.begin.mockResolvedValue({ kind });
    await expect(start()).resolves.toEqual(toolResult(text));
    expect(turn.assertTurnAuthority).not.toHaveBeenCalled();
  });

  it.each([
    ["timeout", 1],
    ["aborted", 0],
  ] as const)(
    "決着が %s なら中断を返し、回の停止は %i 回",
    async (kind, calls) => {
      const { start, deps, turn } = setupGate();
      deps.begin.mockResolvedValue({ kind });
      await expect(start()).resolves.toEqual(aborted);
      expect(turn.abortTurn).toHaveBeenCalledTimes(calls);
      if (kind === "timeout") {
        expect(turn.abortTurn).toHaveBeenCalledWith("approval_timeout");
      }
    },
  );

  const locked = "この出来事には、AI からは変えられない項目がある。";
  const noChange = "変更する項目がなかった。";

  it.each([
    ["event_field_locked", locked],
    ["event_no_change", noChange],
    ["too_many_approvals", "承認を求められる数の上限を超えた。"],
  ] as const)("%s の文を道具の記録と AI の両方に渡す", async (reason, text) => {
    const { start, deps } = setupGate();
    deps.begin.mockResolvedValue({ kind: "refused", reason });
    const tool = "update_event";
    const sendToLLM = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValueOnce({
        blocks: [{ type: "tool_use", name: tool, id: toolCallId, input: {} }],
        stopReason: "tool_use",
      })
      .mockResolvedValueOnce({ blocks: [], stopReason: "end_turn" });
    const { toolCallRecords } = await runAgentLoop({
      messages: [],
      tools: [
        {
          name: tool,
          description: tool,
          inputSchema: { type: "object", properties: {}, required: [] },
        },
      ],
      tokenBudget: 10000,
      sendToLLM,
      executeTool: async (name) => {
        const outcome = await start(name);
        if (outcome.kind !== "result") throw new Error(outcome.kind);
        expect(outcome.result.error).toBe(text);
        return outcome.result;
      },
      onProgress: vi.fn(),
      onTextChunk: vi.fn(),
      callLimitMessage: "",
      tokenBudgetMessage: "",
    });
    expect(toolCallRecords[0]?.resultSummary).toBe(text);
    expect(sendToLLM.mock.calls[1]?.[0]).toContainEqual({
      role: "tool_result",
      toolUseId: toolCallId,
      isError: true,
      content: `Error: ${text}`,
    });
  });

  it.each([
    ["event_field_locked", toolResult(locked)],
    ["event_no_change", toolResult(noChange)],
    ["request_too_large", toolResult(tooLarge)],
    ["policy", { kind: "pass" }],
    ["input_unsupported", { kind: "pass" }],
    ["not_protected", toolResult(notOpened)],
    ["duplicate", toolResult(notOpened)],
    ["target_unreadable", toolResult(notOpened)],
    ["target_changed", toolResult(notOpened)],
    ["model_version_mismatch", toolResult(notOpened)],
    ["version_missing", toolResult(notOpened)],
    ["port_failed", toolResult(notOpened)],
    ["unavailable", toolResult(notOpened)],
  ] as const)(
    "開始の拒否理由 %s に対応する結果を返す",
    async (reason, outcome) => {
      const { start, deps } = setupGate();
      deps.begin.mockResolvedValue({ kind: "refused", reason });
      await expect(start()).resolves.toEqual(outcome);
    },
  );

  it("開始の呼び出しが後から失敗したら、確かめられなかったと返す", async () => {
    const { start, deps, unsubscribe } = setupGate();
    deps.begin.mockRejectedValue(new Error("agent approval begin failed"));
    await expect(start()).resolves.toEqual(toolResult(notChecked));
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("開始が同期例外でも文言を返し、購読とタイマーを残さない", async () => {
    const { start, deps, unsubscribe } = setupGate();
    deps.begin.mockImplementation(() => {
      throw new Error(interactionId);
    });
    await expect(start()).resolves.toEqual(toolResult(notChecked));
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(getPendingAgentApproval(conversationId)).toBeUndefined();
  });

  it("開始より先に購読し、通知から一致する待ちだけをメモリに登録する", async () => {
    const { start, deps, decision, emitChanged, unsubscribe } = setupGate();
    deps.get.mockResolvedValue(awaiting);
    const result = start();
    expect(deps.onChanged).toHaveBeenCalledBefore(deps.begin);
    emitChanged({ projectId: "other-project", interactionId });
    expect(deps.get).not.toHaveBeenCalled();
    emitChanged();
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.get).toHaveBeenCalledExactlyOnceWith({
      projectId,
      interactionId,
    });
    expect(getPendingAgentApproval(conversationId)).toStrictEqual(entry);
    expect(vi.getTimerCount()).toBe(0);
    decision.resolve({ kind: "rejected" });
    await result;
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(getPendingAgentApproval(conversationId)).toBeUndefined();
  });

  it.each([
    ["道具呼び出しが違う", { ...awaiting, toolCallId: "other-call" }],
    ["応答が違う", { ...awaiting, executionId: "other-execution" }],
    ["閉じている", closed],
    ["取得できない", unavailable],
  ] as const)("通知の確認で%s場合は登録しない", async (_, state) => {
    const { start, deps, decision, emitChanged } = setupGate();
    deps.get.mockResolvedValueOnce(state).mockResolvedValueOnce(awaiting);
    const result = start();
    emitChanged();
    await vi.advanceTimersByTimeAsync(0);
    expect(getPendingAgentApproval(conversationId)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getPendingAgentApproval(conversationId)).toEqual(entry);
    decision.resolve({ kind: "rejected" });
    await result;
  });

  it("通知と引き直しの取得が失敗しても、待ちの確認を続ける", async () => {
    const { start, deps, decision, emitChanged } = setupGate();
    deps.get
      .mockImplementationOnce(() => {
        throw new Error("取得できない");
      })
      .mockRejectedValueOnce(new Error("取得できない"))
      .mockResolvedValueOnce(closed)
      .mockResolvedValueOnce(awaiting);
    const result = start();
    emitChanged();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(getPendingAgentApproval(conversationId)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(getPendingAgentApproval(conversationId)).toEqual(entry);
    decision.resolve({ kind: "rejected" });
    await result;
  });

  it("通知がなくても1秒後から3秒間隔で引き直し、登録後は止める", async () => {
    const { start, deps, decision } = setupGate();
    deps.get.mockResolvedValueOnce(unavailable).mockResolvedValueOnce(awaiting);
    const result = start();
    await vi.advanceTimersByTimeAsync(999);
    expect(deps.get).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.get).toHaveBeenCalledExactlyOnceWith({
      projectId,
      executionId,
      toolCallId,
    });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(deps.get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.get).toHaveBeenCalledTimes(2);
    expect(getPendingAgentApproval(conversationId)).toEqual(entry);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(deps.get).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    decision.resolve({ kind: "rejected" });
    await result;
  });

  it("引き直しが終わるまで次を重ねず、決着後の応答は捨てる", async () => {
    const { start, deps, decision, unsubscribe } = setupGate();
    const lookup = deferred<AgentApprovalGetResult>();
    deps.get.mockReturnValue(lookup.promise);
    const result = start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(deps.get).toHaveBeenCalledTimes(1);
    decision.resolve({ kind: "rejected" });
    await result;
    lookup.resolve(awaiting);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(deps.get).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(getPendingAgentApproval(conversationId)).toBeUndefined();
  });

  it("登録前に決着したら引き直しのタイマーを止める", async () => {
    const { start, deps, unsubscribe } = setupGate();
    deps.begin.mockResolvedValue({ kind: "rejected" });
    await start();
    expect(vi.getTimerCount()).toBe(0);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(deps.get).not.toHaveBeenCalled();
  });

  it.each(["例外", "中断"] as const)(
    "%sでも購読、タイマー、登録簿を片付ける",
    async (end) => {
      const {
        start,
        deps,
        turn,
        controller,
        decision,
        emitChanged,
        unsubscribe,
      } = setupGate();
      deps.begin.mockImplementation((_, signal) => {
        signal.addEventListener(
          "abort",
          () => decision.resolve({ kind: "aborted" }),
          { once: true },
        );
        return decision.promise;
      });
      deps.get.mockResolvedValue(awaiting);
      const result = start();
      emitChanged();
      await vi.advanceTimersByTimeAsync(0);
      expect(getPendingAgentApproval(conversationId)).toEqual(entry);
      if (end === "中断") controller.abort();
      else decision.reject(new Error(interactionId));
      expect(await result).toEqual(
        end === "中断" ? aborted : toolResult(notChecked),
      );
      expect(turn.abortTurn).not.toHaveBeenCalled();
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(getPendingAgentApproval(conversationId)).toBeUndefined();
    },
  );

  it("片付け時に同じ会話の新しい承認を消さない", async () => {
    const { start, deps, decision, emitChanged } = setupGate();
    deps.get.mockResolvedValue(awaiting);
    const result = start();
    emitChanged();
    await vi.advanceTimersByTimeAsync(0);
    const replacement = { ...entry, interactionId: "new-interaction" };
    setPendingAgentApproval(replacement);
    try {
      decision.resolve({ kind: "rejected" });
      await result;
      expect(getPendingAgentApproval(conversationId)).toEqual(replacement);
    } finally {
      clearPendingAgentApproval(conversationId, replacement.interactionId);
    }
  });

  it("カード本文や承認IDをストレージ、ログ、道具の結果に出さない", async () => {
    const storage = { setItem: vi.fn(), removeItem: vi.fn(), clear: vi.fn() };
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("sessionStorage", storage);
    const logs = (
      ["log", "debug", "info", "warn", "error", "trace"] as const
    ).map((level) => vi.spyOn(console, level));
    const { start, deps, decision, emitChanged } = setupGate();
    deps.get.mockResolvedValue(awaiting);
    const result = start();
    emitChanged();
    await vi.advanceTimersByTimeAsync(0);
    expect(getPendingAgentApproval(conversationId)).toStrictEqual(entry);
    decision.reject(new Error(interactionId));
    expect(JSON.stringify(await result)).not.toContain(interactionId);
    for (const write of [...Object.values(storage), ...logs]) {
      expect(write).not.toHaveBeenCalled();
    }
  });
});
