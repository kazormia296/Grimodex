use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::{Duration, Instant};

use anyhow::Context;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::Database;

const GENESIS_HASH_HEX: &str = "0000000000000000000000000000000000000000000000000000000000000000";
const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppendChangeEvent {
    pub event_uid: String,
    pub scene_id: Option<String>,
    pub domain: String,
    pub op_type: String,
    pub entity_type: Option<String>,
    pub entity_id: Option<String>,
    pub payload: String,
    pub timestamp: i64,
}

/// Renderer-facing append batches are intentionally not an authority for the
/// timelapse coverage proof. A coverage row is consumed as proof that a body
/// prefix is durable; accepting it through the generic route would let a
/// caller suppress the authoritative body snapshot with a forged payload.
/// Keep this check at the shared Rust boundary so Electron/N-API and the
/// legacy Tauri command cannot drift.
pub fn reject_renderer_timelapse_coverage(events: &[AppendChangeEvent]) -> anyhow::Result<()> {
    if events
        .iter()
        .any(|event| event.domain == "timelapse-internal" && event.op_type == "doc.step.coverage")
    {
        anyhow::bail!(
            "TIMELAPSE_COVERAGE_RESERVED: renderer append batches cannot create Native-owned coverage"
        );
    }
    Ok(())
}

thread_local! {
    static RENDERER_AUTHORITY_CONTEXT: std::cell::RefCell<Option<Value>> =
        const { std::cell::RefCell::new(None) };
}

struct RendererAuthorityContextGuard {
    previous: Option<Value>,
}

impl Drop for RendererAuthorityContextGuard {
    fn drop(&mut self) {
        RENDERER_AUTHORITY_CONTEXT.with(|slot| {
            slot.replace(self.previous.take());
        });
    }
}

/// Run a Native renderer writer with its validated authority context attached
/// to the current DB worker thread. The low-level Change Event append point
/// uses this context as a final defense so domain writers that build a compact
/// audit payload cannot accidentally drop the C1.5 authority evidence.
pub fn with_renderer_authority_context<T>(context: Value, operation: impl FnOnce() -> T) -> T {
    RENDERER_AUTHORITY_CONTEXT.with(|slot| {
        let previous = slot.replace(Some(context));
        let _guard = RendererAuthorityContextGuard { previous };
        operation()
    })
}

pub(crate) fn without_renderer_authority_context<T>(operation: impl FnOnce() -> T) -> T {
    RENDERER_AUTHORITY_CONTEXT.with(|slot| {
        let previous = slot.replace(None);
        let _guard = RendererAuthorityContextGuard { previous };
        operation()
    })
}

/// Native の writer が検証を通した承認だけを置く欄。renderer の文脈は型
/// （`RendererCanonicalWriteContext`）を通るので、この欄を持ち込めない。
pub(crate) const NATIVE_HUMAN_APPROVAL_KEY: &str = "nativeHumanApproval";

fn authority_evidence(context: &Value) -> Value {
    let route = context
        .get("authorityRoute")
        .cloned()
        .unwrap_or(Value::Null);
    let caller = context.get("caller").cloned().unwrap_or(Value::Null);
    let origin = context.get("origin").cloned().unwrap_or(Value::Null);
    let controls = context
        .get("controls")
        .cloned()
        .unwrap_or_else(|| Value::Array(Vec::new()));
    let protected = context
        .get("writesAuthorityProtectedField")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut evidence = json!({
        "validated": true,
        "status": "validated",
        "authorityRoute": route,
        "caller": caller,
        "origin": origin,
        "callerAllowlisted": true,
        "originRouteMatched": true,
        "requiredControlsValidated": true,
        "fieldAuthorityValidated": !protected
            || controls
                .as_array()
                .is_some_and(|values| values.iter().any(|value| value == "field-authority")),
        "replayLineageValidated": context.get("authorityRoute")
            == Some(&Value::String("history-replay".to_string())),
        "controls": controls,
    });
    if let Some(provenance) = context.get("provenance") {
        if !provenance.is_null() {
            evidence["provenance"] = provenance.clone();
        }
    }
    if let Some(authority_session_id) = context.get("authoritySessionId") {
        evidence["authoritySessionId"] = authority_session_id.clone();
    }
    if let Some(approval) = context.get(NATIVE_HUMAN_APPROVAL_KEY) {
        evidence["humanApproval"] = approval.clone();
    }
    evidence
}

