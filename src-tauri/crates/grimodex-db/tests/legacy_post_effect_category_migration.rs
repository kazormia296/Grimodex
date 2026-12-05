//! 公開版より前の形の workspace (post_effect の CHECK が狭い DB) が、製品の開く経路で
//! 移行できること。製品の接続は `SQLITE_DBCONFIG_DEFENSIVE` なので、CHECK を広げる移行は
//! 表を作り直す。行・rowid・全文検索・子の表の行を失わないことを固定する。
//!
//! fixture (`support/legacy-post-effect-*.db.gz`) は各版の migrate の SQL を空の DB に流して
//! 合成の行を入れたもの (版の build が作った DB ではない)。`v2010-failed-*` は公開版
//! v2.0.10 の `Database::new` → `migrate()` がその形で失敗した後の DB (途中までの定義の
//! 追加が残る)。

use std::collections::{BTreeMap, BTreeSet};
use std::io::Read;
use std::path::{Path, PathBuf};

use flate2::read::GzDecoder;
use grimodex_core::SCHEMA_VERSION;
use grimodex_db::migration_supervisor::{open_or_migrate_workspace_db, WorkspaceOpenDbOutcome};
use grimodex_db::Database;
use rusqlite::{types::Value, Connection};
use uuid::Uuid;

const TABLES: [&str; 4] = [
    "post_effect_runs",
    "post_effect_annotations",
    "post_effect_annotation_relations",
    "scene_lens_data",
];

const LEGACY_SHAPES: [(&str, &[u8]); 5] = [
    (
        "v041",
        include_bytes!("support/legacy-post-effect-v041.db.gz"),
    ),
    (
        "v080",
        include_bytes!("support/legacy-post-effect-v080.db.gz"),
    ),
    (
        "v090",
        include_bytes!("support/legacy-post-effect-v090.db.gz"),
    ),
    (
        "v2010-failed-v041",
        include_bytes!("support/legacy-post-effect-v2010-failed-v041.db.gz"),
    ),
    (
        "v2010-failed-v080",
        include_bytes!("support/legacy-post-effect-v2010-failed-v080.db.gz"),
    ),
];

struct Workspace(PathBuf);

