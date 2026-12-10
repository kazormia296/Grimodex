use grimodex_db::codex_fts::{codex_fts_pending, rebuild_codex_fts};
use grimodex_db::Database;
use rusqlite::Connection;

pub const INDEXES: [&str; 2] = ["codex_fts", "codex_fts_en"];

pub fn rows(conn: &Connection, table: &str) -> rusqlite::Result<Vec<[String; 6]>> {
    conn.prepare(&format!(
        "SELECT entry_id, name, aliases, summary, tags_cache, content FROM {table} ORDER BY entry_id, rowid"
    ))?
    .query_map([], |r| Ok([r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?]))?
    .collect()
}

pub fn assert_writer_fts(
    db: &Database,
    boundary: &str,
    removed_text: Option<&str>,
) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        assert!(
            !codex_fts_pending(conn)?,
            "{boundary}: dirty IDs after commit"
        );
        for table in INDEXES {
            let orphans: i64 = conn.query_row(
                &format!(
                    "SELECT count(*) FROM {table}_content s
                          WHERE NOT EXISTS (SELECT 1 FROM codex_entries e WHERE e.id = s.c5)
                             OR instr(s.c0 || s.c1 || s.c2 || s.c3 || s.c4, ?1) > 0"
                ),
                [removed_text],
                |row| row.get(0),
            )?;
            assert_eq!(orphans, 0, "{boundary}: stale text in {table}_content");
        }
        let incremental = [rows(conn, INDEXES[0])?, rows(conn, INDEXES[1])?];
        // Don't alter the next writer's input or advance its write clock.
        let tx = conn.unchecked_transaction()?;
        rebuild_codex_fts(&tx)?;
        assert_eq!(
            incremental,
            [rows(&tx, INDEXES[0])?, rows(&tx, INDEXES[1])?],
            "{boundary}"
        );
        Ok(())
    })
}
