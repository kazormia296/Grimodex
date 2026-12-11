import type {
  AgentRunCheckpointCut,
  AgentRunCheckpointCounters,
} from "../shared/agentRunCheckpointWire.js";
import type { AgentRunResumeBatch } from "../shared/agentRunResumeWire.js";

// renderer 側の型検査に Electron main の ambient 型を読み込まないための試験用境界。
export type CreateResumeFixture = (
  projectId: string,
  assistantMessageId: string,
) => {
  readonly checkpoint: {
    origin: { assistant: { id: string; createdAt: string } };
    counters: AgentRunCheckpointCounters;
    conversation: {
      executionId: string;
      results: { toolUseId: string; summary: string }[];
    }[];
  };
  cut(cut: AgentRunCheckpointCut): void;
  response(
    executionId: string,
    tools: AgentRunResumeBatch["turns"][number]["toolUses"],
  ): void;
  interaction(id: string, state: "pending" | "approved" | "rejected"): void;
  commit(id: string): void;
  resume(locale: "ja" | "en", generation: number): Promise<AgentRunResumeBatch>;
};
