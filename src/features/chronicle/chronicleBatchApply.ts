import { narrativeDomainApplyAllowed } from "@/features/narrative-extraction/runtime/narrativeRuntimePolicy";
import { getNarrativeRuntimePolicy } from "@/features/narrative-extraction/runtime/narrativeRuntimePolicyApi";
import { IpcInvokeError } from "@/lib/tauri";
import {
  getChronicleProposalActionTarget,
  getChronicleProposalApplyOrder,
  retryChronicleProposalApply,
  type ChronicleProposalActionRef,
  type ChronicleProposalActionResult,
} from "./extraction/chronicleProposalActions";

export interface ChronicleBatchApplyTarget {
  readonly ref: ChronicleProposalActionRef;
  readonly evidenceSceneIds: readonly string[];
}

type Failure = Extract<ChronicleProposalActionResult, { kind: "failed" }>;
type ItemResult =
  | Exclude<ChronicleProposalActionResult, { kind: "decision-recorded" }>
  | {
      readonly kind: "candidate-events";
      readonly ref: ChronicleProposalActionRef;
    }
  | { readonly kind: "confirmation-pending"; readonly failure: Failure }
  | { readonly kind: "stopped" };

interface Item {
  readonly ref: ChronicleProposalActionRef;
  readonly result: ItemResult;
}

export interface ChronicleBatchApplyResult {
  readonly counts: Readonly<Record<ItemResult["kind"], number>>;
  readonly items: readonly Item[];
}

type RunOrder = Awaited<ReturnType<typeof getChronicleProposalApplyOrder>>;

function failed(
  ref: ChronicleProposalActionRef,
  stage: Failure["stage"],
  error?: unknown,
): Failure {
  const ipc = error instanceof IpcInvokeError ? error : undefined;
  return {
    kind: "failed",
    ref,
    stage,
    code: ipc?.code ?? "UNKNOWN",
    applied:
      stage === "apply" && ipc?.outcome === "unknown" ? "unknown" : false,
    approvalRecorded: "unknown",
    retry: "reload",
    evidenceChanged: false,
    changedSceneIds: [],
  };
}

function applyResult(result: ChronicleProposalActionResult): ItemResult {
  if (result.kind === "decision-recorded") return failed(result.ref, "apply");
  // PR 1 marks apply uncertainty directly. Before apply, IPC timeout is
  // still an unknown command outcome even though no import was sent.
  if (
    result.kind === "failed" &&
    (result.applied === "unknown" ||
      (result.code === "IPC_TIMEOUT" && result.retry === "reload"))
  ) {
    return { kind: "confirmation-pending", failure: result };
  }
  return result;
}

async function applyItem(
  ref: ChronicleProposalActionRef,
  checkCandidates: boolean,
  shouldStop: () => boolean,
): Promise<ItemResult> {
  if (checkCandidates) {
    // 前の件の取り込みで、別の run の候補が増えることがある。
    const loaded = await getChronicleProposalActionTarget(ref).catch((error) =>
      failed(ref, "target", error),
    );
    if (loaded.kind !== "target") return loaded;
    if (shouldStop()) return { kind: "stopped" };
    const { proposal } = loaded.target;
    const latest = proposal.latestDecision;
    if (
      !proposal.application &&
      proposal.status === "approved" &&
      latest?.decision === "approved" &&
      latest.revisionId === ref.revisionId &&
      latest.proposalId === ref.proposalId &&
      proposal.existingEvents?.length &&
      !(
        latest.actorKind === "human" &&
        latest.decisionJson.probableDuplicateChoice === "create-as-new"
      )
    ) {
      return { kind: "candidate-events", ref };
    }
  }
  return applyResult(await retryChronicleProposalApply(ref));
}

export async function applyChronicleBatch(options: {
  readonly projectId: string;
  /** Approved candidates collected from the complete selection. */
  readonly targets: readonly ChronicleBatchApplyTarget[];
  /** Scene IDs in getAllProjectScenesInOrder order, captured for this project. */
  readonly sceneIdsInReadingOrder: readonly string[];
  /** The caller owns this lock and releases it after the returned promise settles. */
  readonly release: () => void;
  readonly shouldStop: () => boolean;
  /** The caller scopes publication of progress to its starting project / scene / Run. */
  readonly onProgress?: (
    progress: Item & { index: number; total: number },
  ) => void;
}): Promise<ChronicleBatchApplyResult> {
  const { projectId, sceneIdsInReadingOrder, shouldStop, onProgress } = options;
  const policy = await getNarrativeRuntimePolicy().catch(() => null);
  const checkCandidates =
    typeof policy?.version !== "number" ||
    narrativeDomainApplyAllowed({
      ...policy,
      runtimeMode: policy.effectiveMode,
    });
  const seen = new Set<string>();
  const targets = options.targets.filter((target) => {
    const { projectId, proposalId } = target.ref;
    const key = JSON.stringify([projectId, proposalId]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const sceneIndex = new Map(
    sceneIdsInReadingOrder.map((id, index) => [id, index]),
  );
  const runs = new Map<string, { order: RunOrder; error?: unknown }>();
  let stopped = false;
  for (const { ref } of targets) {
    if (ref.projectId !== projectId || runs.has(ref.runId)) continue;
    if (shouldStop()) {
      stopped = true;
      break;
    }
    try {
      runs.set(ref.runId, { order: await getChronicleProposalApplyOrder(ref) });
    } catch (error) {
      runs.set(ref.runId, { order: null, error });
    }
  }

  const ordered = targets.map(({ ref, evidenceSceneIds }) => {
    const run = ref.projectId === projectId ? runs.get(ref.runId) : undefined;
    const order = run?.order;
    return {
      ref,
      run,
      scene: evidenceSceneIds.reduce(
        (first, id) => Math.min(first, sceneIndex.get(id) ?? Infinity),
        Infinity,
      ),
      planIndex: order?.indexByProposalId.get(ref.proposalId) ?? Infinity,
    };
  });
  ordered.sort(
    (a, b) =>
      a.scene - b.scene ||
      a.planIndex - b.planIndex ||
      (a.run?.order?.createdAt ?? "").localeCompare(
        b.run?.order?.createdAt ?? "",
      ) ||
      (a.run?.order?.proposalSetId ?? "").localeCompare(
        b.run?.order?.proposalSetId ?? "",
      ) ||
      a.ref.runId.localeCompare(b.ref.runId) ||
      a.ref.proposalId.localeCompare(b.ref.proposalId),
  );

  const counts = {
    applied: 0,
    "already-applied": 0,
    "approved-not-applied": 0,
    "duplicate-review-required": 0,
    "candidate-events": 0,
    stale: 0,
    failed: 0,
    "confirmation-pending": 0,
    stopped: 0,
  };
  const items: Item[] = [];
  for (const { ref, run, planIndex } of ordered) {
    let result: ItemResult;
    stopped ||= shouldStop();
    if (stopped) {
      result = { kind: "stopped" };
    } else if (run && "error" in run) {
      result = failed(ref, "target", run.error);
    } else if (
      planIndex === Infinity ||
      (ref.proposalSetId !== undefined &&
        ref.proposalSetId !== run?.order?.proposalSetId)
    ) {
      result = { kind: "stale", ref };
    } else {
      try {
        result = await applyItem(ref, checkCandidates, shouldStop);
        stopped = result.kind === "stopped";
      } catch (error) {
        result = applyResult(failed(ref, "apply", error));
      }
    }
    const item = { ref, result };
    items.push(item);
    counts[result.kind] += 1;
    if (!stopped)
      onProgress?.({ ...item, index: items.length, total: ordered.length });
  }
  return { counts, items };
}
