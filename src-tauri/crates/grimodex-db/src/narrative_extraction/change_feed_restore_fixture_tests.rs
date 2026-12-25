//! Test-only fixtures for the restore marker that a project snapshot restore
//! leaves in the Change Feed. The product check `has_restore_record` stays in
//! `change_feed.rs`; these helpers only seed and count the marker rows for the
//! author-declaration tests. `change_feed.rs` declares this file as a
//! `#[cfg(test)]` module.

use rusqlite::{params, Connection};

pub(crate) fn restore_marker_count(conn: &Connection, project: &str) -> rusqlite::Result<i64> {
    conn.query_row(
        "SELECT COUNT(*) FROM narrative_change_transactions t JOIN narrative_change_events m
         ON m.project_id=t.project_id AND m.transaction_id=t.id
         AND m.canonical_sequence=t.source_change_event_sequence
         WHERE t.project_id=?1 AND t.origin='restore' AND t.source_domain='project.snapshot.restore'
         AND json_extract(m.object_key_json,'$.kind')='project'
         AND json_extract(m.structural_impact_json,'$.event')='project-restored'",
        [project],
        |row| row.get(0),
    )
}

pub(crate) fn insert_restore_fixture(
    conn: &Connection,
    project: &str,
    sequence: Option<i64>,
    created_at: &str,
) -> anyhow::Result<()> {
    conn.execute(
        "INSERT INTO change_events(event_uid,project_id,domain,op_type,payload,session_id,sequence,timestamp,prev_hash,hash)
         VALUES('source',?1,'project.snapshot.restore','restore','{}','test',1,1,'','hash')",
        [project],
    )?;
    conn.execute(
        "INSERT INTO narrative_change_transactions(id,project_id,request_id,source_domain,
         source_change_event_uid,source_change_event_sequence,cause_kind,origin,payload_digest,created_at)
         VALUES('tx',?1,'request','project.snapshot.restore','source',1,'forward','restore','digest',?2)",
        [project, created_at],
    )?;
    if let Some(sequence) = sequence {
        conn.execute(
            "INSERT INTO narrative_change_events(id,project_id,transaction_id,canonical_change_event_uid,
             canonical_sequence,event_ordinal,object_key_json,change_kind,mutation_kind,changed_paths_json,structural_impact_json,occurred_at)
             VALUES('marker',?1,'tx','source',?2,0,json_object('kind','project'),'metadata','restore','[]',
             json_object('event','project-restored'),?3)",
            params![project, sequence, created_at],
        )?;
    }
    Ok(())
}
