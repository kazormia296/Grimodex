mod result_tests;

use super::*;
use crate::send::{PostEffectReject, SendRegistry};
use serde_json::json;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;

const SCENE: &str = "scene-own";

struct Fixture {
    runtime: FakeRuntime,
    registry: SendRegistry,
    owner: String,
    settings: AiSettings,
    args: Value,
}

impl Fixture {
    fn new(
        endpoint: &str,
        permit: impl Fn(Option<&Value>) -> bool + Send + Sync + 'static,
    ) -> Self {
        let runtime = current_schema_runtime();
        insert_run(&runtime, "run", "running", "hash");
        let settings = AiSettings {
            provider: AiProvider::Ollama,
            ollama_endpoint: endpoint.into(),
            model: "audit-model".into(),
            ..Default::default()
        };
        let registry = SendRegistry::default();
        let mut input = multi_args(SCENE);
        input.effect_type = "review".into();
        input.system_prompt = "review".into();
        let owner = registry
            .prepare(&runtime, "run", input, settings.clone(), permit)
            .unwrap();
        let args = json!({"callerIdentity": {"senderId": 1}, "messages": [
            {"role":"system", "content":"review"}, {"role":"user", "content":"本文"}
        ]});
        Self {
            runtime,
            registry,
            owner,
            settings,
            args,
        }
    }

    async fn send(&self) -> Result<String, PostEffectReject> {
        self.registry
            .send(
                &self.runtime,
                &self.owner,
                SCENE,
                self.args.clone(),
                json!(self.settings),
                "fixture-key",
            )
            .await
    }

    fn events(&self) -> Vec<(String, Value)> {
        self.runtime
            .db
            .read_ai_audit_snapshot(PROJECT, None, None, None)
            .unwrap()
            .events
            .into_iter()
            .map(|e| (e.event_type, e.payload))
            .collect()
    }
}

#[tokio::test]
async fn owner_destination_and_body_are_checked_in_order() {
    let mut f = Fixture::new("http://127.0.0.1:1", |_| false);
    f.args["messages"][1]["content"] = json!("changed");
    f.settings.ollama_endpoint.push_str("/other");
    let owner = std::mem::take(&mut f.owner);
    assert_eq!(f.send().await.unwrap_err().kind(), "owner_invalid");
    f.owner = owner;
    for changed in [
        "https://127.0.0.1:1",
        "http://localhost:1",
        "http://127.0.0.1:2",
        "http://127.0.0.1:1/other",
        "http://127.0.0.1:1?route=other",
        "http://user:secret@127.0.0.1:1",
    ] {
        f.settings.ollama_endpoint = changed.into();
        assert_eq!(f.send().await.unwrap_err().kind(), "destination_mismatch");
    }
    f.settings.ollama_endpoint = "http://127.0.0.1:1".into();
    assert_eq!(f.send().await.unwrap_err().kind(), "body_not_authorized");
    assert!(f.events().is_empty());
}

#[tokio::test]
async fn cancel_permit_and_current_state_refuse_before_dispatch() {
    for kind in ["cancelled", "permit_rejected", "state_changed"] {
        let f = Fixture::new("http://127.0.0.1:1", move |_| kind != "permit_rejected");
        if kind == "cancelled" {
            abort_post_effect_run(&f.runtime, "run", PROJECT).unwrap();
        } else if kind == "state_changed" {
            consistency_sql(&f.runtime.db, "UPDATE post_effect_runs SET status='failed'");
        }
        assert_eq!(f.send().await.unwrap_err().kind(), kind);
        let events = f.events();
        assert_eq!(events.len(), 2);
        if kind == "cancelled" {
            assert_eq!(events[1].0, "execution.cancelled");
            assert_eq!(events[1].1["reason"], "run_cancelled_before_dispatch");
        } else {
            assert_eq!(events[1].0, "execution.failed");
            assert!(events[1].1["error"]["message"].is_string());
        }
    }
}