/// Replace the renderer-controlled portion of a canonical audit payload with
/// the context selected and validated at the Native boundary.
pub fn annotate_authority_event(event: &AppendChangeEvent) -> AppendChangeEvent {
    let Some(context) = RENDERER_AUTHORITY_CONTEXT.with(|slot| slot.borrow().clone()) else {
        return event.clone();
    };
    let parsed = serde_json::from_str::<Value>(&event.payload)
        .unwrap_or_else(|_| json!({ "rawPayload": event.payload }));
    let mut authority_payload = match parsed {
        Value::Object(object) => Value::Object(object),
        payload => json!({ "payload": payload }),
    };
    let object = authority_payload
        .as_object_mut()
        .expect("authority payload is always an object");
    object.insert(
        "authorityRoute".to_string(),
        context
            .get("authorityRoute")
            .cloned()
            .unwrap_or(Value::Null),
    );
    object.insert(
        "authorityCaller".to_string(),
        context.get("caller").cloned().unwrap_or(Value::Null),
    );
    object.insert(
        "authorityEvidence".to_string(),
        authority_evidence(&context),
    );
    AppendChangeEvent {
        payload: authority_payload.to_string(),
        ..event.clone()
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppendResult {
    pub inserted_count: usize,
    pub tail_sequence: i64,
    pub tail_hash: String,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
struct HashInput<'a> {
    project_id: &'a str,
    scene_id: Option<&'a str>,
    domain: &'a str,
    op_type: &'a str,
    entity_type: Option<&'a str>,
    entity_id: Option<&'a str>,
    payload: &'a str,
    session_id: &'a str,
    sequence: i64,
    timestamp: i64,
    prev_hash: &'a str,
}

fn canonical_serialize_event(input: HashInput<'_>) -> anyhow::Result<Vec<u8>> {
    serde_json::to_vec(&input).context("serialize change event hash body")
}

fn compute_event_hash_hex(input: HashInput<'_>) -> anyhow::Result<String> {
    let body = canonical_serialize_event(input)?;
    Ok(hex::encode(Sha256::digest(body)))
}

fn current_tail(conn: &Connection, project_id: &str) -> anyhow::Result<(i64, String)> {
    Ok(conn
        .query_row(
            "SELECT sequence, hash
             FROM change_events
             WHERE project_id = ?
             ORDER BY sequence DESC
             LIMIT 1",
            params![project_id],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?
        .unwrap_or_else(|| (0, GENESIS_HASH_HEX.to_string())))
}

fn event_uid_exists(conn: &Connection, project_id: &str, event_uid: &str) -> anyhow::Result<bool> {
    Ok(conn
        .query_row(
            "SELECT 1
             FROM change_events
             WHERE project_id = ? AND event_uid = ?
             LIMIT 1",
            params![project_id, event_uid],
            |row| row.get::<_, i64>(0),
        )
        .optional()?
        .is_some())
}

fn live_scene_id(
    conn: &Connection,
    project_id: &str,
    scene_id: Option<&str>,
) -> anyhow::Result<Option<String>> {
    let Some(scene_id) = scene_id else {
        return Ok(None);
    };
    let exists = conn
        .query_row(
            "SELECT 1 FROM tree_nodes WHERE id = ? AND project_id = ? LIMIT 1",
            params![scene_id, project_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()?
        .is_some();
    Ok(exists.then(|| scene_id.to_string()))
}

pub fn append_change_events_in_tx(
    conn: &Connection,
    project_id: &str,
    session_id: &str,
    events: &[AppendChangeEvent],
) -> anyhow::Result<AppendResult> {
    let authority_events = events
        .iter()
        .map(annotate_authority_event)
        .collect::<Vec<_>>();
    // Idempotent resend handling. A committed-but-rejected flush is re-sent by
    // the webview, possibly *merged* with new events queued meanwhile
    // (`state.queue = batch.concat(state.queue)`). Skipping the whole batch on
    // the first uid would silently drop those new events, so we filter
    // per-event and append only the genuinely-new suffix.
    //
    // Fast path: if the first event is new, the whole batch is new — events are
    // appended atomically and in order, so an already-present uid can only be a
    // committed prefix from a resend. Only then do we pay the per-event lookup.
    let first_present = match authority_events.first() {
        Some(first) => {
            anyhow::ensure!(!first.event_uid.is_empty(), "eventUid is required");
            event_uid_exists(conn, project_id, &first.event_uid)?
        }
        None => false,
    };

    let (mut sequence, mut prev_hash) = current_tail(conn, project_id)?;
    let mut inserted_count = 0usize;
    for event in &authority_events {
        anyhow::ensure!(!event.event_uid.is_empty(), "eventUid is required");
        if first_present && event_uid_exists(conn, project_id, &event.event_uid)? {
            continue;
        }
        sequence += 1;
        let scene_id = live_scene_id(conn, project_id, event.scene_id.as_deref())?;
        let hash = compute_event_hash_hex(HashInput {
            project_id,
            scene_id: scene_id.as_deref(),
            domain: &event.domain,
            op_type: &event.op_type,
            entity_type: event.entity_type.as_deref(),
            entity_id: event.entity_id.as_deref(),
            payload: &event.payload,
            session_id,
            sequence,
            timestamp: event.timestamp,
            prev_hash: &prev_hash,
        })?;
        conn.execute(
            "INSERT INTO change_events
             (event_uid, project_id, scene_id, domain, op_type, entity_type,
              entity_id, payload, session_id, sequence, timestamp, prev_hash, hash)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                event.event_uid.as_str(),
                project_id,
                scene_id.as_deref(),
                event.domain.as_str(),
                event.op_type.as_str(),
                event.entity_type.as_deref(),
                event.entity_id.as_deref(),
                event.payload.as_str(),
                session_id,
                sequence,
                event.timestamp,
                prev_hash.as_str(),
                hash.as_str(),
            ],
        )?;
        prev_hash = hash;
        inserted_count += 1;
    }

    Ok(AppendResult {
        inserted_count,
        tail_sequence: sequence,
        tail_hash: prev_hash,
    })
}

pub fn append_change_events(
    conn: &Connection,
    project_id: &str,
    session_id: &str,
    events: &[AppendChangeEvent],
) -> anyhow::Result<AppendResult> {
    conn.busy_timeout(BUSY_TIMEOUT)?;
    conn.execute_batch("BEGIN IMMEDIATE")?;
    let result = append_change_events_in_tx(conn, project_id, session_id, events);
    match result {
        Ok(result) => {
            if let Err(err) = conn.execute_batch("COMMIT") {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(err.into());
            }
            Ok(result)
        }
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(err)
        }
    }
}

struct SceneRefRepairRow {
    project_id: String,
    event_uid: Option<String>,
    domain: String,
    op_type: String,
    entity_type: Option<String>,
    entity_id: Option<String>,
    payload: String,
    session_id: String,
    sequence: i64,
    timestamp: i64,
    prev_hash: String,
    hash: String,
}

impl SceneRefRepairRow {
    fn matches_hash(&self, scene_id: Option<&str>) -> anyhow::Result<bool> {
        Ok(compute_event_hash_hex(HashInput {
            project_id: &self.project_id,
            scene_id,
            domain: &self.domain,
            op_type: &self.op_type,
            entity_type: self.entity_type.as_deref(),
            entity_id: self.entity_id.as_deref(),
            payload: &self.payload,
            session_id: &self.session_id,
            sequence: self.sequence,
            timestamp: self.timestamp,
            prev_hash: &self.prev_hash,
        })? == self.hash)
    }
}

fn readable_scene_ref_value<T>(value: rusqlite::Result<T>) -> rusqlite::Result<Option<T>> {
    match value {
        Ok(value) => Ok(Some(value)),
        Err(
            rusqlite::Error::Utf8Error(..)
            | rusqlite::Error::InvalidColumnType(..)
            | rusqlite::Error::IntegralValueOutOfRange(..)
            | rusqlite::Error::FromSqlConversionFailure(..),
        ) => Ok(None),
        Err(error) => Err(error),
    }
}

type UnresolvedSceneRef = (Option<String>, Option<i64>);

fn scan_missing_scene_refs(
    conn: &Connection,
    mut visit: impl FnMut(i64, Result<SceneRefRepairRow, UnresolvedSceneRef>) -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    let mut statement = conn.prepare(
        "SELECT id, project_id, event_uid, domain, op_type, entity_type,
                entity_id, payload, session_id, sequence, timestamp, prev_hash, hash
           FROM change_events NOT INDEXED
          WHERE id >= ?1 AND scene_id IS NULL AND scene_ref IS NULL
          ORDER BY id LIMIT 32",
    )?;
    let mut start = i64::MIN;
    loop {
        // Page by row ID and finish stepping the SELECT before writing its table.
        let rows = statement
            .query_map([start], |row| {
                let id: i64 = row.get(0)?;
                let decoded = readable_scene_ref_value((|| {
                    Ok(SceneRefRepairRow {
                        project_id: row.get(1)?,
                        event_uid: row.get(2)?,
                        domain: row.get(3)?,
                        op_type: row.get(4)?,
                        entity_type: row.get(5)?,
                        entity_id: row.get(6)?,
                        payload: row.get(7)?,
                        session_id: row.get(8)?,
                        sequence: row.get(9)?,
                        timestamp: row.get(10)?,
                        prev_hash: row.get(11)?,
                        hash: row.get(12)?,
                    })
                })())?;
                let decoded = match decoded {
                    Some(decoded) => Ok(decoded),
                    None => Err((
                        readable_scene_ref_value(row.get(1))?,
                        readable_scene_ref_value(row.get(9))?,
                    )),
                };
                Ok((id, decoded))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let next = rows.last().and_then(|(id, _)| id.checked_add(1));
        for (id, row) in rows {
            visit(id, row)?;
        }
        let Some(next) = next else {
            return Ok(());
        };
        start = next;
    }
}

/// Project IDs and sequences of rows that fail the NULL-scene hash or could
/// not be decoded. Unreadable IDs or sequences are reported as `None`.
/// The length is the unresolved count, in row-ID order from one read snapshot.
pub fn unresolved_change_event_scene_refs(
    conn: &Connection,
) -> anyhow::Result<Vec<(Option<String>, Option<i64>)>> {
    let read = conn
        .is_autocommit()
        .then(|| {
            rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Deferred)
        })
        .transpose()?;
    let mut unresolved = Vec::new();
    scan_missing_scene_refs(conn, |_, row| {
        match row {
            Ok(row) if !row.matches_hash(None)? => {
                unresolved.push((Some(row.project_id), Some(row.sequence)));
            }
            Err(identity) => unresolved.push(identity),
            Ok(_) => {}
        }
        Ok(())
    })?;
    if let Some(read) = read {
        read.commit()?;
    }
    Ok(unresolved)
}

// (d)/(f) share one extraction of the project's journal.
const SCENE_REF_UNDO_CANDIDATES: &str = "WITH journal AS MATERIALIZED (
         SELECT change_event_uid, entity_id,
                CASE WHEN json_valid(before_json) THEN before_json END AS body
           FROM undo_journal
          WHERE project_id = ?1
     )
     SELECT change_event_uid, entity_id FROM journal WHERE typeof(entity_id) = 'text'
     UNION ALL
     SELECT change_event_uid, json_extract(body, '$.rootId')
       FROM journal WHERE json_type(body, '$.rootId') = 'text'
     UNION ALL
     SELECT change_event_uid, json_extract(CASE WHEN n.type = 'object' THEN n.value END, '$.id')
       FROM journal, json_each(body, '$.nodes') n
      WHERE json_type(body, '$.nodes') = 'array'
        AND json_type(CASE WHEN n.type = 'object' THEN n.value END, '$.id') = 'text'";

// `node.delete` and `scene.delete` are the names published releases wrote
// (DR-HSR-14); `deletions` is materialized so `change_events` is scanned once.
const SCENE_REF_PROJECT_POOL: &str =
    "WITH deletions AS MATERIALIZED (
         SELECT CASE WHEN json_valid(payload) THEN payload END AS body
           FROM change_events
          WHERE project_id = ?1
            AND op_type IN ('tree.node.delete', 'node.delete', 'scene.delete')
     ), trash AS (
         SELECT CASE WHEN json_valid(payload) THEN payload END AS body
           FROM trash_items WHERE project_id = ?1
     ), snapshots AS (
         SELECT id FROM project_snapshots WHERE project_id = ?1
     ), versions AS (
         SELECT e.version_id FROM snapshots s JOIN project_snapshot_entries e ON e.snapshot_id = s.id
         UNION
         SELECT n.body_version_id FROM snapshots s JOIN project_snapshot_tree_nodes n ON n.snapshot_id = s.id
         UNION
         SELECT n.body_version_id FROM snapshots s JOIN project_snapshot_codex_entries n ON n.snapshot_id = s.id
         UNION
         SELECT n.body_version_id FROM snapshots s JOIN project_snapshot_snippets n ON n.snapshot_id = s.id
     )
     SELECT DISTINCT source, candidate FROM (
         SELECT 'e' AS source, json_extract(body, '$.id') AS candidate
           FROM deletions WHERE json_type(body, '$.id') = 'text'
         UNION ALL
         SELECT 'e', json_extract(body, '$.rootId')
           FROM deletions WHERE json_type(body, '$.rootId') = 'text'
         UNION ALL
         SELECT 'e', j.value FROM deletions, json_each(body, '$.deletedIds') j
          WHERE json_type(body, '$.deletedIds') = 'array' AND j.type = 'text'
         UNION ALL
         SELECT 'g', json_extract(body, '$.originalId') FROM trash
          WHERE json_type(body, '$.originalId') = 'text'
         UNION ALL
         SELECT 'h', n.node_id FROM snapshots s
           JOIN project_snapshot_tree_nodes n ON n.snapshot_id = s.id
         UNION ALL
         SELECT 'h', n.scene_id FROM snapshots s
           JOIN project_snapshot_snippets n ON n.snapshot_id = s.id
         UNION ALL
         SELECT 'h', v.entity_id FROM versions s
           JOIN content_versions v ON v.id = s.version_id WHERE v.entity_type IN ('scene', 'note')
         UNION ALL
         SELECT 'i', entity_id FROM state_snapshots
          WHERE project_id = ?1 AND domain = 'editor' AND entity_type = 'scene'
         UNION ALL
         SELECT 'j', scene_id FROM nir1_chat_input_captures WHERE project_id = ?1
         UNION ALL
         SELECT 'k', id FROM tree_nodes WHERE project_id = ?1
     ) WHERE typeof(candidate) = 'text' ORDER BY source";

type SceneRefUndoCandidates = HashMap<Option<String>, Vec<String>>;

fn scene_ref_undo_candidates<'a>(
    conn: &Connection,
    cache: &'a mut HashMap<String, SceneRefUndoCandidates>,
    project_id: &str,
) -> anyhow::Result<&'a SceneRefUndoCandidates> {
    use std::collections::hash_map::Entry;

    match cache.entry(project_id.to_owned()) {
        Entry::Occupied(entry) => Ok(entry.into_mut()),
        Entry::Vacant(entry) => {
            let mut statement = conn.prepare_cached(SCENE_REF_UNDO_CANDIDATES)?;
            let mut rows = statement.query([project_id])?;
            let mut candidates = SceneRefUndoCandidates::new();
            while let Some(row) = rows.next()? {
                if let Some(candidate) = readable_scene_ref_value(row.get::<_, String>(1))? {
                    // Candidates with no readable link still belong to the project pool.
                    let uid = readable_scene_ref_value(row.get::<_, Option<String>>(0))?.flatten();
                    candidates.entry(uid).or_default().push(candidate);
                }
            }
            Ok(entry.insert(candidates))
        }
    }
}

