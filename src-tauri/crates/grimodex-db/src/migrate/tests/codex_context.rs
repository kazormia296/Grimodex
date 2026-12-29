use super::*;
use grimodex_core::workspace_schema::is_previous_workspace_schema_write_compatible;
use grimodex_core::write_clock::expected_clock_trigger_names;

const TEXTS: &str = "narrative_codex_context_texts";
const MARKS: &str = "narrative_codex_context_clear_marks";

pub(super) fn strip_context_tables(conn: &Connection) -> anyhow::Result<()> {
    conn.execute_batch(&format!(
        "DROP TABLE {TEXTS}; DROP TABLE {MARKS}; PRAGMA user_version=56;"
    ))?;
    assert!(has_v56_checkpoint_invariants_without_author_column(conn)?);
    assert!(!is_previous_workspace_schema_write_compatible(conn)?);
    assert!(!has_current_schema_checkpoint_invariants(conn)?);
    Ok(())
}

fn populated(with_author: bool) -> anyhow::Result<Database> {
    let db = crate::test_support::fresh_migrated_memory()?;
    db.with_conn(|conn| {
        if !with_author {
            strip_author_column_for_test(conn)?;
        }
        strip_context_tables(conn)?;
        conn.execute_batch(
            "INSERT INTO projects(id) VALUES ('p');
             INSERT INTO tree_nodes(id, project_id, node_type) VALUES ('s','p','scene');
             INSERT INTO events(id, project_id, title, ordinal) VALUES ('evt','p','before','a0');
             INSERT INTO codex_entries(id,project_id,type,name) VALUES ('e','p','character','example');
             INSERT INTO narrative_extraction_runs
               (id,project_id,surface_path_id,scope_json,spec_json,spec_digest,status,created_at)
               VALUES ('r','p','chronicle.extract','{}','{}','d','running','now');
             INSERT INTO narrative_extraction_tasks (id,run_id,task_kind,status,created_at)
               VALUES ('t','r','source.snapshot@1','completed','now');
             INSERT INTO narrative_extraction_artifacts
               (id,run_id,task_id,artifact_kind,payload_json,created_at)
               VALUES ('a','r','t','source.snapshot@1','{}','now');
             INSERT INTO ai_audit_events
               (scope_id,project_id,sequence,event_id,execution_id,operation_id,path_id,event_type,
                timestamp,recorded_at,payload,payload_sha256,prev_hash,hash)
               VALUES ('project:p','p',1,'event','exec','op','browser_byok_web','execution.started',
                       1,2,'{}','digest','prev','hash');",
        )?;
        Ok(())
    })?;
    Ok(db)
}

fn verify_upgrade(conn: &Connection) -> anyhow::Result<()> {
    assert_eq!(
        conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i32>(0))?,
        grimodex_core::SCHEMA_VERSION
    );
    assert!(has_current_schema_checkpoint_invariants(conn)?);
    assert!(has_author_reveal_scene_column(conn)?);
    assert!(conn
        .prepare("SELECT 1 FROM events WHERE id='evt' AND author_reveal_scene_id IS NULL")?
        .exists([])?);
    for table in [TEXTS, MARKS] {
        assert!(!conn
            .prepare(&format!("SELECT 1 FROM {table}"))?
            .exists([])?);
    }
    Ok(())
}

#[test]
fn differential_upgrade_preserves_rows_and_clock() -> anyhow::Result<()> {
    for with_author in [false, true] {
        for migrate in [Database::migrate, Database::migrate_for_restore_preflight] {
            let db = populated(with_author)?;
            let before = db.with_conn(|conn| table_digests(conn, !with_author))?;
            migrate(&db)?;
            db.with_conn(|conn| {
                verify_upgrade(conn)?;
                let mut after = table_digests(conn, !with_author)?;
                after.remove(TEXTS);
                after.remove(MARKS);
                assert_eq!(before, after);
                conn.pragma_update(None, "query_only", true)?;
                Ok(())
            })?;
            migrate(&db)?;
        }
    }
    Ok(())
}

