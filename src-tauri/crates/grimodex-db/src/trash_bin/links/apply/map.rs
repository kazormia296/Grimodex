use super::*;
use crate::map_writes::{MapEdgeRow, MapNodePositionRow};
use crate::narrative_extraction::change_feed::narrative_snapshot_digest;

impl Owner<'_> {
    pub(super) fn restore_map(
        &self,
        snapshot: &mut Snapshot,
        outcome: &mut Outcome,
    ) -> anyhow::Result<()> {
        let rows = snapshot.rows.remove("mapPosition").unwrap_or_default();
        let mut positions = BTreeMap::new();
        for row in &rows {
            let reason = self.map_position(row)?;
            if let Some(reason) = reason {
                outcome.skip("mapPosition", reason, 1);
            } else {
                outcome.wrote_links = true;
            }
            if let (Some(board), Some(id)) = (key(row, "board_id"), key(row, "id")) {
                positions.insert((board, id), reason);
            }
        }
        let edges = snapshot.rows.remove("mapEdge").unwrap_or_default();
        for (index, row) in edges.iter().enumerate() {
            let (Some(board), Some(pos)) = (key(row, "board_id"), key(row, "owner_position_id")) else {
                outcome.skip("mapEdge", UNREADABLE, 1);
                continue;
            };
            // 既存の位置に差し替えたり、戻らなかった位置の辺だけを保留したりしない。
            let reason = match positions.get(&(board, pos)) {
                None => Some(MISMATCH),
                Some(Some(reason)) => Some(*reason),
                Some(None) if self.target("mapEdge", row).is_some() => {
                    self.connect("mapEdge", row, index, outcome)?
                }
                Some(None) => self.map_edge(row, None, outcome)?,
            };
            if let Some(reason) = reason {
                outcome.skip("mapEdge", reason, 1);
            }
        }
        Ok(())
    }

    fn map_kind(&self) -> &str {
        match self.kind {
            "codex-entry" => "codex",
            other => other,
        }
    }

    fn map_position(&self, row: &Value) -> anyhow::Result<Skip> {
        let Ok(p) = serde_json::from_value::<MapNodePositionRow>(writer_row(row)) else {
            return Ok(Some(UNREADABLE));
        };
        let (column, table) = match self.kind {
            "scene" => ("tree_node_id", "tree_nodes"),
            "codex-entry" => ("codex_entry_id", "codex_entries"),
            "snippet" => ("snippet_id", "snippets"),
            _ => return Ok(Some(MISMATCH)),
        };
        if p.node_ref_type != self.map_kind() || row[column] != self.original {
            return Ok(Some(MISMATCH));
        }
        if let Some(reason) = self.peer("map_boards", &p.board_id)? {
            return Ok(Some(reason));
        }
        if let Some(reason) = self.peer(table, self.id)? {
            return Ok(Some(reason));
        }
        let undo = self.id == self.original;
        let id = if undo {
            p.id.clone()
        } else {
            uuid::Uuid::new_v4().to_string()
        };
        let changed = self.conn.execute(
            &format!("INSERT INTO map_node_positions(id,board_id,node_ref_type,{column},x,y,pinned,z_index,created_at,updated_at)
                      VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10) ON CONFLICT DO NOTHING"),
            params![
                id, p.board_id, p.node_ref_type, self.id, p.x, p.y, p.pinned, p.z_index,
                p.created_at, p.updated_at,
            ],
        )?;
        if changed > 0 && !undo {
            // 保留中にもう一度削除・復元された位置も、元の位置からたどれるようにする。
            self.conn.execute(
                "INSERT INTO trash_restored_ids(project_id,kind,original_id,new_id,created_at)
                 VALUES (?1,'map-position',?2,?3,?4)",
                params![self.project, p.id, id, Utc::now().to_rfc3339()],
            )?;
        }
        Ok((changed == 0).then_some(OCCUPIED))
    }

    // 同じ削除で控えた場面同士の線は、後から取り消す側の控えで結ぶ。
    pub(super) fn map_peer_awaits_undo(&self, kind: &str, peer: &str) -> anyhow::Result<bool> {
        if self.kind != "scene" || kind != "scene" {
            return Ok(false);
        }
        Ok(self.conn.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM tree_nodes WHERE id=?3) AND EXISTS(
                SELECT 1 FROM trash_link_snapshots a JOIN trash_link_snapshots b
                  USING(project_id,kind,journal_id)
                WHERE a.project_id=?1 AND a.kind='scene' AND a.original_id=?2 AND b.original_id=?3
            )",
            [self.project, self.original, peer],
            |r| r.get(0),
        )?)
    }

    // 保留を再開する時にも、同じ位置が同じボードで同じ対象を指すかを確かめる。
    fn endpoint(
        &self,
        board: &str,
        pos: &str,
        kind: &str,
        id: &str,
    ) -> anyhow::Result<Result<String, &'static str>> {
        let row = self.conn.prepare_cached(&format!(
            "{RESTORED_IDS}
             SELECT id, board_id=?4 AND node_ref_type=?5 AND
                coalesce(tree_node_id,codex_entry_id,snippet_id,sticky_id,ai_branch_id)=?6 AND
                CASE node_ref_type
                    WHEN 'codex' THEN EXISTS(SELECT 1 FROM codex_entries WHERE id=?6 AND project_id=?1)
                    WHEN 'snippet' THEN EXISTS(SELECT 1 FROM snippets WHERE id=?6 AND project_id=?1)
                    WHEN 'sticky' THEN EXISTS(SELECT 1 FROM map_stickies WHERE id=?6 AND board_id=?4)
                    WHEN 'ai_branch' THEN EXISTS(SELECT 1 FROM map_ai_branches WHERE id=?6 AND board_id=?4)
                    ELSE EXISTS(SELECT 1 FROM tree_nodes WHERE id=?6 AND node_type=?5 AND project_id=?1)
                END AS valid FROM map_node_positions WHERE id IN copies ORDER BY valid DESC LIMIT 1"
        ))?.query_row(
            [self.project, "map-position", pos, board, kind, id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)),
        ).optional()?;
        Ok(match row {
            Some((position, true)) => Ok(position),
            Some((_, false)) => Err(MISMATCH),
            None => Err(MISSING),
        })
    }

    pub(super) fn map_edge(
        &self,
        row: &Value,
        resolved: Option<&str>,
        outcome: &mut Outcome,
    ) -> anyhow::Result<Skip> {
        let (Ok(e), Some(own), Some(kind), Some(original)) = (
            serde_json::from_value::<MapEdgeRow>(writer_row(row)),
            key(row, "owner_position_id"),
            key(row, "peer_type"),
            key(row, "peer_id"),
        ) else {
            return Ok(Some(UNREADABLE));
        };
        if !matches!(e.direction.as_str(), "none" | "forward" | "bidirectional")
            || !matches!(e.style.as_str(), "solid" | "dotted" | "dashed")
        {
            return Ok(Some(UNREADABLE));
        }
        if let Some(reason) = self.peer("map_boards", &e.board_id)? {
            return Ok(Some(reason));
        }
        let from_owner = e.from_position_id == own;
        if !from_owner && e.to_position_id != own {
            return Ok(Some(MISMATCH));
        }
        let other = if from_owner {
            &e.to_position_id
        } else {
            &e.from_position_id
        };
        let position = match self.endpoint(&e.board_id, own, self.map_kind(), self.id)? {
            Ok(position) => position,
            Err(reason) => return Ok(Some(reason)),
        };
        let peer = if other == own {
            position.clone()
        } else {
            match self.endpoint(&e.board_id, other, kind, resolved.unwrap_or(original))? {
                Ok(peer) => peer,
                Err(reason) => return Ok(Some(reason)),
            }
        };
        let (from, to) = if from_owner {
            (position, peer)
        } else {
            (peer, position)
        };
        let digest = narrative_snapshot_digest(&json!([from, to, e.id]))?;
        let restored_id = format!("restored-edge:{digest}");
        // 両端の向きにかかわらず、同じ線の再開は成功、別の線なら上書きせずに知らせる。
        let same_edge: Option<bool> = self.conn.query_row(
            "SELECT max(id IN (?1,?2)) FROM map_edges WHERE board_id=?3 AND (
                (from_position_id=?4 AND to_position_id=?5) OR
                (from_position_id=?5 AND to_position_id=?4))",
            params![e.id, restored_id, e.board_id, from, to],
            |r| r.get(0),
        )?;
        if let Some(same) = same_edge {
            return Ok((!same).then_some(OCCUPIED));
        }
        let id = if self.id == self.original { e.id } else { restored_id };
        let changed = self.conn.execute(
            "INSERT INTO map_edges(id,board_id,from_position_id,to_position_id,forward_label,backward_label,
                                   labels,style,color,direction,created_at,updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12) ON CONFLICT DO NOTHING",
            params![
                id, e.board_id, from, to, e.forward_label, e.backward_label, e.labels, e.style,
                e.color, e.direction, e.created_at, e.updated_at,
            ],
        )?;
        outcome.wrote_links |= changed > 0;
        Ok((changed == 0).then_some(OCCUPIED))
    }
}
