use super::*;

#[test]
fn 壊れた行だけは空にし読み埋め閉じ開きは固定エラー() {
    for bad in [
        r#"'{"format":3,"parts":[],"response":{"blocks":[{"type":"text","content":"\uD800"}]}}'"#,
        "'{}'",
        "CAST('{}' AS BLOB)",
    ] {
        let db = started();
        both(&db);
        execute(
            &db,
            &format!("UPDATE mastra_message_parts SET parts_json={bad} WHERE step_number=2"),
        );
        assert!(scalar::<bool>(
            &db,
            "SELECT json_valid(parts_json) FROM mastra_message_parts WHERE step_number=2"
        ));
        let before = changes(&db);
        rejected(read_open(&db, 2), "MASTRA_STEP_BODY_INVALID");
        for result in [open(&db, opening(2)), fill(&db, second(2)), close(&db, 2)] {
            rejected(result, "MASTRA_STEP_BODY_INVALID");
        }
        assert!(read_mastra_step(&db, "owner", key(1)).unwrap().is_some());
        assert!(runs::get_run_status(&db, "m").unwrap().is_some());
        assert_eq!(changes(&db), before);
        finish_run_without_messages(&db, "m", "owner", 0, TerminalOutcome::UserStop).unwrap();
        assert_eq!(body(&db, 2), r#"{"format":0,"parts":[]}"#);
        assert!(body(&db, 1).contains("sha256:"));
    }
    let db = started();
    both(&db);
    execute(
        &db,
        "UPDATE mastra_message_parts SET parts_json='[]' WHERE step_number=1",
    );
    rejected(
        read_mastra_step(&db, "owner", key(1)),
        "MASTRA_STEP_BODY_INVALID",
    );
}

#[test]
fn 壊れた行のcheckpointは記憶の行も段も書かず終端で消す() {
    let db = started();
    open(&db, opening(1)).unwrap();
    execute(
        &db,
        r#"UPDATE agent_runs SET checkpoint='{"turnId":"\uD800","lastStep":0}'"#,
    );
    let raw = body(&db, 1);
    rejected(fill(&db, filling(1)), "MASTRA_CHECKPOINT_INVALID");
    rejected(
        save_owned(&db, "not-saved", "user"),
        "MASTRA_CHECKPOINT_INVALID",
    );
    assert_eq!(scalar::<i64>(&db, "SELECT count(*) FROM chat_messages"), 0);
    assert_eq!(body(&db, 1), raw);
    assert!(scalar::<String>(&db, "SELECT checkpoint FROM agent_runs").contains("D800"));
    finish_run_without_messages(&db, "m", "owner", 0, TerminalOutcome::UserStop).unwrap();
    assert!(scalar::<bool>(
        &db,
        "SELECT checkpoint IS NULL FROM agent_runs"
    ));
    let db = started();
    execute(&db, "UPDATE agent_runs SET checkpoint='{}'");
    rejected(open(&db, opening(1)), "MASTRA_CHECKPOINT_INVALID");
    rejected(
        persist_mastra_step(&db, "owner", step(1)),
        "MASTRA_CHECKPOINT_INVALID",
    );
    assert_eq!(
        scalar::<i64>(&db, "SELECT count(*) FROM mastra_message_parts"),
        0
    );
}

#[test]
fn 欄を閉じる起点区画読んだ項目と今の形() {
    let db = current_schema_memory().unwrap();
    seed_sessions(&db);
    for key in [
        "mentionedSceneIds",
        "mentionedCodexIds",
        "commandInstruction",
        "createdAt",
        "sdkMessageId",
        "citations",
        "toolCalls",
        "tokensIn",
        "tokensOut",
        "cost",
        "instructions",
        "tools",
        "fingerprint",
        "name",
        "body",
    ] {
        let mut input = initial();
        input["origin"][key] = json!("private");
        rejected(begin(&db, &input), "AGENT_RUN_CHECKPOINT_INVALID");
    }
    for key in [
        "turnId",
        "lastStep",
        "counts",
        "writtenMessageIds",
        "v",
        "route",
    ] {
        let mut input = initial();
        input[key] = json!(1);
        rejected(begin(&db, &input), "AGENT_RUN_CHECKPOINT_INVALID");
    }
    begin(&db, &initial()).unwrap();
    let mut batch = json!(step(1));
    batch["calls"][0]["exposure"] = json!([]);
    assert!(persist_mastra_step(&db, "owner", serde_json::from_value(batch).unwrap()).is_err());
    for path in [
        "/response/blocks/0",
        "/response/blocks/1",
        "/response/blocks/2",
        "/calls/0",
        "/counts",
    ] {
        let mut input = opening(1);
        input.pointer_mut(path).unwrap()["body"] = json!("private");
        assert!(open(&db, input).is_err());
    }
    for path in ["/response/blocks/1/id", "/calls/0/toolCallId"] {
        let mut input = opening(1);
        *input.pointer_mut(path).unwrap() = json!("next");
        assert!(open(&db, input).is_err());
    }
    open(&db, opening(1)).unwrap();
    for path in [
        "/exposure/0",
        "/exposure/0/appliedPhases/0",
        "/sourceBasis/0",
    ] {
        let mut input = filling(1);
        input.pointer_mut(path).unwrap()["name"] = json!("private");
        assert!(fill(&db, input).is_err());
    }
}

#[test]
fn 壊れた行になる深さの引数や結果は保存しない() {
    let db = started();
    let deep = (0..124).fold(json!("private-deep"), |v, _| Value::Array(vec![v]));
    let mut first = opening(1);
    first["calls"][0]["args"]["deep"] = deep.clone();
    let before = changes(&db);
    rejected(open(&db, first), "MASTRA_STEP_BODY_INVALID");
    assert_eq!(changes(&db), before);
    open(&db, opening(1)).unwrap();
    let mut result = filling(1);
    result["result"] = deep;
    let before = changes(&db);
    rejected(fill(&db, result), "MASTRA_STEP_BODY_INVALID");
    assert_eq!(changes(&db), before);
    assert!(read_open(&db, 1).unwrap().is_some());
}

#[test]
fn 上限ちょうどと一超過の引数と段と呼び出し() {
    for (limit, kind) in [
        (256 * 1024, "args"),
        (8 * 1024 * 1024, "parts"),
        (512, "calls"),
    ] {
        let db = started();
        let base = if kind == "parts" {
            let sample = started();
            open(&sample, opening(1)).unwrap();
            body(&sample, 1).len() - "private-text".len()
        } else {
            r#"{"body":""}"#.len()
        };
        for extra in [1, 0] {
            let mut input = opening(1);
            match kind {
                "calls" => {
                    for i in 2..limit + extra {
                        input["calls"]
                            .as_array_mut()
                            .unwrap()
                            .push(json!({"toolCallId":i.to_string(),"toolName":"read","args":{}}));
                        input["response"]["blocks"]
                            .as_array_mut()
                            .unwrap()
                            .push(json!({"type":"tool_use","id":i.to_string()}));
                    }
                }
                "args" => {
                    input["calls"][0]["args"]["body"] = json!("a".repeat(limit + extra - base))
                }
                _ => {
                    input["response"]["blocks"][2]["content"] =
                        json!("b".repeat(limit + extra - base))
                }
            }
            let before = changes(&db);
            let result = open(&db, input);
            if extra == 1 {
                assert!(result.is_err(), "{kind}");
                assert_eq!(changes(&db), before);
            } else {
                result.unwrap();
            }
        }
        if kind == "parts" {
            assert_eq!(body(&db, 1).len(), limit);
            let before = changes(&db);
            assert!(fill(&db, filling(1)).is_err());
            assert_eq!(changes(&db), before);
        }
    }
}

#[test]
fn 上限ちょうどと一超過の依頼文と項目と版とcheckpoint() {
    let db = current_schema_memory().unwrap();
    seed_sessions(&db);
    let mut input = initial();
    for extra in [1, 0] {
        input["origin"]["request"] = json!("r".repeat(256 * 1024 + extra));
        if extra == 1 {
            assert!(begin(&db, &input).is_err());
        }
    }
    for extra in [1, 0] {
        input["origin"]["injectedItems"] = json!(vec![item(); 4096 + extra]);
        if extra == 1 {
            assert!(begin(&db, &input).is_err());
        }
    }
    begin(&db, &input).unwrap();
    open(&db, opening(1)).unwrap();
    let mut result = filling(1);
    result["exposure"] = json!(vec![item(); 4097]);
    let before = changes(&db);
    assert!(fill(&db, result.clone()).is_err());
    result["exposure"].as_array_mut().unwrap().pop();
    result["exposure"][0]["appliedPhases"] = json!(vec![item()["appliedPhases"][0].clone(); 513]);
    assert!(fill(&db, result.clone()).is_err());
    assert_eq!(changes(&db), before);
    result["exposure"][0]["appliedPhases"]
        .as_array_mut()
        .unwrap()
        .pop();
    fill(&db, result).unwrap();
    let mut cp = checkpoint(&db);
    // 末尾に ,"fit" がちょうど入る大きさまで、既存の ID を詰める。
    cp["writtenMessageIds"] = json!([]);
    let pad = runs::MAX_CHECKPOINT_BYTES - serde_json::to_vec(&cp).unwrap().len() - 6;
    let mut ids: Vec<_> = (0..pad / 259 - 1).map(|i| format!("{i:0256}")).collect();
    let remaining = pad - ids.len() * 259 - 5;
    ids.push("x".repeat(remaining / 2));
    ids.push("y".repeat(remaining - remaining / 2));
    cp["writtenMessageIds"] = json!(ids);
    db.with_conn(|c| {
        Ok(c.execute(
            "UPDATE agent_runs SET checkpoint=?1,checkpoint_digest=?2",
            params![cp.to_string(), digest_value(&cp)],
        )?)
    })
    .unwrap();
    rejected(
        save_owned(&db, "over", "user"),
        "MASTRA_CHECKPOINT_TOO_LARGE",
    );
    assert_eq!(scalar::<i64>(&db, "SELECT count(*) FROM chat_messages"), 0);
    assert_eq!(checkpoint(&db), cp);
    save_owned(&db, "fit", "user").unwrap();
    assert_eq!(
        checkpoint(&db).to_string().len(),
        runs::MAX_CHECKPOINT_BYTES
    );
}

fn key(n: i64) -> MastraStepRead {
    scope(&step(n))
}
fn opening(n: i64) -> Value {
    let mut input = json!(key(n));
    input["sdkMessageId"] = json!("sdk-assistant");
    input["calls"] = json!([{"toolCallId":"read","toolName":"read_scene","args":{"body":"private-args"}},
        {"toolCallId":"next","toolName":"lookup","args":{}}]);
    input["response"] = json!({"blocks":[{"type":"thinking","content":"private-thinking","summary":"private-summary","signature":"private-signature"},
        {"type":"tool_use","id":"read"},{"type":"text","content":"private-text"},{"type":"tool_use","id":"next"}]});
    input["counts"] = json!({"tokensUsed":9,"limitNoticeSend":null});
    input
}
fn filling(n: i64) -> Value {
    let mut input = json!(key(n));
    input["toolCallId"] = json!("read");
    input["result"] = json!("private-result");
    input["sourceBasis"] = json!([{"sourceKind":"scene","sourceId":"scene","version":"7"}]);
    input["exposure"] = json!([item()]);
    input["counts"] = json!({"tokensUsed":12,"limitNoticeSend":3});
    input
}
fn second(n: i64) -> Value {
    let mut input = json!(key(n));
    input["toolCallId"] = json!("next");
    input["result"] = Value::Null;
    input["exposure"] = json!([]);
    input
}
fn open(db: &Database, input: Value) -> Result<MastraStepReceipt> {
    open_mastra_step(db, "owner", serde_json::from_value(input)?)
}
fn fill(db: &Database, input: Value) -> Result<MastraStepReceipt> {
    fill_mastra_step(db, "owner", serde_json::from_value(input)?)
}
fn close(db: &Database, n: i64) -> Result<MastraStepReceipt> {
    close_mastra_step(db, "owner", key(n))
}
fn read_open(db: &Database, n: i64) -> Result<Option<MastraStepWrite>> {
    read_open_mastra_step(db, "owner", key(n))
}
fn body(db: &Database, n: i64) -> String {
    scalar(
        db,
        &format!("SELECT parts_json FROM mastra_message_parts WHERE step_number={n}"),
    )
}
fn both(db: &Database) {
    for n in 1..=2 {
        open(db, opening(n)).unwrap();
        fill(db, filling(n)).unwrap();
        if n == 1 {
            fill(db, second(n)).unwrap();
            close(db, n).unwrap();
        }
    }
}

#[test]
fn 開く埋める閉じる順序と再送は段と数を二度変えない() {
    let db = started();
    save_owned(&db, "copy", "user").unwrap();
    assert!(read_open(&db, 1).unwrap().is_none());
    for result in [open(&db, opening(2)), fill(&db, filling(2)), close(&db, 2)] {
        rejected(result, "MASTRA_STEP_NUMBER_MISMATCH");
    }
    rejected(read_open(&db, 2), "MASTRA_STEP_NUMBER_MISMATCH");
    let receipt = open(&db, opening(1)).unwrap();
    assert_eq!(checkpoint(&db)["lastStep"], 0);
    assert_eq!(checkpoint(&db)["counts"], opening(1)["counts"]);
    assert!(read_mastra_step(&db, "owner", key(1)).unwrap().is_none());
    let pending = json!(read_open(&db, 1).unwrap().unwrap());
    assert_eq!(pending["response"], opening(1)["response"]);
    assert_eq!(pending["calls"][0]["state"], "call");
    assert_eq!(pending["calls"][0].get("result"), Some(&Value::Null));
    assert!(pending["calls"][0].get("exposure").is_none());
    assert!(persist_mastra_step(&db, "owner", step(1)).is_err());
    assert_eq!(fill(&db, filling(1)).unwrap(), receipt);
    rejected(close(&db, 1), "MASTRA_STEP_INCOMPLETE");
    let mut replay = filling(1);
    replay["counts"]["tokensUsed"] = json!(500);
    for closed in [false, true] {
        if closed {
            fill(&db, second(1)).unwrap();
            assert_eq!(close(&db, 1).unwrap(), receipt);
        }
        let before = changes(&db);
        assert_eq!(open(&db, opening(1)).unwrap(), receipt);
        assert_eq!(fill(&db, replay.clone()).unwrap(), receipt);
        if closed {
            close(&db, 1).unwrap();
            read_mastra_step(&db, "owner", key(1)).unwrap();
        } else {
            read_open(&db, 1).unwrap();
        }
        for (path, value) in [
            ("/result", Value::Null),
            ("/sourceBasis/0/version", json!("8")),
            ("/exposure/0/entryVersion", json!(4)),
        ] {
            let mut other = filling(1);
            *other.pointer_mut(path).unwrap() = value;
            rejected(fill(&db, other), "MASTRA_STEP_REPLAY_MISMATCH");
        }
        for path in [
            "/sdkMessageId",
            "/calls/0/toolName",
            "/calls/0/args/body",
            "/response/blocks/0/content",
        ] {
            let mut other = opening(1);
            *other.pointer_mut(path).unwrap() = json!("different");
            rejected(open(&db, other), "MASTRA_STEP_REPLAY_MISMATCH");
        }
        assert_eq!(changes(&db), before);
    }
    let read = json!(read_mastra_step(&db, "owner", key(1)).unwrap().unwrap());
    assert_eq!(read["calls"][0]["result"], "private-result");
    assert_eq!(read["calls"][1]["result"], Value::Null);
    assert_eq!(read["calls"][1]["state"], "result");
    assert_eq!(read["calls"][1]["exposure"], json!([]));
    assert_eq!(read["response"], opening(1)["response"]);
    let cp = checkpoint(&db);
    assert_eq!(cp["lastStep"], 1);
    assert_eq!(cp["origin"], initial()["origin"]);
    assert_eq!(cp["counts"], filling(1)["counts"]);
    assert_eq!(cp["writtenMessageIds"], json!(["copy"]));
    persist_mastra_step(&db, "owner", step(2)).unwrap();
    assert_eq!(checkpoint(&db)["counts"], cp["counts"]);
    for result in [open(&db, opening(1)), fill(&db, filling(1)), close(&db, 1)] {
        assert!(result.is_err());
    }
    for result in [open(&db, opening(2)), fill(&db, filling(2)), close(&db, 2)] {
        rejected(result, "MASTRA_STEP_REPLAY_MISMATCH");
    }
}

#[test]
fn 開く埋める閉じるには同じ持ち主と旗と実行中の回と返答番号が要る() {
    let db = started();
    let mut wrong = opening(1);
    wrong["sdkMessageId"] = json!("wrong");
    assert!(open(&db, wrong).is_err());
    let other = fixture();
    let mut no_counts = opening(1);
    no_counts.as_object_mut().unwrap().remove("counts");
    assert!(open(&other, no_counts.clone()).is_err());
    execute(
        &other,
        "UPDATE agent_runs SET origin_assistant_message_id='sdk-assistant'",
    );
    assert!(open(&other, opening(1)).is_err());
    open(&other, no_counts).unwrap();
    assert!(fill(&other, filling(1)).is_err());
    start(&db, "l", "l-only", RunRoute::Mastra, false);
    open(&db, opening(1)).unwrap();
    fill(&db, filling(1)).unwrap();
    fill(&db, second(1)).unwrap();
    let denied = |owner: &str, scope: MastraStepRead| {
        let mut o = opening(1);
        let mut f = filling(1);
        for (k, v) in json!(scope).as_object().unwrap() {
            o[k] = v.clone();
            f[k] = v.clone();
        }
        assert!(open_mastra_step(&db, owner, serde_json::from_value(o).unwrap()).is_err());
        assert!(fill_mastra_step(&db, owner, serde_json::from_value(f).unwrap()).is_err());
        assert!(close_mastra_step(&db, owner, scope.clone()).is_err());
        assert!(read_open_mastra_step(&db, owner, scope).is_err());
    };
    denied("foreign", key(1));
    for other in [
        MastraStepRead {
            project_id: "q".into(),
            ..key(1)
        },
        MastraStepRead {
            chat_session_id: "other".into(),
            ..key(1)
        },
        MastraStepRead {
            turn_id: "other".into(),
            ..key(1)
        },
        MastraStepRead {
            run_id: "l".into(),
            chat_session_id: "l-only".into(),
            ..key(1)
        },
    ] {
        denied("owner", other);
    }
    let before = checkpoint(&db);
    for status in ["waiting_approval", "waiting_user", "interrupted"] {
        execute(
            &db,
            &format!("UPDATE agent_runs SET status='{status}',origin_assistant_message_id='{status}' WHERE run_id='m'"),
        );
        denied("owner", key(1));
        let saved = save_owned(&db, status, "assistant").unwrap();
        assert_eq!(saved["refusedNewMessages"], 1);
        assert_eq!(checkpoint(&db), before);
    }
    runs::discard_run(&db, "m", "owner", 0).unwrap();
    denied("owner", key(1));
}

#[test]
fn processを落としても読めるのは試験専用の引継ぎ後の持ち主だけ() {
    let dir = temp_workspace();
    let path = dir.join("grimodex.db");
    let db = Database::new(&path).unwrap();
    db.migrate().unwrap();
    seed_sessions(&db);
    let lease = runs::try_lock_owner(&dir, "owner").unwrap();
    let routes = runs::ResumeRoutes::SyntheticMemoryRun("m".into());
    runs::start_checkpoint_with_routes(&db, &run(), &initial(), "digest", &routes).unwrap();
    open(&db, opening(1)).unwrap();
    fill(&db, filling(1)).unwrap();
    let saved = read_open(&db, 1).unwrap().unwrap();
    drop(db);
    drop(lease);
    let db = Database::new(&path).unwrap();
    let recovered = runs::recover_owner(&db, &dir, "owner", 0, &[]).unwrap();
    let claim = || runs::ClaimRequest {
        run_id: "m",
        old_owner: "owner",
        new_owner: "next",
        expected_version: recovered[0].version,
        request_id: "req",
        gate: runs::ResumeGate::Allowed,
        answer: None,
    };
    rejected(runs::claim_run(&db, claim()), "AGENT_RUN_NOT_RESUMABLE");
    runs::claim_run_with_routes(&db, claim(), &routes)
        .unwrap()
        .unwrap();
    rejected(read_open(&db, 1), "AGENT_RUN_OWNER_MISMATCH");
    assert_eq!(
        read_open_mastra_step(&db, "next", key(1)).unwrap(),
        Some(saved)
    );
    assert_eq!(checkpoint(&db)["origin"], initial()["origin"]);
    assert_eq!(checkpoint(&db)["counts"], filling(1)["counts"]);
    drop(db);
    std::fs::remove_dir_all(dir).unwrap();
}

const MARKERS: [&str; 9] = [
    "private-request",
    "private-active",
    "private-effective",
    "private-thinking",
    "private-summary",
    "private-signature",
    "private-text",
    "private-args",
    "private-result",
];

#[test]
fn 返事が終われば消える完了失敗停止回収破棄置き換え() {
    for path in ["complete", "fail", "stop", "recover", "discard", "replace"] {
        let db = started();
        both(&db);
        runs::append_tool_calls(
            &db,
            "m",
            "owner",
            vec![runs::LedgerEntry {
                tool_call_id: "next".into(),
                name: "delete_event".into(),
                canonical_args: json!({"eventId":"private-args"}),
                args_digest: "digest".into(),
                execution_id: "execution".into(),
                chat_message_id: "sdk-assistant".into(),
                main_owned_provenance_id: "provenance".into(),
                model: "model".into(),
                capability_state: runs::CapabilityState::NotIssued,
                execution_state: runs::ExecutionState::Pending,
            }],
        )
        .unwrap();
        let ledger = || {
            scalar::<String>(
                &db,
                "SELECT tool_call_ledger FROM agent_runs WHERE run_id='m'",
            )
        };
        assert!(ledger().contains("private-args"));
        save_owned(&db, "copy", "user").unwrap();
        match path {
            "discard" | "replace" => {
                runs::interrupt_run(
                    &db,
                    "m",
                    "owner",
                    ActiveStatus::Running,
                    0,
                    runs::InterruptReason::AppShutdown,
                )
                .unwrap();
                assert!(ledger().contains("private-args"));
                if path == "discard" {
                    runs::discard_run(&db, "m", "owner", 1).unwrap();
                } else {
                    runs::start_superseding_run(
                        &db,
                        "m",
                        "owner",
                        1,
                        &run_start("replacement", "s", RunRoute::Mastra, true),
                    )
                    .unwrap();
                }
            }
            "fail" => {
                finish_run_without_messages(&db, "m", "owner", 0, TerminalOutcome::ProviderError)
                    .unwrap();
            }
            _ => {
                let target = if path == "stop" {
                    TerminalOutcome::UserStop
                } else {
                    TerminalOutcome::Completed
                };
                begin_finalizing(
                    &db,
                    "m",
                    "owner",
                    ActiveStatus::Running,
                    0,
                    target,
                    "sdk-assistant",
                )
                .unwrap();
                if path == "stop" {
                    assert!(runs::read_finalizing_origin(
                        &db,
                        std::path::Path::new("."),
                        "m",
                        Some("owner"),
                        0
                    )
                    .unwrap()
                    .origin
                    .is_none());
                }
                if path == "recover" {
                    runs::recover_finalizing(
                        &db,
                        "owner",
                        &runs::FinalizingEvidence {
                            run_id: "m",
                            version: 1,
                            user_message_complete: true,
                            assistant_message_complete: true,
                        },
                        runs::InterruptReason::AppShutdown,
                        None,
                    )
                    .unwrap();
                } else {
                    finish_finalizing(&db, "m", "owner", 1).unwrap();
                }
            }
        }
        assert!(scalar::<bool>(&db,"SELECT checkpoint IS NULL AND checkpoint_digest IS NULL FROM agent_runs WHERE run_id='m'"));
        assert_eq!(ledger(), "[]", "{path}");
        for n in 1..=2 {
            let raw = body(&db, n);
            assert!(MARKERS.iter().all(|s| !raw.contains(s)), "{path}");
            let row: Value = serde_json::from_str(&raw).unwrap();
            assert!(row.get("response").is_none());
            let first = &row["parts"][0]["toolInvocation"];
            assert_eq!(first["toolName"], "read_scene");
            assert_eq!(first["sourceBasis"], filling(n)["sourceBasis"]);
            assert_eq!(first["exposure"], json!([item()]), "{path}: step {n}");
            assert_eq!(first["args"], digest_value(&opening(n)["calls"][0]["args"]));
            assert_eq!(first["result"], digest_value(&json!("private-result")));
            assert_eq!(
                row["parts"][1]["toolInvocation"]["state"],
                if n == 1 { "result" } else { "call" }
            );
        }
    }
}

#[test]
fn 続けるための控えはバックアップに入らない会話削除でも消える() {
    for interrupted in [false, true] {
        let db = started();
        both(&db);
        if interrupted {
            runs::interrupt_run(
                &db,
                "m",
                "owner",
                ActiveStatus::Running,
                0,
                runs::InterruptReason::AppShutdown,
            )
            .unwrap();
        }
        let dir = temp_workspace();
        let file = dir.join("copy.db");
        let cp = checkpoint(&db);
        db.backup_to(&file).unwrap();
        let copy = Database::new(&file).unwrap();
        assert_eq!(
            scalar::<i64>(&copy, "SELECT count(*) FROM mastra_message_parts"),
            0
        );
        assert!(scalar::<bool>(&copy,"SELECT checkpoint IS NULL AND checkpoint_digest IS NULL AND status='interrupted' FROM agent_runs"));
        let bytes = std::fs::read(&file).unwrap();
        for marker in MARKERS {
            assert!(
                !bytes
                    .windows(marker.len())
                    .any(|part| part == marker.as_bytes()),
                "{marker}"
            );
        }
        assert_eq!(checkpoint(&db), cp);
        assert!(body(&db, 1).contains("private-result"));
        assert!(body(&db, 2).contains("private-thinking"));
        execute(&db, "DELETE FROM chat_sessions WHERE id='s'");
        assert_eq!(scalar::<i64>(&db, "SELECT count(*) FROM agent_runs"), 0);
        assert_eq!(
            scalar::<i64>(&db, "SELECT count(*) FROM mastra_message_parts"),
            0
        );
        drop(copy);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
