import { digestStableJson } from "@/features/narrative-extraction/source/digest";
import { buildD4PlotReviewPayload } from "./d4PlotReviewPayload";
import {
  buildD4PlotReviewUnits,
  type D4PlotReviewUnitsInput,
} from "./d4PlotReviewUnits";
import { buildD4ReviewEnvelope } from "./d4ReviewEnvelope";
import {
  narrativeExtractionClaimTask,
  narrativeExtractionFailTask,
  narrativeExtractionFinishTask,
  narrativeExtractionGetRunReviewBundle,
  type NarrativeExtractionWorkspaceBinding,
  type RunRefPayload,
} from "./nativeApi";
import { saveProposalSet } from "./proposalRepository";
import { cancelRun, createRun, getRun } from "./runRepository";

const surfacePathId = "d4.review";
const taskKind = "d4.review.plot-thread";
const setKind = "d4.plot-thread.review@1";
const kind = "plot.thread.review";

async function requireCompletedReview({ runId, projectId }: RunRefPayload) {
  const { run } = await getRun(runId, projectId);
  if (
    run.runId !== runId ||
    run.projectId !== projectId ||
    run.surfacePathId !== surfacePathId ||
    run.specJson.domain !== "plot-thread" ||
    run.status !== "completed" ||
    !run.completedAt
  ) {
    throw new Error("NEX_D4_REVIEW_INCOMPLETE");
  }
}

export async function saveD4PlotReview(
  input: D4PlotReviewUnitsInput,
  binding: NarrativeExtractionWorkspaceBinding,
) {
  const {
    items,
    drops: excluded,
    unadopted,
  } = await buildD4PlotReviewUnits(input);
  const drops = [...excluded];
  const candidates = items.flatMap(({ index, unit, anchors }) => {
    const result = buildD4PlotReviewPayload(unit);
    if (!result.ok) {
      drops.push({ index, stage: "review-unit", reason: result.reason });
      return [];
    }
    return [{ payload: result.payload, anchors }];
  });
  if (!candidates.length) {
    return {
      outcome:
        input.parse.outcome === "no-candidates"
          ? "no-candidates"
          : "all-dropped",
      drops,
      unadopted,
    } as const;
  }
  const { snapshot } = input;
  const { projectId } = snapshot.origin;
  // 設定や返事の全体を作業の記録に写さない。
  const specJson = { domain: "plot-thread" };
  const leaseOwner = crypto.randomUUID();
  const { runId, taskIds } = await createRun(
    {
      projectId,
      surfacePathId,
      specJson,
      specDigest: await digestStableJson(specJson),
      snapshotDigest: snapshot.digest,
      scopeJson: {
        sceneIds: snapshot.documents.map(({ origin }) => origin.nodeId),
      },
      tasks: [{ taskKind }],
    },
    binding,
  );
  const ref = { projectId, runId };
  let attemptId: string | undefined;
  const [taskId] = taskIds;
  let saved;
  try {
    const { claimed, task } = await narrativeExtractionClaimTask(
      { ...ref, leaseOwner, taskKinds: [taskKind] },
      binding,
    );
    if (
      !claimed ||
      !task ||
      task.taskKind !== taskKind ||
      task.taskId !== taskId ||
      !task.attemptId
    ) {
      throw new Error("NEX_D4_REVIEW_INCOMPLETE");
    }
    attemptId = task.attemptId;
    const proposals = await Promise.all(
      candidates.map(async ({ payload, anchors }) => ({
        kind,
        proposalKey: payload.thread.threadHypothesisId,
        payloadJson: payload,
        reconciliationEnvelope: await buildD4ReviewEnvelope({
          snapshot,
          anchors,
          runId,
          taskId,
          proposalSchemaId: "narrative.plot-thread.review",
        }),
      })),
    );
    saved = await saveProposalSet({ ...ref, setKind, proposals }, binding);
    if (saved.proposals.length !== proposals.length)
      throw new Error("NEX_D4_SAVE_SET_INVALID");
    const finished = await narrativeExtractionFinishTask(
      { ...ref, leaseOwner, taskId, attemptId },
      binding,
    );
    if (
      finished.status !== "completed" ||
      finished.taskId !== taskId ||
      finished.attemptId !== attemptId
    ) {
      throw new Error("NEX_D4_REVIEW_INCOMPLETE");
    }
  } catch (error) {
    try {
      if (attemptId) {
        await narrativeExtractionFailTask(
          {
            ...ref,
            leaseOwner,
            taskId,
            attemptId,
            errorMessage: "NEX_D4_REVIEW_INCOMPLETE",
          },
          binding,
        );
      } else {
        await cancelRun(runId, projectId, binding);
      }
    } catch (closeError) {
      throw new AggregateError(
        [error, closeError],
        "NEX_D4_REVIEW_INCOMPLETE",
        { cause: closeError },
      );
    }
    throw error;
  }
  await requireCompletedReview(ref);
  return { outcome: "saved", ...ref, ...saved, drops, unadopted } as const;
}

export async function reopenD4PlotReview({ runId, projectId }: RunRefPayload) {
  const ref = { runId, projectId };
  await requireCompletedReview(ref);
  const bundle = await narrativeExtractionGetRunReviewBundle(ref);
  const { proposalSet, plotEvidenceByRevision, unreadable = [] } = bundle;
  if (
    bundle.runId !== runId ||
    bundle.projectId !== projectId ||
    proposalSet?.setKind !== setKind ||
    proposalSet.runId !== runId ||
    proposalSet.projectId !== projectId
  ) {
    throw new Error("NEX_D4_REVIEW_INCOMPLETE");
  }
  const proposals = bundle.proposals
    .filter((row) => row.kind === kind)
    .map((row) => {
      const revision = row.currentRevisionId;
      const evidence = revision && plotEvidenceByRevision?.[revision];
      if (
        row.proposalSetId !== proposalSet.proposalSetId ||
        !evidence ||
        !evidence.quotes.length
      ) {
        throw new Error("NEX_D4_RESUME_REVISION_INCONSISTENT");
      }
      return { ...row, currentRevisionId: revision, ...evidence };
    });
  return { ...ref, proposalSet, proposals, unreadable };
}
