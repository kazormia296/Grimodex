import type {
  ResumeExposure,
  ResumeExposureItem,
} from "../shared/agentRunResumeJudge.js";
import { judgeBatchResumeRecords } from "./agentRunBatchResumeRecords.js";
import type { AgentRunCheckpointV1 } from "./agentRunCheckpoint.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";
import { agentRunToolKind } from "./agentRunToolKind.js";

export function buildResumeExposure(
  checkpoint: AgentRunCheckpointV1,
  ledger: readonly AgentRunLedgerEntry[],
  closedCodexWriteIds?: ReadonlySet<string>,
): ResumeExposure {
  const { turn, injection, conversation } = checkpoint;
  const items: ResumeExposureItem[] = (injection?.items ?? []).map((item) => ({
    ...item,
    source: "injection",
  }));
  for (const { results } of conversation) {
    for (const { toolUseId, exposure } of results) {
      for (const item of exposure ?? []) {
        items.push({ ...item, source: "tool", toolCallId: toolUseId });
      }
    }
  }
  return {
    anchorSceneId: turn.effectiveSceneId,
    complete: judgeBatchResumeRecords(checkpoint, ledger, closedCodexWriteIds)
      .ok,
    items,
  };
}

export function collectBasisStrips({
  conversation,
  ledger,
  current,
}: {
  conversation: AgentRunCheckpointV1["conversation"];
  ledger: readonly AgentRunLedgerEntry[];
  current: ReadonlyMap<string, string | null>;
}): { toolCallIds: readonly string[]; unverifiable: boolean } {
  const seen = new Set<string>();
  for (const { toolUseIds } of conversation) {
    for (const id of toolUseIds) {
      if (seen.has(id)) return { toolCallIds: [], unverifiable: true };
      seen.add(id);
    }
  }

  const kinds = new Map<string, ReturnType<typeof agentRunToolKind>>();
  let unverifiable = false;
  for (const { executionId, toolCallId, name } of ledger) {
    const key = JSON.stringify([executionId, toolCallId]);
    const kind = kinds.has(key) ? undefined : agentRunToolKind(name);
    if (kind === undefined) unverifiable = true;
    kinds.set(key, kind);
  }

  const toolCallIds: string[] = [];
  for (const { executionId, results } of conversation) {
    for (const { toolUseId, basis } of results) {
      const kind = kinds.get(JSON.stringify([executionId, toolUseId]));
      if (kind === undefined) unverifiable = true;
      if (kind !== "read") continue;
      if (basis === undefined) {
        toolCallIds.push(toolUseId);
        continue;
      }
      const versions = basis.map(({ sourceKind, sourceId }) =>
        current.get(`${sourceKind}:${sourceId}`),
      );
      if (versions.includes(undefined)) {
        unverifiable = true;
      } else if (
        basis.some(({ version }, index) => version !== versions[index])
      ) {
        toolCallIds.push(toolUseId);
      }
    }
  }
  return { toolCallIds, unverifiable };
}
