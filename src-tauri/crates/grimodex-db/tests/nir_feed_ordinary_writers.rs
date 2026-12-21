//! NIR の適用・Undo と通常の書き手が、変更台帳の不整合で互いの書き込みを拒否しないことを固定する。
//! 同じ場面や出来事への複数操作が、直前の操作の版とダイジェストを引き継ぐことを確かめる。
//! Undo で復元した行への更新と、削除された詳細値の同じ ID での再作成も確認する。

#[path = "../test-support/adapter.rs"]
mod test_support;

use grimodex_db::agent_writes::{
    agent_event_update_impl, agent_event_update_with_authority_impl, renderer_codex_update_impl,
    AgentCodexUpdatePayload, AgentEventUpdatePayload, RendererCanonicalWriteContext,
};
use grimodex_db::codex_writes::{
    agent_codex_mutate_impl, renderer_codex_mutate_impl, AgentCodexMutationPayload,
};
use grimodex_db::domain_writes::{
    apply_codex_rename, tree_node_patch, CodexRenameApplyPayload, TreeNodePatchPayload,
};
use grimodex_db::narrative_extraction::{
    self, AppendDecisionPayload, ApplyCommitPayload, CommitApplicationRef, CommitOperation,
    CreateRunPayload, CreateTaskSeed, PrepareCommitPayload, ProposalSeed, SaveProposalSetPayload,
    UndoCommitPayload,
};
use grimodex_db::{
    load_narrative_runtime_policy_from_db, set_narrative_runtime_policy, Database,
    SetNarrativeRuntimePolicyInput,
};
use serde_json::{json, Value};

const PROJECT_ID: &str = "project-1";
const SESSION_ID: &str = "ledger-undo-probe";

fn migrated_db(seed_sql: &str) -> Database {
    let db = test_support::current_schema_memory().expect("current-schema fixture");
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO projects (id, title) VALUES (?1, 'Project')",
            [PROJECT_ID],
        )?;
        conn.execute_batch(seed_sql)?;
        Ok(())
    })
    .expect("seed initial rows");
    let policy = load_narrative_runtime_policy_from_db(&db).expect("runtime policy");
    set_narrative_runtime_policy(
        &db,
        SetNarrativeRuntimePolicyInput {
            expected_version: policy.version,
            runtime_mode: "manual-apply".into(),
            maintenance_enabled: false,
            generic_import_enabled: false,
            background_ai_enabled: false,
        },
    )
    .expect("enable manual apply");
    db
}

fn apply_patch(db: &Database, tag: &str, domain: &str, kind: &str, payload: Value) -> String {
    apply_patches(db, tag, domain, &[(kind, payload)])
}

fn apply_patches(db: &Database, tag: &str, domain: &str, patches: &[(&str, Value)]) -> String {
    let run_id = format!("run-{tag}");
    let set_id = format!("set-{tag}");
    let task_id = format!("task-{tag}");
    let request_id = format!("apply-{tag}");
    narrative_extraction::narrative_extraction_create_run(
        db,
        CreateRunPayload {
            run_id: Some(run_id.clone()),
            project_id: PROJECT_ID.into(),
            surface_path_id: format!("{domain}.extract"),
            scope_json: json!({}),
            spec_json: json!({ "domain": domain }),
            spec_digest: "spec".into(),
            snapshot_digest: Some("revision-1".into()),
            catalog_digest: None,
            registry_digest: None,
            coverage_json: None,
            tasks: vec![CreateTaskSeed {
                task_id: Some(task_id.clone()),
                task_kind: "extract_window".into(),
                input_json: None,
                priority: None,
            }],
        },
    )
    .expect("create run");

    let source_key = format!("snapshot:{run_id}");
    let read_set = json!([{
        "inputRef": source_key, "kind": "snapshot-document", "revisionToken": "revision-1"
    }]);
    let saved = narrative_extraction::narrative_extraction_save_proposal_set(
        db,
        SaveProposalSetPayload {
            run_id: run_id.clone(),
            project_id: PROJECT_ID.into(),
            proposal_set_id: Some(set_id.clone()),
            set_kind: format!("{domain}.extract.review@1"),
            summary_json: None,
            proposals: patches
                .iter()
                .enumerate()
                .map(|(index, (kind, payload))| ProposalSeed {
                    proposal_id: Some(format!("proposal-{tag}-{index}")),
                    proposal_key: format!("key-{tag}-{index}"),
                    kind: (*kind).into(),
                    payload_json: payload.clone(),
                    reconciliation_envelope: Some(json!({
                        "schemaVersion": 1, "runId": run_id, "taskId": task_id,
                        "reconcilerId": "test.reconciler", "reconcilerVersion": "1.0.0",
                        "proposalSchemaId": "narrative.test", "proposalSchemaVersion": "1",
                        "sourceBasis": [{
                            "sourceKind": "snapshot-document", "sourceKey": source_key,
                            "revisionToken": "revision-1"
                        }],
                        "evidenceSet": [], "readSet": read_set,
                        "readSetDigest": format!("sha256:{}", narrative_extraction::digest_plan(&read_set)),
                        "changeKind": "add"
                    })),
                })
                .collect(),
        },
    )
    .expect("save proposal set");
    let mut operations = Vec::with_capacity(patches.len());
    let mut applications = Vec::with_capacity(patches.len());
    for (index, (kind, payload)) in patches.iter().enumerate() {
        let proposal_id = saved["proposals"][index]["proposalId"]
            .as_str()
            .expect("proposal ID");
        let revision_id = saved["proposals"][index]["revisionId"]
            .as_str()
            .expect("revision ID");
        narrative_extraction::narrative_extraction_append_human_decision(
            db,
            AppendDecisionPayload {
                run_id: run_id.clone(),
                project_id: PROJECT_ID.into(),
                proposal_id: proposal_id.into(),
                revision_id: revision_id.into(),
                decision: "approved".into(),
                decision_json: None,
                created_by: Some("test".into()),
            },
        )
        .expect("approve patch");
        operations.push(CommitOperation {
            kind: (*kind).into(),
            payload: payload.clone(),
            proposal_id: proposal_id.into(),
            revision_id: revision_id.into(),
        });
        applications.push(CommitApplicationRef {
            proposal_id: proposal_id.into(),
            revision_id: revision_id.into(),
        });
    }

    let prepared = narrative_extraction::narrative_extraction_prepare_commit(
        db,
        PrepareCommitPayload {
            project_id: PROJECT_ID.into(),
            run_id,
            proposal_set_id: set_id,
            request_id: request_id.clone(),
            plan_digest: format!("plan-{tag}"),
            session_id: SESSION_ID.into(),
            surface: Some("narrative-extraction".into()),
            operations,
            applications,
            expected_tail_ordinal: None,
            entity_bindings: vec![],
            expected_calendar_version: None,
        },
    )
    .expect("prepare patch");
    let applied = narrative_extraction::narrative_extraction_apply_commit(
        db,
        ApplyCommitPayload {
            project_id: PROJECT_ID.into(),
            prepared_commit_id: prepared["preparedCommitId"]
                .as_str()
                .expect("prepared commit ID")
                .into(),
            request_id,
            session_id: SESSION_ID.into(),
            expected_version: prepared["version"].as_i64(),
        },
    )
    .unwrap_or_else(|error| panic!("apply {tag}: {error:#}"));
    assert_eq!(applied["status"], "applied");
    applied["commitId"].as_str().expect("commit ID").into()
}

