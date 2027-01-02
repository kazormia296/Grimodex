use std::collections::BTreeMap;

use rusqlite::{params, Connection, OptionalExtension};

use crate::snapshots::{
    attach_codex_spans, attach_snippet_spans, codex_snapshot_spans_usable, codex_summary,
    restore_codex_authorship_spans, restore_snippet_authorship_spans,
    restore_unknown_codex_authorship_spans,
};
use crate::writes::LANE_SUMMARY_MODEL;

#[derive(Debug, Clone)]
pub struct UndoJournalInsert<'a> {
    pub id: &'a str,
    pub project_id: &'a str,
    pub surface: &'a str,
    pub entity_kind: &'a str,
    pub entity_id: &'a str,
    pub op_kind: &'a str,
    pub before_json: Option<&'a str>,
    pub after_json: Option<&'a str>,
    pub base_version: i64,
    pub result_version: i64,
    pub change_event_uid: Option<&'a str>,
}

pub fn insert_undo_journal_in_tx(
    conn: &Connection,
    row: UndoJournalInsert<'_>,
) -> anyhow::Result<()> {
    conn.execute(
        "INSERT INTO undo_journal
         (id, project_id, surface, entity_kind, entity_id, op_kind,
          before_json, after_json, base_version, result_version, change_event_uid)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            row.id,
            row.project_id,
            row.surface,
            row.entity_kind,
            row.entity_id,
            row.op_kind,
            row.before_json,
            row.after_json,
            row.base_version,
            row.result_version,
            row.change_event_uid,
        ],
    )?;
    Ok(())
}

#[derive(Debug, Clone)]
pub struct UndoJournalRow {
    pub id: String,
    pub project_id: String,
    pub surface: String,
    pub entity_kind: String,
    pub entity_id: String,
    pub op_kind: String,
    pub before_json: Option<String>,
    pub after_json: Option<String>,
    pub base_version: i64,
    pub result_version: i64,
    pub change_event_uid: Option<String>,
}

pub fn load_undo_journal(
    conn: &Connection,
    project_id: &str,
    journal_id: &str,
) -> anyhow::Result<UndoJournalRow> {
    conn.query_row(
        "SELECT id, project_id, surface, entity_kind, entity_id, op_kind,
                before_json, after_json, base_version, result_version,
                change_event_uid
         FROM undo_journal WHERE id = ?1 AND project_id = ?2",
        params![journal_id, project_id],
        |row| {
            Ok(UndoJournalRow {
                id: row.get(0)?,
                project_id: row.get(1)?,
                surface: row.get(2)?,
                entity_kind: row.get(3)?,
                entity_id: row.get(4)?,
                op_kind: row.get(5)?,
                before_json: row.get(6)?,
                after_json: row.get(7)?,
                base_version: row.get(8)?,
                result_version: row.get(9)?,
                change_event_uid: row.get(10)?,
            })
        },
    )
    .map_err(Into::into)
}

pub type CodexTagLinks = BTreeMap<String, String>;

#[derive(serde::Deserialize, serde::Serialize)]
struct CodexTagDelta {
    added: CodexTagLinks,
    removed: CodexTagLinks,
}

