use super::*;

macro_rules! update {
    ($name:ident,$sql:expr,$reason:ident) => {
        case!($name, db, basic(), {
            sql(&db, $sql)?;
            check!(db, ZERO, Some(Scene($reason)));
        });
    };
}
update!(
    bad_scope,
    "UPDATE narrative_extraction_runs SET scope_json='{'",
    SceneNotInScope
);
update!(
    object_scope,
    r#"UPDATE narrative_extraction_runs SET scope_json='{"sceneIds":{"slot":"s1"}}'"#,
    SceneNotInScope
);
update!(
    archived,
    "UPDATE tree_nodes SET archived_at=1 WHERE id='s1'",
    SceneNotInScope
);
update!(archived_parent,"INSERT INTO tree_nodes(id,project_id,node_type,archived_at) VALUES('parent','project-1','folder',1);UPDATE tree_nodes SET parent_id='parent' WHERE id='s1'",SceneNotInScope);
update!(
    artifact_missing,
    "DELETE FROM narrative_extraction_artifacts WHERE artifact_kind='source.snapshot@1'",
    Unknown
);
update!(
    artifact_blob,
    "UPDATE narrative_extraction_artifacts SET payload_json=x'01'",
    Unknown
);
update!(
    artifact_malformed,
    "UPDATE narrative_extraction_artifacts SET payload_json='{'",
    Unknown
);
update!(
    artifact_digest,
    "UPDATE narrative_extraction_artifacts SET payload_digest='wrong'",
    Unknown
);
update!(
    legacy_only,
    "UPDATE narrative_extraction_runs SET spec_json='{}',catalog_digest=NULL",
    RunNotCompleted
);

macro_rules! document {
    ($name:ident,$change:expr,$reason:ident) => {
        case!($name, db, basic(), {
            snapshot(&db, "R", $change)?;
            check!(db, ZERO, Some(Scene($reason)));
        });
    };
}
document!(
    document_missing,
    |s| s["documents"] = json!([]),
    SceneNotInSnapshot
);
document!(
    different_source_key,
    |s| s["documents"][0]["sourceKey"] = json!("project:scene:other"),
    SceneNotInSnapshot
);
document!(
    wrong_snapshot_kind,
    |s| s["origin"]["kind"] = json!("other"),
    Unknown
);
document!(
    wrong_snapshot_project,
    |s| s["origin"]["projectId"] = json!("other"),
    Unknown
);
document!(
    wrong_document_kind,
    |s| s["documents"][0]["origin"]["kind"] = json!("other"),
    Unknown
);
document!(
    wrong_document_project,
    |s| s["documents"][0]["origin"]["projectId"] = json!("other"),
    Unknown
);
document!(
    wrong_document_node,
    |s| s["documents"][0]["origin"]["nodeId"] = json!("other"),
    Unknown
);
document!(
    non_integer_version,
    |s| s["documents"][0]["origin"]["sourceVersion"] = json!(0.0),
    BodyVersionMismatch
);

macro_rules! stale {
    ($name:ident,$same:expr,$sql:expr)=> {
        case!($name,db,with_p("Other",false,$same),{
            sql(&db,$sql)?;
            if $same {check!(db,M,None,matched_not_confirmed:1);} else {check!(db,X,Some(Scene(BodyVersionMismatch)));}
        });
    };
}
const NEW_EPOCH:&str="INSERT INTO narrative_semantic_epochs(id,project_id,epoch_number,reason,created_at) VALUES('next','project-1',1,'manual-rebuild','2026-12-01T10:00:01Z')";
stale!(epoch_changed_answer, true, NEW_EPOCH);
stale!(epoch_changed_no_answer, false, NEW_EPOCH);
stale!(
    epoch_null_answer,
    true,
    "UPDATE narrative_extraction_runs SET semantic_epoch_id=NULL"
);
stale!(
    epoch_null_no_answer,
    false,
    "UPDATE narrative_extraction_runs SET semantic_epoch_id=NULL"
);
stale!(epoch_blob,false,"INSERT INTO narrative_semantic_epochs(id,project_id,epoch_number,reason,created_at) VALUES('next','project-1',1,'manual-rebuild',x'01')");
stale!(
    version_changed_answer,
    true,
    "UPDATE tree_nodes SET version=1 WHERE id='s1'"
);
stale!(
    version_changed_no_answer,
    false,
    "UPDATE tree_nodes SET version=1 WHERE id='s1'"
);
stale!(
    timestamp_changed_answer,
    true,
    "UPDATE tree_nodes SET updated_at='2026-12-01T10:00:01Z' WHERE id='s1'"
);

