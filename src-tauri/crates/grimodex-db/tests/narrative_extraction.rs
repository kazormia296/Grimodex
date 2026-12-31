#[path = "../test-support/adapter.rs"]
mod test_support;

use chrono::{Duration, Utc};
use grimodex_db::narrative_extraction::{
    self, ensure_test_schema, AppendDecisionPayload, AppendRevisionPayload, ApplyCommitPayload,
    ClaimTaskPayload, CommitApplicationRef, CommitOperation, CreateRunPayload, CreateTaskSeed,
    FinishTaskPayload, GetCommitStatusPayload, IsRunResumableForReviewPayload,
    ListResumableRunsPayload, PrepareCommitPayload, ProposalSeed, ReviseAndDecidePayload,
    RunRefPayload, SaveProposalSetPayload, UndoCommitPayload,
};
use grimodex_db::{
    load_narrative_runtime_policy_from_db, set_narrative_runtime_policy, Database,
    SetNarrativeRuntimePolicyInput,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

fn rfc3339_millis(dt: chrono::DateTime<Utc>) -> String {
    dt.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

fn create_run_with_task(db: &Database, run_id: &str, task_id: &str) {
    narrative_extraction::narrative_extraction_create_run(
        db,
        CreateRunPayload {
            run_id: Some(run_id.to_string()),
            project_id: "project-1".to_string(),
            surface_path_id: "chronicle.extract".to_string(),
            scope_json: json!({}),
            spec_json: json!({ "domain": "chronicle" }),
            spec_digest: format!("spec-{run_id}"),
            snapshot_digest: Some("revision-1".to_string()),
            catalog_digest: None,
            registry_digest: None,
            coverage_json: None,
            tasks: vec![CreateTaskSeed {
                task_id: Some(task_id.to_string()),
                task_kind: "extract_window".to_string(),
                input_json: Some(json!({ "windowId": "w-1" })),
                priority: None,
            }],
        },
    )
    .expect("create run");
}

fn claim_with_owner(db: &Database, run_id: &str, lease_owner: &str, lease_secs: i64) -> Value {
    narrative_extraction::narrative_extraction_claim_task(
        db,
        ClaimTaskPayload {
            run_id: run_id.to_string(),
            project_id: "project-1".to_string(),
            lease_owner: lease_owner.to_string(),
            lease_duration_secs: Some(lease_secs),
            task_kinds: None,
        },
    )
    .expect("claim task")
}

fn set_task_lease_expires_at(db: &Database, task_id: &str, lease_expires_at: &str) {
    db.execute(
        "UPDATE narrative_extraction_tasks
            SET lease_expires_at = ?
          WHERE id = ?",
        &[
            Value::String(lease_expires_at.to_string()),
            Value::String(task_id.to_string()),
        ],
        "run",
    )
    .expect("set lease_expires_at");
}

fn cancellation_ledger_state(db: &Database, run_id: &str) -> Value {
    db.with_conn(|conn| {
        let run = conn.query_row(
            "SELECT status, completed_at, version
               FROM narrative_extraction_runs
              WHERE id = ?1",
            [run_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            },
        )?;
        let tasks = conn
            .prepare(
                "SELECT id, status, lease_owner, lease_expires_at, heartbeat_at,
                        completed_at, version
                   FROM narrative_extraction_tasks
                  WHERE run_id = ?1
                  ORDER BY id ASC",
            )?
            .query_map([run_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, i64>(6)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let attempts = conn
            .prepare(
                "SELECT attempt.id, attempt.status, attempt.completed_at,
                        attempt.error_message, attempt.failure_code,
                        attempt.retry_disposition, attempt.policy_version,
                        attempt.next_attempt_at, attempt.output_json
                   FROM narrative_extraction_attempts attempt
                   JOIN narrative_extraction_tasks task ON task.id = attempt.task_id
                  WHERE task.run_id = ?1
                  ORDER BY attempt.id ASC",
            )?
            .query_map([run_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, Option<String>>(7)?,
                    row.get::<_, Option<String>>(8)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json!({
            "run": run,
            "tasks": tasks,
            "attempts": attempts,
        }))
    })
    .expect("load cancellation ledger state")
}

fn test_db() -> Database {
    let db = Database::new(std::path::Path::new(":memory:")).expect("open database");
    db.with_conn(|conn| {
        conn.execute(
            "CREATE TABLE projects (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT 'p')",
            [],
        )?;
        conn.execute(
            "INSERT INTO projects (id, title) VALUES ('project-1', 'Project')",
            [],
        )?;
        ensure_test_schema(conn)
    })
    .expect("seed narrative extraction schema");
    db
}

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
    test_envelope_with_anchors(run_id, task_id, &["anchor:one".to_string()], false)
}

fn test_envelope_with_anchors(
    run_id: &str,
    task_id: &str,
    anchor_ids: &[String],
    reverse_evidence_rows: bool,
) -> Value {
    let source_key = format!("snapshot:{run_id}");
    let read_set = json!([{
        "inputRef": source_key,
        "kind": "snapshot-document",
        "revisionToken": "revision-1"
    }]);
    let evidence_indexes: Vec<usize> = if reverse_evidence_rows {
        (0..anchor_ids.len()).rev().collect()
    } else {
        (0..anchor_ids.len()).collect()
    };
    let evidence_set = evidence_indexes
        .into_iter()
        .map(|index| {
            let quote = format!("sealed evidence {index}");
            json!({
                "evidenceRef": anchor_ids[index],
                "documentRef": "D000001",
                "sourceKey": source_key,
                "revisionToken": "revision-1",
                "quote": quote,
                "quoteDigest": format!("sha256:{}", hex::encode(Sha256::digest(quote.as_bytes()))),
            })
        })
        .collect::<Vec<_>>();
    json!({
        "schemaVersion": 1,
        "runId": run_id,
        "taskId": task_id,
        "reconcilerId": "test.reconciler",
        "reconcilerVersion": "1.0.0",
        "proposalSchemaId": "narrative.test",
        "proposalSchemaVersion": "1",
        "sourceBasis": [{
            "sourceKind": "snapshot-document",
            "sourceKey": source_key,
            "revisionToken": "revision-1"
        }],
        "evidenceSet": evidence_set,
        "readSet": read_set,
        "readSetDigest": format!("sha256:{}", narrative_extraction::digest_plan(&read_set)),
        "changeKind": "add"
    })
}

fn insert_scene(db: &Database, scene_id: &str, version: i64) {
    db.execute(
        "INSERT INTO tree_nodes (id, project_id, node_type, title, content, sort_order, version)
         VALUES (?, 'project-1', 'scene', 'Scene', '{}', 'a0', ?)",
        &[
            Value::String(scene_id.to_string()),
            Value::Number(version.into()),
        ],
        "run",
    )
    .expect("insert scene");
}

fn event_create_payload(event_id: &str, title: &str, scene_id: &str, version: i64) -> Value {
    json!({
        "eventId": event_id,
        "title": title,
        "note": null,
        "kind": "generic",
        "precision": "unknown",
        "placement": { "mode": "append-tail", "afterOrdinal": null },
        "secret": false,
        "revealSceneId": null,
        "evidenceSceneLinks": [{
            "sceneId": scene_id,
            "expectedSceneVersion": version,
            "evidenceAnchorIds": ["anchor:one"]
        }],
        "detail": null,
        "primaryCodexId": null,
        "locationCodexId": null,
        "participants": [],
        "startTime": null,
        "endTime": null,
        "startGranularity": "none",
        "endGranularity": "none",
        "semanticType": "event"
    })
}

fn seed_proposals(
    db: &Database,
    run_id: &str,
    proposal_set_id: &str,
    payloads: &[Value],
) -> Vec<(String, String)> {
    seed_proposal_rows(
        db,
        run_id,
        proposal_set_id,
        payloads,
        "chronicle.event.create@1",
    )
}

/// 版の `disclosure.secret` は既定で false（作者が IR に出すと承認した非 secret の版）。
/// 操作の `secret` は版と無関係に別で与える（DR-CAS-7）。
fn current_chronicle_plan_proposal(operation_payload: &Value) -> Value {
    current_chronicle_plan_proposal_with_disclosure_secret(operation_payload, json!(false))
}

fn current_chronicle_plan_proposal_with_disclosure_secret(
    operation_payload: &Value,
    disclosure_secret: Value,
) -> Value {
    let evidence_anchor_ids = operation_payload
        .pointer("/evidenceSceneLinks/0/evidenceAnchorIds")
        .cloned()
        .unwrap_or_else(|| json!([]));
    let mut proposal = json!({
        "eventId": operation_payload["eventId"],
        "title": operation_payload["title"],
        "note": operation_payload["note"],
        "actuality": "actual",
        "significance": "scene-level",
        "evidenceAnchorIds": evidence_anchor_ids,
        "evidenceDocumentRefs": ["D000001"],
        "disclosure": {
            "secret": disclosure_secret,
            "revealDocumentRef": "D000001",
        },
        "unresolvedMetadata": {
            "participantSurfaces": [],
            "locationSurface": null,
            "temporalExpressions": [],
        },
    });
    if let Some(semantic_type) = operation_payload.get("semanticType") {
        proposal["semanticType"] = semantic_type.clone();
    }
    proposal
}

fn current_chronicle_catalog_event(event_id: &str, title: &str) -> Value {
    json!({
        "ref": event_id,
        "sourceKey": event_id,
        "title": title,
        "note": null,
        "version": 0,
        "linkedDocumentSourceKeys": [],
        "participantEntityRefs": [],
        "startTime": null,
        "endTime": null,
        "digest": format!("sha256:{event_id}"),
        "applicationProvenanceKeys": [],
    })
}

fn insert_current_chronicle_catalog_event(db: &Database, event_id: &str, title: &str) {
    db.execute(
        "INSERT INTO events (id, project_id, title, ordinal, version)
         VALUES (?, 'project-1', ?, 'a0', 0)",
        &[
            Value::String(event_id.to_string()),
            Value::String(title.to_string()),
        ],
        "run",
    )
    .expect("insert Chronicle catalog Event");
}

fn current_chronicle_envelope(run_id: &str, task_id: &str, operation_payload: &Value) -> Value {
    let anchor_ids = operation_payload
        .pointer("/evidenceSceneLinks/0/evidenceAnchorIds")
        .and_then(Value::as_array)
        .expect("current Chronicle operation evidence anchors")
        .iter()
        .map(|anchor| {
            anchor
                .as_str()
                .expect("current Chronicle operation evidence anchor string")
                .to_string()
        })
        .collect::<Vec<_>>();
    let mut envelope = test_envelope_with_anchors(run_id, task_id, &anchor_ids, true);
    let snapshot_digest = current_chronicle_snapshot_payload(run_id)["snapshot"]["digest"]
        .as_str()
        .expect("current Snapshot digest")
        .to_string();
    envelope["sourceBasis"][0]["revisionToken"] = json!(snapshot_digest);
    envelope["readSet"][0]["revisionToken"] = json!(snapshot_digest);
    for evidence in envelope["evidenceSet"]
        .as_array_mut()
        .expect("current Envelope evidenceSet")
    {
        evidence["revisionToken"] = json!(snapshot_digest);
    }
    envelope["readSetDigest"] = json!(grimodex_core::canonical_json_digest(&envelope["readSet"])
        .expect("current Envelope read-set digest"));
    envelope
}

fn seed_current_chronicle_proposals(
    db: &Database,
    run_id: &str,
    proposal_set_id: &str,
    operation_payloads: &[Value],
) -> Vec<(String, String)> {
    let plan_proposals = operation_payloads
        .iter()
        .map(current_chronicle_plan_proposal)
        .collect::<Vec<_>>();
    let envelopes = operation_payloads
        .iter()
        .map(|operation| {
            let anchor_ids = operation
                .pointer("/evidenceSceneLinks/0/evidenceAnchorIds")
                .and_then(Value::as_array)
                .expect("current Chronicle operation evidence anchors")
                .iter()
                .map(|anchor| {
                    anchor
                        .as_str()
                        .expect("current Chronicle operation evidence anchor string")
                        .to_string()
                })
                .collect::<Vec<_>>();
            test_envelope_with_anchors(run_id, &format!("{run_id}-task"), &anchor_ids, true)
        })
        .collect::<Vec<_>>();
    seed_proposal_rows_with_envelopes(
        db,
        run_id,
        proposal_set_id,
        &plan_proposals,
        "chronicle.create-event@1",
        Some(&envelopes),
    )
}

fn seed_proposal_rows(
    db: &Database,
    run_id: &str,
    proposal_set_id: &str,
    payloads: &[Value],
    proposal_kind: &str,
) -> Vec<(String, String)> {
    seed_proposal_rows_with_envelopes(db, run_id, proposal_set_id, payloads, proposal_kind, None)
}

fn seed_proposal_rows_with_envelopes(
    db: &Database,
    run_id: &str,
    proposal_set_id: &str,
    payloads: &[Value],
    proposal_kind: &str,
    envelopes: Option<&[Value]>,
) -> Vec<(String, String)> {
    assert!(envelopes.is_none_or(|rows| rows.len() == payloads.len()));
    narrative_extraction::narrative_extraction_create_run(
        db,
        CreateRunPayload {
            run_id: Some(run_id.to_string()),
            project_id: "project-1".to_string(),
            surface_path_id: "chronicle.extract".to_string(),
            scope_json: json!({}),
            spec_json: json!({ "domain": "chronicle" }),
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

    let proposals: Vec<ProposalSeed> = payloads
        .iter()
        .enumerate()
        .map(|(index, payload)| ProposalSeed {
            proposal_id: Some(format!("{run_id}-prop-{index}")),
            proposal_key: format!(
                "{}:{index}",
                payload["eventId"]
                    .as_str()
                    .expect("Chronicle test Proposal requires eventId")
            ),
            kind: proposal_kind.to_string(),
            payload_json: payload.clone(),
            reconciliation_envelope: Some(
                envelopes
                    .map(|rows| rows[index].clone())
                    .unwrap_or_else(|| test_envelope(run_id, &format!("{run_id}-task"))),
            ),
        })
        .collect();

    let saved = narrative_extraction::narrative_extraction_save_proposal_set(
        db,
        SaveProposalSetPayload {
            run_id: run_id.to_string(),
            project_id: "project-1".to_string(),
            proposal_set_id: Some(proposal_set_id.to_string()),
            set_kind: "chronicle.extract.review@1".to_string(),
            summary_json: None,
            proposals,
        },
    )
    .expect("save proposal set");

    saved["proposals"]
        .as_array()
        .expect("proposals")
        .iter()
        .map(|proposal| {
            (
                proposal["proposalId"].as_str().unwrap().to_string(),
                proposal["revisionId"].as_str().unwrap().to_string(),
            )
        })
        .collect()
}

fn decide_current_chronicle_proposal(
    db: &Database,
    run_id: &str,
    proposal: &mut (String, String),
    operation_payload: &Value,
    decision: &str,
) {
    if decision == "approved" {
        append_current_chronicle_revision(db, run_id, proposal, operation_payload);
    }
    decide_proposal(db, run_id, proposal, decision);
}

fn append_current_chronicle_revision(
    db: &Database,
    run_id: &str,
    proposal: &mut (String, String),
    operation_payload: &Value,
) {
    append_current_chronicle_revision_with_disclosure_secret(
        db,
        run_id,
        proposal,
        operation_payload,
        json!(false),
    );
}

fn append_current_chronicle_revision_with_disclosure_secret(
    db: &Database,
    run_id: &str,
    proposal: &mut (String, String),
    operation_payload: &Value,
    disclosure_secret: Value,
) {
    let revised = narrative_extraction::narrative_extraction_append_revision(
        db,
        AppendRevisionPayload {
            run_id: run_id.to_string(),
            project_id: "project-1".to_string(),
            proposal_id: proposal.0.clone(),
            payload_json: current_chronicle_plan_proposal_with_disclosure_secret(
                operation_payload,
                disclosure_secret,
            ),
            reconciliation_envelope: Some(current_chronicle_envelope(
                run_id,
                &format!("{run_id}-task"),
                operation_payload,
            )),
            inherit_reconciliation_envelope: None,
            expected_current_revision_id: proposal.1.clone(),
            created_by: Some("test".to_string()),
        },
    )
    .expect("append compiled current Chronicle revision");
    proposal.1 = revised["revisionId"]
        .as_str()
        .expect("compiled current Chronicle revision id")
        .to_string();
}

fn append_decision(
    db: &Database,
    run_id: &str,
    proposal: &(String, String),
    decision: &str,
    decision_json: Option<Value>,
) -> anyhow::Result<Value> {
    narrative_extraction::narrative_extraction_append_human_decision(
        db,
        AppendDecisionPayload {
            run_id: run_id.to_string(),
            project_id: "project-1".to_string(),
            proposal_id: proposal.0.clone(),
            revision_id: proposal.1.clone(),
            decision: decision.to_string(),
            decision_json,
            created_by: Some("test".to_string()),
        },
    )
}

fn seed_approved_proposals(
    db: &Database,
    run_id: &str,
    proposal_set_id: &str,
    payloads: &[Value],
) -> Vec<(String, String)> {
    let pairs = seed_proposals(db, run_id, proposal_set_id, payloads);
    for (proposal_id, revision_id) in &pairs {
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
    }
    pairs
}

fn decide_proposal(db: &Database, run_id: &str, proposal: &(String, String), decision: &str) {
    narrative_extraction::narrative_extraction_append_human_decision(
        db,
        AppendDecisionPayload {
            run_id: run_id.to_string(),
            project_id: "project-1".to_string(),
            proposal_id: proposal.0.clone(),
            revision_id: proposal.1.clone(),
            decision: decision.to_string(),
            decision_json: None,
            created_by: Some("test".to_string()),
        },
    )
    .unwrap_or_else(|error| panic!("{decision} Proposal {}: {error:#}", proposal.0));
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

fn prepare_and_apply(db: &Database, prepare: PrepareCommitPayload) -> Value {
    enable_manual_apply(db);
    let prepared = narrative_extraction::narrative_extraction_prepare_commit(db, prepare.clone())
        .expect("prepare");
    let prepared_commit_id = prepared["preparedCommitId"]
        .as_str()
        .expect("id")
        .to_string();
    let version = prepared["version"].as_i64();
    narrative_extraction::narrative_extraction_apply_commit(
        db,
        ApplyCommitPayload {
            project_id: prepare.project_id.clone(),
            prepared_commit_id,
            request_id: prepare.request_id.clone(),
            session_id: prepare.session_id.clone(),
            expected_version: version,
        },
    )
    .expect("apply")
}

fn build_prepare(
    request_id: &str,
    plan_digest: &str,
    proposal_set_id: &str,
    run_id: &str,
    ops: Vec<(String, String, Value)>,
) -> PrepareCommitPayload {
    let operations: Vec<CommitOperation> = ops
        .iter()
        .map(|(proposal_id, revision_id, payload)| CommitOperation {
            kind: "chronicle.event.create".to_string(),
            payload: payload.clone(),
            proposal_id: proposal_id.clone(),
            revision_id: revision_id.clone(),
        })
        .collect();
    let applications: Vec<CommitApplicationRef> = ops
        .iter()
        .map(|(proposal_id, revision_id, _)| CommitApplicationRef {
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
        session_id: "sess-commit".to_string(),
        surface: Some("narrative-extraction".to_string()),
        operations,
        applications,
        expected_tail_ordinal: None,
        entity_bindings: vec![],
        expected_calendar_version: None,
    }
}

fn seal_run_as_current_chronicle(db: &Database, run_id: &str) {
    seal_run_as_current_chronicle_with_matches(db, run_id, &[]);
}

fn current_chronicle_proposal_set_id(run_id: &str) -> String {
    format!("chronicle-plan-proposals:{run_id}:{run_id}-task")
}

fn current_chronicle_snapshot_payload(run_id: &str) -> Value {
    let projection = json!({
        "schemaVersion": 1,
        "unit": "utf16",
        "canonicalLength": 0,
        "segments": [],
    });
    let origin = json!({
        "kind": "project-node",
        "projectId": "project-1",
        "nodeId": "scene-1",
        "sourceVersion": 0,
        "sourceUpdatedAt": "2026-08-26T00:00:00.000Z",
        "sourceUri": null,
    });
    let content_digest = grimodex_core::canonical_json_digest(&json!({
        "normalizerVersion": "gdx-canonical-text/1",
        "text": "",
    }))
    .expect("seal current Snapshot content");
    let document_digest = grimodex_core::canonical_json_digest(&json!({
        "normalizerVersion": "gdx-canonical-text/1",
        "parentSourceKey": null,
        "title": "Scene 1",
        "orderIndex": 0,
        "canonical": { "text": "", "blocks": [] },
    }))
    .expect("seal current Snapshot document");
    let artifact_digest = grimodex_core::canonical_json_digest(&json!({
        "schemaVersion": 1,
        "normalizerVersion": "gdx-canonical-text/1",
        "sourceKey": "project:scene:scene-1",
        "parentSourceKey": null,
        "semanticDigest": document_digest,
        "contentDigest": content_digest,
        "projection": projection,
        "origin": origin,
    }))
    .expect("seal current Snapshot document artifact");
    let document = json!({
        "ref": "D000001",
        "sourceKey": "project:scene:scene-1",
        "parentRef": null,
        "title": "Scene 1",
        "orderIndex": 0,
        "canonical": {
            "unit": "utf16",
            "text": "",
            "blocks": [],
            "projection": projection,
            "projectionMap": projection,
            "diagnostics": [],
        },
        "contentDigest": content_digest,
        "documentDigest": document_digest,
        "artifactDigest": artifact_digest,
        "origin": origin,
    });
    let omissions = json!([]);
    let snapshot_digest = grimodex_core::canonical_json_digest(&json!({
        "schemaVersion": 1,
        "language": "ja",
        "normalizerVersion": "gdx-canonical-text/1",
        "documentDigests": [document["documentDigest"].clone()],
        "omissions": omissions,
    }))
    .expect("seal current Snapshot");
    let snapshot_artifact_digest = grimodex_core::canonical_json_digest(&json!({
        "schemaVersion": 1,
        "normalizerVersion": "gdx-canonical-text/1",
        "semanticDigest": snapshot_digest,
        "originProjectId": "project-1",
        "documents": [{
            "sourceKey": document["sourceKey"].clone(),
            "artifactDigest": document["artifactDigest"].clone(),
        }],
        "omissions": omissions,
    }))
    .expect("seal current Snapshot artifact");
    let source_view_digest = grimodex_core::canonical_json_digest(&json!({
        "schemaVersion": 1,
        "ref": "SV000001",
        "documentRef": "D000001",
        "documentArtifactDigest": document["artifactDigest"].clone(),
        "documentRange": { "start": 0, "end": 0 },
        "text": "",
    }))
    .expect("seal current Source View");
    json!({
        "snapshot": {
            "schemaVersion": 1,
            "id": format!("snapshot:{run_id}"),
            "snapshotId": format!("snapshot:{run_id}"),
            "createdAt": "2026-08-26T00:00:00.000Z",
            "language": "ja",
            "normalizerVersion": "gdx-canonical-text/1",
            "digest": snapshot_digest,
            "artifactDigest": snapshot_artifact_digest,
            "origin": { "kind": "grimodex-project", "projectId": "project-1" },
            "documents": [document],
            "omissions": omissions,
        },
        "sourceViews": [{
            "ref": "SV000001",
            "documentRef": "D000001",
            "documentRange": { "start": 0, "end": 0 },
            "text": "",
            "digest": source_view_digest,
        }],
        "scopeAuthorityDocuments": [{
            "documentRef": "D000001",
            "sourceKey": "project:scene:scene-1",
            "rawStoryKey": null,
        }],
        "existingEventsCatalog": {
            "kind": "chronicle.existing-events-catalog@1",
            "events": [],
        },
    })
}

fn seal_run_as_current_chronicle_with_matches(db: &Database, run_id: &str, matches: &[Value]) {
    let catalog = json!({
        "kind": "chronicle.existing-events-catalog@1",
        "events": [],
    });
    seal_run_as_current_chronicle_with_catalog_and_matches(db, run_id, &catalog, matches);
}

fn seal_run_as_current_chronicle_with_catalog_and_matches(
    db: &Database,
    run_id: &str,
    catalog: &Value,
    matches: &[Value],
) {
    let catalog_digest = format!("sha256:{}", narrative_extraction::digest_plan(catalog));
    let mut snapshot_payload = current_chronicle_snapshot_payload(run_id);
    snapshot_payload["existingEventsCatalog"] = catalog.clone();
    let snapshot_digest = snapshot_payload["snapshot"]["digest"]
        .as_str()
        .expect("current Snapshot digest")
        .to_string();
    let spec = json!({
        "kind": "chronicle.extract.run-spec@2",
        "domain": "chronicle",
        "version": 2,
        "taskChain": [
            "source.snapshot@1",
            "source.window-plan@1",
            "chronicle.observe-events@1",
            "evidence.resolve@1",
            "chronicle.merge-local-observations@1",
            "chronicle.cluster-event-observations@1",
            "chronicle.synthesize-event@1",
            "chronicle.match-existing-events@1",
            "chronicle.plan-proposals@1",
        ],
        "executionMode": "deterministic-fallback",
        "existingEventsCatalogDigest": catalog_digest,
        "coordinatorContractDigest": format!("sha256:{}", "b".repeat(64)),
    });
    let spec_digest = format!("sha256:{}", narrative_extraction::digest_plan(&spec));
    db.with_conn(|conn| {
        let (proposal_set_id, task_id): (String, String) = conn.query_row(
            "SELECT proposal_set.id, task.id
               FROM narrative_proposal_sets proposal_set
               JOIN narrative_extraction_tasks task ON task.run_id = proposal_set.run_id
              WHERE proposal_set.run_id = ?1
              ORDER BY task.id ASC
              LIMIT 1",
            [run_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        anyhow::ensure!(
            proposal_set_id == current_chronicle_proposal_set_id(run_id),
            "test current Chronicle ProposalSet does not use its deterministic Run/Task id"
        );
        let mut statement = conn.prepare(
            "SELECT revision.payload_json
               FROM narrative_proposals proposal
               JOIN narrative_proposal_revisions revision
                 ON revision.proposal_id = proposal.id
                AND revision.revision_number = 1
              WHERE proposal.proposal_set_id = ?1
              ORDER BY proposal.id ASC",
        )?;
        let proposals = statement
            .query_map([proposal_set_id.as_str()], |row| {
                let payload: String = row.get(0)?;
                serde_json::from_str::<Value>(&payload).map_err(|error| {
                    rusqlite::Error::FromSqlConversionFailure(
                        payload.len(),
                        rusqlite::types::Type::Text,
                        Box::new(error),
                    )
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        anyhow::ensure!(
            matches.is_empty() || matches.len() == proposals.len(),
            "test match roster differs from ProposalSet"
        );
        let planned = proposals
            .iter()
            .enumerate()
            .map(|(index, proposal)| {
                json!({
                    "proposal": proposal,
                    "match": matches.get(index).cloned().unwrap_or_else(|| json!({ "status": "none" })),
                    "hypothesisId": format!("hypothesis:{index}"),
                })
            })
            .collect::<Vec<_>>();
        let artifact = json!({
            "proposalSetId": proposal_set_id,
            "proposals": proposals,
            "planned": planned,
        });
        let artifact_digest = grimodex_core::canonical_json_digest(&artifact)?;
        conn.execute(
            "INSERT INTO narrative_extraction_artifacts
                (id, run_id, task_id, attempt_id, artifact_kind,
                 payload_storage, payload_json, payload_ref, payload_digest, created_at)
             VALUES (?1, ?2, ?3, ?4, 'chronicle.proposal-plan@1',
                     'inline-json', ?5, NULL, ?6, '2026-08-26T00:00:00.000Z')",
            rusqlite::params![
                format!("artifact-plan-{run_id}"),
                run_id,
                task_id,
                format!("attempt-plan-{run_id}"),
                artifact.to_string(),
                artifact_digest,
            ],
        )?;
        let (set_kind, summary_json): (String, String) = conn.query_row(
            "SELECT set_kind, summary_json
               FROM narrative_proposal_sets
              WHERE id = ?1 AND run_id = ?2 AND project_id = 'project-1'",
            rusqlite::params![proposal_set_id, run_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let mut summary: Value = serde_json::from_str(&summary_json)?;
        let mut manifest_statement = conn.prepare(
            "SELECT proposal.proposal_key, proposal.kind, revision.payload_json,
                    revision.reconciliation_envelope_json,
                    revision.reconciliation_envelope_digest
               FROM narrative_proposals proposal
               JOIN narrative_proposal_revisions revision
                 ON revision.proposal_id = proposal.id
                AND revision.revision_number = 1
              WHERE proposal.proposal_set_id = ?1
              ORDER BY proposal.proposal_key ASC",
        )?;
        let manifest_proposals = manifest_statement
            .query_map([proposal_set_id.as_str()], |row| {
                let payload_json: String = row.get(2)?;
                let envelope_json: Option<String> = row.get(3)?;
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    payload_json,
                    envelope_json,
                    row.get::<_, Option<String>>(4)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
            .into_iter()
            .map(
                |(proposal_key, kind, payload_json, envelope_json, envelope_digest)| {
                    Ok::<_, anyhow::Error>(json!({
                        "proposalKey": proposal_key,
                        "kind": kind,
                        "payloadJson": serde_json::from_str::<Value>(&payload_json)?,
                        "reconciliationEnvelope": envelope_json
                            .as_deref()
                            .map(serde_json::from_str::<Value>)
                            .transpose()?,
                        "reconciliationEnvelopeDigest": envelope_digest,
                    }))
                },
            )
            .collect::<anyhow::Result<Vec<_>>>()?;
        let attempt_id = format!("attempt-plan-{run_id}");
        let manifest = json!({
            "kind": "chronicle.plan-proposal-set-manifest@1",
            "version": 1,
            "projectId": "project-1",
            "runId": run_id,
            "taskId": task_id,
            "attemptId": attempt_id,
            "proposalSetId": proposal_set_id,
            "setKind": set_kind,
            "summaryJson": summary,
            "proposalPlanArtifactDigest": artifact_digest,
            "proposals": manifest_proposals,
        });
        let manifest_digest = grimodex_core::canonical_json_digest(&manifest)?;
        summary
            .as_object_mut()
            .ok_or_else(|| anyhow::anyhow!("test ProposalSet summary is not an object"))?
            .insert(
                "chroniclePlanTaskBinding".to_string(),
                json!({
                    "kind": "chronicle.plan-proposal-set-binding@1",
                    "version": 1,
                    "taskId": task_id,
                    "attemptId": attempt_id,
                    "proposalSetId": proposal_set_id,
                    "proposalManifestDigest": manifest_digest,
                }),
            );
        conn.execute(
            "UPDATE narrative_proposal_sets
                SET summary_json = ?1, version = version + 1
              WHERE id = ?2 AND run_id = ?3 AND project_id = 'project-1'",
            rusqlite::params![summary.to_string(), proposal_set_id, run_id],
        )?;
        let plan_output = json!({
            "proposalSetId": proposal_set_id,
            "proposalCount": manifest["proposals"]
                .as_array()
                .map(Vec::len)
                .unwrap_or_default(),
        });
        conn.execute(
            "UPDATE narrative_extraction_tasks
                SET task_kind = 'chronicle.plan-proposals@1', status = 'completed',
                    output_json = ?1, attempt_count = 1,
                    started_at = '2026-08-25T23:59:59.000Z',
                    completed_at = '2026-08-26T00:00:00.000Z'
              WHERE id = ?2 AND run_id = ?3",
            rusqlite::params![
                plan_output.to_string(),
                task_id,
                run_id,
            ],
        )?;
        conn.execute(
            "INSERT INTO narrative_extraction_attempts
                (id, task_id, attempt_number, status, started_at, completed_at, output_json)
             VALUES (?1, ?2, 1, 'completed', '2026-08-25T23:59:59.000Z',
                     '2026-08-26T00:00:00.000Z', ?3)",
            rusqlite::params![attempt_id, task_id, plan_output.to_string()],
        )?;
        let snapshot_task_id = format!("{run_id}-snapshot-task");
        let snapshot_attempt_id = format!("{run_id}-snapshot-attempt");
        let scope_authority = grimodex_core::narrative_scope_authority_basis::build_narrative_scope_authority_basis_v2(
            "project-1",
            run_id,
            &snapshot_digest,
            &[grimodex_core::narrative_scope_authority_basis::NarrativeScopeAuthorityDocumentInputV2 {
                document_ref: "D000001".to_string(),
                source_key: "project:scene:scene-1".to_string(),
                raw_story_key: None,
            }],
        )?;
        let snapshot_output = json!({
            "snapshotDigest": snapshot_digest,
            "documentCount": 1,
            "corpusPayloadDigest": grimodex_core::canonical_json_digest(&snapshot_payload)?,
            "scopeAuthorityCompositeDigest": scope_authority.digests.composite_digest,
        });
        conn.execute(
            "INSERT INTO narrative_extraction_tasks
                (id, run_id, task_kind, status, input_json, output_json,
                 priority, attempt_count, created_at, started_at, completed_at, version)
             VALUES (?1, ?2, 'source.snapshot@1', 'completed', '{}', ?3,
                     100, 1, '2026-08-26T00:00:00.000Z',
                     '2026-08-26T00:00:00.000Z', '2026-08-26T00:00:01.000Z', 0)",
            rusqlite::params![snapshot_task_id, run_id, snapshot_output.to_string()],
        )?;
        conn.execute(
            "INSERT INTO narrative_extraction_attempts
                (id, task_id, attempt_number, status, started_at, completed_at, output_json)
             VALUES (?1, ?2, 1, 'completed', '2026-08-26T00:00:00.000Z',
                     '2026-08-26T00:00:01.000Z', ?3)",
            rusqlite::params![
                snapshot_attempt_id,
                snapshot_task_id,
                snapshot_output.to_string(),
            ],
        )?;
        conn.execute(
            "INSERT INTO narrative_extraction_artifacts
                (id, run_id, task_id, attempt_id, artifact_kind,
                 payload_storage, payload_json, payload_ref, payload_digest, created_at)
             VALUES (?1, ?2, ?3, ?4, 'source.snapshot@1',
                     'inline-json', ?5, NULL, ?6, '2026-08-26T00:00:01.000Z')",
            rusqlite::params![
                format!("{run_id}-snapshot-artifact"),
                run_id,
                snapshot_task_id,
                snapshot_attempt_id,
                snapshot_payload.to_string(),
                grimodex_core::canonical_json_digest(&snapshot_payload)?,
            ],
        )?;
        conn.execute(
            "UPDATE narrative_extraction_runs
                SET spec_json = ?1, spec_digest = ?2, catalog_digest = ?3,
                    snapshot_digest = ?4, scope_json = ?5
              WHERE id = ?6 AND project_id = 'project-1'",
            rusqlite::params![
                spec.to_string(),
                spec_digest,
                catalog_digest,
                snapshot_digest,
                json!({ "folderId": "folder-1", "sceneIds": ["scene-1"] }).to_string(),
                run_id,
            ],
        )?;
        Ok(())
    })
    .expect("seal current Chronicle Run spec, plan artifact, and Event catalog");
}

fn apply_current_chronicle_event(
    db: &Database,
    run_id: &str,
    event_id: &str,
    title: &str,
) -> Value {
    insert_scene(db, "scene-1", 0);
    apply_current_chronicle_event_in_existing_scene(db, run_id, event_id, title)
}

fn apply_current_chronicle_event_in_existing_scene(
    db: &Database,
    run_id: &str,
    event_id: &str,
    title: &str,
) -> Value {
    let payload = event_create_payload(event_id, title, "scene-1", 0);
    let proposal_set_id = current_chronicle_proposal_set_id(run_id);
    let mut pairs = seed_current_chronicle_proposals(
        db,
        run_id,
        &proposal_set_id,
        std::slice::from_ref(&payload),
    );
    seal_run_as_current_chronicle(db, run_id);
    decide_current_chronicle_proposal(db, run_id, &mut pairs[0], &payload, "approved");
    prepare_and_apply(
        db,
        build_prepare(
            &format!("{run_id}-apply"),
            &format!("{run_id}-plan"),
            &proposal_set_id,
            run_id,
            vec![(pairs[0].0.clone(), pairs[0].1.clone(), payload)],
        ),
    )
}

#[test]
fn create_run_and_get_run_persist_projection() {
    let db = test_db();
    let created = narrative_extraction::narrative_extraction_create_run(
        &db,
        CreateRunPayload {
            run_id: Some("run-integration-1".to_string()),
            project_id: "project-1".to_string(),
            surface_path_id: "chronicle.extract".to_string(),
            scope_json: json!({ "folderId": "folder-1" }),
            spec_json: json!({ "domain": "chronicle", "version": 1 }),
            spec_digest: "spec-digest-1".to_string(),
            snapshot_digest: Some("snapshot-digest-1".to_string()),
            catalog_digest: None,
            registry_digest: None,
            coverage_json: Some(json!({ "mode": "partial" })),
            tasks: vec![CreateTaskSeed {
                task_id: Some("task-plan-1".to_string()),
                task_kind: "plan_windows".to_string(),
                input_json: Some(json!({ "windowCount": 2 })),
                priority: Some(5),
            }],
        },
    )
    .expect("create run");

    assert_eq!(created["runId"], "run-integration-1");
    assert_eq!(created["status"], "running");

    let loaded = narrative_extraction::narrative_extraction_get_run(
        &db,
        "run-integration-1".to_string(),
        "project-1".to_string(),
    )
    .expect("get run");

    assert_eq!(loaded["run"]["runId"], "run-integration-1");
    assert_eq!(loaded["run"]["projectId"], "project-1");
    assert_eq!(loaded["run"]["snapshotDigest"], "snapshot-digest-1");
    assert_eq!(loaded["taskCounts"]["queued"], 1);
    assert_eq!(loaded["tasks"][0]["taskKind"], "plan_windows");
}

#[test]
fn claim_task_acquires_queued_task_under_immediate_transaction() {
    let db = test_db();
    narrative_extraction::narrative_extraction_create_run(
        &db,
        CreateRunPayload {
            run_id: Some("run-integration-2".to_string()),
            project_id: "project-1".to_string(),
            surface_path_id: "chronicle.extract".to_string(),
            scope_json: json!({ "folderId": "folder-2" }),
            spec_json: json!({ "domain": "chronicle" }),
            spec_digest: "spec-digest-2".to_string(),
            snapshot_digest: None,
            catalog_digest: None,
            registry_digest: None,
            coverage_json: None,
            tasks: vec![CreateTaskSeed {
                task_id: Some("task-observe-1".to_string()),
                task_kind: "extract_window".to_string(),
                input_json: Some(json!({ "windowId": "w-1" })),
                priority: None,
            }],
        },
    )
    .expect("create run");

    let claim = narrative_extraction::narrative_extraction_claim_task(
        &db,
        ClaimTaskPayload {
            run_id: "run-integration-2".to_string(),
            project_id: "project-1".to_string(),
            lease_owner: "worker-a".to_string(),
            lease_duration_secs: Some(120),
            task_kinds: None,
        },
    )
    .expect("claim task");

    assert_eq!(claim["claimed"], true);
    assert_eq!(claim["task"]["taskId"], "task-observe-1");
    assert_eq!(claim["task"]["taskKind"], "extract_window");
    assert!(claim["task"]["attemptId"].is_string());

    let second_claim = narrative_extraction::narrative_extraction_claim_task(
        &db,
        ClaimTaskPayload {
            run_id: "run-integration-2".to_string(),
            project_id: "project-1".to_string(),
            lease_owner: "worker-b".to_string(),
            lease_duration_secs: Some(120),
            task_kinds: None,
        },
    )
    .expect("second claim");
    assert_eq!(second_claim["claimed"], false);

    let loaded = narrative_extraction::narrative_extraction_get_run(
        &db,
        "run-integration-2".to_string(),
        "project-1".to_string(),
    )
    .expect("get run after claim");
    assert_eq!(loaded["taskCounts"]["running"], 1);
    assert_eq!(loaded["tasks"][0]["leaseOwner"], "worker-a");
}

#[test]
fn claim_task_reclaims_same_day_expired_rfc3339_lease() {
    let db = test_db();
    create_run_with_task(&db, "run-lease-expired", "task-lease-expired");

    let first = claim_with_owner(&db, "run-lease-expired", "worker-a", 120);
    assert_eq!(first["claimed"], true);

    let past = rfc3339_millis(Utc::now() - Duration::minutes(5));
    set_task_lease_expires_at(&db, "task-lease-expired", &past);

    let reclaim = claim_with_owner(&db, "run-lease-expired", "worker-b", 120);
    assert_eq!(reclaim["claimed"], true);
    assert_eq!(reclaim["task"]["taskId"], "task-lease-expired");
    assert_eq!(reclaim["task"]["attemptNumber"], 2);

    let loaded = narrative_extraction::narrative_extraction_get_run(
        &db,
        "run-lease-expired".to_string(),
        "project-1".to_string(),
    )
    .expect("get run after reclaim");
    assert_eq!(loaded["tasks"][0]["leaseOwner"], "worker-b");
}

#[test]
fn claim_task_does_not_reclaim_same_day_future_rfc3339_lease() {
    let db = test_db();
    create_run_with_task(&db, "run-lease-future", "task-lease-future");

    let first = claim_with_owner(&db, "run-lease-future", "worker-a", 120);
    assert_eq!(first["claimed"], true);

    let future = rfc3339_millis(Utc::now() + Duration::minutes(5));
    set_task_lease_expires_at(&db, "task-lease-future", &future);

    let second = claim_with_owner(&db, "run-lease-future", "worker-b", 120);
    assert_eq!(second["claimed"], false);

    let loaded = narrative_extraction::narrative_extraction_get_run(
        &db,
        "run-lease-future".to_string(),
        "project-1".to_string(),
    )
    .expect("get run after blocked reclaim");
    assert_eq!(loaded["tasks"][0]["leaseOwner"], "worker-a");
}

#[test]
fn claim_task_reclaims_lease_across_utc_date_boundary() {
    let db = test_db();
    create_run_with_task(&db, "run-lease-boundary", "task-lease-boundary");

    let first = claim_with_owner(&db, "run-lease-boundary", "worker-a", 120);
    assert_eq!(first["claimed"], true);

    // Yesterday late UTC still expires before "now", even when calendar day differs.
    let past_across_day = rfc3339_millis(Utc::now() - Duration::hours(25));
    set_task_lease_expires_at(&db, "task-lease-boundary", &past_across_day);

    let reclaim = claim_with_owner(&db, "run-lease-boundary", "worker-b", 120);
    assert_eq!(reclaim["claimed"], true);
    assert_eq!(reclaim["task"]["taskId"], "task-lease-boundary");

    // Tomorrow early UTC must remain leased.
    let future_across_day = rfc3339_millis(Utc::now() + Duration::hours(25));
    set_task_lease_expires_at(&db, "task-lease-boundary", &future_across_day);

    let blocked = claim_with_owner(&db, "run-lease-boundary", "worker-c", 120);
    assert_eq!(blocked["claimed"], false);

    let loaded = narrative_extraction::narrative_extraction_get_run(
        &db,
        "run-lease-boundary".to_string(),
        "project-1".to_string(),
    )
    .expect("get run after boundary checks");
    assert_eq!(loaded["tasks"][0]["leaseOwner"], "worker-b");
}

#[test]
fn claim_task_with_single_kind_filter_binds_parameters() {
    let db = test_db();
    narrative_extraction::narrative_extraction_create_run(
        &db,
        CreateRunPayload {
            run_id: Some("run-kind-1".to_string()),
            project_id: "project-1".to_string(),
            surface_path_id: "chronicle.extract".to_string(),
            scope_json: json!({}),
            spec_json: json!({ "domain": "chronicle" }),
            spec_digest: "spec-kind-1".to_string(),
            snapshot_digest: None,
            catalog_digest: None,
            registry_digest: None,
            coverage_json: None,
            tasks: vec![
                CreateTaskSeed {
                    task_id: Some("task-snapshot".to_string()),
                    task_kind: "snapshot".to_string(),
                    input_json: Some(json!({ "stage": 1 })),
                    priority: Some(3),
                },
                CreateTaskSeed {
                    task_id: Some("task-observe".to_string()),
                    task_kind: "observe".to_string(),
                    input_json: Some(json!({ "stage": 2 })),
                    priority: Some(2),
                },
            ],
        },
    )
    .expect("create run");

    let claim = narrative_extraction::narrative_extraction_claim_task(
        &db,
        ClaimTaskPayload {
            run_id: "run-kind-1".to_string(),
            project_id: "project-1".to_string(),
            lease_owner: "worker-kind".to_string(),
            lease_duration_secs: Some(120),
            task_kinds: Some(vec!["snapshot".to_string()]),
        },
    )
    .expect("claim snapshot by kind");
    assert_eq!(claim["claimed"], true);
    assert_eq!(claim["task"]["taskId"], "task-snapshot");
    assert_eq!(claim["task"]["taskKind"], "snapshot");
}

#[test]
fn claim_task_with_multi_kind_filter_and_miss_and_expired_lease() {
    let db = test_db();
    narrative_extraction::narrative_extraction_create_run(
        &db,
        CreateRunPayload {
            run_id: Some("run-kind-2".to_string()),
            project_id: "project-1".to_string(),
            surface_path_id: "chronicle.extract".to_string(),
            scope_json: json!({}),
            spec_json: json!({ "domain": "chronicle" }),
            spec_digest: "spec-kind-2".to_string(),
            snapshot_digest: None,
            catalog_digest: None,
            registry_digest: None,
            coverage_json: None,
            tasks: vec![
                CreateTaskSeed {
                    task_id: Some("task-snapshot-2".to_string()),
                    task_kind: "snapshot".to_string(),
                    input_json: Some(json!({ "stage": 1 })),
                    priority: Some(3),
                },
                CreateTaskSeed {
                    task_id: Some("task-observe-2".to_string()),
                    task_kind: "observe".to_string(),
                    input_json: Some(json!({ "stage": 2 })),
                    priority: Some(2),
                },
            ],
        },
    )
    .expect("create run");

    let miss = narrative_extraction::narrative_extraction_claim_task(
        &db,
        ClaimTaskPayload {
            run_id: "run-kind-2".to_string(),
            project_id: "project-1".to_string(),
            lease_owner: "worker-miss".to_string(),
            lease_duration_secs: Some(120),
            task_kinds: Some(vec!["synthesize".to_string()]),
        },
    )
    .expect("kind miss must not error");
    assert_eq!(miss["claimed"], false);

    let first = narrative_extraction::narrative_extraction_claim_task(
        &db,
        ClaimTaskPayload {
            run_id: "run-kind-2".to_string(),
            project_id: "project-1".to_string(),
            lease_owner: "worker-a".to_string(),
            lease_duration_secs: Some(120),
            task_kinds: Some(vec!["snapshot".to_string(), "observe".to_string()]),
        },
    )
    .expect("multi-kind claim");
    assert_eq!(first["claimed"], true);
    assert_eq!(first["task"]["taskId"], "task-snapshot-2");

    let past = rfc3339_millis(Utc::now() - Duration::minutes(5));
    set_task_lease_expires_at(&db, "task-snapshot-2", &past);

    let reclaim = narrative_extraction::narrative_extraction_claim_task(
        &db,
        ClaimTaskPayload {
            run_id: "run-kind-2".to_string(),
            project_id: "project-1".to_string(),
            lease_owner: "worker-b".to_string(),
            lease_duration_secs: Some(120),
            task_kinds: Some(vec!["snapshot".to_string()]),
        },
    )
    .expect("expired lease reclaim with kind");
    assert_eq!(reclaim["claimed"], true);
    assert_eq!(reclaim["task"]["taskId"], "task-snapshot-2");
    assert_eq!(reclaim["task"]["attemptNumber"], 2);
}

#[test]
fn finish_task_rejects_after_lease_expiry() {
    let db = test_db();
    create_run_with_task(&db, "run-lease-finish", "task-lease-finish");

    let claim = claim_with_owner(&db, "run-lease-finish", "worker-a", 120);
    assert_eq!(claim["claimed"], true);
    let attempt_id = claim["task"]["attemptId"]
        .as_str()
        .expect("attemptId")
        .to_string();

    let past = rfc3339_millis(Utc::now() - Duration::minutes(5));
    set_task_lease_expires_at(&db, "task-lease-finish", &past);

    let err = narrative_extraction::narrative_extraction_finish_task(
        &db,
        FinishTaskPayload {
            run_id: "run-lease-finish".to_string(),
            project_id: "project-1".to_string(),
            task_id: "task-lease-finish".to_string(),
            attempt_id,
            lease_owner: "worker-a".to_string(),
            output_json: Some(json!({ "ok": true })),
            artifacts: vec![],
            chronicle_stage_bundle: None,
            chronicle_stage_receipts: vec![],
            historical_scope_authority_basis: None,
            chronicle_plan_proposal_set: None,
        },
    )
    .expect_err("finish must reject expired lease");
    assert!(
        err.to_string().contains("task lease expired"),
        "unexpected error: {err}"
    );
}

#[test]
fn cancel_run_marks_active_tasks_cancelled() {
    let db = migrated_db();
    narrative_extraction::narrative_extraction_create_run(
        &db,
        CreateRunPayload {
            run_id: Some("run-integration-3".to_string()),
            project_id: "project-1".to_string(),
            surface_path_id: "chronicle.extract".to_string(),
            scope_json: json!({}),
            spec_json: json!({}),
            spec_digest: "spec-digest-3".to_string(),
            snapshot_digest: None,
            catalog_digest: None,
            registry_digest: None,
            coverage_json: None,
            tasks: vec![
                CreateTaskSeed {
                    task_id: Some("task-cancel-1".to_string()),
                    task_kind: "plan_windows".to_string(),
                    input_json: None,
                    priority: None,
                },
                CreateTaskSeed {
                    task_id: Some("task-cancel-terminal".to_string()),
                    task_kind: "already_completed".to_string(),
                    input_json: None,
                    priority: None,
                },
            ],
        },
    )
    .expect("create run");

    db.with_conn(|conn| {
        conn.execute(
            "UPDATE narrative_extraction_tasks
                SET status = 'completed', attempt_count = 1,
                    started_at = '2026-08-25T00:00:00.000Z',
                    completed_at = '2026-08-25T00:00:01.000Z'
              WHERE id = 'task-cancel-terminal'",
            [],
        )?;
        conn.execute(
            "INSERT INTO narrative_extraction_attempts
                (id, task_id, attempt_number, status, started_at, completed_at, output_json)
             VALUES ('attempt-cancel-terminal', 'task-cancel-terminal', 1, 'completed',
                     '2026-08-25T00:00:00.000Z', '2026-08-25T00:00:01.000Z',
                     '{\"preserved\":true}')",
            [],
        )?;
        Ok(())
    })
    .expect("seed already-terminal Task and Attempt");

    let claimed = narrative_extraction::narrative_extraction_claim_task(
        &db,
        ClaimTaskPayload {
            run_id: "run-integration-3".to_string(),
            project_id: "project-1".to_string(),
            lease_owner: "cancel-worker".to_string(),
            lease_duration_secs: Some(300),
            task_kinds: None,
        },
    )
    .expect("claim task before generic cancellation");
    let attempt_id = claimed["task"]["attemptId"]
        .as_str()
        .expect("claimed Attempt id")
        .to_string();

    let cancelled = narrative_extraction::narrative_extraction_cancel_run(
        &db,
        RunRefPayload {
            run_id: "run-integration-3".to_string(),
            project_id: "project-1".to_string(),
            chronicle_blocked_discard: None,
        },
    )
    .expect("cancel run");

    assert_eq!(cancelled["status"], "cancelled");

    let loaded = narrative_extraction::narrative_extraction_get_run(
        &db,
        "run-integration-3".to_string(),
        "project-1".to_string(),
    )
    .expect("get cancelled run");
    assert_eq!(loaded["run"]["status"], "cancelled");
    assert_eq!(loaded["taskCounts"]["cancelled"], 1);
    assert_eq!(loaded["taskCounts"]["completed"], 1);

    let terminal_ledger = db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT run.completed_at, task.completed_at, attempt.status,
                        attempt.completed_at, attempt.error_message,
                        attempt.failure_code, attempt.retry_disposition,
                        attempt.policy_version, attempt.next_attempt_at
                   FROM narrative_extraction_runs run
                   JOIN narrative_extraction_tasks task ON task.run_id = run.id
                   JOIN narrative_extraction_attempts attempt ON attempt.task_id = task.id
                  WHERE run.id = 'run-integration-3'
                    AND attempt.id = ?1",
                [&attempt_id],
                |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, Option<String>>(4)?,
                        row.get::<_, Option<String>>(5)?,
                        row.get::<_, Option<String>>(6)?,
                        row.get::<_, Option<String>>(7)?,
                        row.get::<_, Option<String>>(8)?,
                    ))
                },
            )
            .map_err(Into::into)
        })
        .expect("load generic cancellation terminal ledger");
    let lifecycle_at = terminal_ledger
        .0
        .as_deref()
        .expect("cancelled Run lifecycle timestamp");
    assert_eq!(terminal_ledger.1.as_deref(), Some(lifecycle_at));
    assert_eq!(terminal_ledger.2, "failed");
    assert_eq!(terminal_ledger.3.as_deref(), Some(lifecycle_at));
    assert_eq!(
        terminal_ledger.4.as_deref(),
        Some("NEX_RUN_CANCELLED: Run cancelled")
    );
    assert_eq!(terminal_ledger.5.as_deref(), Some("NEX_RUN_CANCELLED"));
    assert_eq!(terminal_ledger.6.as_deref(), Some("terminal"));
    assert_eq!(terminal_ledger.7.as_deref(), Some("v1"));
    assert_eq!(terminal_ledger.8, None);

    let preserved_terminal: (
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    ) = db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT status, completed_at, failure_code, retry_disposition, output_json
                   FROM narrative_extraction_attempts
                  WHERE id = 'attempt-cancel-terminal'",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .map_err(Into::into)
        })
        .expect("load preserved terminal Attempt");
    assert_eq!(preserved_terminal.0, "completed");
    assert_eq!(
        preserved_terminal.1.as_deref(),
        Some("2026-08-25T00:00:01.000Z")
    );
    assert_eq!(preserved_terminal.2, None);
    assert_eq!(preserved_terminal.3, None);
    assert_eq!(
        preserved_terminal.4.as_deref(),
        Some("{\"preserved\":true}")
    );

    let before_duplicate = cancellation_ledger_state(&db, "run-integration-3");
    let duplicate_error = narrative_extraction::narrative_extraction_cancel_run(
        &db,
        RunRefPayload {
            run_id: "run-integration-3".to_string(),
            project_id: "project-1".to_string(),
            chronicle_blocked_discard: None,
        },
    )
    .expect_err("duplicate cancellation remains fail closed");
    assert!(duplicate_error
        .to_string()
        .contains("run is not cancellable"));
    assert_eq!(
        cancellation_ledger_state(&db, "run-integration-3"),
        before_duplicate
    );
}

#[test]
fn cancel_run_rolls_back_run_and_task_when_attempt_terminalization_fails() {
    let db = migrated_db();
    create_run_with_task(&db, "run-cancel-rollback", "task-cancel-rollback");
    let claimed = claim_with_owner(&db, "run-cancel-rollback", "cancel-worker", 300);
    assert_eq!(claimed["claimed"], true);
    let before = cancellation_ledger_state(&db, "run-cancel-rollback");

    db.with_conn(|conn| {
        conn.execute_batch(
            "CREATE TRIGGER reject_run_cancelled_attempt
             BEFORE UPDATE ON narrative_extraction_attempts
             WHEN OLD.status = 'running'
              AND NEW.status = 'failed'
              AND NEW.failure_code = 'NEX_RUN_CANCELLED'
             BEGIN
               SELECT RAISE(ABORT, 'injected cancellation terminalization failure');
             END;",
        )?;
        Ok(())
    })
    .expect("install cancellation failure trigger");

    let error = narrative_extraction::narrative_extraction_cancel_run(
        &db,
        RunRefPayload {
            run_id: "run-cancel-rollback".to_string(),
            project_id: "project-1".to_string(),
            chronicle_blocked_discard: None,
        },
    )
    .expect_err("Attempt terminalization failure rolls back the transaction");
    assert!(error
        .to_string()
        .contains("injected cancellation terminalization failure"));
    assert_eq!(
        cancellation_ledger_state(&db, "run-cancel-rollback"),
        before,
        "Run, Task, Attempt, and lease evidence remain unchanged after rollback"
    );
}

fn approved_event_date(db: &Database, id: &str) -> Value {
    db.with_conn(|conn| {
        let raw: String = conn.query_row(
            "SELECT json_array(start_time, start_minute, start_granularity,
                               end_time, end_minute, end_granularity, precision)
               FROM events WHERE id = ?1",
            [id],
            |row| row.get(0),
        )?;
        Ok(serde_json::from_str(&raw)?)
    })
    .unwrap()
}

fn approved_event_date_origin(db: &Database, id: &str) -> Option<String> {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT date_origin FROM events WHERE id = ?1",
            [id],
            |row| row.get(0),
        )?)
    })
    .unwrap()
}

#[test]
fn chronicle_approval_without_a_frame_leaves_the_link_unclassified() -> anyhow::Result<()> {
    let db = migrated_db();
    // Envelope V1 には語りの枠がない。
    apply_current_chronicle_event(&db, "run-no-frame", "event-no-frame", "Event");
    let kind: String = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT kind FROM scene_events WHERE scene_id = 'scene-1' AND event_id = 'event-no-frame'",
            [],
            |row| row.get(0),
        )?)
    })?;
    assert_eq!(kind, "unclassified");
    Ok(())
}

#[test]
fn approval_copies_first_live_dated_evidence_and_records_only_assigned_fields_as_system() {
    let db = migrated_db();
    for id in ["archived", "child", "first", "last"] {
        insert_scene(&db, id, 0);
    }
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order, archived_at)
             VALUES ('folder', 'project-1', 'folder', 'Archived folder', 'a0', '2026-01-01');
             UPDATE tree_nodes SET parent_id = 'folder' WHERE id = 'child';
             UPDATE tree_nodes SET archived_at = '2026-01-01' WHERE id = 'archived';
             UPDATE tree_nodes SET chronicle_start_time = 99, chronicle_start_granularity = 'day';
             UPDATE tree_nodes SET sort_order = 'a1', chronicle_start_time = 5,
                    chronicle_start_granularity = 'time', chronicle_start_minute = 61,
                    chronicle_end_time = 7, chronicle_end_granularity = 'day',
                    chronicle_end_minute = 23 WHERE id = 'first';
             UPDATE tree_nodes SET sort_order = 'a2' WHERE id = 'last';",
        )?;
        Ok(())
    })
    .unwrap();
    let mut copied = event_create_payload("copied", "Copied", "last", 0);
    copied["evidenceSceneLinks"] =
        json!(["last", "child", "archived", "first"].map(|id|
        json!({"sceneId": id, "expectedSceneVersion": 0, "evidenceAnchorIds": ["anchor:one"]})
    ));
    let mut supplied = event_create_payload("supplied", "Supplied", "last", 0);
    supplied["startTime"] = json!(17);
    supplied["startGranularity"] = json!("month");
    supplied["precision"] = json!("approx");
    let mut provisional = event_create_payload("provisional", "Provisional", "last", 0);
    provisional["evidenceSceneLinks"] = json!([]);
    let payloads = [copied, supplied, provisional];
    let pairs = seed_approved_proposals(&db, "run-date", "set-date", &payloads);
    let ops = pairs
        .into_iter()
        .zip(payloads)
        .map(|((p, r), op)| (p, r, op))
        .collect();
    prepare_and_apply(
        &db,
        build_prepare("req-date", "digest-date", "set-date", "run-date", ops),
    );
    assert_eq!(
        approved_event_date(&db, "copied"),
        json!([5, 61, "time", 7, null, "day", "unknown"])
    );
    assert_eq!(
        approved_event_date(&db, "supplied"),
        json!([17, null, "month", null, null, "none", "approx"])
    );
    assert_eq!(approved_event_date_origin(&db, "copied"), None);
    assert_eq!(approved_event_date_origin(&db, "supplied"), None);
    assert_eq!(
        approved_event_date_origin(&db, "provisional").as_deref(),
        Some("app-provisional")
    );
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT field_path, owner_kind FROM narrative_field_authority
              WHERE project_id = 'project-1' AND entity_kind = 'event' AND entity_id = ?1",
        )?;
        for id in ["copied", "supplied"] {
            let mut rows = stmt.query([id])?;
            let mut system_count = 0;
            let mut title_found = false;
            while let Some(row) = rows.next()? {
                let path: String = row.get(0)?;
                let owner: String = row.get(1)?;
                let assigned = id == "copied"
                    && matches!(
                        path.as_str(),
                        "/startTime"
                            | "/startMinute"
                            | "/startGranularity"
                            | "/endTime"
                            | "/endMinute"
                            | "/endGranularity"
                            | "/precision"
                    );
                assert_eq!(
                    owner,
                    if assigned { "system" } else { "human" },
                    "{id}{path}"
                );
                system_count += usize::from(assigned);
                title_found |= path == "/title";
            }
            assert!(title_found);
            assert_eq!(system_count, if id == "copied" { 7 } else { 0 });
        }
        Ok(())
    })
    .unwrap();
    let update = serde_json::from_value(json!({
        "projectId": "project-1", "sessionId": "sess", "eventId": "copied",
        "baseVersion": 1, "startTime": 6
    }))
    .unwrap();
    grimodex_db::agent_writes::agent_event_update_impl(&db, update)
        .expect("AI can revise the date");
    assert_eq!(approved_event_date(&db, "copied")[0], 6);
}