pub fn codex_tag_links(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
) -> anyhow::Result<CodexTagLinks> {
    let mut stmt = conn.prepare(
        "SELECT tag.id, tag.name FROM codex_entry_tags link
         JOIN codex_tags tag ON tag.id = link.tag_id
         WHERE link.entry_id = ?1 AND tag.project_id = ?2",
    )?;
    let links = stmt
        .query_map(params![entry_id, project_id], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(links)
}

pub fn with_codex_tag_delta(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
    snapshot: String,
    before: Option<CodexTagLinks>,
) -> anyhow::Result<String> {
    let Some(before) = before else {
        return Ok(snapshot);
    };
    let after = codex_tag_links(conn, project_id, entry_id)?;
    let added = after.iter().filter(|(id, _)| !before.contains_key(*id));
    let removed = before.iter().filter(|(id, _)| !after.contains_key(*id));
    let delta = CodexTagDelta {
        added: added.map(|(id, name)| (id.clone(), name.clone())).collect(),
        removed: removed
            .map(|(id, name)| (id.clone(), name.clone()))
            .collect(),
    };
    if delta.added.is_empty() && delta.removed.is_empty() {
        return Ok(snapshot);
    }
    let mut snapshot: serde_json::Value = serde_json::from_str(&snapshot)?;
    snapshot["codexTagDelta"] = serde_json::to_value(delta)?;
    Ok(snapshot.to_string())
}

/// 関連表を持たない項目で、控え（tags_cache）だけを書き換えた更新を戻す・やり直す。
/// 控えが履歴の書いた値のままの時だけ変えるので、後の変更は残る。
fn replay_codex_tags_cache_in_tx(
    conn: &Connection,
    row: &UndoJournalRow,
    after: &serde_json::Value,
    redo: bool,
) -> anyhow::Result<()> {
    let (true, Some(before)) = (row.op_kind == "update", row.before_json.as_deref()) else {
        return Ok(());
    };
    let before: serde_json::Value = serde_json::from_str(before)?;
    let (before, after) = (before["tagsCache"].as_str(), after["tagsCache"].as_str());
    if before == after {
        return Ok(());
    }
    let (from, to) = if redo {
        (before, after)
    } else {
        (after, before)
    };
    conn.execute(
        "UPDATE codex_entries SET tags_cache = ?1
          WHERE id = ?2 AND project_id = ?3 AND tags_cache IS ?4
            AND NOT EXISTS (SELECT 1 FROM codex_entry_tags WHERE entry_id = ?2)",
        params![to, row.entity_id, row.project_id, from],
    )?;
    Ok(())
}

pub fn replay_codex_tag_delta_in_tx(
    conn: &Connection,
    row: &UndoJournalRow,
    redo: bool,
) -> anyhow::Result<bool> {
    let Some(raw) = row.after_json.as_deref() else {
        return Ok(false);
    };
    let mut snapshot: serde_json::Value = serde_json::from_str(raw)?;
    let Some(delta) = snapshot
        .get("codexReplayTagDelta")
        .or_else(|| snapshot.get("codexTagDelta"))
    else {
        replay_codex_tags_cache_in_tx(conn, row, &snapshot, redo)?;
        return Ok(false);
    };
    let mut delta: CodexTagDelta = serde_json::from_value(delta.clone())?;
    let original_count = delta.added.len() + delta.removed.len();
    if row.op_kind == "create" && !redo {
        // The FK cascade removes the entry's links. Save which initial links still exist.
        let live = codex_tag_links(conn, &row.project_id, &row.entity_id)?;
        delta.added.retain(|id, _| live.contains_key(id));
    } else {
        let (add, remove) = if redo {
            (&mut delta.added, &mut delta.removed)
        } else {
            (&mut delta.removed, &mut delta.added)
        };
        for (tags, sql) in [
            (
                remove,
                "DELETE FROM codex_entry_tags WHERE entry_id = ?1 AND tag_id IN
                      (SELECT id FROM codex_tags WHERE id = ?2 AND project_id = ?3)",
            ),
            (
                add,
                "INSERT OR IGNORE INTO codex_entry_tags (entry_id, tag_id)
                   SELECT ?1, id FROM codex_tags WHERE id = ?2 AND project_id = ?3",
            ),
        ] {
            // Reverse only changes actually made, so a later author edit survives both directions.
            for (id, name) in std::mem::take(tags) {
                if conn.execute(sql, params![row.entity_id, id, row.project_id])? != 0 {
                    tags.insert(id, name);
                }
            }
        }
    }
    if delta.added.len() + delta.removed.len() != original_count {
        snapshot["codexReplayTagDelta"] = serde_json::to_value(delta)?;
        conn.execute(
            "UPDATE undo_journal SET after_json = ?1 WHERE id = ?2 AND project_id = ?3",
            params![snapshot.to_string(), row.id, row.project_id],
        )?;
    }
    Ok(true)
}

pub fn codex_journal_snapshot(
    row: &UndoJournalRow,
    after: bool,
) -> anyhow::Result<serde_json::Value> {
    let raw = if after { &row.after_json } else { &row.before_json };
    let mut snap: serde_json::Value = serde_json::from_str(raw.as_deref().unwrap_or("null"))?;
    if row.op_kind == "delete" && snap.get("entry").is_some() {
        snap = snap["entry"].take();
    }
    anyhow::ensure!(
        snap["id"] == row.entity_id && snap["projectId"] == row.project_id
            && (snap["summary"].is_null() || snap["summary"].is_string()),
        "Codex entry '{}' version conflict during journal restore", row.entity_id
    );
    Ok(snap)
}

pub fn checked_codex_source(
    conn: &Connection,
    row: &UndoJournalRow,
    undo: bool,
) -> anyhow::Result<serde_json::Value> {
    let snap = codex_journal_snapshot(row, undo)?;
    let version = match (row.op_kind.as_str(), undo) {
        ("update", false) => row.base_version,
        _ => row.result_version,
    };
    crate::snapshots::check_codex_summary(conn, &row.entity_id, &row.project_id, version, &snap)?;
    Ok(snap)
}

// 画面が版を引き継いでも、patch が本文やメモまで戻したとは限らない。
// 全体を復元・削除する agent 経路だけで、UPDATE が書く値と再生元を照合する。
pub fn check_codex_restore_fields(
    conn: &Connection,
    row: &UndoJournalRow,
    source: &serde_json::Value,
) -> anyhow::Result<()> {
    let matches = conn.query_row(
        "SELECT type, name, content, aliases, excluded_aliases AS excludedAliases,
                readings, parent_id AS parentId, icon, context_mode AS contextMode,
                children_budget AS childrenBudget, notes
         FROM codex_entries WHERE id = ?1 AND project_id = ?2",
        params![row.entity_id, row.project_id],
        |live| {
            // summary は checked_codex_source が生値と出典を照合する。
            for (index, key) in live.as_ref().column_names().enumerate() {
                let Some(value) = source.get(key) else {
                    continue;
                };
                let expected = match key {
                    "type" | "contextMode" if value.as_str().is_none() => continue,
                    "name" => Some(value.as_str().unwrap_or("")),
                    "content" => Some(value.as_str().unwrap_or("{}")),
                    "childrenBudget" => Some(value.as_str().unwrap_or("compact")),
                    _ => value.as_str(),
                };
                if live.get::<_, Option<String>>(index)?.as_deref() != expected {
                    return Ok(false);
                }
            }
            Ok(true)
        },
    )?;
    anyhow::ensure!(
        matches,
        "Codex entry '{}' version conflict during journal restore",
        row.entity_id
    );
    Ok(())
}

fn checked_agent_codex_source(
    conn: &Connection,
    row: &UndoJournalRow,
    undo: bool,
) -> anyhow::Result<serde_json::Value> {
    let source = checked_codex_source(conn, row, undo)?;
    check_codex_restore_fields(conn, row, &source)?;
    Ok(source)
}

fn restore_codex_entry_fields(
    conn: &Connection,
    source: &serde_json::Value,
    snap: &serde_json::Value,
    row: &UndoJournalRow,
    replay_version: i64,
    expected_current_version: i64,
    restore_sequence: Option<i64>,
) -> anyhow::Result<()> {
    let (entity_id, project_id) = (row.entity_id.as_str(), row.project_id.as_str());
    validate_codex_snapshot_identity(conn, snap, entity_id, project_id)?;
    let entry_type = snap["type"].as_str();
    let name = snap["name"].as_str().unwrap_or("");
    // The original workspace schema permits NULL summaries. Preserve an
    // explicit snapshot null; only a truly missing legacy key falls back to
    // the historical empty string.
    let summary = codex_summary(snap);
    let content = snap["content"].as_str().unwrap_or("{}");
    let aliases = snap["aliases"].as_str();
    let excluded_aliases = snap["excludedAliases"].as_str();
    let readings = snap["readings"].as_str();
    let parent_id = snap["parentId"].as_str();
    let icon = snap["icon"].as_str();
    let context_mode = snap["contextMode"].as_str();
    let children_budget = snap["childrenBudget"].as_str().unwrap_or("compact");
    let notes = snap["notes"].as_str();
    let spans_usable = codex_snapshot_spans_usable(conn, entity_id, snap)?;
    let live_text: Option<(Option<String>, String)> = if !spans_usable {
        conn.query_row(
            "SELECT summary, content FROM codex_entries
             WHERE id = ?1 AND project_id = ?2 AND version = ?3",
            params![entity_id, project_id, expected_current_version],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
    } else {
        None
    };
    let updated = conn.execute(
        "UPDATE codex_entries SET type = COALESCE(?1, type), name = ?2,
         summary = ?3, content = ?4, aliases = ?5, excluded_aliases = ?6,
         readings = ?7, parent_id = ?8, icon = ?9, context_mode = COALESCE(?10, context_mode),
         children_budget = ?11, notes = ?12, version = ?13, updated_at = datetime('now')
         WHERE id = ?14 AND project_id = ?15 AND version = ?16",
        params![
            entry_type,
            name,
            summary,
            content,
            aliases,
            excluded_aliases,
            readings,
            parent_id,
            icon,
            context_mode,
            children_budget,
            notes,
            replay_version,
            entity_id,
            project_id,
            expected_current_version,
        ],
    )?;
    if updated == 0 {
        anyhow::bail!(
            "codex entry '{}' version {} conflict during journal restore",
            entity_id,
            expected_current_version
        );
    }
    if let Some((live_summary, live_content)) = live_text {
        let same_content = live_content == content
            || serde_json::from_str::<serde_json::Value>(content).is_ok_and(|doc| {
                serde_json::from_str::<serde_json::Value>(&live_content)
                    .is_ok_and(|live| live == doc)
            });
        let summary_changed = live_summary.as_deref() != summary;
        if summary_changed || !same_content {
            restore_unknown_codex_authorship_spans(
                conn, entity_id, summary, Some(content), summary_changed, !same_content, restore_sequence,
            )?;
        }
    } else {
        crate::snapshots::restore_codex_span_changes(
            conn, entity_id, Some(source), snap, false, restore_sequence,
        )?;
    }
    Ok(())
}

fn validate_codex_snapshot_identity(
    conn: &Connection,
    snap: &serde_json::Value,
    entity_id: &str,
    project_id: &str,
) -> anyhow::Result<()> {
    anyhow::ensure!(
        snap["id"].as_str() == Some(entity_id),
        "codex entry '{}' journal snapshot identity mismatch",
        entity_id
    );
    anyhow::ensure!(
        snap["projectId"].as_str() == Some(project_id),
        "codex entry '{}' journal snapshot project mismatch",
        entity_id
    );
    if let Some(parent_id) = snap["parentId"].as_str().filter(|value| !value.is_empty()) {
        anyhow::ensure!(
            parent_id != entity_id,
            "codex entry '{}' cannot be its own parent during journal restore",
            entity_id
        );
        let parent_found: i64 = conn.query_row(
            "SELECT COUNT(*) FROM codex_entries WHERE id = ?1 AND project_id = ?2",
            params![parent_id, project_id],
            |row| row.get(0),
        )?;
        anyhow::ensure!(
            parent_found == 1,
            "codex parent '{}' is not found in project '{}' during journal restore",
            parent_id,
            project_id
        );
    }
    Ok(())
}

fn insert_codex_from_snap(
    conn: &Connection,
    snap: &serde_json::Value,
    entity_id: &str,
    project_id: &str,
    replay_version: i64,
    restore_sequence: Option<i64>,
) -> anyhow::Result<()> {
    validate_codex_snapshot_identity(conn, snap, entity_id, project_id)?;
    let existing: i64 = conn.query_row(
        "SELECT COUNT(*) FROM codex_entries WHERE id = ?1",
        params![entity_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(
        existing == 0,
        "codex entry '{}' version conflict during journal restore",
        entity_id
    );
    let entry_type = snap["type"].as_str().unwrap_or("lore");
    let name = snap["name"].as_str().unwrap_or("Untitled");
    let summary = codex_summary(snap);
    let content = snap["content"].as_str().unwrap_or("{}");
    let aliases = snap["aliases"].as_str();
    let excluded_aliases = snap["excludedAliases"].as_str();
    let readings = snap["readings"].as_str();
    let parent_id = snap["parentId"].as_str();
    let icon = snap["icon"].as_str();
    let tags_cache = snap["tagsCache"].as_str();
    let context_mode = snap["contextMode"].as_str().unwrap_or("hidden");
    let children_budget = snap["childrenBudget"].as_str().unwrap_or("compact");
    let source_chat_message_id = snap["sourceChatMessageId"].as_str();
    let notes = snap["notes"].as_str();
    let created_at = snap["createdAt"].as_str();
    let inserted = conn.execute(
        "INSERT INTO codex_entries
         (id, project_id, type, name, aliases, excluded_aliases, readings, summary,
          content, parent_id, icon, tags_cache, context_mode, children_budget,
          source_chat_message_id, notes, version, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17,
                 coalesce(?18, datetime('now')), datetime('now'))",
        params![
            entity_id,
            project_id,
            entry_type,
            name,
            aliases,
            excluded_aliases,
            readings,
            summary,
            content,
            parent_id,
            icon,
            tags_cache,
            context_mode,
            children_budget,
            source_chat_message_id,
            notes,
            replay_version,
            created_at,
        ],
    )?;
    anyhow::ensure!(
        inserted == 1,
        "codex entry '{}' was not restored",
        entity_id
    );
    crate::body_mention_index::renew_body_mention_generation_in_tx(conn, project_id)?;
    restore_codex_authorship_spans(conn, entity_id, snap, restore_sequence)?;
    Ok(())
}

fn next_codex_replay_version(version: i64, direction: &str) -> anyhow::Result<i64> {
    version
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("codex entry version overflow during {direction}"))
}

/// Replace a replayed logical state token throughout one Codex entry's
/// journal chain. Adjacent create/update/delete commands then remain connected
/// after a fresh live version is allocated, while a stale external token can
/// never become current again (the ABA case).
pub fn advance_codex_journal_state_token(
    conn: &Connection,
    project_id: &str,
    entity_id: &str,
    previous_version: i64,
    replay_version: i64,
) -> anyhow::Result<()> {
    advance_codex_replay_token(conn, project_id, entity_id, previous_version, replay_version, None)
}

pub fn advance_codex_replay_token(
    conn: &Connection,
    project_id: &str,
    entity_id: &str,
    previous_version: i64,
    replay_version: i64,
    renderer_journal_id: Option<&str>,
) -> anyhow::Result<()> {
    // 画面が版を引き継げるのは再生中の履歴と画面の履歴だけ。
    let updated = conn.execute(
        "UPDATE undo_journal
         SET base_version = CASE WHEN base_version = ?1 THEN ?2 ELSE base_version END,
             result_version = CASE WHEN result_version = ?1 THEN ?2 ELSE result_version END
         WHERE project_id = ?3 AND entity_kind = 'codex_entry' AND entity_id = ?4
           AND (?5 IS NULL OR id = ?5 OR surface = 'manual')
           AND (base_version = ?1 OR result_version = ?1)",
        params![previous_version, replay_version, project_id, entity_id, renderer_journal_id],
    )?;
    anyhow::ensure!(
        updated > 0,
        "codex entry undo journal chain for '{}' lost state version {}",
        entity_id,
        previous_version
    );
    Ok(())
}

/// 画面の取り消し・やり直しの着地の版（landing）につながる、再生行の隣の AI の行。
/// 版を付け替える前に探し、書いた後の実の行と照合してから付け替える。
/// 取り消しは AI の行の after、やり直しは before の写しと照合する。
pub struct AdjacentAgentRow {
    journal_id: String,
    snapshot: serde_json::Value,
    redo: bool,
}

/// 隣の AI の行を探す向き。取り消しは再生行の基点が landing、やり直しは再生行の結果が landing。
#[derive(Clone, Copy)]
enum AdjacentDirection {
    Undo { require_versions: bool },
    Redo { require_versions: bool },
}

const AGENT_SURFACE: &str = "in-app-agent";

const CODEX_LIVE_SNAPSHOT_SQL: &str = "SELECT json_object(
    'type', type, 'name', name, 'summary', summary, 'content', content,
    'aliases', aliases, 'excludedAliases', excluded_aliases, 'readings', readings,
    'parentId', parent_id, 'icon', icon, 'contextMode', context_mode,
    'childrenBudget', children_budget, 'notes', notes)
 FROM codex_entries WHERE id = ?1 AND project_id = ?2";

const CODEX_RESTORE_KEYS: [&str; 12] = [
    "type",
    "name",
    "summary",
    "content",
    "aliases",
    "excludedAliases",
    "readings",
    "parentId",
    "icon",
    "contextMode",
    "childrenBudget",
    "notes",
];

const FORESHADOW_LIVE_SNAPSHOT_SQL: &str = "SELECT json_object(
    'title', title, 'intent', intent, 'notes', notes,
    'payoffSceneId', payoff_scene_id, 'payoffFromPos', payoff_from_pos,
    'payoffToPos', payoff_to_pos, 'payoffConfirmed', payoff_confirmed,
    'abandoned', abandoned, 'secret', secret, 'loadBearing', load_bearing,
    'mechanism', mechanism, 'codexLinkDirtyAt', codex_link_dirty_at,
    'createdAt', created_at)
 FROM foreshadows WHERE id = ?1 AND project_id = ?2";

const FORESHADOW_RESTORE_KEYS: [&str; 13] = [
    "title",
    "intent",
    "notes",
    "payoffSceneId",
    "payoffFromPos",
    "payoffToPos",
    "payoffConfirmed",
    "abandoned",
    "secret",
    "loadBearing",
    "mechanism",
    "codexLinkDirtyAt",
    "createdAt",
];

/// 復元が書く欄ごとに、AI の行の after の写しと実の行が同じ鍵・同じ値か。写しに鍵が無い時は一致しない。
fn live_matches_after(live: &serde_json::Value, after: &serde_json::Value, keys: &[&str]) -> bool {
    keys.iter()
        .all(|key| after.get(*key).is_some() && after.get(*key) == live.get(*key))
}

type TagSet = Vec<(String, Option<String>)>;

/// 項目のタグ控え（名前と色の JSON 配列、または null）を、タグの組として読む。読めない時は None。
fn tag_cache_set(cache: &serde_json::Value) -> Option<TagSet> {
    let items: Vec<serde_json::Value> = match cache {
        serde_json::Value::Null => Vec::new(),
        serde_json::Value::String(text) => serde_json::from_str(text).ok()?,
        _ => return None,
    };
    let mut set = items
        .iter()
        .map(|item| {
            let name = item.get("name")?.as_str()?.to_string();
            let color = match item.get("color") {
                None | Some(serde_json::Value::Null) => None,
                Some(value) => Some(value.as_str()?.to_string()),
            };
            Some((name, color))
        })
        .collect::<Option<TagSet>>()?;
    set.sort();
    Some(set)
}

fn live_tag_set(conn: &Connection, project_id: &str, entry_id: &str) -> anyhow::Result<TagSet> {
    let mut stmt = conn.prepare(
        "SELECT tag.name, tag.color FROM codex_entry_tags link
         JOIN codex_tags tag ON tag.id = link.tag_id
         WHERE link.entry_id = ?1 AND tag.project_id = ?2",
    )?;
    let mut set = stmt
        .query_map(params![entry_id, project_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })?
        .collect::<rusqlite::Result<TagSet>>()?;
    set.sort();
    Ok(set)
}

fn sorted_values(mut values: Vec<serde_json::Value>) -> Vec<serde_json::Value> {
    values.sort_by_key(serde_json::Value::to_string);
    values
}

/// 項目の実の行が、AI の行の after の写しと、復元が書く全欄・タグ・本文と概要の出典・公開範囲で一致するか。
fn codex_live_matches_agent_after(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
    after: &serde_json::Value,
) -> anyhow::Result<bool> {
    let raw: String = conn.query_row(
        CODEX_LIVE_SNAPSHOT_SQL,
        params![entry_id, project_id],
        |row| row.get(0),
    )?;
    let live: serde_json::Value = serde_json::from_str(&raw)?;
    if !live_matches_after(&live, after, &CODEX_RESTORE_KEYS) {
        return Ok(false);
    }
    let Some(cache) = after.get("tagsCache") else {
        return Ok(false);
    };
    let Some(expected_tags) = tag_cache_set(cache) else {
        return Ok(false);
    };
    if live_tag_set(conn, project_id, entry_id)? != expected_tags {
        return Ok(false);
    }
    let Some(expected_spans) = after
        .get("authorshipSpans")
        .and_then(serde_json::Value::as_array)
    else {
        return Ok(false);
    };
    let live_spans = crate::snapshots::codex_span_items(conn, entry_id, false, true)?;
    let Some(live_spans) = live_spans.as_array() else {
        return Ok(false);
    };
    Ok(spans_match_with_untimed_summary(expected_spans, live_spans))
}

/// 概要の出典の時刻は、記録が時刻の欄を持つ時だけ比べる（check_codex_summary と同じ規則）。
/// 記録に時刻の欄が無い概要の出典（概要を変えない AI 更新や旧形式の行）があれば、時刻を持つ記録は
/// 実の行に同じものがある時だけ一致とし、残りは時刻以外で比べる。
fn spans_match_with_untimed_summary(
    expected: &[serde_json::Value],
    live: &[serde_json::Value],
) -> bool {
    let is_summary = |span: &serde_json::Value| {
        span.get("model").and_then(serde_json::Value::as_str) == Some(LANE_SUMMARY_MODEL)
    };
    let untimed = expected
        .iter()
        .any(|span| is_summary(span) && span.get("timestamp").is_none());
    if !untimed {
        return sorted_values(expected.to_vec()) == sorted_values(live.to_vec());
    }
    let mut rest = live.to_vec();
    for span in expected
        .iter()
        .filter(|span| is_summary(span) && span.get("timestamp").is_some())
    {
        let Some(index) = rest.iter().position(|candidate| candidate == span) else {
            return false;
        };
        rest.swap_remove(index);
    }
    let without_time = |spans: &[serde_json::Value]| {
        spans
            .iter()
            .map(|span| {
                let mut span = span.clone();
                if is_summary(&span) {
                    if let Some(object) = span.as_object_mut() {
                        object.remove("timestamp");
                    }
                }
                span
            })
            .collect::<Vec<_>>()
    };
    sorted_values(without_time(expected)) == sorted_values(without_time(live))
}

fn foreshadow_live_matches_agent_after(
    conn: &Connection,
    project_id: &str,
    foreshadow_id: &str,
    after: &serde_json::Value,
) -> anyhow::Result<bool> {
    let raw: String = conn.query_row(
        FORESHADOW_LIVE_SNAPSHOT_SQL,
        params![foreshadow_id, project_id],
        |row| row.get(0),
    )?;
    let live: serde_json::Value = serde_json::from_str(&raw)?;
    Ok(live_matches_after(&live, after, &FORESHADOW_RESTORE_KEYS))
}

/// 再生行に隣接する AI の行を 1 つだけ探す（付け替えの前に呼ぶ）。
/// 取り消しは、再生行の基点が landing で、landing を結果に持つ AI の行を探す。
/// やり直しは、再生行の結果が landing で、landing を基点に持つ AI の行を探す（写しは before）。
/// landing を指す他の行は手の行だけであること。版つき（`require_versions`）の時は、
/// landing を指す行すべてが版を持つこと。見つからない・読めない時は None。
fn find_adjacent_agent_row(
    conn: &Connection,
    project_id: &str,
    entity_kind: &str,
    entity_id: &str,
    replayed_journal_id: &str,
    landing: i64,
    direction: AdjacentDirection,
) -> anyhow::Result<Option<AdjacentAgentRow>> {
    let (redo, require_versions) = match direction {
        AdjacentDirection::Undo { require_versions } => (false, require_versions),
        AdjacentDirection::Redo { require_versions } => (true, require_versions),
    };
    let mut stmt = conn.prepare(
        "SELECT id, surface, op_kind, base_version, result_version, after_json, before_json
         FROM undo_journal
         WHERE project_id = ?1 AND entity_kind = ?2 AND entity_id = ?3
           AND (base_version = ?4 OR result_version = ?4)",
    )?;
    let rows = stmt
        .query_map(
            params![project_id, entity_kind, entity_id, landing],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, Option<String>>(6)?,
                ))
            },
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    // 取り消しは再生行が landing を基点に持ち、やり直しは landing を結果に持つ。
    let replayed_at_landing = rows.iter().any(|(id, _, _, base, result, _, _)| {
        let at = if redo { *result } else { *base };
        id == replayed_journal_id && at == landing
    });
    if !replayed_at_landing {
        return Ok(None);
    }
    let mut adjacent = None;
    for (id, surface, op_kind, base, result, raw_after, raw_before) in rows {
        if id == replayed_journal_id {
            continue;
        }
        let raw = if redo { raw_before } else { raw_after };
        let snap: Option<serde_json::Value> = raw.and_then(|raw| serde_json::from_str(&raw).ok());
        if require_versions && !snap.as_ref().is_some_and(foreshadow_snapshot_has_version) {
            return Ok(None);
        }
        if surface == "manual" {
            continue;
        }
        // 取り消しは landing を結果に持つ AI の行、やり直しは landing を基点に持つ AI の行。
        let touches_landing = if redo {
            base == landing
        } else {
            result == landing
        };
        let is_agent_candidate = touches_landing
            && surface == AGENT_SURFACE
            && matches!(op_kind.as_str(), "create" | "update")
            && adjacent.is_none();
        if !is_agent_candidate {
            return Ok(None);
        }
        let Some(snapshot) = snap.filter(serde_json::Value::is_object) else {
            return Ok(None);
        };
        adjacent = Some(AdjacentAgentRow {
            journal_id: id,
            snapshot,
            redo,
        });
    }
    Ok(adjacent)
}

