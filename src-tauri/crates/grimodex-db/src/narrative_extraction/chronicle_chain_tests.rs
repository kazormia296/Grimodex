use super::*;

const OWNER: &str = "chronicle-plan-test";
const PROJECT: &str = "project-1";
const PREFIX_ARTIFACTS: [&str; 8] = [
    "source.snapshot@1",
    "source.window-plan@1",
    "chronicle.raw-observations@1",
    "evidence.resolved@1",
    "chronicle.merged-observations@1",
    "chronicle.event-clusters@1",
    "chronicle.event-hypotheses@1",
    "chronicle.existing-event-matches@1",
];

fn claim_request(run: &str, kind: &str) -> ClaimTaskPayload {
    ClaimTaskPayload {
        run_id: run.into(),
        project_id: PROJECT.into(),
        lease_owner: OWNER.into(),
        lease_duration_secs: Some(300),
        task_kinds: Some(vec![kind.into()]),
    }
}

fn finish_request(run: &str, task: &Value, artifact: &str) -> FinishTaskPayload {
    let proposal = valid_chronicle_proposal("event:one", "Event");
    let mut finish = current_plan_finish_payload(
        run,
        task["taskId"].as_str().unwrap(),
        task["attemptId"].as_str().unwrap(),
        vec![proposal.clone()],
        Some(vec![proposal]),
    );
    if artifact != CHRONICLE_PLAN_ARTIFACT_KIND {
        let (payload, output) = if artifact == PREFIX_ARTIFACTS[0] {
            let catalog = test_existing_events_catalog("Existing event");
            let snapshot =
                test_candidate_snapshot_payload_for_scenes(PROJECT, &["scene-1"], Some(&catalog));
            let output = test_candidate_snapshot_output(run, PROJECT, &snapshot);
            (snapshot, output)
        } else {
            (json!({"items": []}), json!({"count": 0}))
        };
        finish.artifacts[0].artifact_kind = artifact.into();
        finish.artifacts[0].payload_json = Some(payload);
        finish.output_json = Some(output);
        finish.chronicle_plan_proposal_set = None;
    }
    finish
}

#[test]
fn sealed_chronicle_chain_keeps_its_durable_bytes() -> anyhow::Result<()> {
    let db = current_schema_full_db();
    let run = "chronicle-fixed";
    let catalog = test_existing_events_catalog("Existing event");
    seed_live_existing_events_catalog(&db, &catalog);
    create_run(
        &db,
        current_chronicle_candidate_payload(run, PROJECT, &catalog),
    )?;
    for (index, kind) in CHRONICLE_EXTRACT_TASK_CHAIN.iter().enumerate() {
        let candidates = list_task_resume_candidates(&db, PROJECT)?;
        assert_eq!(candidates[0]["nextTask"]["taskKind"], *kind);
        let claimed = claim_task(&db, claim_request(run, kind))?;
        let artifact = PREFIX_ARTIFACTS
            .get(index)
            .copied()
            .unwrap_or(CHRONICLE_PLAN_ARTIFACT_KIND);
        finish_task(&db, finish_request(run, &claimed["task"], artifact))?;
    }
    let bundle = get_run_review_bundle(&db, run.into(), PROJECT.into())?;
    assert_eq!(bundle["artifacts"].as_array().unwrap().len(), 9);
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT r.spec_json, t.task_kind, t.output_json, a.output_json,
                    f.artifact_kind, f.payload_json, f.payload_digest
               FROM narrative_extraction_runs r JOIN narrative_extraction_tasks t ON t.run_id = r.id
               JOIN narrative_extraction_attempts a ON a.task_id = t.id
               JOIN narrative_extraction_artifacts f ON f.attempt_id = a.id
              WHERE r.id = ?1 ORDER BY t.priority DESC",
        )?;
        let rows = stmt
            .query_map([run], |row| {
                (0..7)
                    .map(|i| row.get::<_, String>(i))
                    .collect::<rusqlite::Result<Vec<_>>>()
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(rows.len(), 9);
        for (table, expected) in [
            ("narrative_extraction_tasks", 9),
            ("narrative_extraction_attempts", 9),
            ("narrative_extraction_artifacts", 9),
            ("narrative_extraction_task_edges", 0),
            ("ai_audit_events", 0),
            ("ai_usage", 0),
            ("narrative_codex_context_texts", 0),
            ("narrative_codex_context_clear_marks", 0),
        ] {
            let count: i64 =
                conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))?;
            assert_eq!(count, expected, "{table}");
        }
        assert_eq!(
            canonical_json_digest(&json!(rows))?,
            "sha256:d2fc3808bba8c3525d53e12d432e8735e7ef6d6349626f8c5392fdfd4554019c"
        );
        Ok(())
    })
}

