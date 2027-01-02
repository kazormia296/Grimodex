use super::*;
use crate::send::dispatch::*;
use serde_json::json;
use std::sync::atomic::AtomicBool;

mod native_send;
mod reply_parity_tests;

const SCENE: &str = "scene-own";

struct Switch {
    at: &'static str,
    registry: std::sync::Weak<Registry<Host>>,
}

#[derive(Clone)]
struct Host {
    rt: FakeRuntime,
    current: Arc<AtomicBool>,
    permit: Arc<AtomicBool>,
    panic_on_permit: Arc<AtomicBool>,
    panic_on_close_check: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
    exited: Arc<AtomicBool>,
    acquisitions: Arc<AtomicUsize>,
    origin: tokio::time::Instant,
    ticks: Arc<std::sync::atomic::AtomicU64>,
    wall_shift: Arc<std::sync::atomic::AtomicI64>,
    hold_read: Arc<AtomicBool>,
    switch: Arc<Mutex<Option<Switch>>>,
    pin_barrier: Option<Arc<std::sync::Barrier>>,
}

impl Host {
    fn switch_at(&self, at: &str) {
        let mut switch = self.switch.lock().unwrap();
        if switch.as_ref().is_some_and(|s| s.at == at) {
            let registry = switch.take().unwrap().registry.upgrade().unwrap();
            assert_eq!(registry.abort_all_post_effect_runs(1).unwrap(), 1);
            self.current.store(false, Ordering::SeqCst);
        }
    }
}

impl DispatchHost for Host {
    type Runtime = FakeRuntime;
    fn pin(&self, path: &str, _: &Caller) -> Result<FakeRuntime, Reject> {
        if path != "workspace" {
            return Err(Reject::OwnerInvalid);
        }
        if let Some(barrier) = &self.pin_barrier {
            barrier.wait();
            barrier.wait();
        }
        Ok(self.rt.clone())
    }
    fn current(&self, _: &Caller, db: &PinnedWorkspaceDb, _: Check) -> Result<(), Reject> {
        self.switch_at("record");
        (Arc::ptr_eq(db, &self.rt.db) && self.current.load(Ordering::SeqCst))
            .then_some(())
            .ok_or(Reject::OwnerInvalid)
    }
    fn acquire(&self, _: &Caller) -> Option<Permit> {
        let events = self
            .rt
            .db
            .read_ai_audit_snapshot(PROJECT, None, None, None)
            .unwrap()
            .events;
        assert_eq!(events.last().unwrap().event_type, "request.dispatched");
        self.switch_at("acquire");
        self.acquisitions.fetch_add(1, Ordering::SeqCst);
        assert!(!self.panic_on_permit.load(Ordering::SeqCst), "permit");
        let host = self.clone();
        self.permit.load(Ordering::SeqCst).then(|| {
            Box::new(move || {
                host.switch_at("permit");
                host.permit.load(Ordering::SeqCst)
            }) as Permit
        })
    }
    fn stop_requested(&self) -> bool {
        false
    }
    fn revoked(&self, _: Check) -> bool {
        false
    }
    fn transports_closed(&self, _: &str) -> bool {
        assert!(!self.panic_on_close_check.swap(false, Ordering::SeqCst));
        self.closed.load(Ordering::SeqCst)
    }
    fn worker_exited(&self, _: &str) -> bool {
        self.exited.load(Ordering::SeqCst)
    }
    fn now(&self) -> (tokio::time::Instant, std::time::SystemTime) {
        let seconds = self.wall_shift.load(Ordering::SeqCst) + 3600;
        (
            self.origin + std::time::Duration::from_secs(self.ticks.load(Ordering::SeqCst)),
            std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(seconds as u64),
        )
    }
    fn hold_read(&self) -> bool {
        self.hold_read.load(Ordering::SeqCst)
    }
}

fn caller() -> Caller {
    Caller {
        profile_id: "profile".into(),
        caller_id: "caller".into(),
        session_id: "session".into(),
        workspace_id: Some("workspace".into()),
        caller_epoch: 1,
        sender_id: 7,
    }
}

struct Fixture {
    host: Host,
    registry: Arc<Registry<Host>>,
    owner: String,
    run: String,
    plans: Vec<ScenePlan>,
    route: Route,
    settings: AiSettings,
}

impl Fixture {
    fn multi(n: usize) -> Self {
        let mut args = multi_args(SCENE);
        args.scenes.resize(n, args.scenes[0].clone());
        for (i, scene) in args.scenes.iter_mut().enumerate() {
            scene.scene_text.push_str(&i.to_string());
        }
        Self::new(
            current_schema_runtime(),
            Start::Multi(args),
            AiProvider::Ollama,
        )
    }
    fn new(rt: FakeRuntime, args: Start, provider: AiProvider) -> Self {
        Self::with_endpoint(rt, args, provider, "http://localhost:11434".into())
    }
    fn with_endpoint(
        rt: FakeRuntime,
        args: Start,
        provider: AiProvider,
        ollama_endpoint: String,
    ) -> Self {
        if matches!(&args, Start::Multi(a) if a.effect_type=="consistency") {
            claim_terminal(&rt, "pair", "completed", None, false).unwrap();
        }
        let host = Host {
            rt,
            current: Arc::new(true.into()),
            permit: Arc::new(true.into()),
            panic_on_permit: Arc::new(false.into()),
            panic_on_close_check: Arc::new(false.into()),
            closed: Arc::new(true.into()),
            exited: Arc::new(true.into()),
            acquisitions: Arc::new(0.into()),
            origin: tokio::time::Instant::now(),
            ticks: Arc::default(),
            wall_shift: Arc::default(),
            hold_read: Arc::default(),
            switch: Arc::default(),
            pin_barrier: None,
        };
        let mut settings = AiSettings {
            model_api_variant: matches!(provider, AiProvider::OpenAI).then(|| "responses".into()),
            provider,
            model: "test-model".into(),
            ollama_endpoint,
            ..Default::default()
        };
        if matches!(settings.provider, AiProvider::OpenaiCompatible) {
            settings.openai_compatible.base_url = settings.ollama_endpoint.clone();
        }
        let registry = Arc::new(Registry::default());
        let Prepared::Ready {
            owner,
            run_id: run,
            scenes: plans,
            route,
        } = registry
            .prepare_post_effect_run(host.clone(), args, "workspace", caller(), settings.clone())
            .unwrap()
        else {
            panic!()
        };
        Self {
            host,
            registry,
            owner,
            run,
            plans,
            route: *route,
            settings,
        }
    }
    fn envelope(&self, i: usize) -> Envelope {
        let p = &self.plans[i];
        let body = grimodex_ai::prepare_post_effect_request(
            &self.settings,
            &p.system_prompt,
            p.codex_content.as_deref(),
            &p.scene_text,
        )
        .unwrap()
        .body;
        Envelope {
            route: self.route.clone(),
            material_ref: p.material_ref.clone(),
            body_utf8: serde_json::to_vec_pretty(&body).unwrap(),
        }
    }
    fn confirm(&self, i: usize, e: Option<Envelope>, step: Step) -> Result<Confirmation, Reject> {
        self.registry.confirm_post_effect_scene_dispatch(
            &self.owner,
            &self.plans[i].key,
            e,
            &caller(),
            step,
        )
    }
    fn issue(&self, i: usize) -> String {
        let Confirmation::Authorized { authorization } = self
            .confirm(i, Some(self.envelope(i)), Step::Issue)
            .unwrap()
        else {
            panic!()
        };
        authorization
    }
    fn consume(&self, i: usize, token: &str) -> Result<Confirmation, Reject> {
        self.confirm(
            i,
            Some(self.envelope(i)),
            Step::Consume {
                authorization: token.into(),
            },
        )
    }
    fn start(&self, i: usize) -> String {
        let auth = self.issue(i);
        assert!(matches!(
            self.consume(i, &auth),
            Ok(Confirmation::DispatchNow)
        ));
        auth
    }
    fn success(&self, i: usize, auth: &str) -> Result<Recorded, Reject> {
        self.registry.record_post_effect_dispatch_result(
            &self.owner,
            &self.plans[i].key,
            auth,
            Outcome::Success(PostEffectAiOutput {
                raw_response: "{}".into(),
                detected_model: self.route.model.clone(),
            }),
        )
    }
    async fn save(&self, i: usize, data: Value) -> Result<Saved, Reject> {
        let p = &self.plans[i];
        self.registry
            .save_post_effect_scene_result(
                &self.owner,
                &p.key,
                Save {
                    effect_type: p.effect_type.clone(),
                    live: p.live,
                    data,
                },
            )
            .await
    }
    fn finish(&self) -> Finished {
        self.registry
            .finish_post_effect_run(&self.owner, None)
            .unwrap()
    }
    fn poison_run(&self) {
        self.host.panic_on_close_check.store(true, Ordering::SeqCst);
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            self.registry.finish_post_effect_run(&self.owner, None)
        }));
        assert!(result.is_err());
    }
    fn assert_recovered(&self) {
        assert_eq!(self.registry.abort_all_post_effect_runs(1).unwrap(), 0);
        let rt = &self.host.rt;
        assert!(!rt.aborts.lock().databases.contains_key(&self.run));
        assert_eq!(run_status(rt, &self.run), "failed");
        let hash = rt
            .db
            .with_conn(|c| {
                Ok(c.query_row(
                    "SELECT input_hash FROM post_effect_runs WHERE id=?",
                    [&self.run],
                    |r| r.get::<_, Option<String>>(0),
                )?)
            })
            .unwrap();
        assert_eq!(hash, None);
        let events = rt.events.lock().unwrap();
        assert_eq!(events.last().unwrap().0, "post_effect:error");
        assert!(!events.iter().any(|e| e.0 == "post_effect:done"));
    }
    fn abort(&self) -> bool {
        self.registry
            .request_post_effect_run_abort(&self.run, PROJECT, &caller())
            .unwrap()
    }
    fn events(&self) -> Vec<(String, Value)> {
        self.host
            .rt
            .db
            .read_ai_audit_snapshot(PROJECT, None, None, None)
            .unwrap()
            .events
            .into_iter()
            .map(|e| (e.event_type, e.payload))
            .collect()
    }
}

