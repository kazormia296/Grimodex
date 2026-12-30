use super::*;
use crate::backup_restore::preflight_candidate;
use crate::migration_supervisor::{
    digest_sha256_file, open_or_migrate_workspace_db, WorkspaceOpenDbOutcome,
};
use crate::write_clock::read_db_clock;
use grimodex_core::workspace_schema::is_previous_workspace_schema_write_compatible;
use grimodex_core::write_clock::{clock_target_tables, expected_clock_trigger_names};
use std::fs;

const V57: &str = "DROP TABLE trash_link_snapshots; DROP TABLE trash_restored_ids; DROP TABLE trash_pending_links; DROP TABLE narrative_author_orders; ALTER TABLE events DROP COLUMN date_origin; PRAGMA user_version=57";
const V58: &str = "DROP TABLE trash_link_snapshots; DROP TABLE trash_restored_ids; DROP TABLE trash_pending_links; PRAGMA user_version=58";
const NO_VERSION: &str = "ALTER TABLE narrative_author_orders DROP COLUMN row_version";
const NO_DIGEST: &str = "ALTER TABLE narrative_codex_context_texts DROP COLUMN field_digest";
const NO_CONTEXT: &str = "ALTER TABLE tree_nodes DROP COLUMN context_mode";
const PAIR: &str = "INSERT INTO narrative_author_orders
    (order_id,project_id,before_kind,before_id,after_kind,after_id,semantic_key,created_at)
    VALUES ('o','p','scene','s','event','e','key','now')";

fn seed(conn: &Connection) -> anyhow::Result<()> {
    conn.execute_batch(
        "INSERT INTO projects(id) VALUES ('p');
        INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('s','p','scene');
        INSERT INTO events(id,project_id,title,start_time,start_granularity,precision)
            VALUES ('e','p','example',42,'day','unknown')",
    )?;
    Ok(())
}

fn version(conn: &Connection) -> rusqlite::Result<i32> {
    conn.pragma_query_value(None, "user_version", |row| row.get(0))
}

fn verify(conn: &Connection) -> anyhow::Result<()> {
    assert_eq!(version(conn)?, grimodex_core::SCHEMA_VERSION);
    assert!(has_current_schema_checkpoint_invariants(conn)?);
    assert!(!conn
        .prepare("SELECT 1 FROM events WHERE date_origin IS NOT NULL")?
        .exists([])?);
    assert!(!conn
        .prepare("SELECT 1 FROM narrative_author_orders")?
        .exists([])?);
    Ok(())
}

fn data_migration_rows(conn: &Connection) -> rusqlite::Result<Vec<(String, i64, String)>> {
    let mut stmt = conn.prepare(
        "SELECT migration_id, contract_version, applied_at
           FROM schema_data_migrations ORDER BY migration_id",
    )?;
    let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
    rows.collect()
}

fn write_clock_rows(conn: &Connection) -> rusqlite::Result<Vec<(String, i64)>> {
    let mut stmt = conn.prepare("SELECT name, seq FROM grimodex_write_clock ORDER BY name")?;
    let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
    rows.collect()
}

fn assert_migration_rows_allow_marker_time(
    before: &[(String, i64, String)],
    after: &[(String, i64, String)],
    allow_marker_time: bool,
) {
    assert_eq!(before.len(), after.len());
    let mut marker_count = 0;
    for (old, new) in before.iter().zip(after) {
        assert_eq!((&old.0, old.1), (&new.0, new.1));
        if old.0 == "narrative-c2-finding-identity-v31" {
            marker_count += 1;
            if !allow_marker_time {
                assert_eq!(old.2, new.2, "{}", old.0);
            }
        } else {
            assert_eq!(old.2, new.2, "{}", old.0);
        }
    }
    assert_eq!(
        marker_count, 1,
        "the named migration marker must exist once"
    );
}

