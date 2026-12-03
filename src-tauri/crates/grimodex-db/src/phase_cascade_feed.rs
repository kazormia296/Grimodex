//! cascade が書き換える phase を、変更台帳の update の事象にする。
//!
//! 詳細定義の削除は `codex_phase_detail_overrides` の行を、シーンの削除は
//! `codex_entry_phases.anchor_node_id` を、DB の外部キー（CASCADE・SET NULL）で変える。
//! 台帳に残る phase の after は値と anchor を含むので、その変化を事象として残さないと、
//! 次の書き込み（phase.update、phase を持つ項目の削除）が前の after と今の before の
//! 食い違いで `NARRATIVE_CHANGE_FEED_DISCONTINUITY` になる。
//!
//! 台帳に入るのは digest と version だけで、phase の本文や値は入らない。
//! ここは読み取りだけで、phase の表には何も書かない。

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use crate::narrative_extraction::change_feed::{
    narrative_snapshot_digest, NarrativeChangeEventInput,
};
use crate::narrative_extraction::collect_phase_snapshot;

/// cascade の前の phase の写し。後で `update_events` に渡す。
pub(crate) struct PhaseCascadeBefore {
    phase_id: String,
    snapshot: Value,
}

fn collect_snapshots(
    conn: &Connection,
    phase_ids: Vec<String>,
) -> anyhow::Result<Vec<PhaseCascadeBefore>> {
    phase_ids
        .into_iter()
        .map(|phase_id| {
            let snapshot = collect_phase_snapshot(conn, &phase_id)?;
            Ok(PhaseCascadeBefore { phase_id, snapshot })
        })
        .collect()
}

/// 詳細定義を削除する前に、その定義の値を持つ phase（同じ作品のもの）を集める。
pub(crate) fn collect_for_definition(
    conn: &Connection,
    project_id: &str,
    definition_id: &str,
) -> anyhow::Result<Vec<PhaseCascadeBefore>> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT phase.id
           FROM codex_phase_detail_overrides ov
           JOIN codex_entry_phases phase ON phase.id = ov.phase_id
           JOIN codex_entries entry ON entry.id = phase.entry_id
          WHERE ov.definition_id = ?1 AND entry.project_id = ?2
          ORDER BY phase.id",
    )?;
    let ids = stmt
        .query_map(params![definition_id, project_id], |row| {
            row.get::<_, String>(0)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    collect_snapshots(conn, ids)
}

/// ノード（`root_ids`）と、その子孫を削除する前に、それらのシーンを anchor にする phase
/// （同じ作品のもの）を集める。子孫は `tree_nodes.parent_id` の CASCADE で一緒に消えるので、
/// 呼ぶ側が部分木を数え上げなくてもよいよう、ここで辿る。
pub(crate) fn collect_anchored_in(
    conn: &Connection,
    project_id: &str,
    root_ids: &[String],
) -> anyhow::Result<Vec<PhaseCascadeBefore>> {
    if root_ids.is_empty() {
        return Ok(Vec::new());
    }
    let root_ids_json = serde_json::to_string(root_ids)?;
    let mut stmt = conn.prepare(
        "WITH RECURSIVE subtree(id) AS (
           SELECT id FROM tree_nodes
            WHERE project_id = ?1 AND id IN (SELECT value FROM json_each(?2))
           UNION
           SELECT child.id FROM tree_nodes child
             JOIN subtree parent ON child.parent_id = parent.id
            WHERE child.project_id = ?1
         )
         SELECT phase.id
           FROM codex_entry_phases phase
           JOIN codex_entries entry ON entry.id = phase.entry_id
          WHERE entry.project_id = ?1
            AND phase.anchor_node_id IN (SELECT id FROM subtree)
          ORDER BY phase.id",
    )?;
    let ids = stmt
        .query_map(params![project_id, root_ids_json], |row| {
            row.get::<_, String>(0)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    collect_snapshots(conn, ids)
}

/// cascade の後の live の写しと比べて、変わった phase の update の事象を作る。
/// `changed_path` は、変わった項目の JSON pointer（`/detailOverrides`、`/anchorNodeId`）。
pub(crate) fn update_events(
    conn: &Connection,
    before: Vec<PhaseCascadeBefore>,
    changed_path: &str,
) -> anyhow::Result<Vec<NarrativeChangeEventInput>> {
    let mut events = Vec::with_capacity(before.len());
    for PhaseCascadeBefore { phase_id, snapshot } in before {
        let after = collect_phase_snapshot(conn, &phase_id)?;
        let before_digest = narrative_snapshot_digest(&snapshot)?;
        let after_digest = narrative_snapshot_digest(&after)?;
        if before_digest == after_digest {
            continue;
        }
        events.push(NarrativeChangeEventInput {
            object_key: json!({ "kind": "codex-phase", "phaseId": phase_id }),
            change_kind: "metadata".to_string(),
            mutation_kind: "update".to_string(),
            before_version: snapshot.get("version").and_then(Value::as_i64),
            before_digest: Some(before_digest),
            after_version: after.get("version").and_then(Value::as_i64),
            after_digest: Some(after_digest),
            changed_paths: vec![changed_path.to_string()],
            text_impact: None,
            structural_impact: Some(json!({ "changedPaths": [changed_path] })),
        });
    }
    Ok(events)
}
