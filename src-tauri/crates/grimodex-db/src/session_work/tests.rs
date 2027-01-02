use std::fmt::Write as _;

use sha2::{Digest, Sha256};

use super::{
    assess_completion, evidence_from_links, is_valid_effect_outcome, transition, LinkKind,
    LinkOutcome, ToolEffect, TransitionActor, WorkTaskCompletionAssessment as Assessment,
    WorkTaskCompletionBlockReason as BlockReason, WorkTaskCompletionEvidence as Evidence,
    WorkTaskCompletionReason as CompletionReason, WorkTaskStatus,
    WorkTaskTransitionRejectionReason as Rejection,
};
use TransitionActor::{Agent, Author, Main};
use WorkTaskStatus::{Blocked, Cancelled, Done, InProgress, Ready, Review};

const NO_EVIDENCE: Evidence = evidence_from_bits(0);
const ATTEMPTED: Evidence = Evidence {
    has_attempted_write: true,
    ..NO_EVIDENCE
};
const CONFIRMED: Evidence = Evidence {
    has_confirmed_write: true,
    ..ATTEMPTED
};
const UNRESOLVED: Evidence = Evidence {
    has_unresolved_proposal: true,
    ..NO_EVIDENCE
};
const CONFIRMED_AND_UNRESOLVED: Evidence = Evidence {
    has_unresolved_proposal: true,
    ..CONFIRMED
};
const APPLIED: Evidence = Evidence {
    has_applied_proposal: true,
    ..NO_EVIDENCE
};
const PARTIALLY_APPLIED: Evidence = Evidence {
    has_unresolved_proposal: true,
    ..APPLIED
};
const REJECTED: Evidence = Evidence {
    has_rejected_proposal: true,
    ..NO_EVIDENCE
};
const PENDING_APPROVAL: Evidence = Evidence {
    has_pending_approval: true,
    ..NO_EVIDENCE
};
const UNKNOWN: Evidence = Evidence {
    has_unknown_outcome: true,
    ..NO_EVIDENCE
};
const CONFIRMED_WITH_PENDING_APPROVAL: Evidence = Evidence {
    has_pending_approval: true,
    ..CONFIRMED
};
const CONFIRMED_WITH_UNKNOWN: Evidence = Evidence {
    has_unknown_outcome: true,
    ..CONFIRMED
};

#[test]
fn progress_and_reopening_transitions() {
    let cases = [
        (Ready, Agent, InProgress, Ok(InProgress)),
        (InProgress, Author, Ready, Ok(Ready)),
        (Ready, Agent, Blocked, Ok(Blocked)),
        (InProgress, Author, Review, Ok(Review)),
        (Blocked, Agent, InProgress, Ok(InProgress)),
        (Review, Author, InProgress, Ok(InProgress)),
        (Done, Author, Ready, Ok(Ready)),
        (Cancelled, Author, Ready, Ok(Ready)),
        (Ready, Agent, Ready, Err(Rejection::SameStatus)),
        (Ready, Main, Review, Err(Rejection::ActorCannotChangeStatus)),
        (Blocked, Author, Ready, Err(Rejection::InvalidTransition)),
        (Done, Agent, Ready, Err(Rejection::TerminalAuthorOnly)),
        (Cancelled, Agent, Ready, Err(Rejection::TerminalAuthorOnly)),
        (Done, Main, Ready, Err(Rejection::TerminalAuthorOnly)),
        (Cancelled, Main, Ready, Err(Rejection::TerminalAuthorOnly)),
        (Done, Author, InProgress, Err(Rejection::InvalidTransition)),
    ];
    for (status, actor, next, expected) in cases {
        assert_eq!(
            transition(status, actor, next, None, false, None),
            expected,
            "{status:?}, {actor:?}, {next:?}"
        );
    }
}

