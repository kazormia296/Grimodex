#[path = "../test-support/adapter.rs"]
mod test_support;

use grimodex_db::narrative_extraction::{
    self as nx, AppendRevisionPayload, ApplyCommitPayload, CommitApplicationRef, CommitOperation,
    PrepareCommitPayload, SaveProposalSetPayload,
};
use grimodex_db::{
    load_narrative_runtime_policy_from_db, set_narrative_runtime_policy, Database,
    SetNarrativeRuntimePolicyInput,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const KEY: &str = "NEX_D4_SAVE_KEY_MISMATCH";
const ENV: &str = "NEX_D4_SAVE_ENVELOPE_INVALID";
const BODY: &str = "NEX_D4_SAVE_PAYLOAD_INVALID";
const READ: &str = "NEX_D4_SAVE_READ_SET_INVALID";
const STALE: &str = "NEX_READ_SET_STALE";
const LINKS: &str = "NEX_D4_LINKS_APPROVAL_UNSUPPORTED";
const QUOTE: &str = "private quote";
const TITLE: &str = "private title";
const PLOT: &str = "plot-thread";
const FORESHADOW: &str = "foreshadow";
const MARK: &str = "foreshadowOperationKind";
const CREATE: &str = "foreshadow.aggregate.create@1";
const NOW: &str = "2026-08-19T00:00:01.000Z";
const UNKNOWN_NODE_CONTENT: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"private quote"},{"type":"customInline"}]},{"type":"sceneBeat","content":[{"type":"text","text":"beat"}]}]}"#;

fn sql(db: &Database, statement: &str) {
    db.with_conn(|conn| Ok(conn.execute_batch(statement)?))
        .unwrap();
}

fn run(db: &Database, id: &str, surface: &str, domain: &str, task: &str, scenes: Value) {
    nx::narrative_extraction_create_run(
        db,
        serde_json::from_value(json!({
            "projectId":"p", "runId":id, "surfacePathId":surface, "scopeJson":{"sceneIds":scenes},
            "specJson":{"domain":domain}, "specDigest":"spec", "snapshotDigest":"snapshot-v1",
            "tasks":[{"taskId":format!("task-{id}"),"taskKind":task}]
        }))
        .unwrap(),
    )
    .unwrap();
}

fn fixture(surface: &str, domain: &str, task: &str, scenes: Value) -> Database {
    let db = test_support::current_schema_memory().unwrap();
    sql(
        &db,
        &format!(
            "INSERT INTO projects(id,title) VALUES ('p','P'),('other','Other');
        INSERT INTO tree_nodes(id,project_id,node_type,title,content,version,updated_at) VALUES
          ('a','p','scene','A','{{}}',1,'{NOW}'), ('b','p','scene','B','{{}}',2,'{NOW}');
        INSERT INTO narrative_semantic_epochs(id,project_id,epoch_number,reason,created_at)
          VALUES ('epoch','p',0,'initial','{NOW}');"
        ),
    );
    // 通常の run に現在の epoch が結び付く、鮮度評価の切替済みの作品。
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO schema_data_migrations(migration_id,contract_version,applied_at) VALUES (?1,?2,?3)",
            rusqlite::params![nx::C2_ZC_CUTOVER_MIGRATION_ID, nx::C2_ZC_CUTOVER_CONTRACT_VERSION, NOW],
        )?;
        Ok(())
    }).unwrap();
    run(&db, "r", surface, domain, task, scenes);
    db
}

fn database(domain: &str) -> Database {
    fixture(
        "d4.review",
        domain,
        &format!("d4.review.{domain}"),
        json!(["a", "b"]),
    )
}

fn plot() -> Value {
    json!({"thread":{"threadHypothesisId":"plot-thread:1","binding":{"kind":"create-new"},
        "name":TITLE,"description":{"kind":"leave"},"prominence":null,
        "core":{"kind":"composite","components":[],"unifyingConcern":"test"}},
        "markers":[{"threadHypothesisId":"plot-thread:1","documentRef":"D000001",
        "phaseType":"turn","note":null,"developmentInferenceIds":["infer-z","infer-a"],
        "evidenceAnchorIds":["ev:a"],"existing":{"status":"absent"}}],"blocked":false})
}

fn foreshadow() -> Value {
    json!({"thread":{"threadHypothesisId":"foreshadow-thread:1","binding":{"kind":"create-new"},
        "title":TITLE,"centralConcern":"test","intent":{"kind":"leave"},"loadBearing":null},
        "setups":[{"threadHypothesisId":"foreshadow-thread:1","documentRef":"D000001",
        "setupSignalId":"s","signalKind":null,"materiality":null,"strength":null,"note":null,
        "evidenceAnchorIds":["ev:a"],"existing":{"status":"absent"}}],
        "payoffs":[{"threadHypothesisId":"foreshadow-thread:1","documentRef":"D000002",
        "payoffSignalId":"p","signalKind":null,"materiality":null,"note":null,
        "evidenceAnchorIds":["ev:b"],"existing":{"status":"absent"}}],
        "links":[{"threadHypothesisId":"foreshadow-thread:1","edgeInferenceId":"edge",
        "setupSignalId":"s","payoffSignalId":"p","bridgeKind":null,"evidenceAnchorIds":["ev:b"],
        "reversedSceneOrder":false}],"removedSameScenePairCount":0,"blocked":false,
        "needsConfirmation":false,"sameSceneOrderConflict":false,"noPayoffFound":false,"omittedKinds":["core"]})
}

fn digest(env: &mut Value) {
    env["readSetDigest"] = json!(format!("sha256:{}", nx::digest_plan(&env["readSet"])));
}

fn set(domain: &str) -> SaveProposalSetPayload {
    let mut basis = vec![];
    let mut reads = vec![];
    let mut evidence = vec![];
    for (i, id) in [(1, "a"), (2, "b")] {
        let key = format!("project:scene:{id}");
        let token = format!("v{i}@{NOW}");
        basis.push(json!({"sourceKind":"scene-body","sourceKey":key,"revisionToken":token}));
        reads.push(json!({"sourceKind":"scene-body","inputRef":key,"kind":"snapshot-document","revisionToken":token}));
        if i == 1 || domain == FORESHADOW {
            evidence.push(json!({"sourceKey":key,"revisionToken":token,"documentRef":format!("D{i:06}"),
                "evidenceRef":format!("ev:{id}"),"quote":QUOTE,"quoteDigest":format!("sha256:{}", hex::encode(Sha256::digest(QUOTE)))}));
        }
    }
    let mut envelope = json!({"schemaVersion":1,"runId":"r","taskId":"task-r","reconcilerId":"grimodex.extraction",
        "reconcilerVersion":"1","proposalSchemaId":format!("narrative.{domain}.review"),"proposalSchemaVersion":"1",
        "sourceBasis":basis,"readSet":reads,"evidenceSet":evidence,"changeKind":"add"});
    digest(&mut envelope);
    let (kind, body) = if domain == PLOT {
        ("plot.thread.review", plot())
    } else {
        ("foreshadow.thread.review", foreshadow())
    };
    serde_json::from_value(json!({"runId":"r","projectId":"p","proposalSetId":"set",
        "setKind":format!("d4.{domain}.review@1"),"proposals":[{"proposalId":"prop","proposalKey":"key",
        "kind":kind,"payloadJson":body,"reconciliationEnvelope":envelope}]})).unwrap()
}

fn env(data: &mut SaveProposalSetPayload) -> &mut Value {
    data.proposals[0].reconciliation_envelope.as_mut().unwrap()
}

fn save(db: &Database, data: SaveProposalSetPayload) -> anyhow::Result<Value> {
    Ok(nx::narrative_extraction_save_proposal_set(db, data)?["proposals"][0].clone())
}

fn edit(saved: &Value, body: Value) -> AppendRevisionPayload {
    serde_json::from_value(json!({"projectId":"p","runId":"r","proposalId":"prop","payloadJson":body,
        "expectedCurrentRevisionId":saved["revisionId"],"inheritReconciliationEnvelope":{
        "parentRevisionId":saved["revisionId"],"expectedEnvelopeDigest":saved["reconciliationEnvelopeDigest"]}})).unwrap()
}

fn approve_edit(db: &Database, edit: AppendRevisionPayload, human: bool) -> anyhow::Result<Value> {
    let mut input = serde_json::to_value(edit)?;
    input["decision"] = json!("approved");
    let approve = if human {
        nx::narrative_extraction_revise_and_decide_as_human
    } else {
        nx::narrative_extraction_revise_and_decide
    };
    approve(db, serde_json::from_value(input)?)
}

fn decide(db: &Database, saved: &Value, human: bool, decision: &str) -> anyhow::Result<Value> {
    let append = if human {
        nx::narrative_extraction_append_human_decision
    } else {
        nx::narrative_extraction_append_decision
    };
    append(
        db,
        serde_json::from_value(json!({
            "projectId":"p", "runId":"r", "proposalId":saved["proposalId"],
            "revisionId":saved["revisionId"], "decision":decision
        }))?,
    )
}

fn counts(db: &Database) -> [i64; 8] {
    db.with_conn(|conn| {
        Ok([
            "narrative_proposal_sets",
            "narrative_proposals",
            "narrative_proposal_revisions",
            "narrative_revision_source_basis",
            "narrative_dependency_edges",
            "narrative_proposal_decisions",
            "narrative_dependency_edge_states",
            "narrative_consumer_freshness",
        ]
        .map(|table| {
            conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap()
        }))
    })
    .unwrap()
}

#[track_caller]
fn reject(db: &Database, code: &str, op: impl FnOnce() -> anyhow::Result<Value>) {
    let before = counts(db);
    let err = op().expect_err("invalid input accepted");
    let message = format!("{err:#}");
    assert!(message.contains(code), "{message}");
    assert!(
        !message.contains(TITLE) && !message.contains(QUOTE),
        "{message}"
    );
    assert_eq!(counts(db), before);
}

fn stored(db: &Database, saved: &Value) -> (Value, Value) {
    db.with_conn(|conn| {
        let id = saved["revisionId"].as_str().unwrap();
        let (body, envelope): (String, String) = conn.query_row(
            "SELECT payload_json, reconciliation_envelope_json FROM narrative_proposal_revisions
              WHERE id = ?1 AND origin_kind = 'enveloped'",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let rows: i64 = conn.query_row(
            "SELECT count(*) FROM narrative_revision_source_basis
              WHERE revision_id = ?1 AND source_kind = 'scene-body'",
            [id],
            |r| r.get(0),
        )?;
        assert_eq!(rows, 2);
        Ok((
            serde_json::from_str(&body)?,
            serde_json::from_str(&envelope)?,
        ))
    })
    .unwrap()
}

fn body_digest(text: &str) -> String {
    format!("sha256:{}", hex::encode(Sha256::digest(text)))
}

fn with_empty_scene_digests(envelope: &mut Value) -> &Value {
    for row in envelope["evidenceSet"].as_array().unwrap().clone() {
        envelope["citedSceneDigests"][row["sourceKey"].as_str().unwrap()] = json!(body_digest(""));
    }
    envelope
}

#[test]
fn saves_closed_reviews_and_preserves_inference_ids_in_order() {
    for domain in [PLOT, FORESHADOW] {
        let db = database(domain);
        let mut input = set(domain);
        let saved = save(&db, input.clone()).unwrap();
        assert_eq!(saved["originKind"], "enveloped");
        let (body, envelope) = stored(&db, &saved);
        assert_eq!(body, input.proposals[0].payload_json);
        if domain == FORESHADOW {
            env(&mut input)[MARK] = json!(CREATE);
        }
        assert_eq!(&envelope, with_empty_scene_digests(env(&mut input)));
        assert_eq!(counts(&db)[3], 2);
    }
}

#[test]
fn foreshadow_mark_is_sealed_before_approval_and_preserved_on_inheritance() {
    let db = database(FORESHADOW);
    let mut input = set(FORESHADOW);
    input.proposals[0].payload_json["links"] = json!([]);
    let saved = save(&db, input).unwrap();
    let (body, envelope) = stored(&db, &saved);
    assert_eq!(envelope[MARK], CREATE);
    assert_eq!(
        saved["reconciliationEnvelopeDigest"],
        grimodex_core::canonical_json_digest(&envelope).unwrap()
    );
    decide(&db, &saved, true, "approved").unwrap();
    let revised = nx::narrative_extraction_append_revision(&db, edit(&saved, body)).unwrap();
    assert_eq!(stored(&db, &revised).1, envelope);
    assert_eq!(
        revised["reconciliationEnvelopeDigest"],
        saved["reconciliationEnvelopeDigest"]
    );
}

