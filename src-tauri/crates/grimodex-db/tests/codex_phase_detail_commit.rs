#[path = "../test-support/snapshot_restore.rs"]
mod snapshot_restore;
#[path = "../test-support/adapter.rs"]
mod test_support;

use grimodex_db::narrative_extraction::{
    self, AppendDecisionPayload, ApplyCommitPayload, CommitApplicationRef, CommitOperation,
    CreateRunPayload, CreateTaskSeed, EntityBindingSeed, PrepareCommitPayload, ProposalSeed,
    SaveProposalSetPayload, UndoCommitPayload,
};
use grimodex_db::{
    load_narrative_runtime_policy_from_db, set_narrative_runtime_policy, Database,
    SetNarrativeRuntimePolicyInput,
};
use serde_json::{json, Value};

fn migrated_db() -> Database {
    let db = test_support::current_schema_memory().expect("current-schema fixture");
    db.execute(
        "INSERT INTO projects (id, title) VALUES (?, 'Project')",
        &[Value::String("project-1".to_string())],
        "run",
    )
    .expect("insert project");
    db
}

fn test_envelope(run_id: &str, task_id: &str) -> Value {
    let source_key = format!("snapshot:{run_id}");
    let read_set = json!([{
        "inputRef": source_key,
        "kind": "snapshot-document",
        "revisionToken": "revision-1"
    }]);
    json!({
        "schemaVersion": 1, "runId": run_id, "taskId": task_id,
        "reconcilerId": "test.reconciler", "reconcilerVersion": "1.0.0",
        "proposalSchemaId": "narrative.test", "proposalSchemaVersion": "1",
        "sourceBasis": [{"sourceKind":"snapshot-document","sourceKey":source_key,"revisionToken":"revision-1"}],
        "evidenceSet": [], "readSet": read_set,
        "readSetDigest": format!("sha256:{}", narrative_extraction::digest_plan(&read_set)),
        "changeKind": "add"
    })
}

fn seed_definition(db: &Database, definition_id: &str, name: &str) {
    db.execute(
        "INSERT INTO codex_detail_definitions
            (id, project_id, type_slug, name, field_type, field_config, sort_order,
             include_in_context, version, created_at, updated_at)
         VALUES (?, 'project-1', 'character', ?, 'text', NULL, 0, 0, 0, 't', 't')",
        &[
            Value::String(definition_id.to_string()),
            Value::String(name.to_string()),
        ],
        "run",
    )
    .expect("insert definition");
}

fn seed_approved_proposals(
    db: &Database,
    run_id: &str,
    proposal_set_id: &str,
    items: &[(&str, Value)],
) -> Vec<(String, String)> {
    narrative_extraction::narrative_extraction_create_run(
        db,
        CreateRunPayload {
            run_id: Some(run_id.to_string()),
            project_id: "project-1".to_string(),
            surface_path_id: "codex.extract".to_string(),
            scope_json: json!({}),
            spec_json: json!({ "domain": "codex" }),
            spec_digest: "spec".to_string(),
            snapshot_digest: Some("revision-1".to_string()),
            catalog_digest: None,
            registry_digest: None,
            coverage_json: None,
            tasks: vec![CreateTaskSeed {
                task_id: Some(format!("{run_id}-task")),
                task_kind: "extract_window".to_string(),
                input_json: None,
                priority: None,
            }],
        },
    )
    .expect("create run");

    let proposals: Vec<ProposalSeed> = items
        .iter()
        .enumerate()
        .map(|(index, (kind, payload))| ProposalSeed {
            proposal_id: Some(format!("{run_id}-prop-{index}")),
            proposal_key: format!("{run_id}-key-{index}"),
            kind: (*kind).to_string(),
            payload_json: payload.clone(),
            reconciliation_envelope: Some(test_envelope(run_id, &format!("{run_id}-task"))),
        })
        .collect();

    let saved = narrative_extraction::narrative_extraction_save_proposal_set(
        db,
        SaveProposalSetPayload {
            run_id: run_id.to_string(),
            project_id: "project-1".to_string(),
            proposal_set_id: Some(proposal_set_id.to_string()),
            set_kind: "codex.extract.review@1".to_string(),
            summary_json: None,
            proposals,
        },
    )
    .expect("save proposal set");

    let mut pairs = Vec::new();
    for proposal in saved["proposals"].as_array().expect("proposals") {
        let proposal_id = proposal["proposalId"].as_str().unwrap().to_string();
        let revision_id = proposal["revisionId"].as_str().unwrap().to_string();
        narrative_extraction::narrative_extraction_append_human_decision(
            db,
            AppendDecisionPayload {
                run_id: run_id.to_string(),
                project_id: "project-1".to_string(),
                proposal_id: proposal_id.clone(),
                revision_id: revision_id.clone(),
                decision: "approved".to_string(),
                decision_json: None,
                created_by: Some("test".to_string()),
            },
        )
        .expect("approve");
        pairs.push((proposal_id, revision_id));
    }
    pairs
}

fn entry_create(entry_id: &str, name: &str, narrative_entity_id: &str) -> Value {
    json!({
        "entryId": entry_id,
        "typeSlug": "character",
        "name": name,
        "summary": null,
        "aliases": [],
        "parentId": null,
        "content": "{\"type\":\"doc\",\"content\":[]}",
        "narrativeEntityId": narrative_entity_id
    })
}

fn enable_manual_apply(db: &Database) {
    let before = load_narrative_runtime_policy_from_db(db).expect("policy");
    set_narrative_runtime_policy(
        db,
        SetNarrativeRuntimePolicyInput {
            expected_version: before.version,
            runtime_mode: "manual-apply".into(),
            maintenance_enabled: false,
            generic_import_enabled: false,
            background_ai_enabled: false,
        },
    )
    .expect("set manual-apply");
}

fn build_prepare(
    request_id: &str,
    plan_digest: &str,
    proposal_set_id: &str,
    run_id: &str,
    ops: Vec<(String, String, String, Value)>,
    entity_bindings: Vec<EntityBindingSeed>,
) -> PrepareCommitPayload {
    let operations: Vec<CommitOperation> = ops
        .iter()
        .map(
            |(proposal_id, revision_id, kind, payload)| CommitOperation {
                kind: kind.clone(),
                payload: payload.clone(),
                proposal_id: proposal_id.clone(),
                revision_id: revision_id.clone(),
            },
        )
        .collect();
    let applications: Vec<CommitApplicationRef> = ops
        .iter()
        .map(|(proposal_id, revision_id, _, _)| CommitApplicationRef {
            proposal_id: proposal_id.clone(),
            revision_id: revision_id.clone(),
        })
        .collect();
    PrepareCommitPayload {
        project_id: "project-1".to_string(),
        run_id: run_id.to_string(),
        proposal_set_id: proposal_set_id.to_string(),
        request_id: request_id.to_string(),
        plan_digest: plan_digest.to_string(),
        session_id: "sess-phase".to_string(),
        surface: Some("narrative-extraction".to_string()),
        operations,
        applications,
        expected_tail_ordinal: None,
        entity_bindings,
        expected_calendar_version: None,
    }
}

fn prepare_and_apply(db: &Database, prepare: PrepareCommitPayload) -> Value {
    enable_manual_apply(db);
    let prepared = narrative_extraction::narrative_extraction_prepare_commit(db, prepare.clone())
        .expect("prepare");
    narrative_extraction::narrative_extraction_apply_commit(
        db,
        ApplyCommitPayload {
            project_id: prepare.project_id.clone(),
            prepared_commit_id: prepared["preparedCommitId"]
                .as_str()
                .expect("preparedCommitId")
                .to_string(),
            request_id: prepare.request_id.clone(),
            session_id: prepare.session_id.clone(),
            expected_version: prepared["version"].as_i64(),
        },
    )
    .expect("apply")
}

