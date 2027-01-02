#[path = "support/codex_fts.rs"]
mod codex_fts;
#[path = "../test-support/adapter.rs"]
mod test_support;

use grimodex_core::summary_document::{summary_doc_from_plain, summary_plain};
use grimodex_db::narrative_extraction::{
    self, AppendDecisionPayload, AppendRevisionPayload, ApplyCommitPayload, CommitApplicationRef,
    CommitOperation, CreateRunPayload, CreateTaskSeed, EntityBindingSeed, GetCommitStatusPayload,
    ListResumableRunsPayload, PrepareCommitPayload, ProposalSeed, ReviseAndDecidePayload,
    RunRefPayload, SaveProposalSetPayload, UndoCommitPayload,
};
use grimodex_db::structure_health::{
    apply_health_decision_in_tx, read_health_finding, record_health_change_in_tx, DecisionOutcome,
    HealthBasis, HealthChange, HealthDecision, HealthSubject,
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
        "schemaVersion": 1,
        "runId": run_id,
        "taskId": task_id,
        "reconcilerId": "test.reconciler",
        "reconcilerVersion": "1.0.0",
        "proposalSchemaId": "narrative.test",
        "proposalSchemaVersion": "1",
        "sourceBasis": [{"sourceKind":"snapshot-document","sourceKey":source_key,"revisionToken":"revision-1"}],
        "evidenceSet": [],
        "readSet": read_set,
        "readSetDigest": format!("sha256:{}", narrative_extraction::digest_plan(&read_set)),
        "changeKind": "add"
    })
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
            proposal_id: Some(format!("{proposal_set_id}-prop-{index}")),
            proposal_key: format!("{proposal_set_id}-key-{index}"),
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

fn relation_create(
    relation_id: &str,
    subject: &str,
    object: &str,
    semantic_key: Option<&str>,
) -> Value {
    let mut payload = json!({
        "relationId": relation_id,
        "subjectEntityId": subject,
        "objectEntityId": object,
        "relationType": "friend",
        "directionality": "symmetric",
        "forwardLabel": "友人",
        "inverseLabel": "友人"
    });
    if let Some(key) = semantic_key {
        payload["semanticKey"] = Value::String(key.to_string());
    }
    payload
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
        session_id: "sess-codex".to_string(),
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

fn codex_review_envelope(review_payload: Value, kind: &str, operation_payload: Value) -> Value {
    json!({
        "version": 1,
        "reviewPayload": review_payload,
        "compiledOperation": {
            "kind": kind,
            "payload": operation_payload
        }
    })
}

fn seed_single_codex_proposal(
    db: &Database,
    run_id: &str,
    proposal_set_id: &str,
    proposal_id: &str,
    kind: &str,
    payload: Value,
) -> (String, String) {
    narrative_extraction::narrative_extraction_create_run(
        db,
        CreateRunPayload {
            run_id: Some(run_id.to_string()),
            project_id: "project-1".to_string(),
            surface_path_id: "codex.extract".to_string(),
            scope_json: json!({}),
            spec_json: json!({ "domain": "codex" }),
            spec_digest: format!("spec-{run_id}"),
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

    let saved = narrative_extraction::narrative_extraction_save_proposal_set(
        db,
        SaveProposalSetPayload {
            run_id: run_id.to_string(),
            project_id: "project-1".to_string(),
            proposal_set_id: Some(proposal_set_id.to_string()),
            set_kind: "codex.extract.review@1".to_string(),
            summary_json: None,
            proposals: vec![ProposalSeed {
                proposal_id: Some(proposal_id.to_string()),
                proposal_key: format!("{proposal_id}-key"),
                kind: kind.to_string(),
                payload_json: payload,
                reconciliation_envelope: Some(test_envelope(run_id, &format!("{run_id}-task"))),
            }],
        },
    )
    .expect("save proposal set");

    let proposal = &saved["proposals"][0];
    (
        proposal["proposalId"].as_str().unwrap().to_string(),
        proposal["revisionId"].as_str().unwrap().to_string(),
    )
}

fn ops_from_pairs(
    pairs: &[(String, String)],
    items: &[(&str, Value)],
) -> Vec<(String, String, String, Value)> {
    pairs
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
        .collect()
}

#[test]
fn two_entries_and_relation_atomic_commit() {
    let db = migrated_db();
    let items = [
        (
            "codex.entry.create",
            entry_create("entry-a", "Alice", "ent:alice"),
        ),
        (
            "codex.entry.create",
            entry_create("entry-b", "Bob", "ent:bob"),
        ),
        (
            "codex.relation.create",
            relation_create("rel-1", "ent:alice", "ent:bob", None),
        ),
    ];
    let pairs = seed_approved_proposals(&db, "run-codex-1", "set-codex-1", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-codex-1",
            "digest-codex-1",
            "set-codex-1",
            "run-codex-1",
            ops_from_pairs(&pairs, &items),
            vec![],
        ),
    );
    assert_eq!(applied["status"], "applied");
    assert_eq!(applied["created"].as_array().unwrap().len(), 3);
    assert_eq!(
        applied["entityBindings"]["ent:alice"]["codexEntryId"],
        "entry-a"
    );
    assert_eq!(applied["entityBindings"]["ent:bob"]["source"], "created");

    let entry_count: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row("SELECT COUNT(*) FROM codex_entries", [], |r| r.get(0))?)
        })
        .unwrap();
    let relation_count: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row("SELECT COUNT(*) FROM codex_relations", [], |r| r.get(0))?)
        })
        .unwrap();
    assert_eq!(entry_count, 2);
    assert_eq!(relation_count, 1);
}

#[test]
fn relation_failure_rolls_back_entries() {
    let db = migrated_db();
    let items = [
        (
            "codex.entry.create",
            entry_create("entry-a2", "Alice", "ent:alice"),
        ),
        (
            "codex.entry.create",
            entry_create("entry-b2", "Bob", "ent:bob"),
        ),
        (
            "codex.relation.create",
            relation_create("rel-bad", "ent:alice", "ent:alice", None),
        ),
    ];
    let pairs = seed_approved_proposals(&db, "run-codex-2", "set-codex-2", &items);
    let err = prepare_then_apply(
        &db,
        build_prepare(
            "req-codex-fail",
            "digest-codex-fail",
            "set-codex-2",
            "run-codex-2",
            ops_from_pairs(&pairs, &items),
            vec![],
        ),
    )
    .expect_err("should fail");
    assert!(err.to_string().contains("NEX_CODEX_SELF_RELATION"));

    let entry_count: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row("SELECT COUNT(*) FROM codex_entries", [], |r| r.get(0))?)
        })
        .unwrap();
    assert_eq!(entry_count, 0);
}

#[test]
fn change_feed_failure_rolls_back_domain_and_canonical_event() {
    let db = migrated_db();
    let items = [(
        "codex.entry.create",
        entry_create("entry-feed-fail", "Rollback", "ent:feed-fail"),
    )];
    let pairs = seed_approved_proposals(&db, "run-feed-fail", "set-feed-fail", &items);
    let prepare = build_prepare(
        "req-feed-fail",
        "digest-feed-fail",
        "set-feed-fail",
        "run-feed-fail",
        ops_from_pairs(&pairs, &items),
        vec![],
    );
    enable_manual_apply(&db);
    let prepared = narrative_extraction::narrative_extraction_prepare_commit(&db, prepare.clone())
        .expect("prepare");
    let before_change_events: i64 = db
        .with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER test_reject_narrative_change_event
                 BEFORE INSERT ON narrative_change_events
                 BEGIN
                   SELECT RAISE(ABORT, 'TEST_CHANGE_FEED_APPEND_FAILED');
                 END;",
            )?;
            Ok(conn.query_row("SELECT COUNT(*) FROM change_events", [], |row| row.get(0))?)
        })
        .expect("install feed failpoint");

    let error = narrative_extraction::narrative_extraction_apply_commit(
        &db,
        ApplyCommitPayload {
            project_id: prepare.project_id,
            prepared_commit_id: prepared["preparedCommitId"].as_str().unwrap().to_string(),
            request_id: prepare.request_id,
            session_id: prepare.session_id,
            expected_version: prepared["version"].as_i64(),
        },
    )
    .expect_err("feed append must fail the whole commit");
    assert!(
        error.to_string().contains("TEST_CHANGE_FEED_APPEND_FAILED"),
        "unexpected error: {error}"
    );

    db.with_conn(|conn| {
        let commit_status: String = conn.query_row(
            "SELECT status FROM narrative_apply_commits WHERE id = ?1",
            [prepared["preparedCommitId"].as_str().unwrap()],
            |row| row.get(0),
        )?;
        assert_eq!(commit_status, "failed");
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM codex_entries", [], |row| row
                .get::<_, i64>(0))?,
            0
        );
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM narrative_proposal_applications",
                [],
                |row| row.get::<_, i64>(0)
            )?,
            0
        );
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM narrative_change_transactions",
                [],
                |row| row.get::<_, i64>(0)
            )?,
            0
        );
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM narrative_change_events", [], |row| {
                row.get::<_, i64>(0)
            })?,
            0
        );
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM change_events", [], |row| row
                .get::<_, i64>(0))?,
            before_change_events
        );
        Ok(())
    })
    .expect("verify atomic rollback");
}

#[test]
fn patch_create_and_relation_atomic() {
    let db = migrated_db();
    db.execute(
        "INSERT INTO codex_entries
            (id, project_id, type, name, aliases, summary, content, parent_id, version, created_at, updated_at)
         VALUES (?, 'project-1', 'character', 'Existing', '[]', '', '{}', NULL, 3, 't', 't')",
        &[Value::String("entry-existing".to_string())],
        "run",
    )
    .expect("seed existing");

    let items = [
        (
            "codex.entry.patch",
            json!({
                "entryId": "entry-existing",
                "baseVersion": 3,
                "aliases": { "kind": "set", "values": ["灰の目"] },
                "summary": { "kind": "fill-if-empty", "value": "監察官" },
                "name": { "kind": "leave" },
                "typeSlug": { "kind": "leave" },
                "parentId": { "kind": "leave" },
                "narrativeEntityId": "ent:existing"
            }),
        ),
        (
            "codex.entry.create",
            entry_create("entry-new", "Belka", "ent:belka"),
        ),
        (
            "codex.relation.create",
            relation_create("rel-2", "ent:existing", "ent:belka", None),
        ),
    ];
    let pairs = seed_approved_proposals(&db, "run-codex-3", "set-codex-3", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-codex-3",
            "digest-codex-3",
            "set-codex-3",
            "run-codex-3",
            ops_from_pairs(&pairs, &items),
            vec![EntityBindingSeed {
                narrative_entity_id: "ent:existing".to_string(),
                codex_entry_id: "entry-existing".to_string(),
                source: "existing".to_string(),
            }],
        ),
    );
    assert_eq!(applied["status"], "applied");

    db.with_conn(|conn| {
        let (aliases, summary, version): (String, String, i64) = conn.query_row(
            "SELECT aliases, summary, version FROM codex_entries WHERE id = 'entry-existing'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        assert!(aliases.contains("灰の目"));
        assert_eq!(summary, summary_doc_from_plain("監察官"));
        assert_eq!(version, 4);
        Ok(())
    })
    .unwrap();
}

#[test]
fn semantic_duplicate_relation_is_rejected() {
    let db = migrated_db();
    db.execute(
        "INSERT INTO codex_entries
            (id, project_id, type, name, aliases, summary, content, parent_id, version, created_at, updated_at)
         VALUES (?, 'project-1', 'character', 'A', '[]', '', '{}', NULL, 1, 't', 't')",
        &[Value::String("entry-a".to_string())],
        "run",
    )
    .unwrap();
    db.execute(
        "INSERT INTO codex_entries
            (id, project_id, type, name, aliases, summary, content, parent_id, version, created_at, updated_at)
         VALUES (?, 'project-1', 'character', 'B', '[]', '', '{}', NULL, 1, 't', 't')",
        &[Value::String("entry-b".to_string())],
        "run",
    )
    .unwrap();

    let key = "s\tproject-1\tentry-a\tentry-b\tfriend\t友人";
    db.execute(
        "INSERT INTO codex_relations
            (id, project_id, from_codex_id, to_codex_id, relation_type, label,
             directionality, inverse_label, semantic_key, version, created_at, updated_at)
         VALUES ('rel-old', 'project-1', 'entry-a', 'entry-b', 'friend', '友人',
                 'symmetric', '友人', ?, 1, 't', 't')",
        &[Value::String(key.to_string())],
        "run",
    )
    .unwrap();

    let items = [(
        "codex.relation.create",
        json!({
            "relationId": "rel-new",
            "fromCodexId": "entry-a",
            "toCodexId": "entry-b",
            "relationType": "friend",
            "directionality": "symmetric",
            "forwardLabel": "友人",
            "inverseLabel": "友人",
            "semanticKey": key
        }),
    )];
    let pairs = seed_approved_proposals(&db, "run-codex-4", "set-codex-4", &items);
    let err = prepare_then_apply(
        &db,
        build_prepare(
            "req-dup",
            "digest-dup",
            "set-codex-4",
            "run-codex-4",
            ops_from_pairs(&pairs, &items),
            vec![],
        ),
    )
    .expect_err("duplicate");
    assert!(err
        .to_string()
        .contains("NEX_CODEX_RELATION_SEMANTIC_DUPLICATE"));
}

#[test]
fn commit_map_conflict_and_payload_mismatch_are_rejected() {
    let db = migrated_db();
    db.execute(
        "INSERT INTO codex_entries
            (id, project_id, type, name, aliases, summary, content, parent_id, version, created_at, updated_at)
         VALUES (?, 'project-1', 'character', 'A', '[]', '', '{}', NULL, 1, 't', 't')",
        &[Value::String("entry-a".to_string())],
        "run",
    )
    .unwrap();
    db.execute(
        "INSERT INTO codex_entries
            (id, project_id, type, name, aliases, summary, content, parent_id, version, created_at, updated_at)
         VALUES (?, 'project-1', 'character', 'B', '[]', '', '{}', NULL, 1, 't', 't')",
        &[Value::String("entry-b".to_string())],
        "run",
    )
    .unwrap();

    let items = [(
        "codex.relation.create",
        json!({
            "relationId": "rel-map",
            "subjectEntityId": "ent:a",
            "objectEntityId": "ent:b",
            "fromCodexId": "entry-a",
            "toCodexId": "entry-wrong",
            "relationType": "friend",
            "directionality": "symmetric",
            "forwardLabel": "友人",
            "inverseLabel": "友人"
        }),
    )];
    let pairs = seed_approved_proposals(&db, "run-codex-map", "set-codex-map", &items);
    let err = prepare_then_apply(
        &db,
        build_prepare(
            "req-map",
            "digest-map",
            "set-codex-map",
            "run-codex-map",
            ops_from_pairs(&pairs, &items),
            vec![
                EntityBindingSeed {
                    narrative_entity_id: "ent:a".to_string(),
                    codex_entry_id: "entry-a".to_string(),
                    source: "existing".to_string(),
                },
                EntityBindingSeed {
                    narrative_entity_id: "ent:b".to_string(),
                    codex_entry_id: "entry-b".to_string(),
                    source: "existing".to_string(),
                },
            ],
        ),
    )
    .expect_err("endpoint mismatch");
    assert!(err.to_string().contains("NEX_COMMIT_MAP_ENDPOINT_MISMATCH"));

    // Conflicting seed bindings for the same NarrativeEntityId.
    let items2 = [(
        "codex.relation.create",
        relation_create("rel-conflict", "ent:a", "ent:b", None),
    )];
    let pairs2 = seed_approved_proposals(&db, "run-codex-conflict", "set-codex-conflict", &items2);
    let err2 = prepare_then_apply(
        &db,
        build_prepare(
            "req-conflict",
            "digest-conflict",
            "set-codex-conflict",
            "run-codex-conflict",
            ops_from_pairs(&pairs2, &items2),
            vec![
                EntityBindingSeed {
                    narrative_entity_id: "ent:a".to_string(),
                    codex_entry_id: "entry-a".to_string(),
                    source: "existing".to_string(),
                },
                EntityBindingSeed {
                    narrative_entity_id: "ent:a".to_string(),
                    codex_entry_id: "entry-b".to_string(),
                    source: "existing".to_string(),
                },
                EntityBindingSeed {
                    narrative_entity_id: "ent:b".to_string(),
                    codex_entry_id: "entry-b".to_string(),
                    source: "existing".to_string(),
                },
            ],
        ),
    )
    .expect_err("map conflict");
    assert!(err2.to_string().contains("NEX_COMMIT_MAP_CONFLICT"));
}

#[test]
fn revision_payload_mismatch_is_rejected() {
    let db = migrated_db();
    let seeded = [(
        "codex.entry.create",
        entry_create("entry-seed", "Seed", "ent:seed"),
    )];
    let pairs = seed_approved_proposals(&db, "run-codex-mismatch", "set-codex-mismatch", &seeded);
    let mismatched = vec![(
        pairs[0].0.clone(),
        pairs[0].1.clone(),
        "codex.entry.create".to_string(),
        entry_create("entry-other", "Other", "ent:other"),
    )];
    let err = prepare_then_apply(
        &db,
        build_prepare(
            "req-mismatch",
            "digest-mismatch",
            "set-codex-mismatch",
            "run-codex-mismatch",
            mismatched,
            vec![],
        ),
    )
    .expect_err("payload mismatch");
    assert!(err.to_string().contains("NEX_PROPOSAL_PAYLOAD_MISMATCH"));
}

fn applied_relation() -> (Database, String) {
    let db = migrated_db();
    let items = [
        ("codex.entry.create", entry_create("entry-u1", "A", "ent:a")),
        ("codex.entry.create", entry_create("entry-u2", "B", "ent:b")),
        (
            "codex.relation.create",
            relation_create("rel-u", "ent:a", "ent:b", None),
        ),
    ];
    let pairs = seed_approved_proposals(&db, "run-codex-5", "set-codex-5", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-undo-codex",
            "digest-undo-codex",
            "set-codex-5",
            "run-codex-5",
            ops_from_pairs(&pairs, &items),
            vec![],
        ),
    );
    let commit_id = applied["commitId"].as_str().unwrap().to_string();
    (db, commit_id)
}

fn write_classification(db: &Database, source: &str, category: Option<&str>) -> anyhow::Result<()> {
    use grimodex_db::codex_writes::renderer_codex_mutate_impl;
    let version = db.execute(
        "SELECT version FROM codex_relations WHERE id='rel-u'",
        &[],
        "all",
    )?[0]["version"]
        .clone();
    let context = json!({
        "requestId":uuid::Uuid::new_v4().to_string(),"eventUid":uuid::Uuid::new_v4().to_string(),
        "origin":"human","authorityRoute":"human-direct","caller":"human-ui",
        "controls":["runtime-policy","actor-context","typed-writer","occ","change-event","change-feed"]
    });
    let result = renderer_codex_mutate_impl(
        db,
        serde_json::from_value(json!({
            "operation":"relation.category.set","projectId":"project-1","sessionId":"sess",
            "origin":"human","surface":"manual","requestId":context["requestId"],"eventUid":context["eventUid"],
            "source":source,"items":[{"id":"rel-u","category":category,"baseVersion":version}]
        }))?,
        serde_json::from_value(context)?,
    )?;
    assert_eq!(result, json!({"appliedIds":["rel-u"],"skippedIds":[]}));
    Ok(())
}

fn classification_replay(db: &Database, commit: &str, undo: bool) -> anyhow::Result<()> {
    let payload = UndoCommitPayload {
        project_id: "project-1".into(),
        session_id: "sess".into(),
        surface: None,
        commit_id: Some(commit.into()),
        request_id: Some(uuid::Uuid::new_v4().to_string()),
    };
    if undo {
        assert_eq!(
            narrative_extraction::narrative_extraction_undo_commit(db, payload)?["status"],
            "undone"
        );
    } else {
        assert_eq!(
            narrative_extraction::narrative_extraction_redo_commit(db, payload)?["status"],
            "redone"
        );
        assert!(db.execute("SELECT id FROM codex_relations WHERE (category IS NULL) <> (category_source IS NULL) OR category=''",&[],"all")?.is_empty());
    }
    Ok(())
}

