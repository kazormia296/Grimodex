use super::*;

fn scene(parent: &str) -> Value {
    json!({
        "title": "Scene", "body": "{}", "folderHintId": parent,
        "metadata": { "sortOrder": "a1" }
    })
}

fn check_restore(kind: &str, payload: Value, parent: Option<&str>) -> anyhow::Result<()> {
    let db = test_db();
    db.execute(
        "INSERT INTO tree_nodes (id, project_id, parent_id, node_type, sort_order)
         VALUES ('parent', ?1, NULL, 'folder', 'a1'), ('child', ?1, 'parent', 'folder', 'a1')",
        &[json!(PROJECT)],
        "run",
    )?;
    create(&db, structure_payload("item", kind, payload))?;
    let restored = restore(&db, restore_request("item"))?;
    let rows = db.execute(
        "SELECT id, sort_order FROM tree_nodes WHERE project_id = ?1 AND parent_id IS ?2
         ORDER BY sort_order",
        &[json!(PROJECT), json!(parent)],
        "all",
    )?;
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["sort_order"], "a1");
    assert_eq!(rows[1]["id"], restored.new_id);
    assert!(rows[1]["sort_order"].as_str().unwrap() > "a1");
    Ok(())
}

#[test]
fn scene_uses_a_free_sibling_key() -> anyhow::Result<()> {
    check_restore("scene", scene("parent"), Some("parent"))
}

#[test]
fn grid_chapter_uses_a_free_sibling_key() -> anyhow::Result<()> {
    check_restore(
        "grid-chapter",
        json!({ "title": "Chapter", "parentId": "parent", "sortOrder": "a1" }),
        Some("parent"),
    )
}

#[test]
fn missing_parent_uses_a_free_root_key() -> anyhow::Result<()> {
    check_restore("scene", scene("missing"), None)
}