case!(spec_error_while_running, db, basic(), {
    run(&db, "next", &["s1"], NEW)?;
    sql(&db,"UPDATE narrative_extraction_runs SET started_at='2026-12-01T10:01:00Z',status='running',completed_at=NULL,spec_json='{' WHERE id='next'")?;
    check!(db, ZERO, Some(Scene(Unknown)));
});
case!(older_spec_error, db, database(), {
    scene(&db, "s1")?;
    event(&db, "E", "B", &["s1"])?;
    run(&db, "1", &["s1"], OLD)?;
    run(&db, "2", &["s1"], NEW)?;
    sql(
        &db,
        "UPDATE narrative_extraction_runs SET spec_json='{' WHERE id='1'",
    )?;
    check!(db,ZERO,None,declaration_only:1);
});
case!(same_timestamp, db, database(), {
    scene(&db, "s1")?;
    event(&db, "E", "B", &["s1"])?;
    run(&db, "1", &["s1"], OLD)?;
    run(&db, "2", &["s1"], OLD)?;
    plan(&db, "2", &[proposal("P", "Other", &["s1"], false)], None)?;
    same(&db, "P", "E")?;
    check!(db,M,None,matched_confirmed:1);
});
case!(unparseable_timestamp, db, with_p("Other", false, true), {
    run(&db, "next", &["s1"], "not-a-time")?;
    check!(db,M,None,matched_confirmed:1);
});
case!(newer_legacy_spec, db, with_p("Other", false, false), {
    run(&db, "next", &["s1"], NEW)?;
    sql(
        &db,
        "UPDATE narrative_extraction_runs SET spec_json='{}',catalog_digest=NULL WHERE id='next'",
    )?;
    check!(db,X,None,declaration_only:1);
    same(&db, "P", "E")?;
    check!(db,M,None,matched_confirmed:1);
});
case!(deleted_evidence, db, basic(), {
    scene(&db, "s_del")?;
    run(&db, "other", &["s_del"], NEW)?;
    plan(
        &db,
        "other",
        &[proposal("P", "Other", &["s_del"], false)],
        None,
    )?;
    same(&db, "P", "E")?;
    sql(&db, "DELETE FROM tree_nodes WHERE id='s_del'")?;
    check!(db,ZERO,None,declaration_only:1);
});
case!(s2_partially_confirmed, db, database(), {
    scene(&db, "s1")?;
    scene(&db, "s2")?;
    event(&db, "E", "B", &["s1", "s2"])?;
    run(&db, "R", &["s2"], OLD)?;
    plan(&db, "R", &[proposal("P", "Other", &["s2"], false)], None)?;
    same(&db, "P", "E")?;
    check!(db,M,None,matched_not_confirmed:1);
});
case!(s2_uncovered, db, with_p("Other", false, true), {
    sql(&db, "UPDATE narrative_extraction_runs SET scope_json='{}'")?;
    check!(db, ZERO, Some(Scene(SceneNotInScope)));
});
case!(
    blob_scope_excludes_match,
    db,
    with_p("Other", false, true),
    {
        sql(
            &db,
            "UPDATE narrative_extraction_runs SET scope_json=CAST(scope_json AS BLOB)",
        )?;
        check!(db, ZERO, Some(Scene(SceneNotInScope)));
        journal::response(&db, PROJECT, &[], Some("sceneNotInScope"))?;
    }
);
case!(s4_other_hint, db, basic(), {
    sql(&db, "UPDATE narrative_extraction_runs SET status='running'")?;
    scene(&db, "s2")?;
    sql(
        &db,
        "INSERT INTO scene_events(event_id,scene_id) VALUES('E','s2')",
    )?;
    run(&db, "next", &["s2"], NEW)?;
    plan(&db, "next", &[proposal("P", "B", &["s2"], false)], None)?;
    check!(db,C,None,candidate_pending:1);
});
fn two_scenes() -> anyhow::Result<Database> {
    let db = database()?;
    scene(&db, "s1")?;
    scene(&db, "s2")?;
    event(&db, "E", "B", &["s1", "s2"])?;
    run(&db, "R", &["s1", "s2"], OLD)?;
    Ok(db)
}
case!(multiple_runs_legacy, db, two_scenes(), {
    run(&db, "new", &["s1"], NEW)?;
    sql(
        &db,
        "UPDATE narrative_extraction_runs SET spec_json='{}',catalog_digest=NULL WHERE id='new'",
    )?;
    check!(db,ZERO,None,declaration_only:1);
});
fn split(scenes: &[&str]) -> anyhow::Result<Database> {
    let db = two_scenes()?;
    plan(&db, "R", &[proposal("P", "Other", scenes, false)], None)?;
    same(&db, "P", "E")?;
    run(&db, "new", &["s1"], NEW)?;
    Ok(db)
}
case!(evidence_a, db, split(&["s1"]), {
    check!(db,ZERO,None,declaration_only:1);
});
case!(evidence_b, db, split(&["s2"]), {
    check!(db,M,None,matched_confirmed:1);
});
case!(evidence_ab, db, split(&["s1", "s2"]), {
    check!(db,M,None,matched_confirmed:1);
});

