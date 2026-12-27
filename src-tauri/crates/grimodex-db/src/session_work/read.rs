use rusqlite::{types::Type, Connection, OptionalExtension, Row};

use super::{
    reject_nul, storage_error, DoneBy, LinkKind, LinkOutcome, PlanStatus, Result, SessionWorkError,
    ToolEffect, WorkTaskStatus,
};
use crate::Database;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SessionPlan {
    pub plan_id: String,
    pub project_id: String,
    pub chat_session_id: String,
    pub status: PlanStatus,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
    pub tasks: Vec<SessionTask>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SessionTask {
    pub task_id: String,
    pub plan_id: String,
    pub project_id: String,
    pub position: i64,
    pub title: String,
    pub criterion: Option<String>,
    pub expects_write: bool,
    pub status: WorkTaskStatus,
    pub status_reason: Option<String>,
    pub done_by: Option<DoneBy>,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
    pub links: Vec<TaskLink>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TaskLink {
    pub kind: LinkKind,
    pub ref_id: String,
    pub effect: Option<StoredLinkValue<ToolEffect>>,
    pub outcome: Option<StoredLinkValue<LinkOutcome>>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum StoredLinkValue<T> {
    Known(T),
    /// The schema permits unfamiliar effect and outcome strings.
    Unrecognized(String),
}

impl<T> StoredLinkValue<T> {
    fn parse(value: String, parse: impl FnOnce(&str) -> Option<T>) -> Self {
        match parse(&value) {
            Some(known) => Self::Known(known),
            None => Self::Unrecognized(value),
        }
    }
}

pub fn read_session_plan(
    db: &Database,
    project_id: &str,
    chat_session_id: &str,
) -> Result<Option<SessionPlan>> {
    db.with_read_transaction(|conn| {
        require_session(conn, project_id, chat_session_id)?;
        let plan = active_plan(conn, project_id, chat_session_id)?;
        Ok(plan
            .map(|plan| read_tasks_and_links(conn, plan))
            .transpose()?)
    })
    .map_err(storage_error)
}

pub fn list_project_plans(db: &Database, project_id: &str) -> Result<Vec<SessionPlan>> {
    reject_nul(project_id)?;
    db.with_read_transaction(|conn| {
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE id = ?1)",
            [project_id],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(SessionWorkError::NotFound.into());
        }
        let mut stmt = conn.prepare(&format!(
            "{PLAN_SELECT} WHERE p.project_id = ?1 ORDER BY p.created_at, p.plan_id"
        ))?;
        let is_decode_error = |error: &anyhow::Error| {
            use rusqlite::Error as SqlError;
            matches!(
                error.downcast_ref::<SqlError>(),
                Some(
                    SqlError::FromSqlConversionFailure(..)
                        | SqlError::InvalidColumnType(..)
                        | SqlError::IntegralValueOutOfRange(..)
                        | SqlError::Utf8Error(..)
                )
            )
        };
        let mut plans = Vec::new();
        let mut rows = stmt.query([project_id])?;
        while let Some(row) = rows.next()? {
            let plan = plan_row(row)
                .map_err(SessionWorkError::from)
                .and_then(|plan| read_tasks_and_links(conn, plan));
            match plan {
                Ok(plan) => plans.push(plan),
                Err(SessionWorkError::Database(error)) if is_decode_error(&error) => continue,
                Err(error) => return Err(error.into()),
            }
        }
        Ok(plans)
    })
    .map_err(storage_error)
}

pub(super) fn require_session(
    conn: &Connection,
    project_id: &str,
    chat_session_id: &str,
) -> Result<()> {
    reject_nul(project_id)?;
    reject_nul(chat_session_id)?;
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM chat_sessions WHERE project_id = ?1 AND id = ?2)",
        [project_id, chat_session_id],
        |row| row.get(0),
    )?;
    if !exists {
        return Err(SessionWorkError::NotFound);
    }
    Ok(())
}

const PLAN_SELECT: &str = "SELECT p.plan_id, p.project_id, p.chat_session_id, p.status, p.version,
            p.created_at, p.updated_at
     FROM session_work_plans p
     JOIN chat_sessions c ON c.id = p.chat_session_id AND c.project_id = p.project_id";

pub(super) fn active_plan(
    conn: &Connection,
    project_id: &str,
    chat_session_id: &str,
) -> Result<Option<SessionPlan>> {
    Ok(conn
        .query_row(
            &format!(
                "{PLAN_SELECT} WHERE p.project_id = ?1 AND p.chat_session_id = ?2
                                     AND p.status = 'active'"
            ),
            [project_id, chat_session_id],
            plan_row,
        )
        .optional()?)
}

