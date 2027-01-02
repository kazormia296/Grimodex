use std::collections::{btree_map::Entry, BTreeMap};

use super::*;
mod map;
mod pending;
mod references;
use pending::Resolution;
use crate::agent_writes::{
    insert_restored_codex_detail, insert_restored_codex_relation, restore_event_participant_in_tx,
    restore_event_reveal_in_tx, restored_cascade_event,
};
use crate::canonical_feed_snapshots::{
    canonical_codex_detail_snapshot, canonical_codex_relation_snapshot,
};
use crate::codex_relation_keys::build_codex_relation_semantic_key;

// 元の番号と同じ作品・種類の写しをたどる。循環した対応も UNION で一度だけ読む。
const RESTORED_IDS: &str = "WITH RECURSIVE copies(id) AS (
    VALUES(?3) UNION
    SELECT m.new_id FROM trash_restored_ids m JOIN copies c ON c.id=m.original_id
    WHERE m.project_id=?1 AND m.kind=?2
)";

const MISSING: &str = "missing";
const MISMATCH: &str = "mismatch";
const OCCUPIED: &str = "occupied";
const UNREADABLE: &str = "unreadable";
const WITHHELD: &str = "withheld";
const NOT_RESTORED: &str = "notRestored";
const NOT_SAVED: &str = "notSaved";

/// 出来事ごとに、戻す開示の欄（控えの種類の名前と写しの欄の名前）をまとめる。版は 1 回だけ進める。
type Reveals = BTreeMap<String, Vec<(&'static str, &'static str)>>;

struct Owner<'a> {
    conn: &'a Connection,
    project: &'a str,
    kind: &'a str,
    original: &'a str,
    id: &'a str,
    /// 削除の後の履歴を見分ける目印。無い控えでは、削除の後を見分けて埋めない。
    journal_mark: Option<Option<&'a str>>,
    /// 今扱う控え。同じ場面を消し直すと控えが複数残るので、番号で区別する。
    receipt: Option<&'a str>,
}

fn key<'a>(row: &'a Value, name: &str) -> Option<&'a str> {
    row[name].as_str().filter(|s| !s.trim().is_empty())
}

fn writer_row(row: &Value) -> Value {
    let mut result = serde_json::Map::new();
    for (column, value) in row.as_object().into_iter().flatten() {
        let mut parts = column.split('_');
        let mut field = parts.next().unwrap_or_default().to_owned();
        for part in parts {
            let mut chars = part.chars();
            if let Some(first) = chars.next() {
                field.push(first.to_ascii_uppercase());
            }
            field.push_str(chars.as_str());
        }
        result.insert(field, value.clone());
    }
    Value::Object(result)
}

fn optional_text(row: &Value, name: &str) -> bool {
    row.get(name).is_some_and(|v| v.is_null() || v.is_string())
}

fn shape(row: &Value, n: usize) -> bool {
    row.as_object().is_some_and(|r| r.len() == n)
}

pub(super) enum Mode {
    Undo {
        after: Option<i64>,
        recreated_scene: bool,
    },
    Copy {
        withhold_sessions: bool,
    },
}

pub(super) fn write(
    conn: &Connection,
    project: &str,
    kind: &str,
    original: &str,
    id: &str,
    (receipt, raw): (&str, &str),
    mode: Mode,
) -> anyhow::Result<Outcome> {
    let mut outcome = Outcome::default();
    let Ok(mut snapshot) = serde_json::from_str::<Snapshot>(raw) else {
        outcome.skip("unknown", UNREADABLE, 1);
        return Ok(outcome);
    };
    let (after, recreated_scene, withhold_sessions) = match mode {
        Mode::Undo {
            after,
            recreated_scene,
        } => (after, recreated_scene, false),
        Mode::Copy { withhold_sessions } => (None, false, withhold_sessions),
    };
    if kind == "scene" {
        for name in SCENE_DIRECT {
            if id == original && !recreated_scene {
                snapshot.rows.remove(name);
                snapshot.mismatch.remove(name);
                snapshot.unreadable.remove(name);
            } else if let Some(count) = snapshot.unsaved.as_mut().and_then(|c| c.get_mut(name)) {
                // 予約件数のうち、控えに行も判定結果もない分だけを旧形式の未保存として扱う。
                let saved = snapshot.rows.get(name).map_or(0, Vec::len)
                    + snapshot.mismatch.get(name).copied().unwrap_or_default()
                    + snapshot.unreadable.get(name).copied().unwrap_or_default();
                *count = count.saturating_sub(saved);
                if recreated_scene && *count > 0 {
                    outcome.skip(name, NOT_SAVED, *count);
                }
            }
        }
    }
    let journal_mark = snapshot.journal_mark.take();
    let owner = Owner {
        conn,
        project,
        kind,
        original,
        id,
        journal_mark: snapshot
            .unsaved
            .is_some()
            .then_some(journal_mark.as_deref()),
        receipt: Some(receipt),
    };
    if kind == "codex-entry" && id == original {
        owner.undo_phase_values(&snapshot.phase_values, &mut outcome)?;
    }
    if id != original {
        for link in &snapshot.discarded {
            outcome.skip(&link.kind, &link.reason, link.count);
        }
        match &snapshot.unsaved {
            Some(unsaved) => {
                for (name, count) in unsaved {
                    if *count > 0 {
                        outcome.skip(name, NOT_SAVED, *count);
                    }
                }
            }
            None => outcome.unrecorded = true,
        }
    }
    for (name, count) in &snapshot.unreadable {
        if *count > 0 {
            outcome.skip(name, UNREADABLE, *count);
        }
    }
    for (name, count) in &snapshot.mismatch {
        if *count > 0 {
            outcome.skip(name, MISMATCH, *count);
        }
    }
    owner.restore_map(&mut snapshot, &mut outcome)?;
    owner.restore_versions(&mut snapshot, &mut outcome)?;
    let mut reveals = Reveals::new();
    // 回収と仕込みの両端を確定してから、その組を結ぶ。
    let mut groups = snapshot.rows.iter().collect::<Vec<_>>();
    groups.sort_by_key(|(name, _)| name.as_str() == "payoffSupport");
    for (name, rows) in groups {
        for (index, row) in rows.iter().enumerate() {
            // 作者が外した固定は、コンテキストの設定より先に理由にする。
            if owner.released(name, row, after)? {
                outcome.skip(name, NOT_RESTORED, 1);
                continue;
            }
            if withhold_sessions && matches!(name.as_str(), "spotlight" | "anchor") {
                outcome.skip(name, WITHHELD, 1);
                continue;
            }
            let reason = if id != original && owner.target(name, row).is_some() {
                owner.connect(name, row, index, &mut outcome)?
            } else {
                owner.insert(name, row, index, &mut reveals, &mut outcome)?
            };
            if let Some(reason) = reason {
                // 章の取り消しは場面を一つずつ戻す。組の行は両方の場面の控えにあり、後の場面が結ぶ。
                if reason == MISSING
                    && name == "payoffSupport"
                    && id == original
                    && owner.support_peer_awaits_undo(row)?
                {
                    continue;
                }
                outcome.skip(name, reason, 1);
            }
        }
    }
    for (event, fields) in &reveals {
        let keys = fields.iter().map(|(_, key)| *key).collect::<Vec<_>>();
        if !restore_event_reveal_in_tx(conn, project, event, &keys, id)? {
            for (name, _) in fields {
                outcome.skip(name, UNREADABLE, 1);
            }
        } else {
            outcome.wrote_links = true;
            owner.carry(event, &history::Restored::EventReferences(&keys))?;
        }
    }
    if kind != "scene"
        && snapshot
            .rows
            .get("tag")
            .is_some_and(|rows| !rows.is_empty())
    {
        owner.rebuild_tags()?;
    }
    outcome.append_changes(conn, project)?;
    Ok(outcome)
}

