use super::{read_feed_head_state, ExclusionReason, FeedHeadState, FeedTarget};
use crate::authorship_fields::{read_projected_field, FieldState, ProjectedField};
use rusqlite::Connection;

pub(super) enum Decision<'a> {
    Excluded(ExclusionReason),
    Unchanged,
    Ready(FeedTarget, SnippetWrite<'a>),
}

pub(super) struct SnippetWrite<'a> {
    snippet_id: &'a str,
    expected: &'a str,
    next: &'a str,
}

pub(super) fn prepare<'a>(
    conn: &Connection,
    project_id: &str,
    snippet_id: &'a str,
    (expected, next): (&'a str, &'a str),
) -> anyhow::Result<Decision<'a>> {
    let field = ProjectedField::SnippetContent { snippet_id };
    let object_key = match read_projected_field(conn, project_id, &field, expected, next)? {
        FieldState::Ready { object_key } => object_key,
        FieldState::AlreadyApplied { .. } => return Ok(Decision::Unchanged),
        FieldState::Changed | FieldState::NotInProject | FieldState::UnsupportedNode => {
            anyhow::bail!("cannot project snippet content");
        }
    };
    // 付箋から昇格した断片も、通常の更新と同じく本体の鎖だけを扱う。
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
        SnippetWrite {
            snippet_id,
            expected,
            next,
        },
    ))
}