fn assert_clock_rows_allow_increment(
    before: &[(String, i64)],
    after: &[(String, i64)],
    increment: i64,
) {
    assert_eq!(before.len(), after.len());
    for (old, new) in before.iter().zip(after) {
        assert_eq!(old.0, new.0);
        assert_eq!(
            new.1 - old.1,
            if old.0 == "*" { increment } else { 0 },
            "{}",
            old.0
        );
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Entry {
    Open,
    Restore,
    Direct,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Route {
    Current,
    Differential,
    Full,
    Reject,
    Stamp,
}

fn open_workspace(
    workspace: &std::path::Path,
    marker: i32,
    fast: bool,
) -> anyhow::Result<crate::migration_supervisor::OpenedWorkspaceDb> {
    let outcome = open_or_migrate_workspace_db(workspace)?;
    assert_eq!(
        matches!(outcome, WorkspaceOpenDbOutcome::Ready { .. }),
        fast,
        "{outcome:?}"
    );
    match outcome {
        WorkspaceOpenDbOutcome::Ready {
            opened,
            from_schema,
            to_schema,
        }
        | WorkspaceOpenDbOutcome::Migrated {
            opened,
            from_schema,
            to_schema,
            ..
        } => {
            assert_eq!(
                (from_schema, to_schema),
                (marker, grimodex_core::SCHEMA_VERSION)
            );
            Ok(opened)
        }
        other => anyhow::bail!("{other:?}"),
    }
}

fn check_upgrade(entry: Entry, marker: i32, damage: &str, route: Route) -> anyhow::Result<()> {
    let path = temp_database_path("orders");
    let workspace = path.parent().unwrap();
    // backup_to は控え専用の印を追加するので、移行前後は同じファイルで比較する。
    let db = if marker <= 54 {
        codex_fts_populated_v54_at(&path)?
    } else {
        let db = Database::new(&path)?;
        db.migrate()?;
        db
    };
    let fast = route == Route::Current && entry != Entry::Restore;
    let omit_context = damage == NO_CONTEXT;
    let full_migration = route == Route::Full
        || (entry == Entry::Restore && marker == grimodex_core::SCHEMA_VERSION && omit_context);
    let omit_author = damage.contains("author_reveal_scene_id");
    let recovers = entry == Entry::Open
        || route == Route::Full
        || route == Route::Current
        || (entry == Entry::Direct && route == Route::Stamp);
    let rows = |conn: &Connection| -> anyhow::Result<_> {
        let mut values = projected_digests(conn, |table, column| match (table, column) {
            ("events", "date_origin") => false,
            ("schema_data_migrations", "applied_at") => false,
            ("events", "author_reveal_scene_id") => !omit_author,
            ("tree_nodes", "context_mode") => !omit_context,
            ("post_effect_runs", "status" | "error_message" | "completed_at") => false,
            _ => true,
        })?;
        for table in [
            "grimodex_db_lineage",
            "grimodex_write_clock",
            "narrative_author_orders",
        ] {
            values.remove(table);
        }
        if marker <= 54 {
            values.retain(|table, _| !table.starts_with("codex_fts"));
        }
        Ok(values)
    };
    let message = if marker == 57 || route == Route::Stamp {
        Some("existing")
    } else {
        None
    };
    let (before, clock, migration_rows, clock_rows) = db.with_conn(|conn| {
        seed(conn)?;
        assert_eq!(
            conn.execute(
                "UPDATE schema_data_migrations SET applied_at='2000-01-01T00:00:00.000Z'
                  WHERE migration_id='narrative-c2-finding-identity-v31'",
                [],
            )?,
            1
        );
        conn.execute(
            "INSERT INTO post_effect_runs
                (id,project_id,effect_type,scope_type,model,prompt_version,status,error_message)
             VALUES ('review','p','review','project','model','v1','running',?1)",
            [message],
        )?;
        if marker <= 59 && route != Route::Stamp {
            conn.execute_batch("DROP TABLE IF EXISTS plot_thread_plans")?;
        }
        if marker <= 57 {
            conn.execute_batch(V57)?;
        } else if marker == 58 && route != Route::Stamp {
            conn.execute_batch(V58)?;
        }
        if marker <= 54 {
            conn.execute_batch(
                "DROP TABLE narrative_codex_context_texts;
                 DROP TABLE narrative_codex_context_clear_marks",
            )?;
            assert!(has_v54_schema_checkpoint_invariants(conn)?);
            if marker == 53 {
                conn.execute_batch(
                    "DROP TABLE narrative_structure_health_changes;
                     DROP TABLE narrative_structure_health_findings",
                )?;
                assert!(has_v53_common_invariants(conn)?);
            }
        } else if marker <= 56 {
            codex_context::strip_context_tables(conn)?;
            if marker == 55 {
                conn.execute_batch(
                    "DROP TABLE codex_state_changes; DROP TABLE codex_state_captures",
                )?;
                assert!(has_v55_schema_checkpoint_invariants(conn)?);
            }
        }
        conn.execute_batch(damage)?;
        conn.pragma_update(None, "user_version", marker)?;
        Ok((
            rows(conn)?,
            read_db_clock(conn)?,
            data_migration_rows(conn)?,
            write_clock_rows(conn)?,
        ))
    })?;
    drop(db);
    let digest = || digest_sha256_file(&path);
    if route == Route::Reject {
        let original = digest()?;
        match entry {
            Entry::Open => assert!(matches!(
                open_or_migrate_workspace_db(workspace)?,
                WorkspaceOpenDbOutcome::SafeMode { .. }
            )),
            Entry::Restore => {
                assert!(preflight_candidate(&path).is_err());
                for ext in ["db-wal", "db-shm"] {
                    assert!(!path.with_extension(ext).exists());
                }
            }
            Entry::Direct => assert!(Database::new(&path)?.migrate().is_err()),
        }
        if entry == Entry::Open {
            assert_eq!(digest()?, original);
        }
        assert_eq!(version(&Connection::open(&path)?)?, marker);
    } else {
        let opened;
        let local;
        let db = match entry {
            Entry::Open => {
                opened = open_workspace(workspace, marker, fast)?;
                &opened.database
            }
            Entry::Restore | Entry::Direct => {
                if entry == Entry::Restore {
                    preflight_candidate(&path)?;
                }
                local = Database::new(&path)?;
                if entry == Entry::Direct {
                    local.migrate()?;
                }
                &local
            }
        };
        db.with_conn(|conn| {
            verify(conn)?;
            let after = rows(conn)?;
            for (table, hash) in &before {
                assert_eq!(after.get(table), Some(hash), "{table}");
            }
            assert_migration_rows_allow_marker_time(
                &migration_rows,
                &data_migration_rows(conn)?,
                full_migration,
            );
            let marker_clock_increment = i64::from(full_migration);
            assert_clock_rows_allow_increment(
                &clock_rows,
                &write_clock_rows(conn)?,
                marker_clock_increment + i64::from(recovers),
            );
            let context = conn.prepare(
                "SELECT 1 FROM pragma_table_info('tree_nodes') WHERE name='context_mode'",
            )?.exists([])?;
            assert_eq!(context, !(fast && omit_context));
            if context && omit_context {
                assert!(conn.prepare("SELECT 1 FROM tree_nodes WHERE id='s' AND context_mode IS NULL")?.exists([])?);
            }
            if omit_author {
                assert!(conn.prepare("SELECT 1 FROM events WHERE id='e' AND author_reveal_scene_id IS NULL")?.exists([])?);
            }
            let state: (String, Option<String>, bool) = conn.query_row(
                "SELECT status,error_message,completed_at IS NOT NULL FROM post_effect_runs WHERE id='review'",
                [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            let expected = if recovers {
                ("failed", message.or(Some("Process terminated unexpectedly")), true)
            } else {
                ("running", message, false)
            };
            assert_eq!((state.0.as_str(), state.1.as_deref(), state.2), expected);
            let now = read_db_clock(conn)?;
            assert_eq!(clock.lineage != now.lineage, entry == Entry::Open && !fast);
            eprintln!("{entry:?} {marker} {damage} seq +{}", now.seq-clock.seq);
            assert_eq!(
                now.seq - clock.seq,
                marker_clock_increment + i64::from(recovers)
            );
            Ok(())
        })?;
    }
    fs::remove_dir_all(workspace)?;
    Ok(())
}

#[test]
fn migration_routes_preserve_existing_data() -> anyhow::Result<()> {
    use Route::*;
    let current = grimodex_core::SCHEMA_VERSION;
    let mut cases = vec![
        (current, "", Current),
        (current, NO_CONTEXT, Current),
        (
            current,
            "DROP INDEX uq_narrative_author_orders_semantic_key",
            Full,
        ),
        (
            current,
            "DROP TRIGGER grimodex_clock_narrative_author_orders_ai",
            Full,
        ),
        (current, "DROP TABLE narrative_author_orders", Full),
        (current, "ALTER TABLE events DROP COLUMN date_origin", Full),
        (current, NO_VERSION, Reject),
        (
            61,
            "ALTER TABLE codex_relations DROP COLUMN category_source; ALTER TABLE codex_relations DROP COLUMN category",
            Differential,
        ),
        (61, "", Stamp),
        (
            60,
            "ALTER TABLE scene_events DROP COLUMN kind",
            Differential,
        ),
        (60, "", Differential),
        (59, "", Differential),
        (58, "", Differential),
        (58, NO_VERSION, Reject),
        (58, NO_CONTEXT, Full),
        (
            58,
            "DROP INDEX uq_narrative_author_orders_semantic_key",
            Full,
        ),
        (57, NO_DIGEST, Reject),
        (57, NO_CONTEXT, Full),
        (57, "", Differential),
        (56, "", Differential),
        (
            56,
            "ALTER TABLE events DROP COLUMN author_reveal_scene_id",
            Differential,
        ),
        (56, NO_CONTEXT, Full),
        (
            56,
            "DROP TRIGGER grimodex_clock_codex_state_changes_au",
            Full,
        ),
        (55, "", Differential),
        (54, "", Differential),
        (53, "", Differential),
    ];
    for marker in [58, 59, 60, 61, current] {
        cases.push((
            marker,
            "ALTER TABLE events DROP COLUMN author_reveal_scene_id",
            Differential,
        ));
    }
    for (marker, damage, route) in cases {
        for entry in [Entry::Restore, Entry::Open, Entry::Direct] {
            eprintln!("{entry:?} {marker} {damage} {route:?}");
            check_upgrade(entry, marker, damage, route)?;
        }
    }
    Ok(())
}

#[test]
fn scene_event_rows_survive_upgrade_from_v59_as_unclassified() -> anyhow::Result<()> {
    let db = Database::new(std::path::Path::new(":memory:"))?;
    db.migrate()?;
    db.with_conn(|conn| {
        seed(conn)?;
        conn.execute_batch(
            "ALTER TABLE scene_events DROP COLUMN kind;
             INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('s2','p','scene');
             INSERT INTO events(id,project_id,title,start_time,start_granularity,precision)
                 VALUES ('e2','p','second',43,'day','unknown');
             INSERT INTO scene_events(scene_id,event_id,incarnation_token)
                 VALUES ('s','e','original'), ('s2','e2','original2');
             PRAGMA user_version=59;",
        )?;
        assert!(!has_current_schema_checkpoint_invariants(conn)?);
        Ok(())
    })?;

    db.migrate()?;
    db.with_conn(|conn| {
        assert_eq!(version(conn)?, grimodex_core::SCHEMA_VERSION);
        let mut stmt = conn.prepare(
            "SELECT scene_id, event_id, incarnation_token, kind FROM scene_events ORDER BY scene_id",
        )?;
        let mut rows = stmt.query([])?;
        for (scene, event, token) in [("s", "e", "original"), ("s2", "e2", "original2")] {
            let row = rows.next()?.expect("missing scene-event link");
            assert_eq!(row.get::<_, String>(0)?, scene);
            assert_eq!(row.get::<_, String>(1)?, event);
            assert_eq!(row.get::<_, String>(2)?, token);
            assert_eq!(row.get::<_, String>(3)?, "unclassified");
        }
        assert!(rows.next()?.is_none());
        Ok(())
    })
}

/// 最新の版で一意の索引・context_mode が欠けた DB を開いても、既に入っている由来と組の行は残る。
/// 欠けた context_mode は fast 経路では直らないので、この試験は値の残存だけを見る。
#[test]
fn current_version_damage_keeps_existing_values() -> anyhow::Result<()> {
    for (damage, fast) in [
        ("DROP INDEX uq_narrative_author_orders_semantic_key", false),
        (NO_CONTEXT, true),
    ] {
        let path = temp_database_path("repair");
        let workspace = path.parent().unwrap();
        let db = Database::new(&path)?;
        db.migrate()?;
        db.with_conn(|conn| {
            seed(conn)?;
            conn.execute_batch("UPDATE events SET date_origin = 'app-provisional' WHERE id = 'e'")?;
            conn.execute_batch(PAIR)?;
            conn.execute_batch(damage)?;
            Ok(())
        })?;
        drop(db);
        let opened = open_workspace(workspace, grimodex_core::SCHEMA_VERSION, fast)?;
        opened.database.with_conn(|conn| {
            assert_eq!(version(conn)?, grimodex_core::SCHEMA_VERSION, "{damage}");
            assert!(
                conn.prepare(
                    "SELECT 1 FROM events WHERE id='e' AND date_origin='app-provisional'"
                )?
                .exists([])?,
                "{damage}"
            );
            assert!(
                conn.prepare("SELECT 1 FROM narrative_author_orders WHERE order_id='o'")?
                    .exists([])?,
                "{damage}"
            );
            Ok(())
        })?;
        drop(opened);
        std::fs::remove_dir_all(workspace)?;
    }
    Ok(())
}

#[test]
fn new_workspace_has_default_project_board_and_current_storage() -> anyhow::Result<()> {
    let path = temp_database_path("fresh");
    let workspace = path.parent().unwrap();
    let opened = open_workspace(workspace, 0, true)?;
    opened.database.with_conn(|conn| {
        verify(conn)?;
        assert!(conn.prepare("SELECT 1 FROM projects p JOIN map_boards b ON b.project_id=p.id WHERE p.id='default-project'")?.exists([])?);
        Ok(())
    })?;
    drop(opened);
    fs::remove_dir_all(workspace)?;
    Ok(())
}

#[test]
fn populated_workspace_upgrades_once() -> anyhow::Result<()> {
    let path = temp_database_path("reopen");
    let workspace = path.parent().unwrap();
    let db = Database::new(&path)?;
    db.migrate()?;
    let rows = db.with_conn(|conn| {
        seed(conn)?;
        conn.execute_batch(V57)?;
        table_digests_for_test(conn)
    })?;
    drop(db);
    let mut previous = None;
    for marker in [57, grimodex_core::SCHEMA_VERSION] {
        let opened = open_workspace(workspace, marker, marker == grimodex_core::SCHEMA_VERSION)?;
        opened.database.with_conn(|conn| {
            verify(conn)?;
            let after = projected_digests(conn, |table, name| {
                table != "events" || name != "date_origin"
            })?;
            for (table, digest) in &rows {
                if table != "grimodex_db_lineage" {
                    assert_eq!(after.get(table), Some(digest), "{table}");
                }
            }
            if let Some(prior) = previous.replace(after.clone()) {
                assert_eq!(prior, after);
            }
            conn.pragma_update(None, "query_only", true)?;
            Ok(())
        })?;
        opened.database.migrate()?;
    }
    fs::remove_dir_all(workspace)?;
    Ok(())
}

#[test]
fn failed_upgrade_preserves_schema_rows_and_clock() -> anyhow::Result<()> {
    #[derive(Clone, Copy)]
    enum Failure {
        Shape,
        Clock,
        Stamp,
    }
    for point in [Failure::Shape, Failure::Clock, Failure::Stamp] {
        let path = temp_database_path("rollback");
        let db = Database::new(&path)?;
        db.migrate()?;
        let (schema, rows) = db.with_conn(|conn| {
            seed(conn)?;
            if matches!(point, Failure::Shape) {
                conn.execute_batch(NO_VERSION)?;
                conn.execute_batch(
                    "ALTER TABLE events DROP COLUMN date_origin; PRAGMA user_version=57",
                )?;
            } else {
                conn.execute_batch(V57)?;
            }
            Ok((sqlite_schema_objects(conn)?, table_digests_for_test(conn)?))
        })?;
        db.with_conn_mut(|conn| {
            conn.authorizer(Some(move |ctx: AuthContext<'_>| {
                match (point, ctx.action) {
                    (
                        Failure::Clock,
                        AuthAction::CreateTrigger {
                            trigger_name: "grimodex_clock_narrative_author_orders_au",
                            ..
                        },
                    ) => Authorization::Deny,
                    (
                        Failure::Stamp,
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
        let err = db.migrate().expect_err("incomplete upgrade");
        db.with_conn_mut(|conn| {
            conn.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
            assert!(conn.is_autocommit());
            assert_eq!(version(conn)?, 57);
            assert_eq!(sqlite_schema_objects(conn)?, schema);
            assert_eq!(table_digests_for_test(conn)?, rows);
            if matches!(point, Failure::Shape) {
                assert!(err.to_string().contains("schema invariants"));
                conn.execute_batch("DROP TABLE narrative_author_orders")?;
            } else {
                assert_eq!(
                    err.downcast_ref::<rusqlite::Error>()
                        .and_then(|e| e.sqlite_error_code()),
                    Some(ErrorCode::AuthorizationForStatementDenied)
                );
            }
            Ok(())
        })?;
        drop(db);
        let db = Database::new(&path)?;
        db.migrate()?;
        db.with_conn(verify)?;
        drop(db);
        fs::remove_dir_all(path.parent().unwrap())?;
    }
    Ok(())
}

#[test]
fn previous_marker_requires_all_current_storage() -> anyhow::Result<()> {
    let db = crate::test_support::fresh_migrated_memory()?;
    db.with_conn(|conn| {
        conn.pragma_update(None, "user_version", 57)?;
        assert!(!is_previous_workspace_schema_write_compatible(conn)?);
        conn.pragma_update(
            None,
            "user_version",
            grimodex_core::PREVIOUS_COMPATIBLE_SCHEMA_VERSION,
        )?;
        assert!(is_previous_workspace_schema_write_compatible(conn)?);
        for ddl in [
            "ALTER TABLE codex_relations DROP COLUMN category",
            "ALTER TABLE codex_relations DROP COLUMN category_source",
            "ALTER TABLE scene_events DROP COLUMN kind",
            "DROP TABLE plot_thread_plans",
            "DROP INDEX idx_plot_thread_plans_thread",
            "DROP TABLE narrative_author_orders",
            "ALTER TABLE events DROP COLUMN date_origin",
            NO_VERSION,
            NO_DIGEST,
            "DROP INDEX uq_narrative_author_orders_semantic_key",
            "DROP TRIGGER grimodex_clock_narrative_author_orders_ad",
        ] {
            conn.execute_batch("SAVEPOINT probe")?;
            conn.execute_batch(ddl)?;
            assert!(
                !is_previous_workspace_schema_write_compatible(conn)?,
                "{ddl}"
            );
            conn.execute_batch("ROLLBACK TO probe; RELEASE probe")?;
        }
        Ok(())
    })
}

#[test]
fn full_upgrade_can_compare_event_snapshots_before_adding_origin() -> anyhow::Result<()> {
    let db = crate::test_support::fresh_migrated_memory()?;
    db.with_conn(|conn| {
        seed(conn)?;
        conn.execute_batch("INSERT INTO scene_events(scene_id,event_id) VALUES ('s','e')")?;
        let expected = crate::agent_writes::collect_event_snapshot(conn, "e")?;
        assert!(expected["eventData"].get("dateOrigin").is_none());
        assert!(expected["sceneLinks"][0].get("kind").is_none());
        conn.execute_batch("ALTER TABLE scene_events DROP COLUMN kind")?;
        conn.execute_batch(V57)?;
        assert_eq!(
            crate::agent_writes::collect_event_snapshot(conn, "e")?,
            expected
        );
        Ok(())
    })
}

#[test]
fn direct_upgrade_adds_storage_before_stamping() -> anyhow::Result<()> {
    let db = crate::test_support::fresh_migrated_memory()?;
    db.with_conn(|conn| {
        seed(conn)?;
        conn.execute_batch(V57)?;
        Ok(())
    })?;
    db.migrate()?;
    db.with_conn(verify)
}

#[test]
fn fresh_and_upgraded_date_columns_match_except_position() -> anyhow::Result<()> {
    let db = crate::test_support::fresh_migrated_memory()?;
    for fresh in [true, false] {
        db.with_conn(|conn| {
            let valid: bool = conn.query_row("SELECT type='TEXT' AND NOT [notnull] AND dflt_value IS NULL
                AND cid=CASE WHEN ?1 THEN (SELECT cid+1 FROM pragma_table_info('events') WHERE name='precision')
                ELSE (SELECT max(cid) FROM pragma_table_info('events')) END
                FROM pragma_table_info('events') WHERE name='date_origin'", [fresh], |r| r.get(0))?;
            assert!(valid, "fresh={fresh}");
            let ddl: String = conn.query_row("SELECT sql FROM sqlite_master WHERE name='events'", [], |r| r.get(0))?;
            assert!(ddl.contains("date_origin TEXT NULL CHECK (date_origin IS NULL OR date_origin = 'app-provisional')"));
            if fresh { conn.execute_batch(V57)?; }
            Ok(())
        })?;
        if fresh {
            db.migrate()?;
        }
    }
    Ok(())
}

#[test]
fn event_origin_survives_participant_updates() -> anyhow::Result<()> {
    let db = crate::test_support::fresh_migrated_memory()?;
    db.with_conn(|conn| {
        seed(conn)?;
        conn.execute_batch("UPDATE events SET date_origin=NULL")?;
        assert!(conn
            .execute_batch("UPDATE events SET date_origin='other'")
            .is_err());
        conn.execute_batch("UPDATE events SET date_origin='app-provisional'")?;
        Ok(())
    })?;
    let version = crate::chronicle::set_event_participants(
        &db,
        crate::chronicle::SetParticipantsPayload {
            project_id: "p".into(),
            event_id: "e".into(),
            event_uid: "uid".into(),
            request_id: "request".into(),
            session_id: "session".into(),
            codex_entry_ids: vec![],
            base_version: 0,
            updated_at: "2026-07-30T00:00:00.000Z".into(),
        },
    )?;
    assert_eq!(version, Some(1));
    db.with_conn(|conn| {
        assert!(conn
            .prepare("SELECT 1 FROM events WHERE id='e' AND date_origin='app-provisional'")?
            .exists([])?);
        Ok(())
    })
}

#[test]
fn author_order_constraints_and_project_cascade() -> anyhow::Result<()> {
    let db = crate::test_support::fresh_migrated_memory()?;
    db.with_conn(|conn| {
        seed(conn)?;
        let expected = expected_clock_trigger_names(&clock_target_tables(conn)?);
        for suffix in ["ai", "au", "ad"] {
            let name = format!("grimodex_clock_narrative_author_orders_{suffix}");
            assert!(expected.contains(&name));
            assert!(conn
                .prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?1")?
                .exists([name])?);
        }
        conn.execute_batch(PAIR)?;
        for sql in [
            PAIR.replace("'o'", "'second'"),
            "UPDATE narrative_author_orders SET before_kind='event', before_id='e'".into(),
            "UPDATE narrative_author_orders SET before_kind='other'".into(),
            "UPDATE narrative_author_orders SET after_kind='other'".into(),
            "UPDATE narrative_author_orders SET relation='after'".into(),
            "UPDATE narrative_author_orders SET saved_mark='known'".into(),
            "UPDATE narrative_author_orders SET row_version=-1".into(),
        ] {
            assert_eq!(
                conn.execute_batch(&sql).unwrap_err().sqlite_error_code(),
                Some(ErrorCode::ConstraintViolation),
                "{sql}"
            );
        }
        conn.execute_batch("INSERT INTO projects(id) VALUES ('other')")?;
        conn.execute_batch(&PAIR.replace("'o'", "'other'").replace("'p'", "'other'"))?;
        conn.execute_batch("DELETE FROM projects WHERE id='other'")?;
        assert!(!conn
            .prepare("SELECT 1 FROM narrative_author_orders WHERE project_id='other'")?
            .exists([])?);
        assert!(conn
            .prepare("SELECT 1 FROM narrative_author_orders WHERE project_id='p'")?
            .exists([])?);
        Ok(())
    })
}

#[test]
fn deleting_endpoints_preserves_author_order() -> anyhow::Result<()> {
    let db = crate::test_support::fresh_migrated_memory()?;
    db.with_conn(|conn| {
        seed(conn)?;
        conn.execute_batch(PAIR)?;
        let before = table_digests_for_test(conn)?["narrative_author_orders"];
        for sql in [
            "DELETE FROM tree_nodes WHERE id='s'",
            "DELETE FROM events WHERE id='e'",
        ] {
            assert_eq!(conn.execute(sql, [])?, 1);
            assert_eq!(
                table_digests_for_test(conn)?["narrative_author_orders"],
                before
            );
        }
        Ok(())
    })
}
