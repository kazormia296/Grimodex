import type { AgentRunResumeBatch } from "@/../electron/shared/agentRunResumeWire";
import type { ToolCallRecord } from "@/features/chat/agent/agentTypes";

export const savedResumeToolCalls: ToolCallRecord[] = [
  {
    name: "run_app_command",
    params: { command: "toggle-sidebar" },
    resultSummary: "画面操作の結果",
    tokensUsed: 2,
    undoId: "undo-saved",
  },
  {
    name: "propose_setting_change",
    params: { key: "theme", value: "dark" },
    resultSummary: "検証済みの設定案",
    tokensUsed: 3,
    settingProposal: { id: "proposal-saved", key: "theme", value: "dark" },
    usedIds: {
      revisionIds: ["revision-saved"],
      eventIds: [],
      generation: null,
    },
  },
];

export function seedResumeToolCalls(batch: AgentRunResumeBatch) {
  const first = batch.turns[0]!;
  for (const [index, record] of savedResumeToolCalls.entries()) {
    const id = `saved-tool-${index}`;
    first.toolUses.push({ id, name: record.name, input: record.params });
    first.results.push({
      toolUseId: id,
      content: "固定結果",
      isError: true,
      summary: `固定結果 ${index}`,
      tokensUsed: record.tokensUsed,
    });
  }
  return batch;
}

export function agentResumeBatch(
  overrides?: Partial<AgentRunResumeBatch>,
): AgentRunResumeBatch {
  return {
    phase: "batch",
    turns: [
      {
        executionId: "saved-execution",
        text: "応答の途中",
        thinkingBlocks: [],
        toolUses: [],
        results: [],
      },
    ],
    counters: {
      totalCalls: 0,
      userQuestionCalls: 0,
      totalTokens: 0,
      limitMessageInserted: false,
      limitReason: null,
      research: { callCount: 0 },
      uiOperations: { attempts: 0 },
      ir: { chars: 0, calls: 0 },
      tokensIn: 20,
      tokensOut: 10,
      cost: 0.25,
    },
    savedLimits: { tokenBudget: 1_000, maxToolCalls: 8, maxUserQuestions: 3 },
    ...overrides,
  };
}
