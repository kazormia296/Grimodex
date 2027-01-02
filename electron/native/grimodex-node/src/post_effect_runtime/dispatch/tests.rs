use super::super::*;
use serde_json::json;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

struct Run {
    backend: Backend,
    db: PinnedWorkspaceDb,
    caller: Value,
    owner: String,
    id: String,
    key: Value,
    request: Value,
    listener: TcpListener,
    worker: oneshot::Sender<String>,
}

async fn start() -> anyhow::Result<Run> {
    start_with(0).await
}

async fn start_with(count: usize) -> anyhow::Result<Run> {
    let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    let workspace = root.join("workspace");
    std::fs::create_dir_all(&workspace)?;
    let path = root.to_string_lossy();
    let backend = Backend {
        state: Arc::new(AppState::new(&path, &path)?),
    };
    let db = Database::new(&workspace.join("grimodex.db"))?;
    db.migrate()?;
    let db = grimodex_db::WorkspaceAuthority::from_database_for_test(db, workspace.clone())?;
    crate::install_test_workspace(&backend.state, db.clone());
    let caller = json!({"profileId":"p","callerId":"c","callerEpoch":1,
        "sessionId":"session","senderId":1,"workspaceId":workspace});
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let settings = grimodex_ai::AiSettings {
        provider: grimodex_ai::AiProvider::Ollama,
        ollama_endpoint: format!("http://{}", listener.local_addr()?),
        model: "test".into(),
        ..Default::default()
    };
    let mut args = json!({"project_id":"default-project", "effect_type":"review", "scope_type":"project",
        "model":"test", "prompt_version":"v1", "input_hash":"hash", "scene_text":"scene",
        "codex_payload_json":"[]", "system_prompt":"review"});
    if count > 0 {
        let scenes = db.with_conn(|conn| {
            conn.execute_batch("INSERT INTO projects (id,title,language,created_at,updated_at) VALUES ('other','Other','ja',datetime('now'),datetime('now'))")?;
            let mut scenes = Vec::new();
            for i in 0..count {
                let id = format!("s{i}");
                conn.execute("INSERT INTO tree_nodes (id,project_id,node_type,title,sort_order) VALUES (?1,'default-project','scene','test',?1)", [&id])?;
                scenes.push(json!({"scene_id":id,"scene_text":"scene","codex_payload_json":"[]"}));
            }
            Ok(scenes)
        })?;
        let args = args.as_object_mut().unwrap();
        args.remove("scene_text");
        args.remove("codex_payload_json");
        args.insert("scenes".into(), json!(scenes));
    }
    let (worker, exit) = oneshot::channel();
    let ready = backend
        .prepare_dispatch(
            args,
            workspace.to_string_lossy().into_owned(),
            caller.clone(),
            json!(settings),
            exit,
        )
        .await
        .unwrap();
    let plan = &ready["scenes"][0];
    let request = json!({"callerIdentity":caller,"messages":[
        {"role":"system","content":"review"},{"role":"user","content":"scene"}
    ]});
    Ok(Run {
        backend,
        db,
        caller,
        owner: ready["owner"].as_str().unwrap().into(),
        id: ready["runId"].as_str().unwrap().into(),
        key: plan["key"].clone(),
        request,
        listener,
        worker,
    })
}

impl Run {
    async fn send(&self) {
        let (task, mut stream) = self.in_flight().await;
        let body = r#"{"choices":[{"message":{"content":"{}"}}]}"#;
        stream
            .write_all(
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let result = task.await.unwrap().unwrap();
        assert_eq!(result["kind"], "sent");
        assert_eq!(result["rawResponse"], "{}");
        assert_eq!(result["response"]["blocks"][0]["content"], "{}");
        wait_for_evidence(&self.backend, &self.owner, Some((false, 0))).await;
    }

    async fn save(&self) {
        self.send().await;
        let saved = self
            .backend
            .save_post_effect_dispatch_scene_result(
                self.owner.clone(),
                self.key.clone(),
                json!({"effectType":"review","live":false,"data":{"findings":[]}}),
            )
            .await
            .unwrap();
        assert_eq!(saved.saved_count, 0);
    }

    async fn in_flight(&self) -> (tokio::task::JoinHandle<napi::Result<Value>>, TcpStream) {
        let result = self.open(self.key.clone()).await;
        assert_eq!(
            self.backend
                .state
                .post_effect_dispatch
                .evidence(&self.owner),
            Some((false, 1))
        );
        result
    }

    async fn open(&self, key: Value) -> (tokio::task::JoinHandle<napi::Result<Value>>, TcpStream) {
        let backend = Backend {
            state: self.backend.state.clone(),
        };
        let (owner, request, caller) = (
            self.owner.clone(),
            self.request.clone(),
            self.caller.clone(),
        );
        let task = tokio::spawn(async move {
            backend
                .send_post_effect_scene(owner, key, Some(request), caller, None, None)
                .await
        });
        let (mut stream, _) =
            tokio::time::timeout(std::time::Duration::from_secs(5), self.listener.accept())
                .await
                .unwrap()
                .unwrap();
        let mut reader = BufReader::new(&mut stream);
        let mut len = None;
        loop {
            let mut line = String::new();
            assert_ne!(reader.read_line(&mut line).await.unwrap(), 0);
            if line == "\r\n" {
                break;
            }
            if let Some(n) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                len = Some(n.trim().parse::<usize>().unwrap());
            }
        }
        reader.read_exact(&mut vec![0; len.unwrap()]).await.unwrap();
        (task, stream)
    }

