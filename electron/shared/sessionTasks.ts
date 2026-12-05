/**
 * Release B SessionTasks: types and state transitions (DR-RB-2, DR-RB-3 and
 * DR-RB-5 in docs/plans/release-b-session-tasks-design.md). This module is pure
 * and is not wired to storage, IPC, or a product caller.
 */
import type { AnalysisReadBasisEntryV1 } from "./agentRunTypes.js";

export const WORK_TASK_STATUSES = [
  "ready",
  "in_progress",
  "blocked",
  "review",
  "done",
  "cancelled",
] as const;

export type WorkTaskStatus = (typeof WORK_TASK_STATUSES)[number];

export interface WorkTask {
  readonly taskId: string;
  readonly title: string;
  readonly criterion?: string;
  readonly expectsWrite: boolean;
  readonly status: WorkTaskStatus;
}

/**
 * [仮4] Ask whether persisted done_by should include main when discussing the
 * saved table with users.
 */
export type WorkTaskTransitionActor = "agent" | "author" | "main";

/** Facts already classified by main from task-linked calls; this is not an authorization input. */
export interface WorkTaskCompletionEvidence {
  /**
   * A mutate or destructive call is linked to this task, whatever its outcome
   * (confirmed, rejected, failed, pending or unknown). Proposals do not count.
   */
  readonly hasAttemptedWrite: boolean;
  readonly hasConfirmedWrite: boolean;
  readonly hasUnresolvedProposal: boolean;
  // Derive this from a successful scene-body save, not from the prose_staging
  // status: "accepted" is recorded before the body is written.
  readonly hasAppliedProposal: boolean;
  readonly hasRejectedProposal: boolean;
  readonly hasPendingApproval: boolean;
  readonly hasUnknownOutcome: boolean;
}

export type WorkTaskCompletionAssessment =
  | {
      readonly status: "done";
      readonly actor: "agent" | "main";
      readonly reason:
        | "no-write-required"
        | "confirmed-write"
        | "stage-applied";
    }
  | {
      readonly status: "review";
      readonly reason: "proposal-unresolved";
    }
  | {
      readonly reason:
        | "approval-pending"
        | "unknown-outcome"
        | "proposal-unresolved"
        | "write-not-confirmed";
    };

export type WorkTaskTransitionRejectionReason =
  | "same-status"
  | "invalid-transition"
  | "terminal-author-only"
  | "actor-cannot-change-status"
  | "agent-cannot-cancel-restricted-task"
  | "main-cannot-cancel"
  | "agent-completion-only"
  | "main-completion-only"
  | "evidence-required"
  | "approval-pending"
  | "unknown-outcome"
  | "write-not-confirmed"
  | "proposal-unresolved";

export type WorkTaskTransitionResult =
  | { readonly allowed: true; readonly status: WorkTaskStatus }
  | {
      readonly allowed: false;
      readonly reason: WorkTaskTransitionRejectionReason;
    };

/**
 * Minimal task shape frozen into an internal run/approval contract (DR-RB-5).
 * Provisional: title and criterion are copied here, and how to treat names of
 * entries hidden after they were written is not decided yet.
 */
export interface TaskContractSnapshotV1 {
  readonly schemaVersion: 1;
  readonly planId: string;
  readonly taskId: string;
  readonly taskVersion: number;
  readonly title: string;
  readonly criterion?: string;
  readonly expectsWrite: boolean;
}

/** Bundles the A3 read-basis entries of one run (DR-RB-5). */
export interface AnalysisReadBasisV1 {
  readonly consistencyModel: "capture-on-first-read";
  readonly runId: string;
  readonly entries: readonly AnalysisReadBasisEntryV1[];
}

/**
 * [仮1] blocked/review resume through in_progress; reopening done/cancelled goes
 * only to ready. Same-status transitions are rejected here; idempotent replay
 * belongs in the write layer. A criterion is present unless undefined, including
 * the empty string; creation and author-edit inputs may omit empty values later.
 * The draft does not say which prior status "戻す" means.
 */