#[test]
fn foreshadow_mark_is_not_added_to_sealed_seeds_or_replacement_revisions() {
    let db = database(FORESHADOW);
    let mut input = set(FORESHADOW);
    let raw = env(&mut input).clone();
    let previous = with_empty_scene_digests(env(&mut input)).clone();
    let saved = save(&db, input).unwrap();
    let mut next = edit(&saved, foreshadow());
    next.inherit_reconciliation_envelope = None;
    next.reconciliation_envelope = Some(raw);
    let mut marked = next.clone();
    marked.reconciliation_envelope.as_mut().unwrap()[MARK] = json!(CREATE);
    reject(&db, ENV, || {
        nx::narrative_extraction_append_revision(&db, marked)
    });
    let revised = nx::narrative_extraction_append_revision(&db, next).unwrap();
    for revision in [&saved, &revised] {
        assert_eq!(stored(&db, revision).1, previous);
        assert_eq!(
            revision["reconciliationEnvelopeDigest"],
            "sha256:65241ec6d9d7498d28b552235a28df9213b56e81e4cd93bcf8908f4d7f848104"
        );
    }
}

#[test]
fn foreshadow_mark_rejects_other_values_types_and_review_kinds() {
    for (domain, value) in [
        (FORESHADOW, json!("foreshadow.aggregate.create")),
        (FORESHADOW, json!(1)),
        (FORESHADOW, Value::Null),
        (PLOT, json!(CREATE)),
    ] {
        let db = database(domain);
        let mut input = set(domain);
        env(&mut input)[MARK] = value;
        reject(&db, ENV, || save(&db, input));
    }
}

fn legacy() -> SaveProposalSetPayload {
    let mut input = set(PLOT);
    input.set_kind = "plot.extract.review@1".into();
    input.proposals[0].kind = "plot.thread.create".into();
    env(&mut input)["proposalSchemaId"] = json!("narrative.test");
    input
}

#[test]
fn any_single_review_key_requires_all_four_matching_keys() {
    for surface in ["d4.review", "plot.extract"] {
        let db = fixture(surface, PLOT, "d4.review.plot-thread", json!(["a", "b"]));
        let (mut input, other) = if surface == "d4.review" {
            (set(PLOT), legacy())
        } else {
            (legacy(), set(PLOT))
        };
        for i in 0..3 {
            let mut bad = input.clone();
            match i {
                0 => bad.set_kind = other.set_kind.clone(),
                1 => bad.proposals[0].kind = other.proposals[0].kind.clone(),
                _ => {
                    env(&mut bad)["proposalSchemaId"] =
                        other.proposals[0].reconciliation_envelope.as_ref().unwrap()
                            ["proposalSchemaId"]
                            .clone()
                }
            }
            reject(&db, KEY, || save(&db, bad));
        }
        reject(&db, KEY, || save(&db, other));
        if surface == "d4.review" {
            env(&mut input)["proposalSchemaId"] = json!("narrative.foreshadow.review");
            reject(&db, KEY, || save(&db, input));
        }
    }
}

#[test]
fn domain_task_kind_and_task_owner_are_bound_to_run() {
    for (domain, task) in [
        (FORESHADOW, "d4.review.plot-thread"),
        (PLOT, "d4.review.foreshadow"),
    ] {
        let db = fixture("d4.review", domain, task, json!(["a", "b"]));
        reject(&db, KEY, || save(&db, set(PLOT)));
    }
    let db = database(PLOT);
    run(
        &db,
        "other-run",
        "d4.review",
        PLOT,
        "d4.review.plot-thread",
        json!(["a", "b"]),
    );
    let mut input = set(PLOT);
    env(&mut input)["taskId"] = json!("task-other-run");
    reject(&db, KEY, || save(&db, input));

    let mut missing_task = set(PLOT);
    env(&mut missing_task)
        .as_object_mut()
        .unwrap()
        .remove("taskId");
    reject(&db, ENV, || save(&db, missing_task));
}

#[test]
fn rejects_unbound_and_open_envelopes_or_unapproved_storage() {
    let db = database(PLOT);
    let mut input = set(PLOT);
    input.proposals[0].reconciliation_envelope = None;
    reject(&db, ENV, || save(&db, input));
    for (path, value) in [
        ("/schemaVersion", json!(2)),
        ("/changeKind", json!("revise")),
        ("/evidenceSet", json!([])),
        ("/sourceBasis/0/sourceKind", json!("codex-catalog")),
        ("/sourceBasis/0/sourceKey", json!("snapshot:r")),
        ("/sourceBasis/1/revisionToken", json!("wrong")),
        ("/evidenceSet/0/revisionToken", json!("wrong")),
        ("/evidenceSet/0/quoteDigest", json!("bad")),
        ("/readSetDigest", json!("bad")),
    ] {
        let mut bad = set(PLOT);
        *env(&mut bad).pointer_mut(path).unwrap() = value;
        reject(&db, ENV, || save(&db, bad));
    }
    for path in ["", "/sourceBasis/0", "/evidenceSet/0", "/readSet/0"] {
        let mut bad = set(PLOT);
        env(&mut bad).pointer_mut(path).unwrap()["contextSet"] = json!([{"codexText":QUOTE}]);
        digest(env(&mut bad));
        reject(&db, ENV, || save(&db, bad));
    }
    let mut missing = set(PLOT);
    env(&mut missing)["readSet"].as_array_mut().unwrap().pop();
    digest(env(&mut missing));
    reject(&db, ENV, || save(&db, missing));
    let mut unbound = set(PLOT);
    for row in env(&mut unbound)["readSet"].as_array_mut().unwrap() {
        row.as_object_mut().unwrap().remove("revisionToken");
    }
    digest(env(&mut unbound));
    reject(&db, ENV, || save(&db, unbound));
}

#[test]
fn children_and_links_require_local_evidence_and_reject_extra_body_text() {
    for (domain, path, value) in [
        (
            PLOT,
            "/markers/0/evidenceAnchorIds",
            json!(["ev:a", "missing"]),
        ),
        (PLOT, "/markers/0/documentRef", json!("D000002")),
        (
            FORESHADOW,
            "/setups/0/evidenceAnchorIds",
            json!(["ev:a", "ev:b"]),
        ),
        (FORESHADOW, "/payoffs/0/documentRef", json!("D000001")),
        (FORESHADOW, "/links/0/evidenceAnchorIds", json!(["missing"])),
    ] {
        let db = database(domain);
        let mut bad = set(domain);
        *bad.proposals[0].payload_json.pointer_mut(path).unwrap() = value;
        reject(&db, BODY, || save(&db, bad));
    }
    let db = database(PLOT);
    for field in ["body", "contextSet", "codexText", "fullResponse"] {
        let mut bad = set(PLOT);
        bad.proposals[0].payload_json[field] = json!(QUOTE);
        reject(&db, BODY, || save(&db, bad));
    }
}

#[test]
fn empty_children_still_require_an_evidence_anchor() {
    for domain in [PLOT, FORESHADOW] {
        let db = database(domain);
        let mut input = set(domain);
        let body = &mut input.proposals[0].payload_json;
        body["blocked"] = json!(true);
        if domain == PLOT {
            body["thread"]["binding"] = json!({"kind":"unresolved","candidateThreadRefs":["PT1"]});
            body["markers"] = json!([]);
        } else {
            body["thread"]["binding"] = json!({"kind":"already-satisfied","foreshadowRef":"FS1"});
            for key in ["setups", "payoffs", "links"] {
                body[key] = json!([]);
            }
        }
        let mut bad = input.clone();
        env(&mut bad)["evidenceSet"] = json!([]);
        reject(&db, ENV, || save(&db, bad));
        save(&db, input).unwrap();
    }
}

#[test]
fn rejects_empty_summary_duplicate_and_partial_sets_atomically() {
    let db = database(PLOT);
    let mut empty = set(PLOT);
    empty.proposals.clear();
    reject(&db, "NEX_D4_SAVE_", || save(&db, empty));
    let mut summary = set(PLOT);
    summary.summary_json = Some(json!({}));
    reject(&db, "NEX_D4_SAVE_", || save(&db, summary));
    let mut mixed = set(PLOT);
    let mut second = mixed.proposals[0].clone();
    second.proposal_id = None;
    second.proposal_key = "second".into();
    second.payload_json["body"] = json!(QUOTE);
    mixed.proposals.push(second);
    reject(&db, BODY, || save(&db, mixed));
    let first = save(&db, set(PLOT)).unwrap();
    let mut duplicate = set(PLOT);
    duplicate.proposal_set_id = None;
    duplicate.proposals[0].proposal_id = None;
    reject(&db, "NEX_D4_SAVE_SET_DUPLICATE", || save(&db, duplicate));
    assert_eq!(stored(&db, &first).0, plot());
}

#[test]
fn revision_requires_explicit_binding_matching_kind_and_same_root() {
    let db = database(PLOT);
    let saved = save(&db, set(PLOT)).unwrap();
    let mut bad = edit(&saved, plot());
    bad.inherit_reconciliation_envelope = None;
    reject(&db, ENV, || {
        nx::narrative_extraction_append_revision(&db, bad)
    });
    reject(&db, BODY, || {
        nx::narrative_extraction_append_revision(&db, edit(&saved, foreshadow()))
    });
    reject(&db, BODY, || {
        approve_edit(&db, edit(&saved, foreshadow()), false)
    });
    let mut changed = plot();
    changed["thread"]["threadHypothesisId"] = json!("plot-thread:2");
    changed["markers"][0]["threadHypothesisId"] = json!("plot-thread:2");
    reject(&db, "NEX_D4_SAVE_ROOT_CHANGED", || {
        nx::narrative_extraction_append_revision(&db, edit(&saved, changed))
    });
    nx::narrative_extraction_append_revision(&db, edit(&saved, plot())).unwrap();
}

#[test]
fn optional_positions_validate_quote_and_legacy_envelopes_still_save() {
    let legacy_db = database(PLOT);
    assert!(
        save(&legacy_db, set(PLOT)).is_ok(),
        "old envelope without positions remains accepted"
    );
    let db = database(PLOT);
    sql(&db, "UPDATE tree_nodes SET content='{\"type\":\"doc\",\"content\":[{\"type\":\"paragraph\",\"content\":[{\"type\":\"text\",\"text\":\"private quote\"}]}]}' WHERE id='a'");
    let mut data = set(PLOT);
    env(&mut data)["evidenceSet"][0]["fromPos"] = json!(0);
    env(&mut data)["evidenceSet"][0]["toPos"] = json!(13);
    assert!(save(&db, data).is_ok());
}

#[test]
fn optional_positions_reject_a_correct_quote_at_the_wrong_position() {
    let db = database(PLOT);
    sql(&db, "UPDATE tree_nodes SET content='{\"type\":\"doc\",\"content\":[{\"type\":\"paragraph\",\"content\":[{\"type\":\"text\",\"text\":\"xprivate quote y\"}]}]}' WHERE id='a'");
    let mut data = set(PLOT);
    env(&mut data)["evidenceSet"][0]["fromPos"] = json!(2);
    env(&mut data)["evidenceSet"][0]["toPos"] = json!(15);
    assert_eq!(env(&mut data)["evidenceSet"][0]["quote"], json!(QUOTE));
    assert_eq!(
        env(&mut data)["evidenceSet"][0]["quoteDigest"],
        json!(format!("sha256:{}", hex::encode(Sha256::digest(QUOTE))))
    );
    assert_eq!(save(&db, data).unwrap_err().to_string(), ENV);
}

#[test]
fn revision_rechecks_replaced_quotes_and_schema() {
    let db = database(PLOT);
    let saved = save(&db, set(PLOT)).unwrap();
    let mut next = edit(&saved, plot());
    next.inherit_reconciliation_envelope = None;
    let mut e = env(&mut set(PLOT)).clone();
    e["proposalSchemaId"] = json!("narrative.foreshadow.review");
    next.reconciliation_envelope = Some(e.clone());
    reject(&db, KEY, || {
        nx::narrative_extraction_append_revision(&db, next.clone())
    });
    e["proposalSchemaId"] = json!("narrative.plot-thread.review");
    e["evidenceSet"][0]["quote"] = json!("changed quote");
    next.reconciliation_envelope = Some(e.clone());
    reject(&db, ENV, || {
        nx::narrative_extraction_append_revision(&db, next.clone())
    });
    e["evidenceSet"][0]["quoteDigest"] = json!(format!(
        "sha256:{}",
        hex::encode(Sha256::digest("changed quote"))
    ));
    next.reconciliation_envelope = Some(e.clone());
    let revision = nx::narrative_extraction_append_revision(&db, next).unwrap();
    assert_eq!(&stored(&db, &revision).1, with_empty_scene_digests(&mut e));
}

fn reject_document(mut bad: SaveProposalSetPayload) {
    let db = database(PLOT);
    reject(&db, ENV, || save(&db, bad.clone()));
    let saved = save(&db, set(PLOT)).unwrap();
    let seed = bad.proposals.pop().unwrap();
    let mut next = edit(&saved, seed.payload_json);
    next.inherit_reconciliation_envelope = None;
    next.reconciliation_envelope = seed.reconciliation_envelope;
    reject(&db, ENV, || {
        nx::narrative_extraction_append_revision(&db, next)
    });
}

#[test]
fn document_number_cannot_point_at_another_in_scope_source() {
    let mut bad = set(PLOT);
    let e = env(&mut bad);
    for key in ["sourceKey", "revisionToken"] {
        e["evidenceSet"][0][key] = e["sourceBasis"][1][key].clone();
    }
    reject_document(bad);
}