    async fn refused(&self, i: usize) -> Value {
        let err = self
            .backend
            .send_post_effect_scene(
                self.owner.clone(),
                key(i),
                Some(self.request.clone()),
                self.caller.clone(),
                None,
                None,
            )
            .await
            .unwrap_err();
        rejection_json(err)
    }

    async fn save_at(&self, i: usize) -> napi::Result<super::SavedPostEffectScene> {
        self.backend
            .save_post_effect_dispatch_scene_result(
                self.owner.clone(),
                key(i),
                json!({"effectType":"review","live":false,"data":{"findings":[{"title":"saved"}]}}),
            )
            .await
    }

    async fn partial(&self, count: usize) {
        let done = self
            .backend
            .finish_post_effect_run(self.owner.clone(), None)
            .await
            .unwrap();
        assert_eq!(done["status"], "failed");
        assert_eq!(done["annotationCount"], count);
        assert!(done["summary"].as_str().unwrap().contains("最初のエラー"));
        assert!(self
            .backend
            .state
            .events
            .pending_for_test()
            .iter()
            .any(|(channel, payload)| channel == "post_effect:done"
                && serde_json::from_str::<Value>(payload).unwrap()["summary"] == done["summary"]));
        assert_eq!(self.rows(), count as i64);
    }

    fn rows(&self) -> i64 {
        self.db
            .with_conn(|c| {
                Ok(
                    c.query_row("SELECT count(*) FROM post_effect_annotations", [], |r| {
                        r.get(0)
                    })?,
                )
            })
            .unwrap()
    }
}

fn key(i: usize) -> Value {
    json!({"index":i,"sceneId":format!("s{i}")})
}

fn rejection_json(error: napi::Error) -> Value {
    let value: Value = serde_json::from_str(&error.reason).unwrap();
    assert_eq!(value.as_object().unwrap().len(), 3);
    assert!(value["message"].is_string());
    assert!(value["runEnded"].is_boolean());
    value
}

async fn reply(mut stream: TcpStream) {
    let body = r#"{"choices":[{"message":{"content":"{}"}}]}"#;
    stream
        .write_all(
            format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .as_bytes(),
        )
        .await
        .unwrap();
}

fn kind(error: napi::Error) -> Value {
    serde_json::from_str::<Value>(&error.reason).unwrap()["kind"].clone()
}

async fn wait_for_evidence(backend: &Backend, owner: &str, expected: Option<(bool, usize)>) {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while backend.state.post_effect_dispatch.evidence(owner) != expected {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("Native did not observe the receipt");
}

async fn recovered(
    backend: &Backend,
    db: &PinnedWorkspaceDb,
    owner: &str,
    id: &str,
) -> anyhow::Result<String> {
    wait_for_evidence(backend, owner, None).await;
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while backend
            .state
            .ws
            .lifecycle_core()
            .workspace_participant_count()
            .unwrap()
            != 0
        {
            tokio::task::yield_now().await;
        }
    })
    .await?;
    assert_eq!(
        kind(
            backend
                .finish_post_effect_run(owner.into(), None)
                .await
                .unwrap_err()
        ),
        "owner_invalid"
    );
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT status FROM post_effect_runs WHERE id=?",
            [id],
            |r| r.get(0),
        )?)
    })
}

#[tokio::test]
async fn local_refusals_leave_parallel_http_and_summary_intact() -> anyhow::Result<()> {
    let r = start_with(5).await?;
    let (first, stream) = r.in_flight().await;
    r.db.with_conn(|c| {
        Ok(c.execute_batch("UPDATE tree_nodes SET project_id='other' WHERE id='s1'")?)
    })?;
    let moved = r.refused(1).await;
    assert_eq!(moved["kind"], "state_changed");
    assert_eq!(moved["runEnded"], false);
    r.db.with_conn(|c| Ok(c.execute_batch("CREATE TEMP VIEW tree_nodes AS SELECT 1 AS missing")?))?;
    let database = r.refused(2).await;
    assert_eq!(database["kind"], "database");
    assert_eq!(database["runEnded"], false);
    assert!(database["message"]
        .as_str()
        .unwrap()
        .contains("no such column"));
    r.db.with_conn(|c| Ok(c.execute_batch("DROP VIEW temp.tree_nodes")?))?;
    let third = r.open(key(3)).await;
    let fourth = r.open(key(4)).await;
    for (i, (task, stream)) in [(0, (first, stream)), (3, third), (4, fourth)] {
        reply(stream).await;
        assert_eq!(task.await?.unwrap()["kind"], "sent");
        assert_eq!(r.save_at(i).await.unwrap().saved_count, 1);
    }
    r.partial(3).await;
    assert_eq!(r.refused(0).await["runEnded"], true);
    r.worker.send("exited".into()).unwrap();
    assert_eq!(
        recovered(&r.backend, &r.db, &r.owner, &r.id).await?,
        "failed"
    );
    Ok(())
}

