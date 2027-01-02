//! 人が承認した現行版から Native が命令を組み立てる種類だけを登録する。

use std::collections::HashSet;

use anyhow::{anyhow, ensure, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use super::super::d4_save_check::foreshadow_create_marked;
use super::super::plot_thread_operations::OP_KIND_PLOT_THREAD_AGGREGATE_CREATE;
use super::{
    compile_d4_foreshadow_create, d4_cited_storage, d4_evidence_source, d4_plot, d4_review_scope,
    d4_scene_ranks, ensure_proposal_not_applied, load_decision_authority, CommitOperation,
    CommitPlanValidationContext, CommitRow, PrepareCommitPayload,
    OP_KIND_FORESHADOW_AGGREGATE_CREATE, STATUS_APPLIED, STATUS_REDONE, STATUS_UNDONE,
};

const KIND: &str = "NEX_PROPOSAL_KIND_MISMATCH: expected a single D4 review kind";
const INVALID: &str = "NEX_PROPOSAL_PAYLOAD_MISMATCH: invalid D4 review";
const FORESHADOW_NATIVE: &str = "NEX_D4_FORESHADOW_NATIVE_PLAN_REQUIRED";

type Compiler = fn(&Connection, &str, &str, &str, &str, &Value, &Value) -> Result<Value>;

/// 新しい命令の種類には、適用・検査、欄の権限、取り消しの処理も必要。
pub(super) struct NativeKind {
    pub review_kind: &'static str,
    domain: &'static str,
    schema_id: &'static str,
    pub operation_kind: &'static str,
    pub compile: Compiler,
}

pub(super) const PLOT: NativeKind = NativeKind {
    review_kind: "plot.thread.review",
    domain: "plot-thread",
    schema_id: "narrative.plot-thread.review",
    operation_kind: OP_KIND_PLOT_THREAD_AGGREGATE_CREATE,
    compile: d4_plot::compile,
};

// 伏線の命令は従来の呼び手と共用するため、命令だけで判定する KINDS には入れない。
const FORESHADOW: NativeKind = NativeKind {
    review_kind: "foreshadow.thread.review",
    domain: "foreshadow",
    schema_id: "narrative.foreshadow.review",
    operation_kind: OP_KIND_FORESHADOW_AGGREGATE_CREATE,
    compile: compile_d4_foreshadow_create,
};

const KINDS: &[NativeKind] = &[PLOT];

fn for_review(review: &str) -> Option<&'static NativeKind> {
    if review == FORESHADOW.review_kind {
        return Some(&FORESHADOW);
    }
    KINDS.iter().find(|kind| kind.review_kind == review)
}

pub(super) fn for_operation(operation: &str) -> Option<&'static NativeKind> {
    KINDS.iter().find(|kind| kind.operation_kind == operation)
}

pub(super) fn d4_revision_kind(
    conn: &Connection,
    run_id: &str,
    proposal_id: &str,
    revision_id: &str,
) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT p.kind, json_extract(v.reconciliation_envelope_json, '$.proposalSchemaId')
           FROM narrative_proposals p
           JOIN narrative_proposal_revisions v ON v.proposal_id = p.id AND v.id = ?3
           JOIN narrative_extraction_runs r ON r.id = ?1
          WHERE p.id = ?2 AND r.surface_path_id = 'd4.review'
            AND json_extract(v.reconciliation_envelope_json, '$.proposalSchemaVersion') = '1'
            AND json_extract(v.reconciliation_envelope_json, '$.schemaVersion') = 1",
        params![run_id, proposal_id, revision_id],
        |row| {
            let review: String = row.get(0)?;
            let schema = for_review(&review).map(|kind| kind.schema_id);
            let actual = row.get_ref(1)?.as_str().ok();
            Ok((schema.is_some() && schema == actual).then_some(review))
        },
    )
    .optional()
    .map(Option::flatten)
}

pub(super) fn is_native_plan(conn: &Connection, plan: &PrepareCommitPayload) -> Result<bool> {
    for op in &plan.operations {
        let kind = if op.kind == FORESHADOW.operation_kind {
            &FORESHADOW
        } else if let Some(kind) = for_operation(&op.kind) {
            kind
        } else {
            continue;
        };
        let review = d4_revision_kind(conn, &plan.run_id, &op.proposal_id, &op.revision_id)?;
        if review.as_deref() != Some(kind.review_kind) {
            continue;
        }
        if op.kind == FORESHADOW.operation_kind {
            let raw: String = conn.query_row(
                "SELECT reconciliation_envelope_json FROM narrative_proposal_revisions
                 WHERE id=?1 AND proposal_id=?2",
                params![op.revision_id, op.proposal_id],
                |r| r.get(0),
            )?;
            if !foreshadow_create_marked(kind.review_kind, &serde_json::from_str(&raw)?)? {
                continue;
            }
        }
        ensure!(
            plan.operations.iter().all(|other| other.kind == op.kind),
            KIND
        );
        return Ok(true);
    }
    Ok(false)
}