impl Workspace {
    fn empty() -> Self {
        let dir = std::env::temp_dir().join(format!("grimodex-legacy-pe-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("workspace dir");
        Self(dir)
    }

    fn from_fixture(compressed: &[u8]) -> Self {
        let workspace = Self::empty();
        let mut bytes = Vec::new();
        GzDecoder::new(compressed)
            .read_to_end(&mut bytes)
            .expect("fixture bytes");
        std::fs::write(workspace.db(), bytes).expect("fixture copy");
        workspace
    }

    fn db(&self) -> PathBuf {
        self.0.join("grimodex.db")
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// 表ごとの列名と、id → (rowid と全列の値)。
type TableRows = BTreeMap<String, BTreeMap<String, Value>>;

fn columns(conn: &Connection, table: &str) -> Vec<String> {
    conn.prepare("SELECT name FROM pragma_table_info(?1) ORDER BY cid")
        .expect("table info")
        .query_map([table], |row| row.get(0))
        .expect("columns")
        .collect::<rusqlite::Result<_>>()
        .expect("column names")
}

fn rows(conn: &Connection, table: &str, columns: &[String]) -> TableRows {
    let list = columns.join(", ");
    let mut statement = conn
        .prepare(&format!("SELECT id, rowid, {list} FROM {table}"))
        .expect("select rows");
    statement
        .query_map([], |row| {
            let mut values = BTreeMap::new();
            values.insert("rowid".to_string(), row.get::<_, Value>(1)?);
            for (index, column) in columns.iter().enumerate() {
                values.insert(column.clone(), row.get::<_, Value>(index + 2)?);
            }
            Ok((row.get::<_, String>(0)?, values))
        })
        .expect("rows")
        .collect::<rusqlite::Result<_>>()
        .expect("row values")
}

fn snapshot(conn: &Connection) -> Vec<(&'static str, Vec<String>, TableRows)> {
    TABLES
        .iter()
        .map(|table| {
            let columns = columns(conn, table);
            let rows = rows(conn, table, &columns);
            (*table, columns, rows)
        })
        .collect()
}

/// (表, 名前, 一意か, 部分 index か)。trigger は後の 2 つが 0。
fn dependents(conn: &Connection) -> BTreeSet<(String, String, i64, i64)> {
    conn.prepare(
        "SELECT m.tbl_name, m.name,
                COALESCE(i.\"unique\", 0), COALESCE(i.partial, 0)
           FROM sqlite_master m
           LEFT JOIN pragma_index_list(m.tbl_name) i ON i.name = m.name
          WHERE m.type IN ('index','trigger') AND m.tbl_name IN
           ('post_effect_runs','post_effect_annotations',
            'post_effect_annotation_relations','scene_lens_data')",
    )
    .expect("dependents")
    .query_map([], |row| {
        Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
    })
    .expect("dependent rows")
    .collect::<rusqlite::Result<_>>()
    .expect("dependent values")
}

fn table_definitions(conn: &Connection) -> Vec<String> {
    conn.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name LIKE 'post_effect_%'
         ORDER BY name",
    )
    .expect("definitions")
    .query_map([], |row| row.get(0))
    .expect("definition rows")
    .collect::<rusqlite::Result<_>>()
    .expect("definition text")
}

fn assert_consistent(conn: &Connection, shape: &str) {
    conn.execute(
        "INSERT INTO post_effect_annotations_fts(post_effect_annotations_fts, rank)
         VALUES ('integrity-check', 1)",
        [],
    )
    .unwrap_or_else(|error| panic!("{shape}: annotation FTS integrity: {error}"));
    let violations: i64 = conn
        .query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| {
            row.get(0)
        })
        .expect("foreign_key_check");
    assert_eq!(violations, 0, "{shape}: foreign keys");
    let leftovers: i64 = conn
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE name LIKE '%__check_rebuild%'",
            [],
            |row| row.get(0),
        )
        .expect("leftover tables");
    assert_eq!(leftovers, 0, "{shape}: temporary rebuild table");
}

fn fts_hits(conn: &Connection, term: &str) -> Vec<i64> {
    conn.prepare(
        "SELECT rowid FROM post_effect_annotations_fts
         WHERE post_effect_annotations_fts MATCH ?1 ORDER BY rowid",
    )
    .expect("fts query")
    .query_map([term], |row| row.get(0))
    .expect("fts rows")
    .collect::<rusqlite::Result<_>>()
    .expect("fts rowids")
}

fn open_migrated(workspace: &Workspace, shape: &str) -> Database {
    match open_or_migrate_workspace_db(&workspace.0).expect("open workspace") {
        WorkspaceOpenDbOutcome::Migrated {
            opened, to_schema, ..
        } => {
            assert_eq!(to_schema, SCHEMA_VERSION, "{shape}");
            opened.database
        }
        other => panic!("{shape}: expected Migrated, got {other:?}"),
    }
}

#[test]
fn legacy_post_effect_workspaces_migrate_without_losing_rows() {
    let fresh = Workspace::empty();
    let reference = Database::new(&fresh.db()).expect("fresh database");
    reference.migrate().expect("fresh schema");
    let expected_dependents = reference
        .with_conn(|conn| Ok(dependents(conn)))
        .expect("fresh dependents");

    for (shape, compressed) in LEGACY_SHAPES {
        let workspace = Workspace::from_fixture(compressed);
        let before = snapshot(&Connection::open(workspace.db()).expect("legacy database"));
        let root_rowid = match &before[1].2["legacy-ann-root"]["rowid"] {
            Value::Integer(rowid) => *rowid,
            other => panic!("{shape}: rowid {other:?}"),
        };
        assert!(
            before.iter().all(|(_, _, rows)| !rows.is_empty()),
            "{shape}: every post_effect table has rows"
        );

        let database = open_migrated(&workspace, shape);
        database
            .with_conn(|conn| {
                for (table, columns, expected) in &before {
                    let mut actual = rows(conn, table, columns);
                    if *table == "post_effect_runs" {
                        // 開く時の回復が、途中で止まった実行を failed にする (移行の前からの動き)。
                        let run = actual.get_mut("legacy-run-running").expect("running run");
                        assert_eq!(run["status"], Value::Text("failed".into()), "{shape}");
                        for column in ["status", "error_message", "completed_at"] {
                            run.insert(
                                column.into(),
                                expected["legacy-run-running"][column].clone(),
                            );
                        }
                    }
                    assert_eq!(&actual, expected, "{shape}: {table}");
                }
                assert_eq!(
                    dependents(conn),
                    expected_dependents,
                    "{shape}: indexes and triggers"
                );
                let foreign_keys: i64 =
                    conn.query_row("PRAGMA foreign_keys", [], |row| row.get(0))?;
                assert_eq!(foreign_keys, 1, "{shape}");
                assert_consistent(conn, shape);
                assert_eq!(fts_hits(conn, "灯台守"), vec![root_rowid], "{shape}");

                // 同じ対象で実行中は 1 本まで (作り直した一意の部分 index)。
                let running = |id: &str| {
                    conn.execute(
                        "INSERT INTO post_effect_runs
                           (id, project_id, effect_type, scope_type, model,
                            prompt_version, status)
                         VALUES (?1,'legacy-p','typo_detection','project','m','v','running')",
                        [id],
                    )
                };
                running("running-1")?;
                let duplicate = running("running-2").unwrap_err();
                assert!(
                    duplicate.to_string().contains("UNIQUE"),
                    "{shape}: {duplicate}"
                );

                // 移行で広げた値と、作り直した表の trigger・外部キーが働く。
                conn.execute(
                    "INSERT INTO post_effect_runs
                       (id, project_id, effect_type, scope_type, model, prompt_version, status)
                     VALUES ('new-run','legacy-p','impact_review','project','m','v','completed')",
                    [],
                )?;
                conn.execute(
                    "INSERT INTO post_effect_annotations
                       (id, project_id, run_id, category, content)
                     VALUES ('new-ann','legacy-p','new-run','impact_review_anchor','追加した注釈')",
                    [],
                )?;
                conn.execute(
                    "UPDATE post_effect_annotations SET content = '書き換えた航海日誌の注釈'
                     WHERE id = 'legacy-ann-root'",
                    [],
                )?;
                assert_eq!(fts_hits(conn, "航海日誌"), vec![root_rowid], "{shape}");
                assert!(fts_hits(conn, "灯台守").is_empty(), "{shape}");
                conn.execute(
                    "DELETE FROM post_effect_annotations WHERE id = 'legacy-ann-root'",
                    [],
                )?;
                let cascaded: i64 = conn.query_row(
                    "SELECT (SELECT count(*) FROM post_effect_annotation_relations)
                          + (SELECT count(*) FROM post_effect_annotations
                             WHERE id = 'legacy-ann-reply')",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(cascaded, 0, "{shape}: children follow the rebuilt parent");
                assert_consistent(conn, shape);
                Ok(())
            })
            .expect("inspect migrated workspace");
    }
}

#[test]
fn migrated_legacy_workspace_is_not_rebuilt_again() {
    let workspace = Workspace::from_fixture(LEGACY_SHAPES[0].1);
    let definitions = |database: &Database| {
        database
            .with_conn(|conn| Ok(table_definitions(conn)))
            .expect("definitions")
    };
    let first = definitions(&open_migrated(&workspace, "v041"));

    match open_or_migrate_workspace_db(&workspace.0).expect("reopen workspace") {
        WorkspaceOpenDbOutcome::Ready { opened, .. } => {
            assert_eq!(definitions(&opened.database), first);
        }
        other => panic!("expected Ready on reopen, got {other:?}"),
    }
}

#[test]
fn failed_category_migration_leaves_the_legacy_workspace_as_it_was() {
    let workspace = Workspace::from_fixture(LEGACY_SHAPES[0].1);
    let legacy = |path: &Path| {
        let conn = Connection::open(path).expect("legacy database");
        (table_definitions(&conn), snapshot(&conn))
    };
    {
        let conn = Connection::open(workspace.db()).expect("legacy database");
        conn.execute_batch(
            "PRAGMA foreign_keys=OFF;
             INSERT INTO post_effect_annotations (id, project_id, run_id, category, content)
             VALUES ('orphan','legacy-p','missing-run','review','親の無い注釈');",
        )
        .expect("seed a dangling reference");
    }
    let before = legacy(&workspace.db());

    match open_or_migrate_workspace_db(&workspace.0).expect("open workspace") {
        WorkspaceOpenDbOutcome::SafeMode { reason, .. } => {
            assert!(reason.contains("foreign_key_check"), "{reason}");
        }
        other => panic!("expected SafeMode, got {other:?}"),
    }
    assert_eq!(legacy(&workspace.db()), before);
}
