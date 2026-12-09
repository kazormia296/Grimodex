//! Release Gate A: shadow migration supervisor contracts.
//!
//! These tests exercise on-disk workspaces. They intentionally call the public
//! supervisor API rather than `Database::migrate()` on the live path.

use grimodex_core::SCHEMA_VERSION;
use grimodex_db::migration_supervisor::{self, WorkspaceOpenDbOutcome};
use grimodex_db::Database;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};

#[cfg(feature = "test-failpoints")]
use grimodex_db::migration_supervisor::Failpoint;

fn temp_workspace(label: &str) -> PathBuf {
    let root =
        std::env::temp_dir().join(format!("grimodex-mig-sup-{label}-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create workspace");
    root
}

fn sha256_file(path: &Path) -> String {
    let mut file = fs::File::open(path).expect("open");
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 8192];
    loop {
        let n = file.read(&mut buf).expect("read");
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    hex::encode(hasher.finalize())
}

fn seed_legacy_db(path: &Path, user_version: i32) {
    // Empty SQLite file stamped with an older/newer user_version. Avoid creating
    // partial legacy tables that conflict with migrate()'s additive ALTER path.
    let conn = rusqlite::Connection::open(path).expect("open seed");
    conn.pragma_update(None, "journal_mode", "WAL")
        .expect("wal");
    conn.pragma_update(None, "user_version", user_version)
        .expect("stamp version");
}

fn live_user_version(ws: &Path) -> i32 {
    let db = Database::new(&ws.join("grimodex.db")).expect("open live");
    db.with_conn(|conn| Ok(conn.pragma_query_value(None, "user_version", |row| row.get(0))?))
        .expect("read version")
}

#[cfg(feature = "test-failpoints")]
fn observe_user_version_read_only(path: &Path) -> Option<i32> {
    // This helper is used while another thread owns the migration lease. Do
    // not use Database::new here: its trusted-writer setup negotiates WAL mode
    // and waits up to five seconds on SQLITE_BUSY, so an observational poll
    // can otherwise contend with the seal/replace operation it is observing.
    let conn =
        rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .ok()?;
    conn.pragma_query_value(None, "user_version", |row| row.get(0))
        .ok()
}

fn live_table_exists(ws: &Path, table: &str) -> bool {
    let db = Database::new(&ws.join("grimodex.db")).expect("open live");
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1
             )",
            [table],
            |row| row.get::<_, i64>(0),
        )? != 0)
    })
    .expect("inspect table")
}

#[test]
fn same_schema_opens_without_migration_snapshot() {
    assert_eq!(SCHEMA_VERSION, 55);
    let ws = temp_workspace("same");
    let db_path = ws.join("grimodex.db");
    // Create a fully migrated live DB first.
    {
        let db = Database::new(&db_path).expect("new");
        db.migrate().expect("migrate once");
    }
    let before = sha256_file(&db_path);
    let outcome = migration_supervisor::open_or_migrate_workspace_db(&ws).expect("open");
    match outcome {
        WorkspaceOpenDbOutcome::Ready {
            from_schema,
            to_schema,
            opened,
        } => {
            assert_eq!(from_schema, SCHEMA_VERSION);
            assert_eq!(to_schema, SCHEMA_VERSION);
            // Shared lease must remain held for authority lifetime.
            let exclusive = grimodex_db::workspace_lease::acquire_exclusive(
                &ws,
                std::time::Duration::from_millis(50),
            );
            assert!(
                exclusive.is_err(),
                "shared lease on Ready must block exclusive"
            );
            drop(opened);
        }
        other => panic!("expected Ready, got {other:?}"),
    }
    assert_eq!(sha256_file(&db_path), before);
    let snaps = ws.join("backups/migrations");
    assert!(
        !snaps.exists() || fs::read_dir(&snaps).unwrap().next().is_none(),
        "same-schema open must not create migration snapshots"
    );
}

#[test]
fn schema_20_shadow_migrates_through_21_to_22_and_preserves_existing_rows() {
    assert_eq!(
        SCHEMA_VERSION, 55,
        "Gate C1 owns the SCHEMA 21 -> 22 step exercised below; later schemas through 55 migrate on top"
    );
    let ws = temp_workspace("schema-20-through-22");
    let db_path = ws.join("grimodex.db");

    // Start from the complete current physical schema, remove only the Gate C0
    // tables, then stamp 20. This preserves the exact Gate B2 schema rather
    // than trying to maintain a second hand-written SCHEMA 20 fixture.
    {
        let db = Database::new(&db_path).expect("new");
        db.migrate().expect("migrate current");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title) VALUES ('project-from-20', 'Preserve Me')",
                [],
            )?;
            conn.execute_batch(
                "PRAGMA foreign_keys = OFF;
                 DROP TABLE narrative_change_events;
                 DROP TABLE narrative_change_transactions;
                 DROP TABLE narrative_change_cursors;
                 DROP TABLE narrative_change_sets;
                 PRAGMA user_version = 20;
                 PRAGMA foreign_keys = ON;",
            )?;
            Ok(())
        })
        .expect("shape schema 20 fixture");
    }
    assert_eq!(live_user_version(&ws), 20);
    assert!(!live_table_exists(&ws, "narrative_change_transactions"));

    let outcome = migration_supervisor::open_or_migrate_workspace_db(&ws).expect("migrate 20");
    match outcome {
        WorkspaceOpenDbOutcome::Migrated {
            from_schema,
            to_schema,
            opened,
            ..
        } => {
            assert_eq!(from_schema, 20);
            assert_eq!(to_schema, SCHEMA_VERSION);
            drop(opened);
        }
        other => panic!("expected Migrated for SCHEMA 20, got {other:?}"),
    }

    assert_eq!(live_user_version(&ws), SCHEMA_VERSION);
    for table in [
        "narrative_change_transactions",
        "narrative_change_events",
        "narrative_change_cursors",
        "narrative_change_sets",
    ] {
        assert!(
            live_table_exists(&ws, table),
            "missing migrated table {table}"
        );
    }
    let db = Database::new(&db_path).expect("reopen migrated");
    let title: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT title FROM projects WHERE id = 'project-from-20'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("preserved row");
    assert_eq!(title, "Preserve Me");
}

