import {
  parseAgentRunCheckpointRequest,
  type AgentRunCheckpointCut,
  type AgentRunCheckpointRequest,
} from "@/../electron/shared/agentRunCheckpointWire";
import type { AgentLoopCut } from "@/features/chat/agent/agentLoop";
import { checkpointAgentRun } from "@/lib/agentRunCheckpointApi";

export type QuestionCut = Extract<AgentRunCheckpointCut, { kind: "question" }>;
export type AgentRunCut =
  | AgentLoopCut
  | QuestionCut
  | Extract<AgentRunCheckpointCut, { kind: "injection" }>;
export type CheckpointCounts = readonly [
  researchCalls: number,
  uiAttempts: number,
  ir: { calls: number; chars: number },
];

export async function sendAgentRunCheckpoint(
  scope: Omit<AgentRunCheckpointRequest, "cut">,
  cut: AgentRunCut,
  counts?: CheckpointCounts,
): Promise<void> {
  let wireCut: AgentRunCheckpointCut;
  if (cut.kind === "counters") {
    if (!counts) return;
    const [callCount, attempts, ir] = counts;
    wireCut = {
      kind: cut.kind,
      counters: {
        ...cut.counters,
        research: { callCount },
        uiOperations: { attempts },
        ir,
      },
    };
  } else {
    wireCut = cut;
  }
  let request = parseAgentRunCheckpointRequest({ ...scope, cut: wireCut });
  if (!request && wireCut.kind === "tool_result") {
    const { basis: _basis, ...withoutBasis } = wireCut;
    if (Object.hasOwn(wireCut, "basis")) {
      request = parseAgentRunCheckpointRequest({ ...scope, cut: withoutBasis });
    }
    if (!request && Object.hasOwn(wireCut, "exposure")) {
      const { exposure: _exposure, ...body } = withoutBasis;
      request = parseAgentRunCheckpointRequest({ ...scope, cut: body });
    }
  }
  if (request) await checkpointAgentRun(request);
}