impl Outcome {
    // 通常の復元と保留の再開のどちらも、番号を解決してから最初の書込みの前に一度だけ控える。
    fn collect_before(&mut self, owner: &Owner<'_>, row: &Value) -> anyhow::Result<Skip> {
        for field in ["event_id", "foreshadow_id"] {
            let peer = match (owner.kind, field) {
                ("foreshadow", "foreshadow_id") => owner.id,
                ("foreshadow", _) => continue,
                _ => match key(row, field) {
                    Some(peer) => peer,
                    None => continue,
                },
            };
            let before = match self.before.entry((field, peer.to_owned())) {
                Entry::Occupied(entry) => entry.into_mut(),
                Entry::Vacant(entry) => {
                    let one = [peer];
                    let (events, foreshadows): (&[&str], &[&str]) = if field == "event_id" {
                        (&one, &[])
                    } else {
                        (&[], &one)
                    };
                    let cascade = crate::reference_cascade_feed::collect_for_link_restore(
                        owner.conn, owner.project, events, foreshadows,
                    );
                    entry.insert(match cascade {
                        Ok(before) if !unversioned(owner.conn, field, peer)? => Some(before),
                        Ok(_) => None,
                        Err(error) if unreadable_data(&error) => None,
                        Err(error) => return Err(error),
                    })
                }
            };
            if before.is_none() {
                return Ok(Some(UNREADABLE));
            }
        }
        Ok(None)
    }

    fn append_changes(&mut self, conn: &Connection, project: &str) -> anyhow::Result<()> {
        for cascade in std::mem::take(&mut self.before).into_values().flatten() {
            self.events.extend(cascade.update_events(conn, project)?);
        }
        Ok(())
    }
}

fn unversioned(conn: &Connection, field: &str, peer: &str) -> rusqlite::Result<bool> {
    let table = if field == "event_id" {
        "events"
    } else {
        "foreshadows"
    };
    let found = conn
        .query_row(
            &format!("SELECT typeof(version)<>'integer' FROM {table} WHERE id=?1"),
            [peer],
            |r| r.get(0),
        )
        .optional()?;
    Ok(found.unwrap_or(false))
}

/// 相手の行の値や形を読めない失敗。SQL の実行そのものの失敗は含めない。
fn unreadable_data(error: &anyhow::Error) -> bool {
    use rusqlite::Error as Sql;
    match error.chain().find_map(|cause| cause.downcast_ref::<Sql>()) {
        None => true,
        Some(
            Sql::FromSqlConversionFailure(..)
            | Sql::InvalidColumnType(..)
            | Sql::IntegralValueOutOfRange(..)
            | Sql::Utf8Error(..),
        ) => true,
        // json_object は BLOB の値を SQL のエラーで返す。
        Some(Sql::SqliteFailure(_, Some(message))) => {
            message.contains("JSON cannot hold BLOB") || message.contains("malformed JSON")
        }
        Some(_) => false,
    }
}

type Skip = Option<&'static str>;

