use super::*;

const REASONING: &str = "sample-reasoning-placeholder";

fn message(id: &str) -> Value {
    json!({"id":id,"threadId":"s","role":"assistant","createdAt":"2026-11-29T00:00:00Z",
        "content":{"format":2,"parts":[{"type":"reasoning","reasoning":REASONING},
        {"type":"text","text":"answer"}]}})
}

fn keyed(messages: Value) -> Value {
    json!({"operation":"save","runId":"m","turnId":"turn","messages":messages})
}

fn write(db: &Database, payload: Value, owner: &str) -> Value {
    crate::mastra_memory::message_write_with_owner(
        db,
        serde_json::from_value(payload).unwrap(),
        Some(owner),
    )
    .unwrap()
}

fn refused() -> Value {
    json!({"messages":[],"refusedNewMessages":1})
}

fn assert_empty(db: &Database) {
    assert_eq!(scalar::<i64>(db, "SELECT count(*) FROM chat_messages"), 0);
    assert_eq!(
        scalar::<i64>(db, "SELECT count(*) FROM mastra_message_parts"),
        0
    );
}

#[test]
fn 待機中の自分の返答は破棄で消える() {
    for state in ["waiting_user", "waiting_approval"] {
        let db = started();
        save_owned(&db, "sdk-assistant", "assistant").unwrap();
        execute(&db, &format!("UPDATE agent_runs SET status='{state}'"));
        assert_eq!(save_owned(&db, "late", "assistant").unwrap(), refused());
        assert_eq!(
            checkpoint(&db)["writtenMessageIds"],
            json!(["sdk-assistant"])
        );
        execute(&db, "UPDATE agent_runs SET status='interrupted'");
        runs::discard_run(&db, "m", "owner", 0).unwrap();
        assert_empty(&db);
    }
}

#[test]
fn 同じ会話の別の窓の行は破棄後も残る() {
    for state in ["running", "waiting_user", "waiting_approval", "finalizing"] {
        let db = current_schema_memory().unwrap();
        seed_sessions(&db);
        start(&db, "other", "s", RunRoute::Mastra, true);
        save_row(&db, "other-window", "assistant", "other").unwrap();
        finish_run_without_messages(&db, "other", "owner", 0, TerminalOutcome::Completed).unwrap();
        begin(&db, &initial()).unwrap();
        save_owned(&db, "sdk-assistant", "assistant").unwrap();
        if state == "finalizing" {
            begin_finalizing(
                &db,
                "m",
                "owner",
                ActiveStatus::Running,
                0,
                TerminalOutcome::Completed,
                "sdk-assistant",
            )
            .unwrap();
        } else {
            execute(
                &db,
                &format!("UPDATE agent_runs SET status='{state}' WHERE run_id='m'"),
            );
        }
        assert_eq!(
            save_row(&db, "late", "assistant", "other").unwrap(),
            refused()
        );
        assert_eq!(
            checkpoint(&db)["writtenMessageIds"],
            json!(["sdk-assistant"])
        );
        execute(
            &db,
            "UPDATE agent_runs SET status='interrupted' WHERE run_id='m'",
        );
        runs::discard_run(&db, "m", "owner", i64::from(state == "finalizing")).unwrap();
        assert_eq!(
            scalar::<String>(&db, "SELECT group_concat(id) FROM chat_messages"),
            "other-window"
        );
    }
}

