use std::path::Path;

use grimodex_db::codex_fts::{codex_fts_pending, flush_codex_fts_dirty, rebuild_codex_fts};
use grimodex_db::Database;
use rusqlite::Connection;

const INDEXES: [&str; 2] = ["codex_fts", "codex_fts_en"];

fn rows(conn: &Connection, table: &str) -> rusqlite::Result<Vec<[String; 6]>> {
    conn.prepare(&format!(
        "SELECT entry_id, name, aliases, summary, tags_cache, content FROM {table} ORDER BY entry_id, rowid"
    ))?
    .query_map([], |r| Ok([r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?]))?
    .collect()
}

#[test]
fn codex_fts_incremental_matches_rebuild_across_writes() -> anyhow::Result<()> {
    let db = Database::new(Path::new(":memory:"))?;
    db.migrate()?;
    db.with_conn(|conn| {
        conn.execute_batch("INSERT INTO projects(id, language) VALUES ('ja', 'ja'), ('en', 'en-GB')")?;
        for (sql, dirty, count_all, count_en) in [
            ("INSERT INTO codex_entries(id, project_id, name) VALUES ('a','ja','Synthetic')", 1, 1, 0),
            ("INSERT INTO codex_entries(id, project_id, name) VALUES ('b','en','Synthetic B')", 1, 2, 1),
            ("UPDATE codex_entries SET name='Updated' WHERE id='a'", 1, 2, 1),
            ("UPDATE codex_entries SET aliases='Alias' WHERE id='a'", 1, 2, 1),
            ("UPDATE codex_entries SET summary='テストの概要' WHERE id='a'", 1, 2, 1),
            ("UPDATE codex_entries SET tags_cache='Tag' WHERE id='a'", 1, 2, 1),
            ("UPDATE codex_entries SET content='Synthetic body' WHERE id='a'", 1, 2, 1),
            ("UPDATE codex_entries SET project_id='en' WHERE id='a'", 1, 2, 2),
            ("UPDATE projects SET language='ja' WHERE id='en'", 2, 2, 0),
            ("UPDATE projects SET language='en' WHERE id='en'", 2, 2, 2),
            ("DELETE FROM codex_entries WHERE id='b'", 1, 1, 1),
            ("BEGIN; DELETE FROM codex_entries WHERE id='a';
               INSERT INTO codex_entries(id, project_id, name) VALUES ('a','ja','Recreated'); COMMIT", 1, 1, 0),
            ("BEGIN; UPDATE codex_entries SET summary='first update' WHERE id='a';
               INSERT OR REPLACE INTO codex_entries(id, project_id, name) VALUES ('a','en','Replacement'); COMMIT", 1, 1, 1),
            ("BEGIN; DELETE FROM projects WHERE id='en'; ROLLBACK", 0, 1, 1),
            ("DELETE FROM projects WHERE id='en'", 1, 0, 0),
        ] {
            conn.execute_batch(sql)?;
            assert_eq!(flush_codex_fts_dirty(conn)?, dirty, "{sql}");
            let incremental = [rows(conn, INDEXES[0])?, rows(conn, INDEXES[1])?];
            assert_eq!((incremental[0].len(), incremental[1].len()), (count_all, count_en), "{sql}");
            rebuild_codex_fts(conn)?;
            assert_eq!(incremental, [rows(conn, INDEXES[0])?, rows(conn, INDEXES[1])?], "{sql}");
            assert!(!codex_fts_pending(conn)?);
        }
        Ok(())
    })
}

#[test]
fn codex_fts_replace_orphan_cannot_match_a_different_id() -> anyhow::Result<()> {
    let db = Database::new(Path::new(":memory:"))?;
    db.migrate()?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "PRAGMA recursive_triggers=OFF;
             CREATE UNIQUE INDEX test_unique_codex_name ON codex_entries(project_id, name);
             UPDATE projects SET language='en' WHERE id='default-project';
             INSERT INTO codex_entries(id, project_id, name, summary)
             VALUES ('old', 'default-project', 'Test', 'orphanneedle');",
        )?;
        assert_eq!(flush_codex_fts_dirty(conn)?, 1);
        conn.execute_batch(
            "INSERT OR REPLACE INTO codex_entries(id, project_id, name, summary)
             VALUES ('new', 'default-project', 'Test', 'replacementneedle');",
        )?;
        assert_eq!(flush_codex_fts_dirty(conn)?, 1);
        for table in INDEXES {
            let indexed = rows(conn, table)?;
            assert_eq!(indexed.len(), 2);
            assert_eq!(indexed[1][0], "old");
        }
        Ok(())
    })?;
    for language in ["en", "ja"] {
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE projects SET language=?1 WHERE id='default-project'",
                [language],
            )?;
            Ok(())
        })?;
        assert!(db
            .search_fts("default-project", "orphanneedle", "codex", 10)?
            .is_empty());
        assert_eq!(
            db.search_fts("default-project", "replacementneedle", "codex", 10)?[0]["id"],
            "new"
        );
    }
    db.with_conn(|conn| {
        rebuild_codex_fts(conn)?;
        for table in INDEXES {
            assert!(rows(conn, table)?.iter().all(|row| row[0] == "new"));
        }
        Ok(())
    })
}
