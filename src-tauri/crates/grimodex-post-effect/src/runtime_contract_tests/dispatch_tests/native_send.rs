use super::*;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::{sleep, timeout};

const BOUND: Duration = Duration::from_secs(5);
const SHORT: Duration = Duration::from_millis(250);
const OK: &str =
    r#"{"choices":[{"message":{"content":"first"}},{"message":{"content":"second"}}]}"#;

async fn listen() -> TcpListener {
    TcpListener::bind("127.0.0.1:0").await.unwrap()
}

fn fixture(listener: &TcpListener, rt: FakeRuntime, start: Start) -> Fixture {
    Fixture::with_endpoint(
        rt,
        start,
        AiProvider::Ollama,
        format!("http://{}", listener.local_addr().unwrap()),
    )
}

fn multi(listener: &TcpListener, count: usize) -> Fixture {
    let mut args = multi_args(SCENE);
    args.scenes.resize(count, args.scenes[0].clone());
    for (i, scene) in args.scenes.iter_mut().enumerate() {
        scene.scene_text = format!("scene-{i}");
    }
    fixture(listener, current_schema_runtime(), Start::Multi(args))
}

fn request(f: &Fixture, i: usize) -> Value {
    let plan = &f.plans[i];
    json!({"callerIdentity":caller(),"messages":[
        {"role":"system","content":plan.system_prompt},
        {"role":"user","content":plan.scene_text}
    ]})
}

async fn send(f: &Fixture, i: usize, limit: Duration) -> Result<SentScene, Reject> {
    f.registry
        .send_post_effect_scene(
            &f.owner,
            &f.plans[i].key,
            Some(request(f, i)),
            &caller(),
            Credentials::default(),
            limit,
        )
        .await
}

async fn receive(listener: &TcpListener) -> (TcpStream, String) {
    let (stream, body, _) = receive_headers(listener).await;
    (stream, body)
}

async fn receive_headers(listener: &TcpListener) -> (TcpStream, String, Vec<String>) {
    let (mut stream, _) = timeout(BOUND, listener.accept()).await.unwrap().unwrap();
    let mut headers = Vec::new();
    let mut reader = BufReader::new(&mut stream);
    let mut len = None;
    loop {
        let mut line = String::new();
        assert_ne!(reader.read_line(&mut line).await.unwrap(), 0);
        if line == "\r\n" {
            break;
        }
        if line.to_ascii_lowercase().starts_with("authorization:") {
            headers.push(line.trim().to_owned());
        }
        if let Some(n) = line.to_ascii_lowercase().strip_prefix("content-length:") {
            len = Some(n.trim().parse::<usize>().unwrap());
        }
    }
    let mut bytes = vec![0; len.unwrap()];
    reader.read_exact(&mut bytes).await.unwrap();
    (stream, String::from_utf8(bytes).unwrap(), headers)
}

