//! 人の承認した筋の候補から、並び順を含まない一つの命令を作る。

use std::collections::{HashMap, HashSet};

use anyhow::{anyhow, ensure, Result};
use grimodex_core::narrative_d4::{validate_d4_plot_review_payload, Binding, Description};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use super::super::plot_thread_operations::{
    build_marker_semantic_key, AggregateMarker, PlotAggregate,
};
use super::{
    d4_cited_storage, d4_evidence_source, d4_id, d4_review_scope, d4_revision_kind, d4_scene_ranks,
    load_decision_authority, CommitOperation, CommitPlanValidationContext, PrepareCommitPayload,
    OP_KIND_PLOT_THREAD_AGGREGATE_CREATE,
};

pub(super) const REVIEW: &str = "plot.thread.review";
const KIND: &str = "NEX_PROPOSAL_KIND_MISMATCH: expected only D4 plot reviews";
const INVALID: &str = "NEX_PROPOSAL_PAYLOAD_MISMATCH: invalid D4 plot review";

pub(super) fn populate_operations(
    conn: &Connection,
    plan: &mut PrepareCommitPayload,
) -> Result<()> {
    let mut operations = Vec::new();
    let mut select = conn.prepare_cached(
        "SELECT p.status, p.current_revision_id, v.payload_json, v.reconciliation_envelope_json
           FROM narrative_proposals p JOIN narrative_proposal_sets s ON s.id=p.proposal_set_id
           LEFT JOIN narrative_proposal_revisions v ON v.proposal_id=p.id AND v.id=?2
          WHERE p.id=?1 AND p.kind=?3 AND s.id=?4 AND s.run_id=?5 AND s.project_id=?6",
    )?;
    for app in &plan.applications {
        let row = select
            .query_row(
                params![
                    app.proposal_id,
                    app.revision_id,
                    REVIEW,
                    plan.proposal_set_id,
                    plan.run_id,
                    plan.project_id
                ],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, Option<String>>(3)?,
                    ))
                },
            )
            .optional()?;
        let Some((status, current, body, envelope)) = row else {
            continue;
        };
        ensure!(
            current.as_deref() == Some(&app.revision_id),
            "NEX_PROPOSAL_REVISION_MISMATCH: expected current plot revision"
        );
        ensure!(
            d4_revision_kind(conn, &plan.run_id, &app.proposal_id, &app.revision_id)?.as_deref()
                == Some(REVIEW),
            KIND
        );
        ensure!(
            plan.operations.is_empty() && plan.entity_bindings.is_empty(),
            "NEX_D4_PLOT_NATIVE_PLAN_REQUIRED: caller operations and bindings are not allowed"
        );
        ensure!(
            status == "approved",
            "NEX_PROPOSAL_NOT_APPROVED: expected approved plot review"
        );
        require_human(conn, &app.proposal_id, &app.revision_id)?;
        operations.push(CommitOperation {
            kind: OP_KIND_PLOT_THREAD_AGGREGATE_CREATE.into(),
            proposal_id: app.proposal_id.clone(),
            revision_id: app.revision_id.clone(),
            payload: compile(
                &app.proposal_id,
                &serde_json::from_str(&body.ok_or_else(|| anyhow!(INVALID))?)?,
                &serde_json::from_str(&envelope.ok_or_else(|| anyhow!(INVALID))?)?,
            )?,
        });
    }
    if !operations.is_empty() {
        ensure!(operations.len() == plan.applications.len(), KIND);
        plan.operations = operations;
    } else {
        ensure!(
            !plan
                .operations
                .iter()
                .any(|op| op.kind == OP_KIND_PLOT_THREAD_AGGREGATE_CREATE),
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

fn evidence(envelope: &Value) -> Result<&Vec<Value>> {
    envelope["evidenceSet"]
        .as_array()
        .ok_or_else(|| anyhow!(INVALID))
}

pub(super) fn validate_sources(
    conn: &Connection,
    ctx: &CommitPlanValidationContext<'_>,
    proposal: &str,
    revision: &str,
    envelope: &Value,
) -> Result<()> {
    require_human(conn, proposal, revision)?;
    let scope = d4_review_scope(conn, ctx.project_id, ctx.run_id, envelope, "plot-thread")?;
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

// 作成時の印は一文書に一件で、既存の印を指せないことも形の検査で保証される。
pub(super) fn compile(proposal: &str, body: &Value, envelope: &Value) -> Result<Value> {
    let review = validate_d4_plot_review_payload(body).map_err(|_| anyhow!(INVALID))?;
    ensure!(
        matches!(review.thread.binding, Binding::CreateNew {}) && !review.blocked,
        INVALID
    );
    let hypothesis_id = review.thread.thread_hypothesis_id;
    let thread_id = d4_id("d4-plot-thread", proposal, &hypothesis_id);
    let mut anchors = HashMap::new();
    for row in evidence(envelope)? {
        let anchor = row["evidenceRef"]
            .as_str()
            .ok_or_else(|| anyhow!(INVALID))?;
        ensure!(anchors.insert(anchor, row).is_none(), INVALID);
    }
    let mut markers = Vec::with_capacity(review.markers.len());
    for (index, marker) in review.markers.into_iter().enumerate() {
        let mut scene = None;
        for anchor in &marker.evidence_anchor_ids {
            let row = anchors
                .get(anchor.as_str())
                .ok_or_else(|| anyhow!(INVALID))?;
            ensure!(row["documentRef"] == marker.document_ref, INVALID);
            let id = row["sourceKey"]
                .as_str()
                .and_then(|key| key.strip_prefix("project:scene:"))
                .ok_or_else(|| anyhow!(INVALID))?;
            ensure!(scene.get_or_insert(id) == &id, INVALID);
        }
        let scene_id = scene.ok_or_else(|| anyhow!(INVALID))?;
        let phase_type = body["markers"][index]["phaseType"]
            .as_str()
            .ok_or_else(|| anyhow!(INVALID))?;
        markers.push(AggregateMarker {
            marker_id: d4_id("d4-plot-marker", proposal, &marker.document_ref),
            semantic_key: build_marker_semantic_key(&thread_id, scene_id, phase_type),
            scene_id: scene_id.into(),
            phase_type: phase_type.into(),
            note: marker.note,
        });
    }
    Ok(serde_json::to_value(PlotAggregate {
        thread_id,
        hypothesis_id,
        name: review.thread.name,
        description: match review.thread.description {
            Description::SetOnCreate { value } => Some(value),
            _ => None,
        },
        markers,
    })?)
}