#[test]
fn prepare_refuses_invalid_binding_and_closes_unresolved_route() {
    let f = Fixture::multi(1);
    let mut a = single_args(SCENE, "single");
    a.provider_override = Some(AiProvider::AiNovelist);
    let start = |path: &str, identity| {
        f.registry.prepare_post_effect_run(
            f.host.clone(),
            Start::Single(a.clone()),
            path,
            identity,
            f.settings.clone(),
        )
    };
    assert!(matches!(
        start("other", caller()),
        Err(Reject::OwnerInvalid)
    ));
    let mut bad = caller();
    bad.sender_id = 1 << 53;
    assert!(matches!(start("workspace", bad), Err(Reject::OwnerInvalid)));
    assert!(f.events().is_empty());
    assert!(matches!(
        start("workspace", caller()),
        Err(Reject::DestinationMismatch)
    ));
    let events = f.events();
    assert_eq!(events.len(), 3);
    assert_eq!(events[1].0, "request.prepared");
    assert!(events[1].1["request"]["body"].is_null());
    assert_eq!(events[2].1["phase"], "route_preparation");
    assert_eq!(f.host.rt.aborts.lock().databases.len(), 1);
    assert!(f.abort());
    assert_eq!(f.finish().status, "cancelled");
}

#[test]
fn route_pins_start_settings_and_applies_only_supported_overrides() {
    for effect in [
        "review",
        "typo_detection",
        "intra_scene_consistency",
        "meta_structure",
    ] {
        let mut a = single_args(SCENE, "hash");
        a.effect_type = effect.into();
        a.model_override = Some("effective".into());
        a.provider_override = Some(AiProvider::Anthropic);
        let mut f = Fixture::new(
            current_schema_runtime(),
            Start::Single(a),
            AiProvider::OpenAI,
        );
        if effect == "review" {
            assert_eq!(f.route.provider, "anthropic");
            assert_eq!(f.route.model, "effective");
            assert!(f.route.api_variant.is_none());
            f.settings.provider = AiProvider::Anthropic;
            f.settings.model = "effective".into();
            f.settings.model_api_variant = None;
        } else {
            assert_eq!(f.route.provider, "openai");
            assert_eq!(f.route.model, "test-model");
        }
        let e = f.envelope(0);
        f.settings.model = "changed".into();
        let Confirmation::Authorized { authorization } =
            f.confirm(0, Some(e), Step::Issue).unwrap()
        else {
            panic!()
        };
        assert!(matches!(
            f.consume(0, &authorization),
            Err(Reject::BodyNotAuthorized)
        ));
        assert_eq!(f.events()[1].1["route"]["configured_model"], "audit-model");
        assert_eq!(f.events()[1].1["route"]["resolved_model"], f.route.model);
        assert_eq!(f.finish().status, "failed");
    }
}

#[test]
fn confirm_compares_nested_values_and_optional_route_fields() {
    let f = Fixture::multi(6);
    for i in 0..6 {
        let mut e = f.envelope(i);
        let mut body: Value = serde_json::from_slice(&e.body_utf8).unwrap();
        match i {
            0 => e.route.endpoint_id = Some("different".into()),
            1 => e.route.output_token_limit.omitted = false,
            2 => body["messages"].as_array_mut().unwrap().reverse(),
            3 => body["messages"][0]["extra"] = json!(true),
            4 => e.body_utf8.extend_from_slice(b" {}"),
            _ => e.material_ref = f.plans[0].material_ref.clone(),
        }
        if matches!(i, 2 | 3) {
            e.body_utf8 = serde_json::to_vec(&body).unwrap();
        }
        assert!(f.confirm(i, Some(e), Step::Issue).is_err());
    }
    assert_eq!(f.host.acquisitions.load(Ordering::SeqCst), 0);
    assert_eq!(f.finish().status, "failed");
}

#[tokio::test]
async fn confirm_checks_route_json_and_consumes_exact_bytes_once() {
    let f = Fixture::multi(5);
    let mut e = f.envelope(0);
    e.route.destination.push_str("/other");
    assert!(matches!(
        f.confirm(0, Some(e), Step::Issue),
        Err(Reject::DestinationMismatch)
    ));
    let mut e = f.envelope(1);
    e.body_utf8 = String::from_utf8(e.body_utf8)
        .unwrap()
        .replacen("\"role\":", "\"role\":\"system\",\"role\":", 1)
        .into_bytes();
    assert!(matches!(
        f.confirm(1, Some(e), Step::Issue),
        Err(Reject::BodyNotAuthorized)
    ));
    assert_eq!(f.host.acquisitions.load(Ordering::SeqCst), 0);
    let token = f.issue(2);
    let mut e = f.envelope(2);
    e.body_utf8.push(b' ');
    assert!(matches!(
        f.confirm(
            2,
            Some(e),
            Step::Consume {
                authorization: token.clone()
            }
        ),
        Err(Reject::BodyNotAuthorized)
    ));
    assert!(matches!(f.consume(2, &token), Err(Reject::InvalidResult)));
    let token = f.issue(3);
    assert!(matches!(f.success(3, &token), Err(Reject::InvalidResult)));
    assert!(matches!(
        f.consume(3, &token),
        Ok(Confirmation::DispatchNow)
    ));
    assert!(matches!(f.consume(3, &token), Err(Reject::InvalidResult)));
    assert!(f.success(3, &token).unwrap().response_audited);
    assert!(f.success(3, &token).is_err());
    assert_eq!(
        f.save(3, json!({"findings":[]})).await.unwrap().saved_count,
        0
    );
    f.host.permit.store(false, Ordering::SeqCst);
    assert!(matches!(
        f.confirm(4, Some(f.envelope(4)), Step::Issue),
        Err(Reject::PermitRejected)
    ));
    assert_eq!(f.finish().status, "failed");
    assert_eq!(
        f.events().last().unwrap().1["clientDispatchAttempted"],
        false
    );
}

#[tokio::test]
async fn dispatch_slots_release_before_ordered_saves_and_summary() {
    let f = Fixture::multi(5);
    let tokens: Vec<_> = (0..4).map(|i| f.start(i)).collect();
    assert!(f.confirm(4, Some(f.envelope(4)), Step::Issue).is_err());
    assert!(
        !f.registry
            .record_post_effect_dispatch_result(
                &f.owner,
                &f.plans[3].key,
                &tokens[3],
                Outcome::Failure {
                    message: "late".into()
                }
            )
            .unwrap()
            .response_audited
    );
    let token = f.start(4);
    f.success(4, &token).unwrap();
    let save = f.save(4, json!({"findings":[{"title":"last"}]}));
    tokio::pin!(save);
    tokio::select! {biased; _=&mut save=>panic!(), _=tokio::task::yield_now()=>()}
    for i in (1..=2).rev() {
        f.success(i, &tokens[i]).unwrap();
    }
    f.registry
        .record_post_effect_failure(&f.owner, Some(&f.plans[2].key), Phase::Parse, "middle")
        .unwrap();
    f.success(0, &tokens[0]).unwrap();
    assert!(f
        .save(0, json!({"findings":[{"title":false}]}))
        .await
        .is_err());
    f.save(1, json!({"findings":[{"title":"first"}]}))
        .await
        .unwrap();
    assert_eq!(save.await.unwrap().saved_count, 1);
    let result = f.finish();
    assert_eq!(result.annotation_count, 2);
    assert!(result.summary.unwrap().contains("invalid_result"));
    let rows = f
        .host
        .rt
        .db
        .with_conn(|c| {
            Ok(c.query_row(
                "SELECT group_concat(content, ',' ORDER BY rowid) FROM post_effect_annotations",
                [],
                |r| r.get::<_, String>(0),
            )?)
        })
        .unwrap();
    assert_eq!(rows, "first,last");
}

#[test]
fn confirm_preserves_owner_and_checks_lease_after_issue() {
    let f = Fixture::multi(2);
    let mut other = caller();
    other.caller_epoch += 1;
    assert!(matches!(
        f.registry.confirm_post_effect_scene_dispatch(
            &f.owner,
            &f.plans[0].key,
            Some(f.envelope(0)),
            &other,
            Step::Issue
        ),
        Err(Reject::OwnerInvalid)
    ));
    assert!(f
        .registry
        .request_post_effect_run_abort(&f.run, OTHER_PROJECT, &caller())
        .is_err());
    assert!(f.events().is_empty());
    let token = f.issue(0);
    f.host.permit.store(false, Ordering::SeqCst);
    assert!(matches!(f.consume(0, &token), Err(Reject::PermitRejected)));
    assert_eq!(f.events()[3].1["clientDispatchAttempted"], false);
    f.host.permit.store(true, Ordering::SeqCst);
    let token = f.start(1);
    consistency_sql(&f.host.rt.db, "PRAGMA query_only=ON");
    assert!(matches!(f.success(1, &token), Err(Reject::AuditRejected)));
    consistency_sql(&f.host.rt.db, "PRAGMA query_only=OFF");
    assert!(f.success(1, &token).is_err());
    assert_eq!(f.finish().status, "failed");
}

