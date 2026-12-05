import { describe, expect, it } from "vitest";
import {
  assessWorkTaskCompletion,
  transitionWorkTask,
  type WorkTaskCompletionAssessment,
  type WorkTaskCompletionEvidence,
  type WorkTaskStatus,
  type WorkTaskTransitionActor,
  type WorkTaskTransitionRejectionReason,
} from "./sessionTasks.js";

const noEvidence: WorkTaskCompletionEvidence = {
  hasAttemptedWrite: false,
  hasConfirmedWrite: false,
  hasUnresolvedProposal: false,
  hasAppliedProposal: false,
  hasRejectedProposal: false,
  hasPendingApproval: false,
  hasUnknownOutcome: false,
};

const confirmedWrite: WorkTaskCompletionEvidence = {
  ...noEvidence,
  hasAttemptedWrite: true,
  hasConfirmedWrite: true,
};

const unconfirmedWrite: WorkTaskCompletionEvidence = {
  ...noEvidence,
  hasAttemptedWrite: true,
};

const unresolvedProposal: WorkTaskCompletionEvidence = {
  ...noEvidence,
  hasUnresolvedProposal: true,
};

const confirmedWriteWithUnresolvedProposal: WorkTaskCompletionEvidence = {
  ...confirmedWrite,
  hasUnresolvedProposal: true,
};

const appliedProposal: WorkTaskCompletionEvidence = {
  ...noEvidence,
  hasAppliedProposal: true,
};

const partiallyAppliedProposal: WorkTaskCompletionEvidence = {
  ...appliedProposal,
  hasUnresolvedProposal: true,
};

const rejectedProposal: WorkTaskCompletionEvidence = {
  ...noEvidence,
  hasRejectedProposal: true,
};

type TransitionCase = {
  readonly name: string;
  readonly from: WorkTaskStatus;
  readonly to: WorkTaskStatus;
  readonly actor: WorkTaskTransitionActor;
  readonly expectsWrite?: boolean;
  readonly criterion?: string;
  readonly evidence?: WorkTaskCompletionEvidence;
};

const allowedTransitions: readonly TransitionCase[] = [
  {
    name: "agent starts a ready task",
    from: "ready",
    to: "in_progress",
    actor: "agent",
  },
  {
    name: "author returns a task to ready",
    from: "in_progress",
    to: "ready",
    actor: "author",
  },
  {
    name: "agent blocks a ready task",
    from: "ready",
    to: "blocked",
    actor: "agent",
  },
  {
    name: "author sends work to review",
    from: "in_progress",
    to: "review",
    actor: "author",
  },
  {
    name: "agent resumes a blocked task",
    from: "blocked",
    to: "in_progress",
    actor: "agent",
  },
  {
    name: "author resumes a reviewed task",
    from: "review",
    to: "in_progress",
    actor: "author",
  },
  {
    name: "agent completes a task that expects no write",
    from: "ready",
    to: "done",
    actor: "agent",
    evidence: noEvidence,
  },
  {
    name: "agent completes after a confirmed write",
    from: "in_progress",
    to: "done",
    actor: "agent",
    expectsWrite: true,
    evidence: confirmedWrite,
  },
  {
    name: "a rejected proposal does not block completion after a confirmed write",
    from: "in_progress",
    to: "done",
    actor: "agent",
    expectsWrite: true,
    evidence: { ...confirmedWrite, hasRejectedProposal: true },
  },
  {
    name: "main completes after a proposal is applied",
    from: "review",
    to: "done",
    actor: "main",
    expectsWrite: false,
    evidence: appliedProposal,
  },
  {
    name: "agent cancels a read-only task",
    from: "in_progress",
    to: "cancelled",
    actor: "agent",
  },
  {
    name: "author cancels a task that expects a write",
    from: "in_progress",
    to: "cancelled",
    actor: "author",
    expectsWrite: true,
    criterion: "Keep the current ending",
  },
  {
    name: "author can mark an expected-write task done without changing content",
    from: "in_progress",
    to: "done",
    actor: "author",
    expectsWrite: true,
  },
  {
    name: "author can mark a task done while an approval is pending",
    from: "in_progress",
    to: "done",
    actor: "author",
    expectsWrite: true,
    evidence: { ...unconfirmedWrite, hasPendingApproval: true },
  },
  {
    name: "author reopens a done task at ready",
    from: "done",
    to: "ready",
    actor: "author",
  },
  {
    name: "author reopens a cancelled task at ready",
    from: "cancelled",
    to: "ready",
    actor: "author",
  },
];

