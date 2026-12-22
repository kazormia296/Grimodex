import type { AgentLoopOptions, AgentLoopResult } from "./agentLoop";
import { loadToolExecutors } from "./toolExecutorsLazy";

// agent の loop を起動時の JS に載せないための窓口。起動時に読む module は loop を
// ここ経由で呼ぶ（値として直接 import してよい file は
// agentLoopStartupBoundary.test.ts で固定する）。
export async function runAgentLoop(
  options: AgentLoopOptions,
): Promise<AgentLoopResult> {
  // tool の実行部も、turn が始まる前に読んでおく。
  const [loop] = await Promise.all([
    import("./agentLoop"),
    loadToolExecutors(),
  ]);
  return loop.runAgentLoop(options);
}
