//! CP-3a S2a tests: the Graph slot of a Related Scenes operation, its await,
//! its settle declaration and the wire that carries them. A fake worker drives
//! the product owner. An `Operation` needs a live Chronicle index proof that
//! only the database crate can build, so the paths that end a lease (release,
//! owner release, invalidation, a workspace transition, expiry, the hand-over
//! in `begin`, settle) are generic over `LeaseEnd` and run here on a registry
//! of `FakeOperation`s, each with a real Graph ticket (DR-CP3A-46).
use super::*;
use crate::nir1_graph_product::{
    GraphReadyNotice, GraphSlotKind, GraphWorker, GraphWorkerFactory, GraphWorkerStart,
};
use grimodex_db::narrative_extraction::nir1_graph::{
    c_query_worker::CQueryRetirement, Nir1QualifiedGraph,
};
use grimodex_db::narrative_extraction::Nir1GraphRequest;
use grimodex_db::state::ActiveWorkspaceSnapshot;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

const PROJECT: &str = "graph-project";
const SCENE: &str = "graph-scene";
const SEED: &str = "seed-entity";

#[derive(Clone, Copy, Default)]
enum QueryMode {
    #[default]
    Ok,
    Hold,
    Unavailable(grimodex_db::narrative_extraction::nir1_graph::worker_frame::UnavailableReason),
}

#[derive(Default)]
struct FakePlan {
    creates: AtomicUsize,
    queries: AtomicUsize,
    query_mode: Mutex<QueryMode>,
    release: AtomicBool,
}

struct FakeFactory(Arc<FakePlan>);

impl GraphWorkerFactory for FakeFactory {
    fn create(&self, start: GraphWorkerStart) -> Box<dyn GraphWorker> {
        self.0.creates.fetch_add(1, Ordering::SeqCst);
        Box::new(FakeWorker {
            plan: Arc::clone(&self.0),
            snapshot: Some(start.snapshot),
        })
    }
}

struct FakeWorker {
    plan: Arc<FakePlan>,
    snapshot: Option<ActiveWorkspaceSnapshot>,
}

impl GraphWorker for FakeWorker {
    fn prepare(&mut self, _project_id: &str) -> Result<()> {
        Ok(())
    }

    fn query(
        &mut self,
        request: &Nir1GraphRequest,
        cancel: &AtomicBool,
    ) -> Result<grimodex_db::narrative_extraction::nir1_graph::worker_projection::Nir1GraphProjection>
    {
        self.plan.queries.fetch_add(1, Ordering::SeqCst);
        let mode = *self.plan.query_mode.lock().expect("query mode");
        match mode {
            QueryMode::Ok => {}
            QueryMode::Hold => {
                while !self.plan.release.load(Ordering::SeqCst) && !cancel.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(1));
                }
                if cancel.load(Ordering::SeqCst) {
                    return Err(anyhow!("NIR1_GRAPH_WORKER_CALLER_CANCELLED"));
                }
            }
            QueryMode::Unavailable(reason) => {
                return Err(
                    grimodex_db::narrative_extraction::nir1_graph::c_query_worker::CQueryWorkerUnavailable {
                        reason,
                    }
                    .into(),
                )
            }
        }
        Ok(
            grimodex_db::narrative_extraction::nir1_graph::worker_projection::Nir1GraphProjection {
                project_id: request.project_id.clone(),
                query_scene_id: request.query_scene_id.clone(),
                scope_revision: Some("scope-revision".into()),
                graph: Nir1QualifiedGraph {
                    seed_entity_id: request.seed_entity_id.clone(),
                    generation: 1,
                    nodes: Vec::new(),
                    edges: Vec::new(),
                    scene_total: 0,
                    scenes: Vec::new(),
                },
                elapsed: Duration::ZERO,
            },
        )
    }

    fn quarantined(&self) -> bool {
        false
    }

    fn retire(self: Box<Self>) -> CQueryRetirement {
        drop(self.snapshot);
        CQueryRetirement::Retired
    }
}

fn set_mode(plan: &FakePlan, mode: QueryMode) {
    *plan.query_mode.lock().expect("query mode") = mode;
}

fn wait_until(what: &str, condition: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !condition() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(1));
    }
}

struct Fixture {
    root: PathBuf,
    state: Arc<AppState>,
    plan: Arc<FakePlan>,
    /// Graph-ready notices already seen when the worker became READY: warming
    /// a demand that was told to wait announces its own READY (CP-2a).
    warm_notices: AtomicUsize,
}

impl Fixture {
    fn new() -> Self {
        Self::with(true, true)
    }

    /// `publish` opens the test-only publication gate; `restricted` activates
    /// the restricted D2a profile. The fake worker is always installed.
    fn with(publish: bool, restricted: bool) -> Self {
        let root = std::env::temp_dir().join(format!("related-graph-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join(".grimodex")).expect("workspace directory");
        std::fs::write(
            root.join(".grimodex/workspace.json"),
            r#"{"id":"related-graph-workspace"}"#,
        )
        .expect("workspace metadata");
        let backend =
            crate::Backend::new(root.join("app").to_string_lossy().into_owned(), None, None)
                .expect("Native backend");
        let state = Arc::clone(&backend.state);
        let db = grimodex_db::Database::new(&root.join("grimodex.db")).expect("database");
        db.migrate().expect("schema");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects(id,title) VALUES (?1,'Graph')",
                [PROJECT],
            )?;
            conn.execute(
                "INSERT INTO tree_nodes (id, project_id, node_type, title, content)
                 VALUES (?1, ?2, 'scene', 'Scene', '')",
                [SCENE, PROJECT],
            )?;
            Ok(())
        })
        .expect("workspace rows");
        let authority =
            grimodex_db::state::WorkspaceAuthority::from_database_for_test(db, root.clone())
                .expect("authority");
        *state.ws.inner.lock().expect("workspace") = Some(
            grimodex_db::state::ActiveWorkspace::new(Arc::clone(&authority)),
        );
        state
            .workspace_lifecycle
            .ensure_authority_ready(&state.ws)
            .expect("Ready publication");
        if restricted {
            state
                .profile_egress
                .activate_first_restricted_publication(
                    &crate::main_grant::ConsumedProfileActivation::for_test(),
                    true,
                )
                .expect("restricted profile");
        }
        let plan = Arc::new(FakePlan::default());
        if publish {
            state.nir1_graph.open_publication_for_test();
        }
        state
            .nir1_graph
            .set_config_for_test(crate::nir1_graph_product::GraphOwnerConfig {
                idle_retire_after: Duration::from_millis(300),
                rebuild_min_interval: Duration::from_millis(30),
                failure_backoff_initial: Duration::from_millis(20),
                failure_backoff_max: Duration::from_millis(80),
                failures_before_suspend: 5,
                cache_ttl: Duration::from_secs(5),
            });
        state
            .nir1_graph
            .install_worker_factory_for_test(Arc::new(FakeFactory(Arc::clone(&plan))));
        Self {
            root,
            state,
            plan,
            warm_notices: AtomicUsize::new(0),
        }
    }

    fn query() -> GraphQuery {
        GraphQuery {
            project_id: PROJECT.into(),
            query_scene_id: SCENE.into(),
            seed_entity_id: SEED.into(),
        }
    }

    /// Warms the worker until the next query is accepted.
    ///
    /// A begin made while an earlier query still holds the slot (InUse, e.g. a
    /// CQ-DEFER query, which retires its worker and leaves the slot Empty with no
    /// rebuild) is answered Busy and starts nothing. So the begin is made again
    /// whenever the slot is Empty, never when it is Ready (that would take it).
    fn warm(&self) {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let kind = self.state.nir1_graph.slot_kind_for_test();
            if kind == GraphSlotKind::Ready {
                break;
            }
            if kind == GraphSlotKind::Empty {
                let _ = self.state.nir1_graph.begin(&self.state, Self::query());
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for READY (slot {kind:?})"
            );
            std::thread::sleep(Duration::from_millis(1));
        }
        wait_until("the READY notice", || !self.all_graph_events().is_empty());
        self.warm_notices
            .store(self.all_graph_events().len(), Ordering::SeqCst);
    }

    /// A state that started a pending query, released as `begin` releases it.
    fn pending(&self) -> GraphState {
        self.warm();
        let graph = GraphState::default();
        let wire = start_released(&graph, &self.state);
        assert_eq!(wire, json!({"status": "pending"}));
        graph
    }

    /// The notices after the warm-up: what the operation under test caused.
    fn graph_events(&self) -> Vec<String> {
        let skip = self.warm_notices.load(Ordering::SeqCst);
        self.all_graph_events().into_iter().skip(skip).collect()
    }

    fn all_graph_events(&self) -> Vec<String> {
        self.state
            .events
            .pending_for_test()
            .into_iter()
            .filter(|(channel, _)| channel == "related-scenes:graph-ready")
            .map(|(_, payload)| payload)
            .collect()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.plan.release.store(true, Ordering::SeqCst);
        self.state.nir1_graph.close_for_shutdown();
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline
            && !matches!(
                self.state.nir1_graph.slot_kind_for_test(),
                GraphSlotKind::Closed | GraphSlotKind::Empty | GraphSlotKind::Quarantined
            )
        {
            std::thread::sleep(Duration::from_millis(1));
        }
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// Lets a held query go and waits until the worker has returned it, so what
/// the ticket's end caused (a cache entry, a notice) has happened by then. A
/// released (CQ-DEFER) query's session ends Empty; a D-final one rebuilds.
fn let_the_query_end(fixture: &Fixture) {
    fixture.plan.release.store(true, Ordering::SeqCst);
    wait_until("the query to leave the worker", || {
        matches!(
            fixture.state.nir1_graph.slot_kind_for_test(),
            GraphSlotKind::Empty | GraphSlotKind::Ready | GraphSlotKind::Closed
        )
    });
}

/// What `begin` does with the Graph of a seeded request: hand the query over
/// (held) and, once its own commits are over, release it (CQ-DEFER).
fn start_released(graph: &GraphState, state: &Arc<AppState>) -> Value {
    let wire = graph.start(state, Fixture::query());
    graph.release_after_own_commits();
    wire
}

fn live_ir(ir: IrState) -> impl Fn() -> LeaseProbe {
    move || LeaseProbe { live: true, ir }
}

fn plan_of(claim: Claim) -> AwaitPlan {
    match claim {
        Claim::Await(plan) => plan,
        Claim::Reply(reason) => panic!("expected an await plan, got a reply {}", reason.as_str()),
        Claim::Violation => panic!("expected an await plan, got a violation"),
    }
}

fn ids(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| (*value).to_owned()).collect()
}

