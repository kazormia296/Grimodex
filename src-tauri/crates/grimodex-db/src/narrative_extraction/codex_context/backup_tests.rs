use super::tests::{assert_all_tables_clean, assert_clean, markers, seed_record};
use super::{clear_codex_context_for_entry, clear_codex_context_for_run};
use crate::{gunzip_file, slim_backup_copy, Database, SnapshotCopy};
use rusqlite::{
    hooks::{AuthAction, AuthContext, Authorization},
    types::Value,
    Connection, OpenFlags,
};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

struct Workspace(PathBuf);

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn workspace() -> anyhow::Result<(Workspace, Database)> {
    let dir = std::env::current_dir()?.join(format!("context-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&dir)?;
    let workspace = Workspace(dir);
    let db = Database::new(&workspace.0.join("workspace.db"))?;
    db.migrate()?;
    db.with_conn(|conn| {
        conn.pragma_update(None, "secure_delete", "OFF")?;
        conn.execute_batch(
            "INSERT INTO projects (id) VALUES ('project');
             INSERT INTO codex_entries (id, project_id) VALUES ('entry', 'project');",
        )?;
        Ok(())
    })?;
    seed_record(&db, "project", "extraction", "entry")?;
    Ok((workspace, db))
}

fn assert_present(bytes: &[u8]) {
    let needles = markers();
    assert!(!needles.is_empty());
    for needle in needles {
        assert!(bytes.windows(needle.len()).any(|w| w == needle.as_bytes()));
    }
}

fn checkpoint(db: &Database, workspace: &Workspace) -> anyhow::Result<Vec<u8>> {
    db.with_conn(|conn| {
        let secure: i64 = conn.pragma_query_value(None, "secure_delete", |row| row.get(0))?;
        assert_eq!(secure, 0);
        let busy: i64 = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))?;
        assert_eq!(busy, 0);
        Ok(())
    })?;
    Ok(fs::read(workspace.0.join("workspace.db"))?)
}

#[test]
fn cleared_fields_and_digests_are_absent_from_checkpointed_pages() -> anyhow::Result<()> {
    for by_entry in [true, false] {
        let (dir, db) = workspace()?;
        assert_present(&checkpoint(&db, &dir)?);
        if by_entry {
            clear_codex_context_for_entry(&db, "project", "entry")?;
        } else {
            clear_codex_context_for_run(&db, "project", "extraction")?;
        }
        db.with_conn(assert_all_tables_clean)?;
        assert_clean(&checkpoint(&db, &dir)?);
    }
    Ok(())
}

#[test]
fn checkpoint_scan_detects_residue_when_secure_delete_is_ignored() -> anyhow::Result<()> {
    for _ in 0..2 {
        let (dir, db) = workspace()?;
        assert_present(&checkpoint(&db, &dir)?);
        db.with_conn_mut(|conn| {
            conn.authorizer(Some(|ctx: AuthContext<'_>| match ctx.action {
                AuthAction::Pragma {
                    pragma_name: "secure_delete",
                    pragma_value: Some("ON"),
                } => Authorization::Ignore,
                _ => Authorization::Allow,
            }))?;
            Ok(())
        })?;
        clear_codex_context_for_run(&db, "project", "extraction")?;
        db.with_conn_mut(|conn| {
            conn.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
            assert_all_tables_clean(conn)
        })?;
        let bytes = checkpoint(&db, &dir)?;
        assert!(markers()
            .iter()
            .any(|m| bytes.windows(m.len()).any(|w| w == m.as_bytes())));
    }
    Ok(())
}

fn other_project_fields(conn: &Connection) -> anyhow::Result<Vec<Vec<Value>>> {
    let mut stmt = conn.prepare(
        "SELECT * FROM narrative_codex_context_texts WHERE project_id = 'other' ORDER BY field_name",
    )?;
    let rows = stmt.query_map([], |row| {
        (0..row.as_ref().column_count())
            .map(|i| row.get::<_, Value>(i))
            .collect::<rusqlite::Result<Vec<_>>>()
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn backup_images(db: &Database, dir: &Path, stem: &str) -> anyhow::Result<[PathBuf; 2]> {
    let plain = dir.join(format!("{stem}.db"));
    let compressed = dir.join(format!("{stem}.db.gz"));
    let expanded = dir.join(format!("{stem}-expanded.db"));
    db.backup_to(&plain)?;
    db.backup_to(&compressed)?;
    gunzip_file(&compressed, &expanded)?;
    Ok([plain, expanded])
}

#[test]
fn backups_preserve_only_fields_present_at_capture() -> anyhow::Result<()> {
    let (dir, db) = workspace()?;
    let control = db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects (id) VALUES ('other');
             INSERT INTO codex_entries (id, project_id) VALUES ('other-entry', 'other');
             INSERT INTO narrative_extraction_runs
                (id, project_id, surface_path_id, scope_json, spec_json, spec_digest, status, created_at)
             VALUES ('other-run', 'other', 'chronicle.extract', '{}', '{}', 'test', 'completed', datetime('now'));
             INSERT INTO narrative_extraction_tasks (id, run_id, task_kind, status, created_at)
             VALUES ('other-task', 'other-run', 'chronicle.resolve-participants@1', 'completed', datetime('now'));",
        )?;
        conn.execute(
            "INSERT INTO narrative_codex_context_texts
                (project_id, run_id, task_id, call_ordinal, item_ordinal, field_name,
                 extraction_kind, text_kind, codex_entry_id, field_text, field_digest, created_at)
             VALUES ('other', 'other-run', 'other-task', 0, 0, 'name', 'chronicle', 'codex-setting',
                     'other-entry', 'control', ?1, datetime('now'))",
            [hex::encode(Sha256::digest(b"control"))],
        )?;
        other_project_fields(conn)
    })?;
    assert_eq!(control.len(), 1);
    let before = backup_images(&db, &dir.0, "before")?;
    let captured = db.with_conn(SnapshotCopy::capture)?;
    clear_codex_context_for_run(&db, "project", "extraction")?;
    let delayed = dir.0.join("delayed.db");
    slim_backup_copy(&captured.0)?;
    captured.write_scrubbed(&delayed)?;
    for path in before.into_iter().chain([delayed]) {
        assert_present(&fs::read(&path)?);
        let image = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        assert_eq!(other_project_fields(&image)?, control);
    }
    assert_eq!(db.with_conn(other_project_fields)?, control);
    for path in backup_images(&db, &dir.0, "after")? {
        assert_clean(&fs::read(&path)?);
        let image = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        assert_all_tables_clean(&image)?;
        assert_eq!(other_project_fields(&image)?, control);
    }
    Ok(())
}
