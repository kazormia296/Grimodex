import type { AgentLoopOptions, AgentLoopResult } from "./agentLoop";

// agent の loop を起動時の JS に載せないための窓口。起動時に読む module は loop を
// ここ経由で呼ぶ（値として直接 import してよい file は
// agentLoopStartupBoundary.test.ts で固定する）。
export async function runAgentLoop(
  options: AgentLoopOptions,
): Promise<AgentLoopResult> {
  const loop = await import("./agentLoop");
  return loop.runAgentLoop(options);
}