#[test]
fn approval_borrowed_provisional_date_keeps_app_provisional_origin() {
    let db = migrated_db();
    insert_scene(&db, "undated", 0);
    let first = event_create_payload("first", "First", "undated", 0);
    let second = event_create_payload("second", "Second", "undated", 0);
    let payloads = [first, second];
    let pairs = seed_approved_proposals(
        &db,
        "run-borrowed-provisional",
        "set-borrowed-provisional",
        &payloads,
    );
    let ops = pairs
        .into_iter()
        .zip(payloads)
        .map(|((p, r), op)| (p, r, op))
        .collect();
    prepare_and_apply(
        &db,
        build_prepare(
            "req-borrowed-provisional",
            "digest-borrowed-provisional",
            "set-borrowed-provisional",
            "run-borrowed-provisional",
            ops,
        ),
    );

    assert_eq!(
        approved_event_date_origin(&db, "first").as_deref(),
        Some("app-provisional")
    );
    assert_eq!(
        approved_event_date_origin(&db, "second").as_deref(),
        Some("app-provisional")
    );
}

#[test]
fn approval_borrowed_typed_event_date_keeps_origin_null() {
    let db = migrated_db();
    insert_scene(&db, "undated", 0);
    let mut typed = event_create_payload("typed", "Typed", "undated", 0);
    typed["startTime"] = json!(17);
    typed["startGranularity"] = json!("day");
    typed["precision"] = json!("exact");
    let borrowed = event_create_payload("borrowed", "Borrowed", "undated", 0);
    let payloads = [typed, borrowed];
    let pairs = seed_approved_proposals(&db, "run-borrowed-typed", "set-borrowed-typed", &payloads);
    let ops = pairs
        .into_iter()
        .zip(payloads)
        .map(|((p, r), op)| (p, r, op))
        .collect();
    prepare_and_apply(
        &db,
        build_prepare(
            "req-borrowed-typed",
            "digest-borrowed-typed",
            "set-borrowed-typed",
            "run-borrowed-typed",
            ops,
        ),
    );

    assert_eq!(approved_event_date_origin(&db, "typed"), None);
    assert_eq!(
        approved_event_date(&db, "borrowed"),
        json!([17, null, "day", null, null, "none", "unknown"])
    );
    assert_eq!(approved_event_date_origin(&db, "borrowed"), None);
}

#[test]
fn approval_uses_the_first_evidence_scenes_anchor_before_the_provisional_day() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    insert_scene(&db, "prior", 0);
    insert_scene(&db, "later", 0);
    db.execute(
        "UPDATE tree_nodes SET sort_order = 'Zz', chronicle_start_time = 15,
                chronicle_start_granularity = 'month' WHERE id = 'prior'",
        &[],
        "run",
    )
    .unwrap();
    db.execute(
        "UPDATE tree_nodes SET sort_order = 'a2' WHERE id = 'later'",
        &[],
        "run",
    )
    .unwrap();
    let mut later = event_create_payload("stamped", "Stamped", "later", 0);
    later["startTime"] = json!(99);
    later["startGranularity"] = json!("day");
    later["precision"] = json!("exact");
    let mut borrowed = event_create_payload("borrowed", "Borrowed", "later", 0);
    borrowed["evidenceSceneLinks"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "sceneId": "scene-1", "expectedSceneVersion": 0
        }));
    let payloads = [later, borrowed];
    let pairs = seed_approved_proposals(&db, "run-anchor", "set-anchor", &payloads);
    let ops = pairs
        .into_iter()
        .zip(payloads)
        .map(|((p, r), op)| (p, r, op))
        .collect();
    prepare_and_apply(
        &db,
        build_prepare(
            "req-anchor",
            "digest-anchor",
            "set-anchor",
            "run-anchor",
            ops,
        ),
    );
    assert_eq!(
        approved_event_date(&db, "borrowed"),
        json!([15, null, "day", null, null, "none", "unknown"])
    );
    assert_eq!(approved_event_date_origin(&db, "borrowed"), None);
}

#[test]
fn apply_commit_records_event_fields_and_dependencies() -> anyhow::Result<()> {
    let db = migrated_db();
    db.with_conn(|conn| {
        let markers: i64 = conn.query_row(
            "SELECT COUNT(*) FROM schema_data_migrations
             WHERE migration_id = 'narrative-c2-canonical-freshness-v1'",
            [],
            |row| row.get(0),
        )?;
        if markers == 0 {
            conn.execute(
                "INSERT INTO schema_data_migrations (migration_id, contract_version, applied_at)
                 VALUES ('narrative-c2-canonical-freshness-v1', 1, '2026-12-23T00:00:00.000Z')",
                [],
            )?;
        }
        let epochs: i64 = conn.query_row(
            "SELECT COUNT(*) FROM narrative_semantic_epochs WHERE project_id = 'project-1'",
            [],
            |row| row.get(0),
        )?;
        if epochs == 0 {
            conn.execute(
                "INSERT INTO narrative_semantic_epochs (id, project_id, epoch_number, reason, created_at)
                 VALUES ('epoch-event-fields', 'project-1', 0, 'initial', '2026-12-23T00:00:00.000Z')",
                [],
            )?;
        }
        conn.execute(
            "INSERT INTO codex_entries (id, project_id, type, name, version, created_at, updated_at)
             VALUES ('person-1', 'project-1', 'character', 'Person', 0, 't', 't'),
                    ('place-1', 'project-1', 'location', 'Port', 0, 't', 't'),
                    ('place-2', 'project-1', 'location', 'Park', 0, 't', 't')",
            [],
        )?;
        Ok(())
    })?;
    insert_scene(&db, "scene-1", 0);
    let events = [("event-a", "place-1"), ("event-b", "place-2")];
    let payloads = events.map(|(id, place)| {
        let mut event = event_create_payload(id, id, "scene-1", 0);
        event["primaryCodexId"] = json!("person-1");
        event["locationCodexId"] = json!(place);
        event["startTime"] = json!(15);
        event["endTime"] = json!(16);
        event["startGranularity"] = json!("day");
        event["endGranularity"] = json!("day");
        event["precision"] = json!("exact");
        event
    });
    let pairs = seed_approved_proposals(&db, "run-fields", "set-fields", &payloads);
    let edge_count = |kind: &str| {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM narrative_dependency_edges
                 WHERE consumer_kind = ?1 AND project_id = 'project-1'",
                [kind],
                |row| row.get::<_, i64>(0),
            )?)
        })
    };
    // test_envelope は各 revision に一つの sourceBasis を持つ。
    assert_eq!(edge_count("proposal-revision")?, payloads.len() as i64);

    let ops = pairs
        .into_iter()
        .zip(payloads)
        .map(|((p, r), op)| (p, r, op))
        .collect();
    let prepare = build_prepare(
        "req-fields",
        "digest-fields",
        "set-fields",
        "run-fields",
        ops,
    );
    // sourceBasis と readSet は同じスナップショットを指すので、適用ごとに一辺。
    let expected_edges = prepare.applications.len() as i64;
    assert_eq!(prepare_and_apply(&db, prepare)["status"], "applied");
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT id, primary_codex_id, location_codex_id, start_time, end_time,
                    start_granularity, end_granularity, precision
             FROM events WHERE project_id = 'project-1' ORDER BY id",
        )?;
        let mut rows = stmt.query([])?;
        for (id, place) in events {
            let row = rows.next()?.expect("applied event");
            assert_eq!(row.get::<_, String>("id")?, id);
            assert_eq!(
                row.get::<_, Option<String>>("primary_codex_id")?.as_deref(),
                Some("person-1")
            );
            assert_eq!(
                row.get::<_, Option<String>>("location_codex_id")?.as_deref(),
                Some(place)
            );
            assert_eq!(row.get::<_, Option<i64>>("start_time")?, Some(15));
            assert_eq!(row.get::<_, Option<i64>>("end_time")?, Some(16));
            assert_eq!(row.get::<_, String>("start_granularity")?, "day");
            assert_eq!(row.get::<_, String>("end_granularity")?, "day");
            assert_eq!(row.get::<_, String>("precision")?, "exact");
        }
        assert!(rows.next()?.is_none());
        Ok(())
    })?;
    assert_eq!(edge_count("application")?, expected_edges);
    Ok(())
}

#[test]
fn apply_commit_creates_three_events_atomically() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 3);
    let payloads = [
        event_create_payload("event-a", "A", "scene-1", 3),
        event_create_payload("event-b", "B", "scene-1", 3),
        event_create_payload("event-c", "C", "scene-1", 3),
    ];
    let pairs = seed_approved_proposals(&db, "run-commit-1", "set-1", &payloads);
    let ops = vec![
        (pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone()),
        (pairs[1].0.clone(), pairs[1].1.clone(), payloads[1].clone()),
        (pairs[2].0.clone(), pairs[2].1.clone(), payloads[2].clone()),
    ];
    let payload = build_prepare(
        "req-atomic-1",
        "digest-atomic-1",
        "set-1",
        "run-commit-1",
        ops,
    );

    let applied = prepare_and_apply(&db, payload);
    assert_eq!(applied["status"], "applied");
    assert_eq!(applied["created"].as_array().unwrap().len(), 3);

    let event_count: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM events WHERE project_id = 'project-1'",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(event_count, 3);

    let link_count: i64 = db
        .with_conn(
            |conn| Ok(conn.query_row("SELECT COUNT(*) FROM scene_events", [], |r| r.get(0))?),
        )
        .unwrap();
    assert_eq!(link_count, 3);

    let status = narrative_extraction::narrative_extraction_get_commit_status(
        &db,
        GetCommitStatusPayload {
            project_id: "project-1".to_string(),
            commit_id: None,
            request_id: Some("req-atomic-1".to_string()),
        },
    )
    .expect("status");
    assert_eq!(status["found"], true);
    assert_eq!(status["status"], "applied");
}

