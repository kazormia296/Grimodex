use super::*;
use serde_json::Value;
use std::collections::BTreeSet;

const CASES: &str =
    include_str!("../../../../grimodex-db/tests/fixtures/foreshadow_ai_visibility_cases.json");

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap()
}

fn cases(fixture: &Value) -> &[Value] {
    fixture["cases"].as_array().unwrap()
}

fn seeded() -> Result<(grimodex_db::Database, Value)> {
    let fixture: Value = serde_json::from_str(CASES)?;
    assert_eq!(fixture["schemaVersion"], 1);
    let db = grimodex_db::Database::new(Path::new(":memory:"))?;
    db.migrate()?;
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

fn visible_ids(fixture: &Value) -> BTreeSet<String> {
    cases(fixture)
        .iter()
        .filter(|case| case["visible"].as_bool().unwrap())
        .map(|case| text(case, "id").to_owned())
        .collect()
}

#[test]
fn open_list_follows_the_setup_placement_cases() -> Result<()> {
    let (database, fixture) = seeded()?;
    database.with_conn(|conn| {
        for include_settled in [false, true] {
            conn.execute(
                "UPDATE foreshadows SET payoff_confirmed = ?1",
                [include_settled],
            )?;
            let listed: BTreeSet<String> = list_open_foreshadows(conn, "project", include_settled)?
                .into_iter()
                .map(|row| row.id)
                .collect();
            assert_eq!(listed, visible_ids(&fixture), "{include_settled}");
        }
        Ok(())
    })
}

#[test]
fn open_list_counts_match_the_in_app_context() -> Result<()> {
    let (database, _) = seeded()?;
    database.execute(
        "UPDATE foreshadow_setups SET strength = 'subtle' WHERE scene_id = 'excluded-note'",
        &[],
        "run",
    )?;
    let wire = grimodex_db::foreshadow::list_open_for_context(&database, "project".into())?;
    let app = serde_json::to_value(wire)?;
    let setups = app["setups"].as_array().unwrap();
    database.with_conn(|conn| {
        for include_settled in [false, true] {
            for item in list_open_foreshadows(conn, "project", include_settled)? {
                let count = setups
                    .iter()
                    .filter(|s| s["foreshadow_id"] == item.id && s["is_orphan"] == 0)
                    .count();
                assert_eq!(count as i64, item.setup_count, "{}", item.id);
                if item.id == "excluded-note-and-scene" || item.id == "suppress-note" {
                    assert_eq!(item.setup_count, 1);
                    assert_eq!(item.derived_label, "seeded");
                }
            }
        }
        Ok(())
    })
}

#[test]
fn detail_follows_the_setup_placement_cases() -> Result<()> {
    let (database, fixture) = seeded()?;
    database.with_conn(|conn| {
        for state in [(0, 0), (1, 0), (0, 1)] {
            conn.execute(
                "UPDATE foreshadows SET payoff_confirmed = ?1, abandoned = ?2",
                state,
            )?;
            for case in cases(&fixture) {
                let id = text(case, "id");
                let detail = get_foreshadow_detail(conn, "project", id)?;
                assert_eq!(
                    Some(detail.is_some()),
                    case["visible"].as_bool(),
                    "{id} {state:?}"
                );
            }
        }
        Ok(())
    })
}

#[test]
fn writing_context_follows_the_setup_placement_cases() -> Result<()> {
    let (database, fixture) = seeded()?;
    database.with_conn(|conn| {
        let built = crate::tools::context::build_writing_context(conn, "project", "payoff")?
            .context("payoff scene")?;
        let built = serde_json::to_value(built)?;
        let ids = |section: &str, key: &str| -> BTreeSet<String> {
            built[section]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| text(row, key).to_owned())
                .collect()
        };
        let expected = visible_ids(&fixture);
        assert_eq!(
            (
                ids("openForeshadows", "id"),
                ids("sceneForeshadows", "foreshadowId")
            ),
            (expected.clone(), expected)
        );
        Ok(())
    })
}
