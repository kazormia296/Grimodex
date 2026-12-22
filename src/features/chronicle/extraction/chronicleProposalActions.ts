import {
  applyChronicleCommit,
  prepareChronicleCommit,
} from "@/application/narrative-extraction/commitCoordinator";
import {
  CHRONICLE_EXTRACT_ARTIFACT_KINDS,
  CHRONICLE_EXTRACT_SURFACE_PATH,
} from "@/application/narrative-extraction/extractionContract";
import {
  narrativeExtractionGetRunReviewBundle,
  type GetRunReviewBundleResult,
  type ReviewBundleProposal,
} from "@/application/narrative-extraction/nativeApi";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
  runAuthoritativeMutation,
} from "@/features/concurrency/mutationAuthority";
import {
  CHRONICLE_EVENT_PROPOSAL_KIND,
  type CreateChronicleEventProposalPayloadV1,
} from "@/features/narrative-extraction/proposals/chronicleEventProposal";
import { assertProposalPayload } from "@/features/narrative-extraction/proposals/chronicleSceneEventAdapter";
import type { NarrativeCorpusSnapshot } from "@/features/narrative-extraction/source/types";
import type { ResolvedEvidenceAnchor } from "@/features/narrative-extraction/evidence/types";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { loadProjectNarrativeSourceRows } from "@/features/tree/api";
import { IpcInvokeError } from "@/lib/tauri";
import { listEvents } from "../api";
import {
  plannedProposalKey,
  recordChronicleProposalDecision,
  recordChronicleProposalRevision,
} from "../chronicleExtractionApi";
import type { ProbableDuplicateChoice } from "../chronicleExtractionStore";
import { compileCreateChronicleEventOperation } from "./compiler";
import type { PlannedProposal } from "./proposalPlanner";

export interface ChronicleProposalActionRef {
  readonly projectId: string;
  readonly runId: string;
  readonly proposalId: string;
  readonly revisionId: string;
  readonly proposalSetId?: string;
}

type BoundRef = ChronicleProposalActionRef & { readonly proposalSetId: string };

interface ActionTarget {
  readonly ref: BoundRef;
  readonly proposal: ReviewBundleProposal;
  readonly payload: CreateChronicleEventProposalPayloadV1;
  readonly snapshot: NarrativeCorpusSnapshot;
  readonly anchorsByDocumentRef: ReadonlyMap<string, readonly string[]>;
  readonly requiresDuplicateChoice: boolean;
  readonly hasExistingEventsCatalog: boolean;
}

interface StaleTarget {
  readonly kind: "stale";
  readonly ref: ChronicleProposalActionRef;
}

interface ActionFailure {
  readonly kind: "failed";
  readonly ref: ChronicleProposalActionRef;
  readonly stage: "target" | "revision" | "decision" | "prepare" | "apply";
  readonly code: string;
  readonly applied: false | "unknown";
  readonly approvalRecorded: boolean | "unknown";
  readonly retry:
    | "reload"
    | "approve"
    | "record-decision"
    | "apply-only"
    | "duplicate-choice"
    | "reextract-or-reject";
  readonly evidenceChanged: boolean;
  readonly changedSceneIds: readonly string[];
}

interface DuplicateReview {
  readonly kind: "duplicate-review-required";
  readonly ref: BoundRef;
  readonly origin: "review" | "apply";
  readonly approvalRecorded: boolean;
  readonly applied: false;
}

export type ChronicleProposalActionResult =
  | StaleTarget
  | ActionFailure
  | DuplicateReview
  | {
      readonly kind: "applied" | "already-applied";
      readonly ref: BoundRef;
      readonly commitId: string;
      readonly applied: true;
    }
  | {
      readonly kind: "approved-not-applied";
      readonly ref: BoundRef;
      readonly reason: "review-only" | "engine-disabled";
      readonly applied: false;
      readonly approvalRecorded: true;
    }
  | {
      readonly kind: "decision-recorded";
      readonly ref: BoundRef;
      readonly decision: "rejected" | "held";
      readonly applied: false;
    };

function nativeCode(error: unknown): string {
  return (
    String(error).match(/\b(?:NEX|NARRATIVE)_[A-Z0-9_]+(?=:)/u)?.[0] ??
    (error instanceof IpcInvokeError ? error.code : "UNKNOWN")
  );
}

