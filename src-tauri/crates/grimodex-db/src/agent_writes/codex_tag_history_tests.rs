use super::*;
use crate::domain_writes::{set_entity_tags, SetEntityTagsPayload};
use serde::de::DeserializeOwned;

const PROJECT: &str = "tag-history-project";
const ENTRY: &str = "tag-history-entry";
const SESSION: &str = "tag-history-session";

fn payload<T: DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).unwrap()
}

fn human_context(request: &str) -> RendererCanonicalWriteContext {
    payload(json!({
        "requestId": request, "eventUid": format!("{request}-event"),
        "origin": "human", "authorityRoute": "human-direct", "caller": "human-ui",
        "controls": HUMAN_DIRECT_CONTROLS,
    }))
}

fn test_db() -> Database {
    let db = crate::test_support::current_schema_memory().unwrap();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO projects (id, title) VALUES (?1, 'Tags')",
            [PROJECT],
        )?;
        conn.execute(
            "INSERT INTO codex_tags (id, project_id, name, color) VALUES
             ('old', ?1, 'Zulu', '#ff0000'), ('new', ?1, 'Alpha', NULL),
             ('keep', ?1, '安', '#00ff00'), ('later', ?1, 'Later', NULL)",
            [PROJECT],
        )?;
        crate::narrative_extraction::ensure_scope_registry_in_tx(conn, PROJECT, "fixture")?;
        Ok(())
    })
    .unwrap();
    db
}

fn create(db: &Database, surface: &str) -> Value {
    agent_codex_create_with_tags_impl(
        db,
        payload(json!({
            "requestId": "create", "projectId": PROJECT, "sessionId": SESSION,
            "surface": surface, "entryId": ENTRY, "typeSlug": "character",
            "name": "Initial", "authorshipSpans": [],
        })),
        Some(&["安".into(), "Zulu".into()]),
    )
    .expect("create Codex entry with tags")
}

fn snapshot(db: &Database) -> Value {
    db.with_conn(|conn| collect_codex_entry_snapshot(conn, ENTRY))
        .expect("read Codex entry")
}

