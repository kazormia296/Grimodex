//! Trash bin (文字屑ゴミ箱) の DB 操作。
//!
//! 旧 `src-tauri/src/commands/trash_bin.rs` の実装本体を Electron 移行
//! (napi 垂直スライスへの trash_bin 追加 — workspace 読み込み時に必ず
//! `trash_bin_list` が呼ばれるため、未実装だと Electron 起動のたびに
//! エラートーストが出る) で本クレートへ移動した。Tauri コマンド側と
//! napi `Backend` の両方が薄いラッパーとして呼ぶ (S1 の抽出と同じ構図)。
//!
//! Phase 1 では文字屑のみ書き込まれる。`payload` / `preview_meta` は
//! 素の TEXT で JSON 文字列を保持し、フロント側で `JSON.parse` する。

use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{
    change_events::AppendChangeEvent,
    editor_stickies,
    idempotency::{
        insert_idempotent_response, load_idempotent_response, load_row, payload_fingerprint,
        run_atomic_create, IdempotencyRequest,
    },
    narrative_extraction::change_feed::{
        append_canonical_and_narrative_change_in_tx, narrative_object_key,
        narrative_snapshot_digest, AppendNarrativeChangeTransactionInput, NarrativeChangeCauseKind,
        NarrativeChangeEventInput, NarrativeChangeOrigin,
    },
    Database,
};

mod exposure;
pub(crate) mod links;
pub(crate) mod phases;

/// `trash_bin_create` の引数 (FE は camelCase で送る — Tauri の引数
/// deserialize と napi 側 `from_wire` の両方が serde の rename_all で受ける)。
#[derive(Clone, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashBinCreatePayload {
    /// Domain-owned idempotency key supplied by the renderer.
    #[serde(default)]
    id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    link_receipt_id: Option<String>,
    project_id: String,
    kind: String,
    sub_kind: String,
    origin_scene_id: Option<String>,
    origin_codex_id: Option<String>,
    preview_text: String,
    preview_meta: Option<String>,
    payload: String,
    char_count: i64,
    is_interesting: bool,
    /// Omitted means "assign once in the native transaction". Keeping omission
    /// in the fingerprint makes a retry stable without requiring renderer to
    /// remember the first wall-clock value.
    deleted_at: Option<String>,
}

/// Restore one structural Trash item as a single Native-owned mutation.
///
/// Text fragments remain editor-local insertions and are deliberately rejected:
/// TipTap state is not part of the SQLite transaction. Every structural restore
/// below creates the domain row(s), appends both ledgers, consumes the Trash row,
/// and records the retry receipt before one commit.
#[derive(Clone, Debug, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashBinRestorePayload {
    pub request_id: String,
    pub session_id: String,
    pub project_id: String,
    pub item_id: String,
    #[serde(default)]
    pub board_id_override: Option<String>,
    #[serde(default)]
    pub drop_x: Option<f64>,
    #[serde(default)]
    pub drop_y: Option<f64>,
}

#[derive(Clone, Debug, serde::Deserialize, serde::Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrashBinRestoreResult {
    pub new_id: String,
    pub broken_links: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skipped_links: Vec<SkippedLink>,
}

#[derive(Clone, Debug, serde::Deserialize, serde::Serialize, PartialEq)]
pub struct SkippedLink {
    pub kind: String,
    pub reason: String,
    pub count: usize,
    #[serde(default, rename = "versionCounts", skip_serializing_if = "Option::is_none")]
    pub version_counts: Option<VersionCounts>,
}

#[derive(Clone, Debug, serde::Deserialize, serde::Serialize, PartialEq)]
pub struct VersionCounts {
    pub total: usize,
    pub restored: usize,
}

fn require_non_empty(value: &str, name: &str) -> anyhow::Result<()> {
    anyhow::ensure!(!value.trim().is_empty(), "{name} is required");
    Ok(())
}

fn required_string<'a>(value: &'a Value, name: &str) -> anyhow::Result<&'a str> {
    value
        .get(name)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| anyhow::anyhow!("Trash restore payload.{name} is required"))
}

fn optional_string(value: &Value, name: &str) -> Option<String> {
    value.get(name).and_then(Value::as_str).map(str::to_string)
}

fn optional_i64(value: &Value, name: &str) -> Option<i64> {
    value.get(name).and_then(Value::as_i64)
}

fn optional_bool(value: &Value, name: &str, default: bool) -> bool {
    value.get(name).and_then(Value::as_bool).unwrap_or(default)
}

fn project_row_exists(
    conn: &rusqlite::Connection,
    table: &str,
    id_column: &str,
    id: &str,
    project_id: &str,
) -> anyhow::Result<bool> {
    anyhow::ensure!(
        matches!(
            (table, id_column),
            ("tree_nodes", "id") | ("codex_entries", "id") | ("map_boards", "id")
        ),
        "unsupported project-scoped Trash restore reference"
    );
    let sql =
        format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE {id_column} = ?1 AND project_id = ?2)");
    Ok(conn.query_row(&sql, params![id, project_id], |row| row.get::<_, i64>(0))? != 0)
}

fn restore_id(sub_kind: &str, item_id: &str) -> String {
    format!("restored-{sub_kind}:{item_id}")
}

fn semantic_json(raw: &str) -> Value {
    serde_json::from_str(raw).unwrap_or_else(|_| Value::String(raw.to_string()))
}

