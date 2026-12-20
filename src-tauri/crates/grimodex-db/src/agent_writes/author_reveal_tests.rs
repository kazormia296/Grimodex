//! 作者の開示の場面（`events.author_reveal_scene_id`、問 480・485・486）の書込みの規則。
//! 人の画面（`human-direct`）だけが書く。非人の経路は欄が送られたら拒む。戻し・復元は
//! journal・スナップショットの値を書き、参照先が無ければ NULL（統合 D-8）。

use super::*;

const PROJECT: &str = "author-reveal-project";

fn payload<T: serde::de::DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).unwrap()
}

fn test_db() -> Database {
    let db = crate::test_support::current_schema_memory().unwrap();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO projects (id, title) VALUES (?1, 'Author reveal')",
            [PROJECT],
        )?;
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

fn author_reveal_authority_rows(db: &Database) -> i64 {
    db.with_conn(|conn| {
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM narrative_field_authority
             WHERE project_id = ?1 AND field_path LIKE '%author%reveal%'",
            [PROJECT],
            |row| row.get(0),
        )?;
        Ok(count)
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
fn the_author_edit_creates_no_authority_record() {
    let db = test_db();
    insert_scene(&db, "scene-a", PROJECT);
    let set = update_body(1, json!({"authorRevealSceneId": "scene-a"}));
    agent_event_update_with_authority_impl(&db, set, human_context("owner")).unwrap();
    assert_eq!(author_scene(&db).as_deref(), Some("scene-a"));
    // 作者の欄は権限の一覧（EVENT_AUTHORITY_FIELDS）に入らないので、その記録を作らない（D-7）。
    // 一覧の欄の記録は既存の経路の挙動で、ここでは数えない。
    assert_eq!(author_reveal_authority_rows(&db), 0);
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

#[test]
fn undo_and_redo_restore_the_journal_value_of_the_author_scene() {
    let db = test_db();
    insert_scene(&db, "scene-a", PROJECT);
    let set = update_body(1, json!({"authorRevealSceneId": "scene-a"}));
    let updated = agent_event_update_with_authority_impl(&db, set, human_context("undo-set")).unwrap();
    let journal_id = updated["undoJournalId"].as_str().unwrap().to_string();

    for (direction, expected) in [("undo", None), ("redo", Some("scene-a"))] {
        let undo: AgentUndoJournalPayload = payload(json!({
            "requestId": format!("{direction}-request"), "projectId": PROJECT,
            "sessionId": "author-reveal-session", "journalId": journal_id,
            "direction": direction, "authorityRoute": "history-replay", "origin": direction,
            "caller": "undo-redo-command", "controls": HISTORY_REPLAY_CONTROLS,
        }));
        agent_undo_journal_impl(&db, undo).unwrap();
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

/// 書込みの地点（統合 D-9）：新しい欄へ書く SQL は、人の更新の SET 句と、戻し・復元の書戻し
/// （`apply_event_snapshot`）だけにある。地点の数を固定し、増えた時は地点を承認し直す。
#[test]
fn only_the_approved_write_points_name_the_author_reveal_column() {
    fn walk(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                walk(&path, out);
            } else if path.extension().is_some_and(|ext| ext == "rs") {
                out.push(path);
            }
        }
    }
    let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    walk(&src, &mut files);
    let mut hits = Vec::new();
    for path in files {
        let rel = path.strip_prefix(&src).unwrap().display().to_string();
        // テストの補助（`tests/` の下と `*test*.rs`）は書込みの地点ではない。
        if rel.contains("test") {
            continue;
        }
        let text = std::fs::read_to_string(&path).unwrap();
        let count = text
            .lines()
            .filter(|line| {
                line.contains("author_reveal_scene_id = ") || line.contains("author_reveal_scene_id)")
            })
            .count();
        if count > 0 {
            hits.push((rel, count));
        }
    }
    // 人の更新の SET（設定・解除）2 行、戻し・復元の ON CONFLICT 1 行、INSERT の列の並び 1 行。
    assert_eq!(hits, vec![("agent_writes.rs".to_string(), 4)]);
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