#[tokio::test]
async fn closed_run_and_missing_owner_report_run_ended() -> anyhow::Result<()> {
    for cause in ["abort", "stop", "worker", "finish", "lost_binding"] {
        let r = start_with(2).await?;
        let (task, stream) = r.in_flight().await;
        let state = &r.backend.state;
        match cause {
            "abort" => {
                r.backend
                    .request_post_effect_run_abort(
                        r.id.clone(),
                        "default-project".into(),
                        r.caller.clone(),
                    )
                    .await
                    .unwrap();
            }
            "stop" => {
                crate::request_profile_egress_stop(state);
            }
            "worker" => state.post_effect_dispatch.receipt(&r.owner),
            "finish" => {
                assert!(r
                    .backend
                    .finish_post_effect_run(r.owner.clone(), None)
                    .await
                    .is_err());
                assert_eq!(r.refused(1).await["runEnded"], true);
                state.post_effect_dispatch.receipt(&r.owner);
            }
            _ => {
                state.post_effect_abort.clear(&r.id);
                reply(stream).await;
            }
        }
        let error = rejection_json(task.await?.unwrap_err());
        assert_eq!(error["runEnded"], true, "{cause}");
        if cause == "lost_binding" {
            assert_eq!(error["kind"], "owner_invalid");
            state.post_effect_abort.bind_database(&r.id, r.db.clone());
        }
        assert_eq!(r.refused(1).await["runEnded"], true);
        r.worker.send("exited".into()).unwrap();
        recovered(&r.backend, &r.db, &r.owner, &r.id).await?;
        let missing = r
            .backend
            .send_post_effect_scene(r.owner, key(0), Some(r.request), r.caller, None, None)
            .await
            .unwrap_err();
        assert_eq!(rejection_json(missing)["runEnded"], true);
    }
    Ok(())
}

const LIMIT: std::time::Duration = std::time::Duration::from_secs(5);

fn change(r: &Run, action: &str) -> anyhow::Result<()> {
    let state = &r.backend.state;
    let profile = &state.profile_egress;
    match action {
        "settings" => state
            .mastra_memory_consent
            .write_ai_settings(&Default::default(), profile)?,
        "stop" => {
            crate::request_profile_egress_stop(state);
        }
        "workspace" => {
            assert!(crate::begin_workspace_lifecycle_transition_wire(
                state,
                grimodex_db::AdmissionKind::Restore
            )?
            .is_none());
        }
        "abort" => state.post_effect_abort.request(&r.id),
        "invalidate" => profile.invalidate_callers(),
        "bind" => profile.bind_workspace(None),
        "restrict" | "startup" | "replace" => {
            let status = profile.activate_first_restricted_publication(
                &crate::main_grant::ConsumedProfileActivation::for_test(),
                action != "restrict",
            )?;
            if action == "startup" {
                profile.begin_startup_barrier()?;
            } else if action == "replace" {
                let mut caller = super::wire::identity(r.caller.clone()).unwrap();
                caller.profile_id = status.profile_id;
                caller.caller_epoch = status.caller_epoch;
                caller.workspace_id = None;
                profile.register_caller(&caller)?;
                caller.session_id.push('2');
                profile.register_caller(&caller)?;
            }
        }
        _ => panic!("{action}"),
    }
    Ok(())
}

#[tokio::test]
async fn profile_egress_distinguishes_only_route_updates() -> anyhow::Result<()> {
    let r = start().await?;
    let profile = &r.backend.state.profile_egress;
    let permit = profile.begin_dispatch(None)?;
    assert!(profile.accepts_post_effect_reply(&permit));
    for _ in 0..2 {
        change(&r, "settings")?;
        assert!(profile.accepts_post_effect_reply(&permit));
        assert!(permit.ensure_open().is_err());
    }
    let another = profile.begin_dispatch(None)?;
    profile.invalidate_callers();
    assert!(!profile.accepts_post_effect_reply(&permit));
    assert!(!profile.accepts_post_effect_reply(&another));
    change(&r, "settings")?;
    assert!(!profile.accepts_post_effect_reply(&another));
    let status = profile.activate_first_restricted_publication(
        &crate::main_grant::ConsumedProfileActivation::for_test(),
        true,
    )?;
    let mut caller = super::wire::identity(r.caller.clone()).unwrap();
    caller.profile_id = status.profile_id;
    caller.caller_epoch = status.caller_epoch;
    caller.workspace_id = None;
    profile.register_caller(&caller)?;
    let registered = profile.begin_dispatch(Some(&caller))?;
    change(&r, "settings")?;
    assert!(profile.accepts_post_effect_reply(&registered));
    caller.session_id.push('2');
    profile.register_caller(&caller)?;
    assert!(!profile.accepts_post_effect_reply(&registered));
    let replacement = profile.begin_dispatch(Some(&caller))?;
    profile.begin_startup_barrier()?;
    assert!(!profile.accepts_post_effect_reply(&replacement));
    r.worker.send("exited".into()).unwrap();
    recovered(&r.backend, &r.db, &r.owner, &r.id).await?;
    Ok(())
}