#[tokio::test]
async fn release_succeeds_after_the_run_row_is_removed() {
    let f = Fixture::new("http://127.0.0.1:1", |_| true);
    f.runtime
        .db
        .with_conn(|conn| Ok(conn.execute("DELETE FROM post_effect_runs WHERE id = 'run'", [])?))
        .unwrap();
    f.registry.release(&f.owner).unwrap();
    assert_eq!(f.send().await.unwrap_err().kind(), "owner_invalid");
}

#[tokio::test]
async fn scene_workspace_and_terminal_lifetime_are_bound_to_owner() {
    let f = Fixture::new("http://127.0.0.1:1", |_| true);
    let other = current_schema_runtime();
    for (rt, scene) in [(&other, SCENE), (&f.runtime, "scene-other")] {
        assert_eq!(
            f.registry
                .send(rt, &f.owner, scene, Value::Null, Value::Null, "")
                .await
                .unwrap_err()
                .kind(),
            "owner_invalid"
        );
    }
    assert!(f.registry.release(&f.owner).is_err());
    abort_post_effect_run(&f.runtime, "run", PROJECT).unwrap();
    assert_eq!(f.send().await.unwrap_err().kind(), "cancelled");
    assert!(f.runtime.is_aborted("run"));
    f.registry.release(&f.owner).unwrap();
    assert!(!f.runtime.is_aborted("run"));
    assert_eq!(f.send().await.unwrap_err().kind(), "owner_invalid");
}

#[tokio::test]
async fn impact_exclusion_is_skipped_but_change_after_commit_fails() {
    for before in [true, false] {
        let runtime = detail_runtime();
        consistency_sql(
            &runtime.db,
            "UPDATE post_effect_runs SET effect_type='impact_review' WHERE id='pair'",
        );
        let input = impact_args(&runtime, IMPACT_DIFF);
        let registry = SendRegistry::default();
        let settings = AiSettings {
            provider: AiProvider::Ollama,
            ollama_endpoint: "http://127.0.0.1:1".into(),
            ..Default::default()
        };
        let db = runtime.db.clone();
        let exclude = "UPDATE tree_nodes SET context_mode='suppress' WHERE id='scene-own'";
        let calls = AtomicUsize::new(0);
        let owner = registry
            .prepare(&runtime, "pair", input, settings.clone(), move |_| {
                if !before && calls.fetch_add(1, Ordering::SeqCst) == 1 {
                    consistency_sql(&db, exclude);
                }
                true
            })
            .unwrap();
        if before {
            consistency_sql(&runtime.db, exclude);
        }
        let args = json!({"callerIdentity":{}, "messages":[{"role":"system","content":"timeline"},{"role":"user","content":SCENE}]});
        let err = registry
            .send(&runtime, &owner, SCENE, args, json!(settings), "")
            .await
            .unwrap_err();
        let events = runtime
            .db
            .read_ai_audit_snapshot(PROJECT, None, None, None)
            .unwrap()
            .events;
        if before {
            assert_eq!(err.kind(), "impact_settings_check");
            assert_eq!(events[1].event_type, "execution.skipped");
            assert_eq!(events[1].payload["reason"], err.kind());
        } else {
            assert_eq!(err.kind(), "state_changed");
            assert_eq!(events[3].event_type, "execution.failed");
            assert_eq!(events[3].execution_id, events[0].execution_id);
        }
    }
}

#[tokio::test]
async fn audit_failure_blocks_transport() {
    let f = Fixture::new("http://127.0.0.1:1", |_| true);
    consistency_sql(&f.runtime.db, "PRAGMA query_only=ON");
    assert_eq!(f.send().await.unwrap_err().kind(), "audit_rejected");
    assert!(f.events().is_empty());
}

