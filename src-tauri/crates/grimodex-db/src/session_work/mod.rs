//! Pure SessionTasks rules and their storage vocabulary.

mod rules;
#[cfg(test)]
mod tests;

pub use rules::{assess_completion, evidence_from_links, is_valid_effect_outcome, transition};

macro_rules! string_enum {
    ($name:ident { $($variant:ident => $value:literal),+ $(,)? }) => {
        #[derive(Clone, Copy, Debug, Eq, PartialEq)]
        pub enum $name {
            $($variant),+
        }

        impl $name {
            pub const fn as_str(self) -> &'static str {
                match self {
                    $(Self::$variant => $value),+
                }
            }

            pub fn parse(value: &str) -> Option<Self> {
                match value {
                    $($value => Some(Self::$variant),)+
                    _ => None,
                }
            }
        }
    };
}

string_enum!(WorkTaskStatus {
    Ready => "ready",
    InProgress => "in_progress",
    Blocked => "blocked",
    Review => "review",
    Done => "done",
    Cancelled => "cancelled",
});

string_enum!(TransitionActor {
    Agent => "agent",
    Author => "author",
    Main => "main",
});

string_enum!(LinkKind {
    AgentRun => "agent_run",
    AiAuditExecution => "ai_audit_execution",
    ChatMessage => "chat_message",
    ToolCall => "tool_call",
});

string_enum!(ToolEffect {
    Read => "read",
    Stage => "stage",
    Mutate => "mutate",
    Destructive => "destructive",
    Ui => "ui",
});

string_enum!(LinkOutcome {
    Pending => "pending",
    PendingApproval => "pending_approval",
    Confirmed => "confirmed",
    Rejected => "rejected",
    Failed => "failed",
    Unknown => "unknown",
    Proposed => "proposed",
    Applied => "applied",
});

/// Facts about task-linked calls used to assess completion.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct WorkTaskCompletionEvidence {
    pub has_attempted_write: bool,
    pub has_confirmed_write: bool,
    pub has_unresolved_proposal: bool,
    pub has_applied_proposal: bool,
    pub has_rejected_proposal: bool,
    pub has_pending_approval: bool,
    pub has_unknown_outcome: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WorkTaskCompletionAssessment {
    Done(WorkTaskCompletionReason),
    Review,
    /// The assessment assigns no task status.
    Blocked(WorkTaskCompletionBlockReason),
}

impl WorkTaskCompletionAssessment {
    pub const fn reason(self) -> &'static str {
        match self {
            Self::Done(reason) => reason.as_str(),
            Self::Review => WorkTaskTransitionRejectionReason::ProposalUnresolved.as_str(),
            Self::Blocked(reason) => reason.as_str(),
        }
    }
}

string_enum!(WorkTaskCompletionReason {
    NoWriteRequired => "no-write-required",
    ConfirmedWrite => "confirmed-write",
    StageApplied => "stage-applied",
});

impl WorkTaskCompletionReason {
    pub const fn actor(self) -> TransitionActor {
        match self {
            Self::NoWriteRequired | Self::ConfirmedWrite => TransitionActor::Agent,
            Self::StageApplied => TransitionActor::Main,
        }
    }
}

string_enum!(WorkTaskCompletionBlockReason {
    ApprovalPending => "approval-pending",
    UnknownOutcome => "unknown-outcome",
    WriteNotConfirmed => "write-not-confirmed",
});

string_enum!(WorkTaskTransitionRejectionReason {
    SameStatus => "same-status",
    InvalidTransition => "invalid-transition",
    TerminalAuthorOnly => "terminal-author-only",
    ActorCannotChangeStatus => "actor-cannot-change-status",
    AgentCannotCancelRestrictedTask => "agent-cannot-cancel-restricted-task",
    MainCannotCancel => "main-cannot-cancel",
    AgentCompletionOnly => "agent-completion-only",
    MainCompletionOnly => "main-completion-only",
    EvidenceRequired => "evidence-required",
    ApprovalPending => "approval-pending",
    UnknownOutcome => "unknown-outcome",
    WriteNotConfirmed => "write-not-confirmed",
    ProposalUnresolved => "proposal-unresolved",
});
