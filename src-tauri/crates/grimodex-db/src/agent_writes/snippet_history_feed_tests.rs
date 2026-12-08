use super::*;
use crate::snippet_writes;

const PROJECT: &str = "feed-project";
const SNIPPET: &str = "feed-snippet";
const TITLE: &str = "First title";
const CONTENT: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"First draft"}]}]}"#;

fn test_db() -> Database {
    let db = crate::test_support::current_schema_memory().expect("current schema");
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO projects (id, title, language) VALUES (?1, 'Project', 'ja')",
            [PROJECT],
        )?;
        Ok(())
    })
    .expect("seed project");
    db
}

fn create(db: &Database, surface: &str) -> Value {
    let payload = AgentSnippetCreatePayload {
        request_id: Some("create-request".into()),
        snippet_id: Some(SNIPPET.into()),
        project_id: PROJECT.into(),
        session_id: "session".into(),
        title: TITLE.into(),
        content: Some(CONTENT.into()),
        scene_id: None,
        source_chat_message_id: None,
        model: None,
        chat_message_id: None,
        trace_id: None,
        authorship_spans: vec![AuthorshipSpanInput {
            from_pos: 0,
            to_pos: 11,
            source: "ai".into(),
            model: None,
            timestamp: None,
            chat_msg_id: None,
            trace_id: None,
        }],
    };
    if surface == "mcp" {
        agent_snippet_create_with_surface_impl(db, payload, "mcp")
    } else {
        renderer_agent_snippet_create_impl(
            db,
            payload,
            tests::renderer_agent_context("create-request", "create-event"),
        )
    }
    .expect("create snippet")
}

fn writer_payload(request: &str, route: &str) -> Value {
    let (origin, caller) = match route {
        "human-direct" => ("human", "human-ui"),
        "interpreter-projection" => ("ai-apply", "reconciler"),
        _ => unreachable!(),
    };
    json!({
        "requestId": request,
        "eventUid": format!("{request}-event"),
        "sessionId": "session",
        "projectId": PROJECT,
        "snippetId": SNIPPET,
        "origin": origin,
        "caller": caller,
        "authorityRoute": route,
        "controls": required_controls_for_route(route).unwrap(),
    })
}

fn edit(db: &Database, route: &str, version: &Value, title: &str) -> Value {
    let request = format!("{route}-edit");
    let mut payload = writer_payload(&request, route);
    payload["baseVersion"] = version.clone();
    payload["title"] = json!(title);
    payload["canonicalPayload"] = json!({ "fields": ["title"] });
    snippet_writes::update(db, serde_json::from_value(payload).unwrap())
        .expect("edit created snippet")
}

fn delete(db: &Database, version: &Value, title: &str) {
    let mut payload = writer_payload("delete-request", "human-direct");
    payload["baseVersion"] = version.clone();
    payload["canonicalPayload"] = json!({ "title": title });
    snippet_writes::delete(db, serde_json::from_value(payload).unwrap())
        .expect("delete created snippet");
    assert_deleted(db);
}

fn assert_deleted(db: &Database) {
    db.with_conn(|conn| {
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM snippets WHERE project_id = ?1 AND id = ?2",
            [PROJECT, SNIPPET],
            |row| row.get(0),
        )?;
        assert_eq!(count, 0);
        Ok(())
    })
    .unwrap();
}

fn undo_create(surface: &str) {
    let db = test_db();
    let created = create(&db, surface);
    agent_undo_journal_impl(
        &db,
        AgentUndoJournalPayload {
            request_id: "undo-request".into(),
            project_id: PROJECT.into(),
            session_id: "session".into(),
            journal_id: created["undoJournalId"].as_str().unwrap().into(),
            direction: "undo".into(),
            authority_route: "history-replay".into(),
            origin: "undo".into(),
            caller: "undo-redo-command".into(),
            controls: required_controls_for_route("history-replay")
                .unwrap()
                .iter()
                .map(|control| (*control).into())
                .collect(),
        },
    )
    .expect("undo snippet creation");
    assert_deleted(&db);
}

fn replay_then_edit_and_delete(surface: &str) {
    let db = test_db();
    let created = create(&db, surface);
    for direction in ["undo", "redo"] {
        agent_undo_journal_impl(
            &db,
            AgentUndoJournalPayload {
                request_id: format!("{direction}-request"),
                project_id: PROJECT.into(),
                session_id: "session".into(),
                journal_id: created["undoJournalId"].as_str().unwrap().into(),
                direction: direction.into(),
                authority_route: "history-replay".into(),
                origin: direction.into(),
                caller: "undo-redo-command".into(),
                controls: required_controls_for_route("history-replay")
                    .unwrap()
                    .iter()
                    .map(|control| (*control).into())
                    .collect(),
            },
        )
        .expect("replay snippet creation");
    }
    let version: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT version FROM snippets WHERE id = ?1",
                [SNIPPET],
                |row| row.get(0),
            )?)
        })
        .unwrap();
    let edited = edit(&db, "human-direct", &json!(version), "Edited title");
    delete(&db, &edited["version"], "Edited title");
}

fn edit_then_delete(surface: &str) {
    let db = test_db();
    let created = create(&db, surface);
    let edited = edit(&db, "human-direct", &created["version"], "Edited title");
    assert_eq!(edited["version"], 2);
    delete(&db, &edited["version"], "Edited title");
}

#[test]
fn ai_create_then_human_edit_and_delete() {
    edit_then_delete("in-app-agent");
}

#[test]
fn ai_create_then_direct_human_delete() {
    let db = test_db();
    let created = create(&db, "in-app-agent");
    delete(&db, &created["version"], TITLE);
}

#[test]
fn ai_create_then_journal_undo() {
    undo_create("in-app-agent");
}

#[test]
fn mcp_create_then_human_edit_and_delete() {
    edit_then_delete("mcp");
}

#[test]
fn mcp_create_then_direct_human_delete() {
    let db = test_db();
    let created = create(&db, "mcp");
    delete(&db, &created["version"], TITLE);
}

#[test]
fn mcp_create_then_journal_undo() {
    undo_create("mcp");
}

#[test]
fn ai_create_then_ai_edit_and_human_delete() {
    let db = test_db();
    let created = create(&db, "in-app-agent");
    let edited = edit(
        &db,
        "interpreter-projection",
        &created["version"],
        "AI title",
    );
    assert_eq!(edited["version"], 2);
    delete(&db, &edited["version"], "AI title");
}

#[test]
fn ai_edit_of_human_created_snippet_then_human_edit_and_delete() {
    let db = test_db();
    let mut payload = writer_payload("create-request", "human-direct");
    payload["title"] = json!(TITLE);
    payload["content"] = json!(CONTENT);
    payload["contentSource"] = json!("human");
    let created = snippet_writes::create(&db, serde_json::from_value(payload).unwrap())
        .expect("human creates snippet");
    let ai_edited = edit(
        &db,
        "interpreter-projection",
        &created["version"],
        "AI title",
    );
    let edited = edit(&db, "human-direct", &ai_edited["version"], "Edited title");
    assert_eq!(edited["version"], 3);
    delete(&db, &edited["version"], "Edited title");
}

#[test]
fn ai_create_undo_redo_then_human_edit_and_delete() {
    replay_then_edit_and_delete("in-app-agent");
}

#[test]
fn mcp_create_undo_redo_then_human_edit_and_delete() {
    replay_then_edit_and_delete("mcp");
}