/// INSERT して作成行 (`SELECT *` の JSON object — 列名は snake_case のまま)
/// を返す。
pub fn create(db: &Database, payload: TrashBinCreatePayload) -> anyhow::Result<Value> {
    let mut fingerprint_payload = serde_json::json!({
        "projectId": payload.project_id,
        "kind": payload.kind,
        "subKind": payload.sub_kind,
        "originSceneId": payload.origin_scene_id,
        "originCodexId": payload.origin_codex_id,
        "previewText": payload.preview_text,
        "previewMeta": payload.preview_meta.as_deref().map(semantic_json),
        "payload": semantic_json(&payload.payload),
        "charCount": payload.char_count,
        "isInteresting": payload.is_interesting,
        "deletedAt": payload.deleted_at,
    });
    if let Some(receipt) = &payload.link_receipt_id {
        fingerprint_payload["linkReceiptId"] = json!(receipt);
    }
    let payload_hash = payload_fingerprint("trash_bin_create", &fingerprint_payload)?;
    let has_request_id = payload.id.is_some();
    let id = payload
        .id
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let project_id = payload.project_id;
    let kind = payload.kind;
    let sub_kind = payload.sub_kind;
    let origin_scene_id = payload.origin_scene_id;
    let origin_codex_id = payload.origin_codex_id;
    let preview_text = payload.preview_text;
    let preview_meta = payload.preview_meta;
    let item_payload = payload.payload;
    let char_count = payload.char_count;
    let is_interesting = payload.is_interesting;
    let deleted_at = payload
        .deleted_at
        .unwrap_or_else(|| chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
    run_atomic_create(
        db,
        IdempotencyRequest {
            domain: "trash_bin_create",
            request_id: has_request_id.then_some(id.as_str()),
            payload_hash: &payload_hash,
            conflict_marker: "TRASH_BIN_CREATE_IDEMPOTENCY_CONFLICT",
        },
        |conn| {
            anyhow::ensure!(char_count >= 0, "charCount must be non-negative");
            let fields = serde_json::from_str::<Value>(&item_payload)
                .map_err(|error| anyhow::anyhow!("payload must be valid JSON: {error}"))?;
            // List and prune compare timestamps as text. Keep the UTC forms
            // used by the Native default and existing explicit timestamps.
            anyhow::ensure!(
                deleted_at.as_bytes().get(10) == Some(&b'T')
                    && (deleted_at.ends_with('Z') || deleted_at.ends_with("+00:00"))
                    && chrono::DateTime::parse_from_rfc3339(&deleted_at).is_ok(),
                "deletedAt must be an RFC 3339 UTC timestamp"
            );
            Database::execute_with_conn(
                conn,
                "INSERT INTO trash_items
                 (id, project_id, kind, sub_kind, origin_scene_id, origin_codex_id,
                  preview_text, preview_meta, payload, char_count, is_interesting, deleted_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                &[
                    Value::String(id.clone()),
                    Value::String(project_id.clone()),
                    Value::String(kind.clone()),
                    Value::String(sub_kind.clone()),
                    origin_scene_id
                        .clone()
                        .map(Value::String)
                        .unwrap_or(Value::Null),
                    origin_codex_id
                        .clone()
                        .map(Value::String)
                        .unwrap_or(Value::Null),
                    Value::String(preview_text.clone()),
                    preview_meta
                        .clone()
                        .map(Value::String)
                        .unwrap_or(Value::Null),
                    Value::String(item_payload.clone()),
                    Value::Number(char_count.into()),
                    Value::Bool(is_interesting),
                    Value::String(deleted_at.clone()),
                ],
                "run",
            )
            .or_else(|error| {
                let existing = Database::execute_with_conn(
                    conn,
                    "SELECT * FROM trash_items WHERE id = ?",
                    &[Value::String(id.clone())],
                    "get",
                )?;
                let Some(row) = existing.first() else {
                    return Err(error);
                };
                let stored_interesting = row.get("is_interesting").and_then(|value| {
                    value
                        .as_bool()
                        .or_else(|| value.as_i64().map(|number| number != 0))
                });
                let stored_preview_meta = row
                    .get("preview_meta")
                    .and_then(Value::as_str)
                    .map(semantic_json);
                let stored_payload = row
                    .get("payload")
                    .and_then(Value::as_str)
                    .map(semantic_json);
                let matches = row.get("project_id").and_then(Value::as_str)
                    == Some(project_id.as_str())
                    && row.get("kind").and_then(Value::as_str) == Some(kind.as_str())
                    && row.get("sub_kind").and_then(Value::as_str)
                        == Some(sub_kind.as_str())
                    && row.get("origin_scene_id")
                        == Some(
                            &origin_scene_id
                                .clone()
                                .map(Value::String)
                                .unwrap_or(Value::Null),
                        )
                    && row.get("origin_codex_id")
                        == Some(
                            &origin_codex_id
                                .clone()
                                .map(Value::String)
                                .unwrap_or(Value::Null),
                        )
                    && row.get("preview_text").and_then(Value::as_str)
                        == Some(preview_text.as_str())
                    && stored_preview_meta
                        == preview_meta.as_deref().map(semantic_json)
                    && stored_payload == Some(semantic_json(&item_payload))
                    && row.get("char_count").and_then(Value::as_i64) == Some(char_count)
                    && stored_interesting == Some(is_interesting)
                    && row.get("deleted_at").and_then(Value::as_str)
                        == Some(deleted_at.as_str());
                if matches {
                    Ok(Vec::new())
                } else {
                    Err(anyhow::anyhow!(
                        "TRASH_BIN_CREATE_IDEMPOTENCY_CONFLICT: request id reused with different payload"
                    ))
                }
            })?;
            if let Some(receipt) = &payload.link_receipt_id {
                anyhow::ensure!(kind == "structure-item", "link receipt requires a structural item");
                links::bind(conn, &project_id, &sub_kind, required_string(&fields, "originalId")?, &id, receipt)?;
            }
            let rows = Database::execute_with_conn(
                conn,
                "SELECT * FROM trash_items WHERE id = ?",
                &[Value::String(id.clone())],
                "get",
            )?;
            let row = rows
                .first()
                .cloned()
                .map(Value::Object)
                .ok_or_else(|| anyhow::anyhow!("trash create completed without a persisted row"))?;
            Ok((project_id.clone(), row))
        },
        |conn| load_row(conn, "trash_items", &id),
    )
    .map(|outcome| outcome.into_wire_value())
}

struct RestoredStructure {
    new_id: String,
    broken_links: Vec<String>,
    entity_kind: &'static str,
    change_kind: &'static str,
    snapshot: Value,
    scene_id: Option<String>,
}

fn restored_sticky_payload(
    value: &Value,
    id_scope: &str,
    index: usize,
    project_id: &str,
    document_key: &str,
) -> Option<editor_stickies::CreatePayload> {
    Some(editor_stickies::CreatePayload {
        body: optional_string(value, "body")?,
        palette_id: optional_string(value, "paletteId")?,
        color_slot: optional_i64(value, "colorSlot")?,
        inline_offset: value.get("inlineOffset")?.as_f64()?,
        block_offset: value.get("blockOffset")?.as_f64()?,
        z_index: optional_i64(value, "zIndex")?,
        id: Some(format!("restored-sticky:{id_scope}:{index:04}")),
        previous_version: None,
        project_id: project_id.to_string(),
        document_key: document_key.to_string(),
    })
}

fn restore_editor_stickies_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    item_id: &str,
    sub_kind: &str,
    item_payload: &Value,
    restored: &mut RestoredStructure,
) -> anyhow::Result<()> {
    let (key_prefix, key_suffix) = match sub_kind {
        "scene" => ("tree:database:", ""),
        "codex-entry" => ("codex:", ":base"),
        "snippet" => ("snippet:", ""),
        _ => return Ok(()),
    };
    let encoded_id = editor_stickies::encode_component(&restored.new_id);
    let document_key = format!("{key_prefix}{encoded_id}{key_suffix}");
    let broken = restore_sticky_list_in_tx(
        conn,
        project_id,
        item_id,
        &document_key,
        item_payload.get("stickies"),
    )?;
    // 印は作れなかった 1 件ごとに足す。画面はその数を件数として知らせる。
    restored
        .broken_links
        .extend(std::iter::repeat_n("stickies".to_string(), broken));
    Ok(())
}

/// 記録の付箋の一覧を `document_key` の持ち主に作り直し、作れなかった数を返す。
/// 一覧として読めない時は数えられないので 1。
fn restore_sticky_list_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    id_scope: &str,
    document_key: &str,
    stickies: Option<&Value>,
) -> anyhow::Result<usize> {
    let stickies = match stickies {
        None | Some(Value::Null) => return Ok(0),
        Some(Value::Array(stickies)) => stickies,
        Some(_) => return Ok(1),
    };
    let mut broken = 0;
    for (index, value) in stickies.iter().enumerate() {
        let Some(sticky) =
            restored_sticky_payload(value, id_scope, index, project_id, document_key)
                .filter(|sticky| editor_stickies::validate_create_content(sticky).is_ok())
        else {
            broken += 1;
            continue;
        };
        editor_stickies::create_with_conn(conn, sticky)?;
    }
    Ok(broken)
}

// 通常保存の buildUnplacedBeatPreview と同じく、先頭 8 件を各 60 UTF-16 単位で表示する。
fn unplaced_beat_preview(beats: &str) -> Option<String> {
    let rows: Vec<Value> = serde_json::from_str(beats).ok()?;
    let lines: Vec<String> = rows
        .iter()
        .filter_map(|beat| {
            let text: String = beat
                .get("content")?
                .as_array()?
                .iter()
                .filter_map(|node| node.get("text")?.as_str())
                .collect();
            let text = text.trim();
            if text.is_empty() {
                return None;
            }
            let normalized = text
                .split(['\n', '\r', '\t'])
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            let prefix: Vec<_> = normalized.encode_utf16().take(60).collect();
            Some(String::from_utf16_lossy(&prefix))
        })
        .take(8)
        .collect();
    if lines.is_empty() {
        return None;
    }
    serde_json::to_string(&lines).ok()
}

fn scene_chronicle(
    payload: &Value,
    broken_links: &mut Vec<String>,
) -> crate::domain_writes::TreeNodeRestoreState {
    use crate::domain_writes::{TreeNodeRestoreState, TREE_NODE_RESTORE_COLUMNS};

    // 作中日付だけを取り出し、削除の取り消しと同じ組で検証する。
    let fields = TREE_NODE_RESTORE_COLUMNS
        .iter()
        .filter(|(key, _)| key.starts_with("chronicle"))
        .filter_map(|(key, _)| payload.get(key).map(|v| (key.to_string(), v.clone())))
        .collect();
    if !optional_bool(payload, "chronicleUnreadable", false) {
        if let Ok(date) = serde_json::from_value::<TreeNodeRestoreState>(Value::Object(fields)) {
            if date.validate_chronicle_group().is_ok() {
                return date;
            }
        }
    }
    broken_links.push("chronicle".into());
    TreeNodeRestoreState::default()
}