case!(referenced_epoch_blob, db, with_p("Other", false, false), {
    check!(db,X,None,declaration_only:1);
    db.with_conn(|conn| {
        assert_eq!(
            conn.execute(
                "UPDATE narrative_semantic_epochs SET created_at=x'01'
                 WHERE id=(SELECT semantic_epoch_id FROM narrative_extraction_runs WHERE id='R')",
                [],
            )?,
            1
        );
        Ok(())
    })?;
    let input = check!(db, X, Some(Scene(BodyVersionMismatch)));
    journal::response(&db, PROJECT, &[], Some("bodyVersionMismatch"))?;
    assert_eq!(
        input.scenes,
        [SceneInput {
            scene_id: "s1".into(),
            extraction: ExtractionStatus::NotConfirmed(BodyVersionMismatch)
        }]
    );
});

case!(epoch_type_and_absence, db, with_p("Other", false, false), {
    sql(
        &db,
        "INSERT INTO narrative_semantic_epochs(id,project_id,epoch_number,reason,created_at)
        VALUES('next','project-1',1,'manual-rebuild',x'01')",
    )?;
    for absent in [false, true] {
        if absent {
            sql(
                &db,
                "UPDATE narrative_extraction_runs SET semantic_epoch_id=NULL;
                DELETE FROM narrative_semantic_epochs WHERE project_id='project-1'",
            )?;
        }
        journal::response(&db, PROJECT, &[], Some("bodyVersionMismatch"))?;
        let input = check!(db, X, Some(Scene(BodyVersionMismatch)));
        assert_eq!(
            input.scenes,
            [SceneInput {
                scene_id: "s1".into(),
                extraction: ExtractionStatus::NotConfirmed(BodyVersionMismatch)
            }]
        );
        assert_eq!(input.events[0].scene_ids, ["s1"]);
        assert_eq!(input.proposals.len(), 1);
        assert_eq!(input.proposals[0].proposal_id, "P");
        assert!(input.pairs.is_empty());
        db.with_conn(|conn| {
            let epoch = get_current_epoch(conn, PROJECT);
            if absent {
                assert!(epoch?.is_none());
            } else {
                assert!(matches!(
                    epoch.err().unwrap().downcast_ref::<rusqlite::Error>(),
                    Some(rusqlite::Error::InvalidColumnType(
                        3,
                        _,
                        rusqlite::types::Type::Blob
                    ))
                ));
            }
            Ok(())
        })?;
    }
});

