//! 作者の開示の場面（`events.author_reveal_scene_id`、問 480・485・486）の書込みの規則。
//! 人の画面（`human-direct`）だけが書く。非人の経路は空文字を含む文字列を拒む。戻し・復元は
//! journal・スナップショットの値を書き、参照先が無ければ NULL（統合 D-8）。

use super::*;

const PROJECT: &str = "author-reveal-project";

fn payload<T: serde::de::DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).unwrap()
}

fn project_db() -> Database {
    let db = crate::test_support::current_schema_memory().unwrap();
    insert_project(&db, PROJECT);
    db
}

fn test_db() -> Database {
    let db = project_db();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO events (id, project_id, title, version) VALUES ('event', ?1, 'Event', 1)",
            [PROJECT],
        )?;
        Ok(())
    })
    .unwrap();
    db
}

fn insert_project(db: &Database, id: &str) {
    db.with_conn(|conn| {
        conn.execute("INSERT INTO projects (id, title) VALUES (?1, 'Other')", [id])?;
        Ok(())
    })
    .unwrap();
}

fn insert_scene(db: &Database, id: &str, project: &str) {
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, content, sort_order)
             VALUES (?1, ?2, 'scene', 'Scene', '{}', 'a0')",
            rusqlite::params![id, project],
        )?;
        Ok(())
    })
    .unwrap();
}

fn author_scene(db: &Database) -> Option<String> {
    db.with_conn(|conn| {
        let value: Option<String> = conn.query_row(
            "SELECT author_reveal_scene_id FROM events WHERE id = 'event'",
            [],
            |row| row.get(0),
        )?;
        Ok(value)
    })
    .unwrap()
}

fn event_title(db: &Database) -> String {
    db.with_conn(|conn| {
        let value: String = conn.query_row(
            "SELECT title FROM events WHERE id = 'event'",
            [],
            |row| row.get(0),
        )?;
        Ok(value)
    })
    .unwrap()
}

fn authority_row_counts(db: &Database) -> (i64, i64) {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT COUNT(*), COUNT(*) FILTER (WHERE field_path LIKE '%author%reveal%')
             FROM narrative_field_authority WHERE project_id = ?1",
            [PROJECT],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?)
    })
    .unwrap()
}

fn human_context(request: &str) -> RendererCanonicalWriteContext {
    payload(json!({
        "requestId": request, "eventUid": format!("{request}-event"),
        "origin": "human", "authorityRoute": "human-direct", "caller": "human-ui",
        "controls": HUMAN_DIRECT_CONTROLS,
    }))
}

/// 人の更新の payload。`extra` の欄を基本の欄へ足す。
fn update_body(base_version: i64, extra: Value) -> AgentEventUpdatePayload {
    let mut body = json!({
        "projectId": PROJECT, "sessionId": "author-reveal-session",
        "eventId": "event", "baseVersion": base_version,
    });
    body.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    payload(body)
}

#[test]
fn the_new_column_defaults_to_null_and_is_a_scene_reference_that_clears_on_delete() {
    let db = test_db();
    assert_eq!(author_scene(&db), None);
    db.with_conn(|conn| {
        let (table, on_delete): (String, String) = conn.query_row(
            "SELECT \"table\", on_delete FROM pragma_foreign_key_list('events')
             WHERE \"from\" = 'author_reveal_scene_id'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!((table.as_str(), on_delete.as_str()), ("tree_nodes", "SET NULL"));
        Ok(())
    })
    .unwrap();
}

#[test]
fn the_author_edit_sets_and_clears_the_scene_and_refuses_another_project() {
    let db = test_db();
    insert_scene(&db, "scene-a", PROJECT);
    insert_project(&db, "other-project");
    insert_scene(&db, "scene-other", "other-project");

    let foreign = update_body(1, json!({"authorRevealSceneId": "scene-other"}));
    assert!(agent_event_update_with_authority_impl(&db, foreign, human_context("foreign")).is_err());
    assert_eq!(author_scene(&db), None);

    let set = update_body(1, json!({"authorRevealSceneId": "scene-a"}));
    agent_event_update_with_authority_impl(&db, set, human_context("set")).unwrap();
    assert_eq!(author_scene(&db).as_deref(), Some("scene-a"));

    let clear = update_body(2, json!({"authorRevealSceneId": ""}));
    agent_event_update_with_authority_impl(&db, clear, human_context("clear")).unwrap();
    assert_eq!(author_scene(&db), None);
}

#[test]
fn the_author_edit_refuses_a_scene_that_is_already_archived() {
    let db = test_db();
    insert_scene(&db, "scene-a", PROJECT);
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE tree_nodes SET archived_at = '2026-12-21T00:00:00.000Z' WHERE id = 'scene-a'",
            [],
        )?;
        Ok(())
    })
    .unwrap();

    // 候補を表示してから保存するまでにアーカイブされた場面を、作者の欄へ新規に入れない。
    let set = update_body(1, json!({"authorRevealSceneId": "scene-a"}));
    assert!(agent_event_update_with_authority_impl(&db, set, human_context("archived")).is_err());
    assert_eq!(author_scene(&db), None);
}

fn archive_node(db: &Database, id: &str) {
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE tree_nodes SET archived_at = '2026-12-21T00:00:00.000Z' WHERE id = ?1",
            rusqlite::params![id],
        )?;
        Ok(())
    })
    .unwrap();
}