#[tokio::test]
async fn only_settings_changes_keep_dispatched_answers() -> anyhow::Result<()> {
    use tokio::time::timeout;
    for actions in [
        "settings",
        "stop",
        "workspace",
        "shutdown",
        "abort",
        "restrict",
        "startup",
        "replace",
        "invalidate",
        "bind",
        "settings restrict",
        "restrict settings",
        "settings replace",
        "replace settings",
    ] {
        for at in ["sending", "record", "save"] {
            let r = start_with(3).await?;
            let state = &r.backend.state;
            let (mut task, stream) = r.in_flight().await;
            let mut stream = Some(stream);
            let (resume, wait) = std::sync::mpsc::channel();
            if at == "record" {
                let (entered, reached) = oneshot::channel();
                *state.post_effect_dispatch.before_record.lock().unwrap() =
                    Some(Box::new(move || {
                        entered.send(()).unwrap();
                        wait.recv_timeout(LIMIT).unwrap();
                    }));
                reply(stream.take().unwrap()).await;
                timeout(LIMIT, reached).await??;
            } else if at == "save" {
                reply(stream.take().unwrap()).await;
                assert_eq!((&mut task).await?.unwrap()["kind"], "sent");
            }
            let mut shutdown = None;
            if actions == "shutdown" {
                let backend = Backend {
                    state: state.clone(),
                };
                shutdown = Some(tokio::spawn(async move {
                    backend.shutdown_workspace_lifecycle().await
                }));
                timeout(LIMIT, async {
                    while state.post_effect_dispatch.epoch() == 0 {
                        tokio::task::yield_now().await;
                    }
                })
                .await?;
            } else {
                for action in actions.split_whitespace() {
                    change(&r, action)?;
                }
            }
            if at == "record" {
                resume.send(())?;
            }
            if actions == "settings" {
                if let Some(stream) = stream {
                    reply(stream).await;
                }
                if at != "save" {
                    assert_eq!(task.await?.unwrap()["kind"], "sent");
                }
                assert_eq!(r.save_at(0).await.unwrap().saved_count, 1);
                for i in 1..3 {
                    let refused = timeout(LIMIT, r.refused(i)).await?;
                    assert_eq!(refused["kind"], "permit_rejected");
                    assert_eq!(refused["runEnded"], false);
                }
                let audit =
                    r.db.read_ai_audit_snapshot("default-project", None, None, None)?
                        .events;
                for kind in ["response.completed", "execution.succeeded"] {
                    assert_eq!(audit.iter().filter(|e| e.event_type == kind).count(), 1);
                }
                assert_eq!(
                    audit
                        .iter()
                        .filter(|e| e.event_type == "execution.failed"
                            && e.payload["error"]["message"] == "permit_rejected")
                        .count(),
                    2
                );
                r.partial(1).await;
                assert_eq!(
                    r.listener.into_std()?.accept().unwrap_err().kind(),
                    std::io::ErrorKind::WouldBlock
                );
            } else {
                if let Some(mut stream) = stream {
                    assert_eq!(
                        timeout(LIMIT, stream.read(&mut [0])).await??,
                        0,
                        "{actions}"
                    );
                }
                if at != "save" {
                    assert!(timeout(LIMIT, task).await??.is_err(), "{actions} {at}");
                }
                assert!(r.save_at(0).await.is_err(), "{actions} {at}");
                assert_eq!(r.rows(), 0, "{actions} {at}");
            }
            if let Some(shutdown) = shutdown {
                drop(r.db);
                r.worker.send("exited".into()).unwrap();
                timeout(LIMIT, shutdown).await??.unwrap();
            } else {
                r.worker.send("exited".into()).unwrap();
                assert_eq!(
                    recovered(&r.backend, &r.db, &r.owner, &r.id).await?,
                    "failed"
                );
            }
        }
    }
    Ok(())
}

#[tokio::test]
async fn stopped_terminal_failure_does_not_pin_workspace() -> anyhow::Result<()> {
    for (restored, late) in [(false, false), (true, false), (false, true)] {
        let r = start().await?;
        r.save().await;
        let state = &r.backend.state;
        let supervisor = &state.post_effect_dispatch;
        r.db.with_conn(|c| Ok(c.execute_batch("PRAGMA query_only=ON")?))?;
        let close = late.then(|| super::Supervisor::reserve(state, &r.owner).unwrap());
        supervisor.receipt(&r.owner);
        assert_eq!(
            supervisor.evidence(&r.owner),
            Some((true, usize::from(late)))
        );
        if restored {
            r.db.with_conn(|c| Ok(c.execute_batch("PRAGMA query_only=OFF")?))?;
        }
        assert!(crate::begin_workspace_lifecycle_transition_wire(
            state,
            grimodex_db::AdmissionKind::Restore
        )?
        .is_none());
        drop(close);
        let status = recovered(&r.backend, &r.db, &r.owner, &r.id).await?;
        assert_eq!(status, if restored { "failed" } else { "running" });
        let ticket = state
            .workspace_lifecycle
            .current_transition_ticket()?
            .unwrap();
        let _exclusive = state
            .ws
            .lifecycle_core()
            .physical_exclusive_for_ticket(&ticket)?;
        assert_eq!(
            supervisor
                .registry
                .abort_all_post_effect_runs(supervisor.epoch())
                .unwrap(),
            0
        );
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            state.profile_egress.wait_for_dispatches(),
        )
        .await?;
        if !restored {
            let path =
                std::path::Path::new(r.caller["workspaceId"].as_str().unwrap()).join("grimodex.db");
            let reopened = Database::new(&path)?;
            reopened.migrate()?;
            assert_eq!(
                reopened.with_conn(|c| Ok(c.query_row(
                    "SELECT status FROM post_effect_runs WHERE id=?",
                    [&r.id],
                    |row| row.get::<_, String>(0)
                )?))?,
                "failed"
            );
        }
    }
    Ok(())
}