function failure(
  ref: ChronicleProposalActionRef,
  stage: ActionFailure["stage"],
  error: unknown,
  approvalRecorded: ActionFailure["approvalRecorded"],
  retry: ActionFailure["retry"],
  snapshot?: NarrativeCorpusSnapshot,
): ActionFailure {
  const code = nativeCode(error);
  const message = String(error);
  const missingSceneId = /scene '([^']+)' not found in project '/u.exec(
    message,
  )?.[1];
  const evidenceChanged =
    missingSceneId !== undefined ||
    code === "NEX_SCENE_VERSION_MISMATCH" ||
    code === "NEX_SOURCE_BASIS_STALE" ||
    code === "NEX_READ_SET_STALE" ||
    (code === "NEX_SOURCE_MISSING" &&
      /NEX_SOURCE_MISSING: scene '/u.test(message));
  const sceneId =
    /NEX_(?:SCENE_VERSION_MISMATCH|SOURCE_MISSING): scene '([^']+)'/u.exec(
      message,
    )?.[1];
  const sourceKey =
    /NEX_(?:SOURCE_BASIS|READ_SET)_STALE: (?:source|input) '([^']+)'/u.exec(
      message,
    )?.[1];
  const sourceScene = snapshot?.documents.find(
    (document) => document.sourceKey === sourceKey,
  )?.origin.nodeId;
  const changedScene = sceneId ?? missingSceneId ?? sourceScene;
  const unknown =
    error instanceof IpcInvokeError && error.outcome === "unknown";
  return {
    kind: "failed",
    ref,
    stage,
    code,
    applied: stage === "apply" && unknown ? "unknown" : false,
    approvalRecorded:
      stage === "decision" && unknown ? "unknown" : approvalRecorded,
    retry:
      unknown ||
      code === "NEX_PROPOSAL_REVISION_CONFLICT" ||
      code === "NEX_PROPOSAL_REVISION_MISMATCH" ||
      code === "NEX_CHRONICLE_EXISTING_EVENT_INVALID" ||
      code === "NEX_CHRONICLE_DIFFERENT_EVENT_INVALID"
        ? "reload"
        : evidenceChanged
          ? "reextract-or-reject"
          : retry,
    evidenceChanged,
    changedSceneIds: changedScene ? [changedScene] : [],
  };
}

function inlineArtifact<T>(
  bundle: GetRunReviewBundleResult,
  kind: string,
): T | undefined {
  return bundle.artifacts
    .slice()
    .reverse()
    .find(
      (row) =>
        row.runId === bundle.runId &&
        row.artifactKind === kind &&
        row.payloadStorage === "inline-json" &&
        row.payloadJson !== null,
    )?.payloadJson as T | undefined;
}

function proposalPlan(bundle: GetRunReviewBundleResult) {
  return inlineArtifact<{
    readonly proposalSetId?: string;
    readonly planned: readonly PlannedProposal[];
  }>(bundle, CHRONICLE_EXTRACT_ARTIFACT_KINDS.proposals);
}

export async function getChronicleProposalApplyOrder({
  projectId,
  runId,
}: Pick<ChronicleProposalActionRef, "projectId" | "runId">) {
  let bundle: GetRunReviewBundleResult;
  try {
    bundle = await narrativeExtractionGetRunReviewBundle({ projectId, runId });
  } catch (error) {
    if (isMissingRun(error)) return null;
    throw error;
  }
  const set = bundle.proposalSet;
  if (
    bundle.projectId !== projectId ||
    bundle.runId !== runId ||
    !set ||
    set.projectId !== projectId ||
    set.runId !== runId ||
    set.setKind !== "chronicle.extract.review@1"
  ) {
    return null;
  }
  const plan = proposalPlan(bundle);
  if (
    !plan?.planned ||
    (plan.proposalSetId !== undefined &&
      plan.proposalSetId !== set.proposalSetId)
  ) {
    throw new Error("NEX_CHRONICLE_PLAN_PROPOSAL_SET_INCONSISTENT:");
  }
  const indexByKey = new Map(
    plan.planned.map((row, index) => [plannedProposalKey(row, index), index]),
  );
  const indexByProposalId = new Map<string, number>();
  for (const row of bundle.proposals) {
    if (
      row.proposalSetId !== set.proposalSetId ||
      row.kind !== CHRONICLE_EVENT_PROPOSAL_KIND
    ) {
      continue;
    }
    const index = indexByKey.get(row.proposalKey);
    if (index !== undefined) indexByProposalId.set(row.proposalId, index);
  }
  return {
    createdAt: set.createdAt,
    proposalSetId: set.proposalSetId,
    indexByProposalId,
  };
}

