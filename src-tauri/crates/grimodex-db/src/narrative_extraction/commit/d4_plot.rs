//! 人の承認した筋の候補から、並び順を含まない一つの命令を作る。

use std::collections::HashMap;

use anyhow::{anyhow, ensure, Result};
use grimodex_core::narrative_d4::{validate_d4_plot_review_payload, Binding, Description};
use rusqlite::Connection;
use serde_json::Value;

use super::super::plot_thread_operations::{
    build_marker_semantic_key, AggregateMarker, PlotAggregate,
};
use super::{d4_id, d4_native::evidence};

const INVALID: &str = "NEX_PROPOSAL_PAYLOAD_MISMATCH: invalid D4 plot review";

// 作成時の印は一文書に一件で、既存の印を指せないことも形の検査で保証される。
pub(super) fn compile(
    _conn: &Connection,
    _project: &str,
    _run: &str,
    proposal: &str,
    _revision: &str,
    body: &Value,
    envelope: &Value,
) -> Result<Value> {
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
