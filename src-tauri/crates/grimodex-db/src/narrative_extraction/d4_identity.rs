#![cfg_attr(not(test), allow(dead_code))] // R06 などの Rust の呼び手を追加するときに外す。

use grimodex_core::narrative_object_identity::ObjectIdentityKind;
use rusqlite::Connection;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum D4RootKind {
    PlotThread,
    Foreshadow,
}

impl D4RootKind {
    pub(crate) fn identity_kind(self) -> ObjectIdentityKind {
        match self {
            Self::PlotThread => ObjectIdentityKind::PlotThread,
            Self::Foreshadow => ObjectIdentityKind::Foreshadow,
        }
    }

    /// 照会する表と列。同一性の宣言（policies の sourceColumn は `表.列`）と一致させる。
    fn lookup_target(self) -> (&'static str, &'static str) {
        match self {
            Self::PlotThread => ("plot_threads", "id"),
            Self::Foreshadow => ("foreshadows", "id"),
        }
    }
}

pub(crate) fn ensure_d4_root(
    conn: &Connection,
    project_id: &str,
    kind: D4RootKind,
    root_id: &str,
) -> anyhow::Result<String> {
    let (table, column) = kind.lookup_target();
    let sql =
        format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE {column} = ?1 AND project_id = ?2)");
    let found =
        !root_id.is_empty() && conn.query_row(&sql, [root_id, project_id], |row| row.get(0))?;
    anyhow::ensure!(found, "NEX_D4_ROOT_NOT_FOUND");
    Ok(kind.identity_kind().key(root_id))
}

#[cfg(test)]
mod tests {
    use super::D4RootKind::{Foreshadow, PlotThread};
    use super::{ensure_d4_root, D4RootKind};
    use rusqlite::Connection;
    use serde_json::Value;

