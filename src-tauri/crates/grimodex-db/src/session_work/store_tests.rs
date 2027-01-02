use super::{
    LinkOutcome as Outcome, SessionWorkError as Error, ToolEffect as Effect,
    WorkTaskStatus as Status, WorkTaskTransitionRejectionReason as Rejection, *,
};
use crate::{execute::SqlOrigin, Database};

const PROJECT: &str = "session-work-project";
const CHAT: &str = "session-work-chat";
const OTHER_CHAT: &str = "other-chat";
const OTHER_PROJECT: &str = "other-project";
const FOREIGN_CHAT: &str = "foreign-chat";
const PLAN: &str = "plan";

fn fixture() -> Database {
    let db = crate::test_support::current_schema_memory().expect("current-schema fixture");
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects(id) VALUES ('session-work-project'), ('other-project');
             INSERT INTO chat_sessions(id, project_id)
             VALUES ('session-work-chat', 'session-work-project'),
                    ('other-chat', 'session-work-project'),
                    ('foreign-chat', 'other-project');",
        )?;
        Ok(())
    })
    .expect("seed chat sessions");
    db
}

fn new_task(id: &str) -> NewTask<'_> {
    NewTask {
        task_id: id,
        title: "Task",
        criterion: None,
        expects_write: false,
    }
}

fn add(db: &Database, ids: &[&str]) {
    let tasks: Vec<_> = ids.iter().map(|id| new_task(id)).collect();
    add_tasks(db, PROJECT, CHAT, PLAN, &tasks).expect("add tasks");
}

fn active(db: &Database) -> SessionPlan {
    read_session_plan(db, PROJECT, CHAT).unwrap().unwrap()
}

fn stored_plan(db: &Database, id: &str) -> SessionPlan {
    list_project_plans(db, PROJECT)
        .unwrap()
        .into_iter()
        .find(|plan| plan.plan_id == id)
        .unwrap()
}

fn record(
    db: &Database,
    task_id: &str,
    ref_id: &str,
    effect: Effect,
    outcome: Outcome,
) -> Result<LinkRecord> {
    main_record_task_link(
        db,
        PROJECT,
        CHAT,
        task_id,
        LinkKind::ToolCall,
        ref_id,
        Some(effect),
        Some(outcome),
    )
}

#[test]
fn session_tasks_reverted_is_unresolved_stage_evidence() {
    let reverted = Outcome::parse("reverted").expect("stage outcome");
    assert_eq!(reverted.as_str(), "reverted");
    assert!(is_valid_effect_outcome(Some("stage"), Some("reverted")));
    assert!(!is_valid_effect_outcome(Some("read"), Some("reverted")));
    let evidence = evidence_from_links(&[("tool_call", Some("stage"), Some("reverted"))]);
    assert!(evidence.has_unresolved_proposal);
    assert!(!evidence.has_applied_proposal);
}

#[test]
fn session_tasks_main_rejects_reverted_outcome() {
    let db = fixture();
    add(&db, &["t"]);
    record(&db, "t", "stage", Effect::Stage, Outcome::Proposed).unwrap();
    let input = serde_json::json!({
        "op":"record_task_link", "projectId":PROJECT, "chatSessionId":CHAT,
        "taskId":"t", "kind":"tool_call", "refId":"stage", "effect":"stage", "outcome":"reverted"
    });
    assert!(matches!(
        session_work_main(&db, input),
        Err(Error::InvalidInput)
    ));
}

#[test]
fn session_tasks_main_rejects_unknown_update_and_link_fields() {
    let db = fixture();
    add(&db, &["t"]);
    for input in [
        serde_json::json!({
            "op":"update_plan_agent", "projectId":PROJECT, "chatSessionId":CHAT,
            "update":{"kind":"reorder_tasks", "planId":PLAN, "expectedPlanVersion":1,
                      "taskIds":["t"], "actor":"author"}
        }),
        serde_json::json!({
            "op":"record_task_link", "projectId":PROJECT, "chatSessionId":CHAT,
            "taskId":"t", "kind":"tool_call", "refId":"stage", "effect":"stage",
            "outcome":"proposed", "actor":"author"
        }),
    ] {
        assert!(matches!(
            session_work_main(&db, input),
            Err(Error::InvalidInput)
        ));
    }
}

#[test]
fn session_tasks_agent_done_for_no_write_and_confirmed_write() {
    let db = fixture();
    add(&db, &["read", "write"]);
    agent_set_task_status(&db, PROJECT, CHAT, "read", 0, Status::Done, None).unwrap();
    record(&db, "write", "call", Effect::Mutate, Outcome::Pending).unwrap();
    record(&db, "write", "call", Effect::Mutate, Outcome::Confirmed).unwrap();
    agent_set_task_status(&db, PROJECT, CHAT, "write", 1, Status::Done, None).unwrap();
    for task in stored_plan(&db, PLAN).tasks {
        assert_eq!(task.done_by, Some(DoneBy::Agent));
    }
}

#[test]
fn session_tasks_reopen_conflicts_on_stale_task_or_plan_version() {
    let db = fixture();
    add(&db, &["t"]);
    agent_set_task_status(&db, PROJECT, CHAT, "t", 0, Status::Done, None).unwrap();
    let closed = stored_plan(&db, PLAN);
    assert_eq!(closed.status, PlanStatus::Closed);
    for stale_task in [true, false] {
        let mut snapshot = closed.clone();
        if stale_task {
            snapshot.tasks[0].version -= 1;
        } else {
            snapshot.version -= 1;
        }
        let result = write::immediate(&db, |tx| {
            write::reopen_task(tx, &snapshot.tasks[0], &snapshot, Status::Review, None)
        });
        assert!(matches!(result, Err(Error::Conflict)));
        assert_eq!(stored_plan(&db, PLAN), closed);
    }
}

#[test]
fn session_tasks_text_rejects_nul_and_reads_surrogate_with_other_tasks() {
    let db = fixture();
    for task in [
        NewTask {
            title: "a\0b",
            ..new_task("a")
        },
        NewTask {
            criterion: Some("a\0b"),
            ..new_task("a")
        },
    ] {
        assert!(matches!(
            add_tasks(&db, PROJECT, CHAT, PLAN, &[task]),
            Err(Error::InvalidInput)
        ));
    }
    add(&db, &["a", "b"]);
    assert!(matches!(
        agent_set_task_status(&db, PROJECT, CHAT, "a", 0, Status::Blocked, Some("a\0b")),
        Err(Error::InvalidInput)
    ));
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE session_work_tasks SET title = CAST(x'EDA080' AS TEXT),
                    criterion = CAST(x'EDA080' AS TEXT), status_reason = CAST(x'EDA080' AS TEXT)
             WHERE task_id = 'a'",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    let tasks = active(&db).tasks;
    assert_eq!(tasks.len(), 2);
    assert!(tasks[0].title.contains('\u{fffd}'));
    assert!(tasks[0].criterion.as_ref().unwrap().contains('\u{fffd}'));
    assert!(tasks[0]
        .status_reason
        .as_ref()
        .unwrap()
        .contains('\u{fffd}'));
    assert_eq!(tasks[1].title, "Task");
    assert_eq!(tasks[1].criterion, None);
    assert_eq!(tasks[1].status_reason, None);
}

#[test]
fn add_tasks_replay_cannot_raise_write_expectation() {
    let db = fixture();
    add(&db, &["a", "b"]);
    let initial = active(&db);
    assert!(matches!(
        add_tasks(
            &db,
            PROJECT,
            CHAT,
            PLAN,
            &[NewTask {
                expects_write: true,
                ..new_task("a")
            }],
        ),
        Err(Error::Conflict)
    ));
    assert_eq!(active(&db), initial);

    agent_raise_expects_write(&db, PROJECT, CHAT, "a", 0).unwrap();
    let raised = active(&db);
    add_tasks(&db, PROJECT, CHAT, PLAN, &[new_task("a")]).unwrap();
    assert_eq!(active(&db), raised);
}