fn independent_scene(db: &Database, reason: NotConfirmedReason, key: &str) -> anyhow::Result<()> {
    check!(db, ZERO, Some(Scene(reason)));
    journal::response(db, PROJECT, &[], Some(key))?;
    // 正常な場面にも別の出来事を結び、両場面の判定を同じ入力で確認する。
    event(db, "F", "B", &["s2"])?;
    let input = check!(db,ZERO,Some(Scene(reason)),declaration_only:1);
    journal::response(db, PROJECT, &["declarationOnly"], Some(key))?;
    assert_eq!(
        input.scenes,
        [
            SceneInput {
                scene_id: "s1".into(),
                extraction: ExtractionStatus::NotConfirmed(reason)
            },
            SceneInput {
                scene_id: "s2".into(),
                extraction: ExtractionStatus::Confirmed
            }
        ]
    );
    assert_eq!(input.events.len(), 2);
    for (event, (id, scene)) in input.events.iter().zip([("E", "s1"), ("F", "s2")]) {
        assert_eq!(event.event_id, id);
        assert_eq!(event.scene_ids, [scene]);
        assert_eq!(
            (event.hand_made, event.title, event.note),
            (HandMadeVerdict::HandMade, AuthorChanged, NotChanged)
        );
    }
    assert!(input.proposals.is_empty());
    assert!(input.pairs.is_empty());
    Ok(())
}

#[test]
fn document_cardinality_per_scene() -> anyhow::Result<()> {
    for duplicate in [false, true] {
        let db = database()?;
        scene(&db, "s1")?;
        scene(&db, "s2")?;
        event(&db, "E", "B", &["s1"])?;
        run(&db, "R", &["s1", "s2"], OLD)?;
        snapshot(&db, "R", |s| {
            let docs = s["documents"].as_array_mut().unwrap();
            let index = docs
                .iter()
                .position(|d| d["sourceKey"] == "project:scene:s1")
                .unwrap();
            if duplicate {
                docs.push(docs[index].clone());
            } else {
                docs.remove(index);
            }
        })?;
        independent_scene(&db, SceneNotInSnapshot, "sceneNotInSnapshot")?;
    }
    Ok(())
}

fn separate_artifacts() -> anyhow::Result<Database> {
    let db = basic()?;
    scene(&db, "s2")?;
    run(&db, "other", &["s2"], NEW)?;
    Ok(db)
}
case!(absent_artifact_per_run, db, separate_artifacts(), {
    sql(&db,"DELETE FROM narrative_extraction_artifacts WHERE run_id='R' AND artifact_kind='source.snapshot@1'")?;
    db.with_conn(|conn| {
        let error = load_verified_chronicle_snapshot_payload(conn, "R").unwrap_err();
        assert!(
            error
                .to_string()
                .contains("requires exactly one current payload"),
            "{error}"
        );
        Ok(())
    })?;
    independent_scene(&db, Unknown, "unknown")?;
});
case!(valid_snapshot_json_as_blob, db, separate_artifacts(), {
    db.with_conn(|conn| {
        load_verified_chronicle_snapshot_payload(conn, "R")?;
        conn.execute(
            "UPDATE narrative_extraction_artifacts SET payload_json=CAST(payload_json AS BLOB)
             WHERE run_id='R' AND artifact_kind='source.snapshot@1'",
            [],
        )?;
        let error = load_verified_chronicle_snapshot_payload(conn, "R").unwrap_err();
        assert!(matches!(
            error.downcast_ref::<rusqlite::Error>(),
            Some(rusqlite::Error::InvalidColumnType(
                1,
                _,
                rusqlite::types::Type::Blob
            ))
        ));
        Ok(())
    })?;
    independent_scene(&db, Unknown, "unknown")?;
});
case!(blob_artifact_per_run, db, separate_artifacts(), {
    sql(&db,"UPDATE narrative_extraction_artifacts SET payload_json=x'01' WHERE run_id='R' AND artifact_kind='source.snapshot@1'")?;
    independent_scene(&db, Unknown, "unknown")?;
});