fn restore_scene_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    item_id: &str,
    payload: &Value,
) -> anyhow::Result<RestoredStructure> {
    let new_id = restore_id("scene", item_id);
    let metadata = payload.get("metadata").and_then(Value::as_object);
    let mut broken_links = Vec::new();
    let parent_id = match optional_string(payload, "folderHintId") {
        Some(parent_id)
            if project_row_exists(conn, "tree_nodes", "id", &parent_id, project_id)? =>
        {
            Some(parent_id)
        }
        Some(_) => {
            broken_links.push("folder".to_string());
            None
        }
        None => None,
    };
    let pov_character_id = match optional_string(payload, "povCharacterId") {
        Some(entry_id)
            if project_row_exists(conn, "codex_entries", "id", &entry_id, project_id)? =>
        {
            Some(entry_id)
        }
        Some(_) => {
            broken_links.push("povCharacter".to_string());
            None
        }
        None => None,
    };
    let location_id = match metadata
        .and_then(|metadata| metadata.get("locationId"))
        .and_then(Value::as_str)
        .map(str::to_string)
    {
        Some(entry_id)
            if project_row_exists(conn, "codex_entries", "id", &entry_id, project_id)? =>
        {
            Some(entry_id)
        }
        Some(_) => {
            broken_links.push("location".to_string());
            None
        }
        None => None,
    };
    let title = required_string(payload, "title")?;
    let content = required_string(payload, "body")?;
    let beats = payload.get("beats").and_then(Value::as_str).unwrap_or("[]");
    let synopsis = metadata
        .and_then(|metadata| metadata.get("synopsis"))
        .and_then(Value::as_str);
    let status = metadata
        .and_then(|metadata| metadata.get("status"))
        .and_then(Value::as_str);
    let sort_order = metadata
        .and_then(|metadata| metadata.get("sortOrder"))
        .and_then(Value::as_str)
        .unwrap_or("a0");
    let sort_order = crate::domain_writes::tree_sort_order_in_tx(
        conn,
        project_id,
        &new_id,
        parent_id.as_deref(),
        sort_order,
    )?;
    let story_time_order = metadata
        .and_then(|metadata| metadata.get("storyTimeOrder"))
        .and_then(Value::as_str);
    let story_time_label = metadata
        .and_then(|metadata| metadata.get("storyTimeLabel"))
        .and_then(Value::as_str);
    let char_count = payload
        .get("charCount")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let date = scene_chronicle(payload, &mut broken_links);
    let (aliases, excluded_aliases) = if optional_bool(payload, "aliasesUnreadable", false) {
        broken_links.push("aliases".into());
        ("[]", "[]")
    } else {
        (
            payload["aliases"].as_str().unwrap_or("[]"),
            payload["excludedAliases"].as_str().unwrap_or("[]"),
        )
    };
    let updated_at: String = conn.query_row(
        "INSERT INTO tree_nodes (
             id, project_id, parent_id, node_type, title, synopsis, sort_order,
             story_time_order, story_time_label, pov_character_id, location_id,
             status, content, unplaced_beats_doc, unplaced_beat_preview, char_count, version,
             intent, aliases, excluded_aliases,
             chronicle_start_time, chronicle_start_minute, chronicle_start_granularity,
             chronicle_end_time, chronicle_end_minute, chronicle_end_granularity, chronicle_precision
         ) VALUES (?1, ?2, ?3, 'scene', ?4, ?5, ?6, ?7, ?8, ?9, ?10,
                   ?11, ?12, ?13, ?14, ?15, 0, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25)
         RETURNING updated_at",
        params![
            new_id,
            project_id,
            parent_id,
            title,
            synopsis,
            sort_order,
            story_time_order,
            story_time_label,
            pov_character_id,
            location_id,
            status,
            content,
            beats,
            unplaced_beat_preview(beats),
            char_count,
            payload["intent"].as_str(),
            aliases,
            excluded_aliases,
            date.chronicle_start_time,
            date.chronicle_start_minute,
            date.chronicle_start_granularity.as_deref().unwrap_or("none"),
            date.chronicle_end_time,
            date.chronicle_end_minute,
            date.chronicle_end_granularity.as_deref().unwrap_or("none"),
            date.chronicle_precision.as_deref().unwrap_or("exact"),
        ],
        |row| row.get(0),
    )?;
    crate::scene_body::rebuild_scene_authorship_in_tx(
        conn,
        &new_id,
        content,
        &updated_at,
        crate::scene_body::SceneWrite::Create,
    )?;
    let snapshot = Database::execute_with_conn(
        conn,
        "SELECT * FROM tree_nodes WHERE id = ?1 AND project_id = ?2",
        &[
            Value::String(new_id.clone()),
            Value::String(project_id.to_string()),
        ],
        "get",
    )?
    .into_iter()
    .next()
    .map(Value::Object)
    .ok_or_else(|| anyhow::anyhow!("restored Scene was not persisted"))?;
    crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
        conn,
        project_id,
        &new_id,
        &updated_at,
        crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
    )?;
    Ok(RestoredStructure {
        new_id: new_id.clone(),
        broken_links,
        entity_kind: "scene",
        change_kind: "content",
        snapshot,
        scene_id: Some(new_id),
    })
}

fn restore_grid_chapter_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    item_id: &str,
    payload: &Value,
) -> anyhow::Result<RestoredStructure> {
    let new_id = restore_id("grid-chapter", item_id);
    let mut broken_links = Vec::new();
    let parent_id = match optional_string(payload, "parentId") {
        Some(parent_id)
            if project_row_exists(conn, "tree_nodes", "id", &parent_id, project_id)? =>
        {
            Some(parent_id)
        }
        Some(_) => {
            broken_links.push("parent".to_string());
            None
        }
        None => None,
    };
    let sort_order = crate::domain_writes::tree_sort_order_in_tx(
        conn,
        project_id,
        &new_id,
        parent_id.as_deref(),
        payload
            .get("sortOrder")
            .and_then(Value::as_str)
            .unwrap_or("a0"),
    )?;
    conn.execute(
        "INSERT INTO tree_nodes
             (id, project_id, parent_id, node_type, title, sort_order, version)
         VALUES (?1, ?2, ?3, 'folder', ?4, ?5, 0)",
        params![
            new_id,
            project_id,
            parent_id,
            required_string(payload, "title")?,
            sort_order,
        ],
    )?;
    let snapshot = Database::execute_with_conn(
        conn,
        "SELECT * FROM tree_nodes WHERE id = ?1 AND project_id = ?2",
        &[
            Value::String(new_id.clone()),
            Value::String(project_id.to_string()),
        ],
        "get",
    )?
    .into_iter()
    .next()
    .map(Value::Object)
    .ok_or_else(|| anyhow::anyhow!("restored Grid chapter was not persisted"))?;
    Ok(RestoredStructure {
        new_id,
        broken_links,
        entity_kind: "tree_node",
        change_kind: "metadata",
        snapshot,
        scene_id: None,
    })
}

fn source_chat_message<'a>(
    conn: &rusqlite::Connection,
    project_id: &str,
    payload: &'a Value,
    broken_links: &mut Vec<String>,
) -> anyhow::Result<Option<&'a str>> {
    let Some(id) = payload["sourceChatMessageId"].as_str() else {
        return Ok(None);
    };
    if crate::snippet_writes::project_owns_message(conn, project_id, id)? {
        return Ok(Some(id));
    }
    broken_links.push("sourceChatMessage".into());
    Ok(None)
}

fn restore_codex_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    item_id: &str,
    payload: &Value,
    phase_events: &mut Vec<NarrativeChangeEventInput>,
    withhold_sessions: &mut bool,
) -> anyhow::Result<RestoredStructure> {
    let new_id = restore_id("codex-entry", item_id);
    let mut broken_links = Vec::new();
    let parent_id = match optional_string(payload, "parentId") {
        Some(parent_id)
            if project_row_exists(conn, "codex_entries", "id", &parent_id, project_id)? =>
        {
            Some(parent_id)
        }
        Some(_) => {
            broken_links.push("parent".to_string());
            None
        }
        None => None,
    };
    let requested_type = required_string(payload, "category")?;
    let type_exists = conn.query_row(
        "SELECT EXISTS(
             SELECT 1 FROM codex_types WHERE project_id = ?1 AND slug = ?2
         )",
        params![project_id, requested_type],
        |row| row.get::<_, i64>(0),
    )? != 0;
    let entry_type = if type_exists {
        requested_type
    } else {
        broken_links.push("category".to_string());
        "lore"
    };
    let recorded_mode = phases::entry_context_mode(payload, &mut broken_links);
    let exposure = exposure::reconcile(conn, project_id, item_id, payload, recorded_mode)?;
    let context_mode = exposure.context_mode;
    *withhold_sessions = exposure.withhold_sessions;
    // 今の設定に合わせて除外にした時は、控えを読めない時とは違う知らせにする。
    if context_mode == "hidden" && recorded_mode != "hidden" {
        let notice = if exposure.unreadable {
            "entryHidden"
        } else {
            "entryExcluded"
        };
        broken_links.push(notice.to_string());
    }
    conn.execute(
        "INSERT INTO codex_entries (
             id, project_id, parent_id, type, name, aliases, excluded_aliases,
             summary, content, icon, context_mode, children_budget, notes, readings, version,
             tags_cache, source_chat_message_id
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 0, ?15, ?16)",
        params![
            new_id,
            project_id,
            parent_id,
            entry_type,
            required_string(payload, "name")?,
            optional_string(payload, "aliases"),
            optional_string(payload, "excludedAliases"),
            optional_string(payload, "summary"),
            payload.get("body").and_then(Value::as_str).unwrap_or("{}"),
            optional_string(payload, "icon"),
            context_mode,
            payload
                .get("childrenBudget")
                .and_then(Value::as_str)
                .unwrap_or("compact"),
            optional_string(payload, "notes"),
            optional_string(payload, "readings"),
            payload["tagsCache"].as_str(),
            source_chat_message(conn, project_id, payload, &mut broken_links)?,
        ],
    )?;
    grimodex_core::body_mention_index::renew_body_mention_generation_in_tx(conn, project_id)?;
    *phase_events = phases::restore_in_tx(
        conn,
        project_id,
        item_id,
        &new_id,
        exposure.payload.as_ref().unwrap_or(payload),
        &mut broken_links,
    )?;
    let snapshot = Database::execute_with_conn(
        conn,
        "SELECT * FROM codex_entries WHERE id = ?1 AND project_id = ?2",
        &[
            Value::String(new_id.clone()),
            Value::String(project_id.to_string()),
        ],
        "get",
    )?
    .into_iter()
    .next()
    .map(Value::Object)
    .ok_or_else(|| anyhow::anyhow!("restored Codex entry was not persisted"))?;
    Ok(RestoredStructure {
        new_id,
        broken_links,
        entity_kind: "codex_entry",
        change_kind: "metadata",
        snapshot,
        scene_id: None,
    })
}

