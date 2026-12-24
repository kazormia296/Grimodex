use super::*;
use crate::narrative_extraction::{
    chronicle_event_hints::bundle_event_hints, narrative_extraction_append_human_decision,
    narrative_extraction_apply_commit, narrative_extraction_prepare_commit,
};
use ExtractionStatus::{Confirmed, NotConfirmed};
use PairRelation::{Candidate, Different, Same};
use ProposalState::{Approved, Rejected, Unreviewed};

mod chronicle_apply_revisions {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/support/chronicle_apply_revisions.rs"
    ));
}

const SECOND: &str = "project-2";

fn expected_json(c: ReconcileCounts, reason: Option<NotComparableReason>, same: usize) -> Value {
    let titles = c.matched_confirmed + c.matched_not_confirmed;
    json!({
        "textSame":same, "titleOnlyDiffers":titles-same, "noteOnlyDiffers":0,
        "titleAndNoteDiffer":0, "textNotComparable":0, "titleCompared":titles, "noteCompared":0,
        "notHandMade":c.not_hand_made, "undeterminable":0, "notCounted":0,
        "fieldsUndeterminable":0, "matchedConfirmed":c.matched_confirmed,
        "matchedNotConfirmed":c.matched_not_confirmed, "candidatePending":c.candidate_pending,
        "notComparable":usize::from(reason.is_some()), "declarationOnly":c.declaration_only,
        "notComparableByReason":{
            "sceneNotInScope":0, "sceneNotInSnapshot":0, "bodyVersionMismatch":0,
            "runNotCompleted":usize::from(reason == Some(Scene(RunNotCompleted))),
            "unknown":usize::from(reason == Some(Scene(Unknown))),
            "noBoundScene":usize::from(reason == Some(NoBoundScene))
        }
    })
}

macro_rules! verify {
    ($db:expr, $cols:expr, $reason:expr $(, $field:ident:$n:expr)* $(,)?) => {
        verify!(@titles 0, $db, $cols, $reason $(, $field:$n)*)
    };
    (@titles $same:expr, $db:expr, $cols:expr, $reason:expr $(, $field:ident:$n:expr)*) => {{
        let response = summary(&$db, PROJECT)?;
        let input = check!($db, $cols, $reason $(, $field:$n)*);
        let expected = ReconcileCounts { $($field:$n,)* ..Default::default() };
        assert_eq!(response, expected_json(expected, $reason, $same));
        input
    }};
}

fn inspect(
    input: &WorkInput,
    manual: &[(&str, &[&str])],
    other: &[&str],
    scenes: &[(&str, ExtractionStatus)],
    proposals: &[(&str, ProposalState)],
    pairs: &[(&str, &str, PairRelation)],
) {
    assert_eq!(input.events.len(), manual.len() + other.len());
    for &(id, links) in manual {
        assert!(
            input.events.contains(&AuthorEventInput {
                event_id: id.into(),
                hand_made: HandMadeVerdict::HandMade,
                title: AuthorChanged,
                note: NotChanged,
                scene_ids: links.iter().map(|s| s.to_string()).collect(),
            }),
            "{id}: {:?}",
            input.events
        );
    }
    for &id in other {
        assert!(input
            .events
            .iter()
            .any(|e| e.event_id == id && e.hand_made == HandMadeVerdict::NotHandMade));
    }
    assert_eq!(input.scenes.len(), scenes.len());
    for &(id, extraction) in scenes {
        assert!(
            input.scenes.contains(&SceneInput {
                scene_id: id.into(),
                extraction
            }),
            "{:?}",
            input.scenes
        );
    }
    assert_eq!(input.proposals.len(), proposals.len());
    for &(id, state) in proposals {
        assert!(
            input.proposals.contains(&ProposalInput {
                proposal_id: id.into(),
                state
            }),
            "{:?}",
            input.proposals
        );
    }
    assert_eq!(input.pairs.len(), pairs.len());
    for &(p, e, relation) in pairs {
        assert!(
            input.pairs.contains(&PairInput {
                proposal_id: p.into(),
                event_id: e.into(),
                relation
            }),
            "{:?}",
            input.pairs
        );
    }
}

fn basic_input(
    input: &WorkInput,
    proposals: &[(&str, ProposalState)],
    pairs: &[(&str, &str, PairRelation)],
) {
    inspect(
        input,
        &[("E", &["s1"])],
        &[],
        &[("s1", Confirmed)],
        proposals,
        pairs,
    );
}

fn hints(db: &Database, id: &str, expected: &[(&str, &[&str])]) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        let (project, run, revision, raw, envelope): (String,String,String,String,String) = conn.query_row(
            "SELECT s.project_id,s.run_id,r.id,r.payload_json,r.reconciliation_envelope_json
             FROM narrative_proposals p JOIN narrative_proposal_sets s ON s.id=p.proposal_set_id
             JOIN narrative_proposal_revisions r ON r.id=p.current_revision_id AND r.proposal_id=p.id
             WHERE p.id=?1", [id], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))?;
        let payload: Value = serde_json::from_str(&raw)?;
        let card = json!({"proposalId":id,"currentRevisionId":revision,"payloadJson":payload});
        let found = bundle_event_hints(conn, &project, &run, &[card], &[serde_json::from_str(&envelope)?])?;
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].iter().map(|h| (h.event_id.as_str(),h.reasons.as_slice())).collect::<Vec<_>>(),expected,"{id}");
        Ok(())
    })
}

