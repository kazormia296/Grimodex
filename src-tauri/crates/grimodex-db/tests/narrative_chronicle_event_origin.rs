#[path = "../test-support/adapter.rs"]
mod test_support;

use grimodex_db::agent_writes::{
    agent_event_create_with_authority_impl, agent_event_delete_with_authority_impl,
    RendererCanonicalWriteContext,
};
use grimodex_db::narrative_extraction::chronicle_event_origin::{
    chronicle_event_origin, ChronicleEventOrigin,
};
use grimodex_db::narrative_extraction::{
    digest_plan, narrative_extraction_append_human_decision, narrative_extraction_append_revision,
    narrative_extraction_apply_commit, narrative_extraction_create_run,
    narrative_extraction_prepare_commit, narrative_extraction_save_proposal_set,
};
use grimodex_db::{
    load_narrative_runtime_policy_from_db, set_narrative_runtime_policy, Database,
    SetNarrativeRuntimePolicyInput,
};
use rusqlite::Connection;
use serde_json::{from_value, json, Value};

const CREATE: &str = "chronicle.event.create";

fn database() -> anyhow::Result<Database> {
    let db = test_support::current_schema_memory()?;
    db.lock()?
        .execute_batch("INSERT INTO projects (id, title) VALUES ('p1', 'One'), ('p2', 'Two');")?;
    set_narrative_runtime_policy(
        &db,
        SetNarrativeRuntimePolicyInput {
            expected_version: load_narrative_runtime_policy_from_db(&db)?.version,
            runtime_mode: "manual-apply".into(),
            maintenance_enabled: false,
            generic_import_enabled: false,
            background_ai_enabled: false,
        },
    )?;
    Ok(db)
}

fn event(id: &str, title: &str) -> Value {
    json!({
        "eventId": id, "title": title, "placement": {"mode": "append-tail"},
        "startTime": 3, "startGranularity": "day", "precision": "exact"
    })
}

// One proposal per run. Approve and apply the selected revision, not necessarily R1.
fn apply(
    db: &Database,
    proposal: &str,
    kind: &str,
    mut payload: Value,
    revised_title: Option<&str>,
) -> anyhow::Result<String> {
    let run = format!("run-{proposal}");
    let task = format!("task-{proposal}");
    let set = format!("set-{proposal}");
    let request = format!("apply-{proposal}");
    narrative_extraction_create_run(
        db,
        from_value(json!({
            "runId": run, "projectId": "p1", "surfacePathId": "chronicle.extract",
            "scopeJson": {}, "specJson": {"domain": "chronicle"}, "specDigest": "spec",
            "snapshotDigest": "v1", "tasks": [{"taskId": task, "taskKind": "extract_window"}]
        }))?,
    )?;
    let key = format!("snapshot:{run}");
    let reads = json!([{"inputRef": key, "kind": "snapshot-document", "revisionToken": "v1"}]);
    let mut envelope = json!({
        "schemaVersion": 1, "runId": run, "taskId": task,
        "reconcilerId": "test.origin", "reconcilerVersion": "1.0.0",
        "proposalSchemaId": "narrative.test", "proposalSchemaVersion": "1",
        "sourceBasis": [{"sourceKind": "snapshot-document", "sourceKey": key, "revisionToken": "v1"}],
        "evidenceSet": [], "readSet": reads, "readSetDigest": format!("sha256:{}", digest_plan(&reads)),
        "changeKind": "add"
    });
    if let Some(target) = payload.pointer("/compensation/targetEntityId") {
        let application: String = db.lock()?.query_row(
            "SELECT id FROM narrative_proposal_applications WHERE applied_entity_id = ?1",
            [target.as_str().unwrap()],
            |row| row.get(0),
        )?;
        envelope["changeKind"] = json!("retract");
        envelope["targetProjectionRef"] = json!(application);
    }
    let saved = narrative_extraction_save_proposal_set(
        db,
        from_value(json!({
            "runId": run, "projectId": "p1", "proposalSetId": set, "setKind": "chronicle.extract.review@1",
            "proposals": [{"proposalId": proposal, "proposalKey": proposal, "kind": kind,
                           "payloadJson": payload, "reconciliationEnvelope": envelope}]
        }))?,
    )?;
    let mut revision = saved["proposals"][0]["revisionId"]
        .as_str()
        .unwrap()
        .to_owned();
    if let Some(title) = revised_title {
        payload["title"] = json!(title);
        let revised = narrative_extraction_append_revision(
            db,
            from_value(json!({
                "runId": run, "projectId": "p1", "proposalId": proposal,
                "expectedCurrentRevisionId": revision, "payloadJson": payload,
                "reconciliationEnvelope": envelope
            }))?,
        )?;
        revision = revised["revisionId"].as_str().unwrap().to_owned();
    }
    narrative_extraction_append_human_decision(
        db,
        from_value(json!({
            "runId": run, "projectId": "p1", "proposalId": proposal,
            "revisionId": revision, "decision": "approved"
        }))?,
    )?;
    let tail: Option<String> = db.lock()?.query_row(
        "SELECT max(ordinal) FROM events WHERE project_id = 'p1'",
        [],
        |row| row.get(0),
    )?;
    let prepared = narrative_extraction_prepare_commit(
        db,
        from_value(json!({
            "runId": run, "projectId": "p1", "proposalSetId": set, "requestId": request,
            "sessionId": "session", "surface": "narrative-extraction", "planDigest": "ignored",
            "expectedTailOrdinal": tail,
            "operations": [{"kind": kind, "payload": payload, "proposalId": proposal, "revisionId": revision}],
            "applications": [{"proposalId": proposal, "revisionId": revision}]
        }))?,
    )?;
    let applied = narrative_extraction_apply_commit(
        db,
        from_value(json!({
            "projectId": "p1", "requestId": request, "sessionId": "session",
            "preparedCommitId": prepared["preparedCommitId"], "expectedVersion": prepared["version"]
        }))?,
    )?;
    assert_eq!(applied["status"], "applied");
    Ok(revision)
}