fn assert_classification(
    db: &Database,
    name: Option<&str>,
    source: Option<&str>,
) -> anyhow::Result<()> {
    let rows = db.execute(
        "SELECT category,category_source FROM codex_relations WHERE id='rel-u'",
        &[],
        "all",
    )?;
    assert_eq!(
        json!(rows),
        json!([{"category":name,"category_source":source}])
    );
    Ok(())
}

#[test]
fn relation_category_preserves_extraction_evidence_authority_and_contributions(
) -> anyhow::Result<()> {
    use narrative_extraction::codex_relation_extraction_record::codex_relation_extraction_record_ids;
    let (db, _) = applied_relation();
    let evidence = || -> anyhow::Result<_> {
        Ok((
            db.with_conn(|conn| codex_relation_extraction_record_ids(conn,"project-1"))?,
            db.execute("SELECT * FROM narrative_field_authority ORDER BY entity_kind,entity_id,field_path",&[],"all")?,
            db.execute("SELECT * FROM narrative_application_contributions WHERE target_object_identity='codex-relation:rel-u' ORDER BY field_path",&[],"all")?,
        ))
    };
    let before = evidence()?;
    assert_eq!(before.0, ["rel-u"]);
    assert!(!before.2.is_empty());
    write_classification(&db, "ai", Some("友人"))?;
    assert_eq!(evidence()?, before);
    write_classification(&db, "human", Some("家族"))?;
    assert_eq!(evidence()?, before);
    Ok(())
}

#[test]
fn relation_category_replay_keeps_latest_pair_and_feed_lineage() -> anyhow::Result<()> {
    for source in ["ai", "human"] {
        let (db, commit) = applied_relation();
        for (name, author) in [
            (Some("友人"), source),
            (Some("仲間"), "human"),
            (None, "human"),
        ] {
            write_classification(&db, author, name)?;
            classification_replay(&db, &commit, true)?;
            let raw = db.execute(
                "SELECT after_json FROM narrative_commit_journals WHERE commit_id=?1",
                &[json!(commit)],
                "all",
            )?;
            let journal: Value = serde_json::from_str(raw[0]["after_json"].as_str().unwrap())?;
            let entity = journal["entities"]
                .as_array()
                .unwrap()
                .iter()
                .find(|e| e["entityId"] == "rel-u")
                .unwrap();
            assert_eq!(entity.get("relationCategory").is_some(), name.is_some());
            for key in ["snapshot", "beforeSnapshot"] {
                assert!(entity[key].get("category").is_none());
                assert!(entity[key].get("categorySource").is_none());
            }
            classification_replay(&db, &commit, false)?;
            assert_classification(&db, name, name.map(|_| author))?;
        }
        classification_replay(&db, &commit, true)?;
    }
    Ok(())
}

#[test]
fn relation_category_replay_normalizes_valid_pairs_and_accepts_legacy_journals(
) -> anyhow::Result<()> {
    let (db, commit) = applied_relation();
    for (pair, expected) in [
        (None, None),
        (Some(json!({"category":"友人"})), None),
        (Some(json!({"categorySource":"human"})), None),
        (
            Some(json!({"category":"友人","categorySource":"other"})),
            None,
        ),
        (Some(json!({"category":"　 ","categorySource":"ai"})), None),
        (
            Some(json!({"category":"あ".repeat(41),"categorySource":"ai"})),
            None,
        ),
        (
            Some(json!({"category":"a\u{200b}b","categorySource":"ai"})),
            None,
        ),
        (
            Some(json!({"category":" か\u{3099} ","categorySource":"ai"})),
            Some("が"),
        ),
    ] {
        classification_replay(&db, &commit, true)?;
        edit_commit_entity(&db, &commit, "codex_relation", "rel-u", |entity| {
            if let Some(value) = pair {
                entity["relationCategory"] = value;
            } else {
                entity.as_object_mut().unwrap().remove("relationCategory");
            }
        });
        classification_replay(&db, &commit, false)?;
        assert_classification(&db, expected, expected.map(|_| "ai"))?;
    }
    Ok(())
}

#[test]
fn undo_deletes_relation_before_entries() {
    let (db, commit_id) = applied_relation();
    let subjects = || {
        [
            HealthSubject::GenericSurface("entry-u1"),
            HealthSubject::UnsupportedRelation("rel-u"),
        ]
    };
    let present = || {
        HealthChange::Present(HealthBasis {
            detector_version: "detector-1",
            reason_code: "reason-zefa",
            facts: &["fact-kivu"],
        })
    };
    let confirmed = db
        .with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            let lineage = grimodex_db::read_db_clock(&tx)?.lineage;
            let mut confirmed = Vec::new();
            for subject in subjects() {
                let id = record_health_change_in_tx(&tx, "project-1", subject, present(), 100)?;
                let opened = read_health_finding(&tx, "project-1", &id, 100)?.unwrap();
                let version = opened.finding.version + 1;
                assert_eq!(
                    apply_health_decision_in_tx(
                        &tx,
                        "project-1",
                        &id,
                        opened.finding.version,
                        &lineage,
                        HealthDecision::Confirm,
                        101,
                    )?,
                    DecisionOutcome::Applied { version }
                );
                confirmed.push((id, version));
            }
            tx.commit()?;
            Ok(confirmed)
        })
        .expect("confirm the entry and relation findings");

    let schema20_undone = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        UndoCommitPayload {
            project_id: "project-1".to_string(),
            session_id: "sess".to_string(),
            surface: None,
            commit_id: Some(commit_id.clone()),
            request_id: Some("schema20-initial-undo".to_string()),
        },
    )
    .expect("initial undo");
    assert_eq!(schema20_undone["status"], "undone");
    db.with_conn(|conn| {
        for (id, version) in &confirmed {
            let resolved = read_health_finding(conn, "project-1", id, 102)?.unwrap();
            assert_eq!(resolved.finding.state, "resolved");
            assert_eq!(resolved.finding.version, version + 1);
            assert_eq!(resolved.finding.disposition, None);
            assert_eq!(resolved.history[0].change_kind, "resolved");
        }
        Ok(())
    })
    .expect("findings resolved by extraction undo");

    // Simulate a SCHEMA 20 commit that was already undone before 20→21. Its
    // receipt changeEventUid points at the latest Undo event, while the root
    // apply event remains in the canonical ledger. Redo must recover that
    // root by commit identity instead of treating the receipt UID as apply.
    db.with_conn(|conn| {
        conn.execute(
            "DELETE FROM narrative_change_transactions WHERE commit_id = ?1",
            [&commit_id],
        )?;
        conn.execute(
            "UPDATE narrative_apply_commits
                SET receipt_json = json_remove(
                    receipt_json,
                    '$.maintenanceTransactionId',
                    '$.maintenanceOriginalTransactionId',
                    '$.maintenanceEventIds'
                )
              WHERE id = ?1",
            [&commit_id],
        )?;
        Ok(())
    })
    .expect("simulate pre-feed already-undone commit");

    let redone = narrative_extraction::narrative_extraction_redo_commit(
        &db,
        UndoCommitPayload {
            project_id: "project-1".to_string(),
            session_id: "sess".to_string(),
            surface: None,
            commit_id: Some(commit_id.clone()),
            request_id: Some("schema20-redo".to_string()),
        },
    )
    .expect("redo");
    assert_eq!(redone["status"], "redone");
    db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        for (subject, (confirmed_id, version)) in subjects().into_iter().zip(confirmed) {
            let id = record_health_change_in_tx(&tx, "project-1", subject, present(), 103)?;
            assert_eq!(id, confirmed_id);
            let reopened = read_health_finding(&tx, "project-1", &id, 103)?.unwrap();
            assert_eq!(reopened.finding.state, "active");
            assert_eq!(reopened.finding.version, version + 2);
            assert_eq!(reopened.finding.disposition, None);
            assert_eq!(reopened.history[0].change_kind, "recurred");
        }
        tx.commit()?;
        Ok(())
    })
    .expect("same ID and basis recur without the old decision");

    let undone_again = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        UndoCommitPayload {
            project_id: "project-1".to_string(),
            session_id: "sess".to_string(),
            surface: None,
            commit_id: Some(commit_id.clone()),
            request_id: Some("schema20-second-undo".to_string()),
        },
    )
    .expect("second undo");
    assert_eq!(undone_again["status"], "undone");

    let entry_count: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row("SELECT COUNT(*) FROM codex_entries", [], |r| r.get(0))?)
        })
        .unwrap();
    let relation_count: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row("SELECT COUNT(*) FROM codex_relations", [], |r| r.get(0))?)
        })
        .unwrap();
    assert_eq!(entry_count, 0);
    assert_eq!(relation_count, 0);

    let feed_rows: Vec<(String, Option<String>, String, String)> = db
        .with_conn(|conn| {
            let mut statement = conn.prepare(
                "SELECT t.id, t.original_transaction_id, t.cause_kind, e.mutation_kind
                   FROM narrative_change_transactions t
                   INNER JOIN narrative_change_events e
                     ON e.project_id = t.project_id AND e.transaction_id = t.id
                  WHERE t.project_id = 'project-1' AND t.commit_id = ?1
                  ORDER BY t.source_change_event_sequence, e.event_ordinal",
            )?;
            let rows = statement
                .query_map([&commit_id], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .expect("read maintenance feed");
    assert_eq!(
        feed_rows.len(),
        12,
        "historical forward/undo plus new redo/undo x three entities"
    );
    let forward_transaction_id = feed_rows[0].0.as_str();
    let expectations = [
        (0..3, ("forward", "create"), None),
        (3..6, ("undo", "delete"), Some(forward_transaction_id)),
        (6..9, ("redo", "restore"), Some(forward_transaction_id)),
        (9..12, ("undo", "delete"), Some(forward_transaction_id)),
    ];
    for (index, expected, expected_origin) in expectations {
        for row in &feed_rows[index] {
            assert_eq!(row.2, expected.0);
            assert_eq!(row.3, expected.1);
            assert_eq!(row.1.as_deref(), expected_origin);
        }
    }
}

#[test]
fn external_dependency_blocks_undo() {
    let db = migrated_db();
    let items = [
        (
            "codex.entry.create",
            entry_create("entry-x1", "X1", "ent:x1"),
        ),
        (
            "codex.entry.create",
            entry_create("entry-x2", "X2", "ent:x2"),
        ),
    ];
    let pairs = seed_approved_proposals(&db, "run-codex-6", "set-codex-6", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-ext",
            "digest-ext",
            "set-codex-6",
            "run-codex-6",
            ops_from_pairs(&pairs, &items),
            vec![],
        ),
    );
    let commit_id = applied["commitId"].as_str().unwrap().to_string();

    // Human adds an external relation after commit.
    db.execute(
        "INSERT INTO codex_relations
            (id, project_id, from_codex_id, to_codex_id, relation_type, label,
             directionality, inverse_label, semantic_key, version, created_at, updated_at)
         VALUES ('rel-ext', 'project-1', 'entry-x1', 'entry-x2', 'enemy', '敵',
                 'symmetric', '敵', 's\tproject-1\tentry-x1\tentry-x2\tenemy\t敵', 1, 't', 't')",
        &[],
        "run",
    )
    .expect("external relation");

    let err = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        UndoCommitPayload {
            project_id: "project-1".to_string(),
            session_id: "sess".to_string(),
            surface: None,
            commit_id: Some(commit_id),
            request_id: Some("codex-external-relation-undo".to_string()),
        },
    )
    .expect_err("external dep");
    assert!(err.to_string().contains("NEX_UNDO_EXTERNAL_DEPENDENCY"));

    let entry_count: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row("SELECT COUNT(*) FROM codex_entries", [], |r| r.get(0))?)
        })
        .unwrap();
    assert_eq!(entry_count, 2);
}

#[test]
fn external_tag_dependency_blocks_undo() {
    let db = migrated_db();
    let items = [(
        "codex.entry.create",
        entry_create("entry-tag", "Tagged", "ent:tag"),
    )];
    let pairs = seed_approved_proposals(&db, "run-codex-tag", "set-codex-tag", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-tag",
            "digest-tag",
            "set-codex-tag",
            "run-codex-tag",
            ops_from_pairs(&pairs, &items),
            vec![],
        ),
    );
    let commit_id = applied["commitId"].as_str().unwrap().to_string();

    db.execute(
        "INSERT INTO codex_tags (id, project_id, name)
         VALUES ('tag-1', 'project-1', 'hero')",
        &[],
        "run",
    )
    .expect("tag");
    db.execute(
        "INSERT INTO codex_entry_tags (entry_id, tag_id) VALUES ('entry-tag', 'tag-1')",
        &[],
        "run",
    )
    .expect("entry tag");

    let err = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        UndoCommitPayload {
            project_id: "project-1".to_string(),
            session_id: "sess".to_string(),
            surface: None,
            commit_id: Some(commit_id),
            request_id: Some("codex-external-tag-undo".to_string()),
        },
    )
    .expect_err("tag dep");
    assert!(err.to_string().contains("NEX_UNDO_EXTERNAL_DEPENDENCY"));
}

#[test]
fn patch_undo_redo_undo_cycle_refreshes_journal_versions() {
    let db = migrated_db();
    db.execute(
        "INSERT INTO codex_entries
            (id, project_id, type, name, aliases, summary, content, parent_id, version, created_at, updated_at)
         VALUES (?, 'project-1', 'character', 'Existing', '[]', '', '{}', NULL, 3, 't', 't')",
        &[Value::String("entry-patch-cycle".to_string())],
        "run",
    )
    .expect("seed existing");

    let items = [(
        "codex.entry.patch",
        json!({
            "entryId": "entry-patch-cycle",
            "baseVersion": 3,
            "aliases": { "kind": "set", "values": ["灰の目"] },
            "summary": { "kind": "fill-if-empty", "value": "監察官" },
            "name": { "kind": "leave" },
            "typeSlug": { "kind": "leave" },
            "parentId": { "kind": "leave" },
            "narrativeEntityId": "ent:patch-cycle"
        }),
    )];
    let pairs = seed_approved_proposals(&db, "run-patch-cycle", "set-patch-cycle", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-patch-cycle",
            "digest-patch-cycle",
            "set-patch-cycle",
            "run-patch-cycle",
            ops_from_pairs(&pairs, &items),
            vec![EntityBindingSeed {
                narrative_entity_id: "ent:patch-cycle".to_string(),
                codex_entry_id: "entry-patch-cycle".to_string(),
                source: "existing".to_string(),
            }],
        ),
    );
    let commit_id = applied["commitId"].as_str().unwrap().to_string();
    let replay_payload = |request_id: String| UndoCommitPayload {
        project_id: "project-1".to_string(),
        session_id: "sess".to_string(),
        surface: None,
        commit_id: Some(commit_id.clone()),
        request_id: Some(request_id),
    };

    for cycle in 1..=2 {
        let undone = narrative_extraction::narrative_extraction_undo_commit(
            &db,
            replay_payload(format!("codex-patch-undo-{cycle}")),
        )
        .unwrap_or_else(|err| panic!("undo cycle {cycle}: {err}"));
        assert_eq!(undone["status"], "undone");

        let (aliases, summary): (String, String) = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT aliases, summary FROM codex_entries WHERE id = 'entry-patch-cycle'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?)
            })
            .unwrap();
        assert!(
            !aliases.contains("灰の目"),
            "undo must restore pre-patch aliases"
        );
        assert_eq!(summary, "", "undo must restore empty summary");

        let redone = narrative_extraction::narrative_extraction_redo_commit(
            &db,
            replay_payload(format!("codex-patch-redo-{cycle}")),
        )
        .unwrap_or_else(|err| panic!("redo cycle {cycle}: {err}"));
        assert_eq!(redone["status"], "redone");

        let (aliases, summary, version): (String, String, i64) = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT aliases, summary, version FROM codex_entries WHERE id = 'entry-patch-cycle'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )?)
            })
            .unwrap();
        assert!(aliases.contains("灰の目"));
        assert_eq!(summary, summary_doc_from_plain("監察官"));
        assert!(version > 3);
    }

    let undone_final = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        replay_payload("codex-patch-undo-final".to_string()),
    )
    .expect("final undo");
    assert_eq!(undone_final["status"], "undone");
}

const REPLAY_ENTRY: &str = "entry-summary-replay";

fn summary_replay_cases() -> [(Option<Value>, Option<&'static str>); 6] {
    const PLAIN: &str = " 旧\n文 ";
    const MARKED: &str = r#"{ "content": [{"type":"paragraph","content":[{"type":"text","text":"例","marks":[{"type":"authorship","attrs":{"source":"ai"}}]}]}], "type":"doc" }"#;
    [
        (Some(Value::Null), None),
        (Some(json!("")), Some("")),
        (Some(json!(PLAIN)), Some(PLAIN)),
        (Some(json!(MARKED)), Some(MARKED)),
        (None, Some("")),
        (Some(json!(42)), Some("")),
    ]
}

fn apply_summary_replay_patch(db: &Database) -> String {
    db.execute(
        "INSERT INTO codex_entries
            (id, project_id, type, name, aliases, summary, content, version, created_at, updated_at)
         VALUES (?, 'project-1', 'character', 'Example', '[]', '', '{}', 3, 't', 't')",
        &[json!(REPLAY_ENTRY)],
        "run",
    )
    .expect("seed empty summary");
    let items = [(
        "codex.entry.patch",
        json!({
            "entryId": REPLAY_ENTRY,
            "baseVersion": 3,
            "summary": { "kind": "fill-if-empty", "value": "補完" },
            "narrativeEntityId": "ent:summary-replay"
        }),
    )];
    let pairs = seed_approved_proposals(db, "run-summary-replay", "set-summary-replay", &items);
    let applied = prepare_and_apply(
        db,
        build_prepare(
            "req-summary-replay",
            "digest-summary-replay",
            "set-summary-replay",
            "run-summary-replay",
            ops_from_pairs(&pairs, &items),
            vec![existing_binding("ent:summary-replay", REPLAY_ENTRY)],
        ),
    );
    assert_eq!(applied["status"], "applied");
    applied["commitId"].as_str().unwrap().to_string()
}

// 通常の適用で作れない形は、合成 DB の NEX journal の写しだけで再現する。
fn seed_summary_replay_snapshot(
    db: &Database,
    commit: &str,
    snapshot_key: &str,
    summary: Option<Value>,
) {
    db.with_conn(|conn| {
        let (id, raw): (String, String) = conn.query_row(
            "SELECT id, after_json FROM narrative_commit_journals WHERE commit_id = ?1",
            [commit],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let mut journal: Value = serde_json::from_str(&raw)?;
        let entry = journal["entities"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|entry| entry["entityKind"] == "codex_entry" && entry["entityId"] == REPLAY_ENTRY)
            .expect("Codex entry journal row");
        let snapshot = entry[snapshot_key].as_object_mut().expect("journal snapshot");
        if let Some(summary) = summary {
            snapshot.insert("summary".to_string(), summary);
        } else {
            snapshot.remove("summary");
        }
        assert_eq!(
            conn.execute(
                "UPDATE narrative_commit_journals SET after_json = ?1 WHERE id = ?2",
                [journal.to_string(), id],
            )?,
            1
        );
        Ok(())
    })
    .expect("seed synthetic journal snapshot");
}

fn read_summary_for_replay(db: &Database) -> Option<String> {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT summary FROM codex_entries WHERE id = ?1",
            [REPLAY_ENTRY],
            |row| row.get(0),
        )?)
    })
    .expect("read replayed summary")
}

#[test]
fn nex_summary_replay_patch_undo_redo_undo() {
    for (snapshot_summary, expected) in summary_replay_cases() {
        let db = migrated_db();
        let commit = apply_summary_replay_patch(&db);
        let applied_summary = read_summary_for_replay(&db).expect("apply must fill the summary");
        assert!(!applied_summary.is_empty());
        // 空文字以外は旧 journal に保存されていた値として試す。
        if snapshot_summary.as_ref().and_then(Value::as_str) != Some("") {
            seed_summary_replay_snapshot(&db, &commit, "beforeSnapshot", snapshot_summary);
        }

        let undo = |request| {
            let receipt = narrative_extraction::narrative_extraction_undo_commit(
                &db,
                commit_replay_payload(&commit, request),
            )
            .expect("undo summary patch");
            assert_eq!(receipt["status"], "undone");
            assert_eq!(
                read_summary_for_replay(&db).as_deref(),
                expected,
                "{request} must restore the exact summary"
            );
        };
        undo("summary-undo-1");
        let redone = narrative_extraction::narrative_extraction_redo_commit(
            &db,
            commit_replay_payload(&commit, "summary-redo"),
        )
        .expect("redo summary patch");
        assert_eq!(redone["status"], "redone");
        assert_eq!(
            read_summary_for_replay(&db).as_deref().map(str::as_bytes),
            Some(applied_summary.as_bytes())
        );
        undo("summary-undo-2");
    }
}