impl SnippetWrite<'_> {
    /// 確認と同じ取引で書く。Err の時は呼び手が取引を捨てる。
    pub(super) fn write(self, conn: &Connection) -> anyhow::Result<()> {
        anyhow::ensure!(
            !conn.is_autocommit(),
            "snippet projection requires a transaction"
        );
        let rows = conn.execute(
            "UPDATE snippets SET content = ?1 WHERE id = ?2 AND content = ?3",
            [self.next, self.snippet_id, self.expected],
        )?;
        anyhow::ensure!(rows == 1, "snippet content changed before projection");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::authorship_feed::{write_and_append_feed_updates_in_tx, FeedAudit};
    use crate::canonical_feed_snapshots::{canonical_snippet_snapshot, object_key_identity};
    use crate::narrative_extraction::change_feed::narrative_snapshot_digest;
    use crate::{domain_writes, snippet_writes, Database};
    use anyhow::Result;
    use serde_json::{json, Value};

    const PROJECT: &str = "p";
    const ID: &str = "s";
    const HTML: &str = "<p>a &amp; b</p><p>&lt;c</p>";
    const MARKED: &str = r#"<p><span data-authorship="human">a &amp; b</span></p><p><span data-authorship="ai">&lt;c</span></p>"#;
    const CHANGE: (&str, &str) = (HTML, MARKED);
    const DOC: &str =
        r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"a"}]}]}"#;
    const MARKED_DOC: &str = r#"{"type":"doc", "content":[{"type":"paragraph","content":[{"type":"text","text":"a","marks":[{"type":"authorship","attrs":{"source":"human"}}]}]}]}"#;
    const AUDIT: FeedAudit<'static> = FeedAudit {
        domain: "test",
        op_type: "test.apply",
        payload: "{}",
        session_id: "test",
        timestamp_ms: 1_700_000_000_000,
    };

    fn project() -> Result<Database> {
        let db = crate::test_support::current_schema_memory()?;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title) VALUES ('p','P'), ('q','Q')",
                [],
            )?;
            crate::narrative_extraction::ensure_scope_registry_in_tx(conn, PROJECT, "fixture")
        })?;
        Ok(db)
    }

    fn human(mut fields: Value) -> Value {
        let id = uuid::Uuid::new_v4().to_string();
        fields["requestId"] = json!(id);
        fields["eventUid"] = json!(id);
        fields["projectId"] = json!(PROJECT);
        fields["sessionId"] = json!("test");
        fields["origin"] = json!("human");
        fields["authorityRoute"] = json!("human-direct");
        fields["caller"] = json!("human-ui");
        fields["controls"] = json!([
            "runtime-policy",
            "actor-context",
            "typed-writer",
            "occ",
            "change-event",
            "change-feed"
        ]);
        fields
    }

    fn create(db: &Database, id: &str, content: &str) -> Result<()> {
        snippet_writes::create(
            db,
            serde_json::from_value(human(json!({
                "snippetId":id, "title":"T", "content":content, "tagsCache":"[\"t\"]", "contentSource":"ai"
            })))?,
        )?;
        Ok(())
    }

    fn fixture(content: &str) -> Result<Database> {
        let db = project()?;
        create(&db, ID, content)?;
        Ok(db)
    }

    fn key(id: &str) -> Value {
        json!({"kind":"component", "componentId":format!("snippet:{id}")})
    }

    fn stored(conn: &Connection, id: &str) -> Result<Value> {
        canonical_snippet_snapshot(conn, PROJECT, id)
    }

    fn usage(conn: &Connection, id: &str) -> Result<i64> {
        Ok(conn.query_row(
            "SELECT usage_count FROM snippets WHERE id = ?1",
            [id],
            |r| r.get(0),
        )?)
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

    fn assert_event(conn: &Connection, id: &str, before: &Value, path: &str) -> Result<()> {
        let (version, digest, kind, paths, impact): (i64, String, String, String, Option<String>) = conn.query_row(
            "SELECT before_version, before_digest, change_kind, changed_paths_json, text_impact_json
             FROM narrative_change_events WHERE object_key_json = ?1 ORDER BY rowid DESC LIMIT 1",
            [key(id).to_string()],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )?;
        assert_eq!(before["version"], version);
        assert_eq!(digest, narrative_snapshot_digest(before)?);
        assert_eq!(serde_json::from_str::<Value>(&paths)?, json!([path]));
        if path == "/content" {
            assert_eq!(kind, "content");
            assert_eq!(impact, None);
        }
        assert_eq!(
            read_feed_head_state(conn, PROJECT, &key(id))?,
            FeedHeadState::Continuous
        );
        Ok(())
    }

    fn apply(db: &Database, ids: &[&str], change: (&str, &str), events: usize) -> Result<()> {
        db.with_conn_mut(|conn| {
            let tx = conn.transaction()?;
            let [canonical, transactions, total] = counts(&tx)?;
            let changes = tx.total_changes();
            let mut targets = Vec::new();
            let mut writes = Vec::new();
            let mut snapshots = Vec::new();
            for &id in ids {
                let Decision::Ready(target, write) = prepare(&tx, PROJECT, id, change)? else {
                    panic!("expected a write for {id}");
                };
                assert_eq!(target.object_key, key(id));
                assert_eq!(target.change_kind, "content");
                assert_eq!(target.changed_paths, ["/content"]);
                targets.push(target);
                writes.push(write);
                snapshots.push((id, stored(&tx, id)?, usage(&tx, id)?));
            }
            assert_eq!(tx.total_changes(), changes);
            let appended =
                write_and_append_feed_updates_in_tx(&tx, PROJECT, &targets, &AUDIT, |c| {
                    writes.into_iter().try_for_each(|write| write.write(c))
                })?;
            assert_eq!(appended, events);
            let added = i64::from(events > 0);
            assert_eq!(
                counts(&tx)?,
                [
                    canonical + added,
                    transactions + added,
                    total + events as i64
                ]
            );
            for (id, mut expected, uses) in snapshots {
                if events == 0 {
                    assert_eq!(
                        read_feed_head_state(&tx, PROJECT, &key(id))?,
                        FeedHeadState::Absent
                    );
                } else {
                    assert_event(&tx, id, &expected, "/content")?;
                }
                expected["content"] = json!(change.1);
                assert_eq!(stored(&tx, id)?, expected);
                assert_eq!(usage(&tx, id)?, uses);
            }
            tx.commit()?;
            Ok(())
        })
    }

    fn update(db: &Database, id: &str, mut fields: Value, path: &str) -> Result<Value> {
        let (before, events) = db.with_conn(|c| Ok((stored(c, id)?, counts(c)?[2])))?;
        fields["snippetId"] = json!(id);
        fields["baseVersion"] = before["version"].clone();
        let receipt = snippet_writes::update(db, serde_json::from_value(human(fields))?)?;
        db.with_conn(|c| {
            assert_eq!(counts(c)?[2], events + 1);
            assert_event(c, id, &before, path)
        })?;
        Ok(receipt)
    }

    fn next_update(db: &Database, id: &str) -> Result<()> {
        update(db, id, json!({"content":"<p>next</p>"}), "/content")?;
        Ok(())
    }

    #[test]
    fn html_is_preserved_byte_for_byte_and_replay_is_unchanged() -> Result<()> {
        let db = fixture(HTML)?;
        db.with_conn(|conn| {
            conn.execute("UPDATE snippets SET usage_count = 7 WHERE id = ?1", [ID])?;
            Ok(())
        })?;
        apply(&db, &[ID], CHANGE, 1)?;
        db.with_conn(|conn| {
            let before = conn.total_changes();
            assert!(matches!(
                prepare(conn, PROJECT, ID, CHANGE)?,
                Decision::Unchanged
            ));
            assert_eq!(conn.total_changes(), before);
            Ok(())
        })?;
        next_update(&db, ID)
    }

    #[test]
    fn prose_mirror_json_is_preserved_byte_for_byte() -> Result<()> {
        let db = fixture(DOC)?;
        apply(&db, &[ID], (DOC, MARKED_DOC), 1)?;
        next_update(&db, ID)
    }

    #[test]
    fn two_snippets_share_one_transaction() -> Result<()> {
        let db = fixture(HTML)?;
        create(&db, "other", HTML)?;
        apply(&db, &[ID, "other"], CHANGE, 2)?;
        next_update(&db, ID)?;
        next_update(&db, "other")
    }

    #[test]
    fn absent_head_writes_content_only() -> Result<()> {
        let db = project()?;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO snippets (id, project_id, content) VALUES (?1, ?2, ?3)",
                [ID, PROJECT, HTML],
            )?;
            Ok(())
        })?;
        apply(&db, &[ID], CHANGE, 0)?;
        next_update(&db, ID)
    }

    #[test]
    fn broken_chain_is_excluded() -> Result<()> {
        fixture(DOC)?.with_conn(|conn| {
            conn.execute("UPDATE snippets SET content = ?1 WHERE id = ?2", [HTML, ID])?;
            let before = (stored(conn, ID)?, counts(conn)?, conn.total_changes());
            match prepare(conn, PROJECT, ID, CHANGE)? {
                Decision::Excluded(ExclusionReason::ChainBroken) => (),
                Decision::Ready(..) => panic!("Ready for a broken chain"),
                _ => panic!("expected ChainBroken"),
            }
            assert_eq!(
                (stored(conn, ID)?, counts(conn)?, conn.total_changes()),
                before
            );
            Ok(())
        })
    }

    #[test]
    fn changed_foreign_and_missing_rows_are_rejected() -> Result<()> {
        fixture(HTML)?.with_conn(|conn| {
            let before = conn.total_changes();
            assert!(prepare(conn, PROJECT, ID, (DOC, MARKED)).is_err());
            assert!(prepare(conn, "q", ID, CHANGE).is_err());
            assert!(prepare(conn, PROJECT, "missing", CHANGE).is_err());
            assert_eq!(conn.total_changes(), before);
            Ok(())
        })
    }

    #[test]
    fn stale_write_rolls_back() -> Result<()> {
        fixture(HTML)?.with_conn_mut(|conn| {
            let before = (stored(conn, ID)?, counts(conn)?);
            let tx = conn.transaction()?;
            let Decision::Ready(target, write) = prepare(&tx, PROJECT, ID, CHANGE)? else {
                panic!("expected a write");
            };
            let result =
                write_and_append_feed_updates_in_tx(&tx, PROJECT, &[target], &AUDIT, |c| {
                    c.execute("UPDATE snippets SET content = 'other' WHERE id = ?1", [ID])?;
                    write.write(c)
                });
            assert!(result.is_err(), "stale write returned {result:?}");
            assert_eq!(stored(&tx, ID)?["content"], "other");
            tx.rollback()?;
            assert_eq!((stored(conn, ID)?, counts(conn)?), before);
            Ok(())
        })
    }

    #[test]
    fn write_requires_a_transaction() -> Result<()> {
        fixture(HTML)?.with_conn(|conn| {
            let before = conn.total_changes();
            let Decision::Ready(_, write) = prepare(conn, PROJECT, ID, CHANGE)? else {
                panic!("expected a write");
            };
            let result = write.write(conn);
            assert!(result.is_err(), "autocommit write returned {result:?}");
            assert_eq!(conn.total_changes(), before);
            Ok(())
        })
    }

    fn rows(conn: &Connection, sql: &str, id: &str) -> Result<Vec<Vec<rusqlite::types::Value>>> {
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map([id], |r| {
            (0..r.as_ref().column_count()).map(|i| r.get(i)).collect()
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    #[test]
    fn sibling_and_legacy_spans_are_untouched() -> Result<()> {
        let db = fixture(HTML)?;
        create(&db, "other", HTML)?;
        let neighbors = |c: &Connection| {
            Ok([
                rows(c, "SELECT * FROM snippets WHERE id = ?1", "other")?,
                rows(
                    c,
                    "SELECT * FROM narrative_change_object_heads WHERE object_identity = ?1",
                    &object_key_identity(&key("other"))?,
                )?,
                rows(
                    c,
                    "SELECT * FROM authorship_spans WHERE snippet_id = ?1 ORDER BY id",
                    ID,
                )?,
            ])
        };
        let before = db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO authorship_spans (id, snippet_id, from_pos, to_pos, source, model)
                          VALUES ('h',?1,1,2,'human',NULL), ('a',?1,4,5,'ai','test')",
                [ID],
            )?;
            neighbors(conn)
        })?;
        assert_eq!(before.each_ref().map(Vec::len), [1, 1, 2]);
        apply(&db, &[ID], CHANGE, 1)?;
        assert_eq!(db.with_conn(neighbors)?, before);
        next_update(&db, ID)
    }

    fn undo(db: &Database, receipt: &Value) -> Result<()> {
        crate::agent_writes::agent_undo_journal_impl(
            db,
            serde_json::from_value(json!({
                "requestId":"undo", "projectId":PROJECT, "sessionId":"test", "journalId":receipt["undoJournalId"],
                "direction":"undo", "origin":"undo", "caller":"undo-redo-command", "authorityRoute":"history-replay",
                "controls":["original-transaction","journal-lineage","typed-writer","occ","change-event","change-feed"]
            }))?,
        )?;
        Ok(())
    }

    fn delete_and_undo(db: &Database) -> Result<()> {
        let before = db.with_conn(|c| stored(c, ID))?;
        let deleted = snippet_writes::delete(
            db,
            serde_json::from_value(human(json!({
                "snippetId":ID, "baseVersion":before["version"]
            })))?,
        )?;
        assert!(db
            .with_conn(|c| rows(c, "SELECT * FROM snippets WHERE id = ?1", ID))?
            .is_empty());
        undo(db, &deleted)?;
        assert_eq!(db.with_conn(|c| stored(c, ID))?["content"], MARKED);
        next_update(db, ID)
    }

    #[test]
    fn deletion_after_projection_can_be_undone() -> Result<()> {
        let db = fixture(HTML)?;
        apply(&db, &[ID], CHANGE, 1)?;
        delete_and_undo(&db)
    }

    #[test]
    fn update_before_projection_can_be_undone() -> Result<()> {
        let db = fixture(DOC)?;
        let edited = update(&db, ID, json!({"content":HTML}), "/content")?;
        apply(&db, &[ID], CHANGE, 1)?;
        undo(&db, &edited)?;
        assert_eq!(db.with_conn(|c| stored(c, ID))?["content"], DOC);
        next_update(&db, ID)
    }

    fn promoted() -> Result<Database> {
        let db = project()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO map_boards (id, project_id, title) VALUES ('board','p','B');
                 INSERT INTO map_stickies (id, board_id, title, body, palette_id, color_slot)
                   VALUES ('sticky','board','T','{}','post-it-playful',0);
                 INSERT INTO map_node_positions (id, board_id, node_ref_type, sticky_id, x, y)
                   VALUES ('pos','board','sticky','sticky',10,20);",
            )?;
            Ok(())
        })?;
        crate::map_writes::apply_map_write(
            &db,
            serde_json::from_value(json!({
                "kind":"promote-sticky", "requestId":"promote", "eventUid":"promotion", "sessionId":"test",
                "origin":"human", "projectId":PROJECT, "boardId":"board", "targetType":"snippet",
                "newEntityId":ID, "title":"T", "body":HTML, "positionId":"pos", "stickyId":"sticky",
                "createdAt":"now", "updatedAt":"now"
            }))?,
        )?;
        Ok(db)
    }

    fn map_head(db: &Database) -> Result<Vec<Vec<rusqlite::types::Value>>> {
        let alias = json!({"kind":"component", "componentId":format!("map-snippet:{ID}")});
        let head = db.with_conn(|c| {
            rows(
                c,
                "SELECT * FROM narrative_change_object_heads WHERE object_identity = ?1",
                &object_key_identity(&alias)?,
            )
        })?;
        assert_eq!(head.len(), 1);
        Ok(head)
    }

    #[test]
    fn promoted_snippet_tracks_only_its_own_key_through_scene_deletion() -> Result<()> {
        let db = promoted()?;
        let head = map_head(&db)?;
        apply(&db, &[ID], CHANGE, 0)?;
        assert_eq!(map_head(&db)?, head);
        domain_writes::tree_node_create(
            &db,
            serde_json::from_value(human(json!({
                "id":"scene", "nodeType":"scene", "title":"S", "sortOrder":"a0", "content":DOC
            })))?,
        )?;
        update(&db, ID, json!({"sceneId":"scene"}), "/sceneId")?;
        assert_eq!(map_head(&db)?, head);
        let linked = db.with_conn(|c| stored(c, ID))?;
        assert_eq!(linked["sceneId"], "scene");
        domain_writes::tree_node_delete(
            &db,
            serde_json::from_value(human(json!({"nodeId":"scene"})))?,
        )?;
        db.with_conn(|c| {
            assert!(stored(c, ID)?["sceneId"].is_null());
            assert_event(c, ID, &linked, "/sceneId")
        })?;
        assert_eq!(map_head(&db)?, head);
        Ok(())
    }

    #[test]
    fn promoted_snippet_deletion_and_undo_leave_the_map_head_untouched() -> Result<()> {
        let db = promoted()?;
        let head = map_head(&db)?;
        apply(&db, &[ID], CHANGE, 0)?;
        delete_and_undo(&db)?;
        assert_eq!(map_head(&db)?, head);
        Ok(())
    }

    #[test]
    fn promoted_snippet_unlinks_chat_only_on_its_own_key() -> Result<()> {
        let db = promoted()?;
        let head = map_head(&db)?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO chat_sessions (id, project_id) VALUES ('chat','p');
                 INSERT INTO chat_messages (id, session_id, role, content) VALUES ('msg','chat','assistant','a');
                 UPDATE snippets SET source_chat_message_id = 'msg' WHERE id = 's';",
            )?;
            Ok(())
        })?;
        apply(&db, &[ID], CHANGE, 0)?;
        let (linked, events) = db.with_conn(|c| Ok((stored(c, ID)?, counts(c)?[2])))?;
        assert_eq!(linked["sourceChatMessageId"], "msg");
        crate::chat_typed_writes::delete_messages(
            &db,
            serde_json::from_value(json!({
                "projectId":PROJECT, "sessionId":"chat", "messageIds":["msg"]
            }))?,
        )?;
        db.with_conn(|c| {
            assert!(rows(c, "SELECT * FROM chat_messages WHERE id = ?1", "msg")?.is_empty());
            assert_eq!(counts(c)?[2], events + 1);
            assert_event(c, ID, &linked, "/sourceChatMessageId")?;
            let after = stored(c, ID)?;
            assert!(after["sourceChatMessageId"].is_null());
            assert_eq!(after["content"], MARKED);
            Ok(())
        })?;
        assert_eq!(map_head(&db)?, head);
        next_update(&db, ID)
    }
}