fn undo_patch(db: &Database, commit_id: String) {
    let undone = narrative_extraction::narrative_extraction_undo_commit(
        db,
        UndoCommitPayload {
            project_id: PROJECT_ID.into(),
            session_id: SESSION_ID.into(),
            surface: None,
            commit_id: Some(commit_id),
            request_id: Some("undo-patch".into()),
        },
    )
    .expect("undo the NIR patch");
    assert_eq!(undone["status"], "undone");
}

#[test]
fn detail_value_upsert_after_undoing_a_narrative_detail_patch() {
    let db = migrated_db(
        "INSERT INTO codex_entries (id, project_id, type, name)
             VALUES ('entry-1', 'project-1', 'character', 'Existing');
         INSERT INTO codex_detail_definitions (id, project_id, type_slug, name, field_type)
             VALUES ('definition-1', 'project-1', 'character', 'Age', 'text');
         INSERT INTO codex_detail_values (id, entry_id, definition_id, value, version)
             VALUES ('value-1', 'entry-1', 'definition-1', '17', 1);",
    );
    let commit = apply_patch(
        &db,
        "detail",
        "codex",
        "codex.detail.value.set",
        json!({
            "entryId": "entry-1", "definitionId": "definition-1", "value": "18",
            "occ": { "kind": "version", "version": 1 }
        }),
    );
    undo_patch(&db, commit);
    let (value, version): (String, i64) = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT value, version FROM codex_detail_values WHERE id = 'value-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("read restored detail value");
    assert_eq!((value.as_str(), version), ("17", 3));

    let update: AgentCodexMutationPayload = serde_json::from_value(json!({
        "operation": "detail.value.upsert", "projectId": PROJECT_ID,
        "requestId": "detail-after-undo", "sessionId": SESSION_ID,
        "eventUid": "detail-after-undo-event", "origin": "human", "surface": "manual",
        "entryId": "entry-1", "definitionId": "definition-1", "baseVersion": version, "value": "19"
    }))
    .expect("detail upsert payload");
    agent_codex_mutate_impl(&db, update).expect("author can update the restored detail value");
}

#[test]
fn scene_update_after_undoing_a_narrative_scene_chronicle_patch() {
    let db = migrated_db(
        "INSERT INTO tree_nodes (id, project_id, node_type, title, version)
             VALUES ('scene-1', 'project-1', 'scene', 'Scene', 0);",
    );
    let commit = apply_patch(
        &db,
        "scene",
        "temporal",
        "temporal.scene.metadata.patch",
        json!({
            "sceneId": "scene-1", "baseVersion": 0,
            "startTime": 5, "startMinute": 480, "startGranularity": "time",
            "endTime": 5, "endMinute": 540, "endGranularity": "time", "precision": "exact"
        }),
    );
    undo_patch(&db, commit);
    let (start, version): (Option<i64>, i64) = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT chronicle_start_time, version FROM tree_nodes WHERE id = 'scene-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("read restored scene range");
    assert_eq!((start, version), (None, 2));

    let update: TreeNodePatchPayload = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "requestId": "scene-after-undo", "sessionId": SESSION_ID,
        "eventUid": "scene-after-undo-event", "origin": "human", "nodeId": "scene-1",
        "baseVersion": version, "bumpVersion": true, "updatedAt": "2026-11-22T00:00:00.000Z",
        "patch": { "title": "Edited after Undo" }
    }))
    .expect("scene update payload");
    tree_node_patch(&db, update).expect("author can update the restored scene");
}

#[test]
fn event_update_after_undoing_a_narrative_event_chronicle_patch() {
    let db = migrated_db(
        "INSERT INTO events (id, project_id, title, start_time, start_granularity, version)
             VALUES ('event-1', 'project-1', 'Event', 3, 'day', 0);",
    );
    let commit = apply_patch(
        &db,
        "event",
        "temporal",
        "temporal.event.metadata.patch",
        json!({
            "eventId": "event-1", "baseVersion": 0,
            "startTime": 5, "startMinute": 480, "startGranularity": "time",
            "endTime": 5, "endMinute": 500, "endGranularity": "time", "precision": "exact"
        }),
    );
    undo_patch(&db, commit);
    let (start, version): (i64, i64) = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT start_time, version FROM events WHERE id = 'event-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("read restored event range");
    assert_eq!((start, version), (3, 2));

    let update: AgentEventUpdatePayload = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "sessionId": SESSION_ID, "surface": "manual",
        "eventId": "event-1", "baseVersion": version, "title": "Edited after Undo"
    }))
    .expect("event update payload");
    agent_event_update_impl(&db, update).expect("author can update the restored event");
}