fn insert_folder_with_scene(db: &Database, folder: &str, scene: &str) {
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
             VALUES (?1, ?2, 'folder', 'Folder', 'a1')",
            rusqlite::params![folder, PROJECT],
        )?;
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, parent_id, node_type, title, content, sort_order)
             VALUES (?1, ?2, ?3, 'scene', 'Scene', '{}', 'a0')",
            rusqlite::params![scene, PROJECT, folder],
        )?;
        Ok(())
    })
    .unwrap();
}

#[test]
fn the_author_edit_refuses_a_scene_under_an_archived_folder() {
    let db = test_db();
    insert_folder_with_scene(&db, "folder-a", "scene-in-folder");
    archive_node(&db, "folder-a");

    // 祖先のフォルダがアーカイブ済みの場面は、読む順に載らないので、作者の欄へ新規に入れない。
    let set = update_body(1, json!({"authorRevealSceneId": "scene-in-folder"}));
    let error = agent_event_update_with_authority_impl(&db, set, human_context("ancestor"))
        .expect_err("a scene under an archived folder must be refused")
        .to_string();
    // 拒否の理由は「生きた場面でない」検査によるもの（別の理由で落ちていないことを見る）。
    assert!(
        error.contains("is not a live scene"),
        "refused for another reason: {error}"
    );
    assert_eq!(author_scene(&db), None);
}

#[test]
fn the_author_edit_accepts_a_scene_under_a_live_folder() {
    // 対照：同じ形で、フォルダがアーカイブ済みでなければ通る（拒否が形のせいでないこと）。
    let db = test_db();
    insert_folder_with_scene(&db, "folder-live", "scene-in-live-folder");
    let set = update_body(1, json!({"authorRevealSceneId": "scene-in-live-folder"}));
    agent_event_update_with_authority_impl(&db, set, human_context("live-folder")).unwrap();
    assert_eq!(author_scene(&db), Some("scene-in-live-folder".to_string()));
}

#[test]
fn clearing_the_author_edit_is_allowed_while_it_points_at_an_archived_scene() {
    let db = test_db();
    insert_scene(&db, "scene-a", PROJECT);
    let set = update_body(1, json!({"authorRevealSceneId": "scene-a"}));
    agent_event_update_with_authority_impl(&db, set, human_context("set-live")).unwrap();
    archive_node(&db, "scene-a");

    // 既に指している場面がアーカイブされても、解除（空文字）は通る。
    let clear = update_body(2, json!({"authorRevealSceneId": ""}));
    agent_event_update_with_authority_impl(&db, clear, human_context("clear-archived")).unwrap();
    assert_eq!(author_scene(&db), None);
}

#[test]
fn the_old_field_still_accepts_an_archived_scene() {
    let db = test_db();
    insert_scene(&db, "scene-a", PROJECT);
    archive_node(&db, "scene-a");

    // 旧欄は、アーカイブ済みの場面を今まで通り受ける（検査は場面の存在と作品だけ）。
    let old = update_body(1, json!({"revealSceneId": "scene-a"}));
    agent_event_update_with_authority_impl(&db, old, human_context("old-archived")).unwrap();
}

#[test]
fn undo_and_redo_still_accept_an_archived_author_scene() {
    let db = test_db();
    insert_scene(&db, "scene-a", PROJECT);
    let set = update_body(1, json!({"authorRevealSceneId": "scene-a"}));
    let updated = agent_event_update_with_authority_impl(&db, set, human_context("set-live")).unwrap();
    let journal_id = updated["undoJournalId"].as_str().unwrap().to_string();
    archive_node(&db, "scene-a");

    // undo・redo は、アーカイブ済みの場面を引き続き受ける（検査を掛けない経路）。
    for (direction, expected) in [("undo", None), ("redo", Some("scene-a"))] {
        let undo: AgentUndoJournalPayload = payload(json!({
            "requestId": format!("{direction}-archived"), "projectId": PROJECT,
            "sessionId": "author-reveal-session", "journalId": journal_id,
            "direction": direction, "authorityRoute": "history-replay", "origin": direction,
            "caller": "undo-redo-command", "controls": HISTORY_REPLAY_CONTROLS,
        }));
        agent_undo_journal_impl(&db, undo).unwrap();
        assert_eq!(author_scene(&db).as_deref(), expected, "{direction}");
    }
}

#[test]
fn a_null_author_reveal_input_leaves_the_human_selection_unchanged() {
    let db = test_db();
    insert_scene(&db, "scene-a", PROJECT);
    let set = update_body(1, json!({"surface": "manual", "authorRevealSceneId": "scene-a"}));
    agent_event_update_with_authority_impl(&db, set, human_context("set")).unwrap();
    assert_eq!(author_scene(&db).as_deref(), Some("scene-a"));
    let keep = update_body(2, json!({"surface": "manual", "authorRevealSceneId": null}));
    agent_event_update_with_authority_impl(&db, keep, human_context("keep")).unwrap();
    assert_eq!(author_scene(&db).as_deref(), Some("scene-a"));
}