#[test]
fn nex_summary_replay_new_alias_patch_preserves_restored_null() {
    let db = migrated_db();
    let commit = apply_summary_replay_patch(&db);
    seed_summary_replay_snapshot(&db, &commit, "beforeSnapshot", Some(Value::Null));
    let undone = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        commit_replay_payload(&commit, "undo-before-alias"),
    )
    .expect("undo summary patch");
    assert_eq!(undone["status"], "undone");
    assert_eq!(read_summary_for_replay(&db), None);

    let version = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT version FROM codex_entries WHERE id = ?1",
                [REPLAY_ENTRY],
                |row| row.get(0),
            )?)
        })
        .expect("read version after undo");
    db.execute(
        "INSERT INTO authorship_spans (id, codex_entry_id, from_pos, to_pos, source, model, timestamp)
         VALUES ('old-summary', ?, 0, 1, 'ai', '__lane_summary__', '2001-02-03T04:05:06Z')",
        &[json!(REPLAY_ENTRY)],
        "run",
    )
    .unwrap();
    let entity = "ent:summary-replay";
    let items = [(
        "codex.entry.patch",
        alias_patch_op(REPLAY_ENTRY, entity, version, &["別名"]),
    )];
    let pairs = seed_approved_proposals(&db, "run-alias", "set-alias", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-alias",
            "digest-alias",
            "set-alias",
            "run-alias",
            ops_from_pairs(&pairs, &items),
            vec![existing_binding(entity, REPLAY_ENTRY)],
        ),
    );
    assert_eq!(applied["status"], "applied");
    let aliases: Value = serde_json::from_str(&entry_aliases(&db, REPLAY_ENTRY)).unwrap();
    assert_eq!(aliases, json!(["別名"]));
    assert_eq!(read_summary_for_replay(&db), None);
    let raw: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT after_json FROM narrative_commit_journals WHERE commit_id = ?1",
                [applied["commitId"].as_str().unwrap()],
                |row| row.get(0),
            )?)
        })
        .unwrap();
    let journal: Value = serde_json::from_str(&raw).unwrap();
    let row = journal["entities"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["entityId"] == REPLAY_ENTRY)
        .unwrap();
    let span = &row["beforeSnapshot"]["authorshipSpans"][0];
    assert_eq!(span["model"], "__lane_summary__");
    assert!(span.get("timestamp").is_none());
    assert!(!raw.contains("2001-02-03T04:05:06Z"));
}

fn assert_summary_replay_redo(apply: impl Fn(&Database) -> String) {
    for (snapshot_summary, expected) in summary_replay_cases() {
        let db = migrated_db();
        let commit = apply(&db);
        let undone = narrative_extraction::narrative_extraction_undo_commit(
            &db,
            commit_replay_payload(&commit, "summary-undo"),
        )
        .expect("undo before testing redo");
        assert_eq!(undone["status"], "undone");
        seed_summary_replay_snapshot(&db, &commit, "snapshot", snapshot_summary.clone());

        let redone = narrative_extraction::narrative_extraction_redo_commit(
            &db,
            commit_replay_payload(&commit, "summary-redo"),
        )
        .expect("redo from synthetic snapshot");
        assert_eq!(redone["status"], "redone");
        assert_eq!(
            read_summary_for_replay(&db).as_deref().map(str::as_bytes),
            expected.map(str::as_bytes),
            "redo must restore {snapshot_summary:?}"
        );
    }
}

#[test]
fn nex_summary_replay_patch_redo() {
    assert_summary_replay_redo(apply_summary_replay_patch);
}

#[test]
fn nex_summary_replay_create_redo() {
    assert_summary_replay_redo(|db| apply_entry_commit(db, "summary-replay", REPLAY_ENTRY));
}

// 行 7b: NEX の journal が概要行を時刻つきで持ち、取り消し・やり直しで照合・復元する。
const RECORD_ENTRY: &str = "entry-summary-record";
const RECORD_TIME: &str = "2001-02-03T04:05:06Z";
const RECORD_LATER: &str = "2002-03-04T05:06:07Z";

fn record_seed_entry(db: &Database) {
    db.execute(
        "INSERT INTO codex_entries
            (id, project_id, type, name, aliases, summary, content, version, created_at, updated_at)
         VALUES (?, 'project-1', 'character', 'Record', '[]', '', '{}', 3, 't', 't')",
        &[json!(RECORD_ENTRY)],
        "run",
    )
    .expect("seed record entry");
    record_insert_row(db, "row-record", RECORD_TIME);
}

fn record_insert_row(db: &Database, row_id: &str, time: &str) {
    db.execute(
        "INSERT INTO authorship_spans (id, codex_entry_id, from_pos, to_pos, source, model, timestamp)
         VALUES (?, ?, 0, 2, 'ai', '__lane_summary__', ?)",
        &[json!(row_id), json!(RECORD_ENTRY), json!(time)],
        "run",
    )
    .expect("insert summary row");
}

// 版を進めずに概要行の時刻だけを変える（行の外からの変更）。
fn record_set_row_time(db: &Database, time: &str) {
    db.execute(
        "UPDATE authorship_spans SET timestamp = ? WHERE codex_entry_id = ? AND model = '__lane_summary__'",
        &[json!(time), json!(RECORD_ENTRY)],
        "run",
    )
    .expect("change summary row time without a version bump");
    assert_eq!(record_live_times(db), [time]);
}

fn record_apply_fill(db: &Database) -> String {
    record_apply_summary(db, "fill-if-empty")
}

// 概要の補完（kind は fill-if-empty か set）。
fn record_apply_summary(db: &Database, kind: &str) -> String {
    record_apply_summary_value(db, kind, "補完")
}

fn record_apply_summary_value(db: &Database, kind: &str, value: &str) -> String {
    let items = [(
        "codex.entry.patch",
        json!({
            "entryId": RECORD_ENTRY,
            "baseVersion": 3,
            "summary": { "kind": kind, "value": value },
            "narrativeEntityId": "ent:summary-record"
        }),
    )];
    let pairs = seed_approved_proposals(db, "run-record", "set-record", &items);
    let applied = prepare_and_apply(
        db,
        build_prepare(
            "req-record",
            "digest-record",
            "set-record",
            "run-record",
            ops_from_pairs(&pairs, &items),
            vec![existing_binding("ent:summary-record", RECORD_ENTRY)],
        ),
    );
    assert_eq!(applied["status"], "applied");
    applied["commitId"].as_str().unwrap().to_string()
}

fn record_live_times(db: &Database) -> Vec<String> {
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT timestamp FROM authorship_spans
              WHERE codex_entry_id = ?1 AND model = '__lane_summary__'
                AND phase_id IS NULL AND detail_value_id IS NULL
              ORDER BY timestamp",
        )?;
        let times = stmt
            .query_map([RECORD_ENTRY], |row| row.get::<_, Option<String>>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(times
            .into_iter()
            .map(|time| time.unwrap_or_default())
            .collect())
    })
    .expect("read live summary rows")
}

fn record_journal_raw(db: &Database, commit: &str) -> String {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT after_json FROM narrative_commit_journals WHERE commit_id = ?1",
            [commit],
            |row| row.get(0),
        )?)
    })
    .expect("read commit journal")
}

fn record_journal_entity(db: &Database, commit: &str) -> Value {
    let journal: Value = serde_json::from_str(&record_journal_raw(db, commit)).unwrap();
    journal["entities"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entity| entity["entityId"] == RECORD_ENTRY)
        .expect("record entity")
        .clone()
}

// 写しの時刻つきの概要行。旧い写しや記録なしは None の列になる。
fn record_summary_times(entity: &Value, key: &str) -> Vec<Option<String>> {
    entity[key]["authorshipSpans"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| row["model"] == "__lane_summary__")
        .map(|row| {
            row.get("timestamp")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .collect()
}

fn record_edit_journal(db: &Database, commit: &str, edit: impl FnOnce(&mut Value)) {
    edit_commit_entity(db, commit, "codex_entry", RECORD_ENTRY, edit);
}

fn edit_commit_entity(
    db: &Database,
    commit: &str,
    kind: &str,
    entity_id: &str,
    edit: impl FnOnce(&mut Value),
) {
    db.with_conn(|conn| {
        let (id, raw): (String, String) = conn.query_row(
            "SELECT id, after_json FROM narrative_commit_journals WHERE commit_id = ?1",
            [commit],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let mut journal: Value = serde_json::from_str(&raw)?;
        let entity = journal["entities"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|entity| entity["entityKind"] == kind && entity["entityId"] == entity_id)
            .expect("record entity");
        edit(entity);
        assert_eq!(
            conn.execute(
                "UPDATE narrative_commit_journals SET after_json = ?1 WHERE id = ?2",
                [journal.to_string(), id],
            )?,
            1
        );
        Ok(())
    })
    .expect("edit commit journal");
}

// 失敗した取り消し・やり直しは、項目・行・journal・台帳を一切変えない。
fn record_state(db: &Database, commit: &str) -> String {
    format!(
        "{:?}|{:?}|{}|{}",
        entry_row_fingerprint(db, RECORD_ENTRY),
        record_live_times(db),
        record_journal_raw(db, commit),
        ledger_state(db),
    )
}

fn record_undo(db: &Database, commit: &str, request: &str) -> anyhow::Result<Value> {
    narrative_extraction::narrative_extraction_undo_commit(
        db,
        commit_replay_payload(commit, request),
    )
}

fn record_redo(db: &Database, commit: &str, request: &str) -> anyhow::Result<Value> {
    narrative_extraction::narrative_extraction_redo_commit(
        db,
        commit_replay_payload(commit, request),
    )
}

fn record_legacy_after_row(db: &Database, commit: &str) {
    record_insert_row(db, "legacy-row", RECORD_TIME);
    record_edit_journal(db, commit, |entity| {
        entity["snapshot"]["authorshipSpans"] = entity["beforeSnapshot"]["authorshipSpans"].clone();
    });
}

#[test]
fn nex_summary_record_keeps_row_time_in_journal_through_two_round_trips() {
    let db = migrated_db();
    record_seed_entry(&db);
    let commit = record_apply_fill(&db);
    record_legacy_after_row(&db, &commit);
    let applied = record_journal_entity(&db, &commit);
    assert_eq!(
        record_summary_times(&applied, "beforeSnapshot"),
        [Some(RECORD_TIME.to_string())]
    );
    assert_eq!(
        record_summary_times(&applied, "snapshot"),
        [Some(RECORD_TIME.to_string())]
    );
    for round in 1..=2 {
        assert_eq!(
            record_undo(&db, &commit, &format!("record-undo-{round}")).unwrap()["status"],
            "undone"
        );
        assert_eq!(record_live_times(&db), [RECORD_TIME]);
        let undone = record_journal_entity(&db, &commit);
        assert_eq!(
            record_summary_times(&undone, "beforeSnapshot"),
            [Some(RECORD_TIME.to_string())]
        );
        assert_eq!(
            record_redo(&db, &commit, &format!("record-redo-{round}")).unwrap()["status"],
            "redone"
        );
        assert_eq!(record_live_times(&db), [RECORD_TIME]);
        let redone = record_journal_entity(&db, &commit);
        assert_eq!(
            record_summary_times(&redone, "snapshot"),
            [Some(RECORD_TIME.to_string())]
        );
    }
}

#[test]
fn nex_summary_record_consumed_row_comes_back_with_its_time_on_undo() {
    let db = migrated_db();
    record_seed_entry(&db);
    let commit = record_apply_fill(&db);
    let saved = summary_doc_from_plain("補完");
    assert_eq!(record_raw_summary(&db).as_ref(), Some(&saved));
    assert!(record_live_times(&db).is_empty());
    let entity = record_journal_entity(&db, &commit);
    assert_eq!(
        record_summary_times(&entity, "beforeSnapshot"),
        [Some(RECORD_TIME.into())]
    );
    for round in 1..=2 {
        assert_eq!(
            record_undo(&db, &commit, &format!("consumed-undo-{round}")).unwrap()["status"],
            "undone"
        );
        assert_eq!(
            record_live_times(&db),
            [RECORD_TIME],
            "undo must restore the consumed row with its time"
        );
        assert_eq!(record_raw_summary(&db).as_deref(), Some(""));
        assert_eq!(entity["snapshot"]["authorshipSpans"], json!([]));
        assert_eq!(
            record_redo(&db, &commit, &format!("consumed-redo-{round}")).unwrap()["status"],
            "redone"
        );
        assert_eq!(
            record_live_times(&db),
            Vec::<String>::new(),
            "redo must consume the row again"
        );
        assert_eq!(record_raw_summary(&db).as_ref(), Some(&saved));
    }
}

#[test]
fn nex_summary_record_refuses_undo_after_row_changed_without_version_bump() {
    let db = migrated_db();
    record_seed_entry(&db);
    let commit = record_apply_fill(&db);
    record_legacy_after_row(&db, &commit);
    assert_eq!(
        record_undo(&db, &commit, "record-undo-first").unwrap()["status"],
        "undone"
    );
    assert_eq!(
        record_redo(&db, &commit, "record-redo-first").unwrap()["status"],
        "redone"
    );
    record_set_row_time(&db, RECORD_LATER);
    let state = record_state(&db, &commit);
    let err = record_undo(&db, &commit, "record-undo-refused")
        .expect_err("a row changed without a version bump must refuse undo");
    assert!(
        format!("{err:#}").contains("NEX_COMMIT_ENTRY_EDITED"),
        "{err:#}"
    );
    assert_eq!(
        record_state(&db, &commit),
        state,
        "refused undo must change nothing"
    );
}

#[test]
fn nex_summary_record_refuses_redo_after_row_changed_without_version_bump() {
    let db = migrated_db();
    record_seed_entry(&db);
    let commit = record_apply_fill(&db);
    assert_eq!(
        record_undo(&db, &commit, "record-undo-before-change").unwrap()["status"],
        "undone"
    );
    record_set_row_time(&db, RECORD_LATER);
    let state = record_state(&db, &commit);
    let err = record_redo(&db, &commit, "record-redo-refused")
        .expect_err("a row changed without a version bump must refuse redo");
    assert!(
        format!("{err:#}").contains("NEX_COMMIT_ENTRY_EDITED"),
        "{err:#}"
    );
    assert_eq!(
        record_state(&db, &commit),
        state,
        "refused redo must change nothing"
    );
}

#[test]
fn nex_summary_record_create_undo_refuses_row_added_after_create() {
    let db = migrated_db();
    let commit = apply_entry_commit(&db, "summary-record-create", RECORD_ENTRY);
    record_insert_row(&db, "row-after-create", RECORD_TIME);
    let state = record_state(&db, &commit);
    let err = record_undo(&db, &commit, "record-create-refused")
        .expect_err("a row added after create must refuse undo");
    assert!(
        format!("{err:#}").contains("NEX_COMMIT_ENTRY_EDITED"),
        "{err:#}"
    );
    assert_eq!(
        record_state(&db, &commit),
        state,
        "refused create undo must keep the row"
    );
}

#[test]
fn nex_summary_record_create_redo_brings_back_recorded_row_with_its_time() {
    let db = migrated_db();
    let commit = apply_entry_commit(&db, "summary-record-redo", RECORD_ENTRY);
    record_insert_row(&db, "row-created", RECORD_TIME);
    record_edit_journal(&db, &commit, |entity| {
        entity["snapshot"]["authorshipSpans"] = json!([{
            "fromPos": 0,
            "toPos": 2,
            "source": "ai",
            "model": "__lane_summary__",
            "chatMsgId": null,
            "traceId": null,
            "timestamp": RECORD_TIME,
            "scope": "base"
        }]);
    });
    assert_eq!(
        record_undo(&db, &commit, "record-create-undo").unwrap()["status"],
        "undone"
    );
    assert_eq!(record_live_times(&db), Vec::<String>::new());
    assert_eq!(
        record_redo(&db, &commit, "record-create-redo").unwrap()["status"],
        "redone"
    );
    assert_eq!(record_live_times(&db), [RECORD_TIME]);
}

// 記録の無い旧い journal は、行に触れず今の扱いで読める。
#[test]
fn nex_summary_record_journal_without_record_leaves_rows_alone() {
    let db = migrated_db();
    record_seed_entry(&db);
    let commit = record_apply_fill(&db);
    record_insert_row(&db, "unrecorded", RECORD_TIME);
    record_edit_journal(&db, &commit, |entity| {
        entity["snapshot"]
            .as_object_mut()
            .unwrap()
            .remove("authorshipSpans");
    });
    record_set_row_time(&db, RECORD_LATER);
    assert_eq!(
        record_undo(&db, &commit, "record-unrecorded-undo").unwrap()["status"],
        "undone"
    );
    assert_eq!(record_live_times(&db), [RECORD_LATER]);
    assert_eq!(
        record_redo(&db, &commit, "record-unrecorded-redo").unwrap()["status"],
        "redone"
    );
    assert_eq!(record_live_times(&db), [RECORD_LATER]);
}

// 別名だけの patch は、往復の後も journal に行の時刻を残さない。
#[test]
fn nex_summary_record_alias_only_patch_never_writes_row_time() {
    let db = migrated_db();
    record_seed_entry(&db);
    let items = [(
        "codex.entry.patch",
        alias_patch_op(RECORD_ENTRY, "ent:summary-record", 3, &["別名"]),
    )];
    let pairs = seed_approved_proposals(&db, "run-record-alias", "set-record-alias", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-record-alias",
            "digest-record-alias",
            "set-record-alias",
            "run-record-alias",
            ops_from_pairs(&pairs, &items),
            vec![existing_binding("ent:summary-record", RECORD_ENTRY)],
        ),
    );
    assert_eq!(applied["status"], "applied");
    let commit = applied["commitId"].as_str().unwrap().to_string();
    assert_eq!(
        record_undo(&db, &commit, "record-alias-undo").unwrap()["status"],
        "undone"
    );
    assert_eq!(
        record_redo(&db, &commit, "record-alias-redo").unwrap()["status"],
        "redone"
    );
    assert!(!record_journal_raw(&db, &commit).contains(RECORD_TIME));
    assert_eq!(record_live_times(&db), [RECORD_TIME]);
}

// 平文は「補完」のまま、整形だけが異なる文書。
const RECORD_FORMATTED_FILL: &str = r#"{ "content":[{"type":"paragraph","content":[{"type":"text","text":"補完"}]}],"type":"doc" }"#;

fn record_raw_summary_set(db: &Database, raw: &str) {
    db.execute(
        "UPDATE codex_entries SET summary = ? WHERE id = ?",
        &[json!(raw), json!(RECORD_ENTRY)],
        "run",
    )
    .expect("change the raw summary without a version bump");
}

#[test]
fn nex_summary_record_refuses_first_undo_after_row_added_without_version_bump() {
    let db = migrated_db();
    record_seed_entry(&db);
    let commit = record_apply_fill(&db);
    assert!(record_live_times(&db).is_empty());
    record_insert_row(&db, "after-fill", RECORD_TIME);
    let state = record_state(&db, &commit);
    let err = record_undo(&db, &commit, "record-first-undo-refused")
        .expect_err("a row added without a version bump must refuse the first undo");
    assert!(
        format!("{err:#}").contains("NEX_COMMIT_ENTRY_EDITED"),
        "{err:#}"
    );
    assert_eq!(
        record_state(&db, &commit),
        state,
        "refused undo must change nothing"
    );
}

#[test]
fn nex_summary_record_refuses_redo_after_raw_summary_and_row_changed_without_version_bump() {
    let db = migrated_db();
    record_seed_entry(&db);
    let commit = record_apply_fill(&db);
    assert_eq!(
        record_undo(&db, &commit, "record-undo-before-raw-change").unwrap()["status"],
        "undone"
    );
    record_raw_summary_set(&db, RECORD_FORMATTED_FILL);
    record_set_row_time(&db, RECORD_LATER);
    let state = record_state(&db, &commit);
    let err = record_redo(&db, &commit, "record-redo-raw-refused")
        .expect_err("a raw summary and a row changed without a version bump must refuse redo");
    assert!(
        format!("{err:#}").contains("NEX_COMMIT_ENTRY_EDITED"),
        "{err:#}"
    );
    // 生値の違いは redo の既存の比べ（ensure_patch_pre_redo_matches_before）で止まる。
    assert!(
        format!("{err:#}").contains("diverged after undo"),
        "{err:#}"
    );
    assert_eq!(
        record_state(&db, &commit),
        state,
        "refused redo must change nothing"
    );
}

// 整形した空の文書（平文は空）。補完の前の生値として使う。
const RECORD_EMPTY_DOC: &str = r#"{"content":[{"type":"paragraph"}],"type":"doc"}"#;

fn record_set_raw_summary(db: &Database, raw: Value) {
    db.execute(
        "UPDATE codex_entries SET summary = ? WHERE id = ?",
        &[raw, json!(RECORD_ENTRY)],
        "run",
    )
    .expect("set the raw summary before the fill");
}

fn record_raw_summary(db: &Database) -> Option<String> {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT summary FROM codex_entries WHERE id = ?1",
            [RECORD_ENTRY],
            |row| row.get::<_, Option<String>>(0),
        )?)
    })
    .expect("read the raw summary")
}

