use super::{read_feed_head_state, ExclusionReason, FeedHeadState, FeedTarget};
use crate::authorship_fields::{read_projected_field, FieldState, ProjectedField};
use rusqlite::Connection;

/// （元の保存値、投影済みの値）。
type Values<'a> = (&'a str, &'a str);

pub(super) enum Decision<'a> {
    Excluded(ExclusionReason),
    Unchanged,
    Ready(FeedTarget, PhaseWrite<'a>),
}

pub(super) struct PhaseWrite<'a> {
    phase_id: &'a str,
    content: Option<Values<'a>>,
    summary: Option<Values<'a>>,
}

/// None は継承。親の値は投影せず、この段階の欄がまだ NULL かだけを確かめる。
pub(super) fn prepare<'a>(
    conn: &Connection,
    project_id: &str,
    phase_id: &'a str,
    content: Option<Values<'a>>,
    summary: Option<Values<'a>>,
) -> anyhow::Result<Decision<'a>> {
    if content.is_none() || summary.is_none() {
        let (content_null, summary_null): (bool, bool) = conn.query_row(
            "SELECT p.content_override IS NULL, p.summary_override IS NULL
             FROM codex_entry_phases p JOIN codex_entries e ON e.id = p.entry_id
             WHERE p.id = ?1 AND e.project_id = ?2",
            [phase_id, project_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        anyhow::ensure!(
            (content.is_some() || content_null) && (summary.is_some() || summary_null),
            "phase inheritance changed before projection"
        );
    }
    let mut write = PhaseWrite {
        phase_id,
        content: None,
        summary: None,
    };
    let mut target = None;
    for (field, path, values, slot) in [
        (
            ProjectedField::PhaseContent { phase_id },
            "/contentOverride",
            content,
            &mut write.content,
        ),
        (
            ProjectedField::PhaseSummary { phase_id },
            "/summaryOverride",
            summary,
            &mut write.summary,
        ),
    ] {
        let Some((expected, next)) = values else {
            continue;
        };
        match read_projected_field(conn, project_id, &field, expected, next)? {
            FieldState::Ready { object_key } => {
                *slot = values;
                let phase = target.get_or_insert_with(|| FeedTarget {
                    object_key,
                    change_kind: "metadata",
                    changed_paths: Vec::new(),
                });
                phase.changed_paths.push(path.to_owned());
            }
            FieldState::AlreadyApplied { .. } => continue,
            // 段階の欄では到達しない。
            FieldState::UnsupportedNode => {
                return Ok(Decision::Excluded(ExclusionReason::UnsupportedNode));
            }
            FieldState::Changed | FieldState::NotInProject => {
                anyhow::bail!("cannot project phase field {path}");
            }
        }
    }
    let Some(target) = target else {
        return Ok(Decision::Unchanged);
    };
    match read_feed_head_state(conn, project_id, &target.object_key)? {
        FeedHeadState::Broken => Ok(Decision::Excluded(ExclusionReason::ChainBroken)),
        FeedHeadState::Absent | FeedHeadState::Continuous => Ok(Decision::Ready(target, write)),
    }
}

impl PhaseWrite<'_> {
    /// 確認と同じ取引で書く。Err の時は呼び手が取引を捨てる。
    pub(super) fn write(self, conn: &Connection) -> anyhow::Result<()> {
        anyhow::ensure!(
            !conn.is_autocommit(),
            "phase projection requires a transaction"
        );
        if let Some((expected, next)) = self.content {
            let rows = conn.execute(
                "UPDATE codex_entry_phases SET content_override = ?1 WHERE id = ?2 AND content_override = ?3",
                [next, self.phase_id, expected],
            )?;
            anyhow::ensure!(rows == 1, "phase content changed before projection");
        }
        if let Some((expected, next)) = self.summary {
            let rows = conn.execute(
                "UPDATE codex_entry_phases SET summary_override = ?1 WHERE id = ?2 AND summary_override = ?3",
                [next, self.phase_id, expected],
            )?;
            anyhow::ensure!(rows == 1, "phase summary changed before projection");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_writes::agent_codex_create_impl;
    use crate::authorship_feed::{write_and_append_feed_updates_in_tx, FeedAudit};
    use crate::canonical_feed_snapshots::object_key_identity;
    use crate::codex_writes::agent_codex_mutate_impl;
    use crate::narrative_extraction::{
        change_feed::narrative_snapshot_digest, collect_phase_snapshot,
    };
    use crate::Database;
    use anyhow::Result;
    use serde_json::{json, Value};

    const PROJECT: &str = "p";
    const PHASE: &str = "phase";
    const BODY: &str =
        r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"a"}]}]}"#;
    const MARKED: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"a","marks":[{"type":"authorship","attrs":{"source":"human"}}]}]}]}"#;
    const SUMMARY: &str =
        r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"s"}]}]}"#;
    const CONTENT_CHANGE: Option<Values<'static>> = Some((BODY, MARKED));
    const SUMMARY_CHANGE: Option<Values<'static>> = Some(("s", SUMMARY));
    const CONTENT: &[&str] = &["/contentOverride"];
    const BOTH: &[&str] = &["/contentOverride", "/summaryOverride"];

    const AUDIT: FeedAudit<'static> = FeedAudit {
        domain: "test",
        op_type: "test.apply",
        payload: "{}",
        session_id: "test",
        timestamp_ms: 1_700_000_000_000,
    };

    fn key() -> Value {
        json!({"kind":"codex-phase", "phaseId":PHASE})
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

    fn fixture(content: Option<&str>, summary: Option<&str>) -> Result<Database> {
        let db = crate::test_support::current_schema_memory()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id, title) VALUES ('p', 'Test');
                 INSERT OR IGNORE INTO codex_types (id, project_id, slug, label)
                   VALUES ('t', 'p', 'character', 'A');
                 INSERT INTO codex_detail_definitions (id, project_id, type_slug, name)
                   VALUES ('d', 'p', 'character', 'D');",
            )?;
            crate::narrative_extraction::ensure_scope_registry_in_tx(conn, PROJECT, "fixture")
        })?;
        agent_codex_create_impl(
            &db,
            serde_json::from_value(json!({
                "requestId":"entry", "entryId":"e", "projectId":PROJECT, "sessionId":"test",
                "typeSlug":"character", "name":"A", "content":BODY, "summary":"s", "authorshipSpans":[]
            }))?,
        )?;
        mutate(
            &db,
            "phase.create",
            json!({
                "phaseId":PHASE, "entryId":"e", "contentOverride":content, "summaryOverride":summary,
                "detailOverrides":[{"definitionId":"d", "value":"v"}]
            }),
        )?;
        db.with_conn(|conn| {
            if let Some(summary) = summary {
                // 作成時の文書と同じ平文を旧形式で保存し、鎖の先頭は変えない。
                conn.execute(
                    "UPDATE codex_entry_phases SET summary_override = ?1 WHERE id = ?2",
                    [summary, PHASE],
                )?;
            }
            assert_eq!(
                read_feed_head_state(conn, PROJECT, &key())?,
                FeedHeadState::Continuous
            );
            Ok(())
        })?;
        Ok(db)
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

    fn stored(conn: &Connection) -> Result<(Value, String)> {
        let updated_at = conn.query_row(
            "SELECT updated_at FROM codex_entry_phases WHERE id = ?1",
            [PHASE],
            |row| row.get(0),
        )?;
        Ok((collect_phase_snapshot(conn, PHASE)?, updated_at))
    }

    fn apply(
        db: &Database,
        content: Option<Values<'_>>,
        summary: Option<Values<'_>>,
        paths: &[&str],
        events: usize,
    ) -> Result<()> {
        db.with_conn_mut(|conn| {
            let tx = conn.transaction()?;
            let before = counts(&tx)?;
            let (mut expected, updated_at) = stored(&tx)?;
            expected["contentOverride"] = json!(content.map(|(_, next)| next));
            expected["summaryOverride"] = json!(summary.map(|(_, next)| next));
            let head = read_feed_head_state(&tx, PROJECT, &key())?;
            let changes = tx.total_changes();
            let decision = prepare(&tx, PROJECT, PHASE, content, summary)?;
            assert_eq!(tx.total_changes(), changes);
            match decision {
                Decision::Unchanged => assert!(paths.is_empty()),
                Decision::Ready(target, write) => {
                    assert!(!paths.is_empty());
                    assert_eq!(target.object_key, key());
                    assert_eq!(target.change_kind, "metadata");
                    assert_eq!(target.changed_paths, paths);
                    let appended = write_and_append_feed_updates_in_tx(
                        &tx,
                        PROJECT,
                        &[target],
                        &AUDIT,
                        |c| write.write(c),
                    )?;
                    assert_eq!(appended, events);
                    if appended > 0 {
                        let recorded: String = tx.query_row(
                            "SELECT changed_paths_json FROM narrative_change_events
                             ORDER BY rowid DESC LIMIT 1",
                            [],
                            |r| r.get(0),
                        )?;
                        assert_eq!(serde_json::from_str::<Vec<String>>(&recorded)?, paths);
                    }
                }
                Decision::Excluded(_) => panic!("unexpected exclusion"),
            }
            assert_eq!(counts(&tx)?, before.map(|n| n + events as i64));
            assert_eq!(read_feed_head_state(&tx, PROJECT, &key())?, head);
            assert_eq!(stored(&tx)?, (expected, updated_at));
            tx.commit()?;
            Ok(())
        })
    }

    fn assert_next_update(db: &Database) -> Result<()> {
        let (version, digest, before) = db.with_conn(|conn| {
            let snapshot = collect_phase_snapshot(conn, PHASE)?;
            let version = snapshot["version"].as_i64().expect("phase version");
            Ok((
                version,
                narrative_snapshot_digest(&snapshot)?,
                counts(conn)?,
            ))
        })?;
        mutate(
            db,
            "phase.update",
            json!({"phaseId":PHASE, "baseVersion":version, "label":"next"}),
        )?;
        db.with_conn(|conn| {
            assert_eq!(counts(conn)?[2], before[2] + 1);
            let state: (i64, String) = conn.query_row(
                "SELECT before_version, before_digest FROM narrative_change_events
                 ORDER BY rowid DESC LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(state, (version, digest));
            Ok(())
        })
    }

    #[test]
    fn content_only_appends_one_event() -> Result<()> {
        let db = fixture(Some(BODY), Some("s"))?;
        apply(&db, CONTENT_CHANGE, Some(("s", "s")), CONTENT, 1)?;
        assert_next_update(&db)
    }

    #[test]
    fn both_fields_share_one_event() -> Result<()> {
        let db = fixture(Some(BODY), Some("s"))?;
        apply(&db, CONTENT_CHANGE, SUMMARY_CHANGE, BOTH, 1)?;
        assert_next_update(&db)
    }

    #[test]
    fn equivalent_summary_changes_storage_without_event() -> Result<()> {
        let db = fixture(Some(BODY), Some("s"))?;
        apply(
            &db,
            Some((BODY, BODY)),
            SUMMARY_CHANGE,
            &["/summaryOverride"],
            0,
        )?;
        assert_next_update(&db)
    }

    #[test]
    fn already_applied_summary_is_not_written() -> Result<()> {
        let db = fixture(Some(BODY), Some("s"))?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TEMP TRIGGER forbid_summary BEFORE UPDATE OF summary_override ON codex_entry_phases
                 BEGIN SELECT RAISE(ABORT, 'unexpected summary write'); END;",
            )?;
            Ok(())
        })?;
        apply(&db, CONTENT_CHANGE, Some(("old", "s")), CONTENT, 1)?;
        db.with_conn(|conn| Ok(conn.execute_batch("DROP TRIGGER forbid_summary")?))?;
        assert_next_update(&db)
    }

    #[test]
    fn repeated_projection_is_unchanged() -> Result<()> {
        let db = fixture(Some(BODY), Some("s"))?;
        apply(&db, CONTENT_CHANGE, SUMMARY_CHANGE, BOTH, 1)?;
        apply(&db, CONTENT_CHANGE, SUMMARY_CHANGE, &[], 0)?;
        assert_next_update(&db)
    }

    #[test]
    fn inherited_summary_stays_null() -> Result<()> {
        let db = fixture(Some(BODY), None)?;
        apply(&db, CONTENT_CHANGE, None, CONTENT, 1)?;
        assert_next_update(&db)
    }

    #[test]
    fn inherited_content_stays_null_when_summary_changes() -> Result<()> {
        let db = fixture(None, Some("s"))?;
        apply(&db, None, SUMMARY_CHANGE, &["/summaryOverride"], 0)?;
        assert_next_update(&db)?;

        // 平文も変わる時は、概要の path だけの事象になる。
        let db = fixture(None, Some("s"))?;
        apply(&db, None, Some(("s", MARKED)), &["/summaryOverride"], 1)?;
        assert_next_update(&db)
    }

    #[test]
    fn both_inherited_is_unchanged() -> Result<()> {
        let db = fixture(None, None)?;
        apply(&db, None, None, &[], 0)?;
        assert_next_update(&db)
    }

    #[test]
    fn empty_summary_is_not_inherited() -> Result<()> {
        let db = fixture(Some(BODY), Some(""))?;
        db.with_conn(|conn| {
            assert!(prepare(conn, PROJECT, PHASE, CONTENT_CHANGE, None).is_err());
            Ok(())
        })?;
        apply(&db, CONTENT_CHANGE, Some(("", "")), CONTENT, 1)?;
        assert_next_update(&db)
    }

    #[test]
    fn inheritance_mismatch_is_rejected_without_writes() -> Result<()> {
        fixture(Some(BODY), Some("s"))?.with_conn(|conn| {
            let before = conn.total_changes();
            assert!(prepare(conn, PROJECT, PHASE, CONTENT_CHANGE, None).is_err());
            assert!(prepare(conn, PROJECT, PHASE, None, SUMMARY_CHANGE).is_err());
            assert_eq!(conn.total_changes(), before);
            Ok(())
        })?;
        fixture(None, None)?.with_conn(|conn| {
            let before = conn.total_changes();
            assert!(prepare(conn, PROJECT, PHASE, CONTENT_CHANGE, None).is_err());
            assert!(prepare(conn, PROJECT, PHASE, None, SUMMARY_CHANGE).is_err());
            assert_eq!(conn.total_changes(), before);
            Ok(())
        })
    }

    #[test]
    fn changed_foreign_or_missing_phase_is_rejected_without_writes() -> Result<()> {
        fixture(Some(BODY), Some("s"))?.with_conn(|conn| {
            let before = conn.total_changes();
            assert!(prepare(conn, PROJECT, PHASE, Some(("old", MARKED)), SUMMARY_CHANGE).is_err());
            assert!(prepare(conn, PROJECT, PHASE, CONTENT_CHANGE, Some(("old", SUMMARY))).is_err());
            assert!(prepare(conn, "other", PHASE, CONTENT_CHANGE, SUMMARY_CHANGE).is_err());
            assert!(prepare(conn, PROJECT, "missing", CONTENT_CHANGE, SUMMARY_CHANGE).is_err());
            assert_eq!(conn.total_changes(), before);
            Ok(())
        })?;
        fixture(None, None)?.with_conn(|conn| {
            let before = conn.total_changes();
            assert!(prepare(conn, "other", PHASE, None, None).is_err());
            assert!(prepare(conn, PROJECT, "missing", None, None).is_err());
            assert_eq!(conn.total_changes(), before);
            Ok(())
        })
    }

    #[test]
    fn broken_chain_is_excluded_without_writes() -> Result<()> {
        fixture(Some(BODY), Some("s"))?.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_entry_phases SET content_override = 'outside' WHERE id = ?1",
                [PHASE],
            )?;
            let before = (stored(conn)?, counts(conn)?, conn.total_changes());
            assert!(matches!(
                prepare(
                    conn,
                    PROJECT,
                    PHASE,
                    Some(("outside", MARKED)),
                    SUMMARY_CHANGE
                )?,
                Decision::Excluded(ExclusionReason::ChainBroken)
            ));
            assert_eq!((stored(conn)?, counts(conn)?, conn.total_changes()), before);
            Ok(())
        })
    }

    #[test]
    fn absent_head_writes_values_only() -> Result<()> {
        let db = fixture(Some(BODY), Some("s"))?;
        db.with_conn(|conn| {
            let deleted = conn.execute(
                "DELETE FROM narrative_change_object_heads WHERE project_id = ?1 AND object_identity = ?2",
                [PROJECT, &object_key_identity(&key())?],
            )?;
            assert_eq!(deleted, 1);
            Ok(())
        })?;
        apply(&db, CONTENT_CHANGE, SUMMARY_CHANGE, BOTH, 0)?;
        assert_next_update(&db)
    }

    #[test]
    fn stale_content_stops_before_summary() -> Result<()> {
        assert_stale_write(
            "UPDATE codex_entry_phases SET content_override = 'other' WHERE id = ?1",
            "other",
            "s",
        )
    }

    #[test]
    fn stale_write_rolls_back_both_fields() -> Result<()> {
        assert_stale_write(
            "UPDATE codex_entry_phases SET summary_override = 'other' WHERE id = ?1",
            MARKED,
            "other",
        )
    }

    fn assert_stale_write(change: &str, content: &str, summary: &str) -> Result<()> {
        fixture(Some(BODY), Some("s"))?.with_conn_mut(|conn| {
            let before = (stored(conn)?, counts(conn)?);
            let tx = conn.transaction()?;
            let Decision::Ready(target, write) =
                prepare(&tx, PROJECT, PHASE, CONTENT_CHANGE, SUMMARY_CHANGE)?
            else {
                panic!("expected a write");
            };
            let result =
                write_and_append_feed_updates_in_tx(&tx, PROJECT, &[target], &AUDIT, |c| {
                    c.execute(change, [PHASE])?;
                    write.write(c)
                });
            assert!(result.is_err());
            let partial = collect_phase_snapshot(&tx, PHASE)?;
            assert_eq!(partial["contentOverride"], content);
            assert_eq!(partial["summaryOverride"], summary);
            tx.rollback()?;
            assert_eq!((stored(conn)?, counts(conn)?), before);
            Ok(())
        })
    }

    #[test]
    fn write_requires_a_transaction() -> Result<()> {
        fixture(Some(BODY), Some("s"))?.with_conn(|conn| {
            let before = conn.total_changes();
            let Decision::Ready(_, write) =
                prepare(conn, PROJECT, PHASE, CONTENT_CHANGE, SUMMARY_CHANGE)?
            else {
                panic!("expected a write");
            };
            assert!(write.write(conn).is_err());
            assert_eq!(conn.total_changes(), before);
            Ok(())
        })
    }

    #[test]
    fn child_parent_sibling_and_other_heads_are_preserved() -> Result<()> {
        let db = fixture(Some(BODY), Some("s"))?;
        mutate(
            &db,
            "phase.create",
            json!({"phaseId":"other", "entryId":"e", "contentOverride":BODY}),
        )?;
        let neighbors = |conn: &Connection| {
            let row = |sql: &str, id: &str| {
                conn.query_row(sql, [id], |r| {
                    (0..r.as_ref().column_count())
                        .map(|i| r.get(i))
                        .collect::<rusqlite::Result<Vec<rusqlite::types::Value>>>()
                })
            };
            let head = "SELECT * FROM narrative_change_object_heads WHERE object_identity = ?1";
            Ok([
                row(
                    "SELECT * FROM codex_phase_detail_overrides WHERE phase_id = ?1",
                    PHASE,
                )?,
                row("SELECT * FROM codex_entries WHERE id = ?1", "e")?,
                row("SELECT * FROM codex_entry_phases WHERE id = ?1", "other")?,
                row(
                    head,
                    &object_key_identity(&json!({"kind":"codex-entry", "entryId":"e"}))?,
                )?,
                row(
                    head,
                    &object_key_identity(&json!({"kind":"codex-phase", "phaseId":"other"}))?,
                )?,
            ])
        };
        let before = db.with_conn(neighbors)?;
        apply(&db, CONTENT_CHANGE, SUMMARY_CHANGE, BOTH, 1)?;
        assert_eq!(db.with_conn(neighbors)?, before);
        assert_next_update(&db)
    }
}
