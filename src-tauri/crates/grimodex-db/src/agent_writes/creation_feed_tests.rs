use super::*;
use crate::{domain_writes as tree, foreshadow};
use anyhow::Context;
use serde::de::DeserializeOwned;

const PROJECT: &str = "feed-project";
const ENTITY: &str = "00000000-0000-4000-8000-000000000001";
const NOW: &str = "2026-08-13T01:00:00Z";

fn test_db() -> Database {
    let db = crate::test_support::current_schema_memory().unwrap();
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects (id, title) VALUES ('feed-project', 'Test');
             INSERT OR IGNORE INTO codex_types (id, project_id, slug, label)
                VALUES ('character-type', 'feed-project', 'character', 'Character');
             INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
                VALUES ('root', 'feed-project', 'folder', 'Root', 'a0'),
                       ('linked-scene', 'feed-project', 'scene', 'Scene', 'a1');
             INSERT INTO codex_entries (id, project_id, type, name)
                VALUES ('participant', 'feed-project', 'character', 'Participant');",
        )?;
        crate::narrative_extraction::ensure_scope_registry_in_tx(conn, PROJECT, NOW)?;
        Ok(())
    })
    .unwrap();
    db
}

fn payload<T: DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).unwrap()
}

fn human_context(request: &str) -> RendererCanonicalWriteContext {
    payload(json!({
        "requestId": request,
        "eventUid": format!("{request}-event"),
        "origin": "human",
        "authorityRoute": "human-direct",
        "caller": "human-ui",
        "controls": HUMAN_DIRECT_CONTROLS,
    }))
}

fn human_payload(context: &RendererCanonicalWriteContext) -> Value {
    let mut value = serde_json::to_value(context).unwrap();
    value["projectId"] = json!(PROJECT);
    value["sessionId"] = json!("session");
    value
}

fn undo_create(db: &Database, created: &Value) -> anyhow::Result<()> {
    agent_undo_journal_impl(
        db,
        payload(json!({
            "requestId": "undo-request", "projectId": PROJECT, "sessionId": "session",
            "journalId": created["undoJournalId"], "direction": "undo", "origin": "undo",
            "authorityRoute": "history-replay", "caller": "undo-redo-command",
            "controls": HISTORY_REPLAY_CONTROLS,
        })),
    )
    .context("undo create")?;
    Ok(())
}

fn assert_deleted(db: &Database, table: &str) {
    db.with_conn(|conn| {
        let count: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM {table} WHERE project_id = ?1 AND id = ?2"),
            [PROJECT, ENTITY],
            |row| row.get(0),
        )?;
        assert_eq!(count, 0);
        Ok(())
    })
    .unwrap();
}

fn both_surfaces(check: impl Fn(&str) -> anyhow::Result<()>) {
    let ai = check("in-app-agent");
    let mcp = check("mcp");
    assert!(ai.is_ok() && mcp.is_ok(), "AI: {ai:#?}\nMCP: {mcp:#?}");
}

fn create_codex(db: &Database, surface: &str) -> anyhow::Result<Value> {
    let create = payload(json!({
        "requestId": "create-request", "projectId": PROJECT, "sessionId": "session",
        "surface": surface, "entryId": ENTITY, "typeSlug": "character", "name": "First name",
        "summary": "First summary", "authorshipSpans": [],
    }));
    if surface == "mcp" {
        agent_codex_create_with_tags_impl(db, create, Some(&["Example".into()]))
    } else {
        renderer_codex_create_impl(
            db,
            create,
            tests::renderer_agent_context("create-request", "create-event"),
        )
    }
    .context("create Codex entry")
}

#[test]
fn codex_create_then_journal_undo() {
    both_surfaces(|surface| {
        let db = test_db();
        undo_create(&db, &create_codex(&db, surface)?)?;
        assert_deleted(&db, "codex_entries");
        Ok(())
    });
}

