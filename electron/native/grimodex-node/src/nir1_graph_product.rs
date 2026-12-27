//! CP-2a: the process-local C-query product owner for the NIR-1 Graph.
//!
//! Inert until PUB-G: `PRODUCT_GRAPH_PUBLISHED` is false and no product entry
//! reaches `begin`, so no worker starts and no Graph data leaves Native (A-1).
//! One slot holds at most one demand session; each session owns one thread
//! that prepares and queries the worker, so the worker never leaves the thread.
//! `begin` never waits on the database, a child process or a join.
//!
//! CQ-DEFER (design D′): a Related Scenes begin commits the audit of its query
//! embedding right after it hands the Graph its query, so a worker prepared or
//! queried meanwhile always drifts. `begin_deferred` therefore holds that query
//! in the slot until the begin releases it, after its own commits; only then
//! does the owner thread prepare a worker and answer the held query at once.
#![cfg_attr(not(test), allow(dead_code))] // Still unused: the process worker's start (gated until PUB-G) and test-only inspection. The Suspended resume hook is wired to B's publish (CP2a-D47). CP-2b configures the worker path from the Backend constructor; CP-3a's callers are in related_scenes/graph.rs.

use std::{
    cell::RefCell,
    panic::{catch_unwind, AssertUnwindSafe},
    path::{Path, PathBuf},
    rc::Rc,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError, SyncSender, TrySendError},
        Arc, Condvar, Mutex, MutexGuard, OnceLock, PoisonError, Weak,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use anyhow::{anyhow, ensure, Result};
use grimodex_core::narrative_nir1::MAX_GRAPH_SCENES;
use grimodex_db::{
    narrative_extraction::{
        nir1_graph::{
            c_query_worker::{
                classify_c_query_failure, CQueryFailure, CQueryRetirement, CQueryWorkerOwner,
                REQUEST_BYTES,
            },
            worker_frame::{UnavailableCategory, UnavailableReason},
            worker_projection::Nir1GraphProjection,
        },
        Nir1GraphProductPublication, Nir1GraphRequest,
    },
    state::{active_workspace_snapshot, ActiveWorkspaceSnapshot},
    workspace_lifecycle::{
        LifecycleEdge, LifecycleState, LiveBinding, WorkspaceLifecycleCore,
        WorkspaceLifecycleObserver,
    },
};

use crate::nir1_graph_commit_gate::{GateCounters, GraphCommitGate, WindowLease};
use crate::nir1_graph_dfinal::GraphWaitPlan;
use crate::profile_egress::ProfileEgressStatus;
use crate::state::AppState;

#[cfg(test)]
#[path = "nir1_graph_product_tests.rs"]
mod tests;

pub(crate) const NIR1_GRAPH_RESTART_REQUIRED_REASON_CODE: &str = "nir1-graph-restart-required";

/// PUB-G flips this after Session C-1. Until then no product path can enable
/// the owner, start a worker, or return Graph data (A-1).
const PRODUCT_GRAPH_PUBLISHED: bool = false;
const _: () = assert!(!PRODUCT_GRAPH_PUBLISHED);

/// The gate token of the Graph Index build's maintenance route (B; DR-PUBG-5-8,
/// DR-PUBG-5-13). It is built from `PRODUCT_GRAPH_PUBLISHED` alone, so it is
/// `None` until PUB-G flips that constant, and it is deliberately not tied to
/// `publication_open()`: the evaluation arm and unit tests open that gate
/// without publishing the product, and the CP-4 measurement's seam must keep
/// B's wake closed. This is the only production construction site of the
/// token (Native's tests pin it).
pub(crate) fn maintenance_product_publication() -> Option<Nir1GraphProductPublication> {
    Nir1GraphProductPublication::from_const::<{ PRODUCT_GRAPH_PUBLISHED }>()
}

const OWNER_THREAD_NAME: &str = "nir1-graph-owner";
const COMMAND_CAPACITY: usize = 8;
const UNAVAILABLE_KINDS: usize = 14;
/// Most distinct projects whose unserved demand is remembered for a graph-ready
/// notice. Past it the oldest is forgotten; that window waits for its own next query.
const MAX_UNSERVED_PROJECTS: usize = 8;
/// CQ-DEFER: how long a held Related Scenes query waits for its begin's release,
/// counted from the begin's hand-over. It bounds a hold that is never released
/// (a leak), not the Graph's latency: the begin has no upper bound of its own
/// (a cold start loads the embedding model before its first audit commit), so
/// it is far above the Related Scenes await (`GRAPH_AWAIT_LIMIT`, 2 s), which
/// only starts after the begin returned. A slow begin keeps its Graph.
pub(crate) const DEFERRED_RELEASE_LIMIT: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct GraphOwnerConfig {
    pub(crate) idle_retire_after: Duration,
    pub(crate) rebuild_min_interval: Duration,
    pub(crate) failure_backoff_initial: Duration,
    pub(crate) failure_backoff_max: Duration,
    pub(crate) failures_before_suspend: u32,
    pub(crate) cache_ttl: Duration,
}

impl Default for GraphOwnerConfig {
    fn default() -> Self {
        Self {
            idle_retire_after: Duration::from_secs(120),
            rebuild_min_interval: Duration::from_secs(1),
            failure_backoff_initial: Duration::from_secs(2),
            failure_backoff_max: Duration::from_secs(60),
            failures_before_suspend: 5,
            cache_ttl: Duration::from_secs(30),
        }
    }
}

/// The closed set of reasons a Graph result can be unavailable (DSN §1.5).
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(crate) enum GraphUnavailable {
    NotRequested,
    NotActivated,
    ProfileNotRestricted,
    Warming,
    Stale,
    Busy,
    Limit,
    Timeout,
    RegistrationUnavailable,
    Invalidated,
    Cancelled,
    RestartRequired,
    WorkerUnavailable,
    Failed,
}

impl GraphUnavailable {
    pub(crate) const ALL: [Self; UNAVAILABLE_KINDS] = [
        Self::NotRequested,
        Self::NotActivated,
        Self::ProfileNotRestricted,
        Self::Warming,
        Self::Stale,
        Self::Busy,
        Self::Limit,
        Self::Timeout,
        Self::RegistrationUnavailable,
        Self::Invalidated,
        Self::Cancelled,
        Self::RestartRequired,
        Self::WorkerUnavailable,
        Self::Failed,
    ];

    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::NotRequested => "not-requested",
            Self::NotActivated => "not-activated",
            Self::ProfileNotRestricted => "profile-not-restricted",
            Self::Warming => "warming",
            Self::Stale => "stale",
            Self::Busy => "busy",
            Self::Limit => "limit",
            Self::Timeout => "timeout",
            Self::RegistrationUnavailable => "registration-unavailable",
            Self::Invalidated => "invalidated",
            Self::Cancelled => "cancelled",
            Self::RestartRequired => "restart-required",
            Self::WorkerUnavailable => "worker-unavailable",
            Self::Failed => "failed",
        }
    }

    fn from_category(category: UnavailableCategory) -> Self {
        match category {
            UnavailableCategory::Limit => Self::Limit,
            UnavailableCategory::Timeout => Self::Timeout,
            UnavailableCategory::Stale => Self::Stale,
            UnavailableCategory::RegistrationUnavailable => Self::RegistrationUnavailable,
            UnavailableCategory::Invalidated => Self::Invalidated,
            UnavailableCategory::Cancelled => Self::Cancelled,
            UnavailableCategory::Failed => Self::Failed,
        }
    }

    fn index(self) -> usize {
        self as usize
    }
}

/// K3/2 (Graph row, K32R-1): the one profile gate of the Graph, shared by
/// `begin` (admit_and_route), the owner thread (`admit`), the query start
/// (`serve_query`) and the return-time `gate_reason`.
///
/// An unrestricted profile never closes it: its `in_flight_stopped` is true by
/// construction, and the Graph answer is for the screen only (no egress). A
/// restricted profile closes it until the stop barrier is confirmed. The
/// reason is `NotActivated`; `ProfileNotRestricted` stays in the closed set
/// but is no longer produced.
pub(crate) fn profile_gate(status: &ProfileEgressStatus) -> Option<GraphUnavailable> {
    (status.restricted && !status.in_flight_stopped).then_some(GraphUnavailable::NotActivated)
}

#[derive(Clone, Debug)]
pub(crate) struct GraphQuery {
    pub(crate) project_id: String,
    pub(crate) query_scene_id: String,
    pub(crate) seed_entity_id: String,
}

pub(crate) enum GraphBegin {
    /// The worker accepted the query. The ticket settles exactly once.
    Pending(GraphTicket),
    /// The single-entry next-query cache hit. The caller must re-verify it
    /// through DSN §2.3 before use; the cache is never authority.
    Cached(CachedGraph),
    Unavailable(GraphUnavailable),
}

/// LP-GATE (DR-CQD-GATE-6): a cache hit, with the Graph window its answer was
/// made in, if that window is still open. The window travels to the join that
/// re-verifies the projection and ends there (or wherever this is dropped).
pub(crate) struct CachedGraph {
    pub(crate) projection: Arc<Nir1GraphProjection>,
    pub(crate) window: Option<WindowLease>,
}

impl std::ops::Deref for CachedGraph {
    type Target = Nir1GraphProjection;

    fn deref(&self) -> &Nir1GraphProjection {
        &self.projection
    }
}

#[derive(Clone, Debug)]
pub(crate) enum GraphTicketOutcome {
    Available(Arc<Nir1GraphProjection>),
    Unavailable(GraphUnavailable),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum GraphTicketUse {
    Used,
    Unused,
    Cancelled,
}

/// One settled-once Graph result. Dropping it unsettled counts as cancelled.
pub(crate) struct GraphTicket {
    shared: Arc<TicketShared>,
    finished: bool,
}

impl GraphTicket {
    pub(crate) fn poll(&self) -> Option<GraphTicketOutcome> {
        self.shared.poll()
    }

    /// Blocking wait for a thread that owns no async runtime.
    pub(crate) fn wait_timeout(&self, timeout: Duration) -> Option<GraphTicketOutcome> {
        self.shared.wait_timeout(timeout)
    }

    pub(crate) fn waiter(&self) -> GraphTicketWaiter {
        GraphTicketWaiter {
            shared: Arc::clone(&self.shared),
        }
    }

    pub(crate) fn resolved_after(&self) -> Option<Duration> {
        self.shared.resolved_after()
    }

    pub(crate) fn finish(mut self, use_: GraphTicketUse) {
        self.finished = true;
        self.shared.finish(use_);
    }

    /// CQ-DEFER: every commit of the begin that holds this query is over, so
    /// the owner may now prepare a worker and answer it. Wait-free. Only the
    /// held query of this very ticket is released (by `Arc` identity, within
    /// the lifecycle epoch it was held in); otherwise nothing happens, and a
    /// second call, a call after a cancellation or after the hold expired does
    /// nothing either. A ticket that was never held ignores it.
    pub(crate) fn release_after_own_commits(&self) {
        self.shared.owner.release_deferred(&self.shared);
    }

    /// A handle that can release the held query and do nothing else, for a
    /// caller that must not call the owner under its own lock.
    pub(crate) fn release_handle(&self) -> GraphTicketRelease {
        GraphTicketRelease {
            shared: Arc::clone(&self.shared),
        }
    }
}

/// CQ-DEFER: releases a held query (see `GraphTicket::release_after_own_commits`).
/// It cannot settle, wait for or read the ticket.
pub(crate) struct GraphTicketRelease {
    shared: Arc<TicketShared>,
}

impl GraphTicketRelease {
    pub(crate) fn release_after_own_commits(&self) {
        self.shared.owner.release_deferred(&self.shared);
    }
}

impl Drop for GraphTicket {
    fn drop(&mut self) {
        if !self.finished {
            self.shared.finish(GraphTicketUse::Cancelled);
        }
    }
}

/// Waiter for a `spawn_blocking` consumer. It cannot settle the ticket.
pub(crate) struct GraphTicketWaiter {
    shared: Arc<TicketShared>,
}

impl GraphTicketWaiter {
    pub(crate) fn wait_timeout(&self, timeout: Duration) -> Option<GraphTicketOutcome> {
        self.shared.wait_timeout(timeout)
    }
}

pub(crate) struct GraphReadyNotice {
    pub(crate) project_id: String,
}

pub(crate) type GraphReadyNotifier = Arc<dyn Fn(&GraphReadyNotice) + Send + Sync>;

/// The event channel of the Graph Index demand (DR-PUBG-5-14). Main consumes it
/// only; it is never broadcast to a window and is not in the renderer's
/// allowlist.
pub(crate) const GRAPH_INDEX_DEMAND_EVENT: &str = "narrative-maintenance:graph-index-demand";

/// A demand the Graph could not serve because its registration was refused
/// (`registration-unavailable`): the project's Graph Index build (B) may be
/// able to fix that. The project ID only (DR-PUBG-5-14).
pub(crate) struct GraphIndexDemandNotice {
    pub(crate) project_id: String,
}

pub(crate) type GraphIndexDemandNotifier = Arc<dyn Fn(&GraphIndexDemandNotice) + Send + Sync>;

/// Everything a worker needs at creation. The product owner never sends it
/// across a thread: the worker is created, prepared, and retired on one owner
/// thread.
pub(crate) struct GraphWorkerStart {
    pub(crate) snapshot: ActiveWorkspaceSnapshot,
    pub(crate) binding: LiveBinding,
    /// Fake workers observe binding loss through this; the product never reads it.
    pub(crate) core: WorkspaceLifecycleCore,
}

pub(crate) trait GraphWorkerFactory: Send + Sync {
    fn create(&self, start: GraphWorkerStart) -> Box<dyn GraphWorker>;

    /// CP-4 (DR-CP4-M-1): the evaluation build reads the path Main configured;
    /// only the process factory has one.
    #[cfg(feature = "nir1-graph-eval")]
    fn worker_path_for_eval(&self) -> Option<&Path> {
        None
    }
}

pub(crate) trait GraphWorker {
    fn prepare(&mut self, project_id: &str) -> Result<()>;
    fn query(&mut self, request: &Nir1GraphRequest, cancel: &AtomicBool)
        -> Result<Nir1GraphProjection>;
    fn quarantined(&self) -> bool;
    fn retire(self: Box<Self>) -> CQueryRetirement;
}

/// The product worker factory: the validated absolute path of the packaged
/// `nir1-c-query-worker` binary. CP-2b sets it from Main's path in the Backend
/// constructor; only an admitted demand (closed until PUB-G) ever creates one.
pub(crate) struct ProcessGraphWorkerFactory {
    worker: PathBuf,
}

impl ProcessGraphWorkerFactory {
    pub(crate) fn from_path(path: PathBuf) -> Result<Self> {
        ensure!(path.is_absolute(), "NIR1_GRAPH_WORKER_PATH");
        ensure!(
            std::fs::metadata(&path)
                .map_err(|_| anyhow!("NIR1_GRAPH_WORKER_PATH"))?
                .is_file(),
            "NIR1_GRAPH_WORKER_PATH"
        );
        let expected = if cfg!(windows) {
            "nir1-c-query-worker.exe"
        } else {
            "nir1-c-query-worker"
        };
        ensure!(
            path.file_name().is_some_and(|name| name == expected),
            "NIR1_GRAPH_WORKER_PATH"
        );
        ensure!(
            path.parent().is_some_and(Path::is_absolute),
            "NIR1_GRAPH_WORKER_PATH"
        );
        Ok(Self { worker: path })
    }
}

impl GraphWorkerFactory for ProcessGraphWorkerFactory {
    fn create(&self, start: GraphWorkerStart) -> Box<dyn GraphWorker> {
        Box::new(ProcessGraphWorker(CQueryWorkerOwner::new(
            start.snapshot,
            self.worker.clone(),
        )))
    }