#[test]
fn cancellation_checks_actor_write_expectation_and_criterion_presence() {
    use Rejection::{AgentCannotCancelRestrictedTask, MainCannotCancel};

    let cases = [
        (Agent, None, false, Ok(Cancelled)),
        (Author, Some("Keep the ending"), true, Ok(Cancelled)),
        (Agent, None, true, Err(AgentCannotCancelRestrictedTask)),
        (
            Agent,
            Some("A condition"),
            false,
            Err(AgentCannotCancelRestrictedTask),
        ),
        (Agent, Some(""), false, Err(AgentCannotCancelRestrictedTask)),
        (Main, None, false, Err(MainCannotCancel)),
    ];
    for (actor, criterion, expects_write, expected) in cases {
        assert_eq!(
            transition(InProgress, actor, Cancelled, criterion, expects_write, None),
            expected,
            "{actor:?}, {criterion:?}, {expects_write}"
        );
    }
}

#[test]
fn completion_transitions() {
    use Rejection::*;

    let confirmed_with_rejected = Evidence {
        has_rejected_proposal: true,
        ..CONFIRMED
    };
    let attempted_with_approval = Evidence {
        has_pending_approval: true,
        ..ATTEMPTED
    };
    let applied_with_approval = Evidence {
        has_pending_approval: true,
        ..APPLIED
    };
    let applied_with_unknown = Evidence {
        has_unknown_outcome: true,
        ..APPLIED
    };

    let cases = [
        (Ready, Agent, false, Some(NO_EVIDENCE), Ok(Done)),
        (InProgress, Agent, true, Some(CONFIRMED), Ok(Done)),
        (
            InProgress,
            Agent,
            true,
            Some(confirmed_with_rejected),
            Ok(Done),
        ),
        (Review, Main, false, Some(APPLIED), Ok(Done)),
        (InProgress, Author, true, None, Ok(Done)),
        (
            InProgress,
            Author,
            true,
            Some(attempted_with_approval),
            Ok(Done),
        ),
        (InProgress, Agent, false, None, Err(EvidenceRequired)),
        (Review, Main, false, None, Err(EvidenceRequired)),
        (
            InProgress,
            Agent,
            false,
            Some(ATTEMPTED),
            Err(WriteNotConfirmed),
        ),
        (
            Ready,
            Agent,
            true,
            Some(NO_EVIDENCE),
            Err(WriteNotConfirmed),
        ),
        (
            InProgress,
            Agent,
            false,
            Some(UNRESOLVED),
            Err(ProposalUnresolved),
        ),
        (
            InProgress,
            Agent,
            false,
            Some(CONFIRMED_AND_UNRESOLVED),
            Err(ProposalUnresolved),
        ),
        (
            InProgress,
            Agent,
            false,
            Some(PENDING_APPROVAL),
            Err(ApprovalPending),
        ),
        (InProgress, Agent, false, Some(UNKNOWN), Err(UnknownOutcome)),
        (
            InProgress,
            Agent,
            true,
            Some(CONFIRMED_WITH_PENDING_APPROVAL),
            Err(ApprovalPending),
        ),
        (
            InProgress,
            Agent,
            true,
            Some(CONFIRMED_WITH_UNKNOWN),
            Err(UnknownOutcome),
        ),
        (
            Review,
            Main,
            false,
            Some(applied_with_approval),
            Err(ApprovalPending),
        ),
        (
            Review,
            Main,
            false,
            Some(applied_with_unknown),
            Err(UnknownOutcome),
        ),
        (
            InProgress,
            Agent,
            true,
            Some(UNRESOLVED),
            Err(ProposalUnresolved),
        ),
        (
            InProgress,
            Agent,
            true,
            Some(PARTIALLY_APPLIED),
            Err(ProposalUnresolved),
        ),
        (
            Review,
            Main,
            true,
            Some(PARTIALLY_APPLIED),
            Err(ProposalUnresolved),
        ),
        (
            InProgress,
            Agent,
            true,
            Some(REJECTED),
            Err(WriteNotConfirmed),
        ),
        (Review, Main, false, Some(REJECTED), Err(WriteNotConfirmed)),
        (Review, Agent, true, Some(APPLIED), Err(MainCompletionOnly)),
        (
            InProgress,
            Main,
            true,
            Some(CONFIRMED),
            Err(AgentCompletionOnly),
        ),
        (
            Review,
            Main,
            true,
            Some(CONFIRMED),
            Err(AgentCompletionOnly),
        ),
        (Ready, Main, false, Some(APPLIED), Err(MainCompletionOnly)),
        (
            InProgress,
            Main,
            false,
            Some(APPLIED),
            Err(MainCompletionOnly),
        ),
        (Blocked, Main, false, Some(APPLIED), Err(MainCompletionOnly)),
    ];
    for (status, actor, expects_write, evidence, expected) in cases {
        assert_eq!(
            transition(status, actor, Done, None, expects_write, evidence),
            expected,
            "{status:?}, {actor:?}, {expects_write}, {evidence:?}"
        );
    }
}

