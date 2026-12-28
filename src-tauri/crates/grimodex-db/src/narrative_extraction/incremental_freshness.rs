//! Change Feed-driven incremental Freshness runtime (Gate C2-1).
//!
//! One cycle reserves at most [`MAX_CANONICAL_SEQUENCES_PER_BATCH`]
//! canonical sequences, resolves the changed Sources back to Dependency
//! Edges, evaluates only those Edges, publishes every affected Consumer,
//! and acknowledges the range once.  Reservation, Run/Task/Attempt state,
//! all derived publications, and the final acknowledgement live on the
//! workspace's one authoritative [`Database`] connection.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::{read_db_clock, Database};
use grimodex_core::narrative_dependency::{
    aggregate_dependency_build_actions, evaluate_dependency_effect, load_dependency_role_registry,
    DependencyEffectInput, DependencyEffectRegistry, DependencyRole,
    EvidenceFreshness as V2EvidenceFreshness, SourceChangeClass,
};
use grimodex_core::state_change::valid_state_id;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::change_feed::{
    get_changes_since, NarrativeChangeEventRecord, CANONICAL_TEXT_NORMALIZER_VERSION,
};
use super::commit::digest_plan;
use super::consumer_identity::{
    is_declared_consumer_kind, is_reserved_semantic_index_consumer_kind, APPLICATION_CONSUMER_KIND,
};
use super::cursor_reservation::{
    acknowledge_cursor_reservation_in_tx, release_cursor_reservation_in_tx,
    reserve_cursor_range_in_tx,
};
use super::declaration_storage::{
    list_broken_dependency_declaration_head_keys_in_tx,
    list_dependency_declaration_head_keys_for_sources_in_tx,
    list_dependency_declaration_head_keys_in_tx, read_active_dependency_declaration_set_in_tx,
    verify_active_dependency_declaration_set_unchanged_in_conn, ActiveDependencyDeclarationSet,
    ActiveDependencyDeclarationSetRead,
};
use super::dependency_edges::{find_edges_by_consumer, find_edges_by_source, DependencyEdge};
use super::evaluator::{
    evaluate_edge, unknown_edge_observation, EdgeComparisonInput, EdgeObservation,
};
use super::execution_state::{
    next_run_lifecycle_timestamp_in_tx, parse_run_lifecycle_instant, supersede_run_in_tx,
    transition_run_status_in_tx, NarrativeRunStatus,
};
use super::models::ClaimTaskPayload;
use super::publish_runtime::{
    publish_freshness_evaluation_edges_only_in_tx, reservation_only_lost_current_epoch_in_tx,
    seed_consumer_freshness_unknown_in_tx, verify_publish_reservation_in_tx,
};
use super::repository::{create_system_run_in_tx, record_run_outcome_in_tx, SystemRunWorkKeyReuse};
use super::restore_rebuild::{
    build_edge_comparison_input_from_source_state, resolve_edge_source_state,
    resolve_edge_source_state_with_control, ResolvedEdgeSourceState,
};
use super::nir1_entity_relation_index::{GraphWorkControl, GraphWorkStage};
use super::semantic_epoch::get_current_epoch;
use super::task_leases::{claim_next_task, verify_task_lease, with_immediate_transaction};
use super::INCREMENTAL_FRESHNESS_CURSOR_CONSUMER_ID;

const CURSOR_CONSUMER_ID: &str = INCREMENTAL_FRESHNESS_CURSOR_CONSUMER_ID;
const TASK_KIND: &str = "incremental-freshness-batch";
const IDLE_CHECKPOINT_KIND: &str = "current-epoch-idle-checkpoint";
const IDLE_CHECKPOINT_VERSION: i64 = 1;
const MAX_CANONICAL_SEQUENCES_PER_BATCH: i64 = 32;
const TASK_LEASE_DURATION_SECS: i64 = 300;
const FAILURE_POLICY_VERSION: &str = "v1";
pub(crate) const MAX_ATTEMPTS_PER_BATCH: i64 = 3;
/// Failure code of a Run closed because publication lost its guard race to a
/// foreground writer on the last Attempt (DR-JF-9). Unlike retry exhaustion it
/// is not a dead-letter: the cursor reservation is returned unacknowledged and
/// the next cycle evaluates the range again under a new Run.
const PUBLISH_CONTENDED: &str = "NEX_INCREMENTAL_FRESHNESS_PUBLISH_CONTENDED";
/// Message prefixes of the four publication guards below. They are the only
/// messages a guard race stores in `narrative_extraction_attempts.error_message`
/// (the cycle stores `{error:#}` of an unwrapped guard error), so the
/// Freshness contention release migration (DR-JF-9 M1) recognizes a
/// contention-caused retry exhaustion by them. Keep the guards below built from
/// these constants; a changed prefix would silently stop the migration from
/// matching.
pub(crate) const GUARD_EDGE_CHANGED_PREFIX: &str = "NEX_INCREMENTAL_FRESHNESS_EDGE_CHANGED: ";
pub(crate) const GUARD_SOURCE_CHANGED_PREFIX: &str = "NEX_INCREMENTAL_FRESHNESS_SOURCE_CHANGED: ";
pub(crate) const GUARD_TYPED_SOURCE_CHANGED_PREFIX: &str =
    "NEX_INCREMENTAL_FRESHNESS_TYPED_SOURCE_CHANGED: ";
pub(crate) const GUARD_PRODUCER_EPOCH_CHANGED_MESSAGE: &str =
    "NEX_SEMANTIC_EPOCH_CHANGED: Edge producer Epoch changed before publication";
/// The four guard messages' stored prefixes, in the order above.
pub(crate) const PUBLISH_GUARD_MESSAGE_PREFIXES: [&str; 4] = [
    GUARD_EDGE_CHANGED_PREFIX,
    GUARD_SOURCE_CHANGED_PREFIX,
    GUARD_TYPED_SOURCE_CHANGED_PREFIX,
    GUARD_PRODUCER_EPOCH_CHANGED_MESSAGE,
];
const LEASE_HEARTBEAT_EDGE_INTERVAL: usize = 64;
pub const NARRATIVE_DEPENDENCY_V2_SHADOW_RUNTIME: &str = "NARRATIVE_DEPENDENCY_V2_SHADOW_RUNTIME";

// A Database already serializes access to its SQLite connection.  This
// process-wide gate additionally orders two automatic triggers before either
// creates a Run, including when they originate from different JS wrapper
// objects around the same workspace authority. The follower then observes
// the durable acknowledgement and returns Idle.
static CYCLE_SERIALIZER: Mutex<()> = Mutex::new(());

/// A publication guard saw that a Source, Edge or producer Epoch changed
/// after the bounded evaluation read it, or that only the project's current
/// Semantic Epoch rotated past this reservation (optimistic concurrency with a
/// foreground writer). Only these guards construct it, so the cycle can
/// classify the race by type instead of by message text.
#[derive(Debug)]
struct PublishGuardConflict(String);

impl std::fmt::Display for PublishGuardConflict {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for PublishGuardConflict {}

fn publish_guard_conflict(message: String) -> anyhow::Error {
    anyhow::Error::new(PublishGuardConflict(message))
}

/// Only an unwrapped guard conflict is a publication race. `downcast_ref`
/// follows the context chain, so look at the outermost error: a guard error
/// that a failed cleanup wrapped (for example
/// `NEX_DB_TRANSACTION_CLEANUP_UNPROVEN` when ROLLBACK is not proven) stays an
/// ordinary failure for the owner's recovery path.
fn is_publish_guard_race(error: &anyhow::Error) -> bool {
    error
        .chain()
        .next()
        .is_some_and(|outermost| outermost.is::<PublishGuardConflict>())
}

/// The idle checkpoint's Feed head moved past its zero-width reservation
/// between the reservation and its publication. The Database mutex is released
/// between them by design, so a foreground write can land in that window. Only
/// a head that moved forward constructs it (a head that moved backward keeps
/// the plain refusal). It is the idle counterpart of `PublishGuardConflict` and
/// is classified by type, never by message text.
#[derive(Debug)]
struct IdleCheckpointFeedAdvanced(String);

impl std::fmt::Display for IdleCheckpointFeedAdvanced {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for IdleCheckpointFeedAdvanced {}

fn idle_checkpoint_feed_advanced(message: String) -> anyhow::Error {
    anyhow::Error::new(IdleCheckpointFeedAdvanced(message))
}

/// Outermost error only, as `is_publish_guard_race`: a wrapped error (for
/// example a failed cleanup) stays an ordinary failure.
fn is_idle_checkpoint_feed_advanced(error: &anyhow::Error) -> bool {
    error
        .chain()
        .next()
        .is_some_and(|outermost| outermost.is::<IdleCheckpointFeedAdvanced>())
}

/// The cycle lost a publication race to a foreground writer and its Attempt
/// was durably requeued as retryable in the same authority (Attempt failed
/// with `NEX_INCREMENTAL_FRESHNESS_RETRYABLE`, Task queued, cursor reservation
/// kept for this Run). The next cycle resumes the same range with this Run,
/// except after an Epoch rotation: then it supersedes this Run and reserves a
/// new one under the current Epoch. After a Feed advance past an idle
/// checkpoint, the next cycle closes this Run as a failure with the contended
/// code and reserves the range again in the same transaction (DR-JF-16).
///
/// It is still an `Err`: the cycle did not complete, so no liveness
/// capability is minted. Only the shared crate constructs it, after the
/// requeue transaction committed; a non-retryable failure (retry exhaustion,
/// lost lease, evaluation or lifecycle failure, failed requeue) never takes
/// this form. Its message is the guard's original message.
#[derive(Debug, Clone, Eq, PartialEq)]
pub struct IncrementalFreshnessCycleRequeued {
    project_id: String,
    run_id: String,
    through_sequence_inclusive: i64,
    message: String,
}

impl IncrementalFreshnessCycleRequeued {
    pub fn project_id(&self) -> &str {
        &self.project_id
    }

    pub fn run_id(&self) -> &str {
        &self.run_id
    }

    pub fn through_sequence_inclusive(&self) -> i64 {
        self.through_sequence_inclusive
    }
}

impl std::fmt::Display for IncrementalFreshnessCycleRequeued {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for IncrementalFreshnessCycleRequeued {}

/// The last Attempt of a batch lost a publication race to a foreground writer
/// and its Run was durably closed in the same authority (Attempt, Task and Run
/// failed with `NEX_INCREMENTAL_FRESHNESS_PUBLISH_CONTENDED`, cursor reservation
/// returned without acknowledging the range). The next cycle reserves the same
/// range again under a new Run with a fresh Attempt budget.
///
/// It is still an `Err` and a different type from
/// [`IncrementalFreshnessCycleRequeued`]: that one keeps the reservation for
/// the next cycle, this one means the Run is closed. Only the shared crate
/// constructs it, after the closing transaction committed; any other failure
/// (retry exhaustion without a guard race, lost lease, evaluation or lifecycle
/// failure, failed requeue) never takes this form. Its message is the guard's
/// original message.
#[derive(Debug, Clone, Eq, PartialEq)]
pub struct IncrementalFreshnessCycleContended {
    project_id: String,
    run_id: String,
    through_sequence_inclusive: i64,
    message: String,
}

impl IncrementalFreshnessCycleContended {
    pub fn project_id(&self) -> &str {
        &self.project_id
    }

    pub fn run_id(&self) -> &str {
        &self.run_id
    }

    pub fn through_sequence_inclusive(&self) -> i64 {
        self.through_sequence_inclusive
    }
}

impl std::fmt::Display for IncrementalFreshnessCycleContended {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for IncrementalFreshnessCycleContended {}

/// What `requeue_after_failure` durably recorded for the failed Attempt.
#[derive(Debug, Clone, Copy, Eq, PartialEq)]
enum RequeueOutcome {
    /// The Attempt was no longer running (another owner won); nothing changed.
    NotApplied,
    Retryable,
    Terminal,
    /// A publication guard race on the last Attempt: the Run was closed as
    /// `NEX_INCREMENTAL_FRESHNESS_PUBLISH_CONTENDED` and the cursor
    /// reservation was returned unacknowledged (not a dead-letter).
    ContendedRunClosed,
}

/// Test-only interposition between a successful evaluation and its
/// publication, keyed by the [`Database`] the cycle runs on. It lets a test
/// make the foreground write that races a real cycle deterministically.
/// The seam is compiled only for tests and the cross-crate test-support
/// feature; production builds have no hook.
#[cfg(any(test, feature = "workspace-maintenance-test-support"))]
pub mod publish_race_for_test {
    use std::collections::BTreeMap;
    use std::sync::Mutex;

    use crate::Database;

    type Hook = Box<dyn FnOnce(&Database) + Send>;

    static HOOKS: Mutex<BTreeMap<usize, Hook>> = Mutex::new(BTreeMap::new());

    fn key(db: &Database) -> usize {
        db as *const Database as usize
    }

    fn hooks() -> std::sync::MutexGuard<'static, BTreeMap<usize, Hook>> {
        HOOKS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Keeps the hook armed; dropping it (also on a test panic) removes a
    /// hook that has not fired, so a later `Database` at the same address
    /// can never run it.
    #[must_use = "the hook is removed when this guard drops"]
    pub struct ArmedPublishRace {
        key: usize,
    }

    impl Drop for ArmedPublishRace {
        fn drop(&mut self) {
            hooks().remove(&self.key);
        }
    }

    /// Run `hook` once, on the next cycle of `db`, after its evaluation and
    /// before its publication transaction, while the returned guard lives.
    /// The hook may use `db`.
    pub fn arm(db: &Database, hook: impl FnOnce(&Database) + Send + 'static) -> ArmedPublishRace {
        let key = key(db);
        hooks().insert(key, Box::new(hook));
        ArmedPublishRace { key }
    }

    pub(super) fn fire(db: &Database) {
        let hook = hooks().remove(&key(db));
        if let Some(hook) = hook {
            hook(db);
        }
    }
}

/// Lifecycle-owned cancellation for a bounded Freshness cycle.  The public
/// API deliberately exposes only a no-argument checkpoint: the Graph/NIR
/// stages remain an implementation detail of the shared DB crate, while the
/// Native owner supplies the current binding/stop policy.
pub trait FreshnessLifecycleControl {
    fn check(&mut self) -> anyhow::Result<()>;
}

struct LifecycleGraphControl<'a> {
    owner: &'a mut dyn FreshnessLifecycleControl,
}

impl GraphWorkControl for LifecycleGraphControl<'_> {
    fn check(&mut self, _stage: GraphWorkStage) -> anyhow::Result<()> {
        self.owner.check()
    }

    fn allows_full_eligibility(&self) -> bool {
        true
    }
}

fn check_cycle_control(
    control: &mut Option<&mut dyn GraphWorkControl>,
    stage: GraphWorkStage,
) -> anyhow::Result<()> {
    if let Some(control) = control.as_deref_mut() {
        control.check(stage)?;
    }
    Ok(())
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IncrementalFreshnessBatchSummary {
    pub project_id: String,
    pub run_id: String,
    pub from_sequence_exclusive: i64,
    pub through_sequence_inclusive: i64,
    pub affected_edge_count: usize,
    pub affected_consumer_count: usize,
    pub has_more: bool,
    pub v2_shadow: IncrementalFreshnessShadowSummary,
}

/// Non-authoritative D2 observations.  This is deliberately returned with
/// the in-memory cycle result and is never copied into V1 Edge State,
/// Consumer Freshness, or the V1 dependency-set digest column.
#[derive(Debug, Clone, Eq, PartialEq, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct IncrementalFreshnessShadowSummary {
    pub active_head_count: usize,
    pub declaration_count: usize,
    pub evaluated_declaration_count: usize,
    pub consumers: Vec<IncrementalFreshnessShadowConsumerSummary>,
    pub diagnostics: Vec<String>,
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IncrementalFreshnessShadowConsumerSummary {
    pub consumer_kind: String,
    pub consumer_key: String,
    pub declaration_set_id: String,
    pub evaluated_declaration_count: usize,
    pub freshness: String,
    pub required_actions: Vec<String>,
    pub advisory_actions: Vec<String>,
    pub compatibility_primary_action: String,
}

/// A CI-only deterministic hold stops one selected project before any
/// reservation is created. It is intentionally distinct from `Idle`: the
/// scheduler must be able to prove that a real candidate was held and that
/// the normal cutover attempt therefore returned NOT_READY.
#[derive(Debug, Clone, Eq, PartialEq)]
pub struct IncrementalFreshnessHeldSummary {
    pub project_id: String,
}

#[derive(Debug, Clone, Eq, PartialEq)]
pub enum IncrementalFreshnessCycleOutcome {
    Idle,
    Held(IncrementalFreshnessHeldSummary),
    Processed(IncrementalFreshnessBatchSummary),
}

/// Linear proof that one bounded Incremental Freshness cycle completed
/// without an error. Its constructor is private: scheduler liveness can only
/// be registered by consuming a capability returned from the real cycle,
/// never by a public arbitrary heartbeat call.
#[derive(Debug)]
pub struct SuccessfulIncrementalFreshnessCycle {
    /// The database lineage the cycle ran on (DR-DBC-5). A restore, a shadow
    /// migration or a handoff replaces it; the same file reopened keeps it (the
    /// N-API revalidate refuses that, not this crate).
    lineage: String,
    completed_at: Instant,
    _private: (),
}

impl SuccessfulIncrementalFreshnessCycle {
    pub(crate) fn lineage(&self) -> &str {
        &self.lineage
    }

    pub(crate) fn is_fresh_for_liveness(&self, max_age: Duration) -> bool {
        self.completed_at.elapsed() <= max_age
    }
}

#[derive(Debug)]
struct ClaimedBatch {
    project_id: String,
    run_id: String,
    task_id: String,
    attempt_id: String,
    lease_owner: String,
    semantic_epoch_id: String,
    from_sequence_exclusive: i64,
    through_sequence_inclusive: i64,
    events: Vec<NarrativeChangeEventRecord>,
    preparation_error: Option<String>,
    has_more: bool,
    idle_checkpoint: bool,
    /// The project's Change Feed head when this Attempt was claimed, read in
    /// the claiming transaction. Evaluation starts after the claim, so a head
    /// that moved by the time the Attempt fails is evidence that a foreground
    /// write landed during it (DR-JF-9).
    feed_head_at_claim: i64,
}

#[derive(Debug)]
struct ChangeBatchEnvelope {
    event_ids: Vec<String>,
    through_sequence_inclusive: i64,
    feed_page_digest: String,
}

#[derive(Debug)]
struct SealedChangeSet {
    event_ids: Vec<String>,
    affected_objects: Vec<String>,
    digest: String,
}

#[derive(Debug)]
struct PreparedChangeEvents {
    events: Vec<NarrativeChangeEventRecord>,
    affected_objects: Vec<String>,
    error: Option<String>,
}

#[derive(Debug)]
enum ReservationOutcome {
    Idle,
    Held(String),
    Claimed(Box<ClaimedBatch>),
}

#[derive(Debug)]
struct EvaluationPlan {
    by_consumer: BTreeMap<(String, String), Vec<(String, EdgeObservation)>>,
    affected_edge_count: usize,
    edge_declaration_guards: Vec<DependencyEdge>,
    source_state_guards: Vec<SourceStateGuard>,
    typed_source_state_guards: Vec<TypedSourceStateGuard>,
    producer_epoch_guards: Vec<ProducerEpochGuard>,
    v2_declaration_guards: Vec<ActiveDependencyDeclarationSet>,
    v2_declaration_head_keys: Vec<(String, String)>,
    v2_declaration_head_snapshots: Vec<(String, String, ActiveDependencyDeclarationSetRead)>,
    v2_shadow_scope: V2ShadowSelectionScope,
    v2_shadow: IncrementalFreshnessShadowSummary,
}

impl EvaluationPlan {
    fn empty() -> Self {
        Self {
            by_consumer: BTreeMap::new(),
            affected_edge_count: 0,
            edge_declaration_guards: Vec::new(),
            source_state_guards: Vec::new(),
            typed_source_state_guards: Vec::new(),
            producer_epoch_guards: Vec::new(),
            v2_declaration_guards: Vec::new(),
            v2_declaration_head_keys: Vec::new(),
            v2_declaration_head_snapshots: Vec::new(),
            v2_shadow_scope: V2ShadowSelectionScope::SourceBounded(Vec::new()),
            v2_shadow: IncrementalFreshnessShadowSummary::default(),
        }
    }
}

#[derive(Debug)]
struct SourceStateGuard {
    edge: DependencyEdge,
    resolving_run_id: String,
    state: ResolvedEdgeSourceState,
}

#[derive(Debug)]
struct TypedSourceStateGuard {
    source_object_identity: String,
    revision_token: Option<String>,
}

#[derive(Debug)]
struct ProducerEpochGuard {
    edge: DependencyEdge,
    matched: bool,
}

#[derive(Debug)]
struct SourceEventSignals<'a> {
    latest: &'a NarrativeChangeEventRecord,
    incarnation_replaced: bool,
    change_class_override: Option<SourceChangeClass>,
}

/// Selects the D1 head set that a Feed evaluation is allowed to observe.
/// Ordinary mutations stay source-bounded. Ratified global markers have no
/// Source locator by design, so their selection is project-wide and every
/// selected head participates in the publish-time drift guard.
#[derive(Clone, Debug, Eq, PartialEq)]
enum V2ShadowSelectionScope {
    SourceBounded(Vec<String>),
    ComponentSchemaGlobal,
    ProjectResetGlobal,
}

/// Run one bounded automatic Freshness cycle on the live workspace
/// authority.  `Idle` means either no Change Feed work exists or another
/// invocation already owns the process-local cycle/Task lease.
pub fn run_incremental_freshness_cycle(
    db: &Database,
) -> anyhow::Result<IncrementalFreshnessCycleOutcome> {
    run_incremental_freshness_cycle_with_hold(db, None)
}

/// Run one bounded automatic Freshness cycle with an optional CI-only project
/// hold. The hold is checked against the selected candidate before the
/// reservation path creates or resumes a Run/cursor lease, so a held cycle is
/// provably no-write. Production callers use the public no-argument wrapper.
pub fn run_incremental_freshness_cycle_with_hold(
    db: &Database,
    freshness_hold_project_id: Option<&str>,
) -> anyhow::Result<IncrementalFreshnessCycleOutcome> {
    let _cycle_guard = CYCLE_SERIALIZER.lock().map_err(|error| {
        anyhow::anyhow!("NEX_INCREMENTAL_FRESHNESS_SERIALIZER_POISONED: {error}")
    })?;

    db.with_background_connection_priority(|| {
        run_serialized_cycle_with_control(db, freshness_hold_project_id, None)
    })
}

/// Run a bounded cycle under a lifecycle owner supplied by Native/shared
/// maintenance. The owner is checked at the same graph/source boundaries as
/// other controlled readers; it does not create a second admission lane.
pub fn run_incremental_freshness_cycle_with_lifecycle_control<C>(
    db: &Database,
    freshness_hold_project_id: Option<&str>,
    lifecycle_control: &mut C,
) -> anyhow::Result<IncrementalFreshnessCycleOutcome>
where
    C: FreshnessLifecycleControl,
{
    let _cycle_guard = CYCLE_SERIALIZER.lock().map_err(|error| {
        anyhow::anyhow!("NEX_INCREMENTAL_FRESHNESS_SERIALIZER_POISONED: {error}")
    })?;
    let mut graph_control = LifecycleGraphControl {
        owner: lifecycle_control,
    };
    db.with_background_connection_priority(|| {
        run_serialized_cycle_with_control(
            db,
            freshness_hold_project_id,
            Some(&mut graph_control),
        )
    })
}

/// Run a bounded Freshness cycle and return the one-use liveness capability
/// only if it completed successfully. The caller may perform its own live
/// authority/binding recheck before consuming the capability to register the
/// C2-ZC scheduler receipt.
pub fn run_incremental_freshness_cycle_with_liveness_capability(
    db: &Database,
) -> anyhow::Result<(
    IncrementalFreshnessCycleOutcome,
    SuccessfulIncrementalFreshnessCycle,
)> {
    run_incremental_freshness_cycle_with_liveness_capability_and_hold(db, None)
}

/// CI/main wrapper that forwards the effective native seam hold without
/// making it a renderer or IPC surface. The liveness capability is retained
/// for a held cycle so the normal cutover attempt can run and fail closed on
/// its durable readiness gate.
pub fn run_incremental_freshness_cycle_with_liveness_capability_and_hold(
    db: &Database,
    freshness_hold_project_id: Option<&str>,
) -> anyhow::Result<(
    IncrementalFreshnessCycleOutcome,
    SuccessfulIncrementalFreshnessCycle,
)> {
    let outcome = run_incremental_freshness_cycle_with_hold(db, freshness_hold_project_id)?;
    let completed_at = Instant::now();
    // The capability must belong to the same live SQLite authority that will
    // mint the scheduler receipt.  Capturing its lineage here keeps
    // a completed cycle from another Database wrapper from being reused as
    // liveness proof for this workspace.
    let lineage = db.with_conn(|conn| Ok(read_db_clock(conn)?.lineage))?;
    Ok((
        outcome,
        SuccessfulIncrementalFreshnessCycle {
            lineage,
            completed_at,
            _private: (),
        },
    ))
}

/// Lifecycle-owned form of the liveness wrapper. The capability is minted
/// only after the same controlled cycle has returned successfully.
pub fn run_incremental_freshness_cycle_with_liveness_capability_and_hold_and_lifecycle_control<C>(
    db: &Database,
    freshness_hold_project_id: Option<&str>,
    lifecycle_control: &mut C,
) -> anyhow::Result<(
    IncrementalFreshnessCycleOutcome,
    SuccessfulIncrementalFreshnessCycle,
)>
where
    C: FreshnessLifecycleControl,
{
    let outcome = run_incremental_freshness_cycle_with_lifecycle_control(
        db,
        freshness_hold_project_id,
        lifecycle_control,
    )?;
    let completed_at = Instant::now();
    let lineage = db.with_conn(|conn| Ok(read_db_clock(conn)?.lineage))?;
    Ok((
        outcome,
        SuccessfulIncrementalFreshnessCycle {
            lineage,
            completed_at,
            _private: (),
        },
    ))
}

/// Initialize one declared Application that produced no Source mutation.
///
/// `temporal.node.ensure` records an Application and Generic Edge even when
/// the semantic node already exists, while the Change Feed intentionally
/// omits that `ensure-existing` journal entity.  Keep the no-false-Feed
/// contract by using the typed Generic owner to seed every declared Edge as
/// `Unknown`/`Manual`; the next real Source mutation will use the normal
/// Change Feed evaluator and publish path.  The current Semantic Epoch is
/// read from the same authority connection, so no caller-shaped epoch can be
/// attached to the seed.
pub(crate) fn initialize_application_freshness_in_tx(
    conn: &mut Connection,
    project_id: &str,
    application_id: &str,
    updated_at: &str,
) -> anyhow::Result<()> {
    let epoch = get_current_epoch(conn, project_id)?.ok_or_else(|| {
        anyhow::anyhow!(
            "NEX_C2ZC_APPLICATION_INIT_EPOCH_MISSING: project '{project_id}' has no current Semantic Epoch"
        )
    })?;
    let edges =
        find_edges_by_consumer(conn, project_id, APPLICATION_CONSUMER_KIND, application_id)?;
    anyhow::ensure!(
        !edges.is_empty(),
        "NEX_C2ZC_APPLICATION_INIT_EDGE_MISSING: Application '{application_id}' has no Generic Edge to initialize"
    );
    let edge_ids = edges.into_iter().map(|edge| edge.id).collect::<Vec<_>>();
    seed_consumer_freshness_unknown_in_tx(
        conn,
        project_id,
        APPLICATION_CONSUMER_KIND,
        application_id,
        &edge_ids,
        &epoch.id,
        updated_at,
    )
}

fn run_serialized_cycle_with_control(
    db: &Database,
    freshness_hold_project_id: Option<&str>,
    mut control: Option<&mut dyn GraphWorkControl>,
) -> anyhow::Result<IncrementalFreshnessCycleOutcome> {
    check_cycle_control(&mut control, GraphWorkStage::Page)?;
    let reservation = db.with_conn_mut(|conn| {
        with_immediate_transaction(conn, |conn| {
            reserve_or_resume_batch_in_tx(conn, freshness_hold_project_id)
        })
    })?;

    let batch = match reservation {
        ReservationOutcome::Idle => return Ok(IncrementalFreshnessCycleOutcome::Idle),
        ReservationOutcome::Held(project_id) => {
            return Ok(IncrementalFreshnessCycleOutcome::Held(
                IncrementalFreshnessHeldSummary { project_id },
            ))
        }
        ReservationOutcome::Claimed(batch) => batch,
    };

    // Deliberately release the Database mutex between reservation/evaluation
    // and publication.  A foreground editor waiter can acquire the live
    // authority while this bounded worker computes its read-only plan.
    let plan = match if batch.idle_checkpoint {
        Ok(EvaluationPlan::empty())
    } else {
        evaluate_batch_with_control(db, &batch, &mut control)
    } {
        Ok(plan) => plan,
        Err(error) => {
            requeue_after_failure(db, &batch, &error)?;
            return Err(error);
        }
    };
    #[cfg(any(test, feature = "workspace-maintenance-test-support"))]
    publish_race_for_test::fire(db);

    let publish_result = db.with_conn_mut(|conn| {
        with_immediate_transaction(conn, |conn| {
            publish_batch_in_tx_with_control(conn, &batch, &plan, &mut control)
        })
    });
    let v2_shadow_drift = match publish_result {
        Ok(drift) => drift,
        Err(error) => {
            // A stale Epoch/reservation intentionally cannot publish.
            // Requeue is best effort and CAS-scoped to this attempt, so it
            // cannot disturb a newer owner that won the race.
            let requeue = requeue_after_failure(db, &batch, &error)?;
            // A publication guard race with a foreground writer is expected
            // concurrency, not a broken authority. Report it by type only
            // after the retryable requeue committed; every other failure,
            // retry exhaustion and an unapplied requeue keep the original
            // error for the owner's recovery path.
            if requeue == RequeueOutcome::Retryable
                && (is_publish_guard_race(&error) || is_idle_checkpoint_feed_advanced(&error))
            {
                return Err(anyhow::Error::new(IncrementalFreshnessCycleRequeued {
                    project_id: batch.project_id.clone(),
                    run_id: batch.run_id.clone(),
                    through_sequence_inclusive: batch.through_sequence_inclusive,
                    message: format!("{error:#}"),
                }));
            }
            // The last Attempt lost the guard race: the Run is closed and the
            // reservation returned (DR-JF-9). The owner releases its permit
            // normally; the next cycle makes a new Run for the same range.
            if requeue == RequeueOutcome::ContendedRunClosed
                && (is_publish_guard_race(&error) || is_idle_checkpoint_feed_advanced(&error))
            {
                return Err(anyhow::Error::new(IncrementalFreshnessCycleContended {
                    project_id: batch.project_id.clone(),
                    run_id: batch.run_id.clone(),
                    through_sequence_inclusive: batch.through_sequence_inclusive,
                    message: format!("{error:#}"),
                }));
            }
            return Err(error);
        }
    };
    check_cycle_control(&mut control, GraphWorkStage::ResultAssembly)?;
    // Shadow-input drift discards the now-stale D2 summary but keeps its
    // diagnostic observable: the V1 publication above committed either way.
    let v2_shadow = match v2_shadow_drift {
        None => plan.v2_shadow,
        Some(diagnostic) => {
            let mut discarded = plan.v2_shadow;
            discarded.consumers.clear();
            discarded.diagnostics.push(diagnostic);
            discarded
        }
    };

    Ok(IncrementalFreshnessCycleOutcome::Processed(
        IncrementalFreshnessBatchSummary {
            project_id: batch.project_id,
            run_id: batch.run_id,
            from_sequence_exclusive: batch.from_sequence_exclusive,
            through_sequence_inclusive: batch.through_sequence_inclusive,
            affected_edge_count: plan.affected_edge_count,
            affected_consumer_count: plan.by_consumer.len(),
            has_more: batch.has_more,
            v2_shadow,
        },
    ))
}

fn reserve_or_resume_batch_in_tx(
    conn: &Connection,
    freshness_hold_project_id: Option<&str>,
) -> anyhow::Result<ReservationOutcome> {
    let next_project = match freshness_hold_project_id {
        Some(held_project_id) => select_next_project_excluding(conn, held_project_id)?,
        None => select_next_project(conn)?,
    };
    let Some(project_id) = next_project else {
        let idle_project = match freshness_hold_project_id {
            Some(held_project_id) => {
                select_idle_checkpoint_project_excluding(conn, held_project_id)?
            }
            None => select_idle_checkpoint_project(conn)?,
        };
        let Some((project_id, semantic_epoch_id, feed_head)) = idle_project else {
            if let Some(held_project_id) = freshness_hold_project_id {
                if held_project_is_next_candidate(conn, held_project_id)? {
                    return Ok(ReservationOutcome::Held(held_project_id.to_owned()));
                }
            }
            return Ok(ReservationOutcome::Idle);
        };
        return create_and_claim_idle_checkpoint_in_tx(
            conn,
            &project_id,
            &semantic_epoch_id,
            feed_head,
        );
    };
    let Some(epoch) = get_current_epoch(conn, &project_id)? else {
        // Epoch creation belongs to the semantic-epoch-event authority. The
        // Freshness consumer waits for that generation boundary and never
        // mints one as a side effect of observing the Feed.
        return Ok(ReservationOutcome::Idle);
    };

    if let Some(active) = load_active_reservation(conn, &project_id)? {
        if active.semantic_epoch_id.as_deref() != Some(epoch.id.as_str()) {
            if matches!(active.run_status.as_deref(), Some("pending" | "running")) {
                supersede_run_in_tx(conn, &active.run_id)?;
            }
            release_cursor_reservation_in_tx(
                conn,
                &project_id,
                CURSOR_CONSUMER_ID,
                &active.run_id,
                active.semantic_epoch_id.as_deref().ok_or_else(|| {
                    anyhow::anyhow!("NEX_CURSOR_RESERVATION_INVALID: active Epoch is missing")
                })?,
                active.through_sequence,
            )?;
        } else {
            match active.run_status.as_deref() {
                Some("pending" | "running") => {
                    return resume_active_batch_in_tx(conn, &project_id, &epoch.id, active)
                }
                // Retry exhaustion is a durable dead-letter. Keep the sealed
                // range reserved but lease-free so an automatic trigger goes
                // Idle instead of minting an unbounded stream of Attempts.
                // A canonical Epoch rotation may supersede and replay it.
                Some("failed")
                    if active.terminal_reason_code.as_deref()
                        == Some("NEX_INCREMENTAL_FRESHNESS_RETRY_EXHAUSTED") =>
                {
                    return Ok(ReservationOutcome::Idle)
                }
                _ => {
                    conn.execute(
                        "UPDATE narrative_extraction_attempts
                            SET status = 'failed', completed_at = datetime('now'),
                                error_message = 'incremental Freshness Run ended before publication',
                                failure_code = 'NEX_INCREMENTAL_FRESHNESS_INTERRUPTED',
                                retry_disposition = 'retryable', policy_version = ?1,
                                next_attempt_at = datetime('now')
                          WHERE status = 'running'
                            AND task_id IN (
                              SELECT id FROM narrative_extraction_tasks WHERE run_id = ?2
                            )",
                        params![FAILURE_POLICY_VERSION, active.run_id],
                    )?;
                    release_cursor_reservation_in_tx(
                        conn,
                        &project_id,
                        CURSOR_CONSUMER_ID,
                        &active.run_id,
                        active.semantic_epoch_id.as_deref().ok_or_else(|| {
                            anyhow::anyhow!(
                                "NEX_CURSOR_RESERVATION_INVALID: active Epoch is missing"
                            )
                        })?,
                        active.through_sequence,
                    )?;
                }
            }
        }
    }

    create_and_claim_batch_in_tx(conn, &project_id, &epoch.id)
}

#[derive(Debug)]
struct ActiveReservation {
    run_id: String,
    through_sequence: i64,
    semantic_epoch_id: Option<String>,
    acknowledged_through_sequence: i64,
    run_status: Option<String>,
    terminal_reason_code: Option<String>,
}

#[derive(Debug)]
struct IdleCheckpointCursorState {
    acknowledged_through_sequence: i64,
    lease_owner: Option<String>,
    lease_expires_at: Option<String>,
    last_error: Option<String>,
    reserved_through_sequence: Option<i64>,
    active_run_id: Option<String>,
}

fn load_active_reservation(
    conn: &Connection,
    project_id: &str,
) -> anyhow::Result<Option<ActiveReservation>> {
    conn.query_row(
        "SELECT c.active_run_id, c.reserved_through_sequence,
                c.semantic_epoch_id, c.acknowledged_through_sequence, r.status,
                r.terminal_reason_code
           FROM narrative_change_cursors c
           LEFT JOIN narrative_extraction_runs r ON r.id = c.active_run_id
          WHERE c.project_id = ?1
            AND c.consumer_id = ?2
            AND c.active_run_id IS NOT NULL",
        params![project_id, CURSOR_CONSUMER_ID],
        |row| {
            Ok(ActiveReservation {
                run_id: row.get(0)?,
                through_sequence: row.get(1)?,
                semantic_epoch_id: row.get(2)?,
                acknowledged_through_sequence: row.get(3)?,
                run_status: row.get(4)?,
                terminal_reason_code: row.get(5)?,
            })
        },
    )
    .optional()
    .map_err(Into::into)
}

fn select_next_project(conn: &Connection) -> anyhow::Result<Option<String>> {
    let active: Option<String> = conn
        .query_row(
            "SELECT cursor.project_id
               FROM narrative_change_cursors cursor
               LEFT JOIN narrative_extraction_runs run ON run.id = cursor.active_run_id
               JOIN narrative_semantic_epochs epoch
                 ON epoch.id = (
                   SELECT current.id FROM narrative_semantic_epochs current
                    WHERE current.project_id = cursor.project_id
                    ORDER BY current.epoch_number DESC LIMIT 1
                 )
              WHERE cursor.consumer_id = ?1 AND cursor.active_run_id IS NOT NULL
                AND (
                  cursor.semantic_epoch_id IS NULL
                  OR cursor.semantic_epoch_id <> epoch.id
                  OR run.status IS NULL
                  OR run.status <> 'failed'
                  OR COALESCE(run.terminal_reason_code, '') <>
                     'NEX_INCREMENTAL_FRESHNESS_RETRY_EXHAUSTED'
                )
              ORDER BY cursor.updated_at ASC, cursor.project_id ASC
              LIMIT 1",
            [CURSOR_CONSUMER_ID],
            |row| row.get(0),
        )
        .optional()?;
    if active.is_some() {
        return Ok(active);
    }

    conn.query_row(
        "SELECT event.project_id
           FROM narrative_change_events event
           LEFT JOIN narrative_change_cursors cursor
             ON cursor.project_id = event.project_id
            AND cursor.consumer_id = ?1
          WHERE event.canonical_sequence >
                COALESCE(cursor.acknowledged_through_sequence, 0)
            AND cursor.active_run_id IS NULL
            AND EXISTS (
              SELECT 1 FROM narrative_semantic_epochs epoch
               WHERE epoch.project_id = event.project_id
            )
          GROUP BY event.project_id
          ORDER BY MIN(COALESCE(julianday(cursor.updated_at), 0)) ASC,
                   MIN(event.canonical_sequence) ASC, event.project_id ASC
          LIMIT 1",
        [CURSOR_CONSUMER_ID],
        |row| row.get(0),
    )
    .optional()
    .map_err(Into::into)
}

/// Select the next candidate while a CI-only hold is active. The production
/// selector above remains unchanged; this copy excludes the held project at
/// both the active-reservation and pending-Feed branches so another project
/// can make progress before the held candidate is reported.
fn select_next_project_excluding(
    conn: &Connection,
    excluded_project_id: &str,
) -> anyhow::Result<Option<String>> {
    let active: Option<String> = conn
        .query_row(
            "SELECT cursor.project_id
               FROM narrative_change_cursors cursor
               LEFT JOIN narrative_extraction_runs run ON run.id = cursor.active_run_id
               JOIN narrative_semantic_epochs epoch
                 ON epoch.id = (
                   SELECT current.id FROM narrative_semantic_epochs current
                    WHERE current.project_id = cursor.project_id
                    ORDER BY current.epoch_number DESC LIMIT 1
                 )
              WHERE cursor.consumer_id = ?1
                AND cursor.project_id <> ?2
                AND cursor.active_run_id IS NOT NULL
                AND (
                  cursor.semantic_epoch_id IS NULL
                  OR cursor.semantic_epoch_id <> epoch.id
                  OR run.status IS NULL
                  OR run.status <> 'failed'
                  OR COALESCE(run.terminal_reason_code, '') <>
                     'NEX_INCREMENTAL_FRESHNESS_RETRY_EXHAUSTED'
                )
              ORDER BY cursor.updated_at ASC, cursor.project_id ASC
              LIMIT 1",
            params![CURSOR_CONSUMER_ID, excluded_project_id],
            |row| row.get(0),
        )
        .optional()?;
    if active.is_some() {
        return Ok(active);
    }

    conn.query_row(
        "SELECT event.project_id
           FROM narrative_change_events event
           LEFT JOIN narrative_change_cursors cursor
             ON cursor.project_id = event.project_id
            AND cursor.consumer_id = ?1
          WHERE event.project_id <> ?2
            AND event.canonical_sequence >
                COALESCE(cursor.acknowledged_through_sequence, 0)
            AND cursor.active_run_id IS NULL
            AND EXISTS (
              SELECT 1 FROM narrative_semantic_epochs epoch
               WHERE epoch.project_id = event.project_id
            )
          GROUP BY event.project_id
          ORDER BY MIN(COALESCE(julianday(cursor.updated_at), 0)) ASC,
                   MIN(event.canonical_sequence) ASC, event.project_id ASC
          LIMIT 1",
        params![CURSOR_CONSUMER_ID, excluded_project_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(Into::into)
}

fn held_project_is_next_candidate(
    conn: &Connection,
    held_project_id: &str,
) -> anyhow::Result<bool> {
    if select_next_project(conn)?.as_deref() == Some(held_project_id) {
        return Ok(true);
    }
    Ok(select_idle_checkpoint_project(conn)?
        .map(|(project_id, _, _)| project_id)
        .as_deref()
        == Some(held_project_id))
}

/// Find one project whose current Epoch has no Feed work left but still lacks
/// a current-Epoch Freshness Run. The zero-width checkpoint is intentionally
/// conservative: a missing cursor is valid only for an empty Feed, while an
/// existing cursor must be fully acknowledged, unreserved, lease-free, and
/// error-free. Any current-Epoch Freshness Run, including a failed or
/// cancelled one, blocks the checkpoint so a malformed history cannot be
/// papered over by a new success row.
fn select_idle_checkpoint_project(
    conn: &Connection,
) -> anyhow::Result<Option<(String, String, i64)>> {
    let mut statement = conn.prepare(
        "SELECT project.id, epoch.id,
                COALESCE((SELECT MAX(event.canonical_sequence)
                            FROM narrative_change_events event
                           WHERE event.project_id = project.id), 0)
           FROM projects project
           JOIN narrative_semantic_epochs epoch
             ON epoch.project_id = project.id
            AND epoch.epoch_number = (
                SELECT MAX(current.epoch_number)
                  FROM narrative_semantic_epochs current
                 WHERE current.project_id = project.id
            )
           LEFT JOIN narrative_change_cursors cursor
             ON cursor.project_id = project.id
            AND cursor.consumer_id = ?1
          WHERE NOT EXISTS (
                SELECT 1
                  FROM narrative_extraction_runs run
                 WHERE run.project_id = project.id
                   AND run.run_kind = 'freshness-evaluation'
                   AND run.semantic_epoch_id = epoch.id
            )
            AND (
              (
                cursor.project_id IS NULL
                AND COALESCE((SELECT MAX(event.canonical_sequence)
                                FROM narrative_change_events event
                               WHERE event.project_id = project.id), 0) = 0
              )
              OR (
                cursor.acknowledged_through_sequence =
                  COALESCE((SELECT MAX(event.canonical_sequence)
                              FROM narrative_change_events event
                             WHERE event.project_id = project.id), 0)
                AND COALESCE(cursor.last_error, '') = ''
                AND cursor.lease_owner IS NULL
                AND cursor.lease_expires_at IS NULL
                AND cursor.active_run_id IS NULL
                AND cursor.reserved_through_sequence IS NULL
                AND cursor.semantic_epoch_id IS NULL
              )
            )
          ORDER BY project.id ASC
          LIMIT 1",
    )?;
    let row = statement
        .query_row([CURSOR_CONSUMER_ID], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })
        .optional()?;
    Ok(row)
}

fn select_idle_checkpoint_project_excluding(
    conn: &Connection,
    excluded_project_id: &str,
) -> anyhow::Result<Option<(String, String, i64)>> {
    let mut statement = conn.prepare(
        "SELECT project.id, epoch.id,
                COALESCE((SELECT MAX(event.canonical_sequence)
                            FROM narrative_change_events event
                           WHERE event.project_id = project.id), 0)
           FROM projects project
           JOIN narrative_semantic_epochs epoch
             ON epoch.project_id = project.id
            AND epoch.epoch_number = (
                SELECT MAX(current.epoch_number)
                  FROM narrative_semantic_epochs current
                 WHERE current.project_id = project.id
            )
           LEFT JOIN narrative_change_cursors cursor
             ON cursor.project_id = project.id
            AND cursor.consumer_id = ?1
          WHERE project.id <> ?2
            AND NOT EXISTS (
                SELECT 1
                  FROM narrative_extraction_runs run
                 WHERE run.project_id = project.id
                   AND run.run_kind = 'freshness-evaluation'
                   AND run.semantic_epoch_id = epoch.id
            )
            AND (
              (
                cursor.project_id IS NULL
                AND COALESCE((SELECT MAX(event.canonical_sequence)
                                FROM narrative_change_events event
                               WHERE event.project_id = project.id), 0) = 0
              )
              OR (
                cursor.acknowledged_through_sequence =
                  COALESCE((SELECT MAX(event.canonical_sequence)
                              FROM narrative_change_events event
                             WHERE event.project_id = project.id), 0)
                AND COALESCE(cursor.last_error, '') = ''
                AND cursor.lease_owner IS NULL
                AND cursor.lease_expires_at IS NULL
                AND cursor.active_run_id IS NULL
                AND cursor.reserved_through_sequence IS NULL
                AND cursor.semantic_epoch_id IS NULL
              )
            )
          ORDER BY project.id ASC
          LIMIT 1",
    )?;
    statement
        .query_row(params![CURSOR_CONSUMER_ID, excluded_project_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })
        .optional()
        .map_err(Into::into)
}

fn load_change_batch_envelope(
    conn: &Connection,
    project_id: &str,
    after_sequence: i64,
    limit: i64,
) -> anyhow::Result<Option<ChangeBatchEnvelope>> {
    // Read only the durable page identity here. Persisted JSON and vocabulary
    // are decoded after a Run/Task/Attempt exists, so one corrupt or
    // forward-version Feed row consumes the same bounded failure budget as an
    // evaluation error instead of starving every project before reservation.
    let mut statement = conn.prepare(
        "SELECT event.id, event.canonical_sequence
           FROM narrative_change_events event
          WHERE event.project_id = ?1
            AND event.canonical_sequence IN (
              SELECT page.canonical_sequence
                FROM narrative_change_events page
               WHERE page.project_id = ?1
                 AND page.canonical_sequence > ?2
               GROUP BY page.canonical_sequence
               ORDER BY page.canonical_sequence
               LIMIT ?3
            )
          ORDER BY event.canonical_sequence, event.event_ordinal, event.id",
    )?;
    let rows = statement
        .query_map(params![project_id, after_sequence, limit], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let Some(through_sequence_inclusive) = rows.iter().map(|(_, sequence)| *sequence).max() else {
        return Ok(None);
    };
    let selected_event_ids = rows
        .into_iter()
        .map(|(event_id, _)| event_id)
        .collect::<Vec<_>>();
    let envelope = load_change_feed_range_envelope(
        conn,
        project_id,
        after_sequence,
        through_sequence_inclusive,
    )?
    .ok_or_else(|| {
        anyhow::anyhow!(
            "NEX_INCREMENTAL_FRESHNESS_CHANGE_FEED_PAGE_MISMATCH: selected Feed page disappeared"
        )
    })?;
    anyhow::ensure!(
        envelope.event_ids == selected_event_ids,
        "NEX_INCREMENTAL_FRESHNESS_CHANGE_FEED_PAGE_MISMATCH: selected Feed page changed while reserving"
    );
    Ok(Some(envelope))
}

fn load_change_feed_range_envelope(
    conn: &Connection,
    project_id: &str,
    after_sequence: i64,
    through_sequence_inclusive: i64,
) -> anyhow::Result<Option<ChangeBatchEnvelope>> {
    // Keep every persisted value as raw SQL text in the fingerprint. This
    // deliberately does not decode Feed JSON or enum vocabulary: malformed
    // rows still need a durable Run and the same bounded retry budget.
    let mut statement = conn.prepare(
        "SELECT event.id, event.canonical_sequence,
                json_array(
                  event.id, event.project_id, event.transaction_id,
                  event.canonical_change_event_uid, event.canonical_sequence,
                  event.event_ordinal, event.object_key_json, event.change_kind,
                  event.mutation_kind, event.before_version, event.before_digest,
                  event.after_version, event.after_digest,
                  event.changed_paths_json, event.text_impact_json,
                  event.structural_impact_json, event.occurred_at,
                  feed_transaction.id, feed_transaction.project_id,
                  feed_transaction.request_id, feed_transaction.source_domain,
                  feed_transaction.source_change_event_uid,
                  feed_transaction.source_change_event_sequence,
                  feed_transaction.cause_kind, feed_transaction.origin,
                  feed_transaction.original_transaction_id,
                  feed_transaction.commit_id, feed_transaction.journal_id,
                  feed_transaction.undo_journal_id,
                  feed_transaction.application_ids_json,
                  feed_transaction.payload_digest, feed_transaction.created_at
                )
           FROM narrative_change_events event
           LEFT JOIN narrative_change_transactions feed_transaction
             ON feed_transaction.project_id = event.project_id
            AND feed_transaction.id = event.transaction_id
          WHERE event.project_id = ?1
            AND event.canonical_sequence > ?2
            AND event.canonical_sequence <= ?3
          ORDER BY event.canonical_sequence, event.event_ordinal, event.id",
    )?;
    let rows = statement
        .query_map(
            params![project_id, after_sequence, through_sequence_inclusive],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )?
        .collect::<Result<Vec<_>, _>>()?;
    let Some(live_through_sequence) = rows.iter().map(|(_, sequence, _)| *sequence).max() else {
        return Ok(None);
    };
    let event_ids = rows
        .iter()
        .map(|(event_id, _, _)| event_id.clone())
        .collect::<Vec<_>>();
    let raw_rows = rows
        .into_iter()
        .map(|(_, _, raw_row)| serde_json::from_str::<Value>(&raw_row))
        .collect::<Result<Vec<_>, _>>()?;
    let feed_page_digest = digest_json(&Value::Array(raw_rows))?;
    Ok(Some(ChangeBatchEnvelope {
        event_ids,
        through_sequence_inclusive: live_through_sequence,
        feed_page_digest,
    }))
}

fn prepare_change_events(
    conn: &Connection,
    project_id: &str,
    after_sequence: i64,
    through_sequence_inclusive: i64,
    fallback_event_ids: &[String],
) -> PreparedChangeEvents {
    let loaded = get_changes_since(
        conn,
        project_id,
        after_sequence,
        MAX_CANONICAL_SEQUENCES_PER_BATCH,
    );
    let events = match loaded {
        Ok(events) => events
            .into_iter()
            .filter(|event| event.canonical_sequence <= through_sequence_inclusive)
            .collect::<Vec<_>>(),
        Err(error) => {
            return PreparedChangeEvents {
                events: Vec::new(),
                affected_objects: fallback_event_ids
                    .iter()
                    .map(|event_id| format!("unresolved-change-feed-event:{event_id}"))
                    .collect(),
                error: Some(format!("{error:#}")),
            };
        }
    };
    let decoded_event_ids = events
        .iter()
        .map(|event| event.event_id.as_str())
        .collect::<Vec<_>>();
    let sealed_event_ids = fallback_event_ids
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>();
    if decoded_event_ids != sealed_event_ids {
        return PreparedChangeEvents {
            events,
            affected_objects: fallback_event_ids
                .iter()
                .map(|event_id| format!("unresolved-change-feed-event:{event_id}"))
                .collect(),
            error: Some(format!(
                "NEX_INCREMENTAL_FRESHNESS_CHANGE_FEED_PAGE_MISMATCH: decoded event IDs do not match sealed range ({after_sequence}, {through_sequence_inclusive}]"
            )),
        };
    }
    match affected_source_identities(project_id, &events) {
        Ok(affected_objects) => PreparedChangeEvents {
            events,
            affected_objects,
            error: None,
        },
        Err(error) => PreparedChangeEvents {
            affected_objects: events
                .iter()
                .map(|event| format!("unresolved-change-feed-event:{}", event.event_id))
                .collect(),
            events,
            error: Some(format!("{error:#}")),
        },
    }
}

fn sealed_change_set_value(
    project_id: &str,
    from_sequence_exclusive: i64,
    through_sequence_inclusive: i64,
    event_ids: &[String],
    affected_objects: &[String],
    feed_page_digest: &str,
) -> Value {
    json!({
        "projectId": project_id,
        "fromSequenceExclusive": from_sequence_exclusive,
        "throughSequenceInclusive": through_sequence_inclusive,
        "eventIds": event_ids,
        "affectedObjects": affected_objects,
        "feedPageDigest": feed_page_digest,
    })
}

fn load_sealed_change_set_for_run(
    conn: &Connection,
    project_id: &str,
    run_id: &str,
    from_sequence_exclusive: i64,
    through_sequence_inclusive: i64,
) -> anyhow::Result<SealedChangeSet> {
    let mut statement = conn.prepare(
        "SELECT input_json
           FROM narrative_extraction_tasks
          WHERE run_id = ?1 AND task_kind = ?2
          ORDER BY id",
    )?;
    let task_inputs = statement
        .query_map(params![run_id, TASK_KIND], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    anyhow::ensure!(
        task_inputs.len() == 1,
        "NEX_INCREMENTAL_FRESHNESS_CHANGE_SET_INVALID: Run '{run_id}' must have exactly one {TASK_KIND} Task"
    );
    let input_json = &task_inputs[0];
    let input: Value = serde_json::from_str(input_json).map_err(|error| {
        anyhow::anyhow!(
            "NEX_INCREMENTAL_FRESHNESS_CHANGE_SET_INVALID: Task input is unreadable: {error}"
        )
    })?;
    let change_set_id = input
        .get("changeSetId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            anyhow::anyhow!(
                "NEX_INCREMENTAL_FRESHNESS_CHANGE_SET_INVALID: Task input has no changeSetId"
            )
        })?;
    let (sealed_from, sealed_through, event_ids_json, affected_objects_json, digest): (
        i64,
        i64,
        String,
        String,
        String,
    ) = conn.query_row(
        "SELECT from_sequence_exclusive, through_sequence_inclusive,
                event_ids_json, affected_objects_json, digest
           FROM narrative_change_sets
          WHERE id = ?1 AND project_id = ?2",
        params![change_set_id, project_id],
        |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        },
    )?;
    anyhow::ensure!(
        sealed_from == from_sequence_exclusive && sealed_through == through_sequence_inclusive,
        "NEX_INCREMENTAL_FRESHNESS_CHANGE_SET_INVALID: sealed range ({sealed_from}, {sealed_through}] does not match reserved range ({from_sequence_exclusive}, {through_sequence_inclusive}]"
    );
    let event_ids = serde_json::from_str::<Vec<String>>(&event_ids_json).map_err(|error| {
        anyhow::anyhow!(
            "NEX_INCREMENTAL_FRESHNESS_CHANGE_SET_INVALID: eventIdsJson is unreadable: {error}"
        )
    })?;
    anyhow::ensure!(
        !event_ids.is_empty() && event_ids.iter().all(|event_id| !event_id.is_empty()),
        "NEX_INCREMENTAL_FRESHNESS_CHANGE_SET_INVALID: sealed event IDs must be non-empty"
    );
    let affected_objects =
        serde_json::from_str::<Vec<String>>(&affected_objects_json).map_err(|error| {
            anyhow::anyhow!(
                "NEX_INCREMENTAL_FRESHNESS_CHANGE_SET_INVALID: affectedObjectsJson is unreadable: {error}"
            )
        })?;
    anyhow::ensure!(
        digest.starts_with("sha256:") && digest.len() == "sha256:".len() + 64,
        "NEX_INCREMENTAL_FRESHNESS_CHANGE_SET_INVALID: digest is not a SHA-256 token"
    );
    Ok(SealedChangeSet {
        event_ids,
        affected_objects,
        digest,
    })
}

fn prepare_reserved_change_events(
    conn: &Connection,
    project_id: &str,
    run_id: &str,
    from_sequence_exclusive: i64,
    through_sequence_inclusive: i64,
) -> PreparedChangeEvents {
    let sealed = match load_sealed_change_set_for_run(
        conn,
        project_id,
        run_id,
        from_sequence_exclusive,
        through_sequence_inclusive,
    ) {
        Ok(sealed) => sealed,
        Err(error) => {
            return PreparedChangeEvents {
                events: Vec::new(),
                affected_objects: vec![format!("unresolved-change-set:{run_id}")],
                error: Some(format!("{error:#}")),
            };
        }
    };
    let live_envelope = match load_change_feed_range_envelope(
        conn,
        project_id,
        from_sequence_exclusive,
        through_sequence_inclusive,
    ) {
        Ok(Some(envelope)) => envelope,
        Ok(None) => {
            return PreparedChangeEvents {
                events: Vec::new(),
                affected_objects: sealed
                    .event_ids
                    .iter()
                    .map(|event_id| format!("unresolved-change-feed-event:{event_id}"))
                    .collect(),
                error: Some(format!(
                    "NEX_INCREMENTAL_FRESHNESS_CHANGE_FEED_PAGE_MISMATCH: sealed range ({from_sequence_exclusive}, {through_sequence_inclusive}] is empty"
                )),
            };
        }
        Err(error) => {
            return PreparedChangeEvents {
                events: Vec::new(),
                affected_objects: sealed
                    .event_ids
                    .iter()
                    .map(|event_id| format!("unresolved-change-feed-event:{event_id}"))
                    .collect(),
                error: Some(format!("{error:#}")),
            };
        }
    };
    let live_sealed_value = sealed_change_set_value(
        project_id,
        from_sequence_exclusive,
        through_sequence_inclusive,
        &sealed.event_ids,
        &sealed.affected_objects,
        &live_envelope.feed_page_digest,
    );
    let live_change_set_digest = match digest_json(&live_sealed_value) {
        Ok(digest) => digest,
        Err(error) => {
            return PreparedChangeEvents {
                events: Vec::new(),
                affected_objects: sealed.affected_objects,
                error: Some(format!("{error:#}")),
            };
        }
    };
    if live_envelope.event_ids != sealed.event_ids
        || live_envelope.through_sequence_inclusive != through_sequence_inclusive
        || live_change_set_digest != sealed.digest
    {
        return PreparedChangeEvents {
            events: Vec::new(),
            affected_objects: sealed
                .event_ids
                .iter()
                .map(|event_id| format!("unresolved-change-feed-event:{event_id}"))
                .collect(),
            error: Some(format!(
                "NEX_INCREMENTAL_FRESHNESS_CHANGE_FEED_PAGE_MISMATCH: live Feed rows do not match the sealed Change Set for range ({from_sequence_exclusive}, {through_sequence_inclusive}]"
            )),
        };
    }
    prepare_change_events(
        conn,
        project_id,
        from_sequence_exclusive,
        through_sequence_inclusive,
        &sealed.event_ids,
    )
}

fn create_and_claim_batch_in_tx(
    conn: &Connection,
    project_id: &str,
    semantic_epoch_id: &str,
) -> anyhow::Result<ReservationOutcome> {
    let acknowledged = conn
        .query_row(
            "SELECT acknowledged_through_sequence
               FROM narrative_change_cursors
              WHERE project_id = ?1 AND consumer_id = ?2",
            params![project_id, CURSOR_CONSUMER_ID],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or(0);
    let Some(envelope) = load_change_batch_envelope(
        conn,
        project_id,
        acknowledged,
        MAX_CANONICAL_SEQUENCES_PER_BATCH,
    )?
    else {
        return Ok(ReservationOutcome::Idle);
    };
    let through_sequence = envelope.through_sequence_inclusive;
    let prepared = prepare_change_events(
        conn,
        project_id,
        acknowledged,
        through_sequence,
        &envelope.event_ids,
    );
    let affected_objects = prepared.affected_objects;
    let event_ids = envelope.event_ids;
    let sealed = sealed_change_set_value(
        project_id,
        acknowledged,
        through_sequence,
        &event_ids,
        &affected_objects,
        &envelope.feed_page_digest,
    );
    let digest = digest_json(&sealed)?;
    let change_set_id = format!(
        "incremental-freshness:{}",
        digest.trim_start_matches("sha256:")
    );
    let now = now_string();
    conn.execute(
        "INSERT OR IGNORE INTO narrative_change_sets
            (id, project_id, from_sequence_exclusive, through_sequence_inclusive,
             event_ids_json, affected_objects_json, digest, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            change_set_id,
            project_id,
            acknowledged,
            through_sequence,
            serde_json::to_string(&event_ids)?,
            serde_json::to_string(&affected_objects)?,
            digest,
            now,
        ],
    )?;

    let work_key = format!(
        "incremental-freshness:{semantic_epoch_id}:{acknowledged}:{through_sequence}:{}",
        digest.trim_start_matches("sha256:")
    );
    let created = create_system_run_in_tx(
        conn,
        project_id,
        "freshness-evaluation",
        semantic_epoch_id,
        &work_key,
        &sealed,
        &digest,
        SystemRunWorkKeyReuse::RunningOnly,
        None,
    )?;
    let run_id = required_json_string(&created, "runId")?.to_string();
    let run_status = required_json_string(&created, "status")?;
    conn.execute(
        "UPDATE narrative_extraction_runs
            SET consumer_id = ?1
          WHERE id = ?2 AND project_id = ?3
            AND (consumer_id IS NULL OR consumer_id = ?1)",
        params![CURSOR_CONSUMER_ID, run_id, project_id],
    )?;
    reserve_cursor_range_in_tx(
        conn,
        project_id,
        CURSOR_CONSUMER_ID,
        semantic_epoch_id,
        &run_id,
        through_sequence,
    )?;

    let has_more = has_changes_after(conn, project_id, through_sequence)?;
    anyhow::ensure!(
        run_status == "running",
        "NEX_INCREMENTAL_FRESHNESS_RUN_NOT_RESUMABLE: run '{run_id}' is '{run_status}'"
    );

    ensure_batch_task_in_tx(
        conn,
        &run_id,
        &change_set_id,
        acknowledged,
        through_sequence,
    )?;
    claim_reserved_batch_in_tx(
        conn,
        project_id,
        semantic_epoch_id,
        &run_id,
        acknowledged,
        through_sequence,
        prepared.events,
        prepared.error,
        has_more,
    )
}

fn create_and_claim_idle_checkpoint_in_tx(
    conn: &Connection,
    project_id: &str,
    semantic_epoch_id: &str,
    feed_head: i64,
) -> anyhow::Result<ReservationOutcome> {
    anyhow::ensure!(
        feed_head >= 0,
        "NEX_INCREMENTAL_FRESHNESS_FEED_HEAD_INVALID"
    );
    let live_feed_head = current_feed_head(conn, project_id)?;
    anyhow::ensure!(
        live_feed_head == feed_head,
        "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_STALE: Feed head changed before reservation"
    );
    let epoch = get_current_epoch(conn, project_id)?.ok_or_else(|| {
        anyhow::anyhow!(
            "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_EPOCH_MISSING: project '{project_id}' has no current Semantic Epoch"
        )
    })?;
    anyhow::ensure!(
        epoch.id == semantic_epoch_id,
        "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_EPOCH_STALE: current Semantic Epoch changed before reservation"
    );
    ensure_idle_checkpoint_cursor_is_clean(conn, project_id, feed_head)?;
    ensure_no_current_epoch_incremental_run(conn, project_id, semantic_epoch_id)?;

    let input_payload = json!({
        "kind": IDLE_CHECKPOINT_KIND,
        "version": IDLE_CHECKPOINT_VERSION,
        "projectId": project_id,
        "semanticEpochId": semantic_epoch_id,
        "fromSequenceExclusive": feed_head,
        "throughSequenceInclusive": feed_head,
        "feedHead": feed_head,
    });
    let input_digest = idle_checkpoint_digest(&input_payload);
    let task_input = idle_checkpoint_task_input(&input_payload, &input_digest)?;
    let spec_json = json!({
        "kind": "incremental-freshness-idle-checkpoint@1",
        "inputDigest": input_digest,
    });
    let spec_digest = idle_checkpoint_digest(&spec_json);
    let work_key = format!(
        "incremental-freshness:{semantic_epoch_id}:{feed_head}:{feed_head}:{}",
        input_digest.trim_start_matches("sha256:")
    );
    let created = create_system_run_in_tx(
        conn,
        project_id,
        "freshness-evaluation",
        semantic_epoch_id,
        &work_key,
        &spec_json,
        &spec_digest,
        SystemRunWorkKeyReuse::None,
        None,
    )?;
    let run_id = required_json_string(&created, "runId")?.to_string();
    conn.execute(
        "UPDATE narrative_extraction_runs
            SET consumer_id = ?1
          WHERE id = ?2 AND project_id = ?3
            AND (consumer_id IS NULL OR consumer_id = ?1)",
        params![CURSOR_CONSUMER_ID, run_id, project_id],
    )?;
    reserve_cursor_range_in_tx(
        conn,
        project_id,
        CURSOR_CONSUMER_ID,
        semantic_epoch_id,
        &run_id,
        feed_head,
    )?;
    ensure_idle_checkpoint_task_in_tx(conn, &run_id, &task_input)?;
    let claimed = claim_reserved_batch_in_tx(
        conn,
        project_id,
        semantic_epoch_id,
        &run_id,
        feed_head,
        feed_head,
        Vec::new(),
        None,
        false,
    )?;
    anyhow::ensure!(
        matches!(claimed, ReservationOutcome::Claimed(ref batch) if batch.idle_checkpoint),
        "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_CLAIM_FAILED: checkpoint Task was not claimable"
    );
    Ok(claimed)
}

fn idle_checkpoint_task_input(payload: &Value, input_digest: &str) -> anyhow::Result<Value> {
    let mut input = payload
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("idle checkpoint payload must be an object"))?
        .clone();
    input.insert(
        "inputDigest".to_owned(),
        Value::String(input_digest.to_owned()),
    );
    Ok(Value::Object(input))
}

fn ensure_idle_checkpoint_task_in_tx(
    conn: &Connection,
    run_id: &str,
    task_input: &Value,
) -> anyhow::Result<()> {
    let task_id = format!("{run_id}:batch");
    // Task/Attempt timestamps are part of the idle checkpoint's readiness
    // envelope.  Use the project-scoped Run lifecycle allocator rather than
    // wall-clock time so an imported/future Run cannot make its own producer
    // evidence appear causally inverted.
    let created_at = idle_checkpoint_lifecycle_timestamp_in_tx(conn, run_id)?;
    conn.execute(
        "INSERT INTO narrative_extraction_tasks
            (id, run_id, task_kind, status, input_json, priority,
             attempt_count, created_at, version)
         VALUES (?1, ?2, ?3, 'queued', ?4, 100, 0, ?5, 0)",
        params![
            task_id,
            run_id,
            TASK_KIND,
            serde_json::to_string(task_input)?,
            created_at,
        ],
    )?;
    Ok(())
}

/// Return a canonical lifecycle instant for an idle checkpoint entity.
///
/// Automatic system Runs use a project-wide lifecycle allocator because an
/// imported workspace may legitimately contain future-dated Run evidence.
/// Idle Task/Attempt rows must share that authority: a wall-clock timestamp
/// is not a valid lower bound when the owning Run starts in the future.  Include
/// existing idle Task/Attempt timestamps as well so retries and recovery never
/// move the envelope backwards, while leaving ordinary Feed timestamps on
/// their existing path.
fn idle_checkpoint_lifecycle_timestamp_in_tx(
    conn: &Connection,
    run_id: &str,
) -> anyhow::Result<String> {
    let project_id: String = conn.query_row(
        "SELECT project_id FROM narrative_extraction_runs WHERE id = ?1",
        [run_id],
        |row| row.get(0),
    )?;
    let allocator_timestamp = next_run_lifecycle_timestamp_in_tx(conn, &project_id)?;
    let mut latest = parse_run_lifecycle_instant(&allocator_timestamp)?;

    let mut task_statement = conn.prepare(
        "SELECT created_at, started_at, completed_at
           FROM narrative_extraction_tasks
          WHERE run_id = ?1",
    )?;
    let tasks = task_statement.query_map([run_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
        ))
    })?;
    for task in tasks {
        let (created_at, started_at, completed_at) = task?;
        for value in [Some(created_at), started_at, completed_at]
            .into_iter()
            .flatten()
        {
            latest = latest.max(parse_run_lifecycle_instant(&value)?);
        }
    }

    let mut attempt_statement = conn.prepare(
        "SELECT attempt.started_at, attempt.completed_at
           FROM narrative_extraction_attempts attempt
           JOIN narrative_extraction_tasks task ON task.id = attempt.task_id
          WHERE task.run_id = ?1",
    )?;
    let attempts = attempt_statement.query_map([run_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
    })?;
    for attempt in attempts {
        let (started_at, completed_at) = attempt?;
        for value in [Some(started_at), completed_at].into_iter().flatten() {
            latest = latest.max(parse_run_lifecycle_instant(&value)?);
        }
    }

    Ok(latest.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
}

fn current_feed_head(conn: &Connection, project_id: &str) -> anyhow::Result<i64> {
    conn.query_row(
        "SELECT COALESCE(MAX(canonical_sequence), 0)
           FROM narrative_change_events
          WHERE project_id = ?1",
        [project_id],
        |row| row.get(0),
    )
    .map_err(Into::into)
}

fn ensure_idle_checkpoint_cursor_is_clean(
    conn: &Connection,
    project_id: &str,
    feed_head: i64,
) -> anyhow::Result<()> {
    let cursor: Option<IdleCheckpointCursorState> = conn
        .query_row(
            "SELECT acknowledged_through_sequence, lease_owner, lease_expires_at,
                    last_error, reserved_through_sequence, active_run_id
               FROM narrative_change_cursors
              WHERE project_id = ?1 AND consumer_id = ?2",
            params![project_id, CURSOR_CONSUMER_ID],
            |row| {
                Ok(IdleCheckpointCursorState {
                    acknowledged_through_sequence: row.get(0)?,
                    lease_owner: row.get(1)?,
                    lease_expires_at: row.get(2)?,
                    last_error: row.get(3)?,
                    reserved_through_sequence: row.get(4)?,
                    active_run_id: row.get(5)?,
                })
            },
        )
        .optional()?;
    let Some(cursor) = cursor else {
        anyhow::ensure!(
            feed_head == 0,
            "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_CURSOR_MISSING: non-empty Feed requires a cursor"
        );
        return Ok(());
    };
    anyhow::ensure!(
        cursor.acknowledged_through_sequence == feed_head,
        "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_CURSOR_NOT_AT_HEAD: acknowledged {}, feed head {feed_head}",
        cursor.acknowledged_through_sequence
    );
    anyhow::ensure!(
        cursor.lease_owner.is_none()
            && cursor.lease_expires_at.is_none()
            && cursor.reserved_through_sequence.is_none()
            && cursor.active_run_id.is_none()
            && cursor
                .last_error
                .as_deref()
                .is_none_or(|error| error.trim().is_empty()),
        "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_CURSOR_NOT_CLEAN: cursor has an active reservation, lease, or error"
    );
    Ok(())
}

fn ensure_no_current_epoch_incremental_run(
    conn: &Connection,
    project_id: &str,
    semantic_epoch_id: &str,
) -> anyhow::Result<()> {
    let existing: bool = conn.query_row(
        "SELECT EXISTS(
           SELECT 1 FROM narrative_extraction_runs
            WHERE project_id = ?1
              AND run_kind = 'freshness-evaluation'
              AND semantic_epoch_id = ?2
         )",
        params![project_id, semantic_epoch_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(
        !existing,
        "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_RUN_EXISTS: current Epoch already has a Freshness Run"
    );
    Ok(())
}

fn resume_active_batch_in_tx(
    conn: &Connection,
    project_id: &str,
    semantic_epoch_id: &str,
    active: ActiveReservation,
) -> anyhow::Result<ReservationOutcome> {
    let idle_checkpoint = idle_checkpoint_intent_in_tx(conn, &active, semantic_epoch_id)?;
    // DR-JF-16: a zero-width checkpoint whose Feed head moved past it is decided
    // before the exhausted-Task and expired-Attempt handling below. The close keeps
    // the Attempt, the Task and the Run in the contended shape, and a Task on its
    // last Attempt is closed the same way rather than terminalized. `None` writes
    // nothing: the checkpoint is not intact, its Run is not running, or its Task is
    // neither closable nor held by a live lease. The branches below and the STALE
    // refusal further down then decide it, as they do without this close.
    if idle_checkpoint
        && active.acknowledged_through_sequence == active.through_sequence
        && current_feed_head(conn, project_id)? > active.through_sequence
    {
        if let Some(outcome) =
            resume_moved_idle_checkpoint_in_tx(conn, project_id, semantic_epoch_id, &active)?
        {
            return Ok(outcome);
        }
    }
    let exhausted_interrupted_task: Option<String> = conn
        .query_row(
            "SELECT id
               FROM narrative_extraction_tasks
              WHERE run_id = ?1 AND status = 'running'
                AND attempt_count >= ?2
                AND lease_expires_at IS NOT NULL
                AND julianday(lease_expires_at) < julianday('now')
              LIMIT 1",
            params![active.run_id, MAX_ATTEMPTS_PER_BATCH],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(task_id) = exhausted_interrupted_task {
        let message = "incremental Freshness worker was interrupted and exhausted its retry budget";
        let task_updated = if idle_checkpoint {
            let lifecycle_at = idle_checkpoint_lifecycle_timestamp_in_tx(conn, &active.run_id)?;
            conn.execute(
                "UPDATE narrative_extraction_attempts
                    SET status = 'failed', completed_at = ?1,
                        error_message = ?2,
                        failure_code = 'NEX_INCREMENTAL_FRESHNESS_RETRY_EXHAUSTED',
                        retry_disposition = 'terminal', policy_version = ?3,
                        next_attempt_at = NULL
                  WHERE status = 'running' AND task_id = ?4",
                params![lifecycle_at, message, FAILURE_POLICY_VERSION, task_id],
            )?;
            conn.execute(
                "UPDATE narrative_extraction_tasks
                    SET status = 'failed', error_message = ?1,
                        lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
                        completed_at = ?2, version = version + 1
                  WHERE id = ?3 AND run_id = ?4 AND status = 'running'",
                params![message, lifecycle_at, task_id, active.run_id],
            )?
        } else {
            conn.execute(
                "UPDATE narrative_extraction_attempts
                    SET status = 'failed', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                        error_message = ?1,
                        failure_code = 'NEX_INCREMENTAL_FRESHNESS_RETRY_EXHAUSTED',
                        retry_disposition = 'terminal', policy_version = ?2,
                        next_attempt_at = NULL
                  WHERE status = 'running' AND task_id = ?3",
                params![message, FAILURE_POLICY_VERSION, task_id],
            )?;
            conn.execute(
                "UPDATE narrative_extraction_tasks
                    SET status = 'failed', error_message = ?1,
                        lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
                        completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), version = version + 1
                  WHERE id = ?2 AND run_id = ?3 AND status = 'running'",
                params![message, task_id, active.run_id],
            )?
        };
        anyhow::ensure!(
            task_updated == 1,
            "NEX_INCREMENTAL_FRESHNESS_LEASE_LOST: exhausted interrupted Task changed owner"
        );
        transition_run_status_in_tx(conn, &active.run_id, NarrativeRunStatus::Failed)?;
        conn.execute(
            "UPDATE narrative_extraction_runs
                SET terminal_reason_code = 'NEX_INCREMENTAL_FRESHNESS_RETRY_EXHAUSTED'
              WHERE id = ?1 AND status = 'failed'",
            [active.run_id.as_str()],
        )?;
        let cursor_updated = conn.execute(
            "UPDATE narrative_change_cursors
                SET lease_owner = NULL, lease_expires_at = NULL,
                    last_error = ?1, updated_at = datetime('now')
              WHERE project_id = ?2 AND consumer_id = ?3
                AND active_run_id = ?4 AND semantic_epoch_id = ?5
                AND reserved_through_sequence = ?6",
            params![
                message,
                project_id,
                CURSOR_CONSUMER_ID,
                active.run_id,
                semantic_epoch_id,
                active.through_sequence,
            ],
        )?;
        anyhow::ensure!(
            cursor_updated == 1,
            "NEX_INCREMENTAL_FRESHNESS_LEASE_LOST: exhausted interrupted cursor changed owner"
        );
        return Ok(ReservationOutcome::Idle);
    }

    // claim_next_task can reclaim an expired Task but does not terminalize
    // the displaced Attempt.  Close it first so recovery never leaves two
    // durable `running` Attempts for one Task.
    if idle_checkpoint {
        let lifecycle_at = idle_checkpoint_lifecycle_timestamp_in_tx(conn, &active.run_id)?;
        conn.execute(
            "UPDATE narrative_extraction_attempts
                SET status = 'failed', completed_at = ?1,
                    error_message = 'incremental Freshness worker was interrupted',
                    failure_code = 'NEX_INCREMENTAL_FRESHNESS_INTERRUPTED',
                    retry_disposition = 'retryable', policy_version = ?2,
                    next_attempt_at = ?1
              WHERE status = 'running'
                AND task_id IN (
                  SELECT id FROM narrative_extraction_tasks
                   WHERE run_id = ?3 AND status = 'running'
                     AND lease_expires_at IS NOT NULL
                     AND julianday(lease_expires_at) < julianday('now')
                )",
            params![lifecycle_at, FAILURE_POLICY_VERSION, active.run_id],
        )?;
    } else {
        conn.execute(
            "UPDATE narrative_extraction_attempts
                SET status = 'failed', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                    error_message = 'incremental Freshness worker was interrupted',
                    failure_code = 'NEX_INCREMENTAL_FRESHNESS_INTERRUPTED',
                    retry_disposition = 'retryable', policy_version = ?1,
                    next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
              WHERE status = 'running'
                AND task_id IN (
                  SELECT id FROM narrative_extraction_tasks
                   WHERE run_id = ?2 AND status = 'running'
                     AND lease_expires_at IS NOT NULL
                     AND julianday(lease_expires_at) < julianday('now')
                )",
            params![FAILURE_POLICY_VERSION, active.run_id],
        )?;
    }

    if idle_checkpoint {
        anyhow::ensure!(
            active.acknowledged_through_sequence == active.through_sequence,
            "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_SHAPE_INVALID: resumed checkpoint is not zero-width"
        );
        // A head that moved past the checkpoint was decided above (DR-JF-16); a
        // checkpoint that is not intact is refused here.
        let live_feed_head = current_feed_head(conn, project_id)?;
        anyhow::ensure!(
            live_feed_head == active.through_sequence,
            "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_STALE: Feed head changed before resume"
        );
        return claim_reserved_batch_in_tx(
            conn,
            project_id,
            semantic_epoch_id,
            &active.run_id,
            active.acknowledged_through_sequence,
            active.through_sequence,
            Vec::new(),
            None,
            false,
        );
    }

    let prepared = prepare_reserved_change_events(
        conn,
        project_id,
        &active.run_id,
        active.acknowledged_through_sequence,
        active.through_sequence,
    );
    let has_more = has_changes_after(conn, project_id, active.through_sequence)?;

    claim_reserved_batch_in_tx(
        conn,
        project_id,
        semantic_epoch_id,
        &active.run_id,
        active.acknowledged_through_sequence,
        active.through_sequence,
        prepared.events,
        prepared.error,
        has_more,
    )
}

/// Resume of an idle checkpoint whose Feed head moved past its reserved
/// through. Three outcomes, decided on the checkpoint's Run and its single Task:
/// - An intact checkpoint of a running Run whose Task is closable (queued, or
///   running with a readable expiry that has passed): the Task and the Run become
///   failed with the contended code, the reservation is returned without an
///   acknowledgement, and the Feed range is reserved in the same transaction.
/// - A running Task whose lease reads as a time that has not passed: `Idle`.
///   Nothing is written, because another worker holds it.
/// - Anything else (a Run that is not running, a checkpoint that is not intact,
///   a failed or cancelled Task, a NULL lease, an expiry that does not read as a
///   timestamp): `None`. Nothing is written here, and the caller's existing
///   branches decide it: the exhausted-Task branch first, then the STALE refusal.
fn resume_moved_idle_checkpoint_in_tx(
    conn: &Connection,
    project_id: &str,
    semantic_epoch_id: &str,
    active: &ActiveReservation,
) -> anyhow::Result<Option<ReservationOutcome>> {
    let identity = IdleCheckpointIdentity {
        project_id,
        run_id: &active.run_id,
        semantic_epoch_id,
        from_sequence_exclusive: active.acknowledged_through_sequence,
        through_sequence_inclusive: active.through_sequence,
    };
    // Only a running Run is closed: the common transition table refuses
    // `pending -> failed`, so a pending Run is left to the caller's branches.
    if active.run_status.as_deref() != Some("running")
        || !idle_checkpoint_is_intact_in_tx(conn, &identity)?
    {
        return Ok(None);
    }
    match moved_checkpoint_task_state_in_tx(conn, &active.run_id)? {
        MovedCheckpointTaskState::Closable => {
            close_moved_idle_checkpoint_in_tx(conn, project_id, semantic_epoch_id, active)?;
            create_and_claim_batch_in_tx(conn, project_id, semantic_epoch_id).map(Some)
        }
        MovedCheckpointTaskState::HeldByLiveLease => Ok(Some(ReservationOutcome::Idle)),
        MovedCheckpointTaskState::Neither => Ok(None),
    }
}

/// Closes the moved checkpoint's Run the way a contended publication closes one
/// (`requeue_after_failure`). A running Attempt becomes failed with the contended
/// code, terminal, with `next_attempt_at` NULL; an Attempt that already failed
/// keeps its history. The Task and the Run become failed with the contended code.
/// The cursor records the contended message in `last_error`, and the reservation
/// is returned without an acknowledgement, in the caller's transaction. The next
/// claim in that same transaction clears `last_error` (the claim code is
/// unchanged), so until the Feed range is published the readiness reader reports
/// Incomplete (`cursor-acknowledges-before-feed-head`). The Run is closed as a
/// failure, not superseded, because the epoch's readiness reader does not accept
/// a superseded Run.
fn close_moved_idle_checkpoint_in_tx(
    conn: &Connection,
    project_id: &str,
    semantic_epoch_id: &str,
    active: &ActiveReservation,
) -> anyhow::Result<()> {
    const MESSAGE: &str = "incremental Freshness Feed head moved past the idle checkpoint";
    let lifecycle_at = idle_checkpoint_lifecycle_timestamp_in_tx(conn, &active.run_id)?;
    conn.execute(
        "UPDATE narrative_extraction_attempts
            SET status = 'failed', completed_at = ?1, error_message = ?2,
                failure_code = ?3, retry_disposition = 'terminal', policy_version = ?4,
                next_attempt_at = NULL
          WHERE status = 'running'
            AND task_id IN (
              SELECT id FROM narrative_extraction_tasks WHERE run_id = ?5
            )",
        params![
            lifecycle_at,
            MESSAGE,
            PUBLISH_CONTENDED,
            FAILURE_POLICY_VERSION,
            active.run_id
        ],
    )?;
    let task_updated = conn.execute(
        "UPDATE narrative_extraction_tasks
            SET status = 'failed', error_message = ?1,
                lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
                completed_at = ?2, version = version + 1
          WHERE run_id = ?3 AND status IN ('queued', 'running')",
        params![MESSAGE, lifecycle_at, active.run_id],
    )?;
    anyhow::ensure!(
        task_updated == 1,
        "NEX_INCREMENTAL_FRESHNESS_LEASE_LOST: moved idle checkpoint Task changed owner"
    );
    transition_run_status_in_tx(conn, &active.run_id, NarrativeRunStatus::Failed)?;
    conn.execute(
        "UPDATE narrative_extraction_runs
            SET terminal_reason_code = ?1
          WHERE id = ?2 AND status = 'failed'",
        params![PUBLISH_CONTENDED, active.run_id],
    )?;
    let cursor_updated = conn.execute(
        "UPDATE narrative_change_cursors
            SET lease_owner = NULL, lease_expires_at = NULL,
                last_error = ?1, updated_at = datetime('now')
          WHERE project_id = ?2 AND consumer_id = ?3
            AND active_run_id = ?4 AND semantic_epoch_id = ?5
            AND reserved_through_sequence = ?6",
        params![
            MESSAGE,
            project_id,
            CURSOR_CONSUMER_ID,
            active.run_id,
            semantic_epoch_id,
            active.through_sequence,
        ],
    )?;
    anyhow::ensure!(
        cursor_updated == 1,
        "NEX_INCREMENTAL_FRESHNESS_LEASE_LOST: moved idle checkpoint cursor changed owner"
    );
    release_cursor_reservation_in_tx(
        conn,
        project_id,
        CURSOR_CONSUMER_ID,
        &active.run_id,
        semantic_epoch_id,
        active.through_sequence,
    )
}

/// Whether the checkpoint's single Task and its Run still name its
/// coordinates, checked with the same validators publication uses.
fn idle_checkpoint_is_intact_in_tx(
    conn: &Connection,
    identity: &IdleCheckpointIdentity<'_>,
) -> anyhow::Result<bool> {
    let tasks: Vec<(String, String)> = {
        let mut statement = conn.prepare(
            "SELECT task_kind, input_json FROM narrative_extraction_tasks WHERE run_id = ?1",
        )?;
        let rows = statement.query_map([identity.run_id], |row| Ok((row.get(0)?, row.get(1)?)))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let [(task_kind, input_json)] = tasks.as_slice() else {
        return Ok(false);
    };
    if task_kind.as_str() != TASK_KIND {
        return Ok(false);
    }
    let Ok(input_digest) = validate_idle_checkpoint_task_input(input_json, identity) else {
        return Ok(false);
    };
    Ok(validate_idle_checkpoint_run_metadata(conn, identity, &input_digest).is_ok())
}

/// What the moved-checkpoint close may do with the checkpoint's single Task.
enum MovedCheckpointTaskState {
    /// Queued, or running with a lease that reads as a timestamp that has
    /// passed: the set `claim_next_task` reclaims.
    Closable,
    /// Running with a lease that reads as a timestamp that has not passed.
    HeldByLiveLease,
    /// Any other status, a NULL lease, or an expiry that does not read as a
    /// timestamp.
    Neither,
}

/// Reads the state in one statement, so both lease comparisons use the same
/// `now`. Two statements could straddle the expiry and report neither, and the
/// caller would then terminalize a Task that the next cycle can close. A NULL or
/// unreadable expiry makes both comparisons NULL and falls to `Neither`.
fn moved_checkpoint_task_state_in_tx(
    conn: &Connection,
    run_id: &str,
) -> anyhow::Result<MovedCheckpointTaskState> {
    let state: i64 = conn.query_row(
        "SELECT CASE
                  WHEN status = 'queued' THEN 1
                  WHEN status = 'running'
                       AND julianday(lease_expires_at) < julianday('now') THEN 1
                  WHEN status = 'running'
                       AND julianday(lease_expires_at) >= julianday('now') THEN 2
                  ELSE 0
                END
           FROM narrative_extraction_tasks
          WHERE run_id = ?1",
        params![run_id],
        |row| row.get(0),
    )?;
    Ok(match state {
        1 => MovedCheckpointTaskState::Closable,
        2 => MovedCheckpointTaskState::HeldByLiveLease,
        _ => MovedCheckpointTaskState::Neither,
    })
}

/// Whether the claim's Epoch is still the current one, read in the failure
/// transaction. Only the idle checkpoint's contended close depends on it.
fn idle_checkpoint_epoch_is_current_in_tx(
    conn: &Connection,
    batch: &ClaimedBatch,
) -> anyhow::Result<bool> {
    Ok(get_current_epoch(conn, &batch.project_id)?
        .is_some_and(|epoch| epoch.id == batch.semantic_epoch_id))
}

#[allow(clippy::too_many_arguments)]
fn claim_reserved_batch_in_tx(
    conn: &Connection,
    project_id: &str,
    semantic_epoch_id: &str,
    run_id: &str,
    from_sequence_exclusive: i64,
    through_sequence_inclusive: i64,
    events: Vec<NarrativeChangeEventRecord>,
    preparation_error: Option<String>,
    has_more: bool,
) -> anyhow::Result<ReservationOutcome> {
    let lease_owner = format!("{CURSOR_CONSUMER_ID}:{}", std::process::id());
    let task_kinds = if from_sequence_exclusive == through_sequence_inclusive {
        // A zero-width reservation is the idle-checkpoint seam.  Claim any
        // task attached to that reservation so a corrupted task_kind cannot
        // divert recovery into the normal Feed branch; publication then
        // rejects the malformed lifecycle through the strict idle validator.
        None
    } else {
        Some(vec![TASK_KIND.to_string()])
    };
    let Some(claimed) = claim_next_task(
        conn,
        &ClaimTaskPayload {
            run_id: run_id.to_string(),
            project_id: project_id.to_string(),
            lease_owner: lease_owner.clone(),
            lease_duration_secs: Some(TASK_LEASE_DURATION_SECS),
            task_kinds,
        },
    )?
    else {
        return Ok(ReservationOutcome::Idle);
    };
    let idle_checkpoint = from_sequence_exclusive == through_sequence_inclusive
        || task_input_has_idle_checkpoint_tag(&claimed.input_json);
    let feed_head_at_claim = current_feed_head(conn, project_id)?;
    if idle_checkpoint {
        let lifecycle_at = idle_checkpoint_lifecycle_timestamp_in_tx(conn, run_id)?;
        if claimed.attempt_number == 1 {
            conn.execute(
                "UPDATE narrative_extraction_tasks
                    SET started_at = ?1
                  WHERE id = ?2 AND run_id = ?3 AND status = 'running'",
                params![lifecycle_at, claimed.task_id, run_id],
            )?;
        }
        conn.execute(
            "UPDATE narrative_extraction_attempts
                SET started_at = ?1
              WHERE id = ?2 AND task_id = ?3 AND status = 'running'",
            params![lifecycle_at, claimed.attempt_id, claimed.task_id],
        )?;
    }
    let updated = conn.execute(
        "UPDATE narrative_change_cursors
            SET lease_owner = ?1, lease_expires_at = ?2, last_error = NULL,
                updated_at = datetime('now')
          WHERE project_id = ?3 AND consumer_id = ?4
            AND active_run_id = ?5 AND semantic_epoch_id = ?6
            AND reserved_through_sequence = ?7",
        params![
            lease_owner,
            claimed.lease_expires_at,
            project_id,
            CURSOR_CONSUMER_ID,
            run_id,
            semantic_epoch_id,
            through_sequence_inclusive,
        ],
    )?;
    anyhow::ensure!(
        updated == 1,
        "NEX_CURSOR_RESERVATION_STALE: lease claim lost"
    );

    Ok(ReservationOutcome::Claimed(Box::new(ClaimedBatch {
        project_id: project_id.to_string(),
        run_id: run_id.to_string(),
        task_id: claimed.task_id,
        attempt_id: claimed.attempt_id,
        lease_owner,
        semantic_epoch_id: semantic_epoch_id.to_string(),
        from_sequence_exclusive,
        through_sequence_inclusive,
        events,
        preparation_error,
        has_more,
        idle_checkpoint,
        feed_head_at_claim,
    })))
}

fn idle_checkpoint_intent_in_tx(
    conn: &Connection,
    active: &ActiveReservation,
    semantic_epoch_id: &str,
) -> anyhow::Result<bool> {
    let (spec_json, work_key): (String, String) = conn.query_row(
        "SELECT spec_json, work_key
           FROM narrative_extraction_runs
          WHERE id = ?1",
        [active.run_id.as_str()],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let spec_is_idle = serde_json::from_str::<Value>(&spec_json)
        .ok()
        .and_then(|spec| spec.get("kind").and_then(Value::as_str).map(str::to_owned))
        .as_deref()
        == Some("incremental-freshness-idle-checkpoint@1");
    let work_key_prefix = format!(
        "incremental-freshness:{semantic_epoch_id}:{}:{}:",
        active.acknowledged_through_sequence, active.through_sequence
    );
    let work_key_is_idle = work_key
        .strip_prefix(&work_key_prefix)
        .is_some_and(|digest| {
            digest.len() == 64
                && digest
                    .chars()
                    .all(|character| character.is_ascii_hexdigit())
        });
    let task_exists: bool = conn.query_row(
        "SELECT EXISTS(
           SELECT 1 FROM narrative_extraction_tasks
            WHERE run_id = ?1
         )",
        params![active.run_id],
        |row| row.get(0),
    )?;
    if !task_exists || active.acknowledged_through_sequence != active.through_sequence {
        return Ok(false);
    }
    if spec_is_idle || work_key_is_idle {
        return Ok(true);
    }
    // A zero-width reservation cannot be represented by a Change Set (the
    // schema requires through > from). Treat a malformed idle descriptor as
    // an idle intent too, so publication reaches the strict tagged-input
    // validator and requeues/terminalizes instead of taking the normal Feed
    // path and accidentally bypassing the checkpoint contract.
    Ok(true)
}

fn task_input_has_idle_checkpoint_tag(input_json: &str) -> bool {
    serde_json::from_str::<Value>(input_json)
        .ok()
        .and_then(|input| input.get("kind").and_then(Value::as_str).map(str::to_owned))
        .as_deref()
        == Some(IDLE_CHECKPOINT_KIND)
}

fn ensure_batch_task_in_tx(
    conn: &Connection,
    run_id: &str,
    change_set_id: &str,
    from_sequence_exclusive: i64,
    through_sequence_inclusive: i64,
) -> anyhow::Result<()> {
    let task_id = format!("{run_id}:batch");
    conn.execute(
        "INSERT OR IGNORE INTO narrative_extraction_tasks
            (id, run_id, task_kind, status, input_json, priority,
             attempt_count, created_at, version)
         VALUES (?1, ?2, ?3, 'queued', ?4, 100, 0, datetime('now'), 0)",
        params![
            task_id,
            run_id,
            TASK_KIND,
            serde_json::to_string(&json!({
                "changeSetId": change_set_id,
                "fromSequenceExclusive": from_sequence_exclusive,
                "throughSequenceInclusive": through_sequence_inclusive,
            }))?,
        ],
    )?;
    Ok(())
}

#[allow(dead_code)]
fn evaluate_batch(db: &Database, batch: &ClaimedBatch) -> anyhow::Result<EvaluationPlan> {
    let mut control = None;
    evaluate_batch_with_control(db, batch, &mut control)
}

fn evaluate_batch_with_control(
    db: &Database,
    batch: &ClaimedBatch,
    control: &mut Option<&mut dyn GraphWorkControl>,
) -> anyhow::Result<EvaluationPlan> {
    check_cycle_control(control, GraphWorkStage::Edge)?;
    if let Some(error) = batch.preparation_error.as_deref() {
        anyhow::bail!("{error}");
    }
    let mut identities = affected_source_identities(&batch.project_id, &batch.events)?;
    // Scope projection notifications are deliberately conservative. Resolve
    // each bound projection after selection; a project tree event is not
    // itself evidence that every projection's revision changed.
    let scope_event = batch
        .events
        .iter()
        .rev()
        .find(|event| event_changes_project_scope_authority(event));
    let projection_sources = if scope_event.is_some() {
        db.with_conn(|conn| {
            Ok::<_, anyhow::Error>(
                all_project_edges(conn, &batch.project_id)?
                    .into_iter()
                    .filter(|edge| {
                        edge.source_object_identity
                            .starts_with("scope-dependency:v1:")
                    })
                    .map(|edge| edge.source_object_identity)
                    .collect::<BTreeSet<_>>(),
            )
        })?
    } else {
        BTreeSet::new()
    };
    identities.extend(projection_sources.iter().cloned());
    // A registry change moves every Scene's Scope generation, so it selects
    // every Scene Scope projection Edge (fail safe: the registry writer also
    // emits one `scene-scope` event per binding, which routes to each anchor).
    let registry_event = batch
        .events
        .iter()
        .rev()
        .find(|event| event_changes_every_scene_scope_projection(event));
    let scene_projection_sources = if registry_event.is_some() {
        db.with_conn(|conn| {
            Ok::<_, anyhow::Error>(
                all_project_edges(conn, &batch.project_id)?
                    .into_iter()
                    .filter(|edge| {
                        edge.source_object_identity
                            .starts_with(super::scene_scope_projection::SOURCE_PREFIX)
                    })
                    .map(|edge| edge.source_object_identity)
                    .collect::<BTreeSet<_>>(),
            )
        })?
    } else {
        BTreeSet::new()
    };
    identities.extend(scene_projection_sources.iter().cloned());
    // An Apply can create a new Application whose Feed event has no Source
    // locator (for example a chronicle event).  The typed transaction still
    // carries the exact Application identities it declared; include those
    // Consumers directly so the same evaluation/publish guards produce their
    // current-epoch Generic Freshness row.  This is deliberately a forward
    // lookup by the declared identity, never a scanner or inferred locator.
    let declared_application_ids = batch
        .events
        .iter()
        .flat_map(|event| event.application_ids.iter().cloned())
        .collect::<BTreeSet<_>>();
    let mut signals = event_signals_by_source(&batch.project_id, &batch.events)?;
    if let Some(event) = scope_event {
        for identity in projection_sources {
            upsert_project_scope_authority_signals(&mut signals, identity, event);
        }
    }
    if let Some(event) = registry_event {
        for identity in scene_projection_sources {
            upsert_project_scope_authority_signals(&mut signals, identity, event);
        }
    }
    let v2_shadow_scope = select_v2_shadow_scope(&batch.events, signals.keys().cloned());
    let component_changed = batch.events.iter().any(is_component_schema_change);
    let requires_full_graph = batch.events.iter().any(requires_full_graph_evaluation);
    let edges = db.with_conn(|conn| {
        let mut edges = BTreeMap::<String, DependencyEdge>::new();
        for identity in identities {
            for edge in find_edges_by_source(conn, &batch.project_id, &identity)? {
                edges.insert(edge.id.clone(), edge);
            }
        }
        for application_id in declared_application_ids {
            for edge in find_edges_by_consumer(
                conn,
                &batch.project_id,
                APPLICATION_CONSUMER_KIND,
                &application_id,
            )? {
                edges.insert(edge.id.clone(), edge);
            }
        }
        if requires_full_graph {
            for edge in all_project_edges(conn, &batch.project_id)? {
                edges.insert(edge.id.clone(), edge);
            }
        }
        Ok(edges)
    })?;

    let mut by_consumer = BTreeMap::<(String, String), Vec<(String, EdgeObservation)>>::new();
    let mut source_states = BTreeMap::<(String, String), ResolvedEdgeSourceState>::new();
    let mut edge_declaration_guards = Vec::new();
    let mut source_state_guards = Vec::new();
    let mut typed_source_state_guards = Vec::new();
    let mut producer_epoch_guards = Vec::new();
    // V2 evidence starts from Feed/source facts only. A V1 Edge's private
    // read-set, anchor, or epoch state must not classify a different sealed
    // V2 declaration for the same Source.
    let source_change_classes = signals
        .iter()
        .map(|(source_object_identity, signal)| {
            (
                source_object_identity.clone(),
                signal
                    .change_class_override
                    .unwrap_or_else(|| source_change_class_from_feed_event(signal.latest)),
            )
        })
        .collect::<BTreeMap<_, _>>();
    let mut affected_edge_count = 0;
    for (index, edge) in edges.values().enumerate() {
        check_cycle_control(control, GraphWorkStage::Edge)?;
        if index % LEASE_HEARTBEAT_EDGE_INTERVAL == 0 {
            renew_batch_lease(db, batch)?;
        }
        edge_declaration_guards.push(edge.clone());
        if is_reserved_semantic_index_consumer_kind(&edge.consumer_kind) {
            // The declared NIR-1 producer rebuilds its complete audited pool;
            // unknown bindings remain reserved. Retain the Edge CAS guard,
            // but leave both classes to their owning classification/worker.
            continue;
        }
        if !is_declared_consumer_kind(&edge.consumer_kind) {
            // A forward-version or reserved Consumer kind has no evaluator in
            // this build. Publish an explicit Unknown/Manual observation so a
            // previous build's Fresh authority cannot survive version skew.
            // The exact Edge declaration is still guarded and the Feed range
            // is acknowledged only after this publication commits.
            affected_edge_count += 1;
            by_consumer
                .entry((edge.consumer_kind.clone(), edge.consumer_key.clone()))
                .or_default()
                .push((edge.id.clone(), unknown_edge_observation()));
            continue;
        }
        // Entity/Relation revisions are evaluated by their typed adapter. Do
        // not send these edges through the generic Source resolver: the
        // codex identities are intentionally outside that authority. The
        // typed token is still guarded at publication so a Feed event that
        // arrives while this batch is evaluating cannot publish Freshness
        // for an obsolete Source observation.
        let typed_state = db.with_conn(|conn| {
            if super::nir1_entity_relation::is_typed_revision_edge(conn, &batch.project_id, edge)? {
                // The observation and the token it was decided from come from
                // one resolution (a projection edge reads the Scope authority
                // once, not once for each).
                Ok::<_, anyhow::Error>(Some(
                    super::nir1_entity_relation::evaluate_typed_edge_for_incremental(
                        conn,
                        &batch.project_id,
                        edge,
                    )?,
                ))
            } else {
                Ok(None)
            }
        })?;
        if let Some((observation, revision_token)) = typed_state {
            let producer_epoch_matched = db.with_conn(|conn| {
                edge_producer_epoch_matches(conn, edge, &batch.semantic_epoch_id)
            })?;
            producer_epoch_guards.push(ProducerEpochGuard {
                edge: edge.clone(),
                matched: producer_epoch_matched,
            });
            typed_source_state_guards.push(TypedSourceStateGuard {
                source_object_identity: edge.source_object_identity.clone(),
                revision_token,
            });
            affected_edge_count += 1;
            by_consumer
                .entry((edge.consumer_kind.clone(), edge.consumer_key.clone()))
                .or_default()
                .push((
                    edge.id.clone(),
                    if producer_epoch_matched {
                        observation
                    } else {
                        unknown_edge_observation()
                    },
                ));
            continue;
        }
        let resolving_run_id = edge.owning_run_id.as_deref().unwrap_or(&batch.run_id);
        let source_cache_key = (
            edge.source_object_identity.clone(),
            resolving_run_id.to_string(),
        );
        let source_state = if let Some(state) = source_states.get(&source_cache_key) {
            state.clone()
        } else {
            let state = db.with_conn_mut(|conn| {
                if let Some(control) = control.as_deref_mut() {
                    resolve_edge_source_state_with_control(
                        conn,
                        &batch.project_id,
                        resolving_run_id,
                        edge,
                        control,
                    )
                } else {
                    resolve_edge_source_state(conn, &batch.project_id, resolving_run_id, edge)
                }
            })?;
            source_state_guards.push(SourceStateGuard {
                edge: edge.clone(),
                resolving_run_id: resolving_run_id.to_string(),
                state: state.clone(),
            });
            source_states.insert(source_cache_key, state.clone());
            state
        };
        let mut comparison = build_edge_comparison_input_from_source_state(edge, &source_state)?;
        let producer_epoch_matched =
            db.with_conn(|conn| edge_producer_epoch_matches(conn, edge, &batch.semantic_epoch_id))?;
        comparison.comparison_available &= producer_epoch_matched;
        producer_epoch_guards.push(ProducerEpochGuard {
            edge: edge.clone(),
            matched: producer_epoch_matched,
        });
        if let Some(event) = signals.get(&edge.source_object_identity) {
            apply_event_comparison_signals(&mut comparison, edge, event);
        }
        if component_changed {
            comparison.component_version_matches = false;
        }
        let observation = evaluate_edge(&comparison);
        affected_edge_count += 1;
        by_consumer
            .entry((edge.consumer_kind.clone(), edge.consumer_key.clone()))
            .or_default()
            .push((edge.id.clone(), observation));
    }

    let (role_registry, registry_error) = match load_dependency_role_registry() {
        Ok(registry) => (Some(registry), None),
        Err(error) => (None, Some(error.to_string())),
    };
    let (v2_shadow, v2_declaration_guards, v2_declaration_head_keys, v2_declaration_head_snapshots) =
        evaluate_v2_shadow(
            db,
            &batch.project_id,
            &v2_shadow_scope,
            &signals,
            &source_change_classes,
            role_registry.as_ref(),
            registry_error.as_deref(),
        )?;

    check_cycle_control(control, GraphWorkStage::ResultAssembly)?;

    Ok(EvaluationPlan {
        affected_edge_count,
        by_consumer,
        edge_declaration_guards,
        source_state_guards,
        typed_source_state_guards,
        producer_epoch_guards,
        v2_declaration_guards,
        v2_declaration_head_keys,
        v2_declaration_head_snapshots,
        v2_shadow_scope,
        v2_shadow,
    })
}

fn select_v2_shadow_scope<I>(
    events: &[NarrativeChangeEventRecord],
    source_identities: I,
) -> V2ShadowSelectionScope
where
    I: Iterator<Item = String>,
{
    if events.iter().any(is_project_epoch_reset_marker) {
        return V2ShadowSelectionScope::ProjectResetGlobal;
    }
    if events.iter().any(is_component_schema_change) {
        return V2ShadowSelectionScope::ComponentSchemaGlobal;
    }
    V2ShadowSelectionScope::SourceBounded(source_identities.collect())
}

fn source_change_class_from_feed_event(event: &NarrativeChangeEventRecord) -> SourceChangeClass {
    if is_component_schema_change(event) {
        return SourceChangeClass::ComponentUnavailable;
    }
    if event.mutation_kind == "delete" {
        return SourceChangeClass::SourceMissing;
    }
    let before = event_digest(event, true);
    let after = event_digest(event, false);
    if before.is_some() && before == after {
        SourceChangeClass::ExactContentRelocated
    } else {
        SourceChangeClass::SourceContentChanged
    }
}

fn shadow_change_class_for_role(
    role: grimodex_core::narrative_dependency::DependencyRole,
    base: SourceChangeClass,
) -> SourceChangeClass {
    // Role narrowing applies only to ordinary content changes. Missing or
    // broken evidence (a deleted Source, a lost anchor, a collapsed selected
    // set, an unavailable component) is a fact about the input's existence,
    // not about how the role consumes its content — a quality/ranking role
    // must not weaken it into an advisory content-change class.
    if matches!(
        base,
        SourceChangeClass::SourceMissing
            | SourceChangeClass::AnchorMissing
            | SourceChangeClass::SelectedSetCollapsed
            | SourceChangeClass::ComponentUnavailable
    ) {
        return base;
    }
    match role {
        grimodex_core::narrative_dependency::DependencyRole::QualityContext => {
            SourceChangeClass::QualityInputChanged
        }
        grimodex_core::narrative_dependency::DependencyRole::RankingOnly => {
            SourceChangeClass::RankingInputChanged
        }
        _ => base,
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ShadowRangeOverlap {
    ProvenOverlap,
    ProvenCollapsed,
    Unknown,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ShadowAnchorEvidence {
    Preserved,
    Missing,
    Unknown,
}

/// Apply selector-specific evidence from the same Feed mapping used by the
/// V1 path. D2 never reads Source text to interpret a selector. A range is
/// narrowed only when a sealed selector and a deterministic position/anchor
/// mapping prove the result. Whole-document and canonical-diff mappings are
/// intentionally not proof-bearing for a persisted range, even when their
/// changed ranges happen to overlap it.
fn shadow_change_class_for_selector(
    selector_json: &str,
    event: &NarrativeChangeEventRecord,
    base: SourceChangeClass,
) -> Result<SourceChangeClass, String> {
    let value: Value = serde_json::from_str(selector_json)
        .map_err(|error| format!("selector JSON is invalid: {error}"))?;
    let selector =
        grimodex_core::narrative_dependency::validate_dependency_selector_value(&value, None)
            .map_err(|error| format!("selector validation failed: {error}"))?;
    // A Source-level fact stronger than any selector narrowing is decided
    // before selector proofs are demanded: a deleted Source needs no range
    // overlap or anchor proof — its declaration is missing regardless of
    // which range of it was selected. Without this, a delete event (which
    // carries no position map) degrades SourceMissing into Unknown/manual.
    if matches!(
        base,
        SourceChangeClass::SourceMissing | SourceChangeClass::ComponentUnavailable
    ) {
        return Ok(base);
    }
    match selector {
        grimodex_core::narrative_dependency::DependencySelector::TextRange {
            anchor_digest,
            ..
        } => {
            match shadow_range_overlap(event, &value) {
                ShadowRangeOverlap::ProvenCollapsed => {
                    return Ok(SourceChangeClass::SelectedSetCollapsed);
                }
                ShadowRangeOverlap::Unknown => {
                    return Err("text-range mapping does not prove overlap or collapse".to_owned());
                }
                ShadowRangeOverlap::ProvenOverlap => {}
            }
            if let Some(anchor_digest) = anchor_digest.as_deref() {
                match shadow_anchor_evidence(event, &value, anchor_digest) {
                    ShadowAnchorEvidence::Preserved => {}
                    ShadowAnchorEvidence::Missing => {
                        return Ok(SourceChangeClass::AnchorMissing);
                    }
                    ShadowAnchorEvidence::Unknown => {
                        return Err(
                            "text-range mapping does not prove anchor preservation".to_owned()
                        );
                    }
                }
            }
            Ok(base)
        }
        grimodex_core::narrative_dependency::DependencySelector::WholeSource => Ok(base),
        _ => Err("selector has no proof-bearing projection in the incremental Feed".to_owned()),
    }
}

fn shadow_range_overlap(
    event: &NarrativeChangeEventRecord,
    metadata: &Value,
) -> ShadowRangeOverlap {
    let Some(mapping) = event
        .text_impact
        .as_ref()
        .and_then(|impact| impact.get("mapping"))
        .and_then(Value::as_object)
    else {
        return ShadowRangeOverlap::Unknown;
    };
    if mapping.get("kind").and_then(Value::as_str) != Some("position-map") {
        return ShadowRangeOverlap::Unknown;
    }
    let Some(segments) = mapping.get("segments").and_then(Value::as_array) else {
        return ShadowRangeOverlap::Unknown;
    };
    let (Some(from), Some(to)) = (
        metadata.get("from").and_then(Value::as_u64),
        metadata.get("to").and_then(Value::as_u64),
    ) else {
        return ShadowRangeOverlap::Unknown;
    };
    let mut overlapped = false;
    for segment in segments {
        let old_from = segment
            .get("oldRange")
            .and_then(|range| range.get("from"))
            .and_then(Value::as_u64);
        let old_to = segment
            .get("oldRange")
            .and_then(|range| range.get("to"))
            .and_then(Value::as_u64);
        if !ranges_overlap(from, to, old_from, old_to) {
            continue;
        }
        overlapped = true;
        if segment.get("behavior").and_then(Value::as_str) == Some("deleted") {
            return ShadowRangeOverlap::ProvenCollapsed;
        }
    }
    if overlapped {
        ShadowRangeOverlap::ProvenOverlap
    } else {
        ShadowRangeOverlap::Unknown
    }
}

fn shadow_anchor_evidence(
    event: &NarrativeChangeEventRecord,
    metadata: &Value,
    anchor_digest: &str,
) -> ShadowAnchorEvidence {
    if event
        .text_impact
        .as_ref()
        .and_then(|impact| impact.get("preservedAnchorDigests"))
        .and_then(Value::as_array)
        .is_some_and(|digests| {
            digests
                .iter()
                .any(|value| value.as_str() == Some(anchor_digest))
        })
    {
        return ShadowAnchorEvidence::Preserved;
    }
    let Some(mapping) = event
        .text_impact
        .as_ref()
        .and_then(|impact| impact.get("mapping"))
        .and_then(Value::as_object)
    else {
        return ShadowAnchorEvidence::Unknown;
    };
    if mapping.get("kind").and_then(Value::as_str) != Some("position-map") {
        return ShadowAnchorEvidence::Unknown;
    }
    let Some(segments) = mapping.get("segments").and_then(Value::as_array) else {
        return ShadowAnchorEvidence::Unknown;
    };
    let (Some(from), Some(to)) = (
        metadata.get("from").and_then(Value::as_u64),
        metadata.get("to").and_then(Value::as_u64),
    ) else {
        return ShadowAnchorEvidence::Unknown;
    };
    for segment in segments {
        let old_from = segment
            .get("oldRange")
            .and_then(|range| range.get("from"))
            .and_then(Value::as_u64);
        let old_to = segment
            .get("oldRange")
            .and_then(|range| range.get("to"))
            .and_then(Value::as_u64);
        if !ranges_overlap(from, to, old_from, old_to) {
            continue;
        }
        match segment.get("behavior").and_then(Value::as_str) {
            Some("deleted") | Some("replaced") => return ShadowAnchorEvidence::Missing,
            Some("unchanged") => {
                if matches!((old_from, old_to), (Some(old_from), Some(old_to)) if old_from <= from && to <= old_to)
                {
                    return ShadowAnchorEvidence::Preserved;
                }
            }
            _ => {}
        }
    }
    // Overlap without a containment or deletion verdict is no evidence either
    // way, exactly like no overlap at all.
    ShadowAnchorEvidence::Unknown
}

fn v2_freshness_rank(freshness: V2EvidenceFreshness) -> u8 {
    match freshness {
        V2EvidenceFreshness::SourceMissing => 5,
        V2EvidenceFreshness::Unknown => 4,
        V2EvidenceFreshness::ReadSetDrift | V2EvidenceFreshness::AnchorMismatch => 3,
        V2EvidenceFreshness::Stale => 2,
        V2EvidenceFreshness::Fresh => 1,
    }
}

fn selected_v2_shadow_head_keys_in_tx(
    conn: &Connection,
    project_id: &str,
    selection_scope: &V2ShadowSelectionScope,
) -> anyhow::Result<Vec<(String, String)>> {
    match selection_scope {
        V2ShadowSelectionScope::SourceBounded(source_identities) => {
            let mut keys = list_dependency_declaration_head_keys_for_sources_in_tx(
                conn,
                project_id,
                source_identities,
            )?;
            // The source-bounded lookup INNER-joins Head -> Set -> Entry, so
            // a head whose set or entries are missing can never be selected
            // by it. Append those broken heads to every bounded selection:
            // the verified reader then surfaces them as Corrupt diagnostics
            // and publication guards instead of leaving corruption
            // unobservable under ordinary Source mutations.
            let broken = list_broken_dependency_declaration_head_keys_in_tx(conn, project_id)?;
            for key in broken {
                if !keys.contains(&key) {
                    keys.push(key);
                }
            }
            keys.sort();
            Ok(keys)
        }
        V2ShadowSelectionScope::ComponentSchemaGlobal
        | V2ShadowSelectionScope::ProjectResetGlobal => {
            list_dependency_declaration_head_keys_in_tx(conn, project_id)
        }
    }
}

#[allow(clippy::type_complexity)]
fn evaluate_v2_shadow<'a>(
    db: &Database,
    project_id: &str,
    selection_scope: &V2ShadowSelectionScope,
    signals: &BTreeMap<String, SourceEventSignals<'a>>,
    source_change_classes: &BTreeMap<String, SourceChangeClass>,
    registry: Option<&DependencyEffectRegistry>,
    registry_error: Option<&str>,
) -> anyhow::Result<(
    IncrementalFreshnessShadowSummary,
    Vec<ActiveDependencyDeclarationSet>,
    Vec<(String, String)>,
    Vec<(String, String, ActiveDependencyDeclarationSetRead)>,
)> {
    db.with_conn(|conn| {
        let consumer_keys = selected_v2_shadow_head_keys_in_tx(conn, project_id, selection_scope)?;
        let consumer_key_snapshot = consumer_keys.to_vec();
        let mut summary = IncrementalFreshnessShadowSummary::default();
        match selection_scope {
            V2ShadowSelectionScope::SourceBounded(_) => {}
            V2ShadowSelectionScope::ComponentSchemaGlobal => summary
                .diagnostics
                .push("NEX_V2_SHADOW_INCREMENTAL_COMPONENT_SCHEMA_PROJECT_WIDE".to_owned()),
            V2ShadowSelectionScope::ProjectResetGlobal => summary
                .diagnostics
                .push("NEX_V2_SHADOW_INCREMENTAL_PROJECT_RESET_DEFERRED_TO_REBUILD".to_owned()),
        }
        if let Some(error) = registry_error {
            summary
                .diagnostics
                .push(format!("NEX_V2_SHADOW_REGISTRY_UNKNOWN:{error}"));
        }
        let mut guards = Vec::new();
        let mut snapshots = Vec::new();
        for (consumer_kind, consumer_key) in consumer_keys {
            let state = read_active_dependency_declaration_set_in_tx(
                conn,
                project_id,
                &consumer_kind,
                &consumer_key,
            )?;
            let active_set = match state {
                ActiveDependencyDeclarationSetRead::Missing => {
                    snapshots.push((
                        consumer_kind.clone(),
                        consumer_key.clone(),
                        ActiveDependencyDeclarationSetRead::Missing,
                    ));
                    continue;
                }
                ActiveDependencyDeclarationSetRead::Corrupt => {
                    snapshots.push((
                        consumer_kind.clone(),
                        consumer_key.clone(),
                        ActiveDependencyDeclarationSetRead::Corrupt,
                    ));
                    summary.diagnostics.push(format!(
                        "NEX_V2_SHADOW_DECLARATION_HEAD_CORRUPT:{consumer_kind}:{consumer_key}"
                    ));
                    continue;
                }
                ActiveDependencyDeclarationSetRead::Active(active_set) => active_set,
            };
            snapshots.push((
                consumer_kind.clone(),
                consumer_key.clone(),
                ActiveDependencyDeclarationSetRead::Active(active_set.clone()),
            ));
            let selected_entries = match selection_scope {
                V2ShadowSelectionScope::SourceBounded(_) => active_set
                    .entries
                    .iter()
                    .filter(|entry| signals.contains_key(&entry.source_object_identity))
                    .collect::<Vec<_>>(),
                // A schema marker invalidates only declared component
                // contracts. Other D1 declarations remain outside this
                // event's semantic effect; they are nevertheless included
                // in the selected head/set guard above.
                V2ShadowSelectionScope::ComponentSchemaGlobal => active_set
                    .entries
                    .iter()
                    .filter(|entry| entry.dependency_role == DependencyRole::ComponentContract)
                    .collect::<Vec<_>>(),
                // Restore/reset has no mutation-local Source projection. It
                // is deliberately deferred to the project-wide rebuild, but
                // every active head is still snapshotted and guarded.
                V2ShadowSelectionScope::ProjectResetGlobal => Vec::new(),
            };
            if matches!(selection_scope, V2ShadowSelectionScope::ProjectResetGlobal) {
                // The reset marker has no mutation-local projection. Keep
                // the complete active-head state in the publish guard, but
                // report the evaluation as explicitly deferred rather than
                // implying that any declaration was classified here.
                guards.push(active_set.clone());
                continue;
            }
            if matches!(
                selection_scope,
                V2ShadowSelectionScope::ComponentSchemaGlobal
            ) {
                // All project heads are selected and guarded. Only heads
                // that actually declare component contracts contribute to
                // the shadow summary; unrelated declarations are not
                // fabricated as affected by a component schema marker.
                guards.push(active_set.clone());
                if selected_entries.is_empty() {
                    continue;
                }
                summary.active_head_count += 1;
                summary.declaration_count += selected_entries.len();
            } else if selected_entries.is_empty() {
                continue;
            } else {
                summary.active_head_count += 1;
                summary.declaration_count += selected_entries.len();
                guards.push(active_set.clone());
            }
            if selected_entries.is_empty() {
                continue;
            }

            let mut effects = Vec::new();
            let mut evaluated_declaration_count = 0usize;
            let mut selector_mapping_unknown = false;
            let mut effect_mapping_unknown = false;
            for entry in selected_entries {
                let event = signals.get(&entry.source_object_identity);
                if event.is_none()
                    && !matches!(
                        selection_scope,
                        V2ShadowSelectionScope::ComponentSchemaGlobal
                    )
                {
                    continue;
                }
                let selector_change_class_result = match selection_scope {
                    V2ShadowSelectionScope::ComponentSchemaGlobal => {
                        Ok(SourceChangeClass::ComponentUnavailable)
                    }
                    _ => {
                        let event =
                            event.expect("source-bounded D2 selection must have a Feed signal");
                        let base_change_class = source_change_classes
                            .get(&entry.source_object_identity)
                            .copied()
                            .unwrap_or_else(|| source_change_class_from_feed_event(event.latest));
                        shadow_change_class_for_selector(
                            &entry.selector_json,
                            event.latest,
                            base_change_class,
                        )
                    }
                };
                let selector_change_class = match selector_change_class_result {
                    Ok(change_class) => change_class,
                    Err(error) => {
                        selector_mapping_unknown = true;
                        evaluated_declaration_count += 1;
                        summary.diagnostics.push(format!(
                            "NEX_V2_SHADOW_SELECTOR_UNKNOWN:{}:{}:{}:{error}",
                            active_set.consumer_kind, active_set.consumer_key, entry.id,
                        ));
                        continue;
                    }
                };
                let change_class =
                    shadow_change_class_for_role(entry.dependency_role, selector_change_class);
                let Some(registry) = registry else {
                    effect_mapping_unknown = true;
                    evaluated_declaration_count += 1;
                    continue;
                };
                let effect = match evaluate_dependency_effect(
                    registry,
                    DependencyEffectInput {
                        role: entry.dependency_role.as_str(),
                        consumer_kind: &active_set.consumer_kind,
                        change_class: change_class.as_str(),
                    },
                ) {
                    Ok(effect) => effect,
                    Err(error) => {
                        effect_mapping_unknown = true;
                        summary.diagnostics.push(format!(
                            "NEX_V2_SHADOW_EFFECT_UNDEFINED:{}:{}:{}:{}:{error}",
                            active_set.consumer_kind,
                            active_set.consumer_key,
                            entry.dependency_role.as_str(),
                            change_class.as_str(),
                        ));
                        continue;
                    }
                };
                effects.push(effect);
                evaluated_declaration_count += 1;
            }

            let (freshness, required_actions, advisory_actions, compatibility_primary_action) =
                if selector_mapping_unknown || effect_mapping_unknown {
                    (
                        V2EvidenceFreshness::Unknown,
                        vec!["manual".to_owned()],
                        Vec::new(),
                        "manual".to_owned(),
                    )
                } else {
                    let action_summary = aggregate_dependency_build_actions(&effects);
                    (
                        effects
                            .iter()
                            .max_by_key(|effect| v2_freshness_rank(effect.freshness))
                            .map_or(V2EvidenceFreshness::Fresh, |effect| effect.freshness),
                        action_summary
                            .required_actions
                            .into_iter()
                            .map(|action| action.as_str().to_owned())
                            .collect(),
                        action_summary
                            .advisory_actions
                            .into_iter()
                            .map(|action| action.as_str().to_owned())
                            .collect(),
                        action_summary
                            .compatibility_primary_action
                            .as_str()
                            .to_owned(),
                    )
                };
            summary.evaluated_declaration_count += evaluated_declaration_count;
            summary
                .consumers
                .push(IncrementalFreshnessShadowConsumerSummary {
                    consumer_kind: active_set.consumer_kind,
                    consumer_key: active_set.consumer_key,
                    declaration_set_id: active_set.declaration_set_id,
                    evaluated_declaration_count,
                    freshness: freshness.as_str().to_owned(),
                    required_actions,
                    advisory_actions,
                    compatibility_primary_action,
                });
        }
        summary.diagnostics.sort();
        Ok((summary, guards, consumer_key_snapshot, snapshots))
    })
}

fn renew_batch_lease(db: &Database, batch: &ClaimedBatch) -> anyhow::Result<()> {
    db.with_conn_mut(|conn| {
        with_immediate_transaction(conn, |conn| {
            let lease_modifier = format!("+{TASK_LEASE_DURATION_SECS} seconds");
            let task_updated = conn.execute(
                "UPDATE narrative_extraction_tasks
                    SET heartbeat_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                        lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?1)
                  WHERE id = ?2 AND run_id = ?3 AND status = 'running'
                    AND lease_owner = ?4
                    AND lease_expires_at IS NOT NULL
                    AND julianday(lease_expires_at) >= julianday('now')",
                params![
                    lease_modifier,
                    batch.task_id,
                    batch.run_id,
                    batch.lease_owner
                ],
            )?;
            anyhow::ensure!(
                task_updated == 1,
                "NEX_INCREMENTAL_FRESHNESS_LEASE_LOST: Task lease could not be renewed"
            );
            let cursor_updated = conn.execute(
                "UPDATE narrative_change_cursors
                    SET lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?1),
                        updated_at = datetime('now')
                  WHERE project_id = ?2 AND consumer_id = ?3
                    AND active_run_id = ?4 AND semantic_epoch_id = ?5
                    AND reserved_through_sequence = ?6 AND lease_owner = ?7
                    AND lease_expires_at IS NOT NULL
                    AND julianday(lease_expires_at) >= julianday('now')",
                params![
                    lease_modifier,
                    batch.project_id,
                    CURSOR_CONSUMER_ID,
                    batch.run_id,
                    batch.semantic_epoch_id,
                    batch.through_sequence_inclusive,
                    batch.lease_owner,
                ],
            )?;
            anyhow::ensure!(
                cursor_updated == 1,
                "NEX_INCREMENTAL_FRESHNESS_LEASE_LOST: cursor lease could not be renewed"
            );
            Ok(())
        })
    })
}

/// Re-read the non-authoritative D2 shadow inputs inside the publish
/// transaction. `Ok(None)` means the inputs are unchanged; `Ok(Some(..))`
/// carries the drift diagnostic. Drift never fails the authoritative V1
/// publication — the caller discards the stale shadow summary and commits V1
/// — so a mutating D1 head can never consume V1's retry budget or dead-letter
/// the cursor. Real read errors still propagate as `Err`.
fn check_v2_declaration_inputs_in_tx(
    conn: &Connection,
    project_id: &str,
    plan: &EvaluationPlan,
) -> anyhow::Result<Option<String>> {
    let current_keys = selected_v2_shadow_head_keys_in_tx(conn, project_id, &plan.v2_shadow_scope)?;
    if current_keys != plan.v2_declaration_head_keys {
        return Ok(Some(
            "NEX_V2_SHADOW_DECLARATION_INPUT_CHANGED: selected D1 head key set changed after evaluation"
                .to_string(),
        ));
    }
    for (consumer_kind, consumer_key, expected_state) in &plan.v2_declaration_head_snapshots {
        let current_state = read_active_dependency_declaration_set_in_tx(
            conn,
            project_id,
            consumer_kind,
            consumer_key,
        )?;
        if &current_state != expected_state {
            return Ok(Some(format!(
                "NEX_V2_SHADOW_DECLARATION_INPUT_CHANGED: active head state changed for {consumer_kind}:{consumer_key}"
            )));
        }
    }
    for guard in &plan.v2_declaration_guards {
        if let Err(error) = verify_active_dependency_declaration_set_unchanged_in_conn(conn, guard)
        {
            let message = error.to_string();
            if message.contains("NEX_DECLARATION_HEAD_CHANGED_AFTER_EVALUATION")
                || message.contains("NEX_DECLARATION_HEAD_INCOHERENT_AFTER_EVALUATION")
            {
                return Ok(Some(message));
            }
            return Err(error);
        }
    }
    Ok(None)
}

#[allow(dead_code)]
fn publish_batch_in_tx(
    conn: &mut Connection,
    batch: &ClaimedBatch,
    plan: &EvaluationPlan,
) -> anyhow::Result<Option<String>> {
    let mut control = None;
    publish_batch_in_tx_with_control(conn, batch, plan, &mut control)
}

fn publish_batch_in_tx_with_control(
    conn: &mut Connection,
    batch: &ClaimedBatch,
    plan: &EvaluationPlan,
    control: &mut Option<&mut dyn GraphWorkControl>,
) -> anyhow::Result<Option<String>> {
    check_cycle_control(control, GraphWorkStage::Publish)?;
    verify_task_lease(conn, &batch.task_id, &batch.run_id, &batch.lease_owner)?;
    if let Err(error) = verify_publish_reservation_in_tx(
        conn,
        &batch.project_id,
        &batch.run_id,
        CURSOR_CONSUMER_ID,
        &batch.semantic_epoch_id,
        batch.through_sequence_inclusive,
    ) {
        // A failed statement (interrupt, I/O) is never a race: only the
        // check's own refusal is re-read.
        let rotated_only = error.downcast_ref::<rusqlite::Error>().is_none()
            && reservation_only_lost_current_epoch_in_tx(
                conn,
                &batch.project_id,
                &batch.run_id,
                CURSOR_CONSUMER_ID,
                &batch.semantic_epoch_id,
                batch.through_sequence_inclusive,
            )
            .unwrap_or(false);
        if rotated_only {
            return Err(publish_guard_conflict(format!("{error:#}")));
        }
        return Err(error);
    }
    if batch.idle_checkpoint {
        publish_idle_checkpoint_in_tx(conn, batch)?;
        return Ok(None);
    }
    for edge in &plan.edge_declaration_guards {
        let current_edge = load_edge_by_id(conn, &edge.project_id, &edge.id)?;
        if current_edge.as_ref() != Some(edge) {
            return Err(publish_guard_conflict(format!(
                "{GUARD_EDGE_CHANGED_PREFIX}'{}' changed after evaluation",
                edge.id
            )));
        }
    }
    for guard in &plan.source_state_guards {
        let current = if let Some(control) = control.as_deref_mut() {
            resolve_edge_source_state_with_control(
                conn,
                &batch.project_id,
                &guard.resolving_run_id,
                &guard.edge,
                control,
            )?
        } else {
            resolve_edge_source_state(
                conn,
                &batch.project_id,
                &guard.resolving_run_id,
                &guard.edge,
            )?
        };
        if current != guard.state {
            return Err(publish_guard_conflict(format!(
                "{GUARD_SOURCE_CHANGED_PREFIX}'{}' changed after evaluation",
                guard.edge.source_object_identity
            )));
        }
    }
    // The guards re-read inside the publish transaction; the anchors share
    // one Scope read.
    let mut shared_scope = super::nir1_entity_relation::SharedTypedScope::new();
    for guard in &plan.typed_source_state_guards {
        let current = super::nir1_entity_relation::typed_source_token_with_shared_scope(
            conn,
            &batch.project_id,
            &guard.source_object_identity,
            &mut shared_scope,
        )?;
        if current != guard.revision_token {
            return Err(publish_guard_conflict(format!(
                "{GUARD_TYPED_SOURCE_CHANGED_PREFIX}'{}' changed after evaluation",
                guard.source_object_identity
            )));
        }
    }
    for guard in &plan.producer_epoch_guards {
        check_cycle_control(control, GraphWorkStage::Publish)?;
        let current = edge_producer_epoch_matches(conn, &guard.edge, &batch.semantic_epoch_id)?;
        if current != guard.matched {
            return Err(publish_guard_conflict(
                GUARD_PRODUCER_EPOCH_CHANGED_MESSAGE.to_owned(),
            ));
        }
    }
    check_cycle_control(control, GraphWorkStage::Publish)?;
    // D2 is shadow-only: drift in the selected V2 head/key/state snapshot is
    // recorded, the stale shadow summary is discarded by the caller, and the
    // authoritative V1 publication commits regardless. D2 cannot fail,
    // requeue, or dead-letter V1. Unrelated Sources/heads remain outside
    // ordinary bounded selection; global markers intentionally select the
    // complete project.
    let v2_shadow_drift = check_v2_declaration_inputs_in_tx(conn, &batch.project_id, plan)?;
    let now = now_string();
    for ((consumer_kind, consumer_key), observations) in &plan.by_consumer {
        publish_freshness_evaluation_edges_only_in_tx(
            conn,
            &batch.project_id,
            &batch.run_id,
            consumer_kind,
            consumer_key,
            observations,
            &batch.semantic_epoch_id,
            &now,
        )?;
    }

    let output = json!({
        "projectId": batch.project_id,
        "runId": batch.run_id,
        "fromSequenceExclusive": batch.from_sequence_exclusive,
        "throughSequenceInclusive": batch.through_sequence_inclusive,
        "affectedEdgeCount": plan.affected_edge_count,
        "affectedConsumerCount": plan.by_consumer.len(),
        "hasMore": batch.has_more,
    });
    let output_json = serde_json::to_string(&output)?;
    let attempt_updated = conn.execute(
        "UPDATE narrative_extraction_attempts
            SET status = 'completed', completed_at = datetime('now'), output_json = ?1,
                error_message = NULL, failure_code = NULL,
                retry_disposition = NULL, policy_version = NULL, next_attempt_at = NULL
          WHERE id = ?2 AND task_id = ?3 AND status = 'running'",
        params![output_json, batch.attempt_id, batch.task_id],
    )?;
    anyhow::ensure!(
        attempt_updated == 1,
        "incremental Freshness Attempt is not running"
    );
    let task_updated = conn.execute(
        "UPDATE narrative_extraction_tasks
            SET status = 'completed', output_json = ?1, error_message = NULL,
                lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
                completed_at = datetime('now'), version = version + 1
          WHERE id = ?2 AND run_id = ?3 AND status = 'running'
            AND lease_owner = ?4",
        params![output_json, batch.task_id, batch.run_id, batch.lease_owner],
    )?;
    anyhow::ensure!(
        task_updated == 1,
        "incremental Freshness Task lease was lost"
    );
    record_run_outcome_in_tx(conn, &batch.run_id, &output)?;
    transition_run_status_in_tx(conn, &batch.run_id, NarrativeRunStatus::Completed)?;
    acknowledge_cursor_reservation_in_tx(
        conn,
        &batch.project_id,
        CURSOR_CONSUMER_ID,
        &batch.run_id,
        &batch.semantic_epoch_id,
        batch.through_sequence_inclusive,
    )?;
    Ok(v2_shadow_drift)
}

fn publish_idle_checkpoint_in_tx(conn: &Connection, batch: &ClaimedBatch) -> anyhow::Result<()> {
    anyhow::ensure!(
        batch.from_sequence_exclusive == batch.through_sequence_inclusive
            && !batch.has_more
            && batch.events.is_empty()
            && batch.preparation_error.is_none(),
        "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_SHAPE_INVALID: checkpoint is not zero-width"
    );
    let (task_kind, input_json): (String, String) = conn.query_row(
        "SELECT task_kind, input_json
           FROM narrative_extraction_tasks
          WHERE id = ?1 AND run_id = ?2",
        params![batch.task_id, batch.run_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    anyhow::ensure!(
        task_kind == TASK_KIND,
        "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_TASK_KIND_INVALID: Task kind is not the canonical Freshness batch"
    );
    let identity = IdleCheckpointIdentity::of_batch(batch);
    let input_digest = validate_idle_checkpoint_task_input(&input_json, &identity)?;
    validate_idle_checkpoint_run_metadata(conn, &identity, &input_digest)?;
    let epoch = get_current_epoch(conn, &batch.project_id)?.ok_or_else(|| {
        anyhow::anyhow!(
            "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_EPOCH_MISSING: current Semantic Epoch disappeared before publication"
        )
    })?;
    anyhow::ensure!(
        epoch.id == batch.semantic_epoch_id,
        "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_EPOCH_STALE: current Semantic Epoch changed before publication"
    );
    let live_feed_head = current_feed_head(conn, &batch.project_id)?;
    if live_feed_head > batch.through_sequence_inclusive {
        // Only a head that moved forward is the publication race; a head that
        // moved backward keeps the plain refusal below.
        return Err(idle_checkpoint_feed_advanced(
            "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_STALE: Feed head changed before publication"
                .to_owned(),
        ));
    }
    anyhow::ensure!(
        live_feed_head == batch.through_sequence_inclusive,
        "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_STALE: Feed head changed before publication"
    );

    let output = json!({
        "kind": IDLE_CHECKPOINT_KIND,
        "version": IDLE_CHECKPOINT_VERSION,
        "projectId": batch.project_id,
        "runId": batch.run_id,
        "fromSequenceExclusive": batch.from_sequence_exclusive,
        "throughSequenceInclusive": batch.through_sequence_inclusive,
        "affectedEdgeCount": 0,
        "affectedConsumerCount": 0,
        "hasMore": false,
    });
    let output_json = serde_json::to_string(&output)?;
    let completed_at = idle_checkpoint_lifecycle_timestamp_in_tx(conn, &batch.run_id)?;
    let attempt_updated = conn.execute(
        "UPDATE narrative_extraction_attempts
            SET status = 'completed', completed_at = ?1, output_json = ?2,
                error_message = NULL
          WHERE id = ?3 AND task_id = ?4 AND status = 'running'",
        params![completed_at, output_json, batch.attempt_id, batch.task_id],
    )?;
    anyhow::ensure!(
        attempt_updated == 1,
        "incremental Freshness idle checkpoint Attempt is not running"
    );
    let task_updated = conn.execute(
        "UPDATE narrative_extraction_tasks
            SET status = 'completed', output_json = ?1, error_message = NULL,
                lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
                completed_at = ?2, version = version + 1
          WHERE id = ?3 AND run_id = ?4 AND status = 'running'
            AND lease_owner = ?5",
        params![
            output_json,
            completed_at,
            batch.task_id,
            batch.run_id,
            batch.lease_owner
        ],
    )?;
    anyhow::ensure!(
        task_updated == 1,
        "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_LEASE_LOST: Task lease was lost"
    );
    record_run_outcome_in_tx(conn, &batch.run_id, &output)?;
    transition_run_status_in_tx(conn, &batch.run_id, NarrativeRunStatus::Completed)?;
    acknowledge_cursor_reservation_in_tx(
        conn,
        &batch.project_id,
        CURSOR_CONSUMER_ID,
        &batch.run_id,
        &batch.semantic_epoch_id,
        batch.through_sequence_inclusive,
    )?;
    Ok(())
}

/// The coordinates an idle checkpoint's Run and Task must name. Publication and
/// resume check the same identity, so neither accepts a checkpoint that the
/// other refuses.
struct IdleCheckpointIdentity<'a> {
    project_id: &'a str,
    run_id: &'a str,
    semantic_epoch_id: &'a str,
    from_sequence_exclusive: i64,
    through_sequence_inclusive: i64,
}

impl<'a> IdleCheckpointIdentity<'a> {
    fn of_batch(batch: &'a ClaimedBatch) -> Self {
        Self {
            project_id: &batch.project_id,
            run_id: &batch.run_id,
            semantic_epoch_id: &batch.semantic_epoch_id,
            from_sequence_exclusive: batch.from_sequence_exclusive,
            through_sequence_inclusive: batch.through_sequence_inclusive,
        }
    }
}

fn validate_idle_checkpoint_task_input(
    input_json: &str,
    identity: &IdleCheckpointIdentity<'_>,
) -> anyhow::Result<String> {
    let input: Value = serde_json::from_str(input_json).map_err(|error| {
        anyhow::anyhow!(
            "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_INPUT_INVALID: input JSON is malformed: {error}"
        )
    })?;
    anyhow::ensure!(
        input.get("kind").and_then(Value::as_str) == Some(IDLE_CHECKPOINT_KIND)
            && input.get("version").and_then(Value::as_i64) == Some(IDLE_CHECKPOINT_VERSION),
        "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_INPUT_INVALID: task input tag/version is invalid"
    );
    anyhow::ensure!(
        input.get("projectId").and_then(Value::as_str) == Some(identity.project_id)
            && input.get("semanticEpochId").and_then(Value::as_str)
                == Some(identity.semantic_epoch_id)
            && input
                .get("fromSequenceExclusive")
                .and_then(Value::as_i64)
                == Some(identity.from_sequence_exclusive)
            && input
                .get("throughSequenceInclusive")
                .and_then(Value::as_i64)
                == Some(identity.through_sequence_inclusive)
            && input.get("feedHead").and_then(Value::as_i64)
                == Some(identity.through_sequence_inclusive),
        "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_INPUT_INVALID: task input coordinates do not match the reservation"
    );
    let input_digest = input
        .get("inputDigest")
        .and_then(Value::as_str)
        .filter(|digest| digest.starts_with("sha256:") && digest.len() == "sha256:".len() + 64)
        .ok_or_else(|| {
            anyhow::anyhow!(
                "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_INPUT_INVALID: inputDigest is not a SHA-256 token"
            )
        })?;
    const INPUT_KEYS: [&str; 8] = [
        "kind",
        "version",
        "projectId",
        "semanticEpochId",
        "fromSequenceExclusive",
        "throughSequenceInclusive",
        "feedHead",
        "inputDigest",
    ];
    let input_object = input
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("idle checkpoint task input must be an object"))?;
    anyhow::ensure!(
        input_object.len() == INPUT_KEYS.len()
            && input_object
                .keys()
                .all(|key| INPUT_KEYS.contains(&key.as_str())),
        "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_INPUT_INVALID: task input contains unknown fields"
    );
    let mut payload = input
        .as_object()
        .cloned()
        .ok_or_else(|| anyhow::anyhow!("idle checkpoint task input must be an object"))?;
    payload.remove("inputDigest");
    let expected_digest = idle_checkpoint_digest(&Value::Object(payload));
    anyhow::ensure!(
        input_digest == expected_digest,
        "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_INPUT_INVALID: inputDigest does not match tagged coordinates"
    );
    Ok(input_digest.to_owned())
}

fn validate_idle_checkpoint_run_metadata(
    conn: &Connection,
    identity: &IdleCheckpointIdentity<'_>,
    input_digest: &str,
) -> anyhow::Result<()> {
    let (spec_json, spec_digest, work_key): (String, String, String) = conn.query_row(
        "SELECT spec_json, spec_digest, work_key
           FROM narrative_extraction_runs
          WHERE id = ?1 AND project_id = ?2
            AND run_kind = 'freshness-evaluation'
            AND semantic_epoch_id = ?3",
        params![
            identity.run_id,
            identity.project_id,
            identity.semantic_epoch_id
        ],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let spec: Value = serde_json::from_str(&spec_json).map_err(|error| {
        anyhow::anyhow!(
            "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_SPEC_INVALID: spec JSON is malformed: {error}"
        )
    })?;
    let spec_object = spec.as_object().ok_or_else(|| {
        anyhow::anyhow!(
            "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_SPEC_INVALID: spec must be an object"
        )
    })?;
    const SPEC_KEYS: [&str; 2] = ["kind", "inputDigest"];
    anyhow::ensure!(
        spec_object.len() == SPEC_KEYS.len()
            && spec_object
                .keys()
                .all(|key| SPEC_KEYS.contains(&key.as_str())),
        "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_SPEC_INVALID: spec contains unknown fields"
    );
    anyhow::ensure!(
        spec.get("kind").and_then(Value::as_str)
            == Some("incremental-freshness-idle-checkpoint@1")
            && spec.get("inputDigest").and_then(Value::as_str) == Some(input_digest),
        "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_SPEC_INVALID: spec kind or inputDigest does not match task input"
    );
    anyhow::ensure!(
        idle_checkpoint_digest(&spec) == spec_digest,
        "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_SPEC_INVALID: spec_digest does not match spec JSON"
    );
    let expected_work_key = format!(
        "incremental-freshness:{}:{}:{}:{}",
        identity.semantic_epoch_id,
        identity.from_sequence_exclusive,
        identity.through_sequence_inclusive,
        input_digest.trim_start_matches("sha256:")
    );
    anyhow::ensure!(
        work_key == expected_work_key,
        "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_SPEC_INVALID: work_key does not match checkpoint coordinates"
    );
    Ok(())
}

fn requeue_after_failure(
    db: &Database,
    batch: &ClaimedBatch,
    error: &anyhow::Error,
) -> anyhow::Result<RequeueOutcome> {
    db.with_conn_mut(|conn| {
        with_immediate_transaction(conn, |conn| {
            let message = format!("{error:#}");
            let attempt_count: i64 = conn.query_row(
                "SELECT attempt_count
                   FROM narrative_extraction_tasks
                  WHERE id = ?1 AND run_id = ?2",
                params![batch.task_id, batch.run_id],
                |row| row.get(0),
            )?;
            let terminal = attempt_count >= MAX_ATTEMPTS_PER_BATCH;
            // Only an unwrapped publication guard race on the last Attempt of a
            // non-idle batch, with evidence of a foreground write during that
            // Attempt, closes the Run instead of dead-lettering it (DR-JF-9).
            // An idle checkpoint closes the same way only on the typed Feed
            // advance (DR-JF-16); its other failures keep the dead-letter and
            // recovery path. The classification is the crate's private types,
            // never message text. The evidence is the Change Feed head having
            // moved since this Attempt was claimed: a foreground write that
            // changes a guarded Source commits its Feed event in the same
            // transaction. Without it (a deterministic evaluation/publication
            // mismatch, or a write the Feed does not record) the failure keeps
            // the dead-letter and recovery path, so it stays visible and the
            // number of closed Runs is bounded by the number of Feed events.
            let publication_race = if batch.idle_checkpoint {
                is_idle_checkpoint_feed_advanced(error)
            } else {
                is_publish_guard_race(error)
            };
            // An idle checkpoint closes as contended only in the Epoch its claim
            // named. After an Epoch rotation the existing epoch-change handling
            // supersedes or releases the reservation instead (DR-JF-16). The
            // reservation's identity is matched by the cursor UPDATE below, in this
            // same transaction.
            let contended = terminal
                && publication_race
                && current_feed_head(conn, &batch.project_id)? > batch.feed_head_at_claim
                && (!batch.idle_checkpoint
                    || idle_checkpoint_epoch_is_current_in_tx(conn, batch)?);
            let failure_code = if contended {
                PUBLISH_CONTENDED
            } else if terminal {
                "NEX_INCREMENTAL_FRESHNESS_RETRY_EXHAUSTED"
            } else {
                "NEX_INCREMENTAL_FRESHNESS_RETRYABLE"
            };
            let retry_disposition = if terminal { "terminal" } else { "retryable" };
            let lifecycle_at = if batch.idle_checkpoint {
                Some(idle_checkpoint_lifecycle_timestamp_in_tx(conn, &batch.run_id)?)
            } else {
                None
            };
            let attempt_updated = if let Some(lifecycle_at) = lifecycle_at.as_deref() {
                let next_attempt_at = (!terminal).then(|| lifecycle_at.to_owned());
                conn.execute(
                    "UPDATE narrative_extraction_attempts
                        SET status = 'failed', completed_at = ?1, error_message = ?2,
                            failure_code = ?3, retry_disposition = ?4, policy_version = ?5,
                            next_attempt_at = ?6
                      WHERE id = ?7 AND task_id = ?8 AND status = 'running'",
                    params![
                        lifecycle_at,
                        message,
                        failure_code,
                        retry_disposition,
                        FAILURE_POLICY_VERSION,
                        next_attempt_at,
                        batch.attempt_id,
                        batch.task_id
                    ],
                )?
            } else {
                conn.execute(
                    "UPDATE narrative_extraction_attempts
                        SET status = 'failed', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), error_message = ?1,
                            failure_code = ?2, retry_disposition = ?3, policy_version = ?4,
                            next_attempt_at = CASE
                              WHEN ?3 = 'retryable' THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE NULL END
                      WHERE id = ?5 AND task_id = ?6 AND status = 'running'",
                    params![
                        message,
                        failure_code,
                        retry_disposition,
                        FAILURE_POLICY_VERSION,
                        batch.attempt_id,
                        batch.task_id
                    ],
                )?
            };
            if attempt_updated == 0 {
                return Ok(RequeueOutcome::NotApplied);
            }
            let task_status = if terminal { "failed" } else { "queued" };
            let task_updated = if let Some(lifecycle_at) = lifecycle_at.as_deref() {
                let completed_at = terminal.then(|| lifecycle_at.to_owned());
                conn.execute(
                    "UPDATE narrative_extraction_tasks
                        SET status = ?1, error_message = ?2,
                            lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
                            completed_at = ?3, version = version + 1
                      WHERE id = ?4 AND run_id = ?5 AND status = 'running'
                        AND lease_owner = ?6",
                    params![
                        task_status,
                        message,
                        completed_at,
                        batch.task_id,
                        batch.run_id,
                        batch.lease_owner
                    ],
                )?
            } else {
                conn.execute(
                    "UPDATE narrative_extraction_tasks
                        SET status = ?1, error_message = ?2,
                            lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
                            completed_at = CASE WHEN ?1 = 'failed' THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE NULL END,
                            version = version + 1
                      WHERE id = ?3 AND run_id = ?4 AND status = 'running'
                        AND lease_owner = ?5",
                    params![
                        task_status,
                        message,
                        batch.task_id,
                        batch.run_id,
                        batch.lease_owner
                    ],
                )?
            };
            anyhow::ensure!(
                task_updated == 1,
                "NEX_INCREMENTAL_FRESHNESS_LEASE_LOST: failed Attempt lost its Task lease"
            );
            if terminal {
                transition_run_status_in_tx(conn, &batch.run_id, NarrativeRunStatus::Failed)?;
                conn.execute(
                    "UPDATE narrative_extraction_runs
                        SET terminal_reason_code = ?1
                      WHERE id = ?2 AND status = 'failed'",
                    params![failure_code, batch.run_id],
                )?;
            }
            let cursor_updated = conn.execute(
                "UPDATE narrative_change_cursors
                    SET lease_owner = NULL, lease_expires_at = NULL,
                        last_error = ?1, updated_at = datetime('now')
                  WHERE project_id = ?2 AND consumer_id = ?3
                    AND active_run_id = ?4 AND semantic_epoch_id = ?5
                    AND reserved_through_sequence = ?6",
                params![
                    message,
                    batch.project_id,
                    CURSOR_CONSUMER_ID,
                    batch.run_id,
                    batch.semantic_epoch_id,
                    batch.through_sequence_inclusive,
                ],
            )?;
            anyhow::ensure!(
                cursor_updated == 1,
                "NEX_INCREMENTAL_FRESHNESS_LEASE_LOST: failed Attempt lost its cursor reservation"
            );
            if contended {
                // Return the sealed range without acknowledging it, in the same
                // transaction that closed the Run, so a crash cannot leave a
                // failed Run holding a reservation that nothing releases. The
                // reservation identity is the same one the UPDATE above matched.
                release_cursor_reservation_in_tx(
                    conn,
                    &batch.project_id,
                    CURSOR_CONSUMER_ID,
                    &batch.run_id,
                    &batch.semantic_epoch_id,
                    batch.through_sequence_inclusive,
                )?;
                return Ok(RequeueOutcome::ContendedRunClosed);
            }
            Ok(if terminal {
                RequeueOutcome::Terminal
            } else {
                RequeueOutcome::Retryable
            })
        })
    })
}

pub(crate) fn affected_source_identities(
    project_id: &str,
    events: &[NarrativeChangeEventRecord],
) -> anyhow::Result<Vec<String>> {
    let mut identities = BTreeSet::new();
    for event in events {
        // Keep the historical catalog projection for generic consumers, and
        // additionally project the exact identities used by the typed
        // Entity/Relation adapter. The typed resolver remains private to its
        // reader; this function only selects affected edges from the Feed.
        match event.object_key.get("kind").and_then(Value::as_str) {
            Some("codex-entry") => {
                let entry_id = event
                    .object_key
                    .get("entryId")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| {
                        anyhow::anyhow!(
                            "NEX_CHANGE_FEED_OBJECT_KEY_INVALID: codex-entry.entryId is missing"
                        )
                    })?;
                identities.insert(format!("codex:{entry_id}"));
            }
            Some("codex-relation") => {
                let relation_id = event
                    .object_key
                    .get("relationId")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| {
                        anyhow::anyhow!(
                            "NEX_CHANGE_FEED_OBJECT_KEY_INVALID: codex-relation.relationId is missing"
                        )
                    })?;
                identities.insert(format!("codex-relation:{relation_id}"));
            }
            _ => {}
        }
        if let Some(identity) = source_identity_for_event(project_id, event)? {
            identities.insert(identity);
        }
        if let Some(identity) = scene_scope_projection_identity_for_event(event)? {
            identities.insert(identity);
        }
        if event_may_change_catalog_via_scene_anchor(event) {
            identities.insert(format!("project:codex-catalog:{project_id}"));
        }
        if event_changes_project_scope_authority(event) {
            identities.insert(project_scope_authority_identity(project_id));
        }
    }
    Ok(identities.into_iter().collect())
}

fn source_identity_for_event(
    project_id: &str,
    event: &NarrativeChangeEventRecord,
) -> anyhow::Result<Option<String>> {
    let kind = event
        .object_key
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow::anyhow!("NEX_CHANGE_FEED_OBJECT_KEY_INVALID: kind is missing"))?;
    let required = |field: &str| -> anyhow::Result<&str> {
        event
            .object_key
            .get(field)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                anyhow::anyhow!("NEX_CHANGE_FEED_OBJECT_KEY_INVALID: {kind}.{field} is missing")
            })
    };
    Ok(match kind {
        "scene" => Some(format!("project:scene:{}", required("sceneId")?)),
        "scene-scope" | "scope-registry" => None,
        // A declaration of a Scene's body has no Source: no Dependency,
        // Revision or Index reads it. It is a known kind, not an unsupported
        // one, so the event is accepted and attributed to nothing.
        "scene-body-declaration" => {
            required("sceneId")?;
            None
        }
        // Author orders are not extraction Sources.
        "author-order" => {
            required("orderId")?;
            None
        }
        // Until ERM PR 3 makes dependent proposals the Source of rule
        // application, no Dependency, Revision or Index reads this known kind.
        "identity-correction-rule" => {
            required("ruleId")?;
            None
        }
        // Application records are review metadata. No Dependency, Revision or
        // Index reads them as a Source.
        "identity-correction-application" => {
            required("applicationId")?;
            None
        }
        // State changes are contribution targets, not catalog Sources.
        "codex-state-change" => {
            anyhow::ensure!(
                valid_state_id(required("changeId")?)
                    && event.object_key.as_object().is_some_and(|key| key.len() == 2),
                "NEX_CHANGE_FEED_OBJECT_KEY_INVALID: invalid codex-state-change key"
            );
            None
        }
        "temporal-projection" => Some(format!("projection:{}", required("projectionId")?)),
        "codex-entry"
        | "codex-relation"
        | "codex-phase"
        | "codex-detail-definition"
        | "codex-detail-value" => Some(format!("project:codex-catalog:{project_id}")),
        "component" if is_component_schema_change(event) => None,
        "component" => component_source_identity(project_id, required("componentId")?)?,
        // import-source is the transaction-level marker for creating a new
        // project.  It is not an import-capture/evidence Source identity;
        // the same transaction carries the concrete imported catalog events.
        "import-source" => {
            required("sourceSetId")?;
            None
        }
        "project"
        | "chronicle-event"
        | "plot-thread"
        | "plot-marker"
        | "plot-branch"
        | "foreshadow"
        | "foreshadow-setup"
        | "foreshadow-payoff"
        | "temporal-node"
        | "temporal-constraint"
        | "calendar" => None,
        other => {
            anyhow::bail!("NEX_CHANGE_FEED_OBJECT_KEY_UNSUPPORTED: no Source locator for '{other}'")
        }
    })
}

/// The Scene Scope projection (`project:scene-scope-projection:<sceneId>`) a
/// Feed event moves, if it names exactly one.
///
/// - a `scene-scope` event (the Scene's Scope generation moved; `sceneId` is
///   required, so a missing id fails the classification and is pending as
///   unknown);
/// - a `scene` event that creates, deletes or restores the Scene (a deleted
///   Scene has no projection; a recreated one has a new incarnation);
/// - a `tree-node` component event of a Scene node with the same mutations.
///
/// Everything else maps to no projection: body saves, titles and display
/// fields move the body Source only; folder and note events carry no Scene
/// (a folder that holds live Scenes advances those Scenes' generations and
/// emits their `scene-scope` events); `scope-registry` selects every
/// projection ([`event_changes_every_scene_scope_projection`]); and a kind
/// that has no Source locator at all (for example a future
/// `scene-body-declaration`) is classified by [`source_identity_for_event`],
/// whose unsupported-kind failure keeps unknown kinds pending-unknown. A Scene
/// id that cannot form a projection key can never be an anchor, so it maps to
/// none.
fn scene_scope_projection_identity_for_event(
    event: &NarrativeChangeEventRecord,
) -> anyhow::Result<Option<String>> {
    let kind = event.object_key.get("kind").and_then(Value::as_str);
    let required = |field: &str| -> anyhow::Result<&str> {
        event
            .object_key
            .get(field)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "NEX_CHANGE_FEED_OBJECT_KEY_INVALID: {}.{field} is missing",
                    kind.unwrap_or_default()
                )
            })
    };
    let changes_existence = matches!(
        event.mutation_kind.as_str(),
        "create" | "delete" | "restore"
    );
    let scene_id = match kind {
        Some("scene-scope") => Some(required("sceneId")?),
        Some("scene") if changes_existence => Some(required("sceneId")?),
        Some("component") if changes_existence => event
            .object_key
            .get("componentId")
            .and_then(Value::as_str)
            .and_then(|component_id| {
                component_id
                    .strip_prefix("tree-node:")
                    .or_else(|| component_id.strip_prefix("tree_node:"))
            })
            .filter(|persisted_id| !persisted_id.is_empty())
            .filter(|_| {
                event
                    .structural_impact
                    .as_ref()
                    .and_then(|impact| impact.get("nodeType"))
                    .and_then(Value::as_str)
                    == Some("scene")
            }),
        _ => None,
    };
    Ok(scene_id.and_then(|id| super::scene_scope_projection::source_key(id).ok()))
}

/// A registry change moves every Scene's Scope generation: it selects every
/// Scene Scope projection Edge of the project.
pub(crate) fn event_changes_every_scene_scope_projection(
    event: &NarrativeChangeEventRecord,
) -> bool {
    event.object_key.get("kind").and_then(Value::as_str) == Some("scope-registry")
}

fn component_source_identity(
    project_id: &str,
    component_id: &str,
) -> anyhow::Result<Option<String>> {
    let Some((component_kind, persisted_id)) = component_id.split_once(':') else {
        return Ok(None);
    };
    let source_bearing = matches!(
        component_kind,
        "tree-node"
            | "tree_node"
            | "note"
            | "map-note"
            | "codex-detail-definition"
            | "codex-tag"
            | "codex-type"
            | "codex-detail-value"
            | "codex-entry-tag"
            | "codex_semantic_binding"
            | "temporal_projection"
    );
    if !source_bearing {
        return Ok(None);
    }
    anyhow::ensure!(
        !persisted_id.is_empty(),
        "NEX_CHANGE_FEED_OBJECT_KEY_INVALID: componentId persisted identity is missing"
    );
    Ok(match component_kind {
        "tree-node" | "tree_node" | "note" | "map-note" => {
            Some(format!("project:scene:{persisted_id}"))
        }
        "codex-detail-definition"
        | "codex-tag"
        | "codex-type"
        | "codex-detail-value"
        | "codex-entry-tag"
        | "codex_semantic_binding" => Some(format!("project:codex-catalog:{project_id}")),
        "temporal_projection" => Some(format!("projection:{persisted_id}")),
        _ => None,
    })
}

fn event_signals_by_source<'a>(
    project_id: &str,
    events: &'a [NarrativeChangeEventRecord],
) -> anyhow::Result<BTreeMap<String, SourceEventSignals<'a>>> {
    // No DB lookup is required for the mutable Sources whose event digest is
    // a valid comparison basis. Import Evidence is intentionally omitted:
    // the binding resolver owns its digest semantics. Reuse the locator so
    // Change Set and evaluation identities cannot drift for component-backed
    // Sources such as Codex types/tags.
    let mut result = BTreeMap::new();
    for event in events {
        if let Some(identity) = source_identity_for_event(project_id, event)? {
            upsert_event_signals(&mut result, identity, event);
        }
        if let Some(identity) = scene_scope_projection_identity_for_event(event)? {
            upsert_project_scope_authority_signals(&mut result, identity, event);
        }
        if event_may_change_catalog_via_scene_anchor(event) {
            upsert_event_signals(
                &mut result,
                format!("project:codex-catalog:{project_id}"),
                event,
            );
        }
        if event_changes_project_scope_authority(event) {
            upsert_project_scope_authority_signals(
                &mut result,
                project_scope_authority_identity(project_id),
                event,
            );
        }
    }
    Ok(result)
}

fn upsert_event_signals<'a>(
    result: &mut BTreeMap<String, SourceEventSignals<'a>>,
    identity: String,
    event: &'a NarrativeChangeEventRecord,
) {
    let replaced = event_replaces_source_incarnation(event);
    result
        .entry(identity)
        .and_modify(|signals| {
            signals.latest = event;
            signals.incarnation_replaced |= replaced;
        })
        .or_insert(SourceEventSignals {
            latest: event,
            incarnation_replaced: replaced,
            change_class_override: None,
        });
}

fn project_scope_authority_identity(project_id: &str) -> String {
    format!("project:scope-authority:{project_id}")
}

fn folder_event_has_live_scene_subtree_impact(event: &NarrativeChangeEventRecord) -> bool {
    let Some(impact) = event
        .structural_impact
        .as_ref()
        .and_then(|impact| impact.get("liveSceneSubtreeImpact"))
    else {
        return false;
    };
    let before_count = impact
        .get("beforeCount")
        .and_then(Value::as_i64)
        .unwrap_or_default();
    let after_count = impact
        .get("afterCount")
        .and_then(Value::as_i64)
        .unwrap_or_default();
    before_count > 0 || after_count > 0
}

pub(crate) fn event_changes_project_scope_authority(event: &NarrativeChangeEventRecord) -> bool {
    // A Scene body declaration is not a change of the project's Scope
    // authority: the declaration columns are outside `scope_extension_digest`.
    if event.object_key.get("kind").and_then(Value::as_str) == Some("scene-body-declaration") {
        return false;
    }
    if matches!(
        event.object_key.get("kind").and_then(Value::as_str),
        Some("scene-scope") | Some("scope-registry")
    ) {
        return true;
    }
    let node_type = match event.object_key.get("kind").and_then(Value::as_str) {
        Some("scene") => Some("scene"),
        Some("component") => event
            .object_key
            .get("componentId")
            .and_then(Value::as_str)
            .filter(|component_id| {
                component_id.starts_with("tree-node:") || component_id.starts_with("tree_node:")
            })
            .and_then(|_| {
                event
                    .structural_impact
                    .as_ref()
                    .and_then(|impact| impact.get("nodeType"))
                    .and_then(Value::as_str)
            }),
        _ => None,
    };
    event.changed_paths.iter().any(|path| match node_type {
        // Commit-journal projections deliberately collapse their field paths
        // to `/`. A Scene key therefore also covers Chronicle-only calendar
        // patches; only membership transitions or the typed Story-order root
        // can make that whole-object marker an aggregate axis change.
        Some("scene") if path == "/" => {
            event.change_kind == "order"
                || (event.change_kind == "content"
                    && matches!(
                        event.mutation_kind.as_str(),
                        "create" | "delete" | "restore"
                    ))
        }
        Some("scene") => matches!(
            path.as_str(),
            "/parentId" | "/sortOrder" | "/storyTimeOrder" | "/archivedAt"
        ),
        Some("folder") => {
            matches!(path.as_str(), "/parentId" | "/sortOrder" | "/archivedAt")
                && folder_event_has_live_scene_subtree_impact(event)
        }
        _ => false,
    })
}

fn upsert_project_scope_authority_signals<'a>(
    result: &mut BTreeMap<String, SourceEventSignals<'a>>,
    identity: String,
    event: &'a NarrativeChangeEventRecord,
) {
    result
        .entry(identity)
        .and_modify(|signals| {
            signals.latest = event;
            signals.incarnation_replaced = false;
            signals.change_class_override = Some(SourceChangeClass::SourceContentChanged);
        })
        .or_insert(SourceEventSignals {
            latest: event,
            incarnation_replaced: false,
            change_class_override: Some(SourceChangeClass::SourceContentChanged),
        });
}

fn event_may_change_catalog_via_scene_anchor(event: &NarrativeChangeEventRecord) -> bool {
    if event.mutation_kind != "delete" {
        return false;
    }
    match event.object_key.get("kind").and_then(Value::as_str) {
        Some("scene") => true,
        Some("component") => event
            .object_key
            .get("componentId")
            .and_then(Value::as_str)
            .is_some_and(|component_id| {
                ["tree-node:", "tree_node:", "note:", "map-note:"]
                    .iter()
                    .any(|prefix| component_id.starts_with(prefix))
            }),
        _ => false,
    }
}

fn apply_event_comparison_signals(
    comparison: &mut EdgeComparisonInput,
    edge: &DependencyEdge,
    signals: &SourceEventSignals<'_>,
) {
    let event = signals.latest;
    if signals.incarnation_replaced {
        comparison.current_revision_token = Some(format!("replaced:{}", event.event_id));
        comparison.current_digest = None;
    }
    if let Some(normalizer) = event
        .text_impact
        .as_ref()
        .and_then(|impact| impact.get("normalizerVersion"))
        .and_then(Value::as_str)
    {
        comparison.normalizer_version_matches = normalizer == CANONICAL_TEXT_NORMALIZER_VERSION;
    }

    // A Feed event's before/after digest is a valid Edge comparison basis
    // only when the Edge's immutable stored token names the event's before
    // version and the live Source still names its after version. This
    // prevents a later, not-yet-reserved edit from laundering a stale Edge
    // into ExactContentRelocated while the background worker yields the DB.
    let stored_version = comparison
        .stored_revision_token
        .as_deref()
        .and_then(parse_leading_version);
    let current_version = comparison
        .current_revision_token
        .as_deref()
        .and_then(parse_leading_version);
    let event_versions_bound = matches!(
        (
            stored_version,
            event.before_version,
            current_version,
            event.after_version
        ),
        (Some(stored), Some(before), Some(current), Some(after))
            if stored == before && current == after
    );
    if event_versions_bound {
        comparison.stored_digest = event_digest(event, true);
        comparison.current_digest = event_digest(event, false);
    }

    // Future Edge producers may persist a structured range basis alongside
    // the first token.  Existing one-token arrays remain whole-Source reads.
    if let Ok(read_set) = serde_json::from_str::<Value>(&edge.read_set_json) {
        if let Some(metadata) = read_set.as_array().and_then(|values| values.get(1)) {
            if metadata.get("kind").and_then(Value::as_str) == Some("text-range") {
                comparison.read_set_overlaps = mapping_overlaps_range(event, metadata);
                comparison.anchor_matches = mapping_preserves_anchor(event, metadata);
                if let Some(normalizer) = metadata.get("normalizerVersion").and_then(Value::as_str)
                {
                    comparison.normalizer_version_matches &=
                        normalizer == CANONICAL_TEXT_NORMALIZER_VERSION;
                }
            }
        }
    }
}

fn event_replaces_source_incarnation(event: &NarrativeChangeEventRecord) -> bool {
    matches!(event.mutation_kind.as_str(), "create" | "restore")
        && matches!(
            event.object_key.get("kind").and_then(Value::as_str),
            Some("scene" | "temporal-projection")
        )
}

fn event_digest(event: &NarrativeChangeEventRecord, before: bool) -> Option<String> {
    let canonical_field = if before {
        "oldCanonicalDigest"
    } else {
        "newCanonicalDigest"
    };
    event
        .text_impact
        .as_ref()
        .and_then(|impact| impact.get(canonical_field))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            if before {
                event.before_digest.clone()
            } else {
                event.after_digest.clone()
            }
        })
}

fn mapping_overlaps_range(event: &NarrativeChangeEventRecord, metadata: &Value) -> bool {
    let mapping = event
        .text_impact
        .as_ref()
        .and_then(|impact| impact.get("mapping"))
        .and_then(Value::as_object);
    let mapping_kind = mapping
        .and_then(|mapping| mapping.get("kind"))
        .and_then(Value::as_str);
    if mapping_kind == Some("whole-document") {
        // The writer explicitly says it has no coordinate map. That is not
        // evidence that a persisted range stopped overlapping the Source;
        // material content change still falls through to ordinary Stale,
        // while a persisted quote (when present) is checked separately.
        return true;
    }
    let Some(from) = metadata.get("from").and_then(Value::as_u64) else {
        return false;
    };
    let Some(to) = metadata.get("to").and_then(Value::as_u64) else {
        return false;
    };
    if mapping_kind == Some("canonical-diff") {
        // changedOldRanges identifies edited coordinates, not whether the
        // Consumer's range still exists in the new document. With no
        // delete/position semantics, canonical-diff cannot prove drift.
        return true;
    }
    event
        .text_impact
        .as_ref()
        .and_then(|impact| impact.get("mapping"))
        .and_then(|mapping| mapping.get("segments"))
        .and_then(Value::as_array)
        .is_some_and(|segments| {
            segments.iter().any(|segment| {
                segment.get("behavior").and_then(Value::as_str) != Some("deleted")
                    && ranges_overlap(
                        from,
                        to,
                        segment
                            .get("oldRange")
                            .and_then(|range| range.get("from"))
                            .and_then(Value::as_u64),
                        segment
                            .get("oldRange")
                            .and_then(|range| range.get("to"))
                            .and_then(Value::as_u64),
                    )
            })
        })
}

fn mapping_preserves_anchor(event: &NarrativeChangeEventRecord, metadata: &Value) -> bool {
    let Some(anchor_digest) = metadata.get("anchorDigest").and_then(Value::as_str) else {
        return true;
    };
    let mapping_kind = event
        .text_impact
        .as_ref()
        .and_then(|impact| impact.get("mapping"))
        .and_then(|mapping| mapping.get("kind"))
        .and_then(Value::as_str);
    if matches!(mapping_kind, Some("whole-document" | "canonical-diff")) {
        // Neither mapping carries quote-resolution evidence. Canonical-diff
        // can classify range overlap, but absence from its changed ranges is
        // not proof that the persisted quote disappeared.
        return true;
    }
    if event
        .text_impact
        .as_ref()
        .and_then(|impact| impact.get("preservedAnchorDigests"))
        .and_then(Value::as_array)
        .is_some_and(|digests| {
            digests
                .iter()
                .any(|value| value.as_str() == Some(anchor_digest))
        })
    {
        return true;
    }
    let Some(from) = metadata.get("from").and_then(Value::as_u64) else {
        return false;
    };
    let Some(to) = metadata.get("to").and_then(Value::as_u64) else {
        return false;
    };
    event
        .text_impact
        .as_ref()
        .and_then(|impact| impact.get("mapping"))
        .and_then(|mapping| mapping.get("segments"))
        .and_then(Value::as_array)
        .is_some_and(|segments| {
            segments.iter().any(|segment| {
                if segment.get("behavior").and_then(Value::as_str) != Some("unchanged") {
                    return false;
                }
                let old_from = segment
                    .get("oldRange")
                    .and_then(|range| range.get("from"))
                    .and_then(Value::as_u64);
                let old_to = segment
                    .get("oldRange")
                    .and_then(|range| range.get("to"))
                    .and_then(Value::as_u64);
                matches!((old_from, old_to), (Some(old_from), Some(old_to)) if old_from <= from && to <= old_to)
            })
        })
}

fn ranges_overlap(from: u64, to: u64, other_from: Option<u64>, other_to: Option<u64>) -> bool {
    matches!((other_from, other_to), (Some(other_from), Some(other_to)) if from < other_to && other_from < to)
}

fn is_component_schema_change(event: &NarrativeChangeEventRecord) -> bool {
    event.object_key.get("kind").and_then(Value::as_str) == Some("component")
        && event
            .structural_impact
            .as_ref()
            .and_then(|impact| impact.get("event"))
            .and_then(Value::as_str)
            == Some("schema-component-changed")
}

fn is_project_epoch_reset_marker(event: &NarrativeChangeEventRecord) -> bool {
    event.object_key.get("kind").and_then(Value::as_str) == Some("project")
        && matches!(
            event
                .structural_impact
                .as_ref()
                .and_then(|impact| impact.get("event"))
                .and_then(Value::as_str),
            Some("project-restored" | "semantic-epoch-reset")
        )
}

pub(crate) fn requires_full_graph_evaluation(event: &NarrativeChangeEventRecord) -> bool {
    let kind = event.object_key.get("kind").and_then(Value::as_str);
    let structural_event = event
        .structural_impact
        .as_ref()
        .and_then(|impact| impact.get("event"))
        .and_then(Value::as_str);
    let requires_full_rebuild = event
        .structural_impact
        .as_ref()
        .and_then(|impact| impact.get("requiresFullRebuild"))
        .and_then(Value::as_bool)
        == Some(true);
    requires_full_rebuild
        && matches!(
            (kind, structural_event),
            (Some("component"), Some("schema-component-changed"))
                | (
                    Some("project"),
                    Some("project-restored" | "semantic-epoch-reset")
                )
        )
}

fn edge_producer_epoch_matches(
    conn: &Connection,
    edge: &DependencyEdge,
    semantic_epoch_id: &str,
) -> anyhow::Result<bool> {
    let Some(owning_run_id) = edge.owning_run_id.as_deref() else {
        return Ok(false);
    };
    conn.query_row(
        "SELECT COALESCE(semantic_epoch_id = ?1, 0)
           FROM narrative_extraction_runs
          WHERE id = ?2 AND project_id = ?3",
        params![semantic_epoch_id, owning_run_id, edge.project_id],
        |row| row.get(0),
    )
    .optional()
    .map(|matches| matches.unwrap_or(false))
    .map_err(Into::into)
}

fn all_project_edges(conn: &Connection, project_id: &str) -> anyhow::Result<Vec<DependencyEdge>> {
    let mut statement = conn.prepare(
        "SELECT id, project_id, consumer_kind, consumer_key, source_object_identity,
                read_set_json, generated_by_transaction_id, created_at, owning_run_id
           FROM narrative_dependency_edges
          WHERE project_id = ?1
          ORDER BY consumer_kind, consumer_key, source_object_identity",
    )?;
    let rows = statement.query_map([project_id], |row| {
        Ok(DependencyEdge {
            id: row.get(0)?,
            project_id: row.get(1)?,
            consumer_kind: row.get(2)?,
            consumer_key: row.get(3)?,
            source_object_identity: row.get(4)?,
            read_set_json: row.get(5)?,
            generated_by_transaction_id: row.get(6)?,
            created_at: row.get(7)?,
            owning_run_id: row.get(8)?,
        })
    })?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(Into::into)
}

fn load_edge_by_id(
    conn: &Connection,
    project_id: &str,
    edge_id: &str,
) -> anyhow::Result<Option<DependencyEdge>> {
    conn.query_row(
        "SELECT id, project_id, consumer_kind, consumer_key, source_object_identity,
                read_set_json, generated_by_transaction_id, created_at, owning_run_id
           FROM narrative_dependency_edges
          WHERE project_id = ?1 AND id = ?2",
        params![project_id, edge_id],
        |row| {
            Ok(DependencyEdge {
                id: row.get(0)?,
                project_id: row.get(1)?,
                consumer_kind: row.get(2)?,
                consumer_key: row.get(3)?,
                source_object_identity: row.get(4)?,
                read_set_json: row.get(5)?,
                generated_by_transaction_id: row.get(6)?,
                created_at: row.get(7)?,
                owning_run_id: row.get(8)?,
            })
        },
    )
    .optional()
    .map_err(Into::into)
}

fn has_changes_after(
    conn: &Connection,
    project_id: &str,
    through_sequence: i64,
) -> anyhow::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(
           SELECT 1 FROM narrative_change_events
            WHERE project_id = ?1 AND canonical_sequence > ?2
         )",
        params![project_id, through_sequence],
        |row| row.get(0),
    )
    .map_err(Into::into)
}

fn required_json_string<'a>(value: &'a Value, key: &str) -> anyhow::Result<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow::anyhow!("NEX_INCREMENTAL_FRESHNESS_RUN_INVALID: {key} is missing"))
}

fn parse_leading_version(token: &str) -> Option<i64> {
    token
        .strip_prefix('v')?
        .split_once('@')?
        .0
        .parse::<i64>()
        .ok()
}

fn digest_json(value: &Value) -> anyhow::Result<String> {
    Ok(format!(
        "sha256:{}",
        hex::encode(Sha256::digest(serde_json::to_vec(value)?))
    ))
}

/// Idle checkpoints are scheduler evidence, so their descriptors must have
/// one stable digest across producer, recovery, and readiness readers.  Keep
/// the legacy insertion-order digest for ordinary Feed payloads: changing it
/// would invalidate existing change-set work keys and cursor proofs.
fn idle_checkpoint_digest(value: &Value) -> String {
    format!("sha256:{}", digest_plan(value))
}

fn now_string() -> String {
    chrono::Utc::now()
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::super::c2z_preparation::{inspect_project_cutover_readiness, ReadinessState};
    use super::super::declaration_storage::{
        write_dependency_declaration_set, DependencyDeclaration, DependencyDeclarationSetRequest,
    };
    use super::super::dependency_edges::record_dependency_edge_in_tx;
    use super::*;
    use crate::test_support::current_schema_memory;
    use grimodex_core::narrative_dependency::{DependencyRole, DependencySelector};

    const PROJECT_ID: &str = "project-c2-1-phase-cas";
    const EPOCH_ID: &str = "epoch-c2-1-phase-cas";
    const SCENE_ID: &str = "scene-c2-1-phase-cas";
    const EDGE_ID: &str = "edge-c2-1-phase-cas";
    const CONSUMER_RUN_ID: &str = "consumer-run-c2-1-phase-cas";
    const HELD_PROJECT_ID: &str = "a-project-c2-1-held";
    const HELD_EPOCH_ID: &str = "epoch-c2-1-held";
    const HELD_SCENE_ID: &str = "scene-c2-1-held";
    const HELD_IDLE_PROJECT_ID: &str = "a-project-c2-1-held-idle";
    const HELD_IDLE_EPOCH_ID: &str = "epoch-c2-1-held-idle";
    const OCCURRED_AT: &str = "2026-08-19T00:00:00.000Z";
    const SOURCE_UPDATED_AT: &str = "2026-08-19T00:00:02.000Z";

    fn fixture_db() -> Database {
        let db = current_schema_memory().expect("current-schema fixture");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title) VALUES (?1, 'C2-1 phase CAS')",
                [PROJECT_ID],
            )?;
            conn.execute(
                "INSERT INTO narrative_semantic_epochs
                    (id, project_id, epoch_number, reason, created_at)
                 VALUES (?1, ?2, 0, 'initial', ?3)",
                params![EPOCH_ID, PROJECT_ID, OCCURRED_AT],
            )?;
            conn.execute(
                "INSERT INTO tree_nodes
                    (id, project_id, node_type, title, content, version, updated_at)
                 VALUES (?1, ?2, 'scene', 'CAS scene', '{}', 2, ?3)",
                params![SCENE_ID, PROJECT_ID, SOURCE_UPDATED_AT],
            )?;
            seed_completed_consumer_run(conn, CONSUMER_RUN_ID)?;
            conn.execute(
                "INSERT INTO narrative_dependency_edges
                    (id, project_id, consumer_kind, consumer_key, source_object_identity,
                     read_set_json, generated_by_transaction_id, created_at, owning_run_id)
                 VALUES (?1, ?2, 'narrative-extraction-run', ?3, ?4, ?5, NULL, ?6, ?3)",
                params![
                    EDGE_ID,
                    PROJECT_ID,
                    CONSUMER_RUN_ID,
                    format!("project:scene:{SCENE_ID}"),
                    r#"["v1@2026-08-19T00:00:01.000Z"]"#,
                    OCCURRED_AT,
                ],
            )?;
            seed_scene_change(conn)?;
            Ok(())
        })
        .expect("seed phase CAS fixture");
        db
    }

    fn seed_completed_consumer_run(conn: &Connection, run_id: &str) -> anyhow::Result<()> {
        conn.execute(
            "INSERT INTO narrative_extraction_runs
                (id, project_id, surface_path_id, scope_json, spec_json, spec_digest,
                 status, coverage_json, created_at, completed_at, run_kind, semantic_epoch_id)
             VALUES (?1, ?2, 'chronicle.extract', '{}', '{}', ?1,
                     'completed', '{}', ?3, ?3, 'interpretation', ?4)",
            params![run_id, PROJECT_ID, OCCURRED_AT, EPOCH_ID],
        )?;
        Ok(())
    }

    fn seed_scene_change(conn: &Connection) -> anyhow::Result<()> {
        conn.execute(
            "INSERT INTO change_events
                (event_uid, project_id, scene_id, domain, op_type, entity_type, entity_id,
                 payload, session_id, sequence, timestamp, prev_hash, hash)
             VALUES ('canonical-phase-cas', ?1, ?2, 'scene', 'scene.update', 'scene', ?2,
                     '{}', 'c2-1-phase-cas', 1, 1787078400000,
                     'fixture-prev', 'fixture-hash')",
            params![PROJECT_ID, SCENE_ID],
        )?;
        conn.execute(
            "INSERT INTO narrative_change_transactions
                (id, project_id, request_id, source_domain, source_change_event_uid,
                 source_change_event_sequence, cause_kind, origin, application_ids_json,
                 payload_digest, created_at)
             VALUES ('transaction-phase-cas', ?1, 'request-phase-cas', 'scene.update',
                     'canonical-phase-cas', 1, 'forward', 'human', '[]',
                     'sha256:phase-cas-payload', ?2)",
            params![PROJECT_ID, OCCURRED_AT],
        )?;
        conn.execute(
            r#"INSERT INTO narrative_change_events
                (id, project_id, transaction_id, canonical_change_event_uid,
                 canonical_sequence, event_ordinal, object_key_json, change_kind,
                 mutation_kind, before_version, before_digest, after_version,
                 after_digest, changed_paths_json, text_impact_json,
                 structural_impact_json, occurred_at)
             VALUES ('event-phase-cas', ?1, 'transaction-phase-cas',
                     'canonical-phase-cas', 1, 0, ?2, 'content', 'update',
                     1, 'sha256:before', 2, 'sha256:after', '["/content"]',
                     '{"normalizerVersion":"gdx-canonical-text/1"}', NULL, ?3)"#,
            params![
                PROJECT_ID,
                format!(r#"{{"kind":"scene","sceneId":"{SCENE_ID}"}}"#),
                OCCURRED_AT,
            ],
        )?;
        Ok(())
    }

    fn seed_shadow_head(
        db: &Database,
        consumer_key: &str,
        source_object_identity: &str,
        expected_head_version: i64,
        producer_generation: i64,
    ) {
        write_dependency_declaration_set(
            db,
            DependencyDeclarationSetRequest {
                project_id: PROJECT_ID.to_owned(),
                consumer_kind: "narrative-extraction-run".to_owned(),
                consumer_key: consumer_key.to_owned(),
                producer_id: format!("nir0-d2-race-producer-{producer_generation}"),
                producer_generation,
                expected_head_version,
                declarations: vec![DependencyDeclaration {
                    source_object_identity: source_object_identity.to_owned(),
                    role: DependencyRole::DirectEvidence,
                    selector: DependencySelector::WholeSource,
                }],
                created_at: OCCURRED_AT.to_owned(),
            },
        )
        .expect("seed deterministic D2 head");
    }

    fn seed_component_shadow_head(
        db: &Database,
        project_id: &str,
        consumer_key: &str,
        expected_head_version: i64,
        producer_generation: i64,
    ) {
        write_dependency_declaration_set(
            db,
            DependencyDeclarationSetRequest {
                project_id: project_id.to_owned(),
                consumer_kind: "narrative-extraction-run".to_owned(),
                consumer_key: consumer_key.to_owned(),
                producer_id: format!("nir0-d2-component-race-producer-{producer_generation}"),
                producer_generation,
                expected_head_version,
                declarations: vec![DependencyDeclaration {
                    source_object_identity: "component-contract:extractor".to_owned(),
                    role: DependencyRole::ComponentContract,
                    selector: DependencySelector::ComponentContract {
                        contract_id: "extractor".to_owned(),
                        contract_digest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                            .to_owned(),
                    },
                }],
                created_at: OCCURRED_AT.to_owned(),
            },
        )
        .expect("seed component-contract D2 head");
    }

    fn seed_completed_incremental_run(
        conn: &Connection,
        run_id: &str,
        epoch_id: &str,
        completed_at: &str,
    ) -> anyhow::Result<()> {
        conn.execute(
            "INSERT INTO narrative_extraction_runs
                (id, project_id, surface_path_id, scope_json, spec_json, spec_digest,
                 status, coverage_json, outcome_summary_json, created_at, started_at,
                 completed_at, version, run_kind, consumer_id, semantic_epoch_id, work_key)
             VALUES (?1, ?2, 'freshness-evaluation', '{}', '{}', 'digest-idle-fixture',
                     'completed', '{}', ?3, ?4, ?4, ?5, 0, 'freshness-evaluation',
                     ?6, ?7, ?8)",
            params![
                run_id,
                PROJECT_ID,
                serde_json::to_string(&json!({
                    "runId": run_id,
                    "projectId": PROJECT_ID,
                    "fromSequenceExclusive": 0,
                    "throughSequenceInclusive": 1,
                    "hasMore": false,
                }))?,
                OCCURRED_AT,
                completed_at,
                CURSOR_CONSUMER_ID,
                epoch_id,
                format!("incremental-freshness:{epoch_id}:0:1:fixture"),
            ],
        )?;
        Ok(())
    }

    fn rotated_idle_checkpoint_db() -> Database {
        let db = fixture_db();
        db.with_conn(|conn| {
            seed_completed_incremental_run(
                conn,
                "incremental-e0-completed",
                EPOCH_ID,
                "2026-08-19T00:00:03.000Z",
            )?;
            conn.execute(
                "INSERT INTO narrative_semantic_epochs
                    (id, project_id, epoch_number, reason, created_at)
                 VALUES ('epoch-c2-1-idle-e1', ?1, 1, 'restore',
                         '2026-08-19T00:00:10.000Z')",
                [PROJECT_ID],
            )?;
            conn.execute(
                "INSERT INTO narrative_change_cursors
                    (project_id, consumer_id, acknowledged_through_sequence, updated_at)
                 VALUES (?1, ?2, 1, '2026-08-19T00:00:11.000Z')",
                params![PROJECT_ID, CURSOR_CONSUMER_ID],
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("seed rotated idle-checkpoint fixture");
        db
    }

    #[derive(Debug, Eq, PartialEq)]
    struct HeldProjectDurableSnapshot {
        run_count: i64,
        task_count: i64,
        attempt_count: i64,
        feed_event_count: i64,
        cursor: Option<HeldProjectCursor>,
    }

    type HeldProjectCursor = (
        Option<i64>,
        Option<i64>,
        Option<String>,
        Option<String>,
        Option<String>,
    );

    fn held_project_fixture_db() -> Database {
        let db = fixture_db();
        seed_held_project(&db);
        db
    }

    fn seed_held_project(db: &Database) {
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title) VALUES (?1, 'Held project')",
                [HELD_PROJECT_ID],
            )?;
            conn.execute(
                "INSERT INTO narrative_semantic_epochs
                    (id, project_id, epoch_number, reason, created_at)
                 VALUES (?1, ?2, 0, 'initial', ?3)",
                params![HELD_EPOCH_ID, HELD_PROJECT_ID, OCCURRED_AT],
            )?;
            conn.execute(
                "INSERT INTO tree_nodes
                    (id, project_id, node_type, title, content, version, updated_at)
                 VALUES (?1, ?2, 'scene', 'Held scene', '{}', 2, ?3)",
                params![HELD_SCENE_ID, HELD_PROJECT_ID, SOURCE_UPDATED_AT],
            )?;
            conn.execute(
                "INSERT INTO change_events
                    (event_uid, project_id, scene_id, domain, op_type, entity_type, entity_id,
                     payload, session_id, sequence, timestamp, prev_hash, hash)
                 VALUES ('canonical-c2-1-held', ?1, ?2, 'scene', 'scene.update', 'scene', ?2,
                         '{}', 'c2-1-held', 1, 1787078400001,
                         'fixture-prev-held', 'fixture-hash-held')",
                params![HELD_PROJECT_ID, HELD_SCENE_ID],
            )?;
            conn.execute(
                "INSERT INTO narrative_change_transactions
                    (id, project_id, request_id, source_domain, source_change_event_uid,
                     source_change_event_sequence, cause_kind, origin, application_ids_json,
                     payload_digest, created_at)
                 VALUES ('transaction-c2-1-held', ?1, 'request-c2-1-held', 'scene.update',
                         'canonical-c2-1-held', 1, 'forward', 'human', '[]',
                         'sha256:c2-1-held-payload', ?2)",
                params![HELD_PROJECT_ID, OCCURRED_AT],
            )?;
            for (ordinal, slug) in ["character", "location", "item", "lore"]
                .into_iter()
                .enumerate()
            {
                conn.execute(
                    r#"INSERT INTO narrative_change_events
                        (id, project_id, transaction_id, canonical_change_event_uid,
                         canonical_sequence, event_ordinal, object_key_json, change_kind,
                         mutation_kind, before_version, before_digest, after_version,
                             after_digest, changed_paths_json, text_impact_json,
                             structural_impact_json, occurred_at)
                     VALUES (?1, ?2, 'transaction-c2-1-held',
                             'canonical-c2-1-held', 1, ?3, ?4, 'catalog', 'create',
                             NULL, NULL, NULL, ?5, '["/"]', NULL,
                             '{"changedPaths":["/"]}', ?6)"#,
                    params![
                        format!("event-c2-1-held-{slug}"),
                        HELD_PROJECT_ID,
                        i64::try_from(ordinal)?,
                        format!(
                            r#"{{"kind":"component","componentId":"codex-type:{HELD_PROJECT_ID}-{slug}"}}"#
                        ),
                        format!("sha256:held-{slug}-after"),
                        OCCURRED_AT,
                    ],
                )?;
            }
            Ok::<_, anyhow::Error>(())
        })
        .expect("seed held-project fixture");
    }

    fn empty_held_project_fixture_db() -> Database {
        let db = fixture_db();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title) VALUES (?1, 'Held idle project')",
                [HELD_IDLE_PROJECT_ID],
            )?;
            conn.execute(
                "INSERT INTO narrative_semantic_epochs
                    (id, project_id, epoch_number, reason, created_at)
                 VALUES (?1, ?2, 0, 'initial', ?3)",
                params![HELD_IDLE_EPOCH_ID, HELD_IDLE_PROJECT_ID, OCCURRED_AT],
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("seed held idle-project fixture");
        db
    }

    fn held_project_durable_snapshot_for(
        db: &Database,
        project_id: &str,
    ) -> HeldProjectDurableSnapshot {
        db.with_conn(|conn| {
            let run_count = conn.query_row(
                "SELECT COUNT(*) FROM narrative_extraction_runs WHERE project_id = ?1",
                [project_id],
                |row| row.get(0),
            )?;
            let task_count = conn.query_row(
                "SELECT COUNT(*)
                   FROM narrative_extraction_tasks task
                   JOIN narrative_extraction_runs run ON run.id = task.run_id
                  WHERE run.project_id = ?1",
                [project_id],
                |row| row.get(0),
            )?;
            let attempt_count = conn.query_row(
                "SELECT COUNT(*)
                   FROM narrative_extraction_attempts attempt
                   JOIN narrative_extraction_tasks task ON task.id = attempt.task_id
                   JOIN narrative_extraction_runs run ON run.id = task.run_id
                  WHERE run.project_id = ?1",
                [project_id],
                |row| row.get(0),
            )?;
            let feed_event_count = conn.query_row(
                "SELECT COUNT(*) FROM narrative_change_events WHERE project_id = ?1",
                [project_id],
                |row| row.get(0),
            )?;
            let cursor = conn
                .query_row(
                    "SELECT acknowledged_through_sequence,
                            reserved_through_sequence,
                            active_run_id,
                            semantic_epoch_id,
                            last_error
                       FROM narrative_change_cursors
                      WHERE project_id = ?1
                        AND consumer_id = ?2",
                    params![project_id, CURSOR_CONSUMER_ID],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                        ))
                    },
                )
                .optional()?;
            Ok(HeldProjectDurableSnapshot {
                run_count,
                task_count,
                attempt_count,
                feed_event_count,
                cursor,
            })
        })
        .expect("read held-project durable snapshot")
    }

    fn held_project_durable_snapshot(db: &Database) -> HeldProjectDurableSnapshot {
        held_project_durable_snapshot_for(db, HELD_PROJECT_ID)
    }

    #[test]
    fn held_candidate_returns_no_write_before_reservation_or_ack() {
        let db = held_project_fixture_db();
        let first = run_incremental_freshness_cycle_with_hold(&db, Some(HELD_PROJECT_ID))
            .expect("non-held primary project should process before the held candidate");
        assert!(matches!(
            first,
            IncrementalFreshnessCycleOutcome::Processed(summary)
                if summary.project_id == PROJECT_ID
        ));
        let before = held_project_durable_snapshot(&db);
        assert_eq!(before.feed_event_count, 4);
        let held = run_incremental_freshness_cycle_with_hold(&db, Some(HELD_PROJECT_ID))
            .expect("held candidate should return an explicit outcome");
        assert_eq!(
            held,
            IncrementalFreshnessCycleOutcome::Held(IncrementalFreshnessHeldSummary {
                project_id: HELD_PROJECT_ID.to_owned(),
            })
        );
        assert_eq!(before, held_project_durable_snapshot(&db));
    }

    #[test]
    fn held_empty_feed_checkpoint_returns_no_write_before_zero_width_claim() {
        let db = empty_held_project_fixture_db();
        let first = run_incremental_freshness_cycle_with_hold(&db, Some(HELD_IDLE_PROJECT_ID))
            .expect("non-held primary project should process before the held idle checkpoint");
        assert!(matches!(
            first,
            IncrementalFreshnessCycleOutcome::Processed(summary)
                if summary.project_id == PROJECT_ID
        ));
        let before = held_project_durable_snapshot_for(&db, HELD_IDLE_PROJECT_ID);
        let held = run_incremental_freshness_cycle_with_hold(&db, Some(HELD_IDLE_PROJECT_ID))
            .expect("held idle candidate should return an explicit outcome");
        assert_eq!(
            held,
            IncrementalFreshnessCycleOutcome::Held(IncrementalFreshnessHeldSummary {
                project_id: HELD_IDLE_PROJECT_ID.to_owned(),
            })
        );
        assert_eq!(
            before,
            held_project_durable_snapshot_for(&db, HELD_IDLE_PROJECT_ID)
        );
    }

    const IDLE_SURFACE_TABLES: &[&str] = &[
        "narrative_change_sets",
        "narrative_projection_freshness",
        "narrative_projection_dependencies",
        "narrative_application_contributions",
        "narrative_temporal_nodes",
        "narrative_temporal_constraints",
        "narrative_temporal_projections",
        "narrative_dependency_edges",
        "narrative_dependency_edge_states",
        "narrative_consumer_freshness",
        "narrative_maintenance_finding_observations",
        "narrative_maintenance_finding_lifecycle",
        "narrative_maintenance_attention",
        "narrative_semantic_index_metadata",
        "narrative_dependency_declaration_sets",
        "narrative_dependency_declaration_entries",
        "narrative_dependency_declaration_heads",
    ];

    fn idle_surface_snapshot(conn: &Connection) -> anyhow::Result<Vec<(String, Vec<String>)>> {
        IDLE_SURFACE_TABLES
            .iter()
            .map(|table| {
                let columns = conn
                    .prepare(&format!("PRAGMA table_info(\"{table}\")"))?
                    .query_map([], |row| row.get::<_, String>(1))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                anyhow::ensure!(
                    !columns.is_empty(),
                    "idle surface table {table} has no columns"
                );
                let projection = columns
                    .iter()
                    .map(|column| format!("quote(\"{column}\")"))
                    .collect::<Vec<_>>()
                    .join(" || '|' || ");
                let mut rows = conn
                    .prepare(&format!("SELECT {projection} FROM \"{table}\""))?
                    .query_map([], |row| row.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                rows.sort();
                Ok(((*table).to_owned(), rows))
            })
            .collect()
    }

    /// 陽性の対照（DR-DBC-5。`write_clock::tests::idle_freshness_cycles_do_not_advance_the_clock`
    /// の「idle の cycle は seq を進めない」が空振りでないことの確認）：仕事がある cycle
    /// （Feed の先頭に zero-width の checkpoint を書く）は、同じ DB の seq を進める。
    #[test]
    fn a_freshness_cycle_with_work_advances_the_write_clock() {
        let db = rotated_idle_checkpoint_db();
        let before = db.with_conn(crate::read_db_clock).expect("clock");
        let outcome = run_incremental_freshness_cycle(&db).expect("cycle with work");
        assert!(matches!(
            outcome,
            IncrementalFreshnessCycleOutcome::Processed(_)
        ));
        let after = db.with_conn(crate::read_db_clock).expect("clock");
        assert_eq!(after.lineage, before.lineage);
        assert!(
            after.seq > before.seq,
            "a cycle that writes must move the clock ({} -> {})",
            before.seq,
            after.seq
        );
    }

    #[test]
    fn idle_current_epoch_checkpoint_after_epoch_rotation_is_not_idle() {
        let db = rotated_idle_checkpoint_db();
        let before_surfaces = db
            .with_conn(idle_surface_snapshot)
            .expect("snapshot idle surfaces before checkpoint");

        let first = run_incremental_freshness_cycle(&db)
            .expect("idle checkpoint cycle should complete without an error");
        let IncrementalFreshnessCycleOutcome::Processed(summary) = first else {
            panic!("a clean current Epoch at the Feed head requires one zero-width checkpoint");
        };
        assert_eq!(summary.project_id, PROJECT_ID);
        assert_eq!(summary.from_sequence_exclusive, 1);
        assert_eq!(summary.through_sequence_inclusive, 1);
        assert_eq!(summary.affected_edge_count, 0);
        assert_eq!(summary.affected_consumer_count, 0);
        assert!(!summary.has_more);

        let run_id = db
            .with_conn(|conn| {
                let run: (String, String, String, String, String, String, String) = conn
                    .query_row(
                        "SELECT id, status, run_kind, consumer_id, semantic_epoch_id,
                                work_key, outcome_summary_json
                           FROM narrative_extraction_runs
                          WHERE project_id = ?1 AND run_kind = 'freshness-evaluation'
                            AND consumer_id = ?2 AND semantic_epoch_id = 'epoch-c2-1-idle-e1'",
                        params![PROJECT_ID, CURSOR_CONSUMER_ID],
                        |row| {
                            Ok((
                                row.get(0)?,
                                row.get(1)?,
                                row.get(2)?,
                                row.get(3)?,
                                row.get(4)?,
                                row.get(5)?,
                                row.get(6)?,
                            ))
                        },
                    )?;
                assert_eq!(run.1, "completed");
                assert_eq!(run.2, "freshness-evaluation");
                assert_eq!(run.3, CURSOR_CONSUMER_ID);
                assert_eq!(run.4, "epoch-c2-1-idle-e1");
                assert!(run
                    .5
                    .starts_with("incremental-freshness:epoch-c2-1-idle-e1:1:1:"));
                let outcome: Value = serde_json::from_str(&run.6)?;
                assert_eq!(outcome["runId"].as_str(), Some(run.0.as_str()));
                assert_eq!(outcome["projectId"].as_str(), Some(PROJECT_ID));
                assert_eq!(outcome["fromSequenceExclusive"].as_i64(), Some(1));
                assert_eq!(outcome["throughSequenceInclusive"].as_i64(), Some(1));
                assert_eq!(outcome["hasMore"].as_bool(), Some(false));
                assert_eq!(outcome["affectedEdgeCount"].as_i64(), Some(0));
                assert_eq!(outcome["affectedConsumerCount"].as_i64(), Some(0));
                let (task_kind, input_json, task_status, attempt_status): (
                    String,
                    String,
                    String,
                    String,
                ) = conn.query_row(
                    "SELECT t.task_kind, t.input_json, t.status, a.status
                       FROM narrative_extraction_tasks t
                       JOIN narrative_extraction_attempts a ON a.task_id = t.id
                      WHERE t.run_id = ?1",
                    [run.0.as_str()],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )?;
                assert_eq!(task_kind, TASK_KIND);
                assert_eq!(task_status, "completed");
                assert_eq!(attempt_status, "completed");
                let input: Value = serde_json::from_str(&input_json)?;
                assert_eq!(
                    input["kind"].as_str(),
                    Some("current-epoch-idle-checkpoint")
                );
                assert_eq!(
                    input["semanticEpochId"].as_str(),
                    Some("epoch-c2-1-idle-e1")
                );
                assert_eq!(input["fromSequenceExclusive"].as_i64(), Some(1));
                assert_eq!(input["throughSequenceInclusive"].as_i64(), Some(1));
                assert!(input["inputDigest"].as_str().is_some());
                let change_set_count: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM narrative_change_sets WHERE project_id = ?1",
                    [PROJECT_ID],
                    |row| row.get(0),
                )?;
                assert_eq!(
                    change_set_count, 0,
                    "zero-width checkpoints cannot create Change Sets"
                );
                let cursor: (i64, Option<String>, Option<i64>, Option<String>) = conn.query_row(
                    "SELECT acknowledged_through_sequence, active_run_id,
                            reserved_through_sequence, last_error
                       FROM narrative_change_cursors
                      WHERE project_id = ?1 AND consumer_id = ?2",
                    params![PROJECT_ID, CURSOR_CONSUMER_ID],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )?;
                assert_eq!(cursor, (1, None, None, None));
                Ok::<_, anyhow::Error>(run.0)
            })
            .expect("inspect zero-width checkpoint lifecycle");

        let second =
            run_incremental_freshness_cycle(&db).expect("the next clean wake should remain idle");
        assert_eq!(second, IncrementalFreshnessCycleOutcome::Idle);
        let after_surfaces = db
            .with_conn(idle_surface_snapshot)
            .expect("snapshot idle surfaces after checkpoint");
        assert_eq!(
            before_surfaces, after_surfaces,
            "zero-width checkpoint must not mutate Generic, Edge, Finding, D2, or Change Set surfaces"
        );
        db.with_conn(|conn| {
            let count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM narrative_extraction_runs
                  WHERE project_id = ?1 AND run_kind = 'freshness-evaluation'
                    AND consumer_id = ?2 AND semantic_epoch_id = 'epoch-c2-1-idle-e1'",
                params![PROJECT_ID, CURSOR_CONSUMER_ID],
                |row| row.get(0),
            )?;
            assert_eq!(count, 1);
            let persisted_id: String = conn.query_row(
                "SELECT id FROM narrative_extraction_runs WHERE id = ?1",
                [run_id.as_str()],
                |row| row.get(0),
            )?;
            assert_eq!(persisted_id, run_id);
            Ok::<_, anyhow::Error>(())
        })
        .expect("confirm one-shot idle checkpoint");
    }

    #[test]
    fn idle_checkpoint_readiness_accepts_the_producer_digest_shape() {
        let db = rotated_idle_checkpoint_db();
        let outcome = run_incremental_freshness_cycle(&db)
            .expect("idle checkpoint producer should complete successfully");
        assert!(matches!(
            outcome,
            IncrementalFreshnessCycleOutcome::Processed(_)
        ));

        let readiness = db
            .with_conn_mut(|conn| inspect_project_cutover_readiness(conn, PROJECT_ID))
            .expect("inspect current-Epoch readiness after idle checkpoint");
        assert_eq!(
            readiness.incremental_runtime.state,
            ReadinessState::Incomplete,
            "unexpected readiness: {readiness:?}"
        );
        assert_eq!(
            readiness.incremental_runtime.reasons,
            vec!["incremental-freshness-scheduler-liveness-evidence-unavailable"],
            "a producer-created idle checkpoint must satisfy all durable metadata checks"
        );
    }

    #[test]
    fn idle_checkpoint_readiness_accepts_producer_after_future_imported_run_lifecycle() {
        let db = rotated_idle_checkpoint_db();
        seed_future_imported_run_lifecycle(&db);

        let outcome = run_incremental_freshness_cycle(&db)
            .expect("idle checkpoint producer should continue future lifecycle");
        assert!(matches!(
            outcome,
            IncrementalFreshnessCycleOutcome::Processed(_)
        ));

        let readiness = db
            .with_conn_mut(|conn| inspect_project_cutover_readiness(conn, PROJECT_ID))
            .expect("inspect current-Epoch readiness after future lifecycle checkpoint");
        assert_eq!(
            readiness.incremental_runtime.state,
            ReadinessState::Incomplete,
            "unexpected readiness: {readiness:?}"
        );
        assert_eq!(
            readiness.incremental_runtime.reasons,
            vec!["incremental-freshness-scheduler-liveness-evidence-unavailable"],
            "a producer-created idle checkpoint must follow imported Run lifecycle authority"
        );
    }

    fn seed_future_imported_run_lifecycle(db: &Database) {
        db.with_conn(|conn| {
            // Imported projects may carry a lifecycle authority ahead of the
            // wall clock. Every recovery branch must continue that authority
            // for its Attempt, Task, and Run timestamps.
            conn.execute(
                "INSERT INTO narrative_extraction_runs
                    (id, project_id, surface_path_id, scope_json, spec_json, spec_digest,
                     status, coverage_json, created_at, started_at, completed_at,
                     run_kind, semantic_epoch_id)
                 VALUES ('imported-future-lifecycle-variants', ?1, 'imported', '{}', '{}',
                         'sha256:future-import-variants', 'completed', '{}',
                         '2099-01-01T00:00:00.000Z',
                         '2099-01-01T00:00:00.001Z',
                         '2099-01-01T00:00:00.002Z',
                         'interpretation', ?2)",
                params![PROJECT_ID, EPOCH_ID],
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("seed future imported Run lifecycle variant");
    }

    fn reserve_claimed_idle_checkpoint(db: &Database) -> ClaimedBatch {
        let reservation = db
            .with_conn_mut(|conn| {
                with_immediate_transaction(conn, |conn| reserve_or_resume_batch_in_tx(conn, None))
            })
            .expect("reserve idle checkpoint for recovery fixture");
        let ReservationOutcome::Claimed(batch) = reservation else {
            panic!("fixture must produce an idle checkpoint reservation");
        };
        assert!(batch.idle_checkpoint);
        *batch
    }

    fn reserve_unpublished_idle_checkpoint(db: &Database) -> (String, String) {
        let batch = reserve_claimed_idle_checkpoint(db);
        let run_id = batch.run_id.clone();
        let task_id = batch.task_id.clone();
        db.with_conn(|conn| {
            // Model a worker crash after claim. The durable reservation and
            // tagged input remain, while both leases are expired so the next
            // wake must use the normal claim/Attempt recovery path.
            conn.execute(
                "UPDATE narrative_extraction_tasks
                    SET lease_expires_at = '2000-01-01T00:00:00.000Z',
                        heartbeat_at = '2000-01-01T00:00:00.000Z'
                  WHERE id = ?1 AND run_id = ?2",
                params![task_id, run_id],
            )?;
            conn.execute(
                "UPDATE narrative_change_cursors
                    SET lease_expires_at = '2000-01-01T00:00:00.000Z'
                  WHERE project_id = ?1 AND consumer_id = ?2 AND active_run_id = ?3",
                params![PROJECT_ID, CURSOR_CONSUMER_ID, run_id],
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("expire idle checkpoint leases");
        (run_id, task_id)
    }

    #[test]
    fn idle_current_epoch_checkpoint_resumes_tagged_task_after_expired_lease() {
        let db = rotated_idle_checkpoint_db();
        let (run_id, task_id) = reserve_unpublished_idle_checkpoint(&db);

        let resumed = run_incremental_freshness_cycle(&db)
            .expect("expired idle checkpoint should resume through the durable lifecycle");
        let IncrementalFreshnessCycleOutcome::Processed(summary) = resumed else {
            panic!("expired idle checkpoint must be reclaimed and completed");
        };
        assert_eq!(summary.run_id, run_id);
        assert_eq!(summary.from_sequence_exclusive, 1);
        assert_eq!(summary.through_sequence_inclusive, 1);
        assert_eq!(summary.affected_edge_count, 0);
        assert_eq!(summary.affected_consumer_count, 0);

        db.with_conn(|conn| {
            let statuses: (i64, i64) = conn.query_row(
                "SELECT
                    SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END),
                    SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END)
                   FROM narrative_extraction_attempts
                  WHERE task_id = ?1",
                [task_id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(
                statuses,
                (1, 1),
                "recovery must close the displaced Attempt"
            );
            let (task_status, run_status, change_sets): (String, String, i64) = conn.query_row(
                "SELECT task.status, run.status,
                        (SELECT COUNT(*) FROM narrative_change_sets WHERE project_id = ?1)
                   FROM narrative_extraction_tasks task
                   JOIN narrative_extraction_runs run ON run.id = task.run_id
                  WHERE task.id = ?2 AND run.id = ?3",
                params![PROJECT_ID, task_id, run_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?;
            assert_eq!(task_status, "completed");
            assert_eq!(run_status, "completed");
            assert_eq!(change_sets, 0, "idle recovery must not create a Change Set");
            Ok::<_, anyhow::Error>(())
        })
        .expect("inspect resumed idle checkpoint lifecycle");
    }

    #[test]
    fn future_imported_idle_checkpoint_recovery_resumes_to_success_and_only_lacks_scheduler_liveness(
    ) {
        let db = rotated_idle_checkpoint_db();
        seed_future_imported_run_lifecycle(&db);
        let (run_id, task_id) = reserve_unpublished_idle_checkpoint(&db);

        let resumed = run_incremental_freshness_cycle(&db)
            .expect("future imported idle checkpoint should resume successfully");
        assert!(matches!(
            resumed,
            IncrementalFreshnessCycleOutcome::Processed(summary)
                if summary.run_id == run_id
                    && summary.from_sequence_exclusive == 1
                    && summary.through_sequence_inclusive == 1
        ));

        db.with_conn_mut(|conn| {
            let readiness = inspect_project_cutover_readiness(conn, PROJECT_ID)?;
            assert_eq!(
                readiness.incremental_runtime.reasons,
                vec!["incremental-freshness-scheduler-liveness-evidence-unavailable"]
            );
            let statuses: (i64, i64) = conn.query_row(
                "SELECT
                    SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END),
                    SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END)
                   FROM narrative_extraction_attempts
                  WHERE task_id = ?1",
                [task_id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(statuses, (1, 1));
            Ok::<_, anyhow::Error>(())
        })
        .expect("inspect future imported recovery readiness");
    }

    #[test]
    fn idle_checkpoint_readiness_accepts_failed_retry_metadata_before_completion() {
        let db = rotated_idle_checkpoint_db();
        let (run_id, task_id) = reserve_unpublished_idle_checkpoint(&db);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_extraction_tasks
                    SET task_kind = 'corrupted-idle-checkpoint-kind'
                  WHERE id = ?1 AND run_id = ?2",
                params![task_id, run_id],
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("corrupt idle task kind to exercise retry metadata");

        let first_error = run_incremental_freshness_cycle(&db)
            .expect_err("the first malformed idle retry must fail closed");
        assert!(first_error
            .to_string()
            .contains("NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_TASK_KIND_INVALID"));
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_extraction_tasks
                    SET task_kind = ?1
                  WHERE id = ?2 AND run_id = ?3",
                params![TASK_KIND, task_id, run_id],
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("restore canonical idle task kind before retry");

        let second = run_incremental_freshness_cycle(&db)
            .expect("a corrected idle retry must complete the same Run");
        assert!(matches!(
            second,
            IncrementalFreshnessCycleOutcome::Processed(_)
        ));
        db.with_conn_mut(|conn| {
            let mut rows = conn.prepare(
                "SELECT attempt_number, status, completed_at, failure_code,
                        retry_disposition, policy_version, next_attempt_at
                   FROM narrative_extraction_attempts
                  WHERE task_id = ?1
                  ORDER BY attempt_number",
            )?;
            let attempts = rows
                .query_map([task_id.as_str()], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, Option<String>>(4)?,
                        row.get::<_, Option<String>>(5)?,
                        row.get::<_, Option<String>>(6)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(attempts.len(), 3);
            assert_eq!(attempts[0].0, 1);
            assert_eq!(attempts[1].0, 2);
            assert_eq!(attempts[2].0, 3);
            for failed in &attempts[..2] {
                assert_eq!(failed.1, "failed");
                assert!(failed.2.contains('T') && failed.2.ends_with('Z'));
                assert!(failed
                    .3
                    .as_deref()
                    .is_some_and(|value| value.starts_with("NEX_")));
                assert_eq!(failed.4.as_deref(), Some("retryable"));
                assert_eq!(failed.5.as_deref(), Some("v1"));
                assert!(failed
                    .6
                    .as_deref()
                    .is_some_and(|value| value.contains('T') && value.ends_with('Z')));
            }
            assert_eq!(attempts[2].1, "completed");
            assert!(attempts[2].2.contains('T') && attempts[2].2.ends_with('Z'));
            assert_eq!(attempts[2].3, None);
            assert_eq!(attempts[2].4, None);
            assert_eq!(attempts[2].5, None);
            assert_eq!(attempts[2].6, None);
            drop(rows);
            let readiness = inspect_project_cutover_readiness(conn, PROJECT_ID)?;
            assert_eq!(
                readiness.incremental_runtime.reasons,
                vec!["incremental-freshness-scheduler-liveness-evidence-unavailable"]
            );
            Ok::<_, anyhow::Error>(())
        })
        .expect("inspect failed-retry idle readiness topology");
    }

    #[test]
    fn future_imported_idle_checkpoint_retry_repair_has_monotonic_failed_attempts_and_readiness() {
        let db = rotated_idle_checkpoint_db();
        seed_future_imported_run_lifecycle(&db);
        let (run_id, task_id) = reserve_unpublished_idle_checkpoint(&db);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_extraction_tasks
                    SET task_kind = 'corrupted-idle-checkpoint-kind'
                  WHERE id = ?1 AND run_id = ?2",
                params![task_id, run_id],
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("corrupt future imported idle task kind");

        let first_error = run_incremental_freshness_cycle(&db)
            .expect_err("future imported malformed idle retry must fail closed");
        assert!(first_error
            .to_string()
            .contains("NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_TASK_KIND_INVALID"));
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_extraction_tasks
                    SET task_kind = ?1
                  WHERE id = ?2 AND run_id = ?3",
                params![TASK_KIND, task_id, run_id],
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("repair future imported idle task kind");

        assert!(matches!(
            run_incremental_freshness_cycle(&db)
                .expect("future imported malformed idle retry should repair to success"),
            IncrementalFreshnessCycleOutcome::Processed(_)
        ));

        db.with_conn_mut(|conn| {
            let mut rows = conn.prepare(
                "SELECT attempt_number, status, started_at, completed_at, next_attempt_at
                   FROM narrative_extraction_attempts
                  WHERE task_id = ?1
                  ORDER BY attempt_number",
            )?;
            let attempts = rows
                .query_map([task_id.as_str()], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, Option<String>>(4)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(attempts.len(), 3);
            for pair in attempts.windows(2) {
                assert!(
                    pair[0].3 <= pair[1].2,
                    "attempt timestamps must be monotonic: previous={:?}, next={:?}",
                    pair[0],
                    pair[1]
                );
            }
            for attempt in &attempts[..2] {
                let next_attempt_at = attempt
                    .4
                    .as_deref()
                    .expect("failed Attempt must have next_attempt_at");
                assert!(
                    attempt.2.as_str() <= attempt.3.as_str()
                        && attempt.3.as_str() <= next_attempt_at,
                    "failed Attempt timestamps must be monotonic: {attempt:?}"
                );
            }
            drop(rows);
            let readiness = inspect_project_cutover_readiness(conn, PROJECT_ID)?;
            assert_eq!(
                readiness.incremental_runtime.reasons,
                vec!["incremental-freshness-scheduler-liveness-evidence-unavailable"]
            );
            Ok::<_, anyhow::Error>(())
        })
        .expect("inspect future imported retry timestamps and readiness");
    }

    #[test]
    fn corrupted_idle_task_kind_at_retry_limit_terminalizes_without_fourth_attempt() {
        let db = rotated_idle_checkpoint_db();
        let (run_id, task_id) = reserve_unpublished_idle_checkpoint(&db);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_extraction_tasks
                    SET task_kind = 'corrupted-idle-checkpoint-kind', attempt_count = ?1
                  WHERE id = ?2 AND run_id = ?3",
                params![MAX_ATTEMPTS_PER_BATCH, task_id, run_id],
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("corrupt idle task kind at retry limit");

        let outcome = run_incremental_freshness_cycle(&db)
            .expect("an exhausted corrupted idle reservation must terminalize safely");
        assert_eq!(outcome, IncrementalFreshnessCycleOutcome::Idle);
        db.with_conn(|conn| {
            let (task_status, run_status, terminal_reason, attempts): (
                String,
                String,
                Option<String>,
                i64,
            ) = conn.query_row(
                "SELECT task.status, run.status, run.terminal_reason_code,
                        (SELECT COUNT(*) FROM narrative_extraction_attempts
                          WHERE task_id = task.id)
                   FROM narrative_extraction_tasks task
                   JOIN narrative_extraction_runs run ON run.id = task.run_id
                  WHERE task.id = ?1 AND run.id = ?2",
                params![task_id, run_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?;
            assert_eq!(task_status, "failed");
            assert_eq!(run_status, "failed");
            assert_eq!(
                terminal_reason.as_deref(),
                Some("NEX_INCREMENTAL_FRESHNESS_RETRY_EXHAUSTED")
            );
            assert_eq!(attempts, 1, "recovery must not claim a fourth Attempt");
            Ok::<_, anyhow::Error>(())
        })
        .expect("inspect exhausted corrupted idle reservation");
    }

    #[test]
    fn future_imported_idle_checkpoint_exhaustion_has_no_fourth_attempt_and_monotonic_lifecycle() {
        let db = rotated_idle_checkpoint_db();
        seed_future_imported_run_lifecycle(&db);
        let (run_id, task_id) = reserve_unpublished_idle_checkpoint(&db);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_extraction_tasks
                    SET task_kind = 'corrupted-idle-checkpoint-kind', attempt_count = ?1
                  WHERE id = ?2 AND run_id = ?3",
                params![MAX_ATTEMPTS_PER_BATCH, task_id, run_id],
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("corrupt future imported idle task at retry limit");

        assert_eq!(
            run_incremental_freshness_cycle(&db)
                .expect("future imported exhausted idle checkpoint should terminalize"),
            IncrementalFreshnessCycleOutcome::Idle
        );
        db.with_conn(|conn| {
            let (
                run_created_at,
                run_started_at,
                run_completed_at,
                task_created_at,
                task_started_at,
                task_completed_at,
                attempt_count,
                attempts,
            ): (String, String, String, String, String, String, i64, i64) = conn.query_row(
                "SELECT run.created_at, run.started_at, run.completed_at,
                        task.created_at, task.started_at, task.completed_at,
                        task.attempt_count,
                        (SELECT COUNT(*) FROM narrative_extraction_attempts
                          WHERE task_id = task.id)
                   FROM narrative_extraction_tasks task
                   JOIN narrative_extraction_runs run ON run.id = task.run_id
                  WHERE task.id = ?1 AND run.id = ?2",
                params![task_id, run_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                    ))
                },
            )?;
            let (attempt_started_at, attempt_completed_at): (String, String) = conn.query_row(
                "SELECT started_at, completed_at
                   FROM narrative_extraction_attempts
                  WHERE task_id = ?1
                  ORDER BY attempt_number",
                [task_id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            let timestamps = [
                run_created_at,
                run_started_at,
                task_created_at,
                task_started_at,
                attempt_started_at,
                attempt_completed_at,
                task_completed_at,
                run_completed_at,
            ];
            for pair in timestamps.windows(2) {
                assert!(
                    pair[0] <= pair[1],
                    "future imported lifecycle timestamps must be nondecreasing: {pair:?}"
                );
            }
            assert_eq!(attempt_count, MAX_ATTEMPTS_PER_BATCH);
            assert_eq!(attempts, 1, "exhaustion must not claim a fourth Attempt");
            Ok::<_, anyhow::Error>(())
        })
        .expect("inspect future imported exhaustion lifecycle");
    }

    #[test]
    fn malformed_idle_checkpoint_tag_requeues_and_terminalizes_without_feed_surfaces() {
        let db = rotated_idle_checkpoint_db();
        let (run_id, task_id) = reserve_unpublished_idle_checkpoint(&db);
        db.with_conn(|conn| {
            let mut input: Value = conn
                .query_row(
                    "SELECT input_json FROM narrative_extraction_tasks WHERE id = ?1",
                    [task_id.as_str()],
                    |row| row.get::<_, String>(0),
                )
                .and_then(|json| {
                    serde_json::from_str(&json)
                        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))
                })?;
            input["kind"] = json!("incremental-freshness-batch");
            conn.execute(
                "UPDATE narrative_extraction_tasks SET input_json = ?1 WHERE id = ?2",
                params![serde_json::to_string(&input)?, task_id],
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("corrupt idle checkpoint tag");

        // The crashed claim already consumed the first Attempt. Two
        // malformed retries therefore reach the configured terminal limit.
        for attempt in 1..=(MAX_ATTEMPTS_PER_BATCH - 1) {
            let error = run_incremental_freshness_cycle(&db)
                .expect_err("malformed checkpoint tag must fail closed");
            assert!(
                error
                    .to_string()
                    .contains("NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_INPUT_INVALID"),
                "unexpected attempt {attempt} error: {error:#}"
            );
            if attempt < MAX_ATTEMPTS_PER_BATCH - 1 {
                db.with_conn(|conn| {
                    let status: String = conn.query_row(
                        "SELECT status FROM narrative_extraction_tasks WHERE id = ?1",
                        [task_id.as_str()],
                        |row| row.get(0),
                    )?;
                    assert_eq!(status, "queued");
                    Ok::<_, anyhow::Error>(())
                })
                .expect("retryable malformed checkpoint should be queued");
            }
        }

        db.with_conn(|conn| {
            let (task_status, run_status, change_sets): (String, String, i64) = conn.query_row(
                "SELECT task.status, run.status,
                        (SELECT COUNT(*) FROM narrative_change_sets WHERE project_id = ?1)
                   FROM narrative_extraction_tasks task
                   JOIN narrative_extraction_runs run ON run.id = task.run_id
                  WHERE task.id = ?2 AND run.id = ?3",
                params![PROJECT_ID, task_id, run_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?;
            assert_eq!(task_status, "failed");
            assert_eq!(run_status, "failed");
            assert_eq!(change_sets, 0);
            Ok::<_, anyhow::Error>(())
        })
        .expect("inspect terminal malformed checkpoint");
        assert_eq!(
            run_incremental_freshness_cycle(&db).expect("terminal checkpoint wake"),
            IncrementalFreshnessCycleOutcome::Idle
        );
    }

    #[test]
    fn malformed_idle_checkpoint_digest_requeues_without_bypassing_validation() {
        let db = rotated_idle_checkpoint_db();
        let (_run_id, task_id) = reserve_unpublished_idle_checkpoint(&db);
        db.with_conn(|conn| {
            let mut input: Value = conn
                .query_row(
                    "SELECT input_json FROM narrative_extraction_tasks WHERE id = ?1",
                    [task_id.as_str()],
                    |row| row.get::<_, String>(0),
                )
                .and_then(|json| {
                    serde_json::from_str(&json)
                        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))
                })?;
            input["inputDigest"] = json!(format!("sha256:{}", "0".repeat(64)));
            conn.execute(
                "UPDATE narrative_extraction_tasks SET input_json = ?1 WHERE id = ?2",
                params![serde_json::to_string(&input)?, task_id],
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("corrupt idle checkpoint digest");

        let error = run_incremental_freshness_cycle(&db)
            .expect_err("malformed checkpoint digest must fail closed");
        assert!(error
            .to_string()
            .contains("NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_INPUT_INVALID"));
        db.with_conn(|conn| {
            let status: String = conn.query_row(
                "SELECT status FROM narrative_extraction_tasks WHERE id = ?1",
                [task_id.as_str()],
                |row| row.get(0),
            )?;
            assert_eq!(status, "queued");
            Ok::<_, anyhow::Error>(())
        })
        .expect("malformed digest should use the ordinary retry disposition");
    }

    #[test]
    fn idle_checkpoint_run_metadata_is_bound_to_task_digest_and_work_key() {
        for mutation in [
            "spec-kind",
            "spec-input-digest",
            "spec-extra",
            "spec-digest",
            "work-key",
        ] {
            let db = rotated_idle_checkpoint_db();
            let (run_id, task_id) = reserve_unpublished_idle_checkpoint(&db);
            db.with_conn(|conn| {
                let (input_json, spec_json): (String, String) = conn.query_row(
                    "SELECT task.input_json, run.spec_json
                       FROM narrative_extraction_tasks task
                       JOIN narrative_extraction_runs run ON run.id = task.run_id
                      WHERE task.id = ?1 AND run.id = ?2",
                    params![task_id, run_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                let input: Value = serde_json::from_str(&input_json)?;
                let input_digest = input["inputDigest"]
                    .as_str()
                    .ok_or_else(|| anyhow::anyhow!("fixture input digest missing"))?;
                match mutation {
                    "spec-kind" => {
                        let mut spec: Value = serde_json::from_str(&spec_json)?;
                        spec["kind"] = json!("incremental-freshness-batch@1");
                        conn.execute(
                            "UPDATE narrative_extraction_runs SET spec_json = ?1 WHERE id = ?2",
                            params![serde_json::to_string(&spec)?, run_id],
                        )?;
                    }
                    "spec-input-digest" => {
                        let mut spec: Value = serde_json::from_str(&spec_json)?;
                        spec["inputDigest"] = json!(format!("sha256:{}", "1".repeat(64)));
                        conn.execute(
                            "UPDATE narrative_extraction_runs SET spec_json = ?1 WHERE id = ?2",
                            params![serde_json::to_string(&spec)?, run_id],
                        )?;
                    }
                    "spec-extra" => {
                        let mut spec: Value = serde_json::from_str(&spec_json)?;
                        spec["unexpected"] = json!(true);
                        let recalculated_digest = idle_checkpoint_digest(&spec);
                        conn.execute(
                            "UPDATE narrative_extraction_runs
                                SET spec_json = ?1, spec_digest = ?2
                              WHERE id = ?3",
                            params![serde_json::to_string(&spec)?, recalculated_digest, run_id],
                        )?;
                    }
                    "spec-digest" => {
                        conn.execute(
                            "UPDATE narrative_extraction_runs SET spec_digest = ?1 WHERE id = ?2",
                            params![format!("sha256:{}", "2".repeat(64)), run_id],
                        )?;
                    }
                    "work-key" => {
                        conn.execute(
                            "UPDATE narrative_extraction_runs
                                SET work_key = ?1
                              WHERE id = ?2",
                            params![
                                format!(
                                    "incremental-freshness:epoch-c2-1-idle-e1:1:1:{}",
                                    "3".repeat(64)
                                ),
                                run_id
                            ],
                        )?;
                    }
                    _ => unreachable!("test mutation is exhaustive"),
                }
                assert!(!input_digest.is_empty());
                Ok::<_, anyhow::Error>(())
            })
            .expect("corrupt idle checkpoint Run metadata");

            let error = run_incremental_freshness_cycle(&db)
                .expect_err("Run metadata corruption must fail closed");
            assert!(
                error
                    .to_string()
                    .contains("NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_SPEC_INVALID"),
                "mutation {mutation} returned unexpected error: {error:#}"
            );
            db.with_conn(|conn| {
                let status: String = conn.query_row(
                    "SELECT status FROM narrative_extraction_tasks WHERE id = ?1",
                    [task_id.as_str()],
                    |row| row.get(0),
                )?;
                assert_eq!(status, "queued", "mutation {mutation} should be retryable");
                let change_sets: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM narrative_change_sets WHERE project_id = ?1",
                    [PROJECT_ID],
                    |row| row.get(0),
                )?;
                assert_eq!(change_sets, 0);
                Ok::<_, anyhow::Error>(())
            })
            .expect("inspect metadata-corruption retry");
        }
    }

    #[test]
    fn malformed_current_epoch_freshness_run_blocks_idle_checkpoint() {
        for status in ["failed", "cancelled", "pending"] {
            let db = rotated_idle_checkpoint_db();
            db.with_conn(|conn| {
                seed_completed_incremental_run(
                    conn,
                    "incremental-e1-malformed-run",
                    "epoch-c2-1-idle-e1",
                    "2026-08-19T00:00:12.000Z",
                )?;
                conn.execute(
                    "UPDATE narrative_extraction_runs
                        SET consumer_id = NULL, status = ?1,
                            terminal_reason_code = NULL
                      WHERE id = 'incremental-e1-malformed-run'",
                    [status],
                )?;
                Ok::<_, anyhow::Error>(())
            })
            .expect("seed malformed current-Epoch run");
            assert_eq!(
                run_incremental_freshness_cycle(&db)
                    .expect("malformed current-Epoch run should suppress minting"),
                IncrementalFreshnessCycleOutcome::Idle,
                "status {status} must block an idle checkpoint"
            );
            db.with_conn(|conn| {
                let count: i64 = conn.query_row(
                    "SELECT COUNT(*)
                       FROM narrative_extraction_runs
                      WHERE project_id = ?1 AND semantic_epoch_id = 'epoch-c2-1-idle-e1'",
                    [PROJECT_ID],
                    |row| row.get(0),
                )?;
                assert_eq!(count, 1);
                Ok::<_, anyhow::Error>(())
            })
            .expect("inspect suppressed malformed current-Epoch run");
        }
    }

    fn empty_epoch_db() -> Database {
        let db = current_schema_memory().expect("current-schema fixture");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title) VALUES ('project-empty', 'Empty')",
                [],
            )?;
            conn.execute(
                "INSERT INTO narrative_semantic_epochs
                    (id, project_id, epoch_number, reason, created_at)
                 VALUES ('epoch-empty', 'project-empty', 0, 'initial',
                         '2026-08-19T00:00:00.000Z')",
                [],
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("seed empty current Epoch");
        db
    }

    #[test]
    fn idle_current_epoch_checkpoint_allows_absent_cursor_only_at_feed_head_zero() {
        let db = empty_epoch_db();
        let first = run_incremental_freshness_cycle(&db).expect("head-zero checkpoint cycle");
        let IncrementalFreshnessCycleOutcome::Processed(summary) = first else {
            panic!("an empty Feed with no cursor requires one durable checkpoint");
        };
        assert_eq!(summary.project_id, "project-empty");
        assert_eq!(summary.from_sequence_exclusive, 0);
        assert_eq!(summary.through_sequence_inclusive, 0);
        assert_eq!(summary.affected_edge_count, 0);
        assert_eq!(summary.affected_consumer_count, 0);
        assert_eq!(
            run_incremental_freshness_cycle(&db).expect("head-zero second wake"),
            IncrementalFreshnessCycleOutcome::Idle
        );
        db.with_conn(|conn| {
            let (runs, acknowledged, change_sets): (i64, i64, i64) = conn.query_row(
                "SELECT
                    (SELECT COUNT(*) FROM narrative_extraction_runs
                      WHERE project_id = 'project-empty'
                        AND run_kind = 'freshness-evaluation'),
                    (SELECT acknowledged_through_sequence
                       FROM narrative_change_cursors
                      WHERE project_id = 'project-empty'
                        AND consumer_id = ?1),
                    (SELECT COUNT(*) FROM narrative_change_sets
                      WHERE project_id = 'project-empty')",
                [CURSOR_CONSUMER_ID],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?;
            assert_eq!((runs, acknowledged, change_sets), (1, 0, 0));
            Ok::<_, anyhow::Error>(())
        })
        .expect("inspect head-zero checkpoint");
    }

    #[test]
    fn idle_checkpoint_processes_one_empty_project_per_wake_in_id_order() {
        let db = current_schema_memory().expect("current-schema fixture");
        db.with_conn(|conn| {
            for (project_id, epoch_id) in [
                ("project-idle-a", "epoch-idle-a"),
                ("project-idle-b", "epoch-idle-b"),
            ] {
                conn.execute(
                    "INSERT INTO projects (id, title) VALUES (?1, 'Idle project')",
                    [project_id],
                )?;
                conn.execute(
                    "INSERT INTO narrative_semantic_epochs
                        (id, project_id, epoch_number, reason, created_at)
                     VALUES (?1, ?2, 0, 'initial', '2026-08-19T00:00:00.000Z')",
                    params![epoch_id, project_id],
                )?;
            }
            Ok::<_, anyhow::Error>(())
        })
        .expect("seed two empty current Epochs");

        let first = run_incremental_freshness_cycle(&db).expect("first bounded wake");
        let IncrementalFreshnessCycleOutcome::Processed(first) = first else {
            panic!("first empty project must receive the checkpoint");
        };
        assert_eq!(first.project_id, "project-idle-a");
        let second = run_incremental_freshness_cycle(&db).expect("second bounded wake");
        let IncrementalFreshnessCycleOutcome::Processed(second) = second else {
            panic!("second empty project must receive the checkpoint on the next wake");
        };
        assert_eq!(second.project_id, "project-idle-b");
        assert_eq!(
            run_incremental_freshness_cycle(&db).expect("third bounded wake"),
            IncrementalFreshnessCycleOutcome::Idle
        );
        db.with_conn(|conn| {
            let count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM narrative_extraction_runs
                  WHERE run_kind = 'freshness-evaluation'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(count, 2, "one checkpoint per project, no same-wake churn");
            Ok::<_, anyhow::Error>(())
        })
        .expect("inspect bounded multi-project wake");
    }

    #[test]
    fn idle_checkpoint_suppresses_missing_epoch_and_unclean_cursor_candidates() {
        let missing_epoch = current_schema_memory().expect("current-schema fixture");
        missing_epoch
            .with_conn(|conn| {
                conn.execute(
                    "INSERT INTO projects (id, title) VALUES ('project-no-epoch', 'No epoch')",
                    [],
                )?;
                Ok::<_, anyhow::Error>(())
            })
            .expect("seed project without an Epoch");
        assert_eq!(
            run_incremental_freshness_cycle(&missing_epoch).expect("missing epoch wake"),
            IncrementalFreshnessCycleOutcome::Idle
        );

        for mutation in [
            "missing",
            "ack-mismatch",
            "error",
            "reservation",
            "lease",
            "epoch",
        ] {
            let db = rotated_idle_checkpoint_db();
            db.with_conn(|conn| {
                if mutation == "missing" {
                    conn.execute(
                        "DELETE FROM narrative_change_cursors
                          WHERE project_id = ?1 AND consumer_id = ?2",
                        params![PROJECT_ID, CURSOR_CONSUMER_ID],
                    )?;
                    return Ok::<_, anyhow::Error>(());
                }
                conn.execute(
                    "UPDATE narrative_change_cursors
                        SET acknowledged_through_sequence = 1,
                            lease_owner = NULL, lease_expires_at = NULL,
                            last_error = NULL, reserved_through_sequence = NULL,
                            active_run_id = NULL, semantic_epoch_id = NULL
                      WHERE project_id = ?1 AND consumer_id = ?2",
                    params![PROJECT_ID, CURSOR_CONSUMER_ID],
                )?;
                match mutation {
                    "ack-mismatch" => conn.execute(
                        "UPDATE narrative_change_cursors
                            SET acknowledged_through_sequence = 0
                          WHERE project_id = ?1 AND consumer_id = ?2",
                        params![PROJECT_ID, CURSOR_CONSUMER_ID],
                    )?,
                    "error" => conn.execute(
                        "UPDATE narrative_change_cursors SET last_error = 'cursor failure'
                          WHERE project_id = ?1 AND consumer_id = ?2",
                        params![PROJECT_ID, CURSOR_CONSUMER_ID],
                    )?,
                    "reservation" => conn.execute(
                        "UPDATE narrative_change_cursors
                            SET reserved_through_sequence = 1,
                                active_run_id = 'incremental-e0-completed',
                                semantic_epoch_id = 'epoch-c2-1-idle-e1'
                          WHERE project_id = ?1 AND consumer_id = ?2",
                        params![PROJECT_ID, CURSOR_CONSUMER_ID],
                    )?,
                    "lease" => conn.execute(
                        "UPDATE narrative_change_cursors SET lease_owner = 'stale-owner'
                          WHERE project_id = ?1 AND consumer_id = ?2",
                        params![PROJECT_ID, CURSOR_CONSUMER_ID],
                    )?,
                    "epoch" => conn.execute(
                        "UPDATE narrative_change_cursors SET semantic_epoch_id = ?3
                          WHERE project_id = ?1 AND consumer_id = ?2",
                        params![PROJECT_ID, CURSOR_CONSUMER_ID, EPOCH_ID],
                    )?,
                    _ => unreachable!("test mutation is exhaustive"),
                };
                Ok::<_, anyhow::Error>(())
            })
            .expect("seed unclean cursor");
            let outcome = run_incremental_freshness_cycle(&db).expect("unclean cursor wake");
            if matches!(mutation, "missing" | "ack-mismatch") {
                let IncrementalFreshnessCycleOutcome::Processed(summary) = outcome else {
                    panic!("a missing/behind cursor with Feed work must process real Feed work");
                };
                assert_eq!(summary.from_sequence_exclusive, 0);
                assert_eq!(summary.through_sequence_inclusive, 1);
                db.with_conn(|conn| {
                    let idle_runs: i64 = conn.query_row(
                        "SELECT COUNT(*)
                           FROM narrative_extraction_runs
                          WHERE project_id = ?1 AND semantic_epoch_id = 'epoch-c2-1-idle-e1'
                            AND work_key LIKE 'incremental-freshness:%:1:1:%'",
                        [PROJECT_ID],
                        |row| row.get(0),
                    )?;
                    assert_eq!(idle_runs, 0);
                    Ok::<_, anyhow::Error>(())
                })
                .expect("inspect ack-mismatch non-idle processing");
            } else {
                assert_eq!(
                    outcome,
                    IncrementalFreshnessCycleOutcome::Idle,
                    "cursor mutation {mutation} must not mint a checkpoint"
                );
            }
        }
    }

    #[test]
    fn idle_checkpoint_publish_rejects_epoch_rotation_and_feed_advance() {
        for mutation in ["epoch", "feed"] {
            let db = rotated_idle_checkpoint_db();
            let batch = reserve_claimed_idle_checkpoint(&db);
            db.with_conn(|conn| {
                match mutation {
                    "epoch" => {
                        conn.execute(
                            "INSERT INTO narrative_semantic_epochs
                                (id, project_id, epoch_number, reason, created_at)
                             VALUES ('epoch-c2-1-idle-e2', ?1, 2, 'restore',
                                     '2026-08-19T00:00:20.000Z')",
                            [PROJECT_ID],
                        )?;
                    }
                    "feed" => {
                        conn.execute(
                            "UPDATE narrative_change_events
                                SET canonical_sequence = 2
                              WHERE id = 'event-phase-cas' AND project_id = ?1",
                            [PROJECT_ID],
                        )?;
                    }
                    _ => unreachable!("test mutation is exhaustive"),
                }
                Ok::<_, anyhow::Error>(())
            })
            .expect("mutate idle checkpoint publish authority");
            let error = db
                .with_conn_mut(|conn| {
                    with_immediate_transaction(conn, |conn| {
                        publish_batch_in_tx(conn, &batch, &EvaluationPlan::empty())
                    })
                })
                .expect_err("stale idle checkpoint must not publish");
            assert!(
                error
                    .to_string()
                    .contains("NEX_PUBLISH_RUNTIME_STALE_RESERVATION")
                    || error
                        .to_string()
                        .contains("NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_STALE"),
                "mutation {mutation} returned unexpected stale error: {error:#}"
            );
            db.with_conn(|conn| {
                let change_sets: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM narrative_change_sets WHERE project_id = ?1",
                    [PROJECT_ID],
                    |row| row.get(0),
                )?;
                assert_eq!(change_sets, 0);
                Ok::<_, anyhow::Error>(())
            })
            .expect("inspect stale idle checkpoint publication");
        }
    }

    #[test]
    fn idle_checkpoint_epoch_rotation_requeues_and_next_cycle_finishes() {
        let db = rotated_idle_checkpoint_db();
        // As in the product, the rotation commits together with a Feed event.
        let _race = arm_restore_epoch_rotation(&db, true);
        let error =
            run_incremental_freshness_cycle(&db).expect_err("stale idle checkpoint requeues");
        let requeued = error
            .downcast_ref::<IncrementalFreshnessCycleRequeued>()
            .unwrap_or_else(|| panic!("{error:#}"));
        let old_run = requeued.run_id().to_owned();
        let head = db
            .with_conn(|conn| current_feed_head(conn, PROJECT_ID))
            .expect("feed head");
        let next = run_incremental_freshness_cycle(&db).expect("next cycle is not blocked");
        let IncrementalFreshnessCycleOutcome::Processed(summary) = next else {
            panic!("the Feed after the rotation must be processed: {next:?}");
        };
        assert_ne!(summary.run_id, old_run);
        assert_eq!(freshness_cursor(&db), (head, None));
    }

    /// The Freshness Attempts and Tasks still `running`, as (attempts, tasks).
    fn running_freshness_rows(db: &Database) -> (i64, i64) {
        db.with_conn(|conn| {
            Ok((
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_extraction_attempts WHERE status = 'running'",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_extraction_tasks WHERE status = 'running'",
                    [],
                    |row| row.get(0),
                )?,
            ))
        })
        .expect("running Freshness Attempts and Tasks")
    }

    fn cursor_last_error(db: &Database) -> Option<String> {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT last_error FROM narrative_change_cursors
                  WHERE project_id = ?1 AND consumer_id = ?2",
                params![PROJECT_ID, CURSOR_CONSUMER_ID],
                |row| row.get(0),
            )?)
        })
        .expect("cursor last_error")
    }

    /// The durable Freshness rows that a refused or yielded cycle must leave
    /// exactly as they were.
    fn durable_freshness_state(db: &Database) -> Vec<String> {
        db.with_conn(|conn| {
            let mut rows = Vec::new();
            for sql in [
                "SELECT 'run|' || id || '|' || status || '|' || COALESCE(terminal_reason_code, '')
                   FROM narrative_extraction_runs ORDER BY id",
                "SELECT 'task|' || id || '|' || status || '|' || attempt_count || '|'
                        || COALESCE(lease_owner, '') || '|' || COALESCE(lease_expires_at, '')
                   FROM narrative_extraction_tasks ORDER BY id",
                "SELECT 'attempt|' || id || '|' || status || '|' || COALESCE(failure_code, '')
                   FROM narrative_extraction_attempts ORDER BY id",
                "SELECT 'cursor|' || project_id || '|' || acknowledged_through_sequence || '|'
                        || COALESCE(reserved_through_sequence, '') || '|'
                        || COALESCE(active_run_id, '') || '|' || COALESCE(lease_owner, '') || '|'
                        || COALESCE(last_error, '')
                   FROM narrative_change_cursors ORDER BY project_id",
            ] {
                let mut statement = conn.prepare(sql)?;
                let mapped = statement.query_map([], |row| row.get::<_, String>(0))?;
                for row in mapped {
                    rows.push(row?);
                }
            }
            Ok::<_, anyhow::Error>(rows)
        })
        .expect("durable Freshness state")
    }

    /// A refused publication or resume that is neither the typed requeue nor
    /// the typed contended close: the plain idle STALE error, as before.
    fn assert_plain_idle_stale(error: &anyhow::Error) {
        assert!(
            error
                .downcast_ref::<IncrementalFreshnessCycleRequeued>()
                .is_none(),
            "a stale idle checkpoint is not a requeue here: {error:#}"
        );
        assert!(
            error
                .downcast_ref::<IncrementalFreshnessCycleContended>()
                .is_none(),
            "a stale idle checkpoint is not a contended close here: {error:#}"
        );
        assert!(
            error
                .to_string()
                .contains("NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_STALE"),
            "the STALE message is kept: {error:#}"
        );
    }

    /// Removes the copied database files when the test ends, also on a panic.
    struct TempDatabaseFiles(std::path::PathBuf);

    impl Drop for TempDatabaseFiles {
        fn drop(&mut self) {
            remove_database_files(&self.0);
        }
    }

    fn copy_database_to_file(source: &Database, path: &std::path::Path) {
        source
            .with_conn(|source| {
                let mut target = rusqlite::Connection::open(path)?;
                let backup = rusqlite::backup::Backup::new(source, &mut target)?;
                anyhow::ensure!(
                    matches!(backup.step(-1)?, rusqlite::backup::StepResult::Done),
                    "copy of the idle checkpoint fixture did not complete"
                );
                Ok(())
            })
            .expect("copy the idle checkpoint fixture to a file");
    }

    fn remove_database_files(path: &std::path::Path) {
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let mut name = path.as_os_str().to_owned();
            name.push(suffix);
            let _ = std::fs::remove_file(name);
        }
    }

    #[test]
    fn idle_checkpoint_feed_advance_requeues_then_the_next_cycle_resumes_as_a_normal_batch() {
        let db = rotated_idle_checkpoint_db();
        let _race = arm_scene_publish_race_with_feed_write(&db);
        let error = run_incremental_freshness_cycle(&db)
            .expect_err("a Feed write during the idle checkpoint publication never commits");
        let requeued = error
            .downcast_ref::<IncrementalFreshnessCycleRequeued>()
            .unwrap_or_else(|| {
                panic!("the idle publication race must be the typed requeue: {error:#}")
            });
        assert_eq!(requeued.through_sequence_inclusive(), 1);
        let old_run = requeued.run_id().to_owned();
        assert_eq!(
            latest_attempt(&db),
            (
                "failed".to_owned(),
                Some("NEX_INCREMENTAL_FRESHNESS_RETRYABLE".to_owned()),
                Some("retryable".to_owned()),
            ),
            "the requeue is durable before the typed result is returned"
        );
        assert_eq!(freshness_cursor(&db), (1, Some(old_run.clone())));

        let outcome =
            run_incremental_freshness_cycle(&db).expect("the next cycle resumes the range");
        let IncrementalFreshnessCycleOutcome::Processed(summary) = outcome else {
            panic!("the next cycle must publish the Feed range after the checkpoint: {outcome:?}");
        };
        assert_ne!(summary.run_id, old_run);
        assert_eq!(summary.from_sequence_exclusive, 1);
        assert_eq!(summary.through_sequence_inclusive, 2);
        assert_eq!(freshness_cursor(&db), (2, None));
        assert_eq!(cursor_last_error(&db), None);
        assert_eq!(running_freshness_rows(&db), (0, 0));
        let runs = freshness_runs(&db);
        assert!(
            runs.contains(&(
                "failed".to_owned(),
                Some("NEX_INCREMENTAL_FRESHNESS_PUBLISH_CONTENDED".to_owned()),
            )),
            "the checkpoint's Run is closed as a contended failure: {runs:?}"
        );
    }

    #[test]
    fn idle_checkpoint_stuck_by_a_feed_advance_resumes_after_reopening_the_file() {
        let source = rotated_idle_checkpoint_db();
        let path =
            std::env::temp_dir().join(format!("freshness-idle-reopen-{}.db", uuid::Uuid::new_v4()));
        let _files = TempDatabaseFiles(path.clone());
        copy_database_to_file(&source, &path);
        drop(source);

        let db = Database::new(&path).expect("open the copied idle checkpoint database");
        {
            let _race = arm_scene_publish_race_with_feed_write(&db);
            // The first publication loses the race; what it returns is not
            // this test's concern. What it leaves durable is.
            let _first = run_incremental_freshness_cycle(&db)
                .expect_err("the first publication races the Feed write");
        }
        assert!(
            freshness_cursor(&db).1.is_some(),
            "the checkpoint reservation is left for the next cycle"
        );
        drop(db);

        let reopened = Database::new(&path).expect("reopen the same database file");
        let outcome = run_incremental_freshness_cycle(&reopened)
            .expect("the reopened database resumes the Feed range");
        let IncrementalFreshnessCycleOutcome::Processed(summary) = outcome else {
            panic!("the reopened database must publish the Feed range: {outcome:?}");
        };
        assert_eq!(summary.through_sequence_inclusive, 2);
        assert_eq!(freshness_cursor(&reopened), (2, None));
        drop(reopened);
    }

    #[test]
    fn idle_checkpoint_feed_advance_on_the_last_attempt_closes_the_run_and_returns_the_range() {
        let db = rotated_idle_checkpoint_db();
        // The checkpoint's worker dies after the claim. Its retry budget is one
        // Attempt short of the last, so the next claim is the last Attempt.
        let (run_id, task_id) = reserve_unpublished_idle_checkpoint(&db);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_extraction_tasks
                    SET attempt_count = ?1
                  WHERE id = ?2 AND run_id = ?3",
                params![MAX_ATTEMPTS_PER_BATCH - 1, task_id, run_id],
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("leave one Attempt before the last");

        let _race = arm_scene_publish_race_with_feed_write(&db);
        let error = run_incremental_freshness_cycle(&db)
            .expect_err("the last Attempt races the Feed write");
        assert!(
            error
                .downcast_ref::<IncrementalFreshnessCycleRequeued>()
                .is_none(),
            "the closed Run is never reported as a requeue: {error:#}"
        );
        let contended = error
            .downcast_ref::<IncrementalFreshnessCycleContended>()
            .unwrap_or_else(|| {
                panic!("the last Attempt must be the typed contended close: {error:#}")
            });
        assert_eq!(contended.through_sequence_inclusive(), 1);
        assert_eq!(contended.run_id(), run_id);
        assert_eq!(
            freshness_cursor(&db),
            (1, None),
            "the range is returned without an acknowledgement"
        );
        assert_eq!(
            freshness_runs(&db).last(),
            Some(&(
                "failed".to_owned(),
                Some("NEX_INCREMENTAL_FRESHNESS_PUBLISH_CONTENDED".to_owned()),
            )),
            "the Run is closed, not dead-lettered"
        );
        assert_eq!(running_freshness_rows(&db), (0, 0));

        let outcome = run_incremental_freshness_cycle(&db)
            .expect("the next cycle makes a new Run for the returned range");
        let IncrementalFreshnessCycleOutcome::Processed(summary) = outcome else {
            panic!("the next cycle must publish the returned range: {outcome:?}");
        };
        assert_ne!(summary.run_id, run_id);
        assert_eq!(summary.through_sequence_inclusive, 2);
        assert_eq!(freshness_cursor(&db), (2, None));
    }

    #[test]
    fn idle_checkpoint_resume_yields_to_a_live_worker_lease() {
        let db = rotated_idle_checkpoint_db();
        // A claim that has not expired: the lease rule of `claim_next_task`
        // says no other worker may take this Run over.
        let _held = reserve_claimed_idle_checkpoint(&db);
        db.with_conn(|conn| append_scene_feed_event(conn, 2))
            .expect("the Feed moves past the held checkpoint");
        let before = durable_freshness_state(&db);

        let outcome = run_incremental_freshness_cycle(&db)
            .expect("a live lease held by another worker is not an error");
        assert!(
            matches!(outcome, IncrementalFreshnessCycleOutcome::Idle),
            "the cycle yields to the live lease: {outcome:?}"
        );
        assert_eq!(
            durable_freshness_state(&db),
            before,
            "the held Run, its Task and its reservation are untouched"
        );
    }

    #[test]
    fn idle_checkpoint_stale_error_stays_for_a_backward_head_and_tampered_checkpoints() {
        // A head that moved backward is not a publication race: the plain STALE
        // error stays, and the next resume refuses the same reservation.
        {
            let db = rotated_idle_checkpoint_db();
            let hook_failure = std::sync::Arc::new(std::sync::Mutex::new(None::<String>));
            let recorded = std::sync::Arc::clone(&hook_failure);
            let _race = publish_race_for_test::arm(&db, move |db| {
                let moved = db.with_conn(|conn| {
                    // The schema keeps a canonical sequence above zero, so the
                    // head moves backward by removing the only Feed event.
                    conn.execute(
                        "DELETE FROM narrative_change_events
                          WHERE id = 'event-phase-cas' AND project_id = ?1",
                        [PROJECT_ID],
                    )?;
                    Ok::<_, anyhow::Error>(())
                });
                // A panic here would poison the cycle serializer, so the failure
                // is recorded and asserted after the cycles have run.
                if let Err(error) = moved {
                    let message = format!("{error:#}");
                    *recorded.lock().expect("record the hook failure") = Some(message);
                }
            });
            let error = run_incremental_freshness_cycle(&db)
                .expect_err("a head that moved backward never publishes");
            assert_plain_idle_stale(&error);
            let error = run_incremental_freshness_cycle(&db)
                .expect_err("the next resume keeps refusing the stale checkpoint");
            assert_plain_idle_stale(&error);
            assert_eq!(
                hook_failure
                    .lock()
                    .expect("read the hook failure")
                    .as_deref(),
                None,
                "the Feed head moves backward before publication"
            );
        }

        // A checkpoint whose task kind, input digest or Run metadata does not
        // match its own coordinates is never taken over: the STALE error stays
        // and the durable rows stay as they were.
        for mutation in ["task-kind", "input-digest", "run-metadata"] {
            let db = rotated_idle_checkpoint_db();
            let _held = reserve_claimed_idle_checkpoint(&db);
            db.with_conn(|conn| {
                match mutation {
                    "task-kind" => {
                        conn.execute(
                            "UPDATE narrative_extraction_tasks
                                SET task_kind = 'incremental-freshness-other'",
                            [],
                        )?;
                    }
                    "input-digest" => {
                        let input_json: String = conn.query_row(
                            "SELECT input_json FROM narrative_extraction_tasks",
                            [],
                            |row| row.get(0),
                        )?;
                        let mut input: Value = serde_json::from_str(&input_json)?;
                        input["inputDigest"] = Value::String(format!("sha256:{}", "0".repeat(64)));
                        conn.execute(
                            "UPDATE narrative_extraction_tasks SET input_json = ?1",
                            [serde_json::to_string(&input)?],
                        )?;
                    }
                    "run-metadata" => {
                        conn.execute(
                            "UPDATE narrative_extraction_runs
                                SET spec_digest = ?1
                              WHERE run_kind = 'freshness-evaluation'",
                            [format!("sha256:{}", "0".repeat(64))],
                        )?;
                    }
                    _ => unreachable!("test mutation is exhaustive"),
                }
                append_scene_feed_event(conn, 2)?;
                Ok::<_, anyhow::Error>(())
            })
            .expect("tamper the held idle checkpoint and move the Feed");
            let before = durable_freshness_state(&db);
            let error =
                run_incremental_freshness_cycle(&db).expect_err("a tampered checkpoint is refused");
            assert_plain_idle_stale(&error);
            assert_eq!(
                durable_freshness_state(&db),
                before,
                "mutation {mutation}: the refused resume leaves the rows as they were"
            );
        }
    }

    /// A checkpoint whose worker died after its claim, with a Feed write that
    /// landed while it was reserved. Its leases are expired, so the next wake
    /// takes it over through the normal recovery path.
    fn checkpoint_closed_by_a_feed_advance() -> Database {
        let db = rotated_idle_checkpoint_db();
        let _checkpoint = reserve_unpublished_idle_checkpoint(&db);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET version = version + 1
                  WHERE id = ?1 AND project_id = ?2",
                params![SCENE_ID, PROJECT_ID],
            )?;
            let head = current_feed_head(conn, PROJECT_ID)?;
            append_scene_feed_event(conn, head + 1)
        })
        .expect("a Feed write lands while the checkpoint is reserved");
        db
    }

    #[test]
    fn idle_checkpoint_closed_by_a_feed_advance_leaves_no_running_rows() {
        let db = checkpoint_closed_by_a_feed_advance();
        let outcome = run_incremental_freshness_cycle(&db)
            .expect("the expired checkpoint is closed and its Feed range is published");
        let IncrementalFreshnessCycleOutcome::Processed(summary) = outcome else {
            panic!("the next cycle must publish the Feed range: {outcome:?}");
        };
        assert_eq!(summary.from_sequence_exclusive, 1);
        assert_eq!(summary.through_sequence_inclusive, 2);
        assert_eq!(freshness_cursor(&db), (2, None));
        assert_eq!(cursor_last_error(&db), None);
        assert_eq!(running_freshness_rows(&db), (0, 0));
        let runs = freshness_runs(&db);
        assert!(
            runs.contains(&(
                "failed".to_owned(),
                Some("NEX_INCREMENTAL_FRESHNESS_PUBLISH_CONTENDED".to_owned()),
            )),
            "the reserved checkpoint's Run is closed as a contended failure: {runs:?}"
        );
        assert_eq!(runs.last(), Some(&("completed".to_owned(), None)));
    }

    #[test]
    fn idle_checkpoint_closed_by_a_feed_advance_leaves_the_epoch_readable() {
        use crate::narrative_extraction::c2z_preparation::{
            inspect_project_cutover_readiness, ReadinessState,
        };

        let db = checkpoint_closed_by_a_feed_advance();
        run_incremental_freshness_cycle(&db)
            .expect("the expired checkpoint is closed and its Feed range is published");
        let readiness = db
            .with_conn_mut(|conn| inspect_project_cutover_readiness(conn, PROJECT_ID))
            .expect("the current epoch readiness reads the closed Run");
        assert_ne!(
            readiness.incremental_runtime.state,
            ReadinessState::Blocked,
            "a closed checkpoint Run must not block the epoch: {:?}",
            readiness.incremental_runtime.reasons
        );
    }

    /// One checkpoint Attempt row: status, failure code, retry disposition,
    /// next_attempt_at, completed_at, error message and policy version.
    type AttemptRow = (
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    );

    fn checkpoint_attempt_rows(db: &Database, task_id: &str) -> Vec<AttemptRow> {
        db.with_conn(|conn| {
            let mut statement = conn.prepare(
                "SELECT status, failure_code, retry_disposition, next_attempt_at,
                        completed_at, error_message, policy_version
                   FROM narrative_extraction_attempts
                  WHERE task_id = ?1
                  ORDER BY rowid",
            )?;
            let rows = statement.query_map(params![task_id], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            })?;
            Ok::<_, anyhow::Error>(rows.collect::<rusqlite::Result<Vec<AttemptRow>>>()?)
        })
        .expect("Attempt rows of the checkpoint Task")
    }

    fn checkpoint_task_attempt_count(db: &Database, task_id: &str) -> i64 {
        db.with_conn(|conn| {
            Ok::<_, anyhow::Error>(conn.query_row(
                "SELECT attempt_count FROM narrative_extraction_tasks WHERE id = ?1",
                params![task_id],
                |row| row.get(0),
            )?)
        })
        .expect("attempt_count of the checkpoint Task")
    }

    fn expire_checkpoint_leases(db: &Database, run_id: &str, task_id: &str) {
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_extraction_tasks
                    SET lease_expires_at = '2000-01-01T00:00:00.000Z',
                        heartbeat_at = '2000-01-01T00:00:00.000Z'
                  WHERE id = ?1 AND run_id = ?2",
                params![task_id, run_id],
            )?;
            conn.execute(
                "UPDATE narrative_change_cursors
                    SET lease_expires_at = '2000-01-01T00:00:00.000Z'
                  WHERE project_id = ?1 AND consumer_id = ?2 AND active_run_id = ?3",
                params![PROJECT_ID, CURSOR_CONSUMER_ID, run_id],
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("expire the checkpoint leases as a crashed worker leaves them");
    }

    /// The checkpoint is claimed `MAX_ATTEMPTS_PER_BATCH` times through the real
    /// resume path, each worker lost to an expired lease, so the last claim is
    /// a running Attempt and the earlier ones are failed history. With
    /// `feed_write` the Feed head then moves past the checkpoint.
    fn exhausted_idle_checkpoint(db: &Database, feed_write: bool) -> (String, String) {
        let batch = reserve_claimed_idle_checkpoint(db);
        let run_id = batch.run_id.clone();
        let task_id = batch.task_id.clone();
        expire_checkpoint_leases(db, &run_id, &task_id);
        for _ in 1..MAX_ATTEMPTS_PER_BATCH {
            let reservation = db
                .with_conn_mut(|conn| {
                    with_immediate_transaction(conn, |conn| {
                        reserve_or_resume_batch_in_tx(conn, None)
                    })
                })
                .expect("the expired checkpoint is reclaimed");
            assert!(
                matches!(reservation, ReservationOutcome::Claimed(_)),
                "reclaiming an expired checkpoint is a claim"
            );
            expire_checkpoint_leases(db, &run_id, &task_id);
        }
        if feed_write {
            db.with_conn(|conn| {
                let head = current_feed_head(conn, PROJECT_ID)?;
                append_scene_feed_event(conn, head + 1)
            })
            .expect("a Feed write lands after the last claim is lost");
        }
        (run_id, task_id)
    }

    #[test]
    fn exhausted_idle_checkpoint_closed_by_a_feed_advance_takes_a_normal_batch() {
        let db = rotated_idle_checkpoint_db();
        let (_, task_id) = exhausted_idle_checkpoint(&db, true);
        let outcome = run_incremental_freshness_cycle(&db)
            .expect("the last expired claim is closed and its Feed range is published");
        let IncrementalFreshnessCycleOutcome::Processed(summary) = outcome else {
            panic!(
                "an expired last claim with a Feed advance must take a normal batch: {outcome:?}"
            );
        };
        assert_eq!(summary.from_sequence_exclusive, 1);
        assert_eq!(summary.through_sequence_inclusive, 2);
        assert_eq!(freshness_cursor(&db), (2, None));
        assert_eq!(running_freshness_rows(&db), (0, 0));
        assert!(
            freshness_runs(&db)
                .contains(&("failed".to_owned(), Some(PUBLISH_CONTENDED.to_owned()),)),
            "the exhausted checkpoint's Run is closed as contended, not RETRY_EXHAUSTED: {:?}",
            freshness_runs(&db)
        );
        assert_eq!(
            freshness_runs(&db).last(),
            Some(&("completed".to_owned(), None))
        );
        assert_eq!(
            checkpoint_task_attempt_count(&db, &task_id),
            MAX_ATTEMPTS_PER_BATCH,
            "the closed Task is not claimed a fourth time"
        );
        assert_eq!(
            checkpoint_attempt_rows(&db, &task_id).len(),
            MAX_ATTEMPTS_PER_BATCH as usize,
            "no fourth Attempt row exists for the closed Task"
        );
    }

    #[test]
    fn exhausted_idle_checkpoint_at_the_same_head_stays_retry_exhausted() {
        let db = rotated_idle_checkpoint_db();
        let (run_id, task_id) = exhausted_idle_checkpoint(&db, false);
        let outcome = run_incremental_freshness_cycle(&db)
            .expect("the exhausted checkpoint is closed as a dead letter");
        assert!(
            matches!(outcome, IncrementalFreshnessCycleOutcome::Idle),
            "an exhausted checkpoint at the same head is a dead letter: {outcome:?}"
        );
        let exhausted = "NEX_INCREMENTAL_FRESHNESS_RETRY_EXHAUSTED";
        assert_eq!(
            freshness_runs(&db).last(),
            Some(&("failed".to_owned(), Some(exhausted.to_owned())))
        );
        assert_eq!(
            latest_attempt(&db),
            (
                "failed".to_owned(),
                Some(exhausted.to_owned()),
                Some("terminal".to_owned()),
            )
        );
        assert_eq!(
            freshness_cursor(&db).1.as_deref(),
            Some(run_id.as_str()),
            "the reservation remains"
        );
        assert_eq!(
            checkpoint_task_attempt_count(&db, &task_id),
            MAX_ATTEMPTS_PER_BATCH
        );
    }

    #[test]
    fn closed_idle_checkpoint_keeps_the_failed_history_and_closes_the_running_attempt_once() {
        let db = rotated_idle_checkpoint_db();
        let (_, task_id) = exhausted_idle_checkpoint(&db, true);
        let before = checkpoint_attempt_rows(&db, &task_id);
        assert_eq!(before.len(), MAX_ATTEMPTS_PER_BATCH as usize);
        assert_eq!(
            before[2].0, "running",
            "the last claim is the running Attempt"
        );
        run_incremental_freshness_cycle(&db).expect("the moved checkpoint is closed");
        let after = checkpoint_attempt_rows(&db, &task_id);
        assert_eq!(
            after.len(),
            before.len(),
            "no Attempt row is added or removed"
        );
        assert_eq!(
            &after[..2],
            &before[..2],
            "the already-failed Attempts keep every column, including their retry times"
        );
        let closed = &after[2];
        assert_eq!(closed.0, "failed");
        assert_eq!(closed.1.as_deref(), Some(PUBLISH_CONTENDED), "failure code");
        assert_eq!(closed.2.as_deref(), Some("terminal"), "retry disposition");
        assert_eq!(closed.3, None, "a closed Attempt has no retry time");
        assert!(closed.4.is_some(), "a closed Attempt has a completion time");
    }

    #[test]
    fn idle_checkpoint_closed_by_a_feed_advance_is_incomplete_until_its_range_is_published() {
        use crate::narrative_extraction::c2z_preparation::{
            inspect_project_cutover_readiness, ReadinessState,
        };

        let db = checkpoint_closed_by_a_feed_advance();
        // The close and the next claim share one transaction; nothing is published yet.
        let reservation = db
            .with_conn_mut(|conn| {
                with_immediate_transaction(conn, |conn| reserve_or_resume_batch_in_tx(conn, None))
            })
            .expect("the moved checkpoint is closed and its Feed range is claimed");
        assert!(
            matches!(reservation, ReservationOutcome::Claimed(_)),
            "the moved checkpoint yields a claimed normal batch"
        );
        assert_eq!(
            cursor_last_error(&db),
            None,
            "the next claim clears the contended message in the same transaction"
        );
        let readiness = db
            .with_conn_mut(|conn| inspect_project_cutover_readiness(conn, PROJECT_ID))
            .expect("the current epoch readiness reads the closed Run");
        assert_eq!(
            readiness.incremental_runtime.state,
            ReadinessState::Incomplete,
            "readiness: {:?}",
            readiness.incremental_runtime.reasons
        );
        assert!(
            readiness
                .incremental_runtime
                .reasons
                .iter()
                .any(|reason| reason == "cursor-acknowledges-before-feed-head"),
            "readiness reasons: {:?}",
            readiness.incremental_runtime.reasons
        );
    }

    #[test]
    fn idle_checkpoint_closes_only_for_a_confirmed_expired_lease() {
        // What the moved close does with the checkpoint's Task: it closes the Task,
        // leaves it to the worker that holds a live lease, or refuses with the base
        // STALE error, writing nothing.
        enum Expect {
            Closes,
            HeldByLiveWorker,
            StaleRefusal,
        }
        let cases: [(&str, &str, Option<&str>, Expect); 7] = [
            ("a queued Task", "queued", None, Expect::Closes),
            (
                "a running Task with an expired lease",
                "running",
                Some("2000-01-01T00:00:00.000Z"),
                Expect::Closes,
            ),
            (
                "a running Task with a valid lease",
                "running",
                Some("2999-01-01T00:00:00.000Z"),
                Expect::HeldByLiveWorker,
            ),
            (
                "a running Task with a NULL lease",
                "running",
                None,
                Expect::StaleRefusal,
            ),
            (
                "a running Task with an unreadable expiry",
                "running",
                Some("not-a-timestamp"),
                Expect::StaleRefusal,
            ),
            ("a failed Task", "failed", None, Expect::StaleRefusal),
            ("a cancelled Task", "cancelled", None, Expect::StaleRefusal),
        ];
        for (case, status, lease, expect) in cases {
            let db = checkpoint_closed_by_a_feed_advance();
            let run_id = freshness_cursor(&db).1.expect("the checkpoint is reserved");
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE narrative_extraction_tasks
                        SET status = ?1, lease_expires_at = ?2
                      WHERE run_id = ?3",
                    params![status, lease, run_id],
                )?;
                Ok::<_, anyhow::Error>(())
            })
            .expect("set the Task state for this case");
            let before = durable_freshness_state(&db);
            match expect {
                Expect::Closes => {
                    let outcome = run_incremental_freshness_cycle(&db).unwrap_or_else(|error| {
                        panic!("{case}: the close must publish the range: {error:#}")
                    });
                    assert!(
                        matches!(outcome, IncrementalFreshnessCycleOutcome::Processed(_)),
                        "{case}: the range is taken as a normal batch: {outcome:?}"
                    );
                    assert!(
                        freshness_runs(&db)
                            .contains(&("failed".to_owned(), Some(PUBLISH_CONTENDED.to_owned()),)),
                        "{case}: the Run is closed as contended"
                    );
                }
                Expect::HeldByLiveWorker => {
                    let outcome = run_incremental_freshness_cycle(&db).unwrap_or_else(|error| {
                        panic!("{case}: a live lease is not an error: {error:#}")
                    });
                    assert!(
                        matches!(
                            outcome,
                            IncrementalFreshnessCycleOutcome::Idle
                                | IncrementalFreshnessCycleOutcome::Held(_)
                        ),
                        "{case}: the live lease is respected: {outcome:?}"
                    );
                    assert_eq!(
                        freshness_cursor(&db).1.as_deref(),
                        Some(run_id.as_str()),
                        "{case}: the reservation stays"
                    );
                    assert_eq!(
                        durable_freshness_state(&db),
                        before,
                        "{case}: nothing is written"
                    );
                }
                Expect::StaleRefusal => {
                    let Err(error) = run_incremental_freshness_cycle(&db) else {
                        panic!("{case}: the base STALE refusal decides it");
                    };
                    assert!(
                        format!("{error:#}")
                            .contains("NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_STALE"),
                        "{case}: the refusal is the base STALE one: {error:#}"
                    );
                    assert_eq!(
                        durable_freshness_state(&db),
                        before,
                        "{case}: nothing is written"
                    );
                }
            }
        }
    }

    #[test]
    fn idle_checkpoint_of_a_pending_run_is_refused_as_stale_without_a_write() {
        // A pending Run cannot take the failed transition, so the moved close does not
        // touch it: the base STALE refusal decides it, and nothing is written.
        let db = checkpoint_closed_by_a_feed_advance();
        let run_id = freshness_cursor(&db).1.expect("the checkpoint is reserved");
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_extraction_runs SET status = 'pending' WHERE id = ?1",
                params![run_id],
            )?;
            conn.execute(
                "UPDATE narrative_extraction_tasks
                    SET status = 'running', lease_expires_at = '2999-01-01T00:00:00.000Z'
                  WHERE run_id = ?1",
                params![run_id],
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("make the Run pending under a live lease");
        let before = durable_freshness_state(&db);
        let Err(error) = run_incremental_freshness_cycle(&db) else {
            panic!("a pending Run must not be closed or taken");
        };
        assert!(
            format!("{error:#}").contains("NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_STALE"),
            "the base STALE refusal decides it: {error:#}"
        );
        assert_eq!(durable_freshness_state(&db), before, "nothing is written");
    }

    /// Records the failure of the checkpoint's last Attempt with `error` and
    /// returns what the failure transaction recorded.
    fn last_idle_attempt_fails(
        db: &Database,
        batch: &ClaimedBatch,
        error: anyhow::Error,
    ) -> RequeueOutcome {
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_extraction_tasks SET attempt_count = ?1 WHERE id = ?2",
                params![MAX_ATTEMPTS_PER_BATCH, batch.task_id],
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("the claim is on its last Attempt");
        requeue_after_failure(db, batch, &error).expect("the failure transaction commits")
    }

    /// The last Attempt is closed as RETRY_EXHAUSTED and the reservation remains.
    fn assert_last_attempt_is_retry_exhausted(db: &Database, batch: &ClaimedBatch) {
        let exhausted = "NEX_INCREMENTAL_FRESHNESS_RETRY_EXHAUSTED";
        assert_eq!(
            freshness_runs(db).last(),
            Some(&("failed".to_owned(), Some(exhausted.to_owned())))
        );
        assert_eq!(
            latest_attempt(db),
            (
                "failed".to_owned(),
                Some(exhausted.to_owned()),
                Some("terminal".to_owned()),
            )
        );
        assert_eq!(
            freshness_cursor(db).1.as_deref(),
            Some(batch.run_id.as_str()),
            "the reservation remains"
        );
    }

    #[test]
    fn last_idle_attempt_after_an_epoch_rotation_and_a_feed_advance_is_retry_exhausted() {
        let db = rotated_idle_checkpoint_db();
        let batch = reserve_claimed_idle_checkpoint(&db);
        db.with_conn_mut(|conn| {
            with_immediate_transaction(conn, |conn| {
                crate::narrative_extraction::restore_rebuild::rotate_epoch_for_restore_in_tx(
                    conn,
                    PROJECT_ID,
                    "project-restored",
                    Some("restore-feed-event"),
                )?;
                let head = current_feed_head(conn, PROJECT_ID)?;
                append_scene_feed_event(conn, head + 1)
            })
        })
        .expect("an Epoch rotation and a Feed write land before the failure transaction");
        let outcome = last_idle_attempt_fails(
            &db,
            &batch,
            idle_checkpoint_feed_advanced("the publication saw a Feed advance".to_owned()),
        );
        assert!(
            matches!(outcome, RequeueOutcome::Terminal),
            "after an Epoch rotation the close is not contended: {outcome:?}"
        );
        assert_last_attempt_is_retry_exhausted(&db, &batch);
        // The next cycle releases the stale reservation and takes a normal batch.
        let next = run_incremental_freshness_cycle(&db)
            .expect("the next cycle releases the stale reservation");
        assert!(
            matches!(next, IncrementalFreshnessCycleOutcome::Processed(_)),
            "after the release the next cycle takes a normal batch: {next:?}"
        );
        assert_eq!(
            freshness_cursor(&db).1,
            None,
            "the stale reservation is released"
        );
        assert_eq!(running_freshness_rows(&db), (0, 0));
    }

    /// Claims the checkpoint again through the real reservation entry point, after
    /// its earlier Attempt was failed retryably.
    fn reclaim_idle_checkpoint(db: &Database) -> ClaimedBatch {
        let reservation = db
            .with_conn_mut(|conn| {
                with_immediate_transaction(conn, |conn| reserve_or_resume_batch_in_tx(conn, None))
            })
            .expect("the queued checkpoint is claimed again");
        let ReservationOutcome::Claimed(batch) = reservation else {
            panic!("a queued checkpoint is claimed, not held");
        };
        *batch
    }

    /// Fails one of the checkpoint's early Attempts retryably, so its Task is queued
    /// for the next claim.
    fn fail_idle_attempt_retryably(db: &Database, batch: &ClaimedBatch) {
        let outcome = requeue_after_failure(
            db,
            batch,
            &anyhow::anyhow!("transient checkpoint failure in the fixture"),
        )
        .expect("the failure transaction commits");
        assert!(
            matches!(outcome, RequeueOutcome::Retryable),
            "an early Attempt is retryable: {outcome:?}"
        );
    }

    /// Two retryable failures, so the checkpoint is ready for its third claim.
    /// Returns the checkpoint's Run and Task.
    fn checkpoint_before_its_third_claim(db: &Database) -> (String, String) {
        let first = reserve_claimed_idle_checkpoint(db);
        let ids = (first.run_id.clone(), first.task_id.clone());
        fail_idle_attempt_retryably(db, &first);
        let second = reclaim_idle_checkpoint(db);
        fail_idle_attempt_retryably(db, &second);
        ids
    }

    /// A refusal from the third claim's publication is a plain Err: it is neither the
    /// Requeued nor the Contended outcome, and it names its cause.
    fn assert_refused_as_a_plain_failure(error: &anyhow::Error, cause: &str) {
        let message = format!("{error:#}");
        assert!(
            message.contains(cause),
            "the refusal names its cause: {message}"
        );
        assert!(
            error
                .downcast_ref::<IncrementalFreshnessCycleRequeued>()
                .is_none(),
            "a plain failure is not Requeued: {message}"
        );
        assert!(
            error
                .downcast_ref::<IncrementalFreshnessCycleContended>()
                .is_none(),
            "a plain failure is not Contended: {message}"
        );
    }

    /// The last Attempt is closed as RETRY_EXHAUSTED and the reservation remains.
    fn assert_last_attempt_is_retry_exhausted_for_run(db: &Database, run_id: &str) {
        let exhausted = "NEX_INCREMENTAL_FRESHNESS_RETRY_EXHAUSTED";
        assert_eq!(
            freshness_runs(db).last(),
            Some(&("failed".to_owned(), Some(exhausted.to_owned())))
        );
        assert_eq!(
            latest_attempt(db),
            (
                "failed".to_owned(),
                Some(exhausted.to_owned()),
                Some("terminal".to_owned()),
            )
        );
        assert_eq!(
            freshness_cursor(db).1.as_deref(),
            Some(run_id),
            "the reservation remains"
        );
    }

    /// The third claim is the checkpoint's last one, and it ends as RETRY_EXHAUSTED.
    fn assert_third_claim_is_retry_exhausted(db: &Database, run_id: &str, task_id: &str) {
        assert_eq!(
            checkpoint_task_attempt_count(db, task_id),
            MAX_ATTEMPTS_PER_BATCH,
            "the refused claim is the last one"
        );
        assert_last_attempt_is_retry_exhausted_for_run(db, run_id);
    }

    #[test]
    fn third_idle_claim_whose_epoch_rotates_before_publication_is_retry_exhausted() {
        let db = rotated_idle_checkpoint_db();
        let (run_id, task_id) = checkpoint_before_its_third_claim(&db);
        let _race = arm_restore_epoch_rotation(&db, true);
        let error = run_incremental_freshness_cycle(&db)
            .expect_err("a publication after an Epoch rotation is refused");
        assert_refused_as_a_plain_failure(&error, "NEX_PUBLISH_RUNTIME_STALE_RESERVATION");
        assert_third_claim_is_retry_exhausted(&db, &run_id, &task_id);
    }

    #[test]
    fn third_idle_claim_with_a_stored_mismatch_and_a_feed_advance_is_retry_exhausted() {
        let db = rotated_idle_checkpoint_db();
        let (run_id, task_id) = checkpoint_before_its_third_claim(&db);
        let mismatched_run = run_id.clone();
        let _race = publish_race_for_test::arm(&db, move |db| {
            db.with_conn(|conn| {
                // The stored spec digest no longer matches the spec JSON: a real mismatch.
                conn.execute(
                    "UPDATE narrative_extraction_runs
                        SET spec_digest = 'sha256:stored-mismatch'
                      WHERE id = ?1",
                    params![mismatched_run],
                )?;
                let head = current_feed_head(conn, PROJECT_ID)?;
                append_scene_feed_event(conn, head + 1)
            })
            .expect("the stored digest changes and a Feed write lands before publication");
        });
        let error = run_incremental_freshness_cycle(&db)
            .expect_err("a publication that finds the stored mismatch is refused");
        assert_refused_as_a_plain_failure(
            &error,
            "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_SPEC_INVALID",
        );
        assert_third_claim_is_retry_exhausted(&db, &run_id, &task_id);
    }

    #[test]
    fn third_idle_claim_whose_feed_head_moved_back_is_retry_exhausted() {
        let db = rotated_idle_checkpoint_db();
        let (run_id, task_id) = checkpoint_before_its_third_claim(&db);
        let _race = publish_race_for_test::arm(&db, |db| {
            db.with_conn(|conn| {
                // The checkpoint's through is the newest Feed sequence. Removing that
                // event moves the head back behind the claim.
                conn.execute(
                    "DELETE FROM narrative_change_events
                      WHERE project_id = ?1
                        AND canonical_sequence = (
                          SELECT MAX(canonical_sequence)
                            FROM narrative_change_events
                           WHERE project_id = ?1)",
                    params![PROJECT_ID],
                )?;
                Ok::<_, anyhow::Error>(())
            })
            .expect("the newest Feed event is removed before publication");
        });
        let error = run_incremental_freshness_cycle(&db)
            .expect_err("a publication that finds the head behind its claim is refused");
        assert_refused_as_a_plain_failure(
            &error,
            "NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_STALE",
        );
        assert!(
            !is_idle_checkpoint_feed_advanced(&error),
            "a head behind its claim is not a Feed advance: {error:#}"
        );
        assert_third_claim_is_retry_exhausted(&db, &run_id, &task_id);
    }

    #[test]
    fn closed_idle_checkpoint_hands_the_feed_range_over_once_and_in_order() {
        let db = checkpoint_closed_by_a_feed_advance();
        db.with_conn(|conn| {
            for _ in 0..MAX_CANONICAL_SEQUENCES_PER_BATCH {
                let head = current_feed_head(conn, PROJECT_ID)?;
                append_scene_feed_event(conn, head + 1)?;
            }
            Ok::<_, anyhow::Error>(())
        })
        .expect("more Feed writes land past the checkpoint");
        let mut ranges = Vec::new();
        let mut run_ids = Vec::new();
        loop {
            match run_incremental_freshness_cycle(&db)
                .expect("the moved range is published in bounded batches")
            {
                IncrementalFreshnessCycleOutcome::Processed(summary) => {
                    ranges.push((
                        summary.from_sequence_exclusive,
                        summary.through_sequence_inclusive,
                    ));
                    run_ids.push(summary.run_id);
                }
                IncrementalFreshnessCycleOutcome::Idle => break,
                outcome => panic!("the moved range must publish, not hold: {outcome:?}"),
            }
            assert!(
                ranges.len() <= 4,
                "the moved range must finish in a few batches: {ranges:?}"
            );
        }
        let split = 1 + MAX_CANONICAL_SEQUENCES_PER_BATCH;
        let through = 2 + MAX_CANONICAL_SEQUENCES_PER_BATCH;
        assert_eq!(
            ranges,
            vec![(1, split), (split, through)],
            "each batch starts where the previous one ended, from the acknowledged sequence"
        );
        assert_eq!(freshness_cursor(&db), (through, None));
        assert_eq!(cursor_last_error(&db), None);
        // The Change Set each published Run's Task names holds the submitted Feed
        // events, once each and in order.
        let change_set_events: Vec<Vec<String>> = db
            .with_conn(|conn| {
                let mut sets = Vec::new();
                for run_id in &run_ids {
                    let events: String = conn.query_row(
                        "SELECT c.event_ids_json
                           FROM narrative_extraction_tasks t
                           JOIN narrative_change_sets c
                             ON c.id = json_extract(t.input_json, '$.changeSetId')
                          WHERE t.run_id = ?1",
                        params![run_id],
                        |row| row.get(0),
                    )?;
                    sets.push(serde_json::from_str::<Vec<String>>(&events)?);
                }
                Ok::<_, anyhow::Error>(sets)
            })
            .expect("the Change Sets of the published Runs");
        let published: Vec<String> = change_set_events.into_iter().flatten().collect();
        let submitted: Vec<String> = (2..=through)
            .map(|sequence| format!("event-feed-{sequence}"))
            .collect();
        assert_eq!(
            published, submitted,
            "the Change Sets carry the 33 submitted Feed events, once each and in order"
        );
    }

    fn mark_component_schema_change(db: &Database) {
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_change_events
                    SET object_key_json = ?1,
                        structural_impact_json = ?2
                  WHERE id = 'event-phase-cas'",
                params![
                    r#"{"kind":"component","componentId":"extractor"}"#,
                    r#"{"event":"schema-component-changed","requiresFullRebuild":true}"#,
                ],
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("mark CAS Feed event as component schema change");
    }

    fn reserve_and_evaluate_batch(db: &Database) -> (ClaimedBatch, EvaluationPlan) {
        let reservation = db
            .with_conn_mut(|conn| {
                with_immediate_transaction(conn, |conn| reserve_or_resume_batch_in_tx(conn, None))
            })
            .expect("reserve deterministic Feed range");
        let ReservationOutcome::Claimed(batch) = reservation else {
            panic!("fixture must produce a claimed batch");
        };
        let plan = evaluate_batch(db, &batch).expect("evaluate claimed batch");
        (*batch, plan)
    }

    fn reserve_and_evaluate(db: &Database) -> (ClaimedBatch, EvaluationPlan) {
        let (batch, plan) = reserve_and_evaluate_batch(db);
        assert_eq!(plan.affected_edge_count, 1);
        (batch, plan)
    }

    #[test]
    fn project_scope_authority_feed_selection_is_axis_exact() {
        let event = |kind: &str,
                     node_type: &str,
                     change_kind: &str,
                     mutation_kind: &str,
                     paths: &[&str]| {
            let changed_paths = paths
                .iter()
                .map(|path| (*path).to_owned())
                .collect::<Vec<_>>();
            let mut structural_impact = serde_json::json!({
                "changedPaths": changed_paths,
                "nodeType": node_type,
            });
            if node_type == "folder" {
                structural_impact["liveSceneSubtreeImpact"] = serde_json::json!({
                    "beforeCount": 1,
                    "afterCount": 1,
                });
            }
            NarrativeChangeEventRecord {
                event_id: format!("scope-{kind}-{node_type}-{mutation_kind}"),
                project_id: PROJECT_ID.to_owned(),
                transaction_id: "scope-transaction".to_owned(),
                canonical_change_event_uid: "scope-canonical".to_owned(),
                canonical_sequence: 1,
                event_ordinal: 0,
                object_key: if kind == "scene" {
                    serde_json::json!({ "kind": "scene", "sceneId": "scene-scope" })
                } else {
                    serde_json::json!({
                        "kind": "component",
                        "componentId": "tree-node:node-scope",
                    })
                },
                change_kind: change_kind.to_owned(),
                mutation_kind: mutation_kind.to_owned(),
                before_version: Some(1),
                before_digest: Some("sha256:before".to_owned()),
                after_version: Some(2),
                after_digest: Some("sha256:after".to_owned()),
                changed_paths: changed_paths.clone(),
                text_impact: None,
                structural_impact: Some(structural_impact),
                cause_kind: super::super::change_feed::NarrativeChangeCauseKind::Forward,
                origin: super::super::change_feed::NarrativeChangeOrigin::Human,
                original_transaction_id: None,
                commit_id: None,
                journal_id: None,
                undo_journal_id: None,
                application_ids: Vec::new(),
                occurred_at: OCCURRED_AT.to_owned(),
            }
        };

        assert!(event_changes_project_scope_authority(&event(
            "scene",
            "scene",
            "metadata",
            "update",
            &["/sortOrder"],
        )));
        assert!(event_changes_project_scope_authority(&event(
            "component",
            "folder",
            "metadata",
            "update",
            &["/parentId"],
        )));
        let mut empty_folder = event("component", "folder", "metadata", "update", &["/sortOrder"]);
        empty_folder.structural_impact = Some(serde_json::json!({
            "changedPaths": ["/sortOrder"],
            "nodeType": "folder",
            "liveSceneSubtreeImpact": {
                "beforeCount": 0,
                "afterCount": 0,
            },
        }));
        assert!(!event_changes_project_scope_authority(&empty_folder));
        assert!(!event_changes_project_scope_authority(&event(
            "scene",
            "scene",
            "content",
            "restore",
            &["/content", "/charCount"],
        )));
        assert!(!event_changes_project_scope_authority(&event(
            "scene",
            "scene",
            "calendar",
            "update",
            &["/"],
        )));
        assert!(event_changes_project_scope_authority(&event(
            "scene",
            "scene",
            "order",
            "update",
            &["/"],
        )));
        assert!(event_changes_project_scope_authority(&event(
            "scene",
            "scene",
            "content",
            "create",
            &["/"],
        )));
        assert!(!event_changes_project_scope_authority(&event(
            "component",
            "folder",
            "metadata",
            "create",
            &["/"],
        )));
        assert!(!event_changes_project_scope_authority(&event(
            "component",
            "note",
            "metadata",
            "update",
            &["/sortOrder"],
        )));
        assert!(!event_changes_project_scope_authority(&event(
            "component",
            "folder",
            "metadata",
            "update",
            &["/storyTimeOrder"],
        )));
    }

    #[test]
    fn codex_change_feed_selects_typed_sources_and_keeps_catalog_projection() {
        let entry_event = NarrativeChangeEventRecord {
            event_id: "codex-entry-feed-event".into(),
            project_id: PROJECT_ID.into(),
            transaction_id: "codex-feed-transaction".into(),
            canonical_change_event_uid: "codex-entry-feed-canonical".into(),
            canonical_sequence: 1,
            event_ordinal: 0,
            object_key: serde_json::json!({
                "kind": "codex-entry",
                "entryId": "entry-feed-1",
            }),
            change_kind: "content".into(),
            mutation_kind: "update".into(),
            before_version: Some(1),
            before_digest: Some("sha256:before".into()),
            after_version: Some(2),
            after_digest: Some("sha256:after".into()),
            changed_paths: vec!["/summary".into()],
            text_impact: None,
            structural_impact: None,
            cause_kind: super::super::change_feed::NarrativeChangeCauseKind::Forward,
            origin: super::super::change_feed::NarrativeChangeOrigin::Human,
            original_transaction_id: None,
            commit_id: None,
            journal_id: None,
            undo_journal_id: None,
            application_ids: Vec::new(),
            occurred_at: OCCURRED_AT.into(),
        };
        let relation_event = NarrativeChangeEventRecord {
            event_id: "codex-relation-feed-event".into(),
            project_id: PROJECT_ID.into(),
            transaction_id: "codex-feed-transaction".into(),
            canonical_change_event_uid: "codex-relation-feed-canonical".into(),
            canonical_sequence: 2,
            event_ordinal: 0,
            object_key: serde_json::json!({
                "kind": "codex-relation",
                "relationId": "relation-feed-1",
            }),
            change_kind: "structure".into(),
            mutation_kind: "update".into(),
            before_version: Some(1),
            before_digest: Some("sha256:before-relation".into()),
            after_version: Some(2),
            after_digest: Some("sha256:after-relation".into()),
            changed_paths: vec!["/fromCodexId".into()],
            text_impact: None,
            structural_impact: None,
            cause_kind: super::super::change_feed::NarrativeChangeCauseKind::Forward,
            origin: super::super::change_feed::NarrativeChangeOrigin::Human,
            original_transaction_id: None,
            commit_id: None,
            journal_id: None,
            undo_journal_id: None,
            application_ids: Vec::new(),
            occurred_at: OCCURRED_AT.into(),
        };

        let identities = affected_source_identities(PROJECT_ID, &[entry_event, relation_event])
            .expect("codex feed keys are valid");
        assert!(identities.contains(&"codex:entry-feed-1".to_owned()));
        assert!(identities.contains(&"codex-relation:relation-feed-1".to_owned()));
        assert!(
            identities.contains(&format!("project:codex-catalog:{PROJECT_ID}")),
            "the existing catalog projection remains selected"
        );
    }

    fn routing_event(
        object_key: Value,
        mutation_kind: &str,
        structural_impact: Option<Value>,
    ) -> NarrativeChangeEventRecord {
        NarrativeChangeEventRecord {
            event_id: "routing-event".into(),
            project_id: PROJECT_ID.into(),
            transaction_id: "routing-transaction".into(),
            canonical_change_event_uid: "routing-canonical".into(),
            canonical_sequence: 1,
            event_ordinal: 0,
            object_key,
            change_kind: "metadata".into(),
            mutation_kind: mutation_kind.into(),
            before_version: Some(1),
            before_digest: Some("sha256:before".into()),
            after_version: Some(2),
            after_digest: Some("sha256:after".into()),
            changed_paths: vec!["/".into()],
            text_impact: None,
            structural_impact,
            cause_kind: super::super::change_feed::NarrativeChangeCauseKind::Forward,
            origin: super::super::change_feed::NarrativeChangeOrigin::Human,
            original_transaction_id: None,
            commit_id: None,
            journal_id: None,
            undo_journal_id: None,
            application_ids: Vec::new(),
            occurred_at: OCCURRED_AT.into(),
        }
    }

    #[test]
    fn codex_state_change_key_is_known_but_not_a_source() -> anyhow::Result<()> {
        let event = routing_event(
            serde_json::json!({"kind": "codex-state-change", "changeId": "change:1"}),
            "update",
            None,
        );
        let events = &[event];
        assert!(affected_source_identities(PROJECT_ID, events)?.is_empty());
        assert!(event_signals_by_source(PROJECT_ID, events)?.is_empty());
        for key in [
            serde_json::json!({"kind": "codex-state-change"}),
            serde_json::json!({"kind": "codex-state-change", "changeId": ""}),
            serde_json::json!({"kind": "codex-state-change", "changeId": " "}),
            serde_json::json!({"kind": "codex-state-change", "changeId": 1}),
            serde_json::json!({"kind": "codex-state-change", "changeId": "c", "extra": true}),
        ] {
            let event = routing_event(key, "update", None);
            assert!(affected_source_identities(PROJECT_ID, &[event]).is_err());
        }
        Ok(())
    }

    /// The judgment must refuse and accept the same state change ids as the
    /// Feed's key check (`valid_state_id`), not a per-language trim.
    #[test]
    fn codex_state_change_key_judgment_follows_the_state_id_contract() -> anyhow::Result<()> {
        let refused = [
            "\u{feff}".to_string(),
            "\u{85}".to_string(),
            " c".to_string(),
            "c\u{feff}".to_string(),
            "a\u{1}b".to_string(),
            "a\tb".to_string(),
            "\u{7f}".to_string(),
            "a\u{85}b".to_string(),
            "a".repeat(257),
            "あ".repeat(86),
        ];
        let accepted = [
            "change:1".to_string(),
            "a".repeat(256),
            "あ".repeat(85) + "a",
            "a b".to_string(),
            "a\u{feff}b".to_string(),
        ];
        let mut wrongly_accepted = Vec::new();
        for change_id in &refused {
            let event = routing_event(
                serde_json::json!({"kind": "codex-state-change", "changeId": change_id}),
                "update",
                None,
            );
            if affected_source_identities(PROJECT_ID, &[event]).is_ok() {
                wrongly_accepted.push(change_id.as_str());
            }
        }
        anyhow::ensure!(
            wrongly_accepted.is_empty(),
            "refused state change ids were accepted: {wrongly_accepted:?}"
        );
        let mut wrongly_refused = Vec::new();
        for change_id in &accepted {
            let event = routing_event(
                serde_json::json!({"kind": "codex-state-change", "changeId": change_id}),
                "update",
                None,
            );
            if affected_source_identities(PROJECT_ID, &[event]).is_err() {
                wrongly_refused.push(change_id.as_str());
            }
        }
        anyhow::ensure!(
            wrongly_refused.is_empty(),
            "valid state change ids were refused: {wrongly_refused:?}"
        );
        Ok(())
    }

    /// X1-3 routing: which Feed events select a Scene's Scope projection.
    #[test]
    fn scene_scope_projection_routing_is_exact() {
        let projection = |scene: &str| format!("project:scene-scope-projection:{scene}");
        let routed = |event: &NarrativeChangeEventRecord| {
            scene_scope_projection_identity_for_event(event).expect("classifiable event")
        };

        // The Scene's Scope generation moved.
        let scope = routing_event(
            serde_json::json!({"kind": "scene-scope", "sceneId": "s1"}),
            "update",
            None,
        );
        assert_eq!(routed(&scope), Some(projection("s1")));
        assert!(affected_source_identities(PROJECT_ID, std::slice::from_ref(&scope))
            .unwrap()
            .contains(&projection("s1")));
        assert!(
            event_signals_by_source(PROJECT_ID, std::slice::from_ref(&scope))
                .unwrap()
                .contains_key(&projection("s1"))
        );

        // Creating, deleting and restoring a Scene change whether it has one.
        for mutation in ["create", "delete", "restore"] {
            let scene = routing_event(
                serde_json::json!({"kind": "scene", "sceneId": "s2"}),
                mutation,
                None,
            );
            assert_eq!(routed(&scene), Some(projection("s2")), "scene {mutation}");
            let component = routing_event(
                serde_json::json!({"kind": "component", "componentId": "tree-node:s3"}),
                mutation,
                Some(serde_json::json!({"nodeType": "scene"})),
            );
            assert_eq!(
                routed(&component),
                Some(projection("s3")),
                "component {mutation}"
            );
        }

        // Body saves and display edits move the body Source only.
        let body = routing_event(
            serde_json::json!({"kind": "scene", "sceneId": "s1"}),
            "update",
            None,
        );
        assert_eq!(routed(&body), None);
        assert!(!affected_source_identities(PROJECT_ID, &[body])
            .unwrap()
            .iter()
            .any(|identity| identity.starts_with("project:scene-scope-projection:")));

        // Folder and note events carry no Scene (a folder that holds live
        // Scenes emits their `scene-scope` events instead).
        for (key, impact) in [
            (
                serde_json::json!({"kind": "component", "componentId": "tree-node:f1"}),
                serde_json::json!({"nodeType": "folder"}),
            ),
            (
                serde_json::json!({"kind": "component", "componentId": "tree-node:n1"}),
                serde_json::json!({"nodeType": "note"}),
            ),
        ] {
            for mutation in ["create", "delete", "restore", "update"] {
                assert_eq!(
                    routed(&routing_event(key.clone(), mutation, Some(impact.clone()))),
                    None
                );
            }
        }

        // A registry change selects every projection and names none.
        let registry = routing_event(
            serde_json::json!({"kind": "scope-registry", "projectId": PROJECT_ID}),
            "update",
            None,
        );
        assert_eq!(routed(&registry), None);
        assert!(event_changes_every_scene_scope_projection(&registry));
        assert!(!event_changes_every_scene_scope_projection(&scope));

        // A kind with no Source locator, such as the C-body declaration CB-1
        // adds, is not routed to a projection (and does not break routing).
        let declaration = routing_event(
            serde_json::json!({"kind": "scene-body-declaration", "sceneId": "s1"}),
            "update",
            None,
        );
        assert_eq!(routed(&declaration), None);
        assert!(!event_changes_every_scene_scope_projection(&declaration));
    }

    /// Events that cannot be classified fail closed: they are an error here,
    /// which the pending reader reports as `PendingUnknown`.
    #[test]
    fn unclassifiable_events_do_not_route_silently() {
        for key in [
            serde_json::json!({"kind": "scene-scope"}),
            serde_json::json!({"kind": "scene-scope", "sceneId": ""}),
            serde_json::json!({"kind": "scene-scope", "sceneId": 7}),
        ] {
            let event = routing_event(key, "update", None);
            assert!(scene_scope_projection_identity_for_event(&event).is_err());
            assert!(affected_source_identities(PROJECT_ID, &[event]).is_err());
        }
        let create = routing_event(serde_json::json!({"kind": "scene"}), "create", None);
        assert!(scene_scope_projection_identity_for_event(&create).is_err());
        assert!(affected_source_identities(PROJECT_ID, &[create]).is_err());
        let unknown = routing_event(
            serde_json::json!({"kind": "not-a-known-kind"}),
            "update",
            None,
        );
        assert!(affected_source_identities(PROJECT_ID, &[unknown]).is_err());
        // A Scene id that cannot form a projection key can never be an anchor.
        let odd = routing_event(
            serde_json::json!({"kind": "scene-scope", "sceneId": "project:scene:s1"}),
            "update",
            None,
        );
        assert_eq!(
            scene_scope_projection_identity_for_event(&odd).unwrap(),
            None
        );
    }

    #[test]
    fn project_reset_scope_dominates_a_mixed_component_schema_batch() {
        let marker = |kind: &str, structural_event: &str| NarrativeChangeEventRecord {
            event_id: format!("marker-{kind}-{structural_event}"),
            project_id: PROJECT_ID.to_owned(),
            transaction_id: "marker-transaction".to_owned(),
            canonical_change_event_uid: "marker-canonical".to_owned(),
            canonical_sequence: 1,
            event_ordinal: 0,
            object_key: serde_json::json!({ "kind": kind }),
            change_kind: "schema".to_owned(),
            mutation_kind: "update".to_owned(),
            before_version: Some(1),
            before_digest: Some("sha256:before".to_owned()),
            after_version: Some(2),
            after_digest: Some("sha256:after".to_owned()),
            changed_paths: vec!["/".to_owned()],
            text_impact: None,
            structural_impact: Some(serde_json::json!({ "event": structural_event })),
            cause_kind: super::super::change_feed::NarrativeChangeCauseKind::Forward,
            origin: super::super::change_feed::NarrativeChangeOrigin::Migration,
            original_transaction_id: None,
            commit_id: None,
            journal_id: None,
            undo_journal_id: None,
            application_ids: Vec::new(),
            occurred_at: OCCURRED_AT.to_owned(),
        };
        let events = vec![
            marker("component", "schema-component-changed"),
            marker("project", "project-restored"),
        ];
        assert_eq!(
            select_v2_shadow_scope(&events, std::iter::empty()),
            V2ShadowSelectionScope::ProjectResetGlobal
        );
    }

    fn assert_publish_rolled_back(db: &Database, batch: &ClaimedBatch) {
        db.with_conn(|conn| {
            let edge_state_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM narrative_dependency_edge_states WHERE edge_id = ?1",
                [EDGE_ID],
                |row| row.get(0),
            )?;
            assert_eq!(
                edge_state_count, 0,
                "failed publish must not leave Edge State"
            );

            let consumer_state_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM narrative_consumer_freshness
                  WHERE project_id = ?1 AND consumer_key = ?2",
                params![PROJECT_ID, CONSUMER_RUN_ID],
                |row| row.get(0),
            )?;
            assert_eq!(
                consumer_state_count, 0,
                "failed publish must not leave a Consumer rollup"
            );

            let (acknowledged, active_run_id): (i64, Option<String>) = conn.query_row(
                "SELECT acknowledged_through_sequence, active_run_id
                   FROM narrative_change_cursors
                  WHERE project_id = ?1 AND consumer_id = ?2",
                params![PROJECT_ID, CURSOR_CONSUMER_ID],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(
                acknowledged, 0,
                "failed publish must not advance the cursor"
            );
            assert_eq!(
                active_run_id.as_deref(),
                Some(batch.run_id.as_str()),
                "the reserved range must remain owned for retry"
            );
            Ok(())
        })
        .expect("inspect rolled-back publication");
    }

    /// Make the foreground write that races the next cycle of `db`: bump the
    /// Scene's version after the evaluation read it, before publication.
    fn arm_scene_publish_race(db: &Database) -> publish_race_for_test::ArmedPublishRace {
        publish_race_for_test::arm(db, |db| {
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE tree_nodes SET version = version + 1
                      WHERE id = ?1 AND project_id = ?2",
                    params![SCENE_ID, PROJECT_ID],
                )?;
                Ok(())
            })
            .expect("foreground write between evaluation and publication");
        })
    }

    fn latest_attempt(db: &Database) -> (String, Option<String>, Option<String>) {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT status, failure_code, retry_disposition
                   FROM narrative_extraction_attempts
                  ORDER BY rowid DESC LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?)
        })
        .expect("latest Freshness Attempt")
    }

    fn freshness_cursor(db: &Database) -> (i64, Option<String>) {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT acknowledged_through_sequence, active_run_id
                   FROM narrative_change_cursors
                  WHERE project_id = ?1 AND consumer_id = ?2",
                params![PROJECT_ID, CURSOR_CONSUMER_ID],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("Freshness cursor")
    }

    #[test]
    fn identity_correction_rule_event_advances_freshness_cursor() {
        let db = fixture_db();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_entries (id, project_id, type, name)
                 VALUES ('entry-freshness-rule', ?1, 'character', 'Freshness rule target')",
                [PROJECT_ID],
            )?;
            Ok(())
        })
        .expect("seed the identity correction target");

        let authority = crate::agent_writes::RendererCanonicalWriteContext {
            request_id: "freshness-identity-rule-request".to_owned(),
            event_uid: "freshness-identity-rule-event".to_owned(),
            authority_session_id: None,
            origin: super::super::change_feed::NarrativeChangeOrigin::Human,
            authority_route: "human-direct".to_owned(),
            caller: "human-ui".to_owned(),
            controls: [
                "runtime-policy",
                "actor-context",
                "typed-writer",
                "occ",
                "change-event",
                "change-feed",
            ]
            .into_iter()
            .map(str::to_owned)
            .collect(),
            provenance: None,
            writes_authority_protected_field: false,
            original_transaction_id: None,
            undo_journal_id: None,
            context_mode: None,
            icon: None,
            children_budget: None,
            notes: None,
            canonical_payload: None,
        };
        run_incremental_freshness_cycle(&db).expect("the fixture's own events are processed first");
        let freshness_before = consumer_freshness_rows(&db);
        assert!(!freshness_before.is_empty(), "the fixture has Consumer freshness rows to compare");
        crate::change_events::with_renderer_authority_context(
            json!({"authorityRoute":"human-direct", "caller":"human-ui"}),
            || {
                crate::identity_correction::create_rule_revision(
                    &db,
                    crate::identity_correction::RuleRevisionPayload {
                        project_id: PROJECT_ID.to_owned(),
                        fields: crate::identity_correction::RuleRevisionFields {
                            kind: "must-link-surface".to_owned(),
                            scope_kind: "exact".to_owned(),
                            scope_scene_id: Some(SCENE_ID.to_owned()),
                            surface_text: Some("Freshness target".to_owned()),
                            entry_id: Some("entry-freshness-rule".to_owned()),
                            other_entry_id: None,
                            canonical_name: None,
                            keep_previous_as_alias: None,
                            reason: None,
                        },
                        context: crate::identity_correction::RuleRevisionWriteContext {
                            session_id: "freshness-identity-rule-session".to_owned(),
                        },
                    },
                    authority,
                )
            },
        )
        .expect("write an identity correction rule revision");

        let outcome = run_incremental_freshness_cycle(&db)
            .expect("cycle accepts identity correction rule events");
        let IncrementalFreshnessCycleOutcome::Processed(summary) = outcome else {
            panic!("the rule event should be processed: {outcome:?}");
        };
        assert_eq!(summary.through_sequence_inclusive, 2);
        assert_eq!(freshness_cursor(&db), (2, None), "the cursor acknowledges the rule event");
        assert_eq!(
            consumer_freshness_rows(&db),
            freshness_before,
            "a rule revision has no Source yet, so no Consumer's freshness changes (ERM PR 3 revisits)"
        );
    }

    fn consumer_freshness_rows(db: &Database) -> Vec<String> {
        db.with_conn(|conn| {
            // Every column, so a change to any of them (epoch, run, time) fails.
            let mut statement = conn.prepare(
                "SELECT * FROM narrative_consumer_freshness ORDER BY consumer_kind, consumer_key",
            )?;
            let columns = statement.column_count();
            let rows = statement
                .query_map([], |row| {
                    (0..columns)
                        .map(|index| row.get_ref(index).map(|value| format!("{value:?}")))
                        .collect::<Result<Vec<_>, _>>()
                        .map(|values| values.join("|"))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .expect("read consumer freshness rows")
    }

    #[test]
    fn publish_race_is_a_typed_durable_requeue_and_the_next_cycle_publishes() {
        let db = fixture_db();
        let _race = arm_scene_publish_race(&db);
        let error =
            run_incremental_freshness_cycle(&db).expect_err("a raced publication never commits");
        let requeued = error
            .downcast_ref::<IncrementalFreshnessCycleRequeued>()
            .unwrap_or_else(|| panic!("a publish race must be the typed requeue: {error:#}"));
        assert!(
            requeued
                .to_string()
                .contains("NEX_INCREMENTAL_FRESHNESS_SOURCE_CHANGED"),
            "the guard's message is kept: {requeued}"
        );
        assert_eq!(requeued.project_id(), PROJECT_ID);
        assert_eq!(requeued.through_sequence_inclusive(), 1);
        assert_eq!(
            latest_attempt(&db),
            (
                "failed".to_owned(),
                Some("NEX_INCREMENTAL_FRESHNESS_RETRYABLE".to_owned()),
                Some("retryable".to_owned()),
            ),
            "the requeue is durable before the typed result is returned"
        );
        assert_eq!(
            freshness_cursor(&db),
            (0, Some(requeued.run_id().to_owned())),
            "the range stays reserved for the same Run"
        );

        let outcome =
            run_incremental_freshness_cycle(&db).expect("the next cycle resumes the range");
        let IncrementalFreshnessCycleOutcome::Processed(summary) = outcome else {
            panic!("the next cycle must publish the requeued range: {outcome:?}");
        };
        assert_eq!(summary.run_id, requeued.run_id());
        assert_eq!(freshness_cursor(&db), (1, None), "the cursor advances");
    }

    /// Append one more canonical Feed event on the fixture Scene, as a real
    /// foreground save does in the same transaction as its Source write.
    fn append_scene_feed_event(conn: &Connection, sequence: i64) -> anyhow::Result<()> {
        conn.execute(
            "INSERT INTO change_events
                (event_uid, project_id, scene_id, domain, op_type, entity_type, entity_id,
                 payload, session_id, sequence, timestamp, prev_hash, hash)
             VALUES (?1, ?2, ?3, 'scene', 'scene.update', 'scene', ?3,
                     '{}', 'c2-1-phase-cas', ?4, 1787078400000, 'fixture-prev', 'fixture-hash')",
            params![format!("canonical-feed-{sequence}"), PROJECT_ID, SCENE_ID, sequence],
        )?;
        conn.execute(
            "INSERT INTO narrative_change_transactions
                (id, project_id, request_id, source_domain, source_change_event_uid,
                 source_change_event_sequence, cause_kind, origin, application_ids_json,
                 payload_digest, created_at)
             VALUES (?1, ?2, ?3, 'scene.update', ?4, ?5, 'forward', 'human', '[]', ?6, ?7)",
            params![
                format!("transaction-feed-{sequence}"),
                PROJECT_ID,
                format!("request-feed-{sequence}"),
                format!("canonical-feed-{sequence}"),
                sequence,
                format!("sha256:feed-{sequence}-payload"),
                OCCURRED_AT,
            ],
        )?;
        conn.execute(
            r#"INSERT INTO narrative_change_events
                (id, project_id, transaction_id, canonical_change_event_uid,
                 canonical_sequence, event_ordinal, object_key_json, change_kind,
                 mutation_kind, before_version, before_digest, after_version,
                 after_digest, changed_paths_json, text_impact_json,
                 structural_impact_json, occurred_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, 'content', 'update',
                     1, 'sha256:before', 2, ?7, '["/content"]',
                     '{"normalizerVersion":"gdx-canonical-text/1"}', NULL, ?8)"#,
            params![
                format!("event-feed-{sequence}"),
                PROJECT_ID,
                format!("transaction-feed-{sequence}"),
                format!("canonical-feed-{sequence}"),
                sequence,
                format!(r#"{{"kind":"scene","sceneId":"{SCENE_ID}"}}"#),
                format!("sha256:feed-{sequence}-after"),
                OCCURRED_AT,
            ],
        )?;
        Ok(())
    }

    /// The foreground write that races the next cycle, recorded in the Change
    /// Feed like a real save: bump the Scene's version and append a Feed event.
    fn arm_scene_publish_race_with_feed_write(
        db: &Database,
    ) -> publish_race_for_test::ArmedPublishRace {
        publish_race_for_test::arm(db, |db| {
            let written = db.with_conn(|conn| {
                conn.execute(
                    "UPDATE tree_nodes SET version = version + 1
                      WHERE id = ?1 AND project_id = ?2",
                    params![SCENE_ID, PROJECT_ID],
                )?;
                let head = current_feed_head(conn, PROJECT_ID)?;
                append_scene_feed_event(conn, head + 1)?;
                Ok(())
            });
            if let Err(error) = written {
                // Not a panic: a panic inside the cycle poisons its serializer.
                // The test's outcome assertion reports the write that is missing.
                eprintln!("foreground write with a Feed event failed: {error:#}");
            }
        })
    }

    fn arm_restore_epoch_rotation(
        db: &Database,
        append_feed: bool,
    ) -> publish_race_for_test::ArmedPublishRace {
        publish_race_for_test::arm(db, move |db| {
            db.with_conn_mut(|conn| {
                with_immediate_transaction(conn, |conn| {
                    crate::narrative_extraction::restore_rebuild::rotate_epoch_for_restore_in_tx(
                        conn,
                        PROJECT_ID,
                        "project-restored",
                        Some("restore-feed-event"),
                    )?;
                    if append_feed {
                        let head = current_feed_head(conn, PROJECT_ID)?;
                        append_scene_feed_event(conn, head + 1)?;
                    }
                    Ok(())
                })
            })
            .expect("rotate the restore epoch between evaluation and publication");
        })
    }

    #[test]
    fn restore_epoch_rotation_requeues_and_next_cycle_supersedes_old_run() {
        let db = fixture_db();
        let _race = arm_restore_epoch_rotation(&db, true);
        let error = run_incremental_freshness_cycle(&db).expect_err("rotated publish requeues");
        let requeued = error
            .downcast_ref::<IncrementalFreshnessCycleRequeued>()
            .expect("only an epoch-only stale reservation becomes a guard conflict");
        assert!(format!("{error:#}").contains("NEX_PUBLISH_RUNTIME_STALE_RESERVATION"));
        assert_eq!(freshness_cursor(&db).0, 0);
        assert_eq!(freshness_runs(&db), vec![("running".to_owned(), None)]);
        let old_run = requeued.run_id().to_owned();

        let next = run_incremental_freshness_cycle(&db).expect("new epoch cycle completes");
        let IncrementalFreshnessCycleOutcome::Processed(summary) = next else {
            panic!("new epoch cycle must process the feed: {next:?}");
        };
        assert_ne!(summary.run_id, old_run);
        assert_eq!(freshness_cursor(&db), (2, None));
        assert_eq!(freshness_runs(&db)[0].0, "superseded");
        assert_eq!(freshness_runs(&db)[1].0, "completed");
    }

    #[test]
    fn restore_epoch_rotation_at_retry_limit_without_feed_advance_stays_dead_lettered() {
        let db = fixture_db();
        lose_race_as_requeue(&db, MAX_ATTEMPTS_PER_BATCH - 1);
        let _race = arm_restore_epoch_rotation(&db, false);
        let error =
            run_incremental_freshness_cycle(&db).expect_err("last stale publish dead-letters");
        // Neither public cycle type: the owner moves to recovery as before.
        assert!(
            error
                .downcast_ref::<IncrementalFreshnessCycleRequeued>()
                .is_none()
                && error
                    .downcast_ref::<IncrementalFreshnessCycleContended>()
                    .is_none(),
            "{error:#}"
        );
        assert!(format!("{error:#}").contains("NEX_PUBLISH_RUNTIME_STALE_RESERVATION"));
        assert_eq!(
            latest_attempt(&db).1.as_deref(),
            Some("NEX_INCREMENTAL_FRESHNESS_RETRY_EXHAUSTED")
        );
        let next = run_incremental_freshness_cycle(&db).expect("next cycle handles dead letter");
        let IncrementalFreshnessCycleOutcome::Processed(summary) = next else {
            panic!("the current epoch must retry the unacknowledged Feed: {next:?}");
        };
        assert_eq!(summary.from_sequence_exclusive, 0);
        assert_eq!(summary.through_sequence_inclusive, 1);
        assert_eq!(freshness_cursor(&db), (1, None));
    }

    #[test]
    fn restore_epoch_rotation_at_retry_limit_with_feed_advance_closes_contended_run() {
        let db = fixture_db();
        lose_race_as_requeue(&db, MAX_ATTEMPTS_PER_BATCH - 1);
        let _race = arm_restore_epoch_rotation(&db, true);
        let error =
            run_incremental_freshness_cycle(&db).expect_err("last stale publish is contended");
        let contended = error
            .downcast_ref::<IncrementalFreshnessCycleContended>()
            .expect("feed advance at the retry limit is typed contention");
        assert!(format!("{error:#}").contains("NEX_PUBLISH_RUNTIME_STALE_RESERVATION"));
        assert_eq!(latest_attempt(&db).1.as_deref(), Some(PUBLISH_CONTENDED));
        assert_eq!(freshness_cursor(&db), (0, None), "reservation is returned");
        let old_run = contended.run_id().to_owned();
        let next = run_incremental_freshness_cycle(&db).expect("new run catches up");
        let IncrementalFreshnessCycleOutcome::Processed(summary) = next else {
            panic!("the returned range must run under a new epoch: {next:?}");
        };
        assert_ne!(summary.run_id, old_run);
        assert_eq!(freshness_cursor(&db), (2, None));
    }

    /// The re-read is the whole classification: every clause other than the
    /// current-Epoch one has to hold (DR-JF-11).
    #[test]
    fn epoch_only_reread_requires_the_same_running_reservation() {
        let db = fixture_db();
        let _race =
            publish_race_for_test::arm(&db, |db| {
                db.with_conn_mut(|conn| {
                with_immediate_transaction(conn, |conn| {
                    let (run, epoch, through): (String, String, i64) = conn.query_row(
                        "SELECT active_run_id, semantic_epoch_id, reserved_through_sequence
                           FROM narrative_change_cursors
                          WHERE project_id = ?1 AND consumer_id = ?2",
                        params![PROJECT_ID, CURSOR_CONSUMER_ID],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                    )?;
                    let only_rotated = |run: &str, epoch: &str, through: i64| {
                        reservation_only_lost_current_epoch_in_tx(
                            conn,
                            PROJECT_ID,
                            run,
                            CURSOR_CONSUMER_ID,
                            epoch,
                            through,
                        )
                    };
                    assert!(!only_rotated(&run, &epoch, through)?, "not rotated yet");
                    crate::narrative_extraction::restore_rebuild::rotate_epoch_for_restore_in_tx(
                        conn,
                        PROJECT_ID,
                        "project-restored",
                        Some("restore-feed-event"),
                    )?;
                    assert!(only_rotated(&run, &epoch, through)?, "only the Epoch rotated");
                    assert!(!only_rotated("another-run", &epoch, through)?);
                    // A running Run of the same Epoch that the cursor does not
                    // reserve, and a cursor that moved to another Epoch.
                    seed_completed_incremental_run(
                        conn,
                        "unreserved-running-run",
                        &epoch,
                        "2026-08-19T00:00:03.000Z",
                    )?;
                    conn.execute(
                        "UPDATE narrative_extraction_runs SET status = 'running'
                          WHERE id = 'unreserved-running-run'",
                        [],
                    )?;
                    assert!(
                        !only_rotated("unreserved-running-run", &epoch, through)?,
                        "the cursor reserves another Run"
                    );
                    conn.execute(
                        "UPDATE narrative_change_cursors
                            SET semantic_epoch_id = (
                              SELECT id FROM narrative_semantic_epochs
                               WHERE project_id = ?1 ORDER BY epoch_number DESC LIMIT 1)
                          WHERE project_id = ?1 AND consumer_id = ?2",
                        params![PROJECT_ID, CURSOR_CONSUMER_ID],
                    )?;
                    assert!(!only_rotated(&run, &epoch, through)?, "moved cursor Epoch");
                    conn.execute(
                        "UPDATE narrative_change_cursors SET semantic_epoch_id = ?3
                          WHERE project_id = ?1 AND consumer_id = ?2",
                        params![PROJECT_ID, CURSOR_CONSUMER_ID, epoch],
                    )?;
                    conn.execute(
                        "DELETE FROM narrative_extraction_runs WHERE id = 'unreserved-running-run'",
                        [],
                    )?;
                    assert!(!only_rotated(&run, "another-epoch", through)?);
                    assert!(!only_rotated(&run, &epoch, through + 1)?);
                    conn.execute(
                        "UPDATE narrative_change_cursors SET reserved_through_sequence = ?3
                          WHERE project_id = ?1 AND consumer_id = ?2",
                        params![PROJECT_ID, CURSOR_CONSUMER_ID, through + 1],
                    )?;
                    assert!(!only_rotated(&run, &epoch, through)?, "replaced reservation");
                    conn.execute(
                        "UPDATE narrative_change_cursors SET reserved_through_sequence = ?3
                          WHERE project_id = ?1 AND consumer_id = ?2",
                        params![PROJECT_ID, CURSOR_CONSUMER_ID, through],
                    )?;
                    assert!(only_rotated(&run, &epoch, through)?);
                    conn.execute(
                        "UPDATE narrative_extraction_runs SET status = 'failed' WHERE id = ?1",
                        [run.as_str()],
                    )?;
                    assert!(!only_rotated(&run, &epoch, through)?, "stopped run");
                    conn.execute(
                        "UPDATE narrative_extraction_runs SET status = 'running' WHERE id = ?1",
                        [run.as_str()],
                    )?;
                    Ok::<_, anyhow::Error>(())
                })
            })
            .expect("probe the re-read during publication");
            });
        let error = run_incremental_freshness_cycle(&db).expect_err("rotated publish requeues");
        assert!(
            error
                .downcast_ref::<IncrementalFreshnessCycleRequeued>()
                .is_some(),
            "{error:#}"
        );
    }

    #[test]
    fn restore_epoch_rotation_does_not_type_a_replaced_or_stopped_reservation() {
        // A replaced reservation also fails the requeue's own cursor CAS, so
        // the surfaced error is the lease loss; a stopped run surfaces the
        // stale-reservation error itself.
        for (mutation, expected) in [
            ("through", "NEX_INCREMENTAL_FRESHNESS_LEASE_LOST"),
            ("status", "NEX_PUBLISH_RUNTIME_STALE_RESERVATION"),
        ] {
            let db = fixture_db();
            let _race = publish_race_for_test::arm(&db, move |db| {
                db.with_conn_mut(|conn| {
                    with_immediate_transaction(conn, |conn| {
                        crate::narrative_extraction::restore_rebuild::rotate_epoch_for_restore_in_tx(
                            conn,
                            PROJECT_ID,
                            "project-restored",
                            Some("restore-feed-event"),
                        )?;
                        let sql = match mutation {
                            "through" => {
                                "UPDATE narrative_change_cursors SET reserved_through_sequence = 2
                                  WHERE project_id = ?1 AND consumer_id = ?2"
                            }
                            "status" => {
                                "UPDATE narrative_extraction_runs SET status = 'failed'
                                  WHERE id = (SELECT active_run_id FROM narrative_change_cursors
                                    WHERE project_id = ?1 AND consumer_id = ?2)"
                            }
                            _ => unreachable!(),
                        };
                        conn.execute(sql, params![PROJECT_ID, CURSOR_CONSUMER_ID])?;
                        Ok::<_, anyhow::Error>(())
                    })
                })
                .expect("rotate and mutate the reservation during publication");
            });
            let error = run_incremental_freshness_cycle(&db).expect_err("stale reservation fails");
            assert!(
                error
                    .downcast_ref::<IncrementalFreshnessCycleRequeued>()
                    .is_none()
                    && error
                        .downcast_ref::<IncrementalFreshnessCycleContended>()
                        .is_none(),
                "{mutation}: {error:#}"
            );
            assert!(
                format!("{error:#}").contains(expected),
                "{mutation}: {error:#}"
            );
        }
    }

    /// Lose the publication race on the first `attempts` Attempts of one
    /// batch; each is a typed, durable requeue of the same Run.
    fn lose_race_as_requeue(db: &Database, attempts: i64) {
        for attempt in 1..=attempts {
            let _race = arm_scene_publish_race(db);
            let error = run_incremental_freshness_cycle(db).expect_err("raced publication");
            assert!(
                error
                    .downcast_ref::<IncrementalFreshnessCycleRequeued>()
                    .is_some(),
                "attempt {attempt} is still retryable: {error:#}"
            );
        }
    }

    /// The last Attempt of a batch loses the race to a foreground write that
    /// advanced the Change Feed: the Run is closed and the typed contended
    /// result is returned.
    fn lose_race_on_last_attempt(db: &Database) -> IncrementalFreshnessCycleContended {
        lose_race_as_requeue(db, MAX_ATTEMPTS_PER_BATCH - 1);
        let _race = arm_scene_publish_race_with_feed_write(db);
        let error = run_incremental_freshness_cycle(db).expect_err("raced last attempt");
        assert!(
            error
                .downcast_ref::<IncrementalFreshnessCycleRequeued>()
                .is_none(),
            "the closed Run is never reported as a requeue: {error:#}"
        );
        error
            .downcast_ref::<IncrementalFreshnessCycleContended>()
            .unwrap_or_else(|| panic!("a raced last attempt must be the typed result: {error:#}"))
            .clone()
    }

    /// Freshness Runs in creation order: (status, terminal reason code).
    fn freshness_runs(db: &Database) -> Vec<(String, Option<String>)> {
        db.with_conn(|conn| {
            let mut statement = conn.prepare(
                "SELECT status, terminal_reason_code
                   FROM narrative_extraction_runs
                  WHERE consumer_id = ?1
                  ORDER BY rowid",
            )?;
            let rows = statement
                .query_map([CURSOR_CONSUMER_ID], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })
        .expect("Freshness Runs")
    }

    fn freshness_attempt_count(db: &Database) -> i64 {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM narrative_extraction_attempts attempt
                   JOIN narrative_extraction_tasks task ON task.id = attempt.task_id
                   JOIN narrative_extraction_runs run ON run.id = task.run_id
                  WHERE run.consumer_id = ?1",
                [CURSOR_CONSUMER_ID],
                |row| row.get(0),
            )?)
        })
        .expect("Freshness Attempt count")
    }

    const CONTENDED_CODE: &str = "NEX_INCREMENTAL_FRESHNESS_PUBLISH_CONTENDED";
    const EXHAUSTED_CODE: &str = "NEX_INCREMENTAL_FRESHNESS_RETRY_EXHAUSTED";

    #[test]
    fn publish_race_on_the_last_attempt_closes_the_run_and_returns_the_reservation() {
        let db = fixture_db();
        let contended = lose_race_on_last_attempt(&db);
        assert!(
            contended
                .to_string()
                .contains("NEX_INCREMENTAL_FRESHNESS_SOURCE_CHANGED"),
            "the guard's message is kept: {contended}"
        );
        assert_eq!(contended.project_id(), PROJECT_ID);
        assert_eq!(contended.through_sequence_inclusive(), 1);
        assert_eq!(
            latest_attempt(&db),
            (
                "failed".to_owned(),
                Some(CONTENDED_CODE.to_owned()),
                Some("terminal".to_owned()),
            )
        );
        db.with_conn(|conn| {
            let (task_status, next_attempt_at): (String, Option<String>) = conn.query_row(
                "SELECT task.status, attempt.next_attempt_at
                   FROM narrative_extraction_tasks task
                   JOIN narrative_extraction_attempts attempt ON attempt.task_id = task.id
                  WHERE task.run_id = ?1
                  ORDER BY attempt.attempt_number DESC LIMIT 1",
                [contended.run_id()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(task_status, "failed");
            assert_eq!(next_attempt_at, None, "a terminal Attempt has no next time");
            let (reserved, lease_owner, last_error): (Option<i64>, Option<String>, Option<String>) =
                conn.query_row(
                    "SELECT reserved_through_sequence, lease_owner, last_error
                       FROM narrative_change_cursors
                      WHERE project_id = ?1 AND consumer_id = ?2",
                    params![PROJECT_ID, CURSOR_CONSUMER_ID],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )?;
            assert_eq!(reserved, None);
            assert_eq!(lease_owner, None);
            assert!(
                last_error
                    .as_deref()
                    .is_some_and(|error| error.contains("SOURCE_CHANGED")),
                "the cursor keeps the last error: {last_error:?}"
            );
            Ok(())
        })
        .expect("inspect the closed Run");
        assert_eq!(
            freshness_runs(&db),
            vec![("failed".to_owned(), Some(CONTENDED_CODE.to_owned()))],
            "the Run is failed with the contended reason, not a dead-letter"
        );
        assert_eq!(
            freshness_cursor(&db),
            (0, None),
            "the range is returned, not acknowledged and not skipped"
        );
    }

    #[test]
    fn a_contended_run_is_replaced_and_the_next_cycle_publishes_the_range() {
        let db = fixture_db();
        let contended = lose_race_on_last_attempt(&db);
        let outcome = run_incremental_freshness_cycle(&db)
            .expect("once the writes stop the next cycle catches up");
        let IncrementalFreshnessCycleOutcome::Processed(summary) = outcome else {
            panic!("the next cycle must publish the returned range: {outcome:?}");
        };
        assert_ne!(summary.run_id, contended.run_id(), "a new Run owns it");
        assert_eq!(summary.from_sequence_exclusive, 0);
        assert_eq!(
            summary.through_sequence_inclusive, 2,
            "the new Run also covers the foreground write's Feed event"
        );
        assert_eq!(freshness_cursor(&db), (2, None), "the cursor advances");
        let runs = freshness_runs(&db);
        assert_eq!(runs.len(), 2);
        assert_eq!(runs[0].1.as_deref(), Some(CONTENDED_CODE));
        assert_eq!(runs[1].0, "completed");
    }

    #[test]
    fn repeated_contention_keeps_replacing_runs_and_catches_up_when_the_writes_stop() {
        let db = fixture_db();
        let first = lose_race_on_last_attempt(&db);
        let second = lose_race_on_last_attempt(&db);
        assert_ne!(first.run_id(), second.run_id());
        assert_eq!(freshness_cursor(&db), (0, None));
        let outcome = run_incremental_freshness_cycle(&db).expect("writes have stopped");
        assert!(
            matches!(outcome, IncrementalFreshnessCycleOutcome::Processed(_)),
            "{outcome:?}"
        );
        assert_eq!(freshness_cursor(&db), (3, None));
        let runs = freshness_runs(&db);
        assert_eq!(runs.len(), 3, "{runs:?}");
        assert!(
            runs.iter()
                .all(|(_, reason)| reason.as_deref() != Some(EXHAUSTED_CODE)),
            "contention never dead-letters: {runs:?}"
        );
        assert_eq!(
            freshness_attempt_count(&db),
            2 * MAX_ATTEMPTS_PER_BATCH + 1,
            "three Attempts per contended Run, then one that publishes"
        );
    }

    #[test]
    fn a_contended_close_defers_its_project_so_another_project_progresses() {
        let db = fixture_db();
        lose_race_on_last_attempt(&db);
        // The other project's only pending event is later in the Feed than the
        // contended project's range, so ordering by the oldest pending
        // sequence alone would pick the contended project first every time.
        seed_held_project(&db);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_change_events SET canonical_sequence = 10
                  WHERE project_id = ?1",
                [HELD_PROJECT_ID],
            )?;
            conn.execute(
                "UPDATE narrative_change_transactions SET source_change_event_sequence = 10
                  WHERE project_id = ?1",
                [HELD_PROJECT_ID],
            )?;
            conn.execute(
                "UPDATE change_events SET sequence = 10 WHERE project_id = ?1",
                [HELD_PROJECT_ID],
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("move the other project's event after the contended range");
        // Contention keeps going: the next race is armed, yet the other
        // project is served first and the contended one right after.
        let mut order = Vec::new();
        let _race = arm_scene_publish_race_with_feed_write(&db);
        for _ in 0..2 {
            let IncrementalFreshnessCycleOutcome::Processed(summary) =
                run_incremental_freshness_cycle(&db).expect("both projects stay runnable")
            else {
                panic!("a pending project must be processed");
            };
            order.push(summary.project_id);
        }
        assert_eq!(
            order,
            vec![HELD_PROJECT_ID.to_owned(), PROJECT_ID.to_owned()],
            "the other project progresses before the project that just closed contended"
        );
        assert!(matches!(
            run_incremental_freshness_cycle(&db).expect("drained"),
            IncrementalFreshnessCycleOutcome::Idle
        ));
    }

    #[test]
    fn a_last_attempt_guard_race_without_a_feed_advance_keeps_the_dead_letter_path() {
        let db = fixture_db();
        lose_race_as_requeue(&db, MAX_ATTEMPTS_PER_BATCH - 1);
        // The Source changed but the Change Feed did not move: a deterministic
        // evaluation/publication mismatch looks like this, so it must stay
        // visible instead of becoming an unbounded stream of closed Runs.
        let _race = arm_scene_publish_race(&db);
        let error = run_incremental_freshness_cycle(&db).expect_err("raced last attempt");
        assert!(
            error
                .downcast_ref::<IncrementalFreshnessCycleContended>()
                .is_none()
                && error
                    .downcast_ref::<IncrementalFreshnessCycleRequeued>()
                    .is_none(),
            "no Feed advance, no contended close: {error:#}"
        );
        assert!(format!("{error:#}").contains("NEX_INCREMENTAL_FRESHNESS_SOURCE_CHANGED"));
        assert_eq!(
            latest_attempt(&db),
            (
                "failed".to_owned(),
                Some(EXHAUSTED_CODE.to_owned()),
                Some("terminal".to_owned()),
            )
        );
        assert_eq!(
            freshness_runs(&db),
            vec![("failed".to_owned(), Some(EXHAUSTED_CODE.to_owned()))]
        );
        let (_, active_run_id) = freshness_cursor(&db);
        assert!(active_run_id.is_some(), "a dead-letter keeps its reservation");
        assert!(matches!(
            run_incremental_freshness_cycle(&db).expect("a dead-letter is idle"),
            IncrementalFreshnessCycleOutcome::Idle
        ));
    }

    #[test]
    fn a_feed_write_before_the_last_attempt_is_not_evidence_for_that_attempt() {
        let db = fixture_db();
        // A Feed event lands between attempts 1 and 2, then the Source changes
        // without a new Feed event on the last attempt: the head moved before
        // that Attempt was claimed, so it does not count for it.
        {
            let _race = arm_scene_publish_race_with_feed_write(&db);
            let error = run_incremental_freshness_cycle(&db).expect_err("attempt 1");
            assert!(error
                .downcast_ref::<IncrementalFreshnessCycleRequeued>()
                .is_some());
        }
        lose_race_as_requeue(&db, MAX_ATTEMPTS_PER_BATCH - 2);
        let _race = arm_scene_publish_race(&db);
        let error = run_incremental_freshness_cycle(&db).expect_err("raced last attempt");
        assert!(
            error
                .downcast_ref::<IncrementalFreshnessCycleContended>()
                .is_none(),
            "{error:#}"
        );
        assert_eq!(
            freshness_runs(&db),
            vec![("failed".to_owned(), Some(EXHAUSTED_CODE.to_owned()))]
        );
    }

    #[test]
    fn a_last_attempt_failure_that_is_not_a_guard_race_stays_a_dead_letter() {
        struct StopAtPublish;
        impl GraphWorkControl for StopAtPublish {
            fn check(&mut self, stage: GraphWorkStage) -> anyhow::Result<()> {
                anyhow::ensure!(
                    stage != GraphWorkStage::Publish,
                    "NEX_VALIDATION_TERMINATED:workspace-transition-in-progress"
                );
                Ok(())
            }
        }
        let db = fixture_db();
        lose_race_as_requeue(&db, MAX_ATTEMPTS_PER_BATCH - 1);
        let mut control = StopAtPublish;
        let error = db
            .with_background_connection_priority(|| {
                run_serialized_cycle_with_control(&db, None, Some(&mut control))
            })
            .expect_err("a lifecycle stop on the last attempt fails the cycle");
        assert!(format!("{error:#}").contains("NEX_VALIDATION_TERMINATED"));
        assert!(
            error
                .downcast_ref::<IncrementalFreshnessCycleContended>()
                .is_none()
                && error
                    .downcast_ref::<IncrementalFreshnessCycleRequeued>()
                    .is_none(),
            "only a guard race is typed: {error:#}"
        );
        assert_eq!(
            latest_attempt(&db),
            (
                "failed".to_owned(),
                Some(EXHAUSTED_CODE.to_owned()),
                Some("terminal".to_owned()),
            )
        );
        assert_eq!(
            freshness_runs(&db),
            vec![("failed".to_owned(), Some(EXHAUSTED_CODE.to_owned()))]
        );
        let run_id = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT active_run_id FROM narrative_change_cursors
                      WHERE project_id = ?1 AND consumer_id = ?2",
                    params![PROJECT_ID, CURSOR_CONSUMER_ID],
                    |row| row.get::<_, Option<String>>(0),
                )?)
            })
            .expect("cursor reservation");
        assert!(run_id.is_some(), "a dead-letter keeps its reservation");
        assert!(matches!(
            run_incremental_freshness_cycle(&db).expect("a dead-letter is idle"),
            IncrementalFreshnessCycleOutcome::Idle
        ));
    }

    #[test]
    fn a_wrapped_guard_error_on_the_last_attempt_is_not_a_contended_close() {
        let db = fixture_db();
        lose_race_as_requeue(&db, MAX_ATTEMPTS_PER_BATCH - 1);
        let reservation = db
            .with_conn_mut(|conn| {
                with_immediate_transaction(conn, |conn| reserve_or_resume_batch_in_tx(conn, None))
            })
            .expect("resume the requeued range");
        let ReservationOutcome::Claimed(batch) = reservation else {
            panic!("the requeued range must be claimed again");
        };
        db.with_conn(|conn| append_scene_feed_event(conn, 2))
            .expect("a foreground write advances the Feed after the claim");
        let wrapped = publish_guard_conflict(
            "NEX_INCREMENTAL_FRESHNESS_SOURCE_CHANGED: 'x' changed after evaluation".to_owned(),
        )
        .context("NEX_DB_TRANSACTION_CLEANUP_UNPROVEN: rollback did not restore autocommit");
        assert_eq!(
            requeue_after_failure(&db, &batch, &wrapped).expect("requeue"),
            RequeueOutcome::Terminal,
            "a guard error that a failed cleanup wrapped stays on the recovery path"
        );
        assert_eq!(
            freshness_runs(&db),
            vec![("failed".to_owned(), Some(EXHAUSTED_CODE.to_owned()))]
        );
    }

    #[test]
    fn a_last_attempt_guard_race_that_another_owner_ended_is_not_a_contended_close() {
        let db = fixture_db();
        lose_race_as_requeue(&db, MAX_ATTEMPTS_PER_BATCH - 1);
        let _race = publish_race_for_test::arm(&db, |db| {
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE tree_nodes SET version = version + 1
                      WHERE id = ?1 AND project_id = ?2",
                    params![SCENE_ID, PROJECT_ID],
                )?;
                let head = current_feed_head(conn, PROJECT_ID)?;
                append_scene_feed_event(conn, head + 1)?;
                conn.execute(
                    "UPDATE narrative_extraction_attempts SET status = 'failed'
                      WHERE status = 'running'",
                    [],
                )?;
                Ok(())
            })
            .expect("race the guard and end the Attempt elsewhere");
        });
        let error = run_incremental_freshness_cycle(&db).expect_err("raced publication");
        assert!(format!("{error:#}").contains("NEX_INCREMENTAL_FRESHNESS_SOURCE_CHANGED"));
        assert!(
            error
                .downcast_ref::<IncrementalFreshnessCycleContended>()
                .is_none()
                && error
                    .downcast_ref::<IncrementalFreshnessCycleRequeued>()
                    .is_none(),
            "an unapplied requeue is never typed: {error:#}"
        );
        assert_eq!(
            freshness_runs(&db),
            vec![("running".to_owned(), None)],
            "nothing was closed"
        );
    }

    /// The raced cycle is a typed, durable requeue whose message carries
    /// `code`, and the next cycle publishes the same range.
    fn assert_requeued_then_published(db: &Database, code: &str) {
        let error =
            run_incremental_freshness_cycle(db).expect_err("a raced publication never commits");
        let requeued = error
            .downcast_ref::<IncrementalFreshnessCycleRequeued>()
            .unwrap_or_else(|| panic!("{code} must be the typed requeue: {error:#}"));
        assert!(
            requeued.to_string().contains(code),
            "the {code} guard caught the race: {requeued}"
        );
        assert_eq!(
            latest_attempt(db),
            (
                "failed".to_owned(),
                Some("NEX_INCREMENTAL_FRESHNESS_RETRYABLE".to_owned()),
                Some("retryable".to_owned()),
            )
        );
        assert_eq!(
            freshness_cursor(db),
            (0, Some(requeued.run_id().to_owned()))
        );
        let outcome = run_incremental_freshness_cycle(db).expect("the next cycle resumes");
        assert!(
            matches!(
                outcome,
                IncrementalFreshnessCycleOutcome::Processed(ref summary)
                    if summary.run_id == requeued.run_id()
            ),
            "the next cycle publishes the requeued range: {outcome:?}"
        );
        assert_eq!(freshness_cursor(db), (1, None));
    }

    #[test]
    fn edge_redeclared_during_publication_is_a_typed_requeue() {
        let db = fixture_db();
        let _race = publish_race_for_test::arm(&db, |db| {
            db.with_conn(|conn| {
                let replacement_run_id = "consumer-run-c2-1-phase-cas-raced";
                seed_completed_consumer_run(conn, replacement_run_id)?;
                conn.execute(
                    r#"UPDATE narrative_dependency_edges
                        SET read_set_json = '["v99@2026-08-19T00:00:03.000Z"]',
                            owning_run_id = ?1
                      WHERE id = ?2 AND project_id = ?3"#,
                    params![replacement_run_id, EDGE_ID, PROJECT_ID],
                )?;
                Ok(())
            })
            .expect("redeclare the Edge between evaluation and publication");
        });
        assert_requeued_then_published(&db, "NEX_INCREMENTAL_FRESHNESS_EDGE_CHANGED");
    }

    #[test]
    fn producer_epoch_changed_during_publication_is_a_typed_requeue() {
        let db = fixture_db();
        let _race = publish_race_for_test::arm(&db, |db| {
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE narrative_extraction_runs SET semantic_epoch_id = NULL
                      WHERE id = ?1 AND project_id = ?2",
                    params![CONSUMER_RUN_ID, PROJECT_ID],
                )?;
                Ok(())
            })
            .expect("move the producer Epoch between evaluation and publication");
        });
        assert_requeued_then_published(&db, "NEX_SEMANTIC_EPOCH_CHANGED");
    }

    #[test]
    fn a_guard_race_whose_attempt_another_owner_ended_is_not_a_requeue() {
        let db = fixture_db();
        let _race = publish_race_for_test::arm(&db, |db| {
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE tree_nodes SET version = version + 1
                      WHERE id = ?1 AND project_id = ?2",
                    params![SCENE_ID, PROJECT_ID],
                )?;
                conn.execute(
                    "UPDATE narrative_extraction_attempts SET status = 'failed'
                      WHERE status = 'running'",
                    [],
                )?;
                Ok(())
            })
            .expect("race the guard and end the Attempt elsewhere");
        });
        let error = run_incremental_freshness_cycle(&db).expect_err("raced publication");
        assert!(format!("{error:#}").contains("NEX_INCREMENTAL_FRESHNESS_SOURCE_CHANGED"));
        assert!(
            error
                .downcast_ref::<IncrementalFreshnessCycleRequeued>()
                .is_none(),
            "an unapplied requeue is never reported as one: {error:#}"
        );
    }

    #[test]
    fn only_an_unwrapped_guard_conflict_is_a_publish_race() {
        let guard = publish_guard_conflict(
            "NEX_INCREMENTAL_FRESHNESS_TYPED_SOURCE_CHANGED: 'x' changed after evaluation"
                .to_owned(),
        );
        assert!(is_publish_guard_race(&guard));
        let unproven = publish_guard_conflict(
            "NEX_INCREMENTAL_FRESHNESS_SOURCE_CHANGED: 'x' changed after evaluation".to_owned(),
        )
        .context("NEX_DB_TRANSACTION_CLEANUP_UNPROVEN: rollback did not restore autocommit");
        assert!(
            unproven.downcast_ref::<PublishGuardConflict>().is_some(),
            "downcast_ref alone would see through the cleanup context"
        );
        assert!(
            !is_publish_guard_race(&unproven),
            "an unproven cleanup stays on the recovery path"
        );
        assert!(!is_publish_guard_race(&anyhow::anyhow!(
            "NEX_INCREMENTAL_FRESHNESS_SOURCE_CHANGED: untyped"
        )));
    }

    #[test]
    fn a_dropped_publish_race_guard_never_fires() {
        let db = fixture_db();
        drop(arm_scene_publish_race(&db));
        let outcome = run_incremental_freshness_cycle(&db).expect("no race after the guard drops");
        assert!(matches!(
            outcome,
            IncrementalFreshnessCycleOutcome::Processed(_)
        ));
    }

    #[test]
    fn a_non_guard_publication_failure_is_not_a_requeue() {
        struct StopAtPublish;
        impl GraphWorkControl for StopAtPublish {
            fn check(&mut self, stage: GraphWorkStage) -> anyhow::Result<()> {
                anyhow::ensure!(
                    stage != GraphWorkStage::Publish,
                    "NEX_VALIDATION_TERMINATED:workspace-transition-in-progress"
                );
                Ok(())
            }
        }
        let db = fixture_db();
        let mut control = StopAtPublish;
        let error = db
            .with_background_connection_priority(|| {
                run_serialized_cycle_with_control(&db, None, Some(&mut control))
            })
            .expect_err("a lifecycle stop at publication fails the cycle");
        assert!(
            error
                .downcast_ref::<IncrementalFreshnessCycleRequeued>()
                .is_none(),
            "only a publication guard race is a requeue: {error:#}"
        );
        assert!(format!("{error:#}").contains("NEX_VALIDATION_TERMINATED"));
    }

    #[test]
    fn publish_rejects_a_scene_source_token_changed_after_evaluation() {
        let db = fixture_db();
        let (batch, plan) = reserve_and_evaluate(&db);

        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes
                    SET version = version + 1, updated_at = '2026-08-19T00:00:03.000Z'
                  WHERE id = ?1 AND project_id = ?2",
                params![SCENE_ID, PROJECT_ID],
            )?;
            Ok(())
        })
        .expect("mutate live Source after evaluation");

        let error = db
            .with_conn_mut(|conn| {
                with_immediate_transaction(conn, |conn| publish_batch_in_tx(conn, &batch, &plan))
            })
            .expect_err("source CAS must reject a stale evaluation plan");
        assert!(
            format!("{error:#}").contains("NEX_INCREMENTAL_FRESHNESS_SOURCE_CHANGED"),
            "unexpected publish failure: {error:#}"
        );
        assert_publish_rolled_back(&db, &batch);
    }

    #[test]
    fn incremental_feed_skips_reserved_semantic_index_without_mutating_any_surface() {
        let db = fixture_db();
        let (semantic_existing_edge_id, semantic_absent_edge_id) = db
            .with_conn(|conn| {
                conn.execute(
                    "INSERT INTO narrative_semantic_index_metadata
                        (project_id, index_key, generation, built_at, source_digest,
                         dependency_set_digest, dirty_cache_flag)
                     VALUES (?1, 'lexical', 7, '2026-08-15T00:00:00.000Z',
                             'source-before', 'dependency-before', 0)",
                    params![PROJECT_ID],
                )?;
                let existing = record_dependency_edge_in_tx(
                    conn,
                    PROJECT_ID,
                    "semantic-index",
                    "lexical-existing",
                    &format!("project:scene:{SCENE_ID}"),
                    r#"["/body"]"#,
                    None,
                    None,
                    OCCURRED_AT,
                )?;
                let absent = record_dependency_edge_in_tx(
                    conn,
                    PROJECT_ID,
                    "semantic-index",
                    "lexical-absent",
                    &format!("project:scene:{SCENE_ID}"),
                    r#"["/content"]"#,
                    None,
                    None,
                    OCCURRED_AT,
                )?;
                conn.execute(
                    "INSERT INTO narrative_dependency_edge_states
                        (edge_id, project_id, evidence_freshness, reason_code, build_action,
                         evaluated_at_epoch_id, evaluated_at)
                     VALUES (?1, ?2, 'stale', 'source-revision-changed',
                             'rebuild-required', ?3, '2026-08-15T00:00:02.000Z')",
                    params![existing, PROJECT_ID, EPOCH_ID],
                )?;
                conn.execute(
                    "INSERT INTO narrative_consumer_freshness
                        (project_id, consumer_kind, consumer_key, evidence_freshness,
                         build_action, semantic_epoch_id, last_evaluated_run_id, updated_at)
                     VALUES (?1, 'semantic-index', 'lexical-existing', 'stale',
                             'rebuild-required', ?2, 'previous-run', '2026-08-15T00:00:02.000Z')",
                    params![PROJECT_ID, EPOCH_ID],
                )?;
                Ok::<_, anyhow::Error>((existing, absent))
            })
            .expect("seed reserved Semantic Index Feed fixture");

        let before = db
            .with_conn(|conn| {
                let existing_state: (String, Option<String>, String, String, String) = conn
                    .query_row(
                        "SELECT evidence_freshness, reason_code, build_action,
                                evaluated_at_epoch_id, evaluated_at
                           FROM narrative_dependency_edge_states
                          WHERE edge_id = ?1",
                        params![semantic_existing_edge_id],
                        |row| {
                            Ok((
                                row.get(0)?,
                                row.get(1)?,
                                row.get(2)?,
                                row.get(3)?,
                                row.get(4)?,
                            ))
                        },
                    )?;
                let existing_freshness: (String, String, String, Option<String>, String) = conn
                    .query_row(
                        "SELECT evidence_freshness, build_action, semantic_epoch_id,
                                last_evaluated_run_id, updated_at
                           FROM narrative_consumer_freshness
                          WHERE project_id = ?1 AND consumer_kind = 'semantic-index'
                            AND consumer_key = 'lexical-existing'",
                        params![PROJECT_ID],
                        |row| {
                            Ok((
                                row.get(0)?,
                                row.get(1)?,
                                row.get(2)?,
                                row.get(3)?,
                                row.get(4)?,
                            ))
                        },
                    )?;
                let edge_snapshot: (String, String) = conn.query_row(
                    "SELECT consumer_key, read_set_json
                       FROM narrative_dependency_edges WHERE id = ?1",
                    params![semantic_existing_edge_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                let metadata: (i64, String, String, i64) = conn.query_row(
                    "SELECT generation, source_digest, dependency_set_digest, dirty_cache_flag
                       FROM narrative_semantic_index_metadata
                      WHERE project_id = ?1 AND index_key = 'lexical'",
                    params![PROJECT_ID],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )?;
                let finding_count: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM narrative_maintenance_finding_observations
                      WHERE project_id = ?1 AND finding_key LIKE 'semantic-index:%'",
                    params![PROJECT_ID],
                    |row| row.get(0),
                )?;
                Ok::<_, anyhow::Error>((
                    existing_state,
                    existing_freshness,
                    edge_snapshot,
                    metadata,
                    finding_count,
                ))
            })
            .expect("capture reserved surfaces before Feed cycle");

        let outcome = run_incremental_freshness_cycle(&db).expect("run incremental Feed cycle");
        let IncrementalFreshnessCycleOutcome::Processed(summary) = outcome else {
            panic!("the fixture Feed must produce one processed cycle");
        };
        assert_eq!(summary.affected_edge_count, 1);
        assert_eq!(summary.affected_consumer_count, 1);

        db.with_conn(|conn| {
            let after_state: (String, Option<String>, String, String, String) = conn.query_row(
                "SELECT evidence_freshness, reason_code, build_action,
                        evaluated_at_epoch_id, evaluated_at
                   FROM narrative_dependency_edge_states WHERE edge_id = ?1",
                params![semantic_existing_edge_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )?;
            assert_eq!(after_state, before.0);
            let after_freshness: (String, String, String, Option<String>, String) = conn
                .query_row(
                    "SELECT evidence_freshness, build_action, semantic_epoch_id,
                            last_evaluated_run_id, updated_at
                       FROM narrative_consumer_freshness
                      WHERE project_id = ?1 AND consumer_kind = 'semantic-index'
                        AND consumer_key = 'lexical-existing'",
                    params![PROJECT_ID],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                        ))
                    },
                )?;
            assert_eq!(after_freshness, before.1);
            let absent_edge_state_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM narrative_dependency_edge_states WHERE edge_id = ?1",
                params![semantic_absent_edge_id],
                |row| row.get(0),
            )?;
            let absent_freshness_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM narrative_consumer_freshness
                  WHERE project_id = ?1 AND consumer_kind = 'semantic-index'
                    AND consumer_key = 'lexical-absent'",
                params![PROJECT_ID],
                |row| row.get(0),
            )?;
            assert_eq!(absent_edge_state_count, 0);
            assert_eq!(absent_freshness_count, 0);
            let edge_snapshot: (String, String) = conn.query_row(
                "SELECT consumer_key, read_set_json
                   FROM narrative_dependency_edges WHERE id = ?1",
                params![semantic_existing_edge_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(edge_snapshot, before.2);
            let metadata: (i64, String, String, i64) = conn.query_row(
                "SELECT generation, source_digest, dependency_set_digest, dirty_cache_flag
                   FROM narrative_semantic_index_metadata
                  WHERE project_id = ?1 AND index_key = 'lexical'",
                params![PROJECT_ID],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?;
            assert_eq!(metadata, before.3);
            let finding_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM narrative_maintenance_finding_observations
                  WHERE project_id = ?1 AND finding_key LIKE 'semantic-index:%'",
                params![PROJECT_ID],
                |row| row.get(0),
            )?;
            assert_eq!(finding_count, before.4);
            let supported_freshness: String = conn.query_row(
                "SELECT evidence_freshness FROM narrative_consumer_freshness
                  WHERE project_id = ?1 AND consumer_kind = 'narrative-extraction-run'
                    AND consumer_key = ?2",
                params![PROJECT_ID, CONSUMER_RUN_ID],
                |row| row.get(0),
            )?;
            assert_eq!(supported_freshness, "stale");
            let acknowledged: i64 = conn.query_row(
                "SELECT acknowledged_through_sequence FROM narrative_change_cursors
                  WHERE project_id = ?1 AND consumer_id = ?2",
                params![PROJECT_ID, CURSOR_CONSUMER_ID],
                |row| row.get(0),
            )?;
            assert_eq!(acknowledged, 1, "Feed cycle must acknowledge its range");
            Ok::<_, anyhow::Error>(())
        })
        .expect("reserved surfaces must remain unchanged after Feed cycle");
    }

    #[test]
    fn evaluation_deduplicates_source_state_guards_for_shared_proposal_revisions() {
        let db = fixture_db();
        db.with_conn(|conn| {
            use super::super::dependency_edges::{
                record_dependency_edge_in_tx, PROPOSAL_REVISION_CONSUMER_KIND,
            };

            conn.execute(
                "DELETE FROM narrative_dependency_edges WHERE id = ?1 AND project_id = ?2",
                params![EDGE_ID, PROJECT_ID],
            )?;
            let source_object_identity = format!("project:scene:{SCENE_ID}");
            for revision_id in [
                "revision-c2-1-phase-cas-shared-1",
                "revision-c2-1-phase-cas-shared-2",
            ] {
                record_dependency_edge_in_tx(
                    conn,
                    PROJECT_ID,
                    PROPOSAL_REVISION_CONSUMER_KIND,
                    revision_id,
                    &source_object_identity,
                    r#"["v1@2026-08-19T00:00:01.000Z"]"#,
                    None,
                    Some(CONSUMER_RUN_ID),
                    OCCURRED_AT,
                )?;
            }
            Ok(())
        })
        .expect("seed two writer-valid Proposal Revision Edges sharing the Source and owning Run");

        let (_batch, plan) = reserve_and_evaluate_batch(&db);
        assert_eq!(plan.affected_edge_count, 2);
        assert_eq!(plan.edge_declaration_guards.len(), 2);
        assert_eq!(plan.source_state_guards.len(), 1);
        assert_eq!(plan.producer_epoch_guards.len(), 2);
    }

    #[test]
    fn publish_rejects_an_edge_redeclared_after_evaluation() {
        let db = fixture_db();
        let (batch, plan) = reserve_and_evaluate(&db);

        db.with_conn(|conn| {
            let replacement_run_id = "consumer-run-c2-1-phase-cas-redeclared";
            seed_completed_consumer_run(conn, replacement_run_id)?;
            conn.execute(
                r#"UPDATE narrative_dependency_edges
                    SET read_set_json = '["v99@2026-08-19T00:00:03.000Z"]',
                        owning_run_id = ?1
                  WHERE id = ?2 AND project_id = ?3"#,
                params![replacement_run_id, EDGE_ID, PROJECT_ID],
            )?;
            Ok(())
        })
        .expect("redeclare Dependency Edge after evaluation");

        let error = db
            .with_conn_mut(|conn| {
                with_immediate_transaction(conn, |conn| publish_batch_in_tx(conn, &batch, &plan))
            })
            .expect_err("edge CAS must reject a stale evaluation plan");
        assert!(
            format!("{error:#}").contains("NEX_INCREMENTAL_FRESHNESS_EDGE_CHANGED"),
            "unexpected publish failure: {error:#}"
        );
        assert_publish_rolled_back(&db, &batch);
    }

    #[test]
    fn publish_rejects_an_unknown_consumer_edge_redeclared_after_evaluation() {
        let db = fixture_db();
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_dependency_edges
                    SET consumer_kind = 'application-contribution',
                        consumer_key = 'reserved-consumer',
                        owning_run_id = NULL
                  WHERE id = ?1 AND project_id = ?2",
                params![EDGE_ID, PROJECT_ID],
            )?;
            Ok(())
        })
        .expect("seed a reserved Consumer Edge");
        let (batch, plan) = reserve_and_evaluate(&db);

        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_dependency_edges
                    SET read_set_json = '[\"v99@2026-08-19T00:00:03.000Z\"]'
                  WHERE id = ?1 AND project_id = ?2",
                params![EDGE_ID, PROJECT_ID],
            )?;
            Ok(())
        })
        .expect("redeclare the reserved Consumer Edge after evaluation");

        let error = db
            .with_conn_mut(|conn| {
                with_immediate_transaction(conn, |conn| publish_batch_in_tx(conn, &batch, &plan))
            })
            .expect_err("unknown Consumer Edge CAS must reject a stale plan");
        assert!(
            format!("{error:#}").contains("NEX_INCREMENTAL_FRESHNESS_EDGE_CHANGED"),
            "unexpected publish failure: {error:#}"
        );
        assert_publish_rolled_back(&db, &batch);
    }

    #[test]
    fn publish_commits_v1_and_discards_shadow_when_a_new_affected_v2_head_appears() {
        let db = fixture_db();
        let (batch, plan) = reserve_and_evaluate(&db);
        seed_shadow_head(
            &db,
            CONSUMER_RUN_ID,
            &format!("project:scene:{SCENE_ID}"),
            0,
            1,
        );

        let drift = db
            .with_conn_mut(|conn| {
                with_immediate_transaction(conn, |conn| publish_batch_in_tx(conn, &batch, &plan))
            })
            .expect("a new affected V2 head is drift, not a V1 failure")
            .expect("shadow drift must be reported alongside the committed V1 publication");
        assert!(
            drift.contains("NEX_V2_SHADOW_DECLARATION_INPUT_CHANGED"),
            "unexpected drift diagnostic: {drift}"
        );
        db.with_conn(|conn| {
            let acknowledged: i64 = conn.query_row(
                "SELECT acknowledged_through_sequence
                   FROM narrative_change_cursors
                  WHERE project_id = ?1 AND consumer_id = ?2",
                params![PROJECT_ID, CURSOR_CONSUMER_ID],
                |row| row.get(0),
            )?;
            anyhow::ensure!(acknowledged == 1, "the V1 cursor must be acknowledged");
            Ok::<_, anyhow::Error>(())
        })
        .expect("inspect V1 acknowledgement after shadow drift");
    }

    #[test]
    fn publish_commits_v1_and_discards_shadow_when_an_affected_v2_head_changes() {
        let db = fixture_db();
        seed_shadow_head(
            &db,
            CONSUMER_RUN_ID,
            &format!("project:scene:{SCENE_ID}"),
            0,
            1,
        );
        let (batch, plan) = reserve_and_evaluate(&db);
        seed_shadow_head(
            &db,
            CONSUMER_RUN_ID,
            &format!("project:scene:{SCENE_ID}"),
            1,
            2,
        );

        let drift = db
            .with_conn_mut(|conn| {
                with_immediate_transaction(conn, |conn| publish_batch_in_tx(conn, &batch, &plan))
            })
            .expect("a changed affected V2 head is drift, not a V1 failure")
            .expect("shadow drift must be reported alongside the committed V1 publication");
        assert!(
            drift.contains("NEX_V2_SHADOW_DECLARATION_INPUT_CHANGED"),
            "unexpected drift diagnostic: {drift}"
        );
        db.with_conn(|conn| {
            let acknowledged: i64 = conn.query_row(
                "SELECT acknowledged_through_sequence
                   FROM narrative_change_cursors
                  WHERE project_id = ?1 AND consumer_id = ?2",
                params![PROJECT_ID, CURSOR_CONSUMER_ID],
                |row| row.get(0),
            )?;
            anyhow::ensure!(acknowledged == 1, "the V1 cursor must be acknowledged");
            Ok::<_, anyhow::Error>(())
        })
        .expect("inspect V1 acknowledgement after shadow drift");
    }

    #[test]
    fn publish_commits_v1_and_discards_shadow_on_new_project_wide_v2_head() {
        let db = fixture_db();
        mark_component_schema_change(&db);
        let (batch, plan) = reserve_and_evaluate(&db);
        assert_eq!(
            plan.v2_shadow_scope,
            V2ShadowSelectionScope::ComponentSchemaGlobal
        );
        seed_component_shadow_head(&db, PROJECT_ID, CONSUMER_RUN_ID, 0, 1);

        let drift = db
            .with_conn_mut(|conn| {
                with_immediate_transaction(conn, |conn| publish_batch_in_tx(conn, &batch, &plan))
            })
            .expect("a new project-wide V2 head is drift, not a V1 failure")
            .expect("shadow drift must be reported alongside the committed V1 publication");
        assert!(
            drift.contains("NEX_V2_SHADOW_DECLARATION_INPUT_CHANGED"),
            "unexpected drift diagnostic: {drift}"
        );
        db.with_conn(|conn| {
            let acknowledged: i64 = conn.query_row(
                "SELECT acknowledged_through_sequence
                   FROM narrative_change_cursors
                  WHERE project_id = ?1 AND consumer_id = ?2",
                params![PROJECT_ID, CURSOR_CONSUMER_ID],
                |row| row.get(0),
            )?;
            anyhow::ensure!(acknowledged == 1, "the V1 cursor must be acknowledged");
            Ok::<_, anyhow::Error>(())
        })
        .expect("inspect V1 acknowledgement after shadow drift");
    }

    #[test]
    fn publish_commits_v1_and_discards_shadow_on_changed_project_wide_v2_head() {
        let db = fixture_db();
        mark_component_schema_change(&db);
        seed_component_shadow_head(&db, PROJECT_ID, CONSUMER_RUN_ID, 0, 1);
        let (batch, plan) = reserve_and_evaluate(&db);
        seed_component_shadow_head(&db, PROJECT_ID, CONSUMER_RUN_ID, 1, 2);

        let drift = db
            .with_conn_mut(|conn| {
                with_immediate_transaction(conn, |conn| publish_batch_in_tx(conn, &batch, &plan))
            })
            .expect("a changed project-wide V2 head is drift, not a V1 failure")
            .expect("shadow drift must be reported alongside the committed V1 publication");
        assert!(
            drift.contains("NEX_V2_SHADOW_DECLARATION_INPUT_CHANGED"),
            "unexpected drift diagnostic: {drift}"
        );
        db.with_conn(|conn| {
            let acknowledged: i64 = conn.query_row(
                "SELECT acknowledged_through_sequence
                   FROM narrative_change_cursors
                  WHERE project_id = ?1 AND consumer_id = ?2",
                params![PROJECT_ID, CURSOR_CONSUMER_ID],
                |row| row.get(0),
            )?;
            anyhow::ensure!(acknowledged == 1, "the V1 cursor must be acknowledged");
            Ok::<_, anyhow::Error>(())
        })
        .expect("inspect V1 acknowledgement after shadow drift");
    }

    #[test]
    fn unrelated_project_v2_head_drift_does_not_block_component_schema_publication() {
        let db = fixture_db();
        mark_component_schema_change(&db);
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title) VALUES ('unrelated-project', 'Unrelated')",
                [],
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("seed unrelated project");
        let (batch, plan) = reserve_and_evaluate(&db);
        seed_component_shadow_head(&db, "unrelated-project", "unrelated-consumer", 0, 1);

        let drift = db
            .with_conn_mut(|conn| {
                with_immediate_transaction(conn, |conn| publish_batch_in_tx(conn, &batch, &plan))
            })
            .expect("unrelated project V2 head must stay outside the global project guard");
        assert!(drift.is_none(), "unexpected drift: {drift:?}");

        db.with_conn(|conn| {
            let acknowledged: i64 = conn.query_row(
                "SELECT acknowledged_through_sequence
                   FROM narrative_change_cursors
                  WHERE project_id = ?1 AND consumer_id = ?2",
                params![PROJECT_ID, CURSOR_CONSUMER_ID],
                |row| row.get(0),
            )?;
            anyhow::ensure!(acknowledged == 1, "the V1 cursor must be acknowledged");
            Ok::<_, anyhow::Error>(())
        })
        .expect("inspect V1 acknowledgement after unrelated project drift");
    }

    #[test]
    fn unrelated_v2_head_change_does_not_block_v1_publication() {
        let db = fixture_db();
        let (batch, plan) = reserve_and_evaluate(&db);
        seed_shadow_head(
            &db,
            "unrelated-v2-consumer",
            "project:scene:unrelated-v2-scene",
            0,
            1,
        );

        let drift = db
            .with_conn_mut(|conn| {
                with_immediate_transaction(conn, |conn| publish_batch_in_tx(conn, &batch, &plan))
            })
            .expect("unrelated V2 head must stay outside the bounded publication guard");
        assert!(drift.is_none(), "unexpected drift: {drift:?}");

        db.with_conn(|conn| {
            let acknowledged: i64 = conn.query_row(
                "SELECT acknowledged_through_sequence
                   FROM narrative_change_cursors
                  WHERE project_id = ?1 AND consumer_id = ?2",
                params![PROJECT_ID, CURSOR_CONSUMER_ID],
                |row| row.get(0),
            )?;
            anyhow::ensure!(acknowledged == 1, "the V1 cursor must be acknowledged");
            Ok::<_, anyhow::Error>(())
        })
        .expect("inspect V1 acknowledgement after unrelated V2 head drift");
    }

    struct StopBeforeFreshness;

    impl FreshnessLifecycleControl for StopBeforeFreshness {
        fn check(&mut self) -> anyhow::Result<()> {
            anyhow::bail!("NEX_VALIDATION_TERMINATED:test-stop")
        }
    }

    struct CountingFreshnessControl {
        checks: usize,
    }

    impl FreshnessLifecycleControl for CountingFreshnessControl {
        fn check(&mut self) -> anyhow::Result<()> {
            self.checks += 1;
            Ok(())
        }
    }

    #[test]
    fn lifecycle_control_stops_before_reservation_and_valid_control_progresses() {
        let db = fixture_db();
        let before_runs = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM narrative_extraction_runs",
                    [],
                    |row| row.get::<_, i64>(0),
                )?)
            })
            .expect("count fixture runs");
        let mut stopped = StopBeforeFreshness;
        let error = run_incremental_freshness_cycle_with_lifecycle_control(
            &db,
            None,
            &mut stopped,
        )
        .expect_err("stopped Freshness must not reserve a run");
        assert!(error.to_string().contains("NEX_VALIDATION_TERMINATED"));
        let after_runs = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM narrative_extraction_runs",
                    [],
                    |row| row.get::<_, i64>(0),
                )?)
            })
            .expect("count runs after stopped cycle");
        assert_eq!(after_runs, before_runs);

        let mut allowed = CountingFreshnessControl { checks: 0 };
        run_incremental_freshness_cycle_with_lifecycle_control(&db, None, &mut allowed)
            .expect("valid lifecycle context should allow a bounded cycle");
        assert!(allowed.checks >= 2, "cycle did not use lifecycle checkpoints");
    }

    /// DR-JF-9 M1 (SCHEMA 45): the migration gives back the reservation of a
    /// Run that a publication guard race dead-lettered before the DR-JF-9 fix,
    /// and nothing else.
    mod contention_release {
        use super::*;

        const EXHAUSTED: &str = "NEX_INCREMENTAL_FRESHNESS_RETRY_EXHAUSTED";

        /// A project left in the state a build before DR-JF-9 produced: the
        /// last Attempt lost a publication guard race, so the Run is failed with
        /// `RETRY_EXHAUSTED` and the cursor keeps its reservation, lease-free.
        /// (A guard race without a Feed advance still takes this path today.)
        fn dead_lettered_by_contention() -> Database {
            let db = fixture_db();
            lose_race_as_requeue(&db, MAX_ATTEMPTS_PER_BATCH - 1);
            let race = arm_scene_publish_race(&db);
            let error = run_incremental_freshness_cycle(&db).expect_err("raced last attempt");
            drop(race);
            assert!(
                error
                    .downcast_ref::<IncrementalFreshnessCycleContended>()
                    .is_none(),
                "{error:#}"
            );
            assert_eq!(
                latest_attempt(&db),
                (
                    "failed".to_owned(),
                    Some(EXHAUSTED.to_owned()),
                    Some("terminal".to_owned()),
                )
            );
            assert!(matches!(
                run_incremental_freshness_cycle(&db).expect("a dead-letter is idle"),
                IncrementalFreshnessCycleOutcome::Idle
            ));
            db
        }

        fn release(db: &Database) -> usize {
            db.with_conn(Database::release_contended_freshness_exhaustions_v45)
                .expect("release contention-caused dead-letters")
        }

        /// Every Run, Task, Attempt and cursor column the release must not
        /// disturb, rendered to comparable strings.
        fn terminal_records(db: &Database) -> Vec<String> {
            db.with_conn(|conn| {
                let mut rows = Vec::new();
                for sql in [
                    "SELECT id || '|' || status || '|' || COALESCE(terminal_reason_code, '-')
                       FROM narrative_extraction_runs WHERE consumer_id = ?1 ORDER BY rowid",
                    "SELECT task.id || '|' || task.status || '|' || task.attempt_count
                       FROM narrative_extraction_tasks task
                       JOIN narrative_extraction_runs run ON run.id = task.run_id
                      WHERE run.consumer_id = ?1 ORDER BY task.rowid",
                    "SELECT attempt.id || '|' || attempt.attempt_number || '|' || attempt.status
                            || '|' || COALESCE(attempt.failure_code, '-')
                            || '|' || COALESCE(attempt.retry_disposition, '-')
                            || '|' || COALESCE(attempt.error_message, '-')
                       FROM narrative_extraction_attempts attempt
                       JOIN narrative_extraction_tasks task ON task.id = attempt.task_id
                       JOIN narrative_extraction_runs run ON run.id = task.run_id
                      WHERE run.consumer_id = ?1 ORDER BY attempt.rowid",
                ] {
                    let mut statement = conn.prepare(sql)?;
                    let part = statement
                        .query_map([CURSOR_CONSUMER_ID], |row| row.get::<_, String>(0))?
                        .collect::<rusqlite::Result<Vec<_>>>()?;
                    rows.extend(part);
                }
                Ok(rows)
            })
            .expect("terminal records")
        }

        /// (active run, reserved through, reservation Epoch, acknowledged,
        /// last error).
        #[allow(clippy::type_complexity)]
        fn reservation(
            db: &Database,
        ) -> (Option<String>, Option<i64>, Option<String>, i64, Option<String>) {
            db.with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT active_run_id, reserved_through_sequence, semantic_epoch_id,
                            acknowledged_through_sequence, last_error
                       FROM narrative_change_cursors
                      WHERE project_id = ?1 AND consumer_id = ?2",
                    params![PROJECT_ID, CURSOR_CONSUMER_ID],
                    |row| {
                        Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?))
                    },
                )?)
            })
            .expect("Freshness cursor reservation")
        }

        fn set_last_attempt_message(db: &Database, message: Option<&str>) {
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE narrative_extraction_attempts SET error_message = ?1
                      WHERE rowid = (SELECT MAX(rowid) FROM narrative_extraction_attempts)",
                    params![message],
                )?;
                Ok(())
            })
            .expect("rewrite the last Attempt message");
        }

        fn assert_still_dead_lettered(db: &Database, context: &str) {
            let before = terminal_records(db);
            let reserved = reservation(db);
            assert_eq!(release(db), 0, "{context}");
            assert_eq!(terminal_records(db), before, "{context}");
            assert_eq!(reservation(db), reserved, "{context}");
            assert!(reserved.0.is_some() && reserved.1.is_some(), "{context}");
        }

        #[test]
        fn a_contention_dead_letter_is_released_and_the_next_cycle_catches_up() {
            let db = dead_lettered_by_contention();
            let before = terminal_records(&db);
            let (run_id, reserved, epoch, acknowledged, last_error) = reservation(&db);
            let run_id = run_id.expect("the dead-letter keeps its reservation");
            assert_eq!(reserved, Some(1));
            assert_eq!(epoch.as_deref(), Some(EPOCH_ID));
            assert_eq!(acknowledged, 0);

            assert_eq!(release(&db), 1);

            let after = reservation(&db);
            assert_eq!(
                after,
                (None, None, None, 0, last_error),
                "only the reservation goes back; nothing is acknowledged or skipped"
            );
            assert_eq!(
                terminal_records(&db),
                before,
                "the Run, Task and Attempt records stay terminal"
            );
            assert_eq!(release(&db), 0, "a second pass matches nothing");
            assert_eq!(reservation(&db), after);

            let outcome = run_incremental_freshness_cycle(&db).expect("catches up");
            let IncrementalFreshnessCycleOutcome::Processed(summary) = outcome else {
                panic!("the released range must be evaluated again: {outcome:?}");
            };
            assert_ne!(summary.run_id, run_id, "a new Run owns the range");
            assert_eq!(summary.from_sequence_exclusive, 0);
            assert_eq!(summary.through_sequence_inclusive, 1);
            assert_eq!(freshness_cursor(&db), (1, None));
            let runs = freshness_runs(&db);
            assert_eq!(runs.len(), 2, "{runs:?}");
            assert_eq!(
                runs[0],
                ("failed".to_owned(), Some(EXHAUSTED.to_owned())),
                "the old Run is not rewritten"
            );
            assert_eq!(runs[1].0, "completed");
        }

        #[test]
        fn every_guard_message_prefix_qualifies() {
            for prefix in PUBLISH_GUARD_MESSAGE_PREFIXES {
                let db = dead_lettered_by_contention();
                set_last_attempt_message(
                    &db,
                    Some(&format!("{prefix}'x' changed after evaluation")),
                );
                assert_eq!(release(&db), 1, "{prefix}");
                assert_eq!(reservation(&db).0, None, "{prefix}");
            }
            // The constants are the guards' own prefixes (the guards format them).
            let guard_messages = [
                format!("{GUARD_EDGE_CHANGED_PREFIX}'e' changed after evaluation"),
                format!("{GUARD_SOURCE_CHANGED_PREFIX}'s' changed after evaluation"),
                format!("{GUARD_TYPED_SOURCE_CHANGED_PREFIX}'t' changed after evaluation"),
                GUARD_PRODUCER_EPOCH_CHANGED_MESSAGE.to_owned(),
            ];
            for (message, prefix) in guard_messages.iter().zip(PUBLISH_GUARD_MESSAGE_PREFIXES) {
                assert!(message.starts_with(prefix), "{message}");
            }
        }

        /// Exhaust the retry budget with a race that a real guard catches on
        /// every Attempt (no Feed advance, so it dead-letters), then check that
        /// what the cycle itself stored is what the migration releases.
        fn exhaust_with_real_guard(
            code: &str,
            race: impl Fn(&Database, usize) -> publish_race_for_test::ArmedPublishRace,
        ) {
            let db = fixture_db();
            for attempt in 1..=MAX_ATTEMPTS_PER_BATCH as usize {
                let armed = race(&db, attempt);
                let error = run_incremental_freshness_cycle(&db).expect_err("raced attempt");
                drop(armed);
                assert!(format!("{error:#}").contains(code), "{code}: {error:#}");
            }
            assert_eq!(
                latest_attempt(&db),
                (
                    "failed".to_owned(),
                    Some(EXHAUSTED.to_owned()),
                    Some("terminal".to_owned()),
                ),
                "{code}"
            );
            let stored: String = db
                .with_conn(|conn| {
                    Ok(conn.query_row(
                        "SELECT error_message FROM narrative_extraction_attempts
                          WHERE rowid = (SELECT MAX(rowid) FROM narrative_extraction_attempts)",
                        [],
                        |row| row.get(0),
                    )?)
                })
                .expect("stored message");
            assert!(
                PUBLISH_GUARD_MESSAGE_PREFIXES
                    .iter()
                    .any(|prefix| stored.starts_with(prefix)),
                "{code}: the stored message {stored:?} begins with a guard prefix"
            );
            assert_eq!(release(&db), 1, "{code}: a real guard exhaustion is released");
            assert_eq!(reservation(&db).0, None);
        }

        #[test]
        fn what_the_source_guard_stores_is_released() {
            exhaust_with_real_guard("NEX_INCREMENTAL_FRESHNESS_SOURCE_CHANGED", |db, _| {
                arm_scene_publish_race(db)
            });
        }

        #[test]
        fn what_the_edge_guard_stores_is_released() {
            exhaust_with_real_guard("NEX_INCREMENTAL_FRESHNESS_EDGE_CHANGED", |db, attempt| {
                publish_race_for_test::arm(db, move |db| {
                    db.with_conn(|conn| {
                        let replacement = format!("consumer-run-c2-1-phase-cas-raced-{attempt}");
                        seed_completed_consumer_run(conn, &replacement)?;
                        conn.execute(
                            "UPDATE narrative_dependency_edges
                                SET read_set_json = ?1, owning_run_id = ?2
                              WHERE id = ?3 AND project_id = ?4",
                            params![
                                format!(r#"["v{}@2026-08-19T00:00:03.000Z"]"#, 90 + attempt),
                                replacement,
                                EDGE_ID,
                                PROJECT_ID
                            ],
                        )?;
                        Ok(())
                    })
                    .expect("redeclare the Edge between evaluation and publication");
                })
            });
        }

        #[test]
        fn what_the_producer_epoch_guard_stores_is_released() {
            exhaust_with_real_guard("NEX_SEMANTIC_EPOCH_CHANGED", |db, attempt| {
                publish_race_for_test::arm(db, move |db| {
                    // Flip the producer Epoch every Attempt so the evaluation's
                    // answer and the publication's answer always differ.
                    let epoch = (attempt % 2 == 0).then_some(EPOCH_ID);
                    db.with_conn(|conn| {
                        conn.execute(
                            "UPDATE narrative_extraction_runs SET semantic_epoch_id = ?1
                              WHERE id = ?2 AND project_id = ?3",
                            params![epoch, CONSUMER_RUN_ID, PROJECT_ID],
                        )?;
                        Ok(())
                    })
                    .expect("move the producer Epoch between evaluation and publication");
                })
            });
        }

        #[test]
        fn a_non_contention_exhaustion_stays_dead_lettered() {
            let source = GUARD_SOURCE_CHANGED_PREFIX;
            let wrapped = format!(
                "NEX_DB_TRANSACTION_CLEANUP_UNPROVEN: rollback was not proven: \
                 {source}'x' changed after evaluation"
            );
            let underscores_as_dashes = source.replace('_', "-");
            let first_underscore_wildcard = source.replacen('_', "X", 1);
            let all_underscores_wildcard = source.replace('_', "X");
            let lowercase = source.to_ascii_lowercase();
            let embedded = format!("evaluation failed after {source}'x' changed");
            let leading_space = format!(" {source}'x' changed after evaluation");
            for (context, message) in [
                (
                    "a deterministic evaluation failure",
                    Some("NEX_INCREMENTAL_FRESHNESS_EVALUATION_FAILED: nope".to_owned()),
                ),
                (
                    "an interrupted worker's exhaustion",
                    Some(
                        "incremental Freshness worker was interrupted and exhausted its retry budget"
                            .to_owned(),
                    ),
                ),
                ("a guard error wrapped by a cleanup failure", Some(wrapped)),
                ("`_` matched as a LIKE wildcard (dashes)", Some(underscores_as_dashes)),
                ("`_` matched as a LIKE wildcard (first)", Some(first_underscore_wildcard)),
                ("`_` matched as a LIKE wildcard (all)", Some(all_underscores_wildcard)),
                ("a case-insensitive LIKE match", Some(lowercase)),
                ("the guard text only inside the message", Some(embedded)),
                ("a leading space before the guard text", Some(leading_space)),
                ("an empty message", Some(String::new())),
                ("no message", None),
            ] {
                let db = dead_lettered_by_contention();
                set_last_attempt_message(&db, message.as_deref());
                assert_still_dead_lettered(&db, context);
            }
        }

        #[test]
        fn an_earlier_guard_attempt_does_not_qualify_a_different_last_attempt() {
            // Attempts 1 and 2 are retryable guard races; only the last
            // Attempt's message decides.
            let db = dead_lettered_by_contention();
            set_last_attempt_message(&db, Some("NEX_INCREMENTAL_FRESHNESS_EVALUATION_FAILED: x"));
            let guard_attempts: i64 = db
                .with_conn(|conn| {
                    Ok(conn.query_row(
                        "SELECT COUNT(*) FROM narrative_extraction_attempts
                          WHERE error_message LIKE 'NEX_INCREMENTAL_FRESHNESS_SOURCE_CHANGED%'",
                        [],
                        |row| row.get(0),
                    )?)
                })
                .expect("count guard attempts");
            assert_eq!(guard_attempts, MAX_ATTEMPTS_PER_BATCH - 1);
            assert_still_dead_lettered(&db, "earlier guard attempts only");
        }

        #[test]
        fn a_reservation_under_another_epoch_is_left_to_the_epoch_path() {
            let db = dead_lettered_by_contention();
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO narrative_semantic_epochs
                        (id, project_id, epoch_number, reason, created_at)
                     VALUES ('epoch-m1-next', ?1, 1, 'manual-rebuild', ?2)",
                    params![PROJECT_ID, OCCURRED_AT],
                )?;
                Ok(())
            })
            .expect("rotate the Semantic Epoch");
            assert_still_dead_lettered(&db, "the reservation belongs to a previous Epoch");
        }

        #[test]
        fn only_a_lease_free_failed_exhausted_run_with_a_terminal_last_attempt_qualifies() {
            // A lease still held.
            let db = dead_lettered_by_contention();
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE narrative_change_cursors
                        SET lease_owner = 'worker', lease_expires_at = '2999-01-01T00:00:00.000Z'
                      WHERE consumer_id = ?1",
                    [CURSOR_CONSUMER_ID],
                )?;
                Ok(())
            })
            .expect("hold a lease");
            assert_still_dead_lettered(&db, "a held lease");

            // The last Attempt is not terminal.
            let db = dead_lettered_by_contention();
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE narrative_extraction_attempts
                        SET retry_disposition = 'retryable',
                            next_attempt_at = '2026-08-19T00:00:00.000Z'
                      WHERE rowid = (SELECT MAX(rowid) FROM narrative_extraction_attempts)",
                    [],
                )?;
                Ok(())
            })
            .expect("make the last Attempt retryable");
            assert_still_dead_lettered(&db, "a retryable last Attempt");

            // The last Attempt carries another failure code.
            let db = dead_lettered_by_contention();
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE narrative_extraction_attempts
                        SET failure_code = 'NEX_INCREMENTAL_FRESHNESS_INTERRUPTED'
                      WHERE rowid = (SELECT MAX(rowid) FROM narrative_extraction_attempts)",
                    [],
                )?;
                Ok(())
            })
            .expect("recode the last Attempt");
            assert_still_dead_lettered(&db, "another failure code");

            // The Run ended for another reason.
            let db = dead_lettered_by_contention();
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE narrative_extraction_runs
                        SET terminal_reason_code = 'NEX_INCREMENTAL_FRESHNESS_INTERRUPTED'
                      WHERE consumer_id = ?1",
                    [CURSOR_CONSUMER_ID],
                )?;
                Ok(())
            })
            .expect("recode the Run");
            assert_still_dead_lettered(&db, "another terminal reason");
        }

        #[test]
        fn a_run_that_is_not_exhausted_or_has_no_reservation_is_untouched() {
            // Retryable: the Run is still running and keeps its reservation.
            let db = fixture_db();
            lose_race_as_requeue(&db, 1);
            let before = terminal_records(&db);
            let reserved = reservation(&db);
            assert_eq!(release(&db), 0);
            assert_eq!(terminal_records(&db), before);
            assert_eq!(reservation(&db), reserved);
            assert!(reserved.0.is_some());

            // A contended close already returned its reservation.
            let db = fixture_db();
            lose_race_on_last_attempt(&db);
            let before = terminal_records(&db);
            let reserved = reservation(&db);
            assert_eq!(reserved.0, None);
            assert_eq!(release(&db), 0);
            assert_eq!(terminal_records(&db), before);
            assert_eq!(reservation(&db), reserved);
        }

        fn set_user_version(db: &Database, version: i32) {
            db.with_conn(|conn| {
                conn.pragma_update(None, "user_version", version)?;
                Ok(())
            })
            .expect("set user_version");
        }

        fn user_version(db: &Database) -> i32 {
            db.with_conn(|conn| Ok(conn.pragma_query_value(None, "user_version", |r| r.get(0))?))
                .expect("user_version")
        }

        fn assert_released_and_caught_up(db: &Database, before: &[String]) {
            assert_eq!(user_version(db), grimodex_core::SCHEMA_VERSION);
            let reserved = reservation(db);
            assert_eq!((reserved.0, reserved.1, reserved.2), (None, None, None));
            assert_eq!(terminal_records(db), before, "terminal records are kept");
            let outcome = run_incremental_freshness_cycle(db).expect("catches up");
            assert!(
                matches!(outcome, IncrementalFreshnessCycleOutcome::Processed(_)),
                "{outcome:?}"
            );
            assert_eq!(freshness_cursor(db), (1, None));
        }

        #[test]
        fn previous_marker_finalize_does_not_release_v45_dead_letters() {
            // Both marker-only finalization and a full pass without the clock leave the
            // dead-letters a 45 build created: the release is the 45 migration's.
            let db = dead_lettered_by_contention();
            let before = terminal_records(&db);
            let reserved = reservation(&db);
            set_user_version(&db, grimodex_core::PREVIOUS_COMPATIBLE_SCHEMA_VERSION);
            db.migrate().expect("finalize the previous marker");
            assert_eq!(user_version(&db), grimodex_core::SCHEMA_VERSION);
            assert_eq!(terminal_records(&db), before);
            assert_eq!(reservation(&db), reserved);
            assert!(reserved.0.is_some());

            // A previous schema without the clock must take the full migration path.
            let db = dead_lettered_by_contention();
            let before = terminal_records(&db);
            let reserved = reservation(&db);
            db.with_conn(|conn| {
                let triggers: Vec<String> = conn
                    .prepare(
                        "SELECT name FROM sqlite_master
                          WHERE type = 'trigger' AND name GLOB 'grimodex_clock_*'",
                    )?
                    .query_map([], |row| row.get(0))?
                    .collect::<Result<_, _>>()?;
                for name in triggers {
                    conn.execute_batch(&format!("DROP TRIGGER \"{name}\""))?;
                }
                conn.execute_batch(&format!(
                    "DROP TABLE grimodex_write_clock; DROP TABLE grimodex_db_lineage;
                     PRAGMA user_version = {};",
                    grimodex_core::PREVIOUS_COMPATIBLE_SCHEMA_VERSION
                ))?;
                Ok(())
            })
            .expect("remove the clock at the previous marker");
            db.migrate().expect("full pass from the previous marker");
            assert_eq!(user_version(&db), grimodex_core::SCHEMA_VERSION);
            assert!(db
                .with_conn(grimodex_core::write_clock::has_v46_write_clock)
                .expect("clock"));
            assert_eq!(terminal_records(&db), before);
            assert_eq!(reservation(&db), reserved);
        }

        #[test]
        fn the_full_migration_from_an_older_schema_releases_before_the_stamp() {
            let db = dead_lettered_by_contention();
            let before = terminal_records(&db);
            // SCHEMA 45 introduced this release; these source markers stay below that boundary.
            set_user_version(&db, 44);
            db.migrate().expect("full migration");
            assert_released_and_caught_up(&db, &before);
        }

        #[test]
        fn a_current_schema_open_never_releases_a_dead_letter() {
            // A dead-letter born at SCHEMA 45 (a guard race without Feed
            // evidence, a deterministic mismatch) must stay visible.
            let db = dead_lettered_by_contention();
            let before = terminal_records(&db);
            let reserved = reservation(&db);
            assert_eq!(user_version(&db), grimodex_core::SCHEMA_VERSION);
            db.migrate().expect("current-schema open");
            assert_eq!(terminal_records(&db), before);
            assert_eq!(reservation(&db), reserved);
        }

        #[test]
        fn the_restore_preflight_of_a_current_workspace_leaves_its_dead_letters() {
            // A missing clock trigger makes each preflight take the same full
            // pass as supervisor repair. The copy becomes live, so dead-letters
            // from schema 45 onward must retain their cursor reservations.
            let db = dead_lettered_by_contention();
            assert_eq!(user_version(&db), grimodex_core::SCHEMA_VERSION);
            let before = terminal_records(&db);
            let reserved = reservation(&db);
            for pass in ["first full pass", "second full pass"] {
                db.with_conn(crate::migrate::drop_clock_trigger_for_full_migration)
                    .expect("prepare full migration");
                db.migrate_for_restore_preflight().expect(pass);
            }
            assert_eq!(terminal_records(&db), before);
            assert_eq!(reservation(&db), reserved);
            assert!(reserved.0.is_some());
        }

        #[test]
        fn the_restore_preflight_of_an_older_workspace_releases() {
            for from in [
                44,
                40,
            ] {
                let db = dead_lettered_by_contention();
                let before = terminal_records(&db);
                set_user_version(&db, from);
                db.migrate_for_restore_preflight().expect("full pass");
                assert_released_and_caught_up(&db, &before);
            }
        }

        /// Fail every write of `user_version`, as an interrupted stamp would.
        fn deny_user_version_stamp(db: &Database) {
            db.with_conn_mut(|conn| {
                conn.authorizer(Some(
                    |context: rusqlite::hooks::AuthContext<'_>| match context.action {
                        rusqlite::hooks::AuthAction::Pragma {
                            pragma_name: "user_version",
                            pragma_value: Some(_),
                        } => rusqlite::hooks::Authorization::Deny,
                        _ => rusqlite::hooks::Authorization::Allow,
                    },
                ))?;
                Ok(())
            })
            .expect("install the stamp failure hook");
        }

        fn allow_everything(db: &Database) {
            db.with_conn_mut(|conn| {
                conn.authorizer(None::<
                    fn(rusqlite::hooks::AuthContext<'_>) -> rusqlite::hooks::Authorization,
                >)?;
                Ok(())
            })
            .expect("remove the stamp failure hook");
        }

        #[test]
        fn a_failure_after_the_release_rolls_it_back_and_a_later_open_retries() {
            for from in [
                44,
                43,
            ] {
                let db = dead_lettered_by_contention();
                let before = terminal_records(&db);
                let reserved = reservation(&db);
                set_user_version(&db, from);
                deny_user_version_stamp(&db);
                let error = db
                    .migrate()
                    .expect_err("the stamp after the release fails the migration");
                assert!(format!("{error:#}").contains("not authorized"), "{error:#}");
                allow_everything(&db);
                assert_eq!(user_version(&db), from, "the marker does not advance");
                assert_eq!(
                    reservation(&db),
                    reserved,
                    "from {from}: the release rolled back with the stamp"
                );
                assert_eq!(terminal_records(&db), before);

                db.migrate().expect("a later open retries");
                assert_released_and_caught_up(&db, &before);
            }
        }
    }
}
