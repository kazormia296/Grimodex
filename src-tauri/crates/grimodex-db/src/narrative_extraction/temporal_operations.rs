//! Temporal Constraint Graph (TCG) projections onto existing Scene / Event
//! aggregates: Chronicle metadata patches and story-order materialization.
//!
//! These operations do not own new rows; they patch `tree_nodes` / `events`
//! Chronicle columns under the aggregate's own OCC (`version`), the same
//! invariant every other narrative apply commit patch already enforces.

use grimodex_core::chronicle_time::{
    require_event_date, validate_canonical_chronicle_date_range, ChronicleDateRange,
    ChronicleTimestamp,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::change_feed::{NarrativeChangeEventInput, NarrativeChangeOrigin};

pub(crate) const OP_KIND_SCENE_METADATA_PATCH: &str = "temporal.scene.metadata.patch";
pub(crate) const OP_KIND_EVENT_METADATA_PATCH: &str = "temporal.event.metadata.patch";
pub(crate) const OP_KIND_STORY_ORDER_MATERIALIZE: &str = "temporal.story-order.materialize";

fn default_granularity() -> String {
    "none".to_string()
}

fn default_precision() -> String {
    "exact".to_string()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TemporalChronicleMetadataPatchPayload {
    pub target_id: String,
    pub base_version: i64,
    #[serde(default)]
    pub start_time: Option<i64>,
    #[serde(default)]
    pub start_minute: Option<i64>,
    #[serde(default = "default_granularity")]
    pub start_granularity: String,
    #[serde(default)]
    pub end_time: Option<i64>,
    #[serde(default)]
    pub end_minute: Option<i64>,
    #[serde(default = "default_granularity")]
    pub end_granularity: String,
    #[serde(default = "default_precision")]
    pub precision: String,
}

pub(crate) fn parse_scene_metadata_patch_payload(
    payload: &Value,
) -> anyhow::Result<TemporalChronicleMetadataPatchPayload> {
    let mut value = payload.clone();
    rename_scene_id_to_target_id(&mut value);
    serde_json::from_value(value)
        .map_err(|err| anyhow::anyhow!("invalid temporal.scene.metadata.patch payload: {err}"))
}

pub(crate) fn parse_event_metadata_patch_payload(
    payload: &Value,
) -> anyhow::Result<TemporalChronicleMetadataPatchPayload> {
    let mut value = payload.clone();
    rename_event_id_to_target_id(&mut value);
    serde_json::from_value(value)
        .map_err(|err| anyhow::anyhow!("invalid temporal.event.metadata.patch payload: {err}"))
}

fn rename_scene_id_to_target_id(value: &mut Value) {
    if let Some(obj) = value.as_object_mut() {
        if let Some(scene_id) = obj.remove("sceneId") {
            obj.insert("targetId".to_string(), scene_id);
        }
    }
}

fn rename_event_id_to_target_id(value: &mut Value) {
    if let Some(obj) = value.as_object_mut() {
        if let Some(event_id) = obj.remove("eventId") {
            obj.insert("targetId".to_string(), event_id);
        }
    }
}

fn validate_range(payload: &TemporalChronicleMetadataPatchPayload) -> anyhow::Result<()> {
    validate_canonical_chronicle_date_range(ChronicleDateRange {
        start: ChronicleTimestamp {
            day: payload.start_time,
            minute: payload.start_minute,
            granularity: &payload.start_granularity,
        },
        end: ChronicleTimestamp {
            day: payload.end_time,
            minute: payload.end_minute,
            granularity: &payload.end_granularity,
        },
    })
    .map_err(|err| anyhow::anyhow!("NEX_TEMPORAL_CHRONICLE_INVALID: {err}"))
}

#[derive(Debug, Clone)]
pub(crate) struct TemporalPatchTxResult {
    pub entity_id: String,
    pub version: i64,
    pub after_snapshot: Value,
    pub before_snapshot: Value,
    pub scope_refresh_event: Option<NarrativeChangeEventInput>,
}

pub(crate) fn collect_scene_chronicle_snapshot(
    conn: &Connection,
    scene_id: &str,
) -> anyhow::Result<Value> {
    let raw: String = conn.query_row(
        "SELECT json_object(
            'id', id,
            'startTime', chronicle_start_time,
            'startMinute', chronicle_start_minute,
            'startGranularity', chronicle_start_granularity,
            'endTime', chronicle_end_time,
            'endMinute', chronicle_end_minute,
            'endGranularity', chronicle_end_granularity,
            'precision', chronicle_precision,
            'version', version
         ) FROM tree_nodes WHERE id = ?1",
        params![scene_id],
        |row| row.get(0),
    )?;
    serde_json::from_str(&raw).map_err(Into::into)
}

/// Patch one Scene's Chronicle range (exact-after replace) under `tree_nodes.version` OCC.
pub(crate) fn apply_scene_metadata_patch_in_tx(
    conn: &Connection,
    project_id: &str,
    payload: &TemporalChronicleMetadataPatchPayload,
    now: &str,
) -> anyhow::Result<TemporalPatchTxResult> {
    let live_version: Option<i64> = conn
        .query_row(
            "SELECT version FROM tree_nodes
              WHERE id = ?1 AND project_id = ?2 AND node_type = 'scene'",
            params![payload.target_id, project_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(live_version) = live_version else {
        anyhow::bail!(
            "scene '{}' not found in project '{}'",
            payload.target_id,
            project_id
        );
    };
    if live_version != payload.base_version {
        anyhow::bail!(
            "NEX_TEMPORAL_SCENE_VERSION_MISMATCH: scene '{}' expected version {}, found {}",
            payload.target_id,
            payload.base_version,
            live_version
        );
    }
    validate_range(payload)?;

    let before_snapshot = collect_scene_chronicle_snapshot(conn, &payload.target_id)?;
    let next_version = live_version
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("scene version overflow"))?;
    let updated = conn.execute(
        "UPDATE tree_nodes
            SET chronicle_start_time = ?1,
                chronicle_start_minute = ?2,
                chronicle_start_granularity = ?3,
                chronicle_end_time = ?4,
                chronicle_end_minute = ?5,
                chronicle_end_granularity = ?6,
                chronicle_precision = ?7,
                version = ?8,
                updated_at = ?9
          WHERE id = ?10 AND version = ?11",
        params![
            payload.start_time,
            payload.start_minute,
            payload.start_granularity,
            payload.end_time,
            payload.end_minute,
            payload.end_granularity,
            payload.precision,
            next_version,
            now,
            payload.target_id,
            live_version,
        ],
    )?;
    anyhow::ensure!(
        updated == 1,
        "NEX_TEMPORAL_SCENE_VERSION_MISMATCH: scene '{}' patch conflict",
        payload.target_id
    );
    // Chronicle start/end are not Scope fields: the Scope generation is not
    // advanced. The body Source token advances through `version` above and is
    // delivered by the caller's `scene` feed event (X1-2).
    let after_snapshot = collect_scene_chronicle_snapshot(conn, &payload.target_id)?;
    Ok(TemporalPatchTxResult {
        entity_id: payload.target_id.clone(),
        version: next_version,
        after_snapshot,
        before_snapshot,
        scope_refresh_event: None,
    })
}

pub(crate) fn restore_scene_chronicle_patch(
    conn: &Connection,
    scene_id: &str,
    before_snapshot: &Value,
    expected_after_version: i64,
    now: &str,
) -> anyhow::Result<i64> {
    let live_version: i64 = conn.query_row(
        "SELECT version FROM tree_nodes WHERE id = ?1",
        params![scene_id],
        |row| row.get(0),
    )?;
    if live_version != expected_after_version {
        anyhow::bail!("NEX_COMMIT_SCENE_EDITED: scene '{scene_id}' was modified after commit");
    }
    let next_version = live_version
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("scene version overflow during undo"))?;
    let updated = conn.execute(
        "UPDATE tree_nodes
            SET chronicle_start_time = ?1,
                chronicle_start_minute = ?2,
                chronicle_start_granularity = ?3,
                chronicle_end_time = ?4,
                chronicle_end_minute = ?5,
                chronicle_end_granularity = ?6,
                chronicle_precision = ?7,
                version = ?8,
                updated_at = ?9
          WHERE id = ?10 AND version = ?11",
        params![
            before_snapshot.get("startTime").and_then(Value::as_i64),
            before_snapshot.get("startMinute").and_then(Value::as_i64),
            before_snapshot
                .get("startGranularity")
                .and_then(Value::as_str)
                .unwrap_or("none"),
            before_snapshot.get("endTime").and_then(Value::as_i64),
            before_snapshot.get("endMinute").and_then(Value::as_i64),
            before_snapshot
                .get("endGranularity")
                .and_then(Value::as_str)
                .unwrap_or("none"),
            before_snapshot
                .get("precision")
                .and_then(Value::as_str)
                .unwrap_or("exact"),
            next_version,
            now,
            scene_id,
            live_version,
        ],
    )?;
    anyhow::ensure!(
        updated == 1,
        "NEX_COMMIT_SCENE_EDITED: scene '{scene_id}' restore conflict"
    );
    // Chronicle start/end are not Scope fields: no Scope generation refresh (X1-2).
    Ok(next_version)
}

pub(crate) fn collect_event_chronicle_snapshot(
    conn: &Connection,
    event_id: &str,
) -> anyhow::Result<Value> {
    let raw: String = conn.query_row(
        "SELECT json_object(
            'id', id,
            'startTime', start_time,
            'startMinute', start_minute,
            'startGranularity', start_granularity,
            'endTime', end_time,
            'endMinute', end_minute,
            'endGranularity', end_granularity,
            'precision', precision,
            'dateOrigin', date_origin,
            'version', version
         ) FROM events WHERE id = ?1",
        params![event_id],
        |row| row.get(0),
    )?;
    let mut snapshot: serde_json::Map<String, Value> = serde_json::from_str(&raw)?;
    if snapshot.get("dateOrigin").is_some_and(Value::is_null) {
        snapshot.shift_remove("dateOrigin");
    }
    Ok(Value::Object(snapshot))
}