#[tokio::test]
async fn settings_do_not_block_abort_or_a_waiting_assembly_failure() -> anyhow::Result<()> {
    let r = start_with(4).await?;
    let (first, mut stream) = r.in_flight().await;
    let failure = r.backend.record_post_effect_failure(
        r.owner.clone(),
        Some(key(2)),
        "assemble".into(),
        "assembly".into(),
    );
    tokio::pin!(failure);
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), &mut failure)
            .await
            .is_err()
    );
    change(&r, "settings")?;
    assert_eq!(r.refused(1).await["kind"], "permit_rejected");
    assert_eq!(
        kind(tokio::time::timeout(LIMIT, failure).await?.unwrap_err()),
        "permit_rejected"
    );
    assert_eq!(
        tokio::time::timeout(LIMIT, r.refused(3)).await?["kind"],
        "permit_rejected"
    );
    let aborted = r
        .backend
        .request_post_effect_run_abort(r.id.clone(), "default-project".into(), r.caller.clone())
        .await
        .unwrap();
    assert_eq!(aborted["changed"], true);
    assert_eq!(
        tokio::time::timeout(LIMIT, stream.read(&mut [0])).await??,
        0
    );
    assert_eq!(rejection_json(first.await?.unwrap_err())["runEnded"], true);
    r.worker.send("exited".into()).unwrap();
    assert_eq!(
        recovered(&r.backend, &r.db, &r.owner, &r.id).await?,
        "cancelled"
    );
    Ok(())
}

#[tokio::test]
async fn assembly_waits_without_blocking_the_next_send() -> anyhow::Result<()> {
    let r = start_with(4).await?;
    for (k, phase, message, reason) in [
        (key(7), "assemble", "assembly", "owner_invalid"),
        (key(2), "parse", "parse", "invalid_result"),
        (key(2), "assemble", " ", "invalid_result"),
    ] {
        let invalid = r.backend.record_post_effect_failure(
            r.owner.clone(),
            Some(k),
            phase.into(),
            message.into(),
        );
        assert_eq!(
            kind(tokio::time::timeout(LIMIT, invalid).await?.unwrap_err()),
            reason
        );
    }
    let failure = r.backend.record_post_effect_failure(
        r.owner.clone(),
        Some(key(2)),
        "assemble".into(),
        "assembly".into(),
    );
    tokio::pin!(failure);
    let first = r.in_flight().await;
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), &mut failure)
            .await
            .is_err()
    );
    let second = r.open(key(1)).await;
    tokio::time::timeout(std::time::Duration::from_secs(5), failure)
        .await?
        .unwrap();
    let last = r.open(key(3)).await;
    for (i, (task, stream)) in [(0, first), (1, second), (3, last)] {
        reply(stream).await;
        task.await?.unwrap();
        assert_eq!(r.save_at(i).await.unwrap().saved_count, 1);
    }
    r.partial(3).await;
    r.worker.send("exited".into()).unwrap();
    recovered(&r.backend, &r.db, &r.owner, &r.id).await?;
    Ok(())
}

#[tokio::test]
async fn assembly_wait_ends_on_abort_stop_finish_or_exit() -> anyhow::Result<()> {
    for cause in ["abort", "stop", "finish", "worker"] {
        let r = start_with(3).await?;
        let failure = r.backend.record_post_effect_failure(
            r.owner.clone(),
            Some(key(2)),
            "assemble".into(),
            "assembly".into(),
        );
        tokio::pin!(failure);
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(100), &mut failure)
                .await
                .is_err()
        );
        match cause {
            "abort" => {
                r.backend
                    .request_post_effect_run_abort(
                        r.id.clone(),
                        "default-project".into(),
                        r.caller.clone(),
                    )
                    .await
                    .unwrap();
            }
            "stop" => {
                crate::request_profile_egress_stop(&r.backend.state);
            }
            "finish" => {
                assert!(r
                    .backend
                    .finish_post_effect_run(r.owner.clone(), None)
                    .await
                    .is_err());
            }
            _ => r.backend.state.post_effect_dispatch.receipt(&r.owner),
        }
        assert!(
            tokio::time::timeout(std::time::Duration::from_secs(5), failure)
                .await?
                .is_err()
        );
        r.worker.send("exited".into()).unwrap();
        recovered(&r.backend, &r.db, &r.owner, &r.id).await?;
    }
    Ok(())
}

#[test]
fn caller_requires_explicit_workspace_and_safe_integers() {
    let mut caller =
        json!({"profileId":"p", "callerId":"c", "sessionId":"s", "senderId":1, "callerEpoch":0});
    assert!(super::wire::identity(caller.clone()).is_err());
    caller["workspaceId"] = Value::Null;
    assert!(super::wire::identity(caller.clone()).is_ok());
    for invalid in [json!(-1), json!(0.5), json!(1_u64 << 53)] {
        for field in ["senderId", "callerEpoch"] {
            let mut bad = caller.clone();
            bad[field] = invalid.clone();
            assert!(super::wire::identity(bad).is_err());
        }
    }
}