#[test]
fn completion_assessments() {
    use BlockReason::{ApprovalPending, UnknownOutcome, WriteNotConfirmed};
    use CompletionReason::{ConfirmedWrite, StageApplied};

    let cases = [
        (
            false,
            PENDING_APPROVAL,
            Assessment::Blocked(ApprovalPending),
        ),
        (false, UNKNOWN, Assessment::Blocked(UnknownOutcome)),
        (false, UNRESOLVED, Assessment::Review),
        (false, CONFIRMED_AND_UNRESOLVED, Assessment::Review),
        (true, PARTIALLY_APPLIED, Assessment::Review),
        (true, CONFIRMED, Assessment::Done(ConfirmedWrite)),
        (false, APPLIED, Assessment::Done(StageApplied)),
        (true, UNRESOLVED, Assessment::Review),
        (false, REJECTED, Assessment::Blocked(WriteNotConfirmed)),
        (true, NO_EVIDENCE, Assessment::Blocked(WriteNotConfirmed)),
        (
            true,
            CONFIRMED_WITH_PENDING_APPROVAL,
            Assessment::Blocked(ApprovalPending),
        ),
        (
            true,
            CONFIRMED_WITH_UNKNOWN,
            Assessment::Blocked(UnknownOutcome),
        ),
    ];
    for (expects_write, evidence, expected) in cases {
        assert_eq!(
            assess_completion(expects_write, evidence),
            expected,
            "{expects_write}, {evidence:?}"
        );
    }
}

