#[path = "../test-support/adapter.rs"]
mod test_support;

use grimodex_db::agent_writes::{
    agent_undo_journal_impl, agent_undo_journal_wire_impl, AgentUndoJournalPayload,
    AgentUndoJournalWire,
};
use grimodex_db::snippet_writes::{
    create, delete, update, SnippetCreatePayload, SnippetDeletePayload, SnippetUpdatePayload,
};
use grimodex_db::Database;
use serde_json::{json, Value};

fn fixture() -> Database {
    let db = test_support::current_schema_memory().expect("current-schema fixture");
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects (id, title) VALUES ('p1', 'One'), ('p2', 'Two');
             INSERT INTO tree_nodes
               (id, project_id, node_type, title, sort_order, version)
             VALUES
               ('scene-p1', 'p1', 'scene', 'One', 'a0', 0),
               ('scene-p2', 'p2', 'scene', 'Two', 'a0', 0);",
        )?;
        Ok(())
    })
    .expect("seed database");
    db
}

fn create_payload(request_id: &str) -> SnippetCreatePayload {
    serde_json::from_value(json!({
        "requestId": request_id,
        "sessionId": format!("session:{request_id}"),
        "eventUid": format!("event:{request_id}"),
        "origin": "human",
        "authorityRoute": "human-direct",
        "caller": "human-ui",
        "controls": ["runtime-policy", "actor-context", "typed-writer", "occ", "change-event", "change-feed"],
        "writesAuthorityProtectedField": false,
        "originalTransactionId": null,
        "undoJournalId": null,
        "projectId": "p1",
        "snippetId": "snippet-1",
        "title": "Before",
        "content": "{\"type\":\"doc\"}",
        "tagsCache": null,
        "contentSource": "human",
        "sceneId": "scene-p1",
        "sourceChatMessageId": null,
        "canonicalPayload": { "title": "Before", "sceneId": "scene-p1" }
    }))
    .expect("decode create payload")
}

fn update_payload(request_id: &str, base_version: i64) -> SnippetUpdatePayload {
    serde_json::from_value(json!({
        "requestId": request_id,
        "sessionId": format!("session:{request_id}"),
        "eventUid": format!("event:{request_id}"),
        "origin": "human",
        "authorityRoute": "human-direct",
        "caller": "human-ui",
        "controls": ["runtime-policy", "actor-context", "typed-writer", "occ", "change-event", "change-feed"],
        "writesAuthorityProtectedField": false,
        "originalTransactionId": null,
        "undoJournalId": null,
        "projectId": "p1",
        "snippetId": "snippet-1",
        "baseVersion": base_version,
        "title": "After",
        "canonicalPayload": { "fields": ["title"] }
    }))
    .expect("decode update payload")
}

fn delete_payload(request_id: &str, base_version: i64) -> SnippetDeletePayload {
    serde_json::from_value(json!({
        "requestId": request_id,
        "sessionId": format!("session:{request_id}"),
        "eventUid": format!("event:{request_id}"),
        "origin": "human",
        "authorityRoute": "human-direct",
        "caller": "human-ui",
        "controls": ["runtime-policy", "actor-context", "typed-writer", "occ", "change-event", "change-feed"],
        "writesAuthorityProtectedField": false,
        "originalTransactionId": null,
        "undoJournalId": null,
        "projectId": "p1",
        "snippetId": "snippet-1",
        "baseVersion": base_version,
        "canonicalPayload": { "title": "After" }
    }))
    .expect("decode delete payload")
}

fn count(db: &Database, table: &str) -> i64 {
    db.with_conn(|conn| {
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .map_err(Into::into)
    })
    .expect("count table")
}

fn replay_payload(journal_id: &str, direction: &str, request_id: &str) -> AgentUndoJournalPayload {
    AgentUndoJournalPayload {
        request_id: request_id.to_string(),
        project_id: "p1".to_string(),
        session_id: format!("session:{request_id}"),
        journal_id: journal_id.to_string(),
        direction: direction.to_string(),
        authority_route: "history-replay".to_string(),
        origin: direction.to_string(),
        caller: "undo-redo-command".to_string(),
        controls: vec![
            "original-transaction".to_string(),
            "journal-lineage".to_string(),
            "typed-writer".to_string(),
            "occ".to_string(),
            "change-event".to_string(),
            "change-feed".to_string(),
        ],
    }
}

fn replay(db: &Database, journal_id: &str, direction: &str, request_id: &str) {
    agent_undo_journal_impl(db, replay_payload(journal_id, direction, request_id))
        .expect("replay snippet journal");
}