#[test]
fn schema_21_shadow_migrates_to_22_and_backfills_transaction_origins() {
    assert_eq!(
        SCHEMA_VERSION, 55,
        "Gate C1 owns the SCHEMA 21 -> 22 step exercised below; later schemas through 55 migrate on top"
    );
    let ws = temp_workspace("schema-21-to-22");
    let db_path = ws.join("grimodex.db");

    // Seed a complete current database, then replace only the SCHEMA 22 parent
    // table with the exact SCHEMA 21 shape. Keeping its child event proves the
    // parent rebuild preserves both rows and foreign-key identity.
    {
        let db = Database::new(&db_path).expect("new");
        db.migrate().expect("migrate current");
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id, title) VALUES ('project-from-21', 'Preserve Me');
                 INSERT INTO change_events
                    (event_uid, project_id, domain, op_type, payload, session_id,
                     sequence, timestamp, prev_hash, hash)
                 VALUES
                    ('event-forward', 'project-from-21', 'narrative.commit.apply',
                     'narrative.commit.apply', '{}', 'session-1', 1, 1, '', 'hash-1'),
                    ('event-undo', 'project-from-21', 'narrative.commit.undo',
                     'narrative.commit.undo', '{}', 'session-1', 2, 2, 'hash-1', 'hash-2'),
                    ('event-redo', 'project-from-21', 'narrative.commit.redo',
                     'narrative.commit.redo', '{}', 'session-1', 3, 3, 'hash-2', 'hash-3');
                 INSERT INTO narrative_change_transactions
                    (id, project_id, request_id, source_domain,
                     source_change_event_uid, source_change_event_sequence,
                     cause_kind, origin, original_transaction_id, commit_id,
                     journal_id, application_ids_json, payload_digest, created_at)
                 VALUES
                    ('tx-forward', 'project-from-21', 'request-forward',
                     'narrative.commit.apply', 'event-forward', 1, 'forward',
                     'ai-apply', NULL, NULL, NULL, '[]', 'digest-forward', '2026-08-13T00:00:00Z'),
                    ('tx-undo', 'project-from-21', 'request-undo',
                     'narrative.commit.undo', 'event-undo', 2, 'undo',
                     'undo', 'tx-forward', NULL, NULL, '[]', 'digest-undo', '2026-08-13T00:01:00Z'),
                    ('tx-redo', 'project-from-21', 'request-redo',
                     'narrative.commit.redo', 'event-redo', 3, 'redo',
                     'redo', 'tx-forward', NULL, NULL, '[]', 'digest-redo', '2026-08-13T00:02:00Z');
                 INSERT INTO narrative_change_events
                    (id, project_id, transaction_id, canonical_change_event_uid,
                     canonical_sequence, event_ordinal, object_key_json,
                     change_kind, mutation_kind, changed_paths_json, occurred_at)
                 VALUES
                    ('feed-event-forward', 'project-from-21', 'tx-forward',
                     'event-forward', 1, 0, '{\"kind\":\"project\"}',
                     'metadata', 'update', '[]', '2026-08-13T00:00:00Z');

                 -- SCHEMA 21 predates all timelapse baseline triggers; remove
                 -- every future trigger for historical fidelity. The Codex
                 -- trigger also depends on the transaction table replaced below.
                 DROP TRIGGER IF EXISTS timelapse_scene_creation_baseline;
                 DROP TRIGGER IF EXISTS timelapse_codex_creation_baseline;
                 DROP TRIGGER IF EXISTS timelapse_snippet_creation_baseline;
                 PRAGMA foreign_keys = OFF;
                 CREATE TABLE narrative_change_transactions_v21 (
                    id                           TEXT NOT NULL,
                    project_id                   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    request_id                   TEXT NOT NULL CHECK(length(request_id) > 0),
                    source_domain                TEXT NOT NULL CHECK(length(source_domain) > 0),
                    source_change_event_uid      TEXT NOT NULL CHECK(length(source_change_event_uid) > 0),
                    source_change_event_sequence INTEGER NOT NULL CHECK(source_change_event_sequence > 0),
                    cause_kind                   TEXT NOT NULL CHECK(cause_kind IN ('forward','undo','redo')),
                    original_transaction_id      TEXT,
                    commit_id                    TEXT,
                    journal_id                   TEXT,
                    application_ids_json         TEXT NOT NULL DEFAULT '[]'
                        CHECK(json_valid(application_ids_json) AND json_type(application_ids_json) = 'array'),
                    payload_digest               TEXT NOT NULL CHECK(length(payload_digest) > 0),
                    created_at                   TEXT NOT NULL,
                    PRIMARY KEY(id),
                    UNIQUE(project_id, id),
                    UNIQUE(project_id, source_domain, request_id),
                    UNIQUE(project_id, source_change_event_uid),
                    FOREIGN KEY(project_id, source_change_event_uid)
                        REFERENCES change_events(project_id, event_uid) ON DELETE RESTRICT,
                    FOREIGN KEY(project_id, original_transaction_id)
                        REFERENCES narrative_change_transactions(project_id, id) ON DELETE CASCADE
                 );
                 INSERT INTO narrative_change_transactions_v21
                    (id, project_id, request_id, source_domain,
                     source_change_event_uid, source_change_event_sequence,
                     cause_kind, original_transaction_id, commit_id, journal_id,
                     application_ids_json, payload_digest, created_at)
                 SELECT id, project_id, request_id, source_domain,
                        source_change_event_uid, source_change_event_sequence,
                        cause_kind, original_transaction_id, commit_id, journal_id,
                        application_ids_json, payload_digest, created_at
                   FROM narrative_change_transactions;
                 DROP TABLE narrative_change_transactions;
                 ALTER TABLE narrative_change_transactions_v21
                    RENAME TO narrative_change_transactions;
                 CREATE INDEX idx_narrative_change_transactions_project_sequence
                    ON narrative_change_transactions(project_id, source_change_event_sequence);
                 PRAGMA user_version = 21;
                 PRAGMA foreign_keys = ON;",
            )?;
            Ok(())
        })
        .expect("shape schema 21 fixture");
    }

    assert_eq!(live_user_version(&ws), 21);
    let outcome = migration_supervisor::open_or_migrate_workspace_db(&ws).expect("migrate 21");
    match outcome {
        WorkspaceOpenDbOutcome::Migrated {
            from_schema,
            to_schema,
            opened,
            ..
        } => {
            assert_eq!(from_schema, 21);
            assert_eq!(to_schema, SCHEMA_VERSION);
            drop(opened);
        }
        other => panic!("expected Migrated for SCHEMA 21, got {other:?}"),
    }

    let db = Database::new(&db_path).expect("reopen migrated");
    db.with_conn(|conn| {
        let origins = conn
            .prepare("SELECT id, origin FROM narrative_change_transactions ORDER BY id")?
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        assert_eq!(
            origins,
            vec![
                // SCHEMA 21 did not retain the forward writer origin. Do not
                // fabricate human/AI/import provenance during the rebuild;
                // mark that historical ambiguity as a migration backfill.
                ("tx-forward".to_string(), "migration".to_string()),
                ("tx-redo".to_string(), "redo".to_string()),
                ("tx-undo".to_string(), "undo".to_string()),
            ]
        );
        let undo_journal_column: (String, i64, Option<String>) = conn.query_row(
            "SELECT type, \"notnull\", dflt_value
               FROM pragma_table_info('narrative_change_transactions')
              WHERE name = 'undo_journal_id'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        assert_eq!(undo_journal_column, ("TEXT".to_string(), 0, None));
        let correlated_undo_journals: i64 = conn.query_row(
            "SELECT COUNT(*) FROM narrative_change_transactions
              WHERE undo_journal_id IS NOT NULL",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(correlated_undo_journals, 0);
        let child_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM narrative_change_events
              WHERE transaction_id = 'tx-forward'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(child_count, 1, "parent rebuild must preserve child events");
        let fk_errors: i64 =
            conn.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |row| {
                row.get(0)
            })?;
        assert_eq!(fk_errors, 0);
        assert!(grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants(conn)?);
        Ok(())
    })
    .expect("verify SCHEMA 22 origin migration");
}

#[test]
fn legacy_schema_shadow_migrates_and_keeps_snapshot() {
    let ws = temp_workspace("legacy");
    let db_path = ws.join("grimodex.db");
    seed_legacy_db(&db_path, 0);
    let before = sha256_file(&db_path);

    let outcome = migration_supervisor::open_or_migrate_workspace_db(&ws).expect("migrate");
    match outcome {
        WorkspaceOpenDbOutcome::Migrated {
            from_schema,
            to_schema,
            receipt_path,
            opened,
        } => {
            assert_eq!(from_schema, 0);
            assert_eq!(to_schema, SCHEMA_VERSION);
            assert!(receipt_path.exists());
            assert!(
                receipt_path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .starts_with("receipt-"),
                "receipt_path must point at the receipt file, got {receipt_path:?}"
            );
            drop(opened);
        }
        other => panic!("expected Migrated, got {other:?}"),
    }
    assert_eq!(live_user_version(&ws), SCHEMA_VERSION);
    assert_ne!(sha256_file(&db_path), before, "live DB must be replaced");

    let snaps = fs::read_dir(ws.join("backups/migrations"))
        .expect("migrations dir")
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("db"))
        .count();
    assert!(snaps >= 1, "migration snapshot must remain");
}

const HOLD_DATABASE_ENV: &str = "GRIMODEX_TEST_HOLD_DATABASE";
const HOLD_WITHOUT_WRITING_ENV: &str = "GRIMODEX_TEST_HOLD_WITHOUT_WRITING";

/// Not a test of its own: the other process of the tests below.
#[test]
fn database_holder_process() {
    let Some(path) = std::env::var_os(HOLD_DATABASE_ENV) else {
        return;
    };
    let conn = rusqlite::Connection::open(PathBuf::from(path)).expect("holder open");
    // A table of its own would count as schema damage on a current database.
    let sql = if std::env::var_os(HOLD_WITHOUT_WRITING_ENV).is_some() {
        "SELECT count(*) FROM sqlite_master;"
    } else {
        "CREATE TABLE IF NOT EXISTS holder_marks(n); INSERT INTO holder_marks VALUES(1);"
    };
    let mark = || {
        conn.execute_batch(sql).expect("holder statement");
        println!("HOLDER_MARKED");
        std::io::stdout().flush().expect("flush");
    };
    mark();
    for line in std::io::stdin().lines() {
        match line.expect("holder command").as_str() {
            "mark" => mark(),
            _ => break,
        }
    }
}

/// A separate process that keeps `grimodex.db` open, as a client that knows
/// nothing about the workspace lease would.
struct DatabaseHolder {
    child: std::process::Child,
    stdout: std::io::BufReader<std::process::ChildStdout>,
}

impl DatabaseHolder {
    fn writing(db_path: &Path) -> Self {
        Self::start(db_path, false)
    }

    fn reading(db_path: &Path) -> Self {
        Self::start(db_path, true)
    }

