use super::*;

impl Fixture {
    async fn dispatched() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let f = Self::new(
            &format!("http://{}", listener.local_addr().unwrap()),
            |_| true,
        );
        f.send_to(listener).await;
        f
    }

    async fn send_to(&self, listener: TcpListener) {
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(&socket);
            let mut len = 0;
            for line in reader.by_ref().lines() {
                let line = line.unwrap().to_ascii_lowercase();
                if line.is_empty() {
                    break;
                }
                if let Some(n) = line.strip_prefix("content-length: ") {
                    len = n.parse().unwrap();
                }
            }
            reader.read_exact(&mut vec![0; len]).unwrap();
            let reply = r#"{"choices":[{"message":{"content":"raw"}}]}"#;
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                reply.len()
            )
            .unwrap();
        });
        self.send().await.unwrap();
        server.join().unwrap();
    }

    fn audit(&self) -> Result<(), PostEffectReject> {
        self.registry.append_scene_audit(
            &self.runtime,
            &self.owner,
            SCENE,
            "raw",
            Some("model"),
            None,
        )
    }

    fn save(&self) -> Result<crate::send::SavedScene, PostEffectReject> {
        self.registry.save_scene_result(
            &self.runtime,
            &self.owner,
            SCENE,
            json!({"findings":[{"title":"指摘","found_text":"本文"}]}),
        )
    }

    fn fail(&self, kind: &str, message: &str) -> Result<(), PostEffectReject> {
        self.registry
            .finish_failure(&self.runtime, &self.owner, Some(SCENE), kind, message)
    }

    fn count(&self) -> i64 {
        self.runtime
            .db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT count(*) FROM post_effect_annotations WHERE run_id='run'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .unwrap()
    }
}

#[tokio::test]
async fn only_success_audit_admits_one_save_even_after_individual_abort() {
    let f = Fixture::dispatched().await;
    assert!(f.save().is_err());
    abort_post_effect_run(&f.runtime, "run", PROJECT).unwrap();
    f.audit().unwrap();
    assert!(f.audit().is_err());
    let events = f
        .runtime
        .db
        .read_ai_audit_snapshot(PROJECT, None, None, None)
        .unwrap()
        .events;
    assert_eq!(
        events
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
    assert!(events
        .iter()
        .all(|e| e.execution_id == events[0].execution_id));
    assert_eq!(events[3].payload["raw_response"], "raw");
    assert_eq!(events[3].payload["detected_model"], "model");
    assert!(events[1].payload["request"]["body"].is_string());
    let saved = f.save().unwrap();
    assert_eq!(saved.saved_count, 1);
    assert!(!saved.filtered);
    assert!(f.save().is_err());
    assert_eq!(f.count(), 1);
}

async fn dispatch_effect(effect: &str) -> Fixture {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let runtime = detail_runtime();
    runtime
        .db
        .with_conn(|conn| {
            conn.execute(
                "UPDATE post_effect_runs SET effect_type=? WHERE id='pair'",
                [effect],
            )?;
            Ok(())
        })
        .unwrap();
    let registry = SendRegistry::default();
    let mut input = multi_args(SCENE);
    input.effect_type = effect.into();
    input.scenes[0].codex_payload_json = if effect == "impact_review" {
        IMPACT_DIFF
    } else {
        CODEX_PAIR
    }
    .into();
    let settings = AiSettings {
        provider: AiProvider::Ollama,
        ollama_endpoint: format!("http://{}", listener.local_addr().unwrap()),
        model: "audit-model".into(),
        ..Default::default()
    };
    let owner = registry
        .prepare(&runtime, "pair", input, settings.clone(), |_| true)
        .unwrap();
    let args = json!({"callerIdentity":{}, "messages":[{"role":"system","content":"timeline"},{"role":"user","content":"本文"}]});
    let f = Fixture {
        runtime,
        registry,
        owner,
        args,
        settings,
    };
    if effect == "consistency" {
        consistency_sql(&f.runtime.db, HIDE_X);
    }
    f.send_to(listener).await;
    f.audit().unwrap();
    f
}

#[tokio::test]
async fn typed_rows_reach_the_existing_scene_writers() {
    for (effect, parsed) in [
        (
            "meta_structure",
            json!({"lenses":[{"lens_type":"pacing","finding":"ok"}]}),
        ),
        (
            "timeline_consistency",
            json!({"findings":[{"title":"順序"}]}),
        ),
        (
            "typo_detection",
            json!({"issues":[{"found_text":"本文","suggestion":"文"}]}),
        ),
        (
            "intra_scene_consistency",
            json!({"pairs":[{"a":{"found_text":"本"},"b":{"found_text":"文"}}]}),
        ),
        (
            "impact_review",
            json!({"judgments":[{"found_text":"本文","contradiction_score":0.5}]}),
        ),
    ] {
        let f = dispatch_effect(effect).await;
        let saved = f
            .registry
            .save_scene_result(&f.runtime, &f.owner, SCENE, parsed)
            .unwrap();
        assert_eq!(saved.saved_count, 1, "{effect}");
        assert!(!saved.filtered);
    }
}

#[tokio::test]
async fn consistency_uses_only_the_material_actually_dispatched() {
    let f = dispatch_effect("consistency").await;
    consistency_sql(
        &f.runtime.db,
        "UPDATE codex_entries SET context_mode='hidden' WHERE id='y'",
    );
    let saved = f
        .registry
        .save_scene_result(
            &f.runtime,
            &f.owner,
            SCENE,
            json!({"violations":[
                {"entry_id":"x", "found_text":"本文"}, {"entry_id":"y", "found_text":"本文"}
            ]}),
        )
        .unwrap();
    assert!(saved.filtered);
    assert_eq!(saved.saved_count, 1);
    assert_eq!(f.events()[1].1["request"]["codex_content"], ONLY_Y);
}

#[tokio::test]
async fn pending_or_failed_transport_cannot_claim_success() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let f = Fixture::new(
        &format!("http://{}", listener.local_addr().unwrap()),
        |_| true,
    );
    let mut send = std::pin::pin!(f.send());
    std::future::poll_fn(|cx| {
        assert!(send.as_mut().poll(cx).is_pending());
        std::task::Poll::Ready(())
    })
    .await;
    assert!(f.audit().is_err());
    assert!(f.save().is_err());
    drop(listener);
    assert_eq!(send.await.unwrap_err().kind(), "provider_failed");
    assert!(f.audit().is_err());
    assert!(f.save().is_err());
    f.registry
        .append_scene_audit(&f.runtime, &f.owner, SCENE, "", None, Some("failed"))
        .unwrap();
    assert_eq!(f.events()[3].0, "execution.failed");
}