fn prepare_then_apply(db: &Database, prepare: PrepareCommitPayload) -> anyhow::Result<Value> {
    enable_manual_apply(db);
    let prepared = narrative_extraction::narrative_extraction_prepare_commit(db, prepare.clone())?;
    narrative_extraction::narrative_extraction_apply_commit(
        db,
        ApplyCommitPayload {
            project_id: prepare.project_id,
            prepared_commit_id: prepared["preparedCommitId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("missing preparedCommitId"))?
                .to_string(),
            request_id: prepare.request_id,
            session_id: prepare.session_id,
            expected_version: prepared["version"].as_i64(),
        },
    )
}

#[test]
fn entity_base_detail_and_phase_atomic_commit() {
    let db = migrated_db();
    seed_definition(&db, "def-age", "年齢");

    let pairs = seed_approved_proposals(
        &db,
        "run-pd-1",
        "set-pd-1",
        &[
            (
                "codex.entry.create",
                entry_create("entry-a", "Alice", "ent:alice"),
            ),
            (
                "codex.detail.value.set",
                json!({
                    "detailValueId": "dv-1",
                    "narrativeEntityId": "ent:alice",
                    "definitionId": "def-age",
                    "value": "17",
                    "occ": { "kind": "absent" }
                }),
            ),
            (
                "codex.phase.create",
                json!({
                    "phaseId": "phase-1",
                    "narrativeEntityId": "ent:alice",
                    "anchorNodeId": null,
                    "label": "開幕",
                    "summaryOverride": "導入",
                    "detailOverrides": [
                        { "definitionId": "def-age", "value": "18" }
                    ]
                }),
            ),
        ],
    );
    let ops = vec![
        (
            pairs[0].0.clone(),
            pairs[0].1.clone(),
            "codex.entry.create".to_string(),
            entry_create("entry-a", "Alice", "ent:alice"),
        ),
        (
            pairs[1].0.clone(),
            pairs[1].1.clone(),
            "codex.detail.value.set".to_string(),
            json!({
                "detailValueId": "dv-1",
                "narrativeEntityId": "ent:alice",
                "definitionId": "def-age",
                "value": "17",
                "occ": { "kind": "absent" }
            }),
        ),
        (
            pairs[2].0.clone(),
            pairs[2].1.clone(),
            "codex.phase.create".to_string(),
            json!({
                "phaseId": "phase-1",
                "narrativeEntityId": "ent:alice",
                "anchorNodeId": null,
                "label": "開幕",
                "summaryOverride": "導入",
                "detailOverrides": [
                    { "definitionId": "def-age", "value": "18" }
                ]
            }),
        ),
    ];
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-pd-1",
            "digest-pd-1",
            "set-pd-1",
            "run-pd-1",
            ops,
            vec![],
        ),
    );
    assert_eq!(applied["status"], "applied");
    assert_eq!(applied["created"].as_array().unwrap().len(), 3);

    db.with_conn(|conn| {
        let detail_count: i64 =
            conn.query_row("SELECT COUNT(*) FROM codex_detail_values", [], |r| r.get(0))?;
        let phase_count: i64 =
            conn.query_row("SELECT COUNT(*) FROM codex_entry_phases", [], |r| r.get(0))?;
        let override_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM codex_phase_detail_overrides",
            [],
            |r| r.get(0),
        )?;
        let content: Option<String> = conn.query_row(
            "SELECT content_override FROM codex_entry_phases WHERE id = 'phase-1'",
            [],
            |r| r.get(0),
        )?;
        let context: Option<String> = conn.query_row(
            "SELECT context_mode_override FROM codex_entry_phases WHERE id = 'phase-1'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(detail_count, 1);
        assert_eq!(phase_count, 1);
        assert_eq!(override_count, 1);
        assert!(content.is_none());
        assert!(context.is_none());
        Ok(())
    })
    .unwrap();
}

#[test]
fn phase_failure_rolls_back_entry_and_detail() {
    let db = migrated_db();
    seed_definition(&db, "def-age", "年齢");

    let pairs = seed_approved_proposals(
        &db,
        "run-pd-2",
        "set-pd-2",
        &[
            (
                "codex.entry.create",
                entry_create("entry-b", "Bob", "ent:bob"),
            ),
            (
                "codex.detail.value.set",
                json!({
                    "detailValueId": "dv-2",
                    "narrativeEntityId": "ent:bob",
                    "definitionId": "def-age",
                    "value": "20",
                    "occ": { "kind": "absent" }
                }),
            ),
            (
                "codex.phase.create",
                json!({
                    "phaseId": "phase-bad",
                    "narrativeEntityId": "ent:bob",
                    "label": "壊す",
                    "detailOverrides": [
                        { "definitionId": "def-missing", "value": "x" }
                    ]
                }),
            ),
        ],
    );
    let ops = vec![
        (
            pairs[0].0.clone(),
            pairs[0].1.clone(),
            "codex.entry.create".to_string(),
            entry_create("entry-b", "Bob", "ent:bob"),
        ),
        (
            pairs[1].0.clone(),
            pairs[1].1.clone(),
            "codex.detail.value.set".to_string(),
            json!({
                "detailValueId": "dv-2",
                "narrativeEntityId": "ent:bob",
                "definitionId": "def-age",
                "value": "20",
                "occ": { "kind": "absent" }
            }),
        ),
        (
            pairs[2].0.clone(),
            pairs[2].1.clone(),
            "codex.phase.create".to_string(),
            json!({
                "phaseId": "phase-bad",
                "narrativeEntityId": "ent:bob",
                "label": "壊す",
                "detailOverrides": [
                    { "definitionId": "def-missing", "value": "x" }
                ]
            }),
        ),
    ];
    let err = prepare_then_apply(
        &db,
        build_prepare(
            "req-pd-fail",
            "digest-pd-fail",
            "set-pd-2",
            "run-pd-2",
            ops,
            vec![],
        ),
    )
    .expect_err("should fail");
    assert!(err.to_string().contains("def-missing"));

    db.with_conn(|conn| {
        let entry_count: i64 =
            conn.query_row("SELECT COUNT(*) FROM codex_entries", [], |r| r.get(0))?;
        let detail_count: i64 =
            conn.query_row("SELECT COUNT(*) FROM codex_detail_values", [], |r| r.get(0))?;
        let phase_count: i64 =
            conn.query_row("SELECT COUNT(*) FROM codex_entry_phases", [], |r| r.get(0))?;
        assert_eq!(entry_count, 0);
        assert_eq!(detail_count, 0);
        assert_eq!(phase_count, 0);
        Ok(())
    })
    .unwrap();
}

fn phase_patch_plan(phase_id: &str, base_version: i64) -> (Database, PrepareCommitPayload) {
    let db = migrated_db();
    enable_manual_apply(&db);
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects (id, title) VALUES ('project-2', 'P2');
             INSERT INTO codex_entries (id, project_id)
             VALUES ('entry-1', 'project-1'), ('entry-2', 'project-2');
             INSERT INTO codex_entry_phases (id, entry_id, version, label, summary_override)
             VALUES ('phase-1', 'entry-1', 3, 'A', NULL), ('phase-2', 'entry-2', 5, 'B', 'S2');
             INSERT INTO codex_detail_definitions (id, project_id, type_slug, name)
             VALUES ('def-2', 'project-2', 'character', 'D2');
             INSERT INTO codex_phase_detail_overrides (phase_id, definition_id, value)
             VALUES ('phase-2', 'def-2', 'V2');",
        )?;
        Ok(())
    })
    .unwrap();
    let kind = "codex.phase.patch";
    let patch = json!({
        "phaseId": phase_id, "baseVersion": base_version, "label": "D", "detailOverrides": []
    });
    let pairs = seed_approved_proposals(&db, "run-1", "set-1", &[(kind, patch.clone())]);
    let (proposal, revision) = pairs.into_iter().next().unwrap();
    let ops = vec![(proposal, revision, kind.into(), patch)];
    let plan = build_prepare("req-1", "digest-1", "set-1", "run-1", ops, vec![]);
    (db, plan)
}

