//! 人が承認した現行版から Native が命令を組み立てる種類だけを登録する。

use std::collections::HashSet;

use anyhow::{anyhow, ensure, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use super::super::plot_thread_operations::OP_KIND_PLOT_THREAD_AGGREGATE_CREATE;
use super::{
    d4_cited_storage, d4_evidence_source, d4_plot, d4_review_scope, d4_scene_ranks,
    load_decision_authority, CommitOperation, CommitPlanValidationContext, PrepareCommitPayload,
};

const KIND: &str = "NEX_PROPOSAL_KIND_MISMATCH: expected a single D4 review kind";
const INVALID: &str = "NEX_PROPOSAL_PAYLOAD_MISMATCH: invalid D4 review";

type Compiler = fn(&Connection, &str, &str, &str, &str, &Value, &Value) -> Result<Value>;

/// 命令の種類だけで Native の命令と判定するため、各行に専用の種類を割り当て、既存の命令を流用しない。
/// 表への登録に加え、命令の種類ごとに適用・検査、受け付ける命令の一覧、欄の権限、
/// 取り消し方の表、取り消し・やり直しの拒否にも処理を追加する。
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

const KINDS: &[NativeKind] = &[PLOT];

fn for_review(review: &str) -> Option<&'static NativeKind> {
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
            // 伏線は引用元の照合を共有するが、命令の組み立ては従来の経路を通す。
            let schema = match review.as_str() {
                "foreshadow.thread.review" => Some("narrative.foreshadow.review"),
                _ => for_review(&review).map(|kind| kind.schema_id),
            };
            let actual = row.get_ref(1)?.as_str().ok();
            Ok((schema.is_some() && schema == actual).then_some(review))
        },
    )
    .optional()
    .map(Option::flatten)
}

pub(super) fn is_native_plan(conn: &Connection, plan: &PrepareCommitPayload) -> Result<bool> {
    for op in &plan.operations {
        if let Some(kind) = for_operation(&op.kind) {
            let review = d4_revision_kind(conn, &plan.run_id, &op.proposal_id, &op.revision_id)?;
            if review.as_deref() == Some(kind.review_kind) {
                ensure!(
                    plan.operations.iter().all(|other| other.kind == op.kind),
                    KIND
                );
                return Ok(true);
            }
        }
    }
    Ok(false)
}

pub(super) fn populate_operations(
    conn: &Connection,
    plan: &mut PrepareCommitPayload,
) -> Result<()> {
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
            "NEX_D4_PLOT_NATIVE_PLAN_REQUIRED: caller operations and bindings are not allowed"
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
                &serde_json::from_str(&row.get::<_, String>(4)?)?,
            )?,
        });
    }
    if !operations.is_empty() {
        ensure!(operations.len() == plan.applications.len(), KIND);
        plan.operations = operations;
    } else {
        ensure!(
            plan.operations
                .iter()
                .all(|op| for_operation(&op.kind).is_none()),
            KIND
        );
    }
    Ok(())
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