#[test]
fn evidence_from_individual_links() {
    let attempted_pending_approval = Evidence {
        has_pending_approval: true,
        ..ATTEMPTED
    };
    let attempted_unknown = Evidence {
        has_unknown_outcome: true,
        ..ATTEMPTED
    };
    let writes = [
        (Some("confirmed"), CONFIRMED),
        (Some("pending_approval"), attempted_pending_approval),
        (Some("rejected"), ATTEMPTED),
        (Some("failed"), ATTEMPTED),
        (Some("pending"), attempted_unknown),
        (Some("unknown"), attempted_unknown),
        (Some(""), attempted_unknown),
        (None, attempted_unknown),
        (Some("future_outcome"), attempted_unknown),
        (Some("proposed"), attempted_unknown),
        (Some("applied"), attempted_unknown),
    ];
    for effect in ["mutate", "destructive"] {
        for (outcome, expected) in writes {
            assert_eq!(
                evidence_from_links(&[("tool_call", Some(effect), outcome)]),
                expected,
                "{effect}, {outcome:?}"
            );
        }
    }
    let stages = [
        (Some("proposed"), UNRESOLVED),
        (Some("pending"), UNRESOLVED),
        (Some(""), UNRESOLVED),
        (None, UNRESOLVED),
        (Some("pending_approval"), PENDING_APPROVAL),
        (Some("applied"), APPLIED),
        (Some("rejected"), REJECTED),
        (Some("failed"), REJECTED),
        (Some("unknown"), UNKNOWN),
        (Some("future_outcome"), UNKNOWN),
        (Some("confirmed"), UNKNOWN),
    ];
    for (outcome, expected) in stages {
        assert_eq!(
            evidence_from_links(&[("tool_call", Some("stage"), outcome)]),
            expected,
            "{outcome:?}"
        );
    }

    let other_links = [
        (("agent_run", None, Some("unknown")), NO_EVIDENCE),
        (
            ("ai_audit_execution", Some(""), Some("failed")),
            NO_EVIDENCE,
        ),
        (("chat_message", None, Some("future_outcome")), NO_EVIDENCE),
        (
            ("tool_call", Some("read"), Some("future_outcome")),
            NO_EVIDENCE,
        ),
        (("tool_call", Some("ui"), Some("unknown")), NO_EVIDENCE),
        (("tool_call", Some("ui"), Some("failed")), NO_EVIDENCE),
        (
            ("tool_call", Some("ui"), Some("pending_answer")),
            NO_EVIDENCE,
        ),
        (
            ("ai_audit_execution", Some("mutate"), Some("confirmed")),
            CONFIRMED,
        ),
        (("tool_call", None, Some("confirmed")), attempted_unknown),
        (("tool_call", Some(""), None), attempted_unknown),
        (
            ("chat_message", Some("future_effect"), Some("confirmed")),
            attempted_unknown,
        ),
        (
            ("future_kind", Some("read"), Some("confirmed")),
            attempted_unknown,
        ),
        (("future_kind", None, None), attempted_unknown),
    ];
    for (link, expected) in other_links {
        assert_eq!(evidence_from_links(&[link]), expected, "{link:?}");
    }
}

#[test]
fn evidence_accumulates_across_links() {
    let mut links = [
        ("tool_call", Some("stage"), Some("proposed")),
        ("tool_call", Some("stage"), Some("applied")),
        ("tool_call", Some("stage"), Some("failed")),
        ("tool_call", Some("mutate"), Some("confirmed")),
        ("tool_call", Some("destructive"), Some("pending_approval")),
        ("tool_call", Some("mutate"), Some("unknown")),
        ("tool_call", Some("read"), Some("confirmed")),
    ];
    assert_eq!(evidence_from_links(&[]), NO_EVIDENCE);
    assert_eq!(evidence_from_links(&links), evidence_from_bits(127));
    links.reverse();
    assert_eq!(evidence_from_links(&links), evidence_from_bits(127));
}

#[test]
fn effect_outcome_pairs() {
    let outcomes = [
        None,
        Some(""),
        Some("pending"),
        Some("pending_approval"),
        Some("confirmed"),
        Some("rejected"),
        Some("failed"),
        Some("unknown"),
        Some("proposed"),
        Some("applied"),
        Some("future_outcome"),
    ];
    let read_or_ui = [
        None,
        Some(""),
        Some("pending"),
        Some("confirmed"),
        Some("failed"),
        Some("unknown"),
    ];
    let writes = [
        None,
        Some(""),
        Some("pending"),
        Some("pending_approval"),
        Some("confirmed"),
        Some("rejected"),
        Some("failed"),
        Some("unknown"),
    ];
    let stages = [
        None,
        Some(""),
        Some("pending"),
        Some("pending_approval"),
        Some("proposed"),
        Some("applied"),
        Some("rejected"),
        Some("failed"),
        Some("unknown"),
    ];
    let pairs: [(_, &[_]); 8] = [
        (None, &outcomes),
        (Some(""), &outcomes),
        (Some("read"), &read_or_ui),
        (Some("ui"), &read_or_ui),
        (Some("mutate"), &writes),
        (Some("destructive"), &writes),
        (Some("stage"), &stages),
        (Some("future_effect"), &[]),
    ];
    for (effect, valid) in pairs {
        assert_eq!(
            is_valid_effect_outcome(effect, Some("pending_answer")),
            effect == Some("ui"),
            "{effect:?}"
        );
        for outcome in outcomes {
            assert_eq!(
                is_valid_effect_outcome(effect, outcome),
                valid.contains(&outcome),
                "{effect:?}, {outcome:?}"
            );
        }
    }
}