    #[cfg(feature = "nir1-graph-eval")]
    fn worker_path_for_eval(&self) -> Option<&Path> {
        Some(&self.worker)
    }
}

struct ProcessGraphWorker(CQueryWorkerOwner);

impl GraphWorker for ProcessGraphWorker {
    fn prepare(&mut self, project_id: &str) -> Result<()> {
        self.0.prepare(project_id)
    }

    fn query(
        &mut self,
        request: &Nir1GraphRequest,
        cancel: &AtomicBool,
    ) -> Result<Nir1GraphProjection> {
        self.0.query_projected(request, cancel)
    }

    fn quarantined(&self) -> bool {
        self.0.retirement() == CQueryRetirement::Quarantined
    }

    fn retire(self: Box<Self>) -> CQueryRetirement {
        let ProcessGraphWorker(owner) = *self;
        owner.retire()
    }
}

/// Counters only: no strings, paths, bindings or identifiers (post-B §4.4).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct GraphOwnerDiagnostics {
    pub(crate) begins: u64,
    pub(crate) pending: u64,
    pub(crate) cache_hits: u64,
    pub(crate) unavailable: [u64; UNAVAILABLE_KINDS],
    pub(crate) prepares_started: u64,
    pub(crate) prepares_ready: u64,
    pub(crate) prepare_failures: u64,
    pub(crate) drift_at_query: u64,
    pub(crate) retired_idle: u64,
    pub(crate) retired_edge: u64,
    pub(crate) quarantines: u64,
    pub(crate) late_cached: u64,
    pub(crate) scene_total_over_cap: u64,
    pub(crate) query_scene_associated: u64,
    pub(crate) panics: u64,
    /// CQ-DEFER: held queries released by their begin.
    pub(crate) deferred_released: u64,
    /// CQ-DEFER: held queries whose begin never released them in time.
    pub(crate) deferred_expired: u64,
    /// CQ-DEFER: held queries dropped before a release (cancelled, a lifecycle
    /// edge, a shutdown).
    pub(crate) deferred_dropped: u64,
    /// CQ-DEFER: READY workers retired unqueried because they were prepared
    /// before the begin's own commits.
    pub(crate) stale_ready_retired: u64,
    /// LP-GATE: the Graph window gate's counters (DR-CQD-GATE-8).
    pub(crate) gate: GateCounters,
}

#[derive(Debug, Default)]
struct DiagnosticCounters {
    begins: AtomicU64,
    pending: AtomicU64,
    cache_hits: AtomicU64,
    unavailable: [AtomicU64; UNAVAILABLE_KINDS],
    prepares_started: AtomicU64,
    prepares_ready: AtomicU64,
    prepare_failures: AtomicU64,
    drift_at_query: AtomicU64,
    retired_idle: AtomicU64,
    retired_edge: AtomicU64,
    quarantines: AtomicU64,
    late_cached: AtomicU64,
    scene_total_over_cap: AtomicU64,
    query_scene_associated: AtomicU64,
    panics: AtomicU64,
    deferred_released: AtomicU64,
    deferred_expired: AtomicU64,
    deferred_dropped: AtomicU64,
    stale_ready_retired: AtomicU64,
}

fn bump(counter: &AtomicU64) {
    counter.fetch_add(1, Ordering::Relaxed);
}

fn read(counter: &AtomicU64) -> u64 {
    counter.load(Ordering::Relaxed)
}