fn load_scene_ref_pool(
    conn: &Connection,
    project_id: &str,
    undo: &SceneRefUndoCandidates,
) -> anyhow::Result<BTreeMap<String, String>> {
    let mut pool = BTreeMap::new();
    // Undo is collected first. Keep that attribution if another source has the same ID.
    for candidate in undo.values().flatten() {
        pool.entry(candidate.clone())
            .or_insert_with(|| "f".to_owned());
    }
    let mut source_sizes = BTreeMap::from([("f".to_owned(), pool.len())]);
    let mut statement = conn.prepare_cached(SCENE_REF_PROJECT_POOL)?;
    let mut rows = statement.query([project_id])?;
    while let Some(row) = rows.next()? {
        if let Some(candidate) = readable_scene_ref_value(row.get::<_, String>(1))? {
            let source: String = row.get(0)?;
            *source_sizes.entry(source.clone()).or_default() += 1;
            pool.entry(candidate).or_insert(source);
        }
    }
    tracing::debug!(
        target: "scene_ref_repair",
        pool_size = pool.len(), ?source_sizes,
        "collected scene-reference candidates for one project"
    );
    Ok(pool)
}

fn first_matching_scene_ref(
    conn: &Connection,
    row: &SceneRefRepairRow,
    seen: &mut HashSet<String>,
    undo_cache: &mut HashMap<String, SceneRefUndoCandidates>,
) -> anyhow::Result<Option<(String, &'static str)>> {
    let mut try_candidate = |candidate: &str, source: &'static str| -> anyhow::Result<_> {
        if seen.contains(candidate) {
            return Ok(None);
        }
        seen.insert(candidate.to_owned());
        Ok(row
            .matches_hash(Some(candidate))?
            .then(|| (candidate.to_owned(), source)))
    };
    // (a) and (b): entity_id and every string value, including scalar payloads.
    if let Some(candidate) = row.entity_id.as_deref() {
        if let Some(matched) = try_candidate(candidate, "a")? {
            return Ok(Some(matched));
        }
    }
    let mut statement = conn.prepare_cached(
        "SELECT atom FROM json_tree(CASE WHEN json_valid(?1) THEN ?1 END) WHERE type = 'text'",
    )?;
    let mut rows = statement.query([&row.payload])?;
    while let Some(candidate) = rows.next()? {
        let Some(candidate) = readable_scene_ref_value(candidate.get::<_, String>(0))? else {
            continue;
        };
        if let Some(matched) = try_candidate(&candidate, "b")? {
            return Ok(Some(matched));
        }
    }
    let Some(uid) = row.event_uid.as_deref() else {
        return Ok(None);
    };
    // (c) uses the UNIQUE index on (project_id, canonical_change_event_uid, event_ordinal).
    let mut statement = conn.prepare_cached(
        "WITH linked AS (
             SELECT CASE WHEN json_valid(object_key_json) THEN object_key_json END AS body
               FROM narrative_change_events
              WHERE project_id = ?1 AND canonical_change_event_uid = ?2
         )
         SELECT json_extract(body, '$.sceneId') FROM linked
          WHERE json_type(body, '$.sceneId') = 'text'",
    )?;
    let mut rows = statement.query((row.project_id.as_str(), uid))?;
    while let Some(candidate) = rows.next()? {
        let Some(candidate) = readable_scene_ref_value(candidate.get::<_, String>(0))? else {
            continue;
        };
        if let Some(matched) = try_candidate(&candidate, "c")? {
            return Ok(Some(matched));
        }
    }
    // (d) reuses the project's journal, which has no index on change_event_uid.
    let undo = scene_ref_undo_candidates(conn, undo_cache, &row.project_id)?;
    if let Some(candidates) = undo.get(&row.event_uid) {
        for candidate in candidates {
            if let Some(matched) = try_candidate(candidate, "d")? {
                return Ok(Some(matched));
            }
        }
    }
    Ok(None)
}

