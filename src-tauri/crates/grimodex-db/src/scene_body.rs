//! Atomic persistence for the Electron scene-body autosave hot path.
//!
//! Renderer-derived document metadata crosses IPC once, then content and every
//! schema-backed sidecar are committed under one `BEGIN IMMEDIATE`.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::time::Duration;

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[path = "note_body_save.rs"]
mod note_body_save;

#[cfg(test)]
#[path = "scene_body/note_save_tests.rs"]
mod note_save_tests;

#[cfg(test)]
#[path = "scene_body/foreshadow_mark_tests.rs"]
mod foreshadow_mark_tests;

#[cfg(test)]
#[path = "scene_body/foreshadow_realign_tests.rs"]
mod foreshadow_realign_tests;

use crate::{
    change_events::AppendChangeEvent,
    foreshadow::{
        finish_foreshadow_child_write, record_manual_foreshadow_fields,
        setup_semantic_key_for_upsert,
    },
    idempotency::{
        insert_idempotent_response, load_idempotent_response, payload_fingerprint,
        IdempotencyRequest,
    },
    narrative_extraction::change_feed::{
        append_canonical_and_narrative_change_in_tx, narrative_snapshot_digest, scene_text_impact,
        AppendNarrativeChangeTransactionInput, NarrativeChangeCauseKind, NarrativeChangeEventInput,
        NarrativeChangeOrigin,
    },
    Database,
};

type PayoffRootState = (Option<String>, Option<i64>, Option<i64>, i64);

const IDEMPOTENCY_DOMAIN: &str = "save_scene_body_bundle";
const PROSE_APPLY_IDEMPOTENCY_DOMAIN: &str = "agent_apply_prose_stage";
const PROSE_REVERT_IDEMPOTENCY_DOMAIN: &str = "agent_revert_prose_stage";
const PROSE_STAGING_DEFERRED: &str = "prose staging entry is deferred";

fn event_timestamp(value: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(value)
        .map(|value| value.timestamp_millis())
        .unwrap_or_else(|_| chrono::Utc::now().timestamp_millis())
}

fn scene_feed_snapshot(
    conn: &rusqlite::Connection,
    project_id: &str,
    scene_id: &str,
) -> anyhow::Result<Value> {
    crate::canonical_feed_snapshots::canonical_scene_snapshot(conn, project_id, scene_id)
}