fn sealed_plan(
    db: &Database,
    project: &str,
    run: &str,
    entries: &[Proposal<'_>],
    quote: &str,
) -> anyhow::Result<()> {
    let (digest,time): (String,String) = db.with_conn(|conn| {
        let row = conn.query_row("SELECT snapshot_digest,completed_at FROM narrative_extraction_runs WHERE id=?1 AND project_id=?2", [run,project], |r| Ok((r.get(0)?,r.get(1)?)))?;
        conn.execute("UPDATE narrative_extraction_runs SET status='running',completed_at=NULL WHERE id=?1",[run])?;
        Ok(row)
    })?;
    mark_current_plan_predecessors_completed(db, run);
    let claimed = claim_task(
        db,
        ClaimTaskPayload {
            run_id: run.into(),
            project_id: project.into(),
            lease_owner: "chronicle-plan-test".into(),
            lease_duration_secs: Some(300),
            task_kinds: Some(vec![CHRONICLE_PLAN_TASK_KIND.into()]),
        },
    )?;
    let task = claimed["task"]["taskId"].as_str().unwrap();
    let attempt = claimed["task"]["attemptId"].as_str().unwrap();
    let rows: Vec<_> = entries
        .iter()
        .map(|p| {
            let mut payload = bound_chronicle_proposal_payload(&format!("new:{}", p.id), p.title);
            // 共通の適用補助が作る操作には任意の semanticType がない。
            payload.as_object_mut().unwrap().remove("semanticType");
            payload
        })
        .collect();
    let mut finish = current_plan_finish_payload(run, task, attempt, rows.clone(), Some(rows));
    finish.project_id = project.into();
    let set = &mut finish
        .chronicle_plan_proposal_set
        .as_mut()
        .unwrap()
        .proposal_set;
    set.project_id = project.into();
    let artifact = finish.artifacts[0].payload_json.as_mut().unwrap();
    for (i, (entry, seed)) in entries.iter().zip(&mut set.proposals).enumerate() {
        seed.proposal_id = Some(entry.id.into());
        let mut envelope = bound_chronicle_envelope(run, task, &digest);
        let [scene] = entry.scenes else {
            panic!("one document per proposal")
        };
        envelope["effectiveMaterialBasis"] = json!({"evidenceSet":[{
            "sourceKey":format!("project:scene:{scene}"), "quoteDigest":quote,
            "evidenceRef":"anchor:one", "documentRef":"D000001"
        }]});
        seed.reconciliation_envelope = Some(envelope);
        if entry.probable {
            artifact["planned"][i]["match"] =
                json!({"status":"probable-duplicate","candidates":["A"]});
        }
    }
    finish_task(db, finish)?;
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE narrative_extraction_runs SET status='completed',completed_at=?1 WHERE id=?2",
            [&time, run],
        )?;
        let map = load_current_chronicle_proposal_matches(
            conn,
            project,
            run,
            &chronicle_plan_proposal_set_id(run, task),
        )?;
        assert_eq!(map.len(), entries.len());
        Ok(())
    })
}

pub(super) fn other_project(db: &Database, project: &str, scene: &str) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        conn.execute("INSERT INTO projects(id,title) VALUES(?1,'Other')",[project])?;
        create_epoch_in_tx(conn,project,"manual-rebuild",None)?;
        conn.execute("INSERT INTO tree_nodes(id,project_id,node_type,version,updated_at) VALUES(?1,?2,'scene',0,?3)",[scene,project,STAMP])?;
        Ok(())
    })
}

pub(super) fn project_answer(
    db: &Database,
    project: &str,
    scene: &str,
    event: &str,
    run: &str,
    p: &str,
) -> anyhow::Result<()> {
    let catalog = db.with_conn(|conn| {
        conn.execute("INSERT INTO events(id,project_id,title,note,version) VALUES(?1,?2,'B','N',2)",[event,project])?;
        conn.execute("INSERT INTO scene_events(event_id,scene_id) VALUES(?1,?2)",[event,scene])?;
        let data = |title: &str,version| json!({"eventData":{"id":event,"projectId":project,"title":title,"note":"N","version":version}}).to_string();
        conn.execute("INSERT INTO undo_journal(id,project_id,surface,entity_kind,entity_id,op_kind,before_json,after_json,base_version,result_version,created_at) VALUES
            (?1||'-create',?2,'manual','event',?1,'create',NULL,?3,0,1,?5),
            (?1||'-edit',?2,'manual','event',?1,'update',?3,?4,1,2,?5)",params![event,project,data("A",1),data("B",2),STAMP])?;
        load_live_chronicle_existing_events_catalog(conn,project)
    })?;
    let snapshot = test_candidate_snapshot_payload_for_scenes(project, &[scene], Some(&catalog));
    let mut payload = current_chronicle_candidate_payload(run, project, &catalog);
    payload.scope_json = json!({"sceneIds":[scene]});
    payload.snapshot_digest = Some(snapshot["snapshot"]["digest"].as_str().unwrap().into());
    create_run(db, payload)?;
    let output = test_candidate_snapshot_output(run, project, &snapshot);
    complete_candidate_task_with_artifact(
        db,
        run,
        "source.snapshot@1",
        "source.snapshot@1",
        snapshot,
        output,
    );
    db.with_conn(|conn| {
        Ok(conn.execute(
            "UPDATE narrative_extraction_runs SET status='completed',completed_at=?1 WHERE id=?2",
            [OLD, run],
        )?)
    })?;
    sealed_plan(db, project, run, &[proposal(p, p, &[scene], false)], p)?;
    same(db, p, "E2")
}

fn two_projects() -> anyhow::Result<Database> {
    let db = database()?;
    scene(&db, "s1")?;
    other_project(&db, SECOND, "s2")?;
    project_answer(&db, SECOND, "s2", "E2", "R2", "Q2")?;
    project_answer(&db, PROJECT, "s1", "E1", "R1", "Q1")?;
    Ok(db)
}

case!(project_answers, db, two_projects(), {
    let first = verify!(db,X,None,declaration_only:1);
    assert_eq!(first.pairs.len(), 0);
    inspect(
        &first,
        &[("E1", &["s1"])],
        &[],
        &[("s1", Confirmed)],
        &[("Q1", Rejected)],
        &[],
    );
    hints(&db, "Q1", &[])?;
    let expected = ReconcileCounts {
        matched_confirmed: 1,
        ..Default::default()
    };
    let second = check_project(&db, SECOND, expected.clone(), None, M)?;
    assert_eq!(summary(&db, SECOND)?, expected_json(expected, None, 0));
    inspect(
        &second,
        &[("E2", &["s2"])],
        &[],
        &[("s2", Confirmed)],
        &[("Q2", Rejected)],
        &[("Q2", "E2", Same)],
    );
});

case!(project_event_input, db, two_projects(), {
    let input = db.with_conn(|conn| read_input(conn, PROJECT))?;
    assert!(
        !input.events.iter().any(|e| e.event_id == "E2"),
        "{:?}",
        input.events
    );
    verify!(db,X,None,declaration_only:1);
});

case!(foreign_scene_link, db, basic(), {
    other_project(&db, SECOND, "s2")?;
    sql(
        &db,
        "UPDATE scene_events SET scene_id='s2' WHERE event_id='E'",
    )?;
    let input = verify!(db, ZERO, Some(NoBoundScene));
    inspect(&input, &[("E", &[])], &[], &[], &[], &[]);
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT 1 FROM scene_events WHERE event_id='E' AND scene_id='s2'",
            [],
            |_| Ok(()),
        )?)
    })?;
});