#[derive(Debug, Default)]
struct SceneRefRepairCounts {
    n0: usize,
    n1: usize,
    n2: usize,
    by_row: usize,
    by_pool: usize,
    n2c: usize,
    row_candidate_hashes: usize,
    pool_candidate_hashes: usize,
    scene_id: usize,
    scene_ref: usize,
}

/// HSR/1 data repair. The migration owns rollback and the completion markers.
pub(crate) fn repair_change_event_scene_refs(conn: &Connection) -> anyhow::Result<()> {
    let started = Instant::now();
    let mut by_domain = BTreeMap::<String, SceneRefRepairCounts>::new();
    let mut restored_by_source = BTreeMap::<String, usize>::new();
    let mut unreadable_rows = 0;
    let mut undo_cache = HashMap::new();
    let mut pools = BTreeMap::new();
    // The writer takes any node of the project as `scene_id` (a note too), so a
    // reference goes back to the column under the same condition.
    let mut live_scene =
        conn.prepare("SELECT EXISTS(SELECT 1 FROM tree_nodes WHERE id = ?1 AND project_id = ?2)")?;
    let mut update = conn.prepare(
        "UPDATE change_events SET scene_id = ?2, scene_ref = ?3
          WHERE id = ?1 AND scene_id IS NULL AND scene_ref IS NULL",
    )?;
    scan_missing_scene_refs(conn, |id, row| {
        let Ok(row) = row else {
            unreadable_rows += 1;
            return Ok(());
        };
        let counts = by_domain.entry(row.domain.clone()).or_default();
        counts.n0 += 1;
        if row.matches_hash(None)? {
            counts.n1 += 1;
            return Ok(());
        }
        counts.n2 += 1;
        let mut seen = HashSet::new();
        let matched = first_matching_scene_ref(conn, &row, &mut seen, &mut undo_cache)?;
        counts.row_candidate_hashes += seen.len();
        let (candidate, source) = if let Some((candidate, source)) = matched {
            counts.by_row += 1;
            (candidate, source.to_owned())
        } else {
            let pool = match pools.entry(row.project_id.clone()) {
                std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::btree_map::Entry::Vacant(entry) => {
                    let undo = scene_ref_undo_candidates(conn, &mut undo_cache, &row.project_id)?;
                    entry.insert(load_scene_ref_pool(conn, &row.project_id, undo)?)
                }
            };
            let mut matched = None;
            for (candidate, source) in pool.iter().filter(|(id, _)| !seen.contains(*id)) {
                counts.pool_candidate_hashes += 1;
                if row.matches_hash(Some(candidate))? {
                    matched = Some((candidate.clone(), source.clone()));
                    break;
                }
            }
            let Some(matched) = matched else {
                counts.n2c += 1;
                return Ok(());
            };
            counts.by_pool += 1;
            matched
        };
        let is_live: bool = live_scene.query_row((&candidate, &row.project_id), |r| r.get(0))?;
        let (scene_id, scene_ref) = if is_live {
            counts.scene_id += 1;
            (Some(candidate.as_str()), None)
        } else {
            counts.scene_ref += 1;
            (None, Some(candidate.as_str()))
        };
        anyhow::ensure!(
            update.execute((id, scene_id, scene_ref))? == 1,
            "change event scene reference repair did not update the selected row"
        );
        *restored_by_source.entry(source).or_default() += 1;
        Ok(())
    })?;
    let n2c = unreadable_rows + by_domain.values().map(|counts| counts.n2c).sum::<usize>();
    tracing::debug!(
        target: "scene_ref_repair",
        repair_us = started.elapsed().as_micros() as u64, ?by_domain, n2c, unreadable_rows,
        ?restored_by_source,
        "finished scene-reference repair"
    );
    Ok(())
}

/// Every value a project snapshot restore parks starts with this root; the
/// rest names the snapshot: its id
/// (`__grimodex_restore_park_<snapshotId>__<value>`), or for
/// `change_events.scene_id` a short mark of the id.
pub(crate) const RESTORE_PARK_ROOT: &str = "__grimodex_restore_park_";