impl Owner<'_> {
    fn restore_versions(&self, snapshot: &mut Snapshot, outcome: &mut Outcome) -> anyhow::Result<()> {
        let rows = snapshot.rows.remove("versions").unwrap_or_default();
        let mut limited = snapshot.versions_over_limit.unwrap_or_default();
        let total = limited.saturating_add(rows.len()).saturating_add(
            snapshot.unreadable.get("versions").copied().unwrap_or_default(),
        );
        let mut remaining = VERSION_BYTES;
        let mut restored = 0;
        for (index, row) in rows.iter().enumerate() {
            let (
                Some(old),
                Some(entity @ ("scene" | "note")),
                Some(number),
                Some(content),
                Some(kind @ ("auto" | "manual")),
                Some(created),
            ) = (
                key(row, "id"),
                key(row, "entity_type"),
                row["version_number"].as_i64(),
                row["content"].as_str(),
                key(row, "snapshot_type"),
                row["created_at"].as_str(),
            ) else {
                outcome.skip("versions", UNREADABLE, 1);
                continue;
            };
            if row["entity_id"] != self.original || self.kind != "scene" {
                outcome.skip("versions", MISMATCH, 1);
                continue;
            }
            if content.len() > remaining {
                limited = limited.saturating_add(rows.len() - index);
                break;
            }
            remaining -= content.len();
            let id = if self.id == self.original {
                old.to_owned()
            } else {
                uuid::Uuid::new_v4().to_string()
            };
            let changed = self.conn.execute(
                "INSERT INTO content_versions(id,entity_type,entity_id,content,version_number,snapshot_type,created_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7) ON CONFLICT DO NOTHING",
                params![id, entity, self.id, content, number, kind, created],
            )?;
            if changed == 0 {
                outcome.skip("versions", OCCUPIED, 1);
            }
            restored += changed;
        }
        outcome.wrote_links |= restored > 0;
        if limited > 0 {
            outcome.skipped.push(SkippedLink {
                kind: "versions".into(),
                reason: "limit".into(),
                count: limited,
                version_counts: Some(super::super::VersionCounts { total, restored }),
            });
        }
        Ok(())
    }

    /// 戻した参加と参照を、出来事の履歴の写しにも入れる。
    fn carry(&self, event: &str, restored: &history::Restored<'_>) -> anyhow::Result<()> {
        if self.id == self.original {
            return Ok(());
        }
        let table = match self.kind {
            "scene" => "tree_nodes",
            _ => "codex_entries",
        };
        let survives: bool = self.conn.query_row(
            &format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE id=?1 AND project_id=?2)"),
            [self.original, self.project],
            |r| r.get(0),
        )?;
        history::carry(
            self.conn,
            self.project,
            event,
            (self.original, self.id),
            self.journal_mark,
            survives,
            restored,
        )
    }

    /// 削除後に作者が付け替えた欄や、外した回収先・固定は、付け替え先が消えていても書かない。
    fn released(&self, name: &str, row: &Value, after: Option<i64>) -> anyhow::Result<bool> {
        if let Some(after) = after {
            let reference = match name {
                "reveal" => Some(("event", "event_id", "/revealSceneId")),
                "authorReveal" => Some(("event", "event_id", "/authorRevealSceneId")),
                "eventPrimary" => Some(("event", "event_id", "/primaryCodexId")),
                "eventLocation" => Some(("event", "event_id", "/locationCodexId")),
                "povCharacter" => Some(("scene", "scene_id", "/povCharacterId")),
                "location" => Some(("scene", "scene_id", "/locationId")),
                "phaseAnchor" => Some(("codex_phase", "phase_id", "/anchorNodeId")),
                "snippetScene" => Some(("snippet", "snippet_id", "/sceneId")),
                "plotStart" => Some(("plot_thread", "thread_id", "/startNodeId")),
                "plotEnd" => Some(("plot_thread", "thread_id", "/endNodeId")),
                _ => None,
            };
            if let Some((kind, field, path)) = reference {
                if let Some(target) = key(row, field) {
                    return Ok(history::reassigned(
                        self.conn, self.project, after, kind, target, path,
                    )?);
                }
            }
        }
        if self.kind == "scene"
            && (name == "payoffScene" || (name == "payoffs" && row["is_primary"] == 1))
        {
            let Some(id) = key(row, "foreshadow_id") else {
                return Ok(false);
            };
            if let Some(receipt) = self.receipt {
                let scene = (self.original, receipt);
                if history::payoff_moved_away(self.conn, self.project, scene, id)? {
                    return Ok(true);
                }
            }
            if let Some(mark) = self.journal_mark {
                return Ok(history::payoff_released(self.conn, self.project, id, mark)?);
            }
        }
        let (table, prefix) = match self.kind {
            "codex-entry" => ("codex_entries", "codex"),
            "snippet" => ("snippets", "snippet"),
            _ => return Ok(false),
        };
        if self.id == self.original {
            return Ok(false);
        }
        let (held, peer) = match name {
            "spotlight" => {
                let column = if prefix == "snippet" {
                    "snippet_id"
                } else {
                    "codex_entry_id"
                };
                (
                    format!("chat_session_pinned_codex WHERE session_id=?3 AND {column}=?1"),
                    key(row, "session_id"),
                )
            }
            "anchor" => (
                format!("chat_sessions WHERE id=?3 AND {prefix}_anchor_id=?1"),
                key(row, "session_id"),
            ),
            "scenePin" => (
                "scene_codex_pins WHERE scene_id=?3 AND entry_id=?1".to_owned(),
                key(row, "scene_id"),
            ),
            "quickPin" => (
                "codex_quick_pins WHERE entry_id=?1 AND ?3 IS NOT NULL".to_owned(),
                Some(self.original),
            ),
            _ => return Ok(false),
        };
        let Some(peer) = peer else {
            return Ok(false);
        };
        let sql = format!(
            "SELECT EXISTS(SELECT 1 FROM {table} WHERE id=?1 AND project_id=?2)
                AND NOT EXISTS(SELECT 1 FROM {held})"
        );
        Ok(self
            .conn
            .query_row(&sql, [self.original, self.project, peer], |r| r.get(0))?)
    }

    fn undo_phase_values(&self, values: &Value, outcome: &mut Outcome) -> anyhow::Result<()> {
        let Some(phases) = values.as_object() else {
            if !values.is_null() {
                outcome.skip("detail", UNREADABLE, 1);
            }
            return Ok(());
        };
        for (phase, details) in phases {
            let Some(details) = details.as_object() else {
                outcome.skip("detail", UNREADABLE, 1);
                continue;
            };
            for (definition, row) in details {
                if let Some(reason) = crate::trash_bin::phases::restore_value_in_tx(
                    self.conn,
                    self.project,
                    self.id,
                    phase,
                    definition,
                    row.get("value"),
                    Some(row),
                )? {
                    outcome.skip("detail", reason, 1);
                }
            }
        }
        Ok(())
    }

    fn peer(&self, table: &str, id: &str) -> anyhow::Result<Skip> {
        let check_type = table == "codex_detail_definitions" && self.id != self.original;
        let check = match table {
            "tree_nodes" => "project_id=?2 AND node_type='scene'",
            _ if check_type => "project_id=?2 AND type_slug=(SELECT type FROM codex_entries WHERE id=?3 AND project_id=?2)",
            _ => "project_id=?2",
        };
        let sql = format!("SELECT {check} FROM {table} WHERE id=?1");
        let matches = if check_type {
            self.conn
                .query_row(&sql, [id, self.project, self.id], |r| r.get::<_, bool>(0))
                .optional()?
        } else {
            self.conn
                .query_row(&sql, [id, self.project], |r| r.get::<_, bool>(0))
                .optional()?
        };
        Ok(match matches {
            None => Some(MISSING),
            Some(false) => Some(MISMATCH),
            Some(true) => None,
        })
    }

    fn codex_peer(&self, other: &str) -> anyhow::Result<Result<String, &'static str>> {
        Ok(match self.peer("codex_entries", other)? {
            None => Ok(other.to_owned()),
            Some(MISSING) => restored_codex_peer(self.conn, self.project, other)?.ok_or(MISSING),
            Some(reason) => Err(reason),
        })
    }

    fn edge(
        &self,
        row: &Value,
        left: &str,
        right: &str,
    ) -> anyhow::Result<Result<(String, String), &'static str>> {
        let (Some(a), Some(b)) = (key(row, left), key(row, right)) else {
            return Ok(Err(UNREADABLE));
        };
        if a == b || (a != self.original && b != self.original) {
            return Ok(Err(MISMATCH));
        }
        let other = if a == self.original { b } else { a };
        let resolved = match self.codex_peer(other)? {
            Ok(id) => id,
            Err(reason) => return Ok(Err(reason)),
        };
        if resolved == self.id {
            return Ok(Err(MISMATCH));
        }
        Ok(Ok(if a == self.original {
            (self.id.to_owned(), resolved)
        } else {
            (resolved, self.id.to_owned())
        }))
    }

    fn insert(
        &self,
        name: &str,
        row: &Value,
        index: usize,
        reveals: &mut Reveals,
        outcome: &mut Outcome,
    ) -> anyhow::Result<Skip> {
        let conn = self.conn;
        let id = self.id;
        let project = self.project;
        let undo = id == self.original;
        let snippet = self.kind == "snippet";
        let codex = self.kind == "codex-entry";
        if let Some(reason) = outcome.collect_before(self, row)? {
            return Ok(Some(reason));
        }
        let invalid = Ok(Some(UNREADABLE));
        let changed = match name {
            "childEntry" | "povCharacter" | "location" | "phaseAnchor" | "snippetScene"
                if self.target(name, row).is_some() =>
            {
                return self.reference(name, row, outcome);
            }
            "planPosition" if self.kind == "scene" => {
                let (Some(plan), Some(thread), Some(version)) = (
                    key(row, "plan_id"),
                    key(row, "thread_id"),
                    row["version"].as_i64(),
                ) else {
                    return invalid;
                };
                if !shape(row, 4) || row["after_node_id"] != self.original {
                    return invalid;
                }
                if let Some(reason) = self.peer("plot_threads", thread)? {
                    return Ok(Some(reason));
                }
                match crate::plot_threads::plans::restore_plan_position_in_tx(
                    conn, project, thread, plan, id, version,
                )? {
                    // 削除後に作者が編集・移動・削除した予定は知らせに含めない。
                    Some(NOT_RESTORED) => return Ok(None),
                    Some(reason) => return Ok(Some(reason)),
                    None => 1,
                }
            }
            "plot" | "plotBranch" | "plotStart" | "plotEnd" if self.kind == "scene" => {
                let (column, threads): (_, &[&str]) = match name {
                    "plot" => ("node_id", &["thread_id"]),
                    "plotBranch" => ("at_node_id", &["from_thread_id", "to_thread_id"]),
                    "plotStart" => ("start_node_id", &["thread_id"]),
                    _ => ("end_node_id", &["thread_id"]),
                };
                if row[column] != self.original {
                    return invalid;
                }
                for field in threads {
                    let Some(thread) = key(row, field) else {
                        return invalid;
                    };
                    if let Some(reason) = self.peer("plot_threads", thread)? {
                        return Ok(Some(reason));
                    }
                }
                return crate::plot_threads::restore_scene_link_in_tx(
                    conn,
                    project,
                    id,
                    name,
                    writer_row(row),
                    &mut outcome.events,
                );
            }
            "payoffScene" => {
                let (Some(root), Some(target), Ok(range)) = (
                    key(row, "foreshadow_id"),
                    key(row, "payoff_scene_id"),
                    PayoffRange::deserialize(row),
                ) else {
                    return invalid;
                };
                let (foreshadow, scene) = match self.kind {
                    "scene" if target == self.original => (root, id),
                    "foreshadow" if root == self.original => {
                        // 保留を待つ間に、復元した伏線から作者が外した場合。
                        if history::payoff_released(conn, project, id, None)? {
                            return Ok(Some(NOT_RESTORED));
                        }
                        (id, target)
                    }
                    _ => return invalid,
                };
                if let Some(reason) = self.peer("foreshadows", foreshadow)? {
                    return Ok(Some(reason));
                }
                let legacy = row.get("payoff_from_pos").is_none() && row.get("payoff_to_pos").is_none();
                let (from, to) = if legacy {
                    // 旧控えには番号しかなく、削除時の範囲が伏線側に残っていることがある。
                    let (_, from, to, _) = crate::foreshadow::parent_payoff_values(conn, foreshadow)?;
                    (from, to)
                } else {
                    (range.payoff_from_pos, range.payoff_to_pos)
                };
                if !crate::foreshadow::payoff_fits_document(conn, project, scene, from, to)? {
                    return Ok(Some(NOT_RESTORED));
                }
                crate::foreshadow::restore_payoff_scene_in_tx(
                    conn, project, foreshadow, scene, from, to,
                )?
            }
            "setups" | "payoffs" | "payoffSupport" if self.kind == "foreshadow" => {
                let Some(scene) = key(row, "sceneId") else {
                    return invalid;
                };
                if let Some(reason) = self.peer("tree_nodes", scene)? {
                    return Ok(Some(reason));
                }
                if name == "payoffs"
                    && row["isPrimary"] == 1
                    && history::payoff_released(conn, project, id, None)?
                {
                    return Ok(Some(NOT_RESTORED));
                }
                let mut child = row.clone();
                let now = Utc::now().timestamp_millis();
                child["foreshadowId"] = json!(id);
                child["createdAt"] = json!(now);
                child["updatedAt"] = json!(now);
                return crate::narrative_extraction::restore_foreshadow_scene_link(
                    conn, name, child, scene,
                );
            }
            "codexLink" if self.kind == "foreshadow" => {
                let Some(entry) = key(row, "codexEntryId") else {
                    return invalid;
                };
                if let Some(reason) = self.peer("codex_entries", entry)? {
                    return Ok(Some(reason));
                }
                // 項目の結びには固有の番号がないので、元の伏線と先に戻した写しを調べる。
                let occupied: bool = conn.query_row(
                    &format!("{RESTORED_IDS}
                        SELECT EXISTS(SELECT 1 FROM foreshadows f
                        WHERE f.project_id=?1 AND f.id IN copies AND (f.id=?3 OR EXISTS(
                            SELECT 1 FROM foreshadow_codex_links l
                            WHERE l.foreshadow_id=f.id AND l.codex_entry_id=?4)))"),
                    [project, "foreshadow", self.original, entry],
                    |r| r.get(0),
                )?;
                if occupied {
                    return Ok(Some(OCCUPIED));
                }
                usize::from(crate::foreshadow::restore_codex_link_in_tx(conn, id, entry)?)
            }
            "setups" | "payoffs" | "payoffSupport" if self.kind == "scene" => {
                let Some(foreshadow) = key(row, "foreshadow_id") else {
                    return invalid;
                };
                if let Some(reason) = self.peer("foreshadows", foreshadow)? {
                    return Ok(Some(reason));
                }
                if name != "payoffSupport" && row["scene_id"] != self.original {
                    return invalid;
                }
                return crate::narrative_extraction::restore_foreshadow_scene_link(
                    conn,
                    name,
                    writer_row(row),
                    id,
                );
            }
            "sceneEvent" if self.kind == "scene" && row["scene_id"] == self.original => {
                // 種類の無い古い控えは「未分類」で戻す。知らない値は拒む。
                let kind = match &row["kind"] {
                    serde_json::Value::Null => Some("unclassified"),
                    value => value
                        .as_str()
                        .filter(|k| matches!(*k, "draw" | "touch" | "unclassified")),
                };
                let (Some(event), Some(token), Some(kind)) =
                    (key(row, "event_id"), row["incarnation_token"].as_str(), kind)
                else {
                    return invalid;
                };
                if let Some(reason) = self.peer("events", event)? {
                    return Ok(Some(reason));
                }
                if conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM scene_events WHERE scene_id=?1 AND event_id=?2)",
                    [id, event],
                    |r| r.get(0),
                )? {
                    return Ok(Some(OCCUPIED));
                }
                crate::agent_writes::batch_insert_scene_event_incarnations(
                    conn,
                    event,
                    &BTreeMap::from([(id.into(), (token.into(), kind.into()))]),
                )?;
                1
            }
            "reveal" | "authorReveal" if self.kind == "scene" => {
                let Some(event) = key(row, "event_id").filter(|_| shape(row, 1)) else {
                    return invalid;
                };
                if let Some(reason) = self.peer("events", event)? {
                    return Ok(Some(reason));
                }
                let (name, column, key) = if name == "authorReveal" {
                    (
                        "authorReveal",
                        "author_reveal_scene_id",
                        "authorRevealSceneId",
                    )
                } else {
                    ("reveal", "reveal_scene_id", "revealSceneId")
                };
                let empty: bool = conn.query_row(
                    &format!("SELECT {column} IS NULL FROM events WHERE id=?1 AND project_id=?2"),
                    [event, project],
                    |r| r.get(0),
                )?;
                let queued = reveals
                    .get(event)
                    .is_some_and(|fields| fields.iter().any(|(_, k)| *k == key));
                if empty && !queued {
                    reveals
                        .entry(event.to_owned())
                        .or_default()
                        .push((name, key));
                    // 開示は出来事ごとにまとめて書くとき、印を付ける。
                    return Ok(None);
                } else {
                    0
                }
            }
            "eventPrimary" | "eventLocation" if codex => {
                let (column, field) = if name == "eventPrimary" {
                    ("primary_codex_id", "primaryCodexId")
                } else {
                    ("location_codex_id", "locationCodexId")
                };
                let Some(event) = key(row, "event_id").filter(|_| row[column] == self.original)
                else {
                    return invalid;
                };
                if let Some(reason) = self.peer("events", event)? {
                    return Ok(Some(reason));
                }
                let empty: bool = conn.query_row(
                    &format!("SELECT {column} IS NULL FROM events WHERE id=?1 AND project_id=?2"),
                    [event, project],
                    |r| r.get(0),
                )?;
                if !empty {
                    return Ok(Some(OCCUPIED));
                }
                if !crate::agent_writes::restore_event_reference_in_tx(
                    conn, project, event, field, id,
                )? {
                    return Ok(Some(UNREADABLE));
                }
                self.carry(event, &history::Restored::EventReferences(&[field]))?;
                1
            }
            "spotlight" | "anchor" if codex || snippet => {
                let Some(session) = key(row, "session_id") else {
                    return invalid;
                };
                if let Some(reason) = self.peer("chat_sessions", session)? {
                    return Ok(Some(reason));
                }
                if name == "spotlight" {
                    let (Some(children @ (0 | 1)), Some(source @ ("manual" | "chat_mention"))) =
                        (row["with_children"].as_i64(), row["pin_source"].as_str())
                    else {
                        return invalid;
                    };
                    if !shape(row, 3) {
                        return invalid;
                    }
                    let column = if snippet {
                        "snippet_id"
                    } else {
                        "codex_entry_id"
                    };
                    conn.execute(&format!("INSERT INTO chat_session_pinned_codex(id,session_id,{column},with_children,pin_source)
                        VALUES (?1,?2,?3,?4,?5) ON CONFLICT DO NOTHING"),
                        params![format!("restored-spotlight:{}:{id}:{index}",self.kind),session,id,children,source])?
                } else {
                    if !shape(row, 1) {
                        return invalid;
                    }
                    let column = if snippet {
                        "snippet_anchor_id"
                    } else {
                        "codex_anchor_id"
                    };
                    conn.execute(&format!("UPDATE chat_sessions SET {column}=?1 WHERE id=?2 AND project_id=?3
                         AND node_id IS NULL AND codex_anchor_id IS NULL AND snippet_anchor_id IS NULL"),[id,session,project])?
                }
            }
            "tag" if codex || snippet => {
                let (table, column) = if snippet {
                    ("snippet_entry_tags", "snippet_id")
                } else {
                    ("codex_entry_tags", "entry_id")
                };
                let Some(tag) = key(row, "tag_id").filter(|_| row[column] == self.original) else {
                    return invalid;
                };
                if let Some(reason) = self.peer("codex_tags", tag)? {
                    return Ok(Some(reason));
                }
                let inserted = conn.execute(&format!("INSERT INTO {table}({column},tag_id) VALUES (?1,?2) ON CONFLICT DO NOTHING"),[id,tag])?;
                if undo && codex {
                    return Ok(None);
                }
                inserted
            }
            "label" if self.kind == "scene" && row["node_id"] == self.original => {
                let Some(label) = key(row, "label_id") else {
                    return invalid;
                };
                if row["id"] != label || row["project_id"] != project {
                    return invalid;
                }
                if let Some(reason) = self.peer("labels", label)? {
                    return Ok(Some(reason));
                }
                conn.execute(
                    "INSERT INTO tree_node_labels(node_id,label_id) VALUES (?1,?2)
                     ON CONFLICT(node_id,label_id) DO NOTHING",
                    [id, label],
                )?
            }
            "scenePin" if codex || self.kind == "scene" => {
                let (Some(scene), Some(entry), Some(created)) = (
                    key(row, "scene_id"),
                    key(row, "entry_id"),
                    row["created_at"].as_str(),
                ) else {
                    return invalid;
                };
                let resolved;
                let (scene, entry) = if codex && entry == self.original {
                    if let Some(reason) = self.peer("tree_nodes", scene)? {
                        return Ok(Some(reason));
                    }
                    (scene, id)
                } else if !codex && scene == self.original {
                    resolved = match self.codex_peer(entry)? {
                        Ok(entry) => entry,
                        Err(reason) => return Ok(Some(reason)),
                    };
                    (id, resolved.as_str())
                } else {
                    return invalid;
                };
                let inserted = conn.execute(
                    "INSERT INTO scene_codex_pins(scene_id,entry_id,created_at)
                     VALUES (?1,?2,?3) ON CONFLICT(scene_id,entry_id) DO NOTHING",
                    [scene, entry, created],
                )?;
                if codex || inserted > 0 {
                    conn.execute(
                        "INSERT INTO scene_codex_mentions(scene_id,codex_entry_id,source,role)
                         VALUES (?1,?2,'relation','mentioned') ON CONFLICT DO NOTHING",
                        [scene, entry],
                    )?;
                }
                inserted
            }
            "quickPin" if codex && row["entry_id"] == self.original => {
                let Some(created) = row["created_at"].as_str() else {
                    return invalid;
                };
                conn.execute("INSERT INTO codex_quick_pins(entry_id,created_at) VALUES (?1,?2) ON CONFLICT DO NOTHING",[id,created])?
            }
            "participant" if codex && row["codex_entry_id"] == self.original => {
                let Some(event) = key(row, "event_id").filter(|_| optional_text(row, "role"))
                else {
                    return invalid;
                };
                if let Some(reason) = self.peer("events", event)? {
                    return Ok(Some(reason));
                }
                let linked: bool = conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM event_participants
                                    WHERE event_id=?1 AND codex_entry_id=?2)",
                    [event, id],
                    |r| r.get(0),
                )?;
                if !linked {
                    restore_event_participant_in_tx(
                        conn,
                        project,
                        event,
                        id,
                        row["role"].as_str(),
                    )?;
                    self.carry(event, &history::Restored::Participant(row["role"].as_str()))?;
                }
                usize::from(!linked)
            }
            "foreshadow" if codex && row["codex_entry_id"] == self.original => {
                let Some(foreshadow) = key(row, "foreshadow_id") else {
                    return invalid;
                };
                if let Some(reason) = self.peer("foreshadows", foreshadow)? {
                    return Ok(Some(reason));
                }
                usize::from(crate::foreshadow::restore_codex_link_in_tx(
                    conn, foreshadow, id,
                )?)
            }
            "dismissed" if codex => {
                let (a, b) = match self.edge(row, "entry_id", "dismissed_id")? {
                    Ok(pair) => pair,
                    Err(reason) => return Ok(Some(reason)),
                };
                conn.execute("INSERT INTO codex_dismissed_relations(entry_id,dismissed_id) VALUES (?1,?2) ON CONFLICT DO NOTHING",[a,b])?
            }
            "detail" if codex && row["entry_id"] == self.original => {
                let (Some(old), Some(def), Some(version), Some(created), Some(updated)) = (
                    key(row, "id"),
                    key(row, "definition_id"),
                    row["version"].as_i64(),
                    row["created_at"].as_str(),
                    row["updated_at"].as_str(),
                ) else {
                    return invalid;
                };
                if !optional_text(row, "value") {
                    return invalid;
                }
                if let Some(reason) = self.peer("codex_detail_definitions", def)? {
                    return Ok(Some(reason));
                }
                let value_id = if undo {
                    old.to_owned()
                } else {
                    format!("restored-detail:{id}:{index}")
                };
                let inserted = usize::from(insert_restored_codex_detail(
                    conn,
                    id,
                    &json!({
                        "id": value_id,
                        "definitionId": def,
                        "value": row["value"],
                        "version": version,
                        "createdAt": created,
                        "updatedAt": updated,
                    }),
                )?);
                if inserted > 0 {
                    let after = canonical_codex_detail_snapshot(conn, project, id, def)?;
                    outcome.events.push(restored_cascade_event(
                        json!({"kind":"codex-detail-value","valueId":value_id}),
                        &after,
                        "metadata",
                        vec!["/".into()],
                    )?);
                } else if undo
                    && conn.query_row(
                        "SELECT EXISTS(SELECT 1 FROM codex_detail_values
                                    WHERE id=?1 AND entry_id=?2 AND definition_id=?3)",
                        [old, id, def],
                        |r| r.get::<_, bool>(0),
                    )?
                {
                    return Ok(None);
                }
                inserted
            }
            "relation" if codex && row["project_id"] == project => {
                let (a, b) = match self.edge(row, "from_codex_id", "to_codex_id")? {
                    Ok(pair) => pair,
                    Err(reason) => return Ok(Some(reason)),
                };
                let (
                    Some(old),
                    Some(relation),
                    Some(direction @ ("directed" | "symmetric")),
                    Some(version),
                    Some(created),
                    Some(updated),
                ) = (
                    key(row, "id"),
                    row["relation_type"].as_str(),
                    row["directionality"].as_str(),
                    row["version"].as_i64(),
                    row["created_at"].as_str(),
                    row["updated_at"].as_str(),
                )
                else {
                    return invalid;
                };
                if !["label", "inverse_label", "source_map_edge_id"]
                    .iter()
                    .all(|n| optional_text(row, n))
                    || !(row["depth_hint"].is_null() || row["depth_hint"].is_i64())
                {
                    return invalid;
                }
                if undo
                    && conn.query_row(
                        "SELECT EXISTS(SELECT 1 FROM codex_relations
                      WHERE id=?1 AND project_id=?2 AND from_codex_id=?3 AND to_codex_id=?4)",
                        params![old, project, a, b],
                        |r| r.get::<_, bool>(0),
                    )?
                {
                    return Ok(None);
                }
                let label = row["label"].as_str();
                let inverse = row["inverse_label"].as_str();
                let semantic = build_codex_relation_semantic_key(
                    project,
                    &a,
                    &b,
                    relation,
                    direction,
                    label.unwrap_or_default(),
                    inverse,
                );
                let relation_id = if undo {
                    old.to_owned()
                } else {
                    format!("restored-relation:{id}:{index}")
                };
                let duplicated: bool = conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM codex_relations
                                    WHERE project_id=?1 AND semantic_key=?2)",
                    [project, &semantic],
                    |r| r.get(0),
                )?;
                let inserted = usize::from(
                    !duplicated
                        && insert_restored_codex_relation(
                            conn,
                            project,
                            id,
                            &json!({
                                "id": relation_id,
                                "fromCodexId": a,
                                "toCodexId": b,
                                "relationType": relation,
                                "label": label,
                                "directionality": direction,
                                "inverseLabel": inverse,
                                "semanticKey": semantic,
                                "version": version,
                                "depthHint": row["depth_hint"],
                                "category": row["category"],
                                "categorySource": row["category_source"],
                                "sourceMapEdgeId": row["source_map_edge_id"],
                                "createdAt": created,
                                "updatedAt": updated,
                            }),
                        )?,
                );
                if inserted > 0 {
                    let after = canonical_codex_relation_snapshot(conn, project, &relation_id)?;
                    outcome.events.push(restored_cascade_event(
                        json!({"kind":"codex-relation","relationId":relation_id}),
                        &after,
                        "association",
                        vec!["/".into()],
                    )?);
                }
                inserted
            }
            _ => return invalid,
        };
        // 写しを先に戻した際の通知用の印は、従来と同じ種類だけに付ける。
        if !(matches!(name, "sceneEvent" | "eventPrimary" | "eventLocation")
            || (self.kind == "scene" && SCENE_DIRECT.contains(&name)))
        {
            outcome.wrote_links |= changed > 0;
        }
        Ok((changed == 0).then_some(OCCUPIED))
    }

    fn rebuild_tags(&self) -> anyhow::Result<()> {
        let (owner, links, column) = if self.kind == "snippet" {
            ("snippets", "snippet_entry_tags", "snippet_id")
        } else {
            ("codex_entries", "codex_entry_tags", "entry_id")
        };
        self.conn.execute(
            &format!(
                "UPDATE {owner} SET tags_cache=(
             SELECT json_group_array(json_object('name', name, 'color', color)) FROM (
                 SELECT t.name,t.color FROM {links} l JOIN codex_tags t ON t.id=l.tag_id
                  WHERE l.{column}=?1 AND t.project_id=?2 ORDER BY t.name,t.id))
             WHERE id=?1 AND project_id=?2"
            ),
            [self.id, self.project],
        )?;
        Ok(())
    }
}