impl TemporalChronicleMetadataPatchPayload {
    fn matches_dates(&self, snapshot: &Value) -> bool {
        snapshot["startTime"].as_i64() == self.start_time
            && snapshot["startMinute"].as_i64() == self.start_minute
            && snapshot["startGranularity"].as_str() == Some(self.start_granularity.as_str())
            && snapshot["endTime"].as_i64() == self.end_time
            && snapshot["endMinute"].as_i64() == self.end_minute
            && snapshot["endGranularity"].as_str() == Some(self.end_granularity.as_str())
    }

    /// Only an exact retransmission of an undated range can generate system-owned fields.
    pub(super) fn needs_system_date(
        &self,
        conn: &Connection,
        project: &str,
    ) -> anyhow::Result<bool> {
        if require_event_date(self.start_time, &self.start_granularity).is_ok() {
            return Ok(false);
        }
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM events WHERE project_id = ?1 AND id = ?2 AND version = ?3)",
            params![project, self.target_id, self.base_version], |row| row.get(0),
        )?;
        if !exists {
            return Ok(false);
        }
        let snapshot = collect_event_chronicle_snapshot(conn, &self.target_id)?;
        if !self.matches_dates(&snapshot) {
            return Ok(false);
        }
        if snapshot["precision"].as_str() != Some(self.precision.as_str()) {
            require_event_date(self.start_time, &self.start_granularity)?;
        }
        Ok(true)
    }
}