// 補完は平文化して空白を除いた値で判定し、取り消しでは元の生値と行を適用する。
#[test]
fn nex_summary_record_round_trips_from_null_empty_and_formatted_empty_summary() {
    assert!(summary_plain(RECORD_EMPTY_DOC).trim().is_empty());
    for before in [
        Value::Null,
        json!(""),
        json!(RECORD_EMPTY_DOC),
        json!(summary_doc_from_plain(" ")),
    ] {
        let db = migrated_db();
        record_seed_entry(&db);
        record_set_raw_summary(&db, before.clone());
        let commit = record_apply_fill(&db);
        let saved = summary_doc_from_plain("補完");
        assert_eq!(record_raw_summary(&db).as_ref(), Some(&saved));
        assert!(record_live_times(&db).is_empty());
        let before_raw = before.as_str().map(str::to_owned);
        for round in 1..=2 {
            assert_eq!(
                record_undo(&db, &commit, &format!("record-round-undo-{round}")).unwrap()["status"],
                "undone",
                "before {before}"
            );
            assert_eq!(
                record_raw_summary(&db),
                before_raw,
                "undo restores the raw summary"
            );
            assert_eq!(
                record_live_times(&db),
                [RECORD_TIME],
                "undo keeps the row time"
            );
            assert_eq!(
                record_redo(&db, &commit, &format!("record-round-redo-{round}")).unwrap()["status"],
                "redone",
                "before {before}"
            );
            assert_eq!(record_raw_summary(&db).as_ref(), Some(&saved));
            assert!(record_live_times(&db).is_empty());
        }
    }
}

fn record_create_with_summary(db: &Database, tag: &str, entry_id: &str, summary: &str) -> String {
    let mut payload = entry_create(entry_id, tag, &format!("ent:{tag}"));
    payload["summary"] = json!(summary);
    let items = [("codex.entry.create", payload)];
    let pairs = seed_approved_proposals(db, &format!("run-{tag}"), &format!("set-{tag}"), &items);
    let applied = prepare_and_apply(
        db,
        build_prepare(
            &format!("req-{tag}"),
            &format!("digest-{tag}"),
            &format!("set-{tag}"),
            &format!("run-{tag}"),
            ops_from_pairs(&pairs, &items),
            vec![],
        ),
    );
    assert_eq!(applied["status"], "applied");
    applied["commitId"].as_str().unwrap().to_string()
}

#[test]
fn nex_summary_fill_accepts_a_whitespace_document() {
    let db = migrated_db();
    record_seed_entry(&db);
    record_set_raw_summary(&db, json!(summary_doc_from_plain(" ")));
    record_apply_fill(&db);
    assert_eq!(
        record_raw_summary(&db),
        Some(summary_doc_from_plain("補完"))
    );
    assert!(record_live_times(&db).is_empty());
}

#[test]
fn nex_summary_fill_preserves_nonempty_document_and_row() {
    let db = migrated_db();
    record_seed_entry(&db);
    let existing = summary_doc_from_plain("既存");
    record_set_raw_summary(&db, json!(existing));
    record_apply_fill(&db);
    assert_eq!(record_raw_summary(&db), Some(existing));
    assert_eq!(record_live_times(&db), [RECORD_TIME]);
}

const PROPOSED_MARK: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"人の印","marks":[{"type":"authorship","attrs":{"source":"human"}}]}]}]}"#;

#[test]
fn summary_form_create_treats_proposed_document_as_text() {
    let db = migrated_db();
    record_create_with_summary(&db, "summary-text", RECORD_ENTRY, PROPOSED_MARK);
    assert_eq!(
        record_raw_summary(&db),
        Some(summary_doc_from_plain(PROPOSED_MARK))
    );
}

fn assert_proposed_fill_text(text: &str) {
    let (db, applied) =
        apply_summary_patch_case(None, Some(json!({"kind": "fill-if-empty", "value": text})));
    assert_eq!(applied.unwrap()["status"], "applied");
    assert_eq!(
        stored_patch_summary(&db),
        Some(summary_doc_from_plain(text))
    );
}

#[test]
fn nex_summary_form_create_and_fill_store_document_strings_as_text() {
    let inputs = [
        r#"{"type":"doc"}"#,
        PROPOSED_MARK,
    ];
    let saved = inputs.map(|text| {
        let created = migrated_db();
        record_create_with_summary(&created, "summary-create", RECORD_ENTRY, text);
        let filled = migrated_db();
        record_seed_entry(&filled);
        record_apply_summary_value(&filled, "fill-if-empty", text);
        [record_raw_summary(&created), record_raw_summary(&filled)]
    });
    assert_eq!(
        saved,
        inputs.map(|text| {
            let doc = summary_doc_from_plain(text);
            [Some(doc.clone()), Some(doc)]
        })
    );
}

#[test]
fn summary_form_fill_treats_proposed_document_as_text() {
    assert_proposed_fill_text(PROPOSED_MARK);
}

#[test]
fn summary_form_fill_treats_empty_document_as_text() {
    assert_proposed_fill_text(r#"{"type":"doc"}"#);
}

#[test]
fn nex_summary_create_stores_proposed_strings_as_document_text() {
    for text in [
        "補完",
        r#"{"type":"doc","content":[{"type":"heading","content":[{"type":"text","text":"補完","marks":[{"type":"bold"}],"attrs":{"extra":1}}]}]}"#,
    ] {
        let db = migrated_db();
        record_create_with_summary(&db, "summary-create", RECORD_ENTRY, text);
        assert_eq!(record_raw_summary(&db), Some(summary_doc_from_plain(text)));
    }
}

// 旧形式の記録と実データの両方に、整形した文書と時刻つきの行を置く。
#[test]
fn nex_summary_record_create_round_trips_a_formatted_summary() {
    let db = migrated_db();
    let commit = record_create_with_summary(&db, "summary-record-doc", RECORD_ENTRY, "補完");
    record_raw_summary_set(&db, RECORD_FORMATTED_FILL);
    record_insert_row(&db, "row-created-doc", RECORD_TIME);
    record_edit_journal(&db, &commit, |entity| {
        entity["snapshot"]["summary"] = json!(RECORD_FORMATTED_FILL);
        entity["snapshot"]["authorshipSpans"] = json!([{
            "fromPos": 0,
            "toPos": 2,
            "source": "ai",
            "model": "__lane_summary__",
            "chatMsgId": null,
            "traceId": null,
            "timestamp": RECORD_TIME,
            "scope": "base"
        }]);
    });
    for round in 1..=2 {
        assert_eq!(
            record_undo(&db, &commit, &format!("record-doc-undo-{round}")).unwrap()["status"],
            "undone"
        );
        assert_eq!(record_live_times(&db), Vec::<String>::new());
        assert_eq!(
            record_redo(&db, &commit, &format!("record-doc-redo-{round}")).unwrap()["status"],
            "redone"
        );
        assert_eq!(
            record_raw_summary(&db),
            Some(RECORD_FORMATTED_FILL.to_string())
        );
        assert_eq!(record_live_times(&db), [RECORD_TIME]);
    }
}

// 概要を set で書き換える、記録つきの commit（版は baseVersion から 1 つ進む）。
fn record_chain_set(db: &Database, tag: &str, base_version: i64, value: &str) -> String {
    let items = [(
        "codex.entry.patch",
        json!({
            "entryId": RECORD_ENTRY,
            "baseVersion": base_version,
            "summary": { "kind": "set", "value": value },
            "narrativeEntityId": "ent:summary-record"
        }),
    )];
    let pairs = seed_approved_proposals(db, &format!("run-{tag}"), &format!("set-{tag}"), &items);
    let applied = prepare_and_apply(
        db,
        build_prepare(
            &format!("req-{tag}"),
            &format!("digest-{tag}"),
            &format!("set-{tag}"),
            &format!("run-{tag}"),
            ops_from_pairs(&pairs, &items),
            vec![existing_binding("ent:summary-record", RECORD_ENTRY)],
        ),
    );
    assert_eq!(applied["status"], "applied", "{tag}");
    applied["commitId"].as_str().unwrap().to_string()
}

// 空文字と旧形式の空文書を経て、平文の補完を往復する。
#[test]
fn nex_summary_record_chain_through_null_empty_formatted_and_plain_round_trips() {
    let db = migrated_db();
    record_seed_entry(&db);
    record_set_raw_summary(&db, Value::Null);
    record_chain_set(&db, "chain-empty", 3, "");
    let second = record_chain_set(&db, "chain-doc", 4, "");
    assert_eq!(record_raw_summary(&db).as_deref(), Some(""));
    record_raw_summary_set(&db, RECORD_EMPTY_DOC);
    record_edit_journal(&db, &second, |entity| {
        entity["snapshot"]["summary"] = json!(RECORD_EMPTY_DOC);
    });
    record_insert_row(&db, "chain-row", RECORD_TIME);
    let third = record_chain_set(&db, "chain-plain", 5, "補完");
    let saved = summary_doc_from_plain("補完");
    assert_eq!(record_raw_summary(&db).as_ref(), Some(&saved));
    assert!(record_live_times(&db).is_empty());
    // 連なりの最後の commit だけを往復させる。
    for round in 1..=2 {
        let undo = format!("chain-undo3-{round}");
        assert_eq!(record_undo(&db, &third, &undo).unwrap()["status"], "undone");
        assert_eq!(record_raw_summary(&db), Some(RECORD_EMPTY_DOC.to_string()));
        assert_eq!(record_live_times(&db), [RECORD_TIME]);
        let redo = format!("chain-redo3-{round}");
        assert_eq!(record_redo(&db, &third, &redo).unwrap()["status"], "redone");
        assert_eq!(record_raw_summary(&db).as_ref(), Some(&saved));
        assert!(record_live_times(&db).is_empty());
    }
}

fn edited_fill_after_restore() -> (Database, String, i64) {
    let db = migrated_db();
    record_seed_entry(&db);
    snapshot_restore::seed_restore_prerequisites(&db, "project-1", "sess-restore");
    snapshot_restore::snapshot(&db, "project-1", "snap-record-fill");
    let commit = record_apply_fill(&db);
    let restored =
        restore_edited_entry(&db, RECORD_ENTRY, "restore-record-fill", "snap-record-fill");
    for i in 0..4 {
        product_codex_update(
            &db,
            RECORD_ENTRY,
            entry_version(&db, RECORD_ENTRY),
            &format!("復元の後の編集{i}"),
        );
    }
    let current = entry_version(&db, RECORD_ENTRY);
    assert_eq!(current, restored + 4);
    assert_eq!(
        entry_state(&db, RECORD_ENTRY),
        format!("復元の後の編集3|[]|v{current}")
    );
    (db, commit, current)
}

#[test]
fn nex_summary_record_checks_the_fill_version_before_feed_continuity() {
    let (db, commit, current) = edited_fill_after_restore();
    assert!(
        record_journal_entity(&db, &commit)["version"]
            .as_i64()
            .unwrap()
            < current
    );
    let before = record_state(&db, &commit);
    assert_refused(
        record_undo(&db, &commit, "record-undo-original-version"),
        &["NEX_COMMIT_ENTRY_EDITED"],
        "undo with the original fill version",
    );
    assert_eq!(record_state(&db, &commit), before);
}

#[test]
fn nex_summary_record_refuses_undo_after_restore_and_later_edit_of_a_fill_and_keeps_the_entry() {
    let (db, commit, current) = edited_fill_after_restore();
    // 取り消しの照合版だけを現在版に合わせ、取り込み時の内容で連続性を検査する。
    record_edit_journal(&db, &commit, |entity| entity["version"] = json!(current));
    let summary = record_raw_summary(&db);
    let rows = record_live_times(&db);
    assert!(rows.is_empty());
    assert_refused(
        record_undo(&db, &commit, "record-undo-after-restore-and-edits"),
        &["NARRATIVE_CHANGE_FEED_DISCONTINUITY"],
        "undo with the current version after the restore and later edits",
    );
    assert_eq!(record_raw_summary(&db), summary);
    assert_eq!(record_live_times(&db), rows);
    assert_eq!(
        entry_state(&db, RECORD_ENTRY),
        format!("復元の後の編集3|[]|v{current}")
    );
}

type RecordLiveRow = (String, i64, i64, String, Option<String>, Option<String>);

fn record_live_rows_with_ids(db: &Database) -> Vec<RecordLiveRow> {
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT id, from_pos, to_pos, source, model, timestamp FROM authorship_spans
              WHERE codex_entry_id = ?1 AND phase_id IS NULL AND detail_value_id IS NULL
              ORDER BY id",
        )?;
        let rows = stmt
            .query_map([RECORD_ENTRY], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    })
    .expect("read live summary rows with ids")
}

#[test]
fn nex_summary_record_feed_discontinuity_keeps_the_current_summary_row() {
    let (db, commit, current) = edited_fill_after_restore();
    record_insert_row(&db, "kept-row", RECORD_LATER);
    record_edit_journal(&db, &commit, |entity| {
        entity["version"] = json!(current);
        entity["snapshot"]["authorshipSpans"] = json!([{
            "fromPos": 0,
            "toPos": 2,
            "source": "ai",
            "model": "__lane_summary__",
            "chatMsgId": null,
            "traceId": null,
            "timestamp": RECORD_LATER,
            "scope": "base"
        }]);
    });
    let before_snapshot = &record_journal_entity(&db, &commit)["beforeSnapshot"]["authorshipSpans"];
    let before_times = before_snapshot.as_array().expect("authorship span array");
    assert!(before_times
        .iter()
        .all(|row| row["timestamp"] != RECORD_LATER));
    let before = record_live_rows_with_ids(&db);
    assert_eq!(before.len(), 1);
    assert_eq!(before[0].0, "kept-row");
    assert_refused(
        record_undo(&db, &commit, "record-undo-keeps-row"),
        &["NARRATIVE_CHANGE_FEED_DISCONTINUITY"],
        "undo with a current summary row after a feed discontinuity",
    );
    assert_eq!(record_live_rows_with_ids(&db), before);
}

#[test]
fn envelope_revise_and_decide_prepare_apply_succeeds() {
    let db = migrated_db();
    let initial_payload = entry_create("entry-env", "Envelope Hero", "ent:env");
    let (proposal_id, rev1) = seed_single_codex_proposal(
        &db,
        "run-env-apply",
        "set-env-apply",
        "prop-env-apply",
        "codex.entry.create",
        initial_payload.clone(),
    );

    let compiled_payload = entry_create("entry-env", "Envelope Hero", "ent:env");
    let envelope = codex_review_envelope(
        json!({ "editorNotes": "approved via envelope" }),
        "codex.entry.create",
        compiled_payload.clone(),
    );

    let revised = narrative_extraction::narrative_extraction_revise_and_decide_as_human(
        &db,
        ReviseAndDecidePayload {
            run_id: "run-env-apply".to_string(),
            project_id: "project-1".to_string(),
            proposal_id: proposal_id.clone(),
            payload_json: envelope,
            expected_current_revision_id: rev1,
            decision: "approved".to_string(),
            decision_json: Some(json!({ "source": "envelope-test" })),
            created_by: Some("reviewer".to_string()),
            reconciliation_envelope: Some(test_envelope("run-env-apply", "run-env-apply-task")),
            inherit_reconciliation_envelope: None,
        },
    )
    .expect("revise and decide");
    let revision_id = revised["revisionId"].as_str().unwrap().to_string();
    assert_eq!(revised["decision"], "approved");

    let ops = vec![(
        proposal_id.clone(),
        revision_id.clone(),
        "codex.entry.create".to_string(),
        compiled_payload,
    )];
    let apply_payload = build_prepare(
        "req-env-apply",
        "digest-env-apply",
        "set-env-apply",
        "run-env-apply",
        ops,
        vec![],
    );

    enable_manual_apply(&db);
    let applied = prepare_and_apply(&db, apply_payload);
    assert_eq!(applied["status"], "applied");
    assert_eq!(applied["created"].as_array().unwrap().len(), 1);
    assert_eq!(applied["created"][0]["entityId"], "entry-env");

    let entry_count: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM codex_entries WHERE id = 'entry-env'",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(entry_count, 1);
}

#[test]
fn envelope_revision_rejects_operation_payload_mismatch() {
    let db = migrated_db();
    let initial_payload = entry_create("entry-mismatch-env", "Seed", "ent:mismatch-env");
    let (proposal_id, rev1) = seed_single_codex_proposal(
        &db,
        "run-env-mismatch",
        "set-env-mismatch",
        "prop-env-mismatch",
        "codex.entry.create",
        initial_payload,
    );

    let compiled_payload = entry_create("entry-mismatch-env", "Compiled", "ent:mismatch-env");
    let envelope = codex_review_envelope(
        json!({ "note": "stored compiled payload" }),
        "codex.entry.create",
        compiled_payload,
    );

    let revised = narrative_extraction::narrative_extraction_revise_and_decide(
        &db,
        ReviseAndDecidePayload {
            run_id: "run-env-mismatch".to_string(),
            project_id: "project-1".to_string(),
            proposal_id: proposal_id.clone(),
            payload_json: envelope,
            expected_current_revision_id: rev1,
            decision: "approved".to_string(),
            decision_json: None,
            created_by: Some("reviewer".to_string()),
            reconciliation_envelope: Some(test_envelope(
                "run-env-mismatch",
                "run-env-mismatch-task",
            )),
            inherit_reconciliation_envelope: None,
        },
    )
    .expect("revise and decide");
    let revision_id = revised["revisionId"].as_str().unwrap().to_string();

    let mismatched_ops = vec![(
        proposal_id,
        revision_id,
        "codex.entry.create".to_string(),
        entry_create("entry-mismatch-env", "Different", "ent:mismatch-env"),
    )];
    let err = prepare_then_apply(
        &db,
        build_prepare(
            "req-env-mismatch",
            "digest-env-mismatch",
            "set-env-mismatch",
            "run-env-mismatch",
            mismatched_ops,
            vec![],
        ),
    )
    .expect_err("envelope vs operation payload mismatch");
    assert!(
        err.to_string().contains("NEX_PROPOSAL_PAYLOAD_MISMATCH"),
        "unexpected error: {err}"
    );
}