    fn with_roots(check: impl FnOnce(&Connection) -> anyhow::Result<()>) -> anyhow::Result<()> {
        crate::test_support::current_schema_memory()?.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id) VALUES ('p1'), ('p2');
                 INSERT INTO plot_threads (id, project_id) VALUES
                    ('t1', 'p1'), ('shared', 'p1'), ('', 'p1');
                 INSERT INTO foreshadows (id, project_id, title, created_at, updated_at) VALUES
                    ('f1', 'p1', 'F', 0, 0), ('shared', 'p1', 'S', 0, 0), ('', 'p1', 'E', 0, 0);",
            )?;
            check(conn)
        })
    }

    fn assert_not_found(conn: &Connection, project: &str, kind: D4RootKind, id: &str) {
        let error = ensure_d4_root(conn, project, kind, id).expect_err("root must be rejected");
        assert_eq!(error.to_string(), "NEX_D4_ROOT_NOT_FOUND");
    }

    #[test]
    fn returns_comparison_keys() -> anyhow::Result<()> {
        with_roots(|conn| {
            assert_eq!(
                ensure_d4_root(conn, "p1", PlotThread, "t1")?,
                "plot-thread:t1"
            );
            assert_eq!(
                ensure_d4_root(conn, "p1", Foreshadow, "f1")?,
                "foreshadow:f1"
            );
            Ok(())
        })
    }

    #[test]
    fn hides_roots_in_another_project() -> anyhow::Result<()> {
        with_roots(|conn| {
            assert_not_found(conn, "p2", PlotThread, "t1");
            assert_not_found(conn, "p2", Foreshadow, "f1");
            Ok(())
        })
    }

    #[test]
    fn rejects_missing_and_deleted_roots() -> anyhow::Result<()> {
        with_roots(|conn| {
            conn.execute_batch("DELETE FROM plot_threads; DELETE FROM foreshadows;")?;
            for (kind, id) in [(PlotThread, "t1"), (Foreshadow, "f1")] {
                assert_not_found(conn, "p1", kind, "missing");
                assert_not_found(conn, "p1", kind, id);
            }
            Ok(())
        })
    }

    #[test]
    fn rejects_ids_of_the_other_kind() -> anyhow::Result<()> {
        with_roots(|conn| {
            assert_not_found(conn, "p1", Foreshadow, "t1");
            assert_not_found(conn, "p1", PlotThread, "f1");
            Ok(())
        })
    }

    #[test]
    fn shared_id_is_checked_per_kind() -> anyhow::Result<()> {
        with_roots(|conn| {
            let key = |kind| ensure_d4_root(conn, "p1", kind, "shared");
            assert_eq!(key(PlotThread)?, "plot-thread:shared");
            assert_eq!(key(Foreshadow)?, "foreshadow:shared");
            conn.execute("DELETE FROM plot_threads WHERE id = 'shared'", [])?;
            assert_not_found(conn, "p1", PlotThread, "shared");
            assert_eq!(key(Foreshadow)?, "foreshadow:shared");
            Ok(())
        })
    }

    #[test]
    fn rejects_empty_ids_and_matches_nonempty_ids_literally() -> anyhow::Result<()> {
        with_roots(|conn| {
            for kind in [PlotThread, Foreshadow] {
                assert_not_found(conn, "p1", kind, "");
            }
            assert_not_found(conn, "p1", PlotThread, "plot-thread:t1");
            assert_not_found(conn, "p1", Foreshadow, "foreshadow:f1");
            assert_not_found(conn, "p1", PlotThread, " t1 ");
            conn.execute(
                "INSERT INTO plot_threads (id, project_id) VALUES (' t1 ', 'p1')",
                [],
            )?;
            assert_eq!(
                ensure_d4_root(conn, "p1", PlotThread, " t1 ")?,
                "plot-thread: t1 "
            );
            Ok(())
        })
    }

    #[test]
    fn propagates_sql_errors() -> anyhow::Result<()> {
        with_roots(|conn| {
            for (kind, sql) in [
                (PlotThread, "DROP TABLE plot_threads"),
                (Foreshadow, "DROP TABLE foreshadows"),
            ] {
                conn.execute(sql, [])?;
                let error = ensure_d4_root(conn, "p1", kind, "shared").expect_err("missing table");
                assert!(error.is::<rusqlite::Error>());
                assert!(!error.to_string().contains("NEX_D4_ROOT_NOT_FOUND"));
            }
            Ok(())
        })
    }

    #[test]
    fn lookups_do_not_write() -> anyhow::Result<()> {
        with_roots(|conn| {
            // フィクスチャを作った後は読み取り専用にし、照会の中で書込みが起きれば失敗させる。
            conn.execute_batch("PRAGMA query_only = ON")?;
            let error = conn
                .execute("INSERT INTO projects (id) VALUES ('probe')", [])
                .expect_err("query_only must reject writes");
            assert_eq!(
                error.sqlite_error_code(),
                Some(rusqlite::ErrorCode::ReadOnly)
            );
            let changes =
                || conn.query_row("SELECT total_changes()", [], |row| row.get::<_, i64>(0));
            let before = changes()?;
            for kind in [PlotThread, Foreshadow] {
                ensure_d4_root(conn, "p1", kind, "shared")?;
                assert_eq!(changes()?, before);
                assert_not_found(conn, "p1", kind, "missing");
                assert_eq!(changes()?, before);
            }
            Ok(())
        })
    }

    #[test]
    fn lookup_targets_match_identity_declarations() {
        // 同一性の宣言の sourceColumn が、この照会が実際に読む表と列と一致することを見る。
        let declarations: Value = serde_json::from_str(include_str!(
            "../../../../../policies/narrative/narrative-object-identity-declarations.json"
        ))
        .expect("declarations JSON");
        let objects: Vec<&Value> = declarations["entries"]
            .as_array()
            .expect("declaration entries")
            .iter()
            .flat_map(|entry| entry["objects"].as_array().expect("objects"))
            .collect();
        for kind in [PlotThread, Foreshadow] {
            let material = kind.identity_kind().material_kind();
            let declared: Vec<&str> = objects
                .iter()
                .filter(|object| object["materialKind"] == material)
                .map(|object| object["sourceColumn"].as_str().expect("sourceColumn"))
                .collect();
            let (table, column) = kind.lookup_target();
            let expected = format!("{table}.{column}");
            assert_eq!(declared, [expected.as_str()], "{material}");
        }
    }
}
