use super::*;

fn mentions() -> Result<Database> {
    let db = fixture()?;
    sql(
        &db,
        "DELETE FROM scene_codex_pins WHERE entry_id='nir1-bob';
        INSERT INTO scene_codex_mentions(scene_id,codex_entry_id,source) VALUES
        ('a3-source','nir1-bob','beat'),('nir1','nir1-bob','body'),('nir1','nir1-bob','semantic');
        UPDATE tree_nodes SET pov_character_id='nir1-bob' WHERE id='a3-source';",
    )?;
    Ok(db)
}

fn body(db: &Database, text: &str, linked: bool, bytes: usize) -> Result<()> {
    let marks = if linked {
        json!([{"type":"codexSemanticLink", "attrs":{"entryId":" nir1-bob "}}])
    } else {
        json!([])
    };
    let mut doc = json!({"type":"doc", "content":[{"type":"paragraph", "content":[
        {"type":"text","text":text,"marks":marks},
        {"type":"text","text":"body-only-txt"}
    ]}]})
    .to_string();
    doc.extend(std::iter::repeat_n(' ', bytes.saturating_sub(doc.len())));
    db.with_conn(|c| {
        c.execute(
            "UPDATE tree_nodes SET content=?1, title='title-only-txt' WHERE id='nir1'",
            [doc],
        )?;
        Ok(())
    })
}

#[test]
fn pins_names_and_author_links_use_only_current_appearances() -> Result<()> {
    let db = mentions()?;
    assert_eq!(initial(&db)?, Value::Null);
    body(&db, "Bob", false, 0)?;
    assert_eq!(initial(&db)?, "nir1");
    body(&db, "renamed", false, 0)?;
    assert_eq!(initial(&db)?, Value::Null);
    body(&db, "renamed", true, 0)?;
    assert_eq!(initial(&db)?, "nir1");
    body(&db, " \t　", true, 0)?;
    assert_eq!(initial(&db)?, Value::Null);
    body(&db, "renamed", false, 0)?;
    sql(
        &db,
        r#"INSERT INTO scene_codex_mentions(scene_id,codex_entry_id,source) VALUES ('a3-future','nir1-bob','body');
        UPDATE tree_nodes SET content='{"type":"doc","content":[{"type":"text","text":"Bob"}]}' WHERE id='a3-future';"#,
    )?;
    assert_eq!(initial(&db)?, "a3-future");
    change(
        &db,
        "chapter",
        "archivedAt",
        json!("2026-12-20T00:00:00Z"),
        "archive",
    )?;
    assert_eq!(initial(&db)?, Value::Null);
    Ok(())
}

#[test]
fn the_project_dictionary_resolves_longer_names_exclusions_and_shared_spellings() -> Result<()> {
    let db = mentions()?;
    sql(
        &db,
        r#"INSERT INTO codex_entries(id,project_id,type,name,context_mode) VALUES
        ('third','default-project','character','Bob Jones','hidden');
        UPDATE codex_entries SET aliases='["Robert"]', excluded_aliases='["Bob Smith"]' WHERE id='nir1-bob';"#,
    )?;
    for text in ["Bob Jones", "Bob Smith"] {
        body(&db, text, false, 0)?;
        assert_eq!(initial(&db)?, Value::Null);
    }
    body(&db, "Robert", false, 0)?;
    assert_eq!(initial(&db)?, "nir1");
    sql(&db, "UPDATE codex_entries SET name='Bob' WHERE id='third'")?;
    assert_eq!(initial(&db)?, Value::Null);
    sql(
        &db,
        r#"UPDATE codex_entries SET name='Other', aliases='["robert"]' WHERE id='third'"#,
    )?;
    body(&db, "Bob", false, 0)?;
    assert_eq!(initial(&db)?, Value::Null);
    body(&db, "Bob", true, 0)?;
    assert_eq!(initial(&db)?, "nir1");
    Ok(())
}

#[test]
fn invalid_name_records_are_counted_without_losing_other_matches() -> Result<()> {
    let db = mentions()?;
    body(&db, "Bob", false, 0)?;
    sql(
        &db,
        r#"INSERT INTO codex_entries(id,project_id,type,name,aliases,excluded_aliases) VALUES
        ('bad1','default-project','character','bad1','["\ud800"]',NULL),
        ('bad2','default-project','character','bad2','not-json','not-json'),
        ('bad3','default-project','character','bad3',NULL,'{}')"#,
    )?;
    let page = list(&db, None, 1)?;
    assert_eq!(page["rows"][0]["initialScene"]["sceneId"], "nir1");
    assert_eq!(
        page["rows"][0].get("initialSceneReason"),
        Some(&Value::Null)
    );
    assert_eq!(page["skippedNameRecordCount"], 3);
    assert!(!page.to_string().contains("bad"));
    sql(
        &db,
        "UPDATE codex_entries SET aliases='false' WHERE id='nir1-bob'",
    )?;
    let page = list(&db, None, 1)?;
    assert_eq!(page["skippedNameRecordCount"], 4);
    assert_eq!(page["rows"][0]["initialScene"], Value::Null);
    assert_eq!(page["rows"][0]["initialSceneReason"], "missingNameRecord");
    body(&db, "Bob", true, 0)?;
    assert_eq!(initial(&db)?, "nir1");
    Ok(())
}

