use rusqlite::Connection;

use super::application_contributions::EFFECTIVE_TARGET_STATE_SQL;
use super::contribution_target_state::{pending_edits, CONSUMER_ID};
use super::cursor_reservation::get_cursor;

/// Relation IDs with a live, unchanged Codex extraction contribution.
pub fn codex_relation_extraction_record_ids(
    conn: &Connection,
    project_id: &str,
) -> anyhow::Result<Vec<String>> {
    let sql = format!(
        "WITH states AS (
            SELECT contribution.target_object_identity, contribution.baseline_sequence,
                   {EFFECTIVE_TARGET_STATE_SQL} AS effective_state
              FROM narrative_application_contributions contribution
              LEFT JOIN narrative_apply_commits apply_commit
                ON apply_commit.id = contribution.commit_id
             WHERE contribution.project_id = ?1
               AND contribution.target_object_identity LIKE 'codex-relation:%'
         ), eligible AS (
            SELECT target_object_identity,
                   MIN(COALESCE(baseline_sequence, -1)) AS baseline_sequence
              FROM states
             WHERE effective_state = 'unchanged'
             GROUP BY target_object_identity
            HAVING NOT EXISTS (
                SELECT 1 FROM states rejected
                 WHERE rejected.target_object_identity = states.target_object_identity
                   AND rejected.effective_state IN ('modified', 'missing')
            )
         )
         SELECT substr(target_object_identity, length('codex-relation:') + 1), baseline_sequence
           FROM eligible
          ORDER BY 1 ASC"
    );
    let mut statement = conn.prepare(&sql)?;
    let eligible = statement
        .query_map([project_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let acknowledged = get_cursor(conn, project_id, CONSUMER_ID)?
        .map(|cursor| cursor.acknowledged_through_sequence)
        .unwrap_or(0);
    let edits = pending_edits(conn, project_id, acknowledged)?;
    Ok(eligible
        .into_iter()
        .filter(|(id, baseline)| {
            let identity = format!("codex-relation:{id}");
            !edits.iter().any(|edit| {
                edit.target_object_identity == identity && edit.canonical_sequence > *baseline
            })
        })
        .map(|(id, _)| id)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::narrative_extraction::application_contributions::{
        record_contribution_in_tx, ContributionField, ContributionProvenance,
        ContributionTargetState,
    };
    use crate::narrative_extraction::contribution_target_state::project_out_of_band_edits_in_tx;
    use crate::narrative_extraction::task_leases::with_immediate_transaction;
    use crate::Database;

    fn seeded() -> Database {
        let db = crate::test_support::current_schema_memory().expect("schema");
        db.with_conn_mut(|conn| {
            conn.execute("INSERT INTO projects (id, title) VALUES ('p1', 'Test')", [])?;
            conn.execute(
                "INSERT INTO narrative_apply_commits (id, project_id, request_id, plan_digest, status, created_at)
                 VALUES ('c1', 'p1', 'r1', 'd1', 'applied', 'now')",
                [],
            )?;
            conn.execute_batch("PRAGMA foreign_keys=OFF;")?;
            conn.execute(
                "INSERT INTO codex_relations (id, project_id, from_codex_id, to_codex_id)
                 VALUES ('r1', 'p1', 'entry-a', 'entry-b')",
                [],
            )?;
            conn.execute_batch("PRAGMA foreign_keys=ON;")?;
            record_contribution_in_tx(
                conn,
                "p1",
                &ContributionProvenance {
                    application_id: "a1", commit_id: "c1", proposal_id: "pr1",
                    revision_id: "rv1", operation_id: None, baseline_sequence: Some(1),
                },
                &ContributionField {
                    target_object_identity: "codex-relation:r1", field_path: "/label",
                    target_state: ContributionTargetState::Unchanged, authority: None,
                },
                "now",
            )?;
            Ok(())
        }).expect("seed");
        db
    }

    fn read(db: &Database, project_id: &str) -> anyhow::Result<Vec<String>> {
        db.with_conn(|conn| codex_relation_extraction_record_ids(conn, project_id))
    }

    fn seed_edit(conn: &Connection, sequence: i64) {
        let uid = format!("uid-{sequence}");
        conn.execute(
            "INSERT INTO change_events (event_uid, project_id, domain, op_type, payload, session_id, sequence, timestamp, prev_hash, hash)
             VALUES (?1, 'p1', 'narrative', 'update', '{}', 'session', ?2, 0, '', ?1)",
            rusqlite::params![uid, sequence],
        ).unwrap();
        conn.execute(
            "INSERT INTO narrative_change_transactions
             (id, project_id, request_id, source_domain, source_change_event_uid, source_change_event_sequence,
              cause_kind, origin, commit_id, payload_digest, created_at)
             VALUES (?1, 'p1', ?1, 'test', ?2, ?3, 'forward', 'human', NULL, 'digest', 'now')",
            rusqlite::params![format!("tx-{sequence}"), uid, sequence],
        ).unwrap();
        conn.execute(
            "INSERT INTO narrative_change_events
             (id, project_id, transaction_id, canonical_change_event_uid, canonical_sequence, event_ordinal,
              object_key_json, change_kind, mutation_kind, changed_paths_json, occurred_at)
             VALUES (?1, 'p1', ?2, ?3, ?4, 0, '{\"kind\":\"codex-relation\",\"relationId\":\"r1\"}',
                     'content', 'update', '[\"/label\"]', 'now')",
            rusqlite::params![format!("ev-{sequence}"), format!("tx-{sequence}"), uid, sequence],
        ).unwrap();
    }

    #[test]
    fn returns_applied_relation_id() {
        assert_eq!(read(&seeded(), "p1").unwrap(), ["r1"]);
    }

    #[test]
    fn hand_edit_hides_record_before_projection() {
        let db = seeded();
        db.with_conn_mut(|conn| { seed_edit(conn, 2); Ok(()) }).unwrap();
        assert!(read(&db, "p1").unwrap().is_empty());
    }

    #[test]
    fn projected_hand_edit_hides_record() {
        let db = seeded();
        db.with_conn_mut(|conn| {
            seed_edit(conn, 2);
            with_immediate_transaction(conn, |conn| {
                project_out_of_band_edits_in_tx(conn, "p1")?;
                Ok(())
            })
        }).unwrap();
        assert!(read(&db, "p1").unwrap().is_empty());
    }

    #[test]
    fn undone_apply_is_not_recorded() {
        let db = seeded();
        db.with_conn_mut(|conn| {
            conn.execute("UPDATE narrative_apply_commits SET status = 'undone' WHERE id = 'c1'", [])?;
            Ok(())
        }).unwrap();
        assert!(read(&db, "p1").unwrap().is_empty());
    }

    #[test]
    fn later_apply_after_hand_edit_is_recorded() {
        let db = seeded();
        db.with_conn_mut(|conn| {
            seed_edit(conn, 2);
            conn.execute(
                "INSERT INTO narrative_apply_commits (id, project_id, request_id, plan_digest, status, created_at)
                 VALUES ('c2', 'p1', 'r2', 'd2', 'applied', 'later')", [],
            )?;
            record_contribution_in_tx(conn, "p1", &ContributionProvenance {
                application_id: "a2", commit_id: "c2", proposal_id: "pr2", revision_id: "rv2",
                operation_id: None, baseline_sequence: Some(3),
            }, &ContributionField {
                target_object_identity: "codex-relation:r1", field_path: "/label",
                target_state: ContributionTargetState::Unchanged, authority: None,
            }, "later")?;
            Ok(())
        }).unwrap();
        assert_eq!(read(&db, "p1").unwrap(), ["r1"]);
    }

    #[test]
    fn hand_made_and_other_project_relations_are_not_returned() {
        let db = seeded();
        db.with_conn_mut(|conn| {
            conn.execute_batch("PRAGMA foreign_keys=OFF;")?;
            conn.execute(
                "INSERT INTO codex_relations (id, project_id, from_codex_id, to_codex_id)
                 VALUES ('hand-made', 'p1', 'entry-a', 'entry-b')",
                [],
            )?;
            conn.execute_batch("PRAGMA foreign_keys=ON;")?;
            Ok(())
        }).unwrap();
        assert_eq!(read(&db, "p1").unwrap(), ["r1"]);
        assert!(read(&db, "other").unwrap().is_empty());
    }

    #[test]
    fn read_does_not_advance_cursor_or_target_state() {
        let db = seeded();
        assert_eq!(read(&db, "p1").unwrap(), ["r1"]);
        db.with_conn(|conn| {
            assert!(get_cursor(conn, "p1", CONSUMER_ID)?.is_none());
            let state: String = conn.query_row(
                "SELECT target_state FROM narrative_application_contributions WHERE project_id = 'p1'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(state, "unchanged");
            Ok(())
        }).unwrap();
    }

    #[test]
    fn broken_row_is_an_error() {
        let db = seeded();
        db.with_conn_mut(|conn| {
            conn.execute(
                "UPDATE narrative_application_contributions SET baseline_sequence = x'01' WHERE id = (SELECT id FROM narrative_application_contributions LIMIT 1)",
                [],
            )?;
            Ok(())
        }).unwrap();
        assert!(read(&db, "p1").is_err());

        let db = seeded();
        db.with_conn_mut(|conn| {
            seed_edit(conn, 2);
            conn.execute_batch("PRAGMA ignore_check_constraints=ON;")?;
            conn.execute("UPDATE narrative_change_events SET changed_paths_json = '{' WHERE canonical_sequence = 2", [])?;
            conn.execute_batch("PRAGMA ignore_check_constraints=OFF;")?;
            Ok(())
        }).unwrap();
        assert!(read(&db, "p1").is_err());
    }
}
