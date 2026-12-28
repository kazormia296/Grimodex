use anyhow::Result;
use rusqlite::Connection;
use serde_json::{json, Value};

use super::{project_delete, ProjectDeletePayload};
use crate::narrative_extraction::{
    maintenance_runtime::{
        run_system_work_cycle, MaintenanceCycleRequest, MaintenanceCycleStatus, RecoveryMode,
    },
    narrative_extraction_apply_commit, narrative_extraction_prepare_commit,
    nir1_chronicle_index::{
        publish_chronicle_index_build, read_chronicle_query_status,
        reconcile_chronicle_index_runtime, test_support::Fixture,
        validate_chronicle_query_status_snapshot, NirIndexPublishRead, NirQueryStatusRead,
    },
    run_incremental_freshness_cycle, ApplyCommitPayload, CommitApplicationRef, CommitOperation,
    IncrementalFreshnessCycleOutcome, PrepareCommitPayload,
};
use crate::narrative_runtime_policy::{
    load_narrative_runtime_policy_from_db, set_narrative_runtime_policy,
    SetNarrativeRuntimePolicyInput,
};
use crate::Database;

mod chronicle_apply_revisions {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/support/chronicle_apply_revisions.rs"
    ));
}

fn delete(db: &Database, project: &str) -> Result<()> {
    project_delete(
        db,
        ProjectDeletePayload {
            project_id: project.into(),
        },
    )
}

fn delete_trigger_sql(db: &Database) -> Result<String> {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT sql FROM sqlite_master
              WHERE type = 'trigger' AND name = 'narrative_application_immutable_delete'",
            [],
            |row| row.get(0),
        )?)
    })
}

fn assert_general_delete_rejected(db: &Database, application: &str) -> Result<()> {
    db.with_conn(|conn| {
        let error = conn
            .execute(
                "DELETE FROM narrative_proposal_applications WHERE id = ?1",
                [application],
            )
            .expect_err("general SQL must preserve immutable Applications");
        assert!(error.to_string().contains("NEX_IMMUTABLE_APPLICATION"));
        Ok(())
    })
}

/// `target` must be unique per test: destructive permits are process-wide, keyed by project id.
fn seed_delete_fixture(target: &str) -> Result<Database> {
    let db = crate::test_support::current_schema_memory()?;
    seed_delete_rows(&db, target)?;
    Ok(db)
}