#[tokio::test]
async fn owner_and_caller_mismatch_do_not_consume_authority() -> anyhow::Result<()> {
    let r = start().await?;
    let mut other = r.caller.clone();
    other["senderId"] = json!(2);
    for (owner, caller) in [("unknown", r.caller.clone()), (&*r.owner, other.clone())] {
        let err = r
            .backend
            .send_post_effect_scene(
                owner.into(),
                r.key.clone(),
                Some(r.request.clone()),
                caller,
                None,
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(kind(err), "owner_invalid");
    }
    assert_eq!(
        kind(
            r.backend
                .request_post_effect_run_abort(r.id.clone(), "default-project".into(), other)
                .await
                .unwrap_err()
        ),
        "owner_invalid"
    );
    assert!(r
        .db
        .read_ai_audit_snapshot("default-project", None, None, None)?
        .events
        .is_empty());
    r.worker.send("exited".into()).unwrap();
    assert_eq!(
        recovered(&r.backend, &r.db, &r.owner, &r.id).await?,
        "failed"
    );
    Ok(())
}

#[tokio::test]
async fn result_methods_reject_unknown_dispatch_owner() -> anyhow::Result<()> {
    let r = start().await?;
    let owner = "unregistered";
    for error in [
        r.backend
            .send_post_effect_scene(
                owner.into(),
                r.key.clone(),
                Some(r.request.clone()),
                r.caller.clone(),
                None,
                None,
            )
            .await
            .unwrap_err(),
        r.backend
            .save_post_effect_dispatch_scene_result(
                owner.into(),
                r.key.clone(),
                json!({"effectType":"review","live":false,"data":{"findings":[]}}),
            )
            .await
            .unwrap_err(),
        r.backend
            .record_post_effect_failure(owner.into(), None, "worker".into(), "failed".into())
            .await
            .unwrap_err(),
    ] {
        assert!(!error.reason.contains(owner));
        assert_eq!(kind(error), "owner_invalid");
    }
    assert!(r
        .db
        .read_ai_audit_snapshot("default-project", None, None, None)?
        .events
        .is_empty());
    r.worker.send("exited".into()).unwrap();
    assert_eq!(
        recovered(&r.backend, &r.db, &r.owner, &r.id).await?,
        "failed"
    );
    Ok(())
}

#[tokio::test]
async fn missing_result_and_finish_need_both_exit_and_close() -> anyhow::Result<()> {
    let r = start().await?;
    let (task, mut stream) = r.in_flight().await;
    task.abort(); // JS が待たなくなっても Native が送信と記録を所有する。
    assert!(task.await.unwrap_err().is_cancelled());
    assert_eq!(
        r.backend
            .state
            .ws
            .lifecycle_core()
            .workspace_participant_count()?,
        1
    );
    assert_eq!(
        r.db.read_ai_audit_snapshot("default-project", None, None, None)?
            .events
            .len(),
        3
    );
    r.worker.send("exited".into()).unwrap();
    assert_eq!(
        tokio::time::timeout(std::time::Duration::from_secs(5), stream.read(&mut [0])).await??,
        0
    );
    assert_eq!(
        recovered(&r.backend, &r.db, &r.owner, &r.id).await?,
        "failed"
    );
    let events =
        r.db.read_ai_audit_snapshot("default-project", None, None, None)?
            .events;
    assert_eq!(events.len(), 4);
    assert_eq!(events[3].event_type, "execution.cancelled");
    assert_eq!(
        events[3].payload["phase"],
        "cancelled_after_dispatch_outcome_unknown"
    );
    Ok(())
}

#[tokio::test]
async fn stop_epoch_rejects_late_results_and_retains_lease_until_exit() -> anyhow::Result<()> {
    let r = start().await?;
    let (task, mut stream) = r.in_flight().await;
    let state = &r.backend.state;
    crate::request_profile_egress_stop(state);
    assert_eq!(
        tokio::time::timeout(std::time::Duration::from_secs(5), stream.read(&mut [0])).await??,
        0
    );
    assert_eq!(kind(task.await?.unwrap_err()), "cancelled");
    assert!(r
        .backend
        .save_post_effect_dispatch_scene_result(
            r.owner.clone(),
            r.key,
            json!({"effectType":"review","live":false,"data":{"findings":[{"title":"late"}]}})
        )
        .await
        .is_err());
    wait_for_evidence(&r.backend, &r.owner, Some((false, 0))).await;
    assert_eq!(state.ws.lifecycle_core().workspace_participant_count()?, 1);
    r.worker.send("exited".into()).unwrap();
    assert_eq!(
        recovered(&r.backend, &r.db, &r.owner, &r.id).await?,
        "failed"
    );
    assert_eq!(
        r.db.with_conn(|conn| Ok(conn.query_row(
            "SELECT count(*) FROM post_effect_annotations",
            [],
            |row| row.get::<_, i64>(0)
        )?))?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn stop_epoch_precedes_the_registry_notification() -> anyhow::Result<()> {
    let r = start().await?;
    let (task, mut stream) = r.in_flight().await;
    // stop が epoch を進めた直後、registry が通知する前に答えが揃う。
    r.backend.state.post_effect_dispatch.advance_epoch();
    let body = r#"{"choices":[{"message":{"content":"late"}}]}"#;
    stream
        .write_all(
            format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .as_bytes(),
        )
        .await?;
    assert_eq!(kind(task.await?.unwrap_err()), "cancelled");
    let events =
        r.db.read_ai_audit_snapshot("default-project", None, None, None)?
            .events;
    assert_eq!(events.len(), 4);
    assert_eq!(
        events[3].payload["phase"],
        "cancelled_after_dispatch_outcome_unknown"
    );
    r.worker.send("exited".into()).unwrap();
    assert_eq!(
        recovered(&r.backend, &r.db, &r.owner, &r.id).await?,
        "failed"
    );
    Ok(())
}

#[tokio::test]
async fn workspace_switch_waits_for_terminal_and_worker_before_exclusive() -> anyhow::Result<()> {
    let r = start().await?;
    let (task, mut stream) = r.in_flight().await;
    let state = &r.backend.state;
    assert!(crate::begin_workspace_lifecycle_transition_wire(
        state,
        grimodex_db::AdmissionKind::Restore
    )?
    .is_none());
    let core = state.ws.lifecycle_core();
    let ticket = state
        .workspace_lifecycle
        .current_transition_ticket()?
        .unwrap();
    assert!(matches!(
        core.physical_exclusive_for_ticket(&ticket),
        Err(grimodex_db::LifecycleError::ActiveOperations)
    ));
    assert_eq!(
        tokio::time::timeout(std::time::Duration::from_secs(5), stream.read(&mut [0])).await??,
        0
    );
    assert_eq!(kind(task.await?.unwrap_err()), "cancelled");
    assert_eq!(core.workspace_participant_count()?, 1);
    let events =
        r.db.read_ai_audit_snapshot("default-project", None, None, None)?
            .events;
    assert_eq!(events.len(), 4);
    assert_eq!(
        events[3].payload["phase"],
        "cancelled_after_dispatch_outcome_unknown"
    );
    r.worker.send("exited".into()).unwrap();
    assert_eq!(
        recovered(&r.backend, &r.db, &r.owner, &r.id).await?,
        "failed"
    );
    assert_eq!(core.workspace_participant_count()?, 0);
    let _exclusive = core.physical_exclusive_for_ticket(&ticket)?;
    Ok(())
}

#[tokio::test]
async fn transport_guard_counts_panics_and_drops_once() -> anyhow::Result<()> {
    let r = start().await?;
    let state = &r.backend.state;
    let first = super::Supervisor::reserve(state, &r.owner).unwrap();
    let second = super::Supervisor::reserve(state, &r.owner).unwrap();
    assert_eq!(
        state.post_effect_dispatch.evidence(&r.owner),
        Some((false, 2))
    );
    assert!(tokio::spawn(async move {
        let _guard = first;
        panic!("test");
    })
    .await
    .unwrap_err()
    .is_panic());
    wait_for_evidence(&r.backend, &r.owner, Some((false, 1))).await;
    drop(second);
    wait_for_evidence(&r.backend, &r.owner, Some((false, 0))).await;
    r.worker.send("exited".into()).unwrap();
    assert_eq!(
        recovered(&r.backend, &r.db, &r.owner, &r.id).await?,
        "failed"
    );
    Ok(())
}

#[tokio::test]
async fn stale_stop_cannot_reopen_admission() -> anyhow::Result<()> {
    let r = start().await?;
    let state = &r.backend.state;
    let (_, old) = state.post_effect_dispatch.stop(state);
    let (_, current) = state.post_effect_dispatch.stop(state);
    state.post_effect_dispatch.clear(state, current);
    assert!(state.post_effect_abort.abort_all_pending());
    r.worker.send("exited".into()).unwrap();
    recovered(&r.backend, &r.db, &r.owner, &r.id).await?;
    state.post_effect_dispatch.clear(state, old);
    assert!(state.post_effect_abort.abort_all_pending());
    state.post_effect_dispatch.clear(state, current);
    assert!(!state.post_effect_abort.abort_all_pending());
    Ok(())
}

#[tokio::test]
async fn premature_finish_retains_owner_and_cannot_turn_into_success() -> anyhow::Result<()> {
    let r = start().await?;
    let (task, mut stream) = r.in_flight().await;
    let err = r
        .backend
        .finish_post_effect_run(r.owner.clone(), None)
        .await
        .unwrap_err();
    assert_eq!(kind(err), "state_changed");
    r.worker.send("exited".into()).unwrap();
    assert_eq!(
        tokio::time::timeout(std::time::Duration::from_secs(5), stream.read(&mut [0])).await??,
        0
    );
    assert!(task.await?.is_err());
    assert_eq!(
        recovered(&r.backend, &r.db, &r.owner, &r.id).await?,
        "failed"
    );
    Ok(())
}

#[tokio::test]
async fn premature_finish_cannot_complete_with_a_late_save() -> anyhow::Result<()> {
    let r = start().await?;
    r.send().await;
    let err = r
        .backend
        .finish_post_effect_run(r.owner.clone(), None)
        .await
        .unwrap_err();
    assert_eq!(kind(err), "state_changed");
    let late = r
        .backend
        .save_post_effect_dispatch_scene_result(
            r.owner.clone(),
            r.key.clone(),
            json!({"effectType":"review","live":false,"data":{"findings":[]}}),
        )
        .await;
    assert_eq!(late.err().map(kind), Some(json!("state_changed")));
    r.worker.send("exited".into()).unwrap();
    assert_eq!(
        recovered(&r.backend, &r.db, &r.owner, &r.id).await?,
        "failed"
    );
    Ok(())
}

#[tokio::test]
async fn finish_retry_after_delayed_close_preserves_completed_hash() -> anyhow::Result<()> {
    let r = start().await?;
    r.save().await;
    let close = super::Supervisor::reserve(&r.backend.state, &r.owner).unwrap();
    let err = r
        .backend
        .finish_post_effect_run(r.owner.clone(), None)
        .await
        .unwrap_err();
    assert_eq!(kind(err), "state_changed");
    drop(close);
    wait_for_evidence(&r.backend, &r.owner, Some((false, 0))).await;
    let done = r
        .backend
        .finish_post_effect_run(r.owner.clone(), None)
        .await
        .unwrap();
    assert_eq!(done["status"], "completed");
    r.worker.send("exited".into()).unwrap();
    assert_eq!(
        recovered(&r.backend, &r.db, &r.owner, &r.id).await?,
        "completed"
    );
    let hash = r.db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT input_hash FROM post_effect_runs WHERE id=?",
            [&r.id],
            |row| row.get::<_, Option<String>>(0),
        )?)
    })?;
    assert_eq!(hash.as_deref(), Some("hash"));
    Ok(())
}

