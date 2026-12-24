import type { ResumeAnchor } from "../shared/agentRunResumeAnchor.js";
import { isBoundedId } from "../shared/agentRunLifecycleWire.js";
import {
  judgeResume,
  type ResumeExposure,
  type ResumeJudgement,
} from "../shared/agentRunResumeJudge.js";
import { isAgentRunReadRecord } from "../shared/agentRunResumeWire.js";
import { isNoteHiddenFromAi } from "../shared/readDomain/features/codex/context/codexVisibilityPolicy.js";
import { buildSceneTimeIndex } from "../shared/readDomain/features/codex/context/sceneTimeIndex.js";
import { judgeBatchResumeRecords } from "./agentRunBatchResumeRecords.js";
import type { AgentRunCheckpointV1 } from "./agentRunCheckpoint.js";
import {
  reconcileApprovalLedger,
  type ApprovalLedgerInput,
} from "./agentRunReconcileApproval.js";
import {
  foldBatchResume,
  isUnissuedCodexWrite,
  resumeUpdateId,
  resumeWriteRequestId,
  type AgentRunResumeBatch,
  type FoldedBatchResult,
} from "./agentRunResumeBatch.js";
import {
  buildResumeExposure,
  advanceByOwnWrites,
  collectBasisStrips,
  collectResumeReads,
  hasResumeOutput,
  type ResumeRead,
} from "./agentRunResumeContent.js";
import type { readResumeCurrent } from "./agentRunResumeNow.js";
import { agentRunToolKind } from "./agentRunToolKind.js";

type FoldInput = Parameters<typeof foldBatchResume>[0];
type AssembleStopReason =
  | Extract<FoldedBatchResult, { kind: "stop" }>["reason"]
  | "records_incomplete"
  | "injection_awaiting"
  | "injection_unrecorded"
  | "unverifiable"
  | "unavailable"
  | "blocked_hidden"
  | "unknown_tool"
  | "strip_on_non_read";

const stop = (reason: AssembleStopReason) => ({
  kind: "stop" as const,
  reason,
  markHidden: reason === "blocked_hidden",
});

export type ResumeSendTargets = ResumeExposure & {
  updateTargetIds: readonly string[];
  reads: readonly ResumeRead[];
  entriesWithLaterOutput: ReadonlySet<string>;
  injectedEntryIds: ReadonlySet<string>;
  injectedDefinitionIds: ReadonlySet<string>;
  stripped: ReadonlySet<string>;
  treeTargets?: Parameters<typeof readResumeCurrent>[1]["treeTargets"];
};

export function resumeBasis(reads: readonly ResumeRead[]) {
  return reads.flatMap(({ basis }) =>
    (basis ?? []).map(({ sourceKind, sourceId }) => ({ sourceKind, sourceId })),
  );
}

export function judgeResumeSnapshot(
  exposure: ResumeExposure,
  snapshot: Awaited<ReturnType<typeof readResumeCurrent>>,
  treeTargets: ResumeSendTargets["treeTargets"],
  reads: readonly ResumeRead[],
  entriesWithLaterOutput: ReadonlySet<string>,
): ResumeJudgement {
  if (snapshot.kind === "unverifiable") return snapshot;
  const { committed } = snapshot;
  const items = committed?.size
    ? exposure.items.map((item) => {
        const version = advanceByOwnWrites(
          item.entryVersion,
          committed.get(`codex_entry:${item.entryId}`),
        );
        return version === item.entryVersion
          ? item
          : { ...item, entryVersion: version };
      })
    : exposure.items;
  const visibility = judgeResume({ ...exposure, items }, snapshot.now);
  if (
    visibility.kind === "blocked_hidden" ||
    snapshot.treeNodes?.some(isNoteHiddenFromAi)
  )
    return { kind: "blocked_hidden" };
  for (const id of snapshot.missingWithoutRecord ?? []) {
    if (entriesWithLaterOutput.has(id)) return { kind: "unverifiable" };
  }
  if (treeTargets && (!snapshot.treeNodes || snapshot.missingTreeTargets))
    return { kind: "unverifiable" };
  if (visibility.kind !== "continue" && visibility.kind !== "strip")
    return visibility;
  const basis = collectBasisStrips(reads, snapshot.current, committed);
  if (basis.unverifiable) return { kind: "unverifiable" };
  const ids = new Set([
    ...(visibility.kind === "strip" ? visibility.toolCallIds : []),
    ...basis.toolCallIds,
  ]);
  return ids.size
    ? { kind: "strip", toolCallIds: [...ids] }
    : { kind: "continue" };
}

