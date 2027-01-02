use super::*;
use agent_runs::{decide_detached_approval, open_detached_approval, DetachedApproval};
use rusqlite::types::Value as SqlValue;

fn entry(execution_id: &str, canonical_args: serde_json::Value) -> LedgerEntry {
    LedgerEntry {
        name: "delete_event".into(),
        canonical_args,
        execution_id: execution_id.into(),
        capability_state: CapabilityState::AwaitingApproval,
        ..ledger_entry("tool")
    }
}

fn start_mastra(db: &Database, run_id: &str, session: &str) {
    let run = RunStart {
        route: RunRoute::Mastra,
        ..start(run_id, session, "dead")
    };
    agent_runs::start_run(db, &run).expect("start");
}

fn open<'a>(
    interaction_id: &'a str,
    run_id: &'a str,
    execution_id: &'a str,
    version: i64,
    basis: &'a [AnalysisReadBasisEntryV1],
) -> OpenApproval<'a> {
    OpenApproval {
        execution_id,
        tool_name: "delete_event",
        target_basis: Some(basis),
        ..approval(interaction_id, run_id, "dead", version)
    }
}

/// 承認待ちの行を 1 つ持つ回を作る。
fn waiting(db: &Database, run_id: &str, args: serde_json::Value, detached: bool) {
    start_mastra(db, run_id, run_id);
    agent_runs::append_tool_calls(db, run_id, "dead", vec![entry(EXECUTION_ID, args)])
        .expect("append");
    let basis = [target_basis_entry(AnalysisReadBasisRevision::Version(
        "1".into(),
    ))];
    let approval = open(run_id, run_id, EXECUTION_ID, 0, &basis);
    if detached {
        open_detached_approval(db, &approval)
    } else {
        agent_runs::open_approval(db, &approval)
    }
    .expect("open approval");
}

/// 次の起動の回収（owner はこの process のものではない）。
fn recover(db: &Database) -> Vec<RecoveryResult> {
    agent_runs::recover_other_process_owner(db, &temp_workspace(), "dead", 0, &[]).expect("recover")
}

/// 起動・作品切替と違い、承認を引き継ぐ低水準の回収。
fn recover_preserving_approval(db: &Database) -> Vec<RecoveryResult> {
    agent_runs::recover_owner(db, &temp_workspace(), "dead", 0, &[]).expect("recover")
}

fn runs(db: &Database) -> Vec<Vec<SqlValue>> {
    rows(db, "SELECT * FROM agent_runs ORDER BY run_id")
}

fn interrupt(db: &Database, run_id: &str, reason: InterruptReason) {
    let (status, version, _) = run_state(db, run_id);
    let status = match status.as_str() {
        "running" => ActiveStatus::Running,
        "waiting_approval" => ActiveStatus::WaitingApproval,
        "waiting_user" => ActiveStatus::WaitingUser,
        other => panic!("中断できない状態: {other}"),
    };
    agent_runs::interrupt_run(db, run_id, "dead", status, version, reason).expect("interrupt");
}

fn assert_closed(db: &Database, id: &str) {
    assert_eq!(
        payload(db, id),
        (
            "cancelled".into(),
            1,
            String::new(),
            Some(String::new()),
            None
        )
    );
}

/// 引数の全文がある承認は、状態と版だけ変え、request・resolution・target_basis は残す。
fn assert_cancelled_keeping(
    db: &Database,
    id: &str,
    before: &(String, i64, String, Option<String>, Option<String>),
) {
    let after = payload(db, id);
    assert_eq!(after.0, "cancelled");
    assert_eq!(after.1, before.1 + 1);
    assert!(!before.2.is_empty());
    assert_eq!(
        (after.2, after.3, after.4),
        (before.2.clone(), before.3.clone(), before.4.clone())
    );
}

fn rows(db: &Database, sql: &str) -> Vec<Vec<SqlValue>> {
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(sql)?;
        let columns = stmt.column_count();
        let rows = stmt.query_map([], |row| {
            (0..columns)
                .map(|column| row.get(column))
                .collect::<rusqlite::Result<Vec<SqlValue>>>()
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    })
    .expect("rows")
}

