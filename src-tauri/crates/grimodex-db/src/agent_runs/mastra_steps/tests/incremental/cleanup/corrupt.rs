use super::*;

#[test]
fn 破棄と置き換えは控えが読めなければ行を保ち結果で知らせる() {
    for raw in [
        "'private-invalid'",
        r#"'{"turnId":"turn","lastStep":0,"writtenMessageIds":1}'"#,
        r#"'{"turnId":"turn","lastStep":0,"writtenMessageIds":["new","\uD800"]}'"#,
        "CAST(checkpoint AS BLOB)",
        r#"'{}'"#,
    ] {
        for replace in [true, false] {
            let db = history();
            interrupt(&db);
            let expected = without_reasoning(&db, "new");
            execute(&db, &format!("UPDATE agent_runs SET checkpoint={raw}"));
            let result = discard(&db, replace).unwrap();
            assert!(result.message_cleanup_incomplete);
            assert_eq!(parts(&db, "new"), expected);
            assert!(scalar::<bool>(
                &db,
                "SELECT status='discarded' AND checkpoint IS NULL FROM agent_runs WHERE run_id='m'"
            ));
        }
    }
}

#[test]
fn 別の会話の番号は破棄と置き換えだけで知らせ存在しない番号は除外する() {
    for path in ["discard", "replace", "finish"] {
        for foreign in [false, true] {
            let db = history();
            let before = rows(&db, "id<>'new'");
            db.with_conn(|conn| {
                let mut cp = Checkpoint::load(conn, "m")?;
                let ids = cp.written_message_ids.as_mut().unwrap();
                ids.push("absent".into());
                if foreign {
                    ids.extend(["neighbor".into(), "outside".into()]);
                }
                cp.save(conn, "m", false)
            })
            .unwrap();
            if path == "finish" {
                let expected = without_reasoning(&db, "new");
                let state =
                    finish_run_without_messages(&db, "m", "owner", 0, TerminalOutcome::UserStop)
                        .unwrap();
                assert!(!state.message_cleanup_incomplete);
                assert_eq!(parts(&db, "new"), expected);
            } else {
                interrupt(&db);
                assert_eq!(
                    discard(&db, path == "replace")
                        .unwrap()
                        .message_cleanup_incomplete,
                    foreign
                );
                assert_eq!(rows(&db, "id='new'"), "[]");
            }
            assert_eq!(rows(&db, "id<>'new'"), before);
        }
    }
}

#[test]
fn 要約を消す時も読めない行は控えの番号でのみ削除する() {
    for raw in [
        r#"'{"parts":[{"type":"data-om-status"}]'"#,
        r#"CAST('{"parts":[{"type":"data-om-status"}]}' AS BLOB)"#,
        r#"'{"parts":[{"type":"text","text":"\ud800"},{"type":"data-om-status"}]}'"#,
    ] {
        let db = history();
        observe(&db, Some("new"));
        execute(
            &db,
            &format!(
                "PRAGMA ignore_check_constraints=ON;
            UPDATE mastra_message_parts SET parts_json={raw} WHERE message_id IN ('old','new');
            PRAGMA ignore_check_constraints=OFF;"
            ),
        );
        let preserved = "SELECT quote(parts_json) FROM mastra_message_parts WHERE message_id='old'";
        let before = scalar::<String>(&db, preserved);
        interrupt(&db);
        assert!(!discard(&db, false).unwrap().message_cleanup_incomplete);
        assert_eq!(scalar::<String>(&db, preserved), before);
        assert_eq!(rows(&db, "id='new'"), "[]");
        assert_eq!(
            scalar::<i64>(&db, "SELECT count(*) FROM mastra_observational_memory"),
            0
        );
    }
}

