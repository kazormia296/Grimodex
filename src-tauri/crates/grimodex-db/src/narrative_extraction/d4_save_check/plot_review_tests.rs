use super::{PLOT, PLOT_SCHEMA, PLOT_SET, PLOT_TASK, SURFACE};
use crate::narrative_extraction as nx;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const NOW: &str = "2026-12-03T00:00:00Z";

fn seed(id: &str, document: &str, quote: &str) -> Value {
    let key = format!("project:scene:{id}");
    let token = format!("v1@{NOW}");
    let root = format!("plot-thread:{id}");
    let read = json!([{"inputRef":key,"sourceKind":"scene-body","kind":"snapshot-document","revisionToken":token}]);
    json!({
        "proposalId":root,"proposalKey":root,"kind":PLOT,
        "payloadJson":{
            "thread":{"threadHypothesisId":root,"name":id,"binding":{"kind":"create-new"},
                "description":{"kind":"leave"},"prominence":null,
                "core":{"kind":"composite","components":[],"unifyingConcern":id}},
            "markers":[{"threadHypothesisId":root,"documentRef":document,"phaseType":"introduce",
                "note":null,"developmentInferenceIds":["dev"],"evidenceAnchorIds":[id],
                "existing":{"status":"absent"}}],"blocked":false
        },
        "reconciliationEnvelope":{
            "schemaVersion":1,"runId":"review","taskId":"task","reconcilerId":"grimodex.extraction",
            "reconcilerVersion":"1","proposalSchemaId":PLOT_SCHEMA,"proposalSchemaVersion":"1",
            "sourceBasis":[{"sourceKey":key,"sourceKind":"scene-body","revisionToken":token}],
            "readSet":read,"readSetDigest":format!("sha256:{}", nx::digest_plan(&read)),"changeKind":"add",
            "evidenceSet":[{"sourceKey":key,"revisionToken":token,"documentRef":document,
                "evidenceRef":id,"quote":quote,"fromPos":0,"toPos":quote.encode_utf16().count(),
                "quoteDigest":format!("sha256:{}", hex::encode(Sha256::digest(quote)))}]
        }
    })
}

