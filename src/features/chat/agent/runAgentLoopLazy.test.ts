import { beforeEach, describe, expect, it, vi } from "vitest";

const toolExecutors = vi.hoisted(() => ({
  load: vi.fn<() => Promise<unknown>>(() => Promise.resolve({})),
}));

import {
  runAgentLoop as mockRunAgentLoop,
  type AgentLoopOptions,
  type AgentLoopResult,
} from "./agentLoop";
import { runAgentLoop } from "./runAgentLoopLazy";

vi.mock("./agentLoop", () => ({ runAgentLoop: vi.fn() }));
vi.mock("./toolExecutorsLazy", () => ({
  loadToolExecutors: toolExecutors.load,
}));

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
  beforeEach(() => {
    toolExecutors.load.mockReset().mockResolvedValue({});
    vi.mocked(mockRunAgentLoop).mockReset();
  });

  it("tool 実行部の読み込み完了後にだけ loop 本体を呼ぶ", async () => {
    let finishLoading!: (value: unknown) => void;
    toolExecutors.load.mockReturnValueOnce(
      new Promise((resolve) => {
        finishLoading = resolve;
      }),
    );
    const result = {} as AgentLoopResult;
    vi.mocked(mockRunAgentLoop).mockResolvedValueOnce(result);

    const running = runAgentLoop(options);
    await vi.waitFor(() => expect(toolExecutors.load).toHaveBeenCalledOnce());
    expect(mockRunAgentLoop).not.toHaveBeenCalled();
    finishLoading({});

    await expect(running).resolves.toBe(result);
    expect(mockRunAgentLoop).toHaveBeenCalledWith(options);
  });

  it("読み込み失敗を返し、次の呼び出しは再読込して loop を実行する", async () => {
    const error = new Error("tool の読み込み失敗");
    toolExecutors.load.mockRejectedValueOnce(error).mockResolvedValueOnce({});
    const result = {} as AgentLoopResult;
    vi.mocked(mockRunAgentLoop).mockResolvedValueOnce(result);

    await expect(runAgentLoop(options)).rejects.toBe(error);
    expect(mockRunAgentLoop).not.toHaveBeenCalled();

    await expect(runAgentLoop(options)).resolves.toBe(result);
    expect(toolExecutors.load).toHaveBeenCalledTimes(2);
    expect(mockRunAgentLoop).toHaveBeenCalledOnce();
  });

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
