use super::*;
use crate::narrative_extraction::{
    author_declaration_reconcile::*,
    author_declaration_summary::{read_input, summary},
    create_epoch_in_tx,
};
use crate::project_snapshots::{
    apply_project_snapshot_restore, build_canonical_restore_plan, create_project_snapshot,
    ApplyProjectSnapshotRestorePayload, CreateProjectSnapshotPayload, RestoreScope,
};

const PROJECT: &str = "project-1";
const STAMP: &str = "2026-08-26T00:00:00.000Z";

mod fixtures {
    include!("author_declaration_fixtures_tests.rs");
}
use fixtures::*;

mod cases {
    include!("author_declaration_cases_tests.rs");
}

fn database() -> anyhow::Result<Database> {
    let db = current_schema_full_db();
    db.with_conn(|conn| {
        Database::record_c2zc_cutover_marker(conn, STAMP)?;
        create_epoch_in_tx(conn, PROJECT, "manual-rebuild", None)?;
        Ok(())
    })?;
    Ok(db)
}

fn capture(db: &Database) -> anyhow::Result<()> {
    create_project_snapshot(
        db,
        CreateProjectSnapshotPayload {
            project_id: PROJECT.into(),
            snapshot_id: "saved".into(),
            name: "saved".into(),
            created_at: STAMP.into(),
            description: None,
            tree_rows: vec![],
            codex_rows: vec![],
            snippet_rows: vec![],
            version_ids: vec![],
        },
    )
}

fn restore(db: &Database, scope: RestoreScope) -> anyhow::Result<()> {
    let inserts = db.with_conn(|conn| {
        Ok(build_canonical_restore_plan(conn, PROJECT, "saved", &HashSet::from([scope]))?.inserts)
    })?;
    let result = apply_project_snapshot_restore(
        db,
        ApplyProjectSnapshotRestorePayload {
            project_id: PROJECT.into(),
            snapshot_id: "saved".into(),
            session_id: "test".into(),
            request_id: "apply".into(),
            scopes: vec![scope],
            inserts,
        },
    )?;
    assert!(!result.no_op, "{scope:?}");
    db.with_conn(|conn| {
        let epoch = get_current_epoch(conn, PROJECT)?.unwrap();
        assert_eq!((epoch.epoch_number, epoch.reason.as_str()), (1, "restore"));
        let markers: i64 = conn.query_row(
            "SELECT COUNT(*) FROM narrative_change_transactions t JOIN narrative_change_events m
             ON m.project_id=t.project_id AND m.transaction_id=t.id
             AND m.canonical_sequence=t.source_change_event_sequence
             WHERE t.project_id=?1 AND t.origin='restore' AND t.source_domain='project.snapshot.restore'
             AND json_extract(m.object_key_json,'$.kind')='project'
             AND json_extract(m.structural_impact_json,'$.event')='project-restored'",
            [PROJECT], |row| row.get(0))?;
        assert_eq!(markers, 1, "{scope:?}");
        Ok(())
    })
}

#[test]
fn every_changed_scope_rotates_the_epoch_and_records_a_marker() -> anyhow::Result<()> {
    use RestoreScope::*;
    for (scope, insert) in [
        (Body, "INSERT INTO events(id,project_id) VALUES ('e',?1)"),
        (Codex, "INSERT INTO codex_entries(id,project_id) VALUES ('c',?1)"),
        (Snippet, "INSERT INTO snippets(id,project_id) VALUES ('s',?1)"),
        (Map, "INSERT INTO map_boards(id,project_id) VALUES ('b',?1)"),
        (Foreshadow, "INSERT INTO foreshadows(id,project_id,title,created_at,updated_at) VALUES ('f',?1,'f',1,1)"),
        (Labels, "INSERT INTO labels(id,project_id,name,color) VALUES ('l',?1,'l','#000000')"),
        (Lint, "INSERT INTO lint_term_dictionary(id,project_id,preferred,variants,created_at,updated_at) VALUES ('t',?1,'t','[]',1,1)"),
    ] {
        let db = database()?;
        capture(&db)?;
        db.with_conn(|conn| Ok(conn.execute(insert, [PROJECT])?))?;
        restore(&db, scope)?;
    }
    Ok(())
}