    fn start(db_path: &Path, read_only: bool) -> Self {
        let mut command = std::process::Command::new(std::env::current_exe().expect("test binary"));
        if read_only {
            command.env(HOLD_WITHOUT_WRITING_ENV, "1");
        }
        let mut child = command
            .args([
                "database_holder_process",
                "--exact",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(HOLD_DATABASE_ENV, db_path)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .expect("spawn holder");
        let stdout = std::io::BufReader::new(child.stdout.take().expect("holder stdout"));
        let mut holder = Self { child, stdout };
        holder.wait_for_mark();
        holder
    }

    fn wait_for_mark(&mut self) {
        loop {
            let mut line = String::new();
            let read = self.stdout.read_line(&mut line).expect("holder output");
            assert_ne!(read, 0, "holder process ended early");
            if line.contains("HOLDER_MARKED") {
                return;
            }
        }
    }

    fn mark(&mut self) {
        let stdin = self.child.stdin.as_mut().expect("holder stdin");
        writeln!(stdin, "mark").expect("ask holder to write");
        self.wait_for_mark();
    }

    fn stop(mut self) {
        drop(self.child.stdin.take());
        let mut rest = String::new();
        self.stdout
            .read_to_string(&mut rest)
            .expect("holder output");
        assert!(self.child.wait().expect("holder exit").success(), "{rest}");
    }
}

impl Drop for DatabaseHolder {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn read_live(db_path: &Path, sql: &str) -> i64 {
    rusqlite::Connection::open_with_flags(db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .expect("open read only")
        .query_row(sql, [], |row| row.get(0))
        .expect("read live")
}

fn migration_artifacts(ws: &Path) -> Vec<String> {
    let names = |dir: PathBuf| {
        fs::read_dir(dir)
            .into_iter()
            .flatten()
            .map(|entry| {
                entry
                    .expect("entry")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect::<Vec<_>>()
    };
    let mut found = names(ws.join("backups/migrations"));
    found.extend(
        names(ws.to_path_buf())
            .into_iter()
            .filter(|name| name.contains(".migration-")),
    );
    found
}

#[test]
fn upgrade_waits_for_other_processes_to_close_the_database() {
    let ws = temp_workspace("in-use");
    let db_path = ws.join("grimodex.db");
    seed_legacy_db(&db_path, 0);
    let mut holder = DatabaseHolder::writing(&db_path);

    let error = migration_supervisor::open_or_migrate_workspace_db(&ws)
        .expect_err("upgrade must not start while the database is open elsewhere");
    assert!(
        error.to_string().contains("WORKSPACE_DATABASE_IN_USE"),
        "{error}"
    );
    assert_eq!(read_live(&db_path, "PRAGMA user_version"), 0);
    assert_eq!(migration_artifacts(&ws), Vec::<String>::new());
    // The other process is not disturbed.
    holder.mark();
    holder.stop();

    match migration_supervisor::open_or_migrate_workspace_db(&ws).expect("upgrade") {
        WorkspaceOpenDbOutcome::Migrated { opened, .. } => drop(opened),
        other => panic!("expected Migrated, got {other:?}"),
    }
    assert_eq!(live_user_version(&ws), SCHEMA_VERSION);
    assert_eq!(read_live(&db_path, "SELECT count(*) FROM holder_marks"), 2);
}

#[test]
fn current_schema_opens_while_another_process_has_the_database_open() {
    let ws = temp_workspace("in-use-current");
    let db_path = ws.join("grimodex.db");
    Database::new(&db_path)
        .expect("new")
        .migrate()
        .expect("migrate once");
    let holder = DatabaseHolder::reading(&db_path);

    match migration_supervisor::open_or_migrate_workspace_db(&ws).expect("open") {
        WorkspaceOpenDbOutcome::Ready { opened, .. } => drop(opened),
        other => panic!("expected Ready, got {other:?}"),
    }
    holder.stop();
}

#[cfg(feature = "test-failpoints")]
#[test]
fn commit_by_another_connection_during_upgrade_stops_the_replacement() {
    let ws = temp_workspace("commit-during-upgrade");
    let db_path = ws.join("grimodex.db");
    seed_legacy_db(&db_path, 0);

    let error = migration_supervisor::open_or_migrate_workspace_db_with_failpoint(
        &ws,
        Some(Failpoint::ForeignCommitBeforeReplace),
    )
    .expect_err("the live database must not be replaced");
    assert!(
        error.to_string().contains("WORKSPACE_DATABASE_IN_USE"),
        "{error}"
    );
    assert_eq!(read_live(&db_path, "PRAGMA user_version"), 0);
    assert!(live_table_exists(&ws, "foreign_commit"));

    match migration_supervisor::open_or_migrate_workspace_db(&ws).expect("upgrade") {
        WorkspaceOpenDbOutcome::Migrated { opened, .. } => drop(opened),
        other => panic!("expected Migrated, got {other:?}"),
    }
    assert!(live_table_exists(&ws, "foreign_commit"));
}

#[test]
fn newer_schema_enters_safe_mode_without_touching_live() {
    let ws = temp_workspace("newer");
    let db_path = ws.join("grimodex.db");
    seed_legacy_db(&db_path, SCHEMA_VERSION + 7);
    let before = sha256_file(&db_path);

    let outcome = migration_supervisor::open_or_migrate_workspace_db(&ws).expect("inspect");
    match outcome {
        WorkspaceOpenDbOutcome::SafeMode { reason, .. } => {
            assert!(
                reason.contains("newer") || reason.contains("WORKSPACE_SAFE_MODE"),
                "reason={reason}"
            );
        }
        other => panic!("expected SafeMode, got {other:?}"),
    }
    assert_eq!(sha256_file(&db_path), before);
    assert_eq!(live_user_version(&ws), SCHEMA_VERSION + 7);
}

#[test]
fn current_marker_missing_invariants_uses_shadow_path() {
    let ws = temp_workspace("missing-inv");
    let db_path = ws.join("grimodex.db");
    // Current user_version but empty physical schema → must not take Ready /
    // live migrate(); must shadow-migrate instead.
    seed_legacy_db(&db_path, SCHEMA_VERSION);

    let outcome = migration_supervisor::open_or_migrate_workspace_db(&ws).expect("migrate");
    match outcome {
        WorkspaceOpenDbOutcome::Migrated {
            from_schema,
            to_schema,
            opened,
            ..
        } => {
            assert_eq!(from_schema, SCHEMA_VERSION);
            assert_eq!(to_schema, SCHEMA_VERSION);
            drop(opened);
        }
        other => panic!("expected Migrated via shadow path, got {other:?}"),
    }
    assert_eq!(live_user_version(&ws), SCHEMA_VERSION);
}

#[test]
fn session_work_missing_tables_shadow_migrate_from_51_through_54_or_repair_55() {
    use grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants;

    for from_version in [51, 52, 53, 54, SCHEMA_VERSION] {
        let ws = temp_workspace(&format!("missing-session-work-{from_version}"));
        let db_path = ws.join("grimodex.db");
        {
            let db = Database::new(&db_path).expect("new database");
            db.migrate().expect("create current schema");
            db.with_conn(|conn| {
                conn.execute_batch(
                    "INSERT INTO chat_sessions(id, project_id) VALUES ('s', 'default-project');
                     DROP TABLE session_work_task_links;
                     DROP TABLE session_work_tasks;
                     DROP TABLE session_work_plans;",
                )?;
                conn.pragma_update(None, "user_version", from_version)?;
                assert!(!has_current_schema_checkpoint_invariants(conn)?);
                Ok(())
            })
            .expect("prepare database with all three tables missing");
        }

        let outcome = migration_supervisor::open_or_migrate_workspace_db(&ws).expect("migrate");
        match outcome {
            WorkspaceOpenDbOutcome::Migrated {
                from_schema,
                to_schema,
                opened,
                ..
            } => {
                assert_eq!((from_schema, to_schema), (from_version, SCHEMA_VERSION));
                drop(opened);
            }
            other => panic!(
                "expected session work tables to be installed via shadow migration, got {other:?}"
            ),
        }

        let reopened = migration_supervisor::open_or_migrate_workspace_db(&ws).expect("reopen");
        assert!(
            matches!(reopened, WorkspaceOpenDbOutcome::Ready { .. }),
            "{reopened:?}"
        );
        drop(reopened);
        let db = Database::new(&db_path).expect("open live");
        db.with_conn(|conn| {
            assert!(has_current_schema_checkpoint_invariants(conn)?);
            let session_count: i64 = conn.query_row(
                "SELECT count(*) FROM chat_sessions WHERE id='s' AND project_id='default-project'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(session_count, 1);
            Ok(())
        })
        .expect("verify current schema and existing chat session");
        drop(db);
        fs::remove_dir_all(ws).expect("remove test workspace");
    }
}

#[test]
fn current_schema_without_scene_ref_shadow_migrates_then_opens_on_fast_path() {
    use grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants;

    let ws = temp_workspace("missing-scene-ref");
    let db_path = ws.join("grimodex.db");
    {
        let db = Database::new(&db_path).expect("new database");
        db.migrate().expect("migrate current");
        db.with_conn(|conn| {
            assert!(has_current_schema_checkpoint_invariants(conn)?);
            conn.execute_batch(
                "DROP TRIGGER change_events_scene_ref_capture;
                 ALTER TABLE change_events DROP COLUMN scene_ref;",
            )?;
            assert!(!has_current_schema_checkpoint_invariants(conn)?);
            Ok(())
        })
        .expect("remove scene_ref from current schema");
    }
    assert_eq!(live_user_version(&ws), SCHEMA_VERSION);

    #[cfg(feature = "test-failpoints")]
    {
        let before = sha256_file(&db_path);
        let error = migration_supervisor::open_or_migrate_workspace_db_with_failpoint(
            &ws,
            Some(Failpoint::DiskFull),
        )
        .expect_err("insufficient capacity aborts before snapshot");
        assert!(matches!(
            error,
            migration_supervisor::MigrationSupervisorError::Failpoint(Failpoint::DiskFull)
        ));
        assert!(!ws.join("backups/migrations").exists());
        assert_eq!(sha256_file(&db_path), before);
    }

    let outcome = migration_supervisor::open_or_migrate_workspace_db(&ws).expect("shadow migrate");
    match outcome {
        WorkspaceOpenDbOutcome::Migrated {
            from_schema,
            to_schema,
            receipt_path,
            opened,
        } => {
            assert_eq!((from_schema, to_schema), (SCHEMA_VERSION, SCHEMA_VERSION));
            assert!(receipt_path.is_file());
            drop(opened);
        }
        other => panic!("expected an in-version shadow migration, got {other:?}"),
    }
    let snapshots = || {
        fs::read_dir(ws.join("backups/migrations"))
            .expect("migration snapshots directory")
            .map(|entry| entry.expect("snapshot entry").path())
            .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("db"))
            .collect::<Vec<_>>()
    };
    let saved = snapshots();
    assert_eq!(saved.len(), 1);
    let snapshot = rusqlite::Connection::open_with_flags(
        &saved[0],
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .expect("open pre-migration snapshot");
    assert!(!has_current_schema_checkpoint_invariants(&snapshot).expect("snapshot checkpoint"));
    let live =
        rusqlite::Connection::open_with_flags(&db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .expect("open migrated DB");
    assert!(has_current_schema_checkpoint_invariants(&live).expect("live checkpoint"));
    drop(live);

    let before = sha256_file(&db_path);
    let reopened =
        migration_supervisor::open_or_migrate_workspace_db(&ws).expect("reopen current schema");
    assert!(
        matches!(reopened, WorkspaceOpenDbOutcome::Ready { .. }),
        "{reopened:?}"
    );
    drop(reopened);
    assert_eq!(sha256_file(&db_path), before);
    assert_eq!(snapshots(), saved);
}

#[test]
fn current_marker_missing_change_feed_index_is_shadow_repaired() {
    let ws = temp_workspace("missing-feed-index");
    let db_path = ws.join("grimodex.db");
    {
        let db = Database::new(&db_path).expect("new");
        db.migrate().expect("migrate current");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title) VALUES ('preserved-index-repair', 'Keep')",
                [],
            )?;
            conn.execute_batch("DROP INDEX idx_narrative_change_events_project_sequence;")?;
            assert!(
                !grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants(conn)?,
                "missing feed index must invalidate the current checkpoint"
            );
            Ok(())
        })
        .expect("shape missing-index fixture");
    }

    let outcome = migration_supervisor::open_or_migrate_workspace_db(&ws).expect("repair");
    match outcome {
        WorkspaceOpenDbOutcome::Migrated {
            from_schema,
            to_schema,
            opened,
            ..
        } => {
            assert_eq!(from_schema, SCHEMA_VERSION);
            assert_eq!(to_schema, SCHEMA_VERSION);
            drop(opened);
        }
        other => panic!("expected shadow repair, got {other:?}"),
    }

    let db = Database::new(&db_path).expect("reopen repaired");
    db.with_conn(|conn| {
        assert!(grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants(conn)?);
        let title: String = conn.query_row(
            "SELECT title FROM projects WHERE id = 'preserved-index-repair'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(title, "Keep");
        Ok(())
    })
    .expect("verify repaired workspace");
}

/// 旧形（guard 付き）の `_en` FTS の AFTER DELETE trigger を持つ現行版の DB は、同版でも
/// 不変条件が偽になり shadow migration で修復される。修復の後は孤児が消え、保存が通り、
/// 次の open は fast path（snapshot も live の書き換えも無し）に戻る。
#[test]
fn current_marker_with_guarded_en_fts_delete_triggers_is_shadow_repaired_then_fast_path() {
    let orphan_rows = |conn: &rusqlite::Connection,
                       base: &str,
                       fts: &str|
     -> rusqlite::Result<i64> {
        conn.query_row(
            &format!("SELECT count(*) FROM {fts} WHERE rowid NOT IN (SELECT rowid FROM {base})"),
            [],
            |row| row.get(0),
        )
    };
    let ws = temp_workspace("guarded-en-fts");
    let db_path = ws.join("grimodex.db");
    {
        let db = Database::new(&db_path).expect("new");
        db.migrate().expect("migrate current");
        db.with_conn(|conn| {
            // 生きた英語 project `pk` の行を先に、消す英語 project `pe` の行を後（末尾）に入れる。
            conn.execute_batch(
                "INSERT INTO projects (id, title, language) VALUES ('pk','Keep','en'), ('pe','Gone','en');
                 INSERT INTO chat_sessions (id, project_id, title, model)
                   VALUES ('sk1','pk','K1','m'), ('se1','pe','E1','m');
                 INSERT INTO chat_messages (id, session_id, role, content) VALUES
                   ('keep1','sk1','assistant','keepchat survives'),
                   ('gone1','se1','assistant','orphanchat leaves');
                 INSERT INTO codex_entries (id, project_id, name, content) VALUES
                   ('kc','pk','Keepcodex','keepcodexbody'), ('gc','pe','Gonecodex','orphancodexbody');
                 INSERT INTO snippets (id, project_id, title, content) VALUES
                   ('ks','pk','Keepsnip','keepsnipbody'), ('gs','pe','Gonesnip','orphansnipbody');
                 -- 旧 build の状態：guard 付きの 3 本で、`en_ad_unguarded` の旗は無い。
                 DROP TRIGGER chat_messages_fts_en_ad;
                 CREATE TRIGGER chat_messages_fts_en_ad AFTER DELETE ON chat_messages WHEN (SELECT language FROM projects WHERE id = (SELECT project_id FROM chat_sessions WHERE id = old.session_id)) LIKE 'en%' BEGIN DELETE FROM chat_messages_fts_en WHERE rowid = old.rowid; END;
                 DROP TRIGGER codex_fts_en_ad;
                 CREATE TRIGGER codex_fts_en_ad AFTER DELETE ON codex_entries WHEN (SELECT language FROM projects WHERE id = old.project_id) LIKE 'en%' BEGIN DELETE FROM codex_fts_en WHERE rowid = old.rowid; END;
                 DROP TRIGGER snippets_fts_en_ad;
                 CREATE TRIGGER snippets_fts_en_ad AFTER DELETE ON snippets WHEN (SELECT language FROM projects WHERE id = old.project_id) LIKE 'en%' BEGIN DELETE FROM snippets_fts_en WHERE rowid = old.rowid; END;
                 DELETE FROM fts_meta WHERE key = 'en_ad_unguarded';
                 DELETE FROM projects WHERE id = 'pe';",
            )?;
            assert!(
                !grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants(conn)?,
                "guard 付きの delete trigger は現行の checkpoint を偽にする"
            );
            for (base, fts) in [
                ("chat_messages", "chat_messages_fts_en"),
                ("codex_entries", "codex_fts_en"),
                ("snippets", "snippets_fts_en"),
            ] {
                assert_eq!(orphan_rows(conn, base, fts)?, 1, "事前条件：{fts} に孤児が 1 行");
            }
            Ok(())
        })
        .expect("shape guarded-trigger fixture");
    }

    let outcome = migration_supervisor::open_or_migrate_workspace_db(&ws).expect("repair");
    match outcome {
        WorkspaceOpenDbOutcome::Migrated {
            from_schema,
            to_schema,
            opened,
            ..
        } => {
            assert_eq!(from_schema, SCHEMA_VERSION);
            assert_eq!(to_schema, SCHEMA_VERSION);
            drop(opened);
        }
        other => panic!("expected shadow repair, got {other:?}"),
    }
    let snapshot_count = |ws: &Path| {
        fs::read_dir(ws.join("backups/migrations"))
            .map(|entries| entries.filter_map(|e| e.ok()).count())
            .unwrap_or(0)
    };
    let snapshots_after_repair = snapshot_count(&ws);
    assert!(snapshots_after_repair >= 1, "修復の前の snapshot が残る");

    {
        let db = Database::new(&db_path).expect("reopen repaired");
        db.with_conn(|conn| {
            assert!(
                grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants(conn)?
            );
            for (base, fts) in [
                ("chat_messages", "chat_messages_fts_en"),
                ("codex_entries", "codex_fts_en"),
                ("snippets", "snippets_fts_en"),
            ] {
                assert_eq!(orphan_rows(conn, base, fts)?, 0, "{fts} の孤児が消える");
            }
            let kept: i64 = conn.query_row(
                "SELECT count(*) FROM chat_messages_fts_en
                  WHERE chat_messages_fts_en MATCH '\"keepchat\"'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(kept, 1, "生きた英語の行の索引は残る");
            // 残っていた孤児の rowid を再利用する保存が通る。
            conn.execute_batch(
                "INSERT INTO chat_messages (id, session_id, role, content)
                   VALUES ('new1','sk1','assistant','newchat fresh');
                 INSERT INTO codex_entries (id, project_id, name, content)
                   VALUES ('nc','pk','Newcodex','newcodexbody');
                 INSERT INTO snippets (id, project_id, title, content)
                   VALUES ('ns','pk','Newsnip','newsnipbody');",
            )?;
            Ok(())
        })
        .expect("verify repaired workspace and the next saves");
    }

    // 修復の後の open は fast path：Ready で、live の file も snapshot も変わらない。
    let before = sha256_file(&db_path);
    match migration_supervisor::open_or_migrate_workspace_db(&ws).expect("reopen") {
        WorkspaceOpenDbOutcome::Ready {
            from_schema,
            to_schema,
            opened,
        } => {
            assert_eq!(from_schema, SCHEMA_VERSION);
            assert_eq!(to_schema, SCHEMA_VERSION);
            drop(opened);
        }
        other => panic!("a repaired workspace must open on the fast path, got {other:?}"),
    }
    assert_eq!(
        sha256_file(&db_path),
        before,
        "fast path は live を書き換えない"
    );
    assert_eq!(snapshot_count(&ws), snapshots_after_repair);
}

#[test]
fn current_marker_missing_change_feed_nullable_column_is_shadow_repaired() {
    let ws = temp_workspace("missing-feed-column");
    let db_path = ws.join("grimodex.db");
    {
        let db = Database::new(&db_path).expect("new");
        db.migrate().expect("migrate current");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title) VALUES ('preserved-column-repair', 'Keep')",
                [],
            )?;
            conn.execute_batch(
                "-- Remove the dependency trigger to synthesize a current checkpoint
                 -- with a missing column; the supervisor must recreate it.
                 DROP TRIGGER IF EXISTS timelapse_codex_creation_baseline;
                 ALTER TABLE narrative_change_transactions DROP COLUMN journal_id;",
            )?;
            assert!(
                !grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants(conn)?,
                "missing nullable feed column must invalidate the current checkpoint"
            );
            Ok(())
        })
        .expect("shape missing-column fixture");
    }

    let outcome = migration_supervisor::open_or_migrate_workspace_db(&ws).expect("repair");
    match outcome {
        WorkspaceOpenDbOutcome::Migrated {
            from_schema,
            to_schema,
            opened,
            ..
        } => {
            assert_eq!(from_schema, SCHEMA_VERSION);
            assert_eq!(to_schema, SCHEMA_VERSION);
            drop(opened);
        }
        other => panic!("expected shadow repair, got {other:?}"),
    }

    let db = Database::new(&db_path).expect("reopen repaired");
    db.with_conn(|conn| {
        assert!(grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants(conn)?);
        let journal_column: i64 = conn.query_row(
            "SELECT COUNT(*) FROM pragma_table_info('narrative_change_transactions')
              WHERE name = 'journal_id' AND type = 'TEXT' AND \"notnull\" = 0",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(journal_column, 1, "nullable journal_id must be restored");
        let title: String = conn.query_row(
            "SELECT title FROM projects WHERE id = 'preserved-column-repair'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(title, "Keep");
        Ok(())
    })
    .expect("verify repaired workspace");
}

#[test]
fn schema_41_workspace_without_decision_indexes_shadow_migrates_to_42() {
    let ws = temp_workspace("v41-decision-indexes");
    let db_path = ws.join("grimodex.db");
    {
        let db = Database::new(&db_path).expect("new");
        db.migrate().expect("migrate current");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO narrative_proposal_decisions
                    (id, proposal_id, revision_id, decision, created_at, created_by)
                 VALUES ('v41-decision', 'v41-proposal', 'v41-revision', 'approved',
                         '2026-10-01T00:00:00.000Z', 'supervisor-test')",
                [],
            )?;
            conn.execute_batch(
                "DROP INDEX idx_narrative_decisions_revision_proposal;
                 DROP INDEX idx_narrative_decisions_proposal_created_id;
                 PRAGMA user_version = 41;",
            )?;
            assert!(
                !grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants(conn)?,
                "a v41 workspace lacks the v42 Decision indexes"
            );
            Ok(())
        })
        .expect("shape a v41 workspace");
    }

    let outcome = migration_supervisor::open_or_migrate_workspace_db(&ws).expect("migrate");
    match outcome {
        WorkspaceOpenDbOutcome::Migrated {
            from_schema,
            to_schema,
            opened,
            receipt_path,
        } => {
            assert_eq!(from_schema, 41);
            assert_eq!(to_schema, SCHEMA_VERSION);
            assert!(receipt_path.exists(), "receipt should be written");
            drop(opened);
        }
        other => panic!("expected a staged v41 -> v42 migration, got {other:?}"),
    }
    assert_eq!(live_user_version(&ws), SCHEMA_VERSION);

    let db = Database::new(&db_path).expect("reopen migrated");
    db.with_conn(|conn| {
        assert!(grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants(conn)?);
        for (name, expected) in [
            (
                "idx_narrative_decisions_revision_proposal",
                ["revision_id", "proposal_id"].as_slice(),
            ),
            (
                "idx_narrative_decisions_proposal_created_id",
                ["proposal_id", "created_at", "id"].as_slice(),
            ),
        ] {
            let columns = conn
                .prepare("SELECT name FROM pragma_index_info(?1) ORDER BY seqno")?
                .query_map([name], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            assert_eq!(columns, expected, "{name}");
        }
        let decision: String = conn.query_row(
            "SELECT decision FROM narrative_proposal_decisions WHERE id = 'v41-decision'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(decision, "approved");
        Ok(())
    })
    .expect("verify migrated v42 workspace");
}

#[test]
fn schema_42_workspace_without_scene_body_declaration_columns_shadow_migrates_to_43() {
    let ws = temp_workspace("v42-scene-body-declaration");
    let db_path = ws.join("grimodex.db");
    let v1_before = {
        let db = Database::new(&db_path).expect("new");
        db.migrate().expect("migrate current");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title) VALUES ('v42-project', 'v42')",
                [],
            )?;
            conn.execute(
                "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
                 VALUES ('v42-scene', 'v42-project', 'scene', 'Scene', 'a0')",
                [],
            )?;
            conn.execute(
                "INSERT INTO narrative_scene_scope_bindings (
                    project_id, scene_id, scene_incarnation_id, compatibility_marker,
                    query_identity_json, material_constraint_json, knowledge_holder_json,
                    audience_json, version, source_token, updated_at
                 ) VALUES ('v42-project', 'v42-scene', 'v42-incarnation', 'explicit',
                    '{}', '{}', '{}', '{}', 3, ?1, '2026-10-01T00:00:00.000Z')",
                [format!("sha256:{}", "b".repeat(64))],
            )?;
            let v1: (String, i64, String, String) = conn.query_row(
                "SELECT scene_incarnation_id, version, source_token, updated_at
                   FROM narrative_scene_scope_bindings WHERE scene_id = 'v42-scene'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?;
            conn.execute_batch(
                "ALTER TABLE narrative_scene_scope_bindings DROP COLUMN body_declaration_json;
                 ALTER TABLE narrative_scene_scope_bindings DROP COLUMN body_declaration_token;
                 PRAGMA user_version = 42;",
            )?;
            assert!(
                !grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants(conn)?,
                "a v42 workspace lacks the v43 declaration columns"
            );
            Ok(v1)
        })
        .expect("shape a v42 workspace")
    };

    let outcome = migration_supervisor::open_or_migrate_workspace_db(&ws).expect("migrate");
    match outcome {
        WorkspaceOpenDbOutcome::Migrated {
            from_schema,
            to_schema,
            opened,
            receipt_path,
        } => {
            assert_eq!(from_schema, 42);
            assert_eq!(to_schema, SCHEMA_VERSION);
            assert!(receipt_path.exists(), "receipt should be written");
            drop(opened);
        }
        other => panic!("expected a staged v42 -> v43 migration, got {other:?}"),
    }
    assert_eq!(live_user_version(&ws), SCHEMA_VERSION);

    let db = Database::new(&db_path).expect("reopen migrated");
    db.with_conn(|conn| {
        assert!(grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants(conn)?);
        let row: (String, i64, String, String, Option<String>, Option<String>) = conn.query_row(
            "SELECT scene_incarnation_id, version, source_token, updated_at,
                    body_declaration_json, body_declaration_token
               FROM narrative_scene_scope_bindings WHERE scene_id = 'v42-scene'",
            [],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            },
        )?;
        assert_eq!(
            (row.0, row.1, row.2, row.3),
            v1_before,
            "v1 columns are preserved"
        );
        assert_eq!((row.4, row.5), (None, None), "no declaration is promoted");
        Ok(())
    })
    .expect("verify migrated v43 workspace");
}