fn dense(values: &[&str]) -> HashSet<String> {
    values.iter().map(|value| (*value).to_owned()).collect()
}

// ---- begin ---------------------------------------------------------------

#[test]
fn begin_without_a_lease_is_not_requested_and_does_not_touch_the_owner() {
    // D6 (N-5): no IR operation, no Graph query. N-1's seedless half is the
    // `begin_blocking` shape: `graph_wire` is `None`, so no `graph` key exists.
    let fixture = Fixture::new();
    let wire = begin_graph::<FakeOperation>(&fixture.state, None, PROJECT, SCENE, SEED);
    assert_eq!(wire, graph_unavailable(GraphUnavailable::NotRequested));
    assert_eq!(fixture.state.nir1_graph.diagnostics().begins, 0);
    assert_eq!(fixture.plan.creates.load(Ordering::SeqCst), 0);
}

#[test]
fn begin_with_seed_while_pub_g_is_closed_reports_not_activated_and_runs_no_query() {
    // N-2: the gate is closed in production (`PRODUCT_GRAPH_PUBLISHED` is
    // false). The fixture leaves the test gate closed, as production does.
    let fixture = Fixture::with(false, true);
    let graph = GraphState::default();
    let wire = graph.start(&fixture.state, Fixture::query());
    assert_eq!(wire, graph_unavailable(GraphUnavailable::NotActivated));
    assert_eq!(wire["reason"], "not-activated");
    let diagnostics = fixture.state.nir1_graph.diagnostics();
    assert_eq!(diagnostics.begins, 1);
    assert_eq!(
        diagnostics.unavailable[GraphUnavailable::NotActivated as usize],
        1
    );
    assert_eq!(fixture.plan.creates.load(Ordering::SeqCst), 0);
    assert_eq!(
        fixture.state.nir1_graph.slot_kind_for_test(),
        GraphSlotKind::Empty
    );
    // The await answers the same reason at once: no wait, no read, no claim.
    for _ in 0..2 {
        match graph.claim(&[]) {
            Claim::Reply(GraphUnavailable::NotActivated) => {}
            _ => panic!("a closed gate must answer not-activated"),
        }
    }
    assert_eq!(fixture.state.nir1_graph.diagnostics().begins, 1);
    assert_eq!(fixture.plan.queries.load(Ordering::SeqCst), 0);
}

#[test]
fn an_unrestricted_profile_starts_a_query_when_the_gate_is_open() {
    // K3/2 (Graph row): the Graph is for the screen only, so an unrestricted
    // profile gets it like a restricted one once PUB-G is open.
    let fixture = Fixture::with(true, false);
    assert!(!fixture.state.profile_egress.status().restricted);
    let graph = fixture.pending();
    assert!(!graph.is_settled());
    graph.set_dense_scene_ids(dense(&[]));
    let plan = plan_of(graph.claim(&[]));
    let outcome = await_graph(
        &fixture.state,
        &graph,
        &plan,
        Duration::from_secs(2),
        live_ir(IrState::Available),
    );
    assert!(
        matches!(outcome, GraphAwait::Ready(_)),
        "the Graph reaches the join"
    );
    assert_eq!(fixture.plan.queries.load(Ordering::SeqCst), 1);
    // The warm-up's worker and the held query's own.
    assert_eq!(fixture.plan.creates.load(Ordering::SeqCst), 2);
    assert_eq!(gate_reason(&fixture.state), None);
    graph.declare(GraphTicketUse::Unused);
    let_the_query_end(&fixture);
}

#[test]
fn an_unrestricted_profile_with_a_closed_gate_is_still_not_activated() {
    let fixture = Fixture::with(false, false);
    let graph = GraphState::default();
    let wire = graph.start(&fixture.state, Fixture::query());
    assert_eq!(wire["reason"], "not-activated");
    assert_eq!(fixture.plan.creates.load(Ordering::SeqCst), 0);
}

#[test]
fn a_restricted_profile_before_its_stop_is_confirmed_starts_no_query() {
    let fixture = Fixture::with(true, true);
    fixture
        .state
        .profile_egress
        .begin_startup_barrier()
        .expect("barrier");
    let graph = GraphState::default();
    let wire = graph.start(&fixture.state, Fixture::query());
    assert_eq!(wire["reason"], "not-activated");
    assert_eq!(fixture.plan.creates.load(Ordering::SeqCst), 0);
}

#[test]
fn begin_with_seed_and_ready_owner_returns_pending_without_a_ticket_string() {
    // N-3: `pending`, and the wire carries no ticket of its own (D1).
    let fixture = Fixture::new();
    let graph = fixture.pending();
    assert!(!graph.is_settled());
    assert_eq!(graph_pending().as_object().expect("object").len(), 1);
}

#[test]
fn a_cache_hit_answers_pending_and_waits_for_nothing() {
    let fixture = Fixture::new();
    let first = fixture.pending();
    first.set_dense_scene_ids(dense(&[]));
    let plan = plan_of(first.claim(&[]));
    let outcome = await_graph(
        &fixture.state,
        &first,
        &plan,
        Duration::from_secs(2),
        live_ir(IrState::Available),
    );
    assert!(matches!(outcome, GraphAwait::Ready(_)));
    // The renderer did not use it: the late result fills the cache once.
    first.declare(GraphTicketUse::Unused);
    assert_eq!(fixture.state.nir1_graph.cache_len_for_test(), 1);
    let second = GraphState::default();
    let wire = start_released(&second, &fixture.state);
    assert_eq!(wire, json!({"status": "pending"}));
    second.set_dense_scene_ids(dense(&[]));
    let plan = plan_of(second.claim(&[]));
    let started = Instant::now();
    let outcome = await_graph(
        &fixture.state,
        &second,
        &plan,
        Duration::from_secs(2),
        live_ir(IrState::Available),
    );
    assert!(matches!(outcome, GraphAwait::Ready(_)));
    assert!(started.elapsed() < Duration::from_millis(500));
}

/// LP-GATE (DR-CQD-GATE-6 (e)(g)(h)): a cache hit's slot carries the Graph
/// window its answer was made in; the join ends it (`release_window`), and so
/// does a declaration that settles the slot.
#[test]
fn a_cache_hit_keeps_its_window_until_the_join_or_a_declaration_ends_it() {
    let fixture = Fixture::new();
    let gate = fixture.state.nir1_graph.commit_gate();
    gate.set_limits_for_test(crate::nir1_graph_commit_gate::GateLimits {
        lease_max: Duration::from_secs(60),
        ..Default::default()
    });
    let first = fixture.pending();
    first.set_dense_scene_ids(dense(&[]));
    let plan = plan_of(first.claim(&[]));
    assert!(matches!(
        await_graph(
            &fixture.state,
            &first,
            &plan,
            Duration::from_secs(2),
            live_ir(IrState::Available),
        ),
        GraphAwait::Ready(_)
    ));
    assert_eq!(gate.live_for_test().0, 1, "the answer keeps its window");
    first.declare(GraphTicketUse::Unused);
    assert_eq!(gate.live_for_test().0, 1, "moved into the cache");
    let second = GraphState::default();
    start_released(&second, &fixture.state);
    assert_eq!(gate.live_for_test().0, 1, "moved into the child's slot");
    second.release_window();
    assert_eq!(gate.live_for_test().0, 0, "the join ends it");
    second.release_window();
    // A declaration on a cache hit that still holds its window ends it too.
    let third = fixture.pending();
    third.set_dense_scene_ids(dense(&[]));
    let plan = plan_of(third.claim(&[]));
    let _ = await_graph(
        &fixture.state,
        &third,
        &plan,
        Duration::from_secs(2),
        live_ir(IrState::Available),
    );
    third.declare(GraphTicketUse::Unused);
    let fourth = GraphState::default();
    start_released(&fourth, &fixture.state);
    assert_eq!(gate.live_for_test().0, 1);
    fourth.declare(GraphTicketUse::Cancelled);
    assert_eq!(gate.live_for_test().0, 0);
}

/// LP-GATE: in `await_request` the window of a cache hit is put under a guard
/// right after the claim and ended right after the live requalification
/// (`assemble`), before the rest of the checks (source order, as the join
/// itself is not reachable without the IPC registry).
///
/// Kept on purpose (review P3-5): no behavioural test reaches
/// `await_request` (it needs the operation registry and an IR operation), and
/// `release_window` itself is tested by behaviour above. A reformatting of
/// these lines makes a `find` fail loudly here, never pass silently.
#[test]
fn the_join_ends_a_cache_hits_window_right_after_its_requalification() {
    let source = include_str!("graph.rs");
    let body = &source[source
        .find("async fn await_request(")
        .expect("await_request")..];
    let body = &body[..body.find("\n}\n").expect("end of await_request")];
    let claim = body.find("Claim::Await(plan) => plan,").expect("claim");
    let guard = body
        .find("let window = CachedWindowRelease(lease.clone());")
        .expect("the guard");
    let assemble = body
        .find("graph_response::assemble(&state, &lease, &projection, &raw_scene_ids)")
        .expect("assemble");
    let release = body.find("drop(window);").expect("the release");
    let classify = body
        .find("let assembled = match assembled {")
        .expect("classify");
    assert!(claim < guard && guard < assemble && assemble < release && release < classify);
}

/// K6/7 (ii-b) (2-2): the evaluation build's three hooks in `await_request`
/// sit where the record needs them (source order, for the same reason as the
/// test above): the waiter is taken before the plan moves into the blocking
/// join, the requalification is noted right after its result is in hand and
/// before the result is classified, and `returned` is noted last, after the
/// handle of the Graph-only row is kept and before the payload leaves.
#[test]
fn the_requalification_hooks_sit_at_the_result_and_at_the_return() {
    let source = include_str!("graph.rs");
    let body = &source[source
        .find("async fn await_request(")
        .expect("await_request")..];
    let body = &body[..body.find("\n}\n").expect("end of await_request")];
    let claim = body.find("Claim::Await(plan) => plan,").expect("claim");
    let waiter = body
        .find("let eval_waiter = eval_waiter_of(&plan);")
        .expect("the waiter hook");
    let join = body.find("tokio::task::spawn_blocking(move || {").expect("the join");
    let assemble = body
        .find("graph_response::assemble(&state, &lease, &projection, &raw_scene_ids)")
        .expect("assemble");
    let noted = body
        .find("eval_note_requalification(eval_waiter.as_ref(), &assembled);")
        .expect("the requalification hook");
    let classify = body
        .find("let assembled = match assembled {")
        .expect("classify");
    let kept = body
        .find("graph_response::keep_click(&lease.data.graph, click);")
        .expect("keep_click");
    let returned = body
        .find("eval_note_requalification_returned(eval_waiter.as_ref());")
        .expect("the returned hook");
    let leaves = body.find("Ok(wire)").expect("the payload");
    assert!(claim < waiter && waiter < join);
    assert!(assemble < noted && noted < classify);
    assert!(kept < returned && returned < leaves);
}