#[test]
fn restoring_labels_changes_only_the_epoch_for_the_recorded_scene() -> anyhow::Result<()> {
    let db = database()?;
    scene(&db, "scene-1")?;
    capture(&db)?;
    run(&db, "reading", &["scene-1"], STAMP)?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO labels(id,project_id,name,color) VALUES ('l',?1,'l','#000000')",
            [PROJECT],
        )?;
        Ok(())
    })?;
    let state =
        || {
            db.with_conn(|conn| {
                assert!(current_chronicle_run_spec_for_run(
                    conn, PROJECT, "reading"
                )?);
                let snapshot = load_verified_chronicle_snapshot_payload(conn, "reading")?;
                let document = &snapshot["snapshot"]["documents"][0];
                assert_eq!(document["sourceKey"], "project:scene:scene-1");
                let (saved, version, updated, labels): (String, i64, String, i64) = conn.query_row(
            "SELECT r.semantic_epoch_id, n.version, n.updated_at, (SELECT COUNT(*) FROM labels)
             FROM narrative_extraction_runs r JOIN tree_nodes n ON n.project_id=r.project_id
             WHERE r.id='reading' AND r.status='completed' AND n.id='scene-1'",
            [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?;
                assert_eq!(document["origin"]["sourceVersion"], version);
                assert_eq!(document["origin"]["sourceUpdatedAt"], updated);
                Ok((saved, get_current_epoch(conn, PROJECT)?.unwrap().id, labels))
            })
        };
    event(&db, "E", "B", &["scene-1"])?;
    let extraction = || db.with_conn(|conn| Ok(read_input(conn, PROJECT)?.scenes));
    assert_eq!(
        extraction()?,
        [SceneInput {
            scene_id: "scene-1".into(),
            extraction: ExtractionStatus::Confirmed
        }]
    );
    let (saved, initial, before) = state()?;
    assert_eq!(saved, initial);
    restore(&db, RestoreScope::Labels)?;
    let (retained, current, after) = state()?;
    assert_eq!((before, after), (1, 0));
    assert_eq!(saved, retained);
    assert_ne!(retained, current);
    assert_eq!(
        extraction()?,
        [SceneInput {
            scene_id: "scene-1".into(),
            extraction: ExtractionStatus::NotConfirmed(NotConfirmedReason::BodyVersionMismatch)
        }]
    );
    Ok(())
}

fn event(db: &Database, id: &str, title: &str, scenes: &[&str]) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        conn.execute("INSERT INTO events(id,project_id,title,note,version) VALUES (?1,?2,?3,'N',2)",params![id,PROJECT,title])?;
        for scene in scenes {
            conn.execute("INSERT INTO scene_events(event_id,scene_id) VALUES (?1,?2)",[id,scene])?;
        }
        let data = |text: &str,v| json!({"eventData":{"id":id,"projectId":PROJECT,"title":text,"note":"N","version":v}}).to_string();
        conn.execute("INSERT INTO undo_journal(id,project_id,surface,entity_kind,entity_id,op_kind,before_json,after_json,base_version,result_version,created_at) VALUES
                      (?1||'-create',?2,'manual','event',?1,'create',NULL,?3,0,1,?5),
                      (?1||'-edit',?2,'manual','event',?1,'update',?3,?4,1,2,?5)",params![id,PROJECT,data("A",1),data(title,2),STAMP])?;
        Ok(())
    })
}

#[test]
fn verified_scene_with_a_manual_title_edit() -> anyhow::Result<()> {
    let db = database()?;
    scene(&db, "s1")?;
    run(&db, "R", &["s1"], STAMP)?;
    event(&db, "E", "B", &["s1"])?;
    assert_eq!(
        summary(&db, PROJECT)?,
        json!({"notHandMade":0,"undeterminable":0,"notCounted":0,"fieldsUndeterminable":0,"matchedConfirmed":0,"matchedNotConfirmed":0,"candidatePending":0,"notComparable":0,"notComparableByReason":{"sceneNotInScope":0,"runNotCompleted":0,"sceneNotInSnapshot":0,"bodyVersionMismatch":0,"unknown":0,"noBoundScene":0},"declarationOnly":1})
    );
    Ok(())
}

#[test]
fn a_verified_plan_names_the_evidence_of_the_current_revision() -> anyhow::Result<()> {
    let db = database()?;
    scene(&db, "scene-1")?;
    run(&db, "reading", &["scene-1"], STAMP)?;
    plan(
        &db,
        "reading",
        &[Proposal {
            id: "P",
            title: "B",
            scenes: &["scene-1"],
            probable: false,
        }],
        None,
    )?;
    db.with_conn(|conn| {
        let key: String = conn.query_row(
            "SELECT json_extract(r.reconciliation_envelope_json, '$.effectiveMaterialBasis.evidenceSet[0].sourceKey')
             FROM narrative_proposals p JOIN narrative_proposal_revisions r ON r.id=p.current_revision_id AND r.proposal_id=p.id
             WHERE p.id='P'", [], |r| r.get(0))?;
        assert_eq!(key, "project:scene:scene-1");
        Ok(())
    })
}
