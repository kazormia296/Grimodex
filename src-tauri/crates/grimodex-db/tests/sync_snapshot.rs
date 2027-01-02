//! クラウド同期の写しと「書いているか」のハッシュ（ADR 017 §4）。

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::Mutex;

use grimodex_core::write_clock::{clock_target_tables, quote_identifier};
use grimodex_db::narrative_extraction::maintenance_runtime::{
    run_system_work_cycle, MaintenanceCycleRequest, RecoveryMode, LEGACY_BACKFILL_WORK_KEY,
};
use grimodex_db::open::{open_workspace_sync, shutdown_workspace_storage, OpenDeps};
use grimodex_db::state::{with_db_state, GlobalSettingsPath, WorkspaceState};
use grimodex_db::sync_snapshot::SYNC_IGNORED_TABLES;
use grimodex_db::write_clock::rotate_db_lineage;
use grimodex_db::{Database, WorkspaceLifecycleCompatibilityView};
use rusqlite::{params, Connection};

/// 変われば「書いた」に数える表。新しい表を足した時は、ここか
/// `SYNC_IGNORED_TABLES` のどちらかへ、作者の書いた物を失わないかを考えて加える。
const COUNTED_TABLES: &[&str] = &[
    "ab_comparison_runs",
    "ab_comparisons",
    "agent_run_interactions",
    "agent_runs",
    "ai_audit_events",
    "ai_usage",
    "app_settings",
    "authorship_spans",
    "change_events",
    "chat_messages",
    "chat_runtime_threads",
    "chat_session_pinned_codex",
    "chat_sessions",
    "chat_summaries",
    "chat_summary_messages",
    "chronicle_date_migration_events",
    "codex_detail_definitions",
    "codex_detail_semantic_bindings",
    "codex_detail_values",
    "codex_dismissed_relations",
    "codex_entries",
    "codex_entry_phases",
    "codex_entry_tags",
    "codex_phase_detail_overrides",
    "codex_quick_pins",
    "codex_relations",
    "codex_state_captures",
    "codex_state_changes",
    "codex_tags",
    "codex_types",
    "content_versions",
    "editor_stickies",
    "event_participants",
    "event_relations",
    "events",
    "foreshadow_codex_links",
    "foreshadow_payoffs",
    "foreshadow_setup_payoff_links",
    "foreshadow_setups",
    "foreshadows",
    "generic_extraction_schemas",
    "idempotency_requests",
    "identity_correction_applications",
    "identity_correction_rule_revisions",
    "identity_lineage_mappings",
    "identity_lineage_operations",
    "identity_lineage_reference_assignments",
    "impact_review_baselines",
    "import_capture_blobs",
    "import_capture_entries",
    "import_captures",
    "import_commits",
    "import_decoded_resources",
    "import_evidence_bindings",
    "import_sessions",
    "import_source_baselines",
    "import_source_mappings",
    "import_source_packages",
    "labels",
    "lint_action_log",
    "lint_ignored_diagnostics",
    "lint_term_dictionary",
    "map_ai_branches",
    "map_boards",
    "map_edges",
    "map_frames",
    "map_node_positions",
    "map_stickies",
    "mastra_memory_vector_indexes",
    "mastra_memory_vectors",
    "mastra_message_parts",
    "mastra_observational_memory",
    "mastra_resources",
    "mastra_thread_metadata",
    "narrative_application_contributions",
    "narrative_apply_commits",
    "narrative_apply_operations",
    "narrative_author_orders",
    "narrative_change_events",
    "narrative_change_object_heads",
    "narrative_change_transactions",
    "narrative_codex_context_clear_marks",
    "narrative_codex_context_texts",
    "narrative_commit_journals",
    "narrative_dependency_declaration_entries",
    "narrative_dependency_declaration_heads",
    "narrative_dependency_declaration_sets",
    "narrative_dependency_edges",
    "narrative_extraction_artifacts",
    "narrative_extraction_attempts",
    "narrative_extraction_runs",
    "narrative_extraction_stage_model_bindings",
    "narrative_extraction_stage_receipts",
    "narrative_extraction_task_edges",
    "narrative_extraction_tasks",
    "narrative_field_authority",
    "narrative_maintenance_attention",
    "narrative_projection_dependencies",
    "narrative_proposal_applications",
    "narrative_proposal_decisions",
    "narrative_proposal_revisions",
    "narrative_proposal_sets",
    "narrative_proposals",
    "narrative_revision_source_basis",
    "narrative_runtime_policy",
    "narrative_scene_scope_bindings",
    "narrative_scope_project_defaults",
    "narrative_scope_registries",
    "narrative_structure_health_changes",
    "narrative_structure_health_findings",
    "narrative_temporal_constraints",
    "narrative_temporal_nodes",
    "narrative_temporal_projections",
    "nir1_chat_input_captures",
    "nir1_chat_input_submission_keys",
    "nir1_generation_attempts",
    "nir1_generation_input_refs",
    "nir1_generation_message_versions",
    "nir1_generation_qualification_refs",
    "plot_thread_branches",
    "plot_thread_plans",
    "plot_thread_scene_links",
    "plot_threads",
    "post_effect_annotation_relations",
    "post_effect_annotations",
    "post_effect_runs",
    "project_calendar",
    "project_settings",
    "project_snapshot_aux",
    "project_snapshot_codex_entries",
    "project_snapshot_entries",
    "project_snapshot_snippets",
    "project_snapshot_tree_nodes",
    "project_snapshots",
    "projects",
    "prompt_templates",
    "prose_staging",
    "scene_codex_pins",
    "scene_events",
    "scene_lens_data",
    "schema_data_migrations",
    "session_work_plans",
    "session_work_task_links",
    "session_work_tasks",
    "snippet_entry_tags",
    "snippets",
    "state_snapshots",
    "trash_items",
    "trash_link_snapshots",
    "trash_pending_links",
    "trash_restored_ids",
    "tree_node_labels",
    "tree_nodes",
];