fn phase_patch_plan_moved_after_seed(base_version: i64) -> (Database, PrepareCommitPayload) {
    let db = migrated_db();
    enable_manual_apply(&db);
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects (id, title) VALUES ('project-2', 'P2');
             INSERT INTO codex_entries (id, project_id) VALUES ('entry-2', 'project-1');
             INSERT INTO codex_entry_phases (id, entry_id, version, label)
             VALUES ('phase-2', 'entry-2', 5, 'B');",
        )?;
        Ok(())
    })
    .unwrap();
    let kind = "codex.phase.patch";
    let patch = json!({
        "phaseId": "phase-2", "baseVersion": base_version, "label": "D", "detailOverrides": []
    });
    let pairs = seed_approved_proposals(&db, "run-1", "set-1", &[(kind, patch.clone())]);
    db.execute(
        "UPDATE codex_entries SET project_id = 'project-2' WHERE id = 'entry-2'",
        &[],
        "run",
    )
    .unwrap();
    let (proposal, revision) = pairs.into_iter().next().unwrap();
    let ops = vec![(proposal, revision, kind.into(), patch)];
    let plan = build_prepare("req-1", "digest-1", "set-1", "run-1", ops, vec![]);
    (db, plan)
}

#[test]
fn phase_patch_outside_entry_project_reports_missing_phase() {
    let errors = [5, 4].map(|version| {
        let (db, plan) = phase_patch_plan_moved_after_seed(version);
        narrative_extraction::narrative_extraction_prepare_commit(&db, plan)
            .err()
            .map(|err| err.to_string())
    });
    let missing = Some("codex phase 'phase-2' not found".to_string());
    assert_eq!(errors, [missing.clone(), missing]);
}

#[test]
fn phase_patch_outside_entry_project_writes_no_journal() {
    let (db, plan) = phase_patch_plan("phase-1", 3);
    let prepared = narrative_extraction::narrative_extraction_prepare_commit(&db, plan.clone())
        .expect("prepare");
    db.execute(
        "UPDATE codex_entries SET project_id = 'project-2' WHERE id = 'entry-1'",
        &[],
        "run",
    )
    .unwrap();
    let journal_count = || -> i64 {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM narrative_commit_journals",
                [],
                |row| row.get(0),
            )?)
        })
        .unwrap()
    };
    assert_eq!(journal_count(), 0);
    let result = narrative_extraction::narrative_extraction_apply_commit(
        &db,
        ApplyCommitPayload {
            project_id: plan.project_id,
            prepared_commit_id: prepared["preparedCommitId"].as_str().unwrap().into(),
            request_id: plan.request_id,
            session_id: plan.session_id,
            expected_version: prepared["version"].as_i64(),
        },
    );
    assert_eq!(journal_count(), 0);
    assert_eq!(
        result.unwrap_err().to_string(),
        "codex phase 'phase-1' not found"
    );
}

#[test]
fn phase_patch_inside_entry_project_keeps_version_conflict_text() {
    let (db, plan) = phase_patch_plan("phase-1", 2);
    let err = narrative_extraction::narrative_extraction_prepare_commit(&db, plan).unwrap_err();
    assert_eq!(
        err.to_string(),
        "NEX_PHASE_VERSION_MISMATCH: phase 'phase-1' expected version 2, found 3"
    );
}

fn undo_phase_error(db: &Database, applied: &Value) -> String {
    let state = || {
        [
            "SELECT * FROM codex_entry_phases ORDER BY id",
            "SELECT * FROM narrative_commit_journals ORDER BY id",
            "SELECT * FROM narrative_apply_commits ORDER BY id",
            "SELECT * FROM editor_stickies ORDER BY id",
        ]
        .map(|sql| db.execute(sql, &[], "all").unwrap())
    };
    let before = state();
    let commit_id = applied["commitId"].as_str().unwrap();
    let err = narrative_extraction::narrative_extraction_undo_commit(
        db,
        replay_payload(commit_id, "undo-phase-check"),
    )
    .unwrap_err();
    assert_eq!(state(), before);
    err.to_string()
}

fn move_phase_entry(db: &Database) {
    db.execute(
        "UPDATE codex_entries SET project_id = 'project-2' WHERE id = 'entry-1'",
        &[],
        "run",
    )
    .unwrap();
}

fn undo_missing_phase_error() -> String {
    let (db, plan) = phase_patch_plan("phase-1", 3);
    let applied = prepare_and_apply(&db, plan);
    db.execute(
        "DELETE FROM codex_entry_phases WHERE id = 'phase-1'",
        &[],
        "run",
    )
    .unwrap();
    undo_phase_error(&db, &applied)
}

#[test]
fn undo_phase_check_scoped_to_entry_project_matches_missing_phase() {
    use rusqlite::hooks::{AuthAction, AuthContext, Authorization};

    let (db, plan) = phase_patch_plan("phase-1", 3);
    let applied = prepare_and_apply(&db, plan);
    move_phase_entry(&db);
    // 復元時にも同じエラーになるため、前検査の後の詳細の読み取りを拒んで区別する。
    db.with_conn_mut(|conn| {
        conn.authorizer(Some(|ctx: AuthContext<'_>| match ctx.action {
            AuthAction::Read {
                table_name: "codex_phase_detail_overrides",
                ..
            } => Authorization::Deny,
            _ => Authorization::Allow,
        }))?;
        Ok(())
    })
    .unwrap();
    assert_eq!(undo_phase_error(&db, &applied), undo_missing_phase_error());
}

#[test]
fn undo_phase_check_missing_phase_reports_not_found() {
    assert_eq!(undo_missing_phase_error(), "Query returned no rows");
}

#[test]
fn undo_phase_check_scoped_to_entry_project_matches_moved_version() {
    let (db, plan) = phase_patch_plan("phase-1", 3);
    let applied = prepare_and_apply(&db, plan);
    db.execute(
        "UPDATE codex_entry_phases SET version = version + 1 WHERE id = 'phase-1'",
        &[],
        "run",
    )
    .unwrap();
    move_phase_entry(&db);
    assert_eq!(undo_phase_error(&db, &applied), undo_missing_phase_error());
}

#[test]
fn undo_phase_check_scoped_to_entry_project_matches_created_with_dependents() {
    let [moved, missing] = [false, true].map(|delete_phase| {
        let db = migrated_db();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id, title) VALUES ('project-2', 'P2');
                 INSERT INTO codex_entries (id, project_id) VALUES ('entry-1', 'project-1');",
            )?;
            Ok(())
        })
        .unwrap();
        let kind = "codex.phase.create";
        let create = json!({
            "phaseId": "phase-1", "entryId": "entry-1", "label": "A", "detailOverrides": []
        });
        let pairs = seed_approved_proposals(&db, "run-1", "set-1", &[(kind, create.clone())]);
        let (proposal, revision) = pairs.into_iter().next().unwrap();
        let ops = vec![(proposal, revision, kind.into(), create)];
        let plan = build_prepare("req-1", "digest-1", "set-1", "run-1", ops, vec![]);
        let applied = prepare_and_apply(&db, plan);
        db.execute(
            "INSERT INTO editor_stickies (id, project_id, document_key, codex_entry_id, phase_id)
             VALUES ('sticky-1', 'project-1', 'codex:entry-1', 'entry-1', 'phase-1')",
            &[],
            "run",
        )
        .unwrap();
        if delete_phase {
            // 比較用の付箋を連動削除せず、時期だけを消す。
            db.with_conn(|conn| {
                conn.execute_batch(
                    "PRAGMA FOREIGN_KEYS = OFF;
                     DELETE FROM codex_entry_phases WHERE id = 'phase-1';
                     PRAGMA FOREIGN_KEYS = ON;",
                )?;
                Ok(())
            })
            .unwrap();
            assert_eq!(phase_rows(&db, "phase-1"), 0);
        } else {
            move_phase_entry(&db);
        }
        let stickies = db
            .execute(
                "SELECT id FROM editor_stickies WHERE phase_id = 'phase-1'",
                &[],
                "all",
            )
            .unwrap();
        assert_eq!(stickies.len(), 1);
        undo_phase_error(&db, &applied)
    });
    assert_eq!(moved, missing);
    assert!(!moved.contains("NEX_UNDO_EXTERNAL_DEPENDENCY"));
}