#[test]
fn impact_and_empty_scene_do_not_dispatch() {
    let rt = detail_runtime();
    let mut args = impact_args(&rt, IMPACT_DIFF);
    args.scenes[0].scene_text.clear();
    args.scenes[1].codex_payload_json = "bad".into();
    let f = Fixture::new(rt, Start::Multi(args), AiProvider::Ollama);
    assert!(matches!(
        f.confirm(0, None, Step::Issue),
        Ok(Confirmation::Empty)
    ));
    assert!(f.plans[1].codex_content.is_none());
    assert!(matches!(
        f.confirm(1, None, Step::Issue),
        Err(Reject::Skipped)
    ));
    let token = f.issue(2);
    consistency_sql(
        &f.host.rt.db,
        "UPDATE tree_nodes SET context_mode='suppress' WHERE id='scene-last'",
    );
    assert!(matches!(f.consume(2, &token), Err(Reject::StateChanged)));
    assert_eq!(f.finish().status, "failed");
    assert_eq!(f.events().last().unwrap().0, "execution.failed");
}

#[tokio::test]
async fn non_dispatch_plans_use_null_and_advance_the_turn() {
    for impact in [false, true] {
        let rt = detail_runtime();
        let mut args = if impact {
            impact_args(&rt, IMPACT_DIFF)
        } else {
            let mut a = multi_args(SCENE);
            a.effect_type = "consistency".into();
            a.scenes.push(a.scenes[0].clone());
            a
        };
        args.scenes.truncate(2);
        args.scenes[0].codex_payload_json = "bad".into();
        args.scenes[1].scene_text.clear();
        let f = Fixture::new(rt, Start::Multi(args), AiProvider::Ollama);
        let reason = if impact {
            "impact_settings_check"
        } else {
            "state_changed"
        };
        assert_eq!(f.plans[0].non_dispatch, Some(reason));
        for i in 0..2 {
            let result = f
                .registry
                .send_post_effect_scene(
                    &f.owner,
                    &f.plans[i].key,
                    None,
                    &caller(),
                    Credentials::default(),
                    SEND_DEADLINE,
                )
                .await;
            if i == 0 {
                assert_eq!(result.unwrap_err().kind(), reason);
            } else {
                assert!(matches!(result, Ok(SentScene::Empty)));
            }
        }
        assert_eq!(f.host.acquisitions.load(Ordering::SeqCst), 0);
        assert_eq!(f.finish().status, "failed");
    }
}

#[test]
fn abort_flag_with_unsent_scenes_fails_and_clears_hash() {
    let f = Fixture::multi(2);
    assert_eq!(f.host.rt.abort_registry().abort_all(), 1);
    let result = f.finish();
    assert_eq!(result.status, "failed");
    assert_eq!(result.summary.as_deref(), Some(ABORTED_MESSAGE));
    assert_eq!(
        f.host.rt.events.lock().unwrap().last().unwrap().0,
        "post_effect:error"
    );
    f.host
        .rt
        .db
        .with_conn(|c| {
            let (status, hash): (String, Option<String>) = c.query_row(
                "SELECT status, input_hash FROM post_effect_runs WHERE id=?",
                [&f.run],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(status, "failed");
            assert_eq!(hash, None);
            Ok(())
        })
        .unwrap();
}

#[tokio::test]
async fn abort_flag_after_all_saves_keeps_completed() {
    let f = Fixture::multi(2);
    for i in 0..2 {
        f.success(i, &f.start(i)).unwrap();
        f.save(i, json!({"findings":[]})).await.unwrap();
    }
    f.host.rt.abort_registry().abort_all();
    assert_eq!(f.finish().status, "completed");
}

fn assert_interrupted(f: &Fixture, deadline: bool) {
    let (event, phase) = if deadline {
        (
            "execution.failed",
            "deadline_after_dispatch_outcome_unknown",
        )
    } else {
        (
            "execution.cancelled",
            "cancelled_after_dispatch_outcome_unknown",
        )
    };
    let events = f.events();
    assert_eq!(events.len(), 4);
    assert_eq!(events[3].0, event);
    let payload = &events[3].1;
    assert_eq!(payload["phase"], phase);
    if deadline {
        assert_eq!(payload["error"]["message"], "send_deadline_exceeded");
    }
    assert_eq!(payload["clientDispatchAttempted"], true);
    for field in ["modelDispatched", "providerReceiptObserved"] {
        assert_eq!(payload.get(field), Some(&Value::Null));
    }
    assert!(!events.iter().any(|e| matches!(
        e.0.as_str(),
        "response.completed" | "execution.succeeded"
    ) || e.1.get("raw_response").is_some()));
    assert_eq!(
        f.host
            .rt
            .db
            .with_conn(|c| Ok(c.query_row(
                "SELECT COUNT(*) FROM post_effect_annotations WHERE run_id=?",
                [&f.run],
                |r| r.get::<_, u32>(0)
            )?))
            .unwrap(),
        0
    );
    assert_ne!(run_status(&f.host.rt, &f.run), "running");
    assert!(!f
        .host
        .rt
        .events
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e.0.as_str(), "post_effect:done" | "post_effect:partial")));
}

#[tokio::test]
async fn comments_cancelled_before_audit_have_no_response_or_notification() {
    for live in [true, false] {
        let mut a = single_args(SCENE, "hash");
        a.effect_type = "pseudo_comment".into();
        a.persona = Some("reader".into());
        a.live = live;
        let f = Fixture::new(
            current_schema_runtime(),
            Start::Single(a),
            AiProvider::Anthropic,
        );
        let auth = f.start(0);
        assert!(f.abort());
        assert!(matches!(f.success(0, &auth), Err(Reject::Cancelled)));
        assert!(f
            .save(
                0,
                json!({"comments":[{"content":"comment","found_text":"本文"}]})
            )
            .await
            .is_err());
        assert_eq!(f.finish().status, "cancelled");
        assert_interrupted(&f, false);
    }
}

#[tokio::test]
async fn single_abort_after_dispatch_discards_unaudited_reply() {
    let f = Fixture::new(
        current_schema_runtime(),
        Start::Single(single_args(SCENE, "hash")),
        AiProvider::Anthropic,
    );
    let sent = f.start(0);
    assert!(f.abort());
    assert!(matches!(f.success(0, &sent), Err(Reject::Cancelled)));
    assert!(f
        .save(0, json!({"findings":[{"title":"saved"}]}))
        .await
        .is_err());
    assert_eq!(f.finish().status, "cancelled");
    assert_interrupted(&f, false);
}

#[tokio::test]
async fn single_abort_after_audit_keeps_the_saved_reply() {
    let f = Fixture::new(
        current_schema_runtime(),
        Start::Single(single_args(SCENE, "hash")),
        AiProvider::Anthropic,
    );
    let sent = f.start(0);
    let response = r#"{"findings":[{"title":"response payload"}]}"#;
    let recorded = f
        .registry
        .record_post_effect_dispatch_result(
            &f.owner,
            &f.plans[0].key,
            &sent,
            Outcome::Success(PostEffectAiOutput {
                raw_response: response.into(),
                detected_model: f.route.model.clone(),
            }),
        )
        .unwrap();
    assert!(recorded.response_audited);
    assert!(f.abort());
    let saved = f
        .save(0, json!({"findings":[{"title":"saved"}]}))
        .await
        .unwrap();
    assert_eq!(saved.saved_count, 1);
    assert_eq!(f.finish().status, "cancelled");
    let events = f.events();
    let completed = events
        .iter()
        .position(|e| e.0 == "response.completed")
        .unwrap();
    let succeeded = events
        .iter()
        .position(|e| e.0 == "execution.succeeded")
        .unwrap();
    assert!(completed < succeeded);
    assert_eq!(events[completed].1["raw_response"], response);
    let saved_content = f
        .host
        .rt
        .db
        .with_conn(|c| {
            Ok(c.query_row(
                "SELECT content FROM post_effect_annotations WHERE run_id=?",
                [&f.run],
                |r| r.get::<_, String>(0),
            )?)
        })
        .unwrap();
    assert!(saved_content.contains("saved"));
    for (event_type, expected) in [
        ("execution.cancelled", 0),
        ("execution.succeeded", 1),
        ("execution.failed", 0),
        ("response.completed", 1),
    ] {
        assert_eq!(
            events.iter().filter(|e| e.0 == event_type).count(),
            expected
        );
    }
}

// 製品の全停止（epoch を進めて stopping を立てる）は native 側の試験で守られる。ここは中止の印だけの状態。
#[tokio::test]
async fn single_abort_marker_only_discards_reply_and_clears_hash() {
    let f = Fixture::new(
        current_schema_runtime(),
        Start::Single(single_args(SCENE, "hash")),
        AiProvider::Anthropic,
    );
    let sent = f.start(0);
    assert_eq!(f.host.rt.abort_registry().abort_all(), 1);
    assert!(matches!(f.success(0, &sent), Err(Reject::Cancelled)));
    let saved = f.save(0, json!({"findings":[{"title":"saved"}]})).await;
    assert!(saved.is_err());
    let saved_rows = f
        .host
        .rt
        .db
        .with_conn(|c| {
            Ok(c.query_row(
                "SELECT COUNT(*), MAX(content) FROM post_effect_annotations WHERE run_id=?",
                [&f.run],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?)),
            )?)
        })
        .unwrap();
    assert_eq!(saved_rows, (0, None));
    let finished = f.finish();
    assert_eq!(finished.status, "failed");
    assert_eq!(finished.summary.as_deref(), Some(ABORTED_MESSAGE));
    assert_interrupted(&f, false);
    let input_hash = f
        .host
        .rt
        .db
        .with_conn(|c| {
            Ok(c.query_row(
                "SELECT input_hash FROM post_effect_runs WHERE id=?",
                [&f.run],
                |r| r.get::<_, Option<String>>(0),
            )?)
        })
        .unwrap();
    assert_eq!(input_hash, None);
    let events = f.events();
    assert_eq!(
        events.iter().map(|e| e.0.as_str()).collect::<Vec<_>>(),
        [
            "execution.started",
            "request.prepared",
            "request.dispatched",
            "execution.cancelled",
        ]
    );
    for (event_type, expected) in [
        ("execution.cancelled", 1),
        ("execution.succeeded", 0),
        ("execution.failed", 0),
        ("response.completed", 0),
    ] {
        assert_eq!(
            events.iter().filter(|e| e.0 == event_type).count(),
            expected
        );
    }
}