/// Patch one Event's Chronicle range (exact-after replace) under `events.version` OCC.
pub(crate) fn apply_event_metadata_patch_in_tx(
    conn: &Connection,
    project_id: &str,
    payload: &TemporalChronicleMetadataPatchPayload,
    now: &str,
    repair: Option<crate::chronicle_date_migration::DateRepair>,
) -> anyhow::Result<TemporalPatchTxResult> {
    let live_version: Option<i64> = conn
        .query_row(
            "SELECT version FROM events WHERE id = ?1 AND project_id = ?2",
            params![payload.target_id, project_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(live_version) = live_version else {
        anyhow::bail!(
            "event '{}' not found in project '{}'",
            payload.target_id,
            project_id
        );
    };
    if live_version != payload.base_version {
        anyhow::bail!(
            "NEX_TEMPORAL_EVENT_VERSION_MISMATCH: event '{}' expected version {}, found {}",
            payload.target_id,
            payload.base_version,
            live_version
        );
    }
    let before_snapshot = collect_event_chronicle_snapshot(conn, &payload.target_id)?;
    let mut patch = payload.clone();
    if let Some(repair) = repair {
        anyhow::ensure!(
            payload.matches_dates(&before_snapshot)
                && before_snapshot["precision"].as_str() == Some(payload.precision.as_str()),
            "event date changed after provisional placement"
        );
        let range = repair.range(ChronicleTimestamp {
            day: payload.end_time,
            minute: payload.end_minute,
            granularity: &payload.end_granularity,
        });
        patch.start_time = range.start.day;
        patch.start_minute = range.start.minute;
        patch.start_granularity = range.start.granularity.into();
        patch.end_time = range.end.day;
        patch.end_minute = range.end.minute;
        patch.end_granularity = range.end.granularity.into();
        if let Some(precision) = repair.precision() {
            patch.precision = precision.into();
        }
    } else {
        require_event_date(payload.start_time, &payload.start_granularity)?;
        if !payload.matches_dates(&before_snapshot) {
            validate_range(payload)?;
        }
    }
    let date_origin_assignment = if matches!(
        repair,
        Some(crate::chronicle_date_migration::DateRepair::Provisional(_))
    ) {
        ", date_origin = 'app-provisional'"
    } else if !payload.matches_dates(&before_snapshot)
        || payload.precision != before_snapshot["precision"].as_str().unwrap_or("exact")
    {
        ", date_origin = NULL"
    } else {
        ""
    };
    let next_version = live_version
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("event version overflow"))?;
    let updated = conn.execute(
        &format!(
            "UPDATE events
            SET start_time = ?1,
                start_minute = ?2,
                start_granularity = ?3,
                end_time = ?4,
                end_minute = ?5,
                end_granularity = ?6,
                precision = ?7{date_origin_assignment},
                version = ?8,
                updated_at = ?9
          WHERE id = ?10 AND version = ?11"
        ),
        params![
            patch.start_time,
            patch.start_minute,
            patch.start_granularity,
            patch.end_time,
            patch.end_minute,
            patch.end_granularity,
            patch.precision,
            next_version,
            now,
            payload.target_id,
            live_version,
        ],
    )?;
    anyhow::ensure!(
        updated == 1,
        "NEX_TEMPORAL_EVENT_VERSION_MISMATCH: event '{}' patch conflict",
        payload.target_id
    );
    let after_snapshot = collect_event_chronicle_snapshot(conn, &payload.target_id)?;
    Ok(TemporalPatchTxResult {
        entity_id: payload.target_id.clone(),
        version: next_version,
        after_snapshot,
        before_snapshot,
        scope_refresh_event: None,
    })
}

pub(crate) fn restore_event_chronicle_patch(
    conn: &Connection,
    event_id: &str,
    before_snapshot: &Value,
    expected_after_version: i64,
    now: &str,
) -> anyhow::Result<i64> {
    let live_version: i64 = conn.query_row(
        "SELECT version FROM events WHERE id = ?1",
        params![event_id],
        |row| row.get(0),
    )?;
    if live_version != expected_after_version {
        anyhow::bail!("NEX_COMMIT_EVENT_EDITED: event '{event_id}' was modified after commit");
    }
    let next_version = live_version
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("event version overflow during undo"))?;
    let updated = conn.execute(
        "UPDATE events
            SET start_time = ?1,
                start_minute = ?2,
                start_granularity = ?3,
                end_time = ?4,
                end_minute = ?5,
                end_granularity = ?6,
                precision = ?7,
                date_origin = ?8,
                version = ?9,
                updated_at = ?10
          WHERE id = ?11 AND version = ?12",
        params![
            before_snapshot.get("startTime").and_then(Value::as_i64),
            before_snapshot.get("startMinute").and_then(Value::as_i64),
            before_snapshot
                .get("startGranularity")
                .and_then(Value::as_str)
                .unwrap_or("none"),
            before_snapshot.get("endTime").and_then(Value::as_i64),
            before_snapshot.get("endMinute").and_then(Value::as_i64),
            before_snapshot
                .get("endGranularity")
                .and_then(Value::as_str)
                .unwrap_or("none"),
            before_snapshot
                .get("precision")
                .and_then(Value::as_str)
                .unwrap_or("exact"),
            before_snapshot.get("dateOrigin").and_then(Value::as_str),
            next_version,
            now,
            event_id,
            live_version,
        ],
    )?;
    anyhow::ensure!(
        updated == 1,
        "NEX_COMMIT_EVENT_EDITED: event '{event_id}' restore conflict"
    );
    Ok(next_version)
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemporalScenePatchPayload {
    pub request_id: String,
    pub session_id: String,
    pub event_uid: String,
    pub origin: NarrativeChangeOrigin,
    #[serde(default)]
    pub original_transaction_id: Option<String>,
    #[serde(default)]
    pub undo_journal_id: Option<String>,
    pub project_id: String,
    pub target_id: String,
    pub base_version: i64,
    #[serde(default)]
    pub story_time_order: Option<String>,
    #[serde(default)]
    pub story_time_label: Option<String>,
    #[serde(default)]
    pub start_time: Option<i64>,
    #[serde(default)]
    pub start_minute: Option<i64>,
    #[serde(default = "default_granularity")]
    pub start_granularity: String,
    #[serde(default)]
    pub end_time: Option<i64>,
    #[serde(default)]
    pub end_minute: Option<i64>,
    #[serde(default = "default_granularity")]
    pub end_granularity: String,
    #[serde(default = "default_precision")]
    pub precision: String,
}

pub(crate) fn collect_scene_temporal_snapshot(
    conn: &Connection,
    project_id: &str,
    scene_id: &str,
) -> anyhow::Result<Value> {
    let raw: String = conn
        .query_row(
            "SELECT json_object(
                'id', id,
                'storyTimeOrder', story_time_order,
                'storyTimeLabel', story_time_label,
                'startTime', chronicle_start_time,
                'startMinute', chronicle_start_minute,
                'startGranularity', chronicle_start_granularity,
                'endTime', chronicle_end_time,
                'endMinute', chronicle_end_minute,
                'endGranularity', chronicle_end_granularity,
                'precision', chronicle_precision,
                'version', version
             ) FROM tree_nodes
             WHERE id = ?1 AND project_id = ?2 AND node_type = 'scene'",
            params![scene_id, project_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| anyhow::anyhow!("scene '{scene_id}' not found in project '{project_id}'"))?;
    serde_json::from_str(&raw).map_err(Into::into)
}

/// Human scene temporal metadata write. This is the typed Native boundary for
/// UI story-order and Chronicle edits; all protected columns advance together
/// under the scene row's single OCC version.
pub(crate) fn apply_scene_temporal_patch_in_tx(
    conn: &Connection,
    project_id: &str,
    payload: &TemporalScenePatchPayload,
    now: &str,
) -> anyhow::Result<(Value, Option<NarrativeChangeEventInput>)> {
    let live_version: Option<i64> = conn
        .query_row(
            "SELECT version FROM tree_nodes
              WHERE id = ?1 AND project_id = ?2 AND node_type = 'scene'",
            params![payload.target_id, project_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(live_version) = live_version else {
        anyhow::bail!(
            "scene '{}' not found in project '{}'",
            payload.target_id,
            project_id
        );
    };
    anyhow::ensure!(
        live_version == payload.base_version,
        "NEX_TEMPORAL_SCENE_VERSION_MISMATCH: scene '{}' expected version {}, found {}",
        payload.target_id,
        payload.base_version,
        live_version
    );
    validate_range(&TemporalChronicleMetadataPatchPayload {
        target_id: payload.target_id.clone(),
        base_version: payload.base_version,
        start_time: payload.start_time,
        start_minute: payload.start_minute,
        start_granularity: payload.start_granularity.clone(),
        end_time: payload.end_time,
        end_minute: payload.end_minute,
        end_granularity: payload.end_granularity.clone(),
        precision: payload.precision.clone(),
    })?;
    let story_time_order_before = read_story_time_order(conn, &payload.target_id)?;
    let next_version = live_version
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("scene version overflow"))?;
    let updated = conn.execute(
        "UPDATE tree_nodes
            SET story_time_order = ?1,
                story_time_label = ?2,
                chronicle_start_time = ?3,
                chronicle_start_minute = ?4,
                chronicle_start_granularity = ?5,
                chronicle_end_time = ?6,
                chronicle_end_minute = ?7,
                chronicle_end_granularity = ?8,
                chronicle_precision = ?9,
                version = ?10,
                updated_at = ?11
          WHERE id = ?12 AND project_id = ?13 AND version = ?14",
        params![
            payload.story_time_order,
            payload.story_time_label,
            payload.start_time,
            payload.start_minute,
            payload.start_granularity,
            payload.end_time,
            payload.end_minute,
            payload.end_granularity,
            payload.precision,
            next_version,
            now,
            payload.target_id,
            project_id,
            live_version,
        ],
    )?;
    anyhow::ensure!(
        updated == 1,
        "NEX_TEMPORAL_SCENE_VERSION_MISMATCH: scene '{}' patch conflict",
        payload.target_id
    );
    // Only a real storyTimeOrder change moves the Scene in the Scope's reading
    // order. storyTimeLabel and the Chronicle range advance the body Source
    // token (`version`) but not the Scope generation (X1-2).
    let scope_refresh_event = if story_time_order_before == payload.story_time_order {
        None
    } else {
        Some(super::refresh_scene_scope_source_token_in_tx(
            conn,
            project_id,
            &payload.target_id,
            now,
        )?)
    };
    Ok((
        serde_json::json!({
            "sceneId": payload.target_id,
            "version": next_version,
            "updatedAt": now,
        }),
        scope_refresh_event,
    ))
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TemporalStoryOrderMaterializePayload {
    pub scene_id: String,
    pub base_version: i64,
    pub story_time_order: String,
    #[serde(default)]
    pub story_time_label: Option<String>,
}

pub(crate) fn parse_story_order_materialize_payload(
    payload: &Value,
) -> anyhow::Result<TemporalStoryOrderMaterializePayload> {
    serde_json::from_value(payload.clone())
        .map_err(|err| anyhow::anyhow!("invalid temporal.story-order.materialize payload: {err}"))
}

pub(crate) fn collect_scene_story_order_snapshot(
    conn: &Connection,
    scene_id: &str,
) -> anyhow::Result<Value> {
    let raw: String = conn.query_row(
        "SELECT json_object(
            'id', id,
            'storyTimeOrder', story_time_order,
            'storyTimeLabel', story_time_label,
            'version', version
         ) FROM tree_nodes WHERE id = ?1",
        params![scene_id],
        |row| row.get(0),
    )?;
    serde_json::from_str(&raw).map_err(Into::into)
}

/// Materialize the solver's derived reading-order projection onto
/// `tree_nodes.story_time_order` / `story_time_label` under OCC. The STN
/// solver itself is out of scope; this only persists its output.
pub(crate) fn apply_story_order_materialize_in_tx(
    conn: &Connection,
    project_id: &str,
    payload: &TemporalStoryOrderMaterializePayload,
    now: &str,
) -> anyhow::Result<TemporalPatchTxResult> {
    let live_version: Option<i64> = conn
        .query_row(
            "SELECT version FROM tree_nodes
              WHERE id = ?1 AND project_id = ?2 AND node_type = 'scene'",
            params![payload.scene_id, project_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(live_version) = live_version else {
        anyhow::bail!(
            "scene '{}' not found in project '{}'",
            payload.scene_id,
            project_id
        );
    };
    if live_version != payload.base_version {
        anyhow::bail!(
            "NEX_TEMPORAL_SCENE_VERSION_MISMATCH: scene '{}' expected version {}, found {}",
            payload.scene_id,
            payload.base_version,
            live_version
        );
    }

    let before_snapshot = collect_scene_story_order_snapshot(conn, &payload.scene_id)?;
    let next_version = live_version
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("scene version overflow"))?;
    let updated = conn.execute(
        "UPDATE tree_nodes
            SET story_time_order = ?1,
                story_time_label = ?2,
                version = ?3,
                updated_at = ?4
          WHERE id = ?5 AND version = ?6",
        params![
            payload.story_time_order,
            payload.story_time_label,
            next_version,
            now,
            payload.scene_id,
            live_version,
        ],
    )?;
    anyhow::ensure!(
        updated == 1,
        "NEX_TEMPORAL_SCENE_VERSION_MISMATCH: scene '{}' story-order conflict",
        payload.scene_id
    );
    // Advance the Scope generation only when storyTimeOrder really changed; a
    // label-only materialize moves only the body Source token (X1-2).
    let scope_refresh_event = if before_snapshot
        .get("storyTimeOrder")
        .and_then(Value::as_str)
        == Some(payload.story_time_order.as_str())
    {
        None
    } else {
        Some(super::refresh_scene_scope_source_token_in_tx(
            conn,
            project_id,
            &payload.scene_id,
            now,
        )?)
    };
    let after_snapshot = collect_scene_story_order_snapshot(conn, &payload.scene_id)?;
    Ok(TemporalPatchTxResult {
        entity_id: payload.scene_id.clone(),
        version: next_version,
        after_snapshot,
        before_snapshot,
        scope_refresh_event,
    })
}

pub(crate) fn restore_scene_story_order_patch(
    conn: &Connection,
    scene_id: &str,
    before_snapshot: &Value,
    expected_after_version: i64,
    now: &str,
) -> anyhow::Result<(i64, Option<NarrativeChangeEventInput>)> {
    let live_version: i64 = conn.query_row(
        "SELECT version FROM tree_nodes WHERE id = ?1",
        params![scene_id],
        |row| row.get(0),
    )?;
    if live_version != expected_after_version {
        anyhow::bail!("NEX_COMMIT_SCENE_EDITED: scene '{scene_id}' was modified after commit");
    }
    let story_time_order_before = read_story_time_order(conn, scene_id)?;
    let story_time_order_restored = before_snapshot
        .get("storyTimeOrder")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let next_version = live_version
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("scene version overflow during undo"))?;
    let updated = conn.execute(
        "UPDATE tree_nodes
            SET story_time_order = ?1,
                story_time_label = ?2,
                version = ?3,
                updated_at = ?4
          WHERE id = ?5 AND version = ?6",
        params![
            before_snapshot
                .get("storyTimeOrder")
                .and_then(Value::as_str),
            before_snapshot
                .get("storyTimeLabel")
                .and_then(Value::as_str),
            next_version,
            now,
            scene_id,
            live_version,
        ],
    )?;
    anyhow::ensure!(
        updated == 1,
        "NEX_COMMIT_SCENE_EDITED: scene '{scene_id}' restore conflict"
    );
    // The Scope generation moves only when storyTimeOrder really changed back.
    let scope_refresh_event = if story_time_order_before == story_time_order_restored {
        None
    } else {
        Some(super::refresh_scene_scope_source_token_for_scene_in_tx(
            conn, scene_id, now,
        )?)
    };
    Ok((next_version, scope_refresh_event))
}

fn read_story_time_order(conn: &Connection, scene_id: &str) -> anyhow::Result<Option<String>> {
    conn.query_row(
        "SELECT story_time_order FROM tree_nodes WHERE id = ?1",
        params![scene_id],
        |row| row.get(0),
    )
    .map_err(Into::into)
}

/// OCC for `project_calendar.version`, checked once at commit start whenever
/// the plan carries a calendar-dependent Temporal operation. A missing
/// calendar row reads as version 0 (its `DEFAULT`).
pub(crate) fn ensure_calendar_version(
    conn: &Connection,
    project_id: &str,
    expected_version: i64,
) -> anyhow::Result<()> {
    let live_version: i64 = conn
        .query_row(
            "SELECT version FROM project_calendar WHERE project_id = ?1",
            params![project_id],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or(0);
    if live_version != expected_version {
        anyhow::bail!(
            "NEX_TEMPORAL_CALENDAR_VERSION_MISMATCH: project '{project_id}' expected calendar version {expected_version}, found {live_version}"
        );
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn event_granularity_repair_keeps_date_origin_empty() -> anyhow::Result<()> {
    let db = crate::Database::new(std::path::Path::new(":memory:"))?;
    db.migrate()?;
    db.with_conn(|conn| {
        let project: String = conn.query_row("SELECT id FROM projects LIMIT 1", [], |r| r.get(0))?;
        conn.execute(
            "INSERT INTO events (id, project_id, start_time, start_granularity, precision, date_origin)
             VALUES ('event', ?1, 5, 'none', 'exact', NULL)",
            [&project],
        )?;
        let payload = parse_event_metadata_patch_payload(&serde_json::json!({
            "eventId": "event", "baseVersion": 0, "startTime": 5, "startGranularity": "none"
        }))?;
        apply_event_metadata_patch_in_tx(
            conn,
            &project,
            &payload,
            "t1",
            Some(crate::chronicle_date_migration::DateRepair::StartGranularity(
                grimodex_core::chronicle_time::ChronicleTimestamp {
                    day: Some(5),
                    minute: None,
                    granularity: "day",
                },
            )),
        )?;
        let origin: Option<String> = conn.query_row(
            "SELECT date_origin FROM events WHERE id = 'event'", [], |row| row.get(0))?;
        assert_eq!(origin, None);
        Ok(())
    })
}

#[cfg(test)]
#[test]
fn event_chronicle_patch_restores_captured_date_origin() -> anyhow::Result<()> {
    let db = crate::Database::new(std::path::Path::new(":memory:"))?;
    db.migrate()?;
    db.with_conn(|conn| {
        let project: String = conn.query_row("SELECT id FROM projects LIMIT 1", [], |r| r.get(0))?;
        conn.execute(
            "INSERT INTO events (id, project_id, start_time, start_granularity, precision, date_origin)
             VALUES ('event', ?1, 5, 'day', 'unknown', 'app-provisional')",
            [&project],
        )?;
        let payload = parse_event_metadata_patch_payload(&serde_json::json!({
            "eventId": "event", "baseVersion": 0, "startTime": 9, "startGranularity": "day"
        }))?;
        let patch = apply_event_metadata_patch_in_tx(conn, &project, &payload, "t1", None)?;
        assert_eq!(patch.before_snapshot["dateOrigin"], "app-provisional");
        assert!(patch.after_snapshot.get("dateOrigin").is_none());
        conn.execute("UPDATE events SET date_origin = NULL WHERE id = 'event'", [])?;
        let legacy = collect_event_chronicle_snapshot(conn, "event")?;
        assert!(legacy.get("dateOrigin").is_none());
        let version = restore_event_chronicle_patch(conn, "event", &patch.before_snapshot, patch.version, "t2")?;
        let restored = collect_event_chronicle_snapshot(conn, "event")?;
        assert_eq!(restored["startTime"], 5);
        assert_eq!(restored["precision"], "unknown");
        assert_eq!(restored["dateOrigin"], "app-provisional");
        restore_event_chronicle_patch(conn, "event", &legacy, version, "t3")?;
        assert!(collect_event_chronicle_snapshot(conn, "event")?.get("dateOrigin").is_none());
        Ok(())
    })
}