/// Process-local state. Lock order: Core → slot; slot → cache and ticket → cache
/// are allowed; cache → slot and slot → Core are not. `unserved` is a leaf: it is
/// taken under the slot or a ticket and never around another lock.
struct Shared {
    slot: Mutex<SlotState>,
    edge_epoch: AtomicU64,
    ready_generation: AtomicU64,
    /// CP2a-D48: grows (under the slot lock) each time B's publish asks the
    /// owner to leave Suspended. A prepare that fails after a publish started
    /// does not suspend the slot; it is compared under the same lock.
    graph_index_change: AtomicU64,
    /// D-final's wait for a READY (DSN §1.3 E7, DR-DI1A-5). A generation that
    /// grows when a session reaches READY, when it ends (retired, failed,
    /// quarantined, closed), on a lifecycle edge and on close, so a waiter
    /// re-reads the slot instead of sleeping out its whole budget. It is a
    /// leaf lock: nothing else is taken while it is held.
    ready_signal: Mutex<u64>,
    ready_signal_changed: Condvar,
    closed: AtomicBool,
    observer_registered: AtomicBool,
    /// Projects whose demand was answered warming, stale or busy and has not yet
    /// met a READY for its key (DSN §3.4 (a)). Distinct and bounded.
    unserved: Mutex<Vec<String>>,
    /// Set under the cache lock together with the cache clear, and never reset:
    /// once quarantined, a late result can no longer refill the cache.
    quarantined: AtomicBool,
    next_thread_id: AtomicU64,
    worker: OnceLock<Arc<dyn GraphWorkerFactory>>,
    notifier: Mutex<Option<GraphReadyNotifier>>,
    /// DR-PUBG-5-14: where a refused registration asks for B (a leaf lock, read
    /// outside every other lock of this owner).
    index_demand_notifier: Mutex<Option<GraphIndexDemandNotifier>>,
    /// Test-only: the product token a test injects (a test module builds an
    /// open one; production code never does).
    #[cfg(test)]
    index_demand_product_for_test: Mutex<Option<Nir1GraphProductPublication>>,
    cache: Mutex<Option<CacheEntry>>,
    config: Mutex<GraphOwnerConfig>,
    /// D-final's wait budget and step. The constants in production; a test
    /// installs shorter values.
    dfinal_wait: Mutex<GraphWaitPlan>,
    /// CQ-DEFER: `DEFERRED_RELEASE_LIMIT` in production; a test installs a
    /// shorter one. A leaf lock, read before the slot is taken.
    deferred_limit: Mutex<Duration>,
    /// LP-GATE (DR-CQD-GATE-1): the Graph window gate the Freshness cycle
    /// enters. Its mutex is a leaf.
    commit_gate: Arc<GraphCommitGate>,
    diagnostics: DiagnosticCounters,
    #[cfg(test)]
    publication_open_for_test: AtomicBool,
    /// CP-4 S1a: set only by `nir1_graph_eval::register` for the AppState the
    /// evaluation build's `Backend::new` made. The field does not exist in the
    /// product build.
    #[cfg(feature = "nir1-graph-eval")]
    publication_open_for_eval: AtomicBool,
    /// Test-only: runs inside `admit`, after its first edge check, on the
    /// owner thread with no lock of this owner held.
    #[cfg(test)]
    admit_hook_for_test: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    #[cfg(test)]
    publish_hook_for_test: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    #[cfg(test)]
    epoch_locked_for_test: AtomicBool,
    #[cfg(test)]
    waiting_for_test: AtomicBool,
    /// Test-only: runs in `serve_query` just before the profile gate is read
    /// (owner thread, no lock of this owner held).
    #[cfg(test)]
    query_hook_for_test: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl Shared {
    fn new() -> Self {
        Self {
            slot: Mutex::new(SlotState {
                phase: Phase::Empty,
                session: None,
                rebuild: RebuildLedger::default(),
                exited: Vec::new(),
                deferred: None,
                refusals: Vec::new(),
            }),
            edge_epoch: AtomicU64::new(0),
            ready_generation: AtomicU64::new(0),
            graph_index_change: AtomicU64::new(0),
            ready_signal: Mutex::new(0),
            ready_signal_changed: Condvar::new(),
            closed: AtomicBool::new(false),
            observer_registered: AtomicBool::new(false),
            unserved: Mutex::new(Vec::new()),
            quarantined: AtomicBool::new(false),
            next_thread_id: AtomicU64::new(1),
            worker: OnceLock::new(),
            notifier: Mutex::new(None),
            index_demand_notifier: Mutex::new(None),
            #[cfg(test)]
            index_demand_product_for_test: Mutex::new(None),
            cache: Mutex::new(None),
            config: Mutex::new(GraphOwnerConfig::default()),
            dfinal_wait: Mutex::new(GraphWaitPlan::default()),
            deferred_limit: Mutex::new(DEFERRED_RELEASE_LIMIT),
            commit_gate: GraphCommitGate::new(),
            diagnostics: DiagnosticCounters::default(),
            #[cfg(test)]
            publication_open_for_test: AtomicBool::new(false),
            #[cfg(feature = "nir1-graph-eval")]
            publication_open_for_eval: AtomicBool::new(false),
            #[cfg(test)]
            admit_hook_for_test: Mutex::new(None),
            #[cfg(test)]
            publish_hook_for_test: Mutex::new(None),
            #[cfg(test)]
            epoch_locked_for_test: AtomicBool::new(false),
            #[cfg(test)]
            waiting_for_test: AtomicBool::new(false),
            #[cfg(test)]
            query_hook_for_test: Mutex::new(None),
        }
    }

    // The body is fixed by the CP-4 S1a architecture check
    // (scripts/quality/nir1-graph-eval/native-architecture.mjs, FIXED_BODIES);
    // in a release build without the eval feature it reduces to a constant.
    #[allow(clippy::needless_bool)]
    fn publication_open(&self) -> bool {
        if PRODUCT_GRAPH_PUBLISHED {
            return true;
        }
        #[cfg(feature = "nir1-graph-eval")]
        if self.publication_open_for_eval.load(Ordering::SeqCst) {
            return true;
        }
        #[cfg(test)]
        {
            self.publication_open_for_test.load(Ordering::SeqCst)
        }
        #[cfg(not(test))]
        {
            false
        }
    }

    fn config(&self) -> GraphOwnerConfig {
        *lock(&self.config)
    }

    /// Announces that the slot changed in a way a D-final waiter should look
    /// at again. Called after the change is published, never under another lock
    /// of this owner that a waiter needs.
    fn signal_ready(&self) {
        {
            let mut generation = lock(&self.ready_signal);
            *generation = generation.wrapping_add(1);
        }
        self.ready_signal_changed.notify_all();
    }

    fn count_unavailable(&self, reason: GraphUnavailable) -> GraphBegin {
        bump(&self.diagnostics.unavailable[reason.index()]);
        GraphBegin::Unavailable(reason)
    }

    fn unserved(&self, reason: GraphUnavailable, project_id: &str) -> GraphBegin {
        self.mark_unserved(project_id);
        self.count_unavailable(reason)
    }

    /// Remembers that `project_id` was told to wait for a new READY.
    fn mark_unserved(&self, project_id: &str) {
        let mut unserved = lock(&self.unserved);
        if unserved.iter().any(|existing| existing == project_id) {
            return;
        }
        if unserved.len() == MAX_UNSERVED_PROJECTS {
            unserved.remove(0);
        }
        unserved.push(project_id.to_owned());
    }

    /// True, once, when `project_id` was waiting: a READY for its key serves it.
    fn take_unserved(&self, project_id: &str) -> bool {
        let mut unserved = lock(&self.unserved);
        match unserved.iter().position(|existing| existing == project_id) {
            Some(index) => {
                unserved.remove(index);
                true
            }
            None => false,
        }
    }

    fn take_usable_cache(
        &self,
        key: &CacheKey,
        edge_epoch: u64,
        now: Instant,
        ttl: Duration,
    ) -> Option<CachedGraph> {
        let mut cache = lock(&self.cache);
        if self.quarantined.load(Ordering::SeqCst) {
            *cache = None;
            return None;
        }
        match cache.as_ref() {
            Some(entry) if cache_entry_usable(entry, key, edge_epoch, now, ttl) => {
                let entry = cache.take()?;
                Some(CachedGraph {
                    projection: entry.projection,
                    window: entry.window,
                })
            }
            Some(_) => {
                *cache = None;
                None
            }
            None => None,
        }
    }

    /// `window` is the Graph window the projection was made in (LP-GATE): it
    /// stays open while the entry waits for its join, and ends with the entry.
    fn store_late_cache(
        &self,
        key: &CacheKey,
        edge_epoch: u64,
        projection: Arc<Nir1GraphProjection>,
        window: Option<WindowLease>,
    ) {
        {
            let mut cache = lock(&self.cache);
            if self.quarantined.load(Ordering::SeqCst) {
                return;
            }
            *cache = Some(CacheEntry {
                key: key.clone(),
                projection,
                stored_at: Instant::now(),
                edge_epoch,
                window,
            });
        }
        bump(&self.diagnostics.late_cached);
        self.notify_ready(&key.project_id);
    }

    /// Announces a late result or a READY. The notifier runs outside every lock
    /// of this owner: it reaches the event queue.
    fn notify_ready(&self, project_id: &str) {
        let notifier = lock(&self.notifier).clone();
        if let Some(notifier) = notifier {
            notifier(&GraphReadyNotice {
                project_id: project_id.to_owned(),
            });
        }
    }

    /// DR-PUBG-5-14: a demand met a refused registration, so B may be able to
    /// fix it. Asks main for a Graph Index build wake of this project, only
    /// while the product token exists (`PRODUCT_GRAPH_PUBLISHED`, false until
    /// PUB-G): never through `publication_open()`, which an evaluation build or
    /// a unit test opens, and never through the journey seam. Runs outside
    /// every lock of this owner.
    fn request_index_build(&self, project_id: &str) {
        #[cfg(test)]
        {
            let injected = *lock(&self.index_demand_product_for_test);
            if injected.is_some() {
                self.request_index_build_for(injected, project_id);
                return;
            }
        }
        self.request_index_build_for(maintenance_product_publication(), project_id);
    }

    fn request_index_build_for(
        &self,
        product: Option<Nir1GraphProductPublication>,
        project_id: &str,
    ) {
        if product.is_none() {
            return;
        }
        let notifier = lock(&self.index_demand_notifier).clone();
        if let Some(notifier) = notifier {
            // A sink that panics must not take the owner thread or a begin down.
            let _ = catch_unwind(AssertUnwindSafe(|| {
                notifier(&GraphIndexDemandNotice {
                    project_id: project_id.to_owned(),
                });
            }));
        }
    }

    fn close(&self) {
        {
            let _slot = lock(&self.slot);
            self.closed.store(true, Ordering::SeqCst);
            self.advance_epoch();
        }
        // LP-GATE: no window outlives the owner; a waiting Freshness wakes.
        self.commit_gate.invalidate_all(true);
        {
            let mut slot = lock(&self.slot);
            if let Some(session) = slot.session.as_ref() {
                let _ = session.commands.try_send(Command::Wake);
            } else if !matches!(slot.phase, Phase::Quarantined { .. }) {
                slot.phase = Phase::Closed;
            }
            // DR-PUBG-5-21: nothing is announced after a close.
            slot.refusals.clear();
        }
        self.signal_ready();
    }

    /// CQ-DEFER: the begin of `ticket` has finished its own commits. Marks the
    /// held query released when it is this ticket's (by `Arc` identity), still
    /// live (not cancelled, not past its hold, no edge or shutdown since it was
    /// held) and not released before, and wakes the owner thread. Wait-free:
    /// the slot lock is held only to look and to mark.
    fn release_deferred(&self, ticket: &Arc<TicketShared>) {
        let mut slot = lock(&self.slot);
        let Some(held) = slot.deferred.as_mut() else {
            return;
        };
        if !Arc::ptr_eq(&held.ticket, ticket)
            || held.released
            || ticket.cancel.load(Ordering::SeqCst)
            || edge_or_closed(self, held.epoch)
            || Instant::now() >= held.deadline
        {
            return;
        }
        held.released = true;
        bump(&self.diagnostics.deferred_released);
        if let Some(session) = slot.session.as_ref() {
            let _ = session.commands.try_send(Command::Wake);
        }
    }

    /// CQ-DEFER: a held query was cancelled. The owner thread drops it at once
    /// instead of at the end of its hold. Called with no other lock held.
    fn wake_deferred(&self) {
        let slot = lock(&self.slot);
        if let Some(session) = slot
            .session
            .as_ref()
            .filter(|session| session.held.is_some())
        {
            let _ = session.commands.try_send(Command::Wake);
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct GraphKey {
    binding: LiveBinding,
    project_id: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct CacheKey {
    binding: LiveBinding,
    caller_epoch: u64,
    project_id: String,
    query_scene_id: String,
    seed_entity_id: String,
}

struct CacheEntry {
    key: CacheKey,
    projection: Arc<Nir1GraphProjection>,
    stored_at: Instant,
    edge_epoch: u64,
    /// LP-GATE: the window the projection was made in, until its join.
    window: Option<WindowLease>,
}

struct SlotState {
    phase: Phase,
    session: Option<Session>,
    rebuild: RebuildLedger,
    exited: Vec<JoinHandle<()>>,
    /// CQ-DEFER: the one held Related Scenes query. Some exactly while the
    /// phase is `Deferred`; only the owner thread of the slot's session takes it.
    deferred: Option<DeferredDemand>,
    /// DR-PUBG-5-21: the projects whose registration was refused, and who waits
    /// for each one's Graph Index build. Under the slot lock, like the ledger.
    refusals: Vec<RefusalWatch>,
}

/// DR-PUBG-5-21: one refused project (a Graph Index build of it can fix the
/// registration) and the projects whose demand was answered
/// `registration-unavailable` meanwhile. `edge_epoch` is the lifecycle epoch the
/// refusal belongs to: a row of another epoch is never announced.
struct RefusalWatch {
    refused_project: String,
    edge_epoch: u64,
    waiting: Vec<String>,
}

impl SlotState {
    /// Records that `waiting` was answered `registration-unavailable` because
    /// `refused`'s registration was refused. Distinct and bounded like
    /// `unserved`; a row of another epoch is replaced.
    fn watch_refusal(&mut self, refused: &str, waiting: &str, edge_epoch: u64) {
        let at = self
            .refusals
            .iter()
            .position(|row| row.refused_project == refused);
        let mut row = match at {
            Some(index) => {
                let row = self.refusals.remove(index);
                if row.edge_epoch == edge_epoch {
                    row
                } else {
                    RefusalWatch {
                        refused_project: refused.to_owned(),
                        edge_epoch,
                        waiting: Vec::new(),
                    }
                }
            }
            None => RefusalWatch {
                refused_project: refused.to_owned(),
                edge_epoch,
                waiting: Vec::new(),
            },
        };
        if !row.waiting.iter().any(|existing| existing == waiting) {
            if row.waiting.len() == MAX_UNSERVED_PROJECTS {
                row.waiting.remove(0);
            }
            row.waiting.push(waiting.to_owned());
        }
        // The most recently refused (or waited on) row is the last one.
        if self.refusals.len() == MAX_UNSERVED_PROJECTS {
            self.refusals.remove(0);
        }
        self.refusals.push(row);
    }

    /// A demand answered from the failure backoff names no refused project: it
    /// joins the latest refusal of this epoch, or (none left) its own project.
    fn watch_latest_refusal(&mut self, waiting: &str, edge_epoch: u64) {
        let refused = match self.refusals.last() {
            Some(row) if row.edge_epoch == edge_epoch => row.refused_project.clone(),
            _ => waiting.to_owned(),
        };
        self.watch_refusal(&refused, waiting, edge_epoch);
    }

    /// A session of `project` reached READY: its refusal is over, so its row is
    /// dropped without an announcement (the READY announces for the key itself).
    fn drop_refusal(&mut self, project: &str) {
        self.refusals.retain(|row| row.refused_project != project);
    }

    /// B's publish for `project`: the waiting projects of its refusal, once, if
    /// that refusal belongs to `edge_epoch`. Rows of another epoch are dropped.
    fn take_refusal(&mut self, project: &str, edge_epoch: u64) -> Option<Vec<String>> {
        self.refusals.retain(|row| row.edge_epoch == edge_epoch);
        let at = self
            .refusals
            .iter()
            .position(|row| row.refused_project == project)?;
        Some(self.refusals.remove(at).waiting)
    }
}

/// CQ-DEFER: a Related Scenes query held until its begin's own commits are
/// over. Identifiers only (DSN P2-1): the request's three strings and the ticket.
struct DeferredDemand {
    ticket: Arc<TicketShared>,
    key: GraphKey,
    request: Nir1GraphRequest,
    /// The lifecycle edge epoch the query was held in; a release in another
    /// epoch does nothing, and the owner thread drops the query on an edge.
    epoch: u64,
    deadline: Instant,
    released: bool,
}

#[derive(Clone, Debug)]
enum Phase {
    Empty,
    /// CQ-DEFER: a held Related Scenes query waits for its begin's release. An
    /// owner thread exists; no worker does.
    Deferred,
    Preparing,
    Ready,
    InUse,
    Retiring,
    Suspended {
        ready_generation: u64,
        reason: GraphUnavailable,
        /// The project whose refused registration suspended the slot (DR-PUBG-5-14
        /// の R-A)。A later demand from another project asks for this project's
        /// Graph Index build, not its own. `None` only in a test-built phase.
        refused_project: Option<String>,
    },
    Quarantined {
        binding: LiveBinding,
    },
    Closed,
}

/// Test-visible projection of the slot phase.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum GraphSlotKind {
    Empty,
    Deferred,
    Preparing,
    Ready,
    InUse,
    Retiring,
    Suspended,
    Quarantined,
    Closed,
}

struct Session {
    thread_id: u64,
    key: GraphKey,
    epoch: u64,
    /// K32R-2: the `caller_epoch` the current worker was admitted under (set
    /// where it is created, under the slot lock). A READY worker is reused only
    /// for a caller of the same epoch: an activation bumps it, so a worker made
    /// while the profile was unrestricted never answers a restricted caller.
    worker_caller_epoch: Option<u64>,
    last_demand: Instant,
    retire_by: Option<Instant>,
    commands: SyncSender<Command>,
    join: Option<JoinHandle<()>>,
    pending_rekey: Option<PendingRekey>,
    /// CQ-DEFER: Some while this session holds (or serves) a Related Scenes
    /// query: the projects whose demand was answered `warming` or `busy`
    /// meanwhile. The held session's READY announces nothing, so they are
    /// announced once when the session ends (`session_main`). The held query's
    /// own answer is never added here.
    held: Option<Vec<String>>,
}

impl Session {
    fn retire_after_window(&mut self, config: &GraphOwnerConfig) {
        let deadline = self.last_demand + config.rebuild_min_interval;
        if self.retire_by.is_none_or(|current| deadline < current) {
            self.retire_by = Some(deadline);
            let _ = self.commands.try_send(Command::Wake);
        }
    }
}

/// CQ-DEFER: remembers a demand that a held session made wait (distinct,
/// bounded like `unserved`). Under the slot lock.
fn note_held_unserved(slot: &mut SlotState, result: &GraphBegin, project_id: &str) {
    if !matches!(
        result,
        GraphBegin::Unavailable(GraphUnavailable::Warming | GraphUnavailable::Busy)
    ) {
        return;
    }
    let Some(waiting) = slot
        .session
        .as_mut()
        .and_then(|session| session.held.as_mut())
    else {
        return;
    };
    if waiting.iter().any(|existing| existing == project_id) {
        return;
    }
    if waiting.len() == MAX_UNSERVED_PROJECTS {
        waiting.remove(0);
    }
    waiting.push(project_id.to_owned());
}

/// DR-PUBG-5-21: a demand answered `registration-unavailable` (from the
/// Suspended slot, or from the failure backoff) waits for the refused project's
/// Graph Index build. `refused` is the Suspended slot's refused project when it
/// answered. Under the slot lock, in both begin entries.
fn note_registration_wait(
    slot: &mut SlotState,
    result: &GraphBegin,
    project_id: &str,
    refused: Option<&str>,
    edge_epoch: u64,
) {
    if !matches!(
        result,
        GraphBegin::Unavailable(GraphUnavailable::RegistrationUnavailable)
    ) {
        return;
    }
    match refused {
        Some(refused) => slot.watch_refusal(refused, project_id, edge_epoch),
        None => slot.watch_latest_refusal(project_id, edge_epoch),
    }
}

/// The other key a READY session is asked to rekey to, and when that demand
/// arrived. The rekeyed session's idle window runs from that demand.
struct PendingRekey {
    key: GraphKey,
    epoch: u64,
    demand_at: Instant,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct RebuildLedger {
    pub(crate) last_prepare_started: Option<Instant>,
    pub(crate) consecutive_failures: u32,
    pub(crate) last_failure_at: Option<Instant>,
    pub(crate) last_failure: Option<GraphUnavailable>,
}

enum Command {
    Query {
        request: Nir1GraphRequest,
        ticket: Arc<TicketShared>,
    },
    Retire,
    Wake,
    /// CQ-DEFER: a READY session was taken over by a held query. Its worker
    /// was prepared before the begin's own commits and is retired unqueried.
    Defer,
}

struct TicketShared {
    state: Mutex<TicketState>,
    resolved: Condvar,
    cancel: AtomicBool,
    cache_key: CacheKey,
    edge_epoch: u64,
    begun_at: Instant,
    owner: Arc<Shared>,
    /// CP-4 S1a: the Busy cause of this ticket (DR-DBC-7 adds the worker's
    /// drift check and the requalification result).
    #[cfg(feature = "nir1-graph-eval")]
    eval_notes: crate::nir1_graph_eval::TicketNotes,
    /// CQ-DEFER: the ticket of a held Related Scenes query. Its cancellation
    /// wakes the owner thread, which drops the hold at once.
    deferred: bool,
}

struct TicketState {
    outcome: Option<(GraphTicketOutcome, Instant)>,
    disposition: Option<GraphTicketUse>,
    /// LP-GATE (DR-CQD-GATE-6): the Graph window of a held query, from the
    /// owner's prepare until the answer is joined, cached or discarded. A
    /// settled ticket never holds one.
    window: Option<WindowLease>,
}

impl TicketState {
    /// True once nothing of this ticket can still be joined or cached: an
    /// unavailable outcome, a used or cancelled declaration, or an unused one
    /// with its outcome in. Its window, if any, must end.
    fn window_settled(&self) -> bool {
        matches!(
            (&self.outcome, self.disposition),
            (Some((GraphTicketOutcome::Unavailable(_), _)), _)
                | (_, Some(GraphTicketUse::Cancelled | GraphTicketUse::Used))
                | (Some(_), Some(GraphTicketUse::Unused))
        )
    }

    fn take_settled_window(&mut self) -> Option<WindowLease> {
        if self.window_settled() {
            self.window.take()
        } else {
            None
        }
    }
}

impl TicketShared {
    fn new(owner: Arc<Shared>, cache_key: CacheKey, edge_epoch: u64, deferred: bool) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(TicketState {
                outcome: None,
                disposition: None,
                window: None,
            }),
            resolved: Condvar::new(),
            cancel: AtomicBool::new(false),
            cache_key,
            edge_epoch,
            begun_at: Instant::now(),
            owner,
            #[cfg(feature = "nir1-graph-eval")]
            eval_notes: crate::nir1_graph_eval::TicketNotes::default(),
            deferred,
        })
    }

    fn cacheable(&self) -> bool {
        self.owner.edge_epoch.load(Ordering::SeqCst) == self.edge_epoch
            && !self.owner.closed.load(Ordering::SeqCst)
            && !self.cancel.load(Ordering::SeqCst)
    }

    /// First outcome wins. A late Available result of an unused ticket fills
    /// the single-entry cache and fires the notifier once.
    fn deliver(&self, outcome: GraphTicketOutcome) {
        let mut candidate = None;
        let ended;
        {
            let mut state = lock(&self.state);
            if state.outcome.is_some() {
                // Settled already: a window that is still here ends now.
                let ended = state.take_settled_window();
                drop(state);
                drop(ended);
                return;
            }
            if let GraphTicketOutcome::Available(projection) = &outcome {
                if state.disposition == Some(GraphTicketUse::Unused) && self.cacheable() {
                    candidate = Some((Arc::clone(projection), state.window.take()));
                }
            }
            // A stale or busy answer leaves the demand unserved, exactly as a
            // warming one does: the next READY for this key must be announced.
            if matches!(
                outcome,
                GraphTicketOutcome::Unavailable(GraphUnavailable::Stale | GraphUnavailable::Busy)
            ) {
                self.owner.mark_unserved(&self.cache_key.project_id);
            }
            state.outcome = Some((outcome, Instant::now()));
            ended = state.take_settled_window();
        }
        self.resolved.notify_all();
        drop(ended);
        if let Some((projection, window)) = candidate {
            self.owner
                .store_late_cache(&self.cache_key, self.edge_epoch, projection, window);
        }
    }

    /// LP-GATE: keeps the held query's Graph window on this ticket, or ends
    /// it at once when the ticket is settled already (a cancellation that
    /// raced the window's opening).
    fn attach_window(&self, window: WindowLease) {
        let ended = {
            let mut state = lock(&self.state);
            if state.window_settled() {
                Some(window)
            } else {
                state.window = Some(window);
                None
            }
        };
        drop(ended);
    }

    fn finish(&self, use_: GraphTicketUse) {
        let mut candidate = None;
        let ended;
        {
            let mut state = lock(&self.state);
            if state.disposition.is_some() {
                // Settled already: a window that is still here ends now.
                let ended = state.take_settled_window();
                drop(state);
                drop(ended);
                return;
            }
            state.disposition = Some(use_);
            match use_ {
                GraphTicketUse::Cancelled => {
                    self.cancel.store(true, Ordering::SeqCst);
                    state.outcome = Some((
                        GraphTicketOutcome::Unavailable(GraphUnavailable::Cancelled),
                        Instant::now(),
                    ));
                }
                GraphTicketUse::Unused => {
                    let projection = match &state.outcome {
                        Some((GraphTicketOutcome::Available(projection), _)) => {
                            Some(Arc::clone(projection))
                        }
                        _ => None,
                    };
                    if let Some(projection) = projection.filter(|_| self.cacheable()) {
                        candidate = Some((projection, state.window.take()));
                    }
                }
                GraphTicketUse::Used => {}
            }
            ended = state.take_settled_window();
        }
        self.resolved.notify_all();
        drop(ended);
        if let Some((projection, window)) = candidate {
            self.owner
                .store_late_cache(&self.cache_key, self.edge_epoch, projection, window);
        }
        // No lock of this ticket is held here: ticket -> slot is never nested.
        if self.deferred && use_ == GraphTicketUse::Cancelled {
            self.owner.wake_deferred();
        }
    }

    fn poll(&self) -> Option<GraphTicketOutcome> {
        lock(&self.state).outcome.as_ref().map(|(outcome, _)| outcome.clone())
    }

    fn wait_timeout(&self, timeout: Duration) -> Option<GraphTicketOutcome> {
        let deadline = Instant::now() + timeout;
        let mut state = lock(&self.state);
        loop {
            if let Some((outcome, _)) = state.outcome.as_ref() {
                return Some(outcome.clone());
            }
            let now = Instant::now();
            if now >= deadline {
                return None;
            }
            let (next, _) = self
                .resolved
                .wait_timeout(state, deadline - now)
                .unwrap_or_else(PoisonError::into_inner);
            state = next;
        }
    }

    fn resolved_after(&self) -> Option<Duration> {
        lock(&self.state)
            .outcome
            .as_ref()
            .map(|(_, at)| at.saturating_duration_since(self.begun_at))
    }
}

struct GraphEdgeObserver {
    shared: Arc<Shared>,
}

impl WorkspaceLifecycleObserver for GraphEdgeObserver {
    fn on_lifecycle_edge(&self, edge: &LifecycleEdge) {
        self.shared.invalidate_edge(Some(edge));
    }
}

impl Shared {
    fn advance_epoch(&self) {
        self.edge_epoch.fetch_add(1, Ordering::SeqCst);
        #[cfg(test)]
        self.epoch_locked_for_test
            .store(self.slot.try_lock().is_err(), Ordering::SeqCst);
    }

    fn invalidate_edge(&self, edge: Option<&LifecycleEdge>) {
        {
            let _slot = lock(&self.slot);
            self.advance_epoch();
            match edge {
                Some(LifecycleEdge::ReadyPublished { .. }) => {
                    self.ready_generation.fetch_add(1, Ordering::SeqCst);
                }
                Some(LifecycleEdge::ShutdownRequested { .. }) => {
                    self.closed.store(true, Ordering::SeqCst);
                }
                // A profile restriction advances only the epoch.
                _ => {}
            }
        }
        // LP-GATE: a window does not outlive its lifecycle epoch. The epoch
        // moved above, so a window opened from here on is refused too.
        self.commit_gate
            .invalidate_all(self.closed.load(Ordering::SeqCst));
        {
            let slot = lock(&self.slot);
            if let Some(session) = slot.session.as_ref() {
                let _ = session.commands.try_send(Command::Wake);
            }
        }
        // A waiter of D-final compares the edge epoch it started with.
        self.signal_ready();
    }
}

/// The product owner held by AppState. Its Drop closes the owner.
pub(crate) struct Nir1GraphProductOwner {
    shared: Arc<Shared>,
}

impl Nir1GraphProductOwner {
    pub(crate) fn retire_for_profile_restriction(&self) {
        self.shared.invalidate_edge(None);
    }

    pub(crate) fn new(core: &WorkspaceLifecycleCore) -> Self {
        let shared = Arc::new(Shared::new());
        let registered = core
            .register_observer(Arc::new(GraphEdgeObserver {
                shared: Arc::clone(&shared),
            }))
            .is_ok();
        if !registered {
            tracing::warn!("nir1 graph owner lifecycle observer was not registered");
        }
        shared.observer_registered.store(registered, Ordering::SeqCst);
        Self { shared }
    }

    /// Wait-free admission. Every refusal names its reason; nothing is awaited.
    /// D-final's entry: an Empty slot starts preparing at once (`warming`).
    pub(crate) fn begin(&self, state: &Arc<AppState>, query: GraphQuery) -> GraphBegin {
        self.begin_probed(state, query, Shared::demand)
    }

    /// CQ-DEFER: the Related Scenes entry. The same wait-free admission as
    /// `begin`, but an Empty (or READY) slot holds the query instead: the
    /// answer is a `Pending` ticket, and no worker is prepared (and a READY one
    /// is retired unqueried) until the begin calls
    /// `GraphTicket::release_after_own_commits` after its own audit commits.
    pub(crate) fn begin_deferred(&self, state: &Arc<AppState>, query: GraphQuery) -> GraphBegin {
        self.begin_probed(state, query, Shared::demand_deferred)
    }

    /// CP-4 S1a：2 つの入口（`begin` と `begin_deferred`）は、admission を同じ
    /// 評価の probe で包む。`nir1-graph-eval` feature の無い build では
    /// `admit_and_route` を呼ぶだけである。
    fn begin_probed(
        &self,
        state: &Arc<AppState>,
        query: GraphQuery,
        route: DemandRoute,
    ) -> GraphBegin {
        #[cfg(feature = "nir1-graph-eval")]
        let eval_probe = crate::nir1_graph_eval::BeginProbe::start(self);
        let result = self.admit_and_route(state, query, route);
        #[cfg(feature = "nir1-graph-eval")]
        eval_probe.finish(&result);
        result
    }

    fn admit_and_route(
        &self,
        state: &Arc<AppState>,
        query: GraphQuery,
        route: DemandRoute,
    ) -> GraphBegin {
        let shared = &self.shared;
        bump(&shared.diagnostics.begins);
        if query.seed_entity_id.is_empty() {
            return shared.count_unavailable(GraphUnavailable::NotRequested);
        }
        if query.project_id.is_empty() || query.query_scene_id.is_empty() {
            return shared.count_unavailable(GraphUnavailable::Failed);
        }
        let request_bytes = 2usize
            .saturating_add(2 + query.project_id.len())
            .saturating_add(2 + query.query_scene_id.len())
            .saturating_add(2 + query.seed_entity_id.len());
        if request_bytes > REQUEST_BYTES {
            return shared.count_unavailable(GraphUnavailable::Limit);
        }
        if shared.closed.load(Ordering::SeqCst) {
            return shared.count_unavailable(GraphUnavailable::Invalidated);
        }
        if !shared.observer_registered.load(Ordering::SeqCst) || !shared.publication_open() {
            return shared.count_unavailable(GraphUnavailable::NotActivated);
        }
        let status = state.profile_egress.status();
        if let Some(reason) = profile_gate(&status) {
            return shared.count_unavailable(reason);
        }
        let Some(factory) = shared.worker.get().cloned() else {
            return shared.count_unavailable(GraphUnavailable::WorkerUnavailable);
        };
        // Read Core before taking the slot: slot → Core is not an allowed order.
        let Some(binding) = ready_binding(state) else {
            return shared.count_unavailable(GraphUnavailable::Invalidated);
        };
        let epoch = shared.edge_epoch.load(Ordering::SeqCst);
        let now = Instant::now();
        let cache_key = CacheKey {
            binding: binding.clone(),
            caller_epoch: status.caller_epoch,
            project_id: query.project_id.clone(),
            query_scene_id: query.query_scene_id.clone(),
            seed_entity_id: query.seed_entity_id.clone(),
        };
        let config = shared.config();
        if let Some(cached) = shared.take_usable_cache(&cache_key, epoch, now, config.cache_ttl) {
            bump(&shared.diagnostics.cache_hits);
            let mut slot = lock(&shared.slot);
            if matches!(slot.phase, Phase::Ready) {
                if let Some(session) = slot.session.as_mut() {
                    if session.key.binding != binding || session.key.project_id != query.project_id
                    {
                        session.retire_after_window(&config);
                    }
                }
            }
            return GraphBegin::Cached(cached);
        }
        let key = GraphKey {
            binding,
            project_id: query.project_id.clone(),
        };
        // Owned copies sized to their length: the worker bounds buffer capacity.
        let request = Nir1GraphRequest {
            project_id: query.project_id.as_str().to_owned(),
            query_scene_id: query.query_scene_id.as_str().to_owned(),
            seed_entity_id: query.seed_entity_id.as_str().to_owned(),
        };
        let demand = Demand {
            key,
            request,
            cache_key,
            epoch,
            now,
            factory,
        };
        let (result, finished) = route(shared, state, demand, config);
        for handle in finished {
            let _ = handle.join();
        }
        if matches!(result, GraphBegin::Pending(_)) {
            bump(&shared.diagnostics.pending);
        }
        result
    }

    // ---- D-final's wait (DI-1a, DR-DI1A-5) ---------------------------------

    /// True once the publication gate is open. D-final asks it before it reads
    /// a seed, so a closed product costs nothing.
    pub(crate) fn publication_is_open(&self) -> bool {
        self.shared.publication_open()
    }

    /// The generation of the READY signal. A waiter reads it before `begin`, so
    /// a READY that lands between the `begin` and the wait is not lost.
    pub(crate) fn ready_signal_generation(&self) -> u64 {
        *lock(&self.shared.ready_signal)
    }

    /// Blocks the calling thread (never an async task) until the READY signal
    /// moves past `since` or `timeout` passes. True when it moved. The caller
    /// holds no database, lifecycle or profile lock.
    pub(crate) fn wait_ready_signal(&self, since: u64, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut generation = lock(&self.shared.ready_signal);
        loop {
            if *generation != since {
                return true;
            }
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            let (next, _) = self
                .shared
                .ready_signal_changed
                .wait_timeout(generation, deadline - now)
                .unwrap_or_else(PoisonError::into_inner);
            generation = next;
        }
    }

    /// The lifecycle edge epoch. A D-final wait ends when it differs from the
    /// value read at the start (a transition, an unavailability, a shutdown).
    pub(crate) fn edge_epoch(&self) -> u64 {
        self.shared.edge_epoch.load(Ordering::SeqCst)
    }

    pub(crate) fn dfinal_wait_plan(&self) -> GraphWaitPlan {
        *lock(&self.shared.dfinal_wait)
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.shared.closed.load(Ordering::SeqCst)
    }

    /// LP-GATE (DR-CQD-GATE-1): the gate the Freshness cycle enters before
    /// any of its work.
    pub(crate) fn commit_gate(&self) -> Arc<GraphCommitGate> {
        Arc::clone(&self.shared.commit_gate)
    }

    /// CP-2b: called once, by the Backend constructor, with the path Main
    /// resolved. Setting the factory starts nothing: a worker starts only for a
    /// demand that `admit_and_route` admits, and the publication gate refuses
    /// every demand before the factory is read until PUB-G.
    pub(crate) fn configure_worker_path(&self, path: PathBuf) -> Result<()> {
        let factory = ProcessGraphWorkerFactory::from_path(path)?;
        self.shared
            .worker
            .set(Arc::new(factory))
            .map_err(|_| anyhow!("NIR1_GRAPH_WORKER_ALREADY_CONFIGURED"))
    }

    /// `AppState` connects this to the EventQueue once (CP-3a). A second call is
    /// refused; under test it replaces the connection, so a test can observe
    /// the notices without the real queue.
    pub(crate) fn set_graph_ready_notifier(&self, notifier: GraphReadyNotifier) -> bool {
        let mut slot = lock(&self.shared.notifier);
        if slot.is_some() && !cfg!(test) {
            return false;
        }
        *slot = Some(notifier);
        true
    }

    /// DR-PUBG-5-14: `AppState` connects the Graph Index demand to the
    /// EventQueue once. A second call is refused; under test it replaces the
    /// connection.
    pub(crate) fn set_graph_index_demand_notifier(&self, notifier: GraphIndexDemandNotifier) -> bool {
        let mut slot = lock(&self.shared.index_demand_notifier);
        if slot.is_some() && !cfg!(test) {
            return false;
        }
        *slot = Some(notifier);
        true
    }

    /// CP2a-D47: the maintenance cycle calls this after each work it completed
    /// (after the work's final transaction committed). Only the Graph Index
    /// build leaves Suspended; the process worker stays gated until PUB-G.
    pub(crate) fn note_maintenance_work_completed(
        &self,
        item: &grimodex_db::narrative_extraction::DesiredWork,
    ) {
        if item.run_kind == grimodex_db::narrative_extraction::AutomaticRunKind::Nir1GraphIndexBuild
        {
            self.resume_after_graph_index_publish(Some(&item.project_id));
        }
    }

    /// Called after B's publish (B-ROUTE/CP-3a, CP2a-D47) to leave Suspended.
    pub(crate) fn resume_after_graph_index_change(&self) {
        self.resume_after_graph_index_publish(None);
    }

    /// B's publish. Leaves Suspended (CP2a-D47). DR-PUBG-5-21: when `published`
    /// is a project whose registration was refused, the refusal can be fixed
    /// now: its failure wait is lifted once (the failure count stays, as in
    /// D49) and the projects that waited on it are announced `graph-ready`,
    /// once each, after the slot lock is released. A refusal of another epoch,
    /// or a closed or quarantined owner, announces nothing.
    fn resume_after_graph_index_publish(&self, published: Option<&str>) {
        let resumed_failures = resumed_failure_count(&self.shared.config());
        let mut slot = lock(&self.shared.slot);
        // Read before the Suspended resume below clears the reason.
        let registration_failure =
            slot.rebuild.last_failure == Some(GraphUnavailable::RegistrationUnavailable);
        // CP2a-D48: under the slot lock, so `SessionGuard::drop` orders itself
        // before or after this publish.
        self.shared.graph_index_change.fetch_add(1, Ordering::SeqCst);
        if matches!(slot.phase, Phase::Suspended { .. }) {
            slot.phase = Phase::Empty;
            // CP2a-D49: one retry against the new index, not five.
            slot.rebuild.consecutive_failures = resumed_failures;
            slot.rebuild.last_failure = None;
        }
        let mut announce = Vec::new();
        if let Some(project) = published {
            let edge_epoch = self.shared.edge_epoch.load(Ordering::SeqCst);
            let waiting = slot.take_refusal(project, edge_epoch);
            let live = !self.shared.closed.load(Ordering::SeqCst)
                && !matches!(slot.phase, Phase::Quarantined { .. } | Phase::Closed);
            if let (Some(waiting), true) = (waiting, live) {
                // The next demand may start a session at once (the rebuild
                // minimum interval still applies), not after the failure wait.
                // Only a wait that a refusal set is lifted.
                if registration_failure {
                    slot.rebuild.last_failure_at = None;
                }
                announce = waiting;
            }
        }
        drop(slot);
        for project in announce {
            self.shared.notify_ready(&project);
        }
    }

    pub(crate) fn close_for_shutdown(&self) {
        self.shared.close();
    }

    pub(crate) fn is_quarantined(&self) -> bool {
        matches!(lock(&self.shared.slot).phase, Phase::Quarantined { .. })
    }

    /// What the quarantine left in Core, read from Core's own record first: the
    /// fence exists from the moment it is taken, before the owner thread has
    /// published the slot as Quarantined. A quarantined slot without a fence
    /// means the participant was kept (or everything was forgotten) instead.
    fn quarantine_hold(&self, state: &AppState) -> Option<QuarantineHold> {
        if let Ok(Some(binding)) = state.ws.lifecycle_core().c_query_quarantine_binding() {
            return Some(QuarantineHold::Fence(binding));
        }
        match lock(&self.shared.slot).phase {
            Phase::Quarantined { .. } => Some(QuarantineHold::Participant),
            _ => None,
        }
    }

    /// Restore is refused at the entry whenever Core would wait for it for the
    /// rest of the process. With a fence that is the workspace whose exact
    /// binding is quarantined; with a retained participant (no fence) it is every
    /// Restore, because no physical exclusion can be taken any more. Core's own
    /// rules are unchanged.
    pub(crate) fn blocks_restore_of_current_workspace(&self, state: &AppState) -> bool {
        match self.quarantine_hold(state) {
            None => false,
            Some(QuarantineHold::Participant) => true,
            Some(QuarantineHold::Fence(quarantined)) => {
                let Some(current) = ready_binding(state) else {
                    return false;
                };
                quarantined.locator == current.locator
                    || quarantined.workspace_id == current.workspace_id
                    || quarantined.same_main_database_file(&current)
            }
        }
    }

    /// A quarantine that kept its participant leaves Core no fence to refuse
    /// with, yet no Open can ever take physical exclusion again. Refuse every
    /// Open here, whatever its target, with Core's not-admitted wire shape. A
    /// fence keeps Core's own refusal (see `relabel_open_refusal`). An Open that
    /// Core admitted before the participant was kept cannot be recalled here:
    /// Core vetoes such a transition only for a fence.
    pub(crate) fn refuse_open_while_participant_quarantined(
        &self,
        state: &AppState,
    ) -> Option<String> {
        if !matches!(
            self.quarantine_hold(state),
            Some(QuarantineHold::Participant)
        ) {
            return None;
        }
        let snapshot = state.ws.lifecycle_core().snapshot().ok()?;
        Some(
            serde_json::json!({
                "status": "not-admitted",
                "reasonCode": NIR1_GRAPH_RESTART_REQUIRED_REASON_CODE,
                "snapshot": crate::lifecycle_snapshot_wire(&snapshot),
            })
            .to_string(),
        )
    }

    /// Only an Open refused with `active-operation` for a quarantined target
    /// changes its reason code; the status and snapshot are kept.
    pub(crate) fn relabel_open_refusal(
        &self,
        wire: String,
        locator: &str,
        workspace_id: Option<&str>,
        database_file_identity: Option<&str>,
    ) -> String {
        let quarantined = match &lock(&self.shared.slot).phase {
            Phase::Quarantined { binding } => binding.clone(),
            _ => return wire,
        };
        if !quarantine_conflicts(&quarantined, locator, workspace_id, database_file_identity) {
            return wire;
        }
        let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&wire) else {
            return wire;
        };
        if value.get("reasonCode").and_then(serde_json::Value::as_str) != Some("active-operation") {
            return wire;
        }
        value["reasonCode"] = serde_json::Value::from(NIR1_GRAPH_RESTART_REQUIRED_REASON_CODE);
        serde_json::to_string(&value).unwrap_or(wire)
    }

    pub(crate) fn diagnostics(&self) -> GraphOwnerDiagnostics {
        let d = &self.shared.diagnostics;
        GraphOwnerDiagnostics {
            begins: read(&d.begins),
            pending: read(&d.pending),
            cache_hits: read(&d.cache_hits),
            unavailable: std::array::from_fn(|index| read(&d.unavailable[index])),
            prepares_started: read(&d.prepares_started),
            prepares_ready: read(&d.prepares_ready),
            prepare_failures: read(&d.prepare_failures),
            drift_at_query: read(&d.drift_at_query),
            retired_idle: read(&d.retired_idle),
            retired_edge: read(&d.retired_edge),
            quarantines: read(&d.quarantines),
            late_cached: read(&d.late_cached),
            scene_total_over_cap: read(&d.scene_total_over_cap),
            query_scene_associated: read(&d.query_scene_associated),
            panics: read(&d.panics),
            deferred_released: read(&d.deferred_released),
            deferred_expired: read(&d.deferred_expired),
            deferred_dropped: read(&d.deferred_dropped),
            stale_ready_retired: read(&d.stale_ready_retired),
            gate: self.shared.commit_gate.counters(),
        }
    }

    // ---- Test-only seams -------------------------------------------------
    #[cfg(test)]
    pub(crate) fn open_publication_for_test(&self) {
        self.shared
            .publication_open_for_test
            .store(true, Ordering::SeqCst);
    }

    #[cfg(test)]
    pub(crate) fn worker_configured_for_test(&self) -> bool {
        self.shared.worker.get().is_some()
    }

    #[cfg(test)]
    pub(crate) fn install_worker_factory_for_test(&self, factory: Arc<dyn GraphWorkerFactory>) {
        let _ = self.shared.worker.set(factory);
    }

    #[cfg(test)]
    pub(crate) fn set_dfinal_wait_for_test(&self, plan: GraphWaitPlan) {
        *lock(&self.shared.dfinal_wait) = plan;
    }

    #[cfg(test)]
    pub(crate) fn set_config_for_test(&self, config: GraphOwnerConfig) {
        *lock(&self.shared.config) = config;
    }

    #[cfg(test)]
    pub(crate) fn set_deferred_release_limit_for_test(&self, limit: Duration) {
        *lock(&self.shared.deferred_limit) = limit;
    }

    #[cfg(test)]
    pub(crate) fn set_admit_hook_for_test(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        *lock(&self.shared.admit_hook_for_test) = Some(hook);
    }

    #[cfg(test)]
    pub(crate) fn set_query_hook_for_test(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        *lock(&self.shared.query_hook_for_test) = Some(hook);
    }

    #[cfg(test)]
    pub(crate) fn slot_kind_for_test(&self) -> GraphSlotKind {
        self.slot_kind()
    }

    #[cfg(any(test, feature = "nir1-graph-eval"))]
    fn slot_kind(&self) -> GraphSlotKind {
        match lock(&self.shared.slot).phase {
            Phase::Empty => GraphSlotKind::Empty,
            Phase::Deferred => GraphSlotKind::Deferred,
            Phase::Preparing => GraphSlotKind::Preparing,
            Phase::Ready => GraphSlotKind::Ready,
            Phase::InUse => GraphSlotKind::InUse,
            Phase::Retiring => GraphSlotKind::Retiring,
            Phase::Suspended { .. } => GraphSlotKind::Suspended,
            Phase::Quarantined { .. } => GraphSlotKind::Quarantined,
            Phase::Closed => GraphSlotKind::Closed,
        }
    }

    #[cfg(test)]
    pub(crate) fn edge_observer_for_test(&self) -> Arc<dyn WorkspaceLifecycleObserver> {
        Arc::new(GraphEdgeObserver {
            shared: Arc::clone(&self.shared),
        })
    }

    #[cfg(test)]
    pub(crate) fn cache_len_for_test(&self) -> usize {
        usize::from(lock(&self.shared.cache).is_some())
    }
}

impl Drop for Nir1GraphProductOwner {
    fn drop(&mut self) {
        self.shared.close();
    }
}

/// CP-4 S1a: what the evaluation module (`nir1_graph_eval`) may do to an owner.
/// None of it exists in the product build, and none of it changes a rule of the
/// owner: the publication flag is the only gate it opens, and only for the
/// owner of the AppState the evaluation build's `Backend::new` registered.
#[cfg(feature = "nir1-graph-eval")]
impl Nir1GraphProductOwner {
    pub(crate) fn open_publication_for_eval(&self) {
        self.shared
            .publication_open_for_eval
            .store(true, Ordering::SeqCst);
    }