#[tokio::test]
async fn failed_append_blocks_save_and_replay() {
    let f = Fixture::dispatched().await;
    consistency_sql(&f.runtime.db, "PRAGMA query_only=ON");
    assert_eq!(f.audit().unwrap_err().kind(), "audit_rejected");
    consistency_sql(&f.runtime.db, "PRAGMA query_only=OFF");
    assert!(f.audit().is_err());
    assert!(f.save().is_err());
    assert_eq!(f.count(), 0);
    assert_eq!(f.events().len(), 3);
}

#[tokio::test]
async fn failure_text_is_only_in_failed_error_and_never_admits_save() {
    let f = Fixture::dispatched().await;
    f.registry
        .append_scene_audit(
            &f.runtime,
            &f.owner,
            SCENE,
            "",
            None,
            Some("provider failure"),
        )
        .unwrap();
    let mut events = f.events();
    assert_eq!(events.len(), 4);
    assert_eq!(events[3].0, "execution.failed");
    assert_eq!(events[3].1["error"]["message"].take(), "provider failure");
    assert!(!json!(events).to_string().contains("provider failure"));
    assert!(f.save().is_err());
    assert!(f.audit().is_err());
}

#[tokio::test]
async fn owner_workspace_scene_and_terminal_are_checked_before_writes() {
    let mut f = Fixture::dispatched().await;
    let owner = std::mem::take(&mut f.owner);
    for expected in ["absent", "different", "terminal", "released"] {
        match expected {
            "different" => f.owner = "other".into(),
            "terminal" => {
                f.owner = owner.clone();
                assert!(f
                    .registry
                    .append_scene_audit(
                        &current_schema_runtime(),
                        &owner,
                        SCENE,
                        "raw",
                        Some("model"),
                        None
                    )
                    .is_err());
                assert!(f
                    .registry
                    .finish_failure(&f.runtime, &owner, Some("other"), "worker", "error")
                    .is_err());
                consistency_sql(
                    &f.runtime.db,
                    "UPDATE post_effect_runs SET status='failed' WHERE id='run'",
                );
            }
            "released" => f.registry.release(&owner).unwrap(),
            _ => {}
        }
        assert_eq!(f.audit().unwrap_err().kind(), "owner_invalid");
        assert_eq!(f.save().unwrap_err().kind(), "owner_invalid");
        assert_eq!(
            f.fail("worker", "error").unwrap_err().kind(),
            "owner_invalid"
        );
    }
    assert_eq!(f.events().len(), 3);
    assert_eq!(f.count(), 0);
}

