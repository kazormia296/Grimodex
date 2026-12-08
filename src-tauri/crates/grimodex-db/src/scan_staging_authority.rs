//! A scan import writes into its own unpublished project while another project
//! stays open on screen. The renderer drops its current-project check only for
//! writes that ask Native to verify this inside the write transaction.

use rusqlite::{params, Connection, OptionalExtension};

/// Refuse unless every row the write names belongs to `project_id` and that
/// project is still an unpublished scan import. An empty or absent id names no row.
pub(crate) fn require_scan_staging(
    conn: &Connection,
    project_id: &str,
    rows: &[(&'static str, Option<&str>)],
) -> anyhow::Result<()> {
    for (table, id) in rows {
        let Some(id) = id.filter(|id| !id.is_empty()) else {
            continue;
        };
        let owner: Option<String> = conn
            .query_row(
                &format!("SELECT project_id FROM {table} WHERE id = ?1"),
                params![id],
                |row| row.get(0),
            )
            .optional()?;
        anyhow::ensure!(
            owner.as_deref() == Some(project_id),
            "SCAN_STAGING_REQUIRED: a referenced row is outside the scan import project"
        );
    }
    let state: Option<String> = conn
        .query_row(
            "SELECT value FROM project_settings
              WHERE project_id = ?1 AND key = 'scan.import.state'",
            params![project_id],
            |row| row.get(0),
        )
        .optional()?;
    anyhow::ensure!(
        state.as_deref() == Some("staging"),
        "SCAN_STAGING_REQUIRED: the project is not an unpublished scan import"
    );
    Ok(())
}
