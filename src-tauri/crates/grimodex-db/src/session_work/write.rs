use std::collections::HashSet;

use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};

use super::links::completion_evidence;
use super::read::{active_plan, require_plan, require_session, require_task_and_plan};
use super::{
    reject_nul, storage_error, transition, DoneBy, PlanStatus, Result, SessionPlan, SessionTask,
    SessionWorkError, TransitionActor, WorkTaskStatus,
};
use crate::Database;

const MAX_TASKS: usize = 50;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewTask<'a> {
    pub task_id: &'a str,
    pub title: &'a str,
    pub criterion: Option<&'a str>,
    pub expects_write: bool,
}

pub(super) fn immediate<T>(
    db: &Database,
    write: impl FnOnce(&Transaction<'_>) -> Result<T>,
) -> Result<T> {
    db.with_conn_mut(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let result = write(&tx)?;
        tx.commit()?;
        Ok(result)
    })
    .map_err(storage_error)
}

fn validate_text(value: &str, min: usize, max: usize) -> Result<()> {
    reject_nul(value)?;
    if !(min..=max).contains(&value.chars().count()) {
        return Err(SessionWorkError::InvalidInput);
    }
    Ok(())
}

fn optional_text(value: Option<&str>, max: usize) -> Result<Option<&str>> {
    if let Some(value) = value {
        validate_text(value, 0, max)?;
    }
    Ok(value.filter(|text| !text.is_empty()))
}

pub(crate) fn validate_id(value: &str) -> Result<()> {
    validate_text(value, 1, 256)
}

fn check_version(expected: i64, current_version: i64) -> Result<()> {
    if expected != current_version {
        return Err(SessionWorkError::VersionConflict { current_version });
    }
    Ok(())
}

pub(super) fn require_active(plan: &SessionPlan) -> Result<()> {
    if plan.status == PlanStatus::Closed {
        return Err(SessionWorkError::PlanClosed);
    }
    Ok(())
}

pub(super) fn require_plan_chat(plan: &SessionPlan, chat_session_id: &str) -> Result<()> {
    if plan.chat_session_id != chat_session_id {
        return Err(SessionWorkError::NotFound);
    }
    Ok(())
}

pub(super) fn is_finished(status: WorkTaskStatus) -> bool {
    matches!(status, WorkTaskStatus::Done | WorkTaskStatus::Cancelled)
}

pub fn add_tasks(
    db: &Database,
    project_id: &str,
    chat_session_id: &str,
    plan_id: &str,
    tasks: &[NewTask<'_>],
) -> Result<()> {
    validate_id(plan_id)?;
    if tasks.is_empty() {
        return Err(SessionWorkError::InvalidInput);
    }
    let mut ids = HashSet::new();
    for task in tasks {
        validate_id(task.task_id)?;
        validate_text(task.title, 1, 200)?;
        optional_text(task.criterion, 500)?;
        if !ids.insert(task.task_id) {
            return Err(SessionWorkError::InvalidInput);
        }
    }

    immediate(db, |tx| {
        require_session(tx, project_id, chat_session_id)?;
        let mut existing = 0;
        let mut lookup = tx.prepare(
            "SELECT t.project_id, p.chat_session_id, t.title, t.criterion, t.expects_write
             FROM session_work_tasks t
             LEFT JOIN session_work_plans p ON p.plan_id = t.plan_id AND p.project_id = t.project_id
             WHERE t.task_id = ?1",
        )?;
        for task in tasks {
            let row = lookup
                .query_row([task.task_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, bool>(4)?,
                    ))
                })
                .optional()?;
            if let Some((project, session, title, criterion, expects_write)) = row {
                if project != project_id
                    || session.as_deref() != Some(chat_session_id)
                    || title != task.title
                    || (task.expects_write && !expects_write)
                    || criterion.as_deref().filter(|text| !text.is_empty())
                        != task.criterion.filter(|text| !text.is_empty())
                {
                    return Err(SessionWorkError::Conflict);
                }
                existing += 1;
            }
        }
        if existing == tasks.len() {
            return Ok(());
        }
        if existing != 0 {
            return Err(SessionWorkError::Conflict);
        }

        let plan = match active_plan(tx, project_id, chat_session_id)? {
            Some(plan) => plan,
            None => {
                let scope = tx
                    .query_row(
                        "SELECT project_id, chat_session_id FROM session_work_plans WHERE plan_id = ?1",
                        [plan_id],
                        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
                    )
                    .optional()?;
                if let Some((project, session)) = scope {
                    return Err(if project == project_id && session == chat_session_id {
                        SessionWorkError::Conflict
                    } else {
                        SessionWorkError::NotFound
                    });
                }
                tx.execute(
                    "INSERT INTO session_work_plans(plan_id, project_id, chat_session_id, status)
                     VALUES (?1, ?2, ?3, 'active')",
                    params![plan_id, project_id, chat_session_id],
                )?;
                require_plan(tx, project_id, plan_id)?
            }
        };
        let (count, last) = task_count_and_last_position(tx, &plan)?;
        if tasks.len() > MAX_TASKS.saturating_sub(count)
            || last.checked_add(tasks.len() as i64).is_none()
        {
            return Err(SessionWorkError::Limit);
        }
        let position = last + 1;
        let mut insert = tx.prepare(
            "INSERT INTO session_work_tasks
               (task_id, plan_id, project_id, position, title, criterion, expects_write, status)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'ready')",
        )?;
        for (offset, task) in tasks.iter().enumerate() {
            insert.execute(params![
                task.task_id,
                plan.plan_id,
                project_id,
                position + offset as i64,
                task.title,
                task.criterion.filter(|text| !text.is_empty()),
                task.expects_write
            ])?;
        }
        update_plan(tx, &plan, plan.status)
    })
}