fn seed_delete_rows(db: &Database, target: &str) -> Result<()> {
    db.with_conn(|conn| {
        conn.execute_batch(
            &"INSERT INTO projects (id, title, created_at, updated_at)
               VALUES ('remove', 'Remove', 'now', 'now'), ('keep', 'Keep', 'now', 'now');
             INSERT INTO narrative_semantic_epochs (id, project_id, epoch_number, reason, created_at)
               SELECT id || '-epoch', id, 0, 'initial', 'now'
                 FROM projects WHERE id IN ('remove', 'keep');
             INSERT INTO narrative_extraction_runs
               (id, project_id, surface_path_id, scope_json, spec_json, spec_digest, status, created_at,
                semantic_epoch_id)
               SELECT id || '-run', id, 'test', '{}', '{}', 'digest', 'completed', 'now', id || '-epoch'
                 FROM projects WHERE id IN ('remove', 'keep');
             INSERT INTO narrative_extraction_tasks
               (id, run_id, task_kind, status, input_json, created_at)
               SELECT project_id || '-task', id, 'chronicle.resolve-participants@1', 'completed', '{}', 'now'
                 FROM narrative_extraction_runs;
             INSERT INTO narrative_extraction_attempts
               (id, task_id, attempt_number, status, started_at)
               SELECT id || '-attempt', id, 1, 'completed', 'now' FROM narrative_extraction_tasks;
             INSERT INTO narrative_extraction_artifacts
               (id, run_id, task_id, attempt_id, artifact_kind, payload_json, created_at)
               SELECT id || '-record', run_id, id, id || '-attempt', 'codex.context-record@1',
                      json_object('taskId', id, 'calls', json_array()), 'now'
                 FROM narrative_extraction_tasks;
             INSERT INTO narrative_author_orders
               (order_id, project_id, before_kind, before_id, after_kind, after_id, semantic_key, created_at)
               SELECT id || '-order', id, 'scene', 's', 'event', 'e', 'same-key', 'now'
                 FROM projects WHERE id IN ('remove', 'keep');
             INSERT INTO narrative_codex_context_texts
               (project_id, run_id, task_id, call_ordinal, item_ordinal, field_name, extraction_kind,
                text_kind, codex_entry_id, field_text, field_digest, created_at)
               SELECT project_id, id, project_id || '-task', 0, 0, 'name', 'chronicle',
                      'codex-setting', 'entry', project_id, 'digest', 'now'
                 FROM narrative_extraction_runs;
             INSERT INTO narrative_codex_context_clear_marks
               (project_id, scope_kind, scope_id, clear_seq, cleared_at)
               SELECT project_id, 'entry', 'other', 1, 'now' FROM narrative_extraction_runs;
             CREATE TRIGGER require_context_cleanup BEFORE DELETE ON narrative_extraction_tasks
               WHEN EXISTS (SELECT 1 FROM narrative_codex_context_texts WHERE task_id = OLD.id)
                 OR EXISTS (SELECT 1 FROM narrative_codex_context_clear_marks WHERE project_id =
                    (SELECT project_id FROM narrative_extraction_runs WHERE id = OLD.run_id))
               BEGIN SELECT RAISE(ABORT, 'context must be cleared before task deletion'); END;
             INSERT INTO narrative_change_cursors
               (project_id, consumer_id, acknowledged_through_sequence, updated_at,
                semantic_epoch_id, reserved_through_sequence, active_run_id)
               SELECT project_id, 'test', 0, 'now', semantic_epoch_id, 1, id
                 FROM narrative_extraction_runs;
             INSERT INTO narrative_proposal_sets
               (id, run_id, project_id, set_kind, created_at, updated_at)
               SELECT project_id || '-set', id, project_id, 'test', 'now', 'now'
                 FROM narrative_extraction_runs;
             INSERT INTO narrative_proposals
               (id, proposal_set_id, proposal_key, kind, payload_json, current_revision_id, created_at, updated_at)
               SELECT project_id || '-proposal', id, 'key', 'test', '{}', project_id || '-rev', 'now', 'now'
                 FROM narrative_proposal_sets;
             INSERT INTO narrative_proposal_revisions
               (id, proposal_id, revision_number, payload_json, created_at, created_by)
               SELECT current_revision_id, id, 1, '{}', 'now', 'test' FROM narrative_proposals;
             INSERT INTO narrative_proposal_decisions
               (id, proposal_id, revision_id, decision, created_at, created_by)
               SELECT id || '-decision', id, current_revision_id, 'approved', 'now', 'test'
                 FROM narrative_proposals;
             INSERT INTO narrative_revision_source_basis
               (revision_id, ordinal, source_kind, source_key, revision_token)
               SELECT id, 0, 'snapshot-document', 'source', 'token' FROM narrative_proposal_revisions;
             INSERT INTO narrative_apply_commits
               (id, project_id, run_id, proposal_set_id, request_id, plan_digest, status, created_at)
               SELECT project_id || '-commit', project_id, run_id, id, project_id || '-request',
                      'digest', 'applied', 'now' FROM narrative_proposal_sets;
             INSERT INTO narrative_apply_operations
               (id, commit_id, operation_index, operation_kind, status, created_at)
               SELECT project_id || '-op', id, 0, 'test', 'applied', 'now' FROM narrative_apply_commits;
             INSERT INTO narrative_proposal_applications
               (id, commit_id, proposal_id, revision_id, applied_entity_kind, applied_entity_id, created_at)
               SELECT s.project_id || '-application', c.id, p.id, p.current_revision_id, 'event', 'event', 'now'
                 FROM narrative_apply_commits c
                 JOIN narrative_proposal_sets s ON s.id = c.proposal_set_id
                 JOIN narrative_proposals p ON p.proposal_set_id = s.id;
             INSERT INTO narrative_proposal_applications
               (id, commit_id, proposal_id, revision_id, applied_entity_kind, applied_entity_id, created_at,
                application_kind, compensates_application_id)
               SELECT id || '-compensation', commit_id, proposal_id, revision_id, 'event', 'event', 'now',
                      'compensation', id FROM narrative_proposal_applications;
             INSERT INTO narrative_apply_operations
               (id, commit_id, operation_index, operation_kind, status, created_at)
               VALUES ('remove-orphan-op', 'missing-commit', 0, 'test', 'applied', 'now');
             INSERT INTO narrative_proposal_applications
               (id, commit_id, proposal_id, revision_id, applied_entity_kind, applied_entity_id, created_at)
               VALUES ('remove-orphan', 'missing-commit', 'remove-proposal', 'remove-rev', 'event', 'event', 'now');
             INSERT INTO narrative_projection_freshness (application_id, status, updated_at)
               SELECT id, 'fresh', 'now' FROM narrative_proposal_applications;
             INSERT INTO narrative_projection_dependencies
               (application_id, source_kind, source_key, observed_revision_token, propagation)
               SELECT id, 'snapshot-document', 'source', 'token', 'freshness-only'
                 FROM narrative_proposal_applications;
             INSERT INTO narrative_application_contributions
               (id, project_id, application_id, commit_id, proposal_id, revision_id,
                target_object_identity, field_path, target_state, created_at)
               SELECT a.id || '-contribution', s.project_id, a.id, a.commit_id, a.proposal_id, a.revision_id,
                      'event', '/title', 'unchanged', 'now'
                 FROM narrative_proposal_applications a
                 JOIN narrative_proposals p ON p.id = a.proposal_id
                 JOIN narrative_proposal_sets s ON s.id = p.proposal_set_id;
             INSERT INTO ai_audit_events
               (scope_id, project_id, sequence, event_id, execution_id, operation_id,
                path_id, event_type, timestamp, recorded_at, payload, payload_sha256, prev_hash, hash)
               VALUES ('project:remove', 'remove', 1, 'audit', 'execution', 'operation',
                       'chat.direct', 'execution.started', 1, 1, '{}', 'payload-hash', 'prev-hash', 'hash');"
                .replace("remove", target),
        )?;
        Ok(())
    })
}