fn assert_tags(db: &Database, expected: &[&str]) {
    db.with_conn(|conn| {
        let mut statement = conn.prepare(
            "SELECT t.id, t.name, t.color FROM codex_entry_tags link
             JOIN codex_tags t ON t.id = link.tag_id
             WHERE link.entry_id = ?1 ORDER BY t.name",
        )?;
        let rows = statement
            .query_map([ENTRY], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    json!({"name": row.get::<_, String>(1)?, "color": row.get::<_, Option<String>>(2)?}),
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let (ids, cache): (Vec<_>, Vec<_>) = rows.into_iter().unzip();
        assert_eq!(ids.iter().map(String::as_str).collect::<Vec<_>>(), expected);
        assert_eq!(
            collect_codex_entry_snapshot(conn, ENTRY)?["tagsCache"],
            serde_json::to_string(&cache)?,
        );
        Ok(())
    })
    .unwrap();
}

// 版が変わらない経路での後続変更も、従来どおり履歴が保護する。
fn import_tags(db: &Database, ids: &[&str]) {
    set_tags(db, ids, NarrativeChangeOrigin::Import);
}

fn set_tags(db: &Database, ids: &[&str], origin: NarrativeChangeOrigin) {
    let version = snapshot(db)["version"].as_i64().unwrap();
    let before = db
        .with_conn(|conn| codex_tag_links(conn, PROJECT, ENTRY))
        .unwrap();
    let changed = before.len() != ids.len() || ids.iter().any(|id| !before.contains_key(*id));
    let replay = matches!(
        origin,
        NarrativeChangeOrigin::Undo | NarrativeChangeOrigin::Redo
    );
    let (original_transaction_id, undo_journal_id) = if replay {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT id, undo_journal_id FROM narrative_change_transactions
                 WHERE project_id = ?1 AND request_id = 'mcp-update'",
                [PROJECT],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .unwrap()
    } else {
        (None, None)
    };
    let written = set_entity_tags(
        db,
        SetEntityTagsPayload {
            project_id: PROJECT.into(),
            request_id: uuid::Uuid::new_v4().to_string(),
            session_id: SESSION.into(),
            event_uid: uuid::Uuid::new_v4().to_string(),
            origin,
            original_transaction_id,
            undo_journal_id,
            entity_kind: "codex".into(),
            entity_id: ENTRY.into(),
            tag_ids: ids.iter().map(|id| (*id).into()).collect(),
            updated_at: Some(chrono::Utc::now().to_rfc3339()),
        },
    )
    .expect("save tags through the aggregate writer");
    let advances = changed && (origin == NarrativeChangeOrigin::Human || replay);
    assert_eq!(written, advances.then_some(version + 1));
    assert_eq!(snapshot(db)["version"], version + i64::from(advances));
}

#[test]
fn ui_tag_version_changes_only_for_a_different_set() {
    let db = test_db();
    create(&db, "mcp");
    set_tags(&db, &["keep", "old"], NarrativeChangeOrigin::Human);
    set_tags(&db, &["keep", "new"], NarrativeChangeOrigin::Human);
    set_tags(&db, &["new", "keep"], NarrativeChangeOrigin::Human);
    assert_eq!(snapshot(&db)["version"], 2);
    assert_tags(&db, &["new", "keep"]);
}

fn mcp_tag_update(db: &Database) -> String {
    let updated = agent_codex_update_with_request_impl(
        db,
        payload(json!({
            "projectId": PROJECT, "sessionId": SESSION, "surface": "mcp",
            "entryId": ENTRY, "baseVersion": 1, "name": "Updated",
        })),
        Some("mcp-update"),
        Some(&["安".into(), "Alpha".into()]),
    )
    .expect("update through MCP's native writer");
    updated["undoJournalId"].as_str().unwrap().into()
}

fn replay_result(db: &Database, journal: &str, direction: &str) -> anyhow::Result<Value> {
    agent_undo_journal_impl(
        db,
        payload(json!({
            "requestId": uuid::Uuid::new_v4().to_string(), "projectId": PROJECT,
            "sessionId": SESSION, "journalId": journal, "direction": direction, "origin": direction,
            "authorityRoute": "history-replay", "caller": "undo-redo-command",
            "controls": HISTORY_REPLAY_CONTROLS,
        })),
    )
}

fn replay(db: &Database, journal: &str, direction: &str) -> Value {
    replay_result(db, journal, direction)
        .unwrap_or_else(|error| panic!("{direction} Codex journal: {error:#}"))
}

fn assert_replay(db: &Database, journal: &str, direction: &str, tags: &[&str]) {
    let before = snapshot(db);
    let receipt = replay(db, journal, direction);
    assert_tags(db, tags);
    let after = snapshot(db);
    db.with_conn(|conn| {
        let (before_digest, after_digest): (String, String) = conn.query_row(
            "SELECT before_digest, after_digest FROM narrative_change_events
             WHERE canonical_change_event_uid = ?1 AND json_extract(object_key_json, '$.entryId') = ?2",
            rusqlite::params![receipt["changeEventUid"].as_str().unwrap(), ENTRY],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(before_digest, narrative_snapshot_digest(&before)?);
        assert_eq!(after_digest, narrative_snapshot_digest(&after)?);
        Ok(())
    })
    .unwrap();
}

#[test]
fn tag_writer_replay_advances_once_per_changed_set() {
    let db = test_db();
    create(&db, "mcp");
    mcp_tag_update(&db);
    set_tags(&db, &["keep", "old"], NarrativeChangeOrigin::Undo);
    set_tags(&db, &["old", "keep"], NarrativeChangeOrigin::Undo);
    set_tags(&db, &["keep", "new"], NarrativeChangeOrigin::Redo);
    set_tags(&db, &["new", "keep"], NarrativeChangeOrigin::Redo);
    assert_eq!(snapshot(&db)["version"], 4);
    assert_tags(&db, &["new", "keep"]);
}

#[test]
fn tag_update_undo_and_redo() {
    let db = test_db();
    create(&db, "mcp");
    let journal = mcp_tag_update(&db);
    assert_replay(&db, &journal, "undo", &["old", "keep"]);
    assert_eq!(snapshot(&db)["name"], "Initial");
    assert_replay(&db, &journal, "redo", &["new", "keep"]);
    assert_eq!(snapshot(&db)["name"], "Updated");
}

#[test]
fn tag_delta_preserves_later_addition_and_removal() {
    let db = test_db();
    create(&db, "mcp");
    let journal = mcp_tag_update(&db);
    import_tags(&db, &["new", "later"]);
    assert_replay(&db, &journal, "undo", &["later", "old"]);
    assert_replay(&db, &journal, "redo", &["new", "later"]);

    let db = test_db();
    create(&db, "mcp");
    let journal = mcp_tag_update(&db);
    import_tags(&db, &["old", "later"]);
    assert_replay(&db, &journal, "undo", &["later", "old"]);
    assert_replay(&db, &journal, "redo", &["later", "old"]);
}

#[test]
fn ai_update_without_tags_preserves_later_tag_edits() {
    let db = test_db();
    create(&db, "mcp");
    let updated = renderer_codex_update_impl(
        &db,
        payload(json!({
            "projectId": PROJECT, "sessionId": SESSION, "surface": "in-app-agent",
            "entryId": ENTRY, "baseVersion": 1, "name": "Updated",
        })),
        tests::renderer_agent_context("ai-update", "ai-update-event"),
    )
    .expect("edit the name without tags through Native AI");
    let journal = updated["undoJournalId"].as_str().unwrap();
    import_tags(&db, &["later"]);
    assert_replay(&db, journal, "undo", &["later"]);
    import_tags(&db, &["new", "later"]);
    assert_replay(&db, journal, "redo", &["new", "later"]);
}

fn assert_edit_tag_and_delete(db: &Database) {
    renderer_codex_update_impl(
        db,
        payload(json!({
            "projectId": PROJECT, "sessionId": SESSION, "surface": "manual",
            "entryId": ENTRY, "baseVersion": snapshot(db)["version"], "name": "Edited after replay",
        })),
        human_context("human-edit"),
    )
    .expect("edit after replay");
    let mut tag_ids = db
        .with_conn(|conn| {
            Ok(codex_tag_links(conn, PROJECT, ENTRY)?
                .into_keys()
                .collect::<Vec<_>>())
        })
        .unwrap();
    let mut ids = tag_ids.iter().map(String::as_str).collect::<Vec<_>>();
    ids.push("later");
    set_tags(db, &ids, NarrativeChangeOrigin::Human);
    tag_ids.retain(|id| id != "keep");
    set_tags(
        db,
        &tag_ids
            .iter()
            .map(String::as_str)
            .chain(["later"])
            .collect::<Vec<_>>(),
        NarrativeChangeOrigin::Human,
    );
    delete(db);
    assert_deleted(db);
}

fn delete(db: &Database) -> Value {
    renderer_codex_delete_impl(
        db,
        payload(json!({
            "projectId": PROJECT, "sessionId": SESSION, "surface": "manual",
            "entryId": ENTRY, "baseVersion": snapshot(db)["version"],
        })),
        human_context("human-delete"),
    )
    .expect("delete Codex entry")
}

fn assert_deleted(db: &Database) {
    db.with_conn(|conn| {
        assert!(!conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM codex_entries WHERE id = ?1)
                 OR EXISTS(SELECT 1 FROM codex_entry_tags WHERE entry_id = ?1)",
            [ENTRY],
            |row| row.get::<_, bool>(0),
        )?);
        Ok(())
    })
    .unwrap();
}