fn participant_run(run: &str) -> CreateRunPayload {
    let catalog = test_existing_events_catalog("Existing event");
    let mut payload = current_chronicle_candidate_payload(run, PROJECT, &catalog);
    payload.spec_json["kind"] = json!(CHRONICLE_RUN_SPEC_V3_KIND);
    payload.spec_json["version"] = json!(3);
    payload.spec_json["taskChain"] = json!(CHRONICLE_EXTRACT_TASK_CHAIN_V3);
    payload.spec_digest = canonical_json_digest(&payload.spec_json).unwrap();
    payload.tasks.insert(
        8,
        CreateTaskSeed {
            task_id: Some(format!("{run}-participants")),
            task_kind: RESOLVE_PARTICIPANTS.into(),
            input_json: None,
            priority: None,
        },
    );
    payload
}

#[test]
fn participant_run_requires_the_complete_sealed_spec() -> anyhow::Result<()> {
    let db = current_schema_full_db();
    let payload = participant_run("participant-seal");
    let before = db.with_conn(crate::migrate::table_digests_for_test)?;
    assert!(create_run(&db, payload.clone()).is_err());
    let mut generic = current_chronicle_create_payload("generic");
    generic.tasks.push(payload.tasks[8].clone());
    assert!(create_run(&db, generic).is_err());
    for key in [
        "kind",
        "version",
        "domain",
        "taskChain",
        "executionMode",
        "existingEventsCatalogDigest",
        "coordinatorContractDigest",
    ] {
        let mut malformed = payload.clone();
        malformed.spec_json.as_object_mut().unwrap().remove(key);
        malformed.spec_digest = canonical_json_digest(&malformed.spec_json)?;
        assert!(create_chronicle_run_v3(&db, malformed).is_err(), "{key}");
    }
    let mut swapped = CHRONICLE_EXTRACT_TASK_CHAIN_V3;
    swapped.swap(7, 8);
    for (key, value) in [
        ("kind", json!(CHRONICLE_RUN_SPEC_KIND)),
        ("version", json!(2)),
        ("version", json!("3")),
        ("domain", json!("unexpected")),
        ("extra", json!(null)),
        ("executionMode", json!("unexpected")),
        ("coordinatorContractDigest", json!(test_sha256('A'))),
        ("existingEventsCatalogDigest", json!(test_sha256('B'))),
        ("taskChain", json!(swapped)),
        ("taskChain", json!(&CHRONICLE_EXTRACT_TASK_CHAIN_V3[..9])),
        ("taskChain", json!(CHRONICLE_EXTRACT_TASK_CHAIN)),
    ] {
        let mut malformed = payload.clone();
        malformed.spec_json[key] = value;
        malformed.spec_digest = canonical_json_digest(&malformed.spec_json)?;
        assert!(create_chronicle_run_v3(&db, malformed).is_err(), "{key}");
    }
    let mut malformed = payload.clone();
    malformed.catalog_digest = Some(test_sha256('f'));
    assert!(create_chronicle_run_v3(&db, malformed).is_err());
    let mut malformed = payload.clone();
    malformed.spec_digest = test_sha256('e');
    assert!(create_chronicle_run_v3(&db, malformed).is_err());
    let mut malformed = payload.clone();
    malformed.tasks.remove(8);
    assert!(create_chronicle_run_v3(&db, malformed).is_err());
    assert_eq!(
        db.with_conn(crate::migrate::table_digests_for_test)?,
        before
    );
    let mut ai = payload;
    ai.spec_json["executionMode"] = json!("ai");
    ai.spec_digest = canonical_json_digest(&ai.spec_json)?;
    create_chronicle_run_v3(&db, ai)?;
    Ok(())
}

