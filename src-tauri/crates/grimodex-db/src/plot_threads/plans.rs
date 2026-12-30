//! 場面未指定の予定は作者のメモであり、筋の変更記録には含めない。

use super::{project_of_conn, require_project_scene, validate_phase, Database};
use crate::agent_writes::{
    validate_renderer_authority_context_for_routes, RendererCanonicalWriteContext,
};
use rusqlite::{params, Connection};
use serde_json::Value;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanInput {
    pub id: String,
    pub thread_id: String,
    #[serde(default)]
    pub note: String,
    pub phase_type: Option<String>,
    pub sort_order: String,
}

impl PlanInput {
    fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!(!self.id.trim().is_empty(), "plan id is required");
        if let Some(phase) = &self.phase_type {
            validate_phase(phase)?;
        }
        Ok(())
    }
}

pub fn create(
    db: &Database,
    project_id: &str,
    plan: &PlanInput,
    context: &RendererCanonicalWriteContext,
) -> anyhow::Result<()> {
    validate_renderer_authority_context_for_routes(context, &["human-direct"])?;
    plan.validate()?;
    db.with_conn(|conn| {
        let inserted = conn.execute(
            "INSERT INTO plot_thread_plans (id, thread_id, note, phase_type, sort_order)
             SELECT ?1, id, ?3, ?4, ?5 FROM plot_threads WHERE id = ?2 AND project_id = ?6",
            params![
                plan.id,
                plan.thread_id,
                plan.note,
                plan.phase_type,
                plan.sort_order,
                project_id
            ],
        )?;
        anyhow::ensure!(inserted == 1, "plot thread not found in project");
        Ok(())
    })
}

pub fn update(
    db: &Database,
    project_id: &str,
    plan: &PlanInput,
    base_version: i64,
    context: &RendererCanonicalWriteContext,
) -> anyhow::Result<()> {
    validate_renderer_authority_context_for_routes(context, &["human-direct"])?;
    plan.validate()?;
    db.with_conn(|conn| {
        let updated = conn.execute(
            "UPDATE plot_thread_plans SET note = ?1, phase_type = ?2, sort_order = ?3,
                    version = version + 1, updated_at = datetime('now')
             WHERE id = ?4 AND thread_id = ?5 AND version = ?6
               AND thread_id IN (SELECT id FROM plot_threads WHERE project_id = ?7)",
            params![
                plan.note,
                plan.phase_type,
                plan.sort_order,
                plan.id,
                plan.thread_id,
                base_version,
                project_id
            ],
        )?;
        anyhow::ensure!(updated == 1, "plot plan not found or version conflict");
        Ok(())
    })
}

pub fn delete(
    db: &Database,
    project_id: &str,
    id: &str,
    base_version: i64,
    context: &RendererCanonicalWriteContext,
) -> anyhow::Result<()> {
    validate_renderer_authority_context_for_routes(context, &["human-direct"])?;
    db.with_conn(|conn| {
        let deleted = conn.execute(
            "DELETE FROM plot_thread_plans WHERE id = ?1 AND version = ?2
               AND thread_id IN (SELECT id FROM plot_threads WHERE project_id = ?3)",
            params![id, base_version, project_id],
        )?;
        anyhow::ensure!(deleted == 1, "plot plan not found or version conflict");
        Ok(())
    })
}

pub fn list(db: &Database, project_id: &str) -> anyhow::Result<Vec<Value>> {
    let rows = db.execute(
        "SELECT p.* FROM plot_thread_plans p JOIN plot_threads t ON t.id = p.thread_id
         WHERE t.project_id = ? ORDER BY p.thread_id, p.sort_order, p.id",
        &[Value::from(project_id)],
        "all",
    )?;
    Ok(rows.into_iter().map(Value::Object).collect())
}

pub fn validate_after_node(
    conn: &Connection,
    thread_id: &str,
    node_id: &str,
) -> anyhow::Result<()> {
    let project_id = project_of_conn(conn, "plot_threads", thread_id)?
        .ok_or_else(|| anyhow::anyhow!("plot thread not found"))?;
    require_project_scene(conn, node_id, &project_id, "after_node_id")
}

#[cfg(test)]
mod tests;