fn agent_event(db: &Database, id: &str, title: &str) -> anyhow::Result<()> {
    event(db, id, title, &[])?;
    db.with_conn(|conn| {
        assert_eq!(conn.execute("UPDATE undo_journal SET surface='in-app-agent' WHERE entity_id=?1 AND op_kind='create'",[id])?,1);
        Ok(())
    })
}

case!(hint_after_answer, db, database(), {
    scene(&db, "s1")?;
    agent_event(&db, "A", "B")?;
    run(&db, "R", &["s1"], OLD)?;
    plan(
        &db,
        "R",
        &[
            proposal("P", "B", &["s1"], false),
            proposal("Q", "B", &["s1"], true),
        ],
        None,
    )?;
    hints(&db, "Q", &[("A", &["same-title"])])?;
    different(&db, "Q", r#"["A"]"#)?;
    event(&db, "E", "B", &["s1"])?;
    let input = verify!(db,[0,0,2,0],None,candidate_pending:1,not_hand_made:1);
    inspect(
        &input,
        &[("E", &["s1"])],
        &["A"],
        &[("s1", Confirmed)],
        &[("P", Unreviewed), ("Q", Approved)],
        &[
            ("P", "A", Candidate),
            ("P", "E", Candidate),
            ("Q", "A", Different),
            ("Q", "E", Candidate),
        ],
    );
    hints(&db, "Q", &[("A", &["same-title"]), ("E", &["same-title"])])?;
});

fn approve_and_apply(db: &Database, p: &str, ids: Value) -> anyhow::Result<()> {
    enable_manual_apply_for_test(db);
    let revision: String = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT current_revision_id FROM narrative_proposals WHERE id=?1",
            [p],
            |r| r.get(0),
        )?)
    })?;
    narrative_extraction_append_human_decision(
        db,
        AppendDecisionPayload {
            run_id: "R".into(),
            project_id: PROJECT.into(),
            proposal_id: p.into(),
            revision_id: revision.clone(),
            decision: "approved".into(),
            decision_json: Some(
                json!({"probableDuplicateChoice":"create-as-new","differentEventIds":ids}),
            ),
            created_by: Some("test".into()),
        },
    )?;
    chronicle_apply_revisions::prepare_and_apply_revisions(db, PROJECT, "R", &[revision], "apply");
    Ok(())
}

fn applied_event(db: &Database, p: &str) -> anyhow::Result<String> {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT a.applied_entity_id FROM narrative_proposal_applications a
             JOIN narrative_proposals p ON p.id=a.proposal_id AND p.current_revision_id=a.revision_id
             JOIN narrative_proposal_decisions d ON d.proposal_id=p.id AND d.revision_id=a.revision_id
             WHERE p.id=?1 AND a.application_kind='normal' AND a.applied_entity_kind='event'
               AND d.actor_kind='human' AND d.decision='approved'
               AND json_extract(d.decision_json,'$.probableDuplicateChoice')='create-as-new'",
            [p],
            |r| r.get(0),
        )?)
    })
}

case!(applied_distinct_answer, db, database(), {
    scene(&db, "s1")?;
    agent_event(&db, "A", "Existing")?;
    run(&db, "R", &["s1"], OLD)?;
    sealed_plan(
        &db,
        PROJECT,
        "R",
        &[
            proposal("Q", "Existing", &["s1"], true),
            proposal("P", "B", &["s1"], false),
        ],
        "quote",
    )?;
    approve_and_apply(&db, "Q", json!(["A"]))?;
    event(&db, "E", "B", &["s1"])?;
    let input = verify!(db,[0,0,1,1],None,candidate_pending:1,not_hand_made:2);
    let f = applied_event(&db, "Q")?;
    inspect(
        &input,
        &[("E", &["s1"])],
        &["A", &f],
        &[("s1", Confirmed)],
        &[("P", Unreviewed), ("Q", Approved)],
        &[("P", "E", Candidate), ("Q", "A", Different)],
    );
});

