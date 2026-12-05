import { AGENT_RUN_NOTIFY_ENABLED } from "@/application/chat/agentRunNotifyAvailability";
import {
  AGENT_RUN_CHECKPOINT_COMMAND,
  type AgentRunCheckpointRequest,
} from "@/../electron/shared/agentRunCheckpointWire";

export async function checkpointAgentRun(
  request: AgentRunCheckpointRequest,
): Promise<void> {
  if (!AGENT_RUN_NOTIFY_ENABLED) return;
  try {
    const { invoke } = await import("./tauri");
    await invoke(AGENT_RUN_CHECKPOINT_COMMAND, request);
  } catch {
    // 記録の失敗は生成と保存に伝えない。
  }
}
