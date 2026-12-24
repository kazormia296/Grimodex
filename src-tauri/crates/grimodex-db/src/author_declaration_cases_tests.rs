use super::*;
use FieldMark::{AuthorChanged, NotChanged};
use NotComparableReason::{NoBoundScene, Scene};
use NotConfirmedReason::*;

mod guard {
    include!("author_declaration_guard_tests.rs");
}

const OLD: &str = "2026-12-01T10:00:00Z";
const NEW: &str = "2026-12-01T10:00:01Z";
const ZERO: [usize; 4] = [0; 4];
const M: [usize; 4] = [1, 0, 0, 0];
const C: [usize; 4] = [0, 0, 1, 0];
const X: [usize; 4] = [0, 0, 0, 1];

fn sql(db: &Database, statement: &str) -> anyhow::Result<()> {
    db.with_conn(|c| Ok(c.execute_batch(statement)?))
}
fn basic() -> anyhow::Result<Database> {
    let db = database()?;
    scene(&db, "s1")?;
    event(&db, "E", "B", &["s1"])?;
    run(&db, "R", &["s1"], OLD)?;
    Ok(db)
}
fn check_project(
    db: &Database,
    project: &str,
    mut expected: ReconcileCounts,
    reason: Option<NotComparableReason>,
    [m, s, c, x]: [usize; 4],
) -> anyhow::Result<WorkInput> {
    expected.not_comparable = usize::from(reason.is_some());
    expected.not_comparable_by_reason = NotComparableReason::all()
        .map(|r| (r, usize::from(reason == Some(r))))
        .into();
    expected.proposals_matched = m;
    expected.proposals_same_as_uncounted = s;
    expected.proposals_candidate_pending = c;
    expected.proposals_extraction_only = x;
    let input = db.with_conn(|conn| read_input(conn, project))?;
    assert_eq!(reconcile_work(&input).counts, expected);
    let dto = summary(db, project)?;
    assert_eq!(dto.as_object().unwrap().len(), 17);
    text::counts(&dto);
    assert_eq!(dto["notComparableByReason"].as_object().unwrap().len(), 6);
    Ok(input)
}
macro_rules! check {
    ($db:expr,$proposals:expr, $reason:expr $(,$field:ident:$n:expr)* $(,)?) => {
        check_project(&$db,PROJECT,ReconcileCounts{$($field:$n,)* ..Default::default()},$reason,$proposals)?
    };
}
macro_rules! case {
    ($name:ident, $db:ident, $prepare:expr, $body:block) => {
        #[test]
        fn $name() -> anyhow::Result<()> {
            let $db=$prepare?;
            $body
            Ok(())
        }
    };
}
fn proposal<'a>(
    id: &'a str,
    title: &'a str,
    scenes: &'a [&'a str],
    probable: bool,
) -> Proposal<'a> {
    Proposal {
        id,
        title,
        scenes,
        probable,
    }
}
fn decision(db: &Database, p: &str, status: &str, raw: &str) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        conn.execute("UPDATE narrative_proposals SET status=?1 WHERE id=?2",[status,p])?;
        assert_eq!(conn.execute("INSERT INTO narrative_proposal_decisions(id,proposal_id,revision_id,decision,decision_json,created_by,created_at,actor_kind)
        SELECT ?1||'-answer',?1,current_revision_id,?2,?3,'test',?4,'human' FROM narrative_proposals WHERE id=?1",[p,status,raw,OLD])?,1);
        Ok(())
    })
}
fn same(db: &Database, p: &str, e: &str) -> anyhow::Result<()> {
    decision(
        db,
        p,
        "rejected",
        &json!({"probableDuplicateChoice":"skip-as-same","existingEventId":e}).to_string(),
    )
}
fn different(db: &Database, p: &str, ids: &str) -> anyhow::Result<()> {
    decision(
        db,
        p,
        "approved",
        &format!(r#"{{"probableDuplicateChoice":"create-as-new","differentEventIds":{ids}}}"#),
    )
}
fn with_p(title: &str, probable: bool, matched: bool) -> anyhow::Result<Database> {
    let db = basic()?;
    plan(&db, "R", &[proposal("P", title, &["s1"], probable)], None)?;
    if matched {
        same(&db, "P", "E")?;
    }
    Ok(db)
}
fn revise(db: &Database, title: &str) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        conn.execute("INSERT INTO narrative_proposal_revisions(id,proposal_id,revision_number,payload_json,reconciliation_envelope_json,created_at,created_by)
         SELECT 'revised','P',2,json_set(payload_json,'$.title',?1),reconciliation_envelope_json,?2,'test'
         FROM narrative_proposal_revisions WHERE proposal_id='P' AND revision_number=1",[title,NEW])?;
        conn.execute("UPDATE narrative_proposals SET current_revision_id='revised' WHERE id='P'",[])?;
        Ok(())
    })
}
fn snapshot(db: &Database, run: &str, change: impl FnOnce(&mut Value)) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        let mut payload=load_verified_chronicle_snapshot_payload(conn,run)?;
        change(&mut payload["snapshot"]);
        conn.execute("UPDATE narrative_extraction_artifacts SET payload_json=?1,payload_digest=?2 WHERE run_id=?3 AND artifact_kind='source.snapshot@1'",params![payload.to_string(),canonical_json_digest(&payload)?,run])?;
        assert_eq!(load_verified_chronicle_snapshot_payload(conn,run)?,payload);
        Ok(())
    })
}