#[test]
fn agent_cannot_remove_a_condition_or_cancel_restricted_tasks() {
    let db = fixture();
    add_tasks(
        &db,
        PROJECT,
        CHAT,
        PLAN,
        &[
            NewTask {
                criterion: Some("Keep the ending"),
                ..new_task("criterion")
            },
            NewTask {
                expects_write: true,
                ..new_task("write")
            },
            new_task("raised"),
        ],
    )
    .unwrap();
    let before = active(&db);
    assert!(matches!(
        add_tasks(&db, PROJECT, CHAT, PLAN, &[new_task("criterion")]),
        Err(Error::Conflict)
    ));
    for id in ["criterion", "write"] {
        assert!(matches!(
            agent_set_task_status(&db, PROJECT, CHAT, id, 0, Status::Cancelled, None),
            Err(Error::Transition(
                Rejection::AgentCannotCancelRestrictedTask
            ))
        ));
    }
    assert!(matches!(
        agent_set_task_status(&db, PROJECT, CHAT, "write", 0, Status::Done, None),
        Err(Error::Transition(Rejection::WriteNotConfirmed))
    ));
    assert_eq!(active(&db), before);

    assert!(matches!(
        agent_raise_expects_write(&db, PROJECT, CHAT, "raised", 1),
        Err(Error::VersionConflict { current_version: 0 })
    ));
    agent_raise_expects_write(&db, PROJECT, CHAT, "raised", 0).unwrap();
    let raised = active(&db);
    assert!(raised.tasks[2].expects_write);
    assert_eq!(raised.tasks[2].version, 1);
    agent_raise_expects_write(&db, PROJECT, CHAT, "raised", 0).unwrap();
    assert_eq!(active(&db), raised);
    assert!(matches!(
        agent_set_task_status(&db, PROJECT, CHAT, "raised", 1, Status::Done, None),
        Err(Error::Transition(Rejection::WriteNotConfirmed))
    ));
}

#[test]
fn raising_write_expectations_rejects_finished_tasks_unless_already_raised() {
    let db = fixture();
    add(&db, &["done", "cancelled", "raised"]);
    agent_raise_expects_write(&db, PROJECT, CHAT, "raised", 0).unwrap();
    author_set_task_status(&db, PROJECT, CHAT, "done", 0, Status::Done, None).unwrap();
    author_set_task_status(&db, PROJECT, CHAT, "cancelled", 0, Status::Cancelled, None).unwrap();
    let before = active(&db);
    for id in ["done", "cancelled"] {
        assert!(matches!(
            agent_raise_expects_write(&db, PROJECT, CHAT, id, 1),
            Err(Error::TaskFinished)
        ));
        assert_eq!(active(&db), before);
    }

    author_set_task_status(&db, PROJECT, CHAT, "raised", 1, Status::Done, None).unwrap();
    let closed = stored_plan(&db, PLAN);
    assert_eq!(closed.status, PlanStatus::Closed);
    assert!(matches!(
        agent_raise_expects_write(&db, PROJECT, CHAT, "done", 1),
        Err(Error::TaskFinished)
    ));
    agent_raise_expects_write(&db, PROJECT, CHAT, "raised", 0).unwrap();
    assert_eq!(stored_plan(&db, PLAN), closed);
}

#[test]
fn pending_mutation_blocks_completion_and_finished_tasks_reject_new_links() {
    let db = fixture();
    add(&db, &["task", "other"]);
    assert!(matches!(
        main_record_task_link(
            &db,
            PROJECT,
            CHAT,
            "task",
            LinkKind::ToolCall,
            "missing-effect",
            None,
            None
        ),
        Err(Error::InvalidInput)
    ));
    for (effect, outcome) in [
        (Effect::Mutate, Outcome::Proposed),
        (Effect::Read, Outcome::Applied),
    ] {
        assert!(matches!(
            record(&db, "task", "invalid", effect, outcome),
            Err(Error::InvalidInput)
        ));
    }
    assert_eq!(
        record(&db, "task", "write", Effect::Mutate, Outcome::Pending).unwrap(),
        LinkRecord::Recorded
    );
    let pending = active(&db);
    assert!(pending.tasks[0].expects_write);
    assert_eq!(pending.tasks[0].version, 1);
    assert_eq!(pending.version, 1);
    assert_eq!(
        record(&db, "task", "write", Effect::Mutate, Outcome::Pending).unwrap(),
        LinkRecord::Unchanged
    );
    assert_eq!(active(&db), pending);
    assert_eq!(
        main_record_task_link(
            &db,
            PROJECT,
            CHAT,
            "task",
            LinkKind::ToolCall,
            "write",
            Some(Effect::Mutate),
            None,
        )
        .unwrap(),
        LinkRecord::Unchanged
    );
    assert_eq!(active(&db), pending);
    assert!(matches!(
        record(
            &db,
            "task",
            "write",
            Effect::Destructive,
            Outcome::Confirmed
        ),
        Err(Error::Conflict)
    ));
    assert!(matches!(
        agent_set_task_status(&db, PROJECT, CHAT, "task", 0, Status::Done, None),
        Err(Error::VersionConflict { current_version: 1 })
    ));
    assert!(matches!(
        agent_set_task_status(&db, PROJECT, CHAT, "task", 1, Status::Done, None),
        Err(Error::Transition(Rejection::UnknownOutcome))
    ));

    author_edit_task(&db, PROJECT, CHAT, "task", 1, "Task", None, false).unwrap();
    assert!(matches!(
        agent_set_task_status(&db, PROJECT, CHAT, "task", 2, Status::Done, None),
        Err(Error::Transition(Rejection::UnknownOutcome))
    ));
    record(&db, "task", "read", Effect::Read, Outcome::Pending).unwrap();
    record(&db, "task", "write", Effect::Mutate, Outcome::Confirmed).unwrap();
    assert_eq!(active(&db).tasks[0].version, 3);
    assert!(matches!(
        record(&db, "task", "write", Effect::Mutate, Outcome::Failed),
        Err(Error::Conflict)
    ));
    agent_set_task_status(&db, PROJECT, CHAT, "task", 3, Status::Done, None).unwrap();
    assert_eq!(active(&db).tasks[0].done_by, Some(DoneBy::Agent));
    assert!(matches!(
        record(&db, "task", "late", Effect::Mutate, Outcome::Pending),
        Err(Error::TaskFinished)
    ));

    author_close_plan(&db, PROJECT, CHAT, PLAN, 1).unwrap();
    assert!(matches!(
        record(&db, "other", "late", Effect::Read, Outcome::Pending),
        Err(Error::PlanClosed)
    ));
    assert_eq!(
        record(&db, "task", "read", Effect::Read, Outcome::Confirmed).unwrap(),
        LinkRecord::Recorded
    );
    let closed = stored_plan(&db, PLAN);
    assert_eq!(closed.tasks[0].version, 4);
    assert_eq!(closed.version, 2);
    assert_eq!(
        closed.tasks[0].links[0].outcome,
        Some(StoredLinkValue::Known(Outcome::Confirmed))
    );
}

#[test]
fn recorded_final_link_outcomes_ignore_replays_and_reject_conflicting_outcomes() {
    let db = fixture();
    add(&db, &["task"]);
    for (effect, terminal, conflicting) in [
        (Effect::Mutate, Outcome::Confirmed, Outcome::Failed),
        (Effect::Mutate, Outcome::Rejected, Outcome::Confirmed),
        (Effect::Mutate, Outcome::Failed, Outcome::Rejected),
        (Effect::Stage, Outcome::Applied, Outcome::Rejected),
    ] {
        let ref_id = terminal.as_str();
        if terminal == Outcome::Applied {
            record(&db, "task", ref_id, effect, Outcome::Proposed).unwrap();
        } else if terminal == Outcome::Confirmed {
            record(&db, "task", ref_id, effect, Outcome::Pending).unwrap();
        }
        record(&db, "task", ref_id, effect, terminal).unwrap();
        let before = active(&db);
        let mut replays = vec![None, Some(Outcome::Pending), Some(Outcome::PendingApproval)];
        if effect == Effect::Stage {
            replays.push(Some(Outcome::Proposed));
        }
        for outcome in replays {
            assert_eq!(
                main_record_task_link(
                    &db,
                    PROJECT,
                    CHAT,
                    "task",
                    LinkKind::ToolCall,
                    ref_id,
                    Some(effect),
                    outcome,
                )
                .unwrap(),
                LinkRecord::Unchanged
            );
            assert_eq!(active(&db), before);
        }
        for outcome in [conflicting, Outcome::Unknown] {
            assert!(matches!(
                record(&db, "task", ref_id, effect, outcome),
                Err(Error::Conflict)
            ));
            assert_eq!(active(&db), before);
        }
    }
}

