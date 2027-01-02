use super::{read_feed_head_state, ExclusionReason, FeedHeadState, FeedTarget};
use crate::authorship_fields::{read_projected_field, FieldState, ProjectedField};
use rusqlite::Connection;

pub(super) enum Decision<'a> {
    Excluded(ExclusionReason),
    Unchanged,
    Ready(FeedTarget, NoteWrite<'a>),
}

pub(super) struct NoteWrite<'a> {
    project_id: &'a str,
    node_id: &'a str,
    expected: &'a str,
    next: &'a str,
}

pub(super) fn prepare<'a>(
    conn: &Connection,
    project_id: &'a str,
    node_id: &'a str,
    (expected, next): (&'a str, &'a str),
) -> anyhow::Result<Decision<'a>> {
    // 場面は本文の一致・不一致にかかわらず対象外にする。
    let is_note: bool = conn.query_row(
        "SELECT node_type = 'note' FROM tree_nodes WHERE id = ?1 AND project_id = ?2",
        [node_id, project_id],
        |row| row.get(0),
    )?;
    if !is_note {
        return Ok(Decision::Excluded(ExclusionReason::UnsupportedNode));
    }
    let field = ProjectedField::NodeContent { node_id };
    let object_key = match read_projected_field(conn, project_id, &field, expected, next)? {
        FieldState::Ready { object_key } => object_key,
        FieldState::AlreadyApplied { .. } => return Ok(Decision::Unchanged),
        FieldState::UnsupportedNode => {
            return Ok(Decision::Excluded(ExclusionReason::UnsupportedNode));
        }
        FieldState::Changed | FieldState::NotInProject => {
            anyhow::bail!("cannot project note content");
        }
    };
    if read_feed_head_state(conn, project_id, &object_key)? == FeedHeadState::Broken {
        return Ok(Decision::Excluded(ExclusionReason::ChainBroken));
    }
    let target = FeedTarget {
        object_key,
        change_kind: "content",
        changed_paths: vec!["/content".to_owned()],
    };
    Ok(Decision::Ready(
        target,
        NoteWrite {
            project_id,
            node_id,
            expected,
            next,
        },
    ))
}