    pub(crate) fn publication_open_for_eval(&self) -> bool {
        self.shared.publication_open_for_eval.load(Ordering::SeqCst)
    }

    /// Empties the single-entry next-query cache, as K6/2 (a) asks before each
    /// sample. True when an entry was there.
    pub(crate) fn clear_next_query_cache_for_eval(&self) -> bool {
        lock(&self.shared.cache).take().is_some()
    }

    pub(crate) fn cache_occupied_for_eval(&self) -> bool {
        lock(&self.shared.cache).is_some()
    }

    pub(crate) fn worker_configured_for_eval(&self) -> bool {
        self.shared.worker.get().is_some()
    }

    /// The worker path Main configured (CP-2b), read only. None when Main set
    /// none or its path was refused. DR-CP4-M-1.
    pub(crate) fn configured_worker_path_for_eval(&self) -> Option<PathBuf> {
        self.shared
            .worker
            .get()
            .and_then(|factory| factory.worker_path_for_eval())
            .map(Path::to_path_buf)
    }

    pub(crate) fn slot_kind_for_eval(&self) -> GraphSlotKind {
        self.slot_kind()
    }

    pub(crate) fn prepares_ready_for_eval(&self) -> u64 {
        read(&self.shared.diagnostics.prepares_ready)
    }
}

/// CP-4 S1a: the evaluation record reads when a ticket settled. It never
/// settles or declares one.
#[cfg(feature = "nir1-graph-eval")]
impl GraphTicketWaiter {
    pub(crate) fn begun_at_for_eval(&self) -> Instant {
        self.shared.begun_at
    }