#[test]
fn partial_apply_review_bundle_and_resumable_runs() {
    let db = migrated_db();
    let items = [
        (
            "codex.entry.create",
            entry_create("entry-partial-a", "Alice", "ent:partial-a"),
        ),
        (
            "codex.entry.create",
            entry_create("entry-partial-b", "Bob", "ent:partial-b"),
        ),
    ];
    let pairs = seed_approved_proposals(&db, "run-partial", "set-partial", &items);
    let proposal_a = pairs[0].0.clone();
    let proposal_b = pairs[1].0.clone();

    let applied_a = prepare_and_apply(
        &db,
        build_prepare(
            "req-partial-a",
            "digest-partial-a",
            "set-partial",
            "run-partial",
            ops_from_pairs(&pairs[0..1], &items[0..1]),
            vec![],
        ),
    );
    assert_eq!(applied_a["status"], "applied");

    let bundle = narrative_extraction::narrative_extraction_get_run_review_bundle(
        &db,
        RunRefPayload {
            run_id: "run-partial".to_string(),
            project_id: "project-1".to_string(),
            chronicle_blocked_discard: None,
        },
    )
    .expect("review bundle");

    let proposals = bundle["proposals"].as_array().expect("proposals");
    assert_eq!(proposals.len(), 2);

    let row_a = proposals
        .iter()
        .find(|row| row["proposalId"] == proposal_a)
        .expect("proposal A");
    let row_b = proposals
        .iter()
        .find(|row| row["proposalId"] == proposal_b)
        .expect("proposal B");

    assert!(row_a["application"].is_object());
    assert_eq!(row_a["application"]["appliedEntityId"], "entry-partial-a");
    assert!(row_b["application"].is_null());

    let listed = narrative_extraction::narrative_extraction_list_resumable_runs(
        &db,
        ListResumableRunsPayload {
            project_id: "project-1".to_string(),
            surface_path_id: Some("codex.extract".to_string()),
            limit: Some(20),
        },
    )
    .expect("list resumable");
    let run_ids: Vec<&str> = listed
        .as_array()
        .expect("array")
        .iter()
        .map(|row| row["runId"].as_str().unwrap())
        .collect();
    assert!(run_ids.contains(&"run-partial"));

    let applied_b = prepare_and_apply(
        &db,
        build_prepare(
            "req-partial-b",
            "digest-partial-b",
            "set-partial",
            "run-partial",
            ops_from_pairs(&pairs[1..2], &items[1..2]),
            vec![],
        ),
    );
    assert_eq!(applied_b["status"], "applied");
    assert_eq!(applied_b["created"].as_array().unwrap().len(), 1);
    assert_eq!(applied_b["created"][0]["entityId"], "entry-partial-b");

    let entry_count: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row("SELECT COUNT(*) FROM codex_entries", [], |r| r.get(0))?)
        })
        .unwrap();
    assert_eq!(entry_count, 2);
}

#[test]
fn partial_apply_then_relation_with_existing_binding_seed() {
    let db = migrated_db();
    let items = [
        (
            "codex.entry.create",
            entry_create("entry-partial-rel-a", "Alice", "ent:partial-rel-a"),
        ),
        (
            "codex.entry.create",
            entry_create("entry-partial-rel-b", "Bob", "ent:partial-rel-b"),
        ),
        (
            "codex.relation.create",
            relation_create(
                "rel-partial-rel",
                "ent:partial-rel-a",
                "ent:partial-rel-b",
                None,
            ),
        ),
    ];
    let pairs = seed_approved_proposals(&db, "run-partial-rel", "set-partial-rel", &items);

    let applied_a = prepare_and_apply(
        &db,
        build_prepare(
            "req-partial-rel-a",
            "digest-partial-rel-a",
            "set-partial-rel",
            "run-partial-rel",
            ops_from_pairs(&pairs[0..1], &items[0..1]),
            vec![],
        ),
    );
    assert_eq!(applied_a["status"], "applied");
    assert_eq!(applied_a["created"].as_array().unwrap().len(), 1);
    assert_eq!(applied_a["created"][0]["entityId"], "entry-partial-rel-a");

    let applied_b = prepare_and_apply(
        &db,
        build_prepare(
            "req-partial-rel-b",
            "digest-partial-rel-b",
            "set-partial-rel",
            "run-partial-rel",
            ops_from_pairs(&pairs[1..3], &items[1..3]),
            vec![EntityBindingSeed {
                narrative_entity_id: "ent:partial-rel-a".to_string(),
                codex_entry_id: "entry-partial-rel-a".to_string(),
                source: "existing".to_string(),
            }],
        ),
    );
    assert_eq!(applied_b["status"], "applied");

    let created = applied_b["created"].as_array().expect("created");
    assert_eq!(created.len(), 2);
    let entity_kinds: Vec<&str> = created
        .iter()
        .map(|row| row["entityKind"].as_str().unwrap())
        .collect();
    assert!(entity_kinds.contains(&"codex_entry"));
    assert!(entity_kinds.contains(&"codex_relation"));

    let entry_count: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row("SELECT COUNT(*) FROM codex_entries", [], |r| r.get(0))?)
        })
        .unwrap();
    let relation_count: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row("SELECT COUNT(*) FROM codex_relations", [], |r| r.get(0))?)
        })
        .unwrap();
    assert_eq!(entry_count, 2);
    assert_eq!(relation_count, 1);
}

#[test]
fn applied_proposal_rejects_revision_and_revise_and_decide() {
    let db = migrated_db();
    let items = [(
        "codex.entry.create",
        entry_create("entry-applied-guard", "Guard", "ent:applied-guard"),
    )];
    let pairs = seed_approved_proposals(&db, "run-applied-guard", "set-applied-guard", &items);
    let proposal_id = pairs[0].0.clone();
    let revision_id = pairs[0].1.clone();

    prepare_and_apply(
        &db,
        build_prepare(
            "req-applied-guard",
            "digest-applied-guard",
            "set-applied-guard",
            "run-applied-guard",
            ops_from_pairs(&pairs, &items),
            vec![],
        ),
    );

    let revision_err = narrative_extraction::narrative_extraction_append_revision(
        &db,
        AppendRevisionPayload {
            run_id: "run-applied-guard".to_string(),
            project_id: "project-1".to_string(),
            proposal_id: proposal_id.clone(),
            payload_json: entry_create("entry-applied-guard", "Revised", "ent:applied-guard"),
            expected_current_revision_id: revision_id.clone(),
            created_by: Some("test".to_string()),
            reconciliation_envelope: None,
            inherit_reconciliation_envelope: None,
        },
    )
    .expect_err("revision after apply");
    assert!(
        revision_err
            .to_string()
            .contains("NEX_PROPOSAL_ALREADY_APPLIED"),
        "unexpected error: {revision_err}"
    );

    let revise_err = narrative_extraction::narrative_extraction_revise_and_decide(
        &db,
        ReviseAndDecidePayload {
            run_id: "run-applied-guard".to_string(),
            project_id: "project-1".to_string(),
            proposal_id,
            payload_json: entry_create("entry-applied-guard", "Revised", "ent:applied-guard"),
            expected_current_revision_id: revision_id,
            decision: "approved".to_string(),
            decision_json: None,
            created_by: Some("test".to_string()),
            reconciliation_envelope: None,
            inherit_reconciliation_envelope: None,
        },
    )
    .expect_err("revise_and_decide after apply");
    assert!(
        revise_err
            .to_string()
            .contains("NEX_PROPOSAL_ALREADY_APPLIED"),
        "unexpected error: {revise_err}"
    );
}

#[test]
fn prepare_apply_then_status_first_retry_is_idempotent() {
    let db = migrated_db();
    let items = [(
        "codex.entry.create",
        entry_create("entry-retry", "Retry Hero", "ent:retry"),
    )];
    let pairs = seed_approved_proposals(&db, "run-retry", "set-retry", &items);
    let request_id = "req-retry-idem";
    let plan_digest = "digest-retry-idem";

    let ops = ops_from_pairs(&pairs, &items);
    let apply_payload = build_prepare(
        request_id,
        plan_digest,
        "set-retry",
        "run-retry",
        ops.clone(),
        vec![],
    );

    enable_manual_apply(&db);
    let prepared =
        narrative_extraction::narrative_extraction_prepare_commit(&db, apply_payload.clone())
            .expect("prepare");
    assert_eq!(prepared["ok"], true);

    let applied = narrative_extraction::narrative_extraction_apply_commit(
        &db,
        ApplyCommitPayload {
            project_id: apply_payload.project_id.clone(),
            prepared_commit_id: prepared["preparedCommitId"].as_str().unwrap().to_string(),
            request_id: apply_payload.request_id.clone(),
            session_id: apply_payload.session_id.clone(),
            expected_version: prepared["version"].as_i64(),
        },
    )
    .expect("apply");
    assert_eq!(applied["status"], "applied");
    assert_eq!(applied["created"].as_array().unwrap().len(), 1);
    assert_eq!(applied["created"][0]["entityId"], "entry-retry");

    let status = narrative_extraction::narrative_extraction_get_commit_status(
        &db,
        GetCommitStatusPayload {
            project_id: "project-1".to_string(),
            commit_id: None,
            request_id: Some(request_id.to_string()),
        },
    )
    .expect("status");
    assert_eq!(status["found"], true);
    assert_eq!(status["status"], "applied");
    assert!(status["receipt"].is_object(), "receipt must be present");

    // Product retry path: status-first short-circuit, then idempotent apply replay.
    let status_again = narrative_extraction::narrative_extraction_get_commit_status(
        &db,
        GetCommitStatusPayload {
            project_id: "project-1".to_string(),
            commit_id: None,
            request_id: Some(request_id.to_string()),
        },
    )
    .expect("status again");
    assert_eq!(status_again["found"], true);
    assert_eq!(status_again["status"], "applied");

    let replayed = narrative_extraction::narrative_extraction_apply_commit(
        &db,
        ApplyCommitPayload {
            project_id: apply_payload.project_id.clone(),
            prepared_commit_id: prepared["preparedCommitId"].as_str().unwrap().to_string(),
            request_id: apply_payload.request_id.clone(),
            session_id: apply_payload.session_id.clone(),
            expected_version: None,
        },
    )
    .expect("replay");
    assert!(
        replayed["status"] == "applied" || replayed["idempotentReplay"] == true,
        "replay should report applied or idempotentReplay: {replayed}"
    );
    assert_eq!(replayed["commitId"], applied["commitId"]);

    let entry_count: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row("SELECT COUNT(*) FROM codex_entries", [], |r| r.get(0))?)
        })
        .unwrap();
    assert_eq!(entry_count, 1);

    let (feed_transactions, feed_events, correlated_to_canonical): (i64, i64, i64) = db
        .with_conn(|conn| {
            Ok((
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_change_transactions
                      WHERE project_id = 'project-1'
                        AND source_domain = 'narrative.commit.apply'
                        AND request_id = ?1",
                    [request_id],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*)
                       FROM narrative_change_events e
                       INNER JOIN narrative_change_transactions t
                         ON t.project_id = e.project_id AND t.id = e.transaction_id
                      WHERE t.project_id = 'project-1'
                        AND t.source_domain = 'narrative.commit.apply'
                        AND t.request_id = ?1",
                    [request_id],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*)
                       FROM narrative_change_transactions t
                       INNER JOIN change_events c
                         ON c.project_id = t.project_id
                        AND c.event_uid = t.source_change_event_uid
                        AND c.sequence = t.source_change_event_sequence
                      WHERE t.project_id = 'project-1'
                        AND t.source_domain = 'narrative.commit.apply'
                        AND t.request_id = ?1",
                    [request_id],
                    |row| row.get(0),
                )?,
            ))
        })
        .expect("inspect retry feed");
    assert_eq!(
        feed_transactions, 1,
        "retry must not duplicate feed transaction"
    );
    assert_eq!(feed_events, 1, "retry must not duplicate feed event");
    assert_eq!(
        correlated_to_canonical, 1,
        "feed must reference the audit ledger"
    );

    // Re-prepare with the same ops fails once applied — status-first avoids this.
    // For codex.entry.create, ensure_entry_id_available rejects the duplicate entry id
    // before ensure_proposal_not_applied runs; proposal consumption is still proven below.
    let prepare_err = narrative_extraction::narrative_extraction_prepare_commit(
        &db,
        PrepareCommitPayload {
            project_id: "project-1".to_string(),
            run_id: "run-retry".to_string(),
            proposal_set_id: "set-retry".to_string(),
            request_id: "req-retry-second-prepare".to_string(),
            plan_digest: "digest-retry-second-prepare".to_string(),
            session_id: "sess-codex".to_string(),
            surface: Some("narrative-extraction".to_string()),
            operations: ops
                .iter()
                .map(
                    |(proposal_id, revision_id, kind, payload)| CommitOperation {
                        kind: kind.clone(),
                        payload: payload.clone(),
                        proposal_id: proposal_id.clone(),
                        revision_id: revision_id.clone(),
                    },
                )
                .collect(),
            applications: ops
                .iter()
                .map(|(proposal_id, revision_id, _, _)| CommitApplicationRef {
                    proposal_id: proposal_id.clone(),
                    revision_id: revision_id.clone(),
                })
                .collect(),
            expected_tail_ordinal: None,
            entity_bindings: vec![],
            expected_calendar_version: None,
        },
    )
    .expect_err("second prepare should fail");
    assert!(
        prepare_err.to_string().contains("already exists"),
        "re-prepare with same entry.create ops must fail: {prepare_err}"
    );

    let revision_err = narrative_extraction::narrative_extraction_append_revision(
        &db,
        AppendRevisionPayload {
            run_id: "run-retry".to_string(),
            project_id: "project-1".to_string(),
            proposal_id: pairs[0].0.clone(),
            payload_json: entry_create("entry-retry", "Retry Hero", "ent:retry"),
            expected_current_revision_id: pairs[0].1.clone(),
            created_by: Some("test".to_string()),
            reconciliation_envelope: None,
            inherit_reconciliation_envelope: None,
        },
    )
    .expect_err("revision after apply");
    assert!(
        revision_err
            .to_string()
            .contains("NEX_PROPOSAL_ALREADY_APPLIED"),
        "proposal must be marked applied: {revision_err}"
    );
}

/// Gate C2 Lane H (`application_contributions.rs`, wired in C2-T1):
/// applying a Commit must record one `narrative_application_contributions`
/// row per field `field_authority::affected_fields` reports for the
/// operation, all under the real `narrative_proposal_applications.id` --
/// not a fabricated identifier -- and all `target_state = 'unchanged'`
/// (this write just landed, so it matches exactly what was applied).
#[test]
fn apply_commit_records_application_contributions_per_affected_field() {
    let db = migrated_db();
    let items = [(
        "codex.entry.create",
        entry_create("entry-contrib", "Contrib Hero", "ent:contrib"),
    )];
    let pairs = seed_approved_proposals(&db, "run-contrib", "set-contrib", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-contrib",
            "digest-contrib",
            "set-contrib",
            "run-contrib",
            ops_from_pairs(&pairs, &items),
            vec![],
        ),
    );
    assert_eq!(applied["status"], "applied");

    let proposal_id = pairs[0].0.clone();
    let revision_id = pairs[0].1.clone();
    let application_id: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT id FROM narrative_proposal_applications
                  WHERE proposal_id = ?1 AND revision_id = ?2",
                [&proposal_id, &revision_id],
                |row| row.get(0),
            )?)
        })
        .expect("find application id");

    let mut rows: Vec<(String, String, String)> = db
        .with_conn(|conn| {
            let mut statement = conn.prepare(
                "SELECT target_object_identity, field_path, target_state
                   FROM narrative_application_contributions
                  WHERE project_id = 'project-1' AND application_id = ?1
                  ORDER BY field_path ASC",
            )?;
            let rows = statement
                .query_map([&application_id], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .expect("read application contributions");
    rows.sort();

    let expected_fields = [
        "/aliases",
        "/content",
        "/name",
        "/parentId",
        "/summary",
        "/type",
    ];
    assert_eq!(
        rows.len(),
        expected_fields.len(),
        "one contribution row per codex.entry.create affected field: {rows:?}"
    );
    for (identity, field_path, target_state) in &rows {
        assert_eq!(identity, "codex-entry:entry-contrib");
        assert!(
            expected_fields.contains(&field_path.as_str()),
            "unexpected field path: {field_path}"
        );
        assert_eq!(target_state, "unchanged");
    }

    // SCHEMA 29 provenance. `baseline_sequence` is the canonical
    // `change_events.sequence` this commit's own write landed on -- the
    // self-stale guard's lower bound, without which a later evaluation would
    // read the Apply's own event as proof the Source moved and mark the
    // Application stale the moment it was applied. It only exists once the
    // canonical append has returned, which is why the Contribution loop runs
    // after it; this pins that ordering.
    let (commit_ids, baselines): (Vec<String>, Vec<Option<i64>>) = db
        .with_conn(|conn| {
            let mut statement = conn.prepare(
                "SELECT commit_id, baseline_sequence
                   FROM narrative_application_contributions
                  WHERE project_id = 'project-1' AND application_id = ?1",
            )?;
            let rows = statement
                .query_map([&application_id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, Option<i64>>(1)?))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows.into_iter().unzip())
        })
        .expect("read contribution provenance");

    let canonical_sequence: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT sequence FROM change_events
                  WHERE project_id = 'project-1' AND op_type = 'narrative.commit.apply'
                  ORDER BY sequence DESC LIMIT 1",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("read the canonical apply event sequence");

    assert!(
        commit_ids.iter().all(|id| !id.is_empty()),
        "every Contribution must name the Commit that produced it"
    );
    assert!(
        baselines
            .iter()
            .all(|baseline| *baseline == Some(canonical_sequence)),
        "every Contribution must carry this commit's own canonical sequence          ({canonical_sequence}), got {baselines:?}"
    );
}

// --- bind-existing の undo / redo ------------------------------------------
//
// bind-existing は既存の Codex Entry の行を一切書かない。undo / redo も
// Entry の行（内容・版）に触れず、作者が作った Entry を消してはならない。

fn seed_existing_entry(db: &Database, entry_id: &str, version: i64) {
    db.execute(
        "INSERT INTO codex_entries
            (id, project_id, type, name, aliases, summary, content, parent_id, version, created_at, updated_at)
         VALUES (?, 'project-1', 'character', 'Existing', '[\"旧\"]', '作者の要約', '{}', NULL, ?, 't', 't')",
        &[
            Value::String(entry_id.to_string()),
            Value::Number(version.into()),
        ],
        "run",
    )
    .expect("seed existing");
}

fn bind_op(entry_id: &str, narrative_entity_id: &str, base_version: i64) -> Value {
    json!({
        "entryId": entry_id,
        "narrativeEntityId": narrative_entity_id,
        "baseVersion": base_version
    })
}

fn existing_binding(narrative_entity_id: &str, entry_id: &str) -> EntityBindingSeed {
    EntityBindingSeed {
        narrative_entity_id: narrative_entity_id.to_string(),
        codex_entry_id: entry_id.to_string(),
        source: "existing".to_string(),
    }
}

/// Entry の行全体（updated_at を含む）。不変であることの比較に使う。
fn entry_row_fingerprint(db: &Database, entry_id: &str) -> Option<String> {
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT type || '|' || name || '|' || COALESCE(aliases,'') || '|' ||
                    COALESCE(summary,'') || '|' || COALESCE(content,'') || '|' ||
                    COALESCE(parent_id,'') || '|' || version || '|' || updated_at
               FROM codex_entries WHERE id = ?1",
        )?;
        let mut rows = stmt.query([entry_id])?;
        Ok(match rows.next()? {
            Some(row) => Some(row.get::<_, String>(0)?),
            None => None,
        })
    })
    .unwrap()
}

fn commit_replay_payload(commit_id: &str, request_id: &str) -> UndoCommitPayload {
    UndoCommitPayload {
        project_id: "project-1".to_string(),
        session_id: "sess".to_string(),
        surface: None,
        commit_id: Some(commit_id.to_string()),
        request_id: Some(request_id.to_string()),
    }
}

fn count_rows(db: &Database, sql: &str) -> i64 {
    db.with_conn(|conn| Ok(conn.query_row(sql, [], |r| r.get(0))?))
        .unwrap()
}