#[test]
fn resolves_only_missing_and_discarded_pending_stage_links_once() {
    let db = fixture();
    add(&db, &["t"]);
    write::immediate(&db, |tx| {
        tx.execute(
            "INSERT INTO tree_nodes(id, project_id, node_type, title)
             VALUES ('scene', ?1, 'scene', 'Scene')",
            [PROJECT],
        )?;
        let stage = |status: &str| {
            tx.execute(
                "INSERT INTO prose_staging(id, project_id, scene_id, proposed_content,
                                           base_version, status, source_surface)
                 VALUES (?1, ?2, 'scene', '', 0, ?1, 'app')",
                [status, PROJECT],
            )
        };
        stage("discarded")?;
        stage("accepted")?;
        stage("proposed")?;
        // 現行の staging の CHECK にない状態も、破棄扱いしないことを確かめる。
        tx.execute_batch("PRAGMA ignore_check_constraints = ON")?;
        stage("pending_approval")?;
        tx.execute_batch("PRAGMA ignore_check_constraints = OFF")?;

        let cases = [
            ("missing", "tool_call", "stage", "pending", "unknown"),
            ("discarded", "tool_call", "stage", "pending", "unknown"),
            ("accepted", "tool_call", "stage", "pending", "pending"),
            ("proposed", "tool_call", "stage", "pending", "pending"),
            ("pending_approval", "tool_call", "stage", "pending", "pending"),
            ("settled", "tool_call", "stage", "proposed", "proposed"),
            ("mutation", "tool_call", "mutate", "pending", "pending"),
            ("message", "chat_message", "stage", "pending", "pending"),
        ];
        for (id, kind, effect, outcome, _) in cases {
            tx.execute(
                "INSERT INTO session_work_task_links(task_id, kind, ref_id, effect, outcome, updated_at)
                 VALUES ('t', ?1, ?2, ?3, ?4, 'before')",
                [kind, id, effect, outcome],
            )?;
        }
        assert_eq!(main_resolve_stale_stage_links(tx, PROJECT, CHAT)?, 2);
        assert_eq!(main_resolve_stale_stage_links(tx, PROJECT, CHAT)?, 0);
        for (id, _, _, before, expected) in cases {
            let (outcome, updated): (String, bool) = tx.query_row(
                "SELECT outcome, updated_at <> 'before' FROM session_work_task_links WHERE ref_id = ?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(outcome, expected, "{id}");
            assert_eq!(updated, before != expected, "{id}");
        }
        Ok(())
    })
    .unwrap();
}

#[test]
fn stale_stage_links_scope_plans_by_project_and_chat_and_staging_by_project() {
    let db = fixture();
    add(&db, &["t"]);
    for id in ["missing", "foreign-stage"] {
        record(&db, "t", id, Effect::Stage, Outcome::Pending).unwrap();
    }
    write::immediate(&db, |tx| {
        tx.execute(
            "INSERT INTO tree_nodes(id, project_id, node_type, title)
             VALUES ('foreign-scene', ?1, 'scene', 'Scene')",
            [OTHER_PROJECT],
        )?;
        tx.execute(
            "INSERT INTO prose_staging(id, project_id, scene_id, proposed_content,
                                       base_version, status, source_surface)
             VALUES ('foreign-stage', ?1, 'foreign-scene', '', 0, 'proposed', 'app')",
            [OTHER_PROJECT],
        )?;
        assert_eq!(main_resolve_stale_stage_links(tx, OTHER_PROJECT, CHAT)?, 0);
        assert_eq!(main_resolve_stale_stage_links(tx, PROJECT, OTHER_CHAT)?, 0);
        assert_eq!(main_resolve_stale_stage_links(tx, PROJECT, CHAT)?, 2);
        Ok(())
    })
    .unwrap();
}

#[test]
fn pending_answer_is_only_recorded_for_ui() {
    let db = fixture();
    add(&db, &["t"]);
    let pending = Outcome::PendingAnswer;
    for effect in [
        Effect::Read,
        Effect::Mutate,
        Effect::Destructive,
        Effect::Stage,
    ] {
        assert!(matches!(
            record(&db, "t", "question", effect, pending),
            Err(Error::InvalidInput)
        ));
    }
    record(&db, "t", "question", Effect::Ui, pending).unwrap();
    assert_eq!(
        active(&db).tasks[0].links[0].outcome,
        Some(StoredLinkValue::Known(pending))
    );
}

#[test]
fn answering_one_question_leaves_the_other_pending() {
    let db = fixture();
    add(&db, &["t"]);
    for id in ["a", "b"] {
        record(&db, "t", id, Effect::Ui, Outcome::PendingAnswer).unwrap();
    }
    record(&db, "t", "a", Effect::Ui, Outcome::Confirmed).unwrap();
    let plan = active(&db);
    let links = &plan.tasks[0].links;
    assert_eq!(links.len(), 2);
    assert_eq!(
        links[0].outcome,
        Some(StoredLinkValue::Known(Outcome::Confirmed))
    );
    assert_eq!(
        links[1].outcome,
        Some(StoredLinkValue::Known(Outcome::PendingAnswer))
    );
}

#[test]
fn pending_answer_cleanup_preserves_only_resumable_unanswered_questions() {
    let db = fixture();
    add(&db, &["t"]);
    let cases = [
        ("resume", CHAT, "legacy", true, "pending"),
        ("blocked", CHAT, "legacy", false, "pending"),
        ("old-mastra", CHAT, "mastra", true, "pending"),
        ("answered", CHAT, "legacy", true, "resolved"),
        ("elsewhere", OTHER_CHAT, "legacy", true, "pending"),
    ];
    for (id, chat, route, resumable, status) in cases {
        let ref_id = format!("execution:{id}");
        record(&db, "t", &ref_id, Effect::Ui, Outcome::PendingAnswer).unwrap();
        write::immediate(&db, |tx| {
            tx.execute(
                "INSERT INTO agent_runs(run_id, root_run_id, project_id, chat_session_id, turn_id,
                    route, origin_user_message_id, model_provider_id, model_id, endpoint_hash,
                    execution_owner, status, resumable, not_resumable_reason)
                 VALUES (?1, ?1, ?2, ?3, ?1, ?4, 'user', 'provider', 'model', 'hash', 'owner',
                    'interrupted', ?5, CASE WHEN NOT ?5 THEN 'restored_from_copy' END)",
                rusqlite::params![id, PROJECT, chat, route, resumable],
            )?;
            tx.execute(
                "INSERT INTO agent_run_interactions(interaction_id, run_id, root_run_id,
                    chat_session_id, kind, tool_call_id, tool_name, args_digest, request, status)
                 VALUES ('interaction-' || ?1, ?1, ?1, ?2, 'user_question', ?1, 'ask_user', 'digest', '', ?3)",
                [id, chat, status],
            )?;
            Ok(())
        })
        .unwrap();
    }
    let cleanup = || {
        session_work_main(
            &db,
            serde_json::json!({"op":"resolve_pending_answer_links", "projectId":PROJECT, "chatSessionId":CHAT}),
        )
        .unwrap()
    };
    assert_eq!(cleanup(), 4);
    assert_eq!(cleanup(), 0);
    for link in &active(&db).tasks[0].links {
        let expected = if link.ref_id == "execution:resume" {
            Outcome::PendingAnswer
        } else {
            Outcome::Failed
        };
        assert_eq!(link.outcome, Some(StoredLinkValue::Known(expected)));
    }
}