fn manual(request: &str) -> RendererCanonicalWriteContext {
    from_value(json!({
        "requestId": request, "eventUid": format!("{request}-uid"), "origin": "human",
        "authorityRoute": "human-direct", "caller": "human-ui",
        "controls": ["runtime-policy", "actor-context", "typed-writer", "occ", "change-event", "change-feed"]
    }))
    .unwrap()
}

fn patch(db: &Database, id: &str) -> anyhow::Result<()> {
    apply(
        db,
        "patch",
        "temporal.event.metadata.patch",
        json!({"eventId": id, "baseVersion": 1, "title": "Patch", "startTime": 5, "startGranularity": "day"}),
        None,
    )?;
    Ok(())
}

fn origin(conn: &Connection, event: &str) -> ChronicleEventOrigin {
    chronicle_event_origin(conn, "p1", event).unwrap().unwrap()
}

#[test]
fn a_origin_has_applied_revision_after_later_revision() -> anyhow::Result<()> {
    let db = database()?;
    let r1 = apply(&db, "create", CREATE, event("e", "A"), None)?;
    let conn = db.lock()?;
    assert_eq!(origin(&conn, "e").title.as_deref(), Some("A"));
    // The writer rejects new revisions on an applied proposal.
    conn.execute_batch(
        r#"INSERT INTO narrative_proposal_revisions
           (id, proposal_id, revision_number, payload_json, created_at, created_by)
           VALUES ('r3', 'create', 3, '{"title":"C"}', '2030', 'test');
           UPDATE narrative_proposals SET current_revision_id = 'r3' WHERE id = 'create';"#,
    )?;
    let found = origin(&conn, "e");
    assert_eq!(found.proposal_id, "create");
    assert_eq!(found.revision_id, r1);
    assert_eq!(found.title.as_deref(), Some("A"));
    Ok(())
}

#[test]
fn a2_applies_edited_revision() -> anyhow::Result<()> {
    let db = database()?;
    let r2 = apply(&db, "create", CREATE, event("e", "A"), Some("B"))?;
    let conn = db.lock()?;
    let found = origin(&conn, "e");
    assert_eq!(found.revision_id, r2);
    assert_eq!(found.title.as_deref(), Some("B"));
    Ok(())
}

