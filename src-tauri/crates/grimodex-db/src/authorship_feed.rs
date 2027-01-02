use std::collections::{BTreeMap, BTreeSet};

use anyhow::Context;
use rusqlite::Connection;
use serde_json::Value;

use crate::change_events::AppendChangeEvent;
use crate::narrative_extraction::change_feed::{
    append_canonical_and_narrative_change_in_tx, narrative_snapshot_digest,
    previous_event_after_state, scene_text_impact, AppendNarrativeChangeTransactionInput,
    NarrativeChangeCauseKind, NarrativeChangeEventInput, NarrativeChangeOrigin,
};

/// 監査の記録に書く値。呼び手が決める。
pub(crate) struct FeedAudit<'a> {
    pub(crate) domain: &'a str,
    pub(crate) op_type: &'a str,
    pub(crate) payload: &'a str,
    pub(crate) session_id: &'a str,
    pub(crate) timestamp_ms: i64,
}

/// 書き換える保存欄が載る鎖の key。
pub(crate) struct FeedTarget {
    pub(crate) object_key: Value,
    pub(crate) change_kind: &'static str,
    pub(crate) changed_paths: Vec<String>,
}

enum ExclusionReason {
    ChainBroken,
    FileBacked,
    NotTextField,
    UnsupportedNode,
}