#[test]
fn resolves_pending_answers_once_in_their_project_and_chat() {
    let db = fixture();
    add(&db, &["t"]);
    let ask = |id| record(&db, "t", id, Effect::Ui, Outcome::PendingAnswer);
    let resolve = |project, chat, id| {
        write::immediate(&db, |tx| {
            SessionPlan::main_resolve_pending_answer_links(tx, project, chat, id)
        })
    };
    ask("a").unwrap();
    ask("b").unwrap();
    record(&db, "t", "other", Effect::Ui, Outcome::Pending).unwrap();
    assert!(matches!(
        resolve(PROJECT, CHAT, Some("")),
        Err(Error::InvalidInput)
    ));
    assert_eq!(resolve(OTHER_PROJECT, CHAT, Some("a")).unwrap(), 0);
    assert_eq!(resolve(PROJECT, OTHER_CHAT, Some("a")).unwrap(), 0);
    assert_eq!(resolve(PROJECT, CHAT, Some("a")).unwrap(), 2);
    assert_eq!(resolve(PROJECT, CHAT, Some("b")).unwrap(), 0);
    assert_eq!(ask("a").unwrap(), LinkRecord::Unchanged);
    ask("c").unwrap();
    assert_eq!(resolve(PROJECT, CHAT, None).unwrap(), 1);
    let plan = active(&db);
    for (id, expected) in [
        ("a", Outcome::Confirmed),
        ("b", Outcome::Failed),
        ("c", Outcome::Failed),
        ("other", Outcome::Pending),
    ] {
        let link = plan.tasks[0].links.iter().find(|l| l.ref_id == id).unwrap();
        assert_eq!(link.outcome, Some(StoredLinkValue::Known(expected)), "{id}");
    }
}

#[test]
fn resolves_only_stale_approval_links_in_the_same_chat_once() {
    let db = fixture();
    add(&db, &["t"]);
    let cases = [
        ("missing", Effect::Stage, Outcome::Failed),
        ("pending", Effect::Stage, Outcome::Failed),
        ("superseded", Effect::Stage, Outcome::Failed),
        ("expired", Effect::Stage, Outcome::Failed),
        ("cancelled", Effect::Stage, Outcome::Failed),
        ("cancelled-null", Effect::Stage, Outcome::Failed),
        ("rejected", Effect::Mutate, Outcome::Failed),
        ("approved", Effect::Destructive, Outcome::Unknown),
        ("cleared", Effect::Mutate, Outcome::Unknown),
        ("resolved-null", Effect::Stage, Outcome::Unknown),
        ("unrecognized", Effect::Stage, Outcome::Unknown),
        ("live", Effect::Stage, Outcome::PendingApproval),
        ("writing", Effect::Destructive, Outcome::PendingApproval),
    ];
    for (id, effect, _) in cases {
        record(&db, "t", id, effect, Outcome::PendingApproval).unwrap();
    }
    record(&db, "t", "proposal", Effect::Stage, Outcome::Pending).unwrap();
    write::immediate(&db, |tx| {
        for (run, status) in [("old", "interrupted"), ("current", "running")] {
            tx.execute(
                "INSERT INTO agent_runs(run_id, root_run_id, project_id, chat_session_id, turn_id,
                    route, origin_user_message_id, model_provider_id, model_id, endpoint_hash,
                    execution_owner, status)
                 VALUES (?1, ?1, ?2, ?3, ?1, 'mastra', 'user', 'provider', 'model', 'hash', 'owner', ?4)",
                [run, PROJECT, CHAT, status],
            )?;
        }
        for (id, run, status, resolution) in [
            ("pending", "old", "pending", None),
            ("superseded", "old", "superseded", None),
            ("expired", "old", "expired", None),
            ("cancelled", "old", "cancelled", Some("")),
            ("cancelled-null", "old", "cancelled", None),
            ("rejected", "old", "resolved", Some("rejected")),
            ("approved", "old", "resolved", Some("approved")),
            ("cleared", "old", "resolved", Some("")),
            ("resolved-null", "old", "resolved", None),
            ("unrecognized", "old", "resolved", Some("future-value")),
            ("live", "current", "pending", None),
            ("writing", "current", "resolved", Some("approved")),
        ] {
            tx.execute(
                "INSERT INTO agent_run_interactions(interaction_id, run_id, root_run_id,
                    chat_session_id, kind, tool_call_id, tool_name, args_digest, request, status, resolution)
                 VALUES (?1, ?2, ?2, ?3, 'approval', ?1, 'tool', 'digest', '', ?4, ?5)",
                rusqlite::params![id, run, CHAT, status, resolution],
            )?;
        }
        let resolve = |project, chat| SessionPlan::main_resolve_stale_approval_links(tx, project, chat);
        assert_eq!(resolve(OTHER_PROJECT, CHAT)?, 0);
        assert_eq!(resolve(PROJECT, OTHER_CHAT)?, 0);
        assert_eq!(resolve(PROJECT, CHAT)?, 8 + 3);
        assert_eq!(resolve(PROJECT, CHAT)?, 0);
        for (status, target) in [
            ("waiting_approval", None),
            ("waiting_user", None),
            ("finalizing", Some("completed")),
        ] {
            tx.execute(
                "UPDATE agent_runs SET status = ?1, finalizing_target_status = ?2,
                    finalizing_target_reason = ?2, origin_assistant_message_id = 'assistant'
                 WHERE run_id = 'current'",
                rusqlite::params![status, target],
            )?;
            assert_eq!(resolve(PROJECT, CHAT)?, 0, "{status}");
        }
        Ok(())
    })
    .unwrap();
    let plan = active(&db);
    let links = &plan.tasks[0].links;
    for (id, _, expected) in cases {
        let link = links.iter().find(|link| link.ref_id == id).unwrap();
        assert_eq!(link.outcome, Some(StoredLinkValue::Known(expected)), "{id}");
    }
}