function isMissingRun(error: unknown): boolean {
  return /narrative extraction run (?:not found|project mismatch)$/u.test(
    String(error),
  );
}

function currentApproval(proposal: ReviewBundleProposal, ref: BoundRef) {
  const latest = proposal.latestDecision;
  return proposal.status === "approved" &&
    latest?.decision === "approved" &&
    latest.revisionId === ref.revisionId &&
    latest.proposalId === ref.proposalId
    ? latest
    : null;
}

export async function getChronicleProposalActionTarget(
  ref: ChronicleProposalActionRef,
): Promise<
  | { readonly kind: "target"; readonly target: ActionTarget }
  | StaleTarget
  | ActionFailure
> {
  const authority = captureMutationAuthority(
    ref.projectId,
    getCurrentProjectId,
  );
  if (!isCurrentMutationAuthority(authority)) return { kind: "stale", ref };
  let bundle: GetRunReviewBundleResult;
  try {
    bundle = await narrativeExtractionGetRunReviewBundle({
      projectId: ref.projectId,
      runId: ref.runId,
    });
  } catch (error) {
    if (!isCurrentMutationAuthority(authority) || isMissingRun(error)) {
      return { kind: "stale", ref };
    }
    return failure(ref, "target", error, "unknown", "reload");
  }

  const set = bundle.proposalSet;
  const proposal = bundle.proposals.find(
    (row) => row.proposalId === ref.proposalId,
  );
  if (
    !isCurrentMutationAuthority(authority) ||
    bundle.projectId !== ref.projectId ||
    bundle.runId !== ref.runId ||
    !set ||
    set.projectId !== ref.projectId ||
    set.runId !== ref.runId ||
    set.setKind !== "chronicle.extract.review@1" ||
    (ref.proposalSetId !== undefined &&
      ref.proposalSetId !== set.proposalSetId) ||
    !proposal ||
    proposal.proposalSetId !== set.proposalSetId ||
    proposal.kind !== CHRONICLE_EVENT_PROPOSAL_KIND ||
    proposal.currentRevisionId !== ref.revisionId
  ) {
    return { kind: "stale", ref };
  }

  const bound = { ...ref, proposalSetId: set.proposalSetId };
  try {
    const kinds = CHRONICLE_EXTRACT_ARTIFACT_KINDS;
    const plan = proposalPlan(bundle);
    const planned = plan?.planned?.find(
      (row, index) => plannedProposalKey(row, index) === proposal.proposalKey,
    );
    const snapshotArtifact = inlineArtifact<{
      readonly snapshot: NarrativeCorpusSnapshot;
      readonly existingEventsCatalog?: { readonly kind: string };
    }>(bundle, kinds.snapshot);
    const snapshot = snapshotArtifact?.snapshot;
    const evidence = inlineArtifact<{
      readonly anchors: readonly ResolvedEvidenceAnchor[];
    }>(bundle, kinds.resolvedEvidence);
    const payload = proposal.payloadJson;
    assertProposalPayload(payload);
    if (
      !snapshot ||
      !evidence ||
      !planned ||
      (plan?.proposalSetId !== undefined &&
        plan.proposalSetId !== set.proposalSetId) ||
      (planned.match.status !== "none" &&
        planned.match.status !== "probable-duplicate")
    ) {
      throw new Error("NEX_CHRONICLE_PLAN_PROPOSAL_SET_INCONSISTENT:");
    }
    const anchorsByDocumentRef = new Map<string, string[]>();
    const anchorsById = new Map(
      evidence.anchors.map((anchor) => [anchor.id, anchor]),
    );
    for (const id of payload.evidenceAnchorIds) {
      const anchor = anchorsById.get(id);
      if (!anchor) continue;
      const ids = anchorsByDocumentRef.get(anchor.documentRef) ?? [];
      ids.push(id);
      anchorsByDocumentRef.set(anchor.documentRef, ids);
    }
    return {
      kind: "target",
      target: {
        ref: bound,
        proposal,
        payload,
        snapshot,
        anchorsByDocumentRef,
        hasExistingEventsCatalog:
          snapshotArtifact?.existingEventsCatalog?.kind ===
          "chronicle.existing-events-catalog@1",
        requiresDuplicateChoice:
          planned.match.status === "probable-duplicate" ||
          planned.proposal.title !== payload.title,
      },
    };
  } catch (error) {
    return failure(
      bound,
      "target",
      error,
      currentApproval(proposal, bound) !== null,
      "reload",
    );
  }
}

