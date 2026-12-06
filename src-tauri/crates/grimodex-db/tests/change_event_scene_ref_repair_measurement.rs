//! HSR/1 T12. Run with --release --ignored --nocapture for timings.
//! HSR1_BENCH_ROWS, HSR1_BENCH_BROKEN_ROWS, HSR1_BENCH_WORST_ROWS,
//! HSR1_BENCH_POOL, HSR1_BENCH_WIDE_POOL, HSR1_BENCH_PAYLOAD_BYTES,
//! HSR1_BENCH_PAYLOAD_STRINGS and HSR1_BENCH_LARGE_ROWS size the workload.

#[path = "support/release_schema_fixture.rs"]
mod release_schema_fixture;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use grimodex_core::workspace_schema::{
    CHANGE_EVENTS_SCENE_REF_CAPTURE_SQL, CHANGE_EVENTS_SCENE_REF_REPAIR_ID,
    CHANGE_EVENTS_SCENE_REF_REPAIR_VERSION,
};
use grimodex_db::change_events::{
    append_change_events_in_tx, unresolved_change_event_scene_refs, AppendChangeEvent,
};
use grimodex_db::migration_supervisor::{open_or_migrate_workspace_db, WorkspaceOpenDbOutcome};
use grimodex_db::Database;
use release_schema_fixture::{seed_previous_release_workspace, temp_workspace};
use rusqlite::{Connection, OptionalExtension};
use tracing::{
    field::{Field, Visit},
    span::{Attributes, Id, Record},
    Event, Metadata, Subscriber,
};

const PROJECT: &str = "hsr1-measure";

struct RepairLog(Arc<Mutex<Vec<String>>>);

impl Subscriber for RepairLog {
    fn enabled(&self, metadata: &Metadata<'_>) -> bool {
        metadata.target() == "scene_ref_repair"
    }

    fn new_span(&self, _: &Attributes<'_>) -> Id {
        Id::from_u64(1)
    }

    fn record(&self, _: &Id, _: &Record<'_>) {}
    fn record_follows_from(&self, _: &Id, _: &Id) {}
    fn enter(&self, _: &Id) {}
    fn exit(&self, _: &Id) {}

    fn event(&self, event: &Event<'_>) {
        #[derive(Default)]
        struct Fields(Vec<String>);
        impl Visit for Fields {
            fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
                self.0.push(format!("{}={value:?}", field.name()));
            }
        }
        let mut fields = Fields::default();
        event.record(&mut fields);
        self.0.lock().unwrap().push(fields.0.join(" "));
    }
}

fn size(name: &str, default: usize) -> usize {
    std::env::var(name).map_or(default, |value| {
        value
            .parse()
            .unwrap_or_else(|_| panic!("{name} must be a non-negative integer"))
    })
}

struct Workload<'a> {
    rows: usize,
    broken: usize,
    pool_size: usize,
    payload: &'a str,
    all_unresolved: bool,
}