/// Synthetic, public-path timing. V1 envelopes exercise the candidate lookup
/// even though (b) skips these proposals before any child is written.
#[test]
#[ignore = "release timing for 300 Chronicle targets"]
fn measure_bulk_read_and_approve_300() -> anyhow::Result<()> {
    use narrative_extraction::{ChronicleBulkApprovePayload, ChronicleBulkApproveTarget};
    use std::time::Instant;

    for imports in [false, true] {
        let db = migrated_db();
        insert_scene(&db, "scene-1", 0);
        let run = "measure";
        let set = current_chronicle_proposal_set_id(run);
        let operations = (1..=300)
            .map(|i| {
                let id = format!("target-{i:04}");
                event_create_payload(&id, &id, "scene-1", 0)
            })
            .collect::<Vec<_>>();
        let pairs = seed_current_chronicle_proposals(&db, run, &set, &operations);
        db.with_conn(|conn| {
            // The test Plan builder orders the unpadded proposal ids lexically.
            conn.execute(
                "WITH roster AS (SELECT id, row_number() OVER (ORDER BY id) - 1 AS pos
                                   FROM narrative_proposals WHERE proposal_set_id = ?1)
                 UPDATE narrative_proposals AS p
                    SET proposal_key = json_extract(p.payload_json, '$.eventId') || ':' || roster.pos
                   FROM roster WHERE roster.id = p.id",
                [&set],
            )?;
            conn.execute_batch(
                r#"WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<500)
                   INSERT INTO events (id,project_id,title)
                   SELECT printf('event-%04d',n), 'project-1', printf('event-%04d',n) FROM seq;
                   INSERT INTO narrative_proposal_sets (id,run_id,project_id,set_kind,created_at,updated_at)
                   VALUES ('prior','prior','project-1','chronicle.extract.review@1','1','1');
                   INSERT INTO narrative_proposals
                       (id,proposal_set_id,proposal_key,kind,status,payload_json,current_revision_id,created_at,updated_at)
                   SELECT id,'prior',id,'chronicle.create-event@1','approved',json_object('title',title),id,'1','1'
                     FROM events;
                   INSERT INTO narrative_proposal_revisions
                       (id,proposal_id,revision_number,payload_json,reconciliation_envelope_json,created_at,created_by)
                   SELECT id,id,1,payload_json,json_object('effectiveMaterialBasis',json_object('evidenceSet',
                          json_array(json_object('sourceKey','project:scene:scene-1','quoteDigest',id)))),'1','test'
                     FROM narrative_proposals WHERE proposal_set_id='prior';
                   INSERT INTO narrative_proposal_decisions
                       (id,proposal_id,revision_id,decision,decision_json,actor_kind,created_at,created_by)
                   SELECT id,id,id,'approved',json_object('probableDuplicateChoice','create-as-new',
                          'differentEventIds',json_array(id)),'human','1','test'
                     FROM events ORDER BY id LIMIT 300;"#,
            )?;
            if imports {
                conn.execute_batch(
                    "INSERT INTO narrative_apply_commits
                         (id,project_id,run_id,proposal_set_id,request_id,plan_digest,status,created_at)
                     VALUES ('prior','project-1','prior','prior','prior','digest','applied','1');
                     INSERT INTO narrative_proposal_applications
                         (id,commit_id,proposal_id,revision_id,applied_entity_kind,applied_entity_id,created_at)
                     SELECT id,'prior',id,id,'event',id,'1' FROM events;
                     INSERT INTO narrative_application_contributions
                         (id,project_id,application_id,commit_id,proposal_id,revision_id,
                          target_object_identity,field_path,target_state,created_at)
                     SELECT id,'project-1',id,'prior',id,id,id,'title','unchanged','1' FROM events;",
                )?;
            }
            Ok(())
        })?;
        seal_run_as_current_chronicle(&db, run);
        let payload = ChronicleBulkApprovePayload {
            project_id: "project-1".into(),
            run_id: run.into(),
            targets: pairs
                .into_iter()
                .map(|(proposal_id, revision_id)| ChronicleBulkApproveTarget {
                    proposal_id,
                    revision_id,
                })
                .collect(),
        };
        let request = RunRefPayload {
            project_id: payload.project_id.clone(),
            run_id: payload.run_id.clone(),
            chronicle_blocked_discard: None,
        };
        let start = Instant::now();
        let bundle =
            narrative_extraction::narrative_extraction_get_run_review_bundle(&db, request)?;
        let read = start.elapsed();
        let start = Instant::now();
        let result = narrative_extraction::narrative_extraction_chronicle_bulk_approve(
            &db,
            payload,
            &mut || false,
        )?;
        let approve = start.elapsed();
        let rows = bundle["proposals"].as_array().unwrap();
        assert_eq!(rows.len(), 300);
        assert!(rows.iter().all(|row| row["application"].is_null()
            && row["payloadJson"]["title"]
                .as_str()
                .is_some_and(|t| !t.is_empty())
            && !row["reconciliationEnvelopeSchemaVersion"].is_null()
            && row["bulkApproval"]["reasons"] == json!(["r0-material-unavailable"])));
        assert_eq!(result["skipped"].as_array().unwrap().len(), 300);
        eprintln!("S{}: read={read:?}, approve={approve:?}", u8::from(imports));
    }
    Ok(())
}

#[test]
fn current_chronicle_applies_one_with_unreviewed_and_held_siblings() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run_id = "run-current-partial-review";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let payloads = [
        event_create_payload("event-reviewed", "Reviewed", "scene-1", 0),
        event_create_payload("event-unreviewed", "Unreviewed", "scene-1", 0),
        event_create_payload("event-held", "Held", "scene-1", 0),
    ];
    let mut pairs = seed_current_chronicle_proposals(&db, run_id, &set_id, &payloads);
    seal_run_as_current_chronicle(&db, run_id);
    decide_current_chronicle_proposal(&db, run_id, &mut pairs[0], &payloads[0], "approved");
    decide_proposal(&db, run_id, &pairs[2], "held");

    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-current-partial-review",
            "ignored",
            &set_id,
            run_id,
            vec![(pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone())],
        ),
    );
    assert_eq!(applied["status"], "applied");
    assert_eq!(applied["created"].as_array().unwrap().len(), 1);
    db.with_conn(|conn| {
        for (index, (proposal, revision)) in pairs.iter().enumerate() {
            let (status, current_revision, application_count): (String, String, i64) =
                conn.query_row(
                    "SELECT p.status, p.current_revision_id,
                            (SELECT COUNT(*) FROM narrative_proposal_applications a
                              WHERE a.proposal_id = p.id)
                       FROM narrative_proposals p WHERE p.id = ?1",
                    [proposal],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )?;
            assert_eq!(status, ["approved", "unreviewed", "held"][index]);
            assert_eq!(&current_revision, revision);
            assert_eq!(application_count, [1, 0, 0][index]);
        }
        Ok(())
    })
    .expect("read proposal states after partial Apply");
}

#[test]
fn current_chronicle_rejects_duplicate_entries_and_applies_all_approved() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run_id = "run-current-exact-roster";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let payloads = [
        event_create_payload("event-roster-a", "Roster A", "scene-1", 0),
        // The recheck sees the catalog before the whole plan, including when
        // two proposals in this plan share a title.
        event_create_payload("event-roster-b", "Roster A", "scene-1", 0),
    ];
    let mut pairs = seed_current_chronicle_proposals(&db, run_id, &set_id, &payloads);
    seal_run_as_current_chronicle(&db, run_id);
    for (proposal, payload) in pairs.iter_mut().zip(payloads.iter()) {
        decide_current_chronicle_proposal(&db, run_id, proposal, payload, "approved");
    }
    enable_manual_apply(&db);

    let duplicate = narrative_extraction::narrative_extraction_prepare_commit(
        &db,
        build_prepare(
            "req-current-roster-duplicate",
            "ignored",
            &set_id,
            run_id,
            vec![
                (pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone()),
                (pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone()),
            ],
        ),
    )
    .expect_err("duplicating one approved Proposal must still fail");
    assert!(
        duplicate
            .to_string()
            .contains("NEX_CHRONICLE_APPLY_COVERAGE_MISMATCH"),
        "unexpected duplicate-roster error: {duplicate:#}"
    );

    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-current-all-approved",
            "ignored",
            &set_id,
            run_id,
            pairs
                .into_iter()
                .zip(payloads)
                .map(|((proposal, revision), payload)| (proposal, revision, payload))
                .collect(),
        ),
    );
    assert_eq!(applied["status"], "applied");
    assert_eq!(applied["created"].as_array().unwrap().len(), 2);
    let (commits, applications): (i64, i64) = db
        .with_conn(|conn| {
            Ok((
                conn.query_row("SELECT COUNT(*) FROM narrative_apply_commits", [], |row| {
                    row.get(0)
                })?,
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_proposal_applications",
                    [],
                    |row| row.get(0),
                )?,
            ))
        })
        .expect("read full-set Apply state");
    assert_eq!((commits, applications), (1, 2));
}

#[test]
fn current_chronicle_prepare_rejects_unapproved_target() {
    for status in ["unreviewed", "held", "deferred", "rejected"] {
        let db = migrated_db();
        insert_scene(&db, "scene-1", 0);
        let payloads = [
            event_create_payload("event-approved", "Approved", "scene-1", 0),
            event_create_payload("event-unapproved", "Unapproved", "scene-1", 0),
        ];
        let run_id = "run-current-unapproved-target";
        let set_id = current_chronicle_proposal_set_id(run_id);
        let mut pairs = seed_current_chronicle_proposals(&db, run_id, &set_id, &payloads);
        seal_run_as_current_chronicle(&db, run_id);
        decide_current_chronicle_proposal(&db, run_id, &mut pairs[0], &payloads[0], "approved");
        if status != "unreviewed" {
            decide_proposal(&db, run_id, &pairs[1], status);
        }
        enable_manual_apply(&db);

        let error = narrative_extraction::narrative_extraction_prepare_commit(
            &db,
            build_prepare(
                "req-current-unapproved-target",
                "ignored",
                &set_id,
                run_id,
                vec![(pairs[1].0.clone(), pairs[1].1.clone(), payloads[1].clone())],
            ),
        )
        .expect_err("the target Proposal must be approved");
        assert!(
            error
                .to_string()
                .contains("NEX_CHRONICLE_APPLY_REVIEW_INCOMPLETE"),
            "unexpected {status} error: {error:#}"
        );
    }
}

fn different_answer(ids: Value) -> Value {
    json!({"probableDuplicateChoice":"create-as-new", "differentEventIds":ids})
}

fn assert_invalid_different(result: anyhow::Result<Value>) {
    let err = result.unwrap_err();
    assert!(
        err.to_string()
            .starts_with("NEX_CHRONICLE_DIFFERENT_EVENT_INVALID:"),
        "{err:#}"
    );
}

fn assert_unreviewed_original(db: &Database, pair: &(String, String)) {
    db.with_conn(|conn| {
        let state: (String, String, i64, i64) = conn.query_row(
            "SELECT status, current_revision_id,
                    (SELECT count(*) FROM narrative_proposal_decisions WHERE proposal_id=p.id),
                    (SELECT count(*) FROM narrative_proposal_revisions WHERE proposal_id=p.id)
               FROM narrative_proposals p WHERE id=?1",
            [&pair.0],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )?;
        assert_eq!(state, ("unreviewed".into(), pair.1.clone(), 0, 1));
        Ok(())
    })
    .unwrap();
}

fn assert_saved_different(db: &Database, receipt: &Value, revision: &str, ids: Value) {
    let saved: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT decision_json FROM narrative_proposal_decisions
          WHERE id=?1 AND revision_id=?2 AND actor_kind='human' AND decision='approved'",
                [receipt["decisionId"].as_str().unwrap(), revision],
                |row| row.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&saved).unwrap(),
        different_answer(ids)
    );
}

#[test]
fn different_answer_accepts_only_distinct_live_candidates_on_create_as_new() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run = "run-different";
    let set = current_chronicle_proposal_set_id(run);
    let operation = event_create_payload("proposed", "New", "scene-1", 0);
    let pairs = seed_current_chronicle_proposals(&db, run, &set, &[operation]);
    seal_run_as_current_chronicle_with_matches(
        &db,
        run,
        &[
            json!({"status":"probable-duplicate", "candidates":["sealed","foreign","gone"], "reasons":["title-only"]}),
        ],
    );
    for id in ["a", "b", "c", "d", "foreign", "gone"] {
        insert_current_chronicle_catalog_event(&db, id, "New");
    }
    insert_current_chronicle_catalog_event(&db, "sealed", "Retitled");
    insert_current_chronicle_catalog_event(&db, "other", "Other");
    db.with_conn(|conn| Ok(conn.execute_batch(
        "INSERT INTO projects (id) VALUES ('another');
         UPDATE events SET project_id='another' WHERE id='foreign'; DELETE FROM events WHERE id='gone'",
    )?)).unwrap();
    assert_invalid_different(append_decision(
        &db,
        run,
        &("missing".into(), pairs[0].1.clone()),
        "approved",
        Some(different_answer(json!([]))),
    ));
    let answer = |decision, value| append_decision(&db, run, &pairs[0], decision, Some(value));
    for ids in [
        json!(null),
        json!("a"),
        json!(["a", 1]),
        json!([""]),
        json!(["a", "a"]),
        json!(["a", "b", "c", "d"]),
        json!(["a", "foreign"]),
        json!(["sealed", "gone"]),
        json!(["a", "other", "b"]),
    ] {
        assert_invalid_different(answer("approved", different_answer(ids)));
    }
    for decision in ["held", "rejected", "deferred"] {
        assert_invalid_different(answer(decision, different_answer(json!([]))));
    }
    assert_invalid_different(answer("approved", json!({"differentEventIds":[]})));
    assert_invalid_different(answer(
        "approved",
        json!({"differentEventIds":[],"probableDuplicateChoice":"hold"}),
    ));
    assert_unreviewed_original(&db, &pairs[0]);
    for ids in [json!([]), json!(["d", "sealed", "a"])] {
        let receipt = answer("approved", different_answer(ids.clone())).unwrap();
        assert_saved_different(&db, &receipt, &pairs[0].1, ids);
    }
}

#[test]
fn different_answer_requires_a_current_run_even_for_an_empty_array() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let operation = event_create_payload("proposed", "Title", "scene-1", 0);
    let pairs = seed_current_chronicle_proposals(&db, "legacy", "legacy-set", &[operation]);
    let approve = |value| append_decision(&db, "legacy", &pairs[0], "approved", Some(value));
    assert_invalid_different(approve(different_answer(json!([]))));
    assert_unreviewed_original(&db, &pairs[0]);
    approve(json!({"probableDuplicateChoice":"create-as-new"})).unwrap();
}

#[test]
fn different_answer_checks_the_new_revision_and_rolls_back_on_failure() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run = "run-different-edited";
    let set = current_chronicle_proposal_set_id(run);
    let original = event_create_payload("proposed", "Old", "scene-1", 0);
    let pairs = seed_current_chronicle_proposals(&db, run, &set, &[original]);
    seal_run_as_current_chronicle_with_matches(&db, run, &[json!({"status":"none"})]);
    insert_current_chronicle_catalog_event(&db, "old", "Old");
    insert_current_chronicle_catalog_event(&db, "new", "New");
    let revised = event_create_payload("proposed", "New", "scene-1", 0);
    let revise = |ids| {
        narrative_extraction::narrative_extraction_revise_and_decide_as_human(
            &db,
            ReviseAndDecidePayload {
                run_id: run.into(),
                project_id: "project-1".into(),
                proposal_id: pairs[0].0.clone(),
                payload_json: current_chronicle_plan_proposal(&revised),
                expected_current_revision_id: pairs[0].1.clone(),
                decision: "approved".into(),
                decision_json: Some(different_answer(ids)),
                created_by: None,
                reconciliation_envelope: Some(current_chronicle_envelope(
                    run,
                    &format!("{run}-task"),
                    &revised,
                )),
                inherit_reconciliation_envelope: None,
            },
        )
    };
    assert_invalid_different(revise(json!(["new", "old"])));
    assert_unreviewed_original(&db, &pairs[0]);
    let receipt = revise(json!(["new"])).unwrap();
    assert_saved_different(
        &db,
        &receipt,
        receipt["revisionId"].as_str().unwrap(),
        json!(["new"]),
    );
}

fn same_event_answer(id: Value) -> Value {
    json!({"probableDuplicateChoice":"skip-as-same", "existingEventId":id})
}

fn assert_invalid_event(result: anyhow::Result<Value>) {
    let err = result.unwrap_err();
    assert!(
        err.to_string()
            .starts_with("NEX_CHRONICLE_EXISTING_EVENT_INVALID:"),
        "{err:#}"
    );
}

#[test]
fn existing_event_id_requires_a_live_sealed_candidate_and_a_same_rejection() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run = "run-same";
    let set = current_chronicle_proposal_set_id(run);
    let operation = event_create_payload("proposed", "New", "scene-1", 0);
    let pairs = seed_current_chronicle_proposals(&db, run, &set, &[operation]);
    seal_run_as_current_chronicle_with_matches(
        &db,
        run,
        &[
            json!({"status":"probable-duplicate", "candidates":[42,"existing"], "reasons":["title-only"]}),
        ],
    );
    insert_current_chronicle_catalog_event(&db, "existing", "Retitled");
    insert_current_chronicle_catalog_event(&db, "42", "Unrelated");
    assert_invalid_event(append_decision(
        &db,
        run,
        &("missing".into(), pairs[0].1.clone()),
        "rejected",
        Some(same_event_answer(json!("existing"))),
    ));
    let answer =
        |decision: &str, value: Value| append_decision(&db, run, &pairs[0], decision, Some(value));
    for (decision, choice) in [
        ("approved", "create-as-new"),
        ("held", "hold"),
        ("deferred", "skip-as-same"),
        ("rejected", "hold"),
    ] {
        assert_invalid_event(answer(
            decision,
            json!({"probableDuplicateChoice":choice,"existingEventId":"existing"}),
        ));
    }
    for id in [Value::Null, json!(42), json!(""), json!("42")] {
        assert_invalid_event(answer("rejected", same_event_answer(id)));
    }
    let reject = || answer("rejected", same_event_answer(json!("existing")));
    for sql in [
        "INSERT INTO projects (id) VALUES ('foreign'); UPDATE events SET project_id='foreign' WHERE id='existing'",
        "DELETE FROM events WHERE id='existing'",
    ] {
        db.with_conn(|conn| Ok(conn.execute_batch(sql)?)).unwrap();
        assert_invalid_event(reject());
    }
    db.with_conn(|conn| {
        let state: (String, i64) = conn.query_row(
            "SELECT status, (SELECT count(*) FROM narrative_proposal_decisions WHERE proposal_id=p.id)
               FROM narrative_proposals p WHERE id=?1",
            [&pairs[0].0], |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(state, ("unreviewed".into(), 0));
        Ok(())
    }).unwrap();
    insert_current_chronicle_catalog_event(&db, "existing", "Retitled");
    reject().unwrap();
}

#[test]
fn same_revision_second_answer_replaces_the_first_in_both_orders() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run = "run-two-answers";
    let set = current_chronicle_proposal_set_id(run);
    let pairs = seed_current_chronicle_proposals(
        &db,
        run,
        &set,
        &[
            event_create_payload("event-different-then-same", "First", "scene-1", 0),
            event_create_payload("event-same-then-different", "Second", "scene-1", 0),
        ],
    );
    let probable = json!({"status":"probable-duplicate", "candidates":["a","existing"], "reasons":["title-only"]});
    seal_run_as_current_chronicle_with_matches(&db, run, &[probable.clone(), probable]);
    for id in ["a", "existing"] {
        insert_current_chronicle_catalog_event(&db, id, "Candidate");
    }
    let different = || ("approved", different_answer(json!(["a"])));
    let same = || ("rejected", same_event_answer(json!("existing")));
    // Latest Decision (created_at DESC, id DESC) as redecidable_proposals reads it,
    // plus the Proposal status and the number of Decision rows.
    let state = |pair: &(String, String)| -> (String, String, Value, i64, String) {
        db.with_conn(|conn| {
            let (status, count, revision): (String, i64, String) = conn.query_row(
                "SELECT status,
                        (SELECT count(*) FROM narrative_proposal_decisions WHERE proposal_id=p.id),
                        current_revision_id
                   FROM narrative_proposals p WHERE id=?1",
                [&pair.0],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?;
            let (decision, json): (String, String) = conn.query_row(
                "SELECT decision, decision_json FROM narrative_proposal_decisions
                  WHERE proposal_id=?1 ORDER BY created_at DESC, id DESC LIMIT 1",
                [&pair.0],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            Ok((
                status,
                decision,
                serde_json::from_str(&json).unwrap(),
                count,
                revision,
            ))
        })
        .unwrap()
    };
    for (pair, first, second) in [
        (&pairs[0], different(), same()),
        (&pairs[1], same(), different()),
    ] {
        let first_receipt =
            append_decision(&db, run, pair, first.0, Some(first.1.clone())).unwrap();
        let (status, decision, json, count, revision) = state(pair);
        assert_eq!((status.as_str(), decision.as_str()), (first.0, first.0));
        assert_eq!(
            (json, count, revision),
            (first.1.clone(), 1, pair.1.clone())
        );

        // Same revision, the opposite answer: must succeed, not fail or be ignored.
        let second_receipt =
            append_decision(&db, run, pair, second.0, Some(second.1.clone())).unwrap();
        assert_eq!(second_receipt["status"], second.0);
        assert_ne!(second_receipt["decisionId"], first_receipt["decisionId"]);
        let (status, decision, json, count, revision) = state(pair);
        assert_eq!((status.as_str(), decision.as_str()), (second.0, second.0));
        assert_eq!(json, second.1, "latest Decision carries the second answer");
        assert_eq!(
            json["probableDuplicateChoice"],
            second.1["probableDuplicateChoice"]
        );
        assert_eq!(count, 2, "the first Decision row is kept, not overwritten");
        assert_eq!(revision, pair.1, "the revision is unchanged");
        let first_still_there: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT count(*) FROM narrative_proposal_decisions
                      WHERE id=?1 AND decision=?2 AND decision_json=?3",
                    rusqlite::params![
                        first_receipt["decisionId"].as_str().unwrap(),
                        first.0,
                        serde_json::to_string(&first.1).unwrap()
                    ],
                    |row| row.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(first_still_there, 1);
    }
}

#[test]
fn existing_event_id_is_not_available_to_legacy_runs() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let operation = event_create_payload("proposed", "Title", "scene-1", 0);
    let pairs = seed_current_chronicle_proposals(&db, "legacy", "legacy-set", &[operation]);
    insert_current_chronicle_catalog_event(&db, "existing", "Title");
    let reject = |value| append_decision(&db, "legacy", &pairs[0], "rejected", Some(value));
    assert_invalid_event(reject(same_event_answer(json!("existing"))));
    reject(json!({"probableDuplicateChoice":"skip-as-same"})).unwrap();
}

#[test]
fn existing_event_id_is_checked_against_the_new_revision_in_revise_and_decide() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run = "run-same-edited";
    let set = current_chronicle_proposal_set_id(run);
    let original = event_create_payload("proposed", "Old", "scene-1", 0);
    let pairs = seed_current_chronicle_proposals(&db, run, &set, &[original]);
    seal_run_as_current_chronicle_with_matches(&db, run, &[json!({"status":"none"})]);
    insert_current_chronicle_catalog_event(&db, "old", "Old");
    insert_current_chronicle_catalog_event(&db, "new", "New");
    let revised = event_create_payload("proposed", "New", "scene-1", 0);
    let revise = |id: &str| {
        narrative_extraction::narrative_extraction_revise_and_decide_as_human(
            &db,
            ReviseAndDecidePayload {
                run_id: run.into(),
                project_id: "project-1".into(),
                proposal_id: pairs[0].0.clone(),
                payload_json: current_chronicle_plan_proposal(&revised),
                expected_current_revision_id: pairs[0].1.clone(),
                decision: "rejected".into(),
                decision_json: Some(same_event_answer(json!(id))),
                created_by: None,
                reconciliation_envelope: Some(current_chronicle_envelope(
                    run,
                    &format!("{run}-task"),
                    &revised,
                )),
                inherit_reconciliation_envelope: None,
            },
        )
    };
    assert_invalid_event(revise("old"));
    assert_eq!(revise("new").unwrap()["decision"], "rejected");
}

#[test]
fn current_chronicle_probable_duplicates_require_typed_current_decisions() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let payloads = [
        event_create_payload("event-probable-create", "Create", "scene-1", 0),
        event_create_payload("event-probable-skip", "Skip", "scene-1", 0),
    ];
    let run_id = "run-current-probable-decisions";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let mut pairs = seed_current_chronicle_proposals(&db, run_id, &set_id, &payloads);
    let probable_match = json!({
        "status": "probable-duplicate",
        "candidates": ["event-existing"],
        "reasons": ["title-only"],
    });
    seal_run_as_current_chronicle_with_matches(
        &db,
        run_id,
        &[probable_match.clone(), probable_match],
    );
    enable_manual_apply(&db);

    let bare_rejection = append_decision(&db, run_id, &pairs[1], "rejected", None)
        .expect_err("bare rejection must fail before Decision/status DML");
    assert!(
        bare_rejection
            .to_string()
            .contains("probableDuplicateChoice='skip-as-same'"),
        "unexpected bare rejection error: {bare_rejection:#}"
    );
    let (status_after_bare_reject, decision_count): (String, i64) = db
        .with_conn(|conn| {
            Ok((
                conn.query_row(
                    "SELECT status FROM narrative_proposals WHERE id = ?1",
                    [&pairs[1].0],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_proposal_decisions WHERE proposal_id = ?1",
                    [&pairs[1].0],
                    |row| row.get(0),
                )?,
            ))
        })
        .expect("read rejected bare probable Decision state");
    assert_eq!(status_after_bare_reject, "unreviewed");
    assert_eq!(decision_count, 0);
    let resumable = narrative_extraction::narrative_extraction_list_resumable_runs(
        &db,
        ListResumableRunsPayload {
            project_id: "project-1".to_string(),
            surface_path_id: Some("chronicle.extract".to_string()),
            limit: Some(20),
        },
    )
    .expect("discover probable Proposal after rejected bare Decision");
    assert!(resumable
        .as_array()
        .unwrap()
        .iter()
        .any(|candidate| candidate["runId"] == run_id));

    append_decision(
        &db,
        run_id,
        &pairs[1],
        "rejected",
        Some(json!({ "probableDuplicateChoice": "skip-as-same" })),
    )
    .expect("record skip-as-same rejection");

    append_current_chronicle_revision(&db, run_id, &mut pairs[0], &payloads[0]);
    let bare_approval = append_decision(&db, run_id, &pairs[0], "approved", None)
        .expect_err("bare approval must fail before Decision/status DML");
    assert!(
        bare_approval
            .to_string()
            .contains("probableDuplicateChoice='create-as-new'"),
        "unexpected bare approval error: {bare_approval:#}"
    );
    append_decision(
        &db,
        run_id,
        &pairs[0],
        "approved",
        Some(json!({ "probableDuplicateChoice": "create-as-new" })),
    )
    .expect("record create-as-new approval");

    let final_prepare = build_prepare(
        "req-probable-final",
        "ignored",
        &set_id,
        run_id,
        vec![(pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone())],
    );
    let prepared =
        narrative_extraction::narrative_extraction_prepare_commit(&db, final_prepare.clone())
            .expect("typed probable-duplicate choices satisfy Native review");
    let applied = narrative_extraction::narrative_extraction_apply_commit(
        &db,
        ApplyCommitPayload {
            project_id: "project-1".to_string(),
            prepared_commit_id: prepared["preparedCommitId"].as_str().unwrap().to_string(),
            request_id: final_prepare.request_id,
            session_id: final_prepare.session_id,
            expected_version: prepared["version"].as_i64(),
        },
    )
    .expect("apply create-as-new and exclude skip-as-same");
    assert_eq!(applied["created"].as_array().unwrap().len(), 1);
}

#[test]
fn current_chronicle_deferred_cannot_terminalize_or_bypass_duplicate_review() {
    for case in [
        "terminal-already-satisfied",
        "plan-probable-deferred",
        "title-changed-deferred",
    ] {
        let db = migrated_db();
        insert_scene(&db, "scene-1", 0);
        let run_id = format!("run-current-deferred-guard-{case}");
        let set_id = current_chronicle_proposal_set_id(&run_id);
        let original = event_create_payload(
            &format!("event-current-deferred-guard-{case}"),
            "Sealed title",
            "scene-1",
            0,
        );
        let mut pairs = seed_current_chronicle_proposals(
            &db,
            &run_id,
            &set_id,
            std::slice::from_ref(&original),
        );
        let matches = if case == "plan-probable-deferred" {
            vec![json!({
                "status": "probable-duplicate",
                "candidates": ["event-existing"],
                "reasons": ["title-only"],
            })]
        } else {
            vec![json!({ "status": "none" })]
        };
        seal_run_as_current_chronicle_with_matches(&db, &run_id, &matches);
        if case == "title-changed-deferred" {
            let revised_operation = event_create_payload(
                &format!("event-current-deferred-guard-{case}"),
                "Human changed title",
                "scene-1",
                0,
            );
            append_current_chronicle_revision(&db, &run_id, &mut pairs[0], &revised_operation);
        }

        let exact_before = narrative_extraction::narrative_extraction_is_run_resumable_for_review(
            &db,
            IsRunResumableForReviewPayload {
                run_id: run_id.clone(),
                project_id: "project-1".to_string(),
                surface_path_id: "chronicle.extract".to_string(),
            },
        )
        .expect("exact current Chronicle resumability before rejected deferred Decision");
        assert!(exact_before.resumable, "{case} must begin review-resumable");

        let decision_json = if case == "terminal-already-satisfied" {
            json!({ "reason": "already-satisfied" })
        } else {
            json!({ "reason": "needs-more-context" })
        };
        let error = append_decision(&db, &run_id, &pairs[0], "deferred", Some(decision_json))
            .expect_err("current Chronicle deferred Decision must not bypass review authority");
        assert!(
            error
                .to_string()
                .contains("NEX_CHRONICLE_APPLY_REVIEW_INCOMPLETE"),
            "unexpected {case} deferred error: {error:#}"
        );

        let (status, current_revision_id, decision_count): (String, String, i64) = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT proposal.status, proposal.current_revision_id,
                            (SELECT COUNT(*) FROM narrative_proposal_decisions decision
                              WHERE decision.proposal_id = proposal.id)
                       FROM narrative_proposals proposal
                      WHERE proposal.id = ?1",
                    [&pairs[0].0],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )?)
            })
            .expect("read rejected deferred Decision state");
        assert_eq!(status, "unreviewed", "{case} status DML must roll back");
        assert_eq!(current_revision_id, pairs[0].1);
        assert_eq!(decision_count, 0, "{case} Decision DML must roll back");

        let exact_after = narrative_extraction::narrative_extraction_is_run_resumable_for_review(
            &db,
            IsRunResumableForReviewPayload {
                run_id: run_id.clone(),
                project_id: "project-1".to_string(),
                surface_path_id: "chronicle.extract".to_string(),
            },
        )
        .expect("exact current Chronicle resumability after rejected deferred Decision");
        assert!(
            exact_after.resumable,
            "{case} must remain exactly review-resumable after rejected Decision"
        );
    }
}

#[test]
fn current_chronicle_human_revision_cannot_approve_a_new_catalog_title_collision_bare() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    insert_current_chronicle_catalog_event(&db, "event-existing-rematch-human", "Existing Event");
    let run_id = "run-current-revision-rematch-human";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let original = event_create_payload(
        "event-revision-rematch-human",
        "Originally unmatched",
        "scene-1",
        0,
    );
    let pairs =
        seed_current_chronicle_proposals(&db, run_id, &set_id, std::slice::from_ref(&original));
    let catalog = json!({
        "kind": "chronicle.existing-events-catalog@1",
        "events": [current_chronicle_catalog_event(
            "event-existing-rematch-human",
            "Existing Event",
        )],
    });
    seal_run_as_current_chronicle_with_catalog_and_matches(
        &db,
        run_id,
        &catalog,
        &[json!({ "status": "none" })],
    );

    let revised_operation = event_create_payload(
        "event-revision-rematch-human",
        "EXISTING EVENT",
        "scene-1",
        0,
    );
    let error = narrative_extraction::narrative_extraction_revise_and_decide_as_human(
        &db,
        ReviseAndDecidePayload {
            run_id: run_id.to_string(),
            project_id: "project-1".to_string(),
            proposal_id: pairs[0].0.clone(),
            payload_json: current_chronicle_plan_proposal(&revised_operation),
            expected_current_revision_id: pairs[0].1.clone(),
            decision: "approved".to_string(),
            decision_json: None,
            created_by: Some("human-reviewer".to_string()),
            reconciliation_envelope: Some(current_chronicle_envelope(
                run_id,
                &format!("{run_id}-task"),
                &revised_operation,
            )),
            inherit_reconciliation_envelope: None,
        },
    )
    .expect_err("a revised title that collides with the sealed catalog requires typed review");
    assert!(
        error
            .to_string()
            .contains("NEX_CHRONICLE_APPLY_REVIEW_INCOMPLETE"),
        "unexpected rematch error: {error:#}"
    );

    let (status, current_revision_id, revision_count, decision_count): (String, String, i64, i64) =
        db.with_conn(|conn| {
            Ok((
                conn.query_row(
                    "SELECT status FROM narrative_proposals WHERE id = ?1",
                    [&pairs[0].0],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT current_revision_id FROM narrative_proposals WHERE id = ?1",
                    [&pairs[0].0],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_proposal_revisions WHERE proposal_id = ?1",
                    [&pairs[0].0],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_proposal_decisions WHERE proposal_id = ?1",
                    [&pairs[0].0],
                    |row| row.get(0),
                )?,
            ))
        })
        .expect("read rejected rematch lifecycle");
    assert_eq!(status, "unreviewed");
    assert_eq!(current_revision_id, pairs[0].1);
    assert_eq!(revision_count, 1);
    assert_eq!(decision_count, 0);
}

#[test]
fn current_chronicle_human_title_change_requires_review_across_contextual_sigma() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    insert_current_chronicle_catalog_event(&db, "event-existing-rematch-sigma", "ος");
    let run_id = "run-current-revision-rematch-sigma";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let original = event_create_payload(
        "event-revision-rematch-sigma",
        "Originally unmatched",
        "scene-1",
        0,
    );
    let pairs =
        seed_current_chronicle_proposals(&db, run_id, &set_id, std::slice::from_ref(&original));
    let catalog = json!({
        "kind": "chronicle.existing-events-catalog@1",
        "events": [current_chronicle_catalog_event(
            "event-existing-rematch-sigma",
            "ος",
        )],
    });
    seal_run_as_current_chronicle_with_catalog_and_matches(
        &db,
        run_id,
        &catalog,
        &[json!({ "status": "none" })],
    );
    let revised_operation =
        event_create_payload("event-revision-rematch-sigma", "ΟΣ", "scene-1", 0);

    let error = narrative_extraction::narrative_extraction_revise_and_decide_as_human(
        &db,
        ReviseAndDecidePayload {
            run_id: run_id.to_string(),
            project_id: "project-1".to_string(),
            proposal_id: pairs[0].0.clone(),
            payload_json: current_chronicle_plan_proposal(&revised_operation),
            expected_current_revision_id: pairs[0].1.clone(),
            decision: "approved".to_string(),
            decision_json: None,
            created_by: Some("human-reviewer".to_string()),
            reconciliation_envelope: Some(current_chronicle_envelope(
                run_id,
                &format!("{run_id}-task"),
                &revised_operation,
            )),
            inherit_reconciliation_envelope: None,
        },
    )
    .expect_err("a raw title edit must not depend on cross-runtime lowercase parity");
    assert!(
        error
            .to_string()
            .contains("NEX_CHRONICLE_APPLY_REVIEW_INCOMPLETE"),
        "unexpected contextual sigma rematch error: {error:#}"
    );

    let (current_revision_id, status, revision_count, decision_count): (String, String, i64, i64) =
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT proposal.current_revision_id, proposal.status,
                        (SELECT COUNT(*) FROM narrative_proposal_revisions revision
                          WHERE revision.proposal_id = proposal.id),
                        (SELECT COUNT(*) FROM narrative_proposal_decisions decision
                          WHERE decision.proposal_id = proposal.id)
                   FROM narrative_proposals proposal
                  WHERE proposal.id = ?1",
                [&pairs[0].0],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?)
        })
        .expect("read contextual sigma rollback");
    assert_eq!(current_revision_id, pairs[0].1);
    assert_eq!(status, "unreviewed");
    assert_eq!((revision_count, decision_count), (1, 0));
}

#[test]
fn current_chronicle_exact_title_revert_restores_the_sealed_plan_match() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run_id = "run-current-revision-exact-title-revert";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let original = event_create_payload(
        "event-current-revision-exact-title-revert",
        "Sealed planned title",
        "scene-1",
        0,
    );
    let mut pairs =
        seed_current_chronicle_proposals(&db, run_id, &set_id, std::slice::from_ref(&original));
    seal_run_as_current_chronicle_with_matches(&db, run_id, &[json!({ "status": "none" })]);

    let temporary_edit = event_create_payload(
        "event-current-revision-exact-title-revert",
        "Temporary human title",
        "scene-1",
        0,
    );
    append_current_chronicle_revision(&db, run_id, &mut pairs[0], &temporary_edit);
    append_current_chronicle_revision(&db, run_id, &mut pairs[0], &original);

    append_decision(&db, run_id, &pairs[0], "approved", None)
        .expect("an exact raw-title revert may reuse the sealed plan match");
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-current-revision-exact-title-revert",
            "ignored",
            &set_id,
            run_id,
            vec![(pairs[0].0.clone(), pairs[0].1.clone(), original)],
        ),
    );
    assert_eq!(applied["created"].as_array().map(Vec::len), Some(1));
}