struct TestDir(PathBuf);

impl TestDir {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("grimodex-sync-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create test directory");
        Self(dir)
    }

    fn files(&self) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(&self.0)
            .expect("read test directory")
            .map(|entry| {
                entry
                    .expect("entry")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        names.sort();
        names
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn migrated() -> Database {
    let db = Database::new(std::path::Path::new(":memory:")).expect("open");
    db.migrate().expect("migrate");
    db
}

fn digest(db: &Database) -> String {
    db.sync_content_state()
        .expect("content state")
        .content_digest
}

const MARKED_BODY: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"雨が降る","marks":[{"type":"authorship","attrs":{"source":"ai"}}]},{"type":"text","text":"。","marks":[{"type":"authorship","attrs":{"source":"human"}}]}]}]}"#;

fn seed_scene(db: &Database) {
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, content)
             VALUES ('scene-1', 'default-project', 'scene', '第一場', ?1)",
            [MARKED_BODY],
        )?;
        conn.execute(
            "INSERT INTO authorship_spans (id, node_id, from_pos, to_pos, source)
             VALUES ('span-1', 'scene-1', 1, 5, 'ai')",
            [],
        )?;
        Ok(())
    })
    .expect("seed scene");
}

#[test]
fn every_table_is_either_counted_or_ignored() {
    let db = migrated();
    let actual: BTreeSet<String> = db
        .with_conn(clock_target_tables)
        .expect("tables")
        .into_iter()
        .collect();
    let counted: BTreeSet<String> = COUNTED_TABLES.iter().map(|name| (*name).into()).collect();
    let ignored: BTreeSet<String> = SYNC_IGNORED_TABLES
        .iter()
        .map(|name| (*name).into())
        .collect();
    assert_eq!(
        counted.len(),
        COUNTED_TABLES.len(),
        "duplicate counted table"
    );
    assert_eq!(
        ignored.len(),
        SYNC_IGNORED_TABLES.len(),
        "duplicate ignored table"
    );
    assert!(counted.is_disjoint(&ignored));
    let classified: BTreeSet<String> = counted.union(&ignored).cloned().collect();
    assert_eq!(
        actual, classified,
        "a table is unclassified or no longer exists"
    );
}