#[test]
fn narrative_plot_thread_patch_after_undoing_a_narrative_plot_thread_patch() {
    let db = migrated_db(
        "INSERT INTO plot_threads (id, project_id, name, sort_order)
             VALUES ('thread-1', 'project-1', 'Thread', 'a0');",
    );
    let commit = apply_patch(
        &db,
        "thread-first",
        "plot",
        "plot.thread.patch",
        json!({
            "threadId": "thread-1", "hypothesisId": "hypothesis-1", "baseVersion": 0,
            "description": { "kind": "set", "value": "First description" }
        }),
    );
    undo_patch(&db, commit);
    let (description, version): (Option<String>, i64) = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT description, version FROM plot_threads WHERE id = 'thread-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("read restored thread");
    assert_eq!((description, version), (None, 2));

    // The normal Plot writer copies the feed head into its before state.
    apply_patch(
        &db,
        "thread-after-undo",
        "plot",
        "plot.thread.patch",
        json!({
            "threadId": "thread-1", "hypothesisId": "hypothesis-1", "baseVersion": version,
            "description": { "kind": "set", "value": "Second description" }
        }),
    );
}

#[test]
fn forward_only_detail_value_upsert() {
    let db = migrated_db(
        "INSERT INTO codex_entries (id, project_id, type, name)
             VALUES ('entry-1', 'project-1', 'character', 'Existing');
         INSERT INTO codex_detail_definitions (id, project_id, type_slug, name, field_type)
             VALUES ('definition-1', 'project-1', 'character', 'Age', 'text');
         INSERT INTO codex_detail_values (id, entry_id, definition_id, value, version)
             VALUES ('value-1', 'entry-1', 'definition-1', '17', 1);",
    );
    let commit = apply_patch(
        &db,
        "detail",
        "codex",
        "codex.detail.value.set",
        json!({
            "entryId": "entry-1", "definitionId": "definition-1", "value": "18",
            "occ": { "kind": "version", "version": 1 }
        }),
    );
    let _ = commit;
    let (value, version): (String, i64) = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT value, version FROM codex_detail_values WHERE id = 'value-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("read restored detail value");
    assert_eq!((value.as_str(), version), ("18", 2));

    let update: AgentCodexMutationPayload = serde_json::from_value(json!({
        "operation": "detail.value.upsert", "projectId": PROJECT_ID,
        "requestId": "detail-after-undo", "sessionId": SESSION_ID,
        "eventUid": "detail-after-undo-event", "origin": "human", "surface": "manual",
        "entryId": "entry-1", "definitionId": "definition-1", "baseVersion": version, "value": "19"
    }))
    .expect("detail upsert payload");
    agent_codex_mutate_impl(&db, update).expect("author can update the restored detail value");
}

#[test]
fn forward_only_scene_update() {
    let db = migrated_db(
        "INSERT INTO tree_nodes (id, project_id, node_type, title, version)
             VALUES ('scene-1', 'project-1', 'scene', 'Scene', 0);",
    );
    let commit = apply_patch(
        &db,
        "scene",
        "temporal",
        "temporal.scene.metadata.patch",
        json!({
            "sceneId": "scene-1", "baseVersion": 0,
            "startTime": 5, "startMinute": 480, "startGranularity": "time",
            "endTime": 5, "endMinute": 540, "endGranularity": "time", "precision": "exact"
        }),
    );
    let _ = commit;
    let (start, version): (Option<i64>, i64) = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT chronicle_start_time, version FROM tree_nodes WHERE id = 'scene-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("read restored scene range");
    assert_eq!((start, version), (Some(5), 1));

    let update: TreeNodePatchPayload = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "requestId": "scene-after-undo", "sessionId": SESSION_ID,
        "eventUid": "scene-after-undo-event", "origin": "human", "nodeId": "scene-1",
        "baseVersion": version, "bumpVersion": true, "updatedAt": "2026-11-22T00:00:00.000Z",
        "patch": { "title": "Edited after Undo" }
    }))
    .expect("scene update payload");
    tree_node_patch(&db, update).expect("author can update the restored scene");
}

#[test]
fn forward_only_event_update() {
    let db = migrated_db(
        "INSERT INTO events (id, project_id, title, start_time, start_granularity, version)
             VALUES ('event-1', 'project-1', 'Event', 3, 'day', 0);",
    );
    let commit = apply_patch(
        &db,
        "event",
        "temporal",
        "temporal.event.metadata.patch",
        json!({
            "eventId": "event-1", "baseVersion": 0,
            "startTime": 5, "startMinute": 480, "startGranularity": "time",
            "endTime": 5, "endMinute": 500, "endGranularity": "time", "precision": "exact"
        }),
    );
    let _ = commit;
    let (start, version): (i64, i64) = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT start_time, version FROM events WHERE id = 'event-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("read restored event range");
    assert_eq!((start, version), (5, 1));

    let update: AgentEventUpdatePayload = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "sessionId": SESSION_ID, "surface": "manual",
        "eventId": "event-1", "baseVersion": version, "title": "Edited after Undo"
    }))
    .expect("event update payload");
    agent_event_update_impl(&db, update).expect("author can update the restored event");
}

fn forward_manual_context(request_id: &str) -> RendererCanonicalWriteContext {
    serde_json::from_value(json!({
        "requestId": request_id, "eventUid": format!("{request_id}-event"),
        "origin": "human", "authorityRoute": "human-direct", "caller": "human-ui",
        "controls": ["runtime-policy", "actor-context", "typed-writer", "occ", "change-event", "change-feed"]
    }))
    .expect("manual renderer write context")
}

fn update_codex_entry_after_nir(db: &Database, expected_version: i64) {
    let (summary, version): (String, i64) = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT summary, version FROM codex_entries WHERE id = 'entry-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("read applied Codex entry");
    assert_eq!(
        (
            grimodex_core::summary_document::summary_plain(&summary).as_str(),
            version
        ),
        ("Extracted summary", expected_version)
    );

    let update: AgentCodexUpdatePayload = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "sessionId": SESSION_ID, "surface": "manual",
        "entryId": "entry-1", "baseVersion": version, "name": "Manually edited entry"
    }))
    .expect("Codex entry update payload");
    renderer_codex_update_impl(db, update, forward_manual_context("manual-entry-update"))
        .expect("author can update the applied Codex entry");
}

#[test]
fn forward_only_codex_entry_create_then_update() {
    let db = migrated_db("");
    apply_patch(
        &db,
        "entry-create",
        "codex",
        "codex.entry.create",
        json!({
            "entryId": "entry-1", "typeSlug": "character", "name": "Extracted entry",
            "summary": "Extracted summary"
        }),
    );
    update_codex_entry_after_nir(&db, 1);
}

