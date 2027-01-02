mod corrupt;
mod open;

use super::*;
use crate::chat_typed_writes::{self as chat, DeleteMessagesRequest};

fn seed_reply(db: &Database, session: &str, id: &str) {
    let project = if session == "foreign" { "q" } else { "p" };
    crate::mastra_memory::tests::start_memory_run(db, project, session, "prior");
    save_reply(db, session, id, "prior");
    // 過去の会話だけを残し、検査対象の回の控えと混ぜない。
    execute(db, "DELETE FROM agent_runs WHERE run_id='prior'");
}

fn save_reply(db: &Database, session: &str, id: &str, run: &str) {
    let calls = [json!({"id":"argmark"}), json!({})]
        .into_iter()
        .enumerate()
        .map(|(i, args)| {
            json!({"state":"result","toolCallId":format!("call-{i}"),
            "toolName":"read_scene","args":args,"result":format!("resultmark{i}")})
        })
        .collect::<Vec<_>>();
    let saved = crate::mastra_memory::message_write_with_owner(
        db,
        MessageWriteCommand::Save {
            run_id: Some(run.into()),
            turn_id: Some("turn".into()),
            messages: vec![MemoryMessageInput {
                id: id.into(),
                thread_id: session.into(),
                role: "assistant".into(),
                created_at: "2026-11-29T00:00:00Z".into(),
                content: json!({"format":2,"toolInvocations":calls,
                    "metadata":{"visible":true},"parts":[
                    {"type":"reasoning","reasoning":"partthought"},
                    {"type":"text","text":format!("answer{id}")},
                    {"type":"tool-invocation","toolInvocation":calls[0]},
                    {"type":"tool-invocation","toolInvocation":calls[1]}],"reasoning":"legacythought"}),
                is_injected: false,
                previously_stored: false,
                observation_cycles: Default::default(),
                expected_seed_digest: None,
            }],
        },
        Some("owner"),
    )
    .unwrap();
    assert_eq!(saved["messages"][0]["id"], id);
}

fn history() -> Database {
    let db = current_schema_memory().unwrap();
    seed_sessions(&db);
    start(&db, "prior", "s", RunRoute::Mastra, true);
    save_row(&db, "old-user", "user", "prior").unwrap();
    save_reply(&db, "s", "old", "prior");
    execute(&db, "DELETE FROM agent_runs WHERE run_id='prior'");
    seed_reply(&db, "other", "neighbor");
    seed_reply(&db, "foreign", "outside");
    begin(&db, &initial()).unwrap();
    save_reply(&db, "s", "new", "m");
    db
}

fn rows(db: &Database, filter: &str) -> String {
    scalar(db, &format!(
        "SELECT json_group_array(json_array(id,session_id,role,content,metadata,parts_json) ORDER BY id)
           FROM chat_messages LEFT JOIN mastra_message_parts ON id=message_id WHERE {filter}"
    ))
}

fn parts(db: &Database, id: &str) -> String {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT parts_json FROM mastra_message_parts WHERE message_id=?1",
            [id],
            |r| r.get(0),
        )?)
    })
    .unwrap()
}

fn without_reasoning(db: &Database, id: &str) -> String {
    let mut content: Value = serde_json::from_str(&parts(db, id)).unwrap();
    assert_eq!(
        content.as_object_mut().unwrap().remove("reasoning"),
        Some(json!("legacythought"))
    );
    assert_eq!(
        content["parts"].as_array_mut().unwrap().remove(0)["type"],
        "reasoning"
    );
    for (i, args) in [json!({"id":"argmark"}), json!({})].into_iter().enumerate() {
        let call = &content["parts"][i + 1]["toolInvocation"];
        assert_eq!(call, &content["toolInvocations"][i]);
        assert_eq!(call["args"], args);
        assert_eq!(
            call["result"],
            digest_value(&json!(format!("resultmark{i}")))
        );
    }
    content.to_string()
}

fn observe(db: &Database, source: Option<&str>) {
    db.with_conn(|c| {
        c.execute(
            "INSERT INTO mastra_observational_memory
             (id,scope,thread_id,resource_id,created_at,updated_at,origin_type,generation_count,
              active_observations,observed_message_ids_json)
             VALUES('summary','thread','s','resource','2026-01-01','2026-01-01','initial',0,?1,?2)",
            params![
                if source == Some("old") {
                    "answerold"
                } else {
                    "answernew"
                },
                source.map(|id| json!([id]).to_string())
            ],
        )?;
        Ok(())
    })
    .unwrap();
}

