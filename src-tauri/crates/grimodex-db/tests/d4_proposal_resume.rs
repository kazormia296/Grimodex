#[path = "../test-support/adapter.rs"]
mod test_support;

use grimodex_db::narrative_extraction::{
    self as nx, AppendRevisionPayload, RunRefPayload, SaveProposalSetPayload,
};
use grimodex_db::Database;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::Path;

const NOW: &str = "2026-08-19T00:00:01.000Z";
const TITLE: &str = "private title";
const QUOTE: &str = "private quote";
const INCONSISTENT: &str = "NEX_D4_RESUME_REVISION_INCONSISTENT";
const UNREADABLE_REVISION: &str = "NEX_D4_UNREADABLE_REVISION";
const ENVELOPE_MISSING: &str = "NEX_D4_UNREADABLE_ENVELOPE_MISSING";
const ENVELOPE_BROKEN: &str = "NEX_D4_UNREADABLE_ENVELOPE_BROKEN";
const UNREADABLE_PAYLOAD: &str = "NEX_D4_UNREADABLE_PAYLOAD";
const PAYLOAD_INVALID: &str = "NEX_D4_SAVE_PAYLOAD_INVALID";

fn fixture(surface: &str) -> Database {
    let db = test_support::current_schema_memory().unwrap();
    db.with_conn(|conn| {
        conn.execute_batch(&format!(
            "INSERT INTO projects(id,title) VALUES ('p','P');
             INSERT INTO tree_nodes(id,project_id,node_type,title,content,version,updated_at) VALUES
               ('a','p','scene','A','{{}}',1,'{NOW}'), ('b','p','scene','B','{{}}',2,'{NOW}');
             INSERT INTO narrative_semantic_epochs(id,project_id,epoch_number,reason,created_at)
               VALUES ('epoch','p',0,'initial','{NOW}');"
        ))?;
        Ok(())
    }).unwrap();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO schema_data_migrations(migration_id,contract_version,applied_at) VALUES (?1,?2,?3)",
            rusqlite::params![nx::C2_ZC_CUTOVER_MIGRATION_ID, nx::C2_ZC_CUTOVER_CONTRACT_VERSION, NOW],
        )?;
        Ok(())
    }).unwrap();
    nx::narrative_extraction_create_run(
        &db,
        serde_json::from_value(json!({
            "projectId":"p", "runId":"r", "surfacePathId":surface,
            "scopeJson":{"sceneIds":["a","b"]}, "specJson":{"domain":"plot-thread"},
            "specDigest":"spec", "snapshotDigest":"snapshot-v1",
            "tasks":[{"taskId":"task-r","taskKind":"d4.review.plot-thread"}]
        })).unwrap(),
    ).unwrap();
    db
}

fn body() -> Value {
    json!({"thread":{"threadHypothesisId":"plot-thread:1","binding":{"kind":"create-new"},
        "name":TITLE,"description":{"kind":"leave"},"prominence":null,
        "core":{"kind":"composite","components":[],"unifyingConcern":"test"}},
        "markers":[{"threadHypothesisId":"plot-thread:1","documentRef":"D000001","phaseType":"turn",
        "note":null,"developmentInferenceIds":["infer-z","infer-a"],"evidenceAnchorIds":["ev:a"],
        "existing":{"status":"absent"}}],"blocked":false})
}

fn input() -> SaveProposalSetPayload {
    let token = format!("v1@{NOW}");
    let mut envelope = json!({"schemaVersion":1,"runId":"r","taskId":"task-r","reconcilerId":"grimodex.extraction",
        "reconcilerVersion":"1","proposalSchemaId":"narrative.plot-thread.review","proposalSchemaVersion":"1",
        "sourceBasis":[{"sourceKind":"scene-body","sourceKey":"project:scene:a","revisionToken":token}],
        "readSet":[{"sourceKind":"scene-body","inputRef":"project:scene:a","kind":"snapshot-document","revisionToken":token}],
        "evidenceSet":[{"sourceKey":"project:scene:a","revisionToken":token,"documentRef":"D000001",
          "evidenceRef":"ev:a","quote":QUOTE,"quoteDigest":format!("sha256:{}", hex::encode(Sha256::digest(QUOTE)))}],
        "changeKind":"add"});
    envelope["readSetDigest"] = json!(format!("sha256:{}", nx::digest_plan(&envelope["readSet"])));
    let mut data: SaveProposalSetPayload = serde_json::from_value(json!({"runId":"r","projectId":"p","proposalSetId":"set",
        "setKind":"d4.plot-thread.review@1","proposals":[{"proposalId":"prop","proposalKey":"key",
        "kind":"plot.thread.review","payloadJson":body(),"reconciliationEnvelope":envelope}]})).unwrap();
    let mut second = data.proposals[0].clone();
    second.proposal_id = Some("prop2".into());
    second.proposal_key = "key2".into();
    data.proposals.push(second);
    data
}

