//! Gate A2 release-shaped migration fixtures.
//!
//! These tests stamp the last *public* Release marker (v2.0.10 / Schema 2) on
//! the published seed SQL — not the rolling PREVIOUS_COMPATIBLE_* bookkeeping
//! constant — so the shadow migration path proves the real user upgrade route.

#[path = "support/release_schema_fixture.rs"]
mod release_schema_fixture;

use std::fs;

use grimodex_core::{LAST_PUBLIC_RELEASE_SCHEMA_VERSION, SCHEMA_VERSION};
use grimodex_db::migration_supervisor::{self, WorkspaceOpenDbOutcome};
use grimodex_db::Database;
use serde_json::Value;

use release_schema_fixture::{
    assert_previous_release_fixture_shape, assert_previous_release_snapshot_rows,
    assert_release_fixture_rows, latest_migration_snapshot, seed_previous_release_workspace,
    temp_workspace,
};

fn rebuild_table_for_v40(
    conn: &rusqlite::Connection,
    table: &str,
    fk_replacements: &[(&str, &str)],
) -> anyhow::Result<()> {
    let original_sql: String = conn.query_row(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name=?1",
        [table],
        |row| row.get(0),
    )?;
    let columns_start = original_sql
        .find('(')
        .ok_or_else(|| anyhow::anyhow!("table DDL for {table} has no columns"))?;
    let legacy_table = format!("{table}_v40_fixture");
    let mut legacy_sql = format!(
        "CREATE TABLE \"{legacy_table}\"{}",
        &original_sql[columns_start..]
    );
    for (current_fk, legacy_fk) in fk_replacements {
        anyhow::ensure!(original_sql.matches(current_fk).count() == 1);
        legacy_sql = legacy_sql.replacen(current_fk, legacy_fk, 1);
    }

    let indexes = {
        let mut statement = conn.prepare(
            "SELECT sql FROM sqlite_master
              WHERE type='index' AND tbl_name=?1 AND sql IS NOT NULL ORDER BY name",
        )?;
        let indexes = statement
            .query_map([table], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        indexes
    };
    let columns = {
        let mut statement = conn.prepare(&format!("PRAGMA table_info(\"{table}\")"))?;
        let columns = statement
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<Result<Vec<_>, _>>()?;
        columns
    };
    let column_list = columns
        .iter()
        .map(|column| format!("\"{}\"", column.replace('\"', "\"\"")))
        .collect::<Vec<_>>()
        .join(", ");
    conn.execute_batch(&legacy_sql)?;
    conn.execute_batch(&format!(
        "INSERT INTO \"{legacy_table}\" (rowid, {column_list})
         SELECT rowid, {column_list} FROM \"{table}\";
         DROP TABLE \"{table}\";
         ALTER TABLE \"{legacy_table}\" RENAME TO \"{table}\";"
    ))?;
    for index in indexes {
        conn.execute_batch(&index)?;
    }
    Ok(())
}

fn shape_populated_v40_workspace(conn: &rusqlite::Connection) -> anyhow::Result<()> {
    let triggers = {
        let mut statement = conn.prepare(
            "SELECT name, sql FROM sqlite_master
              WHERE type='trigger' AND sql IS NOT NULL ORDER BY name",
        )?;
        let triggers = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        triggers
    };
    conn.execute_batch("PRAGMA foreign_keys=OFF;")?;
    for (name, _) in &triggers {
        conn.execute_batch(&format!("DROP TRIGGER \"{}\";", name.replace('\"', "\"\"")))?;
    }

    rebuild_table_for_v40(
        conn,
        "codex_entries",
        &[(
            "REFERENCES chat_messages(id) ON DELETE RESTRICT",
            "REFERENCES chat_messages(id) ON DELETE SET NULL",
        )],
    )?;
    rebuild_table_for_v40(
        conn,
        "snippets",
        &[(
            "REFERENCES chat_messages(id) ON DELETE RESTRICT",
            "REFERENCES chat_messages(id) ON DELETE SET NULL",
        )],
    )?;
    rebuild_table_for_v40(
        conn,
        "nir1_chat_input_captures",
        &[
            (
                "REFERENCES projects(id) ON DELETE RESTRICT",
                "REFERENCES projects(id) ON DELETE CASCADE",
            ),
            (
                "REFERENCES chat_sessions(id) ON DELETE RESTRICT",
                "REFERENCES chat_sessions(id) ON DELETE CASCADE",
            ),
            (
                "REFERENCES chat_messages(id) ON DELETE RESTRICT",
                "REFERENCES chat_messages(id) ON DELETE CASCADE",
            ),
        ],
    )?;

    for (name, sql) in triggers {
        if !matches!(
            name.as_str(),
            "nir1_chat_input_capture_project_delete"
                | "nir1_chat_input_capture_session_delete"
                | "nir1_chat_input_capture_message_delete"
                | "chat_message_source_provenance_delete"
        ) {
            conn.execute_batch(&sql)?;
        }
    }
    conn.execute_batch("PRAGMA foreign_keys=ON; PRAGMA user_version=40;")?;
    let schema_version: i32 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
    let (capture_cascades, source_set_nulls, legacy_triggers): (i64, i64, i64) = conn.query_row(
        "SELECT
            (SELECT count(*) FROM pragma_foreign_key_list('nir1_chat_input_captures')
              WHERE on_delete='CASCADE'
                AND (\"from\" IN ('project_id','chat_session_id','message_id'))),
            (SELECT count(*) FROM pragma_foreign_key_list('codex_entries')
              WHERE \"from\"='source_chat_message_id' AND on_delete='SET NULL')
            +
            (SELECT count(*) FROM pragma_foreign_key_list('snippets')
              WHERE \"from\"='source_chat_message_id' AND on_delete='SET NULL'),
            (SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name IN (
                'nir1_chat_input_capture_project_delete',
                'nir1_chat_input_capture_session_delete',
                'nir1_chat_input_capture_message_delete',
                'chat_message_source_provenance_delete'))",
        [],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    anyhow::ensure!(schema_version == 40);
    anyhow::ensure!(capture_cascades == 3);
    anyhow::ensure!(source_set_nulls == 2);
    anyhow::ensure!(legacy_triggers == 0);
    Ok(())
}

#[test]
fn previous_public_codex_index_survives_v56() -> anyhow::Result<()> {
    let workspace = temp_workspace("release-codex-fts");
    let db_path = seed_previous_release_workspace(&workspace);
    assert_previous_release_fixture_shape(&db_path);
    let outcome = migration_supervisor::open_or_migrate_workspace_db(&workspace)?;
    let WorkspaceOpenDbOutcome::Migrated {
        from_schema,
        to_schema,
        opened,
        ..
    } = outcome
    else {
        panic!("expected to migrate the public fixture, got {outcome:?}");
    };
    assert_eq!(
        (from_schema, to_schema),
        (LAST_PUBLIC_RELEASE_SCHEMA_VERSION, SCHEMA_VERSION)
    );
    opened.database.with_conn(|conn| {
        for table in ["codex_state_changes", "codex_state_captures"] {
            assert!(!conn
                .prepare(&format!("SELECT 1 FROM {table}"))?
                .exists([])?);
        }
        let id: String = conn.query_row(
            "SELECT e.id FROM codex_fts JOIN codex_entries e ON e.id = codex_fts.entry_id
             WHERE codex_fts MATCH 'gatea2codexneedle' AND e.project_id = ?1",
            [release_schema_fixture::PROJECT_ID],
            |row| row.get(0),
        )?;
        assert_eq!(id, release_schema_fixture::CODEX_ID);
        Ok(())
    })?;
    drop(opened);
    fs::remove_dir_all(workspace)?;
    Ok(())
}

#[test]
fn previous_release_phase_accepts_its_snapshot_version_after_migration() -> anyhow::Result<()> {
    let workspace = temp_workspace("release-phase");
    let db_path = seed_previous_release_workspace(&workspace);
    let started = chrono::Utc::now().format("%F %T").to_string();
    let WorkspaceOpenDbOutcome::Migrated { opened, .. } =
        migration_supervisor::open_or_migrate_workspace_db(&workspace)?
    else {
        panic!("expected to migrate the public fixture");
    };
    let finished = chrono::Utc::now().format("%F %T").to_string();
    let snapshot_path = latest_migration_snapshot(&workspace);
    assert_previous_release_snapshot_rows(&snapshot_path);
    assert_release_fixture_rows(&db_path);
    let phase_id = "gate-a2-phase-1";
    let base_version: i64 = rusqlite::Connection::open(snapshot_path)?.query_row(
        "SELECT version FROM codex_entry_phases WHERE id = ?1",
        [phase_id],
        |row| row.get(0),
    )?;
    assert_eq!(base_version, 7);

    // Schema 8 adds OCC metadata; only the definition had a creation time in Schema 2.
    opened.database.with_conn(|conn| {
        let backfilled: bool = conn.query_row(
            "SELECT d.version = 0 AND d.updated_at = d.created_at
                AND v.version = 0 AND v.created_at = v.updated_at
                AND v.created_at = datetime(v.created_at) AND v.created_at BETWEEN ?1 AND ?2
             FROM codex_detail_values v JOIN codex_detail_definitions d ON d.id = v.definition_id
             WHERE v.id = 'gate-a2-detail-value'",
            (started, finished),
            |row| row.get(0),
        )?;
        assert!(
            backfilled,
            "Schema 8 must initialize detail versions and timestamps"
        );
        Ok(())
    })?;

    let result = grimodex_db::codex_writes::agent_codex_mutate_impl(
        &opened.database,
        serde_json::from_value(serde_json::json!({
            "operation": "phase.update",
            "projectId": release_schema_fixture::PROJECT_ID,
            "requestId": "gate-a2-phase-update",
            "sessionId": "gate-a2-session",
            "eventUid": "gate-a2-phase-update-event",
            "origin": "human",
            "surface": "manual",
            "phaseId": phase_id,
            "baseVersion": base_version,
            "label": "移行後の出航",
        }))?,
    )?;
    assert_eq!(result["version"], base_version + 1);
    opened.database.with_conn(|conn| {
        let updated: (String, i64) = conn.query_row(
            "SELECT label, version FROM codex_entry_phases WHERE id = ?1",
            [phase_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(updated, ("移行後の出航".into(), base_version + 1));
        Ok(())
    })?;
    drop(opened);
    fs::remove_dir_all(workspace)?;
    Ok(())
}

#[test]
fn previous_release_shaped_database_migrates_and_preserves_rows() {
    assert_eq!(
        SCHEMA_VERSION, 62,
        "スキーマの版を進めるときは公開版からの移行用データを確認する"
    );
    assert_eq!(
        LAST_PUBLIC_RELEASE_SCHEMA_VERSION, 2,
        "the published v2.0.10 fixture must remain the public migration floor"
    );
    let workspace = temp_workspace("release-shaped");
    let db_path = seed_previous_release_workspace(&workspace);
    assert_previous_release_fixture_shape(&db_path);

    rusqlite::Connection::open(&db_path)
        .expect("open schema 2")
        .execute(
            "INSERT INTO events(id, project_id) VALUES ('ced-undated', ?1)",
            [release_schema_fixture::PROJECT_ID],
        )
        .expect("seed an undated release event");

    let outcome =
        migration_supervisor::open_or_migrate_workspace_db(&workspace).expect("shadow migrate");

    match outcome {
        WorkspaceOpenDbOutcome::Migrated {
            from_schema,
            to_schema,
            opened,
            receipt_path,
        } => {
            assert_eq!(from_schema, LAST_PUBLIC_RELEASE_SCHEMA_VERSION);
            assert_eq!(to_schema, SCHEMA_VERSION);
            assert!(receipt_path.exists(), "receipt should be written");
            let receipt: Value = serde_json::from_str(
                &fs::read_to_string(&receipt_path).expect("read migration receipt"),
            )
            .expect("parse migration receipt");
            assert_eq!(
                receipt["fromSchema"],
                Value::from(LAST_PUBLIC_RELEASE_SCHEMA_VERSION)
            );
            assert_eq!(receipt["toSchema"], Value::from(SCHEMA_VERSION));
            drop(opened);
        }
        other => panic!("expected Migrated for previous-release fixture, got {other:?}"),
    }

    let snapshot_path = latest_migration_snapshot(&workspace);
    let manifest_path = snapshot_path.with_extension("json");
    let manifest: Value = serde_json::from_str(
        &fs::read_to_string(&manifest_path).expect("read migration snapshot manifest"),
    )
    .expect("parse migration snapshot manifest");
    assert_eq!(
        manifest["sourceSchemaVersion"],
        Value::from(LAST_PUBLIC_RELEASE_SCHEMA_VERSION)
    );
    assert_eq!(manifest["targetSchemaVersion"], Value::from(SCHEMA_VERSION));

    let live = rusqlite::Connection::open(&db_path).expect("open migrated release DB");
    let repaired: bool = live
        .query_row(
            "SELECT e.start_time > 42 AND e.start_granularity = 'day' AND e.precision = 'unknown'
           FROM events e JOIN chronicle_date_migration_events m
             ON (e.project_id, e.id) = (m.project_id, m.event_id)
          WHERE e.id = 'ced-undated'",
            [],
            |r| r.get(0),
        )
        .expect("the public upgrade recorded the repaired event");
    assert!(repaired);
    assert!(grimodex_core::workspace_schema::has_chronicle_date_migration_marker(&live).unwrap());
    assert!(
        grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants(&live)
            .expect("the schema 2 fixture gains scene_ref and its trigger")
    );
    assert_release_fixture_rows(&db_path);
    assert_release_scope_vocabulary_without_default(&db_path);
}

#[test]
fn schema_two_shadow_migration_repairs_a_previously_deleted_scene() -> anyhow::Result<()> {
    use grimodex_core::workspace_schema::{
        CHANGE_EVENTS_SCENE_REF_REPAIR_ID, CHANGE_EVENTS_SCENE_REF_REPAIR_VERSION,
    };
    use grimodex_db::change_events::{append_change_events_in_tx, AppendChangeEvent};
    use release_schema_fixture::PROJECT_ID;

    let workspace = temp_workspace("release-scene-ref-repair");
    let db_path = seed_previous_release_workspace(&workspace);
    let scene = "synthetic-schema-two-scene";
    let pool_scene = "synthetic-schema-two-pool-scene";
    let hash = {
        let conn = rusqlite::Connection::open(&db_path)?;
        conn.pragma_update(None, "foreign_keys", true)?;
        conn.execute(
            "INSERT INTO tree_nodes(id, project_id, node_type)
             VALUES (?1, ?2, 'scene'), (?3, ?2, 'scene')",
            (scene, PROJECT_ID, pool_scene),
        )?;
        let appended = append_change_events_in_tx(
            &conn,
            PROJECT_ID,
            "synthetic",
            &[AppendChangeEvent {
                event_uid: "schema-two-removed".into(),
                scene_id: Some(scene.into()),
                domain: "editor".into(),
                op_type: "doc.step".into(),
                entity_type: None,
                entity_id: Some(scene.into()),
                payload: "{}".into(),
                timestamp: 42,
            }],
        )?;
        append_change_events_in_tx(
            &conn,
            PROJECT_ID,
            "synthetic",
            &[AppendChangeEvent {
                event_uid: "schema-two-pool-only".into(),
                scene_id: Some(pool_scene.into()),
                domain: "editor".into(),
                op_type: "doc.step".into(),
                entity_type: None,
                entity_id: None,
                payload: "{}".into(),
                timestamp: 42,
            }],
        )?;
        conn.execute(
            "INSERT INTO trash_items
                 (id, project_id, kind, sub_kind, preview_text, payload, char_count, deleted_at)
             VALUES ('schema-two-trash', ?1, 'item', 'scene', '',
                     json_object('originalId', ?2), 0, datetime('now'))",
            (PROJECT_ID, pool_scene),
        )?;
        conn.execute(
            "DELETE FROM tree_nodes WHERE id IN (?1, ?2)",
            (scene, pool_scene),
        )?;
        let lost: bool = conn.query_row(
            "SELECT scene_id IS NULL FROM change_events WHERE event_uid = 'schema-two-removed'",
            [],
            |row| row.get(0),
        )?;
        assert!(lost);
        appended.tail_hash
    };
    let outcome = migration_supervisor::open_or_migrate_workspace_db(&workspace)?;
    let WorkspaceOpenDbOutcome::Migrated {
        opened,
        from_schema,
        to_schema,
        ..
    } = outcome
    else {
        panic!("expected release upgrade, got {outcome:?}");
    };
    assert_eq!(
        (from_schema, to_schema),
        (LAST_PUBLIC_RELEASE_SCHEMA_VERSION, SCHEMA_VERSION)
    );
    opened.database.with_conn(|conn| {
        let actual: (Option<String>, Option<String>, String) = conn.query_row(
            "SELECT scene_id, scene_ref, hash FROM change_events WHERE event_uid = 'schema-two-removed'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        assert_eq!(actual, (None, Some(scene.into()), hash));
        let pool_actual: (Option<String>, Option<String>) = conn.query_row(
            "SELECT scene_id, scene_ref FROM change_events WHERE event_uid = 'schema-two-pool-only'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(pool_actual, (None, Some(pool_scene.into())));
        let marker_version: i64 = conn.query_row(
            "SELECT contract_version FROM schema_data_migrations WHERE migration_id = ?1",
            [CHANGE_EVENTS_SCENE_REF_REPAIR_ID],
            |row| row.get(0),
        )?;
        assert_eq!(marker_version, CHANGE_EVENTS_SCENE_REF_REPAIR_VERSION);
        Ok(())
    })?;
    Ok(())
}

/// SDEF/1 A6 (R13, R15): an upgrade from the last public release gives every
/// existing project the main-line vocabulary when its registry is first
/// created, keeps its Scenes `legacy-absent`, and gives no project a default.
fn assert_release_scope_vocabulary_without_default(db_path: &std::path::Path) {
    let conn = rusqlite::Connection::open(db_path).expect("open migrated fixture");
    for project in [
        release_schema_fixture::PROJECT_ID,
        release_schema_fixture::SECOND_PROJECT_ID,
    ] {
        let refs: (String, String, String) = conn
            .query_row(
                "SELECT timeline_refs_json, worldline_refs_json, narrative_layer_refs_json
                   FROM narrative_scope_registries WHERE project_id = ?1",
                [project],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("registry row");
        assert_eq!(
            refs,
            (
                "[\"timeline:main\"]".to_string(),
                "[\"worldline:prime\"]".to_string(),
                "[\"layer:manuscript\"]".to_string()
            ),
            "{project}"
        );
    }
    for scene in [
        release_schema_fixture::SCENE_ID,
        release_schema_fixture::SECOND_SCENE_ID,
    ] {
        let marker: String = conn
            .query_row(
                "SELECT compatibility_marker FROM narrative_scene_scope_bindings WHERE scene_id = ?1",
                [scene],
                |row| row.get(0),
            )
            .expect("binding row");
        assert_eq!(marker, "legacy-absent", "{scene}");
    }
    let defaults: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM narrative_scope_project_defaults",
            [],
            |row| row.get(0),
        )
        .expect("default table");
    assert_eq!(defaults, 0, "no project gets a default");
}

#[test]
fn populated_v40_capture_rows_survive_public_shadow_migration() -> anyhow::Result<()> {
    let workspace = temp_workspace("v40-capture-shadow");
    let db_path = workspace.join("grimodex.db");
    let db = Database::new(&db_path)?;
    db.migrate()?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO chat_sessions(id,project_id,title)
             VALUES ('shadow-v40-session','default-project','v40 fixture')",
            [],
        )?;
        conn.execute(
            "INSERT INTO chat_messages(id,session_id,role,content,created_at)
             VALUES ('shadow-v40-message','shadow-v40-session','user','captured body',
                     '2026-09-26T10:00:00.000Z')",
            [],
        )?;
        conn.execute(
            "INSERT INTO codex_entries(id,project_id,type,name,source_chat_message_id)
             VALUES ('shadow-v40-codex','default-project','character','v40 source',
                     'shadow-v40-message')",
            [],
        )?;
        conn.execute(
            "INSERT INTO snippets(id,project_id,title,content,source_chat_message_id)
             VALUES ('shadow-v40-snippet','default-project','v40 source','{}',
                     'shadow-v40-message')",
            [],
        )?;
        Ok(())
    })?;
    let version = grimodex_db::nir1_generation::bind_human_message(
        &db,
        "default-project",
        "shadow-v40-session",
        "shadow-v40-message",
        1_790_000_000_000,
    )?;
    let digest = format!("sha256:{}", "a".repeat(64));
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO nir1_chat_input_captures
                (capture_id,project_id,chat_session_id,scene_id,submission_id,
                 submission_digest,message_id,message_version_id,owner_json,state,created_at_ms)
             VALUES ('shadow-v40-capture','default-project','shadow-v40-session',
                     'shadow-v40-scene','shadow-v40-submission',?1,
                     'shadow-v40-message',?2,'{}','current',?3)",
            rusqlite::params![digest, version.id, version.created_at_ms],
        )?;
        conn.execute(
            "INSERT INTO nir1_chat_input_submission_keys
                (submission_id,capture_id,submission_digest,created_at_ms)
             VALUES ('shadow-v40-submission','shadow-v40-capture',?1,?2)",
            rusqlite::params![digest, version.created_at_ms],
        )?;
        shape_populated_v40_workspace(conn)
    })?;
    drop(db);

    let opened = match migration_supervisor::open_or_migrate_workspace_db(&workspace)? {
        WorkspaceOpenDbOutcome::Migrated {
            from_schema,
            to_schema,
            opened,
            receipt_path,
        } => {
            assert_eq!(from_schema, 40);
            assert_eq!(to_schema, SCHEMA_VERSION);
            assert!(receipt_path.exists());
            opened
        }
        other => panic!("expected v40 shadow migration, got {other:?}"),
    };
    opened.database.with_conn(|conn| {
        let schema_version: i32 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        assert_eq!(schema_version, SCHEMA_VERSION);
        let capture: (String, String, String, String, String) = conn.query_row(
            "SELECT capture_id,submission_id,submission_digest,message_id,message_version_id
               FROM nir1_chat_input_captures WHERE capture_id='shadow-v40-capture'",
            [],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )?;
        assert_eq!(
            capture,
            (
                "shadow-v40-capture".to_string(),
                "shadow-v40-submission".to_string(),
                digest.clone(),
                "shadow-v40-message".to_string(),
                version.id.clone(),
            )
        );
        let tombstone: (String, String, String, i64) = conn.query_row(
            "SELECT submission_id,capture_id,submission_digest,created_at_ms
               FROM nir1_chat_input_submission_keys
              WHERE submission_id='shadow-v40-submission'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )?;
        assert_eq!(
            tombstone,
            (
                "shadow-v40-submission".to_string(),
                "shadow-v40-capture".to_string(),
                digest,
                version.created_at_ms,
            )
        );
        let source_refs: (Option<String>, Option<String>) = conn.query_row(
            "SELECT
                (SELECT source_chat_message_id FROM codex_entries WHERE id='shadow-v40-codex'),
                (SELECT source_chat_message_id FROM snippets WHERE id='shadow-v40-snippet')",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(
            source_refs,
            (
                Some("shadow-v40-message".to_string()),
                Some("shadow-v40-message".to_string()),
            )
        );
        let fk_violations: i64 =
            conn.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| {
                row.get(0)
            })?;
        assert_eq!(fk_violations, 0);
        Ok(())
    })?;
    Ok(())
}

#[test]
fn committed_wal_frames_are_materialized_into_migration_snapshot() {
    let workspace = temp_workspace("wal-snapshot");
    let db_path = seed_previous_release_workspace(&workspace);
    assert_previous_release_fixture_shape(&db_path);
    assert!(
        db_path.with_extension("db-wal").exists(),
        "fixture setup should leave committed frames in the WAL sidecar"
    );

    let outcome =
        migration_supervisor::open_or_migrate_workspace_db(&workspace).expect("shadow migrate");
    match outcome {
        WorkspaceOpenDbOutcome::Migrated { opened, .. } => drop(opened),
        other => panic!("expected Migrated for dirty-WAL fixture, got {other:?}"),
    }

    let snapshot_path = latest_migration_snapshot(&workspace);
    assert_previous_release_snapshot_rows(&snapshot_path);
    assert_release_fixture_rows(&db_path);
}

#[test]
fn previous_release_relation_has_no_category_after_migration_and_reopen() -> anyhow::Result<()> {
    let workspace = temp_workspace("release-relation-category");
    let path = seed_previous_release_workspace(&workspace);
    assert_previous_release_fixture_shape(&path);
    for first in [true, false] {
        let opened = match migration_supervisor::open_or_migrate_workspace_db(&workspace)? {
            WorkspaceOpenDbOutcome::Migrated {
                from_schema: 2,
                opened,
                ..
            } if first => opened,
            WorkspaceOpenDbOutcome::Ready { opened, .. } if !first => opened,
            other => panic!("unexpected relation migration outcome: {other:?}"),
        };
        opened.database.with_conn(|conn| {
            assert!(conn
                .prepare(
                    "SELECT 1 FROM codex_relations WHERE id = 'gate-a2-relation'
                   AND relation_type = 'knows' AND label = 'Gate A2 relationship'
                   AND category IS NULL AND category_source IS NULL",
                )?
                .exists([])?);
            Ok(())
        })?;
        drop(opened);
        assert_release_fixture_rows(&path);
    }
    fs::remove_dir_all(workspace)?;
    Ok(())
}

#[test]
fn previous_release_plot_rows_survive_migration_reopen_and_link_update() -> anyhow::Result<()> {
    use rusqlite::{config::DbConfig, Connection};
    use serde_json::json;

    fn plot_rows(conn: &Connection) -> anyhow::Result<[Vec<Value>; 3]> {
        let rows = |sql: &str| -> anyhow::Result<Vec<Value>> {
            Ok(Database::execute_with_conn(conn, sql, &[], "all")?
                .into_iter()
                .map(Value::Object)
                .collect())
        };
        Ok([
            rows("SELECT * FROM plot_threads ORDER BY id")?,
            rows("SELECT * FROM plot_thread_scene_links ORDER BY id")?,
            rows("SELECT * FROM plot_thread_branches ORDER BY id")?,
        ])
    }

    let workspace = temp_workspace("release-plot");
    let db_path = seed_previous_release_workspace(&workspace);
    let mut expected = {
        let conn = Connection::open(db_path)?;
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
        plot_rows(&conn)?
    };
    assert_eq!(expected.each_ref().map(Vec::len), [4, 4, 3]);
    let opened = match migration_supervisor::open_or_migrate_workspace_db(&workspace)? {
        WorkspaceOpenDbOutcome::Migrated { opened, .. } => opened,
        other => panic!("expected Migrated for public plot rows, got {other:?}"),
    };
    let snapshot = latest_migration_snapshot(&workspace);
    assert_previous_release_snapshot_rows(&snapshot);
    assert_eq!(plot_rows(&Connection::open(snapshot)?)?, expected);

    for row in expected.iter_mut().flatten() {
        row["version"] = json!(0);
    }
    // The first inserted row, not the lexicographically first id, gets the bare key.
    let [_, links, branches] = &mut expected;
    for row in links.iter_mut().chain(branches) {
        let key = match row["id"].as_str().unwrap() {
            "link-c" => "plot-1|gate-a2-scene|introduce",
            "link-b" => "plot-1|gate-a2-scene|introduce#dup:link-b",
            "link-a" => "plot-1|gate-a2-scene|introduce#dup:link-a",
            "link-d" => "plot-4|default-project-scene|develop",
            "branch-b" => "plot-1|plot-2|gate-a2-scene|branch",
            "branch-a" => "plot-1|plot-2|gate-a2-scene|branch#dup:branch-a",
            "branch-c" => "plot-2|plot-3|gate-a2-scene|merge",
            id => panic!("unexpected plot child: {id}"),
        };
        row["semantic_key"] = json!(key);
    }
    assert_eq!(opened.database.with_conn(plot_rows)?, expected);
    drop(opened);

    let opened = match migration_supervisor::open_or_migrate_workspace_db(&workspace)? {
        WorkspaceOpenDbOutcome::Ready { opened, .. } => opened,
        other => panic!("expected Ready on reopen, got {other:?}"),
    };
    assert_eq!(opened.database.with_conn(plot_rows)?, expected);
    let updated = grimodex_db::plot_threads::link_update(
        &opened.database,
        "link-b".into(),
        serde_json::from_value(json!({
            "projectId": release_schema_fixture::PROJECT_ID,
            "requestId": "gate-a2-link-update",
            "sessionId": "gate-a2-session",
            "eventUid": "gate-a2-link-update-event",
            "origin": "human",
            "baseVersion": 0,
            "note": "移行後の追記",
        }))?,
    )?;
    let [_, links, _] = &mut expected;
    let link = links.iter_mut().find(|row| row["id"] == "link-b").unwrap();
    link["note"] = json!("移行後の追記");
    link["version"] = json!(1);
    link["updated_at"] = updated["updated_at"].clone();
    assert_eq!(opened.database.with_conn(plot_rows)?, expected);
    drop(opened);
    fs::remove_dir_all(workspace)?;
    Ok(())
}

#[test]
fn version_2_note_without_context_mode_defaults_to_mentioned() -> anyhow::Result<()> {
    let workspace = temp_workspace("note-context");
    let db_path = seed_previous_release_workspace(&workspace);
    rusqlite::Connection::open(db_path)?.execute(
        "INSERT INTO tree_nodes (id, project_id, node_type, sort_order, context_mode)
         VALUES ('note', ?1, 'note', 'a2', NULL)",
        [release_schema_fixture::PROJECT_ID],
    )?;
    let WorkspaceOpenDbOutcome::Migrated {
        from_schema,
        opened,
        ..
    } = migration_supervisor::open_or_migrate_workspace_db(&workspace)?
    else {
        panic!("expected a schema 2 migration");
    };
    assert_eq!(from_schema, 2);
    opened.database.with_conn(|conn| {
        let mode: Option<String> = conn.query_row(
            "SELECT context_mode FROM tree_nodes WHERE id = 'note'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(mode.as_deref(), Some("mentioned"));
        Ok(())
    })?;
    drop(opened);
    fs::remove_dir_all(workspace)?;
    Ok(())
}

#[test]
fn previous_release_foreshadows_survive_migration_reopen_and_setup_update() -> anyhow::Result<()> {
    use rusqlite::{config::DbConfig, Connection};
    use serde_json::json;

    fn rows(conn: &Connection, sql: &str) -> anyhow::Result<Vec<Value>> {
        Ok(Database::execute_with_conn(conn, sql, &[], "all")?
            .into_iter()
            .map(Value::Object)
            .collect())
    }

    fn legacy_rows(conn: &Connection) -> anyhow::Result<[Vec<Value>; 4]> {
        Ok([
            rows(conn, "SELECT * FROM foreshadows ORDER BY id")?,
            rows(conn, "SELECT * FROM foreshadow_setups ORDER BY id")?,
            rows(
                conn,
                "SELECT * FROM foreshadow_codex_links ORDER BY foreshadow_id, codex_entry_id",
            )?,
            rows(
                conn,
                "SELECT content FROM tree_nodes WHERE id = 'gate-a2-scene'",
            )?,
        ])
    }

    let workspace = temp_workspace("release-foreshadow");
    let db_path = seed_previous_release_workspace(&workspace);
    let mut expected = {
        let conn = Connection::open(db_path)?;
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
        legacy_rows(&conn)?
    };
    assert_eq!(expected.each_ref().map(Vec::len), [4, 4, 3, 1]);
    let doc: Value = serde_json::from_str(expected[3][0]["content"].as_str().unwrap())?;
    let text = &doc["content"][0]["content"];
    assert_eq!(
        text[0]["marks"],
        json!([{"type": "foreshadowSetup", "attrs": {"setupId": "setup-c", "foreshadowId": "fs-1"}}])
    );
    assert_eq!(
        text[2]["marks"],
        json!([{"type": "foreshadowPayoff", "attrs": {"foreshadowId": "fs-1"}}])
    );
    let opened = match migration_supervisor::open_or_migrate_workspace_db(&workspace)? {
        WorkspaceOpenDbOutcome::Migrated { opened, .. } => opened,
        other => panic!("expected Migrated for public foreshadows, got {other:?}"),
    };
    let snapshot = latest_migration_snapshot(&workspace);
    assert_previous_release_snapshot_rows(&snapshot);
    assert_eq!(legacy_rows(&Connection::open(snapshot)?)?, expected);

    let [roots, setups, _, _] = &mut expected;
    let mut payoffs = Vec::new();
    for root in roots {
        root["version"] = json!(0);
        root["mechanism"] = Value::Null;
        if root["payoff_scene_id"].is_null() {
            continue;
        }
        let id = root["id"].as_str().unwrap();
        let key = match id {
            "fs-1" => "fs-1|gate-a2-scene|20|22",
            "fs-2" => "fs-2|gate-a2-scene||",
            "fs-4" => "fs-4|default-project-scene|2|8",
            _ => panic!("unexpected inline payoff: {id}"),
        };
        payoffs.push(json!({
            "id": format!("legacy-payoff:{id}"), "foreshadow_id": id,
            "scene_id": root["payoff_scene_id"], "from_pos": root["payoff_from_pos"],
            "to_pos": root["payoff_to_pos"], "role": "unspecified",
            "confirmed": root["payoff_confirmed"], "is_primary": 1, "attribution": "human",
            "ai_rationale": null, "is_orphan": 0, "evidence_anchor_id": null,
            "semantic_key": key, "created_at": root["created_at"], "updated_at": root["updated_at"],
        }));
    }
    assert_eq!(payoffs.len(), 3);
    for setup in setups {
        setup["role"] = json!("unspecified");
        setup["evidence_anchor_id"] = Value::Null;
        setup["semantic_key"] = json!(match setup["id"].as_str().unwrap() {
            "setup-c" => "fs-1|gate-a2-scene|1|19",
            "setup-b" => "fs-1|gate-a2-scene|1|19#dup:setup-b",
            "setup-a" => "fs-1|gate-a2-scene|1|19#dup:setup-a",
            "setup-d" => "fs-4|default-project-scene|1|5",
            id => panic!("unexpected setup: {id}"),
        });
    }
    let assert_migrated = |db: &Database, expected: &[Vec<Value>; 4]| {
        db.with_conn(|conn| {
            assert_eq!(&legacy_rows(conn)?, expected);
            assert_eq!(
                rows(conn, "SELECT * FROM foreshadow_payoffs ORDER BY id")?,
                payoffs
            );
            assert!(rows(conn, "SELECT * FROM foreshadow_setup_payoff_links")?.is_empty());
            Ok(())
        })
    };
    assert_migrated(&opened.database, &expected)?;
    drop(opened);

    let opened = match migration_supervisor::open_or_migrate_workspace_db(&workspace)? {
        WorkspaceOpenDbOutcome::Ready { opened, .. } => opened,
        other => panic!("expected Ready on reopen, got {other:?}"),
    };
    assert_migrated(&opened.database, &expected)?;
    let updated = grimodex_db::foreshadow::update_setup(
        &opened.database,
        "setup-b".into(),
        serde_json::from_value(json!({
            "projectId": release_schema_fixture::PROJECT_ID,
            "requestId": "gate-a2-setup-update",
            "sessionId": "gate-a2-session",
            "eventUid": "gate-a2-setup-update-event",
            "origin": "human",
            "baseVersion": 0,
            "strength": "overt",
        }))?,
    )?;
    // A child write advances its root's OCC token and shares its timestamp.
    let [roots, setups, _, _] = &mut expected;
    let root = roots.iter_mut().find(|row| row["id"] == "fs-1").unwrap();
    root["version"] = json!(1);
    root["updated_at"] = updated["updated_at"].clone();
    let setup = setups
        .iter_mut()
        .find(|row| row["id"] == "setup-b")
        .unwrap();
    setup["strength"] = json!("overt");
    setup["updated_at"] = updated["updated_at"].clone();
    assert_migrated(&opened.database, &expected)?;
    drop(opened);
    fs::remove_dir_all(workspace)?;
    Ok(())
}