    /// Another waiter on the same ticket (the requalification hook in
    /// `related_scenes/graph.rs` keeps one: the await plan moves away).
    pub(crate) fn clone_for_eval(&self) -> GraphTicketWaiter {
        GraphTicketWaiter {
            shared: Arc::clone(&self.shared),
        }
    }

    pub(crate) fn note_requalification_for_eval(
        &self,
        result: &'static str,
        reason: Option<GraphUnavailable>,
    ) {
        self.shared
            .eval_notes
            .requalification(result, reason.map(GraphUnavailable::as_str));
    }

    pub(crate) fn note_requalification_returned_for_eval(&self) {
        self.shared.eval_notes.requalification_returned();
    }

    pub(crate) fn notes_for_eval(&self) -> crate::nir1_graph_eval::TicketNoteSnapshot {
        self.shared.eval_notes.snapshot()
    }

    pub(crate) fn settlement_for_eval(
        &self,
    ) -> Option<(Instant, Option<GraphUnavailable>, Option<GraphTicketUse>)> {
        let state = lock(&self.shared.state);
        let disposition = state.disposition;
        state.outcome.as_ref().map(|(outcome, at)| {
            let reason = match outcome {
                GraphTicketOutcome::Available(_) => None,
                GraphTicketOutcome::Unavailable(reason) => Some(*reason),
            };
            (*at, reason, disposition)
        })
    }
}

/// What a quarantine leaves in Core; it decides what the entries may admit.
enum QuarantineHold {
    /// A process-lifetime fence blocks only the quarantined workspace.
    Fence(LiveBinding),
    /// The participant was retained and no fence exists: no transition can finish.
    Participant,
}

/// The slot transition table a begin is routed to: `Shared::demand` (D-final)
/// or `Shared::demand_deferred` (Related Scenes).
type DemandRoute =
    fn(&Arc<Shared>, &Arc<AppState>, Demand, GraphOwnerConfig) -> (GraphBegin, Vec<JoinHandle<()>>);

struct Demand {
    key: GraphKey,
    request: Nir1GraphRequest,
    cache_key: CacheKey,
    epoch: u64,
    now: Instant,
    factory: Arc<dyn GraphWorkerFactory>,
}

impl Shared {
    /// The slot transition table of DSN §1.2. Returns the immediate result and
    /// any finished owner-thread handles to join outside the slot lock.
    fn demand(
        self: &Arc<Self>,
        state: &Arc<AppState>,
        demand: Demand,
        config: GraphOwnerConfig,
    ) -> (GraphBegin, Vec<JoinHandle<()>>) {
        let project_id = demand.key.project_id.clone();
        let demand_epoch = demand.epoch;
        let mut index_demand: Option<String> = None;
        let mut slot = lock(&self.slot);
        let finished = take_finished(&mut slot.exited);
        let phase = slot.phase.clone();
        let result = match phase {
            Phase::Closed => self.count_unavailable(GraphUnavailable::Invalidated),
            Phase::Quarantined { .. } => self.count_unavailable(GraphUnavailable::RestartRequired),
            Phase::Suspended {
                ready_generation,
                reason,
                refused_project,
            } => {
                if ready_generation == self.ready_generation.load(Ordering::SeqCst) {
                    // DR-PUBG-5-14: a Suspended slot's only exit is B's
                    // publish, so this demand asks for B (after the lock). The
                    // slot holds no project of its own: it is the refused
                    // project's B that can fix it, not the demanding one's.
                    if reason == GraphUnavailable::RegistrationUnavailable {
                        index_demand =
                            Some(refused_project.unwrap_or_else(|| project_id.clone()));
                    }
                    self.unserved(reason, &demand.key.project_id)
                } else {
                    slot.phase = Phase::Empty;
                    slot.rebuild.consecutive_failures = 0;
                    slot.rebuild.last_failure = None;
                    self.start_session(&mut slot, state, demand, &config)
                }
            }
            Phase::Empty => self.start_session(&mut slot, state, demand, &config),
            // CQ-DEFER: a held query (and the session that will prepare for
            // it) answers D-final as a preparing slot does: the same key waits
            // for the session's end, which signals; another key is busy.
            Phase::Deferred | Phase::Preparing => match slot.session.as_mut() {
                Some(session) if session.key != demand.key => {
                    #[cfg(feature = "nir1-graph-eval")]
                    crate::nir1_graph_eval::note_busy_cause("preparing-other-key");
                    self.unserved(GraphUnavailable::Busy, &demand.key.project_id)
                }
                Some(session) => {
                    session.last_demand = demand.now;
                    self.unserved(GraphUnavailable::Warming, &demand.key.project_id)
                }
                None => self.unserved(GraphUnavailable::Warming, &demand.key.project_id),
            },
            Phase::Ready => {
                self.serve_ready(&mut slot, demand, &config)
            }
            Phase::InUse | Phase::Retiring => {
                if let Some(session) = slot.session.as_mut() {
                    if session.key == demand.key {
                        session.last_demand = demand.now;
                    }
                }
                #[cfg(feature = "nir1-graph-eval")]
                crate::nir1_graph_eval::note_busy_cause(if matches!(phase, Phase::InUse) { "in-use" } else { "retiring" });
                self.unserved(GraphUnavailable::Busy, &demand.key.project_id)
            }
        };
        note_registration_wait(
            &mut slot,
            &result,
            &project_id,
            index_demand.as_deref(),
            demand_epoch,
        );
        note_held_unserved(&mut slot, &result, &project_id);
        drop(slot);
        if let Some(project) = index_demand {
            self.request_index_build(&project);
        }
        (result, finished)
    }

    fn start_session(
        self: &Arc<Self>,
        slot: &mut SlotState,
        state: &Arc<AppState>,
        demand: Demand,
        config: &GraphOwnerConfig,
    ) -> GraphBegin {
        if let Some(refusal) = self.backoff_refusal(slot, demand.now, config) {
            return refusal;
        }
        let project_id = demand.key.project_id.clone();
        if self.spawn_session(
            slot,
            state,
            demand.key,
            demand.epoch,
            demand.now,
            demand.factory,
            Phase::Preparing,
        ) {
            self.unserved(GraphUnavailable::Warming, &project_id)
        } else {
            self.count_unavailable(GraphUnavailable::WorkerUnavailable)
        }
    }

    /// The answer of a slot still inside its failure backoff, if any.
    fn backoff_refusal(
        &self,
        slot: &SlotState,
        now: Instant,
        config: &GraphOwnerConfig,
    ) -> Option<GraphBegin> {
        let failures = slot.rebuild.consecutive_failures;
        if failures == 0 {
            return None;
        }
        let failed_at = slot.rebuild.last_failure_at?;
        if now < failed_at + failure_backoff(config, failures) {
            let reason = slot
                .rebuild
                .last_failure
                .unwrap_or(GraphUnavailable::WorkerUnavailable);
            return Some(self.count_unavailable(reason));
        }
        None
    }

    /// Spawns the slot's owner thread (under the slot lock) and publishes its
    /// session in `phase`. False, with the failure recorded, if no thread starts.
    #[allow(clippy::too_many_arguments)]
    fn spawn_session(
        self: &Arc<Self>,
        slot: &mut SlotState,
        state: &Arc<AppState>,
        key: GraphKey,
        epoch: u64,
        now: Instant,
        factory: Arc<dyn GraphWorkerFactory>,
        phase: Phase,
    ) -> bool {
        let thread_id = self.next_thread_id.fetch_add(1, Ordering::SeqCst);
        let (commands, receiver) = mpsc::sync_channel(COMMAND_CAPACITY);
        let context = SessionContext {
            shared: Arc::clone(self),
            state: Arc::downgrade(state),
            factory,
            receiver,
            thread_id,
            key: key.clone(),
            epoch,
        };
        let spawned = thread::Builder::new()
            .name(OWNER_THREAD_NAME.into())
            .spawn(move || session_main(context));
        match spawned {
            Ok(join) => {
                slot.phase = phase;
                slot.session = Some(Session {
                    thread_id,
                    key,
                    epoch,
                    worker_caller_epoch: None,
                    last_demand: now,
                    retire_by: None,
                    commands,
                    join: Some(join),
                    pending_rekey: None,
                    held: None,
                });
                true
            }
            Err(_) => {
                let failures = slot.rebuild.consecutive_failures;
                slot.rebuild.consecutive_failures = failures.saturating_add(1);
                slot.rebuild.last_failure_at = Some(now);
                slot.rebuild.last_failure = Some(GraphUnavailable::WorkerUnavailable);
                false
            }
        }
    }

