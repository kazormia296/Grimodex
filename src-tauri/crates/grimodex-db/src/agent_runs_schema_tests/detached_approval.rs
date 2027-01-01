use super::*;
use agent_runs::{
    decide_detached_approval, expire_detached_approval, invalidate_detached_approval,
    open_detached_approval, DetachedApproval,
};

fn setup(route: RunRoute) -> Database {
    let db = current_schema_memory().unwrap();
    seed(&db, &["s"]);
    let run = RunStart {
        route,
        ..start("r", "s", "owner")
    };
    agent_runs::start_run(&db, &run).unwrap();
    append(&db, EXECUTION_ID, CapabilityState::AwaitingApproval).unwrap();
    db
}

fn append(
    db: &Database,
    execution_id: &str,
    capability_state: CapabilityState,
) -> anyhow::Result<()> {
    agent_runs::append_tool_calls(
        db,
        "r",
        "owner",
        vec![LedgerEntry {
            execution_id: execution_id.into(),
            capability_state,
            ..ledger_entry("tool")
        }],
    )
}

fn target() -> DetachedApproval<'static> {
    DetachedApproval {
        run_id: "r",
        owner: "owner",
        run_version: 1,
        interaction_id: "a",
        interaction_version: 0,
        execution_id: EXECUTION_ID,
        tool_call_id: "tool",
    }
}

#[test]
fn detached_outcomes_only_advance_run_version_and_close_once() {
    for (status, resolution) in [
        ("resolved", Some("approved")),
        ("resolved", Some("rejected")),
        ("superseded", None),
        ("expired", None),
    ] {
        let db = setup(RunRoute::Mastra);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE agent_runs SET activity_at='before',updated_at='before'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        let opened = open_detached_approval(&db, &approval("a", "r", "owner", 0)).unwrap();
        assert_eq!((opened.status.as_str(), opened.version), ("running", 1));
        assert_eq!(run_state(&db, "r"), ("running".into(), 1, "owner".into()));
        assert_eq!(
            interaction_state(&db, "a"),
            ("approval".into(), "pending".into(), None, 0)
        );
        let closed = match resolution {
            Some("approved") => {
                decide_detached_approval(&db, &target(), ApprovalDecision::Approved)
            }
            Some(_) => decide_detached_approval(&db, &target(), ApprovalDecision::Rejected),
            None if status == "expired" => expire_detached_approval(&db, &target()),
            None => invalidate_detached_approval(&db, &target()),
        }
        .unwrap();
        assert_eq!((closed.status.as_str(), closed.version), ("running", 2));
        assert!(agent_runs::get_pending_approval(&db, "r")
            .unwrap()
            .is_none());
        let late = DetachedApproval {
            run_version: 2,
            interaction_version: 1,
            ..target()
        };
        assert!(decide_detached_approval(&db, &late, ApprovalDecision::Approved).is_err());
        assert_eq!(run_state(&db, "r"), ("running".into(), 2, "owner".into()));
        assert_eq!(
            interaction_state(&db, "a"),
            (
                "approval".into(),
                status.into(),
                resolution.map(String::from),
                1
            )
        );
        let (ledger, _) = ledger_and_audit_ids(&db, "r");
        assert!(matches!(
            ledger[0].capability_state,
            CapabilityState::AwaitingApproval
        ));
        assert!(matches!(ledger[0].execution_state, ExecutionState::Pending));
        db.with_conn(|conn| {
            assert!(conn.query_row(
                "SELECT activity_at='before' AND updated_at='before' AND interrupt_reason IS NULL FROM agent_runs",
                [], |row| row.get::<_, bool>(0),
            )?);
            Ok(())
        }).unwrap();
    }
}

fn assert_close_rejected(db: &Database, key: &DetachedApproval<'_>) {
    let before = 読み取り前後の状態(db);
    assert!(expire_detached_approval(db, key).is_err());
    assert!(invalidate_detached_approval(db, key).is_err());
    assert!(decide_detached_approval(db, key, ApprovalDecision::Approved).is_err());
    assert!(decide_detached_approval(db, key, ApprovalDecision::Rejected).is_err());
    assert!(読み取り前後の状態(db) == before);
}