pub(super) fn require_plan(
    conn: &Connection,
    project_id: &str,
    plan_id: &str,
) -> Result<SessionPlan> {
    reject_nul(project_id)?;
    conn.query_row(
        &format!("{PLAN_SELECT} WHERE p.project_id = ?1 AND p.plan_id = ?2"),
        [project_id, plan_id],
        plan_row,
    )
    .optional()?
    .ok_or(SessionWorkError::NotFound)
}

fn plan_row(row: &Row<'_>) -> rusqlite::Result<SessionPlan> {
    Ok(SessionPlan {
        plan_id: row.get(0)?,
        project_id: row.get(1)?,
        chat_session_id: row.get(2)?,
        status: enum_value(3, &row.get::<_, String>(3)?, PlanStatus::parse)?,
        version: row.get(4)?,
        created_at: row.get(5)?,
        updated_at: row.get(6)?,
        tasks: Vec::new(),
    })
}

const TASK_SELECT: &str =
    "SELECT task_id, plan_id, project_id, position, title, criterion, expects_write,
            status, status_reason, done_by, version, created_at, updated_at
     FROM session_work_tasks";

pub(super) fn require_task_and_plan(
    conn: &Connection,
    project_id: &str,
    task_id: &str,
) -> Result<(SessionTask, SessionPlan)> {
    reject_nul(project_id)?;
    let task = conn
        .query_row(
            &format!("{TASK_SELECT} WHERE project_id = ?1 AND task_id = ?2"),
            [project_id, task_id],
            task_row,
        )
        .optional()?
        .ok_or(SessionWorkError::NotFound)?;
    let plan = require_plan(conn, project_id, &task.plan_id)?;
    Ok((task, plan))
}

// 表示用の文だけを汎用 SQL の読みと同様に置換し、識別子や状態は厳密に読む。
fn task_text(row: &Row<'_>, column: usize) -> rusqlite::Result<Option<String>> {
    match row.get_ref(column)? {
        rusqlite::types::ValueRef::Text(bytes) => {
            Ok(Some(String::from_utf8_lossy(bytes).into_owned()))
        }
        _ => row.get(column),
    }
}

fn task_row(row: &Row<'_>) -> rusqlite::Result<SessionTask> {
    Ok(SessionTask {
        task_id: row.get(0)?,
        plan_id: row.get(1)?,
        project_id: row.get(2)?,
        position: row.get(3)?,
        title: task_text(row, 4)?
            .ok_or_else(|| rusqlite::Error::InvalidColumnType(4, "title".into(), Type::Null))?,
        criterion: task_text(row, 5)?,
        expects_write: row.get(6)?,
        status: enum_value(7, &row.get::<_, String>(7)?, WorkTaskStatus::parse)?,
        status_reason: task_text(row, 8)?,
        done_by: row
            .get::<_, Option<String>>(9)?
            .map(|value| enum_value(9, &value, DoneBy::parse))
            .transpose()?,
        version: row.get(10)?,
        created_at: row.get(11)?,
        updated_at: row.get(12)?,
        links: Vec::new(),
    })
}

fn read_tasks_and_links(conn: &Connection, mut plan: SessionPlan) -> Result<SessionPlan> {
    let mut stmt = conn.prepare(&format!(
        "{TASK_SELECT} WHERE project_id = ?1 AND plan_id = ?2 ORDER BY position, task_id"
    ))?;
    let mut links = conn.prepare(
        "SELECT kind, ref_id, effect, outcome, created_at, updated_at
         FROM session_work_task_links WHERE task_id = ?1 ORDER BY kind, ref_id",
    )?;
    for task in stmt.query_map([&plan.project_id, &plan.plan_id], task_row)? {
        let mut task = task?;
        task.links = links
            .query_map([&task.task_id], |row| {
                Ok(TaskLink {
                    kind: enum_value(0, &row.get::<_, String>(0)?, LinkKind::parse)?,
                    ref_id: row.get(1)?,
                    effect: row
                        .get::<_, Option<String>>(2)?
                        .map(|value| StoredLinkValue::parse(value, ToolEffect::parse)),
                    outcome: row
                        .get::<_, Option<String>>(3)?
                        .map(|value| StoredLinkValue::parse(value, LinkOutcome::parse)),
                    created_at: row.get(4)?,
                    updated_at: row.get(5)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        plan.tasks.push(task);
    }
    Ok(plan)
}

fn enum_value<T>(
    column: usize,
    value: &str,
    parse: impl FnOnce(&str) -> Option<T>,
) -> rusqlite::Result<T> {
    parse(value).ok_or_else(|| {
        rusqlite::Error::FromSqlConversionFailure(
            column,
            Type::Text,
            "invalid session work enum value".into(),
        )
    })
}