#[test]
fn document_number_must_exist_in_scope() {
    let mut bad = set(PLOT);
    env(&mut bad)["evidenceSet"][0]["documentRef"] = json!("D000003");
    bad.proposals[0].payload_json["markers"][0]["documentRef"] = json!("D000003");
    reject_document(bad);
}

#[test]
fn cannot_guess_malformed_document_number() {
    let mut bad = set(PLOT);
    env(&mut bad)["evidenceSet"][0]["documentRef"] = json!("D1");
    bad.proposals[0].payload_json["markers"][0]["documentRef"] = json!("D1");
    reject_document(bad);
}

#[test]
fn linked_candidates_cannot_be_approved_or_prepared() {
    let db = database(FORESHADOW);
    let mut input = set(FORESHADOW);
    with_empty_scene_digests(env(&mut input));
    let saved = save(&db, input).unwrap();
    for human in [false, true] {
        reject(&db, LINKS, || decide(&db, &saved, human, "approved"));
        reject(&db, LINKS, || {
            approve_edit(&db, edit(&saved, foreshadow()), human)
        });
    }
    let before = load_narrative_runtime_policy_from_db(&db).unwrap();
    set_narrative_runtime_policy(
        &db,
        SetNarrativeRuntimePolicyInput {
            expected_version: before.version,
            runtime_mode: "manual-apply".into(),
            maintenance_enabled: false,
            generic_import_enabled: false,
            background_ai_enabled: false,
        },
    )
    .unwrap();
    let plan = json!({"projectId":"p","runId":"r","proposalSetId":"set","requestId":"request","sessionId":"session",
        "planDigest":"plan","operations":[{"kind":"foreshadow.aggregate.create",
            "payload":{"foreshadowId":"fs","hypothesisId":"foreshadow-thread:1","title":TITLE,"secret":false,
                "setups":[{"setupId":"s","sceneId":"a","fromPos":0,"toPos":1,"role":"plant","kind":"designated_existing","rationale":"test"}]},
            "proposalId":"prop","revisionId":saved["revisionId"]}],
        "applications":[{"proposalId":"prop","revisionId":saved["revisionId"]}]});
    reject(&db, "NEX_PROPOSAL_NOT_APPROVED", || {
        nx::narrative_extraction_prepare_commit(&db, serde_json::from_value(plan)?)
    });
    decide(&db, &saved, true, "held").unwrap();
    decide(&db, &saved, true, "rejected").unwrap();
}

#[test]
fn approval_uses_new_links_not_previous_links() {
    let db = database(FORESHADOW);
    let mut unlinked = set(FORESHADOW);
    unlinked.proposals[0].payload_json["links"] = json!([]);
    let saved = save(&db, unlinked).unwrap();
    let mut linked = foreshadow();
    linked["links"][0]["bridgeKind"] = json!("other");
    reject(&db, LINKS, || approve_edit(&db, edit(&saved, linked), true));
    decide(&db, &saved, false, "approved").unwrap();
    let db = database(FORESHADOW);
    let saved = save(&db, set(FORESHADOW)).unwrap();
    let mut body = foreshadow();
    body["links"] = json!([]);
    approve_edit(&db, edit(&saved, body), true).unwrap();
}

const CHANGE_A: &str = "UPDATE tree_nodes SET version=3 WHERE id='a'";
const CHANGE_B: &str = "UPDATE tree_nodes SET version=3 WHERE id='b'";
const DELETE_B: &str = "DELETE FROM tree_nodes WHERE id='b'";

const CHANGE_BODY: &str = r#"UPDATE tree_nodes SET version=3,
    content='{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"changed"}]}]}'
    WHERE id='a'"#;
const CHANGE_BODY_B: &str = r#"UPDATE tree_nodes SET version=3,
    content='{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"changed"}]}]}'
    WHERE id='b'"#;

fn add_beat(db: &Database, id: &str) {
    let doc = json!({"type":"doc","content":[
        {"type":"paragraph","content":[{"type":"text","text":QUOTE}]},
        {"type":"sceneBeat","content":[{"type":"text","text":"beat"}]}
    ]});
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE tree_nodes SET content=?1 WHERE id=?2",
            [doc.to_string().as_str(), id],
        )?;
        Ok(())
    })
    .unwrap();
}

// 従来の呼び手の試験には、作成印の導入前に封じた引用元を使う。
fn legacy_apply_input(mut input: SaveProposalSetPayload) -> SaveProposalSetPayload {
    for seed in &mut input.proposals {
        let e = seed.reconciliation_envelope.as_mut().unwrap();
        for row in e["evidenceSet"].as_array().unwrap().clone() {
            e["citedSceneDigests"][row["sourceKey"].as_str().unwrap()] =
                json!(body_digest("private quote\nbeat"));
        }
    }
    input
}

fn d4_apply_fixture(
    input: SaveProposalSetPayload,
    request_id: &str,
    positioned: bool,
) -> (Database, PrepareCommitPayload) {
    apply_fixture(
        legacy_apply_input(input),
        request_id,
        positioned,
        Some(true),
    )
}

fn apply_fixture(
    mut input: SaveProposalSetPayload,
    request_id: &str,
    positioned: bool,
    human: Option<bool>,
) -> (Database, PrepareCommitPayload) {
    let db = database(FORESHADOW);
    add_beat(&db, "a");
    add_beat(&db, "b");
    if env(&mut input)["evidenceSet"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["sourceKey"] == "project:scene:c")
    {
        sql(
            &db,
            &format!(
                "INSERT INTO tree_nodes(id,project_id,node_type,title,content,version,updated_at)
                 VALUES ('c','p','scene','C','{{}}',3,'{NOW}');
                 UPDATE narrative_extraction_runs
                    SET scope_json='{{\"sceneIds\":[\"a\",\"b\",\"c\"]}}' WHERE id='r';"
            ),
        );
        add_beat(&db, "c");
    }
    for seed in &mut input.proposals {
        seed.payload_json["links"] = json!([]);
        let envelope = seed.reconciliation_envelope.as_mut().unwrap();
        if positioned {
            for row in envelope["evidenceSet"].as_array_mut().unwrap() {
                if row["fromPos"].is_null() && row["toPos"].is_null() {
                    row["fromPos"] = json!(0);
                    row["toPos"] = json!(13);
                }
            }
        }
    }
    let saved = nx::narrative_extraction_save_proposal_set(&db, input.clone()).unwrap();
    let mut operations = Vec::new();
    let mut applications = Vec::new();
    for (index, seed) in input.proposals.iter().enumerate() {
        let revision = &saved["proposals"][index];
        if let Some(human) = human {
            decide(&db, revision, human, "approved").unwrap();
        }
        let operation = d4_operation(
            &seed.payload_json,
            &seed.reconciliation_envelope.as_ref().unwrap()["evidenceSet"],
            revision,
        );
        applications.push(CommitApplicationRef {
            proposal_id: operation.proposal_id.clone(),
            revision_id: operation.revision_id.clone(),
        });
        operations.push(operation);
    }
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
    (
        db,
        PrepareCommitPayload {
            project_id: "p".into(),
            run_id: "r".into(),
            proposal_set_id: "set".into(),
            request_id: request_id.into(),
            plan_digest: format!("{request_id}-plan"),
            session_id: format!("{request_id}-session"),
            surface: Some("narrative-extraction".into()),
            operations,
            applications,
            expected_tail_ordinal: None,
            entity_bindings: vec![],
            expected_calendar_version: None,
        },
    )
}

fn d4_operation(proposal: &Value, evidence_set: &Value, saved: &Value) -> CommitOperation {
    let proposal_id = saved["proposalId"].as_str().unwrap();
    let id = |prefix: &str, signal: &str| {
        let digest = Sha256::digest(format!("{proposal_id}\0{signal}").as_bytes());
        format!("{prefix}-{}", hex::encode(&digest[..16]))
    };
    let evidence_position = |item: &Value| {
        let anchor = item["evidenceAnchorIds"][0].as_str().unwrap();
        let row = evidence_set
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["evidenceRef"] == anchor)
            .unwrap();
        let scene = row["sourceKey"]
            .as_str()
            .unwrap()
            .strip_prefix("project:scene:")
            .unwrap();
        let pm_shift = if scene == "c" { 2 } else { 1 };
        (
            scene.to_owned(),
            row["fromPos"].as_i64().unwrap_or_default() + pm_shift,
            row["toPos"].as_i64().unwrap_or_default() + pm_shift,
        )
    };
    let setups = proposal["setups"].as_array().unwrap().iter().map(|item| {
        let signal = item["setupSignalId"].as_str().unwrap();
        let (scene, from, to) = evidence_position(item);
        json!({"setupId":id("d4-setup", signal),"sceneId":scene,"fromPos":from,"toPos":to,
            "role":"plant","kind":"designated_existing","aiStrength":item["strength"],"rationale":item["note"]})
    }).collect::<Vec<_>>();
    let mut payoffs = proposal["payoffs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| {
            let signal = item["payoffSignalId"].as_str().unwrap();
            let (scene, from, to) = evidence_position(item);
            (item, scene, from, to, id("d4-payoff", signal))
        })
        .collect::<Vec<_>>();
    let primary = payoffs
        .iter()
        .enumerate()
        .min_by_key(|(_, (_, scene, _, _, _))| match scene.as_str() {
            "a" => 0,
            "b" => 1,
            _ => 2,
        })
        .map(|(index, _)| index);
    let payoff_json = payoffs.iter_mut().enumerate().map(|(index, (item, scene, from, to, payoff_id))| {
        json!({"payoffId":payoff_id,"sceneId":scene,"fromPos":from,"toPos":to,
            "role":"payoff","confirmed":false,"primary":Some(index)==primary,"rationale":item["note"]})
    }).collect::<Vec<_>>();
    let support_edges = proposal["links"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| {
            json!({"setupId":id("d4-setup", item["setupSignalId"].as_str().unwrap()),
            "payoffId":id("d4-payoff", item["payoffSignalId"].as_str().unwrap()),
            "bridgeKind":item["bridgeKind"].as_str().unwrap_or("unspecified"),"explanation":null})
        })
        .collect::<Vec<_>>();
    let root = proposal["thread"]["threadHypothesisId"].as_str().unwrap();
    CommitOperation {
        kind: "foreshadow.aggregate.create".into(),
        payload: json!({
            "foreshadowId":id("d4-foreshadow", root),
            "hypothesisId":root, "title":TITLE, "intent":null,
            "mechanism":null, "secret":false,
            "setups":setups,"payoffs":payoff_json,"supportEdges":support_edges,"codexEntryIds":[]
        }),
        proposal_id: proposal_id.into(),
        revision_id: saved["revisionId"].as_str().unwrap().into(),
    }
}

#[test]
fn plain_approval_accepts_title_or_order_changes_but_edited_approval_requires_the_version() {
    for (human, change) in [
        (
            true,
            "UPDATE tree_nodes SET title='renamed', version=3 WHERE id='a'",
        ),
        (
            false,
            "UPDATE tree_nodes SET sort_order='z0', version=3 WHERE id='a'",
        ),
    ] {
        let db = database(PLOT);
        add_beat(&db, "a");
        let saved = save(&db, set(PLOT)).unwrap();
        let envelope = stored(&db, &saved).1;
        assert_eq!(
            envelope["citedSceneDigests"],
            json!({"project:scene:a":body_digest("private quote\nbeat")})
        );
        assert!(!envelope.to_string().contains("beat"));
        let revised = nx::narrative_extraction_append_revision(&db, edit(&saved, plot())).unwrap();
        sql(&db, change);
        reject(&db, STALE, || {
            approve_edit(&db, edit(&revised, plot()), human)
        });
        decide(&db, &revised, human, "approved").unwrap();
    }
}

#[test]
fn approval_rechecks_every_cited_body_including_beats_even_without_a_version_bump() {
    let db = database(FORESHADOW);
    add_beat(&db, "b");
    let mut input = set(FORESHADOW);
    input.proposals[0].payload_json["links"] = json!([]);
    let saved = save(&db, input).unwrap();
    sql(
        &db,
        "UPDATE tree_nodes SET content=replace(content,'beat','changed') WHERE id='b'",
    );
    reject(&db, STALE, || decide(&db, &saved, true, "approved"));
}

#[test]
fn same_body_cannot_override_hidden_archived_or_foreign_scene() {
    for change in [
        "UPDATE tree_nodes SET context_mode='hidden' WHERE id='a'",
        "UPDATE tree_nodes SET archived_at='2026-09-01' WHERE id='a'",
        "UPDATE tree_nodes SET project_id='other' WHERE id='a'",
    ] {
        let db = database(PLOT);
        let saved = save(&db, set(PLOT)).unwrap();
        sql(&db, change);
        for human in [false, true] {
            reject(&db, "NEX_SOURCE_MISSING", || {
                decide(&db, &saved, human, "approved")
            });
        }
    }
}

