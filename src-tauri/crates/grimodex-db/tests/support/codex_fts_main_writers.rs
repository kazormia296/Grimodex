use std::path::Path;
use std::sync::{Arc, Mutex};

use grimodex_db::agent_writes::{
    agent_codex_create_impl, agent_codex_delete_impl, agent_codex_update_impl,
    agent_undo_journal_impl, renderer_codex_create_wire_impl, renderer_codex_delete_impl,
    renderer_codex_update_wire_impl, AgentCodexCreatePayload, AgentCodexDeletePayload,
    AgentCodexUpdatePayload, RendererCanonicalWriteContext, RendererCodexCreateWire,
    RendererCodexUpdateWire,
};
use grimodex_db::codex_fts::{codex_fts_pending, flush_codex_fts_dirty};
use grimodex_db::domain_writes::{
    apply_codex_rename, project_delete, project_patch, set_entity_tags, undo_codex_rename,
    ProjectDeletePayload,
};
use grimodex_db::Database;
use rusqlite::hooks::Action;
use serde_json::{json, Value};

use super::fts::{assert_writer_fts, rows, INDEXES};

const PROJECT: &str = "default-project";
const ENTRY: &str = "fts-entry";
const NAME: &str = "Synthetic deletion needle";

fn fixture() -> anyhow::Result<Database> {
    let db = Database::new(Path::new(":memory:"))?;
    db.migrate()?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "UPDATE projects SET language='en', updated_at='2026-01-01T00:00:00Z'
              WHERE id='default-project';
             INSERT INTO projects(id, language) VALUES ('other', 'en');
             INSERT INTO codex_entries(id, project_id, name) VALUES ('other-entry', 'other', 'Keep this');",
        )?;
        flush_codex_fts_dirty(conn)?;
        Ok(())
    })?;
    Ok(db)
}

fn create_payload() -> Value {
    json!({"projectId": PROJECT, "requestId": "fts-create", "entryId": ENTRY,
           "sessionId": "fts-session", "surface": "manual", "typeSlug": "character",
           "name": NAME, "aliases": "[]", "authorshipSpans": []})
}

fn version(db: &Database) -> anyhow::Result<i64> {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT version FROM codex_entries WHERE id=?1",
            [ENTRY],
            |r| r.get(0),
        )?)
    })
}

fn update_payload(db: &Database) -> anyhow::Result<Value> {
    Ok(
        json!({"projectId": PROJECT, "entryId": ENTRY, "sessionId": "fts-session",
              "surface": "manual", "baseVersion": version(db)?, "summary": "Synthetic updated summary"}),
    )
}

fn delete_payload(db: &Database) -> anyhow::Result<AgentCodexDeletePayload> {
    Ok(serde_json::from_value(
        json!({"projectId": PROJECT, "entryId": ENTRY,
        "sessionId": "fts-session", "surface": "manual", "baseVersion": version(db)?}),
    )?)
}

fn renderer_context(request: &str, import: bool) -> anyhow::Result<RendererCanonicalWriteContext> {
    let (origin, route, caller, controls) = if import {
        (
            "import",
            "import-apply",
            "import-session",
            ["import-policy", "source-package-evidence"],
        )
    } else {
        (
            "human",
            "human-direct",
            "human-ui",
            ["runtime-policy", "actor-context"],
        )
    };
    Ok(serde_json::from_value(json!({
        "requestId": request, "eventUid": format!("event-{request}"), "origin": origin,
        "authorityRoute": route, "caller": caller,
        "controls": [controls[0], controls[1], "typed-writer", "occ", "change-event", "change-feed"]
    }))?)
}

fn assert_entry_count(db: &Database, expected: i64) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        let actual: i64 = conn.query_row(
            "SELECT count(*) FROM codex_entries WHERE id=?1",
            [ENTRY],
            |r| r.get(0),
        )?;
        assert_eq!(actual, expected);
        Ok(())
    })
}

