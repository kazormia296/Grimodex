//! Native-owned SessionTasks storage and rules.

mod command;
mod links;
mod read;
mod rules;
#[cfg(test)]
mod store_tests;
#[cfg(test)]
mod tests;
mod write;

pub use command::session_work_main;
pub(crate) use links::record_prose_outcome_in_tx;
pub use links::{main_complete_applied_proposal, main_record_task_link, LinkRecord};
pub use read::{
    list_project_plans, read_session_plan, SessionPlan, SessionTask, StoredLinkValue, TaskLink,
};
pub use rules::{assess_completion, evidence_from_links, is_valid_effect_outcome, transition};
pub(crate) use write::validate_id;
pub use write::{
    add_tasks, agent_raise_expects_write, agent_set_task_status, author_close_held_links,
    author_close_plan, author_delete_plan, author_delete_task, author_edit_task,
    author_set_task_status, reorder_tasks, NewTask,
};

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

string_enum!(PlanStatus {
    Active => "active",
    Closed => "closed",
});

string_enum!(DoneBy {
    Agent => "agent",
    Author => "author",
    Main => "main",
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
    Reverted => "reverted",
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

#[derive(Debug, thiserror::Error)]
pub enum SessionWorkError {
    #[error("{}", .0.as_str())]
    Transition(WorkTaskTransitionRejectionReason),
    #[error("not-found")]
    NotFound,
    #[error("version-conflict (current version: {current_version})")]
    VersionConflict { current_version: i64 },
    #[error("plan-closed")]
    PlanClosed,
    #[error("task-finished")]
    TaskFinished,
    #[error("limit")]
    Limit,
    #[error("invalid-input")]
    InvalidInput,
    #[error("conflict")]
    Conflict,
    #[error("unreflected-proposal")]
    UnreflectedProposal,
    #[error("receipt-missing")]
    ReceiptMissing,
    #[error(transparent)]
    Database(anyhow::Error),
}

impl From<rusqlite::Error> for SessionWorkError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(error.into())
    }
}

fn storage_error(error: anyhow::Error) -> SessionWorkError {
    error.downcast().unwrap_or_else(SessionWorkError::Database)
}

fn reject_nul(value: &str) -> Result<()> {
    if value.contains('\0') {
        return Err(SessionWorkError::InvalidInput);
    }
    Ok(())
}

type Result<T> = std::result::Result<T, SessionWorkError>;
