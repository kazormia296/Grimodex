use super::*;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Pending {
    kind: String,
    original: String,
    id: String,
    name: String,
    index: usize,
    row: Value,
    #[serde(default)]
    waiting_owner: bool,
}

fn table(kind: &str) -> Option<&'static str> {
    match kind {
        "scene" => Some("tree_nodes"),
        "snippet" => Some("snippets"),
        "codex-entry" => Some("codex_entries"),
        "foreshadow" => Some("foreshadows"),
        _ => None,
    }
}

pub(super) enum Resolution {
    Live(String),
    Waiting(String),
    Skip(&'static str),
}

impl Owner<'_> {
    // 相手の種類と番号は控えの種類から決め、保留を読む時も同じ条件を通す。
    pub(super) fn target(&self, name: &str, row: &Value) -> Option<(&'static str, &'static str)> {
        let codex = self.kind == "codex-entry";
        let scene = self.kind == "scene";
        let edge = |a: &'static str, b: &'static str| {
            if row[a] == self.original {
                Some(("codex-entry", b))
            } else if row[b] == self.original {
                Some(("codex-entry", a))
            } else {
                None
            }
        };
        match name {
            "mapEdge" if row["from_position_id"] != row["to_position_id"] => {
                let kind = match key(row, "peer_type")? {
                    "scene" => "scene",
                    "codex" => "codex-entry",
                    "snippet" => "snippet",
                    _ => return None,
                };
                Some((kind, "peer_id"))
            }
            "relation" if codex => edge("from_codex_id", "to_codex_id"),
            "dismissed" if codex => edge("entry_id", "dismissed_id"),
            "childEntry" if codex => edge("entry_id", "parent_id"),
            "scenePin" if codex && row["entry_id"] == self.original => Some(("scene", "scene_id")),
            "scenePin" if scene && row["scene_id"] == self.original => {
                Some(("codex-entry", "entry_id"))
            }
            "povCharacter" | "location" => {
                let key = if name == "location" {
                    "location_id"
                } else {
                    "pov_character_id"
                };
                if codex && row[key] == self.original {
                    Some(("scene", "scene_id"))
                } else if scene && row["scene_id"] == self.original {
                    Some(("codex-entry", key))
                } else {
                    None
                }
            }
            "snippetScene" if scene && row["scene_id"] == self.original => {
                Some(("snippet", "snippet_id"))
            }
            "snippetScene" if self.kind == "snippet" && row["snippet_id"] == self.original => {
                Some(("scene", "scene_id"))
            }
            "phaseAnchor" if scene && row["anchor_node_id"] == self.original => {
                Some(("codex-entry", "entry_id"))
            }
            "phaseAnchor" if codex && row["entry_id"] == self.original => {
                Some(("scene", "anchor_node_id"))
            }
            "foreshadow" if codex && row["codex_entry_id"] == self.original => {
                Some(("foreshadow", "foreshadow_id"))
            }
            "payoffScene" if self.kind == "foreshadow" && row["foreshadow_id"] == self.original => {
                Some(("scene", "payoff_scene_id"))
            }
            "payoffSupport" if scene && row.get("support_scene_id").is_some() => {
                Some(("scene", "support_scene_id"))
            }
            "setups" | "payoffs" | "payoffScene" | "payoffSupport" if scene => {
                Some(("foreshadow", "foreshadow_id"))
            }
            _ => None,
        }
    }