#[test]
fn the_author_edit_creates_no_authority_record() {
    let db = test_db();
    insert_scene(&db, "scene-a", PROJECT);
    let set = update_body(1, json!({"authorRevealSceneId": "scene-a"}));
    agent_event_update_with_authority_impl(&db, set, human_context("owner")).unwrap();
    assert_eq!(author_scene(&db).as_deref(), Some("scene-a"));
    // 作者の欄は権限の一覧（EVENT_AUTHORITY_FIELDS）に入らないので、その記録を作らない（D-7）。
    let (initial, author) = authority_row_counts(&db);
    assert_eq!(author, 0);

    // 初回の自動日付補修後、作者の欄だけの手動解除・設定では所有を増やさない。
    let clear = update_body(2, json!({"surface": "manual", "authorRevealSceneId": ""}));
    agent_event_update_with_authority_impl(&db, clear, human_context("manual-clear")).unwrap();
    assert_eq!(author_scene(&db), None);
    assert_eq!(authority_row_counts(&db), (initial, 0));
    let set = update_body(3, json!({"surface": "manual", "authorRevealSceneId": "scene-a"}));
    agent_event_update_with_authority_impl(&db, set, human_context("manual-set")).unwrap();
    assert_eq!(author_scene(&db).as_deref(), Some("scene-a"));
    assert_eq!(authority_row_counts(&db), (initial, 0));
}

#[test]
fn a_manual_author_edit_with_an_unchanged_authority_field_keeps_manual_ownership() {
    for mut extra in [json!({"title": "Event"}), json!({"startTime": 10})] {
        let db = test_db();
        insert_scene(&db, "scene-a", PROJECT);
        let dated = update_body(1, json!({"startTime": 10, "startGranularity": "day"}));
        agent_event_update_with_authority_impl(&db, dated, human_context("date")).unwrap();
        assert_eq!(authority_row_counts(&db), (0, 0));
        extra["surface"] = json!("manual");
        extra["authorRevealSceneId"] = json!("scene-a");
        agent_event_update_with_authority_impl(&db, update_body(2, extra), human_context("mixed"))
            .unwrap();
        assert_eq!(
            authority_row_counts(&db),
            (EVENT_AUTHORITY_FIELDS.len() as i64, 0)
        );
    }
}

#[test]
fn only_the_human_direct_route_may_name_an_author_reveal_scene() {
    for route in [
        "interactive-agent-command",
        "mcp",
        "internal",
        "import-apply",
        "history-replay",
        "restore-or-migration",
        "interpreter-projection",
    ] {
        assert!(ensure_author_reveal_request_allowed(route, None).is_ok(), "{route}: no field");
        assert!(ensure_author_reveal_request_allowed(route, Some("scene-a")).is_err(), "{route}: sets");
        assert!(ensure_author_reveal_request_allowed(route, Some("")).is_err(), "{route}: clears");
    }
    assert!(ensure_author_reveal_request_allowed(AUTHOR_REVEAL_WRITE_ROUTE, Some("scene-a")).is_ok());
    assert!(ensure_author_reveal_request_allowed(AUTHOR_REVEAL_WRITE_ROUTE, Some("")).is_ok());
}

#[test]
fn mcp_and_internal_updates_refuse_the_field_before_any_write() {
    let db = test_db();
    insert_scene(&db, "scene-a", PROJECT);

    let mut mcp = update_body(1, json!({"surface": "mcp", "title": "changed", "authorRevealSceneId": "scene-a"}));
    let error = agent_event_update_with_request_impl(&db, mcp.clone(), Some("mcp-request"), None)
        .expect_err("an MCP update must not set the author's scene");
    assert!(error.to_string().contains("NEX_FIELD_AUTHORITY_DENIED"), "{error}");
    mcp.surface = None;
    let error = agent_event_update_impl(&db, mcp).expect_err("an internal update must not set it");
    assert!(error.to_string().contains("NEX_FIELD_AUTHORITY_DENIED"), "{error}");

    assert_eq!(author_scene(&db), None);
    assert_eq!(event_title(&db), "Event");
}

fn delete_fixture(scene: Option<&str>) -> (Database, AgentEventIdPayload) {
    let db = project_db();
    let created = agent_event_create_with_authority_impl(
        &db,
        payload(json!({
            "projectId": PROJECT, "sessionId": "session", "requestId": "create",
            "surface": "in-app-agent", "eventId": "event", "title": "Event", "startTime": 10,
        })),
        Some(tests::renderer_agent_context("create", "create-event")),
    )
    .unwrap();
    let mut version = created["version"].as_i64().unwrap();
    if let Some(scene) = scene {
        insert_scene(&db, scene, PROJECT);
        let set = update_body(version, json!({"surface": "manual", "authorRevealSceneId": scene}));
        let updated = agent_event_update_with_authority_impl(&db, set, human_context("set")).unwrap();
        version = updated["version"].as_i64().unwrap();
        assert_eq!(author_scene(&db).as_deref(), Some(scene));
    }
    let delete = payload(json!({
        "projectId": PROJECT, "sessionId": "session", "surface": "in-app-agent",
        "eventId": "event", "baseVersion": version,
    }));
    (db, delete)
}

fn interactive_delete(db: &Database, delete: AgentEventIdPayload) -> anyhow::Result<Value> {
    agent_event_delete_with_authority_impl(
        db,
        delete,
        tests::renderer_agent_context("delete", "delete-event"),
    )
}

fn event_exists(db: &Database) -> bool {
    db.with_conn(|conn| Ok(collect_event_snapshot_optional(conn, PROJECT, "event")?.is_some()))
        .unwrap()
}

