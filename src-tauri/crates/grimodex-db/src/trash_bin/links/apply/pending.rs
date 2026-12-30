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

    pub(super) fn resolve(
        &self,
        kind: &str,
        original: &str,
    ) -> anyhow::Result<Result<String, &'static str>> {
        let Some(table) = table(kind) else {
            return Ok(Err(MISMATCH));
        };
        match self.peer(table, original)? {
            None => return Ok(Ok(original.to_owned())),
            Some(MISSING) => (),
            Some(reason) => return Ok(Err(reason)),
        }
        let sql = format!(
            "SELECT m.new_id FROM trash_restored_ids m
            JOIN {table} p ON p.id=m.new_id AND p.project_id=m.project_id
            WHERE m.project_id=?1 AND m.kind=?2 AND m.original_id=?3 ORDER BY m.rowid DESC LIMIT 1"
        );
        let mapped: Option<String> = self
            .conn
            .query_row(&sql, [self.project, kind, original], |r| r.get(0))
            .optional()?;
        if let Some(id) = mapped {
            return Ok(match self.peer(table, &id)? {
                None => Ok(id),
                Some(reason) => Err(reason),
            });
        }
        let waiting: bool = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM trash_items WHERE project_id=?1 AND kind='structure-item'
                AND sub_kind=?2 AND CASE WHEN json_valid(payload) THEN payload->>'originalId'=?3 END)",
            [self.project, kind, original], |r| r.get(0))?;
        Ok(Err(if waiting { "pending" } else { MISSING }))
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
        let id = match self.resolve(kind, peer)? {
            Ok(id) => id,
            Err("pending") => return self.defer(name, row, index, kind, peer),
            Err(reason) => return Ok(Some(reason)),
        };
        self.link(name, row, index, (field, &id), outcome)
    }

    fn defer(
        &self,
        name: &str,
        row: &Value,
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
            row: row.clone(),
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

    fn link(
        &self,
        name: &str,
        row: &Value,
        index: usize,
        (field, id): (&str, &str),
        outcome: &mut Outcome,
    ) -> anyhow::Result<Skip> {
        let mut row = row.clone();
        row[field] = json!(id);
        let reason = self.insert(name, &row, index, &mut Reveals::new(), outcome)?;
        if name == "payoffSupport" && reason == Some(MISSING) && field == "foreshadow_id" {
            // 仕込みと回収が別々の場面にある場合、組の行は先に削除した場面だけが持つ。
            let other: Option<String> = self.conn.query_row(
                "SELECT s.original_id FROM trash_link_snapshots s
                 JOIN json_each(CASE WHEN json_valid(s.rows_json) THEN s.rows_json END,'$.rows') AS g
                 JOIN json_each(CASE WHEN g.type='array' THEN g.value END) AS r
                 WHERE s.project_id=?1 AND s.kind='scene' AND s.item_id IS NOT NULL AND s.original_id<>?2
                   AND g.key IN ('setups','payoffs') AND r.type='object'
                   AND r.value->>'scene_id'=s.original_id AND r.value->>'foreshadow_id'=?3
                   AND r.value->>'id'=CASE g.key WHEN 'setups' THEN ?4 ELSE ?5 END
                 ORDER BY s.rowid DESC LIMIT 1",
                params![self.project,self.original,id,key(&row,"setup_id"),key(&row,"payoff_id")], |r| r.get(0)).optional()?;
            if let Some(other) = other {
                row["support_scene_id"] = json!(other);
                return self.defer(name, &row, index, "scene", &other);
            }
        }
        Ok(reason)
    }
}

pub(super) fn resume(owner: &Owner<'_>, outcome: &mut Outcome) -> anyhow::Result<()> {
    let conn = owner.conn;
    let mut stmt = conn.prepare(
        "SELECT rowid,rows_json FROM trash_pending_links
        WHERE project_id=?1 AND kind=?2 AND original_id=?3 ORDER BY rowid",
    )?;
    let rows = stmt
        .query_map([owner.project, owner.kind, owner.original], |r| {
            Ok((r.get::<_, i64>(0)?, snapshot_json(r, 1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (rowid, raw) in rows {
        let Ok(mut p) = serde_json::from_str::<Pending>(&raw) else {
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
                    Ok(id) => {
                        prior.id = &id;
                        prior.link(&p.name, &p.row, p.index, (field, owner.id), outcome)?
                    }
                    Err("pending") => {
                        // 先に復元した側が再びゴミ箱にある。保留の作成時刻はそのままにする。
                        p.row[field] = json!(owner.id);
                        p.waiting_owner = true;
                        conn.execute("UPDATE trash_pending_links SET kind=?1,original_id=?2,rows_json=?3 WHERE rowid=?4",
                            params![p.kind,p.id,serde_json::to_string(&p)?,rowid])?;
                        keep = true;
                        Some("pending")
                    }
                    Err(reason) => Some(reason),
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