#[test]
fn forward_only_codex_entry_patch_then_update() {
    let db = migrated_db(
        "INSERT INTO codex_entries (id, project_id, type, name, summary, version)
             VALUES ('entry-1', 'project-1', 'character', 'Existing entry', '', 1);",
    );
    apply_patch(
        &db,
        "entry-patch",
        "codex",
        "codex.entry.patch",
        json!({
            "entryId": "entry-1", "baseVersion": 1,
            "summary": { "kind": "fill-if-empty", "value": "Extracted summary" }
        }),
    );
    update_codex_entry_after_nir(&db, 2);
}

#[test]
fn forward_only_detail_value_create_then_upsert() {
    let db = migrated_db(
        "INSERT INTO codex_entries (id, project_id, type, name)
             VALUES ('entry-1', 'project-1', 'character', 'Existing');
         INSERT INTO codex_detail_definitions (id, project_id, type_slug, name, field_type)
             VALUES ('definition-1', 'project-1', 'character', 'Age', 'text');",
    );
    apply_patch(
        &db,
        "detail-create",
        "codex",
        "codex.detail.value.set",
        json!({
            "detailValueId": "value-1", "entryId": "entry-1", "definitionId": "definition-1",
            "value": "18", "occ": { "kind": "absent" }
        }),
    );
    let (value, version): (String, i64) = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT value, version FROM codex_detail_values WHERE id = 'value-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("read created detail value");
    assert_eq!((value.as_str(), version), ("18", 1));

    let context = forward_manual_context("manual-detail-upsert");
    let update: AgentCodexMutationPayload = serde_json::from_value(json!({
        "operation": "detail.value.upsert", "projectId": PROJECT_ID,
        "requestId": context.request_id, "sessionId": SESSION_ID,
        "eventUid": context.event_uid, "origin": "human", "surface": "manual",
        "entryId": "entry-1", "definitionId": "definition-1", "baseVersion": version, "value": "19"
    }))
    .expect("detail upsert payload");
    renderer_codex_mutate_impl(&db, update, context)
        .expect("author can update the created detail value");
}

#[test]
fn forward_only_event_create_then_update() {
    let db = migrated_db("");
    apply_patch(
        &db,
        "event-create",
        "chronicle",
        "chronicle.event.create",
        json!({
            "eventId": "event-1", "title": "Extracted event",
            "placement": { "mode": "append-tail", "afterOrdinal": null },
            "startTime": 5, "startGranularity": "day", "precision": "exact"
        }),
    );
    let (title, version): (String, i64) = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT title, version FROM events WHERE id = 'event-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("read created event");
    assert_eq!((title.as_str(), version), ("Extracted event", 1));

    let update: AgentEventUpdatePayload = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "sessionId": SESSION_ID, "surface": "manual",
        "eventId": "event-1", "baseVersion": version, "title": "Manually edited event"
    }))
    .expect("event update payload");
    agent_event_update_with_authority_impl(
        &db,
        update,
        forward_manual_context("manual-event-update"),
    )
    .expect("author can update the created event");
}

#[test]
fn forward_only_codex_relation_create_then_rename_label() {
    let db = migrated_db(
        "INSERT INTO codex_entries (id, project_id, type, name) VALUES
             ('entry-1', 'project-1', 'character', 'Alice'),
             ('entry-2', 'project-1', 'character', 'Bob');",
    );
    apply_patch(
        &db,
        "relation-create",
        "codex",
        "codex.relation.create",
        json!({
            "relationId": "relation-1", "fromCodexId": "entry-1", "toCodexId": "entry-2",
            "relationType": "custom", "directionality": "directed", "forwardLabel": "Apprentice of Alice"
        }),
    );
    let (label, version): (String, i64) = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT label, version FROM codex_relations WHERE id = 'relation-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("read created Codex relation");
    assert_eq!((label.as_str(), version), ("Apprentice of Alice", 1));

    let now = chrono::Utc::now();
    let update: CodexRenameApplyPayload = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "sessionId": SESSION_ID, "surface": "codex-rename-propagation",
        "requestId": "manual-relation-rename", "eventUid": "manual-relation-rename",
        "entryId": "entry-1", "updatedAt": now.to_rfc3339(), "timestamp": now.timestamp_millis(),
        "updates": [{
            "kind": "codex-relation-label", "refId": "relation-1", "baseVersion": version,
            "value": "Apprentice of Alicia"
        }],
        "eventSummary": json!({ "entryId": "entry-1", "oldName": "Alice", "newName": "Alicia", "applied": 1 }).to_string()
    }))
    .expect("Codex rename propagation payload");
    apply_codex_rename(&db, update).expect("author can update the created relation label");
}

fn ordinary_head_version(db: &Database, entity_kind: &str, entity_id: &str) -> i64 {
    let identity = narrative_extraction::change_feed::narrative_object_key(entity_kind, entity_id);
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT after_version FROM narrative_change_object_heads
              WHERE project_id = ?1 AND object_identity = ?2 AND after_digest IS NOT NULL",
            rusqlite::params![PROJECT_ID, identity.to_string()],
            |row| row.get(0),
        )?)
    })
    .unwrap_or_else(|error| {
        panic!("ordinary write must leave a feed head for {identity}: {error:#}")
    })
}

#[test]
fn ordinary_then_nir_scene_metadata_patch() {
    use grimodex_db::domain_writes::tree_node_create;

    let db = migrated_db("");
    let create = serde_json::from_value(json!({
        "id": "scene-1", "projectId": PROJECT_ID, "sessionId": SESSION_ID,
        "requestId": "ordinary-scene-create", "eventUid": "ordinary-scene-create-event",
        "origin": "human", "nodeType": "scene", "title": "Scene", "sortOrder": "a0"
    }))
    .expect("scene create payload");
    tree_node_create(&db, create).expect("author creates scene");
    let version = ordinary_head_version(&db, "scene", "scene-1");

    apply_patch(
        &db,
        "ordinary-scene",
        "temporal",
        "temporal.scene.metadata.patch",
        json!({
            "sceneId": "scene-1", "baseVersion": version,
            "startTime": 5, "startMinute": 480, "startGranularity": "time",
            "endTime": 5, "endMinute": 540, "endGranularity": "time", "precision": "exact"
        }),
    );
}