/// 項目の画面の取り消しの再生行に直接つながる AI の行を、版の付け替えの前に探す。
pub fn find_adjacent_agent_codex_row(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
    replayed_journal_id: &str,
    landing: i64,
) -> Option<AdjacentAgentRow> {
    find_adjacent_agent_row(
        conn,
        project_id,
        "codex_entry",
        entry_id,
        replayed_journal_id,
        landing,
        AdjacentDirection::Undo {
            require_versions: false,
        },
    )
    .ok()
    .flatten()
}

/// 項目の画面のやり直しの再生行に直接つながる AI の行を、版の付け替えの前に探す（取り消しと同じ条件）。
pub fn find_adjacent_agent_codex_row_for_redo(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
    replayed_journal_id: &str,
    landing: i64,
) -> Option<AdjacentAgentRow> {
    find_adjacent_agent_row(
        conn,
        project_id,
        "codex_entry",
        entry_id,
        replayed_journal_id,
        landing,
        AdjacentDirection::Redo {
            require_versions: false,
        },
    )
    .ok()
    .flatten()
}

/// 書いた後の実の行が AI の行の写し（取り消しは after、やり直しは before）と一致した時だけ、
/// その AI の行の版を再生後の版へ付け替える。一致しない時・読めない時は何もしない（再生は成功のまま）。
pub fn reattach_adjacent_agent_codex_row(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
    adjacent: Option<AdjacentAgentRow>,
    landing: i64,
    replay_version: i64,
) {
    let Some(adjacent) = adjacent else {
        return;
    };
    if !codex_live_matches_agent_after(conn, project_id, entry_id, &adjacent.snapshot)
        .unwrap_or(false)
    {
        return;
    }
    let _ = if adjacent.redo {
        conn.execute(
            "UPDATE undo_journal SET base_version = ?1
              WHERE id = ?2 AND project_id = ?3 AND base_version = ?4",
            params![replay_version, adjacent.journal_id, project_id, landing],
        )
    } else {
        conn.execute(
            "UPDATE undo_journal SET result_version = ?1
              WHERE id = ?2 AND project_id = ?3 AND result_version = ?4",
            params![replay_version, adjacent.journal_id, project_id, landing],
        )
    };
}