#[test]
fn renderer_codex_crud_and_import_flush_both_indexes() -> anyhow::Result<()> {
    for import in [false, true] {
        let db = fixture()?;
        type Writer = fn(&Database, bool) -> anyhow::Result<Value>;
        let cases: [(&str, Writer, Option<&str>); 3] = [
            (
                "codex_create",
                |db, import| {
                    renderer_codex_create_wire_impl(
                        db,
                        serde_json::from_value::<RendererCodexCreateWire>(create_payload())?,
                        renderer_context("renderer-create", import)?,
                    )
                },
                None,
            ),
            (
                "codex_update",
                |db, import| {
                    let mut payload = update_payload(db)?;
                    if import {
                        // The renderer import's second write supplies the imported body.
                        payload["summary"] = Value::Null;
                        payload["content"] = json!(
                            r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Imported synthetic text"}]}]}"#
                        );
                    }
                    renderer_codex_update_wire_impl(
                        db,
                        serde_json::from_value::<RendererCodexUpdateWire>(payload)?,
                        renderer_context("renderer-update", import)?,
                    )
                },
                None,
            ),
            (
                "codex_delete",
                |db, _| {
                    renderer_codex_delete_impl(
                        db,
                        delete_payload(db)?,
                        renderer_context("renderer-delete", false)?,
                    )
                },
                Some(NAME),
            ),
        ];
        for (boundary, write, removed) in cases {
            write(&db, import)?;
            assert_entry_count(&db, i64::from(removed.is_none()))?;
            assert_writer_fts(&db, boundary, removed)?;
        }
    }
    Ok(())
}

fn create(db: &Database) -> anyhow::Result<Value> {
    agent_codex_create_impl(
        db,
        serde_json::from_value::<AgentCodexCreatePayload>(create_payload())?,
    )
}

fn replay(db: &Database, journal: &Value, direction: &str, request: &str) -> anyhow::Result<Value> {
    agent_undo_journal_impl(
        db,
        serde_json::from_value(json!({
            "projectId": PROJECT, "requestId": request, "journalId": journal,
            "sessionId": "fts-session", "direction": direction, "origin": direction,
            "authorityRoute": "history-replay", "caller": "undo-redo-command",
            "controls": ["original-transaction", "journal-lineage", "typed-writer", "occ", "change-event", "change-feed"]
        }))?,
    )
}

#[test]
fn agent_codex_writes_and_journal_replay_flush_both_indexes() -> anyhow::Result<()> {
    let db = fixture()?;
    let created = create(&db)?;
    assert_writer_fts(&db, "agent create", None)?;
    for (direction, request, removed) in [
        ("undo", "undo-create", Some(NAME)),
        ("redo", "redo-create", None),
    ] {
        replay(&db, &created["undoJournalId"], direction, request)?;
        assert_entry_count(&db, i64::from(removed.is_none()))?;
        assert_writer_fts(&db, request, removed)?;
    }
    agent_codex_update_impl(
        &db,
        serde_json::from_value::<AgentCodexUpdatePayload>(update_payload(&db)?)?,
    )?;
    assert_writer_fts(&db, "agent update", None)?;
    let deleted = agent_codex_delete_impl(&db, delete_payload(&db)?)?;
    assert_entry_count(&db, 0)?;
    assert_writer_fts(&db, "agent delete", Some(NAME))?;
    for (direction, request, removed) in [
        ("undo", "undo-cascade", None),
        ("redo", "redo-cascade", Some(NAME)),
    ] {
        replay(&db, &deleted["undoJournalId"], direction, request)?;
        assert_entry_count(&db, i64::from(removed.is_none()))?;
        assert_writer_fts(&db, request, removed)?;
    }
    Ok(())
}

#[test]
fn tags_language_and_project_delete_flush_both_indexes() -> anyhow::Result<()> {
    let db = fixture()?;
    create(&db)?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO codex_tags(id, project_id, name) VALUES ('test-tag', ?1, 'Synthetic tag')",
            [PROJECT],
        )?;
        Ok(())
    })?;
    set_entity_tags(
        &db,
        serde_json::from_value(json!({
            "projectId": PROJECT, "requestId": "tags", "sessionId": "fts-session", "eventUid": "tags-event",
            "entityKind": "codex", "entityId": ENTRY, "tagIds": ["test-tag"], "origin": "human", "updatedAt": "2026-01-01T00:00:01Z"
        }))?,
    )?;
    assert_writer_fts(&db, "set_entity_tags", None)?;
    for (language, old, new) in [
        ("ja", "2026-01-01T00:00:00Z", "2026-01-01T00:00:02Z"),
        ("en-GB", "2026-01-01T00:00:02Z", "2026-01-01T00:00:03Z"),
    ] {
        project_patch(
            &db,
            serde_json::from_value(json!({
                "projectId": PROJECT, "requestId": format!("lang-{language}"), "sessionId": "fts-session",
                "eventUid": format!("event-{language}"), "origin": "human", "patch": {"language": language},
                "baseUpdatedAt": old, "updatedAt": new
            }))?,
        )?;
        assert_writer_fts(&db, language, None)?;
    }
    project_delete(
        &db,
        ProjectDeletePayload {
            project_id: PROJECT.to_string(),
        },
    )?;
    assert_entry_count(&db, 0)?;
    assert_writer_fts(&db, "project_delete", Some(NAME))
}