#[test]
fn stale_approval_links_preserve_other_effects_kinds_and_chats() {
    let db = fixture();
    add(&db, &["t"]);
    add_tasks(&db, PROJECT, OTHER_CHAT, "other-plan", &[new_task("other")]).unwrap();
    write::immediate(&db, |tx| {
        for (task, id, kind, effect) in [
            ("t", "read", "tool_call", "read"),
            ("t", "ui", "tool_call", "ui"),
            ("t", "message", "chat_message", "stage"),
            ("other", "other-chat", "tool_call", "mutate"),
        ] {
            tx.execute(
                "INSERT INTO session_work_task_links(task_id, kind, ref_id, effect, outcome, updated_at)
                 VALUES (?1, ?2, ?3, ?4, 'pending_approval', 'before')",
                [task, kind, id, effect],
            )?;
        }
        assert_eq!(SessionPlan::main_resolve_stale_approval_links(tx, PROJECT, CHAT)?, 0);
        let unchanged: i64 = tx.query_row(
            "SELECT count(*) FROM session_work_task_links
             WHERE outcome = 'pending_approval' AND updated_at = 'before'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(unchanged, 4);
        Ok(())
    })
    .unwrap();
}

#[test]
fn proposal_candidate_requires_one_in_progress_task_without_pending_approval() {
    let db = fixture();
    add(&db, &["waiting", "free", "ready"]);
    agent_set_task_status(&db, PROJECT, CHAT, "waiting", 0, Status::InProgress, None).unwrap();
    record(
        &db,
        "waiting",
        "wait",
        Effect::Stage,
        Outcome::PendingApproval,
    )
    .unwrap();
    assert!(SessionPlan::proposal_candidate(&active(&db).tasks).is_none());

    agent_set_task_status(&db, PROJECT, CHAT, "free", 0, Status::InProgress, None).unwrap();
    record(&db, "free", "proposal", Effect::Stage, Outcome::Pending).unwrap();
    let plan = active(&db);
    assert_eq!(
        SessionPlan::proposal_candidate(&plan.tasks),
        Some(&plan.tasks[1])
    );

    record(&db, "waiting", "wait", Effect::Stage, Outcome::Failed).unwrap();
    assert!(SessionPlan::proposal_candidate(&active(&db).tasks).is_none());
}

#[test]
fn failed_stage_link_ignores_a_proposed_replay() {
    let db = fixture();
    add(&db, &["task"]);
    record(&db, "task", "ps-failed", Effect::Stage, Outcome::Failed).unwrap();
    let before = active(&db);
    assert_eq!(
        main_record_task_link(
            &db,
            PROJECT,
            CHAT,
            "task",
            LinkKind::ToolCall,
            "ps-failed",
            Some(Effect::Stage),
            Some(Outcome::Proposed),
        )
        .unwrap(),
        LinkRecord::Unchanged
    );
    assert_eq!(active(&db), before);
}

#[test]
fn reverted_stage_link_ignores_a_proposed_replay() {
    let db = fixture();
    add(&db, &["task"]);
    record(&db, "task", "ps-reverted", Effect::Stage, Outcome::Reverted).unwrap();
    let before = active(&db);
    assert_eq!(
        main_record_task_link(
            &db,
            PROJECT,
            CHAT,
            "task",
            LinkKind::ToolCall,
            "ps-reverted",
            Some(Effect::Stage),
            Some(Outcome::Proposed),
        )
        .unwrap(),
        LinkRecord::Unchanged
    );
    assert_eq!(active(&db), before);
}

#[test]
fn only_main_completes_review_after_all_proposals_are_resolved() {
    let db = fixture();
    add(&db, &["early", "late"]);
    for task in ["early", "late"] {
        record(&db, task, "proposal", Effect::Stage, Outcome::Proposed).unwrap();
        assert!(matches!(
            agent_set_task_status(&db, PROJECT, CHAT, task, 0, Status::Done, None),
            Err(Error::Transition(Rejection::ProposalUnresolved))
        ));
    }
    main_complete_applied_proposal(&db, PROJECT, "early", "proposal").unwrap();
    assert_eq!(active(&db).tasks[0].status, Status::Ready);
    assert_eq!(active(&db).tasks[0].version, 0);
    assert!(matches!(
        agent_set_task_status(&db, PROJECT, CHAT, "early", 0, Status::Done, None),
        Err(Error::Transition(Rejection::MainCompletionOnly))
    ));
    agent_set_task_status(&db, PROJECT, CHAT, "early", 0, Status::Review, None).unwrap();
    let completed = active(&db);
    assert_eq!(completed.tasks[0].status, Status::Done);
    assert_eq!(completed.tasks[0].done_by, Some(DoneBy::Main));
    assert_eq!(completed.tasks[0].version, 1);
    agent_set_task_status(
        &db,
        PROJECT,
        CHAT,
        "early",
        0,
        Status::Review,
        Some("Retry"),
    )
    .unwrap();
    assert!(matches!(
        agent_set_task_status(&db, PROJECT, CHAT, "early", 1, Status::Review, None),
        Err(Error::Transition(Rejection::TerminalAuthorOnly))
    ));
    assert!(matches!(
        author_set_task_status(&db, PROJECT, CHAT, "early", 0, Status::Review, None),
        Err(Error::VersionConflict { current_version: 1 })
    ));
    assert_eq!(active(&db), completed);

    record(
        &db,
        "late",
        "second",
        Effect::Stage,
        Outcome::PendingApproval,
    )
    .unwrap();
    agent_set_task_status(&db, PROJECT, CHAT, "late", 0, Status::Review, None).unwrap();
    main_complete_applied_proposal(&db, PROJECT, "late", "proposal").unwrap();
    assert_eq!(active(&db).tasks[1].status, Status::Review);
    assert_eq!(active(&db).tasks[1].version, 1);
    main_complete_applied_proposal(&db, PROJECT, "late", "second").unwrap();

    let closed = stored_plan(&db, PLAN);
    assert_eq!(closed.status, PlanStatus::Closed);
    assert_eq!(closed.tasks[1].done_by, Some(DoneBy::Main));
    assert_eq!(closed.tasks[1].version, 2);
    agent_set_task_status(&db, PROJECT, CHAT, "early", 0, Status::Review, None).unwrap();
    main_complete_applied_proposal(&db, PROJECT, "late", "second").unwrap();
    assert!(matches!(
        agent_set_task_status(&db, PROJECT, CHAT, "late", 1, Status::Done, None),
        Err(Error::VersionConflict { current_version: 2 })
    ));
    assert!(matches!(
        main_complete_applied_proposal(&db, PROJECT, "late", "unlinked"),
        Err(Error::NotFound)
    ));
    assert_eq!(stored_plan(&db, PLAN), closed);
}

#[test]
fn recording_a_rejected_proposal_completes_review_after_another_was_applied() {
    let db = fixture();
    add(&db, &["task"]);
    for ref_id in ["x", "y"] {
        record(&db, "task", ref_id, Effect::Stage, Outcome::Proposed).unwrap();
    }
    agent_set_task_status(&db, PROJECT, CHAT, "task", 0, Status::Review, None).unwrap();
    main_complete_applied_proposal(&db, PROJECT, "task", "x").unwrap();
    assert_eq!(active(&db).tasks[0].status, Status::Review);

    assert_eq!(
        record(&db, "task", "y", Effect::Stage, Outcome::Rejected).unwrap(),
        LinkRecord::Recorded
    );
    let plan = stored_plan(&db, PLAN);
    assert_eq!(plan.status, PlanStatus::Closed);
    assert_eq!(plan.tasks[0].status, Status::Done);
    assert_eq!(plan.tasks[0].done_by, Some(DoneBy::Main));
    assert_eq!(
        plan.tasks[0].links[1].outcome,
        Some(StoredLinkValue::Known(Outcome::Rejected))
    );
}

#[test]
fn applying_a_proposal_requires_a_receipt_for_the_current_task() {
    let db = fixture();
    add(&db, &["a"]);
    record(&db, "a", "proposal", Effect::Stage, Outcome::Proposed).unwrap();
    author_delete_task(&db, PROJECT, CHAT, "a", 0).unwrap();
    add_tasks(
        &db,
        PROJECT,
        CHAT,
        "replacement-plan",
        &[NewTask {
            expects_write: true,
            ..new_task("a")
        }],
    )
    .unwrap();
    agent_set_task_status(&db, PROJECT, CHAT, "a", 0, Status::Review, None).unwrap();
    let reviewing = active(&db);

    assert!(matches!(
        main_complete_applied_proposal(&db, PROJECT, "a", "proposal"),
        Err(Error::NotFound)
    ));
    assert_eq!(active(&db), reviewing);
}

#[test]
fn write_success_requires_a_receipt_for_the_current_task() {
    let db = fixture();
    add(&db, &["a"]);
    record(&db, "a", "write", Effect::Mutate, Outcome::Pending).unwrap();
    author_delete_task(&db, PROJECT, CHAT, "a", 1).unwrap();
    add_tasks(
        &db,
        PROJECT,
        CHAT,
        "replacement-plan",
        &[NewTask {
            expects_write: true,
            ..new_task("a")
        }],
    )
    .unwrap();
    let before = active(&db);
    assert!(before.tasks[0].links.is_empty());
    let error = record(&db, "a", "write", Effect::Mutate, Outcome::Confirmed).unwrap_err();
    assert!(matches!(error, Error::ReceiptMissing));
    assert_eq!(error.to_string(), "receipt-missing");
    assert_eq!(active(&db), before);
    assert!(matches!(
        agent_set_task_status(&db, PROJECT, CHAT, "a", 0, Status::Done, None),
        Err(Error::Transition(Rejection::WriteNotConfirmed))
    ));
    for (effect, outcome) in [
        (Effect::Stage, Outcome::Applied),
        (Effect::Destructive, Outcome::Confirmed),
    ] {
        assert!(matches!(
            record(&db, "a", "unlinked", effect, outcome),
            Err(Error::ReceiptMissing)
        ));
    }
    assert_eq!(active(&db), before);
}

#[test]
fn read_and_non_tool_links_share_a_cap_and_do_not_affect_completion_or_versions() {
    let db = fixture();
    add(&db, &["task"]);
    let before = active(&db);
    assert!(matches!(
        main_record_task_link(
            &db,
            PROJECT,
            CHAT,
            "task",
            LinkKind::AgentRun,
            "run",
            Some(Effect::Mutate),
            Some(Outcome::Pending),
        ),
        Err(Error::InvalidInput)
    ));
    assert_eq!(active(&db), before);
    assert_eq!(
        main_record_task_link(
            &db,
            PROJECT,
            CHAT,
            "task",
            LinkKind::AgentRun,
            "run",
            None,
            Some(Outcome::Pending),
        )
        .unwrap(),
        LinkRecord::Recorded
    );
    for index in 0..499 {
        assert_eq!(
            record(
                &db,
                "task",
                &format!("read-{index}"),
                Effect::Read,
                Outcome::Pending
            )
            .unwrap(),
            LinkRecord::Recorded
        );
    }
    assert_eq!(
        record(&db, "task", "overflow", Effect::Ui, Outcome::Pending).unwrap(),
        LinkRecord::Skipped
    );
    assert_eq!(
        record(&db, "task", "read-0", Effect::Read, Outcome::Confirmed).unwrap(),
        LinkRecord::Recorded
    );
    let plan = active(&db);
    assert_eq!(plan.tasks[0].links.len(), 500);
    assert_eq!(plan.tasks[0].version, before.tasks[0].version);
    assert_eq!(plan.tasks[0].updated_at, before.tasks[0].updated_at);
    assert!(!plan.tasks[0].expects_write);
    assert_eq!(plan.version, before.version);
    agent_set_task_status(&db, PROJECT, CHAT, "task", 0, Status::Done, None).unwrap();
    assert_eq!(stored_plan(&db, PLAN).tasks[0].done_by, Some(DoneBy::Agent));
}

#[test]
fn completion_link_cap_blocks_agent_and_main_but_allows_authors() {
    let db = fixture();
    add(&db, &["agent", "main"]);
    for index in 0..499 {
        let id = format!("write-{index}");
        for task in ["agent", "main"] {
            record(&db, task, &id, Effect::Mutate, Outcome::Pending).unwrap();
            record(&db, task, &id, Effect::Mutate, Outcome::Confirmed).unwrap();
        }
    }
    record(&db, "agent", "last", Effect::Destructive, Outcome::Pending).unwrap();
    record(
        &db,
        "agent",
        "last",
        Effect::Destructive,
        Outcome::Confirmed,
    )
    .unwrap();
    record(&db, "main", "proposal", Effect::Stage, Outcome::Proposed).unwrap();
    assert_eq!(
        record(&db, "agent", "read", Effect::Read, Outcome::Pending).unwrap(),
        LinkRecord::Recorded
    );
    assert!(matches!(
        record(&db, "agent", "overflow", Effect::Stage, Outcome::Proposed),
        Err(Error::Limit)
    ));
    assert!(matches!(
        agent_set_task_status(&db, PROJECT, CHAT, "agent", 1, Status::Done, None),
        Err(Error::Limit)
    ));

    agent_set_task_status(&db, PROJECT, CHAT, "main", 1, Status::Review, None).unwrap();
    main_complete_applied_proposal(&db, PROJECT, "main", "proposal").unwrap();
    let bounded = active(&db);
    assert_eq!(bounded.tasks[1].status, Status::Review);
    assert_eq!(bounded.tasks[1].version, 2);
    assert_eq!(
        bounded.tasks[1].links[0].outcome,
        Some(StoredLinkValue::Known(Outcome::Applied))
    );
    author_set_task_status(&db, PROJECT, CHAT, "agent", 1, Status::Done, None).unwrap();
    author_set_task_status(&db, PROJECT, CHAT, "main", 2, Status::Done, None).unwrap();
    assert!(stored_plan(&db, PLAN)
        .tasks
        .iter()
        .all(|task| task.done_by == Some(DoneBy::Author)));
}

#[test]
fn list_project_plans_skips_only_the_plan_with_an_unknown_link_kind() {
    let db = fixture();
    add(&db, &["a"]);
    add_tasks(&db, PROJECT, OTHER_CHAT, "readable-plan", &[new_task("b")]).unwrap();
    db.with_conn(|conn| {
        conn.execute_batch(
            "PRAGMA ignore_check_constraints = ON;
             INSERT INTO session_work_task_links(task_id, kind, ref_id) VALUES ('a', 'unknown', 'ref');
             PRAGMA ignore_check_constraints = OFF;",
        )?;
        Ok(())
    })
    .unwrap();

    assert!(matches!(
        read_session_plan(&db, PROJECT, CHAT),
        Err(Error::Database(_))
    ));
    let readable = read_session_plan(&db, PROJECT, OTHER_CHAT)
        .unwrap()
        .unwrap();
    assert_eq!(list_project_plans(&db, PROJECT).unwrap(), [readable]);
}

#[test]
fn list_project_plans_propagates_link_query_errors() {
    let db = fixture();
    add(&db, &["a"]);
    db.with_conn(|conn| {
        conn.execute_batch("DROP TABLE session_work_task_links")?;
        Ok(())
    })
    .unwrap();
    assert!(matches!(
        list_project_plans(&db, PROJECT),
        Err(Error::Database(_))
    ));
}

#[test]
fn unknown_stored_effects_and_outcomes_block_agent_completion() {
    let db = fixture();
    add(&db, &["effect", "outcome"]);
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO session_work_task_links(task_id, kind, ref_id, effect, outcome)
             VALUES ('effect', 'tool_call', 'unknown-effect', 'new-effect', 'confirmed'),
                    ('outcome', 'tool_call', 'unknown-outcome', 'stage', 'new-outcome');",
        )?;
        Ok(())
    })
    .unwrap();
    let plan = active(&db);
    assert_eq!(
        plan.tasks[0].links[0].effect,
        Some(StoredLinkValue::Unrecognized("new-effect".into()))
    );
    assert_eq!(
        plan.tasks[1].links[0].outcome,
        Some(StoredLinkValue::Unrecognized("new-outcome".into()))
    );
    for task in ["effect", "outcome"] {
        assert!(matches!(
            agent_set_task_status(&db, PROJECT, CHAT, task, 0, Status::Done, None),
            Err(Error::Transition(Rejection::UnknownOutcome))
        ));
    }
}