fn task_count_and_last_position(tx: &Connection, plan: &SessionPlan) -> Result<(usize, i64)> {
    let (count, last): (i64, i64) = tx.query_row(
        "SELECT count(*), coalesce(max(position), -1)
         FROM session_work_tasks WHERE plan_id = ?1 AND project_id = ?2",
        params![plan.plan_id, plan.project_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let count = usize::try_from(count).map_err(|_| SessionWorkError::Limit)?;
    Ok((count, last))
}

pub fn reorder_tasks(
    db: &Database,
    project_id: &str,
    chat_session_id: &str,
    plan_id: &str,
    expected_plan_version: i64,
    task_ids: &[&str],
) -> Result<()> {
    validate_id(plan_id)?;
    for id in task_ids {
        validate_id(id)?;
    }
    immediate(db, |tx| {
        let plan = require_plan(tx, project_id, plan_id)?;
        require_plan_chat(&plan, chat_session_id)?;
        require_active(&plan)?;
        let mut stmt = tx.prepare(
            "SELECT task_id FROM session_work_tasks WHERE plan_id = ?1 AND project_id = ?2
             ORDER BY position, task_id",
        )?;
        let current = stmt
            .query_map(params![plan_id, project_id], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if expected_plan_version <= plan.version
            && current
                .iter()
                .map(String::as_str)
                .eq(task_ids.iter().copied())
        {
            return Ok(());
        }
        check_version(expected_plan_version, plan.version)?;
        let ids: HashSet<_> = task_ids.iter().copied().collect();
        if ids.len() != task_ids.len()
            || ids.len() != current.len()
            || current.iter().any(|id| !ids.contains(id.as_str()))
        {
            return Err(SessionWorkError::InvalidInput);
        }

        let mut update = tx.prepare(
            "UPDATE session_work_tasks
             SET position = ?1, version = version + 1, updated_at = datetime('now')
             WHERE project_id = ?2 AND plan_id = ?3 AND task_id = ?4 AND position <> ?1",
        )?;
        for (position, id) in task_ids.iter().enumerate() {
            update.execute(params![position as i64, project_id, plan_id, id])?;
        }
        update_plan(tx, &plan, plan.status)
    })
}

pub fn agent_set_task_status(
    db: &Database,
    project_id: &str,
    chat_session_id: &str,
    task_id: &str,
    expected_task_version: i64,
    status: WorkTaskStatus,
    status_reason: Option<&str>,
) -> Result<()> {
    set_task_status(
        db,
        project_id,
        chat_session_id,
        task_id,
        expected_task_version,
        status,
        status_reason,
        TransitionActor::Agent,
    )
}

pub fn author_set_task_status(
    db: &Database,
    project_id: &str,
    chat_session_id: &str,
    task_id: &str,
    expected_task_version: i64,
    status: WorkTaskStatus,
    status_reason: Option<&str>,
) -> Result<()> {
    set_task_status(
        db,
        project_id,
        chat_session_id,
        task_id,
        expected_task_version,
        status,
        status_reason,
        TransitionActor::Author,
    )
}

#[allow(clippy::too_many_arguments)]
fn set_task_status(
    db: &Database,
    project_id: &str,
    chat_session_id: &str,
    task_id: &str,
    expected_version: i64,
    status: WorkTaskStatus,
    status_reason: Option<&str>,
    actor: TransitionActor,
) -> Result<()> {
    use WorkTaskStatus::{Done, Ready, Review};

    validate_id(task_id)?;
    let status_reason = optional_text(status_reason, 200)?;
    immediate(db, |tx| {
        let (task, plan) = require_task_and_plan(tx, project_id, task_id)?;
        require_plan_chat(&plan, chat_session_id)?;
        let done_by = (status == Done).then_some(match actor {
            TransitionActor::Agent => DoneBy::Agent,
            TransitionActor::Author => DoneBy::Author,
            TransitionActor::Main => DoneBy::Main,
        });
        let review_completed_by_main = actor == TransitionActor::Agent
            && status == Review
            && task.status == Done
            && task.done_by == Some(DoneBy::Main);
        if expected_version < task.version
            && ((task.status == status && task.done_by == done_by) || review_completed_by_main)
        {
            return Ok(());
        }
        let reopening = plan.status == PlanStatus::Closed
            && actor == TransitionActor::Author
            && is_finished(task.status)
            && status == Ready;
        if task.status != status && !reopening {
            require_active(&plan)?;
        }
        check_version(expected_version, task.version)?;

        let completion = if actor == TransitionActor::Agent
            && task.status != status
            && matches!(status, Done | Review)
        {
            Some(completion_evidence(tx, task_id)?)
        } else {
            None
        };
        transition(
            task.status,
            actor,
            status,
            task.criterion.as_deref(),
            task.expects_write,
            completion.map(|proof| proof.evidence),
        )
        .map_err(SessionWorkError::Transition)?;

        if let Some(proof) = completion {
            if status == Done && proof.at_limit {
                return Err(SessionWorkError::Limit);
            }
            if status == Review && proof.permits_main_completion(&task) {
                return finish_task(tx, &task, &plan, Done, None, Some(DoneBy::Main));
            }
        }

        if reopening {
            reopen_task(tx, &task, &plan, Ready, status_reason)
        } else {
            finish_task(tx, &task, &plan, status, status_reason, done_by)
        }
    })
}

pub fn agent_raise_expects_write(
    db: &Database,
    project_id: &str,
    chat_session_id: &str,
    task_id: &str,
    expected_task_version: i64,
) -> Result<()> {
    validate_id(task_id)?;
    immediate(db, |tx| {
        let (task, plan) = require_task_and_plan(tx, project_id, task_id)?;
        require_plan_chat(&plan, chat_session_id)?;
        if task.expects_write {
            return Ok(());
        }
        if is_finished(task.status) {
            return Err(SessionWorkError::TaskFinished);
        }
        require_active(&plan)?;
        check_version(expected_task_version, task.version)?;
        raise_expects_write(tx, &task)
    })
}

pub(super) fn raise_expects_write(tx: &Transaction<'_>, task: &SessionTask) -> Result<()> {
    tx.execute(
        "UPDATE session_work_tasks
         SET expects_write = 1, version = version + 1, updated_at = datetime('now')
         WHERE project_id = ?1 AND task_id = ?2 AND expects_write = 0",
        params![task.project_id, task.task_id],
    )?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn author_edit_task(
    db: &Database,
    project_id: &str,
    chat_session_id: &str,
    task_id: &str,
    expected_task_version: i64,
    title: &str,
    criterion: Option<&str>,
    expects_write: bool,
) -> Result<()> {
    validate_id(task_id)?;
    validate_text(title, 1, 200)?;
    let criterion = optional_text(criterion, 500)?;
    immediate(db, |tx| {
        let (task, plan) = require_task_and_plan(tx, project_id, task_id)?;
        require_plan_chat(&plan, chat_session_id)?;
        require_active(&plan)?;
        check_version(expected_task_version, task.version)?;
        if task.title != title
            || task.criterion.as_deref() != criterion
            || task.expects_write != expects_write
        {
            tx.execute(
                "UPDATE session_work_tasks
                 SET title = ?1, criterion = ?2, expects_write = ?3,
                     version = version + 1, updated_at = datetime('now')
                 WHERE project_id = ?4 AND task_id = ?5",
                params![title, criterion, expects_write, project_id, task_id],
            )?;
        }
        Ok(())
    })
}

pub fn author_delete_task(
    db: &Database,
    project_id: &str,
    chat_session_id: &str,
    task_id: &str,
    expected_task_version: i64,
) -> Result<()> {
    validate_id(task_id)?;
    immediate(db, |tx| {
        let (task, plan) = require_task_and_plan(tx, project_id, task_id)?;
        require_plan_chat(&plan, chat_session_id)?;
        check_version(expected_task_version, task.version)?;
        tx.execute(
            "DELETE FROM session_work_tasks WHERE project_id = ?1 AND task_id = ?2",
            [project_id, task_id],
        )?;
        update_plan_after_task_change(tx, &plan, true)
    })
}

pub fn author_close_plan(
    db: &Database,
    project_id: &str,
    chat_session_id: &str,
    plan_id: &str,
    expected_plan_version: i64,
) -> Result<()> {
    validate_id(plan_id)?;
    immediate(db, |tx| {
        let plan = require_plan(tx, project_id, plan_id)?;
        require_plan_chat(&plan, chat_session_id)?;
        check_version(expected_plan_version, plan.version)?;
        if plan.status == PlanStatus::Active {
            update_plan(tx, &plan, PlanStatus::Closed)?;
        }
        Ok(())
    })
}

/// 提案が残っていない保留だけを閉じる。手順の完了は作者の別の操作に委ねる。
pub fn author_close_held_links(
    db: &Database,
    project_id: &str,
    chat_session_id: &str,
    task_id: &str,
    expected_task_version: i64,
) -> Result<()> {
    immediate(db, |tx| {
        validate_id(task_id)?;
        let (task, plan) = require_task_and_plan(tx, project_id, task_id)?;
        require_plan_chat(&plan, chat_session_id)?;
        check_version(expected_task_version, task.version)?;

        let mut query = tx.prepare(
            "SELECT l.ref_id, COALESCE(NULLIF(l.outcome, ''), 'pending') AS outcome,
                    EXISTS(SELECT 1 FROM prose_staging p WHERE p.id = l.ref_id) AS has_row
               FROM session_work_task_links l
              WHERE l.task_id = ?1 AND l.kind = 'tool_call' AND l.effect = 'stage'
                AND (l.outcome IS NULL OR l.outcome IN ('', 'pending', 'proposed', 'reverted'))",
        )?;
        let mut rows = query.query([task_id])?;
        let mut refs = Vec::new();
        while let Some(row) = rows.next()? {
            let outcome: String = row.get(1)?;
            let has_row: bool = row.get(2)?;
            if outcome == "reverted" || has_row {
                return Err(SessionWorkError::UnreflectedProposal);
            }
            refs.push(row.get::<_, String>(0)?);
        }
        if refs.is_empty() {
            return Err(SessionWorkError::NotFound);
        }
        let mut reject = tx.prepare(
            "UPDATE session_work_task_links SET outcome = 'rejected', updated_at = datetime('now')
              WHERE task_id = ?1 AND kind = 'tool_call' AND effect = 'stage' AND ref_id = ?2
                AND (outcome IS NULL OR outcome IN ('', 'pending', 'proposed'))",
        )?;
        for ref_id in refs {
            if reject.execute([task_id, &ref_id])? != 1 {
                return Err(SessionWorkError::Conflict);
            }
        }
        Ok(())
    })
}

pub fn author_delete_plan(
    db: &Database,
    project_id: &str,
    chat_session_id: &str,
    plan_id: &str,
    expected_plan_version: i64,
) -> Result<()> {
    validate_id(plan_id)?;
    immediate(db, |tx| {
        let plan = require_plan(tx, project_id, plan_id)?;
        require_plan_chat(&plan, chat_session_id)?;
        check_version(expected_plan_version, plan.version)?;
        tx.execute(
            "DELETE FROM session_work_plans WHERE project_id = ?1 AND plan_id = ?2",
            [project_id, plan_id],
        )?;
        Ok(())
    })
}

pub(super) fn finish_task(
    tx: &Connection,
    task: &SessionTask,
    plan: &SessionPlan,
    status: WorkTaskStatus,
    status_reason: Option<&str>,
    done_by: Option<DoneBy>,
) -> Result<()> {
    tx.execute(
        "UPDATE session_work_tasks
         SET status = ?1, status_reason = ?2, done_by = ?3,
             version = version + 1, updated_at = datetime('now')
         WHERE project_id = ?4 AND task_id = ?5",
        params![
            status.as_str(),
            status_reason,
            done_by.map(DoneBy::as_str),
            task.project_id,
            task.task_id
        ],
    )?;
    update_plan_after_task_change(tx, plan, false)
}

/// 開き直しは件数の上限（MAX_TASKS）を掛けない。件数の上限は新しく足す操作だけに掛ける。
pub(super) fn reopen_task(
    tx: &Connection,
    task: &SessionTask,
    plan: &SessionPlan,
    status: WorkTaskStatus,
    status_reason: Option<&str>,
) -> Result<()> {
    let active = active_plan(tx, &plan.project_id, &plan.chat_session_id)?;
    if active.is_none() && status == WorkTaskStatus::Ready {
        finish_task(tx, task, plan, status, status_reason, None)?;
        return update_plan(tx, plan, PlanStatus::Active);
    }
    let target = active.as_ref().unwrap_or(plan);
    let (_, last) = task_count_and_last_position(tx, target)?;
    let position = last.checked_add(1).ok_or(SessionWorkError::Limit)?;
    if tx.execute(
        "UPDATE session_work_tasks
         SET plan_id = ?1, position = ?2, status = ?3, status_reason = ?4, done_by = NULL,
             version = version + 1, updated_at = datetime('now')
         WHERE project_id = ?5 AND task_id = ?6 AND version = ?7",
        params![
            target.plan_id,
            position,
            status.as_str(),
            status_reason,
            task.project_id,
            task.task_id,
            task.version
        ],
    )? != 1
    {
        return Err(SessionWorkError::Conflict);
    }
    if active.is_some() {
        update_plan(tx, plan, plan.status)?;
    }
    update_plan(tx, target, PlanStatus::Active)
}

fn update_plan_after_task_change(
    tx: &Connection,
    plan: &SessionPlan,
    membership_changed: bool,
) -> Result<()> {
    let mut status = plan.status;
    if status == PlanStatus::Active {
        let unfinished: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM session_work_tasks
             WHERE plan_id = ?1 AND project_id = ?2 AND status NOT IN ('done', 'cancelled'))",
            params![plan.plan_id, plan.project_id],
            |row| row.get(0),
        )?;
        if !unfinished {
            status = PlanStatus::Closed;
        }
    }
    if status != plan.status || membership_changed {
        update_plan(tx, plan, status)?;
    }
    Ok(())
}

fn update_plan(tx: &Connection, plan: &SessionPlan, status: PlanStatus) -> Result<()> {
    if tx.execute(
        "UPDATE session_work_plans
         SET status = ?1, version = version + 1, updated_at = datetime('now')
         WHERE project_id = ?2 AND plan_id = ?3 AND version = ?4",
        params![status.as_str(), plan.project_id, plan.plan_id, plan.version],
    )? != 1
    {
        return Err(SessionWorkError::Conflict);
    }
    Ok(())
}
