use grimodex_core::write_clock::{clock_target_tables, expected_clock_trigger_names};
use grimodex_db::codex_fts::flush_codex_fts_dirty;
use grimodex_db::{read_db_clock, Database};
use rusqlite::{Connection, OpenFlags};

#[test]
fn codex_fts_clock_changes_are_visible_only_at_each_commit() -> anyhow::Result<()> {
    let dir = std::env::temp_dir().join(format!("codex-fts-clock-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir)?;
    let path = dir.join("test.db");
    let db = Database::new(&path)?;
    db.migrate()?;
    let reader = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let baseline = read_db_clock(&reader)?.seq;

    db.with_conn(|writer| {
        let targets = clock_target_tables(writer)?;
        assert!(targets.iter().any(|table| table == "codex_fts_dirty"));
        assert!(!targets.iter().any(|table| table == "codex_fts_content"));
        let legacy_targets: Vec<_> = targets
            .iter()
            .filter(|name| *name != "codex_fts_dirty")
            .cloned()
            .collect();
        assert_eq!(
            expected_clock_trigger_names(&targets).len(),
            expected_clock_trigger_names(&legacy_targets).len() + 3,
        );

        let tx = writer.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO codex_entries(id, project_id, type, name)
             VALUES ('test', 'default-project', 'character', 'Synthetic')",
            [],
        )?;
        assert_eq!(read_db_clock(&tx)?.seq, baseline + 2);
        assert_eq!(read_db_clock(&reader)?.seq, baseline);
        assert_eq!(flush_codex_fts_dirty(&tx)?, 1);
        assert_eq!(read_db_clock(&tx)?.seq, baseline + 3);
        assert_eq!(read_db_clock(&reader)?.seq, baseline);
        tx.commit()?;
        assert_eq!(read_db_clock(&reader)?.seq, baseline + 3);

        writer.execute(
            "UPDATE codex_entries SET name = 'Updated' WHERE id = 'test'",
            [],
        )?;
        let pending = read_db_clock(&reader)?.seq;
        assert_eq!(pending, baseline + 5);
        assert_eq!(flush_codex_fts_dirty(writer)?, 1);
        assert_eq!(read_db_clock(&reader)?.seq, pending + 1);
        Ok(())
    })?;

    drop(reader);
    drop(db);
    std::fs::remove_dir_all(dir)?;
    Ok(())
}