async fn reply(stream: &mut TcpStream, status: &str, body: &str) {
    stream
        .write_all(
            format!(
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .as_bytes(),
        )
        .await
        .unwrap();
}

fn no_more(listener: TcpListener) {
    assert_eq!(
        listener.into_std().unwrap().accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

fn abnormal(f: &Fixture) -> Result<Finished, Reject> {
    f.registry.finish_post_effect_run(
        &f.owner,
        Some(WorkerError {
            message: "worker".into(),
        }),
    )
}

#[tokio::test]
async fn interruption_closes_http_and_records_once() {
    assert_eq!(SEND_DEADLINE, Duration::from_secs(1800));
    for cause in [
        "abort",
        "request",
        "abort_all",
        "stop",
        "exit",
        "deadline",
        "sleep",
        "backward",
    ] {
        let listener = listen().await;
        let f = fixture(
            &listener,
            current_schema_runtime(),
            Start::Single(single_args(SCENE, "hash")),
        );
        let limit = if matches!(cause, "deadline" | "backward") {
            SHORT
        } else {
            SEND_DEADLINE
        };
        let deadline = matches!(cause, "deadline" | "sleep" | "backward");
        f.host.closed.store(false, Ordering::SeqCst);
        let server = async {
            let (mut stream, _) = receive(&listener).await;
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{")
                .await
                .unwrap();
            match cause {
                "abort" => assert!(f.abort()),
                "request" => f.host.rt.aborts.request(&f.run),
                "abort_all" => assert_eq!(f.host.rt.aborts.abort_all(), 1),
                "stop" => {
                    assert_eq!(f.registry.abort_all_post_effect_runs(1).unwrap(), 1);
                    f.host.current.store(false, Ordering::SeqCst);
                }
                "exit" => assert!(matches!(abnormal(&f), Err(Reject::StateChanged))),
                "sleep" => f.host.wall_shift.store(1801, Ordering::SeqCst),
                "backward" => {
                    f.host.wall_shift.store(-3600, Ordering::SeqCst);
                    sleep(Duration::from_millis(30)).await;
                    f.host.ticks.store(1, Ordering::SeqCst);
                }
                "deadline" => f.host.ticks.store(1, Ordering::SeqCst),
                _ => unreachable!(),
            }
            assert_eq!(stream.read(&mut [0]).await.unwrap(), 0, "{cause}");
        };
        let (result, ()) = timeout(BOUND, async { tokio::join!(send(&f, 0, limit), server) })
            .await
            .expect(cause);
        f.host.closed.store(true, Ordering::SeqCst);
        let error = result.unwrap_err();
        assert_eq!(
            error.message(),
            if deadline {
                "send_deadline_exceeded"
            } else {
                ABORTED_MESSAGE
            },
            "{cause}"
        );
        assert!(f
            .save(0, json!({"findings":[{"title":"late"}]}))
            .await
            .is_err());
        let done = if matches!(cause, "exit" | "stop") {
            abnormal(&f).unwrap()
        } else {
            f.finish()
        };
        assert_eq!(
            done.status,
            if cause == "abort" {
                "cancelled"
            } else {
                "failed"
            }
        );
        if deadline {
            assert_eq!(done.summary.as_deref(), Some("send_deadline_exceeded"));
        }
        assert_interrupted(&f, deadline);
        no_more(listener);
    }
}

#[tokio::test]
async fn switch_during_permit_or_recording_closes_the_original_run() {
    for at in ["acquire", "permit", "record"] {
        let listener = listen().await;
        let f = multi(&listener, 1);
        let arm = || {
            *f.host.switch.lock().unwrap() = Some(Switch {
                at,
                registry: Arc::downgrade(&f.registry),
            });
        };
        if at != "record" {
            arm();
        }
        let server = async {
            if at == "record" {
                let (mut stream, _) = receive(&listener).await;
                arm();
                reply(&mut stream, "200 OK", OK).await;
            }
        };
        let (result, ()) = timeout(BOUND, async {
            tokio::join!(send(&f, 0, SEND_DEADLINE), server)
        })
        .await
        .unwrap();
        assert!(f.host.switch.lock().unwrap().is_none());
        assert!(result.is_err());
        let finished = abnormal(&f).unwrap();
        assert_eq!(finished.status, "failed");
        if at == "record" {
            assert_interrupted(&f, false);
            assert_eq!(finished.summary.as_deref(), Some(ABORTED_MESSAGE));
        } else {
            assert_eq!(f.events()[3].1["clientDispatchAttempted"], false);
        }
        assert!(f.host.rt.aborts.lock().databases.is_empty());
        no_more(listener);
    }
}

#[tokio::test]
async fn rebound_workspace_never_receives_the_interruption_audit() {
    let listener = listen().await;
    let f = multi(&listener, 1);
    let other = current_schema_runtime();
    f.host.closed.store(false, Ordering::SeqCst);
    let server = async {
        let (mut socket, _) = receive(&listener).await;
        f.host.current.store(false, Ordering::SeqCst);
        f.host.rt.aborts.bind_database(&f.run, other.db.clone());
        f.registry.abort_all_post_effect_runs(1).unwrap();
        assert!(matches!(abnormal(&f), Err(Reject::StateChanged)));
        assert_eq!(socket.read(&mut [0]).await.unwrap(), 0);
    };
    let (result, ()) = timeout(BOUND, async {
        tokio::join!(send(&f, 0, SEND_DEADLINE), server)
    })
    .await
    .unwrap();
    assert!(matches!(result, Err(Reject::Cancelled)));
    f.host.closed.store(true, Ordering::SeqCst);
    assert_eq!(abnormal(&f).unwrap().status, "failed");
    assert_interrupted(&f, false);
    assert!(other
        .db
        .read_ai_audit_snapshot(PROJECT, None, None, None)
        .unwrap()
        .events
        .is_empty());
}

#[tokio::test]
async fn fully_written_but_unread_answer_loses_to_abort_or_deadline() {
    for deadline in [false, true] {
        let listener = listen().await;
        let f = multi(&listener, 1);
        let server = async {
            let (mut stream, _) = receive(&listener).await;
            f.host.hold_read.store(true, Ordering::SeqCst);
            reply(&mut stream, "200 OK", OK).await;
            if deadline {
                f.host.ticks.store(1, Ordering::SeqCst);
            } else {
                assert!(f.abort());
            }
        };
        let limit = if deadline { SHORT } else { SEND_DEADLINE };
        let (result, ()) = timeout(BOUND, async { tokio::join!(send(&f, 0, limit), server) })
            .await
            .unwrap();
        assert_eq!(
            result.unwrap_err().message(),
            if deadline {
                "send_deadline_exceeded"
            } else {
                ABORTED_MESSAGE
            }
        );
        assert!(f
            .save(0, json!({"findings":[{"title":"late"}]}))
            .await
            .is_err());
        assert_eq!(
            f.finish().status,
            if deadline { "failed" } else { "cancelled" }
        );
        assert_interrupted(&f, deadline);
    }
}

#[tokio::test]
async fn ready_reply_wins_when_deadline_is_also_ready() {
    let listener = listen().await;
    let f = multi(&listener, 1);
    let response = send(&f, 0, SHORT);
    tokio::pin!(response);
    let (mut stream, _) = tokio::select! {
        stream = receive(&listener) => stream,
        result = &mut response => panic!("early {result:?}"),
    };
    reply(&mut stream, "200 OK", OK).await;
    // HTTP ドライバーには読み切らせ、select の次の poll までに両方を ready にする。
    sleep(SHORT * 2).await;
    f.host.ticks.store(1, Ordering::SeqCst);
    assert!(matches!(response.await, Ok(SentScene::Sent { .. })));
    assert_eq!(
        f.save(0, json!({"findings":[{"title":"on time"}]}))
            .await
            .unwrap()
            .saved_count,
        1
    );
    assert_eq!(f.finish().status, "completed");
}

#[tokio::test]
async fn empty_scene_needs_no_request_or_permit() {
    let listener = listen().await;
    let mut a = multi_args(SCENE);
    a.scenes[0].scene_text = "  ".into();
    let f = fixture(&listener, current_schema_runtime(), Start::Multi(a));
    let result = f
        .registry
        .send_post_effect_scene(
            &f.owner,
            &f.plans[0].key,
            None,
            &caller(),
            Credentials::default(),
            SHORT,
        )
        .await;
    assert!(matches!(result, Ok(SentScene::Empty)));
    assert_eq!(f.host.acquisitions.load(Ordering::SeqCst), 0);
    assert_eq!(f.finish().status, "completed");
    no_more(listener);
}

#[tokio::test]
async fn turn_wait_is_not_charged_to_the_deadline() {
    let listener = listen().await;
    let f = multi(&listener, 2);
    let server = async {
        sleep(SHORT * 2).await;
        f.host.ticks.store(1, Ordering::SeqCst);
        f.registry
            .record_post_effect_failure(
                &f.owner,
                Some(&f.plans[0].key),
                Phase::Assemble,
                "assembly",
            )
            .unwrap();
        let (mut stream, _) = receive(&listener).await;
        reply(&mut stream, "200 OK", OK).await;
    };
    let (result, ()) = timeout(BOUND, async { tokio::join!(send(&f, 1, SHORT), server) })
        .await
        .unwrap();
    assert!(matches!(result, Ok(SentScene::Sent { .. })));
    assert_eq!(
        f.save(1, json!({"findings":[{"title":"saved"}]}))
            .await
            .unwrap()
            .saved_count,
        1
    );
    assert_eq!(f.finish().annotation_count, 1);
}

#[tokio::test]
async fn reverse_calls_save_in_order() {
    four_scenes(false).await;
}

#[tokio::test]
async fn deadline_affects_one_of_four_scenes_without_retry() {
    four_scenes(true).await;
}

async fn four_scenes(expires: bool) {
    let listener = listen().await;
    let f = multi(&listener, 4);
    let f = &f;
    let run = |i| async move {
        if i == 0 {
            sleep(SHORT * 2).await;
        }
        let result = send(
            f,
            i,
            if expires && i == 1 {
                SHORT
            } else {
                SEND_DEADLINE
            },
        )
        .await;
        if expires && i == 1 {
            assert_eq!(result.unwrap_err().message(), "send_deadline_exceeded");
            return;
        }
        assert!(matches!(result, Ok(SentScene::Sent { .. })));
        assert_eq!(
            f.save(i, json!({"findings":[{"title":format!("row-{i}")}]}))
                .await
                .unwrap()
                .saved_count,
            1
        );
    };
    let server = async {
        let mut requests = Vec::new();
        for _ in 0..4 {
            requests.push(receive(&listener).await);
        }
        let mut stalled = None;
        for (mut stream, body) in requests {
            if expires && body.contains("scene-1") {
                stalled = Some(stream);
            } else {
                reply(&mut stream, "200 OK", OK).await;
            }
        }
        if let Some(mut stream) = stalled {
            f.host.ticks.store(1, Ordering::SeqCst);
            assert_eq!(stream.read(&mut [0]).await.unwrap(), 0);
        }
    };
    timeout(BOUND, async {
        tokio::join!(run(3), run(2), run(1), run(0), server)
    })
    .await
    .unwrap();
    let done = f.finish();
    let rows: String = f
        .host
        .rt
        .db
        .with_conn(|c| {
            Ok(c.query_row(
                "SELECT group_concat(content, ',' ORDER BY rowid) FROM post_effect_annotations",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    if expires {
        assert_eq!(rows, "row-0,row-2,row-3");
        assert_eq!(done.status, "failed");
        assert!(done
            .summary
            .unwrap()
            .contains("最初のエラー: send_deadline_exceeded"));
        assert_eq!(
            f.events()
                .iter()
                .filter(|e| e.1["phase"] == "deadline_after_dispatch_outcome_unknown")
                .count(),
            1
        );
    } else {
        assert_eq!(rows, "row-0,row-1,row-2,row-3");
        assert_eq!(done.status, "completed");
    }
    no_more(listener);
}

#[tokio::test]
async fn every_effect_sends_the_audited_product_body_and_first_text() {
    for effect in [
        "review",
        "typo_detection",
        "intent_drift",
        "intra_scene_consistency",
        "consistency",
        "meta_structure",
        "timeline_consistency",
        "impact_review",
        "pseudo_comment",
        "live",
    ] {
        let listener = listen().await;
        let rt = detail_runtime();
        let start = match effect {
            "timeline_consistency" => Start::Multi(multi_args(SCENE)),
            "impact_review" => {
                let mut a = impact_args(&rt, IMPACT_DIFF);
                a.scenes.truncate(1);
                Start::Multi(a)
            }
            _ => {
                let mut a = single_args(SCENE, "hash");
                a.live = effect == "live";
                a.effect_type = if a.live { "pseudo_comment" } else { effect }.into();
                a.codex_payload_json = CODEX_PAIR.into();
                Start::Single(a)
            }
        };
        let f = fixture(&listener, rt, start);
        let server = async {
            let (mut stream, bytes) = receive(&listener).await;
            reply(&mut stream, "200 OK", OK).await;
            bytes
        };
        let (result, bytes) = tokio::join!(send(&f, 0, BOUND), server);
        let SentScene::Sent {
            raw_response,
            response,
        } = result.unwrap()
        else {
            panic!("{effect}")
        };
        assert_eq!(raw_response, "first");
        assert_eq!(response["blocks"][0]["content"], raw_response);
        let events = f.events();
        assert_eq!(events[1].1["request"]["body"], bytes);
        assert_eq!(events[3].1["raw_response"], raw_response);
        assert_eq!(events[3].1["detected_model"], f.route.model);
        let p = &f.plans[0];
        let product = grimodex_ai::call_post_effect_api(
            &f.settings,
            "",
            &p.system_prompt,
            p.codex_content.as_deref(),
            &p.scene_text,
        );
        let server = async {
            let (mut stream, product_bytes) = receive(&listener).await;
            assert_eq!(product_bytes, bytes, "{effect}");
            reply(&mut stream, "200 OK", OK).await;
        };
        let (result, ()) = tokio::join!(product, server);
        assert_eq!(result.unwrap(), raw_response);
        abnormal(&f).unwrap();
        no_more(listener);
    }
}

#[tokio::test]
async fn all_three_wires_audit_the_same_first_text_as_the_product() {
    for (provider, answer) in [
        (
            AiProvider::Anthropic,
            r#"{"content":[{"type":"text","text":"first"},{"type":"text","text":"second"}]}"#,
        ),
        (
            AiProvider::OpenAI,
            r#"{"output":[{"type":"message","content":[{"type":"output_text","text":"first"},{"type":"output_text","text":"second"}]}]}"#,
        ),
        (AiProvider::Ollama, OK),
        (AiProvider::OpenAI, r#"{"output_text":"first"}"#),
        (
            AiProvider::OpenAI,
            r#"{"output_text":"first","error":{"message":"bad"}}"#,
        ),
        (
            AiProvider::Anthropic,
            r#"{"content":[{"type":"text","text":"first"}],"stop_reason":"schema_enforcement_failed"}"#,
        ),
    ] {
        let listener = listen().await;
        let f = Fixture::new(
            current_schema_runtime(),
            Start::Single(single_args(SCENE, "hash")),
            provider,
        );
        let p = &f.plans[0];
        let prepared = grimodex_ai::prepare_post_effect_request(
            &f.settings,
            &p.system_prompt,
            None,
            &p.scene_text,
        )
        .unwrap();
        let auth = f.start(0);
        // 提供元固有の形はそのまま、送信先のみループバックに限定する。
        let mut local = AiSettings {
            provider: AiProvider::OpenaiCompatible,
            ..Default::default()
        };
        local.openai_compatible.base_url = format!("http://{}/v1", listener.local_addr().unwrap());
        let product = grimodex_ai::call_post_effect_api_prepared(
            &local,
            "",
            &prepared,
            std::future::pending(),
        );
        let wire = grimodex_ai::post_effect_wire::send(
            &local,
            prepared.route,
            "",
            prepared.body.to_string(),
            std::future::pending(),
        );
        let server = async {
            for _ in 0..2 {
                let (mut stream, _) = receive(&listener).await;
                reply(&mut stream, "200 OK", answer).await;
            }
        };
        let (product, wire, ()) = timeout(BOUND, async { tokio::join!(product, wire, server) })
            .await
            .unwrap();
        let (raw_response, response) = wire.unwrap();
        assert_eq!(raw_response, "first");
        assert_eq!(raw_response, product.unwrap());
        assert_eq!(
            response["blocks"][0],
            json!({"type":"text","content":"first"})
        );
        if answer.contains("schema_enforcement_failed") || answer.starts_with(r#"{"output_text"#) {
            assert_eq!(response["blocks"].as_array().unwrap().len(), 1);
        }
        let recorded = f
            .registry
            .record_post_effect_dispatch_result(
                &f.owner,
                &p.key,
                &auth,
                Outcome::Reply {
                    raw_response: raw_response.clone(),
                    response,
                },
            )
            .unwrap();
        assert!(recorded.response_audited);
        assert_eq!(f.events()[3].1["raw_response"], raw_response);
        assert_eq!(
            f.save(0, json!({"findings":[{"title":"saved"}]}))
                .await
                .unwrap()
                .saved_count,
            1
        );
        assert_eq!(f.finish().status, "completed");
    }
}

#[tokio::test]
async fn key_errors_follow_pre_audit_and_are_not_saved() {
    for read_error in [false, true] {
        let f = Fixture::new(
            current_schema_runtime(),
            Start::Single(single_args(SCENE, "hash")),
            AiProvider::Anthropic,
        );
        let credentials = Credentials {
            api_key: None,
            api_key_error: read_error.then(|| "key read failed".into()),
        };
        let error = f
            .registry
            .send_post_effect_scene(
                &f.owner,
                &f.plans[0].key,
                Some(request(&f, 0)),
                &caller(),
                credentials,
                BOUND,
            )
            .await
            .unwrap_err();
        let message = if read_error {
            "key read failed"
        } else {
            "No API key configured for anthropic"
        };
        assert_eq!(error.message(), message);
        let events = f.events();
        assert_eq!(events[2].0, "request.dispatched");
        assert_eq!(events[3].0, "execution.failed");
        assert_eq!(events[3].1["error"]["message"], message);
        assert!(f.save(0, json!({"findings":[]})).await.is_err());
        assert_eq!(f.finish().summary.as_deref(), Some(message));
    }
}

#[tokio::test]
async fn provider_errors_match_product_and_never_allow_a_late_success() {
    for (status, body) in [
        ("500 Internal Server Error", "failed"),
        ("200 OK", "{bad"),
        ("200 OK", "{}"),
        ("200 OK", "secrets"),
        ("200 OK", OK),
    ] {
        let listener = listen().await;
        let f = multi(&listener, 1);
        let secret = "mock-credential-42";
        let echo = json!({"error":{"message":format!("{secret}:{}", f.owner)}}).to_string();
        let server = async {
            let (mut stream, _) = receive(&listener).await;
            // 正しい内部の許可を使っても、通信未完了の成功を注入できない。
            let auth = f.registry.in_flight_token(&f.owner, 0);
            assert!(matches!(f.success(0, &auth), Err(Reject::InvalidResult)));
            assert!(f.save(0, json!({"findings":[]})).await.is_err());
            if body == OK {
                consistency_sql(&f.host.rt.db, "PRAGMA query_only=ON");
            }
            reply(
                &mut stream,
                status,
                if body == "secrets" { &echo } else { body },
            )
            .await;
        };
        let key = &f.plans[0].key;
        let caller = caller();
        let credentials = Credentials {
            api_key: Some(secret.into()),
            api_key_error: Some("ignored".into()),
        };
        let send = f.registry.send_post_effect_scene(
            &f.owner,
            key,
            Some(request(&f, 0)),
            &caller,
            credentials,
            BOUND,
        );
        let (result, ()) = tokio::join!(send, server);
        consistency_sql(&f.host.rt.db, "PRAGMA query_only=OFF");
        let error = result.unwrap_err();
        assert!(f
            .save(0, json!({"findings":[{"title":"late"}]}))
            .await
            .is_err());
        assert!(f.success(0, "forged").is_err());
        assert_eq!(f.finish().status, "failed");
        let events = f.events();
        assert!(!events
            .iter()
            .any(|e| e.0 == "response.completed" || e.0 == "execution.succeeded"));
        if body == OK {
            assert_eq!(error.kind(), "audit_rejected");
        } else {
            assert_eq!(error.kind(), "provider_failed");
            assert_eq!(events[3].1["error"]["message"], error.message());
            if body == "secrets" {
                let diagnostics = format!("{events:?} {error:?}");
                assert!(!diagnostics.contains(secret) && !diagnostics.contains(&f.owner));
                assert_eq!(error.message().matches("[REDACTED:credential]").count(), 2);
            } else {
                let p = &f.plans[0];
                let product = grimodex_ai::call_post_effect_api(
                    &f.settings,
                    "",
                    &p.system_prompt,
                    None,
                    &p.scene_text,
                );
                let server = async {
                    reply(&mut receive(&listener).await.0, status, body).await;
                };
                let (result, ()) = tokio::join!(product, server);
                assert_eq!(
                    error.message(),
                    sanitize_provider_error(&result.unwrap_err().to_string())
                );
            }
        }
        no_more(listener);
    }
}

#[tokio::test]
async fn key_matching_uses_only_long_sent_keys_and_string_values() {
    for (key, ollama, rejected) in [
        ("x", false, false),
        ("1", false, false),
        ("test", false, false),
        ("123456789012345", false, false),
        ("1234567890123456", false, true),
        ("long-test-credential", false, true),
        ("long-test-credential", true, false),
        ("cacheWriteTokens", false, false),
        ("1111111111111111", false, false),
        ("nested-credential", false, true),
    ] {
        let listener = listen().await;
        let provider = if ollama {
            AiProvider::Ollama
        } else {
            AiProvider::OpenaiCompatible
        };
        let f = Fixture::with_endpoint(
            current_schema_runtime(),
            Start::Single(single_args(SCENE, "hash")),
            provider,
            format!("http://{}/v1", listener.local_addr().unwrap()),
        );
        let caller = caller();
        let send = f.registry.send_post_effect_scene(
            &f.owner,
            &f.plans[0].key,
            Some(request(&f, 0)),
            &caller,
            Credentials {
                api_key: Some(key.into()),
                api_key_error: None,
            },
            BOUND,
        );
        let text = match key {
            "cacheWriteTokens" | "1111111111111111" | "nested-credential" => "answer".to_string(),
            _ => format!("answer {key}"),
        };
        let mut value = json!({"choices":[{"message":{"content":text}}],"usage":{"prompt_tokens":1111111111111111_u64,"prompt_tokens_details":{"cache_write_tokens":1}}});
        if key == "nested-credential" {
            value["choices"][0]["message"]["reasoning"] = json!(key);
        }
        let body = value.to_string();
        let (result, headers) = tokio::join!(send, server_for_headers(&listener, &body));
        let plan = &f.plans[0];
        let prepared = grimodex_ai::prepare_post_effect_request(
            &f.settings,
            &plan.system_prompt,
            None,
            &plan.scene_text,
        )
        .unwrap();
        let product = grimodex_ai::call_post_effect_api_prepared(
            &f.settings,
            key,
            &prepared,
            std::future::pending(),
        );
        let (raw, product_headers) = tokio::join!(product, server_for_headers(&listener, &body));
        assert_eq!(raw.unwrap(), text);
        assert_eq!(headers, product_headers);
        if ollama {
            assert!(headers.is_empty());
        } else {
            assert_eq!(headers, [format!("authorization: Bearer {key}")]);
        }
        if rejected {
            let err = result.unwrap_err();
            assert_eq!(err.kind(), "provider_failed");
            assert!(f.save(0, json!({"findings":[]})).await.is_err());
            assert!(!format!("{err:?} {:?} {:?}", f.events(), f.finish().summary).contains(key));
        } else {
            assert!(
                matches!(result, Ok(SentScene::Sent { raw_response, .. }) if raw_response == text)
            );
            assert_eq!(
                f.save(0, json!({"findings":[{"title":"saved"}]}))
                    .await
                    .unwrap()
                    .saved_count,
                1
            );
            assert_eq!(f.finish().status, "completed");
        }
    }
}

async fn server_for_headers(listener: &TcpListener, body: &str) -> Vec<String> {
    let (mut stream, _, headers) = receive_headers(listener).await;
    reply(&mut stream, "200 OK", body).await;
    headers
}

#[tokio::test]
async fn short_key_does_not_corrupt_provider_diagnostics() {
    for key in ["x", "test", "1", "1234567890123456"] {
        let listener = listen().await;
        let f = Fixture::with_endpoint(
            current_schema_runtime(),
            Start::Single(single_args(SCENE, "hash")),
            AiProvider::OpenaiCompatible,
            format!("http://{}/v1", listener.local_addr().unwrap()),
        );
        let caller = caller();
        let send = f.registry.send_post_effect_scene(
            &f.owner,
            &f.plans[0].key,
            Some(request(&f, 0)),
            &caller,
            Credentials {
                api_key: Some(key.into()),
                api_key_error: None,
            },
            BOUND,
        );
        let body = json!({"error":{"message":format!("test x1: {key}")}}).to_string();
        let (result, _) = tokio::join!(send, server_for_headers(&listener, &body));
        let err = result.unwrap_err();
        if key.len() < 16 {
            assert_eq!(err.message(), format!("API error: test x1: {key}"));
        } else {
            assert!(!format!("{err:?} {:?} {:?}", f.events(), f.finish().summary).contains(key));
        }
    }
}

#[tokio::test]
async fn exclusion_during_native_send_keeps_the_dispatched_codex() {
    let listener = listen().await;
    let mut a = multi_args(SCENE);
    a.effect_type = "consistency".into();
    a.scenes[0].codex_payload_json = CODEX_PAIR.into();
    let f = fixture(&listener, consistency_runtime(), Start::Multi(a));
    let server = async {
        let (mut stream, bytes) = receive(&listener).await;
        assert!(bytes.contains("Alpha"));
        consistency_sql(&f.host.rt.db, HIDE_X);
        reply(&mut stream, "200 OK", OK).await;
    };
    let (result, ()) = tokio::join!(send(&f, 0, BOUND), server);
    result.unwrap();
    let saved = f
        .save(
            0,
            json!({"violations":[{"entry_id":"x","found_text":"本文"}]}),
        )
        .await
        .unwrap();
    assert!(!saved.filtered);
    assert_eq!(saved.saved_count, 1);
    assert_eq!(f.finish().annotation_count, 1);
}

#[tokio::test]
async fn refreshed_codex_only_is_sent_and_audited() {
    let listener = listen().await;
    let mut a = multi_args(SCENE);
    a.effect_type = "consistency".into();
    a.scenes[0].codex_payload_json = CODEX_PAIR.into();
    let f = fixture(&listener, consistency_runtime(), Start::Multi(a));
    consistency_sql(&f.host.rt.db, HIDE_X);
    let server = async {
        let (mut stream, bytes) = receive(&listener).await;
        assert_eq!(f.events()[1].1["request"]["body"], bytes);
        assert!(bytes.contains("Beta"));
        assert!(!bytes.contains("Alpha"));
        reply(&mut stream, "200 OK", OK).await;
    };
    let (result, ()) = tokio::join!(send(&f, 0, BOUND), server);
    result.unwrap();
    assert!(f.save(0, json!({"violations":[]})).await.unwrap().filtered);
    assert_eq!(f.finish().status, "completed");
    no_more(listener);
}

#[tokio::test]
async fn wrong_identity_key_body_or_failed_audit_never_connects() {
    for cause in [
        "caller",
        "workspace",
        "key",
        "identity",
        "system",
        "scene",
        "role",
        "third",
        "extra",
        "nested",
        "model",
        "audit",
    ] {
        let listener = listen().await;
        let f = multi(&listener, 1);
        let mut args = request(&f, 0);
        let mut identity = caller();
        let mut key = f.plans[0].key.clone();
        match cause {
            "caller" => identity.sender_id += 1,
            "workspace" => f.host.current.store(false, Ordering::SeqCst),
            "key" => key.scene_id = "other".into(),
            "identity" => args["callerIdentity"]["callerEpoch"] = json!(22),
            "system" => args["messages"][0]["content"] = json!("other"),
            "scene" => args["messages"][1]["content"] = json!("other"),
            "role" => args["messages"][1]["role"] = json!("assistant"),
            "third" => args["messages"]
                .as_array_mut()
                .unwrap()
                .push(json!({"role":"user","content":"third"})),
            "extra" => args["tools"] = json!([]),
            "nested" => args["messages"][0]["extra"] = json!(true),
            "model" => args["model"] = json!("other"),
            _ => consistency_sql(&f.host.rt.db, "PRAGMA query_only=ON"),
        }
        let error = f
            .registry
            .send_post_effect_scene(
                &f.owner,
                &key,
                Some(args),
                &identity,
                Credentials::default(),
                BOUND,
            )
            .await
            .unwrap_err();
        consistency_sql(&f.host.rt.db, "PRAGMA query_only=OFF");
        assert_eq!(
            error.kind(),
            match cause {
                "caller" | "workspace" | "key" | "identity" => "owner_invalid",
                "audit" => "audit_rejected",
                _ => "body_not_authorized",
            },
            "{cause}"
        );
        assert_eq!(f.host.acquisitions.load(Ordering::SeqCst), 0);
        abnormal(&f).unwrap();
        no_more(listener);
    }
}

#[tokio::test]
async fn pending_turn_wakes_on_failure_abort_stop_and_exit() {
    for cause in ["failure", "abort", "stop", "exit", "finish"] {
        let listener = listen().await;
        let f = multi(&listener, 3);
        let end = async {
            sleep(Duration::from_millis(50)).await;
            match cause {
                "abort" => assert!(f.abort()),
                "stop" => {
                    f.registry.abort_all_post_effect_runs(1).unwrap();
                }
                "exit" => {
                    let _ = abnormal(&f);
                }
                "finish" => {
                    f.host.closed.store(false, Ordering::SeqCst);
                    f.host.exited.store(false, Ordering::SeqCst);
                    assert!(matches!(
                        f.registry.finish_post_effect_run(&f.owner, None),
                        Err(Reject::StateChanged)
                    ));
                }
                _ => {
                    f.registry
                        .record_post_effect_failure(
                            &f.owner,
                            Some(&f.plans[0].key),
                            Phase::Assemble,
                            "assembly",
                        )
                        .unwrap();
                    for _ in 0..2 {
                        reply(&mut receive(&listener).await.0, "200 OK", OK).await;
                    }
                }
            }
        };
        let (a, b, ()) = timeout(BOUND, async {
            tokio::join!(send(&f, 2, SHORT), send(&f, 1, SHORT), end)
        })
        .await
        .unwrap();
        assert_eq!(a.is_ok(), cause == "failure");
        assert_eq!(b.is_ok(), cause == "failure");
        if cause != "exit" {
            f.host.closed.store(true, Ordering::SeqCst);
            f.host.exited.store(true, Ordering::SeqCst);
            abnormal(&f).unwrap();
        }
        assert_ne!(run_status(&f.host.rt, &f.run), "running");
        no_more(listener);
    }
}