#[test]
fn ownership_replays_and_ordered_updates_use_the_saved_versions() {
    let db = fixture();
    assert!(read_session_plan(&db, PROJECT, CHAT).unwrap().is_none());
    assert!(matches!(
        read_session_plan(&db, PROJECT, FOREIGN_CHAT),
        Err(Error::NotFound)
    ));
    assert!(matches!(
        add_tasks(&db, PROJECT, FOREIGN_CHAT, PLAN, &[new_task("task")]),
        Err(Error::NotFound)
    ));
    add(&db, &["a", "b", "c"]);
    let initial = active(&db);
    assert!(list_project_plans(&db, OTHER_PROJECT).unwrap().is_empty());
    assert!(matches!(
        add_tasks(&db, PROJECT, OTHER_CHAT, PLAN, &[new_task("other")]),
        Err(Error::NotFound)
    ));
    assert!(matches!(
        add_tasks(&db, PROJECT, OTHER_CHAT, "other-plan", &[new_task("a")]),
        Err(Error::Conflict)
    ));
    assert!(matches!(
        add_tasks(
            &db,
            OTHER_PROJECT,
            FOREIGN_CHAT,
            "foreign-plan",
            &[new_task("a")]
        ),
        Err(Error::Conflict)
    ));
    assert!(matches!(
        add_tasks(
            &db,
            PROJECT,
            CHAT,
            PLAN,
            &[new_task("a"), new_task("fresh")]
        ),
        Err(Error::Conflict)
    ));
    assert!(matches!(
        reorder_tasks(&db, OTHER_PROJECT, FOREIGN_CHAT, PLAN, 1, &["a", "b", "c"]),
        Err(Error::NotFound)
    ));
    assert!(matches!(
        agent_set_task_status(
            &db,
            OTHER_PROJECT,
            FOREIGN_CHAT,
            "a",
            0,
            Status::InProgress,
            None
        ),
        Err(Error::NotFound)
    ));
    assert!(matches!(
        main_record_task_link(
            &db,
            OTHER_PROJECT,
            FOREIGN_CHAT,
            "a",
            LinkKind::ChatMessage,
            "message",
            None,
            None
        ),
        Err(Error::NotFound)
    ));
    assert!(matches!(
        author_delete_task(&db, OTHER_PROJECT, FOREIGN_CHAT, "a", 0),
        Err(Error::NotFound)
    ));
    assert!(matches!(
        author_delete_plan(&db, OTHER_PROJECT, FOREIGN_CHAT, PLAN, 1),
        Err(Error::NotFound)
    ));
    assert_eq!(active(&db), initial);

    add_tasks(
        &db,
        PROJECT,
        CHAT,
        "unused",
        &[new_task("c"), new_task("a"), new_task("b")],
    )
    .unwrap();
    assert_eq!(active(&db), initial);
    for ids in [&["a", "b"][..], &["a", "a", "c"], &["a", "b", "absent"]] {
        assert!(matches!(
            reorder_tasks(&db, PROJECT, CHAT, PLAN, 1, ids),
            Err(Error::InvalidInput)
        ));
    }
    assert!(matches!(
        reorder_tasks(&db, PROJECT, CHAT, PLAN, 0, &["c", "b", "a"]),
        Err(Error::VersionConflict { current_version: 1 })
    ));
    reorder_tasks(&db, PROJECT, CHAT, PLAN, 1, &["c", "b", "a"]).unwrap();
    let reordered = active(&db);
    assert_eq!(reordered.version, 2);
    assert_eq!(
        reordered
            .tasks
            .iter()
            .map(|task| (task.task_id.as_str(), task.position, task.version))
            .collect::<Vec<_>>(),
        [("c", 0, 1), ("b", 1, 0), ("a", 2, 1)]
    );
    reorder_tasks(&db, PROJECT, CHAT, PLAN, 1, &["c", "b", "a"]).unwrap();
    assert_eq!(active(&db), reordered);
    reorder_tasks(&db, PROJECT, CHAT, PLAN, 2, &["c", "b", "a"]).unwrap();
    assert_eq!(active(&db), reordered);
    assert!(matches!(
        reorder_tasks(&db, PROJECT, CHAT, PLAN, 3, &["c", "b", "a"]),
        Err(Error::VersionConflict { current_version: 2 })
    ));

    agent_set_task_status(
        &db,
        PROJECT,
        CHAT,
        "c",
        1,
        Status::InProgress,
        Some("First"),
    )
    .unwrap();
    let progressing = active(&db);
    agent_set_task_status(
        &db,
        PROJECT,
        CHAT,
        "c",
        1,
        Status::InProgress,
        Some("Retry"),
    )
    .unwrap();
    assert_eq!(active(&db), progressing);
    assert!(matches!(
        agent_set_task_status(&db, PROJECT, CHAT, "c", 2, Status::InProgress, None),
        Err(Error::Transition(Rejection::SameStatus))
    ));
    assert!(matches!(
        agent_set_task_status(&db, PROJECT, CHAT, "c", 1, Status::Blocked, None),
        Err(Error::VersionConflict { current_version: 2 })
    ));
    author_set_task_status(&db, PROJECT, CHAT, "c", 2, Status::Done, None).unwrap();
    author_set_task_status(&db, PROJECT, CHAT, "c", 2, Status::Done, None).unwrap();
    assert!(matches!(
        agent_set_task_status(&db, PROJECT, CHAT, "c", 2, Status::Done, None),
        Err(Error::VersionConflict { current_version: 3 })
    ));
    assert_eq!(active(&db).tasks[0].done_by, Some(DoneBy::Author));

    add_tasks(
        &db,
        PROJECT,
        CHAT,
        "unused",
        &[NewTask {
            criterion: Some(""),
            ..new_task("last")
        }],
    )
    .unwrap();
    let appended = active(&db);
    assert_eq!(appended.plan_id, PLAN);
    assert_eq!(appended.version, 3);
    assert_eq!(appended.tasks[3].position, 3);
    assert_eq!(appended.tasks[3].criterion, None);
    assert!(matches!(
        add_tasks(
            &db,
            PROJECT,
            CHAT,
            PLAN,
            &[NewTask {
                expects_write: true,
                ..new_task("last")
            }],
        ),
        Err(Error::Conflict)
    ));
    assert_eq!(active(&db), appended);
}