#[test]
fn detached_close_rejects_another_running_mastra_run() {
    let db = current_schema_memory().unwrap();
    seed(&db, &["r", "other"]);
    for (run_id, interaction_id) in [("r", "a"), ("other", "b")] {
        let run = RunStart {
            route: RunRoute::Mastra,
            ..start(run_id, run_id, "owner")
        };
        agent_runs::start_run(&db, &run).unwrap();
        let entry = LedgerEntry {
            capability_state: CapabilityState::AwaitingApproval,
            ..ledger_entry("tool")
        };
        agent_runs::append_tool_calls(&db, run_id, "owner", vec![entry]).unwrap();
        let opened =
            open_detached_approval(&db, &approval(interaction_id, run_id, "owner", 0)).unwrap();
        assert_eq!((opened.status.as_str(), opened.version), ("running", 1));
    }
    let wrong_run = DetachedApproval {
        run_id: "other",
        ..target()
    };
    assert_close_rejected(&db, &wrong_run);
    for id in ["a", "b"] {
        assert_eq!(
            interaction_state(&db, id),
            ("approval".into(), "pending".into(), None, 0)
        );
    }
}

#[test]
fn detached_late_closes_preserve_run_version_and_ledger() {
    type Close = fn(&Database, &DetachedApproval<'_>) -> anyhow::Result<RunState>;
    let outcomes: [Close; 4] = [
        expire_detached_approval,
        invalidate_detached_approval,
        |db, key| decide_detached_approval(db, key, ApprovalDecision::Rejected),
        |db, key| decide_detached_approval(db, key, ApprovalDecision::Approved),
    ];
    for close in outcomes {
        let db = setup(RunRoute::Mastra);
        open_detached_approval(&db, &approval("a", "r", "owner", 0)).unwrap();
        let closed = close(&db, &target()).unwrap();
        let interaction = interaction_state(&db, "a");
        let current = DetachedApproval {
            run_version: closed.version,
            interaction_version: interaction.3,
            ..target()
        };
        assert_close_rejected(&db, &target());
        assert_close_rejected(&db, &current);
        assert_eq!(interaction_state(&db, "a"), interaction);
    }
}

#[test]
fn finishing_running_run_cancels_pending_detached_approval() {
    let db = setup(RunRoute::Mastra);
    open_detached_approval(&db, &approval("a", "r", "owner", 0)).unwrap();
    assert_eq!(run_state(&db, "r"), ("running".into(), 1, "owner".into()));
    assert_eq!(interaction_state(&db, "a").1, "pending");

    let finished =
        agent_runs::finish_run_without_messages(&db, "r", "owner", 1, TerminalOutcome::Completed)
            .unwrap();
    assert_eq!(
        (finished.status.as_str(), finished.version),
        ("completed", 2)
    );
    assert_eq!(
        interaction_state(&db, "a"),
        (
            "approval".into(),
            "cancelled".into(),
            Some(String::new()),
            1
        )
    );
    assert!(ledger_and_audit_ids(&db, "r").0.is_empty());
}

#[test]
fn detached_pending_follows_execution_across_reused_call_ids() {
    let db = setup(RunRoute::Mastra);
    append(&db, "before", CapabilityState::NotIssued).unwrap();
    let opening = approval("a", "r", "owner", 0);
    assert!(open_detached_approval(
        &db,
        &OpenApproval {
            execution_id: "before",
            ..opening
        }
    )
    .is_err());
    open_detached_approval(&db, &opening).unwrap();
    assert_eq!(
        append(&db, EXECUTION_ID, CapabilityState::NotIssued)
            .unwrap_err()
            .to_string(),
        "AGENT_RUN_PENDING_INTERACTION_EXISTS"
    );
    append(&db, "after", CapabilityState::NotIssued).unwrap();
    assert!(append(&db, "shadow", CapabilityState::AwaitingApproval).is_err());
    let update = |execution_id, capability_state| {
        agent_runs::update_tool_call(
            &db,
            ToolCallUpdate {
                run_id: "r",
                owner: "owner",
                execution_id,
                tool_call_id: "tool",
                main_owned_provenance_id: None,
                capability_state: Some(capability_state),
                execution_state: None,
            },
        )
    };
    assert!(update("after", CapabilityState::AwaitingApproval).is_err());
    assert!(update(EXECUTION_ID, CapabilityState::Issued).is_err());
    let pending = agent_runs::get_pending_approval(&db, "r").unwrap().unwrap();
    assert_eq!(pending.execution_id, EXECUTION_ID);
    assert_eq!(pending.tool_call_id, "tool");
    expire_detached_approval(&db, &target()).unwrap();
    update("after", CapabilityState::AwaitingApproval).unwrap();
    open_detached_approval(
        &db,
        &OpenApproval {
            execution_id: "after",
            ..approval("b", "r", "owner", 2)
        },
    )
    .unwrap();
    assert_eq!(
        agent_runs::get_pending_approval(&db, "r")
            .unwrap()
            .unwrap()
            .execution_id,
        "after"
    );
    let next = DetachedApproval {
        run_version: 3,
        interaction_id: "b",
        ..target()
    };
    assert!(decide_detached_approval(&db, &next, ApprovalDecision::Approved).is_err());
    decide_detached_approval(
        &db,
        &DetachedApproval {
            execution_id: "after",
            ..next
        },
        ApprovalDecision::Approved,
    )
    .unwrap();
    update("after", CapabilityState::Issued).unwrap();
}

#[test]
fn detached_renderer_loss_keeps_the_original_execution_but_stops_decisions() {
    let db = setup(RunRoute::Mastra);
    open_detached_approval(&db, &approval("a", "r", "owner", 0)).unwrap();
    append(&db, "after", CapabilityState::NotIssued).unwrap();
    let pending = agent_runs::get_pending_approval(&db, "r").unwrap().unwrap();
    agent_runs::interrupt_run(
        &db,
        "r",
        "owner",
        ActiveStatus::Running,
        1,
        InterruptReason::RendererLost,
    )
    .unwrap();
    let interrupted = DetachedApproval {
        run_version: 2,
        ..target()
    };
    assert!(decide_detached_approval(&db, &interrupted, ApprovalDecision::Approved).is_err());
    assert!(expire_detached_approval(&db, &interrupted).is_err());
    assert_eq!(
        agent_runs::get_pending_approval(&db, "r").unwrap(),
        Some(pending)
    );
    assert_eq!(
        run_state(&db, "r"),
        ("interrupted".into(), 2, "owner".into())
    );
}

#[test]
fn detached_guards_route_owner_versions_and_interaction() {
    for route in [RunRoute::Legacy, RunRoute::Cli, RunRoute::CodexApp] {
        let db = setup(route);
        assert!(open_detached_approval(&db, &approval("a", "r", "owner", 0)).is_err());
        assert_eq!(run_state(&db, "r"), ("running".into(), 0, "owner".into()));
        assert!(agent_runs::get_pending_approval(&db, "r")
            .unwrap()
            .is_none());
    }
    let db = setup(RunRoute::Mastra);
    assert!(open_detached_approval(&db, &approval("a", "r", "other", 0)).is_err());
    assert!(open_detached_approval(&db, &approval("a", "r", "owner", 1)).is_err());
    for (tool_name, args_digest) in [("other", "digest"), ("write_scene", "other")] {
        let wrong = OpenApproval {
            tool_name,
            args_digest,
            ..approval("a", "r", "owner", 0)
        };
        assert!(open_detached_approval(&db, &wrong).is_err());
    }
    open_detached_approval(&db, &approval("a", "r", "owner", 0)).unwrap();
    assert!(open_detached_approval(&db, &approval("second", "r", "owner", 1)).is_err());
    assert!(
        agent_runs::decide_approval(&db, "r", "owner", 1, "a", 0, ApprovalDecision::Approved)
            .is_err()
    );
    for wrong in [
        DetachedApproval {
            owner: "other",
            ..target()
        },
        DetachedApproval {
            run_version: 0,
            ..target()
        },
        DetachedApproval {
            interaction_id: "other",
            ..target()
        },
        DetachedApproval {
            interaction_version: 1,
            ..target()
        },
        DetachedApproval {
            execution_id: "other",
            ..target()
        },
        DetachedApproval {
            tool_call_id: "other",
            ..target()
        },
    ] {
        assert!(decide_detached_approval(&db, &wrong, ApprovalDecision::Approved).is_err());
        assert!(invalidate_detached_approval(&db, &wrong).is_err());
        assert!(expire_detached_approval(&db, &wrong).is_err());
    }
    assert_eq!(run_state(&db, "r"), ("running".into(), 1, "owner".into()));
    assert_eq!(
        interaction_state(&db, "a"),
        ("approval".into(), "pending".into(), None, 0)
    );
    let db = setup(RunRoute::Mastra);
    agent_runs::open_approval(&db, &approval("a", "r", "owner", 0)).unwrap();
    assert!(expire_detached_approval(&db, &target()).is_err());
    assert_eq!(
        run_state(&db, "r"),
        ("waiting_approval".into(), 1, "owner".into())
    );
}
