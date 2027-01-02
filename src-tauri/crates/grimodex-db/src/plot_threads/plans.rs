//! 場面未指定の予定は作者のメモであり、筋の変更記録には含めない。

use super::{
    load_idempotent_response, payload_fingerprint, project_of_conn, require_project_scene,
    resolve_write_context, run_atomic_plot_mutation, validate_phase, Database, IdempotencyRequest,
    NarrativeChangeOrigin, PlotDeletePayload, PlotThreadDeleteSnapshotPayload,
    PlotThreadLinkCreatePayload, PlotThreadRestoreSnapshotPayload, PlotThreadSnapshotRow,
    RendererWriteContext,
};
use crate::agent_writes::{
    validate_renderer_authority_context_for_routes, RendererCanonicalWriteContext,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanInput {
    pub id: String,
    pub thread_id: String,
    #[serde(default)]
    pub note: String,
    pub phase_type: Option<String>,
    /// 更新では、欄が無ければ今の位置を保ち、null なら棚に戻す。ほかの操作では同じ意味。
    #[serde(
        default,
        deserialize_with = "super::deserialize_present_nullable",
        skip_serializing_if = "no_position"
    )]
    pub after_node_id: Option<Option<String>>,
    pub sort_order: String,
}

fn no_position(position: &Option<Option<String>>) -> bool {
    !matches!(position, Some(Some(_)))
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

const ATTACH: &str = "plot_thread_plan_attach";

fn attach_request<'a>(id: &'a str, hash: &'a str) -> IdempotencyRequest<'a> {
    IdempotencyRequest {
        domain: ATTACH,
        request_id: Some(id),
        payload_hash: hash,
        conflict_marker: "PLOT_THREAD_PLAN_ATTACH_IDEMPOTENCY_CONFLICT",
    }
}

impl Attachment {
    fn marker_context(
        &self,
        author: &RendererCanonicalWriteContext,
        original_transaction_id: Option<String>,
    ) -> RendererWriteContext {
        RendererWriteContext {
            request_id: author.request_id.clone(),
            session_id: self.session_id.clone(),
            event_uid: author.event_uid.clone(),
            origin: if original_transaction_id.is_some() {
                NarrativeChangeOrigin::Undo
            } else {
                NarrativeChangeOrigin::Human
            },
            original_transaction_id,
        }
    }
}

pub fn attach(
    db: &Database,
    project_id: &str,
    input: &Attachment,
    context: &RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
    validate_renderer_authority_context_for_routes(context, &["human-direct"])?;
    let plan = &input.plan;
    plan.validate()?;
    let hash = payload_fingerprint(ATTACH, &(project_id, input))?;
    let request = attach_request(&context.request_id, &hash);
    let marker_context = input.marker_context(context, None);
    let write = resolve_write_context("plot.marker.create", &marker_context)?;
    run_atomic_plot_mutation(db, request, project_id, |conn| {
        // 予定の写しが現在の行と同じ時だけ結ぶ。場面の削除は、版を変えずに位置を外すことがある。
        let deleted = conn.execute(
            "DELETE FROM plot_thread_plans
             WHERE id=?1 AND thread_id=?2 AND version=?3 AND note=?4 AND phase_type IS ?5
               AND sort_order=?6 AND after_node_id IS ?7
               AND thread_id IN (SELECT id FROM plot_threads WHERE project_id=?8)",
            params![
                plan.id,
                plan.thread_id,
                input.base_version,
                plan.note,
                plan.phase_type,
                plan.sort_order,
                plan.position(),
                project_id
            ],
        )?;
        anyhow::ensure!(deleted == 1, "plot plan not found or version conflict");
        let phase = plan.phase_type.as_deref().unwrap_or("develop");
        // 旧形式では同じ三つ組でも semantic_key に接尾辞が付く。
        anyhow::ensure!(
            !conn
                .prepare(
                    "SELECT 1 FROM plot_thread_scene_links
                           WHERE thread_id=?1 AND node_id=?2 AND phase_type=?3"
                )?
                .exists(params![plan.thread_id, input.node_id, phase])?,
            "duplicate plot thread marker"
        );
        let id = uuid::Uuid::new_v4().to_string();
        let (_, row) = super::create_link_in_tx(
            conn,
            PlotThreadLinkCreatePayload {
                id: None,
                context: marker_context,
                project_id: project_id.into(),
                thread_id: plan.thread_id.clone(),
                node_id: input.node_id.clone(),
                phase_type: phase.into(),
                note: Some(plan.note.clone()),
                sort_order: Some(plan.sort_order.clone()),
            },
            id,
            &write,
        )?;
        // 台帳には印の識別子と履歴の番号だけを残す。
        Ok(json!({"id": row["id"], "maintenanceTransactionId": row["maintenanceTransactionId"]}))
    })
}

pub fn detach(
    db: &Database,
    project_id: &str,
    input: &Attachment,
    attach_request_id: &str,
    context: &RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
    validate_renderer_authority_context_for_routes(context, &["human-direct"])?;
    let domain = "plot_thread_plan_detach";
    let hash = payload_fingerprint(domain, &(project_id, input, attach_request_id))?;
    let request = IdempotencyRequest {
        domain,
        request_id: Some(&context.request_id),
        payload_hash: &hash,
        conflict_marker: "PLOT_THREAD_PLAN_DETACH_IDEMPOTENCY_CONFLICT",
    };
    run_atomic_plot_mutation(db, request, project_id, |conn| {
        let original_hash = payload_fingerprint(ATTACH, &(project_id, input))?;
        let receipt =
            load_idempotent_response(conn, &attach_request(attach_request_id, &original_hash))?
                .ok_or_else(|| anyhow::anyhow!("missing plan attachment receipt"))?;
        let id: String = serde_json::from_value(receipt["id"].clone())?;
        let transaction: String =
            serde_json::from_value(receipt["maintenanceTransactionId"].clone())?;
        let plan = &input.plan;
        // 間の編集を取り消すと、中身は結んだ直後に戻っても版は進む。中身で確かめ、今の版で消す。
        let marker_version: i64 = conn
            .query_row(
                "SELECT version FROM plot_thread_scene_links WHERE id=?1 AND thread_id=?2
                 AND node_id=?3 AND phase_type=?4 AND note=?5 AND sort_order=?6",
                params![
                    id,
                    plan.thread_id,
                    input.node_id,
                    plan.phase_type.as_deref().unwrap_or("develop"),
                    plan.note,
                    plan.sort_order
                ],
                |row| row.get(0),
            )
            .optional()?
            .ok_or_else(|| anyhow::anyhow!("attached marker changed"))?;
        let payload = PlotDeletePayload {
            id,
            project_id: project_id.into(),
            base_version: marker_version,
            context: input.marker_context(context, Some(transaction)),
        };
        let write = resolve_write_context("plot.marker.delete", &payload.context)?;
        let deleted = super::delete_versioned_row_in_tx(
            conn,
            "plot_thread_scene_links",
            "PLOT_THREAD_LINK_VERSION_MISMATCH",
            &payload,
            &write,
            "plot.marker.delete",
            "plot-marker",
        )?;
        let version = input
            .base_version
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("plot plan restore version overflow"))?;
        insert_plan(conn, project_id, plan, version)?;
        Ok(json!({"id": plan.id, "version": version,
            "maintenanceTransactionId": deleted["maintenanceTransactionId"]}))
    })
}