#[test]
fn codex_create_then_human_edit_and_delete() {
    both_surfaces(|surface| {
        let db = test_db();
        let created = create_codex(&db, surface)?;
        let mut context = human_context("edit-request");
        context.canonical_payload = Some(json!({"fields": ["name"]}));
        let edited = renderer_codex_update_impl(
            &db,
            payload(json!({
                "projectId": PROJECT, "sessionId": "session", "surface": "manual",
                "entryId": ENTITY, "baseVersion": created["version"], "name": "Edited name",
            })),
            context,
        )
        .context("edit Codex entry")?;
        let mut context = human_context("delete-request");
        context.canonical_payload = Some(json!({"name": "Edited name", "type": "character"}));
        renderer_codex_delete_impl(
            &db,
            payload(json!({
                "projectId": PROJECT, "sessionId": "session", "surface": "manual",
                "entryId": ENTITY, "baseVersion": edited["version"],
            })),
            context,
        )
        .context("delete Codex entry")?;
        assert_deleted(&db, "codex_entries");
        Ok(())
    });
}

fn create_event(db: &Database, surface: &str) -> anyhow::Result<Value> {
    let mut create = json!({
        "requestId": "create-request", "projectId": PROJECT, "sessionId": "session",
        "surface": surface, "eventId": ENTITY, "title": "First event", "startTime": 10,
        "startGranularity": "day", "participantCodexIds": ["participant"],
        "sceneIds": ["linked-scene"],
    });
    if surface == "mcp" {
        agent_event_create_impl(db, payload(create))
    } else {
        create["detail"] = json!(r#"{"type":"doc","content":[{"type":"paragraph"}]}"#);
        agent_event_create_with_authority_impl(
            db,
            payload(create),
            Some(tests::renderer_agent_context(
                "create-request",
                "create-event",
            )),
        )
    }
    .context("create Chronicle event")
}

#[test]
fn event_create_then_journal_undo() {
    both_surfaces(|surface| {
        let db = test_db();
        undo_create(&db, &create_event(&db, surface)?)?;
        assert_deleted(&db, "events");
        Ok(())
    });
}

#[test]
fn event_create_then_human_edit_and_delete() {
    both_surfaces(|surface| {
        let db = test_db();
        let created = create_event(&db, surface)?;
        let edited = agent_event_update_with_authority_impl(
            &db,
            payload(json!({
                "projectId": PROJECT, "sessionId": "session", "surface": "manual",
                "eventId": ENTITY, "baseVersion": created["version"], "title": "Edited event",
            })),
            human_context("edit-request"),
        )
        .context("edit Chronicle event")?;
        agent_event_delete_with_authority_impl(
            &db,
            payload(json!({
                "projectId": PROJECT, "sessionId": "session", "surface": "manual",
                "eventId": ENTITY, "baseVersion": edited["version"],
            })),
            human_context("delete-request"),
        )
        .context("delete Chronicle event")?;
        assert_deleted(&db, "events");
        Ok(())
    });
}

fn create_foreshadow(db: &Database, surface: &str) -> anyhow::Result<Value> {
    let create = payload(json!({
        "requestId": "create-request", "projectId": PROJECT, "sessionId": "session",
        "foreshadowId": ENTITY, "title": "First foreshadow", "intent": "Something to reveal",
    }));
    if surface == "mcp" {
        agent_foreshadow_create_with_surface_impl(db, create, surface)
    } else {
        renderer_agent_foreshadow_create_impl(
            db,
            create,
            tests::renderer_agent_context("create-request", "create-event"),
        )
    }
    .context("create foreshadow")
}

#[test]
fn foreshadow_create_then_journal_undo() {
    both_surfaces(|surface| {
        let db = test_db();
        undo_create(&db, &create_foreshadow(&db, surface)?)?;
        assert_deleted(&db, "foreshadows");
        Ok(())
    });
}

#[test]
fn foreshadow_create_then_human_edit_and_delete() {
    both_surfaces(|surface| {
        let db = test_db();
        let created = create_foreshadow(&db, surface)?;
        let context = human_context("edit-request");
        let mut edit = human_payload(&context);
        edit["baseVersion"] = created["version"].clone();
        edit["title"] = json!("Edited foreshadow");
        let edited = foreshadow::update_with_renderer_authority(
            &db,
            ENTITY.into(),
            payload(edit),
            Some(context),
        )
        .context("edit foreshadow")?;
        let context = human_context("delete-request");
        let mut delete = human_payload(&context);
        delete["id"] = json!(ENTITY);
        delete["baseVersion"] = edited["version"].clone();
        foreshadow::delete_with_renderer_authority(&db, payload(delete), Some(context))
            .context("delete foreshadow")?;
        assert_deleted(&db, "foreshadows");
        Ok(())
    });
}

fn create_tree_node(db: &Database, node_type: &str) -> Value {
    let context = tests::renderer_agent_context("create-request", "create-request");
    tree::apply_ai_tree_plan(
        db,
        payload(json!({
            "requestId": context.request_id, "projectId": PROJECT, "sessionId": "session",
            "surface": "in-app-agent", "kind": "scaffold", "updatedAt": NOW,
            "authorityRoute": context.authority_route, "caller": context.caller,
            "controls": context.controls, "provenance": context.provenance,
            "creates": [{
                "tempId": "tmp:new", "id": ENTITY, "parentId": "root", "nodeType": node_type,
                "title": "First node", "sortOrder": "a0",
            }],
            "updates": [],
            "ops": [{
                "op": "create", "tempId": "tmp:new", "parentRef": "root", "nodeType": node_type,
                "title": "First node", "pos": {},
            }],
        })),
    )
    .expect("apply AI scaffold")
}

fn undo_tree_create(node_type: &str) {
    let db = test_db();
    let created = create_tree_node(&db, node_type);
    tree::undo_ai_tree_plan(
        &db,
        payload(json!({
            "requestId": "undo-request", "projectId": PROJECT, "sessionId": "session",
            "updatedAt": "2026-08-13T01:01:00Z", "authorityRoute": "history-replay",
            "caller": "history-controller", "controls": HISTORY_REPLAY_CONTROLS,
            "originalTransactionId": created["maintenanceTransactionId"],
            "undoJournalId": created["undoJournalId"], "expectedVersions": created["versions"],
        })),
    )
    .expect("undo AI scaffold");
    assert_deleted(&db, "tree_nodes");
}

fn edit_then_delete_tree_node(node_type: &str) {
    let db = test_db();
    let created = create_tree_node(&db, node_type);
    let context = human_context("edit-request");
    let mut edit = human_payload(&context);
    edit["nodeId"] = json!(ENTITY);
    edit["baseVersion"] = created["versions"][0]["version"].clone();
    edit["bumpVersion"] = json!(true);
    edit["updatedAt"] = json!("2026-08-13T01:01:00Z");
    edit["patch"] = json!({"title": "Edited node"});
    tree::tree_node_patch_with_authority(&db, payload(edit), Some(context))
        .expect("edit node title");
    let context = human_context("delete-request");
    let mut delete = human_payload(&context);
    delete["nodeId"] = json!(ENTITY);
    tree::tree_node_delete_with_authority(&db, payload(delete), Some(context))
        .expect("delete node");
    assert_deleted(&db, "tree_nodes");
}

#[test]
fn scene_create_then_journal_undo() {
    undo_tree_create("scene");
}

#[test]
fn scene_create_then_human_edit_and_delete() {
    edit_then_delete_tree_node("scene");
}

#[test]
fn folder_create_then_journal_undo() {
    undo_tree_create("folder");
}

#[test]
fn folder_create_then_human_edit_and_delete() {
    edit_then_delete_tree_node("folder");
}

#[test]
fn note_create_then_journal_undo() {
    undo_tree_create("note");
}

#[test]
fn note_create_then_human_edit_and_delete() {
    edit_then_delete_tree_node("note");
}