#[tokio::test]
async fn cancelled_response_audit_append_failure_rejects_save_without_failed_audit() {
    let f = Fixture::new(
        current_schema_runtime(),
        Start::Single(single_args(SCENE, "hash")),
        AiProvider::Anthropic,
    );
    let sent = f.start(0);
    assert!(f.abort());
    consistency_sql(&f.host.rt.db, "PRAGMA query_only=ON");
    let result = f.registry.record_post_effect_dispatch_result(
        &f.owner,
        &f.plans[0].key,
        &sent,
        Outcome::Success(PostEffectAiOutput {
            raw_response: "response that cannot be audited".into(),
            detected_model: f.route.model.clone(),
        }),
    );
    consistency_sql(&f.host.rt.db, "PRAGMA query_only=OFF");
    assert!(matches!(result, Err(Reject::AuditRejected)));
    let events = f.events();
    assert_eq!(events.len(), 3);
    assert!(!events.iter().any(|e| e.0 == "response.completed"));
    assert!(!events.iter().any(|e| e.0 == "execution.cancelled"));
    let save = f
        .save(0, json!({"findings":[{"title":"must not save"}]}))
        .await;
    assert!(save.is_err());
    let saved_count = f
        .host
        .rt
        .db
        .with_conn(|c| {
            Ok(c.query_row(
                "SELECT COUNT(*) FROM post_effect_annotations WHERE run_id=?",
                [&f.run],
                |r| r.get::<_, i64>(0),
            )?)
        })
        .unwrap();
    assert_eq!(saved_count, 0);
    let events = f.events();
    let event_types = events
        .iter()
        .map(|event| event.0.as_str())
        .collect::<Vec<_>>();
    assert!(!event_types.contains(&"execution.failed"));
    assert_eq!(f.finish().status, "cancelled");
}

#[tokio::test]
async fn single_abort_after_dispatch_records_failure_without_saving() {
    let f = Fixture::new(
        current_schema_runtime(),
        Start::Single(single_args(SCENE, "hash")),
        AiProvider::Anthropic,
    );
    let sent = f.start(0);
    assert!(f.abort());
    let recorded = f.registry.record_post_effect_dispatch_result(
        &f.owner,
        &f.plans[0].key,
        &sent,
        Outcome::Failure {
            message: "provider failed".into(),
        },
    );
    assert!(matches!(recorded, Err(Reject::Cancelled)));
    assert!(f
        .save(0, json!({"findings":[{"title":"must not save"}]}))
        .await
        .is_err());
    assert_eq!(f.finish().status, "cancelled");
    let events = f.events();
    assert_interrupted(&f, false);
    assert!(!format!("{events:?}").contains("provider failed"));
    let saved_count = f
        .host
        .rt
        .db
        .with_conn(|c| {
            Ok(c.query_row(
                "SELECT COUNT(*) FROM post_effect_annotations WHERE run_id=?",
                [&f.run],
                |r| r.get::<_, i64>(0),
            )?)
        })
        .unwrap();
    assert_eq!(saved_count, 0);
    for (event_type, expected) in [
        ("execution.cancelled", 1),
        ("execution.succeeded", 0),
        ("execution.failed", 0),
        ("response.completed", 0),
    ] {
        assert_eq!(
            events.iter().filter(|e| e.0 == event_type).count(),
            expected
        );
    }
}

#[tokio::test]
async fn abort_discards_in_flight_and_cancels_unused_dispatches() {
    let f = Fixture::multi(3);
    let sent = f.start(0);
    let unused = f.issue(1);
    assert!(f.abort());
    assert!(!f.abort());
    assert!(matches!(f.consume(1, &unused), Err(Reject::Cancelled)));
    assert!(matches!(f.success(0, &sent), Err(Reject::Cancelled)));
    assert!(f
        .save(0, json!({"findings":[{"title":"saved"}]}))
        .await
        .is_err());
    assert_eq!(f.finish().status, "cancelled");
    assert_eq!(
        f.events()
            .iter()
            .filter(|e| e.0 == "execution.cancelled")
            .count(),
        3
    );
    assert!(!f.host.rt.is_aborted(&f.run));
}

#[tokio::test]
async fn refresh_replaces_codex_and_clears_only_completed_filtered_hash() {
    for filtered in [false, true] {
        let mut a = multi_args(SCENE);
        a.effect_type = "consistency".into();
        if filtered {
            a.scenes[0].codex_payload_json = CODEX_PAIR.into();
        }
        let mut f = Fixture::new(consistency_runtime(), Start::Multi(a), AiProvider::OpenAI);
        if filtered {
            consistency_sql(
                &f.host.rt.db,
                "UPDATE codex_entries SET context_mode='hidden'",
            );
            let Confirmation::Refresh { plan } =
                f.confirm(0, Some(f.envelope(0)), Step::Issue).unwrap()
            else {
                panic!()
            };
            assert_ne!(plan.material_ref, f.plans[0].material_ref);
            assert_eq!(plan.codex_content.as_deref(), Some("[]"));
            f.plans[0] = plan;
        }
        let token = f.start(0);
        f.success(0, &token).unwrap();
        let saved = f
            .save(0, json!({"violations":[{"entry_id":"x"}]}))
            .await
            .unwrap();
        assert_eq!(saved.filtered, filtered);
        assert_eq!(saved.saved_count, 0);
        assert_eq!(f.finish().status, "completed");
        let cleared = f
            .host
            .rt
            .db
            .with_conn(|c| {
                Ok(c.query_row(
                    "SELECT input_hash IS NULL FROM post_effect_runs WHERE id=?",
                    [&f.run],
                    |r| r.get::<_, bool>(0),
                )?)
            })
            .unwrap();
        assert_eq!(cleared, filtered);
        assert_eq!(
            f.events()[1].1["request"]["body"],
            serde_json::from_slice::<Value>(&f.envelope(0).body_utf8).unwrap()
        );
    }
}

#[tokio::test]
async fn filtered_partial_keeps_hash_and_reports_overlapping_update() {
    let mut args = multi_args(SCENE);
    args.effect_type = "consistency".into();
    args.scenes[0].codex_payload_json = CODEX_PAIR.replace("\"y\"", "\"missing\"");
    args.scenes.resize(3, args.scenes[0].clone());
    let rt = consistency_runtime();
    let f = Fixture::new(rt, Start::Multi(args), AiProvider::Ollama);
    for i in 0..2 {
        let token = f.start(i);
        f.success(i, &token).unwrap();
        let saved=f.save(i,json!({"violations":[{"entry_id":"x","found_text":"本文","detail_name":"unknown"}]})).await.unwrap();
        assert!(saved.filtered);
        assert_eq!(saved.saved_count, 1);
    }
    f.registry
        .record_post_effect_failure(&f.owner, Some(&f.plans[2].key), Phase::Assemble, "failure")
        .unwrap();
    let result = f.finish();
    assert_eq!(result.status, "failed");
    assert_eq!(result.annotation_count, 2);
    let partials: Vec<_> = f
        .host
        .rt
        .events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| e.0 == "post_effect:partial")
        .map(|e| e.1["annotation_id"].clone())
        .collect();
    assert_eq!(partials.len(), 2);
    assert!(partials[0].is_string());
    assert_eq!(partials[0], partials[1]);
    f.host
        .rt
        .db
        .with_conn(|c| {
            let hash: String = c.query_row(
                "SELECT input_hash FROM post_effect_runs WHERE id=?",
                [&f.run],
                |r| r.get(0),
            )?;
            assert_eq!(hash, "multi-hash");
            let metadata: String = c.query_row(
                "SELECT metadata FROM post_effect_annotations WHERE run_id=?",
                [&f.run],
                |r| r.get(0),
            )?;
            let meta: Value = serde_json::from_str(&metadata)?;
            assert!(meta["codex_ref"]["detail_name"].is_null());
            assert_eq!(meta["codex_ref"]["detected_by_model"], f.route.model);
            Ok(())
        })
        .unwrap();
}