fn interactions(db: &Database) -> Vec<Vec<SqlValue>> {
    rows(
        db,
        "SELECT * FROM agent_run_interactions ORDER BY interaction_id",
    )
}

fn payload(db: &Database, id: &str) -> (String, i64, String, Option<String>, Option<String>) {
    db.with_conn(|conn| {
        conn.query_row(
            "SELECT status,version,request,resolution,target_basis
               FROM agent_run_interactions WHERE interaction_id=?1",
            [id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .map_err(Into::into)
    })
    .expect("payload")
}

fn assert_interrupted_by_shutdown(db: &Database, run_id: &str) {
    let run = agent_runs::get_run_status(db, run_id)
        .expect("status")
        .expect("run");
    assert_eq!(run.status, "interrupted");
    assert_eq!(run.interrupt_reason.as_deref(), Some("app_shutdown"));
}

#[test]
fn 全文の無い承認待ちは回収で閉じて空になる() {
    for detached in [false, true] {
        let db = current_schema_memory().expect("schema");
        seed(&db, &["r"]);
        waiting(&db, "r", json!(null), detached);
        let (status, version, request, _, basis) = payload(&db, "r");
        assert_eq!((status.as_str(), version), ("pending", 0));
        assert!(!request.is_empty() && basis.is_some());

        assert_eq!(
            recover(&db),
            [RecoveryResult {
                run_id: "r".into(),
                version: 2,
                outcome: RecoveryOutcome::Interrupted,
            }]
        );

        assert_interrupted_by_shutdown(&db, "r");
        assert_closed(&db, "r");
        assert_eq!(
            agent_runs::get_pending_approval(&db, "r").expect("pending"),
            None
        );
        let view = agent_runs::get_run_view(&db, "r", None)
            .expect("view")
            .expect("run");
        assert!(serde_json::to_value(view).expect("wire")["pending"].is_null());
        let claim = agent_runs::claim_run(
            &db,
            ClaimRequest {
                run_id: "r",
                old_owner: "dead",
                new_owner: "new",
                expected_version: 2,
                request_id: "claim",
                gate: ResumeGate::Allowed,
                answer: None,
            },
        )
        .expect_err("閉じた回は再開しない");
        assert!(claim.to_string().contains("AGENT_RUN_NOT_RESUMABLE"));
    }
}

#[test]
fn 承認待ちは閉じて引数の無い行だけ空にする() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["args", "missing", "broken", "question"]);
    waiting(&db, "args", json!({"eventId":"event"}), true);
    waiting(&db, "missing", json!(null), true);
    waiting(&db, "broken", json!(null), true);
    agent_runs::start_run(&db, &start("question", "question", "dead")).expect("start");
    agent_runs::append_tool_calls(
        &db,
        "question",
        "dead",
        vec![entry(EXECUTION_ID, json!(null))],
    )
    .expect("append");
    agent_runs::open_user_question(
        &db,
        &OpenQuestion {
            interaction_id: "question",
            run_id: "question",
            owner: "dead",
            expected_version: 0,
            execution_id: EXECUTION_ID,
            tool_call_id: "tool",
            args_digest: "digest",
            request: "質問",
        },
    )
    .expect("question");
    db.with_conn(|conn| {
        conn.execute_batch(
            "UPDATE agent_runs SET tool_call_ledger='[]' WHERE run_id='missing';
             UPDATE agent_runs SET tool_call_ledger='[{\"toolCallId\":\"tool\"}]' WHERE run_id='broken';",
        )?;
        Ok(())
    })
    .expect("prepare ledgers");
    let question = payload(&db, "question");
    let args = payload(&db, "args");

    let recovered = recover(&db);

    assert_eq!(recovered.len(), 4);
    assert!(recovered
        .iter()
        .all(|result| result.outcome == RecoveryOutcome::Interrupted));
    assert_eq!(payload(&db, "question"), question);
    assert_cancelled_keeping(&db, "args", &args);
    for id in ["missing", "broken"] {
        assert_closed(&db, id);
    }
}