#[test]
fn event_delete_interactive_checks_author_scene_after_version() {
    let (db, delete) = delete_fixture(Some("scene-a"));
    let mut stale = delete.clone();
    stale.base_version -= 1;
    let error = interactive_delete(&db, stale).unwrap_err();
    assert!(error.to_string().contains("version conflict"), "{error}");
    let error = interactive_delete(&db, delete).unwrap_err();
    assert!(error.to_string().starts_with("EVENT_AUTHOR_REVEAL_DELETE_DENIED:"), "{error}");
    assert_eq!(author_scene(&db).as_deref(), Some("scene-a"));
}

fn write_counts(db: &Database) -> (i64, i64) {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT (SELECT COUNT(*) FROM undo_journal), (SELECT COUNT(*) FROM change_events)",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?)
    })
    .unwrap()
}

#[test]
fn a_refused_event_delete_writes_no_journal_or_change_row() {
    let (db, delete) = delete_fixture(Some("scene-a"));
    let before = write_counts(&db);
    let error = interactive_delete(&db, delete).unwrap_err();
    assert!(error.to_string().starts_with("EVENT_AUTHOR_REVEAL_DELETE_DENIED:"), "{error}");
    assert_eq!(write_counts(&db), before);
    assert!(event_exists(&db));
}

#[test]
fn event_delete_mcp_checks_author_scene() {
    let (db, mut delete) = delete_fixture(Some("scene-a"));
    delete.surface = Some("mcp".into());
    let error = agent_event_delete_with_request_impl(&db, delete, Some("delete")).unwrap_err();
    assert!(error.to_string().starts_with("EVENT_AUTHOR_REVEAL_DELETE_DENIED:"), "{error}");
    assert_eq!(author_scene(&db).as_deref(), Some("scene-a"));
}

#[test]
fn event_delete_interactive_accepts_empty_author_scene() {
    for scene in [None, Some(" \t　")] {
        let (db, delete) = delete_fixture(scene);
        interactive_delete(&db, delete).unwrap();
        assert!(!event_exists(&db));
    }
}

#[test]
fn event_delete_interactive_accepts_cleared_author_scene() {
    let (db, mut delete) = delete_fixture(Some("scene-a"));
    let clear = update_body(delete.base_version, json!({"surface": "manual", "authorRevealSceneId": ""}));
    let updated = agent_event_update_with_authority_impl(&db, clear, human_context("clear")).unwrap();
    assert_eq!(author_scene(&db), None);
    delete.base_version = updated["version"].as_i64().unwrap();
    interactive_delete(&db, delete).unwrap();
    assert!(!event_exists(&db));
}

fn replay(db: &Database, journal_id: &str, direction: &str) {
    let undo = payload(json!({
        "requestId": format!("{direction}-request"), "projectId": PROJECT,
        "sessionId": "author-reveal-session", "journalId": journal_id,
        "direction": direction, "authorityRoute": "history-replay", "origin": direction,
        "caller": "undo-redo-command", "controls": HISTORY_REPLAY_CONTROLS,
    }));
    agent_undo_journal_impl(db, undo).unwrap();
}

#[test]
fn event_delete_screen_and_history_accept_author_scene() {
    let (db, mut delete) = delete_fixture(Some("scene-a"));
    delete.surface = Some("manual".into());
    let result = agent_event_delete_with_authority_impl(&db, delete, human_context("delete")).unwrap();
    assert!(!event_exists(&db));
    let journal = result["undoJournalId"].as_str().unwrap();
    replay(&db, journal, "undo");
    assert_eq!(author_scene(&db).as_deref(), Some("scene-a"));
    replay(&db, journal, "redo");
    assert!(!event_exists(&db));
}

#[test]
fn chronicle_bulk_event_delete_checks_author_scene_atomically() -> anyhow::Result<()> {
    use crate::chronicle_bulk::agent_chronicle_bulk_mutate_with_authority_impl;

    let (db, delete) = delete_fixture(Some("scene-a"));
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO events (id, project_id, title, version) VALUES ('first', ?1, 'First', 1)",
            [PROJECT],
        )?;
        Ok(())
    })?;
    let first_exists = || {
        db.with_conn(|conn| Ok(collect_event_snapshot_optional(conn, PROJECT, "first")?.is_some()))
    };
    let batch = |surface: &str, context: RendererCanonicalWriteContext| {
        let body = payload(json!({
            "projectId": PROJECT, "sessionId": "session", "requestId": context.request_id,
            "surface": surface, "operations": [
                {"kind": "eventDelete", "eventId": "first", "baseVersion": 1},
                {"kind": "eventDelete", "eventId": "event", "baseVersion": delete.base_version},
            ],
        }));
        agent_chronicle_bulk_mutate_with_authority_impl(&db, body, Some(context))
    };
    let error = batch("in-app-agent", tests::renderer_agent_context("bulk", "bulk-event")).unwrap_err();
    assert!(error.to_string().starts_with("EVENT_AUTHOR_REVEAL_DELETE_DENIED:"), "{error}");
    assert!(first_exists()?);
    assert_eq!(author_scene(&db).as_deref(), Some("scene-a"));

    batch("manual", human_context("screen"))?;
    assert!(!first_exists()?);
    assert!(!event_exists(&db));
    Ok(())
}