#[test]
fn snippet_create_undo_redo_preserves_usage_count() -> anyhow::Result<()> {
    let db = fixture();
    create(&db, create_payload("create"))?;
    db.with_conn(|conn| {
        for _ in 0..7 {
            conn.execute(
                "UPDATE snippets SET usage_count = usage_count + 1 WHERE id = 'snippet-1'",
                [],
            )?;
        }
        Ok(())
    })?;
    replay(&db, "create", "undo", "undo-create");
    assert_eq!(count(&db, "snippets"), 0);
    replay(&db, "create", "redo", "redo-create");
    let restored: i64 = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT usage_count FROM snippets WHERE id = 'snippet-1'",
            [],
            |row| row.get(0),
        )?)
    })?;
    assert_eq!(restored, 7);
    Ok(())
}

#[test]
fn snippet_delete_undo_preserves_usage_count() -> anyhow::Result<()> {
    let db = fixture();
    create(&db, create_payload("create"))?;
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE snippets SET usage_count = 7 WHERE id = 'snippet-1'",
            [],
        )?;
        Ok(())
    })?;
    let mut request = delete_payload("delete", 1);
    request.collect_links = true;
    let deleted = delete(&db, request)?;
    let before = deleted["usageCount"].as_i64().expect("usage count");
    assert_eq!(before, 7);
    assert_eq!(count(&db, "snippets"), 0);

    let receipt = deleted["linkSnapshot"]["receiptId"]
        .as_str()
        .expect("receipt");
    agent_undo_journal_wire_impl(
        &db,
        AgentUndoJournalWire {
            payload: replay_payload("delete", "undo", "undo"),
            link_receipt_id: Some(receipt.into()),
            collect_links: false,
        },
    )?;
    let restored: i64 = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT usage_count FROM snippets WHERE id = 'snippet-1'",
            [],
            |row| row.get(0),
        )?)
    })?;
    assert_eq!(restored, before);
    Ok(())
}

#[test]
fn snippet_delete_redo_keeps_the_usage_count_for_the_next_undo() -> anyhow::Result<()> {
    let db = fixture();
    create(&db, create_payload("create"))?;
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE snippets SET usage_count = 7 WHERE id = 'snippet-1'",
            [],
        )?;
        Ok(())
    })?;
    delete(&db, delete_payload("delete", 1))?;
    replay(&db, "delete", "undo", "undo-1");
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE snippets SET usage_count = 8 WHERE id = 'snippet-1'",
            [],
        )?;
        Ok(())
    })?;
    replay(&db, "delete", "redo", "redo-1");
    replay(&db, "delete", "undo", "undo-2");
    let restored: i64 = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT usage_count FROM snippets WHERE id = 'snippet-1'",
            [],
            |row| row.get(0),
        )?)
    })?;
    assert_eq!(restored, 8);
    Ok(())
}

#[test]
fn snippet_edit_undo_keeps_the_current_usage_count() -> anyhow::Result<()> {
    let db = fixture();
    create(&db, create_payload("create"))?;
    let updated = update(&db, update_payload("edit", 1))?;
    let journal = updated["undoJournalId"]
        .as_str()
        .expect("update journal")
        .to_string();
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE snippets SET usage_count = 9 WHERE id = 'snippet-1'",
            [],
        )?;
        Ok(())
    })?;
    replay(&db, &journal, "undo", "undo-edit");
    let restored: i64 = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT usage_count FROM snippets WHERE id = 'snippet-1'",
            [],
            |row| row.get(0),
        )?)
    })?;
    assert_eq!(restored, 9);
    Ok(())
}

#[test]
fn snippet_edit_redo_keeps_the_current_usage_count() -> anyhow::Result<()> {
    let db = fixture();
    create(&db, create_payload("create"))?;
    let updated = update(&db, update_payload("edit", 1))?;
    let journal = updated["undoJournalId"]
        .as_str()
        .expect("update journal")
        .to_string();
    replay(&db, &journal, "undo", "undo-edit");
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE snippets SET usage_count = 4 WHERE id = 'snippet-1'",
            [],
        )?;
        Ok(())
    })?;
    replay(&db, &journal, "redo", "redo-edit");
    let restored: i64 = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT usage_count FROM snippets WHERE id = 'snippet-1'",
            [],
            |row| row.get(0),
        )?)
    })?;
    assert_eq!(restored, 4);
    Ok(())
}