#[test]
fn 決定済みの承認の行は回収で変わらない() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["mixed", "decided"]);
    let basis = [target_basis_entry(AnalysisReadBasisRevision::Version(
        "1".into(),
    ))];
    for (run_id, decisions) in [
        (
            "mixed",
            &[
                ("approved", ApprovalDecision::Approved),
                ("rejected", ApprovalDecision::Rejected),
            ][..],
        ),
        ("decided", &[("only", ApprovalDecision::Approved)][..]),
    ] {
        start_mastra(&db, run_id, run_id);
        let mut version = 0;
        for &(id, decision) in decisions {
            agent_runs::append_tool_calls(&db, run_id, "dead", vec![entry(id, json!(null))])
                .expect("append");
            open_detached_approval(&db, &open(id, run_id, id, version, &basis)).expect("open");
            decide_detached_approval(
                &db,
                &DetachedApproval {
                    run_id,
                    owner: "dead",
                    run_version: version + 1,
                    interaction_id: id,
                    interaction_version: 0,
                    execution_id: id,
                    tool_call_id: "tool",
                },
                decision,
            )
            .expect("decide");
            version += 2;
        }
    }
    agent_runs::update_tool_call(
        &db,
        ToolCallUpdate {
            run_id: "mixed",
            owner: "dead",
            execution_id: "approved",
            tool_call_id: "tool",
            main_owned_provenance_id: None,
            capability_state: Some(CapabilityState::Issued),
            execution_state: None,
        },
    )
    .expect("approved and in flight");
    agent_runs::append_tool_calls(&db, "mixed", "dead", vec![entry("pending", json!({}))])
        .expect("append");
    open_detached_approval(&db, &open("pending", "mixed", "pending", 4, &basis)).expect("open");
    let ids = ["approved", "only", "rejected"];
    let before = ids.map(|id| payload(&db, id));
    let ledgers = "SELECT run_id,tool_call_ledger FROM agent_runs ORDER BY run_id";
    let ledger_before = rows(&db, ledgers);
    let pending_before = payload(&db, "pending");

    recover(&db);

    assert_eq!(ids.map(|id| payload(&db, id)), before);
    assert_eq!(rows(&db, ledgers), ledger_before);
    assert_cancelled_keeping(&db, "pending", &pending_before);
    let read = agent_runs::read_run_interactions(
        &db,
        serde_json::from_value(json!({
            "projectId": "p",
            "chatSessionId": "mixed",
            "runId": "mixed",
        }))
        .expect("request"),
    )
    .expect("read");
    let read = serde_json::to_value(read).expect("wire");
    let resolutions: Vec<_> = read
        .as_array()
        .expect("array")
        .iter()
        .map(|row| (row["interactionId"].clone(), row["resolution"].clone()))
        .collect();
    assert_eq!(
        resolutions,
        [
            (json!("approved"), json!("approved")),
            (json!("pending"), json!(null)),
            (json!("rejected"), json!("rejected")),
        ]
    );
}

#[test]
fn 終了時も実行中の台帳と承認済みの行に触らない() {
    let db = current_schema_memory().unwrap();
    seed(&db, &["r"]);
    waiting(&db, "r", json!({}), true);
    let approved = DetachedApproval {
        run_id: "r",
        owner: "dead",
        run_version: 1,
        interaction_id: "r",
        interaction_version: 0,
        execution_id: EXECUTION_ID,
        tool_call_id: "tool",
    };
    decide_detached_approval(&db, &approved, ApprovalDecision::Approved).unwrap();
    agent_runs::update_tool_call(
        &db,
        ToolCallUpdate {
            run_id: "r",
            owner: "dead",
            execution_id: EXECUTION_ID,
            tool_call_id: "tool",
            main_owned_provenance_id: None,
            capability_state: Some(CapabilityState::Consumed),
            execution_state: None,
        },
    )
    .unwrap();
    agent_runs::append_tool_calls(&db, "r", "dead", vec![entry("next", json!({}))]).unwrap();
    let next = OpenApproval {
        target_basis: None,
        ..open("next", "r", "next", 2, &[])
    };
    open_detached_approval(&db, &next).unwrap();
    let preserved = || {
        (
            payload(&db, "r"),
            rows(&db, "SELECT tool_call_ledger FROM agent_runs"),
        )
    };
    let before = preserved();
    let next_before = payload(&db, "next");
    interrupt(&db, "r", InterruptReason::AppShutdown);
    assert_cancelled_keeping(&db, "next", &next_before);
    assert_eq!(preserved(), before);
}

