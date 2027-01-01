use super::*;
use agent_runs::discard_unfinished_by_author as discard;

const BUSY: &str = "AGENT_RUN_OWNER_LOCK_BUSY";
const MISMATCH: &str = "AGENT_RUN_VERSION_OR_STATUS_MISMATCH";

fn running() -> Database {
    let db = current_schema_memory().unwrap();
    seed(&db, &["s"]);
    let run = RunStart {
        origin_assistant_message_id: Some("reply"),
        ..start("r", "s", "owner")
    };
    agent_runs::start_run_with_checkpoint(&db, &run, &json!({}), "digest").unwrap();
    record_tools(&db, "r", "owner", &["tool"]);
    age(&db);
    db
}

fn age(db: &Database) {
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE agent_runs SET activity_at=datetime('now','-1800 seconds')",
            [],
        )?;
        Ok(())
    })
    .unwrap();
}

fn interrupt(db: &Database) {
    agent_runs::interrupt_run(
        db,
        "r",
        "owner",
        ActiveStatus::Running,
        0,
        InterruptReason::AppShutdown,
    )
    .unwrap();
}

fn rejected(db: &Database, workspace: &Path, version: i64, local: bool, code: &str) {
    let before = 読み取り前後の状態(db);
    let error = discard(db, workspace, "r", version, local).unwrap_err();
    assert_eq!(error.to_string(), code);
    assert!(読み取り前後の状態(db) == before);
}

#[test]
fn owner_lock_and_version_guard_author_discard() {
    let workspace = temp_workspace();
    let db = running();
    rejected(&db, &workspace, 0, true, BUSY);
    rejected(&db, &workspace, 1, false, MISMATCH);
    assert!(!workspace.join(".grimodex").exists());
    let holder = agent_runs::try_lock_owner(&workspace, "owner").unwrap();
    rejected(&db, &workspace, 0, false, BUSY);
    rejected(&db, &workspace, 1, false, MISMATCH);
    drop(holder);
    agent_runs::touch_activity(&db, "r", "owner").unwrap();
    rejected(&db, &workspace, 0, false, MISMATCH);
}

#[test]
fn author_discard_takes_existing_or_missing_lock_and_frees_session() {
    for existing in [true, false] {
        let workspace = temp_workspace();
        let db = running();
        let path = workspace.join(".grimodex/agent-run-owners/owner.lock");
        if existing {
            drop(agent_runs::try_lock_owner(&workspace, "owner").unwrap());
        }
        assert_eq!(path.is_file(), existing);
        let state = discard(&db, &workspace, "r", 0, false).unwrap();
        assert_eq!((state.status.as_str(), state.version), ("discarded", 1));
        assert!(path.is_file());
        assert!(agent_runs::try_lock_owner(&workspace, "owner").is_ok());
        db.with_conn(|conn| {
            assert!(conn
                .prepare(
                    "SELECT 1 FROM agent_runs WHERE run_id='r' AND status='discarded' AND version=1
                     AND terminal_reason='discarded_by_author' AND checkpoint IS NULL
                     AND checkpoint_digest IS NULL AND checkpoint_step=0 AND tool_call_ledger='[]'",
                )?
                .exists([])?);
            Ok(())
        })
        .unwrap();
        rejected(&db, &workspace, 1, false, MISMATCH);
        agent_runs::start_run(&db, &start("next", "s", "new")).unwrap();
    }
}

#[test]
fn author_discard_closes_pending_question_and_approval() {
    for question in [true, false] {
        let db = running();
        if question {
            agent_runs::open_user_question(
                &db,
                &OpenQuestion {
                    interaction_id: "i",
                    run_id: "r",
                    owner: "owner",
                    expected_version: 0,
                    execution_id: EXECUTION_ID,
                    tool_call_id: "tool",
                    args_digest: "digest",
                    request: "Question?",
                },
            )
            .unwrap();
        } else {
            agent_runs::open_approval(&db, &approval("i", "r", "owner", 0)).unwrap();
        }
        age(&db);
        let state = discard(&db, &temp_workspace(), "r", 1, false).unwrap();
        assert_eq!((state.status.as_str(), state.version), ("discarded", 2));
        assert_eq!(interaction_state(&db, "i").1, "cancelled");
    }
}

#[test]
fn author_discard_excludes_missing_interrupted_and_finalizing_runs() {
    let workspace = temp_workspace();
    let db = running();
    assert_eq!(
        discard(&db, &workspace, "missing", 0, false)
            .unwrap_err()
            .to_string(),
        MISMATCH
    );
    assert_eq!(
        agent_runs::discard_run(&db, "r", "owner", 0)
            .unwrap_err()
            .to_string(),
        MISMATCH
    );
    interrupt(&db);
    age(&db);
    rejected(&db, &workspace, 1, false, MISMATCH);
    assert_eq!(
        agent_runs::discard_run(&db, "r", "owner", 1)
            .unwrap()
            .status,
        "discarded"
    );

    let db = running();
    agent_runs::begin_finalizing(
        &db,
        "r",
        "owner",
        ActiveStatus::Running,
        0,
        TerminalOutcome::Completed,
        "reply",
    )
    .unwrap();
    age(&db);
    rejected(&db, &workspace, 1, false, MISMATCH);
}

#[test]
fn legacyの通常破棄は依頼文と途中の返答をどちらも残す() {
    let messages = |direct| {
        let db = running();
        db.with_conn(|conn| {
            conn.execute_batch(
                r#"INSERT INTO chat_messages(id,session_id,role,content,metadata) VALUES
                    ('user-message','s','user','request',NULL),
                    ('reply','s','assistant','partial','{"resuming":true}');"#,
            )?;
            Ok(())
        })
        .unwrap();
        if direct {
            discard(&db, &temp_workspace(), "r", 0, false).unwrap();
        } else {
            interrupt(&db);
            agent_runs::discard_run(&db, "r", "owner", 1).unwrap();
        }
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT json_group_array(json_array(id,role,content,json(metadata)) ORDER BY id)
                 FROM chat_messages WHERE session_id='s'",
                [],
                |row| row.get::<_, String>(0),
            )?)
        })
        .unwrap()
    };
    let direct = messages(true);
    assert_eq!(direct, messages(false));
    assert_eq!(
        direct,
        r#"[["reply","assistant","partial",{"resuming":true}],["user-message","user","request",null]]"#
    );
}

#[test]
fn discarded_run_rejects_late_checkpoint_tool_and_finish() {
    let db = running();
    discard(&db, &temp_workspace(), "r", 0, false).unwrap();
    let before = 読み取り前後の状態(&db);
    let update = ToolCallUpdate {
        run_id: "r",
        owner: "owner",
        execution_id: EXECUTION_ID,
        tool_call_id: "tool",
        main_owned_provenance_id: None,
        capability_state: Some(CapabilityState::Issued),
        execution_state: None,
    };
    for error in [
        agent_runs::write_checkpoint(&db, "r", "owner", 2, &json!({}), "digest").unwrap_err(),
        agent_runs::update_tool_call(&db, update).unwrap_err(),
        agent_runs::finish_run_without_messages(&db, "r", "owner", 0, TerminalOutcome::UserStop)
            .unwrap_err(),
        agent_runs::finish_finalizing(&db, "r", "owner", 0).unwrap_err(),
    ] {
        assert_eq!(error.to_string(), "AGENT_RUN_TERMINAL");
    }
    assert!(読み取り前後の状態(&db) == before);
}
