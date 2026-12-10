use std::path::Path;

use grimodex_db::codex_fts::{codex_fts_pending, flush_codex_fts_dirty};
use grimodex_db::Database;
use rusqlite::hooks::{AuthAction, AuthContext, Authorization};

#[test]
fn desktop_codex_search_flushes_and_joins_by_id() -> anyhow::Result<()> {
    let db = Database::new(Path::new(":memory:"))?;
    db.migrate()?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects(id, language) VALUES ('en-test', 'en-GB');
             INSERT INTO codex_entries(rowid, id, project_id, type, name) VALUES
                 (42, 'ja-entry', 'default-project', 'character', '検索テスト'),
                 (84, 'en-entry', 'en-test', 'character', 'studies');",
        )?;
        assert!(codex_fts_pending(conn)?);
        Ok(())
    })?;
    for (project, query, id) in [
        ("default-project", "検索", "ja-entry"),
        ("default-project", "検索テ", "ja-entry"),
        ("en-test", "study", "en-entry"),
    ] {
        let results = db.search_fts(project, query, "codex", 10)?;
        assert_eq!(results.len(), 1, "{project} / {query}");
        assert_eq!(results[0]["id"], id);
    }
    db.with_conn(|conn| {
        assert!(!codex_fts_pending(conn)?);
        Ok(())
    })?;
    db.fts_optimize()?;
    Ok(())
}

fn assert_desktop_codex_tie_order(language: &str, fts: &str, query: &str) -> anyhow::Result<()> {
    let db = Database::new(Path::new(":memory:"))?;
    db.migrate()?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO projects(id, language) VALUES ('p', ?1)",
            [language],
        )?;
        conn.execute_batch(
            "INSERT INTO codex_entries(rowid, id, project_id, type, name) VALUES
                (42, 'z', 'p', 'character', 'synthetic studies'),
                (84, 'a', 'p', 'character', 'synthetic studies'),
                (126, 'm', 'p', 'character', 'synthetic studies');",
        )?;
        Ok(())
    })?;

    let hits = || -> anyhow::Result<Vec<Vec<String>>> {
        let ids = (1..=3)
            .map(|limit| {
                Ok(db
                    .search_fts("p", query, "codex", limit)?
                    .into_iter()
                    .map(|hit| hit["id"].as_str().unwrap().to_owned())
                    .collect())
            })
            .collect::<anyhow::Result<_>>()?;
        db.with_conn(|conn| {
            let tied: bool = conn.query_row(
                &format!(
                    "SELECT count(*) = 3 AND min(rank) = max(rank) FROM {fts} WHERE {fts} MATCH ?1"
                ),
                [query],
                |row| row.get(0),
            )?;
            assert!(tied, "{fts}: fixture must have three equal scores");
            Ok(())
        })?;
        Ok(ids)
    };
    let before = hits()?;
    assert_eq!(before, [vec!["z"], vec!["z", "a"], vec!["z", "a", "m"]]);
    db.with_conn(|conn| {
        // Changing only case preserves rank but moves the reinserted FTS row.
        conn.execute(
            "UPDATE codex_entries SET name = 'Synthetic studies' WHERE id = 'z'",
            [],
        )?;
        Ok(())
    })?;
    assert_eq!(hits()?, before, "{fts}: after reindexing the first entry");
    Ok(())
}

#[test]
fn desktop_codex_rank_ties_trigram() -> anyhow::Result<()> {
    assert_desktop_codex_tie_order("ja", "codex_fts", "studies")
}

#[test]
fn desktop_codex_rank_ties_porter() -> anyhow::Result<()> {
    assert_desktop_codex_tie_order("en", "codex_fts_en", "study")
}

#[test]
fn desktop_codex_search_falls_back_and_keeps_dirty_after_failed_flush() -> anyhow::Result<()> {
    let db = Database::new(Path::new(":memory:"))?;
    db.migrate()?;
    db.with_conn_mut(|conn| {
        conn.execute_batch(
            "INSERT INTO codex_entries(id, project_id, type, name, summary)
             VALUES ('entry', 'default-project', 'character', 'Synthetic', 'old summary');",
        )?;
        assert_eq!(flush_codex_fts_dirty(conn)?, 1);
        conn.execute(
            "UPDATE codex_entries SET summary = ?1 WHERE id = 'entry'",
            [r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"fallback summary"}]}]}"#],
        )?;
        conn.authorizer(Some(|ctx: AuthContext<'_>| match ctx.action {
            AuthAction::Insert { table_name: "codex_fts" } => Authorization::Deny,
            _ => Authorization::Allow,
        }))?;
        Ok(())
    })?;

    let results = db.search_fts("default-project", "fallback", "codex", 10)?;
    assert_eq!(results.len(), 1);
    assert_eq!(results[0]["id"], "entry");
    assert_eq!(results[0]["excerpt"], "fallback summary");
    db.with_conn_mut(|conn| {
        conn.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
        assert!(codex_fts_pending(conn)?);
        let indexed: String =
            conn.query_row("SELECT summary FROM codex_fts", [], |row| row.get(0))?;
        assert_eq!(
            indexed, "old summary",
            "failed flush rolls back the index too"
        );
        Ok(())
    })?;
    Ok(())
}