#[test]
fn patch_and_create_phase_same_commit() {
    let db = migrated_db();
    seed_definition(&db, "def-status", "状態");
    db.execute(
        "INSERT INTO codex_entries
            (id, project_id, type, name, aliases, summary, content, parent_id, version, created_at, updated_at)
         VALUES ('entry-existing', 'project-1', 'character', 'Existing', '[]', '', '{}', NULL, 1, 't', 't')",
        &[],
        "run",
    )
    .unwrap();
    db.execute(
        "INSERT INTO codex_entry_phases
            (id, entry_id, anchor_node_id, label, summary_override, content_override,
             context_mode_override, version, created_at, updated_at)
         VALUES ('phase-existing', 'entry-existing', NULL, '旧', NULL, NULL, NULL, 2, 't', 't')",
        &[],
        "run",
    )
    .unwrap();
    db.execute(
        "INSERT INTO codex_phase_detail_overrides (phase_id, definition_id, value)
         VALUES ('phase-existing', 'def-status', '旧値')",
        &[],
        "run",
    )
    .unwrap();

    let pairs = seed_approved_proposals(
        &db,
        "run-pd-3",
        "set-pd-3",
        &[
            (
                "codex.phase.patch",
                json!({
                    "phaseId": "phase-existing",
                    "baseVersion": 2,
                    "label": "更新ラベル",
                    "summary": { "kind": "set", "value": "要約" },
                    "detailOverrides": [
                        { "definitionId": "def-status", "value": "新値" }
                    ]
                }),
            ),
            (
                "codex.phase.create",
                json!({
                    "phaseId": "phase-new",
                    "entryId": "entry-existing",
                    "label": "新規",
                    "detailOverrides": []
                }),
            ),
        ],
    );
    let ops = vec![
        (
            pairs[0].0.clone(),
            pairs[0].1.clone(),
            "codex.phase.patch".to_string(),
            json!({
                "phaseId": "phase-existing",
                "baseVersion": 2,
                "label": "更新ラベル",
                "summary": { "kind": "set", "value": "要約" },
                "detailOverrides": [
                    { "definitionId": "def-status", "value": "新値" }
                ]
            }),
        ),
        (
            pairs[1].0.clone(),
            pairs[1].1.clone(),
            "codex.phase.create".to_string(),
            json!({
                "phaseId": "phase-new",
                "entryId": "entry-existing",
                "label": "新規",
                "detailOverrides": []
            }),
        ),
    ];
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-pd-3",
            "digest-pd-3",
            "set-pd-3",
            "run-pd-3",
            ops,
            vec![],
        ),
    );
    assert_eq!(applied["status"], "applied");

    db.with_conn(|conn| {
        let (label, version): (String, i64) = conn.query_row(
            "SELECT label, version FROM codex_entry_phases WHERE id = 'phase-existing'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(label, "更新ラベル");
        assert_eq!(version, 3);
        let override_value: String = conn.query_row(
            "SELECT value FROM codex_phase_detail_overrides
              WHERE phase_id = 'phase-existing' AND definition_id = 'def-status'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(override_value, "新値");
        let new_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM codex_entry_phases WHERE id = 'phase-new'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(new_count, 1);
        Ok(())
    })
    .unwrap();
}

#[test]
fn undo_restores_phase_detail_commit() {
    let db = migrated_db();
    seed_definition(&db, "def-age", "年齢");
    let pairs = seed_approved_proposals(
        &db,
        "run-pd-4",
        "set-pd-4",
        &[
            (
                "codex.entry.create",
                entry_create("entry-u", "UndoMe", "ent:undo"),
            ),
            (
                "codex.detail.value.set",
                json!({
                    "detailValueId": "dv-u",
                    "narrativeEntityId": "ent:undo",
                    "definitionId": "def-age",
                    "value": "1",
                    "occ": { "kind": "absent" }
                }),
            ),
            (
                "codex.phase.create",
                json!({
                    "phaseId": "phase-u",
                    "narrativeEntityId": "ent:undo",
                    "label": "UndoPhase",
                    "detailOverrides": []
                }),
            ),
        ],
    );
    let ops = vec![
        (
            pairs[0].0.clone(),
            pairs[0].1.clone(),
            "codex.entry.create".to_string(),
            entry_create("entry-u", "UndoMe", "ent:undo"),
        ),
        (
            pairs[1].0.clone(),
            pairs[1].1.clone(),
            "codex.detail.value.set".to_string(),
            json!({
                "detailValueId": "dv-u",
                "narrativeEntityId": "ent:undo",
                "definitionId": "def-age",
                "value": "1",
                "occ": { "kind": "absent" }
            }),
        ),
        (
            pairs[2].0.clone(),
            pairs[2].1.clone(),
            "codex.phase.create".to_string(),
            json!({
                "phaseId": "phase-u",
                "narrativeEntityId": "ent:undo",
                "label": "UndoPhase",
                "detailOverrides": []
            }),
        ),
    ];
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-pd-4",
            "digest-pd-4",
            "set-pd-4",
            "run-pd-4",
            ops,
            vec![],
        ),
    );
    let commit_id = applied["commitId"].as_str().unwrap().to_string();

    let undone = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        UndoCommitPayload {
            project_id: "project-1".to_string(),
            session_id: "sess-phase".to_string(),
            surface: None,
            commit_id: Some(commit_id),
            request_id: Some("phase-detail-undo".to_string()),
        },
    )
    .expect("undo");
    assert_eq!(undone["status"], "undone");

    db.with_conn(|conn| {
        let entry_count: i64 =
            conn.query_row("SELECT COUNT(*) FROM codex_entries", [], |r| r.get(0))?;
        let detail_count: i64 =
            conn.query_row("SELECT COUNT(*) FROM codex_detail_values", [], |r| r.get(0))?;
        let phase_count: i64 =
            conn.query_row("SELECT COUNT(*) FROM codex_entry_phases", [], |r| r.get(0))?;
        assert_eq!(entry_count, 0);
        assert_eq!(detail_count, 0);
        assert_eq!(phase_count, 0);
        Ok(())
    })
    .unwrap();
}

#[test]
fn sticky_blocks_phase_undo() {
    let db = migrated_db();
    seed_definition(&db, "def-age", "年齢");
    let pairs = seed_approved_proposals(
        &db,
        "run-pd-5",
        "set-pd-5",
        &[
            (
                "codex.entry.create",
                entry_create("entry-s", "Sticky", "ent:sticky"),
            ),
            (
                "codex.phase.create",
                json!({
                    "phaseId": "phase-s",
                    "narrativeEntityId": "ent:sticky",
                    "label": "StickyPhase",
                    "detailOverrides": []
                }),
            ),
        ],
    );
    let ops = vec![
        (
            pairs[0].0.clone(),
            pairs[0].1.clone(),
            "codex.entry.create".to_string(),
            entry_create("entry-s", "Sticky", "ent:sticky"),
        ),
        (
            pairs[1].0.clone(),
            pairs[1].1.clone(),
            "codex.phase.create".to_string(),
            json!({
                "phaseId": "phase-s",
                "narrativeEntityId": "ent:sticky",
                "label": "StickyPhase",
                "detailOverrides": []
            }),
        ),
    ];
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-pd-5",
            "digest-pd-5",
            "set-pd-5",
            "run-pd-5",
            ops,
            vec![],
        ),
    );
    let commit_id = applied["commitId"].as_str().unwrap().to_string();

    db.execute(
        "INSERT INTO editor_stickies
            (id, project_id, document_key, body, palette_id, color_slot,
             inline_offset, block_offset, z_index, version, tree_node_id,
             codex_entry_id, phase_id, snippet_id, chronicle_event_id, created_at, updated_at)
         VALUES ('sticky-1', 'project-1', 'codex:entry-s', '{}', 'post-it-playful', 0,
                 0, 0, 0, 0, NULL, 'entry-s', 'phase-s', NULL, NULL, 't', 't')",
        &[],
        "run",
    )
    .expect("insert sticky");

    let err = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        UndoCommitPayload {
            project_id: "project-1".to_string(),
            session_id: "sess-phase".to_string(),
            surface: None,
            commit_id: Some(commit_id),
            request_id: Some("phase-sticky-dependency-undo".to_string()),
        },
    )
    .expect_err("sticky should block undo");
    assert!(err.to_string().contains("NEX_UNDO_EXTERNAL_DEPENDENCY"));
}