#[test]
fn b_manual_event_with_or_without_patch_has_no_origin() -> anyhow::Result<()> {
    let db = database()?;
    apply(&db, "other", CREATE, event("other", "Other"), None)?;
    agent_event_create_with_authority_impl(
        &db,
        from_value(json!({
            "projectId": "p1", "sessionId": "session", "requestId": "manual", "surface": "manual",
            "eventId": "e", "title": "Manual", "startTime": 3, "startGranularity": "day"
        }))?,
        Some(manual("manual")),
    )?;
    assert!(chronicle_event_origin(&*db.lock()?, "p1", "e")?.is_none());
    patch(&db, "e")?;
    assert!(chronicle_event_origin(&*db.lock()?, "p1", "e")?.is_none());
    Ok(())
}

#[test]
fn c_compensation_excludes_both_rows_until_reimport() -> anyhow::Result<()> {
    let db = database()?;
    apply(&db, "create", CREATE, event("e", "A"), None)?;
    let mut retract = event("retraction", "Retraction");
    retract["compensation"] = json!({"strategy": "chronicle.event.retract", "targetEntityId": "e"});
    apply(&db, "retract", CREATE, retract, None)?;
    assert!(chronicle_event_origin(&*db.lock()?, "p1", "e")?.is_none());
    assert!(chronicle_event_origin(&*db.lock()?, "p1", "retraction")?.is_none());

    // Semantic compensation leaves the original event in place. Free its ID first.
    agent_event_delete_with_authority_impl(
        &db,
        from_value(json!({
            "projectId": "p1", "sessionId": "session", "surface": "manual", "eventId": "e", "baseVersion": 1
        }))?,
        manual("delete"),
    )?;
    let new = apply(&db, "again", CREATE, event("e", "B"), None)?;
    let found = origin(&*db.lock()?, "e");
    assert_eq!(found.revision_id, new);
    assert_eq!(found.title.as_deref(), Some("B"));
    Ok(())
}

#[test]
fn d_other_project_has_no_origin() -> anyhow::Result<()> {
    let db = database()?;
    apply(&db, "create", CREATE, event("e", "A"), None)?;
    assert!(chronicle_event_origin(&*db.lock()?, "p2", "e")?.is_none());
    Ok(())
}

#[test]
fn e2_patch_does_not_replace_creation() -> anyhow::Result<()> {
    let db = database()?;
    let r1 = apply(&db, "create", CREATE, event("e", "A"), None)?;
    patch(&db, "e")?;
    let found = origin(&*db.lock()?, "e");
    assert_eq!(found.revision_id, r1);
    assert_eq!(found.title.as_deref(), Some("A"));
    Ok(())
}

// Direct fixtures for histories or damaged rows the normal writer cannot produce.
fn fixture(set: Option<&str>) -> anyhow::Result<Database> {
    let db = database()?;
    db.lock()?.execute_batch(
        r#"INSERT INTO narrative_proposal_sets (id, run_id, project_id, set_kind, created_at, updated_at)
           VALUES ('s', 'run', 'p1', 'chronicle.extract.review@1', '1', '1'),
                  ('other', 'run2', 'p1', 'chronicle.extract.review@1', '1', '1');
           INSERT INTO narrative_proposals (id, proposal_set_id, proposal_key, kind, payload_json, created_at, updated_at)
           VALUES ('p', 's', 'key', 'chronicle.event.create', '{}', '1', '1');
           INSERT INTO narrative_proposal_revisions (id, proposal_id, revision_number, payload_json, created_at, created_by)
           VALUES ('r1', 'p', 1, '{"title":"A"}', '1', 'test'), ('r2', 'p', 2, '{"title":"B"}', '2', 'test');"#,
    )?;
    db.lock()?.execute(
        "INSERT INTO narrative_apply_commits (id, project_id, proposal_set_id, request_id, plan_digest, status, created_at)
         VALUES ('c', 'p1', ?1, 'req', 'digest', 'applied', '1')",
        [set],
    )?;
    Ok(db)
}