#[test]
fn current_chronicle_prepare_rechecks_revised_title_after_decision_writer_bypass() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    insert_current_chronicle_catalog_event(&db, "event-existing-rematch-prepare", "Existing Event");
    let run_id = "run-current-revision-rematch-prepare";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let original = event_create_payload(
        "event-revision-rematch-prepare",
        "Originally unmatched",
        "scene-1",
        0,
    );
    let mut pairs =
        seed_current_chronicle_proposals(&db, run_id, &set_id, std::slice::from_ref(&original));
    let catalog = json!({
        "kind": "chronicle.existing-events-catalog@1",
        "events": [current_chronicle_catalog_event(
            "event-existing-rematch-prepare",
            "Existing Event",
        )],
    });
    seal_run_as_current_chronicle_with_catalog_and_matches(
        &db,
        run_id,
        &catalog,
        &[json!({ "status": "none" })],
    );
    let revised_operation = event_create_payload(
        "event-revision-rematch-prepare",
        "EXISTING EVENT",
        "scene-1",
        0,
    );
    append_current_chronicle_revision(&db, run_id, &mut pairs[0], &revised_operation);

    // Simulate an internal/backend caller that bypassed the public Decision
    // writer. Prepare must independently re-evaluate the current revision.
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO narrative_proposal_decisions
                (id, proposal_id, revision_id, decision, decision_json,
                 created_at, created_by)
             VALUES ('decision-rematch-prepare-bypass', ?1, ?2, 'approved', '{}',
                     '2026-08-26T00:00:02.000Z', 'backend-bypass')",
            rusqlite::params![pairs[0].0, pairs[0].1],
        )?;
        conn.execute(
            "UPDATE narrative_proposals SET status = 'approved' WHERE id = ?1",
            [&pairs[0].0],
        )?;
        Ok(())
    })
    .expect("seed bypassed approval");
    enable_manual_apply(&db);

    let error = narrative_extraction::narrative_extraction_prepare_commit(
        &db,
        build_prepare(
            "req-current-revision-rematch-prepare",
            "ignored",
            &set_id,
            run_id,
            vec![(pairs[0].0.clone(), pairs[0].1.clone(), revised_operation)],
        ),
    )
    .expect_err("Prepare must not trust a bypassed bare approval");
    assert!(
        error
            .to_string()
            .contains("NEX_CHRONICLE_APPLY_REVIEW_INCOMPLETE"),
        "unexpected Prepare rematch error: {error:#}"
    );
    let (commit_count, application_count, event_count): (i64, i64, i64) = db
        .with_conn(|conn| {
            Ok((
                conn.query_row("SELECT COUNT(*) FROM narrative_apply_commits", [], |row| {
                    row.get(0)
                })?,
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_proposal_applications",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row("SELECT COUNT(*) FROM events", [], |row| row.get(0))?,
            ))
        })
        .expect("read rejected Prepare state");
    assert_eq!((commit_count, application_count, event_count), (0, 0, 1));
}

#[test]
fn current_chronicle_apply_rechecks_revised_title_choice_after_prepare() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    insert_current_chronicle_catalog_event(&db, "event-existing-rematch-apply", "Existing Event");
    let run_id = "run-current-revision-rematch-apply";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let original = event_create_payload(
        "event-revision-rematch-apply",
        "Originally unmatched",
        "scene-1",
        0,
    );
    let mut pairs =
        seed_current_chronicle_proposals(&db, run_id, &set_id, std::slice::from_ref(&original));
    let catalog = json!({
        "kind": "chronicle.existing-events-catalog@1",
        "events": [current_chronicle_catalog_event(
            "event-existing-rematch-apply",
            "Existing Event",
        )],
    });
    seal_run_as_current_chronicle_with_catalog_and_matches(
        &db,
        run_id,
        &catalog,
        &[json!({ "status": "none" })],
    );
    let revised_operation = event_create_payload(
        "event-revision-rematch-apply",
        "EXISTING EVENT",
        "scene-1",
        0,
    );
    append_current_chronicle_revision(&db, run_id, &mut pairs[0], &revised_operation);
    append_decision(
        &db,
        run_id,
        &pairs[0],
        "approved",
        Some(json!({ "probableDuplicateChoice": "create-as-new" })),
    )
    .expect("typed rematch approval");
    enable_manual_apply(&db);
    let mut prepare = build_prepare(
        "req-current-revision-rematch-apply",
        "ignored",
        &set_id,
        run_id,
        vec![(pairs[0].0.clone(), pairs[0].1.clone(), revised_operation)],
    );
    prepare.expected_tail_ordinal = Some("a0".to_string());
    let prepared = narrative_extraction::narrative_extraction_prepare_commit(&db, prepare.clone())
        .expect("typed rematch Prepare");

    // Simulate a writer race/direct DB bypass after Prepare. Apply must derive
    // the current-revision match again before Event/Application DML.
    db.execute(
        "UPDATE narrative_proposal_decisions
            SET decision_json = '{}'
          WHERE proposal_id = ? AND revision_id = ?",
        &[
            Value::String(pairs[0].0.clone()),
            Value::String(pairs[0].1.clone()),
        ],
        "run",
    )
    .expect("strip typed duplicate choice after Prepare");
    let error = narrative_extraction::narrative_extraction_apply_commit(
        &db,
        ApplyCommitPayload {
            project_id: "project-1".to_string(),
            prepared_commit_id: prepared["preparedCommitId"]
                .as_str()
                .expect("prepared id")
                .to_string(),
            request_id: prepare.request_id,
            session_id: prepare.session_id,
            expected_version: prepared["version"].as_i64(),
        },
    )
    .expect_err("Apply must not trust the stale prepared duplicate choice");
    assert!(
        error
            .to_string()
            .contains("NEX_CHRONICLE_APPLY_REVIEW_INCOMPLETE"),
        "unexpected Apply rematch error: {error:#}"
    );
    let (commit_status, application_count, event_count): (String, i64, i64) = db
        .with_conn(|conn| {
            Ok((
                conn.query_row(
                    "SELECT status FROM narrative_apply_commits WHERE id = ?1",
                    [prepared["preparedCommitId"].as_str().expect("prepared id")],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_proposal_applications",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row("SELECT COUNT(*) FROM events", [], |row| row.get(0))?,
            ))
        })
        .expect("read rejected Apply state");
    assert_eq!(commit_status, "invalidated");
    assert_eq!((application_count, event_count), (0, 1));
}

#[test]
fn current_revision_rematch_revalidates_snapshot_attempt_artifact_and_catalog_seals() {
    for (corruption, expected_code) in [
        ("attempt", "NEX_CHRONICLE_RESUME_TOPOLOGY_INVALID"),
        (
            "artifact-digest",
            "NEX_CHRONICLE_RESUME_ARTIFACT_INCONSISTENT",
        ),
        ("catalog", "NEX_CHRONICLE_RESUME_CATALOG_MISMATCH"),
    ] {
        let db = migrated_db();
        insert_scene(&db, "scene-1", 0);
        let run_id = format!("run-current-revision-rematch-seal-{corruption}");
        let existing_event_id = format!("event-existing-rematch-seal-{corruption}");
        insert_current_chronicle_catalog_event(&db, &existing_event_id, "Existing Event");
        let set_id = current_chronicle_proposal_set_id(&run_id);
        let original = event_create_payload(
            &format!("event-revision-rematch-seal-{corruption}"),
            "Originally unmatched",
            "scene-1",
            0,
        );
        let mut pairs = seed_current_chronicle_proposals(
            &db,
            &run_id,
            &set_id,
            std::slice::from_ref(&original),
        );
        let catalog = json!({
            "kind": "chronicle.existing-events-catalog@1",
            "events": [current_chronicle_catalog_event(
                &existing_event_id,
                "Existing Event",
            )],
        });
        seal_run_as_current_chronicle_with_catalog_and_matches(
            &db,
            &run_id,
            &catalog,
            &[json!({ "status": "none" })],
        );
        let revised_operation = event_create_payload(
            &format!("event-revision-rematch-seal-{corruption}"),
            "EXISTING EVENT",
            "scene-1",
            0,
        );
        append_current_chronicle_revision(&db, &run_id, &mut pairs[0], &revised_operation);

        db.with_conn(|conn| {
            match corruption {
                "attempt" => {
                    conn.execute(
                        "UPDATE narrative_extraction_attempts
                            SET status = 'failed'
                          WHERE id = ?1",
                        [format!("{run_id}-snapshot-attempt")],
                    )?;
                }
                "artifact-digest" => {
                    conn.execute(
                        "UPDATE narrative_extraction_artifacts
                            SET payload_digest = ?1
                          WHERE run_id = ?2 AND artifact_kind = 'source.snapshot@1'",
                        rusqlite::params![format!("sha256:{}", "0".repeat(64)), run_id],
                    )?;
                }
                "catalog" => {
                    let payload_json: String = conn.query_row(
                        "SELECT payload_json
                           FROM narrative_extraction_artifacts
                          WHERE run_id = ?1 AND artifact_kind = 'source.snapshot@1'",
                        [&run_id],
                        |row| row.get(0),
                    )?;
                    let mut payload: Value = serde_json::from_str(&payload_json)?;
                    payload["existingEventsCatalog"]["events"][0]["title"] =
                        json!("Rehashed tampered title");
                    conn.execute(
                        "UPDATE narrative_extraction_artifacts
                            SET payload_json = ?1, payload_digest = ?2
                          WHERE run_id = ?3 AND artifact_kind = 'source.snapshot@1'",
                        rusqlite::params![
                            payload.to_string(),
                            grimodex_core::canonical_json_digest(&payload)?,
                            run_id,
                        ],
                    )?;
                }
                _ => unreachable!(),
            }
            Ok(())
        })
        .expect("corrupt sealed rematch authority");

        let error = append_decision(&db, &run_id, &pairs[0], "approved", None)
            .expect_err("rematch must reject a corrupt sealed Snapshot authority");
        assert!(
            error.to_string().contains(expected_code),
            "unexpected {corruption} seal error: {error:#}"
        );
        let (status, decision_count): (String, i64) = db
            .with_conn(|conn| {
                Ok((
                    conn.query_row(
                        "SELECT status FROM narrative_proposals WHERE id = ?1",
                        [&pairs[0].0],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT COUNT(*) FROM narrative_proposal_decisions WHERE proposal_id = ?1",
                        [&pairs[0].0],
                        |row| row.get(0),
                    )?,
                ))
            })
            .expect("read rejected sealed rematch state");
        assert_eq!(status, "unreviewed");
        assert_eq!(decision_count, 0);
    }
}

#[test]
fn current_chronicle_plan_attempt_authority_is_exact_before_decision_dml() {
    for corruption in ["orphan", "duplicate-current-number"] {
        let db = migrated_db();
        insert_scene(&db, "scene-1", 0);
        let run_id = format!("run-current-plan-attempt-{corruption}");
        let set_id = current_chronicle_proposal_set_id(&run_id);
        let payload = event_create_payload(
            &format!("event-plan-attempt-{corruption}"),
            "Plan attempt",
            "scene-1",
            0,
        );
        let pairs =
            seed_current_chronicle_proposals(&db, &run_id, &set_id, std::slice::from_ref(&payload));
        seal_run_as_current_chronicle(&db, &run_id);
        db.with_conn(|conn| {
            let task_id = format!("{run_id}-task");
            match corruption {
                "orphan" => {
                    conn.execute(
                        "DELETE FROM narrative_extraction_attempts WHERE id = ?1",
                        [format!("attempt-plan-{run_id}")],
                    )?;
                }
                "duplicate-current-number" => {
                    let output_json: String = conn.query_row(
                        "SELECT output_json FROM narrative_extraction_tasks WHERE id = ?1",
                        [&task_id],
                        |row| row.get(0),
                    )?;
                    conn.execute(
                        "INSERT INTO narrative_extraction_attempts
                            (id, task_id, attempt_number, status, started_at,
                             completed_at, output_json)
                         VALUES (?1, ?2, 1, 'failed',
                                 '2026-08-26T00:00:00.000Z',
                                 '2026-08-26T00:00:01.000Z', ?3)",
                        rusqlite::params![
                            format!("attempt-plan-duplicate-{run_id}"),
                            task_id,
                            output_json,
                        ],
                    )?;
                }
                _ => unreachable!(),
            }
            Ok(())
        })
        .expect("corrupt exact plan Attempt authority");

        let error = append_decision(&db, &run_id, &pairs[0], "rejected", None)
            .expect_err("orphan/stale current plan Attempt must reject before Decision DML");
        assert!(
            error
                .to_string()
                .contains("NEX_CHRONICLE_PLAN_PROPOSAL_SET_INCONSISTENT"),
            "unexpected {corruption} plan authority error: {error:#}"
        );
        let (status, decision_count): (String, i64) = db
            .with_conn(|conn| {
                Ok((
                    conn.query_row(
                        "SELECT status FROM narrative_proposals WHERE id = ?1",
                        [&pairs[0].0],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT COUNT(*) FROM narrative_proposal_decisions WHERE proposal_id = ?1",
                        [&pairs[0].0],
                        |row| row.get(0),
                    )?,
                ))
            })
            .expect("read rejected plan Attempt Decision state");
        assert_eq!(status, "unreviewed");
        assert_eq!(decision_count, 0);
    }
}

#[test]
fn current_chronicle_plan_match_rehash_cannot_bypass_manifest_binding() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run_id = "run-current-plan-match-tamper";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let payloads = [
        event_create_payload("event-plan-tamper-a", "Apply", "scene-1", 0),
        event_create_payload("event-plan-tamper-b", "Reject", "scene-1", 0),
    ];
    let mut pairs = seed_current_chronicle_proposals(&db, run_id, &set_id, &payloads);
    seal_run_as_current_chronicle(&db, run_id);
    decide_current_chronicle_proposal(&db, run_id, &mut pairs[0], &payloads[0], "approved");
    decide_proposal(&db, run_id, &pairs[1], "rejected");
    db.with_conn(|conn| {
        let artifact_json: String = conn.query_row(
            "SELECT payload_json
               FROM narrative_extraction_artifacts
              WHERE run_id = ?1 AND artifact_kind = 'chronicle.proposal-plan@1'",
            [run_id],
            |row| row.get(0),
        )?;
        let mut artifact: Value = serde_json::from_str(&artifact_json)?;
        artifact["planned"][0]["match"] = json!({
            "status": "probable-duplicate",
            "candidates": ["event-forged"],
            "reasons": ["rehash-tamper"],
        });
        conn.execute(
            "UPDATE narrative_extraction_artifacts
                SET payload_json = ?1, payload_digest = ?2
              WHERE run_id = ?3 AND artifact_kind = 'chronicle.proposal-plan@1'",
            rusqlite::params![
                artifact.to_string(),
                grimodex_core::canonical_json_digest(&artifact)?,
                run_id,
            ],
        )?;
        Ok(())
    })
    .expect("rewrite and rehash sealed plan match metadata");
    enable_manual_apply(&db);

    let error = narrative_extraction::narrative_extraction_prepare_commit(
        &db,
        build_prepare(
            "req-plan-match-tamper",
            "ignored",
            &set_id,
            run_id,
            vec![(pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone())],
        ),
    )
    .expect_err("rehashing a rewritten match must not bypass the ProposalSet manifest");
    assert!(
        error
            .to_string()
            .contains("NEX_CHRONICLE_PLAN_PROPOSAL_SET_INCONSISTENT"),
        "unexpected plan match tamper error: {error:#}"
    );
    let commit_count: i64 = db
        .with_conn(|conn| {
            Ok(
                conn.query_row("SELECT COUNT(*) FROM narrative_apply_commits", [], |row| {
                    row.get(0)
                })?,
            )
        })
        .expect("count plan-tamper commits");
    assert_eq!(commit_count, 0);
}

#[test]
fn current_chronicle_native_compiler_rejects_renderer_field_tampering() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run_id = "run-current-compiler-tamper";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let payload = event_create_payload("event-compiler-sealed", "Sealed", "scene-1", 0);
    let mut pairs =
        seed_current_chronicle_proposals(&db, run_id, &set_id, std::slice::from_ref(&payload));
    seal_run_as_current_chronicle(&db, run_id);
    decide_current_chronicle_proposal(&db, run_id, &mut pairs[0], &payload, "approved");
    enable_manual_apply(&db);

    let mut event_id = payload.clone();
    event_id["eventId"] = json!("event-renderer-forged");
    let mut title = payload.clone();
    title["title"] = json!("Renderer forged title");
    let mut reveal = payload.clone();
    reveal["revealSceneId"] = json!("scene-forged");
    let mut reveal_omitted = payload.clone();
    reveal_omitted
        .as_object_mut()
        .expect("payload object")
        .remove("revealSceneId");
    let mut evidence_version = payload.clone();
    evidence_version["evidenceSceneLinks"][0]["expectedSceneVersion"] = json!(99);
    let mut anchors = payload.clone();
    anchors["evidenceSceneLinks"][0]["evidenceAnchorIds"] = json!(["anchor:forged"]);
    let mut link_kind = payload.clone();
    link_kind["evidenceSceneLinks"][0]["kind"] = json!("draw");
    let mut frame = payload.clone();
    frame["evidenceSceneLinks"][0]["narrativeFrame"] = json!("flashback");
    let mut fixed_detail = payload.clone();
    fixed_detail["detail"] = json!("renderer-forged-detail");
    let mut semantic_type = payload.clone();
    semantic_type["semanticType"] = json!("state");

    for (case, tampered, expected_code) in [
        ("event-id", event_id, "NEX_PROPOSAL_PAYLOAD_MISMATCH"),
        ("title", title, "NEX_PROPOSAL_PAYLOAD_MISMATCH"),
        // 取り込みは開示シーンを入れない：非 null の書き換えは、組み立て直しの照合より前の
        // 共通の検査（SECRET_FORBIDDEN）が拒む。キーの欠落（null との差）は、照合が拒む。
        (
            "reveal-scene",
            reveal,
            "NEX_CHRONICLE_APPLY_SECRET_FORBIDDEN",
        ),
        (
            "reveal-omitted",
            reveal_omitted,
            "NEX_PROPOSAL_PAYLOAD_MISMATCH",
        ),
        (
            "evidence-version",
            evidence_version,
            "NEX_SCENE_VERSION_MISMATCH",
        ),
        ("evidence-anchors", anchors, "NEX_PROPOSAL_PAYLOAD_MISMATCH"),
        ("link-kind", link_kind, "NEX_PROPOSAL_PAYLOAD_MISMATCH"),
        ("narrative-frame", frame, "NEX_PROPOSAL_PAYLOAD_MISMATCH"),
        (
            "fixed-detail",
            fixed_detail,
            "NEX_PROPOSAL_PAYLOAD_MISMATCH",
        ),
        (
            "semantic-type",
            semantic_type,
            "NEX_PROPOSAL_PAYLOAD_MISMATCH",
        ),
    ] {
        let error = narrative_extraction::narrative_extraction_prepare_commit(
            &db,
            build_prepare(
                &format!("req-current-compiler-tamper-{case}"),
                "ignored",
                &set_id,
                run_id,
                vec![(pairs[0].0.clone(), pairs[0].1.clone(), tampered)],
            ),
        )
        .expect_err("renderer-compiled fields must be derived from Native authority");
        assert!(
            error.to_string().contains(expected_code),
            "unexpected {case} compiler error: {error:#}"
        );
    }

    let commit_count: i64 = db
        .with_conn(|conn| {
            Ok(
                conn.query_row("SELECT COUNT(*) FROM narrative_apply_commits", [], |row| {
                    row.get(0)
                })?,
            )
        })
        .expect("count compiler-tamper commits");
    assert_eq!(commit_count, 0);
}

#[test]
fn current_chronicle_shared_snapshot_authority_rejects_later_proposal_tampering() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run_id = "run-current-shared-snapshot-compiler-tamper";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let payloads = [
        event_create_payload("event-shared-snapshot-a", "Sealed A", "scene-1", 0),
        event_create_payload("event-shared-snapshot-b", "Sealed B", "scene-1", 0),
    ];
    let mut pairs = seed_current_chronicle_proposals(&db, run_id, &set_id, &payloads);
    seal_run_as_current_chronicle(&db, run_id);
    for (proposal, payload) in pairs.iter_mut().zip(payloads.iter()) {
        decide_current_chronicle_proposal(&db, run_id, proposal, payload, "approved");
    }
    enable_manual_apply(&db);

    let mut tampered_second = payloads[1].clone();
    tampered_second["detail"] = json!("renderer-forged-detail");
    let error = narrative_extraction::narrative_extraction_prepare_commit(
        &db,
        build_prepare(
            "req-current-shared-snapshot-compiler-tamper",
            "ignored",
            &set_id,
            run_id,
            vec![
                (pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone()),
                (pairs[1].0.clone(), pairs[1].1.clone(), tampered_second),
            ],
        ),
    )
    .expect_err("the shared Snapshot map must not weaken later Proposal compilation");
    assert!(
        error.to_string().contains("NEX_PROPOSAL_PAYLOAD_MISMATCH"),
        "unexpected shared Snapshot compiler error: {error:#}"
    );

    let (commit_count, application_count, event_count): (i64, i64, i64) = db
        .with_conn(|conn| {
            Ok((
                conn.query_row("SELECT COUNT(*) FROM narrative_apply_commits", [], |row| {
                    row.get(0)
                })?,
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_proposal_applications",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row("SELECT COUNT(*) FROM events", [], |row| row.get(0))?,
            ))
        })
        .expect("read multi-Proposal compiler rejection state");
    assert_eq!((commit_count, application_count, event_count), (0, 0, 0));
}

#[test]
fn current_chronicle_snapshot_origin_rehash_is_rejected_by_terminal_output_cas() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run_id = "run-current-snapshot-origin-tamper";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let operation = event_create_payload("event-snapshot-sealed", "Sealed", "scene-1", 0);
    let mut pairs =
        seed_current_chronicle_proposals(&db, run_id, &set_id, std::slice::from_ref(&operation));
    seal_run_as_current_chronicle(&db, run_id);
    decide_current_chronicle_proposal(&db, run_id, &mut pairs[0], &operation, "approved");
    db.with_conn(|conn| {
        let artifact_json: String = conn.query_row(
            "SELECT payload_json
               FROM narrative_extraction_artifacts
              WHERE run_id = ?1 AND artifact_kind = 'source.snapshot@1'",
            [run_id],
            |row| row.get(0),
        )?;
        let mut artifact: Value = serde_json::from_str(&artifact_json)?;
        artifact["snapshot"]["documents"][0]["origin"]["sourceVersion"] = json!(7);

        let document = artifact["snapshot"]["documents"][0].clone();
        let document_artifact_digest = grimodex_core::canonical_json_digest(&json!({
            "schemaVersion": 1,
            "normalizerVersion": "gdx-canonical-text/1",
            "sourceKey": document["sourceKey"],
            "parentSourceKey": null,
            "semanticDigest": document["documentDigest"],
            "contentDigest": document["contentDigest"],
            "projection": document["canonical"]["projection"],
            "origin": document["origin"],
        }))?;
        artifact["snapshot"]["documents"][0]["artifactDigest"] = json!(document_artifact_digest);
        let snapshot_digest = artifact["snapshot"]["digest"].clone();
        let omissions = artifact["snapshot"]["omissions"].clone();
        artifact["snapshot"]["artifactDigest"] =
            json!(grimodex_core::canonical_json_digest(&json!({
                "schemaVersion": 1,
                "normalizerVersion": "gdx-canonical-text/1",
                "semanticDigest": snapshot_digest,
                "originProjectId": "project-1",
                "documents": [{
                    "sourceKey": artifact["snapshot"]["documents"][0]["sourceKey"],
                    "artifactDigest": document_artifact_digest,
                }],
                "omissions": omissions,
            }))?);
        artifact["sourceViews"][0]["digest"] =
            json!(grimodex_core::canonical_json_digest(&json!({
                "schemaVersion": 1,
                "ref": artifact["sourceViews"][0]["ref"],
                "documentRef": artifact["sourceViews"][0]["documentRef"],
                "documentArtifactDigest": document_artifact_digest,
                "documentRange": artifact["sourceViews"][0]["documentRange"],
                "text": artifact["sourceViews"][0]["text"],
            }))?);
        conn.execute(
            "UPDATE narrative_extraction_artifacts
                SET payload_json = ?1, payload_digest = ?2
              WHERE run_id = ?3 AND artifact_kind = 'source.snapshot@1'",
            rusqlite::params![
                artifact.to_string(),
                grimodex_core::canonical_json_digest(&artifact)?,
                run_id,
            ],
        )?;
        Ok(())
    })
    .expect("rewrite every inner Snapshot origin seal and outer artifact digest");
    enable_manual_apply(&db);

    let error = narrative_extraction::narrative_extraction_prepare_commit(
        &db,
        build_prepare(
            "req-snapshot-origin-tamper",
            "ignored",
            &set_id,
            run_id,
            vec![(pairs[0].0.clone(), pairs[0].1.clone(), operation)],
        ),
    )
    .expect_err("terminal Snapshot output must seal the full corpus payload bytes");
    assert!(
        error
            .to_string()
            .contains("NEX_CHRONICLE_RESUME_SNAPSHOT_MISMATCH")
            && error.to_string().contains("corpusPayloadDigest"),
        "unexpected Snapshot origin tamper error: {error:#}"
    );
    let commit_count: i64 = db
        .with_conn(|conn| {
            Ok(
                conn.query_row("SELECT COUNT(*) FROM narrative_apply_commits", [], |row| {
                    row.get(0)
                })?,
            )
        })
        .expect("count Snapshot-origin tamper commits");
    assert_eq!(commit_count, 0);
}

#[test]
fn current_chronicle_apply_invalidates_on_ambiguous_snapshot_owner() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run_id = "run-current-snapshot-owner-apply";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let operation = event_create_payload("event-snapshot-owner", "Owner", "scene-1", 0);
    let mut pairs =
        seed_current_chronicle_proposals(&db, run_id, &set_id, std::slice::from_ref(&operation));
    seal_run_as_current_chronicle(&db, run_id);
    decide_current_chronicle_proposal(&db, run_id, &mut pairs[0], &operation, "approved");
    enable_manual_apply(&db);
    let prepare = build_prepare(
        "req-snapshot-owner-apply",
        "ignored",
        &set_id,
        run_id,
        vec![(pairs[0].0.clone(), pairs[0].1.clone(), operation)],
    );
    let prepared = narrative_extraction::narrative_extraction_prepare_commit(&db, prepare.clone())
        .expect("prepare before Snapshot owner corruption");
    db.with_conn(|conn| {
        let output_json: String = conn.query_row(
            "SELECT output_json
               FROM narrative_extraction_tasks
              WHERE run_id = ?1 AND task_kind = 'source.snapshot@1'",
            [run_id],
            |row| row.get(0),
        )?;
        conn.execute(
            "INSERT INTO narrative_extraction_tasks
                (id, run_id, task_kind, status, input_json, output_json,
                 priority, attempt_count, created_at, started_at, completed_at, version)
             VALUES (?1, ?2, 'source.snapshot@1', 'completed', '{}', ?3,
                     100, 1, '2026-08-26T00:00:02.000Z',
                     '2026-08-26T00:00:02.000Z', '2026-08-26T00:00:03.000Z', 0)",
            rusqlite::params![
                format!("{run_id}-snapshot-task-duplicate"),
                run_id,
                output_json
            ],
        )?;
        conn.execute(
            "INSERT INTO narrative_extraction_attempts
                (id, task_id, attempt_number, status, started_at, completed_at, output_json)
             VALUES (?1, ?2, 1, 'completed', '2026-08-26T00:00:02.000Z',
                     '2026-08-26T00:00:03.000Z', ?3)",
            rusqlite::params![
                format!("{run_id}-snapshot-attempt-duplicate"),
                format!("{run_id}-snapshot-task-duplicate"),
                output_json,
            ],
        )?;
        Ok(())
    })
    .expect("insert a second completed Snapshot owner after Prepare");

    let error = narrative_extraction::narrative_extraction_apply_commit(
        &db,
        ApplyCommitPayload {
            project_id: "project-1".to_string(),
            prepared_commit_id: prepared["preparedCommitId"].as_str().unwrap().to_string(),
            request_id: prepare.request_id,
            session_id: prepare.session_id,
            expected_version: prepared["version"].as_i64(),
        },
    )
    .expect_err("ambiguous Snapshot authority must invalidate the prepared Apply");
    assert!(
        error
            .to_string()
            .contains("NEX_CHRONICLE_RESUME_TOPOLOGY_INVALID"),
        "unexpected Snapshot topology error: {error:#}"
    );
    let (event_count, application_count, commit_status): (i64, i64, String) = db
        .with_conn(|conn| {
            Ok((
                conn.query_row("SELECT COUNT(*) FROM events", [], |row| row.get(0))?,
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_proposal_applications",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT status FROM narrative_apply_commits WHERE id = ?1",
                    [&prepared["preparedCommitId"].as_str().unwrap()],
                    |row| row.get(0),
                )?,
            ))
        })
        .expect("read invalidated Snapshot-owner Apply state");
    assert_eq!((event_count, application_count), (0, 0));
    assert_eq!(commit_status, "invalidated");
}

#[test]
fn current_chronicle_prepare_rejects_duplicate_snapshot_attempt_number() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run_id = "run-current-snapshot-attempt-duplicate";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let operation = event_create_payload("event-snapshot-attempt", "Attempt", "scene-1", 0);
    let mut pairs =
        seed_current_chronicle_proposals(&db, run_id, &set_id, std::slice::from_ref(&operation));
    seal_run_as_current_chronicle(&db, run_id);
    decide_current_chronicle_proposal(&db, run_id, &mut pairs[0], &operation, "approved");
    db.with_conn(|conn| {
        let task_id = format!("{run_id}-snapshot-task");
        let output_json: String = conn.query_row(
            "SELECT output_json FROM narrative_extraction_tasks WHERE id = ?1",
            [&task_id],
            |row| row.get(0),
        )?;
        conn.execute(
            "INSERT INTO narrative_extraction_attempts
                (id, task_id, attempt_number, status, started_at, completed_at, output_json)
             VALUES (?1, ?2, 1, 'failed', '2026-08-26T00:00:02.000Z',
                     '2026-08-26T00:00:03.000Z', ?3)",
            rusqlite::params![
                format!("{run_id}-snapshot-attempt-stale"),
                task_id,
                output_json,
            ],
        )?;
        Ok(())
    })
    .expect("insert a stale duplicate Snapshot Attempt number");
    enable_manual_apply(&db);

    let error = narrative_extraction::narrative_extraction_prepare_commit(
        &db,
        build_prepare(
            "req-snapshot-attempt-duplicate",
            "ignored",
            &set_id,
            run_id,
            vec![(pairs[0].0.clone(), pairs[0].1.clone(), operation)],
        ),
    )
    .expect_err("duplicate current Snapshot Attempt number must reject Prepare");
    assert!(
        error
            .to_string()
            .contains("NEX_CHRONICLE_RESUME_TOPOLOGY_INVALID"),
        "unexpected Snapshot Attempt ambiguity error: {error:#}"
    );
    let commit_count: i64 = db
        .with_conn(|conn| {
            Ok(
                conn.query_row("SELECT COUNT(*) FROM narrative_apply_commits", [], |row| {
                    row.get(0)
                })?,
            )
        })
        .expect("count Snapshot-attempt ambiguity commits");
    assert_eq!(commit_count, 0);
}

#[test]
fn current_chronicle_replays_apply_and_allows_review_of_unapplied_sibling() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let mut payloads = [
        event_create_payload("event-atomic-reviewed", "Approved", "scene-1", 0),
        event_create_payload("event-atomic-rejected", "Rejected", "scene-1", 0),
    ];
    // The reviewed Proposal owns anchor order. Its Envelope intentionally
    // stores these two anchors in reverse row order, and both anchors resolve
    // to the same document. Native compilation must still reproduce this
    // exact renderer operation rather than inheriting Envelope row order.
    payloads[0]["evidenceSceneLinks"][0]["evidenceAnchorIds"] = json!(["anchor:two", "anchor:one"]);
    let run_id = "run-current-approved-rejected";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let mut pairs = seed_current_chronicle_proposals(&db, run_id, &set_id, &payloads);
    seal_run_as_current_chronicle(&db, run_id);
    decide_current_chronicle_proposal(&db, run_id, &mut pairs[0], &payloads[0], "approved");
    decide_proposal(&db, run_id, &pairs[1], "rejected");
    enable_manual_apply(&db);
    insert_current_chronicle_catalog_event(&db, "event-unrelated-addition", "Unrelated");
    let mut prepare = build_prepare(
        "req-current-approved-rejected",
        "ignored",
        &set_id,
        run_id,
        vec![(pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone())],
    );
    prepare.expected_tail_ordinal = Some("a0".to_string());

    let prepared = narrative_extraction::narrative_extraction_prepare_commit(&db, prepare.clone())
        .expect("prepare exact approved roster");
    let prepared_commit_id = prepared["preparedCommitId"].as_str().unwrap().to_string();
    let apply_payload = ApplyCommitPayload {
        project_id: "project-1".to_string(),
        prepared_commit_id: prepared_commit_id.clone(),
        request_id: prepare.request_id.clone(),
        session_id: prepare.session_id.clone(),
        expected_version: prepared["version"].as_i64(),
    };
    let mut first =
        narrative_extraction::narrative_extraction_apply_commit(&db, apply_payload.clone())
            .expect("apply exact approved roster");
    assert_eq!(first["status"], "applied");

    let replay_prepare =
        narrative_extraction::narrative_extraction_prepare_commit(&db, prepare.clone())
            .expect("same request Prepare must replay after its own catalog mutation");
    assert_eq!(replay_prepare["preparedCommitId"], prepared_commit_id);
    assert_eq!(replay_prepare["idempotentReplay"], true);
    let replay_apply = narrative_extraction::narrative_extraction_apply_commit(&db, apply_payload)
        .expect("same prepared Apply must replay after its own catalog mutation");
    first["idempotentReplay"] = json!(true);
    assert_eq!(replay_apply, first);

    decide_proposal(&db, run_id, &pairs[1], "approved");
    decide_proposal(&db, run_id, &pairs[1], "held");
    let prior_revision = pairs[1].1.clone();
    payloads[1]["note"] = json!("Edited after sibling Apply");
    append_current_chronicle_revision(&db, run_id, &mut pairs[1], &payloads[1]);
    assert_ne!(pairs[1].1, prior_revision);
    decide_proposal(&db, run_id, &pairs[1], "approved");

    for decision in ["approved", "held", "deferred"] {
        let error = append_decision(&db, run_id, &pairs[0], decision, None)
            .expect_err("the applied Proposal must remain locked");
        assert!(
            error.to_string().contains("NEX_PROPOSAL_ALREADY_APPLIED"),
            "{error:#}"
        );
    }
    let revision_error = narrative_extraction::narrative_extraction_append_revision(
        &db,
        AppendRevisionPayload {
            run_id: run_id.to_string(),
            project_id: "project-1".to_string(),
            proposal_id: pairs[0].0.clone(),
            payload_json: current_chronicle_plan_proposal(&payloads[0]),
            reconciliation_envelope: None,
            inherit_reconciliation_envelope: None,
            expected_current_revision_id: pairs[0].1.clone(),
            created_by: Some("test".to_string()),
        },
    )
    .expect_err("the applied Proposal must remain immutable");
    assert!(
        revision_error
            .to_string()
            .contains("NEX_PROPOSAL_ALREADY_APPLIED"),
        "{revision_error:#}"
    );

    let (event_count, application_count): (i64, i64) = db
        .with_conn(|conn| {
            Ok((
                conn.query_row("SELECT COUNT(*) FROM events", [], |row| row.get(0))?,
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_proposal_applications",
                    [],
                    |row| row.get(0),
                )?,
            ))
        })
        .expect("read atomic Apply state");
    assert_eq!((event_count, application_count), (2, 1));
}

