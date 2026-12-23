import {
  judgeResume,
  type ResumeJudgement,
} from "../shared/agentRunResumeJudge.js";
import { buildSceneTimeIndex } from "../shared/readDomain/features/codex/context/sceneTimeIndex.js";
import { judgeBatchResumeRecords } from "./agentRunBatchResumeRecords.js";
import type { AgentRunCheckpointV1 } from "./agentRunCheckpoint.js";
import {
  reconcileApprovalLedger,
  type ApprovalLedgerInput,
} from "./agentRunReconcileApproval.js";
import {
  foldBatchResume,
  type AgentRunResumeBatch,
  type FoldedBatchResult,
} from "./agentRunResumeBatch.js";
import {
  buildResumeExposure,
  collectBasisStrips,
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

type SourceInput = Pick<FoldInput, "ledger"> & {
  projectId: string;
  checkpoint: Omit<AgentRunCheckpointV1, "phase"> &
    Pick<FoldInput["checkpoint"], "phase">;
};
type ReadCurrent = (
  input: Parameters<typeof readResumeCurrent>[1],
) => ReturnType<typeof readResumeCurrent>;

export async function assembleBatchResume(
  deps: {
    readCurrent: ReadCurrent;
    readInteractionStates: () => Promise<
      (toolCallId: string) => ApprovalLedgerInput["interactionState"]
    >;
  },
  input: SourceInput &
    Pick<FoldInput, "fixedTexts" | "maxBytes" | "adoptedCreateIds">,
): Promise<
  | {
      kind: "ok";
      batch: AgentRunResumeBatch;
      hasReissueCard: boolean;
      adoptedCreateIds: readonly string[];
      reissueCardToolCallId: string | null;
      strippedToolCallIds: readonly string[];
    }
  | ReturnType<typeof stop>
> {
  const sources = await judgeBatchSources(deps.readCurrent, input);
  if (sources.kind === "stop") return sources;
  const { checkpoint, tools, strippedToolCallIds } = sources;
  const { projectId, ledger, fixedTexts, maxBytes } = input;
  const interactionState = await deps.readInteractionStates();
  const actions = reconcileApprovalLedger(
    Array.from(tools.values(), (entry) => ({
      ...entry,
      interactionState: interactionState(entry.toolCallId),
    })),
  );
  const judgement: ResumeJudgement =
    strippedToolCallIds.length > 0
      ? { kind: "strip", toolCallIds: strippedToolCallIds }
      : { kind: "continue" };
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
  return { ...folded, reissueCardToolCallId, strippedToolCallIds };
}

export async function judgeBatchSources(
  readCurrent: ReadCurrent,
  input: SourceInput,
) {
  const { projectId, ledger } = input;
  // 承認・質問の待ちでは、最後の応答の道具にまだ結果がない。

  const checkpoint: AgentRunCheckpointV1 = {
    ...input.checkpoint,
    phase:
      input.checkpoint.phase === "approval" ||
      input.checkpoint.phase === "question"
        ? "batch"
        : input.checkpoint.phase,
  };
  const { conversation } = checkpoint;
  const pending =
    checkpoint.phase === "batch" ? conversation.at(-1) : undefined;
  const resultsByExecution = new Map<
    string,
    Map<string, ApprovalLedgerInput["savedResult"]>
  >();
  for (const response of conversation) {
    if (resultsByExecution.has(response.executionId)) return stop("malformed");
    const results = new Map<string, ApprovalLedgerInput["savedResult"]>();
    for (const { toolUseId, isError } of response.results) {
      if (typeof isError !== "boolean" || results.has(toolUseId)) {
        return stop("malformed");
      }
      results.set(toolUseId, isError ? "error" : "success");
    }
    if (
      response !== pending &&
      response.toolUseIds.some((id) => !results.has(id))
    ) {
      return stop("malformed");
    }
    resultsByExecution.set(response.executionId, results);
  }
  const records = judgeBatchResumeRecords(checkpoint, ledger);
  if (!records.ok)
    return stop(
      records.reason === "injection_awaiting" ||
        records.reason === "injection_unrecorded"
        ? records.reason
        : "records_incomplete",
    );

  const exposure = buildResumeExposure(checkpoint, ledger);
  const basis = conversation.flatMap(({ results }) =>
    results.flatMap(({ basis }) =>
      (basis ?? []).map(({ sourceKind, sourceId }) => ({
        sourceKind,
        sourceId,
      })),
    ),
  );
  const snapshot: Awaited<ReturnType<typeof readResumeCurrent>> =
    exposure.items.length === 0 && basis.length === 0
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
      : await readCurrent({ projectId, exposure, basis });
  if (snapshot.kind === "unverifiable") return stop("unverifiable");

  const visibility = judgeResume(exposure, snapshot.now);
  if (visibility.kind !== "continue" && visibility.kind !== "strip") {
    return stop(visibility.kind);
  }
  const basisStrips = collectBasisStrips({
    conversation,
    ledger,
    current: snapshot.current,
  });
  if (basisStrips.unverifiable) return stop("unverifiable");
  const strippedToolCallIds = [
    ...new Set([
      ...(visibility.kind === "strip" ? visibility.toolCallIds : []),
      ...basisStrips.toolCallIds,
    ]),
  ];

  // collectBasisStrips が応答をまたぐ ID の重複と台帳の曖昧な照合を拒否済み。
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
    strippedToolCallIds,
    exposure,
    snapshot,
  };
}