#[test]
fn missing_run_invalidates_result_owner_before_registry_release() {
    let f = Fixture::new("http://127.0.0.1:1", |_| true);
    consistency_sql(&f.runtime.db, "DELETE FROM post_effect_runs WHERE id='run'");
    assert_eq!(f.audit().unwrap_err().kind(), "owner_invalid");
    assert_eq!(f.save().unwrap_err().kind(), "owner_invalid");
    assert_eq!(
        f.fail("worker", "error").unwrap_err().kind(),
        "owner_invalid"
    );
    assert!(f.events().is_empty());
    assert_eq!(f.count(), 0);
}

#[tokio::test]
async fn invalid_rows_and_parse_or_save_failures_preserve_ai_success() {
    for kind in ["parse", "save"] {
        let f = Fixture::dispatched().await;
        f.audit().unwrap();
        if kind == "save" {
            for parsed in [
                json!({"issues":[]}),
                json!({"findings":[1]}),
                json!({"findings":[{"title":1}]}),
            ] {
                assert!(f
                    .registry
                    .save_scene_result(&f.runtime, &f.owner, SCENE, parsed)
                    .is_err());
            }
        }
        f.fail(kind, "invalid result").unwrap();
        assert!(f.fail(kind, "again").is_err());
        assert!(f.save().is_err());
        assert_eq!(f.events().len(), 5);
        assert_eq!(f.events()[4].0, "execution.succeeded");
    }
}

#[test]
fn worker_failure_validates_message_kind_and_permit() {
    let f = Fixture::new("http://127.0.0.1:1", |_| true);
    assert!(f.fail("unknown", "message").is_err());
    for message in ["  ", "\0", &f.owner] {
        assert!(f.fail("worker", message).is_err());
    }
    assert!(f.events().is_empty());
    f.registry
        .finish_failure(&f.runtime, &f.owner, None, "worker", "worker failed")
        .unwrap();
    let events = f.events();
    assert_eq!(events[0].0, "execution.started");
    assert_eq!(events[1].0, "execution.failed");
    assert_eq!(events[1].1["error"]["message"], "worker failed");
    let denied = Fixture::new("http://127.0.0.1:1", |_| false);
    assert!(denied.fail("worker", "error").is_err());
    assert!(denied.events().is_empty());
}

#[tokio::test]
async fn worker_audit_error_also_closes_an_unsent_scene() {
    let f = Fixture::new("http://127.0.0.1:1", |_| true);
    consistency_sql(&f.runtime.db, "PRAGMA query_only=ON");
    assert_eq!(
        f.fail("worker", "failed").unwrap_err().kind(),
        "audit_rejected"
    );
    consistency_sql(&f.runtime.db, "PRAGMA query_only=OFF");
    assert_eq!(f.send().await.unwrap_err().kind(), "owner_invalid");
    assert!(f.events().is_empty());
}

#[tokio::test]
async fn worker_failure_closes_dispatched_execution_and_sanitizes_message() {
    let f = Fixture::dispatched().await;
    f.fail(
        "worker",
        "failed at https://example.invalid/path?key=fixture-secret",
    )
    .unwrap();
    let events = f
        .runtime
        .db
        .read_ai_audit_snapshot(PROJECT, None, None, None)
        .unwrap()
        .events;
    assert_eq!(events.len(), 4);
    assert_eq!(events[3].event_type, "execution.failed");
    assert_eq!(events[3].execution_id, events[0].execution_id);
    assert_eq!(events[3].payload["captureState"], "redacted");
    assert_eq!(events[3].payload["redactions"][0]["path"], "error.message");
    assert!(!json!(events).to_string().contains("fixture-secret"));
    assert!(f.audit().is_err());
    assert!(f.save().is_err());
}

#[tokio::test]
async fn concurrent_saves_commit_only_once() {
    let f = Fixture::dispatched().await;
    f.audit().unwrap();
    std::thread::scope(|scope| {
        let first = scope.spawn(|| f.save());
        let second = f.save();
        assert_ne!(first.join().unwrap().is_ok(), second.is_ok());
    });
    assert_eq!(f.count(), 1);
}

#[tokio::test]
async fn row_commit_survives_later_database_failure_but_cannot_repeat() {
    let f = Fixture::dispatched().await;
    f.audit().unwrap();
    consistency_sql(&f.runtime.db, "CREATE TEMP TRIGGER reject_second BEFORE INSERT ON post_effect_annotations WHEN NEW.content='second' BEGIN SELECT RAISE(FAIL,'second'); END;");
    let error = f
        .registry
        .save_scene_result(
            &f.runtime,
            &f.owner,
            SCENE,
            json!({"findings":[{"title":"first"},{"title":"second"}]}),
        )
        .unwrap_err();
    assert_eq!(error.kind(), "database");
    assert_eq!(f.count(), 1);
    assert!(f.save().is_err());
    f.fail("save", "write failed").unwrap();
    assert_eq!(f.events()[4].0, "execution.succeeded");
}
