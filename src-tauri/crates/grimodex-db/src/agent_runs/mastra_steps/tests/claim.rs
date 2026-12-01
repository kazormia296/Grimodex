use super::{fixture, run_start, scalar, scope, seed_sessions, step};
use crate::agent_runs::{
    claim_run, claim_run_with_routes, get_run_status, interrupt_run, persist_mastra_step,
    read_mastra_step, recover_owner, scrub_snapshot_copy_on_connection, start_run_with_routes,
    try_lock_owner, ActiveStatus, ClaimRequest, InterruptReason, MastraStepWrite, RecoveryOutcome,
    ResumeGate, ResumeRoutes, RunRoute, RunStart,
};
use crate::Database;

fn request<'a>(run_id: &'a str, old_owner: &'a str, version: i64) -> ClaimRequest<'a> {
    ClaimRequest {
        run_id,
        old_owner,
        new_owner: "next",
        expected_version: version,
        request_id: run_id,
        gate: ResumeGate::Allowed,
        answer: None,
    }
}

fn rejected<T: std::fmt::Debug>(result: anyhow::Result<T>, error: &str) {
    assert_eq!(result.unwrap_err().to_string(), error);
}

#[test]
fn synthetic_memory_claim_transfers_the_committed_step_once() {
    let workspace = crate::agent_runs_schema_tests::temp_workspace();
    let path = workspace.join("grimodex.db");
    let db = Database::new(&path).unwrap();
    db.migrate().unwrap();
    seed_sessions(&db);
    let lease = try_lock_owner(&workspace, "first").unwrap();
    let run = RunStart {
        execution_owner: "first",
        ..run_start("trial", "other", RunRoute::Mastra, true)
    };
    let admission = ResumeRoutes::SyntheticMemoryRun(run.run_id.into());
    start_run_with_routes(&db, &run, &admission).unwrap();
    let saved = MastraStepWrite {
        run_id: run.run_id.into(),
        chat_session_id: run.chat_session_id.into(),
        ..step(1)
    };
    persist_mastra_step(&db, "first", saved.clone()).unwrap();

    assert!(recover_owner(&db, &workspace, "first", 0, &[])
        .unwrap()
        .is_empty());
    drop(db);
    drop(lease);
    let db = Database::new(&path).unwrap();
    let recovered = recover_owner(&db, &workspace, "first", 0, &[]).unwrap();
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].run_id, run.run_id);
    assert_eq!(recovered[0].outcome, RecoveryOutcome::Interrupted);
    let interrupted = get_run_status(&db, run.run_id).unwrap().unwrap();
    assert_eq!(interrupted.version, recovered[0].version);
    assert_eq!(
        interrupted.interrupt_reason.as_deref(),
        Some("app_shutdown")
    );
    assert!(!interrupted.resumable); // The released status reader stays closed.
    let claim = || request(run.run_id, "first", interrupted.version);
    rejected(claim_run(&db, claim()), "AGENT_RUN_NOT_RESUMABLE");
    let other = ResumeRoutes::SyntheticMemoryRun("another-run".into());
    rejected(
        claim_run_with_routes(&db, claim(), &other),
        "AGENT_RUN_NOT_RESUMABLE",
    );
    rejected(
        claim_run_with_routes(
            &db,
            ClaimRequest {
                expected_version: interrupted.version - 1,
                ..claim()
            },
            &admission,
        ),
        "AGENT_RUN_VERSION_OR_STATUS_MISMATCH",
    );
    rejected(
        read_mastra_step(&db, "next", scope(&saved)),
        "AGENT_RUN_OWNER_MISMATCH",
    );

    let claimed = claim_run_with_routes(&db, claim(), &admission)
        .unwrap()
        .unwrap();
    assert_eq!(claimed.run_id, run.run_id);
    assert_eq!(claimed.status, "running");
    assert_eq!(claimed.version, interrupted.version + 1);
    let reread = || ClaimRequest {
        old_owner: "next",
        ..claim()
    };
    assert_eq!(
        claim_run_with_routes(&db, reread(), &admission).unwrap(),
        Some(claimed)
    );
    rejected(claim_run(&db, reread()), "AGENT_RUN_NOT_RESUMABLE");
    rejected(
        claim_run_with_routes(&db, reread(), &other),
        "AGENT_RUN_NOT_RESUMABLE",
    );
    rejected(
        claim_run_with_routes(
            &db,
            ClaimRequest {
                request_id: "competitor",
                new_owner: "foreign",
                ..claim()
            },
            &admission,
        ),
        "AGENT_RUN_OWNER_MISMATCH",
    );
    rejected(
        claim_run_with_routes(
            &db,
            ClaimRequest {
                new_owner: "foreign",
                ..reread()
            },
            &admission,
        ),
        "AGENT_RUN_CLAIM_IDEMPOTENCY_CONFLICT: request id reused with different payload",
    );
    for owner in ["first", "foreign"] {
        rejected(
            read_mastra_step(&db, owner, scope(&saved)),
            "AGENT_RUN_OWNER_MISMATCH",
        );
    }
    assert_eq!(
        read_mastra_step(&db, "next", scope(&saved)).unwrap(),
        Some(saved)
    );
    assert_eq!(
        scalar::<i64>(
            &db,
            "SELECT count(*) FROM mastra_message_parts WHERE run_id='trial'"
        ),
        1
    );
    drop(db);
    std::fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn synthetic_memory_claim_keeps_l_only_released_and_scrubbed_runs_closed() {
    let db = fixture(); // "m" was started through normal admission.
    for (id, session, memory_turn) in [("only-l", "l-only", false), ("copy", "other", true)] {
        let run = run_start(id, session, RunRoute::Mastra, memory_turn);
        start_run_with_routes(&db, &run, &ResumeRoutes::SyntheticMemoryRun(id.into())).unwrap();
    }
    for id in ["m", "only-l", "copy"] {
        interrupt_run(
            &db,
            id,
            "owner",
            ActiveStatus::Running,
            0,
            InterruptReason::AppShutdown,
        )
        .unwrap();
    }
    let try_claim = |id: &str, version| {
        claim_run_with_routes(
            &db,
            request(id, "owner", version),
            &ResumeRoutes::SyntheticMemoryRun(id.into()),
        )
    };
    for id in ["m", "only-l"] {
        rejected(try_claim(id, 1), "AGENT_RUN_NOT_RESUMABLE");
    }
    db.with_conn_mut(scrub_snapshot_copy_on_connection).unwrap();
    let copied = crate::agent_runs::get_run_status(&db, "copy")
        .unwrap()
        .unwrap();
    assert_eq!(
        copied.not_resumable_reason.as_deref(),
        Some("restored_from_copy")
    );
    rejected(try_claim("copy", copied.version), "AGENT_RUN_NOT_RESUMABLE");
}
