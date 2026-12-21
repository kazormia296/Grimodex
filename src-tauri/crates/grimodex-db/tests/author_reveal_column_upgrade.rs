//! 版 56 の既存 DB（作者の開示の場面の列なし）を移行した時に、列が入ることを確かめる。
//! 列の無い DB は早道を外れ、既存行を変えない差分移行で列を足す。
//! 列が入った後の移行は、同じ結果で早道に乗る。

use grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants;
use grimodex_core::SCHEMA_VERSION;
use grimodex_db::Database;

fn column_present(conn: &rusqlite::Connection) -> bool {
    conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('events') WHERE name = 'author_reveal_scene_id'",
        [],
        |row| row.get::<_, i64>(0),
    )
    .expect("events table info")
        == 1
}

fn user_version(conn: &rusqlite::Connection) -> i32 {
    conn.pragma_query_value(None, "user_version", |row| row.get(0))
        .expect("user_version")
}

/// 版は変えず、既存行の列の並びも SQLite に詰め直させる。
fn strip_author_column(path: &std::path::Path) {
    rusqlite::Connection::open(path)
        .expect("open for stripping")
        .execute_batch("ALTER TABLE events DROP COLUMN author_reveal_scene_id;")
        .expect("strip the author column");
}

#[test]
fn a_version_56_db_without_the_author_reveal_column_gains_it_on_migrate() {
    let path = std::env::temp_dir().join(format!(
        "grimodex-author-reveal-upgrade-{}.db",
        uuid::Uuid::new_v4()
    ));
    {
        let db = Database::new(&path).expect("fresh database");
        db.migrate().expect("fresh migrate");
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id) VALUES ('project');
                 INSERT INTO tree_nodes (id, project_id, node_type, context_mode)
                 VALUES ('note', 'project', 'note', NULL);
                 INSERT INTO events (id, project_id, title, start_time, start_granularity)
                 VALUES ('existing', 'project', 'Existing', 1, 'day');",
            )?;
            Ok(())
        })
        .expect("seed existing event");
    }
    strip_author_column(&path);

    let db = Database::new(&path).expect("reopen the stripped database");
    db.with_conn(|conn| {
        // 試験の前提：版は 56 で、列だけが無い（統合試験が失敗していた形）。
        assert_eq!(user_version(conn), SCHEMA_VERSION);
        assert!(
            !column_present(conn),
            "the stripped database lacks the column"
        );
        assert!(!has_current_schema_checkpoint_invariants(conn)?);
        Ok(())
    })
    .expect("stripped database checks");

    // 全移行ならノートの context_mode が 'mentioned' に変わる。
    db.migrate().expect("migrate adds the column");
    db.with_conn(|conn| {
        assert!(column_present(conn), "the migration must add the column");
        assert_eq!(user_version(conn), SCHEMA_VERSION);
        let scene: Option<String> = conn.query_row(
            "SELECT author_reveal_scene_id FROM events WHERE id = 'existing'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(scene, None, "existing events start without an author scene");
        let mode: Option<String> = conn.query_row(
            "SELECT context_mode FROM tree_nodes WHERE id = 'note'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(mode, None, "差分移行ではノートの設定を変えない");
        assert!(has_current_schema_checkpoint_invariants(conn)?);
        conn.pragma_update(None, "query_only", true)?;
        Ok(())
    })
    .expect("migrated database checks");

    // 列が入った後の移行は早道に乗り、列は残る。
    db.migrate().expect("second migrate");
    db.with_conn(|conn| {
        assert!(column_present(conn));
        assert!(has_current_schema_checkpoint_invariants(conn)?);
        Ok(())
    })
    .expect("second migrate checks");
    drop(db);

    for file in [
        path.with_extension("db-wal"),
        path.with_extension("db-shm"),
        path,
    ] {
        if file.exists() {
            std::fs::remove_file(file).expect("remove test database file");
        }
    }
}

/// 健全な版 55 の DB（列なし）は、移行の最後の検査を通り、現在の版と列を得る。
/// 版 55 は codex の表が無い形（移行の前の形）で作る。
#[test]
fn a_healthy_version_55_db_without_the_column_upgrades_to_the_current_schema() {
    let path = std::env::temp_dir().join(format!(
        "grimodex-author-reveal-v55-{}.db",
        uuid::Uuid::new_v4()
    ));
    {
        let db = Database::new(&path).expect("fresh database");
        db.migrate().expect("fresh migrate");
    }
    {
        let conn = rusqlite::Connection::open(&path).expect("open for the version-55 shape");
        conn.execute_batch(
            "DROP TABLE codex_state_changes;
             DROP TABLE codex_state_captures;
             PRAGMA user_version = 55;",
        )
        .expect("version-55 shape");
    }
    strip_author_column(&path);

    let db = Database::new(&path).expect("reopen the version-55 database");
    db.with_conn(|conn| {
        assert_eq!(user_version(conn), 55);
        assert!(!column_present(conn));
        Ok(())
    })
    .expect("version-55 database checks");

    db.migrate()
        .expect("a healthy version-55 database upgrades and gains the column");
    db.with_conn(|conn| {
        assert_eq!(user_version(conn), SCHEMA_VERSION);
        assert!(column_present(conn));
        assert!(has_current_schema_checkpoint_invariants(conn)?);
        Ok(())
    })
    .expect("upgraded database checks");
    drop(db);

    let _ = std::fs::remove_file(&path);
}
