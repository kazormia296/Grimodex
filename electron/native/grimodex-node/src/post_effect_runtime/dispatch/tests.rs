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
    let args = json!({"project_id":"default-project", "effect_type":"review", "scope_type":"project",
        "model":"test", "prompt_version":"v1", "input_hash":"hash", "scene_text":"scene",
        "codex_payload_json":"[]", "system_prompt":"review"});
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
        let backend = Backend {
            state: self.backend.state.clone(),
        };
        let (owner, key, request, caller) = (
            self.owner.clone(),
            self.key.clone(),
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
        assert_eq!(
            self.backend
                .state
                .post_effect_dispatch
                .evidence(&self.owner),
            Some((false, 1))
        );
        (task, stream)
    }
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
