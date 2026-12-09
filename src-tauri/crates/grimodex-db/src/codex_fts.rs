//! Codex FTS stores derived text. Base-table triggers only enqueue stable IDs.

use crate::summary_document::summary_plain;
use rusqlite::{params, Connection, Result, Transaction, TransactionBehavior};

pub(crate) fn create_codex_fts_schema(conn: &Connection) -> Result<()> {
    // The outer statement's conflict policy can override OR IGNORE in a
    // trigger (including INSERT OR REPLACE when the ID is already pending).
    conn.execute_batch(
        "CREATE VIRTUAL TABLE codex_fts USING fts5(
             name, aliases, summary, tags_cache, content, entry_id UNINDEXED, tokenize='trigram'
         );
         CREATE VIRTUAL TABLE codex_fts_en USING fts5(
             name, aliases, summary, tags_cache, content, entry_id UNINDEXED, tokenize='porter unicode61'
         );
         CREATE TABLE codex_fts_dirty (entry_id TEXT PRIMARY KEY) WITHOUT ROWID;
         CREATE TRIGGER codex_fts_dirty_ai AFTER INSERT ON codex_entries BEGIN
             INSERT OR IGNORE INTO codex_fts_dirty(entry_id) SELECT NEW.id
             WHERE NOT EXISTS (SELECT 1 FROM codex_fts_dirty WHERE entry_id = NEW.id);
         END;
         CREATE TRIGGER codex_fts_dirty_au AFTER UPDATE ON codex_entries
           WHEN OLD.name IS NOT NEW.name OR OLD.aliases IS NOT NEW.aliases
             OR OLD.summary IS NOT NEW.summary OR OLD.tags_cache IS NOT NEW.tags_cache
             OR OLD.content IS NOT NEW.content OR OLD.project_id IS NOT NEW.project_id
         BEGIN
             INSERT OR IGNORE INTO codex_fts_dirty(entry_id) SELECT OLD.id
             WHERE NOT EXISTS (SELECT 1 FROM codex_fts_dirty WHERE entry_id = OLD.id);
             INSERT OR IGNORE INTO codex_fts_dirty(entry_id) SELECT NEW.id
             WHERE NOT EXISTS (SELECT 1 FROM codex_fts_dirty WHERE entry_id = NEW.id);
         END;
         CREATE TRIGGER codex_fts_dirty_ad AFTER DELETE ON codex_entries BEGIN
             INSERT OR IGNORE INTO codex_fts_dirty(entry_id) SELECT OLD.id
             WHERE NOT EXISTS (SELECT 1 FROM codex_fts_dirty WHERE entry_id = OLD.id);
         END;
         CREATE TRIGGER codex_fts_dirty_project_language AFTER UPDATE OF language ON projects
           WHEN OLD.language IS NOT NEW.language
         BEGIN
             INSERT OR IGNORE INTO codex_fts_dirty(entry_id)
             SELECT e.id FROM codex_entries e WHERE e.project_id = NEW.id
               AND NOT EXISTS (SELECT 1 FROM codex_fts_dirty WHERE entry_id = e.id);
         END;",
    )
}

pub fn codex_fts_pending(conn: &Connection) -> Result<bool> {
    conn.query_row("SELECT EXISTS(SELECT 1 FROM codex_fts_dirty)", [], |row| {
        row.get(0)
    })
}

pub fn flush_codex_fts_dirty(conn: &Connection) -> Result<usize> {
    if !codex_fts_pending(conn)? {
        return Ok(0);
    }
    in_fts_transaction(conn, |conn| {
        conn.execute_batch(
            "DELETE FROM codex_fts WHERE entry_id IN (SELECT entry_id FROM codex_fts_dirty);
             DELETE FROM codex_fts_en WHERE entry_id IN (SELECT entry_id FROM codex_fts_dirty);",
        )?;
        insert_entries(conn, true)?;
        conn.execute("DELETE FROM codex_fts_dirty", [])
    })
}

pub fn rebuild_codex_fts(conn: &Connection) -> Result<()> {
    in_fts_transaction(conn, |conn| {
        conn.execute_batch("DELETE FROM codex_fts; DELETE FROM codex_fts_en;")?;
        insert_entries(conn, false)?;
        conn.execute_batch("DELETE FROM codex_fts_dirty;")
    })
}

