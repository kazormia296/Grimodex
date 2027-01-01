use super::{
    LinkKind, LinkOutcome, ToolEffect, TransitionActor, WorkTaskCompletionAssessment,
    WorkTaskCompletionBlockReason, WorkTaskCompletionEvidence, WorkTaskCompletionReason,
    WorkTaskStatus, WorkTaskTransitionRejectionReason,
};

pub fn assess_completion(
    expects_write: bool,
    evidence: WorkTaskCompletionEvidence,
) -> WorkTaskCompletionAssessment {
    use WorkTaskCompletionAssessment::{Blocked, Done, Review};
    use WorkTaskCompletionBlockReason::{ApprovalPending, UnknownOutcome, WriteNotConfirmed};
    use WorkTaskCompletionReason::{ConfirmedWrite, NoWriteRequired, StageApplied};

    if evidence.has_pending_approval {
        return Blocked(ApprovalPending);
    }
    if evidence.has_unknown_outcome {
        return Blocked(UnknownOutcome);
    }
    if evidence.has_unresolved_proposal {
        return Review;
    }
    if evidence.has_applied_proposal {
        return Done(StageApplied);
    }
    if evidence.has_rejected_proposal && !evidence.has_confirmed_write {
        return Blocked(WriteNotConfirmed);
    }
    if !expects_write && !evidence.has_attempted_write {
        return Done(NoWriteRequired);
    }
    if evidence.has_confirmed_write {
        return Done(ConfirmedWrite);
    }
    Blocked(WriteNotConfirmed)
}

pub fn transition(
    status: WorkTaskStatus,
    actor: TransitionActor,
    next: WorkTaskStatus,
    criterion: Option<&str>,
    expects_write: bool,
    evidence: Option<WorkTaskCompletionEvidence>,
) -> Result<WorkTaskStatus, WorkTaskTransitionRejectionReason> {
    use TransitionActor::{Agent, Author, Main};
    use WorkTaskStatus::{Blocked, Cancelled, Done, InProgress, Ready, Review};
    use WorkTaskTransitionRejectionReason::*;

    if status == next {
        return Err(SameStatus);
    }

    if matches!(status, Done | Cancelled) {
        return match actor {
            Author if next == Ready => Ok(next),
            Author => Err(InvalidTransition),
            Agent | Main => Err(TerminalAuthorOnly),
        };
    }

    if next == Cancelled {
        return match actor {
            Author => Ok(next),
            Agent if criterion.is_none() && !expects_write => Ok(next),
            Agent => Err(AgentCannotCancelRestrictedTask),
            Main => Err(MainCannotCancel),
        };
    }

    if next == Done {
        if actor == Author {
            return Ok(next);
        }
        let evidence = evidence.ok_or(EvidenceRequired)?;
        let completion_reason = match assess_completion(expects_write, evidence) {
            WorkTaskCompletionAssessment::Done(reason) => reason,
            WorkTaskCompletionAssessment::Review => return Err(ProposalUnresolved),
            WorkTaskCompletionAssessment::Blocked(reason) => {
                return Err(match reason {
                    WorkTaskCompletionBlockReason::ApprovalPending => ApprovalPending,
                    WorkTaskCompletionBlockReason::UnknownOutcome => UnknownOutcome,
                    WorkTaskCompletionBlockReason::WriteNotConfirmed => WriteNotConfirmed,
                });
            }
        };
        let completion_actor = completion_reason.actor();
        if completion_actor != actor {
            return Err(if completion_actor == Main {
                MainCompletionOnly
            } else {
                AgentCompletionOnly
            });
        }
        if actor == Main && status != Review {
            return Err(MainCompletionOnly);
        }
        return Ok(next);
    }

    if actor == Main {
        return Err(ActorCannotChangeStatus);
    }
    if matches!(
        (status, next),
        (Ready, InProgress | Blocked | Review)
            | (InProgress, Ready | Blocked | Review)
            | (Blocked | Review, InProgress)
    ) {
        return Ok(next);
    }
    Err(InvalidTransition)
}

/// Collects completion facts from (kind, effect, outcome) column values.
pub fn evidence_from_links(
    links: &[(&str, Option<&str>, Option<&str>)],
) -> WorkTaskCompletionEvidence {
    use LinkOutcome::*;
    use ToolEffect::*;

    let mut evidence = WorkTaskCompletionEvidence::default();
    for &(kind, effect, outcome) in links {
        let Some(kind) = LinkKind::parse(kind) else {
            evidence.has_attempted_write = true;
            evidence.has_unknown_outcome = true;
            continue;
        };
        let effect = match effect {
            None | Some("") if kind != LinkKind::ToolCall => continue,
            effect => effect.and_then(ToolEffect::parse),
        };
        let outcome = match outcome {
            None | Some("") => Some(Pending),
            Some(value) => LinkOutcome::parse(value),
        };

        match effect {
            Some(Read | Ui) => {}
            Some(Mutate | Destructive) => {
                evidence.has_attempted_write = true;
                match outcome {
                    Some(Confirmed) => evidence.has_confirmed_write = true,
                    Some(PendingApproval) => evidence.has_pending_approval = true,
                    Some(Rejected | Failed) => {}
                    _ => evidence.has_unknown_outcome = true,
                }
            }
            Some(Stage) => match outcome {
                Some(Proposed | Pending | Reverted) => evidence.has_unresolved_proposal = true,
                Some(PendingApproval) => evidence.has_pending_approval = true,
                Some(Applied) => evidence.has_applied_proposal = true,
                Some(Rejected | Failed) => evidence.has_rejected_proposal = true,
                _ => evidence.has_unknown_outcome = true,
            },
            None => {
                evidence.has_attempted_write = true;
                evidence.has_unknown_outcome = true;
            }
        }
    }
    evidence
}

pub fn is_valid_effect_outcome(effect: Option<&str>, outcome: Option<&str>) -> bool {
    use LinkOutcome::*;
    use ToolEffect::*;

    if outcome == Some(PendingAnswer.as_str()) {
        return effect == Some(Ui.as_str());
    }
    let effect = match effect {
        None | Some("") => return true,
        Some(value) => ToolEffect::parse(value),
    };
    let Some(effect) = effect else {
        return false;
    };
    let outcome = match outcome {
        None | Some("") => return true,
        Some(value) => LinkOutcome::parse(value),
    };

    match effect {
        Read | Ui => matches!(outcome, Some(Pending | Confirmed | Failed | Unknown)),
        Mutate | Destructive => matches!(
            outcome,
            Some(Pending | PendingApproval | Confirmed | Rejected | Failed | Unknown)
        ),
        Stage => matches!(
            outcome,
            Some(
                Pending
                    | PendingApproval
                    | Proposed
                    | Applied
                    | Reverted
                    | Rejected
                    | Failed
                    | Unknown
            )
        ),
    }
}