// --- 復元の後の取り消し・やり直し（DR-SRC-12。確かめていない種類は拒んだまま） ---
//
// Codex の phase と detail value の作成は、確認 88 の条件（専用の守りで、復元の後の編集が
// 巻き戻らないことを、試験で確かめる）を満たしていない種類である。ここで使う commit は、
// 確かめた種類（Codex の項目の作成）と確かめていない種類（detail value の作成と phase の
// 作成）が混ざっている。復元の marker の後は、取り消しが
// NARRATIVE_CHANGE_FEED_REPLAY_SUPERSEDED_BY_RESTORE で拒まれ、何も変わらない（やり直しは、
// detail value を含む commit では元から未対応）。
// 復元は Body の scope で行う（Codex の scope は項目の版を 0 に戻し、専用の守りが先に拒む）。

fn replay_payload(commit_id: &str, request_id: &str) -> UndoCommitPayload {
    UndoCommitPayload {
        project_id: "project-1".to_string(),
        session_id: "sess-phase".to_string(),
        surface: None,
        commit_id: Some(commit_id.to_string()),
        request_id: Some(request_id.to_string()),
    }
}

fn assert_superseded_by_restore(result: anyhow::Result<Value>, what: &str) {
    let error = result.expect_err(what);
    let message = format!("{error:#}");
    assert!(
        message.contains("NARRATIVE_CHANGE_FEED_REPLAY_SUPERSEDED_BY_RESTORE"),
        "{what}: expected NARRATIVE_CHANGE_FEED_REPLAY_SUPERSEDED_BY_RESTORE, got {message}"
    );
}

fn phase_rows(db: &Database, phase_id: &str) -> i64 {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT COUNT(*) FROM codex_entry_phases WHERE id = ?1",
            [phase_id],
            |row| row.get::<_, i64>(0),
        )?)
    })
    .expect("count phases")
}

fn commit_status(db: &Database, commit_id: &str) -> String {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT status FROM narrative_apply_commits WHERE id = ?1",
            [commit_id],
            |row| row.get::<_, String>(0),
        )?)
    })
    .expect("commit status")
}

/// One commit: a Codex entry (verified kind), a detail value of it (creation,
/// not verified) and a phase of it (not verified).
fn apply_entry_detail_phase(db: &Database, tag: &str) -> String {
    let narrative_entity_id = format!("ent:{tag}");
    let items = [
        (
            "codex.entry.create",
            entry_create(
                &format!("entry-{tag}"),
                &format!("Name {tag}"),
                &narrative_entity_id,
            ),
        ),
        (
            "codex.detail.value.set",
            json!({
                "detailValueId": format!("dv-{tag}"),
                "narrativeEntityId": narrative_entity_id,
                "definitionId": "def-age",
                "value": "1",
                "occ": { "kind": "absent" }
            }),
        ),
        (
            "codex.phase.create",
            json!({
                "phaseId": format!("phase-{tag}"),
                "narrativeEntityId": narrative_entity_id,
                "label": format!("Phase {tag}"),
                "detailOverrides": []
            }),
        ),
    ];
    let pairs = seed_approved_proposals(db, &format!("run-{tag}"), &format!("set-{tag}"), &items);
    let ops = pairs
        .iter()
        .zip(items.iter())
        .map(|((proposal_id, revision_id), (kind, payload))| {
            (
                proposal_id.clone(),
                revision_id.clone(),
                (*kind).to_string(),
                payload.clone(),
            )
        })
        .collect();
    let applied = prepare_and_apply(
        db,
        build_prepare(
            &format!("req-{tag}"),
            &format!("digest-{tag}"),
            &format!("set-{tag}"),
            &format!("run-{tag}"),
            ops,
            vec![],
        ),
    );
    assert_eq!(applied["status"], "applied");
    applied["commitId"].as_str().unwrap().to_string()
}

#[test]
fn recreate_phase_commit_keeps_the_undone_state_on_preflight_refusal() -> anyhow::Result<()> {
    let db = migrated_db();
    db.execute(
        "INSERT INTO codex_entries (id, project_id, type, name)
         VALUES ('entry-cycle', 'project-1', 'character', 'Existing')",
        &[],
        "run",
    )?;
    let create = json!({
        "phaseId":"phase-cycle", "entryId":"entry-cycle", "label":"Cycle", "detailOverrides":[]
    });
    let kind = "codex.phase.create";
    let pairs = seed_approved_proposals(&db, "run-cycle", "set-cycle", &[(kind, create.clone())]);
    let applied = prepare_and_apply(&db, build_prepare(
        "req-cycle", "digest-cycle", "set-cycle", "run-cycle",
        vec![(pairs[0].0.clone(), pairs[0].1.clone(), kind.to_owned(), create)], vec![],
    ));
    let commit = applied["commitId"].as_str().unwrap();
    narrative_extraction::narrative_extraction_undo_commit(&db, replay_payload(commit, "cycle-undo"))?;
    // 同じ ID の段階が別にある間は事前検査で拒み、取り消した状態を保つ。
    db.execute(
        "INSERT INTO codex_entry_phases (id, entry_id, label, version)
         VALUES ('phase-cycle', 'entry-cycle', 'Other', 0)",
        &[],
        "run",
    )?;
    let redo = narrative_extraction::narrative_extraction_redo_commit(
        &db,
        replay_payload(commit, "cycle-redo"),
    );
    assert!(redo.unwrap_err().to_string().contains("already exists"));
    assert_eq!(commit_status(&db, commit), "undone");
    let other = db.execute(
        "SELECT label, version FROM codex_entry_phases WHERE id = 'phase-cycle'",
        &[],
        "all",
    )?;
    assert_eq!(other.len(), 1);
    assert_eq!(other[0]["label"], "Other");
    assert_eq!(other[0]["version"], 0);
    db.execute(
        "DELETE FROM codex_entry_phases WHERE id = 'phase-cycle'",
        &[],
        "run",
    )?;
    let redone = narrative_extraction::narrative_extraction_redo_commit(
        &db,
        replay_payload(commit, "cycle-redo-again"),
    )?;
    assert_eq!(redone["status"], "redone");
    let recreated = db.execute(
        "SELECT version FROM codex_entry_phases WHERE id = 'phase-cycle'",
        &[],
        "all",
    )?;
    assert!(recreated[0]["version"].as_i64().unwrap() > 0);
    Ok(())
}

#[test]
fn undo_of_a_phase_commit_after_a_snapshot_restore_is_refused_and_changes_nothing() {
    let db = migrated_db();
    seed_definition(&db, "def-age", "年齢");
    let undone_before = apply_entry_detail_phase(&db, "pha");
    let applied_before = apply_entry_detail_phase(&db, "phb");
    // Without a restore, undo works: the refusal below is the restore's doing.
    let undone = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        replay_payload(&undone_before, "pha-undo"),
    )
    .expect("undo before the restore");
    assert_eq!(undone["status"], "undone");

    snapshot_restore::restore_a_scene_after_snapshot(&db, "project-1", "sess-restore", "ph");

    assert_superseded_by_restore(
        narrative_extraction::narrative_extraction_undo_commit(
            &db,
            replay_payload(&applied_before, "phb-undo"),
        ),
        "undo of a phase commit after the restore",
    );
    // Nothing changed: B's phase stays, A stays undone.
    assert_eq!(phase_rows(&db, "phase-phb"), 1);
    assert_eq!(phase_rows(&db, "phase-pha"), 0);
    assert_eq!(commit_status(&db, &applied_before), "applied");
    assert_eq!(commit_status(&db, &undone_before), "undone");
}

