//! Native-owned durable AgentRun operations. No renderer SQL is accepted here.

use std::collections::{BTreeMap, HashSet};
use std::fs::{File, OpenOptions, TryLockError};
use std::path::Path;

use anyhow::{ensure, Context, Result};
use rusqlite::{
    named_params, params, Connection, OptionalExtension, Transaction, TransactionBehavior,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::idempotency::{
    insert_idempotent_response, load_idempotent_response, payload_fingerprint, IdempotencyRequest,
};
use crate::Database;

mod commit_evidence;
mod mastra_steps;
mod message_cleanup;
pub use commit_evidence::{read_tool_commit_evidence, ToolCommitEvidence};
#[cfg(any(test, feature = "native-current-human-capture"))]
pub(crate) use mastra_steps::{allows_new_message, record_written_message};
pub use mastra_steps::{
    close_mastra_step, fill_mastra_step, open_mastra_step, persist_mastra_step, read_mastra_step,
    read_open_mastra_step, MastraStepCall, MastraStepFill, MastraStepOpen, MastraStepRead,
    MastraStepReceipt, MastraStepWrite,
};
pub(crate) use message_cleanup::{cleanup_failure_kind, retry_discarded};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ActiveStatus {
    Running,
    WaitingUser,
    WaitingApproval,
}

impl ActiveStatus {
    fn sql(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::WaitingUser => "waiting_user",
            Self::WaitingApproval => "waiting_approval",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TerminalOutcome {
    Completed,
    LimitTokens,
    OutputTruncated,
    ContextWindowExceeded,
    ProviderError,
    RecordFailed,
    Timeout,
    UserStop,
    PolicyRevoked,
    LicenseRestricted,
    PermissionDenied,
    AuthorityLost,
    ResumeUnsupported,
    DiscardedByAuthor,
    SupersededByNewTurn,
}

impl TerminalOutcome {
    fn sql(self) -> (&'static str, &'static str) {
        match self {
            Self::Completed => ("completed", "completed"),
            Self::LimitTokens => ("completed", "limit_tokens"),
            Self::OutputTruncated => ("completed", "output_truncated"),
            Self::ContextWindowExceeded => ("completed", "context_window_exceeded"),
            Self::ProviderError => ("failed", "provider_error"),
            Self::RecordFailed => ("failed", "record_failed"),
            Self::Timeout => ("failed", "timeout"),
            Self::UserStop => ("cancelled", "user_stop"),
            Self::PolicyRevoked => ("cancelled", "policy_revoked"),
            Self::LicenseRestricted => ("cancelled", "license_restricted"),
            Self::PermissionDenied => ("cancelled", "permission_denied"),
            Self::AuthorityLost => ("cancelled", "authority_lost"),
            Self::ResumeUnsupported => ("cancelled", "resume_unsupported"),
            Self::DiscardedByAuthor => ("discarded", "discarded_by_author"),
            Self::SupersededByNewTurn => ("discarded", "superseded_by_new_turn"),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum InterruptReason {
    AppShutdown,
    RendererLost,
    WorkspaceSwitched,
    ProfileSwitched,
    QuestionTimeout,
    ApprovalTimeout,
}

impl InterruptReason {
    fn sql(self) -> &'static str {
        match self {
            Self::AppShutdown => "app_shutdown",
            Self::RendererLost => "renderer_lost",
            Self::WorkspaceSwitched => "workspace_switched",
            Self::ProfileSwitched => "profile_switched",
            Self::QuestionTimeout => "question_timeout",
            Self::ApprovalTimeout => "approval_timeout",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NotResumableReason {
    CheckpointWriteFailed,
    LedgerWriteFailed,
    HiddenSourceRead,
    RouteUnsupported,
}

impl NotResumableReason {
    fn sql(self) -> &'static str {
        match self {
            Self::CheckpointWriteFailed => "checkpoint_write_failed",
            Self::LedgerWriteFailed => "ledger_write_failed",
            Self::HiddenSourceRead => "hidden_source_read",
            Self::RouteUnsupported => "route_unsupported",
        }
    }
}

#[derive(Debug, Deserialize, Serialize, Eq, PartialEq)]
pub struct RunState {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub message_cleanup_incomplete: bool,
    pub run_id: String,
    pub version: i64,
    pub status: String,
}

impl RunState {
    fn new(run_id: &str, version: i64, status: &str) -> Self {
        Self {
            run_id: run_id.into(),
            version,
            status: status.into(),
            message_cleanup_incomplete: false,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RunRoute {
    Legacy,
    Mastra,
    Cli,
    CodexApp,
}

impl RunRoute {
    fn sql(self) -> &'static str {
        match self {
            Self::Legacy => "legacy",
            Self::Mastra => "mastra",
            Self::Cli => "cli",
            Self::CodexApp => "codex_app",
        }
    }
}

pub struct RunStart<'a> {
    pub run_id: &'a str,
    pub project_id: &'a str,
    pub chat_session_id: &'a str,
    pub turn_id: &'a str,
    pub route: RunRoute,
    pub mastra_memory_turn: bool,
    pub origin_user_message_id: &'a str,
    pub origin_assistant_message_id: Option<&'a str>,
    pub model_provider_id: &'a str,
    pub model_id: &'a str,
    pub endpoint_hash: &'a str,
    pub execution_owner: &'a str,
}

// DR-A3-8 keeps normal Mastra admission and claims closed while the same-Run
// journey is being proved. Only a Rust unit test can admit its specific M run.
enum ResumeRoutes {
    Released,
    #[cfg(test)]
    SyntheticMemoryRun(String),
}

impl ResumeRoutes {
    fn allows(&self, _run_id: &str, route: &str, _memory_turn: bool) -> bool {
        match self {
            Self::Released => route != RunRoute::Mastra.sql(),
            #[cfg(test)]
            Self::SyntheticMemoryRun(id) => {
                route == RunRoute::Mastra.sql() && _memory_turn && id == _run_id
            }
        }
    }
}

fn insert_run(tx: &Transaction<'_>, run: &RunStart<'_>, routes: &ResumeRoutes) -> Result<()> {
    ensure!(
        run.origin_assistant_message_id != Some(""),
        "AGENT_RUN_ASSISTANT_MESSAGE_ID_INVALID"
    );
    let belongs: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM chat_sessions WHERE id = ?1 AND project_id = ?2)",
        params![run.chat_session_id, run.project_id],
        |row| row.get(0),
    )?;
    ensure!(belongs, "AGENT_RUN_SESSION_PROJECT_MISMATCH");
    let reason = (!routes.allows(run.run_id, run.route.sql(), run.mastra_memory_turn))
        .then_some(NotResumableReason::RouteUnsupported.sql());
    tx.execute(
        "INSERT INTO agent_runs
            (run_id,root_run_id,project_id,chat_session_id,turn_id,route,
             origin_user_message_id,origin_assistant_message_id,model_provider_id,model_id,
             endpoint_hash,execution_owner,status,resumable,not_resumable_reason,mastra_memory_turn)
         VALUES (?1,?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,'running',?12,?13,?14)",
        params![
            run.run_id,
            run.project_id,
            run.chat_session_id,
            run.turn_id,
            run.route.sql(),
            run.origin_user_message_id,
            run.origin_assistant_message_id,
            run.model_provider_id,
            run.model_id,
            run.endpoint_hash,
            run.execution_owner,
            reason.is_none(),
            reason,
            run.mastra_memory_turn
        ],
    )?;
    Ok(())
}

pub(crate) const UNFINISHED_RUN_EXISTS_SQL: &str =
    "SELECT EXISTS(SELECT 1 FROM agent_runs WHERE chat_session_id=?1
      AND status IN ('running','waiting_user','waiting_approval','finalizing','interrupted'))";

pub fn start_run(db: &Database, run: &RunStart<'_>) -> Result<RunState> {
    start_run_with_routes(db, run, &ResumeRoutes::Released)
}

fn start_run_with_routes(
    db: &Database,
    run: &RunStart<'_>,
    routes: &ResumeRoutes,
) -> Result<RunState> {
    immediate(db, |tx| start_run_in_tx(tx, run, routes))
}

pub fn start_run_with_checkpoint(
    db: &Database,
    run: &RunStart<'_>,
    checkpoint: &Value,
    digest: &str,
) -> Result<RunState> {
    start_checkpoint_with_routes(db, run, checkpoint, digest, &ResumeRoutes::Released)
}

fn start_checkpoint_with_routes(
    db: &Database,
    run: &RunStart<'_>,
    checkpoint: &Value,
    digest: &str,
    routes: &ResumeRoutes,
) -> Result<RunState> {
    immediate(db, |tx| {
        if run.mastra_memory_turn {
            let write = mastra_steps::prepare_origin(run, checkpoint, digest)?;
            let state = start_run_in_tx(tx, run, routes)?;
            write(tx)?;
            return Ok(state);
        }
        // 新形式の起点を通常の checkpoint として段 1 に保存させない。
        ensure!(
            checkpoint["format"] != mastra_steps::FORMAT,
            "AGENT_RUN_CHECKPOINT_INVALID"
        );
        let write =
            prepare_checkpoint_write(run.run_id, run.execution_owner, 1, checkpoint, digest)?;
        let state = start_run_in_tx(tx, run, routes)?;
        write(tx)?;
        Ok(state)
    })
}

fn start_run_in_tx(
    tx: &Transaction<'_>,
    run: &RunStart<'_>,
    routes: &ResumeRoutes,
) -> Result<RunState> {
    let unfinished: bool =
        tx.query_row(UNFINISHED_RUN_EXISTS_SQL, [run.chat_session_id], |row| {
            row.get(0)
        })?;
    ensure!(!unfinished, "AGENT_RUN_UNFINISHED_SESSION_EXISTS");
    insert_run(tx, run, routes)?;
    Ok(RunState::new(run.run_id, 0, "running"))
}

fn immediate<T>(db: &Database, write: impl FnOnce(&Transaction<'_>) -> Result<T>) -> Result<T> {
    db.with_conn_mut(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let result = write(&tx)?;
        tx.commit()?;
        Ok(result)
    })
}

fn read_owned_state(conn: &Connection, run_id: &str) -> Result<Option<(String, RunState)>> {
    Ok(conn
        .query_row(
            "SELECT execution_owner,version,status FROM agent_runs WHERE run_id=?1",
            [run_id],
            |row| {
                Ok((
                    row.get(0)?,
                    RunState {
                        message_cleanup_incomplete: false,
                        run_id: run_id.into(),
                        version: row.get(1)?,
                        status: row.get(2)?,
                    },
                ))
            },
        )
        .optional()?)
}

fn is_terminal_status(status: &str) -> bool {
    matches!(status, "completed" | "failed" | "cancelled" | "discarded")
}

fn require_nonterminal_state(conn: &Connection, run_id: &str, owner: &str) -> Result<RunState> {
    let (actual_owner, state) = read_owned_state(conn, run_id)?.context("AGENT_RUN_NOT_FOUND")?;
    ensure!(actual_owner == owner, "AGENT_RUN_OWNER_MISMATCH");
    ensure!(!is_terminal_status(&state.status), "AGENT_RUN_TERMINAL");
    Ok(state)
}

fn require_match<T>(conn: &Connection, run_id: &str, owner: &str, matched: Option<T>) -> Result<T> {
    if let Some(value) = matched {
        return Ok(value);
    }
    require_nonterminal_state(conn, run_id, owner)?;
    anyhow::bail!("AGENT_RUN_VERSION_OR_STATUS_MISMATCH");
}

fn require_cas(conn: &Connection, run_id: &str, owner: &str, changed: usize) -> Result<()> {
    require_match(conn, run_id, owner, (changed == 1).then_some(()))
}

pub(crate) const CLEAR_TERMINAL_INTERACTIONS_SQL: &str =
    "UPDATE agent_run_interactions SET request='',resolution='',target_basis=NULL,
            version=version+CASE WHEN status='pending' THEN 1 ELSE 0 END,
            status=CASE WHEN status='pending' THEN 'cancelled' ELSE status END
      WHERE run_id=?1";

fn clear_terminal_payloads(tx: &Transaction<'_>, run_id: &str) -> Result<()> {
    tx.execute(CLEAR_TERMINAL_INTERACTIONS_SQL, [run_id])?;
    mastra_steps::digest_finished_steps(tx, run_id)
}

pub fn interrupt_run(
    db: &Database,
    run_id: &str,
    owner: &str,
    expected: ActiveStatus,
    version: i64,
    reason: InterruptReason,
) -> Result<RunState> {
    immediate(db, |tx| {
        let state = interrupt_in_tx(tx, run_id, owner, expected.sql(), version, reason)?;
        if expected == ActiveStatus::Running && reason == InterruptReason::AppShutdown {
            close_unresumable_approvals(tx, owner, Some(run_id))?;
        }
        Ok(state)
    })
}

fn interrupt_in_tx(
    tx: &Transaction<'_>,
    run_id: &str,
    owner: &str,
    expected: &str,
    version: i64,
    reason: InterruptReason,
) -> Result<RunState> {
    require_cas(
        tx,
        run_id,
        owner,
        tx.execute(
            "UPDATE agent_runs SET status='interrupted',interrupt_reason=?1,
                version=version+1,activity_at=datetime('now'),updated_at=datetime('now')
          WHERE run_id=?2 AND execution_owner=?3 AND status=?4 AND version=?5",
            params![reason.sql(), run_id, owner, expected, version],
        )?,
    )?;
    Ok(RunState::new(run_id, version + 1, "interrupted"))
}

pub fn begin_finalizing(
    db: &Database,
    run_id: &str,
    owner: &str,
    expected: ActiveStatus,
    version: i64,
    target: TerminalOutcome,
    assistant_message_id: &str,
) -> Result<RunState> {
    let (status, reason) = target.sql();
    ensure!(status != "discarded", "AGENT_RUN_INVALID_FINALIZING_TARGET");
    immediate(db, |tx| {
        let origin_id = tx
            .query_row(
                "SELECT origin_assistant_message_id FROM agent_runs
                  WHERE run_id=?1 AND execution_owner=?2 AND status=?3 AND version=?4",
                params![run_id, owner, expected.sql(), version],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()?;
        let origin_id = require_match(tx, run_id, owner, origin_id)?;
        ensure!(
            origin_id
                .as_deref()
                .is_none_or(|id| id == assistant_message_id),
            "AGENT_RUN_ASSISTANT_MESSAGE_ID_MISMATCH"
        );
        tx.execute(
            "UPDATE agent_runs SET status='finalizing',finalizing_target_status=?1,
                finalizing_target_reason=?2,origin_assistant_message_id=COALESCE(origin_assistant_message_id,?3),
                version=version+1,activity_at=datetime('now'),updated_at=datetime('now')
              WHERE run_id=?4",
            params![status, reason, assistant_message_id, run_id],
        )?;
        Ok(RunState::new(run_id, version + 1, "finalizing"))
    })
}

#[derive(Debug, Eq, PartialEq)]
pub struct FinalizingRun {
    pub run_id: String,
    pub execution_owner: String,
    pub target_status: String,
    pub target_reason: String,
    pub origin_user_message_id: String,
    pub origin_assistant_message_id: String,
    pub version: i64,
}

impl FinalizingRun {
    fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            run_id: row.get(0)?,
            execution_owner: row.get(1)?,
            target_status: row.get(2)?,
            target_reason: row.get(3)?,
            origin_user_message_id: row.get(4)?,
            origin_assistant_message_id: row.get(5)?,
            version: row.get(6)?,
        })
    }
}

pub fn get_finalizing(db: &Database, run_id: &str, owner: &str) -> Result<Option<FinalizingRun>> {
    db.with_conn(|conn| {
        Ok(conn
            .query_row(
                "SELECT run_id,execution_owner,finalizing_target_status,finalizing_target_reason,
                    origin_user_message_id,origin_assistant_message_id,version
               FROM agent_runs WHERE run_id=?1 AND execution_owner=?2 AND status='finalizing'",
                params![run_id, owner],
                FinalizingRun::from_row,
            )
            .optional()?)
    })
}

/// status='pending' は部分索引を使えるよう literal で書く。
pub(crate) const OWNERS_TO_RECOVER_SQL: &str = "SELECT execution_owner FROM agent_runs
      WHERE status IN ('running','waiting_user','waiting_approval','finalizing')
     UNION
     SELECT r.execution_owner
       FROM agent_run_interactions i JOIN agent_runs r ON r.run_id=i.run_id
      WHERE i.status='pending' AND i.kind='approval' AND i.resolution IS NULL
        AND r.status='interrupted'
     ORDER BY execution_owner";

/// 進行中の回を持つ owner と、中断した回に承認待ちが残る owner。
pub fn list_owners_to_recover(db: &Database) -> Result<Vec<String>> {
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(OWNERS_TO_RECOVER_SQL)?;
        let rows = stmt.query_map([], |row| row.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    })
}

pub fn list_finalizing(db: &Database) -> Result<Vec<FinalizingRun>> {
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT run_id,execution_owner,finalizing_target_status,finalizing_target_reason,
                origin_user_message_id,origin_assistant_message_id,version
               FROM agent_runs WHERE status='finalizing' ORDER BY run_id",
        )?;
        let rows = stmt.query_map([], FinalizingRun::from_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    })
}

