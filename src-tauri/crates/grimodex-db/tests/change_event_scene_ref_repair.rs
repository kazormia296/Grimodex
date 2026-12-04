#[path = "support/release_schema_fixture.rs"]
mod release_schema_fixture;

use std::path::Path;

use grimodex_core::change_events::{append_change_events_in_tx, AppendChangeEvent};
use grimodex_core::workspace_schema::{
    has_current_schema_checkpoint_invariants, CHANGE_EVENTS_SCENE_REF_CAPTURE_SQL,
    CHANGE_EVENTS_SCENE_REF_REPAIR_ID, CHANGE_EVENTS_SCENE_REF_REPAIR_INCOMPLETE_ID,
    CHANGE_EVENTS_SCENE_REF_REPAIR_VERSION,
};
use grimodex_db::change_events::unresolved_change_event_scene_refs;
use grimodex_db::migration_supervisor::{open_or_migrate_workspace_db, WorkspaceOpenDbOutcome};
use grimodex_db::Database;
use release_schema_fixture::{latest_migration_snapshot, temp_workspace};
use rusqlite::Connection;

fn event(uid: &str, scene: Option<&str>, entity: Option<&str>, payload: &str) -> AppendChangeEvent {
    AppendChangeEvent {
        event_uid: uid.to_string(),
        scene_id: scene.map(str::to_string),
        domain: "editor".to_string(),
        op_type: "doc.step".to_string(),
        entity_type: None,
        entity_id: entity.map(str::to_string),
        payload: payload.to_string(),
        timestamp: 42,
    }
}

fn seed_workspace(
    workspace: &Path,
    seed: impl FnOnce(&Connection) -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    let db = Database::new(&workspace.join("grimodex.db"))?;
    db.migrate()?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects(id, title) VALUES ('p', 'Synthetic'), ('other', 'Synthetic');
             DROP TRIGGER change_events_scene_ref_capture;",
        )?;
        seed(conn)?;
        conn.execute_batch(CHANGE_EVENTS_SCENE_REF_CAPTURE_SQL)?;
        conn.execute(
            "DELETE FROM schema_data_migrations WHERE migration_id = ?1",
            [CHANGE_EVENTS_SCENE_REF_REPAIR_ID],
        )?;
        Ok(())
    })
}

type Evidence = (i64, String, i64, String, String, String);
type Marker = (String, i64);