/// 制約と TRIGGER を外した写しで、表に 1 行を置く。
fn put_row(conn: &Connection, table: &str) -> anyhow::Result<()> {
    let columns: Vec<(String, String)> = conn
        .prepare("SELECT name, upper(type) FROM pragma_table_info(?1)")?
        .query_map([table], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<_, _>>()?;
    let names: Vec<String> = columns
        .iter()
        .map(|(name, _)| quote_identifier(name))
        .collect();
    let values: Vec<&str> = columns
        .iter()
        .map(|(_, kind)| {
            if kind.contains("INT") {
                "7"
            } else if kind.contains("REAL") {
                "7.5"
            } else if kind.contains("BLOB") {
                "x'07'"
            } else {
                "'sync-probe'"
            }
        })
        .collect();
    conn.execute(
        &format!(
            "INSERT OR REPLACE INTO {} ({}) VALUES ({})",
            quote_identifier(table),
            names.join(","),
            values.join(",")
        ),
        [],
    )?;
    Ok(())
}

#[test]
fn a_row_in_any_counted_table_changes_the_digest_and_ignored_tables_never_do() {
    let db = migrated();
    db.with_conn(|conn| {
        conn.execute_batch("PRAGMA foreign_keys=OFF; PRAGMA ignore_check_constraints=ON;")?;
        let triggers: Vec<String> = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='trigger'")?
            .query_map([], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        for trigger in triggers {
            conn.execute_batch(&format!("DROP TRIGGER {}", quote_identifier(&trigger)))?;
        }
        Ok(())
    })
    .expect("relax constraints");

    let mut before = digest(&db);
    for table in SYNC_IGNORED_TABLES {
        db.with_conn(|conn| put_row(conn, table))
            .unwrap_or_else(|error| panic!("{table}: {error:#}"));
        assert_eq!(digest(&db), before, "{table} must be ignored");
    }
    for table in COUNTED_TABLES {
        db.with_conn(|conn| put_row(conn, table))
            .unwrap_or_else(|error| panic!("{table}: {error:#}"));
        let after = digest(&db);
        assert_ne!(after, before, "{table} must be counted");
        before = after;
    }
}

#[test]
fn display_state_is_ignored_but_other_settings_are_counted() {
    let db = migrated();
    let set = |sql: &str, key: &str| {
        db.with_conn(|conn| Ok(conn.execute(sql, [key])?))
            .expect("write setting");
    };
    let app = "INSERT INTO app_settings (key, value) VALUES (?1, 'v')";
    let project = "INSERT INTO project_settings (project_id, key, value)
                   VALUES ('default-project', ?1, 'v')";
    let start = db.sync_content_state().expect("state");
    for key in [
        "workspace.lastActiveProjectId",
        "fts.slim_backup",
        "internal.x",
    ] {
        set(app, key);
    }
    for key in [
        "editor.tabState",
        "grid.containerId",
        "internal.codex.bodyMentionIndex.v3",
    ] {
        set(project, key);
    }
    let opened = db.sync_content_state().expect("state");
    assert_eq!(opened.content_digest, start.content_digest);
    assert!(
        opened.clock.seq > start.clock.seq,
        "the clock alone cannot tell opening from writing"
    );

    let mut before = opened.content_digest;
    for (sql, key) in [
        (app, "editor.tabState"),
        (app, "internalx"),
        (project, "workspace.lastActiveProjectId"),
        (project, "fts.x"),
        (project, "timelapse.enabled"),
        (project, "external.roots"),
    ] {
        set(sql, key);
        let after = digest(&db);
        assert_ne!(after, before, "{key} must be counted");
        before = after;
    }
}

/// 作品を開いた時に main が起こす保守を実際に走らせる。
#[test]
fn automatic_maintenance_runs_are_ignored_but_requested_runs_are_counted() {
    let db = migrated();
    seed_scene(&db);
    let insert_run = |id: &str, kind: &str, work_key: Option<&str>, outcome: Option<&str>| {
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO narrative_extraction_runs
                   (id, project_id, surface_path_id, scope_json, spec_json, spec_digest, status,
                    created_at, completed_at, outcome_summary_json, run_kind, semantic_epoch_id,
                    work_key)
                 VALUES (?1, 'default-project', 'maintenance', '{}',
                         '{\"backfillAlgorithmVersion\":\"3\"}', 'digest', 'completed',
                         '2026-08-22T00:00:00.000Z', '2026-08-22T00:00:01.000Z', ?4, ?2,
                         'epoch-1', ?3)",
                params![id, kind, work_key, outcome],
            )?;
            Ok(())
        })
        .expect("insert run");
    };
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO narrative_semantic_epochs
               (id, project_id, epoch_number, reason, created_at)
             VALUES ('epoch-1', 'default-project', 0, 'initial', datetime('now'))",
            [],
        )?;
        Ok(())
    })
    .expect("seed epoch");
    insert_run(
        "backfilled",
        "backfill",
        Some(LEGACY_BACKFILL_WORK_KEY),
        Some(
            r#"{"maintenancePhase":"backfill-complete","backfillAlgorithmVersion":"3","semanticEpochId":"epoch-1","summary":{"epoch_created":false,"contributions_created":0,"edges_created":0,"applications_without_run_id":0}}"#,
        ),
    );

    let before = digest(&db);
    let request: MaintenanceCycleRequest = serde_json::from_value(serde_json::json!({
        "work": [{
            "projectId": "default-project",
            "runKind": "dependency-verify",
            "workKey": "dependency-verify:epoch-1",
            "semanticEpochId": "epoch-1",
            "reasons": ["workspace-opened"]
        }],
        "wakeProjectIds": []
    }))
    .expect("request");
    run_system_work_cycle(&db, &request, RecoveryMode::SameProcessLive).expect("cycle");
    let attempts: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT count(*) FROM narrative_extraction_attempts AS attempt
                   JOIN narrative_extraction_tasks AS task ON task.id = attempt.task_id
                   JOIN narrative_extraction_runs AS run ON run.id = task.run_id
                  WHERE run.run_kind = 'dependency-verify'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("count");
    assert!(attempts > 0, "the cycle left a run, a task and an attempt");
    assert_eq!(digest(&db), before);

    for kind in [
        "dependency-repair",
        "freshness-evaluation",
        "semantic-index-rebuild",
    ] {
        insert_run(kind, kind, None, None);
        assert_eq!(digest(&db), before, "{kind} must be ignored");
    }
    let mut last = before;
    for kind in ["interpretation", "manual-rebuild", "backfill"] {
        insert_run(&format!("requested-{kind}"), kind, None, None);
        let after = digest(&db);
        assert_ne!(after, last, "{kind} must be counted");
        last = after;
    }
}