    pub(super) fn resolve(&self, kind: &str, original: &str) -> anyhow::Result<Resolution> {
        let Some(table) = table(kind) else {
            return Ok(Resolution::Skip(MISMATCH));
        };
        match self.peer(table, original)? {
            None => return Ok(Resolution::Live(original.to_owned())),
            Some(MISSING) => (),
            Some(reason) => return Ok(Resolution::Skip(reason)),
        }
        let sql = format!(
            "{RESTORED_IDS}
             SELECT m.new_id FROM trash_restored_ids m
             JOIN {table} p ON p.id=m.new_id AND p.project_id=m.project_id
             WHERE m.project_id=?1 AND m.kind=?2 AND m.new_id IN copies
             ORDER BY m.rowid DESC LIMIT 1"
        );
        let args = [self.project, kind, original];
        let mapped: Option<String> = self.conn.query_row(&sql, args, |r| r.get(0)).optional()?;
        if let Some(id) = mapped {
            return Ok(match self.peer(table, &id)? {
                None => Resolution::Live(id),
                Some(reason) => Resolution::Skip(reason),
            });
        }
        let waiting: Option<String> = self.conn.query_row(
            &format!("{RESTORED_IDS}
                SELECT payload->>'originalId' FROM trash_items
                WHERE project_id=?1 AND kind='structure-item' AND sub_kind=?2
                  AND CASE WHEN json_valid(payload) THEN payload->>'originalId' IN copies END
                ORDER BY rowid DESC LIMIT 1"),
            args,
            |r| r.get(0),
        ).optional()?;
        Ok(match waiting {
            Some(id) => Resolution::Waiting(id),
            None => Resolution::Skip(MISSING),
        })
    }

    pub(super) fn connect(
        &self,
        name: &str,
        row: &Value,
        index: usize,
        outcome: &mut Outcome,
    ) -> anyhow::Result<Skip> {
        let Some((kind, field)) = self.target(name, row) else {
            return Ok(Some(UNREADABLE));
        };
        let Some(peer) = key(row, field) else {
            return Ok(Some(UNREADABLE));
        };
        let undo_edge = name == "mapEdge" && self.id == self.original;
        if undo_edge && self.map_peer_awaits_undo(kind, peer)? {
            return Ok(None);
        }
        let id = match self.resolve(kind, peer)? {
            Resolution::Live(id) => id,
            Resolution::Waiting(id) => {
                let mut row = row.clone();
                row[field] = json!(id);
                let reason = self.defer(name, row, index, kind, &id)?;
                return Ok(if undo_edge { None } else { reason });
            }
            Resolution::Skip(reason) => return Ok(Some(reason)),
        };
        self.link(name, row, index, (field, &id), outcome)
    }

    fn defer(
        &self,
        name: &str,
        row: Value,
        index: usize,
        kind: &str,
        peer: &str,
    ) -> anyhow::Result<Skip> {
        let pending = Pending {
            kind: self.kind.into(),
            original: self.original.into(),
            id: self.id.into(),
            name: name.into(),
            index,
            row,
            waiting_owner: false,
        };
        self.conn.execute(
            "INSERT INTO trash_pending_links(project_id,kind,original_id,rows_json,created_at)
            VALUES (?1,?2,?3,?4,?5)",
            params![
                self.project,
                kind,
                peer,
                serde_json::to_string(&pending)?,
                Utc::now().to_rfc3339()
            ],
        )?;
        Ok(Some("pending"))
    }

    fn pending(&self) -> rusqlite::Result<Vec<(i64, Option<Pending>)>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT rowid,rows_json FROM trash_pending_links
             WHERE project_id=?1 AND kind=?2 AND original_id=?3 ORDER BY rowid",
        )?;
        let rows = stmt.query_map([self.project, self.kind, self.original], |r| {
            let pending = serde_json::from_str::<Pending>(&snapshot_json(r, 1)?).ok();
            Ok((r.get(0)?, pending))
        })?;
        rows.collect()
    }

    // 再削除後の復元では線の番号が変わる。別の写しの保留は再開時と同じ解決先で区別する。
    pub(super) fn clear_pending_edge(&self, row: &Value, peer: &str) -> anyhow::Result<()> {
        let Some((kind, _)) = self.target("mapEdge", row) else {
            return Ok(());
        };
        for (rowid, pending) in self.pending()? {
            let Some(p) = pending else { continue };
            if p.name == "mapEdge"
                && !p.waiting_owner
                && p.kind == kind
                && p.row["peer_id"] == self.original
                && p.row["board_id"] == row["board_id"]
                && p.row["id"] == row["id"]
                && matches!(self.resolve(kind, &p.id)?, Resolution::Live(id) if id == peer)
            {
                self.conn.execute("DELETE FROM trash_pending_links WHERE rowid=?1", [rowid])?;
            }
        }
        Ok(())
    }

    fn link(
        &self,
        name: &str,
        row: &Value,
        index: usize,
        (field, id): (&str, &str),
        outcome: &mut Outcome,
    ) -> anyhow::Result<Skip> {
        if name == "mapEdge" {
            return self.map_edge(row, Some(id), outcome);
        }
        let original_foreshadow = key(row, "foreshadow_id");
        let mut row = row.clone();
        row[field] = json!(id);
        let reason = self.insert(name, &row, index, &mut Reveals::new(), outcome)?;
        if name == "payoffSupport" && reason == Some(MISSING) && field == "foreshadow_id" {
            // 仕込みと回収が別々の場面にある場合、組の行は先に削除した場面だけが持つ。
            // 再削除で保留の待ち先が写しに替わっていても、相手の控えには元の番号が残る。
            let other: Option<String> = self.conn.query_row(
                "WITH RECURSIVE originals(id) AS (
                     VALUES(?3),(?4) UNION
                     SELECT m.original_id FROM trash_restored_ids m JOIN originals o ON o.id=m.new_id
                     WHERE m.project_id=?1 AND m.kind='foreshadow'
                 )
                 SELECT s.original_id FROM trash_link_snapshots s
                 JOIN json_each(CASE WHEN json_valid(s.rows_json) THEN s.rows_json END,'$.rows') AS g
                 JOIN json_each(CASE WHEN g.type='array' THEN g.value END) AS r
                 WHERE s.project_id=?1 AND s.kind='scene' AND s.item_id IS NOT NULL AND s.original_id<>?2
                   AND g.key IN ('setups','payoffs') AND r.type='object'
                   AND r.value->>'scene_id'=s.original_id AND r.value->>'foreshadow_id' IN originals
                   AND r.value->>'id'=CASE g.key WHEN 'setups' THEN ?5 ELSE ?6 END
                 ORDER BY s.rowid DESC LIMIT 1",
                params![self.project, self.original, original_foreshadow, id,
                    key(&row, "setup_id"), key(&row, "payoff_id")],
                |r| r.get(0),
            ).optional()?;
            if let Some(other) = other {
                row["support_scene_id"] = json!(other);
                return self.defer(name, row, index, "scene", &other);
            }
        }
        Ok(reason)
    }
}