#[test]
fn ordinary_then_nir_event_metadata_patch() {
    use grimodex_db::agent_writes::agent_event_create_with_authority_impl;

    let db = migrated_db("");
    let context = forward_manual_context("ordinary-event-create");
    let create = serde_json::from_value(json!({
        "eventId": "event-1", "projectId": PROJECT_ID, "sessionId": SESSION_ID,
        "requestId": context.request_id, "surface": "manual", "title": "Event",
        "startTime": 3, "startGranularity": "day"
    }))
    .expect("event create payload");
    agent_event_create_with_authority_impl(&db, create, Some(context))
        .expect("author creates event");
    let version = ordinary_head_version(&db, "event", "event-1");

    apply_patch(
        &db,
        "ordinary-event",
        "temporal",
        "temporal.event.metadata.patch",
        json!({
            "eventId": "event-1", "baseVersion": version,
            "startTime": 5, "startMinute": 480, "startGranularity": "time",
            "endTime": 5, "endMinute": 500, "endGranularity": "time", "precision": "exact"
        }),
    );
}

#[test]
fn ordinary_then_nir_detail_value_set() {
    let db = migrated_db(
        "INSERT INTO codex_entries (id, project_id, type, name)
             VALUES ('entry-1', 'project-1', 'character', 'Existing');
         INSERT INTO codex_detail_definitions (id, project_id, type_slug, name, field_type)
             VALUES ('definition-1', 'project-1', 'character', 'Age', 'text');",
    );
    let upsert = serde_json::from_value(json!({
        "operation": "detail.value.upsert", "projectId": PROJECT_ID, "sessionId": SESSION_ID,
        "requestId": "ordinary-detail-upsert", "eventUid": "ordinary-detail-upsert-event",
        "origin": "human", "surface": "manual", "entryId": "entry-1",
        "definitionId": "definition-1", "valueId": "value-1", "value": "17"
    }))
    .expect("detail upsert payload");
    agent_codex_mutate_impl(&db, upsert).expect("author creates detail value");
    let version = ordinary_head_version(&db, "codex_detail_value", "value-1");

    apply_patch(
        &db,
        "ordinary-detail",
        "codex",
        "codex.detail.value.set",
        json!({
            "entryId": "entry-1", "definitionId": "definition-1", "value": "18",
            "occ": { "kind": "version", "version": version }
        }),
    );
}

#[test]
fn ordinary_then_nir_plot_thread_patch() {
    use grimodex_db::plot_threads;

    let db = migrated_db("");
    let create = serde_json::from_value(json!({
        "id": "thread-1", "projectId": PROJECT_ID, "sessionId": SESSION_ID,
        "requestId": "ordinary-thread-create", "eventUid": "ordinary-thread-create-event",
        "origin": "human", "name": "Thread", "sortOrder": "a0"
    }))
    .expect("plot thread create payload");
    plot_threads::create(&db, create).expect("author creates plot thread");
    let version = ordinary_head_version(&db, "plot_thread", "thread-1");

    apply_patch(
        &db,
        "ordinary-thread",
        "plot",
        "plot.thread.patch",
        json!({
            "threadId": "thread-1", "hypothesisId": "hypothesis-1", "baseVersion": version,
            "description": { "kind": "set", "value": "First description" }
        }),
    );
}

fn apply_scene_chronicle_and_story_order() -> (Database, String) {
    use grimodex_db::domain_writes::tree_node_create;

    let db = migrated_db("");
    let create = serde_json::from_value(json!({
        "id": "scene-1", "projectId": PROJECT_ID, "sessionId": SESSION_ID,
        "requestId": "scene-create", "eventUid": "scene-create-event",
        "origin": "human", "nodeType": "scene", "title": "Scene", "sortOrder": "a0"
    }))
    .expect("scene create payload");
    tree_node_create(&db, create).expect("author creates scene");
    let version = ordinary_head_version(&db, "scene", "scene-1");
    let commit = apply_patches(
        &db,
        "scene-chronicle-and-order",
        "temporal",
        &[
            (
                "temporal.scene.metadata.patch",
                json!({
                    "sceneId": "scene-1", "baseVersion": version,
                    "startTime": 5, "startMinute": 480, "startGranularity": "time",
                    "endTime": 5, "endMinute": 540, "endGranularity": "time", "precision": "exact"
                }),
            ),
            (
                "temporal.story-order.materialize",
                json!({
                    "sceneId": "scene-1", "baseVersion": version + 1,
                    "storyTimeOrder": "b0", "storyTimeLabel": "Morning"
                }),
            ),
        ],
    );
    (db, commit)
}

fn patch_scene_title(db: &Database) {
    let version: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT version FROM tree_nodes WHERE id = 'scene-1'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("read live scene version");
    let update: TreeNodePatchPayload = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "requestId": "manual-scene-title", "sessionId": SESSION_ID,
        "eventUid": "manual-scene-title-event", "origin": "human", "nodeId": "scene-1",
        "baseVersion": version, "bumpVersion": true, "updatedAt": "2026-11-22T00:00:00.000Z",
        "patch": { "title": "Manually edited scene" }
    }))
    .expect("scene update payload");
    tree_node_patch(db, update).expect("author can update the scene");
}

// 同じ場面の年表と story order の事象が順につながらないと、適用か通常の場面更新が失敗する。
#[test]
fn scene_update_after_nir_chronicle_and_story_order_in_one_commit() {
    let (db, _) = apply_scene_chronicle_and_story_order();
    patch_scene_title(&db);
}

// 出来事の作成と年表 patch が同じ台帳の履歴につながらないと、適用か通常の event.update が失敗する。
#[test]
fn event_update_after_nir_event_create_and_chronicle_patch_in_one_commit() {
    let db = migrated_db("");
    apply_patches(
        &db,
        "event-create-and-chronicle",
        "chronicle",
        &[
            (
                "chronicle.event.create",
                json!({
                    "eventId": "event-1", "title": "Extracted event",
                    "placement": { "mode": "append-tail", "afterOrdinal": null },
                    "startTime": 5, "startGranularity": "day", "precision": "exact"
                }),
            ),
            (
                "temporal.event.metadata.patch",
                json!({
                    "eventId": "event-1", "baseVersion": 1,
                    "startTime": 5, "startMinute": 480, "startGranularity": "time",
                    "endTime": 5, "endMinute": 500, "endGranularity": "time", "precision": "exact"
                }),
            ),
        ],
    );
    let update: AgentEventUpdatePayload = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "sessionId": SESSION_ID, "surface": "manual",
        "eventId": "event-1", "baseVersion": 2, "title": "Manually edited event"
    }))
    .expect("event update payload");
    agent_event_update_with_authority_impl(
        &db,
        update,
        forward_manual_context("manual-event-update-after-create-and-chronicle"),
    )
    .expect("author can update the event created and patched by NIR");
}

