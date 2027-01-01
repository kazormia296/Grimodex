//! 場面未指定の予定は作者のメモであり、筋の変更記録には含めない。

use super::{
    project_of_conn, require_project_scene, validate_phase, Database, NarrativeChangeOrigin,
    PlotThreadDeleteSnapshotPayload, PlotThreadRestoreSnapshotPayload, PlotThreadSnapshotRow,
};
use crate::agent_writes::{
    validate_renderer_authority_context_for_routes, RendererCanonicalWriteContext,
};
use rusqlite::{params, Connection};
use serde_json::Value;

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanInput {
    pub id: String,
    pub thread_id: String,
    #[serde(default)]
    pub note: String,
    pub phase_type: Option<String>,
    #[serde(
        default,
        deserialize_with = "super::deserialize_present_nullable",
        skip_serializing_if = "Option::is_none"
    )]
    pub after_node_id: Option<Option<String>>,
    pub sort_order: String,
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    #[serde(skip_serializing)]
    pub session_id: String,
    pub plan: PlanInput,
    pub base_version: i64,
    pub node_id: String,
}

pub fn attach(
    _db: &Database,
    _project_id: &str,
    _input: &Attachment,
    _context: &RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
    anyhow::bail!("未実装")
}

pub fn detach(
    _db: &Database,
    _project_id: &str,
    _input: &Attachment,
    _attach_request_id: &str,
    _context: &RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
    anyhow::bail!("未実装")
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

fn written_row(conn: &Connection, id: &str) -> anyhow::Result<Value> {
    let rows = Database::execute_with_conn(
        conn,
        "SELECT * FROM plot_thread_plans WHERE id = ?",
        &[Value::from(id)],
        "get",
    )?;
    Ok(super::one(rows))
}

pub fn create(
    db: &Database,
    project_id: &str,
    plan: &PlanInput,
    context: &RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
    validate_renderer_authority_context_for_routes(context, &["human-direct"])?;
    plan.validate()?;
    let domain = "plot_thread_plan_create";
    let hash = super::payload_fingerprint(domain, &(project_id, plan))?;
    let request = super::IdempotencyRequest {
        domain,
        request_id: Some(&context.request_id),
        payload_hash: &hash,
        conflict_marker: "PLOT_THREAD_PLAN_CREATE_IDEMPOTENCY_CONFLICT",
    };
    db.with_conn_mut(|conn| {
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if super::load_idempotent_response(&tx, &request)?.is_some() {
            // 削除済みの行を再作成したり、別の作品の同じ ID を返したりしない。
            let rows = Database::execute_with_conn(
                &tx,
                "SELECT p.* FROM plot_thread_plans p JOIN plot_threads t ON t.id=p.thread_id
                 WHERE p.id=? AND p.thread_id=? AND t.project_id=?",
                &[
                    Value::from(plan.id.as_str()),
                    Value::from(plan.thread_id.as_str()),
                    Value::from(project_id),
                ],
                "get",
            )?;
            anyhow::ensure!(!rows.is_empty(), "plot plan no longer present");
            tx.commit()?;
            return Ok(super::one(rows));
        }
        let inserted = tx.execute(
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
        let row = written_row(&tx, &plan.id)?;
        super::insert_idempotent_response(
            &tx,
            &request,
            project_id,
            &serde_json::json!({"id": plan.id}),
        )?;
        tx.commit()?;
        Ok(row)
    })
}

pub fn update(
    db: &Database,
    project_id: &str,
    plan: &PlanInput,
    base_version: i64,
    context: &RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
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
        written_row(conn, &plan.id)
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

pub(crate) fn restore_plan_position_in_tx(
    conn: &Connection,
    project: &str,
    thread: &str,
    plan: &str,
    scene: &str,
    captured_version: i64,
) -> anyhow::Result<Option<&'static str>> {
    let changed = conn.execute(
        "UPDATE plot_thread_plans SET after_node_id = ?1, version = version + 1,
                updated_at = datetime('now')
         WHERE id = ?2 AND thread_id = ?3 AND version = ?4 AND after_node_id IS NULL
           AND thread_id IN (SELECT id FROM plot_threads WHERE project_id = ?5)",
        params![scene, plan, thread, captured_version, project],
    )?;
    Ok((changed == 0).then_some("notRestored"))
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

#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all(deserialize = "camelCase"))]
pub(super) struct SnapshotRow {
    id: String,
    note: String,
    phase_type: Option<String>,
    after_node_id: Option<String>,
    sort_order: String,
    version: i64,
    created_at: String,
    updated_at: String,
}

impl PlotThreadDeleteSnapshotPayload {
    /// 作者の履歴だけが持つ写し。削除時は現在行、取消し時は元の削除の台帳と照合する。
    pub fn apply_plan_history(
        mut self,
        db: &Database,
        project_id: &str,
        plans: Value,
        undo: bool,
        context: &RendererCanonicalWriteContext,
    ) -> anyhow::Result<Value> {
        validate_renderer_authority_context_for_routes(context, &["human-direct"])?;
        anyhow::ensure!(
            self.project_id == project_id
                && matches!(
                    self.origin,
                    NarrativeChangeOrigin::Human | NarrativeChangeOrigin::Redo
                )
                && (undo
                    || (self.request_id == context.request_id
                        && self.event_uid == context.event_uid)),
            "plot plan history requires the author's delete request"
        );
        let thread = self
            .thread
            .as_mut()
            .ok_or_else(|| anyhow::anyhow!("expected thread deletion"))?;
        anyhow::ensure!(
            plans.as_array().is_some_and(
                |rows| !rows.is_empty() && rows.iter().all(|row| row["threadId"] == thread.id)
            ),
            "expected plans of the deleted thread"
        );
        thread.plans = serde_json::from_value(plans)?;
        thread.plans.sort_by(|a, b| a.id.cmp(&b.id));
        if !undo {
            return super::delete_snapshot(db, self);
        }
        let id = thread.id.clone();
        let mut result = self.undo_thread_delete(db, context)?;
        result["plans"] = Value::Array(
            list(db, project_id)?
                .into_iter()
                .filter(|row| row["thread_id"] == id)
                .collect(),
        );
        Ok(result)
    }

    /// 印・分岐と一緒に削除前の写しを保持する。再試行時は取り直さない。
    pub fn with_plan_snapshot(
        mut self,
        db: &Database,
        context: &RendererCanonicalWriteContext,
    ) -> anyhow::Result<Self> {
        validate_renderer_authority_context_for_routes(context, &["human-direct"])?;
        anyhow::ensure!(
            matches!(
                self.origin,
                NarrativeChangeOrigin::Human | NarrativeChangeOrigin::Redo
            ) && self.request_id == context.request_id
                && self.event_uid == context.event_uid,
            "plot plan snapshot requires the author's delete request"
        );
        let thread = self
            .thread
            .as_mut()
            .ok_or_else(|| anyhow::anyhow!("expected thread deletion"))?;
        db.with_conn(|conn| {
            super::require_project_member(
                conn,
                "plot_threads",
                &thread.id,
                &self.project_id,
                "thread",
            )?;
            thread.plans = thread.read_plans(conn)?;
            Ok(())
        })?;
        Ok(self)
    }

    /// 予定そのものは台帳に残さず、元の削除と同じ写しかをハッシュで照合する。
    pub fn undo_thread_delete(
        &self,
        db: &Database,
        context: &RendererCanonicalWriteContext,
    ) -> anyhow::Result<Value> {
        validate_renderer_authority_context_for_routes(context, &["human-direct"])?;
        anyhow::ensure!(self.thread.is_some(), "expected thread deletion");
        let hash = super::delete_snapshot_hash(self)?;
        let receipt = db
            .with_conn(|conn| {
                super::load_idempotent_response(
                    conn,
                    &super::IdempotencyRequest {
                        domain: "plot_thread_delete_snapshot",
                        request_id: Some(&self.request_id),
                        payload_hash: &hash,
                        conflict_marker: "PLOT_THREAD_DELETE_IDEMPOTENCY_CONFLICT",
                    },
                )
            })?
            .ok_or_else(|| anyhow::anyhow!("missing thread deletion receipt"))?;
        let original_transaction_id = self.original_transaction_id.clone().or_else(|| {
            receipt["maintenanceTransactionId"]
                .as_str()
                .map(str::to_owned)
        });
        super::restore_snapshot(
            db,
            PlotThreadRestoreSnapshotPayload {
                request_id: context.request_id.clone(),
                event_uid: context.event_uid.clone(),
                session_id: self.session_id.clone(),
                origin: NarrativeChangeOrigin::Undo,
                original_transaction_id,
                project_id: self.project_id.clone(),
                thread: self.thread.clone(),
                links: self.links.clone(),
                branches: self.branches.clone(),
            },
        )
    }
}

impl PlotThreadSnapshotRow {
    pub(super) fn read_plans(&self, conn: &Connection) -> anyhow::Result<Vec<SnapshotRow>> {
        let mut stmt = conn.prepare(
            "SELECT id, note, phase_type, after_node_id, sort_order, version, created_at, updated_at
             FROM plot_thread_plans WHERE thread_id = ?1 ORDER BY id",
        )?;
        let rows = stmt.query_map([&self.id], |row| {
            Ok(SnapshotRow {
                id: row.get(0)?,
                note: row.get(1)?,
                phase_type: row.get(2)?,
                after_node_id: row.get(3)?,
                sort_order: row.get(4)?,
                version: row.get(5)?,
                created_at: row.get(6)?,
                updated_at: row.get(7)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub(super) fn include_plans_in_fingerprint(&self, payload: &mut Value) -> anyhow::Result<()> {
        if !self.plans.is_empty() {
            payload["plans"] = serde_json::to_value(&self.plans)?;
        }
        Ok(())
    }

    fn restored_plans(&self, conn: &Connection) -> anyhow::Result<Vec<SnapshotRow>> {
        let mut plans = self.plans.clone();
        for plan in &mut plans {
            plan.version = plan
                .version
                .checked_add(1)
                .ok_or_else(|| anyhow::anyhow!("plot plan restore version overflow"))?;
            if let Some(id) = &plan.after_node_id {
                if !conn.prepare_cached(
                    "SELECT 1 FROM tree_nodes WHERE id = ?1 AND project_id = ?2 AND node_type = 'scene'",
                )?.exists(params![id, self.project_id])? {
                    plan.after_node_id = None;
                }
            }
        }
        Ok(plans)
    }

    pub(super) fn restored_plans_match(&self, conn: &Connection) -> anyhow::Result<bool> {
        Ok(self.plans.is_empty() || self.read_plans(conn)? == self.restored_plans(conn)?)
    }

    pub(super) fn restore_plans(&self, conn: &Connection) -> anyhow::Result<()> {
        for plan in self.restored_plans(conn)? {
            conn.execute(
                "INSERT INTO plot_thread_plans
                 (id, thread_id, note, phase_type, after_node_id, sort_order, version, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![plan.id, self.id, plan.note, plan.phase_type, plan.after_node_id,
                        plan.sort_order, plan.version, plan.created_at, plan.updated_at],
            )?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