/// SDEF/1 A6 (R15): a schema 43 workspace gains the project Scene Scope default
/// table, no project gets a row, and no binding or registry changes.
#[test]
fn schema_43_workspace_without_scope_default_table_shadow_migrates_to_44() {
    let ws = temp_workspace("v43-scope-default");
    let db_path = ws.join("grimodex.db");
    let read_rows = |conn: &rusqlite::Connection| -> anyhow::Result<(Vec<String>, Vec<String>)> {
        let bindings = conn
            .prepare(
                "SELECT project_id || '|' || scene_id || '|' || scene_incarnation_id || '|' ||
                        compatibility_marker || '|' || query_identity_json || '|' ||
                        material_constraint_json || '|' || version || '|' || source_token ||
                        '|' || updated_at
                   FROM narrative_scene_scope_bindings ORDER BY project_id, scene_id",
            )?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let registries = conn
            .prepare(
                "SELECT project_id || '|' || timeline_refs_json || '|' || worldline_refs_json ||
                        '|' || narrative_layer_refs_json || '|' || version || '|' || source_token
                   FROM narrative_scope_registries ORDER BY project_id",
            )?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok((bindings, registries))
    };
    let before = {
        let db = Database::new(&db_path).expect("new");
        db.migrate().expect("migrate current");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title) VALUES ('v43-project', 'v43')",
                [],
            )?;
            conn.execute(
                "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
                 VALUES ('v43-scene', 'v43-project', 'scene', 'Scene', 'a0')",
                [],
            )?;
            conn.execute(
                "INSERT INTO narrative_scope_registries (
                    project_id, registry_version, timeline_refs_json, worldline_refs_json,
                    narrative_layer_refs_json, version, source_token, updated_at
                 ) VALUES ('v43-project', 'narrative-scene-scope-registry/1', '[]', '[]', '[]',
                    1, ?1, '2026-10-01T00:00:00.000Z')",
                [format!("sha256:{}", "c".repeat(64))],
            )?;
            conn.execute(
                "INSERT INTO narrative_scene_scope_bindings (
                    project_id, scene_id, scene_incarnation_id, compatibility_marker,
                    query_identity_json, material_constraint_json, knowledge_holder_json,
                    audience_json, version, source_token, updated_at
                 ) VALUES ('v43-project', 'v43-scene', 'v43-incarnation', 'unknown',
                    '{}', '{}', '{}', '{}', 2, ?1, '2026-10-01T00:00:00.000Z')",
                [format!("sha256:{}", "d".repeat(64))],
            )?;
            let rows = read_rows(conn)?;
            conn.execute_batch(
                "DROP TABLE narrative_scope_project_defaults;
                 PRAGMA user_version = 43;",
            )?;
            assert!(
                !grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants(conn)?,
                "a v43 workspace lacks the v44 default table"
            );
            Ok(rows)
        })
        .expect("shape a v43 workspace")
    };

    let outcome = migration_supervisor::open_or_migrate_workspace_db(&ws).expect("migrate");
    match outcome {
        WorkspaceOpenDbOutcome::Migrated {
            from_schema,
            to_schema,
            opened,
            ..
        } => {
            assert_eq!(from_schema, 43);
            assert_eq!(to_schema, SCHEMA_VERSION);
            drop(opened);
        }
        other => panic!("expected a staged v43 -> v44 migration, got {other:?}"),
    }
    assert_eq!(live_user_version(&ws), SCHEMA_VERSION);

    let db = Database::new(&db_path).expect("reopen migrated");
    db.with_conn(|conn| {
        assert!(grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants(conn)?);
        let defaults: i64 = conn.query_row(
            "SELECT COUNT(*) FROM narrative_scope_project_defaults",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(defaults, 0, "no existing project gets a default");
        assert_eq!(
            read_rows(conn)?,
            before,
            "bindings and registries are unchanged"
        );
        Ok(())
    })
    .expect("verify migrated v44 workspace");
}