/// K32R-4: the return-time recheck of the entry sits before the handle of a
/// Graph-only row is kept (source order, for the same reason as above), the
/// handle is kept nowhere else, and nothing that can fail follows the keeping
/// in `await_request` (the entry's own `finish` is skipped once this ran).
#[test]
fn the_entry_recheck_comes_before_the_click_handle_is_kept() {
    let source = include_str!("graph.rs");
    let body = &source[source
        .find("async fn await_request(")
        .expect("await_request")..];
    let body = &body[..body.find("\n}\n").expect("end of await_request")];
    let recheck = body
        .find("keep_once_returned(&state, guard, finished, || {")
        .expect("the recheck");
    let kept = body
        .find("graph_response::keep_click(&lease.data.graph, click);")
        .expect("keep_click");
    assert!(recheck < kept);
    assert_eq!(body.matches("keep_click(").count(), 1);
    let after = &body[kept..];
    let after = &after[after.find("})?;").expect("the end of the recheck") + 4..];
    assert!(
        !after.contains('?') && !after.contains("return "),
        "no failing step after the handle is kept"
    );
    // `graph_continue` rechecks once: only when the keeping did not.
    let wrapper = &source[source
        .find("pub(crate) async fn graph_continue(")
        .expect("graph_continue")..];
    let wrapper = &wrapper[..wrapper.find("\n}\n").expect("end of graph_continue")];
    assert_eq!(wrapper.matches("guard.finish(&state)").count(), 1);
    assert!(wrapper.contains("if !finished.load(Ordering::SeqCst) {"));
}

/// K32R-4 / §3.5 (6): a payload discarded by the recheck because the profile
/// was activated after an unrestricted admission keeps no handle, and a
/// recheck that ran is recorded.
#[test]
fn a_payload_discarded_by_the_recheck_keeps_no_click_handle() {
    let fixture = Fixture::with(true, false);
    let guard = crate::publication_guard::PublicationGuard::admit(&fixture.state, None)
        .expect("an unrestricted profile admits");
    let finished = AtomicBool::new(false);
    let mut kept = false;
    keep_once_returned(&fixture.state, &guard, &finished, || kept = true)
        .expect("nothing changed");
    assert!(kept, "an unchanged profile keeps the handle");
    assert!(finished.load(Ordering::SeqCst));
    let guard = crate::publication_guard::PublicationGuard::admit(&fixture.state, None)
        .expect("an unrestricted profile admits");
    fixture
        .state
        .profile_egress
        .activate_first_restricted_publication(
            &crate::main_grant::ConsumedProfileActivation::for_test(),
            true,
        )
        .expect("restricted profile");
    let finished = AtomicBool::new(false);
    let mut kept = false;
    let error = keep_once_returned(&fixture.state, &guard, &finished, || kept = true)
        .expect_err("the activation discards the payload");
    assert!(format!("{error:#}").contains(crate::profile_egress::D2A_EGRESS_DENIED_MARKER));
    assert!(!kept, "no handle is kept after a failed recheck");
    assert!(!finished.load(Ordering::SeqCst));
}

// ---- K32R-8: the slot answers only the caller_epoch it was made under -------

/// The first restricted activation, stop confirmed: `caller_epoch` moves.
fn activate(fixture: &Fixture) {
    fixture
        .state
        .profile_egress
        .activate_first_restricted_publication(
            &crate::main_grant::ConsumedProfileActivation::for_test(),
            true,
        )
        .expect("restricted profile");
}

/// A delivered result of an unrestricted profile, declared unused (so it is
/// the owner's next-query cache entry).
fn cache_one_unrestricted_result(fixture: &Fixture) {
    let first = fixture.pending();
    first.set_dense_scene_ids(dense(&[]));
    let plan = plan_of(first.claim(&[]));
    let outcome = await_graph(
        &fixture.state,
        &first,
        &plan,
        Duration::from_secs(2),
        live_ir(IrState::Available),
    );
    assert!(matches!(outcome, GraphAwait::Ready(_)));
    first.declare(GraphTicketUse::Unused);
    assert_eq!(fixture.state.nir1_graph.cache_len_for_test(), 1);
}

/// F1 (a): an unrestricted `begin` that hit the cache keeps the projection in
/// its slot. After an activation, the restricted caller's continue gets
/// `invalidated` and the projection is dropped, though the profile gate and
/// the identity admission both pass.
#[test]
fn a_cache_hit_made_unrestricted_is_not_returned_after_an_activation() {
    let fixture = Fixture::with(true, false);
    cache_one_unrestricted_result(&fixture);
    let second = GraphState::default();
    assert_eq!(
        start_released(&second, &fixture.state),
        json!({"status": "pending"})
    );
    assert!(!second.is_settled());
    second.set_dense_scene_ids(dense(&[]));
    activate(&fixture);
    assert_eq!(fixture.state.profile_egress.status().caller_epoch, 1);
    // What the old defenses saw: nothing to refuse.
    assert_eq!(gate_reason(&fixture.state), None);
    // The await's order: claim, then the gate where the result leaves.
    let plan = plan_of(second.claim(&[]));
    assert_eq!(
        graph_gate_reason(&fixture.state, &second),
        Some(GraphUnavailable::Invalidated)
    );
    assert!(second.is_settled(), "the projection is dropped");
    // The plan made before the discard no longer reaches the caller: the
    // await sees a settled slot.
    let outcome = await_graph(
        &fixture.state,
        &second,
        &plan,
        Duration::from_secs(2),
        live_ir(IrState::Available),
    );
    assert!(matches!(
        outcome,
        GraphAwait::Unavailable(GraphUnavailable::Cancelled)
    ));
    // A second continue is refused as always.
    assert!(matches!(
        second.claim(&[]),
        Claim::Reply(GraphUnavailable::Cancelled)
    ));
}

/// F1 (b): a delivered ticket of epoch N is not handed to the caller of
/// epoch N + 1, and it is cancelled, never cached.
#[test]
fn a_delivered_ticket_made_unrestricted_is_not_returned_after_an_activation() {
    let fixture = Fixture::with(true, false);
    let graph = fixture.pending();
    graph.set_dense_scene_ids(dense(&[]));
    let plan = plan_of(graph.claim(&[]));
    let outcome = await_graph(
        &fixture.state,
        &graph,
        &plan,
        Duration::from_secs(2),
        live_ir(IrState::Available),
    );
    assert!(matches!(outcome, GraphAwait::Ready(_)), "delivered");
    activate(&fixture);
    assert_eq!(gate_reason(&fixture.state), None);
    assert_eq!(
        graph_gate_reason(&fixture.state, &graph),
        Some(GraphUnavailable::Invalidated)
    );
    assert!(graph.is_settled());
    // The renderer's late `unused` after the discard caches nothing.
    graph.declare(GraphTicketUse::Unused);
    let_the_query_end(&fixture);
    assert_eq!(fixture.state.nir1_graph.cache_len_for_test(), 0);
    // Asked again, the slot is settled; nothing of it is waited for.
    assert!(matches!(
        graph.claim(&[]),
        Claim::Reply(GraphUnavailable::Cancelled)
    ));
}

/// F1 (d): without an activation the same steps return as before. An
/// unrestricted profile stays unrestricted and a restricted profile keeps its
/// epoch.
#[test]
fn a_slot_of_the_same_caller_epoch_is_returned_as_before() {
    for restricted in [false, true] {
        let fixture = Fixture::with(true, restricted);
        let graph = fixture.pending();
        graph.set_dense_scene_ids(dense(&[]));
        let plan = plan_of(graph.claim(&[]));
        assert_eq!(graph_gate_reason(&fixture.state, &graph), None);
        let outcome = await_graph(
            &fixture.state,
            &graph,
            &plan,
            Duration::from_secs(2),
            live_ir(IrState::Available),
        );
        assert!(matches!(outcome, GraphAwait::Ready(_)), "{restricted}");
        assert_eq!(graph_gate_reason(&fixture.state, &graph), None);
        assert!(!graph.is_settled(), "{restricted}");
        graph.declare(GraphTicketUse::Used);
        let_the_query_end(&fixture);
    }
}

/// The binding is read before the hand-over, so it is never newer than the
/// ticket's own epoch; a slot with no query keeps nothing to leak, and a
/// slot made after the activation is bound to the new epoch.
#[test]
fn a_slot_made_after_the_activation_is_bound_to_the_new_epoch() {
    let fixture = Fixture::with(true, false);
    activate(&fixture);
    let graph = fixture.pending();
    assert_eq!(graph_gate_reason(&fixture.state, &graph), None);
    assert!(!graph.discard_if_rebound(1));
    assert!(graph.discard_if_rebound(0));
    assert!(graph.is_settled());
    let_the_query_end(&fixture);
    assert_eq!(fixture.state.nir1_graph.cache_len_for_test(), 0);
}