#[test]
fn bind_existing_undo_redo_never_touches_entry_row() {
    let db = migrated_db();
    seed_existing_entry(&db, "entry-bind-1", 3);
    let before = entry_row_fingerprint(&db, "entry-bind-1").unwrap();

    let items = [(
        "codex.entity.bind-existing",
        bind_op("entry-bind-1", "ent:bind-1", 3),
    )];
    let pairs = seed_approved_proposals(&db, "run-bind-1", "set-bind-1", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-bind-1",
            "digest-bind-1",
            "set-bind-1",
            "run-bind-1",
            ops_from_pairs(&pairs, &items),
            vec![existing_binding("ent:bind-1", "entry-bind-1")],
        ),
    );
    assert_eq!(applied["status"], "applied");
    assert_eq!(
        entry_row_fingerprint(&db, "entry-bind-1").as_deref(),
        Some(before.as_str()),
        "bind apply must not write the entry row"
    );
    let commit_id = applied["commitId"].as_str().unwrap().to_string();

    for cycle in 1..=2 {
        let undone = narrative_extraction::narrative_extraction_undo_commit(
            &db,
            commit_replay_payload(&commit_id, &format!("bind-undo-{cycle}")),
        )
        .unwrap_or_else(|err| panic!("undo cycle {cycle}: {err}"));
        assert_eq!(undone["status"], "undone");
        assert_eq!(
            entry_row_fingerprint(&db, "entry-bind-1").as_deref(),
            Some(before.as_str()),
            "undo of bind must leave the author's entry untouched (cycle {cycle})"
        );

        let redone = narrative_extraction::narrative_extraction_redo_commit(
            &db,
            commit_replay_payload(&commit_id, &format!("bind-redo-{cycle}")),
        )
        .unwrap_or_else(|err| panic!("redo cycle {cycle}: {err}"));
        assert_eq!(redone["status"], "redone");
        assert_eq!(
            entry_row_fingerprint(&db, "entry-bind-1").as_deref(),
            Some(before.as_str()),
            "redo of bind must not rewrite the entry (cycle {cycle})"
        );
    }

    let undone_final = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        commit_replay_payload(&commit_id, "bind-undo-final"),
    )
    .expect("final undo");
    assert_eq!(undone_final["status"], "undone");
    assert_eq!(
        entry_row_fingerprint(&db, "entry-bind-1").as_deref(),
        Some(before.as_str())
    );
}

#[test]
fn bind_existing_undo_does_not_hit_external_dependency_or_later_edits() {
    let db = migrated_db();
    seed_existing_entry(&db, "entry-bind-dep", 3);
    seed_existing_entry(&db, "entry-bind-other", 1);

    let items = [(
        "codex.entity.bind-existing",
        bind_op("entry-bind-dep", "ent:bind-dep", 3),
    )];
    let pairs = seed_approved_proposals(&db, "run-bind-dep", "set-bind-dep", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-bind-dep",
            "digest-bind-dep",
            "set-bind-dep",
            "run-bind-dep",
            ops_from_pairs(&pairs, &items),
            vec![existing_binding("ent:bind-dep", "entry-bind-dep")],
        ),
    );
    let commit_id = applied["commitId"].as_str().unwrap().to_string();

    // bind 後に作者が関係を足し、Entry を編集する（版が進む）。
    db.execute(
        "INSERT INTO codex_relations
            (id, project_id, from_codex_id, to_codex_id, relation_type, label,
             directionality, inverse_label, semantic_key, version, created_at, updated_at)
         VALUES ('rel-bind-ext', 'project-1', 'entry-bind-dep', 'entry-bind-other', 'enemy', '敵',
                 'symmetric', '敵', 's\tproject-1\tentry-bind-dep\tentry-bind-other\tenemy\t敵', 1, 't', 't')",
        &[],
        "run",
    )
    .expect("external relation");
    db.execute(
        "UPDATE codex_entries SET summary = '作者が後で編集', version = 4, updated_at = 'u'
          WHERE id = 'entry-bind-dep'",
        &[],
        "run",
    )
    .expect("author edit");
    let edited = entry_row_fingerprint(&db, "entry-bind-dep").unwrap();

    // bind 自身は依存を作っていないので、作者の関係・編集は undo を妨げず、保持される。
    let undone = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        commit_replay_payload(&commit_id, "bind-dep-undo"),
    )
    .expect("undo of bind must not be blocked by author-owned dependencies");
    assert_eq!(undone["status"], "undone");
    assert_eq!(
        entry_row_fingerprint(&db, "entry-bind-dep").as_deref(),
        Some(edited.as_str())
    );
    assert_eq!(
        count_rows(
            &db,
            "SELECT COUNT(*) FROM codex_relations WHERE id = 'rel-bind-ext'"
        ),
        1
    );

    let redone = narrative_extraction::narrative_extraction_redo_commit(
        &db,
        commit_replay_payload(&commit_id, "bind-dep-redo"),
    )
    .expect("redo of bind");
    assert_eq!(redone["status"], "redone");
    assert_eq!(
        entry_row_fingerprint(&db, "entry-bind-dep").as_deref(),
        Some(edited.as_str()),
        "redo of bind must not rewrite or recreate the entry"
    );
}

#[test]
fn bind_existing_redo_refuses_when_bound_entry_was_deleted() {
    let db = migrated_db();
    seed_existing_entry(&db, "entry-bind-gone", 1);
    let items = [(
        "codex.entity.bind-existing",
        bind_op("entry-bind-gone", "ent:bind-gone", 1),
    )];
    let pairs = seed_approved_proposals(&db, "run-bind-gone", "set-bind-gone", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-bind-gone",
            "digest-bind-gone",
            "set-bind-gone",
            "run-bind-gone",
            ops_from_pairs(&pairs, &items),
            vec![existing_binding("ent:bind-gone", "entry-bind-gone")],
        ),
    );
    let commit_id = applied["commitId"].as_str().unwrap().to_string();
    narrative_extraction::narrative_extraction_undo_commit(
        &db,
        commit_replay_payload(&commit_id, "bind-gone-undo"),
    )
    .expect("undo");
    db.execute(
        "DELETE FROM codex_entries WHERE id = 'entry-bind-gone'",
        &[],
        "run",
    )
    .expect("author deletes entry");

    let err = narrative_extraction::narrative_extraction_redo_commit(
        &db,
        commit_replay_payload(&commit_id, "bind-gone-redo"),
    )
    .expect_err("redo must not recreate the author's deleted entry");
    assert!(err.to_string().contains("NEX_COMMIT_ENTRY_EDITED"), "{err}");
    assert!(entry_row_fingerprint(&db, "entry-bind-gone").is_none());
}

#[test]
fn bind_with_patch_and_create_round_trips_and_only_removes_the_created_entry() {
    let db = migrated_db();
    seed_existing_entry(&db, "entry-mix-bound", 3);
    seed_existing_entry(&db, "entry-mix-patched", 3);
    let bound_before = entry_row_fingerprint(&db, "entry-mix-bound").unwrap();

    let items = [
        (
            "codex.entity.bind-existing",
            bind_op("entry-mix-bound", "ent:mix-bound", 3),
        ),
        (
            "codex.entry.patch",
            json!({
                "entryId": "entry-mix-patched",
                "baseVersion": 3,
                "aliases": { "kind": "set", "values": ["旧", "灰の目"] },
                "summary": { "kind": "leave" },
                "name": { "kind": "leave" },
                "typeSlug": { "kind": "leave" },
                "parentId": { "kind": "leave" },
                "narrativeEntityId": "ent:mix-patched"
            }),
        ),
        (
            "codex.entry.create",
            entry_create("entry-mix-new", "Belka", "ent:mix-new"),
        ),
        (
            "codex.relation.create",
            relation_create("rel-mix", "ent:mix-bound", "ent:mix-new", None),
        ),
    ];
    let pairs = seed_approved_proposals(&db, "run-mix", "set-mix", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-mix",
            "digest-mix",
            "set-mix",
            "run-mix",
            ops_from_pairs(&pairs, &items),
            vec![
                existing_binding("ent:mix-bound", "entry-mix-bound"),
                existing_binding("ent:mix-patched", "entry-mix-patched"),
            ],
        ),
    );
    assert_eq!(applied["status"], "applied");
    let commit_id = applied["commitId"].as_str().unwrap().to_string();
    assert_eq!(
        entry_row_fingerprint(&db, "entry-mix-bound").as_deref(),
        Some(bound_before.as_str())
    );

    for cycle in 1..=2 {
        narrative_extraction::narrative_extraction_undo_commit(
            &db,
            commit_replay_payload(&commit_id, &format!("mix-undo-{cycle}")),
        )
        .unwrap_or_else(|err| panic!("undo cycle {cycle}: {err}"));
        // bind した既存 Entry は残り、create した Entry と関係だけが消える。
        assert_eq!(
            entry_row_fingerprint(&db, "entry-mix-bound").as_deref(),
            Some(bound_before.as_str()),
            "bound entry survives undo (cycle {cycle})"
        );
        assert!(entry_row_fingerprint(&db, "entry-mix-new").is_none());
        assert_eq!(
            count_rows(
                &db,
                "SELECT COUNT(*) FROM codex_relations WHERE id = 'rel-mix'"
            ),
            0
        );
        let patched = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT aliases FROM codex_entries WHERE id = 'entry-mix-patched'",
                    [],
                    |r| r.get::<_, String>(0),
                )?)
            })
            .unwrap();
        assert!(!patched.contains("灰の目"), "patch is rolled back");

        narrative_extraction::narrative_extraction_redo_commit(
            &db,
            commit_replay_payload(&commit_id, &format!("mix-redo-{cycle}")),
        )
        .unwrap_or_else(|err| panic!("redo cycle {cycle}: {err}"));
        assert_eq!(
            entry_row_fingerprint(&db, "entry-mix-bound").as_deref(),
            Some(bound_before.as_str()),
            "bound entry is untouched by redo (cycle {cycle})"
        );
        assert!(entry_row_fingerprint(&db, "entry-mix-new").is_some());
        assert_eq!(
            count_rows(
                &db,
                "SELECT COUNT(*) FROM codex_relations WHERE id = 'rel-mix'"
            ),
            1
        );
        assert!(entry_row_fingerprint(&db, "entry-mix-patched")
            .unwrap()
            .contains("灰の目"));
    }
}

#[test]
fn bind_existing_commit_cannot_be_reapplied_after_undo_like_other_commits() {
    // 今の規則：undo した commit の提案は applied のまま（NEX_PROPOSAL_ALREADY_APPLIED）。
    // bind でも create と同じで、undo が bind だけ別の状態にはしない。
    let db = migrated_db();
    seed_existing_entry(&db, "entry-bind-re", 3);
    let items = [(
        "codex.entity.bind-existing",
        bind_op("entry-bind-re", "ent:bind-re", 3),
    )];
    let pairs = seed_approved_proposals(&db, "run-bind-re", "set-bind-re", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-bind-re",
            "digest-bind-re",
            "set-bind-re",
            "run-bind-re",
            ops_from_pairs(&pairs, &items),
            vec![existing_binding("ent:bind-re", "entry-bind-re")],
        ),
    );
    let commit_id = applied["commitId"].as_str().unwrap().to_string();
    narrative_extraction::narrative_extraction_undo_commit(
        &db,
        commit_replay_payload(&commit_id, "bind-re-undo"),
    )
    .expect("undo");
    let err = prepare_then_apply(
        &db,
        build_prepare(
            "req-bind-re-2",
            "digest-bind-re-2",
            "set-bind-re",
            "run-bind-re",
            ops_from_pairs(&pairs, &items),
            vec![existing_binding("ent:bind-re", "entry-bind-re")],
        ),
    )
    .expect_err("re-apply of the same proposal");
    assert!(
        err.to_string().contains("NEX_PROPOSAL_ALREADY_APPLIED"),
        "{err}"
    );
    assert!(entry_row_fingerprint(&db, "entry-bind-re").is_some());
}

/// undo／redo が ledger（Field Authority・applications・依存・freshness・Contribution）を
/// 動かさない、という既存の規則を比べるための写し。
fn ledger_state(db: &Database) -> String {
    let q = |sql: &str| -> String {
        db.with_conn(|conn| {
            let mut stmt = conn.prepare(sql)?;
            let n = stmt.column_count();
            let rows = stmt.query_map([], |row| {
                let mut cols = Vec::new();
                for i in 0..n {
                    let v: rusqlite::types::Value = row.get(i)?;
                    cols.push(format!("{v:?}"));
                }
                Ok(cols.join(","))
            })?;
            let mut out: Vec<String> = Vec::new();
            for r in rows {
                out.push(r?);
            }
            Ok(out.join(" ; "))
        })
        .unwrap()
    };
    format!(
        "FA[{}] APPS[{}] DEP[{}] FRESH[{}] CONTR[{}]",
        q("SELECT entity_kind, entity_id, field_path, owner_kind FROM narrative_field_authority ORDER BY 1,2,3"),
        q("SELECT COUNT(*) FROM narrative_proposal_applications"),
        q("SELECT COUNT(*) FROM narrative_projection_dependencies"),
        q("SELECT status FROM narrative_projection_freshness ORDER BY application_id"),
        q("SELECT field_path, target_state FROM narrative_application_contributions ORDER BY 1,2"),
    )
}

#[test]
fn bind_existing_undo_redo_leaves_ledger_like_patch_does() {
    // bind が書いた付随の記録（/narrativeEntityId の Field Authority、applications、依存、
    // freshness、Contribution）は、undo／redo で動かない。patch の commit でも同じ
    // （undo は Entry の行以外の ledger を巻き戻さない既存の規則）なので、両者で
    // 「apply 後＝undo 後＝redo 後」が成り立つことを揃えて確かめる。
    for kind in ["bind", "patch"] {
        let db = migrated_db();
        seed_existing_entry(&db, "entry-l", 3);
        let items = if kind == "bind" {
            [("codex.entity.bind-existing", bind_op("entry-l", "ent:l", 3))]
        } else {
            [(
                "codex.entry.patch",
                json!({
                    "entryId": "entry-l", "baseVersion": 3,
                    "aliases": { "kind": "set", "values": ["旧", "灰の目"] },
                    "summary": { "kind": "leave" }, "name": { "kind": "leave" },
                    "typeSlug": { "kind": "leave" }, "parentId": { "kind": "leave" },
                    "narrativeEntityId": "ent:l"
                }),
            )]
        };
        let pairs = seed_approved_proposals(&db, "run-l", "set-l", &items);
        let applied = prepare_and_apply(
            &db,
            build_prepare(
                "req-l",
                "dg-l",
                "set-l",
                "run-l",
                ops_from_pairs(&pairs, &items),
                vec![existing_binding("ent:l", "entry-l")],
            ),
        );
        let commit_id = applied["commitId"].as_str().unwrap().to_string();
        let applied_state = ledger_state(&db);
        if kind == "bind" {
            assert!(
                applied_state.contains("/narrativeEntityId"),
                "{applied_state}"
            );
        }
        narrative_extraction::narrative_extraction_undo_commit(
            &db,
            commit_replay_payload(&commit_id, "l-undo"),
        )
        .unwrap();
        assert_eq!(ledger_state(&db), applied_state, "{kind}: undo");
        narrative_extraction::narrative_extraction_redo_commit(
            &db,
            commit_replay_payload(&commit_id, "l-redo"),
        )
        .unwrap();
        assert_eq!(ledger_state(&db), applied_state, "{kind}: redo");
    }
}

fn product_codex_update(db: &Database, entry_id: &str, base_version: i64, summary: &str) {
    let payload: grimodex_db::agent_writes::AgentCodexUpdatePayload =
        serde_json::from_value(json!({
            "projectId": "project-1",
            "sessionId": "sess-author",
            "surface": "codex-editor",
            "entryId": entry_id,
            "baseVersion": base_version,
            "summary": summary,
            "name": null,
            "content": null,
            "aliases": null
        }))
        .expect("update payload");
    grimodex_db::agent_writes::agent_codex_update_impl(db, payload).expect("product codex update");
}

#[test]
fn bind_existing_undo_redo_survive_author_edit_through_product_write_path() {
    // 製品の書き込み経路は Change Feed の head を進める。bind の undo／redo が古い
    // snapshot 前提の事象を出すと DISCONTINUITY で落ちる。
    let db = migrated_db();
    seed_existing_entry(&db, "entry-bind-pe", 3);
    let items = [(
        "codex.entity.bind-existing",
        bind_op("entry-bind-pe", "ent:pe", 3),
    )];
    let pairs = seed_approved_proposals(&db, "run-pe", "set-pe", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-pe",
            "dg-pe",
            "set-pe",
            "run-pe",
            ops_from_pairs(&pairs, &items),
            vec![existing_binding("ent:pe", "entry-bind-pe")],
        ),
    );
    let commit_id = applied["commitId"].as_str().unwrap().to_string();
    product_codex_update(&db, "entry-bind-pe", 3, "製品経路で編集");
    let edited = entry_row_fingerprint(&db, "entry-bind-pe").unwrap();
    assert!(edited.contains("製品経路で編集"));

    narrative_extraction::narrative_extraction_undo_commit(
        &db,
        commit_replay_payload(&commit_id, "pe-undo"),
    )
    .expect("undo after product-path edit");
    assert_eq!(
        entry_row_fingerprint(&db, "entry-bind-pe").as_deref(),
        Some(edited.as_str())
    );
    narrative_extraction::narrative_extraction_redo_commit(
        &db,
        commit_replay_payload(&commit_id, "pe-redo"),
    )
    .expect("redo after product-path edit");
    assert_eq!(
        entry_row_fingerprint(&db, "entry-bind-pe").as_deref(),
        Some(edited.as_str())
    );
}

fn bind_journal_after_entity_version(db: &Database, commit_id: &str) -> i64 {
    db.with_conn(|conn| {
        let after: String = conn.query_row(
            "SELECT after_json FROM narrative_commit_journals
              WHERE commit_id = ?1 ORDER BY created_at DESC LIMIT 1",
            [commit_id],
            |r| r.get(0),
        )?;
        let v: Value = serde_json::from_str(&after)?;
        let entity = v["entities"]
            .as_array()
            .and_then(|a| a.iter().find(|e| e["opKind"] == "bind"))
            .expect("bind journal entity");
        assert_eq!(
            entity["snapshot"]["version"], entity["version"],
            "journal snapshot and version must agree"
        );
        Ok(entity["version"].as_i64().unwrap())
    })
    .unwrap()
}

#[test]
fn bind_existing_undo_edit_redo_undo_keeps_journal_row_and_entry() {
    // undo の後に作者が Entry を編集（版 3→4）してから redo しても、bind の journal 行は
    // 元の snapshot／版（3）のまま。live の値で上書きすると legacy の Forward 事象の
    // digest が元の apply 時と変わる。往復の最後の undo も通る。
    let db = migrated_db();
    seed_existing_entry(&db, "entry-bind-rt", 3);
    let items = [(
        "codex.entity.bind-existing",
        bind_op("entry-bind-rt", "ent:rt", 3),
    )];
    let pairs = seed_approved_proposals(&db, "run-rt", "set-rt", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-rt",
            "dg-rt",
            "set-rt",
            "run-rt",
            ops_from_pairs(&pairs, &items),
            vec![existing_binding("ent:rt", "entry-bind-rt")],
        ),
    );
    let commit_id = applied["commitId"].as_str().unwrap().to_string();
    assert_eq!(bind_journal_after_entity_version(&db, &commit_id), 3);

    narrative_extraction::narrative_extraction_undo_commit(
        &db,
        commit_replay_payload(&commit_id, "rt-undo-1"),
    )
    .expect("first undo");
    product_codex_update(&db, "entry-bind-rt", 3, "undo の後の編集");
    let edited = entry_row_fingerprint(&db, "entry-bind-rt").unwrap();
    assert!(edited.contains("undo の後の編集"));

    narrative_extraction::narrative_extraction_redo_commit(
        &db,
        commit_replay_payload(&commit_id, "rt-redo"),
    )
    .expect("redo after edit");
    assert_eq!(bind_journal_after_entity_version(&db, &commit_id), 3);
    assert_eq!(
        entry_row_fingerprint(&db, "entry-bind-rt").as_deref(),
        Some(edited.as_str())
    );

    narrative_extraction::narrative_extraction_undo_commit(
        &db,
        commit_replay_payload(&commit_id, "rt-undo-2"),
    )
    .expect("second undo");
    assert_eq!(
        entry_row_fingerprint(&db, "entry-bind-rt").as_deref(),
        Some(edited.as_str())
    );
}

