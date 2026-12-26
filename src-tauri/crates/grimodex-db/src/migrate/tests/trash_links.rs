use super::*;
use grimodex_core::workspace_schema::{
    has_trash_link_storage, has_v58_checkpoint_invariants,
    is_previous_workspace_schema_write_compatible, TRASH_LINK_TABLES,
};

/// 直前の版の DB はゴミ箱の表を持たず、ほかの構造はそろっている。
#[test]
fn previous_version_db_gains_trash_tables_by_differential_upgrade() -> anyhow::Result<()> {
    for migrate in [Database::migrate, Database::migrate_for_restore_preflight] {
        let db = crate::test_support::fresh_migrated_memory()?;
        let previous = grimodex_core::PREVIOUS_COMPATIBLE_SCHEMA_VERSION;
        let before = db.with_conn(|conn| {
            for (table, _) in TRASH_LINK_TABLES {
                conn.execute_batch(&format!("DROP TABLE {table}"))?;
            }
            conn.execute_batch(
                "INSERT INTO projects(id) VALUES ('p');
                 INSERT INTO events(id, project_id, title, ordinal, date_origin)
                     VALUES ('evt','p','before','a0','app-provisional');
                 INSERT INTO narrative_author_orders
                     (order_id,project_id,before_kind,before_id,after_kind,after_id,semantic_key,created_at)
                     VALUES ('o','p','scene','s','event','evt','key','now');
                 DROP INDEX idx_tree_story_time;",
            )?;
            conn.pragma_update(None, "user_version", previous)?;
            assert!(!is_previous_workspace_schema_write_compatible(conn)?);
            assert!(!has_current_schema_checkpoint_invariants(conn)?);
            assert!(has_v58_checkpoint_invariants(conn)?);
            table_digests(conn, false)
        })?;
        migrate(&db)?;
        db.with_conn(|conn| {
            assert_eq!(
                conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i32>(0))?,
                grimodex_core::SCHEMA_VERSION
            );
            assert!(has_trash_link_storage(conn)?);
            assert!(has_current_schema_checkpoint_invariants(conn)?);
            let mut after = table_digests(conn, false)?;
            for (table, _) in TRASH_LINK_TABLES {
                assert!(after.remove(table).is_some(), "{table}");
            }
            assert_eq!(before, after);
            for sql in [
                "SELECT 1 FROM events WHERE id='evt' AND date_origin='app-provisional'",
                "SELECT 1 FROM narrative_author_orders WHERE order_id='o'",
            ] {
                assert!(conn.prepare(sql)?.exists([])?, "{sql}");
            }
            // checkpoint の対象外の索引は全移行だけが作る。
            assert!(!conn
                .prepare("SELECT 1 FROM sqlite_master WHERE name='idx_tree_story_time'")?
                .exists([])?);
            Ok(())
        })?;
        // 開き直しても行は変わらない。
        let upgraded = db.with_conn(|conn| table_digests(conn, false))?;
        migrate(&db)?;
        assert_eq!(db.with_conn(|conn| table_digests(conn, false))?, upgraded);
    }
    Ok(())
}