fn restore_snippet_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    item_id: &str,
    payload: &Value,
) -> anyhow::Result<RestoredStructure> {
    let new_id = restore_id("snippet", item_id);
    let mut broken_links = Vec::new();
    let scene_id = match optional_string(payload, "sceneId") {
        Some(scene_id) if phases::scene_exists(conn, project_id, &scene_id)? => {
            Some(scene_id)
        }
        Some(_) => {
            broken_links.push("scene".to_string());
            None
        }
        None => None,
    };
    conn.execute(
        "INSERT INTO snippets (
             id, project_id, title, content, tags_cache, content_source,
             scene_id, version, usage_count, source_chat_message_id
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9)",
        params![
            new_id,
            project_id,
            required_string(payload, "title")?,
            payload.get("body").and_then(Value::as_str).unwrap_or("{}"),
            optional_string(payload, "tags"),
            optional_string(payload, "contentSource"),
            scene_id,
            optional_i64(payload, "usageCount")
                .filter(|n| *n >= 0)
                .unwrap_or(0),
            source_chat_message(conn, project_id, payload, &mut broken_links)?,
        ],
    )?;
    let snapshot = Database::execute_with_conn(
        conn,
        "SELECT * FROM snippets WHERE id = ?1 AND project_id = ?2",
        &[
            Value::String(new_id.clone()),
            Value::String(project_id.to_string()),
        ],
        "get",
    )?
    .into_iter()
    .next()
    .map(Value::Object)
    .ok_or_else(|| anyhow::anyhow!("restored Snippet was not persisted"))?;
    Ok(RestoredStructure {
        new_id,
        broken_links,
        entity_kind: "snippet",
        change_kind: "content",
        snapshot,
        scene_id: None,
    })
}

fn map_ai_branch_on_board(
    conn: &rusqlite::Connection,
    branch_id: &str,
    board_id: &str,
) -> anyhow::Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM map_ai_branches WHERE id = ?1 AND board_id = ?2)",
        params![branch_id, board_id],
        |row| row.get::<_, i64>(0),
    )? != 0)
}

/// 本文の印（authorship mark）から、付箋単位の span の行を作る。古い控えの復元に使う。
/// AI と不明の印だけを、同じ印が続く範囲ごとに 1 行にする。人の文字は数えない。
/// 文字の位置は、本文の text の連結の先頭からの UTF-16 の長さ（保存時の String.length と同じ数え方）。
/// 本文が読めない時は、行を作らない（戻すことは止めない）。
fn body_authorship_rows(body: &str) -> Vec<Value> {
    fn walk(node: &Value, offset: &mut i64, segments: &mut Vec<(i64, i64, Value)>) {
        if node.get("type").and_then(Value::as_str) == Some("text") {
            if let Some(text) = node.get("text").and_then(Value::as_str) {
                let len = i64::try_from(text.encode_utf16().count()).unwrap_or(i64::MAX);
                let mark = node
                    .get("marks")
                    .and_then(Value::as_array)
                    .and_then(|marks| {
                        marks
                            .iter()
                            .find(|m| m.get("type").and_then(Value::as_str) == Some("authorship"))
                    })
                    .and_then(|m| m.get("attrs").cloned());
                if let Some(attrs) = mark {
                    let source = attrs.get("source").and_then(Value::as_str).unwrap_or("");
                    if matches!(source, "ai" | "unknown") {
                        segments.push((*offset, *offset + len, attrs));
                    }
                }
                *offset += len;
            }
        }
        if let Some(children) = node.get("content").and_then(Value::as_array) {
            for child in children {
                walk(child, offset, segments);
            }
        }
    }
    let Ok(doc) = serde_json::from_str::<Value>(body) else {
        return Vec::new();
    };
    let mut offset = 0;
    let mut segments = Vec::new();
    walk(&doc, &mut offset, &mut segments);
    // 同じ印が続く範囲（位置が隣り合い、印の中身が同じ）は 1 行にまとめる。
    let mut rows: Vec<(i64, i64, Value)> = Vec::new();
    for (from, to, attrs) in segments {
        match rows.last_mut() {
            Some((_, last_to, last_attrs)) if *last_to == from && *last_attrs == attrs => {
                *last_to = to;
            }
            _ => rows.push((from, to, attrs)),
        }
    }
    rows.into_iter()
        .map(|(from, to, attrs)| {
            json!({
                "source": attrs.get("source").cloned().unwrap_or(Value::Null),
                "fromPos": from,
                "toPos": to,
                "model": attrs.get("model").cloned().unwrap_or(Value::Null),
                "timestamp": attrs.get("timestamp").cloned().unwrap_or(Value::Null),
                "chatMsgId": null,
                "traceId": null,
            })
        })
        .collect()
}

/// 付箋の span を戻す。控えに `authorshipSpans` の鍵があれば、その行をそのまま戻す。
/// 鍵が無い古い控えは、本文の AI・不明の印から行を作る（印が無ければ行は作らず、人として戻す）。
fn restore_map_sticky_authorship(
    conn: &rusqlite::Connection,
    sticky_id: &str,
    payload: &Value,
) -> anyhow::Result<()> {
    let rows: Vec<Value> = match payload.get("authorshipSpans") {
        Some(Value::Array(rows)) => rows.clone(),
        Some(_) => anyhow::bail!("Trash restore authorshipSpans must be an array"),
        None => body_authorship_rows(payload.get("body").and_then(Value::as_str).unwrap_or("")),
    };
    for (index, row) in rows.iter().enumerate() {
        let source = required_string(row, "source")?;
        anyhow::ensure!(
            matches!(source, "human" | "ai" | "unknown"),
            "Trash restore authorship source is invalid"
        );
        let from_pos = row
            .get("fromPos")
            .and_then(Value::as_i64)
            .ok_or_else(|| anyhow::anyhow!("Trash restore authorship fromPos is required"))?;
        let to_pos = row
            .get("toPos")
            .and_then(Value::as_i64)
            .ok_or_else(|| anyhow::anyhow!("Trash restore authorship toPos is required"))?;
        conn.execute(
            "INSERT INTO authorship_spans
                 (id, sticky_id, from_pos, to_pos, source, model, timestamp, chat_msg_id, trace_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                format!("{sticky_id}:authorship:{index}"),
                sticky_id,
                from_pos,
                to_pos,
                source,
                optional_string(row, "model"),
                optional_string(row, "timestamp"),
                optional_string(row, "chatMsgId"),
                optional_string(row, "traceId"),
            ],
        )?;
    }
    Ok(())
}

fn restore_map_sticky_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    item_id: &str,
    payload: &Value,
    options: &TrashBinRestorePayload,
) -> anyhow::Result<RestoredStructure> {
    let new_id = restore_id("map-sticky", item_id);
    let original_board_id = required_string(payload, "boardId")?;
    let board_id = options
        .board_id_override
        .as_deref()
        .unwrap_or(original_board_id);
    anyhow::ensure!(
        project_row_exists(conn, "map_boards", "id", board_id, project_id)?,
        "Trash restore boardId is not owned by projectId"
    );
    let mut broken_links = Vec::new();
    if board_id != original_board_id {
        broken_links.push("board".to_string());
    }
    let x = options
        .drop_x
        .or_else(|| payload.get("x").and_then(Value::as_f64))
        .ok_or_else(|| anyhow::anyhow!("Trash restore payload.x is required"))?;
    let y = options
        .drop_y
        .or_else(|| payload.get("y").and_then(Value::as_f64))
        .ok_or_else(|| anyhow::anyhow!("Trash restore payload.y is required"))?;
    conn.execute(
        "INSERT INTO map_stickies
             (id, board_id, title, body, preview_text, palette_id, color_slot)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            new_id,
            board_id,
            optional_string(payload, "title"),
            payload.get("body").and_then(Value::as_str).unwrap_or("{}"),
            optional_string(payload, "previewText"),
            payload
                .get("paletteId")
                .and_then(Value::as_str)
                .unwrap_or("post-it-playful"),
            optional_i64(payload, "colorSlot").unwrap_or(0),
        ],
    )?;
    conn.execute(
        "INSERT INTO map_node_positions (
             id, board_id, node_ref_type, sticky_id, x, y, pinned, z_index
         ) VALUES (?1, ?2, 'sticky', ?3, ?4, ?5, ?6, ?7)",
        params![
            format!("position:{new_id}"),
            board_id,
            new_id,
            x,
            y,
            optional_bool(payload, "pinned", false),
            optional_i64(payload, "zIndex").unwrap_or(0),
        ],
    )?;
    // AI の印（控えの付箋の ai_derived・所属と、付箋単位の span）を、同じ取引で戻す。
    // 所属の枝が今の板に無ければ所属だけ外し、印は残す。
    let ai_derived = match payload.get("aiDerived").and_then(Value::as_i64) {
        Some(flag) => i64::from(flag != 0),
        None => i64::from(body_authorship_rows(payload.get("body").and_then(Value::as_str).unwrap_or(""))
            .iter()
            .any(|row| row.get("source").and_then(Value::as_str) == Some("ai"))),
    };
    let ai_branch_id = match payload.get("aiBranchId").and_then(Value::as_str) {
        Some(branch) if map_ai_branch_on_board(conn, branch, board_id)? => Some(branch),
        _ => None,
    };
    conn.execute(
        "UPDATE map_stickies SET ai_derived = ?2, ai_branch_id = ?3 WHERE id = ?1",
        params![new_id, ai_derived, ai_branch_id],
    )?;
    restore_map_sticky_authorship(conn, &new_id, payload)?;
    let snapshot = Database::execute_with_conn(
        conn,
        "SELECT s.*, p.x, p.y, p.pinned, p.z_index
           FROM map_stickies s
           JOIN map_node_positions p ON p.sticky_id = s.id
           JOIN map_boards b ON b.id = s.board_id
          WHERE s.id = ?1 AND b.project_id = ?2",
        &[
            Value::String(new_id.clone()),
            Value::String(project_id.to_string()),
        ],
        "get",
    )?
    .into_iter()
    .next()
    .map(Value::Object)
    .ok_or_else(|| anyhow::anyhow!("restored Map Sticky was not persisted"))?;
    Ok(RestoredStructure {
        new_id,
        broken_links,
        entity_kind: "map_sticky",
        change_kind: "content",
        snapshot,
        scene_id: None,
    })
}

