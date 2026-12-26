use super::*;

#[test]
fn project_reads_are_shared_across_revisions_and_off_page_impacts() -> Result<()> {
    use crate::narrative_extraction::nir1_capacity::project_read_probe::{recording, Read};
    let db = fixture()?;
    sql(
        &db,
        "INSERT INTO codex_relations(id,project_id,from_codex_id,to_codex_id,created_at)
        VALUES ('first','default-project','nir1-alice','nir1-bob','1000')",
    )?;
    approve(&db, "nir1", &["first", "nir1-edge"])?;
    for count in 1..=3 {
        if count > 1 {
            approve(&db, "nir1", &["nir1-edge"])?;
        }
        let (page, reads) = recording(|| list(&db, None, 1));
        let page = page?;
        assert_eq!(page["rows"][0]["status"], "confirmed");
        assert_eq!(
            page["affectedRelations"][1]["availableRevisionIds"]
                .as_array()
                .unwrap()
                .len(),
            count
        );
        for read in [
            Read::AuthorityTree,
            Read::ScopeExtension,
            Read::RegistryFull,
            Read::CurrentEpoch,
            Read::C2zcMarker,
        ] {
            assert_eq!(reads.get(&read), Some(&1), "{count} revisions: {reads:?}");
        }
    }
    Ok(())
}

#[test]
fn unreadable_approval_keeps_dependency_members_for_excluded_relation_counts() -> Result<()> {
    let db = fixture()?;
    sql(
        &db,
        "INSERT INTO codex_entries(id,project_id,type,name,context_mode) VALUES ('hidden-entry','default-project','character','Hidden','always');
         INSERT INTO codex_relations(id,project_id,from_codex_id,to_codex_id,created_at)
         VALUES ('hidden-edge','default-project','nir1-alice','hidden-entry','9999');",
    )?;
    let approved = approve(&db, "nir1", &["nir1-edge", "hidden-edge"])?;
    sql(
        &db,
        "UPDATE codex_entries SET context_mode='hidden' WHERE id='hidden-entry'",
    )?;
    let revision_id = approved["revisionId"].as_str().unwrap();
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE narrative_proposal_revisions SET payload_json='{}' WHERE id=?1",
            [revision_id],
        )?;
        Ok(())
    })?;
    let page = list(&db, None, 50)?;
    assert_eq!(page["rows"].as_array().unwrap().len(), 1);
    assert_eq!(
        page["excludedByRevision"],
        json!([{
            "revisionId": approved["revisionId"],
            "excludedRelationCount": 1,
        }])
    );
    Ok(())
}

#[test]
fn only_available_approvals_can_have_an_earlier_start() -> Result<()> {
    let db = fixture()?;
    approve(&db, "a3-source", &["nir1-edge"])?;
    approve(&db, "nir1", &["nir1-edge"])?;
    change(&db, "a3-source", "sortOrder", json!("a1"), "move")?;
    let item = row(&db)?;
    assert_eq!(item["approvedRevisionIds"].as_array().unwrap().len(), 2);
    assert_eq!(
        item["currentScenes"],
        json!([{"sceneId":"nir1","scopeUnset":false}])
    );
    assert_eq!(item["earlierApprovedSceneId"], Value::Null);
    assert_eq!(item["status"], "confirmed");
    Ok(())
}

#[test]
fn unreadable_approval_blocks_the_start_even_with_an_available_alternative() -> Result<()> {
    for other in [false, true] {
        let db = fixture()?;
        let bad = approve(&db, "nir1", &["nir1-edge"])?;
        if other {
            approve(&db, "a3-source", &["nir1-edge"])?;
        }
        sql(&db, "UPDATE narrative_proposal_revisions SET payload_json='{}' WHERE payload_json LIKE '%scene:nir1%'")?;
        let item = row(&db)?;
        assert!(item["approvedRevisionIds"]
            .as_array()
            .unwrap()
            .contains(&bad["revisionId"]));
        assert_eq!(
            item["status"],
            if other { "confirmed" } else { "needsReview" }
        );
        assert_eq!(item["initialScene"], Value::Null);
        assert_eq!(item["initialSceneReason"], "unverifiable");
    }
    Ok(())
}