#[test]
fn backup_passes_restore_preflight_and_reopens() -> anyhow::Result<()> {
    for with_author in [false, true] {
        let db = populated(with_author)?;
        let path = temp_database_path("context");
        db.backup_to(&path)?;
        crate::backup_restore::preflight_candidate(&path)?;
        let reopened = Database::new(&path)?;
        reopened.with_conn(verify_upgrade)?;
        reopened.migrate()?;
        drop(reopened);
        std::fs::remove_dir_all(path.parent().expect("test directory"))?;
    }
    Ok(())
}

#[test]
fn missing_context_mode_requires_full_migration() -> anyhow::Result<()> {
    for migrate in [Database::migrate, Database::migrate_for_restore_preflight] {
        let db = populated(true)?;
        db.with_conn(|conn| {
            conn.execute_batch("ALTER TABLE tree_nodes DROP COLUMN context_mode")?;
            assert!(has_v56_checkpoint_invariants_without_author_column(conn)?);
            Ok(())
        })?;
        migrate(&db)?;
        db.with_conn(|conn| {
            conn.prepare("SELECT context_mode FROM tree_nodes")?;
            verify_upgrade(conn)
        })?;
    }
    Ok(())
}

#[test]
fn denied_clock_or_stamp_rolls_back_and_retries() -> anyhow::Result<()> {
    let names = expected_clock_trigger_names(&[TEXTS.to_string(), MARKS.to_string()]);
    for denied in [Some(names[0].clone()), Some(names[3].clone()), None] {
        let db = populated(false)?;
        let schema = db.with_conn(sqlite_schema_objects)?;
        let rows = db.with_conn(table_digests_for_test)?;
        db.with_conn_mut(|conn| {
            conn.authorizer(Some(move |ctx: AuthContext<'_>| {
                match (denied.as_deref(), ctx.action) {
                    (Some(name), AuthAction::CreateTrigger { trigger_name, .. })
                        if name == trigger_name =>
                    {
                        Authorization::Deny
                    }
                    (
                        None,
                        AuthAction::Pragma {
                            pragma_name: "user_version",
                            pragma_value: Some(value),
                        },
                    ) if value == grimodex_core::SCHEMA_VERSION.to_string() => Authorization::Deny,
                    _ => Authorization::Allow,
                }
            }))?;
            Ok(())
        })?;
        let err = db.migrate().expect_err("authorizer refusal");
        assert_eq!(
            err.downcast_ref::<rusqlite::Error>()
                .and_then(|e| e.sqlite_error_code()),
            Some(ErrorCode::AuthorizationForStatementDenied),
            "{err:#}"
        );
        db.with_conn_mut(|conn| {
            conn.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
            assert!(conn.is_autocommit());
            assert_eq!(
                conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i32>(0))?,
                56
            );
            assert_eq!(sqlite_schema_objects(conn)?, schema);
            assert_eq!(table_digests_for_test(conn)?, rows);
            for table in [TEXTS, MARKS] {
                assert!(!conn
                    .prepare("SELECT 1 FROM sqlite_master WHERE name=?1")?
                    .exists([table])?);
            }
            Ok(())
        })?;
        db.migrate()?;
        db.with_conn(verify_upgrade)?;
    }
    Ok(())
}

#[test]
fn checkpoint_requires_context_columns_indexes_and_clocks() -> anyhow::Result<()> {
    let db = crate::test_support::fresh_migrated_memory()?;
    db.with_conn(|conn| {
        assert!(has_current_schema_checkpoint_invariants(conn)?);
        for ddl in [
            "DROP INDEX idx_narrative_codex_context_texts_entry",
            "DROP INDEX idx_narrative_codex_context_texts_run",
            "ALTER TABLE narrative_codex_context_texts DROP COLUMN field_digest",
            "ALTER TABLE narrative_codex_context_clear_marks DROP COLUMN clear_seq",
            "DROP TRIGGER grimodex_clock_narrative_codex_context_texts_au",
            "DROP TRIGGER grimodex_clock_narrative_codex_context_clear_marks_ai",
        ] {
            conn.execute_batch("SAVEPOINT probe")?;
            conn.execute_batch(ddl)?;
            assert!(!has_current_schema_checkpoint_invariants(conn)?, "{ddl}");
            conn.execute_batch("ROLLBACK TO probe; RELEASE probe")?;
        }
        Ok(())
    })
}