type SourceInput = Pick<FoldInput, "ledger"> & {
  projectId: string;
  anchor?: ResumeAnchor;
  checkpoint: Omit<AgentRunCheckpointV1, "phase"> &
    Pick<FoldInput["checkpoint"], "phase">;
};
type ReadCurrent = (
  input: Parameters<typeof readResumeCurrent>[1],
) => ReturnType<typeof readResumeCurrent>;
type ReadInteractionStates = () => Promise<
  (toolCallId: string) => ApprovalLedgerInput["interactionState"]
>;

export async function assembleBatchResume(
  deps: {
    readCurrent: ReadCurrent;
    readInteractionStates: ReadInteractionStates;
  },
  input: SourceInput &
    Pick<FoldInput, "fixedTexts" | "maxBytes" | "adoptedCreateIds">,
): Promise<
  | {
      kind: "ok";
      batch: AgentRunResumeBatch;
      sendTargets?: ResumeSendTargets;
      hasReissueCard: boolean;
      adoptedCreateIds: readonly string[];
      emptyExposureToolCallIds: ReadonlySet<string>;
      reissueCardToolCallId: string | null;
      strippedToolCallIds: readonly string[];
    }
  | ReturnType<typeof stop>
> {
  const sources = await judgeBatchSources(
    deps.readCurrent,
    input,
    deps.readInteractionStates,
  );
  if (sources.kind === "stop") return sources;
  const {
    checkpoint,
    tools,
    judgement,
    strippedToolCallIds,
    exposure,
    snapshot,
    updateTargetIds,
    failed,
    reads,
    entriesWithLaterOutput,
  } = sources;
  const { projectId, ledger, fixedTexts, maxBytes } = input;
  const interactionState =
    sources.interactionState ?? (await deps.readInteractionStates());
  const actions = reconcileApprovalLedger(
    Array.from(tools.values(), (entry) => ({
      ...entry,
      interactionState: interactionState(entry.toolCallId),
    })),
  );
  const folded = foldBatchResume({
    adoptedCreateIds: input.adoptedCreateIds,
    checkpoint,
    ledger,
    projectId,
    actions,
    judgement,
    fixedTexts,
    maxBytes,
  });
  if (folded.kind === "stop") return stop(folded.reason);
  // fold は最後の未完了 batch だけのカードを見る。履歴を含む plan でも一意か確かめる。
  const reissues = actions.filter(({ action }) => action === "reissue_card");
  const reissueCardToolCallId =
    folded.hasReissueCard && reissues.length === 1
      ? reissues[0].toolCallId
      : null;
  const notes = new Set<string>();
  for (const node of snapshot.treeNodes ?? []) {
    if (node.required && node.nodeType === "note") notes.add(node.id);
  }
  const sendTree =
    notes.size || failed.size
      ? { renames: notes, failed, creates: new Map() }
      : undefined;
  const sendTargets =
    reads.length || exposure.items.length || updateTargetIds.length || sendTree
      ? {
          ...exposure,
          updateTargetIds,
          reads,
          entriesWithLaterOutput,
          injectedEntryIds: snapshot.injectedEntryIds ?? new Set<string>(),
          injectedDefinitionIds:
            snapshot.injectedDefinitionIds ?? new Set<string>(),
          stripped: new Set(strippedToolCallIds),
          treeTargets: sendTree,
        }
      : undefined;
  return { ...folded, reissueCardToolCallId, strippedToolCallIds, sendTargets };
}