fn assert_followup_writes(surface: &str, update: fn(&Database) -> String) {
    for redo in [false, true] {
        let db = test_db();
        create(&db, surface);
        let journal = update(&db);
        assert_replay(&db, &journal, "undo", &["old", "keep"]);
        if redo {
            assert_replay(&db, &journal, "redo", &["new", "keep"]);
        }
        assert_edit_tag_and_delete(&db);
    }
}

#[test]
fn old_journal_does_not_infer_delta_from_cache_snapshots() {
    let db = test_db();
    create(&db, "mcp");
    let journal = mcp_tag_update(&db);
    db.with_conn(|conn| {
        assert_eq!(
            conn.execute(
                "UPDATE undo_journal SET after_json = json_remove(after_json, '$.codexTagDelta')
             WHERE id = ?1",
                [&journal],
            )?,
            1
        );
        Ok(())
    })
    .unwrap();
    import_tags(&db, &["new", "keep", "later"]);
    assert_replay(&db, &journal, "undo", &["new", "later", "keep"]);
    assert_replay(&db, &journal, "redo", &["new", "later", "keep"]);
}

#[test]
fn deleted_tag_definition_is_not_restored_or_replaced_by_name() {
    let db = test_db();
    create(&db, "mcp");
    let journal = mcp_tag_update(&db);
    db.with_conn(|conn| {
        conn.execute("DELETE FROM codex_tags WHERE id = 'old'", [])?;
        conn.execute(
            "INSERT INTO codex_tags (id, project_id, name) VALUES ('other', ?1, 'Zulu')",
            [PROJECT],
        )?;
        Ok(())
    })
    .unwrap();
    assert_replay(&db, &journal, "undo", &["keep"]);
    assert_replay(&db, &journal, "redo", &["new", "keep"]);
    db.with_conn(|conn| {
        let tag_id: String = conn.query_row(
            "SELECT id FROM codex_tags WHERE project_id = ?1 AND name = 'Zulu'",
            [PROJECT],
            |row| row.get(0),
        )?;
        assert_eq!(tag_id, "other");
        Ok(())
    })
    .unwrap();
}

