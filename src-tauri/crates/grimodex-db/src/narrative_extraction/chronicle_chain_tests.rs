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