#[test]
fn client_cannot_supply_the_digest_of_a_future_body_on_save_or_replacement() {
    let db = database(PLOT);
    let mut forged = set(PLOT);
    env(&mut forged)["citedSceneDigests"] = json!({
        "project:scene:a": body_digest("changed")
    });
    reject(&db, ENV, || save(&db, forged.clone()));
    let saved = save(&db, set(PLOT)).unwrap();
    let mut next = edit(&saved, plot());
    next.inherit_reconciliation_envelope = None;
    next.reconciliation_envelope = Some(env(&mut forged).clone());
    reject(&db, ENV, || {
        nx::narrative_extraction_append_revision(&db, next)
    });
    sql(&db, CHANGE_BODY);
    reject(&db, STALE, || decide(&db, &saved, true, "approved"));
}

#[test]
fn positioned_evidence_checks_source_freshness_before_its_position() {
    for (change, code) in [
        (CHANGE_BODY, STALE),
        ("DELETE FROM tree_nodes WHERE id='a'", "NEX_SOURCE_MISSING"),
        (
            "UPDATE tree_nodes SET context_mode='hidden' WHERE id='a'",
            "NEX_SOURCE_MISSING",
        ),
    ] {
        let db = database(PLOT);
        let mut input = set(PLOT);
        env(&mut input)["evidenceSet"][0]["fromPos"] = json!(1);
        env(&mut input)["evidenceSet"][0]["toPos"] = json!(5);
        sql(&db, change);
        reject(&db, code, || save(&db, input.clone()));
    }
}

#[test]
fn positioned_revision_checks_source_freshness_before_its_position() {
    for (change, code) in [
        (CHANGE_BODY, STALE),
        ("DELETE FROM tree_nodes WHERE id='a'", "NEX_SOURCE_MISSING"),
        (
            "UPDATE tree_nodes SET context_mode='hidden' WHERE id='a'",
            "NEX_SOURCE_MISSING",
        ),
    ] {
        let db = database(PLOT);
        add_beat(&db, "a");
        let mut input = set(PLOT);
        env(&mut input)["evidenceSet"][0]["fromPos"] = json!(0);
        env(&mut input)["evidenceSet"][0]["toPos"] = json!(13);
        let saved = save(&db, input).unwrap();
        sql(&db, change);
        reject(&db, code, || {
            nx::narrative_extraction_append_revision(&db, edit(&saved, plot()))
        });

        let db = database(PLOT);
        add_beat(&db, "a");
        let mut input = set(PLOT);
        env(&mut input)["evidenceSet"][0]["fromPos"] = json!(0);
        env(&mut input)["evidenceSet"][0]["toPos"] = json!(13);
        let saved = save(&db, input).unwrap();
        sql(&db, change);
        reject(&db, code, || approve_edit(&db, edit(&saved, plot()), true));
    }
}

#[test]
fn quoted_changes_and_deletions_block_save_revision_and_both_actors() {
    for (change, code) in [
        (CHANGE_BODY, STALE),
        ("DELETE FROM tree_nodes WHERE id='a'", "NEX_SOURCE_MISSING"),
    ] {
        let db = database(PLOT);
        sql(&db, change);
        reject(&db, code, || save(&db, set(PLOT)));
        let db = database(PLOT);
        let saved = save(&db, set(PLOT)).unwrap();
        sql(&db, change);
        reject(&db, code, || {
            nx::narrative_extraction_append_revision(&db, edit(&saved, plot()))
        });
        for human in [false, true] {
            reject(&db, code, || decide(&db, &saved, human, "approved"));
        }
        decide(&db, &saved, true, "held").unwrap();
    }
}

#[test]
fn revise_and_approve_rolls_back_when_only_quoted_scene_changed() {
    let db = database(PLOT);
    let saved = save(&db, set(PLOT)).unwrap();
    sql(&db, CHANGE_A);
    for human in [false, true] {
        reject(&db, STALE, || {
            approve_edit(&db, edit(&saved, plot()), human)
        });
    }
}

#[test]
fn unquoted_change_keeps_original_reads_edges_and_stale_inbox_after_approval() {
    for human in [false, true] {
        let db = database(PLOT);
        sql(&db, CHANGE_B);
        let mut input = set(PLOT);
        let saved = save(&db, input.clone()).unwrap();
        let revised = nx::narrative_extraction_append_revision(&db, edit(&saved, plot())).unwrap();
        for revision in [&saved, &revised] {
            assert_eq!(
                &stored(&db, revision).1,
                with_empty_scene_digests(env(&mut input))
            );
            db.with_conn(|conn| {
                let mut stmt = conn.prepare("SELECT source_object_identity,read_set_json FROM narrative_dependency_edges
                    WHERE consumer_kind='proposal-revision' AND consumer_key=?1 ORDER BY source_object_identity")?;
                let rows = stmt.query_map([revision["revisionId"].as_str().unwrap()], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })?.collect::<Result<Vec<_>, _>>()?;
                assert_eq!(rows, vec![
                    ("project:scene:a".into(), json!([format!("v1@{NOW}")]).to_string()),
                    ("project:scene:b".into(), json!([format!("v2@{NOW}")]).to_string()),
                ]);
                Ok(())
            }).unwrap();
        }
        consume_scene_changes(&db);
        decide(&db, &revised, human, "approved").unwrap();
        assert_stale(&db, &saved, "stale");
        assert_stale(&db, &revised, "stale");
    }
}

fn consume_scene_changes(db: &Database) {
    // 未評価の辺は unknown が優先されるため、A の既存版と B の更新を両方評価する。
    for (scene, seq, before, after) in [("a", 1, 0, 1), ("b", 2, 2, 3)] {
        sql(
            db,
            &format!(
                r#"
                INSERT INTO change_events(event_uid,project_id,scene_id,domain,op_type,entity_type,entity_id,
                    payload,session_id,sequence,timestamp,prev_hash,hash)
                VALUES ('uid{seq}','p','{scene}','scene','scene.update','scene','{scene}',
                    '{{}}','session',{seq},1787078400000,'prev','hash{seq}');
                INSERT INTO narrative_change_transactions(id,project_id,request_id,source_domain,source_change_event_uid,
                    source_change_event_sequence,cause_kind,origin,application_ids_json,payload_digest,created_at)
                VALUES ('tx{seq}','p','req{seq}','scene.update','uid{seq}',{seq},'forward','human','[]','sha256:test','{NOW}');
                INSERT INTO narrative_change_events(id,project_id,transaction_id,canonical_change_event_uid,canonical_sequence,
                    event_ordinal,object_key_json,change_kind,mutation_kind,before_version,before_digest,after_version,
                    after_digest,changed_paths_json,text_impact_json,occurred_at)
                VALUES ('event{seq}','p','tx{seq}','uid{seq}',{seq},0,'{{"kind":"scene","sceneId":"{scene}"}}',
                    'content','update',{before},'sha256:before',{after},'sha256:after','["/content"]',
                    '{{"normalizerVersion":"gdx-canonical-text/1"}}','{NOW}');"#
            ),
        );
    }
    let nx::IncrementalFreshnessCycleOutcome::Processed(batch) =
        nx::run_incremental_freshness_cycle(db).unwrap()
    else {
        panic!("scene changes were not processed");
    };
    assert_eq!(batch.through_sequence_inclusive, 2);
    assert!(!batch.has_more);
}

fn consume_scene_changes_after_existing(db: &Database) {
    let base = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COALESCE(MAX(sequence), 0) FROM change_events WHERE project_id='p'",
                [],
                |row| row.get::<_, i64>(0),
            )? + 1)
        })
        .unwrap();
    for (scene, sequence, before, after) in [("a", base, 1, 2), ("b", base + 1, 2, 3)] {
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET version=?1,updated_at=?2,content=?3 WHERE id=?4",
                rusqlite::params![
                    after,
                    "2026-08-20T00:00:00.000Z",
                    r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"changed"}]}]}"#,
                    scene,
                ],
            )?;
            Ok(())
        })
        .unwrap();
        sql(
            db,
            &format!(
                r#"
                INSERT INTO change_events(event_uid,project_id,scene_id,domain,op_type,entity_type,entity_id,
                    payload,session_id,sequence,timestamp,prev_hash,hash)
                VALUES ('d4-uid{sequence}','p','{scene}','scene','scene.update','scene','{scene}',
                    '{{}}','d4-session',{sequence},1787078400000,'prev','d4-hash{sequence}');
                INSERT INTO narrative_change_transactions(id,project_id,request_id,source_domain,source_change_event_uid,
                    source_change_event_sequence,cause_kind,origin,application_ids_json,payload_digest,created_at)
                VALUES ('d4-tx{sequence}','p','d4-req{sequence}','scene.update','d4-uid{sequence}',{sequence},'forward','human','[]','sha256:test','{NOW}');
                INSERT INTO narrative_change_events(id,project_id,transaction_id,canonical_change_event_uid,canonical_sequence,
                    event_ordinal,object_key_json,change_kind,mutation_kind,before_version,before_digest,after_version,
                    after_digest,changed_paths_json,text_impact_json,occurred_at)
                VALUES ('d4-event{sequence}','p','d4-tx{sequence}','d4-uid{sequence}',{sequence},0,'{{"kind":"scene","sceneId":"{scene}"}}',
                    'content','update',{before},'sha256:before',{after},'sha256:after','["/content"]',
                    '{{"normalizerVersion":"gdx-canonical-text/1"}}','{NOW}');"#
            ),
        );
    }
    let nx::IncrementalFreshnessCycleOutcome::Processed(batch) =
        nx::run_incremental_freshness_cycle(db).unwrap()
    else {
        panic!("D4 scene changes were not processed");
    };
    assert_eq!(batch.through_sequence_inclusive, base + 1);
    assert!(!batch.has_more);
}

fn consume_single_scene_change(db: &Database, scene: &str) {
    let sequence = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COALESCE(MAX(sequence), 0) + 1 FROM change_events WHERE project_id='p'",
                [],
                |row| row.get::<_, i64>(0),
            )?)
        })
        .unwrap();
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE tree_nodes SET version=version+1,updated_at=?1,content=?2 WHERE id=?3",
            rusqlite::params![
                "2026-08-20T00:00:00.000Z",
                r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"updated"}]}]}"#,
                scene
            ],
        )?;
        Ok(())
    })
    .unwrap();
    sql(
        db,
        &format!(
            r#"
            INSERT INTO change_events(event_uid,project_id,scene_id,domain,op_type,entity_type,entity_id,
                payload,session_id,sequence,timestamp,prev_hash,hash)
            VALUES ('d4-single-uid{sequence}','p','{scene}','scene','scene.update','scene','{scene}',
                '{{}}','d4-single-session',{sequence},1787078400000,'prev','d4-single-hash{sequence}');
            INSERT INTO narrative_change_transactions(id,project_id,request_id,source_domain,source_change_event_uid,
                source_change_event_sequence,cause_kind,origin,application_ids_json,payload_digest,created_at)
            VALUES ('d4-single-tx{sequence}','p','d4-single-req{sequence}','scene.update','d4-single-uid{sequence}',
                {sequence},'forward','human','[]','sha256:test','{NOW}');
            INSERT INTO narrative_change_events(id,project_id,transaction_id,canonical_change_event_uid,canonical_sequence,
                event_ordinal,object_key_json,change_kind,mutation_kind,before_version,before_digest,after_version,
                after_digest,changed_paths_json,text_impact_json,occurred_at)
            VALUES ('d4-single-event{sequence}','p','d4-single-tx{sequence}','d4-single-uid{sequence}',{sequence},0,
                '{{"kind":"scene","sceneId":"{scene}"}}','content','update',1,'sha256:before',2,'sha256:after',
                '["/content"]','{{"normalizerVersion":"gdx-canonical-text/1"}}','{NOW}');"#
        ),
    );
    assert!(matches!(
        nx::run_incremental_freshness_cycle(db).unwrap(),
        nx::IncrementalFreshnessCycleOutcome::Processed(_)
    ));
}

