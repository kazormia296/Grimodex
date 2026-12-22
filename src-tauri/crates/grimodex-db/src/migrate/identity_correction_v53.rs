use anyhow::{ensure, Context};
use grimodex_core::workspace_schema::{
    has_identity_correction_application_rule_fk, has_v53_identity_correction_rule_checks,
    IDENTITY_CORRECTION_RULES_V53_DDL,
};
use rusqlite::{Connection, Transaction, TransactionBehavior};

const RULES: &str = "identity_correction_rule_revisions";
const APPLICATIONS: &str = "identity_correction_applications";

pub(super) fn migrate(conn: &Connection) -> anyhow::Result<()> {
    if !table_exists(conn, RULES)? || has_v53_identity_correction_rule_checks(conn)? {
        return Ok(());
    }
    ensure!(conn.is_autocommit(), "v53 rule rebuild requires autocommit");
    let foreign_keys: bool = conn.pragma_query_value(None, "foreign_keys", |row| row.get(0))?;
    // DROP TABLE with enforcement enabled cascades into application history.
    conn.pragma_update(None, "foreign_keys", false)?;
    let result = (|| {
        let enabled: bool = conn.pragma_query_value(None, "foreign_keys", |row| row.get(0))?;
        ensure!(!enabled, "v53 rule rebuild requires foreign_keys=OFF");
        let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
        if table_exists(&tx, RULES)? && !has_v53_identity_correction_rule_checks(&tx)? {
            rebuild(&tx)?;
        }
        tx.commit()?;
        Ok(())
    })();
    conn.pragma_update(None, "foreign_keys", foreign_keys)
        .context("restore foreign_keys after v53 rule rebuild")?;
    result
}

fn rebuild(conn: &Connection) -> anyhow::Result<()> {
    let rule_count = row_count(conn, RULES)?;
    let has_applications = table_exists(conn, APPLICATIONS)?;
    let application_count = if has_applications {
        row_count(conn, APPLICATIONS)?
    } else {
        0
    };
    let dependents = super::table_rebuild_dependents(conn, RULES)?;
    conn.execute_batch(&IDENTITY_CORRECTION_RULES_V53_DDL.replacen(
        "CREATE TABLE IF NOT EXISTS identity_correction_rule_revisions",
        "CREATE TABLE identity_correction_rule_revisions_v53",
        1,
    ))?;
    conn.execute(
        "INSERT INTO identity_correction_rule_revisions_v53
            (rowid, id, project_id, rule_id, revision_no, supersedes_revision_id, state,
             kind, scope_kind, scope_scene_id, surface_text, entry_id, other_entry_id,
             canonical_name, keep_previous_as_alias, reason, provenance_kind,
             provenance_ref, actor_id, created_at, request_id)
         SELECT rowid, id, project_id, rule_id, revision_no, supersedes_revision_id, state,
                kind, scope_kind, scope_scene_id, surface_text, entry_id, other_entry_id,
                canonical_name, keep_previous_as_alias, reason, provenance_kind,
                provenance_ref, actor_id, created_at, request_id
           FROM identity_correction_rule_revisions",
        [],
    )?;
    let different: bool = conn.query_row(
        "SELECT EXISTS(
            SELECT rowid, * FROM identity_correction_rule_revisions
            EXCEPT SELECT rowid, * FROM identity_correction_rule_revisions_v53
         )",
        [],
        |row| row.get(0),
    )?;
    ensure!(!different, "v53 rule rebuild changed rule data or rowids");

    let legacy_alter_table: bool =
        conn.pragma_query_value(None, "legacy_alter_table", |row| row.get(0))?;
    // Skip schema validation while views and other tables' triggers reference the dropped table.
    conn.pragma_update(None, "legacy_alter_table", true)?;
    // Keep the original name until DROP so SQLite leaves child REFERENCES intact.
    let result = conn.execute_batch(
        "DROP TABLE identity_correction_rule_revisions;
         ALTER TABLE identity_correction_rule_revisions_v53
         RENAME TO identity_correction_rule_revisions;",
    );
    conn.pragma_update(None, "legacy_alter_table", legacy_alter_table)
        .context("restore legacy_alter_table after v53 rule rename")?;
    result?;
    for sql in &dependents {
        conn.execute_batch(sql)?;
    }
    ensure!(
        super::table_rebuild_dependents(conn, RULES)? == dependents,
        "v53 rule rebuild changed indexes or triggers"
    );
    ensure!(
        row_count(conn, RULES)? == rule_count && has_v53_identity_correction_rule_checks(conn)?,
        "v53 rule rebuild did not preserve rule count and install the expected definition"
    );
    check_foreign_keys(conn, RULES)?;
    if has_applications {
        ensure!(
            row_count(conn, APPLICATIONS)? == application_count
                && has_identity_correction_application_rule_fk(conn)?,
            "v53 rule rebuild changed application history or its rule reference"
        );
        check_foreign_keys(conn, APPLICATIONS)?;
    }
    Ok(())
}

fn table_exists(conn: &Connection, table: &str) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        [table],
        |row| row.get(0),
    )
}

fn row_count(conn: &Connection, table: &str) -> rusqlite::Result<i64> {
    conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
        row.get(0)
    })
}

fn check_foreign_keys(conn: &Connection, table: &str) -> anyhow::Result<()> {
    let mut check = conn.prepare(&format!("PRAGMA foreign_key_check('{table}')"))?;
    ensure!(
        !check.exists([])?,
        "v53 rule rebuild: foreign_key_check reported a violation in {table}"
    );
    Ok(())
}