/// 伏線の型付きの画面の取り消し（履歴の再生）で、再生行と手の行の版を進め、直前の AI の行を付け替える。
/// 版つき（v12 以降）の記録だけを対象にする。条件に合わない時は何もせず、取り消しは成功のまま。
pub fn reattach_foreshadow_history_undo(
    conn: &Connection,
    project_id: &str,
    foreshadow_id: &str,
    replayed_journal_id: &str,
    before_version: i64,
    replay_version: i64,
) {
    let _ = reattach_foreshadow_history_undo_checked(
        conn,
        project_id,
        foreshadow_id,
        replayed_journal_id,
        before_version,
        replay_version,
    );
}

fn reattach_foreshadow_history_undo_checked(
    conn: &Connection,
    project_id: &str,
    foreshadow_id: &str,
    replayed_journal_id: &str,
    before_version: i64,
    replay_version: i64,
) -> anyhow::Result<()> {
    let (entity_kind, entity_id, op_kind, landing, result, before_raw, after_raw): (
        String,
        String,
        String,
        i64,
        i64,
        Option<String>,
        Option<String>,
    ) = conn.query_row(
        "SELECT entity_kind, entity_id, op_kind, base_version, result_version,
                before_json, after_json
           FROM undo_journal WHERE id = ?1 AND project_id = ?2",
        params![replayed_journal_id, project_id],
        |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
                row.get(6)?,
            ))
        },
    )?;
    let versioned = |raw: &Option<String>| {
        raw.as_deref()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
            .is_some_and(|snap| foreshadow_snapshot_has_version(&snap))
    };
    if entity_kind != "foreshadow"
        || entity_id != foreshadow_id
        || op_kind != "update"
        || result != before_version
        || landing >= result
        || !versioned(&before_raw)
        || !versioned(&after_raw)
    {
        return Ok(());
    }
    let adjacent = find_adjacent_agent_row(
        conn,
        project_id,
        "foreshadow",
        foreshadow_id,
        replayed_journal_id,
        landing,
        AdjacentDirection::Undo {
            require_versions: true,
        },
    )?;
    // 再生行と手の行の版を、この再生の版へ進める（版つきの行だけ。AI の行には触れない）。
    conn.execute(
        "UPDATE undo_journal
            SET base_version = CASE WHEN base_version = ?1 THEN ?2 ELSE base_version END,
                result_version = CASE WHEN result_version = ?1 THEN ?2 ELSE result_version END
          WHERE project_id = ?3 AND entity_kind = 'foreshadow' AND entity_id = ?4
            AND (id = ?5 OR surface = 'manual')
            AND (base_version = ?1 OR result_version = ?1)",
        params![
            landing,
            replay_version,
            project_id,
            foreshadow_id,
            replayed_journal_id
        ],
    )?;
    if let Some(adjacent) = adjacent {
        let snapshot = &adjacent.snapshot;
        if foreshadow_live_matches_agent_after(conn, project_id, foreshadow_id, snapshot)? {
            conn.execute(
                "UPDATE undo_journal SET result_version = ?1
                  WHERE id = ?2 AND project_id = ?3 AND result_version = ?4",
                params![replay_version, adjacent.journal_id, project_id, landing],
            )?;
        }
    }
    Ok(())
}

/// 伏線の型付きの画面のやり直し（履歴の再生）で、再生行の結果の版を、この再生の版へ進める。
/// 版つき（v12 以降）の記録で、再生の前の版が再生行の基点と一致する時だけ行う。
/// 同じ結果の版を持つ手の行も進める。AI の行には触れない。
pub fn advance_foreshadow_history_redo(
    conn: &Connection,
    project_id: &str,
    foreshadow_id: &str,
    replayed_journal_id: &str,
    before_version: i64,
    replay_version: i64,
) {
    let _ = advance_foreshadow_history_redo_checked(
        conn,
        project_id,
        foreshadow_id,
        replayed_journal_id,
        before_version,
        replay_version,
    );
}

fn advance_foreshadow_history_redo_checked(
    conn: &Connection,
    project_id: &str,
    foreshadow_id: &str,
    replayed_journal_id: &str,
    before_version: i64,
    replay_version: i64,
) -> anyhow::Result<()> {
    let (entity_kind, entity_id, op_kind, base, token, before_raw, after_raw): (
        String,
        String,
        String,
        i64,
        i64,
        Option<String>,
        Option<String>,
    ) = conn.query_row(
        "SELECT entity_kind, entity_id, op_kind, base_version, result_version,
                before_json, after_json
           FROM undo_journal WHERE id = ?1 AND project_id = ?2",
        params![replayed_journal_id, project_id],
        |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
                row.get(6)?,
            ))
        },
    )?;
    let versioned = |raw: &Option<String>| {
        raw.as_deref()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
            .is_some_and(|snap| foreshadow_snapshot_has_version(&snap))
    };
    if entity_kind != "foreshadow"
        || entity_id != foreshadow_id
        || op_kind != "update"
        || base != before_version
        || !versioned(&before_raw)
        || !versioned(&after_raw)
    {
        return Ok(());
    }
    conn.execute(
        "UPDATE undo_journal
         SET base_version = CASE WHEN base_version = ?1 THEN ?2 ELSE base_version END,
             result_version = CASE WHEN result_version = ?1 THEN ?2 ELSE result_version END
         WHERE project_id = ?3 AND entity_kind = 'foreshadow' AND entity_id = ?4
           AND (id = ?5 OR surface = 'manual')
           AND (base_version = ?1 OR result_version = ?1)",
        params![
            token,
            replay_version,
            project_id,
            foreshadow_id,
            replayed_journal_id
        ],
    )?;
    Ok(())
}

fn foreshadow_snapshot_has_version(snap: &serde_json::Value) -> bool {
    snap.get("version")
        .and_then(serde_json::Value::as_i64)
        .is_some()
}

/// Restore a foreshadow row from a snapshot. v12 snapshots use the root
/// `version` as their OCC token and allocate a fresh version for every replay.
/// Pre-v12 snapshots have no version and retain their historical updated_at
/// guard so journals created before the migration remain replayable.
fn restore_foreshadow_fields(
    conn: &Connection,
    snap: &serde_json::Value,
    entity_id: &str,
    project_id: &str,
    target_state_token: i64,
    expected_current_token: i64,
) -> anyhow::Result<Option<i64>> {
    if foreshadow_snapshot_has_version(snap) {
        let replay_version = expected_current_token
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("foreshadow version overflow during journal restore"))?;
        let now = chrono::Utc::now().timestamp_millis();
        let updated = conn.execute(
            "UPDATE foreshadows SET title = ?1, intent = ?2, notes = ?3,
             payoff_scene_id = ?4, payoff_from_pos = ?5, payoff_to_pos = ?6,
             payoff_confirmed = ?7, abandoned = ?8, secret = ?9, load_bearing = ?10,
             mechanism = ?11, codex_link_dirty_at = ?12, version = ?13,
             created_at = ?14, updated_at = ?15
             WHERE id = ?16 AND project_id = ?17 AND version = ?18",
            params![
                snap["title"].as_str().unwrap_or(""),
                snap["intent"].as_str(),
                snap["notes"].as_str(),
                snap["payoffSceneId"].as_str(),
                snap["payoffFromPos"].as_i64(),
                snap["payoffToPos"].as_i64(),
                snap["payoffConfirmed"].as_i64().unwrap_or(0),
                snap["abandoned"].as_i64().unwrap_or(0),
                snap["secret"].as_i64().unwrap_or(0),
                snap["loadBearing"].as_str(),
                snap["mechanism"].as_str(),
                snap["codexLinkDirtyAt"].as_i64(),
                replay_version,
                snap["createdAt"].as_i64().unwrap_or(0),
                now,
                entity_id,
                project_id,
                expected_current_token,
            ],
        )?;
        if updated == 0 {
            anyhow::bail!(
                "foreshadow '{}' version {} conflict during journal restore",
                entity_id,
                expected_current_token
            );
        }
        return Ok(Some(replay_version));
    }

    let updated = conn.execute(
        "UPDATE foreshadows SET title = ?1, intent = ?2, notes = ?3,
         payoff_scene_id = ?4, payoff_from_pos = ?5, payoff_to_pos = ?6,
         payoff_confirmed = ?7, abandoned = ?8, secret = ?9, load_bearing = ?10,
         updated_at = ?11
         WHERE id = ?12 AND project_id = ?13 AND updated_at = ?14",
        params![
            snap["title"].as_str().unwrap_or(""),
            snap["intent"].as_str(),
            snap["notes"].as_str(),
            snap["payoffSceneId"].as_str(),
            snap["payoffFromPos"].as_i64(),
            snap["payoffToPos"].as_i64(),
            snap["payoffConfirmed"].as_i64().unwrap_or(0),
            snap["abandoned"].as_i64().unwrap_or(0),
            snap["secret"].as_i64().unwrap_or(0),
            snap["loadBearing"].as_str(),
            target_state_token,
            entity_id,
            project_id,
            expected_current_token,
        ],
    )?;
    if updated == 0 {
        anyhow::bail!(
            "foreshadow '{}' updated_at {} conflict during journal restore",
            entity_id,
            expected_current_token
        );
    }
    Ok(None)
}

