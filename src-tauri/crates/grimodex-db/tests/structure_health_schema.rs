use std::path::Path;

use grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants;
use grimodex_db::domain_writes::{project_delete, ProjectDeletePayload};
use grimodex_db::schema_contract::inspect_connection;
use grimodex_db::Database;
use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use rusqlite::{Connection, ErrorCode};

const FINDINGS: &str = "narrative_structure_health_findings";
const CHANGES: &str = "narrative_structure_health_changes";
const INDEX: &str = "idx_narrative_structure_health_findings_state";

fn fresh_db() -> anyhow::Result<Database> {
    let db = Database::new(Path::new(":memory:"))?;
    db.migrate()?;
    Ok(db)
}

fn rewind_to_v53(db: &Database) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        conn.execute_batch(
            "DROP TABLE narrative_structure_health_changes;
             DROP TABLE narrative_structure_health_findings;
             ALTER TABLE authorship_spans DROP COLUMN codex_field;
             PRAGMA user_version = 53;",
        )?;
        Ok(())
    })
}

fn version_and_total_changes(conn: &Connection) -> anyhow::Result<(i32, i64)> {
    let version = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
    let changes = conn.query_row("SELECT total_changes()", [], |row| row.get(0))?;
    Ok((version, changes))
}

#[test]
fn fresh_and_v53_converge_without_mutating_existing_rows() -> anyhow::Result<()> {
    let fresh = fresh_db()?;
    let db = fresh_db()?;
    rewind_to_v53(&db)?;
    let (from, changes_before) = db.with_conn(|conn| {
        conn.execute_batch(
            "UPDATE projects SET title = '既存作品' WHERE id = 'default-project';
             INSERT INTO codex_entries (id, project_id, type, name)
             VALUES ('existing-entry', 'default-project', 'character', '既存項目');",
        )?;
        version_and_total_changes(conn)
    })?;
    assert_eq!(from, 53);

    db.migrate()?;
    assert_eq!(
        db.with_conn(version_and_total_changes)?,
        (55, changes_before)
    );
    assert_eq!(
        db.with_conn(inspect_connection)?,
        fresh.with_conn(inspect_connection)?
    );
    for candidate in [&fresh, &db] {
        candidate.with_conn(|conn| {
            assert!(has_current_schema_checkpoint_invariants(conn)?);
            for table in [FINDINGS, CHANGES] {
                let rows: i64 =
                    conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                        row.get(0)
                    })?;
                assert_eq!(rows, 0);
                let triggers: i64 = conn.query_row(
                    "SELECT count(*) FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = ?1
                       AND name LIKE 'grimodex_clock_%'",
                    [table],
                    |row| row.get(0),
                )?;
                assert_eq!(
                    triggers, 3,
                    "{table} needs insert/update/delete write clocks"
                );
            }
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn v54_codex_field_upgrade_preserves_rows_and_enforces_base_entry_ownership() -> anyhow::Result<()>
{
    let db = fresh_db()?;
    let before = db.with_conn(|conn| {
        conn.execute_batch(
            "ALTER TABLE authorship_spans DROP COLUMN codex_field;
             PRAGMA user_version = 54;
             INSERT INTO codex_entries (id, project_id, type, name)
             VALUES ('entry', 'default-project', 'character', 'Nubo');
             INSERT INTO codex_entry_phases (id, entry_id, label)
             VALUES ('phase', 'entry', 'Phase');
             INSERT INTO authorship_spans (id, codex_entry_id, from_pos, to_pos, source, model)
             VALUES ('span', 'entry', 0, 4, 'ai', 'model-a');",
        )?;
        version_and_total_changes(conn)
    })?;

    db.with_conn_mut(|conn| {
        conn.authorizer(Some(|ctx: AuthContext<'_>| match ctx.action {
            AuthAction::Pragma {
                pragma_name: "user_version",
                pragma_value: Some("55"),
            } => Authorization::Deny,
            _ => Authorization::Allow,
        }))?;
        Ok(())
    })?;
    assert!(db.migrate().is_err());
    db.with_conn_mut(|conn| {
        conn.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
        assert_eq!(version_and_total_changes(conn)?, before);
        let schema = inspect_connection(conn)?;
        assert!(!schema.tables["authorship_spans"]
            .columns
            .contains_key("codex_field"));
        Ok(())
    })?;

    db.migrate()?;
    db.migrate()?;
    db.with_conn(|conn| {
        assert_eq!(version_and_total_changes(conn)?, (55, before.1));
        let (model, field): (String, Option<String>) = conn.query_row(
            "SELECT model, codex_field FROM authorship_spans WHERE id = 'span'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!((model.as_str(), field), ("model-a", None));
        conn.execute_batch(
            "UPDATE authorship_spans SET codex_field = 'content' WHERE id = 'span';
             UPDATE authorship_spans SET codex_field = 'summary' WHERE id = 'span';",
        )?;
        for set in [
            "codex_field = 'other'",
            "phase_id = 'phase'",
            "codex_entry_id = NULL",
        ] {
            let error = conn.execute_batch(&format!(
                "UPDATE authorship_spans SET {set} WHERE id = 'span'"
            ));
            // 参照先は実在するので、拒否の理由は CHECK だけになる。
            let message = error.expect_err(set).to_string();
            assert!(
                message.contains("CHECK constraint failed"),
                "{set}: {message}"
            );
        }
        conn.execute_batch(
            "ALTER TABLE authorship_spans DROP COLUMN codex_field;
             ALTER TABLE authorship_spans ADD COLUMN codex_field TEXT;",
        )?;
        assert!(!has_current_schema_checkpoint_invariants(conn)?);
        Ok(())
    })
}

#[test]
fn v53_upgrade_rolls_back_partial_creation_and_can_retry() -> anyhow::Result<()> {
    let db = fresh_db()?;
    rewind_to_v53(&db)?;
    db.with_conn_mut(|conn| {
        conn.authorizer(Some(|ctx: AuthContext<'_>| match ctx.action {
            AuthAction::CreateTable { table_name } if table_name == CHANGES => Authorization::Deny,
            _ => Authorization::Allow,
        }))?;
        Ok(())
    })?;

    let error = db.migrate().expect_err("履歴表の作成時に失敗させる");
    assert_eq!(
        error
            .downcast_ref::<rusqlite::Error>()
            .and_then(|err| err.sqlite_error_code()),
        Some(ErrorCode::AuthorizationForStatementDenied)
    );
    db.with_conn_mut(|conn| {
        conn.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
        assert!(conn.is_autocommit());
        assert_eq!(version_and_total_changes(conn)?.0, 53);
        let schema = inspect_connection(conn)?;
        assert!(!schema.tables.contains_key(FINDINGS));
        assert!(!schema.tables.contains_key(CHANGES));
        assert!(!schema.indexes.contains_key(INDEX));
        Ok(())
    })?;
    db.migrate()?;
    assert_eq!(db.with_conn(version_and_total_changes)?.0, 55);
    Ok(())
}

#[test]
fn v53_upgrade_rolls_back_when_a_write_clock_trigger_fails() -> anyhow::Result<()> {
    fn clock_triggers(conn: &Connection) -> anyhow::Result<Vec<String>> {
        let mut query = conn.prepare(
            "SELECT name FROM sqlite_schema WHERE type = 'trigger'
               AND name LIKE 'grimodex_clock_%' ORDER BY name",
        )?;
        let names = query
            .query_map([], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        Ok(names)
    }

    let db = fresh_db()?;
    rewind_to_v53(&db)?;
    let triggers_before = db.with_conn(clock_triggers)?;
    db.with_conn_mut(|conn| {
        // 表と索引ができた後、新しい表の trigger を張る途中で失敗させる。
        conn.authorizer(Some(|ctx: AuthContext<'_>| match ctx.action {
            AuthAction::CreateTrigger {
                trigger_name,
                table_name,
            } if table_name == FINDINGS && trigger_name.ends_with("_au") => Authorization::Deny,
            _ => Authorization::Allow,
        }))?;
        Ok(())
    })?;

    let error = db
        .migrate()
        .expect_err("連番の trigger の作成時に失敗させる");
    assert_eq!(
        error
            .downcast_ref::<rusqlite::Error>()
            .and_then(|err| err.sqlite_error_code()),
        Some(ErrorCode::AuthorizationForStatementDenied)
    );
    db.with_conn_mut(|conn| {
        conn.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
        assert!(conn.is_autocommit());
        assert_eq!(version_and_total_changes(conn)?.0, 53);
        let schema = inspect_connection(conn)?;
        assert!(!schema.tables.contains_key(FINDINGS));
        assert!(!schema.tables.contains_key(CHANGES));
        assert!(!schema.indexes.contains_key(INDEX));
        assert_eq!(clock_triggers(conn)?, triggers_before);
        Ok(())
    })?;
    db.migrate()?;
    assert_eq!(db.with_conn(version_and_total_changes)?.0, 55);
    assert_eq!(
        db.with_conn(clock_triggers)?.len(),
        triggers_before.len() + 6
    );
    Ok(())
}

#[test]
fn current_marker_requires_both_v54_tables_and_exact_index() -> anyhow::Result<()> {
    for ddl in [
        format!("DROP TABLE {CHANGES}"),
        format!("DROP TABLE {FINDINGS}"),
        format!("DROP INDEX {INDEX}"),
        format!("DROP INDEX {INDEX}; CREATE INDEX {INDEX} ON {FINDINGS}(state, project_id)"),
        format!("DROP TABLE {CHANGES}; CREATE TABLE {CHANGES}(version INTEGER NOT NULL)"),
    ] {
        let db = fresh_db()?;
        db.with_conn(|conn| {
            assert!(has_current_schema_checkpoint_invariants(conn)?);
            conn.execute_batch(&ddl)?;
            assert_eq!(version_and_total_changes(conn)?.0, 55);
            assert!(!has_current_schema_checkpoint_invariants(conn)?);
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn finding_checks_bind_subject_kind_columns_and_snooze_deadline() -> anyhow::Result<()> {
    let db = fresh_db()?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO narrative_structure_health_findings
               (project_id, finding_id, basis_digest, state, version,
                kind, subject_kind, subject_id, other_rule_id, surface_digest)
             SELECT 'default-project', randomblob(32), zeroblob(32), 'active', 1, *
               FROM (VALUES
                   ('generic-surface', 'entry', 'entry', NULL, NULL),
                   ('entry-unmentioned-without-evidence', 'entry', 'entry', NULL, NULL),
                   ('unsupported-relation', 'relation', 'rel', NULL, NULL),
                   ('ambiguous-identity', 'entry-surface', NULL, NULL, zeroblob(32)),
                   ('correction-conflict', 'correction-rule-pair', 'a', 'b', NULL));",
        )?;
        for (kind, assignment) in [
            ("generic-surface", "kind = 'unknown'"),
            ("generic-surface", "subject_kind = 'relation'"),
            ("generic-surface", "subject_id = NULL"),
            ("generic-surface", "surface_digest = zeroblob(32)"),
            ("ambiguous-identity", "subject_id = 'entry'"),
            ("ambiguous-identity", "surface_digest = NULL"),
            ("ambiguous-identity", "surface_digest = zeroblob(31)"),
            ("ambiguous-identity", "surface_digest = hex(zeroblob(16))"),
            ("correction-conflict", "other_rule_id = NULL"),
            ("correction-conflict", "subject_id = 'z'"),
            ("correction-conflict", "subject_id = other_rule_id"),
            ("generic-surface", "disposition = 'snoozed'"),
            ("generic-surface", "snoozed_until_ms = 123"),
            (
                "generic-surface",
                "disposition = 'confirmed', snoozed_until_ms = 123",
            ),
            (
                "generic-surface",
                "state = 'resolved', disposition = 'dismissed'",
            ),
        ] {
            let error = conn
                .execute(
                    &format!("UPDATE {FINDINGS} SET {assignment} WHERE kind = ?1"),
                    [kind],
                )
                .expect_err("不正な列の組み合わせを拒否する");
            assert_eq!(
                error.sqlite_error_code(),
                Some(ErrorCode::ConstraintViolation),
                "{kind}: {assignment}"
            );
        }
        for assignment in [
            "disposition = 'snoozed', snoozed_until_ms = 123",
            "disposition = 'confirmed', snoozed_until_ms = NULL",
            "disposition = 'dismissed'",
            "state = 'resolved', disposition = NULL",
        ] {
            assert_eq!(
                conn.execute(
                    &format!("UPDATE {FINDINGS} SET {assignment} WHERE kind = 'generic-surface'"),
                    [],
                )?,
                1
            );
        }
        Ok(())
    })
}

#[test]
fn deleting_one_project_cascades_both_health_tables() -> anyhow::Result<()> {
    let db = fresh_db()?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects(id) VALUES ('keep'), ('delete');
             INSERT INTO narrative_structure_health_findings
                 (project_id, finding_id, kind, subject_kind, subject_id, basis_digest, state, version)
             SELECT id, zeroblob(32), 'generic-surface', 'entry', 'entry', zeroblob(32), 'active', 1
             FROM projects WHERE id IN ('keep', 'delete');
             INSERT INTO narrative_structure_health_changes
             SELECT project_id, finding_id, 1, 'opened', 123 FROM narrative_structure_health_findings;",
        )?;
        Ok(())
    })?;
    project_delete(
        &db,
        ProjectDeletePayload {
            project_id: "delete".into(),
        },
    )?;
    db.with_conn(|conn| {
        for table in [FINDINGS, CHANGES] {
            let rows = conn
                .prepare(&format!("SELECT project_id FROM {table}"))?
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(rows, ["keep"]);
        }
        Ok(())
    })
}

#[test]
fn generic_sql_cannot_read_or_write_health_storage() -> anyhow::Result<()> {
    let db = fresh_db()?;
    for table in [FINDINGS, CHANGES] {
        for (sql, method) in [
            (format!("SELECT * FROM main.\"{table}\""), "all"),
            (format!("SELECT count(*) FROM {table}"), "all"),
            (format!("INSERT INTO {table} DEFAULT VALUES"), "run"),
            (format!("UPDATE {table} SET version = 2"), "run"),
            (format!("DELETE FROM {table}"), "run"),
        ] {
            let normal = db.execute_renderer(&sql, &[], method).expect_err(&sql);
            assert!(
                normal.to_string().contains("PROTECTED_WRITER_SQL"),
                "{sql}: {normal}"
            );
            let restricted = db
                .execute_renderer_profile_egress(&sql, &[], method)
                .expect_err(&sql);
            // 読みは開示の守り、書きは書込みの守りが先に拒むので、どちらかで拒否されればよい。
            let denied = restricted.to_string();
            assert!(
                denied.contains("D2A_EGRESS_DENIED") || denied.contains("PROTECTED_WRITER_SQL"),
                "{sql}: {restricted}"
            );
        }
    }
    Ok(())
}
