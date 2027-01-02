import type { PlannedForeshadowProposal } from "@/features/foreshadow/extraction/proposalPlanner";
import { digestStableJson } from "@/features/narrative-extraction/source/digest";
import type { NarrativeCorpusSnapshot } from "@/features/narrative-extraction/source/types";
import {
  buildDroppedItemRows,
  buildForeshadowDroppedItemRows,
  type DroppedItems,
  type DroppedItemRow,
} from "./d4DroppedItemRows";
import {
  prepareForeshadowReview,
  type AcceptedReview,
} from "./d4ForeshadowPlan";
import { buildD4ReviewEnvelope } from "./d4ReviewEnvelope";
import {
  captureNarrativeExtractionWorkspaceBinding,
  narrativeExtractionCreateRun,
  narrativeExtractionClaimTask,
  narrativeExtractionFinishTask,
  narrativeExtractionCancelRun,
  narrativeExtractionGetRunReviewBundle,
  narrativeExtractionSaveProposalSet,
  type DiscardUnreadableD4ProposalResult,
  type ReviewBundleProposal,
} from "./nativeApi";

const SET = "d4.foreshadow.review@1";
const KIND = "foreshadow.thread.review";

type Thread = PlannedForeshadowProposal["threadProposal"]["payload"];
type Marker = { proposalId: string; payload: { documentRef: string } };
// 保存形式には core と品質報告がない。表示のために架空の分類や判定を補わない。
export interface ForeshadowDisplayProposal extends Pick<
  PlannedForeshadowProposal,
  "blocked" | "blockedReason"