fn assert_stale(db: &Database, revision: &Value, expected: &str) {
    db.with_conn(|conn| {
        assert_eq!(nx::count_stale_proposals(conn, "p", NOW)?, 1);
        let id = revision["revisionId"].as_str().unwrap();
        let mut states = conn.prepare(
            "SELECT s.evidence_freshness FROM narrative_dependency_edges e
             JOIN narrative_dependency_edge_states s ON s.edge_id=e.id
             WHERE e.consumer_key=?1 ORDER BY e.source_object_identity",
        )?;
        let states = states
            .query_map([id], |r| r.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        assert_eq!(states, ["fresh", expected]);
        let inbox = nx::build_maintenance_inbox(conn, "p", NOW)?;
        assert!(inbox
            .iter()
            .any(|entry| entry.consumer_kind == "proposal-revision"
                && entry.consumer_key == id
                && entry.evidence_freshness.as_deref() == Some(expected)));
        Ok(())
    })
    .unwrap();
}

#[test]
fn chronicle_lists_freshness_changes_project_maintenance_counts() {
    let db = database(PLOT);
    let before = db
        .with_conn(|conn| {
            Ok((
                nx::count_stale_proposals(conn, "p", NOW)?,
                nx::maintenance_health_summary(conn, "p", NOW)?.proposals_stale,
            ))
        })
        .unwrap();
    assert_eq!(before, (0, 0));

    let _saved = save(&db, set(PLOT)).unwrap();
    sql(&db, CHANGE_B);
    consume_scene_changes(&db);
    let after = db
        .with_conn(|conn| {
            Ok((
                nx::count_stale_proposals(conn, "p", NOW)?,
                nx::maintenance_health_summary(conn, "p", NOW)?.proposals_stale,
            ))
        })
        .unwrap();
    assert_eq!(after, (1, 1));
}

#[test]
fn save_after_change_was_consumed_is_immediately_stale() {
    let db = database(PLOT);
    let input = set(PLOT);
    sql(&db, CHANGE_B);
    consume_scene_changes(&db);
    let saved = save(&db, input).unwrap();
    assert_stale(&db, &saved, "stale");
}

#[test]
fn revision_after_change_was_consumed_stays_in_stale_inbox() {
    let db = database(PLOT);
    let saved = save(&db, set(PLOT)).unwrap();
    sql(&db, CHANGE_B);
    consume_scene_changes(&db);
    assert_stale(&db, &saved, "stale");
    let revised = nx::narrative_extraction_append_revision(&db, edit(&saved, plot())).unwrap();
    assert_stale(&db, &revised, "stale");
}

#[test]
fn unquoted_deletion_is_visible_on_save_and_revision_without_another_event() {
    let db = database(PLOT);
    sql(&db, DELETE_B);
    let saved = save(&db, set(PLOT)).unwrap();
    assert_stale(&db, &saved, "source-missing");
    let revised = nx::narrative_extraction_append_revision(&db, edit(&saved, plot())).unwrap();
    assert_stale(&db, &revised, "source-missing");
}

#[test]
fn freshness_failure_rolls_back_the_entire_write() {
    for revise in [false, true] {
        let db = database(PLOT);
        let saved = revise.then(|| save(&db, set(PLOT)).unwrap());
        sql(&db, CHANGE_B);
        sql(
            &db,
            "CREATE TEMP TRIGGER refuse_freshness BEFORE INSERT ON narrative_consumer_freshness
             BEGIN SELECT RAISE(ABORT, 'test_freshness_failure'); END;",
        );
        reject(&db, "test_freshness_failure", || match saved {
            Some(saved) => nx::narrative_extraction_append_revision(&db, edit(&saved, plot())),
            None => save(&db, set(PLOT)),
        });
    }
}

#[test]
fn unquoted_read_cannot_be_omitted_from_basis_on_save_or_revision() {
    let db = database(PLOT);
    reject(&db, READ, || save(&db, read_only_b()));
    let saved = save(&db, set(PLOT)).unwrap();
    sql(&db, CHANGE_B);
    let mut next = edit(&saved, plot());
    next.inherit_reconciliation_envelope = None;
    next.reconciliation_envelope = Some(env(&mut read_only_b()).clone());
    reject(&db, READ, || {
        nx::narrative_extraction_append_revision(&db, next)
    });
}

#[test]
fn revision_cannot_relabel_an_old_quote_with_current_read_tokens() {
    let db = database(PLOT);
    let saved = save(&db, set(PLOT)).unwrap();
    sql(&db, CHANGE_A);
    let mut e = env(&mut set(PLOT)).clone();
    for field in ["sourceBasis", "evidenceSet", "readSet"] {
        e[field][0]["revisionToken"] = json!(format!("v3@{NOW}"));
    }
    digest(&mut e);
    let mut next = edit(&saved, plot());
    next.inherit_reconciliation_envelope = None;
    next.reconciliation_envelope = Some(e);
    reject(&db, READ, || {
        nx::narrative_extraction_append_revision(&db, next.clone())
    });
    reject(&db, READ, || approve_edit(&db, next, true));
}

#[test]
fn unquoted_change_cannot_turn_an_arbitrary_string_into_a_scene_token() {
    let db = database(PLOT);
    let mut bad = set(PLOT);
    let e = env(&mut bad);
    e["sourceBasis"][1]["revisionToken"] = json!(QUOTE);
    e["readSet"][1]["revisionToken"] = json!(QUOTE);
    digest(e);
    reject(&db, ENV, || save(&db, bad));
}

#[test]
fn missing_unquoted_in_scope_scene_is_allowed() {
    let db = database(PLOT);
    sql(&db, DELETE_B);
    save(&db, set(PLOT)).unwrap();
}

fn outside_scope() -> Database {
    fixture("d4.review", PLOT, "d4.review.plot-thread", json!(["a"]))
}

fn read_only_b() -> SaveProposalSetPayload {
    let mut input = set(PLOT);
    env(&mut input)["sourceBasis"].as_array_mut().unwrap().pop();
    input
}

#[test]
fn basis_must_be_within_scope_even_when_current() {
    let db = outside_scope();
    reject(&db, ENV, || save(&db, set(PLOT)));
}

#[test]
fn missing_unquoted_read_outside_scope_is_rejected() {
    let db = outside_scope();
    sql(&db, DELETE_B);
    reject(&db, READ, || save(&db, read_only_b()));
}

#[test]
fn missing_unquoted_read_reused_by_another_project_is_rejected() {
    let db = database(PLOT);
    sql(&db, "UPDATE tree_nodes SET project_id='other' WHERE id='b'");
    reject(&db, READ, || save(&db, set(PLOT)));
}

#[test]
fn changed_unquoted_reads_do_not_relax_scope_project_or_non_scene_checks() {
    let db = outside_scope();
    sql(&db, CHANGE_B);
    reject(&db, READ, || save(&db, read_only_b()));
    let db = database(PLOT);
    sql(
        &db,
        "UPDATE tree_nodes SET version=3,project_id='other' WHERE id='b'",
    );
    reject(&db, READ, || save(&db, set(PLOT)));
    let mut input = read_only_b();
    env(&mut input)["readSet"][1] = json!({"kind":"snapshot-document","sourceKind":"snapshot-document","inputRef":"snapshot:r","revisionToken":"snapshot-v0"});
    digest(env(&mut input));
    reject(&db, STALE, || save(&db, input.clone()));
    env(&mut input)["readSet"][1]["revisionToken"] = json!("snapshot-v1");
    digest(env(&mut input));
    reject(&db, ENV, || save(&db, input));
}

fn native_plan(
    input: SaveProposalSetPayload,
    human: Option<bool>,
) -> (Database, PrepareCommitPayload) {
    let (db, mut plan) = apply_fixture(input, "native", true, human);
    plan.operations.clear();
    (db, plan)
}

fn prepare_native(db: &Database, plan: &PrepareCommitPayload) -> ApplyCommitPayload {
    let prepared = nx::narrative_extraction_prepare_commit(db, plan.clone()).unwrap();
    assert_eq!(prepared["operationCount"], 1);
    ApplyCommitPayload {
        project_id: plan.project_id.clone(),
        prepared_commit_id: prepared["preparedCommitId"].as_str().unwrap().into(),
        request_id: plan.request_id.clone(),
        session_id: plan.session_id.clone(),
        expected_version: prepared["version"].as_i64(),
    }
}

#[test]
fn native_foreshadow_compiles_applications_and_replays_without_creating_twice() {
    let (db, mut plan) = apply_fixture(set(FORESHADOW), "native", true, Some(true));
    let expected = std::mem::take(&mut plan.operations);
    let request = prepare_native(&db, &plan);
    assert_eq!(
        prepare_native(&db, &plan).prepared_commit_id,
        request.prepared_commit_id
    );
    let sealed: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT prepared_plan_json FROM narrative_apply_commits",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&sealed).unwrap()["operations"],
        json!(expected)
    );
    let receipt = nx::narrative_extraction_apply_commit(&db, request.clone()).unwrap();
    assert_eq!(
        prepare_native(&db, &plan).prepared_commit_id,
        request.prepared_commit_id
    );
    let replay = nx::narrative_extraction_apply_commit(&db, request).unwrap();
    assert_eq!(replay["idempotentReplay"], true);
    assert_eq!(replay["created"], receipt["created"]);
    let mut supplied = plan.clone();
    supplied.proposal_set_id = "other".into();
    supplied.operations = expected;
    reject(&db, "NEX_D4_FORESHADOW_NATIVE_PLAN_REQUIRED", || {
        nx::narrative_extraction_prepare_commit(&db, supplied)
    });
    let mut changed = plan.clone();
    changed.surface = None;
    reject(&db, "NEX_COMMIT_IDEMPOTENCY_CONFLICT", || {
        nx::narrative_extraction_prepare_commit(&db, changed)
    });
    plan.request_id = "again".into();
    reject(&db, "NEX_PROPOSAL_ALREADY_APPLIED", || {
        nx::narrative_extraction_prepare_commit(&db, plan)
    });
    db.with_conn(|conn| {
        for table in [
            "foreshadows",
            "foreshadow_setups",
            "foreshadow_payoffs",
            "narrative_proposal_applications",
            "narrative_apply_commits",
        ] {
            let count: i64 =
                conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))?;
            assert_eq!(count, 1, "{table}");
        }
        Ok(())
    })
    .unwrap();
}

#[test]
fn native_foreshadow_refuses_operations_bindings_and_duplicates() {
    let (db, mut plan) = apply_fixture(set(FORESHADOW), "native", true, Some(true));
    let code = "NEX_D4_FORESHADOW_NATIVE_PLAN_REQUIRED";
    reject(&db, code, || {
        nx::narrative_extraction_prepare_commit(&db, plan.clone())
    });
    plan.operations.clear();
    plan.entity_bindings =
        serde_json::from_value(json!([{"narrativeEntityId":"a","codexEntryId":"b"}])).unwrap();
    reject(&db, code, || {
        nx::narrative_extraction_prepare_commit(&db, plan.clone())
    });
    plan.entity_bindings.clear();
    plan.applications.push(plan.applications[0].clone());
    reject(&db, "NEX_COMMIT_APPLICATIONS_MISMATCH", || {
        nx::narrative_extraction_prepare_commit(&db, plan)
    });
}

#[test]
fn native_foreshadow_requires_human_approval_of_current_revision() {
    for human in [None, Some(false)] {
        let (db, plan) = native_plan(set(FORESHADOW), human);
        reject(&db, "NEX_PROPOSAL_NOT_APPROVED", || {
            nx::narrative_extraction_prepare_commit(&db, plan)
        });
    }
    let (db, plan) = native_plan(set(FORESHADOW), Some(true));
    let revision = json!({"revisionId":plan.applications[0].revision_id});
    let (body, envelope) = stored(&db, &revision);
    let saved = json!({"revisionId":revision["revisionId"],
        "reconciliationEnvelopeDigest":grimodex_core::canonical_json_digest(&envelope).unwrap()});
    nx::narrative_extraction_append_revision(&db, edit(&saved, body)).unwrap();
    reject(&db, "NEX_PROPOSAL_REVISION_MISMATCH", || {
        nx::narrative_extraction_prepare_commit(&db, plan)
    });
}

#[test]
fn native_foreshadow_requires_unblocked_create_new() {
    for (binding, blocked) in [
        (json!({"kind":"create-new"}), true),
        (json!({"kind":"bind-existing","foreshadowRef":"FS1"}), false),
    ] {
        let mut input = set(FORESHADOW);
        input.proposals[0].payload_json["thread"]["binding"] = binding;
        input.proposals[0].payload_json["blocked"] = json!(blocked);
        let (db, plan) = native_plan(input, Some(true));
        reject(
            &db,
            "NEX_PROPOSAL_PAYLOAD_MISMATCH: only unblocked create-new",
            || nx::narrative_extraction_prepare_commit(&db, plan),
        );
    }
}

#[test]
fn native_foreshadow_rechecks_revision_content_on_apply() {
    let (db, plan) = native_plan(set(FORESHADOW), Some(true));
    let request = prepare_native(&db, &plan);
    sql(&db, "UPDATE narrative_proposal_revisions SET payload_json=json_set(payload_json,'$.thread.title','別')");
    reject(&db, "NEX_PROPOSAL_PAYLOAD_MISMATCH", || {
        nx::narrative_extraction_apply_commit(&db, request)
    });
}