/// F1 (c), the part that can be fixed in source: the click handle of a
/// Graph-only row is used only through `graph_gate_reason` (the entry of
/// `graph_response::click` and where its answer leaves), and the await uses
/// it after the claim and at both places where the result leaves. A handle is
/// not buildable in this crate (`ClickEntry` holds database-crate types), so
/// the discard itself is checked by `discard_if_rebound` above.
#[test]
fn the_click_and_the_await_check_the_caller_epoch_binding() {
    let response = include_str!("graph_response.rs");
    let click = &response[response.find("pub(super) fn click(").expect("click")..];
    let click = &click[..click.find("\n}\n").expect("end of click")];
    assert!(click.contains("graph_gate_reason(state, &lease.data.graph)"));
    assert!(!click.contains(" gate_reason("));
    let entry = click.find("graph_gate_reason(").expect("entry gate");
    assert!(entry < click.find("current_operation(").expect("current_operation"));
    assert!(entry < click.find("click_in_workspace(").expect("the read"));
    assert_eq!(click.matches("graph_gate_reason(").count(), 2);
    let source = include_str!("graph.rs");
    let body = &source[source
        .find("async fn await_request(")
        .expect("await_request")..];
    let body = &body[..body.find("\n}\n").expect("end of await_request")];
    assert_eq!(
        body.matches("graph_gate_reason(&state, &lease.data.graph)")
            .count(),
        3
    );
    assert!(!body.contains(" gate_reason(&state)"));
    let claimed = body.find("Claim::Await(plan) => plan,").expect("claim");
    assert!(claimed < body.find("graph_gate_reason(").expect("first gate"));
    // LP-GATE: every exit releases a cache hit's window, so the first gate
    // comes after the window guard.
    let guard = body
        .find("let window = CachedWindowRelease(lease.clone());")
        .expect("window guard");
    assert!(guard < body.find("graph_gate_reason(").expect("first gate"));
}

// ---- RS-JOIN: the IR arrival and the IR continue (DR-RSJ-3, DR-RSJ-4) -------

/// A `Cached` slot of a second operation, as the child query of H5 has.
fn cached_plan(fixture: &Fixture) -> (GraphState, AwaitPlan) {
    let first = fixture.pending();
    first.set_dense_scene_ids(dense(&[]));
    let plan = plan_of(first.claim(&[]));
    let outcome = await_graph(
        &fixture.state,
        &first,
        &plan,
        Duration::from_secs(2),
        live_ir(IrState::Available),
    );
    assert!(matches!(outcome, GraphAwait::Ready(_)));
    first.declare(GraphTicketUse::Unused);
    let second = GraphState::default();
    start_released(&second, &fixture.state);
    second.set_dense_scene_ids(dense(&[]));
    let plan = plan_of(second.claim(&[]));
    (second, plan)
}

/// A step far above the test's bound: only a wake can end the wait in time.
const LONG_STEP: Duration = Duration::from_secs(10);
const WAKE_BOUND: Duration = Duration::from_secs(5);

#[test]
fn the_graph_await_wakes_when_the_ir_arrives_instead_of_sleeping_a_step() {
    let fixture = Fixture::new();
    let (graph, plan) = cached_plan(&fixture);
    let join = Arc::new(IrJoin::default());
    let ir_set = Arc::new(AtomicBool::new(false));
    let setter = {
        let join = Arc::clone(&join);
        let ir_set = Arc::clone(&ir_set);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(30));
            ir_set.store(true, Ordering::SeqCst);
            join.notify();
        })
    };
    let started = Instant::now();
    let outcome = await_graph_joined(
        &fixture.state,
        &graph,
        &plan,
        LONG_STEP * 2,
        LONG_STEP,
        Some(&join),
        || LeaseProbe {
            live: true,
            ir: if ir_set.load(Ordering::SeqCst) {
                IrState::Available
            } else {
                IrState::Pending
            },
        },
    );
    setter.join().expect("setter");
    assert!(matches!(outcome, GraphAwait::Ready(_)));
    assert!(started.elapsed() >= Duration::from_millis(30));
    assert!(started.elapsed() < WAKE_BOUND, "{:?}", started.elapsed());
}

#[test]
fn the_graph_await_waits_for_an_ir_continue_of_its_operation_and_wakes_when_it_leaves() {
    let fixture = Fixture::new();
    let (graph, plan) = cached_plan(&fixture);
    let join = Arc::new(IrJoin::default());
    let in_flight = join.enter();
    let finished = Arc::new(Mutex::new(None::<Instant>));
    std::thread::scope(|scope| {
        let waiter = scope.spawn(|| {
            let outcome = await_graph_joined(
                &fixture.state,
                &graph,
                &plan,
                LONG_STEP * 2,
                LONG_STEP,
                Some(&join),
                || LeaseProbe {
                    live: true,
                    ir: ir_for_graph(IrState::Available, join.in_flight()),
                },
            );
            *finished.lock().expect("finished") = Some(Instant::now());
            outcome
        });
        std::thread::sleep(Duration::from_millis(100));
        // The IR is in the slot, but its continue has not rechecked it yet.
        assert!(finished.lock().expect("finished").is_none());
        let left = Instant::now();
        drop(in_flight);
        let outcome = waiter.join().expect("waiter");
        assert!(matches!(outcome, GraphAwait::Ready(_)));
        let at = finished.lock().expect("finished").expect("finished");
        assert!(at >= left);
        assert!(at - left < WAKE_BOUND, "{:?}", at - left);
    });
    assert!(!join.in_flight());
}

#[test]
fn an_ir_continue_in_flight_never_hides_a_stopped_chronicle() {
    assert_eq!(ir_for_graph(IrState::Available, true), IrState::Pending);
    assert_eq!(ir_for_graph(IrState::Available, false), IrState::Available);
    assert_eq!(ir_for_graph(IrState::Pending, true), IrState::Pending);
    assert_eq!(
        ir_for_graph(IrState::Unavailable, true),
        IrState::Unavailable
    );
    // The await then stops at once, as without a continue (exact R).
    let fixture = Fixture::new();
    let (graph, plan) = cached_plan(&fixture);
    let join = IrJoin::default();
    let _in_flight = join.enter();
    let started = Instant::now();
    let outcome = await_graph_joined(
        &fixture.state,
        &graph,
        &plan,
        LONG_STEP * 2,
        LONG_STEP,
        Some(&join),
        || LeaseProbe {
            live: true,
            ir: ir_for_graph(IrState::Unavailable, join.in_flight()),
        },
    );
    assert!(matches!(
        outcome,
        GraphAwait::Unavailable(GraphUnavailable::Cancelled)
    ));
    assert!(started.elapsed() < WAKE_BOUND);
}

#[test]
fn the_lease_probe_of_the_graph_await_hides_an_ir_while_its_continue_is_in_flight() {
    // RS-JOIN P3-1: the production probe (`lease_probe`) is wired to the
    // operation's own IR state and `IrJoin`, not only `ir_for_graph`.
    let leases = Leases::new(Duration::from_secs(60));
    let (_ticket, lease) = leases.idle(OWNER);
    assert_eq!(lease_probe(&lease).ir, IrState::Pending);
    lease.data.ir_available.store(true, Ordering::SeqCst);
    assert_eq!(lease_probe(&lease).ir, IrState::Available);
    let in_flight = lease.data.join.enter();
    assert_eq!(lease_probe(&lease).ir, IrState::Pending);
    drop(in_flight);
    let probe = lease_probe(&lease);
    assert!(probe.live);
    assert_eq!(probe.ir, IrState::Available);
}

#[test]
fn the_ir_continue_count_survives_nested_and_out_of_order_exits() {
    let join = IrJoin::default();
    let first = join.enter();
    let second = join.enter();
    assert!(join.in_flight());
    drop(first);
    assert!(join.in_flight());
    drop(second);
    assert!(!join.in_flight());
}

#[test]
fn begin_never_waits_for_the_graph() {
    // N-4: the query holds, and `start` still returns at once.
    let fixture = Fixture::new();
    fixture.warm();
    set_mode(&fixture.plan, QueryMode::Hold);
    let graph = GraphState::default();
    let started = Instant::now();
    let wire = start_released(&graph, &fixture.state);
    assert!(started.elapsed() < Duration::from_millis(500));
    assert_eq!(wire, json!({"status": "pending"}));
    graph.cancel();
}

// ---- cancellation ----------------------------------------------------------

#[test]
fn cancelling_the_slot_cancels_the_ticket_and_never_caches_or_announces() {
    // N-6: every lease-level cancellation is this call.
    let fixture = Fixture::new();
    fixture.warm();
    set_mode(&fixture.plan, QueryMode::Hold);
    let graph = GraphState::default();
    start_released(&graph, &fixture.state);
    graph.set_dense_scene_ids(dense(&["a"]));
    let plan = plan_of(graph.claim(&ids(&["a"])));
    graph.cancel();
    assert!(graph.is_settled());
    fixture.plan.release.store(true, Ordering::SeqCst);
    let outcome = await_graph(
        &fixture.state,
        &graph,
        &plan,
        Duration::from_secs(2),
        live_ir(IrState::Available),
    );
    assert!(matches!(
        outcome,
        GraphAwait::Unavailable(GraphUnavailable::Cancelled)
    ));
    assert_eq!(fixture.state.nir1_graph.cache_len_for_test(), 0);
    assert!(fixture.graph_events().is_empty());
    // A second cancel, and a late declaration, do nothing.
    graph.cancel();
    graph.declare(GraphTicketUse::Unused);
    assert_eq!(fixture.state.nir1_graph.cache_len_for_test(), 0);
}

#[test]
fn dropping_the_slot_cancels_a_running_query() {
    let fixture = Fixture::new();
    fixture.warm();
    set_mode(&fixture.plan, QueryMode::Hold);
    let graph = GraphState::default();
    start_released(&graph, &fixture.state);
    drop(graph);
    let_the_query_end(&fixture);
    assert_eq!(fixture.state.nir1_graph.cache_len_for_test(), 0);
    assert!(fixture.graph_events().is_empty());
}

// ---- the paths that end a lease (DR-CP3A-46) ---------------------------------

/// An operation with only what the end of a lease touches.
#[derive(Default)]
struct FakeOperation {
    graph: GraphState,
    completed: Notify,
    ir_available: AtomicBool,
    join: IrJoin,
}

impl LeaseEnd for FakeOperation {
    fn graph(&self) -> &GraphState {
        &self.graph
    }

    fn completed(&self) -> &Notify {
        &self.completed
    }

    fn ir_state(&self) -> IrState {
        if self.ir_available.load(Ordering::SeqCst) {
            IrState::Available
        } else {
            IrState::Pending
        }
    }

    fn ir_join(&self) -> &IrJoin {
        &self.join
    }
}

const OWNER: &str = "owner-a";
const OTHER_OWNER: &str = "owner-b";

struct Leases {
    fixture: Fixture,
    registry: Mutex<RelatedScenesRegistry<FakeOperation>>,
}

impl Leases {
    fn new(ttl: Duration) -> Self {
        let fixture = Fixture::new();
        fixture.warm();
        set_mode(&fixture.plan, QueryMode::Hold);
        Self {
            fixture,
            registry: Mutex::new(RelatedScenesRegistry::new(8, ttl)),
        }
    }