fn restore_foreshadow_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    item_id: &str,
    payload: &Value,
) -> anyhow::Result<RestoredStructure> {
    if let Some(snapshot_project_id) = payload.get("projectId").and_then(Value::as_str) {
        anyhow::ensure!(
            snapshot_project_id == project_id,
            "Trash restore payload projectId does not match authority projectId"
        );
    }
    let new_id = restore_id("foreshadow", item_id);
    let mut broken_links = Vec::new();
    let (scene, from, to) = match (payload.get("payoffSceneRef"), links::PayoffRange::deserialize(payload)) {
        (Some(Value::String(id)), Ok(range)) if crate::foreshadow::payoff_fits_document(
            conn, project_id, id, range.payoff_from_pos, range.payoff_to_pos,
        )? => (Some(id), range.payoff_from_pos, range.payoff_to_pos),
        (None | Some(Value::Null), _) => (None, None, None),
        _ => {
            // 対応する場面の写しや保留は、紐づけの復元で位置と一緒に扱う。
            broken_links.push("payoffScene".to_string());
            (None, None, None)
        }
    };
    let now = Utc::now().timestamp_millis();
    conn.execute(
        "INSERT INTO foreshadows (
             id, project_id, title, intent, notes, payoff_scene_id,
             payoff_from_pos, payoff_to_pos, payoff_confirmed, abandoned,
             secret, load_bearing, version, codex_link_dirty_at, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
                   ?11, ?12, 0, ?13, ?14, ?14)",
        params![
            new_id,
            project_id,
            required_string(payload, "title")?,
            optional_string(payload, "intent"),
            optional_string(payload, "notes"),
            scene,
            from,
            to,
            optional_bool(payload, "payoffConfirmed", false),
            optional_bool(payload, "abandoned", false),
            optional_bool(payload, "secret", false),
            optional_string(payload, "loadBearing"),
            optional_i64(payload, "codexLinkDirtyAt"),
            now,
        ],
    )?;
    let snapshot = Database::execute_with_conn(
        conn,
        "SELECT * FROM foreshadows WHERE id = ?1 AND project_id = ?2",
        &[
            Value::String(new_id.clone()),
            Value::String(project_id.to_string()),
        ],
        "get",
    )?
    .into_iter()
    .next()
    .map(Value::Object)
    .ok_or_else(|| anyhow::anyhow!("restored Foreshadow was not persisted"))?;
    Ok(RestoredStructure {
        new_id,
        broken_links,
        entity_kind: "foreshadow",
        change_kind: "metadata",
        snapshot,
        scene_id: None,
    })
}

/// 復元の台帳の事象の after にする写し。通常の書き手と同じ object key を使う種類は、通常の
/// 書き手と同じ正規の写しにする。行の `SELECT *` の写し（列名と欄が違う）のままだと、復元した物への
/// 次の書き込みが `NARRATIVE_CHANGE_FEED_DISCONTINUITY` で拒否される。章と付箋は、通常の書き手と
/// 別の key を使うので、行の写しのままにする。
fn restored_feed_state(
    conn: &rusqlite::Connection,
    project_id: &str,
    object_key: &Value,
    restored: &RestoredStructure,
) -> anyhow::Result<Value> {
    if !matches!(
        restored.entity_kind,
        "scene" | "codex_entry" | "snippet" | "foreshadow"
    ) {
        return Ok(restored.snapshot.clone());
    }
    crate::canonical_feed_snapshots::canonical_snapshot_for_object_key(
        conn, project_id, object_key,
    )?
    .ok_or_else(|| anyhow::anyhow!("restored {} was not persisted", restored.entity_kind))
}