fn seed(
    label: &str,
    release: bool,
    settled: bool,
    workload: &Workload<'_>,
) -> anyhow::Result<PathBuf> {
    let workspace = temp_workspace(label);
    let path = if release {
        seed_previous_release_workspace(&workspace)
    } else {
        workspace.join("grimodex.db")
    };
    let db = Database::new(&path)?;
    if !release {
        db.migrate()?;
    }
    db.with_conn_mut(|conn| {
        let tx = conn.transaction()?;
        tx.execute("INSERT INTO projects(id, title) VALUES (?1, 'Synthetic')", [PROJECT])?;
        if !release {
            tx.execute_batch("DROP TRIGGER change_events_scene_ref_capture")?;
        }
        for scene in ["by-row", "by-pool", "unresolved"] {
            tx.execute(
                "INSERT INTO tree_nodes(id, project_id, node_type) VALUES (?1, ?2, 'scene')",
                (scene, PROJECT),
            )?;
        }
        let mut insert_undo = tx.prepare(
            "INSERT INTO undo_journal
                 (id, project_id, surface, entity_kind, entity_id, op_kind, base_version, result_version)
             VALUES (?1, ?2, 'tree', 'scene', ?1, 'delete', 0, 1)",
        )?;
        for i in 0..workload.pool_size {
            let candidate = if i == 0 { "by-pool".into() } else { format!("pool-{i:09}") };
            insert_undo.execute((candidate, PROJECT))?;
        }
        drop(insert_undo);
        for from in (0..workload.rows).step_by(128) {
            let events = (from..from.saturating_add(128).min(workload.rows))
                .map(|i| {
                    let scene = if i >= workload.broken {
                        None
                    } else if workload.all_unresolved {
                        Some("unresolved")
                    } else {
                        Some(["by-row", "by-pool", "unresolved"][i % 3])
                    };
                    AppendChangeEvent {
                        event_uid: format!("synthetic-{i}"),
                        scene_id: scene.map(str::to_string),
                        domain: if scene.is_none() { "chat" } else { "editor" }.to_string(),
                        op_type: "measurement".to_string(),
                        entity_type: None,
                        entity_id: scene.filter(|id| *id == "by-row").map(str::to_string),
                        payload: workload.payload.to_string(),
                        timestamp: 42,
                    }
                })
                .collect::<Vec<_>>();
            append_change_events_in_tx(&tx, PROJECT, "synthetic", &events)?;
        }
        tx.execute("DELETE FROM tree_nodes WHERE project_id = ?1", [PROJECT])?;
        if !release {
            tx.execute_batch(CHANGE_EVENTS_SCENE_REF_CAPTURE_SQL)?;
            tx.execute("DELETE FROM schema_data_migrations WHERE migration_id = ?1", [
                CHANGE_EVENTS_SCENE_REF_REPAIR_ID,
            ])?;
        }
        if settled {
            // Marker-only control keeps the historical DDL and skips the new repair.
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS schema_data_migrations (
                    migration_id TEXT NOT NULL PRIMARY KEY,
                    contract_version INTEGER NOT NULL CHECK(contract_version > 0),
                    applied_at TEXT NOT NULL
                 )",
            )?;
            tx.execute(
                "INSERT INTO schema_data_migrations(migration_id, contract_version, applied_at)
                 VALUES (?1, ?2, datetime('now'))",
                (CHANGE_EVENTS_SCENE_REF_REPAIR_ID, CHANGE_EVENTS_SCENE_REF_REPAIR_VERSION),
            )?;
        }
        tx.commit()?;
        Ok(())
    })?;
    Ok(workspace)
}

fn clock(conn: &Connection) -> anyhow::Result<Option<i64>> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name = 'grimodex_write_clock')",
        [],
        |r| r.get(0),
    )?;
    if !exists {
        return Ok(None);
    }
    Ok(conn
        .query_row(
            "SELECT seq FROM grimodex_write_clock WHERE name = '*'",
            [],
            |r| r.get(0),
        )
        .optional()?)
}

/// A `/proc/self/status` size in KiB (Linux; `None` elsewhere).
fn status_kib(field: &str) -> Option<u64> {
    std::fs::read_to_string("/proc/self/status")
        .ok()?
        .lines()
        .find_map(|line| line.strip_prefix(field))?
        .trim()
        .trim_end_matches("kB")
        .trim()
        .parse()
        .ok()
}

