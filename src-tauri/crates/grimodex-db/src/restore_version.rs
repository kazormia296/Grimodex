//! 復元する行の版は、同じ取引で読んだ記録と削除前の行を基準にする。

use crate::canonical_feed_snapshots::object_key_identity;
use crate::narrative_extraction::change_feed::narrative_object_key;
use rusqlite::{Connection, OptionalExtension};

pub(crate) const JS_SAFE_INTEGER_MAX: f64 = 9_007_199_254_740_991.0;

pub(crate) fn next_restore_version(baseline: i64) -> anyhow::Result<i64> {
    baseline
        .checked_add(1)
        .filter(|v| *v <= JS_SAFE_INTEGER_MAX as i64)
        .ok_or_else(|| anyhow::anyhow!("restore version exceeds the safe integer range"))
}

pub(crate) fn change_tail(conn: &Connection, project: &str) -> anyhow::Result<i64> {
    Ok(conn.query_row(
        "SELECT COALESCE(MAX(sequence), 0) FROM change_events WHERE project_id = ?1",
        [project],
        |row| row.get(0),
    )?)
}

/// 範囲の表が無い時は版を読まず、後の紐づけの作成に拒否を任せる。
pub(crate) fn scene_binding_table_present(conn: &Connection) -> anyhow::Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master
                        WHERE type = 'table' AND name = 'narrative_scene_scope_bindings')",
        [],
        |row| row.get(0),
    )?)
}

#[derive(Clone, Copy)]
pub(crate) enum RestoreTable {
    TreeNodes,
    CodexEntries,
    Snippets,
    Phases,
    SceneScopes,
}

impl RestoreTable {
    pub(crate) fn head_version(
        self,
        conn: &Connection,
        project: &str,
        id: &str,
        node_type: Option<&str>,
    ) -> anyhow::Result<i64> {
        let kind = match self {
            Self::TreeNodes if node_type == Some("scene") => "scene",
            Self::TreeNodes => "tree-node",
            Self::CodexEntries => "codex_entry",
            Self::Snippets => "snippet",
            Self::Phases => "codex_entry_phase",
            Self::SceneScopes => "scene_scope",
        };
        let identity = object_key_identity(&narrative_object_key(kind, id))?;
        let mut statement = conn.prepare_cached(
            "SELECT COALESCE(h.after_version, e.before_version, 0)
               FROM narrative_change_object_heads h
               LEFT JOIN narrative_change_events e ON e.project_id = h.project_id AND e.id = h.event_id
              WHERE h.project_id = ?1 AND h.object_identity = ?2",
        )?;
        Ok(statement
            .query_row([project, &identity], |row| row.get(0))
            .optional()?
            .unwrap_or(0))
    }

    pub(crate) fn recreate(
        self,
        conn: &Connection,
        project: &str,
        id: &str,
        node_type: Option<&str>,
        previous: i64,
    ) -> anyhow::Result<i64> {
        RestoreFloor::read(conn, project, self, change_tail(conn, project)?)?
            .version(id, node_type, 0, previous, true)
    }
}

pub(crate) struct RestoreFloor<'a> {
    conn: &'a Connection,
    project: &'a str,
    table: RestoreTable,
    baseline: i64,
}

impl<'a> RestoreFloor<'a> {
    pub(crate) fn read(
        conn: &'a Connection,
        project: &'a str,
        table: RestoreTable,
        tail: i64,
    ) -> anyhow::Result<Self> {
        let (source, kinds) = match table {
            RestoreTable::TreeNodes => ("tree_nodes", Some("'tree_node', 'tree_batch'")),
            RestoreTable::CodexEntries => ("codex_entries", Some("'codex_entry'")),
            RestoreTable::Snippets => ("snippets", Some("'snippet'")),
            RestoreTable::Phases => (
                "codex_entry_phases JOIN codex_entries e ON e.id = entry_id",
                None,
            ),
            RestoreTable::SceneScopes => ("narrative_scene_scope_bindings", None),
        };
        let version = match table {
            RestoreTable::Phases => "codex_entry_phases.version",
            _ => "version",
        };
        let live_max: i64 =
            if matches!(table, RestoreTable::SceneScopes) && !scene_binding_table_present(conn)? {
                0
            } else {
                conn.query_row(
                    &format!(
                        "SELECT COALESCE(MAX({version}), 0) FROM {source}
                      WHERE project_id = ?1 AND typeof({version}) = 'integer'"
                    ),
                    [project],
                    |row| row.get(0),
                )?
            };
        let undo_max = if let Some(kinds) = kinds {
            let (base, result): (i64, i64) = conn.query_row(
                &format!(
                    "SELECT COALESCE(MAX(COALESCE(base_version, 0)), -1),
                            COALESCE(MAX(result_version), 0)
                       FROM undo_journal WHERE project_id = ?1 AND entity_kind IN ({kinds})"
                ),
                [project],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            // A delete journal can recreate a row at base_version + 1.
            base.checked_add(1)
                .ok_or_else(|| anyhow::anyhow!("restore journal version overflow"))?
                .max(result)
        } else {
            0
        };
        Ok(Self {
            conn,
            project,
            table,
            baseline: tail.max(live_max).max(undo_max),
        })
    }

    pub(crate) fn version(
        &self,
        id: &str,
        node_type: Option<&str>,
        current: i64,
        captured: i64,
        changed: bool,
    ) -> anyhow::Result<i64> {
        let head = self
            .table
            .head_version(self.conn, self.project, id, node_type)?;
        if !changed {
            return Ok(current);
        }
        next_restore_version(self.baseline.max(current).max(captured).max(head))
    }
}
