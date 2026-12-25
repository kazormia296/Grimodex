#[path = "../test-support/adapter.rs"]
mod test_support;

use grimodex_db::narrative_extraction::{
    self as nx, AppendRevisionPayload, RunRefPayload, SaveProposalSetPayload,
};
use grimodex_db::Database;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const NOW: &str = "2026-08-19T00:00:01.000Z";
const TITLE: &str = "private title";
const QUOTE: &str = "private quote";
const INCONSISTENT: &str = "NEX_D4_RESUME_REVISION_INCONSISTENT";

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
            let error = format!("{:#}", bundle(&db).unwrap_err());
            assert!(error.contains(INCONSISTENT), "{error}");
            assert!(!error.contains(TITLE) && !error.contains(QUOTE), "{error}");
        }
    }
}