/// 既存の phase（SQL で入れた、version 2）を NIR の commit で patch し、その commit を Undo する。
/// 返すのは、commit の id と、Undo の後の phase の live の version。
fn patch_a_phase_by_commit_then_undo(
    db: &Database,
    tag: &str,
    with_override: bool,
) -> (String, i64) {
    db.execute(
        "INSERT INTO codex_entries
            (id, project_id, type, name, aliases, summary, content, parent_id, version, created_at, updated_at)
         VALUES ('entry-existing', 'project-1', 'character', 'Existing', '[]', '', '{}', NULL, 1, 't', 't')",
        &[],
        "run",
    )
    .unwrap();
    db.execute(
        "INSERT INTO codex_entry_phases
            (id, entry_id, anchor_node_id, label, summary_override, content_override,
             context_mode_override, version, created_at, updated_at)
         VALUES ('phase-existing', 'entry-existing', NULL, '旧', NULL, NULL, NULL, 2, 't', 't')",
        &[],
        "run",
    )
    .unwrap();
    let overrides = if with_override {
        seed_definition(db, "def-status", "状態");
        db.execute(
            "INSERT INTO codex_phase_detail_overrides (phase_id, definition_id, value)
             VALUES ('phase-existing', 'def-status', '旧値')",
            &[],
            "run",
        )
        .unwrap();
        json!([{ "definitionId": "def-status", "value": "新値" }])
    } else {
        json!([])
    };
    let patch = json!({
        "phaseId": "phase-existing",
        "baseVersion": 2,
        "label": "更新ラベル",
        "detailOverrides": overrides,
    });
    let pairs = seed_approved_proposals(
        db,
        &format!("run-{tag}"),
        &format!("set-{tag}"),
        &[("codex.phase.patch", patch.clone())],
    );
    let ops = vec![(
        pairs[0].0.clone(),
        pairs[0].1.clone(),
        "codex.phase.patch".to_string(),
        patch,
    )];
    let applied = prepare_and_apply(
        db,
        build_prepare(
            &format!("req-{tag}"),
            &format!("digest-{tag}"),
            &format!("set-{tag}"),
            &format!("run-{tag}"),
            ops,
            vec![],
        ),
    );
    assert_eq!(applied["status"], "applied");
    let commit_id = applied["commitId"].as_str().unwrap().to_string();
    let undone = narrative_extraction::narrative_extraction_undo_commit(
        db,
        replay_payload(&commit_id, &format!("{tag}-undo")),
    )
    .expect("undo the phase patch commit");
    assert_eq!(undone["status"], "undone");
    let version = db
        .with_conn(|conn| {
            let (label, version): (String, i64) = conn.query_row(
                "SELECT label, version FROM codex_entry_phases WHERE id = 'phase-existing'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(label, "旧", "the undo restores the label");
            Ok(version)
        })
        .unwrap();
    (commit_id, version)
}

fn phase_update_payload(
    request: &str,
    base_version: i64,
) -> grimodex_db::codex_writes::AgentCodexMutationPayload {
    serde_json::from_value(json!({
        "operation": "phase.update",
        "projectId": "project-1",
        "requestId": request,
        "sessionId": "sess-phase",
        "eventUid": format!("{request}-event"),
        "origin": "human",
        "surface": "manual",
        "phaseId": "phase-existing",
        "baseVersion": base_version,
        "label": "Edited after the undo",
    }))
    .expect("phase.update payload")
}

/// R1：NIR の commit で patch した phase を Undo した後、その phase を通常の書き手で更新できること。
/// Undo の台帳の after が、戻した行の実際の状態（version と内容）と食い違えば、
/// 次の事象が NARRATIVE_CHANGE_FEED_DISCONTINUITY で拒否される。
#[test]
fn phase_update_after_undoing_a_phase_patch_commit_keeps_the_change_feed_continuous() {
    let db = migrated_db();
    let (_, live_version) = patch_a_phase_by_commit_then_undo(&db, "r1-update", false);
    grimodex_db::codex_writes::agent_codex_mutate_impl(
        &db,
        phase_update_payload("r1-update-after", live_version),
    )
    .expect("the phase must update after the undo without a feed discontinuity");
}

/// R1：詳細の値（detailOverrides）を持つ phase を patch した commit の Undo の後でも、phase の更新が台帳の不連続にならないこと。
/// Undo は値も元に戻す（旧値に戻る）ので、台帳の after が値まで含む live と一致する必要がある。
#[test]
fn phase_update_after_undoing_a_phase_patch_commit_with_values_keeps_the_change_feed_continuous() {
    let db = migrated_db();
    let (_, live_version) = patch_a_phase_by_commit_then_undo(&db, "r1-values", true);
    let restored: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT value FROM codex_phase_detail_overrides
                  WHERE phase_id = 'phase-existing' AND definition_id = 'def-status'",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(restored, "旧値", "the undo restores the phase value");
    grimodex_db::codex_writes::agent_codex_mutate_impl(
        &db,
        phase_update_payload("r1-values-after", live_version),
    )
    .expect("the phase with values must update after the undo without a feed discontinuity");
}

fn marked_phase_summary(text: &str) -> String {
    json!({"type":"doc", "content":[{"type":"paragraph", "content":[{
        "type":"text", "text":text, "marks":[{"type":"authorship", "attrs":{
            "source":"ai", "model":"test", "traceId":"trace-a"
        }}]
    }]}]})
    .to_string()
}

fn apply_phase_summary(db: &Database, previous: Option<&str>, summary: &str) -> String {
    db.execute(
        "INSERT INTO codex_entries (id, project_id) VALUES ('entry-existing', 'project-1')",
        &[],
        "run",
    )
    .unwrap();
    let (kind, payload) = if let Some(previous) = previous {
        db.execute(
            "INSERT INTO codex_entry_phases (id, entry_id, label, summary_override, version)
             VALUES ('phase-existing', 'entry-existing', '旧', ?, 2)",
            &[json!(previous)],
            "run",
        )
        .unwrap();
        (
            "codex.phase.patch",
            json!({
                "phaseId":"phase-existing", "baseVersion":2,
                "summary":{"kind":"set", "value":summary}, "detailOverrides":[]
            }),
        )
    } else {
        (
            "codex.phase.create",
            json!({
                "phaseId":"phase-existing", "entryId":"entry-existing", "label":"新",
                "summaryOverride":summary, "detailOverrides":[]
            }),
        )
    };
    let pairs = seed_approved_proposals(db, "run-s", "set-s", &[(kind, payload.clone())]);
    let applied = prepare_and_apply(
        db,
        build_prepare(
            "req-s",
            "digest-s",
            "set-s",
            "run-s",
            vec![(pairs[0].0.clone(), pairs[0].1.clone(), kind.into(), payload)],
            vec![],
        ),
    );
    applied["commitId"].as_str().unwrap().to_owned()
}

fn phase_summary_and_version(db: &Database) -> (String, i64) {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT summary_override, version FROM codex_entry_phases WHERE id = 'phase-existing'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?)
    })
    .unwrap()
}