#[tokio::test]
async fn save_validates_tags_and_counts_per_effect() {
    for (effect, data, category) in [
        (
            "typo_detection",
            json!({"issues":[{"found_text":"本文"}]}),
            "typo_anchor",
        ),
        ("review", json!({"findings":[{"title":"title"}]}), "review"),
        (
            "intent_drift",
            json!({"findings":[{"found_text":"本文","note":"note"}]}),
            "intent_anchor",
        ),
        (
            "timeline_consistency",
            json!({"findings":[{"title":"title"}]}),
            "timeline_anchor",
        ),
        (
            "meta_structure",
            json!({"lenses":[{"lens_type":"pacing","metrics":{}},{"lens_type":"other"}]}),
            "",
        ),
        (
            "consistency",
            json!({"violations":[{"entry_id":"x","found_text":"本文"}]}),
            "consistency_anchor",
        ),
        (
            "intra_scene_consistency",
            json!({"pairs":[{"a":{"found_text":"本"},"b":{"found_text":"文"}},{"b":{"found_text":"本"},"a":{"found_text":"文"}}]}),
            "consistency_anchor",
        ),
        (
            "impact_review",
            json!({"judgments":[{"found_text":"scene","contradiction_score":0.8}]}),
            "impact_review_anchor",
        ),
    ] {
        let rt = detail_runtime();
        let args = match effect {
            "impact_review" => {
                let mut a = impact_args(&rt, IMPACT_DIFF);
                a.scenes.truncate(1);
                Start::Multi(a)
            }
            "timeline_consistency" => Start::Multi(multi_args(SCENE)),
            _ => {
                let mut a = single_args(SCENE, "hash");
                a.effect_type = effect.into();
                a.codex_payload_json = CODEX_PAIR.into();
                Start::Single(a)
            }
        };
        let f = Fixture::new(rt, args, AiProvider::Ollama);
        let auth = f.start(0);
        f.success(0, &auth).unwrap();
        assert_eq!(f.save(0, data).await.unwrap().saved_count, 1, "{effect}");
        assert!(f.save(0, json!({})).await.is_err());
        assert_eq!(f.finish().annotation_count, 1);
        let partials = f
            .host
            .rt
            .events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.0 == "post_effect:partial")
            .count();
        assert_eq!(partials, usize::from(!category.is_empty()));
        f.host
            .rt
            .db
            .with_conn(|c| {
                let count = |sql: &str| c.query_row(sql, [&f.run], |r| r.get::<_, i64>(0));
                if category.is_empty() {
                    assert_eq!(
                        count("SELECT COUNT(*) FROM scene_lens_data WHERE run_id=?")?,
                        1
                    );
                } else {
                    assert_eq!(
                        c.query_row(
                            "SELECT category FROM post_effect_annotations WHERE run_id=?",
                            [&f.run],
                            |r| r.get::<_, String>(0)
                        )?,
                        category
                    );
                }
                if effect == "intra_scene_consistency" {
                    assert_eq!(
                        count(
                            "SELECT COUNT(*) FROM post_effect_annotation_relations WHERE run_id=?"
                        )?,
                        1
                    );
                }
                Ok(())
            })
            .unwrap();
    }
}

#[test]
fn skipped_audit_failure_stops_before_later_slots() {
    let mut a = multi_args(SCENE);
    a.scenes.push(a.scenes[0].clone());
    a.scenes[0].scene_text.clear();
    let f = Fixture::new(
        current_schema_runtime(),
        Start::Multi(a),
        AiProvider::Ollama,
    );
    consistency_sql(&f.host.rt.db, "PRAGMA query_only=ON");
    assert!(matches!(
        f.confirm(0, None, Step::Issue),
        Err(Reject::AuditRejected)
    ));
    consistency_sql(&f.host.rt.db, "PRAGMA query_only=OFF");
    assert!(f.confirm(1, Some(f.envelope(1)), Step::Issue).is_err());
    assert_eq!(f.finish().status, "failed");
    assert_eq!(f.events().last().unwrap().0, "execution.cancelled");
}

#[test]
fn provider_and_assembly_failures_audit_credential_redactions() {
    let f = Fixture::multi(2);
    let token = f.start(0);
    let message = format!(
        "Bearer test-secret {} {} {}",
        f.owner, token, f.plans[0].scene_text
    );
    f.registry
        .record_post_effect_dispatch_result(
            &f.owner,
            &f.plans[0].key,
            &token,
            Outcome::Failure {
                message: message.clone(),
            },
        )
        .unwrap();
    f.registry
        .record_post_effect_failure(&f.owner, Some(&f.plans[1].key), Phase::Assemble, &message)
        .unwrap();
    let summary = f.finish().summary.unwrap();
    let events = f.events();
    let failures: Vec<_> = events
        .iter()
        .filter(|e| e.0 == "execution.failed")
        .collect();
    assert_eq!(failures.len(), 2);
    for (_, payload) in failures {
        assert_eq!(payload["captureState"], "redacted");
        let redaction = &payload["redactions"][0];
        assert_eq!(redaction["category"], "credential");
        assert_eq!(redaction["originalByteLength"], message.len());
        assert!(payload["error"]["message"]
            .as_str()
            .unwrap()
            .contains("[REDACTED:credential]"));
        for private in ["test-secret", &f.owner, &token, &f.plans[0].scene_text] {
            assert!(!payload.to_string().contains(private));
            assert!(!summary.contains(private));
        }
    }
}

#[test]
fn diagnostic_ignores_short_and_blank_scenes_and_never_rescans_replacements() {
    let mut args = multi_args(SCENE);
    args.scenes.resize(4, args.scenes[0].clone());
    for (scene, text) in args
        .scenes
        .iter_mut()
        .zip(["a", "   ", "private text", "REDACTED"])
    {
        scene.scene_text = text.into();
    }
    let f = Fixture::new(
        current_schema_runtime(),
        Start::Multi(args),
        AiProvider::Ollama,
    );
    f.registry
        .record_post_effect_failure(&f.owner, None, Phase::Worker, "failed   private text")
        .unwrap();
    assert_eq!(
        f.finish().summary.as_deref(),
        Some("failed   [REDACTED:credential]")
    );
}

#[tokio::test]
async fn assemble_and_parse_failures_do_not_replace_ai_success() {
    let f = Fixture::multi(3);
    let fail = |i: usize, phase| {
        f.registry
            .record_post_effect_failure(&f.owner, Some(&f.plans[i].key), phase, "failed")
    };
    fail(0, Phase::Assemble).unwrap();
    assert_eq!(f.events()[2].1["phase"], "route_preparation");
    assert!(fail(0, Phase::Assemble).is_err());
    let auth = f.start(1);
    assert!(fail(1, Phase::ProviderCall).is_err());
    f.success(1, &auth).unwrap();
    fail(1, Phase::Parse).unwrap();
    assert_eq!(f.events().last().unwrap().0, "execution.succeeded");
    let auth = f.start(2);
    f.success(2, &auth).unwrap();
    let save = Save {
        effect_type: "review".into(),
        live: false,
        data: json!({"findings":[]}),
    };
    assert!(matches!(
        f.registry
            .save_post_effect_scene_result(&f.owner, &f.plans[2].key, save)
            .await,
        Err(Reject::InvalidResult)
    ));
    assert_eq!(f.finish().status, "failed");
}

#[tokio::test]
async fn completed_cache_reuse_needs_no_permit_and_live_always_starts() {
    for live in [false, true] {
        let mut a = single_args(SCENE, "hash");
        a.effect_type = "pseudo_comment".into();
        a.live = live;
        let f = Fixture::new(
            current_schema_runtime(),
            Start::Single(a.clone()),
            AiProvider::Ollama,
        );
        let token = f.start(0);
        f.success(0, &token).unwrap();
        f.save(0, json!({"comments":[]})).await.unwrap();
        assert_eq!(f.finish().status, "completed");
        f.host.permit.store(false, Ordering::SeqCst);
        let second = f
            .registry
            .prepare_post_effect_run(
                f.host.clone(),
                Start::Single(a),
                "workspace",
                caller(),
                f.settings.clone(),
            )
            .unwrap();
        match second {
            Prepared::Cached { run_id } => {
                assert!(!live);
                assert_eq!(run_id, f.run);
                assert_eq!(f.events().last().unwrap().0, "execution.cache_hit");
            }
            Prepared::Ready { owner, run_id, .. } => {
                assert!(live);
                assert_ne!(run_id, f.run);
                f.registry
                    .finish_post_effect_run(
                        &owner,
                        Some(WorkerError {
                            message: "exit".into(),
                        }),
                    )
                    .unwrap();
            }
        }
        assert_eq!(f.host.acquisitions.load(Ordering::SeqCst), 1);
    }
}

#[tokio::test]
async fn live_pseudo_comment_uses_the_same_comment_row_validation() {
    let mut args = single_args(SCENE, "live-hash");
    args.effect_type = "pseudo_comment".into();
    args.live = true;
    let f = Fixture::new(
        current_schema_runtime(),
        Start::Single(args),
        AiProvider::Ollama,
    );
    assert!(f.plans[0].live);
    let prompt_version = f
        .host
        .rt
        .db
        .with_conn(|c| {
            Ok(c.query_row(
                "SELECT prompt_version FROM post_effect_runs WHERE id=?",
                [&f.run],
                |row| row.get::<_, String>(0),
            )?)
        })
        .unwrap();
    assert_eq!(prompt_version, LIVE_PSEUDO_COMMENT_PROMPT_VERSION);

    let auth = f.start(0);
    f.success(0, &auth).unwrap();
    assert_eq!(
        f.save(0, json!({"comments":[{"content":"comment"}]}))
            .await
            .unwrap()
            .saved_count,
        1
    );
    assert!(matches!(
        f.save(0, json!({"comments":[{}]})).await,
        Err(Reject::InvalidResult)
    ));
}

#[test]
fn prepared_audit_failure_skips_permit_and_other_scene_continues() {
    let f = Fixture::multi(2);
    consistency_sql(&f.host.rt.db, "PRAGMA query_only=ON");
    assert!(matches!(
        f.confirm(0, Some(f.envelope(0)), Step::Issue),
        Err(Reject::AuditRejected)
    ));
    assert_eq!(f.host.acquisitions.load(Ordering::SeqCst), 0);
    consistency_sql(&f.host.rt.db, "PRAGMA query_only=OFF");
    let token = f.start(1);
    assert!(f
        .registry
        .record_post_effect_dispatch_result(
            &f.owner,
            &f.plans[1].key,
            &token,
            Outcome::Failure {
                message: format!("{} {} {}", f.owner, token, f.plans[1].scene_text)
            }
        )
        .is_ok());
    assert_eq!(f.finish().status, "failed");
    let audit = f.events().pop().unwrap().1.to_string();
    for value in [&f.owner, &token, &f.plans[1].scene_text] {
        assert!(!audit.contains(value));
    }
}