#[test]
fn current_approval_is_distinct_from_draft_and_human_history() -> Result<()> {
    let db = fixture()?;
    assert_eq!(row(&db)?["status"], "unconfirmed");
    assert_eq!(initial(&db)?, "a3-source");
    let draft = prepare(&db, "nir1", &["nir1-edge"])?;
    assert_eq!(row(&db)?["status"], "unconfirmed");
    assert_eq!(initial(&db)?, "a3-source");
    decide(&db, &draft, "approved")?;
    let approved = row(&db)?;
    assert_eq!(approved["status"], "confirmed");
    assert_eq!(
        approved["approvedRevisionIds"],
        json!([draft["revisionId"]])
    );
    assert_eq!(initial(&db)?, "nir1");
    sql(
        &db,
        "DELETE FROM scene_codex_pins WHERE entry_id='nir1-bob'",
    )?;
    assert_eq!(initial(&db)?, Value::Null);
    assert_eq!(row(&db)?["currentScenes"][0]["sceneId"], "nir1");
    decide(&db, &draft, "rejected")?;
    assert_eq!(initial(&db)?, Value::Null);
    assert_eq!(row(&db)?["status"], "unconfirmed");
    assert_eq!(row(&db)?["approvedRevisionIds"], json!([]));
    sql(
        &db,
        "INSERT INTO scene_codex_pins VALUES ('a3-source','nir1-bob','t')",
    )?;
    assert_eq!(initial(&db)?, "nir1");
    restore(&db)?;
    assert_eq!(initial(&db)?, "nir1");
    change(
        &db,
        "nir1",
        "archivedAt",
        json!("2026-12-23T00:00:00Z"),
        "archive",
    )?;
    assert_eq!(initial(&db)?, Value::Null);
    Ok(())
}

fn restore(db: &Database) -> Result<()> {
    db.with_conn(|c| {
        crate::narrative_extraction::semantic_epoch::create_epoch_in_tx(
            c,
            PROJECT,
            "restore",
            Some("review-restore"),
        )
    })?;
    Ok(())
}

#[test]
fn source_edits_and_restore_keep_the_approved_id_but_require_review() -> Result<()> {
    for edit in [false, true] {
        let db = fixture()?;
        let approved = approve(&db, "nir1", &["nir1-edge"])?;
        if edit {
            let version = db.with_conn(|c| {
                Ok(c.query_row(
                    "SELECT version FROM codex_entries WHERE id='nir1-alice'",
                    [],
                    |r| r.get(0),
                )?)
            })?;
            crate::narrative_extraction::codex_operations::test_agent_codex_update_for_change_feed(
                &db,
                PROJECT,
                "review-edit",
                "nir1-alice",
                version,
                "Changed",
            )?;
        } else {
            restore(&db)?;
        }
        let item = row(&db)?;
        assert_eq!(item["approvedRevisionIds"], json!([approved["revisionId"]]));
        assert_eq!(item["currentScenes"], json!([]));
        assert_eq!(item["status"], "needsReview");
        assert_eq!(
            item["staleReason"],
            if edit {
                "contentChanged"
            } else {
                "unverifiable"
            }
        );
        assert_eq!(initial(&db)?, "nir1");
    }
    Ok(())
}

/// A restore advances the Semantic Epoch, so the approval reports another
/// reason and a later move does not count as the only change.
#[test]
fn a_move_after_a_restore_stays_unverifiable() -> Result<()> {
    let db = fixture()?;
    approve(&db, "a3-source", &["nir1-edge"])?;
    restore(&db)?;
    change(&db, "a3-source", "sortOrder", json!("b1"), "move")?;
    let item = row(&db)?;
    assert_eq!(item["status"], "needsReview");
    assert_eq!(item["staleReason"], "unverifiable");
    Ok(())
}