fn foreshadow_feed_snapshot(
    conn: &rusqlite::Connection,
    project_id: &str,
    foreshadow_id: &str,
) -> anyhow::Result<Option<Value>> {
    let exists = conn
        .query_row(
            "SELECT 1 FROM foreshadows WHERE id = ?1 AND project_id = ?2",
            params![foreshadow_id, project_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()?
        .is_some();
    if !exists {
        return Ok(None);
    }
    crate::canonical_feed_snapshots::canonical_foreshadow_snapshot(conn, project_id, foreshadow_id)
        .map(Some)
}

/// Whether the stored body already carried a payoff mark of this foreshadow.
fn had_payoff_mark(content_json: &str, foreshadow_id: &str) -> bool {
    fn walk(node: &Value, id: &str) -> bool {
        let here = node["marks"].as_array().is_some_and(|marks| {
            marks.iter().any(|mark| {
                mark["type"] == "foreshadowPayoff" && mark["attrs"]["foreshadowId"] == id
            })
        });
        here || node["content"]
            .as_array()
            .is_some_and(|children| children.iter().any(|child| walk(child, id)))
    }
    serde_json::from_str::<Value>(content_json).is_ok_and(|doc| walk(&doc, foreshadow_id))
}

/// The `id_attr` of every mark of one kind that the stored body carries.
fn mark_ids(content_json: &str, mark_type: &str, id_attr: &str) -> HashSet<String> {
    fn walk(node: &Value, mark_type: &str, id_attr: &str, ids: &mut HashSet<String>) {
        for mark in node["marks"].as_array().into_iter().flatten() {
            if mark["type"] == mark_type {
                if let Some(id) = mark["attrs"][id_attr].as_str() {
                    ids.insert(id.to_string());
                }
            }
        }
        for child in node["content"].as_array().into_iter().flatten() {
            walk(child, mark_type, id_attr, ids);
        }
    }
    let mut ids = HashSet::new();
    if let Ok(doc) = serde_json::from_str::<Value>(content_json) {
        walk(&doc, mark_type, id_attr, &mut ids);
    }
    ids
}

fn snapshot_version(snapshot: Option<&Value>) -> Option<i64> {
    snapshot
        .and_then(|value| value.get("version"))
        .and_then(Value::as_i64)
}

fn feed_event(
    object_key: Value,
    change_kind: &str,
    mutation_kind: &str,
    before: Option<&Value>,
    after: Option<&Value>,
    changed_paths: Vec<String>,
) -> anyhow::Result<NarrativeChangeEventInput> {
    Ok(NarrativeChangeEventInput {
        object_key,
        change_kind: change_kind.to_string(),
        mutation_kind: mutation_kind.to_string(),
        before_version: snapshot_version(before),
        before_digest: before.map(narrative_snapshot_digest).transpose()?,
        after_version: snapshot_version(after),
        after_digest: after.map(narrative_snapshot_digest).transpose()?,
        changed_paths: changed_paths.clone(),
        text_impact: scene_text_impact(before, after)?,
        structural_impact: Some(json!({ "changedPaths": changed_paths })),
    })
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneAuthorshipSpanInput {
    pub from_pos: i64,
    pub to_pos: i64,
    pub source: String,
    pub model: Option<String>,
    pub timestamp: Option<String>,
    pub chat_msg_id: Option<String>,
    pub trace_id: Option<String>,
}

pub(crate) enum SceneWrite<'a> {
    Create,
    Restore,
    Edit(&'a str),
}

fn authorship_mark(node: &Value) -> Option<&Value> {
    node["marks"]
        .as_array()?
        .iter()
        .find(|m| m["type"] == "authorship")
}

fn has_authorship(node: &Value) -> bool {
    authorship_mark(node).is_some()
        || node["content"]
            .as_array()
            .is_some_and(|children| children.iter().any(has_authorship))
}

fn scene_doc(content: &str) -> Option<Value> {
    serde_json::from_str::<Value>(content)
        .ok()
        .filter(|doc| doc["type"] == "doc")
}

// ProseMirror の descendants と同じく、doc 自身の開始・終了は数えない。
fn collect_scene_spans(
    node: &Value,
    mut pos: i64,
    now: &str,
    spans: &mut Vec<SceneAuthorshipSpanInput>,
) -> i64 {
    let Some(children) = node["content"].as_array() else {
        return pos;
    };
    for child in children {
        match child["type"].as_str() {
            Some("text") => {
                let from_pos = pos;
                pos += grimodex_core::pm_text::utf16_text_len(
                    child["text"].as_str().unwrap_or_default(),
                );
                if let Some(mark) = authorship_mark(child) {
                    let attrs = &mark["attrs"];
                    spans.push(SceneAuthorshipSpanInput {
                        from_pos,
                        to_pos: pos,
                        source: attrs["source"].as_str().unwrap_or("human").into(),
                        model: attrs["model"].as_str().map(str::to_owned),
                        timestamp: Some(attrs["timestamp"].as_str().unwrap_or(now).into()),
                        chat_msg_id: attrs["chatMessageId"].as_str().map(str::to_owned),
                        trace_id: attrs["traceId"].as_str().map(str::to_owned),
                    });
                }
            }
            Some("hardBreak" | "ruby" | "mention" | "sceneBreak" | "horizontalRule" | "image") => {
                pos += 1
            }
            _ => pos = collect_scene_spans(child, pos + 1, now, spans) + 1,
        }
    }
    pos
}

pub(crate) fn rebuild_scene_authorship_in_tx(
    conn: &rusqlite::Connection,
    node_id: &str,
    content: &str,
    now: &str,
    write: SceneWrite<'_>,
) -> anyhow::Result<()> {
    let doc = scene_doc(content);
    let after_has = doc.as_ref().is_some_and(has_authorship);
    // 改名・本文 patch は前後とも印がないとき、復元は版に印がないときだけ行を残す。
    let keep_rows = match write {
        SceneWrite::Create => false,
        SceneWrite::Restore => !after_has,
        SceneWrite::Edit(before) => {
            !after_has && !scene_doc(before).as_ref().is_some_and(has_authorship)
        }
    };
    if keep_rows {
        return Ok(());
    }
    let mut spans = Vec::new();
    if let Some(doc) = doc {
        collect_scene_spans(&doc, 0, now, &mut spans);
    }
    write_scene_spans(conn, node_id, &spans, !matches!(write, SceneWrite::Create))
}

type MarkSpans = BTreeMap<String, (i64, i64)>;

/// Where the text of each setup (by setup id) and payoff (by foreshadow id) sits.
/// A ruby, a line break or another inline atom is one position, and its marks
/// count as a character's do. A mark split by other formatting counts as one
/// span. Of separate pieces the last one counts, as in an editor save.
fn collect_foreshadow_spans(
    node: &Value,
    mut pos: i64,
    setups: &mut MarkSpans,
    payoffs: &mut MarkSpans,
) -> i64 {
    for child in node["content"].as_array().into_iter().flatten() {
        match child["type"].as_str() {
            Some("text") => {
                let from = pos;
                pos += grimodex_core::pm_text::utf16_text_len(
                    child["text"].as_str().unwrap_or_default(),
                );
                note_foreshadow_marks(child, from, pos, setups, payoffs);
            }
            Some("hardBreak" | "ruby" | "mention" | "sceneBreak" | "horizontalRule" | "image") => {
                note_foreshadow_marks(child, pos, pos + 1, setups, payoffs);
                pos += 1
            }
            _ => pos = collect_foreshadow_spans(child, pos + 1, setups, payoffs) + 1,
        }
    }
    pos
}

/// Records the foreshadow marks of one piece, which spans `from..to`.
fn note_foreshadow_marks(
    node: &Value,
    from: i64,
    to: i64,
    setups: &mut MarkSpans,
    payoffs: &mut MarkSpans,
) {
    for mark in node["marks"].as_array().into_iter().flatten() {
        let (spans, id) = match mark["type"].as_str() {
            Some("foreshadowSetup") => (&mut *setups, &mark["attrs"]["setupId"]),
            Some("foreshadowPayoff") => (&mut *payoffs, &mark["attrs"]["foreshadowId"]),
            _ => continue,
        };
        if let Some(id) = id.as_str() {
            let span = spans.entry(id.to_owned()).or_insert((from, from));
            if span.1 != from {
                span.0 = from;
            }
            span.1 = to;
        }
    }
}

/// Keeps the foreshadow rows of scenes on their marks when a writer other than
/// the editor replaces the body. One version step and one announced change per
/// foreshadow, however many scenes moved.
#[derive(Default)]
pub(crate) struct ForeshadowRealign {
    before: BTreeMap<String, Value>,
}

impl ForeshadowRealign {
    pub(crate) fn scene(
        &mut self,
        conn: &rusqlite::Connection,
        project_id: &str,
        scene_id: &str,
        before: &str,
        after: &str,
        now_ms: i64,
    ) -> anyhow::Result<()> {
        if !before.contains("foreshadow") && !after.contains("foreshadow") {
            return Ok(());
        }
        let (mut setups, mut payoffs) = (MarkSpans::new(), MarkSpans::new());
        match scene_doc(after) {
            Some(doc) => {
                collect_foreshadow_spans(&doc, 0, &mut setups, &mut payoffs);
            }
            // An unreadable body does not say that its marks are gone.
            None if !after.is_empty() => return Ok(()),
            None => {}
        }
        // As in an editor save, a mark that no text or inline atom carries has no position.
        let old_setups = mark_ids(before, "foreshadowSetup", "setupId");
        let old_payoffs = mark_ids(before, "foreshadowPayoff", "foreshadowId");

        let mut statement = conn.prepare(
            "SELECT setup.id, setup.foreshadow_id, setup.semantic_key,
                    setup.from_pos, setup.to_pos, setup.is_orphan
               FROM foreshadow_setups setup
               JOIN foreshadows root ON root.id = setup.foreshadow_id
              WHERE setup.scene_id = ?1 AND root.project_id = ?2
              ORDER BY setup.id",
        )?;
        let rows = statement
            .query_map(params![scene_id, project_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, i64>(5)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(statement);
        for (id, foreshadow_id, key, from, to, is_orphan) in rows {
            if let Some(&(new_from, new_to)) = setups.get(&id) {
                if (from, to, is_orphan) == (new_from, new_to, 0) {
                    continue;
                }
                self.remember(conn, project_id, &foreshadow_id)?;
                let semantic_key = free_setup_key(
                    conn,
                    &id,
                    &foreshadow_id,
                    scene_id,
                    new_from,
                    new_to,
                    Some(&key),
                )?;
                conn.execute(
                    "UPDATE foreshadow_setups
                        SET from_pos = ?1, to_pos = ?2, semantic_key = ?3,
                            is_orphan = 0, updated_at = ?4
                      WHERE id = ?5",
                    params![new_from, new_to, semantic_key, now_ms, id],
                )?;
            } else if is_orphan == 0 && old_setups.contains(&id) {
                self.remember(conn, project_id, &foreshadow_id)?;
                conn.execute(
                    "UPDATE foreshadow_setups SET is_orphan = 1, updated_at = ?1 WHERE id = ?2",
                    params![now_ms, id],
                )?;
            }
        }

        let mut statement = conn.prepare(
            "SELECT id, payoff_from_pos, payoff_to_pos FROM foreshadows
              WHERE payoff_scene_id = ?1 AND project_id = ?2
              ORDER BY id",
        )?;
        let rows = statement
            .query_map(params![scene_id, project_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<i64>>(1)?
                        .zip(row.get::<_, Option<i64>>(2)?),
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(statement);
        for (id, current) in rows {
            let next = match payoffs.get(&id) {
                Some(span) => Some(*span),
                None if old_payoffs.contains(&id) => None,
                None => continue,
            };
            if current == next {
                continue;
            }
            self.remember(conn, project_id, &id)?;
            conn.execute(
                "UPDATE foreshadows SET payoff_from_pos = ?1, payoff_to_pos = ?2 WHERE id = ?3",
                params![next.map(|span| span.0), next.map(|span| span.1), id],
            )?;
            crate::foreshadow::drop_legacy_payoff_row(conn, &id)?;
        }
        Ok(())
    }

    fn remember(
        &mut self,
        conn: &rusqlite::Connection,
        project_id: &str,
        foreshadow_id: &str,
    ) -> anyhow::Result<()> {
        if !self.before.contains_key(foreshadow_id) {
            let snapshot = foreshadow_feed_snapshot(conn, project_id, foreshadow_id)?
                .ok_or_else(|| anyhow::anyhow!("foreshadow '{foreshadow_id}' disappeared"))?;
            self.before.insert(foreshadow_id.to_owned(), snapshot);
        }
        Ok(())
    }

    /// The changes to announce with the body, and the new foreshadow rows.
    pub(crate) fn finish(
        self,
        conn: &rusqlite::Connection,
        project_id: &str,
        now_ms: i64,
    ) -> anyhow::Result<(Vec<NarrativeChangeEventInput>, Vec<Value>)> {
        let mut events = Vec::new();
        let mut rows = Vec::new();
        for (id, before) in self.before {
            rows.push(finish_foreshadow_child_write(
                conn, &id, true, None, now_ms,
            )?);
            let after = foreshadow_feed_snapshot(conn, project_id, &id)?
                .ok_or_else(|| anyhow::anyhow!("foreshadow '{id}' disappeared"))?;
            events.push(feed_event(
                json!({ "kind": "foreshadow", "foreshadowId": id }),
                "association",
                "update",
                Some(&before),
                Some(&after),
                vec!["/payoffs".to_string(), "/setups".to_string()],
            )?);
        }
        Ok((events, rows))
    }
}

/// The semantic key of a setup at a position. Another row can still hold the
/// position (an orphaned setup, or a neighbour that has not moved yet).
fn free_setup_key(
    conn: &rusqlite::Connection,
    setup_id: &str,
    foreshadow_id: &str,
    scene_id: &str,
    from_pos: i64,
    to_pos: i64,
    existing_key: Option<&str>,
) -> anyhow::Result<String> {
    let key = setup_semantic_key_for_upsert(
        setup_id,
        foreshadow_id,
        scene_id,
        from_pos,
        to_pos,
        existing_key,
    );
    let taken: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM foreshadow_setups WHERE semantic_key = ?1 AND id <> ?2)",
        params![key, setup_id],
        |row| row.get(0),
    )?;
    Ok(if taken {
        format!("{key}#dup:{setup_id}")
    } else {
        key
    })
}

fn write_scene_spans(
    conn: &rusqlite::Connection,
    node_id: &str,
    spans: &[SceneAuthorshipSpanInput],
    replace: bool,
) -> anyhow::Result<()> {
    if replace {
        conn.execute("DELETE FROM authorship_spans WHERE node_id = ?1", [node_id])?;
    }
    for span in spans {
        conn.execute(
            "INSERT INTO authorship_spans
                (id, node_id, from_pos, to_pos, source, model, timestamp, chat_msg_id, trace_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                uuid::Uuid::new_v4().to_string(),
                node_id,
                span.from_pos,
                span.to_pos,
                span.source,
                span.model,
                span.timestamp,
                span.chat_msg_id,
                span.trace_id,
            ],
        )?;
    }
    Ok(())
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneForeshadowSetupInput {
    pub id: String,
    pub foreshadow_id: String,
    pub base_version: Option<i64>,
    pub from_pos: i64,
    pub to_pos: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneForeshadowPayoffInput {
    pub foreshadow_id: String,
    pub base_version: Option<i64>,
    pub from_pos: i64,
    pub to_pos: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneAnnotationAnchorInput {
    pub id: String,
    pub range_start: i64,
    pub range_end: i64,
    pub text_snapshot: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneBeatMentionInput {
    pub beat_id: String,
    pub codex_id: String,
    pub role: String,
}

/// Foreshadow marks the author took off in the editor that sends the save: they
/// were on the text it last loaded or saved, and are on none of it now.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemovedForeshadowMarks {
    pub setup_ids: Vec<String>,
    /// Foreshadows whose payoff mark was taken off.
    pub foreshadow_ids: Vec<String>,
}

const MAX_REMOVED_FORESHADOW_MARKS: usize = 10_000;
const MAX_REMOVED_FORESHADOW_ID_LENGTH: usize = 512;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveSceneBodyBundlePayload {
    pub scene_id: String,
    pub project_id: String,
    pub request_id: String,
    pub session_id: String,
    pub event_uid: String,
    pub origin: NarrativeChangeOrigin,
    /// Replayable ProseMirror steps for a headless scene-body mutation. When
    /// present this writer owns the canonical `doc.step` event atomically.
    pub timelapse_steps: Option<Vec<Value>>,
    /// Renderer-recorder evidence that the complete body written by this save
    /// is already represented by durable `doc.step` events. Missing or invalid
    /// evidence falls back to an atomic full-body snapshot.
    #[serde(default)]
    pub timelapse_doc_step_coverage: Option<crate::timelapse::TimelapseDocStepCoverageProof>,
    pub include_sidecars: bool,
    pub base_version: Option<i64>,
    pub updated_at: String,
    pub content_json: String,
    pub char_count: i64,
    pub placed_beat_preview: Option<String>,
    pub unplaced_beats_doc: String,
    pub unplaced_beat_preview: Option<String>,
    pub authorship_spans: Vec<SceneAuthorshipSpanInput>,
    pub foreshadow_setups: Vec<SceneForeshadowSetupInput>,
    pub foreshadow_payoffs: Vec<SceneForeshadowPayoffInput>,
    pub foreshadow_base_versions: HashMap<String, i64>,
    pub annotation_anchors: Vec<SceneAnnotationAnchorInput>,
    pub beat_mentions: Vec<SceneBeatMentionInput>,
    pub beat_pov_overrides: Vec<String>,
    pub doc_content_size: i64,
    /// Absent from saves that do not know what the author removed. Skipped when
    /// absent, so the request fingerprint of those saves stays the same.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removed_foreshadow_marks: Option<RemovedForeshadowMarks>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveSceneBodyBundleResult {
    pub placed_beat_preview: Option<String>,
    pub unplaced_beat_preview: Option<String>,
    pub content_version: i64,
    pub content_updated_at: String,
    /// Authoritative Foreshadow aggregate rows touched or observed by payoff persistence.
    pub foreshadow_rows: Vec<Value>,
    /// Number of SQLite transactions committed by this domain operation.
    pub db_transaction_count: u32,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SceneBodyIdempotencyReceipt {
    foreshadow_ids: Vec<String>,
}

fn foreshadow_rows_by_id(
    conn: &rusqlite::Connection,
    project_id: &str,
    ids: Vec<String>,
) -> anyhow::Result<Vec<Value>> {
    let mut foreshadow_rows = Vec::new();
    for id in ids {
        let rows = Database::execute_with_conn(
            conn,
            "SELECT * FROM foreshadows WHERE id = ? AND project_id = ?",
            &[Value::String(id), Value::String(project_id.to_owned())],
            "get",
        )?;
        foreshadow_rows.extend(rows.into_iter().next().map(Value::Object));
    }
    Ok(foreshadow_rows)
}

/// What the replay record of a body write keeps of its response: the ids of the
/// foreshadow rows, without the author's text in them.
pub(crate) fn foreshadow_receipt(mut response: Value) -> Value {
    if let Some(rows) = response["foreshadowRows"].as_array_mut() {
        for row in rows {
            *row = row["id"].take();
        }
    }
    response
}

/// Puts the current foreshadow rows back into a response kept by
/// [`foreshadow_receipt`]. Older records have none.
pub(crate) fn replay_foreshadow_receipt(
    conn: &rusqlite::Connection,
    project_id: &str,
    mut response: Value,
) -> anyhow::Result<Value> {
    let ids = serde_json::from_value::<Option<_>>(response["foreshadowRows"].take())?;
    response["foreshadowRows"] =
        foreshadow_rows_by_id(conn, project_id, ids.unwrap_or_default())?.into();
    Ok(response)
}

fn replay_scene_body_bundle_result(
    conn: &rusqlite::Connection,
    payload: &SaveSceneBodyBundlePayload,
    receipt: SceneBodyIdempotencyReceipt,
) -> anyhow::Result<SaveSceneBodyBundleResult> {
    let (placed_beat_preview, unplaced_beat_preview, content_version, content_updated_at) = conn
        .query_row(
            "SELECT placed_beat_preview, unplaced_beat_preview, version, updated_at
               FROM tree_nodes
              WHERE id = ?1 AND project_id = ?2 AND node_type IN ('scene', 'note')",
            params![payload.scene_id, payload.project_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )?;
    let foreshadow_rows = foreshadow_rows_by_id(conn, &payload.project_id, receipt.foreshadow_ids)?;
    Ok(SaveSceneBodyBundleResult {
        placed_beat_preview,
        unplaced_beat_preview,
        content_version,
        content_updated_at,
        foreshadow_rows,
        db_transaction_count: 0,
    })
}

fn validate_payload(payload: &SaveSceneBodyBundlePayload) -> anyhow::Result<()> {
    if payload.scene_id.trim().is_empty()
        || payload.project_id.trim().is_empty()
        || payload.request_id.trim().is_empty()
        || payload.session_id.trim().is_empty()
        || payload.event_uid.trim().is_empty()
    {
        anyhow::bail!("sceneId, projectId, requestId, sessionId, and eventUid must not be empty");
    }
    if payload.char_count < 0 || payload.doc_content_size < 0 {
        anyhow::bail!("scene document sizes must be non-negative");
    }
    if payload
        .timelapse_steps
        .as_ref()
        .is_some_and(|steps| steps.is_empty() || steps.iter().any(|step| !step.is_object()))
    {
        anyhow::bail!("timelapseSteps must be a non-empty array of step objects");
    }
    anyhow::ensure!(
        payload.timelapse_steps.is_none() || payload.timelapse_doc_step_coverage.is_none(),
        "timelapseSteps and timelapseDocStepCoverage are mutually exclusive"
    );
    anyhow::ensure!(
        matches!(
            payload.origin,
            NarrativeChangeOrigin::Human | NarrativeChangeOrigin::AiApply
        ),
        "scene body origin must be human or ai-apply"
    );
    if payload.base_version.is_some_and(|version| version < 0) {
        anyhow::bail!("scene base version must be non-negative");
    }
    if payload.updated_at.trim().is_empty()
        || chrono::DateTime::parse_from_rfc3339(&payload.updated_at).is_err()
    {
        anyhow::bail!("scene updatedAt must be a valid RFC3339 timestamp");
    }
    for span in &payload.authorship_spans {
        if span.from_pos < 0
            || span.to_pos < span.from_pos
            || !matches!(span.source.as_str(), "human" | "ai" | "unknown")
        {
            anyhow::bail!("invalid authorship span range");
        }
    }
    for annotation in &payload.annotation_anchors {
        if annotation.id.is_empty()
            || annotation.range_start < 0
            || annotation.range_end < annotation.range_start
        {
            anyhow::bail!("invalid annotation anchor");
        }
    }
    for mention in &payload.beat_mentions {
        if mention.beat_id.is_empty()
            || mention.codex_id.is_empty()
            || !matches!(mention.role.as_str(), "actor" | "target" | "mentioned")
        {
            anyhow::bail!("invalid beat mention");
        }
    }
    if payload
        .beat_pov_overrides
        .iter()
        .any(|codex_id| codex_id.is_empty())
    {
        anyhow::bail!("invalid beat POV override");
    }
    if let Some(removed) = &payload.removed_foreshadow_marks {
        anyhow::ensure!(
            payload.origin == NarrativeChangeOrigin::Human,
            "removedForeshadowMarks is only for the author's own saves"
        );
        for ids in [&removed.setup_ids, &removed.foreshadow_ids] {
            anyhow::ensure!(
                ids.len() <= MAX_REMOVED_FORESHADOW_MARKS
                    && ids.iter().all(|id| {
                        !id.is_empty() && id.chars().count() <= MAX_REMOVED_FORESHADOW_ID_LENGTH
                    }),
                "invalid removedForeshadowMarks"
            );
        }
    }
    Ok(())
}

fn owned_foreshadow_exists(
    conn: &rusqlite::Connection,
    project_id: &str,
    foreshadow_id: &str,
    anchor_kind: &str,
    anchor_id: &str,
) -> anyhow::Result<bool> {
    let owner: Option<String> = conn
        .query_row(
            "SELECT project_id FROM foreshadows WHERE id = ?1",
            [foreshadow_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(owner) = owner else {
        return Ok(false);
    };
    anyhow::ensure!(
        owner == project_id,
        "foreshadow {anchor_kind} '{anchor_id}' is not owned by project '{project_id}'"
    );
    Ok(true)
}

#[derive(Default)]
struct ValidatedForeshadowAnchors<'a> {
    setups: Vec<&'a SceneForeshadowSetupInput>,
    payoffs: Vec<&'a SceneForeshadowPayoffInput>,
}

// A mark of this project's foreshadow never refuses the body save: positions come
// from the document, which the body version check already guards. Marks of
// deleted foreshadows are dropped here; another project's are still rejected.

fn validate_foreshadow_payload<'a>(
    conn: &rusqlite::Connection,
    payload: &'a SaveSceneBodyBundlePayload,
) -> anyhow::Result<ValidatedForeshadowAnchors<'a>> {
    let mut anchors = ValidatedForeshadowAnchors::default();
    for setup in &payload.foreshadow_setups {
        if !owned_foreshadow_exists(
            conn,
            &payload.project_id,
            &setup.foreshadow_id,
            "setup",
            &setup.id,
        )? {
            continue;
        }
        if setup.id.is_empty()
            || setup.foreshadow_id.is_empty()
            || setup.from_pos < 0
            || setup.to_pos < setup.from_pos
            || setup.base_version.is_some_and(|version| version < 0)
        {
            anyhow::bail!("invalid foreshadow setup anchor");
        }
        // As with a payoff below, the last piece of a split mark wins.
        anchors.setups.retain(|earlier| {
            (&earlier.id, &earlier.foreshadow_id) != (&setup.id, &setup.foreshadow_id)
        });
        anchors.setups.push(setup);
    }
    for payoff in &payload.foreshadow_payoffs {
        if !owned_foreshadow_exists(
            conn,
            &payload.project_id,
            &payoff.foreshadow_id,
            "payoff",
            &payoff.foreshadow_id,
        )? {
            continue;
        }
        if payoff.foreshadow_id.is_empty() || payoff.from_pos < 0 || payoff.to_pos < payoff.from_pos
        {
            anyhow::bail!("invalid foreshadow payoff anchor");
        }
        if payoff.base_version.is_some_and(|version| version < 0) {
            anyhow::bail!("foreshadow payoff baseVersion must be non-negative");
        }
        // A split paragraph leaves several ranges of one payoff; the last wins.
        anchors
            .payoffs
            .retain(|earlier| earlier.foreshadow_id != payoff.foreshadow_id);
        anchors.payoffs.push(payoff);
    }
    Ok(anchors)
}

pub fn save_scene_body_bundle(
    db: &Database,
    payload: SaveSceneBodyBundlePayload,
) -> anyhow::Result<SaveSceneBodyBundleResult> {
    write_scene_body_bundle(db, payload, ProseStageStep::None)
}

/// A body proposal (`prose_staging`) applied together with the body it
/// produced: the body bundle and the `accepted` flip commit in one transaction,
/// so a proposal is `accepted` only when its body was written, and a failed
/// write leaves it `proposed`.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApplyProseStagePayload {
    pub staging_id: String,
    /// The body built on top of `baseVersion`, which is required here.
    pub body: SaveSceneBodyBundlePayload,
}

pub fn apply_prose_stage_with_scene_body(
    db: &Database,
    payload: ApplyProseStagePayload,
) -> anyhow::Result<SaveSceneBodyBundleResult> {
    anyhow::ensure!(
        !payload.staging_id.trim().is_empty(),
        "stagingId must not be empty"
    );
    anyhow::ensure!(
        payload.body.base_version.is_some(),
        "applying a body proposal requires a scene baseVersion"
    );
    // `validate_payload` limits the origin to human or ai-apply. The author's
    // apply is `human` (the same Feed class as their own save); the automatic
    // apply is `ai-apply`. The inserted prose keeps its AI authorship either way.
    write_scene_body_bundle(db, payload.body, ProseStageStep::Accept(payload.staging_id))
}

pub fn revert_prose_stage_with_scene_body(
    db: &Database,
    payload: ApplyProseStagePayload,
) -> anyhow::Result<SaveSceneBodyBundleResult> {
    anyhow::ensure!(
        !payload.staging_id.trim().is_empty(),
        "stagingId must not be empty"
    );
    anyhow::ensure!(
        payload.body.base_version.is_some(),
        "reverting a body proposal requires a scene baseVersion"
    );
    anyhow::ensure!(
        payload.body.origin == NarrativeChangeOrigin::Human,
        "prose revert origin must be human"
    );
    write_scene_body_bundle(db, payload.body, ProseStageStep::Revert(payload.staging_id))
}

enum ProseStageStep {
    None,
    Accept(String),
    Revert(String),
}

fn write_scene_body_bundle(
    db: &Database,
    payload: SaveSceneBodyBundlePayload,
    stage_step: ProseStageStep,
) -> anyhow::Result<SaveSceneBodyBundleResult> {
    validate_payload(&payload)?;
    anyhow::ensure!(
        payload.removed_foreshadow_marks.is_none() || matches!(stage_step, ProseStageStep::None),
        "removedForeshadowMarks is only for the author's own saves"
    );
    // A recorder session and caller-proposed canonical event UID are transport
    // metadata, not the durable identity of a domain request. A renderer may
    // restart between an ambiguous commit and its retry; replay the receipt in
    // that case while still binding every domain field and the Feed origin.
    let mut fingerprint_payload = payload.clone();
    fingerprint_payload.session_id.clear();
    fingerprint_payload.event_uid.clear();
    fingerprint_payload.timelapse_doc_step_coverage = None;
    let (domain, conflict_marker, staging_id) = match &stage_step {
        ProseStageStep::Accept(id) => (
            PROSE_APPLY_IDEMPOTENCY_DOMAIN,
            "AGENT_PROSE_APPLY_IDEMPOTENCY_CONFLICT",
            Some(id.as_str()),
        ),
        ProseStageStep::Revert(id) => (
            PROSE_REVERT_IDEMPOTENCY_DOMAIN,
            "AGENT_PROSE_REVERT_IDEMPOTENCY_CONFLICT",
            Some(id.as_str()),
        ),
        ProseStageStep::None => (
            IDEMPOTENCY_DOMAIN,
            "SCENE_BODY_BUNDLE_IDEMPOTENCY_CONFLICT",
            None,
        ),
    };
    let request_hash = match staging_id {
        Some(staging_id) => payload_fingerprint(domain, &(staging_id, &fingerprint_payload))?,
        None => payload_fingerprint(domain, &fingerprint_payload)?,
    };
    let is_revert = matches!(&stage_step, ProseStageStep::Revert(_));
    let idempotency_request = IdempotencyRequest {
        domain,
        request_id: Some(&payload.request_id),
        payload_hash: &request_hash,
        conflict_marker,
    };
    let timestamp = event_timestamp(&payload.updated_at);
    db.with_conn(|conn| {
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> anyhow::Result<SaveSceneBodyBundleResult> {
            let is_note = note_body_save::is_note(conn, &payload.project_id, &payload.scene_id)?;
            if let Some(response) = load_idempotent_response(conn, &idempotency_request)? {
                if is_revert {
                    let mut result: SaveSceneBodyBundleResult = serde_json::from_value(response)?;
                    result.db_transaction_count = 0;
                    return Ok(result);
                }
                return replay_scene_body_bundle_result(
                    conn,
                    &payload,
                    serde_json::from_value(response)?,
                );
            }
            // Before anything is written, and before the version check of the
            // body UPDATE: a proposal someone else finalized must not be told
            // apart as a version conflict (the caller would re-apply it).
            if let ProseStageStep::Accept(staging_id) = &stage_step {
                crate::agent_writes::ensure_prose_stage_proposed_in_tx(
                    conn,
                    &payload.project_id,
                    &payload.scene_id,
                    staging_id,
                )?;
                if payload.origin == NarrativeChangeOrigin::AiApply
                    && conn
                        .prepare(
                            "SELECT 1 FROM project_settings
                             WHERE project_id = ?1 AND key = 'editor.deferredProse.' || ?2",
                        )?
                        .exists(params![payload.project_id, staging_id])?
                {
                    anyhow::bail!("{PROSE_STAGING_DEFERRED}");
                }
                anyhow::ensure!(!is_note, "prose staging can only be applied to scenes");
            } else if let ProseStageStep::Revert(staging_id) = &stage_step {
                crate::agent_writes::ensure_prose_stage_accepted_in_tx(
                    conn,
                    &payload.project_id,
                    &payload.scene_id,
                    staging_id,
                )?;
                anyhow::ensure!(!is_note, "prose staging can only be reverted in scenes");
            }
            let foreshadow_anchors = validate_foreshadow_payload(conn, &payload)?;
            let write_foreshadows = payload.include_sidecars;
            let before_scene = if is_note {
                crate::canonical_feed_snapshots::canonical_tree_node_snapshot(
                    conn,
                    &payload.project_id,
                    &payload.scene_id,
                )?
            } else {
                let before = scene_feed_snapshot(conn, &payload.project_id, &payload.scene_id)?;
                let existing_scene_updated_at = before
                    .get("updatedAt")
                    .and_then(Value::as_str)
                    .unwrap_or(payload.updated_at.as_str());
                crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
                    conn,
                    &payload.project_id,
                    &payload.scene_id,
                    existing_scene_updated_at,
                    crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
                )?;
                before
            };
            let mut before_foreshadows = BTreeMap::new();
            if write_foreshadows {
                // Every root this save may change: the marked ones, those with
                // a row in this scene that may become orphaned, and those whose
                // payoff text position here may be emptied.
                let mut statement = conn.prepare(
                    "SELECT foreshadow_id FROM foreshadow_setups WHERE scene_id = ?1
                     UNION
                     SELECT id FROM foreshadows
                      WHERE payoff_scene_id = ?1 AND payoff_from_pos IS NOT NULL",
                )?;
                let mut roots = statement
                    .query_map(params![payload.scene_id], |row| row.get::<_, String>(0))?
                    .collect::<rusqlite::Result<BTreeSet<_>>>()?;
                drop(statement);
                let setups = foreshadow_anchors.setups.iter();
                roots.extend(setups.map(|setup| setup.foreshadow_id.clone()));
                let payoffs = foreshadow_anchors.payoffs.iter();
                roots.extend(payoffs.map(|payoff| payoff.foreshadow_id.clone()));
                for foreshadow_id in roots {
                    if let Some(snapshot) =
                        foreshadow_feed_snapshot(conn, &payload.project_id, &foreshadow_id)?
                    {
                        before_foreshadows.insert(foreshadow_id, snapshot);
                    }
                }
            }
            let mut changed_roots = BTreeSet::new();
            let mut authoritative_foreshadows = Vec::new();
            // Read before the update: it tells a newly placed payoff mark from
            // one left behind in the stored body.
            let stored_content: Option<String> = conn
                .query_row(
                    "SELECT content FROM tree_nodes WHERE id = ?1 AND project_id = ?2",
                    params![payload.scene_id, payload.project_id],
                    |row| row.get(0),
                )
                .optional()?
                .flatten();
            // 読めない列は本文と一緒に更新しない。旧画面は読込み失敗時にも既定の [] を送る。
            let stored_beats = before_scene["unplacedBeatsDoc"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("missing stored unplaced beats"))?;
            // JSON.stringify がエスケープした単独サロゲートも配列として判定し、値は展開しない。
            let is_array = |doc: &str| -> rusqlite::Result<bool> {
                if doc == "[]" {
                    return Ok(true);
                }
                conn.query_row(
                    "SELECT CASE WHEN instr(?1, char(0)) > 0 OR NOT json_valid(?1) THEN 0
                                 ELSE json_type(?1) = 'array' END",
                    [doc],
                    |row| row.get(0),
                )
            };
            let write_beats = is_array(stored_beats)?;
            anyhow::ensure!(
                payload.unplaced_beats_doc == stored_beats
                    || payload.unplaced_beats_doc == "[]"
                    || (write_beats && is_array(&payload.unplaced_beats_doc)?),
                "scene content conflict: unreadable unplaced beats"
            );
            let update = if write_beats {
                "UPDATE tree_nodes
                    SET content = ?1, unplaced_beats_doc = ?2, char_count = ?3,
                        placed_beat_preview = ?4, unplaced_beat_preview = ?5,
                        version = version + 1, updated_at = ?6
                  WHERE id = ?7 AND project_id = ?8 AND (?9 IS NULL OR version = ?9)
              RETURNING version, updated_at, unplaced_beat_preview"
            } else {
                "UPDATE tree_nodes
                    SET content = ?1, char_count = ?3, placed_beat_preview = ?4,
                        version = version + 1, updated_at = ?6
                  WHERE id = ?7 AND project_id = ?8 AND (?9 IS NULL OR version = ?9)
              RETURNING version, updated_at, unplaced_beat_preview"
            };
            let updated = conn
                .query_row(
                    update,
                    params![
                        payload.content_json,
                        payload.unplaced_beats_doc,
                        payload.char_count,
                        payload.placed_beat_preview,
                        payload.unplaced_beat_preview,
                        payload.updated_at,
                        payload.scene_id,
                        payload.project_id,
                        payload.base_version,
                    ],
                    |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get(2)?)),
                )
                .optional()?
                .ok_or_else(|| {
                    anyhow::anyhow!(
                        "scene content conflict or scene not found in project: {} / {}",
                        payload.project_id,
                        payload.scene_id
                    )
                })?;

            // A renderer-supplied proof or replay-step list is not a sealed
            // Native authority. Until the recorder can pass a capability that
            // Native itself minted and validated, every body bundle takes the
            // conservative full-snapshot path. This also covers arbitrary or
            // mismatched `timelapseSteps`: they remain useful audit metadata,
            // but can never suppress the snapshot that represents the body
            // actually committed by this transaction.
            let append_body_snapshot = true;

            if payload.include_sidecars {
                write_scene_spans(conn, &payload.scene_id, &payload.authorship_spans, true)?;
            }

            if write_foreshadows {
                let now_ms = chrono::Utc::now().timestamp_millis();
                let mut valid_setup_ids = Vec::new();
                let mut kept_setup_ids = Vec::new();
                let mut touched_roots = BTreeSet::new();
                for setup in foreshadow_anchors.setups {
                    let existing: Option<(String, String, String, i64, i64, i64)> = conn
                        .query_row(
                            "SELECT foreshadow_id, scene_id, semantic_key,
                                    from_pos, to_pos, is_orphan
                               FROM foreshadow_setups
                              WHERE id = ?1",
                            params![setup.id],
                            |row| {
                                Ok((
                                    row.get(0)?,
                                    row.get(1)?,
                                    row.get(2)?,
                                    row.get(3)?,
                                    row.get(4)?,
                                    row.get(5)?,
                                ))
                            },
                        )
                        .optional()?;
                    if let Some((existing_foreshadow_id, existing_scene_id, ..)) = existing.as_ref()
                    {
                        if existing_foreshadow_id != &setup.foreshadow_id
                            || existing_scene_id != &payload.scene_id
                        {
                            // Cut, duplicated or split text can carry the mark
                            // of a row that lives elsewhere. Leave the row alone.
                            kept_setup_ids.push(setup.id.as_str());
                            continue;
                        }
                    }
                    let semantic_key = free_setup_key(
                        conn,
                        &setup.id,
                        &setup.foreshadow_id,
                        &payload.scene_id,
                        setup.from_pos,
                        setup.to_pos,
                        existing.as_ref().map(|(_, _, key, ..)| key.as_str()),
                    )?;
                    let changed = existing.as_ref().is_none_or(
                        |(_, _, existing_key, existing_from, existing_to, existing_orphan)| {
                            existing_key != &semantic_key
                                || *existing_from != setup.from_pos
                                || *existing_to != setup.to_pos
                                || *existing_orphan != 0
                        },
                    );
                    if changed {
                        conn.execute(
                            "INSERT INTO foreshadow_setups
                            (id, foreshadow_id, scene_id, from_pos, to_pos, kind,
                             attribution, is_orphan, semantic_key, created_at, updated_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, 'designated_existing',
                                 'human', 0, ?6, ?7, ?7)
                         ON CONFLICT(id) DO UPDATE SET
                            scene_id = excluded.scene_id,
                            from_pos = excluded.from_pos,
                            to_pos = excluded.to_pos,
                            semantic_key = excluded.semantic_key,
                            is_orphan = 0,
                            updated_at = excluded.updated_at",
                            params![
                                setup.id,
                                setup.foreshadow_id,
                                payload.scene_id,
                                setup.from_pos,
                                setup.to_pos,
                                semantic_key,
                                now_ms,
                            ],
                        )?;
                        changed_roots.insert(setup.foreshadow_id.clone());
                    }
                    touched_roots.insert(setup.foreshadow_id.clone());
                    valid_setup_ids.push(setup.id.clone());
                }
                let marked_payoffs: HashSet<String> = foreshadow_anchors
                    .payoffs
                    .iter()
                    .map(|payoff| payoff.foreshadow_id.clone())
                    .collect();
                for payoff in foreshadow_anchors.payoffs {
                    let current: Option<PayoffRootState> = conn
                        .query_row(
                            "SELECT payoff_scene_id, payoff_from_pos, payoff_to_pos, version
                           FROM foreshadows
                          WHERE id = ?1 AND project_id = ?2",
                            params![payoff.foreshadow_id, payload.project_id],
                            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                        )
                        .optional()?;
                    let Some((current_scene_id, current_from, current_to, current_version)) =
                        current
                    else {
                        anyhow::bail!(
                            "foreshadow payoff '{}' is not owned by project '{}'",
                            payoff.foreshadow_id,
                            payload.project_id
                        );
                    };
                    let unchanged = current_scene_id.as_deref() == Some(payload.scene_id.as_str())
                        && current_from == Some(payoff.from_pos)
                        && current_to == Some(payoff.to_pos);
                    if !unchanged {
                        // A mark token is consulted in one case: the payoff does
                        // not sit in this scene (released, or moved elsewhere)
                        // and the mark was already in the stored body, so it is
                        // left over from before. A newly placed mark and a mark
                        // saved by earlier releases attach without a token check.
                        let attaching =
                            current_scene_id.as_deref() != Some(payload.scene_id.as_str());
                        if attaching
                            && payoff
                                .base_version
                                .is_some_and(|version| version != current_version)
                            && stored_content.as_deref().is_some_and(|content| {
                                had_payoff_mark(content, &payoff.foreshadow_id)
                            })
                        {
                            continue;
                        }
                        let affected = conn.execute(
                            "UPDATE foreshadows
                            SET payoff_scene_id = ?1,
                                payoff_from_pos = ?2,
                                payoff_to_pos = ?3,
                                updated_at = updated_at
                          WHERE id = ?4 AND project_id = ?5 AND version = ?6",
                            params![
                                payload.scene_id,
                                payoff.from_pos,
                                payoff.to_pos,
                                payoff.foreshadow_id,
                                payload.project_id,
                                current_version,
                            ],
                        )?;
                        anyhow::ensure!(
                            affected == 1,
                            "FORESHADOW_VERSION_MISMATCH: payoff '{}' expected version {}",
                            payoff.foreshadow_id,
                            current_version
                        );
                        crate::foreshadow::drop_legacy_payoff_row(conn, &payoff.foreshadow_id)?;
                        changed_roots.insert(payoff.foreshadow_id.clone());
                    }
                    touched_roots.insert(payoff.foreshadow_id.clone());
                }
                // The payoff mark left the body: keep where the payoff lives and
                // empty only its text position, so a reopened scene does not put
                // the mark on whatever text now sits at the old range.
                let removed_marks = payload.removed_foreshadow_marks.as_ref();
                let mut removed_payoffs = stored_content
                    .as_deref()
                    .map(|content| mark_ids(content, "foreshadowPayoff", "foreshadowId"))
                    .unwrap_or_default();
                if let Some(removed) = removed_marks {
                    removed_payoffs.extend(removed.foreshadow_ids.iter().cloned());
                }
                for foreshadow_id in removed_payoffs {
                    if marked_payoffs.contains(&foreshadow_id) {
                        continue;
                    }
                    let cleared = conn.execute(
                        "UPDATE foreshadows
                            SET payoff_from_pos = NULL,
                                payoff_to_pos = NULL,
                                updated_at = updated_at
                          WHERE id = ?1 AND project_id = ?2 AND payoff_scene_id = ?3
                            AND payoff_from_pos IS NOT NULL",
                        params![foreshadow_id, payload.project_id, payload.scene_id],
                    )?;
                    if cleared == 1 {
                        crate::foreshadow::drop_legacy_payoff_row(conn, &foreshadow_id)?;
                        changed_roots.insert(foreshadow_id.clone());
                        touched_roots.insert(foreshadow_id);
                    }
                }
                // A body that has text but no setup mark at all may never have
                // received its marks, so it only speaks for the setups whose mark
                // the stored body carried: this save removed those. An editor that
                // lists what it removed speaks for those too, and never for a
                // setup whose mark it did not show. Ids of other scenes match no
                // row below.
                let speaks_for_all = payload.doc_content_size <= 2
                    || (removed_marks.is_none() && !valid_setup_ids.is_empty());
                let mut removed_setups = stored_content
                    .as_deref()
                    .filter(|content| !speaks_for_all && content.contains("foreshadowSetup"))
                    .map(|content| mark_ids(content, "foreshadowSetup", "setupId"))
                    .unwrap_or_default();
                if let Some(removed) = removed_marks {
                    removed_setups.extend(removed.setup_ids.iter().cloned());
                }
                if speaks_for_all || !removed_setups.is_empty() {
                    let valid: HashSet<&str> = valid_setup_ids
                        .iter()
                        .map(String::as_str)
                        .chain(kept_setup_ids.iter().copied())
                        .collect();
                    let mut statement = conn.prepare(
                        "SELECT id, foreshadow_id, is_orphan
                           FROM foreshadow_setups WHERE scene_id = ?1",
                    )?;
                    let existing = statement
                        .query_map(params![payload.scene_id], |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, String>(1)?,
                                row.get::<_, i64>(2)?,
                            ))
                        })?
                        .collect::<rusqlite::Result<Vec<_>>>()?;
                    drop(statement);
                    for (id, foreshadow_id, is_orphan) in existing {
                        if !valid.contains(id.as_str())
                            && is_orphan != 1
                            && (speaks_for_all || removed_setups.contains(&id))
                        {
                            let changed = conn.execute(
                                "UPDATE foreshadow_setups
                                    SET is_orphan = 1, updated_at = ?1
                                  WHERE id = ?2 AND is_orphan IS NOT 1",
                                params![now_ms, id],
                            )? == 1;
                            if changed {
                                changed_roots.insert(foreshadow_id.clone());
                                touched_roots.insert(foreshadow_id);
                            }
                        }
                    }
                }

                for foreshadow_id in touched_roots {
                    authoritative_foreshadows.push(finish_foreshadow_child_write(
                        conn,
                        &foreshadow_id,
                        changed_roots.contains(&foreshadow_id),
                        None,
                        now_ms,
                    )?);
                    if changed_roots.contains(&foreshadow_id) {
                        let project_id: String = conn.query_row(
                            "SELECT project_id FROM foreshadows WHERE id = ?1",
                            params![foreshadow_id],
                            |row| row.get(0),
                        )?;
                        record_manual_foreshadow_fields(
                            conn,
                            &project_id,
                            &foreshadow_id,
                            &["/setups", "/payoffs"],
                            now_ms,
                        )?;
                    }
                }
            }

            if payload.include_sidecars {
                for annotation in &payload.annotation_anchors {
                    conn.execute(
                        "UPDATE post_effect_annotations
                            SET range_start = ?1,
                                range_end = ?2,
                                text_snapshot = ?3,
                                updated_at = datetime('now')
                          WHERE id = ?4 AND project_id = ?5 AND scene_id = ?6",
                        params![
                            annotation.range_start,
                            annotation.range_end,
                            annotation.text_snapshot,
                            annotation.id,
                            payload.project_id,
                            payload.scene_id,
                        ],
                    )?;
                }

                let mut wanted_mentions = HashSet::new();
                for mention in &payload.beat_mentions {
                    let exists: bool = conn.query_row(
                        "SELECT EXISTS(
                            SELECT 1 FROM codex_entries
                             WHERE id = ?1 AND project_id = ?2
                        )",
                        params![mention.codex_id, payload.project_id],
                        |row| row.get(0),
                    )?;
                    if !exists {
                        continue;
                    }
                    conn.execute(
                        "INSERT INTO scene_codex_mentions
                            (scene_id, codex_entry_id, source, role)
                         VALUES (?1, ?2, 'beat', ?3)
                         ON CONFLICT(scene_id, codex_entry_id, source)
                         DO UPDATE SET role = excluded.role",
                        params![payload.scene_id, mention.codex_id, mention.role],
                    )?;
                    wanted_mentions.insert(mention.codex_id.as_str());
                }
                let mut statement = conn.prepare(
                    "SELECT codex_entry_id FROM scene_codex_mentions
                      WHERE scene_id = ?1 AND source = 'beat'",
                )?;
                let existing = statement
                    .query_map(params![payload.scene_id], |row| row.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                drop(statement);
                for codex_id in existing {
                    if !wanted_mentions.contains(codex_id.as_str()) {
                        conn.execute(
                            "DELETE FROM scene_codex_mentions
                              WHERE scene_id = ?1
                                AND codex_entry_id = ?2
                                AND source = 'beat'",
                            params![payload.scene_id, codex_id],
                        )?;
                    }
                }

                let mut wanted_povs = HashSet::new();
                for codex_id in &payload.beat_pov_overrides {
                    let exists: bool = conn.query_row(
                        "SELECT EXISTS(
                            SELECT 1 FROM codex_entries
                             WHERE id = ?1 AND project_id = ?2
                        )",
                        params![codex_id, payload.project_id],
                        |row| row.get(0),
                    )?;
                    if !exists {
                        continue;
                    }
                    conn.execute(
                        "INSERT OR IGNORE INTO scene_beat_pov_cache
                            (scene_id, pov_character_id)
                         VALUES (?1, ?2)",
                        params![payload.scene_id, codex_id],
                    )?;
                    wanted_povs.insert(codex_id.as_str());
                }
                let mut statement = conn.prepare(
                    "SELECT pov_character_id FROM scene_beat_pov_cache
                      WHERE scene_id = ?1",
                )?;
                let existing = statement
                    .query_map(params![payload.scene_id], |row| row.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                drop(statement);
                for codex_id in existing {
                    if !wanted_povs.contains(codex_id.as_str()) {
                        conn.execute(
                            "DELETE FROM scene_beat_pov_cache
                              WHERE scene_id = ?1 AND pov_character_id = ?2",
                            params![payload.scene_id, codex_id],
                        )?;
                    }
                }
            }

            if !is_note {
                let mut fields = vec![
                    "/content",
                    "/authorshipSpans",
                    "/foreshadowSetups",
                    "/foreshadowPayoffs",
                    "/beatMentions",
                    "/beatPovOverrides",
                ];
                if write_beats {
                    fields.push("/unplacedBeatsDoc");
                }
                crate::narrative_extraction::record_human_field_write(
                    conn,
                    &payload.project_id,
                    "scene",
                    &payload.scene_id,
                    &fields,
                    &updated.1,
                )?;
                let source_key = format!("project:scene:{}", payload.scene_id);
                let source_token = format!("v{}@{}", updated.0, updated.1);
                // The Scene's Scope generation (binding version/token) is not
                // advanced by a body save: the body Source token `v{version}@{updated_at}`
                // above and the feed `scene` event below carry the change (X1-2).
                crate::narrative_extraction::propagate_source_change_freshness_in_tx(
                    conn,
                    &payload.project_id,
                    "scene-body",
                    &source_key,
                    Some(&source_token),
                    &updated.1,
                    "scene-body-writer",
                )?;
            }

            let after_scene = if is_note {
                crate::canonical_feed_snapshots::canonical_tree_node_snapshot(
                    conn,
                    &payload.project_id,
                    &payload.scene_id,
                )?
            } else {
                scene_feed_snapshot(conn, &payload.project_id, &payload.scene_id)?
            };
            let mut scene_paths = vec![
                "/charCount".to_string(),
                "/content".to_string(),
                "/placedBeatPreview".to_string(),
            ];
            if write_beats {
                scene_paths.push("/unplacedBeatPreview".to_string());
                scene_paths.push("/unplacedBeatsDoc".to_string());
            }
            if payload.include_sidecars {
                scene_paths.extend(
                    [
                        "/authorshipSpans",
                        "/beatMentions",
                        "/beatPovOverrides",
                        "/foreshadowPayoffs",
                        "/foreshadowSetups",
                    ]
                    .into_iter()
                    .map(str::to_string),
                );
                scene_paths.sort();
            }
            let mut narrative_events = vec![if is_note {
                note_body_save::body_feed_event(
                    &payload.scene_id,
                    &before_scene,
                    &after_scene,
                    scene_paths,
                )?
            } else {
                feed_event(
                    json!({ "kind": "scene", "sceneId": payload.scene_id }),
                    "content",
                    "update",
                    Some(&before_scene),
                    Some(&after_scene),
                    scene_paths,
                )?
            }];
            for foreshadow_id in &changed_roots {
                let after = foreshadow_feed_snapshot(conn, &payload.project_id, foreshadow_id)?
                    .ok_or_else(|| {
                        anyhow::anyhow!(
                            "changed foreshadow '{}' left the active project",
                            foreshadow_id
                        )
                    })?;
                narrative_events.push(feed_event(
                    json!({ "kind": "foreshadow", "foreshadowId": foreshadow_id }),
                    "association",
                    "update",
                    before_foreshadows.get(foreshadow_id),
                    Some(&after),
                    vec!["/payoffs".to_string(), "/setups".to_string()],
                )?);
            }
            let (canonical_op_type, canonical_payload) = match &payload.timelapse_steps {
                Some(steps) => ("doc.step", json!({ "steps": steps })),
                None => (
                    "scene-body.save",
                    json!({
                        "sceneId": payload.scene_id,
                        "foreshadowRootIds": changed_roots,
                    }),
                ),
            };
            let append = append_canonical_and_narrative_change_in_tx(
                conn,
                &payload.project_id,
                &payload.session_id,
                &AppendChangeEvent {
                    event_uid: payload.event_uid.clone(),
                    scene_id: Some(payload.scene_id.clone()),
                    domain: "editor".to_string(),
                    op_type: canonical_op_type.to_string(),
                    entity_type: Some("scene".to_string()),
                    entity_id: Some(payload.scene_id.clone()),
                    payload: canonical_payload.to_string(),
                    timestamp,
                },
                &AppendNarrativeChangeTransactionInput {
                    project_id: payload.project_id.clone(),
                    // The Feed's source domain is the shared body event operation.
                    request_id: if is_revert {
                        format!("{domain}:{}", payload.request_id)
                    } else {
                        payload.request_id.clone()
                    },
                    source_domain: canonical_op_type.to_string(),
                    source_change_event_uid: payload.event_uid.clone(),
                    cause_kind: NarrativeChangeCauseKind::Forward,
                    origin: payload.origin,
                    original_transaction_id: None,
                    commit_id: None,
                    journal_id: None,
                    undo_journal_id: None,
                    application_ids: Vec::new(),
                    occurred_at: updated.1.clone(),
                    events: narrative_events,
                },
            )?;
            if !is_note && append_body_snapshot {
                crate::timelapse::append_timelapse_body_snapshots_in_tx(
                    conn,
                    &payload.project_id,
                    append.canonical.tail_sequence,
                    timestamp,
                    &[crate::timelapse::TimelapseBodySnapshotTarget::scene(
                        payload.scene_id.clone(),
                    )],
                )?;
            }

            if let ProseStageStep::Accept(staging_id) = &stage_step {
                crate::agent_writes::accept_prose_stage_in_tx(
                    conn,
                    &payload.project_id,
                    &payload.session_id,
                    &payload.scene_id,
                    staging_id,
                    &format!("{}:prose.accept", payload.event_uid),
                )?;
                crate::session_work::record_prose_outcome_in_tx(
                    conn,
                    &payload.project_id,
                    staging_id,
                    crate::session_work::LinkOutcome::Applied,
                )?;
            } else if let ProseStageStep::Revert(staging_id) = &stage_step {
                crate::agent_writes::revert_prose_stage_in_tx(
                    conn,
                    &payload.project_id,
                    &payload.session_id,
                    &payload.scene_id,
                    staging_id,
                    &format!("{}:prose.revert", payload.event_uid),
                )?;
                crate::session_work::record_prose_outcome_in_tx(
                    conn,
                    &payload.project_id,
                    staging_id,
                    crate::session_work::LinkOutcome::Reverted,
                )?;
            }

            let response = SaveSceneBodyBundleResult {
                placed_beat_preview: payload.placed_beat_preview.clone(),
                unplaced_beat_preview: updated.2,
                content_version: updated.0,
                content_updated_at: updated.1,
                foreshadow_rows: authoritative_foreshadows,
                db_transaction_count: 1,
            };
            insert_idempotent_response(
                conn,
                &idempotency_request,
                &payload.project_id,
                &if is_revert {
                    serde_json::to_value(&response)?
                } else {
                    serde_json::to_value(SceneBodyIdempotencyReceipt {
                        foreshadow_ids: response
                            .foreshadow_rows
                            .iter()
                            .filter_map(|row| {
                                row.get("id").and_then(Value::as_str).map(str::to_string)
                            })
                            .collect(),
                    })?
                },
            )?;
            Ok(response)
        })();

        match result {
            Ok(value) => {
                if let Err(error) = conn.execute_batch("COMMIT") {
                    let _ = conn.execute_batch("ROLLBACK");
                    return Err(error.into());
                }
                Ok(value)
            }
            Err(error) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn scene_authorship_uses_text_positions_and_write_time() -> anyhow::Result<()> {
        let marked = json!({"type":"text", "text":"🙂e\u{301}", "marks":[
            {"type":"bold"}, {"type":"authorship", "attrs":{"source":"ai", "model":"m",
             "chatMessageId":"chat", "traceId":"trace"}}
        ]});
        let doc = json!({"type":"doc", "content":[
            {"type":"paragraph", "content":[{"type":"ruby"}, {"type":"mention"},
                {"type":"hardBreak"}, marked]},
            {"type":"paragraph"},
            {"type":"bulletList", "content":[{"type":"listItem", "content":[
                {"type":"paragraph", "content":[marked]}]}]},
            {"type":"blockquote", "content":[{"type":"paragraph", "content":[marked]}]}
        ]})
        .to_string();
        let db = test_db();
        db.with_conn(|conn| {
            rebuild_scene_authorship_in_tx(conn, "s1", &doc, "now", SceneWrite::Restore)?;
            let mut stmt = conn.prepare(
                "SELECT from_pos, to_pos FROM authorship_spans WHERE node_id = 's1'
                 AND source = 'ai' AND model = 'm' AND chat_msg_id = 'chat'
                 AND trace_id = 'trace' AND timestamp = 'now' ORDER BY from_pos",
            )?;
            let ranges = stmt
                .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(ranges, [(4, 8), (14, 18), (23, 27)]);
            for body in ["{", r#"{"type":"paragraph"}"#] {
                rebuild_scene_authorship_in_tx(conn, "s1", &doc, "now", SceneWrite::Restore)?;
                rebuild_scene_authorship_in_tx(conn, "s1", body, "now", SceneWrite::Edit(&doc))?;
                assert_eq!(
                    conn.query_row(
                        "SELECT COUNT(*) FROM authorship_spans WHERE node_id = 's1'",
                        [],
                        |r| r.get::<_, i64>(0),
                    )?,
                    0
                );
            }
            Ok(())
        })
    }

    fn scene_authorship_rows(
        conn: &rusqlite::Connection,
    ) -> anyhow::Result<Vec<(String, i64, i64, String)>> {
        let mut stmt = conn.prepare(
            "SELECT id, from_pos, to_pos, source FROM authorship_spans
             WHERE node_id = 's1' ORDER BY id",
        )?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    #[test]
    fn scene_authorship_edit_from_unreadable_body_keeps_rows_when_result_is_unmarked(
    ) -> anyhow::Result<()> {
        let marked = json!({"type":"doc", "content":[{"type":"paragraph", "content":[
            {"type":"text", "text":"甲", "marks":[
                {"type":"authorship", "attrs":{"source":"ai", "model":"m"}}
            ]}
        ]}]})
        .to_string();
        let unmarked = json!({"type":"doc", "content":[{"type":"paragraph", "content":[
            {"type":"text", "text":"甲乙"}
        ]}]})
        .to_string();
        let db = test_db();
        db.with_conn(|conn| {
            rebuild_scene_authorship_in_tx(conn, "s1", &marked, "now", SceneWrite::Restore)?;
            let before = scene_authorship_rows(conn)?;
            assert_eq!(before.len(), 1);
            // 編集の前の本文は doc として読めない。後の本文に印が無いので、行は残る。
            rebuild_scene_authorship_in_tx(
                conn,
                "s1",
                &unmarked,
                "later",
                SceneWrite::Edit("読めない本文"),
            )?;
            assert_eq!(scene_authorship_rows(conn)?, before);
            Ok(())
        })
    }

    pub(super) fn test_db() -> Database {
        let db = crate::test_support::current_schema_memory().expect("current schema fixture");
        db.execute(
            "INSERT INTO projects (id, title) VALUES (?, 'Project')",
            &[Value::String("p1".into())],
            "run",
        )
        .expect("insert project");
        db.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, content)
             VALUES (?, ?, 'scene', 'Scene', ?)",
            &[
                Value::String("s1".into()),
                Value::String("p1".into()),
                Value::String("{\"old\":true}".into()),
            ],
            "run",
        )
        .expect("insert scene");
        db.with_conn(|conn| {
            crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
                conn,
                "p1",
                "s1",
                "fixture",
                crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
            )
        })
        .expect("seed scene scope binding");
        db.execute(
            "INSERT INTO codex_entries (id, project_id, type, name)
             VALUES ('c1', 'p1', 'character', 'Character'),
                    ('c2', 'p1', 'character', 'Stale Character')",
            &[],
            "run",
        )
        .expect("insert codex");
        db.execute(
            "INSERT INTO foreshadows
                (id, project_id, title, payoff_confirmed, abandoned, secret, created_at, updated_at)
             VALUES ('f1', 'p1', 'Setup', 0, 0, 0, 1, 1),
                    ('f2', 'p1', 'Payoff', 0, 0, 0, 1, 1)",
            &[],
            "run",
        )
        .expect("insert foreshadows");
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO authorship_spans
                (id, node_id, from_pos, to_pos, source)
             VALUES ('old-span', 's1', 0, 1, 'unknown');
             INSERT INTO foreshadow_setups
                (id, foreshadow_id, scene_id, from_pos, to_pos, kind,
                 attribution, is_orphan, semantic_key, created_at, updated_at)
             VALUES ('setup-stale', 'f1', 's1', 0, 1, 'designated_existing',
                     'human', 0, 'f1|s1|0|1', 1, 1);
             INSERT INTO post_effect_annotations
                (id, project_id, scene_id, range_start, range_end, text_snapshot,
                 category, content)
             VALUES ('a1', 'p1', 's1', 0, 1, 'old', 'review', 'Review');
             INSERT INTO scene_codex_mentions
                (scene_id, codex_entry_id, source, role)
             VALUES ('s1', 'c2', 'beat', 'target');
             INSERT INTO scene_beat_pov_cache (scene_id, pov_character_id)
             VALUES ('s1', 'c2');",
            )?;
            Ok(())
        })
        .expect("seed stale sidecars");
        db
    }

    pub(super) fn payload() -> SaveSceneBodyBundlePayload {
        let request_id = uuid::Uuid::new_v4().to_string();
        SaveSceneBodyBundlePayload {
            scene_id: "s1".into(),
            project_id: "p1".into(),
            event_uid: request_id.clone(),
            request_id,
            session_id: "scene-test-session".into(),
            origin: NarrativeChangeOrigin::Human,
            timelapse_steps: None,
            timelapse_doc_step_coverage: None,
            include_sidecars: true,
            base_version: None,
            updated_at: "2026-07-28T00:00:00.000Z".into(),
            content_json: "{\"type\":\"doc\"}".into(),
            char_count: 12,
            placed_beat_preview: Some("[\"beat\"]".into()),
            unplaced_beats_doc: "[]".into(),
            unplaced_beat_preview: None,
            authorship_spans: vec![SceneAuthorshipSpanInput {
                from_pos: 1,
                to_pos: 4,
                source: "human".into(),
                model: None,
                timestamp: None,
                chat_msg_id: None,
                trace_id: None,
            }],
            foreshadow_setups: vec![SceneForeshadowSetupInput {
                id: "setup-current".into(),
                foreshadow_id: "f1".into(),
                base_version: Some(0),
                from_pos: 2,
                to_pos: 5,
            }],
            foreshadow_payoffs: vec![SceneForeshadowPayoffInput {
                foreshadow_id: "f2".into(),
                base_version: Some(0),
                from_pos: 6,
                to_pos: 9,
            }],
            foreshadow_base_versions: HashMap::from([("f1".into(), 0), ("f2".into(), 0)]),
            annotation_anchors: vec![SceneAnnotationAnchorInput {
                id: "a1".into(),
                range_start: 3,
                range_end: 8,
                text_snapshot: "updated".into(),
            }],
            beat_mentions: vec![SceneBeatMentionInput {
                beat_id: "b1".into(),
                codex_id: "c1".into(),
                role: "actor".into(),
            }],
            beat_pov_overrides: vec!["c1".into()],
            removed_foreshadow_marks: None,
            doc_content_size: 20,
        }
    }

    #[test]
    fn saves_content_and_sidecars_in_one_bundle() {
        let db = test_db();
        let mut input = payload();
        input.foreshadow_setups.push(SceneForeshadowSetupInput {
            id: "deleted-setup".into(),
            foreshadow_id: "deleted-root".into(),
            base_version: Some(0),
            from_pos: 10,
            to_pos: 12,
        });
        let result = save_scene_body_bundle(&db, input).expect("save mixed bundle");
        assert_eq!(result.content_version, 1);
        assert_eq!(result.placed_beat_preview.as_deref(), Some("[\"beat\"]"));
        assert_eq!(result.db_transaction_count, 1);
        assert_eq!(result.foreshadow_rows.len(), 2);
        assert!(result.foreshadow_rows.iter().all(|row| row["version"] == 1));

        let rows = db
            .execute(
                "SELECT content, char_count, version FROM tree_nodes WHERE id = ?",
                &[Value::String("s1".into())],
                "get",
            )
            .expect("load scene");
        assert_eq!(rows[0]["content"], "{\"type\":\"doc\"}");
        assert_eq!(rows[0]["char_count"], 12);
        assert_eq!(rows[0]["version"], 1);

        let span_count = db
            .execute(
                "SELECT count(*) AS count FROM authorship_spans WHERE node_id = ?",
                &[Value::String("s1".into())],
                "get",
            )
            .expect("load spans");
        assert_eq!(span_count[0]["count"], 1);
        let mention_count = db
            .execute(
                "SELECT count(*) AS count FROM scene_codex_mentions WHERE scene_id = ?",
                &[Value::String("s1".into())],
                "get",
            )
            .expect("load mentions");
        assert_eq!(mention_count[0]["count"], 1);

        let current_setup = db
            .execute(
                "SELECT from_pos, to_pos, is_orphan
                   FROM foreshadow_setups WHERE id = 'setup-current'",
                &[],
                "get",
            )
            .expect("load current setup");
        assert_eq!(current_setup[0]["from_pos"], 2);
        assert_eq!(current_setup[0]["to_pos"], 5);
        assert_eq!(current_setup[0]["is_orphan"], 0);
        let stale_setup = db
            .execute(
                "SELECT is_orphan FROM foreshadow_setups WHERE id = 'setup-stale'",
                &[],
                "get",
            )
            .expect("load stale setup");
        assert_eq!(stale_setup[0]["is_orphan"], 1);

        let payoff = db
            .execute(
                "SELECT payoff_scene_id, payoff_from_pos, payoff_to_pos, version
                   FROM foreshadows WHERE id = 'f2'",
                &[],
                "get",
            )
            .expect("load payoff");
        assert_eq!(payoff[0]["payoff_scene_id"], "s1");
        assert_eq!(payoff[0]["payoff_from_pos"], 6);
        assert_eq!(payoff[0]["payoff_to_pos"], 9);
        assert_eq!(payoff[0]["version"], 1);

        let annotation = db
            .execute(
                "SELECT range_start, range_end, text_snapshot
                   FROM post_effect_annotations WHERE id = 'a1'",
                &[],
                "get",
            )
            .expect("load annotation");
        assert_eq!(annotation[0]["range_start"], 3);
        assert_eq!(annotation[0]["range_end"], 8);
        assert_eq!(annotation[0]["text_snapshot"], "updated");

        let mentions = db
            .execute(
                "SELECT codex_entry_id, role FROM scene_codex_mentions
                  WHERE scene_id = 's1' AND source = 'beat'",
                &[],
                "all",
            )
            .expect("load mentions");
        assert_eq!(mentions.len(), 1);
        assert_eq!(mentions[0]["codex_entry_id"], "c1");
        assert_eq!(mentions[0]["role"], "actor");
        let povs = db
            .execute(
                "SELECT pov_character_id FROM scene_beat_pov_cache WHERE scene_id = 's1'",
                &[],
                "all",
            )
            .expect("load POV cache");
        assert_eq!(povs.len(), 1);
        assert_eq!(povs[0]["pov_character_id"], "c1");
    }

    #[test]
    fn scene_bundle_appends_scene_then_changed_foreshadow_roots() {
        let db = test_db();
        let mut input = payload();
        input.request_id = "scene-save-request".to_string();
        input.event_uid = "scene-save-event".to_string();
        input.session_id = "scene-save-session".to_string();

        save_scene_body_bundle(&db, input).expect("save tracked scene bundle");

        db.with_conn(|conn| {
            let transaction: (String, String, String) = conn.query_row(
                "SELECT request_id, source_domain, origin
                   FROM narrative_change_transactions",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?;
            assert_eq!(
                transaction,
                (
                    "scene-save-request".to_string(),
                    "scene-body.save".to_string(),
                    "human".to_string(),
                )
            );

            let events = conn
                .prepare(
                    "SELECT object_key_json, change_kind, mutation_kind,
                            before_version, after_version, changed_paths_json,
                            text_impact_json
                       FROM narrative_change_events
                      ORDER BY event_ordinal",
                )?
                .query_map([], |row| {
                    Ok((
                        serde_json::from_str::<Value>(&row.get::<_, String>(0)?)
                            .expect("valid object key"),
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<i64>>(3)?,
                        row.get::<_, Option<i64>>(4)?,
                        serde_json::from_str::<Value>(&row.get::<_, String>(5)?)
                            .expect("valid changed paths"),
                        row.get::<_, Option<String>>(6)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            // A body save appends the `scene` event and the touched foreshadow
            // roots only: it does not advance the Scope generation (X1-2).
            assert_eq!(events.len(), 3);
            assert_eq!(
                events[0].0,
                serde_json::json!({ "kind": "scene", "sceneId": "s1" })
            );
            assert_eq!(events[0].1, "content");
            assert_eq!(events[0].2, "update");
            assert_eq!((events[0].3, events[0].4), (Some(0), Some(1)));
            let text_impact: Value =
                serde_json::from_str(events[0].6.as_deref().expect("scene feed text impact"))?;
            assert_eq!(
                text_impact["normalizerVersion"],
                crate::narrative_extraction::change_feed::CANONICAL_TEXT_NORMALIZER_VERSION
            );
            assert_eq!(text_impact["mapping"]["kind"], "whole-document");
            assert_eq!(
                events[1].0,
                serde_json::json!({ "kind": "foreshadow", "foreshadowId": "f1" })
            );
            assert_eq!(
                events[2].0,
                serde_json::json!({ "kind": "foreshadow", "foreshadowId": "f2" })
            );
            assert!(events.iter().all(|event| event.0["kind"] != "scene-scope"));
            assert!(events[1..].iter().all(|event| event.1 == "association"
                && event.2 == "update"
                && event.5 == serde_json::json!(["/payoffs", "/setups"])));
            Ok(())
        })
        .expect("inspect scene feed");
    }

    #[test]
    fn scene_bundle_preserves_ai_apply_origin() {
        let db = test_db();
        let mut input = payload();
        input.origin = NarrativeChangeOrigin::AiApply;

        save_scene_body_bundle(&db, input).expect("save AI-applied scene bundle");

        db.with_conn(|conn| {
            let origin: String = conn.query_row(
                "SELECT origin FROM narrative_change_transactions",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(origin, "ai-apply");
            Ok(())
        })
        .expect("load Feed origin");
    }

    #[test]
    fn headless_scene_bundle_adopts_replay_steps_as_the_canonical_event() {
        let db = test_db();
        let mut input = payload();
        input.origin = NarrativeChangeOrigin::AiApply;
        input.timelapse_steps = Some(vec![json!({
            "stepType": "replace",
            "from": 1,
            "to": 1,
            "slice": { "content": [] }
        })]);

        save_scene_body_bundle(&db, input).expect("save headless replayable body write");

        db.with_conn(|conn| {
            let (op_type, payload): (String, String) =
                conn.query_row("SELECT op_type, payload FROM change_events", [], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })?;
            assert_eq!(op_type, "doc.step");
            assert_eq!(
                serde_json::from_str::<Value>(&payload)?,
                json!({
                    "steps": [{
                        "stepType": "replace",
                        "from": 1,
                        "to": 1,
                        "slice": { "content": [] }
                    }]
                })
            );
            let linked_uid: String = conn.query_row(
                "SELECT source_change_event_uid FROM narrative_change_transactions",
                [],
                |row| row.get(0),
            )?;
            let canonical_uid: String =
                conn.query_row("SELECT event_uid FROM change_events", [], |row| row.get(0))?;
            assert_eq!(linked_uid, canonical_uid);
            Ok(())
        })
        .expect("inspect atomic headless event");
    }

    #[test]
    fn renderer_replay_steps_cannot_suppress_the_authoritative_body_snapshot() {
        let db = test_db();
        let mut input = payload();
        input.timelapse_steps = Some(vec![serde_json::json!({
            "stepType": "replace",
            "from": 999,
            "to": 999,
            "slice": { "content": [] }
        })]);
        input.content_json =
            "{\"type\":\"doc\",\"content\":[{\"type\":\"paragraph\",\"content\":[{\"type\":\"text\",\"text\":\"native body\"}]}]}"
                .to_string();

        save_scene_body_bundle(&db, input).expect("save mismatched replay steps");

        db.with_conn(|conn| {
            let (count, payload): (i64, String) = conn.query_row(
                "SELECT COUNT(*), payload
                   FROM state_snapshots
                  WHERE project_id = 'p1' AND entity_id = 's1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(count, 1, "mismatched steps must still retain a snapshot");
            assert!(payload.contains("native body"));
            Ok(())
        })
        .expect("inspect authoritative body snapshot");
    }

    #[test]
    fn scene_feed_failure_rolls_back_scene_and_foreshadow_roots() {
        let db = test_db();
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER fail_scene_feed
                 BEFORE INSERT ON narrative_change_events
                 BEGIN
                   SELECT RAISE(ABORT, 'forced scene feed failure');
                 END;",
            )?;
            Ok(())
        })
        .expect("install feed failure");
        let mut input = payload();
        input.request_id = "scene-feed-failure".to_string();
        input.event_uid = "scene-feed-failure-event".to_string();

        let error = save_scene_body_bundle(&db, input)
            .expect_err("feed failure must reject the complete scene bundle");
        assert!(error.to_string().contains("forced scene feed failure"));

        db.with_conn(|conn| {
            let state: (String, i64, i64, i64, i64, i64) = conn.query_row(
                "SELECT content, version,
                        (SELECT version FROM foreshadows WHERE id = 'f1'),
                        (SELECT COUNT(*) FROM change_events),
                        (SELECT COUNT(*) FROM narrative_change_transactions),
                        (SELECT COUNT(*) FROM idempotency_requests
                          WHERE domain = 'save_scene_body_bundle')
                   FROM tree_nodes WHERE id = 's1'",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )?;
            assert_eq!(state, ("{\"old\":true}".to_string(), 0, 0, 0, 0, 0));
            Ok(())
        })
        .expect("verify scene feed rollback");
    }

    #[test]
    fn scene_bundle_requires_caller_owned_identity() {
        let db = test_db();
        for missing in ["request", "session", "event"] {
            let mut input = payload();
            match missing {
                "request" => input.request_id.clear(),
                "session" => input.session_id.clear(),
                "event" => input.event_uid.clear(),
                _ => unreachable!(),
            }
            let error = save_scene_body_bundle(&db, input)
                .expect_err("missing identity must fail before mutation");
            assert!(error.to_string().contains("must not be empty"));
        }
        let version = db
            .execute(
                "SELECT version FROM tree_nodes WHERE id = 's1'",
                &[],
                "load scene version",
            )
            .expect("load scene version");
        assert_eq!(version[0]["version"], 0);
    }

    #[test]
    fn scene_bundle_cross_session_retry_replays_without_duplicate_ledgers() {
        let db = test_db();
        let input = payload();
        let first = save_scene_body_bundle(&db, input.clone()).expect("first save");
        let mut replay = input;
        replay.session_id = "scene-session-after-restart".to_string();
        replay.event_uid = "scene-event-after-restart".to_string();
        let retry = save_scene_body_bundle(&db, replay).expect("cross-session retry");
        assert_eq!(retry.content_version, first.content_version);
        assert_eq!(retry.content_updated_at, first.content_updated_at);

        db.with_conn(|conn| {
            let counts: (i64, i64, i64, i64, i64) = conn.query_row(
                "SELECT (SELECT version FROM tree_nodes WHERE id = 's1'),
                        (SELECT COUNT(*) FROM change_events),
                        (SELECT COUNT(*) FROM narrative_change_transactions),
                        (SELECT COUNT(*) FROM narrative_change_events),
                        (SELECT COUNT(*) FROM idempotency_requests
                          WHERE domain = 'save_scene_body_bundle')",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )?;
            assert_eq!(counts, (1, 1, 1, 3, 1));
            Ok(())
        })
        .expect("inspect retry ledgers");
    }

    #[test]
    fn scene_bundle_rejects_request_reuse_with_changed_payload() {
        let db = test_db();
        let input = payload();
        save_scene_body_bundle(&db, input.clone()).expect("first save");
        let mut conflict = input;
        conflict.content_json = "{\"changed\":true}".to_string();
        let error =
            save_scene_body_bundle(&db, conflict).expect_err("changed retry payload must conflict");
        assert!(error
            .to_string()
            .contains("SCENE_BODY_BUNDLE_IDEMPOTENCY_CONFLICT"));

        let state = db
            .execute(
                "SELECT content, version FROM tree_nodes WHERE id = 's1'",
                &[],
                "load scene after conflicting retry",
            )
            .expect("load scene");
        assert_eq!(state[0]["content"], "{\"type\":\"doc\"}");
        assert_eq!(state[0]["version"], 1);
    }

    #[test]
    fn identical_foreshadow_sidecars_are_noop_and_return_authoritative_versions() {
        let db = test_db();
        let first = save_scene_body_bundle(&db, payload()).expect("first bundle save");
        assert!(first.foreshadow_rows.iter().all(|row| row["version"] == 1));

        // The editor payload still carries its original token here. Because
        // every sidecar value is identical, this is a true no-op that refreshes
        // the caller with the authoritative version instead of self-conflicting.
        let second = save_scene_body_bundle(&db, payload()).expect("identical bundle save");
        assert_eq!(second.foreshadow_rows.len(), 2);
        assert!(second.foreshadow_rows.iter().all(|row| row["version"] == 1));

        let roots = db
            .execute(
                "SELECT id, version FROM foreshadows ORDER BY id",
                &[],
                "load root versions",
            )
            .expect("load root versions");
        assert!(roots.iter().all(|row| row["version"] == 1));
    }

    #[test]
    fn stale_payoff_mark_saves_the_scene_and_leaves_the_moved_payoff() {
        let db = test_db();
        db.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, content)
             VALUES ('s2', 'p1', 'scene', 'Other Scene', '{}')",
            &[],
            "insert second scene",
        )
        .expect("insert second scene");
        db.execute(
            "UPDATE foreshadows
                SET payoff_scene_id = 's2', payoff_from_pos = 10,
                    payoff_to_pos = 12, version = 1
              WHERE id = 'f2' AND version = 0",
            &[],
            "simulate other window payoff move",
        )
        .expect("simulate other window payoff move");
        db.execute(
            "UPDATE tree_nodes SET content = ?1 WHERE id = 's1'",
            &[Value::String(
                serde_json::json!({
                    "type": "doc",
                    "content": [{ "type": "paragraph", "content": [{
                        "type": "text", "text": "left over",
                        "marks": [{ "type": "foreshadowPayoff",
                                    "attrs": { "foreshadowId": "f2", "baseVersion": 0 } }],
                    }]}],
                })
                .to_string(),
            )],
            "run",
        )
        .expect("the mark was already in the stored body");

        let saved = save_scene_body_bundle(&db, payload()).expect("stale payoff mark");
        assert_eq!(saved.content_version, 1);

        let roots = db
            .execute(
                "SELECT id, payoff_scene_id, payoff_from_pos, payoff_to_pos, version
                   FROM foreshadows ORDER BY id",
                &[],
                "load roots after stale payoff",
            )
            .expect("load roots after stale payoff");
        assert_eq!(roots[0]["id"], "f1");
        assert_eq!(roots[0]["version"], 1);
        assert_eq!(roots[1]["id"], "f2");
        assert_eq!(roots[1]["payoff_scene_id"], "s2");
        assert_eq!(roots[1]["payoff_from_pos"], 10);
        assert_eq!(roots[1]["payoff_to_pos"], 12);
        assert_eq!(roots[1]["version"], 1);
    }

    fn store_body_with_payoff_mark(db: &Database, foreshadow_id: &str) {
        db.execute(
            "UPDATE tree_nodes SET content = ?1 WHERE id = 's1'",
            &[Value::String(
                serde_json::json!({
                    "type": "doc",
                    "content": [{ "type": "paragraph", "content": [{
                        "type": "text", "text": "payoff",
                        "marks": [{ "type": "foreshadowPayoff",
                                    "attrs": { "foreshadowId": foreshadow_id, "baseVersion": 1 } }],
                    }]}],
                })
                .to_string(),
            )],
            "store a body that carries the payoff mark",
        )
        .expect("store a body that carries the payoff mark");
    }

    /// The payoff of f2 already lives in s1 at 6..9.
    fn place_payoff_here(db: &Database) {
        db.execute(
            "UPDATE foreshadows
                SET payoff_scene_id = 's1', payoff_from_pos = 6, payoff_to_pos = 9
              WHERE id = 'f2'",
            &[],
            "place the payoff in the scene",
        )
        .expect("place the payoff in the scene");
    }

    fn payoff_row(db: &Database) -> Value {
        db.execute(
            "SELECT payoff_scene_id, payoff_from_pos, payoff_to_pos
               FROM foreshadows WHERE id = 'f2'",
            &[],
            "load the payoff",
        )
        .expect("load the payoff")
        .remove(0)
        .into()
    }

    #[test]
    fn removed_payoff_mark_keeps_the_payoff_scene_and_empties_its_position() {
        let db = test_db();
        place_payoff_here(&db);
        store_body_with_payoff_mark(&db, "f2");

        let mut without_mark = payload();
        without_mark.foreshadow_payoffs.clear();
        save_scene_body_bundle(&db, without_mark).expect("save without the mark");
        let cleared = payoff_row(&db);
        assert_eq!(cleared["payoff_scene_id"], "s1");
        assert!(cleared["payoff_from_pos"].is_null());
        assert!(cleared["payoff_to_pos"].is_null());

        // Putting the mark back (an undo, or marking the text again) restores it.
        save_scene_body_bundle(&db, payload()).expect("save with the mark again");
        let restored = payoff_row(&db);
        assert_eq!(restored["payoff_scene_id"], "s1");
        assert_eq!(restored["payoff_from_pos"], 6);
        assert_eq!(restored["payoff_to_pos"], 9);
    }

    fn insert_legacy_payoff_row(
        db: &Database,
        foreshadow_id: &str,
        scene_id: &str,
        from: i64,
        to: i64,
    ) {
        db.execute(
            "INSERT INTO foreshadow_payoffs (id, foreshadow_id, scene_id, from_pos, to_pos, role,
                confirmed, is_primary, attribution, is_orphan, semantic_key, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'unspecified', 0, 1, 'human', 0, ?, 0, 0)",
            &[
                Value::String(format!("legacy-payoff:{foreshadow_id}")),
                Value::String(foreshadow_id.to_string()),
                Value::String(scene_id.to_string()),
                Value::Number(from.into()),
                Value::Number(to.into()),
                Value::String(format!("{foreshadow_id}|{scene_id}|{from}|{to}")),
            ],
            "insert a migrated legacy payoff row",
        )
        .expect("insert a migrated legacy payoff row");
    }

    fn legacy_payoff_row_exists(db: &Database, foreshadow_id: &str) -> bool {
        !db.execute(
            "SELECT id FROM foreshadow_payoffs WHERE id = ?",
            &[Value::String(format!("legacy-payoff:{foreshadow_id}"))],
            "load the legacy payoff row",
        )
        .expect("load the legacy payoff row")
        .is_empty()
    }

    #[test]
    fn moving_the_payoff_in_the_body_drops_its_legacy_row() {
        let db = test_db();
        place_payoff_here(&db);
        store_body_with_payoff_mark(&db, "f2");
        insert_legacy_payoff_row(&db, "f2", "s1", 6, 9);

        let mut moved = payload();
        moved.foreshadow_payoffs = vec![SceneForeshadowPayoffInput {
            foreshadow_id: "f2".into(),
            base_version: Some(0),
            from_pos: 7,
            to_pos: 10,
        }];
        save_scene_body_bundle(&db, moved).expect("save the moved payoff");
        let row = payoff_row(&db);
        assert_eq!(row["payoff_from_pos"], 7);
        assert!(
            !legacy_payoff_row_exists(&db, "f2"),
            "the moved payoff drops its legacy row"
        );
    }

    #[test]
    fn clearing_the_payoff_mark_drops_its_legacy_row() {
        let db = test_db();
        place_payoff_here(&db);
        store_body_with_payoff_mark(&db, "f2");
        insert_legacy_payoff_row(&db, "f2", "s1", 6, 9);

        let mut without_mark = payload();
        without_mark.foreshadow_payoffs.clear();
        save_scene_body_bundle(&db, without_mark).expect("save without the mark");
        assert!(payoff_row(&db)["payoff_from_pos"].is_null());
        assert!(
            !legacy_payoff_row_exists(&db, "f2"),
            "the cleared payoff drops its legacy row"
        );
    }

    #[test]
    fn payoff_position_stays_when_the_stored_body_never_carried_the_mark() {
        let db = test_db();
        place_payoff_here(&db);
        // The stored body has no payoff mark, so a save without one proves nothing.
        let mut without_mark = payload();
        without_mark.foreshadow_payoffs.clear();
        save_scene_body_bundle(&db, without_mark).expect("save without the mark");
        let row = payoff_row(&db);
        assert_eq!(row["payoff_scene_id"], "s1");
        assert_eq!(row["payoff_from_pos"], 6);
        assert_eq!(row["payoff_to_pos"], 9);
    }

    #[test]
    fn payoff_of_another_scene_is_not_emptied_by_this_scene() {
        let db = test_db();
        db.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, content)
             VALUES ('s2', 'p1', 'scene', 'Other Scene', '{}')",
            &[],
            "insert second scene",
        )
        .expect("insert second scene");
        db.execute(
            "UPDATE foreshadows
                SET payoff_scene_id = 's2', payoff_from_pos = 10, payoff_to_pos = 12
              WHERE id = 'f2'",
            &[],
            "the payoff lives in the other scene",
        )
        .expect("the payoff lives in the other scene");
        store_body_with_payoff_mark(&db, "f2");

        let mut without_mark = payload();
        without_mark.foreshadow_payoffs.clear();
        save_scene_body_bundle(&db, without_mark).expect("save without the mark");
        let row = payoff_row(&db);
        assert_eq!(row["payoff_scene_id"], "s2");
        assert_eq!(row["payoff_from_pos"], 10);
        assert_eq!(row["payoff_to_pos"], 12);
    }

    #[test]
    fn rejects_stale_base_version_without_mutating_content() {
        let db = test_db();
        let mut first = payload();
        first.base_version = Some(0);
        save_scene_body_bundle(&db, first).expect("first versioned save");

        let mut stale = payload();
        stale.base_version = Some(0);
        stale.content_json = "{\"stale\":true}".into();
        let error = save_scene_body_bundle(&db, stale).expect_err("stale save");
        assert!(error.to_string().contains("conflict"));

        let rows = db
            .execute(
                "SELECT content, version FROM tree_nodes WHERE id = ?",
                &[Value::String("s1".into())],
                "load after stale save",
            )
            .expect("load scene");
        assert_eq!(rows[0]["content"], "{\"type\":\"doc\"}");
        assert_eq!(rows[0]["version"], 1);
    }

    #[test]
    fn uses_renderer_timestamp_for_monotonic_content_tokens() {
        let db = test_db();
        let mut first = payload();
        first.include_sidecars = false;
        first.updated_at = "2026-07-28T00:00:00.000Z".into();
        save_scene_body_bundle(&db, first).expect("first save");

        let mut second = payload();
        second.include_sidecars = false;
        second.updated_at = "2026-07-28T00:00:00.001Z".into();
        let result = save_scene_body_bundle(&db, second).expect("second save");

        assert_eq!(result.content_updated_at, "2026-07-28T00:00:00.001Z");
        let rows = db
            .execute(
                "SELECT version, updated_at FROM tree_nodes WHERE id = 's1'",
                &[],
                "load timestamp token",
            )
            .expect("load timestamp token");
        assert_eq!(rows[0]["version"], 2);
        assert_eq!(rows[0]["updated_at"], "2026-07-28T00:00:00.001Z");
    }

    #[test]
    fn skips_missing_foreshadows_before_version_checks_and_orphaning() {
        let db = test_db();
        let mut input = payload();
        input.foreshadow_setups[0].foreshadow_id = "deleted-setup-root".into();
        input.foreshadow_payoffs[0].foreshadow_id = "deleted-payoff-root".into();
        input.foreshadow_base_versions.extend([
            ("deleted-setup-root".to_owned(), 7),
            ("deleted-payoff-root".to_owned(), 0),
        ]);
        let mut separated_payoff = input.foreshadow_payoffs[0].clone();
        separated_payoff.from_pos = 11;
        separated_payoff.to_pos = 14;
        input.foreshadow_payoffs.push(separated_payoff);
        let content = input.content_json.clone();

        let result = save_scene_body_bundle(&db, input).expect("save past deleted roots");
        assert_eq!(result.content_version, 1);
        assert!(result.foreshadow_rows.is_empty());
        let rows = db
            .execute(
                "SELECT content, version,
                        (SELECT COUNT(*) FROM foreshadow_setups) AS setups,
                        (SELECT is_orphan FROM foreshadow_setups WHERE id = 'setup-stale') AS orphan,
                        (SELECT COUNT(*) FROM narrative_change_events) AS feed_events
                   FROM tree_nodes WHERE id = 's1'",
                &[],
                "get",
            )
            .expect("read scene and sidecars");
        assert_eq!(rows[0]["content"], content);
        assert_eq!(rows[0]["version"], 1);
        assert_eq!(rows[0]["setups"], 1);
        assert_eq!(rows[0]["orphan"], 0);
        assert_eq!(rows[0]["feed_events"], 1);
    }

    #[test]
    fn rejects_foreign_foreshadow_setup_without_mutating_scene() {
        let db = test_db();
        db.execute(
            "INSERT INTO projects (id, title) VALUES ('p2', 'Other Project')",
            &[],
            "insert other project",
        )
        .expect("insert other project");
        db.execute(
            "INSERT INTO foreshadows
                (id, project_id, title, payoff_confirmed, abandoned, secret, created_at, updated_at)
             VALUES ('f-foreign', 'p2', 'Foreign', 0, 0, 0, 1, 1)",
            &[],
            "insert foreign foreshadow",
        )
        .expect("insert foreign foreshadow");

        let mut foreign = payload();
        foreign.foreshadow_setups[0].foreshadow_id = "f-foreign".into();
        foreign
            .foreshadow_base_versions
            .insert("f-foreign".into(), 0);
        let error = save_scene_body_bundle(&db, foreign).expect_err("foreign setup");
        assert!(error.to_string().contains("not owned by project"));

        let rows = db
            .execute(
                "SELECT content, version FROM tree_nodes WHERE id = 's1'",
                &[],
                "load after foreign setup",
            )
            .expect("load after foreign setup");
        assert_eq!(rows[0]["content"], "{\"old\":true}");
        assert_eq!(rows[0]["version"], 0);
        let root = db
            .execute(
                "SELECT version FROM foreshadows WHERE id = 'f-foreign'",
                &[],
                "load foreign root after rejected setup",
            )
            .expect("load foreign root after rejected setup");
        assert_eq!(root[0]["version"], 0);
    }

    #[test]
    fn a_mark_naming_another_anchors_setup_saves_and_leaves_that_row() {
        let db = test_db();
        let mut rebinding = payload();
        rebinding.foreshadow_setups[0].id = "setup-stale".into();
        rebinding.foreshadow_setups[0].foreshadow_id = "f2".into();
        save_scene_body_bundle(&db, rebinding).expect("setup rebinding");

        let rows = db
            .execute(
                "SELECT from_pos, to_pos, is_orphan
                   FROM foreshadow_setups WHERE id = 'setup-stale'",
                &[],
                "load after setup rebinding",
            )
            .expect("load after setup rebinding");
        assert_eq!(rows[0]["from_pos"], 0);
        assert_eq!(rows[0]["to_pos"], 1);
        assert_eq!(rows[0]["is_orphan"], 0);
    }

    #[test]
    fn preserves_matching_legacy_duplicate_setup_semantic_key() {
        let db = test_db();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO foreshadow_setups
                    (id, foreshadow_id, scene_id, from_pos, to_pos, kind,
                     attribution, is_orphan, semantic_key, created_at, updated_at)
                 VALUES
                    ('setup-natural', 'f1', 's1', 2, 5, 'designated_existing',
                     'human', 0, 'f1|s1|2|5', 1, 1),
                    ('setup-current', 'f1', 's1', 2, 5, 'designated_existing',
                     'human', 0, 'f1|s1|2|5#dup:setup-current', 1, 1);",
            )?;
            Ok(())
        })
        .expect("insert legacy duplicate setup fixture");

        save_scene_body_bundle(&db, payload())
            .expect("legacy duplicate semantic key should remain writeable");
        let rows = db
            .execute(
                "SELECT semantic_key FROM foreshadow_setups WHERE id = 'setup-current'",
                &[],
                "load preserved legacy duplicate key",
            )
            .expect("load preserved legacy duplicate key");
        assert_eq!(
            rows[0]["semantic_key"],
            Value::String("f1|s1|2|5#dup:setup-current".to_string())
        );
    }

    #[test]
    fn rejects_foreign_foreshadow_payoff_without_mutating_scene() {
        let db = test_db();
        db.execute(
            "INSERT INTO projects (id, title) VALUES ('p2', 'Other Project')",
            &[],
            "insert other project",
        )
        .expect("insert other project");
        db.execute(
            "INSERT INTO foreshadows
                (id, project_id, title, payoff_confirmed, abandoned, secret, created_at, updated_at)
             VALUES ('f-foreign', 'p2', 'Foreign', 0, 0, 0, 1, 1)",
            &[],
            "insert foreign foreshadow",
        )
        .expect("insert foreign foreshadow");

        let mut foreign = payload();
        foreign.foreshadow_payoffs[0].foreshadow_id = "f-foreign".into();
        foreign
            .foreshadow_base_versions
            .insert("f-foreign".into(), 0);
        let error = save_scene_body_bundle(&db, foreign).expect_err("foreign payoff");
        assert!(error.to_string().contains("not owned by project"));

        let rows = db
            .execute(
                "SELECT content, version,
                        (SELECT COUNT(*) FROM foreshadow_setups) AS setups,
                        (SELECT is_orphan FROM foreshadow_setups WHERE id = 'setup-stale') AS orphan,
                        (SELECT COUNT(*) FROM narrative_change_events) AS feed_events
                   FROM tree_nodes WHERE id = 's1'",
                &[],
                "load after foreign payoff",
            )
            .expect("load after foreign payoff");
        assert_eq!(rows[0]["content"], "{\"old\":true}");
        assert_eq!(rows[0]["version"], 0);
        assert_eq!(rows[0]["setups"], 1);
        assert_eq!(rows[0]["orphan"], 0);
        assert_eq!(rows[0]["feed_events"], 0);
        let root = db
            .execute(
                "SELECT version FROM foreshadows WHERE id = 'f-foreign'",
                &[],
                "load foreign root after rejected payoff",
            )
            .expect("load foreign root after rejected payoff");
        assert_eq!(root[0]["version"], 0);
    }

    #[test]
    fn skips_sidecars_for_file_backed_content() {
        let db = test_db();
        let mut file_backed = payload();
        file_backed.include_sidecars = false;
        file_backed.content_json = "{\"external\":true}".into();
        let result = save_scene_body_bundle(&db, file_backed).expect("save external content");
        assert_eq!(result.db_transaction_count, 1);

        let rows = db
            .execute(
                "SELECT content, version FROM tree_nodes WHERE id = ?",
                &[Value::String("s1".into())],
                "get",
            )
            .expect("load scene");
        assert_eq!(rows[0]["content"], "{\"external\":true}");
        assert_eq!(rows[0]["version"], 1);
        let sidecars = db
            .execute(
                "SELECT
                    (SELECT source FROM authorship_spans WHERE id = 'old-span') AS source,
                    (SELECT is_orphan FROM foreshadow_setups WHERE id = 'setup-stale') AS is_orphan,
                    (SELECT text_snapshot FROM post_effect_annotations WHERE id = 'a1') AS annotation,
                    (SELECT codex_entry_id FROM scene_codex_mentions
                      WHERE scene_id = 's1' AND source = 'beat') AS mention,
                    (SELECT pov_character_id FROM scene_beat_pov_cache
                      WHERE scene_id = 's1') AS pov",
                &[],
                "get",
            )
            .expect("load untouched sidecars");
        assert_eq!(sidecars[0]["source"], "unknown");
        assert_eq!(sidecars[0]["is_orphan"], 0);
        assert_eq!(sidecars[0]["annotation"], "old");
        assert_eq!(sidecars[0]["mention"], "c2");
        assert_eq!(sidecars[0]["pov"], "c2");
    }

    #[test]
    fn keeps_live_annotations_whose_body_anchor_is_missing() {
        let db = test_db();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO post_effect_annotations
                    (id, project_id, scene_id, range_start, range_end,
                     text_snapshot, category, content, metadata)
                 VALUES ('live-a1', 'p1', 's1', 0, 3, '本文',
                         'pseudo_comment', 'ライブ', '{\"live\":true}')",
                [],
            )?;
            conn.execute(
                "INSERT INTO post_effect_annotations
                    (id, project_id, scene_id, range_start, range_end,
                     text_snapshot, category, content, metadata)
                 VALUES ('manual-a1', 'p1', 's1', 0, 3, '本文',
                         'pseudo_comment', '手動疑似', '{\"live\":false}')",
                [],
            )?;
            Ok(())
        })
        .expect("insert live annotations");

        save_scene_body_bundle(&db, payload()).expect("save without live anchor");

        let rows = db
            .execute(
                "SELECT id FROM post_effect_annotations
                  WHERE scene_id = 's1' ORDER BY id",
                &[],
                "load annotations",
            )
            .expect("load annotations");
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0]["id"], "a1");
        assert_eq!(rows[1]["id"], "live-a1");
        assert_eq!(rows[2]["id"], "manual-a1");
    }

    #[test]
    fn keeps_live_annotation_when_target_text_remains_without_body_mark() {
        let db = test_db();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO post_effect_annotations
                    (id, project_id, scene_id, range_start, range_end,
                     text_snapshot, category, content, metadata)
                 VALUES ('live-a1', 'p1', 's1', 0, 3, '本文',
                         'pseudo_comment', 'ライブ', '{\"live\":true}')",
                [],
            )?;
            Ok(())
        })
        .expect("insert live annotation");

        let mut payload = payload();
        payload.content_json =
            r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"本文"}]}]}"#
                .into();
        payload.annotation_anchors.clear();
        save_scene_body_bundle(&db, payload).expect("save without visible mark");

        let rows = db
            .execute(
                "SELECT id FROM post_effect_annotations WHERE id = 'live-a1'",
                &[],
                "load retained annotation",
            )
            .expect("load annotations");
        assert_eq!(rows.len(), 1);
    }

    #[test]
    fn keeps_live_annotation_without_a_text_snapshot() {
        let db = test_db();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO post_effect_annotations
                    (id, project_id, scene_id, range_start, range_end,
                     text_snapshot, category, content, metadata)
                 VALUES ('live-a1', 'p1', 's1', 0, 0, NULL,
                         'pseudo_comment', 'シーン全体の感想', '{\"live\":true}')",
                [],
            )?;
            Ok(())
        })
        .expect("insert scene-level live annotation");

        save_scene_body_bundle(&db, payload()).expect("save scene-level annotation");

        let rows = db
            .execute(
                "SELECT id FROM post_effect_annotations WHERE id = 'live-a1'",
                &[],
                "load scene-level annotation",
            )
            .expect("load annotations");
        assert_eq!(rows.len(), 1);
    }

    #[test]
    fn rolls_content_back_when_a_sidecar_insert_fails_after_update() {
        let db = test_db();
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER force_authorship_failure
                   BEFORE INSERT ON authorship_spans
                   BEGIN
                     SELECT RAISE(ABORT, 'forced authorship failure');
                   END;",
            )?;
            Ok(())
        })
        .expect("install failure trigger");

        assert!(save_scene_body_bundle(&db, payload()).is_err());

        let rows = db
            .execute(
                "SELECT content, version FROM tree_nodes WHERE id = ?",
                &[Value::String("s1".into())],
                "get",
            )
            .expect("load rolled back scene");
        assert_eq!(rows[0]["content"], "{\"old\":true}");
        assert_eq!(rows[0]["version"], 0);
        let spans = db
            .execute(
                "SELECT id, source FROM authorship_spans WHERE node_id = 's1'",
                &[],
                "all",
            )
            .expect("load restored spans");
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0]["id"], "old-span");
        assert_eq!(spans[0]["source"], "unknown");
    }

    #[test]
    fn rolls_foreshadow_version_back_when_a_later_sidecar_update_fails() {
        let db = test_db();
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER force_annotation_failure
                   BEFORE UPDATE ON post_effect_annotations
                   BEGIN
                     SELECT RAISE(ABORT, 'forced annotation failure');
                   END;",
            )?;
            Ok(())
        })
        .expect("install late failure trigger");

        assert!(save_scene_body_bundle(&db, payload()).is_err());

        let roots = db
            .execute(
                "SELECT payoff_scene_id, payoff_from_pos, payoff_to_pos, version
                 FROM foreshadows WHERE id = 'f2'",
                &[],
                "load rolled back payoff root",
            )
            .expect("load rolled back payoff root");
        assert!(roots[0]["payoff_scene_id"].is_null());
        assert!(roots[0]["payoff_from_pos"].is_null());
        assert!(roots[0]["payoff_to_pos"].is_null());
        assert_eq!(roots[0]["version"], 0);
    }

    /// SDEF/1 A2: a body save that repairs a missing binding writes `unknown`
    /// even when the project has a default (R10).
    #[test]
    fn sdef_body_save_repair_does_not_inherit_the_project_default() {
        let db = test_db();
        crate::narrative_extraction::scene_scope_default_tests::set_main_line_default(&db, "p1");
        db.execute(
            "DELETE FROM narrative_scene_scope_bindings WHERE scene_id = 's1'",
            &[],
            "run",
        )
        .expect("lose the binding");
        save_scene_body_bundle(&db, payload()).expect("save body");
        assert_eq!(
            crate::narrative_extraction::scene_scope_default_tests::markers(&db, "p1"),
            vec![("s1".to_string(), "unknown".to_string())]
        );
    }

    fn seed_stage(db: &Database, id: &str, scene_id: &str, status: &str) {
        db.execute(
            "INSERT INTO prose_staging
                (id, project_id, scene_id, proposed_content, base_version, status,
                 source_surface, source_session_id, created_at, updated_at)
             VALUES (?, 'p1', ?, '{}', 0, ?, 'mcp', 'proposer', 'then', 'then')",
            &[
                Value::String(id.into()),
                Value::String(scene_id.into()),
                Value::String(status.into()),
            ],
            "run",
        )
        .expect("seed proposal");
    }

    fn apply_payload(staging_id: &str, base_version: i64) -> ApplyProseStagePayload {
        let mut body = payload();
        body.origin = NarrativeChangeOrigin::AiApply;
        body.base_version = Some(base_version);
        ApplyProseStagePayload {
            staging_id: staging_id.into(),
            body,
        }
    }

    /// (scene content, scene version, proposal status, change events, accept events)
    fn apply_state(db: &Database) -> (String, i64, String, i64, i64) {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT n.content, n.version,
                        COALESCE((SELECT status FROM prose_staging WHERE id = 'ps1'), 'none'),
                        (SELECT count(*) FROM change_events WHERE project_id = 'p1'),
                        (SELECT count(*) FROM change_events
                          WHERE project_id = 'p1' AND op_type = 'prose.accept'
                            AND entity_id = 'ps1')
                   FROM tree_nodes n WHERE n.id = 's1'",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )?)
        })
        .expect("read apply state")
    }

    fn untouched(status: &str) -> (String, i64, String, i64, i64) {
        ("{\"old\":true}".into(), 0, status.into(), 0, 0)
    }

    fn revert_payload(base_version: i64) -> ApplyProseStagePayload {
        let mut input = apply_payload("ps1", base_version);
        input.body.origin = NarrativeChangeOrigin::Human;
        input.body.content_json = r#"{"type":"doc","content":[]}"#.into();
        input.body.include_sidecars = false;
        input
    }

    fn revert_rows(db: &Database) -> (Vec<Value>, Vec<Value>) {
        let flag = db
            .execute(
                "SELECT value FROM project_settings
                 WHERE project_id = 'p1' AND key = 'editor.deferredProse.ps1'",
                &[],
                "all",
            )
            .expect("read deferral");
        let events = db
            .execute(
                "SELECT domain, entity_type, entity_id, scene_id, payload FROM change_events
                 WHERE project_id = 'p1' AND op_type = 'prose.revert'",
                &[],
                "all",
            )
            .expect("read revert events");
        (
            flag.into_iter().map(Value::Object).collect(),
            events.into_iter().map(Value::Object).collect(),
        )
    }

    mod session_tasks {
        use super::*;
        use crate::agent_writes::{
            agent_accept_prose_stage_impl, agent_discard_prose_stage_impl, AgentProseStageIdPayload,
        };
        use crate::session_work::{
            self as work, DoneBy, LinkKind, LinkOutcome as Outcome, NewTask, PlanStatus,
            SessionWorkError as Error, StoredLinkValue, ToolEffect, WorkTaskStatus as Status,
            WorkTaskTransitionRejectionReason as Rejection,
        };

        fn add(db: &Database, plan: &str, id: &str) {
            work::add_tasks(
                db,
                "p1",
                "chat",
                plan,
                &[NewTask {
                    task_id: id,
                    title: id,
                    criterion: None,
                    expects_write: false,
                }],
            )
            .unwrap();
        }

        fn fixture() -> Database {
            let db = test_db();
            db.execute(
                "INSERT INTO chat_sessions(id, project_id) VALUES ('chat', 'p1')",
                &[],
                "run",
            )
            .unwrap();
            add(&db, "plan", "task");
            seed_stage(&db, "ps1", "s1", "proposed");
            db
        }

        fn link(db: &Database, task: &str, id: &str, outcome: Option<Outcome>) {
            work::main_record_task_link(
                db,
                "p1",
                "chat",
                task,
                LinkKind::ToolCall,
                id,
                Some(ToolEffect::Stage),
                outcome,
            )
            .unwrap();
        }

        fn linked() -> Database {
            let db = fixture();
            link(&db, "task", "ps1", Some(Outcome::Proposed));
            db
        }

        fn task(db: &Database) -> work::SessionTask {
            work::list_project_plans(db, "p1")
                .unwrap()
                .into_iter()
                .flat_map(|plan| plan.tasks)
                .find(|t| t.task_id == "task")
                .unwrap()
        }

        fn agent(db: &Database, status: Status) -> Result<(), Error> {
            work::agent_set_task_status(db, "p1", "chat", "task", task(db).version, status, None)
        }

        fn apply(db: &Database) {
            apply_prose_stage_with_scene_body(db, apply_payload("ps1", 0)).unwrap();
        }

        fn revert(db: &Database) {
            revert_prose_stage_with_scene_body(db, revert_payload(1)).unwrap();
        }

        fn main_done(db: &Database) {
            let t = task(db);
            assert_eq!((t.status, t.done_by), (Status::Done, Some(DoneBy::Main)));
        }

        #[test]
        fn review_then_manual_apply_on_a_reverted_link_records_applied() {
            let db = linked();
            add(&db, "plan", "next");
            agent(&db, Status::Review).unwrap();
            assert_eq!(task(&db).status, Status::Review);
            apply(&db);
            main_done(&db);
            revert(&db);
            let t = task(&db);
            assert_eq!((t.status, t.done_by), (Status::Review, None));
            assert_eq!(t.status_reason.as_deref(), Some("提案の反映が取り消された"));
            assert!(matches!(
                agent(&db, Status::Done),
                Err(Error::Transition(Rejection::ProposalUnresolved))
            ));
            agent(&db, Status::InProgress).unwrap();
            agent(&db, Status::Review).unwrap();
            link(&db, "task", "other", Some(Outcome::Rejected));
            link(&db, "task", "ps1", Some(Outcome::Proposed));
            assert_outcome(&db, "ps1", Outcome::Reverted);
            assert_eq!(task(&db).status, Status::Review);
            let mut manual = apply_payload("ps1", 2);
            manual.body.origin = NarrativeChangeOrigin::Human;
            manual.body.include_sidecars = false;
            apply_prose_stage_with_scene_body(&db, manual).unwrap();
            assert_eq!(apply_state(&db).1, 3);
            assert_eq!(apply_state(&db).2, "accepted");
            assert_outcome(&db, "ps1", Outcome::Applied);
            main_done(&db);
        }

        fn apply_another(db: &Database, id: &str, version: i64) {
            seed_stage(db, id, "s1", "proposed");
            link(db, "task", id, Some(Outcome::Proposed));
            let mut input = apply_payload(id, version);
            input.body.include_sidecars = false;
            apply_prose_stage_with_scene_body(db, input).unwrap();
        }

        fn assert_outcome(db: &Database, id: &str, expected: Outcome) {
            let t = task(db);
            let link = t.links.iter().find(|link| link.ref_id == id).unwrap();
            assert_eq!(link.outcome, Some(StoredLinkValue::Known(expected)));
        }

        #[test]
        fn new_application_resolves_reverted_links_only_on_its_task() {
            let db = linked();
            add(&db, "plan", "other");
            link(&db, "other", "unrelated", Some(Outcome::Reverted));
            agent(&db, Status::Review).unwrap();
            apply(&db);
            main_done(&db);
            revert(&db);
            assert_outcome(&db, "ps1", Outcome::Reverted);
            assert_eq!(task(&db).status, Status::Review);

            apply_another(&db, "fresh", 2);
            assert_outcome(&db, "ps1", Outcome::Rejected);
            assert_outcome(&db, "fresh", Outcome::Applied);
            main_done(&db);
            let plan = work::read_session_plan(&db, "p1", "chat").unwrap().unwrap();
            assert_eq!(
                plan.tasks[1].links[0].outcome,
                Some(StoredLinkValue::Known(Outcome::Reverted))
            );
        }

        fn assert_discard_preserves_rejected_link(db: &Database) {
            assert_outcome(db, "ps1", Outcome::Rejected);
            let plans = work::list_project_plans(db, "p1").unwrap();
            agent_discard_prose_stage_impl(db, stage_id("ps1")).unwrap();
            assert_eq!(apply_state(db).2, "discarded");
            assert_eq!(work::list_project_plans(db, "p1").unwrap(), plans);
        }

        #[test]
        fn discard_after_newer_application_leaves_the_rejected_link_alone() {
            let db = linked();
            agent(&db, Status::Review).unwrap();
            apply(&db);
            assert_outcome(&db, "ps1", Outcome::Applied);
            revert(&db);
            assert_eq!(apply_state(&db).2, "proposed");
            assert_outcome(&db, "ps1", Outcome::Reverted);

            apply_another(&db, "fresh", 2);
            assert_outcome(&db, "fresh", Outcome::Applied);
            main_done(&db);
            assert_discard_preserves_rejected_link(&db);
        }

        fn discard_reverted_with_another_application() -> Database {
            let db = linked();
            apply(&db);
            apply_another(&db, "second", 1);
            agent(&db, Status::Review).unwrap();
            main_done(&db);
            assert_outcome(&db, "ps1", Outcome::Applied);
            assert_outcome(&db, "second", Outcome::Applied);
            revert_prose_stage_with_scene_body(&db, revert_payload(2)).unwrap();
            assert_eq!(task(&db).status, Status::Review);
            assert_outcome(&db, "ps1", Outcome::Reverted);

            agent_discard_prose_stage_impl(&db, stage_id("ps1")).unwrap();
            assert_eq!(apply_state(&db).2, "discarded");
            db
        }

        #[test]
        fn discarding_reverted_stage_waits_for_a_new_application() {
            let db = discard_reverted_with_another_application();
            assert_outcome(&db, "ps1", Outcome::Reverted);
            assert_outcome(&db, "second", Outcome::Applied);
            let t = task(&db);
            assert_eq!((t.status, t.done_by), (Status::Review, None));
            apply_another(&db, "fresh", 3);
            main_done(&db);
        }

        #[test]
        fn reverted_discard_keeps_review_after_ai_review() {
            let db = discard_reverted_with_another_application();
            agent(&db, Status::InProgress).unwrap();
            agent(&db, Status::Review).unwrap();
            assert_eq!(task(&db).status, Status::Review);
            assert_outcome(&db, "ps1", Outcome::Reverted);
        }

        #[test]
        fn reverted_discard_keeps_review_after_main_records_an_outcome() {
            let db = discard_reverted_with_another_application();
            link(&db, "task", "other", Some(Outcome::Rejected));
            assert_outcome(&db, "other", Outcome::Rejected);
            assert_eq!(task(&db).status, Status::Review);
            assert_outcome(&db, "ps1", Outcome::Reverted);
        }

        #[test]
        fn new_application_after_reverted_discard_completes_and_rejects_the_old_link() {
            let db = linked();
            agent(&db, Status::Review).unwrap();
            apply(&db);
            revert(&db);
            agent_discard_prose_stage_impl(&db, stage_id("ps1")).unwrap();
            apply_another(&db, "fresh", 2);
            main_done(&db);
            assert_outcome(&db, "ps1", Outcome::Rejected);
            assert_outcome(&db, "fresh", Outcome::Applied);
        }

        #[test]
        fn discarding_proposed_stage_can_complete_an_applied_task() {
            let db = linked();
            apply_another(&db, "second", 0);
            agent(&db, Status::Review).unwrap();
            assert_eq!(task(&db).status, Status::Review);
            agent_discard_prose_stage_impl(&db, stage_id("ps1")).unwrap();
            main_done(&db);
        }

        #[test]
        fn closed_review_only_records_application() {
            let db = linked();
            agent(&db, Status::Review).unwrap();
            work::author_close_plan(&db, "p1", "chat", "plan", 1).unwrap();
            apply(&db);
            let t = task(&db);
            assert_eq!(t.status, Status::Review);
            assert_eq!(
                t.links[0].outcome,
                Some(StoredLinkValue::Known(Outcome::Applied))
            );
        }

        #[test]
        fn body_apply_then_agent_review_completes_in_review_transaction() {
            let db = linked();
            apply(&db);
            let t = task(&db);
            assert_eq!(t.status, Status::Ready);
            assert_eq!(
                t.links[0].outcome,
                Some(StoredLinkValue::Known(Outcome::Applied))
            );
            assert!(matches!(
                agent(&db, Status::Done),
                Err(Error::Transition(Rejection::MainCompletionOnly))
            ));
            agent(&db, Status::Review).unwrap();
            main_done(&db);
        }

        #[test]
        fn open_stage_outcomes_keep_applied_task_in_review() {
            for outcome in [
                None,
                Some(Outcome::Proposed),
                Some(Outcome::Pending),
                Some(Outcome::PendingApproval),
                Some(Outcome::Unknown),
            ] {
                let db = linked();
                link(&db, "task", "other", outcome);
                assert_eq!(
                    task(&db).links[0].outcome,
                    outcome.map(StoredLinkValue::Known)
                );
                apply(&db);
                assert!(agent(&db, Status::Done).is_err());
                agent(&db, Status::Review).unwrap();
                assert_eq!(task(&db).status, Status::Review);
            }
        }

        #[test]
        fn revert_moves_to_active_tail_or_reopens_at_original_tail() {
            for another in [false, true] {
                let db = linked();
                add(&db, "plan", "last");
                work::agent_set_task_status(&db, "p1", "chat", "last", 0, Status::Done, None)
                    .unwrap();
                agent(&db, Status::Review).unwrap();
                apply(&db);
                main_done(&db);
                let original = work::list_project_plans(&db, "p1").unwrap().remove(0);
                assert_eq!(original.status, PlanStatus::Closed);
                if another {
                    add(&db, "new", "first");
                }
                revert(&db);
                let plan = work::read_session_plan(&db, "p1", "chat").unwrap().unwrap();
                assert_eq!(plan.plan_id, if another { "new" } else { "plan" });
                assert_eq!(plan.tasks.len(), 2);
                let t = &plan.tasks[1];
                assert_eq!(t.task_id, "task");
                assert_eq!(t.version, original.tasks[0].version + 1);
                assert_eq!(t.status, Status::Review);
                assert_eq!(plan.version, if another { 2 } else { original.version + 1 });
            }
        }

        #[test]
        fn revert_fills_last_slot_in_active_plan() {
            let db = linked();
            agent(&db, Status::Review).unwrap();
            apply(&db);
            for i in 0..49 {
                add(&db, "new", &format!("new-{i}"));
            }
            revert(&db);
            let plan = work::read_session_plan(&db, "p1", "chat").unwrap().unwrap();
            assert_eq!(plan.plan_id, "new");
            assert_eq!(plan.tasks.len(), 50);
            assert_eq!(plan.tasks[49].task_id, "task");
            assert_eq!(plan.tasks[49].status, Status::Review);
        }

        #[test]
        fn revert_reopens_full_plan_without_adding_a_task() {
            let db = linked();
            for i in 0..49 {
                add(&db, "plan", &format!("other-{i}"));
            }
            agent(&db, Status::Review).unwrap();
            apply(&db);
            main_done(&db);
            work::author_close_plan(&db, "p1", "chat", "plan", 50).unwrap();
            revert(&db);
            let plan = work::read_session_plan(&db, "p1", "chat").unwrap().unwrap();
            assert_eq!(plan.plan_id, "plan");
            assert_eq!(plan.tasks.len(), 50);
            assert_eq!(plan.tasks[49].task_id, "task");
            assert_eq!(plan.tasks[49].status, Status::Review);
        }

        #[test]
        fn revert_into_a_full_active_plan_moves_the_task_past_the_count_limit() {
            let db = linked();
            agent(&db, Status::Review).unwrap();
            apply(&db);
            for i in 0..50 {
                add(&db, "new", &format!("new-{i}"));
            }
            revert(&db);
            assert_eq!(apply_state(&db).2, "proposed");
            assert_outcome(&db, "ps1", Outcome::Reverted);
            let plan = work::read_session_plan(&db, "p1", "chat").unwrap().unwrap();
            assert_eq!(plan.plan_id, "new");
            assert_eq!(plan.tasks.len(), 51);
            assert_eq!(plan.tasks[50].task_id, "task");
            assert_eq!(plan.tasks[50].status, Status::Review);
        }

        #[test]
        fn author_done_and_nonterminal_status_survive_revert() {
            for author in [false, true] {
                let db = linked();
                if author {
                    work::author_set_task_status(&db, "p1", "chat", "task", 0, Status::Done, None)
                        .unwrap();
                }
                let before = task(&db);
                apply(&db);
                revert(&db);
                let t = task(&db);
                assert_eq!(
                    (t.status, t.done_by, t.version),
                    (before.status, before.done_by, before.version)
                );
                assert_eq!(
                    t.links[0].outcome,
                    Some(StoredLinkValue::Known(Outcome::Reverted))
                );
            }
        }

        fn stage_id(id: &str) -> AgentProseStageIdPayload {
            AgentProseStageIdPayload {
                request_id: None,
                project_id: "p1".into(),
                session_id: "chat".into(),
                staging_id: id.into(),
            }
        }

        #[test]
        fn legacy_accept_and_direct_status_write_keep_proposed_evidence() {
            for legacy in [false, true] {
                let db = linked();
                if legacy {
                    agent_accept_prose_stage_impl(&db, stage_id("ps1")).unwrap();
                } else {
                    db.execute(
                        "UPDATE prose_staging SET status = 'accepted' WHERE id = 'ps1'",
                        &[],
                        "run",
                    )
                    .unwrap();
                }
                agent(&db, Status::Review).unwrap();
                let t = task(&db);
                assert_eq!(t.status, Status::Review);
                assert_eq!(
                    t.links[0].outcome,
                    Some(StoredLinkValue::Known(Outcome::Proposed))
                );
            }
        }

        #[test]
        fn legacy_accept_revert_preserves_proposed_link_and_task() {
            let db = linked();
            agent(&db, Status::Review).unwrap();
            agent_accept_prose_stage_impl(&db, stage_id("ps1")).unwrap();
            assert_eq!(apply_state(&db).2, "accepted");
            assert_outcome(&db, "ps1", Outcome::Proposed);
            let before = task(&db);
            let input = revert_payload(0);
            let content = input.body.content_json.clone();
            revert_prose_stage_with_scene_body(&db, input).unwrap();
            let (body, version, status, ..) = apply_state(&db);
            assert_eq!((body, version, status.as_str()), (content, 1, "proposed"));
            assert_eq!(revert_rows(&db).0.len(), 1);
            assert_eq!(task(&db), before);
        }

        #[test]
        fn reapplying_a_reverted_proposal_records_applied_again() {
            let db = linked();
            agent(&db, Status::Review).unwrap();
            apply(&db);
            revert(&db);
            assert_eq!(apply_state(&db).2, "proposed");
            assert_outcome(&db, "ps1", Outcome::Reverted);

            let mut manual = apply_payload("ps1", 2);
            manual.body.origin = NarrativeChangeOrigin::Human;
            apply_prose_stage_with_scene_body(&db, manual).unwrap();
            assert_outcome(&db, "ps1", Outcome::Applied);
            assert_eq!(apply_state(&db).2, "accepted");
            main_done(&db);
        }

        #[test]
        fn discarded_reverted_proposal_cannot_be_reapplied() {
            let db = linked();
            agent(&db, Status::Review).unwrap();
            apply(&db);
            revert(&db);
            agent_discard_prose_stage_impl(&db, stage_id("ps1")).unwrap();
            assert_outcome(&db, "ps1", Outcome::Reverted);

            let mut manual = apply_payload("ps1", 2);
            manual.body.origin = NarrativeChangeOrigin::Human;
            let error = apply_prose_stage_with_scene_body(&db, manual).unwrap_err();
            assert!(error
                .to_string()
                .contains("staging entry is not in proposed status"));
            assert_outcome(&db, "ps1", Outcome::Reverted);
            assert_eq!(apply_state(&db).2, "discarded");
        }

        #[test]
        fn unlinked_mcp_proposal_preserves_task_across_apply_and_revert() {
            let db = fixture();
            let before = task(&db);
            apply(&db);
            assert_eq!(task(&db), before);
            revert(&db);
            assert_eq!(task(&db), before);
        }

        #[test]
        fn two_stage_links_roll_back_the_body_transaction() {
            let db = linked();
            add(&db, "plan", "other");
            link(&db, "other", "ps1", Some(Outcome::Proposed));
            agent(&db, Status::Review).unwrap();
            let error =
                apply_prose_stage_with_scene_body(&db, apply_payload("ps1", 0)).unwrap_err();
            assert!(matches!(
                error.downcast_ref::<Error>(),
                Some(Error::Conflict)
            ));
            assert_eq!(apply_state(&db), untouched("proposed"));
            assert_eq!(task(&db).status, Status::Review);
        }

        #[test]
        fn apply_requires_a_staged_link() {
            for outcome in [
                None,
                Some(Outcome::PendingApproval),
                Some(Outcome::Unknown),
                Some(Outcome::Rejected),
                Some(Outcome::Failed),
                Some(Outcome::Applied),
            ] {
                let db = fixture();
                link(&db, "task", "ps1", None);
                link(&db, "task", "ps1", outcome);
                let error =
                    apply_prose_stage_with_scene_body(&db, apply_payload("ps1", 0)).unwrap_err();
                assert!(matches!(
                    error.downcast_ref::<Error>(),
                    Some(Error::Conflict)
                ));
                assert_eq!(apply_state(&db), untouched("proposed"));
            }
        }

        #[test]
        fn apply_accepts_a_pending_link() {
            let db = fixture();
            link(&db, "task", "ps1", Some(Outcome::Pending));
            apply(&db);
            assert_outcome(&db, "ps1", Outcome::Applied);
            let (content, _, status, ..) = apply_state(&db);
            assert_eq!(status, "accepted");
            assert_ne!(content, "{\"old\":true}");
        }

        #[test]
        fn settle_proposed_after_apply_leaves_the_link_applied() {
            let db = fixture();
            link(&db, "task", "ps1", Some(Outcome::Pending));
            apply(&db);
            let record = work::main_record_task_link(
                &db,
                "p1",
                "chat",
                "task",
                LinkKind::ToolCall,
                "ps1",
                Some(ToolEffect::Stage),
                Some(Outcome::Proposed),
            );
            assert!(matches!(record, Ok(work::LinkRecord::Unchanged)));
            assert_outcome(&db, "ps1", Outcome::Applied);
        }

        #[test]
        fn foreign_task_link_rolls_back_apply_and_revert() {
            for reverting in [false, true] {
                let db = fixture();
                if reverting {
                    apply(&db);
                }
                db.with_conn(|conn| {
                    conn.execute_batch(
                        "INSERT INTO projects(id) VALUES ('p2');
                         INSERT INTO chat_sessions(id, project_id) VALUES ('chat2', 'p2');",
                    )?;
                    Ok(())
                })
                .unwrap();
                work::add_tasks(
                    &db,
                    "p2",
                    "chat2",
                    "plan2",
                    &[NewTask {
                        task_id: "foreign",
                        title: "T",
                        criterion: None,
                        expects_write: false,
                    }],
                )
                .unwrap();
                let record = |outcome| {
                    work::main_record_task_link(
                        &db,
                        "p2",
                        "chat2",
                        "foreign",
                        LinkKind::ToolCall,
                        "ps1",
                        Some(ToolEffect::Stage),
                        Some(outcome),
                    )
                    .unwrap();
                };
                record(Outcome::Proposed);
                if reverting {
                    record(Outcome::Applied);
                }
                let before = apply_state(&db);
                let foreign = work::list_project_plans(&db, "p2").unwrap();
                let error = if reverting {
                    revert_prose_stage_with_scene_body(&db, revert_payload(1))
                } else {
                    apply_prose_stage_with_scene_body(&db, apply_payload("ps1", 0))
                }
                .unwrap_err();
                assert!(matches!(
                    error.downcast_ref::<Error>(),
                    Some(Error::NotFound)
                ));
                assert_eq!(apply_state(&db), before);
                assert_eq!(work::list_project_plans(&db, "p2").unwrap(), foreign);
                assert!(revert_rows(&db).0.is_empty());
            }
        }

        fn assert_discard_conflict(db: &Database) {
            let before = apply_state(db);
            let plans = work::list_project_plans(db, "p1").unwrap();
            let error = agent_discard_prose_stage_impl(db, stage_id("ps1")).unwrap_err();
            assert!(matches!(
                error.downcast_ref::<Error>(),
                Some(Error::Conflict)
            ));
            assert_eq!(apply_state(db), before);
            assert_eq!(work::list_project_plans(db, "p1").unwrap(), plans);
        }

        #[test]
        fn two_stage_links_roll_back_discard() {
            let db = linked();
            add(&db, "plan", "other");
            link(&db, "other", "ps1", Some(Outcome::Proposed));
            assert_discard_conflict(&db);
        }

        #[test]
        fn discard_rejects_open_and_failed_links_but_preserves_reverted_links() {
            use Outcome::{
                Failed, Pending, PendingApproval, Proposed, Rejected, Reverted, Unknown,
            };
            for (outcome, expected) in [
                (None, Rejected),
                (Some(Pending), Rejected),
                (Some(PendingApproval), Rejected),
                (Some(Proposed), Rejected),
                (Some(Unknown), Rejected),
                (Some(Failed), Rejected),
                (Some(Reverted), Reverted),
            ] {
                let db = fixture();
                link(&db, "task", "ps1", outcome);
                agent_discard_prose_stage_impl(&db, stage_id("ps1")).unwrap();
                assert_eq!(apply_state(&db).2, "discarded");
                assert_outcome(&db, "ps1", expected);
            }
        }

        #[test]
        fn discard_preserves_rejected_but_conflicts_with_applied_or_unrecognized_links() {
            let db = linked();
            link(&db, "task", "ps1", Some(Outcome::Applied));
            assert_discard_conflict(&db);

            let db = linked();
            link(&db, "task", "ps1", Some(Outcome::Rejected));
            assert_discard_preserves_rejected_link(&db);

            let db = linked();
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE session_work_task_links SET outcome = 'unrecognized' WHERE ref_id = 'ps1'",
                    [],
                )?;
                Ok(())
            })
            .unwrap();
            assert_discard_conflict(&db);
        }

        #[test]
        fn discarded_proposal_allows_review_of_replacement() {
            let db = fixture();
            seed_stage(&db, "old", "s1", "proposed");
            link(&db, "task", "old", Some(Outcome::Proposed));
            agent_discard_prose_stage_impl(&db, stage_id("old")).unwrap();
            assert_eq!(
                task(&db).links[0].outcome,
                Some(StoredLinkValue::Known(Outcome::Rejected))
            );
            link(&db, "task", "ps1", Some(Outcome::Proposed));
            agent(&db, Status::Review).unwrap();
            apply(&db);
            main_done(&db);
        }
    }

    #[test]
    fn prose_revert_saves_the_body_and_defers_the_proposal_once() {
        let db = test_db();
        seed_stage(&db, "ps1", "s1", "proposed");
        let apply = apply_payload("ps1", 0);
        apply_prose_stage_with_scene_body(&db, apply.clone()).expect("apply");
        db.execute(
            "UPDATE prose_staging SET updated_at = 'then' WHERE id = 'ps1';",
            &[],
            "run",
        )
        .expect("set known staging timestamp");
        let applied = apply_state(&db);

        let mut input = revert_payload(1);
        input.body.request_id = apply.body.request_id; // Domains must not collide.
        let result = revert_prose_stage_with_scene_body(&db, input.clone()).expect("revert");
        assert_eq!(
            (result.content_version, result.db_transaction_count),
            (2, 1)
        );
        let reverted = apply_state(&db);
        assert_eq!(
            reverted,
            (
                input.body.content_json.clone(),
                2,
                "proposed".into(),
                applied.3 + 2,
                1
            )
        );
        let updated = db
            .execute(
                "SELECT updated_at FROM prose_staging WHERE id = 'ps1'",
                &[],
                "all",
            )
            .expect("read staging timestamp");
        assert_ne!(updated[0]["updated_at"], "then");
        let (flag, events) = revert_rows(&db);
        assert_eq!(flag, vec![json!({"value": "1"})]);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["domain"], "prose");
        assert_eq!(events[0]["entity_type"], "prose_staging");
        assert_eq!(events[0]["entity_id"], "ps1");
        assert_eq!(events[0]["scene_id"], "s1");
        assert_eq!(
            serde_json::from_str::<Value>(events[0]["payload"].as_str().unwrap()).unwrap(),
            json!({"stagingId": "ps1", "sceneId": "s1"})
        );

        let replay = revert_prose_stage_with_scene_body(&db, input.clone()).expect("replay revert");
        assert_eq!(replay.content_version, result.content_version);
        assert_eq!(replay.content_updated_at, result.content_updated_at);
        assert_eq!(replay.db_transaction_count, 0);
        assert_eq!(apply_state(&db), reverted);
        assert_eq!(revert_rows(&db), (flag, events));

        let mut reapply = apply_payload("ps1", 2);
        let error = apply_prose_stage_with_scene_body(&db, reapply.clone())
            .expect_err("automatic reapply must respect deferral");
        assert_eq!(error.to_string(), PROSE_STAGING_DEFERRED);
        assert_eq!(apply_state(&db), reverted);
        reapply.body.origin = NarrativeChangeOrigin::Human;
        apply_prose_stage_with_scene_body(&db, reapply).expect("manual reapply");
        let reapplied = apply_state(&db);
        assert_eq!(reapplied.2, "accepted");
        let late_replay = revert_prose_stage_with_scene_body(&db, input).expect("late replay");
        assert_eq!(late_replay.content_version, result.content_version);
        assert_eq!(late_replay.db_transaction_count, 0);
        assert_eq!(apply_state(&db), reapplied);
    }

    #[test]
    fn prose_revert_rejects_a_stale_version_or_invalid_stage_without_writing() {
        let db = test_db();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id, title) VALUES ('p2', 'Other project');
                 INSERT INTO tree_nodes (id, project_id, node_type, title, content)
                 VALUES ('s2', 'p1', 'scene', 'Other scene', '{}'),
                        ('s3', 'p2', 'scene', 'Other project scene', '{}');",
            )?;
            Ok(())
        })
        .expect("seed other scene and project");
        for (status, stage_scene, stage_project, version, expected) in [
            ("accepted", "s1", "p1", 7, "scene content conflict"),
            (
                "proposed",
                "s1",
                "p1",
                0,
                "staging entry is not in accepted status",
            ),
            (
                "discarded",
                "s1",
                "p1",
                0,
                "staging entry is not in accepted status",
            ),
            (
                "accepted",
                "s2",
                "p1",
                0,
                "staging entry belongs to another scene",
            ),
            (
                "accepted",
                "s3",
                "p2",
                0,
                "staging entry is not in accepted status",
            ),
        ] {
            db.with_conn(|conn| {
                conn.execute("DELETE FROM prose_staging WHERE id = 'ps1'", [])?;
                conn.execute(
                    "INSERT INTO prose_staging
                        (id, project_id, scene_id, proposed_content, base_version, status,
                         source_surface, source_session_id, created_at, updated_at)
                     VALUES ('ps1', ?1, ?2, '{}', 0, ?3, 'mcp', 'proposer', 'then', 'then')",
                    params![stage_project, stage_scene, status],
                )?;
                Ok(())
            })
            .expect("seed proposal");
            let error = revert_prose_stage_with_scene_body(&db, revert_payload(version))
                .expect_err("reject stale or unrelated proposal");
            assert!(error.to_string().starts_with(expected), "{error}");
            assert_eq!(apply_state(&db), untouched(status));
            assert_eq!(revert_rows(&db), (vec![], vec![]));
        }
    }

    #[test]
    fn prose_revert_rolls_back_even_if_the_last_write_fails() {
        let db = test_db();
        seed_stage(&db, "ps1", "s1", "accepted");
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER fail_revert BEFORE INSERT ON change_events
                 WHEN NEW.op_type = 'prose.revert'
                 BEGIN SELECT RAISE(ABORT, 'injected revert failure'); END;",
            )?;
            Ok(())
        })
        .expect("inject failure");
        let error = revert_prose_stage_with_scene_body(&db, revert_payload(0))
            .expect_err("revert event fails");
        assert!(error.to_string().contains("injected revert failure"));
        assert_eq!(apply_state(&db), untouched("accepted"));
        assert_eq!(revert_rows(&db), (vec![], vec![]));
    }

    #[test]
    fn prose_revert_requires_human_origin_and_a_base_version() {
        let db = test_db();
        seed_stage(&db, "ps1", "s1", "accepted");
        let mut unversioned = revert_payload(0);
        unversioned.body.base_version = None;
        assert!(revert_prose_stage_with_scene_body(&db, unversioned).is_err());
        assert!(revert_prose_stage_with_scene_body(&db, apply_payload("ps1", 0)).is_err());
        assert_eq!(apply_state(&db), untouched("accepted"));
        assert_eq!(revert_rows(&db), (vec![], vec![]));
    }

    #[test]
    fn prose_apply_writes_the_body_and_accepts_the_proposal_together() {
        let db = test_db();
        seed_stage(&db, "ps1", "s1", "proposed");
        let input = apply_payload("ps1", 0);

        let result = apply_prose_stage_with_scene_body(&db, input.clone()).expect("apply");
        assert_eq!(result.content_version, 1);
        assert_eq!(result.db_transaction_count, 1);
        let applied = apply_state(&db);
        assert_eq!(
            (applied.0.as_str(), applied.1, applied.2.as_str(), applied.4),
            ("{\"type\":\"doc\"}", 1, "accepted", 1)
        );

        // The same request replays its receipt: nothing is written twice.
        let replay = apply_prose_stage_with_scene_body(&db, input).expect("replay");
        assert_eq!(replay.content_version, 1);
        assert_eq!(replay.db_transaction_count, 0);
        assert_eq!(apply_state(&db), applied);
    }

    #[test]
    fn apply_prose_stage_deferral_blocks_only_automatic_apply() {
        let db = test_db();
        seed_stage(&db, "ps1", "s1", "proposed");
        db.execute(
            "INSERT INTO project_settings (project_id, key, value)
             VALUES ('p1', 'editor.deferredProse.ps1', '1')",
            &[],
            "run",
        )
        .expect("defer proposal");

        let mut input = apply_payload("ps1", 0);
        let error = apply_prose_stage_with_scene_body(&db, input.clone())
            .expect_err("automatic apply of deferred proposal");
        assert_eq!(error.to_string(), "prose staging entry is deferred");
        assert_eq!(apply_state(&db), untouched("proposed"));

        input.body.origin = NarrativeChangeOrigin::Human;
        apply_prose_stage_with_scene_body(&db, input).expect("manual apply");
        let applied = apply_state(&db);
        assert_eq!(
            (applied.0.as_str(), applied.1, applied.2.as_str(), applied.4),
            ("{\"type\":\"doc\"}", 1, "accepted", 1)
        );
    }

    #[test]
    fn prose_apply_writes_nothing_for_a_proposal_that_is_not_proposed() {
        for status in ["accepted", "discarded"] {
            let db = test_db();
            seed_stage(&db, "ps1", "s1", status);
            // A stale base as well: the caller must see "finalized", not a
            // version conflict it would re-apply.
            let error = apply_prose_stage_with_scene_body(&db, apply_payload("ps1", 7))
                .expect_err("finalized proposal");
            assert_eq!(error.to_string(), "staging entry is not in proposed status");
            assert_eq!(apply_state(&db), untouched(status));
        }
        let db = test_db();
        let error = apply_prose_stage_with_scene_body(&db, apply_payload("ps1", 0))
            .expect_err("missing proposal");
        assert_eq!(error.to_string(), "staging entry is not in proposed status");
        assert_eq!(apply_state(&db), untouched("none"));
    }

    #[test]
    fn prose_apply_leaves_the_proposal_proposed_on_a_version_conflict() {
        let db = test_db();
        seed_stage(&db, "ps1", "s1", "proposed");
        let error = apply_prose_stage_with_scene_body(&db, apply_payload("ps1", 7))
            .expect_err("stale base");
        assert!(error.to_string().starts_with("scene content conflict"));
        assert_eq!(apply_state(&db), untouched("proposed"));
    }

    #[test]
    fn prose_apply_rolls_the_body_back_when_the_accept_fails() {
        let db = test_db();
        seed_stage(&db, "ps1", "s1", "proposed");
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER fail_accept BEFORE UPDATE OF status ON prose_staging
                 BEGIN SELECT RAISE(ABORT, 'injected accept failure'); END;",
            )?;
            Ok(())
        })
        .expect("inject failure");
        let error = apply_prose_stage_with_scene_body(&db, apply_payload("ps1", 0))
            .expect_err("accept fails");
        assert!(error.to_string().contains("injected accept failure"));
        assert_eq!(apply_state(&db), untouched("proposed"));
        let spans = db
            .execute(
                "SELECT id FROM authorship_spans WHERE node_id = 's1'",
                &[],
                "all",
            )
            .expect("load spans");
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0]["id"], "old-span");
    }

    #[test]
    fn prose_apply_by_the_author_keeps_the_human_origin() {
        let db = test_db();
        seed_stage(&db, "ps1", "s1", "proposed");
        let mut input = apply_payload("ps1", 0);
        input.body.origin = NarrativeChangeOrigin::Human;

        apply_prose_stage_with_scene_body(&db, input).expect("manual apply");

        let applied = apply_state(&db);
        assert_eq!((applied.1, applied.2.as_str()), (1, "accepted"));
        let origin: String = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT origin FROM narrative_change_transactions",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("load Feed origin");
        assert_eq!(origin, "human");
    }

    #[test]
    fn prose_apply_requires_a_base_version_an_apply_origin_and_the_staged_scene() {
        let db = test_db();
        seed_stage(&db, "ps1", "s1", "proposed");
        let mut unversioned = apply_payload("ps1", 0);
        unversioned.body.base_version = None;
        assert!(apply_prose_stage_with_scene_body(&db, unversioned).is_err());
        for origin in [
            NarrativeChangeOrigin::Import,
            NarrativeChangeOrigin::Undo,
            NarrativeChangeOrigin::Redo,
            NarrativeChangeOrigin::Restore,
            NarrativeChangeOrigin::Migration,
        ] {
            let mut other = apply_payload("ps1", 0);
            other.body.origin = origin;
            assert!(apply_prose_stage_with_scene_body(&db, other).is_err());
        }
        assert!(apply_prose_stage_with_scene_body(&db, apply_payload(" ", 0)).is_err());
        assert_eq!(apply_state(&db), untouched("proposed"));

        let db = test_db();
        db.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, content)
             VALUES ('s2', 'p1', 'scene', 'Other', '{}')",
            &[],
            "run",
        )
        .expect("insert other scene");
        seed_stage(&db, "ps1", "s2", "proposed");
        let error = apply_prose_stage_with_scene_body(&db, apply_payload("ps1", 0))
            .expect_err("proposal of another scene");
        assert!(error.to_string().contains("another scene"));
        assert_eq!(apply_state(&db), untouched("proposed"));
    }

    #[test]
    fn prose_apply_does_not_extend_to_notes() {
        let db = test_db();
        db.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, content)
             VALUES ('n1', 'p1', 'note', 'Note', '{}')",
            &[],
            "run",
        )
        .expect("insert note");
        seed_stage(&db, "ps1", "n1", "proposed");
        let mut input = apply_payload("ps1", 0);
        input.body.scene_id = "n1".into();

        let error = apply_prose_stage_with_scene_body(&db, input).expect_err("note proposal");
        assert!(error.to_string().contains("only be applied to scenes"));
        assert_eq!(apply_state(&db), untouched("proposed"));
    }
}