#[test]
fn current_chronicle_applies_siblings_in_distinct_commits() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let payloads = [
        event_create_payload("event-apply-cas-a", "Approved", "scene-1", 0),
        event_create_payload("event-apply-cas-b", "Rejected", "scene-1", 0),
    ];
    let run_id = "run-current-apply-coverage-cas";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let mut pairs = seed_current_chronicle_proposals(&db, run_id, &set_id, &payloads);
    seal_run_as_current_chronicle(&db, run_id);
    decide_current_chronicle_proposal(&db, run_id, &mut pairs[0], &payloads[0], "approved");
    decide_proposal(&db, run_id, &pairs[1], "rejected");
    enable_manual_apply(&db);
    let prepare = |request_id: &str, index: usize, pairs: &[(String, String)]| {
        build_prepare(
            request_id,
            "ignored",
            &set_id,
            run_id,
            vec![(
                pairs[index].0.clone(),
                pairs[index].1.clone(),
                payloads[index].clone(),
            )],
        )
    };
    let first_plan = prepare("req-current-first", 0, &pairs);
    let prepared = narrative_extraction::narrative_extraction_prepare_commit(&db, first_plan.clone())
        .expect("prepare before sibling approval");
    decide_current_chronicle_proposal(&db, run_id, &mut pairs[1], &payloads[1], "approved");
    let first = narrative_extraction::narrative_extraction_apply_commit(
        &db,
        ApplyCommitPayload {
            project_id: "project-1".to_string(),
            prepared_commit_id: prepared["preparedCommitId"].as_str().unwrap().to_string(),
            request_id: first_plan.request_id,
            session_id: first_plan.session_id,
            expected_version: prepared["version"].as_i64(),
        },
    )
    .expect("a sibling's approval after Prepare must not invalidate the selected Proposal");

    let tail: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT ordinal FROM events WHERE id = 'event-apply-cas-a'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("read the live append position");
    let mut repeat_plan = prepare("req-current-repeat-target", 0, &pairs);
    repeat_plan.expected_tail_ordinal = Some(tail.clone());
    let repeat = narrative_extraction::narrative_extraction_prepare_commit(&db, repeat_plan)
        .expect_err("a fresh request cannot apply the same Proposal again");
    assert!(
        repeat.to_string().contains("NEX_PROPOSAL_ALREADY_APPLIED"),
        "{repeat:#}"
    );

    let mut second_plan = prepare("req-current-second", 1, &pairs);
    second_plan.expected_tail_ordinal = Some(tail);
    let second = prepare_and_apply(&db, second_plan);
    assert_eq!(first["status"], "applied");
    assert_eq!(second["status"], "applied");
    assert_ne!(first["commitId"], second["commitId"]);
    db.with_conn(|conn| {
        for (pair, receipt) in pairs.iter().zip([&first, &second]) {
            let application: (String, String) = conn.query_row(
                "SELECT revision_id, commit_id FROM narrative_proposal_applications WHERE proposal_id = ?1",
                [&pair.0],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(application.0, pair.1);
            assert_eq!(application.1.as_str(), receipt["commitId"].as_str().unwrap());
        }
        Ok(())
    })
    .expect("both Applications record the selected revisions and their distinct Commits");

    let live_event_ids = || {
        db.with_conn(|conn| {
            let events = conn
                .prepare("SELECT id FROM events ORDER BY ordinal")?
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(events)
        })
        .expect("read live Events")
    };
    for (side, commit, remaining) in [
        ("b", &second, "event-apply-cas-a"),
        ("a", &first, "event-apply-cas-b"),
    ] {
        let undo = UndoCommitPayload {
            project_id: "project-1".to_string(),
            session_id: "sess-commit".to_string(),
            commit_id: Some(commit["commitId"].as_str().unwrap().to_string()),
            request_id: Some(format!("undo-current-sibling-{side}")),
            surface: None,
        };
        let undone = narrative_extraction::narrative_extraction_undo_commit(&db, undo.clone())
            .expect("undo one commit while its sibling remains live");
        assert_eq!(undone["status"], "undone");
        assert_eq!(live_event_ids(), [remaining]);
        let redone = narrative_extraction::narrative_extraction_redo_commit(
            &db,
            UndoCommitPayload {
                request_id: Some(format!("redo-current-sibling-{side}")),
                ..undo
            },
        )
        .expect("redo one commit while its sibling remains live");
        assert_eq!(redone["status"], "redone");
        assert_eq!(live_event_ids(), ["event-apply-cas-a", "event-apply-cas-b"]);
    }
}

#[test]
fn current_chronicle_rejects_same_title_sibling_after_first_apply() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run_id = "run-current-sibling-duplicate";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let payloads = [
        event_create_payload("event-duplicate-a", "Café", "scene-1", 0),
        event_create_payload("event-duplicate-b", "CAFE\u{301}", "scene-1", 0),
    ];
    let mut pairs = seed_current_chronicle_proposals(&db, run_id, &set_id, &payloads);
    seal_run_as_current_chronicle(&db, run_id);
    for (pair, payload) in pairs.iter_mut().zip(&payloads) {
        decide_current_chronicle_proposal(&db, run_id, pair, payload, "approved");
    }
    let plan = |index: usize, request: &str| {
        let (proposal, revision) = &pairs[index];
        build_prepare(
            request,
            "ignored",
            &set_id,
            run_id,
            vec![(proposal.clone(), revision.clone(), payloads[index].clone())],
        )
    };
    prepare_and_apply(&db, plan(0, "req-duplicate-a"));
    let mut second = plan(1, "req-duplicate-b");
    second.expected_tail_ordinal = Some("a0".to_string());
    let error = narrative_extraction::narrative_extraction_prepare_commit(&db, second)
        .expect_err("A's title now requires a duplicate choice for B");
    assert!(error
        .to_string()
        .starts_with("NEX_CHRONICLE_APPLY_DUPLICATE_REVIEW_REQUIRED:"));
}

#[test]
fn current_chronicle_rejects_proposals_sharing_one_event_id() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run_id = "run-current-shared-event-id";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let payloads = [
        event_create_payload("event-shared", "Departure", "scene-1", 0),
        event_create_payload("event-shared", "Arrival", "scene-1", 0),
    ];
    let mut pairs = seed_current_chronicle_proposals(&db, run_id, &set_id, &payloads);
    seal_run_as_current_chronicle(&db, run_id);
    decide_current_chronicle_proposal(&db, run_id, &mut pairs[0], &payloads[0], "approved");
    enable_manual_apply(&db);

    let plan = build_prepare(
        "req-shared-event-id",
        "ignored",
        &set_id,
        run_id,
        vec![(pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone())],
    );
    let error = narrative_extraction::narrative_extraction_prepare_commit(&db, plan)
        .expect_err("one eventId must not name two Proposals");
    assert!(
        error
            .to_string()
            .contains("shares its eventId"),
        "unexpected rejection: {error:#}"
    );
}

#[test]
fn current_chronicle_does_not_count_missing_event_ids_as_shared() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run_id = "run-current-missing-event-id";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let payloads = [
        event_create_payload("event-kept", "Departure", "scene-1", 0),
        event_create_payload("event-second", "Arrival", "scene-1", 0),
        event_create_payload("event-third", "Return", "scene-1", 0),
    ];
    let mut pairs = seed_current_chronicle_proposals(&db, run_id, &set_id, &payloads);
    seal_run_as_current_chronicle(&db, run_id);
    decide_current_chronicle_proposal(&db, run_id, &mut pairs[0], &payloads[0], "approved");
    // The sealed plan requires eventId. Older writers could remove it from a
    // later revision, and two such siblings must not block the selected one.
    for (pair, payload) in pairs.iter().zip(&payloads).skip(1) {
        let mut stripped = current_chronicle_plan_proposal(payload);
        stripped.as_object_mut().unwrap().remove("eventId");
        seed_historical_chronicle_revision(&db, pair, &stripped);
    }
    enable_manual_apply(&db);

    let plan = build_prepare(
        "req-missing-event-id",
        "ignored",
        &set_id,
        run_id,
        vec![(pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone())],
    );
    narrative_extraction::narrative_extraction_prepare_commit(&db, plan)
        .expect("siblings without eventId do not share one");
}

fn apply_prepared_payload(plan: &PrepareCommitPayload, prepared: &Value) -> ApplyCommitPayload {
    ApplyCommitPayload {
        project_id: plan.project_id.clone(),
        prepared_commit_id: prepared["preparedCommitId"].as_str().unwrap().to_string(),
        request_id: plan.request_id.clone(),
        session_id: plan.session_id.clone(),
        expected_version: prepared["version"].as_i64(),
    }
}

#[test]
fn current_chronicle_applies_a_proposal_when_only_its_siblings_share_an_event_id() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run_id = "run-current-sibling-twins";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let payloads = [
        event_create_payload("event-alone", "Departure", "scene-1", 0),
        event_create_payload("event-twin", "Arrival", "scene-1", 0),
        event_create_payload("event-twin", "Return", "scene-1", 0),
    ];
    let mut pairs = seed_current_chronicle_proposals(&db, run_id, &set_id, &payloads);
    seal_run_as_current_chronicle(&db, run_id);
    decide_current_chronicle_proposal(&db, run_id, &mut pairs[0], &payloads[0], "approved");
    enable_manual_apply(&db);

    let plan = build_prepare(
        "req-sibling-twins",
        "ignored",
        &set_id,
        run_id,
        vec![(pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone())],
    );
    let prepared = narrative_extraction::narrative_extraction_prepare_commit(&db, plan.clone())
        .expect("a collision between other Proposals must not stop this one");
    let applied = narrative_extraction::narrative_extraction_apply_commit(
        &db,
        apply_prepared_payload(&plan, &prepared),
    )
    .expect("Apply must also ignore the collision between other Proposals");
    assert_eq!(applied["status"], "applied");
}

#[test]
fn current_chronicle_redo_rejects_a_title_conflict_at_a_free_order_key_and_can_retry() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run_id = "run-current-redo-title-only";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let payloads = [event_create_payload(
        "event-redo-title",
        "Departure",
        "scene-1",
        0,
    )];
    let mut pairs = seed_current_chronicle_proposals(&db, run_id, &set_id, &payloads);
    seal_run_as_current_chronicle(&db, run_id);
    decide_current_chronicle_proposal(&db, run_id, &mut pairs[0], &payloads[0], "approved");
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-redo-title-only",
            "ignored",
            &set_id,
            run_id,
            vec![(pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone())],
        ),
    );
    let undo = UndoCommitPayload {
        project_id: "project-1".to_string(),
        session_id: "sess-current-redo-title-only".to_string(),
        surface: None,
        commit_id: Some(applied["commitId"].as_str().expect("commit id").to_string()),
        request_id: Some("undo-current-redo-title-only".to_string()),
    };
    narrative_extraction::narrative_extraction_undo_commit(&db, undo.clone()).expect("undo");
    db.execute(
        "INSERT INTO events (id, project_id, title, ordinal, version)
         VALUES ('event-same-title', 'project-1', 'departure', 'Zz', 0)",
        &[],
        "run",
    )
    .expect("add a same-title Event at another order key");
    let redo = UndoCommitPayload {
        request_id: Some("redo-current-redo-title-only".to_string()),
        ..undo
    };

    let error = narrative_extraction::narrative_extraction_redo_commit(&db, redo.clone())
        .expect_err("the title alone must block Redo");
    assert!(error
        .to_string()
        .starts_with("NEX_CHRONICLE_REDO_DUPLICATE_EVENT:"));

    db.execute(
        "DELETE FROM events WHERE id = 'event-same-title'",
        &[],
        "run",
    )
    .expect("remove the same-title Event");
    narrative_extraction::narrative_extraction_redo_commit(&db, redo)
        .expect("the rejected request left no receipt and can run again");
    let restored: (String, String) = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT title, ordinal FROM events WHERE id = 'event-redo-title'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("read the restored Event");
    assert_eq!(restored.0, "Departure");
    assert_ne!(restored.1, "Zz");
}

fn seed_historical_chronicle_revision(db: &Database, pair: &(String, String), payload: &Value) {
    let revision = format!("{}-historical-revision", pair.0);
    db.with_conn(|conn| {
        let inserted = conn.execute(
            "INSERT INTO narrative_proposal_revisions
                 (id, proposal_id, revision_number, payload_json, origin_kind,
                  reconciliation_envelope_json, reconciliation_envelope_digest,
                  created_at, created_by)
             SELECT ?1, proposal_id, 2, ?2, origin_kind,
                    reconciliation_envelope_json, reconciliation_envelope_digest,
                    created_at, created_by
               FROM narrative_proposal_revisions WHERE id = ?3 AND proposal_id = ?4",
            rusqlite::params![revision, payload.to_string(), pair.1, pair.0],
        )?;
        assert_eq!(inserted, 1);
        let updated = conn.execute(
            "UPDATE narrative_proposals
                SET current_revision_id = ?1,
                    payload_json = (SELECT payload_json FROM narrative_proposal_revisions WHERE id = ?1)
              WHERE id = ?2 AND current_revision_id = ?3",
            rusqlite::params![revision, pair.0, pair.1],
        )?;
        assert_eq!(updated, 1);
        Ok(())
    })
    .expect("seed a historical sibling revision without changing the sealed first revision");
}

#[test]
fn current_chronicle_apply_rejects_an_event_id_a_sibling_takes_after_prepare() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run_id = "run-current-taken-event-id";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let payloads = [
        event_create_payload("42", "Departure", "scene-1", 0),
        event_create_payload("event-sibling", "Arrival", "scene-1", 0),
    ];
    let mut pairs = seed_current_chronicle_proposals(&db, run_id, &set_id, &payloads);
    seal_run_as_current_chronicle(&db, run_id);
    decide_current_chronicle_proposal(&db, run_id, &mut pairs[0], &payloads[0], "approved");
    enable_manual_apply(&db);

    let plan = build_prepare(
        "req-taken-event-id",
        "ignored",
        &set_id,
        run_id,
        vec![(pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone())],
    );
    let prepared = narrative_extraction::narrative_extraction_prepare_commit(&db, plan.clone())
        .expect("prepare while the ids differ");
    // A revision written by the older writer after Prepare could take the
    // same id. Numeric 42 shares the TEXT Event id in the relation index.
    let mut taken = current_chronicle_plan_proposal(&payloads[1]);
    taken["eventId"] = json!(42);
    seed_historical_chronicle_revision(&db, &pairs[1], &taken);

    let error = narrative_extraction::narrative_extraction_apply_commit(
        &db,
        apply_prepared_payload(&plan, &prepared),
    )
    .expect_err("Apply must recheck the selected eventId");
    assert!(
        error.to_string().contains("shares its eventId"),
        "unexpected rejection: {error:#}"
    );
    let status: String = db
        .with_conn(|conn| {
            Ok(conn.query_row("SELECT status FROM narrative_apply_commits", [], |row| {
                row.get(0)
            })?)
        })
        .expect("read the rejected Commit status");
    assert_eq!(status, "invalidated");
}

#[test]
fn current_chronicle_apply_ignores_an_unrelated_event_added_after_prepare() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    db.execute(
        "INSERT INTO events (id, project_id, title, ordinal, version)
         VALUES ('event-tail', 'project-1', 'Existing tail', 'a1', 0)",
        &[],
        "run",
    )
    .expect("seed the tail Event");
    let run_id = "run-current-unrelated-drift";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let payload = event_create_payload("event-new", "Departure", "scene-1", 0);
    let mut pairs =
        seed_current_chronicle_proposals(&db, run_id, &set_id, std::slice::from_ref(&payload));
    seal_run_as_current_chronicle(&db, run_id);
    decide_current_chronicle_proposal(&db, run_id, &mut pairs[0], &payload, "approved");
    enable_manual_apply(&db);

    let mut plan = build_prepare(
        "req-unrelated-drift",
        "ignored",
        &set_id,
        run_id,
        vec![(pairs[0].0.clone(), pairs[0].1.clone(), payload)],
    );
    plan.expected_tail_ordinal = Some("a1".to_string());
    let prepared = narrative_extraction::narrative_extraction_prepare_commit(&db, plan.clone())
        .expect("prepare against the live tail");
    // Sorts before the tail, so only the catalog changes.
    insert_current_chronicle_catalog_event(&db, "event-unrelated", "Unrelated");

    let applied = narrative_extraction::narrative_extraction_apply_commit(
        &db,
        apply_prepared_payload(&plan, &prepared),
    )
    .expect("catalog drift alone no longer stops Apply");
    assert_eq!(applied["status"], "applied");
}

#[test]
fn current_chronicle_apply_rejects_a_target_whose_approval_was_withdrawn_after_prepare() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run_id = "run-current-withdrawn-after-prepare";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let payloads = [
        event_create_payload("event-withdrawn", "Departure", "scene-1", 0),
        event_create_payload("event-untouched", "Arrival", "scene-1", 0),
    ];
    let mut pairs = seed_current_chronicle_proposals(&db, run_id, &set_id, &payloads);
    seal_run_as_current_chronicle(&db, run_id);
    decide_current_chronicle_proposal(&db, run_id, &mut pairs[0], &payloads[0], "approved");
    enable_manual_apply(&db);

    let prepare = build_prepare(
        "req-current-withdrawn",
        "ignored",
        &set_id,
        run_id,
        vec![(pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone())],
    );
    let prepared = narrative_extraction::narrative_extraction_prepare_commit(&db, prepare.clone())
        .expect("prepare the approved target");
    decide_proposal(&db, run_id, &pairs[0], "rejected");

    let error = narrative_extraction::narrative_extraction_apply_commit(
        &db,
        ApplyCommitPayload {
            project_id: "project-1".to_string(),
            prepared_commit_id: prepared["preparedCommitId"].as_str().unwrap().to_string(),
            request_id: prepare.request_id,
            session_id: prepare.session_id,
            expected_version: prepared["version"].as_i64(),
        },
    )
    .expect_err("Apply must recheck the target's own approval");
    assert!(
        error
            .to_string()
            .contains("NEX_CHRONICLE_APPLY_REVIEW_INCOMPLETE"),
        "unexpected rejection: {error:#}"
    );
    let (event_count, application_count, commit_status): (i64, i64, String) = db
        .with_conn(|conn| {
            Ok((
                conn.query_row("SELECT COUNT(*) FROM events", [], |row| row.get(0))?,
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_proposal_applications",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT status FROM narrative_apply_commits WHERE id = ?1",
                    [&prepared["preparedCommitId"].as_str().unwrap()],
                    |row| row.get(0),
                )?,
            ))
        })
        .expect("read rejected Apply state");
    assert_eq!((event_count, application_count), (0, 0));
    assert_eq!(commit_status, "invalidated");
}

fn seed_current_live_duplicate_plan(db: &Database) -> PrepareCommitPayload {
    insert_scene(db, "scene-1", 0);
    let run_id = "run-current-live-duplicate";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let payload = event_create_payload("event-proposed-duplicate", "Café", "scene-1", 0);
    let mut pairs =
        seed_current_chronicle_proposals(db, run_id, &set_id, std::slice::from_ref(&payload));
    seal_run_as_current_chronicle(db, run_id);
    decide_current_chronicle_proposal(db, run_id, &mut pairs[0], &payload, "approved");
    enable_manual_apply(db);
    build_prepare(
        "req-current-live-duplicate",
        "ignored",
        &set_id,
        run_id,
        vec![(pairs[0].0.clone(), pairs[0].1.clone(), payload)],
    )
}

#[test]
fn current_chronicle_apply_rechecks_duplicate_added_from_another_connection() {
    let path =
        std::env::temp_dir().join(format!("chronicle-recheck-{}.sqlite", uuid::Uuid::new_v4()));
    let db = Database::new(&path).expect("open file-backed database");
    db.migrate().expect("migrate file-backed database");
    db.execute(
        "INSERT INTO projects (id, title) VALUES ('project-1', 'Project')",
        &[],
        "run",
    )
    .expect("seed project");

    let plan = seed_current_live_duplicate_plan(&db);
    let prepared = narrative_extraction::narrative_extraction_prepare_commit(&db, plan.clone())
        .expect("prepare before the other connection writes");
    let writer = Database::new(&path).expect("open a separate writer connection");
    insert_current_chronicle_catalog_event(&writer, "event-other-connection", " CAFE\u{301} ");

    let result = narrative_extraction::narrative_extraction_apply_commit(
        &db,
        ApplyCommitPayload {
            project_id: plan.project_id,
            prepared_commit_id: prepared["preparedCommitId"].as_str().unwrap().to_string(),
            request_id: plan.request_id,
            session_id: plan.session_id,
            expected_version: prepared["version"].as_i64(),
        },
    );
    let counts: (i64, i64) = writer
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT (SELECT COUNT(*) FROM events),
                        (SELECT COUNT(*) FROM narrative_proposal_applications)",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("read the domain state from the separate connection");
    let commit_status: String = writer
        .with_conn(|conn| {
            Ok(conn.query_row("SELECT status FROM narrative_apply_commits", [], |row| {
                row.get(0)
            })?)
        })
        .expect("read the rejected Commit status");
    drop(writer);
    drop(db);
    std::fs::remove_file(path).expect("remove file-backed test database");
    assert_eq!(commit_status, "invalidated");

    let error = result.expect_err("Apply must recheck even when the live tail also changed");
    assert!(error
        .to_string()
        .starts_with("NEX_CHRONICLE_APPLY_DUPLICATE_REVIEW_REQUIRED:"));
    assert_eq!(counts, (1, 0));
}

#[test]
fn current_chronicle_requires_latest_create_as_new_approval_for_a_live_duplicate() {
    for replace_choice in [false, true] {
        let db = migrated_db();
        let mut plan = seed_current_live_duplicate_plan(&db);
        let target = &plan.operations[0];
        let pair = (target.proposal_id.clone(), target.revision_id.clone());
        insert_current_chronicle_catalog_event(&db, "event-existing-duplicate", " CAFE\u{301} ");
        plan.expected_tail_ordinal = Some("a0".to_string());
        append_decision(
            &db,
            &plan.run_id,
            &pair,
            "approved",
            Some(json!({ "probableDuplicateChoice": "create-as-new" })),
        )
        .expect("approve the current revision with an explicit choice");

        let prepared = narrative_extraction::narrative_extraction_prepare_commit(&db, plan.clone())
            .expect("Prepare accepts the latest create-as-new approval");
        if replace_choice {
            decide_proposal(&db, &plan.run_id, &pair, "approved");
            let mut fresh = plan.clone();
            fresh.request_id.push_str("-fresh");
            let error = narrative_extraction::narrative_extraction_prepare_commit(&db, fresh)
                .expect_err("a new Prepare sees the latest bare approval");
            assert!(error
                .to_string()
                .starts_with("NEX_CHRONICLE_APPLY_DUPLICATE_REVIEW_REQUIRED:"));
        }

        let result = narrative_extraction::narrative_extraction_apply_commit(
            &db,
            ApplyCommitPayload {
                project_id: plan.project_id,
                prepared_commit_id: prepared["preparedCommitId"].as_str().unwrap().to_string(),
                request_id: plan.request_id,
                session_id: plan.session_id,
                expected_version: prepared["version"].as_i64(),
            },
        );
        if replace_choice {
            let error =
                result.expect_err("Apply must re-read the latest current-revision approval");
            assert!(error
                .to_string()
                .starts_with("NEX_CHRONICLE_APPLY_DUPLICATE_REVIEW_REQUIRED:"));
        } else {
            assert_eq!(
                result.expect("Apply accepts explicit approval")["status"],
                "applied"
            );
        }
    }
}

#[test]
fn current_chronicle_rejects_an_automated_create_as_new_choice() {
    let db = migrated_db();
    let mut plan = seed_current_live_duplicate_plan(&db);
    insert_current_chronicle_catalog_event(&db, "event-existing-duplicate", "Café");
    plan.expected_tail_ordinal = Some("a0".to_string());
    let target = &plan.operations[0];
    narrative_extraction::narrative_extraction_append_decision(
        &db,
        AppendDecisionPayload {
            run_id: plan.run_id.clone(),
            project_id: plan.project_id.clone(),
            proposal_id: target.proposal_id.clone(),
            revision_id: target.revision_id.clone(),
            decision: "approved".to_string(),
            decision_json: Some(json!({ "probableDuplicateChoice": "create-as-new" })),
            created_by: Some("human".to_string()),
        },
    )
    .expect("record an automated decision with a caller-supplied createdBy");
    let error = narrative_extraction::narrative_extraction_prepare_commit(&db, plan)
        .expect_err("the latest automated approval cannot grant duplicate review authority");
    assert!(error
        .to_string()
        .starts_with("NEX_CHRONICLE_APPLY_DUPLICATE_REVIEW_REQUIRED:"));
}

#[test]
fn legacy_chronicle_prepare_keeps_subset_apply_compatibility() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let payloads = [
        event_create_payload("event-legacy-approved", "Approved", "scene-1", 0),
        event_create_payload("event-legacy-unreviewed", "Unreviewed", "scene-1", 0),
    ];
    let pairs = seed_proposals(
        &db,
        "run-legacy-partial-review",
        "set-legacy-partial-review",
        &payloads,
    );
    decide_proposal(&db, "run-legacy-partial-review", &pairs[0], "approved");
    enable_manual_apply(&db);

    insert_current_chronicle_catalog_event(&db, "event-legacy-existing", "Approved");
    let mut plan = build_prepare(
        "req-legacy-partial-review",
        "ignored",
        "set-legacy-partial-review",
        "run-legacy-partial-review",
        vec![(pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone())],
    );
    plan.expected_tail_ordinal = Some("a0".to_string());
    let applied = prepare_and_apply(&db, plan);
    assert_eq!(applied["status"], "applied");
}

#[test]
fn legacy_chronicle_does_not_gain_current_compiler_kind_mapping() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let payload = event_create_payload("event-legacy-kind", "Legacy kind", "scene-1", 0);
    let run_id = "run-legacy-current-kind";
    let set_id = "set-legacy-current-kind";
    let pairs =
        seed_current_chronicle_proposals(&db, run_id, set_id, std::slice::from_ref(&payload));
    decide_proposal(&db, run_id, &pairs[0], "approved");
    enable_manual_apply(&db);

    let error = narrative_extraction::narrative_extraction_prepare_commit(
        &db,
        build_prepare(
            "req-legacy-current-kind",
            "ignored",
            set_id,
            run_id,
            vec![(pairs[0].0.clone(), pairs[0].1.clone(), payload)],
        ),
    )
    .expect_err("current compiler kind mapping must not expand legacy acceptance");
    assert!(
        error.to_string().contains("NEX_PROPOSAL_KIND_MISMATCH"),
        "unexpected legacy kind error: {error:#}"
    );
    let commit_count: i64 = db
        .with_conn(|conn| {
            Ok(
                conn.query_row("SELECT COUNT(*) FROM narrative_apply_commits", [], |row| {
                    row.get(0)
                })?,
            )
        })
        .expect("count rejected legacy compiler mapping commits");
    assert_eq!(commit_count, 0);
}

#[test]
fn historical_partial_set_can_reject_remaining_proposals_and_leave_resume_discovery() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let payloads = [
        event_create_payload("event-historical-applied", "Applied", "scene-1", 0),
        event_create_payload("event-historical-pending", "Pending", "scene-1", 0),
    ];
    let run_id = "run-historical-partial-cleanup";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let pairs = seed_current_chronicle_proposals(&db, run_id, &set_id, &payloads);
    decide_proposal(&db, run_id, &pairs[0], "approved");
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO narrative_apply_commits
                (id, project_id, run_id, proposal_set_id, request_id, plan_digest,
                 status, created_at, completed_at, version)
             VALUES ('commit-historical-partial', 'project-1', ?1, ?2,
                     'request-historical-partial', 'plan-historical-partial',
                     'applied', '2026-08-26T00:00:00.000Z',
                     '2026-08-26T00:00:01.000Z', 1)",
            rusqlite::params![run_id, set_id],
        )?;
        conn.execute(
            "INSERT INTO narrative_proposal_applications
                (id, commit_id, proposal_id, revision_id, applied_entity_kind,
                 applied_entity_id, created_at)
             VALUES ('application-historical-partial', 'commit-historical-partial',
                     ?1, ?2, 'event', 'event-historical-applied',
                     '2026-08-26T00:00:01.000Z')",
            rusqlite::params![pairs[0].0, pairs[0].1],
        )?;
        Ok(())
    })
    .expect("seed pre-atomic partial Application ledger");
    // Model a workspace written by the pre-atomic current Chronicle build:
    // A owns an Application while B remains unreviewed.
    seal_run_as_current_chronicle(&db, run_id);

    let before = narrative_extraction::narrative_extraction_list_resumable_runs(
        &db,
        ListResumableRunsPayload {
            project_id: "project-1".to_string(),
            surface_path_id: Some("chronicle.extract".to_string()),
            limit: Some(20),
        },
    )
    .expect("discover historical partial review");
    assert!(before
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["runId"] == run_id));

    decide_proposal(&db, run_id, &pairs[1], "rejected");
    let after = narrative_extraction::narrative_extraction_list_resumable_runs(
        &db,
        ListResumableRunsPayload {
            project_id: "project-1".to_string(),
            surface_path_id: Some("chronicle.extract".to_string()),
            limit: Some(20),
        },
    )
    .expect("rediscover after reject-only cleanup");
    assert!(
        after
            .as_array()
            .unwrap()
            .iter()
            .all(|row| row["runId"] != run_id),
        "an applied Proposal plus rejected remainder must not remain resumable"
    );
}

#[test]
fn apply_commit_rolls_back_all_on_failure() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 1);
    let payloads = [
        event_create_payload("event-ok", "A", "scene-1", 1),
        event_create_payload("event-bad", "B", "scene-1", 99),
    ];
    let pairs = seed_approved_proposals(&db, "run-commit-2", "set-2", &payloads);
    // Second op expects wrong scene version → whole commit fails.
    let ops = vec![
        (pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone()),
        (pairs[1].0.clone(), pairs[1].1.clone(), payloads[1].clone()),
    ];
    let payload = build_prepare("req-fail-1", "digest-fail-1", "set-2", "run-commit-2", ops);
    enable_manual_apply(&db);
    let err = narrative_extraction::narrative_extraction_prepare_commit(&db, payload)
        .expect_err("prepare should fail");
    assert!(err.to_string().contains("NEX_SCENE_VERSION_MISMATCH"));

    let event_count: i64 = db
        .with_conn(|conn| Ok(conn.query_row("SELECT COUNT(*) FROM events", [], |r| r.get(0))?))
        .unwrap();
    assert_eq!(event_count, 0);

    let commit_count: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM narrative_apply_commits WHERE status = 'failed'",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(
        commit_count, 0,
        "failed prepare must not create an apply audit row"
    );
}

#[test]
fn apply_commit_is_idempotent_for_same_request_and_digest() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let payloads = [event_create_payload("event-only", "Only", "scene-1", 0)];
    let pairs = seed_approved_proposals(&db, "run-commit-3", "set-3", &payloads);
    let ops = vec![(pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone())];
    let payload = build_prepare("req-idem-1", "digest-idem-1", "set-3", "run-commit-3", ops);
    let first = prepare_and_apply(&db, payload.clone());
    let second = prepare_and_apply(&db, payload);
    assert_eq!(first["commitId"], second["commitId"]);
    assert_eq!(second["idempotentReplay"], true);

    let event_count: i64 = db
        .with_conn(|conn| Ok(conn.query_row("SELECT COUNT(*) FROM events", [], |r| r.get(0))?))
        .unwrap();
    assert_eq!(event_count, 1);
}

#[test]
fn apply_commit_rejects_same_request_with_different_digest() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let first_payloads = [event_create_payload("event-only-2", "Only", "scene-1", 0)];
    let first_pairs = seed_approved_proposals(&db, "run-commit-4a", "set-4a", &first_payloads);
    let first_ops = vec![(
        first_pairs[0].0.clone(),
        first_pairs[0].1.clone(),
        first_payloads[0].clone(),
    )];
    prepare_and_apply(
        &db,
        build_prepare(
            "req-conflict-1",
            "digest-a",
            "set-4a",
            "run-commit-4a",
            first_ops,
        ),
    );

    // Same requestId but a different sealed plan must conflict on Native digest.
    let second_payloads = [event_create_payload("event-only-3", "Other", "scene-1", 0)];
    let second_pairs = seed_approved_proposals(&db, "run-commit-4b", "set-4b", &second_payloads);
    let second_ops = vec![(
        second_pairs[0].0.clone(),
        second_pairs[0].1.clone(),
        second_payloads[0].clone(),
    )];
    let second = build_prepare(
        "req-conflict-1",
        "digest-b",
        "set-4b",
        "run-commit-4b",
        second_ops,
    );
    enable_manual_apply(&db);
    let err = narrative_extraction::narrative_extraction_prepare_commit(&db, second)
        .expect_err("conflict");
    assert!(err.to_string().contains("NEX_COMMIT_IDEMPOTENCY_CONFLICT"));
}

#[test]
fn undo_commit_removes_all_events_and_refuses_edited() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    // Apply in reverse reading order so neither evidence scene has a C4 anchor.
    insert_scene(&db, "scene-2", 0);
    db.execute("UPDATE tree_nodes SET sort_order = 'a1' WHERE id = 'scene-2'", &[], "run").unwrap();
    insert_scene(&db, "stored", 0);
    db.execute(
        "UPDATE tree_nodes SET archived_at = '2026-01-01', chronicle_start_time = 100,
                chronicle_start_granularity = 'day' WHERE id = 'stored'",
        &[], "run",
    ).unwrap();
    let payloads = [
        event_create_payload("event-u1", "A", "scene-2", 0),
        event_create_payload("event-u2", "B", "scene-1", 0),
    ];
    let pairs = seed_approved_proposals(&db, "run-commit-5", "set-5", &payloads);
    let ops = vec![
        (pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone()),
        (pairs[1].0.clone(), pairs[1].1.clone(), payloads[1].clone()),
    ];
    let payload = build_prepare("req-undo-1", "digest-undo-1", "set-5", "run-commit-5", ops);
    let applied = prepare_and_apply(&db, payload);
    let commit_id = applied["commitId"].as_str().unwrap().to_string();

    let assert_dates = || {
        for (id, day) in [("event-u1", 0), ("event-u2", 1)] {
            assert_eq!(approved_event_date(&db, id), json!([day, null, "day", null, null, "none", "unknown"]));
        }
    };
    assert_dates();

    let undone = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        UndoCommitPayload {
            project_id: "project-1".to_string(),
            session_id: "sess".to_string(),
            surface: None,
            commit_id: Some(commit_id.clone()),
            request_id: Some("undo-events-initial".to_string()),
        },
    )
    .expect("undo");
    assert_eq!(undone["status"], "undone");

    let event_count: i64 = db
        .with_conn(|conn| Ok(conn.query_row("SELECT COUNT(*) FROM events", [], |r| r.get(0))?))
        .unwrap();
    assert_eq!(event_count, 0);

    db.execute(
        "UPDATE tree_nodes SET chronicle_start_time = 42, chronicle_start_granularity = 'day'",
        &[], "run",
    ).unwrap();

    // Redo then edit one event → undo must refuse.
    narrative_extraction::narrative_extraction_redo_commit(
        &db,
        UndoCommitPayload {
            project_id: "project-1".to_string(),
            session_id: "sess".to_string(),
            surface: None,
            commit_id: Some(commit_id.clone()),
            request_id: Some("redo-events".to_string()),
        },
    )
    .expect("redo");
    assert_dates();

    db.execute(
        "UPDATE events SET title = 'edited by human', version = version + 1 WHERE id = 'event-u1'",
        &[],
        "run",
    )
    .expect("human edit");

    let refuse = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        UndoCommitPayload {
            project_id: "project-1".to_string(),
            session_id: "sess".to_string(),
            surface: None,
            commit_id: Some(commit_id),
            request_id: Some("undo-events-edited".to_string()),
        },
    )
    .expect_err("edited refuse");
    assert!(refuse.to_string().contains("NEX_COMMIT_EVENT_EDITED"));

    let remaining: i64 = db
        .with_conn(|conn| Ok(conn.query_row("SELECT COUNT(*) FROM events", [], |r| r.get(0))?))
        .unwrap();
    assert_eq!(remaining, 2);
}

