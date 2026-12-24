import type { ResumeAnchor } from "../shared/agentRunResumeAnchor.js";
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
  anchor: ResumeAnchor = { anchorSceneId: checkpoint.turn.effectiveSceneId },
): ResumeExposure {
  const { injection, conversation } = checkpoint;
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
    ...anchor,
    complete: judgeBatchResumeRecords(checkpoint, ledger, closedCodexWriteIds)
      .ok,
    items,
  };
}

type Result = AgentRunCheckpointV1["conversation"][number]["results"][number];
export type ResumeRead = Pick<Result, "toolUseId" | "basis"> & {
  unknownSource: boolean;
  hasLaterOutput: boolean;
};

export function hasResumeOutput({
  text,
  thinkingBlocks,
  toolUseIds,
}: AgentRunCheckpointV1["conversation"][number]) {
  return text.length > 0 || thinkingBlocks.length > 0 || toolUseIds.length > 0;
}

export function collectResumeReads(
  conversation: AgentRunCheckpointV1["conversation"],
  ledger: readonly AgentRunLedgerEntry[],
): ResumeRead[] | undefined {
  const seen = new Set<string>();
  for (const { toolUseIds } of conversation) {
    for (const id of toolUseIds) {
      if (seen.has(id)) return;
      seen.add(id);
    }
  }

  const kinds = new Map<string, ReturnType<typeof agentRunToolKind>>();
  for (const { executionId, toolCallId, name } of ledger) {
    const key = JSON.stringify([executionId, toolCallId]);
    const kind = agentRunToolKind(name);
    if (kind === undefined || kinds.has(key)) return;
    kinds.set(key, kind);
  }

  const reads: ResumeRead[] = [];
  const lastOutput = conversation.findLastIndex(hasResumeOutput);
  for (const [index, { executionId, results }] of conversation.entries()) {
    for (const { toolUseId, basis, exposure } of results) {
      const kind = kinds.get(JSON.stringify([executionId, toolUseId]));
      if (kind === undefined) return;
      if (kind === "read")
        reads.push({
          toolUseId,
          basis,
          unknownSource: !basis?.length && !exposure?.length,
          hasLaterOutput: index < lastOutput,
        });
    }
  }
  return reads;
}

/** 回自身の書込みの版が続く所まで進める。別の書込みが挟まれば止まる。 */
export function advanceByOwnWrites(
  version: number,
  written: ReadonlySet<number> | undefined,
): number {
  let next = version;
  while (written?.has(next + 1)) next += 1;
  return next;
}

export function collectBasisStrips(
  reads: readonly ResumeRead[] | undefined,
  current: ReadonlyMap<string, string | null>,
  committed?: ReadonlyMap<string, ReadonlySet<number>>,
): { toolCallIds: readonly string[]; unverifiable: boolean } {
  const toolCallIds: string[] = [];
  if (!reads) return { toolCallIds, unverifiable: true };
  for (const { toolUseId, basis } of reads) {
    let strip = basis === undefined;
    for (const { sourceKind, sourceId, version } of basis ?? []) {
      const key = `${sourceKind}:${sourceId}`;
      const now = current.get(key);
      if (now === undefined) return { toolCallIds: [], unverifiable: true };
      const written = committed?.get(key);
      if (
        version !== now &&
        (!written ||
          String(advanceByOwnWrites(Number(version), written)) !== now)
      )
        strip = true;
    }
    if (strip) toolCallIds.push(toolUseId);
  }
  return { toolCallIds, unverifiable: false };
}