    /// A live lease of `owner` with no Graph query (the owner runs one query
    /// at a time, so only one lease of a test can have one).
    fn idle(&self, owner: &str) -> (String, LeaseOf<FakeOperation>) {
        let ticket = lock(&self.registry)
            .expect("registry")
            .insert(
                owner,
                SnapshotEligibility {
                    original_snapshot_usable: true,
                    supported_profile: true,
                },
                FakeOperation::default(),
                Instant::now(),
            )
            .expect("capacity");
        let lease = owned_in(&self.registry, owner, &ticket)
            .expect("registry")
            .expect("lease");
        (ticket, lease)
    }

    /// A live lease of `owner` whose Graph query `begin_graph` started.
    fn running(&self, owner: &str) -> (String, LeaseOf<FakeOperation>) {
        let (ticket, lease) = self.idle(owner);
        let wire = begin_graph(&self.fixture.state, Some(&lease), PROJECT, SCENE, SEED);
        lease.data.graph.release_after_own_commits();
        assert_eq!(wire, graph_pending());
        assert!(!lease.data.graph.is_settled());
        (ticket, lease)
    }

    fn is_registered(&self, ticket: &str) -> bool {
        lock(&self.registry)
            .expect("registry")
            .entries()
            .iter()
            .any(|(key, _)| key == ticket)
    }

    /// The path cancelled the ticket: it is settled at once, and the query's
    /// result reaches neither the cache nor `graph-ready`.
    fn assert_cancelled(&self, lease: &LeaseOf<FakeOperation>, path: &str) {
        assert!(
            lease.data.graph.is_settled(),
            "{path} must cancel the Graph ticket"
        );
        let_the_query_end(&self.fixture);
        assert_eq!(
            self.fixture.state.nir1_graph.cache_len_for_test(),
            0,
            "{path}"
        );
        assert!(self.fixture.graph_events().is_empty(), "{path}");
    }
}

// ---- CQ-DEFER: the begin's hold (DR-CQD-6) ------------------------------------

#[test]
fn a_begin_that_fails_drops_its_hold_and_frees_the_slot_at_once() {
    // N2: the `Err` exit of `begin` drops the guard without a release.
    let leases = Leases::new(TTL);
    let (_, lease) = leases.idle(OWNER);
    let wire = begin_graph(&leases.fixture.state, Some(&lease), PROJECT, SCENE, SEED);
    assert_eq!(wire, graph_pending());
    let hold = DeferredRelease::new(Some(lease.clone()));
    assert_eq!(
        leases.fixture.state.nir1_graph.slot_kind_for_test(),
        GraphSlotKind::Deferred
    );
    // The READY worker is retired; then the owner thread waits for the
    // release, and the cancellation must wake it.
    let owner = &leases.fixture.state.nir1_graph;
    wait_until("the READY worker to retire", || {
        owner.diagnostics().stale_ready_retired == 1
    });
    std::thread::sleep(Duration::from_millis(100));
    let dropped_at = Instant::now();
    drop(hold);
    assert!(lease.data.graph.is_settled(), "the hold is cancelled");
    wait_until("the slot to be free", || {
        leases.fixture.state.nir1_graph.slot_kind_for_test() == GraphSlotKind::Empty
    });
    assert!(dropped_at.elapsed() < Duration::from_secs(1));
    assert_eq!(leases.fixture.plan.queries.load(Ordering::SeqCst), 0);
    assert_eq!(leases.fixture.state.nir1_graph.cache_len_for_test(), 0);
    assert!(leases.fixture.graph_events().is_empty());
}

#[test]
fn a_begin_that_succeeds_releases_its_hold_once() {
    let leases = Leases::new(TTL);
    let (_, lease) = leases.idle(OWNER);
    begin_graph(&leases.fixture.state, Some(&lease), PROJECT, SCENE, SEED);
    DeferredRelease::new(Some(lease.clone())).release();
    wait_until("the released query to reach the worker", || {
        leases.fixture.plan.queries.load(Ordering::SeqCst) == 1
    });
    assert!(!lease.data.graph.is_settled());
    lease.data.graph.cancel();
    let_the_query_end(&leases.fixture);
    // A guard without a lease (a seedless begin) does nothing either way.
    DeferredRelease::<FakeOperation>::new(None).release();
    drop(DeferredRelease::<FakeOperation>::new(None));
}

/// The hold is counted from the begin's hand-over and bounds only a hold that
/// is never released, so it is well above the await, which starts after the
/// begin returned (a cold begin can take longer than the await by itself).
#[test]
fn the_owner_hold_limit_outlasts_a_begin_longer_than_the_await() {
    let hold = crate::nir1_graph_product::DEFERRED_RELEASE_LIMIT;
    assert!(hold >= GRAPH_AWAIT_LIMIT * 4, "{hold:?}");
    assert!(
        hold <= Duration::from_secs(30),
        "a leak still ends: {hold:?}"
    );
}

#[test]
fn a_release_cancels_the_graph_ticket_of_its_own_lease_only() {
    let leases = Leases::new(TTL);
    let (ticket, lease) = leases.running(OWNER);
    // Another owner's release of the same ticket changes nothing.
    release_from(&leases.registry, OTHER_OWNER, &ticket).expect("release");
    assert!(!lease.data.graph.is_settled());
    release_from(&leases.registry, OWNER, &ticket).expect("release");
    assert!(!leases.is_registered(&ticket));
    leases.assert_cancelled(&lease, "release");
}

#[test]
fn an_owner_release_cancels_the_graph_ticket_of_every_lease_of_the_owner() {
    let leases = Leases::new(TTL);
    let (ticket, lease) = leases.running(OWNER);
    let (other, _) = leases.idle(OTHER_OWNER);
    assert_eq!(
        release_owner_from(&leases.registry, OWNER).expect("owner release"),
        1
    );
    assert!(!leases.is_registered(&ticket));
    assert!(leases.is_registered(&other));
    leases.assert_cancelled(&lease, "release_owner");
}

#[test]
fn an_invalidation_cancels_the_graph_ticket() {
    // `invalidate` (a stale operation, `reconcile`, an expired `continue` or
    // await) is this call plus the withdrawal signal.
    let leases = Leases::new(TTL);
    let (ticket, lease) = leases.running(OWNER);
    assert!(invalidate_from_registry(&leases.registry, &ticket, &lease).expect("invalidate"));
    // A second invalidation finds nothing.
    assert!(!invalidate_from_registry(&leases.registry, &ticket, &lease).expect("invalidate"));
    leases.assert_cancelled(&lease, "invalidate_from_registry");
}

#[test]
fn a_workspace_transition_cancels_the_graph_ticket_of_every_lease() {
    let leases = Leases::new(TTL);
    let (first_ticket, first) = leases.running(OWNER);
    let (second_ticket, _) = leases.idle(OTHER_OWNER);
    assert_eq!(stop_every_lease(&leases.registry).expect("transition"), 2);
    assert!(!leases.is_registered(&first_ticket));
    assert!(!leases.is_registered(&second_ticket));
    leases.assert_cancelled(&first, "stop_for_workspace_transition");
}

#[test]
fn an_expired_lease_is_swept_and_its_graph_ticket_cancelled() {
    let leases = Leases::new(Duration::from_millis(200));
    let (ticket, lease) = leases.running(OWNER);
    // A live lease is not swept.
    assert!(invalidate_expired(&leases.registry, Instant::now())
        .expect("sweep")
        .is_empty());
    assert!(!lease.data.graph.is_settled());
    wait_until("the lease to expire", || !lease.is_live(Instant::now()));
    let swept = invalidate_expired(&leases.registry, Instant::now()).expect("sweep");
    assert_eq!(swept.len(), 1);
    assert!(Arc::ptr_eq(&swept[0], &lease));
    assert!(!leases.is_registered(&ticket));
    leases.assert_cancelled(&lease, "the expiry sweep");
}

#[test]
fn a_lease_that_died_during_the_hand_over_cancels_the_ticket() {
    let leases = Leases::new(TTL);
    let (ticket, lease) = leases.idle(OWNER);
    // The operation is invalidated before `begin_graph` hands the query over.
    assert!(lock(&leases.registry)
        .expect("registry")
        .invalidate(&ticket));
    let wire = begin_graph(&leases.fixture.state, Some(&lease), PROJECT, SCENE, SEED);
    // The owner accepted the query, so the wire says `pending`; the ticket is
    // already cancelled and the await will answer `cancelled`.
    assert_eq!(wire, graph_pending());
    leases.assert_cancelled(&lease, "begin_graph's liveness check");
}

#[test]
fn settle_declares_only_on_a_live_lease_of_its_owner() {
    let leases = Leases::new(TTL);
    let (ticket, lease) = leases.running(OWNER);
    assert!(matches!(
        settle_in(
            &leases.registry,
            OTHER_OWNER,
            &ticket,
            GraphTicketUse::Unused,
            Instant::now()
        )
        .expect("settle"),
        Settled::Unknown
    ));
    assert!(!lease.data.graph.is_settled());
    assert!(matches!(
        settle_in(
            &leases.registry,
            OWNER,
            &ticket,
            GraphTicketUse::Unused,
            Instant::now()
        )
        .expect("settle"),
        Settled::Declared
    ));
    assert!(leases.is_registered(&ticket));
    let_the_query_end(&leases.fixture);
    wait_until("the late cache", || {
        leases.fixture.state.nir1_graph.cache_len_for_test() == 1
    });
}

#[test]
fn settle_on_an_expired_lease_cancels_and_never_caches_or_announces() {
    // Contract P3-7 / safety P3-4: `unused` on an expired lease must not put
    // the late result into the cache or announce it.
    let leases = Leases::new(Duration::from_millis(200));
    let (ticket, lease) = leases.running(OWNER);
    wait_until("the lease to expire", || !lease.is_live(Instant::now()));
    let settled = settle_in(
        &leases.registry,
        OWNER,
        &ticket,
        GraphTicketUse::Unused,
        Instant::now(),
    )
    .expect("settle");
    let Settled::Expired(expired) = settled else {
        panic!("an expired lease takes no declaration");
    };
    assert!(Arc::ptr_eq(&expired, &lease));
    assert!(!leases.is_registered(&ticket));
    leases.assert_cancelled(&lease, "settle on an expired lease");
    // The ticket is gone: a second settle finds nothing.
    assert!(matches!(
        settle_in(
            &leases.registry,
            OWNER,
            &ticket,
            GraphTicketUse::Unused,
            Instant::now()
        )
        .expect("settle"),
        Settled::Unknown
    ));
}