#[test]
fn ambiguity_reason_precedes_absent_endpoint() -> Result<()> {
    let db = mentions()?;
    sql(&db, "INSERT INTO codex_entries(id,project_id,type,name,aliases,excluded_aliases) VALUES ('other-bob','default-project','character','Other','[\"Bob\"]',NULL)")?;
    body(&db, "Bob", false, 0)?;
    assert_eq!(row(&db)?["initialSceneReason"], "nameAmbiguous");
    sql(
        &db,
        "DELETE FROM scene_codex_pins WHERE entry_id='nir1-alice'",
    )?;
    assert_eq!(row(&db)?["initialSceneReason"], "nameAmbiguous");

    let db = mentions()?;
    sql(&db, "DELETE FROM scene_codex_pins WHERE entry_id='nir1-alice';
        INSERT INTO codex_entries(id,project_id,type,name,aliases,excluded_aliases) VALUES ('other-alice','default-project','character','Other','[\"Alice\"]',NULL)")?;
    body(&db, "unused", false, 0)?;
    assert_eq!(row(&db)?["initialSceneReason"], "nameAmbiguous");
    Ok(())
}

#[test]
fn ambiguity_yields_to_other_reasons() -> Result<()> {
    let db = mentions()?;
    approve(&db, "a3-source", &["nir1-edge"])?;
    sql(&db, "INSERT INTO codex_entries(id,project_id,type,name,aliases,excluded_aliases) VALUES ('other-bob','default-project','character','Other','[\"Bob\"]',NULL)")?;
    sql(&db, "UPDATE narrative_proposal_revisions SET payload_json='{}' WHERE id=(SELECT current_revision_id FROM narrative_proposals WHERE status='approved')")?;
    assert_eq!(row(&db)?["initialSceneReason"], "unverifiable");

    let db = mentions()?;
    sql(&db, "DELETE FROM scene_codex_pins WHERE entry_id='nir1-alice';
        INSERT INTO scene_codex_mentions(scene_id,codex_entry_id,source) VALUES ('nir1','nir1-alice','body');
        DELETE FROM scene_codex_mentions WHERE codex_entry_id='nir1-bob' AND source='semantic';")?;
    sql(&db, "INSERT INTO codex_entries(id,project_id,type,name,aliases,excluded_aliases) VALUES ('other-bob','default-project','character','Other','[\"Bob\"]',NULL)")?;
    body(&db, "Alice", false, 8 * 1024 * 1024 + 1)?;
    assert_eq!(row(&db)?["initialSceneReason"], "bodyLimit");

    // The same Entry is ambiguous and also over the limit or unreadable.
    let db = mentions()?;
    sql(&db, "INSERT INTO codex_entries(id,project_id,type,name,aliases,excluded_aliases) VALUES ('other-bob','default-project','character','Other','[\"Bob\"]',NULL)")?;
    body(&db, "Bob", false, 8 * 1024 * 1024 + 1)?;
    assert_eq!(row(&db)?["initialSceneReason"], "bodyLimit");

    sql(
        &db,
        "UPDATE codex_entries SET aliases='not-json' WHERE id='nir1-bob';
        UPDATE codex_entries SET name='Bob', aliases=NULL WHERE id='other-bob';",
    )?;
    body(&db, "Bob", false, 0)?;
    assert_eq!(row(&db)?["initialSceneReason"], "missingNameRecord");
    Ok(())
}

#[test]
fn broken_excluded_aliases_drop_only_the_aliases() -> Result<()> {
    let db = mentions()?;
    body(&db, "Bob", false, 0)?;
    sql(&db, "INSERT INTO codex_entries(id,project_id,type,name,aliases,excluded_aliases) VALUES ('bad-excluded','default-project','character','Other','[\"Bob\"]','not-json')")?;
    let page = list(&db, None, 1)?;
    assert_eq!(page["rows"][0]["initialScene"]["sceneId"], "nir1");
    assert_eq!(page["skippedNameRecordCount"], 1);
    Ok(())
}

#[test]
fn empty_aliases_are_absent_and_broken_aliases_keep_the_name_reserved() -> Result<()> {
    let db = mentions()?;
    body(&db, "Bob", false, 0)?;
    sql(
        &db,
        "UPDATE codex_entries SET aliases='', excluded_aliases='   ' WHERE id='nir1-bob'",
    )?;
    let page = list(&db, None, 1)?;
    assert_eq!(page["rows"].as_array().unwrap().len(), 1);
    assert_eq!(page["rows"][0]["initialScene"]["sceneId"], "nir1");
    assert_eq!(page["skippedNameRecordCount"], 0);
    sql(
        &db,
        "UPDATE codex_entries SET aliases='　', excluded_aliases=' ' WHERE id='nir1-bob'",
    )?;
    assert_eq!(row(&db)?["initialScene"]["sceneId"], "nir1");
    assert_eq!(list(&db, None, 1)?["skippedNameRecordCount"], 0);

    sql(&db, "INSERT INTO codex_entries(id,project_id,type,name,aliases,excluded_aliases) VALUES ('bad-name','default-project','character','Bob Jones','not-json',NULL)")?;
    body(&db, "Bob Jones", false, 0)?;
    assert_eq!(row(&db)?["initialScene"], Value::Null);
    assert_eq!(row(&db)?["initialSceneReason"], "endpointAbsent");
    Ok(())
}

#[test]
fn ambiguous_body_candidates_consume_neither_budget() -> Result<()> {
    let db = mentions()?;
    sql(
        &db,
        r#"INSERT INTO codex_entries(id,project_id,type,name,aliases,context_mode)
        VALUES ('third','default-project','character','Other','["Alice"]','hidden');
        DELETE FROM scene_codex_pins;
        INSERT INTO scene_codex_pins VALUES ('a3-future','nir1-alice','t');
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<200)
        INSERT INTO tree_nodes(id,project_id,node_type,title,sort_order,content)
        SELECT 'candidate-'||i,'default-project','scene','candidate','a0'||i,'{}' FROM n;
        INSERT INTO scene_codex_mentions(scene_id,codex_entry_id,source)
        SELECT id,'nir1-alice','body' FROM tree_nodes WHERE id LIKE 'candidate-%';"#,
    )?;
    body(&db, "Bob", false, 0)?;
    assert_eq!(initial(&db)?, "a3-future");
    sql(&db, "DELETE FROM scene_codex_mentions WHERE scene_id LIKE 'candidate-%' AND scene_id!='candidate-1'")?;
    body(&db, "Bob", false, 8 * 1024 * 1024)?;
    assert_eq!(initial(&db)?, "a3-future");
    Ok(())
}

#[test]
fn an_endpoint_only_in_an_archived_scene_is_absent() -> Result<()> {
    let db = fixture()?;
    sql(
        &db,
        "UPDATE scene_codex_pins SET scene_id='nir1' WHERE entry_id='nir1-bob'",
    )?;
    assert_eq!(initial(&db)?, "nir1");
    change(
        &db,
        "nir1",
        "archivedAt",
        json!("2026-12-20T00:00:00Z"),
        "archive",
    )?;
    let item = row(&db)?;
    assert_eq!(item["initialScene"], Value::Null);
    assert_eq!(item["initialSceneReason"], "endpointAbsent");
    Ok(())
}

#[test]
fn body_checks_are_read_only_and_never_publish_the_document() -> Result<()> {
    let db = mentions()?;
    body(&db, "Bob", false, 0)?;
    db.with_read_transaction(|conn| {
        let before = conn.total_changes();
        let page =
            super::super::read_nir1_entity_relation_bulk_review_list(conn, PROJECT, None, 1)?;
        assert_eq!(page["rows"][0]["initialScene"]["sceneId"], "nir1");
        for marker in ["body-only-txt", "title-only-txt"] {
            assert!(!page.to_string().contains(marker));
        }
        let error = super::super::read_nir1_entity_relation_bulk_review_list(
            conn,
            PROJECT,
            Some("body-only-txt"),
            1,
        )
        .unwrap_err();
        assert!(!format!("{error:#}").contains("body-only-txt"));
        assert_eq!(conn.total_changes(), before);
        Ok(())
    })
}

#[test]
fn byte_budget_counts_a_shared_scene_once_and_does_not_guess_from_a_later_pin() -> Result<()> {
    let db = mentions()?;
    sql(&db, "DELETE FROM scene_codex_pins;
        INSERT INTO scene_codex_pins VALUES ('a3-future','nir1-bob','t');
        INSERT INTO scene_codex_mentions(scene_id,codex_entry_id,source) VALUES ('nir1','nir1-alice','body');")?;
    body(&db, "Alice Bob", false, 8 * 1024 * 1024)?;
    assert_eq!(initial(&db)?, "nir1");
    body(&db, "Alice Bob", false, 8 * 1024 * 1024 + 1)?;
    assert_eq!(initial(&db)?, Value::Null);
    assert_eq!(row(&db)?["initialSceneReason"], "bodyLimit");
    Ok(())
}

#[test]
fn only_two_hundred_distinct_candidate_scenes_can_be_checked() -> Result<()> {
    let db = mentions()?;
    body(&db, "Bob", false, 0)?;
    sql(&db, "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<200)
        INSERT INTO tree_nodes(id,project_id,node_type,title,sort_order,content)
        SELECT 'candidate-'||i,'default-project','scene','candidate','a0'||i,'{}' FROM n;
        INSERT INTO scene_codex_mentions(scene_id,codex_entry_id,source)
        SELECT id,'nir1-bob','body' FROM tree_nodes WHERE id LIKE 'candidate-%' AND id!='candidate-200';")?;
    assert_eq!(initial(&db)?, "nir1");
    sql(&db, "INSERT INTO scene_codex_mentions(scene_id,codex_entry_id,source) VALUES ('candidate-200','nir1-bob','body')")?;
    assert_eq!(initial(&db)?, Value::Null);
    assert_eq!(row(&db)?["initialSceneReason"], "bodyLimit");
    Ok(())
}