#[test]
fn 承認待ちを閉じる回収は繰り返しても同じ結果になる() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["r"]);
    waiting(&db, "r", json!(null), true);
    assert_eq!(recover(&db).len(), 1);
    let before = (runs(&db), interactions(&db));

    assert!(recover(&db).is_empty());

    assert_eq!((runs(&db), interactions(&db)), before);
}

#[test]
fn 中断済みの回の承認待ちは理由を問わず次の起動で閉じる() {
    for reason in [
        InterruptReason::AppShutdown,
        InterruptReason::RendererLost,
        InterruptReason::WorkspaceSwitched,
        InterruptReason::ProfileSwitched,
    ] {
        for detached in [false, true] {
            let db = current_schema_memory().expect("schema");
            seed(&db, &["r"]);
            waiting(&db, "r", json!(null), detached);
            interrupt(&db, "r", reason);
            let before = (runs(&db), interactions(&db));

            assert!(recover_preserving_approval(&db).is_empty());
            assert_eq!((runs(&db), interactions(&db)), before);

            assert!(recover(&db).is_empty());
            assert_closed(&db, "r");
            assert_eq!(runs(&db), before.0);
        }
    }
}

#[test]
fn 引き継ぎ用の回収で残った承認待ちも起動時の回収で閉じる() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["r"]);
    waiting(&db, "r", json!(null), false);
    let pending = interactions(&db);

    assert_eq!(
        recover_preserving_approval(&db)[0].outcome,
        RecoveryOutcome::Interrupted
    );
    assert_interrupted_by_shutdown(&db, "r");
    assert_eq!(interactions(&db), pending);
    assert!(recover_preserving_approval(&db).is_empty());
    assert_eq!(interactions(&db), pending);
    let run = runs(&db);

    assert!(recover(&db).is_empty());

    assert_closed(&db, "r");
    assert_eq!(runs(&db), run);
}

#[test]
fn 直後の再起動は解放された持ち主の承認待ちだけを回収する() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["detached", "waiting", "fresh"]);
    waiting(&db, "detached", json!({}), true);
    waiting(&db, "waiting", json!(null), false);
    start_mastra(&db, "fresh", "fresh");
    let workspace = temp_workspace();
    let lease = agent_runs::try_lock_owner(&workspace, "dead").unwrap();
    let restart =
        || agent_runs::recover_other_process_owner(&db, &workspace, "dead", 1800, &[]).unwrap();
    let before = (runs(&db), interactions(&db));
    let detached_before = payload(&db, "detached");
    assert!(restart().is_empty());
    assert_eq!((runs(&db), interactions(&db)), before);
    drop(lease);
    assert_eq!(restart().len(), 2);
    assert_interrupted_by_shutdown(&db, "detached");
    assert_cancelled_keeping(&db, "detached", &detached_before);
    assert_interrupted_by_shutdown(&db, "waiting");
    assert_closed(&db, "waiting");
    assert_eq!(run_state(&db, "fresh").0, "running");
}

