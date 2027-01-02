//! Main-only AgentRun operations and the Native workspace owner lock.

use std::collections::BTreeSet;
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use anyhow::Context;
use grimodex_db::agent_runs::{
    self as db_runs, ActiveStatus, AnalysisReadBasisEntryV1, ApprovalDecision,
    ApprovalInvalidation, CapabilityState, ClaimAnswer, ClaimRequest, ExecutionState,
    FinalizingEvidence, FinalizingRun, InterruptReason, LedgerEntry, NotResumableReason,
    OpenApproval, OpenQuestion, RecoveryOutcome, RecoveryResult, ResumeBlockReason, ResumeGate,
    RunRoute, RunStart, RunState, RunStatus, TerminalOutcome, ToolCallUpdate, ToolCommitEvidence,
    UnfinishedRun,
};
use grimodex_db::mastra_memory::{message_write_with_owner, MessageWriteCommand};
use grimodex_db::Database;
use napi::{Env, JsObject, Result};
use napi_derive::napi;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;

use crate::{
    from_wire,
    memory_task::{pending_memory_work, pending_workspace_work, run_memory_payload},
    Backend,
};

/// この process で作った owner の id。Backend が 1 つであることは Native では保証しないため、
/// process 全体で 1 つだけ持つ。DB と log には書かない。
static PROCESS_OWNER_IDS: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

pub(crate) struct WorkspaceOwner {
    path: PathBuf,
    id: String,
    _lock: File,
}

impl WorkspaceOwner {
    fn current(slot: &Mutex<Option<Arc<Self>>>, path: &Path) -> anyhow::Result<Option<Arc<Self>>> {
        // 同じ workspace の既存 owner を保持し、読み取りによる lock file の作成を避ける。
        Ok(slot
            .lock()
            .map_err(|_| anyhow::anyhow!("AgentRun owner の状態を取得できません"))?
            .as_ref()
            .filter(|owner| owner.path == path)
            .cloned())
    }

    fn acquire(slot: &Mutex<Option<Arc<Self>>>, path: &Path) -> anyhow::Result<Arc<Self>> {
        let mut current = slot
            .lock()
            .map_err(|_| anyhow::anyhow!("AgentRun owner state lock poisoned"))?;
        if let Some(owner) = current.as_ref().filter(|owner| owner.path == path) {
            return Ok(Arc::clone(owner));
        }
        let id = uuid::Uuid::new_v4().to_string();
        PROCESS_OWNER_IDS
            .lock()
            .map_err(|_| anyhow::anyhow!("AgentRun owner state lock poisoned"))?
            .insert(id.clone());
        let lock = db_runs::try_lock_owner(path, &id)?;
        let owner = Arc::new(Self {
            path: path.to_path_buf(),
            id,
            _lock: lock,
        });
        *current = Some(Arc::clone(&owner));
        Ok(owner)
    }

    fn takeover_owner(&self, db: &Database, run_id: &str) -> anyhow::Result<String> {
        let previous = row_owner(db, run_id)?;
        // 閉鎖できなかった承認を、再開や置き換えで引き継がない。
        anyhow::ensure!(
            previous == self.id || db_runs::get_pending_approval(db, run_id)?.is_none(),
            "AGENT_RUN_UNFINISHED_SESSION_EXISTS"
        );
        Ok(previous)
    }

    fn lock_foreign_owner(&self, id: &str) -> anyhow::Result<Option<File>> {
        if id == self.id {
            return Ok(None);
        }
        db_runs::try_lock_owner(&self.path, id).map(Some)
    }

    fn recover_finalizing(
        &self,
        db: &Database,
        evidence: &FinalizingEvidence<'_>,
        reason: InterruptReason,
        min_activity_age_secs: Option<u32>,
    ) -> anyhow::Result<RecoveryResult> {
        let old_owner = row_owner(db, evidence.run_id)?;
        let min_age = if old_owner == self.id {
            None
        } else {
            Some(min_activity_age_secs.context("AGENT_RUN_ACTIVITY_AGE_REQUIRED")?)
        };
        let _lock = self.lock_foreign_owner(&old_owner)?;
        db_runs::recover_finalizing(db, &old_owner, evidence, reason, min_age)
    }
}

impl Backend {
    fn agent_run_operation<P, T>(
        &self,
        env: Env,
        payload: Value,
        operation: impl FnOnce(&Database, &WorkspaceOwner, P) -> anyhow::Result<T> + Send + 'static,
    ) -> Result<JsObject>
    where
        P: DeserializeOwned + Send + 'static,
        T: Serialize + Send + 'static,
    {
        let state = Arc::clone(&self.state);
        env.spawn_future(pending_memory_work(
            &self.state,
            move || from_wire("payload", payload),
            move |workspace, payload| {
                let owner = WorkspaceOwner::acquire(&state.agent_run_owner, workspace.path())?;
                operation(workspace.db(), &owner, payload)
            },
        ))
    }