fn fixture_rows(db: &Database, prefix: &str) -> Result<Vec<Vec<serde_json::Map<String, Value>>>> {
    let mut snapshot = Vec::new();
    for (table, column) in [
        ("projects", "id"),
        ("narrative_semantic_epochs", "project_id"),
        ("narrative_extraction_runs", "id"),
        ("narrative_extraction_tasks", "id"),
        ("narrative_extraction_attempts", "id"),
        ("narrative_extraction_artifacts", "id"),
        ("narrative_author_orders", "project_id"),
        ("narrative_codex_context_texts", "project_id"),
        ("narrative_codex_context_clear_marks", "project_id"),
        ("narrative_change_cursors", "project_id"),
        ("narrative_proposal_sets", "id"),
        ("narrative_proposals", "id"),
        ("narrative_proposal_applications", "id"),
        ("narrative_projection_freshness", "application_id"),
        ("narrative_projection_dependencies", "application_id"),
        ("narrative_application_contributions", "id"),
        ("narrative_apply_commits", "id"),
        ("narrative_apply_operations", "id"),
        ("narrative_proposal_revisions", "id"),
        ("narrative_proposal_decisions", "id"),
        ("narrative_revision_source_basis", "revision_id"),
    ] {
        snapshot.push(db.execute(
            &format!("SELECT * FROM {table} WHERE {column} LIKE ?1 ORDER BY {column}"),
            &[Value::from(format!("{prefix}%"))],
            "all",
        )?);
    }
    Ok(snapshot)
}

#[test]
fn srd_z_project_delete_removes_only_the_target_and_preserves_trigger_sql() -> Result<()> {
    for single_line in [false, true] {
        let db = seed_delete_fixture("zdel-target")?;
        if single_line {
            let sql = delete_trigger_sql(&db)?
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            db.with_conn(|conn| {
                conn.execute_batch("DROP TRIGGER narrative_application_immutable_delete")?;
                conn.execute_batch(&sql)?;
                Ok(())
            })?;
        }
        let trigger = delete_trigger_sql(&db)?;
        assert_ne!(trigger.contains('\n'), single_line);
        let retained = fixture_rows(&db, "keep")?;
        assert!(retained.iter().all(|rows| !rows.is_empty()));
        let removed = fixture_rows(&db, "zdel-target")?;
        assert!(removed.iter().all(|rows| !rows.is_empty()));
        let audit = db.execute("SELECT * FROM ai_audit_events", &[], "all")?;
        assert_eq!(audit.len(), 1);
        assert_general_delete_rejected(&db, "zdel-target-application")?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TEMP TRIGGER require_order_cleanup BEFORE DELETE ON main.projects
                 WHEN EXISTS (SELECT 1 FROM narrative_author_orders WHERE project_id = OLD.id)
                 BEGIN SELECT RAISE(ABORT, 'orders must be cleared before project deletion'); END;",
            )?;
            Ok(())
        })?;

        delete(&db, "zdel-target")?;

        assert!(fixture_rows(&db, "zdel-target")?.iter().all(Vec::is_empty));
        assert_eq!(fixture_rows(&db, "keep")?, retained);
        assert_eq!(
            db.execute("SELECT * FROM ai_audit_events", &[], "all")?,
            audit
        );
        assert_eq!(delete_trigger_sql(&db)?.as_bytes(), trigger.as_bytes());
        assert_general_delete_rejected(&db, "keep-application")?;
    }
    Ok(())
}