#[test]
fn prepare_database_refuses_safe_mode_authority() {
    let newer_ws = temp_workspace("prep-newer");
    seed_legacy_db(&newer_ws.join("grimodex.db"), SCHEMA_VERSION + 3);
    let err = migration_supervisor::prepare_database_for_open(&newer_ws).expect_err("safe mode");
    assert!(err.to_string().contains("WORKSPACE_SAFE_MODE"), "err={err}");
}

#[cfg(feature = "test-failpoints")]
mod failpoint_tests {
    use super::*;

    #[test]
    fn repair_failpoints_roll_back_and_only_the_incomplete_marker_allows_open() -> anyhow::Result<()>
    {
        use grimodex_core::change_events::{append_change_events_in_tx, AppendChangeEvent};
        use grimodex_core::workspace_schema::{
            has_current_schema_checkpoint_invariants, CHANGE_EVENTS_SCENE_REF_CAPTURE_SQL,
            CHANGE_EVENTS_SCENE_REF_REPAIR_ID, CHANGE_EVENTS_SCENE_REF_REPAIR_INCOMPLETE_ID,
            CHANGE_EVENTS_SCENE_REF_REPAIR_VERSION,
        };
        use rusqlite::Connection;

        let read_events = |conn: &Connection| -> anyhow::Result<Vec<_>> {
            let mut stmt = conn.prepare(
                "SELECT id, event_uid, sequence, prev_hash, hash, payload, scene_id, scene_ref
                   FROM change_events ORDER BY id",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, Option<String>>(7)?,
                ))
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        };
        let read_markers = |conn: &Connection| -> anyhow::Result<Vec<(String, i64)>> {
            let mut stmt = conn.prepare(
                "SELECT migration_id, contract_version FROM schema_data_migrations
                  WHERE migration_id IN (?1, ?2) ORDER BY migration_id",
            )?;
            let rows = stmt.query_map(
                (
                    CHANGE_EVENTS_SCENE_REF_REPAIR_ID,
                    CHANGE_EVENTS_SCENE_REF_REPAIR_INCOMPLETE_ID,
                ),
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        };

        for failpoint in [
            Failpoint::SceneRefRepairWrite,
            Failpoint::SceneRefRepairIncompleteMarker,
        ] {
            let ws = temp_workspace("scene-ref-failpoint");
            let path = ws.join("grimodex.db");
            let before = {
                let db = Database::new(&path)?;
                db.migrate()?;
                db.with_conn(|conn| {
                    conn.execute_batch(
                        "INSERT INTO projects(id, title) VALUES ('p', 'Synthetic');
                         INSERT INTO tree_nodes(id, project_id, node_type)
                         VALUES ('first', 'p', 'scene'), ('second', 'p', 'scene');
                         DROP TRIGGER change_events_scene_ref_capture;",
                    )?;
                    let events = ["first", "second"].map(|scene| AppendChangeEvent {
                        event_uid: scene.into(),
                        scene_id: Some(scene.into()),
                        domain: "editor".into(),
                        op_type: "doc.step".into(),
                        entity_type: None,
                        entity_id: Some(scene.into()),
                        payload: "{}".into(),
                        timestamp: 42,
                    });
                    append_change_events_in_tx(conn, "p", "synthetic", &events)?;
                    conn.execute_batch("DELETE FROM tree_nodes;")?;
                    conn.execute_batch(CHANGE_EVENTS_SCENE_REF_CAPTURE_SQL)?;
                    conn.execute(
                        "DELETE FROM schema_data_migrations WHERE migration_id = ?1",
                        [CHANGE_EVENTS_SCENE_REF_REPAIR_ID],
                    )?;
                    assert!(!has_current_schema_checkpoint_invariants(conn)?);
                    read_events(conn)
                })?
            };
            migration_supervisor::seal_sqlite_image(&path)?;
            let digest = sha256_file(&path);
            let error = migration_supervisor::open_or_migrate_workspace_db_with_failpoint(
                &ws,
                Some(Failpoint::DiskFull),
            )
            .expect_err("marker-only migration must check disk budget");
            assert!(matches!(
                error,
                migration_supervisor::MigrationSupervisorError::Failpoint(Failpoint::DiskFull)
            ));
            assert!(!ws.join("backups/migrations").exists());

            let outcome = migration_supervisor::open_or_migrate_workspace_db_with_failpoint(
                &ws,
                Some(failpoint),
            )?;
            match (failpoint, outcome) {
                (
                    Failpoint::SceneRefRepairWrite,
                    WorkspaceOpenDbOutcome::Migrated { opened, .. },
                ) => {
                    opened.database.with_conn(|conn| {
                        assert!(has_current_schema_checkpoint_invariants(conn)?);
                        assert_eq!(
                            read_markers(conn)?,
                            [(
                                CHANGE_EVENTS_SCENE_REF_REPAIR_INCOMPLETE_ID.to_string(),
                                CHANGE_EVENTS_SCENE_REF_REPAIR_VERSION,
                            )]
                        );
                        Ok(())
                    })?;
                    drop(opened);
                    assert!(matches!(
                        migration_supervisor::open_or_migrate_workspace_db(&ws)?,
                        WorkspaceOpenDbOutcome::Ready { .. }
                    ));
                }
                (
                    Failpoint::SceneRefRepairIncompleteMarker,
                    WorkspaceOpenDbOutcome::SafeMode {
                        reason,
                        available_backups,
                    },
                ) => {
                    assert!(
                        reason.contains("record change-event scene reference repair marker"),
                        "{reason}"
                    );
                    assert_eq!(sha256_file(&path), digest);
                    let backup = available_backups
                        .iter()
                        .find(|backup| backup.format == "migration-db")
                        .expect("migration snapshot should be retained");
                    let snapshot = Connection::open(ws.join("backups").join(&backup.file_name))?;
                    assert_eq!(read_events(&snapshot)?, before);
                    assert!(read_markers(&Connection::open(&path)?)?.is_empty());
                }
                (_, other) => panic!("unexpected migration outcome: {other:?}"),
            }
            assert_eq!(read_events(&Connection::open(&path)?)?, before);
        }
        Ok(())
    }