struct ProjectedTarget {
    object_key: Value,
    change_kind: &'static str,
    changed_paths: BTreeSet<String>,
    before_head: Option<(Option<i64>, Option<String>)>,
    before_version: Option<i64>,
    before_digest: String,
    before_scene_content: Option<Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FeedHeadState {
    /// 先頭が無い。
    Absent,
    /// 先頭の (版, digest) が今の保存状態と一致する。
    Continuous,
    /// 先頭はあるが一致しない。
    Broken,
}

/// Err の時は、呼び手が必ずその取引を捨てる（読み直しの結果を使わない）。
pub(crate) fn read_feed_head_state(
    conn: &rusqlite::Connection,
    project_id: &str,
    object_key: &serde_json::Value,
) -> anyhow::Result<FeedHeadState> {
    let identity = crate::canonical_feed_snapshots::object_key_identity(object_key)?;
    let Some(head) = previous_event_after_state(conn, project_id, &identity)? else {
        return Ok(FeedHeadState::Absent);
    };
    let snapshot = crate::canonical_feed_snapshots::canonical_snapshot_for_object_key(
        conn, project_id, object_key,
    )?
    .ok_or_else(|| anyhow::anyhow!("feed object has no canonical snapshot"))?;
    let version = snapshot.get("version").and_then(Value::as_i64);
    let digest = narrative_snapshot_digest(&snapshot)?;
    Ok(if feed_head_matches_snapshot(head, version, &digest) {
        FeedHeadState::Continuous
    } else {
        FeedHeadState::Broken
    })
}

fn feed_head_matches_snapshot(
    head: (Option<i64>, Option<String>),
    version: Option<i64>,
    digest: &str,
) -> bool {
    head == (version, Some(digest.to_owned()))
}

fn require_after_snapshot(after: Option<Value>, key: &Value) -> anyhow::Result<Value> {
    after.with_context(|| format!("feed target has no canonical snapshot after write: {key}"))
}

/// Err の時は呼び手が必ず取引を捨てる。
/// 先頭不一致の Err 自体では取引内の書込みは戻らない。
pub(crate) fn write_and_append_feed_updates_in_tx(
    conn: &Connection,
    project_id: &str,
    targets: &[FeedTarget],
    audit: &FeedAudit<'_>,
    write: impl FnOnce(&Connection) -> anyhow::Result<()>,
) -> anyhow::Result<usize> {
    anyhow::ensure!(
        !conn.is_autocommit(),
        "feed update must run inside the caller's transaction"
    );

    let mut grouped = BTreeMap::<String, (Value, &'static str, BTreeSet<String>)>::new();
    for target in targets {
        let identity = crate::canonical_feed_snapshots::object_key_identity(&target.object_key)?;
        match grouped.entry(identity) {
            std::collections::btree_map::Entry::Vacant(entry) => {
                entry.insert((
                    target.object_key.clone(),
                    target.change_kind,
                    target.changed_paths.iter().cloned().collect(),
                ));
            }
            std::collections::btree_map::Entry::Occupied(mut entry) => {
                let (_, change_kind, paths) = entry.get_mut();
                anyhow::ensure!(
                    *change_kind == target.change_kind,
                    "targets for one object identity have conflicting change kinds"
                );
                paths.extend(target.changed_paths.iter().cloned());
            }
        }
    }

    let mut projected = BTreeMap::new();
    for (identity, (object_key, change_kind, changed_paths)) in grouped {
        let before_head = previous_event_after_state(conn, project_id, &identity)?;
        let mut snapshot = crate::canonical_feed_snapshots::canonical_snapshot_for_object_key(
            conn,
            project_id,
            &object_key,
        )?
        .ok_or_else(|| anyhow::anyhow!("feed target has no canonical snapshot"))?;
        let before_version = snapshot.get("version").and_then(Value::as_i64);
        let before_digest = narrative_snapshot_digest(&snapshot)?;
        // 全場面をまとめて処理するため、文字の比較に使う本文だけを移す。
        let is_scene = object_key.get("kind").and_then(Value::as_str) == Some("scene");
        let before_scene_content = is_scene.then(|| snapshot["content"].take());
        projected.insert(
            identity,
            ProjectedTarget {
                object_key,
                change_kind,
                changed_paths,
                before_head,
                before_version,
                before_digest,
                before_scene_content,
            },
        );
    }

    write(conn)?;

    let mut events = Vec::new();
    for target in projected.into_values() {
        let after = crate::canonical_feed_snapshots::canonical_snapshot_for_object_key(
            conn,
            project_id,
            &target.object_key,
        )?;
        let snapshot = require_after_snapshot(after, &target.object_key)?;
        let after_version = snapshot.get("version").and_then(Value::as_i64);
        let after_digest = narrative_snapshot_digest(&snapshot)?;
        if target.before_digest == after_digest {
            continue;
        }
        let Some(head) = target.before_head else {
            continue;
        };
        anyhow::ensure!(
            feed_head_matches_snapshot(head, target.before_version, &target.before_digest),
            "projected change does not continue from the feed head"
        );
        events.push(NarrativeChangeEventInput {
            object_key: target.object_key,
            change_kind: target.change_kind.to_owned(),
            mutation_kind: "update".to_owned(),
            before_version: target.before_version,
            before_digest: Some(target.before_digest),
            after_version,
            after_digest: Some(after_digest),
            changed_paths: target.changed_paths.into_iter().collect(),
            text_impact: match target.before_scene_content {
                Some(content) => {
                    let mut before = serde_json::json!({});
                    before["content"] = content;
                    scene_text_impact(Some(&before), Some(&snapshot))?
                }
                None => None,
            },
            structural_impact: None,
        });
    }

    if events.is_empty() {
        return Ok(0);
    }
    let event_uid = uuid::Uuid::new_v4().to_string();
    let occurred_at = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(audit.timestamp_ms)
        .map(|value| value.to_rfc3339())
        .ok_or_else(|| anyhow::anyhow!("canonical Change Event timestamp is out of range"))?;
    let canonical_event = AppendChangeEvent {
        event_uid: event_uid.clone(),
        scene_id: None,
        domain: audit.domain.to_owned(),
        op_type: audit.op_type.to_owned(),
        entity_type: Some("project".to_owned()),
        entity_id: Some(project_id.to_owned()),
        payload: audit.payload.to_owned(),
        timestamp: audit.timestamp_ms,
    };
    let narrative_input = AppendNarrativeChangeTransactionInput {
        project_id: project_id.to_owned(),
        request_id: event_uid.clone(),
        source_domain: audit.op_type.to_owned(),
        source_change_event_uid: event_uid,
        cause_kind: NarrativeChangeCauseKind::Forward,
        origin: NarrativeChangeOrigin::Migration,
        original_transaction_id: None,
        commit_id: None,
        journal_id: None,
        undo_journal_id: None,
        application_ids: Vec::new(),
        occurred_at,
        events,
    };
    let event_count = narrative_input.events.len();
    append_canonical_and_narrative_change_in_tx(
        conn,
        project_id,
        audit.session_id,
        &canonical_event,
        &narrative_input,
    )
    .context("append projected feed update")?;
    Ok(event_count)
}

mod base_detail;
mod codex_entry;
mod note;
mod phase;
mod scene;
mod snippet;
#[cfg(test)]
mod tests;
