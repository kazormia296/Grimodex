//! 削除ごとの控えを、ゴミ箱の記録または対応する履歴の操作からだけ参照する。

use std::collections::BTreeMap;

use chrono::Utc;
use rusqlite::{params, types::ValueRef, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{NarrativeChangeEventInput, SkippedLink};

mod apply;
mod history;
mod unsaved;

pub(crate) use unsaved::foreshadow_unsaved;

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    rows: BTreeMap<String, Vec<Value>>,
    unreadable: BTreeMap<String, usize>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    mismatch: BTreeMap<String, usize>,
    /// 控えない紐づけの種類ごとの件数。この欄の無い控えは、件数を持たない。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    unsaved: Option<BTreeMap<String, usize>>,
    /// 控えを作った時の最後の履歴。これより後の履歴は、削除の後の編集。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    journal_mark: Option<String>,
}

#[derive(Default)]
pub(crate) struct Outcome {
    pub events: Vec<NarrativeChangeEventInput>,
    pub skipped: Vec<SkippedLink>,
    pub expired: bool,
    /// 控えない紐づけの件数を持たない控え。
    pub unrecorded: bool,
}

impl Outcome {
    fn skip(&mut self, kind: &str, reason: &str, count: usize) {
        if let Some(row) = self
            .skipped
            .iter_mut()
            .find(|r| r.kind == kind && r.reason == reason)
        {
            row.count = row.count.saturating_add(count);
        } else {
            self.skipped.push(SkippedLink {
                kind: kind.into(),
                reason: reason.into(),
                count,
            });
        }
    }
}

pub(crate) fn read_row(row: &rusqlite::Row<'_>) -> Option<Value> {
    let mut object = serde_json::Map::new();
    for (i, name) in row.as_ref().column_names().enumerate() {
        let value = match row.get_ref(i).ok()? {
            ValueRef::Null => Value::Null,
            ValueRef::Text(bytes) => Value::from(std::str::from_utf8(bytes).ok()?),
            ValueRef::Integer(n) => Value::from(n),
            ValueRef::Real(n) if n.is_finite() => Value::from(n),
            _ => return None,
        };
        object.insert(name.to_string(), value);
    }
    Some(Value::Object(object))
}

impl Snapshot {
    fn check_project(&mut self, conn: &Connection, project: &str) -> anyhow::Result<()> {
        for (name, rows) in &mut self.rows {
            let (table, column) = match name.as_str() {
                "participant" => ("events", "event_id"),
                "foreshadow" => ("foreshadows", "foreshadow_id"),
                "detail" => ("codex_detail_definitions", "definition_id"),
                "tag" => ("codex_tags", "tag_id"),
                "scenePin" => ("tree_nodes", "scene_id"),
                "relation" | "dismissed" => ("codex_entries", ""),
                _ => continue,
            };
            let mut stmt = conn.prepare(&format!(
                "SELECT 1 FROM {table} WHERE id=?1 AND project_id=?2"
            ))?;
            let mut local = Vec::with_capacity(rows.len());
            for row in rows.drain(..) {
                let mut belongs = |key: &str| stmt.exists(params![row[key].as_str(), project]);
                let matches = match name.as_str() {
                    "relation" => {
                        row["project_id"] == project
                            && belongs("from_codex_id")?
                            && belongs("to_codex_id")?
                    }
                    "dismissed" => belongs("entry_id")? && belongs("dismissed_id")?,
                    _ => belongs(column)?,
                };
                if matches {
                    local.push(row);
                } else {
                    *self.mismatch.entry(name.clone()).or_default() += 1;
                }
            }
            *rows = local;
        }
        Ok(())
    }

    fn collect(
        &mut self,
        conn: &Connection,
        kind: &str,
        sql: &str,
        args: impl rusqlite::Params,
    ) -> anyhow::Result<()> {
        let mut stmt = conn.prepare(sql)?;
        let mut rows = stmt.query(args)?;
        while let Some(row) = rows.next()? {
            if let Some(value) = read_row(row) {
                self.rows.entry(kind.into()).or_default().push(value);
            } else {
                *self.unreadable.entry(kind.into()).or_default() += 1;
            }
        }
        Ok(())
    }
}

