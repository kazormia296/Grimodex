import { AGENT_RUN_NOTIFY_ENABLED } from "@/application/chat/agentRunNotifyAvailability";
import {
  AGENT_RUN_CHECKPOINT_COMMAND,
  type AgentRunCheckpointRequest,
  type AgentRunCheckpointResponse,
} from "@/../electron/shared/agentRunCheckpointWire";
import { invoke } from "./tauri";

export async function checkpointAgentRun(
  request: AgentRunCheckpointRequest,
): Promise<AgentRunCheckpointResponse["status"] | undefined> {
  if (!AGENT_RUN_NOTIFY_ENABLED) return;
  try {
    const response = await invoke<AgentRunCheckpointResponse>(
      AGENT_RUN_CHECKPOINT_COMMAND,
      request,
    );
    return response.status;
  } catch {
    // 記録の失敗は生成と保存に伝えない。
  }
}