#[test]
fn session_work_writes_reject_ids_from_another_chat_in_the_same_project() {
    let db = fixture();
    add(&db, &["a", "b"]);
    add_tasks(&db, PROJECT, OTHER_CHAT, "other-plan", &[new_task("other")]).unwrap();
    let before = list_project_plans(&db, PROJECT).unwrap();
    let assert_unchanged = |name: &str, result: Result<()>| {
        assert!(matches!(result, Err(Error::NotFound)), "{name}: {result:?}");
        assert_eq!(list_project_plans(&db, PROJECT).unwrap(), before, "{name}");
    };

    assert_unchanged(
        "agent_set_task_status",
        agent_set_task_status(&db, PROJECT, OTHER_CHAT, "a", 0, Status::InProgress, None),
    );
    assert_unchanged(
        "author_set_task_status",
        author_set_task_status(&db, PROJECT, OTHER_CHAT, "a", 0, Status::Done, None),
    );
    assert_unchanged(
        "agent_raise_expects_write",
        agent_raise_expects_write(&db, PROJECT, OTHER_CHAT, "a", 0),
    );
    assert_unchanged(
        "author_edit_task",
        author_edit_task(&db, PROJECT, OTHER_CHAT, "a", 0, "Wrong chat", None, false),
    );
    assert_unchanged(
        "author_delete_task",
        author_delete_task(&db, PROJECT, OTHER_CHAT, "a", 0),
    );
    assert_unchanged(
        "author_close_plan",
        author_close_plan(&db, PROJECT, OTHER_CHAT, PLAN, 1),
    );
    assert_unchanged(
        "author_delete_plan",
        author_delete_plan(&db, PROJECT, OTHER_CHAT, PLAN, 1),
    );
    assert_unchanged(
        "reorder_tasks",
        reorder_tasks(&db, PROJECT, OTHER_CHAT, PLAN, 1, &["b", "a"]),
    );
    assert_unchanged(
        "main_record_task_link",
        main_record_task_link(
            &db,
            PROJECT,
            OTHER_CHAT,
            "a",
            LinkKind::ToolCall,
            "foreign-link",
            Some(Effect::Mutate),
            Some(Outcome::Pending),
        )
        .map(|_| ()),
    );
}

#[test]
fn plans_close_automatically_and_authors_can_reopen_or_move_finished_tasks() {
    let db = fixture();
    add(&db, &["task"]);
    record(&db, "task", "reference", Effect::Read, Outcome::Confirmed).unwrap();
    agent_set_task_status(&db, PROJECT, CHAT, "task", 0, Status::Done, None).unwrap();
    agent_set_task_status(&db, PROJECT, CHAT, "task", 0, Status::Done, None).unwrap();
    assert!(read_session_plan(&db, PROJECT, CHAT).unwrap().is_none());
    assert_eq!(stored_plan(&db, PLAN).version, 2);
    assert!(matches!(
        author_edit_task(&db, PROJECT, CHAT, "task", 1, "New title", None, false),
        Err(Error::PlanClosed)
    ));
    assert!(matches!(
        reorder_tasks(&db, PROJECT, CHAT, PLAN, 2, &["task"]),
        Err(Error::PlanClosed)
    ));
    assert!(matches!(
        agent_set_task_status(&db, PROJECT, CHAT, "task", 1, Status::Ready, None),
        Err(Error::PlanClosed)
    ));
    assert!(matches!(
        author_set_task_status(&db, PROJECT, CHAT, "task", 1, Status::InProgress, None),
        Err(Error::PlanClosed)
    ));
    add_tasks(&db, PROJECT, CHAT, PLAN, &[new_task("task")]).unwrap();
    assert!(read_session_plan(&db, PROJECT, CHAT).unwrap().is_none());

    author_set_task_status(&db, PROJECT, CHAT, "task", 1, Status::Ready, None).unwrap();
    let reopened = active(&db);
    assert_eq!(reopened.plan_id, PLAN);
    assert_eq!(reopened.version, 3);
    assert_eq!(reopened.tasks[0].version, 2);
    assert_eq!(reopened.tasks[0].done_by, None);
    author_set_task_status(&db, PROJECT, CHAT, "task", 2, Status::Cancelled, None).unwrap();

    add_tasks(&db, PROJECT, CHAT, "next-plan", &[new_task("next")]).unwrap();
    author_set_task_status(&db, PROJECT, CHAT, "task", 3, Status::Ready, None).unwrap();
    let target = active(&db);
    assert_eq!(target.plan_id, "next-plan");
    assert_eq!(target.version, 2);
    assert_eq!(target.tasks[0].task_id, "next");
    assert_eq!(target.tasks[1].task_id, "task");
    assert_eq!(target.tasks[1].position, 1);
    assert_eq!(target.tasks[1].version, 4);
    assert_eq!(target.tasks[1].links, reopened.tasks[0].links);
    let source = stored_plan(&db, PLAN);
    assert_eq!(source.version, 5);
    assert_eq!(source.status, PlanStatus::Closed);
    assert!(source.tasks.is_empty());

    author_delete_task(&db, PROJECT, CHAT, "task", 4).unwrap();
    author_delete_task(&db, PROJECT, CHAT, "next", 0).unwrap();
    let empty = stored_plan(&db, "next-plan");
    assert_eq!(empty.version, 4);
    assert_eq!(empty.status, PlanStatus::Closed);
    assert!(empty.tasks.is_empty());
}