fn check_phase_summary_replay(previous: Option<&str>) -> anyhow::Result<()> {
    use grimodex_core::summary_document::{normalize_summary_for_storage, SummaryOrigin};
    let db = migrated_db();
    let input = marked_phase_summary("青");
    let commit = apply_phase_summary(&db, previous, &input);
    let marked = normalize_summary_for_storage(&input, &SummaryOrigin::Unmarked, None);
    let mut version = if previous.is_some() { 3 } else { 0 };
    let applied = phase_summary_and_version(&db);
    assert_eq!(applied, (marked.clone(), version));
    let doc: Value = serde_json::from_str(&applied.0)?;
    let attrs = &doc["content"][0]["content"][0]["marks"][0]["attrs"];
    assert_eq!(attrs["source"], "ai");
    assert_eq!(attrs["traceId"], "trace-a");
    for cycle in 0..2 {
        let undone = narrative_extraction::narrative_extraction_undo_commit(
            &db,
            replay_payload(&commit, &format!("undo-{cycle}")),
        )?;
        assert_eq!(undone["status"], "undone");
        if let Some(previous) = previous {
            assert_eq!(
                phase_summary_and_version(&db),
                (previous.to_owned(), version + 1)
            );
            version += 1;
        } else {
            assert_eq!(phase_rows(&db, "phase-existing"), 0);
        }
        let redone = narrative_extraction::narrative_extraction_redo_commit(
            &db,
            replay_payload(&commit, &format!("redo-{cycle}")),
        )?;
        assert_eq!(redone["status"], "redone");
        // 概要は採用時と同じ、版は Undo 後より前へ進む（同じ版の番号を別の内容に使わない）。
        let (summary, redone_version) = phase_summary_and_version(&db);
        assert_eq!(summary, marked);
        if previous.is_some() {
            assert_eq!(redone_version, version + 1);
        } else {
            // 作り直しの版は、作品の下限より後ろになる。
            assert!(redone_version > version, "{redone_version} <= {version}");
        }
        version = redone_version;
    }
    grimodex_db::codex_writes::agent_codex_mutate_impl(
        &db,
        phase_update_payload("edit-after-redo", version),
    )?;
    assert_eq!(phase_summary_and_version(&db), (marked, version + 1));
    Ok(())
}

#[test]
fn phase_summary_create_undo_redo_then_edit() -> anyhow::Result<()> {
    check_phase_summary_replay(None)
}

#[test]
fn phase_summary_patch_undo_redo_then_edit() -> anyhow::Result<()> {
    check_phase_summary_replay(Some(&marked_phase_summary("赤")))
}

#[test]
fn phase_summary_legacy_to_same_text_marked_undo_redo() -> anyhow::Result<()> {
    check_phase_summary_replay(Some("青"))
}

fn phase_delete_payload(
    request: &str,
    expected_version: i64,
) -> grimodex_db::codex_writes::AgentCodexMutationPayload {
    serde_json::from_value(json!({
        "operation": "phase.delete",
        "projectId": "project-1",
        "requestId": request,
        "sessionId": "sess-phase",
        "eventUid": format!("{request}-event"),
        "origin": "human",
        "surface": "manual",
        "phaseId": "phase-existing",
        "expectedVersion": expected_version,
    }))
    .expect("phase.delete payload")
}

/// Redo は、詳細の定義が採用時と同じ作品にあることを、採用の時と同じく確かめる。
#[test]
fn phase_redo_requires_detail_definitions_in_the_project() -> anyhow::Result<()> {
    let db = migrated_db();
    let (commit, version) = patch_a_phase_by_commit_then_undo(&db, "definition", true);
    db.with_conn(|conn| {
        Ok(conn.execute_batch(
            "INSERT INTO projects (id, title) VALUES ('project-other', 'Other');
             UPDATE codex_detail_definitions SET project_id = 'project-other'
              WHERE id = 'def-status';",
        )?)
    })?;
    let err = narrative_extraction::narrative_extraction_redo_commit(
        &db,
        replay_payload(&commit, "redo"),
    )
    .unwrap_err();
    assert!(err.to_string().contains("not found in project"), "{err}");
    assert_eq!(commit_status(&db, &commit), "undone");
    let live: i64 = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT version FROM codex_entry_phases WHERE id = 'phase-existing'",
            [],
            |row| row.get(0),
        )?)
    })?;
    assert_eq!(live, version);
    Ok(())
}

#[test]
fn phase_create_redo_requires_detail_definitions_in_the_project() -> anyhow::Result<()> {
    let db = migrated_db();
    seed_definition(&db, "def-status", "状態");
    db.execute(
        "INSERT INTO codex_entries (id, project_id) VALUES ('entry-existing', 'project-1')",
        &[],
        "run",
    )?;
    let kind = "codex.phase.create";
    let payload = json!({
        "phaseId":"phase-existing", "entryId":"entry-existing", "label":"新",
        "detailOverrides":[{ "definitionId":"def-status", "value":"新値" }]
    });
    let pairs = seed_approved_proposals(&db, "run-d", "set-d", &[(kind, payload.clone())]);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-d",
            "digest-d",
            "set-d",
            "run-d",
            vec![(pairs[0].0.clone(), pairs[0].1.clone(), kind.into(), payload)],
            vec![],
        ),
    );
    let commit = applied["commitId"].as_str().expect("commit id").to_owned();
    // 定義が同じ作品にある間は、Redo が通る（拒否の理由が作品だけであること）。
    narrative_extraction::narrative_extraction_undo_commit(&db, replay_payload(&commit, "undo-1"))?;
    narrative_extraction::narrative_extraction_redo_commit(&db, replay_payload(&commit, "redo-1"))?;
    assert_eq!(phase_rows(&db, "phase-existing"), 1);
    narrative_extraction::narrative_extraction_undo_commit(&db, replay_payload(&commit, "undo-2"))?;
    db.with_conn(|conn| {
        Ok(conn.execute_batch(
            "INSERT INTO projects (id, title) VALUES ('project-other', 'Other');
             UPDATE codex_detail_definitions SET project_id = 'project-other'
              WHERE id = 'def-status';",
        )?)
    })?;
    let err = narrative_extraction::narrative_extraction_redo_commit(
        &db,
        replay_payload(&commit, "redo-2"),
    )
    .unwrap_err();
    assert!(err.to_string().contains("not found in project"), "{err}");
    assert_eq!(phase_rows(&db, "phase-existing"), 0);
    assert_eq!(commit_status(&db, &commit), "undone");
    Ok(())
}

/// 作品の復元より古い採用の Redo は断り、何も変えない。
#[test]
fn redo_of_a_phase_commit_after_a_snapshot_restore_is_refused_and_changes_nothing(
) -> anyhow::Result<()> {
    for previous in [None, Some(marked_phase_summary("赤"))] {
        let db = migrated_db();
        let commit = apply_phase_summary(&db, previous.as_deref(), &marked_phase_summary("青"));
        narrative_extraction::narrative_extraction_undo_commit(
            &db,
            replay_payload(&commit, "undo"),
        )?;
        let before = previous.is_some().then(|| phase_summary_and_version(&db));
        snapshot_restore::restore_a_scene_after_snapshot(&db, "project-1", "sess-restore", "ph");
        assert_superseded_by_restore(
            narrative_extraction::narrative_extraction_redo_commit(
                &db,
                replay_payload(&commit, "redo"),
            ),
            "redo of a phase commit after the restore",
        );
        match before {
            Some(before) => assert_eq!(phase_summary_and_version(&db), before),
            None => assert_eq!(phase_rows(&db, "phase-existing"), 0),
        }
        assert_eq!(commit_status(&db, &commit), "undone");
    }
    Ok(())
}