case!(applied_new_choice, db, basic(), {
    sealed_plan(
        &db,
        PROJECT,
        "R",
        &[proposal("P", "B", &["s1"], false)],
        "quote",
    )?;
    hints(&db, "P", &[("E", &["same-title"])])?;
    approve_and_apply(&db, "P", json!([]))?;
    let input = verify!(db,X,None,declaration_only:1,not_hand_made:1);
    let f = applied_event(&db, "P")?;
    inspect(
        &input,
        &[("E", &["s1"])],
        &[&f],
        &[("s1", Confirmed)],
        &[("P", Approved)],
        &[],
    );
});

fn application(db: &Database, project: &str, p: &str, event: &str) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        assert_eq!(conn.execute("INSERT INTO narrative_apply_commits
            (id,project_id,run_id,proposal_set_id,request_id,plan_digest,status,created_at)
            SELECT ?1,?2,s.run_id,s.id,?1,'digest','applied',?3 FROM narrative_proposal_sets s
            JOIN narrative_proposals p ON p.proposal_set_id=s.id WHERE p.id=?1",[p,project,OLD])?,1);
        assert_eq!(conn.execute("INSERT INTO narrative_proposal_applications
            (id,commit_id,proposal_id,revision_id,applied_entity_kind,applied_entity_id,created_at,application_kind)
            SELECT ?1,?1,?1,id,'event',?2,?3,'normal' FROM narrative_proposal_revisions
            WHERE proposal_id=?1 AND revision_number=1",[p,event,OLD])?,1);
        conn.execute("INSERT INTO narrative_application_contributions
            (id,project_id,application_id,commit_id,proposal_id,revision_id,target_object_identity,field_path,target_state,created_at)
            SELECT id,?2,id,commit_id,proposal_id,revision_id,applied_entity_id,'title','unchanged',created_at
            FROM narrative_proposal_applications WHERE id=?1",[p,project])?;
        Ok(())
    })
}

case!(compensated_application, db, with_p("B", false, false), {
    decision(&db, "P", "approved", "{}")?;
    application(&db, PROJECT, "P", "F")?;
    sql(&db,"INSERT INTO narrative_proposal_applications
        (id,commit_id,proposal_id,revision_id,applied_entity_kind,applied_entity_id,created_at,application_kind,compensates_application_id)
        SELECT 'undo',commit_id,proposal_id,revision_id,'event',applied_entity_id,'2026-12-01T10:00:01Z','compensation',id
        FROM narrative_proposal_applications WHERE id='P'")?;
    let input = verify!(db,X,None,declaration_only:1);
    basic_input(&input, &[("P", Approved)], &[]);
    hints(&db, "P", &[("E", &["same-title"])])?;
});

case!(
    earlier_revision_application,
    db,
    with_p("Earlier", false, false),
    {
        decision(&db, "P", "approved", "{}")?;
        application(&db, PROJECT, "P", "F")?;
        sql(
            &db,
            "INSERT INTO events(id,project_id,title) VALUES('F','project-1','Earlier')",
        )?;
        revise(&db, "B")?;
        let input = verify!(db,X,None,declaration_only:1,not_hand_made:1);
        inspect(
            &input,
            &[("E", &["s1"])],
            &["F"],
            &[("s1", Confirmed)],
            &[("P", Approved)],
            &[],
        );
        hints(&db, "P", &[("E", &["same-title"])])?;
    }
);

case!(foreign_commit, db, with_p("Earlier", false, false), {
    other_project(&db, SECOND, "s2")?;
    application(&db, SECOND, "P", "F")?;
    revise(&db, "B")?;
    let input = verify!(db,C,None,candidate_pending:1);
    basic_input(&input, &[("P", Unreviewed)], &[("P", "E", Candidate)]);
    hints(&db, "P", &[("E", &["same-title"])])?;
});

case!(two_same_answers, db, basic(), {
    plan(
        &db,
        "R",
        &[
            proposal("P1", "First", &["s1"], false),
            proposal("P2", "Second", &["s1"], false),
        ],
        None,
    )?;
    same(&db, "P1", "E")?;
    same(&db, "P2", "E")?;
    let input = verify!(db,[2,0,0,0],None,matched_confirmed:1);
    basic_input(
        &input,
        &[("P1", Rejected), ("P2", Rejected)],
        &[("P1", "E", Same), ("P2", "E", Same)],
    );
});

case!(previous_answer_hint, db, basic(), {
    sealed_plan(
        &db,
        PROJECT,
        "R",
        &[proposal("Q", "Earlier", &["s1"], true)],
        "shared",
    )?;
    same(&db, "Q", "E")?;
    run(&db, "next", &["s1"], NEW)?;
    sealed_plan(
        &db,
        PROJECT,
        "next",
        &[proposal("P", "Current", &["s1"], false)],
        "shared",
    )?;
    let input = verify!(db,C,None,candidate_pending:1);
    basic_input(&input, &[("P", Unreviewed)], &[("P", "E", Candidate)]);
    hints(&db, "P", &[("E", &["previously-same"])])?;
});

case!(ranked_hints, db, database(), {
    scene(&db, "s1")?;
    event(&db, "E1", "Title", &[])?;
    event(&db, "E4", "Fourth", &["s1"])?;
    run(&db, "prior", &["s1"], OLD)?;
    sealed_plan(
        &db,
        PROJECT,
        "prior",
        &[
            proposal("Q", "Earlier", &["s1"], true),
            proposal("I2", "Second", &["s1"], false),
            proposal("I3", "Third", &["s1"], false),
        ],
        "shared",
    )?;
    same(&db, "Q", "E4")?;
    for (p, e, title) in [("I2", "E2", "Second"), ("I3", "E3", "Third")] {
        decision(&db, p, "approved", "{}")?;
        application(&db, PROJECT, p, e)?;
        db.with_conn(|c| {
            Ok(c.execute(
                "INSERT INTO events(id,project_id,title) VALUES(?1,?2,?3)",
                [e, PROJECT, title],
            )?)
        })?;
    }
    run(&db, "R", &["s1"], NEW)?;
    sealed_plan(
        &db,
        PROJECT,
        "R",
        &[proposal("P", "Title", &["s1"], false)],
        "shared",
    )?;
    let input = verify!(db,C,Some(NoBoundScene),not_hand_made:2,candidate_pending:1);
    inspect(
        &input,
        &[("E1", &[]), ("E4", &["s1"])],
        &["E2", "E3"],
        &[("s1", Confirmed)],
        &[("P", Unreviewed)],
        &[
            ("P", "E4", Candidate),
            ("P", "E2", Candidate),
            ("P", "E3", Candidate),
        ],
    );
    hints(
        &db,
        "P",
        &[
            ("E4", &["previously-same"]),
            ("E2", &["same-quote"]),
            ("E3", &["same-quote"]),
        ],
    )?;
});

fn newer_plan(title: &str) -> anyhow::Result<Database> {
    let db = basic()?;
    plan(&db, "R", &[proposal("Q", "Earlier", &["s1"], true)], None)?;
    same(&db, "Q", "E")?;
    run(&db, "next", &["s1"], NEW)?;
    plan(&db, "next", &[proposal("P", title, &["s1"], false)], None)?;
    Ok(db)
}

case!(new_run_with_hint, db, newer_plan("B"), {
    let input = verify!(db,C,None,candidate_pending:1);
    basic_input(&input, &[("P", Unreviewed)], &[("P", "E", Candidate)]);
    hints(&db, "P", &[("E", &["same-title"])])?;
});

case!(new_run_without_hint, db, newer_plan("Other"), {
    let input = verify!(db,X,None,declaration_only:1);
    basic_input(&input, &[("P", Unreviewed)], &[]);
    hints(&db, "P", &[])?;
});

case!(new_run_with_open_scene, db, newer_plan("Other"), {
    scene(&db, "s2")?;
    sql(
        &db,
        "INSERT INTO scene_events(event_id,scene_id) VALUES('E','s2')",
    )?;
    run(&db, "open", &["s2"], NEW)?;
    sql(
        &db,
        "UPDATE narrative_extraction_runs SET status='running',completed_at=NULL WHERE id='open'",
    )?;
    let input = verify!(db, X, Some(Scene(RunNotCompleted)));
    inspect(
        &input,
        &[("E", &["s1", "s2"])],
        &[],
        &[("s1", Confirmed), ("s2", NotConfirmed(RunNotCompleted))],
        &[("P", Unreviewed)],
        &[],
    );
    hints(&db, "P", &[])?;
});

fn check_omitted_event(db: &Database, run: &str) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        let existing: String = conn.query_row(
            "SELECT json_extract(payload_json, '$.alreadySatisfied[0].existingRef')
             FROM narrative_extraction_artifacts
             WHERE run_id=?1 AND artifact_kind='chronicle.proposal-plan@1'",
            [run],
            |row| row.get(0),
        )?;
        assert_eq!(existing, "E");
        Ok(())
    })
}