    /// CQ-DEFER: the slot transition table for a Related Scenes query
    /// (`begin_deferred`). Empty and READY hold the query; every other phase
    /// answers as `demand` does, except that a second query is busy while one
    /// is held.
    fn demand_deferred(
        self: &Arc<Self>,
        state: &Arc<AppState>,
        demand: Demand,
        config: GraphOwnerConfig,
    ) -> (GraphBegin, Vec<JoinHandle<()>>) {
        let limit = *lock(&self.deferred_limit);
        let project_id = demand.key.project_id.clone();
        let demand_epoch = demand.epoch;
        let mut index_demand: Option<String> = None;
        let mut slot = lock(&self.slot);
        let finished = take_finished(&mut slot.exited);
        let phase = slot.phase.clone();
        let result = match phase {
            Phase::Closed => self.count_unavailable(GraphUnavailable::Invalidated),
            Phase::Quarantined { .. } => self.count_unavailable(GraphUnavailable::RestartRequired),
            Phase::Suspended {
                ready_generation,
                reason,
                refused_project,
            } => {
                if ready_generation == self.ready_generation.load(Ordering::SeqCst) {
                    // DR-PUBG-5-14: as in `demand`.
                    if reason == GraphUnavailable::RegistrationUnavailable {
                        index_demand =
                            Some(refused_project.unwrap_or_else(|| project_id.clone()));
                    }
                    self.unserved(reason, &demand.key.project_id)
                } else {
                    slot.phase = Phase::Empty;
                    slot.rebuild.consecutive_failures = 0;
                    slot.rebuild.last_failure = None;
                    self.defer_on_empty(&mut slot, state, demand, &config, limit)
                }
            }
            Phase::Empty => self.defer_on_empty(&mut slot, state, demand, &config, limit),
            Phase::Deferred => {
                #[cfg(feature = "nir1-graph-eval")]
                crate::nir1_graph_eval::note_busy_cause("deferred-held");
                self.unserved(GraphUnavailable::Busy, &demand.key.project_id)
            }
            Phase::Ready => self.defer_on_ready(&mut slot, demand, &config, limit),
            Phase::Preparing => match slot.session.as_mut() {
                Some(session) if session.key != demand.key => {
                    #[cfg(feature = "nir1-graph-eval")]
                    crate::nir1_graph_eval::note_busy_cause("preparing-other-key");
                    self.unserved(GraphUnavailable::Busy, &demand.key.project_id)
                }
                Some(session) => {
                    session.last_demand = demand.now;
                    self.unserved(GraphUnavailable::Warming, &demand.key.project_id)
                }
                None => self.unserved(GraphUnavailable::Warming, &demand.key.project_id),
            },
            Phase::InUse | Phase::Retiring => {
                if let Some(session) = slot.session.as_mut() {
                    if session.key == demand.key {
                        session.last_demand = demand.now;
                    }
                }
                #[cfg(feature = "nir1-graph-eval")]
                crate::nir1_graph_eval::note_busy_cause(if matches!(phase, Phase::InUse) {
                    "in-use"
                } else {
                    "retiring"
                });
                self.unserved(GraphUnavailable::Busy, &demand.key.project_id)
            }
        };
        note_registration_wait(
            &mut slot,
            &result,
            &project_id,
            index_demand.as_deref(),
            demand_epoch,
        );
        note_held_unserved(&mut slot, &result, &project_id);
        drop(slot);
        if let Some(project) = index_demand {
            self.request_index_build(&project);
        }
        (result, finished)
    }

    /// CQ-DEFER: holds the query in an Empty slot. An owner thread starts (it
    /// waits for the release and prepares nothing before it).
    fn defer_on_empty(
        self: &Arc<Self>,
        slot: &mut SlotState,
        state: &Arc<AppState>,
        demand: Demand,
        config: &GraphOwnerConfig,
        limit: Duration,
    ) -> GraphBegin {
        if let Some(refusal) = self.backoff_refusal(slot, demand.now, config) {
            return refusal;
        }
        // The ticket becomes a `GraphTicket` only once the hold exists: a
        // dropped `GraphTicket` cancels, which takes this slot lock.
        let ticket = TicketShared::new(Arc::clone(self), demand.cache_key, demand.epoch, true);
        let held = DeferredDemand {
            ticket: Arc::clone(&ticket),
            key: demand.key.clone(),
            request: demand.request,
            epoch: demand.epoch,
            deadline: demand.now + limit,
            released: false,
        };
        if !self.spawn_session(
            slot,
            state,
            demand.key,
            demand.epoch,
            demand.now,
            demand.factory,
            Phase::Deferred,
        ) {
            return self.count_unavailable(GraphUnavailable::WorkerUnavailable);
        }
        if let Some(session) = slot.session.as_mut() {
            session.held = Some(Vec::new());
        }
        slot.deferred = Some(held);
        GraphBegin::Pending(GraphTicket {
            shared: ticket,
            finished: false,
        })
    }

    /// CQ-DEFER: a READY worker was prepared before this begin's own commits,
    /// so it would drift; the session retires it unqueried and holds the query.
    /// Another key's READY is taken over only under the rekey rule (its last
    /// demand is at least `rebuild_min_interval` old); otherwise busy.
    fn defer_on_ready(
        self: &Arc<Self>,
        slot: &mut SlotState,
        demand: Demand,
        config: &GraphOwnerConfig,
        limit: Duration,
    ) -> GraphBegin {
        let Some(session) = slot.session.as_mut() else {
            return self.count_unavailable(GraphUnavailable::Invalidated);
        };
        if session.epoch != demand.epoch || self.edge_epoch.load(Ordering::SeqCst) != session.epoch
        {
            // An edge already happened; the owner retires before any query.
            #[cfg(feature = "nir1-graph-eval")]
            crate::nir1_graph_eval::note_busy_cause("edge-before-query");
            return self.unserved(GraphUnavailable::Busy, &demand.key.project_id);
        }
        if session.key != demand.key
            && demand.now.saturating_duration_since(session.last_demand)
                < config.rebuild_min_interval
        {
            session.retire_after_window(config);
            #[cfg(feature = "nir1-graph-eval")]
            crate::nir1_graph_eval::note_busy_cause("other-key");
            return self.unserved(GraphUnavailable::Busy, &demand.key.project_id);
        }
        if session.commands.try_send(Command::Defer).is_err() {
            #[cfg(feature = "nir1-graph-eval")]
            crate::nir1_graph_eval::note_busy_cause("command-queue");
            return self.unserved(GraphUnavailable::Busy, &demand.key.project_id);
        }
        session.key = demand.key.clone();
        session.epoch = demand.epoch;
        session.last_demand = demand.now;
        session.pending_rekey = None;
        session.retire_by = None;
        session.held = Some(Vec::new());
        let ticket = TicketShared::new(Arc::clone(self), demand.cache_key, demand.epoch, true);
        slot.phase = Phase::Deferred;
        slot.deferred = Some(DeferredDemand {
            ticket: Arc::clone(&ticket),
            key: demand.key,
            request: demand.request,
            epoch: demand.epoch,
            deadline: demand.now + limit,
            released: false,
        });
        GraphBegin::Pending(GraphTicket {
            shared: ticket,
            finished: false,
        })
    }