interface Resolution {
  readonly kind: "resolve";
  readonly origin: DuplicateReview["origin"] | "candidates";
  readonly choice: ProbableDuplicateChoice;
  readonly candidateEventIds: readonly string[];
  readonly existingEventId?: string;
}

type Action =
  | { readonly kind: "approve" }
  | { readonly kind: "retry-apply" }
  | { readonly kind: "decide"; readonly decision: "rejected" | "held" }
  | Resolution;

function validCandidates(action: Resolution): boolean {
  const { candidateEventIds: ids, existingEventId, origin, choice } = action;
  if (origin === "candidates") {
    if (ids.length === 0) return false;
    if (choice === "skip-as-same" && existingEventId === undefined)
      return false;
  }
  return (
    ids.length <= 3 &&
    ids.every((id) => typeof id === "string" && id.length > 0) &&
    new Set(ids).size === ids.length &&
    (existingEventId === undefined || ids.includes(existingEventId))
  );
}

function duplicateDecision(action: Resolution, target: ActionTarget) {
  const { choice, candidateEventIds, existingEventId } = action;
  const answer = { probableDuplicateChoice: choice };
  // Legacy runs reject the entire decision if either ID key is present.
  if (!target.hasExistingEventsCatalog) return answer;
  if (choice === "create-as-new" && candidateEventIds.length > 0)
    return { ...answer, differentEventIds: candidateEventIds };
  if (choice === "skip-as-same" && existingEventId !== undefined)
    return { ...answer, existingEventId };
  return answer;
}

export function approveAndApplyChronicleProposal(
  ref: ChronicleProposalActionRef,
) {
  return runAction(ref, { kind: "approve" });
}

export function recordChronicleProposalRejectionOrHold(
  ref: ChronicleProposalActionRef,
  decision: "rejected" | "held",
) {
  return runAction(ref, { kind: "decide", decision });
}

export function retryChronicleProposalApply(ref: ChronicleProposalActionRef) {
  return runAction(ref, { kind: "retry-apply" });
}

export function resolveChronicleProposalDuplicate(
  review: DuplicateReview,
  choice: ProbableDuplicateChoice,
  candidateEventIds: readonly string[] = [],
  existingEventId?: string,
) {
  return runAction(review.ref, {
    kind: "resolve",
    origin: review.origin,
    choice,
    candidateEventIds: [...candidateEventIds],
    existingEventId,
  });
}

export function resolveChronicleProposalCandidates(
  ref: ChronicleProposalActionRef,
  choice: ProbableDuplicateChoice,
  candidateEventIds: readonly string[],
  existingEventId?: string,
) {
  return runAction(ref, {
    kind: "resolve",
    origin: "candidates",
    choice,
    candidateEventIds: [...candidateEventIds],
    existingEventId,
  });
}

async function runAction(
  ref: ChronicleProposalActionRef,
  action: Action,
): Promise<ChronicleProposalActionResult> {
  if (action.kind === "resolve" && !validCandidates(action))
    return { kind: "stale", ref };
  const authority = captureMutationAuthority(
    ref.projectId,
    getCurrentProjectId,
  );
  const outcome = await runAuthoritativeMutation(authority, async () => {
    const loaded = await getChronicleProposalActionTarget(ref);
    if (loaded.kind !== "target") return loaded;
    return actOnTarget(loaded.target, action);
  });
  return outcome.value ?? { kind: "stale", ref };
}