#[test]
fn visibility_changes_after_refresh_or_issue_refuse_dispatch() {
    for after_issue in [false, true] {
        let mut a = multi_args(SCENE);
        a.effect_type = "consistency".into();
        a.scenes[0].codex_payload_json = CODEX_PAIR.into();
        let mut f = Fixture::new(consistency_runtime(), Start::Multi(a), AiProvider::Ollama);
        consistency_sql(&f.host.rt.db, HIDE_X);
        let Confirmation::Refresh { plan } =
            f.confirm(0, Some(f.envelope(0)), Step::Issue).unwrap()
        else {
            panic!()
        };
        assert_eq!(plan.codex_content.as_deref(), Some(ONLY_Y));
        f.plans[0] = plan;
        let step = if after_issue {
            Step::Consume {
                authorization: f.issue(0),
            }
        } else {
            Step::Issue
        };
        consistency_sql(
            &f.host.rt.db,
            "UPDATE codex_entries SET context_mode='hidden' WHERE id='y'",
        );
        assert!(matches!(
            f.confirm(0, Some(f.envelope(0)), step),
            Err(Reject::StateChanged)
        ));
        assert_eq!(f.events().len(), if after_issue { 4 } else { 2 });
        assert_eq!(f.finish().status, "failed");
    }
}

#[test]
fn lifecycle_blocks_late_registration_and_releases_binding() {
    let f = Fixture::multi(1);
    let mut host = f.host.clone();
    let barrier = Arc::new(std::sync::Barrier::new(2));
    host.pin_barrier = Some(barrier.clone());
    std::thread::scope(|scope| {
        let start = scope.spawn(|| {
            f.registry.prepare_post_effect_run(
                host,
                Start::Single(single_args(SCENE, "late")),
                "workspace",
                caller(),
                f.settings.clone(),
            )
        });
        barrier.wait();
        let stop = f.registry.abort_all_post_effect_runs(1);
        barrier.wait();
        assert_eq!(stop.unwrap(), 1);
        assert!(matches!(start.join().unwrap(), Err(Reject::PermitRejected)));
    });
    assert_eq!(f.finish().status, "failed");
    assert!(f.host.rt.aborts.lock().databases.is_empty());
    let active = f
        .host
        .rt
        .db
        .with_conn(|c| {
            Ok(c.query_row(
                "SELECT COUNT(*) FROM post_effect_runs WHERE status='running'",
                [],
                |r| r.get::<_, i64>(0),
            )?)
        })
        .unwrap();
    assert_eq!(active, 0);
    f.registry.clear_abort_all_post_effect_runs(1).unwrap();
}

#[test]
fn lifecycle_stop_requires_current_epoch_and_drained_owners() {
    let f = Fixture::multi(1);
    let token = f.issue(0);
    assert_eq!(f.registry.abort_all_post_effect_runs(5).unwrap(), 1);
    assert!(f.registry.clear_abort_all_post_effect_runs(5).is_err());
    assert!(f.consume(0, &token).is_err());
    assert_eq!(f.finish().status, "failed");
    assert!(f.registry.clear_abort_all_post_effect_runs(4).is_err());
    f.registry.clear_abort_all_post_effect_runs(5).unwrap();
    assert!(f.registry.abort_all_post_effect_runs(4).is_err());
}

#[tokio::test]
async fn save_failures_leave_committed_rows_and_ai_terminal_untouched() {
    for (table, condition, count) in [
        (
            "post_effect_annotations",
            "WHEN (SELECT COUNT(*) FROM post_effect_annotations)>0",
            1,
        ),
        ("post_effect_annotation_relations", "", 2),
    ] {
        let mut a = single_args(SCENE, "hash");
        a.effect_type = "intra_scene_consistency".into();
        let f = Fixture::new(
            current_schema_runtime(),
            Start::Single(a),
            AiProvider::Ollama,
        );
        let token = f.start(0);
        f.success(0, &token).unwrap();
        consistency_sql(&f.host.rt.db,&format!("CREATE TEMP TRIGGER reject_row BEFORE INSERT ON {table} {condition} BEGIN SELECT RAISE(FAIL, 'test'); END;"));
        let data = json!({"pairs":[{"a":{"found_text":"本"},"b":{"found_text":"文"}}]});
        assert!(matches!(
            f.save(0, data.clone()).await,
            Err(Reject::Database(_))
        ));
        assert!(f.save(0, data).await.is_err());
        assert_eq!(f.finish().annotation_count, 0);
        assert_eq!(f.events().last().unwrap().0, "execution.succeeded");
        let rows = f
            .host
            .rt
            .db
            .with_conn(|c| {
                Ok(
                    c.query_row("SELECT COUNT(*) FROM post_effect_annotations", [], |r| {
                        r.get::<_, i64>(0)
                    })?,
                )
            })
            .unwrap();
        assert_eq!(rows, count);
    }
}

#[test]
fn permit_unwind_ends_execution_and_stops_new_work() {
    let f = Fixture::multi(2);
    f.host.panic_on_permit.store(true, Ordering::SeqCst);
    assert!(f.confirm(0, Some(f.envelope(0)), Step::Issue).is_err());
    assert!(f.confirm(1, Some(f.envelope(1)), Step::Issue).is_err());
    assert_eq!(f.finish().status, "failed");
    let events = f.events();
    assert_eq!(events[3].1["phase"], "panic_unwind");
    assert_eq!(events[3].1["clientDispatchAttempted"], false);
    assert_eq!(events.last().unwrap().0, "execution.cancelled");
}

#[test]
fn result_and_recovery_have_one_terminal_winner() {
    let f = Fixture::multi(1);
    let auth = f.start(0);
    let recorded = std::thread::scope(|scope| {
        let task = scope.spawn(|| f.success(0, &auth));
        let end = f
            .registry
            .finish_post_effect_run(
                &f.owner,
                Some(WorkerError {
                    message: "worker".into(),
                }),
            )
            .unwrap();
        assert_eq!(end.status, "failed");
        task.join().unwrap().is_ok()
    });
    let events = f.events();
    let terminals: Vec<_> = events
        .iter()
        .filter(|e| {
            matches!(
                e.0.as_str(),
                "execution.succeeded" | "execution.cancelled" | "execution.failed"
            )
        })
        .collect();
    assert_eq!(terminals.len(), 1);
    assert_eq!(terminals[0].0 == "execution.succeeded", recorded);
}

#[test]
fn recovery_reports_missing_terminal_audit() {
    let f = Fixture::multi(1);
    f.start(0);
    consistency_sql(&f.host.rt.db,"CREATE TEMP TRIGGER reject_audit BEFORE INSERT ON ai_audit_events BEGIN SELECT RAISE(FAIL, 'test'); END;");
    assert!(matches!(
        f.registry.finish_post_effect_run(
            &f.owner,
            Some(WorkerError {
                message: "worker".into()
            })
        ),
        Err(Reject::AuditRejected)
    ));
    assert!(!f.host.rt.aborts.lock().databases.contains_key(&f.run));
}

#[test]
fn recheck_scene_membership_and_cancellation_receipt() {
    let f = Fixture::multi(1);
    let token = f.issue(0);
    consistency_sql(
        &f.host.rt.db,
        "UPDATE tree_nodes SET project_id='other-project',sort_order='a2' WHERE id='scene-own'",
    );
    assert!(matches!(f.consume(0, &token), Err(Reject::StateChanged)));
    assert_eq!(f.finish().status, "failed");
    let f = Fixture::multi(1);
    let token = f.issue(0);
    assert!(f.abort());
    assert!(matches!(f.consume(0, "wrong"), Err(Reject::InvalidResult)));
    assert!(matches!(f.consume(0, &token), Err(Reject::Cancelled)));
    assert!(matches!(f.consume(0, &token), Err(Reject::InvalidResult)));
    assert_eq!(f.finish().status, "cancelled");
}

#[tokio::test]
async fn meta_partial_uses_error_while_review_keeps_summary() {
    for effect in ["review", "meta_structure"] {
        let mut a = multi_args(SCENE);
        a.effect_type = effect.into();
        a.scenes.push(a.scenes[0].clone());
        let f = Fixture::new(
            current_schema_runtime(),
            Start::Multi(a),
            AiProvider::Ollama,
        );
        let auth = f.start(0);
        f.success(0, &auth).unwrap();
        f.save(
            0,
            if effect == "review" {
                json!({"findings":[]})
            } else {
                json!({"lenses":[]})
            },
        )
        .await
        .unwrap();
        f.registry
            .record_post_effect_failure(&f.owner, Some(&f.plans[1].key), Phase::Assemble, "failed")
            .unwrap();
        let result = f.finish();
        assert_eq!(result.status, "failed");
        assert!(result.summary.unwrap().contains("1/2"));
        assert_eq!(
            f.host.rt.events.lock().unwrap().last().unwrap().0,
            if effect == "review" {
                "post_effect:done"
            } else {
                "post_effect:error"
            }
        );
    }
}

#[test]
fn poisoned_keyless_failure_reclaims_unsent_slots() {
    let f = Fixture::multi(2);
    let token = f.issue(0);
    f.poison_run();
    assert!(matches!(
        f.registry
            .record_post_effect_failure(&f.owner, None, Phase::Worker, "worker"),
        Err(Reject::StateChanged)
    ));
    f.assert_recovered();
    assert!(matches!(f.consume(0, &token), Err(Reject::OwnerInvalid)));
    let events = f.events();
    assert_eq!(events[3].1["clientDispatchAttempted"], false);
    assert_eq!(events.last().unwrap().0, "execution.cancelled");
    assert_eq!(f.host.acquisitions.load(Ordering::SeqCst), 1);
}

#[test]
fn rejected_keyless_failure_reclaims_run() {
    for duplicate in [false, true] {
        let f = Fixture::multi(1);
        let record = |phase| {
            f.registry
                .record_post_effect_failure(&f.owner, None, phase, "worker")
        };
        let phase = if duplicate {
            record(Phase::Worker).unwrap();
            Phase::Worker
        } else {
            Phase::Parse
        };
        assert!(matches!(record(phase), Err(Reject::InvalidResult)));
        f.assert_recovered();
    }
}