    #[test]
    fn failpoint_after_snapshot_enters_safe_mode_with_snapshot() {
        let ws = temp_workspace("fp-snapshot");
        let db_path = ws.join("grimodex.db");
        seed_legacy_db(&db_path, 0);
        let before = sha256_file(&db_path);

        let outcome = migration_supervisor::open_or_migrate_workspace_db_with_failpoint(
            &ws,
            Some(Failpoint::AfterSnapshot),
        )
        .expect("structured safe mode");
        match outcome {
            WorkspaceOpenDbOutcome::SafeMode {
                reason,
                available_backups,
            } => {
                assert!(
                    reason.contains("WORKSPACE_SAFE_MODE")
                        && (reason.contains("migration.after_snapshot")
                            || reason.contains("AfterSnapshot")
                            || reason.contains("snapshot=")),
                    "reason={reason}"
                );
                assert!(
                    available_backups.iter().any(|b| b.format == "migration-db"),
                    "snapshot should be listed: {available_backups:?}"
                );
            }
            other => panic!("expected SafeMode, got {other:?}"),
        }
        assert_eq!(sha256_file(&db_path), before);
        assert_eq!(live_user_version(&ws), 0);
        assert!(
            snapshot_still_present(&ws),
            "migration snapshot must survive AfterSnapshot failpoint"
        );
    }