#[test]
fn snippet_delete_receipt_tracks_tag_links_and_retries() -> anyhow::Result<()> {
    let db = fixture();
    let mut create_request = create_payload("create");
    create_request.tags_cache = Some(r#"["blue"]"#.to_owned());
    create(&db, create_request)?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO codex_tags (id, project_id, name) VALUES ('tag', 'p1', 'blue');
             INSERT INTO snippet_entry_tags VALUES ('snippet-1', 'tag');",
        )?;
        Ok(())
    })?;
    let mut request = serde_json::to_value(delete_payload("delete", 1))?;
    request["collectLinks"] = json!(true);
    let receipt = delete(&db, serde_json::from_value(request.clone())?)?;
    assert_eq!(receipt["linkSnapshot"]["count"], 1);
    assert_eq!(receipt["linkSnapshot"]["unreadable"], 0);
    assert!(receipt["linkSnapshot"]["receiptId"].is_string());
    assert_eq!(delete(&db, serde_json::from_value(request)?)?, receipt);
    assert_eq!(count(&db, "trash_link_snapshots"), 1);
    assert_eq!(count(&db, "snippet_entry_tags"), 0);
    let original = receipt["linkSnapshot"]["receiptId"]
        .as_str()
        .expect("receipt");
    let undo = |id: &str, link: &str| -> anyhow::Result<()> {
        let wire = AgentUndoJournalWire {
            payload: replay_payload("delete", "undo", id),
            link_receipt_id: Some(link.into()),
            collect_links: false,
        };
        let result = agent_undo_journal_wire_impl(&db, wire.clone())?;
        assert_eq!(result["linksExpired"], false);
        assert_eq!(result["skippedLinks"], json!([]));
        assert_eq!(agent_undo_journal_wire_impl(&db, wire)?, result);
        assert_eq!(count(&db, "trash_link_snapshots"), 0);
        db.with_conn(|conn| {
            let cache: String = conn.query_row(
                "SELECT s.tags_cache FROM snippets s JOIN snippet_entry_tags t
                    ON t.snippet_id=s.id WHERE s.id='snippet-1' AND t.tag_id='tag'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(
                serde_json::from_str::<Value>(&cache)?,
                json!([{"name":"blue","color":null}])
            );
            Ok(())
        })
    };
    db.with_conn(|conn| {
        conn.execute_batch(
            "CREATE TEMP TRIGGER reject_tag BEFORE INSERT ON snippet_entry_tags
             BEGIN SELECT RAISE(ABORT, 'retry tag'); END;",
        )?;
        Ok(())
    })?;
    assert!(undo("undo", original)
        .expect_err("tag guard")
        .to_string()
        .contains("retry tag"));
    assert_eq!(count(&db, "snippets"), 0);
    assert_eq!(count(&db, "trash_link_snapshots"), 1);
    db.with_conn(|conn| {
        conn.execute_batch("DROP TRIGGER reject_tag")?;
        Ok(())
    })?;
    undo("undo", original)?;
    let redo = AgentUndoJournalWire {
        payload: replay_payload("delete", "redo", "redo"),
        link_receipt_id: None,
        collect_links: true,
    };
    let repeated = agent_undo_journal_wire_impl(&db, redo.clone())?;
    assert_eq!(agent_undo_journal_wire_impl(&db, redo)?, repeated);
    assert_eq!(count(&db, "snippet_entry_tags"), 0);
    let next = repeated["linkSnapshot"]["receiptId"]
        .as_str()
        .expect("redo receipt");
    assert_ne!(original, next);
    undo("undo-again", next)
}