#[test]
fn legacy_null_run_commit_supports_status_undo_redo_and_idempotent_replay() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let payload =
        event_create_payload("event-legacy-null-run", "Legacy nullable Run", "scene-1", 0);
    let pairs = seed_approved_proposals(
        &db,
        "run-legacy-null-commit",
        "set-legacy-null-commit",
        std::slice::from_ref(&payload),
    );
    let prepare = build_prepare(
        "request-legacy-null-commit",
        "plan-legacy-null-commit",
        "set-legacy-null-commit",
        "run-legacy-null-commit",
        vec![(pairs[0].0.clone(), pairs[0].1.clone(), payload)],
    );
    let applied = prepare_and_apply(&db, prepare.clone());
    let commit_id = applied["commitId"].as_str().expect("commit id").to_string();
    db.execute(
        "UPDATE narrative_apply_commits SET run_id = NULL WHERE id = ?",
        &[Value::String(commit_id.clone())],
        "run",
    )
    .expect("model a historical nullable-run ApplyCommit");

    let status = narrative_extraction::narrative_extraction_get_commit_status(
        &db,
        GetCommitStatusPayload {
            project_id: "project-1".to_string(),
            commit_id: Some(commit_id.clone()),
            request_id: None,
        },
    )
    .expect("legacy NULL run Commit must remain readable");
    assert_eq!(status["status"], "applied");

    db.execute(
        "UPDATE tree_nodes SET chronicle_start_time = 42, chronicle_start_granularity = 'day'
          WHERE id = 'scene-1'",
        &[], "run",
    ).unwrap();
    let apply_replay = narrative_extraction::narrative_extraction_apply_commit(
        &db,
        ApplyCommitPayload {
            project_id: "project-1".to_string(),
            prepared_commit_id: commit_id.clone(),
            request_id: prepare.request_id.clone(),
            session_id: prepare.session_id.clone(),
            expected_version: None,
        },
    )
    .expect("legacy NULL run Apply lost-response replay must decode");
    assert_eq!(apply_replay["idempotentReplay"], true);
    assert_eq!(approved_event_date(&db, "event-legacy-null-run"), json!([0, null, "day", null, null, "none", "unknown"]));

    let undo_payload = UndoCommitPayload {
        project_id: "project-1".to_string(),
        session_id: "sess-legacy-null-run".to_string(),
        surface: None,
        commit_id: Some(commit_id.clone()),
        request_id: Some("undo-legacy-null-run".to_string()),
    };
    let undone = narrative_extraction::narrative_extraction_undo_commit(&db, undo_payload.clone())
        .expect("legacy NULL run Commit must remain undoable");
    assert_eq!(undone["status"], "undone");
    let undo_replay = narrative_extraction::narrative_extraction_undo_commit(&db, undo_payload)
        .expect("legacy NULL run Undo replay must return its durable receipt");
    assert_eq!(undo_replay, undone);

    let redo_payload = UndoCommitPayload {
        project_id: "project-1".to_string(),
        session_id: "sess-legacy-null-run".to_string(),
        surface: None,
        commit_id: Some(commit_id.clone()),
        request_id: Some("redo-legacy-null-run".to_string()),
    };
    let redone = narrative_extraction::narrative_extraction_redo_commit(&db, redo_payload.clone())
        .expect("legacy NULL run Commit must remain redoable");
    assert_eq!(redone["status"], "redone");
    let redo_replay = narrative_extraction::narrative_extraction_redo_commit(&db, redo_payload)
        .expect("legacy NULL run Redo replay must return its durable receipt");
    assert_eq!(redo_replay, redone);

    let final_state: (Option<String>, String, i64) = db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT run_id, status,
                        (SELECT COUNT(*) FROM events WHERE id = 'event-legacy-null-run')
                   FROM narrative_apply_commits WHERE id = ?1",
                rusqlite::params![commit_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(Into::into)
        })
        .expect("read final legacy NULL run lifecycle");
    assert_eq!(final_state, (None, "redone".to_string(), 1));
}

#[test]
fn current_chronicle_redo_accepts_catalog_restored_by_its_own_undo() {
    let db = migrated_db();
    let applied = apply_current_chronicle_event(
        &db,
        "run-current-redo-clean",
        "event-current-redo-clean",
        "宿舎が砲撃される",
    );
    let commit_id = applied["commitId"].as_str().expect("commit id").to_string();

    narrative_extraction::narrative_extraction_undo_commit(
        &db,
        UndoCommitPayload {
            project_id: "project-1".to_string(),
            session_id: "sess-current-redo-clean".to_string(),
            surface: None,
            commit_id: Some(commit_id.clone()),
            request_id: Some("undo-current-redo-clean".to_string()),
        },
    )
    .expect("Undo must remove the original Apply Event");

    let redone = narrative_extraction::narrative_extraction_redo_commit(
        &db,
        UndoCommitPayload {
            project_id: "project-1".to_string(),
            session_id: "sess-current-redo-clean".to_string(),
            surface: None,
            commit_id: Some(commit_id),
            request_id: Some("redo-current-redo-clean".to_string()),
        },
    )
    .expect("an unchanged post-Undo catalog must permit the exact Redo");
    assert_eq!(redone["status"], "redone");
    let restored: (i64, String) = db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT COUNT(*), MIN(id) FROM events WHERE project_id = 'project-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(Into::into)
        })
        .expect("read restored Event catalog");
    assert_eq!(restored, (1, "event-current-redo-clean".to_string()));
}

#[test]
fn current_chronicle_redo_accepts_an_unrelated_non_tail_event_added_after_undo() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run_id = "run-current-redo-unrelated";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let event = event_create_payload("event-redo-unrelated", "Departure", "scene-1", 0);
    let mut pairs =
        seed_current_chronicle_proposals(&db, run_id, &set_id, std::slice::from_ref(&event));
    db.execute(
        "INSERT INTO events (id, project_id, title, ordinal, version)
         VALUES ('event-tail', 'project-1', 'Existing tail', 'a1', 0)",
        &[],
        "run",
    )
    .expect("seed the tail Event");
    let catalog = json!({
        "kind": "chronicle.existing-events-catalog@1",
        "events": [current_chronicle_catalog_event("event-tail", "Existing tail")],
    });
    seal_run_as_current_chronicle_with_catalog_and_matches(&db, run_id, &catalog, &[]);
    decide_current_chronicle_proposal(&db, run_id, &mut pairs[0], &event, "approved");
    let mut plan = build_prepare(
        "req-redo-unrelated",
        "ignored",
        &set_id,
        run_id,
        vec![(pairs[0].0.clone(), pairs[0].1.clone(), event)],
    );
    plan.expected_tail_ordinal = Some("a1".to_string());
    let applied = prepare_and_apply(&db, plan);
    let undo = UndoCommitPayload {
        project_id: "project-1".to_string(),
        session_id: "sess-commit".to_string(),
        commit_id: Some(applied["commitId"].as_str().unwrap().to_string()),
        request_id: Some("undo-current-unrelated".to_string()),
        surface: None,
    };
    narrative_extraction::narrative_extraction_undo_commit(&db, undo.clone()).expect("undo");
    // The inserted Event sorts before the live tail.
    insert_current_chronicle_catalog_event(&db, "event-non-tail", "Unrelated");
    let redone = narrative_extraction::narrative_extraction_redo_commit(
        &db,
        UndoCommitPayload {
            request_id: Some("redo-current-unrelated".to_string()),
            ..undo
        },
    )
    .expect("redo after an unrelated non-tail Event was added");
    assert_eq!(redone["status"], "redone");
    let events = db
        .with_conn(|conn| {
            let events = conn
                .prepare("SELECT id, ordinal FROM events WHERE project_id = 'project-1' ORDER BY ordinal")?
                .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(events)
        })
        .expect("read Events after Redo");
    assert_eq!(
        events
            .iter()
            .map(|(id, ordinal)| (id.as_str(), ordinal.as_str()))
            .collect::<Vec<_>>(),
        [
            ("event-non-tail", "a0"),
            ("event-tail", "a1"),
            ("event-redo-unrelated", "a2")
        ]
    );
}

#[test]
fn current_chronicle_redo_rejects_different_id_duplicate_added_after_undo() {
    assert_current_chronicle_redo_conflict(" CAFE\u{301} ", "NEX_CHRONICLE_REDO_DUPLICATE_EVENT:");
}

#[test]
fn current_chronicle_redo_rejects_occupied_ordinal_after_undo() {
    assert_current_chronicle_redo_conflict("Unrelated", "NEX_ORDER_NEIGHBOR_CHANGED:");
}

fn assert_current_chronicle_redo_conflict(live_title: &str, expected_code: &str) {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let run_id = "run-current-redo-conflict";
    let set_id = current_chronicle_proposal_set_id(run_id);
    let original_title = "Café";
    let payloads = [
        event_create_payload("event-redo-first", "Departure", "scene-1", 0),
        event_create_payload("event-redo-second", original_title, "scene-1", 0),
    ];
    let mut pairs = seed_current_chronicle_proposals(&db, run_id, &set_id, &payloads);
    seal_run_as_current_chronicle(&db, run_id);
    for (proposal, payload) in pairs.iter_mut().zip(&payloads) {
        decide_current_chronicle_proposal(&db, run_id, proposal, payload, "approved");
    }
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-redo-conflict",
            "ignored",
            &set_id,
            run_id,
            pairs
                .into_iter()
                .zip(payloads)
                .map(|((proposal, revision), payload)| (proposal, revision, payload))
                .collect(),
        ),
    );
    let commit_id = applied["commitId"].as_str().expect("commit id");
    // The first Event's ordinal conflict must not mask the second's title conflict.
    let ordinal: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT ordinal FROM events WHERE id = 'event-redo-first'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("read the ordinal before Undo");
    let undo = UndoCommitPayload {
        project_id: "project-1".to_string(),
        session_id: "sess-current-redo-conflict".to_string(),
        surface: None,
        commit_id: Some(commit_id.to_string()),
        request_id: Some("undo-current-redo-conflict".to_string()),
    };
    narrative_extraction::narrative_extraction_undo_commit(&db, undo.clone())
        .expect("Undo must remove both Events");
    db.execute(
        "INSERT INTO events (id, project_id, title, ordinal, version)
         VALUES ('event-current-redo-conflict', 'project-1', ?, ?, 0)",
        &[json!(live_title), json!(ordinal)],
        "run",
    )
    .expect("add another Event with the same ordinal after Undo");

    let read_state = || {
        db.with_conn(|conn| {
            let commit: (String, i64) = conn.query_row(
                "SELECT status, version FROM narrative_apply_commits WHERE id = ?1",
                [commit_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            let events = conn
                .prepare("SELECT id, title, ordinal, version FROM events ORDER BY id")?
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?, row.get::<_, i64>(3)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let counts: (i64, i64, i64) = conn.query_row(
                "SELECT (SELECT COUNT(*) FROM narrative_proposal_revisions),
                        (SELECT COUNT(*) FROM narrative_proposal_decisions),
                        (SELECT COUNT(*) FROM change_events WHERE op_type = 'narrative.commit.redo')",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?;
            Ok((commit, events, counts))
        })
        .expect("read durable state")
    };
    let before = read_state();
    let ((status, _), events, _) = &before;
    assert_eq!(status, "undone");
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].0, "event-current-redo-conflict");

    let error = narrative_extraction::narrative_extraction_redo_commit(
        &db,
        UndoCommitPayload {
            request_id: Some("redo-current-redo-conflict".to_string()),
            ..undo
        },
    )
    .expect_err("a live conflict must block Redo");
    let message = error.to_string();
    assert!(message.starts_with(expected_code), "{error:#}");
    assert!(!message.contains(original_title) && !message.contains(live_title));
    assert_eq!(read_state(), before);
}

#[test]
fn undo_commit_retry_returns_the_exact_receipt_before_status_checks() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let payloads = [event_create_payload(
        "event-undo-retry",
        "Retry",
        "scene-1",
        0,
    )];
    let pairs = seed_approved_proposals(&db, "run-undo-retry", "set-undo-retry", &payloads);
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-undo-retry-apply",
            "digest-undo-retry",
            "set-undo-retry",
            "run-undo-retry",
            vec![(pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone())],
        ),
    );
    let commit_id = applied["commitId"].as_str().unwrap().to_string();
    let first_payload = UndoCommitPayload {
        project_id: "project-1".to_string(),
        session_id: "sess-before-restart".to_string(),
        surface: None,
        commit_id: Some(commit_id),
        request_id: Some("undo-action-retry-1".to_string()),
    };
    let mut retry_payload = first_payload.clone();
    retry_payload.session_id = "sess-after-restart".to_string();

    let first = narrative_extraction::narrative_extraction_undo_commit(&db, first_payload)
        .expect("first undo");
    let retry = narrative_extraction::narrative_extraction_undo_commit(&db, retry_payload)
        .expect("retry must replay before status validation");
    assert_eq!(retry, first);
    assert_eq!(retry["status"], "undone");

    db.with_conn(|conn| {
        let canonical_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM change_events
              WHERE project_id = 'project-1'
                AND op_type = 'narrative.commit.undo'",
            [],
            |row| row.get(0),
        )?;
        let feed_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM narrative_change_transactions
              WHERE project_id = 'project-1'
                AND source_domain = 'narrative.commit.undo'
                AND request_id = 'undo-action-retry-1'",
            [],
            |row| row.get(0),
        )?;
        let receipt_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM idempotency_requests
              WHERE domain = 'narrative_commit_undo'
                AND request_id = 'undo-action-retry-1'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(canonical_count, 1);
        assert_eq!(feed_count, 1);
        assert_eq!(receipt_count, 1);
        Ok(())
    })
    .expect("inspect undo retry artifacts");
}

#[test]
fn undo_redo_cycles_without_event_edited_false_positive() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let payloads = [
        event_create_payload("event-cycle-1", "A", "scene-1", 0),
        event_create_payload("event-cycle-2", "B", "scene-1", 0),
    ];
    let pairs = seed_approved_proposals(&db, "run-commit-6", "set-6", &payloads);
    let ops = vec![
        (pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone()),
        (pairs[1].0.clone(), pairs[1].1.clone(), payloads[1].clone()),
    ];
    let payload = build_prepare(
        "req-cycle-1",
        "digest-cycle-1",
        "set-6",
        "run-commit-6",
        ops,
    );
    let applied = prepare_and_apply(&db, payload);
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
            replay_payload(format!("undo-event-cycle-{cycle}")),
        )
        .unwrap_or_else(|err| panic!("undo cycle {cycle}: {err}"));
        assert_eq!(undone["status"], "undone");

        let event_count: i64 = db
            .with_conn(|conn| Ok(conn.query_row("SELECT COUNT(*) FROM events", [], |r| r.get(0))?))
            .unwrap();
        assert_eq!(
            event_count, 0,
            "events must be gone after undo cycle {cycle}"
        );

        let redone = narrative_extraction::narrative_extraction_redo_commit(
            &db,
            replay_payload(format!("redo-event-cycle-{cycle}")),
        )
        .unwrap_or_else(|err| panic!("redo cycle {cycle}: {err}"));
        assert_eq!(redone["status"], "redone");

        let event_count: i64 = db
            .with_conn(|conn| Ok(conn.query_row("SELECT COUNT(*) FROM events", [], |r| r.get(0))?))
            .unwrap();
        assert_eq!(
            event_count, 2,
            "events must be restored after redo cycle {cycle}"
        );

        let versions: Vec<i64> = db
            .with_conn(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT version FROM events
                      WHERE id IN ('event-cycle-1', 'event-cycle-2')
                      ORDER BY id",
                )?;
                let rows = stmt.query_map([], |row| row.get(0))?;
                rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
            })
            .unwrap();
        // Apply starts at 1; each redo bumps to previous+1.
        assert_eq!(versions, vec![cycle + 1, cycle + 1]);
    }

    // Final undo after two full cycles must still succeed (journal stayed in sync).
    let final_undo = narrative_extraction::narrative_extraction_undo_commit(
        &db,
        replay_payload("undo-event-cycle-final".to_string()),
    )
    .expect("final undo");
    assert_eq!(final_undo["status"], "undone");
}

#[test]
fn append_decision_rejects_stale_revision_when_current_advanced() {
    let db = migrated_db();
    let run_id = "run-occ-1";
    let proposal_set_id = "set-occ-1";
    narrative_extraction::narrative_extraction_create_run(
        &db,
        CreateRunPayload {
            run_id: Some(run_id.to_string()),
            project_id: "project-1".to_string(),
            surface_path_id: "chronicle.extract".to_string(),
            scope_json: json!({}),
            spec_json: json!({ "domain": "chronicle" }),
            spec_digest: "spec-occ".to_string(),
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
        &db,
        SaveProposalSetPayload {
            run_id: run_id.to_string(),
            project_id: "project-1".to_string(),
            proposal_set_id: Some(proposal_set_id.to_string()),
            set_kind: "chronicle.extract.review@1".to_string(),
            summary_json: None,
            proposals: vec![ProposalSeed {
                proposal_id: Some("prop-occ".to_string()),
                proposal_key: "key-occ".to_string(),
                kind: "chronicle.event.create@1".to_string(),
                payload_json: json!({ "title": "Rev1" }),
                reconciliation_envelope: Some(test_envelope(run_id, &format!("{run_id}-task"))),
            }],
        },
    )
    .expect("save");
    let proposal_id = saved["proposals"][0]["proposalId"]
        .as_str()
        .unwrap()
        .to_string();
    let rev1 = saved["proposals"][0]["revisionId"]
        .as_str()
        .unwrap()
        .to_string();

    let rev2 = narrative_extraction::narrative_extraction_append_revision(
        &db,
        AppendRevisionPayload {
            run_id: run_id.to_string(),
            project_id: "project-1".to_string(),
            proposal_id: proposal_id.clone(),
            payload_json: json!({ "title": "Rev2" }),
            expected_current_revision_id: rev1.clone(),
            created_by: Some("test".to_string()),
            reconciliation_envelope: None,
            inherit_reconciliation_envelope: None,
        },
    )
    .expect("append rev2");
    let rev2_id = rev2["revisionId"].as_str().unwrap().to_string();
    assert_ne!(rev1, rev2_id);

    let stale = narrative_extraction::narrative_extraction_append_decision(
        &db,
        AppendDecisionPayload {
            run_id: run_id.to_string(),
            project_id: "project-1".to_string(),
            proposal_id: proposal_id.clone(),
            revision_id: rev1,
            decision: "approved".to_string(),
            decision_json: None,
            created_by: Some("stale-window".to_string()),
        },
    )
    .expect_err("stale revision must fail");
    assert!(
        stale.to_string().contains("NEX_PROPOSAL_REVISION_MISMATCH"),
        "unexpected error: {stale}"
    );

    let status: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT status FROM narrative_proposals WHERE id = ?1",
                rusqlite::params![proposal_id],
                |row| row.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(status, "unreviewed");

    narrative_extraction::narrative_extraction_append_decision(
        &db,
        AppendDecisionPayload {
            run_id: run_id.to_string(),
            project_id: "project-1".to_string(),
            proposal_id,
            revision_id: rev2_id,
            decision: "approved".to_string(),
            decision_json: None,
            created_by: Some("current-window".to_string()),
        },
    )
    .expect("current revision approve");
}

/// Create a run + a single-proposal ProposalSet, returning (proposalId, rev1).
fn seed_single_proposal(
    db: &Database,
    run_id: &str,
    proposal_set_id: &str,
    proposal_id: &str,
) -> (String, String) {
    narrative_extraction::narrative_extraction_create_run(
        db,
        CreateRunPayload {
            run_id: Some(run_id.to_string()),
            project_id: "project-1".to_string(),
            surface_path_id: "chronicle.extract".to_string(),
            scope_json: json!({}),
            spec_json: json!({ "domain": "chronicle" }),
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
            set_kind: "chronicle.extract.review@1".to_string(),
            summary_json: None,
            proposals: vec![ProposalSeed {
                proposal_id: Some(proposal_id.to_string()),
                proposal_key: format!("{proposal_id}-key"),
                kind: "chronicle.event.create@1".to_string(),
                payload_json: json!({ "title": "Rev1" }),
                reconciliation_envelope: Some(test_envelope(run_id, &format!("{run_id}-task"))),
            }],
        },
    )
    .expect("save proposal set");

    let rev1 = saved["proposals"][0]["revisionId"]
        .as_str()
        .unwrap()
        .to_string();
    (proposal_id.to_string(), rev1)
}

fn count_revisions(db: &Database, proposal_id: &str) -> i64 {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT COUNT(*) FROM narrative_proposal_revisions WHERE proposal_id = ?1",
            rusqlite::params![proposal_id],
            |row| row.get(0),
        )?)
    })
    .unwrap()
}

#[test]
fn chronicle_generic_revision_writers_reject_changed_removed_or_added_event_id() {
    let db = migrated_db();
    let named_run = "run-rev-event-id-present";
    let (named_proposal, named_revision) = seed_proposals(
        &db,
        named_run,
        "set-rev-event-id-present",
        &[json!({ "eventId": "42", "title": "Rev1" })],
    )
    .pop()
    .unwrap();
    let unnamed_run = "run-rev-event-id-absent";
    let (unnamed_proposal, unnamed_revision) = seed_single_proposal(
        &db,
        unnamed_run,
        "set-rev-event-id-absent",
        "prop-rev-event-id-absent",
    );

    for (run, proposal, revision, payload) in [
        (
            named_run,
            &named_proposal,
            &named_revision,
            json!({ "eventId": "43", "title": "Rev2" }),
        ),
        (
            named_run,
            &named_proposal,
            &named_revision,
            json!({ "title": "Rev2" }),
        ),
        (
            unnamed_run,
            &unnamed_proposal,
            &unnamed_revision,
            json!({ "eventId": "42", "title": "Rev2" }),
        ),
    ] {
        let append = AppendRevisionPayload {
            run_id: run.to_string(),
            project_id: "project-1".to_string(),
            proposal_id: proposal.clone(),
            payload_json: payload,
            expected_current_revision_id: revision.clone(),
            created_by: None,
            reconciliation_envelope: None,
            inherit_reconciliation_envelope: None,
        };
        let decide = ReviseAndDecidePayload {
            run_id: append.run_id.clone(),
            project_id: append.project_id.clone(),
            proposal_id: append.proposal_id.clone(),
            payload_json: append.payload_json.clone(),
            expected_current_revision_id: append.expected_current_revision_id.clone(),
            decision: "approved".to_string(),
            decision_json: None,
            created_by: None,
            reconciliation_envelope: None,
            inherit_reconciliation_envelope: None,
        };
        for (entry, result) in [
            (
                "append_revision",
                narrative_extraction::narrative_extraction_append_revision(&db, append),
            ),
            (
                "revise_and_decide",
                narrative_extraction::narrative_extraction_revise_and_decide(&db, decide.clone()),
            ),
            (
                "revise_and_decide_as_human",
                narrative_extraction::narrative_extraction_revise_and_decide_as_human(&db, decide),
            ),
        ] {
            let error = result.expect_err(entry);
            assert!(
                error
                    .to_string()
                    .starts_with("NEX_CHRONICLE_REVISION_EVENT_ID_CHANGED:"),
                "{entry}: {error:#}"
            );
        }
        assert_eq!(count_revisions(&db, proposal), 1);
        let state: (String, String, i64) = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT status, current_revision_id,
                            (SELECT COUNT(*) FROM narrative_proposal_decisions WHERE proposal_id = ?1)
                       FROM narrative_proposals WHERE id = ?1",
                    [proposal],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )?)
            })
            .expect("read current Proposal state after rejected revisions");
        assert_eq!(state, ("unreviewed".to_string(), revision.clone(), 0));
    }
}

#[test]
fn chronicle_generic_revision_rejects_an_event_id_type_change() {
    let db = migrated_db();
    let run_id = "run-rev-event-id-text";
    let (proposal_id, revision_id) = seed_proposals(
        &db,
        run_id,
        "set-rev-event-id-text",
        &[json!({ "eventId": "42", "title": "Rev1" })],
    )
    .pop()
    .unwrap();
    let revise = |event_id: serde_json::Value, expected: String| {
        narrative_extraction::narrative_extraction_append_revision(
            &db,
            AppendRevisionPayload {
                run_id: run_id.to_string(),
                project_id: "project-1".to_string(),
                proposal_id: proposal_id.clone(),
                payload_json: json!({ "eventId": event_id, "title": "Revised" }),
                expected_current_revision_id: expected,
                created_by: None,
                reconciliation_envelope: None,
                inherit_reconciliation_envelope: None,
            },
        )
    };
    let error = revise(json!(42), revision_id.clone())
        .expect_err("the text and the number are looked up as different Events");
    assert!(error
        .to_string()
        .starts_with("NEX_CHRONICLE_REVISION_EVENT_ID_CHANGED:"));
    assert_eq!(count_revisions(&db, &proposal_id), 1);
    revise(json!("42"), revision_id).expect("the same text keeps the same Event");
    assert_eq!(count_revisions(&db, &proposal_id), 2);

    // The lookups join on the stored text, so key order is part of an object value.
    let object_pair = seed_proposals(
        &db,
        "run-rev-event-id-object",
        "set-rev-event-id-object",
        &[json!({ "eventId": "seed", "title": "Rev1" })],
    )
    .pop()
    .unwrap();
    seed_historical_chronicle_revision(
        &db,
        &object_pair,
        &json!({ "eventId": { "b": 2, "a": 1 }, "title": "Rev1" }),
    );
    let object_proposal = object_pair.0;
    let error = narrative_extraction::narrative_extraction_append_revision(
        &db,
        AppendRevisionPayload {
            run_id: "run-rev-event-id-object".to_string(),
            project_id: "project-1".to_string(),
            proposal_id: object_proposal.clone(),
            payload_json: json!({ "eventId": { "a": 1, "b": 2 }, "title": "Revised" }),
            expected_current_revision_id: format!("{object_proposal}-historical-revision"),
            created_by: None,
            reconciliation_envelope: None,
            inherit_reconciliation_envelope: None,
        },
    )
    .expect_err("a reordered object is stored as another value");
    assert!(error
        .to_string()
        .starts_with("NEX_CHRONICLE_REVISION_EVENT_ID_CHANGED:"));
    assert_eq!(count_revisions(&db, &object_proposal), 2);
}

#[test]
fn chronicle_generic_revision_replaces_an_unparsable_current_body() {
    let db = migrated_db();
    let run_id = "run-rev-broken-body";
    let (proposal_id, revision_id) = seed_single_proposal(
        &db,
        run_id,
        "set-rev-broken-body",
        "prop-rev-broken-body",
    );
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE narrative_proposal_revisions SET payload_json = '{broken' WHERE id = ?1",
            [&revision_id],
        )?;
        Ok(())
    })
    .unwrap();

    narrative_extraction::narrative_extraction_append_revision(
        &db,
        AppendRevisionPayload {
            run_id: run_id.to_string(),
            project_id: "project-1".to_string(),
            proposal_id: proposal_id.clone(),
            payload_json: json!({ "title": "Rev2" }),
            expected_current_revision_id: revision_id,
            created_by: None,
            reconciliation_envelope: None,
            inherit_reconciliation_envelope: None,
        },
    )
    .expect("the eventId comparison does not fail on an unparsable body");
    assert_eq!(count_revisions(&db, &proposal_id), 2);
}

#[test]
fn revise_and_decide_approves_atomically_with_new_revision() {
    let db = migrated_db();
    let (proposal_id, rev1) =
        seed_single_proposal(&db, "run-rad-happy", "set-rad-happy", "prop-rad-happy");
    assert_eq!(count_revisions(&db, &proposal_id), 1);

    let result = narrative_extraction::narrative_extraction_revise_and_decide(
        &db,
        ReviseAndDecidePayload {
            run_id: "run-rad-happy".to_string(),
            project_id: "project-1".to_string(),
            proposal_id: proposal_id.clone(),
            payload_json: json!({ "title": "Rev2" }),
            expected_current_revision_id: rev1.clone(),
            decision: "approved".to_string(),
            decision_json: Some(json!({ "source": "test" })),
            created_by: Some("reviewer".to_string()),
            reconciliation_envelope: None,
            inherit_reconciliation_envelope: None,
        },
    )
    .expect("revise and decide");

    let new_revision_id = result["revisionId"].as_str().unwrap().to_string();
    assert_ne!(new_revision_id, rev1);
    assert_eq!(result["revisionNumber"], 2);
    assert_eq!(result["decision"], "approved");
    assert_eq!(result["status"], "approved");
    assert_eq!(result["proposalId"], proposal_id);
    assert!(result["decisionId"].is_string());

    // Both writes landed atomically.
    assert_eq!(count_revisions(&db, &proposal_id), 2);

    let (status, current_revision): (String, String) = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT status, current_revision_id FROM narrative_proposals WHERE id = ?1",
                rusqlite::params![proposal_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .unwrap();
    assert_eq!(status, "approved");
    assert_eq!(current_revision, new_revision_id);

    let decision_count: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM narrative_proposal_decisions
                  WHERE proposal_id = ?1 AND revision_id = ?2 AND decision = 'approved'",
                rusqlite::params![proposal_id, new_revision_id],
                |row| row.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(decision_count, 1);
}

#[test]
fn revise_and_decide_rolls_back_revision_on_invalid_decision() {
    let db = migrated_db();
    let (proposal_id, rev1) =
        seed_single_proposal(&db, "run-rad-bad", "set-rad-bad", "prop-rad-bad");
    assert_eq!(count_revisions(&db, &proposal_id), 1);

    let err = narrative_extraction::narrative_extraction_revise_and_decide(
        &db,
        ReviseAndDecidePayload {
            run_id: "run-rad-bad".to_string(),
            project_id: "project-1".to_string(),
            proposal_id: proposal_id.clone(),
            payload_json: json!({ "title": "Rev2" }),
            expected_current_revision_id: rev1.clone(),
            decision: "totally-bogus".to_string(),
            decision_json: None,
            created_by: Some("reviewer".to_string()),
            reconciliation_envelope: None,
            inherit_reconciliation_envelope: None,
        },
    )
    .expect_err("invalid decision must fail");
    assert!(
        err.to_string().contains("unsupported proposal decision"),
        "unexpected error: {err}"
    );

    // The would-be revision must be rolled back with the failed decision.
    assert_eq!(count_revisions(&db, &proposal_id), 1);

    let (status, current_revision): (String, String) = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT status, current_revision_id FROM narrative_proposals WHERE id = ?1",
                rusqlite::params![proposal_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .unwrap();
    assert_eq!(status, "unreviewed");
    assert_eq!(current_revision, rev1);

    let decision_count: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM narrative_proposal_decisions WHERE proposal_id = ?1",
                rusqlite::params![proposal_id],
                |row| row.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(decision_count, 0);
}

#[test]
fn revise_and_decide_rejects_stale_expected_current_revision() {
    let db = migrated_db();
    let (proposal_id, rev1) =
        seed_single_proposal(&db, "run-rad-stale", "set-rad-stale", "prop-rad-stale");

    // Advance the current revision so rev1 becomes stale.
    let rev2 = narrative_extraction::narrative_extraction_append_revision(
        &db,
        AppendRevisionPayload {
            run_id: "run-rad-stale".to_string(),
            project_id: "project-1".to_string(),
            proposal_id: proposal_id.clone(),
            payload_json: json!({ "title": "Rev2" }),
            expected_current_revision_id: rev1.clone(),
            created_by: Some("test".to_string()),
            reconciliation_envelope: None,
            inherit_reconciliation_envelope: None,
        },
    )
    .expect("append rev2");
    let rev2_id = rev2["revisionId"].as_str().unwrap().to_string();
    assert_eq!(count_revisions(&db, &proposal_id), 2);

    let err = narrative_extraction::narrative_extraction_revise_and_decide(
        &db,
        ReviseAndDecidePayload {
            run_id: "run-rad-stale".to_string(),
            project_id: "project-1".to_string(),
            proposal_id: proposal_id.clone(),
            payload_json: json!({ "title": "Rev3", "eventId": "would-change" }),
            expected_current_revision_id: rev1.clone(),
            decision: "approved".to_string(),
            decision_json: None,
            created_by: Some("stale-window".to_string()),
            reconciliation_envelope: None,
            inherit_reconciliation_envelope: None,
        },
    )
    .expect_err("stale expected revision must conflict");
    assert!(
        err.to_string().contains("NEX_PROPOSAL_REVISION_CONFLICT"),
        "unexpected error: {err}"
    );

    // No third revision, no decision, current stays at rev2, status unreviewed.
    assert_eq!(count_revisions(&db, &proposal_id), 2);

    let (status, current_revision): (String, String) = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT status, current_revision_id FROM narrative_proposals WHERE id = ?1",
                rusqlite::params![proposal_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .unwrap();
    assert_eq!(status, "unreviewed");
    assert_eq!(current_revision, rev2_id);

    let decision_count: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM narrative_proposal_decisions WHERE proposal_id = ?1",
                rusqlite::params![proposal_id],
                |row| row.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(decision_count, 0);
}

#[test]
fn get_run_review_bundle_returns_artifacts_proposals_and_latest_decision() {
    let db = migrated_db();
    create_run_with_task(&db, "run-review-bundle", "task-review-bundle");

    let claim = claim_with_owner(&db, "run-review-bundle", "worker-bundle", 120);
    assert_eq!(claim["claimed"], true);
    let attempt_id = claim["task"]["attemptId"]
        .as_str()
        .expect("attemptId")
        .to_string();

    narrative_extraction::narrative_extraction_finish_task(
        &db,
        FinishTaskPayload {
            run_id: "run-review-bundle".to_string(),
            project_id: "project-1".to_string(),
            task_id: "task-review-bundle".to_string(),
            attempt_id,
            lease_owner: "worker-bundle".to_string(),
            output_json: Some(json!({ "ok": true })),
            artifacts: vec![
                narrative_extraction::ArtifactInput {
                    artifact_id: Some("art-proposals".to_string()),
                    artifact_kind: "chronicle.extract.proposals@1".to_string(),
                    payload_storage: Some("inline-json".to_string()),
                    payload_json: Some(json!({
                        "proposalSetId": "set-review-bundle",
                        "proposals": [{ "eventId": "ev-1", "title": "From artifact" }],
                        "planned": [{
                            "proposal": { "eventId": "ev-1", "title": "From artifact" },
                            "match": { "status": "none" },
                            "hypothesisId": "h-1"
                        }]
                    })),
                    payload_ref: None,
                    payload_digest: None,
                },
                narrative_extraction::ArtifactInput {
                    artifact_id: Some("art-snapshot".to_string()),
                    artifact_kind: "chronicle.extract.snapshot@1".to_string(),
                    payload_storage: Some("inline-json".to_string()),
                    payload_json: Some(json!({ "snapshot": { "documents": [] } })),
                    payload_ref: None,
                    payload_digest: None,
                },
            ],
            chronicle_stage_bundle: None,
            chronicle_stage_receipts: vec![],
            historical_scope_authority_basis: None,
            chronicle_plan_proposal_set: None,
        },
    )
    .expect("finish with artifacts");

    let saved = narrative_extraction::narrative_extraction_save_proposal_set(
        &db,
        SaveProposalSetPayload {
            run_id: "run-review-bundle".to_string(),
            project_id: "project-1".to_string(),
            proposal_set_id: Some("set-review-bundle".to_string()),
            set_kind: "chronicle.extract.review@1".to_string(),
            summary_json: None,
            proposals: vec![ProposalSeed {
                proposal_id: Some("prop-review-1".to_string()),
                proposal_key: "ev-1:0".to_string(),
                kind: "chronicle.event.create@1".to_string(),
                payload_json: json!({ "eventId": "ev-1", "title": "Native title" }),
                reconciliation_envelope: None,
            }],
        },
    )
    .expect("save proposal set");
    let revision_id = saved["proposals"][0]["revisionId"]
        .as_str()
        .expect("revisionId")
        .to_string();

    narrative_extraction::narrative_extraction_append_decision(
        &db,
        AppendDecisionPayload {
            run_id: "run-review-bundle".to_string(),
            project_id: "project-1".to_string(),
            proposal_id: "prop-review-1".to_string(),
            revision_id: revision_id.clone(),
            decision: "approved".to_string(),
            decision_json: Some(json!({ "source": "test" })),
            created_by: Some("reviewer".to_string()),
        },
    )
    .expect("approve");

    let bundle = narrative_extraction::narrative_extraction_get_run_review_bundle(
        &db,
        RunRefPayload {
            run_id: "run-review-bundle".to_string(),
            project_id: "project-1".to_string(),
            chronicle_blocked_discard: None,
        },
    )
    .expect("get review bundle");

    assert_eq!(bundle["runId"], "run-review-bundle");
    assert_eq!(bundle["projectId"], "project-1");
    let artifacts = bundle["artifacts"].as_array().expect("artifacts");
    assert_eq!(artifacts.len(), 2);
    assert!(artifacts.iter().any(|a| {
        a["artifactKind"] == "chronicle.extract.proposals@1"
            && a["payloadJson"]["proposalSetId"] == "set-review-bundle"
    }));

    assert_eq!(bundle["proposalSet"]["proposalSetId"], "set-review-bundle");
    let proposals = bundle["proposals"].as_array().expect("proposals");
    assert_eq!(proposals.len(), 1);
    assert_eq!(proposals[0]["proposalId"], "prop-review-1");
    assert!(proposals[0].get("existingEvents").is_none());
    assert_eq!(proposals[0]["proposalKey"], "ev-1:0");
    assert_eq!(proposals[0]["status"], "approved");
    assert_eq!(proposals[0]["currentRevisionId"], revision_id);
    assert_eq!(proposals[0]["payloadJson"]["title"], "Native title");
    assert_eq!(proposals[0]["latestDecision"]["decision"], "approved");
    assert_eq!(proposals[0]["latestDecision"]["revisionId"], revision_id);
    assert_eq!(
        proposals[0]["latestDecision"]["decisionJson"]["source"],
        "test"
    );

    let mismatch = narrative_extraction::narrative_extraction_get_run_review_bundle(
        &db,
        RunRefPayload {
            run_id: "run-review-bundle".to_string(),
            project_id: "other-project".to_string(),
            chronicle_blocked_discard: None,
        },
    )
    .expect_err("project mismatch must fail closed");
    assert!(
        mismatch
            .to_string()
            .contains("narrative extraction run project mismatch"),
        "unexpected error: {mismatch}"
    );
}

#[test]
fn get_run_review_bundle_rejects_corrupt_current_chronicle_resume_artifact() {
    let db = test_db();
    narrative_extraction::narrative_extraction_create_run(
        &db,
        CreateRunPayload {
            run_id: Some("run-corrupt-resume-artifact".to_string()),
            project_id: "project-1".to_string(),
            surface_path_id: "chronicle.extract".to_string(),
            scope_json: json!({ "folderId": "folder-1", "sceneIds": [] }),
            spec_json: json!({ "domain": "chronicle", "version": 1 }),
            spec_digest: "spec-corrupt-resume-artifact".to_string(),
            snapshot_digest: Some("snapshot-corrupt-resume-artifact".to_string()),
            catalog_digest: None,
            registry_digest: None,
            coverage_json: None,
            tasks: vec![CreateTaskSeed {
                task_id: Some("task-corrupt-resume-artifact".to_string()),
                task_kind: "source.snapshot@1".to_string(),
                input_json: None,
                priority: None,
            }],
        },
    )
    .expect("create Chronicle run");
    let claim = claim_with_owner(
        &db,
        "run-corrupt-resume-artifact",
        "corrupt-resume-worker",
        120,
    );
    let attempt_id = claim["task"]["attemptId"]
        .as_str()
        .expect("attempt id")
        .to_string();
    narrative_extraction::narrative_extraction_finish_task(
        &db,
        FinishTaskPayload {
            run_id: "run-corrupt-resume-artifact".to_string(),
            project_id: "project-1".to_string(),
            task_id: "task-corrupt-resume-artifact".to_string(),
            attempt_id,
            lease_owner: "corrupt-resume-worker".to_string(),
            output_json: Some(json!({ "snapshotDigest": "snapshot-corrupt-resume-artifact" })),
            artifacts: vec![narrative_extraction::ArtifactInput {
                artifact_id: Some("artifact-corrupt-resume".to_string()),
                artifact_kind: "source.snapshot@1".to_string(),
                payload_storage: Some("inline-json".to_string()),
                payload_json: Some(json!({ "snapshot": { "documents": [] } })),
                payload_ref: None,
                payload_digest: None,
            }],
            chronicle_stage_bundle: None,
            chronicle_stage_receipts: vec![],
            historical_scope_authority_basis: None,
            chronicle_plan_proposal_set: None,
        },
    )
    .expect("finish snapshot task");
    db.execute(
        "UPDATE narrative_extraction_artifacts
            SET payload_digest = ?
          WHERE id = 'artifact-corrupt-resume'",
        &[Value::String(format!("sha256:{}", "0".repeat(64)))],
        "run",
    )
    .expect("corrupt digest");

    let error = narrative_extraction::narrative_extraction_get_run_review_bundle(
        &db,
        RunRefPayload {
            run_id: "run-corrupt-resume-artifact".to_string(),
            project_id: "project-1".to_string(),
            chronicle_blocked_discard: None,
        },
    )
    .expect_err("resume hydration must reject a corrupted canonical artifact digest");
    assert!(
        error
            .to_string()
            .contains("NEX_CHRONICLE_RESUME_ARTIFACT_INCONSISTENT"),
        "unexpected error: {error}"
    );
}

#[test]
fn get_run_review_bundle_hydrates_only_the_verified_current_chronicle_attempt() {
    let db = test_db();
    let run_id = "run-current-artifact-only";
    let task_id = "task-current-artifact-only";
    narrative_extraction::narrative_extraction_create_run(
        &db,
        CreateRunPayload {
            run_id: Some(run_id.to_string()),
            project_id: "project-1".to_string(),
            surface_path_id: "chronicle.extract".to_string(),
            scope_json: json!({ "folderId": "folder-1", "sceneIds": [] }),
            spec_json: json!({ "domain": "chronicle", "version": 1 }),
            spec_digest: "spec-current-artifact-only".to_string(),
            snapshot_digest: Some("snapshot-current-artifact-only".to_string()),
            catalog_digest: None,
            registry_digest: None,
            coverage_json: None,
            tasks: vec![CreateTaskSeed {
                task_id: Some(task_id.to_string()),
                task_kind: "source.snapshot@1".to_string(),
                input_json: None,
                priority: None,
            }],
        },
    )
    .expect("create Chronicle run");
    let claim = claim_with_owner(&db, run_id, "current-artifact-worker", 120);
    let attempt_id = claim["task"]["attemptId"]
        .as_str()
        .expect("current attempt id")
        .to_string();
    let current_payload = json!({ "snapshot": { "documents": ["current"] } });
    narrative_extraction::narrative_extraction_finish_task(
        &db,
        FinishTaskPayload {
            run_id: run_id.to_string(),
            project_id: "project-1".to_string(),
            task_id: task_id.to_string(),
            attempt_id,
            lease_owner: "current-artifact-worker".to_string(),
            output_json: Some(json!({ "snapshotDigest": "snapshot-current-artifact-only" })),
            artifacts: vec![narrative_extraction::ArtifactInput {
                artifact_id: Some("artifact-current-attempt".to_string()),
                artifact_kind: "source.snapshot@1".to_string(),
                payload_storage: Some("inline-json".to_string()),
                payload_json: Some(current_payload.clone()),
                payload_ref: None,
                payload_digest: None,
            }],
            chronicle_stage_bundle: None,
            chronicle_stage_receipts: vec![],
            historical_scope_authority_basis: None,
            chronicle_plan_proposal_set: None,
        },
    )
    .expect("finish current Chronicle snapshot attempt");

    // Model an old attempt whose imported/late-written artifact sorts after
    // the completed current Attempt.  It is internally canonical, so merely
    // validating the current row is insufficient if the full Run artifact
    // roster is then returned to the last-write-wins coordinator cache.
    let stale_payload = json!({ "snapshot": { "documents": ["stale"] } });
    let stale_payload_json = serde_json::to_string(&stale_payload).expect("stale payload JSON");
    let stale_payload_digest =
        grimodex_core::canonical_json_digest(&stale_payload).expect("stale canonical digest");
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO narrative_extraction_attempts
                (id, task_id, attempt_number, status, started_at, completed_at, output_json)
             VALUES ('attempt-stale-prior', ?1, 0, 'completed',
                     '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', '{}')",
            [task_id],
        )?;
        conn.execute(
            "INSERT INTO narrative_extraction_artifacts
                (id, run_id, task_id, attempt_id, artifact_kind, payload_storage,
                 payload_json, payload_ref, payload_digest, created_at)
             VALUES ('artifact-stale-prior', ?1, ?2, 'attempt-stale-prior',
                     'source.snapshot@1', 'inline-json', ?3, NULL, ?4,
                     '2099-01-01T00:00:00.000Z')",
            rusqlite::params![run_id, task_id, stale_payload_json, stale_payload_digest],
        )?;
        Ok(())
    })
    .expect("seed later stale artifact from a prior attempt");

    let bundle = narrative_extraction::narrative_extraction_get_run_review_bundle(
        &db,
        RunRefPayload {
            run_id: run_id.to_string(),
            project_id: "project-1".to_string(),
            chronicle_blocked_discard: None,
        },
    )
    .expect("Native hydration must ignore a stale prior-attempt artifact");
    let artifacts = bundle["artifacts"].as_array().expect("artifact roster");
    assert_eq!(
        artifacts.len(),
        1,
        "only the verified current artifact is exposed"
    );
    assert_eq!(artifacts[0]["artifactId"], "artifact-current-attempt");
    assert_eq!(artifacts[0]["payloadJson"], current_payload);
}