    #[test]
    fn failpoint_after_migrate_enters_safe_mode_with_snapshot() {
        let ws = temp_workspace("fp-migrate");
        let db_path = ws.join("grimodex.db");
        seed_legacy_db(&db_path, 0);
        let before = sha256_file(&db_path);

        let outcome = migration_supervisor::open_or_migrate_workspace_db_with_failpoint(
            &ws,
            Some(Failpoint::AfterMigrate),
        )
        .expect("structured safe mode");
        match outcome {
            WorkspaceOpenDbOutcome::SafeMode {
                reason,
                available_backups,
            } => {
                assert!(
                    reason.contains("WORKSPACE_SAFE_MODE")
                        && (reason.contains("migration.after_migrate")
                            || reason.contains("AfterMigrate")
                            || reason.contains("snapshot=")),
                    "reason={reason}"
                );
                assert!(
                    available_backups.iter().any(|b| b.format == "migration-db"),
                    "snapshot should be listed: {available_backups:?}"
                );
            }
            other => panic!("expected SafeMode, got {other:?}"),
        }
        assert_eq!(sha256_file(&db_path), before);
        assert_eq!(live_user_version(&ws), 0);
        assert!(
            snapshot_still_present(&ws),
            "migration snapshot must survive AfterMigrate failpoint"
        );
    }

    #[test]
    fn failpoint_after_replace_rolls_back_to_recovery_required() {
        let ws = temp_workspace("fp-replace");
        let db_path = ws.join("grimodex.db");
        seed_legacy_db(&db_path, 0);

        let outcome = migration_supervisor::open_or_migrate_workspace_db_with_failpoint(
            &ws,
            Some(Failpoint::AfterReplace),
        )
        .expect("recovery outcome");
        match outcome {
            WorkspaceOpenDbOutcome::RecoveryRequired {
                error_code,
                snapshot_path,
                ..
            } => {
                assert_eq!(error_code, "MIGRATION_AFTER_REPLACE_FAILED");
                assert!(snapshot_path.exists(), "snapshot must be preserved");
            }
            other => panic!("expected RecoveryRequired, got {other:?}"),
        }
        assert_eq!(live_user_version(&ws), 0);
        // Rollback restores the verified VACUUM INTO snapshot (logically equivalent,
        // not necessarily byte-identical to the pre-migration main file).
        assert!(
            snapshot_still_present(&ws),
            "migration snapshot must survive post-replace rollback"
        );
    }

    #[test]
    fn failpoint_after_replace_rollback_keeps_snapshot_lineage() {
        let ws = temp_workspace("fp-replace-lineage");
        let before = seed_current_db_needing_shadow_repair(&ws.join("grimodex.db"));

        match migration_supervisor::open_or_migrate_workspace_db_with_failpoint(
            &ws,
            Some(Failpoint::AfterReplace),
        )
        .expect("recovery outcome")
        {
            WorkspaceOpenDbOutcome::RecoveryRequired { .. } => {}
            other => panic!("expected RecoveryRequired, got {other:?}"),
        }
        assert_eq!(live_lineage(&ws), before);
    }

    fn snapshot_still_present(ws: &Path) -> bool {
        let Ok(entries) = fs::read_dir(ws.join("backups/migrations")) else {
            return false;
        };
        entries
            .flatten()
            .any(|e| e.path().extension().and_then(|x| x.to_str()) == Some("db"))
    }

    #[test]
    fn failpoint_before_reopen_rolls_back_to_recovery_required() {
        let ws = temp_workspace("fp-before-reopen");
        let db_path = ws.join("grimodex.db");
        seed_legacy_db(&db_path, 0);

        let outcome = migration_supervisor::open_or_migrate_workspace_db_with_failpoint(
            &ws,
            Some(Failpoint::BeforeReopen),
        )
        .expect("recovery outcome");
        match outcome {
            WorkspaceOpenDbOutcome::RecoveryRequired {
                error_code,
                snapshot_path,
                ..
            } => {
                assert_eq!(error_code, "MIGRATION_BEFORE_REOPEN_FAILED");
                assert!(snapshot_path.exists(), "snapshot must be preserved");
            }
            other => panic!("expected RecoveryRequired, got {other:?}"),
        }
        assert_eq!(live_user_version(&ws), 0);
        assert!(snapshot_still_present(&ws));
    }

    #[test]
    fn failpoint_reopen_failure_restores_without_publishing_database() {
        let ws = temp_workspace("fp-reopen");
        let db_path = ws.join("grimodex.db");
        seed_legacy_db(&db_path, 0);

        let outcome = migration_supervisor::open_or_migrate_workspace_db_with_failpoint(
            &ws,
            Some(Failpoint::ReopenFailure),
        )
        .expect("recovery outcome");
        match outcome {
            WorkspaceOpenDbOutcome::RecoveryRequired {
                error_code,
                snapshot_path,
                available_backups,
                ..
            } => {
                assert_eq!(error_code, "MIGRATION_REOPEN_FAILED");
                assert!(snapshot_path.exists());
                assert!(
                    available_backups.iter().any(|b| b.format == "migration-db"),
                    "migration snapshots must be recovery candidates: {available_backups:?}"
                );
            }
            other => panic!("expected RecoveryRequired, got {other:?}"),
        }
        assert_eq!(live_user_version(&ws), 0);
        assert!(snapshot_still_present(&ws));
    }

    #[test]
    fn failpoint_shared_handoff_busy_keeps_verified_migrated_live() {
        let ws = temp_workspace("fp-handoff-busy");
        let db_path = ws.join("grimodex.db");
        seed_legacy_db(&db_path, 0);

        let err = migration_supervisor::open_or_migrate_workspace_db_with_failpoint(
            &ws,
            Some(Failpoint::SharedHandoffBusy),
        )
        .expect_err("handoff busy must not roll back");
        let msg = err.to_string();
        assert!(msg.contains("MIGRATION_HANDOFF_BUSY"), "msg={msg}");
        // Verified migration must remain published on disk — no blind snapshot restore.
        assert_eq!(live_user_version(&ws), SCHEMA_VERSION);
        assert!(snapshot_still_present(&ws));
    }

    #[test]
    fn handoff_busy_race_does_not_clobber_foreign_live_update() {
        use std::sync::{Arc, Barrier};
        use std::thread;
        use std::time::Duration;

        let ws = temp_workspace("handoff-race");
        let db_path = ws.join("grimodex.db");
        seed_legacy_db(&db_path, 0);

        // Thread A migrates then hits SharedHandoffBusy after exclusive drop.
        // Thread B installs a distinct live image under exclusive in that gap.
        // A must not roll the pre-migration snapshot over B's completed update.
        let barrier = Arc::new(Barrier::new(2));
        let ws_a = ws.clone();
        let ws_b = ws.clone();
        let db_b = db_path.clone();
        let barrier_a = Arc::clone(&barrier);
        let barrier_b = Arc::clone(&barrier);

        let a = thread::spawn(move || {
            barrier_a.wait();
            migration_supervisor::open_or_migrate_workspace_db_with_failpoint(
                &ws_a,
                Some(Failpoint::SharedHandoffBusy),
            )
        });

        let b = thread::spawn(move || {
            barrier_b.wait();
            let deadline = std::time::Instant::now() + Duration::from_secs(30);
            loop {
                if observe_user_version_read_only(&db_b) == Some(SCHEMA_VERSION) {
                    if let Ok(exclusive) = grimodex_db::workspace_lease::acquire_exclusive(
                        &ws_b,
                        Duration::from_secs(5),
                    ) {
                        let foreign = ws_b.join("foreign.db");
                        {
                            let fdb = Database::new(&foreign).expect("foreign");
                            fdb.migrate().expect("migrate foreign");
                            fdb.with_conn(|conn| {
                                conn.execute(
                                    "INSERT INTO projects (id, title, language) VALUES (?1, 'Foreign', 'ja')",
                                    ["project-foreign"],
                                )?;
                                Ok(())
                            })
                            .expect("seed foreign");
                        }
                        migration_supervisor::seal_sqlite_image(&foreign).expect("seal foreign");
                        fs::copy(&foreign, &db_b).expect("install foreign live");
                        migration_supervisor::seal_sqlite_image(&db_b).expect("reseal");
                        drop(exclusive);
                        return;
                    }
                }
                if std::time::Instant::now() >= deadline {
                    panic!("timed out waiting for migrated live DB");
                }
                thread::sleep(Duration::from_millis(20));
            }
        });

        let a_result = a.join().expect("thread A");
        b.join().expect("thread B");

        let err = a_result.expect_err("A must not blind-rollback after handoff busy");
        assert!(
            err.to_string().contains("MIGRATION_HANDOFF_BUSY"),
            "err={}",
            err
        );

        let db = Database::new(&db_path).expect("open final live");
        let count: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM projects WHERE id = 'project-foreign'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("count foreign");
        assert_eq!(
            count, 1,
            "Process B's completed update must survive A's handoff failure"
        );
    }
}

