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
        {"type":"text","text":"body-only-434"}
    ]}]})
    .to_string();
    doc.extend(std::iter::repeat_n(' ', bytes.saturating_sub(doc.len())));
    db.with_conn(|c| {
        c.execute(
            "UPDATE tree_nodes SET content=?1, title='title-only-434' WHERE id='nir1'",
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
fn body_checks_are_read_only_and_never_publish_the_document() -> Result<()> {
    let db = mentions()?;
    body(&db, "Bob", false, 0)?;
    db.with_read_transaction(|conn| {
        let before = conn.total_changes();
        let page =
            super::super::read_nir1_entity_relation_bulk_review_list(conn, PROJECT, None, 1)?;
        assert_eq!(page["rows"][0]["initialScene"]["sceneId"], "nir1");
        for marker in ["body-only-434", "title-only-434"] {
            assert!(!page.to_string().contains(marker));
        }
        let error = super::super::read_nir1_entity_relation_bulk_review_list(
            conn,
            PROJECT,
            Some("body-only-434"),
            1,
        )
        .unwrap_err();
        assert!(!format!("{error:#}").contains("body-only-434"));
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
    Ok(())
}