#[derive(Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunStatus {
    pub run_id: String,
    pub project_id: String,
    pub chat_session_id: String,
    #[serde(skip_serializing)]
    pub execution_owner: String,
    pub status: String,
    pub version: i64,
    pub resumable: bool,
    pub terminal_reason: Option<String>,
    pub interrupt_reason: Option<String>,
    pub not_resumable_reason: Option<String>,
    pub resume_block_detail: Option<String>,
    pub finalizing_target_reason: Option<String>,
}

impl RunStatus {
    fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        let resumable: bool = row.get(6)?;
        // Older workspaces could store a Mastra run with the schema default, resumable=1.
        let unsupported = resumable && row.get::<_, String>(12)? == RunRoute::Mastra.sql();
        Ok(Self {
            run_id: row.get(0)?,
            project_id: row.get(1)?,
            chat_session_id: row.get(2)?,
            execution_owner: row.get(3)?,
            status: row.get(4)?,
            version: row.get(5)?,
            resumable: resumable && !unsupported,
            terminal_reason: row.get(7)?,
            interrupt_reason: row.get(8)?,
            not_resumable_reason: if unsupported {
                Some(NotResumableReason::RouteUnsupported.sql().into())
            } else {
                row.get(9)?
            },
            resume_block_detail: row.get(10)?,
            finalizing_target_reason: row.get(11)?,
        })
    }
}