#[test]
fn approved_unlinked_d4_candidate_prepares_and_applies_derived_foreshadow_create() {
    let db = database(FORESHADOW);
    add_beat(&db, "a");
    add_beat(&db, "b");
    let mut input = set(FORESHADOW);
    input.proposals[0].payload_json["links"] = json!([]);
    for evidence in env(&mut input)["evidenceSet"].as_array_mut().unwrap() {
        evidence["fromPos"] = json!(0);
        evidence["toPos"] = json!(13);
    }
    let saved = save(&db, legacy_apply_input(input)).unwrap();
    assert!(stored(&db, &saved).1.get(MARK).is_none());
    decide(&db, &saved, false, "approved").unwrap();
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

    let proposal_id = "prop";
    let revision_id = saved["revisionId"].as_str().unwrap().to_owned();
    let stable_id = |prefix: &str, signal: &str| {
        let digest = Sha256::digest(format!("{proposal_id}\0{signal}").as_bytes());
        format!("{prefix}-{}", hex::encode(&digest[..16]))
    };
    let payload = json!({
        "foreshadowId": stable_id("d4-foreshadow", "foreshadow-thread:1"),
        "hypothesisId":"foreshadow-thread:1", "title":TITLE, "intent":null,
        "mechanism":null, "secret":false,
        "setups":[{"setupId":stable_id("d4-setup", "s"),"sceneId":"a",
            "fromPos":1,"toPos":14,"role":"plant","kind":"designated_existing",
            "aiStrength":null,"rationale":null}],
        "payoffs":[{"payoffId":stable_id("d4-payoff", "p"),"sceneId":"b",
            "fromPos":1,"toPos":14,"role":"payoff","confirmed":false,"primary":true,
            "rationale":null}],
        "supportEdges":[], "codexEntryIds":[]
    });
    let operation = CommitOperation {
        kind: "foreshadow.aggregate.create".into(),
        payload,
        proposal_id: proposal_id.into(),
        revision_id: revision_id.clone(),
    };
    let plan = PrepareCommitPayload {
        project_id: "p".into(),
        run_id: "r".into(),
        proposal_set_id: "set".into(),
        request_id: "d4-apply-request".into(),
        plan_digest: "d4-apply-plan".into(),
        session_id: "d4-apply-session".into(),
        surface: Some("narrative-extraction".into()),
        operations: vec![operation],
        applications: vec![CommitApplicationRef {
            proposal_id: proposal_id.into(),
            revision_id,
        }],
        expected_tail_ordinal: None,
        entity_bindings: vec![],
        expected_calendar_version: None,
    };
    reject(&db, "NEX_PROPOSAL_NOT_APPROVED", || {
        nx::narrative_extraction_prepare_commit(&db, plan.clone())
    });
    decide(&db, &saved, true, "approved").unwrap();
    archive_parent_of_a(&db);
    reject(&db, "NEX_SOURCE_MISSING", || {
        nx::narrative_extraction_prepare_commit(&db, plan.clone())
    });
    sql(
        &db,
        "UPDATE tree_nodes SET archived_at=NULL WHERE id='archived-parent';",
    );
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE tree_nodes SET content=?1 WHERE id='a'",
            [UNKNOWN_NODE_CONTENT],
        )?;
        Ok(())
    })
    .unwrap();
    reject(&db, "NEX_PROPOSAL_PAYLOAD_MISMATCH", || {
        nx::narrative_extraction_prepare_commit(&db, plan.clone())
    });
    add_beat(&db, "a");
    let mut mutated_operation = plan.clone();
    mutated_operation.operations[0].payload["title"] = json!("tampered");
    reject(&db, "NEX_PROPOSAL_PAYLOAD_MISMATCH", || {
        nx::narrative_extraction_prepare_commit(&db, mutated_operation)
    });
    let prepared = nx::narrative_extraction_prepare_commit(&db, plan.clone()).unwrap();
    let applied = nx::narrative_extraction_apply_commit(
        &db,
        ApplyCommitPayload {
            project_id: "p".into(),
            prepared_commit_id: prepared["preparedCommitId"].as_str().unwrap().into(),
            request_id: plan.request_id.clone(),
            session_id: plan.session_id.clone(),
            expected_version: prepared["version"].as_i64(),
        },
    )
    .unwrap();
    assert_eq!(applied["status"], "applied");
    let counts_after_apply = counts(&db);
    let replay = nx::narrative_extraction_apply_commit(
        &db,
        ApplyCommitPayload {
            project_id: "p".into(),
            prepared_commit_id: prepared["preparedCommitId"].as_str().unwrap().into(),
            request_id: plan.request_id.clone(),
            session_id: plan.session_id.clone(),
            expected_version: prepared["version"].as_i64(),
        },
    )
    .unwrap();
    assert_eq!(replay["idempotentReplay"], true);
    assert_eq!(counts(&db), counts_after_apply);
    let (_, sealed_envelope) = stored(&db, &saved);
    let expected_token = sealed_envelope["citedSceneDigests"]["project:scene:a"]
        .as_str()
        .unwrap()
        .to_owned();
    let cycle = nx::run_incremental_freshness_cycle(&db).unwrap();
    assert!(matches!(
        cycle,
        nx::IncrementalFreshnessCycleOutcome::Processed(_)
    ));
    db.with_conn(|conn| {
        let read_set: String = conn.query_row(
            "SELECT edge.read_set_json
               FROM narrative_dependency_edges edge
               JOIN narrative_proposal_applications application
                 ON application.id = edge.consumer_key
              WHERE application.proposal_id='prop'
                AND edge.source_object_identity='project:scene:a'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(
            serde_json::from_str::<Value>(&read_set)?,
            json!([format!("v1@{NOW}")])
        );
        assert_ne!(expected_token, format!("v1@{NOW}"));
        let freshness: String = conn.query_row(
            "SELECT state.evidence_freshness FROM narrative_dependency_edge_states state
               JOIN narrative_dependency_edges edge ON edge.id=state.edge_id
              WHERE edge.consumer_kind='application' AND edge.consumer_key IN
                (SELECT id FROM narrative_proposal_applications WHERE proposal_id='prop')
                AND edge.source_object_identity='project:scene:a'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(freshness, "fresh");
        Ok(())
    })
    .unwrap();
    consume_scene_changes_after_existing(&db);
    db.with_conn(|conn| {
        let freshness: String = conn.query_row(
            "SELECT state.evidence_freshness FROM narrative_dependency_edge_states state
               JOIN narrative_dependency_edges edge ON edge.id=state.edge_id
              WHERE edge.consumer_kind='application' AND edge.consumer_key IN
                (SELECT id FROM narrative_proposal_applications WHERE proposal_id='prop')
                AND edge.source_object_identity='project:scene:a'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(freshness, "stale");
        Ok(())
    })
    .unwrap();
    db.with_conn(|conn| {
        let (roots, setups, payoffs, attribution): (i64, i64, i64, String) = conn.query_row(
            "SELECT (SELECT count(*) FROM foreshadows),
                    (SELECT count(*) FROM foreshadow_setups),
                    (SELECT count(*) FROM foreshadow_payoffs),
                    (SELECT attribution FROM foreshadow_setups LIMIT 1)",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )?;
        assert_eq!(
            (roots, setups, payoffs, attribution.as_str()),
            (1, 1, 1, "ai")
        );
        Ok(())
    })
    .unwrap();
}

#[test]
fn d4_apply_rejects_unknown_node_in_apply_with_payload_mismatch_code() {
    let db = database(FORESHADOW);
    add_beat(&db, "a");
    add_beat(&db, "b");
    let mut input = set(FORESHADOW);
    input.proposals[0].payload_json["links"] = json!([]);
    input.proposals[0].payload_json["payoffs"] = json!([]);
    input.proposals[0].payload_json["noPayoffFound"] = json!(true);
    env(&mut input)["evidenceSet"]
        .as_array_mut()
        .unwrap()
        .retain(|row| row["sourceKey"] == "project:scene:a");
    for evidence in env(&mut input)["evidenceSet"].as_array_mut().unwrap() {
        evidence["fromPos"] = json!(0);
        evidence["toPos"] = json!(13);
    }
    let saved = save(&db, legacy_apply_input(input)).unwrap();
    decide(&db, &saved, true, "approved").unwrap();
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
    let id = |prefix: &str, signal: &str| {
        let digest = Sha256::digest(format!("prop\0{signal}").as_bytes());
        format!("{prefix}-{}", hex::encode(&digest[..16]))
    };
    let revision_id = saved["revisionId"].as_str().unwrap().to_owned();
    let plan = PrepareCommitPayload {
        project_id: "p".into(),
        run_id: "r".into(),
        proposal_set_id: "set".into(),
        request_id: "d4-unknown-apply-request".into(),
        plan_digest: "d4-unknown-apply-plan".into(),
        session_id: "d4-unknown-apply-session".into(),
        surface: Some("narrative-extraction".into()),
        operations: vec![CommitOperation {
            kind: "foreshadow.aggregate.create".into(),
            payload: json!({
                "foreshadowId":id("d4-foreshadow", "foreshadow-thread:1"),
                "hypothesisId":"foreshadow-thread:1", "title":TITLE, "intent":null,
                "mechanism":null, "secret":false,
                "setups":[{"setupId":id("d4-setup", "s"),"sceneId":"a","fromPos":1,"toPos":14,
                    "role":"plant","kind":"designated_existing","aiStrength":null,"rationale":null}],
                "payoffs":[],"supportEdges":[],"codexEntryIds":[]
            }),
            proposal_id: "prop".into(),
            revision_id: revision_id.clone(),
        }],
        applications: vec![CommitApplicationRef {
            proposal_id: "prop".into(),
            revision_id,
        }],
        expected_tail_ordinal: None,
        entity_bindings: vec![],
        expected_calendar_version: None,
    };
    let prepared = nx::narrative_extraction_prepare_commit(&db, plan.clone()).unwrap();
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE tree_nodes SET content=?1 WHERE id='a'",
            [UNKNOWN_NODE_CONTENT],
        )?;
        Ok(())
    })
    .unwrap();
    reject(&db, "NEX_PROPOSAL_PAYLOAD_MISMATCH", || {
        nx::narrative_extraction_apply_commit(
            &db,
            ApplyCommitPayload {
                project_id: "p".into(),
                prepared_commit_id: prepared["preparedCommitId"].as_str().unwrap().into(),
                request_id: plan.request_id.clone(),
                session_id: plan.session_id.clone(),
                expected_version: prepared["version"].as_i64(),
            },
        )
    });
}

#[test]
fn d4_schema_mutation_is_rejected_with_save_key_code() {
    let db = database(FORESHADOW);
    let mut input = set(FORESHADOW);
    env(&mut input)["proposalSchemaId"] = json!("narrative.foreshadow.other");
    reject(&db, KEY, || save(&db, input));
}

#[test]
fn d4_apply_chooses_primary_by_run_scene_order_not_proposal_order() {
    let mut input = set(FORESHADOW);
    let earlier = input.proposals[0].payload_json["payoffs"][0].clone();
    let later = {
        let mut row = earlier.clone();
        row["payoffSignalId"] = json!("p2");
        row["documentRef"] = json!("D000003");
        row["evidenceAnchorIds"] = json!(["ev:c"]);
        row
    };
    input.proposals[0].payload_json["payoffs"] = json!([later, earlier]);
    let later_evidence = {
        let mut row = env(&mut input)["evidenceSet"][0].clone();
        row["sourceKey"] = json!("project:scene:c");
        row["evidenceRef"] = json!("ev:c");
        row["documentRef"] = json!("D000003");
        row["revisionToken"] = json!(format!("v3@{NOW}"));
        row["quote"] = json!("beat");
        row["quoteDigest"] = json!(body_digest("beat"));
        row["fromPos"] = json!(14);
        row["toPos"] = json!(18);
        row
    };
    env(&mut input)["evidenceSet"]
        .as_array_mut()
        .unwrap()
        .push(later_evidence);
    env(&mut input)["sourceBasis"].as_array_mut().unwrap().push(json!({
        "sourceKind":"scene-body","sourceKey":"project:scene:c","revisionToken":format!("v3@{NOW}")
    }));
    env(&mut input)["readSet"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "sourceKind":"scene-body","inputRef":"project:scene:c","kind":"snapshot-document",
            "revisionToken":format!("v3@{NOW}")
        }));
    digest(env(&mut input));
    let (db, plan) = d4_apply_fixture(input, "d4-primary-order", true);
    assert_eq!(plan.operations[0].payload["payoffs"][0]["primary"], false);
    assert_eq!(plan.operations[0].payload["payoffs"][1]["primary"], true);
    nx::narrative_extraction_prepare_commit(&db, plan).unwrap();
}

#[test]
fn d4_apply_rejects_missing_positions_and_unavailable_cited_scenes() {
    let (db, plan) = d4_apply_fixture(set(FORESHADOW), "d4-no-position", false);
    reject(&db, "NEX_PROPOSAL_PAYLOAD_MISMATCH", || {
        nx::narrative_extraction_prepare_commit(&db, plan)
    });

    for (case, mutation) in [
        (
            "hidden",
            "UPDATE tree_nodes SET context_mode='hidden' WHERE id='a'",
        ),
        ("deleted", "DELETE FROM tree_nodes WHERE id='a'"),
    ] {
        let (db, plan) = d4_apply_fixture(set(FORESHADOW), &format!("d4-cited-{case}"), true);
        sql(&db, mutation);
        reject(&db, "NEX_SOURCE_MISSING", || {
            nx::narrative_extraction_prepare_commit(&db, plan)
        });
    }
}

