use serde::Deserialize;
use serde_json::{json, Value};

use super::{
    add_tasks, agent_raise_expects_write, agent_set_task_status, main_record_task_link,
    read_session_plan, reorder_tasks, validate_id, LinkKind, LinkOutcome, LinkRecord, NewTask,
    Result, SessionPlan, SessionWorkError, ToolEffect, WorkTaskStatus,
};
use crate::Database;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request<'a> {
    project_id: &'a str,
    chat_session_id: &'a str,
    #[serde(flatten, borrow)]
    operation: Operation<'a>,
}

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Operation<'a> {
    ReadPlan {},
    ProposalCandidate {},
    ResolveStaleApprovalLinks {},
    ResolvePendingAnswerLinks {},
    RecordTaskLink {
        task_id: &'a str,
        kind: &'a str,
        ref_id: &'a str,
        effect: Option<&'a str>,
        outcome: Option<&'a str>,
    },
    SetTaskStatusAgent {
        task_id: &'a str,
        expected_task_version: i64,
        status: &'a str,
        status_reason: Option<&'a str>,
    },
    UpdatePlanAgent {
        #[serde(borrow)]
        update: Update<'a>,
    },
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Update<'a> {
    AddTasks {
        plan_id: &'a str,
        #[serde(borrow)]
        tasks: Vec<NewTask<'a>>,
    },
    ReorderTasks {
        plan_id: &'a str,
        expected_plan_version: i64,
        task_ids: Vec<&'a str>,
    },
    RaiseExpectsWrite {
        task_id: &'a str,
        expected_task_version: i64,
    },
}