#[test]
fn latest_human_approval_must_resolve_to_one_scene() -> Result<()> {
    let db = fixture()?;
    for scene in ["a3-future", "nir1"] {
        let rev = approve(&db, scene, &["nir1-edge"])?;
        decide(&db, &rev, "rejected")?;
    }
    sql(&db, "UPDATE narrative_proposal_decisions SET created_at='2026-10-01T00:00:00.000Z' WHERE decision='approved'")?;
    assert_eq!(initial(&db)?, Value::Null);
    assert_eq!(row(&db)?["initialSceneReason"], "unverifiable");
    sql(&db, "UPDATE narrative_proposal_decisions SET created_at='2026-10-02T00:00:00.000Z' WHERE decision='approved' AND revision_id IN
        (SELECT id FROM narrative_proposal_revisions WHERE payload_json LIKE '%scene:nir1%')")?;
    assert_eq!(initial(&db)?, "nir1");
    sql(&db, "UPDATE narrative_proposal_revisions SET payload_json='{}' WHERE payload_json LIKE '%scene:nir1%'")?;
    assert_eq!(initial(&db)?, Value::Null);
    Ok(())
}

#[test]
fn visible_keyset_pages_skip_excluded_prefix_and_count_both_ends() -> Result<()> {
    let db = fixture()?;
    sql(&db, "INSERT INTO codex_entries(id,project_id,type,name,context_mode) VALUES
        ('x','default-project','character','X-only','hidden'),('y','default-project','character','Y-only','suppress');
        WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<99)
        INSERT INTO codex_relations(id,project_id,from_codex_id,to_codex_id,created_at,updated_at)
        SELECT printf('edge-%02d',i),'default-project',
        CASE WHEN i<12 THEN 'x' WHEN i<25 THEN 'y' ELSE 'nir1-alice' END,
        CASE WHEN i BETWEEN 25 AND 36 THEN 'x' WHEN i BETWEEN 37 AND 49 THEN 'y' ELSE 'nir1-bob' END,
        '2000','2000' FROM n;
        UPDATE codex_entries SET summary='{\"type\":\"doc\",\"content\":[{\"type\":\"paragraph\",\"content\":[{\"type\":\"text\",\"text\":\"Plain\"}]}]}' WHERE id='nir1-alice'")?;
    let first = list(&db, None, 50)?;
    let cursor = first["nextCursor"].as_str().unwrap();
    let last = list(&db, Some(cursor), 50)?;
    assert_eq!(last["nextCursor"], Value::Null);
    let mut ids = vec![];
    for page in [&first, &last] {
        assert_eq!(page["excludedRelationCount"], 50);
        assert!(!page.to_string().contains("X-only"));
        assert!(!page.to_string().contains("Y-only"));
        for item in page["rows"].as_array().unwrap() {
            assert_eq!(item["from"]["summary"], "Plain");
            ids.push(item["relationId"].as_str().unwrap().to_owned());
        }
    }
    assert_eq!(first["rows"].as_array().unwrap().len(), 50);
    assert_eq!(
        ids,
        (50..100)
            .map(|i| format!("edge-{i}"))
            .chain(["nir1-edge".to_owned()])
            .collect::<Vec<_>>()
    );
    assert!(list(&db, None, 51).is_err());
    assert!(list(&db, None, 0).is_err());
    sql(
        &db,
        "INSERT INTO projects(id,title) VALUES ('other-project','Other')",
    )?;
    assert!(db
        .with_read_transaction(
            |c| super::super::read_nir1_entity_relation_bulk_review_list(
                c,
                "other-project",
                Some(cursor),
                50
            )
        )
        .is_err());
    Ok(())
}

#[test]
fn shared_revision_impacts_cover_other_pages_and_count_exclusions_per_revision() -> Result<()> {
    let db = fixture()?;
    sql(&db, "INSERT INTO codex_entries(id,project_id,type,name) VALUES ('third','default-project','character','Other');
        INSERT INTO codex_relations(id,project_id,from_codex_id,to_codex_id,created_at) VALUES
        ('first','default-project','nir1-alice','nir1-bob','1000'),('second','default-project','nir1-bob','nir1-alice','1001'),
        ('third-only','default-project','third','nir1-bob','1002')")?;
    let one = approve(&db, "nir1", &["first", "nir1-edge", "third-only"])?;
    let two = approve(&db, "nir1", &["second", "nir1-edge", "third-only"])?;
    let mut both = vec![
        one["revisionId"].as_str().unwrap(),
        two["revisionId"].as_str().unwrap(),
    ];
    both.sort();
    let impact = |page: &Value| {
        page["affectedRelations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["relationId"] == "nir1-edge")
            .unwrap()
            .clone()
    };
    let page = list(&db, None, 2)?;
    assert_eq!(impact(&page)["availableRevisionIds"], json!(both));
    assert_eq!(
        page["rows"][0]["approvedRevisionIds"],
        json!([one["revisionId"]])
    );
    assert_eq!(
        page["rows"][1]["approvedRevisionIds"],
        json!([two["revisionId"]])
    );
    let independent = approve(&db, "nir1", &["nir1-edge"])?;
    let single = list(&db, None, 1)?;
    let mut all = both.clone();
    all.push(independent["revisionId"].as_str().unwrap());
    all.sort();
    assert_eq!(impact(&single)["availableRevisionIds"], json!(all));
    decide(&db, &independent, "rejected")?;
    sql(
        &db,
        "UPDATE codex_entries SET context_mode='suppress' WHERE id='third'",
    )?;
    let page = list(&db, None, 2)?;
    assert_eq!(impact(&page)["availableRevisionIds"], json!([]));
    assert!(!page.to_string().contains("third-only"));
    assert_eq!(
        page["excludedByRevision"],
        json!(both
            .iter()
            .map(|id| json!({"revisionId":id,"excludedRelationCount":1}))
            .collect::<Vec<_>>())
    );
    let selected = page["rows"].as_array().unwrap();
    let affected = page["affectedRelations"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| {
            !selected.iter().any(|s| s["relationId"] == r["relationId"])
                && r["availableRevisionIds"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|id| both.contains(&id.as_str().unwrap()))
        })
        .count();
    assert_eq!(
        affected
            + page["excludedByRevision"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v["excludedRelationCount"].as_u64().unwrap() as usize)
                .sum::<usize>(),
        3
    );
    Ok(())
}