#[test]
fn 終了で切り出しを閉じた後は別接続の回答を拒む() {
    let workspace = temp_workspace();
    let _lease = agent_runs::try_lock_owner(&workspace, "dead").unwrap();
    let path = workspace.join("grimodex.db");
    let db = Database::new(&path).unwrap();
    db.migrate().unwrap();
    seed(&db, &["r", "other"]);
    waiting(&db, "r", json!({}), true);
    waiting(&db, "other", json!({}), true);
    let answering = Database::new(&path).unwrap();
    let pending = agent_runs::get_pending_approval(&answering, "r")
        .unwrap()
        .unwrap();
    let r_before = payload(&db, "r");
    interrupt(&db, "r", InterruptReason::AppShutdown);
    assert_cancelled_keeping(&db, "r", &r_before);
    assert_eq!(payload(&db, "other").0, "pending");
    let before = (runs(&db), interactions(&db));
    let late = DetachedApproval {
        run_id: "r",
        owner: "dead",
        run_version: 1,
        interaction_id: &pending.interaction_id,
        interaction_version: pending.version,
        execution_id: &pending.execution_id,
        tool_call_id: &pending.tool_call_id,
    };
    assert!(decide_detached_approval(&answering, &late, ApprovalDecision::Approved).is_err());
    assert_eq!((runs(&db), interactions(&db)), before);
}

#[test]
fn 閉鎖失敗は中断も取り消し同じ会話の開始と承認を拒む() {
    let db = current_schema_memory().unwrap();
    seed(&db, &["r"]);
    waiting(&db, "r", json!({}), true);
    db.with_conn(|conn| {
        conn.execute_batch(
            "CREATE TRIGGER refuse_close BEFORE UPDATE ON agent_run_interactions
             WHEN NEW.status='cancelled' BEGIN SELECT RAISE(ABORT,'refused'); END;",
        )?;
        Ok(())
    })
    .unwrap();
    let before = (runs(&db), interactions(&db));
    assert!(
        agent_runs::recover_other_process_owner(&db, &temp_workspace(), "dead", 1800, &[]).is_err()
    );
    assert!(agent_runs::start_run(&db, &start("next", "r", "new")).is_err());
    let again = OpenApproval {
        target_basis: None,
        ..open("again", "r", EXECUTION_ID, 1, &[])
    };
    assert_eq!(
        open_detached_approval(&db, &again).unwrap_err().to_string(),
        "AGENT_RUN_PENDING_INTERACTION_EXISTS"
    );
    assert_eq!((runs(&db), interactions(&db)), before);
}

#[test]
fn owner_の_lock_を持つ側がある間は承認待ちを閉じない() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["r"]);
    waiting(&db, "r", json!(null), true);
    interrupt(&db, "r", InterruptReason::RendererLost);
    assert_eq!(payload(&db, "r").0, "pending");
    let workspace = temp_workspace();
    let lock = agent_runs::try_lock_owner(&workspace, "dead").expect("lock");
    let before = (runs(&db), interactions(&db));
    let recover_here = || {
        agent_runs::recover_other_process_owner(&db, &workspace, "dead", 0, &[]).expect("recover")
    };

    assert!(recover_here().is_empty());
    assert_eq!((runs(&db), interactions(&db)), before);

    drop(lock);
    assert!(recover_here().is_empty());
    assert_closed(&db, "r");
}

#[test]
fn 回収の対象は進行中の回と承認待ちが残る中断した回の_owner() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["live", "kept", "decided", "question", "none"]);
    for (run_id, owner) in [
        ("live", "owner-live"),
        ("kept", "owner-kept"),
        ("decided", "owner-decided"),
        ("question", "owner-question"),
        ("none", "owner-none"),
    ] {
        let run = RunStart {
            route: RunRoute::Mastra,
            ..start(run_id, run_id, owner)
        };
        agent_runs::start_run(&db, &run).expect("start");
        agent_runs::append_tool_calls(&db, run_id, owner, vec![entry(EXECUTION_ID, json!(null))])
            .expect("append");
    }
    let basis = [target_basis_entry(AnalysisReadBasisRevision::Version(
        "1".into(),
    ))];
    for (run_id, owner) in [("kept", "owner-kept"), ("decided", "owner-decided")] {
        open_detached_approval(
            &db,
            &OpenApproval {
                owner,
                ..open(run_id, run_id, EXECUTION_ID, 0, &basis)
            },
        )
        .expect("open");
    }
    decide_detached_approval(
        &db,
        &DetachedApproval {
            run_id: "decided",
            owner: "owner-decided",
            run_version: 1,
            interaction_id: "decided",
            interaction_version: 0,
            execution_id: EXECUTION_ID,
            tool_call_id: "tool",
        },
        ApprovalDecision::Approved,
    )
    .expect("decide");
    agent_runs::open_user_question(
        &db,
        &OpenQuestion {
            interaction_id: "question",
            run_id: "question",
            owner: "owner-question",
            expected_version: 0,
            execution_id: EXECUTION_ID,
            tool_call_id: "tool",
            args_digest: "digest",
            request: "質問",
        },
    )
    .expect("question");
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE agent_runs SET status='interrupted',interrupt_reason='app_shutdown'
              WHERE run_id<>'live'",
            [],
        )?;
        Ok(())
    })
    .expect("interrupt");

    assert_eq!(
        agent_runs::list_owners_to_recover(&db).expect("list owners"),
        ["owner-kept", "owner-live"]
    );
}

