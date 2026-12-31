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

/// 同じ起動の中の回収。
fn recover_same_process(db: &Database) -> Vec<RecoveryResult> {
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
fn 全文のある承認待ちと台帳で確かめられない行は残る() {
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
    let before = interactions(&db);

    let recovered = recover(&db);

    assert_eq!(recovered.len(), 4);
    assert!(recovered
        .iter()
        .all(|result| result.outcome == RecoveryOutcome::Interrupted));
    assert_eq!(interactions(&db), before);
    assert!(agent_runs::get_pending_approval(&db, "args")
        .expect("pending")
        .is_some());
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
    agent_runs::append_tool_calls(&db, "mixed", "dead", vec![entry("pending", json!(null))])
        .expect("append");
    open_detached_approval(&db, &open("pending", "mixed", "pending", 4, &basis)).expect("open");
    let ids = ["approved", "only", "rejected"];
    let before = ids.map(|id| payload(&db, id));
    let ledgers = "SELECT run_id,tool_call_ledger FROM agent_runs ORDER BY run_id";
    let ledger_before = rows(&db, ledgers);

    recover(&db);

    assert_eq!(ids.map(|id| payload(&db, id)), before);
    assert_eq!(rows(&db, ledgers), ledger_before);
    assert_eq!(payload(&db, "pending").0, "cancelled");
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

            assert!(recover_same_process(&db).is_empty());
            assert_eq!((runs(&db), interactions(&db)), before);

            assert!(recover(&db).is_empty());
            assert_closed(&db, "r");
            assert_eq!(runs(&db), before.0);
        }
    }
}

#[test]
fn 同じ起動で中断した回の承認待ちは次の起動まで残る() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["r"]);
    waiting(&db, "r", json!(null), false);
    let pending = interactions(&db);

    assert_eq!(
        recover_same_process(&db)[0].outcome,
        RecoveryOutcome::Interrupted
    );
    assert_interrupted_by_shutdown(&db, "r");
    assert_eq!(interactions(&db), pending);
    assert!(recover_same_process(&db).is_empty());
    assert_eq!(interactions(&db), pending);
    let run = runs(&db);

    assert!(recover(&db).is_empty());

    assert_closed(&db, "r");
    assert_eq!(runs(&db), run);
}

#[test]
fn 期限に満たず進行中のまま残る回の承認待ちは閉じない() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["r"]);
    waiting(&db, "r", json!(null), true);
    let before = (runs(&db), interactions(&db));

    assert!(
        agent_runs::recover_other_process_owner(&db, &temp_workspace(), "dead", 86_400, &[])
            .expect("recover")
            .is_empty()
    );

    assert_eq!((runs(&db), interactions(&db)), before);
}

#[test]
fn owner_の_lock_を持つ側がある間は承認待ちを閉じない() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["r"]);
    waiting(&db, "r", json!(null), true);
    interrupt(&db, "r", InterruptReason::AppShutdown);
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
