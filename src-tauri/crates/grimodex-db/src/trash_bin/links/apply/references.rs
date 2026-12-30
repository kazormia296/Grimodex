use super::*;
use crate::narrative_extraction::change_feed::{narrative_object_key, narrative_snapshot_digest};

impl Owner<'_> {
    pub(super) fn reference(
        &self,
        name: &str,
        row: &Value,
        outcome: &mut Outcome,
    ) -> anyhow::Result<Skip> {
        let (table, field, column, path) = match name {
            "povCharacter" => (
                "tree_nodes",
                "scene_id",
                "pov_character_id",
                "/povCharacterId",
            ),
            "location" => ("tree_nodes", "scene_id", "location_id", "/locationId"),
            "childEntry" => ("codex_entries", "entry_id", "parent_id", "/parentId"),
            "snippetScene" => ("snippets", "snippet_id", "scene_id", "/sceneId"),
            "phaseAnchor" => (
                "codex_entry_phases",
                "phase_id",
                "anchor_node_id",
                "/anchorNodeId",
            ),
            _ => return Ok(Some(UNREADABLE)),
        };
        let conn = self.conn;
        let project = self.project;
        let outgoing = match name {
            "phaseAnchor" => self.kind == "codex-entry",
            "snippetScene" => self.kind == "snippet",
            "childEntry" => row["entry_id"] == self.original,
            _ => self.kind == "scene",
        };
        let phase;
        let (Some(mut target), Some(value)) = (key(row, field), key(row, column)) else {
            return Ok(Some(UNREADABLE));
        };
        let value = if outgoing { value } else { self.id };
        if table == "codex_entry_phases" {
            let Some(entry) = (if outgoing {
                Some(self.id)
            } else {
                key(row, "entry_id")
            }) else {
                return Ok(Some(UNREADABLE));
            };
            let found: Option<String> = conn.query_row(
                "SELECT p.id FROM codex_entry_phases p JOIN codex_entries e ON p.entry_id=e.id
                 WHERE e.project_id=?1 AND e.id=?2 AND (p.id=?3 OR p.id IN
                    (SELECT new_id FROM trash_restored_ids WHERE project_id=?1 AND kind='codex-phase' AND original_id=?3))
                 ORDER BY p.id=?3 DESC LIMIT 1", [project, entry, target], |r| r.get(0)).optional()?;
            let Some(found) = found else {
                return Ok(Some(MISSING));
            };
            phase = found;
            target = &phase;
        } else if outgoing {
            target = self.id;
        }
        let occupied: bool = conn.query_row(
            &format!("SELECT {column} IS NOT NULL FROM {table} WHERE id=?1"),
            [target],
            |r| r.get(0),
        )?;
        if occupied {
            return Ok(Some(OCCUPIED));
        }
        let kind = match table {
            "tree_nodes" => "scene",
            "snippets" => "snippet",
            "codex_entries" => "codex_entry",
            _ => "codex_phase",
        };
        let object_key = narrative_object_key(kind, target);
        let snapshot = || {
            crate::canonical_feed_snapshots::canonical_snapshot_for_object_key(
                conn,
                project,
                &object_key,
            )?
            .ok_or_else(|| anyhow::anyhow!("missing restored reference"))
        };
        let before = snapshot()?;
        let changed = match table {
            "tree_nodes" => crate::domain_writes::restore_scene_reference_in_tx(
                conn,
                project,
                target,
                value,
                name == "povCharacter",
                &mut outcome.events,
            )?,
            "codex_entries" => {
                if let Some(reason) =
                    crate::agent_writes::restore_child_parent_in_tx(conn, project, target, value)?
                {
                    return Ok(Some(reason));
                }
                1
            }
            "codex_entry_phases" => crate::trash_bin::phases::restore_anchor(conn, target, value)?,
            _ => crate::snippet_writes::restore_scene_in_tx(conn, project, target, value)?,
        };
        if changed == 0 {
            return Ok(Some(OCCUPIED));
        }
        let after = snapshot()?;
        let mut event = restored_cascade_event(object_key, &after, "metadata", vec![path.into()])?;
        event.mutation_kind = "update".into();
        event.before_version = before["version"].as_i64();
        event.before_digest = Some(narrative_snapshot_digest(&before)?);
        outcome.events.push(event);
        Ok(None)
    }
}
