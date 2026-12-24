use super::*;

pub(super) fn scene(db: &Database, id: &str) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO tree_nodes(id,project_id,node_type,version,updated_at) VALUES (?1,?2,'scene',0,?3)",
            params![id, PROJECT, STAMP],
        )?;
        Ok(())
    })
}

pub(super) fn run(db: &Database, id: &str, scenes: &[&str], time: &str) -> anyhow::Result<String> {
    let catalog =
        db.with_conn(|conn| load_live_chronicle_existing_events_catalog(conn, PROJECT))?;
    let snapshot = test_candidate_snapshot_payload_for_scenes(PROJECT, scenes, Some(&catalog));
    let digest = snapshot["snapshot"]["digest"].as_str().unwrap().to_owned();
    let mut payload = current_chronicle_candidate_payload(id, PROJECT, &catalog);
    payload.scope_json = json!({"sceneIds":scenes});
    payload.snapshot_digest = Some(digest.clone());
    create_run(db, payload)?;
    let output = test_candidate_snapshot_output(id, PROJECT, &snapshot);
    complete_candidate_task_with_artifact(
        db,
        id,
        "source.snapshot@1",
        "source.snapshot@1",
        snapshot,
        output,
    );
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE narrative_extraction_runs SET status='completed', completed_at=?1 WHERE id=?2",
            [time, id],
        )?;
        Ok(())
    })?;
    Ok(digest)
}

pub(super) struct Proposal<'a> {
    pub id: &'a str,
    pub title: &'a str,
    pub scenes: &'a [&'a str],
    pub probable: bool,
}

pub(super) fn plan(
    db: &Database,
    id: &str,
    entries: &[Proposal<'_>],
    omitted: Option<&str>,
) -> anyhow::Result<String> {
    let (digest, time): (String, String) = db.with_conn(|conn| {
        let row = conn.query_row(
            "SELECT snapshot_digest, completed_at FROM narrative_extraction_runs WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        conn.execute(
            "UPDATE narrative_extraction_runs SET status='running',completed_at=NULL WHERE id=?1",
            [id],
        )?;
        Ok(row)
    })?;
    let (task, attempt) = claim_current_plan(db, id);
    let proposals: Vec<_> = entries
        .iter()
        .map(|p| bound_chronicle_proposal_payload(&format!("new:{}", p.id), p.title))
        .collect();
    let mut finish =
        current_plan_finish_payload(id, &task, &attempt, proposals.clone(), Some(proposals));
    let artifact = finish.artifacts[0].payload_json.as_mut().unwrap();
    if let Some(event) = omitted {
        artifact["alreadySatisfied"] = json!([{"hypothesisId":"omitted","existingRef":event}]);
    }
    let set = &mut finish
        .chronicle_plan_proposal_set
        .as_mut()
        .unwrap()
        .proposal_set;
    for (i, (entry, seed)) in entries.iter().zip(&mut set.proposals).enumerate() {
        seed.proposal_id = Some(entry.id.into());
        let mut envelope = bound_chronicle_envelope(id, &task, &digest);
        let evidence = entry.scenes.iter().map(|scene| json!({
            "sourceKey":format!("project:scene:{scene}"),"quoteDigest":format!("quote:{}",entry.id)
        })).collect::<Vec<_>>();
        envelope["effectiveMaterialBasis"] = json!({"evidenceSet":evidence});
        seed.reconciliation_envelope = Some(envelope);
        if entry.probable {
            artifact["planned"][i]["match"] =
                json!({"status":"probable-duplicate","candidates":["A"]});
        }
    }
    finish_task(db, finish)?;
    let set = chronicle_plan_proposal_set_id(id, &task);
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE narrative_extraction_runs SET status='completed', completed_at=?1 WHERE id=?2",
            [&time, id],
        )?;
        let matches = load_current_chronicle_proposal_matches(conn, PROJECT, id, &set)?;
        assert_eq!(matches.len(), entries.len());
        Ok(())
    })?;
    Ok(set)
}