fn insert_foreshadow_from_snap(
    conn: &Connection,
    snap: &serde_json::Value,
    replay_version: Option<i64>,
) -> anyhow::Result<()> {
    if foreshadow_snapshot_has_version(snap) {
        let version = replay_version.unwrap_or_else(|| snap["version"].as_i64().unwrap_or(0));
        let updated_at = replay_version
            .map(|_| chrono::Utc::now().timestamp_millis())
            .unwrap_or_else(|| snap["updatedAt"].as_i64().unwrap_or(0));
        conn.execute(
            "INSERT INTO foreshadows
             (id, project_id, title, intent, notes, payoff_scene_id, payoff_from_pos,
              payoff_to_pos, payoff_confirmed, abandoned, secret, load_bearing,
              mechanism, version, codex_link_dirty_at, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12,
                     ?13, ?14, ?15, ?16, ?17)",
            params![
                snap["id"].as_str().unwrap_or(""),
                snap["projectId"].as_str().unwrap_or(""),
                snap["title"].as_str().unwrap_or("Untitled"),
                snap["intent"].as_str(),
                snap["notes"].as_str(),
                snap["payoffSceneId"].as_str(),
                snap["payoffFromPos"].as_i64(),
                snap["payoffToPos"].as_i64(),
                snap["payoffConfirmed"].as_i64().unwrap_or(0),
                snap["abandoned"].as_i64().unwrap_or(0),
                snap["secret"].as_i64().unwrap_or(0),
                snap["loadBearing"].as_str(),
                snap["mechanism"].as_str(),
                version,
                snap["codexLinkDirtyAt"].as_i64(),
                snap["createdAt"].as_i64().unwrap_or(0),
                updated_at,
            ],
        )?;
        return Ok(());
    }

    conn.execute(
        "INSERT INTO foreshadows
         (id, project_id, title, intent, notes, payoff_scene_id, payoff_from_pos,
          payoff_to_pos, payoff_confirmed, abandoned, secret, load_bearing,
          created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
        params![
            snap["id"].as_str().unwrap_or(""),
            snap["projectId"].as_str().unwrap_or(""),
            snap["title"].as_str().unwrap_or("Untitled"),
            snap["intent"].as_str(),
            snap["notes"].as_str(),
            snap["payoffSceneId"].as_str(),
            snap["payoffFromPos"].as_i64(),
            snap["payoffToPos"].as_i64(),
            snap["payoffConfirmed"].as_i64().unwrap_or(0),
            snap["abandoned"].as_i64().unwrap_or(0),
            snap["secret"].as_i64().unwrap_or(0),
            snap["loadBearing"].as_str(),
            snap["createdAt"].as_i64().unwrap_or(0),
            snap["updatedAt"].as_i64().unwrap_or(0),
        ],
    )?;
    Ok(())
}

pub fn advance_foreshadow_journal_state_token(
    conn: &Connection,
    project_id: &str,
    entity_id: &str,
    previous_version: i64,
    replay_version: i64,
) -> anyhow::Result<()> {
    let rows = {
        let mut stmt = conn.prepare(
            "SELECT id, before_json, after_json, base_version, result_version
             FROM undo_journal
             WHERE project_id = ?1 AND entity_kind = 'foreshadow' AND entity_id = ?2",
        )?;
        let mapped = stmt.query_map(params![project_id, entity_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, i64>(4)?,
            ))
        })?;
        mapped.collect::<Result<Vec<_>, _>>()?
    };

    let mut updated = 0;
    for (journal_id, before_json, after_json, base_version, result_version) in rows {
        let uses_root_version = [before_json.as_deref(), after_json.as_deref()]
            .into_iter()
            .flatten()
            .try_fold(false, |found, raw| {
                let snap: serde_json::Value = serde_json::from_str(raw)?;
                Ok::<_, anyhow::Error>(found || foreshadow_snapshot_has_version(&snap))
            })?;
        if !uses_root_version
            || (base_version != previous_version && result_version != previous_version)
        {
            continue;
        }
        updated += conn.execute(
            "UPDATE undo_journal
             SET base_version = CASE WHEN base_version = ?1 THEN ?2 ELSE base_version END,
                 result_version = CASE WHEN result_version = ?1 THEN ?2 ELSE result_version END
             WHERE id = ?3 AND project_id = ?4",
            params![previous_version, replay_version, journal_id, project_id],
        )?;
    }
    anyhow::ensure!(
        updated > 0,
        "foreshadow undo journal chain for '{}' lost state version {}",
        entity_id,
        previous_version
    );
    Ok(())
}

fn snippet_nullable_string<'a>(
    snap: &'a serde_json::Value,
    key: &str,
    missing_default: Option<&'a str>,
) -> Option<&'a str> {
    match snap.get(key) {
        Some(serde_json::Value::Null) => None,
        Some(value) => value.as_str(),
        None => missing_default,
    }
}

fn validate_snippet_snapshot_identity(
    snap: &serde_json::Value,
    entity_id: &str,
    project_id: &str,
) -> anyhow::Result<()> {
    anyhow::ensure!(
        snap["id"].as_str() == Some(entity_id),
        "snippet '{}' journal snapshot identity mismatch",
        entity_id
    );
    anyhow::ensure!(
        snap["projectId"].as_str() == Some(project_id),
        "snippet '{}' journal snapshot project mismatch",
        entity_id
    );
    Ok(())
}

fn insert_snippet_from_snap(
    conn: &Connection,
    snap: &serde_json::Value,
    entity_id: &str,
    project_id: &str,
    replay_version: i64,
) -> anyhow::Result<()> {
    validate_snippet_snapshot_identity(snap, entity_id, project_id)?;
    let inserted = conn.execute(
        "INSERT INTO snippets
         (id, project_id, title, content, tags_cache, content_source, scene_id,
          source_chat_message_id, usage_count, version, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
                 coalesce(?11, datetime('now')), datetime('now'))",
        params![
            entity_id,
            project_id,
            snap["title"].as_str().unwrap_or(""),
            snap["content"].as_str().unwrap_or("{}"),
            snippet_nullable_string(snap, "tagsCache", None),
            snippet_nullable_string(snap, "contentSource", Some("human")),
            snippet_nullable_string(snap, "sceneId", None),
            snippet_nullable_string(snap, "sourceChatMessageId", None),
            snap["usageCount"].as_i64().unwrap_or(0),
            replay_version,
            snap["createdAt"].as_str(),
        ],
    )?;
    anyhow::ensure!(inserted == 1, "snippet '{}' was not restored", entity_id);
    restore_snippet_authorship_spans(conn, entity_id, snap)?;
    Ok(())
}

fn restore_snippet_fields(
    conn: &Connection,
    snap: &serde_json::Value,
    entity_id: &str,
    project_id: &str,
    replay_version: i64,
    expected_current_version: i64,
) -> anyhow::Result<()> {
    validate_snippet_snapshot_identity(snap, entity_id, project_id)?;
    let updated = conn.execute(
        "UPDATE snippets SET
            title = ?1, content = ?2, tags_cache = ?3, content_source = ?4,
            scene_id = ?5, source_chat_message_id = ?6, usage_count = COALESCE(?7, usage_count),
            version = ?8, updated_at = datetime('now')
          WHERE id = ?9 AND project_id = ?10 AND version = ?11",
        params![
            snap["title"].as_str().unwrap_or(""),
            snap["content"].as_str().unwrap_or("{}"),
            snippet_nullable_string(snap, "tagsCache", None),
            snippet_nullable_string(snap, "contentSource", Some("human")),
            snippet_nullable_string(snap, "sceneId", None),
            snippet_nullable_string(snap, "sourceChatMessageId", None),
            // 控えに使用回数が無い時は、今の値を残す（編集の控えは使用回数を持たない）。
            snap["usageCount"].as_i64(),
            replay_version,
            entity_id,
            project_id,
            expected_current_version,
        ],
    )?;
    anyhow::ensure!(
        updated == 1,
        "snippet '{}' version {} conflict during journal restore",
        entity_id,
        expected_current_version
    );
    restore_snippet_authorship_spans(conn, entity_id, snap)?;
    Ok(())
}