/** fold の前の記録と公開状態の照合。再開と、破棄で返答を残す判定が共に通る。 */
export async function judgeBatchSources(
  readCurrent: ReadCurrent,
  input: SourceInput,
  readInteractionStates: ReadInteractionStates,
) {
  const { projectId, ledger } = input;
  // 台帳の検査でも fold と同じく、承認待ちは途中バッチとして扱う。
  const checkpoint: AgentRunCheckpointV1 = {
    ...input.checkpoint,
    phase:
      input.checkpoint.phase === "approval" ? "batch" : input.checkpoint.phase,
  };
  const { conversation } = checkpoint;
  const pending =
    checkpoint.phase === "batch" ? conversation.at(-1) : undefined;
  const closedCodexWriteIds = new Set<string>();
  let interactionState: Awaited<ReturnType<ReadInteractionStates>> | undefined;
  for (const row of ledger) {
    if (isUnissuedCodexWrite(row)) {
      interactionState ??= await readInteractionStates();
      const state = interactionState(row.toolCallId);
      if (state === "rejected" || state === "superseded")
        closedCodexWriteIds.add(row.toolCallId);
    }
  }
  const resultsByExecution = new Map<
    string,
    Map<string, ApprovalLedgerInput["savedResult"]>
  >();
  for (const response of conversation) {
    if (resultsByExecution.has(response.executionId)) return stop("malformed");
    const results = new Map<string, ApprovalLedgerInput["savedResult"]>();
    for (const result of response.results) {
      const { toolUseId } = result;
      if (results.has(toolUseId)) return stop("malformed");
      if (closedCodexWriteIds.has(toolUseId)) {
        results.set(toolUseId, "none");
        continue;
      }
      if (typeof result.isError !== "boolean") return stop("malformed");
      results.set(toolUseId, result.isError ? "error" : "success");
    }
    if (
      response !== pending &&
      response.toolUseIds.some((id) => !results.has(id))
    ) {
      return stop("malformed");
    }
    resultsByExecution.set(response.executionId, results);
  }
  const updateTargetIds: string[] = [];
  const renames = new Set<string>();
  const failed = new Set<string>();
  const creates = new Map<string, { total: number; notes: number }>();
  for (const row of ledger) {
    const committed = row.executionState === "committed";
    if (row.name === "update_codex_entry") {
      const args = row.canonicalArgs;
      if (!isAgentRunReadRecord(args)) return stop("unverifiable");
      const id = closedCodexWriteIds.has(row.toolCallId)
        ? args.id
        : resumeUpdateId(args);
      if (!isBoundedId(id))
        return stop(committed ? "unverifiable_result" : "unverifiable");
      updateTargetIds.push(id);
    } else if (row.name === "create_codex_entry" && committed) {
      updateTargetIds.push(
        `codex-entry:${resumeWriteRequestId(projectId, row)}`,
      );
    } else if (row.name === "apply_ai_tree_plan") {
      const args = row.canonicalArgs;
      if (
        !committed &&
        resultsByExecution.get(row.executionId)?.get(row.toolCallId) === "error"
      ) {
        const ops = isAgentRunReadRecord(args) ? args.ops : undefined;
        for (const op of Array.isArray(ops) ? ops : [ops]) {
          if (
            isAgentRunReadRecord(op) &&
            typeof op.nodeId === "string" &&
            op.nodeId.trim()
          )
            failed.add(op.nodeId);
        }
        continue;
      }
      if (!isAgentRunReadRecord(args) || !Array.isArray(args.ops))
        return stop("unverifiable");
      let total = 0;
      let notes = 0;
      for (const op of args.ops) {
        if (!isAgentRunReadRecord(op)) return stop("unverifiable");
        if (op.op === "rename") {
          if (!isBoundedId(op.nodeId)) return stop("unverifiable");
          renames.add(op.nodeId);
        } else if (op.op === "create") {
          total++;
          if (op.nodeType === "note") notes++;
          else if (op.nodeType !== "scene" && op.nodeType !== "folder")
            return stop("unverifiable");
        } else if (op.op !== "move") return stop("unverifiable");
      }
      if (committed && notes)
        creates.set(resumeWriteRequestId(projectId, row), { total, notes });
    }
  }
  const records = judgeBatchResumeRecords(
    checkpoint,
    ledger,
    closedCodexWriteIds,
  );
  if (!records.ok)
    return stop(
      records.reason === "injection_awaiting" ||
        records.reason === "injection_unrecorded"
        ? records.reason
        : "records_incomplete",
    );

  const exposure = buildResumeExposure(
    checkpoint,
    ledger,
    closedCodexWriteIds,
    input.anchor,
  );
  if (updateTargetIds.length) exposure.updateTargetIds = updateTargetIds;
  const reads = collectResumeReads(conversation, ledger);
  if (!reads) return stop("unverifiable");
  const basis = resumeBasis(reads);
  const treeTargets =
    renames.size || creates.size || failed.size
      ? { renames, creates, failed }
      : undefined;
  const snapshot: Awaited<ReturnType<typeof readResumeCurrent>> =
    !treeTargets &&
    exposure.items.length === 0 &&
    updateTargetIds.length === 0 &&
    basis.length === 0
      ? {
          kind: "ok",
          now: {
            entries: [],
            phases: [],
            resolutionMode: { kind: "unresolved" },
            sceneTimeIndex: buildSceneTimeIndex([]),
          },
          current: new Map(),
        }
      : await readCurrent({ projectId, exposure, basis, treeTargets });
  if (snapshot.kind === "unverifiable") return stop("unverifiable");

  const entriesWithLaterOutput = new Set<string>();
  const callsWithLaterOutput = new Set<string>();
  for (const read of reads) {
    if (!read.hasLaterOutput) continue;
    callsWithLaterOutput.add(read.toolUseId);
    for (const { sourceKind, sourceId } of read.basis ?? []) {
      if (sourceKind === "codex_entry") entriesWithLaterOutput.add(sourceId);
    }
  }
  const hasOutput = conversation.some(hasResumeOutput);
  for (const item of exposure.items) {
    if (
      item.source === "injection"
        ? hasOutput
        : callsWithLaterOutput.has(item.toolCallId)
    )
      entriesWithLaterOutput.add(item.entryId);
  }
  const judgement = judgeResumeSnapshot(
    exposure,
    snapshot,
    treeTargets,
    reads,
    entriesWithLaterOutput,
  );
  if (judgement.kind !== "continue" && judgement.kind !== "strip")
    return stop(judgement.kind);
  const strippedToolCallIds =
    judgement.kind === "strip" ? judgement.toolCallIds : [];

  // collectResumeReads が応答をまたぐ ID の重複と台帳の曖昧な照合を拒否済み。
  const tools = new Map<
    string,
    Omit<ApprovalLedgerInput, "interactionState">
  >();
  for (const {
    toolCallId,
    executionId,
    capabilityState,
    executionState,
    name,
  } of ledger) {
    const kind = agentRunToolKind(name);
    if (kind === undefined) return stop("unknown_tool");
    tools.set(toolCallId, {
      toolCallId,
      kind,
      capabilityState,
      executionState,
      savedResult:
        resultsByExecution.get(executionId)?.get(toolCallId) ?? "none",
      isProposal: name === "propose_scene_body",
    });
  }
  if (strippedToolCallIds.some((id) => tools.get(id)?.kind !== "read")) {
    return stop("strip_on_non_read");
  }

  return {
    kind: "ok" as const,
    checkpoint,
    tools,
    judgement,
    strippedToolCallIds,
    exposure,
    snapshot,
    updateTargetIds,
    failed,
    reads,
    entriesWithLaterOutput,
    interactionState,
  };
}