#[tokio::test]
async fn finish_retry_on_last_close_after_worker_exit_completes_saved_run() -> anyhow::Result<()> {
    let r = start().await?;
    r.save().await;
    let close = super::Supervisor::reserve(&r.backend.state, &r.owner).unwrap();
    let err = r
        .backend
        .finish_post_effect_run(r.owner.clone(), None)
        .await
        .unwrap_err();
    assert_eq!(kind(err), "state_changed");
    r.worker.send("exited".into()).unwrap();
    wait_for_evidence(&r.backend, &r.owner, Some((true, 1))).await;
    drop(close);
    assert_eq!(
        recovered(&r.backend, &r.db, &r.owner, &r.id).await?,
        "completed"
    );
    Ok(())
}

#[tokio::test]
async fn finish_retry_releases_owner_after_two_terminal_write_errors() -> anyhow::Result<()> {
    let r = start().await?;
    r.save().await;
    let state = &r.backend.state;
    let supervisor = &state.post_effect_dispatch;
    // 最後の receipt の同期処理が再試行を終えるまで書込みを拒否する。
    r.db.with_conn(|conn| Ok(conn.execute_batch("PRAGMA query_only=ON")?))?;
    supervisor.receipt(&r.owner);
    r.db.with_conn(|conn| Ok(conn.execute_batch("PRAGMA query_only=OFF")?))?;
    assert_eq!(
        state
            .events
            .pending_for_test()
            .iter()
            .filter(|(channel, _)| channel == "post_effect:error")
            .count(),
        2
    );
    assert_eq!(supervisor.evidence(&r.owner), Some((true, 0)));
    let done = r
        .backend
        .finish_post_effect_run(r.owner.clone(), None)
        .await
        .unwrap();
    assert_eq!(done["status"], "failed");
    assert_eq!(supervisor.evidence(&r.owner), None);
    assert_eq!(state.ws.lifecycle_core().workspace_participant_count()?, 0);
    Ok(())
}