    fn agent_run_read<T>(
        &self,
        env: Env,
        payload: Value,
        read: fn(&Database, &str, Option<&str>) -> anyhow::Result<T>,
    ) -> Result<JsObject>
    where
        T: Serialize + Send + 'static,
    {
        let state = Arc::clone(&self.state);
        env.spawn_future(pending_memory_work(
            &self.state,
            move || {
                match payload {
                    Value::Object(_) => serde_json::from_value::<RunIdPayload>(payload).ok(),
                    _ => None,
                }
                .context("AgentRun の読み取り引数が不正です")
                .map_err(Into::into)
            },
            move |workspace, input| {
                let owner = WorkspaceOwner::current(&state.agent_run_owner, workspace.path())?;
                let caller = owner.as_ref().map(|owner| owner.id.as_str());
                read(workspace.db(), &input.run_id, caller)
            },
        ))
    }
}

fn row_owner(db: &Database, run_id: &str) -> anyhow::Result<String> {
    Ok(require_run_status(db, run_id)?.execution_owner)
}

fn require_run_status(db: &Database, run_id: &str) -> anyhow::Result<RunStatus> {
    db_runs::get_run_status(db, run_id)?.context("AGENT_RUN_NOT_FOUND")
}

#[derive(Deserialize)]
#[serde(remote = "RunRoute", rename_all = "snake_case")]
enum RunRouteWire {
    Legacy,
    Mastra,
    Cli,
    CodexApp,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StartPayload {
    run_id: String,
    project_id: String,
    chat_session_id: String,
    turn_id: String,
    #[serde(with = "RunRouteWire")]
    route: RunRoute,
    #[serde(default)]
    mastra_memory_turn: bool,
    origin_user_message_id: String,
    origin_assistant_message_id: Option<String>,
    model_provider_id: String,
    model_id: String,
    endpoint_hash: String,
}

impl StartPayload {
    fn with_owner<'a>(&'a self, owner: &'a str) -> RunStart<'a> {
        RunStart {
            run_id: &self.run_id,
            project_id: &self.project_id,
            chat_session_id: &self.chat_session_id,
            turn_id: &self.turn_id,
            route: self.route,
            mastra_memory_turn: self.mastra_memory_turn,
            origin_user_message_id: &self.origin_user_message_id,
            origin_assistant_message_id: self.origin_assistant_message_id.as_deref(),
            model_provider_id: &self.model_provider_id,
            model_id: &self.model_id,
            endpoint_hash: &self.endpoint_hash,
            execution_owner: owner,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct InitialCheckpointPayload {
    checkpoint: Value,
    digest: String,
}

#[derive(Deserialize)]
#[serde(try_from = "Value")]
struct StartWithCheckpointPayload {
    run: StartPayload,
    initial_checkpoint: Option<InitialCheckpointPayload>,
}

impl TryFrom<Value> for StartWithCheckpointPayload {
    type Error = anyhow::Error;

    fn try_from(mut payload: Value) -> anyhow::Result<Self> {
        let initial_checkpoint = payload
            .as_object_mut()
            .and_then(|object| object.remove("initialCheckpoint"));
        let run = if initial_checkpoint.is_some() && payload["mastraMemoryTurn"] == true {
            serde_json::from_value(payload)
                .ok()
                .context("AGENT_RUN_CHECKPOINT_INVALID")?
        } else {
            serde_json::from_value(payload)?
        };
        let initial_checkpoint = initial_checkpoint
            .map(|value| {
                match value {
                    Value::Object(_) => serde_json::from_value(value).ok(),
                    _ => None,
                }
                .context("AGENT_RUN_CHECKPOINT_INVALID")
            })
            .transpose()?;
        Ok(Self {
            run,
            initial_checkpoint,
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SupersedingPayload {
    old_run_id: String,
    old_version: i64,
    new_run: StartPayload,
}

#[derive(Deserialize)]
#[serde(remote = "ActiveStatus", rename_all = "snake_case")]
enum ActiveStatusWire {
    Running,
    WaitingUser,
    WaitingApproval,
}

#[derive(Deserialize)]
#[serde(remote = "InterruptReason", rename_all = "snake_case")]
enum InterruptReasonWire {
    AppShutdown,
    RendererLost,
    WorkspaceSwitched,
    ProfileSwitched,
    QuestionTimeout,
    ApprovalTimeout,
}

#[derive(Deserialize)]
#[serde(remote = "TerminalOutcome", rename_all = "snake_case")]
enum TerminalOutcomeWire {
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InterruptPayload {
    run_id: String,
    #[serde(with = "ActiveStatusWire")]
    expected_status: ActiveStatus,
    version: i64,
    #[serde(with = "InterruptReasonWire")]
    reason: InterruptReason,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BeginFinalizingPayload {
    run_id: String,
    #[serde(with = "ActiveStatusWire")]
    expected_status: ActiveStatus,
    version: i64,
    #[serde(with = "TerminalOutcomeWire")]
    target: TerminalOutcome,
    assistant_message_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunVersionPayload {
    run_id: String,
    version: i64,
    reply_only: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FinishFinalizingPayload {
    run_id: String,
    version: i64,
    min_activity_age_secs: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FinishWithoutMessagesPayload {
    run_id: String,
    expected_version: i64,
    #[serde(with = "TerminalOutcomeWire")]
    target: TerminalOutcome,
}

#[derive(Deserialize)]
#[serde(remote = "ResumeBlockReason", rename_all = "snake_case")]
enum ResumeBlockReasonWire {
    LicenseRestricted,
    AiPolicy,
    ProfileEgress,
    RouteUnavailable,
    ProviderUnavailable,
    ModelUnavailable,
    EndpointChanged,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum ClaimGatePayload {
    Allowed {},
    Blocked {
        #[serde(with = "ResumeBlockReasonWire")]
        detail: ResumeBlockReason,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClaimAnswerPayload {
    interaction_id: String,
    interaction_version: i64,
    resolution: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClaimPayload {
    run_id: String,
    expected_version: i64,
    request_id: String,
    gate: ClaimGatePayload,
    answer: Option<ClaimAnswerPayload>,
}

#[derive(Deserialize)]
#[serde(remote = "LedgerEntry", rename_all = "camelCase", deny_unknown_fields)]
struct LedgerEntryWire {
    tool_call_id: String,
    name: String,
    canonical_args: Value,
    args_digest: String,
    execution_id: String,
    chat_message_id: String,
    main_owned_provenance_id: String,
    model: String,
    capability_state: CapabilityState,
    execution_state: ExecutionState,
}

#[derive(Deserialize)]
#[serde(transparent)]
struct LedgerEntryPayload(#[serde(with = "LedgerEntryWire")] LedgerEntry);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AppendToolCallsPayload {
    run_id: String,
    entries: Vec<LedgerEntryPayload>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateToolCallPayload {
    run_id: String,
    execution_id: String,
    tool_call_id: String,
    main_owned_provenance_id: Option<String>,
    capability_state: Option<CapabilityState>,
    execution_state: Option<ExecutionState>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadToolCommitEvidencePayload {
    run_id: String,
    execution_id: String,
    tool_call_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CheckpointPayload {
    run_id: String,
    step: i64,
    checkpoint: Value,
    digest: String,
}

#[derive(Deserialize)]
#[serde(remote = "NotResumableReason", rename_all = "snake_case")]
enum NotResumableReasonWire {
    CheckpointWriteFailed,
    LedgerWriteFailed,
    HiddenSourceRead,
    RouteUnsupported,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NotResumablePayload {
    run_id: String,
    expected_status: String,
    #[serde(with = "NotResumableReasonWire")]
    reason: NotResumableReason,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunIdPayload {
    run_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadFinalizingOriginPayload {
    run_id: String,
    min_activity_age_secs: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AuditExecutionIdPayload {
    run_id: String,
    execution_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChatSessionIdPayload {
    chat_session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenQuestionPayload {
    run_id: String,
    interaction_id: String,
    expected_version: i64,
    execution_id: String,
    tool_call_id: String,
    args_digest: String,
    request: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AnswerPayload {
    run_id: String,
    run_version: i64,
    interaction_id: String,
    interaction_version: i64,
    resolution: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenApprovalPayload {
    run_id: String,
    interaction_id: String,
    expected_version: i64,
    execution_id: String,
    tool_call_id: String,
    tool_name: String,
    args_digest: String,
    request: String,
    target_basis: Option<Vec<AnalysisReadBasisEntryV1>>,
}

#[derive(Deserialize)]
#[serde(remote = "ApprovalDecision", rename_all = "snake_case")]
enum ApprovalDecisionWire {
    Approved,
    Rejected,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DecideApprovalPayload {
    run_id: String,
    run_version: i64,
    interaction_id: String,
    interaction_version: i64,
    #[serde(with = "ApprovalDecisionWire")]
    decision: ApprovalDecision,
}

#[derive(Deserialize)]
#[serde(remote = "ApprovalInvalidation", rename_all = "snake_case")]
enum ApprovalInvalidationWire {
    Superseded,
    Expired,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InvalidateApprovalPayload {
    run_id: String,
    run_version: i64,
    interaction_id: String,
    interaction_version: i64,
    #[serde(with = "ApprovalInvalidationWire")]
    invalidation: ApprovalInvalidation,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DetachedApprovalPayload {
    run_id: String,
    run_version: i64,
    interaction_id: String,
    interaction_version: i64,
    execution_id: String,
    tool_call_id: String,
}

impl DetachedApprovalPayload {
    fn with_owner<'a>(&'a self, owner: &'a str) -> db_runs::DetachedApproval<'a> {
        db_runs::DetachedApproval {
            run_id: &self.run_id,
            owner,
            run_version: self.run_version,
            interaction_id: &self.interaction_id,
            interaction_version: self.interaction_version,
            execution_id: &self.execution_id,
            tool_call_id: &self.tool_call_id,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DecideDetachedApprovalPayload {
    #[serde(with = "ApprovalDecisionWire")]
    decision: ApprovalDecision,
    #[serde(flatten)]
    target: DetachedApprovalPayload,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EvidencePayload {
    run_id: String,
    version: i64,
    user_message_complete: bool,
    assistant_message_complete: bool,
}

impl EvidencePayload {
    fn as_evidence(&self) -> FinalizingEvidence<'_> {
        FinalizingEvidence {
            run_id: &self.run_id,
            version: self.version,
            user_message_complete: self.user_message_complete,
            assistant_message_complete: self.assistant_message_complete,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecoverPayload {
    min_activity_age_secs: u32,
    finalizing_evidence: Vec<EvidencePayload>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecoverFinalizingPayload {
    run_id: String,
    version: i64,
    user_message_complete: bool,
    assistant_message_complete: bool,
    #[serde(with = "InterruptReasonWire")]
    reason: InterruptReason,
    min_activity_age_secs: Option<u32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RunStateWire {
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    message_cleanup_incomplete: bool,
    run_id: String,
    version: i64,
    status: String,
}

impl From<RunState> for RunStateWire {
    fn from(state: RunState) -> Self {
        Self {
            run_id: state.run_id,
            version: state.version,
            status: state.status,
            message_cleanup_incomplete: state.message_cleanup_incomplete,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenInteractionWire {
    #[serde(flatten)]
    run: RunStateWire,
    interaction_version: i64,
}

impl From<RunState> for OpenInteractionWire {
    fn from(state: RunState) -> Self {
        Self {
            run: state.into(),
            interaction_version: 0,
        }
    }
}

#[derive(Serialize)]
struct SupersedingWire {
    discarded: RunStateWire,
    started: RunStateWire,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PendingApprovalWire {
    interaction_id: String,
    execution_id: String,
    interaction_version: i64,
    tool_call_id: String,
    tool_name: String,
    args_digest: String,
    target_basis: Option<Vec<AnalysisReadBasisEntryV1>>,
}

#[derive(Serialize)]
#[serde(remote = "RecoveryOutcome", tag = "outcome", rename_all = "snake_case")]
enum RecoveryOutcomeWire {
    Interrupted,
    Finalized {
        status: String,
        #[serde(
            rename = "messageCleanupIncomplete",
            skip_serializing_if = "std::ops::Not::not"
        )]
        message_cleanup_incomplete: bool,
    },
    NeedsStopMessageReplay,
    Skipped {
        reason: &'static str,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryWire {
    run_id: String,
    version: i64,
    #[serde(flatten, with = "RecoveryOutcomeWire")]
    outcome: RecoveryOutcome,
}

impl From<RecoveryResult> for RecoveryWire {
    fn from(result: RecoveryResult) -> Self {
        Self {
            run_id: result.run_id,
            version: result.version,
            outcome: result.outcome,
        }
    }
}

#[derive(Serialize)]
#[serde(untagged)]
enum FinishFinalizingWire {
    Finished(RunStateWire),
    Recovery(RecoveryWire),
}

#[derive(Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
enum OwnerRecoveryWire {
    Recovered { results: Vec<RecoveryWire> },
    Failed { reason: &'static str },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FinalizingWire {
    run_id: String,
    target_status: String,
    target_reason: String,
    origin_user_message_id: String,
    origin_assistant_message_id: String,
    version: i64,
    owned_by_caller: bool,
}

impl FinalizingWire {
    fn from_run(run: FinalizingRun, owner_id: &str) -> Self {
        Self {
            run_id: run.run_id,
            target_status: run.target_status,
            target_reason: run.target_reason,
            origin_user_message_id: run.origin_user_message_id,
            origin_assistant_message_id: run.origin_assistant_message_id,
            version: run.version,
            owned_by_caller: run.execution_owner == owner_id,
        }
    }
}

#[derive(Serialize)]
#[serde(remote = "UnfinishedRun", rename_all = "camelCase")]
struct UnfinishedRunWire {
    run_id: String,
    project_id: String,
    chat_session_id: String,
    turn_id: String,
    status: String,
    version: i64,
    interrupt_reason: Option<String>,
    finalizing_target_status: Option<String>,
    origin_user_message_id: String,
    origin_assistant_message_id: Option<String>,
    activity_at: String,
}

#[derive(Serialize)]
#[serde(transparent)]
struct OwnedRunWire(#[serde(with = "UnfinishedRunWire")] UnfinishedRun);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RunStatusWire {
    run_id: String,
    project_id: String,
    chat_session_id: String,
    status: String,
    version: i64,
    resumable: bool,
    terminal_reason: Option<String>,
    interrupt_reason: Option<String>,
    not_resumable_reason: Option<String>,
    resume_block_detail: Option<String>,
    finalizing_target_reason: Option<String>,
    owned_by_caller: bool,
}

impl RunStatusWire {
    fn from_run(run: RunStatus, owner_id: &str) -> Self {
        Self {
            run_id: run.run_id,
            project_id: run.project_id,
            chat_session_id: run.chat_session_id,
            status: run.status,
            version: run.version,
            resumable: run.resumable,
            terminal_reason: run.terminal_reason,
            interrupt_reason: run.interrupt_reason,
            not_resumable_reason: run.not_resumable_reason,
            resume_block_detail: run.resume_block_detail,
            finalizing_target_reason: run.finalizing_target_reason,
            owned_by_caller: run.execution_owner == owner_id,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmptyPayload {}

// serde の型エラーには入力本文が含まれ得る。段操作では値を返さない。
fn step_payload<T: DeserializeOwned + Serialize>(payload: Value) -> anyhow::Result<T> {
    let input = T::deserialize(&payload)
        .ok()
        .context("MASTRA_STEP_PAYLOAD_INVALID")?;
    anyhow::ensure!(
        serde_json::to_value(&input)? == payload,
        "MASTRA_STEP_PAYLOAD_INVALID"
    );
    Ok(input)
}

#[napi]
impl Backend {
    /// Main-only typed Mastra memory access. This is intentionally absent from renderer IPC.
    #[napi(ts_return_type = "Promise<string>")]
    pub fn memory_message_write(&self, env: Env, payload: Value) -> Result<JsObject> {
        let state = Arc::clone(&self.state);
        env.spawn_future(pending_memory_work(
            &self.state,
            move || from_wire("payload", payload),
            move |workspace, request| {
                let owner = match &request {
                    MessageWriteCommand::Save {
                        run_id: Some(_), ..
                    } => WorkspaceOwner::current(&state.agent_run_owner, workspace.path())?,
                    _ => None,
                };
                let result = message_write_with_owner(
                    workspace.db(),
                    request,
                    owner.as_ref().map(|owner| owner.id.as_str()),
                )?;
                if let Some(count) = result.get("refusedNewMessages").and_then(Value::as_u64) {
                    eprintln!("Mastra memory: refused new messages: {count}");
                }
                Ok(result)
            },
        ))
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn memory_step_open(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input| {
            db_runs::open_mastra_step(db, &owner.id, step_payload(input)?)
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn memory_step_fill(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input| {
            db_runs::fill_mastra_step(db, &owner.id, step_payload(input)?)
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn memory_step_close(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input| {
            db_runs::close_mastra_step(db, &owner.id, step_payload(input)?)
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn memory_step_open_read(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input| {
            db_runs::read_open_mastra_step(db, &owner.id, step_payload(input)?)
        })
    }

    /// Persist one Mastra step under the pinned workspace and its AgentRun owner.
    #[napi(ts_return_type = "Promise<string>")]
    pub fn memory_step_persist(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: Value| {
            // 既存の owner 拒否と sourceBasis: null の扱いは変えない。
            anyhow::ensure!(input.get("owner").is_none(), "unknown field `owner`");
            let step = serde_json::from_value(input)
                .ok()
                .context("MASTRA_STEP_PAYLOAD_INVALID")?;
            db_runs::persist_mastra_step(db, &owner.id, step)
        })
    }

    /// Read one Mastra step under the pinned workspace and its AgentRun owner.
    #[napi(ts_return_type = "Promise<string>")]
    pub fn memory_step_read(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input| {
            db_runs::read_mastra_step(db, &owner.id, step_payload(input)?)
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_start(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(
            env,
            payload,
            |db, owner, input: StartWithCheckpointPayload| {
                let run = input.run.with_owner(&owner.id);
                match input.initial_checkpoint {
                    Some(initial) => db_runs::start_run_with_checkpoint(
                        db,
                        &run,
                        &initial.checkpoint,
                        &initial.digest,
                    ),
                    None => db_runs::start_run(db, &run),
                }
                .map(RunStateWire::from)
            },
        )
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_start_superseding(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: SupersedingPayload| {
            let old_owner = owner.takeover_owner(db, &input.old_run_id)?;
            let result = db_runs::start_superseding_run(
                db,
                &input.old_run_id,
                &old_owner,
                input.old_version,
                &input.new_run.with_owner(&owner.id),
            )?;
            Ok(SupersedingWire {
                discarded: result.discarded.into(),
                started: result.started.into(),
            })
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_interrupt(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: InterruptPayload| {
            db_runs::interrupt_run(
                db,
                &input.run_id,
                &owner.id,
                input.expected_status,
                input.version,
                input.reason,
            )
            .map(RunStateWire::from)
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_begin_finalizing(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: BeginFinalizingPayload| {
            db_runs::begin_finalizing(
                db,
                &input.run_id,
                &owner.id,
                input.expected_status,
                input.version,
                input.target,
                &input.assistant_message_id,
            )
            .map(RunStateWire::from)
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_finish_finalizing(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: FinishFinalizingPayload| {
            // Finishing confirms both messages are saved, so the interrupt reason is unused.
            let evidence = FinalizingEvidence {
                run_id: &input.run_id,
                version: input.version,
                user_message_complete: true,
                assistant_message_complete: true,
            };
            let result = owner.recover_finalizing(
                db,
                &evidence,
                InterruptReason::RendererLost,
                input.min_activity_age_secs,
            )?;
            Ok(match result.outcome {
                RecoveryOutcome::Finalized {
                    status,
                    message_cleanup_incomplete,
                } => FinishFinalizingWire::Finished(RunStateWire {
                    run_id: result.run_id,
                    version: result.version,
                    status,
                    message_cleanup_incomplete,
                }),
                _ => FinishFinalizingWire::Recovery(result.into()),
            })
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_finish_without_messages(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(
            env,
            payload,
            |db, owner, input: FinishWithoutMessagesPayload| {
                db_runs::finish_run_without_messages(
                    db,
                    &input.run_id,
                    &owner.id,
                    input.expected_version,
                    input.target,
                )
                .map(RunStateWire::from)
            },
        )
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_discard(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, _, input: RunVersionPayload| {
            let owner = row_owner(db, &input.run_id)?;
            let state = if input.reply_only == Some(true) {
                db_runs::discard_run_reply_only(db, &input.run_id, &owner, input.version)?
            } else {
                db_runs::discard_run(db, &input.run_id, &owner, input.version)?
            };
            Ok(RunStateWire::from(state))
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_discard_unfinished(&self, env: Env, payload: Value) -> Result<JsObject> {
        let state = Arc::clone(&self.state);
        env.spawn_future(pending_memory_work(
            &self.state,
            move || {
                if payload.get("replyOnly").is_some() {
                    return Err(anyhow::anyhow!("unknown field `replyOnly`").into());
                }
                from_wire::<RunVersionPayload>("payload", payload)
            },
            move |workspace, input| {
                let _owner = WorkspaceOwner::current(&state.agent_run_owner, workspace.path())?;
                let db = workspace.db();
                let run = db_runs::get_run_status(db, &input.run_id)?
                    .filter(|run| run.version == input.version)
                    .context("AGENT_RUN_VERSION_OR_STATUS_MISMATCH")?;
                let owner_is_this_process = PROCESS_OWNER_IDS
                    .lock()
                    .map_err(|_| anyhow::anyhow!("AgentRun owner state lock poisoned"))?
                    .contains(&run.execution_owner);
                db_runs::discard_unfinished_by_author(
                    db,
                    workspace.path(),
                    &input.run_id,
                    input.version,
                    owner_is_this_process,
                )
                .map(RunStateWire::from)
            },
        ))
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_claim(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: ClaimPayload| {
            let old_owner = owner.takeover_owner(db, &input.run_id)?;
            let gate = match &input.gate {
                ClaimGatePayload::Allowed {} => ResumeGate::Allowed,
                ClaimGatePayload::Blocked { detail } => ResumeGate::Blocked(*detail),
            };
            let answer = input.answer.as_ref().map(|answer| ClaimAnswer {
                interaction_id: &answer.interaction_id,
                expected_version: answer.interaction_version,
                resolution: &answer.resolution,
            });
            let result = db_runs::claim_run(
                db,
                ClaimRequest {
                    run_id: &input.run_id,
                    old_owner: &old_owner,
                    new_owner: &owner.id,
                    expected_version: input.expected_version,
                    request_id: &input.request_id,
                    gate,
                    answer: answer.as_ref(),
                },
            )?;
            Ok(result.map(RunStateWire::from))
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_append_tool_calls(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: AppendToolCallsPayload| {
            let entries = input.entries.into_iter().map(|entry| entry.0).collect();
            db_runs::append_tool_calls(db, &input.run_id, &owner.id, entries)
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_add_audit_execution_id(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: AuditExecutionIdPayload| {
            db_runs::add_audit_execution_id(db, &input.run_id, &owner.id, &input.execution_id)
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_update_tool_call(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: UpdateToolCallPayload| {
            db_runs::update_tool_call(
                db,
                ToolCallUpdate {
                    run_id: &input.run_id,
                    owner: &owner.id,
                    execution_id: &input.execution_id,
                    tool_call_id: &input.tool_call_id,
                    main_owned_provenance_id: input.main_owned_provenance_id.as_deref(),
                    capability_state: input.capability_state,
                    execution_state: input.execution_state,
                },
            )
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_write_checkpoint(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: CheckpointPayload| {
            db_runs::write_checkpoint(
                db,
                &input.run_id,
                &owner.id,
                input.step,
                &input.checkpoint,
                &input.digest,
            )
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_mark_not_resumable(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: NotResumablePayload| {
            anyhow::ensure!(
                matches!(
                    input.expected_status.as_str(),
                    "running" | "waiting_user" | "waiting_approval" | "finalizing" | "interrupted"
                ),
                "AGENT_RUN_VERSION_OR_STATUS_MISMATCH"
            );
            let old_owner = if input.expected_status == "interrupted" {
                Some(row_owner(db, &input.run_id)?)
            } else {
                None
            };
            db_runs::mark_not_resumable(
                db,
                &input.run_id,
                old_owner.as_deref().unwrap_or(&owner.id),
                &input.expected_status,
                input.reason,
            )
            .map(RunStateWire::from)
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_touch_activity(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: RunIdPayload| {
            db_runs::touch_activity(db, &input.run_id, &owner.id)
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_open_question(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: OpenQuestionPayload| {
            db_runs::open_user_question(
                db,
                &OpenQuestion {
                    run_id: &input.run_id,
                    interaction_id: &input.interaction_id,
                    owner: &owner.id,
                    expected_version: input.expected_version,
                    execution_id: &input.execution_id,
                    tool_call_id: &input.tool_call_id,
                    args_digest: &input.args_digest,
                    request: &input.request,
                },
            )
            .map(OpenInteractionWire::from)
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_answer(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: AnswerPayload| {
            db_runs::answer_live(
                db,
                &input.run_id,
                &owner.id,
                input.run_version,
                &input.interaction_id,
                input.interaction_version,
                &input.resolution,
            )
            .map(RunStateWire::from)
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_open_approval(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: OpenApprovalPayload| {
            db_runs::open_approval(
                db,
                &OpenApproval {
                    run_id: &input.run_id,
                    interaction_id: &input.interaction_id,
                    owner: &owner.id,
                    expected_version: input.expected_version,
                    execution_id: &input.execution_id,
                    tool_call_id: &input.tool_call_id,
                    tool_name: &input.tool_name,
                    args_digest: &input.args_digest,
                    request: &input.request,
                    target_basis: input.target_basis.as_deref(),
                },
            )
            .map(OpenInteractionWire::from)
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_decide_approval(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: DecideApprovalPayload| {
            db_runs::decide_approval(
                db,
                &input.run_id,
                &owner.id,
                input.run_version,
                &input.interaction_id,
                input.interaction_version,
                input.decision,
            )
            .map(RunStateWire::from)
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_invalidate_approval(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(
            env,
            payload,
            |db, owner, input: InvalidateApprovalPayload| {
                db_runs::invalidate_approval(
                    db,
                    &input.run_id,
                    &owner.id,
                    input.run_version,
                    &input.interaction_id,
                    input.interaction_version,
                    input.invalidation,
                )
                .map(RunStateWire::from)
            },
        )
    }

    /// Mastra の回を実行中のまま、承認待ちを開く。
    #[napi(
        ts_args_type = "payload: { runId: string; expectedVersion: number; interactionId: string; executionId: string; toolCallId: string; toolName: string; argsDigest: string; request: string; targetBasis?: ReadonlyArray<{ sourceKind: string; sourceId: string } & ({ version: string } | { contentHash: string })> | null }",
        ts_return_type = "Promise<string>"
    )]
    pub fn agent_run_open_detached_approval(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: OpenApprovalPayload| {
            db_runs::open_detached_approval(
                db,
                &OpenApproval {
                    run_id: &input.run_id,
                    interaction_id: &input.interaction_id,
                    owner: &owner.id,
                    expected_version: input.expected_version,
                    execution_id: &input.execution_id,
                    tool_call_id: &input.tool_call_id,
                    tool_name: &input.tool_name,
                    args_digest: &input.args_digest,
                    request: &input.request,
                    target_basis: input.target_basis.as_deref(),
                },
            )
            .map(OpenInteractionWire::from)
        })
    }

    /// 切り出した承認待ちに作者の判断を記録する。
    #[napi(
        ts_args_type = "payload: { runId: string; runVersion: number; interactionId: string; interactionVersion: number; executionId: string; toolCallId: string; decision: 'approved' | 'rejected' }",
        ts_return_type = "Promise<string>"
    )]
    pub fn agent_run_decide_detached_approval(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(
            env,
            payload,
            |db, owner, input: DecideDetachedApprovalPayload| {
                db_runs::decide_detached_approval(
                    db,
                    &input.target.with_owner(&owner.id),
                    input.decision,
                )
                .map(RunStateWire::from)
            },
        )
    }

    /// 対象が変わったため、切り出した承認待ちを無効にする。
    #[napi(
        ts_args_type = "payload: { runId: string; runVersion: number; interactionId: string; interactionVersion: number; executionId: string; toolCallId: string }",
        ts_return_type = "Promise<string>"
    )]
    pub fn agent_run_invalidate_detached_approval(
        &self,
        env: Env,
        payload: Value,
    ) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: DetachedApprovalPayload| {
            db_runs::invalidate_detached_approval(db, &input.with_owner(&owner.id))
                .map(RunStateWire::from)
        })
    }

    /// 回を中断せず、切り出した承認待ちだけを期限切れにする。
    #[napi(
        ts_args_type = "payload: { runId: string; runVersion: number; interactionId: string; interactionVersion: number; executionId: string; toolCallId: string }",
        ts_return_type = "Promise<string>"
    )]
    pub fn agent_run_expire_detached_approval(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: DetachedApprovalPayload| {
            db_runs::expire_detached_approval(db, &input.with_owner(&owner.id))
                .map(RunStateWire::from)
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_get_pending_approval(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, _, input: RunIdPayload| {
            Ok(
                db_runs::get_pending_approval(db, &input.run_id)?.map(|pending| {
                    PendingApprovalWire {
                        interaction_id: pending.interaction_id,
                        execution_id: pending.execution_id,
                        interaction_version: pending.version,
                        tool_call_id: pending.tool_call_id,
                        tool_name: pending.tool_name,
                        args_digest: pending.args_digest,
                        target_basis: pending.target_basis,
                    }
                }),
            )
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_recover(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: RecoverPayload| {
            let evidence: Vec<_> = input
                .finalizing_evidence
                .iter()
                .map(EvidencePayload::as_evidence)
                .collect();
            let mut recovered = Vec::new();
            for old_owner in db_runs::list_owners_to_recover(db)? {
                if old_owner != owner.id {
                    // 同じ process の旧 owner も、別の窓が lock を保持していれば回収できない。
                    let result = db_runs::recover_other_process_owner(
                        db,
                        &owner.path,
                        &old_owner,
                        input.min_activity_age_secs,
                        &evidence,
                    );
                    recovered.push(match result {
                        Ok(results) => OwnerRecoveryWire::Recovered {
                            results: results.into_iter().map(RecoveryWire::from).collect(),
                        },
                        // Raw recovery errors can carry owner lock paths.
                        Err(_) => OwnerRecoveryWire::Failed {
                            reason: "AGENT_RUN_OWNER_RECOVERY_FAILED",
                        },
                    });
                }
            }
            Ok(recovered)
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_recover_finalizing(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(
            env,
            payload,
            |db, owner, input: RecoverFinalizingPayload| {
                let evidence = FinalizingEvidence {
                    run_id: &input.run_id,
                    version: input.version,
                    user_message_complete: input.user_message_complete,
                    assistant_message_complete: input.assistant_message_complete,
                };
                owner
                    .recover_finalizing(db, &evidence, input.reason, input.min_activity_age_secs)
                    .map(RecoveryWire::from)
            },
        )
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_list_owned(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, _: EmptyPayload| {
            Ok(db_runs::list_unfinished_runs_for_owner(db, &owner.id)?
                .into_iter()
                .map(OwnedRunWire)
                .collect::<Vec<_>>())
        })
    }

    /// Returns a JSON array with `ownedByCaller` on each visible finalizing run.
    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_list_finalizing(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, _: EmptyPayload| {
            let mut finalizing = Vec::new();
            for run in db_runs::list_finalizing(db)? {
                let _lock = match owner.lock_foreign_owner(&run.execution_owner) {
                    Ok(lock) => lock,
                    // A live owner finishes its own run; leave it out of this list.
                    Err(error) if error.to_string() == "AGENT_RUN_OWNER_LOCK_BUSY" => continue,
                    Err(error) => return Err(error),
                };
                // Recovery may have changed the row before this lock was acquired.
                if let Some(run) = db_runs::get_finalizing(db, &run.run_id, &run.execution_owner)? {
                    finalizing.push(FinalizingWire::from_run(run, &owner.id));
                }
            }
            Ok(finalizing)
        })
    }

    /// Returns JSON null or a run status with `ownedByCaller`.
    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_get_status(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: RunIdPayload| {
            Ok(db_runs::get_run_status(db, &input.run_id)?
                .map(|run| RunStatusWire::from_run(run, &owner.id)))
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_get_run_view(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_read(env, payload, db_runs::get_run_view)
    }

    /// main 専用。書込み経路の終了後に、元の台帳の反映証跡を照会する。
    #[napi(
        ts_args_type = "payload: { runId: string; executionId: string; toolCallId: string }",
        ts_return_type = "Promise<'committed' | 'not_found' | 'unknown'>"
    )]
    pub fn agent_run_read_tool_commit_evidence(
        &self,
        env: Env,
        payload: Value,
    ) -> Result<JsObject> {
        let state = Arc::clone(&self.state);
        let work = pending_workspace_work(
            &self.state,
            move || {
                if !payload.is_object() {
                    return Err(anyhow::anyhow!("台帳の反映証跡の照会引数が不正です").into());
                }
                from_wire::<ReadToolCommitEvidencePayload>("payload", payload)
            },
            move |workspace, input| {
                let Some(owner) =
                    WorkspaceOwner::current(&state.agent_run_owner, workspace.path())?
                else {
                    return Ok(ToolCommitEvidence::Unknown);
                };
                Ok(db_runs::read_tool_commit_evidence(
                    workspace.db(),
                    &owner.id,
                    &input.run_id,
                    &input.execution_id,
                    &input.tool_call_id,
                ))
            },
        );
        env.spawn_future(async move {
            Ok(work
                .await
                .unwrap_or(ToolCommitEvidence::Unknown)
                .as_str()
                .to_owned())
        })
    }

    /// 他 owner の finalizing は、回収（recover_finalizing）で interrupted になってから読める。
    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_read_resume_state(&self, env: Env, payload: Value) -> Result<JsObject> {
        self.agent_run_read(env, payload, db_runs::read_resume_state)
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_read_finalizing_origin(&self, env: Env, payload: Value) -> Result<JsObject> {
        let state = Arc::clone(&self.state);
        env.spawn_future(pending_memory_work(
            &self.state,
            move || {
                match payload {
                    Value::Object(_) => {
                        from_wire::<ReadFinalizingOriginPayload>("payload", payload).ok()
                    }
                    _ => None,
                }
                .context("AgentRun の読み取り引数が不正です")
                .map_err(Into::into)
            },
            move |workspace, input| {
                let owner = WorkspaceOwner::current(&state.agent_run_owner, workspace.path())?;
                db_runs::read_finalizing_origin(
                    workspace.db(),
                    workspace.path(),
                    &input.run_id,
                    owner.as_ref().map(|owner| owner.id.as_str()),
                    input.min_activity_age_secs,
                )
            },
        ))
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_read_turn_persistence(&self, env: Env, payload: Value) -> Result<JsObject> {
        run_memory_payload(env, &self.state, payload, db_runs::read_turn_persistence)
    }

    #[napi(
        ts_args_type = "payload: { projectId: string; chatSessionId: string; runId: string }",
        ts_return_type = "Promise<string>"
    )]
    pub fn agent_run_read_interactions(&self, env: Env, payload: Value) -> Result<JsObject> {
        run_memory_payload(env, &self.state, payload, db_runs::read_run_interactions)
    }

    /// Returns JSON null or the session's unfinished run status with `ownedByCaller`.
    #[napi(ts_return_type = "Promise<string>")]
    pub fn agent_run_get_unfinished_for_session(
        &self,
        env: Env,
        payload: Value,
    ) -> Result<JsObject> {
        self.agent_run_operation(env, payload, |db, owner, input: ChatSessionIdPayload| {
            Ok(
                db_runs::get_unfinished_run_for_session(db, &input.chat_session_id)?
                    .map(|run| RunStatusWire::from_run(run, &owner.id)),
            )
        })
    }
}