/// The values a restore of one snapshot parks: a range of strings that all
/// start with `prefix`. A parked value is `<prefix><original value>`; "is it
/// parked" is a range test (`>= prefix AND < upper`, never LIKE), and
/// `original_from` is where the original value starts (`substr`, 1-based,
/// counted in characters like SQLite does). This is the one place that builds
/// a window.
pub(crate) struct ParkWindow {
    pub(crate) prefix: String,
    /// Smallest string above every string that starts with `prefix`.
    pub(crate) upper: String,
    pub(crate) original_from: i64,
}

impl ParkWindow {
    /// The window of every parked column except `change_events.scene_id`.
    pub(crate) fn for_snapshot(snapshot_id: &str) -> Self {
        Self::with_prefix(format!("{RESTORE_PARK_ROOT}{snapshot_id}__"))
    }

    /// The window of `change_events.scene_id`. Every row of the history carries
    /// the prefix for the length of a restore, so the snapshot id is replaced by
    /// a short mark of it: the first eight hex characters of the SHA-256 of the
    /// whole id (確認 147). The root is the same, so the refusal of reserved ids
    /// and the capture trigger's range still cover it. Two snapshots may share a
    /// mark; their restores never see each other's rows, because no parked value
    /// outlives the transaction that made it.
    fn for_change_events(snapshot_id: &str) -> Self {
        let digest = hex::encode(Sha256::digest(snapshot_id.as_bytes()));
        Self::with_prefix(format!("{RESTORE_PARK_ROOT}{}__", &digest[..8]))
    }

    fn with_prefix(prefix: String) -> Self {
        let upper = Self::upper_of(&prefix);
        let original_from = prefix.chars().count() as i64 + 1;
        Self {
            prefix,
            upper,
            original_from,
        }
    }

    /// The range of every value that starts with the root, for any snapshot:
    /// an id in it would be taken for a parked value, so the restore refuses
    /// such an id before it writes anything.
    pub(crate) fn reserved_range() -> (&'static str, String) {
        (RESTORE_PARK_ROOT, Self::upper_of(RESTORE_PARK_ROOT))
    }

    /// The prefix ends in `_` (0x5F); the next character, '`' (0x60), makes the
    /// smallest string above every string that starts with the prefix.
    fn upper_of(prefix: &str) -> String {
        let mut upper = prefix.to_string();
        upper.pop();
        upper.push('`');
        upper
    }
}

/// The `change_events` writes made by snapshot restore (DR-SRX-9, 確認 115・131).
/// The schema migration separately repairs references lost before HSR/1.
///
/// A project snapshot restore deletes the scenes of the Body scope and puts
/// them back, and `change_events.scene_id` (`ON DELETE SET NULL`) would lose
/// the scene of every row meanwhile. The column is an input of the row's hash,
/// so a row that lost it no longer verifies. For the length of one restore the
/// column of this project's rows is set aside as `<prefix><scene id>` and put
/// back afterwards.
///
/// What this can write, and nothing else:
/// - `park`: `scene_id` becomes `<prefix> || scene_id`, for the rows whose
///   scene is one of the project's scenes;
/// - `restore`: a parked value becomes the scene id it was made from when that
///   scene exists. When it does not, that id is saved in `scene_ref` and
///   `scene_id` becomes NULL (確認 131 Q9).
///
/// `scene_ref` is written only for those rows. No other column is read into a
/// write, no value other than "the parked value, with or without the prefix"
/// or NULL can be produced, and the caller never passes a string (the prefix
/// is built here from the snapshot id, [`ParkWindow::for_change_events`]).
/// Rows are never inserted or deleted.
pub(crate) struct RestoreSceneIdParking {
    window: ParkWindow,
}

impl RestoreSceneIdParking {
    pub(crate) fn for_snapshot(snapshot_id: &str) -> Self {
        Self {
            window: ParkWindow::for_change_events(snapshot_id),
        }
    }

    pub(crate) fn park(&self, conn: &Connection, project_id: &str) -> anyhow::Result<usize> {
        Ok(conn.execute(
            "UPDATE change_events
                SET scene_id = ?1 || scene_id
              WHERE project_id = ?2
                AND scene_id IN (SELECT id FROM tree_nodes WHERE project_id = ?2)",
            params![self.window.prefix, project_id],
        )?)
    }

    /// Put the parked values back and return how many were saved in `scene_ref`
    /// because their scene is gone.
    pub(crate) fn restore(&self, conn: &Connection) -> anyhow::Result<usize> {
        conn.execute(
            "UPDATE change_events
                SET scene_id = substr(scene_id, ?3)
              WHERE scene_id >= ?1 AND scene_id < ?2
                AND EXISTS (
                    SELECT 1 FROM tree_nodes
                     WHERE tree_nodes.id = substr(change_events.scene_id, ?3)
                )",
            params![
                self.window.prefix,
                self.window.upper,
                self.window.original_from
            ],
        )?;
        Ok(conn.execute(
            "UPDATE change_events
                SET scene_ref = substr(scene_id, ?3), scene_id = NULL
              WHERE scene_id >= ?1 AND scene_id < ?2",
            params![
                self.window.prefix,
                self.window.upper,
                self.window.original_from
            ],
        )?)
    }

    /// Rows that still carry a parked value (must be 0 before commit).
    pub(crate) fn remaining(&self, conn: &Connection) -> anyhow::Result<i64> {
        Ok(conn.query_row(
            "SELECT COUNT(*) FROM change_events
              WHERE scene_id >= ?1 AND scene_id < ?2",
            params![self.window.prefix, self.window.upper],
            |row| row.get::<_, i64>(0),
        )?)
    }
}

impl Database {
    /// Append events received through a renderer-facing command. The generic
    /// low-level append remains available to trusted Native/MCP writers, while
    /// this boundary rejects the proof namespace before opening a transaction.
    pub fn append_renderer_change_events(
        &self,
        project_id: &str,
        session_id: &str,
        events: &[AppendChangeEvent],
    ) -> anyhow::Result<AppendResult> {
        reject_renderer_timelapse_coverage(events)?;
        self.append_change_events(project_id, session_id, events)
    }

    pub fn append_change_events(
        &self,
        project_id: &str,
        session_id: &str,
        events: &[AppendChangeEvent],
    ) -> anyhow::Result<AppendResult> {
        self.with_conn(|conn| append_change_events(conn, project_id, session_id, events))
    }
}