#[test]
fn rollback_cas_refuses_when_live_image_changed() {
    let ws = temp_workspace("cas-conflict");
    let db_path = ws.join("grimodex.db");
    {
        let db = Database::new(&db_path).expect("new");
        db.migrate().expect("migrate");
    }
    migration_supervisor::seal_sqlite_image(&db_path).expect("seal");
    let installed = migration_supervisor::capture_installed_image(
        &db_path,
        SCHEMA_VERSION,
        Some("mig-a".into()),
    )
    .expect("capture A");

    // Process B replaces live with a different sealed image.
    let other = ws.join("other.db");
    {
        let db = Database::new(&other).expect("other");
        db.migrate().expect("migrate other");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title, language) VALUES (?1, 'B', 'ja')",
                ["project-b"],
            )?;
            Ok(())
        })
        .expect("seed B");
    }
    migration_supervisor::seal_sqlite_image(&other).expect("seal other");
    fs::copy(&other, &db_path).expect("B wins live");
    migration_supervisor::seal_sqlite_image(&db_path).expect("reseal live");

    let rollback = ws.join("rollback-a.db");
    fs::copy(&other, &rollback).expect("dummy rollback artifact");

    let err = migration_supervisor::rollback_if_installed_image_unchanged(
        &ws,
        &db_path,
        &rollback,
        &installed,
        "MIGRATION_HANDOFF_CONFLICT",
    )
    .expect_err("must refuse overwrite");
    let msg = err.to_string();
    assert!(msg.contains("MIGRATION_HANDOFF_CONFLICT"), "msg={msg}");

    // Live still has Process B's project row.
    let db = Database::new(&db_path).expect("open live");
    let count: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM projects WHERE id = 'project-b'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("count");
    assert_eq!(count, 1);
}

fn live_lineage(ws: &Path) -> String {
    let conn = rusqlite::Connection::open_with_flags(
        ws.join("grimodex.db"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .expect("open live read-only");
    conn.query_row(
        "SELECT id FROM grimodex_db_lineage WHERE singleton = 1",
        [],
        |row| row.get(0),
    )
    .expect("read lineage")
}

/// A fully migrated live DB at the current version with one clock trigger
/// removed: the invariant check fails, so the open takes the shadow path.
fn seed_current_db_needing_shadow_repair(db_path: &Path) -> String {
    {
        let db = Database::new(db_path).expect("new");
        db.migrate().expect("migrate");
        db.with_conn(|conn| {
            let name: String = conn.query_row(
                "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'grimodex_clock_*' LIMIT 1",
                [],
                |row| row.get(0),
            )?;
            conn.execute_batch(&format!("DROP TRIGGER \"{name}\""))?;
            Ok(())
        })
        .expect("drop one clock trigger");
    }
    live_lineage(db_path.parent().expect("workspace"))
}

/// DR-DBC-3: the shadow copy that replaces the live file is a different
/// database, so its lineage differs from the live one even when migrate does
/// not mint a new lineage (the copied one is valid).
#[test]
fn shadow_migration_rotates_lineage() {
    let ws = temp_workspace("shadow-lineage");
    let before = seed_current_db_needing_shadow_repair(&ws.join("grimodex.db"));

    match migration_supervisor::open_or_migrate_workspace_db(&ws).expect("migrate") {
        WorkspaceOpenDbOutcome::Migrated { opened, .. } => drop(opened),
        other => panic!("expected Migrated via shadow path, got {other:?}"),
    }
    let after = live_lineage(&ws);
    assert_eq!(after.len(), 32);
    assert_ne!(after, before, "shadow migration must rotate the lineage");

    // A legacy DB without a lineage table also ends with a valid lineage.
    let legacy = temp_workspace("shadow-lineage-legacy");
    seed_legacy_db(&legacy.join("grimodex.db"), 0);
    match migration_supervisor::open_or_migrate_workspace_db(&legacy).expect("migrate legacy") {
        WorkspaceOpenDbOutcome::Migrated { opened, .. } => drop(opened),
        other => panic!("expected Migrated, got {other:?}"),
    }
    assert_eq!(live_lineage(&legacy).len(), 32);
}

/// DR-DBC-3: putting a snapshot back keeps the snapshot's lineage (same
/// content, same generation); it is not rotated.
#[test]
fn snapshot_rollback_keeps_snapshot_lineage() {
    let ws = temp_workspace("rollback-lineage");
    let db_path = ws.join("grimodex.db");
    {
        let db = Database::new(&db_path).expect("new");
        db.migrate().expect("migrate");
    }
    let installed = migration_supervisor::capture_installed_image(&db_path, SCHEMA_VERSION, None)
        .expect("capture");

    let rollback = ws.join("rollback.db");
    {
        let db = Database::new(&rollback).expect("rollback db");
        db.migrate().expect("migrate rollback");
    }
    migration_supervisor::seal_sqlite_image(&rollback).expect("seal rollback");
    let snapshot_lineage: String = rusqlite::Connection::open(&rollback)
        .expect("open rollback")
        .query_row(
            "SELECT id FROM grimodex_db_lineage WHERE singleton = 1",
            [],
            |row| row.get(0),
        )
        .expect("snapshot lineage");
    assert_ne!(snapshot_lineage, live_lineage(&ws), "fixtures start apart");

    let exclusive = migration_supervisor::rollback_if_installed_image_unchanged(
        &ws,
        &db_path,
        &rollback,
        &installed,
        "RESTORE_HANDOFF_CONFLICT",
    )
    .expect("cas rollback");
    drop(exclusive);
    assert_eq!(live_lineage(&ws), snapshot_lineage);
}

#[test]
fn rollback_cas_applies_when_live_image_unchanged() {
    let ws = temp_workspace("cas-ok");
    let db_path = ws.join("grimodex.db");
    {
        let db = Database::new(&db_path).expect("new");
        db.migrate().expect("migrate");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title, language) VALUES (?1, 'Installed', 'ja')",
                ["project-installed"],
            )?;
            Ok(())
        })
        .expect("seed installed");
    }
    let installed = migration_supervisor::capture_installed_image(&db_path, SCHEMA_VERSION, None)
        .expect("capture");

    let rollback = ws.join("rollback.db");
    {
        let db = Database::new(&rollback).expect("rollback db");
        db.migrate().expect("migrate rollback");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title, language) VALUES (?1, 'Rollback', 'ja')",
                ["project-rollback"],
            )?;
            Ok(())
        })
        .expect("seed rollback");
    }
    migration_supervisor::seal_sqlite_image(&rollback).expect("seal rollback");

    let exclusive = migration_supervisor::rollback_if_installed_image_unchanged(
        &ws,
        &db_path,
        &rollback,
        &installed,
        "RESTORE_HANDOFF_CONFLICT",
    )
    .expect("cas rollback");
    drop(exclusive);

    let db = Database::new(&db_path).expect("open live");
    let title: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT title FROM projects WHERE id = 'project-rollback'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("title");
    assert_eq!(title, "Rollback");
}

#[test]
fn sealed_staged_token_matches_live_after_replace_semantics() {
    let ws = temp_workspace("staged-token");
    let staged = ws.join("staged.db");
    let live = ws.join("grimodex.db");
    {
        let db = Database::new(&staged).expect("new staged");
        db.migrate().expect("migrate");
    }
    migration_supervisor::seal_sqlite_image(&staged).expect("seal staged");
    let installed = migration_supervisor::installed_image_token_from_sealed(
        &staged,
        SCHEMA_VERSION,
        Some("pre-replace".into()),
    )
    .expect("token from staged");

    // Atomic replace semantics: live receives the same sealed bytes.
    fs::copy(&staged, &live).expect("install live");
    assert!(
        migration_supervisor::installed_image_unchanged(&live, &installed).expect("cas"),
        "live must still match the pre-replace staged digest without re-capturing"
    );
}

#[test]
fn reopen_existing_current_authority_is_ddl_free_ready() {
    let ws = temp_workspace("reactivate");
    let db_path = ws.join("grimodex.db");
    {
        let db = Database::new(&db_path).expect("new");
        db.migrate().expect("migrate");
    }
    let opened = migration_supervisor::reopen_existing_current_authority(&ws).expect("reopen");
    assert_eq!(
        opened.lease.mode(),
        grimodex_db::workspace_lease::LeaseMode::Shared
    );
    drop(opened);
}

#[test]
fn exclusive_lease_contention_does_not_touch_live() {
    let ws = temp_workspace("lease");
    let db_path = ws.join("grimodex.db");
    seed_legacy_db(&db_path, 0);
    let before = sha256_file(&db_path);

    let _holder =
        grimodex_db::workspace_lease::acquire_exclusive(&ws, std::time::Duration::from_millis(50))
            .expect("hold exclusive");

    let err = migration_supervisor::open_or_migrate_workspace_db(&ws).expect_err("busy");
    let msg = err.to_string();
    assert!(
        msg.contains("WORKSPACE_MIGRATION_BUSY")
            || msg.contains("WORKSPACE_EXCLUSIVE_LEASE_TIMEOUT"),
        "msg={msg}"
    );
    assert_eq!(sha256_file(&db_path), before);
}

#[test]
fn shared_lease_blocks_exclusive_migration() {
    let ws = temp_workspace("shared-blocks");
    let db_path = ws.join("grimodex.db");
    seed_legacy_db(&db_path, 0);
    let before = sha256_file(&db_path);

    let _shared = grimodex_db::workspace_lease::try_acquire_shared(&ws).expect("shared");
    // Another shared can be acquired (shared locks are multi-reader), but exclusive
    // migration must time out while any shared holder exists.
    // open_or_migrate acquires shared first for inspect, then drops and takes exclusive.
    // With our held shared, exclusive times out.
    let err = migration_supervisor::open_or_migrate_workspace_db(&ws).expect_err("busy");
    let msg = err.to_string();
    assert!(
        msg.contains("WORKSPACE_MIGRATION_BUSY")
            || msg.contains("WORKSPACE_EXCLUSIVE_LEASE_TIMEOUT"),
        "msg={msg}"
    );
    assert_eq!(sha256_file(&db_path), before);
    assert_eq!(live_user_version(&ws), 0);
}