#[test]
fn srd_z_project_delete_rolls_back_before_and_after_trigger_recreation() -> Result<()> {
    for (failure_sql, marker) in [
        (
            "CREATE TEMP TABLE delete_probe (id TEXT);
             CREATE TEMP TRIGGER abort_probe BEFORE INSERT ON delete_probe BEGIN
                 SELECT RAISE(ABORT, 'SRD_Z_BEFORE_RECREATE');
             END;
             CREATE TEMP TRIGGER probe_after_application_delete
             AFTER DELETE ON main.narrative_proposal_applications
             WHEN NOT EXISTS (SELECT 1 FROM main.sqlite_master
                              WHERE name = 'narrative_application_immutable_delete')
             BEGIN
                 INSERT INTO delete_probe VALUES (OLD.id);
             END;",
            "SRD_Z_BEFORE_RECREATE",
        ),
        (
            "CREATE TEMP TRIGGER abort_decision_delete
             BEFORE DELETE ON main.narrative_proposal_decisions
             WHEN EXISTS (SELECT 1 FROM main.sqlite_master
                          WHERE name = 'narrative_application_immutable_delete')
             BEGIN
                 SELECT RAISE(ABORT, 'SRD_Z_AFTER_RECREATE');
             END;",
            "SRD_Z_AFTER_RECREATE",
        ),
    ] {
        let db = seed_delete_fixture("zdel-rollback")?;
        let application_graph = fixture_rows(&db, "")?;
        let trigger = delete_trigger_sql(&db)?;
        db.with_conn(|conn| {
            conn.execute_batch(failure_sql)?;
            Ok(())
        })?;
        let error = delete(&db, "zdel-rollback").expect_err("injected delete failure");
        assert!(error.to_string().contains(marker), "{error:#}");
        assert_eq!(fixture_rows(&db, "")?, application_graph);
        assert_eq!(delete_trigger_sql(&db)?.as_bytes(), trigger.as_bytes());
        assert_general_delete_rejected(&db, "zdel-rollback-application")?;
    }
    Ok(())
}

