use grimodex_db::domain_writes::{project_patch, ProjectPatchPayload};
use grimodex_db::narrative_extraction::change_feed::NarrativeChangeOrigin;
use grimodex_db::Database;
use serde_json::json;
use std::path::Path;

#[test]
fn project_patch_accepts_an_empty_title_but_not_null() -> anyhow::Result<()> {
    let db = Database::new(Path::new(":memory:"))?;
    db.migrate()?;
    for (i, title) in [Some("Sample"), Some(""), None].into_iter().enumerate() {
        let (project_id, base_updated_at): (String, String) = db.with_conn(|conn| {
            Ok(
                conn.query_row("SELECT id, updated_at FROM projects LIMIT 1", [], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })?,
            )
        })?;
        let result = project_patch(
            &db,
            ProjectPatchPayload {
                project_id,
                request_id: format!("request-{i}"),
                event_uid: format!("event-{i}"),
                session_id: "session".into(),
                origin: NarrativeChangeOrigin::Human,
                original_transaction_id: None,
                undo_journal_id: None,
                base_updated_at,
                updated_at: format!("2099-01-01T00:00:0{i}.000Z"),
                patch: serde_json::Map::from_iter([("title".into(), json!(title))]),
            },
        );
        if let Some(title) = title {
            let response = result.unwrap_or_else(|e| panic!("title={title:?}: {e}"));
            assert_eq!(response["title"], title);
        } else {
            result.expect_err("a null title must be rejected");
        }
    }
    db.with_conn(|conn| {
        let stored: String =
            conn.query_row("SELECT title FROM projects LIMIT 1", [], |row| row.get(0))?;
        assert_eq!(stored, "");
        Ok(())
    })
}
