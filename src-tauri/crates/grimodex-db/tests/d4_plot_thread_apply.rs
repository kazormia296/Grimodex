#[path = "../test-support/adapter.rs"]
mod test_support;

use grimodex_db::narrative_extraction::{
    self as nx, narrative_extraction_apply_commit as apply,
    narrative_extraction_prepare_commit as prepare, ApplyCommitPayload, PrepareCommitPayload,
};
use grimodex_db::{
    domain_writes, load_narrative_runtime_policy_from_db, plot_threads,
    set_narrative_runtime_policy, Database, SetNarrativeRuntimePolicyInput,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const KIND: &str = "NEX_PROPOSAL_KIND_MISMATCH";
const BODY: &str = "NEX_PROPOSAL_PAYLOAD_MISMATCH";
const MISSING: &str = "NEX_SOURCE_MISSING";
const NATIVE: &str = "NEX_D4_PLOT_NATIVE_PLAN_REQUIRED";

fn sql(db: &Database, statement: &str) {
    db.with_conn(|c| Ok(c.execute_batch(statement)?)).unwrap();
}

fn query(db: &Database, statement: &str) -> Value {
    db.with_conn(|c| {
        let raw: String = c.query_row(statement, [], |r| r.get(0))?;
        Ok(serde_json::from_str(&raw)?)
    })
    .unwrap()
}

fn counts(db: &Database) -> Value {
    query(db, "SELECT json_array((SELECT count(*) FROM plot_threads),
        (SELECT count(*) FROM plot_thread_scene_links), (SELECT count(*) FROM narrative_apply_operations),
        (SELECT count(*) FROM narrative_proposal_applications), (SELECT count(*) FROM narrative_commit_journals))")
}

#[track_caller]
fn refused(result: anyhow::Result<Value>, code: &str) {
    let error = result.unwrap_err().to_string();
    assert_eq!(error.split(':').next().unwrap(), code, "{error}");
}

fn fixture(human: bool, description: Value) -> (Database, PrepareCommitPayload) {
    let db = test_support::current_schema_memory().unwrap();
    sql(
        &db,
        "INSERT INTO projects(id,title) VALUES ('p','P'),('q','Q');
        INSERT INTO narrative_semantic_epochs(id,project_id,epoch_number,reason,created_at)
        VALUES ('epoch','p',0,'initial','2026-08-19T00:00:01.000Z')",
    );
    let now = "2026-08-19T00:00:01.000Z";
    let quote = "引用";
    let content = json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":quote}]}]});
    let mut basis = vec![];
    let mut reads = vec![];
    let mut evidence = vec![];
    let mut markers = vec![];
    let scenes = ["a", "b", "c", "d", "e"];
    for (index, id) in scenes.iter().enumerate() {
        db.with_conn(|c| {
            c.execute("INSERT INTO tree_nodes(id,project_id,node_type,title,content,version,updated_at,sort_order)
                VALUES (?1,'p','scene',?1,?2,1,?3,?4)", rusqlite::params![id,content.to_string(),now,format!("a{index}")])?;
            Ok(())
        }).unwrap();
        let key = format!("project:scene:{id}");
        let token = format!("v1@{now}");
        let doc = format!("D{:06}", index + 1);
        basis.push(json!({"sourceKind":"scene-body","sourceKey":key,"revisionToken":token}));
        reads.push(json!({"sourceKind":"scene-body","inputRef":key,"kind":"snapshot-document","revisionToken":token}));
        if index < 4 {
            evidence.push(json!({"sourceKey":key,"revisionToken":token,"documentRef":doc,
                "evidenceRef":id,"quote":quote,"quoteDigest":format!("sha256:{}",hex::encode(Sha256::digest(quote)))}));
        }
        if index < 3 {
            markers.push(json!({"threadHypothesisId":"plot-thread:1","documentRef":doc,
                "phaseType":(["introduce","turn","resolve"][index]),"note":([Some("始"),None,Some("終")][index]),
                "developmentInferenceIds":[id],"evidenceAnchorIds":[id],"existing":{"status":"absent"}}));
        }
    }
    nx::narrative_extraction_create_run(
        &db,
        serde_json::from_value(json!({
            "projectId":"p","runId":"r","surfacePathId":"d4.review","scopeJson":{"sceneIds":scenes},
            "specJson":{"domain":"plot-thread"},"specDigest":"spec","snapshotDigest":"snapshot",
            "tasks":[{"taskId":"task","taskKind":"d4.review.plot-thread"}]
        }))
        .unwrap(),
    )
    .unwrap();
    let envelope = json!({"schemaVersion":1,"runId":"r","taskId":"task","reconcilerId":"grimodex.extraction",
        "reconcilerVersion":"1","proposalSchemaId":"narrative.plot-thread.review","proposalSchemaVersion":"1",
        "sourceBasis":basis,"readSet":reads,"evidenceSet":evidence,"changeKind":"add",
        "readSetDigest":format!("sha256:{}",nx::digest_plan(&json!(reads)))});
    let body = json!({"thread":{"threadHypothesisId":"plot-thread:1","binding":{"kind":"create-new"},
        "name":"旅","description":description,"prominence":"primary",
        "core":{"kind":"composite","components":[],"unifyingConcern":"帰還"}},"markers":markers,"blocked":false});
    let mut other = body.clone();
    other["thread"]["threadHypothesisId"] = json!("plot-thread:2");
    for marker in other["markers"].as_array_mut().unwrap() {
        marker["threadHypothesisId"] = json!("plot-thread:2");
    }
    let saved = nx::narrative_extraction_save_proposal_set(
        &db,
        serde_json::from_value(json!({
            "runId":"r","projectId":"p","proposalSetId":"set","setKind":"d4.plot-thread.review@1",
            "proposals":[{"proposalId":"prop","proposalKey":"key","kind":"plot.thread.review",
            "payloadJson":body,"reconciliationEnvelope":envelope},
            {"proposalId":"other","proposalKey":"other","kind":"plot.thread.review",
            "payloadJson":other,"reconciliationEnvelope":envelope}]
        }))
        .unwrap(),
    )
    .unwrap();
    let decide = if human {
        nx::narrative_extraction_append_human_decision
    } else {
        nx::narrative_extraction_append_decision
    };
    for proposal in saved["proposals"].as_array().unwrap() {
        decide(
            &db,
            serde_json::from_value(
                json!({"projectId":"p","runId":"r","proposalId":proposal["proposalId"],
            "revisionId":proposal["revisionId"],"decision":"approved"}),
            )
            .unwrap(),
        )
        .unwrap();
    }
    let revision = &saved["proposals"][0]["revisionId"];
    let policy = load_narrative_runtime_policy_from_db(&db).unwrap();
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
    .unwrap();
    let plan = serde_json::from_value(json!({"projectId":"p","runId":"r","proposalSetId":"set",
        "requestId":"request","sessionId":"session","planDigest":"unused","operations":[],"entityBindings":[],
        "applications":[{"proposalId":"prop","revisionId":revision}]})).unwrap();
    (db, plan)
}

fn approved() -> (Database, PrepareCommitPayload) {
    fixture(true, json!({"kind":"set-on-create","value":"旅の説明"}))
}

fn prepared(db: &Database, plan: &PrepareCommitPayload) -> ApplyCommitPayload {
    let result = prepare(db, plan.clone()).unwrap();
    assert_eq!(result["operationCount"], 1);
    ApplyCommitPayload {
        project_id: plan.project_id.clone(),
        request_id: plan.request_id.clone(),
        session_id: plan.session_id.clone(),
        prepared_commit_id: result["preparedCommitId"].as_str().unwrap().into(),
        expected_version: Some(0),
    }
}

fn sealed(db: &Database) -> Value {
    query(db, "SELECT prepared_plan_json FROM narrative_apply_commits")
}

fn append_thread(db: &Database, order: &str) {
    plot_threads::create(
        db,
        serde_json::from_value(json!({"projectId":"p","requestId":order,
        "sessionId":"author","eventUid":order,"origin":"human","name":"別の筋","sortOrder":order}))
        .unwrap(),
    )
    .unwrap();
}

#[test]
fn plot_thread_approved_values_and_snapshots() {
    let (db, plan) = approved();
    let receipt = apply(&db, prepared(&db, &plan)).unwrap();
    assert_eq!(counts(&db), json!([1, 3, 1, 1, 1]));
    let journal = query(&db, "SELECT after_json FROM narrative_commit_journals");
    let entities = &journal["entities"];
    assert_eq!(entities.as_array().unwrap().len(), 4);
    assert_eq!(receipt["created"][0]["entities"], *entities);
    let thread = &entities[0]["snapshot"];
    assert_eq!(thread["name"], "旅");
    assert_eq!(thread["description"], "旅の説明");
    assert_eq!(thread["color"], Value::Null);
    assert_eq!(thread["sortOrder"], "a0");
    let rows = query(
        &db,
        "SELECT json_group_array(json_array(id,thread_id,node_id,phase_type,note,semantic_key))
        FROM (SELECT * FROM plot_thread_scene_links ORDER BY node_id)",
    );
    for (i, (scene, phase, note)) in [
        ("a", "introduce", Some("始")),
        ("b", "turn", None),
        ("c", "resolve", Some("終")),
    ]
    .iter()
    .enumerate()
    {
        let marker = &entities[i + 1]["snapshot"];
        assert_eq!(marker["nodeId"], *scene);
        assert_eq!(marker["note"], json!(note));
        assert_eq!(marker["phaseType"], *phase);
        assert_eq!(
            rows[i],
            json!([
                marker["id"],
                thread["id"],
                scene,
                phase,
                note,
                format!("{}|{scene}|{phase}", thread["id"].as_str().unwrap())
            ])
        );
    }
}

#[test]
fn plot_thread_records_human_authority_for_every_created_field() {
    let (db, plan) = approved();
    let receipt = apply(&db, prepared(&db, &plan)).unwrap();
    let entities = receipt["created"][0]["entities"].as_array().unwrap();
    // field_authority の作成欄を、書き手の一覧が欠けても検出できるよう独立して照合する。
    assert_eq!(entities.len(), 4);
    let mut expected = Vec::new();
    for (index, entity) in entities.iter().enumerate() {
        let (kind, paths): (&str, &[&str]) = if index == 0 {
            (
                "plot-thread",
                &[
                    "/name",
                    "/description",
                    "/color",
                    "/sortOrder",
                    "/hypothesisId",
                ],
            )
        } else {
            (
                "plot-marker",
                &[
                    "/threadId",
                    "/sceneId",
                    "/phaseType",
                    "/note",
                    "/semanticKey",
                    "/hypothesisId",
                ],
            )
        };
        for path in paths {
            expected.push((
                "p",
                kind,
                entity["entityId"].as_str().unwrap(),
                path,
                "human",
            ));
        }
    }
    expected.sort_unstable();
    let actual = query(&db, "SELECT json_group_array(json_array(project_id,entity_kind,entity_id,field_path,owner_kind))
        FROM (SELECT * FROM narrative_field_authority ORDER BY project_id,entity_kind,entity_id,field_path)");
    assert_eq!(actual, json!(expected));
}

#[test]
fn plot_thread_records_creation_events_for_thread_and_markers() {
    let (db, plan) = approved();
    let receipt = apply(&db, prepared(&db, &plan)).unwrap();
    let entities = &receipt["created"][0]["entities"];
    let marker = |i: usize| json!([{"kind":"plot-marker","markerId":entities[i]["entityId"]},"association","create",["/"]]);
    let events = query(&db, "SELECT json_group_array(json_array(json(object_key_json),change_kind,mutation_kind,json(changed_paths_json)))
        FROM (SELECT * FROM narrative_change_events ORDER BY event_ordinal)");
    assert_eq!(
        events,
        json!([
            [{"kind":"plot-thread","threadId":entities[0]["entityId"]},"metadata","create",["/"]],
            marker(1), marker(2), marker(3)
        ])
    );
}

#[test]
fn plot_thread_order_is_allocated_on_apply_and_replay_is_stable() {
    let (db, mut plan) = fixture(true, json!({"kind":"leave"}));
    append_thread(&db, "a0");
    let request = prepared(&db, &plan);
    let op = &sealed(&db)["operations"][0];
    assert_eq!(op["kind"], "plot.thread.aggregate.create");
    assert!(!op["payload"].to_string().contains("sortOrder"));
    append_thread(&db, "a1");
    assert_eq!(
        prepared(&db, &plan).prepared_commit_id,
        request.prepared_commit_id
    );
    let receipt = apply(&db, request.clone()).unwrap();
    assert_eq!(
        query(
            &db,
            "SELECT json_array(sort_order,description,color) FROM plot_threads WHERE name='旅'"
        ),
        json!(["a2", null, null])
    );
    append_thread(&db, "a3");
    assert_eq!(
        prepared(&db, &plan).prepared_commit_id,
        request.prepared_commit_id
    );
    assert_eq!(apply(&db, request).unwrap()["created"], receipt["created"]);
    plan.request_id = "again".into();
    refused(prepare(&db, plan), "NEX_PROPOSAL_ALREADY_APPLIED");
    assert_eq!(counts(&db), json!([4, 3, 1, 1, 1]));
}

#[test]
fn plot_thread_requires_human_approval() {
    let (db, plan) = fixture(false, json!({"kind":"leave"}));
    refused(prepare(&db, plan), "NEX_PROPOSAL_NOT_APPROVED");
    assert_eq!(counts(&db), json!([0, 0, 0, 0, 0]));
}

#[test]
fn plot_thread_refuses_caller_operations_bindings_and_mixed_plans() {
    let (db, plan) = approved();
    prepared(&db, &plan);
    let mut supplied = plan.clone();
    supplied.operations = serde_json::from_value(sealed(&db)["operations"].clone()).unwrap();
    refused(prepare(&db, supplied), NATIVE);
    let mut bound = plan.clone();
    bound.entity_bindings =
        serde_json::from_value(json!([{"narrativeEntityId":"a","codexEntryId":"b"}])).unwrap();
    refused(prepare(&db, bound), NATIVE);
    let mut mixed = plan;
    mixed.applications.insert(0, other_application(&db));
    sql(
        &db,
        "UPDATE narrative_proposals SET kind='foreshadow.thread.review' WHERE id='other'",
    );
    refused(prepare(&db, mixed), KIND);
    assert_eq!(counts(&db), json!([0, 0, 0, 0, 0]));
}

#[test]
fn plot_thread_refuses_an_aggregate_on_a_different_review_kind() {
    let (db, mut plan) = approved();
    prepared(&db, &plan);
    plan.operations = serde_json::from_value(sealed(&db)["operations"].clone()).unwrap();
    assert_eq!(plan.operations[0].kind, "plot.thread.aggregate.create");
    sql(
        &db,
        "UPDATE narrative_proposals SET kind='foreshadow.thread.review' WHERE id='prop'",
    );
    refused(prepare(&db, plan), KIND);
}

#[test]
fn plot_thread_apply_rejects_a_different_proposal_kind_after_sealing() {
    let (db, plan) = approved();
    let request = prepared(&db, &plan);
    // 封印後に提案の種類だけを変え、準備時とは独立に適用時の照合を確かめる。
    sql(
        &db,
        "UPDATE narrative_proposals SET kind='foreshadow.thread.review' WHERE id='prop'",
    );
    refused(apply(&db, request), KIND);
    assert_eq!(counts(&db), json!([0, 0, 0, 0, 0]));
}

#[test]
fn plot_thread_refuses_duplicate_applications_before_sealing() {
    let (db, mut plan) = approved();
    plan.applications.push(plan.applications[0].clone());
    refused(prepare(&db, plan), "NEX_COMMIT_APPLICATIONS_MISMATCH");
    assert_eq!(
        query(
            &db,
            "SELECT json_array(count(*)) FROM narrative_apply_commits"
        ),
        json!([0])
    );
}

fn other_application(db: &Database) -> nx::CommitApplicationRef {
    serde_json::from_value(query(db, "SELECT json_object('proposalId',id,'revisionId',current_revision_id) FROM narrative_proposals WHERE id='other'" )).unwrap()
}

#[test]
fn plot_thread_multiple_reviews_keep_separate_applications() {
    let (db, mut plan) = approved();
    plan.applications.push(other_application(&db));
    let prepared = prepare(&db, plan).unwrap();
    assert_eq!(prepared["operationCount"], 2);
    let request = serde_json::from_value(
        json!({"projectId":"p","requestId":"request","sessionId":"session",
        "preparedCommitId":prepared["preparedCommitId"]}),
    )
    .unwrap();
    let receipt = apply(&db, request).unwrap();
    assert_eq!(counts(&db), json!([2, 6, 2, 2, 1]));
    assert_eq!(receipt["created"][1]["proposalId"], "other");
    assert_eq!(
        receipt["created"][1]["entities"][0]["snapshot"]["sortOrder"],
        "a1"
    );
    assert_eq!(query(&db,"SELECT json_array(count(DISTINCT target_object_identity)) FROM narrative_application_contributions"),json!([8]));
}

#[test]
fn plot_thread_recompiles_and_rejects_tampered_sealed_values() {
    for path in ["name", "markers[0].note", "sortOrder", "markers[1].unknown"] {
        let (db, plan) = approved();
        let request = prepared(&db, &plan);
        sql(
            &db,
            &format!(
                "UPDATE narrative_apply_commits SET prepared_plan_json=json_set(
            prepared_plan_json,'$.operations[0].payload.{path}','別')"
            ),
        );
        refused(apply(&db, request), BODY);
        assert_eq!(counts(&db), json!([0, 0, 0, 0, 0]));
    }
}

#[test]
fn plot_thread_refuses_a_modified_sealed_plan_fragment() {
    let (db, plan) = approved();
    let request = prepared(&db, &plan);
    sql(
        &db,
        "UPDATE narrative_apply_commits SET prepared_plan_json=json_set(
        prepared_plan_json,'$.planFragments[0].fragment.payload.name','別')",
    );
    refused(apply(&db, request), BODY);
    assert_eq!(counts(&db), json!([0, 0, 0, 0, 0]));
}

#[test]
fn plot_thread_refuses_a_modified_sealed_surface() {
    let (db, plan) = approved();
    let request = prepared(&db, &plan);
    sql(
        &db,
        "UPDATE narrative_apply_commits SET prepared_plan_json=json_set(prepared_plan_json,'$.surface','other')",
    );
    refused(apply(&db, request), BODY);
    assert_eq!(counts(&db), json!([0, 0, 0, 0, 0]));
}

#[test]
fn plot_thread_rechecks_run_task_and_schema() {
    for change in ["UPDATE narrative_extraction_runs SET surface_path_id='other'",
        "UPDATE narrative_extraction_runs SET spec_json='{}'",
        "UPDATE narrative_extraction_tasks SET task_kind='d4.review.foreshadow'",
        "UPDATE narrative_proposal_revisions SET reconciliation_envelope_json=json_set(reconciliation_envelope_json,'$.proposalSchemaId','other')",
        "UPDATE narrative_proposal_revisions SET reconciliation_envelope_json=json_set(reconciliation_envelope_json,'$.proposalSchemaVersion','2')",
        "UPDATE narrative_proposal_revisions SET reconciliation_envelope_json=json_set(reconciliation_envelope_json,'$.schemaVersion',2)"] {
        let (db,plan) = approved();
        sql(&db,"DROP TRIGGER narrative_revision_envelope_immutable_update");
        sql(&db,change);
        refused(prepare(&db,plan),KIND);
        assert_eq!(counts(&db),json!([0,0,0,0,0]));
    }
}

#[test]
fn plot_thread_refuses_ineligible_reviews_and_unbound_evidence() {
    for (path, value) in [
        ("blocked", json!(true)),
        (
            "thread.binding",
            json!({"kind":"bind-existing","threadRef":"PT1"}),
        ),
        ("markers", json!([])),
        (
            "markers[1].existing",
            json!({"status":"same","markerRef":"m"}),
        ),
        ("markers[1].documentRef", json!("D000004")),
        ("markers[2].evidenceAnchorIds", json!(["d"])),
    ] {
        let (db, plan) = fixture(true, json!({"kind":"leave"}));
        sql(&db,&format!("UPDATE narrative_proposal_revisions SET payload_json=json_set(payload_json,'$.{path}',json('{value}'))"));
        refused(prepare(&db, plan), BODY);
        assert_eq!(counts(&db), json!([0, 0, 0, 0, 0]));
    }
}

#[test]
fn plot_thread_rechecks_all_cited_scenes_on_apply() {
    for (change,code) in [
        ("UPDATE tree_nodes SET context_mode='hidden' WHERE id='b'",MISSING),
        ("UPDATE tree_nodes SET context_mode='hidden' WHERE id='d'",MISSING),
        ("UPDATE tree_nodes SET archived_at='2026-08-20' WHERE id='a'",MISSING),
        ("INSERT INTO tree_nodes(id,project_id,node_type,title,archived_at) VALUES ('f','p','folder','F','2026-08-20'); UPDATE tree_nodes SET parent_id='f' WHERE id='a'",MISSING),
        ("UPDATE tree_nodes SET project_id='q' WHERE id='a'",MISSING),
        ("DELETE FROM tree_nodes WHERE id='c'",MISSING),
        ("UPDATE narrative_extraction_runs SET scope_json='{\"sceneIds\":[\"b\",\"a\",\"c\",\"d\"]}'",BODY),
        ("UPDATE narrative_extraction_runs SET scope_json='{\"sceneIds\":[\"a\",\"b\",\"c\"]}'",BODY),
        ("UPDATE tree_nodes SET content='{}' WHERE id='a'","NEX_SOURCE_BASIS_STALE"),
        ("UPDATE tree_nodes SET content='{}' WHERE id='d'","NEX_SOURCE_BASIS_STALE"),
    ] {
        let (db,plan) = approved();
        let request = prepared(&db,&plan);
        sql(&db,change);
        refused(apply(&db,request),code);
        assert_eq!(counts(&db),json!([0,0,0,0,0]));
    }
}

#[test]
fn plot_thread_ignores_uncited_body_and_cited_title_changes() {
    let (db, plan) = approved();
    sql(
        &db,
        "UPDATE tree_nodes SET title='改題',version=2 WHERE id='a'",
    );
    let request = prepared(&db, &plan);
    sql(&db,"UPDATE tree_nodes SET content='{}',version=3 WHERE id='e'; UPDATE tree_nodes SET title='別題',version=4 WHERE id='a'");
    apply(&db, request).unwrap();
    assert_eq!(counts(&db), json!([1, 3, 1, 1, 1]));
    assert_eq!(query(&db, "SELECT json_array(count(DISTINCT source_key),
        sum(source_key='project:scene:e'), max(source_key='project:scene:a' AND observed_revision_token LIKE 'v4@%'))
        FROM narrative_projection_dependencies"), json!([4, 0, 1]));
}

#[test]
fn plot_thread_rolls_back_failed_second_marker_and_invalid_order() {
    let (db, plan) = approved();
    let request = prepared(&db, &plan);
    let side_effects = || {
        query(&db, "SELECT json_array((SELECT count(*) FROM narrative_change_events),
        (SELECT count(*) FROM narrative_change_transactions), (SELECT count(*) FROM narrative_field_authority),
        (SELECT count(*) FROM narrative_application_contributions))")
    };
    let before = side_effects();
    sql(&db,"CREATE TRIGGER stop_second BEFORE INSERT ON plot_thread_scene_links WHEN (SELECT count(*) FROM plot_thread_scene_links)=1 BEGIN SELECT RAISE(ABORT,'second marker'); END");
    assert!(apply(&db, request)
        .unwrap_err()
        .to_string()
        .contains("second marker"));
    assert_eq!(side_effects(), before);
    assert_eq!(counts(&db), json!([0, 0, 0, 0, 0]));
    let (db, plan) = approved();
    append_thread(&db, "a0");
    sql(&db, "UPDATE plot_threads SET sort_order='!' ");
    let request = prepared(&db, &plan);
    refused(apply(&db, request), "invalid tree order key head");
    assert_eq!(counts(&db), json!([1, 0, 0, 0, 0]));
}

#[test]
fn plot_thread_feed_continues_with_ordinary_writes() {
    let (db, plan) = approved();
    let receipt = apply(&db, prepared(&db, &plan)).unwrap();
    assert_eq!(receipt["maintenanceEventIds"].as_array().unwrap().len(), 4);
    let entities = &query(&db, "SELECT after_json FROM narrative_commit_journals")["entities"];
    let id = |i: usize| entities[i]["entityId"].as_str().unwrap().to_owned();
    let author = |key: &str| json!({"projectId":"p","requestId":key,"sessionId":"author","eventUid":key,"origin":"human","baseVersion":0});
    let mut rename = author("rename");
    rename["name"] = json!("帰郷");
    plot_threads::update(&db, id(0), serde_json::from_value(rename).unwrap()).unwrap();
    let mut note = author("note");
    note["note"] = json!("追記");
    plot_threads::link_update(&db, id(1), serde_json::from_value(note).unwrap()).unwrap();
    let mut delete = author("delete");
    delete["id"] = json!(id(2));
    plot_threads::link_delete(&db, serde_json::from_value(delete).unwrap()).unwrap();
    let mut scene = author("scene");
    scene["nodeId"] = json!("c");
    domain_writes::tree_node_delete(&db, serde_json::from_value(scene).unwrap()).unwrap();
    assert_eq!(counts(&db), json!([1, 1, 1, 1, 1]));
}

#[test]
fn plot_thread_refuses_undo_and_redo_without_changes() {
    let (db, plan) = approved();
    let receipt = apply(&db, prepared(&db, &plan)).unwrap();
    for (key, action) in [
        (
            "undo",
            nx::narrative_extraction_undo_commit
                as fn(&Database, nx::UndoCommitPayload) -> anyhow::Result<Value>,
        ),
        ("redo", nx::narrative_extraction_redo_commit),
    ] {
        let request = serde_json::from_value(json!({"projectId":"p","sessionId":"session","requestId":key,"commitId":receipt["commitId"]})).unwrap();
        refused(
            action(&db, request),
            "NEX_PLOT_AGGREGATE_REPLAY_UNSUPPORTED",
        );
        assert_eq!(counts(&db), json!([1, 3, 1, 1, 1]));
    }
}