/// Restore a structural Trash item and consume it in the same transaction as
/// the canonical audit event and Narrative Change Feed append.
pub fn restore(
    db: &Database,
    payload: TrashBinRestorePayload,
) -> anyhow::Result<TrashBinRestoreResult> {
    require_non_empty(&payload.request_id, "requestId")?;
    require_non_empty(&payload.session_id, "sessionId")?;
    require_non_empty(&payload.project_id, "projectId")?;
    require_non_empty(&payload.item_id, "itemId")?;
    anyhow::ensure!(
        payload.drop_x.map(f64::is_finite).unwrap_or(true)
            && payload.drop_y.map(f64::is_finite).unwrap_or(true),
        "Trash restore coordinates must be finite"
    );
    let mut fingerprint_payload = payload.clone();
    fingerprint_payload.request_id.clear();
    fingerprint_payload.session_id.clear();
    let request_hash = payload_fingerprint("trash_bin_restore", &fingerprint_payload)?;
    let idempotency_request = IdempotencyRequest {
        domain: "trash_bin_restore",
        request_id: Some(&payload.request_id),
        payload_hash: &request_hash,
        conflict_marker: "TRASH_BIN_RESTORE_IDEMPOTENCY_CONFLICT",
    };

    db.with_conn_mut(|conn| {
        let tx = conn.unchecked_transaction()?;
        if let Some(response) = load_idempotent_response(&tx, &idempotency_request)? {
            let result = serde_json::from_value(response)?;
            tx.commit()?;
            return Ok(result);
        }
        let trash_row = tx
            .query_row(
                "SELECT kind, sub_kind, payload
                   FROM trash_items
                  WHERE id = ?1 AND project_id = ?2",
                params![payload.item_id, payload.project_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
            .optional()?
            .ok_or_else(|| anyhow::anyhow!("Trash item is not owned by projectId"))?;
        anyhow::ensure!(
            trash_row.0 == "structure-item",
            "text-fragment restore is editor-local and cannot use trash_bin_restore"
        );
        let item_payload: Value = serde_json::from_str(&trash_row.2)?;
        let mut phase_events = Vec::new();
        let mut withhold_sessions = false;
        let mut restored = match trash_row.1.as_str() {
            "scene" => {
                restore_scene_in_tx(&tx, &payload.project_id, &payload.item_id, &item_payload)?
            }
            "grid-chapter" => restore_grid_chapter_in_tx(
                &tx,
                &payload.project_id,
                &payload.item_id,
                &item_payload,
            )?,
            "codex-entry" => restore_codex_in_tx(
                &tx,
                &payload.project_id,
                &payload.item_id,
                &item_payload,
                &mut phase_events,
                &mut withhold_sessions,
            )?,
            "snippet" => {
                restore_snippet_in_tx(&tx, &payload.project_id, &payload.item_id, &item_payload)?
            }
            "map-sticky" => restore_map_sticky_in_tx(
                &tx,
                &payload.project_id,
                &payload.item_id,
                &item_payload,
                &payload,
            )?,
            "foreshadow" => {
                restore_foreshadow_in_tx(&tx, &payload.project_id, &payload.item_id, &item_payload)?
            }
            other => anyhow::bail!("unsupported structural Trash subKind '{other}'"),
        };
        restore_editor_stickies_in_tx(
            &tx,
            &payload.project_id,
            &payload.item_id,
            &trash_row.1,
            &item_payload,
            &mut restored,
        )?;
        let mut skipped_links = Vec::new();
        if matches!(trash_row.1.as_str(), "scene" | "codex-entry" | "snippet") {
            let links = match item_payload["originalId"]
                .as_str()
                .filter(|id| !id.is_empty())
            {
                Some(original) => links::restore(
                    &tx,
                    &payload.project_id,
                    &trash_row.1,
                    original,
                    &payload.item_id,
                    &restored.new_id,
                    withhold_sessions,
                )?,
                None => None,
            };
            if links.as_ref().is_none_or(|outcome| outcome.unrecorded) {
                restored.broken_links.push("linksNotSaved".into());
            }
            let mut outcome = links.unwrap_or_default();
            links::finish(
                &tx, &payload.project_id, &trash_row.1, &item_payload, &mut restored, &mut outcome,
            )?;
            skipped_links = outcome.skipped;
            phase_events.extend(outcome.events);
        }
        if trash_row.1 == "foreshadow" {
            // 伏線の持ち物は控えないので、削除の履歴から件数だけを知らせる。
            let unsaved = match item_payload["originalId"].as_str() {
                Some(original) => links::foreshadow_unsaved(&tx, &payload.project_id, original)?,
                None => None,
            };
            match unsaved {
                Some(unsaved) => skipped_links = unsaved,
                None => restored.broken_links.push("linksNotSaved".into()),
            }
            if let Some(original) = item_payload["originalId"].as_str() {
                let mut outcome = links::restore(
                    &tx, &payload.project_id, "foreshadow", original, &payload.item_id, &restored.new_id, false,
                )?.unwrap_or_default();
                links::finish(
                    &tx, &payload.project_id, "foreshadow", &item_payload, &mut restored, &mut outcome,
                )?;
                skipped_links.extend(outcome.skipped);
                phase_events.extend(outcome.events);
            }
        }
        let object_key = narrative_object_key(restored.entity_kind, &restored.new_id);
        // 同じ復元で作った本体や段階の参照は、最終状態を復元の事象に含める。
        let mut changes: Vec<NarrativeChangeEventInput> = Vec::new();
        let mut positions = std::collections::HashMap::new();
        for event in phase_events {
            if event.object_key == object_key {
                continue;
            }
            let index = *positions.entry(event.object_key.clone()).or_insert(changes.len());
            if let Some(prior) = changes.get_mut(index) {
                prior.after_version = event.after_version;
                prior.after_digest = event.after_digest;
                if prior.mutation_kind != "restore" {
                    prior.changed_paths.extend(event.changed_paths);
                    prior.changed_paths.sort();
                    prior.changed_paths.dedup();
                    prior.structural_impact = Some(json!({ "changedPaths": prior.changed_paths }));
                }
            } else {
                changes.push(event);
            }
        }
        let feed_state = restored_feed_state(&tx, &payload.project_id, &object_key, &restored)?;
        let occurred_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let timestamp = Utc::now().timestamp_millis();
        let change_event_uid = uuid::Uuid::new_v4().to_string();
        let canonical_payload = json!({
            "requestId": payload.request_id,
            "itemId": payload.item_id,
            "subKind": trash_row.1,
            "newId": restored.new_id,
            "brokenLinks": restored.broken_links,
        });
        append_canonical_and_narrative_change_in_tx(
            &tx,
            &payload.project_id,
            &payload.session_id,
            &AppendChangeEvent {
                event_uid: change_event_uid.clone(),
                scene_id: restored.scene_id.clone(),
                domain: "trash".to_string(),
                op_type: "trash.restore".to_string(),
                entity_type: Some(restored.entity_kind.to_string()),
                entity_id: Some(restored.new_id.clone()),
                payload: canonical_payload.to_string(),
                timestamp,
            },
            &AppendNarrativeChangeTransactionInput {
                project_id: payload.project_id.clone(),
                request_id: payload.request_id.clone(),
                source_domain: "trash.restore".to_string(),
                source_change_event_uid: change_event_uid,
                cause_kind: NarrativeChangeCauseKind::Forward,
                origin: NarrativeChangeOrigin::Restore,
                original_transaction_id: None,
                commit_id: None,
                journal_id: None,
                undo_journal_id: None,
                application_ids: Vec::new(),
                occurred_at,
                events: std::iter::once(NarrativeChangeEventInput {
                    object_key,
                    change_kind: restored.change_kind.to_string(),
                    mutation_kind: "restore".to_string(),
                    before_version: None,
                    before_digest: None,
                    after_version: feed_state.get("version").and_then(Value::as_i64),
                    after_digest: Some(narrative_snapshot_digest(&feed_state)?),
                    changed_paths: vec!["/".to_string()],
                    text_impact: None,
                    structural_impact: Some(json!({ "changedPaths": ["/"] })),
                })
                .chain(changes)
                .collect(),
            },
        )?;
        let deleted = tx.execute(
            "DELETE FROM trash_items WHERE id = ?1 AND project_id = ?2",
            params![payload.item_id, payload.project_id],
        )?;
        anyhow::ensure!(deleted == 1, "Trash item disappeared during restore");
        let result = TrashBinRestoreResult {
            new_id: restored.new_id,
            broken_links: restored.broken_links,
            skipped_links,
        };
        insert_idempotent_response(
            &tx,
            &idempotency_request,
            &payload.project_id,
            &serde_json::to_value(&result)?,
        )?;
        if trash_row.1 == "codex-entry" {
            crate::codex_fts::flush_codex_fts_before_commit(&tx);
        }
        tx.commit()?;
        if trash_row.1 == "codex-entry" {
            db.check_same_surfaces_after_commit(conn, &payload.project_id);
        }
        Ok(result)
    })
}

/// project の trash item を deleted_at 降順で返す (既定 50 件)。
pub fn list(db: &Database, project_id: String, limit: Option<i64>) -> anyhow::Result<Vec<Value>> {
    let limit = limit.unwrap_or(50);
    let rows = db.execute(
        "SELECT * FROM trash_items
         WHERE project_id = ?
         ORDER BY deleted_at DESC
         LIMIT ?",
        &[Value::String(project_id), Value::Number(limit.into())],
        "all",
    )?;
    Ok(rows.into_iter().map(Value::Object).collect())
}

pub fn delete(db: &Database, id: String) -> anyhow::Result<()> {
    db.execute(
        "DELETE FROM trash_items WHERE id = ?",
        &[Value::String(id)],
        "run",
    )?;
    Ok(())
}

pub fn clear_all(db: &Database, project_id: String) -> anyhow::Result<()> {
    db.execute(
        "DELETE FROM trash_items WHERE project_id = ?",
        &[Value::String(project_id)],
        "run",
    )?;
    Ok(())
}

/// 期日切れ・件数超過のアイテムを刈り取り、残件数を返す。
/// Phase 1 では起動時に呼ぶだけ (バックグラウンド実行は Phase 7)。
pub fn prune(
    db: &Database,
    project_id: String,
    retention_days: i64,
    max_count: i64,
) -> anyhow::Result<i64> {
    let cutoff = (Utc::now() - chrono::Duration::days(retention_days)).to_rfc3339();
    db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "DELETE FROM trash_link_snapshots WHERE project_id=?1 AND item_id IS NULL
                AND julianday(created_at) < julianday('now','-1 day')",
            [&project_id],
        )?;
        for (table, time) in [
            ("trash_items", "deleted_at"),
            ("trash_restored_ids", "created_at"),
        ] {
            tx.execute(
                &format!(
                    "DELETE FROM {table} WHERE project_id=?1 AND julianday({time}) < julianday(?2)"
                ),
                params![project_id, cutoff],
            )?;
            tx.execute(
                &format!(
                    "DELETE FROM {table} WHERE rowid IN (
                    SELECT rowid FROM {table} WHERE project_id=?1
                    ORDER BY {time} DESC, rowid DESC LIMIT -1 OFFSET ?2)"
                ),
                params![project_id, max_count],
            )?;
        }
        links::prune_pending(&tx, &project_id, &cutoff, max_count)?;
        let count = tx.query_row(
            "SELECT count(*) FROM trash_items WHERE project_id=?1",
            [&project_id],
            |r| r.get(0),
        )?;
        tx.commit()?;
        Ok(count)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    mod exposure;
    mod fields;
    mod link_writers;
    mod links;
    mod map_sticky_authorship;
    mod notices;
    mod phases;
    mod stickies;
    mod tree_order;

    fn test_db() -> Database {
        crate::test_support::current_schema_memory().expect("current-schema fixture")
    }

    /// trash_items.project_id は projects(id) への FK (foreign_keys=ON) なので
    /// migrate が seed する 'default-project' を使う。
    const PROJECT: &str = "default-project";

    fn payload(preview: &str, deleted_at: &str) -> TrashBinCreatePayload {
        TrashBinCreatePayload {
            id: None,
            link_receipt_id: None,
            project_id: PROJECT.to_string(),
            kind: "text-fragment".to_string(),
            sub_kind: "text-fragment".to_string(),
            origin_scene_id: None,
            origin_codex_id: None,
            preview_text: preview.to_string(),
            preview_meta: None,
            payload: "{\"text\":\"…\"}".to_string(),
            char_count: preview.chars().count() as i64,
            is_interesting: false,
            deleted_at: Some(deleted_at.to_string()),
        }
    }

    fn structure_payload(id: &str, sub_kind: &str, value: Value) -> TrashBinCreatePayload {
        TrashBinCreatePayload {
            id: Some(id.to_string()),
            link_receipt_id: None,
            project_id: PROJECT.to_string(),
            kind: "structure-item".to_string(),
            sub_kind: sub_kind.to_string(),
            origin_scene_id: None,
            origin_codex_id: None,
            preview_text: "restore candidate".to_string(),
            preview_meta: None,
            payload: value.to_string(),
            char_count: 17,
            is_interesting: true,
            deleted_at: Some("2026-08-13T00:00:00Z".to_string()),
        }
    }

    fn scene_structure_payload(id: &str) -> TrashBinCreatePayload {
        structure_payload(
            id,
            "scene",
            json!({
                "originalId": "old-scene",
                "title": "Restored Scene",
                "body": "{\"type\":\"doc\",\"content\":[]}",
                "beats": "[]",
                "povCharacterId": null,
                "folderHintId": null,
                "folderHintName": null,
                "metadata": {
                    "synopsis": "restored synopsis",
                    "status": "draft",
                    "nodeType": "scene",
                    "locationId": null,
                    "sortOrder": "b0",
                    "storyTimeOrder": null,
                    "storyTimeLabel": null
                },
                "charCount": 0
            }),
        )
    }

    fn restore_request(item_id: &str) -> TrashBinRestorePayload {
        TrashBinRestorePayload {
            request_id: format!("restore-request:{item_id}"),
            session_id: "session-1".to_string(),
            project_id: PROJECT.to_string(),
            item_id: item_id.to_string(),
            board_id_override: None,
            drop_x: None,
            drop_y: None,
        }
    }

    #[test]
    fn create_list_delete_roundtrip() {
        let db = test_db();
        let created = create(
            &db,
            payload("消した文字屑（日本語）", "2026-07-10T00:00:00Z"),
        )
        .expect("create");
        assert_eq!(
            created["preview_text"].as_str(),
            Some("消した文字屑（日本語）"),
            "SELECT * の行が snake_case 列名のまま返る"
        );
        let id = created["id"].as_str().expect("id").to_string();

        let listed = list(&db, PROJECT.to_string(), None).expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0]["id"].as_str(), Some(id.as_str()));

        delete(&db, id).expect("delete");
        assert!(list(&db, PROJECT.to_string(), None)
            .expect("list after delete")
            .is_empty());
    }

    #[test]
    fn codex_trash_roundtrip_preserves_readings() -> anyhow::Result<()> {
        use crate::agent_writes::{agent_codex_delete_impl, AgentCodexDeletePayload};

        let db = test_db();
        let readings = r#"{"霞":["かすみ",null,"かすみん"],"霞姫":["かすみひめ"],"別名":42}"#;
        db.execute(
            "INSERT INTO codex_entries (id, project_id, name, type, readings)
             VALUES ('original', ?1, '霞', 'lore', ?2)",
            &[json!(PROJECT), json!(readings)],
            "run",
        )?;
        let entry = db.execute(
            "SELECT name, type AS category, readings FROM codex_entries WHERE id = 'original'",
            &[],
            "get",
        )?;
        agent_codex_delete_impl(
            &db,
            AgentCodexDeletePayload {
                project_id: PROJECT.into(),
                session_id: "session-1".into(),
                surface: None,
                entry_id: "original".into(),
                base_version: 0,
            },
        )?;
        create(
            &db,
            structure_payload("item", "codex-entry", json!(entry[0])),
        )?;
        let result = restore(&db, restore_request("item"))?;
        let rows = db.execute(
            "SELECT id, readings FROM codex_entries WHERE project_id = ?1",
            &[json!(PROJECT)],
            "all",
        )?;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], result.new_id);
        assert_eq!(rows[0]["readings"], readings);
        Ok(())
    }

    #[test]
    fn codex_trash_restores_legacy_and_non_text_readings_as_null() -> anyhow::Result<()> {
        let db = test_db();
        for (id, fields) in [
            ("legacy", json!({"name": "霞", "category": "lore"})),
            (
                "invalid",
                json!({"name": "霞", "category": "lore", "readings": 42}),
            ),
        ] {
            create(&db, structure_payload(id, "codex-entry", fields))?;
            let result = restore(&db, restore_request(id))?;
            let rows = db.execute(
                "SELECT readings FROM codex_entries WHERE id = ?1",
                &[json!(result.new_id)],
                "get",
            )?;
            assert_eq!(rows[0]["readings"], Value::Null);
        }
        Ok(())
    }

    fn body_mention_generation(db: &Database) -> Option<String> {
        let rows = db
            .execute(
                "SELECT value FROM project_settings WHERE project_id = ?1 AND key = ?2",
                &[
                    json!(PROJECT),
                    json!(grimodex_core::body_mention_index::BODY_MENTION_GENERATION_KEY),
                ],
                "all",
            )
            .expect("read the body mention generation");
        rows.first()
            .and_then(|row| row["value"].as_str())
            .map(str::to_string)
    }

    #[test]
    fn only_restoring_a_codex_entry_renews_the_body_mention_generation() -> anyhow::Result<()> {
        let db = test_db();
        create(&db, scene_structure_payload("scene"))?;
        restore(&db, restore_request("scene"))?;
        assert_eq!(body_mention_generation(&db), None);

        let fields = json!({"name": "霞", "category": "lore"});
        create(
            &db,
            structure_payload("first", "codex-entry", fields.clone()),
        )?;
        restore(&db, restore_request("first"))?;
        let first = body_mention_generation(&db);
        assert!(first.is_some());
        restore(&db, restore_request("first"))?;
        assert_eq!(body_mention_generation(&db), first, "replay");

        create(&db, structure_payload("second", "codex-entry", fields))?;
        restore(&db, restore_request("second"))?;
        let second = body_mention_generation(&db);
        assert!(second.is_some() && second != first);
        Ok(())
    }

    #[test]
    fn structural_restore_is_atomic_ordered_and_retry_safe() {
        let db = test_db();
        create(&db, scene_structure_payload("trash-scene-1")).expect("create Trash row");

        let first = restore(&db, restore_request("trash-scene-1")).expect("restore Scene");
        assert_eq!(first.new_id, "restored-scene:trash-scene-1");
        assert_eq!(first.broken_links, ["linksNotSaved"]);
        let mut replay_request = restore_request("trash-scene-1");
        replay_request.session_id = "session-after-restart".to_string();
        let replay = restore(&db, replay_request).expect("retry restore");
        assert_eq!(replay, first);

        db.with_conn(|conn| {
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM tree_nodes WHERE id = ?1 AND project_id = ?2",
                    params![first.new_id, PROJECT],
                    |row| row.get::<_, i64>(0),
                )?,
                1
            );
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM trash_items WHERE id = 'trash-scene-1'",
                    [],
                    |row| row.get::<_, i64>(0),
                )?,
                0
            );
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM change_events
                      WHERE project_id = ?1 AND op_type = 'trash.restore'",
                    [PROJECT],
                    |row| row.get::<_, i64>(0),
                )?,
                1
            );
            let feed = conn.query_row(
                "SELECT t.origin, t.request_id, e.event_ordinal, e.mutation_kind,
                        e.object_key_json
                   FROM narrative_change_transactions t
                   JOIN narrative_change_events e ON e.transaction_id = t.id
                  WHERE t.project_id = ?1 AND t.source_domain = 'trash.restore'",
                [PROJECT],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                    ))
                },
            )?;
            assert_eq!(feed.0, "restore");
            assert_eq!(feed.1, "restore-request:trash-scene-1");
            assert_eq!(feed.2, 0);
            assert_eq!(feed.3, "restore");
            assert_eq!(
                serde_json::from_str::<Value>(&feed.4)?,
                json!({
                    "kind": "scene",
                    "sceneId": "restored-scene:trash-scene-1"
                })
            );
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM idempotency_requests
                      WHERE domain = 'trash_bin_restore'
                        AND request_id = 'restore-request:trash-scene-1'",
                    [],
                    |row| row.get::<_, i64>(0),
                )?,
                1
            );
            Ok(())
        })
        .expect("inspect restore");
    }

    #[test]
    fn structural_restore_rejects_cross_project_authority() {
        let db = test_db();
        create(&db, scene_structure_payload("trash-cross-project")).expect("create Trash row");
        db.with_conn(|conn| {
            conn.execute("INSERT INTO projects (id, title) VALUES ('p2', 'Two')", [])?;
            Ok(())
        })
        .expect("create second project");
        let mut request = restore_request("trash-cross-project");
        request.project_id = "p2".to_string();
        let error = restore(&db, request).expect_err("reject cross-project restore");
        assert!(error.to_string().contains("not owned by projectId"));
        db.with_conn(|conn| {
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM trash_items WHERE id = 'trash-cross-project'",
                    [],
                    |row| row.get::<_, i64>(0),
                )?,
                1
            );
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM tree_nodes WHERE id = 'restored-scene:trash-cross-project'",
                    [],
                    |row| row.get::<_, i64>(0),
                )?,
                0
            );
            Ok(())
        })
        .expect("inspect rejected restore");
    }

    #[test]
    fn feed_append_failure_rolls_back_restore_and_trash_consumption() {
        let db = test_db();
        create(&db, scene_structure_payload("trash-feed-failure")).expect("create Trash row");
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER fail_trash_feed
                   BEFORE INSERT ON narrative_change_transactions
                   WHEN NEW.source_domain = 'trash.restore'
                 BEGIN
                   SELECT RAISE(ABORT, 'forced trash feed failure');
                 END;",
            )?;
            Ok(())
        })
        .expect("install failure trigger");

        let error =
            restore(&db, restore_request("trash-feed-failure")).expect_err("Feed append must fail");
        assert!(error.to_string().contains("forced trash feed failure"));
        db.with_conn(|conn| {
            for (sql, expected) in [
                (
                    "SELECT COUNT(*) FROM trash_items WHERE id = 'trash-feed-failure'",
                    1,
                ),
                (
                    "SELECT COUNT(*) FROM tree_nodes WHERE id = 'restored-scene:trash-feed-failure'",
                    0,
                ),
                (
                    "SELECT COUNT(*) FROM change_events WHERE op_type = 'trash.restore'",
                    0,
                ),
                (
                    "SELECT COUNT(*) FROM narrative_change_transactions WHERE source_domain = 'trash.restore'",
                    0,
                ),
                (
                    "SELECT COUNT(*) FROM idempotency_requests WHERE domain = 'trash_bin_restore'",
                    0,
                ),
            ] {
                assert_eq!(
                    conn.query_row(sql, [], |row| row.get::<_, i64>(0))?,
                    expected,
                    "{sql}"
                );
            }
            Ok(())
        })
        .expect("inspect rollback");
    }

    #[test]
    fn create_rejects_invalid_values_without_persisting_rows_or_receipts() {
        let db = test_db();
        let mut valid = payload("消した文字屑", "2026-07-10T00:00:00.123Z");
        valid.id = Some("trash-invalid-value-request".to_string());
        let mut invalid_count = valid.clone();
        invalid_count.char_count = -1;
        let mut invalid_json = valid.clone();
        invalid_json.payload = "{".to_string();
        let mut invalid_date = valid.clone();
        invalid_date.deleted_at = Some("2026-02-30T00:00:00Z".to_string());
        let mut non_utc_date = valid.clone();
        non_utc_date.deleted_at = Some("2026-07-10T09:00:00+09:00".to_string());

        for (request, field) in [
            (invalid_count, "charCount"),
            (invalid_json, "payload"),
            (invalid_date, "deletedAt"),
            (non_utc_date, "deletedAt"),
        ] {
            let err = create(&db, request).expect_err("invalid create");
            assert!(err.to_string().contains(field), "{err}");
            assert!(list(&db, PROJECT.to_string(), None).unwrap().is_empty());
            let receipts = db
                .execute(
                    "SELECT request_id FROM idempotency_requests WHERE domain = 'trash_bin_create'",
                    &[],
                    "all",
                )
                .expect("read ledger");
            assert!(receipts.is_empty());
        }

        let created = create(&db, valid.clone()).expect("valid create");
        assert_eq!(created["deleted_at"], "2026-07-10T00:00:00.123Z");
        let retry = create(&db, valid).expect("retry valid create");
        assert_eq!(retry["id"], created["id"]);
        assert_eq!(retry["__idempotency"]["replayed"], true);
        assert_eq!(list(&db, PROJECT.to_string(), None).unwrap().len(), 1);
    }

    #[test]
    fn create_is_idempotent_by_client_id_and_conflicts_on_payload_change() {
        let db = test_db();
        let mut request = payload("SECRET_TRASH_MANUSCRIPT_SENTINEL", "2026-07-10T00:00:00Z");
        request.id = Some("trash-request-1".to_string());
        let first = create(&db, request.clone()).expect("first create");
        let ledger = db
            .execute(
                "SELECT tombstone_json FROM idempotency_requests
                  WHERE domain = 'trash_bin_create'
                    AND request_id = 'trash-request-1'",
                &[],
                "get",
            )
            .expect("read ledger");
        assert!(!ledger[0]["tombstone_json"]
            .as_str()
            .expect("tombstone")
            .contains("SECRET_TRASH_MANUSCRIPT_SENTINEL"));
        let retry = create(&db, request.clone()).expect("exact retry");
        assert_eq!(retry["id"], first["id"]);
        assert_eq!(first["__idempotency"]["replayed"], Value::Bool(false));
        assert_eq!(retry["__idempotency"]["replayed"], Value::Bool(true));
        assert_eq!(retry["__idempotency"]["entityPresent"], Value::Bool(true));

        prune(&db, PROJECT.to_string(), 1, 0).expect("prune created entity");
        let deleted_retry = create(&db, request.clone()).expect("retry after prune");
        assert_eq!(deleted_retry["id"], first["id"]);
        assert_eq!(
            deleted_retry["__idempotency"]["entityPresent"],
            Value::Bool(false)
        );

        let mut conflicting = request;
        conflicting.preview_text = "別の文字屑".to_string();
        let error = create(&db, conflicting).expect_err("payload conflict");
        assert!(error
            .to_string()
            .contains("TRASH_BIN_CREATE_IDEMPOTENCY_CONFLICT"));
        assert!(list(&db, PROJECT.to_string(), None)
            .expect("list")
            .is_empty());
    }

    #[test]
    fn omitted_deleted_at_is_assigned_once_and_survives_reopen() {
        let path = std::env::temp_dir().join(format!(
            "grimodex-trash-idempotency-{}.db",
            uuid::Uuid::new_v4()
        ));
        let mut request = payload("再送", "unused");
        request.id = Some("trash-reopen-request".to_string());
        request.deleted_at = None;

        let first = {
            let db = Database::new(&path).expect("open database");
            db.migrate().expect("migrate");
            create(&db, request.clone()).expect("first create")
        };
        let retry = {
            let db = Database::new(&path).expect("reopen database");
            db.migrate().expect("migrate after reopen");
            create(&db, request).expect("retry after reopen")
        };
        assert_eq!(retry["deleted_at"], first["deleted_at"]);
        assert_eq!(retry["__idempotency"]["replayed"], Value::Bool(true));

        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(path.with_extension("db-wal"));
        let _ = std::fs::remove_file(path.with_extension("db-shm"));
    }

    #[test]
    fn json_string_key_order_is_semantic_but_explicit_deleted_at_is_not() {
        let db = test_db();
        let mut first = payload("json", "2026-07-10T00:00:00Z");
        first.id = Some("trash-json-request".to_string());
        first.preview_meta = Some(r#"{"b":2,"a":{"y":2,"x":1}}"#.to_string());
        first.payload = r#"{"text":"same","meta":{"b":2,"a":1}}"#.to_string();
        create(&db, first.clone()).expect("first create");

        let mut reordered = first.clone();
        reordered.preview_meta = Some(r#"{"a":{"x":1,"y":2},"b":2}"#.to_string());
        reordered.payload = r#"{"meta":{"a":1,"b":2},"text":"same"}"#.to_string();
        let replay = create(&db, reordered).expect("semantic JSON retry");
        assert_eq!(replay["__idempotency"]["replayed"], Value::Bool(true));

        let mut changed_time = first;
        changed_time.deleted_at = Some("2026-07-11T00:00:00Z".to_string());
        let error = create(&db, changed_time).expect_err("timestamp conflict");
        assert!(error
            .to_string()
            .contains("TRASH_BIN_CREATE_IDEMPOTENCY_CONFLICT"));
    }

    #[test]
    fn list_respects_limit_and_order() {
        let db = test_db();
        create(&db, payload("古い", "2026-07-01T00:00:00Z")).expect("create old");
        create(&db, payload("新しい", "2026-07-09T00:00:00Z")).expect("create new");
        let limited = list(&db, PROJECT.to_string(), Some(1)).expect("list limit 1");
        assert_eq!(limited.len(), 1);
        assert_eq!(
            limited[0]["preview_text"].as_str(),
            Some("新しい"),
            "deleted_at 降順の先頭"
        );
    }

    #[test]
    fn clear_all_deletes_only_target_project() {
        let db = test_db();
        create(&db, payload("a", "2026-07-01T00:00:00Z")).expect("create");
        create(&db, payload("b", "2026-07-02T00:00:00Z")).expect("create");
        clear_all(&db, PROJECT.to_string()).expect("clear_all");
        assert!(list(&db, PROJECT.to_string(), None)
            .expect("list after clear")
            .is_empty());
    }

    #[test]
    fn prune_drops_expired_and_over_count_items() {
        let db = test_db();
        let now = chrono::Utc::now();
        let expired = (now - chrono::Duration::days(365)).to_rfc3339();
        let i1 = (now - chrono::Duration::days(3)).to_rfc3339();
        let i2 = (now - chrono::Duration::days(2)).to_rfc3339();
        let i3 = (now - chrono::Duration::days(1)).to_rfc3339();
        // 期日切れ (retention 60 日をはるかに超える古さ)
        create(&db, payload("期日切れ", &expired)).expect("create expired");
        // 新しいもの 3 件
        create(&db, payload("i1", &i1)).expect("create");
        create(&db, payload("i2", &i2)).expect("create");
        create(&db, payload("i3", &i3)).expect("create");

        // retention で 1 件、max_count=2 で古い方からもう 1 件消え、残 2 件。
        let remaining = prune(&db, PROJECT.to_string(), 60, 2).expect("prune");
        assert_eq!(remaining, 2);
        let rows = list(&db, PROJECT.to_string(), None).expect("list after prune");
        let previews: Vec<_> = rows
            .iter()
            .map(|r| r["preview_text"].as_str().unwrap_or_default())
            .collect();
        assert_eq!(previews, vec!["i3", "i2"], "新しい 2 件だけが残る");
    }

    /// SDEF/1 A2: a Scene restored from the Trash is `unknown` even when the
    /// project has a default (R10).
    #[test]
    fn sdef_trash_restore_does_not_inherit_the_project_default() {
        let db = test_db();
        crate::narrative_extraction::scene_scope_default_tests::set_main_line_default(&db, PROJECT);
        create(&db, scene_structure_payload("trash-sdef")).expect("create Trash row");
        let restored = restore(&db, restore_request("trash-sdef")).expect("restore Scene");
        let markers = crate::narrative_extraction::scene_scope_default_tests::markers(&db, PROJECT);
        assert_eq!(markers, vec![(restored.new_id, "unknown".to_string())]);
    }

    #[test]
    fn foreshadow_trash_restore_defaults_missing_secret_to_false() {
        let db = test_db();
        for (item_id, payload, expected_secret) in [
            (
                "trash-foreshadow-no-secret",
                json!({"title": "Visible by default"}),
                0,
            ),
            (
                "trash-foreshadow-secret",
                json!({"title": "Explicit secret", "secret": true}),
                1,
            ),
        ] {
            create(&db, structure_payload(item_id, "foreshadow", payload))
                .expect("create Foreshadow Trash row");
            let restored = restore(&db, restore_request(item_id)).expect("restore Foreshadow");
            let secret: i64 = db
                .with_conn(|conn| {
                    Ok(conn.query_row(
                        "SELECT secret FROM foreshadows WHERE id = ?1",
                        [&restored.new_id],
                        |row| row.get(0),
                    )?)
                })
                .expect("read restored secret");
            assert_eq!(secret, expected_secret);
        }
    }
}