const refusedTransitions: readonly (TransitionCase & {
  readonly reason: WorkTaskTransitionRejectionReason;
})[] = [
  {
    name: "same status is rejected",
    from: "ready",
    to: "ready",
    actor: "agent",
    reason: "same-status",
  },
  {
    name: "main cannot change ordinary progress",
    from: "ready",
    to: "review",
    actor: "main",
    reason: "actor-cannot-change-status",
  },
  {
    name: "blocked resumes through in progress",
    from: "blocked",
    to: "ready",
    actor: "author",
    reason: "invalid-transition",
  },
  {
    name: "agent cannot reopen a terminal task",
    from: "done",
    to: "ready",
    actor: "agent",
    reason: "terminal-author-only",
  },
  {
    name: "agent cannot reopen a cancelled task",
    from: "cancelled",
    to: "ready",
    actor: "agent",
    reason: "terminal-author-only",
  },
  {
    name: "main cannot reopen a done task",
    from: "done",
    to: "ready",
    actor: "main",
    reason: "terminal-author-only",
  },
  {
    name: "main cannot reopen a cancelled task",
    from: "cancelled",
    to: "ready",
    actor: "main",
    reason: "terminal-author-only",
  },
  {
    name: "agent cannot complete without evidence",
    from: "in_progress",
    to: "done",
    actor: "agent",
    reason: "evidence-required",
  },
  {
    name: "main cannot complete without evidence",
    from: "review",
    to: "done",
    actor: "main",
    reason: "evidence-required",
  },
  {
    name: "a failed write blocks completion of a task not marked as writing",
    from: "in_progress",
    to: "done",
    actor: "agent",
    evidence: unconfirmedWrite,
    reason: "write-not-confirmed",
  },
  {
    name: "author reopens terminal tasks only at ready",
    from: "done",
    to: "in_progress",
    actor: "author",
    reason: "invalid-transition",
  },
  {
    name: "agent cannot cancel a task expecting a write",
    from: "in_progress",
    to: "cancelled",
    actor: "agent",
    expectsWrite: true,
    reason: "agent-cannot-cancel-restricted-task",
  },
  {
    name: "agent cannot cancel a task with a criterion",
    from: "in_progress",
    to: "cancelled",
    actor: "agent",
    criterion: "At least one condition",
    reason: "agent-cannot-cancel-restricted-task",
  },
  {
    name: "an empty but present criterion still prevents agent cancellation",
    from: "in_progress",
    to: "cancelled",
    actor: "agent",
    criterion: "",
    reason: "agent-cannot-cancel-restricted-task",
  },
  {
    name: "main cannot cancel",
    from: "in_progress",
    to: "cancelled",
    actor: "main",
    reason: "main-cannot-cancel",
  },
  {
    name: "an expected write cannot complete without confirmation",
    from: "ready",
    to: "done",
    actor: "agent",
    expectsWrite: true,
    evidence: noEvidence,
    reason: "write-not-confirmed",
  },
  {
    name: "an unresolved proposal prevents completion without an expected write",
    from: "in_progress",
    to: "done",
    actor: "agent",
    evidence: unresolvedProposal,
    reason: "proposal-unresolved",
  },
  {
    name: "an unresolved proposal keeps mixed direct writes in review",
    from: "in_progress",
    to: "done",
    actor: "agent",
    evidence: confirmedWriteWithUnresolvedProposal,
    reason: "proposal-unresolved",
  },
  {
    name: "pending approval prevents completion without an expected write",
    from: "in_progress",
    to: "done",
    actor: "agent",
    evidence: { ...noEvidence, hasPendingApproval: true },
    reason: "approval-pending",
  },
  {
    name: "unknown outcome prevents completion without an expected write",
    from: "in_progress",
    to: "done",
    actor: "agent",
    evidence: { ...noEvidence, hasUnknownOutcome: true },
    reason: "unknown-outcome",
  },
  {
    name: "a pending approval prevents completion",
    from: "in_progress",
    to: "done",
    actor: "agent",
    expectsWrite: true,
    evidence: { ...confirmedWrite, hasPendingApproval: true },
    reason: "approval-pending",
  },
  {
    name: "an unknown outcome prevents completion",
    from: "in_progress",
    to: "done",
    actor: "agent",
    expectsWrite: true,
    evidence: { ...confirmedWrite, hasUnknownOutcome: true },
    reason: "unknown-outcome",
  },
  {
    name: "main cannot complete an applied proposal with pending approval",
    from: "review",
    to: "done",
    actor: "main",
    evidence: { ...appliedProposal, hasPendingApproval: true },
    reason: "approval-pending",
  },
  {
    name: "main cannot complete an applied proposal with unknown outcome",
    from: "review",
    to: "done",
    actor: "main",
    evidence: { ...appliedProposal, hasUnknownOutcome: true },
    reason: "unknown-outcome",
  },
  {
    name: "a proposed stage must be resolved before done",
    from: "in_progress",
    to: "done",
    actor: "agent",
    expectsWrite: true,
    evidence: unresolvedProposal,
    reason: "proposal-unresolved",
  },
  {
    name: "an agent cannot complete a partially applied proposal",
    from: "in_progress",
    to: "done",
    actor: "agent",
    expectsWrite: true,
    evidence: partiallyAppliedProposal,
    reason: "proposal-unresolved",
  },
  {
    name: "main cannot complete a partially applied proposal from review",
    from: "review",
    to: "done",
    actor: "main",
    expectsWrite: true,
    evidence: partiallyAppliedProposal,
    reason: "proposal-unresolved",
  },
  {
    name: "a rejected proposal alone cannot complete an expected-write task",
    from: "in_progress",
    to: "done",
    actor: "agent",
    expectsWrite: true,
    evidence: rejectedProposal,
    reason: "write-not-confirmed",
  },
  {
    name: "a rejected proposal alone cannot complete a no-write task",
    from: "review",
    to: "done",
    actor: "main",
    evidence: rejectedProposal,
    reason: "write-not-confirmed",
  },
  {
    name: "only main completes after stage application",
    from: "review",
    to: "done",
    actor: "agent",
    expectsWrite: true,
    evidence: appliedProposal,
    reason: "main-completion-only",
  },
  {
    name: "only agent completes after a confirmed direct write",
    from: "in_progress",
    to: "done",
    actor: "main",
    expectsWrite: true,
    evidence: confirmedWrite,
    reason: "agent-completion-only",
  },
  {
    name: "main cannot complete a direct-write-only task from review",
    from: "review",
    to: "done",
    actor: "main",
    expectsWrite: true,
    evidence: confirmedWrite,
    reason: "agent-completion-only",
  },
  ...(["ready", "in_progress", "blocked"] as const).map((from) => ({
    name: `main cannot complete from ${from}, even after stage application`,
    from,
    to: "done" as const,
    actor: "main" as const,
    evidence: appliedProposal,
    reason: "main-completion-only" as const,
  })),
];