pub fn get_run_status(db: &Database, run_id: &str) -> Result<Option<RunStatus>> {
    db.with_conn(|conn| {
        Ok(conn
            .query_row(
                "SELECT run_id,project_id,chat_session_id,execution_owner,status,version,resumable,
                    terminal_reason,interrupt_reason,not_resumable_reason,resume_block_detail,
                    finalizing_target_reason,route
                   FROM agent_runs WHERE run_id=?1",
                [run_id],
                RunStatus::from_row,
            )
            .optional()?)
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PendingInteractionView {
    kind: String,
    interaction_id: String,
    version: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunView {
    #[serde(flatten)]
    run: RunStatus,
    owned_by_caller: bool,
    turn_id: String,
    route: String,
    mastra_memory_turn: bool,
    origin_user_message_id: String,
    origin_assistant_message_id: Option<String>,
    model_provider_id: String,
    model_id: String,
    endpoint_hash: String,
    activity_at: String,
    created_at: String,
    finalizing_target_status: Option<String>,
    checkpoint_step: i64,
    checkpoint_bytes: i64,
    ledger_entry_count: i64,
    pending: Option<PendingInteractionView>,
}

pub fn get_run_view(db: &Database, run_id: &str, caller: Option<&str>) -> Result<Option<RunView>> {
    db.with_conn(|conn| {
        Ok(conn
            .query_row(
                "SELECT r.run_id,r.project_id,r.chat_session_id,r.execution_owner,r.status,
                        r.version,r.resumable,r.terminal_reason,r.interrupt_reason,
                        r.not_resumable_reason,r.resume_block_detail,r.finalizing_target_reason,
                        r.route,r.turn_id,r.mastra_memory_turn,r.origin_user_message_id,
                        r.origin_assistant_message_id,r.model_provider_id,r.model_id,r.endpoint_hash,
                        r.activity_at,r.created_at,r.finalizing_target_status,r.checkpoint_step,
                        COALESCE(length(CAST(r.checkpoint AS BLOB)),0),
                        json_array_length(r.tool_call_ledger),i.interaction_id,i.kind,i.version
                   FROM agent_runs r LEFT JOIN agent_run_interactions i
                     ON i.run_id=r.run_id AND i.root_run_id=r.root_run_id AND i.status='pending'
                  WHERE r.run_id=?1",
                [run_id],
                |row| {
                    let run = RunStatus::from_row(row)?;
                    let owned_by_caller = caller == Some(run.execution_owner.as_str());
                    let pending = match row.get::<_, Option<String>>(26)? {
                        Some(interaction_id) => Some(PendingInteractionView {
                            kind: row.get(27)?,
                            interaction_id,
                            version: row.get(28)?,
                        }),
                        None => None,
                    };
                    Ok(RunView {
                        run,
                        owned_by_caller,
                        turn_id: row.get(13)?,
                        route: row.get(12)?,
                        mastra_memory_turn: row.get(14)?,
                        origin_user_message_id: row.get(15)?,
                        origin_assistant_message_id: row.get(16)?,
                        model_provider_id: row.get(17)?,
                        model_id: row.get(18)?,
                        endpoint_hash: row.get(19)?,
                        activity_at: row.get(20)?,
                        created_at: row.get(21)?,
                        finalizing_target_status: row.get(22)?,
                        checkpoint_step: row.get(23)?,
                        checkpoint_bytes: row.get(24)?,
                        ledger_entry_count: row.get(25)?,
                        pending,
                    })
                },
            )
            .optional()?)
    })
}

// 破棄の照合には回の列だけを使う。壊れた控えや段の内容を復元しない。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MastraDiscardOrigin {
    route: &'static str,
    project_id: String,
    chat_session_id: String,
    turn_id: String,
    origin_user_message_id: String,
    origin_assistant_message_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumeState {
    run_id: String,
    version: i64,
    status: String,
    owned_by_caller: bool,
    checkpoint_step: i64,
    checkpoint_digest: Option<String>,
    checkpoint: Option<Value>,
    ledger: Vec<LedgerEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    origin_only: Option<MastraDiscardOrigin>,
}

/// 他 owner の finalizing は、回収（recover_finalizing）で interrupted になってから読める。
pub fn read_resume_state(db: &Database, run_id: &str, caller: Option<&str>) -> Result<ResumeState> {
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT version,status,execution_owner,checkpoint_step,checkpoint_digest,route,
                    not_resumable_reason,checkpoint,tool_call_ledger,project_id,chat_session_id,
                    turn_id,origin_user_message_id,origin_assistant_message_id
               FROM agent_runs WHERE run_id=?1",
        )?;
        let mut rows = stmt.query([run_id])?;
        let row = rows.next()?.context("AGENT_RUN_NOT_FOUND")?;
        let status: String = row.get(1)?;
        let owner: String = row.get(2)?;
        let owned_by_caller = caller == Some(owner.as_str());
        ensure!(!is_terminal_status(&status), "AGENT_RUN_TERMINAL");
        ensure!(
            status == "interrupted" || owned_by_caller,
            "AGENT_RUN_OWNER_MISMATCH"
        );

        let route: String = row.get(5)?;
        let reason: Option<String> = row.get(6)?;
        let origin_only = if route == RunRoute::Mastra.sql() && status == "interrupted" {
            Some(MastraDiscardOrigin {
                route: RunRoute::Mastra.sql(),
                project_id: row.get(9)?,
                chat_session_id: row.get(10)?,
                turn_id: row.get(11)?,
                origin_user_message_id: row.get(12)?,
                origin_assistant_message_id: row.get(13)?,
            })
        } else {
            None
        };
        let (checkpoint, ledger) =
            if route == RunRoute::Mastra.sql() || reason.as_deref() == Some("restored_from_copy") {
                (None, Vec::new())
            } else {
                let checkpoint = row
                    .get::<_, Option<String>>(7)
                    .map_err(|_| anyhow::anyhow!("AGENT_RUN_CHECKPOINT_INVALID"))?
                    .as_deref()
                    .map(serde_json::from_str)
                    .transpose()
                    .map_err(|_| anyhow::anyhow!("AGENT_RUN_CHECKPOINT_INVALID"))?;
                ensure!(
                    checkpoint.as_ref().is_none_or(Value::is_object),
                    "AGENT_RUN_CHECKPOINT_INVALID"
                );
                let ledger: String = row.get(8)?;
                let ledger = serde_json::from_str(&ledger)
                    .map_err(|_| anyhow::anyhow!("AGENT_RUN_CHECKPOINT_INVALID"))?;
                (checkpoint, ledger)
            };
        Ok(ResumeState {
            run_id: run_id.into(),
            version: row.get(0)?,
            status,
            owned_by_caller,
            checkpoint_step: row.get(3)?,
            checkpoint_digest: if origin_only.is_some() {
                None
            } else {
                row.get(4)?
            },
            checkpoint,
            ledger,
            origin_only,
        })
    })
}

#[derive(Deserialize, Serialize)]
struct FinalizingOrigin {
    user: OriginUserMessage,
    assistant: OriginAssistantMessage,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct OriginUserMessage {
    id: String,
    content: String,
    created_at: String,
    mentioned_scene_ids: Vec<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct OriginAssistantMessage {
    id: String,
    created_at: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinalizingOriginState {
    run_id: String,
    version: i64,
    origin: Option<FinalizingOrigin>,
}

const FINALIZING_ACTIVITY_OLD_ENOUGH_SQL: &str =
    "COALESCE(:min_age IS NULL OR unixepoch(activity_at)<=unixepoch('now')-:min_age,0)";

pub fn read_finalizing_origin(
    db: &Database,
    workspace: &Path,
    run_id: &str,
    caller: Option<&str>,
    min_activity_age_secs: u32,
) -> Result<FinalizingOriginState> {
    read_finalizing_origin_with(db, workspace, run_id, caller, min_activity_age_secs, || {})
}

pub(super) fn read_finalizing_origin_with(
    db: &Database,
    workspace: &Path,
    run_id: &str,
    caller: Option<&str>,
    min_activity_age_secs: u32,
    after_lock: impl FnOnce(),
) -> Result<FinalizingOriginState> {
    let (owner, _) = db
        .with_conn(|conn| read_owned_state(conn, run_id))?
        .context("AGENT_RUN_NOT_FOUND")?;
    let (min_age, _lock) = if caller == Some(owner.as_str()) {
        (None, None)
    } else {
        // 書き手と同じ既存ファイルをロックし、読み取りのためにファイルは作らない。
        let lock =
            acquire_owner_lock(workspace, &owner, false)?.context("AGENT_RUN_OWNER_LOCK_BUSY")?;
        (Some(min_activity_age_secs), Some(lock))
    };
    after_lock();
    db.with_conn(|conn| {
        // ロック取得前に変わりうる所有者と状態を、本文と同じ行から確認する。
        let mut stmt = conn.prepare(&format!(
            "SELECT execution_owner,status,finalizing_target_status,finalizing_target_reason,
                    not_resumable_reason,{FINALIZING_ACTIVITY_OLD_ENOUGH_SQL},version,
                    origin_user_message_id,origin_assistant_message_id,checkpoint
               FROM agent_runs WHERE run_id=:run_id"
        ))?;
        let mut rows = stmt.query(named_params! { ":run_id": run_id, ":min_age": min_age })?;
        let row = rows.next()?.context("AGENT_RUN_NOT_FOUND")?;
        ensure!(
            row.get::<_, String>(0)? == owner,
            "AGENT_RUN_OWNER_MISMATCH"
        );
        let status: String = row.get(1)?;
        ensure!(!is_terminal_status(&status), "AGENT_RUN_TERMINAL");
        ensure!(
            row.get::<_, Option<String>>(4)?.as_deref() != Some("restored_from_copy"),
            "AGENT_RUN_NOT_RESUMABLE"
        );
        ensure!(
            status == "finalizing"
                && row.get::<_, Option<String>>(2)?.as_deref() == Some("cancelled")
                && row.get::<_, Option<String>>(3)?.as_deref() == Some("user_stop"),
            "AGENT_RUN_VERSION_OR_STATUS_MISMATCH"
        );
        ensure!(row.get::<_, bool>(5)?, "AGENT_RUN_ACTIVITY_TOO_RECENT");

        let user_id: String = row.get(7)?;
        let assistant_id: Option<String> = row.get(8)?;
        let origin = row
            .get_ref(9)?
            .as_str()
            .ok()
            .and_then(|json| serde_json::from_str::<Value>(json).ok())
            .and_then(|mut checkpoint| {
                if checkpoint.get("v")?.as_u64()? != 1 {
                    return None;
                }
                let origin = checkpoint.get_mut("origin")?.take();
                if !origin.get("user")?.is_object() || !origin.get("assistant")?.is_object() {
                    return None;
                }
                serde_json::from_value::<FinalizingOrigin>(origin).ok()
            })
            .filter(|origin| {
                origin.user.id == user_id
                    && assistant_id.as_deref() == Some(origin.assistant.id.as_str())
            });
        Ok(FinalizingOriginState {
            run_id: run_id.into(),
            version: row.get(6)?,
            origin,
        })
    })
}

#[derive(Deserialize)]
#[serde(try_from = "BTreeMap<String, String>")]
pub struct TurnPersistenceRequest {
    project_id: String,
    chat_session_id: String,
    user_message_id: String,
    assistant_message_id: String,
    history_cut_message_id: Option<String>,
    origin_user_created_at: Option<String>,
}

impl TryFrom<BTreeMap<String, String>> for TurnPersistenceRequest {
    type Error = anyhow::Error;

    fn try_from(mut fields: BTreeMap<String, String>) -> Result<Self> {
        let mut id = |name| {
            fields
                .remove(name)
                .filter(|value| !value.is_empty() && value.trim() == value)
                .with_context(|| format!("{name} must be a non-empty, trimmed string"))
        };
        let request = Self {
            project_id: id("projectId")?,
            chat_session_id: id("chatSessionId")?,
            user_message_id: id("userMessageId")?,
            assistant_message_id: id("assistantMessageId")?,
            history_cut_message_id: fields.remove("historyCutMessageId"),
            origin_user_created_at: fields.remove("originUserCreatedAt"),
        };
        if let Some((name, _)) = fields.first_key_value() {
            anyhow::bail!("unknown field `{name}`");
        }
        if let Some(message_id) = &request.history_cut_message_id {
            ensure!(
                !message_id.is_empty()
                    && message_id.trim() == message_id
                    && message_id.encode_utf16().count() <= 512,
                "invalid historyCutMessageId"
            );
        }
        if let Some(created_at) = &request.origin_user_created_at {
            ensure!(
                request.history_cut_message_id.is_some()
                    && matches!(created_at.len(), 24 | 27)
                    && chrono::NaiveDateTime::parse_from_str(created_at, "%Y-%m-%dT%H:%M:%S%.3fZ")
                        .is_ok(),
                "invalid originUserCreatedAt"
            );
        }
        Ok(request)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnPersistence {
    pub user_message_complete: bool,
    pub assistant_message_complete: bool,
    pub assistant_content_present: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub assistant_partial: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_cut_allowed: Option<bool>,
}

// 保存状態の確認と、控えを使えない回の破棄で同じ印を見る。
const PARTIAL_REPLY_SQL: &str = "CASE WHEN json_valid(m.metadata) THEN COALESCE(
    json_extract(m.metadata,'$.stop_reason') = 'approval_timeout'
    OR json_extract(m.metadata,'$.resuming') = 1, 0
) ELSE 0 END";

pub fn read_turn_persistence(
    db: &Database,
    request: TurnPersistenceRequest,
) -> Result<TurnPersistence> {
    // 履歴の文字列順と時刻の前後が一致する場合だけ、別の発言を起点より前と認める。
    db.with_conn(|conn| {
        Ok(conn.query_row(
            &format!("WITH scoped_session AS (
                 SELECT id FROM chat_sessions WHERE project_id=?1 AND id=?2
             ), scoped_assistant AS (
                 SELECT m.content, m.metadata, {PARTIAL_REPLY_SQL} AS partial
                 FROM chat_messages m JOIN scoped_session s ON s.id=m.session_id
                 WHERE m.id=?4 AND m.role='assistant'
             )
             SELECT EXISTS(
                 SELECT 1 FROM chat_messages m JOIN scoped_session s ON s.id=m.session_id
                 WHERE m.id=?3 AND m.role='user'
             ), EXISTS(
                 SELECT 1 FROM scoped_assistant
                 WHERE (content<>'' OR metadata IS NOT NULL) AND NOT partial
             ), EXISTS(
                 SELECT 1 FROM scoped_assistant WHERE content<>''
             ), EXISTS(
                 SELECT 1 FROM scoped_assistant WHERE partial
             ), CASE WHEN ?5 IS NOT NULL THEN EXISTS(
                 SELECT 1 FROM chat_messages cut
                 JOIN (
                     SELECT s.id, CASE
                         WHEN origin.id IS NULL THEN ?6
                         WHEN origin.session_id=s.id AND origin.role='user' THEN origin.created_at
                     END AS created_at
                     FROM scoped_session s LEFT JOIN chat_messages origin ON origin.id=?3
                 ) origin ON origin.id=cut.session_id
                 WHERE cut.id=?5 AND cut.role='user'
                   AND (cut.id=?3 OR (
                       cut.created_at < origin.created_at
                       AND julianday(cut.created_at) < julianday(origin.created_at)
                       AND (unixepoch(cut.created_at) <> unixepoch(origin.created_at)
                           OR (instr(cut.created_at, '.') > 0 AND instr(origin.created_at, '.') > 0))
                   ))
             ) END"),
            params![
                request.project_id,
                request.chat_session_id,
                request.user_message_id,
                request.assistant_message_id,
                request.history_cut_message_id,
                // 未保存の起点には、会話の並びと保存に使う renderer の w0.userCreatedAt を使う。
                request.origin_user_created_at,
            ],
            |row| {
                Ok(TurnPersistence {
                    user_message_complete: row.get(0)?,
                    assistant_message_complete: row.get(1)?,
                    assistant_content_present: row.get(2)?,
                    assistant_partial: row.get(3)?,
                    history_cut_allowed: row.get(4)?,
                })
            },
        )?)
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunInteractionsRequest {
    project_id: String,
    chat_session_id: String,
    run_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunInteraction {
    interaction_id: String,
    tool_call_id: String,
    kind: String,
    status: String,
    resolution: Option<String>,
    version: i64,
}

const MAX_RUN_INTERACTIONS: usize = 256;

pub fn read_run_interactions(
    db: &Database,
    request: RunInteractionsRequest,
) -> Result<Vec<RunInteraction>> {
    let ids = [
        &request.project_id,
        &request.chat_session_id,
        &request.run_id,
    ];
    ensure!(
        ids.into_iter()
            .all(|id| !id.is_empty() && id.trim() == id.as_str()),
        "AGENT_RUN_INTERACTION_SCOPE_INVALID"
    );
    db.with_conn(|conn| {
        // user_question の resolution は回答本文。空文字は消去済みの値。
        let mut stmt = conn.prepare(
            "SELECT i.interaction_id,i.tool_call_id,i.kind,i.status,
                    CASE WHEN i.kind='approval' THEN NULLIF(i.resolution,'') END,i.version
               FROM agent_runs r LEFT JOIN agent_run_interactions i ON i.run_id=r.run_id
              WHERE r.project_id=?1 AND r.chat_session_id=?2 AND r.run_id=?3
              ORDER BY i.interaction_id LIMIT ?4",
        )?;
        let mut rows = stmt.query(params![
            request.project_id,
            request.chat_session_id,
            request.run_id,
            (MAX_RUN_INTERACTIONS + 1) as i64,
        ])?;
        let mut row = rows.next()?.context("AGENT_RUN_NOT_FOUND")?;
        let mut interactions = Vec::new();
        while let Some(interaction_id) = row.get::<_, Option<String>>(0)? {
            ensure!(
                interactions.len() < MAX_RUN_INTERACTIONS,
                "AGENT_RUN_INTERACTION_LIMIT"
            );
            let resolution: Option<String> = row.get(4)?;
            ensure!(
                matches!(resolution.as_deref(), None | Some("approved" | "rejected")),
                "AGENT_RUN_INTERACTION_RESOLUTION_INVALID"
            );
            interactions.push(RunInteraction {
                interaction_id,
                tool_call_id: row.get(1)?,
                kind: row.get(2)?,
                status: row.get(3)?,
                resolution,
                version: row.get(5)?,
            });
            let Some(next) = rows.next()? else { break };
            row = next;
        }
        Ok(interactions)
    })
}

pub(crate) const UNFINISHED_RUN_FOR_SESSION_SQL: &str =
    "SELECT run_id,project_id,chat_session_id,execution_owner,status,version,resumable,
            terminal_reason,interrupt_reason,not_resumable_reason,resume_block_detail,
            finalizing_target_reason,route
       FROM agent_runs WHERE chat_session_id=?1
        AND status IN ('running','waiting_user','waiting_approval','finalizing','interrupted')";

pub fn get_unfinished_run_for_session(
    db: &Database,
    chat_session_id: &str,
) -> Result<Option<RunStatus>> {
    db.with_conn(|conn| {
        Ok(conn
            .query_row(
                UNFINISHED_RUN_FOR_SESSION_SQL,
                [chat_session_id],
                RunStatus::from_row,
            )
            .optional()?)
    })
}

#[derive(Debug, Eq, PartialEq)]
pub struct UnfinishedRun {
    pub run_id: String,
    pub project_id: String,
    pub chat_session_id: String,
    pub turn_id: String,
    pub status: String,
    pub version: i64,
    pub interrupt_reason: Option<String>,
    pub finalizing_target_status: Option<String>,
    pub origin_user_message_id: String,
    pub origin_assistant_message_id: Option<String>,
    pub activity_at: String,
}

pub fn list_unfinished_runs_for_owner(db: &Database, owner: &str) -> Result<Vec<UnfinishedRun>> {
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT run_id,project_id,chat_session_id,turn_id,status,version,interrupt_reason,
                    finalizing_target_status,origin_user_message_id,origin_assistant_message_id,activity_at
               FROM agent_runs WHERE execution_owner=?1
                AND status IN ('running','waiting_user','waiting_approval','finalizing','interrupted')
              ORDER BY run_id",
        )?;
        let rows = stmt.query_map([owner], |row| {
            Ok(UnfinishedRun {
                run_id: row.get(0)?,
                project_id: row.get(1)?,
                chat_session_id: row.get(2)?,
                turn_id: row.get(3)?,
                status: row.get(4)?,
                version: row.get(5)?,
                interrupt_reason: row.get(6)?,
                finalizing_target_status: row.get(7)?,
                origin_user_message_id: row.get(8)?,
                origin_assistant_message_id: row.get(9)?,
                activity_at: row.get(10)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    })
}

fn finish_finalizing_in_tx(
    tx: &Transaction<'_>,
    run_id: &str,
    owner: &str,
    version: i64,
) -> Result<RunState> {
    let message_cleanup_incomplete =
        message_cleanup::finish(tx, run_id, false, false)? != message_cleanup::Outcome::Complete;
    let status = tx
        .query_row(
            "UPDATE agent_runs SET status=finalizing_target_status,
                terminal_reason=finalizing_target_reason,checkpoint=NULL,
                checkpoint_digest=NULL,checkpoint_step=0,tool_call_ledger='[]',
                version=version+1,activity_at=datetime('now'),updated_at=datetime('now')
          WHERE run_id=?1 AND execution_owner=?2 AND status='finalizing' AND version=?3
          RETURNING status",
            params![run_id, owner, version],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let status = require_match(tx, run_id, owner, status)?;
    clear_terminal_payloads(tx, run_id)?;
    Ok(RunState {
        message_cleanup_incomplete,
        ..RunState::new(run_id, version + 1, &status)
    })
}

pub fn finish_finalizing(
    db: &Database,
    run_id: &str,
    owner: &str,
    version: i64,
) -> Result<RunState> {
    immediate(db, |tx| finish_finalizing_in_tx(tx, run_id, owner, version))
}

pub fn finish_run_without_messages(
    db: &Database,
    run_id: &str,
    owner: &str,
    version: i64,
    outcome: TerminalOutcome,
) -> Result<RunState> {
    ensure!(
        outcome.sql().0 != "discarded",
        "AGENT_RUN_INVALID_TERMINAL_TARGET"
    );
    immediate(db, |tx| {
        finish_without_messages_in_tx(tx, run_id, owner, "running", version, outcome, false)
    })
}

fn finish_without_messages_in_tx(
    tx: &Transaction<'_>,
    run_id: &str,
    owner: &str,
    expected: &str,
    version: i64,
    outcome: TerminalOutcome,
    reply_only: bool,
) -> Result<RunState> {
    let (status, reason) = outcome.sql();
    let cleanup = message_cleanup::finish(tx, run_id, status == "discarded", reply_only)?;
    require_cas(
        tx,
        run_id,
        owner,
        tx.execute(
            "UPDATE agent_runs SET status=?1,terminal_reason=?2,
                checkpoint=CASE WHEN ?7 THEN checkpoint END,
                checkpoint_digest=CASE WHEN ?7 THEN checkpoint_digest END,
                checkpoint_step=0,tool_call_ledger='[]',
                version=version+1,activity_at=datetime('now'),updated_at=datetime('now')
          WHERE run_id=?3 AND execution_owner=?4 AND status=?5 AND version=?6",
            params![
                status,
                reason,
                run_id,
                owner,
                expected,
                version,
                cleanup == message_cleanup::Outcome::Retry
            ],
        )?,
    )?;
    clear_terminal_payloads(tx, run_id)?;
    Ok(RunState {
        message_cleanup_incomplete: cleanup != message_cleanup::Outcome::Complete,
        ..RunState::new(run_id, version + 1, status)
    })
}

pub fn discard_unfinished_by_author(
    db: &Database,
    workspace: &Path,
    run_id: &str,
    version: i64,
    owner_is_this_process: bool,
) -> Result<RunState> {
    const EXPECTED: &[&str] = &["running", "waiting_user", "waiting_approval"];
    let (owner, _) = db
        .with_conn(|conn| read_owned_state(conn, run_id))?
        .filter(|(_, run)| run.version == version && EXPECTED.contains(&run.status.as_str()))
        .context("AGENT_RUN_VERSION_OR_STATUS_MISMATCH")?;
    ensure!(!owner_is_this_process, "AGENT_RUN_OWNER_LOCK_BUSY");
    let _lock =
        acquire_owner_lock(workspace, &owner, true)?.context("AGENT_RUN_OWNER_LOCK_BUSY")?;
    immediate(db, |tx| {
        discard_inactive_in_tx(tx, run_id, &owner, EXPECTED, version)
    })
}

fn discard_inactive_in_tx(
    tx: &Transaction<'_>,
    run_id: &str,
    owner: &str,
    expected: &[&str],
    version: i64,
) -> Result<RunState> {
    // 作者の破棄は活動時刻を問わない（回収の下限は回収側だけが持つ）。鍵と書込み権を取ってから
    // 版・持ち主・状態を照合し、該当した状態で CAS する。
    let status = tx
        .query_row(
            "SELECT status FROM agent_runs WHERE run_id=?1 AND execution_owner=?2 AND version=?3",
            params![run_id, owner, version],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .filter(|status| expected.contains(&status.as_str()))
        .context("AGENT_RUN_VERSION_OR_STATUS_MISMATCH")?;
    finish_without_messages_in_tx(
        tx,
        run_id,
        owner,
        &status,
        version,
        TerminalOutcome::DiscardedByAuthor,
        false,
    )
}

pub fn discard_run(db: &Database, run_id: &str, owner: &str, version: i64) -> Result<RunState> {
    immediate(db, |tx| {
        finish_without_messages_in_tx(
            tx,
            run_id,
            owner,
            "interrupted",
            version,
            TerminalOutcome::DiscardedByAuthor,
            false,
        )
    })
}

pub fn discard_run_reply_only(
    db: &Database,
    run_id: &str,
    owner: &str,
    version: i64,
) -> Result<RunState> {
    immediate(db, |tx| {
        finish_without_messages_in_tx(
            tx,
            run_id,
            owner,
            "interrupted",
            version,
            TerminalOutcome::DiscardedByAuthor,
            true,
        )
    })
}

#[derive(Debug, Eq, PartialEq)]
pub struct SupersedingRunResult {
    pub discarded: RunState,
    pub started: RunState,
}

pub fn start_superseding_run(
    db: &Database,
    old_run_id: &str,
    old_owner: &str,
    old_version: i64,
    new_run: &RunStart<'_>,
) -> Result<SupersedingRunResult> {
    immediate(db, |tx| {
        let old_session = tx
            .query_row(
                "SELECT chat_session_id FROM agent_runs WHERE run_id=?1 AND execution_owner=?2
               AND status='interrupted' AND version=?3",
                params![old_run_id, old_owner, old_version],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        let old_session = require_match(tx, old_run_id, old_owner, old_session)?;
        ensure!(
            old_session == new_run.chat_session_id,
            "AGENT_RUN_SESSION_MISMATCH"
        );
        let discarded = finish_without_messages_in_tx(
            tx,
            old_run_id,
            old_owner,
            "interrupted",
            old_version,
            TerminalOutcome::SupersededByNewTurn,
            false,
        )?;
        insert_run(tx, new_run, &ResumeRoutes::Released)?;
        Ok(SupersedingRunResult {
            discarded,
            started: RunState::new(new_run.run_id, 0, "running"),
        })
    })
}

#[derive(Clone, Copy)]
pub enum ResumeGate {
    Allowed,
    Blocked(ResumeBlockReason),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ResumeBlockReason {
    LicenseRestricted,
    AiPolicy,
    ProfileEgress,
    RouteUnavailable,
    ProviderUnavailable,
    ModelUnavailable,
    EndpointChanged,
}

impl ResumeBlockReason {
    fn sql(self) -> &'static str {
        match self {
            Self::LicenseRestricted => "license_restricted",
            Self::AiPolicy => "ai_policy",
            Self::ProfileEgress => "profile_egress",
            Self::RouteUnavailable => "route_unavailable",
            Self::ProviderUnavailable => "provider_unavailable",
            Self::ModelUnavailable => "model_unavailable",
            Self::EndpointChanged => "endpoint_changed",
        }
    }
}

#[derive(Serialize)]
pub struct ClaimAnswer<'a> {
    pub interaction_id: &'a str,
    pub expected_version: i64,
    pub resolution: &'a str,
}

pub type ClaimResult = RunState;

pub struct ClaimRequest<'a> {
    pub run_id: &'a str,
    pub old_owner: &'a str,
    pub new_owner: &'a str,
    pub expected_version: i64,
    pub request_id: &'a str,
    pub gate: ResumeGate,
    pub answer: Option<&'a ClaimAnswer<'a>>,
}

fn require_claim_target(
    conn: &Connection,
    run_id: &str,
    owner: &str,
    version: i64,
    routes: &ResumeRoutes,
) -> Result<(String, String, String)> {
    let target = conn
        .query_row(
            "SELECT project_id,root_run_id,chat_session_id,resumable,route,mastra_memory_turn
               FROM agent_runs WHERE run_id=?1 AND execution_owner=?2
                AND status='interrupted' AND version=?3",
            params![run_id, owner, version],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get::<_, bool>(3)?
                        && routes.allows(run_id, row.get_ref(4)?.as_str()?, row.get(5)?),
                ))
            },
        )
        .optional()?;
    let (project_id, root_run_id, chat_session_id, resumable) =
        require_match(conn, run_id, owner, target)?;
    ensure!(resumable, "AGENT_RUN_NOT_RESUMABLE");
    Ok((project_id, root_run_id, chat_session_id))
}

pub fn claim_run(db: &Database, claim: ClaimRequest<'_>) -> Result<Option<ClaimResult>> {
    claim_run_with_routes(db, claim, &ResumeRoutes::Released)
}

fn claim_run_with_routes(
    db: &Database,
    claim: ClaimRequest<'_>,
    routes: &ResumeRoutes,
) -> Result<Option<ClaimResult>> {
    let ClaimRequest {
        run_id,
        old_owner,
        new_owner,
        expected_version,
        request_id,
        gate,
        answer,
    } = claim;
    if let Some(answer) = answer {
        validate_resolution(answer.resolution)?;
    }
    match gate {
        ResumeGate::Blocked(detail) => {
            immediate(db, |tx| {
                require_claim_target(tx, run_id, old_owner, expected_version, routes)?;
                require_cas(tx, run_id, old_owner, tx.execute(
                    "UPDATE agent_runs SET resume_block_detail=?1,resume_blocked_at=datetime('now')
                      WHERE run_id=?2 AND execution_owner=?3 AND status='interrupted' AND version=?4",
                    params![detail.sql(), run_id, old_owner, expected_version],
                )?)
            })?;
            Ok(None)
        }
        ResumeGate::Allowed => {
            // `old_owner` is left out: a replaying caller reads it from the row, which
            // already names `new_owner` after the first claim committed.
            let payload_hash = payload_fingerprint(
                "agent_run_claim",
                &(run_id, new_owner, expected_version, answer),
            )?;
            let request = IdempotencyRequest {
                domain: "agent_run_claim",
                request_id: Some(request_id),
                payload_hash: &payload_hash,
                conflict_marker: "AGENT_RUN_CLAIM_IDEMPOTENCY_CONFLICT",
            };
            immediate(db, |tx| {
                if let Some(response) = load_idempotent_response(tx, &request)? {
                    let result: ClaimResult = serde_json::from_value(response)?;
                    ensure!(result.run_id == run_id, "AGENT_RUN_CLAIM_REPLAY_STALE");
                    let route_allowed: bool = tx
                        .query_row(
                            "SELECT route,mastra_memory_turn FROM agent_runs WHERE run_id=?1 AND execution_owner=?2
                          AND version=?3 AND status=?4",
                            params![run_id, new_owner, result.version, result.status],
                            |row| Ok(routes.allows(run_id, row.get_ref(0)?.as_str()?, row.get(1)?)),
                        )
                        .optional()?
                        .context("AGENT_RUN_CLAIM_REPLAY_STALE")?;
                    ensure!(route_allowed, "AGENT_RUN_NOT_RESUMABLE");
                    return Ok(Some(result));
                }
                let (project_id, root_run_id, chat_session_id) =
                    require_claim_target(tx, run_id, old_owner, expected_version, routes)?;
                let pending: Option<(String, String)> = tx
                    .query_row(
                        "SELECT interaction_id,kind FROM agent_run_interactions
                      WHERE root_run_id=?1 AND status='pending'",
                        [&root_run_id],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .optional()?;
                let status = match (&pending, answer) {
                    (Some((_, kind)), Some(_)) if kind == "approval" => {
                        anyhow::bail!("AGENT_RUN_APPROVAL_ANSWER_NOT_ALLOWED")
                    }
                    (Some((id, kind)), Some(answer))
                        if kind == "user_question" && id == answer.interaction_id =>
                    {
                        "running"
                    }
                    (Some((_, kind)), None) if kind == "approval" => "waiting_approval",
                    (Some((_, kind)), None) if kind == "user_question" => "waiting_user",
                    (None, None) => "running",
                    _ => anyhow::bail!("AGENT_RUN_CLAIM_ANSWER_MISMATCH"),
                };
                let other_active: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM agent_runs WHERE chat_session_id=?1 AND run_id<>?2
                      AND status IN ('running','waiting_user','waiting_approval','finalizing'))",
                    params![chat_session_id, run_id],
                    |row| row.get(0),
                )?;
                ensure!(!other_active, "AGENT_RUN_ACTIVE_SESSION_EXISTS");
                if let Some(answer) = answer {
                    require_cas(tx, run_id, old_owner, tx.execute(
                        "UPDATE agent_run_interactions SET status='resolved',resolution=?1,version=version+1
                          WHERE interaction_id=?2 AND run_id=?3 AND kind='user_question'
                            AND status='pending' AND version=?4",
                        params![answer.resolution, answer.interaction_id, run_id, answer.expected_version],
                    )?)?;
                }
                require_cas(tx, run_id, old_owner, tx.execute(
                    "UPDATE agent_runs SET status=?5,execution_owner=?1,
                            interrupt_reason=NULL,resume_block_detail=NULL,resume_blocked_at=NULL,version=version+1,
                            finalizing_target_status=NULL,finalizing_target_reason=NULL,
                            activity_at=datetime('now'),updated_at=datetime('now')
                      WHERE run_id=?2 AND execution_owner=?3 AND status='interrupted'
                        AND version=?4 AND resumable=1",
                    params![new_owner, run_id, old_owner, expected_version, status],
                )?)?;
                let result = ClaimResult::new(run_id, expected_version + 1, status);
                insert_idempotent_response(
                    tx,
                    &request,
                    &project_id,
                    &serde_json::to_value(&result)?,
                )?;
                Ok(Some(result))
            })
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CapabilityState {
    NotIssued,
    AwaitingApproval,
    Issued,
    Consumed,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionState {
    Pending,
    Committed,
    Failed,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerEntry {
    pub tool_call_id: String,
    pub name: String,
    pub canonical_args: Value,
    pub args_digest: String,
    pub execution_id: String,
    pub chat_message_id: String,
    pub main_owned_provenance_id: String,
    pub model: String,
    pub capability_state: CapabilityState,
    pub execution_state: ExecutionState,
}

fn validate_tool_call_key(execution_id: &str, tool_call_id: &str) -> Result<()> {
    ensure!(!execution_id.is_empty(), "AGENT_RUN_EXECUTION_ID_INVALID");
    ensure!(!tool_call_id.is_empty(), "AGENT_RUN_TOOL_CALL_ID_INVALID");
    Ok(())
}

const MAX_LEDGER_ENTRY_ARGS_BYTES: usize = 256 * 1024;
const MAX_LEDGER_BYTES: usize = 2 * 1024 * 1024;

fn pending_tool_call(tx: &Transaction<'_>, run_id: &str) -> Result<Option<(String, bool)>> {
    Ok(tx
        .query_row(
            "SELECT i.tool_call_id, i.kind='approval' AND r.route='mastra' AND r.status='running'
               FROM agent_run_interactions i JOIN agent_runs r ON r.run_id=i.run_id
              WHERE i.run_id=?1 AND i.status='pending'",
            [run_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?)
}

pub fn append_tool_calls(
    db: &Database,
    run_id: &str,
    owner: &str,
    entries: Vec<LedgerEntry>,
) -> Result<()> {
    immediate(db, |tx| {
        let execution_id = entries
            .first()
            .context("AGENT_RUN_EMPTY_TOOL_CALL_BATCH")?
            .execution_id
            .as_str();
        let mut ledger = read_ledger(tx, run_id, owner, true)?;
        let pending = pending_tool_call(tx, run_id)?;
        let detached_execution = match &pending {
            Some((id, true)) => Some(latest_tool_call(&ledger, id, true)?.execution_id.as_str()),
            _ => None,
        };
        let mut tool_call_ids: HashSet<_> = ledger
            .iter()
            .filter(|entry| entry.execution_id == execution_id)
            .map(|entry| entry.tool_call_id.as_str())
            .collect();
        for entry in &entries {
            validate_tool_call_key(&entry.execution_id, &entry.tool_call_id)?;
            ensure!(
                entry.execution_id == execution_id,
                "AGENT_RUN_TOOL_CALL_BATCH_EXECUTION_MISMATCH"
            );
            ensure!(
                pending
                    .as_ref()
                    .is_none_or(|(id, _)| *id != entry.tool_call_id)
                    || detached_execution.is_some_and(|pending_id| pending_id != execution_id
                        && !matches!(entry.capability_state, CapabilityState::AwaitingApproval)),
                "AGENT_RUN_PENDING_INTERACTION_EXISTS"
            );
            ensure!(
                tool_call_ids.insert(entry.tool_call_id.as_str()),
                "AGENT_RUN_DUPLICATE_TOOL_CALL_ID"
            );
        }
        // 監査 ID の上限の符号は従来どおり先に返す。後の台帳の拒否は同じ tx ごと取り消すので、
        // 監査 ID だけが残ることは無い。
        add_audit_execution_id_in_tx(tx, run_id, owner, execution_id)?;
        ledger.extend(entries);
        ensure!(
            ledger.len() <= MAX_AUDIT_EXECUTION_IDS,
            "AGENT_RUN_LEDGER_TOO_LARGE"
        );
        for entry in &ledger {
            ensure!(
                serde_json::to_string(&entry.canonical_args)?.len() <= MAX_LEDGER_ENTRY_ARGS_BYTES,
                "AGENT_RUN_LEDGER_TOO_LARGE"
            );
        }
        let ledger_json = serialize_ledger(&ledger)?;
        write_ledger(tx, run_id, owner, &ledger_json)
    })
}

fn read_ledger(
    tx: &Transaction<'_>,
    run_id: &str,
    owner: &str,
    active_only: bool,
) -> Result<Vec<LedgerEntry>> {
    let ledger = tx
        .query_row(
            "SELECT tool_call_ledger FROM agent_runs
          WHERE run_id=?1 AND execution_owner=?2 AND status IN
            ('running','waiting_user','waiting_approval','finalizing','interrupted')
            AND (?3=0 OR status IN ('running','waiting_user','waiting_approval'))",
            params![run_id, owner, active_only],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let ledger = require_match(tx, run_id, owner, ledger)?;
    Ok(serde_json::from_str(&ledger)?)
}

fn serialize_ledger(ledger: &[LedgerEntry]) -> Result<String> {
    let ledger_json = serde_json::to_string(ledger)?;
    ensure!(
        ledger_json.len() <= MAX_LEDGER_BYTES,
        "AGENT_RUN_LEDGER_TOO_LARGE"
    );
    Ok(ledger_json)
}

fn write_ledger(tx: &Transaction<'_>, run_id: &str, owner: &str, ledger_json: &str) -> Result<()> {
    tx.execute(
        "UPDATE agent_runs SET tool_call_ledger=?1,activity_at=datetime('now')
          WHERE run_id=?2 AND execution_owner=?3",
        params![ledger_json, run_id, owner],
    )?;
    Ok(())
}

const MAX_AUDIT_EXECUTION_IDS: usize = 512;

pub fn add_audit_execution_id(
    db: &Database,
    run_id: &str,
    owner: &str,
    execution_id: &str,
) -> Result<()> {
    immediate(db, |tx| {
        require_nonterminal_state(tx, run_id, owner)?;
        add_audit_execution_id_in_tx(tx, run_id, owner, execution_id)
    })
}

fn add_audit_execution_id_in_tx(
    tx: &Transaction<'_>,
    run_id: &str,
    owner: &str,
    execution_id: &str,
) -> Result<()> {
    ensure!(!execution_id.is_empty(), "AGENT_RUN_EXECUTION_ID_INVALID");
    let stored: String = tx.query_row(
        "SELECT audit_execution_ids FROM agent_runs WHERE run_id=?1 AND execution_owner=?2",
        params![run_id, owner],
        |row| row.get(0),
    )?;
    let mut ids: Vec<String> = serde_json::from_str(&stored)?;
    if ids.iter().any(|id| id == execution_id) {
        return Ok(());
    }
    ensure!(
        ids.len() < MAX_AUDIT_EXECUTION_IDS,
        "AGENT_RUN_AUDIT_EXECUTION_IDS_LIMIT"
    );
    ids.push(execution_id.into());
    tx.execute(
        "UPDATE agent_runs SET audit_execution_ids=?1 WHERE run_id=?2 AND execution_owner=?3",
        params![serde_json::to_string(&ids)?, run_id, owner],
    )?;
    Ok(())
}

pub struct ToolCallUpdate<'a> {
    pub run_id: &'a str,
    pub owner: &'a str,
    pub execution_id: &'a str,
    pub tool_call_id: &'a str,
    pub main_owned_provenance_id: Option<&'a str>,
    pub capability_state: Option<CapabilityState>,
    pub execution_state: Option<ExecutionState>,
}

pub fn update_tool_call(db: &Database, update: ToolCallUpdate<'_>) -> Result<()> {
    let ToolCallUpdate {
        run_id,
        owner,
        execution_id,
        tool_call_id,
        main_owned_provenance_id,
        capability_state,
        execution_state,
    } = update;
    validate_tool_call_key(execution_id, tool_call_id)?;
    immediate(db, |tx| {
        let mut ledger = read_ledger(tx, run_id, owner, false)?;
        let entry = ledger
            .iter_mut()
            .find(|entry| entry.execution_id == execution_id && entry.tool_call_id == tool_call_id)
            .context("AGENT_RUN_UNKNOWN_TOOL_CALL_ID")?;
        // 切り出した待ちの目印を、決着より先に消したり別の実行に移したりしない。
        if matches!(capability_state, Some(CapabilityState::AwaitingApproval))
            || (matches!(entry.capability_state, CapabilityState::AwaitingApproval)
                && (capability_state.is_some() || execution_state.is_some()))
        {
            ensure!(
                !matches!(pending_tool_call(tx, run_id)?, Some((id, true)) if id == tool_call_id),
                "AGENT_RUN_PENDING_INTERACTION_EXISTS"
            );
        }
        ensure!(
            main_owned_provenance_id.is_some()
                || capability_state.is_some()
                || execution_state.is_some(),
            "AGENT_RUN_TOOL_CALL_TRANSITION_INVALID"
        );
        if let Some(id) = main_owned_provenance_id {
            ensure!(
                !id.is_empty() && entry.main_owned_provenance_id.is_empty(),
                "AGENT_RUN_TOOL_CALL_TRANSITION_INVALID"
            );
            entry.main_owned_provenance_id = id.to_string();
        }
        if let Some(next) = capability_state {
            let rank = |state| match state {
                CapabilityState::NotIssued => 0,
                CapabilityState::AwaitingApproval => 1,
                CapabilityState::Issued => 2,
                CapabilityState::Consumed => 3,
            };
            ensure!(
                matches!(entry.execution_state, ExecutionState::Pending)
                    && rank(next) > rank(entry.capability_state),
                "AGENT_RUN_TOOL_CALL_TRANSITION_INVALID"
            );
            entry.capability_state = next;
        }
        if let Some(next) = execution_state {
            ensure!(
                matches!(entry.execution_state, ExecutionState::Pending)
                    && !matches!(next, ExecutionState::Pending),
                "AGENT_RUN_TOOL_CALL_TRANSITION_INVALID"
            );
            entry.execution_state = next;
        }
        write_ledger(tx, run_id, owner, &serialize_ledger(&ledger)?)
    })
}

pub fn write_checkpoint(
    db: &Database,
    run_id: &str,
    owner: &str,
    step: i64,
    checkpoint: &Value,
    digest: &str,
) -> Result<()> {
    immediate(
        db,
        prepare_checkpoint_write(run_id, owner, step, checkpoint, digest)?,
    )
}

const MAX_CHECKPOINT_BYTES: usize = 8 * 1024 * 1024;
const MAX_CHECKPOINT_DIGEST_BYTES: usize = 256;

fn prepare_checkpoint_write<'a>(
    run_id: &'a str,
    owner: &'a str,
    step: i64,
    checkpoint: &Value,
    digest: &'a str,
) -> Result<impl FnOnce(&Transaction<'_>) -> Result<()> + 'a> {
    ensure!(
        step > 0
            && checkpoint.is_object()
            && !digest.is_empty()
            && digest.len() <= MAX_CHECKPOINT_DIGEST_BYTES,
        "AGENT_RUN_CHECKPOINT_INVALID"
    );
    let checkpoint_json = serde_json::to_string(checkpoint)?;
    ensure!(
        checkpoint_json.len() <= MAX_CHECKPOINT_BYTES,
        "AGENT_RUN_CHECKPOINT_TOO_LARGE"
    );
    serde_json::from_str::<Value>(&checkpoint_json)
        .map_err(|_| anyhow::anyhow!("AGENT_RUN_CHECKPOINT_INVALID"))?;
    Ok(move |tx: &Transaction<'_>| {
        let changed = tx.execute(
            "UPDATE agent_runs SET checkpoint=?1,checkpoint_digest=?2,checkpoint_step=?3,
                    activity_at=datetime('now')
              WHERE run_id=?4 AND execution_owner=?5 AND mastra_memory_turn=0 AND checkpoint_step<?3 AND status IN
                ('running','waiting_user','waiting_approval','finalizing','interrupted')",
            params![checkpoint_json, digest, step, run_id, owner],
        )?;
        if changed == 0 {
            require_nonterminal_state(tx, run_id, owner)?;
            anyhow::bail!("AGENT_RUN_CHECKPOINT_STEP_MISMATCH");
        }
        Ok(())
    })
}

pub fn mark_not_resumable(
    db: &Database,
    run_id: &str,
    owner: &str,
    expected: &str,
    reason: NotResumableReason,
) -> Result<RunState> {
    immediate(db, |tx| {
        let state = require_nonterminal_state(tx, run_id, owner)?;
        ensure!(
            state.status == expected,
            "AGENT_RUN_VERSION_OR_STATUS_MISMATCH"
        );
        tx.execute(
            "UPDATE agent_runs SET resumable=0,not_resumable_reason=?1
              WHERE run_id=?2 AND execution_owner=?3 AND status=?4 AND resumable=1",
            params![reason.sql(), run_id, owner, expected],
        )?;
        Ok(state)
    })
}

pub fn touch_activity(db: &Database, run_id: &str, owner: &str) -> Result<()> {
    immediate(db, |tx| {
        require_cas(tx, run_id, owner, tx.execute(
            "UPDATE agent_runs SET activity_at=datetime('now') WHERE run_id=?1 AND execution_owner=?2
               AND status IN ('running','waiting_user','waiting_approval','finalizing','interrupted')",
            params![run_id, owner],
        )?)
    })
}

pub struct OpenQuestion<'a> {
    pub interaction_id: &'a str,
    pub run_id: &'a str,
    pub owner: &'a str,
    pub expected_version: i64,
    pub execution_id: &'a str,
    pub tool_call_id: &'a str,
    pub args_digest: &'a str,
    pub request: &'a str,
}

fn open_interaction_target(
    tx: &Transaction<'_>,
    run_id: &str,
    owner: &str,
    execution_id: &str,
    tool_call_id: &str,
    args_digest: &str,
    approval: Option<(&str, bool)>,
) -> Result<(String, String)> {
    let target = tx.query_row(
        "SELECT root_run_id,chat_session_id FROM agent_runs WHERE run_id=?1 AND execution_owner=?2
          AND status IN ('running','waiting_user','waiting_approval','finalizing','interrupted')",
        params![run_id, owner], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
    ).optional()?;
    let target = require_match(tx, run_id, owner, target)?;
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM agent_run_interactions WHERE root_run_id=?1 AND status='pending')",
        [&target.0], |row| row.get(0),
    )?;
    ensure!(!exists, "AGENT_RUN_PENDING_INTERACTION_EXISTS");
    validate_tool_call_key(execution_id, tool_call_id)?;
    let ledger = read_ledger(tx, run_id, owner, false)?;
    let entry = latest_tool_call(&ledger, tool_call_id, matches!(approval, Some((_, true))))?;
    ensure!(
        entry.execution_id == execution_id,
        "AGENT_RUN_TOOL_CALL_EXECUTION_MISMATCH"
    );
    ensure!(
        entry.args_digest == args_digest && approval.is_none_or(|(name, _)| entry.name == name),
        "AGENT_RUN_TOOL_CALL_MISMATCH"
    );
    Ok(target)
}

fn latest_tool_call<'a>(
    ledger: &'a [LedgerEntry],
    tool_call_id: &str,
    detached: bool,
) -> Result<&'a LedgerEntry> {
    // 期限切れの行も awaiting_approval に残る。次の待ちは新しい実行の行に結び付く。
    ledger
        .iter()
        .rfind(|entry| {
            entry.tool_call_id == tool_call_id
                && (!detached
                    || (matches!(entry.capability_state, CapabilityState::AwaitingApproval)
                        && matches!(entry.execution_state, ExecutionState::Pending)))
        })
        .context("AGENT_RUN_UNKNOWN_TOOL_CALL_ID")
}

const MAX_INTERACTION_REQUEST_BYTES: usize = 65_536;

pub fn open_user_question(db: &Database, question: &OpenQuestion<'_>) -> Result<RunState> {
    ensure!(
        question.request.len() <= MAX_INTERACTION_REQUEST_BYTES,
        "AGENT_RUN_REQUEST_TOO_LARGE"
    );
    immediate(db, |tx| {
        let (root_run_id, chat_session_id) = open_interaction_target(
            tx,
            question.run_id,
            question.owner,
            question.execution_id,
            question.tool_call_id,
            question.args_digest,
            None,
        )?;
        require_cas(
            tx,
            question.run_id,
            question.owner,
            tx.execute(
                "UPDATE agent_runs SET status='waiting_user',version=version+1,
                    activity_at=datetime('now'),updated_at=datetime('now')
              WHERE run_id=?1 AND execution_owner=?2 AND status='running' AND version=?3",
                params![question.run_id, question.owner, question.expected_version],
            )?,
        )?;
        tx.execute(
            "INSERT INTO agent_run_interactions
                (interaction_id,run_id,root_run_id,chat_session_id,kind,tool_call_id,tool_name,args_digest,request,status)
             VALUES (?1,?2,?3,?4,'user_question',?5,'ask_user',?6,?7,'pending')",
            params![question.interaction_id, question.run_id, root_run_id, chat_session_id,
                    question.tool_call_id, question.args_digest, question.request],
        )?;
        Ok(RunState::new(
            question.run_id,
            question.expected_version + 1,
            "waiting_user",
        ))
    })
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", from = "AnalysisReadBasisEntryJson")]
pub struct AnalysisReadBasisEntryV1 {
    pub source_kind: String,
    pub source_id: String,
    #[serde(flatten)]
    pub revision: AnalysisReadBasisRevision,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AnalysisReadBasisRevision {
    Version(String),
    ContentHash(String),
}

#[derive(Deserialize)]
#[serde(untagged, rename_all_fields = "camelCase", deny_unknown_fields)]
enum AnalysisReadBasisEntryJson {
    Version {
        source_kind: String,
        source_id: String,
        version: String,
    },
    ContentHash {
        source_kind: String,
        source_id: String,
        content_hash: String,
    },
}

impl From<AnalysisReadBasisEntryJson> for AnalysisReadBasisEntryV1 {
    fn from(entry: AnalysisReadBasisEntryJson) -> Self {
        let (source_kind, source_id, revision) = match entry {
            AnalysisReadBasisEntryJson::Version {
                source_kind,
                source_id,
                version,
            } => (
                source_kind,
                source_id,
                AnalysisReadBasisRevision::Version(version),
            ),
            AnalysisReadBasisEntryJson::ContentHash {
                source_kind,
                source_id,
                content_hash,
            } => (
                source_kind,
                source_id,
                AnalysisReadBasisRevision::ContentHash(content_hash),
            ),
        };
        Self {
            source_kind,
            source_id,
            revision,
        }
    }
}

const MAX_TARGET_BASIS_JSON_BYTES: usize = 32 * 1024;
const TARGET_BASIS_INVALID: &str = "AGENT_RUN_TARGET_BASIS_INVALID";

fn validate_target_basis(entries: &[AnalysisReadBasisEntryV1]) -> Result<()> {
    ensure!((1..=64).contains(&entries.len()), TARGET_BASIS_INVALID);
    for entry in entries {
        let revision = match &entry.revision {
            AnalysisReadBasisRevision::Version(value)
            | AnalysisReadBasisRevision::ContentHash(value) => value,
        };
        ensure!(
            (1..=64).contains(&entry.source_kind.len())
                && (1..=256).contains(&entry.source_id.len())
                && (1..=256).contains(&revision.len()),
            TARGET_BASIS_INVALID
        );
    }
    Ok(())
}

fn encode_target_basis(entries: &[AnalysisReadBasisEntryV1]) -> Result<String> {
    validate_target_basis(entries)?;
    let json = serde_json::to_string(entries).context(TARGET_BASIS_INVALID)?;
    ensure!(
        json.len() <= MAX_TARGET_BASIS_JSON_BYTES,
        TARGET_BASIS_INVALID
    );
    Ok(json)
}

fn decode_target_basis(json: &str) -> Result<Vec<AnalysisReadBasisEntryV1>> {
    ensure!(
        json.len() <= MAX_TARGET_BASIS_JSON_BYTES,
        TARGET_BASIS_INVALID
    );
    let entries: Vec<AnalysisReadBasisEntryV1> =
        serde_json::from_str(json).map_err(|_| anyhow::anyhow!(TARGET_BASIS_INVALID))?;
    validate_target_basis(&entries)?;
    Ok(entries)
}

pub struct OpenApproval<'a> {
    pub interaction_id: &'a str,
    pub run_id: &'a str,
    pub owner: &'a str,
    pub expected_version: i64,
    pub execution_id: &'a str,
    pub tool_call_id: &'a str,
    pub tool_name: &'a str,
    pub args_digest: &'a str,
    pub request: &'a str,
    pub target_basis: Option<&'a [AnalysisReadBasisEntryV1]>,
}

pub fn open_approval(db: &Database, approval: &OpenApproval<'_>) -> Result<RunState> {
    open_approval_in_mode(db, approval, false)
}

pub fn open_detached_approval(db: &Database, approval: &OpenApproval<'_>) -> Result<RunState> {
    open_approval_in_mode(db, approval, true)
}

fn advance_detached_version(
    tx: &Transaction<'_>,
    run_id: &str,
    owner: &str,
    version: i64,
) -> Result<()> {
    require_cas(
        tx,
        run_id,
        owner,
        tx.execute(
            "UPDATE agent_runs SET version=version+1 WHERE run_id=?1 AND execution_owner=?2
           AND route='mastra' AND status='running' AND version=?3",
            params![run_id, owner, version],
        )?,
    )
}

fn open_approval_in_mode(
    db: &Database,
    approval: &OpenApproval<'_>,
    detached: bool,
) -> Result<RunState> {
    ensure!(
        approval.request.len() <= MAX_INTERACTION_REQUEST_BYTES,
        "AGENT_RUN_REQUEST_TOO_LARGE"
    );
    let target_basis = approval.target_basis.map(encode_target_basis).transpose()?;
    immediate(db, |tx| {
        let (root_run_id, chat_session_id) = open_interaction_target(
            tx,
            approval.run_id,
            approval.owner,
            approval.execution_id,
            approval.tool_call_id,
            approval.args_digest,
            Some((approval.tool_name, detached)),
        )?;
        if detached {
            advance_detached_version(
                tx,
                approval.run_id,
                approval.owner,
                approval.expected_version,
            )?;
        } else {
            require_cas(
                tx,
                approval.run_id,
                approval.owner,
                tx.execute(
                    "UPDATE agent_runs SET status='waiting_approval',version=version+1,
                        activity_at=datetime('now'),updated_at=datetime('now')
                  WHERE run_id=?1 AND execution_owner=?2 AND status='running' AND version=?3",
                    params![approval.run_id, approval.owner, approval.expected_version],
                )?,
            )?;
        }
        tx.execute(
            "INSERT INTO agent_run_interactions
                (interaction_id,run_id,root_run_id,chat_session_id,kind,tool_call_id,tool_name,args_digest,request,target_basis,status)
             VALUES (?1,?2,?3,?4,'approval',?5,?6,?7,?8,?9,'pending')",
            params![approval.interaction_id, approval.run_id, root_run_id, chat_session_id,
                    approval.tool_call_id, approval.tool_name, approval.args_digest, approval.request, target_basis],
        )?;
        Ok(RunState::new(
            approval.run_id,
            approval.expected_version + 1,
            if detached {
                "running"
            } else {
                "waiting_approval"
            },
        ))
    })
}

#[derive(Debug, Eq, PartialEq)]
pub struct PendingApproval {
    pub interaction_id: String,
    pub version: i64,
    pub execution_id: String,
    pub tool_call_id: String,
    pub tool_name: String,
    pub args_digest: String,
    pub target_basis: Option<Vec<AnalysisReadBasisEntryV1>>,
}

pub fn get_pending_approval(db: &Database, run_id: &str) -> Result<Option<PendingApproval>> {
    db.with_conn(|conn| read_pending_approval(conn, run_id))
}

fn read_pending_approval(conn: &Connection, run_id: &str) -> Result<Option<PendingApproval>> {
    let pending = conn
        .query_row(
            "SELECT i.interaction_id,i.version,i.tool_call_id,i.tool_name,i.args_digest,
                        i.target_basis,r.tool_call_ledger,r.route='mastra',r.status
                   FROM agent_run_interactions i JOIN agent_runs r
                     ON r.run_id=i.run_id AND r.root_run_id=i.root_run_id
                  WHERE i.run_id=?1 AND i.kind='approval' AND i.status='pending'",
            [run_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get::<_, String>(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, bool>(7)?,
                    row.get::<_, String>(8)?,
                ))
            },
        )
        .optional()?;
    let Some((
        interaction_id,
        version,
        tool_call_id,
        tool_name,
        args_digest,
        target_basis,
        ledger,
        mastra,
        status,
    )) = pending
    else {
        return Ok(None);
    };
    let ledger: Vec<LedgerEntry> = serde_json::from_str(&ledger)?;
    let entry = match status.as_str() {
        "running" => {
            ensure!(mastra, "AGENT_RUN_VERSION_OR_STATUS_MISMATCH");
            latest_tool_call(&ledger, &tool_call_id, true)?
        }
        // 中断後は従来の待ちも残る。目印がない旧形式は従来の規則で読む。
        "interrupted" | "finalizing" if mastra => latest_tool_call(&ledger, &tool_call_id, true)
            .or_else(|_| latest_tool_call(&ledger, &tool_call_id, false))?,
        _ => latest_tool_call(&ledger, &tool_call_id, false)?,
    };
    ensure!(
        entry.name == tool_name && entry.args_digest == args_digest,
        "AGENT_RUN_TOOL_CALL_MISMATCH"
    );
    let execution_id = entry.execution_id.clone();
    validate_tool_call_key(&execution_id, &tool_call_id)?;
    Ok(Some(PendingApproval {
        interaction_id,
        version,
        execution_id,
        tool_call_id,
        tool_name,
        args_digest,
        target_basis: target_basis
            .as_deref()
            .map(decode_target_basis)
            .transpose()?,
    }))
}

#[derive(Clone, Copy, Debug)]
pub enum ApprovalDecision {
    Approved,
    Rejected,
}

impl ApprovalDecision {
    fn sql(self) -> &'static str {
        match self {
            Self::Approved => "approved",
            Self::Rejected => "rejected",
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub enum ApprovalInvalidation {
    Superseded,
    Expired,
}

impl ApprovalInvalidation {
    fn sql(self) -> &'static str {
        match self {
            Self::Superseded => "superseded",
            Self::Expired => "expired",
        }
    }
}

pub struct DetachedApproval<'a> {
    pub run_id: &'a str,
    pub owner: &'a str,
    pub run_version: i64,
    pub interaction_id: &'a str,
    pub interaction_version: i64,
    pub execution_id: &'a str,
    pub tool_call_id: &'a str,
}

fn close_approval(
    db: &Database,
    run_id: &str,
    owner: &str,
    run_version: i64,
    interaction: (&str, i64),
    detached_key: Option<(&str, &str)>,
    outcome: (&str, Option<&str>),
) -> Result<RunState> {
    let (interaction_id, interaction_version) = interaction;
    let (status, resolution) = outcome;
    immediate(db, |tx| {
        if let Some((execution_id, tool_call_id)) = detached_key {
            advance_detached_version(tx, run_id, owner, run_version)?;
            let pending = read_pending_approval(tx, run_id)?
                .context("AGENT_RUN_VERSION_OR_STATUS_MISMATCH")?;
            ensure!(
                pending.interaction_id == interaction_id && pending.version == interaction_version,
                "AGENT_RUN_VERSION_OR_STATUS_MISMATCH"
            );
            ensure!(
                pending.execution_id == execution_id && pending.tool_call_id == tool_call_id,
                "AGENT_RUN_TOOL_CALL_EXECUTION_MISMATCH"
            );
        } else {
            require_cas(
                tx,
                run_id,
                owner,
                tx.execute(
                    "UPDATE agent_runs SET status='running',version=version+1,
                    activity_at=datetime('now'),updated_at=datetime('now')
              WHERE run_id=?1 AND execution_owner=?2 AND status='waiting_approval' AND version=?3",
                    params![run_id, owner, run_version],
                )?,
            )?;
        }
        require_cas(
            tx,
            run_id,
            owner,
            tx.execute(
                "UPDATE agent_run_interactions SET status=?1,resolution=?2,version=version+1
              WHERE interaction_id=?3 AND run_id=?4 AND kind='approval' AND status='pending'
                AND version=?5",
                params![
                    status,
                    resolution,
                    interaction_id,
                    run_id,
                    interaction_version
                ],
            )?,
        )?;
        Ok(RunState::new(run_id, run_version + 1, "running"))
    })
}

pub fn decide_approval(
    db: &Database,
    run_id: &str,
    owner: &str,
    run_version: i64,
    interaction_id: &str,
    interaction_version: i64,
    decision: ApprovalDecision,
) -> Result<RunState> {
    close_approval(
        db,
        run_id,
        owner,
        run_version,
        (interaction_id, interaction_version),
        None,
        ("resolved", Some(decision.sql())),
    )
}

pub fn invalidate_approval(
    db: &Database,
    run_id: &str,
    owner: &str,
    run_version: i64,
    interaction_id: &str,
    interaction_version: i64,
    invalidation: ApprovalInvalidation,
) -> Result<RunState> {
    close_approval(
        db,
        run_id,
        owner,
        run_version,
        (interaction_id, interaction_version),
        None,
        (invalidation.sql(), None),
    )
}

fn close_detached_approval(
    db: &Database,
    target: &DetachedApproval<'_>,
    outcome: (&str, Option<&str>),
) -> Result<RunState> {
    close_approval(
        db,
        target.run_id,
        target.owner,
        target.run_version,
        (target.interaction_id, target.interaction_version),
        Some((target.execution_id, target.tool_call_id)),
        outcome,
    )
}

pub fn decide_detached_approval(
    db: &Database,
    target: &DetachedApproval<'_>,
    decision: ApprovalDecision,
) -> Result<RunState> {
    close_detached_approval(db, target, ("resolved", Some(decision.sql())))
}

pub fn invalidate_detached_approval(
    db: &Database,
    target: &DetachedApproval<'_>,
) -> Result<RunState> {
    close_detached_approval(db, target, (ApprovalInvalidation::Superseded.sql(), None))
}

pub fn expire_detached_approval(db: &Database, target: &DetachedApproval<'_>) -> Result<RunState> {
    close_detached_approval(db, target, (ApprovalInvalidation::Expired.sql(), None))
}

fn validate_resolution(resolution: &str) -> Result<()> {
    ensure!(
        resolution.len() <= MAX_INTERACTION_REQUEST_BYTES,
        "AGENT_RUN_REQUEST_TOO_LARGE"
    );
    Ok(())
}

pub fn answer_live(
    db: &Database,
    run_id: &str,
    owner: &str,
    run_version: i64,
    interaction_id: &str,
    interaction_version: i64,
    resolution: &str,
) -> Result<RunState> {
    validate_resolution(resolution)?;
    immediate(db, |tx| {
        require_cas(tx, run_id, owner, tx.execute(
            "UPDATE agent_run_interactions SET status='resolved',resolution=?1,version=version+1
              WHERE interaction_id=?2 AND run_id=?3 AND kind='user_question' AND status='pending' AND version=?4
                AND EXISTS (SELECT 1 FROM agent_runs WHERE run_id=?3 AND execution_owner=?5
                            AND status='waiting_user' AND version=?6)",
            params![
                resolution,
                interaction_id,
                run_id,
                interaction_version,
                owner,
                run_version
            ],
        )?)?;
        require_cas(
            tx,
            run_id,
            owner,
            tx.execute(
                "UPDATE agent_runs SET status='running',version=version+1,
                    activity_at=datetime('now'),updated_at=datetime('now')
              WHERE run_id=?1 AND execution_owner=?2 AND status='waiting_user' AND version=?3",
                params![run_id, owner, run_version],
            )?,
        )?;
        Ok(RunState::new(run_id, run_version + 1, "running"))
    })
}

pub struct FinalizingEvidence<'a> {
    pub run_id: &'a str,
    /// The finalizing version used to look up the two messages.
    pub version: i64,
    pub user_message_complete: bool,
    pub assistant_message_complete: bool,
}

#[derive(Debug, Eq, PartialEq)]
pub enum RecoveryOutcome {
    Interrupted,
    Finalized {
        status: String,
        message_cleanup_incomplete: bool,
    },
    NeedsStopMessageReplay,
    Skipped {
        reason: &'static str,
    },
}

#[derive(Debug, Eq, PartialEq)]
pub struct RecoveryResult {
    pub run_id: String,
    pub version: i64,
    pub outcome: RecoveryOutcome,
}

fn recover_run_in_tx(
    tx: &Transaction<'_>,
    owner: &str,
    run: RunState,
    cancelled_target: bool,
    evidence: Option<&FinalizingEvidence<'_>>,
    interrupt_reason: InterruptReason,
) -> Result<RecoveryResult> {
    let RunState {
        run_id,
        version,
        status,
        ..
    } = run;
    let (version, outcome) = match (status.as_str(), evidence) {
        ("finalizing", None) => (
            version,
            RecoveryOutcome::Skipped {
                reason: "AGENT_RUN_FINALIZING_EVIDENCE_MISSING",
            },
        ),
        ("finalizing", Some(evidence))
            if evidence.user_message_complete && evidence.assistant_message_complete =>
        {
            let finished = finish_finalizing_in_tx(tx, &run_id, owner, version)?;
            (
                finished.version,
                RecoveryOutcome::Finalized {
                    status: finished.status,
                    message_cleanup_incomplete: finished.message_cleanup_incomplete,
                },
            )
        }
        ("finalizing", Some(_)) if cancelled_target => {
            (version, RecoveryOutcome::NeedsStopMessageReplay)
        }
        _ => {
            let interrupted =
                interrupt_in_tx(tx, &run_id, owner, &status, version, interrupt_reason)?;
            (interrupted.version, RecoveryOutcome::Interrupted)
        }
    };
    Ok(RecoveryResult {
        run_id,
        version,
        outcome,
    })
}

pub fn recover_finalizing(
    db: &Database,
    owner: &str,
    evidence: &FinalizingEvidence<'_>,
    interrupt_reason: InterruptReason,
    min_activity_age_secs: Option<u32>,
) -> Result<RecoveryResult> {
    immediate(db, |tx| {
        let target = tx
            .query_row(
                &format!(
                    "SELECT finalizing_target_status='cancelled',
                            {FINALIZING_ACTIVITY_OLD_ENOUGH_SQL}
                       FROM agent_runs
                      WHERE run_id=:run_id AND execution_owner=:owner
                        AND status='finalizing' AND version=:version"
                ),
                named_params! {
                    ":run_id": evidence.run_id,
                    ":owner": owner,
                    ":version": evidence.version,
                    ":min_age": min_activity_age_secs,
                },
                |row| Ok((row.get::<_, bool>(0)?, row.get::<_, bool>(1)?)),
            )
            .optional()?;
        let (cancelled_target, old_enough) = require_match(tx, evidence.run_id, owner, target)?;
        if !old_enough {
            return Ok(RecoveryResult {
                run_id: evidence.run_id.into(),
                version: evidence.version,
                outcome: RecoveryOutcome::Skipped {
                    reason: "AGENT_RUN_ACTIVITY_TOO_RECENT",
                },
            });
        }
        recover_run_in_tx(
            tx,
            owner,
            RunState::new(evidence.run_id, evidence.version, "finalizing"),
            cancelled_target,
            Some(evidence),
            interrupt_reason,
        )
    })
}

/// 終了時は中断した一回だけ、旧 owner の回収時は中断済みの回も含めて閉じる。
/// 承認は状態だけ cancelled にし、request と target_basis は終端まで残す。引数の全文が
/// 台帳に無く再開できない行だけは、中断と同じく空にする。
fn close_unresumable_approvals(
    tx: &Transaction<'_>,
    owner: &str,
    run_id: Option<&str>,
) -> Result<()> {
    let pending = {
        let mut stmt = tx.prepare(
            "SELECT i.interaction_id,i.tool_call_id,r.tool_call_ledger
               FROM agent_run_interactions i JOIN agent_runs r ON r.run_id=i.run_id
              WHERE i.status='pending' AND i.kind='approval' AND i.resolution IS NULL
                AND r.status='interrupted' AND r.execution_owner=?1
                AND (?2 IS NULL OR r.run_id=?2)",
        )?;
        let rows = stmt.query_map(params![owner, run_id], |row| {
            // 台帳は生のバイト列で読む。文字列でない値は、下で中身が壊れたものとして扱う。
            // 読込そのものの失敗は、ここの ? で取引ごと失敗させる。
            let ledger = match row.get_ref(2)? {
                rusqlite::types::ValueRef::Text(bytes) => Some(bytes.to_vec()),
                _ => None,
            };
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, ledger))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    for (interaction_id, tool_call_id, ledger) in pending {
        // 台帳の中身が壊れている（文字列でない・UTF-8 でない・JSON として読めない・項目が無い・
        // 引数が null）行は、再開できないものとして空にする。
        let has_args = ledger.is_some_and(|bytes| {
            serde_json::from_slice::<Vec<LedgerEntry>>(&bytes).is_ok_and(|entries| {
                latest_tool_call(&entries, &tool_call_id, true)
                    .or_else(|_| latest_tool_call(&entries, &tool_call_id, false))
                    .is_ok_and(|entry| !entry.canonical_args.is_null())
            })
        });
        let changed = if has_args {
            tx.execute(
                "UPDATE agent_run_interactions SET version=version+1,status='cancelled'
                  WHERE interaction_id=?1 AND status='pending' AND kind='approval'",
                [&interaction_id],
            )?
        } else {
            tx.execute(
                "UPDATE agent_run_interactions SET request='',resolution='',target_basis=NULL,
                        version=version+1,status='cancelled'
                  WHERE interaction_id=?1 AND status='pending' AND kind='approval'",
                [&interaction_id],
            )?
        };
        ensure!(changed == 1, "AGENT_RUN_VERSION_OR_STATUS_MISMATCH");
    }
    Ok(())
}

/// 承認待ちを引き継ぐ場合の回収。起動・作品切替で旧 owner を回収する場合は下の関数を使う。
/// Hold the owner's lock until the recovery transaction has committed or rolled back.
pub fn recover_owner(
    db: &Database,
    workspace: &Path,
    owner: &str,
    min_activity_age_secs: u32,
    finalizing_evidence: &[FinalizingEvidence<'_>],
) -> Result<Vec<RecoveryResult>> {
    recover_locked_owner(
        db,
        workspace,
        owner,
        min_activity_age_secs,
        finalizing_evidence,
        false,
    )
}

/// 起動・作品切替時の旧 owner の回収。lock を取れた時だけ、承認待ちを同じ取引で閉じる。
pub fn recover_other_process_owner(
    db: &Database,
    workspace: &Path,
    owner: &str,
    min_activity_age_secs: u32,
    finalizing_evidence: &[FinalizingEvidence<'_>],
) -> Result<Vec<RecoveryResult>> {
    recover_locked_owner(
        db,
        workspace,
        owner,
        min_activity_age_secs,
        finalizing_evidence,
        true,
    )
}

fn recover_locked_owner(
    db: &Database,
    workspace: &Path,
    owner: &str,
    min_activity_age_secs: u32,
    finalizing_evidence: &[FinalizingEvidence<'_>],
    close_approvals: bool,
) -> Result<Vec<RecoveryResult>> {
    let Some(_lock) = acquire_owner_lock(workspace, owner, true)? else {
        return Ok(Vec::new());
    };
    immediate(db, |tx| {
        let rows = {
            let mut stmt = tx.prepare(
                "SELECT run_id,version,status,COALESCE(finalizing_target_status='cancelled',0)
                   FROM agent_runs WHERE execution_owner=?1 AND status IN
                    ('running','waiting_user','waiting_approval','finalizing')
                    AND (unixepoch(activity_at)<=unixepoch('now')-?2 OR (?3 AND agent_runs.status!='finalizing' AND EXISTS (
                        SELECT 1 FROM agent_run_interactions i WHERE i.run_id=agent_runs.run_id
                          AND i.status='pending' AND i.kind='approval' AND i.resolution IS NULL
                    )))
                  ORDER BY run_id",
            )?;
            let rows = stmt.query_map(
                params![owner, min_activity_age_secs, close_approvals],
                |row| {
                    Ok((
                        RunState {
                            message_cleanup_incomplete: false,
                            run_id: row.get(0)?,
                            version: row.get(1)?,
                            status: row.get(2)?,
                        },
                        row.get::<_, bool>(3)?,
                    ))
                },
            )?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let results = rows
            .into_iter()
            .map(|(run, cancelled_target)| {
                let evidence = if run.status == "finalizing" {
                    finalizing_evidence
                        .iter()
                        .find(|item| item.run_id == run.run_id && item.version == run.version)
                } else {
                    None
                };
                recover_run_in_tx(
                    tx,
                    owner,
                    run,
                    cancelled_target,
                    evidence,
                    InterruptReason::AppShutdown,
                )
            })
            .collect::<Result<Vec<_>>>()?;
        if close_approvals {
            close_unresumable_approvals(tx, owner, None)?;
        }
        Ok(results)
    })
}

fn owner_lock_path(workspace: &Path, owner: &str) -> Result<std::path::PathBuf> {
    ensure!(
        !owner.is_empty()
            && owner
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_'),
        "AGENT_RUN_OWNER_ID_INVALID"
    );
    Ok(workspace
        .join(".grimodex/agent-run-owners")
        .join(format!("{owner}.lock")))
}

fn acquire_owner_lock(workspace: &Path, owner: &str, create: bool) -> Result<Option<File>> {
    let path = owner_lock_path(workspace, owner)?;
    if create {
        std::fs::create_dir_all(path.parent().context("AGENT_RUN_LOCK_PATH_INVALID")?)?;
    }
    let file = match OpenOptions::new()
        .read(true)
        .write(true)
        .create(create)
        .truncate(false)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if !create && error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(error)) => Err(error.into()),
    }
}

/// The returned file is the lease. Keep it open until this owner's runs are interrupted.
pub fn try_lock_owner(workspace: &Path, owner: &str) -> Result<File> {
    acquire_owner_lock(workspace, owner, true)?.context("AGENT_RUN_OWNER_LOCK_BUSY")
}

/// An informational probe. Recovery acquires and holds its own lock.
pub fn owner_lock_is_available(workspace: &Path, owner: &str) -> Result<bool> {
    Ok(acquire_owner_lock(workspace, owner, true)?.is_some())
}

/// Scrub a disposable SQLite copy, removing it on failure so unsanitized data cannot be retained.
pub fn scrub_snapshot_copy(path: &Path) -> Result<()> {
    let result = (|| -> Result<()> {
        let mut conn =
            Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        if scrub_snapshot_copy_on_connection(&mut conn)? {
            conn.execute_batch("VACUUM")?;
        }
        Ok(())
    })();
    if let Err(error) = result {
        if let Err(cleanup) = std::fs::remove_file(path) {
            if cleanup.kind() != std::io::ErrorKind::NotFound {
                anyhow::bail!("AGENT_RUN_SNAPSHOT_CLEANUP_FAILED: {cleanup}; scrub: {error:#}");
            }
        }
        anyhow::bail!("AGENT_RUN_SNAPSHOT_SCRUB_FAILED: {error:#}");
    }
    Ok(())
}

pub(crate) fn scrub_snapshot_copy_on_connection(conn: &mut Connection) -> Result<bool> {
    scrub_copy(conn, true)
}

pub(crate) fn scrub_copy(conn: &mut Connection, clean_messages: bool) -> Result<bool> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_runs')",
        [],
        |row| row.get(0),
    )?;
    if !exists {
        return Ok(false);
    }
    // 匿名の写しでも、出典の解除だけを巻き戻せるようにする。
    let disposable = clean_messages
        && conn.query_row("PRAGMA journal_mode", [], |row| row.get::<_, String>(0))? == "off";
    if disposable {
        conn.pragma_update(None, "journal_mode", "MEMORY")?;
    }
    conn.pragma_update(None, "secure_delete", "ON")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let before = tx.total_changes();
    let pending = if clean_messages {
        message_cleanup::scrub_copy(&tx)?
    } else {
        Default::default()
    };
    let messages_changed = tx.total_changes() != before;
    let runs = tx.execute(
        "UPDATE agent_runs SET checkpoint=NULL,checkpoint_step=0,checkpoint_digest=NULL,
                tool_call_ledger='[]',
                status=CASE WHEN status IN ('completed','failed','cancelled','discarded') THEN status ELSE 'interrupted' END,
                interrupt_reason=CASE WHEN status IN ('completed','failed','cancelled','discarded') THEN interrupt_reason ELSE 'copied_snapshot' END,
                resumable=CASE WHEN status IN ('completed','failed','cancelled','discarded') THEN resumable ELSE 0 END,
                not_resumable_reason=CASE WHEN status IN ('completed','failed','cancelled','discarded') THEN not_resumable_reason ELSE 'restored_from_copy' END,
                version=CASE WHEN status IN ('completed','failed','cancelled','discarded') THEN version ELSE version+1 END,
                activity_at=CASE WHEN status IN ('completed','failed','cancelled','discarded') THEN activity_at ELSE datetime('now') END
          WHERE checkpoint IS NOT NULL OR checkpoint_step != 0 OR checkpoint_digest IS NOT NULL
             OR tool_call_ledger != '[]'
             OR (status NOT IN ('completed','failed','cancelled','discarded')
                 AND (status != 'interrupted' OR interrupt_reason IS NOT 'copied_snapshot'
                      OR resumable != 0 OR not_resumable_reason IS NOT 'restored_from_copy'))",
        [],
    )?;
    // 写しにも、破棄済みの空行を取り除くための ID だけを引き継ぐ。
    for (run, ids) in pending.discarded {
        mastra_steps::retain_message_ids(&tx, &run, ids)?;
    }
    let interactions = tx.execute(
        "UPDATE agent_run_interactions SET request='',resolution='',target_basis=NULL
          WHERE request != '' OR resolution IS NOT '' OR target_basis IS NOT NULL",
        [],
    )?;
    // Pre-MP-9 images may have only the message-owned parts table, or no
    // parts table at all. Both can still pass through pre-migration snapshots.
    let has_run_parts: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('mastra_message_parts') WHERE name='run_id')",
        [],
        |row| row.get(0),
    )?;
    let steps = if has_run_parts {
        // Every nonterminal run in this copy is now interrupted. Keep final
        // digests and ordinary history; only the unfinished step rows go.
        tx.execute(
            "DELETE FROM mastra_message_parts
              WHERE run_id IN (SELECT run_id FROM agent_runs WHERE status='interrupted')",
            [],
        )?
    } else {
        0
    };
    // 本文を空にした行が残る回は、写しでは破棄した回にして記憶の履歴から外す。
    // 途中の行を消した後に状態を変える。
    for (run, ids) in pending.emptied {
        tx.execute(CLEAR_TERMINAL_INTERACTIONS_SQL, [&run])?;
        tx.execute(
            "UPDATE agent_runs SET status='discarded',terminal_reason='discarded_by_author'
              WHERE run_id=?1",
            [&run],
        )?;
        mastra_steps::retain_message_ids(&tx, &run, ids)?;
    }
    tx.commit()?;
    if disposable {
        conn.pragma_update(None, "journal_mode", "OFF")?;
    }
    Ok(messages_changed || runs != 0 || interactions != 0 || steps != 0)
}