impl NoteWrite<'_> {
    /// 確認と同じ取引で書く。Err の時は呼び手が取引を捨てる。
    pub(super) fn write(self, conn: &Connection) -> anyhow::Result<()> {
        anyhow::ensure!(
            !conn.is_autocommit(),
            "note projection requires a transaction"
        );
        let rows = conn.execute(
            "UPDATE tree_nodes SET content = ?1 WHERE id = ?2 AND content = ?3
               AND project_id = ?4 AND node_type = 'note'",
            [self.next, self.node_id, self.expected, self.project_id],
        )?;
        anyhow::ensure!(rows == 1, "note content changed before projection");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::authorship_feed::{write_and_append_feed_updates_in_tx, FeedAudit};
    use crate::canonical_feed_snapshots::{canonical_tree_node_snapshot, object_key_identity};
    use crate::narrative_extraction::change_feed::{
        narrative_snapshot_digest, NarrativeChangeOrigin,
    };
    use crate::scene_body::{save_scene_body_bundle, SaveSceneBodyBundlePayload};
    use crate::Database;
    use anyhow::Result;
    use serde_json::{json, Value};

    const DOC: &str =
        r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"a"}]}]}"#;
    const MARKED: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"a","marks":[{"type":"authorship","attrs":{"source":"human"}}]}]}]}"#;
    const CHANGE: (&str, &str) = (DOC, MARKED);
    const AUDIT: FeedAudit<'static> = FeedAudit {
        domain: "test",
        op_type: "test.apply",
        payload: "{}",
        session_id: "test",
        timestamp_ms: 1_700_000_000_000,
    };

    fn key() -> Value {
        json!({"kind":"component", "componentId":"tree-node:n"})
    }

    fn project() -> Result<Database> {
        let db = crate::test_support::current_schema_memory()?;
        db.with_conn(|c| {
            c.execute(
                "INSERT INTO projects (id, title) VALUES ('p','P'), ('q','Q')",
                [],
            )?;
            Ok(())
        })?;
        Ok(db)
    }

    fn fixture() -> Result<Database> {
        let db = project()?;
        db.with_conn(|c| {
            c.execute(
                "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order, content)
                 VALUES ('n','p','note','N','a0',?1), ('s','p','scene','S','a1',?1),
                        ('f','p','folder','F','a2',?1)",
                [DOC],
            )?;
            Ok(())
        })?;
        Ok(db)
    }

    fn save(db: &Database, doc: &str, base_version: Option<i64>) -> Result<()> {
        let tag = uuid::Uuid::new_v4().to_string();
        save_scene_body_bundle(
            db,
            SaveSceneBodyBundlePayload {
                scene_id: "n".into(),
                project_id: "p".into(),
                request_id: tag.clone(),
                session_id: "test".into(),
                event_uid: tag,
                origin: NarrativeChangeOrigin::Human,
                timelapse_steps: None,
                timelapse_doc_step_coverage: None,
                include_sidecars: false,
                base_version,
                updated_at: chrono::Utc::now().to_rfc3339(),
                content_json: doc.into(),
                char_count: 1,
                placed_beat_preview: None,
                unplaced_beats_doc: "[]".into(),
                unplaced_beat_preview: None,
                authorship_spans: vec![],
                foreshadow_setups: vec![],
                foreshadow_payoffs: vec![],
                foreshadow_base_versions: Default::default(),
                annotation_anchors: vec![],
                beat_mentions: vec![],
                beat_pov_overrides: vec![],
                doc_content_size: 3,
                removed_foreshadow_marks: None,
            },
        )?;
        Ok(())
    }

    fn ready(conn: &Connection) -> Result<(FeedTarget, NoteWrite<'static>)> {
        let Decision::Ready(target, write) = prepare(conn, "p", "n", CHANGE)? else {
            panic!("expected a note write");
        };
        assert_eq!(target.object_key, key());
        Ok((target, write))
    }

    fn apply(db: &Database, expected_events: usize) -> Result<()> {
        db.with_conn_mut(|conn| {
            let tx = conn.transaction()?;
            let count = || {
                tx.query_row("SELECT count(*) FROM narrative_change_events", [], |r| {
                    r.get::<_, i64>(0)
                })
            };
            let events = count()?;
            let before = tx.total_changes();
            let (target, write) = ready(&tx)?;
            assert_eq!(tx.total_changes(), before);
            let appended = write_and_append_feed_updates_in_tx(&tx, "p", &[target], &AUDIT, |c| {
                write.write(c)
            })?;
            assert_eq!(appended, expected_events);
            assert_eq!(count()?, events + expected_events as i64);
            assert_eq!(
                canonical_tree_node_snapshot(&tx, "p", "n")?["content"],
                MARKED
            );
            tx.commit()?;
            Ok(())
        })
    }

    fn latest(db: &Database) -> Result<Value> {
        let rows = db.execute(
            "SELECT * FROM narrative_change_events WHERE object_key_json = ?1 ORDER BY rowid DESC LIMIT 1",
            &[json!(key().to_string())],
            "get",
        )?;
        Ok(json!(rows[0]))
    }

    #[test]
    fn marks_change_only_content_and_next_save_continues_the_note_head() -> Result<()> {
        let db = fixture()?;
        save(&db, DOC, None)?;
        let nodes = || db.execute("SELECT * FROM tree_nodes ORDER BY id", &[], "all");
        let mut expected = nodes()?;
        let note = expected.iter_mut().find(|r| r["id"] == "n").unwrap();
        note.insert("content".into(), json!(MARKED));
        let first = latest(&db)?;
        apply(&db, 1)?;
        assert_eq!(nodes()?, expected);
        let event = latest(&db)?;
        assert_eq!(event["change_kind"], "content");
        assert_eq!(event["changed_paths_json"], r#"["/content"]"#);
        assert!(event["text_impact_json"].is_null());
        assert_eq!(event["before_digest"], first["after_digest"]);
        let after = db.with_conn(|c| canonical_tree_node_snapshot(c, "p", "n"))?;
        assert_eq!(event["after_digest"], narrative_snapshot_digest(&after)?);
        assert_eq!(event["after_version"], after["version"]);
        db.with_conn(|c| {
            let before = c.total_changes();
            assert!(matches!(prepare(c, "p", "n", CHANGE)?, Decision::Unchanged));
            assert_eq!(c.total_changes(), before);
            Ok(())
        })?;
        save(
            &db,
            &DOC.replace("\"a\"", "\"b\""),
            after["version"].as_i64(),
        )?;
        let next = latest(&db)?;
        assert_eq!(next["before_digest"], event["after_digest"]);
        assert_eq!(next["before_version"], event["after_version"]);
        Ok(())
    }

    #[test]
    fn absent_head_writes_without_appending() -> Result<()> {
        let db = fixture()?;
        apply(&db, 0)?;
        assert_eq!(
            db.with_conn(|c| read_feed_head_state(c, "p", &key()))?,
            FeedHeadState::Absent
        );
        Ok(())
    }

    #[test]
    fn broken_head_excludes_the_note() -> Result<()> {
        let db = fixture()?;
        save(&db, DOC, None)?;
        db.with_conn(|c| {
            c.execute("UPDATE tree_nodes SET title = 'other' WHERE id = 'n'", [])?;
            let before = c.total_changes();
            assert!(matches!(
                prepare(c, "p", "n", CHANGE)?,
                Decision::Excluded(ExclusionReason::ChainBroken)
            ));
            assert_eq!(c.total_changes(), before);
            Ok(())
        })
    }

    #[test]
    fn non_notes_are_excluded_and_stale_missing_or_foreign_notes_fail() -> Result<()> {
        fixture()?.with_conn(|c| {
            let before = c.total_changes();
            for id in ["s", "f"] {
                for values in [CHANGE, (DOC, DOC), ("{}", MARKED)] {
                    assert!(matches!(
                        prepare(c, "p", id, values)?,
                        Decision::Excluded(ExclusionReason::UnsupportedNode)
                    ));
                }
            }
            assert!(prepare(c, "p", "n", ("{}", MARKED)).is_err());
            assert!(prepare(c, "p", "missing", CHANGE).is_err());
            assert!(prepare(c, "q", "n", CHANGE).is_err());
            assert_eq!(c.total_changes(), before);
            Ok(())
        })
    }

    #[test]
    fn write_requires_transaction_and_expected_body() -> Result<()> {
        fixture()?.with_conn_mut(|conn| {
            let (_, write) = ready(conn)?;
            assert!(write.write(conn).is_err());
            let tx = conn.transaction()?;
            let (_, write) = ready(&tx)?;
            tx.execute("UPDATE tree_nodes SET content = '{}' WHERE id = 'n'", [])?;
            assert!(write.write(&tx).is_err());
            tx.rollback()?;
            assert_eq!(
                canonical_tree_node_snapshot(conn, "p", "n")?["content"],
                DOC
            );
            Ok(())
        })
    }

    #[test]
    fn promotion_head_is_not_a_note_target() -> Result<()> {
        let db = project()?;
        db.with_conn(|c| {
            c.execute_batch(
                "INSERT INTO map_boards (id, project_id, title) VALUES ('board','p','B');
                 INSERT INTO map_stickies (id, board_id, title, body, palette_id, color_slot)
                   VALUES ('sticky','board','N','{}','post-it-playful',0);
                 INSERT INTO map_node_positions (id, board_id, node_ref_type, sticky_id, x, y)
                   VALUES ('pos','board','sticky','sticky',10,20);",
            )?;
            Ok(())
        })?;
        crate::map_writes::apply_map_write(
            &db,
            serde_json::from_value(json!({
                "kind":"promote-sticky", "requestId":"promote", "eventUid":"promotion", "sessionId":"test",
                "origin":"human", "projectId":"p", "boardId":"board", "targetType":"note",
                "newEntityId":"n", "title":"N", "body":DOC, "positionId":"pos", "stickyId":"sticky",
                "sortOrder":"a0", "createdAt":"now", "updatedAt":"now"
            }))?,
        )?;
        let alias = json!({"kind":"component", "componentId":"map-note:n"});
        let head = || {
            db.execute(
                "SELECT * FROM narrative_change_object_heads WHERE object_identity = ?1",
                &[json!(object_key_identity(&alias)?)],
                "all",
            )
        };
        let original = head()?;
        assert_eq!(original.len(), 1);
        apply(&db, 0)?;
        assert_eq!(head()?, original);
        Ok(())
    }
}