#[test]
fn bind_existing_undo_succeeds_even_if_author_deleted_the_entry_after_apply() {
    let db = migrated_db();
    seed_existing_entry(&db, "entry-bind-pd", 3);
    let items = [(
        "codex.entity.bind-existing",
        bind_op("entry-bind-pd", "ent:pd", 3),
    )];
    let pairs = seed_approved_proposals(&db, "run-pd", "set-pd", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-pd",
            "dg-pd",
            "set-pd",
            "run-pd",
            ops_from_pairs(&pairs, &items),
            vec![existing_binding("ent:pd", "entry-bind-pd")],
        ),
    );
    let commit_id = applied["commitId"].as_str().unwrap().to_string();
    db.execute(
        "DELETE FROM codex_entries WHERE id = 'entry-bind-pd'",
        &[],
        "run",
    )
    .unwrap();
    let undone = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        commit_replay_payload(&commit_id, "pd-undo"),
    )
    .expect("undo has nothing to roll back on the deleted entry");
    assert_eq!(undone["status"], "undone");
    assert!(entry_row_fingerprint(&db, "entry-bind-pd").is_none());
}

fn same_entry_patch_op(entry_id: &str, narrative_entity_id: &str, base_version: i64) -> Value {
    json!({
        "entryId": entry_id,
        "baseVersion": base_version,
        "aliases": { "kind": "set", "values": ["旧", "別名"] },
        "summary": { "kind": "leave" },
        "name": { "kind": "leave" },
        "typeSlug": { "kind": "leave" },
        "parentId": { "kind": "leave" },
        "narrativeEntityId": narrative_entity_id
    })
}

/// 同じ Entry に向く patch（版を上げる）と bind-existing（承認時の版を再検査する）は、
/// commit の中で並んだ順に適用される。bind を先に並べれば通り、patch を先に並べると
/// bind が NEX_CODEX_VERSION_MISMATCH で落ちて commit 全体が失敗する。
/// Apply は bind を先に並べる（TS の orderBindExistingBeforePatch）。
#[test]
fn same_entry_bind_before_patch_commits_and_patch_before_bind_fails_whole_commit() {
    let ok_db = migrated_db();
    seed_existing_entry(&ok_db, "entry-same", 3);
    let items = [
        (
            "codex.entity.bind-existing",
            bind_op("entry-same", "ent:same-bind", 3),
        ),
        (
            "codex.entry.patch",
            same_entry_patch_op("entry-same", "ent:same-patch", 3),
        ),
    ];
    let pairs = seed_approved_proposals(&ok_db, "run-same-ok", "set-same-ok", &items);
    let applied = prepare_and_apply(
        &ok_db,
        build_prepare(
            "req-same-ok",
            "dg-same-ok",
            "set-same-ok",
            "run-same-ok",
            ops_from_pairs(&pairs, &items),
            vec![
                existing_binding("ent:same-bind", "entry-same"),
                existing_binding("ent:same-patch", "entry-same"),
            ],
        ),
    );
    assert_eq!(applied["status"], "applied");
    assert_eq!(
        count_rows(
            &ok_db,
            "SELECT version FROM codex_entries WHERE id = 'entry-same'"
        ),
        4,
        "patch raises the version once; bind does not"
    );

    let failing_db = migrated_db();
    seed_existing_entry(&failing_db, "entry-same", 3);
    let items = [
        (
            "codex.entry.patch",
            same_entry_patch_op("entry-same", "ent:same-patch", 3),
        ),
        (
            "codex.entity.bind-existing",
            bind_op("entry-same", "ent:same-bind", 3),
        ),
    ];
    let pairs = seed_approved_proposals(&failing_db, "run-same-ng", "set-same-ng", &items);
    let err = prepare_then_apply(
        &failing_db,
        build_prepare(
            "req-same-ng",
            "dg-same-ng",
            "set-same-ng",
            "run-same-ng",
            ops_from_pairs(&pairs, &items),
            vec![
                existing_binding("ent:same-bind", "entry-same"),
                existing_binding("ent:same-patch", "entry-same"),
            ],
        ),
    )
    .expect_err("patch before bind on the same entry must fail the whole commit");
    assert!(
        format!("{err:#}").contains("NEX_CODEX_VERSION_MISMATCH"),
        "unexpected error: {err:#}"
    );
    assert_eq!(
        count_rows(
            &failing_db,
            "SELECT version FROM codex_entries WHERE id = 'entry-same'"
        ),
        3,
        "the failed commit rolled back"
    );
}

fn alias_patch_op(
    entry_id: &str,
    narrative_entity_id: &str,
    base_version: i64,
    aliases: &[&str],
) -> Value {
    json!({
        "entryId": entry_id,
        "baseVersion": base_version,
        "aliases": { "kind": "set", "values": aliases },
        "summary": { "kind": "leave" },
        "name": { "kind": "leave" },
        "typeSlug": { "kind": "leave" },
        "parentId": { "kind": "leave" },
        "narrativeEntityId": narrative_entity_id
    })
}

fn entry_aliases(db: &Database, entry_id: &str) -> String {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT aliases FROM codex_entries WHERE id = ?1",
            [entry_id],
            |row| row.get(0),
        )?)
    })
    .expect("read aliases")
}

fn apply_summary_patch_case(
    stored_summary: Option<&str>,
    summary_patch: Option<Value>,
) -> (Database, anyhow::Result<Value>) {
    let db = migrated_db();
    seed_existing_entry(&db, "entry-summary", 3);
    db.execute(
        "UPDATE codex_entries SET summary = ? WHERE id = 'entry-summary'",
        &[json!(stored_summary)],
        "run",
    )
    .expect("seed stored summary");

    let mut patch = alias_patch_op("entry-summary", "ent:summary", 3, &["旧", "新"]);
    if let Some(summary_patch) = summary_patch {
        patch["summary"] = summary_patch;
    } else {
        patch.as_object_mut().unwrap().remove("summary");
    }
    let items = [("codex.entry.patch", patch)];
    let pairs = seed_approved_proposals(&db, "run-summary", "set-summary", &items);
    let result = prepare_then_apply(
        &db,
        build_prepare(
            "req-summary",
            "dg-summary",
            "set-summary",
            "run-summary",
            ops_from_pairs(&pairs, &items),
            vec![existing_binding("ent:summary", "entry-summary")],
        ),
    );
    (db, result)
}

fn stored_patch_summary(db: &Database) -> Option<String> {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT summary FROM codex_entries WHERE id = 'entry-summary'",
            [],
            |row| row.get(0),
        )?)
    })
    .expect("read stored summary")
}

fn assert_alias_patch_preserves_null(summary_patch: Option<Value>) {
    let (db, applied) = apply_summary_patch_case(None, summary_patch);
    assert_eq!(applied.expect("apply alias patch")["status"], "applied");
    assert_eq!(entry_aliases(&db, "entry-summary"), "[\"旧\",\"新\"]");
    assert_eq!(
        count_rows(
            &db,
            "SELECT version FROM codex_entries WHERE id = 'entry-summary'"
        ),
        4
    );
    assert_eq!(stored_patch_summary(&db), None);
}

#[test]
fn nex_patch_nullable_summary_leave_preserves_null() {
    assert_alias_patch_preserves_null(Some(json!({ "kind": "leave" })));
}

#[test]
fn nex_patch_nullable_summary_omission_preserves_null() {
    assert_alias_patch_preserves_null(None);
}

fn assert_patch_writes_summary(stored_summary: Option<&str>, kind: &str) {
    let (db, applied) = apply_summary_patch_case(
        stored_summary,
        Some(json!({ "kind": kind, "value": "短い概要" })),
    );
    assert_eq!(applied.expect("apply summary patch")["status"], "applied");
    assert_eq!(summary_plain(&stored_patch_summary(&db).unwrap()), "短い概要");
}

#[test]
fn nex_patch_nullable_summary_fill_if_empty_fills_null() {
    assert_patch_writes_summary(None, "fill-if-empty");
}

#[test]
fn nex_patch_nullable_summary_set_fills_null() {
    assert_patch_writes_summary(None, "set");
}

#[test]
fn nex_patch_nullable_summary_set_accepts_blank_document() {
    let blank = grimodex_core::summary_document::summary_doc_from_plain(" \t");
    assert_patch_writes_summary(Some(&blank), "set");
}

#[test]
fn nex_patch_nullable_summary_preserves_nonempty_marked_document() {
    let marked = r#"{ "type":"doc", "content":[{"type":"paragraph","content":[{"type":"text","text":"既存","marks":[{"type":"authorship","attrs":{"source":"human"}}]}]}] }"#;
    let (db, applied) = apply_summary_patch_case(
        Some(marked),
        Some(json!({ "kind": "fill-if-empty", "value": "別の概要" })),
    );
    assert_eq!(applied.expect("apply alias patch")["status"], "applied");
    assert_eq!(stored_patch_summary(&db).as_deref(), Some(marked));

    let (db, rejected) = apply_summary_patch_case(
        Some(marked),
        Some(json!({ "kind": "set", "value": "別の概要" })),
    );
    let err = rejected.expect_err("set must refuse a nonempty summary");
    assert!(
        format!("{err:#}").contains("NEX_CODEX_PATCH_SUMMARY_OVERWRITE"),
        "unexpected error: {err:#}"
    );
    assert_eq!(stored_patch_summary(&db).as_deref(), Some(marked));
}

/// 同じ Entry に別名を足す patch が 2 件ある commit は、1 件目が版を上げた後に
/// 2 件目が版の不一致で落ち、commit 全体が巻き戻る（打ち手 1 の §4.2 の 5）。
/// Apply の前の検査（TS）がこの組を止める。
#[test]
fn same_entry_patch_then_patch_fails_whole_commit_and_rolls_back() {
    let db = migrated_db();
    seed_existing_entry(&db, "entry-pp", 3);
    let items = [
        (
            "codex.entry.patch",
            alias_patch_op("entry-pp", "ent:pp-a", 3, &["旧", "甲"]),
        ),
        (
            "codex.entry.patch",
            alias_patch_op("entry-pp", "ent:pp-b", 3, &["旧", "乙"]),
        ),
    ];
    let pairs = seed_approved_proposals(&db, "run-pp", "set-pp", &items);
    let err = prepare_then_apply(
        &db,
        build_prepare(
            "req-pp",
            "dg-pp",
            "set-pp",
            "run-pp",
            ops_from_pairs(&pairs, &items),
            vec![
                existing_binding("ent:pp-a", "entry-pp"),
                existing_binding("ent:pp-b", "entry-pp"),
            ],
        ),
    )
    .expect_err("two patches on the same entry must fail the whole commit");
    // 2 件とも承認時の同じ別名（旧）から組まれるので、2 件目の set は 1 件目が足した「甲」を
    // 含まず、追加のみの検査で落ちる（版の検査より先）。
    assert!(
        format!("{err:#}").contains("NEX_CODEX_PATCH_ALIASES_REMOVAL"),
        "unexpected error: {err:#}"
    );
    assert_eq!(
        count_rows(
            &db,
            "SELECT version FROM codex_entries WHERE id = 'entry-pp'"
        ),
        3,
        "the failed commit rolled back"
    );
    assert_eq!(entry_aliases(&db, "entry-pp"), "[\"旧\"]");

    // 2 件目が 1 件目の追加を含む set でも、版（baseVersion 3）の不一致で落ちる。
    let db = migrated_db();
    seed_existing_entry(&db, "entry-pp", 3);
    let items = [
        (
            "codex.entry.patch",
            alias_patch_op("entry-pp", "ent:pp-a", 3, &["旧", "甲"]),
        ),
        (
            "codex.entry.patch",
            alias_patch_op("entry-pp", "ent:pp-b", 3, &["旧", "甲", "乙"]),
        ),
    ];
    let pairs = seed_approved_proposals(&db, "run-pp2", "set-pp2", &items);
    let err = prepare_then_apply(
        &db,
        build_prepare(
            "req-pp2",
            "dg-pp2",
            "set-pp2",
            "run-pp2",
            ops_from_pairs(&pairs, &items),
            vec![
                existing_binding("ent:pp-a", "entry-pp"),
                existing_binding("ent:pp-b", "entry-pp"),
            ],
        ),
    )
    .expect_err("a superset patch still fails on the version");
    assert!(
        format!("{err:#}").contains("version conflict: expected 3 but database has 4"),
        "unexpected error: {err:#}"
    );
    assert_eq!(
        count_rows(
            &db,
            "SELECT version FROM codex_entries WHERE id = 'entry-pp'"
        ),
        3
    );
    assert_eq!(entry_aliases(&db, "entry-pp"), "[\"旧\"]");
}

/// patch で足した別名は、作者が Codex の編集（製品の更新経路）で消せる。消した後の
/// narrative の undo は、作者の編集を上書きせず NEX_COMMIT_ENTRY_EDITED で止まる
/// （打ち手 1 の着手の条件、§4.3・§14.1）。
#[test]
fn alias_added_by_patch_is_removable_by_author_edit_and_undo_then_stops() {
    let db = migrated_db();
    seed_existing_entry(&db, "entry-rm", 3);
    let items = [(
        "codex.entry.patch",
        alias_patch_op("entry-rm", "ent:rm", 3, &["旧", "リクさん"]),
    )];
    let pairs = seed_approved_proposals(&db, "run-rm", "set-rm", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-rm",
            "dg-rm",
            "set-rm",
            "run-rm",
            ops_from_pairs(&pairs, &items),
            vec![existing_binding("ent:rm", "entry-rm")],
        ),
    );
    let commit_id = applied["commitId"].as_str().unwrap().to_string();
    assert_eq!(entry_aliases(&db, "entry-rm"), "[\"旧\",\"リクさん\"]");
    let version_after_apply = count_rows(
        &db,
        "SELECT version FROM codex_entries WHERE id = 'entry-rm'",
    );

    let payload: grimodex_db::agent_writes::AgentCodexUpdatePayload =
        serde_json::from_value(json!({
            "projectId": "project-1",
            "sessionId": "sess-author",
            "surface": "codex-editor",
            "entryId": "entry-rm",
            "baseVersion": version_after_apply,
            "name": null,
            "summary": null,
            "content": null,
            "aliases": "[\"旧\"]"
        }))
        .expect("update payload");
    grimodex_db::agent_writes::agent_codex_update_impl(&db, payload)
        .expect("author removes the added alias");
    assert_eq!(entry_aliases(&db, "entry-rm"), "[\"旧\"]");

    let err = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        commit_replay_payload(&commit_id, "rm-undo"),
    )
    .expect_err("undo after the author edit must stop");
    assert!(
        format!("{err:#}").contains("NEX_COMMIT_ENTRY_EDITED"),
        "unexpected error: {err:#}"
    );
    assert_eq!(
        entry_aliases(&db, "entry-rm"),
        "[\"旧\"]",
        "the author's edit stays"
    );
}

// --- 取り込み（commit）の undo / redo と、スナップショットの復元（DR-SRC-9、DR-SRC-12） ---
//
// プロジェクトのスナップショットの復元は、行を入れ替えるが object ごとの変更の
// 記録は書かない。ふつうの履歴の Undo／Redo は、元の書き込みが復元の marker より古ければ
// NARRATIVE_CHANGE_FEED_REPLAY_SUPERSEDED_BY_RESTORE で拒まれる（DR-SRC-9。journal の
// replay は snapshot_restore_feed_continuity.rs）。取り込みの undo_commit／redo_commit は
// 確認 88 でこの拒否の対象から外した（DR-SRC-12）。専用の守り（undo.rs の preflight）が
// 復元の後の編集を巻き戻さないことを、実際の復元を通して確かめる。

#[path = "../test-support/snapshot_restore.rs"]
mod snapshot_restore;

/// 復元の記録の形（origin=restore、source_domain=project.snapshot.restore、
/// project-restored の marker）を、公開の append で作る。この試験は commit の
/// undo／redo の経路が同じ入口を通ることを確かめるだけなので、復元そのものは
/// 走らせない（復元の実行は snapshot_restore_feed_continuity.rs）。
fn append_restore_marker(db: &Database, tag: &str) {
    use grimodex_db::change_events::AppendChangeEvent;
    use grimodex_db::narrative_extraction::change_feed::{
        append_canonical_and_narrative_change_in_tx, AppendNarrativeChangeTransactionInput,
        NarrativeChangeCauseKind, NarrativeChangeEventInput, NarrativeChangeOrigin,
    };
    db.with_conn_mut(|conn| {
        let transaction = conn.transaction()?;
        let uid = format!("uid-restore-{tag}");
        append_canonical_and_narrative_change_in_tx(
            &transaction,
            "project-1",
            "sess",
            &AppendChangeEvent {
                event_uid: uid.clone(),
                scene_id: None,
                domain: "revision".to_string(),
                op_type: "project.snapshot.restore".to_string(),
                entity_type: Some("project_snapshot".to_string()),
                entity_id: Some(tag.to_string()),
                payload: "{\"scopes\":[\"codex\"]}".to_string(),
                timestamp: 1_786_000_000_000,
            },
            &AppendNarrativeChangeTransactionInput {
                project_id: "project-1".to_string(),
                request_id: format!("req-restore-{tag}"),
                source_domain: "project.snapshot.restore".to_string(),
                source_change_event_uid: uid,
                cause_kind: NarrativeChangeCauseKind::Forward,
                origin: NarrativeChangeOrigin::Restore,
                original_transaction_id: None,
                commit_id: None,
                journal_id: None,
                undo_journal_id: None,
                application_ids: vec![],
                occurred_at: "2026-11-22T00:00:00.000Z".to_string(),
                events: vec![NarrativeChangeEventInput {
                    object_key: json!({ "kind": "project", "projectId": "project-1" }),
                    change_kind: "schema".to_string(),
                    mutation_kind: "update".to_string(),
                    before_version: None,
                    before_digest: Some(format!("sha256:{}", "a".repeat(64))),
                    after_version: None,
                    after_digest: Some(format!("sha256:{}", "b".repeat(64))),
                    changed_paths: vec!["/".to_string()],
                    text_impact: None,
                    structural_impact: Some(
                        json!({ "event": "project-restored", "requiresFullRebuild": true }),
                    ),
                }],
            },
        )?;
        transaction.commit()?;
        Ok(())
    })
    .expect("append the restore marker");
}

fn apply_entry_commit(db: &Database, tag: &str, entry_id: &str) -> String {
    let items = [(
        "codex.entry.create",
        entry_create(entry_id, tag, &format!("ent:{tag}")),
    )];
    let pairs = seed_approved_proposals(db, &format!("run-{tag}"), &format!("set-{tag}"), &items);
    let applied = prepare_and_apply(
        db,
        build_prepare(
            &format!("req-{tag}"),
            &format!("digest-{tag}"),
            &format!("set-{tag}"),
            &format!("run-{tag}"),
            ops_from_pairs(&pairs, &items),
            vec![],
        ),
    );
    assert_eq!(applied["status"], "applied");
    applied["commitId"].as_str().unwrap().to_string()
}

#[test]
fn nex_codex_apply_undo_redo_flush_both_indexes() -> anyhow::Result<()> {
    let db = migrated_db();
    db.with_conn(|conn| {
        conn.execute("UPDATE projects SET language='en' WHERE id='project-1'", [])?;
        Ok(())
    })?;
    let commit = apply_entry_commit(&db, "fts-nex-needle", "fts-nex-entry");
    codex_fts::assert_writer_fts(&db, "NEX Apply", None)?;

    for (boundary, status, removed) in [
        ("NEX Undo", "undone", Some("fts-nex-needle")),
        ("NEX Redo", "redone", None),
    ] {
        let payload = commit_replay_payload(&commit, boundary);
        let receipt = if status == "undone" {
            narrative_extraction::narrative_extraction_undo_commit(&db, payload)?
        } else {
            narrative_extraction::narrative_extraction_redo_commit(&db, payload)?
        };
        assert_eq!(receipt["status"], status);
        codex_fts::assert_writer_fts(&db, boundary, removed)?;
    }
    Ok(())
}