function alreadyAppliedResult(
  ref: BoundRef,
  application: ReviewBundleProposal["application"],
): ChronicleProposalActionResult {
  if (
    application?.revisionId !== ref.revisionId ||
    application.applicationKind !== "normal"
  ) {
    return { kind: "stale", ref };
  }
  return {
    kind: "already-applied",
    ref,
    applied: true,
    commitId: application.commitId,
  };
}

async function actOnTarget(
  target: ActionTarget,
  action: Action,
): Promise<ChronicleProposalActionResult> {
  let { ref, payload } = target;
  const { proposal, snapshot } = target;
  const approval = currentApproval(proposal, ref);
  let approvalRecorded = approval !== null;

  if (proposal.application)
    return alreadyAppliedResult(ref, proposal.application);
  if (action.kind === "retry-apply") {
    return approvalRecorded ? applyTarget(target) : { kind: "stale", ref };
  }
  const choice = action.kind === "resolve" ? action.choice : undefined;
  if (
    action.kind === "resolve" &&
    ((action.origin === "apply" && !approvalRecorded) ||
      (action.origin === "review" && !target.requiresDuplicateChoice))
  ) {
    return { kind: "stale", ref };
  }
  if (
    action.kind === "approve" &&
    approvalRecorded &&
    !payload.disclosure.secret &&
    (!target.requiresDuplicateChoice ||
      (approval?.actorKind === "human" &&
        approval.decisionJson.probableDuplicateChoice === "create-as-new"))
  ) {
    return applyTarget(target);
  }
  if (target.requiresDuplicateChoice && !choice) {
    return {
      kind: "duplicate-review-required",
      ref,
      origin: "review",
      approvalRecorded,
      applied: false,
    };
  }

  const decision =
    action.kind === "decide"
      ? action.decision
      : choice === "skip-as-same"
        ? "rejected"
        : choice === "hold"
          ? "held"
          : "approved";
  const continuingApply =
    action.kind === "resolve" && action.origin === "apply";
  if (
    decision === "approved" &&
    payload.disclosure.secret &&
    !continuingApply
  ) {
    try {
      payload = {
        ...payload,
        disclosure: { ...payload.disclosure, secret: false },
      };
      const digest = proposal.reconciliationEnvelopeDigest;
      const v2 = proposal.reconciliationEnvelopeSchemaVersion === 2;
      const revision = await recordChronicleProposalRevision({
        runId: ref.runId,
        projectId: ref.projectId,
        proposalId: ref.proposalId,
        expectedCurrentRevisionId: ref.revisionId,
        payload,
        useHumanDerivedRevision: v2,
        inheritReconciliationEnvelope:
          v2 && digest
            ? {
                parentRevisionId: ref.revisionId,
                expectedEnvelopeDigest: digest,
              }
            : undefined,
      });
      ref = { ...ref, revisionId: revision.revisionId };
      approvalRecorded = false;
    } catch (error) {
      if (nativeCode(error) === "NEX_PROPOSAL_ALREADY_APPLIED")
        return { kind: "stale", ref };
      return failure(
        ref,
        "revision",
        error,
        approvalRecorded,
        "approve",
        snapshot,
      );
    }
  }
  try {
    await recordChronicleProposalDecision({
      runId: ref.runId,
      projectId: ref.projectId,
      proposalId: ref.proposalId,
      revisionId: ref.revisionId,
      decision,
      ...(action.kind === "resolve"
        ? { decisionJson: duplicateDecision(action, target) }
        : {}),
    });
  } catch (error) {
    if (nativeCode(error) === "NEX_PROPOSAL_ALREADY_APPLIED")
      return { kind: "stale", ref };
    const retry = choice
      ? "duplicate-choice"
      : decision === "approved"
        ? "approve"
        : "record-decision";
    return failure(ref, "decision", error, approvalRecorded, retry, snapshot);
  }

  if (decision !== "approved") {
    return { kind: "decision-recorded", ref, decision, applied: false };
  }
  return applyTarget({ ...target, ref, payload });
}