#[test]
fn event_delete_retry_returns_receipt_before_author_scene_check() {
    let (db, delete) = delete_fixture(None);
    let result = interactive_delete(&db, delete.clone()).unwrap();
    assert_eq!(interactive_delete(&db, delete.clone()).unwrap(), result);
    replay(&db, result["undoJournalId"].as_str().unwrap(), "undo");
    insert_scene(&db, "scene-a", PROJECT);
    let set = update_body(delete.base_version + 1, json!({"authorRevealSceneId": "scene-a"}));
    agent_event_update_with_authority_impl(&db, set, human_context("set")).unwrap();
    assert_eq!(interactive_delete(&db, delete).unwrap(), result);
    assert_eq!(author_scene(&db).as_deref(), Some("scene-a"));
}

#[test]
fn undo_and_redo_restore_the_journal_value_of_the_author_scene() {
    let db = test_db();
    insert_scene(&db, "scene-a", PROJECT);
    let set = update_body(1, json!({"authorRevealSceneId": "scene-a"}));
    let updated = agent_event_update_with_authority_impl(&db, set, human_context("undo-set")).unwrap();
    let journal_id = updated["undoJournalId"].as_str().unwrap().to_string();

    for (direction, expected) in [("undo", None), ("redo", Some("scene-a"))] {
        replay(&db, &journal_id, direction);
        assert_eq!(author_scene(&db).as_deref(), expected, "{direction}");
    }
}

#[test]
fn restoring_a_snapshot_keeps_the_author_scene_only_while_the_scene_exists() {
    let db = test_db();
    insert_scene(&db, "scene-a", PROJECT);
    db.with_conn(|conn| {
        let kept = json!({"eventData": {
            "id": "event", "projectId": PROJECT, "title": "Event", "ordinal": "a0",
            "authorRevealSceneId": "scene-a", "version": 2,
        }});
        apply_event_snapshot(conn, PROJECT, &kept, Some(2), false)?;
        let value: Option<String> = conn.query_row(
            "SELECT author_reveal_scene_id FROM events WHERE id = 'event'", [], |row| row.get(0),
        )?;
        assert_eq!(value.as_deref(), Some("scene-a"));

        let dangling = json!({"eventData": {
            "id": "event", "projectId": PROJECT, "title": "Event", "ordinal": "a0",
            "authorRevealSceneId": "scene-deleted", "version": 3,
        }});
        apply_event_snapshot(conn, PROJECT, &dangling, Some(3), false)?;
        let value: Option<String> = conn.query_row(
            "SELECT author_reveal_scene_id FROM events WHERE id = 'event'", [], |row| row.get(0),
        )?;
        assert_eq!(value, None, "a snapshot naming a missing scene falls back to NULL");
        Ok(())
    })
    .unwrap();
}

#[test]
fn restoring_an_author_scene_does_not_accept_a_folder_in_the_same_project() {
    let db = test_db();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type) VALUES ('folder', ?1, 'folder')",
            [PROJECT],
        )?;
        let mut snapshot = collect_event_snapshot(conn, "event")?;
        snapshot["eventData"]["authorRevealSceneId"] = json!("folder");
        apply_event_snapshot(conn, PROJECT, &snapshot, Some(2), false)
    })
    .unwrap();
    assert_eq!(author_scene(&db), None);
}

#[test]
fn a_null_author_reveal_key_keeps_the_pre_column_fingerprint() -> anyhow::Result<()> {
    const EXPECTED_PRE_COLUMN_DIGEST: &str =
        "sha256:d5ba1ecdd168461c4c44d1dfcad5d1d33de60ca4d706ea94df738fe662ee9ea7";
    let db = crate::test_support::current_schema_memory()?;
    insert_project(&db, "pinned-project");
    insert_scene(&db, "scene-a", "pinned-project");
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO events (id, project_id, title, ordinal, precision, kind, secret, version,
                                 created_at, updated_at)
             VALUES ('event', 'pinned-project', 'Pinned event', 'a0', 'exact', 'generic', 0, 1,
                     '2026-01-01 00:00:00', '2026-01-01 00:00:00')",
            [],
        )?;
        let mut expected = json!({
            "eventData": {
                "createdAt": "2026-01-01 00:00:00", "detail": null, "endGranularity": "none",
                "endMinute": null, "endTime": null, "id": "event", "kind": "generic",
                "laneGroup": null, "locationCodexId": null, "note": null, "ordinal": "a0",
                "precision": "exact", "primaryCodexId": null, "projectId": "pinned-project",
                "revealSceneId": null, "secret": 0, "startGranularity": "none", "startMinute": null,
                "startTime": null, "title": "Pinned event", "updatedAt": "2026-01-01 00:00:00",
                "version": 1
            },
            "participants": [], "relations": {"asCause": [], "asEffect": []}, "sceneLinks": []
        });
        let snapshot = collect_event_snapshot(conn, "event")?;
        assert_eq!(snapshot, expected);
        assert_eq!(
            narrative_snapshot_digest(&snapshot)?,
            EXPECTED_PRE_COLUMN_DIGEST
        );

        expected["eventData"]["authorRevealSceneId"] = json!("scene-a");
        apply_event_snapshot(conn, "pinned-project", &expected, Some(1), false)?;
        let populated = collect_event_snapshot(conn, "event")?;
        assert_eq!(populated, expected);
        assert_ne!(
            narrative_snapshot_digest(&populated)?,
            EXPECTED_PRE_COLUMN_DIGEST
        );
        Ok(())
    })
}

