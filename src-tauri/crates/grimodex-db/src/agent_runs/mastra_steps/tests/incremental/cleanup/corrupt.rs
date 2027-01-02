use super::*;

#[test]
fn 返答の番号がなくても読める控えで破棄と完了と置き換えができる() {
    for path in ["discard", "complete", "replace"] {
        let db = history();
        execute(
            &db,
            "UPDATE agent_runs SET origin_assistant_message_id=NULL",
        );
        let state = if path == "complete" {
            let expected = without_reasoning(&db, "new");
            let state = finish_run_without_messages(
                &db,
                run().run_id,
                "owner",
                0,
                TerminalOutcome::Completed,
            )
            .unwrap();
            assert_eq!(state.status, "completed");
            assert_eq!(parts(&db, "new"), expected);
            state
        } else {
            interrupt(&db);
            let state = discard(&db, path == "replace").unwrap();
            assert_eq!(state.status, "discarded");
            assert_eq!(rows(&db, "id='new'"), "[]");
            state
        };
        assert!(!state.message_cleanup_incomplete);
    }
}

#[test]
fn 壊れた控えでは同じ会話の返答の番号と種別が合う行だけを破棄する() {
    for (id, update, delete) in [
        ("new", "metadata=NULL", false),
        ("new", "metadata='invalid'", false),
        ("new", r#"metadata='{"stopped":true}'"#, false),
        ("new", r#"metadata='{"resuming":true}'"#, true),
        (
            "new",
            r#"metadata='{"stop_reason":"approval_timeout"}'"#,
            true,
        ),
        ("new", "content='',metadata=NULL", true),
        ("new", r#"content='',metadata='{"resuming":true}'"#, true),
        (
            "new",
            r#"content='',metadata='{"runtime_error":"down"}'"#,
            false,
        ),
        (
            "new",
            r#"content='',metadata='{"tool_calls":[{"name":"create_snippet"}]}'"#,
            false,
        ),
        ("new", r#"content='',metadata='{"stopped":true}'"#, false),
        ("old-user", "content='',metadata=NULL", false),
        ("neighbor", "content='',metadata=NULL", false),
    ] {
        let db = history();
        save_owned(&db, "origin-user", "user").unwrap();
        interrupt(&db);
        execute(
            &db,
            &format!(
                "UPDATE chat_messages SET {update} WHERE id='{id}';
                 UPDATE agent_runs SET checkpoint='broken',origin_assistant_message_id='{id}'"
            ),
        );
        assert!(written_message_ids(&db.lock().unwrap(), run().run_id).is_none());
        let keep = rows(&db, if delete { "id<>'new'" } else { "1" });
        let state = runs::discard_run_reply_only(&db, run().run_id, "owner", 1).unwrap();
        assert_eq!(state.status, "discarded");
        assert!(!state.message_cleanup_incomplete);
        assert_eq!(rows(&db, "1"), keep);
        assert!(scalar::<bool>(
            &db,
            "SELECT content='ordinary' FROM chat_messages WHERE id='origin-user'"
        ));
        assert!(scalar::<bool>(
            &db,
            "SELECT checkpoint IS NULL FROM agent_runs"
        ));
    }
}

#[test]
fn 返答を空にしたら番号だけを控えて移行時に再試行する() {
    for broken in [true, false] {
        let db = history();
        interrupt(&db);
        if broken {
            execute(
                &db,
                r#"UPDATE chat_messages SET metadata='{"resuming":true}' WHERE id='new';
                   UPDATE agent_runs SET checkpoint='broken',origin_assistant_message_id='new'"#,
            );
        } else {
            execute(
                &db,
                "UPDATE agent_runs SET origin_assistant_message_id=NULL",
            );
        }
        execute(
            &db,
            "INSERT INTO chat_summaries(id,session_id,summary,source_msg_count) VALUES('legacy','s','answernew',1);
             INSERT INTO chat_summary_messages(summary_id,message_id) VALUES('legacy','new');
             UPDATE chat_messages SET is_summarized=1 WHERE id IN ('old','new');
             CREATE TRIGGER refusal BEFORE DELETE ON chat_messages BEGIN
             SELECT RAISE(ABORT,'NARRATIVE_CHANGE_FEED_DISCONTINUITY:fixture'); END;",
        );
        let state = runs::discard_run_reply_only(&db, run().run_id, "owner", 1).unwrap();
        assert!(state.message_cleanup_incomplete);
        assert!(scalar::<bool>(
            &db,
            "SELECT content='' AND metadata IS NULL FROM chat_messages WHERE id='new'"
        ));
        assert!(scalar::<bool>(
            &db,
            "SELECT NOT EXISTS(SELECT 1 FROM chat_summaries)
               AND NOT EXISTS(SELECT 1 FROM chat_messages WHERE is_summarized<>0)"
        ));
        assert_eq!(
            checkpoint(&db),
            json!({"turnId":"turn","lastStep":0,"writtenMessageIds":["new"]})
        );
        if broken {
            // 自動の再試行は読めない控えを残す（#2144 の保証）。専用の破棄の経路は、消せない時に読める控えを書く。
            migrate_with_broken_checkpoint(&db);
        }
        execute(&db, "DROP TRIGGER refusal");
        db.migrate().unwrap();
        assert_eq!(rows(&db, "id='new'"), "[]");
        assert!(scalar::<bool>(
            &db,
            "SELECT checkpoint IS NULL FROM agent_runs"
        ));
    }
}

fn migrate_with_broken_checkpoint(db: &Database) {
    let readable = checkpoint(db);
    execute(db, "UPDATE agent_runs SET checkpoint='broken'");
    db.migrate().unwrap();
    assert!(scalar::<bool>(
        db,
        "SELECT checkpoint='broken' FROM agent_runs"
    ));
    db.lock()
        .unwrap()
        .execute(
            "UPDATE agent_runs SET checkpoint=?1",
            [readable.to_string()],
        )
        .unwrap();
}

#[test]
fn 読めない控えの再試行は起点の返答もほかの空行も残す() {
    let db = history();
    save_reply(&db, "s", "another", run().run_id);
    execute(
        &db,
        "DELETE FROM mastra_message_parts WHERE message_id IN ('new','another');
         UPDATE chat_messages SET content='',metadata=NULL WHERE id IN ('new','another');
         UPDATE agent_runs SET status='discarded',terminal_reason='discarded_by_author',
            origin_assistant_message_id='new'",
    );
    let empty = "id IN ('new','another')";
    let before = rows(&db, empty);
    migrate_with_broken_checkpoint(&db);
    assert_eq!(rows(&db, empty), before);
    db.migrate().unwrap();
    assert_eq!(rows(&db, empty), "[]");
}

fn fail_checkpoint_read(db: &Database, target: &'static str, code: i32) {
    use rusqlite::{ffi, functions::FunctionFlags, Error};
    use std::sync::atomic::{AtomicUsize, Ordering};
    let conn = db.lock().unwrap();
    // UPDATE も仮想列を評価するため、仕掛けの確認と直後の控えの読み取りだけを失敗させる。
    let reads = AtomicUsize::new(0);
    conn.create_scalar_function(
        "fail_read",
        2,
        FunctionFlags::SQLITE_UTF8
            | FunctionFlags::SQLITE_DETERMINISTIC
            | FunctionFlags::SQLITE_INNOCUOUS,
        move |ctx| {
            if ctx.get::<String>(0)? == target && reads.fetch_add(1, Ordering::Relaxed) < 2 {
                return Err(Error::SqliteFailure(ffi::Error::new(code), None));
            }
            ctx.get::<String>(1)
        },
    )
    .unwrap();
    conn.execute_batch(
        "ALTER TABLE agent_runs RENAME COLUMN turn_id TO stored_turn;
        ALTER TABLE agent_runs ADD COLUMN turn_id TEXT AS (fail_read(run_id,stored_turn)) VIRTUAL;",
    )
    .unwrap();
    let error = conn
        .query_row(
            "SELECT turn_id FROM agent_runs WHERE run_id=?1",
            [target],
            |_| Ok(()),
        )
        .unwrap_err();
    assert_eq!(error.sqlite_error().unwrap().extended_code, code);
}

fn cleanup_state(db: &Database) -> String {
    scalar(
        db,
        "SELECT json_group_array(json_array(run_id,turn_id,status,terminal_reason,version,updated_at,
         checkpoint,checkpoint_step,checkpoint_digest) ORDER BY run_id) FROM agent_runs",
    )
}

#[test]
fn 控えの読み取りで取引が終了したら再試行も専用の破棄も書き込まない() {
    for code in [rusqlite::ffi::SQLITE_IOERR, rusqlite::ffi::SQLITE_NOMEM] {
        for (retry, has_reply) in [(true, true), (true, false), (false, true)] {
            let db = history();
            interrupt(&db);
            execute(
                &db,
                "DELETE FROM mastra_message_parts WHERE message_id='new';
                 UPDATE chat_messages SET content='',metadata=NULL WHERE id='new';
                 UPDATE agent_runs SET updated_at='2000-01-01'",
            );
            if has_reply {
                execute(
                    &db,
                    "UPDATE agent_runs SET origin_assistant_message_id='new'",
                );
            }
            if retry {
                execute(&db, "UPDATE agent_runs SET status='discarded',terminal_reason='discarded_by_author'");
            }
            let before = cleanup_state(&db);
            fail_checkpoint_read(&db, "m", code);
            let error = if retry {
                immediate(&db, runs::retry_discarded).unwrap_err()
            } else {
                runs::discard_run_reply_only(&db, run().run_id, "owner", 1).unwrap_err()
            };
            assert_ne!(rows(&db, "id='new'"), "[]");
            assert_eq!(cleanup_state(&db), before);
            assert_eq!(error.to_string(), "AGENT_RUN_CLEANUP_TRANSACTION_ENDED");
        }
    }
}

#[test]
fn 別の回の控えの読み取りで取引が終了したら破棄を記録しない() {
    for code in [rusqlite::ffi::SQLITE_IOERR, rusqlite::ffi::SQLITE_NOMEM] {
        let db = with_second_run("running", false);
        let before = cleanup_state(&db);
        let messages = rows(&db, "1");
        fail_checkpoint_read(&db, "second", code);
        let error = discard(&db, false).unwrap_err();
        // COMMIT の失敗だけでは、取引の外で破棄と控えの消去が確定した場合と区別できない。
        assert_eq!(cleanup_state(&db), before);
        assert_eq!(rows(&db, "1"), messages);
        assert_eq!(error.to_string(), "AGENT_RUN_CLEANUP_TRANSACTION_ENDED");
    }
}

#[test]
fn 控えの読み取りで取引が終了したら写しに書き込まない() {
    for code in [rusqlite::ffi::SQLITE_IOERR, rusqlite::ffi::SQLITE_NOMEM] {
        let db = history();
        interrupt(&db);
        let before = cleanup_state(&db);
        fail_checkpoint_read(&db, "m", code);
        let error = db
            .with_conn_mut(runs::scrub_snapshot_copy_on_connection)
            .unwrap_err();
        assert!(cleanup_state(&db) == before);
        assert!(error.to_string() == "AGENT_RUN_CLEANUP_TRANSACTION_ENDED");
    }
}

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
        save_reply(&db, "s", "broken", "m");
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
    save_reply(&db, "s", "new", "m");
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
    immediate(&db, |tx| {
        runs::insert_run(
            tx,
            &second,
            &runs::ResumeRoutes::SyntheticMemoryRun("second".into()),
        )
    })
    .unwrap();
    // 起点の2行は控えに含めず、起点として保護されることを確かめる。
    execute(
        &db,
        r#"INSERT INTO chat_messages(id,session_id,role,content) VALUES
             ('user2','s','user','ordinary'),('assistant2','s','assistant','answer');
           INSERT INTO mastra_message_parts(message_id,parts_json) VALUES
             ('user2','{"format":2,"parts":[{"type":"text","text":"ordinary"}]}'),
             ('assistant2','{"format":2,"parts":[{"type":"reasoning","reasoning":"partthought"},
                                                  {"type":"text","text":"answer"}]}');"#,
    );
    save_reply(&db, "s", "second-row", "second");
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
        assert_eq!(
            written_message_ids(&db.lock().unwrap(), "second").unwrap(),
            ["second-row"]
        );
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
        seed_reply(&db, "s", "old");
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
