use super::{read_feed_head_state, ExclusionReason, FeedHeadState, FeedTarget};
use crate::agent_writes::is_file_backed_scene;
use crate::authorship_fields::{read_projected_field, FieldState, ProjectedField};
use rusqlite::Connection;

pub(super) enum Decision<'a> {
    Excluded(ExclusionReason),
    Unchanged,
    Ready(FeedTarget, SceneWrite<'a>),
}

pub(super) struct SceneWrite<'a> {
    node_id: &'a str,
    expected: &'a str,
    next: &'a str,
}

pub(super) fn prepare<'a>(
    conn: &Connection,
    project_id: &str,
    node_id: &'a str,
    (expected, next): (&'a str, &'a str),
) -> anyhow::Result<Decision<'a>> {
    let field = ProjectedField::NodeContent { node_id };
    let object_key = match read_projected_field(conn, project_id, &field, expected, next)? {
        FieldState::Ready { object_key } => object_key,
        FieldState::AlreadyApplied { .. } => return Ok(Decision::Unchanged),
        FieldState::UnsupportedNode => {
            return Ok(Decision::Excluded(ExclusionReason::UnsupportedNode));
        }
        FieldState::Changed | FieldState::NotInProject => {
            anyhow::bail!("cannot project scene content");
        }
    };
    anyhow::ensure!(
        object_key.get("kind").and_then(serde_json::Value::as_str) == Some("scene"),
        "expected a scene for content projection"
    );
    let source_uri: Option<String> = conn.query_row(
        "SELECT source_uri FROM tree_nodes WHERE id = ?1 AND project_id = ?2",
        [node_id, project_id],
        |row| row.get(0),
    )?;
    if is_file_backed_scene(source_uri.as_deref()) {
        return Ok(Decision::Excluded(ExclusionReason::FileBacked));
    }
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
        SceneWrite {
            node_id,
            expected,
            next,
        },
    ))
}