fn save(db: &Database) -> Value {
    nx::narrative_extraction_save_proposal_set(db, input()).unwrap()["proposals"][0].clone()
}

fn revise(db: &Database, saved: &Value) -> Value {
    let payload: AppendRevisionPayload = serde_json::from_value(json!({"projectId":"p","runId":"r","proposalId":"prop",
        "payloadJson":body(),"expectedCurrentRevisionId":saved["revisionId"],
        "inheritReconciliationEnvelope":{"parentRevisionId":saved["revisionId"],
            "expectedEnvelopeDigest":saved["reconciliationEnvelopeDigest"]}})).unwrap();
    nx::narrative_extraction_append_revision(db, payload).unwrap()
}

fn bundle(db: &Database) -> anyhow::Result<Value> {
    nx::narrative_extraction_get_run_review_bundle(db, RunRefPayload {
        run_id: "r".into(), project_id: "p".into(), chronicle_blocked_discard: None,
    })
}

fn corrupt(db: &Database, sql: &str) {
    db.with_conn(|conn| { conn.execute_batch(sql)?; Ok(()) }).unwrap();
}

fn snapshot(db: &Database) -> Vec<String> {
    db.with_conn(|conn| {
        [
            "SELECT group_concat(id || ':' || set_kind || ':' || status || ':' || coalesce(summary_json,'') || ':' || version, '|') FROM narrative_proposal_sets",
            "SELECT group_concat(id || ':' || payload_json || ':' || coalesce(current_revision_id,''), '|') FROM narrative_proposals",
            "SELECT group_concat(id || ':' || payload_json || ':' || origin_kind, '|') FROM narrative_proposal_revisions",
        ].iter().map(|sql| Ok(conn.query_row(sql, [], |row| row.get(0))?)).collect::<anyhow::Result<_>>()
    }).unwrap()
}

#[test]
fn legacy_resume_keeps_denormalized_payload_and_left_join_behavior() {
    let db = fixture("plot.extract");
    let mut legacy = input();
    legacy.set_kind = "plot.extract.review@1".into();
    legacy.proposals[0].kind = "plot.thread.create".into();
    legacy.proposals.truncate(1);
    legacy.proposals[0].reconciliation_envelope = None;
    nx::narrative_extraction_save_proposal_set(&db, legacy).unwrap();
    corrupt(&db, "UPDATE narrative_proposals SET payload_json=json_quote('legacy payload'), current_revision_id='missing' WHERE id='prop'");
    assert_eq!(bundle(&db).unwrap()["proposals"][0]["payloadJson"], "legacy payload");
}