fn participant_candidates(db: &Database) -> anyhow::Result<Value> {
    list_chronicle_task_resume_candidates_v3(
        db,
        ListChronicleTaskResumeCandidatesPayload {
            project_id: PROJECT.into(),
            limit: Some(20),
        },
    )
}

#[test]
fn participant_run_resumes_each_prefix_and_keeps_records_private() -> anyhow::Result<()> {
    check_participant_chain(true)?;
    check_participant_chain(false)
}

fn check_participant_chain(clear_before_plan: bool) -> anyhow::Result<()> {
    use crate::narrative_extraction::codex_context::{
        clear_codex_context_for_run,
        tests::{assert_all_tables_clean, assert_clean, finish_marked},
    };
    let _log = tracing::subscriber::set_default(
        crate::narrative_extraction::nir1_chronicle_index::test_support::CleanContextTrace,
    );
    let db = current_schema_full_db();
    let run = "participant-chain";
    let catalog = test_existing_events_catalog("Existing event");
    seed_ready_observation_candidate(&db, "existing-chain", &catalog);
    let existing = list_task_resume_candidates(&db, PROJECT)?;
    assert_eq!(existing.as_array().unwrap().len(), 1);
    create_chronicle_run_v3(&db, participant_run(run))?;
    let loaded = get_run(&db, run.into(), PROJECT.into())?;
    assert_eq!(loaded["run"]["specJson"]["version"], 3);
    assert_eq!(loaded["tasks"].as_array().unwrap().len(), 10);
    for (index, kind) in CHRONICLE_EXTRACT_TASK_CHAIN_V3.iter().enumerate() {
        assert_eq!(list_task_resume_candidates(&db, PROJECT)?, existing);
        let candidates = participant_candidates(&db)?;
        assert_clean(candidates.to_string().as_bytes());
        assert_clean(
            get_run(&db, run.into(), PROJECT.into())?
                .to_string()
                .as_bytes(),
        );
        assert_eq!(candidates.as_array().unwrap().len(), 1);
        assert_eq!(candidates[0]["runId"], run);
        assert_eq!(candidates[0]["nextTask"]["taskKind"], *kind);
        assert_eq!(
            candidates[0]["completedTaskKinds"],
            json!(&CHRONICLE_EXTRACT_TASK_CHAIN_V3[..index])
        );
        let request = claim_request(run, kind);
        if *kind == CHRONICLE_PLAN_TASK_KIND {
            assert!(
                claim_resolve_participants(&db, claim_request(run, RESOLVE_PARTICIPANTS)).is_err()
            );
            if clear_before_plan {
                let review = get_run_review_bundle(&db, run.into(), PROJECT.into())?;
                assert!(!review.to_string().contains(CODEX_CONTEXT_RECORD));
                assert_clean(review.to_string().as_bytes());
                clear_codex_context_for_run(&db, PROJECT, run)?;
                db.with_conn(assert_all_tables_clean)?;
                assert_eq!(
                    get_run_review_bundle(&db, run.into(), PROJECT.into())?,
                    review
                );
            }
            assert_eq!(participant_candidates(&db)?, candidates);
        }
        if *kind == RESOLVE_PARTICIPANTS {
            let before = db.with_conn(crate::migrate::table_digests_for_test)?;
            assert_eq!(claim_task(&db, request.clone())?, json!({"claimed": false}));
            assert!(claim_task(&db, claim_request(run, CHRONICLE_PLAN_TASK_KIND)).is_err());
            assert_eq!(
                db.with_conn(crate::migrate::table_digests_for_test)?,
                before
            );
            let claimed = claim_resolve_participants(&db, request)?;
            let task = &claimed["task"];
            let finish = finish_request(run, task, PREFIX_ARTIFACTS[1]);
            let fail = FailTaskPayload {
                run_id: run.into(),
                project_id: PROJECT.into(),
                task_id: finish.task_id.clone(),
                attempt_id: finish.attempt_id.clone(),
                lease_owner: OWNER.into(),
                error_message: "generic".into(),
                output_json: Some(json!({})),
                requeue: Some(true),
            };
            let before = db.with_conn(crate::migrate::table_digests_for_test)?;
            assert!(finish_task(&db, finish).is_err());
            assert!(fail_task(&db, fail).is_err());
            assert_eq!(
                db.with_conn(crate::migrate::table_digests_for_test)?,
                before
            );
            finish_marked(&db, PROJECT, run, OWNER, task)?;
        } else {
            let claimed = claim_task(&db, request)?;
            let task = &claimed["task"];
            if index == 0 {
                let before = db.with_conn(crate::migrate::table_digests_for_test)?;
                assert!(finish_task(&db, finish_request(run, task, CODEX_CONTEXT_RECORD)).is_err());
                assert_eq!(
                    db.with_conn(crate::migrate::table_digests_for_test)?,
                    before
                );
            }
            let artifact = PREFIX_ARTIFACTS
                .get(index)
                .copied()
                .unwrap_or(CHRONICLE_PLAN_ARTIFACT_KIND);
            finish_task(&db, finish_request(run, task, artifact))?;
        }
    }
    let before = get_run_review_bundle(&db, run.into(), PROJECT.into())?;
    assert_eq!(before["artifacts"].as_array().unwrap().len(), 9);
    assert!(!before.to_string().contains(CODEX_CONTEXT_RECORD));
    assert_clean(before.to_string().as_bytes());
    assert_eq!(before["proposals"].as_array().unwrap().len(), 1);
    let history = db.with_conn(crate::migrate::table_digests_for_test)?;
    clear_codex_context_for_run(&db, PROJECT, run)?;
    let cleared = db.with_conn(crate::migrate::table_digests_for_test)?;
    for table in [
        "narrative_extraction_artifacts",
        "narrative_proposals",
        "narrative_proposal_sets",
        "narrative_extraction_tasks",
        "narrative_extraction_attempts",
        "ai_audit_events",
        "ai_usage",
        "codex_entries",
    ] {
        assert_eq!(history[table], cleared[table], "{table}");
    }
    db.with_conn(assert_all_tables_clean)?;
    assert!(participant_candidates(&db)?.as_array().unwrap().is_empty());
    assert_eq!(list_task_resume_candidates(&db, PROJECT)?, existing);
    assert!(
        claim_resolve_participants(&db, claim_request(run, RESOLVE_PARTICIPANTS))?["task"]
            .is_null()
    );
    assert_eq!(
        get_run_review_bundle(&db, run.into(), PROJECT.into())?,
        before
    );
    Ok(())
}

#[test]
fn generic_finish_cannot_attach_a_context_record_to_the_existing_chain() -> anyhow::Result<()> {
    let db = current_schema_full_db();
    let run = "existing-chain";
    create_current_chronicle_run(&db, run);
    let claimed = claim_task(&db, claim_request(run, CHRONICLE_EXTRACT_TASK_CHAIN[0]))?;
    let before = db.with_conn(crate::migrate::table_digests_for_test)?;
    assert!(finish_task(
        &db,
        finish_request(run, &claimed["task"], CODEX_CONTEXT_RECORD)
    )
    .is_err());
    assert_eq!(
        db.with_conn(crate::migrate::table_digests_for_test)?,
        before
    );
    Ok(())
}