#[test]
fn mcp_tag_update_replays_and_keeps_followup_writes_working() {
    assert_followup_writes("mcp", mcp_tag_update);
}

/// タグ付きの項目の削除は、戻す・やり直す・もう一度戻すを通り、その後の編集も通る。
#[test]
fn tagged_delete_replays_both_ways_and_keeps_followup_writes_working() {
    let db = test_db();
    create(&db, "mcp");
    // 後の補助も削除するので、要求の番号を分ける。
    let deleted = renderer_codex_delete_impl(
        &db,
        payload(json!({
            "projectId": PROJECT, "sessionId": SESSION, "surface": "manual",
            "entryId": ENTRY, "baseVersion": snapshot(&db)["version"],
        })),
        human_context("human-first-delete"),
    )
    .expect("delete the tagged entry");
    let journal = deleted["undoJournalId"].as_str().unwrap();
    assert_deleted(&db);
    // 削除済みの項目は読めないので、戻した後の状態だけを確かめる。
    replay(&db, journal, "undo");
    assert_tags(&db, &["old", "keep"]);
    replay(&db, journal, "redo");
    assert_deleted(&db);
    replay(&db, journal, "undo");
    assert_tags(&db, &["old", "keep"]);
    assert_edit_tag_and_delete(&db);
}

#[test]
fn tagged_create_redo_restores_remaining_tags_and_guards_new_tags() {
    let db = test_db();
    let created = create(&db, "mcp");
    let journal = created["undoJournalId"].as_str().unwrap();
    import_tags(&db, &["old", "later"]);
    let error = replay_result(&db, journal, "undo").expect_err("cannot erase an added tag");
    assert!(error.to_string().contains("CODEX_HISTORY_CONTENT_ADDED"));
    assert_tags(&db, &["later", "old"]);
    import_tags(&db, &["old"]);
    replay(&db, journal, "undo");
    assert_deleted(&db);
    replay(&db, journal, "redo");
    assert_tags(&db, &["old"]);
    import_tags(&db, &["old", "keep"]);
    assert_tags(&db, &["old", "keep"]);
    let error = replay_result(&db, journal, "undo").expect_err("cannot erase a re-added tag");
    assert!(error.to_string().contains("CODEX_HISTORY_CONTENT_ADDED"));
}

#[test]
fn tagged_delete_restore_skips_missing_definitions_and_redo_guards_added_tags() {
    let db = test_db();
    create(&db, "mcp");
    let deleted = delete(&db);
    let journal = deleted["undoJournalId"].as_str().unwrap();
    db.with_conn(|conn| {
        conn.execute("DELETE FROM codex_tags WHERE id = 'old'", [])?;
        Ok(())
    })
    .unwrap();
    replay(&db, journal, "undo");
    assert_tags(&db, &["keep"]);
    import_tags(&db, &["keep", "later"]);
    let error = replay_result(&db, journal, "redo").expect_err("cannot erase an added tag");
    assert!(error.to_string().contains("CODEX_HISTORY_CONTENT_ADDED"));
    assert_tags(&db, &["later", "keep"]);
}