// Undo の台帳の after が復元後の binding と一致しないと、次の NIR upsert が失敗する。
#[test]
fn nir_semantic_binding_upsert_after_undoing_a_binding_patch() {
    let db = migrated_db(
        "INSERT INTO codex_detail_definitions (id, project_id, type_slug, name, field_type)
             VALUES ('definition-1', 'project-1', 'character', 'Role', 'text');
         INSERT INTO codex_detail_semantic_bindings
             (id, project_id, definition_id, facet_key, projection_kind, temporal_policy, source)
             VALUES ('binding-1', 'project-1', 'definition-1', 'role', 'scalar-text', 'base-only', 'preset');",
    );
    let patch = |tag: &str, version: i64, projection_kind: &str| {
        apply_patch(
            &db,
            tag,
            "codex",
            "codex.semantic_binding.upsert",
            json!({
                "bindingId": "binding-1", "definitionId": "definition-1", "facetKey": "role",
                "projectionKind": projection_kind, "temporalPolicy": "base-only", "source": "preset",
                "occ": { "kind": "version", "version": version }
            }),
        )
    };
    let commit = patch("binding-first-patch", 0, "summary-text");
    undo_patch(&db, commit);
    patch("binding-patch-after-undo", 2, "enum");
}

// Undo の台帳の after が復元後の投影と一致しないと、同じ投影への次の NIR patch が失敗する。
#[test]
fn nir_projection_patch_after_undoing_a_projection_patch() {
    let db = migrated_db(
        "INSERT INTO tree_nodes (id, project_id, node_type, title, version)
             VALUES ('scene-1', 'project-1', 'scene', 'Scene', 0);
         INSERT INTO narrative_temporal_projections
             (id, project_id, target_kind, target_id, constraint_set_digest, solver_version,
              projected_value_digest, target_result_version, application_id, created_at, updated_at)
             VALUES ('projection-1', 'project-1', 'scene-time', 'scene-1', 'constraints', '1',
                     'initial-value', 0, 'initial-application', datetime('now'), datetime('now'));",
    );
    let patch = |tag: &str, version: i64, digest: &str| {
        apply_patch(
            &db,
            tag,
            "temporal",
            "temporal.projection.record",
            json!({
                "projectionId": "projection-1", "targetKind": "scene-time", "targetId": "scene-1",
                "constraintSetDigest": "constraints", "solverVersion": "1", "projectedValueDigest": digest,
                "targetResultVersion": 0, "applicationId": "initial-application",
                "occ": { "kind": "version", "version": version }
            }),
        )
    };
    let commit = patch("projection-first-patch", 0, "first-value");
    undo_patch(&db, commit);
    patch("projection-patch-after-undo", 2, "next-value");
}

// 作成の Undo で詳細値が消えないか、台帳に live の行がある扱いが残ると、同じ ID での再作成が失敗する。
#[test]
fn detail_value_upsert_recreates_the_value_after_undoing_nir_create() {
    let db = migrated_db(
        "INSERT INTO codex_entries (id, project_id, type, name)
             VALUES ('entry-1', 'project-1', 'character', 'Existing');
         INSERT INTO codex_detail_definitions (id, project_id, type_slug, name, field_type)
             VALUES ('definition-1', 'project-1', 'character', 'Age', 'text');",
    );
    let commit = apply_patch(
        &db,
        "detail-create-to-undo",
        "codex",
        "codex.detail.value.set",
        json!({
            "detailValueId": "value-1", "entryId": "entry-1", "definitionId": "definition-1",
            "value": "18", "occ": { "kind": "absent" }
        }),
    );
    undo_patch(&db, commit);
    let exists: bool = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM codex_detail_values
                  WHERE entry_id = 'entry-1' AND definition_id = 'definition-1')",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("check that Undo removed the detail value");
    assert!(!exists, "Undo must delete the newly created detail value");

    let context = forward_manual_context("manual-detail-recreate-after-undo");
    let update: AgentCodexMutationPayload = serde_json::from_value(json!({
        "operation": "detail.value.upsert", "projectId": PROJECT_ID,
        "requestId": context.request_id, "sessionId": SESSION_ID,
        "eventUid": context.event_uid, "origin": "human", "surface": "manual",
        "entryId": "entry-1", "definitionId": "definition-1", "valueId": "value-1", "value": "19"
    }))
    .expect("detail upsert payload");
    let recreated = renderer_codex_mutate_impl(&db, update, context)
        .expect("author can recreate the detail value with the same ID");
    assert_eq!(recreated["entityId"], "value-1");
}

/// commit の journal の entity（Undo の戻し先）の snapshot と beforeSnapshot の鍵の一覧。
fn journal_snapshot_keys(db: &Database, commit_id: &str) -> Vec<String> {
    let raw: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT after_json FROM narrative_commit_journals WHERE commit_id = ?1",
                [commit_id],
                |row| row.get(0),
            )?)
        })
        .expect("read the commit journal");
    let journal: Value = serde_json::from_str(&raw).expect("journal json");
    journal["entities"]
        .as_array()
        .expect("journal entities")
        .iter()
        .flat_map(|entity| {
            ["snapshot", "beforeSnapshot"]
                .iter()
                .filter_map(|field| entity[*field].as_object())
                .flat_map(|object| object.keys().cloned())
                .collect::<Vec<_>>()
        })
        .collect()
}