#[cfg(test)]
pub(crate) use tests::assert_chain_ok;

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use std::path::Path;
    use std::sync::{Arc, Barrier};
    use std::thread;

    use rusqlite::Connection;

    use super::*;

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct HashVector {
        name: String,
        body: HashVectorBody,
        expected_hash_hex: String,
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct HashVectorBody {
        project_id: String,
        scene_id: Option<String>,
        domain: String,
        op_type: String,
        entity_type: Option<String>,
        entity_id: Option<String>,
        payload: String,
        session_id: String,
        sequence: i64,
        timestamp: i64,
        prev_hash: String,
    }

    #[derive(Debug)]
    struct StoredEvent {
        project_id: String,
        scene_id: Option<String>,
        domain: String,
        op_type: String,
        entity_type: Option<String>,
        entity_id: Option<String>,
        payload: String,
        session_id: String,
        sequence: i64,
        timestamp: i64,
        prev_hash: String,
        hash: String,
    }

    fn event(uid: &str, scene_id: Option<&str>, timestamp: i64) -> AppendChangeEvent {
        AppendChangeEvent {
            event_uid: uid.to_string(),
            scene_id: scene_id.map(str::to_string),
            domain: "editor".to_string(),
            op_type: "step".to_string(),
            entity_type: Some("scene".to_string()),
            entity_id: scene_id.map(str::to_string),
            payload: format!("{{\"uid\":\"{uid}\"}}"),
            timestamp,
        }
    }

    /// M13 guard (DB health audit 2026-07): the in-app writer (this module) and
    /// the MCP writer (`grimodex_core::change_events`) are two copies of the
    /// same canonical serialization + hash chain that write to the *same*
    /// change_events table. If they ever diverge, chain verification breaks.
    /// This locks them: append the same events through both and require an
    /// identical tail hash, so a future edit that drifts one copy fails CI.
    #[test]
    fn in_app_and_core_writers_agree_on_hash_chain() {
        let events = [
            event("uid-1", None, 1),
            event("uid-2", None, 2),
            event("uid-3", None, 3),
        ];
        let core_events: Vec<grimodex_core::change_events::AppendChangeEvent> = events
            .iter()
            .map(|e| grimodex_core::change_events::AppendChangeEvent {
                event_uid: e.event_uid.clone(),
                scene_id: e.scene_id.clone(),
                domain: e.domain.clone(),
                op_type: e.op_type.clone(),
                entity_type: e.entity_type.clone(),
                entity_id: e.entity_id.clone(),
                payload: e.payload.clone(),
                timestamp: e.timestamp,
            })
            .collect();

        // setup_conn() already seeds project 'p'.
        let conn_a = setup_conn();
        let a = append_change_events(&conn_a, "p", "session-1", &events).unwrap();

        let conn_b = setup_conn();
        let b = grimodex_core::change_events::append_change_events(
            &conn_b,
            "p",
            "session-1",
            &core_events,
        )
        .unwrap();

        assert_eq!(
            a.tail_hash, b.tail_hash,
            "in-app and core change-event writers diverged on the hash chain"
        );
        assert_eq!(a.tail_sequence, b.tail_sequence);
    }

    fn setup_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "PRAGMA foreign_keys=ON;
             CREATE TABLE projects (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL
             );
             CREATE TABLE tree_nodes (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                node_type TEXT NOT NULL,
                title TEXT NOT NULL
             );
             CREATE TABLE change_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                event_uid TEXT,
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                scene_id TEXT REFERENCES tree_nodes(id) ON DELETE SET NULL,
                domain TEXT NOT NULL,
                op_type TEXT NOT NULL,
                entity_type TEXT,
                entity_id TEXT,
                payload TEXT NOT NULL,
                session_id TEXT NOT NULL,
                sequence INTEGER NOT NULL,
                timestamp INTEGER NOT NULL,
                prev_hash TEXT NOT NULL,
                hash TEXT NOT NULL,
                scene_ref TEXT
             );
             CREATE UNIQUE INDEX uq_change_events_project_seq
                ON change_events(project_id, sequence);
             CREATE UNIQUE INDEX uq_change_events_project_uid
                ON change_events(project_id, event_uid);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO projects (id, title) VALUES ('p', 'Project')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title)
             VALUES ('scene-1', 'p', 'scene', 'Scene 1')",
            [],
        )
        .unwrap();
        conn
    }

    fn open_file_conn(path: &Path) -> Connection {
        let conn = Connection::open(path).unwrap();
        conn.busy_timeout(BUSY_TIMEOUT).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=NORMAL;
             PRAGMA foreign_keys=ON;",
        )
        .unwrap();
        conn
    }

    fn stored_events(conn: &Connection, project_id: &str) -> Vec<StoredEvent> {
        let mut stmt = conn
            .prepare(
                "SELECT project_id, COALESCE(scene_id, scene_ref), domain, op_type, entity_type, entity_id,
                        payload, session_id, sequence, timestamp, prev_hash, hash
                 FROM change_events
                 WHERE project_id = ?1
                 ORDER BY sequence",
            )
            .unwrap();
        stmt.query_map([project_id], |row| {
            Ok(StoredEvent {
                project_id: row.get(0)?,
                scene_id: row.get(1)?,
                domain: row.get(2)?,
                op_type: row.get(3)?,
                entity_type: row.get(4)?,
                entity_id: row.get(5)?,
                payload: row.get(6)?,
                session_id: row.get(7)?,
                sequence: row.get(8)?,
                timestamp: row.get(9)?,
                prev_hash: row.get(10)?,
                hash: row.get(11)?,
            })
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
    }

    pub(crate) fn assert_chain_ok(conn: &Connection, project_id: &str) {
        let events = stored_events(conn, project_id);
        let mut previous: Option<String> = None;
        for (idx, event) in events.iter().enumerate() {
            assert_eq!(event.sequence, idx as i64 + 1);
            if let Some(previous) = &previous {
                assert_eq!(&event.prev_hash, previous);
            } else {
                assert_eq!(event.prev_hash, GENESIS_HASH_HEX);
            }
            let recomputed = compute_event_hash_hex(HashInput {
                project_id: &event.project_id,
                scene_id: event.scene_id.as_deref(),
                domain: &event.domain,
                op_type: &event.op_type,
                entity_type: event.entity_type.as_deref(),
                entity_id: event.entity_id.as_deref(),
                payload: &event.payload,
                session_id: &event.session_id,
                sequence: event.sequence,
                timestamp: event.timestamp,
                prev_hash: &event.prev_hash,
            })
            .unwrap();
            assert_eq!(event.hash, recomputed);
            previous = Some(event.hash.clone());
        }
    }

    #[test]
    fn scene_ref_trigger_uses_the_park_window_and_ignores_parked_old_values() {
        use grimodex_core::workspace_schema::CHANGE_EVENTS_SCENE_REF_CAPTURE_SQL;

        let (root, upper) = ParkWindow::reserved_range();
        assert_eq!(root, RESTORE_PARK_ROOT);
        assert!(CHANGE_EVENTS_SCENE_REF_CAPTURE_SQL.contains(&format!(
            "(OLD.scene_id < '{root}' OR OLD.scene_id >= '{upper}')"
        )));

        let db = crate::test_support::current_schema_memory().expect("migrated schema");
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id, title) VALUES ('p', 'Test');
                 INSERT INTO tree_nodes (id, project_id, node_type) VALUES
                    ('stays', 'p', 'scene'), ('gone', 'p', 'scene'), ('legacy', 'p', 'scene');",
            )?;
            append_change_events(
                conn,
                "p",
                "s",
                &[
                    event("stays", Some("stays"), 1),
                    event("gone", Some("gone"), 2),
                    event("legacy", Some("legacy"), 3),
                ],
            )?;
            let count_refs = |conn: &Connection| -> rusqlite::Result<i64> {
                conn.query_row(
                    "SELECT COUNT(*) FROM change_events WHERE scene_ref IS NOT NULL",
                    [],
                    |r| r.get(0),
                )
            };
            let parking = RestoreSceneIdParking::for_snapshot("snap__雪");
            assert!(parking
                .park(conn, "p")
                .expect_err("undeferred FK must reject parking")
                .to_string()
                .contains("FOREIGN KEY constraint failed"));
            let tx = conn.unchecked_transaction()?;
            tx.pragma_update(None, "defer_foreign_keys", true)?;
            assert_eq!(parking.park(&tx, "p")?, 3);
            assert_eq!(count_refs(&tx)?, 0, "parking does not write scene_ref");
            tx.execute_batch(
                "DELETE FROM tree_nodes WHERE project_id = 'p';
                              INSERT INTO tree_nodes (id, project_id, node_type)
                              VALUES ('stays', 'p', 'scene');",
            )?;
            assert_eq!(count_refs(&tx)?, 0, "DELETE does not capture parked values");
            // The pre-HSR/1 second UPDATE only cleared the parked scene_id.
            tx.execute(
                "UPDATE change_events SET scene_id = NULL WHERE event_uid = 'legacy'",
                [],
            )?;
            assert_eq!(
                count_refs(&tx)?,
                0,
                "clearing a parked value does not capture it"
            );
            assert_eq!(parking.restore(&tx)?, 1);
            assert_eq!(parking.remaining(&tx)?, 0);
            let rows = tx
                .prepare("SELECT scene_id, scene_ref FROM change_events ORDER BY sequence")?
                .query_map([], |r| {
                    Ok((
                        r.get::<_, Option<String>>(0)?,
                        r.get::<_, Option<String>>(1)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(
                rows,
                [
                    (Some("stays".into()), None),
                    (None, Some("gone".into())),
                    (None, None)
                ]
            );
            tx.commit()?;
            Ok(())
        })
        .expect("exercise each parking update");
    }

    #[test]
    fn the_change_events_window_is_a_short_mark_of_the_whole_snapshot_id() {
        // Two ids that differ only in their last character (a long common head,
        // as time-ordered ids have) get unrelated marks.
        let first = "0190b2f4-7a11-7c3e-9f00-1d2e3f4a5b60";
        let second = "0190b2f4-7a11-7c3e-9f00-1d2e3f4a5b61";
        let window = ParkWindow::for_change_events(first);
        let other = ParkWindow::for_change_events(second);
        assert_ne!(window.prefix, other.prefix);
        for window in [&window, &other] {
            assert!(window.prefix.starts_with(RESTORE_PARK_ROOT));
            assert!(window.prefix.ends_with("__"));
            assert_eq!(window.prefix.len(), RESTORE_PARK_ROOT.len() + 8 + 2);
            assert_eq!(window.original_from, window.prefix.len() as i64 + 1);
        }
        // The two windows do not overlap, and both lie inside the reserved root.
        assert!(window.upper <= other.prefix || other.upper <= window.prefix);
        let (root, upper) = ParkWindow::reserved_range();
        assert!(window.prefix.as_str() >= root && window.upper <= upper);
        // The other parked columns keep the whole id.
        assert_eq!(
            ParkWindow::for_snapshot(first).prefix,
            format!("{RESTORE_PARK_ROOT}{first}__")
        );
    }

    #[test]
    fn a_parking_touches_only_its_own_rows_even_when_another_snapshot_shares_the_mark() {
        // These two ids share a mark (found by search).
        let (first, second) = ("snapshot-9070", "snapshot-54801");
        assert_eq!(
            ParkWindow::for_change_events(first).prefix,
            ParkWindow::for_change_events(second).prefix
        );
        // A value another restore's window would hold. A healthy database never
        // has one; it is written here to see that it is left alone.
        let foreign = format!(
            "{}elsewhere",
            ParkWindow::for_change_events("another-snapshot").prefix
        );

        let db = crate::test_support::current_schema_memory().expect("migrated schema");
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id, title) VALUES ('p', 'One'), ('q', 'Two');
                 INSERT INTO tree_nodes (id, project_id, node_type) VALUES
                    ('here', 'p', 'scene'), ('there', 'q', 'scene');",
            )?;
            append_change_events(conn, "p", "s", &[event("here", Some("here"), 1)])?;
            append_change_events(conn, "q", "s", &[event("there", Some("there"), 1)])?;
            conn.execute_batch("PRAGMA foreign_keys = OFF")?;
            conn.execute(
                "INSERT INTO change_events (project_id, scene_id, domain, op_type, payload,
                    session_id, sequence, timestamp, prev_hash, hash, event_uid)
                 SELECT 'q', ?1, domain, op_type, payload, session_id, 2, timestamp,
                        prev_hash, hash, 'orphan'
                   FROM change_events WHERE event_uid = 'there'",
                [&foreign],
            )?;
            conn.execute_batch("PRAGMA foreign_keys = ON")?;
            let rows = |conn: &Connection| -> rusqlite::Result<Vec<(String, Option<String>)>> {
                conn.prepare("SELECT event_uid, scene_id FROM change_events ORDER BY event_uid")?
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect()
            };
            let before = rows(conn)?;
            for snapshot in [first, second] {
                let parking = RestoreSceneIdParking::for_snapshot(snapshot);
                let tx = conn.unchecked_transaction()?;
                tx.pragma_update(None, "defer_foreign_keys", true)?;
                assert_eq!(parking.park(&tx, "p")?, 1);
                // The value the parking really writes: the shared mark, which
                // is the first eight hex characters of SHA-256 of either id.
                let parked: String = tx.query_row(
                    "SELECT scene_id FROM change_events WHERE event_uid = 'here'",
                    [],
                    |r| r.get(0),
                )?;
                assert_eq!(parked, format!("{RESTORE_PARK_ROOT}03981b6c__here"));
                assert_eq!(parking.remaining(&tx)?, 1);
                assert_eq!(parking.restore(&tx)?, 0);
                assert_eq!(parking.remaining(&tx)?, 0);
                tx.commit()?;
                assert_eq!(rows(conn)?, before, "restore of {snapshot}");
            }
            assert_chain_ok(conn, "p");
            Ok(())
        })
        .expect("park and restore twice");
    }

    #[test]
    fn golden_hash_vectors_match_js_fixture() {
        let raw = include_str!("../../../../src/features/timelapse/hash-vectors.json");
        let vectors: Vec<HashVector> = serde_json::from_str(raw).unwrap();
        for vector in vectors {
            let body = vector.body;
            let hash = compute_event_hash_hex(HashInput {
                project_id: &body.project_id,
                scene_id: body.scene_id.as_deref(),
                domain: &body.domain,
                op_type: &body.op_type,
                entity_type: body.entity_type.as_deref(),
                entity_id: body.entity_id.as_deref(),
                payload: &body.payload,
                session_id: &body.session_id,
                sequence: body.sequence,
                timestamp: body.timestamp,
                prev_hash: &body.prev_hash,
            })
            .unwrap();
            assert_eq!(hash, vector.expected_hash_hex, "{}", vector.name);
        }
    }

    #[test]
    fn append_allocates_monotone_sequence_and_chain() {
        let conn = setup_conn();
        let result = append_change_events(
            &conn,
            "p",
            "session-1",
            &[event("uid-1", Some("scene-1"), 1), event("uid-2", None, 2)],
        )
        .unwrap();

        assert_eq!(result.inserted_count, 2);
        assert_eq!(result.tail_sequence, 2);
        assert_chain_ok(&conn, "p");
    }

    #[test]
    fn renderer_append_rejects_native_owned_coverage_namespace() {
        let mut forged = event("coverage-forged", None, 1);
        forged.domain = "timelapse-internal".to_string();
        forged.op_type = "doc.step.coverage".to_string();
        let error = reject_renderer_timelapse_coverage(&[forged]).unwrap_err();
        assert!(error.to_string().contains("TIMELAPSE_COVERAGE_RESERVED"));

        let ordinary = event("ordinary", None, 1);
        assert!(reject_renderer_timelapse_coverage(&[ordinary]).is_ok());
    }

    #[test]
    fn append_dedupes_resent_batch_by_first_event_uid() {
        let conn = setup_conn();
        let batch = [event("uid-1", Some("scene-1"), 1), event("uid-2", None, 2)];
        let first = append_change_events(&conn, "p", "session-1", &batch).unwrap();
        let second = append_change_events(&conn, "p", "session-1", &batch).unwrap();

        assert_eq!(first.inserted_count, 2);
        assert_eq!(second.inserted_count, 0);
        assert_eq!(second.tail_sequence, 2);
        assert_eq!(stored_events(&conn, "p").len(), 2);
        assert_chain_ok(&conn, "p");
    }

    #[test]
    fn append_keeps_merged_new_events_when_prefix_already_committed() {
        let conn = setup_conn();
        // First flush commits [uid-1].
        append_change_events(&conn, "p", "session-1", &[event("uid-1", None, 1)]).unwrap();

        // Committed-but-rejected resend: the webview re-sends uid-1 merged with a
        // new uid-2 that was queued during the in-flight flush. uid-1 must dedupe
        // while uid-2 must still be appended (never silently dropped).
        let merged = [event("uid-1", None, 1), event("uid-2", None, 2)];
        let result = append_change_events(&conn, "p", "session-1", &merged).unwrap();

        assert_eq!(result.inserted_count, 1);
        assert_eq!(result.tail_sequence, 2);

        let uid1_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM change_events WHERE event_uid = 'uid-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let uid2_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM change_events WHERE event_uid = 'uid-2'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(uid1_count, 1, "committed prefix must not duplicate");
        assert_eq!(uid2_count, 1, "merged-in new event must persist");
        assert_eq!(stored_events(&conn, "p").len(), 2);
        assert_chain_ok(&conn, "p");
    }

    #[test]
    fn append_keeps_only_scene_references_in_the_same_project() {
        let conn = setup_conn();
        conn.execute_batch(
            "INSERT INTO projects (id, title) VALUES ('other', 'Other Project');
             INSERT INTO tree_nodes (id, project_id, node_type, title) VALUES
                ('other-scene', 'other', 'scene', 'Other Scene'),
                ('folder-1', 'p', 'folder', 'Folder 1');",
        )
        .unwrap();

        append_change_events(
            &conn,
            "p",
            "session-1",
            &[
                event("uid-1", Some("other-scene"), 1),
                event("uid-2", Some("scene-1"), 2),
                event("uid-3", Some("folder-1"), 3),
            ],
        )
        .unwrap();

        let events = stored_events(&conn, "p");
        assert_eq!(events[0].scene_id, None);
        assert_eq!(events[1].scene_id.as_deref(), Some("scene-1"));
        assert_eq!(events[2].scene_id.as_deref(), Some("folder-1"));
        assert_chain_ok(&conn, "p");
    }

    #[test]
    fn append_nulls_dangling_scene_id_before_insert() {
        let conn = setup_conn();
        conn.execute("DELETE FROM tree_nodes WHERE id = 'scene-1'", [])
            .unwrap();

        append_change_events(
            &conn,
            "p",
            "session-1",
            &[event("uid-1", Some("scene-1"), 1)],
        )
        .unwrap();

        let scene_id: Option<String> = conn
            .query_row(
                "SELECT scene_id FROM change_events WHERE event_uid = 'uid-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(scene_id.is_none());
        assert_chain_ok(&conn, "p");
    }

    #[test]
    fn append_restarts_from_genesis_after_wipe() {
        let conn = setup_conn();
        append_change_events(&conn, "p", "session-1", &[event("uid-1", None, 1)]).unwrap();
        conn.execute("DELETE FROM change_events WHERE project_id = 'p'", [])
            .unwrap();

        append_change_events(&conn, "p", "session-2", &[event("uid-2", None, 2)]).unwrap();

        let rows = stored_events(&conn, "p");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].sequence, 1);
        assert_eq!(rows[0].prev_hash, GENESIS_HASH_HEX);
        assert_chain_ok(&conn, "p");
    }

    #[test]
    fn cross_connection_concurrent_append_serializes_without_sequence_collision() {
        let path = std::env::temp_dir().join(format!(
            "grimodex-change-events-{}.sqlite",
            uuid::Uuid::new_v4()
        ));
        {
            let db = Database::new(&path).unwrap();
            db.migrate().unwrap();
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO projects (id, title, created_at, updated_at)
                     VALUES ('p', 'Project', datetime('now'), datetime('now'))",
                    [],
                )?;
                Ok(())
            })
            .unwrap();
        }

        let barrier = Arc::new(Barrier::new(2));
        let path_a = path.clone();
        let barrier_a = Arc::clone(&barrier);
        let handle_a = thread::spawn(move || {
            let conn = open_file_conn(&path_a);
            let events: Vec<AppendChangeEvent> =
                (0..10).map(|i| event(&format!("a-{i}"), None, i)).collect();
            barrier_a.wait();
            append_change_events(&conn, "p", "session-a", &events)
        });

        let path_b = path.clone();
        let barrier_b = Arc::clone(&barrier);
        let handle_b = thread::spawn(move || {
            let conn = open_file_conn(&path_b);
            let events: Vec<AppendChangeEvent> = (0..10)
                .map(|i| event(&format!("b-{i}"), None, 100 + i))
                .collect();
            barrier_b.wait();
            append_change_events(&conn, "p", "session-b", &events)
        });

        handle_a.join().unwrap().unwrap();
        handle_b.join().unwrap().unwrap();

        let conn = open_file_conn(&path);
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM change_events", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 20);
        assert_chain_ok(&conn, "p");

        drop(conn);
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(path.with_extension("sqlite-wal"));
        let _ = std::fs::remove_file(path.with_extension("sqlite-shm"));
    }
}