/// 削除の控え（before_json）の使用回数を、削除の時点の値に合わせる。
fn refresh_snippet_delete_usage_count(
    conn: &Connection,
    journal_id: &str,
    before_json: Option<&str>,
    usage_count: i64,
) -> anyhow::Result<()> {
    let Some(raw) = before_json else {
        return Ok(());
    };
    let mut snap: serde_json::Value = serde_json::from_str(raw)?;
    // 控えの値は削除より前の値。やり直し・取り消しの間に編集の控えが 0 を入れた場合に備え、大きい方を残す（使用回数は増えるだけ）。
    let kept = snap["usageCount"].as_i64().map_or(usage_count, |old| old.max(usage_count));
    snap["usageCount"] = serde_json::json!(kept);
    conn.execute(
        "UPDATE undo_journal SET before_json = ?1 WHERE id = ?2",
        params![snap.to_string(), journal_id],
    )?;
    Ok(())
}

fn next_snippet_replay_version(version: i64, direction: &str) -> anyhow::Result<i64> {
    version
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("snippet version overflow during {direction}"))
}

/// Replace a replayed logical state token throughout one Snippet's journal
/// chain. Fresh generations prevent an old renderer OCC token from becoming
/// current again after Undo/Redo (the ABA case).
pub fn advance_snippet_journal_state_token(
    conn: &Connection,
    project_id: &str,
    entity_id: &str,
    previous_version: i64,
    replay_version: i64,
) -> anyhow::Result<()> {
    let updated = conn.execute(
        "UPDATE undo_journal
         SET base_version = CASE WHEN base_version = ?1 THEN ?2 ELSE base_version END,
             result_version = CASE WHEN result_version = ?1 THEN ?2 ELSE result_version END
         WHERE project_id = ?3 AND entity_kind = 'snippet' AND entity_id = ?4
           AND (base_version = ?1 OR result_version = ?1)",
        params![previous_version, replay_version, project_id, entity_id],
    )?;
    anyhow::ensure!(
        updated > 0,
        "snippet undo journal chain for '{}' lost state version {}",
        entity_id,
        previous_version
    );
    Ok(())
}

/// Revert an undo-journal entry (global-history undo path).
/// 同じ取引で行の版を書いた時だけ、書いた版を返す。書かない時は None。
pub fn revert_undo_journal_in_tx(
    conn: &Connection,
    project_id: &str,
    journal_id: &str,
    restore_sequence: Option<i64>,
) -> anyhow::Result<Option<i64>> {
    let row = load_undo_journal(conn, project_id, journal_id)?;
    let mut written_version: Option<i64> = None;
    match row.entity_kind.as_str() {
        "codex_entry" => match row.op_kind.as_str() {
            "create" => {
                checked_agent_codex_source(conn, &row, true)?;
                let deleted = conn.execute(
                    "DELETE FROM codex_entries WHERE id = ?1 AND project_id = ?2 AND version = ?3",
                    params![row.entity_id, project_id, row.result_version],
                )?;
                if deleted == 0 {
                    anyhow::bail!(
                        "revert create: codex entry '{}' version {} not found",
                        row.entity_id,
                        row.result_version
                    );
                }
            }
            "update" => {
                let before = row
                    .before_json
                    .as_deref()
                    .ok_or_else(|| anyhow::anyhow!("revert update: missing before_json"))?;
                let snap: serde_json::Value = serde_json::from_str(before)?;
                let replay_version = next_codex_replay_version(row.result_version, "undo update")?;
                restore_codex_entry_fields(
                    conn,
                    &checked_agent_codex_source(conn, &row, true)?,
                    &snap,
                    &row,
                    replay_version,
                    row.result_version,
                    restore_sequence,
                )?;
                written_version = Some(replay_version);
                advance_codex_journal_state_token(
                    conn,
                    project_id,
                    &row.entity_id,
                    row.base_version,
                    replay_version,
                )?;
            }
            "delete" => {
                // Undoing a delete re-inserts the row from the pre-delete
                // snapshot. Cascaded children (relations/phases/detail values)
                // are not restored — this mirrors the pre-cutover behavior
                // where deleteCodexEntry had no undo at all.
                let before = row
                    .before_json
                    .as_deref()
                    .ok_or_else(|| anyhow::anyhow!("revert delete: missing before_json"))?;
                let snap: serde_json::Value = serde_json::from_str(before)?;
                let replay_version = next_codex_replay_version(row.base_version, "undo delete")?;
                insert_codex_from_snap(conn, &snap, &row.entity_id, project_id, replay_version, restore_sequence)?;
                advance_codex_journal_state_token(
                    conn,
                    project_id,
                    &row.entity_id,
                    row.base_version,
                    replay_version,
                )?;
            }
            other => anyhow::bail!("revert_undo_journal: unsupported codex op_kind '{other}'"),
        },
        "snippet" => match row.op_kind.as_str() {
            "create" => {
                // 使用は履歴に積まれないため、取り消す時点の回数をやり直し用に控える。
                let Some(usage_count) = conn
                    .query_row(
                        "DELETE FROM snippets WHERE id = ?1 AND project_id = ?2 AND version = ?3
                         RETURNING usage_count",
                        params![row.entity_id, project_id, row.result_version],
                        |r| r.get::<_, i64>(0),
                    )
                    .optional()?
                else {
                    anyhow::bail!(
                        "revert create: snippet '{}' version {} not found",
                        row.entity_id,
                        row.result_version
                    );
                };
                conn.execute(
                    "UPDATE undo_journal SET after_json = json_set(after_json, '$.usageCount', ?1)
                     WHERE id = ?2 AND project_id = ?3",
                    params![usage_count, row.id, project_id],
                )?;
            }
            "update" => {
                let before = row
                    .before_json
                    .as_deref()
                    .ok_or_else(|| anyhow::anyhow!("revert update: missing before_json"))?;
                let snap: serde_json::Value = serde_json::from_str(before)?;
                let replay_version =
                    next_snippet_replay_version(row.result_version, "undo update")?;
                restore_snippet_fields(
                    conn,
                    &snap,
                    &row.entity_id,
                    project_id,
                    replay_version,
                    row.result_version,
                )?;
                advance_snippet_journal_state_token(
                    conn,
                    project_id,
                    &row.entity_id,
                    row.base_version,
                    replay_version,
                )?;
            }
            "delete" => {
                let before = row
                    .before_json
                    .as_deref()
                    .ok_or_else(|| anyhow::anyhow!("revert delete: missing before_json"))?;
                let snap: serde_json::Value = serde_json::from_str(before)?;
                let replay_version = next_snippet_replay_version(row.base_version, "undo delete")?;
                insert_snippet_from_snap(conn, &snap, &row.entity_id, project_id, replay_version)?;
                advance_snippet_journal_state_token(
                    conn,
                    project_id,
                    &row.entity_id,
                    row.base_version,
                    replay_version,
                )?;
            }
            other => anyhow::bail!("revert_undo_journal: unsupported snippet op_kind '{other}'"),
        },
        "foreshadow" => match row.op_kind.as_str() {
            "create" => {
                let after = row
                    .after_json
                    .as_deref()
                    .ok_or_else(|| anyhow::anyhow!("revert create: missing after_json"))?;
                let snap: serde_json::Value = serde_json::from_str(after)?;
                let versioned = foreshadow_snapshot_has_version(&snap);
                let deleted = if versioned {
                    conn.execute(
                        "DELETE FROM foreshadows
                         WHERE id = ?1 AND project_id = ?2 AND version = ?3",
                        params![row.entity_id, project_id, row.result_version],
                    )?
                } else {
                    // Explicit pre-v12 compatibility: old journals used the
                    // row timestamp as their optimistic token.
                    conn.execute(
                        "DELETE FROM foreshadows
                         WHERE id = ?1 AND project_id = ?2 AND updated_at = ?3",
                        params![row.entity_id, project_id, row.result_version],
                    )?
                };
                if deleted == 0 {
                    if versioned {
                        anyhow::bail!(
                            "revert create: foreshadow '{}' version {} not found (edited or removed)",
                            row.entity_id,
                            row.result_version
                        );
                    } else {
                        anyhow::bail!(
                            "revert create: foreshadow '{}' updated_at {} not found (edited or removed)",
                            row.entity_id,
                            row.result_version
                        );
                    }
                }
            }
            "update" => {
                let before = row
                    .before_json
                    .as_deref()
                    .ok_or_else(|| anyhow::anyhow!("revert update: missing before_json"))?;
                let snap: serde_json::Value = serde_json::from_str(before)?;
                if let Some(replay_version) = restore_foreshadow_fields(
                    conn,
                    &snap,
                    &row.entity_id,
                    project_id,
                    row.base_version,
                    row.result_version,
                )? {
                    written_version = Some(replay_version);
                    advance_foreshadow_journal_state_token(
                        conn,
                        project_id,
                        &row.entity_id,
                        row.base_version,
                        replay_version,
                    )?;
                }
            }
            "delete" => {
                let before = row
                    .before_json
                    .as_deref()
                    .ok_or_else(|| anyhow::anyhow!("revert delete: missing before_json"))?;
                let snap: serde_json::Value = serde_json::from_str(before)?;
                if foreshadow_snapshot_has_version(&snap) {
                    let replay_version = row.base_version.checked_add(1).ok_or_else(|| {
                        anyhow::anyhow!("foreshadow version overflow during undo delete")
                    })?;
                    insert_foreshadow_from_snap(conn, &snap, Some(replay_version))?;
                    advance_foreshadow_journal_state_token(
                        conn,
                        project_id,
                        &row.entity_id,
                        row.base_version,
                        replay_version,
                    )?;
                } else {
                    insert_foreshadow_from_snap(conn, &snap, None)?;
                }
            }
            other => anyhow::bail!("revert_undo_journal: unsupported foreshadow op_kind '{other}'"),
        },
        other => anyhow::bail!("revert_undo_journal: unsupported entity_kind '{other}'"),
    }
    Ok(written_version)
}