fn insert(conn: &Connection, id: &str, revision: &str, created: &str) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO narrative_proposal_applications
         (id, commit_id, proposal_id, revision_id, applied_entity_kind, applied_entity_id, created_at)
         VALUES (?1, 'c', 'p', ?2, 'event', 'e', ?3)",
        [id, revision, created],
    )?;
    Ok(())
}

#[test]
fn e_oldest_before_id_or_insertion_order() -> anyhow::Result<()> {
    let db = fixture(Some("s"))?;
    let conn = db.lock()?;
    insert(&conn, "app-b", "r2", "2")?;
    insert(&conn, "app-z", "r1", "1")?;
    assert_eq!(origin(&conn, "e").title.as_deref(), Some("A"));
    Ok(())
}

#[test]
fn e3_equal_time_uses_smallest_id() -> anyhow::Result<()> {
    let db = fixture(Some("s"))?;
    let conn = db.lock()?;
    insert(&conn, "app-y", "r2", "1")?;
    insert(&conn, "app-x", "r1", "1")?;
    assert_eq!(origin(&conn, "e").title.as_deref(), Some("A"));
    Ok(())
}

#[test]
fn f_invalid_titles_leave_origin_with_no_title() -> anyhow::Result<()> {
    for payload in ["not json", "{}", r#"{"title":42}"#, r#"{"title":"\ud800"}"#] {
        let db = fixture(Some("s"))?;
        let conn = db.lock()?;
        conn.execute(
            "INSERT INTO narrative_proposal_revisions (id, proposal_id, revision_number, payload_json, created_at, created_by)
             VALUES ('bad', 'p', 3, ?1, '3', 'test')",
            [payload],
        )?;
        insert(&conn, "app", "bad", "1")?;
        let found = origin(&conn, "e");
        assert_eq!(found.revision_id, "bad");
        assert_eq!(found.title, None, "{payload}");
    }
    Ok(())
}

#[test]
fn g_missing_or_unrelated_revision_has_application_ids_but_no_title() -> anyhow::Result<()> {
    let db = fixture(Some("s"))?;
    let conn = db.lock()?;
    insert(&conn, "app", "missing", "1")?;
    let found = origin(&conn, "e");
    assert_eq!(found.proposal_id, "p");
    assert_eq!(found.revision_id, "missing");
    assert_eq!(found.title, None);
    conn.execute_batch(
        r#"INSERT INTO narrative_proposal_revisions (id, proposal_id, revision_number, payload_json, created_at, created_by)
           VALUES ('missing', 'different', 1, '{"title":"Wrong"}', '1', 'test');"#,
    )?;
    assert_eq!(origin(&conn, "e").title, None);
    Ok(())
}

#[test]
fn i1_null_commit_set_is_allowed() -> anyhow::Result<()> {
    let db = fixture(None)?;
    let conn = db.lock()?;
    insert(&conn, "app", "r1", "1")?;
    assert_eq!(origin(&conn, "e").title.as_deref(), Some("A"));
    Ok(())
}

#[test]
fn i2_matching_commit_set_is_allowed() -> anyhow::Result<()> {
    let db = database()?;
    apply(&db, "create", CREATE, event("e", "A"), None)?;
    assert_eq!(origin(&*db.lock()?, "e").title.as_deref(), Some("A"));
    Ok(())
}

#[test]
fn u7a_r21_null_commit_set_does_not_allow_another_project() -> anyhow::Result<()> {
    let db = fixture(None)?;
    let conn = db.lock()?;
    conn.execute(
        "UPDATE narrative_proposal_sets SET project_id = 'p2' WHERE id = 's'",
        [],
    )?;
    insert(&conn, "app", "r1", "1")?;
    assert!(chronicle_event_origin(&conn, "p1", "e")?.is_none());
    Ok(())
}

#[test]
fn i3_different_commit_set_in_same_project_is_rejected() -> anyhow::Result<()> {
    let db = fixture(Some("other"))?;
    let conn = db.lock()?;
    insert(&conn, "app", "r1", "1")?;
    assert!(chronicle_event_origin(&conn, "p1", "e")?.is_none());
    Ok(())
}