#[test]
fn manual_snippet_crud_is_atomic_idempotent_occ_guarded_and_replayable() {
    let db = fixture();
    let created = create(&db, create_payload("snippet-create")).expect("create snippet");
    assert_eq!(created["version"], 1);
    assert_eq!(created["undoJournalId"], "snippet-create");

    let mut create_retry = create_payload("snippet-create");
    create_retry.session_id = "session:after-restart".to_string();
    create_retry.event_uid = "event:ignored-retry".to_string();
    assert_eq!(
        create(&db, create_retry).expect("retry create"),
        created,
        "same logical request must return its original receipt",
    );
    assert_eq!(count(&db, "snippets"), 1);
    assert_eq!(count(&db, "undo_journal"), 1);
    assert_eq!(count(&db, "change_events"), 1);
    assert_eq!(count(&db, "narrative_change_transactions"), 1);
    db.with_conn(|conn| {
        let payload: String = conn.query_row(
            "SELECT payload FROM change_events WHERE event_uid = 'event:snippet-create'",
            [],
            |row| row.get(0),
        )?;
        let payload: Value = serde_json::from_str(&payload)?;
        assert_eq!(payload["authorityRoute"], "human-direct");
        assert_eq!(payload["authorityEvidence"]["validated"], true);
        Ok(())
    })
    .expect("inspect snippet authority evidence");

    let stale = update_payload("snippet-stale", 0);
    assert!(update(&db, stale)
        .expect_err("stale update must fail")
        .to_string()
        .contains("version conflict"));

    let updated = update(&db, update_payload("snippet-update", 1)).expect("update snippet");
    assert_eq!(updated["version"], 2);
    let update_journal = updated["undoJournalId"]
        .as_str()
        .expect("update journal")
        .to_string();
    let mut update_retry = update_payload("snippet-update", 1);
    update_retry.session_id = "session:update-retry".to_string();
    update_retry.event_uid = "event:update-retry".to_string();
    assert_eq!(update(&db, update_retry).expect("retry update"), updated);

    replay(&db, &update_journal, "undo", "snippet-update-undo");
    let after_undo: (String, i64) = db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT title, version FROM snippets WHERE id = 'snippet-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(Into::into)
        })
        .expect("read undone snippet");
    assert_eq!(after_undo.0, "Before");
    assert!(
        after_undo.1 > 2,
        "Undo must allocate a fresh OCC generation"
    );
    replay(&db, &update_journal, "redo", "snippet-update-redo");
    let after_redo: (String, i64) = db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT title, version FROM snippets WHERE id = 'snippet-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(Into::into)
        })
        .expect("read redone snippet");
    assert_eq!(after_redo.0, "After");
    assert!(after_redo.1 > after_undo.1);

    let deleted =
        delete(&db, delete_payload("snippet-delete", after_redo.1)).expect("delete snippet");
    let delete_journal = deleted["undoJournalId"]
        .as_str()
        .expect("delete journal")
        .to_string();
    assert_eq!(count(&db, "snippets"), 0);
    replay(&db, &delete_journal, "undo", "snippet-delete-undo");
    assert_eq!(count(&db, "snippets"), 1);
    replay(&db, &delete_journal, "redo", "snippet-delete-redo");
    assert_eq!(count(&db, "snippets"), 0);

    let origins: Vec<(String, String)> = db
        .with_conn(|conn| {
            let mut statement = conn.prepare(
                "SELECT cause_kind, origin FROM narrative_change_transactions
                  ORDER BY source_change_event_sequence",
            )?;
            let rows = statement
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(Into::into);
            rows
        })
        .expect("read feed origins");
    assert!(origins.contains(&("forward".to_string(), "human".to_string())));
    assert!(origins.contains(&("undo".to_string(), "undo".to_string())));
    assert!(origins.contains(&("redo".to_string(), "redo".to_string())));
}

#[test]
fn manual_snippet_rejects_cross_project_references_and_feed_failure_rolls_back() {
    let db = fixture();
    let mut cross_project = create_payload("snippet-cross-project");
    cross_project.scene_id = Some("scene-p2".to_string());
    assert!(create(&db, cross_project)
        .expect_err("foreign scene must fail")
        .to_string()
        .contains("scene is not in project"));
    assert_eq!(count(&db, "snippets"), 0);

    db.with_conn(|conn| {
        conn.execute_batch(
            "CREATE TEMP TRIGGER fail_manual_snippet_feed
               BEFORE INSERT ON narrative_change_transactions
               BEGIN SELECT RAISE(ABORT, 'forced manual snippet feed failure'); END;",
        )?;
        Ok(())
    })
    .expect("install failure trigger");
    let error = create(&db, create_payload("snippet-rollback"))
        .expect_err("Feed failure must abort the entire write");
    assert!(error
        .to_string()
        .contains("forced manual snippet feed failure"));
    for table in [
        "snippets",
        "undo_journal",
        "change_events",
        "narrative_change_transactions",
        "idempotency_requests",
    ] {
        assert_eq!(count(&db, table), 0, "{table} must roll back");
    }
}

#[test]
fn manual_snippet_retry_conflicts_when_payload_changes() {
    let db = fixture();
    create(&db, create_payload("snippet-conflict")).expect("first create");
    let mut conflicting = create_payload("snippet-conflict");
    conflicting.title = "Different".to_string();
    let error = create(&db, conflicting).expect_err("changed retry must conflict");
    assert!(error
        .to_string()
        .contains("SNIPPET_CREATE_IDEMPOTENCY_CONFLICT"));
    let title: Value = db
        .with_conn(|conn| {
            conn.query_row(
                "SELECT json_quote(title) FROM snippets WHERE id = 'snippet-1'",
                [],
                |row| row.get::<_, String>(0),
            )
            .map(|raw| serde_json::from_str(&raw).expect("decode title"))
            .map_err(Into::into)
        })
        .expect("read snippet title");
    assert_eq!(title, "Before");
}

#[test]
fn create_for_a_staging_import_is_refused_outside_an_unpublished_import() {
    let db = fixture();
    let staging_payload = |request_id: &str| {
        let mut payload = create_payload(request_id);
        payload.require_scan_staging = true;
        payload
    };

    let error = create(&db, staging_payload("staging-refused"))
        .expect_err("an ordinary project is not a staging import");
    assert!(error.to_string().contains("SCAN_STAGING_REQUIRED"));

    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO project_settings (project_id, key, value)
             VALUES ('p1', 'scan.import.state', 'staging')",
            [],
        )?;
        Ok(())
    })
    .expect("mark the project as staging");
    create(&db, staging_payload("staging-accepted")).expect("staging create");
}