/// Re-apply an undo-journal entry (global-history redo path).
/// 同じ取引で行の版を書いた時だけ、書いた版を返す。書かない時は None。
pub fn apply_undo_journal_in_tx(
    conn: &Connection,
    project_id: &str,
    journal_id: &str,
    restore_sequence: Option<i64>,
) -> anyhow::Result<Option<i64>> {
    let row = load_undo_journal(conn, project_id, journal_id)?;
    let mut written_version: Option<i64> = None;
    match row.entity_kind.as_str() {
        "codex_entry" => match row.op_kind.as_str() {
            "create" => {
                let after = row
                    .after_json
                    .as_deref()
                    .ok_or_else(|| anyhow::anyhow!("apply create: missing after_json"))?;
                let snap: serde_json::Value = serde_json::from_str(after)?;
                let replay_version = next_codex_replay_version(row.result_version, "redo create")?;
                insert_codex_from_snap(conn, &snap, &row.entity_id, project_id, replay_version, restore_sequence)?;
                if snap.get("authorshipSpans").is_none() {
                    restore_unknown_codex_authorship_spans(
                        conn,
                        &row.entity_id,
                        codex_summary(&snap),
                        snap["content"].as_str(),
                        true,
                        true,
                        restore_sequence,
                    )?;
                }
                advance_codex_journal_state_token(
                    conn,
                    project_id,
                    &row.entity_id,
                    row.result_version,
                    replay_version,
                )?;
                // 作成のやり直しも、同じ取引で書いた版を返す（画面の覚えを進めるため）。
                written_version = Some(replay_version);
            }
            "update" => {
                let after = row
                    .after_json
                    .as_deref()
                    .ok_or_else(|| anyhow::anyhow!("apply update: missing after_json"))?;
                let snap: serde_json::Value = serde_json::from_str(after)?;
                let replay_version = next_codex_replay_version(row.base_version, "redo update")?;
                restore_codex_entry_fields(
                    conn,
                    &checked_agent_codex_source(conn, &row, false)?,
                    &snap,
                    &row,
                    replay_version,
                    row.base_version,
                    restore_sequence,
                )?;
                written_version = Some(replay_version);
                advance_codex_journal_state_token(
                    conn,
                    project_id,
                    &row.entity_id,
                    row.result_version,
                    replay_version,
                )?;
            }
            "delete" => {
                // Redoing a delete removes the row that undo just restored.
                // The matching undo rewrites both sides of the delete journal
                // to the fresh live token, so redo guards on result_version.
                checked_agent_codex_source(conn, &row, false)?;
                let deleted = conn.execute(
                    "DELETE FROM codex_entries WHERE id = ?1 AND project_id = ?2 AND version = ?3",
                    params![row.entity_id, project_id, row.result_version],
                )?;
                if deleted == 0 {
                    anyhow::bail!(
                        "apply delete: codex entry '{}' version {} not found",
                        row.entity_id,
                        row.result_version
                    );
                }
            }
            other => anyhow::bail!("apply_undo_journal: unsupported codex op_kind '{other}'"),
        },
        "snippet" => match row.op_kind.as_str() {
            "create" => {
                let after = row
                    .after_json
                    .as_deref()
                    .ok_or_else(|| anyhow::anyhow!("apply create: missing after_json"))?;
                let snap: serde_json::Value = serde_json::from_str(after)?;
                let replay_version =
                    next_snippet_replay_version(row.result_version, "redo create")?;
                insert_snippet_from_snap(conn, &snap, &row.entity_id, project_id, replay_version)?;
                advance_snippet_journal_state_token(
                    conn,
                    project_id,
                    &row.entity_id,
                    row.result_version,
                    replay_version,
                )?;
            }
            "update" => {
                let after = row
                    .after_json
                    .as_deref()
                    .ok_or_else(|| anyhow::anyhow!("apply update: missing after_json"))?;
                let snap: serde_json::Value = serde_json::from_str(after)?;
                let replay_version = next_snippet_replay_version(row.base_version, "redo update")?;
                restore_snippet_fields(
                    conn,
                    &snap,
                    &row.entity_id,
                    project_id,
                    replay_version,
                    row.base_version,
                )?;
                advance_snippet_journal_state_token(
                    conn,
                    project_id,
                    &row.entity_id,
                    row.result_version,
                    replay_version,
                )?;
            }
            "delete" => {
                // やり直しの削除は、削除の時点の使用回数で取り消し用の控えを更新する。
                // 取り消し後に使われた分を失わないため（控えの値が古いまま残らないようにする）。
                let usage_count: Option<i64> = conn
                    .query_row(
                        "DELETE FROM snippets WHERE id = ?1 AND project_id = ?2 AND version = ?3
                         RETURNING usage_count",
                        params![row.entity_id, project_id, row.result_version],
                        |r| r.get(0),
                    )
                    .optional()?;
                let usage_count = usage_count.ok_or_else(|| {
                    anyhow::anyhow!(
                        "apply delete: snippet '{}' version {} not found",
                        row.entity_id,
                        row.result_version
                    )
                })?;
                refresh_snippet_delete_usage_count(
                    conn,
                    &row.id,
                    row.before_json.as_deref(),
                    usage_count,
                )?;
            }
            other => anyhow::bail!("apply_undo_journal: unsupported snippet op_kind '{other}'"),
        },
        "foreshadow" => match row.op_kind.as_str() {
            "create" => {
                let after = row
                    .after_json
                    .as_deref()
                    .ok_or_else(|| anyhow::anyhow!("apply create: missing after_json"))?;
                let snap: serde_json::Value = serde_json::from_str(after)?;
                if foreshadow_snapshot_has_version(&snap) {
                    let replay_version = row.result_version.checked_add(1).ok_or_else(|| {
                        anyhow::anyhow!("foreshadow version overflow during redo create")
                    })?;
                    insert_foreshadow_from_snap(conn, &snap, Some(replay_version))?;
                    advance_foreshadow_journal_state_token(
                        conn,
                        project_id,
                        &row.entity_id,
                        row.result_version,
                        replay_version,
                    )?;
                    // 版つきの作成のやり直しは、書いた版を返す（画面の覚えを進めるため）。
                    written_version = Some(replay_version);
                } else {
                    insert_foreshadow_from_snap(conn, &snap, None)?;
                }
            }
            "update" => {
                let after = row
                    .after_json
                    .as_deref()
                    .ok_or_else(|| anyhow::anyhow!("apply update: missing after_json"))?;
                let snap: serde_json::Value = serde_json::from_str(after)?;
                if let Some(replay_version) = restore_foreshadow_fields(
                    conn,
                    &snap,
                    &row.entity_id,
                    project_id,
                    row.result_version,
                    row.base_version,
                )? {
                    written_version = Some(replay_version);
                    advance_foreshadow_journal_state_token(
                        conn,
                        project_id,
                        &row.entity_id,
                        row.result_version,
                        replay_version,
                    )?;
                }
            }
            "delete" => {
                let before = row
                    .before_json
                    .as_deref()
                    .ok_or_else(|| anyhow::anyhow!("apply delete: missing before_json"))?;
                let snap: serde_json::Value = serde_json::from_str(before)?;
                let deleted = if foreshadow_snapshot_has_version(&snap) {
                    conn.execute(
                        "DELETE FROM foreshadows
                          WHERE id = ?1 AND project_id = ?2 AND version = ?3",
                        params![row.entity_id, project_id, row.result_version],
                    )?
                } else {
                    conn.execute(
                        "DELETE FROM foreshadows
                          WHERE id = ?1 AND project_id = ?2 AND updated_at = ?3",
                        params![row.entity_id, project_id, row.result_version],
                    )?
                };
                anyhow::ensure!(
                    deleted == 1,
                    "apply delete: foreshadow '{}' token {} not found",
                    row.entity_id,
                    row.result_version
                );
            }
            other => anyhow::bail!("apply_undo_journal: unsupported foreshadow op_kind '{other}'"),
        },
        other => anyhow::bail!("apply_undo_journal: unsupported entity_kind '{other}'"),
    }
    Ok(written_version)
}

/// Build codex update before_json with authorship spans (call before mutation).
pub fn codex_update_before_snapshot(
    conn: &Connection,
    entry_id: &str,
    base_json: &str,
    record_summary_time: bool,
) -> anyhow::Result<String> {
    attach_codex_spans(conn, entry_id, base_json, record_summary_time)
}

/// Build codex update after_json with authorship spans (call after mutation).
pub fn codex_update_after_snapshot(
    conn: &Connection,
    entry_id: &str,
    base_json: &str,
    record_summary_time: bool,
) -> anyhow::Result<String> {
    attach_codex_spans(conn, entry_id, base_json, record_summary_time)
}

