use super::*;
use crate::agent_writes::{
    agent_foreshadow_update_with_request_impl, renderer_agent_foreshadow_update_impl,
    tests::renderer_agent_context, AgentForeshadowUpdatePayload,
};

const CASES: &str = include_str!("../../../tests/fixtures/foreshadow_ai_visibility_cases.json");

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap()
}

fn cases(fixture: &Value) -> &[Value] {
    fixture["cases"].as_array().unwrap()
}

fn seeded() -> anyhow::Result<(Database, Value)> {
    seed(test_db())
}

fn seed(db: Database) -> anyhow::Result<(Database, Value)> {
    let fixture: Value = serde_json::from_str(CASES)?;
    assert_eq!(fixture["schemaVersion"], 1);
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
fn only_ai_label_rows_omit_excluded_and_archived_setups() -> anyhow::Result<()> {
    let (db, _) = seeded()?;
    let id = "excluded-note-and-scene";
    let open = || list_open_for_context(&db, "project".into());
    let author = || list_with_labels(&db, "project".into());
    let rows = |list: ForeshadowListWithLabelsResponse, id: &str| {
        list.setups
            .into_iter()
            .filter(|s| s["foreshadow_id"] == id)
            .collect::<Vec<_>>()
    };
    db.execute(
        "UPDATE foreshadow_setups SET strength = 'subtle' WHERE scene_id = 'excluded-note'",
        &[],
        "run",
    )?;
    let before = rows(open()?, id);
    assert_eq!(rows(author()?, id).len(), 2);
    let context = get_scene_context(&db, "payoff".into())?.setup_scene_rows;
    db.execute(
        "DELETE FROM foreshadow_setups WHERE foreshadow_id = ? AND scene_id = 'excluded-note'",
        &[json!(id)],
        "run",
    )?;
    assert_eq!(rows(author()?, id).len(), 1);
    assert_eq!(before, rows(open()?, id));
    assert_eq!(before.len(), 1);
    assert_eq!(
        context,
        get_scene_context(&db, "payoff".into())?.setup_scene_rows
    );
    assert_eq!(rows(open()?, "suppress-note").len(), 1);
    assert!(rows(open()?, "archived-scene-only").is_empty());
    Ok(())
}

fn update(db: &Database, surface: &str, id: &str) -> anyhow::Result<Value> {
    update_at(db, surface, id, 0)
}

fn update_at(db: &Database, surface: &str, id: &str, version: i64) -> anyhow::Result<Value> {
    let request = format!("update-{surface}-{id}");
    let payload: AgentForeshadowUpdatePayload = serde_json::from_value(json!({
        "requestId": request, "projectId": "project", "sessionId": "session",
        "foreshadowId": id, "baseVersion": version, "loadBearing": "critical"
    }))?;
    if surface == "in-app-agent" {
        renderer_agent_foreshadow_update_impl(
            db,
            payload,
            renderer_agent_context(&request, &format!("{request}:event")),
        )
    } else {
        agent_foreshadow_update_with_request_impl(db, payload, &request, surface)
    }
}

fn assert_rejected(db: &Database, surface: &str) -> anyhow::Result<()> {
    let state = || -> anyhow::Result<_> {
        let tables = [
            "foreshadows",
            "undo_journal",
            "change_events",
            "narrative_change_events",
            "narrative_field_authority",
        ];
        Ok((
            get(db, "suppress-note".into())?,
            tables.map(|t| table_count(db, t)),
        ))
    };
    let before = state()?;
    let missing = update(db, surface, "missing").unwrap_err().to_string();
    assert_eq!(missing, "foreshadow not found in project");
    for version in [0, 7] {
        let denied = update_at(db, surface, "suppress-note", version).unwrap_err();
        assert_eq!(format!("{denied:#}"), missing, "version {version}");
    }
    assert_eq!(state()?, before);
    Ok(())
}

const EXCLUDE: &str = "UPDATE tree_nodes SET context_mode = 'hidden' WHERE id = 'suppress-note'";

#[test]
fn update_rechecks_visibility_in_the_writer() -> anyhow::Result<()> {
    let (db, _) = seeded()?;
    let open = list_open_for_context(&db, "project".into())?;
    assert!(column(&open.foreshadows, "id").contains("suppress-note"));
    for surface in ["in-app-agent", "mcp", "unknown"] {
        let stale = update_at(&db, surface, "suppress-note", 7).unwrap_err();
        assert!(stale.to_string().contains("FORESHADOW_VERSION_MISMATCH"));
    }
    db.execute(EXCLUDE, &[], "run")?;
    for surface in ["in-app-agent", "mcp", "unknown"] {
        assert_rejected(&db, surface)?;
    }
    Ok(())
}

#[test]
fn update_rechecks_exclusion_committed_by_a_second_connection() -> anyhow::Result<()> {
    let path = std::env::temp_dir().join(format!("foreshadow-{}.db", uuid::Uuid::new_v4()));
    let db = Database::new(&path)?;
    db.migrate()?;
    let (db, _) = seed(db)?;
    let open = list_open_for_context(&db, "project".into())?;
    assert!(column(&open.foreshadows, "id").contains("suppress-note"));
    let author = Connection::open(&path)?;
    assert_eq!(author.execute(EXCLUDE, [])?, 1);
    assert_rejected(&db, "mcp")?;
    drop(author);
    drop(db);
    std::fs::remove_file(path)?;
    Ok(())
}

#[test]
fn visible_updates_and_author_surfaces_keep_their_behavior() -> anyhow::Result<()> {
    for surface in ["in-app-agent", "mcp", "unknown", "manual", "import"] {
        let (db, _) = seeded()?;
        for id in [
            "scene",
            "no-setup",
            "suppress-note",
            "excluded-note-and-scene",
        ] {
            assert_eq!(update(&db, surface, id)?["version"], 1, "{surface}: {id}");
        }
        if matches!(surface, "manual" | "import") {
            assert_eq!(update(&db, surface, "one-excluded-note")?["version"], 1);
        } else {
            let receipt = update(&db, surface, "suppress-note")?;
            db.execute(EXCLUDE, &[], "run")?;
            // 道具の事前確認を通らない直接の再送では、取引内の既存の結果が先。
            assert_eq!(update(&db, surface, "suppress-note")?, receipt);
        }
    }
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