    fn serve_ready(
        self: &Arc<Self>,
        slot: &mut SlotState,
        demand: Demand,
        config: &GraphOwnerConfig,
    ) -> GraphBegin {
        let Some(session) = slot.session.as_mut() else {
            return self.count_unavailable(GraphUnavailable::Invalidated);
        };
        if session.key == demand.key {
            if session.epoch != demand.epoch
                || self.edge_epoch.load(Ordering::SeqCst) != session.epoch
            {
                // An edge already happened; the owner retires before any query.
                #[cfg(feature = "nir1-graph-eval")]
                crate::nir1_graph_eval::note_busy_cause("edge-before-query");
                return self.unserved(GraphUnavailable::Busy, &demand.key.project_id);
            }
            // Use the time under the slot lock, not the earlier admission time.
            if retirement_due(session.retire_by, Instant::now())
                || session.worker_caller_epoch != Some(demand.cache_key.caller_epoch)
            {
                // K32R-2: the worker was made under another caller_epoch (an
                // activation came after it). Retire it unqueried and rebuild
                // through the rekey path (the same key, a cold worker). The
                // answer is `warming` (the demand is announced at READY), not
                // `busy`: the Busy answers and their cause hooks are a closed,
                // pinned set (K32R-5).
                session.pending_rekey = Some(PendingRekey {
                    key: demand.key.clone(),
                    epoch: demand.epoch,
                    demand_at: demand.now,
                });
                let _ = session.commands.try_send(Command::Retire);
                slot.phase = Phase::Retiring;
                return self.unserved(GraphUnavailable::Warming, &demand.key.project_id);
            }
            session.retire_by = None;
            session.last_demand = demand.now;
            let cache_key = demand.cache_key;
            let ticket = TicketShared::new(Arc::clone(self), cache_key, demand.epoch, false);
            let request = demand.request;
            match session.commands.try_send(Command::Query {
                request,
                ticket: Arc::clone(&ticket),
            }) {
                Ok(()) => {
                    slot.phase = Phase::InUse;
                    GraphBegin::Pending(GraphTicket {
                        shared: ticket,
                        finished: false,
                    })
                }
                Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => {
                    #[cfg(feature = "nir1-graph-eval")]
                    crate::nir1_graph_eval::note_busy_cause("command-queue");
                    self.unserved(GraphUnavailable::Busy, &demand.key.project_id)
                }
            }
        } else {
            #[cfg(feature = "nir1-graph-eval")]
            crate::nir1_graph_eval::note_busy_cause("other-key");
            let busy = self.unserved(GraphUnavailable::Busy, &demand.key.project_id);
            if demand.now.saturating_duration_since(session.last_demand)
                >= config.rebuild_min_interval
            {
                session.pending_rekey = Some(PendingRekey {
                    key: demand.key,
                    epoch: demand.epoch,
                    demand_at: demand.now,
                });
                let _ = session.commands.try_send(Command::Retire);
                session.retire_by = None;
                slot.phase = Phase::Retiring;
            } else {
                session.retire_after_window(config);
            }
            busy
        }
    }
}

fn take_finished(exited: &mut Vec<JoinHandle<()>>) -> Vec<JoinHandle<()>> {
    let (finished, running): (Vec<_>, Vec<_>) =
        std::mem::take(exited).into_iter().partition(JoinHandle::is_finished);
    *exited = running;
    finished
}

struct SessionContext {
    shared: Arc<Shared>,
    state: Weak<AppState>,
    factory: Arc<dyn GraphWorkerFactory>,
    receiver: Receiver<Command>,
    thread_id: u64,
    key: GraphKey,
    epoch: u64,
}

/// Owns everything the owner thread holds. Its Drop is the single exit path:
/// it settles an in-flight ticket, retires the worker, and updates the slot
/// only if this thread's session is still the slot's session.
struct SessionGuard {
    shared: Arc<Shared>,
    thread_id: u64,
    binding: LiveBinding,
    worker: Option<Box<dyn GraphWorker>>,
    in_flight: Option<Arc<TicketShared>>,
    exit: Option<Phase>,
    quarantined: bool,
    /// CP2a-D48: `graph_index_change` when the current prepare began.
    index_change_at_prepare: Option<u64>,
    /// CQ-DEFER: filled by the Drop with the held session's waiting projects;
    /// `session_main` announces them once the slot shows the session's end.
    announce_after: Rc<RefCell<Vec<String>>>,
    /// DR-PUBG-5-21: projects whose refusal ended after B had already published
    /// during the prepare; `session_main` announces them (unconditionally, once)
    /// when the slot shows the session's end.
    refusal_announce: Rc<RefCell<Vec<String>>>,
}

impl Drop for SessionGuard {
    fn drop(&mut self) {
        if let Some(ticket) = self.in_flight.take() {
            ticket.deliver(GraphTicketOutcome::Unavailable(GraphUnavailable::Failed));
        }
        if let Some(worker) = self.worker.take() {
            if worker.quarantined() {
                self.quarantined = true;
            }
            if worker.retire() == CQueryRetirement::Quarantined {
                self.quarantined = true;
            }
        }
        // The config mutex is read before the slot lock (it is a leaf either way).
        let resumed_failures = resumed_failure_count(&self.shared.config());
        let mut slot = lock(&self.shared.slot);
        let mut left_held = None;
        if slot
            .session
            .as_ref()
            .is_some_and(|session| session.thread_id == self.thread_id)
        {
            if let Some(mut session) = slot.session.take() {
                if let Some(join) = session.join.take() {
                    slot.exited.push(join);
                }
                if let Some(waiting) = session.held.take() {
                    *self.announce_after.borrow_mut() = waiting;
                }
            }
            // CQ-DEFER: a held query outlives no owner thread (a panic, or an
            // exit before the hold was looked at). It is settled below, outside
            // the slot lock.
            left_held = slot.deferred.take();
        }
        if let Some(held) = left_held {
            bump(&self.shared.diagnostics.deferred_dropped);
            let reason = if self.quarantined {
                GraphUnavailable::RestartRequired
            } else {
                GraphUnavailable::Invalidated
            };
            drop(slot);
            held.ticket.deliver(GraphTicketOutcome::Unavailable(reason));
            slot = lock(&self.shared.slot);
        }
        if self.quarantined {
            // slot -> cache is an allowed lock order. The flag and the clear are one
            // step, so a store that raced the quarantine cannot survive it.
            {
                let mut cache = lock(&self.shared.cache);
                self.shared.quarantined.store(true, Ordering::SeqCst);
                *cache = None;
            }
            // The count is added before the phase is published, still under the slot
            // lock (a plain atomic add, no lock taken), so an observer that reads the
            // phase as Quarantined also reads the count as already added.
            bump(&self.shared.diagnostics.quarantines);
            slot.phase = Phase::Quarantined {
                binding: self.binding.clone(),
            };
            drop(slot);
        } else if self.shared.closed.load(Ordering::SeqCst) {
            slot.phase = Phase::Closed;
        } else {
            let exit = self.exit.take().unwrap_or(Phase::Empty);
            slot.phase = match exit {
                // CP2a-D48: B published while this prepare ran, so its failures
                // judged an index that is gone. Do not wait for another publish.
                Phase::Suspended { .. }
                    if self.index_change_at_prepare.is_some_and(|seen| {
                        seen != self.shared.graph_index_change.load(Ordering::SeqCst)
                    }) =>
                {
                    // CP2a-D49: the same one-retry ledger as the hook.
                    slot.rebuild.consecutive_failures = resumed_failures;
                    slot.rebuild.last_failure = None;
                    Phase::Empty
                }
                other => other,
            };
        }
    }
}

fn session_main(context: SessionContext) {
    let shared = Arc::clone(&context.shared);
    let announce_after = Rc::new(RefCell::new(Vec::new()));
    let refusal_announce = Rc::new(RefCell::new(Vec::new()));
    {
        let mut guard = SessionGuard {
            shared: Arc::clone(&shared),
            thread_id: context.thread_id,
            binding: context.key.binding.clone(),
            worker: None,
            in_flight: None,
            exit: None,
            quarantined: false,
            index_change_at_prepare: None,
            announce_after: Rc::clone(&announce_after),
            refusal_announce: Rc::clone(&refusal_announce),
        };
        let outcome = catch_unwind(AssertUnwindSafe(|| run_session(&mut guard, &context)));
        if outcome.is_err() {
            bump(&shared.diagnostics.panics);
        }
    }
    // The guard has published the session's end (the slot phase), so a D-final
    // waiter that wakes now reads the final state.
    shared.signal_ready();
    // The guard has removed this session from the slot and dropped its sender,
    // so nothing can be queued behind this drain. It runs before the notices
    // below: a notifier that panics (it is outside `catch_unwind`) must not
    // leave a queued ticket unsettled.
    settle_queued(&context.receiver);
    // CQ-DEFER: the demands a held session made wait are announced once, now
    // that the slot is free (outside every lock). The held query's own stale
    // answer is not among them: announcing it would repeat notice → re-query →
    // stale (and five audit rows each time) for as long as edits continue.
    let waiting = std::mem::take(&mut *announce_after.borrow_mut());
    for project_id in waiting {
        if shared.take_unserved(&project_id) {
            shared.notify_ready(&project_id);
        }
    }
    // DR-PUBG-5-21: B published while the prepare that was then refused ran, so
    // no later publish will announce it. Now that the slot is free, once.
    let refused = std::mem::take(&mut *refusal_announce.borrow_mut());
    for project_id in refused {
        shared.notify_ready(&project_id);
    }
}

/// A Query queued for a session that ended before serving it settles as
/// invalidated, so no ticket waits on a thread that has gone.
fn settle_queued(receiver: &Receiver<Command>) {
    while let Ok(command) = receiver.try_recv() {
        if let Command::Query { ticket, .. } = command {
            ticket.deliver(GraphTicketOutcome::Unavailable(GraphUnavailable::Invalidated));
        }
    }
}

enum Next {
    /// Rebuild with the same (or rekeyed) demand, after the rate window.
    Rebuild,
    Exit,
}

fn run_session(guard: &mut SessionGuard, context: &SessionContext) {
    let mut key = context.key.clone();
    let mut epoch = context.epoch;
    loop {
        // A quarantined worker is never followed by another prepare on this thread.
        if guard.quarantined {
            return;
        }
        // CQ-DEFER: a held query (spawned for it, or a READY taken over) is
        // this thread's last work.
        if matches!(lock(&context.shared.slot).phase, Phase::Deferred) {
            run_deferred(guard, context, &mut key, &mut epoch);
            return;
        }
        match build_and_serve(guard, context, &mut key, &mut epoch) {
            Next::Rebuild => continue,
            Next::Exit => return,
        }
    }
}

/// How far `build_worker` got.
enum Built {
    /// The worker is prepared on this thread and not yet queried; the slot is
    /// not yet published as READY.
    Ready,
    /// The thread must exit; the reason is what a held query is told.
    Exit(GraphUnavailable),
}

fn build_and_serve(
    guard: &mut SessionGuard,
    context: &SessionContext,
    key: &mut GraphKey,
    epoch: &mut u64,
) -> Next {
    let shared = Arc::clone(&context.shared);
    match build_worker(guard, context, key, *epoch, None) {
        Built::Ready => {}
        Built::Exit(_) => return Next::Exit,
    }
    #[cfg(test)]
    {
        let hook = lock(&shared.publish_hook_for_test).take();
        if let Some(hook) = hook {
            hook();
        }
    }
    {
        let mut slot = lock(&shared.slot);
        if edge_or_closed(&shared, *epoch) {
            // Releasing the participant may take Core, never under the slot.
            drop(slot);
            retire_current(guard);
            return Next::Exit;
        }
        slot.phase = Phase::Ready;
        slot.rebuild.consecutive_failures = 0;
        slot.rebuild.last_failure = None;
        slot.drop_refusal(&key.project_id);
    }
    bump(&shared.diagnostics.prepares_ready);
    shared.signal_ready();
    if shared.take_unserved(&key.project_id) {
        shared.notify_ready(&key.project_id);
    }
    serve_until_retired(guard, context, key, epoch)
}

/// The rebuild window, the admission, the worker's
/// creation and its prepare, with the failure ledger. Ends at READY, which the
/// caller publishes (or not) itself.
fn build_worker(
    guard: &mut SessionGuard,
    context: &SessionContext,
    key: &GraphKey,
    epoch: u64,
    held: Option<&TicketShared>,
) -> Built {
    let shared = Arc::clone(&context.shared);
    if !wait_rebuild_window(context, epoch, held) {
        return Built::Exit(if held_cancelled(held) {
            GraphUnavailable::Cancelled
        } else {
            GraphUnavailable::Invalidated
        });
    }
    // LP-GATE (DR-CQD-GATE-3, 4): a held query's window opens here, before the
    // admission, once no Freshness cycle is in flight. The window then follows
    // the answer to its join. Past the wait budget the query goes on without
    // one, as before the gate; a cancellation or an edge is caught below.
    if let Some(ticket) = held {
        let window = shared.commit_gate.open_window(|| {
            !ticket.cancel.load(Ordering::SeqCst) && !edge_or_closed(&shared, epoch)
        });
        if let Some(window) = window {
            ticket.attach_window(window);
        }
    }
    let Some((snapshot, core, caller_epoch)) = admit(context, key, epoch) else {
        return Built::Exit(GraphUnavailable::Invalidated);
    };
    // DR-PUBG-5-18 (追補 4): the generation a refusal is recorded under is read
    // here, while this thread holds the participant. A switch needs the
    // participant gone before it can publish its Ready, so it is read before
    // any later Ready. The real worker releases the participant inside
    // `prepare`, so reading at the failure (even before `retire_current`) can
    // already be after a whole switch.
    let admitted_generation = shared.ready_generation.load(Ordering::SeqCst);
    // CQ-DEFER: a held query cancelled meanwhile creates no worker.
    if held_cancelled(held) {
        return Built::Exit(GraphUnavailable::Cancelled);
    }
    guard.worker = Some(context.factory.create(GraphWorkerStart {
        snapshot,
        binding: key.binding.clone(),
        core,
    }));
    // K32R-2: the epoch read at the admission above (never newer than the
    // worker), so a later activation always differs from it.
    {
        let mut slot = lock(&shared.slot);
        if let Some(session) = slot
            .session
            .as_mut()
            .filter(|session| session.thread_id == context.thread_id)
        {
            session.worker_caller_epoch = Some(caller_epoch);
        }
    }
    let prepare_started = Instant::now();
    bump(&shared.diagnostics.prepares_started);
    guard.index_change_at_prepare = Some(shared.graph_index_change.load(Ordering::SeqCst));
    {
        let mut slot = lock(&shared.slot);
        slot.rebuild.last_prepare_started = Some(prepare_started);
    }
    let prepared = guard
        .worker
        .as_mut()
        .map(|worker| worker.prepare(&key.project_id));
    match prepared {
        Some(Ok(())) => {}
        Some(Err(error)) => {
            let failure = classify_c_query_failure(&error);
            let (reason, effect) = prepare_failure(failure);
            retire_current(guard);
            if effect == PrepareFailureEffect::Quarantine {
                guard.quarantined = true;
            }
            if effect == PrepareFailureEffect::DoNotCount {
                guard.exit = Some(Phase::Empty);
                return Built::Exit(reason);
            }
            bump(&shared.diagnostics.prepare_failures);
            if effect == PrepareFailureEffect::Count {
                let config = shared.config();
                let mut slot = lock(&shared.slot);
                slot.rebuild.consecutive_failures =
                    slot.rebuild.consecutive_failures.saturating_add(1);
                slot.rebuild.last_failure_at = Some(Instant::now());
                slot.rebuild.last_failure = Some(reason);
                // DR-PUBG-5-21: the refused project, and the demand that met
                // the refusal, wait for its Graph Index build's publish. Under
                // the same slot lock as the ledger, and before the demand
                // below can wake B. A refusal of an old epoch is not recorded.
                //
                // If B published while this prepare ran (the same comparison as
                // D48), the refusal judged an index that is gone and no later
                // publish will announce it: no row is made. The failure wait is
                // lifted once (the count stays) and the project is announced
                // once, when the session has ended.
                if reason == GraphUnavailable::RegistrationUnavailable
                    && !edge_or_closed(&shared, epoch)
                {
                    let published_during_prepare = guard
                        .index_change_at_prepare
                        .is_some_and(|seen| seen != shared.graph_index_change.load(Ordering::SeqCst));
                    if published_during_prepare {
                        slot.rebuild.last_failure_at = None;
                        guard.refusal_announce.borrow_mut().push(key.project_id.clone());
                    } else {
                        slot.watch_refusal(&key.project_id, &key.project_id, epoch);
                    }
                }
                let failures = slot.rebuild.consecutive_failures;
                drop(slot);
                guard.exit = Some(if failures >= config.failures_before_suspend {
                    Phase::Suspended {
                        ready_generation: admitted_generation,
                        reason,
                        refused_project: Some(key.project_id.clone()),
                    }
                } else {
                    Phase::Empty
                });
                // DR-PUBG-5-14: the registration was refused, which B may be
                // able to fix. No lock of this owner is held here. A refusal
                // that ends after a lifecycle edge (a workspace switch) or a
                // close belongs to the old workspace, so it asks for nothing:
                // the demand event carries no binding, and a project of the
                // same name in the new workspace must not be woken by it.
                if reason == GraphUnavailable::RegistrationUnavailable
                    && !edge_or_closed(&shared, epoch)
                {
                    shared.request_index_build(&key.project_id);
                }
            }
            return Built::Exit(reason);
        }
        None => return Built::Exit(GraphUnavailable::Failed),
    }
    // READY: the worker is prepared on this thread and not yet queried.
    if shared.edge_epoch.load(Ordering::SeqCst) != epoch || shared.closed.load(Ordering::SeqCst) {
        retire_current(guard);
        return Built::Exit(GraphUnavailable::Invalidated);
    }
    Built::Ready
}

/// What the owner thread takes out of the slot once the begin released it.
struct Released {
    key: GraphKey,
    epoch: u64,
    request: Nir1GraphRequest,
    ticket: Arc<TicketShared>,
}

/// CQ-DEFER: waits for the release of the held query, then prepares a worker
/// for it and answers it at once. The READY is not published (the slot goes
/// from Preparing to InUse), so nothing else queues a query in between, and it
/// announces nothing: the one notice is the late result's cache fill. After
/// the query the worker is retired and the slot is Empty (no rebuild: the next
/// begin's own commits would only drift a READY made now).
fn run_deferred(
    guard: &mut SessionGuard,
    context: &SessionContext,
    key: &mut GraphKey,
    epoch: &mut u64,
) {
    let shared = Arc::clone(&context.shared);
    guard.exit = Some(Phase::Empty);
    let Some(held) = await_release(context) else {
        return;
    };
    *key = held.key;
    *epoch = held.epoch;
    guard.binding = key.binding.clone();
    // Until it is answered the held query is this thread's in-flight ticket,
    // so a panic settles it too.
    guard.in_flight = Some(Arc::clone(&held.ticket));
    match build_worker(guard, context, key, *epoch, Some(&held.ticket)) {
        Built::Ready => {}
        Built::Exit(reason) => {
            if let Some(ticket) = guard.in_flight.take() {
                ticket.deliver(GraphTicketOutcome::Unavailable(reason));
            }
            return;
        }
    }
    if held.ticket.cancel.load(Ordering::SeqCst) {
        // Settled as cancelled already: nothing is queried.
        guard.in_flight = None;
        retire_current(guard);
        return;
    }
    {
        let mut slot = lock(&shared.slot);
        slot.phase = Phase::InUse;
        slot.rebuild.consecutive_failures = 0;
        slot.rebuild.last_failure = None;
        slot.drop_refusal(&key.project_id);
    }
    bump(&shared.diagnostics.prepares_ready);
    let _ = serve_query(
        guard,
        context,
        *epoch,
        held.request,
        held.ticket,
        true,
    );
    retire_current(guard);
}

/// CQ-DEFER: the hold. Returns the released query, or None when it ended
/// otherwise; then it was settled here (`timeout`, `invalidated`) or by its
/// cancellation, and taken out of the slot.
fn await_release(context: &SessionContext) -> Option<Released> {
    let shared = &context.shared;
    loop {
        let wait = {
            let mut slot = lock(&shared.slot);
            let now = Instant::now();
            let (epoch, cancelled, released, deadline) = {
                let held = slot.deferred.as_ref()?;
                (
                    held.epoch,
                    held.ticket.cancel.load(Ordering::SeqCst),
                    held.released,
                    held.deadline,
                )
            };
            let ended = if edge_or_closed(shared, epoch) {
                Some(Some(GraphUnavailable::Invalidated))
            } else if cancelled {
                Some(None)
            } else if released {
                let held = slot.deferred.take()?;
                slot.phase = Phase::Preparing;
                if let Some(session) = slot.session.as_mut() {
                    session.key = held.key.clone();
                    session.retire_by = None;
                    session.epoch = held.epoch;
                    session.last_demand = now;
                    session.pending_rekey = None;
                }
                return Some(Released {
                    key: held.key,
                    epoch: held.epoch,
                    request: held.request,
                    ticket: held.ticket,
                });
            } else if now >= deadline {
                Some(Some(GraphUnavailable::Timeout))
            } else {
                None
            };
            match ended {
                Some(answer) => {
                    let held = slot.deferred.take()?;
                    // Deferred holds exactly while a query is held.
                    slot.phase = Phase::Retiring;
                    drop(slot);
                    if answer == Some(GraphUnavailable::Timeout) {
                        bump(&shared.diagnostics.deferred_expired);
                    } else {
                        bump(&shared.diagnostics.deferred_dropped);
                    }
                    if let Some(reason) = answer {
                        held.ticket.deliver(GraphTicketOutcome::Unavailable(reason));
                    }
                    return None;
                }
                None => deadline - now,
            }
        };
        match context.receiver.recv_timeout(wait) {
            Err(RecvTimeoutError::Timeout) => {}
            // The slot still holds this session's sender while it holds the
            // query, so this does not happen; the guard settles the hold.
            Err(RecvTimeoutError::Disconnected) => return None,
            // No query is queued while Deferred; refuse one as busy.
            Ok(Command::Query { ticket, .. }) => {
                ticket.deliver(GraphTicketOutcome::Unavailable(GraphUnavailable::Busy));
            }
            Ok(Command::Wake | Command::Retire | Command::Defer) => {}
        }
    }
}

fn retire_current(guard: &mut SessionGuard) {
    if let Some(worker) = guard.worker.take() {
        if worker.quarantined() {
            guard.quarantined = true;
        }
        if worker.retire() == CQueryRetirement::Quarantined {
            guard.quarantined = true;
        }
    }
}

/// Waits out the minimum rebuild interval and failure backoff, serving only
/// edge and retire commands meanwhile. Returns false when the thread must exit.
/// `held` is the ticket of a CQ-DEFER query: its cancellation (which wakes
/// this thread) ends the wait too, so it does not occupy the slot for the rest
/// of the window.
fn wait_rebuild_window(context: &SessionContext, epoch: u64, held: Option<&TicketShared>) -> bool {
    let shared = Arc::clone(&context.shared);
    lock(&shared.slot).phase = Phase::Preparing;
    loop {
        if held_cancelled(held) {
            return false;
        }
        let config = shared.config();
        let not_before = {
            let slot = lock(&shared.slot);
            rebuild_not_before(&config, &slot.rebuild)
        };
        let now = Instant::now();
        let Some(not_before) = not_before else {
            return !edge_or_closed(&shared, epoch);
        };
        if now >= not_before {
            return !edge_or_closed(&shared, epoch);
        }
        match context.receiver.recv_timeout(not_before - now) {
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => return false,
            Ok(Command::Wake) => {
                if edge_or_closed(&shared, epoch) {
                    bump(&shared.diagnostics.retired_edge);
                    return false;
                }
            }
            // No rekey is pending while preparing, so a Retire here is stale,
            // and a Defer can only be a stale one of the READY this replaced.
            Ok(Command::Retire | Command::Defer) => {}
            Ok(Command::Query { ticket, .. }) => {
                #[cfg(feature = "nir1-graph-eval")]
                ticket.eval_notes.busy("rebuild-window");
                ticket.deliver(GraphTicketOutcome::Unavailable(GraphUnavailable::Busy));
            }
        }
    }
}

fn held_cancelled(held: Option<&TicketShared>) -> bool {
    held.is_some_and(|ticket| ticket.cancel.load(Ordering::SeqCst))
}

fn edge_or_closed(shared: &Shared, epoch: u64) -> bool {
    shared.edge_epoch.load(Ordering::SeqCst) != epoch || shared.closed.load(Ordering::SeqCst)
}

/// Retire then take the pending rekey, if any. Returns true when the session
/// continues with the new key (phase Preparing), false when it must exit.
fn rekey(shared: &Shared, guard: &mut SessionGuard, key: &mut GraphKey, epoch: &mut u64) -> bool {
    retire_current(guard);
    if guard.quarantined {
        return false;
    }
    let mut slot = lock(&shared.slot);
    let next = slot
        .session
        .as_mut()
        .and_then(|session| session.pending_rekey.take());
    match next {
        Some(pending) => {
            if edge_or_closed(shared, pending.epoch) {
                return false;
            }
            let next = pending.key;
            if let Some(session) = slot.session.as_mut() {
                session.key = next.clone();
                session.epoch = pending.epoch;
                session.last_demand = pending.demand_at;
                session.retire_by = None;
            }
            slot.phase = Phase::Preparing;
            guard.binding = next.binding.clone();
            *key = next;
            *epoch = pending.epoch;
            true
        }
        None => false,
    }
}

/// Checks the admission conditions. The
/// workspace pin is kept only for prepare; the Native lock is never held here.
fn admit(
    context: &SessionContext,
    key: &GraphKey,
    epoch: u64,
) -> Option<(ActiveWorkspaceSnapshot, WorkspaceLifecycleCore, u64)> {
    let shared = &context.shared;
    if edge_or_closed(shared, epoch) {
        return None;
    }
    #[cfg(test)]
    {
        let hook = lock(&shared.admit_hook_for_test).clone();
        if let Some(hook) = hook {
            hook();
        }
    }
    let state = context.state.upgrade()?;
    let status = state.profile_egress.status();
    if profile_gate(&status).is_some() {
        return None;
    }
    let snapshot = active_workspace_snapshot(&state.ws).ok()?;
    let current = ready_binding(&state)?;
    if current != key.binding
        || snapshot.db().identity() != key.binding.authority_instance
        || snapshot.path().to_string_lossy().as_ref() != key.binding.locator.as_ref()
    {
        return None;
    }
    let core = state.ws.lifecycle_core();
    drop(state);
    if edge_or_closed(shared, epoch) {
        return None;
    }
    Some((snapshot, core, status.caller_epoch))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ServeNext {
    Ready,
    Rebuild,
    Exit,
}

fn retirement_due(deadline: Option<Instant>, now: Instant) -> bool {
    deadline.is_some_and(|at| now >= at)
}

/// Serves demand while READY. The worker is queried at most once; after the
/// query (or a stale verdict) it is retired and the session rebuilds.
fn serve_until_retired(
    guard: &mut SessionGuard,
    context: &SessionContext,
    key: &mut GraphKey,
    epoch: &mut u64,
) -> Next {
    let shared = Arc::clone(&context.shared);
    loop {
        let config = shared.config();
        let idle_remaining = {
            let mut slot = lock(&shared.slot);
            if matches!(slot.phase, Phase::Deferred) {
                // CQ-DEFER: a held query took this READY over. The worker was
                // prepared before that begin's own commits: retire it unqueried.
                drop(slot);
                retire_current(guard);
                bump(&shared.diagnostics.stale_ready_retired);
                return Next::Rebuild;
            }
            let remaining = slot.session.as_ref().map_or(Duration::ZERO, |session| {
                let mut deadline = idle_deadline(&config, session.last_demand);
                if matches!(slot.phase, Phase::Ready) {
                    if let Some(retire_by) = session.retire_by {
                        deadline = deadline.min(retire_by);
                    }
                }
                deadline.saturating_duration_since(Instant::now())
            });
            if remaining.is_zero() {
                let rekey_asked = matches!(slot.phase, Phase::Retiring);
                if rekey_asked || matches!(slot.phase, Phase::Ready) {
                    // Decided under the slot lock. Once Retiring, begin sends this
                    // session no Query, so none can wait behind the retirement.
                    slot.phase = Phase::Retiring;
                    drop(slot);
                    if !rekey_asked {
                        bump(&shared.diagnostics.retired_idle);
                    }
                    return retire_then_rekey_or_exit(guard, &shared, key, epoch);
                }
            }
            remaining
        };
        #[cfg(test)]
        shared.waiting_for_test.store(true, Ordering::SeqCst);
        match context.receiver.recv_timeout(idle_remaining) {
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => {
                retire_current(guard);
                return Next::Exit;
            }
            Ok(Command::Wake) => {
                if edge_or_closed(&shared, *epoch) {
                    bump(&shared.diagnostics.retired_edge);
                    begin_retiring(&shared);
                    retire_current(guard);
                    return Next::Exit;
                }
            }
            Ok(Command::Retire) => {
                if rekey_pending(&shared) {
                    return retire_then_rekey_or_exit(guard, &shared, key, epoch);
                }
            }
            // Looked at above, under the slot lock.
            Ok(Command::Defer) => {}
            Ok(Command::Query { request, ticket }) => {
                match serve_query(
                    guard,
                    context,
                    *epoch,
                    request,
                    ticket,
                    false,
                ) {
                    ServeNext::Ready => {}
                    ServeNext::Rebuild => return Next::Rebuild,
                    ServeNext::Exit => return Next::Exit,
                }
            }
        }
    }
}

/// Edge and shutdown retirement: a Ready session stops taking Queries first.
fn begin_retiring(shared: &Shared) {
    let mut slot = lock(&shared.slot);
    if matches!(slot.phase, Phase::Ready) {
        slot.phase = Phase::Retiring;
    }
}

/// A Retire command means something only while a rekey is pending for it.
/// Without one, the demand it announced was already served, so it is stale.
fn rekey_pending(shared: &Shared) -> bool {
    lock(&shared.slot)
        .session
        .as_ref()
        .is_some_and(|session| session.pending_rekey.is_some())
}

fn retire_then_rekey_or_exit(
    guard: &mut SessionGuard,
    shared: &Shared,
    key: &mut GraphKey,
    epoch: &mut u64,
) -> Next {
    if rekey(shared, guard, key, epoch) {
        Next::Rebuild
    } else {
        retire_current(guard);
        Next::Exit
    }
}

/// `held` is a CQ-DEFER query: a cancellation then leaves the slot as it is
/// (InUse until the thread exits) instead of publishing the worker as READY.
fn serve_query(
    guard: &mut SessionGuard,
    context: &SessionContext,
    epoch: u64,
    request: Nir1GraphRequest,
    ticket: Arc<TicketShared>,
    held: bool,
) -> ServeNext {
    let shared = &context.shared;
    guard.in_flight = Some(Arc::clone(&ticket));
    if edge_or_closed(shared, epoch) {
        ticket.deliver(GraphTicketOutcome::Unavailable(GraphUnavailable::Invalidated));
        guard.in_flight = None;
        retire_current(guard);
        return ServeNext::Exit;
    }
    if ticket.cancel.load(Ordering::SeqCst) {
        ticket.deliver(GraphTicketOutcome::Unavailable(GraphUnavailable::Cancelled));
        guard.in_flight = None;
        if !held {
            return_to_ready(shared);
        }
        return ServeNext::Ready;
    }
    // K32R-2: a worker made while the profile was unrestricted can outlive the
    // restricted barrier. Look at the gate once more where the query starts:
    // while it is closed nothing is queried and the worker is retired (never
    // returned to READY). The worker's input holds nothing profile-derived and
    // it reads the local database only; what is handed out is decided by
    // `gate_reason` and `PublicationGuard::finish`. The profile mutex is taken
    // here exactly as in `admit` (owner thread, no Graph lock held).
    #[cfg(test)]
    {
        let hook = lock(&shared.query_hook_for_test).clone();
        if let Some(hook) = hook {
            hook();
        }
    }
    // The same read also compares the caller_epoch the worker was admitted
    // under: an activation after it retires the worker unqueried (the slot lock
    // is taken after the profile mutex is released, never nested).
    let status = context
        .state
        .upgrade()
        .map(|state| state.profile_egress.status());
    let worker_epoch = lock(&shared.slot)
        .session
        .as_ref()
        .filter(|session| session.thread_id == context.thread_id)
        .and_then(|session| session.worker_caller_epoch);
    let closed = match status {
        Some(status) => profile_gate(&status).or_else(|| {
            (worker_epoch != Some(status.caller_epoch)).then_some(GraphUnavailable::Invalidated)
        }),
        None => Some(GraphUnavailable::Invalidated),
    };
    if let Some(reason) = closed {
        ticket.deliver(GraphTicketOutcome::Unavailable(reason));
        guard.in_flight = None;
        retire_current(guard);
        return ServeNext::Exit;
    }
    let Some(worker) = guard.worker.as_mut() else {
        ticket.deliver(GraphTicketOutcome::Unavailable(GraphUnavailable::Failed));
        guard.in_flight = None;
        return ServeNext::Exit;
    };
    let result = worker.query(&request, &ticket.cancel);
    #[cfg(feature = "nir1-graph-eval")]
    ticket.eval_notes.worker_check(result.as_ref().err().map(classify_c_query_failure));
    let worker = guard.worker.take();
    let quarantined = worker.as_ref().is_some_and(|worker| worker.quarantined());
    let retirement = worker.map(|worker| worker.retire());
    let retirement_quarantined = retirement == Some(CQueryRetirement::Quarantined);
    let outcome = match result {
        Ok(projection) => {
            if edge_or_closed(shared, epoch) {
                GraphTicketOutcome::Unavailable(GraphUnavailable::Invalidated)
            } else if ticket.cancel.load(Ordering::SeqCst) {
                GraphTicketOutcome::Unavailable(GraphUnavailable::Cancelled)
            } else {
                if projection.graph.scene_total > MAX_GRAPH_SCENES {
                    bump(&shared.diagnostics.scene_total_over_cap);
                }
                let query_scene = request.query_scene_id.as_str();
                if projection
                    .graph
                    .scenes
                    .iter()
                    .any(|scene| scene.scene_id == query_scene)
                {
                    bump(&shared.diagnostics.query_scene_associated);
                }
                GraphTicketOutcome::Available(Arc::new(projection))
            }
        }
        Err(error) => {
            let failure = classify_c_query_failure(&error);
            #[cfg(feature = "nir1-graph-eval")]
            if matches!(failure, CQueryFailure::CapacityBusy) {
                ticket.eval_notes.busy("worker-capacity");
            }
            if matches!(
                failure,
                CQueryFailure::Unavailable(UnavailableReason::RegistrationDrift)
            ) {
                bump(&shared.diagnostics.drift_at_query);
            }
            GraphTicketOutcome::Unavailable(query_failure(failure))
        }
    };
    ticket.deliver(outcome);
    guard.in_flight = None;
    if quarantined || retirement_quarantined {
        guard.quarantined = true;
        return ServeNext::Exit;
    }
    if edge_or_closed(shared, epoch) {
        return ServeNext::Exit;
    }
    ServeNext::Rebuild
}

fn return_to_ready(shared: &Shared) {
    lock(&shared.slot).phase = Phase::Ready;
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PrepareFailureEffect {
    Count,
    DoNotCount,
    Quarantine,
}

fn prepare_failure(failure: CQueryFailure) -> (GraphUnavailable, PrepareFailureEffect) {
    match failure {
        CQueryFailure::Unavailable(_)
        | CQueryFailure::Deadline
        | CQueryFailure::Cancelled
        | CQueryFailure::WorkerStartup
        | CQueryFailure::Other => (GraphUnavailable::WorkerUnavailable, PrepareFailureEffect::Count),
        CQueryFailure::BindingLost => (GraphUnavailable::Invalidated, PrepareFailureEffect::DoNotCount),
        CQueryFailure::CapacityBusy => (GraphUnavailable::Busy, PrepareFailureEffect::DoNotCount),
        CQueryFailure::CleanupUnproved => (
            GraphUnavailable::RestartRequired,
            PrepareFailureEffect::Quarantine,
        ),
        CQueryFailure::StartupRegistrationRefused => (
            GraphUnavailable::RegistrationUnavailable,
            PrepareFailureEffect::Count,
        ),
    }
}

fn query_failure(failure: CQueryFailure) -> GraphUnavailable {
    match failure {
        CQueryFailure::Unavailable(reason) => GraphUnavailable::from_category(reason.category()),
        CQueryFailure::Deadline => GraphUnavailable::Timeout,
        CQueryFailure::Cancelled => GraphUnavailable::Cancelled,
        CQueryFailure::BindingLost => GraphUnavailable::Invalidated,
        CQueryFailure::CapacityBusy => GraphUnavailable::Busy,
        CQueryFailure::CleanupUnproved => GraphUnavailable::RestartRequired,
        CQueryFailure::StartupRegistrationRefused
        | CQueryFailure::WorkerStartup
        | CQueryFailure::Other => GraphUnavailable::Failed,
    }
}

/// Core's snapshot when it is Ready; any other state has no Graph binding.
fn ready_binding(state: &AppState) -> Option<LiveBinding> {
    let snapshot = state.ws.lifecycle_core().snapshot().ok()?;
    match snapshot.state {
        LifecycleState::Ready(binding) => Some(binding),
        _ => None,
    }
}

/// Pure: the minimum-interval and failure-backoff deadline for the next prepare.
pub(crate) fn rebuild_not_before(
    config: &GraphOwnerConfig,
    ledger: &RebuildLedger,
) -> Option<Instant> {
    let mut not_before = ledger
        .last_prepare_started
        .map(|started| started + config.rebuild_min_interval);
    if ledger.consecutive_failures > 0 {
        if let Some(failed_at) = ledger.last_failure_at {
            let backoff_until = failed_at + failure_backoff(config, ledger.consecutive_failures);
            not_before = Some(match not_before {
                Some(existing) => existing.max(backoff_until),
                None => backoff_until,
            });
        }
    }
    not_before
}

/// CP2a-D49: the ledger a resume leaves behind, `failures_before_suspend - 1`.
/// The next prepare failure reaches the threshold and suspends again; a success
/// resets the ledger to 0 as before. The backoff step follows the ledger.
pub(crate) fn resumed_failure_count(config: &GraphOwnerConfig) -> u32 {
    config.failures_before_suspend.saturating_sub(1)
}

/// Pure: 0 for no failures, otherwise initial × 2^(n−1) capped at the maximum.
pub(crate) fn failure_backoff(config: &GraphOwnerConfig, consecutive_failures: u32) -> Duration {
    if consecutive_failures == 0 {
        return Duration::ZERO;
    }
    let mut delay = config.failure_backoff_initial;
    for _ in 1..consecutive_failures.min(65) {
        if delay >= config.failure_backoff_max {
            break;
        }
        match delay.checked_mul(2) {
            Some(doubled) => delay = doubled,
            None => return config.failure_backoff_max,
        }
    }
    delay.min(config.failure_backoff_max)
}

/// Pure: the idle deadline, measured from the last demand.
pub(crate) fn idle_deadline(config: &GraphOwnerConfig, last_demand: Instant) -> Instant {
    last_demand + config.idle_retire_after
}

/// Pure: a cache entry is usable only for the same key and edge epoch, and
/// strictly before its TTL (exactly at the TTL it is not).
fn cache_entry_usable(
    entry: &CacheEntry,
    key: &CacheKey,
    edge_epoch: u64,
    now: Instant,
    ttl: Duration,
) -> bool {
    entry.key == *key && entry.edge_epoch == edge_epoch && now < entry.stored_at + ttl
}

/// Pure: a quarantined binding conflicts with a target by locator, workspace
/// identity, or the same main database file identity.
pub(crate) fn quarantine_conflicts(
    quarantined: &LiveBinding,
    locator: &str,
    workspace_id: Option<&str>,
    identity: Option<&str>,
) -> bool {
    quarantined.locator.as_ref() == locator
        || workspace_id.is_some_and(|id| quarantined.workspace_id.as_ref() == id)
        || identity.is_some_and(|id| quarantined.matches_main_database_file_identity(id))
}