/// Build snippet create after_json with authorship spans.
pub fn snippet_create_after_snapshot(
    conn: &Connection,
    snippet_id: &str,
    base_json: &str,
) -> anyhow::Result<String> {
    attach_snippet_spans(conn, snippet_id, base_json)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use rusqlite::{params, Connection};
    use serde_json::json;

    use crate::snapshots::load_codex_authorship_spans;
    use crate::writes::LANE_SUMMARY_MODEL;

    use super::*;

    fn setup_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "PRAGMA foreign_keys=ON;
             CREATE TABLE projects (id TEXT PRIMARY KEY, title TEXT NOT NULL);
             CREATE TABLE codex_entries (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                type TEXT NOT NULL,
                name TEXT NOT NULL,
                aliases TEXT,
                excluded_aliases TEXT,
                readings TEXT,
                summary TEXT NOT NULL DEFAULT '',
                content TEXT NOT NULL DEFAULT '{}',
                parent_id TEXT,
                icon TEXT,
                tags_cache TEXT,
                context_mode TEXT NOT NULL DEFAULT 'mentioned',
                children_budget TEXT NOT NULL DEFAULT 'compact',
                source_chat_message_id TEXT,
                notes TEXT,
                version INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
             );
             CREATE TABLE snippets (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                title TEXT NOT NULL,
                content TEXT NOT NULL DEFAULT '{}',
                tags_cache TEXT,
                scene_id TEXT,
                content_source TEXT,
                source_chat_message_id TEXT,
                usage_count INTEGER NOT NULL DEFAULT 0,
                version INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
             );
             CREATE TABLE authorship_spans (
                id TEXT PRIMARY KEY,
                codex_entry_id TEXT REFERENCES codex_entries(id) ON DELETE CASCADE,
                phase_id TEXT,
                detail_value_id TEXT,
                snippet_id TEXT REFERENCES snippets(id) ON DELETE CASCADE,
                from_pos INTEGER NOT NULL,
                to_pos INTEGER NOT NULL,
                source TEXT NOT NULL,
                model TEXT,
                chat_msg_id TEXT,
                trace_id TEXT,
                timestamp TEXT NOT NULL DEFAULT (datetime('now'))
             );
             CREATE TABLE undo_journal (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                surface TEXT NOT NULL,
                entity_kind TEXT NOT NULL,
                entity_id TEXT NOT NULL,
                op_kind TEXT NOT NULL,
                before_json TEXT,
                after_json TEXT,
                base_version INTEGER NOT NULL,
                result_version INTEGER NOT NULL,
                change_event_uid TEXT
             );",
        )
        .unwrap();
        conn.execute("INSERT INTO projects (id, title) VALUES ('p1', 'Test')", [])
            .unwrap();
        conn
    }

    fn insert_span(
        conn: &Connection,
        entry_id: &str,
        from_pos: i64,
        to_pos: i64,
        model: Option<&str>,
    ) {
        conn.execute(
            "INSERT INTO authorship_spans
             (id, codex_entry_id, from_pos, to_pos, source, model)
             VALUES (?1, ?2, ?3, ?4, 'human', ?5)",
            params![
                uuid::Uuid::new_v4().to_string(),
                entry_id,
                from_pos,
                to_pos,
                model
            ],
        )
        .unwrap();
    }

    #[test]
    fn codex_update_undo_restores_authorship_spans() {
        let conn = setup_conn();
        let entry_id = "e1";
        conn.execute(
            "INSERT INTO codex_entries
             (id, project_id, type, name, summary, content, version)
             VALUES (?1, 'p1', 'lore', 'Old', 'old sum', '{}', 1)",
            params![entry_id],
        )
        .unwrap();
        insert_span(&conn, entry_id, 0, 5, None);
        insert_span(&conn, entry_id, 0, 8, Some(LANE_SUMMARY_MODEL));

        let before_base = conn
            .query_row(
                "SELECT json_object(
                    'id', id, 'projectId', project_id, 'type', type, 'name', name,
                    'summary', summary, 'content', content, 'aliases', aliases,
                    'parentId', parent_id, 'version', version
                 ) FROM codex_entries WHERE id = ?1",
                params![entry_id],
                |row| row.get::<_, String>(0),
            )
            .unwrap();
        let before_json = codex_update_before_snapshot(&conn, entry_id, &before_base, true).unwrap();

        conn.execute(
            "UPDATE codex_entries
             SET type = 'character', name = 'New', summary = 'new sum', version = 2
             WHERE id = ?1",
            params![entry_id],
        )
        .unwrap();
        conn.execute(
            "DELETE FROM authorship_spans WHERE codex_entry_id = ?1 AND model = ?2",
            params![entry_id, LANE_SUMMARY_MODEL],
        )
        .unwrap();
        insert_span(&conn, entry_id, 0, 7, Some(LANE_SUMMARY_MODEL));

        let after_base = conn
            .query_row(
                "SELECT json_object(
                    'id', id, 'projectId', project_id, 'type', type, 'name', name,
                    'summary', summary, 'content', content, 'aliases', aliases,
                    'parentId', parent_id, 'version', version
                 ) FROM codex_entries WHERE id = ?1",
                params![entry_id],
                |row| row.get::<_, String>(0),
            )
            .unwrap();
        let after_json = codex_update_after_snapshot(&conn, entry_id, &after_base, true).unwrap();

        insert_undo_journal_in_tx(
            &conn,
            UndoJournalInsert {
                id: "j1",
                project_id: "p1",
                surface: "test",
                entity_kind: "codex_entry",
                entity_id: entry_id,
                op_kind: "update",
                before_json: Some(&before_json),
                after_json: Some(&after_json),
                base_version: 1,
                result_version: 2,
                change_event_uid: None,
            },
        )
        .unwrap();

        revert_undo_journal_in_tx(&conn, "p1", "j1", None).unwrap();

        let (entry_type, name, version): (String, String, i64) = conn
            .query_row(
                "SELECT type, name, version FROM codex_entries WHERE id = ?1",
                params![entry_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(entry_type, "lore");
        assert_eq!(name, "Old");
        assert_eq!(version, 3, "undo must allocate a fresh OCC token");

        let spans = load_codex_authorship_spans(&conn, entry_id).unwrap();
        assert_eq!(spans.len(), 2);
        assert!(spans.iter().any(|s| s.model.is_none()));
        assert!(spans
            .iter()
            .any(|s| s.model.as_deref() == Some(LANE_SUMMARY_MODEL) && s.to_pos == 8));

        apply_undo_journal_in_tx(&conn, "p1", "j1", None).unwrap();
        let (entry_type, name, version): (String, String, i64) = conn
            .query_row(
                "SELECT type, name, version FROM codex_entries WHERE id = ?1",
                params![entry_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(entry_type, "character");
        assert_eq!(name, "New");
        assert_eq!(version, 4, "redo must allocate another fresh OCC token");
        let spans = load_codex_authorship_spans(&conn, entry_id).unwrap();
        assert_eq!(spans.len(), 2);
        assert!(spans
            .iter()
            .any(|s| s.model.as_deref() == Some(LANE_SUMMARY_MODEL) && s.to_pos == 7));
    }

    #[test]
    fn snippet_create_undo_redo_preserves_entity_id() {
        let conn = setup_conn();
        let snippet_id = "s1";
        let after_base = json!({
            "id": snippet_id,
            "projectId": "p1",
            "title": "Title",
            "content": "{}",
            "sceneId": null,
            "contentSource": "ai",
            "version": 1,
        })
        .to_string();

        conn.execute(
            "INSERT INTO snippets
             (id, project_id, title, content, content_source, version)
             VALUES (?1, 'p1', 'Title', '{}', 'ai', 1)",
            params![snippet_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO authorship_spans
             (id, snippet_id, from_pos, to_pos, source, model)
             VALUES ('span1', ?1, 0, 3, 'ai', '__lane_content__')",
            params![snippet_id],
        )
        .unwrap();

        let after_json = snippet_create_after_snapshot(&conn, snippet_id, &after_base).unwrap();
        insert_undo_journal_in_tx(
            &conn,
            UndoJournalInsert {
                id: "j2",
                project_id: "p1",
                surface: "test",
                entity_kind: "snippet",
                entity_id: snippet_id,
                op_kind: "create",
                before_json: None,
                after_json: Some(&after_json),
                base_version: 0,
                result_version: 1,
                change_event_uid: None,
            },
        )
        .unwrap();

        revert_undo_journal_in_tx(&conn, "p1", "j2", None).unwrap();
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM snippets WHERE id = ?1",
                params![snippet_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 0);

        apply_undo_journal_in_tx(&conn, "p1", "j2", None).unwrap();
        let title: String = conn
            .query_row(
                "SELECT title FROM snippets WHERE id = ?1",
                params![snippet_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(title, "Title");
        let span_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM authorship_spans WHERE snippet_id = ?1",
                params![snippet_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(span_count, 1);
    }

    fn foreshadow_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE foreshadows (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                title TEXT NOT NULL,
                intent TEXT,
                notes TEXT,
                payoff_scene_id TEXT,
                payoff_from_pos INTEGER,
                payoff_to_pos INTEGER,
                payoff_confirmed INTEGER NOT NULL DEFAULT 0,
                abandoned INTEGER NOT NULL DEFAULT 0,
                secret INTEGER NOT NULL DEFAULT 1,
                load_bearing TEXT,
                mechanism TEXT,
                version INTEGER NOT NULL DEFAULT 0,
                codex_link_dirty_at INTEGER,
                created_at INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL DEFAULT 0
            );",
        )
        .unwrap();
        conn
    }

    fn foreshadow_secret(conn: &Connection, id: &str) -> i64 {
        conn.query_row(
            "SELECT secret FROM foreshadows WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .unwrap()
    }

    #[test]
    fn foreshadow_journal_restore_defaults_missing_secret_to_visible() {
        // A snapshot without a "secret" key is a pre-retirement value: the
        // retired flag must not turn it back on.
        for (versioned, secret_key) in [
            (true, None),
            (false, None),
            (true, Some(1)),
            (false, Some(1)),
            (true, Some(0)),
            (false, Some(0)),
        ] {
            let expected = secret_key.unwrap_or(0);
            let mut snap = json!({
                "id": "f-insert",
                "projectId": "p1",
                "title": "Planted",
                "createdAt": 10,
                "updatedAt": 20,
            });
            let mut update_snap = json!({ "title": "Restored" });
            if versioned {
                snap["version"] = json!(3);
                update_snap["version"] = json!(3);
            }
            if let Some(value) = secret_key {
                snap["secret"] = json!(value);
                update_snap["secret"] = json!(value);
            }

            // INSERT side (a deleted foreshadow is restored).
            let conn = foreshadow_conn();
            insert_foreshadow_from_snap(&conn, &snap, versioned.then_some(4)).unwrap();
            assert_eq!(
                foreshadow_secret(&conn, "f-insert"),
                expected,
                "insert versioned={versioned} secret={secret_key:?}"
            );

            // UPDATE side (an edited foreshadow is rolled back). The existing
            // row is stored as secret = 1 so that a wrong default is visible.
            conn.execute(
                "INSERT INTO foreshadows (id, project_id, title, secret, version, updated_at)
                 VALUES ('f-update', 'p1', 'Edited', 1, 4, 30)",
                [],
            )
            .unwrap();
            let token = if versioned { 4 } else { 30 };
            restore_foreshadow_fields(&conn, &update_snap, "f-update", "p1", 31, token).unwrap();
            assert_eq!(
                foreshadow_secret(&conn, "f-update"),
                expected,
                "update versioned={versioned} secret={secret_key:?}"
            );
        }
    }
}