fn independent_proposal() -> anyhow::Result<Database> {
    let db = basic()?;
    scene(&db, "s3")?;
    run(&db, "other", &["s3"], NEW)?;
    plan(
        &db,
        "other",
        &[proposal("P_s", "Independent", &["s3"], false)],
        Some("E"),
    )?;
    check_omitted_event(&db, "other")?;
    Ok(db)
}

fn independent_scene(db: &Database) -> anyhow::Result<()> {
    hints(db, "P_s", &[])?;
    // 結び付きのない根拠場面は scenes に出ないため、件数を調べた後にリンクして確かめる。
    sql(
        db,
        "INSERT INTO scene_events(event_id,scene_id) VALUES('E','s3')",
    )?;
    let input = db.with_conn(|conn| read_input(conn, PROJECT))?;
    assert!(input.scenes.contains(&SceneInput {
        scene_id: "s3".into(),
        extraction: Confirmed
    }));
    Ok(())
}

case!(omitted_and_independent, db, independent_proposal(), {
    let input = verify!(db,X,None,declaration_only:1);
    basic_input(&input, &[("P_s", Unreviewed)], &[]);
    independent_scene(&db)?;
});

case!(omitted_and_answered, db, independent_proposal(), {
    same(&db, "P_s", "E")?;
    let input = verify!(db,M,None,matched_confirmed:1);
    basic_input(&input, &[("P_s", Rejected)], &[("P_s", "E", Same)]);
    independent_scene(&db)?;
});

case!(omitted_only, db, basic(), {
    plan(&db, "R", &[], Some("E"))?;
    check_omitted_event(&db, "R")?;
    let input = verify!(db,ZERO,None,declaration_only:1);
    basic_input(&input, &[], &[]);
});