#[test]
fn storage_strings_round_trip() {
    macro_rules! check_strings {
        ($kind:ident, $($variant:ident => $value:literal),+ $(,)?) => {
            $(
                assert_eq!($kind::$variant.as_str(), $value);
                assert_eq!($kind::parse($value), Some($kind::$variant));
            )+
            assert_eq!($kind::parse(""), None);
            assert_eq!($kind::parse("unrecognized"), None);
        };
    }
    check_strings!(WorkTaskStatus,
        Ready => "ready", InProgress => "in_progress", Blocked => "blocked",
        Review => "review", Done => "done", Cancelled => "cancelled",
    );
    check_strings!(TransitionActor, Agent => "agent", Author => "author", Main => "main");
    check_strings!(LinkKind,
        AgentRun => "agent_run", AiAuditExecution => "ai_audit_execution",
        ChatMessage => "chat_message", ToolCall => "tool_call",
    );
    check_strings!(ToolEffect,
        Read => "read", Stage => "stage", Mutate => "mutate", Destructive => "destructive",
        Ui => "ui",
    );
    check_strings!(LinkOutcome,
        Pending => "pending", PendingApproval => "pending_approval", Confirmed => "confirmed",
        Rejected => "rejected", Failed => "failed", Unknown => "unknown", Proposed => "proposed",
        Applied => "applied", Reverted => "reverted", PendingAnswer => "pending_answer",
    );
}

const fn evidence_from_bits(bits: u8) -> Evidence {
    Evidence {
        has_attempted_write: bits & 64 != 0,
        has_confirmed_write: bits & 32 != 0,
        has_unresolved_proposal: bits & 16 != 0,
        has_applied_proposal: bits & 8 != 0,
        has_rejected_proposal: bits & 4 != 0,
        has_pending_approval: bits & 2 != 0,
        has_unknown_outcome: bits & 1 != 0,
    }
}

#[test]
fn matches_typescript_rule_matrix() {
    const TS_SHA256: &str = "9d7fc4d088031647afa7edd691ff219d212d19dad2dcd109917c897b9e32ae0c";
    const STATUSES: [WorkTaskStatus; 6] = [Ready, InProgress, Blocked, Review, Done, Cancelled];
    const ACTORS: [TransitionActor; 3] = [Agent, Author, Main];

    let mut output = String::new();
    for status in STATUSES {
        for actor in ACTORS {
            for next in STATUSES {
                for c in [0, 1] {
                    for w in [0, 1] {
                        for bits in 0..=127 {
                            let result = transition(
                                status,
                                actor,
                                next,
                                (c == 1).then_some("criterion"),
                                w == 1,
                                Some(evidence_from_bits(bits)),
                            );
                            let (decision, value) = match result {
                                Ok(status) => ("allowed", status.as_str()),
                                Err(reason) => ("rejected", reason.as_str()),
                            };
                            writeln!(
                                output,
                                "t,{},{},{},{c},{w},{bits:07b}={decision}:{value}",
                                status.as_str(),
                                actor.as_str(),
                                next.as_str()
                            )
                            .unwrap();
                        }
                    }
                }
            }
        }
    }
    for w in [0, 1] {
        for bits in 0..=127 {
            let assessment = assess_completion(w == 1, evidence_from_bits(bits));
            let (status, actor) = match assessment {
                Assessment::Done(reason) => (Done.as_str(), reason.actor().as_str()),
                Assessment::Review => (Review.as_str(), "-"),
                Assessment::Blocked(_) => ("-", "-"),
            };
            writeln!(
                output,
                "a,{w},{bits:07b}={status},{actor},{}",
                assessment.reason()
            )
            .unwrap();
        }
    }

    assert_eq!(output.lines().count(), 55_552);
    assert_eq!(hex::encode(Sha256::digest(output.as_bytes())), TS_SHA256);
}