fn measure(label: &str, workspace: &Path, fast_path: bool) -> anyhow::Result<Duration> {
    let path = workspace.join("grimodex.db");
    let db_bytes = std::fs::metadata(&path)?.len();
    let clock_before = clock(&Connection::open(&path)?)?;
    let events = Arc::new(Mutex::new(Vec::new()));
    // Reset the process peak (Linux) so each open reports its own.
    let _ = std::fs::write("/proc/self/clear_refs", "5");
    let rss_before = status_kib("VmRSS:");
    let (outcome, elapsed) = tracing::subscriber::with_default(RepairLog(events.clone()), || {
        let started = Instant::now();
        let result = open_or_migrate_workspace_db(workspace);
        (result, started.elapsed())
    });
    let peak = status_kib("VmHWM:");
    println!("{label}: rss_before_kib={rss_before:?} peak_rss_kib={peak:?}");
    let opened = match outcome? {
        WorkspaceOpenDbOutcome::Ready { opened, .. } if fast_path => opened,
        WorkspaceOpenDbOutcome::Migrated { opened, .. } if !fast_path => opened,
        outcome => panic!("{label}: unexpected outcome {outcome:?}"),
    };
    let (n2c, clock_after) = opened.database.with_conn(|conn| {
        let complete: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM schema_data_migrations
                            WHERE migration_id = ?1 AND contract_version = ?2)",
            (
                CHANGE_EVENTS_SCENE_REF_REPAIR_ID,
                CHANGE_EVENTS_SCENE_REF_REPAIR_VERSION,
            ),
            |row| row.get(0),
        )?;
        assert!(
            complete,
            "{label}: benchmark requires a completed repair marker"
        );
        Ok((
            unresolved_change_event_scene_refs(conn)?.len(),
            clock(conn)?,
        ))
    })?;
    println!(
        "{label}: supervisor_ms={:.3} db_bytes={db_bytes} N2c_after={n2c} clock={clock_before:?}->{clock_after:?}",
        elapsed.as_secs_f64() * 1000.0,
    );
    let messages = events.lock().unwrap();
    if messages.is_empty() {
        println!("  repair skipped: N0=0 N1=0 N2=0 by_row=0 by_pool=0 restored_by_source={{}}");
    }
    for message in messages.iter() {
        println!("  {message}");
    }
    Ok(elapsed)
}

/// WAL bytes left by one in-place migration with auto-checkpoint off. The
/// supervisor migrates a staged copy, whose WAL is gone when the open returns.
fn wal_bytes_of_migration(workspace: &Path) -> anyhow::Result<u64> {
    let path = workspace.join("grimodex.db");
    let db = Database::new(&path)?;
    db.with_conn(|conn| {
        conn.query_row("PRAGMA wal_autocheckpoint = 0", [], |_| Ok(()))?;
        conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
        Ok(())
    })?;
    db.migrate()?;
    Ok(std::fs::metadata(path.with_extension("db-wal"))?.len())
}

/// T12 (ii): deleting every scene, with and without the HSR/1 capture trigger.
#[test]
#[ignore = "file-backed HSR/1 scene-delete wall-time measurement"]
fn measure_scene_delete_with_and_without_the_capture_trigger() -> anyhow::Result<()> {
    let scenes = size("HSR1_BENCH_DELETE_SCENES", 3);
    let per_scene = size("HSR1_BENCH_DELETE_ROWS_PER_SCENE", 32);
    for with_trigger in [false, true] {
        let workspace = temp_workspace("hsr1-delete");
        let db = Database::new(&workspace.join("grimodex.db"))?;
        db.migrate()?;
        db.with_conn_mut(|conn| {
            let tx = conn.transaction()?;
            tx.execute(
                "INSERT INTO projects(id, title) VALUES (?1, 'Synthetic')",
                [PROJECT],
            )?;
            for scene in 0..scenes {
                let id = format!("scene-{scene}");
                tx.execute(
                    "INSERT INTO tree_nodes(id, project_id, node_type) VALUES (?1, ?2, 'scene')",
                    (&id, PROJECT),
                )?;
                let events = (0..per_scene)
                    .map(|i| AppendChangeEvent {
                        event_uid: format!("{id}-{i}"),
                        scene_id: Some(id.clone()),
                        domain: "editor".to_string(),
                        op_type: "measurement".to_string(),
                        entity_type: None,
                        entity_id: None,
                        payload: "{}".to_string(),
                        timestamp: 42,
                    })
                    .collect::<Vec<_>>();
                append_change_events_in_tx(&tx, PROJECT, "synthetic", &events)?;
            }
            if !with_trigger {
                tx.execute_batch("DROP TRIGGER change_events_scene_ref_capture")?;
            }
            tx.commit()?;
            Ok(())
        })?;
        let elapsed = db.with_conn_mut(|conn| {
            let started = Instant::now();
            let tx = conn.transaction()?;
            tx.execute("DELETE FROM tree_nodes WHERE project_id = ?1", [PROJECT])?;
            tx.commit()?;
            Ok(started.elapsed())
        })?;
        println!(
            "ii delete scenes={scenes} rows_per_scene={per_scene} capture_trigger={with_trigger}: ms={:.3}",
            elapsed.as_secs_f64() * 1000.0
        );
    }
    Ok(())
}