#[test]
fn apply_commit_rejects_missing_applications_and_unapproved_payload() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let payloads = [event_create_payload("event-x", "X", "scene-1", 0)];
    let pairs = seed_approved_proposals(&db, "run-failopen", "set-failopen", &payloads);

    let payload = build_prepare(
        "req-failopen-1",
        "digest-failopen-1",
        "set-failopen",
        "run-failopen",
        vec![(pairs[0].0.clone(), pairs[0].1.clone(), payloads[0].clone())],
    );
    let mut payload = payload;
    payload.applications.clear();
    enable_manual_apply(&db);
    let err = narrative_extraction::narrative_extraction_prepare_commit(&db, payload)
        .expect_err("empty applications must fail closed");
    assert!(
        err.to_string().contains("NEX_COMMIT_APPLICATIONS_MISMATCH"),
        "unexpected error: {err}"
    );

    // Unapproved proposal must not apply even with matching applications.
    narrative_extraction::narrative_extraction_create_run(
        &db,
        CreateRunPayload {
            run_id: Some("run-unapproved".to_string()),
            project_id: "project-1".to_string(),
            surface_path_id: "chronicle.extract".to_string(),
            scope_json: json!({}),
            spec_json: json!({ "domain": "chronicle" }),
            spec_digest: "spec-unapproved".to_string(),
            snapshot_digest: None,
            catalog_digest: None,
            registry_digest: None,
            coverage_json: None,
            tasks: vec![],
        },
    )
    .expect("create");
    let unapproved_payload = event_create_payload("event-unapproved", "Nope", "scene-1", 0);
    let saved = narrative_extraction::narrative_extraction_save_proposal_set(
        &db,
        SaveProposalSetPayload {
            run_id: "run-unapproved".to_string(),
            project_id: "project-1".to_string(),
            proposal_set_id: Some("set-unapproved".to_string()),
            set_kind: "chronicle.extract.review@1".to_string(),
            summary_json: None,
            proposals: vec![ProposalSeed {
                proposal_id: Some("prop-unapproved".to_string()),
                proposal_key: "key-unapproved".to_string(),
                kind: "chronicle.event.create@1".to_string(),
                payload_json: unapproved_payload.clone(),
                reconciliation_envelope: None,
            }],
        },
    )
    .expect("save");
    let revision_id = saved["proposals"][0]["revisionId"]
        .as_str()
        .unwrap()
        .to_string();
    let payload = build_prepare(
        "req-unapproved",
        "digest-unapproved",
        "set-unapproved",
        "run-unapproved",
        vec![(
            "prop-unapproved".to_string(),
            revision_id,
            unapproved_payload,
        )],
    );
    enable_manual_apply(&db);
    let err = narrative_extraction::narrative_extraction_prepare_commit(&db, payload)
        .expect_err("unapproved must fail");
    assert!(
        err.to_string().contains("NEX_PROPOSAL_NOT_APPROVED"),
        "unexpected error: {err}"
    );
}

#[test]
fn apply_commit_rejects_revision_payload_mismatch() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let approved = [event_create_payload("event-m", "M", "scene-1", 0)];
    let pairs = seed_approved_proposals(&db, "run-rev-mismatch", "set-rev-mismatch", &approved);
    let ops = vec![(
        pairs[0].0.clone(),
        pairs[0].1.clone(),
        // Title diverges from approved revision → digest mismatch.
        event_create_payload("event-m", "Different", "scene-1", 0),
    )];
    let payload = build_prepare(
        "req-rev-mismatch",
        "digest-rev-mismatch",
        "set-rev-mismatch",
        "run-rev-mismatch",
        ops,
    );
    enable_manual_apply(&db);
    let err = narrative_extraction::narrative_extraction_prepare_commit(&db, payload)
        .expect_err("title mismatch must fail");
    assert!(
        err.to_string().contains("NEX_PROPOSAL_PAYLOAD_MISMATCH"),
        "unexpected error: {err}"
    );
}

#[test]
fn chronicle_lists_surface_filter_and_unfiltered_compatibility() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let chronicle_payloads = [event_create_payload("event-chronicle", "Chronicle", "scene-1", 0)];
    seed_approved_proposals(
        &db,
        "run-chronicle-list",
        "set-chronicle-list",
        &chronicle_payloads,
    );
    let d4_payloads = [event_create_payload("event-d4", "D4", "scene-1", 0)];
    seed_approved_proposals(&db, "run-d4-list", "set-d4-list", &d4_payloads);
    db.execute(
        "UPDATE narrative_extraction_runs SET surface_path_id = 'd4.review' WHERE id = ?",
        &[Value::String("run-d4-list".to_string())],
        "run",
    )
    .expect("set D4 surface");

    let list = |surface_path_id| {
        narrative_extraction::narrative_extraction_list_resumable_runs(
            &db,
            ListResumableRunsPayload {
                project_id: "project-1".to_string(),
                surface_path_id,
                limit: Some(20),
            },
        )
        .expect("list resumable runs")
    };
    let chronicle_runs = list(Some("chronicle.extract".to_string()));
    let chronicle_ids: Vec<&str> = chronicle_runs
        .as_array()
        .expect("chronicle array")
        .iter()
        .map(|row| row["runId"].as_str().expect("run id"))
        .collect();
    assert!(chronicle_ids.contains(&"run-chronicle-list"));
    assert!(!chronicle_ids.contains(&"run-d4-list"));

    let all_runs = narrative_extraction::narrative_extraction_list_resumable_runs(
        &db,
        ListResumableRunsPayload {
            project_id: "project-1".to_string(),
            surface_path_id: None,
            limit: Some(20),
        },
    )
    .expect("list all resumable runs");
    let all_ids: Vec<&str> = all_runs
        .as_array()
        .expect("unfiltered array")
        .iter()
        .map(|row| row["runId"].as_str().expect("run id"))
        .collect();
    assert!(all_ids.contains(&"run-chronicle-list"));
    assert!(all_ids.contains(&"run-d4-list"));
}

#[test]
fn list_resumable_runs_excludes_applied_completed_runs() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);

    // In-progress run without a ProposalSet is NOT review-resumable.
    create_run_with_task(&db, "run-resumable-pending", "task-resumable-pending");
    db.execute(
        "UPDATE narrative_extraction_runs SET status = 'running' WHERE id = ?",
        &[Value::String("run-resumable-pending".to_string())],
        "run",
    )
    .expect("mark running");

    // Completed + approved but unapplied → resumable.
    let review_payloads = [event_create_payload("event-r", "R", "scene-1", 0)];
    let pairs = seed_approved_proposals(
        &db,
        "run-resumable-review",
        "set-resumable-review",
        &review_payloads,
    );
    db.execute(
        "UPDATE narrative_extraction_runs SET status = 'completed', completed_at = datetime('now') WHERE id = ?",
        &[Value::String("run-resumable-review".to_string())],
        "run",
    )
    .expect("mark completed");

    // Completed + applied → not resumable.
    let applied_payloads = [event_create_payload(
        "event-applied",
        "Applied",
        "scene-1",
        0,
    )];
    let applied_pairs =
        seed_approved_proposals(&db, "run-applied", "set-applied", &applied_payloads);
    let payload = build_prepare(
        "req-applied",
        "digest-applied",
        "set-applied",
        "run-applied",
        vec![(
            applied_pairs[0].0.clone(),
            applied_pairs[0].1.clone(),
            applied_payloads[0].clone(),
        )],
    );
    prepare_and_apply(&db, payload);
    db.execute(
        "UPDATE narrative_extraction_runs SET status = 'completed', completed_at = datetime('now') WHERE id = ?",
        &[Value::String("run-applied".to_string())],
        "run",
    )
    .expect("mark applied completed");

    let listed = narrative_extraction::narrative_extraction_list_resumable_runs(
        &db,
        ListResumableRunsPayload {
            project_id: "project-1".to_string(),
            surface_path_id: Some("chronicle.extract".to_string()),
            limit: Some(20),
        },
    )
    .expect("list");
    let ids: Vec<&str> = listed
        .as_array()
        .expect("array")
        .iter()
        .map(|row| row["runId"].as_str().unwrap())
        .collect();
    assert!(
        !ids.contains(&"run-resumable-pending"),
        "running without ProposalSet must not hide review restores"
    );
    assert!(ids.contains(&"run-resumable-review"));
    assert!(!ids.contains(&"run-applied"));
    // pairs used to keep approved revision alive for review run
    assert!(!pairs.is_empty());
}

#[test]
fn list_resumable_runs_prefers_older_review_over_crashed_running() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);

    // Older completed review with unapplied proposals.
    let review_payloads = [event_create_payload("event-old", "Old", "scene-1", 0)];
    let _pairs = seed_approved_proposals(&db, "run-old-review", "set-old-review", &review_payloads);
    db.execute(
        "UPDATE narrative_extraction_runs
            SET status = 'completed',
                started_at = '2026-01-01T00:00:00.000Z',
                completed_at = '2026-01-01T00:01:00.000Z'
          WHERE id = ?",
        &[Value::String("run-old-review".to_string())],
        "run",
    )
    .expect("mark old completed");

    // Newer crashed running run without ProposalSet.
    create_run_with_task(&db, "run-crash-running", "task-crash-running");
    db.execute(
        "UPDATE narrative_extraction_runs
            SET status = 'running',
                started_at = '2026-01-02T00:00:00.000Z'
          WHERE id = ?",
        &[Value::String("run-crash-running".to_string())],
        "run",
    )
    .expect("mark crash running");

    let listed = narrative_extraction::narrative_extraction_list_resumable_runs(
        &db,
        ListResumableRunsPayload {
            project_id: "project-1".to_string(),
            surface_path_id: Some("chronicle.extract".to_string()),
            limit: Some(20),
        },
    )
    .expect("list");
    let ids: Vec<&str> = listed
        .as_array()
        .expect("array")
        .iter()
        .map(|row| row["runId"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec!["run-old-review"]);
}

#[test]
fn relation_dependencies_in_summary_json_survive_append_revision() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    create_run_with_task(&db, "run-rel-deps", "task-rel-deps");

    let entity_a = "prop-entity-a";
    let entity_b = "prop-entity-b";
    let relation_id = "prop-relation-1";
    let summary = json!({
        "relationDependencies": {
            relation_id: [
                { "kind": "requires-resolution", "proposalId": entity_a },
                { "kind": "requires-resolution", "proposalId": entity_b }
            ]
        }
    });

    let saved = narrative_extraction::narrative_extraction_save_proposal_set(
        &db,
        SaveProposalSetPayload {
            run_id: "run-rel-deps".to_string(),
            project_id: "project-1".to_string(),
            proposal_set_id: Some("set-rel-deps".to_string()),
            set_kind: "codex.structure.extract.review@1".to_string(),
            summary_json: Some(summary.clone()),
            proposals: vec![
                ProposalSeed {
                    proposal_id: Some(entity_a.to_string()),
                    proposal_key: "entity-a".to_string(),
                    kind: "codex.entity.bind@1".to_string(),
                    payload_json: json!({ "narrativeEntityId": "ne-a", "canonicalName": "ライカ" }),
                    reconciliation_envelope: None,
                },
                ProposalSeed {
                    proposal_id: Some(entity_b.to_string()),
                    proposal_key: "entity-b".to_string(),
                    kind: "codex.entity.bind@1".to_string(),
                    payload_json: json!({ "narrativeEntityId": "ne-b", "canonicalName": "ベルカ" }),
                    reconciliation_envelope: None,
                },
                ProposalSeed {
                    proposal_id: Some(relation_id.to_string()),
                    proposal_key: "relation-1".to_string(),
                    kind: "codex.relation.create@1".to_string(),
                    payload_json: json!({
                        "subjectEntityId": "ne-a",
                        "objectEntityId": "ne-b",
                        "relation": {
                            "relationType": "friend",
                            "directionality": "symmetric",
                            "forwardLabel": "友人",
                            "inverseLabel": "友人"
                        },
                        "validity": "current"
                    }),
                    reconciliation_envelope: None,
                },
            ],
        },
    )
    .expect("save");

    let proposals = saved["proposals"].as_array().expect("proposals");
    assert_eq!(proposals.len(), 3);
    for proposal in proposals {
        let id = proposal["proposalId"].as_str().unwrap();
        assert!(
            id == entity_a || id == entity_b || id == relation_id,
            "stable client proposalId must be preserved, got {id}"
        );
    }

    let relation = proposals
        .iter()
        .find(|row| row["proposalId"] == relation_id)
        .expect("relation");
    let revision_id = relation["revisionId"].as_str().unwrap().to_string();

    // Approve-style revision overwrites domain payload without dependencies.
    narrative_extraction::narrative_extraction_append_revision(
        &db,
        AppendRevisionPayload {
            run_id: "run-rel-deps".to_string(),
            project_id: "project-1".to_string(),
            proposal_id: relation_id.to_string(),
            expected_current_revision_id: revision_id,
            payload_json: json!({
                "kind": "codex.relation.create",
                "fromCodexId": "codex-a",
                "toCodexId": "codex-b",
                "relationType": "friend",
                "forwardLabel": "友人",
                "inverseLabel": "友人",
                "directionality": "symmetric",
                "semanticKey": "friend:a:b"
            }),
            created_by: Some("reviewer".to_string()),
            reconciliation_envelope: None,
            inherit_reconciliation_envelope: None,
        },
    )
    .expect("append revision");

    let bundle = narrative_extraction::narrative_extraction_get_run_review_bundle(
        &db,
        RunRefPayload {
            run_id: "run-rel-deps".to_string(),
            project_id: "project-1".to_string(),
            chronicle_blocked_discard: None,
        },
    )
    .expect("bundle");

    let summary_json = &bundle["proposalSet"]["summaryJson"];
    assert_eq!(
        summary_json["relationDependencies"][relation_id][0]["proposalId"],
        entity_a
    );
    assert_eq!(
        summary_json["relationDependencies"][relation_id][1]["proposalId"],
        entity_b
    );

    let relation_row = bundle["proposals"]
        .as_array()
        .expect("proposals")
        .iter()
        .find(|row| row["proposalId"] == relation_id)
        .expect("relation row");
    assert!(
        relation_row["payloadJson"].get("dependencies").is_none(),
        "domain payload must not carry dependencies after approve revision"
    );
}

#[test]
fn client_proposal_ids_collide_across_runs_when_reused() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);

    create_run_with_task(&db, "run-collide-1", "task-collide-1");
    narrative_extraction::narrative_extraction_save_proposal_set(
        &db,
        SaveProposalSetPayload {
            run_id: "run-collide-1".to_string(),
            project_id: "project-1".to_string(),
            proposal_set_id: Some("set-collide-1".to_string()),
            set_kind: "codex.structure.extract.review@1".to_string(),
            summary_json: Some(json!({ "proposalCount": 1 })),
            proposals: vec![ProposalSeed {
                proposal_id: Some("codex-bind-1".to_string()),
                proposal_key: "entity-1".to_string(),
                kind: "codex.entity.bind@1".to_string(),
                payload_json: json!({ "canonicalName": "ライカ" }),
                reconciliation_envelope: None,
            }],
        },
    )
    .expect("first save should succeed");

    create_run_with_task(&db, "run-collide-2", "task-collide-2");
    let err = narrative_extraction::narrative_extraction_save_proposal_set(
        &db,
        SaveProposalSetPayload {
            run_id: "run-collide-2".to_string(),
            project_id: "project-1".to_string(),
            proposal_set_id: Some("set-collide-2".to_string()),
            set_kind: "codex.structure.extract.review@1".to_string(),
            summary_json: Some(json!({ "proposalCount": 1 })),
            proposals: vec![ProposalSeed {
                proposal_id: Some("codex-bind-1".to_string()),
                proposal_key: "entity-1".to_string(),
                kind: "codex.entity.bind@1".to_string(),
                payload_json: json!({ "canonicalName": "ライカ" }),
                reconciliation_envelope: None,
            }],
        },
    )
    .expect_err("reused client proposalId across runs must violate PRIMARY KEY");
    let message = format!("{err:#}");
    assert!(
        message.contains("UNIQUE")
            || message.contains("unique")
            || message.contains("constraint")
            || message.contains("PRIMARY"),
        "unexpected error: {message}"
    );
}

#[test]
fn distinct_client_proposal_ids_persist_across_consecutive_runs() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);

    create_run_with_task(&db, "run-unique-1", "task-unique-1");
    let first = narrative_extraction::narrative_extraction_save_proposal_set(
        &db,
        SaveProposalSetPayload {
            run_id: "run-unique-1".to_string(),
            project_id: "project-1".to_string(),
            proposal_set_id: Some("set-unique-1".to_string()),
            set_kind: "codex.structure.extract.review@1".to_string(),
            summary_json: Some(json!({ "proposalCount": 1 })),
            proposals: vec![ProposalSeed {
                proposal_id: Some("11111111-1111-4111-8111-111111111111".to_string()),
                proposal_key: "entity-1".to_string(),
                kind: "codex.entity.bind@1".to_string(),
                payload_json: json!({ "canonicalName": "ライカ" }),
                reconciliation_envelope: None,
            }],
        },
    )
    .expect("first unique save");

    create_run_with_task(&db, "run-unique-2", "task-unique-2");
    let second = narrative_extraction::narrative_extraction_save_proposal_set(
        &db,
        SaveProposalSetPayload {
            run_id: "run-unique-2".to_string(),
            project_id: "project-1".to_string(),
            proposal_set_id: Some("set-unique-2".to_string()),
            set_kind: "codex.structure.extract.review@1".to_string(),
            summary_json: Some(json!({ "proposalCount": 1 })),
            proposals: vec![ProposalSeed {
                proposal_id: Some("22222222-2222-4222-8222-222222222222".to_string()),
                proposal_key: "entity-1".to_string(),
                kind: "codex.entity.bind@1".to_string(),
                payload_json: json!({ "canonicalName": "ライカ" }),
                reconciliation_envelope: None,
            }],
        },
    )
    .expect("second unique save");

    assert_eq!(
        first["proposals"][0]["proposalId"],
        "11111111-1111-4111-8111-111111111111"
    );
    assert_eq!(
        second["proposals"][0]["proposalId"],
        "22222222-2222-4222-8222-222222222222"
    );
}

fn seed_deferred_proposal_with_decision(
    db: &Database,
    run_id: &str,
    proposal_set_id: &str,
    proposal_id: &str,
    decision_json: Value,
) {
    narrative_extraction::narrative_extraction_create_run(
        db,
        CreateRunPayload {
            run_id: Some(run_id.to_string()),
            project_id: "project-1".to_string(),
            surface_path_id: "chronicle.extract".to_string(),
            scope_json: json!({}),
            spec_json: json!({ "domain": "chronicle" }),
            spec_digest: format!("spec-{run_id}"),
            snapshot_digest: None,
            catalog_digest: None,
            registry_digest: None,
            coverage_json: None,
            tasks: vec![],
        },
    )
    .expect("create run");

    let saved = narrative_extraction::narrative_extraction_save_proposal_set(
        db,
        SaveProposalSetPayload {
            run_id: run_id.to_string(),
            project_id: "project-1".to_string(),
            proposal_set_id: Some(proposal_set_id.to_string()),
            set_kind: "chronicle.extract.review@1".to_string(),
            summary_json: None,
            proposals: vec![ProposalSeed {
                proposal_id: Some(proposal_id.to_string()),
                proposal_key: format!("{proposal_id}-key"),
                kind: "chronicle.event.create@1".to_string(),
                payload_json: json!({ "title": "Deferred proposal" }),
                reconciliation_envelope: None,
            }],
        },
    )
    .expect("save proposal set");

    let revision_id = saved["proposals"][0]["revisionId"]
        .as_str()
        .unwrap()
        .to_string();

    narrative_extraction::narrative_extraction_append_decision(
        db,
        AppendDecisionPayload {
            run_id: run_id.to_string(),
            project_id: "project-1".to_string(),
            proposal_id: proposal_id.to_string(),
            revision_id,
            decision: "deferred".to_string(),
            decision_json: Some(decision_json),
            created_by: Some("reviewer".to_string()),
        },
    )
    .expect("defer");
}

#[test]
fn list_resumable_runs_excludes_already_satisfied_deferred_only() {
    let db = migrated_db();

    seed_deferred_proposal_with_decision(
        &db,
        "run-deferred-satisfied",
        "set-deferred-satisfied",
        "prop-deferred-satisfied",
        json!({ "reason": "already-satisfied" }),
    );
    db.execute(
        "UPDATE narrative_extraction_runs SET status = 'completed', completed_at = datetime('now') WHERE id = ?",
        &[Value::String("run-deferred-satisfied".to_string())],
        "run",
    )
    .expect("mark completed");

    seed_deferred_proposal_with_decision(
        &db,
        "run-deferred-open",
        "set-deferred-open",
        "prop-deferred-open",
        json!({ "reason": "needs-more-context" }),
    );
    db.execute(
        "UPDATE narrative_extraction_runs SET status = 'completed', completed_at = datetime('now') WHERE id = ?",
        &[Value::String("run-deferred-open".to_string())],
        "run",
    )
    .expect("mark completed");

    let listed = narrative_extraction::narrative_extraction_list_resumable_runs(
        &db,
        ListResumableRunsPayload {
            project_id: "project-1".to_string(),
            surface_path_id: Some("chronicle.extract".to_string()),
            limit: Some(20),
        },
    )
    .expect("list");
    let ids: Vec<&str> = listed
        .as_array()
        .expect("array")
        .iter()
        .map(|row| row["runId"].as_str().unwrap())
        .collect();

    assert!(
        !ids.contains(&"run-deferred-satisfied"),
        "already-satisfied deferred alone must not keep run resumable"
    );
    assert!(
        ids.contains(&"run-deferred-open"),
        "deferred without already-satisfied must remain resumable"
    );
}

// ---- DR-CAS: 取り込みは年表の出来事を常に secret で作る ----