/// Undo 後の版を控えた別の窓は、Redo と次の編集の後では、更新も削除もできない。
#[test]
fn phase_summary_redo_never_reuses_the_version_seen_after_undo() -> anyhow::Result<()> {
    use grimodex_db::codex_writes::agent_codex_mutate_impl;
    let db = migrated_db();
    let previous = marked_phase_summary("赤");
    let commit = apply_phase_summary(&db, Some(&previous), &marked_phase_summary("青"));
    narrative_extraction::narrative_extraction_undo_commit(&db, replay_payload(&commit, "undo"))?;
    let (_, stale) = phase_summary_and_version(&db);
    narrative_extraction::narrative_extraction_redo_commit(&db, replay_payload(&commit, "redo"))?;
    let (_, redone) = phase_summary_and_version(&db);
    agent_codex_mutate_impl(&db, phase_update_payload("edit-after-redo", redone))?;
    let live = phase_summary_and_version(&db);

    let update = agent_codex_mutate_impl(&db, phase_update_payload("stale-update", stale));
    assert!(update.is_err(), "a stale window must not update the phase");
    let delete = agent_codex_mutate_impl(&db, phase_delete_payload("stale-delete", stale));
    assert!(delete.is_err(), "a stale window must not delete the phase");
    assert_eq!(phase_summary_and_version(&db), live);
    // 今の版なら同じ形の更新と削除が通る（拒否の理由が版だけであること）。
    agent_codex_mutate_impl(&db, phase_update_payload("current-update", live.1))?;
    agent_codex_mutate_impl(&db, phase_delete_payload("current-delete", live.1 + 1))?;
    assert_eq!(phase_rows(&db, "phase-existing"), 0);
    Ok(())
}

#[test]
fn phase_summary_redo_create_refuses_reused_id() -> anyhow::Result<()> {
    let db = migrated_db();
    let commit = apply_phase_summary(&db, None, &marked_phase_summary("青"));
    narrative_extraction::narrative_extraction_undo_commit(&db, replay_payload(&commit, "undo"))?;
    db.execute(
        "INSERT INTO codex_entry_phases (id, entry_id, label, summary_override, version)
         VALUES ('phase-existing', 'entry-existing', '別', '別', 0)",
        &[],
        "run",
    )?;
    let err = narrative_extraction::narrative_extraction_redo_commit(
        &db,
        replay_payload(&commit, "redo"),
    )
    .unwrap_err();
    assert!(err.to_string().contains("already exists"), "{err}");
    assert_eq!(phase_summary_and_version(&db), ("別".into(), 0));
    assert_eq!(commit_status(&db, &commit), "undone");
    Ok(())
}

#[test]
fn phase_summary_existing_span_blocks_patch_replay() -> anyhow::Result<()> {
    for redo in [false, true] {
        let db = migrated_db();
        let commit = apply_phase_summary(&db, Some("青"), &marked_phase_summary("赤"));
        if redo {
            narrative_extraction::narrative_extraction_undo_commit(
                &db,
                replay_payload(&commit, "undo"),
            )?;
        }
        let before = phase_summary_and_version(&db);
        db.execute(
            "INSERT INTO authorship_spans (id, codex_entry_id, phase_id, from_pos, to_pos, source)
             VALUES ('span', 'entry-existing', 'phase-existing', 0, 1, 'human')",
            &[],
            "run",
        )?;
        let replay = replay_payload(&commit, "replay");
        let err = if redo {
            narrative_extraction::narrative_extraction_redo_commit(&db, replay)
        } else {
            narrative_extraction::narrative_extraction_undo_commit(&db, replay)
        }
        .unwrap_err();
        assert!(
            err.to_string().contains("NEX_UNDO_EXTERNAL_DEPENDENCY"),
            "{err}"
        );
        assert_eq!(phase_summary_and_version(&db), before);
    }
    Ok(())
}

#[test]
fn phase_summary_redo_patch_refuses_mark_only_change() -> anyhow::Result<()> {
    let db = migrated_db();
    let commit = apply_phase_summary(&db, Some("青"), &marked_phase_summary("赤"));
    narrative_extraction::narrative_extraction_undo_commit(&db, replay_payload(&commit, "undo"))?;
    let other = marked_phase_summary("青");
    db.execute(
        "UPDATE codex_entry_phases SET summary_override = ? WHERE id = 'phase-existing'",
        &[json!(other)],
        "run",
    )?;
    let err = narrative_extraction::narrative_extraction_redo_commit(
        &db,
        replay_payload(&commit, "redo"),
    )
    .unwrap_err();
    assert!(err.to_string().contains("NEX_COMMIT_PHASE_EDITED"), "{err}");
    assert_eq!(phase_summary_and_version(&db), (other, 4));
    assert_eq!(commit_status(&db, &commit), "undone");
    Ok(())
}

#[test]
fn phase_summary_redo_patch_checks_version_and_children() -> anyhow::Result<()> {
    let db = migrated_db();
    let (commit, version) = patch_a_phase_by_commit_then_undo(&db, "conflict", true);
    for change in [
        "UPDATE codex_entry_phases SET version = version + 1",
        "UPDATE codex_entry_phases SET version = version - 1; \
         UPDATE codex_phase_detail_overrides SET value = '別値'",
    ] {
        db.with_conn(|conn| Ok(conn.execute_batch(change)?))?;
        let err = narrative_extraction::narrative_extraction_redo_commit(
            &db,
            replay_payload(&commit, "redo"),
        )
        .unwrap_err();
        assert!(err.to_string().contains("NEX_COMMIT_PHASE_EDITED"), "{err}");
        assert_eq!(commit_status(&db, &commit), "undone");
    }
    db.with_conn(|conn| {
        let live: (i64, String) = conn.query_row(
            "SELECT version, value FROM codex_entry_phases p
             JOIN codex_phase_detail_overrides d ON d.phase_id = p.id WHERE p.id = 'phase-existing'",
            [], |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(live, (version, "別値".into()));
        Ok(())
    })
}

fn delete_scene(db: &Database, scene_id: &str) {
    grimodex_db::domain_writes::tree_node_delete(
        db,
        grimodex_db::domain_writes::TreeNodeDeletePayload {
            project_id: "project-1".to_string(),
            request_id: uuid::Uuid::new_v4().to_string(),
            session_id: "sess-phase".to_string(),
            event_uid: uuid::Uuid::new_v4().to_string(),
            origin: grimodex_db::narrative_extraction::change_feed::NarrativeChangeOrigin::Human,
            original_transaction_id: None,
            undo_journal_id: None,
            node_id: scene_id.to_string(),
            canonical_payload: None,
        },
    )
    .expect("delete the scene");
}

/// NIR の commit で作った、anchor つきの phase。その anchor のシーンを削除した後でも、commit を Undo できること。
/// シーンの削除は phase の anchor を NULL にし、その事象を台帳に残す。Undo の事象の before が
/// journal の写し（anchor あり）のままだと、台帳の head と食い違って Undo が拒否される。
#[test]
fn undo_of_a_phase_create_commit_after_its_anchor_scene_was_deleted() {
    let db = migrated_db();
    db.execute(
        "INSERT INTO codex_entries
            (id, project_id, type, name, aliases, summary, content, parent_id, version, created_at, updated_at)
         VALUES ('entry-existing', 'project-1', 'character', 'Existing', '[]', '', '{}', NULL, 1, 't', 't')",
        &[],
        "run",
    )
    .unwrap();
    db.execute(
        "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order, version)
         VALUES ('scene-a', 'project-1', 'scene', 'Scene A', 'a0', 1)",
        &[],
        "run",
    )
    .unwrap();
    let create = json!({
        "phaseId": "phase-anchored",
        "entryId": "entry-existing",
        "anchorNodeId": "scene-a",
        "label": "Anchored",
        "detailOverrides": [],
    });
    let pairs = seed_approved_proposals(
        &db,
        "run-anchor",
        "set-anchor",
        &[("codex.phase.create", create.clone())],
    );
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-anchor",
            "digest-anchor",
            "set-anchor",
            "run-anchor",
            vec![(
                pairs[0].0.clone(),
                pairs[0].1.clone(),
                "codex.phase.create".to_string(),
                create,
            )],
            vec![],
        ),
    );
    assert_eq!(applied["status"], "applied");
    let commit_id = applied["commitId"].as_str().unwrap().to_string();
    delete_scene(&db, "scene-a");
    let undone = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        replay_payload(&commit_id, "anchor-undo"),
    )
    .expect("undo the phase create commit after its anchor scene was deleted");
    assert_eq!(undone["status"], "undone");
    assert_eq!(phase_rows(&db, "phase-anchored"), 0);
}