fn d4_citing_only_a() -> SaveProposalSetPayload {
    let mut input = set(FORESHADOW);
    input.proposals[0].payload_json["payoffs"] = json!([]);
    input.proposals[0].payload_json["noPayoffFound"] = json!(true);
    env(&mut input)["evidenceSet"]
        .as_array_mut()
        .unwrap()
        .retain(|row| row["sourceKey"] == "project:scene:a");
    input
}

fn prepare_d4_citing_only_a() -> (Database, ApplyCommitPayload, String) {
    let (db, plan) = d4_apply_fixture(d4_citing_only_a(), "d4-citing-only-a", true);
    let prepared = nx::narrative_extraction_prepare_commit(&db, plan.clone()).unwrap();
    let apply = ApplyCommitPayload {
        project_id: plan.project_id,
        prepared_commit_id: prepared["preparedCommitId"].as_str().unwrap().into(),
        request_id: plan.request_id,
        session_id: plan.session_id,
        expected_version: prepared["version"].as_i64(),
    };
    (db, apply, plan.applications[0].revision_id.clone())
}

fn archive_parent_of_a(db: &Database) {
    sql(
        db,
        "INSERT INTO tree_nodes(id,project_id,node_type,title,content,version,updated_at,archived_at)
         VALUES ('archived-parent','p','folder','Folder','{}',1,'2026-08-19T00:00:01.000Z','2026-08-20T00:00:00.000Z');
         UPDATE tree_nodes SET parent_id='archived-parent' WHERE id='a';",
    );
}

#[test]
fn d4_apply_rejects_archived_parent_scene() {
    let (db, apply, _) = prepare_d4_citing_only_a();
    archive_parent_of_a(&db);
    reject(&db, "NEX_SOURCE_MISSING", || {
        nx::narrative_extraction_apply_commit(&db, apply)
    });
}

#[test]
fn d4_apply_rejects_hidden_or_deleted_cited_scene() {
    for mutation in [
        "UPDATE tree_nodes SET context_mode='hidden'",
        "DELETE FROM tree_nodes",
    ] {
        let (db, apply, _) = prepare_d4_citing_only_a();
        sql(&db, &format!("{mutation} WHERE id='a'"));
        reject(&db, "NEX_SOURCE_MISSING", || {
            nx::narrative_extraction_apply_commit(&db, apply)
        });

        let (db, apply, _) = prepare_d4_citing_only_a();
        sql(&db, &format!("{mutation} WHERE id='b'"));
        let applied = nx::narrative_extraction_apply_commit(&db, apply).unwrap();
        assert_eq!(applied["status"], "applied");
    }
}

#[test]
fn d4_apply_unquoted_scene_edit_keeps_token_fresh() {
    let (db, apply, revision_id) = prepare_d4_citing_only_a();
    let applied = nx::narrative_extraction_apply_commit(&db, apply).unwrap();
    assert_eq!(applied["status"], "applied");
    assert!(matches!(
        nx::run_incremental_freshness_cycle(&db).unwrap(),
        nx::IncrementalFreshnessCycleOutcome::Processed(_)
    ));

    let assert_fresh = || {
        db.with_conn(|conn| {
            let (tokens, edge_freshness, freshness): (String, String, String) = conn.query_row(
                "SELECT edge.read_set_json, state.evidence_freshness, f.evidence_freshness
                   FROM narrative_proposal_applications a
                   JOIN narrative_proposals p ON p.id=a.proposal_id AND p.current_revision_id=a.revision_id
                   JOIN narrative_proposal_decisions d ON d.proposal_id=p.id AND d.revision_id=a.revision_id
                   JOIN narrative_dependency_edges edge ON edge.consumer_kind='application' AND edge.consumer_key=a.id
                   JOIN narrative_dependency_edge_states state ON state.edge_id=edge.id
                   JOIN narrative_consumer_freshness f ON f.consumer_kind='application' AND f.consumer_key=a.id
                  WHERE p.id='prop' AND p.status='approved' AND a.revision_id=?1
                    AND d.decision='approved' AND d.actor_kind='human'
                    AND edge.source_object_identity='project:scene:a'",
                [&revision_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?;
            assert_eq!(edge_freshness, "fresh");
            assert_eq!(
                serde_json::from_str::<Value>(&tokens)?,
                json!([format!("v1@{NOW}")])
            );
            assert_eq!(freshness, "fresh");
            Ok(())
        })
        .unwrap();
    };
    assert_fresh();
    consume_single_scene_change(&db, "b");
    assert_fresh();
}

#[test]
fn d4_apply_schema_mutation_is_rejected_before_prepare() {
    let (db, plan) = d4_apply_fixture(set(FORESHADOW), "d4-schema-apply", true);
    let revision_id = plan.applications[0].revision_id.clone();
    db.with_conn(|conn| {
        conn.execute_batch("DROP TRIGGER narrative_revision_envelope_immutable_update;")?;
        let envelope_json: String = conn.query_row(
            "SELECT reconciliation_envelope_json FROM narrative_proposal_revisions WHERE id=?1",
            [&revision_id],
            |row| row.get(0),
        )?;
        let mut envelope: Value = serde_json::from_str(&envelope_json)?;
        envelope["proposalSchemaId"] = json!("narrative.foreshadow.other");
        let envelope_json = serde_json::to_string(&envelope)?;
        let envelope_digest = format!("sha256:{}", nx::digest_plan(&envelope));
        conn.execute(
            "UPDATE narrative_proposal_revisions
                SET reconciliation_envelope_json=?2,reconciliation_envelope_digest=?3 WHERE id=?1",
            rusqlite::params![revision_id, envelope_json, envelope_digest],
        )?;
        Ok(())
    })
    .unwrap();
    reject(&db, "NEX_PROPOSAL_KIND_MISMATCH", || {
        nx::narrative_extraction_prepare_commit(&db, plan)
    });
}

#[test]
fn d4_apply_rolls_back_all_aggregate_rows_after_mid_write_failure() {
    let (db, plan) = d4_apply_fixture(set(FORESHADOW), "d4-rollback", true);
    let prepared = nx::narrative_extraction_prepare_commit(&db, plan.clone()).unwrap();
    sql(
        &db,
        "CREATE TRIGGER fail_d4_payoff BEFORE INSERT ON foreshadow_payoffs
         BEGIN SELECT RAISE(ABORT, 'injected D4 payoff failure'); END;",
    );
    let error = nx::narrative_extraction_apply_commit(
        &db,
        ApplyCommitPayload {
            project_id: "p".into(),
            prepared_commit_id: prepared["preparedCommitId"].as_str().unwrap().into(),
            request_id: plan.request_id,
            session_id: plan.session_id,
            expected_version: prepared["version"].as_i64(),
        },
    )
    .unwrap_err();
    assert!(format!("{error:#}").contains("injected D4 payoff failure"));
    db.with_conn(|conn| {
        for table in ["foreshadows", "foreshadow_setups", "foreshadow_payoffs"] {
            let count: i64 =
                conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                    row.get(0)
                })?;
            assert_eq!(count, 0, "{table} leaked from failed apply");
        }
        Ok(())
    })
    .unwrap();
}

#[test]
fn d4_apply_allows_hidden_or_deleted_unquoted_scenes() {
    for (case, mutation) in [
        (
            "hidden",
            "UPDATE tree_nodes SET context_mode='hidden' WHERE id='b'",
        ),
        ("deleted", "DELETE FROM tree_nodes WHERE id='b'"),
    ] {
        let db = database(FORESHADOW);
        add_beat(&db, "a");
        let mut input = set(FORESHADOW);
        input.proposals[0].payload_json["payoffs"] = json!([]);
        input.proposals[0].payload_json["links"] = json!([]);
        input.proposals[0].payload_json["noPayoffFound"] = json!(true);
        env(&mut input)["evidenceSet"]
            .as_array_mut()
            .unwrap()
            .retain(|row| row["sourceKey"] == "project:scene:a");
        env(&mut input)["evidenceSet"][0]["fromPos"] = json!(0);
        env(&mut input)["evidenceSet"][0]["toPos"] = json!(13);
        let saved = save(&db, legacy_apply_input(input)).unwrap();
        decide(&db, &saved, true, "approved").unwrap();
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
        sql(&db, mutation);
        let revision_id = saved["revisionId"].as_str().unwrap().to_owned();
        let stable_id = |prefix: &str, signal: &str| {
            let digest = Sha256::digest(format!("prop\0{signal}").as_bytes());
            format!("{prefix}-{}", hex::encode(&digest[..16]))
        };
        let plan = PrepareCommitPayload {
            project_id: "p".into(),
            run_id: "r".into(),
            proposal_set_id: "set".into(),
            request_id: format!("d4-unquoted-{case}-request"),
            plan_digest: format!("d4-unquoted-{case}-plan"),
            session_id: format!("d4-unquoted-{case}-session"),
            surface: Some("narrative-extraction".into()),
            operations: vec![CommitOperation {
                kind: "foreshadow.aggregate.create".into(),
                payload: json!({
                    "foreshadowId":stable_id("d4-foreshadow", "foreshadow-thread:1"),
                    "hypothesisId":"foreshadow-thread:1", "title":TITLE, "intent":null,
                    "mechanism":null, "secret":false,
                    "setups":[{"setupId":stable_id("d4-setup", "s"),"sceneId":"a","fromPos":1,"toPos":14,
                        "role":"plant","kind":"designated_existing","aiStrength":null,"rationale":null}],
                    "payoffs":[],"supportEdges":[],"codexEntryIds":[]
                }),
                proposal_id: "prop".into(),
                revision_id: revision_id.clone(),
            }],
            applications: vec![CommitApplicationRef {
                proposal_id: "prop".into(),
                revision_id,
            }],
            expected_tail_ordinal: None,
            entity_bindings: vec![],
            expected_calendar_version: None,
        };
        let prepared = nx::narrative_extraction_prepare_commit(&db, plan.clone()).unwrap();
        let applied = nx::narrative_extraction_apply_commit(
            &db,
            ApplyCommitPayload {
                project_id: "p".into(),
                prepared_commit_id: prepared["preparedCommitId"].as_str().unwrap().into(),
                request_id: plan.request_id,
                session_id: plan.session_id,
                expected_version: prepared["version"].as_i64(),
            },
        )
        .unwrap();
        assert_eq!(applied["status"], "applied");
    }
}

#[test]
fn d4_apply_rejects_cross_proposal_overlap() {
    let mut input = d4_citing_only_a();
    let mut second = input.proposals[0].clone();
    second.proposal_id = Some("prop-2".into());
    second.proposal_key = "key-2".into();
    second.payload_json["thread"]["threadHypothesisId"] = json!("foreshadow-thread:2");
    second.payload_json["setups"][0]["threadHypothesisId"] = json!("foreshadow-thread:2");
    input.proposals.push(second);
    let (db, plan) = d4_apply_fixture(input, "d4-cross-overlap", true);
    reject(&db, "NEX_FORESHADOW_SETUP_OVERLAP", || {
        nx::narrative_extraction_prepare_commit(&db, plan)
    });
}

#[test]
fn d4_patch_operation_on_a_d4_proposal_is_refused_by_the_kind_check() {
    // A D4 proposal accepts only the aggregate create operation. A patch on the same
    // proposal is refused by the kind check before any write (existing behaviour).
    let (db, plan) = d4_apply_fixture(set(FORESHADOW), "d4-patch-refusal", true);
    let mut patch_plan = plan.clone();
    patch_plan.operations[0].kind = "foreshadow.aggregate.patch".into();
    let create_payload = patch_plan.operations[0].payload.clone();
    let foreshadow_id = create_payload["foreshadowId"].as_str().unwrap().to_string();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO foreshadows
               (id, project_id, title, intent, notes, payoff_scene_id, payoff_from_pos,
                payoff_to_pos, payoff_confirmed, abandoned, secret, load_bearing, mechanism,
                version, codex_link_dirty_at, created_at, updated_at)
             VALUES (?1, 'p', 'Existing', 'intent', 'notes', NULL, NULL, NULL,
                     0, 0, 0, 'critical', 'misdirection', 0, 77, 1, 1)",
            [foreshadow_id.as_str()],
        )?;
        Ok(())
    })
    .unwrap();
    patch_plan.operations[0].payload = json!({
        "foreshadowId": foreshadow_id,
        "hypothesisId": create_payload["hypothesisId"],
        "baseVersion": 0,
    });
    reject(&db, "NEX_PROPOSAL_KIND_MISMATCH", || {
        nx::narrative_extraction_prepare_commit(&db, patch_plan.clone())
    });
}