/// 関連表を持たず控え（tags_cache）だけにタグがある項目は、タグを変えていない履歴の再生で消さない。
#[test]
fn cache_only_tags_survive_replay_of_changes_without_tag_delta() {
    const CACHE: &str = r#"[{"color":null,"name":"cache-only"}]"#;
    let db = test_db();
    agent_codex_create_with_tags_impl(
        &db,
        payload(json!({
            "requestId": "create", "projectId": PROJECT, "sessionId": SESSION,
            "surface": "mcp", "entryId": ENTRY, "typeSlug": "character",
            "name": "Initial", "authorshipSpans": [],
        })),
        None,
    )
    .expect("create Codex entry without tags");
    renderer_codex_update_impl(
        &db,
        payload(json!({
            "projectId": PROJECT, "sessionId": SESSION, "surface": "manual",
            "entryId": ENTRY, "baseVersion": 1, "tagsCache": CACHE,
        })),
        human_context("cache-only"),
    )
    .expect("store a tag only in the cache");
    let updated = renderer_codex_update_impl(
        &db,
        payload(json!({
            "projectId": PROJECT, "sessionId": SESSION, "surface": "in-app-agent",
            "entryId": ENTRY, "baseVersion": 2, "name": "Updated",
        })),
        tests::renderer_agent_context("ai-update", "ai-update-event"),
    )
    .expect("edit the name through Native AI");
    let journal = updated["undoJournalId"].as_str().unwrap();
    replay(&db, journal, "undo");
    assert_eq!(snapshot(&db)["tagsCache"], CACHE);
    replay(&db, journal, "redo");
    assert_eq!(snapshot(&db)["tagsCache"], CACHE);

    let deleted = delete(&db);
    replay(&db, deleted["undoJournalId"].as_str().unwrap(), "undo");
    assert_eq!(snapshot(&db)["tagsCache"], CACHE);
}

/// 画面のタグ保存は、関連と控えを書いた時点で項目の版も進める。
/// その後の AI の更新の取り消しは版の不一致で拒まれ、タグは残り、続きの書き込みも通る。
#[test]
fn ui_tag_save_order_refuses_earlier_ai_update_undo_and_keeps_tags() {
    let db = test_db();
    create(&db, "mcp");
    let journal = mcp_tag_update(&db);
    let base = snapshot(&db)["version"].clone();
    set_tags(&db, &["new", "keep", "later"], NarrativeChangeOrigin::Human);
    let stale = agent_codex_update_with_request_impl(
        &db,
        payload(json!({
            "projectId": PROJECT, "sessionId": SESSION, "surface": "mcp",
            "entryId": ENTRY, "baseVersion": base,
        })),
        Some("stale"),
        Some(&["Zulu".into()]),
    )
    .expect_err("the UI already changed the tags");
    assert!(stale.to_string().contains("version conflict"), "{stale}");
    replay_result(&db, &journal, "undo").expect_err("the entry changed after the AI update");
    assert_tags(&db, &["new", "later", "keep"]);
    renderer_codex_update_impl(
        &db,
        payload(json!({
            "projectId": PROJECT, "sessionId": SESSION, "surface": "manual",
            "entryId": ENTRY, "baseVersion": snapshot(&db)["version"], "name": "Edited later",
        })),
        human_context("ui-edit-after-refusal"),
    )
    .expect("edit after the refused undo");
    delete(&db);
    assert_deleted(&db);
}

/// AI が控え（tags_cache）だけを書いた更新は、控えも戻す。関連表を持った後は、控えに触らない。
#[test]
fn cache_only_write_is_replayed_unless_the_entry_has_tag_links() {
    const CACHE: &str = r#"[{"color":null,"name":"cache-only"}]"#;
    let db = test_db();
    agent_codex_create_with_tags_impl(
        &db,
        payload(json!({
            "requestId": "create", "projectId": PROJECT, "sessionId": SESSION,
            "surface": "mcp", "entryId": ENTRY, "typeSlug": "character",
            "name": "Initial", "authorshipSpans": [],
        })),
        None,
    )
    .expect("create Codex entry without tags");
    let initial = snapshot(&db)["tagsCache"].clone();
    let updated = renderer_codex_update_impl(
        &db,
        payload(json!({
            "projectId": PROJECT, "sessionId": SESSION, "surface": "in-app-agent",
            "entryId": ENTRY, "baseVersion": 1, "tagsCache": CACHE,
        })),
        tests::renderer_agent_context("ai-cache", "ai-cache-event"),
    )
    .expect("write only the cache through Native AI");
    let journal = updated["undoJournalId"].as_str().unwrap();
    replay(&db, journal, "undo");
    assert_eq!(snapshot(&db)["tagsCache"], initial);
    replay(&db, journal, "redo");
    assert_eq!(snapshot(&db)["tagsCache"], CACHE);

    import_tags(&db, &["new"]);
    let linked = snapshot(&db)["tagsCache"].clone();
    replay(&db, journal, "undo");
    assert_eq!(snapshot(&db)["tagsCache"], linked);
    assert_tags(&db, &["new"]);
}
