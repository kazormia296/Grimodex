import {
  prepareAgentRunCheckpoint,
  type AgentRunCheckpointV1,
} from "./agentRunCheckpoint.js";
import type { AgentRunResumeBatch } from "./agentRunResumeBatch.js";

export function buildAdoptedBatchCheckpoint(
  checkpoint: Omit<AgentRunCheckpointV1, "phase"> & {
    phase: AgentRunCheckpointV1["phase"] | "approval";
  },
  batch: AgentRunResumeBatch,
  emptyExposureToolCallIds?: ReadonlySet<string>,
): AgentRunCheckpointV1 | undefined {
  const { conversation } = checkpoint;
  if (
    conversation.length !== batch.turns.length ||
    conversation.some(
      ({ executionId }, index) =>
        executionId !== batch.turns[index].executionId,
    )
  )
    return undefined;

  const adopted: AgentRunCheckpointV1 = {
    ...checkpoint,
    conversation: conversation.map((response, index) => {
      const savedById = new Map(
        response.results.map((result) => [result.toolUseId, result]),
      );
      return {
        ...response,
        results: batch.turns[index].results.map(
          ({ toolUseId, content, isError, summary, tokensUsed }) => {
            const saved = savedById.get(toolUseId);
            if (
              saved?.content === content &&
              saved.isError === isError &&
              saved.summary === summary &&
              saved.tokensUsed === tokensUsed
            )
              return saved;
            const exposure =
              !saved && emptyExposureToolCallIds?.has(toolUseId)
                ? []
                : saved?.exposure;
            return {
              toolUseId,
              content,
              isError,
              summary,
              tokensUsed,
              ...(exposure !== undefined ? { exposure } : {}),
            };
          },
        ),
      };
    }),
    phase: batch.phase,
    question: null,
  };
  // 保存の大きさの上限は、記録する時と同じ関数で確かめる。
  return prepareAgentRunCheckpoint(adopted)?.checkpoint;
}

export function markAdoptedCheckpointAwaiting(
  checkpoint: AgentRunCheckpointV1,
  generation: number,
): AgentRunCheckpointV1 {
  const { injection } = checkpoint;
  return injection
    ? { ...checkpoint, injection: { ...injection, awaiting: generation } }
    : checkpoint;
}