fn interrupt(db: &Database) {
    runs::interrupt_run(
        db,
        "m",
        "owner",
        ActiveStatus::Running,
        0,
        runs::InterruptReason::AppShutdown,
    )
    .unwrap();
}

fn finalizing(db: &Database) {
    begin_finalizing(
        db,
        "m",
        "owner",
        ActiveStatus::Running,
        0,
        TerminalOutcome::Completed,
        "sdk-assistant",
    )
    .unwrap();
}

fn discard(db: &Database, replace: bool) -> Result<runs::RunState> {
    if replace {
        let result = runs::start_superseding_run(
            db,
            "m",
            "owner",
            1,
            &run_start("next", "s", RunRoute::Mastra, true),
        )?;
        assert!(!result.started.message_cleanup_incomplete);
        Ok(result.discarded)
    } else {
        runs::discard_run(db, "m", "owner", 1)
    }
}

fn recover(db: &Database) -> runs::RecoveryOutcome {
    runs::recover_finalizing(
        db,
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
    .unwrap()
    .outcome
}

fn next_writes(db: &Database, already_started: bool) {
    if !already_started {
        start(db, "next", "s", RunRoute::Mastra, true);
    }
    save_row(db, "sent", "user", "next").unwrap();
    save_reply(db, "s", "edited", "next");
    save_row(db, "edited", "assistant", "next").unwrap();
    assert!(scalar::<bool>(
        db,
        "SELECT content='ordinary' FROM chat_messages WHERE id='edited'"
    ));
    db.execute(
        "UPDATE projects SET title='updated' WHERE id='p'",
        &[],
        "run",
    )
    .unwrap();
    assert_eq!(
        chat::delete_messages(
            db,
            DeleteMessagesRequest {
                project_id: "p".into(),
                session_id: "s".into(),
                message_ids: vec!["sent".into(), "edited".into()]
            }
        )
        .unwrap()
        .deleted,
        2
    );
}

#[test]
fn 記憶の新規行を実行中だけ控え待機中と終了処理中と中断中は拒む() {
    for state in [
        "running",
        "waiting_user",
        "waiting_approval",
        "finalizing",
        "interrupted",
    ] {
        let db = started();
        if state == "finalizing" {
            finalizing(&db);
        } else {
            execute(&db, &format!("UPDATE agent_runs SET status='{state}'"));
        }
        let saved = save_owned(&db, "sdk-assistant", "assistant").unwrap();
        if state != "running" {
            assert_eq!(saved["refusedNewMessages"], 1);
            assert!(checkpoint(&db).get("writtenMessageIds").is_none());
        } else {
            assert_eq!(
                checkpoint(&db)["writtenMessageIds"],
                json!(["sdk-assistant"])
            );
        }
    }
}

#[test]
fn 破棄と置き換えは起点と以前の行を保ち控えの行だけを連鎖削除する() {
    for replace in [false, true] {
        for origin in [false, true] {
            let db = history();
            if origin {
                save_owned(&db, "origin-user", "user").unwrap();
            }
            save_owned(&db, "copy", "user").unwrap();
            execute(
                &db,
                "INSERT INTO mastra_memory_vectors(index_name,id,vector,message_id)
                VALUES('memory','chunk',x'00000000','new');",
            );
            let keep = "id NOT IN ('copy','new')";
            let before = rows(&db, keep);
            let cp = checkpoint(&db);
            if origin {
                assert_eq!(
                    cp["writtenMessageIds"],
                    json!(["new", "origin-user", "copy"])
                );
            }
            let all = rows(&db, "1");
            interrupt(&db);
            assert_eq!(checkpoint(&db), cp);
            assert_eq!(rows(&db, "1"), all);
            let state = discard(&db, replace).unwrap();
            assert_eq!(state.status, "discarded");
            assert!(!state.message_cleanup_incomplete);
            assert_eq!(rows(&db, "1"), before);
            assert_eq!(
                scalar::<i64>(
                    &db,
                    "SELECT count(*) FROM chat_messages WHERE id IN ('copy','origin-user')"
                ),
                i64::from(origin)
            );
            assert_eq!(
                scalar::<i64>(
                    &db,
                    "SELECT count(*) FROM mastra_message_parts WHERE message_id IN ('copy','new')"
                ),
                0
            );
            assert_eq!(
                scalar::<i64>(&db, "SELECT count(*) FROM mastra_memory_vectors"),
                0
            );
            assert!(scalar::<bool>(
                &db,
                "SELECT checkpoint IS NULL FROM agent_runs WHERE run_id='m'"
            ));
            next_writes(&db, replace);
        }
    }
}

#[test]
fn author_discard_は中断後の通常破棄と同じく依頼文を残して記憶の途中の返答を消す() {
    let messages = |direct| {
        let db = started();
        save_owned(&db, "origin-user", "user").unwrap();
        save_owned(&db, "sdk-assistant", "assistant").unwrap();
        execute(
            &db,
            r#"UPDATE chat_messages SET metadata='{"resuming":true}' WHERE id='sdk-assistant';
               UPDATE agent_runs SET activity_at=datetime('now','-1800 seconds');"#,
        );
        assert_eq!(scalar::<i64>(&db, "SELECT count(*) FROM chat_messages"), 2);
        let request = rows(&db, "id='origin-user'");
        if direct {
            runs::discard_unfinished_by_author(&db, &temp_workspace(), "m", 0, false).unwrap();
            rejected(
                persist_mastra_step(&db, "owner", step(1)),
                "AGENT_RUN_TERMINAL",
            );
        } else {
            interrupt(&db);
            discard(&db, false).unwrap();
        }
        let remaining = rows(&db, "1");
        assert_eq!(remaining, request);
        remaining
    };
    assert_eq!(messages(true), messages(false));
}

#[test]
fn author_discard_は活動が新しくても持ち主と版と状態が合えば破棄する() {
    let db = started();
    let state = runs::discard_unfinished_by_author(&db, &temp_workspace(), "m", 0, false).unwrap();
    assert_eq!(state.status, "discarded");
    assert_eq!(
        scalar::<String>(&db, "SELECT status FROM agent_runs WHERE run_id='m'"),
        "discarded"
    );
}

#[test]
fn author_discard_は同じプロセスの持ち主と他の鍵とfinalizingを断り行を変えない() {
    let db = started();
    let ws = temp_workspace();
    rejected(
        runs::discard_unfinished_by_author(&db, &ws, "m", 0, true),
        "AGENT_RUN_OWNER_LOCK_BUSY",
    );
    let held = runs::try_lock_owner(&ws, "owner").unwrap();
    rejected(
        runs::discard_unfinished_by_author(&db, &ws, "m", 0, false),
        "AGENT_RUN_OWNER_LOCK_BUSY",
    );
    drop(held);
    assert_eq!(
        scalar::<String>(&db, "SELECT status FROM agent_runs WHERE run_id='m'"),
        "running"
    );
    finalizing(&db);
    let version = scalar::<i64>(&db, "SELECT version FROM agent_runs WHERE run_id='m'");
    rejected(
        runs::discard_unfinished_by_author(&db, &ws, "m", version, false),
        "AGENT_RUN_VERSION_OR_STATUS_MISMATCH",
    );
    assert_eq!(
        scalar::<String>(&db, "SELECT status FROM agent_runs WHERE run_id='m'"),
        "finalizing"
    );
}

#[test]
fn 読めない回の破棄は依頼文を残し途中の返答だけを消す() {
    let db = history();
    save_owned(&db, "origin-user", "user").unwrap();
    interrupt(&db);

    let state = runs::discard_run_reply_only(&db, "m", "owner", 1).unwrap();
    assert_eq!(state.status, "discarded");
    assert!(!state.message_cleanup_incomplete);
    assert_eq!(
        scalar::<String>(
            &db,
            "SELECT json_array(role,content) FROM chat_messages WHERE id='origin-user'"
        ),
        r#"["user","ordinary"]"#
    );
    assert_eq!(
        scalar::<i64>(
            &db,
            "SELECT count(*) FROM chat_messages WHERE id='origin-user'"
        ),
        1
    );
    assert_eq!(
        scalar::<i64>(&db, "SELECT count(*) FROM chat_messages WHERE id='new'"),
        0
    );
}

#[test]
fn 終端は生成中でも削除し要約は元の行か判別不能の時だけ消す() {
    for source in [Some("old"), Some("new"), None] {
        let db = history();
        observe(&db, source);
        execute(&db,"INSERT INTO nir1_generation_attempts(id,project_id,session_id,binding_json,payload_digest,input_digest,created_at_ms,expires_at_ms)
                       VALUES('attempt','p','s','{}','payload','input',1,2);
                     UPDATE mastra_message_parts SET parts_json=json_insert(parts_json,'$.parts[#]',json('{\"type\":\"data-om-status\"}')) WHERE message_id='old';");
        interrupt(&db);
        discard(&db, false).unwrap();
        assert_eq!(
            scalar::<i64>(&db, "SELECT count(*) FROM mastra_observational_memory"),
            i64::from(source == Some("old"))
        );
        assert_eq!(
            parts(&db, "old").contains("data-om-status"),
            source == Some("old")
        );
        assert!(!rows(&db, "1").contains("answernew"));
    }
}

#[test]
fn 破棄の削除と控えの消去は順序を守りどちらの失敗でも全て戻る() {
    let db = history();
    observe(&db, Some("new"));
    interrupt(&db);
    let cp = checkpoint(&db);
    let before = rows(&db, "1");
    for fail in [
        "AFTER DELETE ON chat_messages",
        "BEFORE UPDATE OF status ON agent_runs",
    ] {
        execute(
            &db,
            &format!("CREATE TRIGGER refusal {fail} BEGIN SELECT RAISE(ABORT,'fixture'); END;"),
        );
        assert!(discard(&db, false).is_err());
        assert_eq!(checkpoint(&db), cp);
        assert_eq!(rows(&db, "1"), before);
        assert_eq!(
            scalar::<String>(&db, "SELECT status FROM agent_runs"),
            "interrupted"
        );
        assert_eq!(
            scalar::<String>(
                &db,
                "SELECT active_observations FROM mastra_observational_memory"
            ),
            "answernew"
        );
        execute(&db, "DROP TRIGGER refusal");
    }
    execute(
        &db,
        "CREATE TRIGGER check_order BEFORE UPDATE OF checkpoint ON agent_runs
         WHEN NEW.checkpoint IS NULL AND EXISTS(SELECT 1 FROM chat_messages WHERE id='new')
         BEGIN SELECT RAISE(ABORT,'order'); END;",
    );
    discard(&db, false).unwrap();
}

#[test]
fn 完了失敗停止回収は考えだけ除き本文と道具の字句と要約を保つ() {
    for path in ["complete", "fail", "stop", "recover"] {
        let db = history();
        observe(&db, Some("new"));
        save_owned(&db, "origin-user", "user").unwrap();
        save_reply(&db, "s", "thought", "m");
        execute(
            &db,
            r#"UPDATE mastra_message_parts SET parts_json='{"format":2,"parts":[{"type":"reasoning","reasoning":"partthought"}]}' WHERE message_id='thought';
                       UPDATE chat_messages SET content='' WHERE id='thought';"#,
        );
        let before = rows(&db, "id NOT IN ('new','thought')");
        let expected = without_reasoning(&db, "new");
        if matches!(path, "complete" | "recover") {
            finalizing(&db);
        }
        if path == "recover" {
            assert_eq!(
                recover(&db),
                runs::RecoveryOutcome::Finalized {
                    status: "completed".into(),
                    message_cleanup_incomplete: false
                }
            );
        } else {
            let state = match path {
                "complete" => finish_finalizing(&db, "m", "owner", 1),
                "fail" => finish_run_without_messages(
                    &db,
                    "m",
                    "owner",
                    0,
                    TerminalOutcome::ProviderError,
                ),
                _ => finish_run_without_messages(&db, "m", "owner", 0, TerminalOutcome::UserStop),
            }
            .unwrap();
            assert!(!state.message_cleanup_incomplete);
        }
        assert_eq!(rows(&db, "id NOT IN ('new','thought')"), before);
        assert_eq!(parts(&db, "new"), expected);
        assert_eq!(
            serde_json::from_str::<Value>(&parts(&db, "thought")).unwrap()["parts"],
            json!([])
        );
        let kept = rows(&db, "id IN ('new','thought')");
        assert!(!kept.contains("partthought") && !kept.contains("legacythought"));
        assert!(scalar::<bool>(
            &db,
            r#"SELECT content='answernew' AND metadata='{"visible":true}' FROM chat_messages WHERE id='new'"#
        ));
        assert_eq!(
            scalar::<String>(
                &db,
                "SELECT active_observations FROM mastra_observational_memory"
            ),
            "answernew"
        );
        next_writes(&db, false);
    }
}