#[test]
fn author_can_move_a_finished_task_into_a_full_active_plan() {
    let db = fixture();
    add(&db, &["a"]);
    agent_set_task_status(&db, PROJECT, CHAT, "a", 0, Status::Done, None).unwrap();
    assert_eq!(stored_plan(&db, PLAN).status, PlanStatus::Closed);

    let ids: Vec<_> = (0..50).map(|index| format!("task-{index}")).collect();
    let tasks: Vec<_> = ids.iter().map(|id| new_task(id)).collect();
    add_tasks(&db, PROJECT, CHAT, "full-plan", &tasks).unwrap();
    assert_eq!(active(&db).tasks.len(), 50);

    author_set_task_status(&db, PROJECT, CHAT, "a", 1, Status::Ready, None).unwrap();
    let reopened = active(&db);
    assert_eq!(reopened.plan_id, "full-plan");
    assert_eq!(reopened.tasks.len(), 51);
    assert_eq!(reopened.tasks[50].task_id, "a");
    assert_eq!(reopened.tasks[50].status, Status::Ready);
    assert!(stored_plan(&db, PLAN).tasks.is_empty());
    assert!(matches!(
        add_tasks(&db, PROJECT, CHAT, "full-plan", &[new_task("extra")]),
        Err(Error::Limit)
    ));
    assert_eq!(active(&db), reopened);
}

#[test]
fn input_validation_and_plan_capacity_leave_no_partial_changes() {
    let db = fixture();
    assert!(matches!(
        read_session_plan(&db, PROJECT, "chat\0suffix"),
        Err(Error::InvalidInput)
    ));
    assert!(matches!(
        list_project_plans(&db, "project\0suffix"),
        Err(Error::InvalidInput)
    ));
    for (id, title, criterion) in [
        ("", "Valid", None),
        ("task", "", None),
        ("task", "before\0after", None),
        ("task", "Valid", Some("before\0after")),
    ] {
        let task = NewTask {
            task_id: id,
            title,
            criterion,
            expects_write: false,
        };
        assert!(matches!(
            add_tasks(&db, PROJECT, CHAT, PLAN, &[task]),
            Err(Error::InvalidInput)
        ));
    }
    assert!(matches!(
        add_tasks(&db, PROJECT, CHAT, PLAN, &[]),
        Err(Error::InvalidInput)
    ));
    assert!(matches!(
        add_tasks(&db, PROJECT, CHAT, &"p".repeat(257), &[new_task("valid")]),
        Err(Error::InvalidInput)
    ));
    assert!(read_session_plan(&db, PROJECT, CHAT).unwrap().is_none());

    let ids: Vec<_> = (0..51).map(|index| format!("task-{index}")).collect();
    let tasks: Vec<_> = ids.iter().map(|id| new_task(id)).collect();
    assert!(matches!(
        add_tasks(&db, PROJECT, CHAT, PLAN, &tasks),
        Err(Error::Limit)
    ));
    assert!(read_session_plan(&db, PROJECT, CHAT).unwrap().is_none());
    add_tasks(&db, PROJECT, CHAT, PLAN, &tasks[..50]).unwrap();
    let full = active(&db);
    assert!(matches!(
        add_tasks(&db, PROJECT, CHAT, PLAN, &tasks[50..]),
        Err(Error::Limit)
    ));
    add_tasks(&db, PROJECT, CHAT, PLAN, &tasks[..50]).unwrap();
    assert_eq!(active(&db), full);

    let title = "字".repeat(200);
    let criterion = "条".repeat(500);
    let reason = "理".repeat(200);
    author_edit_task(
        &db,
        PROJECT,
        CHAT,
        "task-0",
        0,
        &title,
        Some(&criterion),
        true,
    )
    .unwrap();
    assert!(matches!(
        author_edit_task(
            &db,
            PROJECT,
            CHAT,
            "task-0",
            1,
            &format!("{title}字"),
            None,
            false
        ),
        Err(Error::InvalidInput)
    ));
    assert!(matches!(
        author_edit_task(
            &db,
            PROJECT,
            CHAT,
            "task-0",
            1,
            &title,
            Some(&format!("{criterion}条")),
            false
        ),
        Err(Error::InvalidInput)
    ));
    assert!(matches!(
        author_set_task_status(
            &db,
            PROJECT,
            CHAT,
            "task-0",
            1,
            Status::Blocked,
            Some(&format!("{reason}理"))
        ),
        Err(Error::InvalidInput)
    ));
    assert!(matches!(
        agent_set_task_status(&db, PROJECT, CHAT, "task-0", 1, Status::Blocked, Some("\0")),
        Err(Error::InvalidInput)
    ));
    assert!(matches!(
        record(&db, "task-0", "ref\0after", Effect::Read, Outcome::Pending),
        Err(Error::InvalidInput)
    ));
    assert!(matches!(
        record(
            &db,
            "task-0",
            &"参".repeat(257),
            Effect::Read,
            Outcome::Pending
        ),
        Err(Error::InvalidInput)
    ));
    record(
        &db,
        "task-0",
        &"参".repeat(256),
        Effect::Read,
        Outcome::Pending,
    )
    .unwrap();
    author_set_task_status(
        &db,
        PROJECT,
        CHAT,
        "task-0",
        1,
        Status::Blocked,
        Some(&reason),
    )
    .unwrap();
    let blocked = active(&db);
    assert_eq!(
        blocked.tasks[0].criterion.as_deref(),
        Some(criterion.as_str())
    );
    assert_eq!(
        blocked.tasks[0].status_reason.as_deref(),
        Some(reason.as_str())
    );

    author_set_task_status(
        &db,
        PROJECT,
        CHAT,
        "task-0",
        2,
        Status::InProgress,
        Some(""),
    )
    .unwrap();
    author_edit_task(&db, PROJECT, CHAT, "task-0", 3, &title, Some(""), false).unwrap();
    let normalized = active(&db);
    assert_eq!(normalized.tasks[0].status_reason, None);
    assert_eq!(normalized.tasks[0].criterion, None);
    author_edit_task(&db, PROJECT, CHAT, "task-0", 4, &title, None, false).unwrap();
    assert_eq!(active(&db), normalized);
}

#[test]
fn untrusted_deletes_are_denied_before_typed_deletes_on_the_same_connection() {
    let db = fixture();
    add(&db, &["delete-task", "delete-plan"]);
    for task in ["delete-task", "delete-plan"] {
        record(&db, task, "reference", Effect::Read, Outcome::Confirmed).unwrap();
    }
    let link_count = |task_id: &str| {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT count(*) FROM session_work_task_links WHERE task_id = ?1",
                [task_id],
                |row| row.get::<_, i64>(0),
            )?)
        })
        .unwrap()
    };
    author_close_plan(&db, PROJECT, CHAT, PLAN, 1).unwrap();
    let before = stored_plan(&db, PLAN);
    for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
        for sql in [
            "DELETE FROM session_work_plans",
            "DELETE FROM session_work_tasks",
            "DELETE FROM session_work_task_links",
        ] {
            let error = db.execute_untrusted(origin, sql, &[], "run").unwrap_err();
            assert!(
                error
                    .to_string()
                    .contains("mutation of protected session work table"),
                "{origin:?}: {error}"
            );
        }
    }
    assert_eq!(stored_plan(&db, PLAN), before);
    assert!(matches!(
        author_close_plan(&db, PROJECT, CHAT, PLAN, 1),
        Err(Error::VersionConflict { current_version: 2 })
    ));
    assert!(matches!(
        author_delete_plan(&db, PROJECT, CHAT, PLAN, 1),
        Err(Error::VersionConflict { current_version: 2 })
    ));
    assert_eq!(link_count("delete-task"), 1);
    author_delete_task(&db, PROJECT, CHAT, "delete-task", 0).unwrap();
    assert_eq!(link_count("delete-task"), 0);
    let remaining = stored_plan(&db, PLAN);
    assert_eq!(remaining.tasks.len(), 1);
    assert_eq!(remaining.tasks[0].task_id, "delete-plan");
    assert_eq!(remaining.version, 3);
    assert_eq!(link_count("delete-plan"), 1);
    author_delete_plan(&db, PROJECT, CHAT, PLAN, 3).unwrap();
    assert_eq!(link_count("delete-plan"), 0);
    assert!(list_project_plans(&db, PROJECT).unwrap().is_empty());
}