// 通常の書き手が作った場面を NIR で patch し、Undo してから通常の更新が通ること。
// 台帳の事象を正規の状態にしても、journal には本文などの正規の写しが入らないこと。
#[test]
fn ordinary_then_nir_scene_patch_then_undo_then_ordinary_update() {
    use grimodex_db::domain_writes::tree_node_create;

    let db = migrated_db("");
    let create = serde_json::from_value(json!({
        "id": "scene-1", "projectId": PROJECT_ID, "sessionId": SESSION_ID,
        "requestId": "chain-scene-create", "eventUid": "chain-scene-create-event",
        "origin": "human", "nodeType": "scene", "title": "Scene", "sortOrder": "a0"
    }))
    .expect("scene create payload");
    tree_node_create(&db, create).expect("author creates scene");
    let version = ordinary_head_version(&db, "scene", "scene-1");
    let commit = apply_patch(
        &db,
        "chain-scene",
        "temporal",
        "temporal.scene.metadata.patch",
        json!({
            "sceneId": "scene-1", "baseVersion": version,
            "startTime": 5, "startMinute": 480, "startGranularity": "time",
            "endTime": 5, "endMinute": 540, "endGranularity": "time", "precision": "exact"
        }),
    );
    let keys = journal_snapshot_keys(&db, &commit);
    for forbidden in ["content", "unplacedBeatsDoc", "synopsis", "createdAt"] {
        assert!(
            !keys.iter().any(|key| key == forbidden),
            "the commit journal must not gain the canonical field {forbidden}: {keys:?}"
        );
    }
    undo_patch(&db, commit);
    let version: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT version FROM tree_nodes WHERE id = 'scene-1'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("read scene version");
    let update: TreeNodePatchPayload = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "requestId": "chain-scene-update", "sessionId": SESSION_ID,
        "eventUid": "chain-scene-update-event", "origin": "human", "nodeId": "scene-1",
        "baseVersion": version, "bumpVersion": true, "updatedAt": "2026-11-22T00:00:00.000Z",
        "patch": { "title": "Edited after the chain" }
    }))
    .expect("scene update payload");
    tree_node_patch(&db, update).expect("author can update the scene after the chain");
}

// 通常の書き手が作った出来事を NIR で patch し、Undo してから通常の更新が通ること。
#[test]
fn ordinary_then_nir_event_patch_then_undo_then_ordinary_update() {
    use grimodex_db::agent_writes::agent_event_create_with_authority_impl;

    let db = migrated_db("");
    let context = forward_manual_context("chain-event-create");
    let create = serde_json::from_value(json!({
        "eventId": "event-1", "projectId": PROJECT_ID, "sessionId": SESSION_ID,
        "requestId": context.request_id, "surface": "manual", "title": "Event",
        "startTime": 3, "startGranularity": "day"
    }))
    .expect("event create payload");
    agent_event_create_with_authority_impl(&db, create, Some(context))
        .expect("author creates event");
    let version = ordinary_head_version(&db, "event", "event-1");
    let commit = apply_patch(
        &db,
        "chain-event",
        "temporal",
        "temporal.event.metadata.patch",
        json!({
            "eventId": "event-1", "baseVersion": version,
            "startTime": 5, "startMinute": 480, "startGranularity": "time",
            "endTime": 5, "endMinute": 500, "endGranularity": "time", "precision": "exact"
        }),
    );
    undo_patch(&db, commit);
    let version: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT version FROM events WHERE id = 'event-1'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("read event version");
    let update: AgentEventUpdatePayload = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "sessionId": SESSION_ID, "surface": "manual",
        "eventId": "event-1", "baseVersion": version, "title": "Edited after the chain"
    }))
    .expect("event update payload");
    agent_event_update_impl(&db, update).expect("author can update the event after the chain");
}

// 台帳の導入前の commit（適用の取引が無い）の Undo が、埋め合わせた取引の after を before にして
// つながること（before を Undo の直前の行にすると、埋め合わせの取引と合わず赤になる）。
#[test]
fn undo_of_a_scene_commit_without_a_root_transaction_then_ordinary_update() {
    let db = migrated_db(
        "INSERT INTO tree_nodes (id, project_id, node_type, title, version)
             VALUES ('scene-1', 'project-1', 'scene', 'Scene', 0);",
    );
    let commit = apply_patch(
        &db,
        "historical-scene",
        "temporal",
        "temporal.scene.metadata.patch",
        json!({
            "sceneId": "scene-1", "baseVersion": 0,
            "startTime": 5, "startMinute": 480, "startGranularity": "time",
            "endTime": 5, "endMinute": 540, "endGranularity": "time", "precision": "exact"
        }),
    );
    db.with_conn(|conn| {
        let removed = conn.execute(
            "DELETE FROM narrative_change_transactions WHERE commit_id = ?1",
            [&commit],
        )?;
        assert_eq!(removed, 1, "the apply transaction is removed");
        conn.execute(
            "UPDATE narrative_apply_commits
                SET receipt_json = json_remove(
                    receipt_json,
                    '$.maintenanceTransactionId',
                    '$.maintenanceOriginalTransactionId',
                    '$.maintenanceEventIds'
                )
              WHERE id = ?1",
            [&commit],
        )?;
        Ok(())
    })
    .expect("simulate a commit made before the change feed");
    undo_patch(&db, commit);
    let version: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT version FROM tree_nodes WHERE id = 'scene-1'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("read scene version");
    let update: TreeNodePatchPayload = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "requestId": "historical-scene-update", "sessionId": SESSION_ID,
        "eventUid": "historical-scene-update-event", "origin": "human", "nodeId": "scene-1",
        "baseVersion": version, "bumpVersion": true, "updatedAt": "2026-11-22T00:00:00.000Z",
        "patch": { "title": "Edited after the historical Undo" }
    }))
    .expect("scene update payload");
    tree_node_patch(&db, update).expect("author can update the scene after the historical Undo");
}