#[test]
fn srd_z_project_delete_cascades_real_apply_maintenance_and_ir() -> Result<()> {
    let fixture = Fixture::new();
    let db = &fixture.db;
    let project = fixture.project();
    let run = fixture.manifest["runId"].as_str().expect("fixture Run");
    let scene = fixture.manifest["s2"]
        .as_str()
        .expect("fixture query scene");
    let revisions: Vec<String> = serde_json::from_value(fixture.manifest["revisionIds"].clone())?;
    let policy = load_narrative_runtime_policy_from_db(db)?;
    set_narrative_runtime_policy(
        db,
        SetNarrativeRuntimePolicyInput {
            expected_version: policy.version,
            runtime_mode: "manual-apply".into(),
            maintenance_enabled: policy.maintenance_enabled,
            generic_import_enabled: policy.generic_import_enabled,
            background_ai_enabled: policy.background_ai_enabled,
        },
    )?;
    chronicle_apply_revisions::prepare_and_apply_revisions(db, project, run, &revisions, "srd-z");

    let mut processed = false;
    for _ in 0..8 {
        match run_incremental_freshness_cycle(db)? {
            IncrementalFreshnessCycleOutcome::Processed(_) => processed = true,
            IncrementalFreshnessCycleOutcome::Idle => break,
            IncrementalFreshnessCycleOutcome::Held(_) => panic!("private fixture cannot be held"),
        }
    }
    assert!(processed, "the Apply feed must be evaluated");

    let (plan, documents) = fixture.prepare();
    assert!(!documents.is_empty());
    let built =
        publish_chronicle_index_build(db, &fixture.runtime, plan, fixture.outcomes(documents))?;
    assert!(
        matches!(built, NirIndexPublishRead::Published { candidate_count, .. } if candidate_count > 0)
    );

    let snapshot = db.with_read_transaction(|conn| {
        let NirQueryStatusRead::Available {
            snapshot: Some(snapshot),
            ..
        } = read_chronicle_query_status(conn, &fixture.runtime, project, scene)?
        else {
            anyhow::bail!("expected a usable query before deleting its project");
        };
        assert_eq!(
            fixture.runtime.rebuild_requested(conn, project)?,
            Some(false)
        );
        Ok(snapshot)
    })?;
    let wake = MaintenanceCycleRequest {
        work: Vec::new(),
        wake_project_ids: vec![project.into()],
        delivery_sequence: None,
        delivery_fingerprint: None,
        workspace_binding: None,
    };

    let tables = [
        "events",
        "change_events",
        "narrative_change_events",
        "narrative_change_transactions",
        "narrative_change_cursors",
        "narrative_semantic_epochs",
        "narrative_dependency_edges",
        "narrative_dependency_edge_states",
        "narrative_application_contributions",
        "narrative_semantic_index_metadata",
        "narrative_nir1_chronicle_vectors",
    ];
    db.with_conn(|conn| {
        for table in tables {
            assert!(table_count(conn, table)? > 0, "missing pre-delete {table}");
        }
        let applications: i64 = conn.query_row(
            "SELECT count(*) FROM narrative_change_transactions t
               JOIN json_each(t.application_ids_json) j
               JOIN narrative_proposal_applications a ON a.id = j.value AND a.commit_id = t.commit_id
              WHERE t.project_id = ?1",
            [project],
            |row| row.get(0),
        )?;
        assert_eq!(applications as usize, revisions.len());
        Ok(())
    })?;
    let audit = db.execute(
        "SELECT * FROM ai_audit_events WHERE project_id = ?1 ORDER BY scope_id, sequence",
        &[Value::from(project)],
        "all",
    )?;
    assert!(!audit.is_empty());

    delete(db, project)?;

    db.with_read_transaction(|conn| {
        // A search recheck of the old snapshot is refused, not failed.
        assert!(!validate_chronicle_query_status_snapshot(
            conn,
            &fixture.runtime,
            &snapshot
        )?);
        // The rebuild hint never asks to rebuild a deleted project.
        assert_eq!(fixture.runtime.rebuild_requested(conn, project)?, None);
        assert!(matches!(
            read_chronicle_query_status(conn, &fixture.runtime, project, scene)?,
            NirQueryStatusRead::Unavailable { .. }
        ));
        assert_eq!(
            reconcile_chronicle_index_runtime(conn, &fixture.runtime)?,
            [project]
        );
        Ok(())
    })?;
    let cycle = run_system_work_cycle(db, &wake, RecoveryMode::SameProcessLive)?;
    assert_eq!(cycle.status, MaintenanceCycleStatus::Accepted);
    assert!(!cycle.has_more);
    db.with_conn(|conn| {
        for table in tables.into_iter().chain([
            "projects",
            "narrative_extraction_runs",
            "narrative_proposal_applications",
            "narrative_maintenance_finding_observations",
            "narrative_maintenance_finding_lifecycle",
        ]) {
            assert_eq!(table_count(conn, table)?, 0, "orphaned {table}");
        }
        assert!(!conn.prepare("PRAGMA foreign_key_check")?.exists([])?);
        Ok(())
    })?;
    assert_eq!(
        db.execute(
            "SELECT * FROM ai_audit_events WHERE project_id = ?1 ORDER BY scope_id, sequence",
            &[Value::from(project)],
            "all",
        )?,
        audit
    );
    Ok(())
}

fn table_count(conn: &Connection, table: &str) -> Result<i64> {
    Ok(
        conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
            row.get(0)
        })?,
    )
}

/// The delete dialog tells "try again later" apart by these markers.
#[test]
fn srd_z_project_delete_refusal_keeps_the_marker_the_dialog_matches() -> Result<()> {
    let db = seed_delete_fixture("zdel-busy")?;
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE narrative_extraction_runs SET status = 'running' WHERE project_id = 'zdel-busy'",
            [],
        )?;
        Ok(())
    })?;
    let error = delete(&db, "zdel-busy").expect_err("a running Run refuses the delete");
    assert!(
        error.to_string().contains("deletion is not admitted"),
        "{error}"
    );
    assert!(fixture_rows(&db, "zdel-busy")?
        .iter()
        .all(|rows| !rows.is_empty()));
    Ok(())
}

