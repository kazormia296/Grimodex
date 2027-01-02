//! A capture only crosses the bridge as an opaque string. The journal holds its
//! fingerprint, never the deleted content. All identifiers below are Native-owned.
use super::{
    ensure_board_project, ensure_project, map_component_key, map_feed_event, payload_fingerprint,
    required, Database, MapWritePayload, NarrativeChangeEventInput, NarrativeChangeOrigin,
};
use anyhow::{ensure, Result};
use rusqlite::{params_from_iter, types::Value as SqlValue, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

const BOARDS: &str = "map_boards";
const BRANCHES: &str = "map_ai_branches";
const STICKIES: &str = "map_stickies";
const POSITIONS: &str = "map_node_positions";
const EDGES: &str = "map_edges";
const FRAMES: &str = "map_frames";
const SPANS: &str = "authorship_spans";
const PINS: &str = "chat_session_pinned_codex";
const TABLES: [&str; 8] = [
    BOARDS, BRANCHES, STICKIES, POSITIONS, EDGES, FRAMES, SPANS, PINS,
];

const LINKS: [(&str, &str); 4] = [
    ("ai_branch_id", BRANCHES),
    ("sticky_id", STICKIES),
    ("from_position_id", POSITIONS),
    ("to_position_id", POSITIONS),
];

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Capture {
    project_id: String,
    board_id: String,
    rows: BTreeMap<String, Vec<Value>>,
}

#[derive(Default)]
pub(super) struct Outcome {
    pub captured: Option<String>,
    pub digest: String,
    pub events: Vec<NarrativeChangeEventInput>,
    pub skipped: usize,
    pub missing_edges: usize,
    pub branch_failed: bool,
}

fn ids(rows: &[Value]) -> Vec<&str> {
    rows.iter().filter_map(|r| r["id"].as_str()).collect()
}

impl Capture {
    fn read(
        tx: &Transaction<'_>,
        project: &str,
        board: &str,
        whole: bool,
        sticky_ids: &[&str],
        position_ids: &[&str],
    ) -> Result<Self> {
        ensure_board_project(tx, board, project)?;
        let mut rows = BTreeMap::new();
        let select = |table: &str, predicate: &str, params: &[Value]| -> Result<Vec<Value>> {
            let sql = format!("SELECT * FROM {table} WHERE {predicate} ORDER BY id");
            Ok(Database::execute_with_conn(tx, &sql, params, "all")?
                .into_iter()
                .map(Value::Object)
                .collect())
        };
        for table in [BOARDS, BRANCHES, FRAMES] {
            let predicate = if table == BOARDS {
                "id = ?1"
            } else {
                "board_id = ?1"
            };
            rows.insert(
                table.to_owned(),
                if whole {
                    select(table, predicate, &[json!(board)])?
                } else {
                    vec![]
                },
            );
        }
        let branches = json!(ids(&rows[BRANCHES]));
        // Follow the actual FK edges too, so a malformed cross-board cascade
        // is detected before DELETE rather than silently losing the other board's row.
        let stickies = select(
            STICKIES,
            "(board_id = ?1 AND (?2 OR id IN (SELECT value FROM json_each(?3))))
              OR ai_branch_id IN (SELECT value FROM json_each(?4))",
            &[
                json!(board),
                json!(whole),
                json!(sticky_ids),
                branches.clone(),
            ],
        )?;
        let sticky_keys = json!(ids(&stickies));
        let positions = select(
            POSITIONS,
            "(board_id = ?1 AND (?2 OR id IN (SELECT value FROM json_each(?3))))
              OR sticky_id IN (SELECT value FROM json_each(?4))
              OR ai_branch_id IN (SELECT value FROM json_each(?5))",
            &[
                json!(board),
                json!(whole),
                json!(position_ids),
                sticky_keys.clone(),
                branches,
            ],
        )?;
        let position_keys = json!(ids(&positions));
        if !whole {
            let found: HashSet<_> = ids(&positions).into_iter().collect();
            ensure!(
                stickies.len() == sticky_ids.len()
                    && position_ids.iter().all(|id| found.contains(id)),
                "version conflict: missing Map deletion target"
            );
        }
        for table in [SPANS, PINS] {
            rows.insert(
                table.to_owned(),
                select(
                    table,
                    "sticky_id IN (SELECT value FROM json_each(?1))",
                    std::slice::from_ref(&sticky_keys),
                )?,
            );
        }
        rows.insert(
            EDGES.to_owned(),
            select(
                EDGES,
                "(board_id = ?1 AND ?2)
              OR from_position_id IN (SELECT value FROM json_each(?3))
              OR to_position_id IN (SELECT value FROM json_each(?3))",
                &[json!(board), json!(whole), position_keys],
            )?,
        );
        rows.insert(STICKIES.to_owned(), stickies);
        rows.insert(POSITIONS.to_owned(), positions);
        Ok(Self {
            project_id: project.to_owned(),
            board_id: board.to_owned(),
            rows,
        })
    }

    fn whole(&self) -> bool {
        !self.rows[BOARDS].is_empty()
    }

    fn root_event(
        &self,
        tx: &Transaction<'_>,
        table: &str,
        row: &Value,
        restoring: bool,
        outcome: &mut Outcome,
    ) -> Result<()> {
        // Record the same root row as create-board, never a selection digest on the board.
        let kind = match table {
            BOARDS => "board",
            STICKIES if !self.whole() => "sticky",
            POSITIONS if !self.whole() => "position",
            _ => return Ok(()),
        };
        let key = map_component_key(kind, row["id"].as_str().expect("validated id"));
        let mut event = map_feed_event(
            key,
            "association",
            if restoring { "restore" } else { "delete" },
            (!restoring).then_some(row),
            restoring.then_some(row),
            vec!["/".to_string()],
        )?;
        if !restoring {
            // Legacy edits do not advance the feed. The journal fingerprint and redo
            // check use the live rows, while the event chains from the last published state.
            let identity = crate::canonical_feed_snapshots::object_key_identity(&event.object_key)?;
            if let Some((version, Some(digest))) =
                crate::narrative_extraction::change_feed::previous_event_after_state(
                    tx,
                    &self.project_id,
                    &identity,
                )?
            {
                event.before_version = version;
                event.before_digest = Some(digest);
            }
        }
        outcome.events.push(event);
        Ok(())
    }

    fn delete(&self, tx: &Transaction<'_>, outcome: &mut Outcome) -> Result<()> {
        if self.whole() {
            self.root_event(tx, BOARDS, &self.rows[BOARDS][0], false, outcome)?;
            ensure!(
                tx.execute(
                    "DELETE FROM map_boards WHERE id=?1 AND project_id=?2",
                    [&self.board_id, &self.project_id]
                )? == 1,
                "missing Map board"
            );
        } else {
            for table in [POSITIONS, STICKIES] {
                for row in &self.rows[table] {
                    self.root_event(tx, table, row, false, outcome)?;
                }
                let sql = format!("DELETE FROM {table} WHERE board_id=?1 AND id IN (SELECT value FROM json_each(?2))");
                let deleted = tx.execute(
                    &sql,
                    [
                        &self.board_id,
                        &serde_json::to_string(&ids(&self.rows[table]))?,
                    ],
                )?;
                ensure!(
                    deleted == self.rows[table].len(),
                    "version conflict: Map deletion target changed"
                );
            }
        }
        Ok(())
    }

    fn validate(
        &self,
        tx: &Transaction<'_>,
        restoring: bool,
    ) -> Result<HashSet<(&'static str, &str)>> {
        ensure!(
            self.rows.len() == TABLES.len() && TABLES.iter().all(|t| self.rows.contains_key(*t)),
            "invalid Map capture tables"
        );
        ensure_project(tx, &self.project_id)?;
        if !self.whole() {
            ensure_board_project(tx, &self.board_id, &self.project_id)?;
            ensure!(
                self.rows[BRANCHES].is_empty() && self.rows[FRAMES].is_empty(),
                "invalid selection"
            );
        } else {
            ensure!(
                self.rows[BOARDS].len() == 1 && self.rows[BOARDS][0]["id"] == self.board_id,
                "invalid captured board"
            );
        }
        let mut owned = HashSet::new();
        for table in TABLES {
            let schema = tx.prepare(&format!("SELECT * FROM {table} LIMIT 0"))?;
            let mut exists = tx.prepare(&format!("SELECT 1 FROM {table} WHERE id=?1"))?;
            for row in &self.rows[table] {
                let fields = row
                    .as_object()
                    .ok_or_else(|| anyhow::anyhow!("invalid Map row"))?;
                ensure!(
                    fields.len() == schema.column_count()
                        && schema.column_names().all(|c| fields.contains_key(c)),
                    "invalid Map capture columns"
                );
                let id = row["id"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| anyhow::anyhow!("missing Map row id"))?;
                ensure!(
                    owned.insert((table, id)) && (!restoring || !exists.exists([id])?),
                    "version conflict: Map id already exists"
                );
                if fields.contains_key("project_id") {
                    ensure!(row["project_id"] == self.project_id, "foreign Map project");
                }
                if fields.contains_key("board_id") {
                    ensure!(row["board_id"] == self.board_id, "foreign Map board");
                }
            }
        }
        let mut skip = HashSet::new();
        for table in TABLES {
            for row in &self.rows[table] {
                let id = row["id"].as_str().expect("validated id");
                for (field, query) in [
                    ("tree_node_id", "SELECT project_id FROM tree_nodes WHERE id=?1"),
                    ("codex_entry_id", "SELECT project_id FROM codex_entries WHERE id=?1"),
                    ("snippet_id", "SELECT project_id FROM snippets WHERE id=?1"),
                    ("session_id", "SELECT project_id FROM chat_sessions WHERE id=?1"),
                    ("source_chat_message_id", "SELECT s.project_id FROM chat_messages m JOIN chat_sessions s ON s.id=m.session_id WHERE m.id=?1"),
                    ("chat_msg_id", "SELECT s.project_id FROM chat_messages m JOIN chat_sessions s ON s.id=m.session_id WHERE m.id=?1"),
                ] {
                    let Some(key) = row[field].as_str() else { continue };
                    let owner = tx.prepare_cached(query)?.query_row([key], |r| r.get::<_,String>(0)).optional()?;
                    if let Some(owner) = owner { ensure!(owner == self.project_id, "foreign Map reference"); }
                    else if restoring {
                        skip.insert((table, id));
                        // Never restore text without one of its provenance spans.
                        if table == SPANS { skip.insert((STICKIES, row["sticky_id"].as_str().unwrap_or_default())); }
                    }
                }
                for (field, parent) in LINKS {
                    let Some(key) = row[field].as_str() else {
                        continue;
                    };
                    if owned.contains(&(parent, key)) {
                        continue;
                    }
                    ensure!(
                        !self.whole() && !matches!(table, SPANS | PINS),
                        "Map capture is not closed"
                    );
                    let sql = format!("SELECT board_id FROM {parent} WHERE id=?1");
                    let owner = tx
                        .prepare_cached(&sql)?
                        .query_row([key], |r| r.get::<_, String>(0))
                        .optional()?;
                    if let Some(owner) = owner {
                        ensure!(owner == self.board_id, "foreign Map endpoint");
                    } else {
                        skip.insert((table, id));
                    }
                }
                if matches!(table, SPANS | PINS) {
                    ensure!(row["sticky_id"].is_string(), "missing sticky owner");
                }
                if table == EDGES {
                    ensure!(
                        ["from_position_id", "to_position_id"]
                            .iter()
                            .any(|f| owned
                                .contains(&(POSITIONS, row[*f].as_str().unwrap_or_default()))),
                        "unrelated Map edge"
                    );
                }
            }
        }
        Ok(skip)
    }

    fn restore(&self, tx: &Transaction<'_>, outcome: &mut Outcome) -> Result<()> {
        let mut skip = self.validate(tx, true)?;
        for table in TABLES {
            let schema = tx.prepare(&format!("SELECT * FROM {table} LIMIT 0"))?;
            let cols: Vec<_> = schema.column_names().collect();
            let sql = format!(
                "INSERT INTO {table} ({}) VALUES ({})",
                cols.join(","),
                vec!["?"; cols.len()].join(",")
            );
            let mut insert = tx.prepare(&sql)?;
            for row in &self.rows[table] {
                let id = row["id"].as_str().expect("validated id");
                let blocked = LINKS.iter().any(|(field, parent)| {
                    row[*field]
                        .as_str()
                        .is_some_and(|key| skip.contains(&(*parent, key)))
                });
                if blocked || skip.contains(&(table, id)) {
                    skip.insert((table, id));
                    outcome.skipped += 1;
                    outcome.missing_edges += usize::from(table == EDGES);
                    outcome.branch_failed |= table == BRANCHES;
                    continue;
                }
                let values = cols
                    .iter()
                    .map(|c| match &row[*c] {
                        Value::Null => Ok(SqlValue::Null),
                        Value::String(s) => Ok(SqlValue::Text(s.clone())),
                        Value::Number(n) => Ok(if let Some(i) = n.as_i64() {
                            SqlValue::Integer(i)
                        } else {
                            SqlValue::Real(
                                n.as_f64()
                                    .ok_or_else(|| anyhow::anyhow!("invalid Map number"))?,
                            )
                        }),
                        _ => anyhow::bail!("invalid Map capture value"),
                    })
                    .collect::<Result<Vec<_>>>()?;
                // A branch-local constraint failure must not discard the board.
                // Collisions were checked above; storage and transaction errors stay fatal.
                if table == BRANCHES {
                    tx.execute_batch("SAVEPOINT restore_branch")?;
                }
                let inserted = insert.execute(params_from_iter(values));
                if table == BRANCHES {
                    let failed = matches!(&inserted, Ok(0))
                        || matches!(&inserted,
                        Err(rusqlite::Error::SqliteFailure(e, _)) if e.code == rusqlite::ErrorCode::ConstraintViolation
                            && !matches!(e.extended_code, rusqlite::ffi::SQLITE_CONSTRAINT_PRIMARYKEY | rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE));
                    if failed {
                        tx.execute_batch("ROLLBACK TO restore_branch; RELEASE restore_branch")?;
                        skip.insert((table, id));
                        outcome.skipped += 1;
                        outcome.branch_failed = true;
                        continue;
                    }
                    tx.execute_batch("RELEASE restore_branch")?;
                }
                ensure!(inserted? == 1, "Map row not inserted");
                self.root_event(tx, table, row, true, outcome)?;
            }
        }
        Ok(())
    }
}

pub(super) fn apply(tx: &Transaction<'_>, payload: &MapWritePayload) -> Result<Outcome> {
    let project = required(&payload.project_id, "projectId")?;
    let board = required(&payload.board_id, "boardId")?;
    let restoring = payload.kind == "restore-capture";
    let mut result = Outcome::default();
    if payload.origin == NarrativeChangeOrigin::Human && !restoring {
        let whole = required(&payload.target_type, "targetType")? == "board";
        ensure!(
            (whole || payload.target_type.as_deref() == Some("selection"))
                && whole == (payload.sticky_ids.is_empty() && payload.position_ids.is_empty())
                && payload.captured.is_none(),
            "invalid Map deletion scope"
        );
        let sticky_ids: Vec<_> = payload.sticky_ids.iter().map(String::as_str).collect();
        let position_ids: Vec<_> = payload.position_ids.iter().map(String::as_str).collect();
        let data = Capture::read(tx, project, board, whole, &sticky_ids, &position_ids)?;
        data.validate(tx, false)?;
        let encoded = serde_json::to_string(&data)?;
        result.digest = payload_fingerprint("map-capture", &encoded)?;
        result.captured = Some(encoded);
        data.delete(tx, &mut result)?;
    } else {
        ensure!(
            payload.origin
                == if restoring {
                    NarrativeChangeOrigin::Undo
                } else {
                    NarrativeChangeOrigin::Redo
                },
            "invalid Map replay"
        );
        let encoded = required(&payload.captured, "captured")?;
        result.digest = payload_fingerprint("map-capture", &encoded)?;
        let digest: String = tx.query_row(
            "SELECT json_extract(before_json, '$.targetEntity') FROM undo_journal
              WHERE id=?1 AND project_id=?2 AND entity_id=?3 AND surface='map' AND op_kind='delete-capture'",
            [required(&payload.undo_journal_id, "undoJournalId")?, project, board], |r| r.get(0),
        )?;
        ensure!(
            result.digest == digest,
            "Map capture differs from original deletion"
        );
        let data: Capture = serde_json::from_str(encoded)?;
        ensure!(
            data.project_id == project && data.board_id == board,
            "foreign Map capture"
        );
        if restoring {
            data.restore(tx, &mut result)?;
        } else {
            let current = Capture::read(
                tx,
                project,
                board,
                data.whole(),
                &ids(&data.rows[STICKIES]),
                &ids(&data.rows[POSITIONS]),
            )?;
            current.validate(tx, false)?;
            for table in TABLES {
                let original = &data.rows[table];
                let live = &current.rows[table];
                ensure!(
                    original.len() == live.len()
                        && original.iter().zip(live).all(|(old, new)| {
                            old.as_object().is_some_and(|fields| {
                                fields.iter().all(|(key, value)| {
                                    matches!(key.as_str(), "version" | "updated_at")
                                        || new[key] == *value
                                })
                            })
                        }),
                    "version conflict: Map edited after undo"
                );
            }
            current.delete(tx, &mut result)?;
            result.captured = Some(encoded.to_owned());
        }
    }
    Ok(result)
}
