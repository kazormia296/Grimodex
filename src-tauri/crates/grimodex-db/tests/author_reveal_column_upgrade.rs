//! 版 56 の既存 DB（作者の開示の場面の列なし）を移行した時に、列が入ることを確かめる。
//! 早道の判定は列の無い DB を早道に通さないため、冪等な DDL に落ちて列を足す。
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

/// 版 56 の既存 DB の形を作る：現在の版で作った空の表から、作者の欄の定義だけを外す。
/// 表は空なので、行の並びは崩れない。版（user_version）は 56 のまま。
fn strip_author_column(path: &std::path::Path) {
    let conn = rusqlite::Connection::open(path).expect("open for stripping");
    let sql: String = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'events'",
            [],
            |row| row.get(0),
        )
        .expect("events sql");
    let needle = "author_reveal_scene_id TEXT REFERENCES tree_nodes(id) ON DELETE SET NULL";
    let start = sql.find(needle).expect("author column definition");
    let mut end = start + needle.len();
    if sql[end..].starts_with(',') {
        end += 1;
    }
    let stripped = format!("{}{}", &sql[..start], sql[end..].trim_start());
    conn.execute_batch("PRAGMA writable_schema = ON;")
        .expect("writable schema on");
    conn.execute(
        "UPDATE sqlite_master SET sql = ?1 WHERE type = 'table' AND name = 'events'",
        [stripped],
    )
    .expect("strip the column definition");
    conn.execute_batch("PRAGMA writable_schema = OFF;")
        .expect("writable schema off");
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

    // 移行は冪等な DDL に落ち、列を足す。既存の行は NULL のまま。
    db.migrate().expect("migrate adds the column");
    db.with_conn(|conn| {
        assert!(column_present(conn), "the migration must add the column");
        assert_eq!(user_version(conn), SCHEMA_VERSION);
        let set: i64 = conn.query_row(
            "SELECT COUNT(*) FROM events WHERE author_reveal_scene_id IS NOT NULL",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(set, 0, "existing events start without an author scene");
        assert!(has_current_schema_checkpoint_invariants(conn)?);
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

    let _ = std::fs::remove_file(&path);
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