impl SceneWrite<'_> {
    /// 確認と同じ取引で書く。Err の時は呼び手が取引を捨てる。
    pub(super) fn write(self, conn: &Connection) -> anyhow::Result<()> {
        anyhow::ensure!(
            !conn.is_autocommit(),
            "scene projection requires a transaction"
        );
        let rows = conn.execute(
            "UPDATE tree_nodes SET content = ?1 WHERE id = ?2 AND content = ?3",
            [self.next, self.node_id, self.expected],
        )?;
        anyhow::ensure!(rows == 1, "scene content changed before projection");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::authorship_feed::{codex_entry, write_and_append_feed_updates_in_tx, FeedAudit};
    use crate::canonical_feed_snapshots::canonical_scene_snapshot;
    use crate::narrative_extraction::change_feed::{
        narrative_snapshot_digest, scene_text_impact, NarrativeChangeOrigin,
    };
    use crate::scene_body::{save_scene_body_bundle, SaveSceneBodyBundlePayload};
    use crate::{trash_bin, Database};
    use anyhow::Result;
    use serde_json::{json, Value};

    const PROJECT: &str = "p";
    const DOC: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"a","marks":[{"type":"bold"}]}]},{"type":"paragraph","content":[{"type":"text","text":"b"}]}]}"#;
    const MARKED: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"a","marks":[{"type":"bold"},{"type":"authorship","attrs":{"source":"human"}}]}]},{"type":"paragraph","content":[{"type":"text","text":"b","marks":[{"type":"authorship","attrs":{"source":"ai"}}]}]}]}"#;
    const CHANGE: (&str, &str) = (DOC, MARKED);
    const AUDIT: FeedAudit<'static> = FeedAudit {
        domain: "test",
        op_type: "test.apply",
        payload: "{}",
        session_id: "test",
        timestamp_ms: 1_700_000_000_000,
    };

    fn key(id: &str) -> Value {
        json!({"kind":"scene", "sceneId":id})
    }

    fn fixture() -> Result<Database> {
        let db = crate::test_support::current_schema_memory()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id, title) VALUES ('p','P'), ('q','Q');
                 INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
                   VALUES ('s','p','scene','S','a0'), ('t','p','scene','T','a1'),
                          ('f','p','folder','F','a2'), ('n','p','note','N','a3');",
            )?;
            crate::narrative_extraction::ensure_scope_registry_in_tx(conn, PROJECT, "fixture")?;
            for id in ["s", "t"] {
                crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
                    conn,
                    PROJECT,
                    id,
                    "2026-01-01T00:00:00Z",
                    crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
                )?;
            }
            Ok(())
        })?;
        Ok(db)
    }

    fn save(db: &Database, id: &str, doc: &str, base_version: Option<i64>) -> Result<()> {
        let tag = uuid::Uuid::new_v4().to_string();
        save_scene_body_bundle(
            db,
            SaveSceneBodyBundlePayload {
                scene_id: id.into(),
                project_id: PROJECT.into(),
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
                char_count: 2,
                placed_beat_preview: Some("x".into()),
                unplaced_beats_doc: r#"[{"text":"z"}]"#.into(),
                unplaced_beat_preview: Some("z".into()),
                authorship_spans: vec![],
                foreshadow_setups: vec![],
                foreshadow_payoffs: vec![],
                foreshadow_base_versions: Default::default(),
                annotation_anchors: vec![],
                beat_mentions: vec![],
                beat_pov_overrides: vec![],
                doc_content_size: 0,
                removed_foreshadow_marks: None,
            },
        )?;
        Ok(())
    }

    fn saved() -> Result<Database> {
        let db = fixture()?;
        save(&db, "s", DOC, None)?;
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

    fn latest(db: &Database, object: Value) -> Result<Value> {
        let rows = db.execute(
            "SELECT * FROM narrative_change_events
             WHERE object_key_json = ?1 ORDER BY rowid DESC LIMIT 1",
            &[json!(object.to_string())],
            "get",
        )?;
        Ok(json!(rows[0]))
    }

    fn assert_next_save(db: &Database, id: &str) -> Result<()> {
        let before = db.with_conn(|c| canonical_scene_snapshot(c, PROJECT, id))?;
        let version = before["version"].as_i64().unwrap();
        save(db, id, &DOC.replace("\"a\"", "\"x\""), Some(version))?;
        let event = latest(db, key(id))?;
        assert_eq!(event["before_version"], version);
        assert_eq!(event["before_digest"], narrative_snapshot_digest(&before)?);
        Ok(())
    }

    fn ready<'a>(
        conn: &Connection,
        id: &'a str,
        values: (&'a str, &'a str),
    ) -> Result<(FeedTarget, SceneWrite<'a>)> {
        let Decision::Ready(target, write) = prepare(conn, PROJECT, id, values)? else {
            panic!("expected a scene write");
        };
        assert_eq!(target.object_key, key(id));
        Ok((target, write))
    }

    fn apply(
        db: &Database,
        scenes: &[(&str, (&str, &str))],
        with_entry: bool,
        events: i64,
    ) -> Result<()> {
        db.with_conn_mut(|conn| {
            let tx = conn.transaction()?;
            let [changes, transactions, previous] = counts(&tx)?;
            let start = tx.total_changes();
            let (mut targets, writes): (Vec<_>, Vec<_>) = scenes
                .iter()
                .map(|&(id, values)| ready(&tx, id, values))
                .collect::<Result<Vec<_>>>()?
                .into_iter()
                .unzip();
            let summary: String;
            let entry = if with_entry {
                summary = tx.query_row(
                    "SELECT summary FROM codex_entries WHERE id = 'e'",
                    [],
                    |r| r.get(0),
                )?;
                let codex_entry::Decision::Ready(target, write, _) =
                    codex_entry::prepare(&tx, PROJECT, "e", CHANGE, (&summary, &summary))?
                else {
                    panic!("expected a codex write");
                };
                targets.push(target);
                Some(write)
            } else {
                None
            };
            assert_eq!(tx.total_changes(), start);
            let appended =
                write_and_append_feed_updates_in_tx(&tx, PROJECT, &targets, &AUDIT, |c| {
                    for write in writes {
                        write.write(c)?;
                    }
                    if let Some(write) = entry {
                        write.write(c)?;
                    }
                    Ok(())
                })?;
            assert_eq!(appended as i64, events);
            let batch = i64::from(events > 0);
            assert_eq!(
                counts(&tx)?,
                [changes + batch, transactions + batch, previous + events]
            );
            for &(id, (_, next)) in scenes {
                assert_eq!(canonical_scene_snapshot(&tx, PROJECT, id)?["content"], next);
                let expected = if events == 0 {
                    FeedHeadState::Absent
                } else {
                    FeedHeadState::Continuous
                };
                assert_eq!(read_feed_head_state(&tx, PROJECT, &key(id))?, expected);
            }
            tx.commit()?;
            Ok(())
        })
    }

    #[test]
    fn marks_update_only_content_and_repeat_is_unchanged() -> Result<()> {
        let db = saved()?;
        let nodes = || db.execute("SELECT * FROM tree_nodes ORDER BY id", &[], "all");
        let scopes = || {
            db.execute(
                "SELECT * FROM narrative_scene_scope_bindings ORDER BY scene_id",
                &[],
                "all",
            )
        };
        let mut expected = nodes()?;
        let bindings = scopes()?;
        assert!(!bindings.is_empty());
        let row = expected.iter_mut().find(|r| r["id"] == "s").unwrap();
        assert_ne!(row["unplaced_beats_doc"], "[]");
        row.insert("content".into(), json!(MARKED));
        apply(&db, &[("s", CHANGE)], false, 1)?;
        assert_eq!(nodes()?, expected);
        assert_eq!(scopes()?, bindings);
        let event = latest(&db, key("s"))?;
        assert_eq!(event["change_kind"], "content");
        assert_eq!(event["changed_paths_json"], r#"["/content"]"#);
        assert!(event["structural_impact_json"].is_null());
        db.with_conn(|conn| {
            let before = conn.total_changes();
            assert!(matches!(
                prepare(conn, PROJECT, "s", CHANGE)?,
                Decision::Unchanged
            ));
            assert_eq!(conn.total_changes(), before);
            Ok(())
        })?;
        assert_next_save(&db, "s")
    }

    fn impact(event: &Value) -> Result<Value> {
        let raw = &event["text_impact_json"];
        assert!(raw.is_string(), "text_impact_json = {raw}");
        Ok(serde_json::from_str(raw.as_str().unwrap())?)
    }

    #[test]
    fn marks_change_storage_but_not_canonical_text() -> Result<()> {
        let db = saved()?;
        apply(&db, &[("s", CHANGE)], false, 1)?;
        let text = impact(&latest(&db, key("s"))?)?;
        assert!(text["oldCanonicalDigest"].is_string());
        assert_eq!(text["oldCanonicalDigest"], text["newCanonicalDigest"]);
        assert_ne!(text["oldStorageDigest"], text["newStorageDigest"]);
        assert_next_save(&db, "s")
    }

    #[test]
    fn mixed_batch_has_impact_only_for_scene() -> Result<()> {
        let db = saved()?;
        crate::agent_writes::agent_codex_create_impl(
            &db,
            serde_json::from_value(json!({
                "requestId":"create", "entryId":"e", "projectId":PROJECT, "sessionId":"test",
                "typeSlug":"character", "name":"E", "content":DOC, "summary":"s", "authorshipSpans":[]
            }))?,
        )?;
        apply(&db, &[("s", CHANGE)], true, 2)?;
        let scene = latest(&db, key("s"))?;
        let entry = latest(&db, json!({"kind":"codex-entry","entryId":"e"}))?;
        assert_eq!(scene["transaction_id"], entry["transaction_id"]);
        impact(&scene)?;
        assert!(entry["text_impact_json"].is_null());
        assert_next_save(&db, "s")
    }

    #[test]
    fn scene_impacts_follow_keys_in_either_order() -> Result<()> {
        let old = DOC.replace("\"a\"", "\"c\"");
        let new = MARKED.replace("\"a\"", "\"c\"");
        let mut scenes = [("s", CHANGE), ("t", (old.as_str(), new.as_str()))];
        for _ in 0..2 {
            let db = saved()?;
            save(&db, "t", &old, None)?;
            apply(&db, &scenes, false, 2)?;
            for (id, (before, after)) in scenes {
                let expected = scene_text_impact(
                    Some(&json!({"content":before})),
                    Some(&json!({"content":after})),
                )?;
                assert_eq!(impact(&latest(&db, key(id))?)?, expected.unwrap());
                assert_next_save(&db, id)?;
            }
            scenes.reverse();
        }
        Ok(())
    }

    #[test]
    fn absent_head_writes_without_appending() -> Result<()> {
        let db = fixture()?;
        db.with_conn(|c| {
            c.execute("UPDATE tree_nodes SET content = ?1 WHERE id = 's'", [DOC])?;
            Ok(())
        })?;
        apply(&db, &[("s", CHANGE)], false, 0)?;
        assert_next_save(&db, "s")
    }

    #[test]
    fn restored_scene_continues_its_scene_head() -> Result<()> {
        let db = saved()?;
        let body = db.with_conn(|c| canonical_scene_snapshot(c, PROJECT, "s"))?;
        trash_bin::create(
            &db,
            serde_json::from_value(json!({
                "id":"item", "projectId":PROJECT, "kind":"structure-item", "subKind":"scene",
                "previewText":"ab", "isInteresting":true, "charCount":2,
                "payload":json!({"title":"S", "body":body["content"], "charCount":2}).to_string()
            }))?,
        )?;
        let restored = trash_bin::restore(
            &db,
            serde_json::from_value(json!({
                "requestId":"restore", "sessionId":"test", "projectId":PROJECT, "itemId":"item"
            }))?,
        )?;
        let id = &restored.new_id;
        assert_eq!(
            db.with_conn(|c| read_feed_head_state(c, PROJECT, &key(id)))?,
            FeedHeadState::Continuous
        );
        apply(&db, &[(id, CHANGE)], false, 1)?;
        assert_next_save(&db, id)
    }

    #[test]
    fn broken_head_excludes_scene() -> Result<()> {
        saved()?.with_conn(|conn| {
            conn.execute("UPDATE tree_nodes SET content = '{}' WHERE id = 's'", [])?;
            let before = conn.total_changes();
            match prepare(conn, PROJECT, "s", ("{}", MARKED))? {
                Decision::Excluded(ExclusionReason::ChainBroken) => (),
                Decision::Ready(..) => panic!("expected ChainBroken, got Ready"),
                _ => panic!("expected ChainBroken"),
            }
            assert_eq!(conn.total_changes(), before);
            Ok(())
        })
    }

    #[test]
    fn file_backed_excludes_only_pending_changes() -> Result<()> {
        fixture()?.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET source_uri = 'file:scene', content = ?1 WHERE id = 's'",
                [DOC],
            )?;
            let before = conn.total_changes();
            assert!(matches!(
                prepare(conn, PROJECT, "s", (DOC, DOC))?,
                Decision::Unchanged
            ));
            match prepare(conn, PROJECT, "s", CHANGE)? {
                Decision::Excluded(ExclusionReason::FileBacked) => (),
                Decision::Ready(..) => panic!("expected FileBacked, got Ready"),
                _ => panic!("expected FileBacked"),
            }
            assert_eq!(conn.total_changes(), before);
            Ok(())
        })
    }

    #[test]
    fn note_is_an_error() -> Result<()> {
        fixture()?.with_conn(|conn| {
            let before = conn.total_changes();
            match prepare(conn, PROJECT, "n", ("{}", MARKED)) {
                Err(_) => (),
                Ok(Decision::Ready(..)) => panic!("expected Err, got Ready"),
                _ => panic!("expected Err"),
            }
            assert_eq!(conn.total_changes(), before);
            Ok(())
        })
    }

    #[test]
    fn folder_is_excluded_and_stale_foreign_or_missing_rows_fail() -> Result<()> {
        saved()?.with_conn(|conn| {
            let before = conn.total_changes();
            assert!(matches!(
                prepare(conn, PROJECT, "f", CHANGE)?,
                Decision::Excluded(ExclusionReason::UnsupportedNode)
            ));
            assert!(prepare(conn, PROJECT, "s", ("{}", MARKED)).is_err());
            assert!(prepare(conn, "q", "s", CHANGE).is_err());
            assert!(prepare(conn, PROJECT, "missing", CHANGE).is_err());
            assert_eq!(conn.total_changes(), before);
            Ok(())
        })
    }

    #[test]
    fn stale_write_rolls_back() -> Result<()> {
        saved()?.with_conn_mut(|conn| {
            let before = counts(conn)?;
            let tx = conn.transaction()?;
            let (target, write) = ready(&tx, "s", CHANGE)?;
            let result =
                write_and_append_feed_updates_in_tx(&tx, PROJECT, &[target], &AUDIT, |c| {
                    c.execute("UPDATE tree_nodes SET content = '{}' WHERE id = 's'", [])?;
                    let result = write.write(c);
                    assert!(result.is_err(), "stale write returned {result:?}");
                    result
                });
            assert!(result.is_err());
            tx.rollback()?;
            assert_eq!(counts(conn)?, before);
            assert_eq!(
                canonical_scene_snapshot(conn, PROJECT, "s")?["content"],
                DOC
            );
            Ok(())
        })
    }

    #[test]
    fn write_rejects_autocommit() -> Result<()> {
        saved()?.with_conn(|conn| {
            let before = conn.total_changes();
            let (_, write) = ready(conn, "s", CHANGE)?;
            assert!(write.write(conn).is_err());
            assert_eq!(conn.total_changes(), before);
            Ok(())
        })
    }
}
