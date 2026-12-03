//! NIR の journal の写しは、通常の書き手が台帳に使う正規の写しと形が違う種類がある
//! （部分の写し、列の差）。そのまま digest にすると、通常の書き込みと NIR の適用・Undo が、
//! 互いに `NARRATIVE_CHANGE_FEED_DISCONTINUITY` で拒否し合う。
//!
//! この module は、対象の種類について、台帳の事象の version と digest だけを、正規の写し
//! （`canonical_feed_snapshots`）から作る。journal の写し（Undo の戻し先）、`changed_paths` などは
//! 変えない。読み取りだけで、台帳に入るのは今までどおり digest と version。
//!
//! - 適用：操作の直前と直後の行。
//! - Undo：before は**適用の取引が記録した after**、after は Undo の後の行。before を Undo の直前の
//!   行にしてはいけない。今の行は台帳の head と常に一致するので、連続性の検査が、適用の後の
//!   書き込み（スナップショットの復元の後の編集など。版だけの守りは衝突しうる）を止められなくなる。
//!
//! これらの種類を含む commit の Redo は、今は事前検査で拒否される。Redo を開ける時は、Redo の
//! 事象もここの正規の状態から作る（journal の写しのままだと、Undo の事象の after につながらない）。

use std::collections::BTreeMap;

use rusqlite::{params, Connection};
use serde_json::Value;

use super::change_feed::{
    events_from_journal_entities, narrative_object_key, narrative_snapshot_digest,
    NarrativeChangeCauseKind, NarrativeChangeEventInput,
};
use super::codex_operations::CommitMap;
use super::detail_operations::{
    load_detail_value_row, parse_detail_value_set_payload, resolve_entry_id,
    OP_KIND_DETAIL_VALUE_SET,
};
use super::plot_thread_operations::{parse_plot_thread_patch_payload, OP_KIND_PLOT_THREAD_PATCH};
use super::temporal_operations::{
    parse_event_metadata_patch_payload, parse_scene_metadata_patch_payload,
    parse_story_order_materialize_payload, OP_KIND_EVENT_METADATA_PATCH,
    OP_KIND_SCENE_METADATA_PATCH, OP_KIND_STORY_ORDER_MATERIALIZE,
};

/// 行の正規の写しの version と digest。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FeedState {
    version: Option<i64>,
    digest: String,
}

/// 1 つの journal の entity の、事象の before と after の状態。`None` の側は journal の値のままにする。
#[derive(Debug, Clone, Default)]
pub(crate) struct FeedTransition {
    pub(crate) before: Option<FeedState>,
    pub(crate) after: Option<FeedState>,
}

/// journal の写しが通常の書き手の正規の写しと形の違う種類。
pub(crate) fn uses_canonical_feed_state(entity_kind: &str) -> bool {
    matches!(
        entity_kind,
        "codex_detail_value"
            | "temporal_scene_chronicle"
            | "temporal_scene_story_order"
            | "temporal_event_chronicle"
            | "plot_thread"
    )
}

/// 対象の種類の行の、今の正規の状態。対象外の種類、または行が無い時は `None`。
pub(crate) fn current_state(
    conn: &Connection,
    project_id: &str,
    entity_kind: &str,
    entity_id: &str,
) -> anyhow::Result<Option<FeedState>> {
    let exists_sql = match entity_kind {
        "codex_detail_value" => {
            "SELECT EXISTS(SELECT 1 FROM codex_detail_values value
               JOIN codex_entries entry ON entry.id = value.entry_id
              WHERE value.id = ?1 AND entry.project_id = ?2)"
        }
        "temporal_scene_chronicle" | "temporal_scene_story_order" => {
            "SELECT EXISTS(SELECT 1 FROM tree_nodes
              WHERE id = ?1 AND project_id = ?2 AND node_type = 'scene')"
        }
        "temporal_event_chronicle" => {
            "SELECT EXISTS(SELECT 1 FROM events WHERE id = ?1 AND project_id = ?2)"
        }
        "plot_thread" => {
            "SELECT EXISTS(SELECT 1 FROM plot_threads WHERE id = ?1 AND project_id = ?2)"
        }
        _ => return Ok(None),
    };
    let exists: bool =
        conn.query_row(exists_sql, params![entity_id, project_id], |row| row.get(0))?;
    if !exists {
        return Ok(None);
    }
    let object_key = narrative_object_key(entity_kind, entity_id);
    let snapshot = crate::canonical_feed_snapshots::canonical_snapshot_for_object_key(
        conn,
        project_id,
        &object_key,
    )?;
    snapshot
        .map(|snapshot| {
            Ok(FeedState {
                // 出来事の正規の写しは、version が `eventData` の中にある。
                version: snapshot
                    .get("version")
                    .or_else(|| snapshot.get("eventData").and_then(|data| data.get("version")))
                    .and_then(Value::as_i64),
                digest: narrative_snapshot_digest(&snapshot)?,
            })
        })
        .transpose()
}