// ---- settle ---------------------------------------------------------------

#[test]
fn settle_unused_before_the_result_caches_and_announces_the_project_once() {
    // N-13.
    let fixture = Fixture::new();
    fixture.warm();
    set_mode(&fixture.plan, QueryMode::Hold);
    let graph = GraphState::default();
    start_released(&graph, &fixture.state);
    graph.declare(GraphTicketUse::Unused);
    // The declaration is first; a later one changes nothing.
    graph.declare(GraphTicketUse::Used);
    graph.declare(GraphTicketUse::Cancelled);
    fixture.plan.release.store(true, Ordering::SeqCst);
    wait_until("late cache", || {
        fixture.state.nir1_graph.cache_len_for_test() == 1
    });
    // The cache is filled before the notice is emitted.
    wait_until("the late notice", || !fixture.graph_events().is_empty());
    wait_until("the end of the session", || {
        fixture.state.nir1_graph.slot_kind_for_test() == GraphSlotKind::Empty
    });
    assert_eq!(
        fixture.graph_events(),
        vec![json!({"projectId": PROJECT}).to_string()]
    );
}

#[test]
fn settle_used_and_cancelled_never_cache_or_announce() {
    for use_ in [GraphTicketUse::Used, GraphTicketUse::Cancelled] {
        let fixture = Fixture::new();
        fixture.warm();
        set_mode(&fixture.plan, QueryMode::Hold);
        let graph = GraphState::default();
        start_released(&graph, &fixture.state);
        graph.declare(use_);
        let_the_query_end(&fixture);
        assert_eq!(fixture.state.nir1_graph.cache_len_for_test(), 0, "{use_:?}");
        assert!(fixture.graph_events().is_empty(), "{use_:?}");
    }
}

#[test]
fn settle_after_the_result_arrived_caches_only_when_unused() {
    let fixture = Fixture::new();
    let graph = fixture.pending();
    graph.set_dense_scene_ids(dense(&[]));
    let plan = plan_of(graph.claim(&[]));
    assert!(matches!(
        await_graph(
            &fixture.state,
            &graph,
            &plan,
            Duration::from_secs(2),
            live_ir(IrState::Available)
        ),
        GraphAwait::Ready(_)
    ));
    graph.declare(GraphTicketUse::Used);
    assert_eq!(fixture.state.nir1_graph.cache_len_for_test(), 0);
    assert!(fixture.graph_events().is_empty());
}

#[test]
fn settle_releases_an_outstanding_await_without_reading_anything() {
    // N-14: the await is on another thread; the declaration ends it.
    let fixture = Fixture::new();
    fixture.warm();
    set_mode(&fixture.plan, QueryMode::Hold);
    let graph = Arc::new(GraphState::default());
    start_released(&graph, &fixture.state);
    graph.set_dense_scene_ids(dense(&[]));
    let plan = plan_of(graph.claim(&[]));
    let state = Arc::clone(&fixture.state);
    let waiting_graph = Arc::clone(&graph);
    let waiter = std::thread::spawn(move || {
        await_graph(
            &state,
            &waiting_graph,
            &plan,
            Duration::from_secs(5),
            live_ir(IrState::Available),
        )
    });
    std::thread::sleep(Duration::from_millis(60));
    let settled_at = Instant::now();
    graph.declare(GraphTicketUse::Used);
    let outcome = waiter.join().expect("await thread");
    assert!(matches!(
        outcome,
        GraphAwait::Unavailable(GraphUnavailable::Cancelled)
    ));
    assert!(settled_at.elapsed() < Duration::from_secs(1));
}

// ---- the await ----------------------------------------------------------------

#[test]
fn the_await_is_bounded_and_returns_timeout() {
    // N-12: a ticket that never resolves ends at the limit.
    let fixture = Fixture::new();
    fixture.warm();
    set_mode(&fixture.plan, QueryMode::Hold);
    let graph = GraphState::default();
    start_released(&graph, &fixture.state);
    graph.set_dense_scene_ids(dense(&[]));
    let plan = plan_of(graph.claim(&[]));
    let started = Instant::now();
    let outcome = await_graph(
        &fixture.state,
        &graph,
        &plan,
        Duration::from_millis(120),
        live_ir(IrState::Available),
    );
    assert!(matches!(
        outcome,
        GraphAwait::Unavailable(GraphUnavailable::Timeout)
    ));
    let elapsed = started.elapsed();
    assert!(elapsed >= Duration::from_millis(120), "{elapsed:?}");
    assert!(elapsed < Duration::from_secs(2), "{elapsed:?}");
    graph.cancel();
}

#[test]
fn the_await_limit_is_the_documented_two_seconds_and_a_step_is_shorter() {
    assert_eq!(GRAPH_AWAIT_LIMIT, Duration::from_secs(2));
    assert!(GRAPH_WAIT_STEP < Duration::from_millis(100));
}

#[test]
fn the_await_waits_for_the_ir_response_too_and_gives_up_with_timeout() {
    let fixture = Fixture::new();
    let graph = fixture.pending();
    graph.set_dense_scene_ids(dense(&[]));
    let plan = plan_of(graph.claim(&[]));
    let outcome = await_graph(
        &fixture.state,
        &graph,
        &plan,
        Duration::from_millis(100),
        live_ir(IrState::Pending),
    );
    assert!(matches!(
        outcome,
        GraphAwait::Unavailable(GraphUnavailable::Timeout)
    ));
    // The IR response arriving later releases the same await.
    let late_ir = AtomicBool::new(false);
    let started = Instant::now();
    let outcome = await_graph(
        &fixture.state,
        &graph,
        &plan,
        Duration::from_secs(2),
        || {
            if started.elapsed() > Duration::from_millis(80) {
                late_ir.store(true, Ordering::SeqCst);
            }
            LeaseProbe {
                live: true,
                ir: if late_ir.load(Ordering::SeqCst) {
                    IrState::Available
                } else {
                    IrState::Pending
                },
            }
        },
    );
    assert!(matches!(outcome, GraphAwait::Ready(_)));
}

#[test]
fn a_stopped_chronicle_stops_the_graph_and_a_stopped_graph_leaves_the_ir_alone() {
    // N-15. The IR half: the await only reads the IR response, never writes it.
    let fixture = Fixture::new();
    let graph = fixture.pending();
    graph.set_dense_scene_ids(dense(&[]));
    let plan = plan_of(graph.claim(&[]));
    let outcome = await_graph(
        &fixture.state,
        &graph,
        &plan,
        Duration::from_secs(2),
        live_ir(IrState::Unavailable),
    );
    assert!(matches!(
        outcome,
        GraphAwait::Unavailable(GraphUnavailable::Cancelled)
    ));
    let lease_gone = await_graph(
        &fixture.state,
        &graph,
        &plan,
        Duration::from_secs(2),
        || LeaseProbe {
            live: false,
            ir: IrState::Available,
        },
    );
    assert!(matches!(
        lease_gone,
        GraphAwait::Unavailable(GraphUnavailable::Invalidated)
    ));
}

#[test]
fn a_graph_that_failed_is_reported_with_its_own_reason() {
    use grimodex_db::narrative_extraction::nir1_graph::worker_frame::UnavailableReason;
    let fixture = Fixture::new();
    fixture.warm();
    set_mode(
        &fixture.plan,
        QueryMode::Unavailable(UnavailableReason::SeedNotFound),
    );
    let graph = GraphState::default();
    start_released(&graph, &fixture.state);
    graph.set_dense_scene_ids(dense(&[]));
    let plan = plan_of(graph.claim(&[]));
    let outcome = await_graph(
        &fixture.state,
        &graph,
        &plan,
        Duration::from_secs(2),
        live_ir(IrState::Available),
    );
    // Whatever the closed reason is, it is one of the 14 and not a hang.
    match outcome {
        GraphAwait::Unavailable(reason) => {
            assert!(GraphUnavailable::ALL.contains(&reason));
        }
        GraphAwait::Ready(_) => panic!("a failed query is not ready"),
    }
}

/// PUB-G #48: a Graph over the frontier limit (more than 50 Entities, or more
/// than 512 edges) is refused as a whole. The worker names the limit it met in
/// its allowlisted reason, in the form the real worker emits it (the one that
/// the `nir1_graph` star-49 and edges-513 shapes pin on the frame); the Native
/// ticket then ends as exactly `limit`, the await is not `Ready` (no partial
/// Graph reaches the join), and the wire answer is the closed `limit` reason.
#[test]
fn a_graph_over_the_frontier_limit_is_refused_whole_as_limit() {
    use grimodex_db::narrative_extraction::nir1_graph::worker_frame::UnavailableReason;
    for text in [
        "query-worker-work-node-limit-pre-cleanup-work-failed-node-limit",
        "query-worker-work-edge-limit-pre-cleanup-work-failed-edge-limit",
        "query-worker-work-node-limit",
        "query-worker-work-edge-limit",
    ] {
        let reason = UnavailableReason::parse(text).expect("allowlisted worker reason");
        let fixture = Fixture::new();
        fixture.warm();
        set_mode(&fixture.plan, QueryMode::Unavailable(reason));
        let graph = GraphState::default();
        start_released(&graph, &fixture.state);
        graph.set_dense_scene_ids(dense(&[]));
        let plan = plan_of(graph.claim(&[]));
        let outcome = await_graph(
            &fixture.state,
            &graph,
            &plan,
            Duration::from_secs(2),
            live_ir(IrState::Available),
        );
        match outcome {
            GraphAwait::Unavailable(reason) => {
                assert_eq!(reason, GraphUnavailable::Limit, "{text}");
                assert_eq!(
                    graph_unavailable(reason),
                    json!({"status": "unavailable", "reason": "limit"}),
                    "{text}"
                );
            }
            GraphAwait::Ready(_) => panic!("{text}: an over-limit Graph is not ready"),
        }
    }
}