pub(super) fn resume(owner: &Owner<'_>, outcome: &mut Outcome) -> anyhow::Result<()> {
    let conn = owner.conn;
    let mut rows = owner.pending()?;
    // 別の場面から後で保留された仕込み・回収も、組より先に戻す。
    rows.sort_by_key(|(_, p)| p.as_ref().is_some_and(|p| p.name == "payoffSupport"));
    for (rowid, pending) in rows {
        let Some(mut p) = pending else {
            outcome.skip("unknown", UNREADABLE, 1);
            conn.execute("DELETE FROM trash_pending_links WHERE rowid=?1", [rowid])?;
            continue;
        };
        let mut prior = Owner {
            conn,
            project: owner.project,
            kind: &p.kind,
            original: &p.original,
            id: &p.id,
            journal_mark: None,
        };
        let mut keep = false;
        let reason = if let Some((kind, field)) = prior.target(&p.name, &p.row) {
            if p.waiting_owner {
                if p.kind == owner.kind && p.id == owner.original {
                    prior.id = owner.id;
                    prior.connect(&p.name, &p.row, p.index, outcome)?
                } else {
                    Some(MISMATCH)
                }
            } else if kind != owner.kind || p.row[field] != owner.original {
                Some(MISMATCH)
            } else {
                match prior.resolve(&p.kind, &p.id)? {
                    Resolution::Live(id) => {
                        prior.id = &id;
                        prior.link(&p.name, &p.row, p.index, (field, owner.id), outcome)?
                    }
                    Resolution::Waiting(id) => {
                        // 先に復元した側が再びゴミ箱にある。保留の作成時刻はそのままにする。
                        p.row[field] = json!(owner.id);
                        p.id = id;
                        p.waiting_owner = true;
                        conn.execute("UPDATE trash_pending_links SET kind=?1,original_id=?2,rows_json=?3 WHERE rowid=?4",
                            params![p.kind,p.id,serde_json::to_string(&p)?,rowid])?;
                        keep = true;
                        Some("pending")
                    }
                    Resolution::Skip(reason) => Some(reason),
                }
            }
        } else {
            Some(UNREADABLE)
        };
        if !keep {
            conn.execute("DELETE FROM trash_pending_links WHERE rowid=?1", [rowid])?;
        }
        if let Some(reason) = reason {
            outcome.skip(&p.name, reason, 1);
        }
    }
    Ok(())
}
