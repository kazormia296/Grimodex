use super::*;
use crate::server::GrimodexServer;
use grimodex_db::project_snapshots::{
    apply_project_snapshot_restore, create_project_snapshot, ApplyProjectSnapshotRestorePayload,
    CreateProjectSnapshotPayload, RestoreScope,
};

fn assert_public_chronicle_output(output: &str) {
    for private in [
        "date_origin",
        "dateOrigin",
        "app-provisional",
        "narrative_author_orders",
        "undetermined",
        "private-order",
        "narrative_temporal_constraints",
        "private-constraint",
        "private-node",
        "user-confirmed",
    ] {
        assert!(!output.contains(private), "unexpected {private}");
    }
}

fn assert_public_response(response: &CallOutcome) -> anyhow::Result<()> {
    let Ok(CallToolResponse::Complete(result)) = response else {
        panic!("chronicle tool did not complete: {response:?}");
    };
    assert_ne!(result.is_error, Some(true));
    assert_public_chronicle_output(&serde_json::to_string(result)?);
    Ok(())
}

#[tokio::test]
async fn chronicle_tools_exclude_author_orders_and_date_origin() -> anyhow::Result<()> {
    let (root, path) = test_database();
    let db = grimodex_db::Database::new(&path)?;
    let snapshot = |id: &str| {
        create_project_snapshot(
            &db,
            CreateProjectSnapshotPayload {
                project_id: "p1".into(),
                snapshot_id: id.into(),
                name: id.into(),
                description: None,
                created_at: "2026-01-01T00:00:00Z".into(),
                tree_rows: vec![],
                codex_rows: vec![],
                snippet_rows: vec![],
                version_ids: vec![],
            },
        )
    };
    snapshot("empty")?;
    db.with_conn(|conn| {
        conn.execute_batch(
            r#"INSERT INTO tree_nodes (id, project_id, node_type, title)
                   VALUES ('scene', 'p1', 'scene', 'Scene');
               INSERT INTO codex_entries (id, project_id, type, name, context_mode)
                   VALUES ('character', 'p1', 'character', 'Character', 'always');
               INSERT INTO events (id, project_id, title, start_time, start_granularity,
                                   primary_codex_id, date_origin) VALUES
                   ('e1', 'p1', 'First', 1, 'day', 'character', 'app-provisional'),
                   ('e2', 'p1', 'Second', 2, 'day', NULL, NULL),
                   ('e3', 'p1', 'Third', 3, 'day', NULL, NULL);
               INSERT INTO narrative_author_orders
                   (order_id, project_id, before_kind, before_id, after_kind, after_id, semantic_key, created_at)
                   VALUES ('private-order', 'p1', 'scene', 'scene', 'event', 'e1', 'private-order-key', 'now');
               INSERT INTO narrative_temporal_nodes
                   (id, project_id, subject_kind, subject_json, semantic_key, fingerprint, created_at, updated_at)
                   SELECT 'private-node-' || id, project_id, 'event', json_object('kind','event','eventId',id),
                          'private-node-key-' || id, 'private-node-fingerprint-' || id, 'now', 'now'
                   FROM events WHERE id IN ('e2','e3');
               INSERT INTO narrative_temporal_constraints
                   (id, project_id, kind, authority, strictness, semantic_key, fingerprint, payload_json, created_at, updated_at)
                   VALUES ('private-constraint', 'p1', 'interval-relation', 'user-confirmed', 'hard',
                           'private-constraint-key', 'private-constraint-fingerprint',
                           '{"kind":"interval-relation","authority":"user-confirmed","strictness":"hard",
                             "leftNodeId":"private-node-e2","relation":"before","rightNodeId":"private-node-e3"}',
                           'now', 'now');"#,
        )?;
        Ok(())
    })?;
    snapshot("dated")?;
    db.with_conn(|conn| {
        let payload: String = conn.query_row(
            "SELECT payload_json FROM project_snapshot_aux WHERE snapshot_id='dated' AND scope='events'",
            [],
            |row| row.get(0),
        )?;
        assert!(payload.contains("app-provisional"));
        Ok(())
    })?;

    let tools = GrimodexServer::tool_router().list_all();
    assert_public_chronicle_output(&serde_json::to_string(&tools)?);
    let server =
        || fixture_server(&path, false).with_profile_paths(Some(profile_paths(&root, "open")));
    let responses = call_tool_requests(
        server(),
        [
            req("list_events", json!({})),
            req("get_event_detail", json!({"event_id":"e1"})),
            req("get_character_timeline", json!({"codex_id":"character"})),
            req("get_chronicle_state", json!({"scene_id":"scene"})),
            req(
                "update_event",
                json!({"request_id":"edit-title","event_id":"e1","base_version":0,"title":"Edited"}),
            ),
        ],
    )
    .await;
    for (_, response) in &responses {
        assert_public_response(response)?;
    }
    assert_eq!(response_json(&responses[0].1)["events"][0]["id"], "e1");
    assert_eq!(response_json(&responses[1].1)["title"], "First");
    assert_eq!(response_json(&responses[2].1)["events"][0]["id"], "e1");
    assert_eq!(response_json(&responses[4].1)["version"], 1);

    apply_project_snapshot_restore(
        &db,
        ApplyProjectSnapshotRestorePayload {
            request_id: "restore-empty".into(),
            session_id: "session".into(),
            project_id: "p1".into(),
            snapshot_id: "empty".into(),
            scopes: vec![RestoreScope::Body],
            inserts: vec![],
        },
    )?;
    db.with_conn(|conn| {
        assert!(conn
            .prepare("SELECT 1 FROM narrative_author_orders WHERE order_id='private-order'")?
            .exists([])?);
        Ok(())
    })?;
    let restored = call_tool_requests(server(), [req("list_events", json!({}))]).await;
    assert_eq!(response_json(&restored[0].1)["events"], json!([]));
    assert_public_response(&restored[0].1)?;
    drop(db);
    std::fs::remove_dir_all(root)?;
    Ok(())
}