/// Native が命令を埋めた計画だけ、呼び出し面も digest に含める。
pub(super) fn populate_operations(
    conn: &Connection,
    plan: &mut PrepareCommitPayload,
    existing: Option<&CommitRow>,
) -> Result<bool> {
    let mut replay = None;
    let mut operations = Vec::new();
    let mut selected = HashSet::new();
    let mut select = conn.prepare_cached(
        "SELECT p.kind, p.status, p.current_revision_id, v.payload_json, v.reconciliation_envelope_json
           FROM narrative_proposals p JOIN narrative_proposal_sets s ON s.id=p.proposal_set_id
           LEFT JOIN narrative_proposal_revisions v ON v.proposal_id=p.id AND v.id=?2
          WHERE p.id=?1 AND s.id=?3 AND s.run_id=?4 AND s.project_id=?5",
    )?;
    for app in &plan.applications {
        let mut rows = select.query(params![
            app.proposal_id,
            app.revision_id,
            plan.proposal_set_id,
            plan.run_id,
            plan.project_id
        ])?;
        let Some(row) = rows.next()? else { continue };
        let Some(kind) = for_review(&row.get::<_, String>(0)?) else {
            continue;
        };
        let foreshadow = kind.review_kind == FORESHADOW.review_kind;
        let envelope = match row.get::<_, Option<String>>(4)? {
            Some(raw) => serde_json::from_str(&raw)?,
            None => Value::Null,
        };
        if foreshadow && !foreshadow_create_marked(kind.review_kind, &envelope)? {
            continue;
        }
        ensure!(
            row.get::<_, Option<String>>(2)?.as_deref() == Some(&app.revision_id),
            "NEX_PROPOSAL_REVISION_MISMATCH: expected current D4 revision"
        );
        ensure!(
            d4_revision_kind(conn, &plan.run_id, &app.proposal_id, &app.revision_id)?.as_deref()
                == Some(kind.review_kind),
            KIND
        );
        ensure!(
            plan.operations.is_empty() && plan.entity_bindings.is_empty(),
            "{}: caller operations and bindings are not allowed",
            if foreshadow {
                FORESHADOW_NATIVE
            } else {
                "NEX_D4_PLOT_NATIVE_PLAN_REQUIRED"
            }
        );
        ensure!(
            selected.insert(&app.proposal_id),
            "NEX_COMMIT_APPLICATIONS_MISMATCH: same D4 proposal selected twice"
        );
        ensure!(
            row.get::<_, String>(1)? == "approved",
            "NEX_PROPOSAL_NOT_APPROVED: expected approved D4 review"
        );
        require_human(conn, &app.proposal_id, &app.revision_id)?;
        if foreshadow {
            // 適用済みの再送で再コンパイルすると、自分が作った設置箇所と重なる。
            if let Some(commit) = existing.filter(|c| {
                matches!(
                    c.status.as_str(),
                    STATUS_APPLIED | STATUS_REDONE | STATUS_UNDONE
                )
            }) {
                replay = Some(commit);
                continue;
            }
            ensure_proposal_not_applied(conn, &app.proposal_id)?;
        }
        operations.push(CommitOperation {
            kind: kind.operation_kind.into(),
            proposal_id: app.proposal_id.clone(),
            revision_id: app.revision_id.clone(),
            payload: (kind.compile)(
                conn,
                &plan.project_id,
                &plan.run_id,
                &app.proposal_id,
                &app.revision_id,
                &serde_json::from_str(&row.get::<_, String>(3)?)?,
                &envelope,
            )?,
        });
    }
    if let Some(commit) = replay {
        ensure!(
            operations.is_empty() && selected.len() == plan.applications.len(),
            KIND
        );
        // 選択した版を確認した上で、封じた命令を使って呼び出し元で計画の digest を照合する。
        let raw = commit
            .prepared_plan_json
            .as_deref()
            .ok_or_else(|| anyhow!(INVALID))?;
        let sealed: PrepareCommitPayload = serde_json::from_str(raw)?;
        ensure!(
            sealed.operations.len() == plan.applications.len()
                && sealed
                    .operations
                    .iter()
                    .zip(&plan.applications)
                    .all(|(op, app)| {
                        op.kind == FORESHADOW.operation_kind
                            && op.proposal_id == app.proposal_id
                            && op.revision_id == app.revision_id
                    }),
            "NEX_COMMIT_IDEMPOTENCY_CONFLICT: different D4 selection"
        );
        operations = sealed.operations;
    }
    if let Some(first) = operations.first() {
        ensure!(
            operations.len() == plan.applications.len()
                && operations.iter().all(|op| op.kind == first.kind),
            KIND
        );
        plan.operations = operations;
        return Ok(true);
    }
    ensure!(
        plan.operations
            .iter()
            .all(|op| for_operation(&op.kind).is_none()),
        KIND
    );
    // 提案セットが一致せず選択できなかった場合も、印付きの命令を再送に使わせない。
    ensure!(!is_native_plan(conn, plan)?, FORESHADOW_NATIVE);
    Ok(false)
}

fn require_human(conn: &Connection, proposal: &str, revision: &str) -> Result<()> {
    ensure!(
        load_decision_authority(conn, proposal, revision)?.actor_kind == "human",
        "NEX_PROPOSAL_NOT_APPROVED: D4 application requires human approval"
    );
    Ok(())
}

pub(super) fn evidence(envelope: &Value) -> Result<&Vec<Value>> {
    envelope["evidenceSet"]
        .as_array()
        .ok_or_else(|| anyhow!(INVALID))
}

impl NativeKind {
    pub(super) fn validate_sources(
        &self,
        conn: &Connection,
        ctx: &CommitPlanValidationContext<'_>,
        proposal: &str,
        revision: &str,
        envelope: &Value,
    ) -> Result<()> {
        require_human(conn, proposal, revision)?;
        let scope = d4_review_scope(
            conn,
            ctx.project_id,
            ctx.run_id,
            envelope,
            self.domain,
            self.schema_id,
        )?;
        let ranks = d4_scene_ranks(&scope)?;
        let mut checked = HashSet::new();
        for row in evidence(envelope)? {
            let source = d4_evidence_source(row, &ranks)?;
            if checked.insert(source) {
                d4_cited_storage(conn, ctx.project_id, source, envelope)?;
            }
        }
        Ok(())
    }
}