const ALLOWED_NONTERMINAL_TRANSITIONS: Readonly<
  Record<
    Exclude<WorkTaskStatus, "done" | "cancelled">,
    readonly WorkTaskStatus[]
  >
> = {
  ready: ["in_progress", "blocked", "review"],
  in_progress: ["ready", "blocked", "review"],
  blocked: ["in_progress"],
  review: ["in_progress"],
};

/** Proposed rows, including stale ones, stay unresolved and require review. */
export function assessWorkTaskCompletion(
  task: Pick<WorkTask, "expectsWrite">,
  evidence: WorkTaskCompletionEvidence,
): WorkTaskCompletionAssessment {
  if (evidence.hasPendingApproval) {
    return { reason: "approval-pending" };
  }
  if (evidence.hasUnknownOutcome) {
    return { reason: "unknown-outcome" };
  }
  if (evidence.hasUnresolvedProposal) {
    return { status: "review", reason: "proposal-unresolved" };
  }
  if (evidence.hasAppliedProposal) {
    return { status: "done", actor: "main", reason: "stage-applied" };
  }
  // [仮7] Rejected proposals resolve review but do not alone complete a task.
  if (evidence.hasRejectedProposal && !evidence.hasConfirmedWrite) {
    return { reason: "write-not-confirmed" };
  }
  // A task that called a write needs it confirmed, even if it is no longer
  // marked as expecting one.
  if (!task.expectsWrite && !evidence.hasAttemptedWrite) {
    return { status: "done", actor: "agent", reason: "no-write-required" };
  }
  if (evidence.hasConfirmedWrite) {
    return { status: "done", actor: "agent", reason: "confirmed-write" };
  }
  return { reason: "write-not-confirmed" };
}

export function transitionWorkTask(
  task: Pick<WorkTask, "status" | "expectsWrite" | "criterion">,
  actor: WorkTaskTransitionActor,
  nextStatus: WorkTaskStatus,
  evidence?: WorkTaskCompletionEvidence,
): WorkTaskTransitionResult {
  if (task.status === nextStatus) {
    return { allowed: false, reason: "same-status" };
  }

  if (task.status === "done" || task.status === "cancelled") {
    if (actor === "author" && nextStatus === "ready") {
      return { allowed: true, status: nextStatus };
    }
    return {
      allowed: false,
      reason:
        actor === "author" ? "invalid-transition" : "terminal-author-only",
    };
  }

  if (nextStatus === "cancelled") {
    if (actor === "author") return { allowed: true, status: nextStatus };
    if (
      actor === "agent" &&
      task.criterion === undefined &&
      !task.expectsWrite
    ) {
      return { allowed: true, status: nextStatus };
    }
    return {
      allowed: false,
      reason:
        actor === "main"
          ? "main-cannot-cancel"
          : "agent-cannot-cancel-restricted-task",
    };
  }

  if (nextStatus === "done") {
    if (actor === "author") return { allowed: true, status: nextStatus };
    // Missing evidence must not read as "nothing was written or pending".
    if (evidence === undefined) {
      return { allowed: false, reason: "evidence-required" };
    }
    const assessment = assessWorkTaskCompletion(task, evidence);
    if (!("status" in assessment) || assessment.status !== "done") {
      return { allowed: false, reason: assessment.reason };
    }
    if (assessment.actor !== actor) {
      return {
        allowed: false,
        reason:
          assessment.actor === "main"
            ? "main-completion-only"
            : "agent-completion-only",
      };
    }
    // [仮6] Main completes only after review; keep auto-apply ordering/retry outside this gate.
    if (actor === "main" && task.status !== "review") {
      return { allowed: false, reason: "main-completion-only" };
    }
    return { allowed: true, status: nextStatus };
  }

  if (actor === "main") {
    return { allowed: false, reason: "actor-cannot-change-status" };
  }
  if (!ALLOWED_NONTERMINAL_TRANSITIONS[task.status].includes(nextStatus)) {
    return { allowed: false, reason: "invalid-transition" };
  }
  return { allowed: true, status: nextStatus };
}