pub(crate) fn capture(
    conn: &Connection,
    project: &str,
    kind: &str,
    original: &str,
    journal: &str,
) -> anyhow::Result<Value> {
    let mut snapshot = Snapshot::default();
    match kind {
        "codex-entry" => {
            for (name, query) in [
                (
                    "detail",
                    "SELECT * FROM codex_detail_values WHERE entry_id=?1",
                ),
                (
                    "relation",
                    "SELECT * FROM codex_relations WHERE from_codex_id=?1 OR to_codex_id=?1",
                ),
                ("tag", "SELECT * FROM codex_entry_tags WHERE entry_id=?1"),
                (
                    "scenePin",
                    "SELECT * FROM scene_codex_pins WHERE entry_id=?1",
                ),
                (
                    "quickPin",
                    "SELECT * FROM codex_quick_pins WHERE entry_id=?1",
                ),
                (
                    "dismissed",
                    "SELECT * FROM codex_dismissed_relations WHERE entry_id=?1 OR dismissed_id=?1",
                ),
                (
                    "participant",
                    "SELECT * FROM event_participants WHERE codex_entry_id=?1",
                ),
                (
                    "foreshadow",
                    "SELECT * FROM foreshadow_codex_links WHERE codex_entry_id=?1",
                ),
            ] {
                snapshot.collect(conn, name, query, [original])?;
            }
        }
        "snippet" => snapshot.collect(
            conn,
            "tag",
            "SELECT * FROM snippet_entry_tags WHERE snippet_id=?1",
            [original],
        )?,
        "scene" => {
            snapshot.collect(
                conn,
                "reveal",
                "SELECT id AS event_id FROM events WHERE project_id=?1 AND reveal_scene_id=?2",
                [project, original],
            )?;
            snapshot.collect(
                conn,
                "authorReveal",
                "SELECT id AS event_id FROM events WHERE project_id=?1 AND author_reveal_scene_id=?2",
                [project, original],
            )?;
        }
        _ => anyhow::bail!("unsupported link snapshot kind"),
    }
    if kind != "scene" {
        let (target, anchor) = if kind == "snippet" {
            ("snippet_id", "snippet_anchor_id")
        } else {
            ("codex_entry_id", "codex_anchor_id")
        };
        snapshot.collect(
            conn,
            "spotlight",
            &format!(
                "SELECT p.session_id,p.with_children,p.pin_source FROM chat_session_pinned_codex p
             JOIN chat_sessions s ON s.id=p.session_id WHERE s.project_id=?1 AND p.{target}=?2"
            ),
            [project, original],
        )?;
        snapshot.collect(
            conn,
            "anchor",
            &format!(
                "SELECT id AS session_id FROM chat_sessions WHERE project_id=?1 AND {anchor}=?2"
            ),
            [project, original],
        )?;
    }
    snapshot.check_project(conn, project)?;
    snapshot.unsaved = Some(unsaved::count(conn, kind, original)?);
    snapshot.journal_mark = history::mark(conn, project)?;
    // 同じ履歴で再削除した後は、以前の控えをゴミ箱専用にする。
    conn.execute(
        "UPDATE trash_link_snapshots SET journal_id=NULL
          WHERE project_id=?1 AND kind=?2 AND original_id=?3 AND journal_id IS NOT NULL",
        [project, kind, original],
    )?;
    let receipt = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO trash_link_snapshots
        (receipt_id,project_id,kind,original_id,journal_id,rows_json,created_at)
        VALUES (?1,?2,?3,?4,?5,?6,?7)",
        params![
            receipt,
            project,
            kind,
            original,
            journal,
            serde_json::to_string(&snapshot)?,
            Utc::now().to_rfc3339()
        ],
    )?;
    Ok(
        json!({"receiptId":receipt, "count":snapshot.rows.values().map(Vec::len).sum::<usize>() + snapshot.mismatch.values().sum::<usize>(),
        "unreadable":snapshot.unreadable.values().sum::<usize>()}),
    )
}

pub(super) fn bind(
    conn: &Connection,
    project: &str,
    kind: &str,
    original: &str,
    item: &str,
    receipt: &str,
) -> anyhow::Result<()> {
    let bound = conn.execute(
        "UPDATE trash_link_snapshots SET item_id=?5
         WHERE receipt_id=?1 AND item_id IS NULL AND project_id=?2 AND kind=?3 AND original_id=?4
           AND journal_id IS NOT NULL AND julianday(created_at) >= julianday('now','-1 day')",
        params![receipt, project, kind, original, item],
    )?;
    if bound == 0 {
        // 長い休止を挟んだ保留は、本文だけを記録して期限の過ぎた控えを破棄する。
        let expired = conn.execute(
            "DELETE FROM trash_link_snapshots
              WHERE receipt_id=?1 AND item_id IS NULL AND project_id=?2 AND kind=?3 AND original_id=?4
                AND journal_id IS NOT NULL AND julianday(created_at) < julianday('now','-1 day')",
            [receipt, project, kind, original],
        )?;
        if expired == 0 {
            // 取り消しや掃除が控えを先に消した場合も、同じ作品・対象の削除応答と合えば記録する。
            let domain = match kind {
                "codex-entry" => "renderer_agent_codex_delete",
                "snippet" => "snippet_delete",
                "scene" => "tree_node_delete",
                _ => anyhow::bail!("unsupported link snapshot kind"),
            };
            let pruned: bool = conn.query_row(
                "SELECT NOT EXISTS(SELECT 1 FROM trash_link_snapshots WHERE receipt_id=?1)
                    AND EXISTS(SELECT 1 FROM idempotency_requests
                        WHERE project_id=?2 AND domain=?3
                          AND CASE WHEN domain='tree_node_delete' THEN EXISTS(
                              SELECT 1 FROM json_each(tombstone_json,'$.sceneLinkSnapshots')
                               WHERE value->>'receiptId'=?1 AND value->>'sceneId'=?4)
                          ELSE tombstone_json->>'$.linkSnapshot.receiptId'=?1
                            AND tombstone_json->>'entityId'=?4 END)",
                [receipt, project, domain, original],
                |r| r.get(0),
            )?;
            anyhow::ensure!(pruned, "Trash link receipt does not match this deletion");
        }
    }
    Ok(())
}