#[test]
#[ignore = "file-backed HSR/1 supervisor wall-time measurement"]
fn measure_scene_ref_repair_open_paths() -> anyhow::Result<()> {
    let pool = size("HSR1_BENCH_POOL", 16);
    let rows = size("HSR1_BENCH_ROWS", 96);
    let mixed = Workload {
        rows,
        broken: size("HSR1_BENCH_BROKEN_ROWS", 12).min(rows),
        pool_size: pool,
        payload: "{}",
        all_unresolved: false,
    };
    let before = seed("hsr1-a-marker", true, true, &mixed)?;
    let after = seed("hsr1-a-repair", true, false, &mixed)?;
    let current = seed("hsr1-b", false, false, &mixed)?;
    for (label, settled) in [("marker-only", true), ("repair", false)] {
        let workspace = seed("hsr1-a-wal", true, settled, &mixed)?;
        println!(
            "A schema 2, {label}: migration_wal_bytes={}",
            wal_bytes_of_migration(&workspace)?
        );
    }
    let baseline = measure("A schema 2, marker-only", &before, false)?;
    let repair = measure("A schema 2, repair", &after, false)?;
    println!(
        "A repair increment ms={:.3}",
        (repair.as_secs_f64() - baseline.as_secs_f64()) * 1000.0
    );
    measure("B current schema, missing marker", &current, false)?;
    measure("C current schema, settled fast path", &current, true)?;

    let worst_rows = size("HSR1_BENCH_WORST_ROWS", 12);
    for width in [pool, size("HSR1_BENCH_WIDE_POOL", 64)] {
        let worst = Workload {
            rows: worst_rows,
            broken: worst_rows,
            pool_size: width,
            payload: "{}",
            all_unresolved: true,
        };
        let workspace = seed("hsr1-worst-pool", false, false, &worst)?;
        measure(
            &format!("iii alpha/gamma: N2c={worst_rows} pool={width}"),
            &workspace,
            false,
        )?;
    }

    let strings = size("HSR1_BENCH_PAYLOAD_STRINGS", 16);
    let mut values: Vec<_> = (0..strings).map(|i| format!("payload-decoy-{i}")).collect();
    let serialized = serde_json::to_string(&values)?;
    values.push(
        "x".repeat(size("HSR1_BENCH_PAYLOAD_BYTES", 4096).saturating_sub(serialized.len() + 3)),
    );
    let payload = serde_json::to_string(&values)?;
    let large_rows = size("HSR1_BENCH_LARGE_ROWS", 1);
    let worst = Workload {
        rows: large_rows,
        broken: large_rows,
        pool_size: pool,
        payload: &payload,
        all_unresolved: true,
    };
    let workspace = seed("hsr1-worst-payload", false, false, &worst)?;
    measure(
        &format!(
            "iii beta: payload_bytes={} string_values={}",
            payload.len(),
            values.len()
        ),
        &workspace,
        false,
    )?;
    Ok(())
}
