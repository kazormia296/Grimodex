use std::collections::{HashMap, HashSet};

use rusqlite::{types::Value as SqlValue, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::{
    query_rows, LossNotice, RawRow, RestoreScope, SnapshotInsertPlan, SnapshotRestoreTable,
};

const SCOPE: &str = "entity_settings";
/// Project setting that lists the registered external roots.
const EXTERNAL_ROOTS_KEY: &str = "external.roots";
const EXTERNAL_URI_PREFIX: &str = "external-root://";

pub(super) fn capture(conn: &Connection, project_id: &str) -> anyhow::Result<Value> {
    let project = [SqlValue::Text(project_id.to_owned())];
    let tree_nodes = query_rows(
        conn,
        "SELECT id, context_mode, aliases, excluded_aliases, archived_at, source_uri, source_mtime
           FROM tree_nodes WHERE project_id = ?1 ORDER BY id",
        &project,
    )?;
    let codex_entries = query_rows(
        conn,
        "SELECT entry.id, entry.readings, entry.tags_cache,
                CASE WHEN session.project_id = ?1 THEN entry.source_chat_message_id ELSE NULL END
                  AS source_chat_message_id
           FROM codex_entries AS entry
           LEFT JOIN chat_messages AS message ON message.id = entry.source_chat_message_id
           LEFT JOIN chat_sessions AS session ON session.id = message.session_id
          WHERE entry.project_id = ?1 ORDER BY entry.id",
        &project,
    )?;
    let snippets = query_rows(
        conn,
        "SELECT id, content_source, usage_count, tags_cache
           FROM snippets WHERE project_id = ?1 ORDER BY id",
        &project,
    )?;
    Ok(json!({"treeNodes": tree_nodes, "codexEntries": codex_entries, "snippets": snippets}))
}

fn records(payload: &Value, key: &str) -> Option<HashMap<String, RawRow>> {
    let rows = payload.get(key)?.as_array()?;
    let mut records = HashMap::with_capacity(rows.len());
    for value in rows {
        let row = value.as_object()?;
        let id = row.get("id")?.as_str()?.to_owned();
        if records.insert(id, row.clone()).is_some() {
            return None;
        }
    }
    Some(records)
}

fn parse_settings(payload: &str) -> Option<Settings> {
    let value: Value = serde_json::from_str(payload).ok()?;
    Some(Settings {
        tree: records(&value, "treeNodes")?,
        codex: records(&value, "codexEntries")?,
        snippets: records(&value, "snippets")?,
    })
}

#[cfg(test)]
pub(super) fn parse(payload: &str) -> Option<(Vec<RawRow>, Vec<RawRow>, Vec<RawRow>)> {
    let settings = parse_settings(payload)?;
    Some((
        settings.tree.into_values().collect(),
        settings.codex.into_values().collect(),
        settings.snippets.into_values().collect(),
    ))
}

#[derive(Default)]
struct Settings {
    tree: HashMap<String, RawRow>,
    codex: HashMap<String, RawRow>,
    snippets: HashMap<String, RawRow>,
}

#[derive(Default)]
struct Counts {
    tightened: HashSet<String>,
    unverified_notes: i64,
    /// Scenes restored without their external link.
    detached_scenes: i64,
}

impl Counts {
    fn notices(self) -> Vec<LossNotice> {
        let mut notices = Vec::new();
        if !self.tightened.is_empty() {
            notices.push(LossNotice {
                kind: "ai_setting_tightened".to_owned(),
                count: self.tightened.len() as i64,
            });
        }
        if self.unverified_notes > 0 {
            notices.push(LossNotice {
                kind: "ai_setting_unverified".to_owned(),
                count: self.unverified_notes,
            });
        }
        if self.detached_scenes > 0 {
            notices.push(LossNotice {
                kind: "external_scene_detached".to_owned(),
                count: self.detached_scenes,
            });
        }
        notices
    }
}

fn mode_rank(value: Option<&Value>) -> u8 {
    match value {
        None | Some(Value::Null) => 1,
        Some(Value::String(value)) if value == "always" => 0,
        Some(Value::String(value)) if value == "mentioned" => 1,
        Some(Value::String(value)) if value == "suppress" => 2,
        Some(Value::String(value)) if value == "hidden" => 3,
        Some(_) => 3,
    }
}

fn mode_at_rank(rank: u8) -> Value {
    match rank {
        0 => Value::String("always".to_owned()),
        1 => Value::String("mentioned".to_owned()),
        2 => Value::String("suppress".to_owned()),
        _ => Value::String("hidden".to_owned()),
    }
}

fn merge_phase_mode(current: &Value, snapshot: &Value) -> Value {
    if current.is_null() {
        if snapshot.is_null()
            || snapshot.as_str().is_some_and(|value| {
                matches!(value, "always" | "mentioned" | "suppress" | "hidden")
            })
        {
            snapshot.clone()
        } else {
            Value::String("hidden".to_owned())
        }
    } else if mode_rank(Some(current)) == 3 {
        Value::String("hidden".to_owned())
    } else if snapshot.is_null()
        || mode_rank(Some(snapshot)) == 3
        || mode_rank(Some(current)) >= mode_rank(Some(snapshot))
    {
        current.clone()
    } else {
        snapshot.clone()
    }
}

/// A missing override has no strength: from it, only `hidden` is stronger.
fn phase_mode_tightened(old: &Value, new: &Value) -> bool {
    let floor = if old.is_null() {
        mode_rank(Some(&Value::String("suppress".to_owned())))
    } else {
        mode_rank(Some(old))
    };
    !new.is_null() && mode_rank(Some(new)) > floor
}

fn id(row: &RawRow, table: SnapshotRestoreTable) -> anyhow::Result<&str> {
    row.get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow::anyhow!("project snapshot {} row has no id", table.as_str()))
}