#[test]
fn human_edits_chain_from_a_bulk_head_with_and_without_an_author_scene() -> anyhow::Result<()> {
    use crate::narrative_extraction::change_feed::{narrative_object_key, previous_event_after_state};

    let db = test_db();
    insert_scene(&db, "scene-a", PROJECT);
    let check_head = |version| {
        db.with_conn(|conn| {
            let key = narrative_object_key("event", "event");
            let identity = crate::canonical_feed_snapshots::object_key_identity(&key)?;
            let digest = narrative_snapshot_digest(&collect_event_snapshot(conn, "event")?)?;
            assert_eq!(
                previous_event_after_state(conn, PROJECT, &identity)?,
                Some((Some(version), Some(digest)))
            );
            Ok(())
        })
    };
    let bulk = payload(json!({
        "projectId": PROJECT, "sessionId": "author-reveal-session", "requestId": "bulk",
        "surface": "manual", "operations": [{
            "kind": "eventSetDate", "eventId": "event", "baseVersion": 1,
            "startTime": 30, "startGranularity": "day", "endGranularity": "none"
        }]
    }));
    crate::chronicle_bulk::agent_chronicle_bulk_mutate_impl(&db, bulk)?;
    check_head(2)?;
    let set = update_body(2, json!({"authorRevealSceneId": "scene-a"}));
    agent_event_update_with_authority_impl(&db, set, human_context("set"))?;
    assert_eq!(author_scene(&db).as_deref(), Some("scene-a"));
    check_head(3)?;
    let edit = update_body(3, json!({"title": "Edited"}));
    agent_event_update_with_authority_impl(&db, edit, human_context("edit"))?;
    assert_eq!(event_title(&db), "Edited");
    assert_eq!(author_scene(&db).as_deref(), Some("scene-a"));
    check_head(4)
}

/// 書込みの地点（統合 D-9）：列名を含む行は、読み・DDL・試験の補助も含めて承認する。
#[test]
fn only_the_approved_write_points_name_the_author_reveal_column() {
    fn walk(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_symlink() || path.ends_with("target") || path.ends_with("node_modules") {
                continue;
            }
            if path.is_dir() {
                walk(&path, out);
            } else if matches!(
                path.extension().and_then(|s| s.to_str()),
                Some("rs" | "sql" | "mjs" | "js" | "ts")
            ) {
                out.push(path);
            }
        }
    }
    const COLUMN: &str = "author_reveal_scene_id";
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let mut files = Vec::new();
    for dir in [
        "src-tauri/crates/grimodex-db",
        "src-tauri/crates/grimodex-mcp",
        "src-tauri/crates/grimodex-core",
        "electron/native",
    ] {
        walk(&root.join(dir), &mut files);
    }
    let mut hits = Vec::new();
    for path in files {
        let text = std::fs::read_to_string(&path).unwrap();
        if !text.contains(COLUMN) {
            continue;
        }
        let rel = path.strip_prefix(&root).unwrap().to_string_lossy().replace('\\', "/");
        for line in text.lines().map(str::trim) {
            if !line.contains(COLUMN) || line.starts_with("//") || line.starts_with("--") {
                continue;
            }
            if line
                .split(|c: char| !c.is_alphanumeric() && c != '_')
                .any(|word| word == COLUMN)
            {
                hits.push(format!("{rel}:{line}"));
            }
        }
    }
    // 一覧自体を数えないよう、列名だけを @ で表す。同じ行の重複も残す。
    // ゴミ箱の画面での復元と作者の取り消しは、削除時に控えた出来事の空の欄だけを埋める。
    let approved = r#"