/// IR の資格（retrieval_admission の current.rs／disclosure.rs）が読む永続状態：
/// 提案の状態、現行の版、最新の human の承認、版の payload（disclosure.secret）と envelope。
fn retrieval_gate_state(db: &Database, proposal_id: &str) -> Value {
    db.with_conn(|conn| {
        let (status, current_revision_id): (String, Option<String>) = conn.query_row(
            "SELECT status, current_revision_id FROM narrative_proposals WHERE id = ?1",
            [proposal_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let decision: (
            String,
            String,
            String,
            String,
            String,
            String,
            Option<String>,
        ) = conn.query_row(
            "SELECT id, revision_id, decision, decision_json, actor_kind, actor_id, authority_scope
                   FROM narrative_proposal_decisions WHERE proposal_id = ?1
                  ORDER BY created_at DESC, id DESC LIMIT 1",
            [proposal_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            },
        )?;
        let (payload_json, envelope_digest, envelope_json): (
            String,
            Option<String>,
            Option<String>,
        ) = conn.query_row(
            "SELECT payload_json, reconciliation_envelope_digest, reconciliation_envelope_json
                   FROM narrative_proposal_revisions WHERE id = ?1",
            [current_revision_id.as_deref().expect("current revision")],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        Ok(json!({
            "status": status,
            "currentRevisionId": current_revision_id,
            "latestDecision": decision,
            "payloadJson": payload_json,
            "envelopeDigest": envelope_digest,
            "envelopeJson": envelope_json,
        }))
    })
    .expect("read retrieval gate state")
}

fn event_secret_and_reveal(db: &Database, event_id: &str) -> (i64, Option<String>) {
    db.with_conn(|conn| {
        conn.query_row(
            "SELECT secret, reveal_scene_id FROM events WHERE id = ?1 AND project_id = 'project-1'",
            [event_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(Into::into)
    })
    .expect("read applied Chronicle Event secret")
}

fn count_apply_commits(db: &Database) -> i64 {
    db.with_conn(|conn| {
        Ok(
            conn.query_row("SELECT COUNT(*) FROM narrative_apply_commits", [], |row| {
                row.get(0)
            })?,
        )
    })
    .expect("count apply commits")
}

/// 現行の形式の run を作り、版の disclosure.secret を与えて承認する。
fn seed_current_chronicle_approved_with_disclosure_secret(
    db: &Database,
    run_id: &str,
    event_id: &str,
    disclosure_secret: Value,
) -> (String, (String, String), Value) {
    insert_scene(db, "scene-1", 0);
    let payload = event_create_payload(event_id, "宿舎が砲撃される", "scene-1", 0);
    let set_id = current_chronicle_proposal_set_id(run_id);
    let mut pairs =
        seed_current_chronicle_proposals(db, run_id, &set_id, std::slice::from_ref(&payload));
    seal_run_as_current_chronicle(db, run_id);
    append_current_chronicle_revision_with_disclosure_secret(
        db,
        run_id,
        &mut pairs[0],
        &payload,
        disclosure_secret,
    );
    decide_proposal(db, run_id, &pairs[0], "approved");
    (set_id, pairs.remove(0), payload)
}

fn count_events(db: &Database) -> i64 {
    db.with_conn(|conn| Ok(conn.query_row("SELECT COUNT(*) FROM events", [], |row| row.get(0))?))
        .expect("count events")
}

#[test]
fn current_chronicle_apply_creates_unmarked_event_from_nonsecret_or_secret_revision() {
    // 版の disclosure.secret がどちらでも、取り込む出来事には印も reveal scene も付かない。
    for (case, version_secret) in [("nonsecret", false), ("secret", true)] {
        let db = migrated_db();
        let run_id = format!("run-cas-create-{case}");
        let event_id = format!("event-cas-create-{case}");
        let (set_id, pair, payload) = seed_current_chronicle_approved_with_disclosure_secret(
            &db,
            &run_id,
            &event_id,
            json!(version_secret),
        );
        let before = retrieval_gate_state(&db, &pair.0);
        let stored: Value =
            serde_json::from_str(before["payloadJson"].as_str().expect("payload")).unwrap();
        assert_eq!(stored["disclosure"]["secret"], json!(version_secret));
        assert_eq!(before["status"], "approved");

        let applied = prepare_and_apply(
            &db,
            build_prepare(
                &format!("{run_id}-apply"),
                &format!("{run_id}-plan"),
                &set_id,
                &run_id,
                vec![(pair.0.clone(), pair.1.clone(), payload)],
            ),
        );
        assert_eq!(applied["status"], "applied");

        assert_eq!(
            event_secret_and_reveal(&db, &event_id),
            (0, None),
            "{case}: Chronicle Event must be unmarked with no reveal Scene"
        );
        // IR の資格が読む状態（提案の状態・現行の版・最新の承認・版の secret と envelope）は
        // 取り込みで変わらない。版の secret は取り込み後も承認時の値のまま。
        let after = retrieval_gate_state(&db, &pair.0);
        assert_eq!(
            after, before,
            "{case}: retrieval gate state must not change"
        );
        assert_eq!(after["status"], "approved");
        assert_eq!(after["currentRevisionId"], json!(pair.1));
        let after_payload: Value =
            serde_json::from_str(after["payloadJson"].as_str().expect("payload")).unwrap();
        assert_eq!(after_payload["disclosure"]["secret"], json!(version_secret));
    }
}

#[test]
fn current_chronicle_apply_rejects_secret_operation_even_for_nonsecret_revision() {
    let db = migrated_db();
    let run_id = "run-cas-current-secret-op";
    let (set_id, pair, payload) = seed_current_chronicle_approved_with_disclosure_secret(
        &db,
        run_id,
        "event-cas-current-secret-op",
        json!(false),
    );
    let mut forged = payload.clone();
    forged["secret"] = json!(true);
    enable_manual_apply(&db);

    let error = narrative_extraction::narrative_extraction_prepare_commit(
        &db,
        build_prepare(
            "req-cas-current-secret-op",
            "ignored",
            &set_id,
            run_id,
            vec![(pair.0.clone(), pair.1.clone(), forged)],
        ),
    )
    .expect_err("a secret Chronicle Event operation must be refused");
    assert!(
        error
            .to_string()
            .contains("NEX_CHRONICLE_APPLY_SECRET_FORBIDDEN"),
        "unexpected secret operation error: {error:#}"
    );
    assert_eq!(count_apply_commits(&db), 0);
    assert_eq!(count_events(&db), 0);
}

#[test]
fn legacy_chronicle_apply_rejects_reveal_scene_operation() {
    // 旧形式は operation の payload をそのまま比較する。secret: false でも、非 null の
    // 開示シーンを持つ操作は、共通の検査で拒む（取り込みは開示シーンを入れない。確認 104）。
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let mut payload = event_create_payload("event-cas-legacy-reveal", "Legacy", "scene-1", 0);
    payload["secret"] = json!(false);
    payload["revealSceneId"] = json!("scene-1");
    let pairs = seed_approved_proposals(
        &db,
        "run-cas-legacy-reveal",
        "set-cas-legacy-reveal",
        std::slice::from_ref(&payload),
    );
    enable_manual_apply(&db);

    let error = narrative_extraction::narrative_extraction_prepare_commit(
        &db,
        build_prepare(
            "req-cas-legacy-reveal",
            "ignored",
            "set-cas-legacy-reveal",
            "run-cas-legacy-reveal",
            vec![(pairs[0].0.clone(), pairs[0].1.clone(), payload)],
        ),
    )
    .expect_err("the legacy branch must not create a Chronicle Event with a reveal scene");
    assert!(
        error
            .to_string()
            .contains("NEX_CHRONICLE_APPLY_SECRET_FORBIDDEN"),
        "unexpected legacy reveal operation error: {error:#}"
    );
    assert_eq!(count_apply_commits(&db), 0);
    assert_eq!(count_events(&db), 0);
}

#[test]
fn legacy_chronicle_apply_rejects_secret_operation() {
    let db = migrated_db();
    insert_scene(&db, "scene-1", 0);
    let mut payload = event_create_payload("event-cas-legacy-secret", "Legacy", "scene-1", 0);
    payload["secret"] = json!(true);
    let pairs = seed_approved_proposals(
        &db,
        "run-cas-legacy-secret",
        "set-cas-legacy-secret",
        std::slice::from_ref(&payload),
    );
    enable_manual_apply(&db);

    let error = narrative_extraction::narrative_extraction_prepare_commit(
        &db,
        build_prepare(
            "req-cas-legacy-secret",
            "ignored",
            "set-cas-legacy-secret",
            "run-cas-legacy-secret",
            vec![(pairs[0].0.clone(), pairs[0].1.clone(), payload)],
        ),
    )
    .expect_err("the legacy branch must not create a secret Chronicle Event");
    assert!(
        error
            .to_string()
            .contains("NEX_CHRONICLE_APPLY_SECRET_FORBIDDEN"),
        "unexpected legacy secret operation error: {error:#}"
    );
    assert_eq!(count_apply_commits(&db), 0);
    assert_eq!(count_events(&db), 0);
}

#[test]
fn current_chronicle_revision_with_non_boolean_disclosure_secret_cannot_be_approved_or_applied() {
    // 既存の版の検証（validate_chronicle_scene_event_proposal_payload）が、規則の変更の後も
    // bool でない disclosure.secret の版を、承認でも取り込みでも通さないことの固定。
    // commit.rs に足した bool の ensure（DR-CAS-3）は予備の検査で、この検証が先に拒むため
    // この試験では到達しない。
    for (case, malformed) in [
        ("string", json!("false")),
        ("number", json!(0)),
        ("null", Value::Null),
    ] {
        let db = migrated_db();
        let run_id = format!("run-cas-malformed-{case}");
        let event_id = format!("event-cas-malformed-{case}");
        insert_scene(&db, "scene-1", 0);
        let payload = event_create_payload(&event_id, "宿舎が砲撃される", "scene-1", 0);
        let set_id = current_chronicle_proposal_set_id(&run_id);
        let mut pairs =
            seed_current_chronicle_proposals(&db, &run_id, &set_id, std::slice::from_ref(&payload));
        seal_run_as_current_chronicle(&db, &run_id);
        append_current_chronicle_revision_with_disclosure_secret(
            &db,
            &run_id,
            &mut pairs[0],
            &payload,
            malformed.clone(),
        );
        let refused = append_decision(&db, &run_id, &pairs[0], "approved", None)
            .expect_err("a malformed disclosure.secret must not be approvable");
        let refused = refused.to_string();
        assert!(
            refused.contains("NEX_PROPOSAL_PAYLOAD_MISMATCH")
                && refused.contains("payload is invalid"),
            "{case}: unexpected approval error: {refused}"
        );

        // 承認済みの版を、保存の後に崩した場合。
        append_current_chronicle_revision(&db, &run_id, &mut pairs[0], &payload);
        decide_proposal(&db, &run_id, &pairs[0], "approved");
        db.with_conn(|conn| {
            let raw: String = conn.query_row(
                "SELECT payload_json FROM narrative_proposal_revisions WHERE id = ?1",
                [&pairs[0].1],
                |row| row.get(0),
            )?;
            let mut stored: Value = serde_json::from_str(&raw)?;
            stored["disclosure"]["secret"] = malformed.clone();
            conn.execute(
                "UPDATE narrative_proposal_revisions SET payload_json = ?1 WHERE id = ?2",
                rusqlite::params![stored.to_string(), pairs[0].1],
            )?;
            Ok(())
        })
        .expect("corrupt the stored Revision after approval");
        enable_manual_apply(&db);

        let error = narrative_extraction::narrative_extraction_prepare_commit(
            &db,
            build_prepare(
                &format!("req-cas-malformed-{case}"),
                "ignored",
                &set_id,
                &run_id,
                vec![(pairs[0].0.clone(), pairs[0].1.clone(), payload)],
            ),
        )
        .expect_err("a corrupted disclosure.secret must not compile into an operation");
        let error = error.to_string();
        assert!(
            error.contains("NEX_PROPOSAL_PAYLOAD_MISMATCH") && error.contains("payload is invalid"),
            "{case}: unexpected corrupted Revision error: {error}"
        );
        assert_eq!(count_apply_commits(&db), 0);
    }
}

#[test]
fn current_chronicle_unmarked_event_survives_undo_and_redo() {
    let db = migrated_db();
    let run_id = "run-cas-undo-redo";
    let event_id = "event-cas-undo-redo";
    let (set_id, pair, payload) =
        seed_current_chronicle_approved_with_disclosure_secret(&db, run_id, event_id, json!(false));
    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-cas-undo-redo",
            "plan-cas-undo-redo",
            &set_id,
            run_id,
            vec![(pair.0.clone(), pair.1.clone(), payload)],
        ),
    );
    let commit_id = applied["commitId"].as_str().expect("commit id").to_string();
    let gate_after_apply = retrieval_gate_state(&db, &pair.0);

    let undo_payload = |request_id: &str| UndoCommitPayload {
        project_id: "project-1".to_string(),
        session_id: "sess-cas-undo-redo".to_string(),
        surface: None,
        commit_id: Some(commit_id.clone()),
        request_id: Some(request_id.to_string()),
    };
    narrative_extraction::narrative_extraction_undo_commit(&db, undo_payload("undo-cas-undo-redo"))
        .expect("undo");
    narrative_extraction::narrative_extraction_redo_commit(&db, undo_payload("redo-cas-undo-redo"))
        .expect("redo");
    assert_eq!(
        event_secret_and_reveal(&db, event_id),
        (0, None),
        "Redo must restore the Event without a secret mark or reveal scene"
    );
    // SRD/1 X (確認 138): undo removes the Event, so Native revokes the approval.
    // Redo restores the Event, never the approval; the revision is untouched.
    let gate = retrieval_gate_state(&db, &pair.0);
    assert_eq!(gate["status"], json!("rejected"));
    assert_eq!(gate["latestDecision"][2], json!("rejected"));
    let detail: Value = serde_json::from_str(gate["latestDecision"][3].as_str().expect("detail"))
        .expect("decision detail");
    assert_eq!(detail["cause"], json!("event-removed"));
    assert_eq!(detail["removedVia"], json!("commit-undo"));
    for unchanged in [
        "currentRevisionId",
        "payloadJson",
        "envelopeDigest",
        "envelopeJson",
    ] {
        assert_eq!(gate[unchanged], gate_after_apply[unchanged], "{unchanged}");
    }
}

#[test]
fn current_chronicle_prepared_before_the_rule_is_refused_and_can_be_prepared_again() {
    // 規則の前に prepare された計画（secret=true の操作）は、apply で拒否・無効化される。
    // その後、同じ提案の組を新しい request で prepare し直して取り込める。
    let db = migrated_db();
    let run_id = "run-cas-stale-plan";
    let event_id = "event-cas-stale-plan";
    let (set_id, pair, payload) =
        seed_current_chronicle_approved_with_disclosure_secret(&db, run_id, event_id, json!(false));
    enable_manual_apply(&db);
    let prepare = build_prepare(
        "req-cas-stale-plan-1",
        "plan-cas-stale-plan-1",
        &set_id,
        run_id,
        vec![(pair.0.clone(), pair.1.clone(), payload.clone())],
    );
    let prepared = narrative_extraction::narrative_extraction_prepare_commit(&db, prepare.clone())
        .expect("prepare");
    let prepared_commit_id = prepared["preparedCommitId"].as_str().unwrap().to_string();

    // 規則の前に準備された計画を再現する。
    db.with_conn(|conn| {
        let raw: String = conn.query_row(
            "SELECT prepared_plan_json FROM narrative_apply_commits WHERE id = ?1",
            [&prepared_commit_id],
            |row| row.get(0),
        )?;
        let mut plan: Value = serde_json::from_str(&raw)?;
        plan["operations"][0]["payload"]["secret"] = json!(true);
        plan["operations"][0]["payload"]["revealSceneId"] = json!("scene-1");
        conn.execute(
            "UPDATE narrative_apply_commits SET prepared_plan_json = ?1 WHERE id = ?2",
            rusqlite::params![plan.to_string(), prepared_commit_id],
        )?;
        Ok(())
    })
    .expect("rewrite the sealed plan as a pre-rule plan");

    let error = narrative_extraction::narrative_extraction_apply_commit(
        &db,
        ApplyCommitPayload {
            project_id: "project-1".to_string(),
            prepared_commit_id: prepared_commit_id.clone(),
            request_id: prepare.request_id.clone(),
            session_id: prepare.session_id.clone(),
            expected_version: prepared["version"].as_i64(),
        },
    )
    .expect_err("a pre-rule plan with a secret operation must be refused at Apply");
    assert!(
        error
            .to_string()
            .contains("NEX_CHRONICLE_APPLY_SECRET_FORBIDDEN"),
        "unexpected stale plan error: {error:#}"
    );
    let commit_status: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT status FROM narrative_apply_commits WHERE id = ?1",
                [&prepared_commit_id],
                |row| row.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(commit_status, "invalidated");
    assert_eq!(count_events(&db), 0);

    let applied = prepare_and_apply(
        &db,
        build_prepare(
            "req-cas-stale-plan-2",
            "plan-cas-stale-plan-2",
            &set_id,
            run_id,
            vec![(pair.0.clone(), pair.1.clone(), payload)],
        ),
    );
    assert_eq!(applied["status"], "applied");
    assert_eq!(event_secret_and_reveal(&db, event_id), (0, None));
}

// --- 取り込みの取り消し・やり直しと、スナップショットの復元（DR-SRC-12） --------
//
// 復元の後も、取り込み（Chronicle の commit）の取り消し・やり直しはできる。
// 取り消しには専用の守りがある（出来事が、取り込んだ時の snapshot のままでなければ
// NEX_COMMIT_EVENT_EDITED で拒む）。復元の後の編集が、取り消しで巻き戻らないことを、
// 実際の復元（apply_project_snapshot_restore）を通して確かめる。

#[path = "../test-support/snapshot_restore.rs"]
mod snapshot_restore;

mod commit_undo_after_restore {
    use super::*;
    use grimodex_db::agent_writes::{
        agent_event_delete_with_authority_impl, agent_event_set_participants_with_authority_impl,
        agent_event_update_with_authority_impl, agent_scene_event_mutate_with_authority_impl,
        AgentEventIdPayload, AgentEventParticipantsPayload, AgentEventUpdatePayload,
        AgentSceneEventPayload, RendererCanonicalWriteContext,
    };
    use grimodex_db::narrative_extraction::change_feed::NarrativeChangeOrigin;
    use grimodex_db::project_snapshots::RestoreScope;

    const PROJECT: &str = "project-1";
    const RESTORE_SESSION: &str = "sess-restore";

    fn human_context(request_id: &str) -> RendererCanonicalWriteContext {
        RendererCanonicalWriteContext {
            request_id: request_id.to_string(),
            event_uid: format!("uid-{request_id}"),
            authority_session_id: None,
            origin: NarrativeChangeOrigin::Human,
            authority_route: "human-direct".to_string(),
            caller: "human-ui".to_string(),
            controls: [
                "runtime-policy",
                "actor-context",
                "typed-writer",
                "occ",
                "change-event",
                "change-feed",
            ]
            .into_iter()
            .map(str::to_string)
            .collect(),
            provenance: None,
            writes_authority_protected_field: false,
            original_transaction_id: None,
            undo_journal_id: None,
            context_mode: None,
            icon: None,
            children_budget: None,
            notes: None,
            canonical_payload: None,
        }
    }

    fn scalar(db: &Database, sql: &str) -> i64 {
        db.with_conn(|conn| Ok(conn.query_row(sql, [], |row| row.get(0))?))
            .expect("scalar query")
    }

    fn event_version(db: &Database, id: &str) -> i64 {
        scalar(db, &format!("SELECT version FROM events WHERE id = '{id}'"))
    }

    fn event_title(db: &Database, id: &str) -> String {
        db.with_conn(|conn| {
            Ok(conn
                .query_row("SELECT title FROM events WHERE id = ?1", [id], |row| {
                    row.get::<_, String>(0)
                })
                .unwrap_or_else(|_| "ABSENT".to_string()))
        })
        .expect("event title")
    }

    /// 作者が画面で出来事を編集する（人の書き込み経路。版は 1 つ進む）。
    fn author_edit_title(db: &Database, id: &str, request_id: &str, title: &str) {
        agent_event_update_with_authority_impl(
            db,
            serde_json::from_value::<AgentEventUpdatePayload>(json!({
                "projectId": PROJECT, "sessionId": "sess-author", "surface": "manual",
                "eventId": id, "baseVersion": event_version(db, id), "title": title
            }))
            .expect("update payload"),
            human_context(request_id),
        )
        .expect("author edits the event title");
    }

    fn author_delete(db: &Database, id: &str, request_id: &str) {
        agent_event_delete_with_authority_impl(
            db,
            serde_json::from_value::<AgentEventIdPayload>(json!({
                "projectId": PROJECT, "sessionId": "sess-author", "surface": "manual",
                "eventId": id, "baseVersion": event_version(db, id)
            }))
            .expect("delete payload"),
            human_context(request_id),
        )
        .expect("author deletes the event");
    }

    fn author_set_participants(db: &Database, id: &str, request_id: &str, codex: &[&str]) {
        agent_event_set_participants_with_authority_impl(
            db,
            serde_json::from_value::<AgentEventParticipantsPayload>(json!({
                "projectId": PROJECT, "sessionId": "sess-author", "surface": "manual",
                "eventId": id, "baseVersion": event_version(db, id), "codexEntryIds": codex
            }))
            .expect("participants payload"),
            human_context(request_id),
        )
        .expect("author sets the participants");
    }

    fn author_unlink_scene(db: &Database, id: &str, scene: &str, request_id: &str) {
        agent_scene_event_mutate_with_authority_impl(
            db,
            serde_json::from_value::<AgentSceneEventPayload>(json!({
                "requestId": request_id, "projectId": PROJECT, "sessionId": "sess-author",
                "surface": "manual", "sceneId": scene, "eventId": id
            }))
            .expect("scene link payload"),
            false,
            Some(human_context(request_id)),
        )
        .expect("author unlinks the scene");
    }

    fn snapshot(db: &Database, snapshot_id: &str) {
        snapshot_restore::snapshot(db, PROJECT, snapshot_id);
    }

    /// 実際の復元（Body の scope。出来事・場面の紐づき・参加者を含む）。
    fn restore_body(db: &Database, request_id: &str, snapshot_id: &str) -> bool {
        snapshot_restore::restore(
            db,
            PROJECT,
            RESTORE_SESSION,
            request_id,
            snapshot_id,
            vec![RestoreScope::Body],
        )
        .expect("restore the snapshot")
    }

    fn replay_payload(commit_id: &str, request_id: &str) -> UndoCommitPayload {
        UndoCommitPayload {
            project_id: PROJECT.to_string(),
            session_id: "sess-replay".to_string(),
            surface: None,
            commit_id: Some(commit_id.to_string()),
            request_id: Some(request_id.to_string()),
        }
    }

    fn undo(db: &Database, commit_id: &str, request_id: &str) -> anyhow::Result<Value> {
        narrative_extraction::narrative_extraction_undo_commit(
            db,
            replay_payload(commit_id, request_id),
        )
    }

    fn redo(db: &Database, commit_id: &str, request_id: &str) -> anyhow::Result<Value> {
        narrative_extraction::narrative_extraction_redo_commit(
            db,
            replay_payload(commit_id, request_id),
        )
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

    fn prepared_db() -> Database {
        let db = migrated_db();
        snapshot_restore::seed_restore_prerequisites(&db, PROJECT, RESTORE_SESSION);
        db.execute(
            "INSERT INTO codex_entries (id, project_id, type, name, version, created_at, updated_at)
             VALUES ('codex-p1', 'project-1', 'character', '参加者', 0, 't', 't')",
            &[],
            "run",
        )
        .expect("seed a codex entry (participants, and a Codex-only restore)");
        db
    }

    /// 取り込みの 1 件（current Chronicle の経路。場面 1 つに紐づく出来事 1 つ）。
    fn apply_one(db: &Database) -> String {
        let applied = apply_current_chronicle_event(
            db,
            "run-restore-one",
            "event-restore-one",
            "取り込んだ出来事",
        );
        assert_eq!(applied["status"], "applied");
        applied["commitId"].as_str().expect("commit id").to_string()
    }

    /// 取り込みの 3 件（出来事 3 つ、いずれも場面 1 つに紐づく。1 つに参加者）。
    fn apply_three(db: &Database) -> String {
        insert_scene(db, "scene-1", 3);
        let payloads = [
            event_create_payload("event-a", "A", "scene-1", 3),
            event_create_payload("event-b", "B", "scene-1", 3),
            event_create_payload("event-c", "C", "scene-1", 3),
        ];
        let pairs = seed_approved_proposals(db, "run-restore-three", "set-three", &payloads);
        let ops = pairs
            .iter()
            .zip(payloads.iter())
            .map(|(pair, payload)| (pair.0.clone(), pair.1.clone(), payload.clone()))
            .collect();
        let applied = prepare_and_apply(
            db,
            build_prepare(
                "req-restore-three",
                "digest-restore-three",
                "set-three",
                "run-restore-three",
                ops,
            ),
        );
        assert_eq!(applied["status"], "applied");
        applied["commitId"].as_str().expect("commit id").to_string()
    }

    fn assert_code(result: anyhow::Result<Value>, code: &str, what: &str) {
        let error = result.expect_err(what);
        assert!(
            format!("{error:#}").contains(code),
            "{what}: expected {code}, got {error:#}"
        );
    }

    fn event_count(db: &Database) -> i64 {
        scalar(
            db,
            "SELECT COUNT(*) FROM events WHERE project_id = 'project-1'",
        )
    }

    #[test]
    fn commit_redo_restores_event_date_origin() -> anyhow::Result<()> {
        let db = prepared_db();
        let applied = apply_current_chronicle_event(&db, "origin-run", "event", "Event");
        let commit = applied["commitId"].as_str().unwrap();
        let journal = applied["journalId"].as_str().unwrap();
        undo(&db, commit, "origin-undo")?;
        assert_eq!(event_count(&db), 0);
        db.with_conn(|conn| {
            assert_eq!(
                conn.execute(
                    "UPDATE narrative_commit_journals SET after_json = json_set(after_json,
                        '$.entities[0].snapshot.eventData.dateOrigin', 'app-provisional')
                     WHERE id = ?1 AND json_extract(after_json, '$.entities[0].entityId') = 'event'",
                    [journal],
                )?,
                1
            );
            Ok(())
        })?;
        redo(&db, commit, "origin-redo")?;
        assert_eq!(
            scalar(&db, "SELECT COUNT(*) FROM events WHERE id = 'event' AND date_origin = 'app-provisional'"),
            1
        );
        Ok(())
    }

    #[test]
    fn undo_accepts_an_unedited_event_from_a_pre_author_column_journal() -> anyhow::Result<()> {
        let db = prepared_db();
        let applied = apply_current_chronicle_event(&db, "legacy-run", "event", "Event");
        let journal = applied["journalId"].as_str().unwrap();
        db.with_conn(|conn| {
            // 旧版の journal は未設定の作者の鍵を持たない。live の出来事は編集しない。
            assert_eq!(
                conn.execute(
                    "UPDATE narrative_commit_journals
                     SET after_json = json_remove(
                         after_json, '$.entities[0].snapshot.eventData.authorRevealSceneId')
                     WHERE id = ?1 AND json_extract(after_json, '$.entities[0].entityId') = 'event'",
                    [journal],
                )?,
                1
            );
            Ok(())
        })?;
        let undone = undo(&db, applied["commitId"].as_str().unwrap(), "legacy-undo")?;
        assert_eq!(undone["status"], "undone");
        assert_eq!(event_count(&db), 0);
        Ok(())
    }

    /// (a) 取り込み → スナップショット → 編集 → 復元 → 編集 → 取り消し。
    /// 復元の後の編集は、取り消しで消えない。
    #[test]
    fn undo_after_restore_and_a_later_edit_is_refused_and_the_edit_stays() {
        let db = prepared_db();
        let commit = apply_one(&db);
        snapshot(&db, "snap-a");
        author_edit_title(&db, "event-restore-one", "a-edit-1", "復元の前の編集");
        assert!(!restore_body(&db, "restore-a", "snap-a"));
        assert_eq!(event_title(&db, "event-restore-one"), "取り込んだ出来事");

        author_edit_title(&db, "event-restore-one", "a-edit-2", "復元の後の編集");
        let version = event_version(&db, "event-restore-one");
        assert_code(
            undo(&db, &commit, "a-undo"),
            "NEX_COMMIT_EVENT_EDITED",
            "undo after an edit that followed the restore",
        );
        assert_eq!(event_title(&db, "event-restore-one"), "復元の後の編集");
        assert_eq!(event_version(&db, "event-restore-one"), version);
        assert_eq!(commit_status(&db, &commit), "applied");
    }

    /// (b) 取り込み → スナップショット → 編集 → 復元（Body）→ 取り消し。Body の復元は場面の
    /// 紐づきの incarnation token を振り直すので、出来事は取り込んだ時の snapshot と一致せず、
    /// 取り消しは拒まれる（編集が無くても。拒まれるのは安全な側。復元の後の編集は無い）。
    #[test]
    fn undo_right_after_a_body_restore_is_refused_because_the_scene_link_was_reissued() {
        let db = prepared_db();
        let commit = apply_one(&db);
        snapshot(&db, "snap-b");
        author_edit_title(&db, "event-restore-one", "b-edit-1", "復元の前の編集");
        assert!(!restore_body(&db, "restore-b", "snap-b"));
        assert_eq!(event_title(&db, "event-restore-one"), "取り込んだ出来事");

        assert_code(
            undo(&db, &commit, "b-undo"),
            "NEX_COMMIT_EVENT_EDITED",
            "undo right after a Body restore",
        );
        assert_eq!(event_count(&db), 1);
        assert_eq!(event_title(&db, "event-restore-one"), "取り込んだ出来事");
        assert_eq!(commit_status(&db, &commit), "applied");
    }

    /// 確認 88 の点検（peer の指摘 6）。出来事の作成は、版だけでなく出来事の全体を比べる。
    /// 復元が枝を作っても（取り込み → 作者が編集 → S1 を取る → さらに編集 → S1 へ復元）、
    /// 復元の後に作者が書いていない出来事は、取り込んだ時の内容と一致せず、取り消しは拒まれ、
    /// 復元で戻した出来事は残る。
    #[test]
    fn undo_after_a_restore_to_a_branch_never_removes_the_restored_event() {
        let db = prepared_db();
        let commit = apply_one(&db);
        author_edit_title(&db, "event-restore-one", "br-edit-1", "枝の題");
        snapshot(&db, "snap-branch");
        author_edit_title(&db, "event-restore-one", "br-edit-2", "枝の後の編集");
        assert!(!restore_body(&db, "restore-branch", "snap-branch"));
        assert_eq!(event_title(&db, "event-restore-one"), "枝の題");

        assert_code(
            undo(&db, &commit, "br-undo"),
            "NEX_COMMIT_EVENT_EDITED",
            "undo after a restore to a branch the commit never made",
        );
        assert_eq!(event_count(&db), 1);
        assert_eq!(event_title(&db, "event-restore-one"), "枝の題");
        assert_eq!(commit_status(&db, &commit), "applied");
    }

    /// (b) 出来事に触れない復元（Codex の scope）の後は、取り込んだ時のままなので、取り消し・
    /// やり直しが通る。取り消しは出来事と紐づきを消し、やり直しは戻す。
    #[test]
    fn undo_and_redo_after_a_codex_only_restore_work_as_before() {
        let db = prepared_db();
        let commit = apply_one(&db);
        snapshot(&db, "snap-b2");
        db.execute(
            "UPDATE codex_entries SET name = '復元の前の編集' WHERE id = 'codex-p1'",
            &[],
            "run",
        )
        .expect("edit the codex entry before the restore");
        let no_op = snapshot_restore::restore(
            &db,
            PROJECT,
            RESTORE_SESSION,
            "restore-b2",
            "snap-b2",
            vec![RestoreScope::Codex],
        )
        .expect("restore the Codex scope");
        assert!(!no_op);
        assert_eq!(
            scalar(&db, "SELECT COUNT(*) FROM narrative_change_transactions WHERE source_domain = 'project.snapshot.restore'"),
            1
        );

        let undone = undo(&db, &commit, "b2-undo").expect("undo after a Codex-only restore");
        assert_eq!(undone["status"], "undone");
        assert_eq!(event_count(&db), 0);
        assert_eq!(scalar(&db, "SELECT COUNT(*) FROM scene_events"), 0);

        let redone = redo(&db, &commit, "b2-redo").expect("redo after a Codex-only restore");
        assert_eq!(redone["status"], "redone");
        assert_eq!(event_count(&db), 1);
        assert_eq!(event_title(&db, "event-restore-one"), "取り込んだ出来事");
        assert_eq!(scalar(&db, "SELECT COUNT(*) FROM scene_events"), 1);
    }

    /// (b) 出来事に触れない復元の後でも、出来事を編集してから取り消せば拒まれ、編集は残る。
    #[test]
    fn undo_after_a_codex_only_restore_and_an_event_edit_is_refused_and_the_edit_stays() {
        let db = prepared_db();
        let commit = apply_one(&db);
        snapshot(&db, "snap-b3");
        db.execute(
            "UPDATE codex_entries SET name = '復元の前の編集' WHERE id = 'codex-p1'",
            &[],
            "run",
        )
        .expect("edit the codex entry before the restore");
        snapshot_restore::restore(
            &db,
            PROJECT,
            RESTORE_SESSION,
            "restore-b3",
            "snap-b3",
            vec![RestoreScope::Codex],
        )
        .expect("restore the Codex scope");
        author_edit_title(&db, "event-restore-one", "b3-edit", "復元の後の編集");

        assert_code(
            undo(&db, &commit, "b3-undo"),
            "NEX_COMMIT_EVENT_EDITED",
            "undo after a Codex-only restore and an event edit",
        );
        assert_eq!(event_title(&db, "event-restore-one"), "復元の後の編集");
    }

    /// (c) 取り込み → スナップショット → 取り消し（出来事が消える）→ 復元（出来事が戻る）→
    /// 編集 → やり直し。出来事が既にあるので、やり直しは拒まれ、復元の後の編集は残る。
    #[test]
    fn redo_after_a_restore_brought_the_event_back_is_refused_and_the_edit_stays() {
        let db = prepared_db();
        let commit = apply_one(&db);
        snapshot(&db, "snap-c");
        undo(&db, &commit, "c-undo").expect("undo before the restore");
        assert_eq!(event_count(&db), 0);
        assert!(!restore_body(&db, "restore-c", "snap-c"));
        assert_eq!(event_count(&db), 1);

        author_edit_title(&db, "event-restore-one", "c-edit", "復元の後の編集");
        let version = event_version(&db, "event-restore-one");
        assert_code(
            redo(&db, &commit, "c-redo"),
            "NEX_COMMIT_EVENT_EDITED",
            "redo over the restored event",
        );
        assert_eq!(event_title(&db, "event-restore-one"), "復元の後の編集");
        assert_eq!(event_version(&db, "event-restore-one"), version);
        assert_eq!(commit_status(&db, &commit), "undone");
        assert_eq!(event_count(&db), 1);
    }

    /// (c) 編集が無くても、出来事が既にあれば、やり直しは拒まれる（二重に作らない）。
    #[test]
    fn redo_after_a_restore_brought_the_event_back_never_creates_a_second_one() {
        let db = prepared_db();
        let commit = apply_one(&db);
        snapshot(&db, "snap-c2");
        undo(&db, &commit, "c2-undo").expect("undo before the restore");
        assert!(!restore_body(&db, "restore-c2", "snap-c2"));
        assert_eq!(event_count(&db), 1);

        assert!(redo(&db, &commit, "c2-redo").is_err());
        assert_eq!(event_count(&db), 1);
        assert_eq!(commit_status(&db, &commit), "undone");
    }

    /// (d) 取り込み → スナップショット → 出来事を画面で消す → 復元（戻る）→ 取り消し。
    /// 復元で戻った出来事の場面の紐づきは token が振り直されているので、取り消しは拒まれ、
    /// 戻った出来事はそのまま残る（作者の編集も、取り消しによる削除も起きない）。
    #[test]
    fn undo_after_the_event_was_deleted_and_restored_is_refused_and_the_event_stays() {
        let db = prepared_db();
        let commit = apply_one(&db);
        snapshot(&db, "snap-d");
        author_delete(&db, "event-restore-one", "d-delete");
        assert_eq!(event_count(&db), 0);
        assert!(!restore_body(&db, "restore-d", "snap-d"));
        assert_eq!(event_count(&db), 1);

        assert_code(
            undo(&db, &commit, "d-undo"),
            "NEX_COMMIT_EVENT_EDITED",
            "undo of the restored event",
        );
        assert_eq!(event_count(&db), 1);
        assert_eq!(commit_status(&db, &commit), "applied");
    }

    /// (d) 復元で戻った出来事を、作者が編集すれば、取り消しは拒まれる。
    #[test]
    fn undo_after_the_event_was_deleted_restored_and_edited_is_refused() {
        let db = prepared_db();
        let commit = apply_one(&db);
        snapshot(&db, "snap-d2");
        author_delete(&db, "event-restore-one", "d2-delete");
        assert!(!restore_body(&db, "restore-d2", "snap-d2"));
        author_edit_title(&db, "event-restore-one", "d2-edit", "復元の後の編集");

        assert_code(
            undo(&db, &commit, "d2-undo"),
            "NEX_COMMIT_EVENT_EDITED",
            "undo after deleting, restoring and editing",
        );
        assert_eq!(event_title(&db, "event-restore-one"), "復元の後の編集");
    }

    /// (f) 3 つの出来事を取り込む。出来事に触れない復元の後に、一部だけを編集したら、取り消し
    /// 全体が拒まれる（一部だけ巻き戻らない）。編集の種類は、題名・参加者・場面の紐づき。
    fn three_events_with_one_edited_after_restore(
        tag: &str,
        edit: impl Fn(&Database),
    ) -> (Database, String) {
        let db = prepared_db();
        let commit = apply_three(&db);
        snapshot(&db, &format!("snap-{tag}"));
        // 復元で戻す差を作る。出来事・紐づきに触れない復元（Codex の scope）にして、
        // 場面の紐づきの token の振り直しが拒否の原因にならないようにする（拒否の原因を
        // 復元の後の編集だけにする）。
        db.execute(
            "UPDATE codex_entries SET name = '復元の前の編集' WHERE id = 'codex-p1'",
            &[],
            "run",
        )
        .expect("edit the codex entry before the restore");
        let no_op = snapshot_restore::restore(
            &db,
            PROJECT,
            RESTORE_SESSION,
            &format!("restore-{tag}"),
            &format!("snap-{tag}"),
            vec![RestoreScope::Codex],
        )
        .expect("restore the Codex scope");
        assert!(!no_op);
        assert_eq!(event_title(&db, "event-a"), "A");
        edit(&db);
        let before = (
            event_count(&db),
            scalar(&db, "SELECT COUNT(*) FROM scene_events"),
        );
        assert_code(
            undo(&db, &commit, &format!("{tag}-undo")),
            "NEX_COMMIT_EVENT_EDITED",
            "undo of the whole commit",
        );
        assert_eq!(
            (
                event_count(&db),
                scalar(&db, "SELECT COUNT(*) FROM scene_events")
            ),
            before,
            "a refused undo leaves every event and link"
        );
        assert_eq!(event_count(&db), 3);
        assert_eq!(commit_status(&db, &commit), "applied");
        (db, commit)
    }

    #[test]
    fn undo_of_three_events_is_refused_as_a_whole_when_one_title_was_edited_after_the_restore() {
        let (db, _) = three_events_with_one_edited_after_restore("f-title", |db| {
            author_edit_title(db, "event-b", "f-title-edit", "Bの復元後の編集");
        });
        assert_eq!(event_title(&db, "event-b"), "Bの復元後の編集");
        assert_eq!(event_title(&db, "event-a"), "A");
        assert_eq!(event_title(&db, "event-c"), "C");
    }

    #[test]
    fn undo_of_three_events_is_refused_as_a_whole_when_participants_were_edited_after_the_restore()
    {
        let (db, _) = three_events_with_one_edited_after_restore("f-part", |db| {
            author_set_participants(db, "event-a", "f-part-edit", &["codex-p1"]);
        });
        assert_eq!(
            scalar(
                &db,
                "SELECT COUNT(*) FROM event_participants WHERE event_id = 'event-a'"
            ),
            1
        );
    }

    #[test]
    fn undo_of_three_events_is_refused_as_a_whole_when_a_scene_link_was_removed_after_the_restore()
    {
        let (db, _) = three_events_with_one_edited_after_restore("f-link", |db| {
            author_unlink_scene(db, "event-c", "scene-1", "f-link-edit");
        });
        assert_eq!(
            scalar(
                &db,
                "SELECT COUNT(*) FROM scene_events WHERE event_id = 'event-c'"
            ),
            0
        );
    }

    /// (f) 復元の後に何も編集しなくても、Body の復元は紐づきの token を振り直すので、3 つとも
    /// 取り消しは拒まれ、何も消えない（一部だけ消えることはない）。
    #[test]
    fn undo_of_three_events_right_after_a_body_restore_is_refused_as_a_whole() {
        let db = prepared_db();
        let commit = apply_three(&db);
        snapshot(&db, "snap-f-ok");
        author_edit_title(&db, "event-b", "f-ok-pre", "復元の前の編集");
        assert!(!restore_body(&db, "restore-f-ok", "snap-f-ok"));

        assert_code(
            undo(&db, &commit, "f-ok-undo"),
            "NEX_COMMIT_EVENT_EDITED",
            "undo of three events right after a Body restore",
        );
        assert_eq!(event_count(&db), 3);
        assert_eq!(scalar(&db, "SELECT COUNT(*) FROM scene_events"), 3);
    }

    /// (c) 取り込みの前のスナップショットへ復元して出来事が消えた後に、やり直し。出来事が
    /// 無いので、やり直しは取り込んだ出来事を作り直し、ほかの内容（場面の題名）は変えない。
    #[test]
    fn redo_after_a_restore_to_before_the_commit_recreates_only_the_committed_event() {
        let db = prepared_db();
        insert_scene(&db, "scene-1", 0);
        snapshot(&db, "snap-c3");
        let applied = apply_current_chronicle_event_in_existing_scene(
            &db,
            "run-restore-c3",
            "event-restore-c3",
            "取り込んだ出来事",
        );
        let commit = applied["commitId"].as_str().expect("commit id").to_string();
        undo(&db, &commit, "c3-undo").expect("undo before the restore");
        db.execute(
            "UPDATE tree_nodes SET title = '場面の編集' WHERE id = 'scene-1'",
            &[],
            "run",
        )
        .expect("edit the scene before the restore");
        assert!(!restore_body(&db, "restore-c3", "snap-c3"));
        assert_eq!(event_count(&db), 0);

        let redone = redo(&db, &commit, "c3-redo").expect("redo after the restore");
        assert_eq!(redone["status"], "redone");
        assert_eq!(event_count(&db), 1);
        assert_eq!(event_title(&db, "event-restore-c3"), "取り込んだ出来事");
        assert_eq!(
            scalar(
                &db,
                "SELECT COUNT(*) FROM tree_nodes WHERE id = 'scene-1' AND title = 'Scene'"
            ),
            1,
            "the restored scene is not touched by the redo"
        );
    }

    /// 取り込みの前のスナップショットへ復元すると出来事が消える。commit はまだ applied なので、
    /// 取り消しは出来事が無くて拒まれる（何も壊さない）。
    #[test]
    fn undo_after_a_restore_that_removed_the_event_is_refused_and_changes_nothing() {
        let db = prepared_db();
        insert_scene(&db, "scene-1", 0);
        snapshot(&db, "snap-g");
        let applied = apply_current_chronicle_event_in_existing_scene(
            &db,
            "run-restore-g",
            "event-restore-g",
            "取り込んだ出来事",
        );
        let commit = applied["commitId"].as_str().expect("commit id").to_string();
        assert_eq!(event_count(&db), 1);
        assert!(!restore_body(&db, "restore-g", "snap-g"));
        assert_eq!(event_count(&db), 0);

        assert!(undo(&db, &commit, "g-undo").is_err());
        assert_eq!(event_count(&db), 0);
        assert_eq!(commit_status(&db, &commit), "applied");
    }
}