fn row_map(
    conn: &Connection,
    table: SnapshotRestoreTable,
    project_id: &str,
) -> anyhow::Result<HashMap<String, RawRow>> {
    let sql = format!("SELECT * FROM {} WHERE project_id = ?1", table.as_str());
    Ok(
        query_rows(conn, &sql, &[SqlValue::Text(project_id.to_owned())])?
            .into_iter()
            .filter_map(|row| {
                let key = row.get("id").and_then(Value::as_str)?.to_owned();
                Some((key, row))
            })
            .collect(),
    )
}

fn phase_rows(conn: &Connection, project_id: &str) -> anyhow::Result<HashMap<String, RawRow>> {
    Ok(query_rows(
        conn,
        "SELECT phase.* FROM codex_entry_phases AS phase
          JOIN codex_entries AS entry ON entry.id = phase.entry_id
         WHERE entry.project_id = ?1",
        &[SqlValue::Text(project_id.to_owned())],
    )?
    .into_iter()
    .filter_map(|row| {
        let key = row.get("id").and_then(Value::as_str)?.to_owned();
        Some((key, row))
    })
    .collect())
}

fn usable_text(row: &RawRow, field: &str) -> Option<Value> {
    match row.get(field) {
        Some(Value::String(_)) => row.get(field).cloned(),
        _ => None,
    }
}

fn usable_nullable_text(row: &RawRow, field: &str) -> Option<Value> {
    match row.get(field) {
        Some(Value::String(_) | Value::Null) => row.get(field).cloned(),
        _ => None,
    }
}

fn usable_content_source(row: &RawRow) -> Option<Value> {
    match row.get("content_source") {
        Some(Value::String(value)) if matches!(value.as_str(), "human" | "ai") => {
            row.get("content_source").cloned()
        }
        Some(Value::Null) => Some(Value::Null),
        _ => None,
    }
}