#[test]
fn undo_created_codex_entry_keeps_the_referencing_scene_writable() -> anyhow::Result<()> {
    use grimodex_db::domain_writes::{tree_node_create, tree_node_delete, tree_node_patch};

    let db = migrated_db();
    let commit = apply_entry_commit(&db, "ref-feed", "entry-ref-feed");
    let wire = |request: &str, data: Value| {
        let mut payload = json!({
            "projectId": "project-1", "requestId": request, "eventUid": request,
            "sessionId": "sess-ref-feed", "origin": "human",
        });
        payload
            .as_object_mut()
            .unwrap()
            .extend(data.as_object().unwrap().clone());
        payload
    };
    let scene = tree_node_create(
        &db,
        serde_json::from_value(wire(
            "ref-scene-create",
            json!({
                "id": "ref-scene", "nodeType": "scene", "title": "Scene", "sortOrder": "a0",
            }),
        ))?,
    )?;
    let patch = |request: &str, base: &Value, fields: Value| {
        tree_node_patch(
            &db,
            serde_json::from_value(wire(
                request,
                json!({
                    "nodeId": "ref-scene", "patch": fields, "baseVersion": base["version"],
                    "bumpVersion": true, "updatedAt": chrono::Utc::now().to_rfc3339(),
                }),
            ))?,
        )
    };
    let assigned = patch(
        "ref-scene-assign",
        &scene,
        json!({"povCharacterId": "entry-ref-feed"}),
    )?;

    let undone = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        commit_replay_payload(&commit, "ref-feed-undo"),
    )?;
    assert_eq!(undone["status"], "undone");
    let edited = patch(
        "ref-scene-title",
        &assigned,
        json!({"title": "Still editable"}),
    )?;
    assert_eq!(edited["title"], "Still editable");
    assert!(edited["povCharacterId"].is_null());
    tree_node_delete(
        &db,
        serde_json::from_value(wire(
            "ref-scene-delete",
            json!({
                "nodeId": "ref-scene",
            }),
        ))?,
    )?;
    Ok(())
}

/// 復元の marker があるだけでは、取り込みの undo／redo は拒まれない（DR-SRC-12。拒否の対象は
/// ふつうの履歴の Undo／Redo だけ）。復元の marker の形は手で作った（判定の確認だけ。復元の
/// 実行は下の試験）。
#[test]
fn a_restore_marker_alone_does_not_refuse_the_undo_or_redo_of_a_commit() {
    let db = migrated_db();
    let applied_before = apply_entry_commit(&db, "rs-a", "entry-rs-a");
    let undone_before = apply_entry_commit(&db, "rs-b", "entry-rs-b");
    narrative_extraction::narrative_extraction_undo_commit(
        &db,
        commit_replay_payload(&undone_before, "rs-b-undo"),
    )
    .expect("undo before the restore");

    append_restore_marker(&db, "r1");

    let undone = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        commit_replay_payload(&applied_before, "rs-a-undo"),
    )
    .expect("undo of a commit older than the restore marker");
    assert_eq!(undone["status"], "undone");
    let redone = narrative_extraction::narrative_extraction_redo_commit(
        &db,
        commit_replay_payload(&undone_before, "rs-b-redo"),
    )
    .expect("redo of a commit older than the restore marker");
    assert_eq!(redone["status"], "redone");
    assert_eq!(
        count_rows(
            &db,
            "SELECT COUNT(*) FROM codex_entries WHERE id = 'entry-rs-a'"
        ),
        0
    );
    assert_eq!(
        count_rows(
            &db,
            "SELECT COUNT(*) FROM codex_entries WHERE id = 'entry-rs-b'"
        ),
        1
    );
}

fn entry_version(db: &Database, id: &str) -> i64 {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT version FROM codex_entries WHERE id = ?1",
            [id],
            |row| row.get(0),
        )?)
    })
    .unwrap()
}

#[test]
fn undo_of_a_patch_is_refused_by_the_feed_when_the_version_matches_but_the_content_differs() {
    let db = migrated_db();
    seed_existing_entry(&db, RECORD_ENTRY, 0);
    record_set_raw_summary(&db, Value::Null);
    let commit = record_chain_set(&db, "patch-head", 0, "編集");
    let before = entry_state(&db, RECORD_ENTRY);
    assert_eq!(entry_version(&db, RECORD_ENTRY), 1);
    db.with_conn(|conn| {
        let affected = conn.execute(
            "UPDATE narrative_change_object_heads SET after_digest = 'different'
              WHERE project_id = 'project-1' AND after_version = 1 AND event_id IN (
                    SELECT id FROM narrative_change_events WHERE project_id = 'project-1'
                      AND json_extract(object_key_json, '$.entryId') = ?1 AND after_version = 1)",
            [RECORD_ENTRY],
        )?;
        assert_eq!(affected, 1);
        Ok(())
    })
    .unwrap();
    assert_refused(
        record_undo(&db, &commit, "undo-head"),
        &["NARRATIVE_CHANGE_FEED_DISCONTINUITY"],
        "undo with a different head digest",
    );
    assert_eq!(entry_state(&db, RECORD_ENTRY), before);
}

#[test]
fn undo_of_pre_restore_codex_patch_is_refused_after_author_writes_reach_its_version() {
    let db = migrated_db();
    seed_existing_entry(&db, RECORD_ENTRY, 0);
    record_set_raw_summary(&db, Value::Null);
    snapshot_restore::seed_restore_prerequisites(&db, "project-1", "sess-restore");
    snapshot_restore::snapshot(&db, "project-1", "before-patch");
    let commit = record_chain_set(&db, "patch-before-restore", 0, "編集");
    let result = entry_version(&db, RECORD_ENTRY);
    assert_eq!(result, 1);
    restore_codex(&db, "restore-patch", "before-patch");
    let restored = entry_version(&db, RECORD_ENTRY);
    for i in 0..result {
        product_codex_update(
            &db,
            RECORD_ENTRY,
            entry_version(&db, RECORD_ENTRY),
            &format!("作者{i}"),
        );
    }
    let edited = entry_state(&db, RECORD_ENTRY);
    let error = record_undo(&db, &commit, "undo-patch").expect_err("refuse the earlier patch");
    assert_eq!(entry_state(&db, RECORD_ENTRY), edited);
    assert!(restored > result, "restored={restored}, undo={error:#}");
    assert_eq!(entry_version(&db, RECORD_ENTRY), restored + result);
}

fn entry_state(db: &Database, id: &str) -> String {
    db.with_conn(|conn| {
        Ok(conn
            .query_row(
                "SELECT COALESCE(summary, '-'), COALESCE(aliases, '-'), version
                   FROM codex_entries WHERE id = ?1",
                [id],
                |row| {
                    Ok(format!(
                        "{}|{}|v{}",
                        summary_plain(&row.get::<_, String>(0)?),
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?
                    ))
                },
            )
            .unwrap_or_else(|_| "ABSENT".to_string()))
    })
    .expect("read the entry state")
}

fn restore_codex(db: &Database, request_id: &str, snapshot_id: &str) {
    snapshot_restore::seed_restore_prerequisites(db, "project-1", "sess-restore");
    let no_op = snapshot_restore::restore(
        db,
        "project-1",
        "sess-restore",
        request_id,
        snapshot_id,
        vec![grimodex_db::project_snapshots::RestoreScope::Codex],
    )
    .expect("restore the snapshot");
    assert!(!no_op, "the restore must change rows and write its marker");
}

fn assert_refused(result: anyhow::Result<Value>, codes: &[&str], what: &str) {
    let error = result.expect_err(what);
    let message = format!("{error:#}");
    assert!(
        codes.iter().any(|code| message.contains(code)),
        "{what}: expected one of {codes:?}, got {message}"
    );
}

fn restore_edited_entry(db: &Database, id: &str, request: &str, snapshot: &str) -> i64 {
    // この項目だけを編集した作品では、現在版と記録の末尾の大きい方が基準。
    let tail = count_rows(
        db,
        "SELECT COALESCE(MAX(sequence), 0) FROM change_events WHERE project_id = 'project-1'",
    );
    let expected = entry_version(db, id).max(tail) + 1;
    restore_codex(db, request, snapshot);
    let restored = entry_version(db, id);
    assert_eq!(restored, expected);
    restored
}

/// 作成の取り消しは復元直後の項目の版を照合する。
#[test]
fn undo_of_a_created_entry_right_after_a_codex_restore_is_refused_on_the_version() {
    let db = migrated_db();
    let commit = apply_entry_commit(&db, "rc1", "entry-rc1");
    assert_eq!(entry_state(&db, "entry-rc1"), "|[]|v1");
    snapshot_restore::seed_restore_prerequisites(&db, "project-1", "sess-restore");
    snapshot_restore::snapshot(&db, "project-1", "snap-rc1");
    product_codex_update(&db, "entry-rc1", 1, "復元の前の編集");
    let restored = restore_edited_entry(&db, "entry-rc1", "restore-rc1", "snap-rc1");
    assert_eq!(entry_state(&db, "entry-rc1"), format!("|[]|v{restored}"));

    assert_refused(
        narrative_extraction::narrative_extraction_undo_commit(
            &db,
            commit_replay_payload(&commit, "rc1-undo"),
        ),
        &["NEX_COMMIT_ENTRY_EDITED"],
        "undo right after the Codex restore",
    );
    assert_eq!(entry_state(&db, "entry-rc1"), format!("|[]|v{restored}"));
}

#[test]
fn undo_of_a_created_entry_after_a_codex_restore_and_a_later_edit_checks_the_version() {
    let db = migrated_db();
    let commit = apply_entry_commit(&db, "rc2", "entry-rc2");
    snapshot_restore::seed_restore_prerequisites(&db, "project-1", "sess-restore");
    snapshot_restore::snapshot(&db, "project-1", "snap-rc2");
    product_codex_update(&db, "entry-rc2", 1, "復元の前の編集");
    let restored = restore_edited_entry(&db, "entry-rc2", "restore-rc2", "snap-rc2");
    product_codex_update(&db, "entry-rc2", restored, "復元の後の編集");
    let edited = format!("復元の後の編集|[]|v{}", restored + 1);
    assert_eq!(entry_state(&db, "entry-rc2"), edited);

    assert_refused(
        narrative_extraction::narrative_extraction_undo_commit(
            &db,
            commit_replay_payload(&commit, "rc2-undo"),
        ),
        &["NEX_COMMIT_ENTRY_EDITED"],
        "undo after the Codex restore and a later edit",
    );
    assert_eq!(entry_state(&db, "entry-rc2"), edited);
}

#[test]
fn undo_of_a_patch_after_a_codex_restore_and_a_later_edit_checks_the_version() {
    let db = migrated_db();
    seed_existing_entry(&db, "entry-rc3", 0);
    let items = [(
        "codex.entry.patch",
        alias_patch_op("entry-rc3", "ent:rc3", 0, &["旧", "新"]),
    )];
    let pairs = seed_approved_proposals(&db, "run-rc3", "set-rc3", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-rc3",
            "dg-rc3",
            "set-rc3",
            "run-rc3",
            ops_from_pairs(&pairs, &items),
            vec![existing_binding("ent:rc3", "entry-rc3")],
        ),
    );
    let commit = applied["commitId"].as_str().unwrap().to_string();
    assert_eq!(
        entry_state(&db, "entry-rc3"),
        "作者の要約|[\"旧\",\"新\"]|v1"
    );
    snapshot_restore::seed_restore_prerequisites(&db, "project-1", "sess-restore");
    snapshot_restore::snapshot(&db, "project-1", "snap-rc3");
    product_codex_update(&db, "entry-rc3", 1, "復元の前の編集");
    let restored = restore_edited_entry(&db, "entry-rc3", "restore-rc3", "snap-rc3");
    let restored_state = format!("作者の要約|[\"旧\",\"新\"]|v{restored}");
    assert_eq!(entry_state(&db, "entry-rc3"), restored_state);

    assert_refused(
        narrative_extraction::narrative_extraction_undo_commit(
            &db,
            commit_replay_payload(&commit, "rc3-undo-1"),
        ),
        &["NEX_COMMIT_ENTRY_EDITED"],
        "undo of the patch right after the Codex restore",
    );

    assert_eq!(entry_state(&db, "entry-rc3"), restored_state);
    product_codex_update(&db, "entry-rc3", restored, "復元の後の編集");
    let edited = format!("復元の後の編集|[\"旧\",\"新\"]|v{}", restored + 1);
    assert_eq!(entry_state(&db, "entry-rc3"), edited);
    assert_refused(
        narrative_extraction::narrative_extraction_undo_commit(
            &db,
            commit_replay_payload(&commit, "rc3-undo-2"),
        ),
        &["NEX_COMMIT_ENTRY_EDITED"],
        "undo of the patch after the Codex restore and a later edit",
    );
    assert_eq!(entry_state(&db, "entry-rc3"), edited);
}

// --- detail value の patch の commit と復元（確認 88 の条件を、版だけを比べる種類にも当てる） ---

fn seed_detail_definition(db: &Database, definition_id: &str) {
    db.execute(
        "INSERT INTO codex_detail_definitions
            (id, project_id, type_slug, name, field_type, field_config, sort_order,
             include_in_context, version, created_at, updated_at)
         VALUES (?, 'project-1', 'character', '年齢', 'text', NULL, 0, 0, 0, 't', 't')",
        &[Value::String(definition_id.to_string())],
        "run",
    )
    .expect("insert definition");
}

/// 作者が画面で detail value を書く（製品の Codex 書き込み経路。head を進める）。
fn author_detail_upsert(db: &Database, request_id: &str, base_version: i64, value: &str) {
    let payload: grimodex_db::codex_writes::AgentCodexMutationPayload =
        serde_json::from_value(json!({
            "operation": "detail.value.upsert",
            "projectId": "project-1",
            "requestId": request_id,
            "sessionId": "sess-author",
            "eventUid": format!("uid-{request_id}"),
            "origin": "human",
            "surface": "manual",
            "entryId": "entry-dv",
            "definitionId": "def-dv",
            "valueId": "dv-1",
            "value": value,
            "baseVersion": base_version
        }))
        .expect("detail value payload");
    grimodex_db::codex_writes::agent_codex_mutate_impl(db, payload)
        .expect("author writes the detail value");
}

fn detail_state(db: &Database) -> String {
    db.with_conn(|conn| {
        Ok(conn
            .query_row(
                "SELECT COALESCE(value, '-') || '|v' || version
                   FROM codex_detail_values WHERE id = 'dv-1'",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap_or_else(|_| "ABSENT".to_string()))
    })
    .expect("read the detail value state")
}

/// (c) detail value の patch の commit（版 1 → 2）。スナップショットは commit の前（版 1）。
/// Codex の復元（版 1）→ 復元の後の編集（版 2 = commit の版と偶然一致）→ 取り消し。
/// detail value は、復元の後に作者が書いていなくても版が一致し得る（復元は枝を作れる。下の
/// 試験）ので、確認 88 の点検の後は、確かめた種類から外した。復元の後の取り消しは、復元の
/// marker より古い commit の replay として拒まれる。編集は残る。
#[test]
fn undo_of_a_detail_value_patch_after_a_codex_restore_and_a_later_edit_is_refused_and_the_edit_stays(
) {
    let db = migrated_db();
    seed_existing_entry(&db, "entry-dv", 0);
    seed_detail_definition(&db, "def-dv");
    // 元の値は直に置く（head の無い、取り込みの前の値）。
    db.execute(
        "INSERT INTO codex_detail_values
            (id, entry_id, definition_id, value, version, created_at, updated_at)
         VALUES ('dv-1', 'entry-dv', 'def-dv', 'orig', 1, 't', 't')",
        &[],
        "run",
    )
    .expect("seed the detail value");
    assert_eq!(detail_state(&db), "orig|v1");
    snapshot_restore::seed_restore_prerequisites(&db, "project-1", "sess-restore");
    snapshot_restore::snapshot(&db, "project-1", "snap-dv");

    let items = [(
        "codex.detail.value.set",
        json!({
            "entryId": "entry-dv",
            "definitionId": "def-dv",
            "value": "AI",
            "occ": { "kind": "version", "version": 1 }
        }),
    )];
    let pairs = seed_approved_proposals(&db, "run-dv", "set-dv", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-dv",
            "dg-dv",
            "set-dv",
            "run-dv",
            ops_from_pairs(&pairs, &items),
            vec![],
        ),
    );
    let commit = applied["commitId"].as_str().unwrap().to_string();
    assert_eq!(detail_state(&db), "AI|v2");

    restore_codex(&db, "restore-dv", "snap-dv");
    assert_eq!(detail_state(&db), "orig|v1");

    // 復元の後の編集で版が 2 になり、commit の版（2）と一致する。
    author_detail_upsert(&db, "dv-after", 1, "AUTHOR AFTER RESTORE");
    assert_eq!(detail_state(&db), "AUTHOR AFTER RESTORE|v2");

    assert_refused(
        narrative_extraction::narrative_extraction_undo_commit(
            &db,
            commit_replay_payload(&commit, "dv-undo"),
        ),
        &["NARRATIVE_CHANGE_FEED_REPLAY_SUPERSEDED_BY_RESTORE"],
        "undo of the detail value patch after the Codex restore and a later edit",
    );
    assert_eq!(detail_state(&db), "AUTHOR AFTER RESTORE|v2");
}

/// 確認 88 の点検（peer の指摘 6）。復元の後に作者が書いていない detail value で、版が取り込みの
/// 時の版と一致する筋書き。detail value は、復元で版をスナップショットのまま戻す（0 には
/// ならない）。復元は枝を作れる：S0（版 1、orig）→ 作者が編集（版 2、BRANCH）→ S1 を取る →
/// S0 へ復元（版 1）→ 取り込みで patch（版 2、AI）→ S1 へ復元（版 2、BRANCH）。復元の後は
/// 誰も書いていない。専用の守り（版だけ）は通り、head は復元の前の取り込みの書き込み（marker
/// より古い）なので、連続性の検査は免除で通る。取り消しが通れば、復元の後の値（BRANCH）を黙って
/// 取り込みの前の値（orig）へ巻き戻す。拒まれなければならない。
#[test]
fn undo_of_a_detail_value_patch_after_restores_that_branch_the_version_must_not_roll_back_the_restored_value(
) {
    let db = migrated_db();
    seed_existing_entry(&db, "entry-dv", 0);
    seed_detail_definition(&db, "def-dv");
    db.execute(
        "INSERT INTO codex_detail_values
            (id, entry_id, definition_id, value, version, created_at, updated_at)
         VALUES ('dv-1', 'entry-dv', 'def-dv', 'orig', 1, 't', 't')",
        &[],
        "run",
    )
    .expect("seed the detail value");
    snapshot_restore::seed_restore_prerequisites(&db, "project-1", "sess-restore");
    snapshot_restore::snapshot(&db, "project-1", "snap-dvb0");

    author_detail_upsert(&db, "dvb-author", 1, "BRANCH");
    assert_eq!(detail_state(&db), "BRANCH|v2");
    snapshot_restore::snapshot(&db, "project-1", "snap-dvb1");

    restore_codex(&db, "restore-dvb0", "snap-dvb0");
    assert_eq!(detail_state(&db), "orig|v1");

    let items = [(
        "codex.detail.value.set",
        json!({
            "entryId": "entry-dv",
            "definitionId": "def-dv",
            "value": "AI",
            "occ": { "kind": "version", "version": 1 }
        }),
    )];
    let pairs = seed_approved_proposals(&db, "run-dvb", "set-dvb", &items);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-dvb",
            "dg-dvb",
            "set-dvb",
            "run-dvb",
            ops_from_pairs(&pairs, &items),
            vec![],
        ),
    );
    let commit = applied["commitId"].as_str().unwrap().to_string();
    assert_eq!(detail_state(&db), "AI|v2");

    restore_codex(&db, "restore-dvb1", "snap-dvb1");
    // The restored value is not authored after the restore, and its version
    // equals the version the commit left.
    assert_eq!(detail_state(&db), "BRANCH|v2");

    assert_refused(
        narrative_extraction::narrative_extraction_undo_commit(
            &db,
            commit_replay_payload(&commit, "dvb-undo"),
        ),
        &["NARRATIVE_CHANGE_FEED_REPLAY_SUPERSEDED_BY_RESTORE"],
        "undo of the detail value patch after a restore that put a different value at the same version",
    );
    assert_eq!(detail_state(&db), "BRANCH|v2");
}