#[test]
fn 筋を保存して開き直し引用の変化と却下後の再開一覧を確かめる() -> anyhow::Result<()> {
    let db = crate::test_support::current_schema_memory()?;
    db.with_conn(|conn| {
        conn.execute("INSERT INTO projects(id) VALUES ('p')", [])?;
        for (id, quote) in [("a", "旅に出る"), ("b", "地図を探す")] {
            let body = json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":quote}]}]});
            conn.execute(
                "INSERT INTO tree_nodes(id,project_id,node_type,title,content,version,updated_at)
                 VALUES (?1,'p','scene',?1,?2,1,?3)",
                [id, &body.to_string(), NOW],
            )?;
        }
        conn.execute("INSERT INTO narrative_semantic_epochs(id,project_id,epoch_number,reason,created_at)
                      VALUES ('epoch','p',0,'initial',?1)", [NOW])?;
        conn.execute("INSERT INTO schema_data_migrations(migration_id,contract_version,applied_at) VALUES (?1,?2,?3)",
            rusqlite::params![nx::C2_ZC_CUTOVER_MIGRATION_ID, nx::C2_ZC_CUTOVER_CONTRACT_VERSION, NOW])?;
        Ok(())
    })?;
    nx::narrative_extraction_create_run(
        &db,
        serde_json::from_value(json!({
            "projectId":"p","runId":"review","surfacePathId":SURFACE,"scopeJson":{"sceneIds":["a","b"]},
            "specJson":{"domain":"plot-thread"},"specDigest":"spec","snapshotDigest":"snapshot",
            "tasks":[{"taskId":"task","taskKind":PLOT_TASK}]
        }))?,
    )?;
    let claim = nx::narrative_extraction_claim_task(
        &db,
        serde_json::from_value(json!({
            "projectId":"p","runId":"review","leaseOwner":"test","taskKinds":[PLOT_TASK]
        }))?,
    )?;
    let saved = nx::narrative_extraction_save_proposal_set(
        &db,
        serde_json::from_value(json!({
            "projectId":"p","runId":"review","setKind":PLOT_SET,
            "proposals":[seed("a","D000001","旅に出る"),seed("b","D000002","地図を探す")]
        }))?,
    )?;
    nx::narrative_extraction_finish_task(
        &db,
        serde_json::from_value(json!({
            "projectId":"p","runId":"review","taskId":"task","leaseOwner":"test",
            "attemptId":claim["task"]["attemptId"]
        }))?,
    )?;
    let run = nx::narrative_extraction_get_run(&db, "review".into(), "p".into())?;
    assert_eq!(run["run"]["status"], "completed");
    assert!(run["run"]["completedAt"].is_string());
    let reopen = || {
        nx::narrative_extraction_get_run_review_bundle(
            &db,
            nx::RunRefPayload {
                project_id: "p".into(),
                run_id: "review".into(),
                chronicle_blocked_discard: None,
            },
        )
    };
    let a = saved["proposals"][0]["revisionId"]
        .as_str()
        .expect("最初の版");
    let b = saved["proposals"][1]["revisionId"]
        .as_str()
        .expect("次の版");
    let first = reopen()?;
    assert_eq!(
        first["plotEvidenceByRevision"][a]["quotes"][0]["quote"],
        "旅に出る"
    );
    assert_eq!(first["plotEvidenceByRevision"][a]["freshness"], "fresh");
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE tree_nodes SET version=2, title='改題' WHERE id='a'",
            [],
        )?;
        conn.execute(
            "UPDATE tree_nodes SET content=replace(content,'地図','鍵') WHERE id='b'",
            [],
        )?;
        Ok(())
    })?;
    let changed = reopen()?;
    let evidence = &changed["plotEvidenceByRevision"];
    assert_eq!(evidence[a]["quotes"][0]["sceneTitle"], "改題");
    assert_eq!(evidence[a]["freshness"], "fresh");
    assert_eq!(evidence[b]["quotes"][0]["quote"], "地図を探す");
    assert_eq!(evidence[b]["freshness"], "stale");

    let list = || {
        nx::narrative_extraction_list_resumable_runs(
            &db,
            nx::ListResumableRunsPayload {
                project_id: "p".into(),
                surface_path_id: Some(SURFACE.into()),
                limit: None,
            },
        )
    };
    let reject = |row: &Value| {
        nx::narrative_extraction_append_human_decision(
            &db,
            serde_json::from_value(json!({
                "projectId":"p","runId":"review","proposalId":row["proposalId"],
                "revisionId":row["currentRevisionId"],"decision":"rejected"
            }))?,
        )
    };
    assert_eq!(list()?[0]["status"], "completed");
    reject(&changed["proposals"][0])?;
    let partial = reopen()?;
    assert_eq!(partial["proposals"][0]["status"], "rejected");
    assert_eq!(partial["proposals"][0]["currentRevisionId"], a);
    assert_eq!(partial["proposals"][1], changed["proposals"][1]);
    assert_eq!(list()?[0]["runId"], "review");
    reject(&partial["proposals"][1])?;
    assert_eq!(list()?, json!([]));
    let rejected = reopen()?;
    assert_eq!(rejected["proposals"][1]["status"], "rejected");
    assert_eq!(rejected["plotEvidenceByRevision"], *evidence);
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE tree_nodes SET context_mode='hidden' WHERE id='a'",
            [],
        )?;
        Ok(())
    })?;
    let hidden = reopen()?;
    assert_eq!(
        hidden["plotEvidenceByRevision"][a]["freshness"],
        "source-missing"
    );
    assert!(hidden["plotEvidenceByRevision"][a]["quotes"][0]["sceneTitle"].is_null());
    Ok(())
}