/// NIR の操作が書き換える既存の行の、適用の直前の状態。新しく作る操作と対象外の種類は `None`。
/// 対象を解決できない payload は、ここでは扱わず、操作の適用の側の検査に任せる。
pub(crate) fn state_before_operation(
    conn: &Connection,
    project_id: &str,
    operation_kind: &str,
    payload: &Value,
    commit_map: &CommitMap,
) -> anyhow::Result<Option<FeedState>> {
    let target = match operation_kind {
        OP_KIND_DETAIL_VALUE_SET => {
            let payload = parse_detail_value_set_payload(payload)?;
            let entry_id = resolve_entry_id(&payload, commit_map)?;
            load_detail_value_row(conn, &entry_id, &payload.definition_id)?
                .map(|(value_id, _, _)| ("codex_detail_value", value_id))
        }
        OP_KIND_SCENE_METADATA_PATCH => Some((
            "temporal_scene_chronicle",
            parse_scene_metadata_patch_payload(payload)?.target_id,
        )),
        OP_KIND_EVENT_METADATA_PATCH => Some((
            "temporal_event_chronicle",
            parse_event_metadata_patch_payload(payload)?.target_id,
        )),
        OP_KIND_STORY_ORDER_MATERIALIZE => Some((
            "temporal_scene_story_order",
            parse_story_order_materialize_payload(payload)?.scene_id,
        )),
        OP_KIND_PLOT_THREAD_PATCH => Some((
            "plot_thread",
            parse_plot_thread_patch_payload(payload)?.thread_id,
        )),
        _ => None,
    };
    match target {
        Some((entity_kind, entity_id)) => current_state(conn, project_id, entity_kind, &entity_id),
        None => Ok(None),
    }
}

/// Undo の事象の before：適用の取引 `original_transaction_id` が、同じ物に最後に記録した after。
/// 対象外の種類は `None`。適用の取引に事象が無い物は before も `None` のままにする
/// （journal の値が使われ、台帳の head と合わなければ Undo は拒否される）。
pub(crate) fn transitions_from_applied_states(
    conn: &Connection,
    project_id: &str,
    original_transaction_id: Option<&str>,
    entities: &[Value],
) -> anyhow::Result<Vec<Option<FeedTransition>>> {
    let mut applied = BTreeMap::<String, FeedState>::new();
    if let Some(transaction_id) = original_transaction_id {
        let mut statement = conn.prepare(
            "SELECT object_key_json, after_version, after_digest
               FROM narrative_change_events
              WHERE project_id = ?1 AND transaction_id = ?2
              ORDER BY canonical_sequence, event_ordinal",
        )?;
        let mut rows = statement.query(params![project_id, transaction_id])?;
        while let Some(row) = rows.next()? {
            let object_key: Value = serde_json::from_str(&row.get::<_, String>(0)?)?;
            let identity = crate::canonical_feed_snapshots::object_key_identity(&object_key)?;
            match row.get::<_, Option<String>>(2)? {
                Some(digest) => applied.insert(
                    identity,
                    FeedState {
                        version: row.get(1)?,
                        digest,
                    },
                ),
                None => applied.remove(&identity),
            };
        }
    }
    entities
        .iter()
        .map(|entity| {
            let kind = entity.get("entityKind").and_then(Value::as_str);
            let Some(kind) = kind.filter(|kind| uses_canonical_feed_state(kind)) else {
                return Ok(None);
            };
            let entity_id = entity
                .get("entityId")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow::anyhow!("journal entity has no entityId"))?;
            let identity = crate::canonical_feed_snapshots::object_key_identity(
                &narrative_object_key(kind, entity_id),
            )?;
            Ok(Some(FeedTransition {
                before: applied.get(&identity).cloned(),
                after: None,
            }))
        })
        .collect()
}

/// `events_from_journal_entities` と同じ事象を作り、`transitions` がある entity は version と
/// digest を正規の状態に置き換える。`transitions` は `entities` と同じ並び。
///
/// 同じ物の 2 件目以降の事象は、1 つの transaction の中で直前の事象の after につながるように、
/// before を直前の after にする。
pub(crate) fn events_with_canonical_state(
    entities: &[Value],
    direction: NarrativeChangeCauseKind,
    transitions: &[Option<FeedTransition>],
) -> anyhow::Result<Vec<NarrativeChangeEventInput>> {
    anyhow::ensure!(
        entities.len() == transitions.len(),
        "canonical feed transitions do not match the journal entities"
    );
    let mut last_after = BTreeMap::<String, (Option<i64>, Option<String>)>::new();
    let mut events = Vec::with_capacity(entities.len());
    for (entity, transition) in entities.iter().zip(transitions) {
        for mut event in events_from_journal_entities(std::slice::from_ref(entity), direction)? {
            let identity = crate::canonical_feed_snapshots::object_key_identity(&event.object_key)?;
            if let Some(transition) = transition {
                if event.before_digest.is_some() {
                    if let Some(before) = &transition.before {
                        event.before_version = before.version;
                        event.before_digest = Some(before.digest.clone());
                    }
                    if let Some((version, digest)) = last_after.get(&identity) {
                        event.before_version = *version;
                        event.before_digest = digest.clone();
                    }
                }
                if event.after_digest.is_some() {
                    if let Some(after) = &transition.after {
                        event.after_version = after.version;
                        event.after_digest = Some(after.digest.clone());
                    }
                }
            }
            last_after.insert(identity, (event.after_version, event.after_digest.clone()));
            events.push(event);
        }
    }
    Ok(events)
}