impl PlanInput {
    fn position(&self) -> Option<&str> {
        self.after_node_id.as_ref()?.as_deref()
    }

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

fn insert_plan(
    conn: &Connection,
    project_id: &str,
    plan: &PlanInput,
    version: i64,
) -> anyhow::Result<()> {
    let mut position = plan.position();
    if let Some(id) = position {
        // 取消しまでに削除された場面だけは棚に戻す。他作品やフォルダは拒否する。
        if project_of_conn(conn, "tree_nodes", id)?.is_none() {
            position = None;
        } else {
            require_project_scene(conn, id, project_id, "after_node_id")?;
        }
    }
    let inserted = conn.execute(
        "INSERT INTO plot_thread_plans
         (id, thread_id, note, phase_type, sort_order, after_node_id, version)
         SELECT ?1, id, ?3, ?4, ?5, ?6, ?7 FROM plot_threads WHERE id=?2 AND project_id=?8",
        params![
            plan.id,
            plan.thread_id,
            plan.note,
            plan.phase_type,
            plan.sort_order,
            position,
            version,
            project_id
        ],
    )?;
    anyhow::ensure!(inserted == 1, "plot thread not found in project");
    Ok(())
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
        insert_plan(&tx, project_id, plan, 0)?;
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
    db.with_conn_mut(|conn| {
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if let Some(id) = plan.position() {
            require_project_scene(&tx, id, project_id, "after_node_id")?;
        }
        let updated = tx.execute(
            "UPDATE plot_thread_plans SET note = ?1, phase_type = ?2, sort_order = ?3,
                    after_node_id = CASE WHEN ?9 THEN ?8 ELSE after_node_id END,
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
                project_id,
                plan.position(),
                plan.after_node_id.is_some()
            ],
        )?;
        anyhow::ensure!(updated == 1, "plot plan not found or version conflict");
        let row = written_row(&tx, &plan.id)?;
        tx.commit()?;
        Ok(row)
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
