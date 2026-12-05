import { describe, expect, it, vi } from "vitest";

import {
  runAgentLoop as mockRunAgentLoop,
  type AgentLoopOptions,
  type AgentLoopResult,
} from "./agentLoop";
import { runAgentLoop } from "./runAgentLoopLazy";

vi.mock("./agentLoop", () => ({ runAgentLoop: vi.fn() }));

const options: AgentLoopOptions = {
  messages: [],
  tools: [],
  tokenBudget: 100,
  sendToLLM: vi.fn(),
  executeTool: vi.fn(),
  onProgress: vi.fn(),
  onTextChunk: vi.fn(),
  callLimitMessage: "呼び出し上限",
  tokenBudgetMessage: "トークン上限",
};

describe("agent loop の遅延読み込み", () => {
  it("同じ引数を渡し、同じ結果を返す", async () => {
    const result: AgentLoopResult = {
      finalText: "完了",
      toolCallRecords: [],
      finalThinkingBlocks: [],
      citations: [],
      cost: null,
      tokensIn: null,
      tokensOut: null,
      outputTruncated: false,
      stoppedReason: "completed",
    };
    vi.mocked(mockRunAgentLoop).mockResolvedValueOnce(result);

    await expect(runAgentLoop(options)).resolves.toBe(result);
    expect(vi.mocked(mockRunAgentLoop).mock.lastCall?.[0]).toBe(options);
  });

  it("ループが拒否した例外をそのまま返す", async () => {
    const error = new Error("ループが失敗しました");
    vi.mocked(mockRunAgentLoop).mockRejectedValueOnce(error);

    await expect(runAgentLoop(options)).rejects.toBe(error);
  });
});