case!(omitted_in_open_run, db, basic(), {
    plan(
        &db,
        "R",
        &[proposal("P_s", "Independent", &["s1"], false)],
        Some("E"),
    )?;
    sql(
        &db,
        "UPDATE narrative_extraction_runs SET status='running',completed_at=NULL",
    )?;
    check_omitted_event(&db, "R")?;
    let input = verify!(db, ZERO, Some(Scene(RunNotCompleted)));
    inspect(
        &input,
        &[("E", &["s1"])],
        &[],
        &[("s1", NotConfirmed(RunNotCompleted))],
        &[],
        &[],
    );
});

fn bound_answer(db: &Database) -> anyhow::Result<String> {
    let set = plan(
        db,
        "R",
        &[proposal("P", "Independent", &["s1"], false)],
        None,
    )?;
    same(db, "P", "E")?;
    Ok(set)
}

fn binding_error(db: &Database, set: &str) -> anyhow::Result<anyhow::Error> {
    let input = verify!(db,ZERO,None,declaration_only:1);
    basic_input(&input, &[], &[]);
    db.with_conn(|conn| {
        Ok(load_current_chronicle_proposal_matches(conn, PROJECT, "R", set).unwrap_err())
    })
}

case!(multiple_sets, db, basic(), {
    let set = bound_answer(&db)?;
    sql(&db,"INSERT INTO narrative_proposal_sets(id,run_id,project_id,set_kind,created_at,updated_at)
        SELECT 'extra',run_id,project_id,set_kind,created_at,updated_at FROM narrative_proposal_sets WHERE run_id='R'")?;
    assert!(binding_error(&db, &set)?
        .to_string()
        .contains("exactly one ProposalSet"));
});

case!(stored_set_id, db, basic(), {
    let derived = bound_answer(&db)?;
    sql(&db,"UPDATE narrative_proposal_sets SET id='other'; UPDATE narrative_proposals SET proposal_set_id='other'")?;
    assert_ne!(derived, "other");
    let error = binding_error(&db, "other")?;
    assert!(matches!(
        error.downcast_ref::<rusqlite::Error>(),
        Some(rusqlite::Error::QueryReturnedNoRows)
    ));
});

case!(absent_plan_artifact, db, basic(), {
    let set = bound_answer(&db)?;
    sql(&db,"DELETE FROM narrative_extraction_artifacts WHERE artifact_kind='chronicle.proposal-plan@1'")?;
    assert!(binding_error(&db, &set)?
        .to_string()
        .contains("exactly one durable proposal-plan artifact"));
});

case!(plan_task_owner, db, basic(), {
    let set = bound_answer(&db)?;
    scene(&db, "s2")?;
    run(&db, "other", &["s2"], NEW)?;
    sql(&db,"UPDATE narrative_extraction_tasks SET run_id='other' WHERE id=(SELECT task_id
        FROM narrative_extraction_artifacts WHERE run_id='R' AND artifact_kind='chronicle.proposal-plan@1')")?;
    let error = binding_error(&db, &set)?;
    assert!(matches!(
        error.downcast_ref::<rusqlite::Error>(),
        Some(rusqlite::Error::QueryReturnedNoRows)
    ));
});

fn siblings() -> anyhow::Result<Database> {
    let db = database()?;
    scene(&db, "s1")?;
    event(&db, "E", "B", &["s1"])?;
    event(&db, "F", "Sibling", &["s1"])?;
    run(&db, "R", &["s1"], OLD)?;
    Ok(db)
}

fn sibling_plan(db: &Database) -> anyhow::Result<String> {
    plan(
        db,
        "R",
        &[
            proposal("P", "Other", &["s1"], false),
            proposal("P_Y", "Sibling", &["s1"], false),
        ],
        None,
    )
}

fn sibling_candidate(db: &Database) -> anyhow::Result<()> {
    let input = verify!(db,C,None,declaration_only:1,candidate_pending:1);
    inspect(
        &input,
        &[("E", &["s1"]), ("F", &["s1"])],
        &[],
        &[("s1", Confirmed)],
        &[("P_Y", Unreviewed)],
        &[("P_Y", "F", Candidate)],
    );
    hints(db, "P_Y", &[("F", &["same-title"])])
}

fn current_envelope(db: &Database, raw: &str) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        assert_eq!(conn.execute("INSERT INTO narrative_proposal_revisions
            (id,proposal_id,revision_number,payload_json,reconciliation_envelope_json,created_at,created_by)
            SELECT 'second','P',2,payload_json,?1,?2,'test' FROM narrative_proposals WHERE id='P'",[raw,NEW])?,1);
        conn.execute("UPDATE narrative_proposals SET current_revision_id='second' WHERE id='P'",[])?;
        Ok(())
    })?;
    same(db, "P", "E")
}

case!(malformed_current_envelope, db, siblings(), {
    sibling_plan(&db)?;
    current_envelope(&db, "{")?;
    sibling_candidate(&db)?;
});