#[tokio::test]
async fn poisoned_abnormal_finish_preserves_saved_result() {
    let f = Fixture::multi(1);
    f.success(0, &f.start(0)).unwrap();
    f.save(0, json!({"findings":[{"title":"kept"}]}))
        .await
        .unwrap();
    let rows = || {
        f.host
            .rt
            .db
            .with_conn(|c| {
                let mut stmt =
                    c.prepare("SELECT id, content FROM post_effect_annotations WHERE run_id=?")?;
                let rows = stmt.query_map([&f.run], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })?;
                Ok(rows.collect::<Result<Vec<_>, _>>()?)
            })
            .unwrap()
    };
    let saved = rows();
    assert_eq!(saved.len(), 1);
    let events = f.events();
    f.poison_run();
    let result = f.registry.finish_post_effect_run(
        &f.owner,
        Some(WorkerError {
            message: "worker".into(),
        }),
    );
    f.assert_recovered();
    let result = result.unwrap();
    assert_eq!(result.status, "failed");
    assert_eq!(result.annotation_count, 1);
    assert_eq!(rows(), saved);
    assert_eq!(f.events(), events);
}

#[test]
fn recovery_waits_for_worker_even_when_finish_is_repeated() {
    let f = Fixture::multi(1);
    f.host.exited.store(false, Ordering::SeqCst);
    assert!(f
        .registry
        .finish_post_effect_run(
            &f.owner,
            Some(WorkerError {
                message: "worker".into()
            })
        )
        .is_err());
    assert!(f.registry.finish_post_effect_run(&f.owner, None).is_err());
    f.host.exited.store(true, Ordering::SeqCst);
    assert_eq!(f.finish().status, "failed");
}

#[tokio::test]
async fn finish_retries_only_terminal_cas_after_database_error() {
    let f = Fixture::multi(1);
    let token = f.start(0);
    f.success(0, &token).unwrap();
    f.save(0, json!({"findings":[]})).await.unwrap();
    consistency_sql(&f.host.rt.db, "PRAGMA query_only=ON");
    assert!(matches!(
        f.registry.finish_post_effect_run(&f.owner, None),
        Err(Reject::Database(_))
    ));
    consistency_sql(&f.host.rt.db, "PRAGMA query_only=OFF");
    assert!(f.save(0, json!({"findings":[]})).await.is_err());
    assert_eq!(f.finish().status, "completed");
}

#[tokio::test]
async fn abort_releases_accepted_save_without_finish() {
    let f = Fixture::multi(3);
    f.issue(0);
    let token = f.start(1);
    f.success(1, &token).unwrap();
    let save = f.save(1, json!({"findings":[{"title":"kept"}]}));
    tokio::pin!(save);
    tokio::select! {biased; _=&mut save=>panic!(),_=tokio::task::yield_now()=>()}
    assert!(f.abort());
    tokio::select! {
        biased;
        result = &mut save => assert_eq!(result.unwrap().saved_count, 1),
        _ = tokio::task::yield_now() => panic!("pending save"),
    }
    assert!(f
        .registry
        .record_post_effect_failure(&f.owner, Some(&f.plans[2].key), Phase::Assemble, "ignored")
        .is_err());
    assert_eq!(f.finish().status, "cancelled");
}

#[test]
fn abort_closes_assembly_and_rejects_stale_owner_before_audit() {
    let f = Fixture::multi(1);
    f.host.current.store(false, Ordering::SeqCst);
    assert!(matches!(
        f.confirm(0, Some(f.envelope(0)), Step::Issue),
        Err(Reject::OwnerInvalid)
    ));
    assert!(f.events().is_empty());
    f.host.current.store(true, Ordering::SeqCst);
    assert!(f.abort());
    assert!(f
        .registry
        .record_post_effect_failure(&f.owner, Some(&f.plans[0].key), Phase::Assemble, "ignored")
        .is_err());
    assert_eq!(f.finish().status, "cancelled");
}

#[test]
fn finish_waits_for_transport_and_recovers_each_guard_once() {
    let f = Fixture::multi(3);
    let auth = f.start(0);
    f.issue(1);
    f.host.closed.store(false, Ordering::SeqCst);
    let recover = || {
        f.registry.finish_post_effect_run(
            &f.owner,
            Some(WorkerError {
                message: "worker".into(),
            }),
        )
    };
    assert!(recover().is_err());
    assert!(f.host.rt.aborts.lock().databases.contains_key(&f.run));
    assert!(f.confirm(2, Some(f.envelope(2)), Step::Issue).is_err());
    f.host.closed.store(true, Ordering::SeqCst);
    assert_eq!(recover().unwrap().status, "failed");
    assert!(recover().is_err());
    assert!(f.success(0, &auth).is_err());
    let events = f.events();
    assert_eq!(
        events
            .iter()
            .filter(|e| e.1["phase"] == "in_flight_future_dropped")
            .count(),
        1
    );
    assert_eq!(
        events
            .iter()
            .filter(|e| e.1["clientDispatchAttempted"] == false)
            .count(),
        1
    );
}

#[tokio::test]
async fn single_comments_keep_persona_and_live_shape_across_abort() {
    for live in [true, false] {
        let mut a = single_args(SCENE, "hash");
        a.effect_type = "pseudo_comment".into();
        a.persona = Some("reader".into());
        a.live = live;
        let f = Fixture::new(
            current_schema_runtime(),
            Start::Single(a),
            AiProvider::Anthropic,
        );
        let auth = f.issue(0);
        assert_eq!(f.plans[0].live, live);
        assert!(f.abort());
        assert!(matches!(f.consume(0, &auth), Err(Reject::Cancelled)));
        assert_eq!(f.finish().status, "cancelled");

        let mut a = single_args(SCENE, "hash");
        a.effect_type = "pseudo_comment".into();
        a.persona = Some("reader".into());
        a.live = live;
        let f = Fixture::new(
            current_schema_runtime(),
            Start::Single(a),
            AiProvider::Anthropic,
        );
        let auth = f.start(0);
        let recorded = f.success(0, &auth).unwrap();
        assert!(recorded.response_audited);
        assert!(f.abort());
        let row = json!({"content":" comment ","found_text":"本文"});
        let saved = f.save(0, json!({"comments":[row,row]})).await.unwrap();
        assert_eq!(saved.saved_count, 1);
        assert!(!saved.filtered);
        f.host
            .rt
            .db
            .with_conn(|conn| {
                let persona: String = conn.query_row(
                    "SELECT persona FROM post_effect_annotations WHERE run_id=?",
                    [&f.run],
                    |row| row.get(0),
                )?;
                assert_eq!(persona, "reader");
                Ok(())
            })
            .unwrap();
        let partial = f
            .host
            .rt
            .events
            .lock()
            .unwrap()
            .iter()
            .find(|e| e.0 == "post_effect:partial")
            .unwrap()
            .1
            .clone();
        assert_eq!(partial["live_comment"].is_object(), live);
        assert_eq!(f.finish().status, "cancelled");
    }
}

#[test]
fn single_abort_before_issue_does_not_dispatch() {
    let f = Fixture::new(
        current_schema_runtime(),
        Start::Single(single_args(SCENE, "hash")),
        AiProvider::Anthropic,
    );
    assert!(f.abort());
    assert!(matches!(
        f.confirm(0, Some(f.envelope(0)), Step::Issue),
        Err(Reject::Cancelled)
    ));
    assert_eq!(f.host.acquisitions.load(Ordering::SeqCst), 0);
    assert_eq!(f.finish().status, "cancelled");
}

#[test]
fn owner_and_destination_precede_body_validation() {
    let destinations = [
        "https://localhost:11434/v1/chat/completions",
        "http://127.0.0.1:11434/v1/chat/completions",
        "http://localhost:1/v1/chat/completions",
        "http://localhost:11434/other",
        "http://localhost:11434/v1/chat/completions?route=other",
        "http://user:secret@localhost:11434/v1/chat/completions",
    ];
    let f = Fixture::multi(destinations.len());
    for (i, destination) in destinations.into_iter().enumerate() {
        let invalid = || {
            let mut e = f.envelope(i);
            e.route.destination = destination.into();
            e.body_utf8.clear();
            Some(e)
        };
        assert!(matches!(
            f.registry.confirm_post_effect_scene_dispatch(
                "other",
                &f.plans[i].key,
                invalid(),
                &caller(),
                Step::Issue
            ),
            Err(Reject::OwnerInvalid)
        ));
        assert!(matches!(
            f.confirm(i, invalid(), Step::Issue),
            Err(Reject::DestinationMismatch)
        ));
    }
    assert_eq!(f.host.acquisitions.load(Ordering::SeqCst), 0);
    assert_eq!(f.finish().status, "failed");
}

#[tokio::test]
async fn stale_results_cannot_write_and_finish_releases_missing_runs() {
    for change in [
        "UPDATE post_effect_runs SET status='failed'",
        "DELETE FROM post_effect_runs",
    ] {
        let mut f = Fixture::multi(2);
        let token = f.start(0);
        f.success(1, &f.start(1)).unwrap();
        let events = f.events();
        for (current, scene, reason) in [
            (false, SCENE, "owner_invalid"),
            (true, "other", "owner_invalid"),
            (true, SCENE, "state_changed"),
        ] {
            f.host.current.store(current, Ordering::SeqCst);
            for plan in &mut f.plans {
                plan.key.scene_id = scene.into();
            }
            if reason == "state_changed" {
                consistency_sql(&f.host.rt.db, change);
            }
            assert_eq!(f.success(0, &token).err().unwrap().kind(), reason);
            let refused = refused_save(&f, 1, json!({"findings":[]})).await;
            assert_eq!(refused.kind(), reason);
            let failure = f.registry.record_post_effect_failure(
                &f.owner,
                Some(&f.plans[1].key),
                Phase::Parse,
                "failed",
            );
            assert_eq!(failure.unwrap_err().kind(), reason);
            assert_eq!(f.events(), events);
        }
        assert!(matches!(
            f.registry.finish_post_effect_run(
                &f.owner,
                Some(WorkerError {
                    message: "worker".into()
                })
            ),
            Err(Reject::StateChanged)
        ));
        assert!(!f.host.rt.aborts.lock().databases.contains_key(&f.run));
        assert!(matches!(f.success(0, &token), Err(Reject::OwnerInvalid)));
    }
}