#[test]
fn d4_apply_rejects_same_proposal_and_author_overlaps_before_writing() {
    let db = database(FORESHADOW);
    add_beat(&db, "a");
    let mut input = set(FORESHADOW);
    let mut candidate = foreshadow();
    let mut duplicate = candidate["setups"][0].clone();
    duplicate["setupSignalId"] = json!("s2");
    candidate["setups"] = json!([candidate["setups"][0].clone(), duplicate]);
    candidate["payoffs"] = json!([]);
    candidate["links"] = json!([]);
    candidate["noPayoffFound"] = json!(true);
    input.proposals[0].payload_json = candidate;
    env(&mut input)["evidenceSet"]
        .as_array_mut()
        .unwrap()
        .retain(|row| row["sourceKey"] == "project:scene:a");
    env(&mut input)["evidenceSet"][0]["fromPos"] = json!(0);
    env(&mut input)["evidenceSet"][0]["toPos"] = json!(13);
    let saved = save(&db, legacy_apply_input(input)).unwrap();
    decide(&db, &saved, true, "approved").unwrap();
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
    let id = |prefix: &str, signal: &str| {
        let digest = Sha256::digest(format!("prop\0{signal}").as_bytes());
        format!("{prefix}-{}", hex::encode(&digest[..16]))
    };
    let revision_id = saved["revisionId"].as_str().unwrap().to_owned();
    let plan = PrepareCommitPayload {
        project_id: "p".into(),
        run_id: "r".into(),
        proposal_set_id: "set".into(),
        request_id: "d4-overlap-request".into(),
        plan_digest: "d4-overlap-plan".into(),
        session_id: "d4-overlap-session".into(),
        surface: Some("narrative-extraction".into()),
        operations: vec![CommitOperation {
            kind: "foreshadow.aggregate.create".into(),
            payload: json!({
                "foreshadowId":id("d4-foreshadow", "foreshadow-thread:1"),
                "hypothesisId":"foreshadow-thread:1", "title":TITLE, "intent":null,
                "mechanism":null, "secret":false,
                "setups":[
                    {"setupId":id("d4-setup", "s"),"sceneId":"a","fromPos":1,"toPos":14,
                     "role":"plant","kind":"designated_existing","aiStrength":null,"rationale":null},
                    {"setupId":id("d4-setup", "s2"),"sceneId":"a","fromPos":1,"toPos":14,
                     "role":"plant","kind":"designated_existing","aiStrength":null,"rationale":null}
                ],
                "payoffs":[], "supportEdges":[], "codexEntryIds":[]
            }),
            proposal_id: "prop".into(),
            revision_id: revision_id.clone(),
        }],
        applications: vec![CommitApplicationRef {
            proposal_id: "prop".into(),
            revision_id,
        }],
        expected_tail_ordinal: None,
        entity_bindings: vec![],
        expected_calendar_version: None,
    };
    sql(
        &db,
        "UPDATE narrative_extraction_runs SET surface_path_id='other' WHERE id='r'",
    );
    reject(&db, "NEX_PROPOSAL_KIND_MISMATCH", || {
        nx::narrative_extraction_prepare_commit(&db, plan.clone())
    });
    sql(
        &db,
        "UPDATE narrative_extraction_runs SET surface_path_id='d4.review' WHERE id='r'",
    );
    sql(
        &db,
        "UPDATE narrative_proposals SET kind='plot.thread.review' WHERE id='prop'",
    );
    reject(&db, "NEX_PROPOSAL_KIND_MISMATCH", || {
        nx::narrative_extraction_prepare_commit(&db, plan.clone())
    });
    sql(
        &db,
        "UPDATE narrative_proposals SET kind='foreshadow.thread.review' WHERE id='prop'",
    );
    reject(&db, "NEX_FORESHADOW_SETUP_OVERLAP", || {
        nx::narrative_extraction_prepare_commit(&db, plan.clone())
    });
    sql(
        &db,
        "INSERT INTO foreshadows
           (id, project_id, title, intent, notes, payoff_scene_id, payoff_from_pos,
            payoff_to_pos, payoff_confirmed, abandoned, secret, load_bearing, mechanism,
            version, codex_link_dirty_at, created_at, updated_at)
         VALUES ('author-f', 'p', 'Existing', 'intent', 'notes', NULL, NULL, NULL,
                 0, 0, 0, 'critical', 'misdirection', 0, 77, 1, 1);
         INSERT INTO foreshadow_setups
           (id, foreshadow_id, scene_id, from_pos, to_pos, kind, role, strength,
            ai_strength, ai_reasoning, attribution, ai_rationale, last_evaluated_at,
            is_orphan, evidence_anchor_id, semantic_key, created_at, updated_at)
         VALUES ('author-setup', 'author-f', 'a', 2, 5, 'designated_existing',
                 'primary', 'strong', NULL, NULL, 'human', NULL, NULL, 0,
                 'author-evidence', 'author-key', 1, 1);",
    );
    let mut author_overlap_plan = plan.clone();
    author_overlap_plan.operations[0].payload["setups"] =
        json!([author_overlap_plan.operations[0].payload["setups"][0].clone()]);
    reject(&db, "NEX_FORESHADOW_SETUP_OVERLAP", || {
        nx::narrative_extraction_prepare_commit(&db, author_overlap_plan)
    });
    db.with_conn(|conn| {
        let count: i64 =
            conn.query_row("SELECT count(*) FROM foreshadows", [], |row| row.get(0))?;
        assert_eq!(count, 1);
        Ok(())
    })
    .unwrap();
}

#[test]
fn d4_apply_rejects_overlap_with_an_existing_author_setup() {
    let (db, plan) = d4_apply_fixture(set(FORESHADOW), "d4-author-overlap", true);
    sql(
        &db,
        "INSERT INTO foreshadows
           (id, project_id, title, intent, notes, payoff_scene_id, payoff_from_pos,
            payoff_to_pos, payoff_confirmed, abandoned, secret, load_bearing, mechanism,
            version, codex_link_dirty_at, created_at, updated_at)
         VALUES ('author-f', 'p', 'Existing', 'intent', 'notes', NULL, NULL, NULL,
                 0, 0, 0, 'critical', 'misdirection', 0, 77, 1, 1);
         INSERT INTO foreshadow_setups
           (id, foreshadow_id, scene_id, from_pos, to_pos, kind, role, strength,
            ai_strength, ai_reasoning, attribution, ai_rationale, last_evaluated_at,
            is_orphan, evidence_anchor_id, semantic_key, created_at, updated_at)
         VALUES ('author-setup', 'author-f', 'a', 2, 5, 'designated_existing',
                 'primary', 'strong', NULL, NULL, 'human', NULL, NULL, 0,
                 'author-evidence', 'author-key', 1, 1);",
    );
    reject(&db, "NEX_FORESHADOW_SETUP_OVERLAP", || {
        nx::narrative_extraction_prepare_commit(&db, plan)
    });
}

#[test]
fn d4_apply_ignores_unquoted_scene_body_edits_but_keeps_cited_scene_fresh() {
    let db = database(FORESHADOW);
    add_beat(&db, "a");
    let mut input = set(FORESHADOW);
    input.proposals[0].payload_json["payoffs"] = json!([]);
    input.proposals[0].payload_json["links"] = json!([]);
    input.proposals[0].payload_json["noPayoffFound"] = json!(true);
    env(&mut input)["evidenceSet"]
        .as_array_mut()
        .unwrap()
        .retain(|row| row["sourceKey"] == "project:scene:a");
    env(&mut input)["evidenceSet"][0]["fromPos"] = json!(0);
    env(&mut input)["evidenceSet"][0]["toPos"] = json!(13);
    let saved = save(&db, legacy_apply_input(input)).unwrap();
    sql(&db, CHANGE_BODY_B);
    decide(&db, &saved, true, "approved").unwrap();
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
    let proposal_id = "prop";
    let revision_id = saved["revisionId"].as_str().unwrap().to_owned();
    let digest_id = |prefix: &str, signal: &str| {
        let digest = Sha256::digest(format!("{proposal_id}\0{signal}").as_bytes());
        format!("{prefix}-{}", hex::encode(&digest[..16]))
    };
    let operation = CommitOperation {
        kind: "foreshadow.aggregate.create".into(),
        payload: json!({"foreshadowId":digest_id("d4-foreshadow", "foreshadow-thread:1"),
            "hypothesisId":"foreshadow-thread:1","title":TITLE,"intent":null,"mechanism":null,"secret":false,
            "setups":[{"setupId":digest_id("d4-setup", "s"),"sceneId":"a","fromPos":1,"toPos":14,
                "role":"plant","kind":"designated_existing","aiStrength":null,"rationale":null}],
            "payoffs":[],"supportEdges":[],"codexEntryIds":[]}),
        proposal_id: proposal_id.into(),
        revision_id: revision_id.clone(),
    };
    let plan = PrepareCommitPayload {
        project_id: "p".into(),
        run_id: "r".into(),
        proposal_set_id: "set".into(),
        request_id: "d4-r2-request".into(),
        plan_digest: "d4-r2-plan".into(),
        session_id: "d4-r2-session".into(),
        surface: Some("narrative-extraction".into()),
        operations: vec![operation],
        applications: vec![CommitApplicationRef {
            proposal_id: proposal_id.into(),
            revision_id,
        }],
        expected_tail_ordinal: None,
        entity_bindings: vec![],
        expected_calendar_version: None,
    };
    let prepared = nx::narrative_extraction_prepare_commit(&db, plan.clone()).unwrap();
    nx::narrative_extraction_apply_commit(
        &db,
        ApplyCommitPayload {
            project_id: "p".into(),
            prepared_commit_id: prepared["preparedCommitId"].as_str().unwrap().into(),
            request_id: plan.request_id,
            session_id: plan.session_id,
            expected_version: prepared["version"].as_i64(),
        },
    )
    .unwrap();
    consume_single_scene_change(&db, "b");
    db.with_conn(|conn| {
        let freshness: String = conn.query_row(
            "SELECT evidence_freshness FROM narrative_consumer_freshness
              WHERE consumer_kind='application' AND consumer_key IN
                (SELECT id FROM narrative_proposal_applications WHERE proposal_id='prop')",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(freshness, "fresh");
        Ok(())
    })
    .unwrap();

    let db = database(FORESHADOW);
    add_beat(&db, "a");
    let mut input = set(FORESHADOW);
    input.proposals[0].payload_json["payoffs"] = json!([]);
    input.proposals[0].payload_json["links"] = json!([]);
    input.proposals[0].payload_json["noPayoffFound"] = json!(true);
    env(&mut input)["evidenceSet"]
        .as_array_mut()
        .unwrap()
        .retain(|row| row["sourceKey"] == "project:scene:a");
    env(&mut input)["evidenceSet"][0]["fromPos"] = json!(0);
    env(&mut input)["evidenceSet"][0]["toPos"] = json!(13);
    let saved = save(&db, legacy_apply_input(input)).unwrap();
    decide(&db, &saved, true, "approved").unwrap();
    let proposal_id = "prop";
    let revision_id = saved["revisionId"].as_str().unwrap().to_owned();
    let digest_id = |prefix: &str, signal: &str| {
        let digest = Sha256::digest(format!("{proposal_id}\0{signal}").as_bytes());
        format!("{prefix}-{}", hex::encode(&digest[..16]))
    };
    let plan = PrepareCommitPayload {
        project_id: "p".into(),
        run_id: "r".into(),
        proposal_set_id: "set".into(),
        request_id: "d4-cited-request".into(),
        plan_digest: "d4-cited-plan".into(),
        session_id: "d4-cited-session".into(),
        surface: Some("narrative-extraction".into()),
        operations: vec![CommitOperation {
            kind: "foreshadow.aggregate.create".into(),
            payload: json!({"foreshadowId":digest_id("d4-foreshadow", "foreshadow-thread:1"),
                "hypothesisId":"foreshadow-thread:1","title":TITLE,"intent":null,"mechanism":null,"secret":false,
                "setups":[{"setupId":digest_id("d4-setup", "s"),"sceneId":"a","fromPos":1,"toPos":14,
                    "role":"plant","kind":"designated_existing","aiStrength":null,"rationale":null}],
                "payoffs":[],"supportEdges":[],"codexEntryIds":[]}),
            proposal_id: proposal_id.into(),
            revision_id: revision_id.clone(),
        }],
        applications: vec![CommitApplicationRef {
            proposal_id: proposal_id.into(),
            revision_id,
        }],
        expected_tail_ordinal: None,
        entity_bindings: vec![],
        expected_calendar_version: None,
    };
    sql(&db, CHANGE_BODY);
    reject(&db, "NEX_SOURCE_BASIS_STALE", || {
        nx::narrative_extraction_prepare_commit(&db, plan.clone())
    });
}

#[test]
fn unrelated_v1_remains_strict_for_unquoted_changes() {
    let db = fixture("plot.extract", PLOT, "extract_window", json!({}));
    sql(&db, CHANGE_B);
    reject(&db, STALE, || save(&db, legacy()));
    sql(&db, "UPDATE tree_nodes SET version=2 WHERE id='b'");
    let saved = save(&db, legacy()).unwrap();
    assert_eq!(&counts(&db)[6..], &[0, 0]);
    let mut promote = edit(&saved, plot());
    promote.inherit_reconciliation_envelope = None;
    promote.reconciliation_envelope = Some(env(&mut set(PLOT)).clone());
    reject(&db, KEY, || {
        nx::narrative_extraction_append_revision(&db, promote)
    });
    sql(&db, CHANGE_A);
    decide(&db, &saved, true, "approved").unwrap();
}