fn snapshot_json(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<String> {
    // 保存形式が違う場合も JSON の検査で読めない控えとして扱う。
    Ok(row.get_ref(index)?.as_str().unwrap_or_default().to_owned())
}

pub(crate) fn skipped_scene_links(
    conn: &Connection,
    project: &str,
    original: &str,
    journal: &str,
    receipt: &str,
) -> anyhow::Result<Outcome> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT rows_json FROM trash_link_snapshots WHERE project_id=?1 AND kind='scene'
            AND original_id=?2 AND journal_id=?3 AND receipt_id=?4",
            [project, original, journal, receipt],
            |row| snapshot_json(row, 0),
        )
        .optional()?;
    let mut outcome = Outcome::default();
    if let Some(raw) = raw {
        if let Ok(snapshot) = serde_json::from_str::<Snapshot>(&raw) {
            for kind in ["authorReveal", "reveal"] {
                let count = snapshot.rows.get(kind).map_or(0, Vec::len);
                if count > 0 {
                    outcome.skip(kind, "notRestored", count);
                }
            }
        } else {
            outcome.skip("unknown", "unreadable", 1);
        }
    }
    Ok(outcome)
}

pub(crate) fn undo(
    conn: &Connection,
    project: &str,
    kind: &str,
    original: &str,
    journal: &str,
    receipt: Option<&str>,
) -> anyhow::Result<Outcome> {
    let Some(receipt) = receipt else {
        return Ok(Outcome::default());
    };
    let row = conn
        .query_row(
            "SELECT rows_json, item_id IS NULL, julianday(created_at) < julianday('now','-1 day')
           FROM trash_link_snapshots
          WHERE project_id=?1 AND kind=?2 AND original_id=?3 AND journal_id=?4
            AND receipt_id=?5",
            params![project, kind, original, journal, receipt],
            |r| {
                Ok((
                    snapshot_json(r, 0)?,
                    r.get::<_, bool>(1)?,
                    r.get::<_, Option<bool>>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((raw, unbound, expired)) = row else {
        let consumed: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM trash_restored_ids
            WHERE project_id=?1 AND kind=?2 AND original_id=?3 AND receipt_id=?4)",
            params![project, kind, original, receipt],
            |r| r.get(0),
        )?;
        return Ok(Outcome {
            expired: !consumed,
            ..Outcome::default()
        });
    };
    let outcome = if unbound && expired != Some(false) {
        Outcome {
            expired: true,
            ..Outcome::default()
        }
    } else {
        apply::write(conn, project, kind, original, original, &raw, false)?
    };
    if unbound {
        conn.execute(
            "DELETE FROM trash_link_snapshots WHERE receipt_id=?1 AND item_id IS NULL",
            [receipt],
        )?;
    }
    Ok(outcome)
}

pub(crate) fn restored_codex_peer(
    conn: &Connection,
    project: &str,
    original: &str,
) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT m.new_id FROM trash_restored_ids m
           JOIN codex_entries e ON e.id=m.new_id AND e.project_id=m.project_id
          WHERE m.project_id=?1 AND m.kind='codex-entry' AND m.original_id=?2
            AND NOT EXISTS (SELECT 1 FROM codex_entries WHERE id=?2)
          ORDER BY m.rowid DESC LIMIT 1",
        [project, original],
        |r| r.get(0),
    )
    .optional()
}

pub(super) fn restore(
    conn: &Connection,
    project: &str,
    kind: &str,
    original: &str,
    item: &str,
    new_id: &str,
    withhold_sessions: bool,
) -> anyhow::Result<Option<Outcome>> {
    let row = conn
        .query_row(
            "SELECT receipt_id,rows_json FROM trash_link_snapshots
        WHERE project_id=?1 AND kind=?2 AND original_id=?3 AND item_id=?4",
            params![project, kind, original, item],
            |r| Ok((r.get::<_, String>(0)?, snapshot_json(r, 1)?)),
        )
        .optional()?;
    let outcome = row
        .as_ref()
        .map(|(_, raw)| {
            apply::write(
                conn,
                project,
                kind,
                original,
                new_id,
                raw,
                withhold_sessions,
            )
        })
        .transpose()?;
    conn.execute(
        "INSERT INTO trash_restored_ids (project_id,kind,original_id,new_id,created_at,receipt_id)
        VALUES (?1,?2,?3,?4,?5,?6)",
        params![
            project,
            kind,
            original,
            new_id,
            Utc::now().to_rfc3339(),
            row.map(|(receipt, _)| receipt)
        ],
    )?;
    Ok(outcome)
}