#[tokio::test]
async fn save_uses_only_refreshed_codex_even_after_visibility_changes() {
    let mut a = multi_args(SCENE);
    a.effect_type = "consistency".into();
    a.scenes[0].codex_payload_json = CODEX_PAIR.into();
    let mut f = Fixture::new(consistency_runtime(), Start::Multi(a), AiProvider::Ollama);
    consistency_sql(&f.host.rt.db, HIDE_X);
    let Confirmation::Refresh { plan } = f.confirm(0, Some(f.envelope(0)), Step::Issue).unwrap()
    else {
        panic!()
    };
    f.plans[0] = plan;
    f.success(0, &f.start(0)).unwrap();
    let request = &f.events()[1].1["request"];
    assert_eq!(request["codex_content"], ONLY_Y);
    assert_eq!(
        request["body"]["messages"][1]["content"],
        format!("[Codex]\n{ONLY_Y}\n\n[Scene]\n本文")
    );
    consistency_sql(
        &f.host.rt.db,
        "UPDATE codex_entries SET context_mode='hidden' WHERE id='y'",
    );
    let saved = f
        .save(
            0,
            json!({"violations":[
                {"entry_id":"x", "found_text":"本文"}, {"entry_id":"y", "found_text":"本文"}
            ]}),
        )
        .await
        .unwrap();
    assert!(saved.filtered);
    assert_eq!(saved.saved_count, 1);
    assert_eq!(f.finish().annotation_count, 1);
}

#[tokio::test]
async fn only_one_concurrent_save_follows_the_success_audit() {
    let f = Fixture::multi(2);
    let first = f.start(0);
    let second = f.start(1);
    let data = json!({"findings":[{"title":"once"}]});
    assert!(matches!(
        f.save(1, data.clone()).await,
        Err(Reject::InvalidResult)
    ));
    f.success(1, &second).unwrap();
    let pending = f.save(1, data.clone());
    tokio::pin!(pending);
    tokio::select! {biased; _=&mut pending=>panic!(), _=tokio::task::yield_now()=>()}
    assert!(matches!(
        refused_save(&f, 1, data).await,
        Reject::InvalidResult
    ));
    f.success(0, &first).unwrap();
    f.save(0, json!({"findings":[]})).await.unwrap();
    assert_eq!(pending.await.unwrap().saved_count, 1);
    assert_eq!(f.finish().annotation_count, 1);
    let events = f
        .host
        .rt
        .db
        .read_ai_audit_snapshot(PROJECT, None, None, None)
        .unwrap()
        .events;
    let execution: Vec<_> = events
        .iter()
        .filter(|e| e.execution_id == events[3].execution_id)
        .collect();
    assert_eq!(
        execution
            .iter()
            .map(|e| e.event_type.as_str())
            .collect::<Vec<_>>(),
        [
            "execution.started",
            "request.prepared",
            "request.dispatched",
            "response.completed",
            "execution.succeeded"
        ]
    );
    assert_eq!(execution[3].payload["detected_model"], f.route.model);
    for secret in [&f.owner, &first, &second] {
        assert!(!json!(events).to_string().contains(secret));
    }
}

#[tokio::test]
async fn failed_dispatch_cannot_be_replayed_as_success() {
    let f = Fixture::multi(1);
    let token = f.start(0);
    let message = "provider rejected request";
    f.registry
        .record_post_effect_dispatch_result(
            &f.owner,
            &f.plans[0].key,
            &token,
            Outcome::Failure {
                message: message.into(),
            },
        )
        .unwrap();
    assert!(matches!(f.success(0, &token), Err(Reject::InvalidResult)));
    assert!(matches!(
        f.save(0, json!({"findings":[]})).await,
        Err(Reject::InvalidResult)
    ));
    let mut events = f.events();
    assert_eq!(events[3].0, "execution.failed");
    assert_eq!(events[3].1["error"]["message"].take(), message);
    assert!(!json!(events).to_string().contains(message));
    assert_eq!(f.finish().annotation_count, 0);
}

#[test]
fn worker_failure_checks_message_and_closes_unsent_scene() {
    for read_only in [true, false] {
        let f = Fixture::multi(1);
        let fail = |message| {
            f.registry.record_post_effect_failure(
                &f.owner,
                Some(&f.plans[0].key),
                Phase::Worker,
                message,
            )
        };
        for invalid in ["  ", "\0"] {
            assert!(matches!(fail(invalid), Err(Reject::InvalidResult)));
        }
        assert!(f.events().is_empty());
        if read_only {
            consistency_sql(&f.host.rt.db, "PRAGMA query_only=ON");
            assert!(matches!(fail("worker"), Err(Reject::AuditRejected)));
            consistency_sql(&f.host.rt.db, "PRAGMA query_only=OFF");
            assert!(f.events().is_empty());
        } else {
            fail(&format!(
                "{} https://example.invalid/path?key=fixture-secret",
                f.owner
            ))
            .unwrap();
            let events = f.events();
            assert_eq!(events[2].0, "execution.failed");
            assert_eq!(events[2].1["captureState"], "redacted");
            assert!(!json!(events).to_string().contains("fixture-secret"));
            assert!(!json!(events).to_string().contains(&f.owner));
        }
        assert!(f.confirm(0, Some(f.envelope(0)), Step::Issue).is_err());
        assert_eq!(f.finish().status, "failed");
    }
}

// 断らずに順番待ちへ入ると終わらないため、1 回の poll で決まらなければ失敗にする。
async fn refused_save(f: &Fixture, i: usize, data: Value) -> Reject {
    tokio::select! {
        biased;
        result = f.save(i, data) => result.err().unwrap(),
        _ = tokio::task::yield_now() => panic!("save is waiting"),
    }
}

#[test]
fn ended_run_or_changed_workspace_is_refused_before_dispatch() {
    for (issued, ended) in [(false, true), (true, true), (true, false)] {
        let f = Fixture::multi(1);
        let token = issued.then(|| f.issue(0));
        let reason = if ended {
            consistency_sql(&f.host.rt.db, "UPDATE post_effect_runs SET status='failed'");
            "state_changed"
        } else {
            f.host.current.store(false, Ordering::SeqCst);
            "owner_invalid"
        };
        let refused = match &token {
            Some(token) => f.consume(0, token),
            None => f.confirm(0, Some(f.envelope(0)), Step::Issue),
        };
        assert_eq!(refused.err().unwrap().kind(), reason);
        assert_eq!(
            f.host.acquisitions.load(Ordering::SeqCst),
            usize::from(issued)
        );
        let events = f.events();
        let (kind, payload) = events.last().unwrap();
        assert_eq!(kind, "execution.failed");
        assert_eq!(payload["clientDispatchAttempted"], false);
        assert_eq!(payload["error"]["message"], reason);
        if let Some(token) = &token {
            assert!(matches!(f.consume(0, token), Err(Reject::InvalidResult)));
            assert!(matches!(f.success(0, token), Err(Reject::InvalidResult)));
        }
        assert_eq!(f.events(), events);
    }
}

#[test]
fn skipped_and_cancelled_scenes_record_why_they_were_not_sent() {
    let last = |f: &Fixture| {
        let (kind, payload) = f.events().pop().unwrap();
        (kind, payload["reason"].as_str().unwrap().to_owned())
    };
    let rt = detail_runtime();
    let mut args = impact_args(&rt, IMPACT_DIFF);
    args.scenes.truncate(1);
    args.scenes[0].codex_payload_json = "bad".into();
    let f = Fixture::new(rt, Start::Multi(args), AiProvider::Ollama);
    assert!(matches!(
        f.confirm(0, None, Step::Issue),
        Err(Reject::Skipped)
    ));
    assert_eq!(
        last(&f),
        (
            "execution.skipped".into(),
            "impact_settings_check".to_owned()
        )
    );
    for issued in [false, true] {
        let f = Fixture::multi(1);
        if issued {
            f.issue(0);
        }
        assert!(f.abort());
        assert_eq!(
            last(&f),
            (
                "execution.cancelled".into(),
                "run_cancelled_before_dispatch".to_owned()
            )
        );
    }
}

#[tokio::test]
async fn reply_without_a_success_audit_is_never_saved() {
    let f = Fixture::multi(1);
    let token = f.start(0);
    consistency_sql(&f.host.rt.db, "PRAGMA query_only=ON");
    assert!(matches!(f.success(0, &token), Err(Reject::AuditRejected)));
    consistency_sql(&f.host.rt.db, "PRAGMA query_only=OFF");
    let data = json!({"findings":[{"title":"unaudited"}]});
    assert!(matches!(
        refused_save(&f, 0, data).await,
        Reject::InvalidResult
    ));
    let saved: i64 = f
        .host
        .rt
        .db
        .with_conn(|c| {
            Ok(
                c.query_row("SELECT COUNT(*) FROM post_effect_annotations", [], |r| {
                    r.get(0)
                })?,
            )
        })
        .unwrap();
    assert_eq!(saved, 0);
    assert_eq!(f.finish().status, "failed");
}