fn evidence(conn: &Connection) -> anyhow::Result<Vec<Evidence>> {
    let mut stmt = conn.prepare(
        "SELECT id, event_uid, sequence, prev_hash, hash, payload FROM change_events ORDER BY id",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get(0)?,
            r.get(1)?,
            r.get(2)?,
            r.get(3)?,
            r.get(4)?,
            r.get(5)?,
        ))
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn markers(conn: &Connection) -> anyhow::Result<Vec<Marker>> {
    let mut stmt = conn.prepare(
        "SELECT migration_id, contract_version FROM schema_data_migrations
          WHERE migration_id IN (?1, ?2) ORDER BY migration_id",
    )?;
    let rows = stmt.query_map(
        (
            CHANGE_EVENTS_SCENE_REF_REPAIR_ID,
            CHANGE_EVENTS_SCENE_REF_REPAIR_INCOMPLETE_ID,
        ),
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn assert_ref(
    conn: &Connection,
    uid: &str,
    scene_id: Option<&str>,
    scene_ref: Option<&str>,
) -> anyhow::Result<()> {
    let actual: (Option<String>, Option<String>) = conn.query_row(
        "SELECT scene_id, scene_ref FROM change_events WHERE project_id = 'p' AND event_uid = ?1",
        [uid],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(
        (actual.0.as_deref(), actual.1.as_deref()),
        (scene_id, scene_ref),
        "{uid}"
    );
    Ok(())
}

#[test]
fn same_schema_open_repairs_all_candidate_sources_and_keeps_chain_evidence() -> anyhow::Result<()> {
    let workspace = temp_workspace("scene-ref-repair");
    let removed = [
        ("entity", Some("entity"), "{}"),
        (
            "nested-payload",
            None,
            r#"{"unrelated-key":[{"deep":"nested-payload"}]}"#,
        ),
        ("feed-key", None, "{}"),
        ("undo-entity", None, "{}"),
        ("undo-root", None, "{}"),
        ("undo-node", None, "{}"),
        ("delete-id", None, "{}"),
        ("delete-array", None, "{}"),
        ("pool-undo", None, "{}"),
        ("trash", None, "{}"),
        ("snapshot-node", None, "{}"),
        ("snapshot-snippet", None, "{}"),
        ("old-version", None, "{}"),
        ("editor-state", None, "{}"),
        ("chat-capture", None, "{}"),
        ("current-tree", None, "{}"),
        ("current-note", Some("current-note"), "{}"),
        ("foreign-live", Some("foreign-live"), "{}"),
        ("published-root", None, "{}"),
        ("published-child", None, "{}"),
        ("published-scene", None, "{}"),
        ("missing", None, "malformed JSON"),
        ("foreign-pool", None, "{}"),
    ];
    seed_workspace(&workspace, |conn| {
        for (scene, _, _) in removed {
            let project = if scene == "foreign-live" {
                "other"
            } else {
                "p"
            };
            conn.execute(
                "INSERT INTO tree_nodes(id, project_id, node_type) VALUES (?1, ?2, 'scene')",
                (scene, project),
            )?;
        }
        let mut events = removed
            .iter()
            .map(|&(scene, entity, payload)| event(scene, Some(scene), entity, payload))
            .collect::<Vec<_>>();
        events.push(event("original-null", None, Some("entity"), "{}"));
        events.push(AppendChangeEvent {
            op_type: "tree.node.delete".to_string(),
            ..event(
                "deletion",
                None,
                None,
                r#"{"id":"delete-id","deletedIds":["delete-array"]}"#,
            )
        });
        // Published releases (v0.4.6 to v2.0.10) named the deletion rows differently.
        events.push(AppendChangeEvent {
            domain: "grid".to_string(),
            op_type: "node.delete".to_string(),
            entity_type: Some("node".to_string()),
            ..event(
                "published-node-deletion",
                None,
                Some("published-root"),
                r#"{"rootId":"published-root","deletedIds":["published-child"],"partialFailure":false,"prevActiveSceneId":""}"#,
            )
        });
        events.push(AppendChangeEvent {
            domain: "grid".to_string(),
            op_type: "scene.delete".to_string(),
            entity_type: Some("scene".to_string()),
            ..event(
                "published-scene-deletion",
                None,
                Some("published-scene"),
                r#"{"id":"published-scene"}"#,
            )
        });
        // Core's historical writer allowed a scene FK owned by another project.
        append_change_events_in_tx(conn, "p", "synthetic", &events)?;
        conn.execute_batch(
            "INSERT INTO narrative_change_transactions
                 (id, project_id, request_id, source_domain, source_change_event_uid,
                  source_change_event_sequence, cause_kind, origin, payload_digest, created_at)
             VALUES ('tx', 'p', 'req', 'editor', 'feed-key', 3, 'forward',
                     'human', 'digest', datetime('now'));
             INSERT INTO narrative_change_events
                 (id, project_id, transaction_id, canonical_change_event_uid, canonical_sequence,
                  event_ordinal, object_key_json, change_kind, mutation_kind, changed_paths_json, occurred_at)
             VALUES ('feed', 'p', 'tx', 'feed-key', 3, 0,
                     '{\"kind\":\"scene\",\"sceneId\":\"feed-key\"}', 'content', 'update', '[]', datetime('now'));
             INSERT INTO undo_journal
                 (id, project_id, surface, entity_kind, entity_id, op_kind, before_json,
                  base_version, result_version, change_event_uid)
             VALUES ('ue', 'p', 'tree', 'scene', 'undo-entity', 'delete', 'malformed', 0, 1, 'undo-entity'),
                    ('ur', 'p', 'tree', 'scene', 'decoy', 'delete', '{\"rootId\":\"undo-root\"}', 0, 1, 'undo-root'),
                    ('un', 'p', 'tree', 'scene', 'decoy', 'delete',
                     '{\"nodes\":[\"not-an-object\",{\"id\":\"undo-node\"}]}', 0, 1, 'undo-node'),
                    ('up', 'p', 'tree', 'scene', 'pool-undo', 'delete', NULL, 0, 1, NULL),
                    ('uf', 'other', 'tree', 'scene', 'foreign-pool', 'delete', NULL, 0, 1, 'foreign-pool');
             INSERT INTO trash_items
                 (id, project_id, kind, sub_kind, preview_text, payload, char_count, deleted_at)
             VALUES ('trash-item', 'p', 'item', 'scene', '', '{\"originalId\":\"trash\"}', 0, datetime('now')),
                    ('bad-trash', 'p', 'item', 'scene', '', 'malformed', 0, datetime('now'));
             INSERT INTO project_snapshots(id, project_id, name) VALUES ('snapshot', 'p', 'Synthetic');
             INSERT INTO project_snapshot_tree_nodes(snapshot_id, node_id, node_type, title, sort_order)
             VALUES ('snapshot', 'snapshot-node', 'scene', 'Synthetic', 'a');
             INSERT INTO project_snapshot_snippets(snapshot_id, snippet_id, title, scene_id)
             VALUES ('snapshot', 'snippet', 'Synthetic', 'snapshot-snippet');
             INSERT INTO content_versions(id, entity_type, entity_id, content, version_number)
             VALUES ('version', 'scene', 'old-version', '{}', 1);
             INSERT INTO project_snapshot_entries(snapshot_id, version_id) VALUES ('snapshot', 'version');
             INSERT INTO state_snapshots
                 (project_id, domain, entity_type, entity_id, anchor_sequence, anchor_timestamp, payload, created_at)
             VALUES ('p', 'editor', 'scene', 'editor-state', 0, 0, '{}', 0);
             INSERT INTO chat_sessions(id, project_id) VALUES ('chat', 'p');
             INSERT INTO chat_messages(id, session_id, role, content) VALUES ('message', 'chat', 'user', '{}');
             INSERT INTO nir1_generation_message_versions
                 (id, project_id, session_id, message_id, origin, body_digest, created_at_ms)
             VALUES ('message-version', 'p', 'chat', 'message', 'human', 'digest', 0);
             INSERT INTO nir1_chat_input_captures
                 (capture_id, project_id, chat_session_id, scene_id, submission_id, submission_digest,
                  message_id, message_version_id, owner_json, state, created_at_ms)
             VALUES ('capture', 'p', 'chat', 'chat-capture', 'submission',
                     'sha256:' || hex(zeroblob(32)), 'message', 'message-version', '{}', 'closed', 0);
             DELETE FROM tree_nodes;
             INSERT INTO tree_nodes(id, project_id, node_type) VALUES
                 ('current-tree', 'p', 'scene'), ('current-note', 'p', 'note'),
                 ('foreign-live', 'other', 'scene');",
        )?;
        Ok(())
    })?;
    let path = workspace.join("grimodex.db");
    let before = evidence(&Connection::open(&path)?)?;
    assert!(!has_current_schema_checkpoint_invariants(
        &Connection::open(&path)?
    )?);
    let outcome = open_or_migrate_workspace_db(&workspace)?;
    let WorkspaceOpenDbOutcome::Migrated {
        opened,
        from_schema,
        to_schema,
        ..
    } = outcome
    else {
        panic!("expected shadow migration, got {outcome:?}");
    };
    assert_eq!(
        (from_schema, to_schema),
        (grimodex_core::SCHEMA_VERSION, grimodex_core::SCHEMA_VERSION)
    );
    assert_eq!(
        evidence(&Connection::open(latest_migration_snapshot(&workspace))?)?,
        before
    );
    opened.database.with_conn(|conn| {
        assert!(has_current_schema_checkpoint_invariants(conn)?);
        assert_eq!(evidence(conn)?, before);
        assert_eq!(
            markers(conn)?,
            [(
                CHANGE_EVENTS_SCENE_REF_REPAIR_ID.to_string(),
                CHANGE_EVENTS_SCENE_REF_REPAIR_VERSION,
            )]
        );
        for (scene, _, _) in removed {
            match scene {
                // A note is a node of the project too, and the writer takes it.
                "current-tree" | "current-note" => assert_ref(conn, scene, Some(scene), None)?,
                "missing" | "foreign-pool" => assert_ref(conn, scene, None, None)?,
                _ => assert_ref(conn, scene, None, Some(scene))?,
            }
        }
        assert_ref(conn, "original-null", None, None)?;
        let total_changes = conn.total_changes();
        let unresolved = vec![
            (Some("p".to_string()), Some(22)),
            (Some("p".to_string()), Some(23)),
        ];
        assert_eq!(unresolved_change_event_scene_refs(conn)?, unresolved);
        assert_eq!(unresolved_change_event_scene_refs(conn)?, unresolved);
        assert_eq!(conn.total_changes(), total_changes);
        Ok(())
    })?;
    drop(opened);
    let read_only = Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    assert_eq!(unresolved_change_event_scene_refs(&read_only)?.len(), 2);
    drop(read_only);
    assert!(matches!(
        open_or_migrate_workspace_db(&workspace)?,
        WorkspaceOpenDbOutcome::Ready { .. }
    ));
    Ok(())
}

#[test]
fn unreadable_candidates_and_rows_do_not_stop_repair() -> anyhow::Result<()> {
    let workspace = temp_workspace("scene-ref-unreadable");
    seed_workspace(&workspace, |conn| {
        conn.execute_batch(
            "INSERT INTO tree_nodes(id, project_id, node_type) VALUES
                 ('unreadable', 'p', 'scene'), ('linked', 'p', 'scene'),
                 ('pool', 'p', 'scene'), ('other-scene', 'other', 'scene');",
        )?;
        append_change_events_in_tx(
            conn,
            "p",
            "synthetic",
            &[
                event("unreadable", Some("unreadable"), Some("unreadable"), "{}"),
                event("linked", Some("linked"), None, r#"{"x":"\ud800"}"#),
                event("pool", Some("pool"), None, "{}"),
            ],
        )?;
        append_change_events_in_tx(
            conn,
            "other",
            "synthetic",
            &[event(
                "other",
                Some("other-scene"),
                Some("other-scene"),
                "{}",
            )],
        )?;
        conn.execute_batch(
            r#"INSERT INTO undo_journal
                 (id, project_id, surface, entity_kind, entity_id, op_kind, before_json,
                  base_version, result_version, change_event_uid)
             VALUES ('undo', 'p', 'tree', 'scene', CAST(x'EDA080' AS TEXT), 'delete',
                     '{"rootId":"linked"}', 0, 1, 'linked');
             INSERT INTO trash_items
                 (id, project_id, kind, sub_kind, preview_text, payload, char_count, deleted_at)
             VALUES ('bad-trash', 'p', 'item', 'scene', '', '{"originalId":"\ud800"}', 0, datetime('now')),
                    ('pool-trash', 'p', 'item', 'scene', '', '{"originalId":"pool"}', 0, datetime('now'));
             UPDATE change_events SET payload = CAST(x'EDA080' AS TEXT)
              WHERE project_id = 'p' AND event_uid = 'unreadable';
             DELETE FROM tree_nodes;"#,
        )?;
        Ok(())
    })?;
    let outcome = open_or_migrate_workspace_db(&workspace)?;
    let WorkspaceOpenDbOutcome::Migrated { opened, .. } = outcome else {
        panic!("expected shadow migration, got {outcome:?}");
    };
    opened.database.with_conn(|conn| {
        assert_eq!(
            markers(conn)?,
            [(
                CHANGE_EVENTS_SCENE_REF_REPAIR_ID.to_string(),
                CHANGE_EVENTS_SCENE_REF_REPAIR_VERSION,
            )]
        );
        assert_ref(conn, "unreadable", None, None)?;
        assert_ref(conn, "linked", None, Some("linked"))?;
        assert_ref(conn, "pool", None, Some("pool"))?;
        let other: (Option<String>, Option<String>) = conn.query_row(
            "SELECT scene_id, scene_ref FROM change_events WHERE project_id = 'other' AND event_uid = 'other'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(other, (None, Some("other-scene".into())));
        assert_eq!(
            unresolved_change_event_scene_refs(conn)?,
            [(Some("p".to_owned()), Some(1))]
        );
        Ok(())
    })?;
    Ok(())
}