#[test]
fn 取り込み済みの質問と次の返答を一緒に保存する() {
    let db = started();
    save_owned(&db, "question", "user").unwrap();
    execute(&db, "INSERT INTO nir1_generation_message_versions(id,project_id,session_id,message_id,origin,body_digest,created_at_ms)
        VALUES ('v','p','s','question','human','sha256:test',1);
        DELETE FROM chat_messages WHERE id='question';");
    let mut question = message("question");
    question["role"] = json!("user");
    question["previouslyStored"] = json!(true);
    let saved = write(&db, keyed(json!([question, message("next")])), "owner");
    assert_eq!(saved["refusedNewMessages"], 1);
    assert_eq!(saved["messages"][0]["id"], "next");
    assert_eq!(
        scalar::<String>(&db, "SELECT group_concat(id) FROM chat_messages"),
        "next"
    );
}

#[test]
fn 編集と再生成の後は新しい行の本文を保つ() {
    for role in ["user", "assistant"] {
        let db = started();
        save_owned(&db, "old", role).unwrap();
        crate::chat_typed_writes::delete_messages_by_ids(
            &db,
            serde_json::from_value(json!({"messageIds":["old"]})).unwrap(),
        )
        .unwrap();
        save_owned(&db, "replacement", role).unwrap();
        let mut old = message("old");
        old["role"] = json!(role);
        old["previouslyStored"] = json!(true);
        assert_eq!(write(&db, keyed(json!([old])), "owner"), refused());
        let patch =
            json!({"operation":"update","messages":[{"id":"old","content":old["content"]}]});
        assert_eq!(write(&db, patch, "owner"), json!([]));
        assert_eq!(
            scalar::<String>(
                &db,
                "SELECT group_concat(id||':'||content) FROM chat_messages"
            ),
            "replacement:ordinary"
        );
    }
}

#[test]
fn 本文が更新された行への保存と更新は作者の文を保つ() {
    for (operation, parts) in [
        ("save", true),
        ("update", true),
        ("save", false),
        ("update", false),
    ] {
        let db = started();
        let mut old = message("reply");
        write(&db, keyed(json!([old])), "owner");
        execute(
            &db,
            "UPDATE chat_messages SET content='revision' WHERE id='reply'",
        );
        if !parts {
            execute(
                &db,
                "DELETE FROM mastra_message_parts WHERE message_id='reply'",
            );
        }
        old["previouslyStored"] = json!(true);
        let payload = if operation == "save" {
            keyed(json!([old]))
        } else {
            json!({"operation":"update","messages":[{"id":"reply","content":old["content"]}]})
        };
        write(&db, payload, "owner");
        assert_eq!(
            scalar::<String>(&db, "SELECT content FROM chat_messages WHERE id='reply'"),
            "revision",
            "{operation}"
        );
        let history = crate::mastra_memory::message_read(
            &db,
            serde_json::from_value(json!({"operation":"list","threadId":"s"})).unwrap(),
        )
        .unwrap();
        assert_eq!(
            history["messages"][0]["content"]["parts"][0]["text"],
            "revision"
        );
    }
}

#[test]
fn 鍵なしの保存は削除済みと新規の行を拒み既存行だけを更新する() {
    let db = started();
    let saved = write(
        &db,
        keyed(json!([message("read"), message("existing")])),
        "owner",
    );
    assert_eq!(saved["messages"].as_array().unwrap().len(), 2);
    execute(&db, "DELETE FROM chat_messages WHERE id='read'");
    let mut known = message("read");
    known["previouslyStored"] = json!(true);
    let mut existing = message("existing");
    existing["content"]["parts"][1]["text"] = json!("updated");
    let result = message_write(
        &db,
        serde_json::from_value(
            json!({"operation":"save","messages":[known,message("new"),existing]}),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(result["messages"].as_array().unwrap().len(), 1);
    assert_eq!(result["messages"][0]["id"], "existing");
    assert_eq!(result["refusedNewMessages"], 2);
    assert_eq!(
        scalar::<String>(
            &db,
            "SELECT group_concat(id||':'||content) FROM chat_messages"
        ),
        "existing:updated"
    );
    assert_eq!(
        checkpoint(&db)["writtenMessageIds"],
        json!(["read", "existing"])
    );
}

#[test]
fn 保存の鍵は一組で指定し所有者は引数に含めない() {
    let db = started();
    let request = keyed(json!([message("reply")]));
    for key in ["runId", "turnId"] {
        let mut invalid = request.clone();
        invalid.as_object_mut().unwrap().remove(key);
        assert!(message_write(&db, serde_json::from_value(invalid).unwrap()).is_err());
        let mut null_key = json!({"operation":"save","messages":[]});
        null_key[key] = Value::Null;
        assert!(serde_json::from_value::<MessageWriteCommand>(null_key).is_err());
    }
    let mut invalid = request.clone();
    invalid["owner"] = json!("owner");
    assert!(serde_json::from_value::<MessageWriteCommand>(invalid).is_err());
    assert_eq!(
        message_write(&db, serde_json::from_value(request).unwrap()).unwrap(),
        refused()
    );
    assert_empty(&db);
}

#[test]
fn 新規行の鍵と所有者と会話と作品を独立に照合する() {
    let db = started();
    let request = keyed(json!([message("reply")]));
    assert_eq!(write(&db, request.clone(), "another"), refused());
    for key in ["runId", "turnId"] {
        let mut other = request.clone();
        other[key] = json!("other");
        assert_eq!(write(&db, other, "owner"), refused());
    }
    let mut other = request.clone();
    other["messages"][0]["threadId"] = json!("other");
    assert_eq!(write(&db, other, "owner"), refused());
    execute(&db, "UPDATE agent_runs SET project_id='q' WHERE run_id='m'");
    assert_eq!(write(&db, request, "owner"), refused());
    assert_empty(&db);
    assert!(checkpoint(&db).get("writtenMessageIds").is_none());
}

#[test]
fn 実行中の記憶の回だけに新規行を控え鍵なしの保存は拒む() {
    let db = started();
    let result = write(&db, keyed(json!([message("running")])), "owner");
    assert!(result.get("refusedNewMessages").is_none());
    assert_eq!(result["messages"][0]["id"], "running");
    for status in ["waiting_user", "waiting_approval"] {
        execute(&db, &format!("UPDATE agent_runs SET status='{status}'"));
        assert_eq!(
            write(&db, keyed(json!([message(status)])), "owner"),
            refused()
        );
    }
    assert_eq!(checkpoint(&db)["writtenMessageIds"], json!(["running"]));
    execute(&db, "UPDATE agent_runs SET status='running'");
    begin_finalizing(
        &db,
        "m",
        "owner",
        ActiveStatus::Running,
        0,
        TerminalOutcome::Completed,
        "sdk-assistant",
    )
    .unwrap();
    let request = keyed(json!([message("reply")]));
    assert_eq!(write(&db, request.clone(), "owner"), refused());
    for route in [RunRoute::Legacy, RunRoute::Mastra] {
        let db = current_schema_memory().unwrap();
        seed_sessions(&db);
        start(&db, "m", "s", route, false);
        assert_eq!(write(&db, request.clone(), "owner"), refused());
        assert_empty(&db);
        let unkeyed = json!({"operation":"save", "messages":[message("reply")]});
        assert_eq!(write(&db, unkeyed, "owner"), refused());
        assert_empty(&db);
    }
}

#[test]
fn 中断中の新規行は破棄の前後の写しにも含めない() {
    let db = started();
    let dir = temp_workspace();
    let request = keyed(json!([message("reply")]));
    runs::interrupt_run(
        &db,
        "m",
        "owner",
        ActiveStatus::Running,
        0,
        runs::InterruptReason::RendererLost,
    )
    .unwrap();
    for stage in ["interrupted", "discarded"] {
        if stage == "discarded" {
            runs::discard_run(&db, "m", "owner", 1).unwrap();
        }
        assert_eq!(write(&db, request.clone(), "owner"), refused());
        assert_empty(&db);
        let path = dir.join(stage);
        db.backup_to(&path).unwrap();
        assert_empty(&Database::new(&path).unwrap());
        assert!(!std::fs::read(path)
            .unwrap()
            .windows(REASONING.len())
            .any(|w| w == REASONING.as_bytes()));
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn 同じ所有者の再開では元の回の鍵で新規行を控えて破棄する() {
    let db = current_schema_memory().unwrap();
    seed_sessions(&db);
    let routes = runs::ResumeRoutes::SyntheticMemoryRun("m".into());
    runs::start_checkpoint_with_routes(&db, &run(), &initial(), "digest", &routes).unwrap();
    let interrupt = |version| {
        runs::interrupt_run(
            &db,
            "m",
            "owner",
            ActiveStatus::Running,
            version,
            runs::InterruptReason::RendererLost,
        )
        .unwrap();
    };
    let request = keyed(json!([message("reply")]));
    interrupt(0);
    assert_eq!(write(&db, request.clone(), "owner"), refused());
    let claim = runs::ClaimRequest {
        run_id: "m",
        old_owner: "owner",
        new_owner: "owner",
        expected_version: 1,
        request_id: "claim",
        gate: runs::ResumeGate::Allowed,
        answer: None,
    };
    runs::claim_run_with_routes(&db, claim, &routes)
        .unwrap()
        .unwrap();
    let mut other = request.clone();
    other["turnId"] = json!("claim");
    assert_eq!(write(&db, other, "owner"), refused());
    let mut known = request.clone();
    known["messages"][0]["previouslyStored"] = json!(true);
    assert_eq!(write(&db, known, "owner"), refused());
    assert_empty(&db);
    let saved = write(&db, request, "owner");
    assert_eq!(saved["messages"][0]["id"], "reply");
    assert_eq!(checkpoint(&db)["writtenMessageIds"], json!(["reply"]));
    interrupt(2);
    runs::discard_run(&db, "m", "owner", 3).unwrap();
    assert_empty(&db);
}

#[test]
fn 置き換えた回と別の会話の保存と完了は独立する() {
    let db = started();
    runs::interrupt_run(
        &db,
        "m",
        "owner",
        ActiveStatus::Running,
        0,
        runs::InterruptReason::RendererLost,
    )
    .unwrap();
    let next = run_start("next", "s", RunRoute::Mastra, true);
    runs::start_superseding_run(&db, "m", "owner", 1, &next).unwrap();
    start(&db, "elsewhere", "other", RunRoute::Mastra, true);
    assert_eq!(
        write(&db, keyed(json!([message("reply")])), "owner"),
        refused()
    );
    assert_empty(&db);
    for (run_id, session) in [("next", "s"), ("elsewhere", "other")] {
        let mut request = keyed(json!([message(run_id)]));
        request["runId"] = json!(run_id);
        request["messages"][0]["threadId"] = json!(session);
        let saved = write(&db, request, "owner");
        assert_eq!(saved["messages"][0]["id"], run_id);
        db.with_conn(|c| {
            assert_eq!(written_message_ids(c, run_id).unwrap(), [run_id]);
            Ok(())
        })
        .unwrap();
        finish_run_without_messages(&db, run_id, "owner", 0, TerminalOutcome::Completed).unwrap();
    }
    start(&db, "again", "s", RunRoute::Mastra, true);
}

#[test]
fn 終端後の混在保存は既存行を更新し新規行の拒否だけ数える() {
    for outcome in [
        TerminalOutcome::Completed,
        TerminalOutcome::ProviderError,
        TerminalOutcome::UserStop,
    ] {
        let db = started();
        save_owned(&db, "stored", "assistant").unwrap();
        finish_run_without_messages(&db, "m", "owner", 0, outcome).unwrap();
        let mut existing = message("stored");
        existing["previouslyStored"] = json!(true);
        let mut injected = message("injected");
        injected["role"] = json!("user");
        injected["isInjected"] = json!(true);
        let mut ignored = message("ignored");
        ignored["role"] = json!("tool");
        let payload = keyed(json!([
            message("first"),
            injected,
            existing,
            ignored,
            message("last")
        ]));
        let saved = write(&db, payload, "owner");
        assert_eq!(saved["refusedNewMessages"], 2);
        assert_eq!(saved["messages"].as_array().unwrap().len(), 1);
        assert_eq!(saved["messages"][0]["id"], "stored");
        assert_eq!(
            scalar::<String>(&db, "SELECT group_concat(content) FROM chat_messages"),
            "answer"
        );
        let content = json!({"format":2,"parts":[{"type":"text","text":"updated"}]});
        let patch = json!({"operation":"update","messages":[
            {"id":"stored","content":content},{"id":"missing","content":content}]});
        let updated = write(&db, patch, "owner");
        assert_eq!(updated.as_array().unwrap().len(), 1);
        assert_eq!(updated[0]["id"], "stored");
        assert_eq!(
            scalar::<String>(&db, "SELECT group_concat(content) FROM chat_messages"),
            "updated"
        );
        assert_eq!(
            scalar::<String>(
                &db,
                "SELECT group_concat(message_id) FROM mastra_message_parts"
            ),
            "stored"
        );
    }
}