/// A lost commit id that another project also names: its operations are not ours to delete.
#[test]
fn srd_z_project_delete_keeps_operations_of_a_lost_commit_another_project_names() -> Result<()> {
    let db = seed_delete_fixture("zdel-shared")?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO narrative_apply_operations
               (id, commit_id, operation_index, operation_kind, status, created_at)
               VALUES ('shared-op', 'shared-lost', 0, 'test', 'applied', 'now');
             INSERT INTO narrative_proposal_applications
               (id, commit_id, proposal_id, revision_id, applied_entity_kind, applied_entity_id,
                created_at)
               VALUES
                 ('target-shared', 'shared-lost', 'zdel-shared-proposal', 'zdel-shared-rev',
                  'event', 'event', 'now'),
                 ('keep-shared', 'shared-lost', 'keep-proposal', 'keep-rev', 'event', 'event',
                  'now');
             INSERT INTO narrative_apply_operations
               (id, commit_id, operation_index, operation_kind, status, created_at)
               VALUES ('unowned-op', 'unowned-lost', 0, 'test', 'applied', 'now');
             INSERT INTO narrative_proposal_applications
               (id, commit_id, proposal_id, revision_id, applied_entity_kind, applied_entity_id,
                created_at)
               VALUES
                 ('target-unowned', 'unowned-lost', 'zdel-shared-proposal', 'zdel-shared-rev',
                  'event', 'event', 'now'),
                 ('stray-unowned', 'unowned-lost', 'missing-proposal', 'missing-rev', 'event',
                  'event', 'now');",
        )?;
        Ok(())
    })?;

    delete(&db, "zdel-shared")?;

    db.with_conn(|conn| {
        let kept: (i64, i64) = conn.query_row(
            "SELECT (SELECT count(*) FROM narrative_apply_operations
                      WHERE id IN ('shared-op', 'unowned-op')),
                    (SELECT count(*) FROM narrative_proposal_applications
                      WHERE id IN ('target-shared', 'keep-shared'))",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(kept, (2, 1));
        Ok(())
    })?;
    Ok(())
}

/// Z9 (b): another connection sees nothing of a delete that has not committed,
/// including the moment the protective trigger is dropped.
#[test]
fn srd_z_project_delete_in_progress_is_invisible_to_another_connection() -> Result<()> {
    let directory = std::env::temp_dir().join(format!("srd-z-delete-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&directory)?;
    let path = directory.join("workspace.db");
    let db = Database::new(&path)?;
    db.migrate()?;
    seed_delete_rows(&db, "zdel-observed")?;

    fn observe(conn: &rusqlite::Connection) -> rusqlite::Result<(i64, i64, i64)> {
        conn.query_row(
            "SELECT (SELECT count(*) FROM projects WHERE id = 'zdel-observed'),
                    (SELECT count(*) FROM narrative_proposal_applications),
                    (SELECT count(*) FROM sqlite_master
                      WHERE type = 'trigger' AND name = 'narrative_application_immutable_delete')",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
    }
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let (observed, observed_path) = (std::sync::Arc::clone(&seen), path.clone());
    db.with_conn(|conn| {
        conn.create_scalar_function(
            "srd_z_observe",
            0,
            rusqlite::functions::FunctionFlags::SQLITE_UTF8
                | rusqlite::functions::FunctionFlags::SQLITE_INNOCUOUS,
            move |_| {
                let other = rusqlite::Connection::open(&observed_path)?;
                observed
                    .lock()
                    .expect("observations")
                    .push(observe(&other)?);
                Ok(0)
            },
        )?;
        conn.execute_batch(
            "CREATE TRIGGER srd_z_observe_delete AFTER DELETE ON narrative_proposal_applications
             BEGIN SELECT srd_z_observe(); END",
        )?;
        Ok(())
    })?;
    let other = rusqlite::Connection::open(&path)?;
    let before = observe(&other)?;
    assert_eq!((before.0, before.2), (1, 1));

    delete(&db, "zdel-observed")?;

    let during = seen.lock().expect("observations").clone();
    assert!(!during.is_empty());
    assert!(during.iter().all(|row| *row == before), "{during:?}");
    let after = observe(&other)?;
    assert_eq!((after.0, after.2), (0, 1));
    assert!(after.1 < before.1);
    drop(other);
    drop(db);
    std::fs::remove_dir_all(&directory)?;
    Ok(())
}