mod scenes {
    include!("author_declaration_scene_tests.rs");
}

mod journal {
    include!("author_declaration_journal_tests.rs");
}

case!(basic_declaration, db, basic(), {
    let input = check!(db,ZERO,None,declaration_only:1);
    assert_eq!(
        (input.events[0].title, input.events[0].note),
        (AuthorChanged, NotChanged)
    );
});
case!(s1_answer, db, with_p("Other", false, true), {
    check!(db,M,None,matched_confirmed:1);
});
case!(s3_title, db, with_p("B", false, false), {
    check!(db,C,None,candidate_pending:1);
});
case!(s3_other_choice, db, database(), {
    scene(&db, "s1")?;
    event(&db, "E", "B", &["s1"])?;
    event(&db, "A", "Other", &[])?;
    run(&db, "R", &["s1"], OLD)?;
    sql(
        &db,
        "UPDATE undo_journal SET surface='in-app-agent' WHERE entity_id='A' AND op_kind='create'",
    )?;
    plan(
        &db,
        "R",
        &[
            proposal("P", "B", &["s1"], false),
            proposal("Q", "B", &["s1"], true),
        ],
        None,
    )?;
    different(&db, "Q", r#"["A"]"#)?;
    let input = check!(db,[0,0,2,0],None,candidate_pending:1,not_hand_made:1);
    for (event, relation) in [
        ("A", PairRelation::Different),
        ("E", PairRelation::Candidate),
    ] {
        assert!(input.pairs.contains(&PairInput {
            event_id: event.into(),
            proposal_id: "Q".into(),
            relation
        }));
    }
});
case!(s4_status_only, db, basic(), {
    sql(&db, "UPDATE narrative_extraction_runs SET status='running'")?;
    check!(db, ZERO, Some(Scene(RunNotCompleted)));
});
case!(s5_deleted_scene, db, basic(), {
    sql(&db, "DELETE FROM tree_nodes WHERE id='s1'")?;
    check!(db, ZERO, Some(NoBoundScene));
});
case!(s5_without_link, db, basic(), {
    sql(&db, "DELETE FROM tree_nodes WHERE id='s1'")?;
    scene(&db, "s3")?;
    run(&db, "next", &["s3"], NEW)?;
    plan(&db, "next", &[proposal("P", "Other", &["s3"], false)], None)?;
    same(&db, "P", "E")?;
    assert!(check!(db,M,None,matched_not_confirmed:1).scenes.is_empty());
});
case!(s8_archived_only, db, with_p("Other", false, true), {
    scene(&db, "s2")?;
    run(&db, "next", &["s2"], NEW)?;
    sql(&db,"INSERT INTO scene_events(scene_id,event_id) VALUES('s2','E');UPDATE tree_nodes SET archived_at=1 WHERE id='s2'")?;
    check!(db,M,None,matched_not_confirmed:1);
});
case!(s9_scene_order, db, basic(), {
    scene(&db, "s2")?;
    sql(&db,"UPDATE narrative_extraction_runs SET status='running'; INSERT INTO scene_events(scene_id,event_id) VALUES('s2','E')")?;
    check!(db, ZERO, Some(Scene(RunNotCompleted)));
    sql(&db,"DELETE FROM scene_events WHERE scene_id='s1'; INSERT INTO scene_events(scene_id,event_id) VALUES('s1','E')")?;
    check!(db, ZERO, Some(Scene(RunNotCompleted)));
});
case!(previous_revision_only, db, with_p("B", false, false), {
    revise(&db, "Other")?;
    check!(db,X,None,declaration_only:1);
});
case!(document_not_unique, db, basic(), {
    snapshot(&db, "R", |s| {
        let docs = s["documents"].as_array_mut().unwrap();
        docs.push(docs[0].clone());
    })?;
    check!(db, ZERO, Some(Scene(SceneNotInSnapshot)));
});
case!(different_lone_surrogate, db, with_p("B", true, false), {
    different(&db, "P", r#"["E","\ud800"]"#)?;
    let input = check!(db,X,None,declaration_only:1);
    assert_eq!(
        input.pairs,
        [PairInput {
            event_id: "E".into(),
            proposal_id: "P".into(),
            relation: PairRelation::Different
        }]
    );
});

mod answers {
    include!("author_declaration_answer_tests.rs");
}