#[test]
fn d4_resume_reads_current_revision_and_fails_closed_on_inconsistent_pointers() {
    let db = fixture("d4.review");
    let saved = save(&db);
    let revised = revise(&db, &saved);
    let current = revised["revisionId"].as_str().unwrap();
    let before = snapshot(&db);
    let result = bundle(&db).unwrap();
    assert_eq!(result["proposals"][0]["payloadJson"], body());
    assert_eq!(result["proposals"][0]["currentRevisionId"], current);
    let mut keys = result["proposals"][0].as_object().unwrap().keys().cloned().collect::<Vec<_>>();
    keys.sort_unstable();
    assert_eq!(keys, {
        let mut expected = vec!["application", "createdAt", "currentRevisionId", "kind", "latestDecision", "originKind", "payloadJson", "proposalId", "proposalKey", "proposalSetId", "reconciliationEnvelopeDigest", "reconciliationEnvelopeSchemaVersion", "status", "updatedAt"];
        expected.sort_unstable();
        expected.into_iter().map(str::to_owned).collect::<Vec<_>>()
    });
    let after = snapshot(&db);
    assert_eq!(before, after);
    assert!(nx::narrative_extraction_get_run_review_bundle(&db, RunRefPayload {
        run_id: "r".into(), project_id: "wrong".into(), chronicle_blocked_discard: None,
    }).is_err());

    for update in [
        "UPDATE narrative_proposals SET payload_json='\"stale payload\"' WHERE id='prop'",
        "UPDATE narrative_proposals SET current_revision_id='missing-revision' WHERE id='prop'",
        "UPDATE narrative_proposals SET current_revision_id=(SELECT current_revision_id FROM narrative_proposals WHERE id='prop2') WHERE id='prop'",
        "UPDATE narrative_proposals SET current_revision_id=NULL WHERE id='prop'",
    ] {
        let db = fixture("d4.review");
        let saved = save(&db);
        let _revised = revise(&db, &saved);
        corrupt(&db, update);
        if update.contains("stale payload") {
            assert_ne!(bundle(&db).unwrap()["proposals"][0]["payloadJson"], "stale payload");
        } else {
            let result = bundle(&db).unwrap();
            assert_eq!(listed_ids(&result), ["prop2"], "{update}");
            assert_eq!(result["unreadable"], unreadable_prop(UNREADABLE_REVISION), "{update}");
            let text = result["unreadable"].to_string();
            assert!(!text.contains(TITLE) && !text.contains(QUOTE), "{text}");
        }
    }
}

/// 版の行の封筒は trigger で固定されているので、壊れた行は試験の中だけ trigger を外して作る。
fn break_current_revision(db: &Database, assignment: &str) {
    corrupt(db, &format!(
        "DROP TRIGGER IF EXISTS narrative_revision_envelope_immutable_update;
         UPDATE narrative_proposal_revisions SET {assignment}
          WHERE id = (SELECT current_revision_id FROM narrative_proposals WHERE id = 'prop');"
    ));
}

fn listed_ids(result: &Value) -> Vec<String> {
    result["proposals"].as_array().unwrap().iter()
        .map(|p| p["proposalId"].as_str().unwrap().to_owned()).collect()
}

fn unreadable_prop(code: &str) -> Value {
    json!([{"proposalId": "prop", "code": code}])
}

fn count(db: &Database, table: &str) -> i64 {
    db.with_conn(|conn| {
        Ok(conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0))?)
    }).unwrap()
}

fn record_counts(db: &Database) -> [i64; 3] {
    ["change_events", "narrative_change_transactions", "narrative_change_events"]
        .map(|table| count(db, table))
}

fn rows_of(db: &Database) -> [i64; 4] {
    [
        "narrative_proposals",
        "narrative_proposal_revisions",
        "narrative_proposal_decisions",
        "narrative_revision_source_basis",
    ]
    .map(|table| count(db, table))
}

fn discard(db: &Database, proposal_id: &str) -> anyhow::Result<Value> {
    nx::narrative_extraction_discard_unreadable_d4_proposal(db, "p".into(), proposal_id.into())
}

fn refused(db: &Database, proposal_id: &str, code: &str) {
    let (rows, records, content) = (rows_of(db), record_counts(db), snapshot(db));
    let error = format!("{:#}", discard(db, proposal_id).unwrap_err());
    assert!(error.contains(code), "{proposal_id}: {error}");
    assert!(!error.contains(TITLE) && !error.contains(QUOTE), "{error}");
    assert_eq!(rows_of(db), rows, "{proposal_id}");
    assert_eq!(record_counts(db), records, "{proposal_id}");
    assert_eq!(snapshot(db), content, "{proposal_id}");
}

fn decide(db: &Database, proposal_id: &str, revision_id: &str, decision: &str) -> anyhow::Result<Value> {
    nx::narrative_extraction_append_decision(db, serde_json::from_value(json!({
        "runId":"r", "projectId":"p", "proposalId":proposal_id,
        "revisionId":revision_id, "decision":decision,
    }))?)
}