#[tokio::test]
async fn filters_codex_in_native_and_observes_abort_after_batch() {
    let runtime = consistency_runtime();
    let mut input = multi_args(SCENE);
    input.effect_type = "consistency".into();
    input.scenes[0].codex_payload_json = CODEX_PAIR.into();
    let registry = SendRegistry::default();
    let settings = AiSettings {
        provider: AiProvider::Ollama,
        ollama_endpoint: "http://127.0.0.1:1".into(),
        ..Default::default()
    };
    let aborts = runtime.aborts.clone();
    let calls = AtomicUsize::new(0);
    let owner = registry
        .prepare(&runtime, "pair", input, settings.clone(), move |_| {
            if calls.fetch_add(1, Ordering::SeqCst) == 1 {
                aborts.request("pair");
            }
            true
        })
        .unwrap();
    consistency_sql(&runtime.db, HIDE_X);
    let args = json!({"callerIdentity":{}, "messages":[{"role":"system","content":"timeline"},{"role":"user","content":"本文"}]});
    let err = registry
        .send(&runtime, &owner, SCENE, args, json!(settings), "")
        .await
        .unwrap_err();
    assert_eq!(err.kind(), "cancelled");
    let events = runtime
        .db
        .read_ai_audit_snapshot(PROJECT, None, None, None)
        .unwrap()
        .events;
    assert_eq!(events[1].payload["request"]["codex_content"], ONLY_Y);
    let wire: Value =
        serde_json::from_str(events[1].payload["request"]["body"].as_str().unwrap()).unwrap();
    assert_eq!(
        wire["messages"][1]["content"],
        format!("[Codex]\n{ONLY_Y}\n\n[Scene]\n本文")
    );
    assert_eq!(events[3].event_type, "execution.cancelled");
    assert_eq!(events[3].payload["reason"], "run_cancelled_before_dispatch");
    assert_eq!(events[3].execution_id, events[0].execution_id);
}

#[tokio::test]
async fn rechecks_permit_after_batch() {
    let calls = AtomicUsize::new(0);
    let f = Fixture::new("http://127.0.0.1:1", move |_| {
        calls.fetch_add(1, Ordering::SeqCst) == 0
    });
    assert_eq!(f.send().await.unwrap_err().kind(), "permit_rejected");
    let events = f.events();
    assert_eq!(events.len(), 4);
    assert_eq!(events[3].0, "execution.failed");
}

#[tokio::test]
async fn exact_bytes_without_retry_redirect_or_replay() {
    for status in ["429 Too Many Requests", "307 Temporary Redirect", "200 OK"] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let f = Fixture::new(&endpoint, |_| true);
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
            let mut bytes = vec![0; len];
            reader.read_exact(&mut bytes).unwrap();
            let reply = r#"{"choices":[{"message":{"content":"ok"}}]}"#;
            write!(socket, "HTTP/1.1 {status}\r\nLocation: {endpoint}/redirect\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}", reply.len()).unwrap();
            (listener, bytes)
        });
        let (result, concurrent) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            tokio::join!(biased; f.send(), f.send())
        })
        .await
        .unwrap();
        assert_eq!(concurrent.unwrap_err().kind(), "owner_invalid");
        if status == "200 OK" {
            assert!(serde_json::from_str::<Value>(&result.unwrap()).unwrap()["blocks"].is_array());
        } else {
            let error = result.unwrap_err();
            assert_eq!(error.kind(), "provider_failed");
            assert!(error.message().contains(&status[..3]), "{error:?}");
        }
        assert_eq!(f.send().await.unwrap_err().kind(), "owner_invalid");
        let (listener, bytes) = server.join().unwrap();
        listener.set_nonblocking(true).unwrap();
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
        let events = f.events();
        assert_eq!(
            events
                .iter()
                .take(3)
                .map(|e| e.0.as_str())
                .collect::<Vec<_>>(),
            [
                "execution.started",
                "request.prepared",
                "request.dispatched"
            ]
        );
        assert_eq!(
            events[1].1["request"]["body"].as_str().unwrap().as_bytes(),
            bytes
        );
        let snapshot = f
            .runtime
            .db
            .read_ai_audit_snapshot(PROJECT, None, None, None)
            .unwrap();
        for secret in [f.owner.as_str(), "fixture-key"] {
            assert!(!json!(snapshot.events).to_string().contains(secret));
            assert!(!json!(events).to_string().contains(secret));
            assert!(!json!(f.settings).to_string().contains(secret));
            assert!(!String::from_utf8_lossy(&bytes).contains(secret));
        }
    }
}