#[test]
fn 回収の対象の列挙は索引を使う() {
    let db = current_schema_memory().expect("schema");
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(&format!(
            "EXPLAIN QUERY PLAN {}",
            agent_runs::OWNERS_TO_RECOVER_SQL
        ))?;
        let plan = stmt
            .query_map([], |row| row.get::<_, String>(3))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        println!("{plan:#?}");
        assert!(
            plan.iter()
                .any(|detail| detail.contains("idx_agent_run_interactions_one_pending_root")),
            "承認待ちの部分索引を使わない: {plan:?}"
        );
        Ok(())
    })
    .expect("explain");
}

#[test]
fn 中断した回の破棄は残った承認待ちを同じ取引で閉じる() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["r"]);
    waiting(&db, "r", json!({}), true);
    interrupt(&db, "r", InterruptReason::RendererLost);
    assert_eq!(payload(&db, "r").0, "pending");
    let (_, version, _) = run_state(&db, "r");

    let state = agent_runs::discard_run(&db, "r", "dead", version).expect("discard");

    assert_eq!(state.status, "discarded");
    assert_closed(&db, "r");
}

#[test]
fn 終了中の回は承認待ちの例外では回収しない() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["r"]);
    waiting(&db, "r", json!({}), true);
    // 切り出した承認は回の状態を変えない。承認待ちの行が残ったまま仕上げに入る。
    let (status, version, _) = run_state(&db, "r");
    assert_eq!(status, "running");
    agent_runs::begin_finalizing(
        &db,
        "r",
        "dead",
        ActiveStatus::Running,
        version,
        TerminalOutcome::Completed,
        "assistant",
    )
    .expect("begin finalizing");
    assert_eq!(payload(&db, "r").0, "pending");
    let before = (runs(&db), interactions(&db));

    let recovered =
        agent_runs::recover_other_process_owner(&db, &temp_workspace(), "dead", 1800, &[])
            .expect("recover");

    assert!(recovered.is_empty());
    assert_eq!((runs(&db), interactions(&db)), before);
    assert_eq!(run_state(&db, "r").0, "finalizing");
}

#[test]
fn 台帳の中身が壊れていれば回収は止めず空にして閉じる() {
    // 文字列でない値と、UTF-8 でない文字列。どちらも json_valid を通る形にしてある。
    for corrupt in [
        "UPDATE agent_runs SET tool_call_ledger=CAST(tool_call_ledger AS BLOB) WHERE run_id='r'",
        r#"UPDATE agent_runs SET tool_call_ledger=CAST(CAST('[{"toolCallId":"tool","x":"' AS BLOB) || X'FF' || CAST('"}]' AS BLOB) AS TEXT) WHERE run_id='r'"#,
    ] {
        let db = current_schema_memory().expect("schema");
        seed(&db, &["r"]);
        waiting(&db, "r", json!({"eventId":"event"}), true);
        db.with_conn(|conn| {
            conn.execute_batch(corrupt)?;
            Ok(())
        })
        .expect("corrupt ledger");

        assert_eq!(recover(&db).len(), 1);

        assert_interrupted_by_shutdown(&db, "r");
        assert_closed(&db, "r");
    }
}