#[test]
fn rename_forward_and_undo_flush_both_indexes() -> anyhow::Result<()> {
    let db = fixture()?;
    create(&db)?;
    let update = |version, summary| json!({"kind": "codex-summary", "refId": ENTRY, "baseVersion": version, "value": summary});
    let forward = apply_codex_rename(
        &db,
        serde_json::from_value(json!({
            "projectId": PROJECT, "requestId": "rename", "sessionId": "fts-session", "entryId": ENTRY,
            "eventUid": "rename-event", "eventSummary": "{}", "timestamp": 1,
            "updatedAt": "2026-01-01T00:00:01Z", "updates": [update(version(&db)?, "Renamed text")]
        }))?,
    )?;
    assert_writer_fts(&db, "apply_codex_rename", None)?;
    undo_codex_rename(
        &db,
        serde_json::from_value(json!({
            "projectId": PROJECT, "requestId": "rename-undo", "sessionId": "fts-session",
            "eventUid": "rename-undo-event", "originalTransactionId": forward["maintenanceTransactionId"],
            "undoJournalId": forward["undoJournalId"], "updatedAt": "2026-01-01T00:00:02Z",
            "updates": [update(version(&db)?, "Original text")]
        }))?,
    )?;
    assert_writer_fts(&db, "undo_codex_rename", Some("Renamed text"))
}

#[test]
fn deleted_plaintext_is_removed_before_first_commit() -> anyhow::Result<()> {
    let db = fixture()?;
    create(&db)?;
    // Observe the order inside SQLite; a second connection might miss a short gap.
    let events = Arc::new(Mutex::new(Vec::new()));
    db.with_conn_mut(|conn| {
        let deletes = Arc::clone(&events);
        conn.update_hook(Some(move |action, _: &str, table: &str, _| {
            if action == Action::SQLITE_DELETE
                && matches!(table, "codex_fts_content" | "codex_fts_en_content")
            {
                deletes.lock().unwrap().push(table.to_string());
            }
        }))?;
        let commits = Arc::clone(&events);
        conn.commit_hook(Some(move || {
            commits.lock().unwrap().push("commit".to_string());
            false
        }))?;
        Ok(())
    })?;
    agent_codex_delete_impl(&db, delete_payload(&db)?)?;
    // 両索引の削除は保存の確定前。表記の点検だけが後続の取引で確定する。
    assert_eq!(
        *events.lock().unwrap(),
        [
            "codex_fts_content",
            "codex_fts_en_content",
            "commit",
            "commit",
        ]
    );
    assert_writer_fts(&db, "delete before commit", Some(NAME))
}

#[test]
fn writer_rollback_preserves_indexes_and_dirty_ids() -> anyhow::Result<()> {
    let db = fixture()?;
    create(&db)?;
    let state = || {
        db.with_conn(|conn| {
            let dirty = conn
                .prepare("SELECT entry_id FROM codex_fts_dirty ORDER BY entry_id")?
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok((dirty, [rows(conn, INDEXES[0])?, rows(conn, INDEXES[1])?]))
        })
    };
    db.with_conn_mut(|conn| {
        conn.execute(
            "UPDATE codex_entries SET name='Pending synthetic edit' WHERE id='other-entry'",
            [],
        )?;
        conn.commit_hook(Some(|| true))?;
        Ok(())
    })?;
    let before = state()?;
    let failure = agent_codex_delete_impl(&db, delete_payload(&db)?).unwrap_err();
    assert!(format!("{failure:#}").contains("constraint"), "{failure:#}");
    assert_entry_count(&db, 1)?;
    assert_eq!(state()?, before);
    Ok(())
}

#[test]
fn writer_commits_when_fts_flush_fails() -> anyhow::Result<()> {
    let db = fixture()?;
    create(&db)?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "CREATE TRIGGER reject_dirty_delete BEFORE DELETE ON codex_fts_dirty
                            BEGIN SELECT RAISE(ABORT, 'synthetic flush failure'); END;",
        )?;
        Ok(())
    })?;
    agent_codex_delete_impl(&db, delete_payload(&db)?)?;
    assert_entry_count(&db, 0)?;
    db.with_conn(|conn| {
        assert!(codex_fts_pending(conn)?);
        conn.execute_batch("DROP TRIGGER reject_dirty_delete")?;
        assert_eq!(flush_codex_fts_dirty(conn)?, 1);
        Ok(())
    })?;
    assert_writer_fts(&db, "delete after retry", Some(NAME))
}
