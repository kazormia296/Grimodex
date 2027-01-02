use super::super::*;
use serde_json::json;
use tokio::sync::oneshot;

struct Run {
    backend: Backend,
    db: PinnedWorkspaceDb,
    caller: Value,
    owner: String,
    id: String,
    key: Value,
    envelope: Value,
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
    let settings = grimodex_ai::AiSettings {
        provider: grimodex_ai::AiProvider::Ollama,
        ollama_endpoint: "http://127.0.0.1:1".into(),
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
    let body = grimodex_ai::prepare_post_effect_request(&settings, "review", None, "scene")?.body;
    let envelope = json!({"route":ready["route"], "materialRef":plan["materialRef"], "bodyUtf8":body.to_string()});
    Ok(Run {
        backend,
        db,
        caller,
        owner: ready["owner"].as_str().unwrap().into(),
        id: ready["runId"].as_str().unwrap().into(),
        key: plan["key"].clone(),
        envelope,
        worker,
    })
}

impl Run {
    async fn save(&self) {
        let (auth, close) = self.consume().await;
        close.send("closed".into()).unwrap();
        wait_for_evidence(&self.backend, &self.owner, Some((false, 0))).await;
        self.save_result(auth).await;
    }

    async fn record_result(&self, auth: String) {
        let result = self
            .backend
            .record_post_effect_dispatch_result(
                self.owner.clone(),
                self.key.clone(),
                auth,
                json!({"kind":"success", "rawResponse":"{}", "detectedModel":"test"}),
            )
            .await
            .unwrap();
        assert_eq!(result["responseAudited"], true);
    }

    async fn save_result(&self, auth: String) {
        self.record_result(auth).await;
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

    async fn consume(&self) -> (String, oneshot::Sender<String>) {
        let issued = self
            .backend
            .confirm_dispatch(
                self.owner.clone(),
                self.key.clone(),
                Some(self.envelope.clone()),
                self.caller.clone(),
                json!({"kind":"issue"}),
                None::<oneshot::Receiver<String>>,
            )
            .await
            .unwrap();
        let auth = issued["authorization"].as_str().unwrap().to_string();
        let (close, receipt) = oneshot::channel();
        let result = self
            .backend
            .confirm_dispatch(
                self.owner.clone(),
                self.key.clone(),
                Some(self.envelope.clone()),
                self.caller.clone(),
                json!({"kind":"consume", "authorization":auth}),
                Some(receipt),
            )
            .await
            .unwrap();
        assert_eq!(result["kind"], "dispatch_now");
        (auth, close)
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
            .confirm_dispatch(
                owner.into(),
                r.key.clone(),
                Some(r.envelope.clone()),
                caller,
                json!({"kind":"issue"}),
                None::<oneshot::Receiver<String>>,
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
            .record_post_effect_dispatch_result(
                owner.into(),
                r.key.clone(),
                "authorization".into(),
                json!({"kind":"success", "rawResponse":"{}", "detectedModel":"test"}),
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
    let (_, close) = r.consume().await;
    r.worker.send("exited".into()).unwrap();
    wait_for_evidence(&r.backend, &r.owner, Some((true, 1))).await;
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
    close.send("closed".into()).unwrap();
    assert_eq!(
        recovered(&r.backend, &r.db, &r.owner, &r.id).await?,
        "failed"
    );
    let events =
        r.db.read_ai_audit_snapshot("default-project", None, None, None)?
            .events;
    assert_eq!(events.len(), 4);
    assert_eq!(events[3].event_type, "execution.cancelled");
    Ok(())
}

#[tokio::test]
async fn stop_epoch_rejects_late_results_and_retains_lease_until_exit() -> anyhow::Result<()> {
    let r = start().await?;
    let (auth, close) = r.consume().await;
    let state = &r.backend.state;
    crate::request_profile_egress_stop(state);
    let err = r
        .backend
        .record_post_effect_dispatch_result(
            r.owner.clone(),
            r.key.clone(),
            auth,
            json!({"kind":"success","rawResponse":"{}","detectedModel":"test"}),
        )
        .await
        .unwrap_err();
    assert_eq!(kind(err), "owner_invalid");
    assert!(r
        .backend
        .save_post_effect_dispatch_scene_result(
            r.owner.clone(),
            r.key,
            json!({"effectType":"review","live":false,"data":{"findings":[{"title":"late"}]}})
        )
        .await
        .is_err());
    close.send("closed".into()).unwrap();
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
    let (_, close) = r.consume().await;
    let err = r
        .backend
        .finish_post_effect_run(r.owner.clone(), None)
        .await
        .unwrap_err();
    assert_eq!(kind(err), "state_changed");
    close.send("closed".into()).unwrap();
    wait_for_evidence(&r.backend, &r.owner, Some((false, 0))).await;
    r.worker.send("exited".into()).unwrap();
    assert_eq!(
        recovered(&r.backend, &r.db, &r.owner, &r.id).await?,
        "failed"
    );
    Ok(())
}

#[tokio::test]
async fn premature_finish_cannot_complete_with_a_late_save() -> anyhow::Result<()> {
    let r = start().await?;
    let (auth, close) = r.consume().await;
    r.record_result(auth).await;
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
    close.send("closed".into()).unwrap();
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
    let (auth, close) = r.consume().await;
    r.save_result(auth).await;
    let err = r
        .backend
        .finish_post_effect_run(r.owner.clone(), None)
        .await
        .unwrap_err();
    assert_eq!(kind(err), "state_changed");
    close.send("closed".into()).unwrap();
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
    let (auth, close) = r.consume().await;
    r.save_result(auth).await;
    let err = r
        .backend
        .finish_post_effect_run(r.owner.clone(), None)
        .await
        .unwrap_err();
    assert_eq!(kind(err), "state_changed");
    r.worker.send("exited".into()).unwrap();
    wait_for_evidence(&r.backend, &r.owner, Some((true, 1))).await;
    close.send("closed".into()).unwrap();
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
    supervisor.receipt(&r.owner, true);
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
