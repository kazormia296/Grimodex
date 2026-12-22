use super::*;
use crate::chat_typed_writes as chat;

const ROUTES: [&str; 4] = ["messages", "by-ids", "session", "project"];
/// Every chat value starts with this, so a record that copied one is found.
const CHAT_MARK: &str = "zz-chat";

fn seed_chat(db: &Database) -> Result<()> {
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO chat_sessions (id, project_id, title)
             VALUES ('zz-chat-session', ?1, 'zz-chat-title')",
            [PROJECT],
        )?;
        conn.execute(
            "INSERT INTO chat_messages (id, session_id, role, content)
             VALUES ('zz-chat-message', 'zz-chat-session', 'assistant', 'zz-chat-text')",
            [],
        )?;
        Ok(())
    })
}

fn create_sourced_rows(db: &Database) -> Result<()> {
    snippet_writes::create(
        db,
        dto(wire(
            &human(),
            json!({
                "snippetId": "snippet", "title": "Original", "content": DOC,
                "contentSource": "human", "sceneId": "scene",
                "sourceChatMessageId": "zz-chat-message",
                "canonicalPayload": {"title": "Original", "sceneId": "scene"},
            }),
        )),
    )?;
    let mut context = human();
    context.canonical_payload =
        Some(json!({"name": "Codex", "type": "character", "parentId": null}));
    let fields = wire(
        &context,
        json!({
            "entryId": "codex", "typeSlug": "character", "name": "Codex",
            "sourceChatMessageId": "zz-chat-message", "authorshipSpans": [],
        }),
    );
    renderer_codex_create_impl(db, dto(fields), context)?;
    Ok(())
}

fn delete_chat(db: &Database, route: &str) -> Result<()> {
    match route {
        "messages" => {
            chat::delete_messages(
                db,
                dto(json!({"projectId": PROJECT, "sessionId": "zz-chat-session",
                    "messageIds": ["zz-chat-message"]})),
            )?;
        }
        // The conversation memory deletes with ids only.
        "by-ids" => {
            chat::delete_messages_by_ids(db, dto(json!({"messageIds": ["zz-chat-message"]})))?;
        }
        "session" => {
            chat::delete_session(
                db,
                dto(json!({"projectId": PROJECT, "sessionId": "zz-chat-session"})),
            )?;
        }
        "project" => {
            chat::clear_project_history(db, dto(json!({"projectId": PROJECT})))?;
        }
        other => panic!("unknown route {other}"),
    }
    Ok(())
}

/// Every column of every record table, as one text per row.
fn record_rows(db: &Database) -> Result<Vec<String>> {
    db.with_conn(|conn| {
        let mut out = Vec::new();
        for table in [
            "change_events",
            "narrative_change_transactions",
            "narrative_change_events",
            "narrative_change_object_heads",
        ] {
            let mut statement = conn.prepare(&format!("SELECT * FROM {table}"))?;
            let columns = statement.column_count();
            let rows = statement.query_map([], |row| {
                let mut text = table.to_string();
                for index in 0..columns {
                    text.push('|');
                    text.push_str(&format!(
                        "{:?}",
                        row.get::<_, rusqlite::types::Value>(index)?
                    ));
                }
                Ok(text)
            })?;
            out.extend(rows.collect::<rusqlite::Result<Vec<_>>>()?);
        }
        out.sort();
        Ok(out)
    })
}

fn chat_rows(db: &Database) -> Result<(i64, i64, i64)> {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT (SELECT count(*) FROM chat_sessions),
                    (SELECT count(*) FROM chat_messages),
                    (SELECT count(*) FROM codex_entries WHERE source_chat_message_id IS NOT NULL)
                    + (SELECT count(*) FROM snippets WHERE source_chat_message_id IS NOT NULL)",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?)
    })
}