/// 本体の写しが持つ参照にも、控えと同じ相手の対応表と保留を使う。
pub(in crate::trash_bin) fn finish(
    conn: &Connection,
    project: &str,
    kind: &str,
    payload: &Value,
    restored: &mut super::super::RestoredStructure,
    outcome: &mut Outcome,
    deleted_foreshadow: Option<unsaved::DeletedForeshadow>,
) -> anyhow::Result<()> {
    let Some(original) = key(payload, "originalId") else {
        return Ok(());
    };
    let owner = Owner {
        conn,
        project,
        kind,
        original,
        id: &restored.new_id,
        journal_mark: None,
        receipt: None,
    };
    let mut fields = Vec::new();
    match kind {
        "scene" => {
            fields.push((
                "povCharacter",
                "povCharacter",
                json!({"scene_id":original,"pov_character_id":payload["povCharacterId"]}),
            ));
            fields.push((
                "location",
                "location",
                json!({"scene_id":original,"location_id":payload["metadata"]["locationId"]}),
            ));
        }
        "codex-entry" => {
            fields.push((
                "parent",
                "childEntry",
                json!({"entry_id":original,"parent_id":payload["parentId"]}),
            ));
            for phase in payload["phases"].as_array().into_iter().flatten() {
                if key(phase, "id").is_some() && key(phase, "anchorNodeId").is_some() {
                    fields.push(("phaseAnchor", "phaseAnchor", json!({"entry_id":original,"phase_id":phase["id"],"anchor_node_id":phase["anchorNodeId"]})));
                }
            }
        }
        "foreshadow" => fields.push((
            "payoffScene",
            "payoffScene",
            json!({"foreshadow_id":original,"payoff_scene_id":payload["payoffSceneRef"],
                "payoff_from_pos":payload["payoffFromPos"],"payoff_to_pos":payload["payoffToPos"]}),
        )),
        "snippet" => fields.push((
            "scene",
            "snippetScene",
            json!({"snippet_id":original,"scene_id":payload["sceneId"]}),
        )),
        _ => (),
    }
    for (broken, name, row) in fields {
        let Some(pos) = restored.broken_links.iter().position(|s| s == broken) else {
            continue;
        };
        let Some((peer_kind, field)) = owner.target(name, &row) else {
            continue;
        };
        let Some(peer) = key(&row, field) else {
            continue;
        };
        if name != "payoffScene"
            && matches!(owner.resolve(peer_kind, peer)?, Resolution::Skip(MISSING))
        {
            continue;
        }
        if name == "phaseAnchor" && owner.peer("tree_nodes", peer)?.is_none() {
            continue;
        }
        restored.broken_links.remove(pos);
        if let Some(reason) = owner.connect(name, &row, 0, outcome)? {
            outcome.skip(name, reason, 1);
        }
    }
    if let Some(before) = deleted_foreshadow {
        owner.restore_children(before, outcome)?;
    }
    pending::resume(&owner, outcome)?;
    outcome.append_changes(conn, project)
}