/// Main uses task/plan IDs and versions for subsequent writes, never link references.
pub fn session_work_main(db: &Database, payload: Value) -> Result<Value> {
    let Request {
        project_id,
        chat_session_id,
        operation,
    } = Request::deserialize(&payload).map_err(|_| SessionWorkError::InvalidInput)?;
    validate_id(project_id)?;
    validate_id(chat_session_id)?;
    match operation {
        Operation::ReadPlan {} => {
            let Some(plan) = read_session_plan(db, project_id, chat_session_id)? else {
                return Ok(Value::Null);
            };
            let tasks = plan
                .tasks
                .into_iter()
                .map(|task| {
                    json!({
                        "taskId": task.task_id, "version": task.version, "title": task.title,
                        "criterion": task.criterion, "expectsWrite": task.expects_write,
                        "status": task.status.as_str(), "statusReason": task.status_reason,
                        "doneBy": task.done_by.map(super::DoneBy::as_str),
                    })
                })
                .collect::<Vec<_>>();
            return Ok(json!({"planId":plan.plan_id, "version":plan.version, "tasks":tasks}));
        }
        Operation::ProposalCandidate {} => {
            let Some(plan) = read_session_plan(db, project_id, chat_session_id)? else {
                return Ok(Value::Null);
            };
            // 計画が無い時と、計画はあるが候補が一つに決まらない時を区別する。
            let task_id = SessionPlan::proposal_candidate(&plan.tasks).map(|task| &task.task_id);
            return Ok(json!({"taskId": task_id}));
        }
        Operation::ResolveStaleApprovalLinks {} => {
            let count = super::write::immediate(db, |tx| {
                super::read::require_session(tx, project_id, chat_session_id)?;
                SessionPlan::main_resolve_stale_approval_links(tx, project_id, chat_session_id)
            })?;
            return Ok(json!(count));
        }
        Operation::ResolvePendingAnswerLinks {} => {
            let count = super::write::immediate(db, |tx| {
                super::read::require_session(tx, project_id, chat_session_id)?;
                SessionPlan::main_resolve_pending_answer_links(
                    tx,
                    project_id,
                    chat_session_id,
                    None,
                )
            })?;
            return Ok(json!(count));
        }
        Operation::RecordTaskLink {
            task_id,
            kind,
            ref_id,
            effect,
            outcome,
        } => {
            let kind = LinkKind::parse(kind).ok_or(SessionWorkError::InvalidInput)?;
            let effect = effect
                .map(|s| ToolEffect::parse(s).ok_or(SessionWorkError::InvalidInput))
                .transpose()?;
            let outcome = outcome
                .map(|s| LinkOutcome::parse(s).ok_or(SessionWorkError::InvalidInput))
                .transpose()?;
            // 反映と取り消しは本文の取引だけが確定する。
            if matches!(outcome, Some(LinkOutcome::Applied | LinkOutcome::Reverted)) {
                return Err(SessionWorkError::InvalidInput);
            }
            let result = main_record_task_link(
                db,
                project_id,
                chat_session_id,
                task_id,
                kind,
                ref_id,
                effect,
                outcome,
            )?;
            return Ok(json!(match result {
                LinkRecord::Recorded => "recorded",
                LinkRecord::Unchanged => "unchanged",
                LinkRecord::Skipped => "skipped",
            }));
        }
        Operation::SetTaskStatusAgent {
            task_id,
            expected_task_version,
            status,
            status_reason,
        } => {
            let status = WorkTaskStatus::parse(status).ok_or(SessionWorkError::InvalidInput)?;
            // AI の入口では完了を受け付けない。完了は作者が押す。
            if status == WorkTaskStatus::Done {
                return Err(SessionWorkError::InvalidInput);
            }
            agent_set_task_status(
                db,
                project_id,
                chat_session_id,
                task_id,
                expected_task_version,
                status,
                status_reason,
            )?;
        }
        Operation::UpdatePlanAgent { update } => match update {
            Update::AddTasks { plan_id, tasks } => {
                add_tasks(db, project_id, chat_session_id, plan_id, &tasks)?
            }
            Update::ReorderTasks {
                plan_id,
                expected_plan_version,
                task_ids,
            } => {
                reorder_tasks(
                    db,
                    project_id,
                    chat_session_id,
                    plan_id,
                    expected_plan_version,
                    &task_ids,
                )?;
            }
            Update::RaiseExpectsWrite {
                task_id,
                expected_task_version,
            } => {
                agent_raise_expects_write(
                    db,
                    project_id,
                    chat_session_id,
                    task_id,
                    expected_task_version,
                )?;
            }
        },
    }
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_work::{add_tasks, author_close_plan, NewTask, StoredLinkValue};

    fn fixture() -> Database {
        let db = crate::test_support::current_schema_memory().unwrap();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects(id) VALUES ('p');
                 INSERT INTO chat_sessions(id, project_id) VALUES ('chat','p'), ('other','p');",
            )?;
            Ok(())
        })
        .unwrap();
        db
    }

    #[test]
    fn session_tasks_main_accepts_only_agent_fields_and_operations() {
        let db = fixture();
        let status = json!({"op":"set_task_status_agent", "projectId":"p", "chatSessionId":"chat",
            "taskId":"t", "expectedTaskVersion":0, "status":"done"});
        for (key, value) in [
            ("doneBy", "main"),
            ("actor", "author"),
            ("done_by", "agent"),
            ("op", "author_close_plan"),
            ("projectId", ""),
            ("chatSessionId", "a\0b"),
        ] {
            let mut input = status.clone();
            input[key] = json!(value);
            assert!(
                matches!(
                    session_work_main(&db, input),
                    Err(SessionWorkError::InvalidInput)
                ),
                "{key}"
            );
        }
        for input in [
            json!({"op":"read_plan", "projectId":"p", "chatSessionId":"chat", "actor":"agent"}),
            json!({"op":"record_task_link", "projectId":"p", "chatSessionId":"chat", "taskId":"t", "refId":"stage", "kind":"tool_call", "effect":"stage", "outcome":"applied"}),
        ] {
            assert!(matches!(
                session_work_main(&db, input),
                Err(SessionWorkError::InvalidInput)
            ));
        }
        let mut add = json!({"op":"update_plan_agent", "projectId":"p", "chatSessionId":"chat",
            "update":{"kind":"add_tasks", "planId":"plan", "tasks":[{"taskId":"t", "title":"T", "expectsWrite":false}]}});
        add["update"]["tasks"][0]["actor"] = json!("author");
        assert!(matches!(
            session_work_main(&db, add),
            Err(SessionWorkError::InvalidInput)
        ));
    }

    #[test]
    fn proposal_and_cleanup_reject_invalid_or_foreign_scope_and_caller_selection() {
        let db = fixture();
        for op in [
            "proposal_candidate",
            "resolve_stale_approval_links",
            "resolve_pending_answer_links",
        ] {
            let request = json!({"op":op, "projectId":"p", "chatSessionId":"chat"});
            for (key, value) in [
                ("projectId", json!(1)),
                ("chatSessionId", json!("")),
                ("chatSessionId", json!("a".repeat(257))),
                ("planId", json!("other")),
                ("taskId", json!("t")),
                ("outcome", json!("failed")),
                ("answeredQuestionId", json!("question")),
            ] {
                let mut input = request.clone();
                input[key] = value;
                assert!(matches!(
                    session_work_main(&db, input),
                    Err(SessionWorkError::InvalidInput)
                ));
            }
            let mut foreign = request;
            foreign["projectId"] = json!("other-project");
            assert!(matches!(
                session_work_main(&db, foreign),
                Err(SessionWorkError::NotFound)
            ));
        }
    }

    #[test]
    fn proposal_excludes_waiting_tasks_until_scoped_cleanup() {
        let db = fixture();
        let call = |chat: &str, mut input: Value| {
            input["projectId"] = json!("p");
            input["chatSessionId"] = json!(chat);
            session_work_main(&db, input).unwrap()
        };
        let candidate = || call("chat", json!({"op":"proposal_candidate"}));
        let cleanup = |chat| call(chat, json!({"op":"resolve_stale_approval_links"}));
        assert_eq!(candidate(), Value::Null);
        call(
            "chat",
            json!({"op":"update_plan_agent", "update":{"kind":"add_tasks", "planId":"plan", "tasks":[
                {"taskId":"a", "title":"A", "expectsWrite":false}, {"taskId":"b", "title":"B", "expectsWrite":false}
            ]}}),
        );
        for id in ["a", "b"] {
            call(
                "chat",
                json!({"op":"set_task_status_agent", "taskId":id, "expectedTaskVersion":0, "status":"in_progress"}),
            );
        }
        assert_eq!(candidate(), json!({"taskId":null}));
        call(
            "chat",
            json!({"op":"record_task_link", "taskId":"a", "kind":"tool_call", "refId":"lost", "effect":"stage", "outcome":"pending_approval"}),
        );
        assert_eq!(cleanup("other"), 0);
        assert_eq!(candidate(), json!({"taskId":"b"}));
        assert_eq!(cleanup("chat"), 1);
        assert_eq!(cleanup("chat"), 0);
        assert_eq!(candidate(), json!({"taskId":null}));
        let plan = read_session_plan(&db, "p", "chat").unwrap().unwrap();
        assert_eq!(
            plan.tasks[0].links[0].outcome,
            Some(StoredLinkValue::Known(LinkOutcome::Failed))
        );
    }

    #[test]
    fn session_tasks_main_reads_only_active_chat_without_link_ids() {
        let db = fixture();
        for (chat, id) in [("chat", "closed"), ("other", "foreign")] {
            add_tasks(
                &db,
                "p",
                chat,
                id,
                &[NewTask {
                    task_id: id,
                    title: id,
                    criterion: None,
                    expects_write: false,
                }],
            )
            .unwrap();
        }
        super::main_record_task_link(
            &db,
            "p",
            "other",
            "foreign",
            LinkKind::ToolCall,
            "other-ref",
            Some(ToolEffect::Read),
            None,
        )
        .unwrap();
        author_close_plan(&db, "p", "chat", "closed", 1).unwrap();
        let call = |mut payload: Value| {
            payload["projectId"] = json!("p");
            payload["chatSessionId"] = json!("chat");
            session_work_main(&db, payload).unwrap()
        };
        assert_eq!(call(json!({"op":"read_plan"})), Value::Null);
        call(
            json!({"op":"update_plan_agent", "update":{"kind":"add_tasks", "planId":"plan", "tasks":[
                {"taskId":"a", "title":"A", "expectsWrite":false}, {"taskId":"b", "title":"B", "expectsWrite":false}
            ]}}),
        );
        call(
            json!({"op":"record_task_link", "taskId":"a", "kind":"tool_call", "refId":"private-ref", "effect":"stage", "outcome":"pending"}),
        );
        call(
            json!({"op":"update_plan_agent", "update":{"kind":"reorder_tasks", "planId":"plan", "expectedPlanVersion":1, "taskIds":["b","a"]}}),
        );
        call(
            json!({"op":"update_plan_agent", "update":{"kind":"raise_expects_write", "taskId":"a", "expectedTaskVersion":1}}),
        );
        // AI の入口は done を受け付けない。拒否で、手順は変わらない。
        assert!(matches!(
            session_work_main(
                &db,
                json!({"op":"set_task_status_agent", "projectId":"p", "chatSessionId":"chat", "taskId":"b", "expectedTaskVersion":1, "status":"done"}),
            ),
            Err(SessionWorkError::InvalidInput)
        ));
        let plan = call(json!({"op":"read_plan"}));
        assert_eq!(plan["planId"], "plan");
        assert_eq!(plan["tasks"][0]["status"], "ready");
        assert!(plan["tasks"][0]["doneBy"].is_null());
        assert_eq!(plan["tasks"][1]["expectsWrite"], true);
        for private in ["private-ref", "foreign", "other-ref", "closed"] {
            assert!(!plan.to_string().contains(private));
        }
    }
}