#[tokio::test]
async fn normal_finish_and_missing_finish_are_distinct_after_save() -> anyhow::Result<()> {
    for finish in [true, false] {
        let r = start().await?;
        r.save().await;
        if finish {
            let done = r
                .backend
                .finish_post_effect_run(r.owner.clone(), None)
                .await
                .unwrap();
            assert_eq!(done["status"], "completed");
            assert_eq!(done["annotationCount"], 0);
        }
        r.worker.send("exited".into()).unwrap();
        assert_eq!(
            recovered(&r.backend, &r.db, &r.owner, &r.id).await?,
            if finish { "completed" } else { "failed" }
        );
    }
    Ok(())
}

#[tokio::test]
async fn keyless_validate_failure_is_sticky_and_reclaimed() -> anyhow::Result<()> {
    let r = start().await?;
    r.save().await;
    r.backend.state.post_effect_abort.clear(&r.id);
    let err = r
        .backend
        .record_post_effect_failure(
            r.owner.clone(),
            None,
            "worker".into(),
            "worker failure".into(),
        )
        .await
        .unwrap_err();
    assert_eq!(kind(err), "owner_invalid");
    r.backend
        .state
        .post_effect_abort
        .bind_database(&r.id, r.db.clone());
    assert!(r
        .backend
        .finish_post_effect_run(r.owner.clone(), None)
        .await
        .is_err());
    r.worker.send("exited".into()).unwrap();
    assert_eq!(
        recovered(&r.backend, &r.db, &r.owner, &r.id).await?,
        "failed"
    );
    let reason = r.db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT error_message FROM post_effect_runs WHERE id=?",
            [&r.id],
            |row| row.get::<_, String>(0),
        )?)
    })?;
    assert_eq!(reason, "owner_invalid");
    Ok(())
}
