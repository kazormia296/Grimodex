use super::super::tests::{append_typed_decision, prepare_a3_scope_fixture, seed_run_and_catalog};
use super::super::*;
use crate::narrative_extraction::incremental_freshness::run_incremental_freshness_cycle;
use crate::narrative_extraction::scope_storage_authority_tests::{patch, PROJECT};
use crate::test_support::current_schema_memory;
use anyhow::Result;

mod appearances;
mod reviews;
mod scene_changes;

fn list(db: &Database, cursor: Option<&str>, limit: usize) -> Result<Value> {
    db.with_read_transaction(|conn| {
        super::read_nir1_entity_relation_bulk_review_list(conn, PROJECT, cursor, limit)
    })
}

fn row(db: &Database) -> Result<Value> {
    let mut page = list(db, None, 50)?;
    assert_eq!(page["rows"].as_array().unwrap().len(), 1);
    Ok(page["rows"][0].take())
}

fn initial(db: &Database) -> Result<Value> {
    Ok(row(db)?["initialScene"]["sceneId"].clone())
}

fn sql(db: &Database, statement: &str) -> Result<()> {
    db.with_conn(|c| Ok(c.execute_batch(statement)?))
}

fn fixture() -> Result<Database> {
    let db = current_schema_memory()?;
    seed_run_and_catalog(&db)?;
    prepare_a3_scope_fixture(&db)?;
    sql(&db, "INSERT INTO scene_codex_pins VALUES ('a3-source','nir1-alice','t'),('a3-source','nir1-bob','t');
        INSERT INTO tree_nodes(id, project_id, node_type, title, sort_order) VALUES
        ('chapter','default-project','folder','Chapter','Zz'),
        ('other','default-project','folder','Other','c0');
        UPDATE tree_nodes SET parent_id='chapter' WHERE id='a3-source';")?;
    run_incremental_freshness_cycle(&db)?;
    Ok(db)
}

fn prepare(db: &Database, scene: &str, ids: &[&str]) -> Result<Value> {
    let value = prepare_nir1_entity_relation_revision(
        db,
        Nir1EntityRelationRevisionPrepareRequest {
            project_id: PROJECT.into(),
            scene_id: scene.into(),
            proposal_key: None,
            entity_ids: vec![],
            relation_ids: ids.iter().map(|id| id.to_string()).collect(),
        },
    )?;
    Ok(value["result"].clone())
}

fn decide(db: &Database, revision: &Value, decision: &str) -> Result<()> {
    append_typed_decision(db, revision["runId"].as_str().unwrap(), revision, decision)?;
    Ok(())
}

fn approve(db: &Database, scene: &str, ids: &[&str]) -> Result<Value> {
    let revision = prepare(db, scene, ids)?;
    decide(db, &revision, "approved")?;
    Ok(revision)
}

fn disclosed(db: &Database, revision: &Value, scene: &str) -> Result<bool> {
    let answer = db.with_read_transaction(|c| {
        evaluate_nir1_entity_relation_disclosure(
            c,
            PROJECT,
            revision["revisionId"].as_str().unwrap(),
            scene,
        )
    })?;
    Ok(matches!(
        answer,
        Nir1EntityRelationDisclosureRead::Eligible(_)
    ))
}

fn change(db: &Database, node: &str, field: &str, value: Value, tag: &str) -> Result<()> {
    patch(
        db,
        node,
        tag,
        field,
        value,
        true,
        "2026-12-23T00:00:00.000Z",
    )
}

#[test]
fn disclosure_follows_the_reading_order_of_other_chapters_and_scenes() -> Result<()> {
    for node in ["chapter", "a3-source"] {
        let db = fixture()?;
        if node == "a3-source" {
            change(&db, node, "parentId", Value::Null, "root")?;
        }
        let revision = approve(&db, "nir1", &["nir1-edge"])?;
        assert!(!disclosed(&db, &revision, "a3-source")?);
        assert!(!disclosed(&db, &revision, "nir1")?);
        assert!(disclosed(&db, &revision, "a3-future")?);
        change(&db, node, "sortOrder", json!("b0"), "after")?;
        assert!(disclosed(&db, &revision, "a3-source")?);
        assert!(!disclosed(&db, &revision, "nir1")?);
        change(&db, node, "sortOrder", json!("a0"), "before")?;
        assert!(!disclosed(&db, &revision, "a3-source")?);
    }
    Ok(())
}