fn unlink_payloads(db: &Database) -> Result<Vec<Value>> {
    db.with_conn(|conn| {
        let mut statement =
            conn.prepare("SELECT payload FROM change_events WHERE op_type = 'chat.source-unlink'")?;
        let payloads = statement
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        payloads
            .iter()
            .map(|payload| Ok(serde_json::from_str(payload)?))
            .collect()
    })
}

fn scene_in_folder(db: &Database) -> Result<()> {
    create_node(db, "folder", "folder", None, "a0")?;
    create_node(db, "scene", "scene", Some("folder"), "a0")?;
    Ok(())
}

#[test]
fn deleting_a_chat_keeps_its_snippet_and_codex_entry_writable() -> Result<()> {
    for route in ROUTES {
        let db = db()?;
        scene_in_folder(&db)?;
        seed_chat(&db)?;
        create_sourced_rows(&db)?;
        let before = record_rows(&db)?;

        delete_chat(&db, route)?;

        assert_eq!(
            unlink_payloads(&db)?,
            vec![json!({"codexEntryIds": ["codex"], "snippetIds": ["snippet"]})],
            "{route}"
        );
        for added in record_rows(&db)?
            .into_iter()
            .filter(|row| !before.contains(row))
        {
            // The fixed writer name is the only place "chat" may appear.
            assert!(!added.contains(CHAT_MARK), "{route}: {added}");
        }

        snippet_writes::update(
            &db,
            dto(wire(
                &human(),
                json!({
                    "snippetId": "snippet", "baseVersion": stamp(&db, "snippets", "snippet")?.0,
                    "title": "After the chat", "canonicalPayload": {"fields": ["title"]},
                }),
            )),
        )?;
        delete_node(&db, "scene")?;
        delete_node(&db, "folder")?;
        edit_and_delete_snippet(&db, "snippet")?;
        delete_codex(&db, human())?;
    }
    Ok(())
}

#[test]
fn deleting_a_chat_without_sourced_rows_records_nothing() -> Result<()> {
    for route in ROUTES {
        let db = db()?;
        seed_chat(&db)?;
        let before = record_rows(&db)?;
        delete_chat(&db, route)?;
        assert_eq!(record_rows(&db)?, before, "{route}");
    }
    Ok(())
}

/// The shape a project has after an upgrade: rows with a chat source and no
/// recorded state to continue from.
#[test]
fn rows_without_a_recorded_state_do_not_stop_a_chat_deletion() -> Result<()> {
    for route in ROUTES {
        let db = db()?;
        seed_chat(&db)?;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_entries (id, project_id, name, source_chat_message_id)
                 VALUES ('codex', ?1, 'Codex', 'zz-chat-message')",
                [PROJECT],
            )?;
            conn.execute(
                "INSERT INTO snippets (id, project_id, title, source_chat_message_id)
                 VALUES ('snippet', ?1, 'Snippet', 'zz-chat-message')",
                [PROJECT],
            )?;
            Ok(())
        })?;

        delete_chat(&db, route)?;

        assert_eq!(chat_rows(&db)?.2, 0, "{route}");
        edit_and_delete_snippet(&db, "snippet")?;
        delete_codex(&db, human())?;
    }
    Ok(())
}

#[test]
fn a_row_already_out_of_step_refuses_the_deletion_and_changes_nothing() -> Result<()> {
    for route in ROUTES {
        let db = db()?;
        scene_in_folder(&db)?;
        seed_chat(&db)?;
        create_sourced_rows(&db)?;
        db.with_conn(|conn| {
            conn.execute("UPDATE snippets SET title = 'Unrecorded'", [])?;
            Ok(())
        })?;
        let records = record_rows(&db)?;
        let rows = chat_rows(&db)?;

        let refused = delete_chat(&db, route).expect_err(route).to_string();

        assert!(
            refused.contains("NARRATIVE_CHANGE_FEED_DISCONTINUITY"),
            "{route}: {refused}"
        );
        assert_eq!(record_rows(&db)?, records, "{route}");
        assert_eq!(chat_rows(&db)?, rows, "{route}");
    }
    Ok(())
}