> {
  hypothesisId: string;
  threadProposal: {
    payload: Pick<Thread, "title" | "intent"> & {
      binding: Pick<Thread["binding"], "kind">;
      core?: Thread["core"];
    };
  };
  setupProposals: readonly Marker[];
  payoffProposals: readonly Marker[];
  qualityReport?: PlannedForeshadowProposal["qualityReport"];
}
export interface D4ReviewView {
  runId: string | null;
  proposals: readonly ForeshadowDisplayProposal[];
  unreadable: readonly DiscardUnreadableD4ProposalResult[];
  dropped: readonly DroppedItemRow[];
  sceneNames: ReadonlyMap<string, string>;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function displayProposal({
  payloadJson,
  kind,
  proposalId,
}: ReviewBundleProposal): ForeshadowDisplayProposal[] {
  const { thread, setups, payoffs, blocked } = payloadJson;
  if (
    kind !== KIND ||
    !record(thread) ||
    typeof thread.title !== "string" ||
    typeof thread.threadHypothesisId !== "string" ||
    typeof blocked !== "boolean" ||
    !record(thread.binding) ||
    !record(thread.intent)
  )
    return [];
  const binding = thread.binding.kind;
  if (
    binding !== "create-new" &&
    binding !== "bind-existing" &&
    binding !== "already-satisfied" &&
    binding !== "unresolved"
  )
    return [];
  const intent = thread.intent;
  let action: Thread["intent"];
  if (intent.kind === "leave") action = { kind: "leave" };
  else if (
    (intent.kind === "set-on-create" || intent.kind === "fill-if-empty") &&
    typeof intent.value === "string"
  )
    action = { kind: intent.kind, value: intent.value };
  else return [];
  const markers = (values: unknown, key: string) => {
    if (!Array.isArray(values)) return;
    const result: Marker[] = [];
    for (const row of values) {
      if (
        !record(row) ||
        row.threadHypothesisId !== thread.threadHypothesisId ||
        typeof row.documentRef !== "string" ||
        typeof row[key] !== "string"
      )
        return;
      result.push({
        proposalId: `${proposalId}:${row[key]}`,
        payload: { documentRef: row.documentRef },
      });
    }
    return result;
  };
  const setupProposals = markers(setups, "setupSignalId");
  const payoffProposals = markers(payoffs, "payoffSignalId");
  if (!setupProposals || !payoffProposals) return [];
  return [
    {
      hypothesisId: thread.threadHypothesisId,
      blocked,
      setupProposals,
      payoffProposals,
      threadProposal: {
        payload: {
          title: thread.title,
          binding: { kind: binding },
          intent: action,
        },
      },
    },
  ];
}

export async function readForeshadowReview(
  projectId: string,
  runId: string,
  rows: Pick<D4ReviewView, "sceneNames" | "dropped">,
): Promise<D4ReviewView> {
  const bundle = await narrativeExtractionGetRunReviewBundle({
    projectId,
    runId,
  });
  const set = bundle.proposalSet;
  if (
    bundle.runId !== runId ||
    bundle.projectId !== projectId ||
    set?.setKind !== SET ||
    set.runId !== runId ||
    set.projectId !== projectId
  )
    throw new Error("D4 review mismatch");
  return {
    ...rows,
    runId,
    unreadable: bundle.unreadable ?? [],
    proposals: bundle.proposals
      .filter((p) => p.proposalSetId === set.proposalSetId)
      .flatMap(displayProposal),
  };
}

export async function saveForeshadowReview(
  snapshot: NarrativeCorpusSnapshot,
  review: AcceptedReview,
  workspacePath: string,
  current: () => boolean,
  plotDrops: DroppedItems = [],
): Promise<D4ReviewView | null> {
  const {
    documents,
    origin: { projectId },
  } = snapshot;
  const { items, dropped } = await prepareForeshadowReview(snapshot, review);
  const sceneNames = new Map(documents.map((d) => [d.ref, d.title]));
  const rows = {
    sceneNames,
    dropped: [
      ...buildForeshadowDroppedItemRows(
        dropped,
        (id) => documents.find((d) => d.origin.nodeId === id)?.title || null,
      ),
      ...buildDroppedItemRows(plotDrops, (ref) => sceneNames.get(ref) || null),
    ],
  };
  // Native は空の set を許可しない。落ちた行だけならそのまま帯に渡す。
  if (!items.length)
    return { ...rows, runId: null, proposals: [], unreadable: [] };
  const runId = crypto.randomUUID();
  const taskId = crypto.randomUUID();
  const proposals = await Promise.all(
    items.map(async ({ payload, anchors }) => ({
      proposalKey: payload.thread.threadHypothesisId,
      kind: KIND,
      payloadJson: payload,
      reconciliationEnvelope: await buildD4ReviewEnvelope({
        runId,
        taskId,
        snapshot,
        anchors,
        proposalSchemaId: "narrative.foreshadow.review",
      }),
    })),
  );
  const specJson = { domain: "foreshadow" };
  const specDigest = await digestStableJson(specJson);
  if (!current()) return null;
  const binding =
    await captureNarrativeExtractionWorkspaceBinding(workspacePath);
  if (!current()) return null;
  await narrativeExtractionCreateRun(
    {
      projectId,
      runId,
      surfacePathId: "d4.review",
      specJson,
      specDigest,
      scopeJson: { sceneIds: documents.map((d) => d.origin.nodeId) },
      snapshotDigest: snapshot.digest,
      tasks: [{ taskId, taskKind: "d4.review.foreshadow" }],
    },
    binding,
  );
  const ref = { runId, projectId };
  const leaseOwner = "foreshadow-review";
  let saved = false;
  try {
    if (!current()) return null;
    const { claimed, task } = await narrativeExtractionClaimTask(
      { ...ref, leaseOwner, taskKinds: ["d4.review.foreshadow"] },
      binding,
    );
    if (!claimed || task?.taskId !== taskId || !current()) return null;
    await narrativeExtractionSaveProposalSet(
      { ...ref, setKind: SET, proposals },
      binding,
    );
    saved = true;
    await narrativeExtractionFinishTask(
      { ...ref, taskId, attemptId: task.attemptId, leaseOwner },
      binding,
    );
  } finally {
    // この呼び出しで作成した空の run だけを閉じる。保存済みの提案は取り消さない。
    if (!saved) await narrativeExtractionCancelRun(ref, binding);
  }
  return current() ? readForeshadowReview(projectId, runId, rows) : null;
}