#[test]
fn shutdown_and_a_lifecycle_edge_end_the_await_in_finite_time() {
    // N-16: the epoch moves, the await returns invalidated within a step.
    let fixture = Fixture::new();
    fixture.warm();
    set_mode(&fixture.plan, QueryMode::Hold);
    let graph = Arc::new(GraphState::default());
    start_released(&graph, &fixture.state);
    graph.set_dense_scene_ids(dense(&[]));
    let plan = plan_of(graph.claim(&[]));
    let state = Arc::clone(&fixture.state);
    let waiting_graph = Arc::clone(&graph);
    let waiter = std::thread::spawn(move || {
        await_graph(
            &state,
            &waiting_graph,
            &plan,
            Duration::from_secs(5),
            live_ir(IrState::Available),
        )
    });
    std::thread::sleep(Duration::from_millis(60));
    let before = Instant::now();
    fixture
        .state
        .nir1_graph
        .edge_observer_for_test()
        .on_lifecycle_edge(
            &grimodex_db::workspace_lifecycle::LifecycleEdge::Unavailable { revision: u64::MAX },
        );
    let outcome = waiter.join().expect("await thread");
    assert!(
        matches!(
            outcome,
            GraphAwait::Unavailable(GraphUnavailable::Invalidated | GraphUnavailable::Cancelled)
        ),
        "the edge must end the await"
    );
    assert!(before.elapsed() < Duration::from_secs(2));
    graph.cancel();
}

// ---- the claim ---------------------------------------------------------------

#[test]
fn an_operation_verifies_once_and_a_second_await_is_cancelled() {
    // P2-1: no memo; the second call answers cancelled and changes nothing.
    let fixture = Fixture::new();
    let graph = fixture.pending();
    graph.set_dense_scene_ids(dense(&["a", "b"]));
    assert!(matches!(graph.claim(&ids(&["a"])), Claim::Await(_)));
    for raw in [ids(&["a"]), ids(&["b"]), Vec::new()] {
        match graph.claim(&raw) {
            Claim::Reply(GraphUnavailable::Cancelled) => {}
            _ => panic!("a second await must be cancelled"),
        }
    }
    assert!(!graph.is_settled(), "the first await is not disturbed");
}

#[test]
fn a_claimed_r_outside_the_dense_hits_is_refused() {
    // P1-2: R is a selection out of the dense hits.
    let fixture = Fixture::new();
    let graph = fixture.pending();
    graph.set_dense_scene_ids(dense(&["a", "b", "c"]));
    assert!(matches!(graph.claim(&ids(&["a", "x"])), Claim::Violation));
    // The state is not claimed by a refusal; the caller cancels the Graph.
    graph.cancel();
    assert!(matches!(
        graph.claim(&ids(&["a"])),
        Claim::Reply(GraphUnavailable::Cancelled)
    ));
}

#[test]
fn a_subset_of_the_dense_hits_is_accepted_even_when_empty() {
    let fixture = Fixture::new();
    let graph = fixture.pending();
    graph.set_dense_scene_ids(dense(&["a", "b", "c"]));
    assert!(matches!(graph.claim(&[]), Claim::Await(_)));
}

#[test]
fn a_claim_before_begin_recorded_the_dense_hits_is_a_violation() {
    let fixture = Fixture::new();
    let graph = fixture.pending();
    assert!(matches!(graph.claim(&ids(&["a"])), Claim::Violation));
    assert!(matches!(graph.claim(&[]), Claim::Violation));
}

#[test]
fn the_pending_query_is_not_cached_when_the_claim_is_refused() {
    let fixture = Fixture::new();
    let graph = fixture.pending();
    graph.set_dense_scene_ids(dense(&["a"]));
    assert!(matches!(graph.claim(&ids(&["z"])), Claim::Violation));
    graph.cancel();
    let_the_query_end(&fixture);
    assert_eq!(fixture.state.nir1_graph.cache_len_for_test(), 0);
}

// ---- the wire ---------------------------------------------------------------

#[test]
fn graph_continue_parses_exactly_the_two_shapes() {
    let await_request = GraphContinueRequest::parse(json!({
        "operationTicket": "t", "rawSceneIds": ["a", "b"]
    }))
    .expect("await");
    assert_eq!(
        await_request,
        GraphContinueRequest::Await {
            operation_ticket: "t".into(),
            raw_scene_ids: ids(&["a", "b"]),
        }
    );
    for (text, expected) in [
        ("used", SettleWire::Used),
        ("unused", SettleWire::Unused),
        ("cancelled", SettleWire::Cancelled),
    ] {
        assert_eq!(
            GraphContinueRequest::parse(json!({"operationTicket": "t", "settle": text}))
                .expect("settle"),
            GraphContinueRequest::Settle {
                operation_ticket: "t".into(),
                settle: expected,
            }
        );
    }
}

#[test]
fn graph_continue_rejects_malformed_requests_and_unknown_fields() {
    // N-19.
    let long_id = "x".repeat(201);
    let bad = [
        json!({}),
        json!({"operationTicket": "t"}),
        json!({"operationTicket": "  ", "rawSceneIds": []}),
        json!({"operationTicket": "t", "rawSceneIds": [], "settle": "used"}),
        json!({"operationTicket": "t", "settle": "later"}),
        json!({"operationTicket": "t", "settle": 1}),
        json!({"operationTicket": "t", "rawSceneIds": [], "extra": true}),
        json!({"operationTicket": "t", "rawSceneIds": "a"}),
        json!({"operationTicket": "t", "rawSceneIds": ["a", "a"]}),
        json!({"operationTicket": "t", "rawSceneIds": [""]}),
        json!({"operationTicket": "t", "rawSceneIds": [" "]}),
        json!({"operationTicket": "t", "rawSceneIds": [long_id]}),
        json!({"operationTicket": "t", "rawSceneIds": [1]}),
        json!({"operationTicket": "x".repeat(201), "rawSceneIds": []}),
        json!({"ownerKey": "o", "operationTicket": "t", "rawSceneIds": []}),
        json!("operationTicket"),
        json!(null),
    ];
    for request in bad {
        let error = GraphContinueRequest::parse(request.clone()).expect_err(&request.to_string());
        assert_eq!(error.to_string(), "RELATED_SCENES_INVALID_REQUEST");
    }
}

#[test]
fn graph_continue_refuses_null_in_place_of_a_missing_key() {
    // Safety P3-1 (DR-CP3A-47): serde reads `null` as `None`, so without the
    // check these would pass as an await or a settle. Main refuses them too.
    let bad = [
        json!({"operationTicket": "t", "rawSceneIds": ["a"], "settle": null}),
        json!({"operationTicket": "t", "rawSceneIds": null, "settle": "unused"}),
        json!({"operationTicket": "t", "rawSceneIds": null}),
        json!({"operationTicket": "t", "settle": null}),
        json!({"operationTicket": "t", "rawSceneIds": null, "settle": null}),
        json!({"operationTicket": null, "settle": "used"}),
    ];
    for request in bad {
        let error = GraphContinueRequest::parse(request.clone()).expect_err(&request.to_string());
        assert_eq!(error.to_string(), "RELATED_SCENES_INVALID_REQUEST");
    }
    // The two shapes without `null` still parse.
    assert!(matches!(
        GraphContinueRequest::parse(json!({"operationTicket": "t", "rawSceneIds": ["a"]})),
        Ok(GraphContinueRequest::Await { .. })
    ));
    assert!(matches!(
        GraphContinueRequest::parse(json!({"operationTicket": "t", "settle": "unused"})),
        Ok(GraphContinueRequest::Settle { .. })
    ));
}

#[test]
fn raw_scene_ids_accept_eight_and_reject_nine() {
    // K1b boundary: maxScenes is 8.
    let eight: Vec<String> = (0..8).map(|index| format!("s{index}")).collect();
    assert!(
        GraphContinueRequest::parse(json!({"operationTicket": "t", "rawSceneIds": eight})).is_ok()
    );
    let nine: Vec<String> = (0..9).map(|index| format!("s{index}")).collect();
    assert!(
        GraphContinueRequest::parse(json!({"operationTicket": "t", "rawSceneIds": nine})).is_err()
    );
    let boundary_id = "y".repeat(200);
    assert!(GraphContinueRequest::parse(
        json!({"operationTicket": "t", "rawSceneIds": [boundary_id]})
    )
    .is_ok());
}

#[test]
fn extended_begin_accepts_only_the_closed_form_without_a_seed() {
    let mut request = json!({"ownerKey":"owner","expectedWorkspacePath":"workspace","projectId":"p","currentSceneId":"s","query":"q","graphForm":"extended"});
    assert!(serde_json::from_value::<BeginRequest>(request.clone()).is_ok());
    for invalid in [Value::Null, json!("other"), json!(1)] {
        request["graphForm"] = invalid;
        assert!(serde_json::from_value::<BeginRequest>(request.clone()).is_err());
    }
    request["graphForm"] = json!("extended");
    request["graphSeedEntityId"] = json!("entry");
    assert!(serde_json::from_value::<BeginRequest>(request).is_err());
}

#[test]
fn extended_gate_precedes_every_seed_read_and_closes_existing_results() {
    for mode in ["closed", "restricted", "barrier", "reserved", "unavailable"] {
        let leases = Leases {
            fixture: Fixture::with(mode != "closed", false),
            registry: Mutex::new(RelatedScenesRegistry::new(8, TTL)),
        };
        let fixture = &leases.fixture;
        let state = &fixture.state;
        let (_, lease) = leases.idle(OWNER);
        let prior = GraphState::default();
        prior.extended_seed.set((SEED.into(), "pov")).expect("seed");
        match mode {
            "restricted" | "barrier" => {
                activate(fixture);
                if mode == "barrier" {
                    state
                        .profile_egress
                        .begin_startup_barrier()
                        .expect("barrier");
                }
            }
            "reserved" => state.profile_egress.mark_activation_reserved(
                grimodex_db::profile_lease::try_acquire_exclusive(&fixture.root).expect("lease"),
            ),
            "unavailable" => state.profile_egress.mark_unavailable(
                crate::profile_egress::ProfileEgressUnavailable::ActivationFailed,
            ),
            _ => (),
        }
        lock_inner(&prior.inner).caller_epoch = state.profile_egress.status().caller_epoch;
        let mut reads = 0;
        let wire = begin_extended(state, Some(&lease), PROJECT, SCENE, || {
            reads += 1;
            Ok(Some((SEED.into(), "pov")))
        })
        .expect("begin");
        assert_eq!(reads, 0, "{mode}");
        assert_eq!(
            wire.to_string(),
            r#"{"status":"unavailable","reason":"not-requested"}"#
        );
        assert!(graph_gate_reason(state, &prior).is_some(), "{mode}");
    }
}

