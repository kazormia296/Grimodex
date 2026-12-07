use serde_json::{Map, Value};

pub(crate) fn check(
    node_id: &str,
    before: &Value,
    expected_fields: &Map<String, Value>,
) -> anyhow::Result<()> {
    for (field, expected) in expected_fields {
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
mod tests {
    use super::*;
    use crate::domain_writes::{tree_node_create, tree_node_patch_with_expected_fields};
    use crate::test_support::current_schema_memory;
    use serde_json::json;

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