fn take_uri_pair(target: &mut RawRow, setting: Option<&RawRow>, current: Option<&RawRow>) {
    let pair = |row: &RawRow| {
        Some((
            usable_nullable_text(row, "source_uri")?,
            usable_nullable_text(row, "source_mtime")?,
        ))
    };
    let selected = match current {
        Some(row) => pair(row),
        None => setting.and_then(pair),
    };
    let (uri, mtime) = selected.unwrap_or((Value::Null, Value::Null));
    target.insert("source_uri".to_owned(), uri);
    target.insert("source_mtime".to_owned(), mtime);
}

fn restored_usage_count(setting: Option<&RawRow>, current: Option<&RawRow>) -> i64 {
    setting
        .and_then(|row| row.get("usage_count"))
        .and_then(Value::as_i64)
        .or_else(|| {
            current
                .and_then(|row| row.get("usage_count"))
                .and_then(Value::as_i64)
        })
        .unwrap_or(0)
}

fn take_setting(
    target: &mut RawRow,
    field: &str,
    setting: Option<&RawRow>,
    current: Option<&RawRow>,
    fallback: Value,
    nullable_text: bool,
) {
    let from_setting = setting.and_then(|row| {
        if nullable_text {
            usable_nullable_text(row, field)
        } else {
            usable_text(row, field)
        }
    });
    let from_current = current.and_then(|row| {
        if nullable_text {
            usable_nullable_text(row, field)
        } else {
            usable_text(row, field)
        }
    });
    target.insert(
        field.to_owned(),
        from_setting.or(from_current).unwrap_or(fallback),
    );
}