#[test]
fn 道具の数値とエスケープと空白は保存時の字句を保つ() {
    let db = history();
    let call = r#"{"args": {"n":1.00, "s":"\u0061"}, "result":"sha256:abc"}"#;
    let tool = format!(r#"{{"type":"tool-invocation","toolInvocation":{call}}}"#);
    let raw = format!(
        r#"{{"reasoning":"private","parts":[{{"type":"reasoning"}},{tool}],"toolInvocations":[{call}]}}"#
    );
    execute(
        &db,
        &format!("UPDATE mastra_message_parts SET parts_json='{raw}' WHERE message_id='new'"),
    );
    finalizing(&db);
    finish_finalizing(&db, "m", "owner", 1).unwrap();
    assert_eq!(
        parts(&db, "new"),
        format!(r#"{{"parts":[{tool}],"toolInvocations":[{call}]}}"#)
    );
}

#[test]
fn 控えが読めない時は破棄と完了の記録前に会話の考えだけを外し失敗なら戻す() {
    for complete in [false, true] {
        let db = history();
        observe(&db, Some("new"));
        reply(&db, "s", "broken");
        execute(
            &db,
            "PRAGMA ignore_check_constraints=ON;
            UPDATE mastra_message_parts SET parts_json='invalid' WHERE message_id='broken';
            PRAGMA ignore_check_constraints=OFF;
            UPDATE agent_runs SET checkpoint='invalid';",
        );
        if complete {
            finalizing(&db);
        } else {
            interrupt(&db);
        }
        let old = without_reasoning(&db, "old");
        let new = without_reasoning(&db, "new");
        let other = rows(&db, "id NOT IN ('old','new')");
        let all = rows(&db, "1");
        let finish = || {
            if complete {
                finish_finalizing(&db, "m", "owner", 1)
            } else {
                discard(&db, false)
            }
        };
        execute(&db,"CREATE TRIGGER refusal BEFORE UPDATE OF status ON agent_runs
           WHEN NOT EXISTS (SELECT 1 FROM mastra_message_parts WHERE message_id IN ('old','new') AND parts_json LIKE '%partthought%')
           BEGIN SELECT RAISE(ABORT,'fixture'); END;");
        assert!(finish().is_err());
        assert_eq!(rows(&db, "1"), all);
        assert_eq!(
            scalar::<String>(&db, "SELECT status FROM agent_runs"),
            if complete {
                "finalizing"
            } else {
                "interrupted"
            }
        );
        assert!(scalar::<bool>(
            &db,
            "SELECT checkpoint='invalid' AND version=1 FROM agent_runs"
        ));
        execute(&db, "DROP TRIGGER refusal");
        assert_eq!(finish().unwrap().message_cleanup_incomplete, !complete);
        assert_eq!(parts(&db, "old"), old);
        assert_eq!(parts(&db, "new"), new);
        assert!(scalar::<bool>(&db,"SELECT count(*)=2 FROM chat_messages WHERE id IN ('old','new') AND content='answer'||id"));
        assert_eq!(rows(&db, "id NOT IN ('old','new')"), other);
        assert_eq!(
            scalar::<i64>(&db, "SELECT count(*) FROM mastra_observational_memory"),
            1
        );
        let dir = temp_workspace();
        let file = dir.join("copy.db");
        db.backup_to(&file).unwrap();
        let copy = Database::new(&file).unwrap();
        assert_eq!(rows(&copy, "1"), rows(&db, "id<>'broken'"));
        assert_eq!(parts(&db, "broken"), "invalid");
        drop(copy);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
fn 会話の削除は控えが読めない回の行と要約と索引も消す() {
    let db = started();
    reply(&db, "s", "new");
    observe(&db, Some("new"));
    interrupt(&db);
    execute(&db, "UPDATE agent_runs SET checkpoint='invalid'");
    assert!(discard(&db, false).unwrap().message_cleanup_incomplete);
    let hits = "SELECT count(*) FROM chat_messages_fts WHERE chat_messages_fts MATCH 'answernew'";
    assert_eq!(scalar::<i64>(&db, hits), 1);
    assert!(parts(&db, "new").contains("answernew"));
    assert_eq!(
        chat::delete_session(
            &db,
            chat::DeleteSessionRequest {
                project_id: "p".into(),
                session_id: "s".into(),
            }
        )
        .unwrap()
        .deleted,
        1
    );
    assert_eq!(scalar::<i64>(&db, hits), 0);
    for table in [
        "chat_messages",
        "mastra_message_parts",
        "mastra_observational_memory",
    ] {
        assert_eq!(
            scalar::<i64>(&db, &format!("SELECT count(*) FROM {table}")),
            0
        );
    }
}

fn with_second_run(status: &str, unreadable: bool) -> Database {
    let db = history();
    interrupt(&db);
    execute(
        &db,
        "UPDATE agent_runs SET checkpoint='invalid',resumable=1,not_resumable_reason=NULL",
    );
    let second = RunStart {
        origin_user_message_id: "user2",
        origin_assistant_message_id: Some("assistant2"),
        ..run_start("second", "s", RunRoute::Mastra, true)
    };
    save(&db, "user2", "user").unwrap();
    reply(&db, "s", "assistant2");
    immediate(&db, |tx| {
        runs::insert_run(
            tx,
            &second,
            &runs::ResumeRoutes::SyntheticMemoryRun("second".into()),
        )
    })
    .unwrap();
    save_reply(&db, "s", "second-row", Some("second"));
    if status == "finalizing" {
        begin_finalizing(
            &db,
            "second",
            "owner",
            ActiveStatus::Running,
            0,
            TerminalOutcome::Completed,
            "assistant2",
        )
        .unwrap();
    } else {
        execute(
            &db,
            &format!("UPDATE agent_runs SET status='{status}' WHERE run_id='second'"),
        );
    }
    if unreadable {
        execute(
            &db,
            "UPDATE agent_runs SET checkpoint='invalid' WHERE run_id='second'",
        );
    }
    db
}

#[test]
fn 控えを読める別の回の起点と記録は再開可能な間は保つ() {
    for status in [
        "running",
        "waiting_user",
        "waiting_approval",
        "finalizing",
        "interrupted",
    ] {
        let db = with_second_run(status, false);
        let protected = "id IN ('user2','assistant2','second-row')";
        let before = rows(&db, protected);
        let old = without_reasoning(&db, "old");
        let new = without_reasoning(&db, "new");
        assert!(discard(&db, false).unwrap().message_cleanup_incomplete);
        assert_eq!(rows(&db, protected), before);
        assert_eq!(parts(&db, "old"), old);
        assert_eq!(parts(&db, "new"), new);
    }
}

#[test]
fn 別の中断した回がある時は切り分けられなければ知らせ最後の終端で外す() {
    for path in ["complete", "recover", "fail", "stop"] {
        for unreadable in [false, true] {
            let db = with_second_run("interrupted", unreadable);
            execute(
                &db,
                "UPDATE agent_runs SET status='running',version=0 WHERE run_id='m'",
            );
            let before = rows(&db, "1");
            let protected = "id IN ('user2','assistant2','second-row')";
            let keep = rows(&db, protected);
            let old = without_reasoning(&db, "old");
            let new = without_reasoning(&db, "new");
            let second = without_reasoning(&db, "second-row");
            if matches!(path, "complete" | "recover") {
                finalizing(&db);
            }
            if path == "recover" {
                assert_eq!(
                    recover(&db),
                    runs::RecoveryOutcome::Finalized {
                        status: "completed".into(),
                        message_cleanup_incomplete: unreadable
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
                    _ => {
                        finish_run_without_messages(&db, "m", "owner", 0, TerminalOutcome::UserStop)
                    }
                }
                .unwrap();
                assert_eq!(state.message_cleanup_incomplete, unreadable);
            }
            assert_eq!(rows(&db, protected), keep);
            if unreadable {
                assert_eq!(rows(&db, "1"), before);
                assert!(
                    runs::discard_run(&db, "second", "owner", 0)
                        .unwrap()
                        .message_cleanup_incomplete
                );
                assert_eq!(parts(&db, "second-row"), second);
            }
            assert_eq!(parts(&db, "old"), old);
            assert_eq!(parts(&db, "new"), new);
        }
    }
}

#[test]
fn 記憶を使わない回と控えのない回は記録を変更しない() {
    for (route, memory) in [
        (RunRoute::Legacy, false),
        (RunRoute::Mastra, false),
        (RunRoute::Mastra, true),
    ] {
        let db = current_schema_memory().unwrap();
        seed_sessions(&db);
        reply(&db, "s", "old");
        start(&db, "m", "s", route, memory);
        if !memory {
            execute(&db, "UPDATE agent_runs SET checkpoint='other-format'");
        }
        interrupt(&db);
        let before = rows(&db, "1");
        assert!(!discard(&db, false).unwrap().message_cleanup_incomplete);
        assert_eq!(rows(&db, "1"), before);
    }
}