#[test]
fn d4_resume_returns_healthy_proposals_and_lists_unreadable_ones() {
    let db = fixture("d4.review");
    save(&db);
    let healthy = bundle(&db).unwrap();
    assert_eq!(listed_ids(&healthy), ["prop", "prop2"]);
    assert_eq!(healthy["unreadable"], json!([]));

    break_current_revision(&db, "reconciliation_envelope_json = '{broken'");
    let result = bundle(&db).unwrap();
    assert_eq!(listed_ids(&result), ["prop2"]);
    assert_eq!(result["proposals"][0], healthy["proposals"][1]);
    assert_eq!(result["unreadable"], unreadable_prop(ENVELOPE_BROKEN));
}

#[test]
fn d4_resume_fails_as_a_whole_when_the_counts_do_not_add_up() {
    let db = fixture("d4.review");
    save(&db);
    // id が NULL の行は束の件数に入るが、健全にも読めない側にも id で並べられない。
    corrupt(&db, "INSERT INTO narrative_proposals
        (id,proposal_set_id,proposal_key,kind,payload_json,created_at,updated_at)
        VALUES (NULL,'set','key3','plot.thread.review','{}','now','now')");
    let error = format!("{:#}", bundle(&db).unwrap_err());
    assert!(error.contains(INCONSISTENT), "{error}");
}

#[test]
fn d4_resume_lists_broken_or_null_records_as_unreadable() {
    for (assignment, code) in [
        ("reconciliation_envelope_json = NULL", ENVELOPE_MISSING),
        ("reconciliation_envelope_json = 'null'", ENVELOPE_MISSING),
        ("reconciliation_envelope_json = '{broken'", ENVELOPE_BROKEN),
        ("reconciliation_envelope_json = '[]'", ENVELOPE_BROKEN),
        ("reconciliation_envelope_json = CAST(x'ff' AS TEXT)", ENVELOPE_BROKEN),
        (r#"reconciliation_envelope_json = '{"a":"\ud800"}'"#, ENVELOPE_BROKEN),
    ] {
        let db = fixture("d4.review");
        save(&db);
        break_current_revision(&db, assignment);
        let result = bundle(&db).unwrap_or_else(|error| panic!("{assignment}: {error:#}"));
        assert_eq!(listed_ids(&result), ["prop2"], "{assignment}");
        assert_eq!(result["unreadable"], unreadable_prop(code), "{assignment}");
    }
}

#[test]
fn d4_discard_removes_an_unreadable_proposal_by_id() {
    let db = fixture("d4.review");
    let saved = save(&db);
    let first_revision = saved["revisionId"].as_str().unwrap().to_owned();
    decide(&db, "prop", &first_revision, "deferred").unwrap();
    revise(&db, &saved);
    let healthy = bundle(&db).unwrap()["proposals"][1].clone();
    break_current_revision(&db, "reconciliation_envelope_json = NULL");

    let result = discard(&db, "prop").unwrap();
    assert_eq!(result, json!({"proposalId": "prop", "code": ENVELOPE_MISSING}));
    let after = bundle(&db).unwrap();
    assert_eq!(listed_ids(&after), ["prop2"]);
    assert_eq!(after["proposals"][0], healthy);
    assert_eq!(after["unreadable"], json!([]));
    // 版・決定・根拠の行と、版が持っていた依存の行を残さない。
    assert_eq!(rows_of(&db)[..3], [1, 1, 0]);
    db.with_conn(|conn| {
        for sql in [
            "SELECT COUNT(*) FROM narrative_revision_source_basis
              WHERE revision_id NOT IN (SELECT id FROM narrative_proposal_revisions)",
            "SELECT COUNT(*) FROM narrative_dependency_edges
              WHERE consumer_kind = 'proposal-revision'
                AND consumer_key NOT IN (SELECT id FROM narrative_proposal_revisions)",
            "SELECT COUNT(*) FROM narrative_consumer_freshness
              WHERE consumer_kind = 'proposal-revision'
                AND consumer_key NOT IN (SELECT id FROM narrative_proposal_revisions)",
            "SELECT COUNT(*) FROM narrative_dependency_declaration_heads
              WHERE consumer_kind = 'proposal-revision'
                AND consumer_key NOT IN (SELECT id FROM narrative_proposal_revisions)",
            "SELECT COUNT(*) FROM narrative_dependency_declaration_sets
              WHERE consumer_kind = 'proposal-revision'
                AND consumer_key NOT IN (SELECT id FROM narrative_proposal_revisions)",
        ] {
            assert_eq!(conn.query_row::<i64, _, _>(sql, [], |row| row.get(0))?, 0, "{sql}");
        }
        Ok(())
    }).unwrap();
}

#[test]
fn d4_discard_refuses_readable_foreign_and_applied_targets() {
    let db = fixture("d4.review");
    save(&db);
    refused(&db, "prop", "NEX_D4_DISCARD_NOT_UNREADABLE");
    refused(&db, "prop2", "NEX_D4_DISCARD_NOT_UNREADABLE");
    refused(&db, "missing", "NEX_D4_DISCARD_TARGET_INVALID");

    // 適用の記録がある提案は、読めなくても消さない。
    break_current_revision(&db, "reconciliation_envelope_json = NULL");
    corrupt(&db, "INSERT INTO narrative_proposal_applications
        (id,commit_id,proposal_id,revision_id,applied_entity_kind,applied_entity_id,created_at)
        SELECT 'application','commit',id,current_revision_id,'plot-thread','t','now'
          FROM narrative_proposals WHERE id='prop'");
    refused(&db, "prop", "NEX_D4_DISCARD_APPLIED");

    // 旧 run の提案は封筒が無くても正しい形なので、この口の対象にしない。
    let db = fixture("plot.extract");
    let mut legacy = input();
    legacy.set_kind = "plot.extract.review@1".into();
    legacy.proposals[0].kind = "plot.thread.create".into();
    legacy.proposals.truncate(1);
    legacy.proposals[0].reconciliation_envelope = None;
    nx::narrative_extraction_save_proposal_set(&db, legacy).unwrap();
    refused(&db, "prop", "NEX_D4_DISCARD_TARGET_INVALID");
    assert!(bundle(&db).unwrap().get("unreadable").is_none());
}

#[test]
fn d4_unreadable_proposal_still_cannot_be_approved() {
    for assignment in [
        "reconciliation_envelope_json = NULL",
        "reconciliation_envelope_json = '{broken'",
        "reconciliation_envelope_json = '[]'",
    ] {
        let db = fixture("d4.review");
        let saved = save(&db);
        break_current_revision(&db, assignment);
        let revision = saved["revisionId"].as_str().unwrap();
        assert!(decide(&db, "prop", revision, "approved").is_err(), "{assignment}");
        assert!(
            nx::narrative_extraction_revise_and_decide(&db, serde_json::from_value(json!({
                "runId":"r", "projectId":"p", "proposalId":"prop", "payloadJson":body(),
                "expectedCurrentRevisionId":revision, "decision":"approved",
                "inheritReconciliationEnvelope":{"parentRevisionId":revision,
                    "expectedEnvelopeDigest":saved["reconciliationEnvelopeDigest"]},
            })).unwrap()).is_err(),
            "{assignment}"
        );
        // 適用は承認の決定が無ければ始められない。
        assert_eq!(count(&db, "narrative_proposal_decisions"), 0, "{assignment}");
        assert_eq!(count(&db, "narrative_proposal_revisions"), 2, "{assignment}");
    }
}

#[test]
fn d4_discard_records_once_and_rechecks_readability_in_its_transaction() {
    let db = fixture("d4.review");
    save(&db);
    let original: String = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT reconciliation_envelope_json FROM narrative_proposal_revisions
              WHERE proposal_id='prop'", [], |row| row.get(0))?)
    }).unwrap();
    break_current_revision(&db, "reconciliation_envelope_json = NULL");
    assert_eq!(bundle(&db).unwrap()["unreadable"], unreadable_prop(ENVELOPE_MISSING));
    // 一覧を読んだ後に読める形へ戻った提案は、消さない。
    break_current_revision(&db, &format!(
        "reconciliation_envelope_json = '{}'", original.replace('\'', "''")
    ));
    refused(&db, "prop", "NEX_D4_DISCARD_NOT_UNREADABLE");

    break_current_revision(&db, "reconciliation_envelope_json = NULL");
    let before = record_counts(&db);
    discard(&db, "prop").unwrap();
    assert_eq!(record_counts(&db), before.map(|n| n + 1));
    db.with_conn(|conn| {
        let row: (String, String, String, String) = conn.query_row(
            "SELECT c.op_type, c.entity_id, e.object_key_json, e.mutation_kind
               FROM narrative_change_events e
               JOIN change_events c ON c.event_uid = e.canonical_change_event_uid",
            [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?;
        assert_eq!(row.0, "narrative.proposal.discard-unreadable");
        assert_eq!(row.1, "prop");
        assert_eq!(serde_json::from_str::<Value>(&row.2)?,
            json!({"kind": "component", "componentId": "narrative-proposal:prop"}));
        assert_eq!(row.3, "delete");
        let payload: String = conn.query_row(
            "SELECT payload FROM change_events WHERE op_type = 'narrative.proposal.discard-unreadable'",
            [], |row| row.get(0))?;
        assert!(!payload.contains(TITLE) && !payload.contains(QUOTE), "{payload}");
        Ok(())
    }).unwrap();
    refused(&db, "prop", "NEX_D4_DISCARD_TARGET_INVALID");
}

#[test]
fn d4_discard_of_a_broken_pointer_keeps_the_healthy_proposal() {
    // 版の指し先が無い提案と、健全な提案の版を指してしまった提案の 2 通り。
    for pointer in [
        "'missing-revision'",
        "(SELECT current_revision_id FROM narrative_proposals WHERE id='prop2')",
    ] {
        let db = fixture("d4.review");
        save(&db);
        let healthy = bundle(&db).unwrap()["proposals"][1].clone();
        corrupt(&db, &format!(
            "UPDATE narrative_proposals SET current_revision_id={pointer} WHERE id='prop'"
        ));

        let result = discard(&db, "prop").unwrap();
        assert_eq!(result, json!({"proposalId": "prop", "code": UNREADABLE_REVISION}), "{pointer}");
        let after = bundle(&db).unwrap();
        assert_eq!(after["proposals"].as_array().unwrap(), &[healthy], "{pointer}");
        assert_eq!(after["unreadable"], json!([]), "{pointer}");
        assert_eq!(rows_of(&db)[..2], [1, 1], "{pointer}");
    }
}

/// 解析できない、または object でない版の本文。
const BROKEN_BODIES: [&str; 7] = [
    "payload_json = '{broken'",
    "payload_json = 'null'",
    "payload_json = '[]'",
    "payload_json = '\"text\"'",
    "payload_json = CAST(x'ff' AS TEXT)",
    "payload_json = x'7b7d'",
    r#"payload_json = '{"a":"\ud800"}'"#,
];

#[test]
fn d4_resume_lists_a_broken_body_as_unreadable_and_discards_it() {
    for assignment in BROKEN_BODIES {
        let db = fixture("d4.review");
        save(&db);
        let healthy = bundle(&db).unwrap()["proposals"][1].clone();
        break_current_revision(&db, assignment);

        let result = bundle(&db).unwrap_or_else(|error| panic!("{assignment}: {error:#}"));
        assert_eq!(
            result["proposals"].as_array().unwrap(),
            std::slice::from_ref(&healthy),
            "{assignment}"
        );
        assert_eq!(
            result["unreadable"],
            unreadable_prop(UNREADABLE_PAYLOAD),
            "{assignment}"
        );

        assert_eq!(
            discard(&db, "prop").unwrap(),
            json!({"proposalId": "prop", "code": UNREADABLE_PAYLOAD}),
            "{assignment}"
        );
        let after = bundle(&db).unwrap();
        assert_eq!(
            after["proposals"].as_array().unwrap(),
            &[healthy],
            "{assignment}"
        );
        assert_eq!(after["unreadable"], json!([]), "{assignment}");
    }
}

#[test]
fn d4_broken_body_is_refused_by_approval_and_revision() {
    for assignment in BROKEN_BODIES {
        let db = fixture("d4.review");
        let saved =
            nx::narrative_extraction_save_proposal_set(&db, input()).unwrap()["proposals"].clone();
        let (first, second) = (&saved[0], &saved[1]);
        break_current_revision(&db, assignment);
        let revision = first["revisionId"].as_str().unwrap();
        let rows = rows_of(&db);
        let records = record_counts(&db);
        let refused = |result: anyhow::Result<Value>| {
            let error = format!("{:#}", result.expect_err(assignment));
            assert!(error.contains(PAYLOAD_INVALID), "{assignment}: {error}");
            assert!(!error.contains(TITLE) && !error.contains(QUOTE), "{error}");
            assert_eq!(rows_of(&db), rows, "{assignment}");
            assert_eq!(record_counts(&db), records, "{assignment}");
        };
        let decision = |proposal: &str, revision: &str| {
            serde_json::from_value(json!({
                "runId":"r", "projectId":"p", "proposalId":proposal,
                "revisionId":revision, "decision":"approved",
            }))
            .unwrap()
        };
        refused(nx::narrative_extraction_append_human_decision(
            &db,
            decision("prop", revision),
        ));
        refused(nx::narrative_extraction_append_decision(
            &db,
            decision("prop", revision),
        ));
        let revised = json!({"runId":"r", "projectId":"p", "proposalId":"prop", "payloadJson":body(),
            "expectedCurrentRevisionId":revision,
            "inheritReconciliationEnvelope":{"parentRevisionId":revision,
                "expectedEnvelopeDigest":first["reconciliationEnvelopeDigest"]}});
        refused(nx::narrative_extraction_append_revision(
            &db,
            serde_json::from_value(revised.clone()).unwrap(),
        ));
        let mut approve = revised;
        approve["decision"] = json!("approved");
        refused(nx::narrative_extraction_revise_and_decide_as_human(
            &db,
            serde_json::from_value(approve).unwrap(),
        ));
        // 対照：同じ束の健全な提案は、同じ手順で承認できる。
        nx::narrative_extraction_append_human_decision(
            &db,
            decision("prop2", second["revisionId"].as_str().unwrap()),
        )
        .unwrap_or_else(|error| panic!("{assignment}: {error:#}"));
    }
}

#[test]
fn d4_discard_refuses_a_proposal_of_another_project() {
    let db = fixture("d4.review");
    save(&db);
    break_current_revision(&db, "payload_json = '{broken'");
    corrupt(&db, "INSERT INTO projects(id,title) VALUES ('q','Q')");
    let (rows, records) = (rows_of(&db), record_counts(&db));
    for project in ["q", "missing", ""] {
        let error = nx::narrative_extraction_discard_unreadable_d4_proposal(
            &db,
            project.into(),
            "prop".into(),
        )
        .expect_err(project);
        assert!(
            error.to_string().contains("NEX_D4_DISCARD_TARGET_INVALID"),
            "{project}: {error:#}"
        );
        assert_eq!(rows_of(&db), rows, "{project}");
        assert_eq!(record_counts(&db), records, "{project}");
    }
}

/// 破棄は人の操作の口で、起源を Human と記録する。自動の経路から呼ばれないよう、
/// 製品の source で名前が現れる場所を固定する。呼び手を足す時は、人の操作かを確かめてから直す。
#[test]
fn d4_discard_is_called_only_from_this_entry() {
    fn walk(dir: &Path, root: &Path, found: &mut BTreeMap<String, usize>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                walk(&path, root, found);
            } else if path.extension().is_some_and(|extension| extension == "rs") {
                let hits = std::fs::read_to_string(&path)
                    .unwrap()
                    .matches("discard_unreadable_d4_proposal")
                    .count();
                if hits > 0 {
                    let relative = path
                        .strip_prefix(root)
                        .unwrap()
                        .to_string_lossy()
                        .into_owned();
                    found.insert(relative, hits);
                }
            }
        }
    }
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let mut sources = vec![
        root.join("src-tauri/src"),
        root.join("electron/native/grimodex-node/src"),
    ];
    for entry in std::fs::read_dir(root.join("src-tauri/crates")).unwrap() {
        let source = entry.unwrap().path().join("src");
        if source.is_dir() {
            sources.push(source);
        }
    }
    let mut found = BTreeMap::new();
    for source in sources {
        walk(&source, &root, &mut found);
    }
    let base = "src-tauri/crates/grimodex-db/src/narrative_extraction";
    // mod.rs は公開の名前と、その中の呼び出し。repository.rs は書き手の定義。
    assert_eq!(
        found,
        BTreeMap::from([
            (format!("{base}/mod.rs"), 2),
            (format!("{base}/repository.rs"), 1),
            ("electron/native/grimodex-node/src/lib.rs".to_owned(), 2),
        ])
    );
}