fn owned_message(conn: &Connection, project_id: &str, value: &Value) -> anyhow::Result<Value> {
    let Some(message_id) = value.as_str() else {
        return Ok(Value::Null);
    };
    let exists = conn
        .query_row(
            "SELECT 1 FROM chat_messages AS message
              JOIN chat_sessions AS session ON session.id = message.session_id
             WHERE message.id = ?1 AND session.project_id = ?2",
            rusqlite::params![message_id, project_id],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    Ok(if exists { value.clone() } else { Value::Null })
}

/// The row that keeps a file claimed by several restored rows: one that holds
/// it now, then the one that held it when captured, then the smallest id.
fn choose_uri_winner(
    ids: &[String],
    settings: &Settings,
    live: &HashMap<String, RawRow>,
    uri: &str,
) -> String {
    let holds = |row: Option<&RawRow>| {
        row.is_some_and(|row| {
            row.get("source_uri").and_then(Value::as_str) == Some(uri) && !is_archived(row)
        })
    };
    let mut candidates = ids
        .iter()
        .filter(|id| holds(live.get(*id)))
        .collect::<Vec<_>>();
    if candidates.is_empty() {
        candidates = ids.iter().collect();
    }
    let captured = candidates
        .iter()
        .filter(|id| holds(settings.tree.get(**id)))
        .collect::<Vec<_>>();
    let winner = match captured.as_slice() {
        [only] => Some(**only),
        _ => candidates.iter().min().copied(),
    };
    winner.cloned().unwrap_or_default()
}

fn resolve_uri_collisions(
    inserts: &mut [SnapshotInsertPlan],
    settings: &Settings,
    live: &HashMap<String, RawRow>,
) -> anyhow::Result<()> {
    let mut groups = HashMap::<String, Vec<(usize, String)>>::new();
    for (index, insert) in inserts.iter().enumerate() {
        if insert.table != SnapshotRestoreTable::TreeNodes
            || insert
                .row
                .get("archived_at")
                .is_some_and(|value| !value.is_null())
        {
            continue;
        }
        if let Some(uri) = insert.row.get("source_uri").and_then(Value::as_str) {
            groups
                .entry(uri.to_owned())
                .or_default()
                .push((index, id(&insert.row, insert.table)?.to_owned()));
        }
    }
    for (uri, group) in groups.into_iter().filter(|(_, group)| group.len() > 1) {
        let ids = group.iter().map(|(_, id)| id.clone()).collect::<Vec<_>>();
        let winner = choose_uri_winner(&ids, settings, live, &uri);
        for (index, node_id) in group {
            if node_id != winner {
                inserts[index]
                    .row
                    .insert("source_uri".to_owned(), Value::Null);
                inserts[index]
                    .row
                    .insert("source_mtime".to_owned(), Value::Null);
            }
        }
    }
    Ok(())
}

fn is_archived(row: &RawRow) -> bool {
    row.get("archived_at").is_some_and(|value| !value.is_null())
}

fn is_folder(row: &RawRow) -> bool {
    row.get("node_type").and_then(Value::as_str) == Some("folder")
}

fn same_body(current: &RawRow, restored: &RawRow) -> bool {
    let body = |row: &RawRow| {
        row.get("content")
            .and_then(Value::as_str)
            .map(str::to_owned)
    };
    let (Some(current), Some(restored)) = (body(current), body(restored)) else {
        return false;
    };
    current == restored
        || matches!(
            (
                serde_json::from_str::<Value>(&current),
                serde_json::from_str::<Value>(&restored),
            ),
            (Ok(current), Ok(restored)) if current == restored
        )
}

/// Whether a Tree row is restored without its link to an external file. This is
/// the only place that decides it. A link outside the registered roots is not
/// restored. A row that the restore brings into the list (absent or archived
/// now, active afterwards) goes without it, and one that stays out of the list
/// keeps it. An active live row keeps it when it is a folder or already holds
/// the same body.
///
/// An active live row that is not a folder and whose body changes also drops the
/// captured `archived_at`: without a link, an archived row is in no list.
fn detaches_link(current: Option<&RawRow>, restored: &mut RawRow, registered: bool) -> bool {
    if current.is_some_and(|current| {
        !is_archived(current) && !is_folder(restored) && !same_body(current, restored)
    }) {
        restored.insert("archived_at".to_owned(), Value::Null);
        return true;
    }
    if !registered {
        return true;
    }
    match current {
        None => !is_archived(restored),
        Some(current) if is_archived(current) => !is_archived(restored),
        Some(_) => false,
    }
}

fn registered_roots(conn: &Connection, project_id: &str) -> anyhow::Result<HashSet<String>> {
    let value = conn
        .query_row(
            "SELECT value FROM project_settings WHERE project_id = ?1 AND key = ?2",
            rusqlite::params![project_id, EXTERNAL_ROOTS_KEY],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let roots = value
        .as_deref()
        .and_then(|value| serde_json::from_str::<Vec<Value>>(value).ok())
        .unwrap_or_default();
    Ok(roots
        .iter()
        .filter_map(|root| root.get("id")?.as_str().map(str::to_owned))
        .collect())
}

fn under_registered_root(uri: &str, roots: &HashSet<String>) -> bool {
    uri.strip_prefix(EXTERNAL_URI_PREFIX)
        .and_then(|rest| rest.split_once('/'))
        .is_some_and(|(root, _)| roots.contains(root))
}

fn clear_link(row: &mut RawRow) {
    row.insert("source_uri".to_owned(), Value::Null);
    row.insert("source_mtime".to_owned(), Value::Null);
}

/// A row shown now that the restore would archive without a usable link is
/// restored active: an archived row without a link is in no list.
fn clear_mark_without_link(current: Option<&RawRow>, restored: &mut RawRow) {
    let shown_now = current.is_some_and(|current| !is_archived(current));
    let unlinked = restored.get("source_uri").is_none_or(Value::is_null);
    if shown_now && unlinked && is_archived(restored) {
        restored.insert("archived_at".to_owned(), Value::Null);
    }
}

/// Sets the link of every restored Tree row. Expects `archived_at` to hold the
/// value taken for the restore; `detaches_link` and `clear_mark_without_link`
/// may clear it.
/// Returns how many Scenes had a link to take and are restored without it.
/// Folders are not counted.
fn resolve_links(
    conn: &Connection,
    project_id: &str,
    inserts: &mut [SnapshotInsertPlan],
    settings: &Settings,
    live: &HashMap<String, RawRow>,
) -> anyhow::Result<i64> {
    let roots = registered_roots(conn, project_id)?;
    let mut linked_scenes = Vec::new();
    for (index, insert) in inserts.iter_mut().enumerate() {
        if insert.table != SnapshotRestoreTable::TreeNodes {
            continue;
        }
        let node_id = id(&insert.row, insert.table)?.to_owned();
        let current = live.get(&node_id);
        take_uri_pair(&mut insert.row, settings.tree.get(&node_id), current);
        let Some(uri) = insert.row.get("source_uri").and_then(Value::as_str) else {
            clear_mark_without_link(current, &mut insert.row);
            continue;
        };
        let registered = under_registered_root(uri, &roots);
        if insert.row.get("node_type").and_then(Value::as_str) == Some("scene") {
            linked_scenes.push(index);
        }
        if detaches_link(current, &mut insert.row, registered) {
            clear_link(&mut insert.row);
        }
        clear_mark_without_link(current, &mut insert.row);
    }
    resolve_uri_collisions(inserts, settings, live)?;
    Ok(linked_scenes
        .into_iter()
        .filter(|index| inserts[*index].row["source_uri"].is_null())
        .count() as i64)
}

/// The tag cache that matches the tag rows of one entry or snippet. A cache
/// that already says the same is kept as it is.
fn tags_cache_from_rows(current: Option<&Value>, mut tags: Vec<(String, Value)>) -> Value {
    tags.sort_by(|left, right| left.0.cmp(&right.0));
    let derived = tags
        .into_iter()
        .map(|(name, color)| json!({"name": name, "color": color}))
        .collect::<Vec<_>>();
    match current.and_then(Value::as_str) {
        None if derived.is_empty() => Value::Null,
        Some(held)
            if serde_json::from_str::<Vec<Value>>(held).is_ok_and(|held| held == derived) =>
        {
            Value::String(held.to_owned())
        }
        _ => Value::String(Value::Array(derived).to_string()),
    }
}

/// Without a captured tag cache, rebuild it from the tag rows that the restore
/// inserts.
fn align_tags_cache(
    conn: &Connection,
    project_id: &str,
    inserts: &mut [SnapshotInsertPlan],
    owner: (SnapshotRestoreTable, SnapshotRestoreTable, &str),
    records: &HashMap<String, RawRow>,
    live: &HashMap<String, RawRow>,
) -> anyhow::Result<()> {
    let (owner_table, link_table, owner_column) = owner;
    let mut tags = row_map(conn, SnapshotRestoreTable::CodexTags, project_id)?;
    for insert in inserts.iter() {
        if insert.table == SnapshotRestoreTable::CodexTags {
            tags.insert(
                id(&insert.row, insert.table)?.to_owned(),
                insert.row.clone(),
            );
        }
    }
    let mut linked = HashMap::<String, Vec<(String, Value)>>::new();
    for insert in inserts.iter().filter(|insert| insert.table == link_table) {
        let text = |column: &str| insert.row.get(column).and_then(Value::as_str);
        let (Some(owner_id), Some(tag)) = (
            text(owner_column),
            text("tag_id").and_then(|tag_id| tags.get(tag_id)),
        ) else {
            continue;
        };
        let Some(name) = tag.get("name").and_then(Value::as_str) else {
            continue;
        };
        linked.entry(owner_id.to_owned()).or_default().push((
            name.to_owned(),
            tag.get("color").cloned().unwrap_or(Value::Null),
        ));
    }
    for insert in inserts
        .iter_mut()
        .filter(|insert| insert.table == owner_table)
    {
        let owner_id = id(&insert.row, insert.table)?.to_owned();
        if records
            .get(&owner_id)
            .and_then(|row| usable_nullable_text(row, "tags_cache"))
            .is_some()
        {
            continue;
        }
        let cache = tags_cache_from_rows(
            live.get(&owner_id).and_then(|row| row.get("tags_cache")),
            linked.remove(&owner_id).unwrap_or_default(),
        );
        insert.row.insert("tags_cache".to_owned(), cache);
    }
    Ok(())
}

pub(super) fn resolve(
    conn: &Connection,
    project_id: &str,
    snapshot_id: &str,
    scopes: &HashSet<RestoreScope>,
    inserts: &mut [SnapshotInsertPlan],
) -> anyhow::Result<Vec<LossNotice>> {
    let payload = conn
        .query_row(
            "SELECT payload_json FROM project_snapshot_aux
              WHERE snapshot_id = ?1 AND scope = ?2",
            rusqlite::params![snapshot_id, SCOPE],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let settings = payload
        .as_deref()
        .and_then(parse_settings)
        .unwrap_or_default();
    let tree_live = if scopes.contains(&RestoreScope::Body) {
        row_map(conn, SnapshotRestoreTable::TreeNodes, project_id)?
    } else {
        HashMap::new()
    };
    let codex_live = if scopes.contains(&RestoreScope::Codex) {
        row_map(conn, SnapshotRestoreTable::CodexEntries, project_id)?
    } else {
        HashMap::new()
    };
    let snippet_live = if scopes.contains(&RestoreScope::Snippet) {
        row_map(conn, SnapshotRestoreTable::Snippets, project_id)?
    } else {
        HashMap::new()
    };
    let phases_live = if scopes.contains(&RestoreScope::Codex) {
        phase_rows(conn, project_id)?
    } else {
        HashMap::new()
    };
    let mut counts = Counts::default();

    if scopes.contains(&RestoreScope::Body) {
        for insert in inserts
            .iter_mut()
            .filter(|insert| insert.table == SnapshotRestoreTable::TreeNodes)
        {
            let node_id = id(&insert.row, insert.table)?.to_owned();
            let current = tree_live.get(&node_id);
            if current.is_some_and(|row| row.get("node_type") != insert.row.get("node_type")) {
                anyhow::bail!("project snapshot tree node type differs from the live node");
            }
            let setting = settings.tree.get(&node_id);
            let before = current.and_then(|row| row.get("context_mode"));
            let base = if let Some(setting) = setting {
                match setting.get("context_mode") {
                    Some(snapshot_mode) => {
                        if !snapshot_mode.is_null()
                            && !snapshot_mode.as_str().is_some_and(|value| {
                                matches!(value, "always" | "mentioned" | "suppress" | "hidden")
                            })
                        {
                            Value::String("hidden".to_owned())
                        } else if let Some(before) = before.filter(|before| {
                            mode_rank(Some(before)) > mode_rank(Some(snapshot_mode))
                        }) {
                            if before.is_null() {
                                Value::Null
                            } else {
                                mode_at_rank(mode_rank(Some(before)))
                            }
                        } else {
                            snapshot_mode.clone()
                        }
                    }
                    None => Value::String("hidden".to_owned()),
                }
            } else if let Some(before) = before {
                if mode_rank(Some(before)) == 3 {
                    Value::String("hidden".to_owned())
                } else {
                    before.clone()
                }
            } else if insert.row.get("node_type").and_then(Value::as_str) == Some("note") {
                counts.unverified_notes += 1;
                Value::String("hidden".to_owned())
            } else {
                Value::Null
            };
            if current.is_some()
                && insert.row.get("node_type").and_then(Value::as_str) == Some("note")
                && mode_rank(Some(&base)) > mode_rank(before)
            {
                counts.tightened.insert(node_id.clone());
            }
            insert.row.insert("context_mode".to_owned(), base);
            take_setting(
                &mut insert.row,
                "aliases",
                setting,
                current,
                json!("[]"),
                false,
            );
            take_setting(
                &mut insert.row,
                "excluded_aliases",
                setting,
                current,
                json!("[]"),
                false,
            );
            take_setting(
                &mut insert.row,
                "archived_at",
                setting,
                current,
                Value::Null,
                true,
            );
        }
        counts.detached_scenes = resolve_links(conn, project_id, inserts, &settings, &tree_live)?;
    }

    if scopes.contains(&RestoreScope::Codex) {
        for insert in inserts
            .iter_mut()
            .filter(|insert| insert.table == SnapshotRestoreTable::CodexEntries)
        {
            let entry_id = id(&insert.row, insert.table)?.to_owned();
            let current = codex_live.get(&entry_id);
            let setting = settings.codex.get(&entry_id);
            let before = current.and_then(|row| row.get("context_mode"));
            let floor = before.map_or(0, |mode| mode_rank(Some(mode)));
            let base = mode_at_rank(mode_rank(insert.row.get("context_mode")).max(floor));
            if current.is_some() && mode_rank(Some(&base)) > mode_rank(before) {
                counts.tightened.insert(entry_id.clone());
            }
            insert.row.insert("context_mode".to_owned(), base);
            take_setting(
                &mut insert.row,
                "readings",
                setting,
                current,
                Value::Null,
                true,
            );
            take_setting(
                &mut insert.row,
                "tags_cache",
                setting,
                current,
                Value::Null,
                true,
            );
            let source = current
                .and_then(|row| row.get("source_chat_message_id"))
                .or_else(|| setting.and_then(|row| row.get("source_chat_message_id")))
                .cloned()
                .unwrap_or(Value::Null);
            insert.row.insert(
                "source_chat_message_id".to_owned(),
                owned_message(conn, project_id, &source)?,
            );
        }
        for insert in inserts
            .iter_mut()
            .filter(|insert| insert.table == SnapshotRestoreTable::CodexEntryPhases)
        {
            let phase_id = id(&insert.row, insert.table)?.to_owned();
            let current = phases_live.get(&phase_id);
            let old = current
                .and_then(|row| row.get("context_mode_override"))
                .unwrap_or(&Value::Null);
            let snapshot = insert
                .row
                .get("context_mode_override")
                .unwrap_or(&Value::Null);
            let final_mode = merge_phase_mode(old, snapshot);
            if current.is_some() && phase_mode_tightened(old, &final_mode) {
                if let Some(entry_id) = insert.row.get("entry_id").and_then(Value::as_str) {
                    counts.tightened.insert(entry_id.to_owned());
                }
            }
            insert
                .row
                .insert("context_mode_override".to_owned(), final_mode);
        }
        align_tags_cache(
            conn,
            project_id,
            inserts,
            (
                SnapshotRestoreTable::CodexEntries,
                SnapshotRestoreTable::CodexEntryTags,
                "entry_id",
            ),
            &settings.codex,
            &codex_live,
        )?;
    }

    if scopes.contains(&RestoreScope::Snippet) {
        for insert in inserts
            .iter_mut()
            .filter(|insert| insert.table == SnapshotRestoreTable::Snippets)
        {
            let snippet_id = id(&insert.row, insert.table)?.to_owned();
            let current = snippet_live.get(&snippet_id);
            let setting = settings.snippets.get(&snippet_id);
            let content_source = setting
                .and_then(usable_content_source)
                .or_else(|| current.and_then(usable_content_source))
                .unwrap_or(Value::Null);
            insert
                .row
                .insert("content_source".to_owned(), content_source);
            take_setting(
                &mut insert.row,
                "tags_cache",
                setting,
                current,
                Value::Null,
                true,
            );
            insert.row.insert(
                "usage_count".to_owned(),
                Value::from(restored_usage_count(setting, current)),
            );
        }
        align_tags_cache(
            conn,
            project_id,
            inserts,
            (
                SnapshotRestoreTable::Snippets,
                SnapshotRestoreTable::SnippetEntryTags,
                "snippet_id",
            ),
            &settings.snippets,
            &snippet_live,
        )?;
    }
    Ok(counts.notices())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entity_settings_capture_payload_validation() {
        assert!(parse("not-json").is_none());
        assert!(
            parse(r#"{"treeNodes":[{"id":"x"},{"id":"x"}],"codexEntries":[],"snippets":[]}"#)
                .is_none()
        );
        assert!(parse(r#"{"treeNodes":[],"codexEntries":[],"snippets":[]}"#).is_some());
    }

    #[test]
    fn entity_settings_without_capture() {
        assert!(parse("").is_none());
        assert!(parse("null").is_none());
    }

    #[test]
    fn entity_settings_usage_cases() {
        let setting = serde_json::from_value::<RawRow>(json!({
            "content_source": "unknown",
            "usage_count": null
        }))
        .expect("settings row");
        let current = serde_json::from_value::<RawRow>(json!({
            "content_source": "human",
            "usage_count": 7
        }))
        .expect("live row");
        assert_eq!(usable_content_source(&setting), None);
        assert_eq!(usable_content_source(&current), Some(json!("human")));
        assert_eq!(restored_usage_count(Some(&setting), Some(&current)), 7);
        assert_eq!(restored_usage_count(Some(&setting), None), 0);
    }

    #[test]
    fn entity_settings_visibility_cases() {
        assert_eq!(mode_rank(Some(&json!("hidden"))), 3);
        assert_eq!(mode_rank(Some(&json!("suppress"))), 2);
        assert_eq!(mode_rank(Some(&json!("always"))), 0);
        assert_eq!(mode_rank(Some(&json!("unrecognized"))), 3);
        assert_eq!(
            merge_phase_mode(&Value::Null, &json!("suppress")),
            json!("suppress")
        );
        assert_eq!(
            merge_phase_mode(&json!("hidden"), &json!("always")),
            json!("hidden")
        );
        assert_eq!(
            merge_phase_mode(&json!("always"), &json!("suppress")),
            json!("suppress")
        );
        assert_eq!(
            merge_phase_mode(&json!("suppress"), &json!("hidden")),
            json!("suppress")
        );
    }

    /// A was active on the file when captured; B holds it now and A is archived.
    #[test]
    fn entity_settings_link_prefers_live_row() {
        let row = |uri: &str, archived: Value| {
            serde_json::from_value::<RawRow>(json!({"source_uri": uri, "archived_at": archived}))
                .expect("row")
        };
        let mut settings = Settings::default();
        settings.tree.insert("a".to_owned(), row("x", Value::Null));
        settings.tree.insert("b".to_owned(), row("y", Value::Null));
        let mut live = HashMap::new();
        live.insert("a".to_owned(), row("x", json!("2026-12-24T00:00:00Z")));
        live.insert("b".to_owned(), row("x", Value::Null));
        let ids = ["a".to_owned(), "b".to_owned()];
        assert_eq!(choose_uri_winner(&ids, &settings, &live, "x"), "b");
        // No live row holds it: the one that held it when captured keeps it.
        assert_eq!(
            choose_uri_winner(&ids, &settings, &HashMap::new(), "x"),
            "a"
        );
        // Neither rule singles one out: the smaller id keeps it.
        assert_eq!(
            choose_uri_winner(&ids, &Settings::default(), &HashMap::new(), "x"),
            "a"
        );
    }

    #[test]
    fn entity_settings_resolution_table() {
        let cases = [
            (json!("always"), 0),
            (json!("mentioned"), 1),
            (Value::Null, 1),
            (json!("suppress"), 2),
            (json!("hidden"), 3),
            (json!("future"), 3),
            (json!(17), 3),
        ];
        for (value, expected) in cases {
            assert_eq!(mode_rank(Some(&value)), expected, "{value}");
        }
        assert_eq!(mode_rank(None), 1);
    }
}