async function applyTarget(
  target: ActionTarget,
): Promise<ChronicleProposalActionResult> {
  const { ref, payload, snapshot, anchorsByDocumentRef } = target;
  let stage: "prepare" | "apply" = "prepare";
  try {
    const operation = compileCreateChronicleEventOperation(payload, {
      snapshot,
      anchorsByDocumentRef,
      afterOrdinal: null,
    });
    const sessionId = crypto.randomUUID();
    for (let attempt = 0; ; attempt += 1) {
      stage = "prepare";
      // listEvents orders by ordinal and id in SQLite, like Native's tail query.
      const expectedTailOrdinal =
        (await listEvents(ref.projectId)).at(-1)?.ordinal ?? null;
      const input = {
        ...ref,
        requestId: crypto.randomUUID(),
        sessionId,
        surface: CHRONICLE_EXTRACT_SURFACE_PATH,
        operations: [
          { operation, proposalId: ref.proposalId, revisionId: ref.revisionId },
        ],
        expectedTailOrdinal,
      };
      try {
        const prepared = await prepareChronicleCommit(input);
        if (!prepared.ok) throw new Error("NEX_COMMIT_NOT_PREPARED:");
        stage = "apply";
        const applied = await applyChronicleCommit(input, prepared);
        return {
          kind: "applied",
          ref,
          applied: true,
          commitId: applied.commitId,
        };
      } catch (error) {
        const code = nativeCode(error);
        if (
          (code === "NARRATIVE_REVIEW_ONLY" ||
            code === "NARRATIVE_ENGINE_DISABLED") &&
          !(error instanceof IpcInvokeError && error.outcome === "unknown")
        ) {
          return {
            kind: "approved-not-applied",
            ref,
            reason:
              code === "NARRATIVE_REVIEW_ONLY"
                ? "review-only"
                : "engine-disabled",
            applied: false,
            approvalRecorded: true,
          };
        }
        if (attempt !== 0 || code !== "NEX_ORDER_NEIGHBOR_CHANGED") throw error;
      }
    }
  } catch (error) {
    const duplicate =
      /NEX_CHRONICLE_APPLY_DUPLICATE_REVIEW_REQUIRED: Proposal '([^']+)' revision '([^']+)'/u.exec(
        String(error),
      );
    if (duplicate?.[1] === ref.proposalId && duplicate[2] === ref.revisionId) {
      return {
        kind: "duplicate-review-required",
        ref,
        origin: "apply",
        approvalRecorded: true,
        applied: false,
      };
    }
    if (nativeCode(error) === "NEX_PROPOSAL_ALREADY_APPLIED") {
      try {
        const bundle = await narrativeExtractionGetRunReviewBundle({
          projectId: ref.projectId,
          runId: ref.runId,
        });
        if (bundle.projectId !== ref.projectId || bundle.runId !== ref.runId)
          return { kind: "stale", ref };
        const proposal = bundle.proposals.find(
          (row) =>
            row.proposalId === ref.proposalId &&
            row.proposalSetId === ref.proposalSetId,
        );
        return alreadyAppliedResult(ref, proposal?.application);
      } catch {
        return { kind: "stale", ref };
      }
    }
    const result = failure(ref, stage, error, true, "apply-only", snapshot);
    if (
      !String(error).includes("NEX_READ_SET_STALE: V2 material source changed")
    ) {
      return result;
    }
    // V2 can report a changed source without naming it. Compare only this
    // revision's evidence scenes to the same snapshot that Prepare used.
    const evidence = snapshot.documents.filter((document) =>
      payload.evidenceDocumentRefs.includes(document.ref),
    );
    try {
      const rows = await loadProjectNarrativeSourceRows(
        ref.projectId,
        evidence.map((document) => document.origin.nodeId),
      );
      const rowsById = new Map(rows.map((row) => [row.nodeId, row]));
      return {
        ...result,
        changedSceneIds: evidence.flatMap(({ origin }) => {
          const row = rowsById.get(origin.nodeId);
          return row?.version === origin.sourceVersion &&
            row.updatedAt === origin.sourceUpdatedAt
            ? []
            : [origin.nodeId];
        }),
      };
    } catch {
      return result;
    }
  }
}