fn insert_entries(conn: &Connection, dirty_only: bool) -> Result<()> {
    let from = if dirty_only {
        "codex_fts_dirty d JOIN codex_entries e ON e.id = d.entry_id"
    } else {
        "codex_entries e"
    };
    let mut entries = conn.prepare(&format!(
        "SELECT e.id, COALESCE(e.name,''), COALESCE(e.aliases,''), COALESCE(e.summary,''),
                COALESCE(e.tags_cache,''), COALESCE(e.content,''), COALESCE(p.language LIKE 'en%',0)
         FROM {from} LEFT JOIN projects p ON p.id = e.project_id ORDER BY e.rowid"
    ))?;
    let mut insert_ja = conn.prepare(
        "INSERT INTO codex_fts(name, aliases, summary, tags_cache, content, entry_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )?;
    let mut insert_en = conn.prepare(
        "INSERT INTO codex_fts_en(name, aliases, summary, tags_cache, content, entry_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )?;
    let mut rows = entries.query([])?;
    while let Some(row) = rows.next()? {
        let (id, name, aliases, summary, tags, content) = (
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, String>(5)?,
        );
        let summary = summary_plain(&summary);
        let values = params![name, aliases, summary, tags, content, id];
        insert_ja.execute(values)?;
        if row.get::<_, bool>(6)? {
            insert_en.execute(values)?;
        }
    }
    Ok(())
}

fn in_fts_transaction<T>(
    conn: &Connection,
    action: impl FnOnce(&Connection) -> Result<T>,
) -> Result<T> {
    if conn.is_autocommit() {
        let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
        let result = action(&tx)?;
        tx.commit()?;
        return Ok(result);
    }

    conn.execute_batch("SAVEPOINT codex_fts_refresh")?;
    let result = action(conn).and_then(|result| {
        conn.execute_batch("RELEASE codex_fts_refresh")?;
        Ok(result)
    });
    if result.is_err() {
        if let Err(error) =
            conn.execute_batch("ROLLBACK TO codex_fts_refresh; RELEASE codex_fts_refresh")
        {
            tracing::error!(%error, "failed to unwind Codex FTS savepoint");
        }
    }
    result
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn fixture() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE projects(id TEXT PRIMARY KEY, language TEXT);
             CREATE TABLE codex_entries(
                 id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
                 name TEXT, aliases TEXT, summary TEXT, tags_cache TEXT, content TEXT
             );
             INSERT INTO projects VALUES ('p', 'en-US');",
        )
        .unwrap();
        create_codex_fts_schema(&conn).unwrap();
        conn
    }

    fn rows(conn: &Connection, table: &str) -> Vec<Vec<String>> {
        conn.prepare(&format!(
            "SELECT entry_id, name, aliases, summary, tags_cache, content FROM {table}
             ORDER BY entry_id, rowid"
        ))
        .unwrap()
        .query_map([], |row| (0..6).map(|column| row.get(column)).collect())
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
    }

    fn assert_equivalent(conn: &Connection) {
        let incremental = [rows(conn, "codex_fts"), rows(conn, "codex_fts_en")];
        rebuild_codex_fts(conn).unwrap();
        assert_eq!(
            incremental,
            [rows(conn, "codex_fts"), rows(conn, "codex_fts_en")]
        );
        assert!(!codex_fts_pending(conn).unwrap());
    }

    #[test]
    fn codex_fts_dirty_matches_rebuild_and_scrubs_deleted_text() {
        let conn = fixture();
        conn.execute(
            "INSERT INTO codex_entries VALUES ('a', 'p', 'Alpha', NULL, ?1, NULL, 'Test body')",
            [r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Test summary"}]}]}"#],
        )
        .unwrap();
        assert!(codex_fts_pending(&conn).unwrap());
        assert_eq!(flush_codex_fts_dirty(&conn).unwrap(), 1);
        for table in ["codex_fts", "codex_fts_en"] {
            assert_eq!(
                rows(&conn, table),
                [["a", "Alpha", "", "Test summary", "", "Test body"]]
            );
        }
        assert_equivalent(&conn);

        conn.execute("UPDATE codex_entries SET aliases = 'Test alias'", [])
            .unwrap();
        assert_eq!(flush_codex_fts_dirty(&conn).unwrap(), 1);
        assert_equivalent(&conn);

        conn.execute("DELETE FROM codex_entries", []).unwrap();
        assert_eq!(flush_codex_fts_dirty(&conn).unwrap(), 1);
        for table in ["codex_fts_content", "codex_fts_en_content"] {
            assert_eq!(
                conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                0
            );
        }
        assert_equivalent(&conn);
        assert_eq!(flush_codex_fts_dirty(&conn).unwrap(), 0);
    }

    #[test]
    #[ignore = "manual timing; run with --ignored --nocapture"]
    fn codex_fts_timing_5000_entries() {
        use std::time::Instant;

        let conn = fixture();
        conn.execute_batch(
            "WITH RECURSIVE ids(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM ids WHERE n < 5000)
             INSERT INTO codex_entries(id, project_id, name, summary, content)
             SELECT 'test-' || n, 'p', 'Test entry ' || n, 'テストの概要', 'Synthetic test body'
             FROM ids;",
        )
        .unwrap();
        let start = Instant::now();
        rebuild_codex_fts(&conn).unwrap();
        let rebuild = start.elapsed();
        assert_eq!(rows(&conn, "codex_fts").len(), 5000);
        assert_eq!(rows(&conn, "codex_fts_en").len(), 5000);

        conn.execute(
            "UPDATE codex_entries SET summary = 'テスト更新' WHERE id = 'test-1'",
            [],
        )
        .unwrap();
        let start = Instant::now();
        assert_eq!(flush_codex_fts_dirty(&conn).unwrap(), 1);
        let flush = start.elapsed();
        println!("5000 entries: rebuild={rebuild:.3?}, one-entry flush={flush:.3?}");
    }
}