describe("SessionTasks draft transitions", () => {
  it.each(allowedTransitions)(
    "allows: $name",
    ({ from, to, actor, expectsWrite, criterion, evidence }) => {
      expect(
        transitionWorkTask(
          {
            status: from,
            expectsWrite: expectsWrite ?? false,
            ...(criterion === undefined ? {} : { criterion }),
          },
          actor,
          to,
          evidence,
        ),
      ).toEqual({ allowed: true, status: to });
    },
  );

  it.each(refusedTransitions)(
    "refuses: $name",
    ({ from, to, actor, expectsWrite, criterion, evidence, reason }) => {
      expect(
        transitionWorkTask(
          {
            status: from,
            expectsWrite: expectsWrite ?? false,
            ...(criterion === undefined ? {} : { criterion }),
          },
          actor,
          to,
          evidence,
        ),
      ).toEqual({ allowed: false, reason });
    },
  );
});

const completionRules: readonly {
  readonly name: string;
  readonly task: { readonly expectsWrite: boolean };
  readonly evidence: WorkTaskCompletionEvidence;
  readonly expected: WorkTaskCompletionAssessment;
}[] = [
  {
    name: "pending approval prevents no-write completion without assigning a status",
    task: { expectsWrite: false },
    evidence: { ...noEvidence, hasPendingApproval: true },
    expected: { reason: "approval-pending" },
  },
  {
    name: "unknown outcome prevents no-write completion without assigning a status",
    task: { expectsWrite: false },
    evidence: { ...noEvidence, hasUnknownOutcome: true },
    expected: { reason: "unknown-outcome" },
  },
  {
    name: "an unresolved proposal prevents no-write completion",
    task: { expectsWrite: false },
    evidence: unresolvedProposal,
    expected: { status: "review", reason: "proposal-unresolved" },
  },
  {
    name: "a mixed direct write and unresolved proposal stays in review",
    task: { expectsWrite: false },
    evidence: confirmedWriteWithUnresolvedProposal,
    expected: { status: "review", reason: "proposal-unresolved" },
  },
  {
    name: "a partially applied proposal with unresolved rows stays in review",
    task: { expectsWrite: true },
    evidence: partiallyAppliedProposal,
    expected: { status: "review", reason: "proposal-unresolved" },
  },
  {
    name: "a confirmed write makes an expected-write task completable by agent",
    task: { expectsWrite: true },
    evidence: confirmedWrite,
    expected: { status: "done", actor: "agent", reason: "confirmed-write" },
  },
  {
    name: "an applied proposal is completed by main regardless of expectsWrite",
    task: { expectsWrite: false },
    evidence: appliedProposal,
    expected: { status: "done", actor: "main", reason: "stage-applied" },
  },
  {
    name: "a proposal that remains unresolved goes to review",
    task: { expectsWrite: true },
    evidence: unresolvedProposal,
    expected: { status: "review", reason: "proposal-unresolved" },
  },
  {
    name: "rejected proposals alone do not complete a no-write task",
    task: { expectsWrite: false },
    evidence: rejectedProposal,
    expected: { reason: "write-not-confirmed" },
  },
  {
    name: "an expected write without confirmation is refused without assigning a status",
    task: { expectsWrite: true },
    evidence: noEvidence,
    expected: { reason: "write-not-confirmed" },
  },
  {
    name: "pending approval prevents completion",
    task: { expectsWrite: true },
    evidence: { ...confirmedWrite, hasPendingApproval: true },
    expected: { reason: "approval-pending" },
  },
  {
    name: "unknown outcome prevents completion",
    task: { expectsWrite: true },
    evidence: { ...confirmedWrite, hasUnknownOutcome: true },
    expected: { reason: "unknown-outcome" },
  },
];

describe("SessionTasks completion rules", () => {
  it.each(completionRules)(
    "applies rule: $name",
    ({ task, evidence, expected }) => {
      expect(assessWorkTaskCompletion(task, evidence)).toEqual(expected);
    },
  );
});
