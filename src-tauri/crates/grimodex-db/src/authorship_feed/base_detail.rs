use super::{read_feed_head_state, ExclusionReason, FeedHeadState, FeedTarget};
use crate::authorship_fields::{read_projected_field, FieldState, ProjectedField};
use crate::codex_writes::json_pointer_segment;
use rusqlite::Connection;

pub(super) enum Decision<'a> {
    Excluded(ExclusionReason),
    Unchanged,
    Ready(FeedTarget, DetailWrite<'a>),
}

pub(super) struct DetailWrite<'a> {
    value_id: &'a str,
    expected: &'a str,
    next: &'a str,
}

/// None は保存値が NULL の欄。Some は（元の保存値、投影済みの値）。
pub(super) fn prepare<'a>(
    conn: &Connection,
    project_id: &str,
    value_id: &'a str,
    values: Option<(&'a str, &'a str)>,
) -> anyhow::Result<Decision<'a>> {
    let Some((expected, next)) = values else {
        let is_null: bool = conn.query_row(
            "SELECT v.value IS NULL FROM codex_detail_values v
             JOIN codex_entries e ON e.id = v.entry_id
             JOIN codex_detail_definitions d ON d.id = v.definition_id
             WHERE v.id = ?1 AND e.project_id = ?2 AND d.project_id = ?2",
            [value_id, project_id],
            |row| row.get(0),
        )?;
        anyhow::ensure!(is_null, "detail value is no longer null");
        return Ok(Decision::Unchanged);
    };
    let field = ProjectedField::CodexDetailValue { value_id };
    let object_key = match read_projected_field(conn, project_id, &field, expected, next)? {
        FieldState::Ready { object_key } => object_key,
        FieldState::AlreadyApplied { .. } => return Ok(Decision::Unchanged),
        // 詳細の値では到達しない。
        FieldState::UnsupportedNode => {
            return Ok(Decision::Excluded(ExclusionReason::UnsupportedNode));
        }
        FieldState::Changed | FieldState::NotInProject => {
            anyhow::bail!("cannot project codex detail value");
        }
    };
    let (definition_id, field_type): (String, String) = conn.query_row(
        "SELECT d.id, d.field_type FROM codex_detail_values v
         JOIN codex_detail_definitions d ON d.id = v.definition_id WHERE v.id = ?1",
        [value_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    // 選択値や参照先の ID を文書にすると選択が外れる。
    if field_type != "text" {
        return Ok(Decision::Excluded(ExclusionReason::NotTextField));
    }
    if read_feed_head_state(conn, project_id, &object_key)? == FeedHeadState::Broken {
        return Ok(Decision::Excluded(ExclusionReason::ChainBroken));
    }
    let target = FeedTarget {
        object_key,
        change_kind: "metadata",
        changed_paths: vec![format!("/details/{}", json_pointer_segment(&definition_id))],
    };
    Ok(Decision::Ready(
        target,
        DetailWrite {
            value_id,
            expected,
            next,
        },
    ))
}

impl DetailWrite<'_> {
    /// 確認と同じ取引で書く。Err の時は呼び手が取引を捨てる。
    pub(super) fn write(self, conn: &Connection) -> anyhow::Result<()> {
        anyhow::ensure!(
            !conn.is_autocommit(),
            "detail projection requires a transaction"
        );
        let rows = conn.execute(
            "UPDATE codex_detail_values SET value = ?1 WHERE id = ?2 AND value = ?3",
            [self.next, self.value_id, self.expected],
        )?;
        anyhow::ensure!(rows == 1, "detail value changed before projection");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_writes::agent_codex_create_impl;
    use crate::authorship_feed::{write_and_append_feed_updates_in_tx, FeedAudit};
    use crate::canonical_feed_snapshots::{canonical_codex_detail_snapshot, object_key_identity};
    use crate::codex_writes::agent_codex_mutate_impl;
    use crate::narrative_extraction::change_feed::narrative_snapshot_digest;
    use crate::Database;
    use anyhow::Result;
    use serde_json::{json, Value};

    const PROJECT: &str = "p";
    const ENTRY: &str = "e:1";
    const DEF: &str = "d/~x";
    const PATH: &str = "/details/d~1~0x";
    // ゴミ箱の復元が作る ID と同じ、`:` を含む形。
    const ID: &str = "restored-detail:e:0";
    const DOC: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"a","marks":[{"type":"bold"}]}]},{"type":"paragraph","content":[{"type":"text","text":"b"}]}]}"#;
    const MARKED: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"a","marks":[{"type":"bold"},{"type":"authorship","attrs":{"source":"human"}}]}]},{"type":"paragraph","content":[{"type":"text","text":"b","marks":[{"type":"authorship","attrs":{"source":"ai"}}]}]}]}"#;
    const CHANGE: Option<(&str, &str)> = Some((DOC, MARKED));
    const AUDIT: FeedAudit<'static> = FeedAudit {
        domain: "test",
        op_type: "test.apply",
        payload: "{}",
        session_id: "test",
        timestamp_ms: 1_700_000_000_000,
    };

    fn key() -> Value {
        json!({"kind":"codex-detail-value", "valueId":ID})
    }

    fn mutate(db: &Database, operation: &str, mut fields: Value) -> Result<()> {
        fields["operation"] = json!(operation);
        fields["projectId"] = json!(PROJECT);
        fields["requestId"] = json!(uuid::Uuid::new_v4().to_string());
        fields["eventUid"] = json!(uuid::Uuid::new_v4().to_string());
        fields["sessionId"] = json!("test");
        fields["origin"] = json!("human");
        fields["surface"] = json!("manual");
        agent_codex_mutate_impl(db, serde_json::from_value(fields)?)?;
        Ok(())
    }

    fn parents() -> Result<Database> {
        let db = crate::test_support::current_schema_memory()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id, title) VALUES ('p', 'Test');
                 INSERT OR IGNORE INTO codex_types (id, project_id, slug, label)
                   VALUES ('t', 'p', 'character', 'A');",
            )?;
            crate::narrative_extraction::ensure_scope_registry_in_tx(conn, PROJECT, "fixture")
        })?;
        agent_codex_create_impl(
            &db,
            serde_json::from_value(json!({
                "requestId":"entry", "entryId":ENTRY, "projectId":PROJECT, "sessionId":"test",
                "typeSlug":"character", "name":"A", "content":DOC, "summary":"s", "authorshipSpans":[]
            }))?,
        )?;
        mutate(
            &db,
            "detail.definition.create",
            json!({"definitionId":DEF, "typeSlug":"character", "name":"D"}),
        )?;
        Ok(db)
    }

    fn fixture(value: Option<&str>) -> Result<Database> {
        let db = parents()?;
        mutate(
            &db,
            "detail.value.upsert",
            json!({
                "entryId":ENTRY, "definitionId":DEF, "valueId":ID, "value":value
            }),
        )?;
        Ok(db)
    }

    fn stored(conn: &Connection) -> Result<Value> {
        canonical_codex_detail_snapshot(conn, PROJECT, ENTRY, DEF)
    }

    fn counts(conn: &Connection) -> Result<[i64; 3]> {
        Ok(conn.query_row(
            "SELECT (SELECT count(*) FROM change_events),
                    (SELECT count(*) FROM narrative_change_transactions),
                    (SELECT count(*) FROM narrative_change_events)",
            [],
            |r| Ok([r.get(0)?, r.get(1)?, r.get(2)?]),
        )?)
    }

    fn assert_event(conn: &Connection, before: &Value) -> Result<()> {
        let (object, paths, version, digest): (String, String, i64, String) = conn.query_row(
            "SELECT object_key_json, changed_paths_json, before_version, before_digest
             FROM narrative_change_events ORDER BY rowid DESC LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
        assert_eq!(serde_json::from_str::<Value>(&object)?, key());
        assert_eq!(serde_json::from_str::<Value>(&paths)?, json!([PATH]));
        assert_eq!(before["version"], version);
        assert_eq!(digest, narrative_snapshot_digest(before)?);
        Ok(())
    }

    fn apply(db: &Database, old: &str, next: &str, events: usize) -> Result<()> {
        db.with_conn_mut(|conn| {
            let tx = conn.transaction()?;
            let before = counts(&tx)?;
            let mut expected = stored(&tx)?;
            let head = read_feed_head_state(&tx, PROJECT, &key())?;
            let changes = tx.total_changes();
            let Decision::Ready(target, write) = prepare(&tx, PROJECT, ID, Some((old, next)))?
            else {
                panic!("expected a write");
            };
            assert_eq!(tx.total_changes(), changes);
            assert_eq!(target.object_key, key());
            assert_eq!(target.change_kind, "metadata");
            assert_eq!(target.changed_paths, [PATH]);
            let appended =
                write_and_append_feed_updates_in_tx(&tx, PROJECT, &[target], &AUDIT, |c| {
                    write.write(c)
                })?;
            assert_eq!(appended, events);
            assert_eq!(counts(&tx)?, before.map(|n| n + events as i64));
            if events == 1 {
                assert_event(&tx, &expected)?;
            }
            expected["value"] = json!(next);
            assert_eq!(stored(&tx)?, expected);
            assert_eq!(read_feed_head_state(&tx, PROJECT, &key())?, head);
            tx.commit()?;
            Ok(())
        })
    }

    fn assert_next_upsert(db: &Database) -> Result<()> {
        let (before, events) = db.with_conn(|conn| Ok((stored(conn)?, counts(conn)?[2])))?;
        mutate(
            db,
            "detail.value.upsert",
            json!({
                "entryId":ENTRY, "definitionId":DEF, "baseVersion":before["version"], "value":"next"
            }),
        )?;
        db.with_conn(|conn| {
            assert_eq!(counts(conn)?[2], events + 1);
            assert_event(conn, &before)
        })
    }

    #[test]
    fn marked_document_uses_value_id_and_escaped_definition_path() -> Result<()> {
        let db = fixture(Some(DOC))?;
        apply(&db, DOC, MARKED, 1)?;
        db.with_conn(|conn| {
            let before = conn.total_changes();
            assert!(matches!(
                prepare(conn, PROJECT, ID, CHANGE)?,
                Decision::Unchanged
            ));
            assert_eq!(conn.total_changes(), before);
            Ok(())
        })?;
        assert_next_upsert(&db)
    }

    #[test]
    fn same_plain_text_in_document_appends_an_event() -> Result<()> {
        let db = fixture(Some("a"))?;
        apply(
            &db,
            "a",
            r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"a"}]}]}"#,
            1,
        )?;
        assert_next_upsert(&db)
    }

    #[test]
    fn null_and_empty_stay_distinct() -> Result<()> {
        for value in [None, Some("")] {
            let db = fixture(value)?;
            db.with_conn(|conn| {
                let before = conn.total_changes();
                assert!(matches!(
                    prepare(conn, PROJECT, ID, value.map(|s| (s, s)))?,
                    Decision::Unchanged
                ));
                if value.is_none() {
                    assert!(prepare(conn, PROJECT, ID, Some(("", MARKED))).is_err());
                }
                assert_eq!(conn.total_changes(), before);
                assert_eq!(stored(conn)?["value"], json!(value));
                Ok(())
            })?;
            assert_next_upsert(&db)?;
        }
        Ok(())
    }

    #[test]
    fn none_rejects_a_stored_value() -> Result<()> {
        fixture(Some(""))?.with_conn(|conn| {
            let before = conn.total_changes();
            assert!(
                prepare(conn, PROJECT, ID, None).is_err(),
                "accepted empty string as NULL"
            );
            assert_eq!(conn.total_changes(), before);
            Ok(())
        })
    }

    #[test]
    fn changed_missing_and_foreign_values_are_rejected() -> Result<()> {
        fixture(Some(DOC))?.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id, title) VALUES ('q','Other');
                 INSERT OR IGNORE INTO codex_types (id, project_id, slug, label) VALUES ('u','q','character','B');
                 INSERT INTO codex_entries (id, project_id, type, name, content, summary)
                   VALUES ('other','q','character','B','b','s');
                 INSERT INTO codex_detail_definitions (id, project_id, type_slug, name)
                   VALUES ('other','q','character','D');
                 INSERT INTO codex_detail_values (id, entry_id, definition_id, value)
                   VALUES ('entry','other','d/~x','a'), ('def','e:1','other','a');",
            )?;
            let before = conn.total_changes();
            for id in [ID, "missing", "entry", "def"] {
                assert!(prepare(conn, PROJECT, id, Some(("a", MARKED))).is_err());
            }
            assert_eq!(conn.total_changes(), before);
            conn.execute(
                "UPDATE codex_detail_values SET value = NULL WHERE id IN ('entry','def')",
                [],
            )?;
            let before = conn.total_changes();
            for id in ["missing", "entry", "def"] {
                assert!(prepare(conn, PROJECT, id, None).is_err());
            }
            assert_eq!(conn.total_changes(), before);
            Ok(())
        })
    }

    fn change_type(db: &Database, field_type: &str, version: i64) -> Result<()> {
        mutate(
            db,
            "detail.definition.update",
            json!({
                "definitionId":DEF, "fieldType":field_type, "baseVersion":version
            }),
        )
    }

    fn assert_non_text(conn: &Connection) -> Result<()> {
        let before = (stored(conn)?, counts(conn)?, conn.total_changes());
        match prepare(conn, PROJECT, ID, CHANGE)? {
            Decision::Excluded(ExclusionReason::NotTextField) => (),
            Decision::Ready(..) => panic!("Ready for a non-text field"),
            _ => panic!("expected NotTextField"),
        }
        assert!(matches!(
            prepare(conn, PROJECT, ID, Some((DOC, DOC)))?,
            Decision::Unchanged
        ));
        assert_eq!((stored(conn)?, counts(conn)?, conn.total_changes()), before);
        Ok(())
    }

    #[test]
    fn non_text_fields_are_excluded() -> Result<()> {
        for kind in ["dropdown", "codex_reference"] {
            let db = fixture(Some(DOC))?;
            change_type(&db, kind, 0)?;
            db.with_conn(assert_non_text)?;
        }
        Ok(())
    }

    fn rows(conn: &Connection, sql: &str, id: &str) -> Result<Vec<Vec<rusqlite::types::Value>>> {
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map([id], |r| {
            (0..r.as_ref().column_count()).map(|i| r.get(i)).collect()
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    #[test]
    fn legacy_spans_survive_projection_and_type_round_trip() -> Result<()> {
        for round_trip in [false, true] {
            let db = fixture(Some(DOC))?;
            let spans = |conn: &Connection| {
                rows(
                    conn,
                    "SELECT * FROM authorship_spans WHERE detail_value_id = ?1 ORDER BY id",
                    ID,
                )
            };
            let before = db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO authorship_spans (id, detail_value_id, from_pos, to_pos, source, model)
                       VALUES ('h',?1,1,2,'human',NULL), ('a',?1,4,5,'ai','test')",
                    [ID],
                )?;
                Ok((stored(conn)?, spans(conn)?))
            })?;
            assert_eq!(before.1.len(), 2);
            if round_trip {
                change_type(&db, "dropdown", 0)?;
                db.with_conn(assert_non_text)?;
                change_type(&db, "text", 1)?;
                assert_eq!(db.with_conn(stored)?, before.0);
                assert_eq!(db.with_conn(spans)?, before.1);
            }
            apply(&db, DOC, MARKED, 1)?;
            assert_eq!(db.with_conn(spans)?, before.1);
            assert_next_upsert(&db)?;
        }
        Ok(())
    }

    #[test]
    fn broken_chain_is_excluded() -> Result<()> {
        fixture(Some("old"))?.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_detail_values SET value = ?1 WHERE id = ?2",
                [DOC, ID],
            )?;
            let before = (stored(conn)?, counts(conn)?, conn.total_changes());
            match prepare(conn, PROJECT, ID, CHANGE)? {
                Decision::Excluded(ExclusionReason::ChainBroken) => (),
                Decision::Ready(..) => panic!("Ready for a broken chain"),
                _ => panic!("expected ChainBroken"),
            }
            assert_eq!((stored(conn)?, counts(conn)?, conn.total_changes()), before);
            Ok(())
        })
    }

    #[test]
    fn absent_head_writes_value_only() -> Result<()> {
        let db = parents()?;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_detail_values (id, entry_id, definition_id, value)
                 VALUES (?1, ?2, ?3, ?4)",
                [ID, ENTRY, DEF, DOC],
            )?;
            assert_eq!(
                read_feed_head_state(conn, PROJECT, &key())?,
                FeedHeadState::Absent
            );
            Ok(())
        })?;
        apply(&db, DOC, MARKED, 0)?;
        assert_next_upsert(&db)
    }

    #[test]
    fn stale_write_rolls_back() -> Result<()> {
        fixture(Some(DOC))?.with_conn_mut(|conn| {
            let before = (stored(conn)?, counts(conn)?);
            let tx = conn.transaction()?;
            let Decision::Ready(target, write) = prepare(&tx, PROJECT, ID, CHANGE)? else {
                panic!("expected a write");
            };
            let result =
                write_and_append_feed_updates_in_tx(&tx, PROJECT, &[target], &AUDIT, |c| {
                    c.execute(
                        "UPDATE codex_detail_values SET value = 'other' WHERE id = ?1",
                        [ID],
                    )?;
                    write.write(c)
                });
            assert!(result.is_err(), "stale write returned {result:?}");
            assert_eq!(stored(&tx)?["value"], "other");
            tx.rollback()?;
            assert_eq!((stored(conn)?, counts(conn)?), before);
            Ok(())
        })
    }

    #[test]
    fn write_requires_a_transaction() -> Result<()> {
        fixture(Some(DOC))?.with_conn(|conn| {
            let before = conn.total_changes();
            let Decision::Ready(_, write) = prepare(conn, PROJECT, ID, CHANGE)? else {
                panic!("expected a write");
            };
            assert!(write.write(conn).is_err());
            assert_eq!(conn.total_changes(), before);
            Ok(())
        })
    }

    #[test]
    fn override_entry_sibling_definition_and_heads_are_preserved() -> Result<()> {
        let db = fixture(Some(DOC))?;
        mutate(
            &db,
            "detail.definition.create",
            json!({"definitionId":"other", "typeSlug":"character", "name":"E"}),
        )?;
        mutate(
            &db,
            "detail.value.upsert",
            json!({"entryId":ENTRY, "definitionId":"other", "valueId":"sibling", "value":"s"}),
        )?;
        mutate(
            &db,
            "phase.create",
            json!({
                "phaseId":"phase", "entryId":ENTRY, "detailOverrides":[{"definitionId":DEF, "value":"override"}]
            }),
        )?;
        let neighbors = |conn: &Connection| {
            let head = |key: Value| {
                rows(
                    conn,
                    "SELECT * FROM narrative_change_object_heads WHERE object_identity = ?1",
                    &object_key_identity(&key)?,
                )
            };
            Ok([
                rows(
                    conn,
                    "SELECT * FROM codex_phase_detail_overrides WHERE definition_id = ?1",
                    DEF,
                )?,
                rows(conn, "SELECT * FROM codex_entries WHERE id = ?1", ENTRY)?,
                rows(
                    conn,
                    "SELECT * FROM codex_detail_values WHERE id = ?1",
                    "sibling",
                )?,
                rows(
                    conn,
                    "SELECT * FROM codex_detail_definitions WHERE id = ?1",
                    DEF,
                )?,
                head(json!({"kind":"codex-phase", "phaseId":"phase"}))?,
                head(json!({"kind":"codex-entry", "entryId":ENTRY}))?,
                head(json!({"kind":"codex-detail-value", "valueId":"sibling"}))?,
                head(json!({"kind":"codex-detail-definition", "definitionId":DEF}))?,
            ])
        };
        let before = db.with_conn(neighbors)?;
        assert!(before.iter().all(|rows| rows.len() == 1));
        apply(&db, DOC, MARKED, 1)?;
        assert_eq!(db.with_conn(neighbors)?, before);
        assert_next_upsert(&db)
    }
}
