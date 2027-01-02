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
            "setups" | "payoffs" | "payoffSupport"
                if self.kind == "foreshadow" && row["foreshadowId"] == self.original =>
            {
                Some(("scene", "sceneId"))
            }
            "codexLink" if self.kind == "foreshadow" && row["foreshadowId"] == self.original => {
                Some(("codex-entry", "codexEntryId"))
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

    /// 同じ削除で消えた相手の場面がまだ戻っておらず、その控えも同じ組を持つか。
    pub(super) fn support_peer_awaits_undo(&self, row: &Value) -> anyhow::Result<bool> {
        let (Some(setup), Some(payoff)) = (key(row, "setup_id"), key(row, "payoff_id")) else {
            return Ok(false);
        };
        if self.kind != "scene" {
            return Ok(false);
        }
        Ok(self.conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM trash_link_snapshots a JOIN trash_link_snapshots b
                  USING(project_id,kind,journal_id)
                JOIN json_each(CASE WHEN json_valid(b.rows_json) THEN b.rows_json END,
                               '$.rows.payoffSupport') AS r
                WHERE a.project_id=?1 AND a.kind='scene' AND a.original_id=?2 AND b.original_id<>?2
                  AND NOT EXISTS(SELECT 1 FROM tree_nodes WHERE id=b.original_id)
                  AND CASE WHEN r.type='object' THEN
                    r.value->>'setup_id'=?3 AND r.value->>'payoff_id'=?4 END
            )",
            [self.project, self.original, setup, payoff],
            |r| r.get(0),
        )?)
    }

    pub(super) fn restore_children(
        &self,
        before: unsaved::DeletedForeshadow,
        outcome: &mut Outcome,
    ) -> anyhow::Result<()> {
        let mut ends = BTreeMap::new();
        for (name, rows) in [("setups", &before.setups), ("payoffs", &before.payoffs)] {
            for (index, row) in rows.iter().enumerate() {
                let (Some(id), Some(scene)) = (key(row, "id"), key(row, "sceneId")) else {
                    outcome.skip(name, UNREADABLE, 1);
                    continue;
                };
                let reason = self.connect(name, row, index, outcome)?;
                // 同じ番号の壊れた行があっても、戻せた側の場面を使う。
                if reason.is_none() {
                    ends.insert((name, id), (scene, reason));
                } else if matches!(reason, Some("pending" | OCCUPIED)) {
                    ends.entry((name, id)).or_insert((scene, reason));
                }
                if let Some(reason) = reason {
                    outcome.skip(name, reason, 1);
                }
            }
        }
        for (index, mut edge) in before.support_edges.into_iter().enumerate() {
            let name = "payoffSupport";
            let (Some(setup), Some(payoff)) = (key(&edge, "setupId"), key(&edge, "payoffId")) else {
                outcome.skip(name, UNREADABLE, 1);
                continue;
            };
            let reason = match (ends.get(&("setups", setup)), ends.get(&("payoffs", payoff))) {
                (Some((a, None | Some("pending"))), Some((b, None | Some("pending")))) => {
                    (edge["sceneId"], edge["supportSceneId"]) = (json!(a), json!(b));
                    self.connect(name, &edge, index, outcome)?
                }
                (Some((_, Some(OCCUPIED))), _) | (_, Some((_, Some(OCCUPIED)))) => Some(OCCUPIED),
                _ => Some(MISSING),
            };
            if let Some(reason) = reason {
                outcome.skip(name, reason, 1);
            }
        }
        if !before.codex_entry_ids.is_empty() && self.peer("foreshadows", self.original)?.is_none() {
            // 元の伏線があれば、項目がまだゴミ箱にあっても保留しない。
            outcome.skip("codexLink", OCCUPIED, before.codex_entry_ids.len());
            return Ok(());
        }
        for (index, entry) in before.codex_entry_ids.into_iter().enumerate() {
            let row = json!({"foreshadowId":self.original,"codexEntryId":entry});
            if let Some(reason) = self.connect("codexLink", &row, index, outcome)? {
                outcome.skip("codexLink", reason, 1);
            }
        }
        Ok(())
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
            // 取り消しは保留を再開しない。別の削除で不在の相手はその場で数える。
            Resolution::Waiting(_) if undo_edge => return Ok(Some(MISSING)),
            Resolution::Waiting(id) => {
                let mut row = row.clone();
                row[field] = json!(id);
                return self.defer(name, row, index, kind, &id);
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
        if name == "payoffSupport" && field == "support_scene_id" {
            // 相手の場面を待つ間に、伏線も再び削除・復元されることがある。
            let Some(root) = original_foreshadow else {
                return Ok(Some(UNREADABLE));
            };
            match self.resolve("foreshadow", root)? {
                Resolution::Live(root) => row["foreshadow_id"] = json!(root),
                Resolution::Skip(reason) => return Ok(Some(reason)),
                Resolution::Waiting(root) => {
                    if let Some(fields) = row.as_object_mut() {
                        fields.remove("support_scene_id");
                    }
                    row["foreshadow_id"] = json!(root);
                    return self.defer(name, row, index, "foreshadow", &root);
                }
            }
        }
        if name == "payoffSupport" && self.kind == "foreshadow" {
            let Some(other) = key(&row, "supportSceneId") else {
                return Ok(Some(UNREADABLE));
            };
            match self.resolve("scene", other)? {
                Resolution::Live(scene) => row["supportSceneId"] = json!(scene),
                Resolution::Skip(reason) => return Ok(Some(reason)),
                Resolution::Waiting(scene) => {
                    // 両端がゴミ箱にあった場合は、戻った場面と待つ場面を入れ替える。
                    row["supportSceneId"] = json!(id);
                    row["sceneId"] = json!(scene);
                    return self.defer(name, row, index, "scene", &scene);
                }
            }
        }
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
            // 二つの場面の間に伏線を削除すると、後の場面の分は伏線の保留にある。
            let other = match other {
                Some(scene) => Some(scene),
                None => self.conn.query_row(
                    "SELECT original_id FROM trash_pending_links
                     WHERE project_id=?1 AND kind='scene' AND CASE WHEN json_valid(rows_json) THEN
                         rows_json->>'kind'='foreshadow' AND rows_json->>'id'=?2
                         AND rows_json->>'$.row.sceneId'=original_id
                         AND rows_json->>'$.row.id'=CASE rows_json->>'name'
                             WHEN 'setups' THEN ?3 WHEN 'payoffs' THEN ?4 END END
                     ORDER BY rowid DESC LIMIT 1",
                    params![self.project, id, key(&row, "setup_id"), key(&row, "payoff_id")],
                    |r| r.get(0),
                ).optional()?,
            };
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
    let mut stmt = conn.prepare(
        "SELECT rowid,rows_json FROM trash_pending_links
        WHERE project_id=?1 AND kind=?2 AND original_id=?3 ORDER BY rowid",
    )?;
    let mut rows = stmt
        .query_map([owner.project, owner.kind, owner.original], |r| {
            let pending = serde_json::from_str::<Pending>(&snapshot_json(r, 1)?).ok();
            Ok((r.get::<_, i64>(0)?, pending))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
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
            receipt: None,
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