#[test]
fn the_digest_survives_a_new_lineage_and_a_different_row_order() {
    let db = migrated();
    seed_scene(&db);
    let before = db.sync_content_state().expect("state");
    db.with_conn(|conn| {
        rotate_db_lineage(conn)?;
        conn.execute_batch(
            "CREATE TEMP TABLE moved AS SELECT * FROM codex_types ORDER BY id DESC;
             DELETE FROM codex_types;
             INSERT INTO codex_types SELECT * FROM moved;
             DROP TABLE moved;",
        )?;
        Ok(())
    })
    .expect("rewrite");
    let after = db.sync_content_state().expect("state");
    assert_ne!(after.clock.lineage, before.clock.lineage);
    assert_eq!(after.content_digest, before.content_digest);

    db.with_conn(|conn| {
        conn.execute(
            "UPDATE authorship_spans SET source='human' WHERE id='span-1'",
            [],
        )?;
        Ok(())
    })
    .expect("change provenance");
    assert_ne!(digest(&db), before.content_digest);
}

#[test]
fn the_snapshot_keeps_bodies_and_provenance_and_reports_the_same_moment() {
    let dir = TestDir::new();
    let db = migrated();
    seed_scene(&db);
    let live = db.sync_content_state().expect("state");
    let dest = dir.0.join("outgoing.db");
    let snapshot = db.sync_snapshot_to(&dest).expect("snapshot");

    assert_eq!(snapshot.state, live);
    assert_eq!(
        snapshot.schema_version,
        i64::from(grimodex_core::SCHEMA_VERSION)
    );
    assert_eq!(
        snapshot.byte_length,
        std::fs::metadata(&dest).expect("metadata").len()
    );
    assert_eq!(dir.files(), ["outgoing.db"]);

    let copy = Connection::open(&dest).expect("open snapshot");
    let check: String = copy
        .query_row("PRAGMA quick_check", [], |row| row.get(0))
        .expect("quick check");
    assert_eq!(check, "ok");
    let (body, source): (String, String) = copy
        .query_row(
            "SELECT n.content, s.source FROM tree_nodes n
              JOIN authorship_spans s ON s.node_id = n.id WHERE n.id = ?1",
            params!["scene-1"],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("read scene");
    assert_eq!((body.as_str(), source.as_str()), (MARKED_BODY, "ai"));
    drop(copy);

    // 同じ内容の DB として開き直しても、ハッシュは変わらない。
    let reopened = Database::new(&dest).expect("reopen");
    assert_eq!(digest(&reopened), live.content_digest);
}

#[test]
fn the_snapshot_never_overwrites_and_leaves_nothing_on_failure() {
    let dir = TestDir::new();
    let db = migrated();
    let dest = dir.0.join("outgoing.db");
    std::fs::write(&dest, b"keep").expect("existing file");
    let error = db.sync_snapshot_to(&dest).expect_err("must refuse");
    assert!(error
        .to_string()
        .contains("SYNC_SNAPSHOT_DESTINATION_EXISTS"));
    assert_eq!(std::fs::read(&dest).expect("read"), b"keep");

    db.sync_snapshot_to(&dir.0.join("outgoing.db.gz"))
        .expect_err("compressed output is refused");
    db.sync_snapshot_to(&dir.0.join("missing").join("outgoing.db"))
        .expect_err("missing directory");
    assert_eq!(dir.files(), ["outgoing.db"]);
}

/// 実際の開く手順（保守の worker を含む）で開いて閉じるだけでは、「書いた」にならない。
#[test]
fn opening_and_closing_a_workspace_is_not_writing() -> anyhow::Result<()> {
    let dir = TestDir::new();
    let workspace = dir.0.join("workspace");
    let gs_path = GlobalSettingsPath {
        path: dir.0.join("settings.json"),
        write_lock: Mutex::new(()),
    };
    let session = |write: &dyn Fn(&Database) -> anyhow::Result<()>| -> anyhow::Result<String> {
        let state = WorkspaceState {
            inner: Mutex::new(None),
            safe_mode: Default::default(),
            switching: WorkspaceLifecycleCompatibilityView::new(false),
            open_lock: Mutex::new(Default::default()),
        };
        let mut on_swapped = || {};
        let mut deps = OpenDeps {
            gs_path: &gs_path,
            on_swapped: &mut on_swapped,
        };
        open_workspace_sync(&state, &mut deps, &workspace.to_string_lossy())
            .map_err(|error| anyhow::anyhow!("{error:?}"))?;
        with_db_state(&state, |db| write(db)).map_err(|error| anyhow::anyhow!("{error:?}"))?;
        shutdown_workspace_storage(&state).map_err(|error| anyhow::anyhow!("{error:?}"))?;
        Ok(digest(&Database::new(&workspace.join("grimodex.db"))?))
    };

    // 保守が消す古い記録も置く。
    let first = session(&|db| {
        seed_scene(db);
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO generation_logs
                   (id, project_id, kind, prompt_full, model, trace_id, created_at)
                 VALUES ('old', 'default-project', 'inline-ai', 'p', 'm', 't', '2000-01-01 00:00:00')",
                [],
            )?;
            Ok(())
        })
    })?;
    let opened = session(&|_| Ok(()))?;
    assert_eq!(opened, first);
    let pruned: i64 = Database::new(&workspace.join("grimodex.db"))?.with_conn(|conn| {
        Ok(conn.query_row("SELECT count(*) FROM generation_logs", [], |row| row.get(0))?)
    })?;
    assert_eq!(pruned, 0, "the open-time maintenance ran");

    let written = session(&|db| {
        db.with_conn(|conn| {
            conn.execute("UPDATE tree_nodes SET title='改題' WHERE id='scene-1'", [])?;
            Ok(())
        })
    })?;
    assert_ne!(written, first);
    Ok(())
}