src-tauri/crates/grimodex-db/src/trash_bin/links.rs:"SELECT id AS event_id FROM events WHERE project_id=?1 AND @=?2",
src-tauri/crates/grimodex-db/src/trash_bin/links/apply.rs:"@",
src-tauri/crates/grimodex-db/src/trash_bin/tests/link_writers.rs:INSERT INTO events(id,project_id,title,reveal_scene_id,@) VALUES
src-tauri/crates/grimodex-db/src/trash_bin/tests/link_writers.rs:AND @='restored-scene:item'"
src-tauri/crates/grimodex-db/src/trash_bin/tests/link_writers.rs:run(&db, "UPDATE events SET @='old-scene'")?;
src-tauri/crates/grimodex-db/src/trash_bin/tests/link_writers.rs:let reveal = "SELECT ifnull(@,'') || '/' || ifnull(reveal_scene_id,'')
src-tauri/crates/grimodex-db/src/trash_bin/tests/link_writers.rs:"UPDATE events SET reveal_scene_id='old-scene', @='old-scene'",
src-tauri/crates/grimodex-db/src/trash_bin/tests/link_writers.rs:let reveal = "SELECT reveal_scene_id || '/' || @ FROM events WHERE id='e'";
src-tauri/crates/grimodex-db/src/trash_bin/tests/links.rs:INSERT INTO events(id,project_id,reveal_scene_id,@) VALUES
src-tauri/crates/grimodex-db/src/trash_bin/tests/links.rs:UPDATE events SET @='next' WHERE id='other';
src-tauri/crates/grimodex-db/src/trash_bin/tests/links.rs:"SELECT reveal_scene_id,@ FROM events ORDER BY id",
src-tauri/crates/grimodex-db/src/trash_bin/tests/links.rs:assert_eq!(rows[0]["@"], result.new_id);
src-tauri/crates/grimodex-db/src/trash_bin/tests/links.rs:assert_eq!(rows[1]["@"], "next");
src-tauri/crates/grimodex-db/src/trash_bin/tests/links.rs:"SELECT count(*) FROM events WHERE @ IS NOT NULL"
src-tauri/crates/grimodex-db/src/trash_bin/tests/links/undo.rs:INSERT INTO events(id,project_id,reveal_scene_id,@) VALUES('e','default-project','s','s');
src-tauri/crates/grimodex-db/src/trash_bin/tests/links/undo.rs:"SELECT count(*) FROM events WHERE reveal_scene_id='s' AND @='s' AND version=1",
src-tauri/crates/grimodex-db/src/trash_bin/tests/links/undo.rs:INSERT INTO events(id,project_id,reveal_scene_id,@) VALUES('e','default-project','s','s');
src-tauri/crates/grimodex-db/src/trash_bin/tests/links/undo.rs:assert_eq!(count(&db, "SELECT count(*) FROM events WHERE @ IS NULL AND reveal_scene_id='s'")?, 1);
src-tauri/crates/grimodex-core/src/workspace_schema.rs:.any(|column| column.name == "@"))
src-tauri/crates/grimodex-db/src/agent_writes.rs:pub @: Option<String>,
src-tauri/crates/grimodex-db/src/agent_writes.rs:'authorRevealSceneId', @,
src-tauri/crates/grimodex-db/src/agent_writes.rs:let @: Option<String> = match ed["authorRevealSceneId"].as_str() {
src-tauri/crates/grimodex-db/src/agent_writes.rs:created_at, updated_at, detail, version, @, date_origin)
src-tauri/crates/grimodex-db/src/agent_writes.rs:@ = excluded.@,
src-tauri/crates/grimodex-db/src/agent_writes.rs:@,
src-tauri/crates/grimodex-db/src/agent_writes.rs:if let Some(ref requested) = payload.@ {
src-tauri/crates/grimodex-db/src/agent_writes.rs:sets.push("@ = NULL".to_string());
src-tauri/crates/grimodex-db/src/agent_writes.rs:sets.push(format!("@ = ?{param_idx}"));
src-tauri/crates/grimodex-db/src/agent_writes.rs:if let Some(scene_id) = payload.@.as_deref() {
src-tauri/crates/grimodex-db/src/agent_writes.rs:.@
src-tauri/crates/grimodex-db/src/agent_writes.rs:ensure_author_reveal_request_allowed(author_route, payload.@.as_deref())?;
src-tauri/crates/grimodex-db/src/agent_writes.rs:let author_only = payload.@.is_some()
src-tauri/crates/grimodex-db/src/agent_writes.rs:"SELECT @ FROM events WHERE id = ?1 AND project_id = ?2",
src-tauri/crates/grimodex-db/src/agent_writes.rs:@: None,
src-tauri/crates/grimodex-db/src/agent_writes/author_reveal_tests.rs:"SELECT @ FROM events WHERE id = 'event'",
src-tauri/crates/grimodex-db/src/agent_writes/author_reveal_tests.rs:WHERE \"from\" = '@'",
src-tauri/crates/grimodex-db/src/agent_writes/author_reveal_tests.rs:"SELECT @ FROM events WHERE id = 'event'", [], |row| row.get(0),
src-tauri/crates/grimodex-db/src/agent_writes/author_reveal_tests.rs:"SELECT @ FROM events WHERE id = 'event'", [], |row| row.get(0),
src-tauri/crates/grimodex-db/src/agent_writes/author_reveal_tests.rs:const COLUMN: &str = "@";
src-tauri/crates/grimodex-db/src/ai_tree_plan_undo_guard.rs:UNION ALL SELECT 'author reveal scene link' FROM events WHERE @ IN created
src-tauri/crates/grimodex-db/src/domain_writes/tests/ai_tree_plan_undo.rs:"UPDATE events SET @ = 'ai-scene' WHERE id = 'event'",
src-tauri/crates/grimodex-db/src/domain_writes/tests/ai_tree_plan_undo.rs:"UPDATE events SET @ = NULL WHERE id = 'event'",
src-tauri/crates/grimodex-db/src/migrate.rs:@ TEXT REFERENCES tree_nodes(id) ON DELETE SET NULL,
src-tauri/crates/grimodex-db/src/migrate.rs:"@",
src-tauri/crates/grimodex-db/src/migrate.rs:"@",
src-tauri/crates/grimodex-db/src/migrate.rs:conn.execute_batch("ALTER TABLE events DROP COLUMN @;")?;
src-tauri/crates/grimodex-db/src/migrate.rs:!(omit_author_column && table == "events" && name == "@")
src-tauri/crates/grimodex-db/src/migrate/tests/codex_context.rs:.prepare("SELECT 1 FROM events WHERE id='evt' AND @ IS NULL")?
src-tauri/crates/grimodex-db/src/project_snapshots.rs:"INSERT INTO events (id, project_id, title, @)
src-tauri/crates/grimodex-db/src/project_snapshots.rs:"SELECT @ FROM events WHERE id = 'e1'",
src-tauri/crates/grimodex-db/src/project_snapshots/restore_links.rs:"@",
src-tauri/crates/grimodex-db/src/project_snapshots/restore_missing_parents.rs:"@",
src-tauri/crates/grimodex-db/src/project_snapshots/restore_missing_parents/tests.rs:if !given || (fk.table == "events" && fk.column == "@") {
src-tauri/crates/grimodex-db/src/reference_cascade_feed.rs:OR @ IN (SELECT id FROM subtree)
src-tauri/crates/grimodex-db/src/reference_cascade_feed_tests.rs:"SELECT @ FROM events WHERE id = 'event'",
src-tauri/crates/grimodex-db/src/schema_cascade_feed_pin_tests.rs:"tree_nodes > events.@ SET NULL",
src-tauri/crates/grimodex-db/tests/author_reveal_column_upgrade.rs:"SELECT COUNT(*) FROM pragma_table_info('events') WHERE name = '@'",
src-tauri/crates/grimodex-db/tests/author_reveal_column_upgrade.rs:.execute_batch("ALTER TABLE events DROP COLUMN @;")
src-tauri/crates/grimodex-db/tests/author_reveal_column_upgrade.rs:"SELECT @ FROM events WHERE id = 'existing'",
src-tauri/crates/grimodex-mcp/src/db.rs:@ TEXT,
src-tauri/crates/grimodex-mcp/src/db.rs:"COALESCE(NULLIF(@, ''), NULLIF(reveal_scene_id, ''))"
src-tauri/crates/grimodex-mcp/src/db.rs:"INSERT INTO events (id, project_id, title, reveal_scene_id, @, created_at, updated_at)
src-tauri/crates/grimodex-mcp/src/db.rs:conn.execute_batch("ALTER TABLE events DROP COLUMN @;")
src-tauri/crates/grimodex-mcp/src/db.rs:conn.execute_batch("ALTER TABLE events DROP COLUMN @;")
src-tauri/crates/grimodex-mcp/src/db.rs:conn.execute_batch("ALTER TABLE events DROP COLUMN @;")
src-tauri/crates/grimodex-mcp/src/tools/chronicle.rs:@: None,
src-tauri/crates/grimodex-mcp/src/tools/chronicle.rs:"UPDATE events SET @ = 'scene' WHERE id = 'e1'",
src-tauri/crates/grimodex-mcp/src/tools/chronicle.rs:"INSERT INTO events (id, project_id, title, ordinal, kind, start_time, start_granularity, @, created_at, updated_at)
src-tauri/crates/grimodex-mcp/src/tools/chronicle.rs:ALTER TABLE events DROP COLUMN @;",
src-tauri/crates/grimodex-mcp/src/tools/chronicle.rs:INSERT INTO events (id, project_id, title, reveal_scene_id, @, created_at, updated_at)
src-tauri/crates/grimodex-mcp/src/tools/chronicle.rs:INSERT INTO events (id, project_id, title, reveal_scene_id, @, created_at, updated_at)
src-tauri/crates/grimodex-mcp/src/tools/chronicle.rs:INSERT INTO events (id, project_id, title, reveal_scene_id, @, created_at, updated_at)
src-tauri/crates/grimodex-db/src/migrate/tests/author_orders.rs:let omit_author = damage.contains("@");
src-tauri/crates/grimodex-db/src/migrate/tests/author_orders.rs:("events", "@") => !omit_author,
src-tauri/crates/grimodex-db/src/migrate/tests/author_orders.rs:assert!(conn.prepare("SELECT 1 FROM events WHERE id='e' AND @ IS NULL")?.exists([])?);
src-tauri/crates/grimodex-db/src/migrate/tests/author_orders.rs:"ALTER TABLE events DROP COLUMN @",
src-tauri/crates/grimodex-db/src/migrate/tests/author_orders.rs:"ALTER TABLE events DROP COLUMN @",
"#
    .trim()
    .replace('@', COLUMN);
    let mut expected = approved.lines().collect::<Vec<_>>();
    hits.sort();
    expected.sort();
    assert_eq!(hits, expected);
}

/// 版 21〜56 の旧 build は、作者の欄の鍵を持たない形の出来事で指紋を作り、head に残した。
/// 値が NULL の欄は指紋から外れるので、その head に対して人の更新は連続性で止まらない。
#[test]
fn a_head_written_before_the_author_column_still_chains_for_a_human_edit() {
    let db = test_db();
    agent_event_update_with_authority_impl(
        &db,
        update_body(1, json!({"title": "First"})),
        human_context("first"),
    )
    .unwrap();
    db.with_conn(|conn| {
        let mut before_column = collect_event_snapshot(conn, "event")?;
        before_column["eventData"]
            .as_object_mut()
            .unwrap()
            .remove("authorRevealSceneId");
        let digest = crate::narrative_extraction::change_feed::narrative_snapshot_digest(
            &before_column,
        )?;
        conn.execute(
            "UPDATE narrative_change_object_heads SET after_digest = ?1 WHERE project_id = ?2",
            rusqlite::params![digest, PROJECT],
        )?;
        Ok(())
    })
    .unwrap();
    agent_event_update_with_authority_impl(
        &db,
        update_body(2, json!({"title": "Second"})),
        human_context("second"),
    )
    .expect("a human edit chains from the head the pre-column build wrote");
    assert_eq!(event_title(&db), "Second");
}