// 適用の後に版を上げない編集（題名の変更など）があれば、commit の Undo は台帳の連続性の検査で
// 止まり、編集は残ること。版の検査だけでは止まらないので、Undo の事象の before を Undo の直前の
// 行にすると、この守りが効かなくなって赤になる。
#[test]
fn undo_of_a_scene_patch_after_an_edit_that_keeps_the_version_is_stopped_by_the_feed() {
    let db = migrated_db(
        "INSERT INTO tree_nodes (id, project_id, node_type, title, version)
             VALUES ('scene-1', 'project-1', 'scene', 'Scene', 0);",
    );
    let commit = apply_patch(
        &db,
        "guard-scene",
        "temporal",
        "temporal.scene.metadata.patch",
        json!({
            "sceneId": "scene-1", "baseVersion": 0,
            "startTime": 5, "startMinute": 480, "startGranularity": "time",
            "endTime": 5, "endMinute": 540, "endGranularity": "time", "precision": "exact"
        }),
    );
    let rename: TreeNodePatchPayload = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "requestId": "guard-rename", "sessionId": SESSION_ID,
        "eventUid": "guard-rename-event", "origin": "human", "nodeId": "scene-1",
        "baseVersion": 1, "bumpVersion": false, "updatedAt": "2026-11-22T00:00:00.000Z",
        "patch": { "title": "Renamed by the author" }
    }))
    .expect("scene rename payload");
    tree_node_patch(&db, rename).expect("author renames the scene without a version bump");

    let error = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        UndoCommitPayload {
            project_id: PROJECT_ID.to_string(),
            session_id: SESSION_ID.to_string(),
            surface: None,
            commit_id: Some(commit),
            request_id: Some("guard-undo".to_string()),
        },
    )
    .expect_err("the Undo must be stopped after a later edit");
    assert!(
        format!("{error:#}").contains("NARRATIVE_CHANGE_FEED_DISCONTINUITY"),
        "unexpected error: {error:#}"
    );
    let (title, start): (String, Option<i64>) = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT title, chronicle_start_time FROM tree_nodes WHERE id = 'scene-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("read the scene");
    assert_eq!((title.as_str(), start), ("Renamed by the author", Some(5)));
}

// 追加の試験が使う import
use grimodex_db::chronicle_bulk::{agent_chronicle_bulk_mutate_impl, AgentChronicleBulkPayload};

/// 年表の一括更新（版を上げない）で、場面の開始日を `start_time` にする。
fn bulk_set_scene_date(db: &Database, request_id: &str, start_time: i64) {
    let updated_at: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT updated_at FROM tree_nodes WHERE id = 'scene-1'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("read the scene updated_at");
    let payload: AgentChronicleBulkPayload = serde_json::from_value(json!({
        "requestId": request_id, "projectId": PROJECT_ID, "sessionId": SESSION_ID,
        "operations": [{
            "kind": "sceneSetDate", "sceneId": "scene-1", "baseUpdatedAt": updated_at,
            "startTime": start_time, "startMinute": null, "startGranularity": "day",
            "endTime": null, "endMinute": null, "endGranularity": "none"
        }]
    }))
    .expect("bulk payload");
    agent_chronicle_bulk_mutate_impl(db, payload).expect("bulk date change");
}

// 適用の後に年表の日付そのものを版を上げずに書き換えた場面の Undo は、台帳の検査で止まり、
// 書き換えた日付が残ること。
#[test]
fn undo_of_a_scene_patch_after_a_bulk_date_change_is_stopped_by_the_feed() {
    let db = migrated_db(
        "INSERT INTO tree_nodes (id, project_id, node_type, title, version)
             VALUES ('scene-1', 'project-1', 'scene', 'Scene', 0);",
    );
    let commit = apply_patch(
        &db,
        "bulk-guard-scene",
        "temporal",
        "temporal.scene.metadata.patch",
        json!({
            "sceneId": "scene-1", "baseVersion": 0,
            "startTime": 5, "startMinute": 480, "startGranularity": "time",
            "endTime": 5, "endMinute": 540, "endGranularity": "time", "precision": "exact"
        }),
    );
    bulk_set_scene_date(&db, "bulk-guard-change", 7);
    let error = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        UndoCommitPayload {
            project_id: PROJECT_ID.to_string(),
            session_id: SESSION_ID.to_string(),
            surface: None,
            commit_id: Some(commit),
            request_id: Some("bulk-guard-undo".to_string()),
        },
    )
    .expect_err("the Undo must be stopped after a bulk date change");
    assert!(
        format!("{error:#}").contains("NARRATIVE_CHANGE_FEED_DISCONTINUITY"),
        "unexpected error: {error:#}"
    );
    let start: Option<i64> = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT chronicle_start_time FROM tree_nodes WHERE id = 'scene-1'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("read the scene date");
    assert_eq!(start, Some(7));
}

// 2 つの物（場面と出来事）を持つ commit の Undo の事象が、それぞれの適用の状態を取り違えず、
// Undo の後にどちらも通常の書き手で直せること。
#[test]
fn undo_of_a_commit_with_a_scene_and_an_event_then_ordinary_updates() {
    let db = migrated_db(
        "INSERT INTO tree_nodes (id, project_id, node_type, title, version)
             VALUES ('scene-1', 'project-1', 'scene', 'Scene', 0);
         INSERT INTO events (id, project_id, title, version)
             VALUES ('event-1', 'project-1', 'Event', 0);",
    );
    let commit = apply_patches(
        &db,
        "two-objects",
        "temporal",
        &[
            (
                "temporal.scene.metadata.patch",
                json!({
                    "sceneId": "scene-1", "baseVersion": 0,
                    "startTime": 5, "startMinute": 480, "startGranularity": "time",
                    "endTime": 5, "endMinute": 540, "endGranularity": "time", "precision": "exact"
                }),
            ),
            (
                "temporal.event.metadata.patch",
                json!({
                    "eventId": "event-1", "baseVersion": 0,
                    "startTime": 6, "startMinute": 480, "startGranularity": "time",
                    "endTime": 6, "endMinute": 500, "endGranularity": "time", "precision": "exact"
                }),
            ),
        ],
    );
    undo_patch(&db, commit);
    let (scene_version, event_version): (i64, i64) = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT (SELECT version FROM tree_nodes WHERE id = 'scene-1'),
                        (SELECT version FROM events WHERE id = 'event-1')",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("read versions");
    let update: TreeNodePatchPayload = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "requestId": "two-objects-scene", "sessionId": SESSION_ID,
        "eventUid": "two-objects-scene-event", "origin": "human", "nodeId": "scene-1",
        "baseVersion": scene_version, "bumpVersion": true,
        "updatedAt": "2026-11-22T00:00:00.000Z", "patch": { "title": "Edited scene" }
    }))
    .expect("scene update payload");
    tree_node_patch(&db, update).expect("author can update the scene");
    let update: AgentEventUpdatePayload = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "sessionId": SESSION_ID, "surface": "manual",
        "eventId": "event-1", "baseVersion": event_version, "title": "Edited event"
    }))
    .expect("event update payload");
    agent_event_update_impl(&db, update).expect("author can update the event");
}