case!(malformed_initial_envelope, db, siblings(), {
    let set = sibling_plan(&db)?;
    sql(&db,"DELETE FROM narrative_proposal_revisions WHERE proposal_id='P' AND revision_number=1;
        INSERT INTO narrative_proposal_revisions(id,proposal_id,revision_number,payload_json,reconciliation_envelope_json,created_at,created_by)
        SELECT current_revision_id,id,1,payload_json,'{',created_at,'test' FROM narrative_proposals WHERE id='P'")?;
    same(&db, "P", "E")?;
    let input = verify!(db,ZERO,None,declaration_only:2);
    inspect(
        &input,
        &[("E", &["s1"]), ("F", &["s1"])],
        &[],
        &[("s1", Confirmed)],
        &[],
        &[],
    );
    hints(&db, "P_Y", &[("F", &["same-title"])])?;
    db.with_conn(|conn| {
        let error = load_current_chronicle_proposal_matches(conn, PROJECT, "R", &set).unwrap_err();
        assert!(
            error.to_string().contains("Envelope is malformed"),
            "{error}"
        );
        Ok(())
    })?;
});

case!(proposal_outside_plan, db, siblings(), {
    let set = plan(
        &db,
        "R",
        &[proposal("P_Y", "Sibling", &["s1"], false)],
        None,
    )?;
    // 計画の束縛は初版を使う。追加する提案には現行の第 2 版だけを置く。
    sql(&db,"INSERT INTO narrative_proposals(id,proposal_set_id,proposal_key,kind,payload_json,current_revision_id,created_at,updated_at)
        SELECT 'P',proposal_set_id,'outside',kind,json_set(payload_json,'$.title','Other','$.eventId','new:P'),'second',created_at,updated_at
        FROM narrative_proposals WHERE id='P_Y'")?;
    current_envelope(
        &db,
        r#"{"effectiveMaterialBasis":{"evidenceSet":[{"sourceKey":"project:scene:s1","quoteDigest":"quote:P"}]}}"#,
    )?;
    sibling_candidate(&db)?;
    db.with_conn(|conn| {
        let map = load_current_chronicle_proposal_matches(conn, PROJECT, "R", &set)?;
        assert_eq!(map.len(), 1);
        assert!(map.contains_key("new:P_Y:0"));
        assert!(!map.contains_key("outside"));
        Ok(())
    })?;
});

case!(mixed_evidence_entries, db, with_p("Other", false, false), {
    current_envelope(
        &db,
        r#"{"effectiveMaterialBasis":{"evidenceSet":[{"sourceKey":42},{"sourceKey":"project:scene:s1","quoteDigest":"quote:P"}]}}"#,
    )?;
    let input = verify!(db,M,None,matched_confirmed:1);
    basic_input(&input, &[("P", Rejected)], &[("P", "E", Same)]);
});

fn local_document(with_second: bool) -> anyhow::Result<Database> {
    let db = database()?;
    scene(&db, "s1")?;
    scene(&db, "s2")?;
    event(&db, "E1", "First", &["s1"])?;
    event(&db, "E2", "Second", &["s2"])?;
    run(&db, "R", &["s1", "s2"], OLD)?;
    let mut entries = vec![proposal("P_A", "One", &["s1"], false)];
    if with_second {
        entries.push(proposal("P_B", "Two", &["s2"], false));
    }
    plan(&db, "R", &entries, None)?;
    same(&db, "P_A", "E1")?;
    if with_second {
        same(&db, "P_B", "E2")?;
    }
    snapshot(&db, "R", |s| {
        assert_eq!(s["documents"][1]["sourceKey"], "project:scene:s2");
        s["documents"][1]["origin"]["projectId"] = json!(SECOND);
    })?;
    Ok(db)
}

case!(independent_scene_answers, db, local_document(true), {
    let input = verify!(db,[2,0,0,0],None,matched_confirmed:1,matched_not_confirmed:1);
    inspect(
        &input,
        &[("E1", &["s1"]), ("E2", &["s2"])],
        &[],
        &[("s1", Confirmed), ("s2", NotConfirmed(Unknown))],
        &[("P_A", Rejected), ("P_B", Rejected)],
        &[("P_A", "E1", Same), ("P_B", "E2", Same)],
    );
    hints(&db, "P_A", &[])?;
    hints(&db, "P_B", &[])?;
});

case!(
    independent_scene_without_answer,
    db,
    local_document(false),
    {
        let input = verify!(db,M,Some(Scene(Unknown)),matched_confirmed:1);
        inspect(
            &input,
            &[("E1", &["s1"]), ("E2", &["s2"])],
            &[],
            &[("s1", Confirmed), ("s2", NotConfirmed(Unknown))],
            &[("P_A", Rejected)],
            &[("P_A", "E1", Same)],
        );
        hints(&db, "P_A", &[])?;
    }
);

case!(same_with_another_hint, db, database(), {
    scene(&db, "s1")?;
    event(&db, "E1", "B", &["s1"])?;
    event(&db, "E2", "B", &["s1"])?;
    run(&db, "R", &["s1"], OLD)?;
    plan(&db, "R", &[proposal("P", "B", &["s1"], true)], None)?;
    same(&db, "P", "E1")?;
    let input = verify!(@titles 1,db,M,None,matched_confirmed:1,candidate_pending:1);
    inspect(
        &input,
        &[("E1", &["s1"]), ("E2", &["s1"])],
        &[],
        &[("s1", Confirmed)],
        &[("P", Rejected)],
        &[("P", "E1", Same), ("P", "E2", Candidate)],
    );
    hints(
        &db,
        "P",
        &[("E1", &["same-title"]), ("E2", &["same-title"])],
    )?;
});

fn title_hint(db: &Database, state: ProposalState) -> anyhow::Result<()> {
    let input = verify!(db,C,None,candidate_pending:1);
    basic_input(&input, &[("P", state)], &[("P", "E", Candidate)]);
    hints(db, "P", &[("E", &["same-title"])])
}

fn closed_choice(db: &Database) -> anyhow::Result<()> {
    let input = verify!(db,X,None,declaration_only:1);
    basic_input(&input, &[("P", Approved)], &[]);
    hints(db, "P", &[("E", &["same-title"])])
}

case!(new_choice_without_match, db, with_p("B", false, false), {
    decision(
        &db,
        "P",
        "approved",
        r#"{"probableDuplicateChoice":"create-as-new"}"#,
    )?;
    closed_choice(&db)?;
});

case!(probable_without_choice, db, with_p("B", true, false), {
    title_hint(&db, Unreviewed)?;
});

case!(
    edited_title_without_choice,
    db,
    with_p("Other", false, false),
    {
        revise(&db, "B")?;
        title_hint(&db, Unreviewed)?;
    }
);

case!(
    edited_title_with_choice,
    db,
    with_p("Other", false, false),
    {
        revise(&db, "B")?;
        different(&db, "P", "[]")?;
        closed_choice(&db)?;
    }
);

case!(empty_difference, db, with_p("B", true, false), {
    different(&db, "P", "[]")?;
    title_hint(&db, Approved)?;
    // none の対照では、有効な空配列だけが候補を閉じる。
    let control = with_p("B", false, false)?;
    different(&control, "P", "[]")?;
    closed_choice(&control)?;
});

case!(duplicate_difference, db, with_p("B", true, false), {
    different(&db, "P", r#"["E","E"]"#)?;
    title_hint(&db, Approved)?;
    let control = with_p("B", false, false)?;
    different(&control, "P", r#"["E","E"]"#)?;
    title_hint(&control, Approved)?;
});

case!(four_differences, db, with_p("B", true, false), {
    different(&db, "P", r#"["E","A","B","C"]"#)?;
    title_hint(&db, Approved)?;
});

case!(latest_on_another_revision, db, with_p("B", true, false), {
    revise(&db, "B")?;
    same(&db, "P", "E")?;
    sql(
        &db,
        r#"INSERT INTO narrative_proposal_decisions(id,proposal_id,revision_id,decision,decision_json,created_by,created_at,actor_kind)
        SELECT 'later','P',id,'approved','{"probableDuplicateChoice":"create-as-new","differentEventIds":["E"]}',
        'test','2026-12-01T10:00:01Z','human' FROM narrative_proposal_revisions WHERE proposal_id='P' AND revision_number=1"#,
    )?;
    let input = verify!(@titles 1,db,M,None,matched_confirmed:1);
    basic_input(&input, &[("P", Rejected)], &[("P", "E", Same)]);
    hints(&db, "P", &[("E", &["same-title"])])?;
});

fn later_answer(db: &Database, actor: &str, status: &str, raw: &str) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        assert_eq!(conn.execute("INSERT INTO narrative_proposal_decisions(id,proposal_id,revision_id,decision,decision_json,created_by,created_at,actor_kind)
            SELECT '1','P',current_revision_id,?1,?2,'test',?3,?4 FROM narrative_proposals WHERE id='P'",[status,raw,NEW,actor])?,1);
        Ok(())
    })
}

fn no_answer(db: &Database) -> anyhow::Result<()> {
    let input = verify!(db,X,None,declaration_only:1);
    basic_input(&input, &[("P", Rejected)], &[]);
    hints(db, "P", &[])
}

case!(latest_actor, db, with_p("Other", false, true), {
    later_answer(
        &db,
        "ai",
        "rejected",
        r#"{"probableDuplicateChoice":"skip-as-same","existingEventId":"E"}"#,
    )?;
    no_answer(&db)?;
});

case!(latest_status, db, with_p("Other", false, true), {
    later_answer(
        &db,
        "human",
        "approved",
        r#"{"probableDuplicateChoice":"create-as-new","differentEventIds":["E"]}"#,
    )?;
    no_answer(&db)?;
    let control = with_p("Other", false, true)?;
    later_answer(
        &control,
        "human",
        "approved",
        r#"{"probableDuplicateChoice":"skip-as-same","existingEventId":"E"}"#,
    )?;
    no_answer(&control)?;
});

case!(latest_json, db, with_p("Other", false, true), {
    later_answer(&db, "human", "rejected", "{")?;
    no_answer(&db)?;
});

case!(both_answer_fields, db, with_p("Other", false, false), {
    decision(
        &db,
        "P",
        "rejected",
        r#"{"probableDuplicateChoice":"skip-as-same","existingEventId":"E","differentEventIds":["E"]}"#,
    )?;
    no_answer(&db)?;
});

case!(answer_field_types, db, with_p("Other", false, false), {
    decision(
        &db,
        "P",
        "rejected",
        r#"{"probableDuplicateChoice":"skip-as-same","existingEventId":["E"]}"#,
    )?;
    no_answer(&db)?;
    let other = with_p("Other", false, false)?;
    different(&other, "P", r#""E""#)?;
    let input = verify!(other,X,None,declaration_only:1);
    basic_input(&input, &[("P", Approved)], &[]);
    let control = with_p("B", false, false)?;
    different(&control, "P", r#""E""#)?;
    title_hint(&control, Approved)?;
});

case!(
    two_decisions_on_revision,
    db,
    with_p("Other", false, true),
    {
        agent_event(&db, "E2", "Second")?;
        sql(
            &db,
            "UPDATE narrative_proposal_decisions SET id='2' WHERE id='P-answer'",
        )?;
        later_answer(
            &db,
            "human",
            "rejected",
            r#"{"probableDuplicateChoice":"skip-as-same","existingEventId":"E2"}"#,
        )?;
        let input = verify!(db,[0,1,0,0],None,declaration_only:1,not_hand_made:1);
        inspect(
            &input,
            &[("E", &["s1"])],
            &["E2"],
            &[("s1", Confirmed)],
            &[("P", Rejected)],
            &[("P", "E2", Same)],
        );
    }
);
