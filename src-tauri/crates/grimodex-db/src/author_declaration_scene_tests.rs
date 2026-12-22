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