thread_local! {
    pub(super) static EXTENDED_BEGINS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[tokio::test]
async fn begin_blocking_enters_automatic_selection_only_for_the_extended_form() {
    let fixture = Fixture::with(true, false);
    let state = &fixture.state;
    // 製品は作業場を開く時に世代を進める。世代 0 のままでは開始が断られる。
    state.semantic.rotate_workspace_epoch();
    let path = fixture.root.to_string_lossy();
    grimodex_db::state::active_database(&state.ws)
        .unwrap()
        .with_conn(|conn| {
            conn.execute("UPDATE tree_nodes SET content='query' WHERE id=?1", [SCENE])?;
            Ok(())
        })
        .unwrap();
    for (extended, seed, expected) in [
        (false, None, Value::Null),
        (false, Some(SEED), unavailable("not-requested")),
        (true, None, unavailable("not-requested")),
    ] {
        let request = crate::pin_scoped_semantic_request(state, &path).unwrap();
        let participant = state
            .ws
            .lifecycle_core()
            .begin_workspace_participant()
            .unwrap();
        let dto = BeginRequest {
            owner_key: OWNER.into(),
            expected_workspace_path: path.to_string(),
            project_id: PROJECT.into(),
            current_scene_id: SCENE.into(),
            query: "query".into(),
            graph_seed_entity_id: seed.map(str::to_owned),
            extended,
        };
        EXTENDED_BEGINS.set(0);
        begin::PROBE_GRAPH_WIRE.set(true);
        let wire = begin::begin_blocking(
            Arc::clone(state),
            request,
            participant,
            dto,
            tokio::runtime::Handle::current(),
            Instant::now(),
        )
        .unwrap();
        assert_eq!(wire, expected);
        assert_eq!(EXTENDED_BEGINS.get(), usize::from(extended));
    }
}

#[test]
fn closing_the_gate_during_the_seed_read_prevents_handover() {
    let leases = Leases {
        fixture: Fixture::with(true, false),
        registry: Mutex::new(RelatedScenesRegistry::new(8, TTL)),
    };
    let state = &leases.fixture.state;
    let (_, lease) = leases.idle(OWNER);
    let wire = begin_extended(state, Some(&lease), PROJECT, SCENE, || {
        activate(&leases.fixture);
        Ok(Some((SEED.into(), "pov")))
    })
    .unwrap();
    assert!(state.profile_egress.is_restricted());
    assert_eq!(wire, unavailable("not-requested"));
    assert!(lease.data.graph.extended_seed.get().is_none());
    assert_eq!(state.nir1_graph.diagnostics().begins, 0);
}

#[test]
fn return_gate_replaces_only_the_extended_graph_after_publication_check() {
    let fixture = Fixture::with(true, false);
    let state = &fixture.state;
    let guard = PublicationGuard::admit(state, None).unwrap();
    let legacy = PublicationGuard::admit(state, None).unwrap();
    let raw = json!({"status":"raw-ready", "denseHits":[{"sceneId":"s"}], "graph":graph_pending()});
    assert!(extended_open(state));
    state.nir1_graph.close_for_shutdown();
    let value = begin::finish_begin(state, OWNER, true, guard, raw.clone()).unwrap();
    let mut expected = raw.clone();
    expected["graph"] = unavailable("not-requested");
    assert_eq!(value, expected);
    assert_eq!(
        begin::finish_begin(state, OWNER, false, legacy, raw.clone()).unwrap(),
        raw
    );
}

#[test]
fn extended_seed_read_failure_keeps_the_raw_result_but_not_the_graph() {
    let leases = Leases {
        fixture: Fixture::with(true, false),
        registry: Mutex::new(RelatedScenesRegistry::new(8, TTL)),
    };
    let state = &leases.fixture.state;
    let (_, lease) = leases.idle(OWNER);
    let guard = PublicationGuard::admit(state, None).unwrap();
    let db = grimodex_db::state::active_database(&state.ws).unwrap();
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO codex_entries(id,project_id) VALUES ('seed-entity','graph-project');
            INSERT INTO scene_codex_pins VALUES ('graph-scene','seed-entity','2001-01-01');
            INSERT INTO codex_entry_phases(id,entry_id,anchor_node_id,label)
            VALUES ('phase','seed-entity','graph-scene',CAST(x'ff' AS TEXT))",
        )?;
        Ok(())
    })
    .unwrap();
    let wire = begin_extended(state, Some(&lease), PROJECT, SCENE, || {
        db.with_read_transaction(|conn| {
            let label: String = conn.query_row(
                "SELECT label FROM codex_entry_phases JOIN scene_codex_pins USING(entry_id) WHERE scene_id=?1",
                [SCENE], |row| row.get(0),
            )?;
            Ok(Some((label, "pin")))
        })
    }).unwrap();
    let raw = json!({"status":"raw-ready", "denseHits":[{"sceneId":"s"}], "ruleScenes":[{"sceneId":"r"}]});
    let mut response = raw.clone();
    response["graph"] = wire;
    let mut result = begin::finish_begin(state, OWNER, true, guard, response).unwrap();
    assert_eq!(
        result.as_object_mut().unwrap().remove("graph"),
        Some(unavailable("not-requested"))
    );
    assert_eq!(result, raw);
    assert!(lease.data.graph.extended_seed.get().is_none());
    assert_eq!(state.nir1_graph.diagnostics().begins, 0);
}

#[test]
fn extended_seed_cancellation_and_workspace_change_remain_errors() {
    use grimodex_db::narrative_extraction::{
        is_validation_terminated, validation_terminated, ValidationTerminationReason,
    };
    let leases = Leases {
        fixture: Fixture::with(true, false),
        registry: Mutex::new(RelatedScenesRegistry::new(8, TTL)),
    };
    let (_, lease) = leases.idle(OWNER);
    for reason in [
        ValidationTerminationReason::Cancelled,
        ValidationTerminationReason::WorkspaceGenerationChanged,
    ] {
        let error = begin_extended(&leases.fixture.state, Some(&lease), PROJECT, SCENE, || {
            Err(validation_terminated(reason, "停止").context("起点の読み取り"))
        })
        .unwrap_err();
        assert!(is_validation_terminated(&error));
    }
}

#[test]
fn cache_hit_keeps_the_new_operations_stage_and_no_name() {
    let leases = Leases {
        fixture: Fixture::with(true, false),
        registry: Mutex::new(RelatedScenesRegistry::new(8, TTL)),
    };
    cache_one_unrestricted_result(&leases.fixture);
    let (_, lease) = leases.idle(OWNER);
    let wire = begin_extended(&leases.fixture.state, Some(&lease), PROJECT, SCENE, || {
        Ok(Some((SEED.into(), "link")))
    })
    .expect("begin");
    assert_eq!(wire.to_string(), r#"{"status":"pending"}"#);
    let graph = &lease.data.graph;
    assert!(matches!(
        lock_inner(&graph.inner).slot,
        GraphSlot::Cached(..)
    ));
    assert_eq!(graph.extended_seed.get(), Some(&(SEED.into(), "link")));
    graph.cancel();
}

#[test]
fn the_seed_of_a_begin_request_is_optional_and_not_unknown() {
    let with: BeginRequest = serde_json::from_value(json!({
        "ownerKey": "o", "expectedWorkspacePath": "/w", "projectId": "p",
        "currentSceneId": "s", "query": "q", "graphSeedEntityId": "e"
    }))
    .expect("with seed");
    assert_eq!(with.graph_seed_entity_id.as_deref(), Some("e"));
    let without: BeginRequest = serde_json::from_value(json!({
        "ownerKey": "o", "expectedWorkspacePath": "/w", "projectId": "p",
        "currentSceneId": "s", "query": "q"
    }))
    .expect("without seed");
    assert_eq!(without.graph_seed_entity_id, None);
    assert!(serde_json::from_value::<BeginRequest>(json!({
        "ownerKey": "o", "expectedWorkspacePath": "/w", "projectId": "p",
        "currentSceneId": "s", "query": "q", "graphSeed": "e"
    }))
    .is_err());
}

#[test]
fn the_wire_reasons_are_the_closed_fourteen() {
    for reason in GraphUnavailable::ALL {
        let wire = graph_unavailable(reason);
        assert_eq!(wire["status"], "unavailable");
        assert_eq!(wire["reason"], reason.as_str());
        assert_eq!(wire.as_object().expect("object").len(), 2);
    }
    assert_eq!(GraphUnavailable::ALL.len(), 14);
}

// ---- the gate at return -----------------------------------------------------

#[test]
fn the_gate_is_rechecked_where_the_result_leaves() {
    // N-11: closed gate, unrestricted profile, closed owner.
    let closed = Fixture::with(false, true);
    assert_eq!(
        gate_reason(&closed.state),
        Some(GraphUnavailable::NotActivated)
    );
    // K3/2 (Graph row): an unrestricted profile is not closed by the profile
    // gate; a restricted one is, until its stop barrier is confirmed.
    let unrestricted = Fixture::with(true, false);
    assert_eq!(gate_reason(&unrestricted.state), None);
    let barrier = Fixture::new();
    assert_eq!(gate_reason(&barrier.state), None);
    barrier
        .state
        .profile_egress
        .begin_startup_barrier()
        .expect("barrier");
    assert_eq!(
        gate_reason(&barrier.state),
        Some(GraphUnavailable::NotActivated)
    );
    barrier
        .state
        .profile_egress
        .confirm_in_flight_stopped()
        .expect("stop confirmed");
    assert_eq!(gate_reason(&barrier.state), None);
    let open = Fixture::new();
    assert_eq!(gate_reason(&open.state), None);
    open.state.nir1_graph.close_for_shutdown();
    assert_eq!(
        gate_reason(&open.state),
        Some(GraphUnavailable::Invalidated)
    );
}

#[test]
fn the_ready_notice_reaches_the_event_queue_with_the_project_id_only() {
    // CP2a-D11: the notifier AppState installs, observed on a fresh queue.
    let queue = crate::state::EventQueue::new();
    let notifier = crate::state::graph_ready_notifier(queue.clone());
    notifier(&GraphReadyNotice {
        project_id: "p-1".into(),
    });
    assert_eq!(
        queue.pending_for_test(),
        vec![(
            "related-scenes:graph-ready".to_owned(),
            json!({"projectId": "p-1"}).to_string()
        )]
    );
}

#[path = "graph_response_tests.rs"]
mod response;
