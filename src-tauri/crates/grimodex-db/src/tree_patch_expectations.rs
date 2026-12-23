use serde_json::{Map, Value};

pub(crate) const LIVE_SCENE_FILE_BACKED: &str = "liveSceneFileBacked";
pub(crate) const SCENE_INCARNATION_ID: &str = "sceneIncarnationId";

pub(crate) fn check(
    node_id: &str,
    before: &Value,
    expected_fields: &Map<String, Value>,
) -> anyhow::Result<()> {
    for (field, expected) in expected_fields {
        // Checked before select_tree_node so a missing target is also an OCC conflict.
        if field == LIVE_SCENE_FILE_BACKED || field == SCENE_INCARNATION_ID {
            continue;
        }
        anyhow::ensure!(
            matches!(field.as_str(), "title" | "synopsis" | "intent")
                && (expected.is_string() || expected.is_null()),
            "invalid tree node expectedFields entry '{field}'"
        );
        anyhow::ensure!(
            before.get(field) == Some(expected),
            "TREE_NODE_VERSION_MISMATCH: node '{node_id}' version conflict; expected field '{field}' differs"
        );
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::domain_writes::{
        tree_node_create, tree_node_delete, tree_node_patch_with_expected_fields,
        TreeNodePatchPayload,
    };
    use crate::test_support::current_schema_memory;
    use crate::Database;
    use serde_json::json;

    fn scene_tree(file_backed: bool) -> Database {
        let db = current_schema_memory().unwrap();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id, title) VALUES ('p1', 'One'), ('p2', 'Two');
                 INSERT INTO tree_nodes (id, project_id, parent_id, node_type) VALUES
                    ('root', 'p1', NULL, 'folder'), ('chapter', 'p1', 'root', 'folder'),
                    ('other', 'p1', NULL, 'folder'), ('foreign', 'p2', NULL, 'folder'),
                    ('s1', 'p1', 'chapter', 'scene'), ('s2', 'p1', 'other', 'scene');",
            )?;
            if file_backed {
                conn.execute(
                    "UPDATE tree_nodes SET source_uri = 'file:///a' WHERE id = 's1'",
                    [],
                )?;
            }
            crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
                conn,
                "p1",
                "s1",
                "2026-12-13T00:00:00Z",
                crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
            )?;
            Ok(())
        })
        .unwrap();
        db
    }

    fn beat_patch() -> TreeNodePatchPayload {
        serde_json::from_value(json!({
            "nodeId": "s1", "projectId": "p1", "origin": "human",
            "requestId": "patch", "sessionId": "session", "eventUid": "patch-event",
            "patch": {"unplacedBeatsDoc": "[{\"id\":\"x\"}]", "unplacedBeatPreview": "[\"x\"]"},
            "baseVersion": 0, "bumpVersion": true, "updatedAt": "2026-12-13T00:00:00Z"
        }))
        .unwrap()
    }

    fn snapshot(db: &Database) -> Vec<Map<String, Value>> {
        db.with_conn(|conn| {
            Database::execute_with_conn(
                conn,
                "SELECT *, (SELECT COUNT(*) FROM change_events) AS events,
                           (SELECT COUNT(*) FROM narrative_scene_scope_bindings) AS bindings,
                           (SELECT COUNT(*) FROM undo_journal) AS journal,
                           (SELECT COUNT(*) FROM narrative_change_transactions) AS transactions,
                           (SELECT COUNT(*) FROM narrative_change_events) AS feed,
                           (SELECT COUNT(*) FROM idempotency_requests) AS requests
                   FROM tree_nodes ORDER BY id",
                &[],
                "all",
            )
        })
        .unwrap()
    }

    fn incarnation_and_version(db: &Database, scene_id: &str, has_uri: bool) -> (String, i64) {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT b.scene_incarnation_id, t.version FROM tree_nodes t
                   JOIN narrative_scene_scope_bindings b
                     ON b.project_id = t.project_id AND b.scene_id = t.id
                  WHERE t.project_id = 'p1' AND t.id = ?1
                    AND (t.source_uri IS NOT NULL) = ?2 AND t.archived_at IS NULL",
                (scene_id, has_uri),
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .unwrap()
    }

    fn incarnation(db: &Database, scene_id: &str, has_uri: bool) -> String {
        let (id, version) = incarnation_and_version(db, scene_id, has_uri);
        assert_eq!(version, 0);
        id
    }

    pub(crate) fn assert_replaced_scene_rejects_beats(
        db: &Database,
        scene_id: &str,
        replace: impl FnOnce(),
    ) {
        let original = incarnation(db, scene_id, false);
        let mut patch = beat_patch();
        patch.node_id = scene_id.to_owned();
        replace();
        let (current, version) = incarnation_and_version(db, scene_id, false);
        assert_ne!(current, original);
        patch.base_version = Some(version);
        let before = snapshot(db);
        let expected = json!({"liveSceneFileBacked": false, "sceneIncarnationId": original});
        let result = tree_node_patch_with_expected_fields(db, patch, None, expected.as_object());
        assert_eq!(snapshot(db), before, "the stale patch must not write");
        let error = result.unwrap_err();
        assert!(error.to_string().starts_with("TREE_NODE_VERSION_MISMATCH:"));
    }

    #[test]
    fn scene_beats_reject_same_id_recreation() {
        let db = scene_tree(false);
        assert_replaced_scene_rejects_beats(&db, "s1", || {
            tree_node_delete(
                &db,
                serde_json::from_value(json!({
                    "nodeId": "s1", "projectId": "p1", "origin": "human",
                    "requestId": "delete", "sessionId": "session", "eventUid": "delete-event"
                }))
                .unwrap(),
            )
            .unwrap();
            tree_node_create(
                &db,
                serde_json::from_value(json!({
                    "id": "s1", "projectId": "p1", "parentId": "chapter", "nodeType": "scene",
                    "title": "A", "sortOrder": "a0", "origin": "human", "sessionId": "session",
                    "requestId": "recreate", "eventUid": "recreate-event"
                }))
                .unwrap(),
            )
            .unwrap();
        });
        assert_eq!(incarnation_and_version(&db, "s1", false).1, 0);
    }

    fn beat_expectations(db: &Database, file_backed: bool) -> Value {
        json!({
            "liveSceneFileBacked": file_backed,
            "sceneIncarnationId": incarnation(db, "s1", file_backed),
        })
    }

    #[test]
    fn scene_beats_reject_partial_conditions_without_writes() {
        let db = scene_tree(false);
        let before = snapshot(&db);
        for expected in [
            json!({"liveSceneFileBacked": false}),
            json!({"sceneIncarnationId": incarnation(&db, "s1", false)}),
        ] {
            let error =
                tree_node_patch_with_expected_fields(&db, beat_patch(), None, expected.as_object())
                    .unwrap_err();
            assert!(error.to_string().starts_with("TREE_NODE_VERSION_MISMATCH:"));
            assert_eq!(snapshot(&db), before);
        }
    }

    #[test]
    fn scene_beats_reject_changed_or_indeterminate_targets_without_writes() {
        for file_backed in [false, true] {
            for change in [
                "UPDATE tree_nodes SET archived_at = 'now' WHERE id = 's1'",
                "UPDATE tree_nodes SET archived_at = 'now' WHERE id = 'chapter'",
                "UPDATE tree_nodes SET archived_at = 'now' WHERE id = 'root'",
                "DELETE FROM tree_nodes WHERE id = 's1'",
                "UPDATE tree_nodes SET project_id = 'p2', parent_id = NULL WHERE id = 's1'",
                "UPDATE tree_nodes SET node_type = 'note' WHERE id = 's1'",
                "UPDATE tree_nodes SET version = 1 WHERE id = 's1'",
                "UPDATE tree_nodes SET source_uri = CASE WHEN source_uri IS NULL
                    THEN 'file:///a' ELSE 'file:///a/.mount' END WHERE id = 's1'",
                "UPDATE tree_nodes SET parent_id = 'foreign' WHERE id = 'chapter'",
                "UPDATE tree_nodes SET parent_id = 'chapter' WHERE id = 'root'",
                "UPDATE tree_nodes SET source_uri = x'ff' WHERE id = 's1'",
                "DELETE FROM narrative_scene_scope_bindings WHERE scene_id = 's1'",
                "UPDATE narrative_scene_scope_bindings SET scene_incarnation_id = x'ff'
                   WHERE scene_id = 's1'",
            ] {
                let db = scene_tree(file_backed);
                let expected = beat_expectations(&db, file_backed);
                let patch = beat_patch();
                db.with_conn(|conn| Ok(conn.execute(change, [])?)).unwrap();
                let before = snapshot(&db);
                let error =
                    tree_node_patch_with_expected_fields(&db, patch, None, expected.as_object())
                        .unwrap_err();
                assert!(
                    error.to_string().starts_with("TREE_NODE_VERSION_MISMATCH:"),
                    "{change}, file_backed={file_backed}: {error}"
                );
                assert_eq!(snapshot(&db), before, "{change}, file_backed={file_backed}");
            }
        }
    }

    #[test]
    fn scene_beats_follow_the_live_scene_across_moves_and_preserve_replay() {
        for (parent, uri, file_backed) in [
            (Some("chapter"), None, false),
            (Some("other"), Some("file:///a/.mount"), false),
            (None, Some(""), false),
            (Some("other"), Some("file:///a/.MOUNT"), true),
        ] {
            let db = scene_tree(file_backed);
            let patch = beat_patch();
            let expected = beat_expectations(&db, file_backed);
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE tree_nodes SET parent_id = ?1, sort_order = 'b0', source_uri = ?2
                       WHERE id = 's1'",
                    (parent, uri),
                )?;
                Ok(())
            })
            .unwrap();
            let save = || {
                tree_node_patch_with_expected_fields(&db, patch.clone(), None, expected.as_object())
            };
            let saved = save().unwrap();
            assert_eq!(saved["id"], "s1");
            assert_eq!(saved["version"], 1);
            assert_eq!(saved["unplacedBeatsDoc"], patch.patch["unplacedBeatsDoc"]);
            assert_eq!(
                saved["unplacedBeatPreview"],
                patch.patch["unplacedBeatPreview"]
            );
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE tree_nodes SET archived_at = 'now' WHERE id = 's1'",
                    [],
                )?;
                Ok(())
            })
            .unwrap();
            let after = snapshot(&db);
            assert!(after
                .iter()
                .filter(|row| row["id"] != "s1")
                .all(|row| row["version"] == 0 && row["unplaced_beats_doc"] == "[]"));
            assert_eq!(save().unwrap(), saved);
            assert_eq!(snapshot(&db), after);
        }
    }

    #[test]
    fn scene_beats_guard_requires_a_versioned_beats_only_patch() {
        let db = scene_tree(false);
        let before = snapshot(&db);
        for invalid in [
            json!({"baseVersion": null}),
            json!({"bumpVersion": false}),
            json!({"patch": {"title": "other"}}),
            json!({"patch": {"unplacedBeatsDoc": "[]"}}),
            json!({"patch": {"unplacedBeatsDoc": "{}", "unplacedBeatPreview": null}}),
            json!({"patch": {"unplacedBeatsDoc": "[]", "unplacedBeatPreview": null, "title": "other"}}),
        ] {
            let mut payload = serde_json::to_value(beat_patch()).unwrap();
            payload
                .as_object_mut()
                .unwrap()
                .extend(invalid.as_object().unwrap().clone());
            assert!(
                tree_node_patch_with_expected_fields(
                    &db,
                    serde_json::from_value(payload).unwrap(),
                    None,
                    beat_expectations(&db, false).as_object(),
                )
                .is_err(),
                "{invalid}"
            );
            assert_eq!(snapshot(&db), before);
        }
    }

    #[test]
    fn unguarded_beats_keep_the_version_only_contract() {
        let db = scene_tree(false);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET archived_at = 'now' WHERE id = 's1'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        let saved = crate::domain_writes::tree_node_patch(&db, beat_patch()).unwrap();
        assert_eq!(saved["version"], 1);
    }

    #[test]
    fn tree_patch_expected_fields_is_atomic_and_skips_idempotent_replay() {
        let db = current_schema_memory().unwrap();
        db.with_conn(|conn| {
            conn.execute("INSERT INTO projects (id, title) VALUES ('p1', 'One')", [])?;
            Ok(())
        })
        .unwrap();
        tree_node_create(
            &db,
            serde_json::from_value(json!({
                "id": "s1", "projectId": "p1", "nodeType": "scene",
                "title": "A", "sortOrder": "a0", "origin": "human",
                "requestId": "create", "sessionId": "session", "eventUid": "create-event"
            }))
            .unwrap(),
        )
        .unwrap();
        let snapshot = || {
            db.with_conn(|conn| {
                conn.query_row(
                    "SELECT title, synopsis, intent, version, updated_at,
                            (SELECT COUNT(*) FROM change_events),
                            (SELECT COUNT(*) FROM undo_journal),
                            (SELECT COUNT(*) FROM narrative_change_transactions),
                            (SELECT COUNT(*) FROM narrative_change_events),
                            (SELECT COUNT(*) FROM idempotency_requests)
                       FROM tree_nodes WHERE id = 's1'",
                    [],
                    |row| {
                        (0..10)
                            .map(|index| row.get::<_, rusqlite::types::Value>(index))
                            .collect::<rusqlite::Result<Vec<_>>>()
                    },
                )
                .map_err(Into::into)
            })
            .unwrap()
        };
        let patch = |expected: Value| {
            tree_node_patch_with_expected_fields(
                &db,
                serde_json::from_value(json!({
                    "nodeId": "s1", "projectId": "p1", "origin": "human",
                    "requestId": "patch", "sessionId": "session", "eventUid": "patch-event",
                    "patch": {"title": " B ", "synopsis": "", "intent": "new"},
                    "baseVersion": 0, "bumpVersion": true, "updatedAt": "2026-12-08T00:00:00Z"
                }))
                .unwrap(),
                None,
                expected.as_object(),
            )
        };

        let before = snapshot();
        let error = patch(json!({"title": "A", "synopsis": ""})).unwrap_err();
        assert!(error.to_string().contains("version conflict"));
        assert_eq!(snapshot(), before);

        let matching = json!({"title": "A", "synopsis": null, "intent": null});
        let saved = patch(matching).unwrap();
        assert_eq!(saved["title"], " B ");
        assert_eq!(saved["synopsis"], "");
        assert_eq!(saved["intent"], "new");
        assert_eq!(saved["version"], 1);

        let after = snapshot();
        let replay = patch(json!({"title": "unrelated", "intent": null})).unwrap();
        assert_eq!(replay, saved);
        assert_eq!(snapshot(), after);
    }
}
