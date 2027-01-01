use super::*;

const CASES: &str = include_str!("../../../tests/fixtures/foreshadow_ai_visibility_cases.json");

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap()
}

fn cases(fixture: &Value) -> &[Value] {
    fixture["cases"].as_array().unwrap()
}

fn seeded() -> anyhow::Result<(Database, Value)> {
    let fixture: Value = serde_json::from_str(CASES)?;
    assert_eq!(fixture["schemaVersion"], 1);
    let db = test_db();
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects (id, title) VALUES ('project', 'Story'), ('other', 'Other');",
        )?;
        conn.pragma_update(None, "foreign_keys", false)?;
        for (id, node) in fixture["nodes"].as_object().unwrap() {
            conn.execute(
                "INSERT INTO tree_nodes
                   (id, project_id, parent_id, node_type, title, context_mode, archived_at)
                 VALUES (?1, ?2, ?3, ?4, ?1, ?5, ?6)",
                params![
                    id,
                    node["project"].as_str().unwrap_or("project"),
                    node["parent"].as_str(),
                    text(node, "nodeType"),
                    node["contextMode"].as_str(),
                    (node["archived"] == true).then_some("2026-01-01T00:00:00Z"),
                ],
            )?;
        }
        for case in cases(&fixture) {
            let id = text(case, "id");
            conn.execute(
                "INSERT INTO foreshadows
                   (id, project_id, title, intent, notes, payoff_scene_id, created_at, updated_at)
                 VALUES (?1, 'project', ?1, ?1, ?1, 'payoff', 1, 1)",
                [id],
            )?;
            for (index, setup) in case["setups"].as_array().unwrap().iter().enumerate() {
                conn.execute(
                    "INSERT INTO foreshadow_setups
                       (id, foreshadow_id, scene_id, from_pos, to_pos, kind, is_orphan,
                        semantic_key, created_at, updated_at)
                     VALUES (?1, ?2, ?3, 0, 1, 'designated_existing', ?4, ?1, 1, 1)",
                    params![
                        format!("{id}:{index}"),
                        id,
                        text(setup, "node"),
                        setup["orphan"].as_bool().unwrap(),
                    ],
                )?;
            }
        }
        conn.pragma_update(None, "foreign_keys", true)?;
        Ok(())
    })?;
    Ok((db, fixture))
}

fn visible_ids(fixture: &Value, filter: impl Fn(&Value) -> bool) -> BTreeSet<String> {
    cases(fixture)
        .iter()
        .filter(|case| case["visible"].as_bool().unwrap() && filter(case))
        .map(|case| text(case, "id").to_owned())
        .collect()
}

fn column(rows: &[Value], key: &str) -> BTreeSet<String> {
    rows.iter().map(|row| text(row, key).to_owned()).collect()
}

#[test]
fn open_list_follows_the_setup_placement_cases() -> anyhow::Result<()> {
    let (db, fixture) = seeded()?;
    let listed = list_open_for_context(&db, "project".to_owned())?;
    assert_eq!(
        column(&listed.foreshadows, "id"),
        visible_ids(&fixture, |_| true)
    );
    Ok(())
}

#[test]
fn scene_payoffs_follow_the_setup_placement_cases() -> anyhow::Result<()> {
    let (db, fixture) = seeded()?;
    let context = get_scene_context(&db, "payoff".to_owned())?;
    assert_eq!(
        column(&context.payoffs, "id"),
        visible_ids(&fixture, |_| true)
    );
    Ok(())
}

#[test]
fn scene_setups_follow_the_setup_placement_cases() -> anyhow::Result<()> {
    let (db, fixture) = seeded()?;
    for node in fixture["nodes"].as_object().unwrap().keys() {
        let context = get_scene_context(&db, node.clone())?;
        let planted_here = |case: &Value| {
            case["setups"]
                .as_array()
                .unwrap()
                .iter()
                .any(|setup| setup["node"] == node.as_str())
        };
        assert_eq!(
            column(&context.setups, "title"),
            visible_ids(&fixture, planted_here),
            "{node}"
        );
    }
    Ok(())
}
